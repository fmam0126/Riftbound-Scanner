/**
 * Combining the two recognisers into one answer with one confidence.
 *
 * The problem this solves
 * -----------------------
 * The app can identify a card two ways: by reading its collector number
 * (`logic/match.ts`) and by looking at its artwork (`logic/artMatch.ts`). Each is
 * unreliable on its own and in a different way. OCR fails on a glare, a thumb
 * over the label, or a number that is simply too small in frame; it also reports
 * a *corrected* read as if it were a clean one, which is how a confident wrong
 * answer happens. Artwork fails when a card is reprinted with the same picture,
 * when the same art appears in two sets, and on the alternate-art printings that
 * differ only in a corner.
 *
 * Their failures are close to independent, and that is the whole opportunity: a
 * number that reads `OGN-010` *and* artwork that looks like `OGN-010` is not two
 * pieces of weak evidence, it is one strong one. Two witnesses agreeing is what
 * this module turns into a single number.
 *
 * The rules
 * ---------
 *   - **Agreement compounds.** Confidence is combined the way independent
 *     evidence combines, `1 - (1-a)(1-b)`, so 0.8 and 0.85 become 0.97 rather
 *     than an average of 0.82. Averaging would be the wrong arithmetic: it would
 *     treat agreement as no more informative than a single good read.
 *   - **Disagreement is a question, never a guess.** When the two name different
 *     cards, the result is always shown to the user with the number's reading and
 *     the artwork's pick side by side. There is no rule that can choose correctly
 *     between two independent witnesses that contradict each other, and silently
 *     picking the more confident one is exactly how a collection ends up with a
 *     card the user does not own.
 *   - **One witness is weaker than two.** A match supported by only one
 *     recogniser keeps its own confidence, which is why OCR-only behaviour is
 *     unchanged from before this module existed. Nothing here invents evidence
 *     that one recogniser did not supply.
 *
 * Everything is pure and takes plain {@link MatchResult}s, so the combination
 * rule is unit tested rather than only observable against a live camera.
 */

import type { CardMatch, MatchKind, MatchResult } from '../types.ts';
import { AUTO_ACCEPT_CONFIDENCE } from './match.ts';

/**
 * Confidence multiplier when the two recognisers disagree.
 *
 * Applied on top of the stronger reading rather than replacing it, so the sheet
 * still ranks the two cards sensibly while making clear that neither is trusted.
 */
export const CONFLICT_PENALTY = 0.5;

/** Confidence one recogniser must reach for agreement to count as confirmation. */
const AGREEMENT_FLOOR = 0.45;

export interface FusionOptions {
  /** True when the keypoint pass confirmed the artwork of the card art matched. */
  artVerified?: boolean;
}

/**
 * Combines two independent confidence readings.
 *
 * `1 - (1-a)(1-b)`: the chance that at least one of two independent witnesses is
 * right, given each is right with its own stated probability. It follows the
 * useful shape — agreement of two mediocre readings beats either alone, and a
 * certain reading is not improved by a second opinion — without ever exceeding 1.
 */
export function combineConfidence(a: number, b: number): number {
  const clamped = (value: number): number => Math.max(0, Math.min(1, value));
  return clamped(1 - (1 - clamped(a)) * (1 - clamped(b)));
}

/** Merges two candidate lists, keeping the best confidence seen for each card. */
function mergeCandidates(leader: CardMatch, lists: ReadonlyArray<readonly CardMatch[]>): CardMatch[] {
  const byKey = new Map<string, CardMatch>([[leader.card.key, leader]]);
  for (const list of lists) {
    for (const candidate of list) {
      const existing = byKey.get(candidate.card.key);
      if (existing === undefined || candidate.confidence > existing.confidence) {
        byKey.set(candidate.card.key, candidate);
      }
    }
  }
  const rest = [...byKey.values()].filter((candidate) => candidate.card.key !== leader.card.key);
  rest.sort(
    (a, b) => b.confidence - a.confidence || a.card.key.localeCompare(b.card.key),
  );
  return [leader, ...rest];
}

/**
 * Decides the kind of a result the two recognisers agreed on.
 *
 * An unresolved tie stays a tie: if either recogniser said it could not choose
 * between printings, the user still has to, and a second opinion that agrees the
 * card is one of the same two has not resolved anything. Certainty is claimed
 * only when a recogniser that was certain was corroborated.
 */
function agreedKind(ocr: MatchResult, art: MatchResult, combined: number): MatchKind {
  if (ocr.kind === 'ambiguous' || art.kind === 'ambiguous') return 'ambiguous';
  if (ocr.kind === 'exact' || art.kind === 'exact') return 'exact';
  return combined >= AUTO_ACCEPT_CONFIDENCE ? 'fuzzy' : 'ambiguous';
}

/**
 * Fuses an OCR match and an artwork match into the single result the app acts on.
 *
 * Passing `null` for either recogniser is the normal case when one of them had
 * nothing to say (no text read, or no art database bundled), and returns the
 * other one untouched — so a build with no art index behaves exactly as it did
 * before, and the OCR tests keep describing the real behaviour.
 */
export function fuseMatches(
  ocr: MatchResult | null,
  art: MatchResult | null,
  options: FusionOptions = {},
): MatchResult {
  const ocrBest = ocr?.best ?? null;
  const artBest = art?.best ?? null;

  // Nothing from either side. OCR's reason is preferred because it is the
  // actionable one ("point the box at the number"), and it is the recogniser the
  // user can do something about.
  if (ocrBest === null && artBest === null) {
    const none = ocr ?? art;
    if (none === null) {
      return {
        kind: 'none',
        parsed: null,
        best: null,
        candidates: [],
        reason: 'Nothing was read from the frame.',
        source: 'both',
      };
    }
    return { ...none, source: none.source ?? (none === ocr ? 'ocr' : 'art') };
  }

  // One recogniser only: its own confidence stands, because it is the only
  // evidence there is, and pretending otherwise would either inflate it or throw
  // away a real read.
  if (ocr === null || ocr.best === null || art === null || art.best === null) {
    const fromOcr = ocr !== null && ocr.best !== null ? ocr : null;
    const fromArt = art !== null && art.best !== null ? art : null;

    if (fromOcr === null && fromArt === null) {
      // Not reachable while the first branch above handles it, but spelled out so
      // the invariant is checked rather than asserted.
      return {
        kind: 'none',
        parsed: null,
        best: null,
        candidates: [],
        reason: 'Nothing was read from the frame.',
        source: 'both',
      };
    }

    const only = (fromOcr ?? fromArt) as MatchResult;
    return {
      ...only,
      source: fromOcr !== null ? 'ocr' : 'art',
      contributions: {
        ocr: fromOcr?.best?.confidence ?? null,
        art: fromArt?.best?.confidence ?? null,
        artVerified: options.artVerified ?? false,
        conflict: false,
      },
    };
  }

  // Both recognisers named a card; the guard above returned for every other case.
  // Restated as locals because TypeScript cannot carry its narrowing through the
  // derived constants the earlier branches used.
  const ocrPick = ocr.best;
  const artPick = art.best;

  // Agreement is the case worth having.
  if (ocrPick.card.key === artPick.card.key) {
    const combined = combineConfidence(ocrPick.confidence, artPick.confidence);
    const kind = agreedKind(ocr, art, combined);
    const leader: CardMatch = { card: ocrPick.card, confidence: combined, kind };
    const corroborated =
      ocrPick.confidence >= AGREEMENT_FLOOR && artPick.confidence >= AGREEMENT_FLOOR;

    return {
      kind,
      parsed: ocr.parsed,
      best: leader,
      candidates: mergeCandidates(leader, [ocr.candidates, art.candidates]),
      reason: corroborated
        ? `${ocr.reason} The artwork agrees, which is why this is treated as certain.`
        : `${ocr.reason} The artwork matches the same card.`,
      source: 'both',
      contributions: {
        ocr: ocrPick.confidence,
        art: artPick.confidence,
        artVerified: options.artVerified ?? false,
        conflict: false,
      },
    };
  }

  // Different cards — but that is not automatically a disagreement. Real data
  // contains printings that are the *same picture*: a promo reprint of a base card,
  // and the "Signature" and "Overnumbered" printings of one number, share their
  // reference image exactly. Both recognisers see one card and, unable to separate
  // the alternatives, each picks one by a tie-break; they then name different keys
  // while agreeing completely. Recognising that as a shared answer rather than a
  // conflict is the difference between asking a sensible question ("which of these
  // two printings?") and a nonsensical one ("the number and the picture disagree").
  const ocrAlsoOffersArt = ocr.candidates.some((c) => c.card.key === artPick.card.key);
  const artAlsoOffersOcr = art.candidates.some((c) => c.card.key === ocrPick.card.key);
  if (ocrAlsoOffersArt || artAlsoOffersOcr) {
    const leader: CardMatch = {
      card: ocrPick.card,
      confidence: combineConfidence(ocrPick.confidence, artPick.confidence),
      kind: 'ambiguous',
    };
    return {
      kind: 'ambiguous',
      parsed: ocr.parsed,
      best: leader,
      candidates: mergeCandidates(leader, [ocr.candidates, art.candidates]),
      reason:
        'The collector number and the artwork agree on which card this is, but more ' +
        'than one printing shares it — pick the one you scanned.',
      source: 'both',
      contributions: {
        ocr: ocrPick.confidence,
        art: artPick.confidence,
        artVerified: options.artVerified ?? false,
        conflict: false,
      },
    };
  }

  // A genuine disagreement. Show both and let the user decide: neither recogniser
  // can be arbitrated from the outside, and choosing silently is how a wrong card
  // is filed as if it had been read correctly.
  const ocrLeads = ocrPick.confidence >= artPick.confidence;
  const winning = ocrLeads ? ocrPick : artPick;
  const other = ocrLeads ? artPick : ocrPick;
  const leader: CardMatch = {
    card: winning.card,
    confidence: winning.confidence * CONFLICT_PENALTY,
    kind: 'ambiguous',
  };

  return {
    kind: 'ambiguous',
    parsed: ocr.parsed,
    best: leader,
    candidates: mergeCandidates(leader, [ocr.candidates, art.candidates]),
    reason:
      `Not sure: the collector number reads ${ocrPick.card.id}, but the artwork ` +
      `looks like ${other.card.id}. Pick the card you scanned.`,
    source: 'both',
    contributions: {
      ocr: ocrPick.confidence,
      art: artPick.confidence,
      artVerified: options.artVerified ?? false,
      conflict: true,
    },
  };
}

/**
 * Whether a match is good enough to save without asking the user.
 *
 * The single definition of that rule, used by the scanner screen and unit tested
 * here. Deliberately does *not* consider whether the card is already owned:
 * owning a card must not stop the user scanning another copy of it. The only
 * thing that prevents a double-add is the auto-scan loop's recent-sightings
 * window, which catches a card sitting under the camera.
 */
export function isConfidentMatch(match: MatchResult): boolean {
  if (match.best === null) return false;
  return (
    match.kind === 'exact' ||
    (match.kind === 'fuzzy' && match.best.confidence >= AUTO_ACCEPT_CONFIDENCE)
  );
}

/**
 * Names the recognisers behind a result, for the confirmation sheet's subtitle.
 *
 * The user is being asked to check an answer, and *how* the app reached it is
 * part of judging it: a read from the number and a read from the picture are
 * trusted differently when they turn out to be wrong, and a mismatch between the
 * two is exactly the case where the answer should not be believed at all.
 */
export function describeMatchSource(match: MatchResult): string {
  switch (match.source) {
    case 'both':
      return match.contributions?.conflict === true
        ? 'Number and artwork disagree'
        : 'Number + artwork';
    case 'art':
      return 'Artwork';
    case 'ocr':
      return 'Collector number';
    default:
      return 'No source';
  }
}
