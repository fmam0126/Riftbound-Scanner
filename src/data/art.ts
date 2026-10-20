/**
 * Access to the bundled artwork index.
 *
 * Like the card database, this ships inside the app bundle and is parsed once per
 * session: recognising a card by its art must work instantly and offline, so there
 * is no fetch on the scan path. `scripts/build-art-db.ts` generates it from the
 * same reference images the card database's `imageUrl` points at.
 *
 * The file holds two things, and the difference between them is the difference
 * between the two matching stages:
 *
 *   - **Signatures** — 145 characters per card, ~200 KB in total. Scored against
 *     every card on every scan, to rank the whole database.
 *   - **Thumbnails** — an 80x62 grayscale JPEG per card, ~3 MB in total. Only the
 *     handful of cards the signature stage shortlisted are ever decoded from it.
 *
 * Thumbnails are optional: a build made with `--no-thumbs` has an empty map, and
 * the scanner reports the keypoint pass unavailable and lowers its confidence
 * ceiling rather than failing. Reading both from one file is deliberate — a second
 * import that only sometimes exists would break the bundle instead of degrading.
 */

import type { CardDatabase } from '../types.ts';
import { buildArtIndex, type ArtIndex } from '../logic/artMatch.ts';
import type { ArtSignatureJson } from '../logic/artSignature.ts';

// The `with { type: 'json' }` attribute is required by Node's ESM loader when the
// test suite imports this module directly. Metro ignores it.
import rawArt from '../data/art.json' with { type: 'json' };

/** The shape of the generated file. */
export interface ArtDatabase {
  meta: {
    version: number;
    generatedAt: string;
    source: string;
    cardCount: number;
    graySize: number;
    colorGrid: number;
    /** Cards whose reference image is unavailable upstream, so have no signature. */
    missing: string[];
    /** How the thumbnails were made, or null when none are bundled. */
    thumbs: {
      width: number;
      height: number;
      quality: number;
      region: { x: number; y: number; width: number; height: number };
      format: 'jpeg-gray';
    } | null;
  };
  signatures: Record<string, ArtSignatureJson>;
  thumbs: Record<string, string>;
}

const database = rawArt as unknown as ArtDatabase;

/** The generated artwork database, parsed once by the module loader. */
export function getArtDatabase(): ArtDatabase {
  return database;
}

/** The reference thumbnail geometry, or null when none are bundled. */
export function getThumbGeometry(): ArtDatabase['meta']['thumbs'] {
  return database.meta.thumbs;
}

/** A reference thumbnail as the base64 JPEG OpenCV decodes, or null if absent. */
export function getArtThumbnail(key: string): string | null {
  return database.thumbs[key] ?? null;
}

let cachedIndex: ArtIndex | null = null;

/**
 * The art matcher's index, bound to the card database on first use.
 *
 * Built lazily and kept for the session: decoding ~1,400 hex signatures is quick
 * but not free, and the card database never changes while the app is running.
 * Cards with no signature are simply absent from the index, so a card whose
 * reference image is missing upstream falls back to OCR alone.
 */
export function getArtIndex(db: CardDatabase): ArtIndex {
  if (cachedIndex === null) {
    cachedIndex = buildArtIndex(db, database.signatures);
  }
  return cachedIndex;
}
