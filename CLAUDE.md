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

## Decisions made (2026-11-30)

- **Study** (second header tab: `Library | Study`, the inactive one faded; first called
  "Page Study", renamed to just "Study"):
  per-chapter word lists to prepare a chapter before reading it. Lists are made by Claude
  from the chapter's OCR text (one streamed request per chapter, queued; setting
  `vocabModel`, default Opus) or imported as a vocab file (`format: "manga-reader-vocab"`).
  Skip JLPT N5 words, but lean towards including more; dictionary forms; 3–7 accepted
  English meanings each.
- **Game "Gravity"** (`js/gravity.js`): several pixel-art asteroids (retro, white glow)
  carrying the word with furigana always on; type an English meaning. Lenient matching
  (`vocab.matches`: case, "to/a/the", plurals/-ing, small typos, any listed meaning) plus an
  "I was right" button. **Right on the first try = known for good** (global across chapters,
  key `ja|reading`); known words are left out of later games. Played mostly on the laptop
  and phone (on-screen keyboard), so the field sits above the keyboard.
- **Learn** (`js/learn.js`, next to Play): flashcards, word + furigana, tap/Space for the
  meaning; swipe right / → = know it, left / ← = not yet; then rounds of only the "not yet"
  words until all are known. "Know it" in round 1 marks the word known (like a first-try
  answer in the game); later rounds don't. Z / ↶ undoes.
- **Sync between iPad, laptop and phone**: a sync file (Settings → Sync), moved by
  iCloud Drive / AirDrop; loading merges record by record (newer wins; deleted lists are
  tombstones). Carries word lists, known words, reading positions, translations — not
  manga pages, settings or the API key. Automatic sync (e.g. a private GitHub Gist) is a
  possible later step, not decided.
- **Kanji explorer** (`js/kanji.js`): a "Kanji" button on reader word/line cards (the kanji
  words in a line card are tappable too), on Learn cards (key K) and in the word list.
  Shows the word's breakdown, then per kanji: meanings, on/kun, JLPT, strokes, parts
  (radical / meaning / sound), a short origin or marked "Memory aid", simple words, and
  words from the learner's own Study lists. Any kanji shown can be tapped to go deeper (←
  back). Made on the fly by Claude (setting `kanjiModel`, default Opus, effort low), one
  request per word; answers kept in localStorage (`manga-reader:kanji`), not synced.
- **The page mic talks to the tutor** (replaces the Japanese page mic): tap it (or M) and the
  tutor opens and listens in English (en-US) until tapped again; the words go into the
  tutor's box and are sent on stop. Japanese now comes from tapping the page or typing in
  the tutor's box (word / line cards).
- **Learn session size**: "Words" picker in the Learn header (All / 10 / 20 / 30 / 50,
  setting `learnSize`, default All). A session is a random pick of the words still to learn;
  "Next N" (or Enter) takes words not seen yet this visit.

## Decisions made (2026-12-04)

- **Reset known** (word-list view, next to Export): un-marks every known word of the open
  chapter(s) so Learn / Play take them all again. Known words are global (`ja|reading`), so
  those words also become "to learn" in other chapters; the confirm says so. Syncs like any
  un-marking (newer `at` wins).

## Decisions made (2026-12-06)

- **Presentation remote** (Lenovo Laser Rechargeable Presentation Remote, USB dongle, HID
  17ef:61ad). Measured in Chrome on Linux with `app/keytest.html` (logs every key/mouse
  event): forward = `ArrowDown`, back = `ArrowUp` (keyup ~5 ms after keydown; a double
  press is just two presses ~170 ms apart), **hold back** = `Shift+F5` then
  `Alt+Meta+P`; hold forward sends nothing; laser sends no keys. Learn: forward shows the
  meaning, forward again = know it, back = not yet, F5 (hold back) = undo, forward
  continues on the round/done screens. Reader: ArrowDown/Up turn pages when not zoomed.
  `main.js` blocks F5 app-wide (Shift+F5 would hard-reload). iPad Safari not yet tested.
- **Phone layout** (the user also uses an iPhone 13 mini, 375x812 CSS px). Check layouts
  with `node tools/test/phone.mjs <vocab file> [shots dir]`: renders each view (library,
  study, word list, Learn, Play, settings) at 375x812, 812x375, 320x568, 1180x820 and
  1440x900 and fails on sideways scrolling, controls outside the screen or their box,
  overlapping buttons, and button text that is cut off or wraps. Design rule: phone fixes go
  in `@media (max-width: 520px)` blocks so the iPad and laptop stay as they are; buttons
  never wrap their text (`.btn` is `nowrap`), so give them room (full-width bars, flex: 1
  rows, drop decorations like the ← → arrows) instead.

## Decisions made (2026-12-15)

- **No page mic any more**: the bottom-right corner button (speech-bubble icon, `#page-tutor`)
  just opens the tutor (no keyboard pops up) and hides while it is open. The tutor's mic
  only dictates into the box; **stopping it never sends**. The send arrow is always shown
  (filled white when there is text, faint when empty, usable while still listening), and
  Enter sends too. M still opens the tutor and toggles its mic.
- **"Whole bubble" while a word is translating**: the "translating…" pill in the corner has
  a small Whole bubble button for tapped words; it drops the word's card (still saved) and
  translates the bubble at once.

## Decisions made (2026-12-25)

- **Learn: back first shows a hint.** On a fresh card, remote back (ArrowUp) shows only the
  word's example sentence (no meaning) so the meaning can be recalled from context; back again
  shows the meaning; back once more = not yet. While the hint is up, forward (ArrowDown) or →
  shows the meaning, and forward / → again = know it. A word without an example skips the
  hint. Keyboard ← / → on a fresh card still answer at once.

## Decisions made (2026-12-26)

- **Chapters renumbered.** image-saver starts a new folder at every dark frame, so dark pages
  split chapters and its folder numbers are wrong from 103 on. `downloader/fix_one_piece.py`
  (one-off, has run) maps the folders to the real chapters: **`pages/<chapter>/` is now the
  source for `pack.py`** (hard links; scraper output untouched) and `ocr/` is numbered the same
  way (old numbering in `ocr-scraped/`). Chapters 1-463 (128-130 were
  scraped and added on 2027-01-01). Page numbers in `pages/` may have gaps: a page the
  scraper failed to save.
- **Still to be scraped**: all but the title page of 227 and 421; one page each in 1, 41, 62, 206, 209, 263, 265, 318, 321, 375, 432, 435. New pages go in
  `pages/<chapter>/` and need OCR before packing.
- **Re-import cleans up**: each CBZ's manifest has `covers` ({from, to}; last file open-ended);
  after importing, the app removes chapters in that span that the file doesn't have.
  Test: `node tools/test/reimport.mjs` (no fixtures needed).

## Decisions made (2027-01-01)

- **Build number** (`v<commits touching app/> · <date>`), faint at the bottom of the library and
  Settings; `stamp_sw.py --release` writes it to `js/version.js` on deploy ("dev" locally). When a
  newer build has been downloaded it reads "update ready, tap to reload".
- **iOS keyboard** (`js/viewport.js`): sets `--vv-top` / `--kb` from the visual viewport, only
  while a text field has the focus (iOS 26 can report a stale offset). Focus a field directly in
  the tap handler, never in a timer, or iOS shows no keyboard. Test: `node tools/test/keyboard.mjs`
  (simulated viewport and recogniser, no fixtures).
- **Mic**: WebKit said (bug 225298, 2021) that speech recognition isn't available in Home Screen web
  apps; not checked on the user's devices. If refused, the app says so and the mic button opens the
  keyboard (use its dictation key). Starting the mic puts the keyboard away; typing while listening
  pauses it; words still arriving up to 1.5 s after stopping are kept. Still never sends on its own.
- **Double tap a word = whole bubble** (the word's request starts on the first tap anyway, so
  single taps aren't delayed).
- **"I'm lost"** button above the tutor's text box: sends a fixed prompt (`LOST` in `tutor.js`)
  with the OCR text of the chapter's earlier pages, never later ones.
- Run at most two of the headless tests at once: `study.mjs` times out under more load.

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
7. Study (2026-11-30): `js/vocab.js` (lists, known words, matching, furigana, sync
   files), `js/study.js` (tab, word list, "Make word lists" queue), `js/gravity.js` (game),
   `js/learn.js` (flashcards);
   DB v3 stores `vocab` and `known`. Hand-made sample list for One Piece ch. 70
   (`vocab/one-piece-070.json`, 157 words). **Done** (headless test `tools/test/study.mjs`;
   list generation tested with a mocked API only).
8. Kanji explorer (2026-11-30): **Done** (mocked API; checks in `tools/test/study.mjs`).
9. Next: chapter summaries for story memory; a real-API and real-iPad test.

Hosting: **live on GitHub Pages** at https://benkrohnhansen.github.io/manga-reader/ (repo
`benkrohnhansen/manga-reader`, `main`; `.github/workflows/pages.yml` deploys every push, so a
push reaches the iPad and phone on their next online launch).

## Layout

- `downloader/` — `pack.py`: chapter folders -> CBZ files (Python, stdlib only)
- `pages/` — chapter page images with the right chapter numbers, input of `pack.py` (local data)
- `library/` — packed CBZs (local data, keep out of git)
- `app/` — the PWA (`js/`: db, zip, importer, reader, translator, tutor, voice, ui, claude, settings, main,
  vocab, study, gravity, learn, kanji)
- `vocab/` — Study vocab files (`tools/vocab/ch070.py` writes the chapter 70 one)
- `tools/vendor-build/` — bundles the Anthropic SDK; `tools/test/` — headless-Chrome e2e
  test (`node e2e.mjs <fixtures> [shots]`), `phone.mjs` (layout check on phone sizes); `tools/stamp_sw.py` — SW cache version
- Bump the service-worker cache by running `tools/stamp_sw.py` after changing app files
  (the Pages workflow does this); add new app files to the `FILES` list in `app/sw.js`.
