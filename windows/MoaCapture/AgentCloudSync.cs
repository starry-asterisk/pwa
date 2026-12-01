using System;
using System.Net.Http;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace MoaCapture;

internal static class AgentCloudSync
{
    private const string ConfigurationKey = "native-cloud-sync";
    private static readonly HttpClient Http = new(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false })
    {
        Timeout = TimeSpan.FromSeconds(10),
    };

    public static void SetConfiguration(LocalNoteStore store, JsonElement configuration)
    {
        if (configuration.ValueKind == JsonValueKind.Null)
        {
            store.StoreSetting(ConfigurationKey, "");
            return;
        }

        SyncConfiguration? candidate;
        try { candidate = configuration.Deserialize<SyncConfiguration>(LocalNoteStore.Json); }
        catch (JsonException) { throw new ArgumentException("Invalid cloud sync configuration."); }
        var context = store.GetContext();
        if (candidate is null
            || !Uri.TryCreate(candidate.ProjectUrl, UriKind.Absolute, out Uri? address)
            || (address.Scheme != "https" && !(address.Scheme == "http" && address.IsLoopback))
            || address.UserInfo.Length != 0 || address.Query.Length != 0 || address.Fragment.Length != 0
            || address.AbsolutePath != "/"
            || candidate.PublicKey is null || candidate.PublicKey.Length is < 20 or > 4096
            || !Regex.IsMatch(candidate.PublicKey, @"^[a-zA-Z0-9._-]+$")
            || candidate.AgentToken is null || !Regex.IsMatch(candidate.AgentToken, @"\A[0-9a-f]{64}\z")
            || !Guid.TryParseExact(candidate.OwnerId, "D", out _) || !Guid.TryParseExact(candidate.DeviceId, "D", out _)
            || context?.OwnerId != candidate.OwnerId || context.DeviceId != candidate.DeviceId)
        {
            throw new ArgumentException("Invalid cloud sync configuration or linked account.");
        }

        var secret = JsonSerializer.SerializeToUtf8Bytes(candidate, LocalNoteStore.Json);
        try
        {
            var encrypted = ProtectedData.Protect(secret, null, DataProtectionScope.CurrentUser);
            store.StoreSetting(ConfigurationKey, Convert.ToBase64String(encrypted));
        }
        finally { CryptographicOperations.ZeroMemory(secret); }
    }

    public static async Task RunAsync(LocalNoteStore store, CancellationToken cancellationToken)
    {
        while (!cancellationToken.IsCancellationRequested)
        {
            try { await SynchronizeAsync(store, cancellationToken).ConfigureAwait(false); }
            catch (Exception exception) when (exception is HttpRequestException or TaskCanceledException or JsonException)
            {
                // Network outages and deployment transitions leave the outstanding local revision intact.
            }
            catch (Exception)
            {
                AppPaths.Log(new InvalidOperationException("Local agent cloud synchronization could not complete."));
            }

            try { await Task.Delay(TimeSpan.FromSeconds(12), cancellationToken).ConfigureAwait(false); }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { break; }
        }
    }

    private static bool IsCurrent(LocalNoteStore store, string encrypted, SyncConfiguration config)
    {
        var context = store.GetContext();
        return context?.OwnerId == config.OwnerId && context.DeviceId == config.DeviceId && context.SyncEnabled == true
            && store.GetSetting(ConfigurationKey) == encrypted;
    }

    private static async Task SynchronizeAsync(LocalNoteStore store, CancellationToken cancellationToken)
    {
        string? encrypted = store.GetSetting(ConfigurationKey);
        if (string.IsNullOrEmpty(encrypted)) return;

        SyncConfiguration? config;
        var secret = ProtectedData.Unprotect(Convert.FromBase64String(encrypted), null, DataProtectionScope.CurrentUser);
        try { config = JsonSerializer.Deserialize<SyncConfiguration>(secret, LocalNoteStore.Json); }
        finally { CryptographicOperations.ZeroMemory(secret); }
        if (config is null || !IsCurrent(store, encrypted, config)) return;

        foreach (var note in store.ReadBrowserState().Notes)
        {
            if (!note.Dirty || note.CloudOwnerId != config.OwnerId || note.AgentMutation is not ("create" or "update" or "trash"))
                continue;
            if (!IsCurrent(store, encrypted, config)) return;

            try
            {
                var result = await SaveAsync(config, note, cancellationToken).ConfigureAwait(false);
                if (!IsCurrent(store, encrypted, config)) return;

                if (result.Notify)
                {
                    await NotifyAsync(config, note, cancellationToken).ConfigureAwait(false);
                    if (!IsCurrent(store, encrypted, config)) return;
                }

                var current = result.Note?.ToLocal(config.OwnerId, note.Id);
                switch (result.Status)
                {
                    case "saved" when current?.Version == note.Version:
                        store.AcknowledgeCloudSave(note, current);
                        break;
                    case "purged":
                    case "superseded" when current is null:
                        store.DeleteIfCurrent(note.Id, note.Version);
                        break;
                    case "conflict" when current is not null && note.AgentMutation != "trash":
                        // Keep the server's winning note and preserve this PC's edit as a separate note.
                        var copy = note with
                        {
                            Id = Guid.NewGuid().ToString(),
                            Title = (note.Title.Length <= 487 ? note.Title : note.Title[..487]) + " (충돌 사본)",
                            Version = Guid.NewGuid().ToString(),
                            BaseVersion = null,
                            CloudOwnerId = config.OwnerId,
                            DeletedAt = null,
                            AgentMutation = null,
                            AgentEditVersion = null,
                        };
                        store.ResolveCloudConflictIfCurrent(current, note.Version, copy);
                        break;
                    case "conflict" when current is not null:
                        // A stale trash request must not discard another device's newer edit.
                        store.UpsertIfCurrent(current, note.Version);
                        break;
                    case "superseded" when current is not null:
                        store.UpsertIfCurrent(current, note.Version);
                        break;
                }
            }
            catch (HttpRequestException) when (!cancellationToken.IsCancellationRequested)
            {
                // Keep this revision for a retry. The next outstanding note can still proceed.
            }
        }
    }

    private static async Task<SaveResult> SaveAsync(
        SyncConfiguration config, LocalNote note, CancellationToken cancellationToken)
    {
        using var request = NewRequest(config, "/rest/v1/rpc/save_moa_agent_note");
        request.Content = JsonContent.Create(new
        {
            p_token = config.AgentToken,
            p_id = note.Id,
            p_data = new { note.Title, note.Body, note.Tags, note.Pinned, note.CreatedAt, note.UpdatedAt, note.DeletedAt, note.Attachments },
            p_version = note.Version,
            p_expected_version = note.BaseVersion,
            p_operation = note.AgentMutation,
        }, options: LocalNoteStore.Json);
        using var response = await Http.SendAsync(request, cancellationToken).ConfigureAwait(false);
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadFromJsonAsync<SaveResult>(LocalNoteStore.Json, cancellationToken).ConfigureAwait(false)
            ?? throw new JsonException("Missing note sync result.");
    }

    private static async Task NotifyAsync(SyncConfiguration config, LocalNote note, CancellationToken cancellationToken)
    {
        using var request = NewRequest(config, "/functions/v1/notify");
        request.Headers.Add("x-moa-agent-token", config.AgentToken);
        request.Content = JsonContent.Create(new { noteId = note.Id, note.Version }, options: LocalNoteStore.Json);
        using var response = await Http.SendAsync(request, cancellationToken).ConfigureAwait(false);
        response.EnsureSuccessStatusCode();
    }

    private static HttpRequestMessage NewRequest(SyncConfiguration config, string route)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, new Uri(new Uri(config.ProjectUrl), route));
        request.Headers.Add("apikey", config.PublicKey);
        return request;
    }

    private sealed record SyncConfiguration(string ProjectUrl, string PublicKey, string AgentToken, string OwnerId, string DeviceId);
    private sealed record SaveResult(string Status, CloudNote? Note, bool Notify);
    private sealed record CloudNote(
        string Id,
        [property: JsonPropertyName("owner_id")] string OwnerId,
        string Version,
        [property: JsonPropertyName("origin_device_id")] string OriginDeviceId,
        NoteContent Data)
    {
        public LocalNote ToLocal(string ownerId, string noteId)
        {
            if (OwnerId != ownerId || Id != noteId || Data is null)
                throw new JsonException("Unexpected note sync result.");
            return new LocalNote
            {
                Id = Id, CloudOwnerId = ownerId, Version = Version, BaseVersion = Version,
                OriginDeviceId = OriginDeviceId, Dirty = false, AgentEditVersion = null, AgentMutation = null,
                Title = Data.Title, Body = Data.Body, Tags = Data.Tags, Pinned = Data.Pinned,
                CreatedAt = Data.CreatedAt, UpdatedAt = Data.UpdatedAt, DeletedAt = Data.DeletedAt, Attachments = Data.Attachments,
            };
        }
    }

    private sealed record NoteContent(
        string Title, string Body, string[] Tags, bool Pinned, string CreatedAt, string UpdatedAt,
        string? DeletedAt, JsonElement[] Attachments);
}
