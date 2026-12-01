// Kanji explorer: open a word (from a reader card, a Learn card or a word list) and look
// into its kanji: meanings, readings, the parts each is built from (radical, meaning and
// sound parts), how the parts connect to the meaning, simple words that use it, and the
// words in the learner's own Study lists that share it.
//
// Claude explains each kanji once (setting kanjiModel); answers are kept in localStorage,
// so a kanji seen before opens instantly and offline. Any kanji shown in a part, an
// example word or a list word can be tapped to go deeper; ← goes back.

import * as db from "./db.js";
import * as vocab from "./vocab.js";
import { kanjiInfo } from "./claude.js";
import { MODELS } from "./settings.js";
import { el } from "./ui.js";

const KEY = "manga-reader:kanji";
const KANJI = /[㐀-䶿一-鿿豈-﫿]/u;
export const hasKanji = (s) => KANJI.test(s ?? "");
export const kanjiIn = (s) => [...new Set([...(s ?? "")].filter((c) => KANJI.test(c)))];

const modelLabel = (id) => MODELS.find((m) => id?.startsWith(m.id))?.label ?? id;
const wkey = (w) => `${w.ja}|${w.reading ?? ""}`;

// ---------------------------------------------------------------- saved answers

function loadCache() {
  try {
    const c = JSON.parse(localStorage.getItem(KEY) || "null");
    if (c && c.k && c.w) return c;
  } catch {}
  return { k: {}, w: {} };
}
function saveCache(c) {
  try { localStorage.setItem(KEY, JSON.stringify(c)); } catch {} // full storage: still shown, just not kept
}

// ---------------------------------------------------------------- the explorer

class Explorer {
  constructor() {
    this.root = null;
    this.stack = [];      // earlier states, for ←
    this.state = null;    // { words: [{ja, reading, meaning}], wi, chars, ci }
    this.pending = new Map(); // request key -> Promise
    this.errors = new Map();  // request key -> message
    this.listWords = null;    // Study words containing a kanji, loaded on open
    // Keys go to the explorer only while it is open (the reader and Learn use arrows too).
    window.addEventListener("keydown", (e) => {
      if (!this.isOpen) return;
      if (e.target.closest?.("input, textarea, select")) return;
      e.stopImmediatePropagation();
      if (e.key === "Escape") { e.preventDefault(); this.close(); }
      else if (e.key === "Backspace" || (e.key === "ArrowLeft" && e.altKey)) { e.preventDefault(); this.back(); }
      else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        e.preventDefault();
        const s = this.state, n = s.chars.length;
        if (n > 1) this.select(s.wi, (s.ci + (e.key === "ArrowRight" ? 1 : n - 1)) % n);
      }
    }, true);
  }

  get isOpen() { return !!this.root && !this.root.hidden; }

  build() {
    this.body = el("div", { class: "kx-body scroll" });
    this.backBtn = el("button", { class: "btn icon kx-back", type: "button", "aria-label": "Back", title: "Back", onclick: () => this.back() }, "←");
    this.panel = el("div", { class: "kx-panel", role: "dialog", "aria-modal": "true", "aria-label": "Kanji explorer" },
      el("header", { class: "kx-bar" },
        this.backBtn,
        el("span", { class: "kx-kicker" }, "Kanji"),
        el("button", { class: "btn icon", type: "button", "aria-label": "Close", onclick: () => this.close() }, "×")),
      this.body);
    this.root = el("div", { class: "kx", hidden: true }, this.panel);
    this.root.addEventListener("pointerdown", (e) => { if (e.target === this.root) this.close(); });
    // Taps inside must not reach the reader or a Learn card underneath.
    for (const t of ["pointerdown", "pointerup", "click"]) this.panel.addEventListener(t, (e) => e.stopPropagation());
    document.body.append(this.root);
  }

  /** words: [{ ja, reading, meaning }]; opens on words[index]. */
  open(words, index = 0) {
    words = words.filter((w) => hasKanji(w.ja));
    if (!words.length) return;
    if (!this.root) this.build();
    this.stack = [];
    this.listWords = null;
    this.loadListWords();
    this.go({ words, wi: Math.min(index, words.length - 1), ci: 0 });
    this.root.hidden = false;
  }

  /** Go deeper: one kanji on its own. */
  openChar(c) {
    if (this.state.chars[this.state.ci] === c && !this.state.words.length) return;
    this.stack.push(this.state);
    this.go({ words: [], wi: 0, chars: [c], ci: 0 });
    this.body.scrollTop = 0;
  }

  back() {
    if (!this.stack.length) return this.close();
    this.go(this.stack.pop());
  }

  close() {
    if (this.root) this.root.hidden = true;
  }

  select(wi, ci = 0) {
    const s = this.state;
    this.go({ ...s, wi, ci, chars: s.words.length && wi !== s.wi ? undefined : s.chars });
  }

  go(state) {
    const w = state.words[state.wi];
    this.state = { ...state, chars: state.chars ?? kanjiIn(w?.ja) };
    this.render();
    this.fetch();
  }

  async loadListWords() {
    try {
      const [lists, known] = await Promise.all([db.getAllVocab(), vocab.knownMap()]);
      const seen = new Set();
      const out = [];
      for (const l of lists) for (const w of l.words) {
        const k = vocab.wordKey(w);
        if (seen.has(k) || !hasKanji(w.ja)) continue;
        seen.add(k);
        out.push({ ...w, known: vocab.isKnown(known, w) });
      }
      this.listWords = out;
    } catch {
      this.listWords = [];
    }
    if (this.isOpen) this.render();
  }

  /** Ask Claude for what isn't saved yet: the shown word's breakdown and its kanji. */
  need() {
    const cache = loadCache();
    const word = this.state.words[this.state.wi] ?? null;
    const chars = this.state.chars.filter((c) => !cache.k[c]);
    const needWord = !!word && !cache.w[wkey(word)];
    if (!chars.length && !needWord) return null;
    return { word, chars, needWord, key: `${word ? wkey(word) : ""}#${chars.join("")}` };
  }

  fetch() {
    const n = this.need();
    if (!n) return;
    const { word, chars, needWord, key } = n;
    if (this.pending.has(key) || this.errors.has(key)) return;
    const p = kanjiInfo({ chars, word: needWord ? word : null })
      .then((res) => {
        const c = loadCache();
        for (const k of res.kanji) if (k.char && hasKanji(k.char)) c.k[k.char] = { ...k, model: res.model, at: Date.now() };
        if (needWord) c.w[wkey(word)] = { text: res.word, model: res.model };
        // Asked for but missing from the answer: don't ask again and again in a loop.
        const missed = chars.filter((ch) => !c.k[ch]);
        if (missed.length) this.errors.set(key, `Claude didn't explain ${missed.join(" ")}.`);
        saveCache(c);
      })
      .catch((err) => { this.errors.set(key, err.message || String(err)); })
      .finally(() => { this.pending.delete(key); if (this.isOpen) this.render(); });
    this.pending.set(key, p);
    this.render();
  }

  retry() {
    const n = this.need();
    if (n) this.errors.delete(n.key);
    this.fetch();
  }

  // ---------------------------------------------------------------- drawing

  /** Japanese text with each kanji tappable (go deeper). */
  tappable(text, cls = "") {
    const span = el("span", { class: `kx-ja ${cls}`, lang: "ja" });
    for (const ch of text) {
      if (hasKanji(ch)) {
        span.append(el("button", { class: "kx-k", type: "button", title: `Explore ${ch}`, onclick: () => this.openChar(ch) }, ch));
      } else span.append(ch);
    }
    return span;
  }

  render() {
    const cache = loadCache();
    const s = this.state;
    const word = s.words[s.wi] ?? null;
    const ch = s.chars[s.ci];
    const info = cache.k[ch];
    const n = this.need();
    const loading = !!n && this.pending.has(n.key);
    const error = n ? this.errors.get(n.key) : null;
    this.backBtn.style.visibility = this.stack.length ? "visible" : "hidden";

    const parts = [];

    // Several words (a line card): pick one.
    if (s.words.length > 1) {
      parts.push(el("div", { class: "kx-words-pick" }, s.words.map((w, i) =>
        el("button", { class: `kx-chip${i === s.wi ? " on" : ""}`, type: "button", lang: "ja", onclick: () => this.select(i) }, w.ja))));
    }

    if (word) {
      const wb = cache.w[wkey(word)];
      parts.push(el("section", { class: "kx-word" },
        el("div", { class: "kx-word-head" },
          el("span", { class: "kx-word-ja", lang: "ja" }, word.ja),
          word.reading ? el("span", { class: "kx-word-read", lang: "ja" }, word.reading) : null),
        word.meaning ? el("div", { class: "kx-word-en" }, word.meaning) : null,
        wb?.text ? el("p", { class: "kx-word-note" }, wb.text) : loading ? el("p", { class: "kx-word-note faint" }, "Asking Claude…") : null));
    }

    // The word's kanji, one tab each.
    if (s.chars.length > 1) {
      parts.push(el("div", { class: "kx-tabs", role: "tablist" }, s.chars.map((c, i) =>
        el("button", { class: `kx-tab${i === s.ci ? " on" : ""}`, type: "button", role: "tab", lang: "ja",
          "aria-selected": String(i === s.ci), onclick: () => this.select(s.wi, i) }, c))));
    }

    // One kanji.
    const head = el("section", { class: "kx-head" },
      el("div", { class: "kx-glyph", lang: "ja" }, ch),
      el("div", { class: "kx-facts" },
        info ? el("div", { class: "kx-mean" }, info.meanings.join(" · ")) : el("div", { class: "kx-mean faint" }, loading ? "Asking Claude…" : "Not looked up yet"),
        info?.on?.length ? el("div", { class: "kx-read" }, el("span", { class: "kx-lab" }, "On"), el("span", { lang: "ja" }, info.on.join("、"))) : null,
        info?.kun?.length ? el("div", { class: "kx-read" }, el("span", { class: "kx-lab" }, "Kun"), el("span", { lang: "ja" }, info.kun.join("、"))) : null,
        info ? el("div", { class: "kx-meta" }, [info.jlpt, info.strokes ? `${info.strokes} strokes` : ""].filter(Boolean).join(" · ")) : null));
    parts.push(head);

    if (info) {
      parts.push(el("section", { class: "kx-sec" },
        el("h3", {}, "Parts"),
        el("div", { class: "kx-parts" }, info.parts.map((p) => {
          const deeper = hasKanji(p.part) && p.part !== ch;
          const tag = [p.radical ? "radical" : "", p.role !== "shape" ? p.role : ""].filter(Boolean).join(" · ");
          return el(deeper ? "button" : "div", { class: `kx-part${deeper ? " go" : ""}`, type: deeper ? "button" : null,
            title: deeper ? `Explore ${p.part}` : null, onclick: deeper ? () => this.openChar(p.part) : null },
            el("span", { class: "kx-part-g", lang: "ja" }, p.part),
            el("span", { class: "kx-part-t" },
              el("span", { class: "kx-part-n" }, p.name),
              p.meaning && p.meaning.toLowerCase() !== p.name.toLowerCase() ? el("span", { class: "kx-part-m" }, p.meaning) : null,
              tag ? el("span", { class: "kx-tag" }, tag) : null));
        })),
        info.story ? el("p", { class: "kx-story" }, info.story) : null));

      parts.push(el("section", { class: "kx-sec" },
        el("h3", {}, "Words"),
        el("ul", { class: "kx-list" }, info.words.map((w) =>
          el("li", {}, this.tappable(w.ja), el("span", { class: "kx-r", lang: "ja" }, w.reading), el("span", { class: "kx-m" }, w.meaning))))));
    }

    const mine = (this.listWords ?? []).filter((w) => w.ja.includes(ch) && (!word || w.ja !== word.ja)).slice(0, 12);
    if (mine.length) {
      parts.push(el("section", { class: "kx-sec" },
        el("h3", {}, "In your word lists"),
        el("ul", { class: "kx-list" }, mine.map((w) =>
          el("li", { class: w.known ? "known" : "" }, this.tappable(w.ja), el("span", { class: "kx-r", lang: "ja" }, w.reading),
            el("span", { class: "kx-m" }, w.meanings.slice(0, 2).join(", ")), w.known ? el("span", { class: "kx-tag" }, "known") : null)))));
    }

    if (error && !loading) {
      parts.push(el("div", { class: "kx-error" }, el("p", {}, error),
        el("button", { class: "btn", type: "button", onclick: () => this.retry() }, "Try again")));
    } else if (loading && !info) {
      parts.push(el("div", { class: "kx-loading" }, el("i"), el("i"), el("i")));
    }

    if (info) parts.push(el("p", { class: "kx-foot" }, `${modelLabel(info.model)} · saved on this device`));

    this.body.replaceChildren(...parts);
  }
}

let explorer = null;
const get = () => (explorer ??= new Explorer());

/** Open the explorer on one word or several (words without kanji are skipped). */
export const openKanji = (words, index = 0) => get().open([words].flat(), index);
export const kanjiOpen = () => explorer?.isOpen ?? false;
