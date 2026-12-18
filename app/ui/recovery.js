import { t } from "./i18n.js";
import { shortlist } from "./policy.js";
export const connected = (s) =>
  !!(s.running && (s.system || s.tun) && s.mode !== "direct");
export const connectionChanged = (before, after) =>
  JSON.stringify(before.chain) !== JSON.stringify(after.chain) ||
  [
    "running",
    "port",
    "mode",
    "system",
    "tun",
    "group",
    "current",
    "active",
    "updated",
  ].some((key) => before[key] !== after[key]);

export const reachable = ({ status, block, signIn }, index) =>
  !block &&
  ((status >= 200 && status < 300) ||
    status === 401 ||
    (index === 1 && status === 404) ||
    (index === 2 && signIn === true && status >= 300 && status < 400));

// A disabled web check is still shown but must not interfere with desktop recovery.
export const recoveryChecks = (results, settings) =>
  settings.filters[2] ? results : results.slice(0, 2);
const desktopHealthy = (results) => results.slice(0, 2).every(reachable);

export const limits = {
  warningSeconds: [5, 600, 20],
  restartMinutes: [1, 1440, 60],
  failureLimit: [1, 99, 3],
};
export const powerLabels = {
  sleep: "睡眠",
  hibernate: "休眠",
  shutdown: "关机",
};
export function recoverySettings(saved) {
  const valid = Object.hasOwn(powerLabels, saved.powerAction);
  const options = {
    powerEnabled: valid && saved.powerEnabled === true,
    powerAction: valid ? saved.powerAction : "sleep",
  };
  for (const [key, [min, max, fallback]] of Object.entries(limits)) {
    const n = saved[key];
    options[key] = Number.isInteger(n) && n >= min && n <= max ? n : fallback;
  }
  return options;
}

const agents = ["Codex", "Antigravity"];
const targets = (mask) => ({ codex: mask[0], antigravity: mask[1] });
const names = (mask) => agents.filter((_, i) => mask[i]).join("、");
const failures = (results) =>
  agents.map((_, i) => {
    const r = results[i];
    return (
      !!r &&
      Number.isInteger(r.status) &&
      !r.block &&
      !r.refusal &&
      r.status !== 429 &&
      !reachable(r, i)
    );
  });
async function countdown(io, seconds, message) {
  await io.act("show");
  try {
    for (let i = seconds; i > 0; i--) {
      if (io.stopped()) return false;
      io.warn(i, message);
      await io.wait(1000);
    }
    return !io.stopped();
  } finally {
    io.warn(0);
  }
}

// Only an actual client relaunch can advance its retry count. Recheck on
// the original route after rollback before deciding whether to disconnect.
export function failureGuard() {
  const streak = [0, 0];
  const reset = () => streak.fill(0);
  function observe(results) {
    failures(results).forEach((failed, i) => {
      if (!failed) streak[i] = 0;
    });
  }
  async function finish(io, settings, original, retried) {
    const cfg = recoverySettings(settings);
    const eligible = () =>
      !io.stopped() &&
      io.online() &&
      connected(io.current()) &&
      !connectionChanged(original, io.current());
    if (
      !cfg.powerEnabled ||
      !settings.auto ||
      settings.restart !== true ||
      original.chain ||
      !eligible()
    ) {
      reset();
      return;
    }
    if (!retried?.some((on) => on === true)) return;
    await io.act("state");
    if (!eligible()) {
      reset();
      return;
    }
    const last = recoveryChecks(await io.check(), settings);
    if (!eligible() || last.some((r) => r.status === 429)) {
      reset();
      return;
    }
    const due = failures(last).map((failed, i) => {
      if (!failed) streak[i] = 0;
      if (retried[i] !== true || !failed) return false;
      streak[i]++;
      io.log(
        agents[i] + t(" 连续重试失败 ") + streak[i] + " / " + cfg.failureLimit,
      );
      return streak[i] >= cfg.failureLimit;
    });
    if (!due.some(Boolean)) return;
    reset();
    const running = await io.act("inspect", targets(due));
    const active = due.map((on, i) => on && running[i]);
    if (!active.some(Boolean)) {
      io.log(t("异常客户端未运行，跳过电源操作"));
      return;
    }
    const power = t(powerLabels[cfg.powerAction]);
    const message =
      t("将断开 VPN，正常退出 ") +
      names(active) +
      t("，然后请求系统") +
      power +
      t("。请保存工作。");
    if (!(await countdown(io, cfg.warningSeconds, message))) return;
    await io.act("state");
    if (!eligible()) return;
    const latest = recoveryChecks(await io.check(), settings);
    const confirmed = failures(latest).map((failed, i) => failed && active[i]);
    if (
      !confirmed.some(Boolean) ||
      latest.some((r) => r.status === 429) ||
      !eligible()
    ) {
      io.log(t("未确认持续失败，取消断开和电源操作"));
      return;
    }
    const stillRunning = await io.act("inspect", targets(confirmed));
    const selected = confirmed.map((on, i) => on && stillRunning[i]);
    if (!selected.some(Boolean)) return;
    await io.act("state");
    if (!eligible()) return;
    await io.act("disconnect");
    if (
      io.stopped() ||
      io.current().system ||
      io.current().tun ||
      !io.current().running
    ) {
      io.log(t("已停止后续操作"));
      return;
    }
    io.log(t("VPN 已断开，正在退出 ") + names(selected) + t(" 并请求") + power);
    await io.act("power", { ...targets(selected), operation: cfg.powerAction });
    return true;
  }
  return { reset, observe, finish };
}

export async function recover(io, initial, settings) {
  const { act, check, log, wait, stopped, online } = io;
  const undo = [];
  let success = false,
    blocked = false,
    unverified = false,
    results = [];
  async function verify() {
    results = recoveryChecks(await check(), settings);
    if (stopped()) throw Error(t("已取消"));
    if (results.some((r) => r.status === 429))
      throw Error(t("服务限流，暂停恢复"));
    if (!online()) throw Error(t("本机离线，暂停恢复"));
    blocked = results.some((r) => r.block);
    unverified = results.some((r) => r.unverified);
    return results.every(reachable) && (!undo.length || !unverified);
  }
  async function step(label, op, params, restore) {
    if (stopped()) throw Error(t("已取消"));
    log(label);
    try {
      await act(op, params);
    } catch (error) {
      log(String(error));
      return false;
    }
    undo.push(restore);
    await wait(1300);
    success = await verify();
    return success;
  }
  async function tryNodes(state) {
    if (!state.group || !state.current || state.mode === "direct") return false;
    const affected = results.filter((r, i) => !reachable(r, i) || r.unverified);
    if (
      affected.length &&
      affected.every((r) => r.route?.length && !r.route.includes(state.group))
    ) {
      log(t("异常服务未经过所选代理组，跳过该组"));
      return false;
    }
    log(t("测速并筛选节点 · ") + state.group);
    const nodes = await shortlist(
      io,
      settings,
      state.active,
      [...state.sources.keys()],
      state.current,
    );
    let previous = state.current;
    for (const name of nodes) {
      const old = previous,
        size = undo.length,
        group = state.group;
      if (
        await step(t("试用 ") + name, "node", { name, group }, () =>
          act("node", { name: old, group }),
        )
      )
        return true;
      if (undo.length > size) previous = name;
    }
    return false;
  }
  try {
    await wait(3000);
    if (stopped()) return false;
    if (await verify()) return true;
    const originalFailures = failures(results);
    const webOnly = desktopHealthy(results);
    if (await tryNodes(initial)) return true;
    if (
      !blocked &&
      !initial.tun &&
      (await step(t("启用 TUN"), "tun", { on: true }, () =>
        initial.system
          ? act("system", { on: true })
          : act("tun", { on: false }),
      ))
    )
      return true;
    if (
      settings.backup &&
      initial.active &&
      settings.backup !== initial.active &&
      initial.profiles.some((p) => p.id === settings.backup)
    ) {
      const before = undo.length;
      if (
        await step(t("切换备用订阅"), "profile", { id: settings.backup }, () =>
          act("profile", { id: initial.active }),
        )
      )
        return true;
      if (undo.length > before && (await tryNodes(io.current()))) return true;
    } else log(t("没有可用的备用订阅"));
    if (blocked || unverified) {
      log(t("出口受限或未核实，跳过客户端重启"));
      return false;
    }
    if (webOnly || desktopHealthy(results)) {
      log(t("仅网页异常，跳过客户端重启"));
      return false;
    }
    if (!settings.restart || stopped()) return false;
    const { restartMinutes, warningSeconds } = recoverySettings(settings);
    if (Date.now() - settings.lastRestart < restartMinutes * 60000) {
      log(t("距离上次重开不足 ") + restartMinutes + t(" 分钟"));
      return false;
    }
    const failed = failures(results).map((on, i) => on && originalFailures[i]);
    if (!failed.some(Boolean)) return false;
    if (
      !(await countdown(
        io,
        warningSeconds,
        t("将请求 ") +
          names(failed) +
          t(" 正常退出并重新打开，可能中断任务。请保存工作。"),
      ))
    )
      return false;
    if (await verify()) {
      success = true;
      return true;
    }
    if (blocked || unverified || desktopHealthy(results)) return false;
    const selected = failures(results).map((on, i) => on && failed[i]);
    if (!selected.some(Boolean)) return false;
    io.markRestart();
    const statuses = (await act("restart", targets(selected))) || [];
    log(names(selected) + " · " + statuses.join(" · "));
    await wait(2000);
    success = await verify();
    let j = 0;
    const reopened = selected.map(
      (on) => on && ["reopened", "opened"].includes(statuses[j++]),
    );
    if (!success && reopened.some(Boolean)) {
      const stillFailed = failures(results);
      io.onRetry?.(
        reopened.map((on, i) => on && stillFailed[i]),
        results,
      );
    }
    return success;
  } finally {
    io.warn(0);
    if (!success && undo.length) {
      let failed = false;
      for (const restore of undo.reverse()) {
        try {
          await restore();
        } catch {
          failed = true;
        }
      }
      log(failed ? t("部分配置未能还原，请手动检查") : t("已还原原连接"));
      await check().catch(() => {});
    }
  }
}
