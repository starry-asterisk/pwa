using System;
using System.IO;
using System.Threading;
using System.Windows;
using Velopack;
namespace MoaCapture;

public static class Program
{
    [STAThread]
    public static int Main(string[] args)
    {
        bool isConnection = Array.Exists(args, LocalAgentStartup.IsConnectionArgument);
        LocalAgentConnectionRequest? connection = null;
        if (isConnection && (args.Length != 1 || !LocalAgentStartup.TryParseConnectionRequest(args[0], out connection))) return 1;

        // Velopack handles install/update lifecycle arguments before app initialization.
        VelopackApp.Build().SetAutoApplyOnStartup(false)
            .OnAfterInstallFastCallback(_ => LocalAgentStartup.RegisterProtocol())
            .OnAfterUpdateFastCallback(_ => LocalAgentStartup.RegisterProtocol())
            .OnBeforeUninstallFastCallback(_ => LocalAgentStartup.RemoveInstalledHandlers())
            .Run();

        AppPaths.Initialize(args);
        if (Array.IndexOf(args, "--mcp") >= 0) return RunHeadless(agent: true);
        if (Array.IndexOf(args, "--local-bridge") >= 0) return RunHeadless(agent: false);

        NativeMethods.SetProcessDpiAwarenessContext(new IntPtr(-4));
        if (isConnection)
        {
            using var enrollment = new Mutex(true, @"Local\MoaAgentEnrollment", out bool firstEnrollment);
            if (firstEnrollment)
            {
                _ = new Application();
                LocalAgentLinkWindow.Open(connection);
            }
            return 0;
        }
        using var mutex = new Mutex(true, "Local\\MoaCapture", out bool firstInstance);
        bool diagnostics = Array.IndexOf(args, "--self-test") >= 0;
        if (!firstInstance && !diagnostics)
        {
            MessageBox.Show("모아 캡처가 이미 실행 중입니다. 화면 가장자리의 모아 버튼을 눌러 주세요.", "모아 캡처", MessageBoxButton.OK, MessageBoxImage.Information);
            return 0;
        }
        if (!diagnostics)
        {
            DesktopUpdater.ApplyPendingOnCleanStart();
            LocalAgentStartup.RegisterProtocol();
            LocalAgentStartup.ResumeBridge();
        }
        try
        {
            var app = new CaptureApplication(args);
            return app.Run();
        }
        catch (Exception exception)
        {
            AppPaths.Log(exception);
            MessageBox.Show("모아 캡처를 시작하지 못했습니다. 앱을 다시 실행해 주세요.", "모아 캡처", MessageBoxButton.OK, MessageBoxImage.Error);
            return 1;
        }
    }

    private static int RunHeadless(bool agent)
    {
        try
        {
            if (agent && !LocalAgentPairing.IsLinked())
            {
                // Keep stdout for MCP messages only.
                using var stderr = new StreamWriter(Console.OpenStandardError()) { AutoFlush = true };
                stderr.WriteLine("Pair Moa with the Windows companion from the Moa settings first.");
                return 2;
            }
            if (agent)
            {
                LocalAgentStartup.ResumeBridge();
                return LocalMcpServer.RunAsync(new LocalNoteStore(LocalAgentPairing.DatabasePath), LocalAgentPairing.IsLinked)
                    .GetAwaiter().GetResult();
            }

            using var bridge = new Mutex(true, @"Local\MoaCaptureLocalBridge", out bool firstBridge);
            if (!firstBridge) return 0;
            return LocalAgentBridge.RunAsync(new LocalNoteStore(LocalAgentPairing.DatabasePath)).GetAwaiter().GetResult();
        }
        catch (Exception exception)
        {
            AppPaths.Log(new InvalidOperationException($"Local agent startup failed ({exception.GetType().Name})."));
            return 1;
        }
    }
}
