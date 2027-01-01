// Re-importing a corrected set of CBZs: same numbers are replaced, leftovers are removed.
//
//   node reimport.mjs
//
// Packs made-up pages with downloader/pack.py, so it needs no fixtures.

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const here = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(here, "../../app");
const PACK = path.resolve(here, "../../downloader/pack.py");
const PORT = 8126, ORIGIN = `http://localhost:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "reimport-"));

let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? "PASS" : "FAIL"}  ${msg}`); if (!cond) failures++; };

/** chapters: { number: [page text, ...] } -> the CBZ paths, 2 chapters per file. */
function pack(name, chapters, extra = []) {
  const src = path.join(tmp, name);
  for (const [n, pages] of Object.entries(chapters)) {
    fs.mkdirSync(path.join(src, n), { recursive: true });
    pages.forEach((t, i) => fs.writeFileSync(path.join(src, n, `${i}.jpg`), t));
  }
  const out = path.join(tmp, `${name}-lib`);
  execFileSync("python3", [PACK, src, "--title", "Demo", "--out", out, "--per-file", "2", "--no-ocr", ...extra]);
  return fs.readdirSync(path.join(out, "demo")).sort().map((f) => path.join(out, "demo", f));
}

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".png": "image/png", ".webmanifest": "application/manifest+json" };
const server = http.createServer((req, res) => {
  let p = new URL(req.url, ORIGIN).pathname;
  if (p.endsWith("/")) p += "index.html";
  const file = path.join(APP, p);
  if (!file.startsWith(APP) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(PORT, r));
const browser = await puppeteer.launch({ executablePath: "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });

try {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("dialog", async (d) => { errors.push(d.message()); await d.dismiss(); });
  await page.goto(ORIGIN, { waitUntil: "networkidle0" });
  const load = async (files) => {
    await page.evaluate(() => {
      window.__done = new Promise((r) => {
        const busy = document.getElementById("busy");
        let shown = false;
        new MutationObserver(() => { if (!busy.hidden) shown = true; else if (shown) r(); }).observe(busy, { attributes: true });
      });
    });
    await (await page.$("#import-input")).uploadFile(...files);
    await page.evaluate(() => window.__done);
    await new Promise((r) => setTimeout(r, 300));
  };
  // { chapter: [page texts] } as stored, straight from IndexedDB
  const stored = () => page.evaluate(async () => {
    const db = await import("./js/db.js");
    const out = {};
    for (const c of await db.getChapters("demo")) {
      out[c.number] = [];
      for (let i = 0; ; i++) {
        const b = await db.getPage("demo", c.number, i);
        if (!b) break;
        out[c.number].push(await b.text());
      }
    }
    return out;
  });
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  // As scraped: chapter 2 was split (2 + 3), so 3-6 are really 2b, 3, 4, 5.
  const old = { 1: ["a"], 2: ["b1", "b2"], 3: ["b3"], 4: ["c"], 5: ["d"], 6: ["e"] };
  // Corrected, with chapter 4 missing.
  const fixed = { 1: ["a"], 2: ["b1", "b2", "b3"], 3: ["c"], 5: ["e"] };

  await load(pack("old", old));
  ok(same(await stored(), old), "first import stores everything");
  await page.evaluate(async () => {
    const db = await import("./js/db.js");
    await db.putProgress({ seriesId: "demo", chapter: 6, page: 0 });
  });

  const files = pack("fixed", fixed);
  await load([files[1]]);
  ok(same(await stored(), { ...old, 3: ["c"], 4: undefined }), "one file only touches the numbers it covers (3-4)");
  await load(files);
  const now = await stored();
  ok(same(now, fixed), `corrected set replaces the old one: ${JSON.stringify(now)}`);
  ok((await page.$eval("#app-toast", (e) => e.textContent)).includes("removed 1 old chapter"), "says what was removed");
  const orphans = await page.evaluate(() => new Promise((r) => {
    const q = indexedDB.open("manga-reader");
    q.onsuccess = () => { const g = q.result.transaction("pages").objectStore("pages").count(); g.onsuccess = () => r(g.result); };
  }));
  ok(orphans === 6, `no left-over pages in storage (${orphans})`);

  await page.evaluate(() => (location.hash = "#/read/demo"));
  await page.waitForFunction(() => document.getElementById("chapter-btn").textContent.startsWith("Chapter"));
  ok((await page.$eval("#chapter-btn", (e) => e.textContent)) === "Chapter 5", "a position in a removed chapter opens the one before it");

  await page.evaluate(() => (location.hash = "#/"));
  await load(pack("part", { 3: ["c"] }, ["--chapters", "3"]));
  ok(same(await stored(), fixed), "a file packed with --chapters removes nothing");
  ok(!errors.length, `no errors ${errors.join("; ")}`);

  // pack.py notices changed pages even when the page count is the same
  const cbz = files[0], before = fs.statSync(cbz).mtimeMs;
  pack("fixed", fixed);
  ok(fs.statSync(cbz).mtimeMs === before, "pack.py skips an unchanged file");
  pack("fixed", { 1: ["longer"] });
  ok(fs.readFileSync(cbz).includes("longer"), "pack.py repacks when a page changed");
} finally {
  await browser.close();
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
