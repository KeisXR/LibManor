using System;

namespace LibManor;

// Keep the same geometry as src/floatingPanel.ts, relative to the area below the native title bar.
internal enum FloatHandle { Move, Left, Right, Bottom, BottomLeft, BottomRight }

internal readonly record struct FloatRect(double X, double Y, double Width, double Height)
{
    private const int Margin = 8, Inset = 16, MinWidth = 260, MinHeight = 220;
    private static double Pixel(double n) => Math.Floor(n + .5);

    public static FloatRect Place(FloatRect? saved, double width, double height, bool compact)
    {
        width = Math.Floor(width);
        height = Math.Floor(height);
        double maxW = Math.Max(0, width - Margin * 2), maxH = Math.Max(0, height - Margin * 2);
        double w = Math.Min(maxW, compact ? 320 : Math.Max(MinWidth,
            saved is { } rect ? Pixel(rect.Width) : Math.Min(420, width - 2 * Inset)));
        double h = Math.Min(maxH, compact ? 136 : Math.Max(MinHeight,
            saved is { } prior ? Pixel(prior.Height) : Math.Min(720, height - 2 * Inset)));
        double right = compact ? Math.Clamp(Math.Floor((width - w) / 2), Margin, Inset) : Inset;
        double top = compact ? Math.Clamp(Math.Floor((height - h) / 2), Margin, Inset) : Inset;
        return new(Math.Clamp(Pixel(saved?.X ?? width - w - right), Margin, Margin + maxW - w),
                   Math.Clamp(Pixel(saved?.Y ?? top), Margin, Margin + maxH - h), w, h);
    }

    public FloatRect Drag(FloatHandle edge, double dx, double dy, double width, double height, bool compact)
    {
        if (edge == FloatHandle.Move)
            return Place(this with { X = X + dx, Y = Y + dy }, width, height, compact);
        if (compact) return this;
        double left = X, w = Width, h = Height;
        if (edge is FloatHandle.Left or FloatHandle.BottomLeft)
        {
            left = Math.Max(Margin, Math.Min(X + Width - MinWidth, X + Pixel(dx)));
            w = X + Width - left;
        }
        if (edge is FloatHandle.Right or FloatHandle.BottomRight)
            w = Math.Min(Math.Floor(width) - Margin - X, Math.Max(MinWidth, w + dx));
        if (edge is FloatHandle.Bottom or FloatHandle.BottomLeft or FloatHandle.BottomRight)
            h = Math.Min(Math.Floor(height) - Margin - Y, Math.Max(MinHeight, h + dy));
        return Place(new FloatRect(left, Y, w, h), width, height, false);
    }
}
