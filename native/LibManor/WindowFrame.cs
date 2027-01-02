#if WINDOWS
using Microsoft.UI.Input;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Windows.Foundation;
using Windows.Graphics;

namespace LibManor;

public sealed partial class MainPage
{
    private nint pickerOwner;
    internal void AttachTitleBar(Window window)
    {
        pickerOwner = WinRT.Interop.WindowNative.GetWindowHandle(window);
        if (!AppWindowTitleBar.IsCustomizationSupported()) return;
        window.ExtendsContentIntoTitleBar = true;
        window.SetTitleBar(TitleArea);
        var bar = window.AppWindow.TitleBar;
        bar.PreferredHeightOption = TitleBarHeightOption.Tall;
        // Caption buttons are drawn outside the XAML tree and can otherwise
        // keep the system theme even when the title area uses a different one.
        void UpdateCaptionTheme() => bar.PreferredTheme = TitleArea.ActualTheme == ElementTheme.Light
            ? TitleBarTheme.Light : TitleBarTheme.Dark;
        TitleArea.ActualThemeChanged += (_, _) => UpdateCaptionTheme();
        var input = InputNonClientPointerSource.GetForWindowId(window.AppWindow.Id);
        void UpdateRegions()
        {
            if (TitleArea.XamlRoot == null) return;
            double scale = TitleArea.XamlRoot.RasterizationScale;
            var inset = Math.Ceiling(bar.RightInset / scale);
            if (PanelLauncher.Margin.Right != inset)
            {
                PanelLauncher.Margin = new Thickness(0, 0, inset, 0);
                DispatcherQueue.TryEnqueue(UpdateRegions);
            }
            RectInt32 Bounds(FrameworkElement child)
            {
                Rect r = child.TransformToVisual(Root).TransformBounds(new Rect(0, 0, child.ActualWidth, child.ActualHeight));
                return new((int)(r.X * scale), (int)(r.Y * scale),
                    (int)Math.Ceiling(r.Width * scale), (int)Math.Ceiling(r.Height * scale));
            }
            input.SetRegionRects(NonClientRegionKind.Passthrough,
                [Bounds(TitleButtons), Bounds(SearchArea), Bounds(PanelLauncher)]);
        }
        TitleArea.Loaded += (_, _) =>
        {
            UpdateCaptionTheme();
            UpdateRegions();
        };
        TitleArea.SizeChanged += (_, _) => DispatcherQueue.TryEnqueue(UpdateRegions);
        SearchArea.SizeChanged += (_, _) => DispatcherQueue.TryEnqueue(UpdateRegions);
        TitleButtons.SizeChanged += (_, _) => DispatcherQueue.TryEnqueue(UpdateRegions);
        PanelLauncher.SizeChanged += (_, _) => DispatcherQueue.TryEnqueue(UpdateRegions);
        var presenter = window.AppWindow.Presenter as OverlappedPresenter;
        if (presenter != null)
        {
            presenter.PreferredMinimumWidth = 760;
            presenter.PreferredMinimumHeight = 560;
        }
    }
}
#endif
