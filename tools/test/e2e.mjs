// End-to-end test of the PWA in headless Chrome, iPad-sized, with the Claude API mocked.
//
//   node e2e.mjs <dir with fixtures> [screenshot dir]
//
// Fixtures: "One Piece 0001-0002.cbz", "One Piece 0003.cbz" (from pack.py) and
// "Test Manga.zip" (plain ZIP with folders "Ch 7", "Ch 8", deflate-compressed).

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const here = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(here, "../../app");
const FIX = process.argv[2];
const SHOTS = process.argv[3];
const PORT = 8123;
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

let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? "PASS" : "FAIL"}  ${msg}`); if (!cond) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({
  executablePath: "/usr/bin/google-chrome",
  headless: true,
  args: ["--no-sandbox", "--lang=en-US"],
});
const page = await browser.newPage();
await page.emulate({
  viewport: { width: 1180, height: 820, deviceScaleFactor: 1, hasTouch: true, isMobile: false },
  userAgent: (await browser.userAgent()),
});
const consoleErrors = [];
page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
page.on("pageerror", (e) => consoleErrors.push(String(e)));
page.on("dialog", async (d) => { console.log("dialog:", d.message()); await d.dismiss(); });

// ---- fake speech recognition (the page sees it as Safari's) ----
await page.evaluateOnNewDocument(() => {
  const sr = { instances: [], current: null };
  class FakeSR {
    constructor() { sr.instances.push(this); }
    start() { sr.current = this; this.started = true; }
    stop() { this.stopped = true; setTimeout(() => this.onend?.(), 10); }
  }
  sr.say = (text) => {
    const r = sr.current;
    r.onresult?.({ results: [Object.assign([{ transcript: text }], { isFinal: false })] });
  };
  sr.silence = () => sr.current.onend?.(); // Safari ends a session after a pause
  window.__sr = sr;
  window.webkitSpeechRecognition = window.SpeechRecognition = FakeSR;
});

// ---- mock the Claude API ----
let apiRequests = [];
const MOCK_RESULT = {
  kind: "line",
  question: "",
  japanese: "海賊王に おれはなる!!!",
  correction: "",
  translation: "I'm gonna be King of the Pirates!!!",
  literal: "Pirate King, I will become!!!",
  hiragana: "かいぞくおうに おれは なる!!!",
  romaji: "Kaizoku-ō ni ore wa naru!!!",
  words: [
    { word: "海賊王", reading: "かいぞくおう", dictionary_form: "海賊王", meaning: "King of the Pirates", part_of_speech: "noun", note: "" },
    { word: "に", reading: "に", dictionary_form: "に", meaning: "(become) …", part_of_speech: "particle", note: "marks the result of なる" },
    { word: "おれ", reading: "おれ", dictionary_form: "おれ", meaning: "I, me (rough, masculine)", part_of_speech: "pronoun", note: "" },
    { word: "は", reading: "わ", dictionary_form: "は", meaning: "topic marker", part_of_speech: "particle", note: "" },
    { word: "なる", reading: "なる", dictionary_form: "なる", meaning: "to become", part_of_speech: "verb", note: "plain non-past; here a declaration of intent" },
  ],
  notes: ["The object comes first for emphasis: 海賊王に is moved before おれは."],
};
const MOCK_WORD = {
  kind: "word", question: "", japanese: "沈む", correction: "", translation: "to sink; to go down", literal: "",
  hiragana: "しずむ", romaji: "shizumu",
  words: [{ word: "沈む", reading: "しずむ", dictionary_form: "沈む", meaning: "to sink", part_of_speech: "verb (godan)", note: "plain form" }],
  notes: [],
};
const MOCK_ENGLISH = { ...MOCK_WORD, kind: "english", question: "What is this?", japanese: "", translation: "", hiragana: "", romaji: "", words: [] };
let nextResult = MOCK_RESULT;
const TUTOR_TEXT = ["**もう** here means ", "“it's too late now”.\n\n- one\n- two"];
const sse = (model) => [
  { type: "message_start", message: { id: "msg_t", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 900, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  ...TUTOR_TEXT.map((t) => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } })),
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 40 } },
  { type: "message_stop" },
].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
await page.setRequestInterception(true);
page.on("request", (req) => {
  if (!req.url().startsWith("https://api.anthropic.com/")) return req.continue();
  const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "POST, OPTIONS" };
  if (req.method() === "OPTIONS") return req.respond({ status: 204, headers: cors });
  const body = JSON.parse(req.postData());
  apiRequests.push({ headers: req.headers(), body });
  if (body.stream) {
    return req.respond({ status: 200, headers: { ...cors, "content-type": "text/event-stream" }, body: sse(body.model) });
  }
  req.respond({
    status: 200,
    headers: { ...cors, "content-type": "application/json" },
    body: JSON.stringify({
      id: "msg_test", type: "message", role: "assistant", model: body.model,
      content: [{ type: "text", text: JSON.stringify(nextResult) }],
      stop_reason: "end_turn", stop_sequence: null,
      usage: { input_tokens: 812, output_tokens: 431 },
    }),
  });
});

const shot = async (name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); };
const text = (sel) => page.$eval(sel, (e) => e.textContent.trim());
const setSettings = (values) => page.evaluate((v) => {
  const s = JSON.parse(localStorage.getItem("manga-reader:settings") || "{}");
  localStorage.setItem("manga-reader:settings", JSON.stringify({ ...s, ...v }));
}, values);
const pagesLoaded = () => page.waitForFunction(() =>
  [...document.querySelectorAll("#spread img")].filter((i) => !i.hidden).every((i) => i.complete && i.naturalWidth > 0));
// Tap a progress-bar rectangle (works while the toolbar is hidden, unlike a real tap).
const scrubTo = (i) => page.evaluate((i) => {
  const segs = document.getElementById("page-segs");
  const seg = segs.children[i < 0 ? segs.children.length + i : i];
  const r = seg.getBoundingClientRect();
  const o = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, pointerId: 1, bubbles: true };
  segs.dispatchEvent(new PointerEvent("pointerdown", o));
  segs.dispatchEvent(new PointerEvent("pointerup", o));
}, i);
const visible = (sel) => page.$eval(sel, (e) => !e.hidden && !e.closest("[hidden]"));

try {
  // ---- library, empty ----
  await page.goto(`${ORIGIN}/`, { waitUntil: "networkidle0" });
  ok(await visible("#view-library"), "library view shows on start");
  ok(await visible("#library-empty"), "empty-library help shows");
  await shot("01-empty");

  // ---- import ----
  const input = await page.$("#import-input");
  await input.uploadFile(
    path.join(FIX, "lib/one-piece/One Piece 0001-0002.cbz"),
    path.join(FIX, "lib/one-piece/One Piece 0003.cbz"),
    path.join(FIX, "Test Manga.zip"),
  );
  await page.waitForFunction(() => document.getElementById("busy").hidden && document.querySelectorAll(".series-card").length === 2, { timeout: 60000 });
  const titles = await page.$$eval(".series-card .title", (els) => els.map((e) => e.textContent));
  ok(titles.includes("One Piece") && titles.includes("Test Manga"), `two series imported (${titles.join(", ")})`);
  const opSub = await page.$$eval(".series-card", (cards) => cards.find((c) => c.textContent.includes("One Piece")).querySelector(".muted").textContent);
  ok(opSub.includes("3 chapters"), `One Piece volumes merged into one series: "${opSub}"`);
  await page.waitForFunction(() => [...document.querySelectorAll(".series-card .cover")].every((c) => c.style.backgroundImage.includes("blob:")));
  await shot("02-library");

  // ---- generic zip chapters ----
  await page.evaluate(() => (location.hash = "#/series/test-manga"));
  await page.waitForFunction(() => document.querySelectorAll("#chapter-list li").length > 0);
  const generic = await page.$$eval("#chapter-list li", (lis) => lis.map((l) => l.textContent));
  ok(generic.length === 2 && generic[0].includes("Ch 7") && generic[0].includes("3 pages") && generic[1].includes("2 pages"),
     `plain ZIP folders became chapters: ${JSON.stringify(generic)}`);

  // ---- reader (one page at a time; spreads are tested further down) ----
  await setSettings({ layout: "single" });
  await page.evaluate(() => (location.hash = "#/read/one-piece"));
  await page.reload({ waitUntil: "networkidle0" });
  await page.waitForFunction(() => { const i = document.getElementById("page-a"); return i.complete && i.naturalWidth > 0 && i.src.startsWith("blob:"); });
  ok((await text("#page-label")) === "1 / 53", `opens at chapter 1 page 1 (${await text("#page-label")})`);
  ok((await text("#chapter-btn")) === "Chapter 1", "chapter title shown");
  await shot("03-reader");

  const box = await page.$eval("#stage", (s) => { const r = s.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
  const tap = async (fx, fy = 0.5) => { await page.touchscreen.tap(box.x + box.w * fx, box.y + box.h * fy); await sleep(120); };

  await tap(0.1); // left = next in RTL
  ok((await text("#page-label")) === "2 / 53", "tap on left goes to next page (RTL)");
  await tap(0.9);
  ok((await text("#page-label")) === "1 / 53", "tap on right goes back");

  // swipe right = next page in RTL
  await page.touchscreen.touchStart(box.x + box.w * 0.3, box.y + box.h * 0.5);
  await page.touchscreen.touchMove(box.x + box.w * 0.5, box.y + box.h * 0.5);
  await page.touchscreen.touchMove(box.x + box.w * 0.7, box.y + box.h * 0.52);
  await page.touchscreen.touchEnd();
  await sleep(150);
  ok((await text("#page-label")) === "2 / 53", "swipe right goes to next page (RTL)");

  // keyboard
  await page.keyboard.press("ArrowLeft");
  await sleep(100);
  ok((await text("#page-label")) === "3 / 53", "ArrowLeft goes to next page (RTL)");

  // center tap toggles the toolbar; double tap zooms
  const hiddenBefore = await page.$eval("#view-reader", (e) => e.classList.contains("chrome-hidden"));
  await tap(0.5);
  await sleep(350);
  const hiddenAfter = await page.$eval("#view-reader", (e) => e.classList.contains("chrome-hidden"));
  ok(hiddenBefore !== hiddenAfter, "center tap toggles the toolbar");
  await page.touchscreen.tap(box.x + box.w * 0.5, box.y + box.h * 0.4);
  await sleep(60);
  await page.touchscreen.tap(box.x + box.w * 0.5, box.y + box.h * 0.4);
  await sleep(120);
  ok(await page.$eval("#stage", (e) => e.classList.contains("zoomed")), "double tap zooms in");
  await shot("04-zoomed");
  await page.touchscreen.tap(box.x + box.w * 0.5, box.y + box.h * 0.4);
  await sleep(60);
  await page.touchscreen.tap(box.x + box.w * 0.5, box.y + box.h * 0.4);
  await sleep(120);
  ok(!(await page.$eval("#stage", (e) => e.classList.contains("zoomed"))), "double tap again zooms out");

  // jump to last page with the slider, then cross into chapter 2
  const cur = Number((await text("#page-label")).split(" ")[0]);
  ok((await page.$$("#page-segs i")).length === 53 && (await page.$$("#page-segs i.on")).length === cur, `progress bar: one rectangle per page, filled up to page ${cur}`);
  await scrubTo(-1);
  await sleep(150);
  ok((await text("#page-label")) === "53 / 53", "tapping the last rectangle jumps to the last page");
  ok((await page.$$("#page-segs i.on")).length === 53, "all rectangles filled on the last page");
  const segOrder = await page.$$eval("#page-segs i", (s) => s[0].getBoundingClientRect().left > s.at(-1).getBoundingClientRect().left);
  ok(segOrder, "RTL: the bar fills from right to left");
  await page.keyboard.press("ArrowLeft");
  await sleep(200);
  ok((await text("#chapter-btn")) === "Chapter 2" && (await text("#page-label")).startsWith("1 /"), "next page after the last one opens chapter 2");
  await page.keyboard.press("ArrowRight");
  await sleep(200);
  ok((await text("#chapter-btn")) === "Chapter 1" && (await text("#page-label")) === "53 / 53", "previous page from chapter 2 returns to end of chapter 1");

  // chapter picker
  await page.evaluate(() => document.getElementById("view-reader").classList.remove("chrome-hidden"));
  await sleep(400); // toolbar slide-in animation
  await page.click("#chapter-btn");
  await page.waitForSelector("#sheet:not([hidden])");
  await shot("05-chapter-sheet");
  const items = await page.$$("#sheet-list li button");
  await items[2].click();
  await sleep(200);
  ok((await text("#chapter-btn")) === "Chapter 3" && (await text("#page-label")).startsWith("1 /"), "chapter picker opens chapter 3");
  await page.keyboard.press("ArrowLeft");
  await sleep(500); // progress is saved after a short delay

  // ---- voice, cards and tutor (mocked API, fake speech) ----
  await setSettings({ apiKey: "sk-ant-test" });
  await page.reload({ waitUntil: "networkidle0" });
  await page.waitForFunction(() => document.getElementById("page-a").naturalWidth > 0);
  ok((await text("#chapter-btn")) === "Chapter 3" && (await text("#page-label")).startsWith("2 /"), "reload resumes at saved position (ch 3, p 2)");
  ok(await visible("#page-mic"), "one mic on the page");
  ok((await page.$$(".page-mic")).length === 1, "only one page mic");
  ok(!(await visible("#tutor")), "tutor closed at start");
  const say = (t) => page.evaluate((t) => window.__sr.say(t), t);
  const lastReq = () => apiRequests.at(-1);

  // one Japanese word -> word card
  await page.click("#page-mic");
  ok(await page.$eval("#view-reader", (e) => e.classList.contains("listening")), "mic tap starts listening at once (edge glow on)");
  ok(await visible("#listen-pill") && (await text(".lp-label")) === "Listening", "faint 'Listening' pill next to the mic");
  await say("しずむ");
  ok((await text(".lp-text")) === "しずむ", "live transcript shown while talking");
  await page.evaluate(() => window.__sr.silence());
  await sleep(400);
  ok(await page.$eval("#view-reader", (e) => e.classList.contains("listening")) && (await page.evaluate(() => window.__sr.instances.length)) === 2,
    "a pause doesn't stop listening (a new session starts)");
  ok((await text(".lp-text")) === "しずむ", "text from before the pause is kept");
  await shot("06-listening");
  nextResult = MOCK_WORD;
  await page.click("#page-mic");
  ok(!(await page.$eval("#view-reader", (e) => e.classList.contains("listening"))), "tapping the mic again stops listening");
  await page.waitForSelector(".pcard.word:not([hidden]) .pc-word", { timeout: 15000 });
  ok((await text(".pc-word")) === "沈む" && (await text(".pc-en")) === MOCK_WORD.translation, "one word -> word card");
  let req = apiRequests[0];
  ok(!!req, "one request sent to api.anthropic.com");
  if (req) {
    ok(req.headers["authorization"] === "Bearer sk-ant-test", "API key sent (SDK 1.x uses Authorization: Bearer)");
    ok(req.headers["anthropic-dangerous-direct-browser-access"] === "true", "browser-access header set");
    ok(req.body.model === "claude-haiku-5-5" && !("fallbacks" in req.body), `a single word uses the word model, Haiku (${req.body.model}), no fallbacks`);
    ok(req.body.output_config?.format?.type === "json_schema" && req.body.output_config?.effort === "low", "structured output + low effort");
    ok(req.body.output_config.format.schema.properties.kind?.enum?.join() === "word,line,english", "schema asks Claude what kind of input it is");
    const content = req.body.messages[0].content;
    ok(content.length === 1 && content[0].text.includes("Spoken (speech recognition; if it matches a line on the page, use that line):\nしずむ") && content[0].text.includes("One Piece, Chapter 3, page 2"),
      "prompt has what was heard and the page context, no image by default");
  }
  await shot("07-word-card");

  // a phrase -> line card
  nextResult = MOCK_RESULT;
  await page.click("#page-mic");
  ok(await page.$eval("#pcard", (e) => e.hidden), "the card goes away when listening starts");
  await say("海賊王におれはなる");
  await page.click("#page-mic");
  await page.waitForSelector(".pcard.line:not([hidden]) .pc-line", { timeout: 15000 });
  ok((await text(".pc-en")).includes(MOCK_RESULT.translation) && (await page.$$(".pc-w")).length === 5, "phrase -> line card with the words");
  ok(apiRequests[1].body.messages[0].content[0].text.includes("沈む → to sink; to go down"), "earlier lines on the page go along as context");
  ok(apiRequests[1].body.model === "claude-opus-5-5" && apiRequests[1].body.fallbacks === "default" &&
    (apiRequests[1].headers["anthropic-beta"] || "").includes("server-side-fallback-2026-07-01"), "a line uses the line model, Opus, with fallbacks");
  await shot("08-line-card");

  // English -> tutor opens on the left with the question asked
  const before = apiRequests.length;
  await page.click("#page-mic");
  await say("what does mou mean here");
  await page.click("#page-mic");
  await page.waitForSelector("#tutor:not([hidden]) .tu-a:not(.pending)", { timeout: 15000 });
  ok(apiRequests.length === before + 1, "plain English skips translation and goes straight to the tutor");
  const tu = await page.$eval("#tutor", (e) => { const r = e.getBoundingClientRect(); return { side: e.dataset.side, left: r.left, w: r.width, h: r.height }; });
  ok(tu.side === "left" && tu.left === 0 && tu.h === 820, `tutor opens on the left by default (${JSON.stringify(tu)})`);
  ok((await text(".tu-q .bubble")) === "what does mou mean here" && (await text(".tu-q .meta")) === "spoken", "spoken question shown in the tutor");
  ok((await page.$eval(".tu-a", (e) => e.innerHTML)).includes("<strong><span lang=\"ja\">もう</span></strong>") && (await page.$$(".tu-a li")).length === 2,
    "streamed answer rendered (bold, Japanese, list)");
  req = lastReq();
  ok(req.body.model === "claude-opus-5-5", "the tutor uses the tutor model");
  ok(req.body.stream === true && req.body.thinking?.type === "adaptive" && req.body.cache_control?.type === "ephemeral", "tutor streams, adaptive thinking, prompt caching");
  ok(req.body.system.includes("tutor") && req.body.fallbacks === "default", "tutor system prompt + fallback");
  const tcontent = req.body.messages[0].content;
  ok(tcontent[0].type === "image" && tcontent.at(-1).text.includes("(Spoken, English speech recognition) what does mou mean here"), "tutor gets the page image and the spoken question");
  ok(tcontent.at(-1).text.includes("海賊王に おれはなる!!!") && tcontent.at(-1).text.includes("Chapter 3, page 2"), "tutor gets the lines translated on this page");
  await shot("09-tutor-left");

  // English through the Japanese recogniser -> Claude says "english" -> tutor
  nextResult = MOCK_ENGLISH;
  await page.click("#page-mic");
  ok(await page.$eval("#view-reader", (e) => e.classList.contains("listening")), "page mic still works with the tutor open on the left");
  await say("ワットイズディス");
  await page.click("#page-mic");
  await page.waitForFunction(() => document.querySelectorAll(".tu-a:not(.pending)").length === 2, { timeout: 15000 });
  req = lastReq();
  ok(req.body.messages.length === 3 && req.body.messages[2].content.at(-1).text.includes("What is this?"), "katakana-English goes to the tutor as the reconstructed question");
  ok(req.body.messages[2].content.every((b) => b.type !== "image") && req.body.messages[0].content[0].type === "image", "page image not re-sent for the same page");
  ok((await page.$$eval(".tu-q .meta", (m) => m.map((x) => x.textContent))).at(-1).includes("ワットイズディス"), "shows what the mic heard");

  // swap sides
  await page.click("#tu-swap");
  const sw = await page.$eval("#tutor", (e) => ({ side: e.dataset.side, right: e.getBoundingClientRect().right }));
  ok(sw.side === "right" && sw.right === 1180, "⇄ moves the tutor to the right");
  ok(!(await visible("#page-mic")) || (await page.$eval("#page-mic", (e) => getComputedStyle(e).display)) === "none", "page mic hides under the tutor on the right");
  await shot("10-tutor-right");

  // the tutor's own mic: listens until tapped again, then asks
  await page.click("#tu-mic");
  ok(await page.$eval("#tutor", (e) => e.classList.contains("listening")), "tutor mic: panel glows while listening");
  await say("and would he say that to his captain");
  ok((await page.$eval("#tu-text", (e) => e.value)) === "and would he say that to his captain", "live text in the tutor's input");
  await page.click("#tu-mic");
  await page.waitForFunction(() => document.querySelectorAll(".tu-a:not(.pending)").length === 3, { timeout: 15000 });
  ok(lastReq().body.messages.at(-1).content.at(-1).text.includes("(Spoken, English speech recognition) and would he say that"), "tutor mic sends the question");

  // typed Japanese in the tutor box is translated, card on the side away from the tutor
  nextResult = MOCK_RESULT;
  await page.type("#tu-text", "ルフィ");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".pcard.line:not([hidden])", { timeout: 15000 });
  ok(!lastReq().body.stream && lastReq().body.messages[0].content.at(-1).text.includes("Typed:\nルフィ"), "typed Japanese goes to translation, not the tutor");
  ok(await page.$eval("#pcard", (e) => e.classList.contains("at-left")), "card sits on the left while the tutor is on the right");
  ok(lastReq().body.messages[0].content.at(-1).text.includes("I'm gonna be King of the Pirates"), "earlier lines on the page are sent as context");

  // Explain -> tutor
  await page.click(".pc-btn.strong");
  await page.waitForFunction(() => document.querySelectorAll(".tu-a:not(.pending)").length === 4, { timeout: 15000 });
  ok(lastReq().body.messages.at(-1).content.at(-1).text.includes("Explain this in context") && (await page.$$eval(".tu-q .bubble", (b) => b.at(-1).textContent)).startsWith("Explain"),
    "Explain sends the line to the tutor");

  // the side is remembered; history per page
  await page.reload({ waitUntil: "networkidle0" });
  await page.waitForFunction(() => document.getElementById("page-a").naturalWidth > 0);
  await page.keyboard.press("t");
  await page.waitForFunction(() => document.activeElement?.id === "tu-text");
  ok((await page.$eval("#tutor", (e) => e.dataset.side)) === "right", "T opens the tutor, on the side chosen last time");
  ok((await page.$$(".tu-hist")).length === 3, "empty tutor lists the 3 translations saved on this page");
  await page.keyboard.type("t");
  ok((await page.$eval("#tu-text", (e) => e.value)) === "t", "T types normally inside the text box");
  await page.$eval("#tu-text", (e) => { e.value = ""; e.dispatchEvent(new Event("input")); });
  await page.keyboard.press("Escape");
  ok((await page.evaluate(() => document.activeElement?.id)) !== "tu-text", "Esc leaves the text box");
  await page.keyboard.press("ArrowLeft");
  await sleep(300);
  ok((await page.$$(".tu-hist")).length === 0, "next page has no history");
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction(() => document.querySelectorAll(".tu-hist").length === 3);
  ok(true, "previous page shows its saved translations again");
  await page.click(".tu-hist");
  ok(await visible("#pcard"), "tapping a saved line shows its card");
  await page.click("#tu-swap");
  await page.click("#tu-close");
  ok(!(await visible("#tutor")), "✕ closes the tutor");
  await page.keyboard.press("m");
  ok(await page.$eval("#view-reader", (e) => e.classList.contains("listening")), "M starts the mic");
  await page.keyboard.press("m");
  await sleep(100);
  ok(!(await page.$eval("#view-reader", (e) => e.classList.contains("listening"))) && !(await visible("#listen-pill")), "M again stops it (nothing heard: no request)");

  // Escape cancels dictation: nothing is sent
  let n0 = apiRequests.length;
  await page.keyboard.press("m");
  await say("かいぞく");
  ok((await text("#listen-pill .lp-text")) === "かいぞく", "pill shows what is heard");
  await page.keyboard.press("Escape");
  await sleep(300);
  ok(apiRequests.length === n0 && !(await visible("#listen-pill")) && !(await page.$eval("#view-reader", (e) => e.classList.contains("listening"))),
    "Esc cancels the page mic without translating");
  await page.keyboard.press("t");
  await page.waitForFunction(() => document.activeElement?.id === "tu-text");
  await page.click("#tu-mic");
  await say("what does this mean");
  ok((await page.$eval("#tu-text", (e) => e.value)) === "what does this mean", "tutor mic writes into the box");
  await page.keyboard.press("Escape");
  await sleep(300);
  ok(apiRequests.length === n0 && (await page.$eval("#tu-text", (e) => e.value)) === "" && (await visible("#tutor")) &&
    !(await page.$eval("#tutor", (e) => e.classList.contains("listening"))), "Esc cancels the tutor mic: nothing sent, box cleared, tutor stays open");
  await page.click("#tu-close");

  // OCR: tap a word on the page -> word card beside it; "Whole line" -> line card
  await page.waitForFunction(() => document.querySelectorAll("#ocr-layer .ob").length > 0, { timeout: 5000 });
  const ob = await page.$eval("#ocr-layer .ob", (e) => { const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
  const label0 = await text("#page-label");
  nextResult = MOCK_WORD;
  n0 = apiRequests.length;
  await page.touchscreen.tap(ob.x, ob.y);
  await page.waitForSelector(".pcard.word:not([hidden])", { timeout: 15000 });
  const wordPrompt = lastReq().body.messages[0].content.at(-1).text;
  ok(/Tapped word on the page, in the speech bubble 「.+」/.test(wordPrompt) && wordPrompt.includes("Text on these pages, read by OCR"),
    "tapping a word sends the word with its bubble and the page's text");
  ok((await text(".pc-label")).startsWith("On the page · in") && (await text("#page-label")) === label0, "word card says where it is from; the page didn't turn");
  const geo = await page.evaluate(() => {
    const ws = document.querySelectorAll("#ocr-layer .ow").length;
    const b = document.querySelector("#ocr-layer .ob.has-word").getBoundingClientRect();
    const card = document.getElementById("pcard");
    const c = card.getBoundingClientRect();
    const overlap = b.left < c.right && b.right > c.left && b.top < c.bottom && b.bottom > c.top;
    const dist = Math.min(...[c.left - b.right, b.left - c.right, c.top - b.bottom, b.top - c.bottom].filter((d) => d >= 0));
    const outline = getComputedStyle(document.querySelector("#ocr-layer .ob:not(.has-word)") || document.querySelector("#ocr-layer .ob")).outlineStyle;
    return { ws, overlap, dist: Math.round(dist), w: Math.round(c.width), outline, anchored: card.classList.contains("anchored"),
      inView: c.left >= 0 && c.top >= 0 && c.right <= innerWidth && c.bottom <= innerHeight };
  });
  ok(geo.ws > 0, "the tapped word is highlighted");
  ok(geo.anchored && !geo.overlap && geo.dist < 30 && geo.inView, `the card sits next to the whole bubble without covering it (${JSON.stringify(geo)})`);
  ok(geo.w === 248, `word card at 80% size (${geo.w}px wide)`);
  ok(geo.outline === "none", "no dashed outlines on the bubbles");
  // Text size: the card's Japanese vs the lettering on the page (column width of the tapped bubble's lines).
  const sizes = await page.evaluate(() => {
    const img = document.getElementById("page-a");
    const scale = img.getBoundingClientRect().height / img.naturalHeight;
    const px = (sel) => parseFloat(getComputedStyle(document.querySelector(sel)).fontSize);
    return { scale, word: px(".pc-word"), en: px(".pc-en"), sub: px(".pc-read") };
  });
  const glyph = 24 * sizes.scale; // median OCR character size is 24 px on a 1200 px page
  ok(sizes.en >= glyph * 0.8 && sizes.en <= glyph * 1.6 && sizes.sub >= glyph * 0.6,
    `card text close to the manga lettering (manga ≈${glyph.toFixed(1)}px; card word ${sizes.word}px, English ${sizes.en.toFixed(1)}px, reading ${sizes.sub.toFixed(1)}px)`);
  await shot("13-ocr-word");
  nextResult = MOCK_RESULT;
  await page.click(".pc-btn:nth-child(2)"); // Whole line
  await page.waitForSelector(".pcard.line:not([hidden])", { timeout: 15000 });
  ok(lastReq().body.messages[0].content.at(-1).text.includes("Tapped on the page") && (await text(".pc-label")).startsWith("On the page"),
    "Whole line translates the bubble");
  ok(await page.$eval("#ocr-layer .ob.active", () => true).catch(() => false), "the whole bubble is highlighted");
  const lineGeo = await page.evaluate(() => {
    const a = document.querySelector("#ocr-layer .ob.active").getBoundingClientRect(), c = document.getElementById("pcard").getBoundingClientRect();
    return !(a.left < c.right && a.right > c.left && a.top < c.bottom && a.bottom > c.top);
  });
  ok(lineGeo, "the line card doesn't cover its bubble");
  await shot("14-ocr-line");
  await page.keyboard.press("Escape");
  ok(!(await page.$("#ocr-layer .ow, #ocr-layer .ob.active")), "Esc puts the card away and clears the highlight");
  await page.touchscreen.tap(ob.x, ob.y);
  await page.waitForSelector(".pcard.word:not([hidden])");
  ok(apiRequests.length === n0 + 2, "tapping the same word again shows the saved card (no new request)");

  // Ask tutor from a card, then dictate onto the draft (M is the tutor's English mic while it is open)
  await page.click(".pc-actions .pc-btn:last-child");
  await page.waitForFunction(() => document.activeElement?.id === "tu-text");
  const draft = await page.$eval("#tu-text", (e) => e.value);
  ok(draft.startsWith("About 「") && (await visible("#tu-mic")) && (await visible("#tu-send")), "Ask tutor: draft in the box, mic and send both there");
  const h0 = await page.$eval("#tu-text", (e) => e.offsetHeight);
  await page.$eval("#tu-text", (e) => e.blur());
  await page.keyboard.press("m");
  ok(await page.$eval("#tutor", (e) => e.classList.contains("listening")) && !(await page.$eval("#view-reader", (e) => e.classList.contains("listening"))),
    "M with the tutor open starts the tutor's mic, not the page's");
  await say("why is the verb at the end here");
  ok((await page.$eval("#tu-text", (e) => e.value)) === `${draft}why is the verb at the end here`, "dictation is added after the draft");
  await say("why is the verb at the end here ".repeat(14).trim());
  const grown = await page.$eval("#tu-text", (e) => ({ h: e.offsetHeight, over: e.classList.contains("overflowing"), max: parseFloat(getComputedStyle(e).maxHeight) }));
  ok(h0 >= 60 && grown.h === grown.max && grown.over, `the box starts at two lines (${h0}px), grows to its maximum (${grown.h}px), then scrolls`);
  await page.keyboard.press("Escape");
  ok((await page.$eval("#tu-text", (e) => e.value)) === draft, "Esc while dictating restores the draft");
  await page.click("#tu-mic");
  await say("what does this mean");
  const nSent = apiRequests.length;
  await page.click("#tu-mic");
  for (let i = 0; i < 100 && apiRequests.length === nSent; i++) await sleep(50);
  await page.waitForFunction(() => !document.querySelector(".tu-a.pending"), { timeout: 15000 });
  ok(lastReq().body.messages.at(-1).content.at(-1).text.includes(`${draft}what does this mean`), "stopping the mic sends the draft with the dictated question");
  const h1 = await page.$eval("#tu-text", (e) => ({ h: e.offsetHeight, over: e.classList.contains("overflowing") }));
  ok(h1.h === h0 && !h1.over, "the box shrinks back once sent");
  await shot("16-tutor-draft");
  await page.click("#tu-close");
  await page.keyboard.press("Escape");

  // model switch: haiku has no fallbacks; page images when the setting is on
  await setSettings({ model: "claude-haiku-5-5", sendPage: true });
  await page.reload({ waitUntil: "networkidle0" });
  await page.waitForFunction(() => document.getElementById("page-a").naturalWidth > 0);
  await page.click("#page-mic");
  await say("テスト");
  await page.click("#page-mic");
  await page.waitForSelector(".pcard:not([hidden]) .pc-line", { timeout: 15000 });
  req = lastReq();
  ok(req.body.model === "claude-haiku-5-5" && !("fallbacks" in req.body), "Haiku request has no fallbacks");
  ok(req.body.messages[0].content[0].type === "image", "page image attached when the setting is on");
  await setSettings({ sendPage: false });

  // ---- two-page spreads ----
  await setSettings({ layout: "double", offset: true });
  await page.evaluate(() => (location.hash = "#/read/one-piece/1/0"));
  await page.reload({ waitUntil: "networkidle0" });
  await pagesLoaded();
  const two = () => page.$eval("#spread", (e) => e.classList.contains("two"));
  const key = async (k) => { await page.keyboard.press(k); await sleep(150); await pagesLoaded(); };
  ok((await text("#page-label")) === "1 / 53" && !(await two()), "offset on: chapter's first page is shown alone");
  await key("ArrowLeft");
  ok((await text("#page-label")) === "2–3 / 53" && (await two()), "next shows pages 2–3 side by side");
  const order = await page.evaluate(() => {
    const [a, b] = [...document.querySelectorAll("#spread img")].map((i) => i.getBoundingClientRect());
    return { aLeft: a.left, bLeft: b.left, gap: Math.abs(a.left - b.right), h: a.height };
  });
  ok(order.aLeft > order.bLeft && order.gap < 2, "RTL: earlier page on the right, pages touching");
  await shot("09-spread");
  await key("ArrowLeft");
  ok((await text("#page-label")) === "4–5 / 53", "next spread 4–5");
  await key("ArrowRight");
  ok((await text("#page-label")) === "2–3 / 53", "previous spread 2–3");
  await key("o");
  ok((await text("#page-label")) === "1–2 / 53" && !(await page.$eval("#offset-btn", (e) => e.classList.contains("on"))), "offset off: pages pair 1–2");
  await key("ArrowLeft");
  ok((await text("#page-label")) === "3–4 / 53", "offset off: next spread 3–4");
  await key("o");
  ok((await text("#page-label")) === "3 / 53" || (await text("#page-label")) === "2–3 / 53", `offset back on keeps page 3 on screen (${await text("#page-label")})`);
  await scrubTo(-1);
  await sleep(150); await pagesLoaded();
  ok((await text("#page-label")) === "52–53 / 53", "last spread 52–53");
  await key("ArrowLeft");
  ok((await text("#chapter-btn")) === "Chapter 2" && /^1 \//.test(await text("#page-label")), "next goes to chapter 2, title page alone");
  await key("ArrowRight");
  ok((await text("#chapter-btn")) === "Chapter 1" && (await text("#page-label")) === "52–53 / 53", "back from chapter 2 lands on the last spread of chapter 1");

  // a line said on a two-page spread is saved for the spread
  await page.click("#tutor-toggle").catch(async () => {
    await page.evaluate(() => document.getElementById("view-reader").classList.remove("chrome-hidden"));
    await sleep(400);
    await page.click("#tutor-toggle");
  });
  await page.type("#tu-text", "ゾロ");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".pcard:not([hidden]) .pc-line", { timeout: 15000 });
  ok(lastReq().body.messages[0].content.at(-1).text.includes("Chapter 1, pages 52–53"), "the prompt names both pages on screen");
  ok((await page.$$(".tu-hist")).length === 1, "it shows in the spread's history");
  await shot("11-spread-tutor");
  await page.click("#tu-close");

  await page.evaluate(() => document.getElementById("view-reader").classList.remove("chrome-hidden"));
  await sleep(400);
  await key("d"); // double -> auto
  ok((await text("#layout-btn")) === "Auto", "D cycles to auto");
  await key("d"); // auto -> single
  ok(!(await two()) && (await text("#layout-btn")) === "1 page", "D cycles to one page");

  // portrait layout
  await page.setViewport({ width: 820, height: 1180, hasTouch: true });
  await page.keyboard.press("t");
  await sleep(300);
  await shot("12-portrait-tutor");
  const pt = await page.$eval("#tutor", (e) => { const r = e.getBoundingClientRect(); return { w: r.width, h: r.height }; });
  ok(pt.w === 430 && pt.h === 1180, `portrait: tutor is a side panel over the page (${JSON.stringify(pt)})`);
  await page.keyboard.press("Escape");
  await page.click("#tu-close");
  await page.setViewport({ width: 1180, height: 820, hasTouch: true });

  // ---- settings ----
  await page.evaluate(() => (location.hash = "#/settings"));
  await page.waitForFunction(() => document.querySelectorAll(".manage-row").length === 2);
  ok((await page.$eval("#set-model", (e) => e.value)) === "claude-haiku-5-5" && (await page.$eval("#set-model-word", (e) => e.value)) === "claude-haiku-5-5" &&
    (await page.$eval("#set-model-tutor", (e) => e.value)) === "claude-opus-5-5", "settings shows the three models");
  const usageRows = await page.$$eval("#usage-models tr", (rs) => rs.map((r) => [...r.children].map((c) => c.textContent)));
  const names = usageRows.slice(1).map((r) => r[0]);
  ok(names.includes("Opus 5.5") && names.includes("Haiku 5.5") && names.includes("Total"), `usage per model (${names.join(", ")})`);
  const usageData = await page.evaluate(() => JSON.parse(localStorage.getItem("manga-reader:usage")));
  const calls = Object.values(usageData.models).reduce((a, b) => a + b.calls, 0);
  ok(calls === apiRequests.length && usageData.uses.word?.calls > 0 && usageData.uses.line?.calls > 0 && usageData.uses.tutor?.calls > 0,
    `every answered request is counted, by use (${calls} of ${apiRequests.length})`);
  const opus = usageData.models["claude-opus-5-5"];
  ok(Math.abs(opus.cost - (opus.input * 4 + opus.output * 20 + opus.cacheRead * 0.2 + opus.cacheWrite * 5) / 1e6) < 1e-9, `Opus cost from list prices ($${opus.cost.toFixed(4)})`);
  ok(/\$|¢/.test(await text("#usage-totals")), "spend totals shown");
  await page.$eval("#usage-totals", (e) => e.closest(".card").scrollIntoView());
  await shot("15-usage");
  await page.select("#set-model-tutor", "claude-sonnet-5-5");
  ok(await page.evaluate(() => JSON.parse(localStorage.getItem("manga-reader:settings")).tutorModel === "claude-sonnet-5-5"), "changing a model saves it");
  ok((await page.$eval("#set-card-size", (e) => e.value)) === "0.8", "card size is 80% by default");
  await page.select("#set-card-size", "1");
  ok((await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--cs").trim())) === "1", "card size applies at once");
  ok((await page.$eval("#set-layout", (e) => e.value)) === "single" && (await page.$eval("#set-offset", (e) => e.checked)), "settings shows layout and offset");
  await shot("08-settings");

  // ---- offline ----
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload({ waitUntil: "networkidle0" }); // make sure the SW controls the page
  await page.setOfflineMode(true);
  server.close();
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.evaluate(() => (location.hash = "#/read/one-piece"));
  await page.waitForFunction(() => document.getElementById("page-a").naturalWidth > 0, { timeout: 10000 });
  ok(true, "app opens and shows pages while offline");
  await page.evaluate(() => document.getElementById("view-reader").classList.remove("chrome-hidden"));
  await sleep(400);
  await page.click("#tutor-toggle");
  await page.type("#tu-text", "what is this");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".tu-a.error");
  ok((await text(".tu-a.error")).includes("offline"), "offline tutor question shows a clear message");
} catch (err) {
  failures++;
  console.log("FAIL  exception:", err);
  await shot("zz-failure").catch(() => {});
} finally {
  const relevant = consoleErrors.filter((e) => !e.includes("ERR_INTERNET_DISCONNECTED") && !e.includes("Failed to load resource"));
  ok(relevant.length === 0, `no console errors${relevant.length ? ": " + relevant.join(" | ") : ""}`);
  await browser.close();
  server.close();
  console.log(failures ? `\n${failures} failure(s)` : "\nAll checks passed");
  process.exit(failures ? 1 : 0);
}
