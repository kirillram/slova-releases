/// <reference path="../slova.d.ts" />
// Smart-home scenes: the user lists scenes in the settings, each with a
// name, the phrases that run it and an address. Saying a phrase sends
// POST <address> with the JSON body {"scene": "<name>"}.
//
// `setup` turns the settings into runtime phrases (it runs again whenever
// the user saves the settings). The action reads the settings itself rather
// than trusting anything `setup` left behind.

type Scene = { scene: string; phrases: string[]; url: string };

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[?!.,;:«»"“”{}]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The scenes from the settings that have a name and an address. */
async function readScenes(): Promise<Scene[]> {
  const rows = (await slova.settings.get("scenes")) as SlovaRow[] | null;
  const scenes: Scene[] = [];
  for (const row of rows ?? []) {
    const scene = String(row.scene ?? "").trim();
    const url = String(row.url ?? "").trim();
    if (!scene || !url) continue;
    const phrases = String(row.phrases ?? "")
      .split(/[,;\n]/)
      .map(normalize)
      .filter(Boolean);
    scenes.push({ scene, phrases, url });
  }
  return scenes;
}

/** The scene a spoken name or phrase means: by its name first, then by a phrase. */
function findScene(scenes: Scene[], spoken: string): Scene | null {
  const wanted = normalize(spoken);
  return (
    scenes.find((s) => normalize(s.scene) === wanted) ??
    scenes.find((s) => s.phrases.includes(wanted)) ??
    null
  );
}

/** «hub.local/api» → «http://hub.local/api»; anything else as typed. */
function withScheme(url: string): string {
  return /^https?:\/\//i.test(url) ? url : `http://${url}`;
}

function languageOf(phrase: string): string {
  return /[а-яё]/i.test(phrase) ? "ru" : /[a-z]/i.test(phrase) ? "en" : "ru";
}

slova.plugin({
  setup: async () => {
    const seen = new Set<string>();
    const list: SlovaRuntimePhrase[] = [];
    for (const { scene, phrases } of await readScenes()) {
      for (const phrase of phrases) {
        if (seen.has(phrase) || phrase.length > 200) continue;
        seen.add(phrase);
        list.push({ phrase, action: "iot_scene", args: { scene }, lang: languageOf(phrase) });
      }
    }
    await slova.phrases.set(list.slice(0, 500));
    await slova.log(`${list.length} scene phrases`);
  },
  actions: {
    iot_scene: async (args: { scene?: string }) => {
      const spoken = String(args.scene ?? "").trim();
      const scenes = await readScenes();
      if (scenes.length === 0) {
        return slova.error("Сцен пока нет. Добавьте их в настройках плагина «Сцены дома»: название, фразы и адрес.");
      }
      const scene = findScene(scenes, spoken);
      if (!scene) {
        return slova.error(`Не знаю сцену «${spoken}». Добавьте её в настройках плагина «Сцены дома».`);
      }

      await slova.status(`Сцена «${scene.scene}»…`.slice(0, 120));
      const url = withScheme(scene.url);
      let answer: SlovaFetchResponse;
      try {
        answer = await slova.fetch(url, { method: "POST", body: { scene: scene.scene } });
      } catch (error) {
        await slova.log(`POST ${url} failed: ${String(error)}`);
        return slova.error(`Не удалось связаться с умным домом по адресу ${url}. Проверьте адрес в настройках.`);
      }
      if (!answer.ok) {
        return slova.error(`Умный дом ответил ошибкой ${answer.status} на сцену «${scene.scene}».`);
      }
      return slova.done();
    },
  },
});
