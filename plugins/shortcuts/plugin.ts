/// <reference path="../slova.d.ts" />
// Shortcuts: runs the user's Apple Shortcuts from the folders chosen in the
// settings. Only shortcuts in those folders run: the host refuses any other.
//
// - `setup` lists the user's Shortcuts folders for the «Папки» setting (a
//   multiselect), then lists every chosen folder and turns every
//   shortcut's name, and every phrase of the "aliases" setting, into a
//   runtime phrase that passes the folder and its spelling of the name as
//   `args.folder` and `args.name`; a name's phrase carries the name as its
//   `title`, so «Команды» lists each shortcut (aliases stay unlisted). It
//   runs when the plugin loads, after the user saves the settings and
//   whenever «Команды» or the plugin's page opens, so new shortcuts get
//   their phrases without a command.
// - «запусти быструю команду {query}» and the like pass the spoken name as
//   `args.query`; it is matched against the names and the alias phrases the
//   way hey-cmd did: exact first, then close spellings (Levenshtein, at most
//   20% of the phrase). Unknown or ambiguous is an error, never a guess.
//   The same name in two chosen folders is ambiguous too.
// - Text and errors always reach the user. An empty or structured success
//   gets a confirmation card unless the user has switched it off.
// - Anything the user can fix or should know about (no folder, an unknown
//   or ambiguous name, a shortcut gone or failed) is `slova.error` with a
//   Russian sentence. A chosen folder that can't be listed is skipped (and
//   logged); `setup` throws only when none can be, so the phrases of the
//   last good listing stay.
// - Any action that lists the folders updates the runtime phrases when
//   they changed.

type Alias = { phrases: string[]; shortcut: string };
/** A shortcut in one of the chosen folders. */
type Shortcut = { folder: string; name: string };
/** A phrase and the shortcut it names, by `keyOf`. */
type Candidate = { phrase: string; name: string };
type Found = { kind: "one"; name: string } | { kind: "none" } | { kind: "many"; names: string[] };

const PLUGIN = "«Быстрые команды»";
const MAX_PHRASES = 500;
const MAX_PHRASE_LENGTH = 200;
const MAX_TITLE_LENGTH = 200;
const RUN_TIMEOUT_MS = 14_000;
/** The folder name of shortcuts in no folder, as the tool spells it. */
const NO_FOLDER_NAME = "none";

/** The runtime phrases last set, as JSON, so an unchanged list isn't set again. */
let lastPhrases: string | null = null;

/** Legacy shortcut keys: apostrophes/marks split words, unlike slova.util.normalize. */
function normalizeShortcutWords(text: string): string {
  return text
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = cur;
  }
  return prev[b.length];
}

/** hey-cmd's tolerance (20% of the phrase, at least 1); none under 5 letters. */
function maxDistance(length: number): number {
  return length < 5 ? 0 : Math.max(1, Math.floor(0.2 * length));
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/**
 * The shortcut a spoken text means: one exact phrase (or several that all
 * name the same shortcut), else the closest phrases within the tolerance.
 * Phrases of two different shortcuts at the same distance are ambiguous.
 */
function findShortcut(spoken: string, candidates: Candidate[]): Found {
  const needle = normalizeShortcutWords(spoken);
  if (!needle) return { kind: "none" };
  const exact = unique(candidates.filter((c) => c.phrase === needle).map((c) => c.name));
  if (exact.length === 1) return { kind: "one", name: exact[0] };
  if (exact.length > 1) return { kind: "many", names: exact };

  let best = Infinity;
  let names: string[] = [];
  for (const c of candidates) {
    const distance = levenshtein(needle, c.phrase);
    if (distance > maxDistance(c.phrase.length)) continue;
    if (distance < best) {
      best = distance;
      names = [c.name];
    } else if (distance === best) {
      names.push(c.name);
    }
  }
  names = unique(names);
  if (names.length === 1) return { kind: "one", name: names[0] };
  if (names.length > 1) return { kind: "many", names };
  return { kind: "none" };
}

/** One shortcut as one string, so the matching above can name it. */
function keyOf(shortcut: Shortcut): string {
  return `${shortcut.folder}\n${shortcut.name}`;
}

function shortcutOf(key: string): Shortcut {
  const at = key.indexOf("\n");
  return { folder: key.slice(0, at), name: key.slice(at + 1) };
}

/** Each shortcut's name as its own phrase. */
function nameCandidates(shortcuts: Shortcut[]): Candidate[] {
  return shortcuts.map((s) => ({ phrase: normalizeShortcutWords(s.name), name: keyOf(s) })).filter((c) => c.phrase);
}

/** The rows of the "aliases" setting that have phrases and a shortcut. */
function readAliases(rows: SlovaSettingValue): Alias[] {
  const aliases: Alias[] = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (typeof row !== "object" || row === null) continue;
    const shortcut = String(row.shortcut ?? "").trim();
    const phrases = unique(String(row.phrases ?? "").split(/[,;\n]/).map(normalizeShortcutWords).filter(Boolean));
    if (shortcut && phrases.length > 0) aliases.push({ phrases, shortcut });
  }
  return aliases;
}

/**
 * Names and alias phrases, for matching a spoken `query`. As with the
 * runtime phrases, a name keeps its phrase and the first alias keeps one
 * that two aliases share.
 */
function allCandidates(shortcuts: Shortcut[], aliases: Alias[]): Candidate[] {
  const byName = nameCandidates(shortcuts);
  const list = [...byName];
  const taken = new Set(byName.map((c) => c.phrase));
  for (const alias of aliases) {
    const target = findShortcut(alias.shortcut, byName);
    if (target.kind !== "one") continue;
    for (const phrase of alias.phrases) {
      if (taken.has(phrase)) continue;
      taken.add(phrase);
      list.push({ phrase, name: target.name });
    }
  }
  return list;
}

function languageOf(phrase: string): string {
  return /[а-яё]/i.test(phrase) ? "ru" : /[a-z]/i.test(phrase) ? "en" : "ru";
}

/**
 * The runtime phrases for the chosen folders' shortcuts and the aliases,
 * plus why any were left out. A name runs itself; an alias runs its
 * shortcut by the folder's spelling, or, when no chosen folder has one
 * such shortcut, passes it as `query` so the action says so. Earlier
 * phrases win over later ones, and a phrase shared by two shortcuts' names
 * (in one folder or two) is dropped.
 */
function buildPhrases(
  shortcuts: Shortcut[],
  aliases: Alias[],
): { phrases: SlovaRuntimePhrase[]; skipped: string[] } {
  const skipped: string[] = [];
  const owners = new Map<string, string[]>();
  for (const c of nameCandidates(shortcuts)) owners.set(c.phrase, unique([...(owners.get(c.phrase) ?? []), c.name]));

  const phrases: SlovaRuntimePhrase[] = [];
  const taken = new Set<string>();
  const add = (phrase: string, args: { [key: string]: string }, why: string, title?: string) => {
    // Built-in exact phrases win ties, but a runtime exact phrase would
    // beat a built-in with a slot, even for a full name or a saved alias.
    if (/^(?:включи (?:впн|vpn|звук на)|turn on vpn) /.test(phrase)) {
      return void skipped.push(`skipped «${phrase}» (${why}): built-in command`);
    }
    if (taken.has(phrase)) return void skipped.push(`skipped «${phrase}» (${why}): the phrase is taken`);
    if (phrase.length > MAX_PHRASE_LENGTH) {
      return void skipped.push(`skipped «${phrase.slice(0, 40)}…» (${why}): too long`);
    }
    taken.add(phrase);
    const item: SlovaRuntimePhrase = { phrase, action: "run_shortcut", args, lang: languageOf(phrase) };
    // A name is listed in «Команды» as a command of its own; an alias only matches.
    if (title) item.title = title;
    phrases.push(item);
  };

  for (const [phrase, owned] of owners) {
    if (owned.length > 1) {
      taken.add(phrase);
      const where = owned.map((k) => `${shortcutOf(k).name} in ${shortcutOf(k).folder}`).join(", ");
      skipped.push(`«${phrase}»: names ${owned.length} shortcuts (${where})`);
      continue;
    }
    const shortcut = shortcutOf(owned[0]);
    add(phrase, { ...shortcut }, "a name", shortcut.name.trim().slice(0, MAX_TITLE_LENGTH));
  }
  const byName = nameCandidates(shortcuts);
  for (const alias of aliases) {
    const target = findShortcut(alias.shortcut, byName);
    const args: { [key: string]: string } =
      target.kind === "one" ? { ...shortcutOf(target.name) } : { query: alias.shortcut };
    if (target.kind !== "one") {
      skipped.push(`alias of «${alias.shortcut}»: no single shortcut of that name in the folders; its phrases will say so`);
    }
    for (const phrase of alias.phrases) add(phrase, args, `alias of «${alias.shortcut}»`);
  }
  // Only known names, never a catch-all «включи {query}». Add these last so
  // they neither displace names/aliases at the limit nor add command rows.
  for (const [phrase, owned] of owners) {
    if (phrases.length >= MAX_PHRASES) break;
    if (owned.length !== 1) continue;
    const shortcut = shortcutOf(owned[0]);
    for (const prefix of ["включи", "turn on", "turned on"]) {
      const spoken = `${prefix} ${phrase}`;
      if (!taken.has(spoken)) add(spoken, { ...shortcut }, "a prefixed name");
    }
  }
  if (phrases.length > MAX_PHRASES) {
    skipped.push(`${phrases.length - MAX_PHRASES} phrases past the limit of ${MAX_PHRASES}`);
    phrases.length = MAX_PHRASES;
  }
  return { phrases, skipped };
}

/**
 * Output that is data, not a sentence: Shortcuts hands a dictionary or a
 * list over as JSON. Shown as is it reads like code, so only its state is
 * the answer. `undefined` when the output is text.
 */
function parseData(text: string): { ok: boolean } | undefined {
  if (!/^[[{]/.test(text)) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  // `"ok": false` (or `"success": false`) at the top says it failed.
  const flags = value as { ok?: unknown; success?: unknown };
  return { ok: flags.ok !== false && flags.success !== false };
}

function successCard(name: string): SlovaResult {
  return slova.widget({
    text: `Команда «${name}» запущена`,
    html: `<div class="shortcut" data-close-only><div class="app"><span data-plugin-icon="32"></span>Быстрые команды</div>` +
      `<b>${slova.util.escapeHtml(name)}</b><div class="success"><span>✓</span>Команда запущена</div></div>`,
    css: `
      .shortcut {
        height: var(--slova-card-height); display: flex; flex-direction: column;
        padding: 15px 16px 14px; color: white; background: linear-gradient(145deg, #34315f, #19182e);
      }
      .app { display: flex; align-items: center; gap: 8px; color: #e0dfff; }
      .shortcut b {
        margin-top: auto; font: 600 26px/1.2 var(--slova-font); letter-spacing: -0.025em;
        display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; overflow-wrap: anywhere;
      }
      .success { display: flex; align-items: center; gap: 8px; margin-top: 6px; color: #96efcb; }
      .success span { width: 17px; text-align: center; font: 500 17px/1 var(--slova-font); }
    `,
  });
}

/** The chosen folders, as saved (the «Папки» multiselect). */
async function readFolders(): Promise<string[]> {
  const value = await slova.settings.get("folders");
  return Array.isArray(value)
    ? unique(value.filter((v): v is string => typeof v === "string" && v.trim() !== ""))
    : [];
}

const NO_FOLDERS = `Папки не выбраны. Выберите их в настройках плагина ${PLUGIN}.`;
const NO_SHORTCUTS = "В выбранных папках нет быстрых команд. Добавьте их в приложении «Быстрые команды».";
const FOLDERS_MISSING = `Не получилось открыть выбранные папки в «Быстрых командах». Проверьте их в настройках плагина ${PLUGIN}.`;

/** «Голос» or «Голос», «Дом»: the folders, for a message. */
function folderNames(folders: string[]): string {
  return folders.map((f) => (f === NO_FOLDER_NAME ? "без папки" : `«${f}»`)).join(", ");
}

/**
 * Every shortcut of the chosen folders, or null when none of them can be
 * listed. A folder that can't be (renamed or deleted) is logged and
 * skipped, so the others keep working.
 */
async function listFolders(folders: string[]): Promise<Shortcut[] | null> {
  const shortcuts: Shortcut[] = [];
  let listed = 0;
  for (const folder of folders) {
    try {
      const names = await slova.shortcuts.list(folder);
      listed++;
      for (const name of names) shortcuts.push({ folder, name });
    } catch (error) {
      await slova.log(`listing the folder «${folder}» failed: ${String(error)}`);
    }
  }
  return listed > 0 ? shortcuts : null;
}

/** Sets the runtime phrases for this listing, unless they are already set. */
async function updatePhrases(shortcuts: Shortcut[], aliases: Alias[]): Promise<number> {
  const { phrases, skipped } = buildPhrases(shortcuts, aliases);
  const json = JSON.stringify(phrases);
  if (json !== lastPhrases) {
    await slova.phrases.set(phrases);
    lastPhrases = json;
    await slova.log(`${shortcuts.length} shortcuts, ${phrases.length} phrases`);
    for (const line of skipped) await slova.log(line);
  }
  return phrases.length;
}

/** Offers the user's folders (and «Без папки») to choose from. */
async function offerFolders(): Promise<void> {
  try {
    const folders = await slova.shortcuts.folders();
    await slova.settings.setOptions("folders", [
      ...unique(folders.filter((f) => f !== NO_FOLDER_NAME)),
      { value: NO_FOLDER_NAME, label: "Без папки" },
    ]);
  } catch (error) {
    // The choices of the last good listing stay.
    await slova.log(`listing the folders failed: ${String(error)}`);
  }
}

slova.plugin({
  setup: async () => {
    await offerFolders();
    const folders = await readFolders();
    if (folders.length === 0) {
      await slova.phrases.set([]);
      lastPhrases = "[]";
      await slova.log("no folders chosen: no phrases");
      return;
    }
    const shortcuts = await listFolders(folders);
    // None could be listed: throw, so the phrases of the last good listing stay.
    if (shortcuts === null) throw new Error(`no chosen folder could be listed: ${folders.join(", ")}`);
    await updatePhrases(shortcuts, readAliases(await slova.settings.get("aliases")));
  },

  actions: {
    run_shortcut: async (args: { folder?: string; name?: string; query?: string }) => {
      const folders = await readFolders();
      if (folders.length === 0) return slova.error(NO_FOLDERS);
      const aliases = readAliases(await slova.settings.get("aliases"));

      let target: Shortcut | null = null;
      const folder = String(args.folder ?? "").trim();
      const name = String(args.name ?? "").trim();
      if (folder && name && folders.includes(folder)) target = { folder, name };

      if (!target) {
        // A spoken name, or a name without a chosen folder (an older phrase).
        const query = String(args.query ?? "").trim() || name;
        if (!query) return slova.text("Какую быструю команду запустить? Скажите её название.");
        const shortcuts = await listFolders(folders);
        if (shortcuts === null) return slova.error(FOLDERS_MISSING);
        if (shortcuts.length === 0) return slova.error(NO_SHORTCUTS);
        await updatePhrases(shortcuts, aliases);
        const found = findShortcut(query, allCandidates(shortcuts, aliases));
        if (found.kind === "none") {
          const where = folders.length === 1 ? `в папке ${folderNames(folders)}` : "в выбранных папках";
          return slova.error(`Нет быстрой команды «${query}» ${where}.`);
        }
        if (found.kind === "many") {
          const list = found.names
            .slice(0, 3)
            .map((k) => {
              const s = shortcutOf(k);
              return folders.length === 1 ? `«${s.name}»` : `«${s.name}» (${folderNames([s.folder])})`;
            })
            .join(", ");
          return slova.error(`«${query}» похоже на несколько быстрых команд: ${list}. Скажите название точнее.`);
        }
        target = shortcutOf(found.name);
      }

      let output: string;
      try {
        output = await slova.shortcuts.run(target.folder, target.name, null, { timeoutMs: RUN_TIMEOUT_MS });
      } catch (error) {
        await slova.log(`«${target.name}» in «${target.folder}» failed: ${String(error)}`);
        // A phrase can outlive its shortcut (renamed or moved): say so, and
        // drop the phrase.
        const shortcuts = await listFolders(folders);
        const still = (shortcuts ?? []).some(
          (s) => s.folder === target!.folder && normalizeShortcutWords(s.name) === normalizeShortcutWords(target!.name),
        );
        if (shortcuts !== null && !still) {
          await updatePhrases(shortcuts, aliases);
          return slova.error(`Быстрой команды «${target.name}» больше нет в папке ${folderNames([target.folder])}.`);
        }
        return slova.error(`Быстрая команда «${target.name}» не сработала.`);
      }
      const text = String(output ?? "").trim();
      const data = parseData(text);
      if (data) {
        await slova.log(`«${target.name}» answered with data, not text: ${text.slice(0, 500)}`);
        if (!data.ok) return slova.error(`Быстрая команда «${target.name}» не сработала.`);
      } else if (text) {
        return slova.text(text);
      }
      if ((await slova.settings.get("show_shortcut_success")) === false) return slova.done();
      return successCard(target.name);
    },
  },
});
