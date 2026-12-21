// A missing entry means allowed. Zero means permanent. All other values are
// absolute deadlines so sleeping or restarting never extends a block.
export function deadline(amount, unit, now = Date.now()) {
  if (unit === "forever") return 0;
  const minutes = { minutes: 1, hours: 60, days: 1440 }[unit];
  const until = now + amount * minutes * 60000;
  if (
    !Number.isSafeInteger(amount) ||
    amount < 1 ||
    !Number.isSafeInteger(until) ||
    until > 8640000000000000
  )
    throw new RangeError("Invalid duration");
  return until;
}

// Keep existing per-service permanent lists in their original format.
// A timed block must never be interpreted as permanent by an older build.
function permanent(settings, scope) {
  return settings[scope.slice(0, -1)]?.[scope.slice(-1)] ?? [];
}

export function blockedUntil(settings, scope, key, now = Date.now()) {
  const end = settings.blocks?.[scope]?.[key];
  if (end === 0 || end > now) return end;
  return permanent(settings, scope).includes(key) ? 0 : null;
}

export function blockEntries(settings, scope, now = Date.now()) {
  const keys = new Set([
    ...permanent(settings, scope),
    ...Object.keys(settings.blocks?.[scope] ?? {}),
  ]);
  return Array.from(keys, (key) => ({
    key,
    until: blockedUntil(settings, scope, key, now),
  })).filter((entry) => entry.until !== null);
}

export function setBlock(settings, scope, key, until) {
  const list = permanent(settings, scope);
  const index = list.indexOf(key);
  if (index >= 0) list.splice(index, 1);
  const groups = (settings.blocks ??= {});
  const group = (groups[scope] ??= {});
  delete group[key];
  if (until === 0) list.push(key);
  else if (until !== null) group[key] = until;
  if (!Object.keys(group).length) delete groups[scope];
}

// One timer serves every subscription. Policy decisions also check the
// deadline directly in case a background window's timer is throttled.
export function pruneBlocks(settings, now = Date.now()) {
  let next = Infinity,
    changed = false;
  for (const [scope, group] of Object.entries(settings.blocks ?? {})) {
    for (const [key, end] of Object.entries(group)) {
      if (end === 0) continue;
      if (Number.isSafeInteger(end) && end > now) next = Math.min(next, end);
      else {
        delete group[key];
        changed = true;
      }
    }
    if (!Object.keys(group).length) delete settings.blocks[scope];
  }
  return { next, changed };
}
