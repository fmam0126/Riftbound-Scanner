using System.Diagnostics;
using RiftboundArt.Server.Embedding;
using RiftboundArt.Server.Imaging;
using RiftboundArt.Server.Index;

namespace RiftboundArt.Server;

/// <summary>The result of one match request.</summary>
public sealed record ArtMatchResponse(string Model, int Dims, long DurationMs, IReadOnlyList<ArtCandidate> Candidates);

/// <summary>
/// Embeds an artwork crop and finds the closest reference cards.
///
/// Built once at startup. When the model or the index cannot be loaded the server
/// still starts, and this reports itself unavailable with a reason — the app treats
/// that exactly like an unreachable server and falls back to the collector number.
/// </summary>
public sealed class ArtEngine
{
    private readonly IImageEmbedder? _embedder;
    private readonly EmbeddingIndex? _index;
    private readonly int _topK;

    public string? UnavailableReason { get; }
    public bool IsAvailable => UnavailableReason is null;
    public int CardCount => _index?.Count ?? 0;
    public string? Model => _embedder?.ModelId;

    public ArtEngine(IImageEmbedder embedder, EmbeddingIndex index, int topK)
    {
        if (index.Manifest.Model != embedder.ModelId)
        {
            UnavailableReason = $"Index was built with {index.Manifest.Model}, but the loaded model is {embedder.ModelId}. Run build-index again.";
        }
        else if (index.Dims > embedder.Dimensions)
        {
            UnavailableReason = $"Index has {index.Dims} dims but the model only produces {embedder.Dimensions}.";
        }
        _embedder = embedder;
        _index = index;
        _topK = topK;
    }

    private ArtEngine(string reason)
    {
        UnavailableReason = reason;
    }

    public static ArtEngine Unavailable(string reason) => new(reason);

    /// <summary>Loads the model and index named in the options, or an unavailable engine saying why not.</summary>
    public static ArtEngine Load(ArtServerOptions options, string contentRoot, ILogger logger)
    {
        string Resolve(string path) => Path.GetFullPath(Path.Combine(contentRoot, path));

        var modelPath = Resolve(options.ModelPath);
        var specPath = Resolve(options.PreprocessPath);
        var indexPath = Resolve(options.IndexPath);

        if (!File.Exists(modelPath) || !File.Exists(specPath))
        {
            return Unavailable($"No model at {modelPath}. Run scripts/export-embeddinggemma-onnx.py.");
        }
        if (!File.Exists(EmbeddingIndex.ManifestPath(indexPath)))
        {
            return Unavailable($"No index at {indexPath}.json. Run `dotnet run -- build-index`.");
        }

        try
        {
            var embedder = new OnnxImageEmbedder(modelPath, PreprocessSpec.Load(specPath));
            var index = EmbeddingIndex.Load(indexPath);
            var engine = new ArtEngine(embedder, index, options.TopK);
            if (engine.IsAvailable)
            {
                logger.LogInformation("Artwork index loaded: {Count} cards, {Dims} dims, model {Model}", index.Count, index.Dims, embedder.ModelId);
            }
            return engine;
        }
        catch (Exception error)
        {
            logger.LogError(error, "Could not load the artwork model or index");
            return Unavailable($"Could not load the model or index: {error.Message}");
        }
    }

    /// <summary>
    /// Brings a query crop to the reference images' level of detail.
    ///
    /// The references are 200-pixel catalogue images, so their artwork panel is ~176
    /// pixels wide; a phone's crop is several times that. Shrinking the query to the
    /// same size first means both sides are then upscaled to the model's input by
    /// the same factor and lose the same detail, which keeps the comparison about the
    /// picture rather than about the resolution it was captured at.
    /// </summary>
    public static RgbImage MatchReferenceDetail(RgbImage query, int sourceWidth, int sourceHeight)
    {
        if (query.Width <= sourceWidth && query.Height <= sourceHeight) return query;
        return Resampler.Resize(query, sourceWidth, sourceHeight);
    }

    public ArtMatchResponse Match(RgbImage artwork)
    {
        if (!IsAvailable || _embedder is null || _index is null)
        {
            throw new InvalidOperationException(UnavailableReason ?? "Artwork matching is unavailable.");
        }

        var timer = Stopwatch.StartNew();
        var manifest = _index.Manifest;
        var query = MatchReferenceDetail(artwork, manifest.SourceArtWidth, manifest.SourceArtHeight);
        var embedding = EmbeddingIndex.Truncate(_embedder.Embed(query), _index.Dims);
        var candidates = _index.Search(embedding, _topK);
        return new ArtMatchResponse(_embedder.ModelId, _index.Dims, timer.ElapsedMilliseconds, candidates);
    }
}
