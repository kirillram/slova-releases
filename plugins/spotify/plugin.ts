/// <reference path="../slova.d.ts" />
// Spotify: play, pause and skip, a song or playlist by name or from the
// user's saved list, and music moved to a Connect device by a spoken
// nickname. What plays afterwards is shown as a player card.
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
// - The player card: after a command the plugin reads what plays (the Web
//   API's player, or the Mac app in the same AppleScript) and answers with
//   a widget: the cover, the song, the artist and previous / play or pause /
//   next buttons, each running this plugin's own action. Only a player that
//   shows the command's change becomes a card, and reads start only in an
//   action's first seconds; otherwise the answer is what it was before the
//   card (done, or «Включаю: …»).
// - Saved music: a settings list of Spotify links (or bare playlist IDs)
//   with the names the user calls them. «включи плейлист любимый» plays the
//   saved one before any search; «включи спокойную музыку» plays the one
//   named «спокойная», else a search for a calm playlist. Entries saved by
//   1.x as whole phrases («включи любимый плейлист») stay phrases (setup).
// - Whatever didn't happen is `slova.error` with a Russian sentence that
//   says what to do, or `slova.needsSetup` when the way out is the Client
//   ID or the sign-in; a question back («На какое устройство…?») is a text.
//
// Everything that decides (which request for which command, device
// matching, the fallback, link parsing, the card, the texts) is a plain
// function below, so the tests check it without any host API. API is the
// one place with the Web API's address; the tests point it at a local mock.

const API = "https://api.spotify.com/v1";

const SIGN_IN_PLACE = "«Команды» → Spotify → ⚙";
const MAC_TIMEOUT_MS = 8_000;
const CALM_SEARCH = "calm";
const CALM_NAMES = ["спокойная", "calm"];
/** Reads of the player after a command, until it shows the change. */
const PLAYER_READS = 6;
/**
 * Reading the player is optional, so it may only start in the first 4 s of
 * an action: a read takes at most 10 s (the host's fetch limit), and the
 * action must end within 15 s, so a slow Spotify costs the card, never the
 * command that already worked.
 */
const READ_WINDOW_MS = 4_000;
/** Splits the Mac app's answer: no song, artist or album name holds it. */
const FIELD = "\u001f";

/** Until when this action may start reading the player (one action runs at a time). */
let readsUntil = 0;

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
  | { kind: "scope" }
  | { kind: "forbidden"; message: string }
  | { kind: "rate" }
  | { kind: "network"; message: string }
  | { kind: "other"; status: number; message: string };

type ApiRequest = { method: "GET" | "PUT" | "POST" | "DELETE"; path: string; body?: object };
type Device = { id: string; name: string; type: string; active: boolean };
type Nickname = { names: string[]; device: string };
type DeviceTarget =
  | { kind: "found"; device: Device }
  | { kind: "offline"; name: string }
  | { kind: "many"; names: string[] }
  | { kind: "unknown" };
type Hit = { uri: string; kind: Kind; name: string; by: string };

/** What plays: the song (or episode), where, and whether it plays; `progress` in ms when Spotify says. */
type Track = { name: string; by: string; cover: string; uri: string; album: string; duration?: number };
type Player = {
  playing: boolean;
  track: Track | null;
  device: string;
  deviceId: string;
  context: string;
  progress: number | null;
  /** The Web API's shuffle and repeat; left out when unknown (the Mac app). */
  shuffle?: boolean;
  repeat?: Repeat;
  /** The device's volume, 0–100; left out when unknown. */
  volume?: number;
};
/**
 * The change a command makes, to know when the player shows it. `from` is
 * the player before the command, read alongside it; `null` when unknown.
 */
type Wanted =
  | { kind: "playing"; playing: boolean }
  | { kind: "moved"; from: Player | null }
  | { kind: "uri"; uri: string; from: Player | null }
  | { kind: "device"; id: string }
  | { kind: "shuffle"; on: boolean }
  | { kind: "repeat"; mode: Repeat };

type MacAnswer = { kind: "ok"; player: Player | null } | { kind: "not_running" } | { kind: "error"; message: string };
/** A command's end: it worked (with the player when it could be read), or the text to show. */
type Attempt = { ok: true; player: Player | null } | { ok: false; text: string; setup: boolean };
/** A row of the saved music: its names as word lists, and its link. */
type Saved = { label: string; names: string[][]; link: string; uri: string | null; phrases: string[] };
type SavedMatch = { kind: "found"; row: Saved } | { kind: "many"; labels: string[] } | null;

// ---- text ------------------------------------------------------------------

/** Legacy music names: apostrophes/marks split words, unlike slova.util.normalize. */
function normalizeMusicWords(text: string): string {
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

function escapeHtmlNumericEntities(text: string): string {
  // Keep the player's existing numeric-entity representation (also used in data-args).
  const numeric: Record<string, string> = {
    "&amp;": "&#38;", "&lt;": "&#60;", "&gt;": "&#62;", "&quot;": "&#34;",
  };
  return slova.util.escapeHtml(text).replace(/&(amp|lt|gt|quot);/g, (entity) => numeric[entity]);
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

/** What plays now, where, and whether it plays (204 when nothing does). */
function playerRequest(): ApiRequest {
  return { method: "GET", path: "/me/player?additional_types=episode" };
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

/** Shuffle on or off. */
function shuffleRequest(on: boolean): ApiRequest {
  return { method: "PUT", path: `/me/player/shuffle?state=${on}` };
}

/** Repeat off, the playlist (`context`) or the song (`track`). */
function repeatRequest(mode: Repeat): ApiRequest {
  return { method: "PUT", path: `/me/player/repeat?state=${mode}` };
}

/** Whether the song is in the user's library (liked): answers `[true]` or `[false]`. */
function likedRequest(uri: string): ApiRequest {
  return { method: "GET", path: `/me/library/contains?uris=${encodeURIComponent(uri)}` };
}

/** Likes (saves) the song, or takes the like back. */
function likeRequest(uri: string, like: boolean): ApiRequest {
  const path = `/me/library?uris=${encodeURIComponent(uri)}`;
  return like ? { method: "PUT", path, body: {} } : { method: "DELETE", path };
}

/** The Spotify app on this Mac opens `uri` (checked against URI first) and comes to the front. */
function openScript(uri: string): string {
  if (!URI.test(uri)) throw new Error(`not a Spotify URI: ${uri}`);
  return [`open location "${uri}"`, `tell application "Spotify" to activate`, `return "ok"`].join("\n");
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
  // A sign-in from before the plugin asked for the library permissions.
  if (status === 403 && /scope/i.test(message)) return { kind: "scope" };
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
  const wanted = normalizeMusicWords(query);
  const exact = hits.find((hit) => normalizeMusicWords(hit.name) === wanted);
  if (exact) return exact;
  // Without a kind, an artist counts only when its name is what was said:
  // «включи Yesterday» means the song, not an artist that merely contains it.
  if (!kind) return hits.find((hit) => hit.kind !== "artist") ?? hits[0];
  return hits[0];
}

/** The answer's text for what started playing. */
function playingText(pick: Hit): string {
  return pick.by && pick.kind !== "artist" ? `Включаю: ${pick.name} — ${pick.by}` : `Включаю: ${pick.name}`;
}

// ---- the player ------------------------------------------------------------

/** A cover the card may show: Spotify's image host only, which the manifest's `fetch` lists. */
function isCover(url: unknown): url is string {
  return typeof url === "string" && /^https:\/\/i\.scdn\.co\/image\/[A-Za-z0-9]+$/.test(url);
}

/** The smallest cover at least 160 px wide (the card shows it at 136), else the largest. */
function pickCover(images: unknown): string {
  if (!Array.isArray(images)) return "";
  const width = (image: any) => (Number.isFinite(image?.width) ? Number(image.width) : 0);
  const usable = images.filter((image: any) => isCover(image?.url));
  if (!usable.length) return "";
  const sharp = usable.filter((image) => width(image) >= 160).sort((a, b) => width(a) - width(b));
  const pick = sharp[0] ?? [...usable].sort((a, b) => width(b) - width(a))[0];
  return pick.url;
}

/** The Web API's player (`GET /me/player`); `null` when nothing plays anywhere. */
function parsePlayer(json: unknown): Player | null {
  const raw = json as any;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const item = raw.item;
  let track: Track | null = null;
  if (item && typeof item.name === "string" && item.name) {
    const artists = Array.isArray(item.artists) ? item.artists.map((a: any) => text(a?.name)).filter(Boolean) : [];
    // An episode has its show instead of artists and an album.
    const show = item.show && typeof item.show === "object" ? item.show : null;
    track = {
      name: item.name,
      by: artists.length ? artists.join(", ") : text(show?.name),
      cover: pickCover(item.album?.images ?? item.images ?? show?.images),
      uri: text(item.uri),
      album: text(item.album?.uri),
      duration: Number.isFinite(item.duration_ms) ? Number(item.duration_ms) : undefined,
    };
  }
  return {
    playing: raw.is_playing === true,
    track,
    device: text(raw.device?.name),
    deviceId: text(raw.device?.id),
    context: text(raw.context?.uri),
    progress: Number.isFinite(raw.progress_ms) ? Number(raw.progress_ms) : null,
    shuffle: typeof raw.shuffle_state === "boolean" ? raw.shuffle_state : undefined,
    repeat: ["off", "context", "track"].includes(raw.repeat_state) ? raw.repeat_state : undefined,
    volume: Number.isFinite(raw.device?.volume_percent) ? Number(raw.device.volume_percent) : undefined,
  };
}

/** The player is past `from`: another song, or the same one from its start («назад» late in a song). */
function movedOn(from: Player, player: Player): boolean {
  if (!from.track || !player.track) return false;
  if (player.track.uri !== from.track.uri) return true;
  return from.progress !== null && player.progress !== null && player.progress < from.progress;
}

/** Whether `player` plays `uri`: that song, or from that playlist, album or artist. */
function playsUri(uri: string, player: Player): boolean {
  const kind = uri.split(":")[1];
  return kind === "track" || kind === "episode" ? player.track?.uri === uri : player.context === uri;
}

/** Whether the player shows the change a command asked for, and nothing older. */
function showsChange(wanted: Wanted, player: Player): boolean {
  switch (wanted.kind) {
    case "playing":
      return player.track !== null && player.playing === wanted.playing;
    case "moved":
      // Without the player from before, a skip can't be told from a stale read.
      return wanted.from !== null && movedOn(wanted.from, player);
    case "uri": {
      if (!player.playing || !playsUri(wanted.uri, player)) return false;
      // Asked for what already played: it starts again, which must show.
      const from = wanted.from;
      return !from || !playsUri(wanted.uri, from) || movedOn(from, player);
    }
    case "device":
      return player.track !== null && player.playing && player.deviceId === wanted.id;
    case "shuffle":
      return player.track !== null && player.shuffle === wanted.on;
    case "repeat":
      return player.track !== null && player.repeat === wanted.mode;
  }
}

/**
 * What a click on the cover opens in the Spotify app: the playlist, album
 * or artist the song plays from, else the song's album, else the song.
 */
function openUri(player: Player & { track: Track }): string | null {
  const from = player.context.split(":")[1];
  if (URI.test(player.context) && ["playlist", "album", "artist", "show"].includes(from)) return player.context;
  if (URI.test(player.track.album)) return player.track.album;
  return URI.test(player.track.uri) ? player.track.uri : null;
}

/** A `data-args` attribute's value: JSON, escaped for the attribute. */
function argsAttr(args: object): string {
  return escapeHtmlNumericEntities(JSON.stringify(args));
}

/** The card's icons: SVG masks (24×24, drawn by stroke), painted in the button's colour. */
const ICONS: Record<string, string> = {
  shuffle: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjMDAwIiBzdHJva2Utd2lkdGg9IjIiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCI+PHBhdGggZD0ibTE4IDE0IDQgNC00IDQiLz48cGF0aCBkPSJtMTggMiA0IDQtNCA0Ii8+PHBhdGggZD0iTTIgMThoMS45NzNhNCA0IDAgMCAwIDMuMy0xLjdsNS40NTQtOC42YTQgNCAwIDAgMSAzLjMtMS43SDIyIi8+PHBhdGggZD0iTTIgNmgxLjk3MmE0IDQgMCAwIDEgMy42IDIuMiIvPjxwYXRoIGQ9Ik0yMiAxOGgtNi4wNDFhNCA0IDAgMCAxLTMuMy0xLjhsLS4zNTktLjQ1Ii8+PC9zdmc+",
  repeat: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjMDAwIiBzdHJva2Utd2lkdGg9IjIiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCI+PHBhdGggZD0ibTE3IDIgNCA0LTQgNCIvPjxwYXRoIGQ9Ik0zIDExdi0xYTQgNCAwIDAgMSA0LTRoMTQiLz48cGF0aCBkPSJtNyAyMi00LTQgNC00Ii8+PHBhdGggZD0iTTIxIDEzdjFhNCA0IDAgMCAxLTQgNEgzIi8+PC9zdmc+",
  repeatOne: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjMDAwIiBzdHJva2Utd2lkdGg9IjIiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCI+PHBhdGggZD0ibTE3IDIgNCA0LTQgNCIvPjxwYXRoIGQ9Ik0zIDExdi0xYTQgNCAwIDAgMSA0LTRoMTQiLz48cGF0aCBkPSJtNyAyMi00LTQgNC00Ii8+PHBhdGggZD0iTTIxIDEzdjFhNCA0IDAgMCAxLTQgNEgzIi8+PHBhdGggZD0iTTExIDEwaDF2NCIvPjwvc3ZnPg==",
  speaker: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjMDAwIiBzdHJva2Utd2lkdGg9IjIiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCI+PHBhdGggZD0iTTExIDQuNzAyYS43MDUuNzA1IDAgMCAwLTEuMjAzLS40OThMNi40MTMgNy41ODdBMS40IDEuNCAwIDAgMSA1LjQxNiA4SDNhMSAxIDAgMCAwLTEgMXY2YTEgMSAwIDAgMCAxIDFoMi40MTZhMS40IDEuNCAwIDAgMSAuOTk3LjQxM2wzLjM4MyAzLjM4NEEuNzA1LjcwNSAwIDAgMCAxMSAxOS4yOTh6Ii8+PHBhdGggZD0iTTE2IDlhNSA1IDAgMCAxIDAgNiIvPjwvc3ZnPg==",
  add: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjMDAwIiBzdHJva2Utd2lkdGg9IjEuNyIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIj48Y2lyY2xlIGN4PSIxMiIgY3k9IjEyIiByPSI5LjUiLz48cGF0aCBkPSJNMTIgOHY4TTggMTJoOCIvPjwvc3ZnPg==",
  check: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjMDAwIiBzdHJva2Utd2lkdGg9IjIuNiIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIj48cGF0aCBkPSJNNS41IDEyLjVsNC4yIDQuMkwxOC41IDcuOCIvPjwvc3ZnPg==",
};

/** Where the song is in the Spotify app's modes: shuffle, and repeat off / the playlist / the song. */
type Repeat = "off" | "context" | "track";
const NEXT_REPEAT: Record<Repeat, Repeat> = { off: "context", context: "track", track: "off" };

/** A button that runs `action`; `icon` is a class of PLAYER_CSS. */
function button(action: string, icon: string, args?: object, extra = ""): string {
  const data = args ? ` data-args="${argsAttr(args)}"` : "";
  return `<button class="b${extra}" data-action="${action}"${data}><span class="i ${icon}"></span></button>`;
}

/** `seconds` as the Spotify app writes a time: 3:07. */
function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * The player as a card, laid out like Spotify's own: the cover (a click
 * opens it in the Spotify app), where it plays, song and artist on top; under them the volume, shuffle, previous,
 * pause-or-play, next, repeat and like buttons, and under them the
 * song's progress: a slider Slova moves on its own while it plays, which
 * seeks when clicked or dragged. The like button shows when `liked` is
 * known (`null`: not signed in, or it couldn't be read). `note` replaces
 * the state line. `volume`: the volume slider is open over the card, above
 * its button.
 */
function playerCard(player: Player & { track: Track }, text?: string, liked: boolean | null = null, note?: string, volume = false): SlovaWidget {
  const track = player.track;
  const stateText = note ?? [player.playing ? "Играет" : "Пауза", player.device].filter(Boolean).join(" · ");
  const state = `<div class="state${note ? " note" : ""}">${escapeHtmlNumericEntities(stateText)}</div>`;
  const cover = track.cover ? `<img src="${escapeHtmlNumericEntities(track.cover)}" alt="">` : "";
  const open = openUri(player);
  const art = open
    ? `<button class="art" data-action="open_in_spotify" data-args="${argsAttr({ uri: open })}">${cover}</button>`
    : `<div class="art">${cover}</div>`;
  const isTrack = /^spotify:track:[A-Za-z0-9]+$/.test(track.uri);
  const like =
    liked === null || !isTrack
      ? `<span class="b"></span>`
      : `<button class="b like${liked ? " on" : ""}" data-action="like_track" data-args="${argsAttr({ uri: track.uri, like: !liked })}">` +
        `<span class="i ${liked ? "saved" : "add"}"></span></button>`;
  const shuffle = player.shuffle === true;
  const repeat: Repeat = player.repeat === "context" || player.repeat === "track" ? player.repeat : "off";
  const main = player.playing ? button("pause_music", "pause", undefined, " main") : button("play_music", "play", undefined, " main");
  const slider = volume
    ? // A click anywhere else on the card closes it.
      `<button class="shade" data-action="show_player"></button>` +
      `<div class="vol"><div class="vbar" data-slider="percent" data-action="spotify_volume" data-args="${argsAttr({ slider: true })}" data-vertical ` +
      `data-min="0" data-max="100" data-step="1" data-value="${player.volume ?? 50}"><span class="fill"></span><span class="vknob"></span></div></div>`
    : "";
  const length = track.duration ? Math.round(track.duration / 1000) : 0;
  const at = player.progress === null ? null : Math.min(length, Math.round(player.progress / 1000));
  const progress =
    length > 0 && at !== null
      ? `<div class="prog"><span class="t now"></span>` +
        `<div class="bar" data-slider="seconds" data-action="seek_track" data-min="0" data-max="${length}" data-step="1" ` +
        `data-value="${at}" data-rate="${player.playing ? 1 : 0}"><span class="fill"></span><span class="knob"></span></div>` +
        `<span class="t">${clock(length)}</span></div>`
      : "";
  const html =
    `<div class="p${player.playing ? "" : " paused"}">` +
    `<div class="top">` +
    art +
    `<div class="meta">` +
    state +
    `<div class="title">${escapeHtmlNumericEntities(track.name)}</div>` +
    (track.by ? `<div class="by">${escapeHtmlNumericEntities(track.by)}</div>` : "") +
    `</div>` +
    `</div>` +
    `<div class="controls">` +
    (volume ? button("show_player", "volume", undefined, " open") : button("show_player", "volume", { volume: true })) +
    button("set_shuffle", "shuffle", { on: !shuffle }, shuffle ? " on" : "") +
    button("previous_track", "prev") +
    main +
    button("next_track", "next") +
    button("set_repeat", repeat === "track" ? "repeatOne" : "repeat", { mode: NEXT_REPEAT[repeat] }, repeat === "off" ? "" : " on") +
    like +
    `</div>` +
    progress +
    slider +
    `</div>`;
  return { html, css: PLAYER_CSS, text: text ?? playerText(player) };
}

function playerText(player: Player & { track: Track }): string {
  const song = player.track.by ? `${player.track.name} — ${player.track.by}` : player.track.name;
  return `${player.playing ? "Играет" : "Пауза"}: ${song}`;
}

/** How long until the card is read again: just after the song ends, and at least every 15 s. */
function refreshDelay(player: Player): number {
  const left = player.track?.duration && player.progress !== null ? player.track.duration - player.progress : null;
  if (!player.playing || left === null) return REFRESH_MS;
  return Math.min(REFRESH_MS, Math.max(2_000, left + 800));
}
const REFRESH_MS = 15_000;

/** A mask icon: `name` from ICONS, painted in the current colour. */
const mask = (name: string) => `-webkit-mask: url(${ICONS[name]}) center / contain no-repeat; mask: url(${ICONS[name]}) center / contain no-repeat;`;

const PLAYER_CSS = `
.p {
  position: relative; box-sizing: border-box; height: var(--slova-card-height); padding: 12px 14px 9px;
  display: flex; flex-direction: column; justify-content: space-between; color: #fff;
  background: linear-gradient(160deg, #2c2c2c 0%, #121212 100%);
}
.top { display: flex; align-items: center; gap: 12px; min-width: 0; }
.art {
  flex: none; width: 64px; height: 64px; padding: 0; border: 0; border-radius: 6px; overflow: hidden;
  background: linear-gradient(135deg, #3b3b3b 0%, #242424 100%);
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
  transition: transform 0.12s ease-out;
}
/* No hover in the overlay: the cover shrinks a little while pressed. */
button.art:active { transform: scale(0.96); }
.art[aria-busy="true"] { opacity: 0.6; }
.art img { display: block; width: 100%; height: 100%; object-fit: cover; }
.paused .art { opacity: 0.75; }
/* Slova's close button sits over the top right: the first lines keep clear of it. */
.meta { flex: 1; min-width: 0; align-self: stretch; display: flex; flex-direction: column; justify-content: center; }
.state, .title { padding-right: calc(var(--slova-buttons-inset) - 14px); }
.state {
  max-width: 100%;
  font-size: 11px; font-weight: 600; line-height: 14px; color: #1ed760; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.paused .state { color: rgba(255, 255, 255, 0.55); }
.state.note { color: #fff; }
.title {
  margin-top: 2px; font-size: 15px; font-weight: 700; line-height: 19px; letter-spacing: -0.01em;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.by { margin-top: 1px; font-size: 13px; line-height: 17px; color: rgba(255, 255, 255, 0.7); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

.controls { display: flex; align-items: center; justify-content: space-between; padding: 0 2px; }
.b {
  appearance: none; margin: 0; padding: 0; border: 0; outline: none; background: transparent; color: rgba(255, 255, 255, 0.85);
  position: relative; flex: none; width: 32px; height: 32px; border-radius: 50%; display: flex; align-items: center; justify-content: center;
}
.b.main { width: 40px; height: 40px; background: #fff; color: #000; }
.b:active { transform: scale(0.94); }
.b[aria-busy="true"] { opacity: 0.5; }
/* Shuffle and repeat when on: green, with Spotify's dot under them. */
.b.on { color: #1ed760; }
.controls .b.on:not(.like)::after { content: ""; position: absolute; bottom: 0; left: 50%; width: 4px; height: 4px; margin-left: -2px; border-radius: 50%; background: currentColor; }

.i { position: relative; display: block; }
.volume, .shuffle, .repeat, .repeatOne, .add { width: 20px; height: 20px; background: currentColor; }
.shuffle { ${mask("shuffle")} }
.repeat { ${mask("repeat")} }
.repeatOne { ${mask("repeatOne")} }
.volume { ${mask("speaker")} }
/* Spotify's «Add to Liked Songs»: an outlined circle with a plus; once liked,
   a green circle with a black tick. */
.like { color: rgba(255, 255, 255, 0.7); }
.add { width: 22px; height: 22px; ${mask("add")} }
.saved { width: 22px; height: 22px; border-radius: 50%; background: #1ed760; }
.saved::after { content: ""; position: absolute; inset: 1.5px; background: #000; ${mask("check")} }

/* The song's progress. Slova moves it (--slova-value in seconds,
   --slova-fraction) and seeks on release; the elapsed time counts in CSS. */
.prog {
  --m: round(down, var(--slova-value, 0) / 60, 1);
  display: flex; align-items: center; gap: 8px; height: 14px;
}
.t { flex: none; min-width: 28px; font-size: 10px; font-weight: 600; line-height: 14px; color: rgba(255, 255, 255, 0.6); font-variant-numeric: tabular-nums; }
.t:last-child { text-align: right; }
.now::after { counter-reset: m var(--m) s calc(var(--slova-value, 0) - var(--m) * 60); content: counter(m) ":" counter(s, decimal-leading-zero); }
.bar { position: relative; flex: 1; height: 14px; }
.bar::before { content: ""; position: absolute; left: 0; right: 0; top: 5px; height: 4px; border-radius: 2px; background: rgba(255, 255, 255, 0.25); }
.bar .fill { position: absolute; left: 0; top: 5px; height: 4px; width: calc(var(--slova-fraction, 0) * 100%); border-radius: 2px; background: #fff; }
.knob { position: absolute; top: 1px; left: calc(var(--slova-fraction, 0) * 100%); width: 12px; height: 12px; margin-left: -6px; border-radius: 50%; background: #fff; box-shadow: 0 1px 4px rgba(0, 0, 0, 0.4); opacity: 0; }
/* Held: Spotify's green fill and the knob. */
.bar[data-dragging] .fill { background: #1ed760; }
.bar[data-dragging] .knob { opacity: 1; }
.bar[aria-busy="true"], .vbar[aria-busy="true"] { opacity: 0.6; }

/* The volume slider over the card, above its button: a dark pill with a
   grey track, a green fill from the bottom and a white knob; drag or click. */
.b.open { color: #1ed760; }
.shade { position: absolute; inset: 0; z-index: 1; width: 100%; border-radius: 0; }
.vol {
  z-index: 2; position: absolute; left: 16px; bottom: 72px; width: 28px; height: 84px; padding: 12px 0;
  background: rgba(14, 14, 14, 0.94); border-radius: 9px; box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
}
.vbar { position: relative; width: 100%; height: 100%; }
.vbar::before { content: ""; position: absolute; top: 0; bottom: 0; left: 11px; width: 6px; border-radius: 3px; background: rgba(255, 255, 255, 0.4); }
.vbar .fill { position: absolute; bottom: 0; left: 11px; width: 6px; height: calc(var(--slova-fraction, 0) * 100%); border-radius: 3px; background: #1ed760; }
.vknob {
  position: absolute; left: 8px; bottom: calc(var(--slova-fraction, 0) * 100%); width: 12px; height: 12px; margin-bottom: -6px;
  border-radius: 50%; background: #fff; box-shadow: 0 1px 4px rgba(0, 0, 0, 0.4);
}
.play { width: 14px; height: 16px; margin-left: 3px; background: currentColor; clip-path: polygon(0 0, 100% 50%, 0 100%); }
.pause { width: 13px; height: 15px; }
.pause::before, .pause::after { content: ""; position: absolute; top: 0; width: 4px; height: 15px; border-radius: 1px; background: currentColor; }
.pause::before { left: 0; }
.pause::after { right: 0; }
.next, .prev { width: 14px; height: 14px; color: #fff; }
.prev { transform: scaleX(-1); }
.next::before, .prev::before { content: ""; position: absolute; left: 0; top: 0; width: 11px; height: 14px; background: currentColor; clip-path: polygon(0 0, 100% 50%, 0 100%); }
.next::after, .prev::after { content: ""; position: absolute; right: 0; top: 0; width: 3px; height: 14px; border-radius: 1px; background: currentColor; }

`;

// ---- saved music -----------------------------------------------------------

/** Words before a name that aren't part of it: a verb, «мой», "the". */
const VERBS = new Set(["включи", "включить", "поставь", "поставить", "играй", "запусти", "вруби", "play", "put"]);
const LEADING_WORDS = new Set([...VERBS, "мой", "мою", "мои", "моя", "мое", "on", "my", "the"]);
/** What a name is of, said before or after it: «плейлист», «песню», "album". */
const KIND_WORDS = new Set([
  "плейлист", "плейлиста", "плейлисты", "альбом", "альбома", "песню", "песня", "песни", "трек", "трека",
  "музыку", "музыка", "музыки", "playlist", "album", "song", "track", "music",
]);
const MAX_PHRASES = 500;
const MAX_PHRASE_LENGTH = 200;

/**
 * A name as words, without what isn't part of it at its ends, so a row
 * saved by 1.x as a phrase («включи любимый плейлист») reads as «любимый»;
 * kind words inside a name («музыка для бега») stay.
 */
function nameWords(text: string): string[] {
  const all = normalizeMusicWords(text).split(" ").filter(Boolean);
  let start = 0;
  let end = all.length;
  while (start < end && (LEADING_WORDS.has(all[start]) || KIND_WORDS.has(all[start]))) start++;
  while (end > start && KIND_WORDS.has(all[end - 1])) end--;
  return all.slice(start, end);
}

/** Two names are the same word for word. */
function exactName(a: string[], b: string[]): boolean {
  return a.length > 0 && a.length === b.length && a.every((word, i) => word === b[i]);
}

/** Two names are the same when every word is, inflections allowed («любимую» = «любимый»). */
function sameName(a: string[], b: string[]): boolean {
  return a.length > 0 && a.length === b.length && a.every((word, i) => slova.util.nameScore(word, b[i]) > 0);
}

/** A saved link: a Spotify link or URI, or a bare 22-character ID (a playlist's). */
function savedUri(link: string): string | null {
  return parseSpotifyLink(link) ?? (/^[A-Za-z0-9]{22}$/.test(link) ? `spotify:playlist:${link}` : null);
}

/**
 * The saved music from the settings, without rows that have no link or no
 * name. `phrases` are the row's entries that start with a verb: 1.x saved
 * whole phrases there, and they keep working as phrases.
 */
function parseSaved(rows: unknown): Saved[] {
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row: any) => {
    const link = String(row?.link ?? "").trim();
    const raw = splitList(row?.phrases);
    const names = raw.map(nameWords).filter((name) => name.length);
    if (!link || !names.length) return [];
    const phrases = raw.filter((text) => VERBS.has(normalizeMusicWords(text).split(" ")[0]) && nameWords(text).length);
    return [{ label: names[0].join(" "), names, link, uri: savedUri(link), phrases }];
  });
}

/** The kind of a saved link, as `play_music` takes it; none for an episode or show. */
function savedKind(row: Saved): Kind | undefined {
  const kind = row.uri?.split(":")[1];
  return kind === "track" || kind === "album" || kind === "playlist" || kind === "artist" ? kind : undefined;
}

/**
 * The phrases 1.x saved, each playing its row by name as «включи плейлист …»
 * would: braces dropped (they would make a slot), repeats and the excess
 * over the host's limits left out.
 */
function legacyPhrases(saved: Saved[]): SlovaRuntimePhrase[] {
  const out: SlovaRuntimePhrase[] = [];
  const seen = new Set<string>();
  for (const row of saved) {
    const kind = savedKind(row);
    for (const raw of row.phrases) {
      const phrase = raw.replace(/[{}]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_PHRASE_LENGTH);
      const key = normalizeMusicWords(phrase);
      if (!key || seen.has(key) || out.length >= MAX_PHRASES) continue;
      seen.add(key);
      const args = kind ? { query: nameWords(raw).join(" "), kind } : { query: nameWords(raw).join(" ") };
      out.push({ phrase, action: "play_music", args, lang: /[а-яё]/i.test(phrase) ? "ru" : "en" });
    }
  }
  return out;
}

/**
 * The saved row the spoken name means: one named exactly so first, else
 * one named so with other endings («любимую» = «любимый»); several rows
 * that fit equally are «many», never a guess. A kind that was said
 * («альбом») must be the link's kind; a row with a broken link still
 * matches, so the user hears that the link is wrong rather than getting a
 * search.
 */
function findSaved(saved: Saved[], spoken: string, kind?: Kind): SavedMatch {
  const said = nameWords(spoken);
  if (!said.length) return null;
  const fitting = saved.filter((row) => !kind || !row.uri || row.uri.split(":")[1] === kind);
  for (const same of [exactName, sameName]) {
    const rows = fitting.filter((row) => row.names.some((name) => same(name, said)));
    const links = new Set(rows.map((row) => row.uri ?? row.link));
    if (links.size === 1) return { kind: "found", row: rows[0] };
    if (links.size > 1) return { kind: "many", labels: rows.map((row) => row.label) };
  }
  return null;
}

// ---- devices (hey-cmd's matching) -----------------------------------------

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

/**
 * The devices as the settings' «Найти устройства» offers them: the Spotify
 * name (what a row keeps) labelled with its kind, each name once.
 */
function deviceOptions(devices: Device[]): { value: string; label: string }[] {
  const out: { value: string; label: string }[] = [];
  for (const device of devices) {
    const name = device.name.trim().slice(0, 200);
    if (!name || out.some((o) => o.value === name)) continue;
    const kind = DEVICE_KINDS.find(([, types]) => types.includes(device.type))?.[0][0];
    out.push({ value: name, label: kind ? `${name} · ${kind}` : name });
  }
  return out.slice(0, 100);
}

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
  const query = normalizeMusicWords(spoken);
  const rows = best(nicknames, (row) =>
    Math.max(...row.names.map((name) => slova.util.nameScore(query, normalizeMusicWords(name)))),
  );
  const targets = [...new Set(rows.map((row) => normalizeMusicWords(row.device)))];
  if (targets.length > 1) return { kind: "many", names: rows.map((row) => row.names[0]) };
  if (rows.length) {
    const row = rows[0];
    const device = devices.find((d) => d.id === row.device || normalizeMusicWords(d.name) === normalizeMusicWords(row.device));
    const said = best(row.names, (name) => slova.util.nameScore(query, normalizeMusicWords(name)))[0] ?? row.names[0];
    return device ? { kind: "found", device } : { kind: "offline", name: said };
  }

  const named = best(devices, (d) => slova.util.nameScore(query, normalizeMusicWords(d.name)));
  if (named.length === 1) return { kind: "found", device: named[0] };
  if (named.length > 1) return { kind: "many", names: named.map((d) => d.name) };

  const said = query.split(" ").filter((w) => w.length > 2);
  const types = DEVICE_KINDS.filter(([spokenKinds]) =>
    said.some((w) => spokenKinds.some((k) => slova.util.nameScore(w, k) > 0)),
  ).flatMap(([, deviceTypes]) => deviceTypes);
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

/** Whether the way out is the plugin's settings: the Client ID or the sign-in. */
function needsSettings(failure: Failure | null): boolean {
  return failure !== null && ["no_client_id", "signed_out", "auth", "scope"].includes(failure.kind);
}

/**
 * The Mac app's player after a command, read best effort: "ok", then the
 * state, the song's name, artist, cover address and URI, split by FIELD.
 * A read that fails ends the answer there (state, name) or leaves its field
 * empty (artist, cover, URI); the command itself already happened.
 */
const MAC_READ = [
  `set sep to character id 31`,
  `set readout to "ok"`,
  `try`,
  `  tell application "Spotify"`,
  `    set readout to readout & sep & (player state as string)`,
  `    set t to current track`,
  `    set readout to readout & sep & (name of t)`,
  // Position (ms), length (ms) and volume (0–100) as whole numbers: a real
  // number would be written with the Mac's decimal comma.
  ...["artist of t", "artwork url of t", "spotify url of t", "(player position * 1000) as integer", "duration of t", "sound volume"].flatMap((field) => [
    `    try`,
    `      set readout to readout & sep & (${field})`,
    `    on error`,
    `      set readout to readout & sep`,
    `    end try`,
  ]),
  `  end tell`,
  `end try`,
  `return readout`,
];

function macScript(command: Control, uri?: string): string {
  // The app takes a moment to show the new song or state.
  const settle = "delay 0.3";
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
      settle,
      ...MAC_READ,
    ].join("\n");
  }
  const verb = command === "pause" ? "pause" : command === "next" ? "next track" : "previous track";
  return [
    `if application "Spotify" is running then`,
    `  tell application "Spotify" to ${verb}`,
    `  ${settle}`,
    ...MAC_READ.map((line) => `  ${line}`),
    `end if`,
    `return "not running"`,
  ].join("\n");
}

/** Only reads the Mac app's player: nothing is played, paused or launched. */
const MAC_SHOW = [
  `if application "Spotify" is running then`,
  ...MAC_READ.map((line) => `  ${line}`),
  `end if`,
  `return "not running"`,
].join("\n");

function macAnswer(output: string): MacAnswer {
  if (output.trim() === "not running") return { kind: "not_running" };
  // Line breaks inside a name become spaces; osascript ends with one.
  const [, state, name, artist, artwork, uri, position, length, volume] = output.split(FIELD).map((field) => field.replace(/\s+/g, " ").trim());
  if (!state) return { kind: "ok", player: null };
  const whole = (text: string | undefined) => (text && /^\d+$/.test(text) ? Number(text) : null);
  const duration = whole(length);
  const track = name
    ? { name, by: artist ?? "", cover: isCover(artwork) ? artwork : "", uri: uri ?? "", album: "", ...(duration ? { duration } : {}) }
    : null;
  const level = whole(volume);
  return {
    kind: "ok",
    player: {
      playing: state === "playing",
      track,
      device: "",
      deviceId: "",
      context: "",
      progress: whole(position),
      ...(level !== null && level <= 100 ? { volume: level } : {}),
    },
  };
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
    case "scope":
      return `Чтобы ставить лайки, войдите в Spotify заново (${SIGN_IN_PLACE} → «Войти»).`;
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

function badLinkText(link: string): string {
  return `Ссылка «${link.slice(0, 60)}» в сохранённой музыке не похожа на ссылку Spotify. Скопируйте её в Spotify: «Поделиться» → «Скопировать ссылку».`;
}

// ---- host ------------------------------------------------------------------

type ApiResult = { ok: true; json: unknown } | { ok: false; failure: Failure };

/** Whether this action found the Web API usable (the heart needs it). */
let apiReady = false;

async function access(): Promise<Access> {
  const clientId = String((await slova.settings.get("clientId")) ?? "").trim();
  if (!clientId) return "no_client_id";
  apiReady = await slova.oauth.signedIn();
  return apiReady ? "ready" : "signed_out";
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

/** Whether there is still time to read the player (see READ_WINDOW_MS). */
function mayRead(): boolean {
  return Date.now() < readsUntil;
}

/** What plays now; `null` when nothing does, the player can't be read, or it's too late to try. */
async function readPlayer(): Promise<Player | null> {
  if (!mayRead()) return null;
  const read = await api(playerRequest());
  return read.ok ? parsePlayer(read.json) : null;
}

/**
 * The player once it shows the change: Spotify takes a moment after a
 * command, so it is read a few times while there is time. A player that
 * never shows the change is no card at all (`null`), never a guess.
 */
async function playerAfter(wanted: Wanted): Promise<Player | null> {
  for (let i = 0; i < PLAYER_READS; i++) {
    if (!mayRead()) {
      await slova.log("no time left to read the player");
      return null;
    }
    const read = await api(playerRequest());
    if (!read.ok) return null;
    const player = parsePlayer(read.json);
    if (player && showsChange(wanted, player)) {
      await slova.log(`player after ${i + 1} read(s): ${player.track?.uri} cover ${player.track?.cover || "none"}`);
      return player;
    }
  }
  await slova.log(`the player didn't show the change in ${PLAYER_READS} reads`);
  return null;
}

/** The Mac app's player, unless it contradicts the command (still playing after a pause). */
function macPlayer(wanted: Wanted, player: Player | null): Player | null {
  if (!player?.track) return null;
  return wanted.kind === "playing" && player.playing !== wanted.playing ? null : player;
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

function failed(text: string, failure: Failure | null): Attempt {
  return { ok: false, text, setup: needsSettings(failure) };
}

/** A Web API failure as the answer: the setup card when the way out is the settings. */
function refused(failure: Failure): SlovaResult {
  return needsSettings(failure) ? slova.needsSetup(fixText(failure)) : slova.error(fixText(failure));
}

/**
 * Resume, pause, skip or a link: the Web API first when signed in, the Mac
 * app when the API can't, and a text that says what to do when neither did.
 * A skip and a link read the player alongside the command, so the card can
 * tell the new song from a stale read; the command never waits for it.
 */
async function control(command: Control, request: ApiRequest, wanted: Wanted, uri?: string): Promise<Attempt> {
  const how = await access();
  let failure = accessFailure(how);
  if (firstStep(how) === "api") {
    const before = wanted.kind === "moved" || wanted.kind === "uri" ? readPlayer() : Promise.resolve(null);
    const [from, done] = await Promise.all([before, api(request)]);
    if (wanted.kind === "moved" || wanted.kind === "uri") wanted = { ...wanted, from };
    if (done.ok) return { ok: true, player: await playerAfter(wanted) };
    failure = done.failure;
    if (!fallsBackToMac(failure)) return failed(fixText(failure), failure);
  }
  const answer = await mac(command, uri);
  if (answer.kind === "ok") return { ok: true, player: macPlayer(wanted, answer.player) };
  if (answer.kind === "not_running") return failed(notRunningText(failure), failure);
  return failed(macFailedText(failure), failure);
}

/**
 * Whether the song is liked: `null` when the Web API isn't usable, the
 * song isn't one (an episode), it can't be read, or there's no time left.
 */
async function isLiked(track: Track): Promise<boolean | null> {
  if (!apiReady || !/^spotify:track:[A-Za-z0-9]+$/.test(track.uri) || !mayRead()) return null;
  const read = await api(likedRequest(track.uri));
  return read.ok && Array.isArray(read.json) && typeof read.json[0] === "boolean" ? read.json[0] : null;
}

/** A change of shuffle or repeat. */
type ModeChange = Extract<Wanted, { kind: "shuffle" } | { kind: "repeat" }>;

/**
 * The change a bare «перемешивание» or «повтор» makes: the other shuffle
 * state, or the next repeat mode, as the card's buttons do. `now` is the
 * player before it; unknown counts as off.
 */
function nextMode(kind: ModeChange["kind"], now: Player | null): ModeChange {
  if (kind === "shuffle") return { kind, on: now?.shuffle !== true };
  return { kind, mode: NEXT_REPEAT[now?.repeat ?? "off"] };
}

/** What changed, for when there is no card to show it. */
function modeText(change: ModeChange): string {
  if (change.kind === "shuffle") return change.on ? "Перемешивание включено" : "Перемешивание выключено";
  return { off: "Повтор выключен", context: "Повтор плейлиста", track: "Повтор песни" }[change.mode];
}

/**
 * Shuffle or repeat through the Web API, then the card: the player once it
 * shows the change, else the last read with the change put in (Spotify can
 * be slow to show a mode). `given` is the change the button or the phrase
 * asked for; without one (a bare «повтор»), the player is read first and
 * the mode steps on from what it is.
 */
async function mode(given: ModeChange | null, kind: ModeChange["kind"], show: ShowPlayer): Promise<SlovaResult> {
  const blocked = accessFailure(await access());
  if (blocked) return slova.needsSetup(`Чтобы менять перемешивание и повтор, нужен вход в Spotify. ${fixText(blocked)}`);
  const change = given ?? nextMode(kind, await readPlayer());
  const done = await api(change.kind === "shuffle" ? shuffleRequest(change.on) : repeatRequest(change.mode));
  if (!done.ok) return refused(done.failure);
  const shown = await playerAfter(change);
  if (shown?.track) return answer({ ok: true, player: shown }, show);
  const last = await readPlayer();
  if (!last?.track) return slova.text(modeText(change));
  const assumed = change.kind === "shuffle" ? { ...last, shuffle: change.on } : { ...last, repeat: change.mode };
  return answer({ ok: true, player: assumed }, show);
}

/**
 * The volume as spoken, 0–100: digits («50», «50%») or number words in
 * Russian or English («пятьдесят», «сорок пять», "forty five", «сто»),
 * with «на», "to" and «процентов» around them. `null` for anything else.
 */
function spokenPercent(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : null;
  const text = normalizeMusicWords(String(value ?? ""))
    .split(" ")
    .filter((w) => w && !PERCENT_FILLER.has(w));
  if (!text.length) return null;
  if (text.length === 1 && /^\d+$/.test(text[0])) {
    const n = Number(text[0]);
    return n <= 100 ? n : null;
  }
  let total = 0;
  let last = Infinity;
  for (const word of text) {
    const n = NUMBER_WORDS[word];
    if (n === undefined) return null;
    // "one hundred".
    if (n === 100 && total === 1 && last === 1) {
      total = last = 100;
      continue;
    }
    // One word, or tens then a unit («сорок пять»); nothing else.
    const tens = last >= 20 && last < 100 && last % 10 === 0;
    if (last !== Infinity && !(tens && n >= 1 && n <= 9)) return null;
    total += n;
    last = n;
  }
  return total <= 100 ? total : null;
}

const PERCENT_FILLER = new Set(["на", "до", "to", "at", "a", "процентов", "процента", "процент", "percent", "per", "cent"]);
const NUMBER_WORDS: Record<string, number> = Object.fromEntries(
  (
    [
      [0, "ноль", "нуль", "zero"],
      [1, "один", "одна", "одну", "one"],
      [2, "два", "две", "two"],
      [3, "три", "three"],
      [4, "четыре", "four"],
      [5, "пять", "five"],
      [6, "шесть", "six"],
      [7, "семь", "seven"],
      [8, "восемь", "eight"],
      [9, "девять", "nine"],
      [10, "десять", "ten"],
      [11, "одиннадцать", "eleven"],
      [12, "двенадцать", "twelve"],
      [13, "тринадцать", "thirteen"],
      [14, "четырнадцать", "fourteen"],
      [15, "пятнадцать", "fifteen"],
      [16, "шестнадцать", "sixteen"],
      [17, "семнадцать", "seventeen"],
      [18, "восемнадцать", "eighteen"],
      [19, "девятнадцать", "nineteen"],
      [20, "двадцать", "twenty"],
      [30, "тридцать", "thirty"],
      [40, "сорок", "forty"],
      [50, "пятьдесят", "fifty", "половину", "половина", "half"],
      [60, "шестьдесят", "sixty"],
      [70, "семьдесят", "seventy"],
      [80, "восемьдесят", "eighty"],
      [90, "девяносто", "ninety"],
      [100, "сто", "hundred", "максимум", "max", "maximum"],
    ] as [number, ...string[]][]
  ).flatMap(([n, ...names]) => names.map((name) => [name, n])),
);

/**
 * The player card when the player was read (with the like button when it
 * is known; `liked` when the caller knows it), else `text` or done; a
 * failure's card otherwise.
 */
async function answer(attempt: Attempt, show: ShowPlayer, text?: string, liked?: boolean): Promise<SlovaResult> {
  if (!attempt.ok) return attempt.setup ? slova.needsSetup(attempt.text) : slova.error(attempt.text);
  const player = attempt.player;
  if (!player?.track) return text ? slova.text(text) : slova.done();
  return show({ ...player, track: player.track }, { text, liked });
}

type PlayerCardOptions = { text?: string; liked?: boolean; note?: string; volume?: boolean };
type ShowPlayer = (player: Player & { track: Track }, how?: PlayerCardOptions) => Promise<SlovaResult>;

/**
 * The player card that keeps itself current: while it shows, the app reads
 * the player again (`show_player`) just after the song ends, and at least
 * every 15 s, so a song that starts by itself, or a change made in the
 * Spotify app, shows on it.
 */
async function liveCard(
  player: Player & { track: Track },
  how: PlayerCardOptions = {},
): Promise<SlovaWidget> {
  const liked = how.liked ?? (await isLiked(player.track));
  const refresh = { action: "show_player", args: how.volume ? { volume: true } : {}, afterMs: refreshDelay(player) };
  return { ...playerCard(player, how.text, liked, how.note, how.volume), refresh };
}

async function playUri(uri: string): Promise<Attempt> {
  return control("resume", playUriRequest(uri), { kind: "uri", uri, from: null }, uri);
}

async function playSaved(match: NonNullable<SavedMatch>, show: ShowPlayer): Promise<SlovaResult> {
  if (match.kind === "many") {
    const names = match.labels.map((label) => `«${label}»`).join(", ");
    return slova.error(`В сохранённой музыке так названо несколько: ${names}. Скажите точнее или переименуйте.`);
  }
  const row = match.row;
  if (!row.uri) return slova.error(badLinkText(row.link));
  await slova.log(`saved «${row.label}» → ${row.uri}`);
  return answer(await playUri(row.uri), show, `Включаю: ${row.label}`);
}

/** Search needs the Web API: no fallback. */
async function searchAndPlay(query: string, kind: Kind | undefined, show: ShowPlayer): Promise<SlovaResult> {
  const blocked = accessFailure(await access());
  if (blocked) return slova.needsSetup(`Чтобы включать музыку по названию, нужен вход в Spotify. ${fixText(blocked)}`);
  await slova.status(`Ищу в Spotify: «${query}»…`);
  const found = await api(searchRequest(query, kind));
  if (!found.ok) return refused(found.failure);
  const pick = pickSearchResult(found.json, query, kind);
  if (!pick) return slova.error(`Не нашёл в Spotify «${query}».`);
  await slova.log(`search "${query}" (${kind ?? "any"}) → ${pick.kind} ${pick.uri}`);
  return answer(await playUri(pick.uri), show, playingText(pick));
}

async function savedMusic(): Promise<Saved[]> {
  return parseSaved(await slova.settings.get("music_aliases"));
}

/** An action whose player reads may start only in its first READ_WINDOW_MS. */
function timed<A>(action: (args: A, show: ShowPlayer) => Promise<SlovaResult>) {
  return (args: A, ctx?: SlovaContext) => {
    readsUntil = Date.now() + READ_WINDOW_MS;
    apiReady = false;
    const voice = ctx?.source === "voice" || ctx?.source === "speaker" || ctx?.source === "model";
    return action(args, async (player, how) => {
      if (voice && (await slova.settings.get("show_player_after_voice")) === false) return slova.done();
      return slova.widget(await liveCard(player, how));
    });
  };
}

slova.plugin({
  // The saved list's phrases from 1.x («включи любимый плейлист») stay
  // phrases; plain names are reached through «включи плейлист …».
  setup: async () => {
    await slova.phrases.set(legacyPhrases(await savedMusic()));
  },
  actions: {
    play_music: timed(async (args: { query?: string; kind?: Kind; mood?: string; uri?: string }, show) => {
      // 1.x phrases carried the link itself; they may still arrive until setup replaces them.
      if (args.uri !== undefined) {
        const uri = savedUri(String(args.uri).trim());
        return uri ? answer(await playUri(uri), show) : slova.error(badLinkText(String(args.uri)));
      }
      if (args.mood === "calm") {
        const saved = await savedMusic();
        const mine = CALM_NAMES.map((name) => findSaved(saved, name)).find((match): match is NonNullable<SavedMatch> => match !== null);
        return mine ? playSaved(mine, show) : searchAndPlay(CALM_SEARCH, "playlist", show);
      }
      const query = String(args.query ?? "").trim();
      if (query) {
        const mine = findSaved(await savedMusic(), query, args.kind);
        return mine ? playSaved(mine, show) : searchAndPlay(query, args.kind, show);
      }
      return answer(await control("resume", controlRequest("resume"), { kind: "playing", playing: true }), show);
    }),
    pause_music: timed(async (_args, show) => answer(await control("pause", controlRequest("pause"), { kind: "playing", playing: false }), show)),
    next_track: timed(async (_args, show) => answer(await control("next", controlRequest("next"), { kind: "moved", from: null }), show)),
    previous_track: timed(async (_args, show) => answer(await control("previous", controlRequest("previous"), { kind: "moved", from: null }), show)),
    // By voice: `query`, a nickname or a name.
    play_on_device: timed(async (args: { query?: string }, show) => {
      const spoken = String(args.query ?? "").trim();
      // A question back, not a failure.
      if (!spoken) return slova.text("На какое устройство перенести музыку?");
      const blocked = accessFailure(await access());
      if (blocked) return slova.needsSetup(`Чтобы переносить музыку на другое устройство, нужен вход в Spotify. ${fixText(blocked)}`);

      await slova.status(`Ищу устройство «${spoken}»…`);
      const listed = await api(devicesRequest());
      if (!listed.ok) return refused(listed.failure);
      const devices = parseDevices(listed.json);
      const target = findDevice(devices, spoken, parseNicknames(await slova.settings.get("devices")));
      if (target.kind !== "found") return slova.error(deviceText(target, spoken) ?? "");

      await slova.status(`Переношу музыку на «${target.device.name}»…`);
      await slova.log(`play on ${target.device.type} ${target.device.id}`);
      const there: Wanted = { kind: "device", id: target.device.id };
      const moved = await api(transferRequest(target.device.id));
      if (moved.ok) return answer({ ok: true, player: await playerAfter(there) }, show);
      if (moved.failure.kind === "premium" || needsSettings(moved.failure)) return refused(moved.failure);
      // With no playback history Spotify refuses the transfer: plain play there.
      const played = await api(playOnRequest(target.device.id));
      if (!played.ok) return refused(played.failure);
      return answer({ ok: true, player: await playerAfter(there) }, show);
    }),
    // The card's shuffle and repeat buttons, and their phrases. Without a
    // state («перемешивание», «повтор», or a phrase the user added) the
    // state steps on from the player's, as the buttons do.
    set_shuffle: timed(async (args: { on?: boolean }, show) => {
      return mode(typeof args.on === "boolean" ? { kind: "shuffle", on: args.on } : null, "shuffle", show);
    }),
    set_repeat: timed(async (args: { mode?: string }, show) => {
      const given = args.mode === "off" || args.mode === "context" || args.mode === "track" ? args.mode : null;
      return mode(given ? { kind: "repeat", mode: given } : null, "repeat", show);
    }),
    // The progress slider: the song from `seconds` in, through the Web API
    // (the Mac app's when it isn't there), then the card from there.
    seek_track: timed(async (args: { seconds?: number }, show) => {
      const ms = Math.max(0, Math.round(Number(args.seconds ?? 0) * 1000)) || 0;
      if ((await access()) === "ready") {
        const done = await api({ method: "PUT", path: `/me/player/seek?position_ms=${ms}` });
        if (!done.ok) return refused(done.failure);
        // A read right after the seek can still show the old position.
        const player = await readPlayer();
        if (player?.track) return show({ ...player, track: player.track, progress: ms });
        return slova.done();
      }
      try {
        const local = macAnswer(
          await slova.applescript(
            [`if application "Spotify" is running then`, `  tell application "Spotify" to set player position to ${ms / 1000}`, ...MAC_READ.map((l) => `  ${l}`), `end if`, `return "not running"`].join("\n"),
            { timeoutMs: MAC_TIMEOUT_MS },
          ),
        );
        if (local.kind === "ok" && local.player?.track) {
          return await show({ ...local.player, track: local.player.track, progress: ms });
        }
        return slova.error("Spotify не открыт на этом Mac.");
      } catch (error) {
        await slova.log(`AppleScript seek failed: ${error instanceof Error ? error.message : String(error)}`);
        return slova.error("Не получилось перемотать песню.");
      }
    }),
    // The volume slider, or «громкость спотифай 50»: Spotify's volume on
    // the device that plays (the Mac app's when the Web API isn't there),
    // then the card, with the slider still open when it came from there.
    spotify_volume: timed(async (args: { percent?: number | string; slider?: boolean }, show) => {
      const percent = spokenPercent(args.percent);
      if (percent === null) return slova.error(`Не понял громкость «${String(args.percent ?? "").slice(0, 40)}». Скажите число от 0 до 100.`);
      const open = args.slider === true;
      const said = `Громкость Spotify: ${percent}%`;
      if ((await access()) === "ready") {
        const done = await api({ method: "PUT", path: `/me/player/volume?volume_percent=${percent}` });
        if (!done.ok) {
          if (done.failure.kind === "forbidden" || done.failure.kind === "other") {
            return slova.error("Это устройство не даёт менять громкость из Spotify.");
          }
          return refused(done.failure);
        }
        const player = await readPlayer();
        if (player?.track) return show({ ...player, track: player.track, volume: percent }, { volume: open });
        return open ? slova.done() : slova.text(said);
      }
      try {
        const local = macAnswer(
          await slova.applescript(
            [`if application "Spotify" is running then`, `  tell application "Spotify" to set sound volume to ${percent}`, ...MAC_READ.map((l) => `  ${l}`), `end if`, `return "not running"`].join("\n"),
            { timeoutMs: MAC_TIMEOUT_MS },
          ),
        );
        if (local.kind === "ok" && local.player?.track) {
          return await show({ ...local.player, track: local.player.track, volume: percent }, { volume: open });
        }
        return slova.error("Spotify не открыт на этом Mac.");
      } catch (error) {
        await slova.log(`AppleScript volume failed: ${error instanceof Error ? error.message : String(error)}`);
        return slova.error("Не получилось поменять громкость.");
      }
    }),
    // «Покажи плеер»: the card of what plays now, nothing changed.
    // `volume`: with the volume slider open (its button, and the card's refresh).
    show_player: timed(async (args: { volume?: boolean }) => {
      const show = async (player: Player & { track: Track }) => slova.widget(await liveCard(player, { volume: args?.volume === true }));
      const how = await access();
      let failure = accessFailure(how);
      if (how === "ready") {
        const read = await api(playerRequest());
        if (read.ok) {
          const player = parsePlayer(read.json);
          if (player?.track) return show({ ...player, track: player.track });
          failure = { kind: "no_device" };
        } else failure = read.failure;
      }
      try {
        const local = macAnswer(await slova.applescript(MAC_SHOW, { timeoutMs: MAC_TIMEOUT_MS }));
        if (local.kind === "ok" && local.player?.track) return show({ ...local.player, track: local.player.track });
      } catch (error) {
        await slova.log(`AppleScript show failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (failure && needsSettings(failure)) return refused(failure);
      return slova.text("Сейчас ничего не играет.");
    }),
    // Older hosts don't have explicit widget dismissal.
    hide_player: async () => typeof slova.dismissWidget === "function" ? slova.dismissWidget() : slova.done(),
    // «Найти устройства» in the settings: the devices Spotify sees now, to name.
    find_devices: async () => {
      const blocked = accessFailure(await access());
      if (blocked) return slova.needsSetup(`Чтобы найти устройства, нужен вход в Spotify. ${fixText(blocked)}`);
      const listed = await api(devicesRequest());
      if (!listed.ok) return needsSettings(listed.failure) ? slova.needsSetup(fixText(listed.failure)) : slova.error(fixText(listed.failure));
      const found = deviceOptions(parseDevices(listed.json));
      await slova.settings.setOptions("devices", found);
      if (!found.length) return slova.error("Spotify сейчас не видит устройств. Откройте Spotify на телефоне, колонке или компьютере и попробуйте снова.");
      return slova.done();
    },
    // The card's cover: the Spotify app on this Mac opens what the song plays from.
    open_in_spotify: timed(async (args: { uri?: string }) => {
      const uri = String(args.uri ?? "");
      if (!URI.test(uri)) return slova.error("Не получилось открыть это в Spotify.");
      try {
        await slova.applescript(openScript(uri), { timeoutMs: MAC_TIMEOUT_MS });
      } catch (error) {
        await slova.log(`AppleScript open failed: ${error instanceof Error ? error.message : String(error)}`);
        return slova.error("Не получилось открыть приложение Spotify на этом Mac.");
      }
      return slova.done();
    }),
    // The card's like button, or «лайк» / «дизлайк» by voice (the song playing now).
    like_track: timed(async (args: { uri?: string; like?: boolean }, show) => {
      const like = args.like !== false;
      let uri = String(args.uri ?? "");
      const blocked = accessFailure(await access());
      if (blocked) return slova.needsSetup(`Чтобы ставить лайки, нужен вход в Spotify. ${fixText(blocked)}`);
      // By voice there is no song in the args: the one playing now.
      if (!uri) {
        const read = await api(playerRequest());
        if (!read.ok) return refused(read.failure);
        uri = parsePlayer(read.json)?.track?.uri ?? "";
        if (!uri) return slova.error("Сейчас ничего не играет.");
      }
      if (!/^spotify:track:[A-Za-z0-9]+$/.test(uri)) return slova.error("Лайк можно поставить только песне.");
      const done = await api(likeRequest(uri, like));
      if (!done.ok) return refused(done.failure);
      const player = await readPlayer();
      const text = like ? "Добавил в любимые" : "Убрал из любимых";
      if (!player?.track) return slova.text(`${text}.`);
      const same = player.track.uri === uri;
      const song = player.track.by ? `${player.track.name} — ${player.track.by}` : player.track.name;
      return answer({ ok: true, player }, show, same ? `${text}: ${song}` : undefined, same ? like : undefined);
    }),
  },
});
