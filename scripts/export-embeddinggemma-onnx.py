#!/usr/bin/env python
"""
Exports EmbeddingGemma 2's image path to ONNX for the artwork server (server/).

    python -m venv .cache/onnx-venv
    .cache/onnx-venv/Scripts/python -m pip install -r scripts/requirements-onnx.txt
    .cache/onnx-venv/Scripts/python scripts/export-embeddinggemma-onnx.py

Writes, into server/models/ (gitignored):

    embeddinggemma2-image.onnx   pixels in, a normalised 768-d embedding out
    preprocess.json              the input contract the C# server reads

What the graph contains, and why it is not just the vision tower
----------------------------------------------------------------
EmbeddingGemma 2 does not embed an image with its vision encoder alone. The image
is cut into 16 px patches, encoded by the vision tower, pooled 3x3 into "soft
tokens", and those tokens are placed into a text sequence
(`<bos> <boi> [image tokens] <eoi> <eos>`) that runs through the Gemma text
transformer; the embedding is the mean of its output, normalised. That is exactly
what `SentenceTransformer("google/embeddinggemma-2").encode(image)` does, and the
export keeps all of it.

What it leaves out is everything that is constant for an image of a fixed size:
the four text tokens are always the same, so their embeddings are computed here
and stored as a constant, and the 262k-entry vocabulary table (512 MB in float32)
never enters the graph. The patch positions are constant for the same reason. The
graph's only input is the resized image.

The size is fixed, not dynamic. The processor resizes every image, keeping its
aspect ratio, to the largest multiple of 48 px that fits the vision token budget,
and an artwork panel always has the same proportions — so it always lands on the
same size (432 x 336 for the catalogue's 176 x 136 crop at the default 70 tokens;
`--soft-tokens` picks another budget). That size is computed with the
processor's own function, recorded in preprocess.json, and the server resizes to
exactly it.

Checks, before anything is written
----------------------------------
1. The wrapped PyTorch graph against the stock Hugging Face pipeline
   (processor + model + mean pooling), on a real reference card. The stock run is
   in bfloat16 and the graph in float32, so the bar is cosine > 0.99, not
   identity (it measures 0.9995).
2. The ONNX graph against the wrapped PyTorch graph on the same tensor: cosine
   > 0.9999, i.e. the export changed nothing.

Memory: the model is loaded in bfloat16 and only the parts the graph needs are
converted to float32 (~1.2 GB). ONNX Runtime on CPU needs float32; float16 is
explicitly unsafe for this model (its activations overflow, per the model card).
"""

from __future__ import annotations

import argparse
import gc
import json
import math
from pathlib import Path

import numpy as np
import torch
from PIL import Image

MODEL_ID = "google/embeddinggemma-2"
ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "server" / "models"
CACHE_DIR = ROOT / ".cache" / "art"
CARDS = ROOT / "src" / "data" / "cards.json"

# Vision tokens per image. The model's default is 280, which turns the 176 x 136
# catalogue artwork into a 912 x 672 input — five times upscaled, so most of those
# tokens see interpolated pixels — and took ~4 s per image on a 16-thread laptop
# CPU, too slow for a phone that scans every 1.8 s. 70 tokens (a 432 x 336 input)
# took 0.74 s with top-5 at 99.7% on simulated scans; see the README, section 2a.
DEFAULT_SOFT_TOKENS = 70

# Must equal ART_IN_CARD in src/scan/geometry.ts and ArtRegionInCard in the server's
# appsettings.json (a Node test checks the latter).
ART_IN_CARD = {"x": 0.06, "y": 0.045, "width": 0.88, "height": 0.49}


def art_crop(card: Image.Image) -> Image.Image:
    """The artwork panel, rounded to pixels the same way RgbImage.Crop does."""
    w, h = card.size
    left = round(ART_IN_CARD["x"] * w)
    top = round(ART_IN_CARD["y"] * h)
    right = round((ART_IN_CARD["x"] + ART_IN_CARD["width"]) * w)
    bottom = round((ART_IN_CARD["y"] + ART_IN_CARD["height"]) * h)
    return card.crop((left, top, right, bottom))


def to_pixels(image: Image.Image, width: int, height: int) -> np.ndarray:
    """What the C# server feeds the graph: PIL bicubic resize, RGB, [0, 1], NCHW."""
    resized = image.convert("RGB").resize((width, height), Image.Resampling.BICUBIC)
    array = np.asarray(resized, dtype=np.float32) / 255.0
    return array.transpose(2, 0, 1)[None].copy()


def cosine(a: np.ndarray, b: np.ndarray) -> float:
    a = a.reshape(-1).astype(np.float64)
    b = b.reshape(-1).astype(np.float64)
    return float(a @ b / (np.linalg.norm(a) * np.linalg.norm(b)))


class ImageEmbedder(torch.nn.Module):
    """EmbeddingGemma 2 for one image of a fixed size, with every constant folded in."""

    def __init__(self, model, processor_inputs: dict, width: int, height: int, patch: int):
        super().__init__()
        config = model.config
        self.vision_tower = model.vision_tower
        self.embed_vision = model.embed_vision
        self.language_model = model.language_model
        self.patch = patch
        self.patches_high = height // patch
        self.patches_wide = width // patch

        input_ids = processor_inputs["input_ids"]
        image_mask = input_ids[0] == config.image_token_id
        image_slots = image_mask.nonzero().flatten()
        self.first_image = int(image_slots[0])
        self.image_tokens = int(image_slots.numel())
        if not torch.equal(image_slots, torch.arange(self.first_image, self.first_image + self.image_tokens)):
            raise RuntimeError("Expected the image tokens to be one contiguous run.")

        # The text tokens around the image, embedded once. Image slots get the pad
        # embedding first, exactly as EmbeddingGemma2Model.forward does, and are then
        # overwritten by the soft tokens.
        text_ids = torch.where(image_mask, config.text_config.pad_token_id, input_ids[0])
        with torch.no_grad():
            text_embeds = model.get_input_embeddings()(text_ids[None]).float()
        self.register_buffer("prefix", text_embeds[:, : self.first_image].clone())
        self.register_buffer("suffix", text_embeds[:, self.first_image + self.image_tokens :].clone())
        self.register_buffer("positions", processor_inputs["image_position_ids"].clone())
        self.max_patches = int(processor_inputs["image_position_ids"].shape[1])

    def forward(self, pixel_values: torch.Tensor) -> torch.Tensor:
        # (1, 3, H, W) -> (1, patches, 16*16*3) in the processor's layout:
        # row-major over patches, and (row, column, channel) inside each patch.
        p = self.patch
        patches = pixel_values.reshape(1, 3, self.patches_high, p, self.patches_wide, p)
        patches = patches.permute(0, 2, 4, 3, 5, 1).reshape(1, self.patches_high * self.patches_wide, p * p * 3)
        padding = self.max_patches - patches.shape[1]
        if padding > 0:
            patches = torch.cat([patches, patches.new_zeros(1, padding, p * p * 3)], dim=1)

        vision = self.vision_tower(pixel_values=patches, pixel_position_ids=self.positions).last_hidden_state
        soft_tokens = self.embed_vision(inputs_embeds=vision).reshape(-1, self.prefix.shape[-1])
        soft_tokens = soft_tokens[: self.image_tokens][None]

        inputs_embeds = torch.cat([self.prefix, soft_tokens, self.suffix], dim=1)
        hidden = self.language_model(inputs_embeds=inputs_embeds).last_hidden_state
        pooled = hidden.mean(dim=1)
        return torch.nn.functional.normalize(pooled, dim=-1)


def reference_card() -> Image.Image:
    cards = json.loads(CARDS.read_text(encoding="utf-8"))["cards"]
    for card in cards:
        path = CACHE_DIR / f"{card.get('productId')}.jpg"
        if path.exists():
            return Image.open(path).convert("RGB")
    raise SystemExit(f"No cached reference image in {CACHE_DIR}; run the server's build-index once, or fetch one.")


def write_resampler_fixture(path: Path) -> None:
    """A tiny PIL-resized image, pinned by the C# Resampler tests."""
    rng = np.random.default_rng(7)
    source = rng.integers(0, 256, size=(23, 31, 3), dtype=np.uint8)
    cases = []
    for width, height in [(13, 9), (57, 41), (31, 50)]:
        out = np.asarray(Image.fromarray(source).resize((width, height), Image.Resampling.BICUBIC))
        cases.append({"width": width, "height": height, "pixels": out.reshape(-1).tolist()})
    path.write_text(json.dumps({
        "note": "Generated by scripts/export-embeddinggemma-onnx.py --fixture-only with Pillow's BICUBIC resize.",
        "sourceWidth": 31, "sourceHeight": 23, "source": source.reshape(-1).tolist(), "cases": cases,
    }), encoding="utf-8")
    print(f"Wrote {path}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--fixture-only", action="store_true", help="only write the C# resampler test fixture")
    parser.add_argument("--soft-tokens", type=int, default=DEFAULT_SOFT_TOKENS, choices=[70, 140, 280, 560, 1120],
                        help=f"vision token budget per image (default {DEFAULT_SOFT_TOKENS}; see the module note)")
    parser.add_argument("--out", type=Path, default=OUT_DIR, help="output directory (default server/models)")
    args = parser.parse_args()

    fixture = ROOT / "server" / "tests" / "RiftboundArt.Server.Tests" / "Fixtures" / "pil-bicubic.json"
    fixture.parent.mkdir(parents=True, exist_ok=True)
    write_resampler_fixture(fixture)
    if args.fixture_only:
        return

    from transformers import AutoConfig, AutoModel, AutoProcessor
    from transformers.models.gemma4.image_processing_pil_gemma4 import get_aspect_ratio_preserving_size

    out_dir: Path = args.out
    out_dir.mkdir(parents=True, exist_ok=True)
    torch.set_grad_enabled(False)

    print(f"Loading {MODEL_ID} (text + vision, bfloat16)...")
    processor = AutoProcessor.from_pretrained(MODEL_ID)
    config = AutoConfig.from_pretrained(MODEL_ID)
    config.audio_config = None
    # Eager attention: the same arithmetic as SDPA, written as plain matmuls and a
    # softmax, which the ONNX exporter can convert (it cannot convert grouped-query SDPA).
    model = AutoModel.from_pretrained(MODEL_ID, config=config, dtype=torch.bfloat16, attn_implementation="eager").eval()

    image_processor = processor.image_processor
    patch = image_processor.patch_size
    pooling = image_processor.pooling_kernel_size
    max_soft_tokens = args.soft_tokens

    art = art_crop(reference_card())
    height, width = get_aspect_ratio_preserving_size(
        height=art.size[1], width=art.size[0], patch_size=patch,
        max_patches=max_soft_tokens * pooling**2, pooling_kernel_size=pooling,
    )
    print(f"Artwork crop {art.size[0]}x{art.size[1]} -> model input {width}x{height} "
          f"({(width // patch) * (height // patch) // pooling**2} soft tokens)")

    # 1. The stock pipeline, as SentenceTransformer runs it: the image processor, the
    # sequence <bos> <boi> [image tokens] <eoi> <eos> (what encode(image) builds), the
    # model, and mean pooling.
    image_inputs = image_processor(images=[art], max_soft_tokens=max_soft_tokens, return_tensors="pt")
    soft_tokens = int(image_inputs["num_soft_tokens_per_image"][0])
    ids = [processor.tokenizer.bos_token_id, config.boi_token_id] + [config.image_token_id] * soft_tokens \
        + [config.eoi_token_id, processor.tokenizer.eos_token_id]
    inputs = {
        "input_ids": torch.tensor([ids]),
        "attention_mask": torch.ones(1, len(ids), dtype=torch.long),
        "pixel_values": image_inputs["pixel_values"].to(torch.bfloat16),
        "image_position_ids": image_inputs["image_position_ids"],
    }
    output = model(**inputs)
    hidden = output.last_hidden_state.float()
    mask = inputs["attention_mask"][..., None].float()
    stock = torch.nn.functional.normalize((hidden * mask).sum(1) / mask.sum(1), dim=-1).numpy()

    wrapper = ImageEmbedder(model, inputs, width, height, patch)
    # Free what the graph does not use before converting to float32.
    model.language_model.embed_tokens = None
    del model, output, hidden
    gc.collect()
    wrapper = wrapper.float().eval()
    gc.collect()

    pixels = to_pixels(art, width, height)
    wrapped = wrapper(torch.from_numpy(pixels)).numpy()
    agreement = cosine(wrapped, stock)
    print(f"Wrapped graph vs stock pipeline: cosine {agreement:.5f}")
    if agreement < 0.99:
        raise SystemExit("The wrapped graph does not reproduce the stock pipeline; not exporting.")

    model_path = out_dir / "embeddinggemma2-image.onnx"
    print(f"Exporting {model_path}...")
    torch.onnx.export(
        wrapper,
        (torch.from_numpy(pixels),),
        str(model_path),
        input_names=["pixel_values"],
        output_names=["embedding"],
        opset_version=18,
        dynamo=False,
        do_constant_folding=True,
    )
    del wrapper
    gc.collect()

    import onnxruntime as ort

    session = ort.InferenceSession(str(model_path), providers=["CPUExecutionProvider"])
    exported = session.run(["embedding"], {"pixel_values": pixels})[0]
    parity = cosine(exported, wrapped)
    print(f"ONNX vs PyTorch: cosine {parity:.6f}")
    if parity < 0.9999:
        raise SystemExit("The ONNX graph disagrees with PyTorch; the export is not trustworthy.")

    spec = {
        # The budget is part of the identity: an index embedded at one budget must not
        # be searched with queries embedded at another, and the server refuses to.
        "modelId": f"{MODEL_ID}@{max_soft_tokens}",
        "inputName": "pixel_values",
        "outputName": "embedding",
        "width": width,
        "height": height,
        "rescaleFactor": 1 / 255,
        "mean": [0.0, 0.0, 0.0],
        "std": [1.0, 1.0, 1.0],
        "embeddingDim": int(exported.shape[-1]),
        "resample": "bicubic (PIL)",
        "softTokens": (width // patch) * (height // patch) // pooling**2,
        "checks": {"wrappedVsStock": round(agreement, 6), "onnxVsPytorch": round(parity, 6)},
    }
    (out_dir / "preprocess.json").write_text(json.dumps(spec, indent=2), encoding="utf-8")
    print(f"Wrote {out_dir / 'preprocess.json'}")


if __name__ == "__main__":
    main()
