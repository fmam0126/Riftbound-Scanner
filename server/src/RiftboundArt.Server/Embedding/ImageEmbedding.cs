using System.Text.Json;
using Microsoft.ML.OnnxRuntime;
using Microsoft.ML.OnnxRuntime.Tensors;
using RiftboundArt.Server.Imaging;

namespace RiftboundArt.Server.Embedding;

/// <summary>Turns an image into an embedding vector.</summary>
public interface IImageEmbedder
{
    /// <summary>Identifies the model, so an index built by another model is refused.</summary>
    string ModelId { get; }

    /// <summary>The length of the vectors <see cref="Embed"/> returns.</summary>
    int Dimensions { get; }

    /// <summary>Embeds an image of any size; resizing to the model's input is the embedder's job.</summary>
    float[] Embed(RgbImage image);
}

/// <summary>
/// The contract between the exported ONNX graph and this server, written by
/// <c>scripts/export-embeddinggemma-onnx.py</c> next to the model.
///
/// It exists so that nothing about the model's input is hard-coded here: the size
/// the image is resized to, how its values are scaled, and the tensor names all come
/// from the same script that produced the graph and checked it against PyTorch.
/// </summary>
public sealed record PreprocessSpec
{
    public required string ModelId { get; init; }
    public required string InputName { get; init; }
    public required string OutputName { get; init; }
    /// <summary>The fixed size the graph was exported for. Images are resized to exactly this.</summary>
    public required int Width { get; init; }
    public required int Height { get; init; }
    public required double RescaleFactor { get; init; }
    public required double[] Mean { get; init; }
    public required double[] Std { get; init; }
    public required int EmbeddingDim { get; init; }

    public static PreprocessSpec Load(string path)
    {
        var spec = JsonSerializer.Deserialize<PreprocessSpec>(File.ReadAllText(path), new JsonSerializerOptions(JsonSerializerDefaults.Web))
            ?? throw new InvalidDataException($"{path} is empty.");
        if (spec.Mean.Length != 3 || spec.Std.Length != 3) throw new InvalidDataException("mean and std must have three channels.");
        return spec;
    }

    /// <summary>
    /// Resizes and normalises an image into the graph's input: float32, NCHW, RGB,
    /// <c>(value * rescale - mean) / std</c>.
    /// </summary>
    public DenseTensor<float> ToTensor(RgbImage image)
    {
        var resized = Resampler.Resize(image, Width, Height);
        var tensor = new DenseTensor<float>([1, 3, Height, Width]);
        var buffer = tensor.Buffer.Span;
        int plane = Width * Height;
        var pixels = resized.Pixels;

        for (int c = 0; c < 3; c++)
        {
            double mean = Mean[c], std = Std[c];
            for (int i = 0; i < plane; i++)
            {
                buffer[c * plane + i] = (float)((pixels[i * 3 + c] * RescaleFactor - mean) / std);
            }
        }
        return tensor;
    }
}

/// <summary>
/// EmbeddingGemma 2's image path, run in-process with ONNX Runtime.
///
/// One <see cref="InferenceSession"/> for the life of the server: loading the graph
/// takes seconds and <c>Run</c> is safe to call from concurrent requests.
/// </summary>
public sealed class OnnxImageEmbedder : IImageEmbedder, IDisposable
{
    private readonly InferenceSession _session;
    private readonly PreprocessSpec _spec;

    public string ModelId => _spec.ModelId;
    public int Dimensions => _spec.EmbeddingDim;

    public OnnxImageEmbedder(string modelPath, PreprocessSpec spec)
    {
        _spec = spec;
        var options = new Microsoft.ML.OnnxRuntime.SessionOptions { GraphOptimizationLevel = GraphOptimizationLevel.ORT_ENABLE_ALL };
        _session = new InferenceSession(modelPath, options);
    }

    public float[] Embed(RgbImage image)
    {
        var input = NamedOnnxValue.CreateFromTensor(_spec.InputName, _spec.ToTensor(image));
        using var results = _session.Run([input], [_spec.OutputName]);
        var output = results[0].AsEnumerable<float>().ToArray();
        if (output.Length != _spec.EmbeddingDim)
        {
            throw new InvalidOperationException($"Model returned {output.Length} values, expected {_spec.EmbeddingDim}.");
        }
        return output;
    }

    public void Dispose() => _session.Dispose();
}
