/**
 * On-device OCR for Riftbound card numbers.
 *
 * Everything here runs locally: the camera frame is cropped to the strip where
 * the collector number is printed, Google ML Kit reads the text, and the result
 * is handed to the pure matcher. No image or text ever leaves the device, which
 * is why the app needs no network permission beyond the optional card-data
 * refresh.
 *
 * Accuracy comes from cropping rather than from a better OCR model. Full-frame
 * OCR on a card returns the name, rules text, flavour text and type line, and
 * the collector number is a small part of that noise. Cropping to the bottom
 * strip removes almost all of it before ML Kit ever sees the image.
 *
 * The crop is taken from a card that was *found* first, not from a fixed
 * rectangle. `cardDetect.ts` hands OpenCV the frame, traces the card's outline,
 * and rectifies it: the passes below then work on a straightened, correctly
 * proportioned card, so the label strip covers the same printed pixels whether
 * the card was held square, tilted, or half out of the guide. That rectified card
 * is handed back in the outcome as `card`, because it is also the right input for
 * recognising a card by its art rather than by its text — a use that needs the
 * whole card, upright, and no OCR at all.
 *
 * When no card can be found the passes fall back to the old behaviour — cropping
 * against the on-screen guide, then the whole frame — so a hard frame still
 * produces a scan attempt rather than an error.
 */

import TextRecognition from '@react-native-ml-kit/text-recognition';
import { manipulateAsync, SaveFormat } from 'expo-image-manipulator';

import type { CardDatabase, MatchResult } from '../types.ts';
import { buildIndex, matchOcrText, type CardIndex } from '../logic/match.ts';
import { fuseMatches } from '../logic/confidence.ts';
import type { ArtIndex } from '../logic/artMatch.ts';
import { getArtIndex } from '../data/art.ts';
import {
  detectAndRectifyCard,
  type CardCrop,
  type CardDetection,
} from './cardDetect.ts';
import { scanArtwork, type ArtOutcome } from './artScan.ts';
import {
  NUMBER_LABEL_IN_CARD,
  NUMBER_LABEL_IN_GUIDE,
  WHOLE_CARD_IN_GUIDE,
  guideForViewport,
  regionWithinGuide,
  toPixelCrop,
  type CropRegion,
} from './geometry.ts';

// Re-exported so screens and tests can reach the geometry from one place.
export {
  CARD_ASPECT,
  CARD_GUIDE_BOTTOM,
  CARD_GUIDE_HEIGHT_FRACTION,
  NUMBER_LABEL_IN_CARD,
  NUMBER_LABEL_IN_GUIDE,
  WHOLE_CARD_IN_GUIDE,
  guideForViewport,
  regionWithinGuide,
  toPixelCrop,
} from './geometry.ts';
export type { CropRegion } from './geometry.ts';

/**
 * How the collector number was located. Reported to the UI so a failing scan can
 * be diagnosed without guessing.
 */
export type ScanPass = 'label' | 'card' | 'frame';

export interface OcrOutcome {
  /** Raw text ML Kit returned, kept for the debug view and for retries. */
  text: string;
  /** Which pass produced the text. */
  pass: ScanPass;
  /** Every pass that was attempted, in order, with what it read. */
  attempts: Array<{ pass: ScanPass; text: string; kind: MatchResult['kind'] }>;
  /** The match produced by the pure matcher. */
  match: MatchResult;
  /** Milliseconds spent, useful when tuning. */
  durationMs: number;
  /**
   * The card as OpenCV found and rectified it, when it found one.
   *
   * This is the whole card, upright and in its true proportions — the image every
   * pass read from, and the image the artwork recogniser works from too.
   */
  card: CardCrop | null;
  /** How the card was found, for the diagnostics line and for tuning. */
  detection: CardDetection;
  /**
   * What the artwork recogniser made of the card, or null when it did not run.
   *
   * Kept separate from `match` — which is the *fused* answer — so the diagnostics
   * line can say which recognisers contributed and how sure each of them was.
   */
  art: ArtOutcome | null;
}

export interface ScanOptions {
  /**
   * Where the user has the card guide in the preview. Defaults to the standard
   * layout; the screen passes its measured rectangle so the crop follows the
   * outline the user actually sees.
   *
   * Only used when no card can be found in the frame: once one is, the crop comes
   * from the card itself and the guide has no say in it.
   */
  guide?: CropRegion;
  /**
   * Try the whole card, then the uncropped frame, when the label strip yields
   * nothing. Each fallback costs an OCR pass, so they only run on failure.
   */
  fallbacks?: boolean;
  /**
   * Look for the card with OpenCV before reading anything. Defaults to on;
   * turning it off falls back to cropping against the guide, which is useful when
   * a frame is being investigated on a device where detection misbehaves.
   */
  detectCard?: boolean;
  /**
   * The artwork matcher's index. When given, the rectified card's artwork is
   * recognised as well and the two results are fused (`logic/confidence.ts`), so a
   * number and a picture that agree are treated as a stronger answer than either
   * alone, and one that disagrees asks instead of guessing.
   *
   * Omitted when the build has no artwork index, in which case a scan is read by
   * collector number exactly as it was before artwork matching existed.
   */
  artwork?: ArtIndex;
}

/** Crops an image to a fractional region and returns the new local URI. */
export async function cropImage(
  uri: string,
  crop: CropRegion,
  imageSize: { width: number; height: number },
): Promise<string> {
  const pixels = toPixelCrop(crop, imageSize.width, imageSize.height);
  const result = await manipulateAsync(uri, [{ crop: pixels }], {
    // PNG is lossless, which matters here: JPEG artefacts around small
    // high-contrast digits are exactly what confuses OCR.
    format: SaveFormat.PNG,
    compress: 1,
  });
  return result.uri;
}

/**
 * Runs ML Kit text recognition over a local image file.
 *
 * Returns the block text. Word-level bounding boxes are available from ML Kit
 * but are not used: cropping already isolates the number, and the pure matcher
 * handles the remaining noise without needing geometry.
 */
export async function recogniseText(uri: string): Promise<string> {
  const result = await TextRecognition.recognize(uri);
  return result.text ?? '';
}

/** An image the passes can read from, and its pixel size. */
interface SourceImage {
  uri: string;
  width: number;
  height: number;
}

/**
 * Scans a captured photo and returns a card match.
 *
 * The card is located and rectified first (see `cardDetect.ts`), and everything
 * after that reads from the rectified card rather than from a fixed rectangle of
 * the frame — so there is no need to aim at the bottom corner of the card, and no
 * need to hold it square. Passes run in order of decreasing precision and
 * increasing cost, stopping at the first usable result:
 *
 *   1. `label` — the bottom-left strip of the card, where the number is printed.
 *      Cleanest input, so it is tried first and is usually the only pass needed.
 *   2. `card` — the whole card. Recovers a blurred or glared label by giving the
 *      matcher the card name as well. With a rectified card this costs nothing:
 *      the image is already exactly the card.
 *   3. `frame` — the uncropped photo. Last resort when the guide was misaligned
 *      *and* no card was found, which means nothing is known about where the card
 *      is, so only the raw frame can say.
 *
 * A pass is accepted when it produces a confident match, or when it produces any
 * match and no later pass does better. Without that second rule a blurry exact
 * read of the label would be discarded in favour of a worse guess from the
 * noisier whole-card pass.
 *
 * Once the text has been read, the card's **artwork** is recognised from the same
 * rectified image (see `artScan.ts`), and the two results are fused into the single
 * `match` this returns. The artwork is a genuinely independent second opinion —
 * it fails on a reprint where the text succeeds, and succeeds on a glare where the
 * text fails — so the fusion treats agreement as much stronger evidence than
 * either reading alone, and disagreement as a question rather than a guess. When
 * no artwork index is available the OCR result is returned untouched.
 */
export async function scanPhoto(
  index: CardIndex,
  photo: { uri: string; width: number; height: number },
  options: ScanOptions = {},
): Promise<OcrOutcome> {
  const started = Date.now();
  const guide: CropRegion = options.guide ?? guideForViewport(photo.width, photo.height);
  const useFallbacks = options.fallbacks ?? true;

  // The card is looked for before any text is read, because everything the passes
  // do depends on where it is. Detection never throws: a frame it cannot make
  // sense of simply leaves the guide-based crops below in charge.
  const detection: CardDetection =
    options.detectCard === false
      ? { status: 'unavailable', detail: 'detection off', candidates: 0, durationMs: 0, crop: null }
      : await detectAndRectifyCard(photo);
  const card = detection.crop;

  // The raw capture, which the last-resort pass reads; the card, once found, is
  // what the first two passes read instead.
  const frame: SourceImage = { uri: photo.uri, width: photo.width, height: photo.height };
  const cardSource: SourceImage =
    card === null ? frame : { uri: card.uri, width: card.width, height: card.height };

  const labelRegion: CropRegion =
    card === null
      ? regionWithinGuide(guide, { ...NUMBER_LABEL_IN_GUIDE })
      : { ...NUMBER_LABEL_IN_CARD };
  // The rectified image is the whole card already, so the card pass needs no crop
  // at all — which is the point of rectifying first rather than cropping twice.
  const cardRegion: CropRegion | null =
    card === null ? regionWithinGuide(guide, { ...WHOLE_CARD_IN_GUIDE }) : null;

  const passes: Array<{ pass: ScanPass; crop: CropRegion | null; source: SourceImage }> = [
    { pass: 'label', crop: labelRegion, source: cardSource },
  ];
  if (useFallbacks) {
    passes.push({ pass: 'card', crop: cardRegion, source: cardSource });
    passes.push({ pass: 'frame', crop: null, source: frame });
  }

  const attempts: OcrOutcome['attempts'] = [];
  let best: { text: string; pass: ScanPass; match: MatchResult } | null = null;

  for (const step of passes) {
    let text = '';
    try {
      if (step.crop === null) {
        text = await recogniseText(step.source.uri);
      } else {
        const croppedUri = await cropImage(step.source.uri, step.crop, step.source);
        text = await recogniseText(croppedUri);
      }
    } catch (error) {
      // Cropping is an optimisation; a failure here should degrade to the next
      // pass rather than fail the whole scan.
      console.warn(`OCR pass "${step.pass}" failed:`, error);
      text = '';
    }

    const match = matchOcrText(index, text);
    attempts.push({ pass: step.pass, text, kind: match.kind });

    const confident = match.kind === 'exact' || match.kind === 'ambiguous';
    if (match.kind !== 'none' && best === null) {
      best = { text, pass: step.pass, match };
    }
    if (confident && match.best !== null) {
      // A confident read is the answer from this recogniser; the later passes
      // exist only to rescue a failure, and would now be a worse guess from a
      // noisier image.
      best = { text, pass: step.pass, match };
      break;
    }
  }

  // Nothing matched anywhere; report the label pass's text, since that is the
  // input the user can most easily fix by adjusting the card.
  const labelAttempt = attempts.find((a) => a.pass === 'label');
  const fromOcr: { text: string; pass: ScanPass; match: MatchResult } = best ?? {
    text: labelAttempt?.text ?? '',
    pass: 'label',
    match: matchOcrText(index, labelAttempt?.text ?? ''),
  };

  /**
   * The second opinion.
   *
   * Only possible once the card has been found, because it reads the artwork out
   * of the rectified card rather than out of the frame: the region of a card the
   * art occupies is only a fixed fraction of *the card*, and a frame containing a
   * card at an unknown angle has no such fraction. Costs a few tens of
   * milliseconds against the OCR pass's few hundred, and returns nothing at all
   * when the build has no artwork index.
   */
  const art: ArtOutcome | null =
    options.artwork !== undefined && card !== null
      ? await scanArtwork(options.artwork, card)
      : null;

  const artLeader = art?.match?.best?.card.key ?? null;
  const match = fuseMatches(fromOcr.match, art?.match ?? null, {
    // "Verified" means the keypoint pass confirmed the card the *artwork* chose.
    // When that card is also the one the fusion settles on, the confirmation is
    // about the answer; when the two recognisers disagreed it is not, and the
    // fusion treats the match as unverified rather than borrowing the credit.
    artVerified: art !== null && art.verification.confirmedKey !== null && artLeader !== null,
  });

  return {
    text: fromOcr.text,
    pass: fromOcr.pass,
    attempts,
    match,
    durationMs: Date.now() - started,
    card,
    detection,
    art,
  };
}

/** A ready-to-use scanner bound to a card database. */
export interface Scanner {
  index: CardIndex;
  scan: (
    photo: { uri: string; width: number; height: number },
    options?: ScanOptions,
  ) => Promise<OcrOutcome>;
}

/**
 * Builds the matcher indexes once from the bundled database.
 *
 * The artwork index is decoded here rather than per scan for the same reason the
 * card index is: it is a fixed ~1,400 entries and a scan should not pay for
 * parsing it again.
 */
export function createScanner(db: CardDatabase): Scanner {
  const index = buildIndex(db);
  const artwork = getArtIndex(db);
  return {
    index,
    scan: (photo, options) => scanPhoto(index, photo, { artwork, ...options }),
  };
}
