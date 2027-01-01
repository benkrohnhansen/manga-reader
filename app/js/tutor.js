// The tutor: a glass side panel over the page, on the left by default. ⇄ moves it to the
// other side (remembered). Its own mic listens in English until tapped again and writes into
// the box; nothing is sent until the send button (or Enter) is pressed.
// The conversation lasts until the series changes or "New" is tapped. Page images go with
// the first question asked on each new page, so the tutor can see what is happening.

import * as db from "./db.js";
import * as settings from "./settings.js";
import { tutor as askClaude, imageBlock, TranslateError } from "./claude.js";
import { Listener } from "./voice.js";
import { el, ja, rich } from "./ui.js";
import { hasJapanese } from "./translator.js";
import { pageTranscript } from "./pagetext.js";
import { hideKeyboard } from "./viewport.js";

// The "I'm lost" button. The chapter's text up to the page goes along (see lost()).
const LOST = `I'm lost. Catch me up so I can go on reading:
- First, in two or three sentences, what has happened in this chapter so far and where we are now.
- Then what is going on on the pages I'm looking at: who is here, who is talking to whom, what they want, and the point of what is said.
- Then, only if there is one, the thing most likely to have confused me (an unclear speaker, a left-out subject, a name, a joke, a reference to something earlier).
Explain it in plain English, quoting Japanese only where it helps. If something isn't clear from the pages or the text, say so instead of guessing.`;

const touchScreen = matchMedia("(pointer: coarse)");

const $ = (id) => document.getElementById(id);

export class Tutor {
  constructor({ getPageImage }) {
    this.getPageImage = getPageImage;
    this.panel = $("tutor");
    this.root = $("view-reader");
    this.thread = $("tu-thread");
    this.where = $("tu-where");
    this.text = $("tu-text");
    this.micBtn = $("tu-mic");
    this.sendBtn = $("tu-send");
    this.toggleBtn = $("tutor-toggle");
    this.translator = null; // set by main.js (typed Japanese goes there)
    this.ctx = null;
    this.msgs = [];         // { role, text, display?, spoken?, content (API form) }
    this.lastPagesKey = ""; // pages whose images were last sent
    this.abort = null;

    this.side = settings.get("tutorSide") === "right" ? "right" : "left";
    this.applySide();

    $("tu-close").addEventListener("click", () => this.close());
    $("tu-swap").addEventListener("click", () => this.swap());
    $("tu-new").addEventListener("click", () => this.reset());
    this.toggleBtn.addEventListener("click", () => (this.isOpen || touchScreen.matches ? this.toggle() : this.focusInput()));
    this.sendBtn.addEventListener("click", () => this.submit());
    this.micBtn.addEventListener("click", () => this.tapMic());
    $("tu-lost").addEventListener("click", () => this.lost());
    // Safari takes the focus from the box as soon as a button is pressed; the keyboard then
    // closes and the button moves away before the tap lands. Keep the focus until the click.
    for (const b of [this.micBtn, this.sendBtn]) b.addEventListener("mousedown", (e) => e.preventDefault());
    this.text.addEventListener("input", () => {
      if (this.listener.listening) { // typing wins; go on listening after it
        this.listener.hold();
        this.markDraft();
      } else this.listener.drop();
      this.updateButtons();
    });
    // Width changes rewrap the text; the keyboard changes the height: keep the latest answer in view.
    this.atEnd = true;
    this.thread.addEventListener("scroll", () => {
      this.atEnd = this.thread.scrollHeight - this.thread.scrollTop - this.thread.clientHeight < 60;
    });
    new ResizeObserver(() => {
      const atEnd = this.atEnd;
      this.fit();
      if (atEnd && this.msgs.length) this.thread.scrollTop = this.thread.scrollHeight;
    }).observe(this.panel);
    // With the keyboard open, iOS lets a drag slide the whole app around. Only real scrollers may move.
    this.panel.addEventListener("touchmove", (e) => {
      if (!this.root.classList.contains("kb-open") || e.target.closest("textarea")) return;
      if (e.target.closest("#tu-thread") && this.thread.scrollHeight > this.thread.clientHeight) return;
      if (e.cancelable) e.preventDefault();
    }, { passive: false });
    this.text.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        this.submit();
      } else if (e.key === "Escape" && !this.listener.listening) {
        this.text.blur();
      }
    });

    this.listener = new Listener({
      lang: "en-US",
      onState: (on) => {
        this.panel.classList.toggle("listening", on);
        this.micBtn.classList.toggle("on", on);
        this.micBtn.setAttribute("aria-label", on ? "Stop listening" : "Talk to the tutor");
        this.micBtn.setAttribute("aria-pressed", String(on));
        if (on) this.markDraft();
        else if (this.text.value.trim()) this.text.value = this.text.value.trimEnd() + " "; // ready to type or dictate more
        this.updateButtons();
        this.onListening?.(on);
      },
      // Dictation goes after whatever is already in the box (e.g. the "About 「…」:" draft).
      onText: (t) => {
        if (t) this.dictated = true;
        this.text.value = [this.draftBefore, t].filter(Boolean).join(/\s$/.test(this.draftBefore) ? "" : " ");
        if (t && !this.listener.listening) this.text.value += " "; // the last words, just after stopping
        this.updateButtons();
        this.text.scrollTop = this.text.scrollHeight;
      },
      // Stopping keeps the text in the box: send it with the send button or Enter.
      onDone: () => {},
      onCancel: () => { this.text.value = this.draftBefore || ""; this.dictated = false; this.updateButtons(); },
      onReady: (ready) => this.panel.classList.toggle("starting", !ready),
      onResume: () => this.markDraft(),
      onError: (m) => this.onToast?.(m),
    });

    this.updateButtons();
  }

  get isOpen() { return !this.panel.hidden; }

  // ---------------------------------------------------------------- panel

  open() {
    if (this.isOpen) return;
    this.panel.hidden = false;
    this.fit();
    this.root.classList.add("tutor-open");
    this.toggleBtn.classList.add("on");
    this.translator?.placeCard();
    if (!this.msgs.length) this.renderThread();
  }

  close() {
    this.listener.stop({ now: true });
    this.panel.hidden = true;
    this.root.classList.remove("tutor-open");
    this.toggleBtn.classList.remove("on");
    this.text.blur();
    this.translator?.placeCard();
  }

  /** What is in the box now stays; dictation is added after it. */
  markDraft() {
    this.draftBefore = this.text.value.replace(/\s+$/, " ").trimStart();
  }

  /** The mic button. Where the app can't listen, the keyboard's own dictation key is the way. */
  tapMic() {
    if (this.listener.blocked) {
      this.text.focus({ preventScroll: true });
      this.onToast?.("Use the mic key on the keyboard to dictate here.");
      return;
    }
    hideKeyboard(); // the keyboard and the recogniser would both write into the box
    this.listener.toggle();
  }

  /** M: open the tutor and listen, or stop (the text stays in the box). */
  toggleMic() {
    if (!this.listener.listening) this.open();
    this.listener.toggle();
  }

  /** The corner button: open the tutor (no keyboard, so the mic is one tap away), or close it. */
  toggle() {
    this.isOpen ? this.close() : this.open();
  }

  /** T hotkey and the Tutor button: open (if needed) and put the cursor in the text box. */
  focusInput() {
    this.open();
    // At once, not in a timer: iOS only shows the keyboard during the tap itself.
    this.text.focus({ preventScroll: true });
  }

  openWithDraft(text) {
    this.text.value = text;
    this.updateButtons();
    this.focusInput();
    const n = text.length;
    this.text.setSelectionRange(n, n);
  }

  swap() {
    this.side = this.side === "left" ? "right" : "left";
    settings.set({ tutorSide: this.side });
    this.applySide();
    this.translator?.placeCard();
  }

  applySide() {
    this.panel.dataset.side = this.side;
    this.root.dataset.tutorSide = this.side;
    $("tu-swap").setAttribute("aria-label", `Move the tutor to the ${this.side === "left" ? "right" : "left"} side`);
  }

  reset() {
    this.abort?.abort();
    this.msgs = [];
    this.lastPagesKey = "";
    this.renderThread();
  }

  /** Mic and send are always there; send is enabled once there is text (also while listening). */
  updateButtons() {
    const has = this.text.value.trim().length > 0;
    this.sendBtn.disabled = !has;
    this.fit();
  }

  /** Grow the text box with its text; scroll (thin scrollbar) once it reaches its maximum. */
  fit() {
    const t = this.text;
    if (!t.offsetParent) return; // hidden: measured again when shown
    t.style.height = "auto";
    const max = parseFloat(getComputedStyle(t).maxHeight) || Infinity;
    const h = t.scrollHeight + (t.offsetHeight - t.clientHeight);
    t.style.height = `${Math.min(h, max)}px`;
    t.classList.toggle("overflowing", h > max + 1);
  }

  // ---------------------------------------------------------------- context

  setContext(ctx) {
    if (this.ctx && this.ctx.seriesId !== ctx.seriesId) this.reset();
    this.ctx = ctx;
    const p = ctx.pages.length === 2 ? `pages ${ctx.pages[0] + 1}–${ctx.pages[1] + 1}` : `page ${ctx.pages[0] + 1}`;
    this.where.textContent = `${ctx.chapterTitle} · ${p}`;
    this.refreshHistory();
  }

  /** Re-draw the empty state (translations on these pages) when there's no conversation yet. */
  refreshHistory() {
    if (!this.msgs.length && this.isOpen) this.renderThread();
  }

  // ---------------------------------------------------------------- asking

  submit() {
    if (!this.text.value.trim()) return;
    this.listener.stop({ now: true });
    hideKeyboard(); // first: iOS applies a pending autocorrection when the box loses the focus
    const text = this.text.value.trim();
    if (!text) return;
    const spoken = !!this.dictated;
    this.dictated = false;
    this.text.value = "";
    this.updateButtons();
    // A line of Japanese typed here is translated like a spoken one, not sent to the tutor.
    if (!spoken && hasJapanese(text) && !/[A-Za-z]{2,}/.test(text) && text.length <= 80 && this.translator) {
      this.translator.run(text, { spoken: false });
      return;
    }
    this.ask(text, { spoken });
  }

  /** "I'm lost": explain what is going on, with the chapter's text up to here. Keeps any draft in the box. */
  async lost() {
    const ctx = this.ctx;
    if (!ctx || this.asking) return;
    this.asking = true; // a second tap while the text is being read
    this.listener.stop({ now: true });
    hideKeyboard();
    try {
      const ocr = await db.getChapterOcr(ctx.seriesId, ctx.chapter).catch(() => []);
      const pages = [...Array(ctx.pages[0]).keys()]; // only earlier pages: no spoilers
      const before = pageTranscript({ pages, ocr: pages.map((p) => ocr[p]) });
      if (ctx !== this.ctx) return; // the page was turned meanwhile
      this.ask(LOST, { display: "I’m lost. What’s going on here?", background: before && `This chapter's earlier pages (OCR):\n${before}` });
    } finally {
      this.asking = false;
    }
  }

  /**
   * Ask the tutor. Opens the panel.
   * @param {string} question  sent to Claude
   * @param {object} [opts]
   * @param {boolean} [opts.spoken]  came from speech recognition
   * @param {string} [opts.heard]    raw recogniser text, when Claude reinterpreted it
   * @param {string} [opts.background]  more context for Claude, not shown
   * @param {string} [opts.display]  what to show in the thread instead of the question
   */
  async ask(question, { spoken = false, heard = "", display = null, background = "" } = {}) {
    if (!this.ctx) return;
    this.open();
    if (this.busy) this.abort?.abort();
    const ctx = this.ctx;

    const pagesKey = `${ctx.seriesId}:${ctx.chapter}:${ctx.pages.join(",")}`;
    const content = [];
    if (pagesKey !== this.lastPagesKey) {
      const blobs = (await Promise.all(ctx.pages.map((p) => this.getPageImage(ctx, p)))).filter(Boolean);
      for (const b of blobs) content.push(await imageBlock(b));
      this.lastPagesKey = pagesKey;
    }
    const lines = (await this.translator?.history(ctx) ?? []).slice(0, 10).reverse();
    const pagesLabel = ctx.pages.length === 2 ? `pages ${ctx.pages[0] + 1}–${ctx.pages[1] + 1}` : `page ${ctx.pages[0] + 1}`;
    let note = `[Reading ${ctx.seriesTitle}, ${ctx.chapterTitle}, ${pagesLabel}.`;
    if (content.length) note += ` ${content.length === 1 ? "The page is" : "The pages are"} attached.`;
    const transcript = content.length ? pageTranscript(ctx) : "";
    if (lines.length) note += ` Lines translated here: ${lines.map((t) => `${t.result.japanese || t.input} = "${t.result.translation}"`).join("; ")}.`;
    note += "]";
    if (background) note += `\n\n${background}`;
    if (transcript) note += `\n\nText on these pages (OCR):\n${transcript}`;
    content.push({ type: "text", text: `${note}\n\n${spoken ? "(Spoken, English speech recognition) " : ""}${question}` });

    this.msgs.push({ role: "user", text: question, display, spoken, heard, content });
    const answer = { role: "assistant", text: "", pending: true };
    this.msgs.push(answer);
    this.renderThread();

    const apiMessages = this.msgs.filter((m) => !m.pending && !m.failed).map((m) =>
      m.role === "user" ? { role: "user", content: m.content } : { role: "assistant", content: m.text });
    // Drop a user turn whose answer failed earlier, so roles keep alternating.
    const clean = [];
    for (const m of apiMessages) {
      if (clean.length && clean.at(-1).role === m.role) clean.pop();
      clean.push(m);
    }

    const abort = new AbortController();
    this.abort = abort;
    this.busy = true;
    let frame = 0;
    try {
      const res = await askClaude({
        messages: clean,
        signal: abort.signal,
        onText: (t) => {
          answer.text = t;
          cancelAnimationFrame(frame);
          frame = requestAnimationFrame(() => this.updateAnswer(answer));
        },
      });
      answer.text = res.text + (res.cutOff ? "\n\n(Cut off.)" : "");
      answer.model = res.model;
    } catch (err) {
      if (!(err instanceof TranslateError)) console.error(err);
      answer.failed = true;
      if (content.some((b) => b.type === "image")) this.lastPagesKey = ""; // send the pages again next time
      const user = this.msgs.at(-2);
      if (user) user.failed = true;
      answer.text = err instanceof TranslateError ? err.message : `Something went wrong: ${err.message || err}`;
    } finally {
      cancelAnimationFrame(frame);
      answer.pending = false;
      if (this.abort === abort) { this.busy = false; this.abort = null; }
      if (this.msgs.includes(answer)) this.updateAnswer(answer);
    }
  }

  // ---------------------------------------------------------------- rendering

  renderThread() {
    if (!this.msgs.length) return this.renderEmpty();
    this.thread.replaceChildren(...this.msgs.map((m) => this.msgNode(m)));
    this.thread.scrollTop = this.thread.scrollHeight;
  }

  async renderEmpty() {
    const ctx = this.ctx;
    const items = ctx && this.translator ? await this.translator.history(ctx) : [];
    if (this.msgs.length || ctx !== this.ctx) return;
    const nodes = [el("p", { class: "tu-hint" },
      "Ask about anything on the page: a word, who is speaking, what is going on. Type, or tap the mic and talk; then send.")];
    if (items.length) {
      nodes.push(el("div", { class: "tu-h" }, "On these pages"));
      for (const item of items) {
        nodes.push(el("button", { class: "tu-hist", type: "button", onclick: () => this.translator.showItem(item) },
          el("span", { class: "s", lang: "ja" }, item.result.japanese || item.input),
          el("span", { class: "e" }, item.result.translation)));
      }
    }
    this.thread.replaceChildren(...nodes);
  }

  msgNode(m) {
    if (m.role === "user") {
      return el("div", { class: `tu-q${m.failed ? " failed" : ""}` },
        el("div", { class: "bubble" }, ja(m.display ?? m.text)),
        m.spoken ? el("span", { class: "meta" }, m.heard && m.heard !== m.text ? ["spoken · heard “", ja(m.heard), "”"] : "spoken") : null);
    }
    const node = el("div", { class: "tu-a" });
    m.node = node;
    this.fillAnswer(m);
    return node;
  }

  fillAnswer(m) {
    const node = m.node;
    node.className = `tu-a${m.pending ? " pending" : ""}${m.failed ? " error" : ""}`;
    if (m.pending && !m.text) node.replaceChildren(el("span", { class: "dots", "aria-label": "Thinking" }, el("i"), el("i"), el("i")));
    else node.replaceChildren(...rich(m.text));
  }

  updateAnswer(m) {
    if (!m.node) return this.renderThread();
    const stick = this.thread.scrollHeight - this.thread.scrollTop - this.thread.clientHeight < 60;
    this.fillAnswer(m);
    if (stick) this.thread.scrollTop = this.thread.scrollHeight;
  }
}

