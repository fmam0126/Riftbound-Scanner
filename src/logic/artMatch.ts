/**
 * Matching a scanned card's artwork against the bundled art database.
 *
 * Why this is a different shape of problem from OCR matching
 * ---------------------------------------------------------
 * `match.ts` reasons about how a six-character identifier could have been
 * misread, and its whole difficulty is that the same string maps to several
 * cards. Artwork has the opposite property: the maps are almost all distinct, so
 * the work is not correction but *ranking* — score every card, and decide whether
 * the leader is far enough ahead of the rest to be believed.
 *
 * Two things make that affordable on a phone:
 *
 *   - **The query is already canonical.** `cardDetect.ts` rectifies the card, so
 *     the query and the reference describe the same view, which is why a 200-byte
 *     descriptor is enough and why no spatial index is needed: scoring all ~1,400
 *     cards costs one pass over 64 hash bytes and 48 colour bytes each, which is
 *     well under a millisecond in JavaScript.
 *   - **The score is designed to be read as a probability.** Every component is
 *     already a fraction of a maximum error, so the combined number means the same
 *     thing for every card, and the confidence below can be built from it rather
 *     than invented around it.
 *
 * The leader is not simply the highest score. What matters is the *margin*: one
 * card at 0.93 with the field at 0.55 is a certain identification, while 0.93
 * followed by 0.91 is two printings that differ only in a corner of the art and
 * must be asked about. Confidence therefore rises with the score and falls as the
 * runner-up closes the gap.
 */

import type { CardDatabase, CardRecord, MatchKind, MatchResult } from '../types.ts';
import {
  artSimilarity,
  decodeSignature,
  type ArtSignature,
  type ArtSignatureJson,
} from './artSignature.ts';

/**
 * Similarity below which a candidate is not a card at all.
 *
 * Deliberately loose: this stage exists to *shortlist*, and a false negative
 * here is unrecoverable — the right card can never come back once it has been
 * dropped. The precision comes from the confidence rules and, when available,
 * the keypoint pass, both of which can demote a weak leader into a question
 * rather than an answer.
 */
export const MIN_ART_SIMILARITY = 0.55;

/** How far behind the leader still counts as a plausible card. */
const ART_CANDIDATE_WINDOW = 0.12;

/** Two candidates this close are a genuine tie and must be asked about. */
const ART_AMBIGUITY_EPSILON = 0.02;

/** How many alternatives to hand the UI. */
const MAX_ART_CANDIDATES = 6;

/**
 * Ceiling on a match that only the signature stage supported.
 *
 * Without keypoint verification there is one witness rather than two, so the
 * result is never allowed to reach certainty — it can still auto-accept, because
 * a decisive signature lead on a rectified card is a strong signal, but the top of
 * the range stays out of reach and `describeArtMatch` says so.
 */
const UNVERIFIED_CEILING = 0.9;

/** Similarity at which an unverified match is treated as certain enough to save. */
const UNVERIFIED_EXACT_SIMILARITY = 0.97;

/** Multiplier applied when the keypoint pass contradicts the signature leader. */
const CONTRADICTION_PENALTY = 0.5;

/** Multiplier applied when the keypoint pass ran but confirmed nobody. */
const INCONCLUSIVE_PENALTY = 0.8;

/** An artwork signature bound to the card it came from. */
export interface ArtIndexEntry {
  card: CardRecord;
  signature: ArtSignature;
}

export interface ArtIndex {
  entries: readonly ArtIndexEntry[];
}

/**
 * Binds the stored signatures to the card database.
 *
 * Cards with no signature are skipped rather than failing: a set added to the
 * database before the art index was regenerated should simply be invisible to
 * this stage, leaving OCR to recognise it as before.
 */
export function buildArtIndex(
  db: CardDatabase,
  signatures: Record<string, ArtSignatureJson>,
): ArtIndex {
  const entries: ArtIndexEntry[] = [];
  for (const card of db.cards) {
    const stored = signatures[card.key];
    if (stored === undefined) continue;
    entries.push({ card, signature: decodeSignature(stored) });
  }
  return { entries };
}

/** One scored candidate. */
export interface ArtCandidate {
  card: CardRecord;
  similarity: number;
  /** Bits of each hash that differed, kept for the diagnostics line. */
  pHamming: number;
  dHamming: number;
  colorError: number;
}

/**
 * What the keypoint pass made of the signature shortlist.
 *
 * The signature stage is a global description of the whole artwork and can be
 * fooled by a large repeat of the same subject across two printings; keypoints
 * are local and cannot. Where the two disagree, the honest answer is a question,
 * so a contradiction demotes the match rather than overruling it — keypoint
 * matching on a 64-pixel-wide reference is the weaker witness of the two.
 */
export interface ArtVerification {
  /** True when the pass ran at all; false means no reference images are bundled. */
  available: boolean;
  /** Strength (0-1) the keypoint pass gave the card, when it agreed it was right. */
  confirmedKey: string | null;
  confirmedStrength: number;
  /** True when the pass matched the card clearly better than the signature leader. */
  contradicted: boolean;
  /** One line for the diagnostics display. */
  detail: string;
}

/** Verification is absent, e.g. when no reference thumbnails are bundled. */
export const NO_ART_VERIFICATION: ArtVerification = {
  available: false,
  confirmedKey: null,
  confirmedStrength: 0,
  contradicted: false,
  detail: 'no reference images',
};

/**
 * Ranks every card by how much its artwork resembles the query.
 *
 * A full scan over the database, deliberately: see the module note. The sort is
 * over ~1,400 numbers, which is not worth an index either.
 */
export function artCandidates(
  index: ArtIndex,
  query: ArtSignature,
  limit = MAX_ART_CANDIDATES,
): ArtCandidate[] {
  const scored: ArtCandidate[] = [];
  for (const entry of index.entries) {
    const { score, pHamming, dHamming, colorError } = artSimilarity(query, entry.signature);
    scored.push({ card: entry.card, similarity: score, pHamming, dHamming, colorError });
  }

  scored.sort(
    (a, b) =>
      b.similarity - a.similarity ||
      // Equal scores are broken by card key so the order is stable across runs.
      a.card.key.localeCompare(b.card.key),
  );

  if (scored.length === 0) return [];

  const best = (scored[0] as ArtCandidate).similarity;
  if (best < MIN_ART_SIMILARITY) return [];
  return scored.filter((c) => c.similarity >= best - ART_CANDIDATE_WINDOW).slice(0, limit);
}

/**
 * Turns the leader's score and its lead over the field into a confidence.
 *
 * The margin term is what separates "this is the card" from "this is one of two
 * cards": it ramps from 1 down to ~0.55 as the runner-up approaches the leader,
 * so a wide-open field leaves the score untouched and a photo finish halves it.
 */
function confidenceFor(leader: ArtCandidate, runnerUp: ArtCandidate | null): number {
  const margin = runnerUp === null ? 1 : leader.similarity - runnerUp.similarity;
  // A gap of 0.08 or more is decisive; below that the ramp applies.
  const decisiveness = Math.min(1, margin / 0.08);
  const marginFactor = 0.55 + 0.45 * decisiveness;
  return Math.max(0, Math.min(1, leader.similarity * marginFactor));
}

/**
 * Matches artwork alone, with an optional keypoint verdict on the shortlist.
 *
 * Returns a {@link MatchResult} so it can be fused with the OCR result and shown
 * by the same UI; `parsed` is null because no text was involved.
 */
export function matchArt(
  index: ArtIndex,
  query: ArtSignature,
  verification: ArtVerification = NO_ART_VERIFICATION,
): MatchResult {
  const candidates = artCandidates(index, query);

  if (candidates.length === 0) {
    return {
      kind: 'none',
      parsed: null,
      best: null,
      candidates: [],
      reason: 'The artwork does not look like any card in the database.',
      source: 'art',
    };
  }

  const leader = candidates[0] as ArtCandidate;
  const runnerUp = candidates[1] ?? null;

  const tied =
    runnerUp !== null && leader.similarity - runnerUp.similarity <= ART_AMBIGUITY_EPSILON;

  const base = confidenceFor(leader, runnerUp);

  let confidence = base;
  let kind: MatchKind;
  let reason: string;

  if (verification.available) {
    if (verification.contradicted) {
      // Keypoints matched a different card better than the signature leader. The
      // disagreement is real evidence of ambiguity, so the scan becomes a
      // question rather than a guess.
      confidence = base * CONTRADICTION_PENALTY;
      kind = 'ambiguous';
      reason =
        'The artwork is close to more than one card, and the detail check pointed elsewhere — pick the right one.';
    } else if (verification.confirmedKey === leader.card.key) {
      // Two independent descriptions of the artwork agree. Combining them the way
      // independent evidence combines (1 - (1-a)(1-b)) is what makes a verified
      // art match safe to save without asking.
      confidence = Math.min(1, 1 - (1 - base) * (1 - verification.confirmedStrength));
      kind = tied ? 'ambiguous' : 'exact';
      reason = tied
        ? 'The artwork matches more than one printing — pick the one you scanned.'
        : `Artwork matched and the detail check confirmed it (${verification.detail}).`;
    } else {
      confidence = base * INCONCLUSIVE_PENALTY;
      kind = tied ? 'ambiguous' : confidence >= 0.7 ? 'fuzzy' : 'ambiguous';
      reason = tied
        ? 'Several printings share this artwork — pick the one you scanned.'
        : `Artwork matched, but the detail check could not confirm it (${verification.detail}).`;
    }
  } else {
    // No second opinion available: never certain, and only decisive enough on
    // near-identical artwork to be saved without asking.
    confidence = Math.min(base, UNVERIFIED_CEILING);
    kind = tied
      ? 'ambiguous'
      : leader.similarity >= UNVERIFIED_EXACT_SIMILARITY
        ? 'exact'
        : 'fuzzy';
    reason = tied
      ? 'The artwork matches more than one printing — pick the one you scanned.'
      : `Recognised by artwork (${Math.round(leader.similarity * 100)}% similar, ` +
        `${leader.pHamming}/${leader.dHamming} hash bits differ).`;
  }

  const matches = candidates.map((candidate) => ({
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
