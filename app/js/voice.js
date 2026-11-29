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

export class Listener {
  /**
   * @param {object} opts
   * @param {string} opts.lang                      e.g. "ja-JP" or "en-US"
   * @param {(text:string) => void} opts.onText     the text so far (final + interim), while listening
   * @param {(text:string) => void} opts.onDone     the whole text once stopped
   * @param {(listening:boolean) => void} opts.onState
   * @param {() => void} [opts.onCancel]           stopped with cancel(): the text is dropped
   * @param {(message:string) => void} opts.onError
   */
  constructor({ lang, onText, onDone, onState, onError, onCancel }) {
    Object.assign(this, { lang, onText, onDone, onState, onError, onCancel });
    this.listening = false;
    this.rec = null;
  }

  toggle() {
    this.listening ? this.stop() : this.start();
  }

  start() {
    if (!SR) return this.onError?.("Speech recognition isn't available in this browser.");
    if (this.listening) return;
    if (active && active !== this) active.stop();
    active = this;
    this.listening = true;
    this.done = "";     // text from finished sessions
    this.current = "";  // text from the running session
    this.onState?.(true);
    this.onText?.("");
    this.session();
  }

  stop() {
    if (!this.end()) return;
    // Don't wait for the recogniser's last result: report what is on screen now.
    this.onDone?.(this.text);
  }

  /** Stop and drop the text (Escape). */
  cancel() {
    if (this.end()) this.onCancel?.();
  }

  end() {
    if (!this.listening) return false;
    this.listening = false;
    if (active === this) active = null;
    this.onState?.(false);
    const rec = this.rec;
    this.rec = null;
    try { rec?.abort(); } catch {}
    return true;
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
    rec.onresult = (e) => {
      if (rec !== this.rec) return;
      let text = "";
      for (let i = 0; i < e.results.length; i++) text = join(text, e.results[i][0].transcript);
      this.current = text;
      this.onText?.(this.text);
    };
    rec.onerror = (e) => {
      if (rec !== this.rec) return;
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        this.onError?.("Microphone or speech recognition access is off. Allow it in Settings → Safari (or Siri & Dictation).");
        this.stop();
      } else if (e.error === "audio-capture") {
        this.onError?.("No microphone found.");
        this.stop();
      }
      // "no-speech", "aborted", "network": the session ends and onend starts the next one.
    };
    rec.onend = () => {
      if (rec !== this.rec || !this.listening) return;
      this.done = join(this.done, this.current);
      this.current = "";
      setTimeout(() => { if (this.listening && this.rec === rec) this.session(); }, 150);
    };
    this.rec = rec;
    try {
      rec.start();
    } catch (err) {
      this.onError?.(`Couldn't start listening: ${err.message || err}`);
      this.stop();
    }
  }
}

// Japanese needs no spaces between pieces; English does.
function join(a, b) {
  if (!a) return b || "";
  if (!b) return a;
  const cjk = /[　-ヿ㐀-鿿＀-￯]/;
  return cjk.test(a.at(-1)) && cjk.test(b[0]) ? a + b : `${a} ${b}`;
}
