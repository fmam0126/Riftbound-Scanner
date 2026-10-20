/**
 * Tests for recognising a card by its artwork.
 *
 * Two kinds of test live here, and the second is the interesting one:
 *
 *   1. **Behavioural** — the descriptor reacts to a change of brightness the way
 *      it should, hashes round-trip through their stored form, and `matchArt`
 *      turns a score and a lead into the right kind of answer.
 *   2. **Measured accuracy against real cards** — the whole ~1,400-card index is
 *      scored, and the simulated photographs in `fixtures/art-queries.json` are
 *      used to answer the question the feature exists to answer: given a picture
 *      of a card taken under phone-like conditions, how often is it identified?
 *
 * The second kind matters because the descriptor's weights and thresholds are the
 * parts most likely to be wrong, and they cannot be judged by reading the code.
 * The fixture stores signatures, not images: the perturbations were applied to the
 * real artwork at build time by `scripts/build-art-db.ts --queries`, and the test
 * replays the resulting query against the shipped index.
 *
 * What these tests cannot prove: the perturbations are a *model* of a phone
 * camera, so a perfect score means "survives the modelled effects", not "works on
 * every phone". The measurement is still worth having — a descriptor that fails
 * here would certainly fail on a device, and the list of effects in the fixture's
 * `conditions` says exactly which ones were considered.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import rawDb from '../src/data/cards.json' with { type: 'json' };
import rawArt from '../src/data/art.json' with { type: 'json' };
import rawQueries from './fixtures/art-queries.json' with { type: 'json' };

import {
  ART_COLOR_GRID,
  ART_GRAY_SIZE,
  artSimilarity,
  bytesToHex,
  decodeSignature,
  describeArt,
  encodeSignature,
  hexToBytes,
  type ArtPixels,
  type ArtSignatureJson,
} from '../src/logic/artSignature.ts';
import {
  MIN_ART_SIMILARITY,
  NO_ART_VERIFICATION,
  artCandidates,
  buildArtIndex,
  matchArt,
  type ArtVerification,
} from '../src/logic/artMatch.ts';
import { CARD_ASPECT, ART_IN_CARD, ART_IN_RECTIFIED, cardRegionInRectified } from '../src/scan/geometry.ts';
import type { CardDatabase } from '../src/types.ts';

const db = rawDb as unknown as CardDatabase;
const signatures = rawArt.signatures as Record<string, ArtSignatureJson>;
const queries = rawQueries.queries as Array<{
  cardKey: string;
  signature: ArtSignatureJson;
  conditions: Record<string, unknown>;
}>;

const index = buildArtIndex(db, signatures);

/** Builds the pixel buffers `describeArt` takes, from plain functions of x and y. */
function pixels(
  gray: (x: number, y: number) => number,
  color: (x: number, y: number, channel: number) => number = (x, y, channel) =>
    gray(x, y) - channel * 4,
): ArtPixels {
  const grayBytes = new Uint8Array(ART_GRAY_SIZE * ART_GRAY_SIZE);
  for (let y = 0; y < ART_GRAY_SIZE; y += 1) {
    for (let x = 0; x < ART_GRAY_SIZE; x += 1) {
      grayBytes[y * ART_GRAY_SIZE + x] = Math.max(0, Math.min(255, Math.round(gray(x, y))));
    }
  }

  const colorBytes = new Uint8Array(ART_COLOR_GRID * ART_COLOR_GRID * 3);
  for (let y = 0; y < ART_COLOR_GRID; y += 1) {
    for (let x = 0; x < ART_COLOR_GRID; x += 1) {
      for (let channel = 0; channel < 3; channel += 1) {
        colorBytes[(y * ART_COLOR_GRID + x) * 3 + channel] = Math.max(
          0,
          Math.min(255, Math.round(color(x, y, channel))),
        );
      }
    }
  }

  return { gray: grayBytes, color: colorBytes };
}

/** A recognisable, asymmetric pattern: a diagonal ramp with a bright square. */
function pattern(x: number, y: number): number {
  const base = 20 + (x * 3 + y * 5) % 120;
  const inSquare = x > 8 && x < 20 && y > 10 && y < 24 ? 90 : 0;
  return base + inSquare;
}

describe('art signature', () => {
  it('keeps a hash through its stored form', () => {
    const signature = describeArt(pixels(pattern));
    const restored = decodeSignature(encodeSignature(signature));

    assert.deepEqual([...restored.pHash], [...signature.pHash]);
    assert.deepEqual([...restored.dHash], [...signature.dHash]);
    assert.deepEqual([...restored.color], [...signature.color]);
    assert.equal(encodeSignature(signature).p.length, 16);
    assert.equal(encodeSignature(signature).c.length, ART_COLOR_GRID * ART_COLOR_GRID * 3 * 2);
  });

  it('round-trips arbitrary bytes through hex', () => {
    const bytes = Uint8Array.from([0, 1, 15, 16, 127, 128, 200, 255]);
    assert.deepEqual([...hexToBytes(bytesToHex(bytes))], [...bytes]);
    assert.equal(bytesToHex(Uint8Array.from([0xab, 0x01])), 'ab01');
  });

  it('rejects a hex string that is not bytes', () => {
    assert.throws(() => hexToBytes('abc'), /odd length/);
    assert.throws(() => hexToBytes('zz'), /not hex/);
  });

  it('is unchanged by a shift in brightness, which is what the gradient hash is for', () => {
    const original = describeArt(pixels(pattern));
    // A uniform gain and offset, i.e. a different exposure.
    const brighter = describeArt(pixels((x, y) => pattern(x, y) * 1.15 + 10));

    assert.equal(artSimilarity(original, brighter).dHamming, 0);
    assert.ok(artSimilarity(original, brighter).score > 0.95);
  });

  it('separates two different pictures', () => {
    const a = describeArt(pixels(pattern));
    const b = describeArt(pixels((x, y) => 200 - pattern(x, y)));

    assert.ok(artSimilarity(a, b).score < 0.75, 'an inverted picture should not look similar');
  });

  it('sees a palette change the grayscale components cannot', () => {
    const warm = describeArt(pixels(pattern, (x, y, channel) => pattern(x, y) * [1.2, 1, 0.8][channel]!));
    const cool = describeArt(pixels(pattern, (x, y, channel) => pattern(x, y) * [0.8, 1, 1.2][channel]!));
    const same = describeArt(pixels(pattern, (x, y, channel) => pattern(x, y) * [1, 1, 1][channel]!));

    // The luma is identical, so only the colour bytes can distinguish these.
    assert.equal(artSimilarity(warm, cool).dHamming, 0);
    assert.equal(artSimilarity(warm, cool).pHamming, 0);
    assert.ok(
      artSimilarity(warm, cool).colorError > artSimilarity(warm, same).colorError,
      'a warm and a cool rendition must differ in the colour grid',
    );
  });

  it('refuses pixel buffers of the wrong size', () => {
    assert.throws(
      () => describeArt({ gray: new Uint8Array(4), color: new Uint8Array(48) }),
      /grayscale bytes/,
    );
    assert.throws(
      () => describeArt({ gray: new Uint8Array(ART_GRAY_SIZE * ART_GRAY_SIZE), color: new Uint8Array(3) }),
      /colour bytes/,
    );
  });
});

describe('artwork region', () => {
  it('is a landscape panel in the top half of the card', () => {
    assert.ok(ART_IN_CARD.y > 0, 'the art does not start at the very top edge');
    assert.ok(
      ART_IN_CARD.y + ART_IN_CARD.height < 0.575,
      'the art must stop short of the type bar, which is shared between cards',
    );
    assert.ok(ART_IN_CARD.x > 0 && ART_IN_CARD.x + ART_IN_CARD.width < 1);
  });

  it('accounts for the ring of background the rectifier adds', () => {
    const rectified = ART_IN_RECTIFIED;
    assert.equal(cardRegionInRectified({ x: 0, y: 0, width: 1, height: 1 }).x > 0, true);
    assert.ok(rectified.x > ART_IN_CARD.x, 'the card starts inside the rectified image');
    assert.ok(
      Math.abs(rectified.width - ART_IN_CARD.width) < 0.02,
      'and the shift is a fraction of a percent, not a rescale',
    );
    // The panel is landscape: wider than it is tall once the card's own 63:88
    // proportions are taken out of the fractions.
    const aspect = rectified.width / (rectified.height / CARD_ASPECT);
    assert.ok(aspect > 1.2 && aspect < 1.4, `art panel should be landscape, got ${aspect}`);
  });
});

describe('the card database by artwork', () => {
  it('has an index covering the cards that have a signature', () => {
    assert.ok(index.entries.length > 1000, `expected a full index, got ${index.entries.length}`);
    assert.equal(
      index.entries.length,
      db.cards.filter((card) => signatures[card.key] !== undefined).length,
    );
  });

  it('gives every indexed card a signature of the right shape', () => {
    for (const entry of index.entries) {
      assert.equal(entry.signature.pHash.length, 8, entry.card.key);
      assert.equal(entry.signature.dHash.length, 8, entry.card.key);
      assert.equal(entry.signature.color.length, ART_COLOR_GRID * ART_COLOR_GRID * 3, entry.card.key);
    }
  });

  /**
   * The property the whole feature rests on: a card's artwork has to be closer to
   * itself than to any other card's — with one real exception. TCGplayer publishes
   * the *same picture* for some pairs (a promo reprint of a base card, and the
   * "Signature" and "Overnumbered" printings of one number), so those pairs have
   * byte-identical signatures and no image matcher can separate them. Naming the
   * other one of such a pair is not a failure; naming an unrelated card is.
   */
  it('identifies every card from its own artwork alone', () => {
    const byKey = new Map(index.entries.map((entry) => [entry.card.key, entry]));
    const sharesArtwork = (a: string, b: string): boolean => {
      const left = byKey.get(a);
      const right = byKey.get(b);
      if (left === undefined || right === undefined) return false;
      return (
        bytesToHex(left.signature.pHash) === bytesToHex(right.signature.pHash) &&
        bytesToHex(left.signature.dHash) === bytesToHex(right.signature.dHash) &&
        bytesToHex(left.signature.color) === bytesToHex(right.signature.color)
      );
    };

    const failures: string[] = [];
    let shared = 0;
    for (const entry of index.entries) {
      const leader = matchArt(index, entry.signature).best;
      if (leader === null) {
        failures.push(`${entry.card.key} -> nothing`);
        continue;
      }
      if (leader.card.key === entry.card.key) continue;
      if (sharesArtwork(entry.card.key, leader.card.key)) {
        shared += 1;
        continue;
      }
      failures.push(`${entry.card.key} -> ${leader.card.key}`);
    }

    console.log(
      `      self-identification: ${index.entries.length - failures.length}/${index.entries.length}` +
        ` (${shared} cards share an artwork with another printing)`,
    );
    assert.deepEqual(failures.slice(0, 10), [], `${failures.length} cards are not self-identifying`);
  });

  it('only ever confuses cards whose artwork is the same picture', () => {
    const byKey = new Map(index.entries.map((entry) => [entry.card.key, entry]));
    const collisions: string[] = [];
    for (const entry of index.entries) {
      const ranked = artCandidates(index, entry.signature, 6);
      const leader = ranked[0];
      if (leader === undefined || leader.card.key === entry.card.key) continue;

      const other = byKey.get(leader.card.key);
      const identical =
        other !== undefined &&
        bytesToHex(other.signature.pHash) === bytesToHex(entry.signature.pHash) &&
        bytesToHex(other.signature.dHash) === bytesToHex(entry.signature.dHash);
      if (!identical) collisions.push(`${entry.card.key} vs ${leader.card.key}`);
    }
    assert.deepEqual(collisions.slice(0, 10), []);
  });

  /**
   * When two cards really do share their artwork, the app must ask rather than
   * pick. This is the same rule OCR already applies to printings that share a
   * number, and it is what keeps an unresolvable tie from becoming a silent wrong
   * entry in the collection.
   */
  it('asks which printing when two cards share one artwork', () => {
    const byKey = new Map(index.entries.map((entry) => [entry.card.key, entry]));
    const pair = index.entries.find((entry) => {
      const leader = artCandidates(index, entry.signature, 2)[0];
      if (leader === undefined || leader.card.key === entry.card.key) return false;
      const other = byKey.get(leader.card.key);
      return (
        other !== undefined &&
        bytesToHex(other.signature.pHash) === bytesToHex(entry.signature.pHash)
      );
    });
    assert.ok(pair, 'expected at least one pair of cards to share an artwork');

    const result = matchArt(index, pair.signature);
    assert.equal(result.kind, 'ambiguous');
    assert.ok(
      result.candidates.length >= 2,
      'both printings must be offered so the user can choose',
    );
  });
});

describe('a simulated scan', () => {
  /** Score every simulated photograph and report where the right card came. */
  function measure(): { top1: number; top5: number; sizes: number[]; meanScore: number } {
    let top1 = 0;
    let top5 = 0;
    let scoreSum = 0;
    const sizes: number[] = [];

    for (const query of queries) {
      const querySignature = decodeSignature(query.signature);
      const ranked = artCandidates(index, querySignature, 6);
      sizes.push(ranked.length);
      if (ranked.length === 0) continue;
      scoreSum += (ranked[0] as { similarity: number }).similarity;
      const rank = ranked.findIndex((candidate) => candidate.card.key === query.cardKey);
      if (rank === 0) top1 += 1;
      if (rank >= 0 && rank < 5) top5 += 1;
    }

    return {
      top1: top1 / queries.length,
      top5: top5 / queries.length,
      sizes,
      meanScore: scoreSum / queries.length,
    };
  }

  it('identifies the card it is a photograph of', () => {
    const { top1, top5, meanScore } = measure();

    // The thresholds are deliberately below the measured rate rather than equal to
    // it, so a marginal change of weights shows up as a failure without making the
    // suite flaky. Reported either way, because the number is the point.
    console.log(
      `      simulated scans: top-1 ${(top1 * 100).toFixed(1)}%, ` +
        `top-5 ${(top5 * 100).toFixed(1)}%, mean leader score ${meanScore.toFixed(3)}`,
    );

    assert.ok(queries.length >= 40, `expected a useful fixture, got ${queries.length}`);
    assert.ok(top1 >= 0.9, `top-1 accuracy was ${(top1 * 100).toFixed(1)}%`);
    assert.ok(top5 >= 0.97, `top-5 accuracy was ${(top5 * 100).toFixed(1)}%`);
  });

  it('keeps the shortlist short enough to hand to a keypoint pass', () => {
    for (const size of measure().sizes) {
      assert.ok(size <= 6, `a shortlist of ${size} is more than the UI can show`);
    }
  });

  it('still finds the card when the scan is unverified', () => {
    // Without reference images there is no second opinion, so the match may not be
    // certain but it must still name the right card most of the time.
    let correct = 0;
    for (const query of queries) {
      const result = matchArt(index, decodeSignature(query.signature), NO_ART_VERIFICATION);
      if (result.best?.card.key === query.cardKey) correct += 1;
    }
    assert.ok(correct / queries.length >= 0.9, `unverified top-1 was ${correct}/${queries.length}`);
  });
});

describe('matchArt', () => {
  const entry = index.entries[0]!;

  it('is certain when the keypoint pass confirms the leader', () => {
    const verification: ArtVerification = {
      available: true,
      confirmedKey: entry.card.key,
      confirmedStrength: 0.8,
      contradicted: false,
      detail: '12/14 matched',
    };
    const result = matchArt(index, entry.signature, verification);

    assert.equal(result.kind, 'exact');
    assert.equal(result.best?.card.key, entry.card.key);
    // Not necessarily 1: the entry chosen here has a near-identical neighbour
    // (another printing of the same artwork), and a match with a card that close
    // behind it should not claim certainty however good the keypoint pass was.
    assert.ok(
      (result.best?.confidence ?? 0) > 0.9,
      `confirmed match scored ${result.best?.confidence}`,
    );
    assert.equal(result.source, 'art');
    assert.equal(result.parsed, null);
  });

  it('asks when the keypoint pass contradicts the signature', () => {
    const result = matchArt(index, entry.signature, {
      available: true,
      confirmedKey: index.entries[1]!.card.key,
      confirmedStrength: 0.9,
      contradicted: true,
      detail: 'pointed at another card',
    });

    assert.equal(result.kind, 'ambiguous');
    assert.ok((result.best?.confidence ?? 1) < 0.6, 'a contradiction must not look confident');
  });

  it('never claims certainty without a keypoint pass', () => {
    let best = 0;
    for (const query of queries) {
      const result = matchArt(index, decodeSignature(query.signature), NO_ART_VERIFICATION);
      best = Math.max(best, result.best?.confidence ?? 0);
    }
    assert.ok(best <= 0.9, `unverified confidence reached ${best}`);
  });

  it('reports nothing when the artwork resembles no card', () => {
    const noise = describeArt(pixels((x, y) => ((x * 7 + y * 3) % 5) * 50));
    const result = matchArt(index, noise);

    // Either it declines outright, or it offers a card without confidence; what it
    // must not do is claim certainty from a picture of nothing.
    if (result.best !== null) {
      assert.notEqual(result.kind, 'exact');
      assert.ok(result.best.confidence < 0.7);
    } else {
      assert.equal(result.kind, 'none');
      assert.equal(result.candidates.length, 0);
    }
  });

  it('keeps its floor below the weakest real match', () => {
    // Guards the shortlist: raising MIN_ART_SIMILARITY is how a card silently
    // becomes unrecognisable, so the weakest genuine match is measured.
    let weakest = 1;
    for (const entryPoint of index.entries.slice(0, 400)) {
      const ranked = artCandidates(index, entryPoint.signature, 6);
      weakest = Math.min(weakest, ranked[0]?.similarity ?? 0);
    }
    assert.ok(
      weakest > MIN_ART_SIMILARITY,
      `the weakest true match scores ${weakest.toFixed(3)}, at the floor of ${MIN_ART_SIMILARITY}`,
    );
  });
});

describe('signature sizes', () => {
  it('stays small enough to ship for every card', () => {
    const json = JSON.stringify(encodeSignature(describeArt(pixels(pattern))));
    assert.ok(json.length < 200, `a stored signature is ${json.length} characters`);
  });
});
