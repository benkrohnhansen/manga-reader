// Speech input with the browser's Web Speech API (Safari on iPad uses Apple's recogniser).
// Tap to start, tap to stop: listening never ends on its own. Safari ends a recognition
// session after a silence, so a new one is started until stop() is called, and the text
// from every session is kept.

const SR = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;

export const speechSupported = !!SR;

let active = null; // only one listener can use the microphone at a time

/** Escape: throw away what is being dictated, wherever it is. Returns true if something was listening. */
export function cancelListening() {
  if (!active) return false;
  active.cancel();
  return true;
}

const touch = matchMedia("(pointer: coarse)").matches;
const DICTATE = touch ? "Tap the text box and use the mic key on the keyboard instead." : "Check the browser's microphone permission.";

export class Listener {
  /**
   * @param {object} opts
   * @param {string} opts.lang                      e.g. "ja-JP" or "en-US"
   * @param {(text:string) => void} opts.onText     the text so far (final + interim); may come once
   *                                                more just after stopping, with the last words
   * @param {(text:string) => void} opts.onDone     the whole text once stopped
   * @param {(listening:boolean) => void} opts.onState
   * @param {(ready:boolean) => void} [opts.onReady] false from the tap until the recogniser runs
   * @param {() => void} [opts.onResume]           listening again after hold(): text starts afresh
   * @param {() => void} [opts.onCancel]           stopped with cancel(): the text is dropped
   * @param {(message:string) => void} opts.onError
   */
  constructor(opts) {
    Object.assign(this, opts);
    this.listening = false;
    this.blocked = !SR; // an iPad / iPhone refused: offer the keyboard's dictation until the app restarts
    this.rec = null;
    this.tail = null;   // a stopped recogniser whose last words may still come
  }

  toggle() {
    this.listening ? this.stop() : this.start();
  }

  start() {
    if (!SR) return this.onError?.(`This browser can't listen. ${DICTATE}`);
    if (this.listening) return;
    if (active && active !== this) active.stop();
    this.drop();
    active = this;
    this.listening = true;
    this.done = "";     // text from finished sessions
    this.current = "";  // text from the running session
    this.empty = 0;     // sessions in a row that failed at once
    this.onState?.(true);
    this.onReady?.(false);
    this.onText?.("");
    this.session();
  }

  /**
   * Stop listening and keep the text. The recogniser runs about a second behind the voice, so
   * its last words are still added when they arrive, unless `now` is set (sending, leaving).
   */
  stop({ now = false } = {}) {
    if (now) this.drop();
    const rec = this.rec;
    if (!this.end(!now)) return;
    this.onDone?.(this.text);
    if (now || !rec) return;
    this.tail = rec;
    setTimeout(() => { if (this.tail === rec) this.drop(); }, 1500);
  }

  /** Stop and drop the text (Escape). */
  cancel() {
    if (this.end()) this.onCancel?.();
  }

  /** Don't wait for last words any more. */
  drop() {
    const rec = this.tail;
    this.tail = null;
    try { rec?.abort(); } catch {}
  }

  /** The user is typing: ignore the voice until they pause, then go on after the new text. */
  hold() {
    const rec = this.rec;
    this.rec = null;
    this.done = this.current = "";
    try { rec?.abort(); } catch {}
    clearTimeout(this.holdTimer);
    this.onReady?.(false);
    this.holdTimer = setTimeout(() => {
      if (!this.listening) return;
      this.onResume?.();
      this.session();
    }, 1200);
  }

  end(graceful = false) {
    if (!this.listening) return false;
    this.listening = false;
    clearTimeout(this.holdTimer);
    clearTimeout(this.startTimer);
    if (active === this) active = null;
    this.onReady?.(true);
    this.onState?.(false);
    const rec = this.rec;
    this.rec = null;
    try { graceful ? rec?.stop() : rec?.abort(); } catch {}
    return true;
  }

  /** The browser won't listen here: stop, and remember it so the button can offer dictation. */
  refuse(message) {
    this.blocked = touch;
    this.stop({ now: true });
    this.onError?.(message);
  }

  get text() {
    return join(this.done, this.current).trim();
  }

  session() {
    const rec = new SR();
    rec.lang = this.lang;
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    this.current = "";
    let failed = false;
    clearTimeout(this.startTimer);
    this.startTimer = setTimeout(() => {
      if (rec === this.rec) this.onError?.(`The mic hasn't started. ${DICTATE}`);
    }, 8000);
    rec.onstart = () => {
      if (rec !== this.rec) return;
      clearTimeout(this.startTimer);
      this.onReady?.(true);
    };
    rec.onresult = (e) => {
      if (rec !== this.rec && rec !== this.tail) return;
      const text = transcript(e.results);
      if (!text) return; // Safari may end with an empty result: keep what was heard
      this.empty = 0;
      this.current = text;
      this.onReady?.(true);
      this.onText?.(this.text);
    };
    rec.onerror = (e) => {
      if (rec !== this.rec) return;
      if (e.error === "service-not-allowed" || e.error === "language-not-supported") {
        // Also what iOS answers in an app opened from the Home Screen (WebKit bug 225298).
        this.refuse(`iOS doesn't let this app listen. ${DICTATE}`);
      } else if (e.error === "not-allowed") {
        this.refuse(`The microphone is blocked for this app. ${DICTATE}`);
      } else if (e.error === "audio-capture") {
        this.stop({ now: true });
        this.onError?.("No microphone found.");
      } else if (e.error !== "no-speech") {
        failed = true; // "aborted", "network": try again, but not for ever
      }
    };
    rec.onend = () => {
      if (rec === this.tail) this.tail = null;
      if (rec !== this.rec || !this.listening) return;
      if (failed && ++this.empty >= 4) return this.refuse(`Speech recognition keeps stopping. ${DICTATE}`);
      this.done = join(this.done, this.current);
      this.current = "";
      setTimeout(() => { if (this.listening && this.rec === rec) this.session(); }, failed ? 500 : 150);
    };
    this.rec = rec;
    try {
      rec.start();
    } catch (err) {
      this.stop({ now: true });
      this.onError?.(`Couldn't start listening: ${err.message || err}`);
    }
  }
}

// In the background iOS takes the microphone away: don't come back with a mic that only looks on.
document.addEventListener("visibilitychange", () => { if (document.hidden) active?.stop({ now: true }); });

/** One text from a session's results. Safari sometimes repeats all earlier words in a later result. */
function transcript(results) {
  let text = "";
  for (const r of results) {
    const t = r[0].transcript.trim();
    const repeats = text.includes(" ") && t.toLowerCase().startsWith(text.toLowerCase());
    text = repeats ? t : join(text, t);
  }
  return text;
}

// Japanese needs no spaces between pieces; English does.
function join(a, b) {
  if (!a) return b || "";
  if (!b) return a;
  const cjk = /[　-ヿ㐀-鿿＀-￯]/;
  return cjk.test(a.at(-1)) && cjk.test(b[0]) ? a + b : `${a} ${b}`;
}
