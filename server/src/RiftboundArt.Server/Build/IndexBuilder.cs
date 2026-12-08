using System.Diagnostics;
using System.Net;
using System.Security.Cryptography;
using System.Text.Json;
using RiftboundArt.Server.Embedding;
using RiftboundArt.Server.Imaging;
using RiftboundArt.Server.Index;

namespace RiftboundArt.Server.Build;

/// <summary>
/// <c>dotnet run -- build-index</c>: embeds every card's reference artwork and writes
/// the index the server searches, then measures it against simulated phone scans.
///
/// The reference images are TCGplayer's catalogue images, the same ones the card
/// database's <c>imageUrl</c> points at. They are cached in <c>.cache/art/</c> (the
/// cache the app's previous on-device index used, so an existing checkout needs no
/// downloads at all).
///
/// Options:
///   --limit N      only the first N cards (a smoke test)
///   --evaluate N   simulated scans to measure afterwards (default 300; 0 skips)
///   --force        re-download images even when cached
/// </summary>
public static class IndexBuilder
{
    private sealed record CardEntry(string Key, long? ProductId, string? ImageUrl);
    private sealed record CardFile(IReadOnlyList<CardEntry> Cards);

    private sealed record Reference(string Key, RgbImage Card, string ArtHash);

    public static async Task<int> RunAsync(ArtServerOptions options, string contentRoot, string[] args)
    {
        string Resolve(string path) => Path.GetFullPath(Path.Combine(contentRoot, path));
        int limit = IntOption(args, "--limit", int.MaxValue);
        int evaluate = IntOption(args, "--evaluate", 300);
        bool force = args.Contains("--force");

        var modelPath = Resolve(options.ModelPath);
        var specPath = Resolve(options.PreprocessPath);
        if (!File.Exists(modelPath) || !File.Exists(specPath))
        {
            Console.Error.WriteLine($"No model at {modelPath}. Run scripts/export-embeddinggemma-onnx.py first.");
            return 1;
        }

        var cards = JsonSerializer.Deserialize<CardFile>(
            await File.ReadAllTextAsync(Resolve(options.CardsPath)),
            new JsonSerializerOptions(JsonSerializerDefaults.Web))?.Cards ?? [];
        cards = cards.Take(limit).ToList();

        var cacheDir = Resolve(options.ImageCacheDir);
        Directory.CreateDirectory(cacheDir);

        Console.WriteLine($"Loading {cards.Count} reference images...");
        var (references, missing) = await LoadReferencesAsync(cards, cacheDir, force);
        Console.WriteLine($"  {references.Count} images, {missing.Count} unavailable upstream.");
        if (references.Count == 0)
        {
            Console.Error.WriteLine("No reference images; nothing to index.");
            return 1;
        }

        var spec = PreprocessSpec.Load(specPath);
        using var embedder = new OnnxImageEmbedder(modelPath, spec);
        if (options.EmbeddingDims > embedder.Dimensions)
        {
            Console.Error.WriteLine($"EmbeddingDims {options.EmbeddingDims} exceeds the model's {embedder.Dimensions}.");
            return 1;
        }

        // Every reference is the same catalogue size, so the first one's artwork crop
        // is the size every query is brought down to (see ArtEngine.MatchReferenceDetail).
        var sampleArt = references[0].Card.Crop(options.ArtRegionInCard);

        Console.WriteLine($"Embedding with {embedder.ModelId} ({spec.Width}x{spec.Height} input, {options.EmbeddingDims} of {embedder.Dimensions} dims)...");
        var timer = Stopwatch.StartNew();
        var vectors = new float[references.Count * options.EmbeddingDims];
        for (int i = 0; i < references.Count; i++)
        {
            var art = references[i].Card.Crop(options.ArtRegionInCard);
            EmbeddingIndex.Truncate(embedder.Embed(art), options.EmbeddingDims)
                .CopyTo(vectors, i * options.EmbeddingDims);
            if ((i + 1) % 50 == 0 || i + 1 == references.Count)
            {
                var perCard = timer.Elapsed.TotalSeconds / (i + 1);
                Console.WriteLine($"  {i + 1}/{references.Count} ({perCard:F2}s per card, ~{perCard * (references.Count - i - 1) / 60:F0} min left)");
            }
        }

        var index = new EmbeddingIndex(new IndexManifest
        {
            Model = embedder.ModelId,
            Dims = options.EmbeddingDims,
            GeneratedAt = DateTimeOffset.UtcNow,
            Keys = references.Select(r => r.Key).ToList(),
            SourceArtWidth = sampleArt.Width,
            SourceArtHeight = sampleArt.Height,
            Missing = missing,
        }, vectors);

        var indexPath = Resolve(options.IndexPath);
        index.Save(indexPath);
        Console.WriteLine($"Wrote {EmbeddingIndex.BinPath(indexPath)} ({references.Count} cards).");

        if (evaluate > 0)
        {
            var report = Evaluate(index, embedder, references, options, evaluate);
            var reportPath = indexPath + "-report.json";
            await File.WriteAllTextAsync(reportPath, JsonSerializer.Serialize(report, new JsonSerializerOptions(JsonSerializerDefaults.Web) { WriteIndented = true }));
            Console.WriteLine($"Wrote {reportPath}.");
        }
        return 0;
    }

    private static int IntOption(string[] args, string name, int fallback)
    {
        int at = Array.IndexOf(args, name);
        return at >= 0 && at + 1 < args.Length && int.TryParse(args[at + 1], out var value) ? value : fallback;
    }

    private static async Task<(List<Reference> References, List<string> Missing)> LoadReferencesAsync(
        IReadOnlyList<CardEntry> cards, string cacheDir, bool force)
    {
        using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(45) };
        http.DefaultRequestHeaders.UserAgent.ParseAdd("riftbound-scanner/1.0 (+artwork index build)");

        var references = new List<Reference>();
        var missing = new List<string>();
        foreach (var card in cards)
        {
            var bytes = await FetchAsync(http, card, cacheDir, force);
            if (bytes is null)
            {
                missing.Add(card.Key);
                continue;
            }
            try
            {
                var image = RgbImage.Decode(bytes);
                references.Add(new Reference(card.Key, image, Convert.ToHexString(SHA256.HashData(image.Pixels))));
            }
            catch (InvalidImageException)
            {
                missing.Add(card.Key);
            }
        }
        return (references, missing);
    }

    /// <summary>
    /// The cached image, or a download with backoff. A 403/404 means the image is gone
    /// upstream (TCGplayer has removed ~170 of them) and is recorded as missing rather
    /// than retried.
    /// </summary>
    private static async Task<byte[]?> FetchAsync(HttpClient http, CardEntry card, string cacheDir, bool force)
    {
        if (card.ProductId is null) return null;
        var cacheFile = Path.Combine(cacheDir, $"{card.ProductId}.jpg");
        if (!force && File.Exists(cacheFile)) return await File.ReadAllBytesAsync(cacheFile);
        if (card.ImageUrl is null) return null;

        for (int attempt = 1; attempt <= 4; attempt++)
        {
            try
            {
                using var response = await http.GetAsync(card.ImageUrl);
                if (response.StatusCode is HttpStatusCode.Forbidden or HttpStatusCode.NotFound) return null;
                response.EnsureSuccessStatusCode();
                var bytes = await response.Content.ReadAsByteArrayAsync();
                await File.WriteAllBytesAsync(cacheFile, bytes);
                return bytes;
            }
            catch (Exception error) when (error is HttpRequestException or TaskCanceledException)
            {
                if (attempt == 4)
                {
                    Console.Error.WriteLine($"  could not fetch {card.ImageUrl}: {error.Message}");
                    return null;
                }
                await Task.Delay(250 * attempt * attempt);
            }
        }
        return null;
    }

    /// <summary>
    /// Replays simulated phone scans of indexed cards and reports how they rank.
    ///
    /// Each scan is a reference card put through what a phone does to it: a slightly
    /// misplaced crop (rectification is never exact), white balance and exposure
    /// shifts, a specular glare over part of the art, and a second JPEG generation.
    /// The numbers it prints — how similar the right card scored, how close the best
    /// wrong card came — are what the app's thresholds in src/logic/artMatch.ts are
    /// set from. They are modelled, not captured, and the report says so.
    /// </summary>
    private static object Evaluate(EmbeddingIndex index, IImageEmbedder embedder, List<Reference> references, ArtServerOptions options, int count)
    {
        Console.WriteLine($"Evaluating {count} simulated scans...");
        var random = new Random(20261208);
        var keyToHash = references.ToDictionary(r => r.Key, r => r.ArtHash);
        int sharedPictures = references.GroupBy(r => r.ArtHash).Count(g => g.Count() > 1);

        int top1 = 0, top5 = 0;
        var correct = new List<double>();
        var bestWrong = new List<double>();
        var margins = new List<double>();
        var failures = new List<object>();

        for (int n = 0; n < count; n++)
        {
            // Evenly spaced through the database, so the figure covers every set.
            var target = references[(int)((long)n * references.Count / count)];
            var scan = Perturb.SimulateScan(target.Card, options.ArtRegionInCard, random);
            var query = ArtEngine.MatchReferenceDetail(scan, index.Manifest.SourceArtWidth, index.Manifest.SourceArtHeight);
            var results = index.Search(EmbeddingIndex.Truncate(embedder.Embed(query), index.Dims), index.Count);

            // A card that shares its exact picture with another is found when either is.
            bool SamePicture(ArtCandidate c) => keyToHash[c.Key] == target.ArtHash;
            int rank = results.ToList().FindIndex(SamePicture);
            var right = results[rank].Similarity;
            var wrong = results.First(c => !SamePicture(c)).Similarity;

            if (rank == 0) top1++;
            if (rank < 5) top5++;
            correct.Add(right);
            bestWrong.Add(wrong);
            margins.Add(right - wrong);
            if (rank != 0) failures.Add(new { key = target.Key, rank, similarity = right, winner = results[0].Key, winnerSimilarity = results[0].Similarity });
        }

        static double Percentile(List<double> values, double p)
        {
            var sorted = values.Order().ToList();
            return Math.Round(sorted[(int)Math.Clamp(Math.Round(p * (sorted.Count - 1)), 0, sorted.Count - 1)], 4);
        }
        object Summary(List<double> values) => new
        {
            min = Percentile(values, 0), p05 = Percentile(values, 0.05), p25 = Percentile(values, 0.25),
            median = Percentile(values, 0.5), p95 = Percentile(values, 0.95), max = Percentile(values, 1),
        };

        Console.WriteLine($"  top-1 {top1}/{count} ({100.0 * top1 / count:F1}%), top-5 {top5}/{count} ({100.0 * top5 / count:F1}%)");
        Console.WriteLine($"  right card similarity: median {Percentile(correct, 0.5):F3}, p05 {Percentile(correct, 0.05):F3}");
        Console.WriteLine($"  best wrong card:       median {Percentile(bestWrong, 0.5):F3}, p95 {Percentile(bestWrong, 0.95):F3}");
        Console.WriteLine($"  margin:                median {Percentile(margins, 0.5):F3}, p05 {Percentile(margins, 0.05):F3}");
        Console.WriteLine($"  {sharedPictures} pictures are shared by more than one card (counted as found when either is).");

        return new
        {
            note = "Simulated scans: crop jitter, white balance, exposure, glare and JPEG re-encoding applied to the reference images. Modelled, not captured.",
            model = embedder.ModelId,
            dims = index.Dims,
            cards = index.Count,
            scans = count,
            top1,
            top5,
            sharedPictures,
            rightSimilarity = Summary(correct),
            bestWrongSimilarity = Summary(bestWrong),
            margin = Summary(margins),
            failures,
        };
    }
}
