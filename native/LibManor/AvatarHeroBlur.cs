using System;
using System.Buffers;
using System.Numerics;
using System.Threading;

namespace LibManor;

/// <summary>React's avatar-hero image filters, on cropped premultiplied BGRA8 pixels.</summary>
internal static class AvatarHeroBlur
{
    internal static void Apply(byte[] pixels, int width, int height, double pixelsPerDip,
        bool portrait, CancellationToken cancellation)
    {
        cancellation.ThrowIfCancellationRequested();
        ArgumentNullException.ThrowIfNull(pixels);
        if (width <= 0 || height <= 0 || (long)width * height > pixels.Length / 4)
            throw new ArgumentException("背景画像の大きさが正しくありません。", nameof(pixels));
        if (!(pixelsPerDip > 0) || !double.IsFinite(pixelsPerDip))
            throw new ArgumentOutOfRangeException(nameof(pixelsPerDip));

        int size = width * height * 4;
        var pool = ArrayPool<byte>.Shared;
        var scratch = pool.Rent(size);
        byte[]? layer = null;
        try
        {
            if (portrait)
            {
                Blur(pixels, pixels, scratch, width, height, 48 * pixelsPerDip, 0, cancellation);
                Saturate(pixels, width, height, cancellation);
                return;
            }

            // Each backdrop-filter sees the result of the layers behind it.
            layer = pool.Rent(size);
            ApplyMask(2, .35, .55);
            ApplyMask(8, .50, .70);
            ApplyMask(24, .62, .85);

            void ApplyMask(int dip, double start, double end)
            {
                int row = (int)(start * height);
                Blur(pixels, layer, scratch, width, height, dip * pixelsPerDip, row, cancellation);
                int stride = width * 4;
                for (int y = row; y < height; y++)
                {
                    cancellation.ThrowIfCancellationRequested();
                    int offset = y * stride;
                    double position = (y + .5) / height;
                    if (position >= end)
                    {
                        Buffer.BlockCopy(layer, offset, pixels, offset, size - offset);
                        break;
                    }
                    int weight = Math.Max(0, (int)(256 * (position - start) / (end - start) + .5));
                    for (int i = offset; i < offset + stride; i++)
                        pixels[i] = (byte)(pixels[i] + (((layer[i] - pixels[i]) * weight + 128) >> 8));
                }
            }
        }
        finally
        {
            if (layer != null) pool.Return(layer);
            pool.Return(scratch);
        }
    }

    private static void Blur(byte[] pixels, byte[] result, byte[] scratch, int width, int height,
        double sigma, int firstRow, CancellationToken cancellation)
    {
        // Approximate the CSS Gaussian with three separable sliding windows.
        // Weight the outer samples so each window has variance sigma²/3,
        // including when the scaled radius is less than a pixel.
        double variance = sigma * sigma;
        int r = (int)(Math.Sqrt(variance + .25) - .5);
        double edge = (2 * r + 1) * (variance - r * (r + 1)) /
            (6.0 * (r + 1) * (r + 1) - 2 * variance);
        float scale = (float)(1 / (2 * r + 1 + 2 * edge));
        // Leave enough source rows above the mask for all three passes.
        int start = Math.Max(0, firstRow - 3 * (r + 1));
        int offset = start * width * 4;
        int rows = height - start;
        for (int pass = 0; pass < 3; pass++)
        {
            TransposeBlur((pass == 0 ? pixels : result).AsSpan(offset), scratch,
                width, rows, r, (float)edge, scale, cancellation);
            TransposeBlur(scratch, result.AsSpan(offset), rows, width, r, (float)edge, scale, cancellation);
        }
    }

    // Transposing on output lets both axes use contiguous reads and a single
    // running BGRA sum. Repeat edge pixels so the crop has no transparent rim.
    private static void TransposeBlur(ReadOnlySpan<byte> source, Span<byte> target, int width,
        int height, int r, float edge, float scale, CancellationToken cancellation)
    {
        static Vector4 Read(ReadOnlySpan<byte> row, int x)
        {
            int i = x * 4;
            return new Vector4(row[i], row[i + 1], row[i + 2], row[i + 3]);
        }

        for (int y = 0; y < height; y++)
        {
            cancellation.ThrowIfCancellationRequested();
            var row = source.Slice(y * width * 4, width * 4);
            var left = Read(row, 0);
            var sum = left * (r + 1);
            for (int k = 1; k <= r; k++) sum += Read(row, Math.Min(k, width - 1));
            int dst = y * 4;
            for (int x = 0; x < width; x++, dst += height * 4)
            {
                var right = Read(row, Math.Min(x + r + 1, width - 1));
                var color = (sum + (left + right) * edge) * scale + new Vector4(.5f);
                target[dst] = (byte)color.X;
                target[dst + 1] = (byte)color.Y;
                target[dst + 2] = (byte)color.Z;
                target[dst + 3] = (byte)color.W;
                left = Read(row, Math.Max(0, x - r));
                sum += right - left;
            }
        }
    }

    private static void Saturate(byte[] pixels, int width, int height, CancellationToken cancellation)
    {
        // CSS saturate(1.25) uses sRGB luminance coefficients. The matrix
        // is linear, so it also works directly on premultiplied channels.
        for (int y = 0; y < height; y++)
        {
            cancellation.ThrowIfCancellationRequested();
            int end = (y + 1) * width * 4;
            for (int i = y * width * 4; i < end; i += 4)
            {
                int luma = 72 * pixels[i] + 715 * pixels[i + 1] + 213 * pixels[i + 2];
                for (int c = i; c < i + 3; c++)
                    pixels[c] = (byte)Math.Clamp((5000 * pixels[c] - luma + 2000) / 4000, 0, pixels[i + 3]);
            }
        }
    }
}
