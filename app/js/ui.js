// Small DOM helpers shared by the translator and the tutor.

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "lang") node.lang = v;
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) if (c != null && c !== "" && c !== false) node.append(c);
  return node;
}

const CJK_RUN = /([　-ヿ㐀-鿿＀-￯々〆ヵヶ]+)/;

/** Text with its Japanese runs wrapped in <span lang="ja">, so they get the mincho face. */
export function ja(text) {
  const frag = document.createDocumentFragment();
  for (const part of String(text ?? "").split(CJK_RUN)) {
    if (!part) continue;
    if (CJK_RUN.test(part)) frag.append(el("span", { lang: "ja" }, part));
    else frag.append(part);
  }
  return frag;
}

/** Inline **bold** and *italic*, with Japanese runs marked. */
function inline(text) {
  const frag = document.createDocumentFragment();
  for (const part of text.split(/(\*\*[^*]+\*\*|\*[^*\s][^*]*\*)/)) {
    if (!part) continue;
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) frag.append(el("strong", {}, ja(part.slice(2, -2))));
    else if (part.startsWith("*") && part.endsWith("*") && part.length > 2) frag.append(el("em", {}, ja(part.slice(1, -1))));
    else frag.append(ja(part));
  }
  return frag;
}

/** Render the tutor's plain-text answer: paragraphs, "- " lists, bold/italic. Never uses innerHTML. */
export function rich(text) {
  const out = [];
  for (const block of String(text).trim().split(/\n{2,}/)) {
    const lines = block.split("\n");
    if (lines.every((l) => /^\s*([-*•]|\d+\.)\s+/.test(l))) {
      const ordered = /^\s*\d+\./.test(lines[0]);
      out.push(el(ordered ? "ol" : "ul", {}, lines.map((l) => el("li", {}, inline(l.replace(/^\s*([-*•]|\d+\.)\s+/, ""))))));
    } else {
      const p = el("p");
      lines.forEach((l, i) => { if (i) p.append(el("br")); p.append(inline(l.replace(/^#+\s*/, ""))); });
      out.push(p);
    }
  }
  return out;
}
