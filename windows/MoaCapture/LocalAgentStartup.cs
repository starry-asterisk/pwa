using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32;

namespace MoaCapture;

internal sealed record LocalAgentConnectionRequest(string Challenge, string Origin);

internal static class LocalAgentStartup
{
    private const string ConnectUri = "moa-agent://connect";
    private const string ProtocolRegistryPath = @"Software\Classes\moa-agent";
    private const string RunRegistryPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string RunName = "MoaCaptureLocalAgent";

    internal static bool IsConnectionArgument(string arg) => arg.StartsWith("moa-agent:", StringComparison.OrdinalIgnoreCase);

    internal static bool TryParseConnectionRequest(string argument, out LocalAgentConnectionRequest? request)
    {
        request = null;
        if (argument.Length > 512 || argument.Contains('#')) return false;
        int queryStart = argument.IndexOf('?');
        string address = queryStart < 0 ? argument : argument[..queryStart];
        if (!string.Equals(address, ConnectUri, StringComparison.OrdinalIgnoreCase)
            && !string.Equals(address, ConnectUri + "/", StringComparison.OrdinalIgnoreCase)) return false;
        if (queryStart < 0) return true; // Older PWA versions start the approved code flow.

        string? challenge = null;
        string? origin = null;
        foreach (string parameter in argument[(queryStart + 1)..].Split('&'))
        {
            string[] field = parameter.Split('=', 2);
            if (field.Length != 2) return false;
            if (field[0] == "challenge" && challenge is null) challenge = field[1];
            else if (field[0] == "origin" && origin is null) origin = Uri.UnescapeDataString(field[1]);
            else return false;
        }
        if (challenge is null || !LocalAgentPairing.IsPairingHex(challenge) || origin is null || !LocalAgentBridge.OriginAllowed(origin)) return false;
        request = new(challenge, origin);
        return true;
    }

    internal static void RegisterProtocol()
    {
        try
        {
            var launcher = InstalledExecutable();
            if (launcher is null) return;
            using var key = Registry.CurrentUser.CreateSubKey(ProtocolRegistryPath);
            key.SetValue("", "URL:모아 에이전트 연결");
            key.SetValue("URL Protocol", "");
            using var command = key.CreateSubKey(@"shell\open\command");
            command.SetValue("", $"\"{launcher}\" \"%1\"");
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or System.Security.SecurityException)
        {
            AppPaths.Log(exception);
        }
    }

    internal static void RemoveInstalledHandlers()
    {
        try
        {
            if (InstalledExecutable() is { } launcher)
            {
                using var command = Registry.CurrentUser.OpenSubKey(ProtocolRegistryPath + @"\shell\open\command");
                if (string.Equals(command?.GetValue("") as string, $"\"{launcher}\" \"%1\"", StringComparison.OrdinalIgnoreCase))
                    Registry.CurrentUser.DeleteSubKeyTree(ProtocolRegistryPath, throwOnMissingSubKey: false);
            }
            RemoveRunRegistration();
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or System.Security.SecurityException)
        {
            AppPaths.Log(exception);
        }
    }

    internal static void AfterPairing()
    {
        if (AppPaths.UsingExplicitDataDirectory || InstalledExecutable() is not { } launcher) return;
        try
        {
            using var key = Registry.CurrentUser.CreateSubKey(RunRegistryPath);
            key.SetValue(RunName, $"\"{launcher}\" --local-bridge");
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or System.Security.SecurityException)
        {
            AppPaths.Log(exception);
        }
    }

    internal static void RemoveRunRegistration()
    {
        if (AppPaths.UsingExplicitDataDirectory) return;
        try
        {
            using var run = Registry.CurrentUser.OpenSubKey(RunRegistryPath, writable: true);
            run?.DeleteValue(RunName, throwOnMissingValue: false);
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or System.Security.SecurityException)
        {
            AppPaths.Log(exception);
        }
    }

    internal static void StartBridge()
    {
        string executable = InstalledExecutable() ?? Environment.ProcessPath ?? throw new InvalidOperationException();
        var start = new ProcessStartInfo(executable) { UseShellExecute = false, CreateNoWindow = true };
        start.ArgumentList.Add("--local-bridge");
        if (AppPaths.UsingExplicitDataDirectory)
        {
            start.ArgumentList.Add("--data-dir");
            start.ArgumentList.Add(AppPaths.DataDirectory);
        }
        using var process = Process.Start(start);
    }

    internal static void ResumeBridge()
    {
        if (!LocalAgentPairing.IsLinked()) return;
        try { StartBridge(); }
        catch (Exception exception) when (exception is InvalidOperationException or System.ComponentModel.Win32Exception)
        {
            AppPaths.Log(exception);
        }
    }

    internal static async Task<string> RegisterCodexAsync()
    {
        string? codex = FindCodex();
        if (codex is null)
            return "Codex를 찾을 수 없어요. 아래 경로로 로컬 MCP를 등록할 수 있습니다.";

        // Codex starts the real apphost directly so it keeps the MCP stdio pipes.
        string mcp = McpExecutable;
        var listed = await RunCodexAsync(codex, ["mcp", "list", "--json"]);
        if (listed.ExitCode != 0) return "Codex 연결 목록을 열지 못했어요. 아래 경로를 사용해 주세요.";
        using var entries = JsonDocument.Parse(listed.Output);
        if (entries.RootElement.ValueKind != JsonValueKind.Array)
            return "Codex 연결 목록을 확인하지 못했어요. 아래 경로를 사용해 주세요.";
        foreach (var entry in entries.RootElement.EnumerateArray())
        {
            if (!entry.TryGetProperty("name", out var name) || name.GetString() != "moa") continue;
            if (entry.TryGetProperty("transport", out var transport)
                && transport.TryGetProperty("command", out var command)
                && string.Equals(command.GetString(), mcp, StringComparison.OrdinalIgnoreCase)
                && transport.TryGetProperty("args", out var arguments) && arguments.ValueKind == JsonValueKind.Array
                && arguments.EnumerateArray().Any(argument => argument.GetString() == "--mcp"))
                return "Codex에 연결되어 있어요. Codex를 다시 시작하면 모아 도구를 사용할 수 있습니다.";
            return "Codex에 다른 ‘moa’ 연결이 있어요. 아래 경로로 새 이름을 지정해 추가해 주세요.";
        }

        var added = await RunCodexAsync(codex, ["mcp", "add", "moa", "--", mcp, "--mcp"]);
        return added.ExitCode == 0
            ? "Codex에 연결했어요. Codex를 다시 시작하면 모아 도구를 사용할 수 있습니다."
            : "Codex에 자동 등록하지 못했어요. 아래 경로로 로컬 MCP를 등록할 수 있습니다.";
    }

    internal static string McpExecutable => Environment.ProcessPath ?? throw new InvalidOperationException();

    private static string? InstalledExecutable() => ResolveInstalledExecutable(Environment.ProcessPath);

    internal static string? ResolveInstalledExecutable(string? executable)
    {
        if (string.IsNullOrEmpty(executable) || !File.Exists(executable)) return null;
        string? current = Path.GetDirectoryName(executable);
        if (current is null || !string.Equals(Path.GetFileName(current), "current", StringComparison.OrdinalIgnoreCase))
            return null;
        var root = Directory.GetParent(current);
        // Velopack's root launcher is named after the display title; current is stable across updates.
        return root is not null && File.Exists(Path.Combine(root.FullName, "Update.exe")) ? executable : null;
    }

    private static string? FindCodex()
    {
        string bin = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "OpenAI", "Codex", "bin");
        if (Directory.Exists(bin))
        {
            var latestKnownBinary = Directory.EnumerateDirectories(bin)
                .Select(directory => Path.Combine(directory, "codex.exe"))
                .Where(File.Exists)
                .OrderByDescending(File.GetLastWriteTimeUtc)
                .FirstOrDefault();
            if (latestKnownBinary is not null) return latestKnownBinary;
        }

        foreach (var entry in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator))
        {
            var directory = entry.Trim().Trim('"');
            if (!Path.IsPathFullyQualified(directory)) continue;
            var executable = Path.Combine(directory, "codex.exe");
            if (File.Exists(executable)) return executable;
        }
        return null;
    }

    private static async Task<(int ExitCode, string Output)> RunCodexAsync(string codex, string[] args)
    {
        var start = new ProcessStartInfo(codex)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            WorkingDirectory = AppContext.BaseDirectory
        };
        foreach (var argument in args) start.ArgumentList.Add(argument);
        using var process = Process.Start(start) ?? throw new InvalidOperationException("Codex could not start.");
        process.StandardInput.Close();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var output = process.StandardOutput.ReadToEndAsync(timeout.Token);
        var error = process.StandardError.ReadToEndAsync(timeout.Token);
        try
        {
            await process.WaitForExitAsync(timeout.Token);
            await error;
            return (process.ExitCode, await output);
        }
        catch (OperationCanceledException)
        {
            try { process.Kill(); }
            catch (InvalidOperationException) { }
            return (-1, "");
        }
    }
}
