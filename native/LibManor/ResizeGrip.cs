using Microsoft.UI.Input;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Windows.System;

namespace LibManor;

public sealed class ResizeGrip : Control
{
    public ResizeGrip()
    {
#if WINDOWS
        ProtectedCursor = InputSystemCursor.Create(InputSystemCursorShape.SizeWestEast);
#endif
        PointerEntered += (_, _) => Background = (Brush)Application.Current.Resources["SelectedBrush"];
        PointerExited += (_, _) => ClearValue(BackgroundProperty);
    }

    internal void Bind(Func<double> read, Action<double> update, Action save, int defaultWidth, int sign = 1)
    {
        uint? captured = null;
        double start = 0, stored = 0;
        PointerPressed += (_, e) =>
        {
            if (!IsTabStop || captured != null || !e.GetCurrentPoint(null).Properties.IsLeftButtonPressed) return;
            if (!CapturePointer(e.Pointer)) return;
            captured = e.Pointer.PointerId;
            start = e.GetCurrentPoint(null).Position.X;
            stored = read();
            e.Handled = true;
        };
        PointerMoved += (_, e) =>
        {
            if (captured == e.Pointer.PointerId) update(stored + (e.GetCurrentPoint(null).Position.X - start) * sign);
        };
        PointerReleased += (_, e) =>
        {
            if (captured != e.Pointer.PointerId) return;
            ReleasePointerCapture(e.Pointer);
        };
        PointerCaptureLost += (_, e) =>
        {
            if (captured == null) return;
            captured = null;
            save();
        };
        DoubleTapped += (_, e) => { update(defaultWidth); save(); e.Handled = true; };
        KeyDown += (_, e) =>
        {
            if (e.Key == VirtualKey.Home) update(defaultWidth);
            else if (e.Key is VirtualKey.Left or VirtualKey.Right) update(read() + (e.Key == VirtualKey.Left ? -16 : 16) * sign);
            else return;
            save();
            e.Handled = true;
        };
    }
}
