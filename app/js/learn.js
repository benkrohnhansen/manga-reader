// Study → Learn: flashcards. Each card shows a word with furigana; tap (or Space) to see
// its meanings. Swipe right / → if you know it, left / ← if not yet. After the whole list,
// the "not yet" words come round again, round after round, until you know them all.
//
// A word you know in round 1 is marked known for good, like a first-try answer in the game.
// Knowing it in a later round counts as practice only (play the game to prove it).
// Z (or ↶) undoes the last card, including its known mark.
// A presentation remote works too: forward shows the meaning, forward again = know it,
// hold back = undo. Back on a fresh card first shows only its example sentence (a hint),
// back again shows the meaning, and back once more = not yet. While the hint is up, forward
// or → shows the meaning, and forward / → again = know it.
//
// "Words" in the header limits a session to 10/20/30/50 words (setting learnSize), picked at
// random from the words still to learn; "Next" then takes words not seen yet this visit.

import * as db from "./db.js";
import * as settings from "./settings.js";
import * as vocab from "./vocab.js";
import { el } from "./ui.js";
import { rubyEl } from "./study.js";
import { openKanji, kanjiOpen, hasKanji } from "./kanji.js";

const $ = (id) => document.getElementById(id);
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

export class Learn {
  constructor() {
    this.view = $("view-learn");
    this.deck = $("learn-deck");
    $("learn-yes").addEventListener("click", () => this.answer(true));
    $("learn-no").addEventListener("click", () => this.answer(false));
    $("learn-flip").addEventListener("click", () => this.flip());
    $("learn-undo").addEventListener("click", () => this.undo());
    const size = $("learn-size");
    size.value = String(settings.get("learnSize") || 0);
    if (!size.value) size.value = "0";
    size.addEventListener("change", () => {
      settings.set({ learnSize: Number(size.value) || 0 });
      size.blur(); // arrow keys go back to the cards
      if (this.all) { this.seen = new Set(); this.startSession(); }
    });
    document.addEventListener("keydown", (e) => {
      if (this.view.hidden || kanjiOpen() || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.target.closest?.("select, input, textarea")) return;
      const k = e.key;
      // Presentation remote: forward = ArrowDown / PageDown, back = ArrowUp / PageUp, and
      // holding back sends Shift+F5 (then Cmd+Option+P, ignored above as a Meta shortcut).
      const fwd = k === "ArrowDown" || k === "PageDown";
      const back = k === "ArrowUp" || k === "PageUp";
      if (this.state === "done" && (k === "Enter" || fwd) && this.limit && this.left && !this.practice) { e.preventDefault(); this.startSession(); return; }
      if (this.state === "between" && (k === "Enter" || k === " " || k === "ArrowRight" || fwd)) { e.preventDefault(); this.nextRound(); return; }
      const open = this.top?.classList.contains("open"), hint = this.top?.classList.contains("hint");
      if (fwd) { e.preventDefault(); open ? this.answer(true) : this.flip(); } // see the meaning, then "know it"
      else if (back) { e.preventDefault(); open ? this.answer(false) : hint ? this.flip() : this.hint(); } // hint, meaning, then "not yet"
      else if (k === "ArrowRight" && hint && !open) { e.preventDefault(); this.flip(); }
      else if (k === "F5") { e.preventDefault(); this.undo(); }
      else if (k === "ArrowRight" || k === "d") { e.preventDefault(); this.answer(true); }
      else if (k === "ArrowLeft" || k === "a") { e.preventDefault(); this.answer(false); }
      else if (k === " " || k === "Enter") { e.preventDefault(); this.flip(); }
      else if (k === "z" || k === "Backspace") { e.preventDefault(); this.undo(); }
      else if (k === "k" && this.state === "card" && hasKanji(this.word?.ja)) { e.preventDefault(); this.explore(this.word); }
      else if (k === "Escape") { location.hash = "#/study"; }
    });
  }

  async open(seriesId, chapters) {
    this.seriesId = seriesId;
    this.chapters = chapters;
    const lists = (await Promise.all(chapters.map((c) => db.getVocab(seriesId, c)))).filter(Boolean);
    if (!lists.length) { location.hash = "#/study"; return; }
    const known = await vocab.knownMap();
    const seen = new Set();
    this.all = [];
    for (const l of lists) for (const w of l.words) {
      if (seen.has(vocab.wordKey(w))) continue;
      seen.add(vocab.wordKey(w));
      this.all.push(w);
    }
    const title = lists[0].seriesTitle || seriesId;
    $("learn-title").textContent = lists.length === 1 ? `${title} · ${lists[0].chapter}` : `${title} · ${lists.length} chapters`;
    this.seen = new Set(); // words already given a session this visit
    await this.startSession(known);
  }

  get limit() { return Number(settings.get("learnSize")) || 0; }

  /** A session: the words still to learn, or up to `limit` of them not seen yet this visit. */
  async startSession(known) {
    known ??= await vocab.knownMap();
    const toLearn = this.all.filter((w) => !vocab.isKnown(known, w));
    if (!toLearn.length) return this.start([], false);
    let pool = toLearn.filter((w) => !this.seen.has(vocab.wordKey(w)));
    if (!pool.length) { this.seen = new Set(); pool = toLearn; } // been through them all: start over
    const take = this.limit ? shuffle(pool.slice()).slice(0, this.limit) : pool;
    for (const w of take) this.seen.add(vocab.wordKey(w));
    this.left = toLearn.filter((w) => !this.seen.has(vocab.wordKey(w))).length; // for "Next"
    this.start(take, false);
  }

  /** practice: every word is already known; nothing gets recorded. */
  start(words, practice) {
    this.practice = practice;
    this.total = words.length;
    this.round = 1;
    this.queue = shuffle(words.slice());
    this.idx = 0;
    this.notYet = [];
    this.newlyKnown = [];
    this.history = [];
    if (!words.length) return this.showAllKnown();
    this.state = "card";
    this.render();
  }

  get word() { return this.queue[this.idx]; }

  // ---------------------------------------------------------------- answers

  async answer(know, { flyFrom } = {}) {
    if (this.state !== "card" || !this.word || this.busy) return;
    this.busy = true;
    const word = this.word;
    const prev = (await vocab.knownMap()).get(vocab.wordKey(word)) ?? null;
    this.history.push({ round: this.round, queue: this.queue, idx: this.idx, notYet: this.notYet.slice(), newlyKnown: this.newlyKnown.slice(), word, prev });
    if (!this.practice) {
      const firstTry = know && this.round === 1;
      await vocab.recordResults([{ word, firstTry, right: know ? 1 : 0, wrong: know ? 0 : 1 }]);
      if (firstTry && !prev?.known) this.newlyKnown.push(word);
    }
    if (!know) this.notYet.push(word);
    await this.flyOut(know, flyFrom);
    this.idx++;
    this.busy = false;
    if (this.idx >= this.queue.length) this.endRound();
    else this.render();
  }

  async undo() {
    const h = this.history.pop();
    if (!h || this.busy) return;
    if (!this.practice) await db.putKnown(h.prev ?? { key: vocab.wordKey(h.word), ja: h.word.ja, reading: h.word.reading, known: false, at: 0, right: 0, wrong: 0 });
    Object.assign(this, { round: h.round, queue: h.queue, idx: h.idx, notYet: h.notYet, newlyKnown: h.newlyKnown, state: "card" });
    this.render({ from: "undo" });
  }

  endRound() {
    if (!this.notYet.length) return this.showDone();
    this.state = "between";
    this.updateBar();
    const knownNow = this.total - this.notYet.length;
    this.deck.replaceChildren(el("div", { class: "lc lc-msg" },
      el("p", { class: "pc-kicker" }, `Round ${this.round} done`),
      el("h2", {}, `${this.notYet.length} to go`),
      el("p", { class: "muted" }, `You know ${knownNow} of ${this.total}.${this.round === 1 && this.newlyKnown.length ? ` ${this.newlyKnown.length} marked known.` : ""} Next round: only the ones you didn't know.`),
      el("div", { class: "row" }, el("button", { class: "btn primary", type: "button", onclick: () => this.nextRound() }, `Round ${this.round + 1} →`))));
    this.setButtons(false);
  }

  nextRound() {
    if (this.state !== "between") return;
    // Undo still works across rounds: each history entry holds its own round's queue.
    this.round++;
    this.queue = shuffle(this.notYet.slice());
    this.notYet = [];
    this.idx = 0;
    this.state = "card";
    this.render();
  }

  showDone() {
    this.state = "done";
    this.updateBar();
    const hash = `${encodeURIComponent(this.seriesId)}/${this.chapters.join(",")}`;
    this.deck.replaceChildren(el("div", { class: "lc lc-msg" },
      el("p", { class: "pc-kicker" }, this.round === 1 ? "One round" : `${this.round} rounds`),
      el("h2", {}, "You know them all"),
      el("p", { class: "muted" }, this.practice
        ? `${this.total} words reviewed.`
        : `${this.total} words · ${this.newlyKnown.length} marked known. The rest stay in the game until you answer them there on the first try.`),
      !this.practice && this.limit && this.left ? el("p", { class: "muted" }, `${this.left} more to learn in this list.`) : null,
      el("div", { class: "row" },
        !this.practice && this.limit && this.left
          ? el("button", { class: "btn primary", type: "button", onclick: () => this.startSession() }, `Next ${Math.min(this.limit, this.left)} →`)
          : null,
        el("a", { class: `btn${!this.practice && this.limit && this.left ? "" : " primary"}`, href: `#/play/${hash}` }, "Play"),
        el("button", { class: "btn", type: "button", onclick: () => this.open(this.seriesId, this.chapters) }, "Again"),
        el("a", { class: "btn", href: "#/study" }, "Back"))));
    this.setButtons(false);
  }

  showAllKnown() {
    this.state = "done";
    this.updateBar();
    this.deck.replaceChildren(el("div", { class: "lc lc-msg" },
      el("h2", {}, "Every word here is known"),
      el("p", { class: "muted" }, `${this.all.length} words. Review them anyway? Nothing gets un-marked.`),
      el("div", { class: "row" },
        el("button", { class: "btn primary", type: "button", onclick: () => this.start(this.all, true) }, "Review all"),
        el("a", { class: "btn", href: "#/study" }, "Back"))));
    this.setButtons(false);
  }

  // ---------------------------------------------------------------- drawing

  setButtons(on) {
    for (const id of ["learn-yes", "learn-no", "learn-flip"]) $(id).disabled = !on;
    $("learn-undo").disabled = !this.history.length;
  }

  updateBar() {
    const n = this.queue.length;
    $("learn-count").textContent = this.state === "card" ? `${this.round > 1 ? `Round ${this.round} · ` : ""}${this.idx + 1} / ${n}` : "";
    const done = this.state === "done" ? 1 : Math.min(1, this.idx / Math.max(1, n));
    $("learn-bar").style.width = `${done * 100}%`;
  }

  explore(word) {
    openKanji({ ja: word.ja, reading: word.reading, meaning: word.meanings.slice(0, 3).join(", ") });
  }

  card(word) {
    const kx = hasKanji(word.ja)
      ? el("button", { class: "lc-kanji", type: "button", title: "Explore the kanji (K)", onclick: () => this.explore(word) }, "Kanji")
      : null;
    // Keep the press on the button from starting a swipe or flipping the card.
    kx?.addEventListener("pointerdown", (e) => e.stopPropagation());
    const c = el("div", { class: "lc" }, kx,
      el("div", { class: "lc-stamp yes" }, "Know it"),
      el("div", { class: "lc-stamp no" }, "Not yet"),
      el("div", { class: "lc-front" },
        word.pos ? el("span", { class: "lc-pos" }, word.pos) : null,
        el("div", { class: "lc-word" }, rubyEl(word))),
      word.example ? el("p", { class: "lc-ex lc-hint", lang: "ja" }, word.example) : null,
      el("div", { class: "lc-back" },
        el("p", { class: "lc-mean" }, word.meanings.join(" · ")),
        word.example ? el("p", { class: "lc-ex", lang: "ja" }, word.example, word.page != null ? el("span", { class: "wl-page" }, `p. ${word.page + 1}`) : null) : null,
        word.note ? el("p", { class: "lc-note" }, word.note) : null),
      el("p", { class: "lc-tap muted small" }, "Tap to see the meaning"));
    return c;
  }

  render({ from } = {}) {
    const next = this.queue[this.idx + 1];
    const behind = next ? this.card(next) : null;
    behind?.classList.add("behind");
    const top = this.card(this.word);
    if (from === "undo") top.classList.add("from-undo");
    this.top = top;
    this.deck.replaceChildren(...[behind, top].filter(Boolean));
    this.drag(top);
    this.setButtons(true);
    $("learn-flip").textContent = "Show meaning";
    this.updateBar();
  }

  flip() {
    if (this.state !== "card" || !this.top) return;
    const open = this.top.classList.toggle("open");
    if (!open) this.top.classList.remove("hint");
    $("learn-flip").textContent = open ? "Hide meaning" : "Show meaning";
  }

  /** Show only the example sentence, so the meaning can be recalled from context. */
  hint() {
    if (this.state !== "card" || !this.top) return;
    if (!this.word?.example) { this.flip(); return; } // nothing to hint with: show the meaning
    this.top.classList.add("hint");
  }

  flyOut(know, from = 0) {
    const c = this.top;
    if (!c) return Promise.resolve();
    const w = this.deck.clientWidth || 600;
    c.classList.add(know ? "go-yes" : "go-no");
    c.style.transition = "transform 0.28s ease-in, opacity 0.28s ease-in";
    c.style.transform = `translateX(${(know ? 1 : -1) * (w * 0.9 + 200)}px) rotate(${(know ? 1 : -1) * 18}deg)`;
    c.style.opacity = "0";
    this.deck.querySelector(".lc.behind")?.classList.add("rise");
    return new Promise((r) => setTimeout(r, 230));
  }

  /** Swipe with a finger, pen or mouse; a tap without a drag flips the card. */
  drag(c) {
    let x0 = 0, y0 = 0, t0 = 0, dx = 0, id = null;
    const stage = this.view;
    const move = (e) => {
      if (e.pointerId !== id) return;
      dx = e.clientX - x0;
      const dy = e.clientY - y0;
      c.style.transform = `translate(${dx}px, ${dy * 0.15}px) rotate(${dx / 22}deg)`;
      const k = Math.min(1, Math.abs(dx) / 120);
      c.style.setProperty("--yes", dx > 0 ? k : 0);
      c.style.setProperty("--no", dx < 0 ? k : 0);
      stage.style.setProperty("--yes", dx > 0 ? k : 0);
      stage.style.setProperty("--no", dx < 0 ? k : 0);
    };
    const up = (e) => {
      if (e.pointerId !== id) return;
      id = null;
      c.releasePointerCapture?.(e.pointerId);
      stage.style.setProperty("--yes", 0);
      stage.style.setProperty("--no", 0);
      const v = Math.abs(dx) / Math.max(1, performance.now() - t0);
      if (Math.abs(dx) < 6) { c.style.transform = ""; this.flip(); return; }
      if (Math.abs(dx) > Math.min(140, c.clientWidth * 0.28) || (v > 0.6 && Math.abs(dx) > 40)) { this.answer(dx > 0, { flyFrom: dx }); return; }
      c.style.transition = "transform 0.2s ease";
      c.style.transform = "";
      c.style.setProperty("--yes", 0);
      c.style.setProperty("--no", 0);
      setTimeout(() => { c.style.transition = ""; }, 220);
    };
    c.addEventListener("pointerdown", (e) => {
      if (this.state !== "card" || this.busy) return;
      id = e.pointerId; x0 = e.clientX; y0 = e.clientY; t0 = performance.now(); dx = 0;
      c.style.transition = "";
      c.setPointerCapture?.(e.pointerId);
    });
    c.addEventListener("pointermove", move);
    c.addEventListener("pointerup", up);
    c.addEventListener("pointercancel", up);
  }
}
