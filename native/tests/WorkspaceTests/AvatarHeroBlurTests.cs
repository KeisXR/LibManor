using System;
using System.Threading;

namespace LibManor;

internal static class AvatarHeroBlurTests
{
    private static void Check(bool condition, string detail)
    {
        if (!condition) throw new InvalidOperationException("見出し画像のぼかし " + detail);
    }

    private static byte[] Step(int width, int height, bool vertical = false)
    {
        var data = new byte[width * height * 4];
        for (int y = 0; y < height; y++)
        for (int x = 0; x < width; x++)
        {
            int i = (y * width + x) * 4;
            bool white = vertical ? y >= height / 2 : x >= width / 2;
            data[i] = data[i + 1] = data[i + 2] = white ? (byte)255 : (byte)0;
            data[i + 3] = 255;
        }
        return data;
    }

    internal static void Run()
    {
        var wide = AvatarHeroLayout.Cover(2400, 1200, 1000, 320, 1);
        Check(wide.Top == 40 && wide.Left == 0 && !wide.LowResolution && wide.PortraitHeight == 0,
            "横長は上から22%の位置で切り抜く");
        var edge = AvatarHeroLayout.Cover(1600, 1000, 480, 400, 1);
        Check(edge.LowResolution && edge.Left == 80 && edge.Top == 0, "縦横比1.6から全面表示");
        var portrait = AvatarHeroLayout.Cover(900, 1200, 1100, 320, 2);
        Check(portrait.Height == 160 && portrait.PortraitHeight == 640 && !portrait.LowResolution,
            "縦長の前景は画面の拡大率、背景は縮小解像度を使う");
        var small = AvatarHeroLayout.Measure(400, 1180, 800, 850);
        Check(small.Height == 240 && small.TitleSize == 28, "低い画面では高さの30%");
        Check(AvatarHeroLayout.Measure(400, 1366, 873, 450).Height == 220, "狭い表示領域では220");
        Check(AvatarHeroLayout.Measure(400, 1366, 873, 1120).Height == 400, "大きい見出し");
        Check(AvatarHeroLayout.Measure(320, 1366, 873, 1120).Height == 320, "通常の見出し");
        try
        {
            AvatarHeroLayout.Cover(65536, 65536, 950, 320, 1);
            throw new InvalidOperationException("過大な画素数を拒否する");
        }
        catch (System.IO.InvalidDataException) { }

        // A step edge makes each blur radius measurable at a different
        // distance. The top 35% is unfiltered, even where a later pass
        // needs extra source rows to avoid a seam.
        const int width = 241, height = 200;
        var data = Step(width, height);
        var original = (byte[])data.Clone();
        AvatarHeroBlur.Apply(data, width, height, 1, false, default);
        Check(data.AsSpan(0, 70 * width * 4).SequenceEqual(original.AsSpan(0, 70 * width * 4)),
            "上部 35% は元画像を維持する");
        int At(int distance, int y) => data[(y * width + width / 2 - distance) * 4];
        Check(At(1, 89) is >= 43 and <= 57, "2 DIP のマスクの中間");
        Check(At(5, 99) < 5 && At(5, 119) is >= 29 and <= 47, "8 DIP は 50～70% で重なる");
        Check(At(18, 123) < 7 && At(18, 147) is >= 24 and <= 42
            && At(18, 175) is >= 53 and <= 74, "24 DIP は 62～85% で重なる");
        for (int i = 3; i < data.Length; i += 4)
            Check(data[i] == 255, "端の不透明度を維持する");

        // At one sigma from a step, a Gaussian transfers about 16% white.
        // The same physical distance should match at each raster scale.
        foreach (double scale in new[] { .2, .5, 1, 2 })
        {
            const int length = 601;
            var horizontal = Step(length, 1);
            var vertical = Step(1, length, true);
            AvatarHeroBlur.Apply(horizontal, length, 1, scale, true, default);
            AvatarHeroBlur.Apply(vertical, 1, length, scale, true, default);
            int x = length / 2 - (int)Math.Round(48 * scale);
            Check(horizontal[x * 4] is >= 34 and <= 49, "縦長画像の 48 DIP と表示倍率");
            Check(horizontal.AsSpan().SequenceEqual(vertical), "縦横のぼかしは同じ強さ");
        }

        byte[] color = [48, 96, 160, 190];
        AvatarHeroBlur.Apply(color, 1, 1, 1, true, default);
        Check(color.AsSpan().SequenceEqual(new byte[] { 33, 93, 173, 190 }), "BGRA の彩度を 1.25 倍");
        byte[] translucent = [0, 0, 80, 80];
        AvatarHeroBlur.Apply(translucent, 1, 1, 1, true, default);
        Check(translucent.AsSpan().SequenceEqual(new byte[] { 0, 0, 80, 80 }), "乗算済みの色はアルファ値以下");

        try
        {
            AvatarHeroBlur.Apply(original, width, height, 1, false, new CancellationToken(true));
            throw new InvalidOperationException("画像処理のキャンセルを無視しました");
        }
        catch (OperationCanceledException) { }
        Console.WriteLine("Avatar hero blur masks, scale, saturation and cancellation OK");
    }
}
