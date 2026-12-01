// Study game: Japanese words fall as pixel asteroids; type an English meaning to
// shatter one before it reaches the ground. Speed and the number of rocks grow by level.
//
// - Any rock whose meaning you type breaks; a wrong answer counts against the lowest rock
//   (the one in the brackets). "I was right" undoes that if the game was too strict.
// - A word right on its first try in this game becomes known (it won't come back).
//   A word you missed, or that hit the ground, comes back later in the same game.
// - A rock that lands costs a life and shows the word's meanings; type one to go on.
//
// Drawing: one canvas. Rocks are generated per word on a coarse pixel grid and scaled up
// unsmoothed (retro), with the app's white hairline glow; the words are crisp mincho with
// furigana over the kanji.

import * as db from "./db.js";
import * as vocab from "./vocab.js";
import { el } from "./ui.js";
import { rubyEl } from "./study.js";

const $ = (id) => document.getElementById(id);
const MINCHO = `"Hiragino Mincho ProN", "Hiragino Mincho Pro", "Yu Mincho", "Shippori Mincho", "Noto Serif JP", "Noto Serif CJK JP", serif`;
const SERIF = `ui-serif, "New York", "Iowan Old Style", Georgia, serif`;
const MONO = `ui-monospace, "SF Mono", Menlo, Consolas, monospace`;
const LIVES = 3;
const rand = (a, b) => a + Math.random() * (b - a);
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

// ---------------------------------------------------------------- pixel rocks

/** A lumpy cratered rock on a grid of `cell`-px squares, drawn to a small canvas. */
function makeRock(rx, ry, cell) {
  const cols = Math.max(8, Math.round((2 * rx) / cell)), rows = Math.max(8, Math.round((2 * ry) / cell));
  const phase = [rand(0, 6.3), rand(0, 6.3), rand(0, 6.3)];
  const lump = (a) => 0.86 + 0.07 * Math.sin(3 * a + phase[0]) + 0.05 * Math.sin(5 * a + phase[1]) + 0.03 * Math.sin(9 * a + phase[2]);
  const craters = Array.from({ length: 2 + Math.floor(Math.random() * 3) }, () => ({ x: rand(-0.5, 0.5), y: rand(-0.45, 0.45), r: rand(0.12, 0.24) }));
  const inside = (c, r) => {
    const dx = ((c + 0.5) / cols) * 2 - 1, dy = ((r + 0.5) / rows) * 2 - 1;
    return Math.hypot(dx, dy) < lump(Math.atan2(dy, dx));
  };
  const cv = document.createElement("canvas");
  cv.width = cols; cv.height = rows;
  const g = cv.getContext("2d");
  const cells = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    if (!inside(c, r)) continue;
    const dx = ((c + 0.5) / cols) * 2 - 1, dy = ((r + 0.5) / rows) * 2 - 1;
    const edge = !inside(c - 1, r) || !inside(c + 1, r) || !inside(c, r - 1) || !inside(c, r + 1);
    let color;
    if (edge) color = "rgba(255,255,255,0.92)";
    else {
      const crater = craters.find((k) => Math.hypot(dx - k.x, dy - k.y) < k.r);
      const rim = craters.find((k) => { const d = Math.hypot(dx - k.x, dy - k.y); return d >= k.r && d < k.r + 0.07 && dx - k.x < 0 && dy - k.y < 0; });
      const lit = -dx - dy > 0.55; // light from the top left
      const grain = (c * 7 + r * 13) % 11 === 0;
      color = crater ? "#09090b" : rim ? "#4a4a52" : lit ? (grain ? "#45454c" : "#34343a") : grain ? "#2a2a2f" : "#1e1e22";
    }
    g.fillStyle = color;
    g.fillRect(c, r, 1, 1);
    cells.push({ c, r, color });
  }
  return { canvas: cv, cols, rows, cells };
}

// ---------------------------------------------------------------- the game

export class Gravity {
  constructor({ toast }) {
    this.toast = toast;
    this.view = $("view-play");
    this.canvas = $("play-canvas");
    this.ctx = this.canvas.getContext("2d");
    this.overlay = $("play-overlay");
    this.input = $("play-answer");
    this.rightBtn = $("play-right");
    this.state = "idle";
    this.stars = [];
    this.raf = 0;

    $("play-form").addEventListener("submit", (e) => { e.preventDefault(); this.submit(); });
    this.rightBtn.addEventListener("click", () => this.iWasRight());
    $("play-pause").addEventListener("click", () => (this.state === "paused" ? this.resume() : this.pause()));
    this.canvas.addEventListener("pointerdown", () => this.input.focus());
    document.addEventListener("keydown", (e) => {
      if (this.view.hidden) return;
      if (e.key === "Escape") { e.preventDefault(); this.state === "paused" ? this.resume() : this.pause(); }
    });
    document.addEventListener("visibilitychange", () => { if (document.hidden) this.pause(); });
    window.addEventListener("blur", () => this.pause());
    new ResizeObserver(() => this.resize()).observe(this.canvas.parentElement);
  }

  // ---------------------------------------------------------------- setup

  async open(seriesId, chapters) {
    this.seriesId = seriesId;
    this.chapters = chapters;
    const lists = (await Promise.all(chapters.map((c) => db.getVocab(seriesId, c)))).filter(Boolean);
    if (!lists.length) { location.hash = "#/study"; return; }
    const known = await vocab.knownMap();
    const seen = new Set();
    this.all = [];
    for (const l of lists) for (const w of l.words) {
      if (seen.has(vocab.wordKey(w))) continue;
      seen.add(vocab.wordKey(w));
      this.all.push(w);
    }
    this.unknown = this.all.filter((w) => !vocab.isKnown(known, w));
    this.label = `${lists[0].seriesTitle || seriesId} · ${lists.length === 1 ? `chapter ${lists[0].chapter}` : `${lists.length} chapters`}`;
    this.resize();
    this.reset([]);
    this.showStart();
    this.loop();
  }

  close() {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.state = "idle";
    this.rocks = [];
  }

  resize() {
    const box = this.canvas.parentElement.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.W = box.width; this.H = box.height; this.dpr = dpr;
    this.canvas.width = Math.round(box.width * dpr);
    this.canvas.height = Math.round(box.height * dpr);
    this.canvas.style.width = `${box.width}px`;
    this.canvas.style.height = `${box.height}px`;
    if (this.stars.length === 0 || Math.abs((this.starsFor ?? 0) - box.width * box.height) > 1e4) {
      this.starsFor = box.width * box.height;
      this.stars = Array.from({ length: Math.round((box.width * box.height) / 9000) }, () => ({
        x: Math.random() * box.width, y: Math.random() * box.height, s: Math.random() < 0.15 ? 2 : 1,
        v: rand(3, 12), t: rand(0, 6.3),
      }));
    }
  }

  reset(words) {
    this.queue = shuffle(words.slice());
    this.total = words.length;
    this.stats = new Map(); // key -> { word, missed, wrongs }
    this.rocks = [];
    this.bits = [];   // particles
    this.texts = [];  // floating texts
    this.score = 0;
    this.level = 1;
    this.hits = 0;
    this.lives = LIVES;
    this.spawnIn = 0.4;
    this.cleared = 0;
    this.learned = [];
    this.groundFlash = 0;
    this.lastWrong = null;
    this.updateHud();
  }

  // ---------------------------------------------------------------- overlays

  card(...children) {
    this.overlay.replaceChildren(el("div", { class: "play-card" }, children));
    this.overlay.hidden = false;
  }

  hideCard() { this.overlay.hidden = true; }

  showStart() {
    this.state = "ready";
    this.startAction = null;
    const n = this.unknown.length;
    const start = (words) => { this.reset(words); this.hideCard(); this.state = "running"; this.input.value = ""; this.input.focus(); };
    if (!n) {
      this.card(
        el("p", { class: "pc-kicker" }, this.label),
        el("h2", {}, "Every word here is known"),
        el("p", { class: "muted" }, `${this.all.length} words. Play them again anyway? Nothing gets un-marked.`),
        el("div", { class: "row" },
          el("button", { class: "btn primary", type: "button", onclick: () => { this.practice = true; start(this.all); } }, "Practise all"),
          el("a", { class: "btn", href: "#/study" }, "Back")));
      return;
    }
    this.practice = false;
    this.card(
      el("p", { class: "pc-kicker" }, this.label),
      el("h2", {}, "Gravity"),
      el("p", {}, `${n} word${n === 1 ? "" : "s"} to learn${this.all.length > n ? ` (${this.all.length - n} known, left out)` : ""}.`),
      el("p", { class: "muted small" }, "Type the English meaning of a falling word and press Return. Any rock you name breaks; a wrong answer counts against the lowest one. Right on the first try = known for good."),
      el("div", { class: "row" },
        el("button", { class: "btn primary", type: "button", onclick: () => start(this.unknown) }, "Start"),
        el("a", { class: "btn", href: `#/words/${encodeURIComponent(this.seriesId)}/${this.chapters.join(",")}` }, "Word list")));
    this.startAction = () => start(this.unknown);
    setTimeout(() => this.overlay.querySelector(".btn.primary")?.focus(), 0);
  }

  pause() {
    if (this.state !== "running") return;
    this.state = "paused";
    this.card(
      el("h2", {}, "Paused"),
      el("div", { class: "row" },
        el("button", { class: "btn primary", type: "button", onclick: () => this.resume() }, "Resume"),
        el("a", { class: "btn", href: "#/study" }, "Quit")));
  }

  resume() {
    if (this.state !== "paused") return;
    this.hideCard();
    this.state = "running";
    this.input.focus();
  }

  /** A rock landed: show the word and wait for one of its meanings (or Continue). */
  reveal(rock) {
    this.state = "reveal";
    this.revealWord = rock.word;
    const w = rock.word;
    this.card(
      el("p", { class: "pc-kicker" }, this.lives > 0 ? `${this.lives} ${this.lives === 1 ? "life" : "lives"} left` : "Last one"),
      el("div", { class: "pc-word" }, rubyEl(w)),
      el("p", { class: "pc-mean" }, w.meanings.join(" · ")),
      w.example ? el("p", { class: "pc-ex", lang: "ja" }, w.example) : null,
      w.note ? el("p", { class: "muted small" }, w.note) : null,
      el("p", { class: "muted small" }, "Type a meaning to go on."),
      el("div", { class: "row" }, el("button", { class: "btn", type: "button", onclick: () => this.endReveal() }, "Continue")));
    this.input.value = "";
    this.input.placeholder = "Type it to continue";
    this.input.focus();
  }

  endReveal() {
    this.input.placeholder = "Type the meaning";
    this.revealWord = null;
    this.hideCard();
    if (this.lives <= 0) return this.gameOver(false);
    this.state = "running";
    this.input.focus();
  }

  gameOver(won) {
    this.state = "over";
    this.rightBtn.hidden = true;
    const missed = [...this.stats.values()].filter((s) => s.missed).map((s) => s.word);
    const list = (words) => el("ul", { class: "pc-words" }, words.slice(0, 40).map((w) => el("li", {}, rubyEl(w), el("span", { class: "muted" }, w.meanings.slice(0, 2).join(", ")))));
    this.card(
      el("p", { class: "pc-kicker" }, `${this.score} points · level ${this.level}`),
      el("h2", {}, won ? "All words cleared" : "Out of lives"),
      el("p", {}, this.practice ? `${this.cleared} of ${this.total} words.` : `${this.learned.length} new known word${this.learned.length === 1 ? "" : "s"} · ${this.cleared} of ${this.total} cleared.`),
      this.learned.length ? [el("p", { class: "label" }, "Now known"), list(this.learned)] : null,
      missed.length ? [el("p", { class: "label" }, "To practise"), list(missed)] : null,
      el("div", { class: "row" },
        el("button", { class: "btn primary", type: "button", onclick: () => this.open(this.seriesId, this.chapters) }, "Play again"),
        el("a", { class: "btn", href: `#/words/${encodeURIComponent(this.seriesId)}/${this.chapters.join(",")}` }, "Word list"),
        el("a", { class: "btn", href: "#/study" }, "Back")));
  }

  updateHud() {
    $("play-score").textContent = String(this.score);
    $("play-level").textContent = `LV ${this.level}`;
    const left = this.queue.length + this.rocks.length;
    $("play-left").textContent = this.total ? `${left} LEFT` : "";
    $("play-lives").replaceChildren(...Array.from({ length: LIVES }, (_, i) => el("i", { class: i < this.lives ? "on" : "" })));
  }

  // ---------------------------------------------------------------- answers

  submit() {
    const text = this.input.value.trim();
    if (this.state === "ready" && this.startAction) { this.startAction(); return; }
    if (!text) return;
    if (this.state === "reveal") {
      if (vocab.matches(text, this.revealWord.meanings)) { this.input.value = ""; this.endReveal(); } else this.shake();
      return;
    }
    if (this.state !== "running") return;
    this.input.value = "";
    const byLowest = [...this.rocks].filter((r) => !r.dead).sort((a, b) => b.y - a.y);
    const hit = byLowest.find((r) => vocab.matches(text, r.word.meanings));
    if (hit) { this.rightBtn.hidden = true; this.lastWrong = null; return this.destroy(hit, text); }
    const target = byLowest[0];
    if (!target) return;
    target.flash = 0.5;
    const s = this.stat(target.word);
    s.missed = true;
    s.wrongs++;
    vocab.recordResults([{ word: target.word, firstTry: false, right: 0, wrong: 1 }]).catch(console.error);
    this.shake();
    this.lastWrong = { rock: target, text, firstMiss: s.wrongs === 1 && !s.landed };
    this.rightBtn.hidden = false;
    clearTimeout(this.rightTimer);
    this.rightTimer = setTimeout(() => { this.rightBtn.hidden = true; }, 5000);
  }

  /** The last wrong answer was right after all: break that rock (as a first try if it was one). */
  iWasRight() {
    this.rightBtn.hidden = true;
    const lw = this.lastWrong;
    this.lastWrong = null;
    if (!lw || lw.rock.dead || this.state !== "running") return;
    const s = this.stat(lw.rock.word);
    if (lw.firstMiss) s.missed = false;
    this.destroy(lw.rock, lw.text);
    this.input.focus();
  }

  stat(word) {
    const k = vocab.wordKey(word);
    if (!this.stats.has(k)) this.stats.set(k, { word, missed: false, wrongs: 0, landed: false });
    return this.stats.get(k);
  }

  shake() {
    const f = $("play-form");
    f.classList.remove("shake");
    void f.offsetWidth;
    f.classList.add("shake");
    clearTimeout(this.shakeTimer);
    this.shakeTimer = setTimeout(() => f.classList.remove("shake"), 700);
  }

  destroy(rock, typed) {
    rock.dead = true;
    this.rocks = this.rocks.filter((r) => r !== rock);
    const s = this.stat(rock.word);
    const firstTry = !s.missed;
    if (firstTry && !this.practice) this.learned.push(rock.word);
    vocab.recordResults([{ word: rock.word, firstTry: firstTry && !this.practice, right: 1, wrong: 0 }]).catch(console.error);
    this.cleared++;
    this.hits++;
    const pts = 10 * this.level + Math.round(10 * (1 - rock.y / this.H));
    this.score += pts;
    if (this.hits % 6 === 0) {
      this.level++;
      this.texts.push({ x: this.W / 2, y: this.H * 0.42, text: `LEVEL ${this.level}`, font: `600 15px ${MONO}`, life: 1.6, max: 1.6, vy: -8 });
    }
    // Shatter into its own pixels.
    const scale = (2 * rock.rx) / rock.sprite.cols;
    for (const p of rock.sprite.cells) {
      if (Math.random() > 0.55) continue;
      const x = rock.x - rock.rx + (p.c + 0.5) * scale, y = rock.y - rock.ry + (p.r + 0.5) * ((2 * rock.ry) / rock.sprite.rows);
      const a = Math.atan2(y - rock.y, x - rock.x) + rand(-0.4, 0.4), v = rand(60, 260);
      this.bits.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 40, size: scale, color: p.color, life: rand(0.5, 1.1), max: 1.1 });
    }
    const meaning = rock.word.meanings.find((m) => vocab.matches(typed, [m])) ?? rock.word.meanings[0];
    this.texts.push({ x: rock.x, y: rock.y + 4, text: meaning, font: `italic 400 ${Math.round(this.fs * 0.8)}px ${SERIF}`, life: 1.4, max: 1.4, vy: -18 });
    this.texts.push({ x: rock.x, y: rock.y + this.fs * 0.9 + 4, text: firstTry && !this.practice ? `+${pts} · KNOWN` : `+${pts}`, font: `500 11px ${MONO}`, life: 1.2, max: 1.2, vy: -18 });
    this.updateHud();
    if (!this.queue.length && !this.rocks.length) setTimeout(() => this.state === "running" && this.gameOver(true), 900);
  }

  land(rock) {
    rock.dead = true;
    this.rocks = this.rocks.filter((r) => r !== rock);
    const s = this.stat(rock.word);
    s.missed = true;
    s.landed = true;
    vocab.recordResults([{ word: rock.word, firstTry: false, right: 0, wrong: 1 }]).catch(console.error);
    this.lives--;
    this.groundFlash = 1;
    // It comes back a little later.
    this.queue.splice(Math.min(this.queue.length, 3 + Math.floor(Math.random() * 4)), 0, rock.word);
    for (let i = 0; i < 26; i++) {
      this.bits.push({ x: rock.x + rand(-rock.rx, rock.rx), y: this.H - 3, vx: rand(-120, 120), vy: rand(-220, -60), size: 3, color: "rgba(255,255,255,0.9)", life: rand(0.4, 0.9), max: 0.9 });
    }
    this.rightBtn.hidden = true;
    this.updateHud();
    this.reveal(rock);
  }

  // ---------------------------------------------------------------- simulation

  get fs() { return this.W < 520 ? 23 : 32; }

  spawn() {
    const word = this.queue.shift();
    if (!word) return;
    const ctx = this.ctx;
    const len = [...word.ja].length;
    const fs = Math.round(this.fs * Math.min(1, 5 / Math.max(5, len)) + (len > 5 ? 2 : 0));
    ctx.font = `500 ${fs}px ${MINCHO}`;
    const tw = ctx.measureText(word.ja).width;
    const cell = this.W < 520 ? 4 : 6;
    const rx = Math.min(this.W / 2 - 6, Math.max(fs * 1.9, tw / 2 + fs * 1.0));
    const ry = Math.max(fs * 1.7, Math.min(rx, fs * 2.2));
    // Away from rocks still near the top.
    let best = null;
    for (let i = 0; i < 10; i++) {
      const x = rand(rx + 6, Math.max(rx + 7, this.W - rx - 6));
      const d = Math.min(Infinity, ...this.rocks.filter((r) => r.y < this.H * 0.45).map((r) => Math.abs(r.x - x) - r.rx - rx));
      if (!best || d > best.d) best = { x, d };
    }
    this.rocks.push({
      word, x: best.x, y: -ry, rx, ry, fs, segs: vocab.furigana(word.ja, word.reading), sprite: makeRock(rx, ry, cell),
      wobble: rand(0, 6.3), flash: 0, trail: 0,
    });
  }

  step(dt) {
    for (const s of this.stars) { s.y += s.v * dt; s.t += dt; if (s.y > this.H) { s.y = 0; s.x = Math.random() * this.W; } }
    for (const b of this.bits) { b.x += b.vx * dt; b.y += b.vy * dt; b.vy += 260 * dt; b.life -= dt; }
    this.bits = this.bits.filter((b) => b.life > 0);
    for (const t of this.texts) { t.y += t.vy * dt; t.life -= dt; }
    this.texts = this.texts.filter((t) => t.life > 0);
    this.groundFlash = Math.max(0, this.groundFlash - dt * 1.5);
    if (this.state !== "running") return;

    const fall = Math.max(5.5, 16 * 0.9 ** (this.level - 1)); // seconds from top to ground
    const speed = this.H / fall;
    const maxRocks = Math.min(5, 2 + Math.floor((this.level - 1) / 2));
    this.spawnIn -= dt;
    if (this.queue.length && this.rocks.length < maxRocks && this.spawnIn <= 0) {
      this.spawn();
      this.spawnIn = Math.max(1.1, 3.4 - 0.25 * (this.level - 1));
      this.updateHud();
    }
    if (!this.rocks.length && this.queue.length) this.spawnIn = Math.min(this.spawnIn, 0.3);

    for (const r of this.rocks) {
      r.y += speed * dt;
      r.wobble += dt;
      r.flash = Math.max(0, r.flash - dt);
      r.trail -= dt;
      if (r.trail <= 0) {
        r.trail = 0.05;
        this.bits.push({ x: r.x + rand(-r.rx * 0.5, r.rx * 0.5), y: r.y - r.ry * 0.8, vx: 0, vy: -speed * 0.35, size: Math.random() < 0.3 ? 3 : 2, color: "rgba(255,255,255,0.5)", life: 0.5, max: 0.5, nograv: true });
      }
    }
    for (const b of this.bits) if (b.nograv) b.vy -= 260 * dt;
    const landed = this.rocks.find((r) => r.y + r.ry * 0.7 >= this.H - 2);
    if (landed) this.land(landed);
  }

  // ---------------------------------------------------------------- drawing

  draw() {
    const { ctx, W, H, dpr } = this;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    for (const s of this.stars) {
      ctx.fillStyle = `rgba(255,255,255,${0.18 + 0.22 * (0.5 + 0.5 * Math.sin(s.t * 1.7))})`;
      ctx.fillRect(Math.round(s.x), Math.round(s.y), s.s, s.s);
    }

    // Ground: a glowing hairline, brighter when something lands.
    const gl = ctx.createLinearGradient(0, H - 60, 0, H);
    gl.addColorStop(0, "rgba(255,255,255,0)");
    gl.addColorStop(1, `rgba(255,255,255,${0.05 + 0.25 * this.groundFlash})`);
    ctx.fillStyle = gl;
    ctx.fillRect(0, H - 60, W, 60);
    ctx.fillStyle = `rgba(255,255,255,${0.55 + 0.45 * this.groundFlash})`;
    ctx.fillRect(0, H - 1, W, 1);

    for (const b of this.bits) {
      ctx.globalAlpha = Math.max(0, b.life / b.max);
      ctx.fillStyle = b.color;
      ctx.fillRect(Math.round(b.x), Math.round(b.y), b.size, b.size);
    }
    ctx.globalAlpha = 1;

    const lowest = this.rocks.reduce((a, r) => (!a || r.y > a.y ? r : a), null);
    for (const r of this.rocks) this.drawRock(r, r === lowest);

    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (const t of this.texts) {
      ctx.globalAlpha = Math.min(1, (t.life / t.max) * 1.6);
      ctx.font = t.font;
      ctx.fillStyle = "#fff";
      ctx.shadowColor = "rgba(255,255,255,0.5)";
      ctx.shadowBlur = 8;
      ctx.fillText(t.text, t.x, t.y);
    }
    ctx.shadowBlur = 0;
    ctx.globalAlpha = 1;
  }

  drawRock(r, target) {
    const { ctx, H } = this;
    const x = Math.round(r.x), y = Math.round(r.y + Math.sin(r.wobble * 2) * 1.5);
    const danger = Math.max(0, (r.y / H - 0.62) / 0.3);
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.shadowColor = r.flash > 0 ? "rgba(255,140,120,0.9)" : danger > 0 ? `rgba(255,${Math.round(255 - 60 * danger)},${Math.round(255 - 150 * danger)},0.6)` : "rgba(255,255,255,0.35)";
    ctx.shadowBlur = r.flash > 0 ? 22 : 12 + 10 * danger;
    ctx.drawImage(r.sprite.canvas, x - r.rx, y - r.ry, r.rx * 2, r.ry * 2);
    ctx.restore();
    if (r.flash > 0) {
      ctx.fillStyle = `rgba(255,120,100,${r.flash * 0.5})`;
      ctx.fillRect(x - r.rx, y - r.ry, r.rx * 2, r.ry * 2);
    }

    if (target) {
      // Pixel corner brackets on the rock a wrong answer counts against.
      const pad = 8, L = 10, t = 2;
      const x0 = x - r.rx - pad, x1 = x + r.rx + pad, y0 = y - r.ry - pad, y1 = y + r.ry + pad;
      ctx.fillStyle = `rgba(255,255,255,${0.55 + 0.35 * Math.sin(performance.now() / 260)})`;
      for (const [cx, cy, sx, sy] of [[x0, y0, 1, 1], [x1, y0, -1, 1], [x0, y1, 1, -1], [x1, y1, -1, -1]]) {
        ctx.fillRect(sx > 0 ? cx : cx - L, sy > 0 ? cy : cy - t, L, t);
        ctx.fillRect(sx > 0 ? cx : cx - t, sy > 0 ? cy : cy - L, t, L);
      }
    }

    // The word, with furigana over its kanji.
    const fs = r.fs, rs = Math.max(10, Math.round(fs * 0.42));
    ctx.font = `500 ${fs}px ${MINCHO}`;
    const widths = r.segs.map((s) => ctx.measureText(s.text).width);
    let cx = x - widths.reduce((a, b) => a + b, 0) / 2;
    const ty = y + (r.segs.some((s) => s.rt) ? rs * 0.45 : 0);
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.shadowColor = "rgba(0,0,0,0.9)";
    ctx.shadowBlur = 6;
    r.segs.forEach((s, i) => {
      ctx.font = `500 ${fs}px ${MINCHO}`;
      ctx.fillStyle = "#fff";
      ctx.fillText(s.text, cx, ty);
      if (s.rt) {
        ctx.font = `400 ${rs}px ${MINCHO}`;
        ctx.fillStyle = "rgba(255,255,255,0.8)";
        ctx.textAlign = "center";
        ctx.fillText(s.rt, cx + widths[i] / 2, ty - fs * 0.5 - rs * 0.65);
        ctx.textAlign = "left";
      }
      cx += widths[i];
    });
    ctx.shadowBlur = 0;
  }

  loop() {
    cancelAnimationFrame(this.raf);
    let last = performance.now();
    const frame = (now) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      this.step(dt);
      this.draw();
      this.raf = requestAnimationFrame(frame);
    };
    this.raf = requestAnimationFrame(frame);
  }
}
