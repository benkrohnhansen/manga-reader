// Small settings store in localStorage (stays on this device).

export const MODELS = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", note: "best, slowest" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", note: "faster, about half the cost of Opus" },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", note: "fastest and cheapest" },
];

const DEFAULTS = {
  apiKey: "",
  wordModel: "claude-haiku-5-5",  // single words (tapped, said or typed)
  model: "claude-opus-5-5",       // lines and bubbles
  tutorModel: "claude-opus-5-5",  // the tutor, including Explain
  vocabModel: "claude-opus-5-5",  // Study word lists
  kanjiModel: "claude-opus-5-5",  // kanji explorer
  cardSize: 0.8,                  // scale of word / line cards
  direction: "rtl",
  layout: "auto",   // "auto" | "single" | "double"
  offset: true,     // two-page mode: first page of a chapter alone
  tapText: true,    // tapping a speech bubble (OCR) translates it
  sendPage: false,  // send page images with translations (the tutor always gets them)
  tutorSide: "left",
  learnSize: 0,     // Learn: words per session (0 = the whole list)
};

const KEY = "manga-reader:settings";

let cache = null;

function load() {
  if (cache) return cache;
  try {
    cache = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || "{}") };
  } catch {
    cache = { ...DEFAULTS };
  }
  for (const k of ["wordModel", "model", "tutorModel", "vocabModel", "kanjiModel"]) {
    if (!MODELS.some((m) => m.id === cache[k])) cache[k] = DEFAULTS[k];
  }
  return cache;
}

export function get(name) {
  return load()[name];
}

export function set(values) {
  cache = { ...load(), ...values };
  localStorage.setItem(KEY, JSON.stringify(cache));
}
