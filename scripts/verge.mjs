import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, copyFileSync, cpSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../", import.meta.url));
const tree = path.join(root, ".cache", "rev-2.6.0");
const revision = "a5f58a7f5a95eb59cba5e6b7bbe3bb858185c8fd";
const mode = process.argv[2] || "build";
const run = (exe, args, options = {}) =>
  execFileSync(exe, args, { cwd: tree, stdio: "inherit", ...options });
if (!existsSync(path.join(tree, ".git"))) {
  mkdirSync(path.dirname(tree), { recursive: true });
  run(
    "git",
    [
      "-c",
      "core.autocrlf=false",
      "clone",
      "--depth",
      "1",
      "--branch",
      "v2.6.0",
      process.env.SILKITE_VERGE_SOURCE ||
        process.env.NETSWITCH_VERGE_SOURCE ||
        "https://github.com/clash-verge-rev/clash-verge-rev.git",
      tree,
    ],
    { cwd: root },
  );
}
const git = (...args) =>
  run("git", args, { encoding: "utf8", stdio: "pipe" }).trim();
if (git("rev-parse", "HEAD") !== revision)
  throw Error("Unexpected Verge revision");
for (const filename of [
  "verge.patch",
  "packaging.patch",
  "binaries.patch",
  "service.patch",
]) {
  const patch = path.join(root, "bridge", filename);
  try {
    git("apply", "--reverse", "--check", patch);
  } catch {
    run("git", ["apply", patch]);
  }
}
copyFileSync(
  path.join(root, "bridge", "Info.plist"),
  path.join(tree, "src-tauri", "Info.plist"),
);
for (const file of [
  "local_profile.rs",
  "free_guard.rs",
  "free_probe.rs",
  "net_clients.rs",
  "net_check.rs",
  "net_chain.rs",
  "net_rules.rs",
  "reopen.sh",
  "reopen.ps1",
]) {
  copyFileSync(
    path.join(root, "bridge", file),
    path.join(tree, "src-tauri", "src", "feat", file),
  );
}
for (const file of [
  "icon.png",
  "tray-icon.ico",
  "tray-icon-sys.ico",
  "tray-icon-tun.ico",
  "tray-icon-mono.ico",
  "tray-icon-sys-mono-new.ico",
  "tray-icon-tun-mono-new.ico",
  "icon.icns",
  "icon.ico",
  "32x32.png",
  "128x128.png",
  "128x128@2x.png",
]) {
  copyFileSync(
    path.join(root, "app", "icons", file),
    path.join(tree, "src-tauri", "icons", file),
  );
}
cpSync(path.join(root, "app", "ui"), path.join(tree, "dist"), {
  recursive: true,
});
if (mode === "core") {
  const host = run("rustc", ["-vV"], { stdio: "pipe", encoding: "utf8" }).match(
    /^host: (\S+)/m,
  )?.[1];
  if (!host) throw Error("Missing Rust host");
  run(process.execPath, ["scripts/prebuild.mjs", host]);
} else if (mode === "build") {
  const target = { darwin: "app", win32: "nsis", linux: "deb" }[
    process.platform
  ];
  const cli = path.join(root, "node_modules", "@tauri-apps", "cli", "tauri.js");
  run(
    process.execPath,
    [
      cli,
      "build",
      "--config",
      path.join(root, "bridge", "tauri.json"),
      "--bundles",
      target,
      ...process.argv.slice(3),
    ],
    {
      env: {
        CARGO_PROFILE_RELEASE_STRIP: "symbols",
        CARGO_PROFILE_RELEASE_DEBUG: "0",
        CARGO_PROFILE_RELEASE_OPT_LEVEL: "s",
        CARGO_PROFILE_RELEASE_LTO: "false",
        CARGO_PROFILE_RELEASE_CODEGEN_UNITS: "16",
        ...process.env,
      },
    },
  );
} else if (mode !== "sync") throw Error("Unknown command");
