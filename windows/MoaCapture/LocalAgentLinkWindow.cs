using System;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Media;

namespace MoaCapture;

internal sealed class LocalAgentLinkWindow : Window
{
    internal LocalAgentLinkWindow(LocalAgentConnectionRequest? request)
    {
        Title = "모아 에이전트 연결";
        Icon = Brand.Image;
        Width = 430;
        SizeToContent = SizeToContent.Height;
        ResizeMode = ResizeMode.NoResize;
        WindowStartupLocation = WindowStartupLocation.CenterScreen;
        Background = Brushes.White;

        var panel = new StackPanel { Margin = new Thickness(23) };
        var heading = Theme.Label("이 PC의 모아에 에이전트 연결", 18, bold: true);
        heading.Margin = new Thickness(0, 0, 0, 10);
        panel.Children.Add(heading);
        panel.Children.Add(Theme.Label("연결하면 이 Windows 계정의 에이전트가 모아 창을 열지 않고 메모를 읽고 작성·수정하거나 휴지통으로 옮길 수 있습니다."));
        if (request is not null)
        {
            var origin = Theme.Label(request.Origin);
            origin.Margin = new Thickness(0, 9, 0, 0);
            AutomationProperties.SetName(origin, $"연결을 요청한 사이트 {request.Origin}");
            panel.Children.Add(origin);
        }
        var register = new CheckBox
        {
            Content = "이 PC의 Codex에 모아 도구 등록",
            IsChecked = true,
            Margin = new Thickness(0, 14, 0, 0),
            FontSize = 14
        };
        panel.Children.Add(register);
        TextBox? code = null;
        if (request is null)
        {
            code = Theme.TextBox("");
            code.IsReadOnly = true;
            code.Visibility = Visibility.Collapsed;
            code.HorizontalContentAlignment = HorizontalAlignment.Center;
            code.FontSize = 24;
            code.Margin = new Thickness(0, 12, 0, 0);
            AutomationProperties.SetName(code, "모아 연결 코드");
            panel.Children.Add(code);
        }

        var status = Theme.Label("");
        status.Foreground = Theme.Muted;
        status.Margin = new Thickness(0, 9, 0, 0);
        AutomationProperties.SetLiveSetting(status, AutomationLiveSetting.Polite);
        panel.Children.Add(status);
        var fallback = Theme.TextBox("");
        fallback.IsReadOnly = true;
        fallback.Visibility = Visibility.Collapsed;
        fallback.Margin = new Thickness(0, 10, 0, 0);
        AutomationProperties.SetName(fallback, "다른 에이전트의 MCP 실행 명령");
        panel.Children.Add(fallback);

        var buttons = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            HorizontalAlignment = HorizontalAlignment.Right,
            Margin = new Thickness(0, 15, 0, 0)
        };
        var close = Theme.Button(request is null ? "닫기" : "취소");
        close.IsCancel = true;
        close.Click += (_, _) => Close();
        buttons.Children.Add(close);
        var approve = Theme.Button("연결 허용", primary: true);
        approve.IsDefault = request is null;
        if (request is not null) Loaded += (_, _) => close.Focus();
        approve.Click += async (_, _) =>
        {
            approve.IsEnabled = false;
            approve.IsDefault = false;
            register.IsEnabled = false;
            try
            {
                LocalAgentStartup.StartBridge();
                if (request is not null)
                {
                    LocalAgentPairing.Approve(request);
                    status.Text = "Windows에서 연결을 허용했어요. 모아 설정으로 돌아가 연결 상태를 확인해 주세요.";
                }
                else if (code is not null)
                {
                    code.Text = LocalAgentPairing.OpenPairing();
                    code.Visibility = Visibility.Visible;
                    code.Focus();
                    code.SelectAll();
                    status.Text = "모아 설정에 이 코드를 입력하세요. 코드는 5분간 사용할 수 있어요.";
                }
                close.Content = "닫기";
            }
            catch (Exception exception) when (exception is System.IO.IOException or UnauthorizedAccessException
                or InvalidOperationException or System.ComponentModel.Win32Exception or System.Text.Json.JsonException)
            {
                AppPaths.Log(exception);
                status.Text = "이 PC의 연결 설정을 완료하지 못했어요. 다시 시도해 주세요.";
                approve.IsEnabled = true;
                register.IsEnabled = true;
                return;
            }

            fallback.Text = $"\"{LocalAgentStartup.McpExecutable}\" --mcp";
            fallback.Visibility = Visibility.Visible;
            if (register.IsChecked != true) return;
            try { status.Text += "\n" + await LocalAgentStartup.RegisterCodexAsync(); }
            catch (Exception exception) when (exception is System.IO.IOException or UnauthorizedAccessException
                or InvalidOperationException or System.ComponentModel.Win32Exception or System.Text.Json.JsonException)
            {
                AppPaths.Log(exception);
                status.Text += "\nCodex에 자동 등록하지 못했어요. 아래 경로로 로컬 MCP를 등록할 수 있습니다.";
            }
        };
        buttons.Children.Add(approve);
        panel.Children.Add(buttons);
        Content = panel;
    }

    internal static void Open(LocalAgentConnectionRequest? request)
    {
        var window = new LocalAgentLinkWindow(request);
        window.ShowDialog();
    }
}
