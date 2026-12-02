using System;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Threading;

namespace MoaCapture;

public sealed class EdgeWindow : Window
{
    private const double IdleOpacity = .58;
    private const int PanelOpenDelayMs = 50;
    private const int PanelCloseDelayMs = 260;
    private static readonly TimeSpan MotionDuration = TimeSpan.FromMilliseconds(230);
    private static readonly Color HandleColor = ((SolidColorBrush)Theme.Accent).Color;
    private static readonly Color ShortcutColor = Color.FromRgb(243, 240, 255);
    private readonly CaptureSettings settings;
    private readonly Button button;
    private readonly Image buttonIcon = new() { Source = Brand.Image, Width = 38, Height = 38 };
    private readonly SolidColorBrush buttonBackground = new(HandleColor);
    private readonly Grid viewport = new() { ClipToBounds = true };
    private readonly ScaleTransform iconScale = new();
    private readonly TranslateTransform slide = new();
    private readonly ContextMenu menu = new();
    private readonly QuickCapturePanel quickPanel;
    private readonly RectangleGeometry panelClip = new();
    private readonly Border panelSurface = new()
    {
        Background = Brushes.White, BorderBrush = Theme.Line, BorderThickness = new Thickness(1),
        CornerRadius = new CornerRadius(12), Visibility = Visibility.Collapsed,
    };
    // The extra hover area is sensed without making transparent pixels absorb clicks.
    private readonly DispatcherTimer hoverTimer = new(DispatcherPriority.Background) { Interval = TimeSpan.FromMilliseconds(40) };
    private EdgePlacement placement;
    private PhysicalRect surfaceBounds;
    private NativeMethods.POINT pressPoint;
    private long? hoveredSince, leftPanelSince;
    private bool panelOpen, suppressPanelUntilLeave;
    private bool pressing, dragging, expanded;

    public EdgeWindow(CaptureSettings settings, Action<CaptureMode> capture, Action checkUpdates, Action exit, Func<string, Task<string>> saveQuickNote)
    {
        this.settings = settings;
        Title = Brand.Name;
        Icon = Brand.Image;
        WindowStyle = WindowStyle.None;
        ResizeMode = ResizeMode.NoResize;
        AllowsTransparency = true;
        Background = Brushes.Transparent;
        Topmost = true;
        ShowInTaskbar = false;
        ShowActivated = false;
        Width = Height = EdgePlacement.ButtonSize;
        UseLayoutRounding = true;
        quickPanel = new QuickCapturePanel(capture, saveQuickNote, DismissPanel);
        quickPanel.DesiredSizeChanged += (_, _) => Dispatcher.BeginInvoke(DispatcherPriority.Loaded, new Action(() =>
        {
            if (panelOpen && IsVisible && !dragging)
                LayoutPanel(animate: false);
        }));
        panelSurface.Child = quickPanel;
        panelSurface.Clip = panelClip;
        viewport.Children.Add(panelSurface);
        button = Theme.Button("", primary: true);
        button.Opacity = IdleOpacity;
        button.Content = buttonIcon;
        button.Background = buttonBackground;
        button.Margin = button.Padding = new Thickness(0);
        button.BorderThickness = new Thickness(0);
        button.MinHeight = 0;
        button.Width = button.Height = EdgePlacement.ButtonSize;
        button.TabIndex = 1;
        button.HorizontalAlignment = HorizontalAlignment.Left;
        button.VerticalAlignment = VerticalAlignment.Top;
        button.RenderTransform = new TransformGroup { Children = new TransformCollection { iconScale, slide } };
        viewport.Children.Add(button);
        Content = viewport;
        KeyboardNavigation.SetTabNavigation(viewport, KeyboardNavigationMode.Cycle);
        AutomationProperties.SetName(button, "모아 캡처 빠른 패널");
        PreviewKeyDown += (_, args) =>
        {
            if (args.Key == Key.Escape && panelOpen && !menu.IsOpen)
            {
                args.Handled = true;
                DismissPanel();
            }
        };

        foreach (var mode in CaptureOptions.Modes)
            AddItem(mode.Label, () => capture(mode.Mode));
        menu.Items.Add(new Separator());
        AddItem("모아 열기", MoaPwaLauncher.Open);
        AddItem("에이전트 연결", MoaPwaLauncher.OpenAgentSettings);
        menu.Items.Add(new Separator());
        AddItem("버튼 위치 초기화", ResetPosition);
        AddItem("업데이트 확인", checkUpdates);
        menu.Items.Add(new Separator());
        AddItem("종료", exit);
        button.ContextMenu = menu;
        button.ContextMenuOpening += (_, _) =>
        {
            DismissPanel();
            SetExpanded(true);
        };
        menu.Closed += (_, _) => RefreshHover();
        button.Click += (_, _) => InvokeButton();

        button.MouseEnter += (_, _) => RefreshHover();
        button.MouseLeave += (_, _) => RefreshHover();
        hoverTimer.Tick += (_, _) => CheckHover();
        Closed += (_, _) => hoverTimer.Stop();
        button.PreviewMouseLeftButtonDown += (_, args) =>
        {
            pressPoint = PointerPosition(args);
            if (viewport.CaptureMouse())
            {
                pressing = true;
                args.Handled = true;
            }
        };
        viewport.PreviewMouseMove += TrackDrag;
        viewport.PreviewMouseLeftButtonUp += FinishDrag;
        viewport.LostMouseCapture += (_, args) =>
        {
            if (args.OriginalSource != viewport || !pressing)
                return;
            pressing = false;
            if (dragging)
            {
                dragging = false;
                ApplyDocking();
            }
            RefreshHover();
        };
        SourceInitialized += (_, _) => PlaceInitial();
        DpiChanged += (_, _) => Dispatcher.BeginInvoke(DispatcherPriority.Render, new Action(() =>
        {
            if (IsVisible)
                PositionWindow();
        }));
        IsVisibleChanged += (_, _) =>
        {
            if (IsVisible)
            {
                ApplyDocking();
                hoverTimer.Start();
                RefreshHover();
            }
            else
            {
                hoverTimer.Stop();
                HidePanel();
                pressing = dragging = expanded = false;
                viewport.ReleaseMouseCapture();
                suppressPanelUntilLeave = false;
                menu.IsOpen = false;
                PositionCompactButton(animate: false);
            }
        };
    }

    public void PlaceInitial()
    {
        NativeMethods.GetCursorPos(out var cursor);
        var monitor = NativeMethods.ClosestMonitor(settings.EdgeX ?? cursor.X, settings.EdgeY ?? cursor.Y);
        placement = EdgePlacement.Restore(monitor, settings.DockSide, settings.EdgeX, settings.EdgeY);
        ApplyDocking();
        RefreshHover();
    }

    private void TrackDrag(object sender, MouseEventArgs args)
    {
        if (!pressing)
            return;
        var cursor = PointerPosition(args);
        if (!dragging && !MovedPastDragThreshold(cursor))
            return;

        if (!dragging)
        {
            dragging = true;
            DismissPanel();
            expanded = true;
            PositionCompactButton(animate: false);
        }
        Place(EdgePlacement.DragBounds(NativeMethods.ClosestMonitor(cursor.X, cursor.Y), cursor.X, cursor.Y));
    }

    private void FinishDrag(object sender, MouseButtonEventArgs args)
    {
        if (!pressing)
            return;

        var cursor = PointerPosition(args);
        bool moved = dragging || MovedPastDragThreshold(cursor);
        pressing = false;
        dragging = false;
        args.Handled = true;
        viewport.ReleaseMouseCapture();
        if (!moved)
        {
            InvokeButton();
            return;
        }

        DismissPanel();
        placement = EdgePlacement.Snap(NativeMethods.ClosestMonitor(cursor.X, cursor.Y), cursor.X, cursor.Y);
        var anchor = placement.Anchor;
        settings.DockSide = placement.Edge;
        settings.EdgeX = anchor.X;
        settings.EdgeY = anchor.Y;
        SaveSettings();
        ApplyDocking();
        RefreshHover();
    }

    private NativeMethods.POINT PointerPosition(MouseEventArgs args)
    {
        var location = viewport.PointToScreen(args.GetPosition(viewport));
        return new((int)Math.Round(location.X), (int)Math.Round(location.Y));
    }

    private bool MovedPastDragThreshold(NativeMethods.POINT cursor) =>
        Math.Abs(cursor.X - pressPoint.X) >= SystemParameters.MinimumHorizontalDragDistance * placement.Monitor.ScaleX
        || Math.Abs(cursor.Y - pressPoint.Y) >= SystemParameters.MinimumVerticalDragDistance * placement.Monitor.ScaleY;

    private void PositionWindow()
    {
        if (dragging && NativeMethods.GetCursorPos(out var cursor))
            Place(EdgePlacement.DragBounds(NativeMethods.ClosestMonitor(cursor.X, cursor.Y), cursor.X, cursor.Y));
        else
            ApplyDocking();
    }

    private void RefreshHover() => Dispatcher.BeginInvoke(DispatcherPriority.Input, new Action(CheckHover));

    private void CheckHover()
    {
        if (!IsVisible || pressing || dragging || menu.IsOpen)
            return;
        if (placement.Monitor is null || !NativeMethods.GetCursorPos(out var cursor))
            return;

        bool overButton = button.IsMouseOver || placement.IsNearHandle(cursor);
        long now = Environment.TickCount64;
        if (panelOpen)
        {
            if (overButton || Contains(surfaceBounds, cursor) || quickPanel.IsSaving
                || (IsActive && (quickPanel.IsKeyboardFocusWithin || button.IsKeyboardFocusWithin)))
            {
                leftPanelSince = null;
                return;
            }

            leftPanelSince ??= now;
            if (now - leftPanelSince.Value < PanelCloseDelayMs)
                return;
            HidePanel(animate: true);
        }

        if (panelSurface.Visibility == Visibility.Visible)
            return;
        if (!overButton)
        {
            SetExpanded(false);
            hoveredSince = null;
            suppressPanelUntilLeave = false;
        }
        else if (!suppressPanelUntilLeave)
        {
            hoveredSince ??= now;
            if (now - hoveredSince.Value >= PanelOpenDelayMs)
                OpenPanel(focus: false);
        }
    }

    private void OpenPanel(bool focus)
    {
        if (!IsVisible || dragging || menu.IsOpen || placement.Monitor is null)
            return;
        leftPanelSince = null;
        if (!panelOpen)
        {
            panelOpen = true;
            panelSurface.Visibility = Visibility.Visible;
            LayoutPanel(animate: true);
        }
        if (focus)
        {
            Activate();
            quickPanel.FocusEditor();
        }
    }

    private void InvokeButton()
    {
        if (panelOpen)
        {
            DismissPanel();
            MoaPwaLauncher.Open();
        }
        else
            OpenPanel(focus: true);
    }

    private void DismissPanel()
    {
        suppressPanelUntilLeave = true;
        bool restoreFocus = IsActive && (quickPanel.IsKeyboardFocusWithin || button.IsKeyboardFocusWithin);
        HidePanel();
        if (restoreFocus && IsVisible)
            button.Focus();
    }

    private void HidePanel(bool animate = false)
    {
        hoveredSince = leftPanelSince = null;
        panelOpen = false;
        if (panelSurface.Visibility != Visibility.Visible)
            return;

        expanded = false;
        if (animate && IsVisible && SystemParameters.ClientAreaAnimation)
        {
            var handle = RelativeRect(placement.Bounds(), surfaceBounds);
            var parked = ParkedButton(handle);
            var clip = VisiblePart(parked, RelativeRect(surfaceBounds, surfaceBounds), handle);
            var animation = PanelTransition(panelClip.Rect, clip);
            animation.Completed += (_, _) =>
            {
                if (!panelOpen)
                    LayoutHandle();
            };
            PositionButton(parked, shortcut: false, animate: true);
            panelClip.Rect = clip;
            panelClip.BeginAnimation(RectangleGeometry.RectProperty, animation);
        }
        else
            LayoutHandle();
    }

    private void LayoutPanel(bool animate)
    {
        var current = CurrentButtonRect();
        var previous = surfaceBounds;
        var size = placement.PanelBounds(QuickCapturePanel.PreferredWidth, 1);
        var border = panelSurface.BorderThickness;
        double contentWidth = size.Width / placement.Monitor.ScaleX - border.Left - border.Right;
        double height = quickPanel.MeasureContentHeight(contentWidth) + border.Top + border.Bottom;
        surfaceBounds = placement.PanelBounds(QuickCapturePanel.PreferredWidth, (int)Math.Ceiling(height));
        var handle = RelativeRect(placement.Bounds(), surfaceBounds);
        var surface = RelativeRect(surfaceBounds, surfaceBounds);
        current.Offset((previous.Left - surfaceBounds.Left) / placement.Monitor.ScaleX,
            (previous.Top - surfaceBounds.Top) / placement.Monitor.ScaleY);
        bool useMotion = animate && SystemParameters.ClientAreaAnimation;
        var origin = VisiblePart(current, surface, handle);
        panelClip.Rect = surface;
        panelClip.BeginAnimation(RectangleGeometry.RectProperty, useMotion ? PanelTransition(origin, surface) : null);
        Place(surfaceBounds);

        // The shell grows within the same HWND while the same button travels to its shortcut slot.
        panelSurface.Measure(surface.Size);
        panelSurface.Arrange(surface);
        var slot = quickPanel.ShortcutSlot;
        var shortcut = slot.TransformToAncestor(viewport).TransformBounds(new Rect(slot.RenderSize));
        if (shortcut.IsEmpty || shortcut.Width <= 0 || shortcut.Height <= 0)
            shortcut = handle;
        button.Width = handle.Width;
        button.Height = handle.Height;
        button.ToolTip = "모아 열기";
        AutomationProperties.SetName(button, "모아 열기");
        PositionButton(shortcut, shortcut: true, animate: useMotion, initial: current);
    }

    private void LayoutHandle()
    {
        panelSurface.Visibility = Visibility.Collapsed;
        panelClip.BeginAnimation(RectangleGeometry.RectProperty, null);
        surfaceBounds = placement.Bounds();
        var handle = RelativeRect(surfaceBounds, surfaceBounds);
        button.Width = handle.Width;
        button.Height = handle.Height;
        button.ToolTip = null;
        AutomationProperties.SetName(button, "모아 캡처 빠른 패널");
        PositionCompactButton(animate: false);
        if (!dragging)
            Place(surfaceBounds);
    }

    private Rect RelativeRect(PhysicalRect area, PhysicalRect origin) => new(
        (area.Left - origin.Left) / placement.Monitor.ScaleX, (area.Top - origin.Top) / placement.Monitor.ScaleY,
        area.Width / placement.Monitor.ScaleX, area.Height / placement.Monitor.ScaleY);

    private static bool Contains(PhysicalRect area, NativeMethods.POINT cursor) =>
        cursor.X >= area.Left && cursor.X < area.Right && cursor.Y >= area.Top && cursor.Y < area.Bottom;

    private static Rect VisiblePart(Rect area, Rect surface, Rect fallback)
    {
        var visible = Rect.Intersect(area, surface);
        return visible.IsEmpty || visible.Width <= 0 || visible.Height <= 0 ? fallback : visible;
    }

    private static RectAnimation PanelTransition(Rect from, Rect to) => new(from, to, MotionDuration)
    {
        EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut },
        FillBehavior = FillBehavior.Stop,
    };

    private void SetExpanded(bool value)
    {
        if (expanded == value || !IsVisible)
            return;
        expanded = value;
        PositionCompactButton(animate: true);
    }

    private Rect ParkedButton(Rect handle)
    {
        double x = Math.Max(0, handle.Width - EdgePlacement.HandleThickness);
        double y = Math.Max(0, handle.Height - EdgePlacement.HandleThickness);
        var offset = placement.Edge switch
        {
            DockEdge.Left => new Vector(-x, 0),
            DockEdge.Right => new Vector(x, 0),
            DockEdge.Top => new Vector(0, -y),
            _ => new Vector(0, y),
        };
        handle.Offset(offset);
        return handle;
    }

    private Rect CurrentButtonRect() => new(slide.X, slide.Y, button.Width * iconScale.ScaleX, button.Height * iconScale.ScaleY);

    private void PositionCompactButton(bool animate)
    {
        var handle = new Rect(0, 0, button.Width, button.Height);
        PositionButton(expanded ? handle : ParkedButton(handle), shortcut: false, animate: animate && SystemParameters.ClientAreaAnimation);
    }

    private void PositionButton(Rect target, bool shortcut, bool animate, Rect? initial = null)
    {
        var from = initial ?? CurrentButtonRect();
        double fromOpacity = button.Opacity;
        Color fromColor = buttonBackground.Color;
        double opacity = shortcut || expanded ? 1 : IdleOpacity;
        double scaleX = target.Width / button.Width;
        double scaleY = target.Height / button.Height;
        Color color = shortcut ? ShortcutColor : HandleColor;
        slide.X = target.X;
        slide.Y = target.Y;
        iconScale.ScaleX = scaleX;
        iconScale.ScaleY = scaleY;
        button.Opacity = opacity;
        buttonBackground.Color = color;
        slide.BeginAnimation(TranslateTransform.XProperty, Transition(from.X, target.X, animate));
        slide.BeginAnimation(TranslateTransform.YProperty, Transition(from.Y, target.Y, animate));
        iconScale.BeginAnimation(ScaleTransform.ScaleXProperty, Transition(from.Width / button.Width, scaleX, animate));
        iconScale.BeginAnimation(ScaleTransform.ScaleYProperty, Transition(from.Height / button.Height, scaleY, animate));
        button.BeginAnimation(OpacityProperty, Transition(fromOpacity, opacity, animate));
        buttonBackground.BeginAnimation(SolidColorBrush.ColorProperty, animate && fromColor != color
            ? new ColorAnimation(fromColor, color, MotionDuration)
            {
                EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut },
                FillBehavior = FillBehavior.Stop,
            }
            : null);
    }

    private static DoubleAnimation? Transition(double from, double to, bool animate) => animate && from != to
        ? new DoubleAnimation(from, to, MotionDuration)
        {
            EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut },
            FillBehavior = FillBehavior.Stop
        }
        : null;

    private void ApplyDocking()
    {
        if (placement.Monitor is null)
            return;
        menu.Placement = placement.Edge switch
        {
            DockEdge.Left => PlacementMode.Right,
            DockEdge.Right => PlacementMode.Left,
            DockEdge.Top => PlacementMode.Bottom,
            _ => PlacementMode.Top
        };
        ContextMenuService.SetPlacement(button, menu.Placement);
        if (panelOpen)
            LayoutPanel(animate: false);
        else
            LayoutHandle();
    }

    private void Place(PhysicalRect bounds)
    {
        var handle = new WindowInteropHelper(this).Handle;
        if (handle != IntPtr.Zero)
            NativeMethods.Place(handle, bounds, show: false);
    }

    private void ResetPosition()
    {
        settings.DockSide = null;
        settings.EdgeX = settings.EdgeY = null;
        PlaceInitial();
        SaveSettings();
    }

    private void SaveSettings()
    {
        try { settings.Save(); }
        catch (Exception error) { AppPaths.Log(error); }
    }

    private void AddItem(string text, Action click)
    {
        var item = new MenuItem { Header = text };
        item.Click += (_, _) => click();
        menu.Items.Add(item);
    }
}
