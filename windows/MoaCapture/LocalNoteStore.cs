using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text.Json;
using Microsoft.Data.Sqlite;

namespace MoaCapture;

public sealed record LocalNote
{
    public required string Id { get; init; }
    public required string Title { get; init; }
    public required string Body { get; init; }
    public required string[] Tags { get; init; }
    public required bool Pinned { get; init; }
    public required string CreatedAt { get; init; }
    public required string UpdatedAt { get; init; }
    public required string? DeletedAt { get; init; }
    public required JsonElement[] Attachments { get; init; }
    public required string Version { get; init; }
    public required string? BaseVersion { get; init; }
    public required bool Dirty { get; init; }
    public required string OriginDeviceId { get; init; }
    public required string? CloudOwnerId { get; init; }
    public string? AgentEditVersion { get; init; }
    public string? AgentMutation { get; init; }
}

public sealed record LocalNoteContext(string? OwnerId, string DeviceId, bool? SyncEnabled = null);
public sealed record LocalNoteState(LocalNote[] Notes, LocalNoteContext? Context);

public sealed class LocalNoteConflictException(string message) : InvalidOperationException(message);

public sealed class LocalNoteStore
{
    internal const int QuickNoteCharacterLimit = 100_000;
    private const string ContextKey = "browser-context";
    private readonly string connectionString;
    internal static JsonSerializerOptions Json { get; } = new(JsonSerializerDefaults.Web);

    public LocalNoteStore(string databasePath)
    {
        var path = Path.GetFullPath(databasePath);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        connectionString = new SqliteConnectionStringBuilder
        {
            DataSource = path,
            DefaultTimeout = 10,
            Pooling = false,
        }.ToString();
        using var connection = Open();
        using var setup = connection.CreateCommand();
        setup.CommandText = """
            PRAGMA journal_mode = WAL;
            CREATE TABLE IF NOT EXISTS notes (
                id TEXT PRIMARY KEY,
                version TEXT NOT NULL,
                owner_id TEXT,
                updated_at TEXT NOT NULL,
                json TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS notes_owner_updated ON notes(owner_id, updated_at DESC);
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            """;
        setup.ExecuteNonQuery();
    }

    public LocalNote? Get(string id)
    {
        using var connection = Open();
        return GetNote(connection, null, NormalizeId(id));
    }

    public LocalNoteContext? GetContext()
    {
        using var connection = Open();
        return ReadContext(connection, null);
    }

    public string? GetSetting(string key)
    {
        using var connection = Open();
        return ReadSetting(connection, null, key);
    }

    public void StoreSetting(string key, string value)
    {
        using var connection = Open();
        WriteSetting(connection, null, key, value);
    }

    public bool UpsertIfCurrent(LocalNote note, string? expectedVersion)
    {
        note = Validate(note);
        expectedVersion = NormalizeOptionalId(expectedVersion);
        using var connection = Open();
        using var transaction = connection.BeginTransaction(deferred: false);
        if (GetNote(connection, transaction, note.Id)?.Version != expectedVersion) return false;
        WriteNote(connection, transaction, note);
        transaction.Commit();
        return true;
    }

    public bool AcknowledgeCloudSave(LocalNote snapshot, LocalNote saved)
    {
        saved = Validate(saved);
        if (snapshot.Id != saved.Id || snapshot.CloudOwnerId != saved.CloudOwnerId)
            throw new ArgumentException("Cloud acknowledgement is for a different note.");
        using var connection = Open();
        using var transaction = connection.BeginTransaction(deferred: false);
        var current = GetNote(connection, transaction, saved.Id);
        if (current is null || current.CloudOwnerId != snapshot.CloudOwnerId) return false;

        if (current.Version == snapshot.Version)
            WriteNote(connection, transaction, saved);
        else if (current.Dirty && current.BaseVersion == snapshot.BaseVersion)
            WriteNote(connection, transaction, current with { BaseVersion = saved.Version });
        else return false;

        transaction.Commit();
        return true;
    }

    public bool ResolveCloudConflictIfCurrent(LocalNote remote, string expectedVersion, LocalNote copy)
    {
        remote = Validate(remote);
        copy = Validate(copy);
        expectedVersion = NormalizeId(expectedVersion);
        if (remote.Id == copy.Id) throw new ArgumentException("Conflict copies need a new note ID.");
        using var connection = Open();
        using var transaction = connection.BeginTransaction(deferred: false);
        if (GetNote(connection, transaction, remote.Id)?.Version != expectedVersion || GetNote(connection, transaction, copy.Id) is not null)
            return false;
        WriteNote(connection, transaction, copy);
        WriteNote(connection, transaction, remote);
        transaction.Commit();
        return true;
    }

    public bool DeleteIfCurrent(string id, string expectedVersion)
    {
        using var connection = Open();
        using var command = connection.CreateCommand();
        command.CommandText = "DELETE FROM notes WHERE id = $id AND version = $version";
        command.Parameters.AddWithValue("$id", NormalizeId(id));
        command.Parameters.AddWithValue("$version", NormalizeId(expectedVersion));
        return command.ExecuteNonQuery() == 1;
    }

    public LocalNoteState ReadBrowserState()
    {
        using var connection = Open();
        using var transaction = connection.BeginTransaction(deferred: true);
        var context = ReadContext(connection, transaction);
        return new LocalNoteState(ReadNotes(connection, transaction, context?.OwnerId), context);
    }

    public LocalNoteState ApplyBrowserState(JsonElement request)
    {
        if (request.ValueKind != JsonValueKind.Object)
            throw new ArgumentException("Expected a JSON object.");
        var change = request.Deserialize<BrowserChange>(Json)
            ?? throw new ArgumentException("Expected a browser state change.");
        var upserts = change.Upserts ?? [];
        var deletes = change.Deletes ?? [];
        if (upserts.Length + deletes.Length > 10_000)
            throw new ArgumentException("At most 10,000 notes can be changed in a single request.");

        using var connection = Open();
        using var transaction = connection.BeginTransaction(deferred: false);
        var currentContext = ReadContext(connection, transaction);
        var context = change.Context is null ? currentContext : Validate(change.Context);
        var ids = new HashSet<string>(StringComparer.Ordinal);
        foreach (var update in upserts)
        {
            var note = Validate(update.Note);
            var expectedVersion = NormalizeOptionalId(update.ExpectedVersion);
            var current = GetNote(connection, transaction, note.Id);
            if (!ids.Add(note.Id)) throw new ArgumentException("A note may be changed only once per request.");
            EnsureScope(note, context?.OwnerId);
            if (current is not null) EnsureScope(current, context?.OwnerId);
            if (current?.Version != expectedVersion)
                throw VersionConflict();

            // The browser cannot claim that a change originated from an agent.
            // Cloud acknowledgements of the same version keep its original provenance.
            note = note with
            {
                AgentEditVersion = current?.Version == note.Version ? current.AgentEditVersion : null,
                AgentMutation = current?.Version == note.Version ? current.AgentMutation : null,
            };
            WriteNote(connection, transaction, note);
        }
        foreach (var deletion in deletes)
        {
            var id = NormalizeId(deletion.Id);
            var expectedVersion = NormalizeId(deletion.ExpectedVersion);
            if (!ids.Add(id)) throw new ArgumentException("A note may be changed only once per request.");
            var current = GetNote(connection, transaction, id);
            if (current is null || current.Version != expectedVersion) throw VersionConflict();
            EnsureScope(current, context?.OwnerId);
            using var command = connection.CreateCommand();
            command.Transaction = transaction;
            command.CommandText = "DELETE FROM notes WHERE id = $id";
            command.Parameters.AddWithValue("$id", id);
            command.ExecuteNonQuery();
        }
        if (change.Context is not null)
            WriteSetting(connection, transaction, ContextKey, JsonSerializer.Serialize(context, Json));

        var state = new LocalNoteState(ReadNotes(connection, transaction, context?.OwnerId), context);
        transaction.Commit();
        return state;
    }

    public LocalNote? GetAgentNote(string id)
    {
        using var connection = Open();
        using var transaction = connection.BeginTransaction(deferred: true);
        var note = GetNote(connection, transaction, NormalizeId(id));
        if (note is null || note.CloudOwnerId is not null && note.CloudOwnerId != ReadContext(connection, transaction)?.OwnerId)
            return null;
        return note;
    }

    public LocalNote CreateAgentNote(string title, string body, string[] tags)
    {
        if (string.IsNullOrWhiteSpace(title) && string.IsNullOrWhiteSpace(body))
            throw new ArgumentException("A title or body is required.");
        using var connection = Open();
        using var transaction = connection.BeginTransaction(deferred: false);
        var context = RequireContext(connection, transaction);
        return CreateNote(connection, transaction, title, body, tags, context);
    }

    internal (LocalNote Note, bool BrowserConnected) CreateQuickNote(string body, bool browserLinked)
    {
        if (string.IsNullOrWhiteSpace(body))
            throw new ArgumentException("메모 내용을 입력해 주세요.");
        if (body.Length > QuickNoteCharacterLimit || body.Contains('\0'))
            throw new ArgumentException("메모는 10만 자 이하의 텍스트만 저장할 수 있어요.");

        using var connection = Open();
        using var transaction = connection.BeginTransaction(deferred: false);
        var context = browserLinked ? ReadContext(connection, transaction) : null;
        return (CreateNote(connection, transaction, "", body, [], context), context is not null);
    }

    private static LocalNote CreateNote(SqliteConnection connection, SqliteTransaction transaction,
        string title, string body, string[] tags, LocalNoteContext? context)
    {
        var now = Timestamp();
        var note = Validate(new LocalNote
        {
            Id = Guid.NewGuid().ToString("D"), Title = title, Body = body, Tags = tags, Pinned = false,
            Attachments = [], CreatedAt = now, UpdatedAt = now, DeletedAt = null,
            Version = Guid.NewGuid().ToString("D"), BaseVersion = null, Dirty = true,
            OriginDeviceId = context?.DeviceId ?? Guid.NewGuid().ToString("D"),
            CloudOwnerId = context?.SyncEnabled == false ? null : context?.OwnerId,
            AgentMutation = "create",
        });
        WriteNote(connection, transaction, note);
        transaction.Commit();
        return note;
    }

    public LocalNote UpdateAgentNote(string id, string expectedVersion, string? title, string? body, string[]? tags)
    {
        using var connection = Open();
        using var transaction = connection.BeginTransaction(deferred: false);
        var context = RequireContext(connection, transaction);
        var current = RequireCurrent(connection, transaction, context, id, expectedVersion);
        if (current.DeletedAt is not null) throw new InvalidOperationException("This note is in the trash.");
        var nextTitle = title ?? current.Title;
        var nextBody = body ?? current.Body;
        var nextTags = tags ?? current.Tags;
        if (nextTitle == current.Title && nextBody == current.Body && nextTags.SequenceEqual(current.Tags))
            return current;
        var version = Guid.NewGuid().ToString("D");
        var note = Validate(current with
        {
            Title = nextTitle, Body = nextBody, Tags = nextTags, UpdatedAt = Timestamp(),
            Version = version, OriginDeviceId = context.DeviceId, Dirty = true,
            AgentEditVersion = version, AgentMutation = "update",
        });
        WriteNote(connection, transaction, note);
        transaction.Commit();
        return note;
    }

    public LocalNote TrashAgentNote(string id, string expectedVersion)
    {
        using var connection = Open();
        using var transaction = connection.BeginTransaction(deferred: false);
        var context = RequireContext(connection, transaction);
        var current = RequireCurrent(connection, transaction, context, id, expectedVersion);
        if (current.DeletedAt is not null) return current;
        var now = Timestamp();
        var note = current with
        {
            DeletedAt = now, UpdatedAt = now, Pinned = false,
            Version = Guid.NewGuid().ToString("D"), OriginDeviceId = context.DeviceId, Dirty = true,
            AgentEditVersion = null, AgentMutation = "trash",
        };
        WriteNote(connection, transaction, note);
        transaction.Commit();
        return note;
    }

    private static LocalNoteContext RequireContext(SqliteConnection connection, SqliteTransaction transaction) =>
        ReadContext(connection, transaction) ?? throw new InvalidOperationException("Connect the local agent in Moa settings first.");

    private static LocalNote RequireCurrent(SqliteConnection connection, SqliteTransaction transaction, LocalNoteContext context, string id, string version)
    {
        var note = GetNote(connection, transaction, NormalizeId(id));
        if (note is null || note.CloudOwnerId is not null && note.CloudOwnerId != context.OwnerId)
            throw new InvalidOperationException("The note was not found.");
        if (note.Version != NormalizeId(version)) throw VersionConflict();
        return note;
    }

    private static LocalNoteConflictException VersionConflict() =>
        new("The note changed. Read it again before changing it.");

    private static void EnsureScope(LocalNote note, string? ownerId)
    {
        if (note.CloudOwnerId is not null && note.CloudOwnerId != ownerId)
            throw new ArgumentException("The note is not in the connected account.");
    }

    private static LocalNoteContext Validate(LocalNoteContext context) => context with
    {
        OwnerId = NormalizeOptionalId(context.OwnerId),
        DeviceId = NormalizeId(context.DeviceId),
    };

    private static LocalNote Validate(LocalNote note)
    {
        if (note is null || note.Title is null || note.Body is null || note.Tags is null || note.Attachments is null ||
            note.Title.Length > 500 || note.Body.Length > 1_000_000 || note.Tags.Length > 50 ||
            note.Tags.Any(tag => tag is null || tag.Length > 100) || note.Attachments.Length > 100 ||
            note.Attachments.Any(attachment => attachment.ValueKind != JsonValueKind.Object) ||
            !IsTimestamp(note.CreatedAt) || !IsTimestamp(note.UpdatedAt) ||
            note.DeletedAt is not null && !IsTimestamp(note.DeletedAt))
        {
            throw new ArgumentException("The note fields are missing, invalid or exceed the supported size.");
        }
        return note with
        {
            Id = NormalizeId(note.Id),
            Version = NormalizeId(note.Version),
            OriginDeviceId = NormalizeId(note.OriginDeviceId),
            BaseVersion = NormalizeOptionalId(note.BaseVersion),
            CloudOwnerId = NormalizeOptionalId(note.CloudOwnerId),
        };
    }

    private static bool IsTimestamp(string value) =>
        DateTimeOffset.TryParse(value, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out _);

    private static string Timestamp() => DateTimeOffset.UtcNow.ToString("O", CultureInfo.InvariantCulture);

    private static string NormalizeId(string value) => Guid.TryParseExact(value, "D", out var id) && id != Guid.Empty
        ? id.ToString("D")
        : throw new ArgumentException("Expected a valid UUID.");

    private static string? NormalizeOptionalId(string? value) => value is null ? null : NormalizeId(value);

    private SqliteConnection Open()
    {
        var connection = new SqliteConnection(connectionString);
        try
        {
            connection.Open();
            return connection;
        }
        catch
        {
            connection.Dispose();
            throw;
        }
    }

    private static LocalNoteContext? ReadContext(SqliteConnection connection, SqliteTransaction? transaction)
    {
        var json = ReadSetting(connection, transaction, ContextKey);
        return json is null ? null : JsonSerializer.Deserialize<LocalNoteContext>(json, Json);
    }

    private static string? ReadSetting(SqliteConnection connection, SqliteTransaction? transaction, string key)
    {
        using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = "SELECT value FROM settings WHERE key = $key";
        command.Parameters.AddWithValue("$key", key);
        return command.ExecuteScalar() as string;
    }

    private static void WriteSetting(SqliteConnection connection, SqliteTransaction? transaction, string key, string value)
    {
        using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = """
            INSERT INTO settings (key, value) VALUES ($key, $value)
            ON CONFLICT (key) DO UPDATE SET value = excluded.value
            """;
        command.Parameters.AddWithValue("$key", key);
        command.Parameters.AddWithValue("$value", value);
        command.ExecuteNonQuery();
    }

    private static LocalNote[] ReadNotes(SqliteConnection connection, SqliteTransaction transaction, string? ownerId)
    {
        using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = "SELECT json FROM notes WHERE owner_id IS NULL OR owner_id = $owner ORDER BY updated_at DESC, id";
        command.Parameters.AddWithValue("$owner", (object?)ownerId ?? DBNull.Value);
        using var reader = command.ExecuteReader();
        var notes = new List<LocalNote>();
        while (reader.Read()) notes.Add(DeserializeNote(reader.GetString(0)));
        return [.. notes];
    }

    private static LocalNote? GetNote(SqliteConnection connection, SqliteTransaction? transaction, string id)
    {
        using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = "SELECT json FROM notes WHERE id = $id";
        command.Parameters.AddWithValue("$id", id);
        return command.ExecuteScalar() is string json ? DeserializeNote(json) : null;
    }

    private static LocalNote DeserializeNote(string value) =>
        JsonSerializer.Deserialize<LocalNote>(value, Json) ?? throw new InvalidDataException("Invalid saved note.");

    private static void WriteNote(SqliteConnection connection, SqliteTransaction transaction, LocalNote note)
    {
        using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = """
            INSERT INTO notes (id, version, owner_id, updated_at, json)
            VALUES ($id, $version, $owner, $updated, $json)
            ON CONFLICT (id) DO UPDATE SET version = excluded.version, owner_id = excluded.owner_id,
                updated_at = excluded.updated_at, json = excluded.json
            """;
        command.Parameters.AddWithValue("$id", note.Id);
        command.Parameters.AddWithValue("$version", note.Version);
        command.Parameters.AddWithValue("$owner", (object?)note.CloudOwnerId ?? DBNull.Value);
        command.Parameters.AddWithValue("$updated", DateTimeOffset.Parse(note.UpdatedAt, CultureInfo.InvariantCulture).UtcDateTime.ToString("O", CultureInfo.InvariantCulture));
        command.Parameters.AddWithValue("$json", JsonSerializer.Serialize(note, Json));
        command.ExecuteNonQuery();
    }

    private sealed record BrowserChange(LocalNoteContext? Context, BrowserUpsert[]? Upserts, BrowserDelete[]? Deletes);
    private sealed record BrowserUpsert(LocalNote Note, string? ExpectedVersion);
    private sealed record BrowserDelete(string Id, string ExpectedVersion);
}
