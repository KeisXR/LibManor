using System;

namespace LibManor;

// src/assetExplorer.css. Reserve the scroll lane even for short lists, so
// headers, rows and cards stay put when a search changes the result count.
internal readonly record struct ExplorerMeasure(double Shop, double Target, double Status,
    double Actions, int Columns, double CardWidth)
{
    public double ArtHeight => Math.Max(1, Math.Round((CardWidth - 20) / 1.2));
    // As in assetExplorer.css, collapse BOOTH before any of the three icons.
    internal double ActionWidth(bool editing) => !editing ? Actions : Target > 0 ? 136 : 80;
    internal static double HeaderLimit(double height) => Math.Max(54, Math.Floor(height) - 126);
    public static ExplorerMeasure Fit(double available)
    {
        var width = Math.Max(1, Math.Floor(available) - 14);
        var inside = Math.Max(0, width - 16);
        int columns = Math.Max(1, (int)((width - 2 + 12) / (178 + 12)));
        double card = Math.Max(1, Math.Floor((width - 2 + 12) / columns) - 12);
        // Keep the Unity action legible on the same line. Reuse the slack
        // beside the action icons before taking space from the title.
        const double status = 90;
        return available switch
        {
            > 730 => new(Math.Round(inside * .17), Math.Round(inside * .16), status, 110, columns, card),
            > 540 => new(0, 100, status, 110, columns, card),
            _ => new(0, 0, status, 56, columns, card)
        };
    }
}

// Same measurements and breakpoints as uiLayout.ts and rightPanel.ts, in effective pixels.
internal readonly record struct ShellLayout(double Left, double Genre, double List, double Panel,
    bool Overlay, bool Chips, bool CanCollapse)
{
    public static ShellLayout Fit(double width, double rail, double genre, bool railClosed,
        bool genreClosed, bool browse, bool open, double storedPanel, bool maximize, bool floating = false)
    {
        bool icons = railClosed || width <= 860;
        bool overlay = (width < 1000 || floating) && !maximize;
        double left = icons ? 60 : Math.Clamp(Math.Round(rail), 180, 360);
        double middle = Math.Clamp(Math.Round(genre), 160, 320);
        ShellLayout Measure(double g)
        {
            double gutters = g == 0 ? 6 : 12;
            double limit = Math.Max(240, Math.Min(1600, Math.Floor(Math.Min(width / 2,
                width - left - g - gutters - 6 - 360))));
            double panel = !open || overlay ? 0 : Math.Clamp(storedPanel, 240, limit);
            double room = width - gutters - (!overlay && open && !maximize ? panel + 6 : 0);
            double l = left;
            if (room - l - g < 480)
            {
                double slack = Math.Max(0, room - 480);
                if (!icons)
                    l = Math.Clamp(Math.Round(g > 52 ? slack * l / (l + g) : slack - g), 180, 360);
                if (g > 52) g = Math.Clamp(Math.Round(slack - l), 160, 320);
            }
            double list = Math.Max(0, room - l - g);
            if (open && maximize) panel = list;
            return new(l, g, list, panel, open && (overlay || maximize), false, false);
        }
        if (!browse) return Measure(0);
        var full = Measure(genreClosed ? 52 : middle);
        if (full.List >= 480) return full;
        return Measure(0) with { Chips = true, CanCollapse = !genreClosed && Measure(52).List >= 480 };
    }
}

internal readonly record struct PaneMotion(int Milliseconds, double X1, double Y1, double X2)
{
    // Both columns should settle together. Closing travels a little faster.
    public static PaneMotion Open => new(240, .22, .58, .26);
    public static PaneMotion Close => new(190, .24, .48, .30);
    // Solve x(t) for the same cubic-bezier that the WinUI storyboard uses.
    public double Progress(double time)
    {
        if (time <= 0 || time >= 1) return Math.Clamp(time, 0, 1);
        static double At(double t, double a, double b) =>
            t * (3 * (1 - t) * ((1 - t) * a + t * b) + t * t);
        double low = 0, high = 1;
        for (int i = 0; i < 16; i++)
        {
            double t = (low + high) / 2;
            if (At(t, X1, X2) < time) low = t; else high = t;
        }
        return At((low + high) / 2, Y1, 1);
    }
}
