using System;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Automation.Peers;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Effects;
using System.Windows.Shapes;
using System.Windows.Threading;

namespace MoaCapture;

internal sealed class QuickCapturePanel : Window
{
    private const int PreferredWidth = 344;
    private static readonly Brush SoftAccent = new SolidColorBrush(Color.FromRgb(243, 240, 255));
    private static readonly Brush ErrorText = new SolidColorBrush(Color.FromRgb(155, 50, 43));
    private readonly Func<string, Task<string>> save;
    private readonly Action dismiss;
    private readonly Border card;
    private readonly TextBox editor;
    private readonly TextBlock placeholder;
    private readonly TextBlock status;
    private readonly Button saveButton;
    private EdgePlacement placement;
    private PhysicalRect bounds;
    private bool saving;

    internal QuickCapturePanel(Action<CaptureMode> capture, Func<string, Task<string>> save, Action dismiss)
    {
        this.save = save;
        this.dismiss = dismiss;
        Title = "모아 빠른 패널";
        Icon = Brand.Image;
        WindowStyle = WindowStyle.None;
        ResizeMode = ResizeMode.NoResize;
        AllowsTransparency = true;
        Background = Brushes.Transparent;
        Topmost = true;
        ShowInTaskbar = false;
        ShowActivated = false;
        UseLayoutRounding = true;
        WindowStartupLocation = WindowStartupLocation.Manual;

        var content = new StackPanel { Margin = new Thickness(12) };
        card = new Border
        {
            Margin = new Thickness(7), Padding = new Thickness(0),
            Background = Brushes.White, BorderBrush = Theme.Line, BorderThickness = new Thickness(1),
            CornerRadius = new CornerRadius(14),
            Effect = new DropShadowEffect { Color = Color.FromRgb(44, 49, 68), BlurRadius = 13, ShadowDepth = 2, Opacity = .18 },
            Child = new ScrollViewer
            {
                VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
                Focusable = false, Content = content
            }
        };
        Content = card;
        KeyboardNavigation.SetTabNavigation(content, KeyboardNavigationMode.Cycle);

        var composer = new Grid();
        composer.ColumnDefinitions.Add(new ColumnDefinition());
        composer.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        content.Children.Add(composer);

        var input = new Grid();
        composer.Children.Add(new Border
        {
            Height = 92, Margin = new Thickness(0, 0, 8, 0),
            CornerRadius = new CornerRadius(9), BorderThickness = new Thickness(1),
            BorderBrush = Theme.Line, Background = Brushes.White, Child = input
        });
        editor = Theme.TextBox("", multiline: true);
        editor.FontSize = 14;
        editor.BorderThickness = new Thickness(0);
        editor.Background = Brushes.Transparent;
        editor.Padding = new Thickness(11, 9, 7, 9);
        editor.MaxLength = LocalNoteStore.QuickNoteCharacterLimit;
        AutomationProperties.SetName(editor, "새로운 메모 본문");
        input.Children.Add(editor);
        placeholder = Theme.Label("새로운 메모 작성…", 14);
        placeholder.Foreground = Theme.Muted;
        placeholder.IsHitTestVisible = false;
        placeholder.Margin = new Thickness(11, 9, 7, 0);
        input.Children.Add(placeholder);

        var actions = new StackPanel();
        Grid.SetColumn(actions, 1);
        composer.Children.Add(actions);
        var open = IconButton("모아 열기", new Image { Source = Brand.Image, Width = 26, Height = 26 });
        open.Background = SoftAccent;
        open.Margin = new Thickness(0, 0, 0, 8);
        open.Click += (_, _) => RunAndDismiss(MoaPwaLauncher.Open);
        actions.Children.Add(open);

        saveButton = IconButton("메모 저장 (Ctrl+Enter)", IconShape("M5,12 H19 M13,6 L19,12 L13,18", Brushes.White), primary: true);
        saveButton.Click += async (_, _) => await SaveAsync();
        actions.Children.Add(saveButton);

        status = Theme.Label("", 12);
        status.Foreground = Theme.Muted;
        status.Margin = new Thickness(1, 7, 1, 0);
        status.Visibility = Visibility.Collapsed;
        AutomationProperties.SetLiveSetting(status, AutomationLiveSetting.Polite);
        content.Children.Add(status);

        content.Children.Add(Divider());
        foreach (var option in CaptureOptions.Modes)
        {
            if (option.Mode == CaptureMode.Recording)
                content.Children.Add(Divider());
            content.Children.Add(MenuButton(option.Label, CaptureIcon(option.Mode), () => capture(option.Mode)));
        }
        content.Children.Add(MenuButton("에이전트 연결", "M9,7 H7 A5,5 0 0 0 7,17 H9 M15,7 H17 A5,5 0 0 1 17,17 H15 M8,12 H16", LocalAgentLinkWindow.Open));

        editor.TextChanged += (_, _) =>
        {
            placeholder.Visibility = editor.Text.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
            if (!saving)
                SetStatus("");
            UpdateSaveButton();
        };
        DataObject.AddPastingHandler(editor, (_, args) =>
        {
            if (args.DataObject.GetData(DataFormats.UnicodeText) is string text
                && editor.Text.Length - editor.SelectionLength + text.Length > editor.MaxLength)
            {
                args.CancelCommand();
                SetStatus("메모는 10만 자 이하의 텍스트만 저장할 수 있어요.", error: true);
            }
        });
        UpdateSaveButton();
        SourceInitialized += (_, _) => ApplyNativeBounds();
        DpiChanged += (_, _) => Dispatcher.BeginInvoke(DispatcherPriority.Render, new Action(() =>
        {
            if (IsVisible)
                MoveTo(placement);
        }));
        PreviewKeyDown += async (_, args) =>
        {
            if (args.Key == Key.Escape)
            {
                args.Handled = true;
                dismiss();
            }
            else if (args.Key == Key.Enter && Keyboard.Modifiers == ModifierKeys.Control && editor.IsKeyboardFocusWithin)
            {
                args.Handled = true;
                await SaveAsync();
            }
        };
    }

    internal bool KeepOpen => saving || (IsActive && IsKeyboardFocusWithin);

    internal void OpenAt(EdgePlacement edge, bool focus)
    {
        MoveTo(edge);
        if (!IsVisible)
            Show();
        if (focus)
        {
            Activate();
            editor.Focus();
        }
    }

    internal void MoveTo(EdgePlacement edge)
    {
        placement = edge;
        var width = edge.PanelBounds(PreferredWidth, 1).Width;
        Width = width / edge.Monitor.ScaleX;
        card.Measure(new Size(Width, double.PositiveInfinity));
        bounds = edge.PanelBounds(PreferredWidth, (int)Math.Ceiling(card.DesiredSize.Height));
        Height = bounds.Height / edge.Monitor.ScaleY;
        ApplyNativeBounds();
    }

    internal bool ContainsPointer(NativeMethods.POINT cursor)
    {
        if (!IsVisible)
            return false;
        if (Contains(bounds, cursor))
            return true;
        // The gap between the handle and the panel belongs to the same hover target.
        var button = placement.Bounds();
        var corridor = placement.Edge switch
        {
            DockEdge.Left => new PhysicalRect(button.Right, button.Top, bounds.Left - button.Right, button.Height),
            DockEdge.Right => new PhysicalRect(bounds.Right, button.Top, button.Left - bounds.Right, button.Height),
            DockEdge.Top => new PhysicalRect(button.Left, button.Bottom, button.Width, bounds.Top - button.Bottom),
            _ => new PhysicalRect(button.Left, bounds.Bottom, button.Width, button.Top - bounds.Bottom)
        };
        return Contains(corridor, cursor);
    }

    private static bool Contains(PhysicalRect area, NativeMethods.POINT cursor) =>
        cursor.X >= area.Left && cursor.X < area.Right && cursor.Y >= area.Top && cursor.Y < area.Bottom;

    private void ApplyNativeBounds()
    {
        var handle = new WindowInteropHelper(this).Handle;
        if (handle != IntPtr.Zero && !bounds.IsEmpty)
            NativeMethods.Place(handle, bounds, show: false);
    }

    private async Task SaveAsync()
    {
        var body = editor.Text;
        if (saving || string.IsNullOrWhiteSpace(body))
            return;

        saving = true;
        editor.IsReadOnly = true;
        UpdateSaveButton();
        SetStatus("저장 중…");
        try
        {
            var message = await save(body);
            editor.Clear();
            SetStatus(message);
        }
        catch (ArgumentException error)
        {
            SetStatus(error.Message, error: true);
        }
        catch (Exception error)
        {
            AppPaths.Log(error);
            SetStatus("메모를 저장하지 못했어요. 다시 시도해 주세요.", error: true);
        }
        finally
        {
            saving = false;
            editor.IsReadOnly = false;
            UpdateSaveButton();
            if (IsActive)
                editor.Focus();
        }
    }

    private void UpdateSaveButton()
    {
        saveButton.IsEnabled = !saving && !string.IsNullOrWhiteSpace(editor.Text);
        saveButton.Opacity = saveButton.IsEnabled ? 1 : .5;
    }

    private void SetStatus(string message, bool error = false)
    {
        var visibility = message.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        if (status.Text == message && status.Visibility == visibility)
            return;
        status.Text = message;
        status.Visibility = visibility;
        status.Foreground = error ? ErrorText : Theme.Muted;
        UIElementAutomationPeer.FromElement(status)?.RaiseAutomationEvent(AutomationEvents.LiveRegionChanged);
        if (IsVisible)
            MoveTo(placement);
    }

    private void RunAndDismiss(Action action)
    {
        dismiss();
        action();
    }

    private Button MenuButton(string label, string geometry, Action action)
    {
        var icon = IconShape(geometry, Theme.Accent);
        icon.Margin = new Thickness(0, 0, 9, 0);
        var row = new StackPanel { Orientation = Orientation.Horizontal };
        row.Children.Add(icon);
        row.Children.Add(Theme.Label(label, 13, bold: true));
        var button = Theme.Button(label);
        button.Content = row;
        button.HorizontalContentAlignment = HorizontalAlignment.Left;
        button.Background = Brushes.Transparent;
        button.BorderBrush = Brushes.Transparent;
        button.Margin = new Thickness(0);
        button.Padding = new Thickness(8, 6, 8, 6);
        button.MinHeight = 34;
        // Menu actions stay left-aligned while their whole row remains clickable.
        var background = new FrameworkElementFactory(typeof(Border));
        background.SetValue(Border.CornerRadiusProperty, new CornerRadius(7));
        background.SetValue(Border.BackgroundProperty, Brushes.Transparent);
        background.Name = "MenuBackground";
        var presenter = new FrameworkElementFactory(typeof(ContentPresenter));
        presenter.SetValue(FrameworkElement.HorizontalAlignmentProperty, HorizontalAlignment.Left);
        presenter.SetValue(FrameworkElement.VerticalAlignmentProperty, VerticalAlignment.Center);
        presenter.SetValue(FrameworkElement.MarginProperty, button.Padding);
        background.AppendChild(presenter);
        var template = new ControlTemplate(typeof(Button)) { VisualTree = background };
        foreach (var property in new[] { IsMouseOverProperty, IsKeyboardFocusedProperty })
        {
            var highlight = new Trigger { Property = property, Value = true };
            highlight.Setters.Add(new Setter(Border.BackgroundProperty, SoftAccent, "MenuBackground"));
            template.Triggers.Add(highlight);
        }
        button.Template = template;
        AutomationProperties.SetName(button, label);
        button.Click += (_, _) => RunAndDismiss(action);
        return button;
    }

    private static Border Divider() => new()
    {
        Height = 1, Background = Theme.Line, Margin = new Thickness(0, 7, 0, 6)
    };

    private static Button IconButton(string label, UIElement icon, bool primary = false)
    {
        var button = Theme.Button(label, primary);
        button.Content = icon;
        button.ToolTip = label;
        button.Width = 42;
        button.Height = 42;
        button.Margin = new Thickness(0);
        button.Padding = new Thickness(0);
        AutomationProperties.SetName(button, label);
        return button;
    }

    private static string CaptureIcon(CaptureMode mode) => mode switch
    {
        CaptureMode.Region => "M9,4 H4 V9 M15,4 H20 V9 M20,15 V20 H15 M9,20 H4 V15",
        CaptureMode.Desktop => "M4,4 H20 V16 H4 Z M12,16 V21 M8,21 H16",
        CaptureMode.Window => "M4,4 H20 V20 H4 Z M4,9 H20 M7,6.5 H7.5 M10,6.5 H10.5",
        _ => "M4,6 H16 V18 H4 Z M16,10 L21,7 V17 L16,14"
    };

    private static Viewbox IconShape(string geometry, Brush color)
    {
        var canvas = new Canvas { Width = 24, Height = 24 };
        canvas.Children.Add(new Path
        {
            Data = Geometry.Parse(geometry), Stroke = color, StrokeThickness = 1.7,
            StrokeStartLineCap = PenLineCap.Round, StrokeEndLineCap = PenLineCap.Round, StrokeLineJoin = PenLineJoin.Round
        });
        return new Viewbox { Width = 19, Height = 19, Child = canvas, IsHitTestVisible = false };
    }
}
