using System;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading;

namespace MoaCapture;

internal static class LocalAgentPairing
{
    private const int MaximumAttempts = 6;
    private const string PairFile = "pending-agent-link.json";
    private const string ApprovalFile = "pending-agent-approval.json";
    private const string LinkFile = "agent-link.json";

    private sealed record PendingLink(string CodeHash, DateTimeOffset ExpiresAt, int Attempts);
    private sealed record PendingApproval(string ChallengeHash, string Origin, DateTimeOffset ExpiresAt);
    private sealed record LinkedBrowser(string TokenHash, string Origin);

    internal static string DatabasePath => Path.Combine(AppPaths.DataDirectory, "local-notes.sqlite3");

    internal static string OpenPairing()
    {
        using var gate = EnterFileGate();
        var code = RandomNumberGenerator.GetInt32(100_000_000).ToString("D8", CultureInfo.InvariantCulture);
        File.Delete(Path.Combine(AppPaths.DataDirectory, ApprovalFile));
        Write(PairFile, new PendingLink(Hash(code), DateTimeOffset.UtcNow.AddMinutes(5), 0));
        return code;
    }

    internal static void Approve(LocalAgentConnectionRequest request)
    {
        if (!IsPairingHex(request.Challenge) || !LocalAgentBridge.OriginAllowed(request.Origin)) throw new ArgumentException();
        using var gate = EnterFileGate();
        File.Delete(Path.Combine(AppPaths.DataDirectory, PairFile));
        Write(ApprovalFile, new PendingApproval(request.Challenge.ToUpperInvariant(), request.Origin, DateTimeOffset.UtcNow.AddMinutes(5)));
    }

    internal static string? CompleteApproval(string? verifier, string origin)
    {
        if (verifier is null || !IsPairingHex(verifier)) return null;
        using var gate = EnterFileGate();
        var pending = Read<PendingApproval>(ApprovalFile);
        if (pending is null || pending.ExpiresAt <= DateTimeOffset.UtcNow
            || !StringComparer.Ordinal.Equals(pending.Origin, origin) || !Matches(verifier, pending.ChallengeHash)) return null;
        return GrantBrowser(origin, ApprovalFile);
    }

    internal static bool IsLinked()
    {
        try { return Read<LinkedBrowser>(LinkFile) is not null; }
        catch (IOException) { return false; }
        catch (JsonException) { return false; }
    }

    internal static bool IsAuthorized(string? authorization, string origin)
    {
        const string prefix = "Bearer ";
        if (authorization is null || !authorization.StartsWith(prefix, StringComparison.Ordinal)
            || authorization.Length != prefix.Length + 43)
            return false;
        var link = Read<LinkedBrowser>(LinkFile);
        return link is not null && StringComparer.Ordinal.Equals(link.Origin, origin)
            && Matches(authorization[prefix.Length..], link.TokenHash);
    }

    internal static string? Pair(string? code, string origin)
    {
        if (code is not { Length: 8 } || !IsDigits(code)) return null;
        using var gate = EnterFileGate();
        var pending = Read<PendingLink>(PairFile);
        if (pending is null || pending.ExpiresAt <= DateTimeOffset.UtcNow || pending.Attempts >= MaximumAttempts)
            return null;
        if (!Matches(code, pending.CodeHash))
        {
            Write(PairFile, pending with { Attempts = pending.Attempts + 1 });
            return null;
        }

        return GrantBrowser(origin, PairFile);
    }

    internal static void Clear()
    {
        using var gate = EnterFileGate();
        File.Delete(Path.Combine(AppPaths.DataDirectory, PairFile));
        File.Delete(Path.Combine(AppPaths.DataDirectory, ApprovalFile));
        File.Delete(Path.Combine(AppPaths.DataDirectory, LinkFile));
    }

    internal static bool IsPairingHex(string? text)
    {
        if (text is not { Length: 64 }) return false;
        foreach (char character in text)
            if (character is not (>= '0' and <= '9' or >= 'a' and <= 'f')) return false;
        return true;
    }

    // Callers hold the pairing gate, so an approval cannot yield more than one token.
    private static string GrantBrowser(string origin, string pendingFile)
    {
        var token = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32))
            .TrimEnd('=').Replace('+', '-').Replace('/', '_');
        File.Delete(Path.Combine(AppPaths.DataDirectory, pendingFile));
        Write(LinkFile, new LinkedBrowser(Hash(token), origin));
        return token;
    }

    private static bool IsDigits(string text)
    {
        foreach (char character in text)
            if (character is < '0' or > '9') return false;
        return true;
    }

    private static string Hash(string value) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(value)));

    private static bool Matches(string value, string hash) => CryptographicOperations.FixedTimeEquals(
        Encoding.ASCII.GetBytes(Hash(value)), Encoding.ASCII.GetBytes(hash));

    private static T? Read<T>(string filename)
    {
        string path = Path.Combine(AppPaths.DataDirectory, filename);
        try
        {
            using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            if (stream.Length > 4_096) throw new InvalidDataException("Invalid local agent link state.");
            return JsonSerializer.Deserialize<T>(stream);
        }
        catch (FileNotFoundException) { return default; }
    }

    private static void Write<T>(string filename, T value)
    {
        string path = Path.Combine(AppPaths.DataDirectory, filename);
        string temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            using (var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write))
            {
                JsonSerializer.Serialize(stream, value);
                stream.Flush(flushToDisk: true);
            }
            File.Move(temporary, path, overwrite: true);
        }
        finally { File.Delete(temporary); }
    }

    // The pairing dialog and loopback service can update the same grant from different processes.
    private static IDisposable EnterFileGate()
    {
        var name = @"Local\MoaAgentPair-" + Hash(AppPaths.DataDirectory.ToUpperInvariant())[..24];
        var mutex = new Mutex(false, name);
        try
        {
            try
            {
                if (!mutex.WaitOne(TimeSpan.FromSeconds(3))) throw new IOException("Local agent pairing is busy.");
            }
            catch (AbandonedMutexException) { }
            return new PairingGate(mutex);
        }
        catch
        {
            mutex.Dispose();
            throw;
        }
    }

    private sealed class PairingGate(Mutex mutex) : IDisposable
    {
        public void Dispose()
        {
            mutex.ReleaseMutex();
            mutex.Dispose();
        }
    }
}
