namespace RiftboundArt.Server.Imaging;

/// <summary>
/// Antialiased bicubic resizing, ported from Pillow's <c>ImagingResample</c>.
///
/// Why a port rather than SkiaSharp's own scaler: the model was trained on images
/// prepared by the Hugging Face image processor, which resizes with Pillow's BICUBIC
/// (resample=3). Pillow widens the filter when shrinking, so a downscale averages
/// every source pixel instead of point-sampling a few — Skia's cubic does not, and
/// would alias fine artwork detail into the embedding. Matching Pillow's arithmetic
/// (Keys a=-0.5, 22-bit fixed-point weights, a horizontal pass then a vertical one,
/// clamped to 8 bits in between) gives the same bytes the processor would, which a
/// unit test pins against output produced by Pillow itself.
/// </summary>
public static class Resampler
{
    private const int PrecisionBits = 32 - 8 - 2;
    private const double BicubicSupport = 2.0;
    private const double BicubicA = -0.5;

    public static RgbImage Resize(RgbImage source, int width, int height)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(width, 1);
        ArgumentOutOfRangeException.ThrowIfLessThan(height, 1);
        if (width == source.Width && height == source.Height) return source;

        var horizontal = width == source.Width ? source : ResizeHorizontal(source, width);
        return height == source.Height ? horizontal : ResizeVertical(horizontal, height);
    }

    private static double Bicubic(double x)
    {
        x = Math.Abs(x);
        if (x < 1.0) return ((BicubicA + 2.0) * x - (BicubicA + 3.0)) * x * x + 1;
        if (x < 2.0) return (((x - 5) * x + 8) * x - 4) * BicubicA;
        return 0.0;
    }

    /// <summary>Per output pixel: the first source index, the tap count, and fixed-point weights.</summary>
    private static (int[] Bounds, int[] Weights, int KernelSize) Coefficients(int inSize, int outSize)
    {
        double scale = (double)inSize / outSize;
        double filterScale = Math.Max(scale, 1.0);
        double support = BicubicSupport * filterScale;
        int kernelSize = (int)Math.Ceiling(support) * 2 + 1;

        var bounds = new int[outSize * 2];
        var weights = new int[outSize * kernelSize];
        var k = new double[kernelSize];

        for (int xx = 0; xx < outSize; xx++)
        {
            double center = (xx + 0.5) * scale;
            double ss = 1.0 / filterScale;

            int xmin = (int)(center - support + 0.5);
            if (xmin < 0) xmin = 0;
            int xmax = (int)(center + support + 0.5);
            if (xmax > inSize) xmax = inSize;
            xmax -= xmin;

            double total = 0.0;
            for (int x = 0; x < xmax; x++)
            {
                double w = Bicubic((x + xmin - center + 0.5) * ss);
                k[x] = w;
                total += w;
            }
            for (int x = 0; x < xmax; x++)
            {
                double normalised = total != 0.0 ? k[x] / total : k[x];
                weights[xx * kernelSize + x] = (int)(normalised * (1 << PrecisionBits) + (normalised < 0 ? -0.5 : 0.5));
            }

            bounds[xx * 2] = xmin;
            bounds[xx * 2 + 1] = xmax;
        }
        return (bounds, weights, kernelSize);
    }

    private static byte Clip8(int value)
    {
        if (value >= 1 << PrecisionBits << 8) return 255;
        if (value <= 0) return 0;
        return (byte)(value >> PrecisionBits);
    }

    private static RgbImage ResizeHorizontal(RgbImage source, int width)
    {
        var (bounds, weights, kernelSize) = Coefficients(source.Width, width);
        var input = source.Pixels;
        var output = new byte[width * source.Height * 3];

        for (int y = 0; y < source.Height; y++)
        {
            int row = y * source.Width * 3;
            for (int xx = 0; xx < width; xx++)
            {
                int xmin = bounds[xx * 2], count = bounds[xx * 2 + 1];
                int r = 1 << (PrecisionBits - 1), g = r, b = r;
                for (int x = 0; x < count; x++)
                {
                    int w = weights[xx * kernelSize + x];
                    int p = row + (x + xmin) * 3;
                    r += input[p] * w;
                    g += input[p + 1] * w;
                    b += input[p + 2] * w;
                }
                int o = (y * width + xx) * 3;
                output[o] = Clip8(r);
                output[o + 1] = Clip8(g);
                output[o + 2] = Clip8(b);
            }
        }
        return new RgbImage(width, source.Height, output);
    }

    private static RgbImage ResizeVertical(RgbImage source, int height)
    {
        var (bounds, weights, kernelSize) = Coefficients(source.Height, height);
        var input = source.Pixels;
        int stride = source.Width * 3;
        var output = new byte[source.Width * height * 3];

        for (int yy = 0; yy < height; yy++)
        {
            int ymin = bounds[yy * 2], count = bounds[yy * 2 + 1];
            for (int x = 0; x < source.Width; x++)
            {
                int r = 1 << (PrecisionBits - 1), g = r, b = r;
                for (int y = 0; y < count; y++)
                {
                    int w = weights[yy * kernelSize + y];
                    int p = (y + ymin) * stride + x * 3;
                    r += input[p] * w;
                    g += input[p + 1] * w;
                    b += input[p + 2] * w;
                }
                int o = yy * stride + x * 3;
                output[o] = Clip8(r);
                output[o + 1] = Clip8(g);
                output[o + 2] = Clip8(b);
            }
        }
        return new RgbImage(source.Width, height, output);
    }
}
