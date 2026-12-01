using System;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Media;

namespace MoaCapture;

internal sealed class LocalAgentLinkWindow : Window
{
    internal LocalAgentLinkWindow()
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
        var register = new CheckBox
        {
            Content = "이 PC의 Codex에 모아 도구 등록",
            IsChecked = true,
            Margin = new Thickness(0, 14, 0, 0),
            FontSize = 14
        };
        panel.Children.Add(register);
        var code = Theme.TextBox("");
        code.IsReadOnly = true;
        code.Visibility = Visibility.Collapsed;
        code.HorizontalContentAlignment = HorizontalAlignment.Center;
        code.FontSize = 24;
        code.Margin = new Thickness(0, 12, 0, 0);
        AutomationProperties.SetName(code, "모아 연결 코드");
        panel.Children.Add(code);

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
        var close = Theme.Button("닫기");
        close.IsCancel = true;
        close.Click += (_, _) => Close();
        buttons.Children.Add(close);
        var approve = Theme.Button("연결 허용", primary: true);
        approve.IsDefault = true;
        approve.Click += async (_, _) =>
        {
            approve.IsEnabled = false;
            approve.IsDefault = false;
            register.IsEnabled = false;
            try
            {
                code.Text = LocalAgentPairing.OpenPairing();
                LocalAgentStartup.StartBridge();
                code.Visibility = Visibility.Visible;
                code.Focus();
                code.SelectAll();
                status.Text = "모아 설정에 이 코드를 입력하세요. 코드는 5분간 사용할 수 있어요.";
                if (register.IsChecked == true)
                    status.Text += "\n" + await LocalAgentStartup.RegisterCodexAsync();
                fallback.Text = $"\"{LocalAgentStartup.McpExecutable}\" --mcp";
                fallback.Visibility = Visibility.Visible;
            }
            catch (Exception exception) when (exception is System.IO.IOException or UnauthorizedAccessException
                or InvalidOperationException or System.ComponentModel.Win32Exception or System.Text.Json.JsonException)
            {
                AppPaths.Log(exception);
                status.Text += "\n이 PC의 연결 설정을 완료하지 못했어요. 모아 캡처에서 다시 시도해 주세요.";
                approve.IsEnabled = code.Visibility != Visibility.Visible;
                register.IsEnabled = approve.IsEnabled;
            }
        };
        buttons.Children.Add(approve);
        panel.Children.Add(buttons);
        Content = panel;
    }

    internal static void Open()
    {
        var window = new LocalAgentLinkWindow();
        window.ShowDialog();
    }
}
