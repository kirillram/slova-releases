/// <reference path="../slova.d.ts" />
// Google: «загугли …», «как выглядит …», «где находится …».
//
// Each action opens one Google page in the default browser: the results
// page, Google Images or Google Maps. Nothing is fetched: the browser shows
// the page, so the plugin needs only the "open" permission for
// www.google.com.

const PAGES = {
  google_search: "https://www.google.com/search?q=",
  google_images: "https://www.google.com/search?tbm=isch&q=",
  google_maps: "https://www.google.com/maps/search/?api=1&query=",
} as const;

type Page = keyof typeof PAGES;

// Words at the ends of the slot that are politeness, not the query.
const EDGE_FILLER = new Set(["пожалуйста", "please"]);

/** The query without punctuation and filler words at its ends. */
function cleanQuery(raw: string): string {
  const words = raw
    .replace(/^[\s?!.,;:«»"“”]+|[\s?!.,;:«»"“”]+$/g, "")
    .split(/\s+/)
    .filter(Boolean);
  let start = 0;
  let end = words.length;
  while (start < end && EDGE_FILLER.has(words[start].toLowerCase())) start++;
  while (end > start && EDGE_FILLER.has(words[end - 1].toLowerCase())) end--;
  return words
    .slice(start, end)
    .join(" ")
    .replace(/[?!.,;:«»"“”]+$/, "");
}

/** The address of `page` for `query`. */
function address(page: Page, query: string): string {
  return PAGES[page] + encodeURIComponent(query);
}

async function show(page: Page, args: { query?: string }) {
  const query = cleanQuery(String(args.query ?? ""));
  if (!query) return slova.error("Не указано, что искать.");
  try {
    await slova.open(address(page, query));
  } catch (e) {
    await slova.log(`couldn't open ${page}: ${(e as Error).message}`);
    return slova.error("Не удалось открыть браузер.");
  }
  return slova.done();
}

slova.plugin({
  actions: {
    google_search: (args: { query?: string }) => show("google_search", args),
    google_images: (args: { query?: string }) => show("google_images", args),
    google_maps: (args: { query?: string }) => show("google_maps", args),
  },
});
