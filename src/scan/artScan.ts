/**
 * Recognising a card by its artwork, on the device.
 *
 * The two stages, and why there are two
 * -------------------------------------
 * `logic/artMatch.ts` scores every card in the database from a 145-character
 * signature and is entirely pure — it is what turns pixels into an answer, and it
 * is unit tested against the real database on a laptop. This module is the other
 * half: it gets the pixels, and it adds the one thing a global signature cannot
 * do.
 *
 *   1. **The signature** describes the whole artwork — overall tone, the direction
 *      of its edges, its palette. It is fast and it is decisive *almost* always,
 *      but it summarises, and two printings that share a picture can summarise the
 *      same way.
 *   2. **Keypoints** (ORB, matched with a brute-force Hamming matcher) compare
 *      *where* things are: a few dozen small patches that have to line up
 *      individually between the scanned card and the reference. A shared subject
 *      is not enough for these to agree, so this is the stage that separates two
 *      cards sharing one artwork — and it runs only on the handful of cards the
 *      signature stage shortlisted, because it costs a descriptor per card and a
 *      full sweep of the database would not be affordable on a phone.
 *
 * Both stages run in native code, on images the front of the pipeline already
 * produced: the art region is taken from the rectified card in `cardDetect.ts`, so
 * nothing is re-detected and nothing is upscaled.
 *
 * The cost, measured in the terms the app cares about: one area-averaged shrink of
 * the rectified card per sampling size (a few milliseconds each), one ORB pass over
 * an 80x62 patch, and one descriptor comparison per shortlisted card. The whole
 * module is a small fraction of the OCR pass it runs alongside.
 *
 * Nothing here throws. A build without OpenCV, a card whose reference image is
 * missing upstream, and a frame whose art region cannot be sampled all come back
 * as a status with a reason, and the caller fuses whatever it did get.
 */

import { File } from 'expo-file-system';

import type { MatchResult } from '../types.ts';
import {
  ART_COLOR_GRID,
  ART_GRAY_SIZE,
  describeArt,
  type ArtPixels,
  type ArtSignature,
} from '../logic/artSignature.ts';
import {
  NO_ART_VERIFICATION,
  matchArt,
  type ArtIndex,
  type ArtVerification,
} from '../logic/artMatch.ts';
import { getArtThumbnail, getThumbGeometry } from '../data/art.ts';
import { ART_IN_RECTIFIED, type CropRegion } from './geometry.ts';
import { loadOpenCv, type OpenCvModule } from './opencv.ts';

/** A decoded image, as the library's opaque `Mat` handle. */
type MatHandle = ReturnType<OpenCvModule['OpenCV']['Mat']['createFromBase64']>;

/**
 * The size every artwork is reduced to before keypoints are taken from it.
 *
 * Fixed, and the same as the bundled reference thumbnails, for a reason that does
 * not apply to the signature: ORB descriptors are only comparable if they were
 * computed at the same scale. Reducing both the scan and the reference to this one
 * box puts the same printed feature on the same pixel in each.
 *
 * 80x62 is small, and deliberately so — the descriptors are compared against a
 * shortlist that a 64-bit hash has already narrowed to a few cards, not searched
 * across the database, so the job is confirmation rather than retrieval. Making it
 * larger would multiply the size of the shipped pack for a decision that is
 * already being made with far more evidence than one descriptor match.
 */
const MATCH_WIDTH = 80;
const MATCH_HEIGHT = 62;

/**
 * ORB parameters, chosen for a small patch.
 *
 * The defaults are wrong here and quietly so: they assume an image of a few
 * hundred pixels, and `patchSize` 31 with `edgeThreshold` 31 on an 80x62 patch
 * leaves almost no area to detect in, so ORB returns a handful of keypoints and
 * the pass looks as though it simply does not work. The values below keep the
 * descriptor patches small (13 px) and the border exclusion just wide enough to
 * contain them (16 px), and lower `fastThreshold` so that the softer corners at
 * this size are still found. `nlevels` is reduced for the same reason: a 6-level
 * pyramid on a 62-pixel image descends into noise.
 */
const ORB_FEATURES = 250;
const ORB_SCALE_FACTOR = 1.2;
const ORB_LEVELS = 4;
const ORB_EDGE_THRESHOLD = 16;
const ORB_PATCH_SIZE = 13;
const ORB_FAST_THRESHOLD = 8;

/**
 * Lowe's ratio: an ORB match counts only if it is clearly better than the next
 * best, i.e. if the patch it matched is distinctly more similar than everything
 * else. Without it, a descriptor with no true correspondence still matches
 * *something*, and the count of matches stops meaning "these are the same
 * artwork".
 */
const LOWE_RATIO = 0.75;

/** Fewer good matches than this is not evidence, however good the ratio was. */
const MIN_GOOD_MATCHES = 8;

/**
 * How many of the shortlist get a keypoint pass.
 *
 * The signature stage returns at most six, and the answer is nearly always first
 * or second in that list, so verifying the top four keeps the cost bounded without
 * ever leaving out the card that verification would have rescued.
 */
const MAX_VERIFIED = 4;

/** A keypoint pass has to beat the leader by this much to overrule it. */
const CONTRADICTION_MARGIN = 1.5;

export type ArtScanStatus =
  /** The artwork identified a card. */
  | 'matched'
  /** OpenCV ran but nothing in the database looks like this artwork. */
  | 'no-match'
  /** The native module, or the artwork index, is not in this build. */
  | 'unavailable'
  /** Something went wrong; the reason is in `detail`. */
  | 'failed';

export interface ArtOutcome {
  status: ArtScanStatus;
  /** One line for the on-screen diagnostics, so a bad scan can be explained. */
  detail: string;
  /** The match, or null when there is nothing to fuse. */
  match: MatchResult | null;
  /** The artwork descriptor, kept so a caller can log or cache it. */
  signature: ArtSignature | null;
  /** What the keypoint pass made of the shortlist. */
  verification: ArtVerification;
  /** Card keys the signature stage shortlisted, best first. */
  shortlist: string[];
  durationMs: number;
}

/** An unavailable outcome, with a reason the diagnostics line can show. */
function unavailable(detail: string, started: number): ArtOutcome {
  return {
    status: 'unavailable',
    detail,
    match: null,
    signature: null,
    verification: { ...NO_ART_VERIFICATION, detail },
    shortlist: [],
    durationMs: Date.now() - started,
  };
}

/**
 * Reduces the artwork region to the three small images the matcher needs.
 *
 * Sampling is done in two steps, and the first is the one that matters. The
 * artwork is *area-averaged* — `INTER_AREA` over the whole card, which is the same
 * box filter `scripts/build-art-db.ts` applies to the reference image — down to a
 * size where the region is slightly larger than the target. The second step then
 * only realigns that to the exact target box, moving by well under a pixel.
 *
 * Doing it the other way round (a single rescale straight to the target) would be
 * wrong rather than merely slower: a projective warp samples the source at points,
 * so shrinking the artwork in one step would point-sample it and alias the card's
 * detail into the descriptor. The signature would then describe a slightly
 * different picture than the reference one it is compared against, and the
 * difference would land in exactly the hash bits that are supposed to discriminate.
 *
 * The pre-shrink is scaled so the region is at least the target in *both* axes, so
 * the second step never invents detail by upsampling.
 */
function sampleArt(
  bindings: OpenCvModule,
  card: MatHandle,
  region: CropRegion,
  width: number,
  height: number,
  keep: <T extends { release: () => void }>(value: T) => T,
): MatHandle {
  const { OpenCV, BorderTypes, DataTypes, DecompTypes, InterpolationFlags } = bindings;

  // The scale at which this region would be exactly the target size, taken on
  // whichever axis demands the larger image, with a little margin so the region is
  // never smaller than the target after rounding.
  const scaleX = width / (region.width * card.cols);
  const scaleY = height / (region.height * card.rows);
  const scale = Math.max(scaleX, scaleY) * 1.2;

  const smallWidth = Math.max(1, Math.round(card.cols * scale));
  const smallHeight = Math.max(1, Math.round(card.rows * scale));

  const small = keep(OpenCV.Mat.create(0, 0, DataTypes.CV_8UC3));
  OpenCV.resize(
    card,
    small,
    OpenCV.Size.create(smallWidth, smallHeight),
    0,
    0,
    InterpolationFlags.INTER_AREA,
  );

  const from = keep(OpenCV.Point2fVector.create());
  const to = keep(OpenCV.Point2fVector.create());

  const left = region.x * smallWidth;
  const top = region.y * smallHeight;
  const right = (region.x + region.width) * smallWidth;
  const bottom = (region.y + region.height) * smallHeight;
  for (const corner of [
    { x: left, y: top },
    { x: right, y: top },
    { x: right, y: bottom },
    { x: left, y: bottom },
  ]) {
    from.push(OpenCV.Point2f.create(corner.x, corner.y));
  }
  for (const corner of [
    { x: 0, y: 0 },
    { x: width, y: 0 },
    { x: width, y: height },
    { x: 0, y: height },
  ]) {
    to.push(OpenCV.Point2f.create(corner.x, corner.y));
  }

  const transform = keep(OpenCV.getPerspectiveTransform(from, to, DecompTypes.DECOMP_LU));
  const out = keep(OpenCV.Mat.create(0, 0, DataTypes.CV_8UC3));
  OpenCV.warpPerspective(
    small,
    out,
    transform,
    OpenCV.Size.create(width, height),
    InterpolationFlags.INTER_LINEAR,
    // The region is inside the card, so nothing here should need a border; the
    // replicate rule is there so a rounding error can never introduce a black band
    // that the descriptor would then faithfully describe.
    BorderTypes.BORDER_REPLICATE,
    OpenCV.Scalar.create(0),
  );
  return out;
}

/** Reads the artwork's pixels out of a rectified card image. */
function readArtPixels(
  bindings: OpenCvModule,
  card: MatHandle,
  keep: <T extends { release: () => void }>(value: T) => T,
): { pixels: ArtPixels; matchImage: MatHandle } {
  const { OpenCV, ColorConversionCodes, DataTypes } = bindings;

  // The 32x32 luma reduction and the 4x4 colour grid, exactly as the build script
  // computes them from the reference image.
  const small = sampleArt(bindings, card, ART_IN_RECTIFIED, ART_GRAY_SIZE, ART_GRAY_SIZE, keep);
  const gray = keep(OpenCV.Mat.create(0, 0, DataTypes.CV_8UC1));
  OpenCV.cvtColor(small, gray, ColorConversionCodes.COLOR_BGR2GRAY);
  const grayBytes = gray.toBuffer('uint8').buffer;

  const grid = sampleArt(bindings, card, ART_IN_RECTIFIED, ART_COLOR_GRID, ART_COLOR_GRID, keep);
  const gridBytes = grid.toBuffer('uint8').buffer;

  const color = new Uint8Array(ART_COLOR_GRID * ART_COLOR_GRID * 3);
  const channels = gridBytes.length / (ART_COLOR_GRID * ART_COLOR_GRID);
  for (let i = 0; i < color.length; i += 1) {
    const pixel = Math.floor(i / 3);
    const channel = i % 3;
    // OpenCV hands back BGR; the signature is defined in RGB, and both sides of the
    // comparison have to agree on which end is red.
    const source = channel === 0 ? 2 : channel === 2 ? 0 : 1;
    color[i] = gridBytes[pixel * channels + source] as number;
  }

  // The keypoint image: the same region, at the size the reference thumbnails use.
  const wide = sampleArt(bindings, card, ART_IN_RECTIFIED, MATCH_WIDTH, MATCH_HEIGHT, keep);
  const matchImage = keep(OpenCV.Mat.create(0, 0, DataTypes.CV_8UC1));
  OpenCV.cvtColor(wide, matchImage, ColorConversionCodes.COLOR_BGR2GRAY);

  return {
    pixels: { gray: Uint8Array.from(grayBytes), color },
    matchImage,
  };
}

/** Keypoints and descriptors for one image, released by the caller's list. */
function describeKeypoints(
  bindings: OpenCvModule,
  image: MatHandle,
  keep: <T extends { release: () => void }>(value: T) => T,
): { descriptors: MatHandle; count: number } {
  const { OpenCV, ORBScoreType } = bindings;

  const orb = keep(
    OpenCV.ORB_create(
      ORB_FEATURES,
      ORB_SCALE_FACTOR,
      ORB_LEVELS,
      ORB_EDGE_THRESHOLD,
      0,
      2,
      ORBScoreType.HARRIS_SCORE,
      ORB_PATCH_SIZE,
      ORB_FAST_THRESHOLD,
    ),
  );
  const detected = OpenCV.detectAndCompute(orb, image);
  keep(detected.keypoints);
  keep(detected.descriptors);

  return { descriptors: detected.descriptors, count: detected.keypoints.length };
}

/**
 * Counts how many descriptors of the scan have a distinctly better counterpart in
 * the reference than anything else.
 *
 * This is the whole of the keypoint comparison: brute force over a few dozen
 * descriptors, then Lowe's ratio. Deliberately not `matchBF` with cross-check,
 * because the ratio test is what makes the count mean "these are the same picture"
 * rather than "these are the closest available".
 */
function countGoodMatches(
  bindings: OpenCvModule,
  query: MatHandle,
  reference: MatHandle,
  keep: <T extends { release: () => void }>(value: T) => T,
): number {
  const { OpenCV, NormTypes } = bindings;

  const matcher = keep(OpenCV.BFMatcher_create(NormTypes.NORM_HAMMING, false));
  const pairs = keep(OpenCV.knnMatchBF(matcher, query, reference, 2));

  let good = 0;
  for (let i = 0; i < pairs.length; i += 1) {
    const best = pairs.get(i);
    const first = best[0];
    const second = best[1];
    if (first === undefined) continue;
    // A descriptor with only one neighbour in the reference has no runner-up to be
    // better than, so it counts: on a 62-pixel-tall patch that is a strong sign
    // rather than a weak one.
    if (second === undefined || first.distance < LOWE_RATIO * second.distance) good += 1;
  }
  return good;
}

/**
 * Checks the shortlisted cards by their local detail.
 *
 * Never throws: a reference thumbnail that cannot be decoded, or a shortlist that
 * yields no keypoints at all, leaves the result unverified — which the matcher
 * treats as "one witness" rather than as a contradiction.
 */
function verifyShortlist(
  bindings: OpenCvModule,
  queryImage: MatHandle,
  shortlist: readonly string[],
  leaderKey: string,
  keep: <T extends { release: () => void }>(value: T) => T,
): ArtVerification {
  const geometry = getThumbGeometry();
  if (geometry === null) {
    return { ...NO_ART_VERIFICATION, detail: 'no reference images in this build' };
  }

  const query = describeKeypoints(bindings, queryImage, keep);
  if (query.count === 0) {
    return {
      available: false,
      confirmedKey: null,
      confirmedStrength: 0,
      contradicted: false,
      detail: 'no keypoints in the scanned artwork',
    };
  }

  const scores = new Map<string, number>();
  let bestKey: string | null = null;
  let bestCount = 0;

  for (const key of shortlist.slice(0, MAX_VERIFIED)) {
    const base64 = getArtThumbnail(key);
    if (base64 === null) continue;

    let reference: MatHandle;
    try {
      reference = keep(bindings.OpenCV.Mat.createFromBase64(base64));
    } catch {
      continue;
    }

    const gray = keep(bindings.OpenCV.Mat.create(0, 0, bindings.DataTypes.CV_8UC1));
    bindings.OpenCV.cvtColor(reference, gray, bindings.ColorConversionCodes.COLOR_BGR2GRAY);

    const described = describeKeypoints(bindings, gray, keep);
    if (described.count === 0) continue;

    const good = countGoodMatches(bindings, query.descriptors, described.descriptors, keep);
    scores.set(key, good);
    if (good > bestCount) {
      bestCount = good;
      bestKey = key;
    }
  }

  if (bestKey === null || bestCount < MIN_GOOD_MATCHES) {
    return {
      available: false,
      confirmedKey: null,
      confirmedStrength: 0,
      contradicted: false,
      detail: `at most ${bestCount} matching detail${bestCount === 1 ? '' : 's'} (too few to confirm)`,
    };
  }

  const leaderCount = scores.get(leaderKey) ?? 0;
  const contradicted = bestKey !== leaderKey && bestCount >= leaderCount * CONTRADICTION_MARGIN;

  return {
    available: true,
    confirmedKey: contradicted ? null : bestKey,
    // Normalised against the number of keypoints available to match, so the number
    // means "how much of this picture was corroborated" rather than "how big is
    // the image".
    confirmedStrength: Math.min(1, bestCount / Math.max(MIN_GOOD_MATCHES * 4, query.count / 2)),
    contradicted,
    detail: contradicted
      ? `${bestCount} detail matches point at another card`
      : `${bestCount} detail match${bestCount === 1 ? '' : 'es'}`,
  };
}

/**
 * Recognises the card in a rectified card image.
 *
 * Takes the image `cardDetect.ts` produced rather than the camera frame, which is
 * the whole reason this is affordable: the card is already upright, cropped to its
 * own edge and in its true proportions, so the artwork region is a fixed fraction
 * of it and there is nothing left to search for.
 */
export async function scanArtwork(
  index: ArtIndex,
  card: { uri: string; width: number; height: number },
): Promise<ArtOutcome> {
  const started = Date.now();

  if (index.entries.length === 0) {
    return unavailable('no artwork index in this build', started);
  }

  const bindings = loadOpenCv();
  if (bindings === null) {
    return unavailable('OpenCV is not in this build', started);
  }

  const mats: Array<{ release: () => void }> = [];
  const keep = <T extends { release: () => void }>(value: T): T => {
    mats.push(value);
    return value;
  };

  try {
    const base64 = await new File(card.uri).base64();
    const source = keep(bindings.OpenCV.Mat.createFromBase64(base64));
    const { pixels, matchImage } = readArtPixels(bindings, source, keep);
    const signature = describeArt(pixels);

    // The shortlist has to come first: verification is expensive per card, and it
    // is only ever asked about the cards the signature stage considered.
    const preliminary = matchArt(index, signature);
    const shortlist = preliminary.candidates.map((candidate) => candidate.card.key);

    // Guarded separately, and deliberately. The signature stage has already
    // produced an answer at this point, and the keypoint pass is the newer, more
    // platform-dependent half of the binding — a build where ORB is not actually
    // implemented must lose its second opinion, not the match it already had.
    let verification: ArtVerification = { ...NO_ART_VERIFICATION, detail: 'nothing to check' };
    if (shortlist.length > 0) {
      try {
        verification = verifyShortlist(
          bindings,
          matchImage,
          shortlist,
          shortlist[0] as string,
          keep,
        );
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        console.warn('Artwork keypoint verification failed:', error);
        verification = { ...NO_ART_VERIFICATION, detail: `detail check failed: ${reason}` };
      }
    }

    const match = matchArt(index, signature, verification);

    return {
      status: match.best === null ? 'no-match' : 'matched',
      detail:
        `${Math.round((match.best?.confidence ?? 0) * 100)}% · ` +
        `${preliminary.best?.card.key ?? 'nothing'} · ${verification.detail}`,
      match,
      signature,
      verification,
      shortlist,
      durationMs: Date.now() - started,
    };
  } catch (error) {
    return {
      ...unavailable(error instanceof Error ? error.message : String(error), started),
      status: 'failed',
    };
  } finally {
    // One list, one release each: a 1440-pixel frame is megabytes of native memory
    // per `Mat` and scans run every couple of seconds while Auto is on.
    for (const mat of mats) mat.release();
  }
}
