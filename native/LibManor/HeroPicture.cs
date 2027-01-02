using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;
#if WINDOWS
using Windows.Graphics.Imaging;
using System.Runtime.InteropServices.WindowsRuntime;
#endif

namespace LibManor;

// Only the avatar's host-approved local image or catalog thumbnail reaches here.
// No generated previews are written to the library.
internal sealed record HeroPicture(double Aspect, ImageSource Background, ImageSource? Portrait, bool LowResolution)
{
    internal static async Task<HeroPicture> Load(Uri source, int width, int height, double scale, CancellationToken token)
    {
        if (!source.IsFile || source.IsUnc) throw new ArgumentException(nameof(source));
#if WINDOWS
        var result = await Task.Run(() => Decode(source.LocalPath, width, height, scale, token), token);
        token.ThrowIfCancellationRequested();
        return new(result.Crop.Aspect, result.Background.Bitmap(), result.Portrait?.Bitmap(), result.Crop.LowResolution);
#else
        // Uno Skia keeps the source image and the shared theme fade.
        var image = new BitmapImage { CreateOptions = BitmapCreateOptions.IgnoreImageCache, DecodePixelHeight = 800 };
        using var file = await (await Windows.Storage.StorageFile.GetFileFromPathAsync(source.LocalPath)).OpenReadAsync();
        await image.SetSourceAsync(file);
        token.ThrowIfCancellationRequested();
        double ratio = (double)image.PixelWidth / Math.Max(1, image.PixelHeight);
        return new(ratio, image, ratio < AvatarHeroLayout.WideAspect ? image : null, false);
#endif
    }

#if WINDOWS
    private sealed record Surface(int Width, int Height, byte[] Pixels)
    {
        internal WriteableBitmap Bitmap()
        {
            var image = new WriteableBitmap(Width, Height);
            using (var buffer = image.PixelBuffer.AsStream()) buffer.Write(Pixels);
            image.Invalidate();
            return image;
        }
    }

    private static async Task<(AvatarHeroLayout.Crop Crop, Surface Background, Surface? Portrait)>
        Decode(string path, int width, int height, double scale, CancellationToken token)
    {
        using var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
        using var input = file.AsRandomAccessStream();
        var decoder = await BitmapDecoder.CreateAsync(input);
        token.ThrowIfCancellationRequested();
        var crop = AvatarHeroLayout.Cover(decoder.OrientedPixelWidth, decoder.OrientedPixelHeight, width, height, scale);

        async Task<Surface> Sample(int sw, int sh, int x, int y, int w, int h)
        {
            var transform = new BitmapTransform
            {
                ScaledWidth = (uint)sw, ScaledHeight = (uint)sh, InterpolationMode = BitmapInterpolationMode.Fant,
                Bounds = new BitmapBounds { X = (uint)x, Y = (uint)y, Width = (uint)w, Height = (uint)h }
            };
            var data = await decoder.GetPixelDataAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Premultiplied,
                transform, ExifOrientationMode.RespectExifOrientation, ColorManagementMode.ColorManageToSRgb);
            token.ThrowIfCancellationRequested();
            var pixels = data.DetachPixelData();
            if (pixels.Length != 4 * w * h) throw new InvalidDataException();
            return new(w, h, pixels);
        }

        var bg = await Sample(crop.ScaledWidth, crop.ScaledHeight, crop.Left, crop.Top, crop.Width, crop.Height);
        Surface? portrait = null;
        if (crop.PortraitHeight > 0)
        {
            int h = crop.PortraitHeight, w = Math.Max(1, (int)Math.Round(h * crop.Aspect));
            portrait = await Sample(w, h, 0, 0, w, h);
        }
        AvatarHeroBlur.Apply(bg.Pixels, bg.Width, bg.Height, crop.Density, portrait != null, token);
        return (crop, bg, portrait);
    }
#endif
}
