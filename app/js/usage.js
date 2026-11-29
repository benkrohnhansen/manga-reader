// API usage, counted on this device: tokens and estimated cost per model, per use (word,
// line, tutor) and per day. Kept in localStorage; Settings → Usage shows it.
//
// Costs are estimates from list prices (US$ per million tokens). The Anthropic console
// (console.anthropic.com → Usage / Billing) has the exact figures.

const KEY = "manga-reader:usage";

// Input, output, cache read, cache write (5-minute). Cache writes are 1.25x input and,
// where Anthropic lists none, cache reads 0.1x input.
export const PRICES = {
  "claude-opus-5-5": { label: "Opus 5.5", input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-sonnet-5-5": { label: "Sonnet 5.5", input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  // Haiku 5.5 costs 5x more on prompts over 100K tokens; this app's prompts stay far below.
  "claude-haiku-5-5": { label: "Haiku 5.5", input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
};

const priceFor = (model) => PRICES[Object.keys(PRICES).find((id) => model?.startsWith(id))] ?? null;

const empty = () => ({ calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });

export function load() {
  try {
    const u = JSON.parse(localStorage.getItem(KEY) || "null");
    if (u && u.models) return u;
  } catch {}
  return { since: Date.now(), models: {}, uses: {}, days: {} };
}

/** Estimated cost in US$ of one response's usage, or null for an unknown model. */
export function cost(model, u) {
  const p = priceFor(model);
  if (!p) return null;
  return (u.input * p.input + u.output * p.output + u.cacheRead * p.cacheRead + u.cacheWrite * p.cacheWrite) / 1e6;
}

const dayKey = (t = new Date()) =>
  `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;

/**
 * Count one API response.
 * @param {string} model   the model that answered (response.model)
 * @param {object} usage   the API's usage object
 * @param {"word"|"line"|"tutor"} use
 */
export function record(model, usage, use) {
  if (!usage) return;
  const u = {
    input: usage.input_tokens || 0,
    output: usage.output_tokens || 0,
    cacheRead: usage.cache_read_input_tokens || 0,
    cacheWrite: usage.cache_creation_input_tokens || 0,
  };
  const c = cost(model, u) ?? 0;
  const data = load();
  const add = (bucket) => {
    bucket.calls++;
    for (const k of ["input", "output", "cacheRead", "cacheWrite"]) bucket[k] += u[k];
    bucket.cost += c;
    return bucket;
  };
  const id = Object.keys(PRICES).find((p) => model?.startsWith(p)) ?? model ?? "unknown";
  data.models[id] = add(data.models[id] ?? empty());
  data.uses[use] = add(data.uses[use] ?? empty());
  const day = dayKey();
  data.days[day] = add(data.days[day] ?? empty());
  // Keep about a year of days.
  const days = Object.keys(data.days).sort();
  for (const d of days.slice(0, Math.max(0, days.length - 400))) delete data.days[d];
  try { localStorage.setItem(KEY, JSON.stringify(data)); } catch {}
}

export function reset() {
  localStorage.removeItem(KEY);
}

/** Totals for today, the last 7 days, this month and all time. */
export function summary(data = load()) {
  const now = new Date();
  const today = dayKey(now);
  const week = dayKey(new Date(now.getTime() - 6 * 864e5));
  const month = today.slice(0, 8);
  const sum = (pred) => Object.entries(data.days).filter(([d]) => pred(d)).reduce((a, [, b]) => {
    a.calls += b.calls; a.cost += b.cost; a.tokens += b.input + b.output + b.cacheRead + b.cacheWrite; return a;
  }, { calls: 0, cost: 0, tokens: 0 });
  return {
    today: sum((d) => d === today),
    week: sum((d) => d >= week),
    month: sum((d) => d.startsWith(month)),
    all: Object.values(data.models).reduce((a, b) => {
      a.calls += b.calls; a.cost += b.cost; a.tokens += b.input + b.output + b.cacheRead + b.cacheWrite; return a;
    }, { calls: 0, cost: 0, tokens: 0 }),
  };
}

export const label = (id) => PRICES[id]?.label ?? id;
