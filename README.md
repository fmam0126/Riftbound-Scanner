# Riftbound Scanner

A React Native (Expo) app for scanning **Riftbound: League of Legends TCG** cards
with your phone camera and tracking what you own.

Point the camera at the collector number printed at the bottom-left of a card
(`OGN-010`, `SFD-001`, …) and the app identifies the card and marks it as owned.
The number is read on-device. The one thing that can leave the phone is the
cropped **artwork panel**, and only to an art server you run yourself (section
2a); without one configured, nothing is uploaded at all.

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

**It runs on a server you host.** The artwork is recognised by
[EmbeddingGemma 2](https://huggingface.co/google/embeddinggemma-2), Google's
multimodal embedding model, running in a small ASP.NET Core service in `server/`.
The phone cuts the artwork panel out of the card it has already found and
rectified, uploads that panel (a ~350 px JPEG, nothing else), and gets back the
closest reference cards. Reading the collector number stays on the phone.

```
phone:  find + rectify card ─► OCR passes (on-device, unchanged)
                            └► crop the art panel ─► POST /v1/art/match ─► server
server: decode ─► resize ─► EmbeddingGemma 2 (ONNX Runtime) ─► 256-d vector
        ─► cosine similarity against every reference card ─► top 6 {key, similarity}
phone:  logic/artMatch.ts decides what the ranking means ─► fused with OCR (2b)
```

**Why this works here and not in general.** This is not open-ended image search.
The card has already been found and *rectified*, so the query and the reference
describe the same view of the same object: upright, cropped to the card's edge, in
the card's true proportions. The artwork panel is therefore a fixed fraction of
the image on both sides, and the comparison is one picture against ~1,250 known
pictures.

**What the server does.** One request is: decode the upload, shrink it to the
reference images' level of detail (the catalogue images are 200 px cards, so their
art panel is 176 × 136 — comparing a sharp phone photo against that at full
resolution would compare resolutions as much as pictures), resize to the model's
432 × 336 input with the same Pillow bicubic filter the model was trained with,
embed, truncate to 256 dimensions (EmbeddingGemma 2 is trained with Matryoshka
representation learning, so its leading 256 dims keep nearly all the quality),
and rank every reference card by cosine similarity. ~1,250 × 256 floats is small
enough that the ranking is a brute-force sweep in well under a millisecond; the
time goes into the model.

**What stays on the phone, and why.** The server only *ranks*. Deciding what a
ranking means — is the leader a card at all, is it far enough ahead of the rest to
be believed, are two printings tied because they share one picture — is
`src/logic/artMatch.ts`, pure TypeScript, unit tested against the real card
database like the OCR matcher. A similarity is not a probability: every Riftbound
card is a painted illustration in the same frame, so even the best *wrong* card
typically scores above 0.9. What identifies a card is the **margin** — the right card with a
clear lead over the best wrong one — so confidence is built from both the leader's
similarity and its lead, and a close second turns the scan into a question.

**Measured, not asserted.** `dotnet run -- build-index` builds the index and then
replays simulated phone scans of the reference cards — a slightly misplaced crop,
white balance and exposure shifts, a specular glare on half of them, and a second
generation of JPEG — and writes `server/data/art-index-report.json`:

| Measurement (300 simulated scans, 1,382 cards, 70 vision tokens) | Result |
| --- | --- |
| Right card ranked first | 265 / 300 (88.3%) |
| ...within the top 5 (what the confirm sheet offers) | 299 / 300 (99.7%) |
| Similarity of the right card (median, 5th percentile) | 0.966, 0.926 |
| Similarity of the best *wrong* card (median, 95th percentile) | 0.926, 0.978 |
| Server time per image on a 16-thread laptop CPU | 0.74 s |

Nearly every miss is a different *printing of the same picture* — a promo
reprint against its base card (`OPP-024` for `OGN-024`), a Signature against an
Overnumbered — where the art is near-identical and the collector number is what
tells them apart. That is the job the two recognisers split between them: the
picture narrows ~1,400 cards to the right one or its reprint, and the number
picks the printing. In every miss the wrong card led by at most 0.021, which is
why the artwork alone saves a card only with a lead of 0.04 or more.

**Vision token budget.** EmbeddingGemma 2 can spend 70 to 1,120 tokens on an
image; its default is 280. At 280 the 176 × 136 artwork is upscaled to 912 × 672,
most of those tokens see interpolated pixels, and an image took ~4 s on the same
CPU — slower than the app's 5 s timeout allows and far behind a scanner that
fires every 1.8 s. 70 tokens (a 432 × 336 input) is the default. A 140-token
comparison was started and not completed, so whether the extra tokens buy
accuracy on this data is unmeasured; `--soft-tokens 140` on the export and a
rebuilt index is how to find out.

The thresholds in `artMatch.ts` are set from that report. The honest limitation is
the same as before: the degradations are **modelled, not captured**, so the figure
says the model survives those effects and cannot prove anything about effects that
were not modelled.

**Two cards share an artwork, and no matcher can fix that.** TCGplayer publishes
the *same picture* for some pairs — promo reprints of a base card, and the
"Signature" and "Overnumbered" printings of one number. Their embeddings are
identical, so they tie exactly, and those scans become a **question** listing both
printings — exactly what OCR already does for printings that share a number.

**32 cards have no reference image.** TCGplayer's CDN returns 403 or 404 for
them — the images are gone upstream. They are recorded in the index manifest as
`missing`, they are absent from the index, and those cards are read by collector
number as they always were. The other 1,382 of the database's 1,414 are indexed.

**When there is no server.** The server is optional. A build without
`EXPO_PUBLIC_ART_SERVER_URL`, or a server that is down, slow (over 5 s) or has no
model loaded, reports `art unavailable` with the reason on the diagnostics line,
and the scan is read by collector number alone. That is the same behaviour the app
had before artwork matching existed, which is what keeps the OCR path's tests
meaningful.

See [Running the art server](#running-the-art-server) for setup.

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
  own confidence. With no art server available, a scan behaves exactly as it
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

The artwork index is not part of the app. The art server builds its own from the
same `imageUrl` each card carries (`dotnet run -- build-index`, section 2a), so the
app bundle carries no artwork data at all.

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
- **The art server (optional):** the .NET 10 SDK, and once, to export the model,
  Python 3.12+ with the packages in `scripts/requirements-onnx.txt`. About 1.5 GB
  of free memory while it runs. See [Running the art server](#running-the-art-server).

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

### Running the art server

Artwork matching needs the server in `server/` (ASP.NET Core, .NET 10). Without it
the app works exactly as before, by collector number alone. Three steps, the first
two once:

```bash
# 1. Export EmbeddingGemma 2's image path to ONNX (once; downloads ~1.4 GB of weights).
python -m venv .cache/onnx-venv
.cache/onnx-venv/Scripts/python -m pip install -r scripts/requirements-onnx.txt   # bin/ on macOS/Linux
.cache/onnx-venv/Scripts/python scripts/export-embeddinggemma-onnx.py

# 2. Embed every reference card and measure the index (~0.75 s per card on a laptop CPU, ~20 min).
npm run server:build-index

# 3. Serve it on port 5080 on every interface, so a phone on the same network can reach it.
npm run server
```

Step 1 writes `server/models/embeddinggemma2-image.onnx` (~1.2 GB) and
`preprocess.json`, the input contract the server reads. It checks the exported
graph twice before writing anything: against the stock Hugging Face pipeline
(cosine 0.9995 — the only difference is float32 against bfloat16), and the ONNX
file against PyTorch (cosine 1.000000). The graph contains the whole image path —
vision tower, the Gemma text transformer the image tokens run through, and mean
pooling — but not the 262k-token vocabulary table, since the four text tokens
around an image are always the same and are stored as constants. The model is
Apache-2.0. Step 2 writes `server/data/`. Both directories are gitignored and are
rebuilt by these commands.

Then point the app at it in a `.env` file at the repository root (gitignored),
using the computer's address on your network, and restart the bundler:

```bash
EXPO_PUBLIC_ART_SERVER_URL=http://192.168.1.20:5080
```

`GET /health` says whether the model and index loaded and how many cards it knows.
A development build may talk plain HTTP to a LAN address (the debug manifest
allows cleartext traffic); **a release build will not**, so a deployed server
needs HTTPS. The app sends one artwork JPEG per scan and nothing else, but it is
your server: anyone who can reach the port can use it, so keep it on a network
you trust or put it behind your own authentication.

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
| `npm test` | Run the unit test suite (242 tests, no device needed) |
| `npm run typecheck` | TypeScript, no emit |
| `npm run build:cards` | Regenerate the card database from TCGCSV |
| `npm run verify:cards` | Validate the committed card database offline |
| `npm run server` | Start the art server on port 5080 |
| `npm run server:build-index` | Embed every reference card and write the index + accuracy report |
| `npm run server:test` | Run the server's tests (`dotnet test server`) |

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
    artMatch.ts     Server ranking -> match, with a margin-aware confidence (pure)
    confidence.ts   Two recognisers -> one answer and one confidence (pure)
    exportCollection.ts  Collection -> card-code list or CSV (pure)
  scan/
    geometry.ts     Where the number and the artwork are on a card
    quad.ts         Which four-sided contour is the card, and how good it is (pure)
    opencv.ts       The one lazy import of the native OpenCV binding
    cardDetect.ts   OpenCV: find the card, straighten it, write it to the cache
    artServer.ts    Rectified card -> art panel -> art server -> artMatch
    ocr.ts          Rectified card -> on-device ML Kit -> fuse -> matcher
  export/
    deliver.ts      Clipboard, share sheet, and save-to-folder routing
    ExportProvider.tsx  Export session state, shared by both entry points
  state/            Collection state, AsyncStorage persistence
  screens/          Scan, Collection, Browse
  components/       ui.tsx shared pieces, ExportSheet.tsx
  data/cards.json   Generated card database (committed)
  types.ts          Shared domain types
scripts/
  build-card-db.ts  TCGCSV -> data/cards.json
  export-embeddinggemma-onnx.py  EmbeddingGemma 2 -> server/models/*.onnx (once)
  strip-image-metadata.ts  Remove EXIF from a JPEG without re-encoding it
tests/              242 unit tests over the pure logic, run against real data
server/             The art server (ASP.NET Core, .NET 10)
  src/RiftboundArt.Server/
    Program.cs      POST /v1/art/match, GET /health, and the build-index command
    ArtEngine.cs    Upload -> reference-sized art -> embedding -> top-K
    Embedding/      ONNX Runtime session and the model's input contract
    Imaging/        Decoding, cropping, and a port of Pillow's bicubic resize
    Index/          The reference vectors and the cosine search
    Build/          Index builder and the simulated-scan evaluation
  tests/            xUnit: index, resampling, endpoints, and the real model when present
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
in the test path. `tests/artMatch.test.ts` covers how the art server's ranking
becomes a match — a decisive leader, a near miss, two printings with one picture,
a picture that is no card — and checks that the server crops the same artwork
panel as the app (`ArtRegionInCard` in the server's `appsettings.json` against
`ART_IN_CARD`).

`npm run server:test` runs the server's xUnit suite: the cosine search and its
tie order, Matryoshka truncation, the index file format, the resize matching
Pillow byte for byte (against a fixture Pillow itself produced), and the HTTP
endpoint through an in-memory host — a good upload, a non-image, a missing field,
an oversized upload, and a server with no model. When the exported model and
index exist locally it also runs simulated scans through the real model. `tests/cardData.test.ts` separately covers the generator's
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

- **Artwork matching has only seen simulated scans.** The accuracy in section 2a
  comes from reference images degraded on purpose, not from photographs, and the
  thresholds in `src/logic/artMatch.ts` are set from that report. The diagnostics
  line prints the server's top card and its similarity on every scan, which is
  what to tune against once real scans are coming in.
- **Artwork matching needs your server and a network.** It is the one part of the
  scanner that is not on-device. Offline, or with the server down, scans fall back
  to the collector number, which is how the app worked before.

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
