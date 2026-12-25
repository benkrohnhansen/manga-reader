// Study: the chapters' word lists, one chapter's words, and making new lists with Claude.
//
// #/study                 lists by series; tap rows to select chapters, then Play or Word list
// #/words/<series>/<chs>  the words of one or more chapters (to learn / known / all)
// Lists are made one chapter at a time in the background (a queue), from the OCR text
// stored with the pages, so making them needs the manga on this device; playing doesn't.

import * as db from "./db.js";
import { chapterVocab } from "./claude.js";
import { el } from "./ui.js";
import * as vocab from "./vocab.js";
import { openKanji, hasKanji } from "./kanji.js";

const $ = (id) => document.getElementById(id);
const fmtNum = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** Furigana as DOM: <ruby> over kanji runs only. */
export function rubyEl(word) {
  const span = el("span", { class: "jw", lang: "ja" });
  for (const seg of vocab.furigana(word.ja, word.reading)) {
    span.append(seg.rt ? el("ruby", {}, seg.text, el("rt", {}, seg.rt)) : seg.text);
  }
  return span;
}

export class Study {
  constructor({ toast }) {
    this.toast = toast;
    this.selected = new Set(); // "seriesId|chapter"
    this.jobs = [];            // { seriesId, seriesTitle, chapter, title, state: "waiting"|"making"|"failed", error }
    this.running = false;
    this.filter = "learn";
    this.current = null;       // word-list view: { seriesId, chapters }

    $("study-clear").addEventListener("click", () => { this.selected.clear(); this.renderHome(); });
    $("study-play").addEventListener("click", () => { location.hash = this.selectionHash("play"); });
    $("study-words").addEventListener("click", () => { location.hash = this.selectionHash("words"); });
    $("study-learn").addEventListener("click", () => { location.hash = this.selectionHash("learn"); });
    $("study-import").addEventListener("change", (e) => this.importFiles(e));

    $("words-learn").addEventListener("click", () => {
      if (this.current) location.hash = `#/learn/${encodeURIComponent(this.current.seriesId)}/${this.current.chapters.join(",")}`;
    });
    $("words-play").addEventListener("click", () => {
      if (this.current) location.hash = `#/play/${encodeURIComponent(this.current.seriesId)}/${this.current.chapters.join(",")}`;
    });
    for (const b of document.querySelectorAll("#view-words .seg button")) {
      b.addEventListener("click", () => { this.filter = b.dataset.filter; this.renderWords(); });
    }
    $("words-reset").addEventListener("click", () => this.resetKnownCurrent());
    $("words-export").addEventListener("click", () => this.exportCurrent());
    $("words-delete").addEventListener("click", () => this.deleteCurrent());

    $("make-close").addEventListener("click", () => { $("make-sheet").hidden = true; });
    $("make-sheet").addEventListener("click", (e) => { if (e.target.id === "make-sheet") $("make-sheet").hidden = true; });
    $("make-range").addEventListener("click", () => this.selectRange());
    $("make-go").addEventListener("click", () => this.queueMake());
  }

  /** Selected chapters of one series (the first selected series) as a route. */
  selectionHash(view) {
    const [first] = this.selected;
    const seriesId = first.slice(0, first.lastIndexOf("|"));
    const chapters = [...this.selected].filter((k) => k.startsWith(`${seriesId}|`)).map((k) => Number(k.slice(k.lastIndexOf("|") + 1))).sort((a, b) => a - b);
    return `#/${view}/${encodeURIComponent(seriesId)}/${chapters.join(",")}`;
  }

  // ---------------------------------------------------------------- home

  async renderHome() {
    const [lists, allSeries, known] = await Promise.all([db.getAllVocab(), db.getAllSeries(), vocab.knownMap()]);
    const groups = new Map(); // seriesId -> { title, lists, inLibrary }
    for (const s of allSeries) groups.set(s.id, { title: s.title, lists: [], inLibrary: true });
    for (const l of lists) {
      if (!groups.has(l.seriesId)) groups.set(l.seriesId, { title: l.seriesTitle || l.seriesId, lists: [], inLibrary: false });
      groups.get(l.seriesId).lists.push(l);
    }
    for (const j of this.jobs) {
      if (!groups.has(j.seriesId)) groups.set(j.seriesId, { title: j.seriesTitle, lists: [], inLibrary: true });
    }
    // Drop selections of lists that are gone.
    const have = new Set(lists.map((l) => `${l.seriesId}|${l.chapter}`));
    for (const k of this.selected) if (!have.has(k)) this.selected.delete(k);

    const sections = [];
    for (const [seriesId, g] of groups) {
      const jobs = this.jobs.filter((j) => j.seriesId === seriesId);
      if (!g.lists.length && !jobs.length && !g.inLibrary) continue;
      const rows = new Map();
      for (const l of g.lists) rows.set(l.chapter, this.listRow(l, known));
      for (const j of jobs) if (j.state !== "done") rows.set(j.chapter, this.jobRow(j, rows.get(j.chapter)));
      const ordered = [...rows.entries()].sort((a, b) => b[0] - a[0]).map(([, r]) => r); // newest chapter on top

      const words = g.lists.reduce((n, l) => n + l.words.length, 0);
      const knownN = g.lists.reduce((n, l) => n + l.words.filter((w) => vocab.isKnown(known, w)).length, 0);
      const head = el("div", { class: "study-head" },
        el("h2", {}, g.title),
        el("span", { class: "muted small" }, g.lists.length ? `${plural(g.lists.length, "list")} · ${plural(words, "word")} · ${knownN} known` : ""),
        el("span", { class: "spacer" }),
        g.inLibrary ? el("button", { class: "btn", type: "button", onclick: () => this.openMake(seriesId) }, "Make word lists") : null,
      );
      sections.push(el("section", { class: "study-series" }, head,
        ordered.length ? el("ol", { class: "study-list" }, ordered)
          : el("p", { class: "muted small" }, "No word lists yet. Make some from the chapters' page text.")));
    }
    $("study-series").replaceChildren(...sections);
    $("study-empty").hidden = sections.length > 0;
    this.updateActions(lists, known);
  }

  listRow(l, known) {
    const key = `${l.seriesId}|${l.chapter}`;
    const knownN = l.words.filter((w) => vocab.isKnown(known, w)).length;
    const li = el("li", { class: `sr${this.selected.has(key) ? " sel" : ""}${knownN === l.words.length ? " done" : ""}` });
    const main = el("button", { class: "sr-main", type: "button", "aria-pressed": String(this.selected.has(key)) },
      el("span", { class: "sr-check", "aria-hidden": "true" }),
      el("span", { class: "sr-num" }, fmtNum(l.chapter)),
      el("span", { class: "sr-title", lang: "ja" }, /^Chapter /.test(l.title) ? "" : l.title),
      el("span", { class: "sr-meta muted small" }, `${l.words.length - knownN} to learn · ${knownN} known`),
    );
    main.addEventListener("click", () => {
      if (this.selected.has(key)) this.selected.delete(key); else this.selected.add(key);
      li.classList.toggle("sel", this.selected.has(key));
      main.setAttribute("aria-pressed", String(this.selected.has(key)));
      this.updateActions();
    });
    const bar = el("i", { class: "sr-bar" });
    bar.style.width = `${(knownN / Math.max(1, l.words.length)) * 100}%`;
    li.append(main, el("a", { class: "sr-open", href: `#/words/${encodeURIComponent(l.seriesId)}/${l.chapter}`, "aria-label": `Words of chapter ${l.chapter}` }, "›"), bar);
    return li;
  }

  jobRow(j, existing) {
    const text = j.state === "making" ? "making the word list…" : j.state === "failed" ? `failed: ${j.error}` : "waiting…";
    const li = el("li", { class: `sr job ${j.state}` },
      el("div", { class: "sr-main" },
        el("span", { class: "sr-check", "aria-hidden": "true" }),
        el("span", { class: "sr-num" }, fmtNum(j.chapter)),
        el("span", { class: "sr-title" }, ""),
        el("span", { class: "sr-meta small" }, text)),
      j.state === "failed"
        ? el("button", { class: "btn", type: "button", onclick: () => { j.state = "waiting"; this.run(); this.renderHome(); } }, "Retry")
        : existing ? null : el("span"));
    return li;
  }

  async updateActions(lists, known) {
    $("study-actions").hidden = this.selected.size === 0;
    if (!this.selected.size) return;
    lists ??= await db.getAllVocab();
    known ??= await vocab.knownMap();
    const chosen = lists.filter((l) => this.selected.has(`${l.seriesId}|${l.chapter}`));
    const keys = new Set();
    let toLearn = 0;
    for (const l of chosen) for (const w of l.words) {
      const k = vocab.wordKey(w);
      if (keys.has(k)) continue;
      keys.add(k);
      if (!vocab.isKnown(known, w)) toLearn++;
    }
    $("study-sel").textContent = `${plural(chosen.length, "chapter")} · ${toLearn} to learn`;
  }

  async importFiles(e) {
    const files = [...e.target.files];
    e.target.value = "";
    const done = [];
    for (const f of files) {
      try { done.push(await vocab.importFile(f)); } catch (err) { done.push(err.message || String(err)); }
    }
    if (done.length) this.toast(done.join("\n"));
    await this.renderHome();
  }

  // ---------------------------------------------------------------- making lists

  async openMake(seriesId) {
    const [series, chapters, lists] = await Promise.all([db.getSeries(seriesId), db.getChapters(seriesId), db.getAllVocab()]);
    chapters.sort((a, b) => a.number - b.number);
    const has = new Set(lists.filter((l) => l.seriesId === seriesId).map((l) => l.chapter));
    const queued = new Set(this.jobs.filter((j) => j.seriesId === seriesId && j.state !== "done").map((j) => j.chapter));
    this.make = { seriesId, title: series?.title ?? seriesId, chapters, picked: new Set() };
    const list = $("make-list");
    list.replaceChildren(...chapters.map((ch) => {
      const status = queued.has(ch.number) ? "queued" : has.has(ch.number) ? "has a list" : ch.hasOcr ? "" : "no page text";
      const li = el("li", { class: ch.hasOcr && !queued.has(ch.number) ? "" : "off" },
        el("button", { type: "button", disabled: !ch.hasOcr || queued.has(ch.number) },
          el("span", { class: "sr-check", "aria-hidden": "true" }),
          el("span", { class: "ch-name" }, ch.title),
          el("span", { class: "muted small" }, status)));
      li.dataset.n = String(ch.number);
      li.firstChild.addEventListener("click", () => this.togglePick(ch.number));
      return li;
    }));
    $("make-from").value = $("make-to").value = "";
    this.updateMake();
    $("make-sheet").hidden = false;
    // Start near the first chapter without a list.
    const next = chapters.find((c) => c.hasOcr && !has.has(c.number));
    if (next) list.querySelector(`li[data-n="${next.number}"]`)?.scrollIntoView({ block: "center" });
  }

  togglePick(n) {
    const p = this.make.picked;
    if (p.has(n)) p.delete(n); else p.add(n);
    this.updateMake();
  }

  selectRange() {
    const a = parseFloat($("make-from").value), b = parseFloat($("make-to").value || $("make-from").value);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return;
    const [lo, hi] = a <= b ? [a, b] : [b, a];
    for (const ch of this.make.chapters) {
      const li = $("make-list").querySelector(`li[data-n="${ch.number}"]`);
      if (ch.number >= lo && ch.number <= hi && ch.hasOcr && !li?.classList.contains("off")) this.make.picked.add(ch.number);
    }
    this.updateMake();
    $("make-list").querySelector(`li[data-n="${[...this.make.picked].sort((x, y) => x - y)[0]}"]`)?.scrollIntoView({ block: "center" });
  }

  updateMake() {
    for (const li of $("make-list").children) li.classList.toggle("sel", this.make.picked.has(Number(li.dataset.n)));
    const n = this.make.picked.size;
    $("make-go").disabled = n === 0;
    $("make-go").textContent = n ? `Make ${plural(n, "list")}` : "Make lists";
    $("make-note").textContent = n
      ? `One Claude request per chapter, one after another (about a minute each). Lists you already have are replaced.`
      : "Pick chapters, or type a range.";
  }

  queueMake() {
    const { seriesId, title, chapters, picked } = this.make;
    for (const ch of chapters) {
      if (!picked.has(ch.number)) continue;
      this.jobs = this.jobs.filter((j) => !(j.seriesId === seriesId && j.chapter === ch.number));
      this.jobs.push({ seriesId, seriesTitle: title, chapter: ch.number, title: ch.title, state: "waiting" });
    }
    $("make-sheet").hidden = true;
    this.run();
    this.renderHome();
  }

  async run() {
    if (this.running) return;
    this.running = true;
    let job;
    while ((job = this.jobs.find((j) => j.state === "waiting"))) {
      job.state = "making";
      this.refresh();
      try {
        const ocr = await db.getChapterOcr(job.seriesId, job.chapter);
        const pages = ocr.map((o) => (o?.blocks || []).map((b) => b.lines.map((l) => l.trim()).join("")).filter((t) => /[぀-ヿ㐀-鿿]/.test(t)));
        const { words, model } = await chapterVocab({ seriesTitle: job.seriesTitle, chapterTitle: job.title, pages });
        await db.putVocab(vocab.makeList({ seriesId: job.seriesId, seriesTitle: job.seriesTitle, chapter: job.chapter, title: job.title, words, source: "claude", model }));
        job.state = "done";
        this.toast(`Chapter ${fmtNum(job.chapter)}: ${plural(words.length, "word")}`);
      } catch (err) {
        console.error(err);
        job.state = "failed";
        job.error = err.message || String(err);
      }
      this.jobs = this.jobs.filter((j) => j.state !== "done");
      this.refresh();
    }
    this.running = false;
  }

  refresh() {
    if (!$("view-study").hidden) this.renderHome();
  }

  // ---------------------------------------------------------------- one chapter's words

  async openWords(seriesId, chapters) {
    this.current = { seriesId, chapters };
    await this.renderWords();
  }

  async renderWords() {
    const { seriesId, chapters } = this.current;
    const [lists, known, series] = await Promise.all([
      Promise.all(chapters.map((c) => db.getVocab(seriesId, c))), vocab.knownMap(), db.getSeries(seriesId)]);
    const found = lists.filter(Boolean);
    if (!found.length) { location.hash = "#/study"; return; }
    const title = found[0].seriesTitle || seriesId;
    $("words-title").textContent = found.length === 1
      ? `${title} · ${fmtNum(found[0].chapter)}${/^Chapter /.test(found[0].title) ? "" : ` 「${found[0].title}」`}`
      : `${title} · ${found.length} chapters`;
    for (const b of document.querySelectorAll("#view-words .seg button")) b.classList.toggle("on", b.dataset.filter === this.filter);

    const seen = new Set();
    const all = [];
    for (const l of found) for (const w of l.words) {
      if (seen.has(vocab.wordKey(w))) continue;
      seen.add(vocab.wordKey(w));
      all.push({ w, chapter: l.chapter });
    }
    const knownN = all.filter(({ w }) => vocab.isKnown(known, w)).length;
    $("words-count").textContent = `${all.length - knownN} to learn · ${knownN} known`;
    $("words-reset").disabled = knownN === 0;
    const shown = all.filter(({ w }) => this.filter === "all" || (this.filter === "known") === vocab.isKnown(known, w));

    $("words-list").replaceChildren(...shown.map(({ w, chapter }) => {
      const isK = vocab.isKnown(known, w);
      const page = w.page != null && series
        ? el("a", { class: "wl-page", href: `#/read/${encodeURIComponent(seriesId)}/${chapter}/${w.page}` }, `p. ${w.page + 1}`)
        : w.page != null ? el("span", { class: "wl-page" }, `p. ${w.page + 1}`) : null;
      const toggle = el("button", { class: `btn wl-known${isK ? " on" : ""}`, type: "button" }, isK ? "Known" : "Mark known");
      toggle.addEventListener("click", async () => { await vocab.setKnown([w], !isK); this.renderWords(); });
      const kx = hasKanji(w.ja)
        ? el("button", { class: "btn wl-kanji", type: "button", title: "Explore the kanji",
            onclick: () => openKanji({ ja: w.ja, reading: w.reading, meaning: w.meanings.slice(0, 3).join(", ") }) }, "Kanji")
        : null;
      return el("li", { class: `wl${isK ? " known" : ""}` },
        el("div", { class: "wl-ja" }, rubyEl(w)),
        el("div", { class: "wl-body" },
          el("div", { class: "wl-mean" }, w.meanings.join(" · "), w.pos ? el("span", { class: "wl-pos" }, w.pos) : null),
          w.example ? el("div", { class: "wl-ex" }, el("span", { lang: "ja" }, w.example), page) : null,
          w.note ? el("div", { class: "wl-note" }, w.note) : null),
        el("div", { class: "wl-acts" }, kx, toggle));
    }));
    if (!shown.length) {
      $("words-list").append(el("li", { class: "empty-row muted" },
        this.filter === "learn" ? "Every word here is known. Nice." : "No known words yet: answer one right on the first try in Play."));
    }
  }

  async exportCurrent() {
    const { seriesId, chapters } = this.current;
    const lists = (await Promise.all(chapters.map((c) => db.getVocab(seriesId, c)))).filter(Boolean);
    if (!lists.length) return;
    const span = lists.length === 1 ? String(lists[0].chapter).padStart(3, "0") : `${lists[0].chapter}-${lists.at(-1).chapter}`;
    vocab.download(vocab.vocabFile(lists), `${seriesId}-${span}-vocab.json`);
  }

  /** Un-know every known word of the open chapter(s), so Learn and Play take them all again. */
  async resetKnownCurrent() {
    const { seriesId, chapters } = this.current;
    const [lists, known] = await Promise.all([Promise.all(chapters.map((c) => db.getVocab(seriesId, c))), vocab.knownMap()]);
    const words = new Map();
    for (const l of lists.filter(Boolean)) for (const w of l.words) if (vocab.isKnown(known, w)) words.set(vocab.wordKey(w), w);
    if (!words.size) return;
    const chs = `chapter${chapters.length > 1 ? "s" : ""} ${chapters.join(", ")}`;
    if (!confirm(`Reset ${words.size} known word${words.size === 1 ? "" : "s"} in ${chs}, so you can study them all again?\n\nKnown words count across chapters, so these words also show as "to learn" in other chapters that have them.`)) return;
    await vocab.setKnown([...words.values()], false);
    this.filter = "learn";
    await this.renderWords();
  }

  async deleteCurrent() {
    const { seriesId, chapters } = this.current;
    if (!confirm(`Delete the word list${chapters.length > 1 ? "s" : ""} for chapter${chapters.length > 1 ? "s" : ""} ${chapters.join(", ")}? Known words stay known.`)) return;
    await db.deleteVocab(seriesId, chapters);
    location.hash = "#/study";
  }
}
