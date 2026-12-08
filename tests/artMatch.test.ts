/**
 * Turning the art server's ranking into a match.
 *
 * The server only ranks; everything that decides what a ranking *means* is here
 * and pure, so it is tested against the real card database with hand-written
 * server responses. The responses use the shapes the server's evaluation report
 * (`server/data/art-index-report.json`) measured: the right card well above the
 * floor with a clear lead, a near miss, two printings with one picture, and a
 * picture that is no card at all.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import rawDb from '../src/data/cards.json' with { type: 'json' };

import {
  ART_AMBIGUITY_EPSILON,
  DECISIVE_ART_MARGIN,
  EXACT_ART_SIMILARITY,
  MIN_ART_SIMILARITY,
  artConfidence,
  buildArtCardLookup,
  matchArt,
  parseArtServerResponse,
  type ArtServerResponse,
} from '../src/logic/artMatch.ts';
import { fuseMatches, isConfidentMatch } from '../src/logic/confidence.ts';
import { ART_IN_CARD } from '../src/scan/geometry.ts';
import type { CardDatabase } from '../src/types.ts';

const db = rawDb as unknown as CardDatabase;
const cards = buildArtCardLookup(db);

function response(...candidates: Array<[string, number]>): ArtServerResponse {
  return {
    model: 'google/embeddinggemma-2',
    dims: 256,
    durationMs: 40,
    candidates: candidates.map(([key, similarity]) => ({ key, similarity })),
  };
}

describe('the art server response', () => {
  it('is accepted in the shape the server sends', () => {
    const parsed = parseArtServerResponse({
      model: 'google/embeddinggemma-2',
      dims: 256,
      durationMs: 41,
      candidates: [{ key: 'OGN-010', similarity: 0.97 }],
    });

    assert.deepEqual(parsed?.candidates, [{ key: 'OGN-010', similarity: 0.97 }]);
    assert.equal(parsed?.dims, 256);
  });

  it('is refused when it is not that shape, rather than trusted', () => {
    assert.equal(parseArtServerResponse(null), null);
    assert.equal(parseArtServerResponse({ candidates: 'OGN-010' }), null);
    assert.equal(parseArtServerResponse({ candidates: [{ key: 'OGN-010' }] }), null);
    assert.equal(parseArtServerResponse({ candidates: [{ key: 'OGN-010', similarity: Number.NaN }] }), null);
  });
});

describe('matchArt', () => {
  it('saves a card whose picture is a near-duplicate with nothing else close', () => {
    const result = matchArt(cards, response(['OGN-010', 0.985], ['OGN-011', 0.82], ['SFD-001', 0.8]));

    assert.equal(result.source, 'art');
    assert.equal(result.kind, 'exact');
    assert.equal(result.best?.card.key, 'OGN-010');
    assert.equal(isConfidentMatch(result), true);
    assert.equal(result.parsed, null, 'no text was read');
  });

  it('never claims certainty on the artwork alone', () => {
    const result = matchArt(cards, response(['OGN-010', 1], ['OGN-011', 0.5]));

    assert.ok((result.best?.confidence ?? 1) < 1);
  });

  it('accepts a clear lead below near-duplicate similarity as a corrected match', () => {
    const result = matchArt(cards, response(['OGN-010', 0.95], ['OGN-011', 0.9]));

    assert.equal(result.kind, 'fuzzy');
    assert.ok(result.best !== null && result.best.confidence >= 0.7, `scored ${result.best?.confidence}`);
    assert.equal(isConfidentMatch(result), true);
  });

  it('asks when another card comes close to the leader', () => {
    // The report's misses look like this: a near-identical printing a hair ahead.
    const result = matchArt(cards, response(['OGN-010', 0.975], ['OGN-011', 0.96], ['SFD-001', 0.9]));

    assert.equal(isConfidentMatch(result), false, 'the artwork alone must not save it');
    assert.ok((result.best?.confidence ?? 1) < 0.7);
    assert.deepEqual(
      result.candidates.map((c) => c.card.key),
      ['OGN-010', 'OGN-011'],
      'the near miss is offered, the distant card is not',
    );
  });

  it('asks which printing when two cards share one picture', () => {
    // TCGplayer publishes the identical image for some reprints, which embed
    // identically and tie exactly.
    const result = matchArt(cards, response(['OGN-010', 0.97], ['OGN-011', 0.97 - ART_AMBIGUITY_EPSILON / 2]));

    assert.equal(result.kind, 'ambiguous');
    assert.match(result.reason, /more than one printing/);
    assert.equal(result.candidates.length, 2);
  });

  it('reports nothing when the artwork resembles no card', () => {
    const result = matchArt(cards, response(['OGN-010', MIN_ART_SIMILARITY - 0.01], ['OGN-011', 0.6]));

    assert.equal(result.kind, 'none');
    assert.equal(result.best, null);
  });

  it('drops cards the app does not know, and orders what is left', () => {
    const result = matchArt(cards, response(['NOT-A-CARD', 0.99], ['OGN-011', 0.93], ['OGN-010', 0.95]));

    assert.equal(result.best?.card.key, 'OGN-010');
    assert.ok(!result.candidates.some((c) => c.card.key === 'NOT-A-CARD'));
  });

  it('reports nothing for an empty ranking', () => {
    assert.equal(matchArt(cards, response()).kind, 'none');
  });
});

describe('artwork confidence', () => {
  it('rises with similarity and with the lead over the runner-up', () => {
    assert.ok(artConfidence(0.97, 0.9) > artConfidence(0.9, 0.83));
    assert.ok(artConfidence(0.97, 0.9) > artConfidence(0.97, 0.95));
  });

  it('stops improving once the lead is decisive', () => {
    assert.equal(artConfidence(0.96, 0.96 - DECISIVE_ART_MARGIN), artConfidence(0.96, 0.5));
  });

  it('only calls a match exact above the near-duplicate threshold', () => {
    const below = matchArt(cards, response(['OGN-010', EXACT_ART_SIMILARITY - 0.01], ['OGN-011', 0.88]));
    assert.equal(below.kind, 'fuzzy');
  });
});

describe('fused with the collector number', () => {
  it('compounds a number and a picture that agree', () => {
    const art = matchArt(cards, response(['OGN-010', 0.95], ['OGN-011', 0.9]));
    const ocr = matchArt(cards, response(['OGN-010', 0.93], ['OGN-011', 0.86]));
    const fused = fuseMatches({ ...ocr, source: 'ocr' }, art);

    assert.equal(fused.source, 'both');
    assert.ok((fused.best?.confidence ?? 0) > (art.best?.confidence ?? 0));
  });

  it('still counts a close call as evidence when the number agrees', () => {
    const art = matchArt(cards, response(['OGN-010', 0.975], ['OGN-011', 0.96]));
    const ocr = matchArt(cards, response(['OGN-010', 0.99], ['OGN-011', 0.8]));
    const fused = fuseMatches({ ...ocr, source: 'ocr', kind: 'fuzzy', best: ocr.best && { ...ocr.best, confidence: 0.6 } }, art);

    assert.equal(fused.source, 'both');
    assert.equal(fused.best?.card.key, 'OGN-010');
    assert.equal(isConfidentMatch(fused), true, `fused to ${fused.best?.confidence}`);
  });

  it('turns a picture that names a different card into a question', () => {
    const art = matchArt(cards, response(['SFD-001', 0.98], ['OGN-011', 0.7]));
    const ocr = matchArt(cards, response(['OGN-010', 0.98], ['OGN-011', 0.7]));
    const fused = fuseMatches({ ...ocr, source: 'ocr', kind: 'exact' }, art);

    assert.equal(fused.kind, 'ambiguous');
    assert.equal(fused.contributions?.conflict, true);
  });
});

describe('the artwork region shared with the server', () => {
  it('is the same panel the server crops from its reference images', () => {
    // The phone crops the art panel out of the scanned card; the server cropped
    // the same panel out of every reference card when it built its index. If the
    // two drift apart they compare different parts of the card.
    const settings = JSON.parse(
      readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../server/src/RiftboundArt.Server/appsettings.json'), 'utf8'),
    ) as { ArtServer: { ArtRegionInCard: { X: number; Y: number; Width: number; Height: number } } };
    const region = settings.ArtServer.ArtRegionInCard;

    assert.deepEqual(
      { x: region.X, y: region.Y, width: region.Width, height: region.Height },
      { ...ART_IN_CARD },
    );
  });
});
