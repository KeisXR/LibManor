using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Media;
using System.Runtime.CompilerServices;
using Windows.Foundation;

namespace LibManor;

internal static partial class ProjectPages
{
    // Project discovery can replace the whole page, and changing column count
    // recreates the rows. Keep the position for one render in this library only.
    private sealed class ProjectHover
    {
#if WINDOWS
        private readonly ConditionalWeakTable<FrameworkElement, RowHover> rows = new();
        private WeakReference<FrameworkElement>? current;
        private WeakReference<FrameworkElement>? listing;
        internal HoverTransfer<Point> Pointer { get; }

        internal ProjectHover() => Pointer = new(BrowseControls.NextRowFrame, Hit);

        internal void Register(FrameworkElement frame, RowHover hover) => rows.Add(frame, hover);

        internal void Attach(FrameworkElement page, FrameworkElement body)
        {
            Pointer.CancelLoad();
            current = new(page);
            listing = new(body);
            bool IsCurrent() => current != null && current.TryGetTarget(out var active) && active == page;
            BrowseControls.WatchHoverBoundary(page, Pointer, IsCurrent);
            page.Unloaded += (_, _) =>
            {
                // Refresh clears the page before attaching its replacement.
                // Give that synchronous handoff a chance to claim the point.
                if (!IsCurrent() || !Pointer.HasPosition) return;
                if (!page.DispatcherQueue.TryEnqueue(() =>
                {
                    if (IsCurrent() && !page.IsLoaded) Pointer.Forget();
                })) Pointer.Forget();
            };
        }

        private (RowHover? Row, bool Realizing) Hit(Point position)
        {
            if (current == null || !current.TryGetTarget(out var page) || page.Visibility != Visibility.Visible)
                return default;
            // Discovery can swap the entire page just before Loaded. Use
            // HoverTransfer's one extra render, never a timer or a polling loop.
            if (!page.IsLoaded || page.XamlRoot?.Content is not UIElement content) return (null, true);
            var hit = RowHover.FrontHit<DependencyObject>(
                VisualTreeHelper.FindElementsInHostCoordinates(position, content), VisualTreeHelper.GetParent);
            if (hit == null) return (null, true);
            RowHover? target = null;
            // A reflow can expose the ScrollViewer's presenter or border
            // before the new rows arrive. Check actual ancestors of the list,
            // not arbitrary borders in the header, scroll bar or a popup.
            bool realizing = hit is Microsoft.UI.Xaml.Controls.Panel;
            if (!realizing && listing != null && listing.TryGetTarget(out var body))
            {
                for (var parent = VisualTreeHelper.GetParent(body); parent != null && parent != page;
                    parent = VisualTreeHelper.GetParent(parent))
                    if (parent == hit) { realizing = true; break; }
            }
            for (; hit != null; hit = VisualTreeHelper.GetParent(hit))
            {
                if (hit == page) return (target, realizing);
                if (hit is FrameworkElement frame && rows.TryGetValue(frame, out var row))
                {
                    realizing = !frame.IsLoaded;
                    target = row;
                }
            }
            return default;
        }
#else
        internal HoverTransfer<Point>? Pointer => null;
        internal void Register(FrameworkElement frame, RowHover hover) { }
        internal void Attach(FrameworkElement page, FrameworkElement body) { }
#endif
    }
}
