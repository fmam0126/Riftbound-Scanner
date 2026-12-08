using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.Options;
using RiftboundArt.Server;
using RiftboundArt.Server.Build;
using RiftboundArt.Server.Imaging;

// `dotnet run -- build-index [--evaluate N] [--limit N]` builds the reference index
// instead of starting the server. The command is taken off the arguments before the
// host sees them, so it is not mistaken for a configuration value.
bool buildIndex = args.Length > 0 && args[0] == "build-index";
var hostArgs = buildIndex ? args[1..] : args;

var builder = WebApplication.CreateBuilder(hostArgs);
builder.Services.Configure<ArtServerOptions>(builder.Configuration.GetSection(ArtServerOptions.Section));

var maxUpload = builder.Configuration.GetSection(ArtServerOptions.Section).Get<ArtServerOptions>()?.MaxUploadBytes
    ?? new ArtServerOptions().MaxUploadBytes;
// A little headroom over the image limit for the multipart framing, so an image just
// under the limit is judged by the explicit check below (a clear 413) rather than
// failing inside the form reader.
builder.Services.Configure<FormOptions>(o => o.MultipartBodyLengthLimit = maxUpload + 64 * 1024);
builder.WebHost.ConfigureKestrel(o => o.Limits.MaxRequestBodySize = maxUpload + 64 * 1024);

builder.Services.AddSingleton(services => ArtEngine.Load(
    services.GetRequiredService<IOptions<ArtServerOptions>>().Value,
    services.GetRequiredService<IWebHostEnvironment>().ContentRootPath,
    services.GetRequiredService<ILoggerFactory>().CreateLogger<ArtEngine>()));

if (buildIndex)
{
    var options = builder.Configuration.GetSection(ArtServerOptions.Section).Get<ArtServerOptions>() ?? new ArtServerOptions();
    return await IndexBuilder.RunAsync(options, builder.Environment.ContentRootPath, hostArgs);
}

var app = builder.Build();

// Load the model at startup rather than on the first scan, so the first scan is not
// the one that waits several seconds and the log says straight away if it failed.
var engine = app.Services.GetRequiredService<ArtEngine>();
if (!engine.IsAvailable) app.Logger.LogWarning("Artwork matching unavailable: {Reason}", engine.UnavailableReason);

app.MapGet("/health", (ArtEngine art) => Results.Ok(new
{
    available = art.IsAvailable,
    reason = art.UnavailableReason,
    model = art.Model,
    cards = art.CardCount,
}));

app.MapPost("/v1/art/match", async (HttpRequest request, ArtEngine art, IOptions<ArtServerOptions> settings, CancellationToken cancellation) =>
{
    if (!art.IsAvailable)
    {
        return Results.Problem(art.UnavailableReason, statusCode: StatusCodes.Status503ServiceUnavailable);
    }
    if (!request.HasFormContentType)
    {
        return Results.Problem("Send the artwork as multipart/form-data in a field named `image`.", statusCode: StatusCodes.Status400BadRequest);
    }

    long limit = settings.Value.MaxUploadBytes;
    if (request.ContentLength > limit + 64 * 1024)
    {
        return Results.Problem($"The image is larger than {limit} bytes.", statusCode: StatusCodes.Status413PayloadTooLarge);
    }

    IFormCollection form;
    try
    {
        form = await request.ReadFormAsync(cancellation);
    }
    catch (InvalidDataException)
    {
        return Results.Problem($"The image is larger than {limit} bytes.", statusCode: StatusCodes.Status413PayloadTooLarge);
    }

    var file = form.Files.GetFile("image");
    if (file is null || file.Length == 0)
    {
        return Results.Problem("No `image` field in the upload.", statusCode: StatusCodes.Status400BadRequest);
    }
    if (file.Length > limit)
    {
        return Results.Problem($"The image is larger than {limit} bytes.", statusCode: StatusCodes.Status413PayloadTooLarge);
    }

    RgbImage artwork;
    try
    {
        using var buffer = new MemoryStream((int)file.Length);
        await file.CopyToAsync(buffer, cancellation);
        artwork = RgbImage.Decode(buffer.GetBuffer().AsSpan(0, (int)buffer.Length));
    }
    catch (InvalidImageException error)
    {
        return Results.Problem(error.Message, statusCode: StatusCodes.Status400BadRequest);
    }

    return Results.Ok(art.Match(artwork));
}).DisableAntiforgery();

app.Run();
return 0;

/// <summary>Exposed so the integration tests can host the app in memory.</summary>
public partial class Program;
