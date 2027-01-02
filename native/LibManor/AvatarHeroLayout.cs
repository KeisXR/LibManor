using System;
using System.IO;

namespace LibManor;

// The same breakpoints as avatarHero.ts and .avatar-hero in styles.css.
// All dimensions are DIP until the final sampling rectangle is calculated.
internal readonly record struct AvatarHeroLayout(double Height, int TitleSize, int Inset, int Bottom, double PortraitLimit)
{
    public const double WideAspect = 1.6;
    public const int LowResolutionWidth = 2000;

    internal static AvatarHeroLayout Measure(int size, double windowWidth, double windowHeight, double paneWidth)
    {
        bool narrow = windowWidth is > 0 and <= 860 || paneWidth is > 0 and < 590;
        bool low = windowHeight is > 0 and <= 820;
        double height = low ? Math.Max(180, windowHeight * .30) : narrow ? 220 : size == 400 ? 400 : 320;
        return new(height, low ? 28 : narrow ? 26 : 34, narrow ? 16 : 28,
            low || narrow ? 12 : 20, narrow ? .42 : .45);
    }

    internal readonly record struct Crop(int Width, int Height, int ScaledWidth, int ScaledHeight,
        int Left, int Top, double Density, double Aspect, int PortraitHeight, bool LowResolution);

    internal static Crop Cover(uint w, uint h, int width, int height, double scale)
    {
        if (w == 0 || h == 0 || (ulong)w * h > 64_000_000 || width < 1 || height < 1 ||
            !double.IsFinite(scale) || scale <= 0) throw new InvalidDataException();
        double aspect = (double)w / h;
        bool block = aspect < WideAspect;
        // The blurred backdrop and the sharp foreground have independent sampling budgets.
        double density = Math.Min(Math.Min(1920d / width, 800d / height), block ? .5 : scale);
        int x = Math.Max(1, (int)Math.Round(width * density)), y = Math.Max(1, (int)Math.Round(height * density));
        double bleed = block ? 120 * density : 0;
        double cover = Math.Max((x + bleed) / w, (y + bleed) / h) * (block ? 1.02 : 1);
        int sw = Math.Max(x, checked((int)Math.Ceiling(w * cover)));
        int sh = Math.Max(y, checked((int)Math.Ceiling(h * cover)));
        if ((long)sw * sh > 64_000_000) throw new InvalidDataException();
        int sharp = block ? (int)Math.Min(Math.Min(h, 1200), Math.Ceiling(height * scale)) : 0;
        return new(x, y, sw, sh, (sw - x) / 2, (int)Math.Round((sh - y) * (block ? .5 : .22)),
            density, aspect, sharp, !block && w < LowResolutionWidth);
    }
}
