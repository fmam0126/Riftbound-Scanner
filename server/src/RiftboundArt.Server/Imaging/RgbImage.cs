using SkiaSharp;

namespace RiftboundArt.Server.Imaging;

/// <summary>Thrown when uploaded bytes are not an image SkiaSharp can decode.</summary>
public sealed class InvalidImageException(string message) : Exception(message);

/// <summary>
/// An 8-bit RGB image, row-major and interleaved (R, G, B per pixel).
///
/// Everything after decoding works on this plain buffer rather than on SkiaSharp
/// types, so cropping and resampling are ordinary, deterministic managed code that
/// behaves the same on the index-building machine and on the server.
/// </summary>
public sealed class RgbImage
{
    public int Width { get; }
    public int Height { get; }
    public byte[] Pixels { get; }

    public RgbImage(int width, int height, byte[] pixels)
    {
        if (width <= 0 || height <= 0) throw new ArgumentOutOfRangeException(nameof(width), "Image must not be empty.");
        if (pixels.Length != width * height * 3) throw new ArgumentException("Pixel buffer does not match the size.", nameof(pixels));
        Width = width;
        Height = height;
        Pixels = pixels;
    }

    /// <summary>Decodes a JPEG, PNG or WebP. Transparency is composited onto black.</summary>
    public static RgbImage Decode(ReadOnlySpan<byte> encoded)
    {
        using var data = SKData.CreateCopy(encoded);
        using var decoded = SKBitmap.Decode(data)
            ?? throw new InvalidImageException("The upload is not a decodable image.");
        if (decoded.Width == 0 || decoded.Height == 0) throw new InvalidImageException("The image is empty.");

        var info = new SKImageInfo(decoded.Width, decoded.Height, SKColorType.Rgba8888, SKAlphaType.Unpremul);
        using var rgba = new SKBitmap(info);
        if (!decoded.CopyTo(rgba, SKColorType.Rgba8888))
        {
            using var canvas = new SKCanvas(rgba);
            canvas.Clear(SKColors.Black);
            using var image = SKImage.FromBitmap(decoded);
            canvas.DrawImage(image, 0, 0, new SKSamplingOptions(SKFilterMode.Nearest));
        }

        var source = rgba.GetPixelSpan();
        var pixels = new byte[info.Width * info.Height * 3];
        for (int i = 0, o = 0; i < source.Length; i += 4, o += 3)
        {
            pixels[o] = source[i];
            pixels[o + 1] = source[i + 1];
            pixels[o + 2] = source[i + 2];
        }
        return new RgbImage(info.Width, info.Height, pixels);
    }

    /// <summary>
    /// Cuts a fractional region out of the image. The edges are rounded to whole
    /// pixels and clamped, so a region that overshoots the image is simply cut short.
    /// </summary>
    public RgbImage Crop(double x, double y, double width, double height)
    {
        int left = Math.Clamp((int)Math.Round(x * Width), 0, Width - 1);
        int top = Math.Clamp((int)Math.Round(y * Height), 0, Height - 1);
        int right = Math.Clamp((int)Math.Round((x + width) * Width), left + 1, Width);
        int bottom = Math.Clamp((int)Math.Round((y + height) * Height), top + 1, Height);

        int w = right - left, h = bottom - top;
        var pixels = new byte[w * h * 3];
        for (int row = 0; row < h; row++)
        {
            Buffer.BlockCopy(Pixels, ((top + row) * Width + left) * 3, pixels, row * w * 3, w * 3);
        }
        return new RgbImage(w, h, pixels);
    }

    public RgbImage Crop(CropRegion region) => Crop(region.X, region.Y, region.Width, region.Height);

    /// <summary>Encodes as JPEG; used to simulate a phone's re-compression when evaluating.</summary>
    public byte[] EncodeJpeg(int quality)
    {
        var info = new SKImageInfo(Width, Height, SKColorType.Rgba8888, SKAlphaType.Unpremul);
        var rgba = new byte[Width * Height * 4];
        for (int i = 0, o = 0; o < Pixels.Length; i += 4, o += 3)
        {
            rgba[i] = Pixels[o];
            rgba[i + 1] = Pixels[o + 1];
            rgba[i + 2] = Pixels[o + 2];
            rgba[i + 3] = 255;
        }
        using var image = SKImage.FromPixelCopy(info, rgba, info.RowBytes);
        using var encoded = image.Encode(SKEncodedImageFormat.Jpeg, quality);
        return encoded.ToArray();
    }
}
