// Study test in headless Chrome: import a vocab file, select a chapter, play the
// game (right, wrong, "I was right", a rock landing), the word list, and sync between two
// "devices" (two browser profiles). No API calls.
//
//   node study.mjs <vocab file> <e2e fixtures dir> [screenshot dir]
//
// "Make word lists" runs against a mocked, streamed Claude API with the fixture
// "One Piece 0001-0002.cbz" (which has OCR).

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const here = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(here, "../../app");
const VOCAB = path.resolve(process.argv[2]);
const FIX = path.resolve(process.argv[3]);
const SHOTS = process.argv[4];
const PORT = 8124;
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
const shot = async (page, name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); } };

async function launch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mr-study-"));
  const browser = await puppeteer.launch({ executablePath: "/usr/bin/google-chrome", headless: true, userDataDir: dir, args: ["--no-sandbox", "--lang=en-US"] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1180, height: 820, hasTouch: true });
  page.errors = [];
  page.on("console", (m) => { if (m.type() === "error") page.errors.push(m.text()); });
  page.on("pageerror", (e) => page.errors.push(String(e)));
  page.on("dialog", (d) => { console.log("dialog:", d.message()); d.accept(); });
  await page.goto(`${ORIGIN}/#/study`);
  await page.waitForSelector("#view-study:not([hidden])");
  return { browser, page };
}

// ---------------------------------------------------------------- answer matching (pure)
{
  const { browser, page } = await launch();
  const r = await page.evaluate(async () => {
    const v = await import("/js/vocab.js");
    const m = (a, list) => v.matches(a, list);
    return {
      exact: m("arrive", ["arrive", "reach"]),
      to: m("to arrive", ["arrive"]),
      typo: m("arive", ["arrive"]),
      typo2: m("frustratign", ["frustrating"]),
      plural: m("clues", ["clue", "lead"]),
      ing: m("fainting", ["faint", "pass out"]),
      paren: m("stop", ["stop (a vehicle)"]),
      phrase: m("Lose one's temper", ["snap", "lose one's temper"]),
      several: m("dog, kill", ["kill"]),
      caseP: m("I SEE!", ["I see"]),
      wrongShort: m("cat", ["car"]),
      wrong: m("happy", ["sad", "unhappy"]),
      wrongEmpty: m("", ["sad"]),
      furi1: v.furigana("見つける", "みつける"),
      furi2: v.furigana("足を踏み入れる", "あしをふみいれる"),
      furi3: v.furigana("アホ", "あほ"),
      furi4: v.furigana("偉大", "いだい"),
    };
  });
  ok(r.exact && r.to && r.typo && r.typo2 && r.plural && r.ing && r.paren && r.phrase && r.several && r.caseP, "close-enough answers pass");
  ok(!r.wrongShort && !r.wrong && !r.wrongEmpty, "wrong answers fail (short words need exact spelling)");
  ok(JSON.stringify(r.furi1) === JSON.stringify([{ text: "見", rt: "み" }, { text: "つける" }]), "furigana over the kanji only (見つける)");
  ok(JSON.stringify(r.furi2) === JSON.stringify([{ text: "足", rt: "あし" }, { text: "を" }, { text: "踏", rt: "ふ" }, { text: "み" }, { text: "入", rt: "い" }, { text: "れる" }]), "furigana with several kanji runs");
  ok(r.furi3.length === 1 && !r.furi3[0].rt && r.furi4[0].rt === "いだい", "no furigana on kana words");
  await browser.close();
}

// ---------------------------------------------------------------- device A: import, play
const A = await launch();
let page = A.page;
ok(await page.$eval("#study-empty", (e) => !e.hidden), "Study starts empty");
ok(await page.$eval("#view-study .tab.on", (e) => e.textContent) === "Study", "header: Study tab highlighted");
await shot(page, "01-study-empty");

const input = await page.$("#study-import");
await input.uploadFile(VOCAB);
await page.waitForSelector(".sr");
const rowText = await page.$eval(".sr", (e) => e.textContent);
const total = JSON.parse(fs.readFileSync(VOCAB, "utf8")).chapters[0].words.length;
ok(rowText.includes(`${total} to learn`), `imported list shows ${total} to learn`);
ok(await page.$eval("#app-toast", (e) => !e.hidden && /words/.test(e.textContent)), "import toast");

await page.click(".sr .sr-main");
ok(await page.$eval("#study-actions", (e) => !e.hidden), "selecting a chapter shows Play / Word list");
await shot(page, "02-study-selected");

// Library tab fades in, back to study
await page.click("#view-study .tab:not(.on)");
await page.waitForSelector("#view-library:not([hidden])");
ok(await page.$eval("#view-library", (e) => e.classList.contains("tab-in")), "tab switch animates");
await page.click("#view-library .tab:not(.on)");
await page.waitForSelector("#view-study:not([hidden])");

// Word list
await page.click(".sr-open");
await page.waitForSelector("#view-words:not([hidden]) .wl");
ok(await page.$$eval(".wl", (l) => l.length) === total, "word list shows every word to learn");
ok(await page.$eval(".wl ruby rt", (e) => e.textContent.length > 0), "word list has furigana");
await shot(page, "03-words");
await page.click(".wl .wl-known");
await page.waitForFunction((n) => document.querySelectorAll(".wl").length === n - 1, {}, total);
ok(true, "Mark known removes it from To learn");
await page.click('.seg button[data-filter="known"]');
await page.waitForFunction(() => document.querySelectorAll(".wl.known").length === 1);
ok(true, "Known filter shows it");
await page.click(".wl .wl-known"); // un-mark again
await page.click('.seg button[data-filter="learn"]');

// Play
await page.click("#words-play");
await page.waitForSelector("#view-play:not([hidden]) .play-card");
ok(await page.$eval(".play-card", (e, n) => e.textContent.includes(`${n} words to learn`), total), "start card counts the words");
await shot(page, "04-play-start");
await page.keyboard.press("Enter");
await page.waitForFunction(() => window.mangaReader.gravity.rocks.length >= 2, { timeout: 8000 });
ok(await page.$eval("#play-overlay", (e) => e.hidden), "game running, two rocks falling");
await sleep(1500);
await shot(page, "05-play-running");

const lowest = () => page.evaluate(() => {
  const g = window.mangaReader.gravity;
  const r = [...g.rocks].sort((a, b) => b.y - a.y)[0];
  return r && { ja: r.word.ja, meanings: r.word.meanings, y: r.y };
});
// Right answer (slightly misspelt) on the lowest rock
let target = await lowest();
const m0 = target.meanings[0];
const typo = m0.length > 7 ? m0.slice(0, 3) + m0.slice(4) : m0; // drop a letter in long words
await page.type("#play-answer", `to ${typo}`);
await page.keyboard.press("Enter");
await sleep(100);
ok(await page.evaluate((ja) => !window.mangaReader.gravity.rocks.some((r) => r.word.ja === ja), target.ja), `"to ${typo}" breaks ${target.ja}`);
ok(await page.evaluate(() => window.mangaReader.gravity.learned.length === 1), "first-try word counts as learned");
await sleep(400);
await shot(page, "06-play-hit");

// Wrong answer, then "I was right"
await page.waitForFunction(() => window.mangaReader.gravity.rocks.length >= 1);
target = await lowest();
await page.type("#play-answer", "zzzz qqqq");
await page.keyboard.press("Enter");
await sleep(50);
ok(await page.$eval("#play-right", (e) => !e.hidden), "wrong answer shows I was right");
ok(await page.$eval("#play-form", (e) => e.classList.contains("shake")), "input shakes");
await page.click("#play-right");
await sleep(50);
ok(await page.evaluate((ja) => !window.mangaReader.gravity.rocks.some((r) => r.word.ja === ja), target.ja), "I was right breaks the rock");
ok(await page.evaluate(() => window.mangaReader.gravity.learned.length === 2), "...and still counts as first try");

// Let a rock land: speed it up
await page.waitForFunction(() => window.mangaReader.gravity.rocks.length >= 1);
await page.evaluate(() => { const g = window.mangaReader.gravity; const r = [...g.rocks].sort((a, b) => b.y - a.y)[0]; r.y = g.H - r.ry; });
await page.waitForSelector("#play-overlay:not([hidden]) .pc-mean");
const landed = await page.evaluate(() => window.mangaReader.gravity.revealWord);
ok(await page.evaluate(() => window.mangaReader.gravity.lives === 2), "landing costs a life");
await shot(page, "07-play-landed");
await page.type("#play-answer", "qqq");
await page.keyboard.press("Enter");
ok(await page.$eval("#play-overlay", (e) => !e.hidden), "wrong meaning doesn't dismiss the reveal");
await page.$eval("#play-answer", (e) => { e.value = ""; });
await page.type("#play-answer", landed.meanings[landed.meanings.length - 1]);
await page.keyboard.press("Enter");
await sleep(50);
ok(await page.$eval("#play-overlay", (e) => e.hidden), "typing a meaning continues");
ok(await page.evaluate((ja) => window.mangaReader.gravity.queue.some((w) => w.ja === ja), landed.ja), "landed word comes back later");

// Pause with Escape
await page.keyboard.press("Escape");
ok(await page.evaluate(() => window.mangaReader.gravity.state === "paused"), "Escape pauses");
await page.keyboard.press("Escape");

// Back to study: known count went up
await page.goto(`${ORIGIN}/#/study`);
await page.waitForSelector(".sr");
await sleep(200);
const rowAfter = await page.$eval(".sr", (e) => e.textContent);
ok(rowAfter.includes(`${total - 2} to learn`) && rowAfter.includes("2 known"), `study row: ${total - 2} to learn, 2 known`);

// ---------------------------------------------------------------- sync to device B
const syncJson = await page.evaluate(async () => JSON.stringify(await (await import("/js/vocab.js")).syncFile()));
const syncPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mr-sync-")), "sync.json");
fs.writeFileSync(syncPath, syncJson);

const B = await launch();
await B.page.goto(`${ORIGIN}/#/settings`);
await B.page.waitForSelector("#view-settings:not([hidden])");
const load = await B.page.$("#sync-load");
await load.uploadFile(syncPath);
await B.page.waitForFunction(() => /Synced/.test(document.querySelector("#sync-status").textContent));
ok(/1 word list, 2 newly known words/.test(await B.page.$eval("#sync-status", (e) => e.textContent)), "device B: sync brings the list and 2 known words");
await load.uploadFile(syncPath);
await B.page.waitForFunction(() => /up to date/.test(document.querySelector("#sync-status").textContent));
ok(true, "loading the same sync file again changes nothing");

// B un-marks one known word; a sync back to A must carry that (newer wins)...
await B.page.evaluate(async () => {
  const v = await import("/js/vocab.js");
  const db = await import("/js/db.js");
  const k = (await db.getAllKnown()).find((x) => x.known);
  await new Promise((r) => setTimeout(r, 5));
  await v.setKnown([{ ja: k.ja, reading: k.reading }], false);
});
// ...while A plays more (a miss on a word doesn't overrule anything)
const syncB = await B.page.evaluate(async () => JSON.stringify(await (await import("/js/vocab.js")).syncFile()));
fs.writeFileSync(syncPath, syncB);
await page.goto(`${ORIGIN}/#/settings`);
await page.waitForSelector("#view-settings:not([hidden])");
await (await page.$("#sync-load")).uploadFile(syncPath);
await page.waitForFunction(() => /Synced|up to date/.test(document.querySelector("#sync-status").textContent));
const knownA = await page.evaluate(async () => (await (await import("/js/db.js")).getAllKnown()).filter((k) => k.known).length);
ok(knownA === 1, "un-marking on B reaches A after sync");

// Reset known: every known word of the chapter becomes "to learn" again
await page.goto(`${ORIGIN}/#/words/one-piece/70`);
await page.waitForSelector("#view-words:not([hidden]) .wl");
await page.evaluate(async () => {
  const db = await import("/js/db.js"), vocab = await import("/js/vocab.js");
  await vocab.setKnown((await db.getVocab("one-piece", 70)).words.slice(0, 5), true);
});
await page.click('#view-words .seg button[data-filter="all"]');
await page.waitForFunction(() => /\b[1-9]\d* known/.test(document.querySelector("#words-count").textContent) && !document.querySelector("#words-reset").disabled);
await page.click("#words-reset");
await page.waitForFunction(() => / 0 known/.test(document.querySelector("#words-count").textContent));
ok(await page.evaluate(async () => (await (await import("/js/db.js")).getAllKnown()).filter((k) => k.known).length === 0), "Reset known clears the chapter's known words");
ok(await page.evaluate(() => document.querySelector("#words-reset").disabled), "Reset known is disabled when nothing is known");

// Delete the list on A; syncing B's older copy back must not resurrect it
await page.goto(`${ORIGIN}/#/words/one-piece/70`);
await page.waitForSelector("#view-words:not([hidden]) .wl");
await page.click("#words-delete");
await page.waitForSelector("#view-study:not([hidden])");
await page.goto(`${ORIGIN}/#/settings`);
await (await page.$("#sync-load")).uploadFile(syncPath);
await page.waitForFunction(() => /Synced|up to date/.test(document.querySelector("#sync-status").textContent));
ok(await page.evaluate(async () => (await (await import("/js/db.js")).getAllVocab()).length === 0), "a deleted list stays deleted after sync");

// ---------------------------------------------------------------- phone-sized game on B
await B.page.setViewport({ width: 390, height: 760, hasTouch: true, isMobile: true });
await B.page.goto(`${ORIGIN}/#/study`);
await B.page.waitForSelector(".sr");
await shot(B.page, "08-phone-study");
await B.page.goto(`${ORIGIN}/#/play/one-piece/70`);
await B.page.waitForSelector(".play-card");
await B.page.keyboard.press("Enter");
await B.page.waitForFunction(() => window.mangaReader.gravity.rocks.length >= 2, { timeout: 8000 });
await sleep(2500);
await shot(B.page, "09-phone-play");
ok(await B.page.evaluate(() => window.mangaReader.gravity.rocks.every((r) => r.x - r.rx >= 0 && r.x + r.rx <= window.mangaReader.gravity.W)), "phone: rocks fit the screen");

// ---------------------------------------------------------------- learn (flashcards)
const D = await launch();
{
  const tiny = { format: "manga-reader-vocab", version: 1, series: { id: "one-piece", title: "One Piece" }, chapters: [{ number: 70, title: "T", words: [
    { ja: "海賊", reading: "かいぞく", meanings: ["pirate"], pos: "noun", page: 0, example: "海賊だ", note: "" },
    { ja: "宝", reading: "たから", meanings: ["treasure"], pos: "noun", page: 1, example: "", note: "" },
    { ja: "船", reading: "ふね", meanings: ["ship"], pos: "noun", page: 2, example: "", note: "" },
    { ja: "勇敢", reading: "ゆうかん", meanings: ["brave"], pos: "na-adjective", page: 3, example: "", note: "a note" },
  ] }] };
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mr-tiny-")), "tiny.json");
  fs.writeFileSync(f, JSON.stringify(tiny));
  const P = D.page;
  await (await P.$("#study-import")).uploadFile(f);
  await P.waitForSelector(".sr");
  await P.click(".sr .sr-main");
  await P.click("#study-learn");
  await P.waitForSelector("#view-learn:not([hidden]) .lc:not(.behind)");
  ok(/1 \/ 4/.test(await P.$eval("#learn-count", (e) => e.textContent)), "learn: card 1 / 4");
  ok(await P.$eval(".lc:not(.behind)", (e) => !e.classList.contains("open")), "meaning hidden at first");
  await P.keyboard.press("Space");
  ok(await P.$eval(".lc:not(.behind)", (e) => e.classList.contains("open")), "Space shows the meaning");
  await sleep(350);
  await shot(P, "11-learn-open");
  const top = () => P.evaluate(() => window.mangaReader.learn.word?.ja);
  const knownN = () => P.evaluate(async () => (await (await import("/js/db.js")).getAllKnown()).filter((k) => k.known).length);
  await P.keyboard.press("ArrowRight");            // know (round 1 -> known)
  await sleep(350);
  await P.keyboard.press("ArrowLeft");             // not yet
  await sleep(350);
  // swipe right with the mouse
  const box = await (await P.$(".lc:not(.behind)")).boundingBox();
  await P.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await P.mouse.down();
  for (let i = 1; i <= 8; i++) await P.mouse.move(box.x + box.width / 2 + i * 30, box.y + box.height / 2 + 5);
  await shot(P, "12-learn-swipe");
  await P.mouse.up();
  await sleep(350);
  ok(await knownN() === 2, "swipe right works; round-1 'know' marks known (2)");
  const lastWord = await top();
  await P.keyboard.press("ArrowLeft");
  await sleep(350);
  ok(await P.$eval(".lc-msg", (e) => /Round 1 done/.test(e.textContent) && /2 to go/.test(e.textContent)), "round 1 done: 2 to go");
  await shot(P, "13-learn-between");
  await P.keyboard.press("z");                     // undo back into round 1
  await sleep(100);
  ok(await top() === lastWord && /4 \/ 4/.test(await P.$eval("#learn-count", (e) => e.textContent)), "undo returns to the last card");
  await P.keyboard.press("ArrowRight");            // now know it -> known
  await sleep(350);
  ok(await knownN() === 3, "...and answering again marks it known (3)");
  await P.keyboard.press("Enter");                 // next round
  await sleep(100);
  ok(/Round 2 · 1 \/ 1/.test(await P.$eval("#learn-count", (e) => e.textContent)), "round 2 only has the not-yet word");
  await P.keyboard.press("ArrowLeft");             // still not
  await sleep(350);
  await P.keyboard.press("Enter");
  await sleep(100);
  await P.keyboard.press("ArrowRight");            // round 3: know it
  await sleep(350);
  ok(await P.$eval(".lc-msg", (e) => /You know them all/.test(e.textContent) && /3 marked known/.test(e.textContent)), "done after round 3; 3 marked known");
  ok(await knownN() === 3, "knowing it in a later round doesn't mark it known");
  await shot(P, "14-learn-done");
  // known-undo restores the earlier record
  await P.keyboard.press("z");
  await sleep(100);
  ok(await knownN() === 3 && /Round 3/.test(await P.$eval("#learn-count", (e) => e.textContent)), "undo from the end goes back to the last card");
  // presentation remote: forward = ArrowDown, back = ArrowUp, hold back = Shift+F5 then Cmd+Alt+P
  await P.evaluate(() => { window.__noReload = 1; });
  const isOpen = () => P.$eval(".lc:not(.behind)", (e) => e.classList.contains("open"));
  await P.keyboard.press("ArrowDown");
  ok(await isOpen(), "remote forward shows the meaning");
  await P.keyboard.press("ArrowDown");
  await sleep(350);
  ok(await P.$eval(".lc-msg", (e) => /You know them all/.test(e.textContent)), "remote forward again = know it");
  await P.keyboard.down("Shift"); await P.keyboard.press("F5"); await P.keyboard.up("Shift");
  await P.keyboard.down("Alt"); await P.keyboard.down("Meta"); await P.keyboard.press("p"); await P.keyboard.up("Meta"); await P.keyboard.up("Alt");
  await sleep(300);
  ok(await P.evaluate(() => window.__noReload === 1), "Shift+F5 doesn't reload the app");
  ok(/Round 3/.test(await P.$eval("#learn-count", (e) => e.textContent)) && !(await isOpen()), "remote hold-back = undo");
  const cls = (c) => P.$eval(".lc:not(.behind)", (e, c) => e.classList.contains(c), c);
  // the cards are shuffled: give this one an example sentence so the hint step is there
  await P.evaluate(() => { const l = window.mangaReader.learn; l.word.example ||= "例文だ"; l.render(); });
  await P.keyboard.press("ArrowUp");
  ok(await cls("hint") && !(await isOpen()), "remote back on a fresh card shows only the sentence");
  ok(await P.$eval(".lc:not(.behind) .lc-hint", (e) => getComputedStyle(e).display !== "none"), "the hint sentence is visible");
  ok(await P.$eval(".lc:not(.behind) .lc-mean", (e) => !e.offsetHeight || getComputedStyle(e.parentNode).opacity === "0"), "…without the meaning");
  await P.keyboard.press("ArrowUp");
  ok(await isOpen(), "remote back again shows the meaning");
  await P.keyboard.press("ArrowUp");
  await sleep(350);
  ok(await P.$eval(".lc-msg", (e) => /Round 3 done/.test(e.textContent)), "remote back once more = not yet");
  await P.keyboard.press("ArrowDown");
  await sleep(100);
  ok(/Round 4 · 1 \/ 1/.test(await P.$eval("#learn-count", (e) => e.textContent)), "remote forward starts the next round");
  await P.evaluate(() => { const l = window.mangaReader.learn; l.word.example ||= "例文だ"; l.render(); });
  await P.keyboard.press("ArrowUp");
  await P.keyboard.press("ArrowRight");
  ok(await isOpen() && /Round 4/.test(await P.$eval("#learn-count", (e) => e.textContent)), "→ while the hint is up shows the meaning");
  await P.evaluate(() => window.mangaReader.learn.render());
  await P.keyboard.press("ArrowUp");
  await P.keyboard.press("ArrowDown");
  ok(await isOpen() && /Round 4/.test(await P.$eval("#learn-count", (e) => e.textContent)), "remote forward while the hint is up shows the meaning");
  await sleep(300);
  await shot(P, "14b-learn-hint-open");
  await P.setViewport({ width: 390, height: 760, hasTouch: true, isMobile: true });
  await sleep(200);
  await shot(P, "15-learn-phone");
}

// ---------------------------------------------------------------- kanji explorer (mocked API)
const E = await launch();
{
  const P = E.page;
  const kBodies = [];
  const K = {
    "海": { meanings: ["sea", "ocean"], on: ["カイ"], kun: ["うみ"], strokes: 9, jlpt: "N2",
      parts: [{ part: "氵", name: "water (氵, from 水)", meaning: "water", role: "meaning", radical: true }, { part: "毎", name: "every", meaning: "every", role: "sound", radical: false }],
      story: "Water that is everywhere: the sea.", words: [{ ja: "海", reading: "うみ", meaning: "sea" }, { ja: "海外", reading: "かいがい", meaning: "abroad" }] },
    "賊": { meanings: ["thief", "rebel"], on: ["ゾク"], kun: [], strokes: 13, jlpt: "",
      parts: [{ part: "貝", name: "shell", meaning: "money", role: "meaning", radical: true }, { part: "戎", name: "weapons", meaning: "arms", role: "shape", radical: false }],
      story: "Memory aid: someone with weapons after your money.", words: [{ ja: "盗賊", reading: "とうぞく", meaning: "thief" }] },
    "氵": { meanings: ["water"], on: [], kun: [], strokes: 3, jlpt: "",
      parts: [{ part: "氵", name: "water", meaning: "water", role: "meaning", radical: true }], story: "Three drops of water.", words: [{ ja: "海", reading: "うみ", meaning: "sea" }] },
  };
  await P.setRequestInterception(true);
  P.on("request", (req) => {
    if (!req.url().startsWith("https://api.anthropic.com/")) return req.continue();
    const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "POST, OPTIONS" };
    if (req.method() === "OPTIONS") return req.respond({ status: 204, headers: cors });
    const body = JSON.parse(req.postData());
    kBodies.push(body);
    const text = body.messages[0].content;
    const chars = (text.match(/^Kanji: (.*)$/m)?.[1] ?? "").split(" ").filter((c) => K[c]);
    const out = { word: /^Word:/m.test(text) ? "海 (sea) + 賊 (thief): a sea thief. Both use their on'yomi here." : "", kanji: chars.map((c) => ({ char: c, ...K[c] })) };
    req.respond({ status: 200, headers: { ...cors, "content-type": "application/json" }, body: JSON.stringify({
      id: "msg_k", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: JSON.stringify(out) }],
      stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 400, output_tokens: 600 } }) });
  });
  await P.evaluate(() => localStorage.setItem("manga-reader:settings", JSON.stringify({ apiKey: "sk-ant-test" })));
  await P.reload();
  await P.waitForSelector("#view-study:not([hidden])");
  const list = { format: "manga-reader-vocab", version: 1, series: { id: "one-piece", title: "One Piece" }, chapters: [{ number: 70, title: "T", words: [
    { ja: "海賊", reading: "かいぞく", meanings: ["pirate"], pos: "noun", page: 0, example: "", note: "" },
    { ja: "海辺", reading: "うみべ", meanings: ["beach", "seaside"], pos: "noun", page: 1, example: "", note: "" },
    { ja: "ゴム", reading: "ごむ", meanings: ["rubber"], pos: "noun", page: 2, example: "", note: "" },
  ] }] };
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mr-kanji-")), "k.json");
  fs.writeFileSync(f, JSON.stringify(list));
  await (await P.$("#study-import")).uploadFile(f);
  await P.waitForSelector(".sr");
  await P.click(".sr .sr-main");
  await P.click("#study-words");
  await P.waitForSelector(".wl");
  ok(await P.$$eval(".wl", (rows) => rows.map((r) => !!r.querySelector(".wl-kanji")).join()) === "true,true,false", "word list: Kanji button only on words with kanji");
  await P.click(".wl .wl-kanji");
  await P.waitForSelector(".kx:not([hidden])");
  await P.waitForFunction(() => /sea/.test(document.querySelector(".kx-mean")?.textContent), { timeout: 10000 });
  const kx = (sel) => P.$eval(sel, (e) => e.textContent);
  ok(await kx(".kx-glyph") === "海" && await P.$$eval(".kx-tab", (t) => t.map((x) => x.textContent).join("")) === "海賊", "explorer opens on 海 with tabs 海 賊");
  ok(/sea thief/.test(await kx(".kx-word-note")), "the word breakdown is shown");
  ok(await P.$$eval(".kx-part", (p) => p.length) === 2 && /radical/.test(await kx(".kx-part")), "parts listed, radical marked");
  ok(/海辺/.test(await P.$eval(".kx-body", (e) => e.textContent)) && /In your word lists/.test(await P.$eval(".kx-body", (e) => e.textContent)), "words from your lists that share the kanji");
  const b0 = kBodies[0];
  ok(kBodies.length === 1 && /Word: 海賊 \(かいぞく\)/.test(b0.messages[0].content) && /Kanji: 海 賊/.test(b0.messages[0].content), "one request for the word and both kanji");
  ok(b0.model === "claude-opus-5-5" && b0.output_config?.effort === "low" && b0.output_config?.format?.type === "json_schema", "request: Opus, low effort, JSON schema");
  await sleep(250);
  await shot(P, "16-kanji");
  await P.click(".kx-tab:nth-child(2)");
  ok(await kx(".kx-glyph") === "賊" && /thief/.test(await kx(".kx-mean")) && kBodies.length === 1, "second tab: 賊, no new request");
  await P.keyboard.press("ArrowLeft");
  ok(await kx(".kx-glyph") === "海", "arrow keys switch kanji");
  await P.click(".kx-part.go");
  await P.waitForFunction(() => document.querySelector(".kx-glyph")?.textContent === "氵" && /water/.test(document.querySelector(".kx-mean")?.textContent), { timeout: 10000 });
  ok(kBodies.length === 2 && /Kanji: 氵/.test(kBodies[1].messages[0].content) && !/Word:/.test(kBodies[1].messages[0].content), "tapping a part explores it (one more request, no word)");
  ok(await P.$eval(".kx-back", (e) => e.style.visibility) === "visible", "back button shown when deeper");
  await P.keyboard.press("Backspace");
  ok(await kx(".kx-glyph") === "海" && await P.$$eval(".kx-tab", (t) => t.length) === 2, "back returns to the word");
  await P.keyboard.press("Escape");
  ok(await P.$eval(".kx", (e) => e.hidden), "Esc closes it");
  await P.click(".wl .wl-kanji");
  ok(await P.$eval(".kx-mean", (e) => /sea/.test(e.textContent)) && kBodies.length === 2, "reopening uses the saved answer (no request)");
  await P.keyboard.press("Escape");
  ok(await P.evaluate(() => JSON.parse(localStorage.getItem("manga-reader:usage")).uses.kanji.calls === 2), "usage counted as kanji explorer");
  // From Learn: K opens it, and keys don't reach the cards underneath.
  await P.goto(`${ORIGIN}/#/learn/one-piece/70`);
  await P.waitForSelector("#view-learn:not([hidden]) .lc:not(.behind)");
  const learnWord = await P.evaluate(() => window.mangaReader.learn.word.ja);
  if (learnWord === "ゴム") { await P.keyboard.press("ArrowLeft"); await sleep(350); }
  const before = await P.$eval("#learn-count", (e) => e.textContent);
  ok(await P.$(".lc:not(.behind) .lc-kanji") !== null, "Learn card has a Kanji button");
  await P.keyboard.press("k");
  await P.waitForSelector(".kx:not([hidden])");
  await sleep(250);
  await P.keyboard.press("ArrowRight");
  ok(await P.$eval("#learn-count", (e) => e.textContent) === before, "arrow keys in the explorer don't answer the card");
  await shot(P, "17-kanji-learn");
  await P.keyboard.press("Escape");
  await P.click(".lc:not(.behind) .lc-kanji");
  await P.waitForSelector(".kx:not([hidden])");
  ok(await P.$eval(".lc:not(.behind)", (e) => !e.classList.contains("open")) && await P.$eval("#learn-count", (e) => e.textContent) === before, "tapping the button doesn't flip or swipe the card");
  await P.keyboard.press("Escape");
  await P.setViewport({ width: 390, height: 760, hasTouch: true, isMobile: true }); // reloads the page
  await P.waitForSelector("#view-learn:not([hidden]) .lc:not(.behind) .lc-kanji");
  if (await P.evaluate(() => window.mangaReader.learn.word.ja) !== "海賊") await P.goto(`${ORIGIN}/#/words/one-piece/70`), await P.waitForSelector(".wl-kanji"), await P.click(".wl-kanji");
  else await P.click(".lc:not(.behind) .lc-kanji");
  await P.waitForSelector(".kx:not([hidden]) .kx-glyph");
  await sleep(300);
  ok(await P.$eval(".kx-panel", (e) => e.getBoundingClientRect().width) <= 390, "explorer fits a phone screen");
  await shot(P, "18-kanji-phone");
}

// ---------------------------------------------------------------- learn: words per session
const F = await launch();
{
  const P = F.page;
  const KANA = "あいうえおかきくけこさし";
  const words = [...KANA].map((c, i) => ({ ja: `${c}${c}`, reading: `${c}${c}`, meanings: [`w${i}`], pos: "noun", page: i, example: "", note: "" }));
  const list = { format: "manga-reader-vocab", version: 1, series: { id: "test", title: "Test" }, chapters: [{ number: 1, title: "T", words }] };
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mr-size-")), "s.json");
  fs.writeFileSync(f, JSON.stringify(list));
  await (await P.$("#study-import")).uploadFile(f);
  await P.waitForSelector(".sr");
  await P.click(".sr .sr-main");
  await P.click("#study-learn");
  await P.waitForSelector("#view-learn:not([hidden]) .lc:not(.behind)");
  ok(/1 \/ 12/.test(await P.$eval("#learn-count", (e) => e.textContent)) && await P.$eval("#learn-size", (e) => e.value) === "0", "Learn: all 12 words by default");
  await P.select("#learn-size", "10");
  await sleep(100);
  ok(/1 \/ 10/.test(await P.$eval("#learn-count", (e) => e.textContent)), "Words: 10 restarts with a 10-word session");
  const shown = new Set();
  for (let i = 0; i < 10; i++) {
    shown.add(await P.evaluate(() => window.mangaReader.learn.word.ja));
    await P.keyboard.press("ArrowRight");
    await sleep(300);
  }
  ok(shown.size === 10, "ten different words; arrow keys go to the cards, not the picker");
  ok(await P.$eval(".lc-msg", (e) => /You know them all/.test(e.textContent) && /2 more to learn/.test(e.textContent)) &&
    await P.$eval(".lc-msg .btn.primary", (e) => e.textContent) === "Next 2 →", "done: 2 more to learn, Next 2");
  await shot(P, "19-learn-session-done");
  await P.keyboard.press("Enter");
  await sleep(100);
  ok(/1 \/ 2/.test(await P.$eval("#learn-count", (e) => e.textContent)), "Enter starts the next session: 2 words");
  const next = await P.evaluate(() => window.mangaReader.learn.queue.map((w) => w.ja));
  ok(next.every((w) => !shown.has(w)), "the next session has the words not seen yet");
  await P.reload();
  await P.waitForSelector("#view-learn:not([hidden]) .lc:not(.behind)");
  ok(await P.$eval("#learn-size", (e) => e.value) === "10" && /1 \/ 2/.test(await P.$eval("#learn-count", (e) => e.textContent)), "the limit is remembered (2 words left to learn)");
  await shot(P, "20-learn-size");
}

// ---------------------------------------------------------------- making a list (mocked API)
const C = await launch();
const apiBodies = [];
const MOCK_WORDS = [
  { ja: "海賊", reading: "かいぞく", meanings: ["pirate", "pirates"], pos: "noun", page: 0, example: "海賊の船が来た", note: "" },
  { ja: "宝", reading: "たから", meanings: ["treasure"], pos: "noun", page: 1, example: "宝はどこだ", note: "" },
];
await C.page.setRequestInterception(true);
C.page.on("request", (req) => {
  if (!req.url().startsWith("https://api.anthropic.com/")) return req.continue();
  const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "POST, OPTIONS" };
  if (req.method() === "OPTIONS") return req.respond({ status: 204, headers: cors });
  const body = JSON.parse(req.postData());
  apiBodies.push(body);
  const json = JSON.stringify({ words: MOCK_WORDS });
  const parts = [json.slice(0, 40), json.slice(40, 120), json.slice(120)];
  const events = [
    { type: "message_start", message: { id: "msg_v", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 3000, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    ...parts.map((t) => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } })),
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 9000 } },
    { type: "message_stop" },
  ];
  req.respond({ status: 200, headers: { ...cors, "content-type": "text/event-stream" }, body: events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("") });
});
await C.page.evaluate(() => localStorage.setItem("manga-reader:settings", JSON.stringify({ apiKey: "sk-ant-test" })));
await C.page.goto(`${ORIGIN}/#/`);
await C.page.reload(); // settings are read once per page load
await C.page.waitForSelector("#view-library:not([hidden])");
await (await C.page.$("#import-input")).uploadFile(path.join(FIX, "lib/one-piece/One Piece 0001-0002.cbz"));
await C.page.waitForSelector(".series-card", { timeout: 30000 });
await C.page.goto(`${ORIGIN}/#/study`);
await C.page.waitForSelector(".study-head .btn");
ok(await C.page.$eval(".study-series", (e) => e.textContent.includes("No word lists yet")), "a library series without lists shows in Study");
await C.page.click(".study-head .btn");
await C.page.waitForSelector("#make-sheet:not([hidden]) .make-list li");
await C.page.type("#make-from", "1");
await C.page.click("#make-range");
ok(await C.page.$eval("#make-go", (e) => e.textContent) === "Make 1 list", "range picks chapter 1");
await shot(C.page, "10-make-sheet");
await C.page.click("#make-go");
await C.page.waitForFunction(() => [...document.querySelectorAll(".sr:not(.job)")].some((e) => /2 to learn/.test(e.textContent)), { timeout: 15000 })
  .catch(async (e) => { console.log("study:", await C.page.$eval("#study-series", (x) => x.textContent), C.page.errors); throw e; });
ok(true, "streamed word list saved: chapter 1, 2 words");
const vb = apiBodies[0];
ok(vb?.stream === true && vb.model === "claude-opus-5-5" && vb.output_config?.format?.type === "json_schema", "request: streamed, Opus, JSON schema output");
ok(/Page 0:/.test(vb?.messages?.[0]?.content ?? "") && vb.fallbacks === "default", "request carries the page text and refusal fallback");
ok(await C.page.evaluate(() => JSON.parse(localStorage.getItem("manga-reader:usage")).uses.vocab.calls === 1), "usage counted as word lists");

for (const [name, p] of [["A", page], ["B", B.page], ["C", C.page], ["D", D.page], ["E", E.page], ["F", F.page]]) ok(p.errors.length === 0, `no console errors on ${name}${p.errors.length ? `: ${p.errors.join(" | ")}` : ""}`);
await A.browser.close();
await B.browser.close();
await C.browser.close();
await D.browser.close();
await E.browser.close();
await F.browser.close();
server.close();
console.log(failures ? `\n${failures} FAILED` : "\nAll passed");
process.exit(failures ? 1 : 0);
