/// <reference path="../slova.d.ts" />
// Shortcuts: runs the user's Apple Shortcuts from one folder, named in the
// settings. Only shortcuts in that folder run: the host refuses any other.
//
// - `setup` lists the folder and turns every shortcut's name, and every
//   phrase of the "aliases" setting, into a runtime phrase that passes the
//   folder's spelling of the name as `args.name`. It runs when the plugin
//   loads and after the user saves the settings.
// - «запусти быструю команду {query}» and the like pass the spoken name as
//   `args.query`; it is matched against the names and the alias phrases the
//   way hey-cmd did: exact first, then close spellings (Levenshtein, at most
//   20% of the phrase). Unknown or ambiguous is an error, never a guess.
// - A shortcut's text output is the answer; none, or data (JSON), is «done»,
//   unless the data says `"ok": false`: then it is an error.
// - Anything the user can fix or should know about (no folder, an unknown
//   or ambiguous name, a shortcut gone or failed) is `slova.error` with a
//   Russian sentence. Only a failed listing in `setup` throws, so the
//   phrases of the last good listing stay.
// - Any action that lists the folder updates the runtime phrases when the
//   folder changed, and «обнови быстрые команды» does it on request.

type Alias = { phrases: string[]; shortcut: string };
type Candidate = { phrase: string; name: string };
type Found = { kind: "one"; name: string } | { kind: "none" } | { kind: "many"; names: string[] };

const PLUGIN = "«Быстрые команды»";
const MAX_PHRASES = 500;
const MAX_PHRASE_LENGTH = 200;
const RUN_TIMEOUT_MS = 14_000;

/** The runtime phrases last set, as JSON, so an unchanged list isn't set again. */
let lastPhrases: string | null = null;

/** Lower case, «ё» as «е», punctuation and symbols (emoji too) as spaces. */
function normalize(text: string): string {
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
  const needle = normalize(spoken);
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

/** Each name as its own phrase. */
function nameCandidates(names: string[]): Candidate[] {
  return names.map((name) => ({ phrase: normalize(name), name })).filter((c) => c.phrase);
}

/** The rows of the "aliases" setting that have phrases and a shortcut. */
function readAliases(rows: SlovaSettingValue): Alias[] {
  const aliases: Alias[] = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const shortcut = String(row.shortcut ?? "").trim();
    const phrases = unique(String(row.phrases ?? "").split(/[,;\n]/).map(normalize).filter(Boolean));
    if (shortcut && phrases.length > 0) aliases.push({ phrases, shortcut });
  }
  return aliases;
}

/**
 * Names and alias phrases, for matching a spoken `query`. As with the
 * runtime phrases, a name keeps its phrase and the first alias keeps one
 * that two aliases share.
 */
function allCandidates(names: string[], aliases: Alias[]): Candidate[] {
  const byName = nameCandidates(names);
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
 * The runtime phrases for a folder's names and the aliases, plus why any
 * were left out. A name runs itself; an alias runs its shortcut by the
 * folder's spelling, or, when the folder has no such shortcut, passes it as
 * `query` so the action says so. Earlier phrases win over later ones, and a
 * phrase shared by two shortcuts' names is dropped.
 */
function buildPhrases(names: string[], aliases: Alias[]): { phrases: SlovaRuntimePhrase[]; skipped: string[] } {
  const skipped: string[] = [];
  const owners = new Map<string, string[]>();
  for (const c of nameCandidates(names)) owners.set(c.phrase, unique([...(owners.get(c.phrase) ?? []), c.name]));

  const phrases: SlovaRuntimePhrase[] = [];
  const taken = new Set<string>();
  const add = (phrase: string, args: { [key: string]: string }, why: string) => {
    if (taken.has(phrase)) return void skipped.push(`skipped «${phrase}» (${why}): the phrase is taken`);
    if (phrase.length > MAX_PHRASE_LENGTH) {
      return void skipped.push(`skipped «${phrase.slice(0, 40)}…» (${why}): too long`);
    }
    taken.add(phrase);
    phrases.push({ phrase, action: "run_shortcut", args, lang: languageOf(phrase) });
  };

  for (const [phrase, owned] of owners) {
    if (owned.length > 1) {
      taken.add(phrase);
      skipped.push(`«${phrase}»: names ${owned.length} shortcuts (${owned.join(", ")})`);
      continue;
    }
    add(phrase, { name: owned[0] }, "a name");
  }
  const byName = nameCandidates(names);
  for (const alias of aliases) {
    const target = findShortcut(alias.shortcut, byName);
    const args: { [key: string]: string } = target.kind === "one" ? { name: target.name } : { query: alias.shortcut };
    if (target.kind !== "one") {
      skipped.push(`alias of «${alias.shortcut}»: no single shortcut of that name in the folder; its phrases will say so`);
    }
    for (const phrase of alias.phrases) add(phrase, args, `alias of «${alias.shortcut}»`);
  }
  if (phrases.length > MAX_PHRASES) {
    skipped.push(`${phrases.length - MAX_PHRASES} phrases past the limit of ${MAX_PHRASES}`);
    phrases.length = MAX_PHRASES;
  }
  return { phrases, skipped };
}

/** 1 быстрая команда, 2 быстрые команды, 5 быстрых команд. */
function shortcutsCount(n: number): string {
  const last = n % 10;
  const teen = n % 100 >= 11 && n % 100 <= 14;
  if (last === 1 && !teen) return `${n} быстрая команда`;
  if (last >= 2 && last <= 4 && !teen) return `${n} быстрые команды`;
  return `${n} быстрых команд`;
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

async function readFolder(): Promise<string> {
  return String((await slova.settings.get("folder")) ?? "").trim();
}

const NO_FOLDER =
  `Папка не выбрана. Укажите папку из приложения «Быстрые команды» в настройках плагина ${PLUGIN}.`;

function noShortcutsText(folder: string): string {
  return `В папке «${folder}» нет быстрых команд. Добавьте их в приложении «Быстрые команды».`;
}

function folderMissingText(folder: string): string {
  return `Не получилось открыть папку «${folder}» в «Быстрых командах». Проверьте её название в настройках плагина ${PLUGIN}.`;
}

/** The folder's shortcut names, or null when it can't be listed. */
async function listFolder(folder: string): Promise<string[] | null> {
  try {
    return await slova.shortcuts.list(folder);
  } catch (error) {
    await slova.log(`listing the folder failed: ${String(error)}`);
    return null;
  }
}

/** Sets the runtime phrases for this listing, unless they are already set. */
async function updatePhrases(names: string[], aliases: Alias[]): Promise<number> {
  const { phrases, skipped } = buildPhrases(names, aliases);
  const json = JSON.stringify(phrases);
  if (json !== lastPhrases) {
    await slova.phrases.set(phrases);
    lastPhrases = json;
    await slova.log(`${names.length} shortcuts, ${phrases.length} phrases`);
    for (const line of skipped) await slova.log(line);
  }
  return phrases.length;
}

slova.plugin({
  setup: async () => {
    const folder = await readFolder();
    if (!folder) {
      await slova.phrases.set([]);
      lastPhrases = "[]";
      await slova.log("no folder in the settings: no phrases");
      return;
    }
    // A failed listing throws, so the phrases of the last good one stay.
    const names = await slova.shortcuts.list(folder);
    await updatePhrases(names, readAliases(await slova.settings.get("aliases")));
  },

  actions: {
    run_shortcut: async (args: { name?: string; query?: string }) => {
      const folder = await readFolder();
      if (!folder) return slova.error(NO_FOLDER);
      const aliases = readAliases(await slova.settings.get("aliases"));

      let name = String(args.name ?? "").trim();
      if (!name) {
        const query = String(args.query ?? "").trim();
        if (!query) return slova.text("Какую быструю команду запустить? Скажите её название.");
        const names = await listFolder(folder);
        if (names === null) return slova.error(folderMissingText(folder));
        if (names.length === 0) return slova.error(noShortcutsText(folder));
        await updatePhrases(names, aliases);
        const found = findShortcut(query, allCandidates(names, aliases));
        if (found.kind === "none") return slova.error(`Нет быстрой команды «${query}» в папке «${folder}».`);
        if (found.kind === "many") {
          const list = found.names.slice(0, 3).map((n) => `«${n}»`).join(", ");
          return slova.error(`«${query}» похоже на несколько быстрых команд: ${list}. Скажите название точнее.`);
        }
        name = found.name;
      }

      await slova.status(`Запускаю «${name}»…`.slice(0, 120));
      let output: string;
      try {
        output = await slova.shortcuts.run(folder, name, null, { timeoutMs: RUN_TIMEOUT_MS });
      } catch (error) {
        await slova.log(`«${name}» failed: ${String(error)}`);
        // A phrase can outlive its shortcut (renamed or moved): say so, and
        // drop the phrase.
        const names = await listFolder(folder);
        if (names !== null && !names.some((n) => normalize(n) === normalize(name))) {
          await updatePhrases(names, aliases);
          return slova.error(`Быстрой команды «${name}» больше нет в папке «${folder}».`);
        }
        return slova.error(`Быстрая команда «${name}» не сработала.`);
      }
      const text = String(output ?? "").trim();
      const data = parseData(text);
      if (data) {
        await slova.log(`«${name}» answered with data, not text: ${text.slice(0, 500)}`);
        return data.ok ? slova.done() : slova.error(`Быстрая команда «${name}» не сработала.`);
      }
      return text ? slova.text(text) : slova.done();
    },

    refresh_shortcuts: async () => {
      const folder = await readFolder();
      if (!folder) return slova.error(NO_FOLDER);
      await slova.status("Читаю папку…");
      const names = await listFolder(folder);
      if (names === null) return slova.error(folderMissingText(folder));
      lastPhrases = null;
      await updatePhrases(names, readAliases(await slova.settings.get("aliases")));
      // The folder was read: an empty one is the answer, not a failure.
      if (names.length === 0) return slova.text(noShortcutsText(folder));
      return slova.text(`Готово: в папке «${folder}» ${shortcutsCount(names.length)}.`);
    },
  },
});
