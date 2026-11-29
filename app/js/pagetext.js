// The OCR text of a page (mokuro, packed by pack.py) and finding the word under a tap.
//
// A page's OCR is { w, h, blocks: [{ box: [x1,y1,x2,y2], v, lines, lb }] } in image pixels;
// `lb` holds each line's box (older imports have none: the block box is split evenly).
// Characters are assumed evenly spaced along their line, which is close enough for
// speech-bubble lettering. Words come from the browser's Japanese word segmenter,
// with verb and adjective stems joined back to their endings.

/** A text block's lines as one string (manga lines run on without spaces). */
export const blockText = (block) => block.lines.map((l) => l.trim()).join("");

/** Worth tapping: has kana, kanji or letters (not just "…" or "!!"). */
export const isTextBlock = (block) => /[぀-ヿ㐀-鿿A-Za-zＡ-Ｚａ-ｚ]/.test(blockText(block));

/** The OCR text of the pages on screen, one bubble per line, for Claude's context. */
export function pageTranscript(ctx) {
  const pages = (ctx.ocr || []).map((o, i) => {
    const lines = (o?.blocks || []).filter(isTextBlock).map(blockText);
    return lines.length ? `Page ${ctx.pages[i] + 1}:\n${lines.map((l) => `- ${l}`).join("\n")}` : "";
  }).filter(Boolean);
  return pages.join("\n\n");
}

/** Each line's box; split the block box evenly when the OCR has no line boxes. */
function lineBoxes(block) {
  const n = block.lines.length;
  if (Array.isArray(block.lb) && block.lb.length === n) return block.lb;
  const [x1, y1, x2, y2] = block.box;
  return block.lines.map((_, i) => block.v
    ? [x2 - ((i + 1) * (x2 - x1)) / n, y1, x2 - (i * (x2 - x1)) / n, y2] // vertical: columns right to left
    : [x1, y1 + (i * (y2 - y1)) / n, x2, y1 + ((i + 1) * (y2 - y1)) / n]);
}

/** One box per character of blockText(block), in image pixels, with its line number. */
export function charBoxes(block) {
  const out = [];
  const boxes = lineBoxes(block);
  block.lines.forEach((raw, li) => {
    const chars = [...raw.trim()];
    const [x1, y1, x2, y2] = boxes[li];
    const vertical = block.v || (y2 - y1) > (x2 - x1) * 1.5;
    chars.forEach((ch, i) => {
      const n = chars.length;
      out.push({
        ch, line: li,
        box: vertical
          ? [x1, y1 + (i * (y2 - y1)) / n, x2, y1 + ((i + 1) * (y2 - y1)) / n]
          : [x1 + (i * (x2 - x1)) / n, y1, x1 + ((i + 1) * (x2 - x1)) / n, y2],
      });
    });
  });
  return out;
}

const KANJI = /[㐀-鿿々〆ヵヶ]/;
const HIRA = /^[぀-ゟー]+$/;
// Hiragana that usually stands alone after a kanji word, rather than ending it.
const PARTICLES = new Set(["は", "が", "を", "に", "の", "と", "で", "へ", "も", "や", "か", "ね", "よ", "な", "さ", "ぞ", "ぜ", "わ",
  "から", "まで", "より", "って", "だ", "です", "だろ", "だろう", "じゃ", "には", "では", "とは", "にも", "でも", "しか", "だけ", "ばかり"]);

const segmenter = typeof Intl !== "undefined" && Intl.Segmenter ? new Intl.Segmenter("ja", { granularity: "word" }) : null;

/** Words of a line: [{ text, start, end, word }], offsets in UTF-16 units of `text`. */
export function words(text) {
  let segs;
  if (segmenter) {
    segs = [...segmenter.segment(text)].map((s) => ({ text: s.segment, start: s.index, end: s.index + s.segment.length, word: !!s.isWordLike }));
  } else {
    // No segmenter: runs of the same script.
    segs = [];
    const kind = (c) => (KANJI.test(c) ? "k" : /[぀-ゟ]/.test(c) ? "h" : /[゠-ヿ]/.test(c) ? "t" : /[\p{L}\p{N}]/u.test(c) ? "l" : "p");
    let i = 0;
    for (const ch of text) {
      const k = kind(ch), last = segs.at(-1);
      if (last && last.k === k && k !== "p") { last.text += ch; last.end += ch.length; }
      else segs.push({ text: ch, start: i, end: i + ch.length, word: k !== "p", k });
      i += ch.length;
    }
  }
  // Join a kanji stem to the kana ending after it (飲|め -> 飲め, 停泊|し -> 停泊し), but
  // not to a particle (海賊|が stays apart).
  const out = [];
  for (const s of segs) {
    const prev = out.at(-1);
    if (prev && prev.word && s.word && KANJI.test(prev.text.at(-1)) && HIRA.test(s.text) && !PARTICLES.has(s.text) && !prev.joined) {
      prev.text += s.text; prev.end = s.end; prev.joined = true;
    } else out.push({ ...s });
  }
  return out.map(({ text, start, end, word }) => ({ text, start, end, word }));
}

/** Index into blockText(block) of the character nearest to (x, y) in image pixels. */
export function charAt(block, x, y) {
  const boxes = charBoxes(block);
  let best = -1, bestD = Infinity, offset = 0, bestOffset = 0;
  for (const c of boxes) {
    const [x1, y1, x2, y2] = c.box;
    const dx = Math.max(x1 - x, 0, x - x2), dy = Math.max(y1 - y, 0, y - y2);
    const d = dx * dx + dy * dy;
    if (d < bestD) { bestD = d; best = c; bestOffset = offset; }
    offset += c.ch.length;
  }
  return best === -1 ? -1 : bestOffset;
}

/** The word of a block at (x, y): { text, start, end } (punctuation snaps to the nearest word). */
export function wordAt(block, x, y) {
  const text = blockText(block);
  const at = charAt(block, x, y);
  if (at < 0) return null;
  const list = words(text).filter((w) => w.word);
  if (!list.length) return null;
  const dist = (w) => (at < w.start ? w.start - at : at >= w.end ? at - w.end + 1 : 0);
  return list.reduce((a, b) => (dist(b) < dist(a) ? b : a));
}

/**
 * Boxes (image pixels) covering characters start..end of blockText(block), one per line.
 */
export function rangeBoxes(block, start, end) {
  const lines = new Map();
  let offset = 0;
  for (const c of charBoxes(block)) {
    const s = offset;
    offset += c.ch.length;
    if (s < start || s >= end) continue;
    const b = lines.get(c.line);
    lines.set(c.line, b ? [Math.min(b[0], c.box[0]), Math.min(b[1], c.box[1]), Math.max(b[2], c.box[2]), Math.max(b[3], c.box[3])] : [...c.box]);
  }
  return [...lines.values()];
}

/**
 * Where `word` (Claude's reading of the tapped word) sits in the line: the occurrence that
 * overlaps the tapped range, or null. Lets the highlight grow from 海賊 to 海賊王.
 */
export function locate(text, word, start, end) {
  if (!word) return null;
  for (let i = text.indexOf(word); i !== -1; i = text.indexOf(word, i + 1)) {
    if (i < end && i + word.length > start) return { start: i, end: i + word.length };
  }
  return null;
}
