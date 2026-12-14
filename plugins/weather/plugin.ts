/// <reference path="../slova.d.ts" />
// Weather from Open-Meteo (no key): «погода», «погода в Берлине», «погода
// завтра». The answer is a card in the look of Apple's Weather widget (the
// sky's colours, the temperature, the next hours) and one short Russian
// sentence for copy, history and everything that isn't the overlay.
//
// Without a spoken place it uses where this Mac is (setting «here», macOS
// Location Services), else the default city.
//
// Spoken places arrive inflected («в Берлине», «в Софии»). The plugin asks
// the geocoder for the name as heard and for a few nominative guesses made
// by swapping the last word's ending («Берлине» → «Берлин», «Вене» → «Вена»,
// «Дубае» → «Дубай», «Софии» → «София»), all at once. Only a place whose
// name equals the name asked for counts, and of those the most populated
// wins: the geocoder matches by prefix («Вене» offers «Венесуэла»), and a
// short guess can be a real village («Вен» is one). When no guess matches,
// the local model (`slova.llm`, when the user has it on) puts the place in
// the nominative («Нижнем Новгороде», «Орле») and that name is asked for.
// When nothing matches exactly, it takes the geocoder's first offer for the
// name as heard.

const GEOCODE_URL = "https://geocoding-api.open-meteo.com/v1/search";
const FORECAST_URL = "https://api.open-meteo.com/v1/forecast";

type Place = { name: string; latitude: number; longitude: number; population: number; here?: boolean };

const TOMORROW = new Set(["завтра", "tomorrow"]);
// Words at the edges of the spoken place that aren't part of it.
const TRAILING = new Set(["сегодня", "сейчас", "на", "today", "now", "please", "пожалуйста"]);
const LEADING = new Set(["городе", "город", "the", "city", "of"]);

/** Exact geocoder names: keep punctuation and inner spaces, unlike slova.util.normalize. */
function foldPlaceName(text: string): string {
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
    const last = end > start ? foldPlaceName(words[end - 1]) : "";
    if (TOMORROW.has(last)) tomorrow = true;
    else if (!TRAILING.has(last)) break;
    end--;
  }
  while (start < end && LEADING.has(foldPlaceName(words[start]))) start++;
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
  else if (/[аеиоуыэюя]е$/.test(lower)) forms = [stem1 + "й", stem1, stem1 + "я"];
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
    .filter((p) => foldPlaceName(p.name) === foldPlaceName(name))
    .reduce<Place | null>((best, p) => (best && best.population >= p.population ? best : p), null);
  return { exact, first: places[0] ?? null };
}

/**
 * The place in the nominative from the local model, or `null` (not Russian,
 * the model is off or has no answer, or an app without `slova.llm`).
 */
async function nominativeByModel(place: string): Promise<string | null> {
  if (!/[а-яё]/i.test(place)) return null;
  let answer: string | null = null;
  try {
    answer = await slova.llm(
      `Поставь название места в именительный падеж и ответь только им: ${place}`,
      { maxTokens: 24 },
    );
  } catch {
    return null;
  }
  const name = (answer ?? "").replace(/[«»"“”.]/g, "").trim();
  return name && name.length <= 80 && foldPlaceName(name) !== foldPlaceName(place) ? name : null;
}

/**
 * The most populated place named exactly as heard or as one of the
 * nominative guesses; else as the local model's nominative; else the
 * geocoder's first offer for the name as heard.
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
  const nominative = await nominativeByModel(place);
  if (nominative && !names.some((n) => foldPlaceName(n) === foldPlaceName(nominative))) {
    const offer = await geocode(nominative);
    if (offer.exact) {
      await slova.log(`«${place}» found as «${nominative}» (local model)`);
      return offer.exact;
    }
  }
  const first = offers[0].first;
  if (first) await slova.log(`«${place}»: no exact name, taking «${first.name}»`);
  return first;
}

/** Where this Mac is, or `null` (refused, off, no fix in time). */
async function here(): Promise<Place | null> {
  try {
    const fix = await slova.location({ language: "ru" });
    return { name: fix.place ?? "Здесь", latitude: fix.latitude, longitude: fix.longitude, population: 0, here: true };
  } catch (error) {
    await slova.log(`no location: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

// ---- words -------------------------------------------------------------------

function degrees(celsius: number): string {
  const n = Math.round(celsius);
  if (n === 0) return "0°";
  return `${n > 0 ? "+" : "-"}${Math.abs(n)}°`;
}

/** Apple's way on the card: no plus, a real minus. */
function shortDegrees(celsius: number): string {
  const n = Math.round(celsius);
  return `${n < 0 ? "−" : ""}${Math.abs(n)}°`;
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

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function numberAt(list: unknown, index: number): number {
  return Array.isArray(list) ? Number(list[index]) : NaN;
}

// ---- the card ----------------------------------------------------------------

type Kind = "clear" | "partly" | "cloudy" | "fog" | "rain" | "snow" | "storm";

function kindOf(code: number): Kind {
  if (!Number.isFinite(code)) return "cloudy";
  if (code <= 0) return "clear";
  if (code <= 2) return "partly";
  if (code === 3) return "cloudy";
  if (code === 45 || code === 48) return "fog";
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return "snow";
  if (code >= 95) return "storm";
  if (code >= 51) return "rain";
  return "cloudy";
}

/** A weather glyph drawn in CSS: sun, moon, clouds, drops, snowflakes, a bolt. */
function icon(code: number, day: boolean, size: "big" | "small"): string {
  const light = day ? "sun" : "moon";
  const parts: Record<Kind, string> = {
    clear: `<span class="${light}"></span>`,
    partly: `<span class="${light} peek"></span><span class="cloud front"></span>`,
    cloudy: `<span class="cloud back"></span><span class="cloud front"></span>`,
    fog: `<span class="cloud front dim"></span><span class="mist"></span>`,
    rain: `<span class="cloud front dim"></span><span class="drops"></span>`,
    snow: `<span class="cloud front"></span><span class="flake f1"></span><span class="flake f2"></span>`,
    storm: `<span class="cloud front dark"></span><span class="bolt"></span>`,
  };
  return `<span class="ic ${size}">${parts[kindOf(code)]}</span>`;
}

/** The sky behind the card, as Apple paints it for the weather and the hour. */
function skyClass(code: number, day: boolean): string {
  return `sky-${kindOf(code)}-${day ? "day" : "night"}`;
}

const CSS = `
.w {
  position: relative; height: var(--slova-card-height); padding: 15px 16px 14px;
  display: flex; flex-direction: column; justify-content: space-between;
  color: #fff; text-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
}
.sky-clear-day, .sky-partly-day { background: linear-gradient(180deg, #2b78d4 0%, #5aa3ec 100%); }
.sky-clear-night, .sky-partly-night { background: linear-gradient(180deg, #0a1631 0%, #26375d 100%); }
.sky-cloudy-day { background: linear-gradient(180deg, #5b7690 0%, #8ea4b8 100%); }
.sky-cloudy-night, .sky-fog-night { background: linear-gradient(180deg, #1c2431 0%, #3b4759 100%); }
.sky-fog-day { background: linear-gradient(180deg, #7b8794 0%, #aab2bb 100%); }
.sky-rain-day { background: linear-gradient(180deg, #3d5064 0%, #66798d 100%); }
.sky-rain-night { background: linear-gradient(180deg, #161d29 0%, #313c4c 100%); }
.sky-snow-day { background: linear-gradient(180deg, #6c87a6 0%, #a9bdd2 100%); }
.sky-snow-night { background: linear-gradient(180deg, #1f2a3d 0%, #45546b 100%); }
.sky-storm-day, .sky-storm-night { background: linear-gradient(180deg, #262a40 0%, #4a4f6d 100%); }

/* The right column sits on the temperature's bottom line, flush right:
   slova's close button floats over the top right corner above it. */
.top { display: flex; justify-content: space-between; align-items: flex-end; }
.now { min-width: 0; }
.place { display: flex; align-items: center; font-size: 15px; font-weight: 600; letter-spacing: -0.01em; white-space: nowrap; max-width: 180px; }
.name { overflow: hidden; text-overflow: ellipsis; }
.arrow { flex: none; width: 9px; height: 9px; margin-left: 5px; background: #fff; clip-path: polygon(100% 0, 55% 100%, 45% 55%, 0 45%); }
.temp { font-size: 44px; font-weight: 300; line-height: 1; letter-spacing: -0.03em; margin-top: 2px; }
.summary { padding-bottom: 3px; text-align: right; font-size: 13px; font-weight: 600; line-height: 1.2; }
.condition { display: flex; align-items: center; justify-content: flex-end; gap: 4px; }
.range { font-weight: 500; opacity: 0.85; }

.hours { display: flex; justify-content: space-between; }
/* Columns as wide as their content: the first and last sit on the padding. */
.hour { min-width: 28px; display: flex; flex-direction: column; align-items: center; gap: 4px; font-size: 14px; font-weight: 600; line-height: 1.15; }
.hour small { font-size: 12px; font-weight: 600; opacity: 0.7; }

.ic { position: relative; display: inline-block; width: 1em; height: 1em; }
.ic.big { font-size: 18px; }
.ic.small { font-size: 22px; }
.ic span { position: absolute; display: block; }

.sun { left: 0.18em; top: 0.18em; width: 0.64em; height: 0.64em; border-radius: 50%;
  background: radial-gradient(circle at 40% 35%, #fff1a6 0%, #ffd23a 55%, #ffb300 100%);
  box-shadow: 0 0 0.18em 0.04em rgba(255, 205, 60, 0.75); }
.moon { left: 0.12em; top: 0.1em; width: 0.62em; height: 0.62em; border-radius: 50%;
  box-shadow: 0.16em 0.1em 0 0 #f3efdc; }
.sun.peek { left: 0.4em; top: 0.02em; width: 0.5em; height: 0.5em; }
.moon.peek { left: 0.3em; top: -0.04em; width: 0.5em; height: 0.5em; }

.cloud { left: 0.06em; bottom: 0.2em; width: 0.86em; height: 0.3em; border-radius: 0.15em; background: #fff; }
.cloud::before, .cloud::after { content: ""; position: absolute; border-radius: 50%; background: inherit; }
.cloud::before { left: 0.1em; top: -0.17em; width: 0.36em; height: 0.36em; }
.cloud::after { left: 0.3em; top: -0.3em; width: 0.46em; height: 0.46em; }
.cloud.front { z-index: 1; }
.cloud.back { left: 0.2em; bottom: 0.36em; background: #c9d3de; transform: scale(0.8); }
.cloud.dim { background: #e3e8ee; }
.cloud.dark { background: #b8c0cc; }

.drops { left: 0.26em; bottom: 0.02em; width: 0.06em; height: 0.16em; border-radius: 0.04em; background: #7fc0ff;
  transform: skewX(-18deg); box-shadow: 0.2em 0 0 #7fc0ff, 0.4em 0 0 #7fc0ff; }

.flake { width: 0.22em; height: 0.04em; background: #fff; border-radius: 0.02em; }
.flake::before, .flake::after { content: ""; position: absolute; inset: 0; background: inherit; border-radius: inherit; }
.flake::before { transform: rotate(60deg); }
.flake::after { transform: rotate(-60deg); }
.f1 { left: 0.22em; bottom: 0.08em; }
.f2 { left: 0.56em; bottom: 0.02em; }

.bolt { left: 0.4em; bottom: -0.02em; width: 0.24em; height: 0.36em; background: #ffd23f; z-index: 2;
  clip-path: polygon(45% 0, 100% 0, 62% 42%, 100% 42%, 20% 100%, 40% 54%, 0 54%); }

.mist { left: 0.12em; bottom: 0.06em; width: 0.74em; height: 0.05em; border-radius: 0.03em; background: #eef2f6;
  box-shadow: 0.08em 0.1em 0 #eef2f6; z-index: 2; }
`;

type Hour = { label: string; code: number; day: boolean; temp: number };

/** Up to `count` hours of the forecast from index `from`, every `step`. */
function hoursFrom(hourly: Record<string, any>, from: number, count: number, step: number, now: boolean): Hour[] {
  const times: unknown[] = Array.isArray(hourly.time) ? hourly.time : [];
  const out: Hour[] = [];
  for (let i = from; i < times.length && out.length < count; i += step) {
    const temp = numberAt(hourly.temperature_2m, i);
    if (!Number.isFinite(temp)) continue;
    out.push({
      label: now && out.length === 0 ? "Сейчас" : String(times[i]).slice(11, 13),
      code: numberAt(hourly.weather_code, i),
      day: numberAt(hourly.is_day, i) !== 0,
      temp,
    });
  }
  return out;
}

type Look = { place: string; here: boolean; temp: number; code: number; day: boolean; min: number; max: number; hours: Hour[] };

/** The card's markup: place and temperature, the sky and the range, the hours. */
function card(look: Look): string {
  const arrow = look.here ? `<span class="arrow"></span>` : "";
  const hours = look.hours
    .map(
      (h) =>
        `<div class="hour"><small>${h.label}</small>${icon(h.code, h.day, "small")}<span>${shortDegrees(h.temp)}</span></div>`,
    )
    .join("");
  const condition = Number.isFinite(look.code) ? capital(sky(look.code)) : "";
  return (
    `<div class="w ${skyClass(look.code, look.day)}">` +
    `<div class="top">` +
    `<div class="now"><div class="place"><span class="name">${slova.util.escapeHtml(look.place)}</span>${arrow}</div>` +
    `<div class="temp">${shortDegrees(look.temp)}</div></div>` +
    `<div class="summary"><div class="condition">${icon(look.code, look.day, "big")}<span>${slova.util.escapeHtml(condition)}</span></div>` +
    `<div class="range">В:${shortDegrees(look.max)} Н:${shortDegrees(look.min)}</div></div>` +
    `</div>` +
    (hours ? `<div class="hours">${hours}</div>` : "") +
    `</div>`
  );
}

/** The place to report on: the spoken one, else this Mac's, else the default city. */
async function choosePlace(spoken: string): Promise<{ found: Place } | { answer: SlovaResult }> {
  const unknown = (name: string) => ({
    answer: slova.error(`Не знаю место «${name}». Попробуйте назвать его иначе, например «погода в Берлине».`),
  });
  if (spoken) {
    await slova.status(`Узнаю погоду: ${spoken}`.slice(0, 120));
    const found = await findPlace(spoken);
    return found ? { found } : unknown(spoken);
  }
  const useHere = (await slova.settings.get("here")) === true;
  if (useHere) {
    await slova.status("Узнаю погоду здесь");
    const found = await here();
    if (found) return { found };
  }
  const place = String((await slova.settings.get("place")) ?? "").trim();
  if (!place) {
    return {
      answer: slova.text(
        useHere
          ? "Не удалось узнать, где этот Мак. Скажите город: «погода в Берлине». Или укажите город по умолчанию в настройках плагина."
          : "Скажите город: «погода в Берлине». Или укажите город по умолчанию в настройках плагина.",
      ),
    };
  }
  await slova.status(`Узнаю погоду: ${place}`.slice(0, 120));
  const found = await findPlace(place);
  return found ? { found } : unknown(place);
}

slova.plugin({
  actions: {
    weather: async (args: { query?: string; day?: string }) => {
      const spoken = parsePlace(String(args.query ?? ""));
      const tomorrow = args.day === "tomorrow" || spoken.tomorrow;
      const chosen = await choosePlace(spoken.place);
      if ("answer" in chosen) return chosen.answer;
      const found = chosen.found;

      const answer = await slova.fetch(
        `${FORECAST_URL}?latitude=${found.latitude}&longitude=${found.longitude}` +
          "&current=temperature_2m,weather_code,wind_speed_10m,is_day" +
          "&daily=weather_code,temperature_2m_max,temperature_2m_min" +
          "&hourly=temperature_2m,weather_code,is_day" +
          "&wind_speed_unit=ms&timezone=auto&forecast_days=2",
      );
      if (!answer.ok) throw new Error(`forecast answered ${answer.status}`);
      const body = isRecord(answer.json) ? answer.json : {};
      const daily = isRecord(body.daily) ? body.daily : {};
      const hourly = isRecord(body.hourly) ? body.hourly : {};
      const current = isRecord(body.current) ? body.current : {};
      const times: string[] = Array.isArray(hourly.time) ? hourly.time.map(String) : [];
      const day = tomorrow ? 1 : 0;
      const min = numberAt(daily.temperature_2m_min, day);
      const max = numberAt(daily.temperature_2m_max, day);
      const dayCode = numberAt(daily.weather_code, day);
      if (!Number.isFinite(min) || !Number.isFinite(max)) throw new Error("forecast without daily temperatures");
      const range = `от ${degrees(min)} до ${degrees(max)}`;
      const here = found.here === true;

      if (tomorrow) {
        const skyText = Number.isFinite(dayCode) ? `${sky(dayCode)}, ` : "";
        const text = `${found.name}, завтра: ${skyText}${range}.`;
        // Tomorrow's day: 9, 12, 15, 18 and 21 o'clock.
        const date = Array.isArray(daily.time) ? String(daily.time[1]) : "";
        const start = times.indexOf(`${date}T09:00`);
        const hours = start >= 0 ? hoursFrom(hourly, start, 5, 3, false) : [];
        const html = card({ place: `${found.name}, завтра`, here, temp: max, code: dayCode, day: true, min, max, hours });
        return slova.widget({ html, css: CSS, text });
      }

      const now = Number(current.temperature_2m);
      const code = Number(current.weather_code);
      const wind = Number(current.wind_speed_10m);
      let text = `${found.name}, сегодня: ${range}.`;
      if (Number.isFinite(now)) {
        const parts = [`сейчас ${degrees(now)}`];
        if (Number.isFinite(code)) parts.push(sky(code));
        if (Number.isFinite(wind)) parts.push(`ветер ${Math.round(wind)} м/с`);
        text = `${found.name}: ${parts.join(", ")}; днём ${range}.`;
      }
      // This hour and the five after it.
      const hour = String(current.time ?? "").slice(0, 13);
      const start = hour ? times.findIndex((t) => t.slice(0, 13) === hour) : -1;
      const hours = start >= 0 ? hoursFrom(hourly, start, 6, 1, true) : [];
      const html = card({
        place: found.name,
        here,
        temp: Number.isFinite(now) ? now : max,
        code: Number.isFinite(code) ? code : dayCode,
        day: current.is_day === undefined ? true : Number(current.is_day) !== 0,
        min,
        max,
        hours,
      });
      return slova.widget({ html, css: CSS, text });
    },
  },
});
