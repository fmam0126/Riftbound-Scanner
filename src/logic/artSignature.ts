/**
 * Reducing a card's artwork to a small fixed set of numbers that can be compared.
 *
 * Why artwork at all
 * ------------------
 * The collector number is six characters printed small in one corner, and OCR of
 * it is the app's weakest link: a glare across the label or a single misread
 * glyph is the difference between a scan and a failure. The artwork, by contrast,
 * is a large, distinctive, high-contrast picture that is different for almost
 * every card. Recognising a card by its art is therefore a *second, independent*
 * opinion — and when the two agree, the chance that both are wrong is far smaller
 * than either alone (see `confidence.ts`).
 *
 * The three components
 * --------------------
 * The rectified card from `cardDetect.ts` is already upright, cropped to the
 * card's edge and in the card's true proportions, so the same fractional
 * rectangle covers the same printed pixels on every card. That is what makes a
 * cheap global descriptor viable here, and it is why this is not a general
 * image-retrieval problem:
 *
 *   - **pHash** — the low-frequency 8x8 block of a DCT over the 32x32 grayscale
 *     artwork, each coefficient compared against the median. Captures overall
 *     tonal structure (where is it light, where is it dark) and, because it
 *     discards high frequencies, shrugs off JPEG ringing, sensor noise and a
 *     slightly different focus.
 *   - **dHash** — the sign of the horizontal gradient between adjacent pixels of
 *     a 9x8 reduction. It is a pure *difference* measure, so a global brightness
 *     or gamma shift cancels out entirely; it is the component that survives a
 *     dim room and a bright one unchanged.
 *   - **Colour grid** — the mean colour of each cell of a 4x4 grid, normalised
 *     per channel by the card's own average. Two cards can share a composition
 *     (a dark figure against a bright sky) and differ only in palette, which the
 *     two grayscale components cannot see and this one can. Normalising per
 *     channel is what keeps a camera's white balance from masquerading as a
 *     different card.
 *
 * All three are compared with a fixed cost — a popcount over eight bytes and a
 * mean absolute difference over 48 bytes — so scoring the whole database is a
 * fraction of a millisecond and needs no index (see `artMatch.ts`).
 *
 * Everything here is pure: it takes plain byte arrays and returns plain byte
 * arrays, so the entire matcher is unit tested against the real card database on
 * a laptop, with no camera and no native module.
 */

/** Side of the square grayscale reduction the hashes are computed from. */
export const ART_GRAY_SIZE = 32;

/** Side of the square colour grid, so 4 means a 4x4 grid of 48 values. */
export const ART_COLOR_GRID = 4;

/** Number of bits in each of the two hashes. */
const HASH_BITS = 64;

/**
 * A card's artwork, reduced to comparable numbers.
 *
 * Held as bytes rather than as the hex strings it is stored as, because this
 * form is compared against the whole database on every scan and a popcount over
 * eight bytes is not something a string comparison can be talked into.
 */
export interface ArtSignature {
  /** 8 bytes: 64 bits of DCT-median hash. */
  pHash: Uint8Array;
  /** 8 bytes: 64 bits of horizontal-gradient hash. */
  dHash: Uint8Array;
  /** 48 bytes: a 4x4 grid of RGB cells, each channel normalised to ~128. */
  color: Uint8Array;
}

/**
 * The stored form, which has to be small: there are ~1,400 of these in the
 * bundle. Hex rather than base64 because the decoder is three lines and the
 * difference is ~50 KB across the database.
 */
export interface ArtSignatureJson {
  /** pHash, 16 hex characters. */
  p: string;
  /** dHash, 16 hex characters. */
  d: string;
  /** Colour grid, 96 hex characters. */
  c: string;
}

/** Raw pixels the descriptor is computed from, in the layout OpenCV hands over. */
export interface ArtPixels {
  /** `ART_GRAY_SIZE` squared bytes of luminance, row-major. */
  gray: Uint8Array;
  /** `ART_COLOR_GRID` squared RGB triples, row-major. */
  color: Uint8Array;
}

const HEX = '0123456789abcdef';

/** Encodes bytes as lowercase hex. */
export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) {
    out += HEX[(byte >> 4) & 0xf];
    out += HEX[byte & 0xf];
  }
  return out;
}

/** Decodes lowercase or uppercase hex; throws on anything else. */
export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) {
    throw new Error(`hex string has an odd length: ${hex.length}`);
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    const value = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(value)) {
      throw new Error(`not hex: ${JSON.stringify(hex.slice(i * 2, i * 2 + 2))}`);
    }
    out[i] = value;
  }
  return out;
}

/** Shrinks a signature to its stored form. */
export function encodeSignature(signature: ArtSignature): ArtSignatureJson {
  return {
    p: bytesToHex(signature.pHash),
    d: bytesToHex(signature.dHash),
    c: bytesToHex(signature.color),
  };
}

/** Restores a signature from the stored form. */
export function decodeSignature(json: ArtSignatureJson): ArtSignature {
  const pHash = hexToBytes(json.p);
  const dHash = hexToBytes(json.d);
  const color = hexToBytes(json.c);
  if (pHash.length !== HASH_BITS / 8) {
    throw new Error(`pHash is ${pHash.length} bytes, expected ${HASH_BITS / 8}`);
  }
  if (dHash.length !== HASH_BITS / 8) {
    throw new Error(`dHash is ${dHash.length} bytes, expected ${HASH_BITS / 8}`);
  }
  if (color.length !== ART_COLOR_GRID * ART_COLOR_GRID * 3) {
    throw new Error(`colour grid is ${color.length} bytes, expected ${ART_COLOR_GRID * ART_COLOR_GRID * 3}`);
  }
  return { pHash, dHash, color };
}

/* ------------------------------------------------------------------ *
 * Describing one image
 * ------------------------------------------------------------------ */

/**
 * Cosine basis for the DCT, `COSINE[u][x] = cos((2x + 1) u pi / 2N)`.
 *
 * Built once at module load for the 8 frequencies that are actually used out of
 * each 32-pixel axis, which is all the 8x8 low-frequency block needs.
 */
const COSINE: Float64Array = (() => {
  const out = new Float64Array(8 * ART_GRAY_SIZE);
  for (let u = 0; u < 8; u += 1) {
    for (let x = 0; x < ART_GRAY_SIZE; x += 1) {
      out[u * ART_GRAY_SIZE + x] = Math.cos(((2 * x + 1) * u * Math.PI) / (2 * ART_GRAY_SIZE));
    }
  }
  return out;
})();

/**
 * The 8x8 low-frequency DCT block of a 32x32 grayscale image.
 *
 * Separable, so it is an 8x32 pass followed by an 8x8 pass rather than 64 full
 * 32x32 sums: about ten thousand multiply-adds, which is why this is affordable
 * on a phone that is also running OCR.
 */
function dctBlock32(gray: Uint8Array): Float64Array {
  const rows = new Float64Array(8 * ART_GRAY_SIZE);
  for (let v = 0; v < 8; v += 1) {
    const cosV = v;
    for (let y = 0; y < ART_GRAY_SIZE; y += 1) {
      const weight = COSINE[cosV * ART_GRAY_SIZE + y] as number;
      if (weight === 0) continue;
      const rowOffset = y * ART_GRAY_SIZE;
      for (let x = 0; x < ART_GRAY_SIZE; x += 1) {
        const index = v * ART_GRAY_SIZE + x;
        rows[index] = (rows[index] as number) + (gray[rowOffset + x] as number) * weight;
      }
    }
  }

  const block = new Float64Array(64);
  for (let u = 0; u < 8; u += 1) {
    for (let v = 0; v < 8; v += 1) {
      let sum = 0;
      for (let x = 0; x < ART_GRAY_SIZE; x += 1) {
        sum += (rows[v * ART_GRAY_SIZE + x] as number) * (COSINE[u * ART_GRAY_SIZE + x] as number);
      }
      block[u * 8 + v] = sum;
    }
  }
  return block;
}

/** The median of a set of numbers, used as the pHash threshold. */
function median(values: Float64Array): number {
  const sorted = Array.from(values).sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? (sorted[middle] as number)
    : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
}

/**
 * 64-bit DCT-median hash.
 *
 * The DC coefficient is included, as it is in the standard pHash: it is the sum
 * of the whole image and therefore above the median on any real picture, so its
 * bit is inert and the hash carries 63 bits of information. Keeping it makes the
 * hash a clean 64 bits, which is what lets the comparison be a byte-wise XOR.
 */
function perceptualHash(gray: Uint8Array): Uint8Array {
  const block = dctBlock32(gray);
  const threshold = median(block);

  const bits = new Uint8Array(8);
  for (let i = 0; i < 64; i += 1) {
    if ((block[i] as number) > threshold) {
      bits[i >> 3] = (bits[i >> 3] as number) | (0x80 >> (i & 7));
    }
  }
  return bits;
}

/** Bilinear sample of a square grayscale image at fractional pixel coordinates. */
function sampleGray(gray: Uint8Array, size: number, x: number, y: number): number {
  const cx = Math.max(0, Math.min(size - 1, x));
  const cy = Math.max(0, Math.min(size - 1, y));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(size - 1, x0 + 1);
  const y1 = Math.min(size - 1, y0 + 1);
  const fx = cx - x0;
  const fy = cy - y0;

  const topLeft = gray[y0 * size + x0] as number;
  const topRight = gray[y0 * size + x1] as number;
  const bottomLeft = gray[y1 * size + x0] as number;
  const bottomRight = gray[y1 * size + x1] as number;

  return (
    topLeft * (1 - fx) * (1 - fy) +
    topRight * fx * (1 - fy) +
    bottomLeft * (1 - fx) * fy +
    bottomRight * fx * fy
  );
}

/**
 * 64-bit difference hash: the sign of the brightness step between each pair of
 * horizontally adjacent pixels of a 9x8 reduction.
 *
 * Sign-only, so any uniform change to brightness or contrast cancels; it is the
 * component that does not care whether the card was photographed in a dim room or
 * in daylight.
 */
function differenceHash(gray: Uint8Array): Uint8Array {
  const columns = 9;
  const rows = 8;
  const reduced = new Float64Array(columns * rows);

  for (let y = 0; y < rows; y += 1) {
    const sy = ((y + 0.5) * ART_GRAY_SIZE) / rows - 0.5;
    for (let x = 0; x < columns; x += 1) {
      const sx = ((x + 0.5) * ART_GRAY_SIZE) / columns - 0.5;
      reduced[y * columns + x] = sampleGray(gray, ART_GRAY_SIZE, sx, sy);
    }
  }

  const bits = new Uint8Array(8);
  let bit = 0;
  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < columns - 1; x += 1) {
      const left = reduced[y * columns + x] as number;
      const right = reduced[y * columns + x + 1] as number;
      if (right > left) {
        bits[bit >> 3] = (bits[bit >> 3] as number) | (0x80 >> (bit & 7));
      }
      bit += 1;
    }
  }
  return bits;
}

/**
 * The 4x4 colour grid, normalised per channel by that channel's own average.
 *
 * Dividing by the average is what makes the grid a description of *palette*
 * rather than of exposure: a phone that leans warm shifts all three channels'
 * averages, and after division the cell values are back where they started. A
 * cell at 128 is the card's own average for its channel, so the stored value is
 * a relative intensity and the comparison below is in the same units on both
 * sides.
 */
function colorGrid(color: Uint8Array): Uint8Array {
  const cells = ART_COLOR_GRID * ART_COLOR_GRID;
  const sums = new Float64Array(3);
  for (let i = 0; i < cells; i += 1) {
    sums[0] = (sums[0] as number) + (color[i * 3] as number);
    sums[1] = (sums[1] as number) + (color[i * 3 + 1] as number);
    sums[2] = (sums[2] as number) + (color[i * 3 + 2] as number);
  }

  const out = new Uint8Array(cells * 3);
  for (let channel = 0; channel < 3; channel += 1) {
    const mean = (sums[channel] as number) / cells;
    // A channel that is uniformly black carries no palette information; 1 keeps
    // the division finite and leaves the cells at 0, which compares equal to any
    // other black artwork, as it should.
    const divisor = mean > 1 ? mean : 1;
    for (let i = 0; i < cells; i += 1) {
      const value = (color[i * 3 + channel] as number) / divisor * 128;
      out[i * 3 + channel] = Math.max(0, Math.min(255, Math.round(value)));
    }
  }
  return out;
}

/**
 * Turns the artwork's raw pixels into its signature.
 *
 * This is the single definition of what a card's artwork *is*, shared by the
 * build script that indexes the database and the scanner that reads a card, so
 * the two can never drift apart and start comparing different things.
 */
export function describeArt(pixels: ArtPixels): ArtSignature {
  if (pixels.gray.length !== ART_GRAY_SIZE * ART_GRAY_SIZE) {
    throw new Error(
      `expected ${ART_GRAY_SIZE * ART_GRAY_SIZE} grayscale bytes, got ${pixels.gray.length}`,
    );
  }
  if (pixels.color.length !== ART_COLOR_GRID * ART_COLOR_GRID * 3) {
    throw new Error(
      `expected ${ART_COLOR_GRID * ART_COLOR_GRID * 3} colour bytes, got ${pixels.color.length}`,
    );
  }
  return {
    pHash: perceptualHash(pixels.gray),
    dHash: differenceHash(pixels.gray),
    color: colorGrid(pixels.color),
  };
}

/* ------------------------------------------------------------------ *
 * Comparing two signatures
 * ------------------------------------------------------------------ */

/** Bytes in a hash, i.e. how many bits a comparison has to count. */
const HASH_BYTES = HASH_BITS / 8;

/** Powers of ten, so the popcount table is built without `toString(2)`. */
const POPCOUNT = (() => {
  const table = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) {
    let bits = 0;
    let value = i;
    while (value > 0) {
      bits += value & 1;
      value >>= 1;
    }
    table[i] = bits;
  }
  return table;
})();

/** How many bits differ between two equal-length byte strings. */
function hamming(a: Uint8Array, b: Uint8Array): number {
  let count = 0;
  for (let i = 0; i < HASH_BYTES; i += 1) {
    count += POPCOUNT[((a[i] as number) ^ (b[i] as number)) & 0xff] as number;
  }
  return count;
}

/**
 * Per-component weights.
 *
 * The two structure hashes carry most of the decision because they are the parts
 * that survive a change of lighting, and the gradient hash is trusted slightly
 * more of the two: a difference hash sees edges, which is what a person
 * recognises in a picture, while a DCT hash sees broad tone that a strong glare
 * can move. Colour breaks the ties the other two leave (same composition,
 * different palette) without being allowed to decide on its own, because it is
 * the component a camera's auto white balance disturbs most.
 */
const WEIGHT_PHASH = 0.35;
const WEIGHT_DHASH = 0.4;
const WEIGHT_COLOR = 0.25;

/** Mean absolute colour error, in the 0-255 normalised units, at zero similarity. */
const COLOR_ERROR_SCALE = 48;

/** How two signatures compare, with the working shown for diagnostics. */
export interface ArtSimilarity {
  /** 0-1, where 1 is byte-identical. */
  score: number;
  /** Differing bits of the DCT hash, 0-64. */
  pHamming: number;
  /** Differing bits of the gradient hash, 0-64. */
  dHamming: number;
  /** Mean absolute colour error per channel, in normalised units. */
  colorError: number;
}

/**
 * Scores how alike two artworks are, as a single 0-1 number.
 *
 * A perfect score means every hash bit agrees and the palettes match, which only
 * a re-encode of the very same pixels achieves, so the caller can treat 1 as
 * "the same artwork" rather than as "close".
 */
export function artSimilarity(a: ArtSignature, b: ArtSignature): ArtSimilarity {
  const pHamming = hamming(a.pHash, b.pHash);
  const dHamming = hamming(a.dHash, b.dHash);

  let error = 0;
  for (let i = 0; i < a.color.length; i += 1) {
    error += Math.abs((a.color[i] as number) - (b.color[i] as number));
  }
  const colorError = error / a.color.length;

  const pScore = 1 - pHamming / HASH_BITS;
  const dScore = 1 - dHamming / HASH_BITS;
  const cScore = Math.max(0, 1 - colorError / COLOR_ERROR_SCALE);

  const score = pScore * WEIGHT_PHASH + dScore * WEIGHT_DHASH + cScore * WEIGHT_COLOR;
  return { score, pHamming, dHamming, colorError };
}
