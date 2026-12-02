using System;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Automation.Peers;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Shapes;

namespace MoaCapture;

internal sealed class QuickCapturePanel : Border
{
    internal const int PreferredWidth = 330;
    private static readonly Brush SoftAccent = new SolidColorBrush(Color.FromRgb(243, 240, 255));
    private static readonly Brush ErrorText = new SolidColorBrush(Color.FromRgb(155, 50, 43));
    private readonly Func<string, Task<string>> save;
    private readonly Action dismiss;
    private readonly Grid content = new() { Margin = new Thickness(12) };
    private readonly TextBox editor;
    private readonly TextBlock placeholder;
    private readonly TextBlock status;
    private readonly Button saveButton;
    private bool saving;

    internal QuickCapturePanel(Action<CaptureMode> capture, Func<string, Task<string>> save, Action dismiss)
    {
        this.save = save;
        this.dismiss = dismiss;
        UseLayoutRounding = true;
        AutomationProperties.SetName(this, "모아 빠른 패널");

        Child = content;
        content.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        content.RowDefinitions.Add(new RowDefinition());
        var header = new StackPanel();
        content.Children.Add(header);

        var composer = new Grid();
        composer.ColumnDefinitions.Add(new ColumnDefinition());
        composer.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        header.Children.Add(composer);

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
        editor.TabIndex = 0;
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
        ShortcutSlot = new Border { Width = 42, Height = 42, Margin = new Thickness(0, 0, 0, 8), IsHitTestVisible = false };
        actions.Children.Add(ShortcutSlot);

        saveButton = IconButton("메모 저장 (Ctrl+Enter)", IconShape("M5,12 H19 M13,6 L19,12 L13,18", Brushes.White), primary: true);
        saveButton.TabIndex = 2;
        saveButton.Click += async (_, _) => await SaveAsync();
        actions.Children.Add(saveButton);

        status = Theme.Label("", 12);
        status.Foreground = Theme.Muted;
        status.Margin = new Thickness(1, 7, 1, 0);
        status.Visibility = Visibility.Collapsed;
        AutomationProperties.SetLiveSetting(status, AutomationLiveSetting.Polite);
        header.Children.Add(status);
        header.Children.Add(Divider());

        var menu = new StackPanel();
        foreach (var option in CaptureOptions.Modes)
            menu.Children.Add(MenuButton(option.Label, CaptureIcon(option.Mode), () => capture(option.Mode)));
        menu.Children.Add(Divider());
        menu.Children.Add(MenuButton("에이전트 연결", "M9,7 H7 A5,5 0 0 0 7,17 H9 M15,7 H17 A5,5 0 0 1 17,17 H15 M8,12 H16", MoaPwaLauncher.OpenAgentSettings));
        var scroll = new ScrollViewer
        {
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
            Focusable = false,
            Content = menu,
        };
        Grid.SetRow(scroll, 1);
        content.Children.Add(scroll);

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

    internal bool IsSaving => saving;
    internal FrameworkElement ShortcutSlot { get; }
    internal event EventHandler? DesiredSizeChanged;

    internal void FocusEditor() => editor.Focus();

    internal double MeasureContentHeight(double width)
    {
        content.InvalidateMeasure();
        content.Measure(new Size(Math.Max(0, width), double.PositiveInfinity));
        return content.DesiredSize.Height;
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
            if (IsVisible && Window.GetWindow(this)?.IsActive == true)
                FocusEditor();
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
        InvalidateMeasure();
        DesiredSizeChanged?.Invoke(this, EventArgs.Empty);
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
