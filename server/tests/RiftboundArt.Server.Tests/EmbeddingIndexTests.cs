using RiftboundArt.Server.Index;

namespace RiftboundArt.Server.Tests;

public class EmbeddingIndexTests
{
    internal static EmbeddingIndex IndexOf(params (string Key, float[] Vector)[] rows)
    {
        int dims = rows[0].Vector.Length;
        var vectors = rows.SelectMany(r => EmbeddingIndex.Truncate(r.Vector, dims)).ToArray();
        return new EmbeddingIndex(new IndexManifest
        {
            Model = "test-model",
            Dims = dims,
            GeneratedAt = DateTimeOffset.UnixEpoch,
            Keys = rows.Select(r => r.Key).ToList(),
            SourceArtWidth = 176,
            SourceArtHeight = 136,
        }, vectors);
    }

    [Fact]
    public void Truncation_keeps_the_leading_dimensions_at_unit_length()
    {
        var truncated = EmbeddingIndex.Truncate([3f, 4f, 100f, -50f], 2);

        Assert.Equal(2, truncated.Length);
        Assert.Equal(0.6f, truncated[0], 5);
        Assert.Equal(0.8f, truncated[1], 5);
    }

    [Fact]
    public void Truncation_refuses_a_vector_shorter_than_asked_for_or_all_zero()
    {
        Assert.Throws<ArgumentOutOfRangeException>(() => EmbeddingIndex.Truncate([1f, 2f], 3));
        Assert.Throws<ArgumentException>(() => EmbeddingIndex.Truncate([0f, 0f, 1f], 2));
    }

    [Fact]
    public void Search_ranks_by_cosine_similarity_best_first()
    {
        var index = IndexOf(("FAR", [0f, 1f]), ("NEAR", [1f, 0.1f]), ("MID", [1f, 1f]));

        var results = index.Search(EmbeddingIndex.Truncate([1f, 0f], 2), 3);

        Assert.Equal(["NEAR", "MID", "FAR"], results.Select(r => r.Key));
        Assert.True(results[0].Similarity > results[1].Similarity);
        Assert.Equal(0f, results[2].Similarity, 5);
    }

    [Fact]
    public void Identical_pictures_tie_and_are_ordered_by_key()
    {
        // Two printings TCGplayer publishes the same image for embed identically; the
        // app turns that tie into a question, and needs the order to be stable.
        var index = IndexOf(("OGN-010b", [1f, 0f]), ("OGN-010a", [1f, 0f]), ("OTHER", [0f, 1f]));

        var results = index.Search(EmbeddingIndex.Truncate([1f, 0.2f], 2), 2);

        Assert.Equal(["OGN-010a", "OGN-010b"], results.Select(r => r.Key));
        Assert.Equal(results[0].Similarity, results[1].Similarity);
    }

    [Fact]
    public void Search_returns_at_most_k_and_rejects_the_wrong_length()
    {
        var index = IndexOf(("A", [1f, 0f]), ("B", [0f, 1f]));

        Assert.Single(index.Search(EmbeddingIndex.Truncate([1f, 1f], 2), 1));
        Assert.Equal(2, index.Search(EmbeddingIndex.Truncate([1f, 1f], 2), 10).Count);
        Assert.Throws<ArgumentException>(() => index.Search([1f, 0f, 0f], 1));
    }

    [Fact]
    public void Round_trips_through_its_files()
    {
        var index = IndexOf(("A", [1f, 2f, 3f]), ("B", [-1f, 0.5f, 2f]));
        var basePath = Path.Combine(Path.GetTempPath(), $"art-index-{Guid.NewGuid():N}");
        try
        {
            index.Save(basePath);
            var loaded = EmbeddingIndex.Load(basePath);

            Assert.Equal(index.Manifest.Keys, loaded.Manifest.Keys);
            Assert.Equal(index.Manifest.Model, loaded.Manifest.Model);
            Assert.Equal(176, loaded.Manifest.SourceArtWidth);
            Assert.Equal(index.Vector(1).ToArray(), loaded.Vector(1).ToArray());
        }
        finally
        {
            File.Delete(EmbeddingIndex.BinPath(basePath));
            File.Delete(EmbeddingIndex.ManifestPath(basePath));
        }
    }

    [Fact]
    public void Refuses_vectors_that_do_not_match_the_manifest()
    {
        var manifest = new IndexManifest
        {
            Model = "m", Dims = 4, GeneratedAt = DateTimeOffset.UnixEpoch, Keys = ["A", "B"],
            SourceArtWidth = 1, SourceArtHeight = 1,
        };

        Assert.Throws<ArgumentException>(() => new EmbeddingIndex(manifest, new float[7]));
    }
}
