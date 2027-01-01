import * as db from "./db.js";
import * as settings from "./settings.js";
import { MODELS } from "./settings.js";
import { importArchive } from "./importer.js";
import { Reader, LAYOUTS } from "./reader.js";
import { Translator } from "./translator.js";
import { Tutor } from "./tutor.js";
import { cancelListening } from "./voice.js";
import * as usage from "./usage.js";
import * as vocab from "./vocab.js";
import { Study } from "./study.js";
import { Gravity } from "./gravity.js";
import { Learn } from "./learn.js";
import { BUILD } from "./version.js";
import "./viewport.js";

const $ = (id) => document.getElementById(id);

const MODEL_SELECTS = [["set-model-word", "wordModel"], ["set-model", "model"], ["set-model-tutor", "tutorModel"], ["set-model-vocab", "vocabModel"], ["set-model-kanji", "kanjiModel"]];

function applyCardSize() {
  document.documentElement.style.setProperty("--cs", String(settings.get("cardSize")));
}
applyCardSize();

const getPageImage = (ctx, page) => db.getPage(ctx.seriesId, ctx.chapter, page);
const tutor = new Tutor({ getPageImage });
const translator = new Translator({ getPageImage, tutor });
tutor.translator = translator;
const reader = new Reader({ translator, tutor });
translator.onToast = tutor.onToast = (t) => reader.toast(t);

let toastTimer = 0;
function toast(text) {
  const t = $("app-toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2600 + 30 * text.length);
}
const study = new Study({ toast });
const gravity = new Gravity({ toast });
const learn = new Learn();
window.mangaReader = { study, gravity, learn, translator, tutor }; // for the headless tests

// Escape cancels dictation (page mic or tutor mic) without sending anything. Runs first,
// so it doesn't also close a card or leave the tutor's text box.
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && cancelListening()) {
    e.preventDefault();
    e.stopImmediatePropagation();
    reader.toast("Cancelled");
  }
}, true);

// A presentation remote's "hold back" button sends Shift+F5 then Cmd/Win+Option+P (start
// slideshow). Never let F5 reload the app; the views may still use it (Learn: undo).
let f5At = 0;
document.addEventListener("keydown", (e) => {
  if (e.key === "F5") { e.preventDefault(); f5At = performance.now(); }
  else if (e.metaKey && e.altKey && (e.key === "p" || e.key === "π" || e.code === "KeyP") && performance.now() - f5At < 500) e.preventDefault();
}, true);

// ---------------------------------------------------------------- routing

const views = ["library", "study", "words", "learn", "play", "chapters", "reader", "settings"];
let shownView = null;

function showView(name) {
  // Library <-> Study: the tab words cross-fade (the newly chosen one brightens).
  const tabSwitch = (shownView === "library" && name === "study") || (shownView === "study" && name === "library");
  for (const v of views) $(`view-${v}`).hidden = v !== name;
  $(`view-${name}`).classList.toggle("tab-in", tabSwitch);
  shownView = name;
}

const chapterList = (s) => String(s || "").split(",").map(Number).filter(Number.isFinite);

async function route() {
  const parts = location.hash.replace(/^#\/?/, "").split("/").map(decodeURIComponent);
  const [view, id, chapter, page] = parts;
  if (view !== "read") { reader.close(); tutor.listener.stop(); }
  if (view !== "play") gravity.close();

  if (view === "read" && id) {
    showView("reader");
    const start = chapter !== undefined ? { chapter: Number(chapter), page: Number(page) || 0 } : undefined;
    // Keep the URL short so a reload resumes from saved progress instead of the link.
    if (start) history.replaceState(null, "", `#/read/${encodeURIComponent(id)}`);
    await reader.open(id, start);
  } else if (view === "series" && id) {
    showView("chapters");
    await renderChapters(id);
  } else if (view === "study") {
    showView("study");
    await study.renderHome();
  } else if (view === "words" && id) {
    showView("words");
    await study.openWords(id, chapterList(chapter));
  } else if (view === "learn" && id) {
    showView("learn");
    await learn.open(id, chapterList(chapter));
  } else if (view === "play" && id) {
    showView("play");
    await gravity.open(id, chapterList(chapter));
  } else if (view === "settings") {
    showView("settings");
    await renderSettings();
  } else {
    showView("library");
    await renderLibrary();
  }
}

window.addEventListener("hashchange", () => route().catch(showError));

function showError(err) {
  console.error(err);
  alert(err.message || String(err));
}

// ---------------------------------------------------------------- library

let coverUrls = [];

async function renderLibrary() {
  coverUrls.forEach(URL.revokeObjectURL);
  coverUrls = [];
  const [allSeries, allProgress] = await Promise.all([db.getAllSeries(), db.getAllProgress()]);
  const progressBy = new Map(allProgress.map((p) => [p.seriesId, p]));
  // Most recently read first.
  allSeries.sort((a, b) => (progressBy.get(b.id)?.updatedAt ?? b.updatedAt) - (progressBy.get(a.id)?.updatedAt ?? a.updatedAt));

  const grid = $("series-grid");
  $("library-empty").hidden = allSeries.length > 0;

  const cards = await Promise.all(allSeries.map(async (s) => {
    const chapters = (await db.getChapters(s.id)).sort((a, b) => a.number - b.number);
    if (!chapters.length) return null;
    const progress = progressBy.get(s.id);
    const cover = await db.getPage(s.id, chapters[0].number, 0);
    const card = document.createElement("div");
    card.className = "series-card";

    const coverLink = document.createElement("a");
    coverLink.className = "cover";
    coverLink.href = `#/read/${encodeURIComponent(s.id)}`;
    if (cover) {
      const url = URL.createObjectURL(cover);
      coverUrls.push(url);
      coverLink.style.backgroundImage = `url("${url}")`;
    }

    const idx = progress ? chapters.findIndex((c) => c.number === progress.chapter) : -1;
    const current = idx >= 0 ? chapters[idx] : null;
    const fraction = current ? (idx + (progress.page + 1) / current.pageCount) / chapters.length : 0;

    const meta = document.createElement("div");
    meta.className = "meta";
    const title = document.createElement("div");
    title.className = "title";
    title.textContent = s.title;
    const sub = document.createElement("div");
    sub.className = "muted small";
    sub.textContent = current
      ? `${current.title} · p. ${progress.page + 1}/${current.pageCount}`
      : `${chapters.length} chapters (${fmtNum(chapters[0].number)}–${fmtNum(chapters.at(-1).number)})`;
    const bar = document.createElement("div");
    bar.className = "progress-line";
    bar.innerHTML = "<i></i>";
    bar.firstChild.style.width = `${(fraction * 100).toFixed(1)}%`;

    const row = document.createElement("div");
    row.className = "row";
    const go = document.createElement("a");
    go.className = "btn primary";
    go.href = coverLink.href;
    go.textContent = current ? "Continue" : "Start";
    const list = document.createElement("a");
    list.className = "btn";
    list.href = `#/series/${encodeURIComponent(s.id)}`;
    list.textContent = "Chapters";
    row.append(go, list);

    meta.append(title, sub, bar, row);
    card.append(coverLink, meta);
    return card;
  }));
  grid.replaceChildren(...cards.filter(Boolean));
}

const fmtNum = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(1));

async function renderChapters(seriesId) {
  const [series, chapters, progress] = await Promise.all([db.getSeries(seriesId), db.getChapters(seriesId), db.getProgress(seriesId)]);
  if (!series) { location.hash = "#/"; return; }
  $("chapters-title").textContent = series.title;
  chapters.sort((a, b) => a.number - b.number);
  const list = $("chapter-list");
  list.replaceChildren(...chapters.map((ch) => {
    const li = document.createElement("li");
    if (progress && ch.number === progress.chapter) li.className = "current";
    else if (progress && ch.number < progress.chapter) li.className = "read";
    const b = document.createElement("button");
    b.type = "button";
    const name = document.createElement("span");
    name.className = "ch-name";
    name.textContent = ch.title;
    const meta = document.createElement("span");
    meta.className = "muted small";
    meta.textContent = progress && ch.number === progress.chapter ? `reading · p. ${progress.page + 1}/${ch.pageCount}` : `${ch.pageCount} pages`;
    b.append(name, meta);
    b.addEventListener("click", () => {
      const page = progress && ch.number === progress.chapter ? progress.page : 0;
      location.hash = `#/read/${encodeURIComponent(seriesId)}/${ch.number}/${page}`;
    });
    li.append(b);
    return li;
  }));
  list.querySelector(".current")?.scrollIntoView({ block: "center" });
}

// ---------------------------------------------------------------- import

$("import-input").addEventListener("change", async (e) => {
  const files = [...e.target.files].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  e.target.value = "";
  if (!files.length) return;

  const busy = $("busy"), bar = $("busy-bar"), title = $("busy-title"), detail = $("busy-detail");
  busy.hidden = false;
  let wakeLock = null;
  try { wakeLock = await navigator.wakeLock?.request("screen"); } catch {}
  navigator.storage?.persist?.().catch(() => {});

  const failures = [];
  let imported = 0, removed = 0;
  for (const [i, file] of files.entries()) {
    // The picker can't filter by type (iPadOS doesn't know .cbz), so check here.
    if (!/\.(cbz|zip)$/i.test(file.name)) { failures.push(`${file.name}: not a .cbz or .zip file`); continue; }
    title.textContent = `Importing ${i + 1} of ${files.length}: ${file.name}`;
    try {
      const done = await importArchive(file, ({ chapter, chapters, title: chTitle }) => {
        bar.value = (i + chapter / chapters) / files.length;
        detail.textContent = chTitle ? `${chTitle} (${chapter + 1}/${chapters})` : "";
      });
      imported++;
      removed += done.removed.length;
    } catch (err) {
      console.error(err);
      failures.push(`${file.name}: ${err.message || err}`);
    }
  }
  try { await wakeLock?.release(); } catch {}
  busy.hidden = true;
  await renderLibrary();
  if (failures.length) alert(`Imported ${imported} of ${files.length} file(s).\n\n${failures.join("\n")}`);
  else if (removed) toast(`Imported ${imported} file${imported === 1 ? "" : "s"}; removed ${removed} old chapter${removed === 1 ? "" : "s"} no longer in ${imported === 1 ? "it" : "them"}`);
});

// ---------------------------------------------------------------- settings

function fmtBytes(n) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(0)} MB`;
  return `${Math.round(n / 1e3)} kB`;
}

const money = (n) => (n >= 1 ? `$${n.toFixed(2)}` : n >= 0.01 ? `${(n * 100).toFixed(1)}¢` : n > 0 ? "<0.1¢" : "$0");
const count = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : String(n));

/** Settings → Usage: spend today / week / month / all time, then tokens per model and per use. */
function renderUsage() {
  const data = usage.load();
  const s = usage.summary(data);
  $("usage-totals").replaceChildren(...[["Today", s.today], ["7 days", s.week], ["This month", s.month], ["All time", s.all]].map(([name, t]) => {
    const d = document.createElement("div");
    const label = document.createElement("span"); label.className = "label"; label.textContent = name;
    const b = document.createElement("b"); b.textContent = money(t.cost);
    const small = document.createElement("small"); small.textContent = `${t.calls} requests · ${count(t.tokens)} tokens`;
    d.append(label, b, small);
    return d;
  }));
  const table = (el, first, rows) => {
    const tr = (cells, tag = "td", cls = "") => {
      const r = document.createElement("tr");
      if (cls) r.className = cls;
      for (const c of cells) { const x = document.createElement(tag); x.textContent = c; r.append(x); }
      return r;
    };
    const total = rows.reduce((a, [, b]) => { for (const k of ["calls", "input", "output", "cacheRead", "cacheWrite", "cost"]) a[k] += b[k]; return a; },
      { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
    const line = (name, b) => [name, String(b.calls), count(b.input), count(b.output), count(b.cacheRead + b.cacheWrite), money(b.cost)];
    el.replaceChildren(
      tr([first, "Requests", "Input", "Output", "Cached", "Cost"], "th"),
      ...(rows.length ? rows.map(([name, b]) => tr(line(name, b))) : [tr(["Nothing yet", "", "", "", "", ""])]),
      ...(rows.length > 1 ? [tr(line("Total", total), "td", "total")] : []),
    );
  };
  table($("usage-models"), "Model", Object.entries(data.models).map(([id, b]) => [usage.label(id), b]).sort((a, b) => b[1].cost - a[1].cost));
  const USES = { word: "Words", line: "Lines", tutor: "Tutor + Explain", vocab: "Word lists", kanji: "Kanji explorer" };
  table($("usage-uses"), "Used for", Object.entries(data.uses).map(([k, b]) => [USES[k] ?? k, b]));
  $("usage-since").textContent = `Counting since ${new Date(data.since).toLocaleDateString()}.`;
}

async function renderSettings() {
  $("set-key").value = settings.get("apiKey");
  $("set-key").type = "password";
  $("set-key-show").textContent = "Show";
  for (const [id, key] of MODEL_SELECTS) {
    $(id).replaceChildren(...MODELS.map((m) => new Option(`${m.label} — ${m.note}`, m.id)));
    $(id).value = settings.get(key);
  }
  $("set-card-size").value = String(settings.get("cardSize"));
  $("set-dir").value = settings.get("direction");
  $("set-layout").replaceChildren(...LAYOUTS.map((l) => new Option(`${l.label} — ${l.hint.toLowerCase()}`, l.id)));
  $("set-layout").value = settings.get("layout");
  $("set-offset").checked = settings.get("offset");
  $("set-send-page").checked = settings.get("sendPage");
  $("set-tap-text").checked = settings.get("tapText");
  renderUsage();

  const info = $("storage-info");
  try {
    const est = await navigator.storage.estimate();
    const persisted = await navigator.storage.persisted?.();
    info.textContent = `Using ${fmtBytes(est.usage || 0)} of about ${fmtBytes(est.quota || 0)} available.` +
      (persisted ? " Storage is persistent." : " Add the app to the Home Screen so iPadOS keeps the data.");
  } catch {
    info.textContent = "";
  }

  const manage = $("series-manage");
  const allSeries = await db.getAllSeries();
  manage.replaceChildren(...await Promise.all(allSeries.map(async (s) => {
    const chapters = await db.getChapters(s.id);
    const row = document.createElement("div");
    row.className = "manage-row";
    const label = document.createElement("span");
    label.textContent = `${s.title} — ${chapters.length} chapters, ${chapters.reduce((n, c) => n + c.pageCount, 0)} pages`;
    const del = document.createElement("button");
    del.className = "btn danger";
    del.type = "button";
    del.textContent = "Delete";
    del.addEventListener("click", async () => {
      if (!confirm(`Delete “${s.title}” and its reading progress from this iPad? Your translation history is kept.`)) return;
      await db.deleteSeries(s.id);
      await renderSettings();
    });
    row.append(label, del);
    return row;
  })));
}

$("usage-reset").addEventListener("click", () => {
  if (!confirm("Reset the usage counts on this iPad? (Your translations are kept.)")) return;
  usage.reset();
  renderUsage();
});

for (const [id, key] of MODEL_SELECTS) {
  $(id).addEventListener("change", (e) => settings.set({ [key]: e.target.value }));
}
$("set-card-size").addEventListener("change", (e) => {
  settings.set({ cardSize: Number(e.target.value) });
  applyCardSize();
});
$("set-key-show").addEventListener("click", () => {
  const input = $("set-key");
  input.type = input.type === "password" ? "text" : "password";
  $("set-key-show").textContent = input.type === "password" ? "Show" : "Hide";
});
$("set-save").addEventListener("click", () => {
  settings.set({ apiKey: $("set-key").value.trim() });
  const saved = $("set-saved");
  saved.hidden = false;
  setTimeout(() => (saved.hidden = true), 1500);
});
$("set-dir").addEventListener("change", (e) => settings.set({ direction: e.target.value }));
$("set-layout").addEventListener("change", (e) => settings.set({ layout: e.target.value }));
$("set-offset").addEventListener("change", (e) => settings.set({ offset: e.target.checked }));
$("set-send-page").addEventListener("change", (e) => settings.set({ sendPage: e.target.checked }));
$("set-tap-text").addEventListener("change", (e) => { settings.set({ tapText: e.target.checked }); reader.drawOcr(); });

$("sync-save").addEventListener("click", async () => {
  const stamp = new Date().toISOString().slice(0, 16).replace("T", "-").replace(":", "");
  vocab.download(await vocab.syncFile(), `manga-reader-sync-${stamp}.json`);
  $("sync-status").textContent = "Saved. Load it on your other devices.";
});
$("sync-load").addEventListener("change", async (e) => {
  const [file] = e.target.files;
  e.target.value = "";
  if (!file) return;
  try {
    $("sync-status").textContent = await vocab.importFile(file);
  } catch (err) {
    $("sync-status").textContent = err.message || String(err);
  }
});

$("export-history").addEventListener("click", async () => {
  const items = await db.getAllTranslations();
  const blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), translations: items }, null, 1)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `manga-translations-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
});

// ---------------------------------------------------------------- start

// The build number, faint at the bottom of the library and of Settings. An installed app keeps
// running its old files until it is reloaded, so say so when a newer build is ready.
const versionButtons = document.querySelectorAll(".app-version");
for (const b of versionButtons) {
  b.textContent = BUILD;
  b.addEventListener("click", () => location.reload());
}

if ("serviceWorker" in navigator) {
  const sw = navigator.serviceWorker;
  let installed = !!sw.controller; // the very first install is not an update
  sw.addEventListener("controllerchange", () => {
    if (installed) for (const b of versionButtons) { b.textContent = `${BUILD} · update ready, tap to reload`; b.classList.add("ready"); }
    installed = true;
  });
  sw.register("sw.js").then((reg) => {
    // iOS keeps the app in memory for days: look for a new build whenever it comes back.
    document.addEventListener("visibilitychange", () => { if (!document.hidden) reg.update().catch(() => {}); });
  }).catch((err) => console.warn("Service worker not registered:", err));
}

route().catch(showError);
