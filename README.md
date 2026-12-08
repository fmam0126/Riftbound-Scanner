# Riftbound Scanner

A React Native (Expo) app for scanning **Riftbound: League of Legends TCG** cards
with your phone camera and tracking which ones you own.

Hold a card inside the on-screen outline. The app finds the card, reads its
collector number (`OGN-010`, `SFD-001`, …) and adds it to your collection.

## How it works

1. **Find the card.** OpenCV locates the card in the frame and straightens it.
2. **Read the number.** On-device ML Kit OCR reads the collector number. If that
   fails, it reads the whole card, and then the full frame.
3. **Match.** A forgiving matcher turns a messy read into a card, allowing for
   common OCR mistakes like `0`/`O` and `1`/`I`.
4. **Check the artwork (optional).** The cropped artwork is sent to an art server
   you run yourself (`server/`, ASP.NET Core). The server embeds it with
   **EmbeddingGemma 2** and returns the closest cards. The app then combines that
   result with the number read. Without a server, scans use the number alone.
5. **Confirm.** Confident matches are saved straight away. Close calls ask you to
   pick the right card.

The card database (`src/data/cards.json`, 1,414 cards across 13 sets) ships with
the app and is generated from [TCGCSV](https://tcgcsv.com/). You can export your
collection as a card list or a CSV.

## Requirements

- Node 20+
- A physical iOS or Android device and a **development build**. Expo Go will not
  work, because the app uses native modules (ML Kit, OpenCV).
- For the art server (optional): the .NET 10 SDK, plus Python 3.12+ once, to
  export the model.

## Getting started

```bash
npm install
npx expo run:android     # or: npx expo run:ios  (builds and installs the dev build)
npx expo start           # later sessions only need the bundler
```

### Art server (optional)

```bash
# Once: export EmbeddingGemma 2 to ONNX (~1.2 GB), then build the card index.
python -m venv .cache/onnx-venv
.cache/onnx-venv/Scripts/python -m pip install -r scripts/requirements-onnx.txt
.cache/onnx-venv/Scripts/python scripts/export-embeddinggemma-onnx.py
npm run server:build-index

# Start it on port 5080.
npm run server
```

Then add your computer's LAN address to `.env` and restart the bundler:

```bash
EXPO_PUBLIC_ART_SERVER_URL=http://192.168.1.20:5080
```

Development builds can use plain HTTP. Release builds need HTTPS.

## Scripts

| Command | Purpose |
| --- | --- |
| `npm start` | Start the Metro bundler |
| `npm run android` / `npm run ios` | Build and install the dev build |
| `npm test` | Run the unit tests (no device needed) |
| `npm run typecheck` | Check types with TypeScript |
| `npm run build:cards` | Regenerate the card database from TCGCSV |
| `npm run server` | Start the art server |
| `npm run server:build-index` | Build the art index and accuracy report |
| `npm run server:test` | Run the server tests |

## Project layout

```
src/logic/    Pure matching logic (OCR parsing, matching, confidence, export)
src/scan/     Card detection, OCR and the art server client
src/screens/  Scan, Collection and Browse
src/data/     Generated card database
scripts/      Card database generator and ONNX model export
server/       Art server (ASP.NET Core, ONNX Runtime) and its tests
tests/        Unit tests, run against the real card database
```

## Status

The matching logic is unit tested against real card data. On-device scanning
and the art server have not yet been tested end to end on a phone. Artwork
accuracy (88% top-1, 99.7% top-5) has only been measured on simulated scans,
not on real photos.

## Data attribution

Card data comes from [TCGCSV](https://tcgcsv.com/), which republishes TCGplayer's
catalogue. Riftbound and League of Legends are trademarks of Riot Games. This
project is not affiliated with Riot Games or TCGplayer.
