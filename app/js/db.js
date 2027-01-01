// IndexedDB storage. Everything (pages, progress, translations) lives on the device.
//
// Stores:
//   series       { id, title, direction, addedAt, updatedAt }                key: id
//   chapters     { seriesId, number, title, pageCount }                     key: [seriesId, number]
//   pages        { blob }                                                   key: [seriesId, number, index]
//   progress     { seriesId, chapter, page, updatedAt }                     key: seriesId
//   translations { id, seriesId, chapter, page, input, result, model, ... } key: id (auto)
//   ocr          { w, h, blocks: [{ box, v, lines }] }                     key: [seriesId, number, index]
//   vocab        { seriesId, seriesTitle, chapter, title, words, updatedAt } key: [seriesId, chapter]
//   known        { key, ja, reading, known, at, right, wrong }              key: key ("ja|reading")
//
// vocab and known need no manga on the device: they come from a vocab file or a sync
// file too, so a phone or laptop can play Study without the pages.

const DB_NAME = "manga-reader";
const DB_VERSION = 3;

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = req.result;
      if (e.oldVersion < 1) {
        db.createObjectStore("series", { keyPath: "id" });
        db.createObjectStore("chapters", { keyPath: ["seriesId", "number"] });
        db.createObjectStore("pages");
        db.createObjectStore("progress", { keyPath: "seriesId" });
        const tr = db.createObjectStore("translations", { keyPath: "id", autoIncrement: true });
        tr.createIndex("byPage", ["seriesId", "chapter", "page"]);
        tr.createIndex("bySeries", "seriesId");
      }
      if (e.oldVersion < 2) db.createObjectStore("ocr"); // text found on each page (mokuro)
      if (e.oldVersion < 3) {
        db.createObjectStore("vocab", { keyPath: ["seriesId", "chapter"] }); // Study word lists
        db.createObjectStore("known", { keyPath: "key" });                    // words the learner knows
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("Database is open in another tab. Close it and try again."));
  });
  return dbPromise;
}

const promisify = (req) =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

/** Run `fn(stores)` in one transaction; resolves with fn's return value once the transaction commits. */
async function tx(names, mode, fn) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const t = db.transaction(names, mode);
    const stores = Object.fromEntries([names].flat().map((n) => [n, t.objectStore(n)]));
    let result;
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error("Transaction aborted"));
    Promise.resolve(fn(stores)).then((r) => (result = r), (e) => { try { t.abort(); } catch {} reject(e); });
  });
}

const seriesRange = (seriesId) => IDBKeyRange.bound([seriesId], [seriesId, []]);
const chapterPagesRange = (seriesId, number) => IDBKeyRange.bound([seriesId, number], [seriesId, number, []]);

// ---- series ----
export const getAllSeries = () => tx("series", "readonly", (s) => promisify(s.series.getAll()));
export const getSeries = (id) => tx("series", "readonly", (s) => promisify(s.series.get(id)));
export const putSeries = (series) => tx("series", "readwrite", (s) => { s.series.put(series); });

// ---- chapters ----
export const getChapters = (seriesId) =>
  tx("chapters", "readonly", (s) => promisify(s.chapters.getAll(seriesRange(seriesId))));

/** Replace one chapter (record, page blobs, page OCR) in a single transaction. */
export const putChapter = (chapter, blobs, ocr = []) =>
  tx(["chapters", "pages", "ocr"], "readwrite", (s) => {
    const range = chapterPagesRange(chapter.seriesId, chapter.number);
    s.pages.delete(range);
    s.ocr.delete(range);
    blobs.forEach((blob, i) => s.pages.put({ blob }, [chapter.seriesId, chapter.number, i]));
    ocr.forEach((o, i) => { if (o) s.ocr.put(o, [chapter.seriesId, chapter.number, i]); });
    s.chapters.put({ ...chapter, pageCount: blobs.length, hasOcr: ocr.some(Boolean) });
  });

/** Remove a series' chapters numbered from..to (to not included; null = no end), except `keep`. Returns their numbers. */
export const pruneChapters = (seriesId, { from, to }, keep) =>
  tx(["chapters", "pages", "ocr"], "readwrite", async (s) => {
    const numbers = (await promisify(s.chapters.getAllKeys(seriesRange(seriesId)))).map((k) => k[1])
      .filter((n) => n >= from && (to === null || n < to) && !keep.includes(n));
    for (const n of numbers) {
      s.pages.delete(chapterPagesRange(seriesId, n));
      s.ocr.delete(chapterPagesRange(seriesId, n));
      s.chapters.delete([seriesId, n]);
    }
    return numbers;
  });

// ---- pages ----
export const getPage = (seriesId, number, index) =>
  tx("pages", "readonly", (s) => promisify(s.pages.get([seriesId, number, index]))).then((r) => r?.blob ?? null);

/** OCR for one page: { w, h, blocks: [{ box: [x1,y1,x2,y2], v, lines }] }, or null. */
export const getPageOcr = (seriesId, number, index) =>
  tx("ocr", "readonly", (s) => promisify(s.ocr.get([seriesId, number, index]))).then((r) => r ?? null);

// ---- progress ----
export const getProgress = (seriesId) => tx("progress", "readonly", (s) => promisify(s.progress.get(seriesId)));
export const getAllProgress = () => tx("progress", "readonly", (s) => promisify(s.progress.getAll()));
export const putProgress = (p) => tx("progress", "readwrite", (s) => { s.progress.put({ ...p, updatedAt: Date.now() }); });

// ---- translations ----
export const addTranslation = (t) =>
  tx("translations", "readwrite", (s) => promisify(s.translations.add({ ...t, createdAt: Date.now() })));
export const getPageTranslations = (seriesId, chapter, page) =>
  tx("translations", "readonly", (s) => promisify(s.translations.index("byPage").getAll([seriesId, chapter, page])));
export const getAllTranslations = () => tx("translations", "readonly", (s) => promisify(s.translations.getAll()));

export const putTranslations = (items) =>
  tx("translations", "readwrite", (s) => { for (const t of items) s.translations.put(t); });

// ---- study: word lists and known words ----
// A deleted list stays as a tombstone ({ deleted: true }) so a sync doesn't bring it back.
export const getAllVocab = ({ withDeleted = false } = {}) =>
  tx("vocab", "readonly", (s) => promisify(s.vocab.getAll())).then((all) => (withDeleted ? all : all.filter((v) => !v.deleted)));
export const getVocab = (seriesId, chapter) =>
  tx("vocab", "readonly", (s) => promisify(s.vocab.get([seriesId, chapter]))).then((v) => (v && !v.deleted ? v : null));
export const putVocab = (lists) => tx("vocab", "readwrite", (s) => { for (const v of [lists].flat()) s.vocab.put(v); });
export const deleteVocab = (seriesId, chapters) => tx("vocab", "readwrite", (s) => {
  for (const chapter of chapters) s.vocab.put({ seriesId, chapter, deleted: true, words: [], updatedAt: Date.now() });
});
export const getAllKnown = () => tx("known", "readonly", (s) => promisify(s.known.getAll()));
export const putKnown = (records) => tx("known", "readwrite", (s) => { for (const r of [records].flat()) s.known.put(r); });
export const putProgressRaw = (items) => tx("progress", "readwrite", (s) => { for (const p of items) s.progress.put(p); });

/** OCR of every page of a chapter, in page order (null for pages without). */
export const getChapterOcr = (seriesId, number) =>
  tx("ocr", "readonly", (s) => {
    const range = chapterPagesRange(seriesId, number);
    return Promise.all([promisify(s.ocr.getAll(range)), promisify(s.ocr.getAllKeys(range))]).then(([vals, keys]) => {
      const out = [];
      keys.forEach((k, i) => { out[k[2]] = vals[i]; });
      return Array.from(out, (o) => o ?? null);
    });
  });

// ---- delete a whole series (pages, OCR, chapters, progress; translations are kept) ----
export const deleteSeries = (seriesId) =>
  tx(["series", "chapters", "pages", "ocr", "progress"], "readwrite", (s) => {
    s.pages.delete(seriesRange(seriesId));
    s.ocr.delete(seriesRange(seriesId));
    s.chapters.delete(seriesRange(seriesId));
    s.progress.delete(seriesId);
    s.series.delete(seriesId);
  });
