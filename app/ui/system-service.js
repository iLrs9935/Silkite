import { t } from "./i18n.js";

export function serviceAction(s) {
  if (!s || s.opInFlight) return null;
  if (s.service === "notInstalled") return "install";
  if (["unavailable", "versionMismatch"].includes(s.service))
    return "reinstall";
  if (s.serviceUsable && s.mode !== "Service") return "activate";
  return null;
}

export function canTunnel(s) {
  return (
    !!s &&
    !s.opInFlight &&
    (s.isAdmin || (s.serviceUsable && s.mode === "Service"))
  );
}

export const serviceLabels = {
  install: "一键安装",
  reinstall: "重新安装",
  activate: "启用服务",
  uninstall: "卸载服务",
};

export function serviceStatus(s) {
  if (!s) return t("正在检查系统服务");
  if (s.serviceUsable)
    return t(s.mode === "Service" ? "服务运行中" : "服务已就绪，内核尚未接入");
  return t(
    {
      notInstalled: "系统服务未安装",
      versionMismatch: "服务版本不匹配",
      unavailable: "系统服务不可用",
    }[s.service] || "无法确认服务状态",
  );
}

export async function changeService(call, action) {
  const before = await call("get_runtime_state");
  const allowed = serviceAction(before);
  if (
    before.opInFlight ||
    (allowed !== action &&
      !(
        ["uninstall", "reinstall"].includes(action) &&
        ["ready", "unavailable", "versionMismatch"].includes(before.service)
      ))
  )
    throw Error(t("服务状态已变化，请重新检查"));
  try {
    if (action === "uninstall") {
      await call("uninstall_service");
      const current = await call("get_runtime_state");
      if (current.service !== "notInstalled")
        throw Error(t("无法确认服务状态"));
      return current;
    }
    if (action !== "activate") {
      const result = await call(
        action === "install" ? "install_service" : "reinstall_service",
      );
      if (result?.status !== "installed")
        throw Error(t("服务未能接管内核，请检查系统授权"));
    }
    await call("restart_core");
    const current = await call("get_runtime_state");
    if (!current.serviceUsable || current.mode !== "Service")
      throw Error(t("服务未能接管内核，请检查系统授权"));
    return current;
  } catch (error) {
    // Reinstallation stops the old core before requesting elevation.
    if (before.mode !== "NotRunning") {
      const after = await call("get_runtime_state").catch(() => null);
      if (after?.mode === "NotRunning")
        await call("restart_core").catch(() => {});
    }
    throw error;
  }
}

export async function prepareTunnel(call, ask, change) {
  const current = await call("get_runtime_state");
  if (canTunnel(current)) return true;
  const action = serviceAction(current);
  if (!action) throw Error(t("无法确认服务状态"));
  if (!ask) throw Error(t("自动恢复已跳过 TUN，请在偏好设置中启用系统服务"));
  if (!(await ask(action, current))) return false;
  await change(action);
  return true;
}
