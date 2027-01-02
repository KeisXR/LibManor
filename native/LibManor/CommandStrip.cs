using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Windows.Foundation;

namespace LibManor;

// Match the wrapping rows in assetExplorer.css. Keep adjacent controls together
// by passing their StackPanel as a single child. Nothing goes into an overflow menu.
public sealed partial class CommandStrip : Panel
{
    internal double? Spacing { get; init; }
    // On a wrapped line the controls start at the leading edge again.
    internal bool SeparateLast { get; init; }
    protected override Size MeasureOverride(Size availableSize) => Layout(availableSize.Width, false);
    protected override Size ArrangeOverride(Size finalSize)
    {
        Layout(finalSize.Width, true);
        return finalSize;
    }

    private Size Layout(double width, bool arrange)
    {
        var gap = Spacing ?? (width <= 540 ? 1 : 3);
        double x = 0, y = 0, height = 0, used = 0;
        foreach (var child in Children)
        {
            if (!arrange) child.Measure(new Size(width, double.PositiveInfinity));
            // Measure collapsed buttons too, so a later visibility change
            // (for example after a remote lookup) invalidates their layout.
            if (child.Visibility == Visibility.Collapsed) continue;
            var size = child.DesiredSize;
            if (x > 0 && x + size.Width > width)
            {
                y += height + (Spacing ?? 3);
                x = height = 0;
            }
            if (arrange && (child is FrameworkElement { HorizontalAlignment: HorizontalAlignment.Right } ||
                SeparateLast && x > 0 && child == Children[Children.Count - 1]))
                x = Math.Max(x, width - size.Width);
            if (arrange) child.Arrange(new Rect(x, y, size.Width, size.Height));
            height = Math.Max(height, size.Height);
            used = Math.Max(used, x + size.Width);
            x += size.Width + gap;
        }
        return new Size(used, height + y);
    }
}
