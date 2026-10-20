#!/usr/bin/env node
/**
 * Builds the bundled artwork index: a signature per card, and the small reference
 * images the keypoint pass checks a shortlist against.
 *
 * Run directly with Node (which strips the TypeScript types natively), e.g.
 * `npm run build:art`. No bundler or transpiler step is involved.
 *
 * Why the work happens here rather than on the phone
 * --------------------------------------------------
 * Recognising a card by its artwork needs something to compare against, and a
 * phone is the wrong place to prepare it: fetching 1,400 images on every launch
 * would break the app's promise of scanning offline, and describing them on
 * device would spend seconds per scan on work that never changes. So the database
 * is described once, here, and the app ships the description.
 *
 * Two outputs, in one file, because the scanner compares in two stages (see
 * `artMatch.ts`):
 *
 *   - `signatures` — a ~145-character signature per card (~200 KB in total). Cheap
 *     enough to score against every card on every scan, which is what produces the
 *     ranked shortlist, and what still answers on a build with no thumbnails.
 *   - `thumbs` — an 80x62 grayscale JPEG of the artwork per card, base64 (~3 MB).
 *     Only the shortlist is decoded from it, and only to answer the one question
 *     the signature cannot: are the *local details* of this artwork the same as
 *     the card the signature chose? Omitted by `--no-thumbs`, in which case the
 *     app reports that pass unavailable and caps its confidence instead.
 *
 * They share a file so that leaving the thumbnails out is a *smaller file* rather
 * than a missing one: the app imports this JSON unconditionally, and a second
 * import that only exists sometimes would fail the bundle rather than degrade.
 *
 * The signature is produced by `src/logic/artSignature.ts`, the same module the
 * app imports, so the two sides cannot drift into comparing different things.
 *
 * Usage:
 *   npm run build:art                 # both outputs, using .cache/art/ for images
 *   npm run build:art -- --force      # ignore the image cache and refetch
 *   npm run build:art -- --limit 40   # first 40 cards only, for a smoke test
 *   npm run build:art -- --no-thumbs  # signatures only (the small output)
 *   npm run build:art -- --queries    # also refresh tests/fixtures/art-queries.json
 *   npm run build:art -- --queries-only  # only the fixture (fast; uses the cache)
 *   npm run verify:art                # validate the committed outputs, no network
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import jpeg from 'jpeg-js';

import type { CardDatabase, CardRecord } from '../src/types.ts';
import {
  ART_COLOR_GRID,
  ART_GRAY_SIZE,
  describeArt,
  encodeSignature,
  type ArtSignature,
  type ArtSignatureJson,
} from '../src/logic/artSignature.ts';
import { ART_IN_CARD } from '../src/scan/geometry.ts';

/* ------------------------------------------------------------------ *
 * Config
 * ------------------------------------------------------------------ */

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const CACHE_DIR = resolve(ROOT, '.cache/art');
const CARDS_FILE = resolve(ROOT, 'src/data/cards.json');
const OUT_SIGNATURES = resolve(ROOT, 'src/data/art.json');
const OUT_QUERIES = resolve(ROOT, 'tests/fixtures/art-queries.json');

/**
 * Reference thumbnail geometry.
 *
 * Both dimensions are fixed rather than derived from the art box's aspect ratio,
 * because the *point* of these is that the keypoint descriptors are computed at
 * the same scale on both sides: a query crop resized to exactly this box puts the
 * same printed feature on the same pixel as in the reference. Aspect error between
 * the two would shear every descriptor.
 *
 * 80x62 is the largest size whose base64 pack stays around 3 MB, which is the
 * budget for it. Smaller than this and ORB finds too few stable corners to confirm
 * anything; much larger and the bundle grows faster than the accuracy does.
 */
export const THUMB_WIDTH = 80;
export const THUMB_HEIGHT = 62;

/** Quality for the reference thumbnails: good enough for keypoints, not more. */
const THUMB_QUALITY = 62;

/** How many images to fetch at once. Polite to a free CDN, still quick. */
const FETCH_CONCURRENCY = 8;

const argv = process.argv.slice(2);
const FORCE = argv.includes('--force');
const VERIFY_ONLY = argv.includes('--verify-only');
const NO_THUMBS = argv.includes('--no-thumbs');
const WRITE_QUERIES = argv.includes('--queries') || argv.includes('--queries-only');
const QUERIES_ONLY = argv.includes('--queries-only');
const LIMIT = (() => {
  const index = argv.indexOf('--limit');
  if (index < 0) return null;
  const value = Number.parseInt(argv[index + 1] ?? '', 10);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error('--limit needs a positive number, e.g. --limit 40');
  }
  return value;
})();

/* ------------------------------------------------------------------ *
 * Image handling (Node-only, so deliberately separate from the app's code)
 * ------------------------------------------------------------------ */

interface RgbImage {
  /** RGBA, byte-ordered and row-major as `jpeg-js` produced it. */
  data: Uint8Array;
  width: number;
  height: number;
}

/** Copies a fractional rectangle out of an image, clamped to its bounds. */
function crop(image: RgbImage, region: { x: number; y: number; width: number; height: number }): RgbImage {
  const x0 = Math.max(0, Math.min(image.width - 1, Math.round(region.x * image.width)));
  const y0 = Math.max(0, Math.min(image.height - 1, Math.round(region.y * image.height)));
  const width = Math.max(1, Math.min(image.width - x0, Math.round(region.width * image.width)));
  const height = Math.max(1, Math.min(image.height - y0, Math.round(region.height * image.height)));

  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const from = ((y0 + y) * image.width + x0) * 4;
    data.set(image.data.subarray(from, from + width * 4), y * width * 4);
  }
  return { data, width, height };
}

/**
 * Area-average resize.
 *
 * The same operation OpenCV's `INTER_AREA` performs at scan time, and the right
 * one for shrinking: every pixel of the source contributes to exactly one output
 * pixel, so no detail is aliased into a false edge. This is what keeps the
 * reference thumbnail and the phone's crop comparable — a nearest-neighbour or
 * bilinear shrink here would drop different pixels than the app does, and the two
 * would describe slightly different pictures.
 */
function resize(image: RgbImage, width: number, height: number): RgbImage {
  const data = new Uint8Array(width * height * 4);
  const sx = image.width / width;
  const sy = image.height / height;

  for (let y = 0; y < height; y += 1) {
    const y0 = Math.floor(y * sy);
    const y1 = Math.min(image.height, Math.max(y0 + 1, Math.floor((y + 1) * sy)));
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.floor(x * sx);
      const x1 = Math.min(image.width, Math.max(x0 + 1, Math.floor((x + 1) * sx)));

      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let yy = y0; yy < y1; yy += 1) {
        for (let xx = x0; xx < x1; xx += 1) {
          const i = (yy * image.width + xx) * 4;
          r += image.data[i] as number;
          g += image.data[i + 1] as number;
          b += image.data[i + 2] as number;
          n += 1;
        }
      }

      const o = (y * width + x) * 4;
      data[o] = Math.round(r / n);
      data[o + 1] = Math.round(g / n);
      data[o + 2] = Math.round(b / n);
      data[o + 3] = 255;
    }
  }

  return { data, width, height };
}

/** The pixels `describeArt` wants: a 32x32 luma reduction and a 4x4 colour grid. */
function describeImage(image: RgbImage): ArtSignature {
  const small = resize(image, ART_GRAY_SIZE, ART_GRAY_SIZE);
  const gray = new Uint8Array(ART_GRAY_SIZE * ART_GRAY_SIZE);
  for (let i = 0; i < gray.length; i += 1) {
    const o = i * 4;
    gray[i] = Math.round(
      0.299 * (small.data[o] as number) +
        0.587 * (small.data[o + 1] as number) +
        0.114 * (small.data[o + 2] as number),
    );
  }

  const grid = resize(image, ART_COLOR_GRID, ART_COLOR_GRID);
  const color = new Uint8Array(ART_COLOR_GRID * ART_COLOR_GRID * 3);
  for (let i = 0; i < color.length; i += 1) {
    // RGBA in, RGB out: the alpha byte of each cell is dropped.
    color[i] = grid.data[Math.floor(i / 3) * 4 + (i % 3)] as number;
  }

  return describeArt({ gray, color });
}

/** A grayscale reference thumbnail, held in a colour container as r=g=b. */
function thumbnail(image: RgbImage): RgbImage {
  const small = resize(image, THUMB_WIDTH, THUMB_HEIGHT);
  const data = new Uint8Array(small.data.length);
  for (let i = 0; i < data.length; i += 4) {
    // Luma in all three channels, so JPEG's chroma planes are constant and the
    // whole file collapses to one luma plane — which is why these are ~1.6 KB
    // rather than several times that.
    const luma = Math.round(
      0.299 * (small.data[i] as number) +
        0.587 * (small.data[i + 1] as number) +
        0.114 * (small.data[i + 2] as number),
    );
    data[i] = luma;
    data[i + 1] = luma;
    data[i + 2] = luma;
    data[i + 3] = 255;
  }
  return { data, width: THUMB_WIDTH, height: THUMB_HEIGHT };
}

/* ------------------------------------------------------------------ *
 * Fetching
 * ------------------------------------------------------------------ */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Downloads one product image, caching it on disk so reruns are offline. */
async function fetchImage(card: CardRecord): Promise<Buffer> {
  const cacheFile = resolve(CACHE_DIR, `${card.productId}.jpg`);
  if (!FORCE && existsSync(cacheFile)) {
    return readFile(cacheFile);
  }
  if (card.imageUrl === null) {
    throw new Error(`${card.key} has no image URL`);
  }

  let lastError: unknown = null;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      const response = await fetch(card.imageUrl, {
        headers: { 'User-Agent': 'riftbound-scanner/1.0 (+artwork database build script)' },
        signal: AbortSignal.timeout(45_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      await writeFile(cacheFile, bytes);
      return bytes;
    } catch (error) {
      lastError = error;
      // Transient network failures are the norm against a public CDN, and a full
      // run is 1,400 images: giving up on the first one would make this script
      // unrunnable. Back off and try again.
      if (attempt < 4) await sleep(250 * attempt * attempt);
    }
  }
  throw new Error(
    `could not fetch ${card.imageUrl}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

/** Runs `worker` over `items`, `FETCH_CONCURRENCY` at a time, reporting progress. */
async function forEachConcurrent<T>(
  items: readonly T[],
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  let done = 0;
  const runners = Array.from({ length: Math.min(FETCH_CONCURRENCY, items.length) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      await worker(items[index] as T, index);
      done += 1;
      if (done % 100 === 0 || done === items.length) {
        process.stdout.write(`\r  ${done}/${items.length} described`);
      }
    }
  });
  await Promise.all(runners);
  if (items.length > 0) process.stdout.write('\n');
}

/* ------------------------------------------------------------------ *
 * Query fixtures
 * ------------------------------------------------------------------ */

/** How many simulated scans the accuracy fixture holds. */
const QUERY_COUNT = 80;

/** A deterministic PRNG, so the fixtures a test asserts on are the same on every
 * machine and every run. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * How a photographed card differs from the reference image of it.
 *
 * These are the differences the descriptor has to survive, and they are modelled
 * rather than imagined — each one is something a phone does to a picture of a
 * card held under a lamp:
 *
 *   - `exposure`  auto-exposure picking a different level (±12%).
 *   - `gamma`     the sensor's tone curve differing from TCGplayer's scan (±6%).
 *   - `white`     auto white balance leaning warm or cool (per-channel ±8%).
 *   - `blur`      slight focus error, or a hand that is not perfectly still.
 *   - `noise`     sensor noise in a dim room.
 *   - `jpeg`      a second generation of compression.
 *   - `shift`     the contour detector's corners landing a couple of percent off,
 *                 which moves the crop rather than the picture.
 *   - `glare`     a specular highlight over part of the art. This is the case that
 *                 genuinely hurts: it *hides* part of the picture rather than
 *                 degrading all of it, so it is the one worth measuring.
 */
export type Perturbation = {
  exposure: number;
  gamma: number;
  white: [number, number, number];
  blur: number;
  noise: number;
  jpegQuality: number | null;
  shift: { x: number; y: number; scale: number };
  glare: number;
};

/** Picks a plausible set of capture conditions, deterministically. */
function randomPerturbation(random: () => number): Perturbation {
  const signed = (magnitude: number): number => (random() * 2 - 1) * magnitude;
  return {
    exposure: 1 + signed(0.12),
    gamma: 1 + signed(0.06),
    white: [1 + signed(0.08), 1 + signed(0.04), 1 + signed(0.08)],
    blur: random() < 0.5 ? 0 : 1,
    noise: random() * 7,
    jpegQuality: random() < 0.6 ? Math.round(62 + random() * 18) : null,
    shift: { x: signed(0.02), y: signed(0.02), scale: 1 + signed(0.02) },
    glare: random() < 0.35 ? 0.35 + random() * 0.4 : 0,
  };
}

/** Applies a set of capture conditions to a reference crop. */
function perturb(image: RgbImage, p: Perturbation, random: () => number): RgbImage {
  // Geometry first: a mis-cropped card is sampled at a different origin, which is
  // a different operation from anything photometric below.
  const inset = (1 - p.shift.scale) / 2;
  const shifted = crop(image, {
    x: inset + p.shift.x,
    y: inset + p.shift.y,
    width: p.shift.scale,
    height: p.shift.scale,
  });
  const base = resize(shifted, image.width, image.height);

  let data = base.data;
  if (p.blur > 0) data = boxBlur(data, base.width, base.height);

  const out = new Uint8Array(data.length);
  const glareX = 0.25 + random() * 0.5;
  const glareY = 0.25 + random() * 0.5;
  const glareRadius = 0.25 + random() * 0.3;

  for (let y = 0; y < base.height; y += 1) {
    for (let x = 0; x < base.width; x += 1) {
      const i = (y * base.width + x) * 4;
      const u = x / base.width;
      const v = y / base.height;

      // Glare is additive light, so it is applied before the tone curve, as a
      // real highlight would be.
      let glare = 0;
      if (p.glare > 0) {
        const distance = Math.hypot(u - glareX, v - glareY) / glareRadius;
        if (distance < 1) glare = p.glare * (1 - distance) ** 2;
      }

      for (let channel = 0; channel < 3; channel += 1) {
        const raw = (data[i + channel] as number) / 255;
        const lit = Math.min(1, raw + glare);
        const curved = lit ** p.gamma * p.exposure * (p.white[channel] as number);
        const value = Math.max(0, Math.min(1, curved)) * 255;
        const noise = p.noise > 0 ? (random() * 2 - 1) * p.noise : 0;
        out[i + channel] = Math.max(0, Math.min(255, Math.round(value + noise)));
      }
      out[i + 3] = 255;
    }
  }

  if (p.jpegQuality !== null) {
    const encoded = jpeg.encode({ data: out, width: base.width, height: base.height }, p.jpegQuality);
    const decoded = jpeg.decode(encoded.data, { useTArray: true });
    return { data: new Uint8Array(decoded.data), width: decoded.width, height: decoded.height };
  }
  return { data: out, width: base.width, height: base.height };
}

/** A 3x3 box blur, the cheapest honest stand-in for a soft focus. */
function boxBlur(data: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(data.length);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        let sum = 0;
        let n = 0;
        for (let dy = -1; dy <= 1; dy += 1) {
          const yy = y + dy;
          if (yy < 0 || yy >= height) continue;
          for (let dx = -1; dx <= 1; dx += 1) {
            const xx = x + dx;
            if (xx < 0 || xx >= width) continue;
            sum += data[(yy * width + xx) * 4 + channel] as number;
            n += 1;
          }
        }
        out[i + channel] = Math.round(sum / n);
      }
      out[i + 3] = 255;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * Main
 * ------------------------------------------------------------------ */

interface ArtDatabase {
  meta: {
    version: number;
    generatedAt: string;
    source: string;
    cardCount: number;
    /** Side of the square luma reduction the hashes came from. */
    graySize: number;
    /** Side of the colour grid. */
    colorGrid: number;
    /**
     * Cards the reference images for could not be fetched, usually because the
     * image itself is no longer on TCGplayer's CDN (a 403, not a network blip).
     *
     * Recorded rather than treated as a failure, because nothing can be done
     * about it here: `verify:art` uses this list to tell an *expected* gap from
     * an index that is merely out of date, and the scanner simply falls back to
     * OCR for these cards, which it does for any card with no signature.
     */
    missing: string[];
    /** How the reference thumbnails were made; absent when none are included. */
    thumbs: {
      width: number;
      height: number;
      quality: number;
      /** The region of the card each thumbnail covers, as fractions. */
      region: { x: number; y: number; width: number; height: number };
      format: 'jpeg-gray';
    } | null;
  };
  /** Card key -> signature. */
  signatures: Record<string, ArtSignatureJson>;
  /** Card key -> base64 grayscale JPEG of the artwork; empty when not included. */
  thumbs: Record<string, string>;
}

async function readCards(): Promise<CardDatabase> {
  return JSON.parse(await readFile(CARDS_FILE, 'utf8')) as CardDatabase;
}

/**
 * Checks the committed outputs without touching the network.
 *
 * A signature that has drifted out of step with the card database — a set added
 * upstream and never re-indexed — is the failure mode worth catching, and it is
 * invisible at runtime: those cards simply never match by artwork.
 */
async function verify(): Promise<void> {
  const cards = await readCards();
  const art = JSON.parse(await readFile(OUT_SIGNATURES, 'utf8')) as ArtDatabase;

  const expectedGaps = new Set(art.meta.missing ?? []);
  const missing = cards.cards.filter(
    (card) => art.signatures[card.key] === undefined && !expectedGaps.has(card.key),
  );
  const unknown = Object.keys(art.signatures).filter(
    (key) => !cards.cards.some((card) => card.key === key),
  );

  const wrongLength = Object.entries(art.signatures).filter(
    ([, signature]) =>
      signature.p.length !== 16 ||
      signature.d.length !== 16 ||
      signature.c.length !== ART_COLOR_GRID * ART_COLOR_GRID * 3 * 2,
  );

  console.log(`cards:          ${cards.cards.length}`);
  console.log(`signatures:     ${Object.keys(art.signatures).length}`);
  console.log(`known gaps:     ${expectedGaps.size} (reference image unavailable upstream)`);
  console.log(`unindexed:      ${missing.length}`);
  console.log(`unknown:        ${unknown.length}`);
  console.log(`malformed:      ${wrongLength.length}`);

  let thumbCount = 0;
  const thumbMeta = art.meta.thumbs;
  if (thumbMeta !== null && thumbMeta !== undefined) {
    thumbCount = Object.keys(art.thumbs ?? {}).length;
    console.log(`thumbnails:     ${thumbCount} at ${thumbMeta.width}x${thumbMeta.height}`);
  } else {
    console.log('thumbnails:     none (the keypoint pass will report itself unavailable)');
  }

  if (missing.length > 0 || unknown.length > 0 || wrongLength.length > 0) {
    if (missing.length > 0) {
      console.log(`  first missing: ${missing.slice(0, 5).map((c) => c.key).join(', ')}`);
    }
    if (unknown.length > 0) {
      console.log(`  first unknown: ${unknown.slice(0, 5).join(', ')}`);
    }
    if (wrongLength.length > 0) {
      console.log(`  first malformed: ${wrongLength.slice(0, 5).map(([key]) => key).join(', ')}`);
    }
    console.log('\nartwork index is out of date — run `npm run build:art`');
    process.exitCode = 1;
    return;
  }

  console.log('\nartwork index matches the card database');
}

async function main(): Promise<void> {
  if (VERIFY_ONLY) {
    await verify();
    return;
  }

  await mkdir(CACHE_DIR, { recursive: true });

  const cards = await readCards();

  if (QUERIES_ONLY) {
    await writeQueryFixtures(cards.cards);
    return;
  }

  const targets = LIMIT === null ? cards.cards : cards.cards.slice(0, LIMIT);
  console.log(
    `describing artwork for ${targets.length} card${targets.length === 1 ? '' : 's'}` +
      `${LIMIT === null ? '' : ' (limited)'}`,
  );

  const signatures: Record<string, ArtSignatureJson> = {};
  const thumbs: Record<string, string> = {};
  const failures: Array<{ key: string; reason: string }> = [];

  await forEachConcurrent(targets, async (card) => {
    try {
      const bytes = await fetchImage(card);
      const decoded = jpeg.decode(bytes, { useTArray: true });
      if (decoded.width < 40 || decoded.height < 56) {
        throw new Error(`image is only ${decoded.width}x${decoded.height}`);
      }
      const image: RgbImage = {
        data: new Uint8Array(decoded.data),
        width: decoded.width,
        height: decoded.height,
      };
      const art = crop(image, ART_IN_CARD);

      signatures[card.key] = encodeSignature(describeImage(art));
      if (!NO_THUMBS) {
        thumbs[card.key] = Buffer.from(
          jpeg.encode(thumbnail(art), THUMB_QUALITY).data,
        ).toString('base64');
      }
    } catch (error) {
      failures.push({
        key: card.key,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  });

  const generatedAt = new Date().toISOString();
  const artDatabase: ArtDatabase = {
    meta: {
      version: 1,
      generatedAt,
      source: 'TCGplayer product images (via the imageUrl in src/data/cards.json)',
      cardCount: Object.keys(signatures).length,
      graySize: ART_GRAY_SIZE,
      colorGrid: ART_COLOR_GRID,
      missing: failures.map((failure) => failure.key).sort(),
      thumbs: NO_THUMBS
        ? null
        : {
            width: THUMB_WIDTH,
            height: THUMB_HEIGHT,
            quality: THUMB_QUALITY,
            region: ART_IN_CARD,
            format: 'jpeg-gray',
          },
    },
    signatures: Object.fromEntries(
      Object.entries(signatures).sort(([a], [b]) => a.localeCompare(b)),
    ),
    thumbs: Object.fromEntries(Object.entries(thumbs).sort(([a], [b]) => a.localeCompare(b))),
  };

  await writeFile(OUT_SIGNATURES, `${JSON.stringify(artDatabase, null, 0)}\n`);
  const artBytes = Buffer.byteLength(JSON.stringify(artDatabase));
  console.log(
    `wrote ${OUT_SIGNATURES} (${(artBytes / 1024 / 1024).toFixed(2)} MB, ` +
      `${Object.keys(signatures).length} signatures` +
      `${NO_THUMBS ? '' : `, ${Object.keys(thumbs).length} thumbnails at ${THUMB_WIDTH}x${THUMB_HEIGHT}`})`,
  );

  if (WRITE_QUERIES) {
    await writeQueryFixtures(targets);
  }

  if (failures.length > 0) {
    console.log(
      `\n${failures.length} card(s) have no reference image (recorded in art.json as known gaps):`,
    );
    for (const failure of failures.slice(0, 5)) {
      console.log(`  ${failure.key}: ${failure.reason}`);
    }
    if (failures.length > 5) console.log(`  ...and ${failures.length - 5} more`);
  }
}

/**
 * Writes a small set of *simulated photographs* to test the matcher against.
 *
 * The point of the fixture is that the pure matcher can then be measured on a
 * laptop: the same artwork run through a model of what a phone does to it, with
 * the card it came from recorded. The test can therefore report an accuracy
 * number for the descriptor rather than asserting that it seems fine.
 *
 * The honest limitation: the degradations are modelled here rather than captured
 * from a real camera, so this measures robustness to *those* effects and cannot
 * prove anything about ones that were not modelled. A reading of 100% means the
 * descriptor survives the list in {@link Perturbation}, nothing more.
 *
 * The cards are sampled evenly across the database rather than taken from the
 * front of it, so the accuracy figure is not a statement about one set: sets differ
 * in art style, and a sample drawn from a single one would flatter the result.
 */
async function writeQueryFixtures(cards: readonly CardRecord[]): Promise<void> {
  const random = mulberry32(0x5eed_1234);
  const queries: Array<{
    cardKey: string;
    signature: ArtSignatureJson;
    conditions: Perturbation;
  }> = [];

  const stride = Math.max(1, Math.floor(cards.length / QUERY_COUNT));
  const sample = cards.filter((_, index) => index % stride === 0).slice(0, QUERY_COUNT);

  for (const card of sample) {
    try {
      const bytes = await fetchImage(card);
      const decoded = jpeg.decode(bytes, { useTArray: true });
      const image: RgbImage = {
        data: new Uint8Array(decoded.data),
        width: decoded.width,
        height: decoded.height,
      };
      const conditions = randomPerturbation(random);
      const photographed = perturb(crop(image, ART_IN_CARD), conditions, random);
      queries.push({
        cardKey: card.key,
        signature: encodeSignature(describeImage(photographed)),
        conditions,
      });
    } catch (error) {
      console.warn(`  skipping ${card.key}: ${error instanceof Error ? error.message : error}`);
    }
  }

  await mkdir(dirname(OUT_QUERIES), { recursive: true });
  await writeFile(
    OUT_QUERIES,
    `${JSON.stringify(
      {
        meta: {
          version: 1,
          generatedAt: new Date().toISOString(),
          note:
            'Simulated photographs of real cards, generated by scripts/build-art-db.ts --queries. ' +
            'Used by tests/artMatch.test.ts to measure how well the artwork descriptor identifies a ' +
            'card under realistic capture conditions.',
        },
        queries,
      },
      null,
      2,
    )}\n`,
  );
  console.log(`wrote ${OUT_QUERIES} (${queries.length} simulated scans)`);
}

await main();
