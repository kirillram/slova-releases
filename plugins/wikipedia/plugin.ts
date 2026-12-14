/// <reference path="../slova.d.ts" />
// Wikipedia lookup: «что такое …», «кто такой …», "what is …".
//
// Two requests to Wikipedia's public API (no key): a full-text search,
// which copes with inflected words («расскажи про войну и мир»), then the
// summary of the best article. The answer is the summary's first two
// sentences. Use the matched phrase's language; without one, guess from
// the query (Russian for Cyrillic, English otherwise).
//
// On the overlay the answer is a card in Wikipedia's own look: white page,
// black text, the article's title in a serif, and the puzzle globe with an
// arrow: a click on it opens the article in the browser (and closes the
// card). The plain text stays for copy, paste and the history.

const USER_AGENT = "slova-plugins/1.0 (https://github.com/kirillram/slova-plugins)";
const MAX_SENTENCES = 2;
const MAX_CHARS = 450;

// Words around the query that say where to look, not what.
const EDGE_FILLER = new Set([
  "пожалуйста",
  "мне",
  "в",
  "во",
  "интернете",
  "википедии",
  "википедия",
  "please",
  "on",
  "in",
  "wikipedia",
  "the",
  "a",
  "an",
]);

// Abbreviations that end with a dot inside a sentence.
const ABBREVIATIONS = new Set([
  "англ", "лат", "греч", "нем", "франц", "фр", "итал", "исп", "араб", "кит",
  "яп", "др", "род", "ум", "букв", "сокр", "см", "тыс", "млн", "млрд", "руб",
  "ок", "прибл", "гг", "вв", "ст", "пер", "напр", "т", "е", "г", "в", "н", "э",
  "им", "св", "проф", "акад", "etc", "e", "g", "i", "vs", "approx", "lit",
  "mr", "mrs", "ms", "dr", "st", "jr", "sr", "no",
]);

// Wikipedia's puzzle globe, 64 px (Wikimedia Commons,
// Wikipedia-logo-v2.svg), inlined so the card loads nothing.
const LOGO =
  "data:image/png;base64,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";

const CSS = `
.wp {
  height: var(--slova-card-height); box-sizing: border-box; padding: 14px 16px 12px;
  display: flex; flex-direction: column; gap: 6px;
  background: #fff; color: #000;
}
.title {
  margin: 0; padding-right: var(--slova-buttons-inset);
  font: 400 19px/1.2 "Linux Libertine", Georgia, "Times New Roman", serif;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.text {
  flex: 1; min-height: 0; overflow-y: auto; margin: 0;
  font: 400 13px/1.4 var(--slova-font); color: #000;
  scrollbar-width: none;
}
.foot { display: flex; align-items: center; }
.brand {
  display: flex; align-items: center; gap: 6px; margin-left: -6px; padding: 3px 8px 3px 6px;
  border-radius: 6px; color: #000; cursor: pointer;
}
.brand:hover { background: #f8f9fa; }
.brand:active, .brand[aria-busy="true"] { background: #eaecf0; }
.brand img { width: 22px; height: 20px; flex: none; }
.brand .name {
  font: 400 13px/1 "Linux Libertine", Georgia, "Times New Roman", serif;
  font-variant: small-caps; letter-spacing: 0.04em;
}
.brand .arrow { font: 500 13px/1 var(--slova-font); color: #54595d; }
`;

type Lang = "ru" | "en";

function languageOf(text: string): Lang {
  if (/[а-яё]/i.test(text)) return "ru";
  if (/[a-z]/i.test(text)) return "en";
  return "ru";
}

/** The query without punctuation at the ends and without filler words. */
function cleanQuery(raw: string): string {
  const words = raw
    .replace(/[?!.,;:«»"“”]+/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  let start = 0;
  let end = words.length;
  while (start < end && EDGE_FILLER.has(words[start].toLowerCase())) start++;
  while (end > start && EDGE_FILLER.has(words[end - 1].toLowerCase())) end--;
  const kept = words.slice(start, end);
  return (kept.length > 0 ? kept : words).join(" ");
}

/** Drops (…) and […] groups, stress marks and doubled spaces. */
function tidy(text: string): string {
  let out = text.replace(/\u0301/g, "");
  // Two passes take one level of nesting: «(род. 1950 (по другим данным…))».
  for (let i = 0; i < 2; i++) out = out.replace(/\s*[([][^()[\]]*[)\]]/g, "");
  return out.replace(/\s+([,.;:!?])/g, "$1").replace(/\s+/g, " ").trim();
}

/** The first sentences of a text, not split at abbreviations or initials. */
function firstSentences(text: string, count: number): string {
  const sentences: string[] = [];
  const end = /[.!?…](?=\s+[«"(]?[A-ZА-ЯЁ0-9])/g;
  let start = 0;
  let match: RegExpExecArray | null;
  while (sentences.length < count && (match = end.exec(text)) !== null) {
    const before = text.slice(start, match.index);
    const lastWord = (before.match(/[\p{L}]+$/u) ?? [""])[0];
    if (lastWord && (ABBREVIATIONS.has(lastWord.toLowerCase()) || lastWord.length === 1)) {
      continue;
    }
    sentences.push(text.slice(start, match.index + 1).trim());
    start = match.index + 1;
  }
  if (sentences.length < count && start < text.length) sentences.push(text.slice(start).trim());
  return sentences.join(" ");
}

function shorten(text: string): string {
  const short = firstSentences(tidy(text), MAX_SENTENCES);
  if (short.length <= MAX_CHARS) return short;
  const cut = short.slice(0, MAX_CHARS);
  return cut.slice(0, Math.max(cut.lastIndexOf(" "), 1)).replace(/[,;:—–-]+$/, "") + "…";
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Article keys from a /search/page answer, best first. */
function articleKeys(body: unknown): string[] {
  if (!isRecord(body) || !Array.isArray(body.pages)) return [];
  return body.pages
    .map((page: unknown) => (isRecord(page) && typeof page.key === "string" ? page.key : ""))
    .filter((key: string) => key.trim() !== "");
}

/** The article's title as Wikipedia shows it, else its key with spaces. */
function titleOf(body: unknown, key: string): string {
  if (isRecord(body) && typeof body.title === "string" && body.title.trim()) return body.title.trim();
  return key.replace(/_/g, " ");
}

/** The card: title, the first sentences, and the globe that opens the
 *  article. */
function card(lang: Lang, title: string, text: string, url: string): string {
  const brand = lang === "ru" ? "Википедия" : "Wikipedia";
  return (
    `<div class="wp">` +
    `<h1 class="title">${slova.util.escapeHtml(title)}</h1>` +
    `<p class="text">${slova.util.escapeHtml(text)}</p>` +
    `<div class="foot">` +
    `<button class="brand" data-open="${slova.util.escapeHtml(url)}">` +
    `<img src="${LOGO}" alt=""><span class="name">${brand}</span><span class="arrow">↗</span>` +
    `</button></div></div>`
  );
}

/** The summary text, or null for a disambiguation page or an empty one. */
function summaryText(body: unknown): string | null {
  if (!isRecord(body) || body.type === "disambiguation") return null;
  if (typeof body.extract === "string" && body.extract.trim()) return body.extract.trim();
  if (typeof body.description === "string" && body.description.trim()) {
    return body.description.trim();
  }
  return null;
}

async function getJson(url: string): Promise<unknown> {
  const answer = await slova.fetch(url, {
    headers: { "user-agent": USER_AGENT, accept: "application/json" },
  });
  if (answer.status === 404) return null;
  if (!answer.ok) throw new Error(`Wikipedia answered ${answer.status} for ${url}`);
  return answer.json ?? null;
}

slova.plugin({
  actions: {
    term_search: async (args: { query?: string }, ctx: SlovaContext) => {
      const query = cleanQuery(String(args.query ?? ""));
      if (!query) return slova.text("Что найти в Википедии? Скажите, например, «что такое фотосинтез».");

      const lang = ctx.lang === "ru" || ctx.lang === "en" ? ctx.lang : languageOf(query);
      const site = `https://${lang}.wikipedia.org`;
      await slova.status(`Ищу в Википедии: ${query}`.slice(0, 120));

      const found = await getJson(
        `${site}/w/rest.php/v1/search/page?limit=3&q=${encodeURIComponent(query)}`,
      );
      const keys = articleKeys(found).slice(0, 2);
      for (const key of keys) {
        const body = await getJson(`${site}/api/rest_v1/page/summary/${encodeURIComponent(key)}`);
        const summary = summaryText(body);
        if (summary) {
          const text = shorten(summary);
          const url = `${site}/wiki/${encodeURIComponent(key)}`;
          return slova.widget({ html: card(lang, titleOf(body, key), text, url), css: CSS, text });
        }
        await slova.log(`skipped ${key}: a disambiguation page or no summary`);
      }
      return slova.error(`В Википедии нет статьи про «${query}».`);
    },
  },
});
