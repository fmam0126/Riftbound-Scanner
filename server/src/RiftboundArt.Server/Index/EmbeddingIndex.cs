using System.Buffers.Binary;
using System.Text.Json;

namespace RiftboundArt.Server.Index;

/// <summary>One scored card.</summary>
public sealed record ArtCandidate(string Key, float Similarity);

/// <summary>What the index was built from, stored beside the vectors.</summary>
public sealed record IndexManifest
{
    public int Version { get; init; } = 1;
    public required string Model { get; init; }
    public required int Dims { get; init; }
    public required DateTimeOffset GeneratedAt { get; init; }
    /// <summary>Card keys, in the same order as the rows of the <c>.bin</c> file.</summary>
    public required IReadOnlyList<string> Keys { get; init; }
    /// <summary>
    /// The size of the artwork crop the references were embedded from. Queries are
    /// brought down to this size first, so a sharp phone photo and a 200-pixel
    /// reference image are compared at the same level of detail.
    /// </summary>
    public required int SourceArtWidth { get; init; }
    public required int SourceArtHeight { get; init; }
    /// <summary>Cards with no reference image upstream; absent from the index.</summary>
    public IReadOnlyList<string> Missing { get; init; } = [];
}

/// <summary>
/// The reference embeddings, searched by brute force.
///
/// ~1,250 cards x 256 floats is 1.3 MB and a full cosine sweep is a few hundred
/// thousand multiply-adds — well under a millisecond — so an approximate index would
/// add a dependency and an error source to save nothing measurable.
/// </summary>
public sealed class EmbeddingIndex
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web) { WriteIndented = true };

    private readonly float[] _vectors;

    public IndexManifest Manifest { get; }
    public int Count => Manifest.Keys.Count;
    public int Dims => Manifest.Dims;

    /// <param name="vectors">Row-major, already truncated to <c>manifest.Dims</c> and normalised.</param>
    public EmbeddingIndex(IndexManifest manifest, float[] vectors)
    {
        if (vectors.Length != manifest.Keys.Count * manifest.Dims)
        {
            throw new ArgumentException(
                $"Index holds {vectors.Length} floats, expected {manifest.Keys.Count} x {manifest.Dims}.", nameof(vectors));
        }
        Manifest = manifest;
        _vectors = vectors;
    }

    /// <summary>
    /// Matryoshka truncation: keeps the first <paramref name="dims"/> values and
    /// rescales them to unit length, so a dot product is a cosine similarity.
    /// </summary>
    public static float[] Truncate(ReadOnlySpan<float> embedding, int dims)
    {
        if (dims < 1 || dims > embedding.Length)
        {
            throw new ArgumentOutOfRangeException(nameof(dims), $"Cannot truncate {embedding.Length} dims to {dims}.");
        }
        var result = embedding[..dims].ToArray();
        double norm = 0;
        foreach (var v in result) norm += (double)v * v;
        norm = Math.Sqrt(norm);
        if (norm == 0) throw new ArgumentException("Embedding is all zeros.", nameof(embedding));
        for (int i = 0; i < result.Length; i++) result[i] = (float)(result[i] / norm);
        return result;
    }

    public ReadOnlySpan<float> Vector(int row) => _vectors.AsSpan(row * Dims, Dims);

    /// <summary>
    /// The <paramref name="k"/> most similar cards, best first. Equal similarities are
    /// ordered by card key, the same rule the app applied, so results are stable.
    /// </summary>
    public IReadOnlyList<ArtCandidate> Search(ReadOnlySpan<float> query, int k)
    {
        if (query.Length != Dims) throw new ArgumentException($"Query has {query.Length} dims, index has {Dims}.", nameof(query));
        if (k < 1 || Count == 0) return [];

        var scored = new ArtCandidate[Count];
        for (int row = 0; row < Count; row++)
        {
            var vector = Vector(row);
            float dot = 0;
            for (int i = 0; i < vector.Length; i++) dot += query[i] * vector[i];
            scored[row] = new ArtCandidate(Manifest.Keys[row], dot);
        }

        Array.Sort(scored, static (a, b) =>
        {
            int bySimilarity = b.Similarity.CompareTo(a.Similarity);
            return bySimilarity != 0 ? bySimilarity : string.CompareOrdinal(a.Key, b.Key);
        });
        return scored.Take(k).ToArray();
    }

    public static string BinPath(string basePath) => basePath + ".bin";
    public static string ManifestPath(string basePath) => basePath + ".json";

    public void Save(string basePath)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(basePath))!);
        var bytes = new byte[_vectors.Length * sizeof(float)];
        for (int i = 0; i < _vectors.Length; i++)
        {
            BinaryPrimitives.WriteSingleLittleEndian(bytes.AsSpan(i * sizeof(float)), _vectors[i]);
        }
        File.WriteAllBytes(BinPath(basePath), bytes);
        File.WriteAllText(ManifestPath(basePath), JsonSerializer.Serialize(Manifest, JsonOptions));
    }

    public static EmbeddingIndex Load(string basePath)
    {
        var manifest = JsonSerializer.Deserialize<IndexManifest>(File.ReadAllText(ManifestPath(basePath)), JsonOptions)
            ?? throw new InvalidDataException("Index manifest is empty.");
        var bytes = File.ReadAllBytes(BinPath(basePath));
        if (bytes.Length % sizeof(float) != 0) throw new InvalidDataException("Index vectors are truncated.");
        var vectors = new float[bytes.Length / sizeof(float)];
        for (int i = 0; i < vectors.Length; i++)
        {
            vectors[i] = BinaryPrimitives.ReadSingleLittleEndian(bytes.AsSpan(i * sizeof(float)));
        }
        return new EmbeddingIndex(manifest, vectors);
    }
}
