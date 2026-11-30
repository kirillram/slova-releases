/// <reference path="../slova.d.ts" />
// Wikipedia lookup: «что такое …», «кто такой …», "what is …".
//
// Two requests to Wikipedia's public API (no key): a full-text search,
// which copes with inflected words («расскажи про войну и мир»), then the
// summary of the best article. The answer is the summary's first two
// sentences. Russian Wikipedia for Cyrillic queries, English otherwise.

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
    term_search: async (args: { query?: string }) => {
      const query = cleanQuery(String(args.query ?? ""));
      if (!query) return slova.text("Что найти в Википедии? Скажите, например, «что такое фотосинтез».");

      const lang = languageOf(query);
      const site = `https://${lang}.wikipedia.org`;
      await slova.status(`Ищу в Википедии: ${query}`.slice(0, 120));

      const found = await getJson(
        `${site}/w/rest.php/v1/search/page?limit=3&q=${encodeURIComponent(query)}`,
      );
      const keys = articleKeys(found).slice(0, 2);
      for (const key of keys) {
        const summary = summaryText(
          await getJson(`${site}/api/rest_v1/page/summary/${encodeURIComponent(key)}`),
        );
        if (summary) return slova.text(shorten(summary));
        await slova.log(`skipped ${key}: a disambiguation page or no summary`);
      }
      return slova.error(`В Википедии нет статьи про «${query}».`);
    },
  },
});
