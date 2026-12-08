using System.Text.Json;
using RiftboundArt.Server.Embedding;
using RiftboundArt.Server.Imaging;

namespace RiftboundArt.Server.Tests;

public class ImagingTests
{
    internal static RgbImage Solid(int width, int height, byte r, byte g, byte b)
    {
        var pixels = new byte[width * height * 3];
        for (int i = 0; i < pixels.Length; i += 3)
        {
            pixels[i] = r;
            pixels[i + 1] = g;
            pixels[i + 2] = b;
        }
        return new RgbImage(width, height, pixels);
    }

    private sealed record Fixture(int SourceWidth, int SourceHeight, byte[] Source, Case[] Cases);
    private sealed record Case(int Width, int Height, byte[] Pixels);

    private static Fixture LoadFixture()
    {
        var path = Path.Combine(AppContext.BaseDirectory, "Fixtures", "pil-bicubic.json");
        var json = JsonDocument.Parse(File.ReadAllText(path)).RootElement;
        byte[] Bytes(JsonElement e) => e.EnumerateArray().Select(v => (byte)v.GetInt32()).ToArray();
        return new Fixture(
            json.GetProperty("sourceWidth").GetInt32(),
            json.GetProperty("sourceHeight").GetInt32(),
            Bytes(json.GetProperty("source")),
            json.GetProperty("cases").EnumerateArray()
                .Select(c => new Case(c.GetProperty("width").GetInt32(), c.GetProperty("height").GetInt32(), Bytes(c.GetProperty("pixels"))))
                .ToArray());
    }

    [Fact]
    public void Resizes_byte_for_byte_like_Pillow_bicubic()
    {
        // The model was trained on images the Hugging Face processor resized with
        // Pillow; the server has to hand it the same pixels. The fixture is Pillow's
        // own output (scripts/export-embeddinggemma-onnx.py --fixture-only), covering
        // a shrink, an enlargement, and one axis of each.
        var fixture = LoadFixture();
        var source = new RgbImage(fixture.SourceWidth, fixture.SourceHeight, fixture.Source);

        foreach (var expected in fixture.Cases)
        {
            var actual = Resampler.Resize(source, expected.Width, expected.Height);
            Assert.Equal(expected.Pixels, actual.Pixels);
        }
    }

    [Fact]
    public void Resizing_to_the_same_size_changes_nothing()
    {
        var image = Solid(5, 4, 10, 20, 30);
        Assert.Same(image, Resampler.Resize(image, 5, 4));
    }

    [Fact]
    public void A_flat_colour_stays_flat_through_a_resize()
    {
        var resized = Resampler.Resize(Solid(40, 30, 200, 100, 50), 13, 71);
        Assert.All(resized.Pixels.Chunk(3), p => Assert.Equal([200, 100, 50], p));
    }

    [Fact]
    public void Crops_by_fraction_and_clamps_to_the_image()
    {
        var image = Solid(200, 279, 1, 2, 3);

        var art = image.Crop(0.06, 0.045, 0.88, 0.49);
        Assert.Equal(176, art.Width);
        Assert.Equal(136, art.Height);

        var overshoot = image.Crop(-0.1, 0.9, 0.5, 0.5);
        Assert.Equal(80, overshoot.Width);
        Assert.Equal(28, overshoot.Height);
    }

    [Fact]
    public void Decodes_what_it_encodes_and_refuses_what_is_not_an_image()
    {
        var decoded = RgbImage.Decode(Solid(32, 24, 220, 30, 30).EncodeJpeg(90));
        Assert.Equal(32, decoded.Width);
        Assert.Equal(24, decoded.Height);
        Assert.InRange(decoded.Pixels[0], 200, 240);

        Assert.Throws<InvalidImageException>(() => RgbImage.Decode("not an image"u8));
    }

    [Fact]
    public void The_model_input_is_planar_RGB_rescaled_and_normalised()
    {
        var spec = new PreprocessSpec
        {
            ModelId = "m", InputName = "in", OutputName = "out", Width = 6, Height = 4,
            RescaleFactor = 1 / 255.0, Mean = [0, 0.5, 0], Std = [1, 0.5, 1], EmbeddingDim = 8,
        };

        var tensor = spec.ToTensor(Solid(12, 8, 255, 51, 0));

        Assert.Equal([1, 3, 4, 6], tensor.Dimensions.ToArray());
        Assert.Equal(1f, tensor[0, 0, 0, 0], 5);
        Assert.Equal((0.2f - 0.5f) / 0.5f, tensor[0, 1, 3, 5], 5);
        Assert.Equal(0f, tensor[0, 2, 2, 2], 5);
    }
}
