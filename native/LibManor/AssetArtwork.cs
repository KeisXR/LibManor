using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Shapes;
using Windows.Foundation;
using Windows.UI;

namespace LibManor;

// Local genre illustrations for items without a thumbnail. The same 100-unit
// drawing scales to a list row, a grid tile or the inspector.
public static class AssetArtwork
{
    public static UIElement Create(Asset item, double size)
    {
        var art = new Drawing();
        switch (item.Genre)
        {
            case "衣装" when item.Title.Contains("パーカー"): art.Hoodie(); break;
            case "衣装" when item.Title.Contains("カーディガン"): art.Jacket(0x739777, 0x436852, 0xe7eee2, true); break;
            case "衣装" when item.Title.Contains("レイン"): art.Jacket(0xe8a540, 0xab652d, 0xffefd1, false); break;
            case "衣装" when item.Title.Contains("コート"): art.Coat(); break;
            case "衣装": art.Dress(item.Title.Contains("セーラー")); break;
            case "髪型": art.Hair(item.Title.Contains("ロング")); break;
            case "アクセサリ" when item.Title.Contains("イヤリング"): art.Earrings(); break;
            case "アクセサリ": art.Bow(); break;
            case "ギミック" when item.Title.Contains("ランタン"): art.Lantern(); break;
            case "ギミック" when item.Title.Contains("カメラ"): art.Camera(); break;
            default: art.Package(); break;
        }
        return new Viewbox
        {
            Width = size, Height = size, IsHitTestVisible = false,
            Child = new Border
            {
                Background = Fill(art.Background), CornerRadius = new CornerRadius(9),
                Child = art.Canvas
            }
        };
    }

    private static SolidColorBrush Fill(uint rgb) =>
        new(Color.FromArgb(255, (byte)(rgb >> 16), (byte)(rgb >> 8), (byte)rgb));

    private sealed class Drawing
    {
        public readonly Canvas Canvas = new() { Width = 100, Height = 100 };
        public uint Background;
        private const uint White = 0xfffaf0, Gold = 0xffce70;

        private void Shape(uint color, params int[] xy)
        {
            var points = new PointCollection();
            for (var i = 0; i < xy.Length; i += 2)
                points.Add(new Point(xy[i], xy[i + 1]));
            Canvas.Children.Add(new Polygon { Points = points, Fill = Fill(color) });
        }

        private void Box(uint color, int x, int y, int w, int h, int radius = 0)
        {
            var box = new Rectangle { Width = w, Height = h, RadiusX = radius, RadiusY = radius, Fill = Fill(color) };
            Microsoft.UI.Xaml.Controls.Canvas.SetLeft(box, x);
            Microsoft.UI.Xaml.Controls.Canvas.SetTop(box, y);
            Canvas.Children.Add(box);
        }

        private void Star(int x, int y, int r, uint color = Gold)
        {
            int d = r / 3;
            Shape(color, x,y-r, x+d,y-d, x+r,y, x+d,y+d, x,y+r, x-d,y+d, x-r,y, x-d,y-d);
        }

        public void Dress(bool sailor)
        {
            Background = sailor ? 0xdaf0f6u : 0xe5e4f6u;
            uint dark = sailor ? 0x24577du : 0x39365fu;
            uint main = sailor ? 0x4b90b5u : 0x6864a0u;
            Shape(dark, 35,47, 65,47, 85,80, 68,87, 50,89, 32,87, 15,80);
            Shape(main, 35,47, 65,47, 82,76, 67,82, 50,84, 33,82, 18,76);
            Shape(dark, 42,50, 36,83, 29,81);
            Shape(dark, 58,50, 64,83, 71,81);
            Shape(sailor ? White : main, 39,14, 61,14, 76,20, 84,37, 70,42, 65,32,
                64,49, 36,49, 35,32, 30,42, 16,37, 24,20);
            Shape(sailor ? dark : White, 30,17, 39,13, 50,24, 61,13, 70,17, 50,36);
            Shape(sailor ? 0xd44d50u : Gold, 40,28, 50,32, 60,28, 60,38, 50,35, 40,38);
            Box(dark, 34, 45, 32, 6, 2);
            Box(Gold, 46, 45, 8, 6, 1);
            if (!sailor) { Star(22, 58, 7); Star(77, 13, 5, White); Star(53, 70, 6); }
        }

        public void Hoodie()
        {
            Background = 0xddece9;
            Box(0x44807b, 29, 11, 42, 36, 16);
            Box(0x2d5558, 35, 17, 30, 24, 12);
            Shape(0x589892, 29,25, 50,36, 71,25, 83,34, 91,72, 77,77, 69,51,
                71,79, 29,79, 31,51, 23,77, 9,72, 17,34);
            Box(0x34706b, 29, 77, 42, 7, 2);
            Shape(0x407c76, 40,56, 60,56, 67,68, 65,73, 35,73, 33,68);
            Box(White, 43, 33, 3, 17, 1);
            Box(White, 54, 33, 3, 13, 1);
        }

        public void Jacket(uint main, uint dark, uint bg, bool knit)
        {
            Background = bg;
            Box(knit ? White : dark, 35, 13, 30, 48, 11);
            Shape(main, 34,15, 50,knit ? 46 : 28, 66,15, 80,24, 91,71, 76,75, 69,45,
                73,84, 27,84, 31,45, 24,75, 9,71, 20,24);
            Shape(dark, 34,15, 50,knit ? 46 : 28, 66,15, 70,19, 52,knit ? 53 : 35,
                52,84, 48,84, 48,knit ? 53 : 35, 30,19);
            Box(dark, 31, 57, 13, 12, 2);
            Box(dark, 56, 57, 13, 12, 2);
            if (!knit) Box(White, 29, 40, 42, 4);
            for (int y = 52; y <= 76; y += 12) Box(White, 48, y, 4, 4, 2);
        }

        public void Coat()
        {
            Background = 0xf4e1eb;
            Box(White, 30, 6, 12, 24, 6);
            Box(White, 58, 6, 12, 24, 6);
            Shape(0xc17892, 35,20, 65,20, 79,28, 91,62, 77,68, 68,44, 79,83,
                21,83, 32,44, 23,68, 9,62, 21,28);
            Box(White, 25, 18, 50, 17, 8);
            Box(White, 19, 79, 62, 9, 4);
            Box(0x9d5575, 48, 35, 4, 44);
            for (int y = 39; y <= 69; y += 15) Box(White, 46, y, 8, 8, 4);
        }

        public void Hair(bool longer)
        {
            Background = longer ? 0xf7e3d9u : 0xe8dfd9u;
            uint dark = longer ? 0x9e4e3eu : 0x573e45u;
            uint main = longer ? 0xcd7961u : 0x886069u;
            Box(dark, 18, 12, 64, longer ? 76 : 64, 30);
            if (longer) Shape(dark, 18,46, 82,46, 90,84, 72,80, 67,91, 35,91, 26,82, 10,86);
            Box(0xffdfc6, 27, 27, 46, 46, 22);
            Shape(main, 18,55, 19,33, 31,18, 50,12, 69,18, 81,33, 82,58, 70,69,
                67,43, 53,29, 55,43, 45,49, 46,37, 30,52, 27,68);
            Shape(0xe9b99d, 25,32, 34,22, 48,19, 36,26, 33,33);
            Box(dark, 37, 51, 4, 7, 2);
            Box(dark, 59, 51, 4, 7, 2);
            Star(73, 36, 8);
        }

        public void Earrings()
        {
            Background = 0x343956;
            foreach (int x in new[] { 31, 69 })
            {
                Box(Gold, x - 1, 24, 3, 25);
                Box(White, x - 6, 15, 12, 12, 6);
            }
            Box(Gold, 13, 42, 35, 35, 18);
            Box(Background, 23, 38, 31, 31, 16);
            Star(70, 61, 20);
            Star(47, 46, 6, White);
        }

        public void Bow()
        {
            Background = 0xf4e4e5;
            Shape(0x974966, 45,43, 55,43, 78,80, 62,76, 57,87, 50,60, 43,87, 38,76, 22,80);
            Shape(0xc57085, 50,37, 19,20, 11,27, 11,57, 21,62, 50,48, 79,62, 89,57,
                89,27, 81,20);
            Shape(0xa64c69, 19,36, 50,41, 81,36, 74,49, 50,45, 26,49);
            Box(0xe493a6, 40, 32, 20, 22, 6);
            Star(50, 43, 7, White);
        }

        public void Lantern()
        {
            Background = 0x304253;
            Box(Gold, 35, 9, 30, 32, 15);
            Box(Background, 39, 13, 22, 24, 11);
            Box(0xba6943, 28, 31, 44, 49, 7);
            Box(Gold, 34, 36, 32, 40, 4);
            Shape(White, 49,42, 59,60, 56,70, 44,70, 41,63);
            Box(0xe69d51, 23, 28, 54, 10, 4);
            Box(0xe69d51, 23, 77, 54, 9, 4);
            Star(17, 53, 7);
            Star(82, 21, 6, White);
        }

        public void Camera()
        {
            Background = 0xd5e4f5;
            Box(0x365172, 11, 30, 78, 49, 9);
            Box(0x365172, 32, 22, 35, 16, 5);
            Box(0x6483aa, 11, 41, 78, 26);
            Box(White, 30, 34, 40, 40, 20);
            Box(0x223654, 34, 38, 32, 32, 16);
            Box(0x87bede, 39, 42, 12, 12, 6);
            Star(78, 24, 12);
        }

        public void Package()
        {
            Background = 0xe4e8ed;
            Shape(0x8499b3, 16,32, 50,47, 50,86, 16,70);
            Shape(0x526888, 84,32, 50,47, 50,86, 84,70);
            Shape(0xa4b8d2, 16,32, 50,16, 84,32, 50,47);
            Shape(White, 30,25, 38,21, 70,38, 70,53, 62,57, 62,42);
        }
    }
}
