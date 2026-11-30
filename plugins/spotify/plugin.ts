/// <reference path="../slova.d.ts" />
// Spotify: play, pause and skip, a song or playlist by name, and music moved
// to a Connect device by a spoken nickname.
//
// - Sign-in: the user pastes their own Client ID into the settings and signs
//   in from the plugin's settings dialog (the host's OAuth: PKCE, loopback
//   redirect). Every Web API request goes through `slova.fetch` with
//   `oauth: true`; the plugin never sees a token.
// - Resume, pause and skip use the Web API first (it reaches any device) and
//   fall back to AppleScript on the Spotify app of this Mac whenever the API
//   can't do it: no Client ID, not signed in, no active device, a free
//   account, or any other refusal (hey-cmd did the same).
// - Search and moving music to another device need the Web API; without it
//   the answer says what to do.
// - Aliases from the settings become runtime phrases in `setup`; each plays
//   its Spotify link.
// - Whatever didn't happen (no sign-in, no device, Premium, nothing found,
//   a bad link, a refusal) is `slova.error` with a Russian sentence that
//   says what to do; what started playing is a text; a question back
//   («На какое устройство…?») is a text too.
//
// Everything that decides (which request for which command, device
// matching, the fallback, link parsing, the texts) is a plain function
// below, so the tests check it without any host API. API is the one place
// with the Web API's address; the tests point it at a local mock.

const API = "https://api.spotify.com/v1";

const SIGN_IN_PLACE = "«Команды» → Spotify → ⚙";
const MAX_PHRASES = 500;
const MAX_PHRASE_LENGTH = 200;
const MAC_TIMEOUT_MS = 8_000;
const CALM_SEARCH = "calm";

type Kind = "track" | "artist" | "album" | "playlist";
type Control = "resume" | "pause" | "next" | "previous";
type Access = "ready" | "no_client_id" | "signed_out";

/** Why the Web API didn't do it. */
type Failure =
  | { kind: "no_client_id" }
  | { kind: "signed_out" }
  | { kind: "auth" }
  | { kind: "premium" }
  | { kind: "no_device" }
  | { kind: "forbidden"; message: string }
  | { kind: "rate" }
  | { kind: "network"; message: string }
  | { kind: "other"; status: number; message: string };

type ApiRequest = { method: "GET" | "PUT" | "POST"; path: string; body?: object };
type Device = { id: string; name: string; type: string; active: boolean };
type Nickname = { names: string[]; device: string };
type DeviceTarget =
  | { kind: "found"; device: Device }
  | { kind: "offline"; name: string }
  | { kind: "many"; names: string[] }
  | { kind: "unknown" };
type Hit = { uri: string; kind: Kind; name: string; by: string };
type MacAnswer = { kind: "ok" } | { kind: "not_running" } | { kind: "error"; message: string };

// ---- text ------------------------------------------------------------------

/** Lower case, «ё» as «е», punctuation and symbols as spaces. */
function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** «a, b; c» → ["a", "b", "c"]. */
function splitList(text: unknown): string[] {
  return String(text ?? "")
    .split(/[,;]/)
    .map((part) => part.trim())
    .filter(Boolean);
}

// ---- requests --------------------------------------------------------------

// PUT and POST always carry a JSON body ({} when there is nothing to say):
// Spotify answers 411 to a player command without a Content-Length.

function controlRequest(command: Control): ApiRequest {
  switch (command) {
    case "resume":
      return { method: "PUT", path: "/me/player/play", body: {} };
    case "pause":
      return { method: "PUT", path: "/me/player/pause", body: {} };
    case "next":
      return { method: "POST", path: "/me/player/next", body: {} };
    case "previous":
      return { method: "POST", path: "/me/player/previous", body: {} };
  }
}

/** Plays a Spotify URI: tracks and episodes as a list, the rest as a context. */
function playUriRequest(uri: string, deviceId?: string): ApiRequest {
  const kind = uri.split(":")[1];
  const body = kind === "track" || kind === "episode" ? { uris: [uri] } : { context_uri: uri };
  const query = deviceId ? `?device_id=${encodeURIComponent(deviceId)}` : "";
  return { method: "PUT", path: `/me/player/play${query}`, body };
}

function devicesRequest(): ApiRequest {
  return { method: "GET", path: "/me/player/devices" };
}

/** Moves playback to the device and plays there. */
function transferRequest(deviceId: string): ApiRequest {
  return { method: "PUT", path: "/me/player", body: { device_ids: [deviceId], play: true } };
}

/** Plain «play on that device»: hey-cmd's fallback when a transfer is refused. */
function playOnRequest(deviceId: string): ApiRequest {
  return { method: "PUT", path: `/me/player/play?device_id=${encodeURIComponent(deviceId)}`, body: {} };
}

function searchRequest(query: string, kind?: Kind): ApiRequest {
  const types = kind ?? "artist,track,playlist";
  return {
    method: "GET",
    path: `/search?q=${encodeURIComponent(query)}&type=${types}&limit=5`,
  };
}

// ---- answers ---------------------------------------------------------------

/** What a refused Web API answer means. */
function apiFailure(status: number, json: unknown): Failure {
  const error = (json as any)?.error;
  const reason = typeof error?.reason === "string" ? error.reason : "";
  const message = typeof error?.message === "string" ? error.message : typeof error === "string" ? error : "";
  if (status === 401) return { kind: "auth" };
  if (reason === "PREMIUM_REQUIRED" || /premium/i.test(message)) return { kind: "premium" };
  if (reason === "NO_ACTIVE_DEVICE" || (status === 404 && /device/i.test(message))) return { kind: "no_device" };
  if (status === 403) return { kind: "forbidden", message };
  if (status === 429) return { kind: "rate" };
  return { kind: "other", status, message };
}

/**
 * What a rejected `slova.fetch` means: the host refuses with "not signed
 * in" before sending anything, and with "… sign in again" when the
 * sign-in expired and couldn't be refreshed; anything else is the network.
 */
function rejectionFailure(message: string): Failure {
  if (/not signed in/i.test(message)) return { kind: "signed_out" };
  if (/sign in again/i.test(message)) return { kind: "auth" };
  return { kind: "network", message };
}

/** The Connect devices that can be controlled (restricted ones have no say). */
function parseDevices(json: unknown): Device[] {
  const list = (json as any)?.devices;
  if (!Array.isArray(list)) return [];
  return list.flatMap((raw: any) => {
    if (!raw || typeof raw.id !== "string" || !raw.id || typeof raw.name !== "string") return [];
    if (raw.is_restricted === true) return [];
    return [{ id: raw.id, name: raw.name, type: typeof raw.type === "string" ? raw.type : "", active: raw.is_active === true }];
  });
}

const LINK_KINDS = "track|album|playlist|artist|episode|show";
const URI = new RegExp(`^spotify:(${LINK_KINDS}):([A-Za-z0-9]+)$`);

/**
 * A Spotify URI from what the user pasted: `spotify:playlist:…`, an
 * open.spotify.com link (with or without `intl-xx/` and `?si=…`), or the
 * old `spotify:user:…:playlist:…`. `null` for anything else.
 */
function parseSpotifyLink(text: unknown): string | null {
  const value = String(text ?? "").trim();
  if (URI.test(value)) return value;
  const old = value.match(/^spotify:user:[^:]+:playlist:([A-Za-z0-9]+)$/);
  if (old) return `spotify:playlist:${old[1]}`;
  const link = value.match(
    new RegExp(`^(?:https?://)?open\\.spotify\\.com/(?:intl-[a-z-]+/)?(?:embed/)?(${LINK_KINDS})/([A-Za-z0-9]+)(?:[?#/].*)?$`, "i"),
  );
  return link ? `spotify:${link[1].toLowerCase()}:${link[2]}` : null;
}

/** The search hit to play: a close name first, then Spotify's own order. */
function pickSearchResult(json: unknown, query: string, kind?: Kind): Hit | null {
  const kinds: Kind[] = kind ? [kind] : ["artist", "track", "playlist"];
  const hits: Hit[] = [];
  for (const k of kinds) {
    const items = (json as any)?.[`${k}s`]?.items;
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (!item || typeof item.uri !== "string" || !URI.test(item.uri) || typeof item.name !== "string") continue;
      const by =
        Array.isArray(item.artists) && item.artists[0]?.name
          ? String(item.artists[0].name)
          : typeof item.owner?.display_name === "string"
            ? item.owner.display_name
            : "";
      hits.push({ uri: item.uri, kind: k, name: item.name, by });
    }
  }
  if (!hits.length) return null;
  const wanted = normalize(query);
  const exact = hits.find((hit) => normalize(hit.name) === wanted);
  if (exact) return exact;
  // Without a kind, an artist counts only when its name is what was said:
  // «включи Yesterday» means the song, not an artist that merely contains it.
  if (!kind) return hits.find((hit) => hit.kind !== "artist") ?? hits[0];
  return hits[0];
}

/** The card's text for what started playing. */
function playingText(pick: Hit): string {
  return pick.by && pick.kind !== "artist" ? `Включаю: ${pick.name} — ${pick.by}` : `Включаю: ${pick.name}`;
}

// ---- devices (hey-cmd's matching) -----------------------------------------

function words(text: string): string[] {
  return normalize(text)
    .split(" ")
    .filter((w) => w.length > 2);
}

/** Same word up to an inflected ending of at most two letters («колонке» = «колонка»). */
function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  const shorter = Math.min(a.length, b.length);
  if (shorter < 3) return false;
  let common = 0;
  while (common < shorter && a[common] === b[common]) common++;
  return common >= Math.max(3, Math.max(a.length, b.length) - 2);
}

/** How well `query` names `name`: 0 = not at all; one side's words must all be in the other. */
function nameScore(query: string, name: string): number {
  if (!normalize(query) || !normalize(name)) return 0;
  if (normalize(query) === normalize(name)) return 1000;
  const q = words(query);
  const n = words(name);
  if (!q.length || !n.length) return 0;
  const qInN = q.every((x) => n.some((y) => sameWord(x, y)));
  const nInQ = n.every((y) => q.some((x) => sameWord(x, y)));
  if (!qInN && !nInQ) return 0;
  return q.filter((x) => n.some((y) => sameWord(x, y))).length;
}

function best<T>(items: T[], score: (item: T) => number): T[] {
  let top = 0;
  let out: T[] = [];
  for (const item of items) {
    const s = score(item);
    if (s === 0 || s < top) continue;
    if (s > top) {
      top = s;
      out = [];
    }
    out.push(item);
  }
  return out;
}

/** Spoken kinds of device → Spotify's device types. */
const DEVICE_KINDS: [string[], string[]][] = [
  [["телефон", "смартфон", "айфон", "phone", "smartphone", "iphone"], ["Smartphone"]],
  [["колонка", "колонку", "динамик", "speaker"], ["Speaker", "AVR", "CastAudio", "AudioDongle"]],
  [["компьютер", "ноутбук", "макбук", "computer", "laptop", "macbook"], ["Computer"]],
  [["телевизор", "television"], ["TV", "CastVideo", "STB"]],
  [["планшет", "айпад", "tablet", "ipad"], ["Tablet"]],
];

/** The nickname rows from the settings, without empty ones. */
function parseNicknames(rows: unknown): Nickname[] {
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row: any) => {
    const names = splitList(row?.names);
    const device = String(row?.device ?? "").trim();
    return names.length && device ? [{ names, device }] : [];
  });
}

/**
 * Which device the speaker meant, the way hey-cmd did: a nickname from the
 * settings first, then the device's own Spotify name, inflections allowed
 * («на колонке» = «колонка»). Added here: a kind of device («телефон») when
 * exactly one online device is of that kind.
 */
function findDevice(devices: Device[], spoken: string, nicknames: Nickname[]): DeviceTarget {
  const rows = best(nicknames, (row) => Math.max(...row.names.map((name) => nameScore(spoken, name))));
  const targets = [...new Set(rows.map((row) => normalize(row.device)))];
  if (targets.length > 1) return { kind: "many", names: rows.map((row) => row.names[0]) };
  if (rows.length) {
    const row = rows[0];
    const device = devices.find((d) => d.id === row.device || normalize(d.name) === normalize(row.device));
    const said = best(row.names, (name) => nameScore(spoken, name))[0] ?? row.names[0];
    return device ? { kind: "found", device } : { kind: "offline", name: said };
  }

  const named = best(devices, (d) => nameScore(spoken, d.name));
  if (named.length === 1) return { kind: "found", device: named[0] };
  if (named.length > 1) return { kind: "many", names: named.map((d) => d.name) };

  const said = words(spoken);
  const types = DEVICE_KINDS.filter(([spokenKinds]) => said.some((w) => spokenKinds.some((k) => sameWord(w, k)))).flatMap(
    ([, deviceTypes]) => deviceTypes,
  );
  if (!types.length) return { kind: "unknown" };
  const ofType = devices.filter((d) => types.includes(d.type));
  if (ofType.length === 1) return { kind: "found", device: ofType[0] };
  if (ofType.length > 1) return { kind: "many", names: ofType.map((d) => d.name) };
  return { kind: "unknown" };
}

// ---- the fallback ----------------------------------------------------------

/** Who acts first: the Web API when it can, else the Mac app. */
function firstStep(access: Access): "api" | "mac" {
  return access === "ready" ? "api" : "mac";
}

/** The failure that stands for not being able to use the API at all. */
function accessFailure(access: Access): Failure | null {
  return access === "ready" ? null : { kind: access };
}

/**
 * After the Web API refused a resume, pause, skip or a play of a link:
 * the Mac app gets every one of these (hey-cmd: any failure falls back).
 */
function fallsBackToMac(_failure: Failure): boolean {
  return true;
}

function macScript(command: Control, uri?: string): string {
  if (command === "resume") {
    if (uri && !URI.test(uri)) throw new Error(`not a Spotify URI: ${uri}`);
    const play = uri ? `play track "${uri}"` : "play";
    return [
      `if application "Spotify" is running then`,
      `  tell application "Spotify" to ${play}`,
      `else`,
      `  tell application "Spotify" to launch`,
      `  delay 1.5`,
      `  tell application "Spotify" to ${play}`,
      `end if`,
      `return "ok"`,
    ].join("\n");
  }
  const verb = command === "pause" ? "pause" : command === "next" ? "next track" : "previous track";
  return [
    `if application "Spotify" is running then`,
    `  tell application "Spotify" to ${verb}`,
    `  return "ok"`,
    `end if`,
    `return "not running"`,
  ].join("\n");
}

function macAnswer(output: string): MacAnswer {
  return output.trim() === "not running" ? { kind: "not_running" } : { kind: "ok" };
}

// ---- texts -----------------------------------------------------------------

/** What to do so the Web API works, for a failure that says why it didn't. */
function fixText(failure: Failure): string {
  switch (failure.kind) {
    case "no_client_id":
      return `Укажите Client ID своего приложения Spotify в настройках плагина (${SIGN_IN_PLACE}) и войдите.`;
    case "signed_out":
      return `Войдите в Spotify в настройках плагина (${SIGN_IN_PLACE} → «Войти»).`;
    case "auth":
      return `Вход в Spotify больше не действует: войдите снова (${SIGN_IN_PLACE} → «Войти»).`;
    case "premium":
      return "Spotify разрешает управлять музыкой по сети только с Premium.";
    case "no_device":
      return "Spotify сейчас нигде не открыт: включите его на телефоне, колонке или этом Mac.";
    case "forbidden":
      return "Spotify отказал. Проверьте, что ваш аккаунт добавлен в приложение на developer.spotify.com (раздел User Management).";
    case "rate":
      return "Spotify просит подождать: слишком много запросов. Попробуйте через минуту.";
    case "network":
      return "Spotify не ответил. Проверьте интернет.";
    case "other":
      return `Spotify ответил ошибкой ${failure.status}. Попробуйте ещё раз.`;
  }
}

/** The answer when the Mac app had nothing to act on after the API failed. */
function notRunningText(failure: Failure | null): string {
  if (!failure || failure.kind === "no_device") return "Музыка нигде не играет: Spotify не открыт ни на одном устройстве.";
  return `Spotify на этом Mac не запущен. ${fixText(failure)}`;
}

/** The answer when AppleScript itself failed. */
function macFailedText(failure: Failure | null): string {
  const base = "Не получилось управлять приложением Spotify на этом Mac.";
  return failure ? `${base} ${fixText(failure)}` : base;
}

function deviceText(target: DeviceTarget, spoken: string): string | null {
  switch (target.kind) {
    case "found":
      return null;
    case "offline":
      return `Устройство «${target.name}» сейчас не в сети: откройте на нём Spotify.`;
    case "many":
      return `«${spoken}» похоже на несколько устройств: ${target.names.map((n) => `«${n}»`).join(", ")}. Скажите точнее.`;
    case "unknown":
      return `Не нашёл устройство «${spoken}». Откройте на нём Spotify или дайте ему имя в настройках плагина.`;
  }
}

/** The aliases of the settings as runtime phrases that play their link. */
function aliasPhrases(rows: unknown): SlovaRuntimePhrase[] {
  if (!Array.isArray(rows)) return [];
  const out: SlovaRuntimePhrase[] = [];
  const seen = new Set<string>();
  for (const row of rows as any[]) {
    const link = String(row?.link ?? "").trim();
    if (!link) continue;
    for (const raw of splitList(row?.phrases)) {
      // Braces would make a slot; the matcher ignores the rest of punctuation.
      const phrase = raw.replace(/[{}]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_PHRASE_LENGTH);
      const key = normalize(phrase);
      if (!key || seen.has(key) || out.length >= MAX_PHRASES) continue;
      seen.add(key);
      out.push({ phrase, action: "play_music", args: { uri: link }, lang: /[а-яё]/i.test(phrase) ? "ru" : "en" });
    }
  }
  return out;
}

// ---- host ------------------------------------------------------------------

type ApiResult = { ok: true; json: unknown } | { ok: false; failure: Failure };

async function access(): Promise<Access> {
  const clientId = String((await slova.settings.get("clientId")) ?? "").trim();
  if (!clientId) return "no_client_id";
  return (await slova.oauth.signedIn()) ? "ready" : "signed_out";
}

async function api(request: ApiRequest): Promise<ApiResult> {
  let answer: SlovaFetchResponse;
  try {
    answer = await slova.fetch(API + request.path, {
      method: request.method,
      oauth: true,
      ...(request.body === undefined ? {} : { body: request.body }),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await slova.log(`${request.method} ${request.path.split("?")[0]} failed: ${message}`);
    return { ok: false, failure: rejectionFailure(message) };
  }
  if (answer.ok) return { ok: true, json: answer.json ?? null };
  const failure = apiFailure(answer.status, answer.json);
  await slova.log(`${request.method} ${request.path.split("?")[0]}: ${answer.status} ${failure.kind}`);
  return { ok: false, failure };
}

async function mac(command: Control, uri?: string): Promise<MacAnswer> {
  try {
    return macAnswer(await slova.applescript(macScript(command, uri), { timeoutMs: MAC_TIMEOUT_MS }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await slova.log(`AppleScript ${command} failed: ${message}`);
    return { kind: "error", message };
  }
}

/**
 * Resume, pause, skip or a link: the Web API first when signed in, the Mac
 * app when the API can't, and a text that says what to do when neither did.
 */
async function control(command: Control, request: ApiRequest, uri?: string): Promise<string | null> {
  const how = await access();
  let failure = accessFailure(how);
  if (firstStep(how) === "api") {
    const done = await api(request);
    if (done.ok) return null;
    failure = done.failure;
    if (!fallsBackToMac(failure)) return fixText(failure);
  }
  const answer = await mac(command, uri);
  if (answer.kind === "ok") return null;
  if (answer.kind === "not_running") return notRunningText(failure);
  return macFailedText(failure);
}

/** `null` (it worked) as done, anything else as the error to show. */
function result(text: string | null): SlovaResult {
  return text === null ? slova.done() : slova.error(text);
}

async function playUri(uri: string): Promise<string | null> {
  return control("resume", playUriRequest(uri), uri);
}

/** Search needs the Web API: no fallback. */
async function searchAndPlay(query: string, kind?: Kind): Promise<SlovaResult> {
  const how = await access();
  const blocked = accessFailure(how);
  if (blocked) return slova.error(`Чтобы включать музыку по названию, нужен вход в Spotify. ${fixText(blocked)}`);
  await slova.status(`Ищу в Spotify: «${query}»…`);
  const found = await api(searchRequest(query, kind));
  if (!found.ok) return slova.error(fixText(found.failure));
  const pick = pickSearchResult(found.json, query, kind);
  if (!pick) return slova.error(`Не нашёл в Spotify «${query}».`);
  await slova.log(`search "${query}" (${kind ?? "any"}) → ${pick.kind} ${pick.uri}`);
  const failed = await playUri(pick.uri);
  return failed === null ? slova.text(playingText(pick)) : slova.error(failed);
}

slova.plugin({
  setup: async () => {
    const phrases = aliasPhrases(await slova.settings.get("music_aliases"));
    await slova.phrases.set(phrases);
  },
  actions: {
    play_music: async (args: { query?: string; kind?: Kind; mood?: string; uri?: string }) => {
      if (args.uri !== undefined) {
        const uri = parseSpotifyLink(args.uri);
        if (!uri) {
          return slova.error(
            `Ссылка «${String(args.uri).slice(0, 60)}» в настройках плагина не похожа на ссылку Spotify. Скопируйте её в Spotify: «Поделиться» → «Скопировать ссылку».`,
          );
        }
        return result(await playUri(uri));
      }
      if (args.mood === "calm") {
        const calm = String((await slova.settings.get("calm")) ?? "").trim();
        const uri = parseSpotifyLink(calm);
        return uri ? result(await playUri(uri)) : searchAndPlay(calm || CALM_SEARCH, "playlist");
      }
      const query = String(args.query ?? "").trim();
      if (query) return searchAndPlay(query, args.kind);
      return result(await control("resume", controlRequest("resume")));
    },
    pause_music: async () => result(await control("pause", controlRequest("pause"))),
    next_track: async () => result(await control("next", controlRequest("next"))),
    previous_track: async () => result(await control("previous", controlRequest("previous"))),
    play_on_device: async (args: { query?: string }) => {
      const spoken = String(args.query ?? "").trim();
      // A question back, not a failure.
      if (!spoken) return slova.text("На какое устройство перенести музыку?");
      const blocked = accessFailure(await access());
      if (blocked) return slova.error(`Чтобы переносить музыку на другое устройство, нужен вход в Spotify. ${fixText(blocked)}`);

      await slova.status(`Ищу устройство «${spoken}»…`);
      const listed = await api(devicesRequest());
      if (!listed.ok) return slova.error(fixText(listed.failure));
      const devices = parseDevices(listed.json);
      const target = findDevice(devices, spoken, parseNicknames(await slova.settings.get("devices")));
      if (target.kind !== "found") return slova.error(deviceText(target, spoken) ?? "");

      await slova.status(`Переношу музыку на «${target.device.name}»…`);
      await slova.log(`play on ${target.device.type} ${target.device.id}`);
      const moved = await api(transferRequest(target.device.id));
      if (moved.ok) return slova.done();
      if (moved.failure.kind === "premium" || moved.failure.kind === "auth") return slova.error(fixText(moved.failure));
      // With no playback history Spotify refuses the transfer: plain play there.
      const played = await api(playOnRequest(target.device.id));
      return played.ok ? slova.done() : slova.error(fixText(played.failure));
    },
  },
});
