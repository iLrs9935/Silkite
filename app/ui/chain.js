import { t } from "./i18n.js";
import { blockedNode } from "./policy.js";
import { reachable } from "./recovery.js";

export function candidates(names, settings, id) {
  const now = Date.now();
  return names.filter((name) => !blockedNode(settings, id, name, now));
}

export function decodeChain(links, active) {
  const [
    owner,
    group,
    entry,
    exit,
    entryId = owner,
    exitId = owner,
    tag,
    previous,
  ] = links;
  return owner && owner === active
    ? {
        group,
        entry,
        exit,
        entryId,
        exitId,
        previous,
        tag,
        target: tag ? tag + "-out" : exit,
      }
    : null;
}

export const usingChain = (s) =>
  !!s.chain &&
  s.mode !== "direct" &&
  s.group === s.chain.group &&
  s.current === s.chain.target;

export async function enableChain(io, settings, entry, exit) {
  const previous = io.current();
  const { active, group, current, savedChain } = previous;
  if (
    previous.chain ||
    !active ||
    !group ||
    !current ||
    !previous.running ||
    previous.mode === "direct"
  )
    throw Error(t("请先选择可用的手动代理组"));
  for (const hop of [entry, exit]) {
    if (
      !hop?.name ||
      !previous.profiles.some((p) => p.id === hop.id) ||
      !candidates([hop.name], settings, hop.id).length
    )
      throw Error(t("请选择未屏蔽的入口和出口"));
  }
  if (entry.id === exit.id && entry.name === exit.name)
    throw Error(t("请选择两个不同的节点"));
  const tag = "NS-" + crypto.getRandomValues(new Uint32Array(2)).join("-");
  const links = [
    active,
    group,
    entry.name,
    exit.name,
    entry.id,
    exit.id,
    tag,
    current,
  ];
  const target = tag + "-out";
  await io.act("chain", { links }, t("正在配置链式代理"));
  try {
    await io.act("state");
    if (
      io.current().active !== active ||
      io.current().chain?.tag !== tag ||
      io.current().group !== group
    )
      throw Error(t("订阅或代理组已改变"));
    await io.act("node", { group, name: target });
    await io.act("state");
    if (!usingChain(io.current())) throw Error(t("出口节点未选中"));
    const samples = await io.check();
    const block = samples.find((r) => r.route?.includes(target) && r.block);
    if (block) throw Error(block.block);
    // Rules may route all three AI probes elsewhere. Test this exit explicitly in that case.
    if (!samples.some((r, i) => r.route?.includes(target) && reachable(r, i))) {
      const [result] = await io.act(
        "measure",
        { names: [target] },
        t("正在验证链路"),
      );
      if (!result?.ms) throw Error(t("链路未响应"));
    }
    return samples;
  } catch (error) {
    try {
      await io.act("chain", { links: savedChain || [] }, t("正在撤销链式代理"));
      await io.act("state");
      if (io.current().active === active && io.current().group === group) {
        await io.act("node", { group, name: current });
        await io.check().catch(() => {});
      }
    } catch {
      throw Error(t("链路设置未能还原，请检查当前订阅和节点"));
    }
    throw Error(error.message + t("，已撤销链式代理"));
  }
}

export async function disableChain(io, settings) {
  const { chain, active } = io.current();
  if (!chain) return;
  await io.act("chain", { links: [] }, t("正在关闭链式代理"));
  await io.act("state");
  const restored = io.current();
  if (
    chain.previous &&
    !(settings && blockedNode(settings, active, chain.previous)) &&
    restored.active === active &&
    restored.group === chain.group &&
    restored.current !== chain.previous &&
    restored.nodes.includes(chain.previous)
  )
    await io.act("node", { name: chain.previous, group: chain.group });
}
