// Translation with Claude, called directly from the browser with the user's own API key.

import * as usage from "./usage.js";
import { Anthropic, betaJSONSchemaOutputFormat } from "../vendor/anthropic.mjs";
import * as settings from "./settings.js";

const SYSTEM = `You help an English-speaking learner of Japanese read manga in the original Japanese.

The input comes from the learner: spoken into a Japanese speech recogniser, typed (keyboard or the handwriting keyboard), or tapped on the page: a whole speech bubble, or one word in one, read by OCR. It can contain mistakes: a homophone from speech recognition, a wrong but similar-looking kanji, a missing small kana (っ, ゃ, ゅ, ょ), hiragana where the page has katakana, or an OCR slip (a doubled word, a wrong kanji in big title lettering). The OCR text of the pages on screen is given when available; spoken or typed input usually matches one of its lines. If the input looks wrong, work out what the page most likely says, translate that, and explain the fix in "correction". Otherwise leave "correction" empty.

First decide what the input is, and set "kind":
- "word": a single word (maybe with a particle). Put that word first in "words".
- "line": a phrase or a whole line from the page.
- "english": the learner is speaking or typing English, asking a question rather than reading Japanese aloud. A Japanese recogniser often turns English into katakana or odd kana (ワット ダズ モウ ミーン is "what does mou mean"). Write the English question in "question", with any Japanese words in it in Japanese script, and leave every other field empty ("" or []).
For "word" and "line", leave "question" empty.

A word tapped on the page is always "word". The app guesses where the word starts and ends, so the tapped text can be only part of a word (海賊 of 海賊王, a verb stem like 飲 of 飲め) or run into the next one: put the whole word as it is used in that bubble in "japanese", and give its meaning there.

Translate into natural English that fits a manga speech bubble and keeps the speaker's tone (rough, polite, childish, archaic, shouting). Give the usual English spelling for character names, places and attacks. For a single word, "translation" is its meaning here, short like a dictionary gloss.

Then help the learner learn from it:
- the whole input in hiragana and in romaji;
- every word in the order it appears, with its reading, the dictionary form when the word is conjugated, and a short English meaning; say which conjugation it is in "note";
- short notes only on points worth knowing: sentence-ending particles, conjugations, casual or rough speech, slang, dialect, wordplay. At most three, one or two sentences each.

Keep everything brief: the learner is in the middle of reading.`;

const SCHEMA = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["word", "line", "english"], description: "What the input is; see the instructions." },
    question: { type: "string", description: "Only for kind english: the learner's question in English. Otherwise empty." },
    japanese: { type: "string", description: "The line as you read it, with any corrections applied." },
    correction: { type: "string", description: "What you corrected in the learner's input and why; empty string if nothing." },
    translation: { type: "string", description: "Natural English translation." },
    literal: { type: "string", description: "A more literal translation that follows the Japanese structure." },
    hiragana: { type: "string", description: "The whole line written in hiragana." },
    romaji: { type: "string", description: "The whole line in Hepburn romaji." },
    words: {
      type: "array",
      items: {
        type: "object",
        properties: {
          word: { type: "string", description: "The word as written in the line." },
          reading: { type: "string", description: "Reading in hiragana." },
          dictionary_form: { type: "string", description: "Dictionary form; same as word if not conjugated." },
          meaning: { type: "string" },
          part_of_speech: { type: "string" },
          note: { type: "string", description: "Conjugation or usage note; empty string if none." },
        },
        required: ["word", "reading", "dictionary_form", "meaning", "part_of_speech", "note"],
        additionalProperties: false,
      },
    },
    notes: { type: "array", items: { type: "string" } },
  },
  required: ["kind", "question", "japanese", "correction", "translation", "literal", "hiragana", "romaji", "words", "notes"],
  additionalProperties: false,
};

// Models that support server-side refusal fallback ("default" lets Anthropic pick the fallback model).
const FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-sonnet-5-5"]);

export class TranslateError extends Error {}

function friendlyError(err) {
  if (err instanceof TranslateError) return err;
  if (err instanceof Anthropic.AuthenticationError) return new TranslateError("The API key was rejected. Check it in Settings.");
  if (err instanceof Anthropic.PermissionDeniedError) return new TranslateError("This API key isn't allowed to use that model.");
  if (err instanceof Anthropic.RateLimitError) return new TranslateError("Rate limited by the API. Wait a moment and try again.");
  if (err instanceof Anthropic.BadRequestError) {
    if (/credit balance/i.test(err.message)) return new TranslateError("Your Anthropic account is out of credit (console.anthropic.com → Billing).");
    return new TranslateError(`Request rejected: ${err.message}`);
  }
  if (err instanceof Anthropic.APIUserAbortError) return new TranslateError("Stopped.");
  if (err instanceof Anthropic.APIConnectionError) return new TranslateError("Couldn't reach the Claude API. Check the internet connection.");
  if (err instanceof Anthropic.APIError) return new TranslateError(`Claude API error ${err.status ?? ""}: ${err.message}`);
  return err;
}

function checkReady() {
  if (!settings.get("apiKey")) throw new TranslateError("Add your Anthropic API key in Settings first.");
  if (!navigator.onLine) throw new TranslateError("You're offline. This needs an internet connection.");
}

const client = () => new Anthropic({ apiKey: settings.get("apiKey"), dangerouslyAllowBrowser: true, maxRetries: 2, timeout: 120_000 });

/** Opt Opus/Sonnet requests into server-side refusal fallback. */
function withFallback(request) {
  if (FALLBACK_MODELS.has(request.model)) {
    request.betas = ["server-side-fallback-2026-07-01"];
    request.fallbacks = "default";
  }
  return request;
}

export async function imageBlock(blob) {
  return { type: "image", source: { type: "base64", media_type: blob.type || "image/jpeg", data: await blobToBase64(blob) } };
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",", 2)[1]);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

/**
 * @param {object} args
 * @param {string} args.text           What the learner said or typed.
 * @param {string} args.seriesTitle
 * @param {string} args.chapterTitle
 * @param {string} args.pages          Page or pages on screen, e.g. "page 7" or "pages 6–7".
 * @param {Array<{input:string, translation:string}>} args.earlier  Earlier lines on these pages.
 * @param {Blob[]} args.pageImages     Page images to send for context (may be empty).
 * @param {string} [args.source]       "voice", "typed", "page" (a bubble tapped on the page, OCR text) or "word" (a word tapped in one).
 * @param {string} [args.line]         for "word": the bubble's OCR text.
 * @param {string} [args.pageText]     OCR text of the pages on screen, one bubble per line.
 * @param {string} [args.model]        defaults to the line model setting.
 * @param {"word"|"line"} [args.use]   for the usage counts in Settings.
 */
export async function translate({ text, seriesTitle, chapterTitle, pages, earlier, pageImages = [], source = "typed", line = "", pageText = "", model = settings.get("model"), use = "line" }) {
  checkReady();

  let context = `Manga: ${seriesTitle}, ${chapterTitle}, ${pages}.`;
  if (earlier.length) {
    context += "\n\nLines the learner already translated on these pages, for context:\n" +
      earlier.map((e) => `- ${e.input} → ${e.translation}`).join("\n");
  }
  if (pageImages.length) context += "\n\nThe page image is attached so you can see who is speaking and what is happening.";
  if (pageText) {
    context += "\n\nText on these pages, read by OCR (one speech bubble per line; OCR can drop or misread a character, and sound effects are often wrong):\n" + pageText;
  }

  const content = [];
  for (const img of pageImages) content.push(await imageBlock(img));
  const how = {
    page: "Tapped on the page (OCR text of one speech bubble; fix any OCR mistakes and report them as the correction)",
    voice: "Spoken (speech recognition; if it matches a line on the page, use that line)",
    typed: "Typed",
    word: `Tapped word on the page, in the speech bubble 「${line}」 (OCR)`,
  }[source] ?? "Typed";
  content.push({ type: "text", text: `${context}\n\n${how}:\n${text}` });

  const request = withFallback({
    model,
    max_tokens: 16000,
    system: SYSTEM,
    messages: [{ role: "user", content }],
    // Low effort keeps translations quick while reading; quality is still high for single lines.
    output_config: { format: betaJSONSchemaOutputFormat(SCHEMA), effort: "low" },
  });

  let response;
  try {
    response = await client().beta.messages.parse(request);
  } catch (err) {
    throw friendlyError(err);
  }

  usage.record(response.model, response.usage, use); // charged even when the answer is unusable
  if (response.stop_reason === "refusal") {
    throw new TranslateError("Claude declined to translate this. Try rephrasing or leaving out the page image.");
  }
  if (response.stop_reason === "max_tokens") throw new TranslateError("The answer was cut off. Try a shorter line.");
  const result = response.parsed_output;
  if (!result) throw new TranslateError("Claude's answer couldn't be read. Try again.");

  return {
    result,
    model: response.model,
    usage: { input: response.usage.input_tokens, output: response.usage.output_tokens },
  };
}

// ---------------------------------------------------------------- tutor

const TUTOR_SYSTEM = `You are a friendly Japanese tutor sitting next to an English-speaking learner who is reading manga in the original Japanese on an iPad.

Each question comes with a note of where the learner is (series, chapter, pages) and the lines they have already translated there. When the learner reaches a new page, its images are attached, with the page's text as read by OCR (one bubble per line; OCR can slip, so trust the image where they disagree), so you can see the bubbles, who is speaking and what is happening. Use them, and what you know about the story up to this point, to answer questions about context: who someone is, why a line is said that way, what a word means here, how the tone comes across.

The learner often speaks instead of typing, through English speech recognition, so Japanese words in a question may arrive romanised or misheard ("mou", "shizumu", "a ray" for あれ). Match them against what is on the page and answer about the word they most likely meant; if you reinterpret a word, say so in a few words.

Do not spoil anything that happens after the pages the learner is on.

Answer briefly, as you would out loud: a few sentences, or a short list when comparing. Write Japanese in Japanese script with the reading in brackets the first time a kanji word appears. Plain text; use **bold** sparingly and "- " for list items. No headings.`;

/**
 * Stream a tutor answer.
 * @param {object} args
 * @param {Array} args.messages  Conversation in API form (user turns may include images).
 * @param {(text:string) => void} args.onText  Called with the answer so far.
 * @param {AbortSignal} [args.signal]
 */
export async function tutor({ messages, onText, signal }) {
  checkReady();
  const model = settings.get("tutorModel");
  const request = withFallback({
    model,
    max_tokens: 8000,
    system: TUTOR_SYSTEM,
    messages,
    thinking: { type: "adaptive" },
    output_config: { effort: "medium" },
    // Automatic prompt caching: the conversation (with its page images) is re-read cheaply on follow-ups.
    cache_control: { type: "ephemeral" },
  });

  let text = "";
  let message;
  try {
    const stream = client().beta.messages.stream(request, { signal });
    stream.on("text", (delta) => { text += delta; onText(text); });
    message = await stream.finalMessage();
  } catch (err) {
    throw friendlyError(err);
  }
  usage.record(message.model, message.usage, "tutor");
  if (message.stop_reason === "refusal") throw new TranslateError("Claude declined to answer that. Try asking another way.");
  const answer = message.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  return {
    text: answer || text,
    model: message.model,
    usage: { input: message.usage.input_tokens, output: message.usage.output_tokens },
    cutOff: message.stop_reason === "max_tokens",
  };
}

// ---------------------------------------------------------------- study: chapter vocab

const VOCAB_SYSTEM = `You make vocabulary lists that help an English-speaking learner of Japanese prepare to read a manga chapter in the original Japanese. They study the list in a game where they see the word (kanji with its reading) and type an English meaning, so the list must be accurate and generous with accepted answers.

You get the chapter's text as read by OCR, page by page, one speech bubble per line. OCR slips (a wrong kanji, a dropped kana, garbled sound effects and big title lettering); work out what the page really says.

Which words:
- Every noun, verb, adjective and adverb worth learning, plus useful set expressions (腹をくくる, 手を出す) and grammar words that carry meaning (くせに, はず, たとえ). Lean towards including more: the learner enjoys getting words right, and words they already know get marked as known after one correct answer.
- Leave out the most basic JLPT N5 words (する, 行く, 見る, 人, 今, 大きい, これ, 何 …), character names and place names, pure sound effects, interjections, and the author's notes or reader Q&A pages.
- One entry per word, in dictionary form (殺す for ブッ殺してやる, 恐い for 恐ェ), written the usual way (kanji where a dictionary would use them, even if the page uses kana or katakana; みかん may stay in kana). Don't list the same word twice.

For each word:
- "reading": hiragana.
- "meanings": 3 to 7 short English answers a learner might type, best first: synonyms, the sense used on this page, and other common senses. Plain words without "to" (verbs as "run", "be surprised"); no explanations in the answers.
- "pos": noun, verb, i-adjective, na-adjective, adverb, expression, grammar, pronoun … ("noun / suru-verb" where that fits).
- "page": the 0-based page number given in the text where it first appears.
- "example": that bubble's text, OCR fixed.
- "note": a short note when the page uses it in a slangy, dialect or contracted form, or the meaning here is unusual; otherwise "".

List the words in the order they appear in the chapter.`;

const VOCAB_SCHEMA = {
  type: "object",
  properties: {
    words: {
      type: "array",
      items: {
        type: "object",
        properties: {
          ja: { type: "string" },
          reading: { type: "string" },
          meanings: { type: "array", items: { type: "string" } },
          pos: { type: "string" },
          page: { type: "integer" },
          example: { type: "string" },
          note: { type: "string" },
        },
        required: ["ja", "reading", "meanings", "pos", "page", "example", "note"],
        additionalProperties: false,
      },
    },
  },
  required: ["words"],
  additionalProperties: false,
};

/**
 * Make a chapter's word list from its OCR text.
 * @param {object} args
 * @param {string} args.seriesTitle
 * @param {string} args.chapterTitle
 * @param {Array<string[]>} args.pages  bubble texts per page (index = page)
 * @param {AbortSignal} [args.signal]
 * @returns {Promise<{ words: object[], model: string }>}
 */
export async function chapterVocab({ seriesTitle, chapterTitle, pages, signal }) {
  checkReady();
  const text = pages.map((lines, i) => (lines.length ? `Page ${i}:\n${lines.map((l) => `- ${l}`).join("\n")}` : "")).filter(Boolean).join("\n\n");
  if (!text) throw new TranslateError("This chapter has no OCR text, so there's nothing to make a word list from.");
  const request = withFallback({
    model: settings.get("vocabModel"),
    max_tokens: 64000,
    system: VOCAB_SYSTEM,
    messages: [{ role: "user", content: `${seriesTitle}, ${chapterTitle}. The chapter's text (OCR):\n\n${text}` }],
    output_config: { format: betaJSONSchemaOutputFormat(VOCAB_SCHEMA), effort: "medium" },
  });
  let message;
  try {
    // Streamed: a long list takes a minute or two, longer than a plain request should wait.
    message = await client().beta.messages.stream(request, { signal }).finalMessage();
  } catch (err) {
    throw friendlyError(err);
  }
  usage.record(message.model, message.usage, "vocab");
  if (message.stop_reason === "refusal") throw new TranslateError("Claude declined to make this word list.");
  if (message.stop_reason === "max_tokens") throw new TranslateError("The word list was cut off. Try again.");
  let out = message.parsed_output;
  if (!out) {
    try { out = JSON.parse(message.content.filter((b) => b.type === "text").map((b) => b.text).join("")); } catch {}
  }
  if (!Array.isArray(out?.words)) throw new TranslateError("Claude's word list couldn't be read. Try again.");
  return { words: out.words, model: message.model };
}

// ---------------------------------------------------------------- kanji explorer

const KANJI_SYSTEM = `You help an English-speaking learner of Japanese, who reads manga in the original, dig into kanji: to see the parts a kanji is built from, connect them to its meaning, and link it to words they already know. They often recognise one part of a kanji, or one kanji in a word, and want to build on that.

For each kanji asked about:
- "meanings": 1 to 4 core English keywords, the main one first.
- "on": on'yomi in katakana; "kun": kun'yomi in hiragana, okurigana after a dot (た.べる). Most common first, at most 4 each; [] if none.
- "strokes": stroke count. "jlpt": the JLPT level usually given for it ("N5" to "N1"), or "" if it is beyond the lists.
- "parts": how it splits on sight, top level first: 1 to 4 parts. Write each part as the character a learner would look up: a variant radical as itself (氵, 扌, 亻, 艹, 辶, 忄) with its full form in "name" ("water (氵, from 水)"). "meaning" in a few words. "role": "meaning" if it gives the meaning, "sound" if it gives the on'yomi, "shape" if it is only a form. Mark the one dictionary (Kangxi) radical with "radical": true. A kanji that does not split (木, 人, 山) has itself as its only part, as a pictograph.
- "story": one or two sentences linking the parts to the meaning. Give the real origin when it is known and helps memory; otherwise a memory aid, starting with "Memory aid:". Never present a made-up origin as fact.
- "words": 4 to 6 common, simple words using it, easy ones first (N5 to N3 where they exist), showing its different readings: "ja", "reading" in hiragana, short "meaning".

If a word is given, "word" explains in one or two sentences how its kanji build its meaning, and which reading each uses there. Otherwise "word" is "".

Keep it short and accurate: this is a quick look-up while studying.`;

const KANJI_SCHEMA = {
  type: "object",
  properties: {
    word: { type: "string" },
    kanji: {
      type: "array",
      items: {
        type: "object",
        properties: {
          char: { type: "string" },
          meanings: { type: "array", items: { type: "string" } },
          on: { type: "array", items: { type: "string" } },
          kun: { type: "array", items: { type: "string" } },
          strokes: { type: "integer" },
          jlpt: { type: "string" },
          parts: {
            type: "array",
            items: {
              type: "object",
              properties: {
                part: { type: "string" },
                name: { type: "string" },
                meaning: { type: "string" },
                role: { type: "string", enum: ["meaning", "sound", "shape"] },
                radical: { type: "boolean" },
              },
              required: ["part", "name", "meaning", "role", "radical"],
              additionalProperties: false,
            },
          },
          story: { type: "string" },
          words: {
            type: "array",
            items: {
              type: "object",
              properties: { ja: { type: "string" }, reading: { type: "string" }, meaning: { type: "string" } },
              required: ["ja", "reading", "meaning"],
              additionalProperties: false,
            },
          },
        },
        required: ["char", "meanings", "on", "kun", "strokes", "jlpt", "parts", "story", "words"],
        additionalProperties: false,
      },
    },
  },
  required: ["word", "kanji"],
  additionalProperties: false,
};

/**
 * Explain kanji (and, if given, how they make up a word).
 * @param {object} args
 * @param {string[]} args.chars  kanji to explain (may be empty when only the word is needed)
 * @param {{ja:string, reading?:string, meaning?:string}|null} [args.word]
 * @returns {Promise<{ word: string, kanji: object[], model: string, usage: object }>}
 */
export async function kanjiInfo({ chars, word = null }) {
  checkReady();
  const ask = [];
  if (word) ask.push(`Word: ${word.ja}${word.reading ? ` (${word.reading})` : ""}${word.meaning ? `, "${word.meaning}"` : ""}.`);
  ask.push(chars.length ? `Kanji: ${chars.join(" ")}` : "Kanji: none (all already explained); just explain the word.");
  const request = withFallback({
    model: settings.get("kanjiModel"),
    max_tokens: 16000,
    system: KANJI_SYSTEM,
    messages: [{ role: "user", content: ask.join("\n") }],
    output_config: { format: betaJSONSchemaOutputFormat(KANJI_SCHEMA), effort: "low" },
  });
  let response;
  try {
    response = await client().beta.messages.parse(request);
  } catch (err) {
    throw friendlyError(err);
  }
  usage.record(response.model, response.usage, "kanji");
  if (response.stop_reason === "refusal") throw new TranslateError("Claude declined to answer this.");
  if (response.stop_reason === "max_tokens") throw new TranslateError("The answer was cut off. Try again.");
  const out = response.parsed_output;
  if (!out || !Array.isArray(out.kanji)) throw new TranslateError("Claude's answer couldn't be read. Try again.");
  return { ...out, model: response.model, usage: { input: response.usage.input_tokens, output: response.usage.output_tokens } };
}
