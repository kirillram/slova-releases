/// <reference path="../slova.d.ts" />
// Weather from Open-Meteo (no key): «погода», «погода в Берлине», «погода
// завтра». The answer is one short Russian sentence: now and today's range,
// or tomorrow's range.
//
// Spoken places arrive inflected («в Берлине», «в Софии»). The plugin asks
// the geocoder for the name as heard and for a few nominative guesses made
// by swapping the last word's ending («Берлине» → «Берлин», «Вене» → «Вена»,
// «Софии» → «София»), all at once. Only a place whose name equals the name
// asked for counts, and of those the most populated wins: the geocoder
// matches by prefix («Вене» offers «Венесуэла»), and a short guess can be a
// real village («Вен» is one). When nothing matches exactly, it takes the
// geocoder's first offer for the name as heard. Two-word names with an
// inflected first word («Нижнем Новгороде») are not handled: say the place
// in the nominative or set it as the default.

const GEOCODE_URL = "https://geocoding-api.open-meteo.com/v1/search";
const FORECAST_URL = "https://api.open-meteo.com/v1/forecast";

type Place = { name: string; latitude: number; longitude: number; population: number };

const TOMORROW = new Set(["завтра", "tomorrow"]);
// Words at the edges of the spoken place that aren't part of it.
const TRAILING = new Set(["сегодня", "сейчас", "на", "today", "now", "please", "пожалуйста"]);
const LEADING = new Set(["городе", "город", "the", "city", "of"]);

function normalize(text: string): string {
  return text.toLowerCase().replace(/ё/g, "е").trim();
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The spoken place without «завтра», «сейчас»… at its ends, and whether «завтра» was said. */
function parsePlace(raw: string): { place: string; tomorrow: boolean } {
  const words = raw.replace(/[?!.,;:«»"“”]+/g, " ").split(/\s+/).filter(Boolean);
  let tomorrow = false;
  let start = 0;
  let end = words.length;
  for (;;) {
    const last = end > start ? normalize(words[end - 1]) : "";
    if (TOMORROW.has(last)) tomorrow = true;
    else if (!TRAILING.has(last)) break;
    end--;
  }
  while (start < end && LEADING.has(normalize(words[start]))) start++;
  return { place: words.slice(start, end).join(" "), tomorrow };
}

/** Nominative guesses for an inflected Russian place, by the last word's ending. */
function nominativeGuesses(place: string): string[] {
  const words = place.split(" ");
  const last = words[words.length - 1];
  const head = words.slice(0, -1).join(" ");
  if (!/^[а-яё-]+$/i.test(last) || last.length < 4) return [];
  const lower = last.toLowerCase();
  const stem1 = last.slice(0, -1);
  const stem2 = last.slice(0, -2);
  let forms: string[] = [];
  if (lower.endsWith("ах") || lower.endsWith("ях")) forms = [stem2 + "ы", stem2 + "и"];
  else if (lower.endsWith("е")) forms = [stem1, stem1 + "а", stem1 + "ь", stem1 + "я"];
  else if (lower.endsWith("и")) forms = [stem1 + "ь", stem1 + "я"];
  else if (lower.endsWith("у") || lower.endsWith("ю")) forms = [stem1, stem1 + "а"];
  return forms.map((form) => (head ? `${head} ${form}` : form));
}

/**
 * What the geocoder offers for a name: the most populated place with exactly
 * that name, and its first offer (it matches by prefix).
 */
async function geocode(name: string): Promise<{ exact: Place | null; first: Place | null }> {
  const language = /[а-яё]/i.test(name) ? "ru" : "en";
  const answer = await slova.fetch(
    `${GEOCODE_URL}?count=5&format=json&language=${language}&name=${encodeURIComponent(name)}`,
  );
  if (!answer.ok) throw new Error(`geocoding answered ${answer.status}`);
  const results = isRecord(answer.json) && Array.isArray(answer.json.results) ? answer.json.results : [];
  const places: Place[] = results
    .filter(
      (r: unknown) =>
        isRecord(r) &&
        typeof r.name === "string" &&
        Number.isFinite(Number(r.latitude)) &&
        Number.isFinite(Number(r.longitude)),
    )
    .map((r: Record<string, any>) => ({
      name: String(r.name),
      latitude: Number(r.latitude),
      longitude: Number(r.longitude),
      population: Number(r.population) || 0,
    }));
  const exact = places
    .filter((p) => normalize(p.name) === normalize(name))
    .reduce<Place | null>((best, p) => (best && best.population >= p.population ? best : p), null);
  return { exact, first: places[0] ?? null };
}

/**
 * The most populated place named exactly as heard or as one of the
 * nominative guesses; else the geocoder's first offer for the name as heard.
 */
async function findPlace(place: string): Promise<Place | null> {
  const names = [place, ...nominativeGuesses(place)];
  const offers = await Promise.all(names.map(geocode));
  let best: Place | null = null;
  let bestName = place;
  offers.forEach((offer, i) => {
    if (offer.exact && (!best || offer.exact.population > best.population)) {
      best = offer.exact;
      bestName = names[i];
    }
  });
  if (best) {
    if (bestName !== place) await slova.log(`«${place}» found as «${bestName}»`);
    return best;
  }
  const first = offers[0].first;
  if (first) await slova.log(`«${place}»: no exact name, taking «${first.name}»`);
  return first;
}

function degrees(celsius: number): string {
  const n = Math.round(celsius);
  if (n === 0) return "0°";
  return `${n > 0 ? "+" : "-"}${Math.abs(n)}°`;
}

function sky(code: number): string {
  if (code === 0) return "ясно";
  if (code === 1) return "в основном ясно";
  if (code === 2) return "переменная облачность";
  if (code === 3) return "пасмурно";
  if (code === 45 || code === 48) return "туман";
  if (code >= 51 && code <= 57) return "морось";
  if (code === 61 || code === 80) return "небольшой дождь";
  if (code === 66 || code === 67) return "ледяной дождь";
  if (code >= 61 && code <= 65) return "дождь";
  if (code === 81 || code === 82) return "ливень";
  if (code === 71 || code === 85) return "небольшой снег";
  if (code >= 71 && code <= 86) return "снег";
  if (code >= 95 && code <= 99) return "гроза";
  return "без осадков";
}

function numberAt(list: unknown, index: number): number {
  return Array.isArray(list) ? Number(list[index]) : NaN;
}

slova.plugin({
  actions: {
    weather: async (args: { query?: string; day?: string }) => {
      const spoken = parsePlace(String(args.query ?? ""));
      const tomorrow = args.day === "tomorrow" || spoken.tomorrow;
      const place = spoken.place || String((await slova.settings.get("place")) ?? "").trim();
      if (!place) {
        return slova.text(
          "Скажите город: «погода в Берлине». Или укажите город по умолчанию в настройках плагина.",
        );
      }

      await slova.status(`Узнаю погоду: ${place}`.slice(0, 120));
      const found = await findPlace(place);
      if (!found) {
        return slova.error(`Не знаю место «${place}». Попробуйте назвать его иначе, например «погода в Берлине».`);
      }

      const answer = await slova.fetch(
        `${FORECAST_URL}?latitude=${found.latitude}&longitude=${found.longitude}` +
          "&current=temperature_2m,weather_code,wind_speed_10m" +
          "&daily=weather_code,temperature_2m_max,temperature_2m_min" +
          "&wind_speed_unit=ms&timezone=auto&forecast_days=2",
      );
      if (!answer.ok) throw new Error(`forecast answered ${answer.status}`);
      const body = isRecord(answer.json) ? answer.json : {};
      const daily = isRecord(body.daily) ? body.daily : {};
      const day = tomorrow ? 1 : 0;
      const min = numberAt(daily.temperature_2m_min, day);
      const max = numberAt(daily.temperature_2m_max, day);
      const dayCode = numberAt(daily.weather_code, day);
      if (!Number.isFinite(min) || !Number.isFinite(max)) throw new Error("forecast without daily temperatures");
      const range = `от ${degrees(min)} до ${degrees(max)}`;

      if (tomorrow) {
        const skyText = Number.isFinite(dayCode) ? `${sky(dayCode)}, ` : "";
        return slova.text(`${found.name}, завтра: ${skyText}${range}.`);
      }
      const current = isRecord(body.current) ? body.current : {};
      const now = Number(current.temperature_2m);
      const code = Number(current.weather_code);
      const wind = Number(current.wind_speed_10m);
      if (!Number.isFinite(now)) return slova.text(`${found.name}, сегодня: ${range}.`);
      const parts = [`сейчас ${degrees(now)}`];
      if (Number.isFinite(code)) parts.push(sky(code));
      if (Number.isFinite(wind)) parts.push(`ветер ${Math.round(wind)} м/с`);
      return slova.text(`${found.name}: ${parts.join(", ")}; днём ${range}.`);
    },
  },
});
