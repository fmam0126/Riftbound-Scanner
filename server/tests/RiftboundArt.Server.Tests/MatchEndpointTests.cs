using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using RiftboundArt.Server.Embedding;
using RiftboundArt.Server.Imaging;

namespace RiftboundArt.Server.Tests;

/// <summary>
/// Embeds an image as its average colour, so the HTTP layer can be tested with a
/// predictable "model": a red upload is nearest the red card.
/// </summary>
internal sealed class MeanColourEmbedder(string modelId = "test-model") : IImageEmbedder
{
    public string ModelId { get; } = modelId;
    public int Dimensions => 4;
    public List<(int Width, int Height)> Seen { get; } = [];

    public float[] Embed(RgbImage image)
    {
        Seen.Add((image.Width, image.Height));
        double r = 0, g = 0, b = 0;
        for (int i = 0; i < image.Pixels.Length; i += 3)
        {
            r += image.Pixels[i];
            g += image.Pixels[i + 1];
            b += image.Pixels[i + 2];
        }
        int n = image.Width * image.Height;
        return [(float)(r / n), (float)(g / n), (float)(b / n), 1f];
    }
}

public class MatchEndpointTests
{
    private static readonly string[] Keys = ["BLUE-001", "GREEN-001", "RED-001"];

    private static WebApplicationFactory<Program> Host(ArtEngine engine, long? maxUpload = null) =>
        new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
        {
            if (maxUpload is not null) builder.UseSetting("ArtServer:MaxUploadBytes", maxUpload.ToString());
            builder.ConfigureTestServices(services =>
            {
                services.AddSingleton(engine);
            });
        });

    private static ArtEngine ColourEngine(MeanColourEmbedder? embedder = null)
    {
        var index = EmbeddingIndexTests.IndexOf(
            ("BLUE-001", [0f, 0f, 255f, 1f]),
            ("GREEN-001", [0f, 255f, 0f, 1f]),
            ("RED-001", [255f, 0f, 0f, 1f]));
        return new ArtEngine(embedder ?? new MeanColourEmbedder(), index, topK: 2);
    }

    private static MultipartFormDataContent Upload(byte[] bytes, string field = "image")
    {
        var content = new ByteArrayContent(bytes);
        content.Headers.ContentType = new MediaTypeHeaderValue("image/jpeg");
        return new MultipartFormDataContent { { content, field, "art.jpg" } };
    }

    private sealed record Candidate(string Key, float Similarity);
    private sealed record MatchBody(string Model, int Dims, long DurationMs, Candidate[] Candidates);

    [Fact]
    public async Task Returns_the_nearest_cards_best_first()
    {
        using var host = Host(ColourEngine());
        var client = host.CreateClient();

        var response = await client.PostAsync("/v1/art/match", Upload(ImagingTests.Solid(64, 48, 230, 20, 10).EncodeJpeg(90)));

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var body = await response.Content.ReadFromJsonAsync<MatchBody>();
        Assert.NotNull(body);
        Assert.Equal("test-model", body.Model);
        Assert.Equal(4, body.Dims);
        Assert.Equal(2, body.Candidates.Length);
        Assert.Equal("RED-001", body.Candidates[0].Key);
        Assert.True(body.Candidates[0].Similarity > body.Candidates[1].Similarity);
        Assert.Contains(body.Candidates[1].Key, Keys);
    }

    [Fact]
    public async Task Brings_a_large_upload_down_to_the_references_size_before_embedding()
    {
        var embedder = new MeanColourEmbedder();
        using var host = Host(ColourEngine(embedder));

        await host.CreateClient().PostAsync("/v1/art/match", Upload(ImagingTests.Solid(704, 544, 0, 0, 200).EncodeJpeg(90)));

        Assert.Equal([(176, 136)], embedder.Seen);
    }

    [Fact]
    public async Task Rejects_bytes_that_are_not_an_image()
    {
        using var host = Host(ColourEngine());

        var response = await host.CreateClient().PostAsync("/v1/art/match", Upload("definitely not a jpeg"u8.ToArray()));

        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }

    [Fact]
    public async Task Rejects_an_upload_without_an_image_field()
    {
        using var host = Host(ColourEngine());
        var client = host.CreateClient();

        var wrongField = await client.PostAsync("/v1/art/match", Upload(ImagingTests.Solid(8, 8, 1, 1, 1).EncodeJpeg(90), "photo"));
        var notMultipart = await client.PostAsync("/v1/art/match", new StringContent("{}"));

        Assert.Equal(HttpStatusCode.BadRequest, wrongField.StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, notMultipart.StatusCode);
    }

    [Fact]
    public async Task Rejects_an_image_over_the_size_limit()
    {
        using var host = Host(ColourEngine(), maxUpload: 1_000);
        var noisy = new byte[120 * 120 * 3];
        new Random(1).NextBytes(noisy);
        var jpeg = new RgbImage(120, 120, noisy).EncodeJpeg(95);
        Assert.True(jpeg.Length > 1_000);

        var response = await host.CreateClient().PostAsync("/v1/art/match", Upload(jpeg));

        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, response.StatusCode);
    }

    [Fact]
    public async Task Is_unavailable_without_a_model_and_says_so()
    {
        using var host = Host(ArtEngine.Unavailable("No model at models/x.onnx."));
        var client = host.CreateClient();

        var match = await client.PostAsync("/v1/art/match", Upload(ImagingTests.Solid(8, 8, 1, 1, 1).EncodeJpeg(90)));
        var health = await client.GetFromJsonAsync<HealthBody>("/health");

        Assert.Equal(HttpStatusCode.ServiceUnavailable, match.StatusCode);
        Assert.Contains("No model", await match.Content.ReadAsStringAsync());
        Assert.NotNull(health);
        Assert.False(health.Available);
    }

    private sealed record HealthBody(bool Available, string? Reason, string? Model, int Cards);

    [Fact]
    public async Task Reports_its_model_and_card_count()
    {
        using var host = Host(ColourEngine());

        var health = await host.CreateClient().GetFromJsonAsync<HealthBody>("/health");

        Assert.NotNull(health);
        Assert.True(health.Available);
        Assert.Equal("test-model", health.Model);
        Assert.Equal(3, health.Cards);
    }

    [Fact]
    public void Refuses_an_index_built_by_a_different_model()
    {
        var engine = new ArtEngine(new MeanColourEmbedder("another-model"), EmbeddingIndexTests.IndexOf(("A", [1f, 0f, 0f, 0f])), 1);

        Assert.False(engine.IsAvailable);
        Assert.Contains("build-index", engine.UnavailableReason);
    }
}
