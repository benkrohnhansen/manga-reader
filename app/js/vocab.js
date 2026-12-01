// Study: word lists per chapter, known words, answer checking, and the files that
// carry them between devices.
//
// Vocab file ("manga-reader-vocab"), made by Claude in the app or by hand:
//   { format: "manga-reader-vocab", version: 1,
//     series: { id, title },
//     chapters: [{ number, title, words: [{ ja, reading, meanings: [..], pos, page, example, note }] }] }
// page is the 0-based page index in the chapter (shown as page + 1).
//
// Sync file ("manga-reader-sync"): word lists, known words, reading positions and saved
// translations from one device. Loading it on another device merges record by record
// (the newer one wins), so devices can be synced in any order, as often as wanted.

import * as db from "./db.js";
import { slugify } from "./importer.js";

export const wordKey = (w) => `${w.ja}|${w.reading}`;

// ---------------------------------------------------------------- answer checking

const STOP = new Set(["to", "a", "an", "the", "be", "one's", "ones", "oneself", "someone", "someone's", "something", "sb", "sth", "s.o.", "it"]);

/** Crude English stem so "running" ~ "run", "ruins" ~ "ruin", "scared" ~ "scare". Same on both sides. */
function stem(w) {
  if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith("ied")) return `${w.slice(0, -3)}y`;
  if (w.length > 4 && w.endsWith("ed")) return w.slice(0, -2);
  if (w.length > 4 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 3 && w.endsWith("es") && !w.endsWith("ses")) return w.slice(0, -1);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

/** Lower-case words without "to", "a", "the" …; stemmed and as typed (a typo can hide an ending). */
function canon(text) {
  const words = String(text).toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[’‘`]/g, "'").replace(/[^a-z0-9' ]+/g, " ").split(/\s+/).filter(Boolean);
  const kept = words.filter((w) => !STOP.has(w));
  const base = kept.length ? kept : words;
  return [...new Set([base.map(stem).join(" "), base.join(" ")])].filter(Boolean);
}

/** Forms of one listed meaning: "stop (a vehicle)" -> "stop", "stop a vehicle". */
function meaningForms(m) {
  const forms = new Set([...canon(m.replace(/\([^)]*\)/g, " ")), ...canon(m.replace(/[()]/g, " "))]);
  for (const part of m.split(/[;/]/)) if (part.trim() && part !== m) for (const f of canon(part)) forms.add(f);
  return [...forms];
}

function distance(a, b) {
  if (a === b) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) prev[j] = Math.min(prev[j], diag); // swapped letters
      diag = up;
    }
  }
  return prev[b.length];
}

const tolerance = (len) => (len <= 3 ? 0 : len <= 6 ? 1 : 2);

/**
 * Is the typed answer close enough to one of the word's meanings? Ignores case, punctuation,
 * "to"/"a"/"the"/"be"/"someone", plurals and -ing/-ed; allows a typo or two in longer words;
 * several answers separated by commas count if any one matches.
 */
export function matches(answer, meanings) {
  const tries = String(answer).split(/[,;/]| or /).flatMap(canon);
  if (!tries.length) return false;
  const forms = meanings.flatMap(meaningForms);
  return tries.some((t) => forms.some((f) => distance(t, f) <= tolerance(Math.min(t.length, f.length))));
}

// ---------------------------------------------------------------- word lists

function cleanWord(w) {
  const meanings = (Array.isArray(w.meanings) ? w.meanings : String(w.meanings ?? w.meaning ?? "").split(/[;,]/))
    .map((m) => String(m).trim()).filter(Boolean);
  if (!w.ja || !meanings.length) return null;
  return {
    ja: String(w.ja).trim(),
    reading: String(w.reading ?? "").trim(),
    meanings,
    pos: String(w.pos ?? ""),
    page: Number.isFinite(Number(w.page)) ? Number(w.page) : null,
    example: String(w.example ?? ""),
    note: String(w.note ?? ""),
  };
}

/** A chapter's word list record, ready for the vocab store. */
export function makeList({ seriesId, seriesTitle, chapter, title, words, source, model }) {
  const seen = new Set();
  const clean = [];
  for (const w of words) {
    const c = cleanWord(w);
    if (!c || seen.has(wordKey(c))) continue;
    seen.add(wordKey(c));
    clean.push(c);
  }
  return { seriesId, seriesTitle, chapter: Number(chapter), title: title || `Chapter ${chapter}`, words: clean, source, model: model ?? null, updatedAt: Date.now() };
}

/** Known-word records by key. */
export async function knownMap() {
  return new Map((await db.getAllKnown()).map((k) => [k.key, k]));
}

export const isKnown = (map, w) => map.get(wordKey(w))?.known === true;

/** Mark words known / not known (from the word list). */
export async function setKnown(words, known) {
  const map = await knownMap();
  const at = Date.now();
  await db.putKnown(words.map((w) => ({ ...(map.get(wordKey(w)) ?? { right: 0, wrong: 0 }), key: wordKey(w), ja: w.ja, reading: w.reading, known, at })));
}

/** After a game: one record per word played. firstTry words become known. */
export async function recordResults(results) {
  const map = await knownMap();
  const at = Date.now();
  await db.putKnown(results.map(({ word, firstTry, right, wrong }) => {
    const old = map.get(wordKey(word)) ?? { right: 0, wrong: 0, known: false, at: 0 };
    const known = old.known || firstTry;
    return {
      key: wordKey(word), ja: word.ja, reading: word.reading, known,
      // "at" dates the known flag only, so a sync never lets a mere game on another
      // device overrule a word marked known (or un-marked) here.
      at: known !== old.known ? at : old.at,
      right: old.right + right, wrong: old.wrong + wrong,
    };
  }));
}

// ---------------------------------------------------------------- files

/** Load a vocab file or a sync file. Returns a short summary of what changed. */
export async function importFile(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch { throw new Error(`${file.name} isn't a JSON file.`); }
  if (data?.format === "manga-reader-sync") return mergeSync(data);
  if (data?.format === "manga-reader-vocab" || Array.isArray(data?.chapters)) return importVocab(data);
  throw new Error(`${file.name} isn't a vocab or sync file.`);
}

async function importVocab(data) {
  const title = data.series?.title || data.series?.id || "Manga";
  const seriesId = data.series?.id || slugify(title);
  const lists = (data.chapters || []).map((c) => makeList({
    seriesId, seriesTitle: title, chapter: c.number, title: c.title, words: c.words || [], source: c.source || "file", model: c.model,
  })).filter((l) => Number.isFinite(l.chapter) && l.words.length);
  if (!lists.length) throw new Error("The file has no words in it.");
  await db.putVocab(lists);
  const words = lists.reduce((n, l) => n + l.words.length, 0);
  return `${title}: ${lists.length === 1 ? `chapter ${lists[0].chapter}` : `${lists.length} chapters`}, ${words} words`;
}

/** The vocab file for some word lists (to share or keep). */
export function vocabFile(lists) {
  return {
    format: "manga-reader-vocab", version: 1,
    series: { id: lists[0].seriesId, title: lists[0].seriesTitle },
    chapters: lists.map((l) => ({ number: l.chapter, title: l.title, source: l.source, model: l.model, words: l.words })),
  };
}

export async function syncFile() {
  const [vocab, known, progress, translations] = await Promise.all([db.getAllVocab({ withDeleted: true }), db.getAllKnown(), db.getAllProgress(), db.getAllTranslations()]);
  return {
    format: "manga-reader-sync", version: 1, exportedAt: new Date().toISOString(),
    vocab, known, progress,
    translations: translations.map(({ id, ...t }) => t),
  };
}

async function mergeSync(data) {
  const n = { lists: 0, known: 0, progress: 0, translations: 0 };

  const vocab = new Map((await db.getAllVocab({ withDeleted: true })).map((v) => [`${v.seriesId}|${v.chapter}`, v]));
  const newLists = (data.vocab || []).filter((v) => v?.seriesId && Array.isArray(v.words) && !((vocab.get(`${v.seriesId}|${v.chapter}`)?.updatedAt ?? -1) >= (v.updatedAt ?? 0)));
  if (newLists.length) await db.putVocab(newLists);
  n.lists = newLists.length;

  const known = await knownMap();
  // The known flag: newer wins. Answer counts: the larger (each device only adds to them).
  const newKnown = [];
  for (const k of data.known || []) {
    if (!k?.key) continue;
    const mine = known.get(k.key);
    const flag = !mine || (k.at ?? 0) > (mine.at ?? 0) ? k : mine;
    const merged = { ...flag, right: Math.max(k.right || 0, mine?.right || 0), wrong: Math.max(k.wrong || 0, mine?.wrong || 0) };
    if (!mine || merged.known !== mine.known || merged.at !== mine.at || merged.right !== mine.right || merged.wrong !== mine.wrong) newKnown.push(merged);
  }
  if (newKnown.length) await db.putKnown(newKnown);
  n.known = newKnown.filter((k) => k.known && !known.get(k.key)?.known).length;

  const progress = new Map((await db.getAllProgress()).map((p) => [p.seriesId, p]));
  const newProgress = (data.progress || []).filter((p) => p?.seriesId && !((progress.get(p.seriesId)?.updatedAt ?? -1) >= (p.updatedAt ?? 0)));
  if (newProgress.length) await db.putProgressRaw(newProgress);
  n.progress = newProgress.length;

  const tKey = (t) => `${t.seriesId}|${t.chapter}|${t.page}|${t.createdAt}|${t.input}`;
  const have = new Set((await db.getAllTranslations()).map(tKey));
  const newT = (data.translations || []).filter((t) => t?.seriesId && !have.has(tKey(t))).map(({ id, ...t }) => t);
  if (newT.length) await db.putTranslations(newT);
  n.translations = newT.length;

  const parts = [];
  if (n.lists) parts.push(`${n.lists} word list${n.lists === 1 ? "" : "s"}`);
  if (n.known) parts.push(`${n.known} newly known word${n.known === 1 ? "" : "s"}`);
  if (n.progress) parts.push(`${n.progress} reading position${n.progress === 1 ? "" : "s"}`);
  if (n.translations) parts.push(`${n.translations} translation${n.translations === 1 ? "" : "s"}`);
  return parts.length ? `Synced: ${parts.join(", ")}.` : "Already up to date.";
}

/** Save JSON as a download (on iPad: the share sheet → Save to Files / AirDrop). */
export function download(obj, name) {
  const blob = new Blob([JSON.stringify(obj)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

// ---------------------------------------------------------------- furigana

const KANJI = /[㐀-鿿々〆ヵヶ]/;
const toHira = (s) => s.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));

/**
 * Split a word into runs with their reading, so furigana sits over the kanji only:
 * 見つける / みつける -> [{ text: "見", rt: "み" }, { text: "つける" }].
 * Falls back to the whole word over the whole reading.
 */
export function furigana(ja, reading) {
  if (!KANJI.test(ja)) return [{ text: ja }];
  if (!reading) return [{ text: ja }];
  const runs = ja.match(/[㐀-鿿々〆ヵヶ]+|[^㐀-鿿々〆ヵヶ]+/g);
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^${runs.map((r) => (KANJI.test(r) ? "(.+?)" : `(${esc(toHira(r))})`)).join("")}$`);
  const m = toHira(reading).match(re);
  if (!m) return [{ text: ja, rt: reading }];
  return runs.map((r, i) => (KANJI.test(r) ? { text: r, rt: m[i + 1] } : { text: r }));
}
