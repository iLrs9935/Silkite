import {
  blockEntries,
  blockedUntil,
  deadline,
  pruneBlocks,
  setBlock,
} from "../app/ui/blocklist.js";
import test from "node:test";
import assert from "node:assert/strict";
import { recover, reachable } from "../app/ui/recovery.js";
const initial = {
  sources: new Map([
    ["A", {}],
    ["B", {}],
    ["C", {}],
  ]),
  group: "Selector",
  current: "A",
  tun: false,
  active: "first",
  profiles: [{ id: "backup" }],
};
const options = {
  filters: [false, false],
  banned: [[], []],
  ips: [[], []],
  backup: "backup",
  restart: true,
  lastRestart: 0,
};
function simulation(after = Infinity, cancel = false) {
  const sequence = [];
  let stop = false;
  const io = {
    act: async (op, a) => {
      if (op === "measure")
        return [
          { name: "B", ms: 33 },
          { name: "C", ms: 11 },
        ];
      sequence.push(a?.name || a?.id || (op === "tun" ? String(a.on) : op));
    },
    check: async () =>
      sequence.length >= after
        ? [{ status: 401 }, { status: 404 }]
        : [{ status: 0 }, { status: 404 }],
    current: () => ({ active: "backup", sources: new Map() }),
    online: () => true,
    stopped: () => stop,
    wait: async () => {},
    log: () => {},
    markRestart: () => {},
    warn: (n) => {
      if (n === 19 && cancel) stop = true;
    },
  };
  return { sequence, io };
}
test("stop at the fastest working route", async () => {
  let { io, sequence } = simulation(1);
  assert.equal(await recover(io, initial, options), true);
  assert.deepEqual(sequence, ["C"]);
});
test("restart last, then roll back profile, TUN and selection", async () => {
  let { io, sequence } = simulation();
  assert.equal(await recover(io, initial, options), false);
  assert.deepEqual(sequence, [
    "C",
    "B",
    "true",
    "backup",
    "show",
    "restart",
    "first",
    "false",
    "C",
    "A",
  ]);
});
test("cancel the countdown", async () => {
  let { io, sequence } = simulation(Infinity, true);
  await recover(io, initial, options);
  assert.ok(!sequence.includes("restart"));
  assert.equal(sequence.at(-1), "A");
});
test("unavailable TUN does not preclude backup", async () => {
  let { io, sequence } = simulation(3);
  let act = io.act;
  io.act = async (op, a) => {
    if (op === "tun") throw Error();
    return act(op, a);
  };
  assert.ok(await recover(io, initial, options));
  assert.equal(sequence.at(-1), "backup");
});
test("rate limit cannot start a switch", async () => {
  let { io, sequence } = simulation();
  io.check = async () => [{ status: 429 }, { status: 0 }];
  await assert.rejects(recover(io, initial, options));
  assert.deepEqual(sequence, []);
});
test("check response semantics", () => {
  assert.ok([{ status: 401 }, { status: 404 }].every(reachable));
  assert.ok(![{ status: 404 }, { status: 200 }].every(reachable));
});

import {
  blockedNode,
  applyPolicy,
  reasons,
  shortlist,
  identity,
  uncertainty,
  observations,
  serviceSettings,
} from "../app/ui/policy.js";
import { readProfile } from "../app/ui/import.js";
const exit = (country, ip = "192.0.2.1") => ({
  gpt: { country, ip },
  google: { country, ip },
  paths: ["matched", "matched", "matched"],
});
const policy = (codex, antigravity, web = false) =>
  serviceSettings({ filters: [codex, antigravity, web] });
const healthy = [{ status: 401 }, { status: 404 }, { status: 200 }];
test("upgrades two-service settings without rewriting personal lists", () => {
  const original = {
    filters: [false, true],
    banned: [[identity("p", "A")], []],
    ips: [[], ["192.0.2.1"]],
    auto: true,
  };
  const prefs = serviceSettings(original);
  assert.deepEqual(prefs.filters, [false, true, true]);
  assert.equal(prefs.auto, true);
  assert.deepEqual(prefs.banned, [...original.banned, []]);
  assert.deepEqual(prefs.ips, [...original.ips, []]);
  prefs.ips[2].push("192.0.2.123");
  assert.deepEqual(prefs.ips[1], ["192.0.2.1"]);
  assert.deepEqual(serviceSettings(JSON.parse(JSON.stringify(prefs))), prefs);
});
test("region uses observed IP, not label or Gemini API availability", () => {
  const all = policy(true, true, true);
  assert.deepEqual(reasons(exit("TW"), all, "p", "香港 01"), ["", "", ""]);
  assert.deepEqual(reasons(exit("HK"), all, "p", "台湾 01"), [
    "Codex 地区受限",
    "",
    "",
  ]);
  assert.deepEqual(reasons(exit("MC"), all, "p", "美国"), [
    "",
    "Antigravity 地区受限",
    "",
  ]);
  assert.equal(reasons(exit("CN"), all, "p", "A")[2], "Gemini 网页版 地区受限");
});
test("Google services match each chain separately and never inherit a split exit", () => {
  const e = exit("TW"),
    prefs = policy(false, true, true);
  prefs.ips[1].push(e.google.ip);
  prefs.ips[2].push(e.google.ip);
  for (const i of [1, 2]) {
    const j = 3 - i;
    e.paths[i] = "split";
    assert.equal(uncertainty(e, i), "检测与服务分流");
    assert.equal(observations(e)[i], undefined);
    const results = applyPolicy(healthy, e, prefs, "p", "A");
    assert.equal(results[i].block, "");
    assert.ok(results[i].unverified);
    assert.equal(results[j].block, "IP 已屏蔽");
    e.paths[i] = "matched";
  }
  delete e.google;
  e.network = e.gpt;
  assert.deepEqual(observations(e), [e.gpt, undefined, undefined]);
  assert.equal(uncertainty(e, 2), "出口未知");
});
test("each service can independently block a manual IP or the actual egress node", () => {
  for (let i = 0; i < 3; i++) {
    const prefs = serviceSettings();
    const e = { ...exit("TW"), routes: [["a"], ["b"], ["c"]] };
    prefs.banned[i].push(identity("p", "c"));
    assert.equal(reasons(e, prefs, "p", "z")[2], i === 2 ? "节点已屏蔽" : "");
    prefs.banned[i] = [];
    prefs.ips[i].push(e.google.ip);
    assert.deepEqual(
      reasons(e, prefs, "p", "z").map(Boolean),
      [0, 1, 2].map((j) => j === i),
    );
    prefs.filters[i] = false;
    assert.deepEqual(reasons(e, prefs, "p", "z"), ["", "", ""]);
    assert.equal(prefs.ips[i].length, 1);
  }
});
test("Gemini Web sign-in is a response but an unrelated redirect and 404 are not", () => {
  assert.ok(reachable({ status: 302, signIn: true }, 2));
  assert.equal(reachable({ status: 302 }, 2), false);
  assert.equal(reachable({ status: 404 }, 2), false);
});
test("a web-only outage never restarts the two desktop clients", async () => {
  const { io, sequence } = simulation();
  io.check = async () => [healthy[0], healthy[1], { status: 0 }];
  assert.equal(
    await recover(io, initial, { ...options, ...policy(true, true, true) }),
    false,
  );
  assert.ok(sequence.includes("C"));
  assert.ok(!sequence.includes("show") && !sequence.includes("restart"));
  assert.equal(sequence.at(-1), "A");
});
test("disabled web filter leaves desktop recovery alone even if Gemini is rate-limited", async () => {
  const { io, sequence } = simulation();
  io.check = async () => [healthy[0], healthy[1], { status: 429 }];
  assert.equal(
    await recover(io, initial, { ...options, ...policy(true, true, false) }),
    true,
  );
  assert.deepEqual(sequence, []);
});
test("automatic recovery validates Gemini against its own IP list after switching", async () => {
  const { io, sequence } = simulation();
  const prefs = { ...options, ...policy(false, false, true) };
  prefs.ips[2] = ["192.0.2.1"];
  io.check = async () =>
    applyPolicy(
      healthy,
      exit("JP", sequence.at(-1) === "B" ? "192.0.2.2" : "192.0.2.1"),
      prefs,
      "p",
      "A",
    );
  assert.ok(await recover(io, initial, prefs));
  assert.deepEqual(sequence, ["C", "B"]);
});
test("automatic recovery rolls back an unverified candidate and never restarts clients", async () => {
  const { io, sequence } = simulation();
  io.check = async () =>
    sequence.length
      ? [{ status: 401 }, { status: 404, unverified: "检测与服务分流" }]
      : [{ status: 0 }, { status: 404 }];
  assert.equal(await recover(io, initial, options), false);
  assert.equal(sequence.at(-1), "A");
  assert.ok(!sequence.includes("restart"));
});
test("automatic selection excludes manually blocked and down nodes", async () => {
  const prefs = policy(true, false);
  prefs.banned[0].push(identity("first", "B"));
  const io = {
    stopped: () => false,
    act: async (op, { names }) =>
      names.map((name) => ({ name, ms: name === "D" ? null : 1 })),
  };
  assert.deepEqual(
    await shortlist(io, prefs, "first", ["A", "B", "C", "D"], "A"),
    ["C"],
  );
});
test("file drop accepts YAML with a BOM, rejects other and oversized files", async () => {
  const file = new File(["\ufeffproxies: []"], "my.profile.YML");
  assert.deepEqual(await readProfile([file]), {
    name: "my.profile",
    input: "proxies: []",
  });
  await assert.rejects(readProfile([new File(["a"], "bad.txt")]));
  await assert.rejects(readProfile([{ name: "too-big.yaml", size: 8388609 }]));
  await assert.rejects(readProfile([file, file]));
});
test("all eight combinations apply only enabled lists", () => {
  for (let mask = 0; mask < 8; mask++) {
    const prefs = policy(...[1, 2, 4].map((bit) => Boolean(mask & bit)));
    assert.deepEqual(
      reasons(exit("CN"), prefs, "p", "A").map(Boolean),
      prefs.filters,
    );
    assert.deepEqual(reasons(exit("TW"), prefs, "p", "A"), ["", "", ""]);
  }
});
test("latency check samples the subscription in bounded, non-repeating batches", async () => {
  for (const count of [0, 5, 10, 44, 5000]) {
    const names = Array.from({ length: count }, (_, i) => String(i));
    const batches = [];
    const io = {
      stopped: () => false,
      act: async (_, { names: batch }) => {
        batches.push(batch);
        return [];
      },
    };
    await shortlist(io, policy(true, false), "p", names);
    assert.ok(batches.every((batch) => batch.length <= 8));
    assert.equal(batches.flat().length, Math.min(count, 48));
    assert.equal(new Set(batches.flat()).size, Math.min(count, 48));
    if (count >= 8) assert.ok(Number(batches[0].at(-1)) >= count * 0.8);
  }
});

import { selection, invoke } from "../app/ui/verge.js";
test("uses the actual manual group and provider record, retaining nested groups", () => {
  const source = {
    kind: "provider",
    providerName: "source",
    proxyName: "Alpha",
  };
  const g = {
    type: "Selector",
    name: "AI",
    now: "Alpha",
    members: [
      { kind: "node", recordId: "a", name: "Alpha" },
      { kind: "node", recordId: "b", name: "剩余流量" },
      { kind: "group", name: "Auto" },
    ],
  };
  const view = {
    groups: [g],
    global: { ...g, name: "GLOBAL" },
    records: { a: { source, type: "Trojan" }, b: { source, type: "Trojan" } },
  };
  const result = selection(view, "rule", "AI");
  assert.deepEqual(result.nodes, ["Alpha", "Auto"]);
  assert.deepEqual(result.sources.get("Alpha"), source);
  assert.equal(selection(view, "global", "AI").group, "GLOBAL");
});
test("loading the Verge dashboard does not mutate existing TUN, port, or profiles", async () => {
  const data = {
    get_profiles: {
      current: "p",
      items: [
        { uid: "p", type: "local", name: "Test" },
        { uid: "ignored", type: "script" },
      ],
    },
    get_verge_config: { enable_system_proxy: false },
    "plugin:mihomo|get_base_config": {
      mode: "rule",
      mixedPort: 7900,
      tun: { enable: true },
    },
    get_proxy_view: { groups: [] },
    "plugin:mihomo|get_version": { version: "v1.19.35" },
  };
  const calls = [];
  globalThis.window = {
    __TAURI__: {
      core: {
        invoke: async (op, args) => {
          calls.push(op);
          return data[op];
        },
      },
    },
  };
  try {
    const state = await invoke("state", {}, {}, {});
    assert.equal(state.active, "p");
    assert.equal(state.profiles.length, 1);
    assert.equal(state.port, 7900);
    assert.equal(state.tun, true);
    assert.deepEqual(calls, Object.keys(data));
  } finally {
    delete globalThis.window;
  }
});

import { connected, connectionChanged } from "../app/ui/recovery.js";
import { amplitude, trafficMeter } from "../app/ui/traffic.js";

test("automatic recovery defaults on, preserves opt-out and requires an active proxy", () => {
  assert.equal(serviceSettings().auto, true);
  assert.equal(serviceSettings({ auto: false }).auto, false);
  const local = { running: true, mode: "rule", tun: false, system: false };
  assert.equal(connected(local), false);
  assert.equal(connected({ ...local, tun: true }), true);
  assert.equal(connected({ ...local, system: true }), true);
  assert.equal(connected({ ...local, system: true, mode: "direct" }), false);
  assert.equal(connected({ ...local, tun: true, running: false }), false);
  assert.equal(connectionChanged(local, { ...local }), false);
  for (const key of [
    "mode",
    "system",
    "tun",
    "active",
    "group",
    "current",
    "updated",
  ])
    assert.equal(
      connectionChanged(local, { ...local, [key]: "changed" }),
      true,
    );
});

test("wave height follows combined throughput and caps bursts", () => {
  assert.ok(amplitude(0, 0) < amplitude(1024, 0));
  assert.ok(amplitude(0, 1024) < amplitude(0, 1024 ** 2));
  assert.equal(amplitude(1024, 1024), amplitude(0, 2048));
  assert.equal(amplitude(0, 1024 ** 3), amplitude(0, 1024 ** 4));
});

test("redrawing keeps a single traffic stream and ignores late samples after disconnect", async () => {
  const rates = { up: {}, down: {} },
    closed = [],
    channels = [];
  const hero = { style: { setProperty() {} } };
  const meter = trafficMeter({
    Channel: class {
      constructor(cb) {
        this.send = cb;
      }
    },
    invoke: async (name, args) => {
      if (name.endsWith("|ws_traffic")) return channels.push(args.onMessage);
      closed.push(args.id);
    },
  });
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  globalThis.document = { getElementById: (id) => rates[id] };
  try {
    meter(hero);
    meter(hero);
    await tick();
    assert.equal(channels.length, 1);
    channels[0].send({ up: 128, down: 2048 });
    assert.equal(rates.down.textContent, "2.0 KB/s");
    meter(null);
    meter(hero);
    await tick();
    channels[1].send({ up: 100, down: 512 });
    channels[0].send({ up: 9000, down: 9000 });
    assert.equal(rates.down.textContent, "512 B/s");
    meter(null);
    await tick();
    assert.deepEqual(closed, [1, 2]);
  } finally {
    meter(null);
    delete globalThis.document;
  }
});

test("system and TUN switch together, and an unavailable TUN restores the original proxy", async () => {
  const patches = [];
  let system = true,
    tun = false,
    unavailable = false;
  const invokeCore = async (name, args) => {
    switch (name) {
      case "patch_verge_config":
        patches.push(args.payload);
        system = args.payload.enable_system_proxy;
        tun = args.payload.enable_tun_mode && !unavailable;
        return;
      case "get_profiles":
        return { items: [] };
      case "get_verge_config":
        return { enable_system_proxy: system };
      case "plugin:mihomo|get_base_config":
        return { mixedPort: 7890, mode: "rule", tun: { enable: tun } };
      default:
        return null;
    }
  };
  globalThis.window = { __TAURI__: { core: { invoke: invokeCore } } };
  try {
    const tunnel = await invoke("tun", { on: true }, { system, tun }, {});
    assert.ok(tunnel.tun && !tunnel.system);
    const proxy = await invoke("system", { on: true }, tunnel, {});
    assert.ok(proxy.system && !proxy.tun);
    unavailable = true;
    await assert.rejects(invoke("tun", { on: true }, proxy, {}), /TUN 未就绪/);
    assert.ok(system && !tun);
    assert.equal(patches.length, 4);
    assert.ok(
      patches.every((p) => p.enable_system_proxy !== p.enable_tun_mode),
    );
    const off = await invoke("disconnect", {}, proxy, {});
    assert.ok(!off.system && !off.tun);
  } finally {
    delete globalThis.window;
  }
});

test("failed automatic TUN recovery returns to system proxy", async () => {
  const { io, sequence } = simulation();
  await recover(
    io,
    { ...initial, system: true },
    { ...options, backup: "", restart: false },
  );
  assert.deepEqual(sequence, ["C", "B", "true", "system", "C", "A"]);
});

import {
  candidates,
  enableChain,
  usingChain,
  decodeChain,
  disableChain,
} from "../app/ui/chain.js";

const coast = { id: "q", name: "東京" };
const north = { id: "r", name: "東京" };

function chainFixture(samples, delay) {
  let state = {
    running: true,
    active: "p",
    group: "G",
    mode: "rule",
    current: "A",
    nodes: ["A"],
    profiles: ["p", "q", "r"].map((id) => ({ id })),
    savedChain: ["other", "other group", "X", "Y"],
  };
  return {
    current: () => state,
    check: async () =>
      samples.map((sample) => ({
        ...sample,
        route: sample.route?.map((name) =>
          name === "exit" ? state.chain?.target : name,
        ),
      })),
    act: async (op, args) => {
      if (op === "measure") {
        assert.deepEqual(args.names, [state.chain.target]);
        return [{ ms: delay }];
      }
      if (op === "node") state = { ...state, current: args.name };
      if (op === "chain") {
        state = {
          ...state,
          savedChain: args.links,
          chain: decodeChain(args.links, state.active),
        };
      }
    },
  };
}
test("chain rejects duplicated or missing hops and scopes bans to the source subscription", async () => {
  const io = chainFixture([]);
  const settings = serviceSettings();
  await assert.rejects(enableChain(io, settings, coast, coast), /不同/);
  await assert.rejects(
    enableChain(io, settings, coast, { id: "missing", name: "B" }),
  );
  settings.banned[0].push(identity("q", "東京"));
  assert.deepEqual(candidates(["A", "東京"], settings, "q"), ["A"]);
  assert.deepEqual(candidates(["A", "東京"], settings, "r"), ["A", "東京"]);
  await assert.rejects(enableChain(io, settings, coast, north));
  assert.equal(io.current().savedChain[0], "other");
});
test("two same-named hops can use independent subscriptions in either order and keep a third rule profile", async () => {
  for (const [entry, exit, route, delay] of [
    [coast, north, ["exit", "G"], null],
    [north, coast, ["other"], 125],
  ]) {
    const io = chainFixture([{ status: 401, route }], delay);
    await enableChain(io, serviceSettings(), entry, exit);
    const state = io.current();
    assert.equal(state.active, "p");
    assert.deepEqual(state.savedChain.slice(0, 6), [
      "p",
      "G",
      "東京",
      "東京",
      entry.id,
      exit.id,
    ]);
    assert.match(state.current, /^NS-.*-out$/);
    assert.ok(usingChain(state));
    await disableChain(io);
    assert.equal(io.current().current, "A");
    assert.equal(io.current().chain, null);
  }
});
test("legacy chains retain the original exit and remain scoped to their profile", () => {
  const links = ["p", "G", "A", "B"];
  const chain = decodeChain(links, "p");
  assert.equal(chain.entryId, "p");
  assert.equal(chain.exitId, "p");
  assert.equal(chain.target, "B");
  assert.equal(decodeChain(links, "q"), null);
});
test("failed or restricted exit restores selection and saved chain", async () => {
  for (const sample of [
    { status: 0 },
    { status: 401, route: ["exit", "G"], block: "地区受限" },
  ]) {
    const io = chainFixture([sample], null);
    const previous = io.current();
    await assert.rejects(
      enableChain(io, serviceSettings(), coast, north),
      /已撤销/,
    );
    assert.deepEqual(io.current().savedChain, previous.savedChain);
    assert.equal(io.current().current, "A");
  }
});

import { failureGuard, recoverySettings } from "../app/ui/recovery.js";
test("power is opt-in and invalid settings cannot select a power operation", () => {
  assert.deepEqual(
    recoverySettings({
      powerEnabled: true,
      powerAction: "reboot",
      warningSeconds: 1,
      restartMinutes: -1,
      failureLimit: 0,
    }),
    {
      powerEnabled: false,
      powerAction: "sleep",
      warningSeconds: 20,
      restartMinutes: 60,
      failureLimit: 3,
    },
  );
  assert.equal(recoverySettings({}).powerEnabled, false);
});
test("restart interval and countdown follow preferences and target the failing agent", async () => {
  const { io, sequence } = simulation();
  const timer = [];
  io.warn = (n) => {
    if (n) timer.push(n);
  };
  let called;
  const act = io.act;
  io.act = async (op, a) => {
    if (op === "restart") called = a;
    return act(op, a);
  };
  const settings = {
    ...options,
    warningSeconds: 6,
    lastRestart: Date.now() - 120000,
    restartMinutes: 5,
  };
  await recover(io, initial, settings);
  assert.ok(!sequence.includes("show"));
  await recover(io, initial, { ...settings, restartMinutes: 1 });
  assert.deepEqual(timer, [6, 5, 4, 3, 2, 1]);
  assert.deepEqual(called, { codex: true, antigravity: false });
});
const down = [{ status: 0 }, { status: 0 }, { status: 200 }];
const codexDown = [down[0], healthy[1], healthy[2]];
const antigravityDown = [healthy[0], down[1], healthy[2]];
function powerFixture(overrides = {}) {
  const guard = failureGuard();
  const original = {
    running: true,
    mode: "rule",
    tun: true,
    system: false,
    active: "first",
    current: "A",
  };
  let current = original;
  const ops = [],
    ticks = [];
  const settings = {
    auto: true,
    restart: true,
    filters: [true, true, true],
    powerEnabled: true,
    powerAction: "sleep",
    warningSeconds: 5,
    failureLimit: 1,
    ...overrides,
  };
  const io = {
    current: () => current,
    online: () => true,
    stopped: () => false,
    log: () => {},
    wait: async () => {},
    warn: (n) => {
      if (n) ticks.push(n);
    },
    act: async (op, args) => {
      ops.push([op, args]);
      if (op === "inspect") return [args.codex, args.antigravity];
      if (op === "disconnect") current = { ...current, tun: false };
    },
  };
  const round = async (
    first = codexDown,
    final = first,
    retried = [true, true],
  ) => {
    let n = 0;
    io.check = async () => (n++ ? final : first);
    guard.observe(first);
    return guard.finish(io, settings, original, retried);
  };
  return { round, io, guard, ops, ticks };
}
test("failed client retries count per agent and a healthy probe clears that agent's streak", async () => {
  const { round, guard, ops, ticks } = powerFixture({ failureLimit: 2 });
  await round();
  guard.observe(healthy);
  await round();
  await round(antigravityDown);
  assert.ok(!ops.some(([op]) => op === "show"));
  assert.equal(await round(down), true);
  assert.deepEqual(ticks, [5, 4, 3, 2, 1]);
  assert.deepEqual(ops.slice(-2), [
    ["disconnect", undefined],
    ["power", { codex: false, antigravity: true, operation: "sleep" }],
  ]);
});
test("only agents still failing after the warning are closed, with the requested power action", async () => {
  for (const powerAction of ["sleep", "shutdown", "hibernate"]) {
    const { round, ops } = powerFixture({ powerAction });
    await round(down, codexDown);
    assert.deepEqual(ops.at(-1), [
      "power",
      { operation: powerAction, codex: true, antigravity: false },
    ]);
  }
});
test("cancellation, recovery, offline, rate limiting, policy blocks, and web-only failures do not disconnect", async () => {
  for (const reason of [
    "cancel",
    "recovery",
    "offline",
    "rate",
    "blocked",
    "web",
    "idle",
    "disabled",
    "manual",
    "changed",
  ]) {
    const { round, io, ops, ticks } = powerFixture({
      powerEnabled: reason !== "disabled",
      auto: reason !== "manual",
    });
    if (reason === "cancel") io.stopped = () => ticks.length === 2;
    if (reason === "offline") io.online = () => false;
    if (reason === "idle")
      io.act = async (op) => {
        ops.push([op]);
        return [false, false];
      };
    if (reason === "changed") {
      const get = io.current;
      io.current = () =>
        ticks.length ? { ...get(), current: "changed" } : get();
    }
    const first =
      reason === "web"
        ? [healthy[0], healthy[1], down[2]]
        : reason === "blocked"
          ? [{ status: 403, block: "地区受限" }, healthy[1]]
          : codexDown;
    const last =
      reason === "recovery"
        ? healthy
        : reason === "rate"
          ? [{ status: 429 }, down[1]]
          : first;
    await round(first, last);
    assert.ok(
      !ops.some(([op]) => ["disconnect", "power"].includes(op)),
      reason,
    );
  }
});
test("failed VPN disconnection never invokes the client exit or power command", async () => {
  const { io, ops, round } = powerFixture();
  const act = io.act;
  io.act = async (op, args) => (op === "disconnect" ? null : act(op, args));
  await round();
  assert.ok(!ops.some(([op]) => op === "power"));
});

test("only actual relaunches that fail again can advance the power threshold", async () => {
  for (const [status, shouldCount] of [
    ["idle", false],
    ["denied", false],
    ["timeout", false],
    ["launch_failed", false],
    ["opened", true],
    ["reopened", true],
  ]) {
    const { io } = simulation();
    const act = io.act;
    io.act = async (op, args) => (op === "restart" ? [status] : act(op, args));
    let retried;
    io.onRetry = (mask) => {
      retried = mask;
    };
    await recover(io, initial, options);
    assert.deepEqual(retried, shouldCount ? [true, false] : undefined, status);
  }
});
test("successful retries, cooldown and disabling retries never trigger exit", async () => {
  for (const [settings, healthyAfterRestart] of [
    [{ ...options, lastRestart: Date.now() }, false],
    [{ ...options, restart: false }, false],
    [options, true],
  ]) {
    const { io } = simulation();
    const act = io.act;
    let restarted = false;
    io.act = async (op, args) => {
      if (op === "restart") {
        restarted = true;
        return ["reopened"];
      }
      return act(op, args);
    };
    io.check = async () =>
      restarted && healthyAfterRestart ? healthy : codexDown;
    io.onRetry = () => assert.fail("no failed relaunch");
    await recover(io, initial, settings);
    assert.equal(restarted, healthyAfterRestart);
  }
  const disabled = powerFixture({ restart: false });
  await disabled.round();
  assert.deepEqual(disabled.ops, []);
  const noRetry = powerFixture();
  await noRetry.round(down, down, [false, false]);
  assert.deepEqual(noRetry.ops, []);
});
test("mixed relaunch results are matched to the correct client", async () => {
  const { io } = simulation();
  const act = io.act;
  io.act = async (op, args) =>
    op === "restart" ? ["denied", "reopened"] : act(op, args);
  io.check = async () => down;
  let retry;
  io.onRetry = (mask) => {
    retry = mask;
  };
  await recover(io, initial, options);
  assert.deepEqual(retry, [false, true]);
});

import { agentAvoidance } from "../app/ui/policy.js";
const agentExit = (node, marker, ip = "192.0.2.88") => ({
  ...exit("JP", ip),
  routes: [
    ["A", "G"],
    [node, "G"],
    ["A", "G"],
  ],
  agentRefusal: marker,
});
test("a matched client location refusal outranks the Google diagnostic and 404 for Antigravity only", () => {
  const marker = { at: 10000, country: "CN", scope: "matched" };
  const e = agentExit("A", marker);
  const cache = agentAvoidance();
  cache.observe("p", e, 11000);
  const checked = applyPolicy(healthy, e, policy(true, true, true), "p", "A");
  assert.equal(checked[1].status, 404);
  assert.equal(checked[1].block, "Antigravity 地区被拒 · CN");
  assert.ok(!reachable(checked[1], 1));
  assert.ok(!checked[0].block && !checked[2].block);
  const disabled = applyPolicy(healthy, e, policy(true, false, true), "p", "A");
  assert.ok(!disabled[1].block);
  assert.equal(disabled[1].refusal.country, "CN");
  assert.equal(e.google.country, "JP");
});
test("temporary client refusals follow a subscription and route and expire", async () => {
  const cache = agentAvoidance();
  const marker = { at: 10000, country: "CN", scope: "matched" };
  cache.observe("p", agentExit("A", marker), 11000);
  const again = agentExit("A", null);
  cache.observe("p", again, 150000);
  assert.equal(again.agentRefusal, marker);
  const io = {
    stopped: () => false,
    skipAgent: (id, n) => cache.skip(id, n, 150000),
    act: async (_, a) => a.names.map((name) => ({ name, ms: 30 })),
  };
  assert.deepEqual(await shortlist(io, policy(true, true), "p", ["A", "B"]), [
    "B",
  ]);
  assert.deepEqual(await shortlist(io, policy(true, false), "p", ["A", "B"]), [
    "A",
    "B",
  ]);
  assert.ok(!cache.skip("q", "A", 150000));
  assert.ok(!cache.skip("p", "A", 910000));
  const changed = agentExit("A", null, "192.0.2.99");
  cache.observe("p", changed, 151000);
  assert.equal(changed.agentRefusal, null);
  assert.ok(!cache.skip("p", "A", 151000));
});
test("unattributed, other-route or stale errors never block the new node", () => {
  for (const [scope, at] of [
    ["split", 200000],
    ["unknown", 200000],
    ["matched", 0],
  ]) {
    const e = agentExit("B", { at, country: "CN", scope });
    const cache = agentAvoidance();
    cache.observe("p", e, 210000);
    assert.equal(reasons(e, policy(true, true), "p", "B")[1], "");
    assert.ok(!cache.skip("p", "B", 210000));
  }
});
test("a region refusal switches nodes without restarting clients or triggering a power action", async () => {
  const { io, sequence } = simulation();
  const settings = {
    ...options,
    ...policy(true, true, true),
    powerEnabled: true,
    powerAction: "shutdown",
    failureLimit: 1,
  };
  const refused = agentExit("A", {
    at: Date.now(),
    country: "CN",
    scope: "matched",
  });
  refused.routes[1] = ["A", initial.group];
  io.check = async () =>
    sequence.length
      ? healthy
      : applyPolicy(healthy, refused, settings, initial.active, "A");
  io.onRetry = () =>
    assert.fail("must not count location denial as a client failure");
  assert.equal(await recover(io, initial, settings), true);
  assert.deepEqual(sequence, ["C"]);
});

import {
  prepareTunnel,
  changeService,
  serviceAction,
} from "../app/ui/system-service.js";
const missingService = {
  service: "notInstalled",
  mode: "Sidecar",
  serviceUsable: false,
};
const activeService = {
  service: "ready",
  mode: "Service",
  serviceUsable: true,
};

test("manual TUN cancellation and unattended recovery do not elevate or patch", async () => {
  const calls = [];
  const call = async (n) => {
    calls.push(n);
    return missingService;
  };
  assert.equal(await prepareTunnel(call, async () => false), false);
  await assert.rejects(prepareTunnel(call), /跳过 TUN/);
  assert.deepEqual(calls, ["get_runtime_state", "get_runtime_state"]);
});
test("install only after consent, restart and verify the service core", async () => {
  const calls = [];
  let state = missingService;
  const call = async (n) => {
    calls.push(n);
    if (n === "get_runtime_state") return state;
    if (n === "install_service") return { status: "installed" };
    if (n === "restart_core") state = activeService;
  };
  assert.ok(
    await prepareTunnel(
      call,
      async (a) => {
        assert.equal(a, "install");
        calls.push("consent");
        return true;
      },
      (a) => changeService(call, a),
    ),
  );
  assert.deepEqual(calls, [
    "get_runtime_state",
    "consent",
    "get_runtime_state",
    "install_service",
    "restart_core",
    "get_runtime_state",
  ]);
});
test("service, elevated sidecar, inactive and damaged service states", async () => {
  for (const s of [activeService, { ...missingService, isAdmin: true }])
    assert.ok(await prepareTunnel(async () => s));
  assert.equal(
    serviceAction({ ...activeService, mode: "Sidecar" }),
    "activate",
  );
  for (const service of ["unavailable", "versionMismatch"])
    assert.equal(serviceAction({ service }), "reinstall");
  await assert.rejects(
    prepareTunnel(async () => ({ service: "unknown" })),
    /无法确认/,
  );
});
test("denied elevation, sidecar fallback and failed restart never authorize TUN", async () => {
  for (const outcome of ["denied", "sidecar", "installed"]) {
    const call = async (n) => {
      if (n === "get_runtime_state") return missingService;
      if (outcome === "denied") throw Error("denied");
      return { status: outcome };
    };
    await assert.rejects(changeService(call, "install"), /denied|未能接管/);
  }
});
test("uninstall verifies removal, stale install actions are rejected", async () => {
  let current = activeService;
  const call = async (n) => {
    if (n === "get_runtime_state") return current;
    assert.equal(n, "uninstall_service");
    current = missingService;
  };
  await assert.rejects(changeService(call, "install"), /状态已变化/);
  assert.equal(await changeService(call, "uninstall"), missingService);
});

test("timed, permanent and cleared entries never overwrite another policy", () => {
  const key = identity("p", "A"),
    s = serviceSettings(),
    now = 1000;
  assert.equal(deadline(1, "minutes", now), 61000);
  assert.equal(deadline(12, "hours", now), 43201000);
  assert.equal(deadline(3, "days", now), 259201000);
  for (const n of [-1, 0, 1.2, NaN, Infinity, Number.MAX_SAFE_INTEGER])
    assert.throws(() => deadline(n, "hours", now), RangeError);
  assert.throws(() => deadline(1, "unknown", now), RangeError);
  setBlock(s, "banned2", key, deadline(1, "minutes", now));
  setBlock(s, "banned1", key, deadline(1, "forever", now));
  s.filters[2] = false;
  const saved = serviceSettings(JSON.parse(JSON.stringify(s)));
  assert.equal(blockedNode(saved, "p", "A", now), true);
  assert.deepEqual(pruneBlocks(saved, now), { next: 61000, changed: false });
  assert.deepEqual(blockEntries(saved, "banned2", 61000), []);
  assert.equal(blockedUntil(saved, "banned2", key, 60999), 61000);
  assert.deepEqual(pruneBlocks(saved, 61000), {
    next: Infinity,
    changed: true,
  });
  saved.filters[2] = true;
  assert.equal(blockedUntil(saved, "banned2", key, 61001), null);
  assert.equal(blockedUntil(saved, "banned1", key, 61001), 0);
  setBlock(saved, "banned1", key, 62000);
  assert.equal(blockedNode(saved, "p", "A", 62000), false);
  setBlock(saved, "banned2", key, 0);
  setBlock(saved, "banned2", key, null);
  assert.equal(blockedNode(saved, "p", "A", 62000), false);
  assert.equal(blockedUntil(saved, "banned1", key, 61001), 62000);
});

test("a timed Gemini block affects only its enabled policy and subscription", () => {
  const prefs = serviceSettings();
  setBlock(prefs, "banned2", identity("p", "A"), 60000);
  assert.equal(blockedNode(prefs, "p", "A", 1), true);
  assert.equal(blockedNode(prefs, "q", "A", 1), false);
  assert.deepEqual(reasons(exit("JP"), prefs, "p", "A", 1), [
    "",
    "",
    "节点已屏蔽",
  ]);
  prefs.filters[2] = false;
  assert.equal(blockedNode(prefs, "p", "A", 2), false);
  prefs.filters[2] = true;
  assert.equal(blockedNode(prefs, "p", "A", 60000), false);
});

test("free HTTP guard defaults on and changes only its own persistent setting", async () => {
  const prefs = {};
  const actions = [];
  globalThis.window = {
    __TAURI__: {
      core: {
        async invoke(op, args) {
          if (op === "patch_verge_config") {
            actions.push(args.payload);
            Object.assign(prefs, args.payload);
          } else if (op === "get_verge_config") return prefs;
          else if (op === "get_profiles")
            return {
              current: "f",
              items: [{ uid: "f", type: "local", name: "[Free] sample" }],
            };
          else if (
            ![
              "plugin:mihomo|get_version",
              "get_proxy_view",
              "plugin:mihomo|get_base_config",
            ].includes(op)
          )
            throw new Error(op);
          return { mode: "rule" };
        },
      },
    },
  };
  try {
    let state = await invoke("state", {}, {}, {});
    assert.equal(state.httpGuard, true);
    for (const on of [false, true]) {
      state = await invoke("httpGuard", { on }, state, {});
      assert.equal(state.httpGuard, on);
      assert.equal(state.active, "f");
    }
    assert.deepEqual(actions, [
      { silkite_http_guard: false },
      { silkite_http_guard: true },
    ]);
  } finally {
    delete globalThis.window;
  }
});

import { excludedNodes, rankProbes } from "../app/ui/free-probe.js";
test("manual HTTPS checks exclude only active blocks on the requested set", () => {
  const prefs = serviceSettings({ filters: [true, false, true] });
  for (const [scope, profile, name] of [
    ["banned0", "set", "A"],
    ["banned1", "set", "B"],
    ["banned2", "other", "C"],
    ["banned2", "set", "A"],
  ])
    setBlock(prefs, scope, JSON.stringify([profile, name]), 0);
  assert.deepEqual(excludedNodes(prefs, "set"), ["A"]);
});
test("only positive TLS 204 timings rank ahead of failures without changing the original node order", () => {
  const rows = [
    { name: "A", timeout: true },
    { name: "B", status: 204, ms: 8 },
    { name: "C", status: 204, ms: 2 },
    { name: "D", status: 302, ms: 1 },
    { name: "E", status: 204, ms: 0 },
  ];
  const sorted = rankProbes(rows);
  assert.deepEqual(
    sorted.passed.map((r) => r.name),
    ["C", "B"],
  );
  assert.deepEqual(
    sorted.failed.map((r) => r.name),
    ["A", "D", "E"],
  );
  assert.equal(sorted.byName.get("C").rank, 0);
  assert.equal(rows[0].name, "A");
});
