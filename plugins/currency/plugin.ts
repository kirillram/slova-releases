/// <reference path="../slova.d.ts" />
// Exchange rates of the Bank of Russia (ЦБ РФ): «курс доллара», «курс
// юаня», «курсы валют». One request to the daily JSON mirror of the
// Bank's official rates (www.cbr-xml-daily.ru, no key), which also gives
// yesterday's rate, so the card shows the change.
//
// A named currency answers with its rate; no currency (or «курс рубля»)
// answers with the summary of the codes in the settings. The card is
// drawn on Slova's dark overlay: the name, the rate big, and the change
// in green or red. The plain text stays for copy, paste and the history.
//
// Spoken names arrive inflected («доллара», «юаней», «фунтов»): each
// currency is found by the stems of its usual names, the more specific
// first («канадский доллар» before «доллар»), then by its three-letter
// code, then by the Bank's own name.

const RATES_URL = "https://www.cbr-xml-daily.ru/daily_json.js";
const MAX_SUMMARY = 3;

type Valute = { code: string; nominal: number; name: string; value: number; previous: number };
type Rates = { date: string; valutes: Map<string, Valute> };

// [stems of a currency's names, its code], the more specific first. A
// stem matches a word that starts with it; `=word` must be the whole word.
const NAMES: [string[], string][] = [
  [["канадск", "canadian"], "CAD"],
  [["австралийск", "australian"], "AUD"],
  [["гонконгск", "hong"], "HKD"],
  [["сингапурск", "singapore"], "SGD"],
  [["новозеландск", "zealand"], "NZD"],
  [["белорусск", "belarus"], "BYN"],
  [["доллар", "бакс", "dollar", "buck"], "USD"],
  [["евро", "euro"], "EUR"],
  [["юан", "китайск", "жэньминьб", "yuan", "renminbi", "chinese"], "CNY"],
  [["фунт", "стерлинг", "pound", "sterling"], "GBP"],
  [["иен", "йен", "иена", "yen", "japanese"], "JPY"],
  [["франк", "franc", "swiss"], "CHF"],
  [["лир", "lira", "turkish"], "TRY"],
  [["тенге", "tenge", "казахск"], "KZT"],
  [["гривн", "hryvn", "украинск"], "UAH"],
  [["дирхам", "dirham", "эмиратск"], "AED"],
  [["рупи", "rupee", "индийск"], "INR"],
  [["=вон", "=воны", "=вона", "=вонов", "won", "корейск"], "KRW"],
  [["драм", "dram", "армянск"], "AMD"],
  [["=лари", "lari", "грузинск"], "GEL"],
  [["манат", "manat", "азербайджанск"], "AZN"],
  [["=сум", "=сума", "=сумов", "=сумы", "узбекск", "uzbek"], "UZS"],
  [["сомони", "somoni", "таджикск"], "TJS"],
  [["=сом", "=сома", "=сомов", "киргизск", "кыргызск", "kyrgyz"], "KGS"],
  [["=бат", "=бата", "=батов", "baht", "тайск"], "THB"],
  [["злот", "zloty", "польск"], "PLN"],
  [["форинт", "forint"], "HUF"],
  [["донг", "dong"], "VND"],
  [["реал", "real", "бразильск"], "BRL"],
];

const MONTHS = [
  "января", "февраля", "марта", "апреля", "мая", "июня",
  "июля", "августа", "сентября", "октября", "ноября", "декабря",
];

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Currency tokens: apostrophes/marks become separators, unlike slova.util.normalize. */
function normalizeCurrencyWords(text: string): string {
  return text
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** The Bank's answer, or null when it isn't the expected shape. */
function parseRates(body: string): Rates | null {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isRecord(data) || !isRecord(data.Valute) || typeof data.Date !== "string") return null;
  const valutes = new Map<string, Valute>();
  for (const [code, raw] of Object.entries(data.Valute)) {
    if (!isRecord(raw)) continue;
    const value = Number(raw.Value);
    const previous = Number(raw.Previous);
    const nominal = Number(raw.Nominal);
    if (!Number.isFinite(value) || !Number.isFinite(nominal) || nominal <= 0) continue;
    valutes.set(code, {
      code,
      nominal,
      name: String(raw.Name ?? code),
      value,
      previous: Number.isFinite(previous) ? previous : value,
    });
  }
  return valutes.size > 0 ? { date: data.Date, valutes } : null;
}

/** The code of the currency in `spoken`, «rub» for the ruble itself, or null. */
function codeOf(spoken: string, rates: Rates): string | null {
  const words = normalizeCurrencyWords(spoken).split(" ").filter(Boolean);
  if (words.length === 0) return null;
  const has = (stem: string) =>
    stem.startsWith("=") ? words.includes(stem.slice(1)) : words.some((w) => w.startsWith(stem));
  for (const [stems, code] of NAMES) {
    if (stems.some(has) && rates.valutes.has(code)) return code;
  }
  for (const word of words) {
    const code = word.toUpperCase();
    if (/^[A-Z]{3}$/.test(code) && rates.valutes.has(code)) return code;
  }
  if (has("рубл") || has("ruble") || has("rouble") || words.includes("rub")) return "RUB";
  // The Bank's own names: a word of at least 5 letters sharing its first 5.
  for (const valute of rates.valutes.values()) {
    const nameWords = normalizeCurrencyWords(valute.name).split(" ").filter((w) => w.length >= 5);
    if (words.some((w) => w.length >= 5 && nameWords.some((n) => n.slice(0, 5) === w.slice(0, 5)))) {
      return valute.code;
    }
  }
  return null;
}

/** «83,80»: two decimals with a decimal comma; a rate below 1 gets four. */
function money(value: number, digits = Math.abs(value) < 1 ? 4 : 2): string {
  const [whole, fraction] = Math.abs(value).toFixed(digits).split(".");
  const grouped = whole.length >= 5 ? whole.replace(/\B(?=(\d{3})+(?!\d))/g, "\u00a0") : whole;
  return `${value < 0 ? "−" : ""}${grouped},${fraction}`;
}

/** «+0,55 ₽ (+0,66 %)», «−0,10 ₽ (−0,12 %)» or «без изменений». */
function change(valute: Valute): { text: string; percent: string; sign: number } {
  const delta = valute.value - valute.previous;
  if (Math.abs(delta) < 0.005) return { text: "без изменений", percent: "0,00 %", sign: 0 };
  const sign = delta > 0 ? 1 : -1;
  const plus = sign > 0 ? "+" : "";
  const percent = valute.previous > 0 ? (delta / valute.previous) * 100 : 0;
  return {
    text: `${plus}${money(delta, 2)} ₽`,
    percent: `${plus}${money(percent, 2)} %`,
    sign,
  };
}

/** «9 декабря» from the Bank's date («2026-12-09T11:30:00+03:00»). */
function dayOf(date: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(date);
  if (!match) return "";
  return `${Number(match[3])} ${MONTHS[Number(match[2]) - 1] ?? ""}`.trim();
}

/** «Доллар США», or «100 тенге» / «10 датских крон» when the Bank quotes
 *  several units. */
function label(valute: Valute): string {
  if (valute.nominal === 1) return valute.name;
  return `${valute.nominal} ${valute.name.charAt(0).toLowerCase()}${valute.name.slice(1)}`;
}

function arrow(sign: number): string {
  return sign > 0 ? "▲" : sign < 0 ? "▼" : "•";
}

function trend(sign: number): string {
  return sign > 0 ? "up" : sign < 0 ? "down" : "flat";
}

const CSS = `
.fx {
  height: var(--slova-card-height); padding: 15px 16px 14px;
  display: flex; flex-direction: column; color: var(--slova-ink);
}
.head { padding-right: var(--slova-buttons-inset); min-width: 0; }
.name { font-size: 15px; font-weight: 600; line-height: 1.25; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.meta { font-size: 12px; font-weight: 500; color: var(--slova-ink-secondary); margin-top: 2px; }
.rate { margin-top: auto; font-size: 40px; font-weight: 600; line-height: 1; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
.change { margin-top: 8px; font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; }
.up { color: #30d158; }
.down { color: #ff453a; }
.flat { color: var(--slova-ink-secondary); }

.rows { margin-top: auto; display: flex; flex-direction: column; gap: 9px; }
.row { display: flex; align-items: baseline; gap: 10px; font-variant-numeric: tabular-nums; }
.code { width: 34px; flex: none; font-size: 12px; font-weight: 700; color: var(--slova-ink-secondary); }
.title { flex: 1; min-width: 0; font-size: 14px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.value { font-size: 17px; font-weight: 600; letter-spacing: -0.01em; }
.pct { width: 66px; flex: none; text-align: right; font-size: 12px; font-weight: 600; }
`;

function oneCard(valute: Valute, day: string): string {
  const moved = change(valute);
  return (
    `<div class="fx">` +
    `<div class="head"><div class="name">${slova.util.escapeHtml(label(valute))}</div>` +
    `<div class="meta">${valute.code} · курс ЦБ на ${slova.util.escapeHtml(day)}</div></div>` +
    `<div class="rate">${money(valute.value)} ₽</div>` +
    `<div class="change ${trend(moved.sign)}">${arrow(moved.sign)} ${moved.text}` +
    (moved.sign !== 0 ? ` (${moved.percent})` : "") +
    ` за день</div>` +
    `</div>`
  );
}

function summaryCard(valutes: Valute[], day: string): string {
  const rows = valutes
    .map((valute) => {
      const moved = change(valute);
      return (
        `<div class="row"><span class="code">${valute.code}</span>` +
        `<span class="title">${slova.util.escapeHtml(label(valute))}</span>` +
        `<span class="value">${money(valute.value)} ₽</span>` +
        `<span class="pct ${trend(moved.sign)}">${arrow(moved.sign)} ${moved.percent.replace(/^[+−]/, "")}</span></div>`
      );
    })
    .join("");
  return (
    `<div class="fx">` +
    `<div class="head"><div class="name">Курсы ЦБ</div>` +
    `<div class="meta">на ${slova.util.escapeHtml(day)}</div></div>` +
    `<div class="rows">${rows}</div>` +
    `</div>`
  );
}

/** The codes of the summary setting that the Bank quotes, at most three. */
async function summaryCodes(rates: Rates): Promise<string[]> {
  const raw = String((await slova.settings.get("currencies")) ?? "");
  const codes = raw
    .split(/[\s,;]+/)
    .map((c) => c.trim().toUpperCase())
    .filter((c) => rates.valutes.has(c));
  const unique = [...new Set(codes)].slice(0, MAX_SUMMARY);
  return unique.length > 0 ? unique : ["USD", "EUR", "CNY"].filter((c) => rates.valutes.has(c));
}

slova.plugin({
  actions: {
    currency_rate: async (args: { currency?: string }) => {
      const spoken = String(args.currency ?? "").trim();
      await slova.status("Смотрю курсы ЦБ");
      const answer = await slova.fetch(RATES_URL, { headers: { accept: "application/json" } });
      if (!answer.ok) throw new Error(`the rates answered ${answer.status}`);
      const rates = parseRates(answer.body);
      if (!rates) throw new Error("the rates answer isn't the Bank's JSON");
      const day = dayOf(rates.date);

      const code = spoken ? codeOf(spoken, rates) : "RUB";
      if (code === null) {
        return slova.error(`Не знаю валюту «${spoken}». Скажите, например, «курс доллара».`);
      }
      if (code !== "RUB") {
        const valute = rates.valutes.get(code)!;
        const moved = change(valute);
        const text =
          `${label(valute)}: ${money(valute.value)} ₽ (${moved.text} за день), курс ЦБ на ${day}.`;
        return slova.widget({ html: oneCard(valute, day), css: CSS, text });
      }

      const valutes = (await summaryCodes(rates)).map((c) => rates.valutes.get(c)!);
      const list = valutes
        .map((v) => `${label(v).charAt(0).toLowerCase()}${label(v).slice(1)} ${money(v.value)} ₽`)
        .join(", ");
      const text = `Курсы ЦБ на ${day}: ${list}.`;
      return slova.widget({ html: summaryCard(valutes, day), css: CSS, text });
    },
  },
});
