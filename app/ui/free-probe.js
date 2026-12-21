import { blockEntries } from "./blocklist.js";

export function excludedNodes(settings, profile) {
  const skip = new Set();
  settings.filters.forEach((enabled, i) => {
    if (!enabled) return;
    for (const { key } of blockEntries(settings, "banned" + i)) {
      try {
        const [id, name] = JSON.parse(key);
        if (id === profile && typeof name === "string") skip.add(name);
      } catch {
        /* Ignore malformed entries from legacy settings. */
      }
    }
  });
  return [...skip];
}

export function rankProbes(rows) {
  const passed = [],
    failed = [];
  for (const row of rows) {
    if (row.status === 204 && Number.isFinite(row.ms) && row.ms > 0)
      passed.push(row);
    else failed.push(row);
  }
  passed.sort((a, b) => a.ms - b.ms || a.name.localeCompare(b.name));
  const byName = new Map(
    [...passed, ...failed].map((row, i) => [
      row.name,
      { row, rank: i, ok: i < passed.length },
    ]),
  );
  return { passed, failed, byName };
}
