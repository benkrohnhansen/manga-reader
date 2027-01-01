// Import CBZ/ZIP files into IndexedDB.
//
// Files made by downloader/pack.py carry a manga.json manifest naming the series and
// the chapters. Any other CBZ/ZIP also works: each folder of images becomes a chapter
// (or the whole archive is one chapter), and the file name becomes the series title.

import { openZip, readEntry, readText } from "./zip.js";
import { getSeries, putSeries, putChapter, getChapters, pruneChapters } from "./db.js";

const MIME = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", avif: "image/avif" };

const ext = (name) => name.slice(name.lastIndexOf(".") + 1).toLowerCase();
const isImage = (name) => ext(name) in MIME && !name.split("/").some((part) => part.startsWith(".") || part === "__MACOSX");
const naturalCompare = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;

export function slugify(text) {
  return text.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "") || "manga";
}

function lastNumber(text) {
  const m = text.match(/(\d+(?:\.\d+)?)(?!.*\d)/);
  return m ? parseFloat(m[1]) : null;
}

/** The span of chapter numbers a file stands for ({ from, to }, to = null: open-ended), or null. */
function planCovers(c) {
  const ok = Number.isFinite(c?.from) && (c.to === null || Number.isFinite(c.to));
  return ok ? { from: c.from, to: c.to } : null;
}

async function planFromManifest(zip, manifestEntry) {
  const m = JSON.parse(await readText(zip, manifestEntry));
  if (!m?.series?.id || !Array.isArray(m.chapters)) throw new Error("manga.json is missing series or chapters.");
  const byName = new Map(zip.entries.map((e) => [e.name, e]));
  return {
    covers: planCovers(m.covers),
    series: { id: m.series.id, title: m.series.title || m.series.id, direction: m.series.direction || "rtl" },
    chapters: m.chapters.map((c) => ({
      number: Number(c.number),
      title: c.title || `Chapter ${c.number}`,
      ocr: Array.isArray(c.ocr) ? c.ocr.map((name) => (name && byName.get(name)) || null) : [],
      entries: c.pages.map((name) => {
        const entry = byName.get(name);
        if (!entry) throw new Error(`manga.json lists ${name}, which is not in the archive.`);
        return entry;
      }),
    })),
  };
}

async function planGeneric(zip, fileName) {
  const title = fileName.replace(/\.(cbz|zip)$/i, "").trim() || "Manga";
  const images = zip.entries.filter((e) => isImage(e.name)).sort((a, b) => naturalCompare(a.name, b.name));
  if (!images.length) throw new Error("No images found in this file.");

  const folders = new Map();
  for (const e of images) {
    const dir = e.name.includes("/") ? e.name.slice(0, e.name.lastIndexOf("/")) : "";
    if (!folders.has(dir)) folders.set(dir, []);
    folders.get(dir).push(e);
  }
  const dirs = [...folders.keys()].sort(naturalCompare);
  const seriesId = slugify(title);

  let chapters;
  if (dirs.length === 1) {
    const existing = await getChapters(seriesId);
    const next = existing.length ? Math.floor(Math.max(...existing.map((c) => c.number))) + 1 : 1;
    const number = lastNumber(title) ?? next;
    chapters = [{ number, title: `Chapter ${number}`, entries: folders.get(dirs[0]) }];
  } else {
    chapters = dirs.map((dir, i) => {
      const leaf = dir.split("/").pop();
      const number = lastNumber(leaf) ?? i + 1;
      return { number, title: leaf || `Chapter ${number}`, entries: folders.get(dir) };
    });
  }
  return { series: { id: seriesId, title, direction: "rtl" }, chapters };
}

/**
 * Import one archive. onProgress({ chapter, chapters, title }) is called per chapter.
 * Chapters already stored under the same number are replaced; ones in the span the file
 * covers but no longer has (e.g. after a renumbering) are removed once the rest is in.
 * Returns { seriesId, title, chapters, removed: [numbers] }.
 */
export async function importArchive(file, onProgress = () => {}) {
  const zip = await openZip(file);
  const manifest = zip.entries.find((e) => e.name === "manga.json");
  const plan = manifest ? await planFromManifest(zip, manifest) : await planGeneric(zip, file.name);

  const now = Date.now();
  const existing = await getSeries(plan.series.id);
  await putSeries({ ...plan.series, addedAt: existing?.addedAt ?? now, updatedAt: now });

  let done = 0;
  for (const ch of plan.chapters) {
    onProgress({ chapter: done, chapters: plan.chapters.length, title: ch.title });
    // Read all pages first, then write them in one transaction (IndexedDB transactions
    // close as soon as they have no pending work, so no awaiting inside them).
    const blobs = [];
    for (const entry of ch.entries) blobs.push(await readEntry(zip, entry, MIME[ext(entry.name)] || "image/jpeg"));
    const ocr = [];
    for (const entry of ch.ocr || []) {
      try { ocr.push(entry ? JSON.parse(await readText(zip, entry)) : null); } catch { ocr.push(null); }
    }
    await putChapter({ seriesId: plan.series.id, number: ch.number, title: ch.title }, blobs, ocr);
    done++;
  }
  const removed = plan.covers && plan.chapters.length
    ? await pruneChapters(plan.series.id, plan.covers, plan.chapters.map((c) => c.number)) : [];
  onProgress({ chapter: done, chapters: plan.chapters.length, title: "" });
  return { seriesId: plan.series.id, title: plan.series.title, chapters: plan.chapters.length, removed };
}
