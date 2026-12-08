/**
 * Recognising a card by its artwork, through the art server.
 *
 * The card has already been found and rectified on the phone (`cardDetect.ts`), so
 * the artwork panel is a fixed fraction of that image. This module cuts the panel
 * out, sends *only that* to the server (`server/`, ASP.NET Core running
 * EmbeddingGemma 2), and hands the server's ranking to the pure matcher in
 * `logic/artMatch.ts`. Nothing else about the scan leaves the phone: the
 * collector number is still read on-device.
 *
 * The server is optional, and its absence is the ordinary case rather than an
 * error. With no `EXPO_PUBLIC_ART_SERVER_URL` in the build, or a server that is
 * down, slow or unreachable, the outcome is `unavailable` with a reason for the
 * diagnostics line, and the scan carries on by collector number alone — exactly
 * as a scan did before artwork matching existed. Nothing here throws.
 */

import { manipulateAsync, SaveFormat } from 'expo-image-manipulator';

import type { MatchResult } from '../types.ts';
import { matchArt, parseArtServerResponse, type ArtCardLookup } from '../logic/artMatch.ts';
import { ART_IN_RECTIFIED, toPixelCrop } from './geometry.ts';

/**
 * Width the artwork panel is uploaded at.
 *
 * The server shrinks every query to its reference images' level of detail
 * (~176 px wide — the catalogue images are 200 px cards), so anything much wider
 * is bandwidth spent on pixels it discards. Twice that keeps the shrink on the
 * server, where it is done with the same filter as the references.
 */
const UPLOAD_WIDTH = 352;
const UPLOAD_QUALITY = 0.85;

/**
 * How long a scan waits for the server. Auto scans every 1.8 s and the OCR pass
 * takes a few hundred milliseconds, so a server slower than this is treated as
 * absent rather than allowed to stall the scanner.
 */
const REQUEST_TIMEOUT_MS = 5000;

export type ArtScanStatus =
  /** The artwork identified a card. */
  | 'matched'
  /** The server answered, but nothing it knows looks like this artwork. */
  | 'no-match'
  /** No server configured, or it could not be reached. */
  | 'unavailable'
  /** The server or the upload failed; the reason is in `detail`. */
  | 'failed';

export interface ArtOutcome {
  status: ArtScanStatus;
  /** One line for the on-screen diagnostics, so a bad scan can be explained. */
  detail: string;
  /** The match, or null when there is nothing to fuse. */
  match: MatchResult | null;
  /** Card keys the server ranked, best first. */
  shortlist: string[];
  durationMs: number;
}

/** Where the art server is, or null when this build has none. */
export function artServerUrl(): string | null {
  const url = process.env.EXPO_PUBLIC_ART_SERVER_URL?.trim();
  return url ? url.replace(/\/+$/, '') : null;
}

function outcome(status: ArtScanStatus, detail: string, started: number): ArtOutcome {
  return { status, detail, match: null, shortlist: [], durationMs: Date.now() - started };
}

/** Cuts the artwork panel out of the rectified card and writes a small JPEG. */
async function artworkJpeg(card: { uri: string; width: number; height: number }): Promise<string> {
  const crop = toPixelCrop({ ...ART_IN_RECTIFIED }, card.width, card.height);
  const result = await manipulateAsync(
    card.uri,
    [{ crop }, ...(crop.width > UPLOAD_WIDTH ? [{ resize: { width: UPLOAD_WIDTH } }] : [])],
    { format: SaveFormat.JPEG, compress: UPLOAD_QUALITY },
  );
  return result.uri;
}

/**
 * Recognises the card in a rectified card image by asking the art server.
 *
 * Takes the image `cardDetect.ts` produced rather than the camera frame: the card
 * is already upright and cropped to its own edge, so the artwork is a fixed
 * fraction of it and there is nothing left to search for.
 */
export async function scanArtwork(
  cards: ArtCardLookup,
  card: { uri: string; width: number; height: number },
): Promise<ArtOutcome> {
  const started = Date.now();

  const server = artServerUrl();
  if (server === null) {
    return outcome('unavailable', 'no art server configured', started);
  }

  let uri: string;
  try {
    uri = await artworkJpeg(card);
  } catch (error) {
    return outcome('failed', `could not crop the artwork: ${error instanceof Error ? error.message : String(error)}`, started);
  }

  const form = new FormData();
  // React Native's FormData takes a file as { uri, name, type }.
  form.append('image', { uri, name: 'art.jpg', type: 'image/jpeg' } as unknown as Blob);

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`${server}/v1/art/match`, { method: 'POST', body: form, signal: abort.signal });
  } catch (error) {
    const reason = abort.signal.aborted
      ? `server did not answer within ${REQUEST_TIMEOUT_MS / 1000}s`
      : `server unreachable (${error instanceof Error ? error.message : String(error)})`;
    return outcome('unavailable', reason, started);
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 503) {
    return outcome('unavailable', 'server has no model or index loaded', started);
  }
  if (!response.ok) {
    return outcome('failed', `server answered ${response.status}`, started);
  }

  let parsed;
  try {
    parsed = parseArtServerResponse(await response.json());
  } catch {
    parsed = null;
  }
  if (parsed === null) {
    return outcome('failed', 'server sent an unreadable answer', started);
  }

  const match = matchArt(cards, parsed);
  const leader = parsed.candidates[0];
  return {
    status: match.best === null ? 'no-match' : 'matched',
    detail:
      `${Math.round((match.best?.confidence ?? 0) * 100)}% · ` +
      `${leader !== undefined ? `${leader.key} ${leader.similarity.toFixed(3)}` : 'nothing'} · ` +
      `server ${parsed.durationMs}ms`,
    match,
    shortlist: parsed.candidates.map((c) => c.key),
    durationMs: Date.now() - started,
  };
}
