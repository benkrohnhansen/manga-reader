// The page reader: right-to-left paging, one or two pages at a time, tap zones, swipes,
// zoom, chapter picker, progress.
//
// Two-page spreads are paired within a chapter. With "offset" on, the chapter's first page
// (the title page) stands alone and the rest pair up as 2-3, 4-5, …, like a printed volume;
// with it off, pages pair as 1-2, 3-4, …. `this.page` is always the first page of what is
// on screen.

import * as db from "./db.js";
import * as settings from "./settings.js";
import { isTextBlock, wordAt, rangeBoxes } from "./pagetext.js";

const $ = (id) => document.getElementById(id);

const TAP_SLOP = 12;          // px a tap may move
const SWIPE_MIN = 60;         // px for a swipe
const DOUBLE_TAP_MS = 280;
const ZOOM = 2.2;
const SPREAD_MIN_RATIO = 1.05; // "auto" shows two pages when the reading area is wider than this

export const LAYOUTS = [
  { id: "auto", label: "Auto", hint: "Two pages when the screen is wide" },
  { id: "single", label: "1 page", hint: "One page at a time" },
  { id: "double", label: "2 pages", hint: "Two pages side by side" },
];

const fmtNum = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(1));

export class Reader {
  constructor({ translator, tutor }) {
    this.translator = translator;
    this.tutor = tutor;
    this.pageTag = $("page-tag");
    this.root = $("view-reader");
    this.stage = $("stage");
    this.spreadEl = $("spread");
    this.imgs = [$("page-a"), $("page-b")];
    this.layoutBtn = $("layout-btn");
    this.offsetBtn = $("offset-btn");
    this.msg = $("page-msg");
    this.segs = $("page-segs");
    this.ocrLayer = $("ocr-layer");
    this.ocr = [];           // OCR of the pages on screen (null where there is none)
    this.obNodes = new Map(); // "page:block" -> tap target over that text block
    translator.onSelection = () => this.drawSelection();
    translator.anchorRect = () => this.anchorRect();
    this.pageLabel = $("page-label");
    this.chapterBtn = $("chapter-btn");
    this.toastEl = $("toast");
    this.sheet = $("sheet");
    this.sheetList = $("sheet-list");

    this.series = null;
    this.chapters = [];
    this.ci = 0;
    this.page = 0;
    this.visible = [0];      // page indexes on screen, in reading order
    this.urls = new Map();   // "chapter:page" -> object URL
    this.showToken = 0;
    this.pointers = new Set();
    this.lastTap = null;
    this.tapTimer = null;

    this.bind();
  }

  get chapter() { return this.chapters[this.ci]; }
  get rtl() { return settings.get("direction") !== "ltr"; }

  // ---------- lifecycle ----------

  async open(seriesId, start) {
    this.close();
    const [series, chapters, progress] = await Promise.all([
      db.getSeries(seriesId), db.getChapters(seriesId), db.getProgress(seriesId),
    ]);
    if (!series || !chapters.length) {
      location.hash = "#/";
      return;
    }
    this.series = series;
    this.chapters = chapters.sort((a, b) => a.number - b.number);

    const target = start ?? progress ?? { chapter: this.chapters[0].number, page: 0 };
    const idx = this.chapters.findIndex((c) => c.number === target.chapter);
    // A chapter that is gone (renumbered, or not imported): open the one before it.
    this.ci = idx >= 0 ? idx : Math.max(0, this.chapters.findLastIndex((c) => c.number < target.chapter));
    this.page = idx >= 0 ? Math.min(target.page ?? 0, this.chapter.pageCount - 1) : 0;

    this.root.classList.toggle("rtl", this.rtl);
    this.setChrome(true);
    await this.show();
  }

  close() {
    for (const url of this.urls.values()) URL.revokeObjectURL(url);
    this.urls.clear();
    this.series = null;
    this.unzoom();
  }

  // ---------- page display ----------

  async url(ci, page) {
    const ch = this.chapters[ci];
    const key = `${ch.number}:${page}`;
    if (this.urls.has(key)) return this.urls.get(key);
    const blob = await db.getPage(this.series.id, ch.number, page);
    if (!blob) return null;
    const url = URL.createObjectURL(blob);
    this.urls.set(key, url);
    return url;
  }

  neighbours(n) {
    // Positions within n pages of the current one, across chapter boundaries.
    const out = [];
    let ci = this.ci, p = this.page;
    for (let i = 0; i < n; i++) {
      if (p + 1 < this.chapters[ci].pageCount) p++;
      else if (ci + 1 < this.chapters.length) { ci++; p = 0; }
      else break;
      out.push([ci, p]);
    }
    ci = this.ci; p = this.page;
    for (let i = 0; i < n; i++) {
      if (p > 0) p--;
      else if (ci > 0) { ci--; p = this.chapters[ci].pageCount - 1; }
      else break;
      out.push([ci, p]);
    }
    return out;
  }

  // ---------- spreads ----------

  get layout() { return settings.get("layout"); }
  get offset() { return settings.get("offset"); }

  /** Whether two pages are shown side by side right now. */
  get twoUp() {
    if (this.layout === "double") return true;
    if (this.layout === "single") return false;
    const w = this.stage.clientWidth, h = this.stage.clientHeight;
    return h > 0 && w / h > SPREAD_MIN_RATIO;
  }

  /** First page of the spread that contains `page`. */
  spreadStart(page) {
    if (!this.twoUp) return page;
    if (this.offset) return page === 0 ? 0 : page - ((page - 1) % 2);
    return page - (page % 2);
  }

  /** Page indexes shown together starting at `start`. */
  spreadPages(start, count) {
    if (!this.twoUp || (this.offset && start === 0) || start + 1 >= count) return [start];
    return [start, start + 1];
  }

  async show() {
    const token = ++this.showToken;
    this.unzoom();
    const ch = this.chapter;
    this.page = this.spreadStart(Math.max(0, Math.min(this.page, ch.pageCount - 1)));
    this.visible = this.spreadPages(this.page, ch.pageCount);
    this.shownTwoUp = this.twoUp;

    this.chapterBtn.textContent = `${ch.title}`;
    this.updateLabel(this.page, this.visible);
    this.updateLayoutButtons();
    this.saveProgress();
    this.ocrLayer.replaceChildren();
    const ocr = await Promise.all(this.visible.map((p) => db.getPageOcr(this.series.id, ch.number, p).catch(() => null)));
    if (token !== this.showToken) return;
    this.ocr = ocr;
    const ctx = {
      seriesId: this.series.id, seriesTitle: this.series.title,
      chapter: ch.number, chapterTitle: ch.title, pages: this.visible,
      ocr, // per visible page: { w, h, blocks } or null
    };
    this.translator.setContext(ctx);
    this.tutor.setContext(ctx);
    this.pageTag.textContent = `${fmtNum(ch.number)} · ${this.visible.map((p) => p + 1).join("–")}`;

    const urls = await Promise.all(this.visible.map((p) => this.url(this.ci, p)));
    if (token !== this.showToken) return;
    this.spreadEl.classList.toggle("two", urls.length === 2);
    this.imgs.forEach((img, i) => {
      if (urls[i]) { img.src = urls[i]; img.hidden = false; }
      else { img.hidden = true; img.removeAttribute("src"); }
    });
    Promise.all(this.imgs.filter((i) => !i.hidden).map((i) => i.decode().catch(() => {})))
      .then(() => { if (token === this.showToken) this.drawOcr(); });
    const missing = urls.some((u) => !u);
    this.msg.hidden = !missing;
    if (missing) this.msg.textContent = "A page is missing. Try importing the chapter again.";

    // Preload neighbours and drop object URLs that are far away.
    const near = [...this.visible.map((p) => [this.ci, p]), ...this.neighbours(4)];
    const keep = new Set(near.map(([c, p]) => `${this.chapters[c].number}:${p}`));
    for (const [key, u] of this.urls) {
      if (!keep.has(key)) { URL.revokeObjectURL(u); this.urls.delete(key); }
    }
    for (const [c, p] of near.slice(this.visible.length)) {
      this.url(c, p).then((u) => { if (u) { const im = new Image(); im.src = u; } }).catch(() => {});
    }
  }

  updateLabel(page, pages = this.spreadPages(this.spreadStart(page), this.chapter.pageCount)) {
    const count = this.chapter.pageCount;
    const shown = pages.length === 2 ? `${pages[0] + 1}–${pages[1] + 1}` : `${pages[0] + 1}`;
    this.pageLabel.textContent = `${shown} / ${count}`;
    // The progress bar: one rectangle per page, filled up to the last page on screen.
    if (this.segs.childElementCount !== count) {
      this.segs.replaceChildren(...Array.from({ length: count }, () => document.createElement("i")));
    }
    const last = pages.at(-1);
    [...this.segs.children].forEach((seg, i) => {
      seg.classList.toggle("on", i <= last);
      seg.classList.toggle("cur", pages.includes(i));
    });
    this.segs.setAttribute("aria-valuemax", String(count));
    this.segs.setAttribute("aria-valuenow", String(pages[0] + 1));
    this.segs.setAttribute("aria-valuetext", `Page ${shown} of ${count}`);
  }

  /** Page index under a pointer on the progress bar (the bar runs right to left in RTL). */
  segAt(x) {
    const r = this.segs.getBoundingClientRect();
    let f = Math.min(0.999, Math.max(0, (x - r.left) / r.width));
    if (this.rtl) f = 0.999 - f;
    return Math.floor(f * this.chapter.pageCount);
  }

  // ---------- OCR text on the page ----------

  /** Invisible tap targets over each text block of the pages on screen. */
  drawOcr() {
    const layer = this.ocrLayer;
    layer.replaceChildren();
    this.obNodes.clear();
    if (this.series && settings.get("tapText")) {
      this.visible.forEach((page, i) => {
        const img = this.imgs[i], o = this.ocr[i];
        if (!o || img.hidden || !img.offsetWidth) return;
        o.blocks.forEach((block, bi) => {
          if (!isTextBlock(block)) return;
          const b = document.createElement("div");
          b.className = "ob";
          b.dataset.page = String(page);
          b.dataset.block = String(bi);
          Object.assign(b.style, this.boxStyle(i, block.box, 4));
          this.obNodes.set(`${page}:${bi}`, b);
          layer.append(b);
        });
      });
    }
    this.drawSelection();
  }

  /** CSS position of a box (image pixels of visible page i) inside the spread. */
  boxStyle(i, [x1, y1, x2, y2], pad = 0) {
    const img = this.imgs[i], o = this.ocr[i];
    const sx = img.offsetWidth / o.w, sy = img.offsetHeight / o.h;
    return {
      left: `${img.offsetLeft + x1 * sx - pad}px`, top: `${img.offsetTop + y1 * sy - pad}px`,
      width: `${(x2 - x1) * sx + 2 * pad}px`, height: `${(y2 - y1) * sy + 2 * pad}px`,
    };
  }

  /** Highlight what the card is about: a whole bubble, or a word in it. */
  drawSelection() {
    this.ocrLayer.querySelectorAll(".ow").forEach((n) => n.remove());
    this.ocrLayer.querySelectorAll(".ob.active, .ob.has-word").forEach((n) => n.classList.remove("active", "has-word"));
    const sel = this.translator.sel;
    const node = sel && this.obNodes.get(`${sel.page}:${sel.index}`);
    if (node) {
      if (sel.start == null) node.classList.add("active");
      else {
        node.classList.add("has-word");
        const i = this.visible.indexOf(sel.page);
        for (const box of rangeBoxes(this.ocr[i].blocks[sel.index], sel.start, sel.end)) {
          const w = document.createElement("div");
          w.className = "ow";
          Object.assign(w.style, this.boxStyle(i, box, 2));
          this.ocrLayer.append(w);
        }
      }
    }
    this.translator.placeCard();
  }

  /** Screen rectangle of the whole bubble the card is about (also for a word), so the card can stay off it. */
  anchorRect() {
    const sel = this.translator.sel;
    const node = sel && this.obNodes.get(`${sel.page}:${sel.index}`);
    return node ? node.getBoundingClientRect() : null;
  }

  /** A tap on a text block: the word under the finger, or the whole block (double tap, or no word found). */
  tapBlock(node, clientX, clientY, double = false) {
    const page = Number(node.dataset.page), index = Number(node.dataset.block);
    const i = this.visible.indexOf(page);
    const o = this.ocr[i], block = o?.blocks[index];
    if (!block) return;
    const r = this.imgs[i].getBoundingClientRect();
    const x = ((clientX - r.left) * o.w) / r.width, y = ((clientY - r.top) * o.h) / r.height;
    const word = wordAt(block, x, y);
    if (double) {
      // No word there: the first tap is already translating the block.
      if (word) this.translator.wholeBubble(page, index);
    } else if (word) this.translator.translateWord({ page, index, block, word });
    else this.translator.translateBlock({ page, index, block });
  }

  updateLayoutButtons() {
    const layout = LAYOUTS.find((l) => l.id === this.layout) ?? LAYOUTS[0];
    this.layoutBtn.textContent = layout.label;
    this.layoutBtn.title = `${layout.hint} (D)`;
    this.offsetBtn.hidden = !this.twoUp;
    this.offsetBtn.classList.toggle("on", this.offset);
    this.offsetBtn.title = this.offset
      ? "Offset on: first page alone, then 2–3, 4–5… (O)"
      : "Offset off: pages pair as 1–2, 3–4… (O)";
  }

  cycleLayout() {
    const i = LAYOUTS.findIndex((l) => l.id === this.layout);
    const next = LAYOUTS[(i + 1) % LAYOUTS.length];
    settings.set({ layout: next.id });
    this.toast(next.hint);
    this.show();
  }

  toggleOffset() {
    settings.set({ offset: !this.offset });
    this.toast(this.offset ? "Offset on: first page alone" : "Offset off");
    // Keep the page the reader was looking at (the first one shown) on screen.
    this.show();
  }

  saveProgress() {
    db.putProgress({ seriesId: this.series.id, chapter: this.chapter.number, page: this.page }).catch(console.error);
  }

  // ---------- navigation ----------

  next() {
    const last = this.visible.at(-1);
    if (last + 1 < this.chapter.pageCount) this.page = last + 1;
    else if (this.ci + 1 < this.chapters.length) {
      this.ci++; this.page = 0;
      this.toast(this.chapter.title);
    } else return this.toast("End of the last imported chapter");
    this.setChrome(false);
    this.show();
  }

  prev() {
    if (this.page > 0) this.page = this.spreadStart(this.page - 1);
    else if (this.ci > 0) {
      this.ci--; this.page = this.chapter.pageCount - 1;
      this.toast(this.chapter.title);
    } else return this.toast("This is the first page");
    this.setChrome(false);
    this.show();
  }

  goTo(ci, page = 0) {
    this.ci = ci;
    this.page = page; // show() clamps it and snaps it to its spread
    this.show();
  }

  // ---------- UI bits ----------

  setChrome(visible) {
    this.root.classList.toggle("chrome-hidden", !visible);
    this.translator.placeCard(); // keeps clear of the toolbars
  }

  toggleChrome() {
    this.setChrome(this.root.classList.contains("chrome-hidden"));
  }

  toast(text) {
    this.toastEl.textContent = text;
    this.toastEl.hidden = false;
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => (this.toastEl.hidden = true), 1600);
  }

  openSheet() {
    this.sheetList.replaceChildren(...this.chapters.map((ch, i) => {
      const li = document.createElement("li");
      if (i === this.ci) li.className = "current";
      const b = document.createElement("button");
      b.type = "button";
      const name = document.createElement("span");
      name.className = "ch-name";
      name.textContent = ch.title;
      const meta = document.createElement("span");
      meta.className = "muted small";
      meta.textContent = `${ch.pageCount} pages`;
      b.append(name, meta);
      b.addEventListener("click", () => { this.sheet.hidden = true; this.goTo(i, 0); });
      li.append(b);
      return li;
    }));
    this.sheet.hidden = false;
    this.sheetList.querySelector(".current")?.scrollIntoView({ block: "center" });
  }

  // ---------- zoom ----------

  get zoomed() { return this.stage.classList.contains("zoomed"); }

  zoomAt(x, y) {
    // Zoom the whole spread (one or two pages) around the tapped point.
    const rects = this.imgs.filter((i) => !i.hidden).map((i) => i.getBoundingClientRect());
    if (!rects.length || !rects[0].width) return;
    const r = {
      left: Math.min(...rects.map((q) => q.left)), top: Math.min(...rects.map((q) => q.top)),
      width: Math.max(...rects.map((q) => q.right)) - Math.min(...rects.map((q) => q.left)),
      height: Math.max(...rects.map((q) => q.bottom)) - Math.min(...rects.map((q) => q.top)),
    };
    const fx = Math.min(1, Math.max(0, (x - r.left) / r.width));
    const fy = Math.min(1, Math.max(0, (y - r.top) / r.height));
    const w = r.width * ZOOM, h = r.height * ZOOM;
    this.stage.classList.add("zoomed");
    this.spreadEl.style.width = `${w}px`;
    this.spreadEl.style.height = `${h}px`;
    const offsetX = Math.max(0, (this.stage.clientWidth - w) / 2);
    this.stage.scrollLeft = offsetX + fx * w - this.stage.clientWidth / 2;
    this.stage.scrollTop = fy * h - this.stage.clientHeight / 2;
    this.drawOcr();
  }

  unzoom() {
    this.stage.classList.remove("zoomed");
    this.spreadEl.style.width = "";
    this.spreadEl.style.height = "";
    if (this.series) this.drawOcr();
  }

  // ---------- input ----------

  bind() {
    const s = this.stage;

    s.addEventListener("pointerdown", (e) => {
      this.pointers.add(e.pointerId);
      if (e.isPrimary) this.down = { x: e.clientX, y: e.clientY, t: performance.now(), multi: false, target: e.target };
      if (this.pointers.size > 1 && this.down) this.down.multi = true;
    });
    const end = (e) => {
      this.pointers.delete(e.pointerId);
      if (!e.isPrimary || !this.down) return;
      const d = this.down;
      this.down = null;
      if (e.type === "pointercancel" || d.multi) return;
      this.handleGesture(d, e);
    };
    s.addEventListener("pointerup", end);
    s.addEventListener("pointercancel", end);
    s.addEventListener("contextmenu", (e) => e.preventDefault());

    // Progress bar: tap a rectangle or drag along the bar, then let go to jump there.
    this.segs.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      this.segs.setPointerCapture(e.pointerId);
      this.scrub = this.segAt(e.clientX);
      this.updateLabel(this.scrub);
    });
    this.segs.addEventListener("pointermove", (e) => {
      if (this.scrub === undefined) return;
      const p = this.segAt(e.clientX);
      if (p !== this.scrub) { this.scrub = p; this.updateLabel(p); }
    });
    const release = (e) => {
      if (this.scrub === undefined) return;
      const p = this.scrub;
      this.scrub = undefined;
      if (e.type === "pointercancel") this.updateLabel(this.page, this.visible);
      else this.goTo(this.ci, p);
    };
    this.segs.addEventListener("pointerup", release);
    this.segs.addEventListener("pointercancel", release);

    this.chapterBtn.addEventListener("click", () => this.openSheet());
    this.layoutBtn.addEventListener("click", () => this.cycleLayout());
    this.offsetBtn.addEventListener("click", () => this.toggleOffset());
    $("sheet-close").addEventListener("click", () => (this.sheet.hidden = true));
    this.sheet.addEventListener("click", (e) => { if (e.target === this.sheet) this.sheet.hidden = true; });

    document.addEventListener("keydown", (e) => {
      if (this.root.hidden || !this.series) return;
      if (e.target.closest?.("textarea, input, select")) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return; // leave browser shortcuts alone
      const forward = this.rtl ? "ArrowLeft" : "ArrowRight";
      const back = this.rtl ? "ArrowRight" : "ArrowLeft";
      if (e.key === forward || e.key === " " || e.key === "PageDown" || (e.key === "ArrowDown" && !this.zoomed)) { e.preventDefault(); this.next(); }
      else if (e.key === back || e.key === "PageUp" || (e.key === "ArrowUp" && !this.zoomed)) { e.preventDefault(); this.prev(); }
      else if (e.key === "d" || e.key === "D") this.cycleLayout();
      else if ((e.key === "o" || e.key === "O") && this.twoUp) this.toggleOffset();
      else if (e.key === "t" || e.key === "T") { e.preventDefault(); this.tutor.focusInput(); }
      else if (e.key === "m" || e.key === "M") {
        e.preventDefault();
        this.tutor.toggleMic(); // talk to the tutor (opens it)
      }
      else if (e.key === "Escape") this.translator.hideCard();
    });

    window.addEventListener("resize", () => this.unzoom());
    new ResizeObserver(() => { if (this.series && !this.root.hidden) this.drawOcr(); }).observe(this.spreadEl);
    this.stage.addEventListener("scroll", () => this.translator.placeCard(), { passive: true }); // zoomed in
    // In "auto" layout, switch between one and two pages when the reading area changes
    // shape (window resized, iPad rotated).
    new ResizeObserver(() => {
      if (this.series && !this.root.hidden && this.twoUp !== this.shownTwoUp) this.show();
    }).observe(this.stage);
  }

  handleGesture(d, e) {
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    const dt = performance.now() - d.t;

    // Swipe: in RTL, dragging the page to the right brings the next page in from the left.
    if (!this.zoomed && Math.abs(dx) > SWIPE_MIN && Math.abs(dx) > 1.5 * Math.abs(dy) && dt < 800) {
      const forward = this.rtl ? dx > 0 : dx < 0;
      forward ? this.next() : this.prev();
      return;
    }
    if (Math.hypot(dx, dy) > TAP_SLOP) return;

    // A tap on a speech bubble translates the word there; a double tap the whole bubble. The
    // word isn't held back to wait for a second tap: the bubble simply replaces it.
    const block = d.target?.closest?.(".ob");
    if (block) {
      const t = performance.now(), last = this.lastBlockTap;
      clearTimeout(this.tapTimer);
      this.lastTap = null;
      if (last?.node === block && t - last.t < DOUBLE_TAP_MS + 70) {
        this.lastBlockTap = null;
        this.tapBlock(block, e.clientX, e.clientY, true);
      } else {
        this.lastBlockTap = { node: block, t };
        this.tapBlock(block, e.clientX, e.clientY);
      }
      return;
    }
    this.lastBlockTap = null;

    const rect = this.stage.getBoundingClientRect();
    const fx = (e.clientX - rect.left) / rect.width;
    const zone = this.zoomed ? "center" : fx < 0.3 ? "left" : fx > 0.7 ? "right" : "center";

    if (zone !== "center") {
      const forward = (zone === "left") === this.rtl;
      forward ? this.next() : this.prev();
      this.lastTap = null;
      return;
    }

    // Center: single tap toggles the toolbar, double tap zooms in or out.
    const now = performance.now();
    if (this.lastTap && now - this.lastTap.t < DOUBLE_TAP_MS && Math.hypot(e.clientX - this.lastTap.x, e.clientY - this.lastTap.y) < 40) {
      clearTimeout(this.tapTimer);
      this.lastTap = null;
      this.zoomed ? this.unzoom() : this.zoomAt(e.clientX, e.clientY);
      return;
    }
    this.lastTap = { t: now, x: e.clientX, y: e.clientY };
    clearTimeout(this.tapTimer);
    this.tapTimer = setTimeout(() => { this.lastTap = null; this.toggleChrome(); }, DOUBLE_TAP_MS);
  }
}
