using Microsoft.Extensions.Logging.Abstractions;
using RiftboundArt.Server.Imaging;
using Xunit.Abstractions;

namespace RiftboundArt.Server.Tests;

/// <summary>
/// Runs against the real exported model and index when they exist locally
/// (server/models/ and server/data/ are gitignored). Without them these tests
/// report that they did nothing rather than failing a fresh checkout.
/// </summary>
public class ModelTests(ITestOutputHelper output)
{
    private static readonly string ServerProject = Path.GetFullPath(
        Path.Combine(AppContext.BaseDirectory, "../../../../../src/RiftboundArt.Server"));

    private ArtEngine? LoadEngine()
    {
        var engine = ArtEngine.Load(new ArtServerOptions(), ServerProject, NullLogger.Instance);
        if (!engine.IsAvailable)
        {
            output.WriteLine($"Not run: {engine.UnavailableReason}");
            return null;
        }
        return engine;
    }

    [Fact]
    public void Finds_a_card_from_a_simulated_photo_of_its_artwork()
    {
        var engine = LoadEngine();
        if (engine is null) return;

        var options = new ArtServerOptions();
        var cache = Path.GetFullPath(Path.Combine(ServerProject, options.ImageCacheDir));
        var manifest = System.Text.Json.JsonDocument.Parse(File.ReadAllText(Path.GetFullPath(Path.Combine(ServerProject, options.IndexPath)) + ".json"));
        var cards = System.Text.Json.JsonDocument.Parse(File.ReadAllText(Path.GetFullPath(Path.Combine(ServerProject, options.CardsPath))))
            .RootElement.GetProperty("cards").EnumerateArray()
            .ToDictionary(c => c.GetProperty("key").GetString()!, c => c.GetProperty("productId").GetInt64());

        var keys = manifest.RootElement.GetProperty("keys").EnumerateArray().Select(k => k.GetString()!).ToList();
        var random = new Random(3);
        int found = 0, tried = 0;
        foreach (var key in keys.Where((_, i) => i % (keys.Count / 8) == 0).Take(8))
        {
            var card = RgbImage.Decode(File.ReadAllBytes(Path.Combine(cache, $"{cards[key]}.jpg")));
            var scan = Build.Perturb.SimulateScan(card, options.ArtRegionInCard, random);
            var result = engine.Match(scan);
            tried++;
            if (result.Candidates.Take(5).Any(c => c.Key == key)) found++;
            output.WriteLine($"{key}: {result.Candidates[0].Key} {result.Candidates[0].Similarity:F3} ({result.DurationMs} ms)");
        }

        Assert.Equal(tried, found);
    }
}
