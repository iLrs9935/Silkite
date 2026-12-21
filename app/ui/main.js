import { excludedNodes, rankProbes } from "./free-probe.js";
import { languages, locale, setLanguage, t } from "./i18n.js";
import {
  applyPolicy,
  agentAvoidance,
  blockedNode,
  identity,
  observations,
  serviceSettings,
  reasons,
  uncertainty,
} from "./policy.js";
import {
  blockEntries,
  blockedUntil,
  deadline,
  pruneBlocks,
  setBlock,
} from "./blocklist.js";
import { readProfile } from "./import.js";
import { services } from "./regions.js";
import {
  failureGuard,
  recoverySettings,
  limits,
  powerLabels,
  connected,
  connectionChanged,
  recover,
  reachable,
  recoveryChecks,
} from "./recovery.js";
import {
  prepareTunnel,
  changeService,
  serviceAction,
  serviceLabels,
  serviceStatus,
} from "./system-service.js";
import { call, invoke } from "./verge.js";
import { candidates, enableChain, disableChain, usingChain } from "./chain.js";
import { trafficMeter } from "./traffic.js";
const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const settings = serviceSettings({
  group: "",
  language: "",

  restart: false,
  backup: "",
  lastRestart: 0,
  ...JSON.parse(
    localStorage.getItem("silkite.settings") ||
      localStorage.getItem("netswitch.next") ||
      "{}",
  ),
});
setLanguage(settings.language);
const guard = failureGuard();
const agentRoutes = agentAvoidance();
const mac = /Mac/i.test(navigator.platform);
Object.assign(settings, recoverySettings(settings));
if (mac && settings.powerAction === "hibernate") {
  settings.powerEnabled = false;
  settings.powerAction = "sleep";
}
const save = () =>
  localStorage.setItem("silkite.settings", JSON.stringify(settings));
const pages = [
  ["连接", "概览", "M3 12h4l3-8 4 16 3-8h4"],
  ["节点", "线路", "M4 4h6v6H4z M14 14h6v6h-6z M10 7h7v7 M7 10v7h7"],
  ["订阅", "订阅管理", "M3 7l9-4 9 4-9 4z M3 12l9 4 9-4 M3 17l9 4 9-4"],
  ["恢复记录", "历史", "M3 10a9 9 0 1 1 1 7 M3 4v6h6 M12 7v5l4 2"],
  [
    "偏好设置",
    "设置",
    "M3 7h4m4 0h10 M3 17h10m4 0h4 M7 5h4v4H7z M13 15h4v4h-4z",
  ],
  ["规则集", "分流", "M4 5h16M4 12h16M4 19h16M8 3v4m8 3v4m-6 3v4"],
];
const icon = (d) =>
  `<svg viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"><path d="${d}"/></svg>`;
// Move two complete swells, keeping all sixteen strokes static within them.
const swell = (id, curve) =>
  `<svg class="waves" viewBox="-64 -24 928 248" preserveAspectRatio="none" aria-hidden="true" fill="none" stroke-width=".95" stroke="url(#${id})">
    <defs>
      <linearGradient id="${id}">
        <stop offset=".17" stop-color="currentColor" stop-opacity="0"/>
        <stop offset=".4" stop-color="currentColor"/>
      </linearGradient>
    </defs>
    ${Array.from({ length: 8 }, (_, i) => `<path d="${curve(i)}"/>`).join(
      "",
    )}</svg>`;
const waves =
  swell(
    "blue-swell",
    (i) =>
      `M0 240 C145 245 210 ${113 + i * 6} 330 ${113 + i * 6} S490 ${192 - i * 5} 640 ${83 + i * 6} S815 ${8 + i * 9} 880 ${18 + i * 9}`,
  ) +
  swell(
    "mint-swell",
    (i) =>
      `M0 252 C170 250 232 ${188 - i * 5} 330 ${170 - i * 4} S505 ${54 + i * 8} 595 ${54 + i * 8} S738 ${156 - i * 4} 880 ${88 - i * 8}`,
  );
const meter = trafficMeter(window.__TAURI__?.core);
function syncVisibility() {
  meter(document.hidden ? null : document.querySelector(".hero.live"));
  document.documentElement.classList.toggle("suspended", document.hidden);
}
document.addEventListener("visibilitychange", syncVisibility);
window.addEventListener("pagehide", () => meter(null));
window.addEventListener("pageshow", syncVisibility);
const button = (id, label, cls = "", disabled = false) =>
  `<button type="button" data-act="${id}" class="${cls}" ${disabled ? "disabled" : ""}>${label}</button>`;
const toggle = (id, title, on, disabled = false, accessibleTitle = title) =>
  `<label>${title}<input type="checkbox" data-key="${id}" aria-label="${accessibleTitle || (id === "auto" ? t("自动恢复") : t("允许重开客户端"))}" ${on ? "checked" : ""} ${disabled || busy ? "disabled" : ""}></label>`;
let state = { nodes: [], profiles: [] },
  page = 0,
  busy = false,
  cancelled = false,
  next = 0,
  pendingEdit = false,
  refreshTimer,
  chainDraft,
  pendingDelete = "",
  search = "",
  offset = 0,
  toastId;
const labels = services.map((s) => s.label);
const measured = new Map();
let countries = new Intl.DisplayNames(locale(), { type: "region" });
const geoLabel = (o) =>
  o
    ? (/^[A-Z]{2}$/.test(o.country) ? countries.of(o.country) : t("地区未知")) +
      " · " +
      o.ip
    : t("出口未知");
const keyFor = (name) => identity(state.active, name);
const stats = (name) => measured.get(keyFor(name));
const filterSwitch = (i, compact = false) =>
  toggle(
    "filter" + i,
    compact ? t("智能避让受限出口") : t("智能避让"),
    settings.filters[i],
    false,
    t(labels[i]) + t(" 智能避让受限出口"),
  );
function recalc() {
  const blocks = reasons(
    stats(state.current),
    settings,
    state.active,
    state.current,
  );
  history.forEach((samples, i) => {
    if (samples.length) samples.at(-1).block = blocks[i];
  });
}
function switches() {
  return `<div class="tools">
    <select data-key="mode" aria-label="${t("运行模式")}" ${busy || state.chain || freeActive() ? "disabled" : ""}>${[
      ["rule", t("规则模式")],
      ["global", t("全局模式")],
      ["direct", t("直连模式")],
    ]
      .map(
        ([mode, title]) =>
          `<option value="${mode}" ${mode === state.mode ? "selected" : ""}>${title}</option>`,
      )
      .join("")}</select>
    <select data-key="group" aria-label="${t("手动代理组")}" ${busy || state.chain || state.mode === "direct" ? "disabled" : ""}>${(state.groups || []).map((g) => `<option value="${esc(g)}" ${g === state.group ? "selected" : ""}>${esc(g)}</option>`).join("") || `<option>${t("暂无手动代理组")}</option>`}</select>
  </div>`;
}
const blockTime = (until) =>
  until === 0
    ? t("永久")
    : t("{time} 自动解除", {
        time: new Date(until).toLocaleString(locale(), { hour12: false }),
      });
function blockLabel(scope, key) {
  const target = t(labels[scope.slice(-1)]);
  if (scope.startsWith("ips")) return { name: key, detail: target + " · IP" };
  const [id, name] = JSON.parse(key);
  return { name, detail: target + " · " + sourceTitle(id) };
}
let listedBlocks = [];
function manageLists() {
  listedBlocks = [];
  function rows(scope, entries) {
    return entries
      .map(({ key, until }) => {
        const index = listedBlocks.push({ scope, key }) - 1;
        const { name, detail } = blockLabel(scope, key);
        return `<div class="line block-item"><div><strong>${esc(name)}</strong>
        <small>${esc(detail)} · ${esc(blockTime(until))}</small></div>
        <div class="actions">${button("editBlock-" + index, t("编辑"), "", busy)}${button("clearBlock-" + index, t("移出"), "", busy)}</div></div>`;
      })
      .join("");
  }
  return `<div class="panel" id="blacklist"><div class="line"><div><h3>${t("黑名单")}</h3>
    <small>${t("启用任一选中的策略后，共用代理组会跳过对应节点。")}</small></div>${button("page1", t("节点"))}</div>
    ${labels
      .map((label, i) => {
        const nodes = blockEntries(settings, "banned" + i);
        const ips = blockEntries(settings, "ips" + i);
        return `<div class="line"><div><h3>${t(label)}</h3><small>${nodes.length}${t(" 个节点 / ")}${ips.length}${t(" 个 IP")}</small></div>${filterSwitch(i)}</div>
      ${rows("banned" + i, nodes)}${rows("ips" + i, ips)}`;
      })
      .join("")}</div>`;
}

let expiryTimer;
function refreshBlocks() {
  clearTimeout(expiryTimer);
  const { next, changed } = pruneBlocks(settings);
  if (Number.isFinite(next))
    expiryTimer = setTimeout(
      refreshBlocks,
      Math.min(2147483647, Math.max(1, next - Date.now())),
    );
  if (!changed) return;
  save();
  recalc();
  if (page === 1 && $("grid")) {
    grid();
    refreshChainPanel();
  } else if (page === 4 && $("blacklist")) {
    $("blacklist").outerHTML = manageLists();
  } else if (page === 0 && !busy) draw();
}
function changeBlock(scopes, key, until) {
  for (const scope of scopes) setBlock(settings, scope, key, until);
  save();
  refreshBlocks();
  recalc();
  draw();
  toast(
    until === null ? t("已移出黑名单") : t("黑名单") + " · " + blockTime(until),
  );
}
function blockEditor(kind, key, selected, title) {
  const dialog = $("blockDialog"),
    amount = $("blockAmount"),
    unit = $("blockUnit"),
    forever = $("blockForever");
  const isIP = kind === "ips";
  const [profile, name] = isIP ? [null, key] : JSON.parse(key);
  const ends = labels.map((_, i) => blockedUntil(settings, kind + i, key));
  const existing = ends.filter((end) => end !== null);
  const editing = existing.length > 0;
  const end =
    selected != null
      ? ends[selected]
      : existing.length === 1
        ? existing[0]
        : null;
  $("blockTitle").textContent =
    title ?? (editing ? t("修改拉黑时长") : t("加入黑名单"));
  $("blockName").textContent = name;
  $("blockScope").textContent = isIP
    ? t("已核实的出口 IP")
    : sourceTitle(profile);
  $("blockChoices").innerHTML = labels
    .map((label, i) => {
      const active = settings.filters[i];
      const checked =
        selected != null
          ? i === selected
          : existing.length === 1 && ends[i] !== null;
      const note = [
        !active && t("策略已关闭"),
        ends[i] !== null && blockTime(ends[i]),
      ]
        .filter(Boolean)
        .join(" · ");
      return `<label><input type="checkbox" value="${i}" ${checked ? "checked" : ""}><span>${t(label)}${note ? `<small>${esc(note)}</small>` : ""}</span></label>`;
    })
    .join("");
  $("blockHelp").textContent = t("仅修改勾选项。策略关闭期间，名单暂停生效。");
  const choices = Array.from($("blockChoices").querySelectorAll("input"));
  const scopes = () =>
    choices.filter((el) => el.checked).map((el) => kind + el.value);
  const current = observations(stats(state.current));
  const minutes = end
    ? Math.max(1, Math.ceil((end - Date.now()) / 60000))
    : 1440;
  unit.value =
    minutes % 1440 === 0 ? "days" : minutes % 60 === 0 ? "hours" : "minutes";
  amount.value = minutes / { minutes: 1, hours: 60, days: 1440 }[unit.value];
  forever.checked = end === 0;
  function preview() {
    amount.disabled = unit.disabled = forever.checked;
    const saveButton = $("blockSave");
    const chosen = scopes();
    $("blockClear").hidden = !choices.some(
      (el) => el.checked && ends[el.value] !== null,
    );
    $("blockWarning").hidden =
      !settings.auto ||
      !connected(state) ||
      !labels.some(
        (_, i) =>
          chosen.includes(kind + i) &&
          settings.filters[i] &&
          (isIP ? key === current[i]?.ip : key === keyFor(state.current)),
      );
    saveButton.textContent = editing ? t("保存") : t("拉黑");
    if (!chosen.length) {
      saveButton.disabled = true;
      $("blockPreview").textContent = t("请至少勾选一项策略");
      return;
    }
    try {
      const until = deadline(
        amount.valueAsNumber,
        forever.checked ? "forever" : unit.value,
      );
      $("blockPreview").textContent =
        until === 0 ? t("手动解除前一直有效") : blockTime(until);
      saveButton.disabled = false;
      return until;
    } catch {
      $("blockPreview").textContent = t("请输入有效的正整数");
      saveButton.disabled = true;
    }
  }
  function finish(until) {
    if (busy || until === undefined || !scopes().length) return;
    dialog.close();
    changeBlock(scopes(), key, until);
  }
  $("blockClear").onclick = () => finish(null);
  $("blockCancel").onclick = () => dialog.close();
  $("blockForm").oninput = preview;
  $("blockForm").onsubmit = (event) => {
    event.preventDefault();
    event.stopPropagation();
    finish(preview());
  };
  preview();
  dialog.showModal();
  (choices.find((el) => el.checked) || choices[0]).focus();
}
const events = [],
  history = labels.map(() => []),
  delays = new Map();
function toast(msg) {
  $("toast").textContent = msg;
  clearTimeout(toastId);
  toastId = setTimeout(() => ($("toast").textContent = ""), 4200);
}
function log(message) {
  events.unshift({
    message: String(message),
    time: new Date().toLocaleTimeString(locale(), { hour12: false }),
  });
  events.splice(80);
  if (page === 3) draw();
}
function nav(i) {
  if (i !== 2) {
    showFree = false;
    importDraft = null;
  }
  page = i;
  if (page === 4) refreshService();
  search = "";
  offset = 0;
  draw();
}
function service(label, i) {
  const exit = stats(state.current),
    samples = history[i],
    r = samples.at(-1),
    ok = r && reachable(r, i),
    agent = i === 1 && r,
    refusal = agent && r.refusal,
    denied = refusal?.scope === "matched",
    pending = agent && ok && !denied;
  const status = !r
    ? t("待检测")
    : denied
      ? t("地区被拒")
      : r.block?.replace(label + " ", "") ||
        (pending
          ? t("仅连通")
          : r.signIn
            ? t("需登录")
            : ok
              ? t("已响应")
              : t("异常"));
  return `<article aria-label="${label}"><div class="line"><b>${label}</b><span class="${r ? (pending ? "muted" : ok && !denied ? "good" : "bad") : "muted"}">${esc(status)}</span></div>
 <div class="track" aria-hidden="true">${Array.from({ length: 24 }, (_, j) => {
   const t = samples[j];
   return t
     ? `<i class="${reachable(t, i) && t.refusal?.scope !== "matched" ? "ok" : "fail"}" style="height:${t.status ? Math.min(29, 7 + t.ms / 40) : 29}px"></i>`
     : "<i></i>";
 }).join("")}</div>
 <small>${!r ? t("最近 24 次响应") : r.status ? "HTTP " + r.status + " · " + r.ms + " ms · " + r.time : t("未收到响应 · ") + r.time}</small>
 ${agent ? `<small class="${refusal ? "bad" : "muted"}">${esc(denied ? t("服务端拒绝") + (refusal.country ? " · " + refusal.country : "") : refusal ? (refusal.scope === "split" ? t("其他线路被拒，当前待验证") : t("近期地区被拒，线路未确认")) : t("未验证模型权限"))}</small>` : ""}
 <small class="geo">${!r ? t("检测后显示出口") : esc((i === 1 ? t("IP 定位") : i ? "Google" : "ChatGPT") + " · " + geoLabel(observations(exit)[i]))}</small>
 ${r ? `<small class="path ${uncertainty(exit, i) ? "warn" : ""}" title="${esc(r.route?.join(" ← "))}">${esc(uncertainty(exit, i) || t("同线路"))} · ${esc(state.chain && r.route?.includes(state.chain.target) ? state.chain.exit : r.route?.[0] || t("未识别节点"))}</small>` : ""}
 <div class="filter">${filterSwitch(i, true)}</div></article>`;
}
function proxyChoice(key, title, active) {
  return `<label class="${active ? "selected" : ""}"><input type="radio" name="access" data-key="${key}" value="${key}" ${active ? "checked" : ""} ${!state.active || !state.running || busy ? "disabled" : ""}><span>${title}</span></label>`;
}
function currentBlockKey() {
  if (!state.running || !state.active || state.mode === "direct") return;
  if (usingChain(state)) return identity(state.chain.exitId, state.chain.exit);
  if (state.sources?.has(state.current)) return keyFor(state.current);
}
function home() {
  const s = state,
    p = s.profiles.find((x) => x.id === s.active);
  const live = connected(s);
  const action = live ? t("断开") : p ? t("连接") : t("导入");
  // Keep the swell in phase when a status update redraws the home page.
  return `<div class="hero ${live ? "live" : ""}" style="--phase:-${performance.now()}ms">${waves}<div class="row eyebrow"><span class="dot ${live ? "on" : ""}"></span>${live ? t("已连接") : s.running ? t("本地") : t("未连接")}</div>
 <h2>${live ? (s.tun ? t("TUN 已连接") : t("系统代理已开启")) : !p ? t("添加第一份订阅") : s.mode === "direct" ? t("当前为直连模式") : s.running ? t("本地代理就绪") : t("准备连接")}</h2>
 <p title="${esc(usingChain(s) ? chainTitle(s.chain) : s.current)}">${p ? (usingChain(s) ? esc(chainTitle(s.chain)) : esc(s.current || s.group || t("未选择代理组")) + " · " + esc(p.name)) : t("导入订阅链接，或拖入 YAML 配置")}</p>
 <span class="endpoint">${s.port ? "127.0.0.1:" + s.port : t("等待内核")} · ${{ rule: t("规则"), global: t("全局"), direct: t("直连") }[s.mode] || "Verge"}</span>
 ${button("power", icon("M12 2v10 M6 5a9 9 0 1 0 12 0") + action, "power", busy)}</div>
 <div class="panel toggles" role="radiogroup" aria-label="${t("连接方式")}">
 ${proxyChoice("system", t("系统代理"), live && s.system && !s.tun)}
 ${proxyChoice("tun", `${t("TUN 模式")}<span>${t("（Antigravity 连接失败时开启）")}</span>`, live && s.tun)}
 </div>
 ${
   isFree(p)
     ? `<div class="panel free-risks"><b>R01 · R02 · R08 · ${t("高风险")}</b><p>${t(freeRisks.R08)}</p>${guardNote()}<small>${t("免费节点不参与链式代理和自动恢复。")}</small></div>`
     : `<div class="services">${labels.map((label, i) => service(t(label), i)).join("")}
 <button type="button" class="panel claude" data-act="joke" aria-haspopup="dialog" aria-controls="joke">
   <b>Claude Code</b><span>${t("别用VPN，否则你就是炫富来的或者你有苹果退款兜底")}</span>
   ${icon("M9 6l6 6-6 6")}
 </button></div>`
 }
 <div class="line web-notice"><small>${t("高频测试网页可能导致限流或访问受限，建议手动拉黑异常节点。")}</small><div class="actions">${button("blockCurrent", t("拉黑当前节点"), "", busy || !currentBlockKey())}${button("page4", t("避让设置"))}</div></div>`;
}
const catalogs = new Map();
function sourceTitle(id) {
  const p = state.profiles.find((p) => p.id === id);
  if (!p) return t("已移除订阅");
  return state.profiles.some(
    (other) => other.id !== id && other.name === p.name,
  )
    ? p.name + " · " + id
    : p.name;
}
function chainTitle(c) {
  return (
    sourceTitle(c.entryId) +
    " / " +
    c.entry +
    " → " +
    sourceTitle(c.exitId) +
    " / " +
    c.exit
  );
}
function refreshChainPanel() {
  const panel = $("chainPanel");
  if (panel) panel.innerHTML = chainPanel();
}
function catalog(id) {
  if (!catalogs.has(id)) {
    const result = {};
    catalogs.set(id, result);
    invoke("chainNodes", { profile: id }, state, settings)
      .then((names) => {
        result.names = names;
      })
      .catch(() => {
        result.error = true;
      })
      .finally(() => {
        if (catalogs.get(id) === result) refreshChainPanel();
      });
  }
  return catalogs.get(id);
}
function chainPanel() {
  const chain = state.chain;
  if (chain)
    return `<div class="line"><h3>${t("链式代理 · ")}${usingChain(state) ? t("已启用") : t("当前未选中出口")}</h3>${button("unchain", t("关闭链路"), "", busy)}</div>
    <strong>${esc(chainTitle(chain))}</strong>
    <small>${t("使用「")}${esc(sourceTitle(state.active))}${t("」的分流规则。固定链路期间暂停自动修复。")}</small>`;
  if (!state.running || !state.group || state.mode === "direct")
    return (
      "<" +
      "h3" +
      ">" +
      t("链式代理") +
      "<" +
      "/h3" +
      ">" +
      "<" +
      "small" +
      ">" +
      t("请先选择规则或全局模式下的手动代理组。") +
      "<" +
      "/small" +
      ">"
    );
  if (isFree(state.profiles.find((p) => p.id === state.active)))
    return `<small>${t("免费节点不参与链式代理和自动恢复。")}</small>`;
  if (
    !chainDraft ||
    [chainDraft.entry, chainDraft.exit].some(
      (h) => !state.profiles.some((p) => p.id === h.id && !isFree(p)),
    )
  ) {
    chainDraft = {
      entry: {
        id:
          state.profiles.find((p) => p.id !== state.active && !isFree(p))?.id ||
          state.active,
      },
      exit: { id: state.active, name: state.current },
    };
  }
  const { entry, exit } = chainDraft;
  const same = entry.id === exit.id;
  const choices = (hop) =>
    candidates(catalog(hop.id).names || [], settings, hop.id);
  const out = choices(exit),
    incoming = same ? out : choices(entry);
  if (catalog(exit.id).names && !out.includes(exit.name))
    exit.name = out.find((n) => !same || n !== entry.name) || out[0];
  if (
    catalog(entry.id).names &&
    (!incoming.includes(entry.name) || (same && entry.name === exit.name))
  )
    entry.name = incoming.find((n) => !same || n !== exit.name);
  const pick = (key, label, names) => {
    const hop = chainDraft[key],
      list = catalog(hop.id);
    const empty = list.error
      ? t("读取失败，请刷新订阅")
      : list.names
        ? t("没有可用的独立节点")
        : t("正在读取节点…");
    const disabled = busy ? "disabled" : "";
    return `<div class="hop"><b>${label}</b>
      <select aria-label="${label} · ${t("订阅")}" data-source="${key}" ${disabled}>${state.profiles
        .filter((p) => !isFree(p))
        .map(
          (p) =>
            `<option value="${esc(p.id)}" ${p.id === hop.id ? "selected" : ""}>${esc(sourceTitle(p.id))}</option>`,
        )
        .join("")}</select>
      <select aria-label="${label} · ${t("节点")}" data-hop="${key}" ${disabled} ${names.length ? "" : "disabled"}>${names.map((n) => `<option ${n === hop.name ? "selected" : ""} value="${esc(n)}">${esc(n)}</option>`).join("") || `<option>${empty}</option>`}</select></div>`;
  };
  const ready =
    incoming.includes(entry.name) &&
    out.includes(exit.name) &&
    (!same || entry.name !== exit.name);
  return `<div class="line"><h3>${t("链式代理")}</h3><small>${t("分流订阅 · ")}${esc(sourceTitle(state.active))}</small></div>
    <div class="hops">${pick("entry", t("入口"), incoming)}<button type="button" data-act="swap" aria-label="${t("交换入口和出口")}" title="${t("交换入口和出口")}" ${busy ? "disabled" : ""}>⇄</button>${pick("exit", t("出口"), out)}</div>
    <div class="line"><small>${same ? t("请选择两个不同的独立节点，也可以跨订阅选择。") : t("本机 → 入口 → 出口 → 目标网站。沿用当前订阅的分流规则。")}${state.savedChain?.length ? t("将替换其他订阅已保存的链路。") : ""}</small>${button("chain", t("启用链路"), "primary", busy || !ready)}</div>`;
}
const probeReports = new Map();
let probing = false;
function probeNote() {
  return `<small class="probe-note">${t("手动测整组，不切换线路。只用 HTTPS 访问 Cloudflare，不带 Cookie。")}<br>https://cp.cloudflare.com/generate_204 · ${t("仅 204 通过 · 并发 8 · 超时 3 秒")}</small>`;
}
function probeFailure(row) {
  return row.timeout
    ? t("超时")
    : row.status
      ? "HTTP " + row.status
      : t("连接失败");
}
function probeSummary(profile) {
  const report = probeReports.get(profile.id);
  if (!report) return "";
  const { passed, failed, time } = report;
  return `<div class="probe-report"><div role="status"><strong>${t("HTTPS 通过")} ${passed.length} / ${passed.length + failed.length}</strong> · ${time}</div>
  <div class="probe-list">${passed.map((row) => `<span>${esc(row.name)} <b>${row.ms} ms</b></span>`).join("")}</div>
  ${failed.length ? `<details><summary>${t("未通过")} · ${failed.length}</summary><div class="probe-list">${failed.map((row) => `<span>${esc(row.name)} · ${probeFailure(row)}</span>`).join("")}</div></details>` : ""}</div>`;
}
async function testFree(profile) {
  if (!isFree(profile) || profile.remote) return;
  probing = true;
  stopButton.textContent = t("停止测试");
  stopButton.hidden = false;
  progress(t("正在测试 HTTPS"));
  try {
    const rows = await invoke(
      "probeFree",
      {
        id: profile.id,
        skip: excludedNodes(settings, profile.id),
        progress: ({ done, total }) => {
          if (probing && !cancelled)
            progress(`${t("正在测试 HTTPS")} · ${done} / ${total}`);
        },
      },
      state,
      settings,
    );
    if (cancelled || !rows) return toast(t("测试已停止"));
    if (!rows.length) return toast(t("没有可测节点，已跳过被屏蔽的节点。"));
    const report = rankProbes(rows);
    report.time = new Date().toLocaleTimeString(locale(), { hour12: false });
    probeReports.set(profile.id, report);
    if (state.active === profile.id) offset = 0;
    toast(`${t("HTTPS 通过")} ${report.passed.length} / ${rows.length}`);
  } catch {
    toast(t("测试未完成，请检查节点文件和内核。"));
  } finally {
    probing = false;
    stopButton.hidden = true;
    stopButton.textContent = t("停止恢复");
  }
}
function nodes() {
  if (!state.active) return empty(t("暂无节点"), t("请先导入订阅。"), 2);
  return `${switches()}<div class="panel chain" id="chainPanel">${chainPanel()}${freeActive() ? probeNote() : ""}</div><div class="tools"><input id="search" placeholder="${t("筛选节点")}" aria-label="${t("筛选节点")}" value="${esc(search)}"><small>${state.nodes.length}${t(" 项")}</small>${button("blacklist", t("黑名单"))}</div><small>${t("拉黑时可勾选多项策略。其他订阅的同名节点不受影响。")}</small><div id="grid"></div>`;
}
function grid() {
  const list = state.nodes
    .map((name, i) => ({ name, i }))
    .filter((n) => n.name.toLowerCase().includes(search.toLowerCase()));
  const probes = freeActive() ? probeReports.get(state.active)?.byName : null;
  if (probes)
    list.sort(
      (a, b) =>
        (probes.get(a.name)?.rank ?? Infinity) -
        (probes.get(b.name)?.rank ?? Infinity),
    );
  const slice = list.slice(offset, offset + 32);
  $("grid").innerHTML = `<div class="pair">${slice
    .map(({ name, i }) => {
      const probe = probes?.get(name);
      const exit = stats(name),
        geo = observations(exit),
        key = keyFor(name),
        listed = labels.flatMap((label, j) => {
          const until = blockedUntil(settings, "banned" + j, key);
          return until === null
            ? []
            : [
                t(label) +
                  " · " +
                  (settings.filters[j] ? "" : t("策略已关闭") + " · ") +
                  blockTime(until),
              ];
        }),
        blocks = reasons(exit, settings, state.active, name);
      const addr = exit
        ? geo.every(
            (g, j) => g?.ip && g.ip === geo[0]?.ip && !uncertainty(exit, j),
          )
          ? geoLabel(geo[0])
          : labels
              .map(
                (label, i) =>
                  t(label) + " " + (uncertainty(exit, i) || geoLabel(geo[i])),
              )
              .join(" / ")
        : t("切换后显示出口");
      return `<div class="panel route${probe && !probe.ok ? " failed-probe" : ""}">
 <div class="line"><div><strong>${name === state.current ? "✓ " : ""}${esc(name)}</strong></div>
 ${button("block-" + i, listed.length ? t("已拉黑") : t("拉黑"), listed.length ? "blocked" : "", busy)}
 ${button("node" + i, t("切换"), "", busy || state.chain || !state.running || state.mode === "direct" || state.current === name || blockedNode(settings, state.active, name))}</div>
 ${listed.map((item) => `<small class="block-detail">${esc(item)}</small>`).join("")}
 <p class="geo">${probe ? (probe.ok ? `<span class="probe-ok">HTTPS 204 · ${probe.row.ms} ms</span>` : probeFailure(probe.row)) : freeActive() ? t("待检测") : esc(addr)}</p><small>${esc(delays.get(name) ?? "")} ${
   exit
     ? blocks
         .map((b, j) => (b ? t(labels[j]) + " · " + b : ""))
         .filter(Boolean)
         .join(" / ") || t("未触发避让规则")
     : ""
 }</small>
 ${exit ? `<div class="actions">${geo.map((o, j) => (o?.ip ? button("ip-" + i + "-" + j, t(labels[j]) + " IP", blockedUntil(settings, "ips" + j, o.ip) !== null ? "blocked" : "", busy) : "")).join("")}</div>` : ""}</div>`;
    })
    .join(
      "",
    )}</div><br><div class="line">${button("prev", t("上一页"), "", !offset)}<small>${list.length ? offset + 1 : 0} – ${offset + slice.length} / ${list.length}</small>${button("next", t("下一页"), "", list.length <= offset + 32)}</div>`;
}
const empty = (title, text, i) =>
  `<div class="panel empty"><h2>${title}</h2><p>${text}</p>${button("page" + i, t("前往") + t(pages[i][0]))}</div>`;
let showFree = false;
let importDraft = null;
const isFree = (p) => p?.name.startsWith("[Free] ");
const freeActive = () =>
  isFree(state.profiles.find((p) => p.id === state.active));
const freeRisks = {
  R01: "运营方未核实，可能记录来源 IP、连接目标和时间。",
  R02: "明文流量可能被读取或修改。避免登录、支付和传输敏感信息。",
  R03: "协议或加密方式不支持",
  R04: "非公网 IPv4、域名或端口无效",
  R05: "密码缺失或格式异常",
  R06: "含插件或额外配置",
  R07: "地址和端口重复",
  R08: "多人共用出口 IP，可能触发验证或限流。请勿登录重要账号。",
};
function guardNote() {
  return state.httpGuard === false
    ? `<small class="bad">${t("拦截已关闭。节点可读取或篡改明文 HTTP。")}</small>`
    : `<small>${t("仅放行以 TLS 握手开始的 TCP 连接。明文 HTTP、SSH 等会在本机断开，不解密 HTTPS。")}</small>`;
}
function freeSources() {
  const origins = [
    "公开聚合。脚本从论坛、公开频道和 GitHub 仓库收集并重复转载节点。",
    "推广或试用。服务商可能提供限时线路，试用节点也可能被转发。",
    "个人分享。有人用云服务免费额度搭建，额度耗尽就可能失效。",
    "误公开。部分节点可能因配置错误而暴露，公开可见不代表获准使用。",
    "恶意节点。运营方可能收集连接记录或篡改明文内容。",
  ];
  return `<details class="free-sources"><summary>${t("免费节点从哪里来？")}</summary>
    <p>${t("Silkite 从本地文件导入，不自动抓取或测速。以下是可能的来源，无法逐个确认运营方或授权。")}</p>
    <ul>${origins.map((line) => `<li>${t(line)}</li>`).join("")}</ul>
    <p><b>R01</b> ${t(freeRisks.R01)}</p><p><b>R02</b> ${t(freeRisks.R02)}</p>
  </details>`;
}
async function loadFreeCatalog() {
  if (settings.freeCatalogV1) return;
  const report = await invoke("inspectFree", { input: null }, state, settings);
  if (!report?.count) return;
  const name = "Community · " + report.count;
  if (!state.profiles.some((p) => p.name === "[Free] " + name))
    await act("saveFree", { name, input: report.input }, t("仅保存"));
  settings.freeCatalogV1 = state.profiles.find(
    (p) => p.name === "[Free] " + name,
  )?.id;
  save();
}
function freeDialog(profile, files) {
  const dialog = $("freeDialog");
  const activate = !!profile;
  const risks = ["R01", "R02", "R08"]
    .map((code) => `<p><b>${code}</b> ${t(freeRisks[code])}</p>`)
    .join("");
  dialog.innerHTML = `<h2 id="freeTitle">${t("免费节点")} · ${t("高风险")}</h2>
    <div class="free-risks">${risks}${guardNote()}</div>
    ${
      activate
        ? `<strong>${esc(profile.name)}</strong><p>${t("使用后，共用代理的应用也可能经过这些节点。")}</p>`
        : `<label class="dropzone"><strong>${t("选择免费节点文件")}</strong><small>YAML / JSON · 1 MiB · Shadowsocks AEAD · IPv4</small><input type="file" id="freeFile" accept=".yaml,.yml,.json"></label>
    <div id="freeReport" role="status"></div>`
    }
    <div class="actions">${button("freeCancel", t("取消"))}${button("freeAccept", activate ? t("确认使用") : t("仅保存"), activate ? "danger" : "primary", !activate)}</div>`;
  let pending,
    revision = 0;
  const accept = dialog.querySelector('[data-act="freeAccept"]');
  dialog.onclose = () => {
    revision++;
    pending = null;
    dialog.replaceChildren();
  };
  dialog.querySelector('[data-act="freeCancel"]').onclick = () =>
    dialog.close();
  async function inspect(files) {
    const ticket = ++revision;
    pending = null;
    accept.disabled = true;
    const report = $("freeReport");
    report.textContent = t("正在读取订阅文件");
    try {
      if (files.length !== 1 || files[0].size > 1048576) throw Error();
      const file = await readProfile(files);
      const result = await invoke(
        "inspectFree",
        { input: file.input },
        state,
        settings,
      );
      if (ticket !== revision || !dialog.open) return;

      const details = Object.keys(freeRisks)
        .map((code) => {
          const items = result.issues.filter((x) => x.code === code);
          if (!items.length) return "";
          return `<details><summary>${code} · ${t(freeRisks[code])} (${items.length})</summary><small>${items.map((x) => "#" + x.row).join(" · ")}</small></details>`;
        })
        .join("");
      report.innerHTML = `<strong>${esc(file.name)}</strong><p>${t("可导入")} ${result.count} · ${t("已跳过")} ${result.issues.length}</p>${details}<small>${t("只保存节点，丢弃原文件的规则、DNS 和其他设置。")}</small>`;
      if (result.count) {
        pending = { name: file.name, input: result.input };
        accept.disabled = false;
      }
    } catch {
      if (ticket === revision)
        report.textContent = t(
          "请选择含 1 至 2000 个节点的 YAML 或 JSON 文件，最大 1 MiB。",
        );
    }
  }
  if (!activate) $("freeFile").onchange = (e) => inspect(e.target.files);
  accept.onclick = () => {
    if (busy || (!activate && !pending)) return;
    if (activate) {
      dialog.close();
      const index = state.profiles.findIndex((p) => p.id === profile.id);
      if (index >= 0) executeAction("profile" + index);
      return;
    }
    const data = pending;
    accept.disabled = true;
    dialog.close();
    run(async () => {
      await act("saveFree", data, t("仅保存"));
      toast(t("已保存到免费节点集，请手动启用。"));
    });
  };
  dialog.showModal();
  if (files) inspect(files);
}
function regularImport() {
  return `<form class="panel" id="import"><h3>${t("添加订阅")}</h3><label class="dropzone" id="dropzone"><strong>${t("拖入 YAML 文件，或点击选择")}</strong><small id="filename">${t(".yaml / .yml / .json · 最大 8 MiB")}</small><input id="file" type="file" aria-label="${t("选择配置文件")}" accept=".yaml,.yml,.json"></label><input name="name" required maxlength="48" placeholder="${t("订阅名称")}" aria-label="${t("订阅名称")}">
 <textarea name="input" spellcheck="false" required placeholder="${t("https://… 或包含 proxies 的 YAML / JSON")}" aria-label="${t("订阅内容")}"></textarea>
 <div class="line"><small>${t("保留原订阅规则、代理组与 DNS 设置。请只导入可信配置。")}</small><button class="primary" ${busy ? "disabled" : ""}>${t("导入订阅")}</button></div></form>`;
}
function profiles() {
  const freeCount = state.profiles.filter(isFree).length;
  const tabs = `<div class="profile-tabs" role="group" aria-label="${t("订阅管理")}">
    <button type="button" data-act="regularTab" aria-pressed="${!showFree}" ${busy ? "disabled" : ""}>${t("普通订阅")} <span>${state.profiles.length - freeCount}</span></button>
    <button type="button" data-act="freeTab" aria-pressed="${showFree}" ${busy ? "disabled" : ""}>${t("免费节点集")} <span>${freeCount}</span></button>
  </div>`;
  const header = showFree
    ? `<div class="panel free-header">
    <div class="line"><h3>${t("免费节点集")}</h3>${button("freeOpen", t("导入免费节点"), "primary", busy)}</div>
    <div class="filter free-guard">${toggle("httpGuard", t("拦截明文 HTTP"), state.httpGuard !== false)}${guardNote()}</div>
    <p><b class="bad">R08 · ${t("高风险")}</b> · ${t(freeRisks.R08)}</p>
    <small>${t("免费节点不参与链式代理和自动恢复。")}</small>
    ${probeNote()}
    ${freeSources()}
    <small>${t("拖入 YAML 文件，或点击选择")} · JSON / YAML · 1 MiB</small>
  </div>`
    : regularImport();
  // Actions reference the complete profile list, including hidden entries.
  const rows = state.profiles
    .map((p, i) => {
      if (isFree(p) !== showFree) return "";
      const active = p.id === state.active;
      const title = showFree ? p.name.slice("[Free] ".length) : p.name;
      const detail = showFree
        ? p.id === settings.freeCatalogV1
          ? t("本机缓存的公开合集 · 原始链接和运营方未核实")
          : t("本地导入 · 运营方未核实")
        : (p.remote ? t("远程") : t("本地")) +
          (settings.backup === p.id ? t(" · 备用") : "");
      return `<div class="line${showFree ? " probe-set" : ""}"><div><h3>${esc(title)}</h3><small>${detail}</small></div>
      <div class="actions">${showFree && !p.remote ? button("probe-" + i, t("手动测活"), "probe-action", busy) : ""}${button("profile" + i, active ? t("当前使用") : t("使用"), "", busy || active)}${p.remote && !showFree ? button("refresh" + i, t("刷新"), "", busy) : ""}${button("delete" + i, t("移除"), "danger", busy || active)}</div>${showFree ? probeSummary(p) : ""}</div>`;
    })
    .join("");
  return (
    tabs +
    header +
    (rows
      ? `<div class="panel">${rows}</div>`
      : showFree
        ? `<small class="free-empty">${t("暂无免费节点")}</small>`
        : "")
  );
}
function switchProfiles(free) {
  if (showFree === free) return;
  if (free) {
    const form = $("import");
    importDraft = {
      name: form.querySelector('[name="name"]').value,
      input: form.querySelector('[name="input"]').value,
      filename: $("filename").textContent,
    };
  }
  showFree = free;
  draw();
  if (!free && importDraft) {
    const form = $("import");
    form.querySelector('[name="name"]').value = importDraft.name;
    form.querySelector('[name="input"]').value = importDraft.input;
    $("filename").textContent = importDraft.filename;
    importDraft = null;
  }
  document.querySelector(".profile-tabs [aria-pressed=true]")?.focus();
}
function amount(key, label, unit) {
  const [min, max] = limits[key];
  return `<label>${label}<input type="number" inputmode="numeric" required step="1" aria-label="${label}（${unit}）" data-key="${key}" value="${settings[key]}" min="${min}" max="${max}" title="${min}–${max} ${unit}" ${busy ? "disabled" : ""}>${unit}</label>`;
}
function clientOptions() {
  return `<div class="panel client-options">
  <div class="line"><div><h3>${t("允许重开客户端")}</h3><p>${t("网络修复失败后，重开异常的 Codex 或 Antigravity 进行重试。")}${mac ? t("Mac 上的 Codex 可能显示为 ChatGPT，退出会关闭整个应用。") : ""}</p></div>${toggle("restart", "", settings.restart)}</div>
  <div class="fields">${amount("warningSeconds", t("操作前倒计时"), t("秒"))}${amount("restartMinutes", t("重开最短间隔"), t("分钟"))}</div>
  ${settings.restart ? retryOptions() : ""}
  </div>`;
}
function retryOptions() {
  return `<div class="retry-options">
  <div class="line"><div><h3>${t("重试失败后断开 VPN")}</h3><p>${t("每个客户端单独计数。重开后仍连不上计一次，恢复后清零。")}</p></div>${toggle("powerEnabled", "", settings.powerEnabled, false, t("重试失败后断开 VPN"))}</div>
  <div ${settings.powerEnabled ? "" : "hidden"}><div class="fields">${amount("failureLimit", t("连续重试失败"), t("次"))}
    <label>${t("退出异常客户端后")}<select data-key="powerAction" aria-label="${t("退出异常客户端后")}" ${busy ? "disabled" : ""}>${Object.entries(
      powerLabels,
    )
      .map(
        ([k, v]) =>
          `<option value="${k}" ${settings.powerAction === k ? "selected" : ""} ${mac && k === "hibernate" ? "disabled" : ""}>${t(v)}${mac && k === "hibernate" ? t("（Mac 不可用）") : ""}</option>`,
      )
      .join("")}</select></label>
  </div>
  <p class="notice" id="power-note">${powerNote()}</p></div>
  </div>`;
}
function powerNote() {
  if (!settings.auto) return t("自动恢复已关闭，以上操作暂停。");
  return (
    t("连续重试失败 ") +
    settings.failureLimit +
    t(" 次后，倒计时 ") +
    settings.warningSeconds +
    t(" 秒并复测。仍异常时断开 VPN，退出异常客户端，再请求") +
    t(powerLabels[settings.powerAction]) +
    t("。请先保存工作。")
  );
}

let runtime,
  probeId = 0;
async function refreshService() {
  const id = ++probeId;
  const result = await call("get_runtime_state").catch(() => ({}));
  if (id !== probeId) return;
  runtime = result;
  if ($("service-panel")) $("service-panel").innerHTML = servicePanel();
}
function servicePanel() {
  const action = serviceAction(runtime);
  const controls = action ? [action] : [];
  if (runtime?.serviceUsable && !controls.includes("reinstall"))
    controls.push("reinstall");
  if (["ready", "unavailable", "versionMismatch"].includes(runtime?.service))
    controls.push("uninstall");
  return `<div class="line"><div><h3>${t("系统服务")} · <span aria-live="polite">${serviceStatus(runtime)}</span></h3>
  <p>${t("服务用于开启 TUN，与 Clash Verge 共用。")}</p></div>
  ${button("svc-refresh", t("检查状态"), "", busy)}</div>
  <div class="actions">${controls.map((k) => button("svc-" + k, t(serviceLabels[k]), k === "uninstall" ? "danger" : k === action ? "primary" : "", busy)).join("")}</div>`;
}
function askService(action, current, tunnel = false) {
  const dialog = $("service-dialog");
  dialog.returnValue = "";
  $("service-title").textContent = tunnel
    ? serviceStatus(current)
    : t(serviceLabels[action]) + " · Silkite";
  $("service-note").textContent =
    t(
      action === "uninstall"
        ? "卸载共用服务会影响 Clash Verge，并可能关闭 TUN。继续吗？"
        : "系统可能请求管理员授权。切换共用服务会重启内核，网络可能短暂中断。",
    ) + (tunnel ? " " + t("完成后将自动开启 TUN。") : "");
  const ok = $("service-confirm");
  ok.textContent = t(serviceLabels[action]);
  ok.className = action === "uninstall" ? "danger" : "primary";
  return new Promise((resolve) => {
    dialog.addEventListener(
      "close",
      () => resolve(dialog.returnValue === "confirm"),
      { once: true },
    );
    dialog.showModal();
  });
}
async function manageService(action) {
  progress(t("正在处理系统服务，请留意授权窗口"));
  try {
    await changeService(call, action);
    await act("state");
    log(t("系统服务已更新"));
    toast(t("系统服务已更新"));
  } finally {
    await refreshService();
  }
}
async function manualTunnel() {
  progress(t("正在检查系统服务"));
  if (
    !(await prepareTunnel(
      call,
      (a, s) => askService(a, s, true),
      manageService,
    ))
  )
    return;
  await act("tun", { on: true, prepared: true });
  log(t("已切换至") + t(" TUN 模式"));
  draw();
  await monitor();
}
function profileRules() {
  return (state.ruleSets || []).filter((r) => r.profile === state.active);
}
function ruleTargets() {
  return [
    "DIRECT",
    "REJECT",
    ...(state.groups || []).filter((g) => !g.includes(",") && g !== "GLOBAL"),
  ];
}
function rulesPage() {
  if (freeActive())
    return empty(
      t("规则集"),
      t("免费节点固定使用规则模式，不应用自定义分流。"),
      2,
    );
  if (!state.active) return empty(t("规则集"), t("请先导入订阅。"), 2);
  const rows = profileRules();
  const targets = ruleTargets();
  return `<div class="panel rules">
    <div class="line"><div><h3>${esc(sourceTitle(state.active))}</h3><small>${t("规则模式下从上到下匹配，优先于订阅规则。")}</small></div>${button("rule-new", t("添加规则集"), "primary", busy)}</div>
    ${state.mode !== "rule" ? `<p class="warn">${t("请切换到规则模式使分流生效。")}</p>` : ""}
    ${rows
      .map(
        (
          r,
          i,
        ) => `<div class="line"><div><h3>${esc(r.name)}</h3><small>${esc(r.behavior)} · ${esc(r.format)} → ${esc(r.target)}</small>${!targets.includes(r.target) ? `<p class="warn">${t("请核对目标代理组")}</p>` : ""}</div>
    <div class="actions">${button("rule-up-" + i, "↑", "", busy || i === 0)}${button("rule-down-" + i, "↓", "", busy || i === rows.length - 1)}${button("rule-edit-" + i, t("编辑"), "", busy)}${button("rule-delete-" + i, t("移除"), "danger", busy)}
    <input type="checkbox" data-key="rule-${i}" aria-label="${esc(r.name)}" ${r.enabled ? "checked" : ""} ${busy ? "disabled" : ""}></div></div>`,
      )
      .join("")}
    </div>`;
}
function ruleEditor(item) {
  const dialog = $("ruleDialog");
  const options = (values, selected) =>
    values
      .map(
        (v) =>
          `<option value="${esc(v)}" ${selected === v ? "selected" : ""}>${esc(v)}</option>`,
      )
      .join("");
  dialog.innerHTML = `<form id="ruleForm"><h2>${t("规则集")}</h2>
  <input required name="name" maxlength="64" placeholder="${t("名称")}" value="${esc(item?.name)}">
  <div class="tools">${[
    ["behavior", t("类型"), ["domain", "ipcidr", "classical"]],
    ["format", t("格式"), ["inline", "yaml", "text", "mrs"]],
    ["target", t("目标"), ruleTargets()],
  ]
    .map(
      ([key, label, values]) =>
        `<label>${label}<select name="${key}">${options(values, item?.[key] ?? (key === "target" ? state.group : ""))}</select></label>`,
    )
    .join("")}</div>
  <small>${t("inline 每行一条或粘贴 YAML payload。其他格式填写 HTTPS 地址，每天更新。")}</small>
  <textarea name="source" required maxlength="1048576" spellcheck="false" placeholder="+.example.org">${esc(item?.source)}</textarea>
  <input type="file" accept=".yaml,.yml,.txt,.list">
  <p class="bad" role="alert"></p>
  <div class="actions">${button("rule-cancel", t("取消"))}<button class="primary">${t("保存")}</button></div></form>`;
  const form = $("ruleForm");
  if (item && !ruleTargets().includes(item.target)) {
    form.elements.target.prepend(
      new Option(t("请核对目标代理组"), "", true, true),
    );
    form.elements.target.value = "";
    form.elements.target.required = true;
  }
  form.dataset.profile = state.active;
  form.dataset.id = item?.id || "";
  form.querySelector("input[type=file]").onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      if (file.size > 1048576) throw Error(t("文件超过 1 MiB"));
      form.elements.source.value = await file.text();
      form.elements.format.value = "inline";
      if (!form.elements.name.value)
        form.elements.name.value = file.name.slice(0, 64);
      form.querySelector("[role=alert]").textContent = "";
    } catch (error) {
      form.querySelector("[role=alert]").textContent = String(error);
    }
  };
  dialog.showModal();
}
function saveRules(rows) {
  const profile = state.active;
  const saved = state.ruleSets || [];
  const sets = saved.filter((r) => r.profile !== profile).concat(rows);
  return run(async () => {
    progress(t("正在应用规则集"));
    try {
      await invoke("rules", { sets }, state, settings);
    } catch (error) {
      if ($("ruleDialog").open)
        $("ruleForm").querySelector("[role=alert]").textContent = String(error);
      throw error;
    }
    $("ruleDialog").close();
    state.ruleSets = sets;
    measured.clear();
    history.forEach((h) => h.splice(0));
    await act("state");
    if (connected(state)) await monitor();
  });
}
function submitRule(form, data) {
  const rows = profileRules();
  const index = rows.findIndex((r) => r.id === form.dataset.id);
  const warn = (msg) =>
    (form.querySelector("[role=alert]").textContent = t(msg));
  if (form.dataset.profile !== state.active || (form.dataset.id && index < 0))
    return warn("订阅或代理组已改变");
  data.name = data.name.trim();
  data.source = data.source.trim();
  if (!data.source || !data.name || !ruleTargets().includes(data.target))
    return warn("请检查名称、来源和目标");
  if (data.format !== "inline") {
    let url;
    try {
      url = new URL(data.source);
    } catch {
      return warn("请输入单个 HTTPS 链接");
    }
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      /\s/.test(data.source)
    )
      return warn("请输入单个 HTTPS 链接");
    if (data.format === "mrs" && data.behavior === "classical")
      return warn("MRS 仅支持 domain 和 ipcidr");
    data.source = url.href;
  }
  const rule = {
    ...data,
    profile: state.active,
    enabled: rows[index]?.enabled ?? true,
    id: form.dataset.id || crypto.randomUUID(),
  };
  if (index < 0) rows.push(rule);
  else rows[index] = rule;
  return saveRules(rows);
}
function ruleAction(id) {
  const [, action, key] = id.split("-");
  if (action === "dismiss") return $("ruleRemove").close();
  if (action === "cancel") return $("ruleDialog").close();
  if (action === "new") return ruleEditor();
  const rows = profileRules(),
    i = Number(key);
  if (!rows[i]) return;
  if (action === "edit") return ruleEditor(rows[i]);
  if (action === "delete") {
    const dialog = $("ruleRemove"),
      profile = state.active;
    dialog.querySelector("p").textContent = rows[i].name;
    dialog.querySelector(".danger").onclick = () => {
      if (busy) return;
      dialog.close();
      if (profile === state.active)
        saveRules(profileRules().filter((r) => r.id !== rows[i].id));
    };
    return dialog.showModal();
  }
  const j = i + (action === "up" ? -1 : 1);
  if (!rows[j]) return;
  [rows[i], rows[j]] = [rows[j], rows[i]];
  return saveRules(rows);
}

function preferences() {
  return `<div class="panel"><div class="line"><label for="language">${t("语言")}</label>
 <select id="language" data-key="language" ${busy ? "disabled" : ""}><option value="">${t("跟随系统")}</option>${Object.entries(
   languages,
 )
   .map(
     ([key, name]) =>
       `<option value="${key}" lang="${key}" ${settings.language === key ? "selected" : ""}>${name}</option>`,
   )
   .join("")}</select></div></div>
 <div class="panel" id="service-panel">${servicePanel()}</div>
 <div class="panel"><div class="line"><div><h3>${t("运行模式和代理组")}</h3><p>${t("恢复时使用选中的手动代理组。请确认订阅规则经过该组。")}</p></div></div>${switches()}
 <div class="line"><div><h3>${t("自动恢复")}</h3><p>${t("连接或配置变更后立即检测，连接期间每分钟复查。连续两次异常才会修复，定时修复间隔至少 10 分钟。关闭后，配置变更仍会检测。")}</p></div>${toggle("auto", "", settings.auto)}</div>
 <div class="line"><div><h3>${t("备用订阅")}</h3><p>${t("先尝试三个节点，再开 TUN，最后切换订阅。")}</p></div><select aria-label="${t("备用订阅")}" data-key="backup" ${busy ? "disabled" : ""}><option value="">${t("跳过")}</option>${state.profiles
   .filter((p) => !isFree(p))
   .map(
     (p) =>
       `<option value="${esc(p.id)}" ${settings.backup === p.id ? "selected" : ""}>${esc(p.name)}</option>`,
   )
   .join("")}</select></div>
 </div>
 ${clientOptions()}
 ${manageLists()}
 <div class="panel"><h3>${t("智能避让受限出口")}</h3><p>${t("每项服务单独比对实测出口 IP 所在地区与官方支持地区。线路不一致或出口未知时，跳过 IP 和地区判断。节点名称不参与地区判断。")}</p><p>${t("Antigravity 还会在本机核对最近的客户端地区错误。确认同线路后优先采用服务端的拒绝结果，自动选点避开该节点 15 分钟。仅连通表示未验证模型调用。")}</p><p>${t("你可以在「节点」中额外屏蔽节点或 IP。关闭某项避让会保留它的名单。Gemini 网页版按个人账号判断，关闭避让后只显示检测结果。")}</p></div>
 <div class="panel"><h3>Silkite 1.1.0 · Clash Verge Rev 2.6.0</h3><p>${t("关闭窗口后保留托盘。完全退出请使用托盘菜单。共用原版订阅、网络设置与后台服务。断开时关闭 TUN 和系统代理，保留本地端口。")}</p></div>`;
}
function records() {
  return events.length
    ? '<div class="panel">' +
        events
          .map(
            (e) =>
              `<div class="log"><time>${e.time}</time>${esc(e.message)}</div>`,
          )
          .join("") +
        "</div>"
    : empty(t("暂无记录"), t("本次运行的最近 80 条记录仅保存在内存中。"), 0);
}
function draw() {
  $("ruleRemove").querySelector("h2").textContent = t("移除规则集？");
  $("ruleRemove").querySelector(".danger").textContent = t("确认移除");
  $("ruleRemove").querySelector("button").textContent = t("取消");
  $("title").textContent = t(pages[page][0]);
  $("kicker").textContent = t(pages[page][1]);
  $("nav").innerHTML = [0, 1, 2, 5, 3, 4]
    .map((i) => {
      const [name, , path] = pages[i];
      return button(
        "page" + i,
        icon(path) + t(name),
        i === page ? "active" : "",
      );
    })
    .join("");
  $("version").textContent = state.version
    ? "Mihomo " + state.version
    : "Verge 2.6.0";
  $("engine").textContent = state.running ? t("内核运行中") : t("内核已停止");
  $("dot").className = "dot " + (state.running ? "on" : "");
  $("headAction").innerHTML =
    page === 0 && connected(state)
      ? `<div class="rates"><span aria-label="${t("下载速率")}"><b>↓</b> <span id="down">—</span></span><span aria-label="${t("上传速率")}"><b>↑</b> <span id="up">—</span></span></div>`
      : page === 1 && state.active
        ? freeActive()
          ? button(
              "probe-" + state.profiles.findIndex((p) => p.id === state.active),
              t("手动测活"),
              "primary",
              busy,
            )
          : button("speed", t("本页测速"), "primary", !state.running)
        : page === 3
          ? button("clear", t("清空记录"))
          : "";
  $("view").innerHTML = [
    home,
    nodes,
    profiles,
    records,
    preferences,
    rulesPage,
  ][page]();
  syncVisibility();
  if ($("grid")) grid();
}
const stopButton = document.querySelector('[data-act="stop"]');
function progress(message) {
  $("progress").textContent = message;
  $("progress").title = message;
}
function activity(on) {
  busy = on;
  $("activity").hidden = !on;
  $("headAction").hidden = on;
  $("activity").parentElement.classList.toggle("working", on);
  stopButton.hidden = true;
  if (!on) progress("");
}
function operation(op, { on, id, name }) {
  switch (op) {
    case "state":
      return t("正在读取连接状态");
    case "check":
      return (
        t("正在核对服务出口") + (state.current ? " · " + state.current : "")
      );
    case "node":
      return t("正在切换节点 · ") + name;
    case "measure":
      return t("正在测速并筛选节点");
    case "mode":
      return t("正在切换运行模式");
    case "exclusive":
      return t("正在保留 TUN 并关闭系统代理");
    case "system":
      return on ? t("正在开启系统代理") : t("正在关闭系统代理");
    case "tun":
      return on ? t("正在开启 TUN") : t("正在关闭 TUN");
    case "connect":
      return t("正在连接");
    case "disconnect":
      return t("正在断开");
    case "profile":
      return t("正在切换订阅");
    case "import":
      return id ? t("正在刷新订阅") : t("正在导入订阅");
    case "delete":
      return t("正在移除订阅");
    case "show":
      return t("等待倒计时确认");
    case "inspect":
      return t("正在确认异常客户端是否运行");
    case "power":
      return (
        t("正在退出异常客户端并请求系统") + t(powerLabels[settings.powerAction])
      );
    case "restart":
      return t("正在重开客户端");
  }
}
async function act(op, args = {}, label = operation(op, args)) {
  if (op === "power") stopButton.hidden = true;
  progress(label);
  if (op === "tun" && args.on && !args.prepared) await prepareTunnel(call);
  const data = await invoke(op, args, state, settings);
  if (op === "node") {
    state = { ...state, current: data.current };
    history.forEach((h) => h.splice(0));
    return data;
  }
  if (data?.profiles) updateState(data);
  return data;
}
function updateState(data) {
  if (
    data.active !== state.active ||
    JSON.stringify(state.chain) !== JSON.stringify(data.chain) ||
    JSON.stringify(state.profiles) !== JSON.stringify(data.profiles)
  )
    catalogs.clear();
  if (connectionChanged(state, data)) {
    if (state.active !== data.active || state.group !== data.group)
      chainDraft = null;
    if (JSON.stringify(state.chain) !== JSON.stringify(data.chain)) {
      measured.clear();
      delays.clear();
    }
    history.forEach((h) => h.splice(0));
    if (
      data.active !== state.active ||
      data.group !== state.group ||
      data.updated !== state.updated
    ) {
      delays.clear();
      offset = 0;
    }
  }
  if (isFree(data.profiles.find((p) => p.id === settings.backup))) {
    settings.backup = "";
    save();
  }
  state = data;
}
async function check() {
  const { results: responses, exit } = await act("check");
  exit.routes = responses.map((r) => r.route);

  agentRoutes.observe(state.active, exit);
  measured.set(keyFor(state.current), exit);
  const results = applyPolicy(
    responses,
    exit,
    settings,
    state.active,
    state.current,
  );
  results.forEach((r, i) => {
    const h = history[i];
    h.push({
      ...r,
      time: new Date().toLocaleTimeString(locale(), { hour12: false }),
    });
    if (h.length > 24) h.shift();
  });
  if (page === 0) draw();
  return results;
}
function warn(n, message) {
  const d = $("warning");
  if (n) {
    $("warning-title").textContent = t("{seconds} 秒后复测并执行", {
      seconds: n,
    });
    $("warning-message").textContent =
      message +
      (mac && message.includes("Codex")
        ? t("如果 Codex 显示为 ChatGPT，将退出整个 ChatGPT 应用。")
        : "");
    if (!d.open) d.showModal();
  } else d.close();
}
function cancel() {
  cancelled = true;
  guard.reset();
  stopButton.hidden = true;
  progress(t("正在停止恢复"));
  warn(0);
  log(t("停止请求已收到"));
}
$("cancel").onclick = cancel;
$("warning").oncancel = cancel;
async function monitor(samples, periodic = false) {
  pendingEdit = false;
  if (isFree(state.profiles.find((p) => p.id === state.active))) {
    guard.reset();
    return;
  }
  if (!periodic || !connected(state) || state.chain || !settings.auto)
    guard.reset();
  if (!state.running) return;
  // Older versions could leave both transports on. Keep the working tunnel.
  if (state.tun && state.system && state.mode !== "direct")
    await act("exclusive");
  if (!state.active) return;
  const repair =
    !state.chain &&
    settings.auto &&
    connected(state) &&
    (!periodic || Date.now() >= next);
  stopButton.hidden = !repair;
  try {
    const r = recoveryChecks(samples ?? (await check()), settings);
    guard.observe(r);
    if (r.every(reachable)) {
      log(
        r.some((item) => item.unverified)
          ? t("接口已响应，部分出口未能核实，保留当前连接")
          : r[1]?.refusal
            ? t("Antigravity 近期收到地区拒绝，请检查客户端实际线路")
            : t("探测接口已响应，模型权限未验证"),
      );
      return;
    }
    log(r.find((item) => item.block)?.block || t("部分服务未响应或返回异常"));
    if (state.chain) log(t("链式代理已固定，请检查入口和出口节点"));
    if (!repair || cancelled || r.some((v) => v.status === 429)) return;
    next = Date.now() + 600000;
    progress(t("等待复测连接"));
    const original = state;
    let retried;
    const io = {
      skipAgent: agentRoutes.skip,
      onRetry: (failed, results) => {
        guard.observe(results);
        retried = failed;
      },
      act,
      current: () => state,
      check,
      log,
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      stopped: () => cancelled,
      online: () => navigator.onLine,
      warn,
      markRestart: () => {
        settings.lastRestart = Date.now();
        save();
      },
    };
    const ok = await recover(io, original, settings);
    if (ok || cancelled) guard.reset();
    else if (retried && (await guard.finish(io, settings, original, retried)))
      return;
    log(
      ok
        ? t("探测连接已恢复，模型权限仍需客户端验证")
        : cancelled
          ? t("已取消")
          : t("服务仍异常，请检查订阅与系统网络"),
    );
  } catch (error) {
    guard.reset();
    throw error;
  } finally {
    stopButton.hidden = true;
  }
}
async function run(fn, { refreshOnError = true } = {}) {
  if (busy) return;
  activity(true);
  cancelled = false;
  try {
    const preserve = page === 2 || page === 4;
    if (!preserve) draw();
    else
      document
        .querySelectorAll("#view [data-key], #view [data-act], #import button")
        .forEach((el) => (el.disabled = true));
    await fn();
  } catch (e) {
    toast(String(e));
    if (!refreshOnError) return;
    log(e);
    try {
      await act("state");
    } catch {}
  } finally {
    activity(false);
    if (page === 2) {
      const draft = $("import");
      const saved = draft ? new FormData(draft) : null;
      const filename = $("filename")?.textContent;
      draw();
      if (filename) $("filename").textContent = filename;
      if (saved)
        for (const [k, v] of saved) $("import").elements.namedItem(k).value = v;
    } else draw();
  }
}
$("joke").onclick = () => $("joke").close();
document.addEventListener("click", (event) => {
  const id = event.target.closest("button")?.dataset.act;
  if (!id) return;
  if (id === "joke") return $("joke").showModal();
  if (id.startsWith("page")) return nav(Number(id.slice(4)));
  if (id === "stop" && probing) {
    cancelled = true;
    stopButton.hidden = true;
    return invoke("stopProbe", {}, state, settings).catch(() =>
      toast(t("停止测试失败")),
    );
  }
  if (id === "stop") return cancel();
  if (id === "clear") {
    events.length = 0;
    draw();
    return;
  }
  if (id === "keep") return $("remove").close();
  if (id === "prev" || id === "next") {
    offset += id === "prev" ? -32 : 32;
    grid();
    return;
  }
  if (busy) return;
  if (id.startsWith("svc-"))
    return run(async () => {
      await refreshService();
      const action = id.slice(4);
      if (action !== "refresh" && (await askService(action, runtime)))
        await manageService(action);
    });
  if (id.startsWith("rule-")) return ruleAction(id);
  if (id === "swap" && chainDraft) {
    chainDraft = { entry: chainDraft.exit, exit: chainDraft.entry };
    draw();
    return;
  }
  if (id === "freeTab" || id === "regularTab")
    return switchProfiles(id === "freeTab");
  if (id.startsWith("probe-")) {
    const profile = state.profiles[Number(id.slice(6))];
    return run(() => testFree(profile), { refreshOnError: false });
  }
  if (id === "freeOpen") return freeDialog();
  if (id === "freeCancel" || id === "freeAccept") return;
  if (id.startsWith("profile")) {
    const profile = state.profiles[Number(id.slice(7))];
    if (isFree(profile)) return freeDialog(profile);
  }
  if (id === "blockCurrent") {
    const key = currentBlockKey();
    if (key) blockEditor("banned", key, undefined, t("拉黑当前节点"));
    return;
  }
  if (id === "blacklist") {
    nav(4);
    $("blacklist").scrollIntoView({ block: "start" });
    return;
  }
  if (id.startsWith("editBlock-") || id.startsWith("clearBlock-")) {
    const item = listedBlocks[id.split("-")[1]];
    if (!item) return;
    if (id.startsWith("editBlock-"))
      return blockEditor(
        item.scope.slice(0, -1),
        item.key,
        Number(item.scope.slice(-1)),
      );
    return changeBlock([item.scope], item.key, null);
  }
  if (id.startsWith("block-") || id.startsWith("ip-")) {
    const [type, n, i] = id.split("-");
    const name = state.nodes[n];
    if (!name) return;
    if (type === "ip") {
      const ip = observations(stats(name))[i]?.ip;
      if (ip) blockEditor("ips", ip, Number(i));
      return;
    }
    return blockEditor("banned", keyFor(name));
  }
  if (
    id === "power" &&
    !state.active &&
    !(state.running && (state.tun || state.system))
  )
    return nav(2);
  if (id.startsWith("delete")) {
    pendingDelete = state.profiles[Number(id.slice(6))].id;
    if (
      [state.savedChain[0], state.savedChain[4], state.savedChain[5]].includes(
        pendingDelete,
      )
    )
      return toast(t("此订阅用于已保存的链路，请先在分流订阅中关闭链路"));
    $("remove").showModal();
    return;
  }
  executeAction(id);
});
function executeAction(id) {
  run(async () => {
    if (id === "chain" && chainDraft) {
      const samples = await enableChain(
        { current: () => state, act, check },
        settings,
        chainDraft.entry,
        chainDraft.exit,
      );
      log(t("已启用链式代理 · ") + chainTitle(state.chain));
      await monitor(samples);
    } else if (id === "unchain") {
      await disableChain({ current: () => state, act }, settings);
      log(t("已关闭链式代理"));
      await monitor();
    } else if (id === "power") {
      if (connected(state)) {
        await act("disconnect");
        pendingEdit = false;
        log(t("已关闭系统代理和 TUN，本地代理仍可用"));
      } else {
        if (
          state.tun &&
          !(await prepareTunnel(
            call,
            (a, s) => askService(a, s, true),
            manageService,
          ))
        )
          return;
        await act("connect");
        log(t("已启用代理"));
        draw();
        await monitor();
      }
    } else if (id.startsWith("node")) {
      const name = state.nodes[Number(id.slice(4))],
        previous = state.current;
      if (blockedNode(settings, state.active, name))
        throw Error(t("节点已屏蔽，请先在避让设置中解除"));
      await act("node", { name });
      if (isFree(state.profiles.find((p) => p.id === state.active))) return;
      let accepted = false;
      try {
        const pair = await check();
        const block = pair.find((r) => r.block);
        if (block) throw Error(block.block + t("，已请求恢复原选择"));
        accepted = true;
        log(
          t("已切换至 ") +
            name +
            (pair.some((r) => r.unverified) ? t(" · 部分出口未核实") : ""),
        );
        await monitor(pair);
      } finally {
        if (!accepted && previous) {
          await act(
            "node",
            { name: previous },
            t("正在还原节点 · ") + previous,
          );
          await monitor().catch((e) => log(e));
        }
      }
    } else if (id === "speed") {
      const names = state.nodes
        .filter((n) => n.toLowerCase().includes(search.toLowerCase()))
        .slice(offset, offset + 32)
        .filter(
          (name) =>
            state.sources.has(name) &&
            !blockedNode(settings, state.active, name),
        );
      for (let i = 0; i < names.length; i += 8) {
        for (const item of await act(
          "measure",
          {
            names: names.slice(i, i + 8),
          },
          `${t("正在测速 · 已完成 ")}${i} / ${names.length}`,
        ))
          delays.set(item.name, item.ms ? item.ms + " ms" : t("超时"));
        if ($("grid")) grid();
      }
    } else if (id === "remove") {
      $("remove").close();
      await act("delete", { id: pendingDelete });
      probeReports.delete(pendingDelete);
      if (settings.backup === pendingDelete) {
        settings.backup = "";
        save();
      }
      if (!showFree) await monitor();
    } else if (id.startsWith("profile") || id.startsWith("refresh")) {
      const p = state.profiles[Number(id.slice(7))];
      const old = state.active;
      await act(id.startsWith("profile") ? "profile" : "import", { id: p.id });
      catalogs.delete(p.id);
      if (
        id.startsWith("refresh") &&
        state.chain &&
        p.id !== state.active &&
        [state.chain.entryId, state.chain.exitId].includes(p.id)
      ) {
        await act("chain", { links: state.savedChain }, t("正在刷新链路"));
        await act("state");
      }
      let pair;
      if (isFree(p)) return;
      if (state.active === p.id) {
        try {
          if (!state.running) throw Error(t("订阅切换后内核未就绪"));
          pair = await check();
          if (old && old !== p.id && pair.some((r) => r.block))
            throw Error(t("新订阅触发了避让规则"));
        } catch (error) {
          if (old && old !== p.id) {
            await act("profile", { id: old }, t("正在恢复之前的订阅"));
            log(t("已恢复原订阅"));
            await monitor().catch((e) => log(e));
          }
          throw error;
        }
      }
      log(t("订阅已更新 · ") + p.name);
      await monitor(pair);
    }
  });
}
document.addEventListener("input", (e) => {
  if (e.target.id === "search") {
    search = e.target.value;
    offset = 0;
    grid();
  }
});
document.addEventListener("change", (e) => {
  const el = e.target,
    key = el.dataset.key;
  if (el.id === "file") {
    if (el.files.length) loadFile(el.files);
    return;
  }
  if ((el.dataset.hop || el.dataset.source) && chainDraft && !busy) {
    if (el.dataset.source) chainDraft[el.dataset.source] = { id: el.value };
    else {
      const key = el.dataset.hop,
        hop = chainDraft[key],
        other = chainDraft[key === "entry" ? "exit" : "entry"];
      if (hop.id === other.id && other.name === el.value) other.name = hop.name;
      hop.name = el.value;
    }
    refreshChainPanel();
    return;
  }
  if (!key) return;
  if (busy) {
    if (el.type === "checkbox") el.checked = !el.checked;
    return toast(t("请等待检测结束"));
  }
  if (key === "httpGuard") {
    const on = el.checked;
    return run(async () => {
      await act("httpGuard", { on }, t("拦截明文 HTTP"));
      if (state.httpGuard !== on) throw Error(t("设置未生效"));
    });
  }
  if (key.startsWith("rule-")) {
    const rows = profileRules(),
      index = Number(key.slice(5));
    rows[index] = { ...rows[index], enabled: el.checked };
    return saveRules(rows);
  }
  if (key === "language") {
    settings.language = el.value;
    save();
    setLanguage(settings.language);
    countries = new Intl.DisplayNames(locale(), { type: "region" });
    run(
      async () => {
        try {
          await invoke("language", { language: locale() }, state, settings);
        } catch {
          toast(t("无法同步托盘语言"));
        }
      },
      { refreshOnError: false },
    );
    return;
  }
  if (
    Object.hasOwn(limits, key) ||
    ["powerEnabled", "powerAction", "restart"].includes(key)
  ) {
    if (el.type === "number" && !el.checkValidity()) {
      el.value = settings[key];
      const [min, max] = limits[key];
      return toast(t("请输入 ") + min + t(" 到 ") + max + t(" 之间的整数"));
    }
    settings[key] =
      el.type === "number"
        ? el.valueAsNumber
        : el.type === "checkbox"
          ? el.checked
          : el.value;
    if (key === "restart" && !settings.restart) settings.powerEnabled = false;
    guard.reset();
    save();
    if (key === "restart" || key === "powerEnabled") draw();
    else if ($("power-note")) $("power-note").textContent = powerNote();
    return;
  }
  if (key.startsWith("filter")) {
    const i = Number(key.slice(-1));
    settings.filters[i] = el.checked;
    save();
    recalc();
    draw();
    schedule(true);
    toast(
      t(labels[i]) + t(" 智能避让已") + (el.checked ? t("开启") : t("关闭")),
    );
    return;
  }
  if (key === "tun") return run(manualTunnel);
  if (key === "system") {
    run(async () => {
      await act(key, { on: true });
      log(t("已切换至") + t("系统代理"));
      draw();
      await monitor();
    });
    return;
  }
  if (key === "mode" || key === "group") {
    if (key === "group") {
      settings.group = el.value;
      save();
    }
    const mode = el.value;
    run(async () => {
      if (key === "mode") await act("mode", { mode });
      else await act("state", {}, t("正在切换代理组"));
      await monitor();
    });
    return;
  }
  settings[key] = el.type === "checkbox" ? el.checked : el.value;
  save();
  draw();
  schedule(true);
});
document.addEventListener("submit", async (e) => {
  if (e.target.method === "dialog") return;
  e.preventDefault();
  if (busy) return toast(t("当前操作尚未完成"));
  const form = e.target,
    data = Object.fromEntries(new FormData(form));
  if (form.id === "ruleForm") return submitRule(form, data);
  await run(async () => {
    await act("import", data);
    log(t("订阅导入完成"));
    form.reset();
    toast(t("导入成功"));
    draw();
    await monitor();
  });
});
async function loadFile(files) {
  if (busy) return toast(t("请等待当前操作结束"));
  await run(
    async () => {
      progress(t("正在读取订阅文件"));
      const { name, input } = await readProfile(files);
      if (page !== 2) nav(2);
      const form = $("import");
      if (form.elements.input.value.trim())
        throw Error(t("请先清空已填入的配置"));
      if (!form.elements.name.value.trim()) form.elements.name.value = name;
      form.elements.input.value = input;
      $("filename").textContent =
        files[0].name + t(" · 已读取，请点击导入订阅");
    },
    { refreshOnError: false },
  );
}
document.addEventListener("dragover", (e) => {
  e.preventDefault();
  document.body.classList.add("drag");
});
document.addEventListener("dragleave", (e) => {
  if (!e.relatedTarget) document.body.classList.remove("drag");
});
document.addEventListener("drop", (e) => {
  e.preventDefault();
  document.body.classList.remove("drag");
  if ($("freeDialog").open) {
    const field = $("freeFile");
    if (field && e.dataTransfer.files.length) {
      field.files = e.dataTransfer.files;
      field.dispatchEvent(new Event("change"));
    }
    return;
  }
  if ($("ruleDialog").open && e.dataTransfer.files.length) {
    const field = $("ruleForm").querySelector("input[type=file]");
    field.files = e.dataTransfer.files;
    return field.dispatchEvent(new Event("change"));
  }
  if (page === 2 && showFree && e.dataTransfer.files.length) {
    if (!busy && !$("remove").open) freeDialog(null, e.dataTransfer.files);
    return;
  }
  if (e.dataTransfer.files.length) loadFile(e.dataTransfer.files);
});
refreshBlocks();
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refreshBlocks();
});
await run(async () => {
  for (let retry = 0; retry < 5; retry++) {
    await act("state");
    if (state.running || !state.active) break;
    draw();
    progress(t("正在等待内核就绪"));
    await new Promise((resolve) => setTimeout(resolve, 700));
  }
  await loadFreeCatalog().catch(() =>
    toast(t("免费节点缓存读取失败，请手动导入。")),
  );
  if (state.running && state.active) {
    draw();
    await monitor();
  }
});

// Merge bursts of native refresh events and edits. Our own recovery also emits
// events, so only a different effective connection warrants another probe.
function schedule(edit = false) {
  pendingEdit ||= edit;
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    if (
      busy ||
      $("freeDialog").open ||
      $("blockDialog").open ||
      $("remove").open ||
      $("ruleDialog").open ||
      $("ruleRemove").open
    )
      return schedule();
    const previous = state;
    let current;
    try {
      current = await invoke("state", {}, state, settings);
    } catch (error) {
      log(error);
      pendingEdit = false;
      return;
    }
    if (
      busy ||
      state !== previous ||
      $("remove").open ||
      $("freeDialog").open ||
      $("blockDialog").open
    )
      return schedule();
    const changed = connectionChanged(previous, current);
    if (
      !pendingEdit &&
      !changed &&
      JSON.stringify(previous.profiles) === JSON.stringify(current.profiles)
    )
      return;
    updateState(current);
    await run(async () => {
      if (pendingEdit || (changed && connected(state))) await monitor();
    });
  }, 400);
}
for (const name of [
  "clash-config",
  "verge-config",
  "profiles",
  "proxy-config",
]) {
  window.__TAURI__?.event
    ?.listen("verge://refresh-" + name, () => schedule())
    .catch(() => {});
}
let requestTimer;
async function takeTunnelRequest() {
  clearTimeout(requestTimer);
  if (busy || document.querySelector("dialog[open]")) {
    requestTimer = setTimeout(takeTunnelRequest, 400);
    return;
  }
  if (await call("take_tun_request").catch(() => false)) {
    if (busy) return toast(t("服务状态已变化，请重新检查"));
    run(async () => {
      await act("state");
      if (!state.tun) await manualTunnel();
    });
  }
}
window.__TAURI__?.event
  ?.listen("silkite://tun-request", takeTunnelRequest)
  .then(takeTunnelRequest)
  .catch(() => {});
window.addEventListener("focus", () => {
  if (page === 4 && !busy) refreshService();
  schedule();
});
setInterval(() => {
  if (
    !busy &&
    !$("freeDialog").open &&
    !$("blockDialog").open &&
    !$("remove").open &&
    !$("ruleDialog").open &&
    !$("ruleRemove").open &&
    !pendingEdit &&
    settings.auto &&
    !isFree(state.profiles.find((p) => p.id === state.active)) &&
    connected(state)
  )
    run(async () => {
      const before = state;
      await act("state");
      if (connectionChanged(before, state)) guard.reset();
      if (connected(state)) await monitor(undefined, true);
    });
}, 60000);
