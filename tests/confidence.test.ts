/**
 * Tests for combining the two recognisers into one answer.
 *
 * This is the arithmetic that decides whether a scan is saved silently or shown to
 * the user, so it is tested directly rather than only observed on a device. The
 * fixtures are synthetic {@link MatchResult}s because the rule is about *evidence*,
 * not about pixels: what matters is that two readings agreeing really does produce
 * a higher number than either alone, that disagreeing never resolves itself, and
 * that a match with one recogniser behind it is left exactly as it was.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  CONFLICT_PENALTY,
  combineConfidence,
  fuseMatches,
  isConfidentMatch,
} from '../src/logic/confidence.ts';
import type { CardMatch, CardRecord, MatchKind, MatchResult } from '../src/types.ts';

/** A card stub: only the key matters to the fusion rules. */
function card(key: string): CardRecord {
  return {
    setCode: key.split('-')[0] ?? 'OGN',
    prefix: '',
    number: key.split('-')[1] ?? '001',
    variant: '',
    id: key,
    key,
    name: key,
    printingName: key,
    rarity: null,
    cardType: null,
    domain: null,
    tags: [],
    energyCost: null,
    powerCost: null,
    might: null,
    description: null,
    flavorText: null,
    setTotal: null,
    imageUrl: null,
    productId: 1,
  };
}

function match(
  keys: string[],
  kind: MatchKind,
  confidence: number,
  source: MatchResult['source'] = undefined,
): MatchResult {
  const candidates: CardMatch[] = keys.map((key) => ({ card: card(key), confidence, kind }));
  return {
    kind,
    parsed: null,
    best: candidates[0] ?? null,
    candidates,
    reason: `read as ${keys[0]}`,
    ...(source === undefined ? {} : { source }),
  };
}

describe('combineConfidence', () => {
  it('treats two witnesses as independent evidence', () => {
    // 1 - (1-0.8)(1-0.85) = 0.97, i.e. better than either reading alone.
    assert.ok(Math.abs(combineConfidence(0.8, 0.85) - 0.97) < 1e-9);
    assert.ok(combineConfidence(0.8, 0.85) > 0.85);
  });

  it('is not improved by a certain reading, and never exceeds one', () => {
    assert.equal(combineConfidence(1, 0.4), 1);
    assert.equal(combineConfidence(0.9, 0.9) < 1, true);
    assert.equal(combineConfidence(2, 2), 1);
    assert.equal(combineConfidence(-1, 0.5), 0.5);
  });
});

describe('fuseMatches', () => {
  it('returns the OCR result untouched when there is no artwork', () => {
    const ocr = match(['OGN-010'], 'fuzzy', 0.62);
    const fused = fuseMatches(ocr, null);

    assert.equal(fused.kind, 'fuzzy');
    assert.equal(fused.reason, ocr.reason, 'the OCR explanation must survive verbatim');
    assert.equal(fused.best?.confidence, 0.62, 'one witness is not made more confident');
    assert.equal(fused.source, 'ocr');
    assert.deepEqual(fused.contributions, {
      ocr: 0.62,
      art: null,
      artVerified: false,
      conflict: false,
    });
  });

  it('returns the artwork result when OCR read nothing', () => {
    const art = match(['OGN-010'], 'fuzzy', 0.71, 'art');
    const fused = fuseMatches(null, art);

    assert.equal(fused.source, 'art');
    assert.equal(fused.best?.confidence, 0.71);
    assert.equal(fused.contributions?.ocr, null);
  });

  it('reports no card when neither recogniser found one', () => {
    const fused = fuseMatches(match([], 'none', 0), null);

    assert.equal(fused.kind, 'none');
    assert.equal(fused.best, null);
    assert.equal(fused.source, 'ocr');
  });

  it('compounds agreement between the two recognisers', () => {
    const fused = fuseMatches(
      match(['OGN-010'], 'fuzzy', 0.8),
      match(['OGN-010'], 'fuzzy', 0.85, 'art'),
      { artVerified: true },
    );

    assert.equal(fused.source, 'both');
    assert.equal(fused.best?.card.key, 'OGN-010');
    assert.ok((fused.best?.confidence ?? 0) > 0.95, `agreement scored ${fused.best?.confidence}`);
    // `kind` describes *how* the card was reached, not how sure the app is: both
    // readings needed correction, so the match is a corrected one however strongly
    // the two agree. What the agreement buys is the number, and the number is now
    // well clear of the threshold that saves without asking.
    assert.equal(fused.kind, 'fuzzy');
    assert.equal(isConfidentMatch(fused), true);
    assert.equal(fused.contributions?.artVerified, true);
    assert.match(fused.reason, /artwork agrees/i);
  });

  it('keeps an exact read exact when the artwork corroborates it', () => {
    const fused = fuseMatches(
      match(['OGN-010'], 'exact', 1),
      match(['OGN-010'], 'fuzzy', 0.8, 'art'),
    );

    assert.equal(fused.kind, 'exact');
    assert.equal(fused.best?.confidence, 1);
    assert.equal(isConfidentMatch(fused), true);
  });

  it('keeps an unresolved tie a tie even when both agree on the candidates', () => {
    const fused = fuseMatches(
      match(['OGN-007', 'OGN-007a'], 'ambiguous', 0.9),
      match(['OGN-007', 'OGN-007a'], 'ambiguous', 0.9, 'art'),
    );

    assert.equal(fused.kind, 'ambiguous');
    assert.equal(fused.candidates.length, 2);
  });

  it('asks rather than choosing when the two recognisers disagree', () => {
    const fused = fuseMatches(
      match(['OGN-010'], 'exact', 1),
      match(['SFD-044'], 'exact', 1, 'art'),
    );

    assert.equal(fused.kind, 'ambiguous');
    assert.equal(fused.contributions?.conflict, true);
    assert.equal(fused.best?.confidence, 1 * CONFLICT_PENALTY);
    assert.deepEqual(
      fused.candidates.map((candidate) => candidate.card.key).sort(),
      ['OGN-010', 'SFD-044'],
      'both readings must be offered',
    );
    assert.match(fused.reason, /OGN-010/);
    assert.match(fused.reason, /SFD-044/);
  });

  it('reads a shared artwork as one answer, not a conflict', () => {
    // The real case: promo reprints and the Signature/Overnumbered printings share
    // their reference image, so each recogniser picks one of the pair by a
    // tie-break and they name different keys while agreeing.
    const fused = fuseMatches(
      match(['OPP-052', 'OGN-052'], 'ambiguous', 0.55),
      match(['OGN-052', 'OPP-052'], 'ambiguous', 0.55, 'art'),
    );

    assert.equal(fused.kind, 'ambiguous');
    assert.equal(fused.contributions?.conflict, false, 'this is not a disagreement');
    assert.match(fused.reason, /more than one printing shares it/i);
    assert.ok(
      (fused.best?.confidence ?? 0) > 0.55,
      'agreement is still evidence, even about a tie',
    );
  });

  it('is not confident about anything that needs a decision', () => {
    const conflicts = fuseMatches(match(['OGN-010'], 'exact', 1), match(['SFD-044'], 'fuzzy', 0.8, 'art'));
    const ties = fuseMatches(
      match(['OGN-007', 'OGN-007a'], 'ambiguous', 0.99),
      match(['OGN-007', 'OGN-007a'], 'ambiguous', 0.99, 'art'),
    );

    assert.equal(isConfidentMatch(conflicts), false);
    assert.equal(isConfidentMatch(ties), false);
  });
});

describe('isConfidentMatch', () => {
  it('saves an exact read', () => {
    assert.equal(isConfidentMatch(match(['OGN-010'], 'exact', 1)), true);
  });

  it('saves a corrected read only above the threshold', () => {
    assert.equal(isConfidentMatch(match(['OGN-010'], 'fuzzy', 0.75)), true);
    assert.equal(isConfidentMatch(match(['OGN-010'], 'fuzzy', 0.69)), false);
  });

  it('never saves nothing', () => {
    assert.equal(isConfidentMatch(match([], 'none', 0)), false);
  });
});
