import { t } from "./i18n.js";
import { services } from "./regions.js";
import { blockedUntil } from "./blocklist.js";
export const identity = (id, name) => JSON.stringify([id, name]);
export function blockedNode(settings, id, name, now = Date.now()) {
  const key = identity(id, name);
  return services.some(
    (_, i) =>
      settings.filters[i] &&
      blockedUntil(settings, "banned" + i, key, now) !== null,
  );
}

export function serviceSettings(saved = {}) {
  const lists = (key) =>
    services.map((_, i) =>
      Array.isArray(saved[key]?.[i]) ? [...saved[key][i]] : [],
    );
  return {
    ...saved,
    blocks: structuredClone(saved.blocks ?? {}),
    auto: saved.auto ?? true,
    filters: services.map((_, i) => saved.filters?.[i] ?? true),
    banned: lists("banned"),
    ips: lists("ips"),
  };
}
// Both Google services can use the same diagnostic only when their respective chains match.
export const observations = (exit) =>
  services.map(({ source }, i) =>
    exit?.paths?.[i] === "matched" ? exit[source] : undefined,
  );

// Google's IP diagnostic and the licensed API can disagree. Remember only
// the matched route in this profile, never ban a country or the inferred IP.
export function agentAvoidance() {
  const denied = new Map();
  function observe(id, exit, now = Date.now()) {
    for (const [k, v] of denied) if (v.until <= now) denied.delete(k);
    const event = exit.agentRefusal,
      route = exit.routes?.[1];
    if (
      event?.scope === "matched" &&
      (!route?.length ||
        !Number.isFinite(event.at) ||
        event.at > now ||
        now - event.at > 125000)
    ) {
      exit.agentRefusal = null;
      return;
    }
    if (!route?.length) return;
    const key = JSON.stringify([id, route]);
    const ip = observations(exit)[1]?.ip;
    if (event?.scope === "matched" && denied.get(key)?.event.at !== event.at) {
      denied.set(key, {
        event,
        ip,
        until: event.at + 15 * 60000,
        id,
        node: route[0],
      });
    }
    const cached = denied.get(key);
    if (!cached) return;
    if (cached.ip && ip && cached.ip !== ip) {
      denied.delete(key);
      exit.agentRefusal = null;
      return;
    }
    exit.agentRefusal = cached.event;
  }
  return {
    observe,
    skip: (id, node, now = Date.now()) =>
      Array.from(denied.values()).some(
        (item) => item.id === id && item.node === node && item.until > now,
      ),
  };
}

export function uncertainty(exit, i) {
  if (exit?.paths?.[i] === "split") return t("检测与服务分流");
  const geo = exit?.[services[i].source];
  if (!geo?.ip) return t("出口未知");
  if (exit.paths?.[i] !== "matched") return t("线路未核实");
  if (!geo.country) return t("地区未知");
  return "";
}
export function reasons(exit, settings, id, name, now = Date.now()) {
  return observations(exit).map((geo, i) => {
    const route = exit?.routes?.[i];
    const nodes = route?.length ? route : [name];
    const matches = (scope) =>
      nodes.some(
        (n) =>
          n && blockedUntil(settings, scope, identity(id, n), now) !== null,
      );
    if (!settings.filters[i]) return "";
    if (matches("banned" + i)) return t("节点已屏蔽");
    if (i === 1 && exit?.agentRefusal?.scope === "matched") {
      const code = exit.agentRefusal.country;
      return t("Antigravity 地区被拒") + (code ? " · " + code : "");
    }
    if (!geo) return "";
    if (blockedUntil(settings, "ips" + i, geo.ip, now) !== null)
      return t("IP 已屏蔽");
    if (!geo.country) return "";
    if (!services[i].regions.has(geo.country))
      return t(services[i].label) + t(" 地区受限");
    return "";
  });
}
export function applyPolicy(results, exit, settings, id, name) {
  const blocks = reasons(exit, settings, id, name);
  return results.slice(0, services.length).map((r, i) => ({
    ...r,
    block: blocks[i],
    ...(i === 1 && exit.agentRefusal ? { refusal: exit.agentRefusal } : {}),
    unverified: settings.filters[i] ? uncertainty(exit, i) : "",
  }));
}
export async function shortlist(io, settings, id, names, exclude = "") {
  const now = Date.now();
  const pool = names.filter(
    (n) =>
      n !== exclude &&
      !(settings.filters[1] && io.skipAgent?.(id, n)) &&
      !blockedNode(settings, id, n, now),
  );
  const width = Math.min(8, pool.length);
  const ranked = [];
  for (let round = 0; round < 6 && ranked.length < 3; round++) {
    const batch = [];
    for (let j = 0; j < width; j++) {
      const index = Math.floor((j * pool.length) / width) + round;
      if (index < Math.floor(((j + 1) * pool.length) / width))
        batch.push(pool[index]);
    }
    if (!batch.length) break;
    if (io.stopped()) throw Error(t("已取消"));
    const measured = await io.act("measure", { names: batch });
    ranked.push(...measured.filter((row) => row.ms > 0));
  }
  if (io.stopped()) throw Error(t("已取消"));
  return ranked
    .sort((a, b) => a.ms - b.ms)
    .slice(0, 3)
    .map((row) => row.name);
}
