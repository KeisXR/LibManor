using Microsoft.UI.Input;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Windows.System;

namespace LibManor;

public sealed class PanelHandle : ContentControl
{
    internal void SetCursor(FloatHandle edge)
    {
#if WINDOWS
        ProtectedCursor = InputSystemCursor.Create(edge switch
        {
            FloatHandle.Move => InputSystemCursorShape.SizeAll,
            FloatHandle.Bottom => InputSystemCursorShape.SizeNorthSouth,
            FloatHandle.BottomLeft => InputSystemCursorShape.SizeNortheastSouthwest,
            FloatHandle.BottomRight => InputSystemCursorShape.SizeNorthwestSoutheast,
            _ => InputSystemCursorShape.SizeWestEast
        });
#endif
    }
}

public sealed partial class MainPage
{
    // The user's choice survives temporary maximization and narrow windows, but is not persisted.
    private bool floating, isFloating, compactFloat;
    private FloatRect? floatPosition, notePosition;
    private FloatRect displayed;
    private double RoomHeight => Root.ActualHeight - TitleHeight.ActualHeight;

    private void ToggleFloating(object sender, RoutedEventArgs e)
    {
        floating = !isFloating;
        maximized = false;
        Fit();
    }

    private void PlaceInspector(bool overlay, double width)
    {
        isFloating = overlay;
        FloatButton.Visibility = If(Root.ActualWidth >= 1000);
        string text = overlay ? "右側に戻す" : "ウィンドウとして浮かせる";
        ToolTipService.SetToolTip(FloatButton, text);
        AutomationProperties.SetName(FloatButton, text);
        string expand = maximized ? "全面表示をやめる" : "全面表示";
        ToolTipService.SetToolTip(ExpandPanel, expand);
        AutomationProperties.SetName(ExpandPanel, expand);
        FloatIcon.Glyph = overlay ? "\uE8A1" : "\uE8A7";
        FloatGrip.Visibility = FloatStrip.Visibility = If(overlay);
        Inspector.HorizontalAlignment = overlay ? HorizontalAlignment.Left : HorizontalAlignment.Right;
        Inspector.VerticalAlignment = overlay ? VerticalAlignment.Top : VerticalAlignment.Stretch;
        Inspector.BorderThickness = new Thickness(overlay ? 1 : 0);
        Inspector.CornerRadius = new CornerRadius(overlay ? 8 : 0);
        if (overlay) { PlaceFloat(); return; }
        FloatEdges.Visibility = Visibility.Collapsed;
        Inspector.Margin = new Thickness(0);
        Inspector.Height = double.NaN;
        Inspector.Width = width;
        FitTabs(width);
    }

    private void PlaceFloat()
    {
        compactFloat = panel == Panel.Preview && editingSetId == null && PanelSelection().Length == 0;
        FloatEdges.Visibility = If(!compactFloat);
        displayed = FloatRect.Place(compactFloat ? notePosition : floatPosition, Root.ActualWidth, RoomHeight, compactFloat);
        Inspector.Margin = new Thickness(displayed.X, displayed.Y, 0, 0);
        Inspector.Width = displayed.Width;
        Inspector.Height = displayed.Height;
        FitTabs(displayed.Width);
    }

    private void MoveFloat(FloatRect? rect)
    {
        if (!isFloating || !details) return;
        if (compactFloat) notePosition = rect; else floatPosition = rect;
        PlaceFloat();
    }

    private void InitFloating()
    {
        InitSetSplitter();
        BindFloat(FloatGrip, FloatHandle.Move);
        BindFloat(FloatStrip, FloatHandle.Move);
        var menu = new MenuFlyout();
        ActionItem(menu, "位置とサイズを元に戻す", () => MoveFloat(null));
        FloatGrip.ContextFlyout = menu;
        FloatGrip.KeyDown += (_, e) =>
        {
            if (e.Key == VirtualKey.Home) { MoveFloat(null); e.Handled = true; return; }
            double x = e.Key == VirtualKey.Left ? -16 : e.Key == VirtualKey.Right ? 16 : 0;
            double y = e.Key == VirtualKey.Up ? -16 : e.Key == VirtualKey.Down ? 16 : 0;
            if (x == 0 && y == 0) return;
            var edge = Down(VirtualKey.Shift) ? FloatHandle.BottomRight : FloatHandle.Move;
            MoveFloat(displayed.Drag(edge, x, y, Root.ActualWidth, RoomHeight, compactFloat));
            e.Handled = true;
        };
        foreach (var edge in Enum.GetValues<FloatHandle>().Where(h => h != FloatHandle.Move))
        {
            bool corner = edge is FloatHandle.BottomLeft or FloatHandle.BottomRight;
            var grip = new PanelHandle
            {
                Width = corner ? 14 : edge == FloatHandle.Bottom ? double.NaN : 6,
                Height = corner ? 14 : edge == FloatHandle.Bottom ? 6 : double.NaN,
                HorizontalAlignment = edge switch
                {
                    FloatHandle.Left or FloatHandle.BottomLeft => HorizontalAlignment.Left,
                    FloatHandle.Bottom => HorizontalAlignment.Stretch,
                    _ => HorizontalAlignment.Right
                },
                VerticalAlignment = edge is FloatHandle.Left or FloatHandle.Right ? VerticalAlignment.Stretch : VerticalAlignment.Bottom,
                Background = new SolidColorBrush(Microsoft.UI.Colors.Transparent), IsTabStop = false
            };
            BindFloat(grip, edge);
            FloatEdges.Children.Add(grip);
        }
    }

    private void BindFloat(PanelHandle grip, FloatHandle edge)
    {
        if (grip.Content == null)
        {
            grip.HorizontalContentAlignment = HorizontalAlignment.Stretch;
            grip.VerticalContentAlignment = VerticalAlignment.Stretch;
            grip.Content = new Border { Background = grip.Background };
        }
        uint? captured = null;
        Windows.Foundation.Point start = default;
        FloatRect original = default;
        grip.SetCursor(edge);
        grip.ManipulationMode = Microsoft.UI.Xaml.Input.ManipulationModes.None;
        grip.PointerPressed += (_, e) =>
        {
            var point = e.GetCurrentPoint(Root);
            if (!point.Properties.IsLeftButtonPressed || captured.HasValue || !grip.CapturePointer(e.Pointer)) return;
            start = point.Position;
            original = displayed;
            captured = e.Pointer.PointerId;
            if (grip.IsTabStop) grip.Focus(FocusState.Pointer);
            e.Handled = true;
        };
        grip.PointerMoved += (_, e) =>
        {
            if (captured != e.Pointer.PointerId) return;
            var current = e.GetCurrentPoint(Root).Position;
            MoveFloat(original.Drag(edge, current.X - start.X, current.Y - start.Y,
                                   Root.ActualWidth, RoomHeight, compactFloat));
        };
        grip.PointerReleased += (_, e) =>
        {
            if (captured == e.Pointer.PointerId) grip.ReleasePointerCapture(e.Pointer);
        };
        grip.PointerCanceled += (_, e) =>
        {
            if (captured != e.Pointer.PointerId) return;
            MoveFloat(original);
            grip.ReleasePointerCapture(e.Pointer);
            captured = null;
        };
        grip.PointerCaptureLost += (_, _) => captured = null;
        if (edge == FloatHandle.Move)
            grip.DoubleTapped += (_, e) => { MoveFloat(null); e.Handled = true; };
    }
}
