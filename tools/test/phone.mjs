// Layout check on phone (and other) screen sizes in headless Chrome: opens each view with a
// word list loaded, screenshots it and reports layout problems:
//   - the page scrolls sideways (something is wider than the screen)
//   - a button / link / field / label sticks out of the screen or out of its parent box
//   - two buttons overlap
//   - a button's text doesn't fit (cut off, spilling out or wrapping onto two lines)
//
//   node phone.mjs <vocab file> [screenshot dir] [WxH ...]
//
// Default sizes: iPhone 13 mini portrait (375x812) and landscape (812x375), a small phone
// (320x568), iPad landscape (1180x820) and laptop (1440x900) to catch regressions.
// Exit code 1 if anything was found. No API calls.

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const here = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(here, "../../app");
const VOCAB = path.resolve(process.argv[2] || "");
const SHOTS = process.argv[3];
const SIZES = process.argv.slice(4).length ? process.argv.slice(4) : ["375x812", "812x375", "320x568", "1180x820", "1440x900"];
if (!process.argv[2] || !fs.existsSync(VOCAB)) { console.error("usage: node phone.mjs <vocab file> [screenshot dir] [WxH ...]"); process.exit(2); }
const PORT = 8125;
const ORIGIN = `http://localhost:${PORT}`;

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".png": "image/png", ".webmanifest": "application/manifest+json" };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, ORIGIN).pathname);
  if (p.endsWith("/")) p += "index.html";
  const file = path.join(APP, p);
  if (!file.startsWith(APP) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(PORT, r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Runs in the page: returns a list of layout problems in the visible view. */
function findProblems() {
  const out = [];
  const W = document.documentElement.clientWidth, H = document.documentElement.clientHeight;
  const name = (e) => {
    const t = (e.getAttribute("aria-label") || e.textContent || "").trim().replace(/\s+/g, " ").slice(0, 24);
    return `${e.tagName.toLowerCase()}${e.id ? "#" + e.id : ""}${e.classList.length ? "." + [...e.classList].join(".") : ""}${t ? ` "${t}"` : ""}`;
  };
  const visible = (e) => {
    if (!e.getClientRects().length) return false;
    const s = getComputedStyle(e);
    if (s.visibility === "hidden" || Number(s.opacity) === 0) return false;
    if (e.closest("[hidden], [aria-hidden=true]")) return false;
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  // Scrolling sideways
  const se = document.scrollingElement;
  if (se.scrollWidth > W + 1) out.push(`page scrolls sideways: ${se.scrollWidth}px wide on a ${W}px screen`);
  for (const sc of document.querySelectorAll(".view:not([hidden]) *")) {
    const s = getComputedStyle(sc);
    if (sc.matches(".usage-scroll")) continue; // the usage tables scroll sideways on purpose
    if (/(auto|scroll)/.test(s.overflowX) && sc.scrollWidth > sc.clientWidth + 1 && visible(sc)) out.push(`${name(sc)} scrolls sideways (${sc.scrollWidth} > ${sc.clientWidth})`);
  }
  const els = [...document.querySelectorAll("button, a.btn, select, input:not([type=file]), label, .seg, h1")].filter(visible).filter((e) => !e.closest("canvas"));
  for (const e of els) {
    const r = e.getBoundingClientRect();
    // Off screen (only things that don't scroll away: elements inside a scroll box may be below)
    if (r.left < -1 || r.right > W + 1) out.push(`${name(e)} sticks out of the screen sideways (${Math.round(r.left)}..${Math.round(r.right)} of ${W})`);
    // Out of its parent box (ignore parents that are much bigger, e.g. the view)
    const p = e.parentElement;
    if (p && visible(p)) {
      const q = p.getBoundingClientRect();
      if (r.left < q.left - 1 || r.right > q.right + 1 || r.top < q.top - 1 || r.bottom > q.bottom + 1) out.push(`${name(e)} spills out of ${name(p)}`);
    }
    // Text cut off or spilling out of the button
    if (e.matches("button, a.btn") && (e.scrollWidth > e.clientWidth + 1)) out.push(`${name(e)}: text doesn't fit (${e.scrollWidth} > ${e.clientWidth})`);
    if (e.matches("button, a.btn") && !e.matches(".sr-main, .wl *, .lc *")) {
      const rg = document.createRange(); rg.selectNodeContents(e);
      const tops = new Set([...rg.getClientRects()].filter((q) => q.width > 0).map((q) => Math.round(q.top / 4)));
      if (tops.size > 1) out.push(`${name(e)}: text wraps onto ${tops.size} lines`);
    }
    if (e.matches("h1") && e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).textOverflow !== "ellipsis") out.push(`${name(e)}: title cut off without "…"`);
  }
  // Overlapping buttons
  const btns = els.filter((e) => e.matches("button, a.btn, select"));
  for (let i = 0; i < btns.length; i++) for (let j = i + 1; j < btns.length; j++) {
    const a = btns[i], b = btns[j];
    if (a.contains(b) || b.contains(a)) continue;
    const r = a.getBoundingClientRect(), s = b.getBoundingClientRect();
    const ox = Math.min(r.right, s.right) - Math.max(r.left, s.left), oy = Math.min(r.bottom, s.bottom) - Math.max(r.top, s.top);
    if (ox > 2 && oy > 2) out.push(`${name(a)} overlaps ${name(b)}`);
  }
  return [...new Set(out)];
}

let total = 0;
for (const size of SIZES) {
  const [w, h] = size.split("x").map(Number);
  const phone = w < 900 && h < 900;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mr-phone-"));
  const browser = await puppeteer.launch({ executablePath: "/usr/bin/google-chrome", headless: true, userDataDir: dir, args: ["--no-sandbox", "--lang=en-US"] });
  const page = await browser.newPage();
  await page.setViewport({ width: w, height: h, deviceScaleFactor: 2, hasTouch: phone, isMobile: phone });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("dialog", (d) => d.accept());

  const check = async (label) => {
    await sleep(350);
    const probs = await page.evaluate(findProblems);
    if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `${size}-${label}.png`) }); }
    console.log(`${probs.length ? "FAIL" : "ok  "}  ${size}  ${label}`);
    for (const p of probs) console.log(`        - ${p}`);
    total += probs.length;
  };

  await page.goto(`${ORIGIN}/#/library`);
  await page.waitForSelector("#view-library:not([hidden])");
  await check("library");
  await page.goto(`${ORIGIN}/#/study`);
  await page.waitForSelector("#view-study:not([hidden])");
  await check("study-empty");
  await (await page.$("#study-import")).uploadFile(VOCAB);
  await page.waitForSelector(".sr");
  await page.click(".sr .sr-main");
  await page.waitForSelector("#study-actions:not([hidden])");
  await check("study-selected");
  await page.click("#study-words");
  await page.waitForSelector("#view-words:not([hidden]) .wl");
  await check("words");
  await page.click("#words-learn");
  await page.waitForSelector("#view-learn:not([hidden]) .lc:not(.behind)");
  await check("learn");
  await page.keyboard.press("Space");
  await check("learn-open");
  await page.goto(`${ORIGIN}/#/study`);
  await page.waitForSelector("#view-study:not([hidden]) .sr .sr-main");
  if (await page.$eval("#study-actions", (e) => e.hidden)) await page.click(".sr .sr-main");
  await page.waitForSelector("#study-actions:not([hidden])");
  await page.$eval("#study-play", (e) => e.click()); // may be off screen
  await page.waitForSelector("#view-play:not([hidden]) .play-card");
  await check("play-start");
  await page.goto(`${ORIGIN}/#/settings`);
  await page.waitForSelector("#view-settings:not([hidden])");
  await check("settings");
  if (errors.length) { console.log(`FAIL  ${size}  page errors: ${errors.join(" | ")}`); total += errors.length; }
  await browser.close();
}
server.close();
console.log(total ? `\n${total} problem(s)` : "\nno problems");
process.exit(total ? 1 : 0);
