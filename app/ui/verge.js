import { t } from "./i18n.js";
import { decodeChain } from "./chain.js";
export const call = async (name, args = {}) => {
  try {
    return await window.__TAURI__.core.invoke(name, args);
  } catch (e) {
    throw Error(t(e?.detail || e?.message || String(e)));
  }
};
const plugin = (name, args) => call("plugin:mihomo|" + name, args);
const patch = (payload) => call("patch_verge_config", { payload });
const infoRow =
  /剩余流量|流量剩余|距离重置|重置剩余|流量重置|到期时间|套餐到期|官网|有效期至|traffic left|expire date|reset in/i;
export function selection(view, mode, preferred) {
  const selectors = (
    mode === "global" ? [view?.global] : view?.groups || []
  ).filter((g) => g?.type === "Selector" && !g.hidden && g.now);
  const groups = selectors.map((g) => g.name);
  const g =
    selectors.find((g) => g.name === preferred) ||
    selectors.find((g) =>
      g.members.some(
        (m) =>
          m.kind === "node" &&
          view.records[m.recordId]?.source &&
          !/^(direct|reject.*|pass|compatible|dns)$/i.test(
            view.records[m.recordId].type,
          ),
      ),
    ) ||
    selectors[0];
  const choices =
    g?.members.filter(
      (m) => m.kind !== "unresolved" && !infoRow.test(m.name),
    ) || [];
  const sources = new Map();
  for (const m of choices) {
    const record = view.records[m.recordId];
    if (
      m.kind === "node" &&
      record &&
      !/^(direct|reject.*|pass|compatible|dns)$/i.test(record.type)
    )
      sources.set(m.name, record.source);
  }
  return {
    groups,
    group: g?.name || "",
    current: g?.now || "",
    nodes: choices.map((m) => m.name),
    sources,
  };
}
async function snapshot(preferred) {
  const [profiles, config, base, view, version] = await Promise.all([
    call("get_profiles"),
    call("get_verge_config"),
    plugin("get_base_config").catch(() => null),
    call("get_proxy_view").catch(() => null),
    plugin("get_version").catch(() => null),
  ]);
  const mode =
    base?.mode ||
    (await call("get_clash_mode").catch(() => null))?.toLowerCase() ||
    "rule";
  const items = (profiles.items || []).filter(
    (p) => p.uid && ["local", "remote"].includes(p.type),
  );
  const savedChain = config.netswitch_chain || [];
  const chain = decodeChain(savedChain, profiles.current);
  const selected = selection(view, mode, chain?.group || preferred);
  if (chain?.tag)
    selected.nodes = selected.nodes.filter(
      (n) => n !== chain.target && n !== chain.tag + "-in",
    );
  return {
    httpGuard: config.silkite_http_guard !== false,
    ruleSets: Array.isArray(config.silkite_rules) ? config.silkite_rules : [],
    savedChain,
    chain,
    running: !!base && !!base.mixedPort,
    version: version?.version,
    mode,
    port: base?.mixedPort,
    system: !!config.enable_system_proxy,
    tun: base?.tun?.enable ?? !!config.enable_tun_mode,
    active: profiles.current || "",
    updated: items.find((p) => p.uid === profiles.current)?.updated,
    profiles: items.map((p) => ({
      id: p.uid,
      name: p.name || p.uid,
      remote: p.type === "remote",
      updated: p.updated,
    })),
    ...selected,
  };
}
async function selectProfile(id) {
  const result = await call("patch_profiles_config", {
    profiles: { current: id },
  });
  if (result?.status !== "valid")
    throw Error(t("订阅未能应用，请检查配置或稍后再试"));
}
async function measure(state, names) {
  return Promise.all(
    names.slice(0, 8).map(async (name) => {
      const source = state.sources.get(name);
      if (!source) return { name, ms: null };
      const endpoint =
        source.kind === "provider"
          ? "healthcheck_node_in_provider"
          : "delay_proxy_by_name";
      const result = await plugin(endpoint, {
        proxyName: source.proxyName,
        providerName: source.providerName,
        testUrl: "https://www.gstatic.com/generate_204",
        timeout: 3500,
      }).catch(() => null);
      return { name, ms: result?.delay || null };
    }),
  );
}
// Write both flags together so the core never receives two separate toggles.
const access = (target) => ({
  enable_tun_mode: target === "tun",
  enable_system_proxy: target === "system",
});
async function selectAccess(target, state, settings) {
  const previous = state.tun ? "tun" : state.system ? "system" : null;
  const direct = target && state.mode === "direct";
  if (direct) await call("patch_clash_mode", { payload: "rule" });
  try {
    await patch(access(target));
    const current = await snapshot(settings.group);
    if (
      current.system !== (target === "system") ||
      current.tun !== (target === "tun") ||
      (target && !current.running)
    )
      throw Error(
        target === "tun"
          ? t("TUN 未就绪，请检查系统服务和权限")
          : t("连接方式未生效"),
      );
    return current;
  } catch (error) {
    // Verge can report success but immediately turn off an unavailable TUN.
    try {
      await patch(access(previous));
      if (direct) await call("patch_clash_mode", { payload: "direct" });
    } catch {
      throw Error(t("无法还原连接方式，请检查系统代理和 TUN 状态"));
    }
    throw error;
  }
}
export async function invoke(op, args, state, settings) {
  const { id, name, input } = args;
  switch (op) {
    case "language":
      return patch({ language: args.language });
    case "httpGuard":
      await patch({ silkite_http_guard: args.on });
      break;
    case "probeFree": {
      const onEvent = new window.__TAURI__.core.Channel();
      onEvent.onmessage = args.progress;
      return call("probe_free_nodes", {
        profile: args.id,
        skip: args.skip,
        onEvent,
      });
    }
    case "stopProbe":
      return call("stop_free_probe");
    case "inspectFree":
      return call("inspect_free_nodes", { input });
    case "check":
      return call("net_check");
    case "measure":
      return measure(state, args.names);
    case "inspect": {
      const list = await call("manage_net_clients", {
        ...args,
        operation: "inspect",
      });
      let i = 0;
      return [args.codex, args.antigravity].map(
        (on) => on && list[i++] === "running",
      );
    }
    case "power":
      return call("manage_net_clients", args);
    case "restart":
      return call("manage_net_clients", { ...args, operation: "restart" });
    case "show": {
      const win = window.__TAURI__.window.getCurrentWindow();
      await win.show();
      await win.unminimize();
      await win.setFocus();
      return;
    }
    case "state":
      break;
    case "chainNodes":
      return call("net_chain_nodes", { profile: args.profile });
    case "rules":
      return patch({ silkite_rules: args.sets });
    case "chain":
      return patch({ netswitch_chain: args.links });
    case "node":
      if (!state.group || state.mode === "direct")
        throw Error(t("请先选择规则或全局模式及手动代理组"));
      if (args.group && state.group !== args.group)
        throw Error(t("代理组已改变，请重新检测"));
      await call("switch_proxy_node", {
        groupName: state.group,
        proxyName: name,
        unfix: false,
      });
      return { current: name };
    case "exclusive":
      await patch({ enable_system_proxy: false });
      break;
    case "tun":
    case "system":
      return selectAccess(args.on ? op : null, state, settings);
    case "mode":
      await call("patch_clash_mode", { payload: args.mode });
      break;
    case "connect":
      if (!state.active) throw Error(t("请先选择订阅"));
      if (!state.running) await call("restart_core");
      return selectAccess(state.tun ? "tun" : "system", state, settings);
    case "disconnect":
      return selectAccess(null, state, settings);
    case "profile":
      await selectProfile(id);
      break;
    case "delete":
      await call("delete_profile", { index: id });
      break;
    case "saveFree":
      await call("create_profile", {
        item: { type: "local", name: "[Free] " + name.slice(0, 40) },
        fileData: input,
      });
      break;
    case "import": {
      if (id) {
        await call("update_profile", { index: id, option: null });
        break;
      }
      const text = input.trim(),
        remote = text.startsWith("https://");
      if (!text || new TextEncoder().encode(text).length > 8388608)
        throw Error(t("配置为空或超过 8 MiB"));
      if (remote && /[\r\n]/.test(text))
        throw Error(t("请输入单个 HTTPS 链接"));
      const item = remote
        ? {
            type: "remote",
            name,
            url: new URL(text).href,
            option: { with_proxy: true },
          }
        : { type: "local", name };
      await call("create_profile", { item, fileData: remote ? null : text });
      if (!state.active) {
        const list = await call("get_profiles");
        const added = list.items?.find(
          (p) =>
            p.type === item.type &&
            p.uid &&
            !state.profiles.some((old) => old.id === p.uid),
        );
        if (added) await selectProfile(added.uid);
      }
      break;
    }
    default:
      throw Error(t("未知操作"));
  }
  return snapshot(settings.group);
}
