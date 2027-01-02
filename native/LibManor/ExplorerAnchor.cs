using System;

namespace LibManor;

internal sealed record ExplorerAnchor(string Id, int Index, double Top, double Height, double Viewport)
{
    internal double TargetTop(double height, double viewport)
    {
        static bool Measured(double value) => double.IsFinite(value) && value > 0;
        if (!double.IsFinite(Top) || !Measured(Height) || !Measured(Viewport) ||
            !Measured(height) || !Measured(viewport)) return 0;
        if (height == Height && viewport == Viewport) return Top;

        // Both layouts run from top-aligned to bottom-aligned. For a card
        // taller than the viewport the travel is negative, as is its top.
        double travel = Viewport - Height;
        double fraction = travel == 0 ? (Top > 0 ? 1 : 0) : Math.Clamp(Top / travel, 0, 1);
        return fraction * (viewport - height);
    }

    internal int Resolve(int count, Func<int, string> idAt)
    {
        if (count <= 0) return -1;
        if (!string.IsNullOrEmpty(Id))
        {
            if (Index >= 0 && Index < count && idAt(Index) == Id) return Index;
            for (int i = 0; i < count; i++)
                if (i != Index && idAt(i) == Id) return i;
        }
        return Math.Clamp(Index, 0, count - 1);
    }
}
