# Riftbound Scanner

A React Native (Expo) app for scanning **Riftbound: League of Legends TCG** cards
with your phone camera and tracking what you own.

Point the camera at the collector number printed at the bottom-left of a card
(`OGN-010`, `SFD-001`, …) and the app identifies the card and marks it as owned.
Everything runs on-device — no images or text are ever uploaded.

---

## How it works

### 1. Reading the number

A real card prints its identifier in the bottom-left corner as
`OGN - 160/298`: set code, collector number, then the set total. TCGplayer stores
the same number in its `Number` field, so the two line up. The `/298` half is the
set size, carries no identifying information, and is present on every card — so
the parser tolerates it rather than treating it as noise
(`SET_TOTAL_SUFFIX` in `src/logic/parseOcr.ts`).

The user holds the **whole card** inside an outline that is itself card-shaped
(63 × 88 mm). They never have to aim at the number. The outline is how the user
aims; the card itself is what gets cropped, because the app finds it first (see
below) rather than trusting the outline to be where the card is.

A scan then runs these passes (`src/scan/ocr.ts`), stopping at the first usable
result:

1. **`label`** — the bottom-left strip of the card, where the number is printed.
   Cleanest input, so it runs first and is usually the only pass needed.
2. **`card`** — the whole card. Recovers a blurred or glared label by giving the
   matcher the card's *name* too, which is far more text to work with.
3. **`frame`** — the uncropped photo, as a last resort when no card could be
   found *and* the outline was misaligned, so nothing is known about where the
   card is.

Cropping is what makes this accurate: full-frame OCR returns the name, rules
text, flavour text and type line, all of which is noise around a six-character
identifier. The matcher tolerates the rest.

The label strip is a fixed fraction of the card — 74% of its width, starting at
84% of its height — because the number is always printed in the same place. The
strip deliberately overshoots the card's left edge, because clipping the leading
characters of the set code (`0GN` for `OGN`) costs a whole confidence tier, and
the crop is clamped to the image so overshooting is free. The fractions live in
`src/scan/geometry.ts`, free of native imports so they can be unit tested.

### 1a. Finding the card

Before anything is read, **OpenCV finds the card in the frame and straightens
it** (`src/scan/cardDetect.ts`). This is what the first two passes above read
from, and it is why a card can be held crooked, slightly small, or half out of the
outline and still scan.

The pipeline is OpenCV's document-scanner recipe, in its usual order:

| Step | Why |
| --- | --- |
| `cvtColor` + `GaussianBlur` | Work on intensity, and drop sensor noise and card-art texture before looking for edges. |
| `Canny` | The card's border against its background is the strongest edge in the frame, and Canny works by gradient, so it behaves the same on a bright table and a dark one. |
| `dilate` | A Canny edge is one pixel wide and breaks where a border is soft; thickening it closes those gaps so the border traces as one loop. |
| `findContours` + `approxPolyDP` | Turn each loop into a polygon, and keep the ones that are four-sided. |
| `getPerspectiveTransform` + `warpPerspective` | Map the winning corners onto a rectangle of the card's true proportions, undoing the perspective the camera added. |

Choosing between the four-sided candidates is the part worth testing, so it lives
in `src/scan/quad.ts`, pure and unit tested: each candidate is scored on **size**
(the card is the thing the camera is pointed at) and **shape** (rectangularity
multiplied by how close its proportions are to a card's). Shape is the half that
cannot be faked by being large, which is what keeps a shelf edge or a doorway from
winning. A candidate that cannot be a card — concave, tilted near 45°, or lying on
its side — is refused outright, and so is anything scoring below `MIN_CARD_SCORE`.
Refusing is deliberate and cheap: the crop falls back to the outline, which is
what the app did before it could find cards at all, whereas a *wrong* crop sends
the text recogniser somewhere the number is not printed.

**Why contour detection rather than a trained model.** Issue #1 suggested YOLOv8-nano,
and for this problem the classical approach is the better tool. A card is a
high-contrast quadrilateral with fixed, known proportions (63 × 88 mm); the only
things that vary are where it sits in the frame and how it is tilted, and that is
exactly what contours and a four-point transform measure directly. There is no
model to ship, no training data, no inference cost per frame, and no result that
can only be explained after the fact. A detector such as YOLOv8-nano answers a
harder question — *what kind of object is this* — which this app never has to ask,
because there is exactly one kind of object in front of the camera and its
geometry is already known.

The rectified card is written to the app's cache as a PNG (lossless, because the
next thing that happens to it is text recognition on a small high-contrast number)
and shown as a thumbnail next to the diagnostics line under the shutter button. A
couple of previous crops are kept and older ones pruned on every scan, since Auto
produces one every 1.8 seconds. The rectified card is handed back to the caller in
`OcrOutcome.card`, along with the corners it was found at — and it is what the
artwork recogniser reads in section 2a below, which is why that recogniser needs no
OCR and no second pass over the frame.

Detection needs the native OpenCV module, so a development build made before it
was added reports `card unavailable: OpenCV is not in this build` and quietly uses
the outline crop instead. Rebuild with `npx expo run:android` to turn it on.

### 1b. Scanning continuously

**Auto is off at startup.** The scanner never begins capturing until you ask it
to, so opening the app is quiet. Turn on **Auto** and a scan runs every 1.8 s
while the scanner tab is focused, so a card just has to be held in the outline.
The setting is not persisted — every launch starts with it off again.

Two rules keep the loop safe:

- **One capture at a time.** The loop schedules its next tick only after the
  previous pass resolves, so a slow OCR pass cannot cause overlapping captures.
  The **Scan** button runs through the same lock, so a tap during a timer tick
  cannot put two camera captures in flight at once. A pass already running when
  Auto is switched off is discarded rather than acted on.
- **A card is not counted twice.** The last **3 distinct cards** seen are
  remembered, and a repeat is acknowledged but not added. Without this a card
  resting under the camera would be added several times a second.

The window is measured in *cards*, not seconds. It advances when a **different**
card is seen — a repeat keeps its place rather than refreshing — so a card held
under the camera stays inside the window and is never re-added, while showing
three other cards in between pushes it out and lets you scan another copy. That
is the point: **owning a card never stops you scanning more of it.** The only
thing suppressed is the same card being seen again immediately.

Remembering the last few cards rather than only the most recent one matters
because a card swept past the camera can flicker between two readings; with a
single-entry window that flicker would make the real card count twice.

Both the decision (`isDuplicateSighting`) and the bookkeeping (`recordSighting`)
are pure functions, so the policy is unit tested rather than only observable
against a live camera — including the sequence for scanning three copies.

The loop pauses while the confirmation sheet is open or the tab is backgrounded.
The **Scan** button works at any time as an immediate retry, and Undo clears the
window so a card can be re-scanned immediately after being removed.

### 2. Matching a messy read

OCR on a 3-character code and a 3-digit number is unreliable, so the matcher
models the errors instead of hoping for clean input. `src/logic/normalize.ts`
encodes the glyph pairs ML Kit actually confuses:

```
0 <-> O <-> Q <-> D      1 <-> I <-> L      5 <-> S      8 <-> B
2 <-> Z                  6 <-> G            7 <-> T      4 <-> A
```

That makes reads like `0GN O1O` resolve to `OGN-010`, while `XGN 010` is still
rejected as a genuinely different set.

The matcher (`src/logic/match.ts`) is strict about what it *won't* guess:

- The **set code** may be corrected by confusions only. One genuinely wrong
  letter is enough to reject the candidate.
- The **number** must match exactly, or differ by a single digit **in the units
  place**. This is deliberate: treating any one-digit difference as a misread let
  `998` "match" `198` and `744` "match" `144`, which would silently file the wrong
  card. A wrong tens or hundreds digit moves the number too far to be a misread.
- **Printing prefixes matter** (`T01` is not `001`), which is what keeps promo
  reprints from colliding with their base cards.
- Confidence is derived from how much had to be corrected, and a **confidence of
  exactly 1 is reserved for a read that needed no correction at all**.

### 2a. Recognising the card by its artwork

The collector number is six characters printed small in one corner of the card. It
is the app's weakest link: a glare across the label, a thumb over it, or one
glyph misread is the difference between a scan and a failure. The artwork is the
opposite problem — a large, high-contrast picture that is different for almost
every card — so it is read as a **second, independent opinion**, and the two are
combined (section 2b).

**Why this works here and not in general.** This is not image search. The card has
already been found and *rectified*, so the query and the reference describe the
same view of the same object: upright, cropped to the card's edge, in the card's
true proportions. The region of a card that holds the artwork is therefore a fixed
fraction of the image, and a fixed fraction means the two can be compared
pixel-for-pixel rather than searched for.

**Stage 1 — the whole picture, as 145 characters.** The artwork panel is reduced
to a 32×32 luma image and a 4×4 colour grid, and described by three things
(`src/logic/artSignature.ts`):

| Component | What it sees | What it survives |
| --- | --- | --- |
| **pHash** | Low-frequency DCT of the luma, thresholded at the median | Noise, JPEG ringing, slight focus error |
| **dHash** | The sign of the brightness step between adjacent pixels | Any change of exposure or contrast |
| **Colour grid** | Mean colour per cell, normalised per channel | The camera's white balance (by construction) |

The three are combined into one 0–1 similarity, and scoring every card in the
database costs one pass over ~64 hash bytes and 48 colour bytes each — under a
millisecond in JavaScript, so there is no index and no shortlist data structure.
The stored form is 145 hex characters per card, ~200 KB for the whole database.

**Stage 2 — the local details.** A global description summarises, and two
printings that share a picture summarise the same way. So the best few cards from
stage 1 are checked with **ORB keypoints matched by brute-force Hamming distance**
(`src/scan/artScan.ts`), which compares *where* things are rather than what the
picture is like on average. Both the scan and the reference are reduced to the same
80×62 box first, because ORB descriptors are only comparable at the same scale.
This stage runs on the top 4 candidates only: a descriptor pass per card is
affordable for a shortlist and not for 1,247 cards.

**Measured, not asserted.** `tests/artMatch.test.ts` scores the entire index and
replays a fixture of simulated photographs (`tests/fixtures/art-queries.json`,
written by `npm run build:art -- --queries`):

| Measurement | Result |
| --- | --- |
| Every card identified from its own artwork | 1247 / 1247 |
| Simulated photographs identified (top-1) | 97.2% |
| ...within the top 5 (what the confirm sheet offers) | 100% |
| Mean similarity of the winning card | 0.910 |

The simulated photographs model what a phone does to a picture of a card:
auto-exposure and white balance, a different tone curve, soft focus, sensor noise,
a second generation of JPEG, and — the case that genuinely hurts — a specular
**glare** that hides part of the picture rather than degrading all of it. There are
80 of them, sampled evenly across the sets so the figure is not a statement about
one art style.

The honest limitation, stated in the fixture's own header: those degradations are
**modelled, not captured**, so 97.2% means "survives the effects listed above" and
cannot prove anything about effects that were not modelled.

**Two cards share an artwork, and no matcher can fix that.** TCGplayer publishes
the *same picture* for some pairs — promo reprints of a base card, and the
"Signature" and "Overnumbered" printings of one number. 19 such pairs exist in the
database today, and their signatures are byte-identical. That is not a bug to be
chased: the images are the same image. Those scans become a **question** listing
both printings, which is exactly what OCR already does for printings that share a
number, and it is why the app never guesses between alternatives it cannot
distinguish.

**167 cards (11.8%) have no reference image.** TCGplayer's CDN returns 403 for
them — the images are gone upstream, not merely rate-limited. They are recorded in
`art.json` as known gaps, they are simply absent from the index, and those cards are
read by collector number as they always were. `npm run verify:art` distinguishes
this expected gap from an index that is merely out of date.

### 2b. One answer, from two opinions

The two recognisers fail in different ways and for different reasons: OCR on a
glare or a misread glyph, artwork on a reprinted picture. Their failures are close
to independent, which is the whole opportunity, and `src/logic/confidence.ts` turns
that into a single number:

- **Agreement compounds.** Confidence combines as `1 - (1-a)(1-b)`, the way
  independent evidence combines. Two readings of 0.80 and 0.85 become 0.97, not the
  average 0.82 — averaging would treat agreement as no more informative than one
  good read, which is the opposite of the point.
- **Disagreement is a question, never a guess.** When the two name different
  cards, the confirmation sheet opens with both, and the reason names both. There is
  no rule that can arbitrate between two independent witnesses, and silently picking
  the more confident one is how a collection acquires a card its owner does not have.
- **A shared artwork is not a disagreement.** When each recogniser lists the other's
  pick as an alternative, they are agreeing about a tie rather than contradicting
  each other, and the sheet says so.
- **One witness is one witness.** A match supported by only one recogniser keeps its
  own confidence. With no artwork index in the build, a scan behaves exactly as it
  did before artwork matching existed, which is what keeps the OCR path's behaviour
  — and its tests — meaningful.

The result is a single `MatchResult` carrying `source` (`ocr`, `art`, or `both`) and
per-recogniser `contributions`, which the diagnostics line under the shutter button
and the confirmation sheet both show. Every rule above is a pure function and is
unit tested in `tests/confidence.test.ts`.

### 3. Confirming before saving

A confident match is saved immediately, with an **Undo** button. Anything the
matcher is unsure about opens a confirmation sheet listing every candidate, so a
bad read can never silently corrupt the collection. The sheet's subtitle names
which recognisers produced the answer — collector number, artwork, or both —
because *how* the app reached a match is part of judging whether to trust it.

The case that always asks is a **genuine tie** — two printings sharing a number
and differing only by an art qualifier, where neither ranks ahead. Note that a
read *omitting* the art letter is not a tie: reading `OGN-007` ranks the base
`OGN-007` strictly ahead of `OGN-007a`, because the trailing letter is too small
to depend on, so the base printing is recorded rather than prompting on every
scan. The alternate remains available in the candidate list. Artwork ties work the
same way, except that they include the case no method can resolve: two cards
TCGplayer publishes the identical picture for.

### 4. The card database

`src/data/cards.json` ships inside the app bundle (≈1 MB, 1414 cards across 13
sets), so scanning works instantly and offline with no network call.

It is generated from [TCGCSV](https://tcgcsv.com/), which republishes TCGplayer's
catalogue. Riftbound is TCGplayer category **89**, and each set is a "group"
whose abbreviation is the printed set code.

```bash
npm run build:cards           # uses a 24h cache in .cache/
npm run build:cards:refresh   # ignores the cache, refetches everything
npm run verify:cards          # validates the committed JSON, no network
```

The generator is fussier than it looks, because real promo data is messy. It
handles alternate art (`007a`), signature printings (`190*`) and promo bundles
that publish the *same* collector number for different cards (disambiguated with
a `~2` suffix). It deliberately rejects values that are **not** a scannable card
identifier, so they cannot produce duplicate or unreachable keys:

| Value | Meaning | Why it is rejected |
| --- | --- | --- |
| `R01` | Fury Rune | Runes are not collectible cards |
| `T01 // T02` | double-sided token | Tokens have no unique number |
| `SP3/006` | Vendetta special art | Its digits duplicate the real card `VEN-006` |

Sealed product (booster boxes, champion decks, bundles) carries no `Number` field
at all and is skipped. Regenerating reports every skipped product, so a change
upstream is visible rather than silent.

The artwork index (`src/data/art.json`) is generated the same way, from the
`imageUrl` each card already carries, and is what the recogniser in section 2a
reads. It is one file with two parts:

| Part | Size | Read when |
| --- | --- | --- |
| 1,247 signatures | ~200 KB | Every scan, scored against the whole database |
| 1,247 reference thumbnails (80×62 grayscale JPEG) | ~2.9 MB | Every scan, for the top 4 candidates only |

That ~3 MB is the price of recognising a card without reading it, and it is
measurable rather than hidden: the compiled Android bundle is 5.9 MB, of which
about 3 MB is this file (a JSON import is embedded in the bundle as its own text).
`npm run build:art -- --no-thumbs` writes the signatures alone (~240 KB), which
leaves artwork matching working with a lower confidence ceiling instead of the
keypoint pass to confirm it; the app reports the pass as unavailable and carries on.

### 5. Exporting the collection

Export is offered in two places — the button on the Collection screen and the
**Export** tab — and both open the same sheet (`src/export/ExportProvider.tsx`
owns its state, `src/components/ExportSheet.tsx` renders it). The Export tab has
no screen of its own: its press is intercepted to open the sheet, navigating to
the Collection screen first if you were somewhere else, so dismissing the sheet
leaves you on your collection rather than back where you started.

Two formats (`src/logic/exportCollection.ts`, pure and unit tested):

| Format | Shape | For |
| --- | --- | --- |
| **Card list** | `2 OGN-007` per line | Pasting into a tracker's import box |
| **Spreadsheet (CSV)** | one row per printing | Excel, Sheets, and sites that only take a file |

The card code is the interchange format Riftbound tools actually share. It is
what [Piltover Archive's own `@piltoverarchive/riftbound-deck-codes`
library](https://www.npmjs.com/package/@piltoverarchive/riftbound-deck-codes)
defines card identity as — `SET-NUMBER` plus an optional number prefix and variant
suffix — and it is built from the card's parts rather than read from `card.id`,
because `id` is the *base* number: the `a` in `OGN-007a` lives only on the variant
field. Reading `id` would collapse a base printing and its alternate art into one
indistinguishable code. TCGplayer's `*` for signed printings is written as the
`s` that the same library documents.

The CSV opens with `Amount, Name, Set Code, Set Name, Collector Number` — the run
MythicHub and ManaBox both export — then adds Riftbound columns. Piltover Archive
publishes no collection CSV, so this is the common convention plus enough columns
to make the export complete rather than lossy. `Key` rides alongside `Card Code`
for a reason: **40 promotional cards share one printed number** (`OPP-001` is
three different cards), so a code alone cannot identify a row. `Key` is also what
the collection is stored under, which makes the CSV a full backup.

The card list deliberately has no header or comment lines even though that makes
it less self-describing — importers vary in how forgiving they are, and several
reject a file whose first line is not a card. It also never writes the `~2`
disambiguator, since no other app would recognise it.

Three ways out: **Copy** to the clipboard, **Share** through the OS share sheet
(the file arrives as a named attachment, which is what a site's upload expects),
and **Save** to a folder you pick — the Storage Access Framework on Android, the
Files app on iOS. `src/export/deliver.ts` holds the routing; the screens hold no
`Platform.OS` branch.

---

## Requirements

- Node 20+ (Node 24 is used here; the build and test scripts rely on Node's
  native TypeScript type stripping)
- A physical iOS or Android device with a camera
- **A development build — Expo Go will not work.** The app depends on
  `@react-native-ml-kit/text-recognition`, a native module that Expo Go does not
  include. `expo-dev-client` is therefore a dependency, and the app must be
  launched from a development build rather than from Expo Go.
- Export needs `expo-clipboard`, `expo-file-system` and `expo-sharing`. These are
  also native modules, so an existing development build must be **rebuilt**
  (`npx expo run:android`) before Export works — the same rebuild ML Kit needs.
- Card detection needs `react-native-fast-opencv`, which links a prebuilt OpenCV
  (4.12 on Android, 4.9 on iOS) and, like the rest, requires a development build
  and a native rebuild. It also requires the New Architecture, which this project
  already enables (`newArchEnabled` in `app.json`). The app runs without it —
  detection reports itself unavailable and the outline crop is used — so a stale
  build degrades rather than breaking.

## Setup

```bash
npm install

# Build and install the development build on a connected device or simulator.
npx expo run:android     # or: npx expo run:ios
```

`expo run:*` performs a prebuild, compiles the native project and installs it.
Every later session only needs the bundler:

```bash
npx expo start
```

Because `expo-dev-client` is installed, `expo start` targets the development
build by default. You can confirm that from the banner it prints: it should say
**"Using development build"**, not "Using Expo Go". Press `s` to switch.

On first launch the app asks for camera access. Nothing else is requested — the
microphone permission is explicitly disabled in `app.json`.

### If scanning reports the native module is "not linked"

```
OCR pass "label" failed: The package '@react-native-ml-kit/text-recognition'
doesn't seem to be linked.
```

This means the app you are looking at is **not** the development build. The two
usual causes:

1. **It opened in Expo Go.** Expo Go has no ML Kit, so check the banner says
   "Using development build" and press `s` if not. Make sure the QR code you scan
   is from the development-build session.
2. **The development build predates `expo-dev-client`.** A build made before the
   package was installed has no dev-launcher and cannot load from Metro. Rebuild
   once with `npx expo run:android`.

The error is harmless in itself — the scan falls through all three OCR passes and
reports "No card recognised" — but no card will ever be read until the app is
running as the development build.

OpenCV says a similar thing, in a way that does not look like an error at all. If
the diagnostics line reads `card unavailable: OpenCV is not in this build`, the
build predates `react-native-fast-opencv`: scans still work, cropping to the
outline rather than to a card the app found, and a rebuild is what changes that.

## Scripts

| Command | Purpose |
| --- | --- |
| `npm start` | Start the Metro bundler for an installed dev build |
| `npm run android` / `npm run ios` | Prebuild, compile and install natively |
| `npm test` | Run the unit test suite (248 tests, no device needed) |
| `npm run typecheck` | TypeScript, no emit |
| `npm run build:cards` | Regenerate the card database from TCGCSV |
| `npm run verify:cards` | Validate the committed card database offline |
| `npm run build:art` | Regenerate the artwork index from TCGplayer's card images |
| `npm run build:art:refresh` | The same, ignoring the image cache in `.cache/art/` |
| `npm run verify:art` | Validate the committed artwork index offline |

Using the app: **Scan** to add cards, **Collection** to review progress (filter by
set, sort, long-press a row to remove a copy), **Export** to get the collection out
as a card list or a CSV, **Browse** to search the full database and add a card by
hand when a scan will not read.

---

## Project layout

```
src/
  logic/            Pure, device-free matching — all the accuracy lives here
    normalize.ts    Glyph-confusion model, digit/place-weighted distances
    parseOcr.ts     OCR text -> structured card identifier
    match.ts        Identifier -> card, with confidence and ambiguity handling
    artSignature.ts Artwork -> pHash, dHash and a colour grid (pure)
    artMatch.ts     Signature -> ranked cards, with a margin-aware confidence (pure)
    confidence.ts   Two recognisers -> one answer and one confidence (pure)
    exportCollection.ts  Collection -> card-code list or CSV (pure)
  scan/
    geometry.ts     Where the number and the artwork are on a card
    quad.ts         Which four-sided contour is the card, and how good it is (pure)
    opencv.ts       The one lazy import of the native OpenCV binding
    cardDetect.ts   OpenCV: find the card, straighten it, write it to the cache
    artScan.ts      Rectified card -> artwork signature and ORB keypoints
    ocr.ts          Rectified card -> on-device ML Kit -> fuse -> matcher
  export/
    deliver.ts      Clipboard, share sheet, and save-to-folder routing
    ExportProvider.tsx  Export session state, shared by both entry points
  state/            Collection state, AsyncStorage persistence
  screens/          Scan, Collection, Browse
  components/       ui.tsx shared pieces, ExportSheet.tsx
  data/cards.json   Generated card database (committed)
  data/art.json     Generated artwork index: signatures + reference thumbnails
  types.ts          Shared domain types
scripts/
  build-card-db.ts  TCGCSV -> data/cards.json
  build-art-db.ts   TCGplayer images -> data/art.json, and the accuracy fixture
  strip-image-metadata.ts  Remove EXIF from a JPEG without re-encoding it
tests/              248 unit tests over the pure logic, run against real data
  fixtures/art-queries.json  Simulated scans, for the artwork accuracy numbers
testImage/
  ogn-160.jpg       Real card photo used to measure the card and label geometry
```

The test photo's EXIF has been removed — camera photos carry make, model,
software, timestamps and usually a GPS position, none of which belongs in a
repository. Use `npm run strip:metadata -- <in.jpg> <out.jpg>` before adding any
further photos; it edits the JPEG segments directly, so the image itself is
bit-for-bit unchanged (`ffmpeg -map_metadata -1` does **not** work for this, as
EXIF is inside the JPEG bitstream rather than container metadata).

The `src/logic` layer is deliberately free of React and native imports. That is
what lets the whole scan path be tested on a laptop, which is why the tests run
against the real generated card database rather than hand-written fixtures.

### Why there is no `babel.config.js`

Two conventions collide in this project, and the resolution is deliberate:

- `package.json` sets `"type": "module"` so the TypeScript helpers in `scripts/`
  and `tests/` can use ESM syntax under Node's native type stripping.
- Expo projects conventionally ship a CommonJS `babel.config.js` that does
  `module.exports = { presets: ['babel-preset-expo'] }`.

Because of `"type": "module"`, a `.js` Babel config is parsed as an ES module and
fails with `ReferenceError: module is not defined in ES module scope`. Babel
would normally fall back to `.cjs`, but that file would have to
`require('babel-preset-expo')` — and that package is **not** hoisted to the
project root, because only `expo` depends on it.

So there is no Babel config at all, which is the supported path: Expo's
`loadBabelConfig` checks for a config file in the project root and, finding none,
applies its own `expo/internal/babel-preset` (an internal re-export of
`babel-preset-expo`, resolved from inside `expo/` where it does exist).

The practical consequence: **do not add a `babel.config.js`.** If you need Babel
customisation, either use `babel.config.cjs` together with an explicit
`babel-preset-expo` devDependency, or drop `"type": "module"` and rename the
helper scripts to `.mts`.

## Testing

`npm test` covers the confusion model, OCR parsing, matching and the scan
geometry, including the specific misreads and formats the app is designed around:

- `OGN-010`, `OGN 010`, `OGN\n010` — the printed shapes
- `OGN - 160/298` — the full real-world format, as read from `testImage/ogn-160.jpg`
- `0GN O1O`, `0GN - 1GO/298` — every ambiguous glyph wrong, still resolves correctly
- `5FD 001` — a confused set code
- `OGN 998`, `OGN 744` — correctly rejected rather than force-matched
- `OGN 007` vs `OGN 007a` — base-versus-alternate handling
- `PR 001` — genuinely ambiguous, asks the user

The scan-geometry tests assert that the label strip covers the collector label's
measured position on the real photo, and that the card outline stays card-shaped
and fully on-screen across viewports from a 360 × 640 phone to a tablet in
landscape.

`tests/cardQuad.test.ts` covers the decisions the card detector makes once OpenCV
has produced candidate corners: that a card can be labelled top-left first however
the contour was ordered or tilted, that a card on its side or held near 45° is
refused rather than rectified upside down, that a card-sized shape beats a
larger region whose proportions are wrong, and that the rectified image always
comes out in a card's proportions. The OpenCV calls themselves are the one part
that cannot run without a device, which is exactly why everything downstream of
them is pure.

The test runner is Node's built-in one, so there is no bundler or transform step
in the test path. `tests/cardData.test.ts` separately covers the generator's
handling of the messy promo formats above.

`tests/exportCollection.test.ts` pins both export formats against the real
database, including the cases that would fail silently:

- a card name containing a comma must stay in one CSV column, since Riftbound
  names carry them routinely (`Darius, Trifarian`) and a shifted column still
  looks fine in a text editor
- a base printing and its alternate art must export as different card codes
- an empty collection must produce an empty text file and a header-only CSV, and
  the card list must never contain the `~2` disambiguator
- exporting all 1414 cards must lose no row

## Known limitations

- **The camera path is not verified end-to-end on a device.** The matcher and the
  scan geometry are tested against real data and a real card photo, but ML Kit's
  behaviour on a live camera frame has not been observed. The label-strip
  fractions (`NUMBER_LABEL_IN_GUIDE` in `src/scan/geometry.ts`) were measured from
  `testImage/ogn-160.jpg` and may want tuning; the whole-card and full-frame
  passes exist to cover a miss. The scanner prints which pass ran and what it read
  under the shutter button, which is the fastest way to see what is happening.
- **Card detection has not seen a real frame either.** The pipeline is OpenCV's
  own recipe and the candidate scoring is unit tested, but the thresholds in
  `src/scan/cardDetect.ts` (Canny's 40/140, the 480 px detection width, the 0.02
  polygon tolerance) are starting points, not measured values. The diagnostics
  line prints how many candidates were scored, what the winner scored, and the
  size of the crop, which is what to tune against; the thumbnail next to it shows
  the crop itself, so a wrong crop is visible rather than merely inferred. A card
  held on its side, or at about 45°, is deliberately *not* detected, because
  nothing in the geometry says which way up it is — those scans fall back to the
  outline crop.
- **The export delivery is not verified on a device either.** The formatting is
  unit tested, but the clipboard, share sheet and folder pickers are native calls
  that have not been exercised on hardware. The two formats are the part most
  likely to need adjusting per destination site, and both are pure functions with
  their own tests, so changing column names is a one-line edit.
- **Card images** are loaded from TCGplayer's CDN by URL, so they need a network
  connection. Set `imageUrl` to `null` in the generator to work fully offline.
- **Sets without cards** (Legacy, Radiance, Riftbound Bundles) appear in the
  database for completeness but have no scannable cards yet.
- **Prices are not included.** TCGCSV publishes them separately and they change
  daily, so a bundled snapshot would be misleading.
- **The export carries no condition, finish or language.** The collection model
  has no field for them — the scanner records the printing, not the state of the
  physical card — so a CSV written for a site whose columns include those leaves
  them blank rather than inventing `NM`.

## Data attribution

Card data comes from [TCGCSV](https://tcgcsv.com/), which republishes TCGplayer's
catalogue. Riftbound and League of Legends are trademarks of Riot Games. This
project is unaffiliated with Riot Games or TCGplayer.
