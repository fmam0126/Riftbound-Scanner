/**
 * Turning the artwork server's ranking into a match the app can act on.
 *
 * Where the work is split
 * -----------------------
 * The art server (`server/`, ASP.NET Core) does the part that needs a model: it
 * embeds the scanned artwork with EmbeddingGemma 2 and returns the closest
 * reference cards by cosine similarity. *Deciding* what that ranking means — is
 * the leader a card at all, is it far enough ahead to be believed, is it a tie
 * between two printings that share one picture — happens here, in pure TypeScript,
 * for the same reason the OCR matcher lives in `match.ts`: it is the part where
 * accuracy is won or lost, and it is unit tested on a laptop without a phone or a
 * server.
 *
 * Reading a cosine similarity
 * ---------------------------
 * A similarity is not a probability. Every Riftbound card is a painted
 * illustration in the same frame, so EmbeddingGemma puts even the best *wrong*
 * card at 0.84-0.99 (median 0.93) on a simulated scan, while the right card
 * scores 0.89-0.99 (median 0.97). A high score on its own means little; what
 * separates an identification from a near miss is the **margin** — the right card
 * with a clear lead over the best wrong one. Confidence is therefore built from both — how high the leader
 * is above the floor at which a picture is "some card", and how far it is ahead
 * of the runner-up — with the thresholds set from the server's evaluation report
 * (`dotnet run -- build-index` writes it to `server/data/art-index-report.json`).
 * The numbers quoted on the constants below are from that report: 300 simulated
 * scans against 1,382 cards, at a 70-token vision budget.
 *
 * One witness, never certainty
 * ----------------------------
 * The artwork is a single recogniser. Nearly every miss in the report is a
 * printing of the same picture — a promo reprint, a Signature against an
 * Overnumbered — which the collector number tells apart and the artwork cannot.
 * So the artwork saves a card on its own only with a decisive lead; anything
 * closer stays below the auto-accept threshold, as a hint that
 * `logic/confidence.ts` compounds with the collector number when the two agree.
 * Two printings TCGplayer publishes the *identical* image for embed identically,
 * tie exactly, and become a question — the rule the OCR path applies to a shared
 * number.
 */

import type { CardDatabase, CardRecord, MatchKind, MatchResult } from '../types.ts';
import { AUTO_ACCEPT_CONFIDENCE } from './match.ts';

/**
 * Below this the leader is not a card from the database.
 *
 * The right card never scored under 0.887 in the report, and the best wrong card
 * never under 0.845, so a leader below 0.85 is a picture that resembles nothing
 * the index holds. Deliberately on the loose side: dropping the right card is
 * unrecoverable, while a weak leader is still held back by the rules below.
 */
export const MIN_ART_SIMILARITY = 0.85;

/** A leader this similar counts as a full-strength resemblance (the right card's 95th percentile). */
export const STRONG_ART_SIMILARITY = 0.98;

/**
 * A lead of this much over the best other card is decisive.
 *
 * In every miss in the report the wrong winner led the right card by at most
 * 0.021. Twice that is required before the artwork alone may save a card.
 */
export const DECISIVE_ART_MARGIN = 0.04;

/** How far behind the leader a card is still offered as an alternative (every miss was within 0.021). */
const ART_CANDIDATE_WINDOW = 0.04;

/**
 * Two candidates this close are the same picture and must be asked about.
 *
 * Kept tight on purpose. Near-identical printings land within ~0.02 of each other
 * and are already held below auto-accept by the margin rule; calling them a *tie*
 * would also turn an agreeing, exact collector-number read into a question (see
 * `agreedKind` in `confidence.ts`), when the number is precisely what tells them
 * apart.
 */
export const ART_AMBIGUITY_EPSILON = 0.003;

/** How many alternatives to hand the UI. */
const MAX_ART_CANDIDATES = 6;

/**
 * Ceiling on any artwork-only match: one witness is never certainty. It still
 * clears the auto-accept threshold, so a decisive picture can save a card on its
 * own, but `confidence.ts` can only reach the top of the range with the collector
 * number agreeing.
 */
const ART_CONFIDENCE_CEILING = 0.9;

/**
 * Ceiling on a leader *without* a decisive lead: below the auto-accept threshold,
 * so the artwork alone asks, while still counting as evidence when the collector
 * number names the same card.
 */
const UNDECIDED_ART_CEILING = AUTO_ACCEPT_CONFIDENCE - 0.05;

/** Similarity at which an artwork match with a decisive lead is treated as exact. */
export const EXACT_ART_SIMILARITY = 0.97;

/** One card the server ranked. */
export interface ArtServerCandidate {
  key: string;
  similarity: number;
}

/** The body of `POST /v1/art/match`. */
export interface ArtServerResponse {
  model: string;
  dims: number;
  durationMs: number;
  candidates: ArtServerCandidate[];
}

/**
 * Validates a response body. The server is a separate deployment, possibly a
 * different version, so its JSON is checked rather than trusted; anything
 * malformed is reported as such instead of crashing the scan.
 */
export function parseArtServerResponse(body: unknown): ArtServerResponse | null {
  if (typeof body !== 'object' || body === null) return null;
  const record = body as Record<string, unknown>;
  if (!Array.isArray(record.candidates)) return null;

  const candidates: ArtServerCandidate[] = [];
  for (const item of record.candidates) {
    if (typeof item !== 'object' || item === null) return null;
    const { key, similarity } = item as Record<string, unknown>;
    if (typeof key !== 'string' || typeof similarity !== 'number' || !Number.isFinite(similarity)) return null;
    candidates.push({ key, similarity });
  }

  return {
    model: typeof record.model === 'string' ? record.model : 'unknown',
    dims: typeof record.dims === 'number' ? record.dims : 0,
    durationMs: typeof record.durationMs === 'number' ? record.durationMs : 0,
    candidates,
  };
}

/** Card lookup by key, built once per database. */
export type ArtCardLookup = ReadonlyMap<string, CardRecord>;

export function buildArtCardLookup(db: CardDatabase): ArtCardLookup {
  return new Map(db.cards.map((card) => [card.key, card]));
}

/** A ranked candidate bound to its card. */
interface Ranked {
  card: CardRecord;
  similarity: number;
}

/**
 * Confidence from the leader's similarity and its lead over the runner-up.
 *
 * `strength` places the leader between the floor (0) and a strong resemblance
 * (1); the margin factor ramps from 0.55 at a photo finish to 1 at a decisive
 * lead, so a wide-open field leaves the strength untouched and a close one
 * roughly halves it.
 */
export function artConfidence(leader: number, runnerUp: number | null): number {
  const strength = Math.max(0, Math.min(1, (leader - MIN_ART_SIMILARITY) / (STRONG_ART_SIMILARITY - MIN_ART_SIMILARITY)));
  const margin = runnerUp === null ? DECISIVE_ART_MARGIN : leader - runnerUp;
  const decisiveness = Math.max(0, Math.min(1, margin / DECISIVE_ART_MARGIN));
  const marginFactor = 0.55 + 0.45 * decisiveness;
  return Math.min(ART_CONFIDENCE_CEILING, (0.5 + 0.5 * strength) * marginFactor);
}

/**
 * Matches a scan from the server's ranking.
 *
 * Returns a {@link MatchResult} so it can be fused with the OCR result and shown
 * by the same UI; `parsed` is null because no text was involved. Keys the app's
 * card database does not know (a server built from a newer database) are dropped,
 * since the app could not record them anyway.
 */
export function matchArt(cards: ArtCardLookup, response: ArtServerResponse): MatchResult {
  const ranked: Ranked[] = [];
  for (const candidate of response.candidates) {
    const card = cards.get(candidate.key);
    if (card !== undefined) ranked.push({ card, similarity: candidate.similarity });
  }
  ranked.sort((a, b) => b.similarity - a.similarity || a.card.key.localeCompare(b.card.key));

  const leader = ranked[0];
  if (leader === undefined || leader.similarity < MIN_ART_SIMILARITY) {
    return {
      kind: 'none',
      parsed: null,
      best: null,
      candidates: [],
      reason: 'The artwork does not look like any card in the database.',
      source: 'art',
    };
  }

  const plausible = ranked
    .filter((c) => c.similarity >= leader.similarity - ART_CANDIDATE_WINDOW)
    .slice(0, MAX_ART_CANDIDATES);
  const runnerUp = ranked[1] ?? null;
  const lead = runnerUp === null ? Number.POSITIVE_INFINITY : leader.similarity - runnerUp.similarity;
  const tied = lead <= ART_AMBIGUITY_EPSILON;
  const decisive = lead >= DECISIVE_ART_MARGIN;
  const score = artConfidence(leader.similarity, runnerUp?.similarity ?? null);
  const confidence = decisive ? score : Math.min(score, UNDECIDED_ART_CEILING);
  const percent = (value: number): number => Math.round(value * 100);

  let kind: MatchKind;
  let reason: string;
  if (tied) {
    kind = 'ambiguous';
    reason = 'The artwork matches more than one printing — pick the one you scanned.';
  } else if (decisive && leader.similarity >= EXACT_ART_SIMILARITY) {
    kind = 'exact';
    reason = `Recognised by artwork (${percent(leader.similarity)}% similar, clear of every other card).`;
  } else if (decisive) {
    kind = 'fuzzy';
    reason = `Recognised by artwork (${percent(leader.similarity)}% similar).`;
  } else {
    // A corrected match held below auto-accept rather than 'ambiguous': on its own
    // it asks, but it still compounds with a collector number that agrees.
    kind = 'fuzzy';
    reason =
      `The artwork is close to more than one card (${percent(leader.similarity)}% vs ` +
      `${percent(runnerUp?.similarity ?? 0)}%) — check it is the one you scanned.`;
  }

  const matches = plausible.map((candidate) => ({
    card: candidate.card,
    // Rank, not confidence: only the leader's confidence is meaningful, and
    // inventing a number for the rest would invite the UI to compare them.
    confidence: candidate === leader ? confidence : Math.min(candidate.similarity, confidence),
    kind,
  }));

  return {
    kind,
    parsed: null,
    best: matches[0] ?? null,
    candidates: matches,
    reason,
    source: 'art',
  };
}
