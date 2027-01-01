// The tutor with an iPhone / iPad on-screen keyboard, simulated in headless Chrome: a fake
// visualViewport that shrinks and slides like Safari's, and a fake speech recogniser that
// behaves like Safari's (late last words, repeated results, refusal in Home Screen apps).
// It can't show real iOS drawing bugs. No fixtures, no API calls.
//
//   node keyboard.mjs [screenshot dir]

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../app");
const SHOTS = process.argv[2];
const PORT = 8127, ORIGIN = `http://localhost:${PORT}`;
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

let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? "PASS" : "FAIL"}  ${msg}`); if (!cond) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await puppeteer.launch({ executablePath: "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox", "--lang=en-US"] });

async function device(name, width, height, keyboard) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.emulate({ viewport: { width, height, deviceScaleFactor: 1, hasTouch: true, isMobile: true }, userAgent: await browser.userAgent() });
  page.on("pageerror", (e) => ok(false, `${name}: page error ${e}`));
  await page.evaluateOnNewDocument(() => {
    const vv = new EventTarget();
    Object.assign(vv, { offsetTop: 0, offsetLeft: 0, scale: 1, cut: 0 });
    Object.defineProperty(vv, "height", { get: () => document.documentElement.clientHeight - vv.cut });
    Object.defineProperty(window, "visualViewport", { value: vv });
    window.__kb = (cut, offsetTop = 0) => { vv.cut = cut; vv.offsetTop = offsetTop; vv.dispatchEvent(new Event("resize")); };
    const sr = (window.__sr = { refuse: "", started: 0 });
    window.SpeechRecognition = window.webkitSpeechRecognition = class {
      start() {
        sr.current = this; sr.started++;
        setTimeout(() => {
          if (this.dead) return;
          if (sr.refuse) { this.onerror?.({ error: sr.refuse }); this.onend?.(); } else this.onstart?.();
        }, 20);
      }
      stop() { this.stopped = true; }
      abort() { this.dead = true; }
      say(...texts) { if (!this.dead) this.onresult?.({ results: texts.map((t) => [{ transcript: t }]) }); }
    };
  });
  await page.goto(`${ORIGIN}/`, { waitUntil: "networkidle0" });
  await page.evaluate(() => { document.getElementById("view-library").hidden = true; document.getElementById("view-reader").hidden = false; mangaReader.tutor.open(); });
  const box = (sel) => page.$eval(sel, (e) => { const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, h: r.height }; });
  const value = () => page.$eval("#tu-text", (e) => e.value);
  const focused = () => page.evaluate(() => document.activeElement?.id === "tu-text");
  const has = (cls) => page.$eval("#tutor", (e, c) => e.classList.contains(c), cls);
  const say = (...t) => page.evaluate((t) => __sr.current.say(...t), t);
  const clear = () => page.$eval("#tu-text", (e) => { e.value = ""; e.dispatchEvent(new Event("input")); });

  // ---- layout ----
  for (const [what, cut, offset] of [["keyboard", keyboard, 0], ["keyboard, page slid up", keyboard, 90], ["hardware-keyboard bar", 55, 0]]) {
    await page.focus("#tu-text");
    await page.evaluate((c, o) => __kb(c, o), cut, offset);
    await sleep(50);
    const t = await box("#tutor"), i = await box(".tu-input"), h = await box(".tu-head"), th = await box("#tu-thread");
    ok(t.top === offset && t.bottom === height - cut + offset && i.bottom <= t.bottom + 0.5 && h.top >= t.top && i.h >= 50 && th.h >= 30,
      `${name}, ${what}: tutor fills exactly the visible part (${t.top}-${t.bottom}, thread ${Math.round(th.h)}px)`);
    if (SHOTS && !offset) await page.screenshot({ path: path.join(SHOTS, `${name.replace(/ /g, "-")}-${cut}.png`) });
  }
  await page.evaluate(() => { document.activeElement.blur(); __kb(0, 24); });
  await sleep(50);
  const shut = await box("#tutor");
  ok(shut.top === 0 && shut.bottom === height, `${name}: full height after closing, even if iOS still reports an offset`);

  // ---- mic ----
  await page.focus("#tu-text");
  await page.evaluate((c) => __kb(c), keyboard);
  const spot = await page.$eval("#tu-mic", (e) => { const r = e.getBoundingClientRect(); return [r.x + 20, r.y + 20]; });
  await page.mouse.move(...spot);
  await page.mouse.down();
  ok(await focused(), `${name}: pressing the mic doesn't close the keyboard under the finger`);
  await page.mouse.up();
  await page.evaluate(() => __kb(0));
  ok(!(await focused()) && await has("listening"), `${name}: the tap puts the keyboard away and listens`);
  await page.waitForFunction(() => !document.getElementById("tutor").classList.contains("starting"));
  await say("who is", "who is this man");
  ok((await value()) === "who is this man", `${name}: repeated results aren't doubled`);
  await say("");
  ok((await value()) === "who is this man", `${name}: an empty last result doesn't wipe the text`);
  await page.click("#tu-mic");
  ok(!(await has("listening")) && !(await focused()), `${name}: second tap stops`);
  await say("who is this man here");
  ok((await value()) === "who is this man here ", `${name}: the last words still arrive after stopping`);
  await sleep(1600);
  await say("who is this man here again");
  ok((await value()) === "who is this man here ", `${name}: but not for ever`);

  // typing while listening
  await clear();
  await page.click("#tu-mic");
  await say("the first part");
  await page.focus("#tu-text");
  await page.keyboard.press("End");
  await page.keyboard.type(" typed");
  await say("the first part late");
  ok((await value()) === "the first part typed" && await has("listening"), `${name}: typing while listening isn't overwritten`);
  const n = await page.evaluate(() => __sr.started);
  await page.waitForFunction((n) => __sr.started > n, { timeout: 4000 }, n);
  await say("and more");
  ok((await value()) === "the first part typed and more", `${name}: then dictation goes on after it`);

  // sending clears the box for good
  await page.click("#tu-send");
  await say("and more ghost");
  ok((await value()) === "" && !(await has("listening")), `${name}: after sending nothing comes back into the box`);

  // refused, as in Home Screen apps
  await page.evaluate(() => { __sr.refuse = "service-not-allowed"; document.activeElement.blur(); });
  await page.click("#tu-mic");
  await page.waitForFunction(() => !document.getElementById("tutor").classList.contains("listening"));
  ok((await page.$eval("#toast", (e) => e.hidden ? "" : e.textContent)).includes("mic key"), `${name}: refused: points to the keyboard's mic key`);
  const n2 = await page.evaluate(() => __sr.started);
  await page.click("#tu-mic");
  ok(await focused() && (await page.evaluate(() => __sr.started)) === n2, `${name}: next tap opens the keyboard instead`);

  await page.evaluate(() => { mangaReader.tutor.close(); mangaReader.tutor.openWithDraft("About X: "); });
  ok(await focused(), `${name}: Ask tutor focuses the box within the tap`);

  await page.goto(`${ORIGIN}/#/settings`);
  await page.reload({ waitUntil: "networkidle0" });
  ok((await page.$eval("#view-settings .app-version", (e) => e.textContent)).length > 0, `${name}: version shown in Settings`);
  await page.evaluate(() => (location.hash = "#/"));
  await sleep(200);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name.replace(/ /g, "-")}-library.png`) });
  await ctx.close();
}

try {
  await Promise.all([
    device("iPad landscape", 1180, 820, 400),
    device("iPhone portrait", 375, 812, 335),
    device("iPhone landscape", 812, 375, 210),
  ]);
} catch (err) {
  ok(false, `exception: ${err.stack}`);
} finally {
  await browser.close();
  server.close();
  console.log(failures ? `\n${failures} failure(s)` : "\nAll checks passed");
  process.exit(failures ? 1 : 0);
}
