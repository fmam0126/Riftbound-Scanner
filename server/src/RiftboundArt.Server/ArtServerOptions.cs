namespace RiftboundArt.Server;

/// <summary>
/// Settings for the artwork server, bound from the <c>ArtServer</c> section of
/// <c>appsettings.json</c>. Relative paths are resolved against the project's
/// content root, so the defaults work from <c>dotnet run</c> inside the repository.
/// </summary>
public sealed class ArtServerOptions
{
    public const string Section = "ArtServer";

    /// <summary>The exported EmbeddingGemma 2 image graph (see scripts/export-embeddinggemma-onnx.py).</summary>
    public string ModelPath { get; set; } = "../../models/embeddinggemma2-image.onnx";

    /// <summary>The preprocessing contract written next to the model by the export script.</summary>
    public string PreprocessPath { get; set; } = "../../models/preprocess.json";

    /// <summary>Path of the index, without extension: <c>.bin</c> holds the vectors, <c>.json</c> the manifest.</summary>
    public string IndexPath { get; set; } = "../../data/art-index";

    /// <summary>The app's card database, read only by <c>build-index</c>.</summary>
    public string CardsPath { get; set; } = "../../../src/data/cards.json";

    /// <summary>Downloaded reference images, shared with the app's old build script.</summary>
    public string ImageCacheDir { get; set; } = "../../../.cache/art";

    /// <summary>
    /// Matryoshka truncation: the model's embedding is cut to its first N dimensions
    /// and renormalised. 256 keeps nearly all of the retrieval quality for ~1,250 cards
    /// at a third of the size and search cost.
    /// </summary>
    public int EmbeddingDims { get; set; } = 256;

    /// <summary>How many candidates a match returns. The app shows at most six.</summary>
    public int TopK { get; set; } = 6;

    /// <summary>Largest accepted upload. An art-panel JPEG from the app is ~50 KB.</summary>
    public long MaxUploadBytes { get; set; } = 4 * 1024 * 1024;

    /// <summary>
    /// Where the artwork panel sits on a card, as fractions of the card image.
    /// MUST equal <c>ART_IN_CARD</c> in <c>src/scan/geometry.ts</c>: the app crops the
    /// same panel out of the scanned card, and the two crops are compared. A Node test
    /// (<c>tests/artServerConfig.test.ts</c>) fails if they drift apart.
    /// </summary>
    public CropRegion ArtRegionInCard { get; set; } = new() { X = 0.06, Y = 0.045, Width = 0.88, Height = 0.49 };
}

/// <summary>A rectangle as fractions (0-1) of an image's width and height.</summary>
public sealed class CropRegion
{
    public double X { get; set; }
    public double Y { get; set; }
    public double Width { get; set; }
    public double Height { get; set; }
}
