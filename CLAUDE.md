# Manga reader (personal project)

A personal iPad app for reading Japanese manga offline, with a built-in translator
panel and (later) a Claude-powered Japanese tutor. Personal use only, never published
to the App Store.

## Decisions made (2026-11-15)

- **Platform: a Progressive Web App (PWA)**, not a native iOS app. The user has no Mac;
  a PWA is built and tested entirely on Linux, installed on the iPad via Safari's
  "Add to Home Screen", and needs no Apple account, signing or 7-day re-sideloading.
- **Hosting:** static files on GitHub Pages (or Cloudflare Pages). A service worker
  caches the app so it opens and reads fully offline; manga is stored on the iPad
  (IndexedDB / OPFS), never uploaded anywhere.
- **No OCR / automatic language processing.** The user deliberately wants to type or
  speak words themselves as part of learning. The translator is a manual input panel
  next to the reader (iPad keyboard, dictation mic, and the Chinese handwriting
  keyboard for kanji they can't read).
- **Getting the manga:** chapter page images are saved by the user's own tool in
  `~/automation-tools/image-saver/output/<chapter>/<page>.jpg` (One Piece, 486 chapters,
  2.1 GB). `downloader/pack.py` packs them into CBZs (20 chapters each, with a
  `manga.json` manifest) in `library/<series>/`; the user transfers them to the iPad and
  imports them via the Files app.
- **Claude tutor (later phase):** uses an Anthropic API key (console.anthropic.com),
  not the claude.ai subscription. Sends the current page image + question; can keep a
  per-series story summary. The key is stored only on the iPad, never in the repo.
  Possible split: a cheap model for quick translation, a stronger one for tutoring.

## Decisions made (2026-11-21)

- **Translation uses Claude** (not Google). Called from the browser with the official
  TypeScript SDK, bundled into `app/vendor/anthropic.mjs` (`dangerouslyAllowBrowser`, the
  user's own key). Structured JSON output (translation, literal, hiragana, romaji, word
  list, notes, correction of typing/dictation mistakes), effort `low`. Default model
  Claude Opus 5.5; Sonnet 5.5 / Haiku 5.5 selectable in Settings. Opus/Sonnet requests opt
  into server-side refusal fallback (`fallbacks: "default"`).
- No build step for the app: plain ES modules, no framework.

## Decisions made (2026-11-28)

- **OCR is now in** (replaces the "No OCR" decision above; typing/dictation stays as
  an option). Pages are OCR'd once with **mokuro** on the user's desktop (RTX 4080 Super),
  not on the laptop (no GPU) or iPad. Hand-off is a USB stick: `manga-ocr/chapters/<n>/<p>.jpg`
  plus `README-for-Claude.md` and `check_ocr.py`; results come back as
  `manga-ocr/chapters/_ocr/<n>/<p>.json` (+ `<n>.mokuro`). Next: `pack.py` embeds the
  per-page JSON in the CBZs.
- Planned UX: tap a word on the page → small card (quick model), **Explain** → Opus with
  page + chapter transcript + earlier-chapter summaries; tutor uses the OCR transcript
  instead of re-reading page images. Dictation: Claude API has no audio input, so use
  Safari's Web Speech API (live interim text, subtle "listening" indicator) and let
  Claude fix mishearings against the page transcript.
- Redesign in progress on a design canvas (claude.ai artifact "Manga reader — design
  directions"): A Frost (dark glass), B Ice (light glass), C Caption (bottom strip);
  sharp corners, white hairlines, serif English + mincho Japanese. **User picked A.**
  Voice-first: one faint mic, bottom right; tap → listen at once, keeps listening until
  tapped again (no auto-stop). One Japanese word → word card, a phrase → line card
  (matched to the bubble on the page), English → tutor opens on the left by default;
  a ⇄ button in the tutor header moves it to the other side (remember the choice).
  See the canvas "voice" page.

## Plan / status

1. Pack script (`downloader/pack.py`). **Done.**
2. Reader PWA (`app/`): import CBZ/ZIP, library, right-to-left paging, zoom, remember
   position, two-page spreads with optional title-page offset, offline via service
   worker. **Done; tested in headless Chrome, not yet on a
   real iPad.**
3. Translator with saved per-page history. **Done.** Replaced on 2026-11-28 by the
   direction-A redesign: one page mic (ja-JP Web Speech, tap to start/stop, auto-restarts
   Safari's sessions), word/line cards, routing by `kind` in the translation schema
   (`looksEnglish` skips the call for plain English). `js/translator.js`, `js/voice.js`.
4. Claude tutor (`js/tutor.js`): glass side panel, left by default, ⇄ swaps (setting
   `tutorSide`), en-US mic, streamed answers, page images sent with the first question per
   spread, automatic prompt caching. **Done** (API and speech mocked in tests; no real API
   call or iPad test yet). Conversation is in memory only (resets per series / "New").
5. OCR (2026-11-28): mokuro output for all 486 chapters copied to `ocr/<ch>/<page>.json`
   (git-ignored). `pack.py` embeds a slimmed copy per page (`--ocr`, default `ocr/`);
   the importer stores it in IndexedDB (`ocr` store, DB v2). Tapping a bubble translates it
   (setting `tapText`; saved translations are reused), and the pages' OCR text goes to
   both the translator and the tutor as context. **Done** (mocked tests).
   Also: Esc cancels dictation; the page bar is one rectangle per page.
6. Word taps and anchored cards (2026-11-28): `pack.py` keeps each OCR line's box (`lb`);
   `js/pagetext.js` spaces characters evenly along a line, splits words with
   `Intl.Segmenter("ja")` (kanji stem + kana ending joined), and finds the word under a
   tap. Tapping a word sends it with its bubble (source `word`); Claude may widen it
   (海賊 -> 海賊王) and the highlight follows `result.japanese`. "Whole line" on a word
   card translates the bubble. Cards about something on the page sit beside it (right,
   left, below, above; clear of tutor and toolbars). **Done** (mocked tests).
   Later the same day: no bubble outlines; cards avoid the whole bubble (shrink or
   scroll if no side has room); `cardSize` setting (`--cs`, default 0.8); three model
   settings: `wordModel` (Haiku, single words), `model` (Opus, lines), `tutorModel`
   (Opus, tutor + Explain).
   Usage (`js/usage.js`): every API answer's tokens are counted in localStorage per
   model / use (word, line, tutor) / day, priced from list prices (Opus 5.5 $4/$20,
   Sonnet 5.5 $2/$10, Haiku 5.5 $0.10/$0.50 per MTok; cache writes assumed 1.25x input,
   Haiku cache reads 0.1x); Settings → Usage. Text sizes checked against the lettering:
   median OCR glyph 24 px on 1200 px pages = ~16 pt on screen in iPad landscape, ~24 pt
   portrait; card text at 80% is 13-26 px.
   Tutor input: the mic is always shown (dictation appends to the text, e.g. after the
   "About 「…」:" draft from Ask tutor; stopping it sends); the box starts at two lines,
   grows to `--tu-max` (min(240px, 34vh)), then scrolls with a thin scrollbar; M is the
   tutor's English mic while the tutor is open.
7. Next: chapter summaries for story memory; a real-API and real-iPad test; hosting.

Not yet done: hosting (GitHub Pages workflow is written, no repo exists yet).

## Layout

- `downloader/` — `pack.py`: chapter folders -> CBZ files (Python, stdlib only)
- `library/` — packed CBZs (local data, keep out of git)
- `app/` — the PWA (`js/`: db, zip, importer, reader, translator, tutor, voice, ui, claude, settings, main)
- `tools/vendor-build/` — bundles the Anthropic SDK; `tools/test/` — headless-Chrome e2e
  test (`node e2e.mjs <fixtures> [shots]`); `tools/stamp_sw.py` — SW cache version
- Bump the service-worker cache by running `tools/stamp_sw.py` after changing app files
  (the Pages workflow does this); add new app files to the `FILES` list in `app/sw.js`.
