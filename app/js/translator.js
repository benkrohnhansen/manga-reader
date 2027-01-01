// Voice-first translation on the page.
//
// One faint button in the bottom-right corner opens the tutor; its mic (English) writes into
// the tutor's box while the screen edge glows, and the send button sends. Japanese typed
// into the tutor's box is translated here instead:
//   one Japanese word  -> word card
//   a Japanese phrase  -> line card
//   English            -> the tutor, with the question asked
// With OCR, tapping a
// word on the page gives a word card for it (in the context of its bubble), and "Whole
// line" on that card translates the bubble. Cards for something on the page sit next to
// it. Every translation is saved per page in IndexedDB.

import * as db from "./db.js";
import * as settings from "./settings.js";
import { MODELS } from "./settings.js";
import { translate, TranslateError } from "./claude.js";
import { el, ja } from "./ui.js";
import { blockText, isTextBlock, pageTranscript, locate, words } from "./pagetext.js";
import { openKanji, hasKanji } from "./kanji.js";

/** One Japanese word (maybe with a particle), not a phrase: uses the word model. */
const isOneWord = (s) => hasJapanese(s) && s.length <= 8 && words(s).filter((w) => w.word && !/^[はがをにのとでへもねよ]$/.test(w.text)).length === 1;

const $ = (id) => document.getElementById(id);
const modelLabel = (id) => MODELS.find((m) => id?.startsWith(m.id))?.label ?? id;

export const hasJapanese = (s) => /[぀-ヿ㐀-鿿]/.test(s);

export class Translator {
  /**
   * @param {object} opts
   * @param {(ctx, page:number) => Promise<Blob|null>} opts.getPageImage
   * @param {object} opts.tutor  the Tutor (asked when the learner speaks English, or taps Explain / Ask tutor)
   */
  constructor({ getPageImage, tutor }) {
    this.getPageImage = getPageImage;
    this.tutor = tutor;
    this.root = $("view-reader");
    this.tutorBtn = $("page-tutor");
    this.pill = $("listen-pill");
    this.pillLabel = this.pill.querySelector(".lp-label");
    this.pillText = this.pill.querySelector(".lp-text");
    this.pillHint = this.pill.querySelector(".lp-hint");
    this.pillAct = this.pill.querySelector(".lp-act");
    this.pillAct.addEventListener("click", () => this.pillAction?.());
    this.cardEl = $("pcard");
    this.ctx = null;
    this.busy = 0;
    // What on the page the card is about: { page, index (block), start, end } (start/end:
    // the word's characters in the block's text; null for the whole bubble), or null.
    this.sel = null;
    this.onSelection = null; // set by the reader: redraw the highlight
    this.anchorRect = null;  // set by the reader: () => DOMRect of the highlight, or null

    this.tutorBtn.addEventListener("click", () => this.tutor.toggle());
    this.tutor.onListening = (on) => this.setListening(on);
    document.addEventListener("pointerdown", (e) => {
      // Tapping elsewhere on the page puts the card away.
      if (!this.cardEl.hidden && !e.target.closest("#pcard, #page-tutor, #tutor, #listen-pill")) this.hideCard();
    }, true);
  }

  toast(text) { this.onToast?.(text); }

  // ---------------------------------------------------------------- context

  setContext(ctx) {
    const prev = this.ctx;
    this.ctx = ctx;
    const moved = !prev || prev.seriesId !== ctx.seriesId || prev.chapter !== ctx.chapter || prev.pages.join() !== ctx.pages.join();
    if (moved) this.hideCard();
  }

  pagesLabel(ctx = this.ctx) {
    return ctx.pages.length === 2 ? `pages ${ctx.pages[0] + 1}–${ctx.pages[1] + 1}` : `page ${ctx.pages[0] + 1}`;
  }

  /** Translations saved for the pages on screen, newest first. */
  async history(ctx = this.ctx) {
    if (!ctx) return [];
    const lists = await Promise.all(ctx.pages.map((p) => db.getPageTranslations(ctx.seriesId, ctx.chapter, p)));
    return lists.flat().sort((a, b) => b.createdAt - a.createdAt);
  }

  // ---------------------------------------------------------------- mic

  /** The tutor's mic went on or off: glow the screen edge. */
  setListening(on) {
    this.root.classList.toggle("listening", on);
    if (on) this.hideCard();
  }

  // ---------------------------------------------------------------- translate

  // ---------------------------------------------------------------- bubbles and words (OCR)

  /** A whole text block: show its saved translation, or translate it. */
  async translateBlock({ page, index, block }) {
    if (!this.ctx) return;
    const text = blockText(block);
    if (!text) return;
    const sel = { page, index, start: null, end: null };
    this.setSelection(sel);
    const saved = (await this.history()).find((t) => t.source === "page" && t.input === text);
    if (this.sel !== sel) return; // something else was tapped meanwhile
    if (saved) return this.showItem(saved, sel);
    this.run(text, { source: "page", page, box: block.box, sel });
  }

  /** A word tapped in a text block ({ text, start, end } from wordAt). */
  async translateWord({ page, index, block, word }) {
    if (!this.ctx) return;
    const line = blockText(block);
    const sel = { page, index, start: word.start, end: word.end };
    this.setSelection(sel);
    const saved = (await this.history()).find((t) => t.source === "word" && t.line === line &&
      t.start < word.end && t.end > word.start && (t.input === word.text || t.result.japanese.includes(word.text)));
    if (this.sel !== sel) return; // a double tap already asked for the whole bubble
    if (saved) return this.showItem(saved, { page, index, start: saved.start, end: saved.end });
    this.run(word.text, { source: "word", page, box: block.box, sel, line, block });
  }

  /** Translate the bubble a word is in (its OCR block if on screen, else its text). */
  wholeBubble(page, index, line) {
    this.busy++; // a word still being translated no longer opens its card
    this.pill.hidden = true;
    const block = this.ctx?.ocr?.[this.ctx.pages.indexOf(page)]?.blocks?.[index];
    if (block) this.translateBlock({ page, index, block });
    else if (line) this.run(line, { source: "typed" });
  }

  setSelection(sel) {
    this.sel = sel;
    this.onSelection?.();
  }

    // ---------------------------------------------------------------- translate

  /**
   * @param {string} input
   * @param {object} [opts]
   * @param {boolean} [opts.spoken]  from the page mic
   * @param {"voice"|"typed"|"page"|"word"} [opts.source]  page: a bubble's OCR text; word: a word tapped in one
   * @param {object} [opts.sel]      what is highlighted on the page
   * @param {string} [opts.line]     for a word: its bubble's text
   */
  async run(input, { spoken = false, source = spoken ? "voice" : "typed", page, box, sel = null, line = "", block = null } = {}) {
    input = input.trim();
    if (!input || !this.ctx) return;
    const ctx = this.ctx;
    const token = ++this.busy;
    if (!sel) this.setSelection(null);
    this.pill.hidden = false;
    this.pill.classList.add("working");
    this.pillLabel.textContent = sel ? "On the page" : spoken ? "Heard" : "Typed";
    this.pillText.textContent = input.length > 32 ? `…${input.slice(-32)}` : input;
    this.pillHint.textContent = "translating…";
    // A tapped word: "Whole bubble" is there at once, no need to wait for the word.
    const whole = source === "word" && sel;
    this.pillAct.hidden = !whole;
    this.pillAction = whole ? () => this.wholeBubble(sel.page, sel.index, line) : null;

    try {
      const earlier = (await this.history(ctx)).slice(0, 8).reverse()
        .map((t) => ({ input: t.result.japanese || t.input, translation: t.result.translation }));
      const pageImages = settings.get("sendPage")
        ? (await Promise.all(ctx.pages.map((p) => this.getPageImage(ctx, p)))).filter(Boolean)
        : [];
      const res = await translate({
        text: input, seriesTitle: ctx.seriesTitle, chapterTitle: ctx.chapterTitle,
        pages: this.pagesLabel(ctx), earlier, pageImages, source, line, pageText: pageTranscript(ctx),
        ...(source === "word" || isOneWord(input) ? { model: settings.get("wordModel"), use: "word" } : { model: settings.get("model"), use: "line" }),
      });
      // Put away or overtaken meanwhile: still save it (it was paid for), just don't show it.
      const stale = token !== this.busy;
      if (!stale) this.pill.hidden = true;
      if (res.result.kind === "english") {
        if (!stale) this.tutor.ask(res.result.question || input, { spoken, heard: input });
        return;
      }
      // A tapped word: Claude may read it as a longer or shorter word (海賊 -> 海賊王); move
      // the highlight to match.
      if (source === "word" && sel) {
        const at = locate(line, res.result.japanese, sel.start, sel.end);
        if (at) sel = { ...sel, ...at };
      }
      const item = {
        seriesId: ctx.seriesId, chapter: ctx.chapter, page: page ?? ctx.pages[0], pages: ctx.pages,
        input, spoken, source, box, result: res.result, model: res.model, usage: res.usage, withPage: pageImages.length > 0,
        ...(sel ? { block: sel.index } : {}),
        ...(source === "word" ? { line, start: sel.start, end: sel.end } : {}),
      };
      await db.addTranslation(item);
      this.tutor.refreshHistory();
      if (!stale && this.sameCtx(ctx)) this.showItem(item, sel);
    } catch (err) {
      if (token !== this.busy) return;
      if (!(err instanceof TranslateError)) console.error(err);
      this.pill.hidden = true;
      if (!this.sameCtx(ctx)) return;
      this.showError(err instanceof TranslateError ? err.message : `Something went wrong: ${err.message || err}`);
    }
  }

  sameCtx(ctx) {
    const c = this.ctx;
    return c && c.seriesId === ctx.seriesId && c.chapter === ctx.chapter && c.pages.join() === ctx.pages.join();
  }

  // ---------------------------------------------------------------- cards

  /**
   * A card about something on the page sits next to its bubble and never on it, so the
   * bubble can still be read: to the right if there is room (the already-read side in
   * manga), else the left, below or above. If none of those has room for the whole card,
   * it takes the roomiest of them and gets narrower or scrolls. Other cards sit in the
   * bottom corner away from the tutor. Always clear of the tutor and the toolbars.
   */
  placeCard() {
    const card = this.cardEl;
    card.classList.toggle("at-left", this.tutor.isOpen && this.tutor.side === "right");
    card.style.left = card.style.top = card.style.width = card.style.maxHeight = "";
    const a = this.sel && this.anchorRect?.();
    if (!a || card.hidden || !a.width) {
      card.classList.remove("anchored");
      return;
    }
    card.classList.add("anchored");
    const R = this.root.getBoundingClientRect();
    const chrome = !this.root.classList.contains("chrome-hidden");
    const m = 10, gap = 10;
    let minX = R.left + m, maxX = R.right - m;
    const minY = R.top + (chrome ? 64 : m), maxY = R.bottom - (chrome ? 64 : m);
    if (this.tutor.isOpen) {
      const t = this.tutor.panel.getBoundingClientRect();
      if (this.tutor.side === "left") minX = Math.max(minX, t.right + m);
      else maxX = Math.min(maxX, t.left - m);
    }
    const W = card.offsetWidth, H = card.offsetHeight;
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));
    const room = {
      right: maxX - (a.right + gap), left: a.left - gap - minX,
      below: maxY - (a.bottom + gap), above: a.top - gap - minY,
    };
    const across = (side) => side === "right" || side === "left";
    const fits = (side) => room[side] >= (across(side) ? W : H);
    // Share of the card that fits on each side, when nothing fits whole.
    const share = (side) => room[side] / (across(side) ? W : H);
    const side = ["right", "left", "below", "above"].find(fits) ??
      ["right", "left", "below", "above"].reduce((x, y) => (share(y) > share(x) ? y : x));
    let x, y;
    if (across(side)) {
      const w = Math.min(W, Math.max(room[side], 140));
      if (w < W) card.style.width = `${w}px`;
      x = side === "right" ? a.right + gap : a.left - gap - w;
      y = clamp(a.top, minY, Math.max(minY, maxY - card.offsetHeight));
    } else {
      const h = Math.min(H, Math.max(room[side], 100));
      if (h < H) card.style.maxHeight = `${h}px`;
      y = side === "below" ? a.bottom + gap : a.top - gap - h;
      x = clamp(a.left + a.width / 2 - W / 2, minX, Math.max(minX, maxX - W));
    }
    card.style.left = `${x - R.left}px`;
    card.style.top = `${y - R.top}px`;
  }

  hideCard() {
    this.busy++; // a translation still on its way no longer opens a card
    this.pill.hidden = true;
    this.setSelection(null);
    this.cardEl.hidden = true;
    this.cardEl.replaceChildren();
    this.placeCard();
  }

  showError(message) {
    this.cardEl.className = "pcard error";
    this.cardEl.replaceChildren(el("div", { class: "pc-label" }, "Couldn't translate"), el("p", { class: "pc-msg" }, message), this.closeBtn());
    this.cardEl.hidden = false;
    this.placeCard();
  }

  closeBtn() {
    return el("button", { class: "pc-close", type: "button", "aria-label": "Close", onclick: () => this.hideCard() }, icon("close"));
  }

  label(item) {
    const r = item.result;
    const heard = item.input && item.input !== r.japanese ? item.input : "";
    if (item.source === "page") {
      return el("div", { class: "pc-label" }, r.correction ? ["On the page · OCR read “", ja(item.input), "”"] : "On the page");
    }
    if (item.source === "word") {
      const line = item.line.length > 14 ? `${item.line.slice(0, 13)}…` : item.line;
      return el("div", { class: "pc-label" }, "On the page · in 「", ja(line), "」");
    }
    const how = item.spoken ? "Heard" : "Typed";
    const parts = [heard ? [`${how} “`, ja(heard), "”"] : how];
    if (r.correction) parts.push(" · read as ", ja(r.japanese));
    return el("div", { class: "pc-label" }, parts.flat());
  }

  /** Show a saved or new translation; `sel` highlights what it is about on the page. */
  showItem(item, sel = this.selFor(item)) {
    if (sel !== this.sel) this.setSelection(sel);
    const r = item.result;
    const isWord = r.kind === "word" || (!r.kind && (r.words || []).length === 1);
    const w = (r.words || [])[0];
    // For the kanji explorer: the word itself, or the line's words that have kanji.
    const kanjiWords = isWord
      ? [{ ja: r.japanese || item.input, reading: (w && (w.word === r.japanese || !r.hiragana) ? w.reading : r.hiragana) || "", meaning: r.translation }]
      : (r.words || []).filter((x) => hasKanji(x.word)).map((x) => ({ ja: x.word, reading: x.reading, meaning: x.meaning }));
    const body = isWord
      ? [
          el("div", { class: "pc-head" },
            el("span", { class: "pc-word", lang: "ja" }, r.japanese || item.input),
            el("span", { class: "pc-read" }, ja(r.hiragana), ` · ${r.romaji}`)),
          el("div", { class: "pc-en" }, r.translation),
          w ? el("div", { class: "pc-pos" }, [w.part_of_speech, w.note].filter(Boolean).join(" · ")) : null,
          w && w.dictionary_form && w.dictionary_form !== w.word ? el("div", { class: "pc-sub" }, "Dictionary form: ", ja(w.dictionary_form)) : null,
        ]
      : [
          el("div", { class: "pc-line", lang: "ja" }, r.japanese || item.input),
          el("div", { class: "pc-en serif" }, `“${r.translation}”`),
          r.literal && r.literal !== r.translation ? el("div", { class: "pc-sub" }, `Literally: ${r.literal}`) : null,
          (r.words || []).length > 1 ? el("div", { class: "pc-rule" }) : null,
          (r.words || []).length > 1
            ? el("div", { class: "pc-words" }, r.words.map((x) =>
                el(hasKanji(x.word) ? "button" : "div", {
                  class: `pc-w${hasKanji(x.word) ? " kx-able" : ""}`, type: hasKanji(x.word) ? "button" : null,
                  title: [x.reading, x.dictionary_form !== x.word ? `← ${x.dictionary_form}` : "", x.note, hasKanji(x.word) ? "Tap to explore its kanji" : ""].filter(Boolean).join(" · "),
                  onclick: hasKanji(x.word) ? () => openKanji(kanjiWords, kanjiWords.findIndex((k) => k.ja === x.word)) : null },
                  el("span", { lang: "ja" }, x.word), el("small", {}, x.meaning))))
            : null,
        ];
    const note = r.notes?.[0];

    const explain = el("button", { class: "pc-btn strong", type: "button" }, "Explain");
    explain.addEventListener("click", () => {
      this.hideCard();
      this.tutor.ask(
        `Explain this in context: 「${r.japanese || item.input}」 (“${r.translation}”). Who says it and why that wording? What nuance would I miss?`,
        { display: `Explain 「${r.japanese || item.input}」` });
    });
    let whole = null;
    if (item.source === "word") {
      whole = el("button", { class: "pc-btn", type: "button" }, "Whole line");
      whole.addEventListener("click", () => {
        this.wholeBubble(item.page, item.block, item.line);
      });
    }
    const askBtn = el("button", { class: "pc-btn", type: "button" }, "Ask tutor");
    askBtn.addEventListener("click", () => {
      this.hideCard();
      this.tutor.openWithDraft(`About 「${r.japanese || item.input}」: `);
    });

    const kanjiBtn = kanjiWords.some((k) => hasKanji(k.ja))
      ? el("button", { class: "pc-btn", type: "button", title: "Explore the kanji: parts, meanings, related words", onclick: () => openKanji(kanjiWords) }, "Kanji")
      : null;

    this.cardEl.className = isWord ? "pcard word" : "pcard line";
    this.cardEl.replaceChildren(...[
      this.label(item), this.closeBtn(), ...body,
      note ? el("div", { class: "pc-note" }, note) : null,
      el("div", { class: "pc-actions" }, ...[explain, whole, kanjiBtn, askBtn].filter(Boolean)),
      el("div", { class: "pc-foot" }, `${modelLabel(item.model)}${item.usage ? ` · ${item.usage.input + item.usage.output} tokens` : ""}`),
    ].filter(Boolean));
    this.cardEl.hidden = false;
    this.placeCard();
  }

  /** The highlight for a saved item, if it is on a page on screen. */
  selFor(item) {
    if (item.block === undefined || !this.ctx?.pages.includes(item.page)) return null;
    return item.source === "word"
      ? { page: item.page, index: item.block, start: item.start, end: item.end }
      : { page: item.page, index: item.block, start: null, end: null };
  }
}

export function icon(name) {
  const paths = {
    mic: '<rect x="5" y="1" width="6" height="10" rx="3" stroke="currentColor" stroke-width="1.4"/><path d="M2 8a6 6 0 0 0 12 0M8 14v3" stroke="currentColor" stroke-width="1.4"/>',
    close: '<path d="M2 2l12 12M14 2L2 14" stroke="currentColor" stroke-width="1.4"/>',
  };
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 16 18");
  s.setAttribute("width", "14");
  s.setAttribute("height", "14");
  s.setAttribute("fill", "none");
  s.setAttribute("aria-hidden", "true");
  s.innerHTML = paths[name];
  return s;
}
