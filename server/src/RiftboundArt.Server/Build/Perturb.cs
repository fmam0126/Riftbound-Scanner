using RiftboundArt.Server.Imaging;

namespace RiftboundArt.Server.Build;

/// <summary>
/// What a phone does to a picture of a card, applied to a reference image so the
/// index can be measured without a device. Seeded, so a report is reproducible.
/// </summary>
public static class Perturb
{
    public static RgbImage SimulateScan(RgbImage card, CropRegion art, Random random)
    {
        // Rectification is never pixel-exact: move each edge of the art crop by up
        // to 2.5% of the card.
        double Jitter() => (random.NextDouble() * 2 - 1) * 0.025;
        double left = art.X + Jitter(), top = art.Y + Jitter();
        double right = art.X + art.Width + Jitter(), bottom = art.Y + art.Height + Jitter();
        var crop = card.Crop(left, top, right - left, bottom - top);

        var pixels = (byte[])crop.Pixels.Clone();

        // White balance (a gain per channel), exposure and a tone curve.
        var gain = new double[3];
        for (int c = 0; c < 3; c++) gain[c] = 0.85 + random.NextDouble() * 0.3;
        double exposure = 0.8 + random.NextDouble() * 0.4;
        double gamma = 0.8 + random.NextDouble() * 0.45;

        // A specular glare: a soft bright ellipse over part of the picture, on half
        // of the scans.
        bool glare = random.NextDouble() < 0.5;
        double gx = random.NextDouble() * crop.Width, gy = random.NextDouble() * crop.Height;
        double gr = (0.12 + random.NextDouble() * 0.18) * Math.Max(crop.Width, crop.Height);
        double strength = 0.5 + random.NextDouble() * 0.4;

        for (int y = 0; y < crop.Height; y++)
        {
            for (int x = 0; x < crop.Width; x++)
            {
                int p = (y * crop.Width + x) * 3;
                double highlight = 0;
                if (glare)
                {
                    double d = Math.Sqrt((x - gx) * (x - gx) + (y - gy) * (y - gy) * 1.6) / gr;
                    highlight = d < 1 ? strength * (1 - d * d) : 0;
                }
                for (int c = 0; c < 3; c++)
                {
                    double v = pixels[p + c] / 255.0 * gain[c] * exposure;
                    v = Math.Pow(Math.Clamp(v, 0, 1), gamma);
                    v = v + (1 - v) * highlight;
                    pixels[p + c] = (byte)Math.Clamp(Math.Round(v * 255), 0, 255);
                }
            }
        }

        // A second generation of JPEG, as the app uploads.
        var jpeg = new RgbImage(crop.Width, crop.Height, pixels).EncodeJpeg(55 + random.Next(30));
        return RgbImage.Decode(jpeg);
    }
}
