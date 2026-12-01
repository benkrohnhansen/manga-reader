# Manga reader

A personal iPad web app (PWA) for reading Japanese manga offline, with voice translation
and a tutor powered by Claude. Manga and translation history stay on the iPad.

## 1. Pack chapters on the PC

```bash
python3 downloader/pack.py ~/automation-tools/image-saver/output --title "One Piece"
```

This writes `library/one-piece/One Piece 0001-0020.cbz`, `… 0021-0040.cbz`, and so on:
20 chapters per file (`--per-file N` to change it). Re-running only rewrites files whose
chapters changed, so after downloading new chapters just run it again and import the new
or changed file. `--chapters 1-50` packs only a range.

## 2. Copy the CBZ files to the iPad

Any way that puts them in the Files app works, for example:
- upload to iCloud Drive or Google Drive in a browser on the PC, then on the iPad open them
  from the Files app (download them to "On My iPad" first so importing is fast);
- a USB stick or SD card reader on the iPad's USB-C port.

## 3. Install and use the app

Open the app's URL in Safari on the iPad, then Share → **Add to Home Screen**. Open it
from the Home Screen icon (that version keeps its storage permanently and works offline).

- **Import**: pick one or more `.cbz` files. Files of the same series merge into one entry.
  Any other CBZ/ZIP works too: each folder of images becomes a chapter.
- **Reading** (right to left): tap or swipe on the left side for the next page, right side for
  the previous one. Tap the middle for the toolbar (chapter list, page bar: one rectangle per page, tutor);
  double-tap the middle to zoom, double-tap again to zoom out. Your place is saved on every page.
- **One or two pages**: the toolbar button cycles *Auto* (two pages when the reading area is
  wider than tall, e.g. landscape), *1 page* and *2 pages*. With
  two pages, **Offset** shows each chapter's first page (the title page) alone and pairs the
  rest 2–3, 4–5…, like a printed volume; turn it off to pair 1–2, 3–4…. Keyboard: ←/→ turn
  pages, **D** cycles the layout, **O** toggles the offset, **M** talks to the tutor, **T** the tutor.
- **Talk** (the faint mic, bottom right, or **M**): talk to the tutor in English. The tutor
  opens and listens until you tap again, with the screen edge glowing and your words written
  into its box; stopping sends the question. **Esc** cancels without sending. Japanese typed
  into the tutor's box gets a word card (one word) or a line card (translation, literal
  translation, the words, a grammar note). **Explain** on a card asks the tutor about the
  line in context. Every translation is saved per page; Settings → Export saves them all as
  JSON.
- **Tap a word on the page** for a word card next to it, with its meaning in that bubble;
  **Whole line** on the card translates the whole bubble (CBZs packed with OCR: `pack.py`
  embeds the mokuro JSON from `ocr/<chapter>/<page>.json`). The card sits beside the
  bubble, never on it; anything translated before opens its saved card without a new
  request. Settings → Reading → Card size scales the cards (80% by default).
- **Kanji** (on word and line cards, Learn cards, key **K** in Learn, and the Study word
  list): explore a word's kanji: meanings, readings, the parts each is built from (radical,
  meaning and sound parts), how they connect, simple words that use it, and words in your
  own word lists that share it. Tap any kanji shown to go deeper; ← goes back. Claude
  explains each kanji once (Settings → model for the kanji explorer); answers are saved on
  the device.
- **Models** (Settings): one for single words (Haiku by default: quick and cheap), one for
  lines and bubbles (Opus), one for the tutor and Explain (Opus).
- **Tutor** (toolbar button, or **T**): a panel over the page, on the left by default; ⇄ moves
  it to the other side (remembered). Its own mic listens in English until tapped again, and
  Japanese words said in English ("what does mou mean") are matched to the page. Japanese
  typed into its box (keyboard or the *Chinese (Simplified) – Handwriting* keyboard for kanji)
  is translated as a card instead. The tutor sees the pages on screen with the first
  question about them; **New** starts a fresh conversation.
- **Settings**: paste an Anthropic API key from console.anthropic.com (stored only on the
  iPad), pick the model (Opus 5.5 default; Sonnet 5.5 and Haiku 5.5 are cheaper), and choose
  whether translations also send the page image (better context, costs a little more).

## Hosting

The app is static files in `app/`. `.github/workflows/pages.yml` deploys `app/` to GitHub
Pages on every push to `main` (set repo Settings → Pages → Source to "GitHub Actions").
Free GitHub Pages needs a public repository; the repo holds no manga (`library/` is ignored)
and no keys. The service worker needs HTTPS, which Pages provides.

`tools/stamp_sw.py` sets the service-worker version from a hash of the app files (the
workflow runs it), so the installed app picks up a new version the next time it opens online.

## Development

```bash
python3 -m http.server 8000 -d app      # then open http://localhost:8000
```

- `tools/vendor-build/`: bundles the Anthropic TypeScript SDK into `app/vendor/anthropic.mjs`
  (`npm install && npm run build`). The app itself has no build step.
- `tools/test/`: end-to-end test in headless Chrome with the Claude API mocked:
  `npm install && node e2e.mjs <fixtures dir> [screenshot dir]`. The fixtures dir needs
  `lib/one-piece/One Piece 0001-0002.cbz` and `One Piece 0003.cbz` (from
  `pack.py --chapters 1-3 --per-file 2 --out <dir>/lib`) and a plain `Test Manga.zip` with
  folders `Ch 7` (3 images) and `Ch 8` (2 images).
  Study (word lists, Learn, the game, sync): `node study.mjs ../../vocab/one-piece-070.json <fixtures dir> [screenshot dir]`.
- `vocab/`: Study vocab files to import in the app (`one-piece-070.json`, made by
  `tools/vocab/ch070.py`).
