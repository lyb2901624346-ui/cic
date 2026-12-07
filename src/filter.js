// Pluggable rule pipeline (bring your own domain rules)
// Defaults are transparent: everything passes, nothing is silently dropped.
export const DEFAULT_FILTER = {
  minTitleLength: 10,
  minScore: 0,
  includeKeywords: [],
  excludeKeywords: [],
};

export function filterItems(items, rules = DEFAULT_FILTER) {
  const inc = rules.includeKeywords.map((k) => k.toLowerCase());
  const exc = rules.excludeKeywords.map((k) => k.toLowerCase());

  return items.filter((item) => {
    const title = (item.title || "").trim();
    if (title.length < rules.minTitleLength) return false;
    if (rules.minScore > 0 && item.source === "hn" && (item.score || 0) < rules.minScore) {
      return false;
    }
    const haystack = `${title} ${item.url || ""}`.toLowerCase();
    if (exc.length > 0 && exc.some((k) => haystack.includes(k))) return false;
    if (inc.length > 0 && !inc.some((k) => haystack.includes(k))) return false;
    return true;
  });
}
