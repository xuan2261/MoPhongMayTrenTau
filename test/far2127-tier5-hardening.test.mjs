/**
 * FURUNO FAR-2127 — Tier-5 Adversarial White-Box Coverage Hardening Suite.
 *
 * Covers ALL 56 verified Tier-5 defects:
 *   Core (41): C1-H01..H05, C1-M01..M07, C1-L01..L04, C3-H01..H02, C3-M01..M04,
 *              C5-H01..H03, C5-M01..M04, C7-H01..H03, C7-M01..M04,
 *              R2-CANON-01..02, C9-H01..H02, C9-M01 + latent hazards A1..A9
 *   UI / Renderer / Bundler (15): BUG-UI-01..11, DEF-UI-01..04 (W3C CSS Syntax Level 3 tokenizer)
 * AND ALL 16 prioritized coverage gaps:
 *   Core Blind Spots #1..#6 + UI/Renderer/Bundler GAP-UI-01..10
 *
 * Zero third-party deps, unconditional execution of all tests, deterministic, fast (<10-15s),
 * single shared ephemeral HTTP server (PORT=0) + single Headless Chrome CDP
 * browser session with guaranteed temp-dir cleanup.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { stableSerialize } from "../src/core/protocol.mjs";
import {
  createSession,
  dispatch,
} from "../src/core/session.mjs";
import {
  createBridgeSession,
  dispatchBridgeInput,
  bridgeSessionHash,
  createBridgeReplay,
  replayBridgeSession,
} from "../src/core/device-runtime.mjs";
import {
  initialMaritimeWorldState,
  projectMaritimeSensorBus,
} from "../src/core/maritime-world.mjs";
import { FCV588_ADAPTER } from "../src/devices/fcv588/adapter.mjs";
import { MDC2060_ADAPTER } from "../src/devices/mdc2060/adapter.mjs";
import {
  FAR2127_ID,
  FAR2127_SCREEN_GEOMETRY,
  FAR2127_SCREEN_BOX_MAP,
  hitTestFar2127Screen,
} from "../src/devices/far2127/spec.mjs";
import {
  FAR2127_COASTAL_FAIRWAY_SCENARIO,
  FAR2127_CLUTTER_HARBOR_SCENARIO,
  FAR2127_OPEN_SEA_TRIAL_SCENARIO,
  FAR2127_SAR_SART_FAULTS_SCENARIO,
  FAR2127_BRIDGE_SYNC_SCENARIO,
  createCustomFar2127Scenario,
} from "../src/devices/far2127/scenarios.mjs";
import {
  evaluateFar2127PolarEchoGrid,
} from "../src/devices/far2127/radar-signal.mjs";
import {
  initialFar2127ArpaAisState,
  resolveEffectiveRadarGain,
  acquireFar2127ArpaTarget,
  cancelFar2127ArpaTarget,
  toggleFar2127RefTarget,
  stepFar2127ArpaAis,
  summarizeFar2127ArpaAisState,
  updateFar2127ZoneConfig,
  configureFar2127WatchAlarm,
  configureFar2127AnchorWatch,
  acknowledgeFar2127Alarm,
  setFar2127AisTargetState,
  setFar2127AisDisplayMode,
  setFar2127AisFilterRange,
  setFar2127FusionConfig,
  syncFar2127AisScaledOutlines,
  syncFar2127SpeedAndVectorState,
  reprojectFar2127PastPositions,
  selectFar2127TargetDataSlot,
  clearFar2127TargetDataSlot,
  clearFar2127RuntimeOnStandby,
  computeFar2127TrialManeuver,
  isFar2127BearingInSector,
  isPointInFar2127Sector,
  encodeFar2127Raosd,
  encodeFar2127Rattm,
  encodeFar2127Rattd,
  verifyFar2127NmeaSentence,
} from "../src/devices/far2127/arpa-ais.mjs";
import {
  FAR2127_SETTINGS_STORAGE_KEY,
  encodeFar2127Settings,
  decodeFar2127Settings,
  probeFar2127,
  buildFar2127RadarSignalState,
} from "../src/devices/far2127/model.mjs";
import { FAR2127_ADAPTER } from "../src/devices/far2127/adapter.mjs";
import { assessFar2127Lesson } from "../src/devices/far2127/lessons.mjs";
import {
  createFar2127PpiRenderer,
  rasterizeFar2127PolarToRgba,
  SXGA_WIDTH,
  SXGA_HEIGHT,
} from "../web/far2127/ppi-renderer.mjs";
import {
  bindHoldControl,
  createFcvHardwareBuzzer,
  mapFar2127AnalogValue,
  bindFar2127RotaryControl,
  bindFar2127RepeatPadControl,
  bindFar2127SxgaPointer,
  bindFar2127TrackballSurface,
  shouldRouteFar2127Shortcut,
  classifyFar2127HardwareSound,
  bindFar2127InstructorTabs,
} from "../web/far2127/input-controls.mjs";
import {
  buildStandaloneHtml,
  findModuleSpecifiers,
  tokenizeCss,
  tokenizeModule,
} from "../tools/build_far2127_standalone.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAX_SAFE_TMPDIR_LEN = 60;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/* ========================================================================== *
 * Shared Helpers (Bridge Boot, Box Click, Mock Canvas/DOM, CDP Session)
 * ========================================================================== */

function sendFar(bridge, input, scenario, adapters = [FAR2127_ADAPTER]) {
  return dispatchBridgeInput(bridge, adapters, FAR2127_ID, input, scenario);
}

function sendTick(bridge, steps, scenario, adapters = [FAR2127_ADAPTER]) {
  return dispatchBridgeInput(bridge, adapters, "bridge", { kind: "tick", steps }, scenario);
}

function devState(bridge) {
  return bridge.devices[FAR2127_ID].deviceState;
}

function bootBridgeToTx(scenario = FAR2127_COASTAL_FAIRWAY_SCENARIO, {
  restoreSettings = null,
  fixtures = {},
  adapters = [FAR2127_ADAPTER],
} = {}) {
  let b = createBridgeSession(adapters, scenario);
  if (restoreSettings) {
    b = sendFar(b, { kind: "restore-settings", settings: restoreSettings }, scenario, adapters);
  }
  b = sendFar(b, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, scenario, adapters);
  for (const [k, v] of Object.entries(fixtures)) {
    b = sendFar(b, { kind: "training-fixture", fixture: k, enabled: Boolean(v) }, scenario, adapters);
  }
  b = sendFar(b, { kind: "down", control: "power" }, scenario, adapters);
  b = sendFar(b, { kind: "up", control: "power", durationMs: 80 }, scenario, adapters);
  b = sendTick(b, 1, scenario, adapters);
  b = sendFar(b, { kind: "press", control: "stby_tx" }, scenario, adapters);
  b = sendTick(b, 1, scenario, adapters);
  return b;
}

function moveToBox(bridge, boxId, scenario, adapters = [FAR2127_ADAPTER]) {
  const box = FAR2127_SCREEN_BOX_MAP[boxId];
  assert.ok(box, `Unknown boxId: ${boxId}`);
  const x = Math.round(box.x + box.w * 0.5);
  const y = Math.round(box.y + box.h * 0.5);
  return sendFar(bridge, { kind: "touch", control: "trackball", x, y, phase: "move" }, scenario, adapters);
}

function placeAtNm(originLat, originLon, brgDeg, rangeNm) {
  const rad = (brgDeg * Math.PI) / 180;
  const dLat = (rangeNm * Math.cos(rad)) / 60;
  const lat = originLat + dLat;
  const meanCos = Math.max(0.1, Math.cos(((originLat + lat) * 0.5 * Math.PI) / 180));
  const dLon = (rangeNm * Math.sin(rad)) / (60 * meanCos);
  return { lat, lon: originLon + dLon };
}

function createFakeEventTarget(extra = {}) {
  const listeners = new Map();
  const classes = new Set();
  return {
    ...extra,
    classList: {
      add: c => classes.add(c),
      remove: c => classes.delete(c),
      contains: c => classes.has(c),
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
    emitEvent(type, ev = {}) {
      let prevented = false;
      let stopped = false;
      const event = {
        preventDefault() { prevented = true; },
        stopPropagation() { stopped = true; },
        ...ev,
      };
      for (const fn of [...(listeners.get(type) ?? [])]) {
        fn(event);
      }
      return { prevented, stopped, event };
    },
  };
}

function createRecordingCanvas(width = SXGA_WIDTH, height = SXGA_HEIGHT) {
  const calls = [];
  const texts = [];
  const nonFiniteCalls = [];
  let lastImageData = null;

  function checkNumericArgs(name, args) {
    for (let i = 0; i < args.length; i++) {
      if (typeof args[i] === "number" && !Number.isFinite(args[i])) {
        nonFiniteCalls.push({ name, args: args.slice() });
      }
    }
  }

  const ctx = {
    fillStyle: "#000",
    strokeStyle: "#000",
    lineWidth: 1,
    globalAlpha: 1,
    font: "12px monospace",
    textAlign: "left",
    textBaseline: "top",
    save() { calls.push(["save"]); },
    restore() { calls.push(["restore"]); },
    beginPath() { calls.push(["beginPath"]); },
    closePath() { calls.push(["closePath"]); },
    clip() { calls.push(["clip"]); },
    setLineDash(arr) { calls.push(["setLineDash", Array.isArray(arr) ? arr.slice() : []]); },
    fillRect(x, y, w, h) { checkNumericArgs("fillRect", [x, y, w, h]); calls.push(["fillRect", x, y, w, h]); },
    strokeRect(x, y, w, h) { checkNumericArgs("strokeRect", [x, y, w, h]); calls.push(["strokeRect", x, y, w, h]); },
    clearRect(x, y, w, h) { checkNumericArgs("clearRect", [x, y, w, h]); calls.push(["clearRect", x, y, w, h]); },
    moveTo(x, y) { checkNumericArgs("moveTo", [x, y]); calls.push(["moveTo", x, y]); },
    lineTo(x, y) { checkNumericArgs("lineTo", [x, y]); calls.push(["lineTo", x, y]); },
    arc(x, y, r, s, e) { checkNumericArgs("arc", [x, y, r, s, e]); calls.push(["arc", x, y, r, s, e]); },
    stroke() { calls.push(["stroke", ctx.strokeStyle, ctx.globalAlpha]); },
    fill() { calls.push(["fill", ctx.fillStyle, ctx.globalAlpha]); },
    fillText(txt, x, y) { checkNumericArgs("fillText", [x, y]); texts.push(String(txt)); calls.push(["fillText", String(txt), x, y]); },
    measureText(txt) { return { width: String(txt).length * 7 }; },
    translate(x, y) { checkNumericArgs("translate", [x, y]); },
    rotate(r) { checkNumericArgs("rotate", [r]); },
    scale(sx, sy) { checkNumericArgs("scale", [sx, sy]); },
    drawImage(img, x, y) { checkNumericArgs("drawImage", [x, y]); calls.push(["drawImage", img, x, y]); },
    createImageData(w, h) {
      return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
    },
    putImageData(imgData) {
      lastImageData = new Uint8ClampedArray(imgData.data);
    },
  };

  return {
    width,
    height,
    getContext: type => (type === "2d" ? ctx : null),
    getCalls: () => calls,
    getTexts: () => texts,
    getNonFiniteCalls: () => nonFiniteCalls,
    getLastImageData: () => lastImageData,
    clearLogs() {
      calls.length = 0;
      texts.length = 0;
      nonFiniteCalls.length = 0;
    },
  };
}

function diffByteCount(a, b) {
  assert.ok(a && b && a.length === b.length, "Expected equal-length RGBA buffers");
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) diff++;
  }
  return diff;
}

function freeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function sanitizeChromeEnv(baseEnv = process.env, platform = process.platform) {
  const env = { ...baseEnv };
  if (platform !== "win32") {
    const hasShortTmp = existsSync("/tmp");
    for (const key of ["TMPDIR", "TMP", "TEMP"]) {
      if (typeof env[key] === "string" && Buffer.byteLength(env[key], "utf8") > MAX_SAFE_TMPDIR_LEN) {
        if (hasShortTmp) env[key] = "/tmp";
        else delete env[key];
      }
    }
  }
  return env;
}

function resolveShortTempRoot() {
  return process.platform !== "win32" && existsSync("/tmp") ? "/tmp" : os.tmpdir();
}

function findChromiumBinary() {
  const envBin = process.env.CHROME_BIN;
  if (envBin && existsSync(envBin)) return envBin;
  const candidates = process.platform === "win32"
      ? [
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        ]
    : [
        "/usr/bin/google-chrome",
        "/usr/bin/google-chrome-stable",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
      ];
  return candidates.find(bin => existsSync(bin)) ?? null;
}

async function startLocalServer() {
  const port = await freeLoopbackPort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["tools/server.mjs"], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let exited = false;
  let stderr = "";
  child.once("exit", () => { exited = true; });
  child.stderr.on("data", b => { stderr += String(b); });

  let ready = false;
  for (let i = 0; i < 40; i++) {
    if (exited) throw new Error(`server exited early: ${stderr}`);
    try {
      const res = await fetch(`${origin}/far2127`);
      if (res.status === 200) { ready = true; break; }
    } catch {
      // retry
    }
    await sleep(50);
  }
  if (!ready) {
    if (!exited) {
      child.kill();
      await once(child, "exit").catch(() => {});
    }
    throw new Error(`local server did not become ready on ${origin}: ${stderr}`);
  }
  return {
    port,
    origin,
    async close() {
      if (!exited) {
        child.kill();
        await once(child, "exit").catch(() => {});
      }
    },
  };
}

async function openSharedCdpBrowser(origin) {
  const browserBin = findChromiumBinary();
  assert.ok(browserBin, "Expected local Headless Chrome/Chromium binary for Tier-5 CDP hardening");
  const userDataDir = await mkdtemp(path.join(resolveShortTempRoot(), "far2127-t5-cdp-"));
  const chrome = spawn(
    browserBin,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-extensions",
      "--disable-background-networking",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    {
      env: sanitizeChromeEnv(process.env),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );

  let ws = null;
  try {
    const wsBrowserUrl = await new Promise((resolve, reject) => {
      let stderr = "";
      const timer = setTimeout(() => {
        chrome.stderr.off("data", onData);
        reject(new Error(`Timed out waiting for Chrome DevTools:\n${stderr}`));
      }, 30000);
      const onData = chunk => {
        stderr += String(chunk);
        const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          chrome.stderr.off("data", onData);
          resolve(m[1]);
        }
      };
      chrome.stderr.on("data", onData);
      chrome.once("exit", code => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited early (${code}):\n${stderr}`));
      });
    });

    const debugPort = new URL(wsBrowserUrl).port;
    const targets = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then(r => r.json());
    const pageTarget = targets.find(t => t.type === "page");
    assert.ok(pageTarget?.webSocketDebuggerUrl, "Expected CDP page target");

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("CDP WebSocket open error")), { once: true });
    });

    let nextId = 1;
    const pending = new Map();
    const consoleErrors = [];
    const pageErrors = [];
    const externalNetworkRequests = [];
    const networkErrors = [];
    let onNextLoad = null;

    ws.onmessage = ev => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(JSON.stringify(msg.error)));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params?.exceptionDetails;
        pageErrors.push(d?.exception?.description || d?.text || JSON.stringify(d));
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        consoleErrors.push((msg.params.args ?? []).map(a => a.value ?? a.description ?? "").join(" "));
      } else if (msg.method === "Network.requestWillBeSent") {
        const u = String(msg.params?.request?.url ?? "");
        if (!u.startsWith(origin) && !u.startsWith("data:") && !u.startsWith("blob:") && !u.startsWith("about:")) {
          externalNetworkRequests.push(u);
        }
      } else if (msg.method === "Network.loadingFailed" && !msg.params?.canceled) {
        networkErrors.push(`${msg.params?.errorText ?? "loadingFailed"}`);
      } else if (msg.method === "Page.loadEventFired" && onNextLoad) {
        const cb = onNextLoad;
        onNextLoad = null;
        cb();
      }
    };

    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

    await send("Page.enable");
    await send("Runtime.enable");
    await send("Network.enable");

    const navigateAndWait = async url => {
      const loaded = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout loading ${url}`)), 15000);
        onNextLoad = () => { clearTimeout(timer); resolve(); };
      });
      await send("Page.navigate", { url });
      await loaded;
      // Wait for app.mjs async boot & canvas initialization
      for (let i = 0; i < 40; i++) {
        const ready = await evalJson(`Boolean(document.getElementById("lcd")?.dataset.powerState && document.getElementById("lesson-select")?.options.length === 8)`);
        if (ready) break;
        await sleep(50);
      }
    };

    const evalJson = async expr => {
      const res = await send("Runtime.evaluate", {
        expression: `(async () => { return (${expr}); })()`,
        awaitPromise: true,
        returnByValue: true,
      });
      if (res.exceptionDetails) {
        throw new Error(`Page eval threw: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
      }
      return res.result?.value;
    };

    return {
      send,
      navigateAndWait,
      evalJson,
      consoleErrors,
      pageErrors,
      externalNetworkRequests,
      networkErrors,
      async close() {
        try { ws?.close(); } catch {}
        try {
          if (chrome.exitCode === null) {
            chrome.kill();
            await once(chrome, "exit").catch(() => {});
          }
        } catch {}
        await rm(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      },
    };
  } catch (err) {
    try { ws?.close(); } catch {}
    try { chrome.kill(); } catch {}
    await rm(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    throw err;
  }
}

/* ========================================================================== *
 * PART 1: CORE WHITE-BOX REGRESSIONS (C1-H01..H05, C1-M01..M07, C1-L01..L04
 *         + Core Blind Spots #1..#6)
 * ========================================================================== */

test("T5-01 [C1-H01 / Core Gap #1]: Settings round-trip re-encodes valid non-tenth Guard 1 & Guard 2 pairs cleanly", () => {
  const pairs = [
    { guard1InnerNm: 1.07, guard1OuterNm: 1.12, guard2InnerNm: 2.06, guard2OuterNm: 2.13 },
    { guard1InnerNm: 0.15, guard1OuterNm: 0.21, guard2InnerNm: 47.95, guard2OuterNm: 48.0 },
    { guard1InnerNm: 1.005, guard1OuterNm: 1.055, guard2InnerNm: 3.141, guard2OuterNm: 3.192 },
  ];
  for (const cfg of pairs) {
    const encoded = encodeFar2127Settings(cfg);
    const decoded = decodeFar2127Settings(encoded);
    assert.ok(decoded, `Expected valid decode for ${JSON.stringify(cfg)}`);

    let sess = createSession(FAR2127_ADAPTER, FAR2127_COASTAL_FAIRWAY_SCENARIO);
    sess = dispatch(sess, FAR2127_ADAPTER, { kind: "restore-settings", settings: decoded }, FAR2127_COASTAL_FAIRWAY_SCENARIO);

    // Must NOT throw RangeError on re-encoding restored deviceState
    const reEncoded = encodeFar2127Settings(sess.deviceState);
    const reDecoded = decodeFar2127Settings(reEncoded);
    assert.ok(reDecoded, "Re-encoded restored settings must decode cleanly");
    assert.equal(reDecoded.guard1InnerNm, cfg.guard1InnerNm);
    assert.equal(reDecoded.guard1OuterNm, cfg.guard1OuterNm);
    assert.equal(reDecoded.guard2InnerNm, cfg.guard2InnerNm);
    assert.equal(reDecoded.guard2OuterNm, cfg.guard2OuterNm);
  }

  // C3-H01: Full-circle Guard 1 (0..360°) round-trips through settings export (0, 0) -> decode -> restore-settings
  // preserving fullCircle: true and detecting targets around the entire 360° circle!
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let bFull = bootBridgeToTx(scen, {
    restoreSettings: {
      rangeNm: 6,
      guard1Mode: "IN",
      guard1InnerNm: 0.5,
      guard1OuterNm: 6.0,
      guard1StartBrg: 0,
      guard1EndBrg: 0,
      guard1Level: "1",
    },
  });
  assert.equal(devState(bFull).arpaAis.guard1.fullCircle, true);
  assert.equal(devState(bFull).arpaAis.guard1.startBrgDeg, 0);
  assert.equal(devState(bFull).arpaAis.guard1.endBrgDeg, 360);
  const fullInsideCount = devState(bFull).arpaAis.guard1.insideIds.length;
  assert.ok(fullInsideCount >= 5, `Expected full-circle guard1 to detect >=5 contacts around 360°, got ${fullInsideCount}`);

  const fullExported = encodeFar2127Settings(devState(bFull));
  const fullDecoded = decodeFar2127Settings(fullExported);
  assert.equal(fullDecoded.guard1StartBrg, 0);
  assert.equal(fullDecoded.guard1EndBrg, 0);

  const bRestored = bootBridgeToTx(scen, { restoreSettings: fullDecoded });
  assert.equal(devState(bRestored).arpaAis.guard1.fullCircle, true, "C3-H01: restored full-circle guard1 must keep fullCircle=true");
  assert.equal(devState(bRestored).arpaAis.guard1.startBrgDeg, 0);
  assert.equal(devState(bRestored).arpaAis.guard1.endBrgDeg, 360);
  assert.equal(devState(bRestored).arpaAis.guard1.triggered, true);
  assert.equal(
    devState(bRestored).arpaAis.guard1.insideIds.length,
    fullInsideCount,
    "C3-H01: restored full-circle guard1 must detect all 360° targets, never collapse to 0° needle",
  );

  // Also ensure restoring a non-full sector whose endBrg === previous startBrg (315°) stays non-full!
  let sessSector = createSession(FAR2127_ADAPTER, scen);
  sessSector = dispatch(sessSector, FAR2127_ADAPTER, {
    kind: "restore-settings",
    settings: { guard1StartBrg: 10, guard1EndBrg: 315 },
  }, scen);
  assert.equal(sessSector.deviceState.arpaAis.guard1.fullCircle, false);
  assert.equal(sessSector.deviceState.arpaAis.guard1.startBrgDeg, 10);
  assert.equal(sessSector.deviceState.arpaAis.guard1.endBrgDeg, 315);
});

test("T5-02 [C1-H02 / Core Gap #3]: EBL Offset with EBL1/EBL2 in REL ('R') reference converts bearing cleanly without +ownHdg double rotation", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO; // ownship.hdgDeg = 90
  let b = bootBridgeToTx(scen, { restoreSettings: { presentationMode: "NU" } });
  // Toggle EBL1 ref to "R" via right-click on ebl1 box
  b = moveToBox(b, "ebl1", scen);
  b = sendFar(b, { kind: "press", control: "tb_right" }, scen);
  assert.equal(devState(b).ebl1.ref, "R");

  // Engage EBL Offset at PPI center (500, 512)
  b = sendFar(b, { kind: "touch", control: "trackball", x: 500, y: 512, phase: "move" }, scen);
  b = sendFar(b, { kind: "press", control: "ebl_offset" }, scen);

  // Move cursor due North (500, 300) -> True 000°, Relative 270° (since ownHdg = 90°)
  b = sendFar(b, { kind: "touch", control: "trackball", x: 500, y: 300, phase: "move" }, scen);
  let p = probeFar2127(devState(b));
  assert.equal(devState(b).eblOffset.measuredBearingDeg, 0);
  assert.equal(devState(b).ebl1.deg, 270);
  assert.equal(p.ebl1.trueBearingDeg, 0);
  assert.equal(p.ebl1.relBearingDeg, 270);

  // Move cursor due East (700, 512) -> True 090°, Relative 000°
  b = sendFar(b, { kind: "touch", control: "trackball", x: 700, y: 512, phase: "move" }, scen);
  p = probeFar2127(devState(b));
  assert.equal(devState(b).eblOffset.measuredBearingDeg, 90);
  assert.equal(devState(b).ebl1.deg, 0);
  assert.equal(p.ebl1.trueBearingDeg, 90);
  assert.equal(p.ebl1.relBearingDeg, 0);

  // Verify EBL2 slot with ref === "R" behaves identically
  b = sendFar(b, { kind: "press", control: "ebl_offset" }, scen); // turn off EBL1 offset
  b = sendFar(b, { kind: "push", control: "ebl" }, scen); // switch active slot to EBL2
  b = moveToBox(b, "ebl2", scen);
  b = sendFar(b, { kind: "press", control: "tb_right" }, scen); // EBL2 ref -> "R"
  assert.equal(devState(b).ebl2.ref, "R");
  b = sendFar(b, { kind: "touch", control: "trackball", x: 500, y: 512, phase: "move" }, scen);
  b = sendFar(b, { kind: "press", control: "ebl_offset" }, scen);
  b = sendFar(b, { kind: "touch", control: "trackball", x: 500, y: 300, phase: "move" }, scen);
  p = probeFar2127(devState(b));
  assert.equal(p.ebl2.trueBearingDeg, 0);
  assert.equal(p.ebl2.relBearingDeg, 270);
});

test("T5-03 [C1-H03 / Core Gap #5]: Guard Zones stay silent at GAIN=0 (black screen) & beyond radarRangeNm, while triggering on live echoes and direct unit fallback", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let b = bootBridgeToTx(scen, {
    restoreSettings: {
      rangeNm: 1.5,
      gain: 0,
      guard1Mode: "IN",
      guard1InnerNm: 0.5,
      guard1OuterNm: 6.0,
      guard1Level: "1",
    },
  });
  let st = devState(b);
  let p = probeFar2127(st);
  assert.equal(st.lastSignalSummary.stats.peakLevel, 0, "GAIN=0 must produce completely blank radar screen");
  assert.equal(st.arpaAis.guard1.triggered, false, "Guard 1 must NOT trigger on blank GAIN=0 screen");
  assert.deepEqual(st.arpaAis.guard1.insideIds, [], "No buoys or out-of-range vessels may intrude at GAIN=0");
  assert.equal(p.activeAlarmIds.includes("guard1In"), false);

  // Restore gain=55 at 1.5 NM, but place Guard 1 strictly beyond 1.5 NM range scale (2.0..6.0 NM)
  b = bootBridgeToTx(scen, {
    restoreSettings: {
      rangeNm: 1.5,
      gain: 55,
      guard1Mode: "IN",
      guard1InnerNm: 2.0,
      guard1OuterNm: 6.0,
      guard1Level: "1",
    },
  });
  st = devState(b);
  assert.equal(st.arpaAis.guard1.triggered, false, "Out-of-range vessels beyond 1.5 NM must NOT trigger Guard 1");
  assert.deepEqual(st.arpaAis.guard1.insideIds, []);

  // Expand range to 6 NM -> targets inside 2.0..6.0 NM now trigger Guard 1 normally
  b = sendFar(b, { kind: "press", control: "range_plus" }, scen); // 3 NM
  b = sendFar(b, { kind: "press", control: "range_plus" }, scen); // 6 NM
  b = sendTick(b, 1, scen);
  st = devState(b);
  assert.equal(st.arpaAis.guard1.triggered, true, "Live targets inside rangeNm & guard zone must trigger Guard 1");
  assert.ok(probeFar2127(st).activeAlarmIds.includes("guard1In"));

  // Direct stepFar2127ArpaAis unit-test fallback (no visibleContacts feed) still triggers via RCS
  const ws = initialMaritimeWorldState(scen);
  let aa = updateFar2127ZoneConfig(initialFar2127ArpaAisState(), "guard1", {
    mode: "IN", innerNm: 0.5, outerNm: 6.0, startBrgDeg: 0, endBrgDeg: 360, fullCircle: true, level: 1,
  });
  aa = stepFar2127ArpaAis(aa, { worldState: ws, scenario: scen, simTick: 1 });
  assert.equal(aa.guard1.triggered, true);

  // C3-M01: Occluded buoy behind Hòn Đá Bạc (SHADOW COASTER 07 position) is recorded in shadowedTargetIds
  // and MUST NOT trigger Guard 1/2 or get auto-acquired by AZ1/AZ2!
  const clutter = FAR2127_CLUTTER_HARBOR_SCENARIO;
  const shadowShip = clutter.traffic.find(t => t.mmsi === "574021001");
  assert.ok(shadowShip);
  const occludedBuoyScen = {
    ...clutter,
    buoys: [
      ...(clutter.buoys ?? []),
      { id: "buoy-behind-island", name: "HIDDEN BUOY", lat: shadowShip.lat, lon: shadowShip.lon, rcsSqm: 25 },
      { name: "UNNAMED HIDDEN BUOY", lat: shadowShip.lat, lon: shadowShip.lon, rcsSqm: 25 },
    ],
  };
  const unnamedIdx = (clutter.buoys ?? []).length + 1;
  const wsOcc = initialMaritimeWorldState(occludedBuoyScen);
  const sigOcc = evaluateFar2127PolarEchoGrid({
    worldState: wsOcc,
    scenario: occludedBuoyScen,
    radarState: { powerMode: "transmit", rangeNm: 6, gain: 65 },
    seed: clutter.seed,
    simTick: 1,
  });
  assert.equal(sigOcc.shadowedTargetIds.includes("buoy-behind-island"), true, "C3-M01: occluded named buoy must be in shadowedTargetIds");
  assert.equal(sigOcc.shadowedTargetIds.includes(`buoy-${unnamedIdx}`), true, "C3-M01: occluded unnamed buoy must use canonical buoy-<idx> ID");

  let aaOcc = initialFar2127ArpaAisState();
  aaOcc = updateFar2127ZoneConfig(aaOcc, "guard1", {
    mode: "IN", innerNm: 0.5, outerNm: 6.0, startBrgDeg: 0, endBrgDeg: 360, fullCircle: true, level: 1,
  });
  aaOcc = updateFar2127ZoneConfig(aaOcc, "az1", {
    enabled: true, innerNm: 0.5, outerNm: 6.0, startBrgDeg: 0, endBrgDeg: 360, fullCircle: true,
  });
  aaOcc = stepFar2127ArpaAis(aaOcc, {
    worldState: wsOcc,
    scenario: occludedBuoyScen,
    radarState: { powerMode: "transmit", rangeNm: 6, gain: 65 },
    visibleContacts: sigOcc.visibleContacts,
    shadowedTargetIds: sigOcc.shadowedTargetIds,
    signalPeakLevel: sigOcc.stats.peakLevel,
    simTick: 1,
  });
  assert.equal(aaOcc.guard1.insideIds.includes("buoy-behind-island"), false, "C3-M01: occluded buoy must NOT trigger Guard 1");
  assert.equal(aaOcc.guard1.insideIds.includes(`buoy-${unnamedIdx}`), false, "C3-M01: unnamed occluded buoy must NOT trigger Guard 1");
  assert.equal(
    aaOcc.arpaTargets.some(t => t.sourceId === "buoy-behind-island" || t.sourceId === `buoy-${unnamedIdx}`),
    false,
    "C3-M01: occluded buoys must NOT be auto-acquired by AZ1",
  );

  // C5-H01: AZ1/AZ2 auto-acquisition AND manual acq MUST obey radar video gating
  // (gain=0 blank screen, HARBOR+gain=4 effGain=0, rangeNm<AZ1, heavy clutter !visibleContacts)
  const bAzZeroGain = bootBridgeToTx(scen, {
    restoreSettings: { rangeNm: 6, gain: 0, az1Active: "ON" },
  });
  assert.equal(devState(bAzZeroGain).lastSignalSummary.stats.peakLevel, 0);
  assert.equal(devState(bAzZeroGain).lastSignalSummary.visibleContactCount, 0);
  assert.equal(devState(bAzZeroGain).arpaAis.arpaTargets.length, 0, "C5-H01: AZ1 must NOT auto-acquire on gain=0 blank screen");

  // Manual acq on gain=0 blank screen -> NO ECHO (both center-cursor and cursor-over-target)
  const bManZeroCenter = sendFar(bAzZeroGain, { kind: "press", control: "acq" }, scen);
  assert.equal(devState(bManZeroCenter).arpaAis.arpaTargets.length, 0, "C5-H01: manual acq at center must fail on gain=0");
  assert.equal(devState(bManZeroCenter).statusCue, "NO ECHO");

  // HARBOR preset (-8 gain bias) + gain=4 -> effGain=0 blank screen (peakLevel=0)
  const bAzHarborBlank = bootBridgeToTx(scen, {
    restoreSettings: { rangeNm: 6, picturePreset: "HARBOR", gain: 4, az1Active: "ON" },
  });
  assert.equal(devState(bAzHarborBlank).lastSignalSummary.stats.peakLevel, 0);
  assert.equal(devState(bAzHarborBlank).arpaAis.arpaTargets.length, 0, "C5-H01: AZ1 must NOT auto-acquire when HARBOR+gain=4 yields effGain=0");
  const bManHarborBlank = sendFar(bAzHarborBlank, { kind: "press", control: "acq" }, scen);
  assert.equal(devState(bManHarborBlank).arpaAis.arpaTargets.length, 0, "C5-H01: manual acq must fail when HARBOR+gain=4 yields peakLevel=0");
  assert.equal(devState(bManHarborBlank).statusCue, "NO ECHO");

  // AZ1 (default 2..5 NM) with rangeNm=1.5 NM -> all AZ1 targets lie beyond rangeNm -> 0 acquisitions
  let bAzOutRange = bootBridgeToTx(scen, {
    restoreSettings: { rangeNm: 1.5, gain: 55, az1Active: "ON" },
  });
  assert.equal(devState(bAzOutRange).lastSignalSummary.visibleContactCount, 0);
  assert.equal(devState(bAzOutRange).arpaAis.arpaTargets.length, 0, "C5-H01: AZ1 must NOT auto-acquire beyond active rangeNm=1.5");

  // Expand range to 6 NM -> AZ1 now auto-acquires live echoes cleanly
  bAzOutRange = sendFar(bAzOutRange, { kind: "press", control: "range_plus" }, scen); // 3 NM
  bAzOutRange = sendFar(bAzOutRange, { kind: "press", control: "range_plus" }, scen); // 6 NM
  bAzOutRange = sendTick(bAzOutRange, 1, scen);
  assert.ok(devState(bAzOutRange).arpaAis.arpaTargets.length > 0, "C5-H01: AZ1 must acquire normally once gain=55 and rangeNm=6");

  // Heavy sea/rain clutter in Clutter Harbor: vessels masked out of visibleContacts MUST NOT be auto-acquired by AZ1
  const wsClut = initialMaritimeWorldState(clutter);
  const sigClut = evaluateFar2127PolarEchoGrid({
    worldState: wsClut,
    scenario: clutter,
    radarState: {
      powerMode: "transmit",
      rangeNm: 6,
      gain: 30,
      acSea: 100,
      acRain: 100,
      acSeaAuto: false,
      acRainAuto: false,
      seaStateOverride: 6,
      rainRateOverride: 6,
    },
    seed: clutter.seed,
    simTick: 1,
  });
  const visibleIdsClut = new Set(sigClut.visibleContacts.map(c => c.id));
  const shadowIdsClut = new Set(sigClut.shadowedTargetIds);
  const invisibleNonShadowed = clutter.traffic
    .map(t => `tgt-${t.mmsi}`)
    .filter(id => !visibleIdsClut.has(id) && !shadowIdsClut.has(id));
  assert.ok(invisibleNonShadowed.length > 0, "Expected clutter-suppressed non-shadowed vessels for C5-H01 probe");
  let aaClut = updateFar2127ZoneConfig(initialFar2127ArpaAisState(), "az1", {
    enabled: true, innerNm: 0.5, outerNm: 6.0, startBrgDeg: 0, endBrgDeg: 360, fullCircle: true,
  });
  aaClut = stepFar2127ArpaAis(aaClut, {
    worldState: wsClut,
    scenario: clutter,
    radarState: { powerMode: "transmit", rangeNm: 6, gain: 30 },
    visibleContacts: sigClut.visibleContacts,
    shadowedTargetIds: sigClut.shadowedTargetIds,
    signalPeakLevel: sigClut.stats.peakLevel,
    simTick: 1,
  });
  const acquiredIdsClut = new Set(aaClut.arpaTargets.map(t => t.sourceId));
  for (const invId of invisibleNonShadowed) {
    assert.equal(acquiredIdsClut.has(invId), false, `C5-H01: clutter-masked invisible vessel ${invId} must NOT be auto-acquired by AZ1`);
  }
  assert.ok(
    aaClut.arpaTargets.some(t => visibleIdsClut.has(t.sourceId)),
    "C5-H01: visible contacts above clutter must still be auto-acquired by AZ1",
  );
});

test("T5-04 [C1-H04 & C1-M05]: REF target velocity emits in $RAOSD and clearing/cancelling last REF immediately invalidates ownSpeedValid, effectiveVectorMode & $RAOSD", () => {
  const scen = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  let b = bootBridgeToTx(scen, {
    restoreSettings: { rangeNm: 12, speedSource: "REF", vectorMode: "TRUE" },
    fixtures: { fastArpaAcq: true },
  });

  // Acquire moving PACIFIC TITAN (mmsi 574031001, 15 kn) via cursor or direct target acquire
  const titan = b.maritimeWorld.targets.find(t => t.mmsi === "574031001");
  assert.ok(titan);
  // Project PACIFIC TITAN onto PPI center coords (NU/HU: ownHdg=358 in HU, use NU for exact simple projection)
  b = bootBridgeToTx(scen, {
    restoreSettings: { rangeNm: 12, presentationMode: "NU", speedSource: "REF", vectorMode: "TRUE" },
    fixtures: { fastArpaAcq: true },
  });
  const own = b.maritimeWorld.ownship;
  const dyNm = (titan.lat - own.lat) * 60;
  const dxNm = (titan.lon - own.lon) * 60 * Math.cos(((own.lat + titan.lat) * 0.5 * Math.PI) / 180);
  const pxX = Math.round(FAR2127_SCREEN_GEOMETRY.ppiCenterX + (dxNm / 12) * FAR2127_SCREEN_GEOMETRY.ppiRadius);
  const pxY = Math.round(FAR2127_SCREEN_GEOMETRY.ppiCenterY - (dyNm / 12) * FAR2127_SCREEN_GEOMETRY.ppiRadius);
  b = sendFar(b, { kind: "touch", control: "trackball", x: pxX, y: pxY, phase: "move" }, scen);
  b = sendFar(b, { kind: "press", control: "acq" }, scen);
  b = sendTick(b, 3, scen); // stabilize T01
  assert.equal(devState(b).arpaAis.arpaTargets.length, 1);

  // Designate T01 as REF via tb_right on target_data_1 or cursor over T01
  b = sendFar(b, { kind: "press", control: "target_data" }, scen);
  b = moveToBox(b, "target_data_1", scen);
  b = sendFar(b, { kind: "press", control: "tb_wheel_push" }, scen);
  b = sendTick(b, 1, scen);

  const stWithRef = devState(b);
  assert.equal(stWithRef.arpaAis.refSolution.valid, true);
  assert.equal(stWithRef.arpaAis.ownSpeedValid, true);
  assert.equal(stWithRef.arpaAis.effectiveVectorMode, "TRUE");

  // C1-M05: $RAOSD MUST report REF-derived cogDeg/sogKn (NOT raw GPS 0.0 / 14.0)
  const osdWithRef = stWithRef.nmeaOut.find(s => s.startsWith("$RAOSD,"));
  assert.ok(osdWithRef && verifyFar2127NmeaSentence(osdWithRef), `Expected valid $RAOSD, got ${osdWithRef}`);
  const osdFields = osdWithRef.split("*")[0].split(",");
  assert.equal(osdFields[4], "R");
  assert.equal(osdFields[6], "R");
  const expectedRefCog = (Math.round(stWithRef.arpaAis.refSolution.cogDeg * 10) / 10 % 360).toFixed(1);
  const expectedRefSog = (Math.round(stWithRef.arpaAis.refSolution.sogKn * 10) / 10).toFixed(1);
  assert.equal(osdFields[3], expectedRefCog, `$RAOSD course must match REF solution (${expectedRefCog})`);
  assert.equal(osdFields[5], expectedRefSog, `$RAOSD speed must match REF solution (${expectedRefSog})`);
  assert.notEqual(osdFields[3], "0.0", "$RAOSD must NOT emit raw GPS 0.0° while moving target is locked as REF");

  // C1-H04 Path A: Untoggle REF via tb_wheel_push on target_data_1 (NO tick afterwards!)
  const bUntog = sendFar(b, { kind: "press", control: "tb_wheel_push" }, scen);
  const stUntog = devState(bUntog);
  assert.equal(probeFar2127(stUntog).refValid, false);
  assert.equal(stUntog.arpaAis.ownSpeedValid, false, "ownSpeedValid must drop immediately on REF removal");
  assert.equal(stUntog.arpaAis.effectiveVectorMode, "REL", "effectiveVectorMode must fall back to REL");
  const osdUntog = stUntog.nmeaOut.find(s => s.startsWith("$RAOSD,"));
  assert.ok(osdUntog && verifyFar2127NmeaSentence(osdUntog));
  const osdUntogFields = osdUntog.split("*")[0].split(",");
  assert.equal(osdUntogFields[3], "", "$RAOSD course must blank immediately when 0 REF targets remain");
  assert.equal(osdUntogFields[5], "", "$RAOSD speed must blank immediately when 0 REF targets remain");

  // C1-H04 Path B: Cancel ALL TT via target_cancel long press (NO tick afterwards!)
  let bCancel = sendFar(b, { kind: "down", control: "target_cancel" }, scen);
  bCancel = sendFar(bCancel, { kind: "up", control: "target_cancel", durationMs: 1500 }, scen);
  const stCancel = devState(bCancel);
  assert.equal(stCancel.arpaAis.arpaTargets.length, 0);
  assert.equal(stCancel.arpaAis.ownSpeedValid, false);
  assert.equal(stCancel.arpaAis.effectiveVectorMode, "REL");
  const osdCancel = stCancel.nmeaOut.find(s => s.startsWith("$RAOSD,"));
  const osdCancelFields = osdCancel.split("*")[0].split(",");
  assert.equal(osdCancelFields[3], "");
  assert.equal(osdCancelFields[5], "");

  // Direct arpa-ais.mjs API consistency for toggleFar2127RefTarget & cancelFar2127ArpaTarget
  const directUntog = toggleFar2127RefTarget(stWithRef.arpaAis, "T01");
  const sumDirect = summarizeFar2127ArpaAisState(directUntog.state);
  assert.equal(sumDirect.refValid, false);
  assert.equal(sumDirect.ownSpeedValid, false);
  assert.equal(sumDirect.effectiveVectorMode, "REL");
  const directCancelSingle = cancelFar2127ArpaTarget(stWithRef.arpaAis, "T01");
  assert.equal(directCancelSingle.state.ownSpeedValid, false);
  assert.equal(directCancelSingle.state.effectiveVectorMode, "REL");

  // Direct encodeFar2127Raosd accepts refSolution cleanly
  const osdDirect = encodeFar2127Raosd({
    ownship: own,
    radarState: { speedSource: "REF" },
    refSolution: { valid: true, cogDeg: 55.073, sogKn: 17.672 },
  });
  assert.ok(verifyFar2127NmeaSentence(osdDirect));
  assert.equal(osdDirect.split("*")[0].split(",")[3], "55.1");
  assert.equal(osdDirect.split("*")[0].split(",")[5], "17.7");

  // C3-H02: Two-target (T01 REF + T02 tracked) — untoggle REF & short-cancel T01 must immediately downgrade
  // remaining T02 courseRef/cogDeg/sogKn/vector AND $RATTM to "R" (0 extra ticks!), plus AIS target vectors!
  let b2 = bootBridgeToTx(scen, {
    restoreSettings: { rangeNm: 12, presentationMode: "NU", speedSource: "REF", vectorMode: "TRUE" },
    fixtures: { fastArpaAcq: true },
  });
  const own2 = b2.maritimeWorld.ownship;
  const projectNuPx = tgt => {
    const dy = (tgt.lat - own2.lat) * 60;
    const dx = (tgt.lon - own2.lon) * 60 * Math.cos(((own2.lat + tgt.lat) * 0.5 * Math.PI) / 180);
    return {
      x: Math.round(FAR2127_SCREEN_GEOMETRY.ppiCenterX + (dx / 12) * FAR2127_SCREEN_GEOMETRY.ppiRadius),
      y: Math.round(FAR2127_SCREEN_GEOMETRY.ppiCenterY - (dy / 12) * FAR2127_SCREEN_GEOMETRY.ppiRadius),
    };
  };
  const t1Src = b2.maritimeWorld.targets.find(t => t.mmsi === "574031001");
  const t2Src = b2.maritimeWorld.targets.find(t => t.mmsi === "574031002");
  assert.ok(t1Src && t2Src);
  const p1 = projectNuPx(t1Src);
  const p2 = projectNuPx(t2Src);
  b2 = sendFar(b2, { kind: "touch", control: "trackball", x: p1.x, y: p1.y, phase: "move" }, scen);
  b2 = sendFar(b2, { kind: "press", control: "acq" }, scen);
  b2 = sendFar(b2, { kind: "touch", control: "trackball", x: p2.x, y: p2.y, phase: "move" }, scen);
  b2 = sendFar(b2, { kind: "press", control: "acq" }, scen);
  b2 = sendTick(b2, 3, scen);
  assert.equal(devState(b2).arpaAis.arpaTargets.length, 2);

  // Put T01 in slot 1 and designate T01 as REF
  b2 = sendFar(b2, { kind: "touch", control: "trackball", x: p1.x, y: p1.y, phase: "move" }, scen);
  b2 = sendFar(b2, { kind: "press", control: "target_data" }, scen);
  b2 = moveToBox(b2, "target_data_1", scen);
  b2 = sendFar(b2, { kind: "press", control: "tb_wheel_push" }, scen);
  b2 = sendTick(b2, 1, scen);
  const t2Before = devState(b2).arpaAis.arpaTargets.find(t => t.targetId === "T02");
  assert.equal(t2Before.courseRef, "T");
  assert.equal(t2Before.vector.mode, "TRUE");
  const ttm2Before = devState(b2).nmeaOut.find(s => s.startsWith("$RATTM,02,"));
  assert.ok(ttm2Before && verifyFar2127NmeaSentence(ttm2Before));
  assert.equal(ttm2Before.split("*")[0].split(",")[7], "T");

  // Path 1: Untoggle T01 REF (ZERO extra ticks!)
  const b2Untog = sendFar(b2, { kind: "press", control: "tb_wheel_push" }, scen);
  const st2Untog = devState(b2Untog);
  const t2Untog = st2Untog.arpaAis.arpaTargets.find(t => t.targetId === "T02");
  assert.equal(st2Untog.arpaAis.ownSpeedValid, false);
  assert.equal(st2Untog.arpaAis.effectiveVectorMode, "REL");
  assert.equal(t2Untog.courseRef, "R", "C3-H02: remaining T02 courseRef must flip to R immediately on REF removal");
  assert.equal(t2Untog.cogDeg, null, "C3-H02: remaining T02 cogDeg must clear to null when ownSpeedValid=false");
  assert.equal(t2Untog.sogKn, null, "C3-H02: remaining T02 sogKn must clear to null when ownSpeedValid=false");
  assert.equal(t2Untog.vector.mode, "REL", "C3-H02: remaining T02 vector.mode must flip to REL immediately");
  assert.ok(st2Untog.arpaAis.ais.targets.every(a => a.vector.mode === "REL"), "C3-H02: all AIS vectors must flip to REL immediately");
  const ttm2Untog = st2Untog.nmeaOut.find(s => s.startsWith("$RATTM,02,"));
  assert.ok(ttm2Untog && verifyFar2127NmeaSentence(ttm2Untog));
  assert.equal(ttm2Untog.split("*")[0].split(",")[7], "R", "C3-H02: $RATTM for T02 must immediately emit R courseRef");

  // Path 2: Short-cancel T01 while T02 remains (ZERO extra ticks!)
  let b2Short = sendFar(b2, { kind: "down", control: "target_cancel" }, scen);
  b2Short = sendFar(b2Short, { kind: "up", control: "target_cancel", durationMs: 200 }, scen);
  const st2Short = devState(b2Short);
  assert.deepEqual(st2Short.arpaAis.arpaTargets.map(t => t.targetId), ["T02"]);
  assert.equal(st2Short.arpaAis.ownSpeedValid, false);
  assert.equal(st2Short.arpaAis.arpaTargets[0].courseRef, "R");
  assert.equal(st2Short.arpaAis.arpaTargets[0].cogDeg, null);
  assert.equal(st2Short.arpaAis.arpaTargets[0].sogKn, null);
  assert.equal(st2Short.arpaAis.arpaTargets[0].vector.mode, "REL");
  const ttm2Short = st2Short.nmeaOut.find(s => s.startsWith("$RATTM,02,"));
  assert.ok(ttm2Short && verifyFar2127NmeaSentence(ttm2Short));
  assert.equal(ttm2Short.split("*")[0].split(",")[7], "R", "C3-H02: $RATTM for T02 after short-cancelling REF T01 must emit R");

  // Path 3: Direct encodeFar2127Rattm with ownSpeedValid: false emits "R"
  const directRattmRel = encodeFar2127Rattm(t2Before, {
    radarState: { speedSource: "REF", ownSpeedValid: false },
    simTick: 10,
  });
  assert.ok(verifyFar2127NmeaSentence(directRattmRel));
  assert.equal(directRattmRel.split("*")[0].split(",")[7], "R", "C3-H02: direct encodeFar2127Rattm(ownSpeedValid=false) must emit R");

  // Path 4: Switching speedSource GPS -> REF via spd box immediately updates $RAOSD, $RATTM & TT vectors (0 ticks!)
  let bSpdBox = bootBridgeToTx(scen, {
    restoreSettings: { rangeNm: 12, presentationMode: "NU", speedSource: "GPS", vectorMode: "TRUE" },
    fixtures: { fastArpaAcq: true },
  });
  bSpdBox = sendFar(bSpdBox, { kind: "touch", control: "trackball", x: p1.x, y: p1.y, phase: "move" }, scen);
  bSpdBox = sendFar(bSpdBox, { kind: "press", control: "acq" }, scen);
  bSpdBox = sendTick(bSpdBox, 3, scen);
  const osdGps = devState(bSpdBox).nmeaOut.find(s => s.startsWith("$RAOSD,"));
  assert.equal(osdGps.split("*")[0].split(",")[4], "P");
  assert.equal(devState(bSpdBox).arpaAis.arpaTargets[0].courseRef, "T");
  // Click spd box once: GPS -> REF (0 REF targets, 0 ticks!)
  bSpdBox = moveToBox(bSpdBox, "spd", scen);
  bSpdBox = sendFar(bSpdBox, { kind: "press", control: "tb_left" }, scen);
  const stSpdRef = devState(bSpdBox);
  assert.equal(stSpdRef.speedSource, "REF");
  assert.equal(stSpdRef.arpaAis.ownSpeedValid, false);
  assert.equal(stSpdRef.arpaAis.arpaTargets[0].courseRef, "R");
  assert.equal(stSpdRef.arpaAis.arpaTargets[0].vector.mode, "REL");
  const osdRefNow = stSpdRef.nmeaOut.find(s => s.startsWith("$RAOSD,"));
  assert.ok(osdRefNow && verifyFar2127NmeaSentence(osdRefNow));
  assert.equal(osdRefNow.split("*")[0].split(",")[3], "", "C3-H02: $RAOSD course must immediately blank on GPS->REF with 0 REF targets");
  assert.equal(osdRefNow.split("*")[0].split(",")[4], "R");
  assert.equal(osdRefNow.split("*")[0].split(",")[5], "");
  const ttmRefNow = stSpdRef.nmeaOut.find(s => s.startsWith("$RATTM,01,"));
  assert.ok(ttmRefNow && verifyFar2127NmeaSentence(ttmRefNow));
  assert.equal(ttmRefNow.split("*")[0].split(",")[7], "R", "C3-H02: $RATTM must immediately emit R on GPS->REF with 0 REF targets");

  // Path 5: Switching REF -> MAN (valid speed) restores TRUE vector & T courseRef immediately, and vector_mode toggles TT vectors immediately (0 ticks!)
  // C5-H02: Also verify GPS -> REF (0 REF targets) IMMEDIATELY sets noCpaTcpaWarning, clears AIS CPA/danger & aisCpaDanger/$RAALR,
  // and REF -> MAN IMMEDIATELY clears noCpaTcpaWarning & restores AIS CPA/danger at 0 ticks!
  assert.equal(stSpdRef.arpaAis.ais.noCpaTcpaWarning, true, "C5-H02: GPS->REF with 0 REF targets must set noCpaTcpaWarning immediately");
  assert.equal(stSpdRef.arpaAis.ais.cpaAlarmCue, "NO CPA/TCPA FOR AIS");
  assert.ok(stSpdRef.arpaAis.ais.targets.every(a => a.cpaNm === null && a.tcpaMin === null && a.dangerous === false));
  assert.equal(probeFar2127(stSpdRef).activeAlarmIds.includes("aisCpaDanger"), false, "C5-H02: aisCpaDanger must clear immediately at 0 ticks");
  assert.equal(stSpdRef.nmeaOut.some(s => s.startsWith("$RAALR,") && s.includes("AIS CPA TCPA")), false, "C5-H02: $RAALR must drop AIS CPA alarm at 0 ticks");

  // Also verify untoggling last REF & cancelling last REF set noCpaTcpaWarning & clear aisCpaDanger at 0 ticks
  assert.equal(st2Untog.arpaAis.ais.noCpaTcpaWarning, true, "C5-H02: untoggling last REF must set noCpaTcpaWarning immediately");
  assert.equal(st2Untog.arpaAis.ais.cpaAlarmCue, "NO CPA/TCPA FOR AIS");
  assert.equal(probeFar2127(st2Untog).activeAlarmIds.includes("aisCpaDanger"), false);
  assert.equal(st2Short.arpaAis.ais.noCpaTcpaWarning, true, "C5-H02: short-cancelling last REF must set noCpaTcpaWarning immediately");
  assert.equal(probeFar2127(st2Short).activeAlarmIds.includes("aisCpaDanger"), false);

  let bSpdMan = sendFar(bSpdBox, { kind: "press", control: "tb_left" }, scen); // REF -> MAN (0 ticks!)
  assert.equal(devState(bSpdMan).speedSource, "MAN");
  assert.equal(devState(bSpdMan).arpaAis.ownSpeedValid, true);
  assert.equal(devState(bSpdMan).arpaAis.ais.noCpaTcpaWarning, false, "C5-H02: REF->MAN must immediately clear noCpaTcpaWarning at 0 ticks");
  assert.equal(devState(bSpdMan).arpaAis.ais.cpaAlarmCue, null);
  assert.ok(devState(bSpdMan).arpaAis.ais.targets.some(a => a.cpaNm !== null), "C5-H02: REF->MAN must immediately recompute AIS CPA at 0 ticks");
  assert.equal(devState(bSpdMan).arpaAis.arpaTargets[0].courseRef, "T");
  assert.equal(devState(bSpdMan).arpaAis.arpaTargets[0].vector.mode, "TRUE");

  // C5-H02: MAN -> LOG under speedSensorFault: true immediately invalidates AIS CPA & clears aisCpaDanger at 0 ticks
  let bSpdFault = bootBridgeToTx(scen, {
    restoreSettings: { rangeNm: 12, presentationMode: "NU", speedSource: "MAN", cpaLimitNm: 3.0, tcpaLimitMin: 30 },
    fixtures: { speedSensorFault: true },
  });
  assert.equal(devState(bSpdFault).arpaAis.ownSpeedValid, true);
  assert.equal(devState(bSpdFault).arpaAis.ais.noCpaTcpaWarning, false);
  assert.ok(probeFar2127(devState(bSpdFault)).activeAlarmIds.includes("aisCpaDanger"));
  bSpdFault = moveToBox(bSpdFault, "spd", scen);
  bSpdFault = sendFar(bSpdFault, { kind: "press", control: "tb_left" }, scen); // MAN -> LOG (0 ticks!)
  assert.equal(devState(bSpdFault).speedSource, "LOG");
  assert.equal(devState(bSpdFault).arpaAis.ownSpeedValid, false);
  assert.equal(devState(bSpdFault).arpaAis.ais.noCpaTcpaWarning, true, "C5-H02: MAN->LOG under speedSensorFault must set noCpaTcpaWarning immediately");
  assert.equal(devState(bSpdFault).arpaAis.ais.cpaAlarmCue, "NO CPA/TCPA FOR AIS");
  assert.equal(probeFar2127(devState(bSpdFault)).activeAlarmIds.includes("aisCpaDanger"), false);
  assert.ok(probeFar2127(devState(bSpdFault)).activeAlarmIds.includes("spdFault"));

  // C5-H02: Toggling cpaAlarmOn OFF and aisCpaAlarmOn OFF immediately clears cpaDanger/aisCpaDanger & sets noCpaTcpaWarning at 0 ticks
  let bCpa = bootBridgeToTx(scen, {
    restoreSettings: { rangeNm: 12, presentationMode: "NU", speedSource: "GPS", cpaLimitNm: 3.0, tcpaLimitMin: 30, aisDisplayMode: "ALL" },
    fixtures: { fastArpaAcq: true },
  });
  bCpa = sendFar(bCpa, { kind: "touch", control: "trackball", x: p1.x, y: p1.y, phase: "move" }, scen);
  bCpa = sendFar(bCpa, { kind: "press", control: "acq" }, scen);
  bCpa = sendTick(bCpa, 3, scen);
  assert.ok(probeFar2127(devState(bCpa)).activeAlarmIds.includes("cpaDanger"));
  assert.ok(probeFar2127(devState(bCpa)).activeAlarmIds.includes("aisCpaDanger"));
  // Click cpa_limit box -> cpaAlarmOn: ON -> OFF (0 ticks!)
  let bCpaOff = moveToBox(bCpa, "cpa_limit", scen);
  bCpaOff = sendFar(bCpaOff, { kind: "press", control: "tb_left" }, scen);
  assert.equal(devState(bCpaOff).arpaAis.cpaAlarmOn, false);
  assert.equal(devState(bCpaOff).arpaAis.arpaTargets[0].ttOrigDangerous, false, "C5-H02: cpaAlarmOn OFF must clear TT danger at 0 ticks");
  assert.equal(probeFar2127(devState(bCpaOff)).activeAlarmIds.includes("cpaDanger"), false);
  // Open Menu 4 -> Item 15 (aisCpaAlarmOn) -> OFF (0 ticks!)
  let bAisCpaOff = sendFar(bCpaOff, { kind: "press", control: "menu" }, scen);
  bAisCpaOff = sendFar(bAisCpaOff, { kind: "keypad", control: "keypad", key: "4" }, scen);
  for (let k = 0; k < 15; k++) bAisCpaOff = sendFar(bAisCpaOff, { kind: "pad", control: "cursor_pad", direction: "down" }, scen);
  bAisCpaOff = sendFar(bAisCpaOff, { kind: "press", control: "enter_mark" }, scen); // edit aisCpaAlarmOn (ON)
  bAisCpaOff = sendFar(bAisCpaOff, { kind: "pad", control: "cursor_pad", direction: "right" }, scen); // ON -> OFF
  bAisCpaOff = sendFar(bAisCpaOff, { kind: "press", control: "enter_mark" }, scen); // confirm (0 ticks!)
  assert.equal(devState(bAisCpaOff).arpaAis.ais.cpaAlarmOn, false);
  assert.equal(devState(bAisCpaOff).arpaAis.ais.noCpaTcpaWarning, true, "C5-H02: aisCpaAlarmOn OFF must set noCpaTcpaWarning immediately");
  assert.equal(devState(bAisCpaOff).arpaAis.ais.cpaAlarmCue, "NO CPA/TCPA FOR AIS");
  assert.ok(devState(bAisCpaOff).arpaAis.ais.targets.every(a => a.dangerous === false));
  assert.equal(probeFar2127(devState(bAisCpaOff)).activeAlarmIds.includes("aisCpaDanger"), false);
  assert.equal(devState(bAisCpaOff).nmeaOut.some(s => s.startsWith("$RAALR,") && s.includes("AIS CPA")), false);

  // C5-M02: manualSpeedKn wheel step, setDeg/driftKn Menu 6 edits & vector_time cycling (6->12->0/OFF) update immediately at 0 ticks!
  let bManSpd = bootBridgeToTx(scen, {
    restoreSettings: { rangeNm: 12, presentationMode: "NU", speedSource: "MAN", manualSpeedKn: 10, vectorMode: "TRUE", vectorTimeMin: 6 },
    fixtures: { fastArpaAcq: true },
  });
  bManSpd = sendFar(bManSpd, { kind: "touch", control: "trackball", x: p1.x, y: p1.y, phase: "move" }, scen);
  bManSpd = sendFar(bManSpd, { kind: "press", control: "acq" }, scen);
  bManSpd = sendTick(bManSpd, 3, scen);
  const ownVecBefore = devState(bManSpd).arpaAis.ownshipVector.endDyNm;
  const ttSogBefore = devState(bManSpd).arpaAis.arpaTargets[0].sogKn;
  // Step manualSpeedKn +10 wheel clicks (+5.0 kn -> 15.0 kn, 0 ticks!)
  bManSpd = moveToBox(bManSpd, "spd", scen);
  bManSpd = sendFar(bManSpd, { kind: "rotate", control: "tb_wheel", steps: 10 }, scen);
  const stMan15 = devState(bManSpd);
  assert.equal(stMan15.manualSpeedKn, 15);
  assert.notEqual(stMan15.arpaAis.ownshipVector.endDyNm, ownVecBefore, "C5-M02: manualSpeedKn must update ownshipVector immediately at 0 ticks");
  assert.notEqual(stMan15.arpaAis.arpaTargets[0].sogKn, ttSogBefore, "C5-M02: manualSpeedKn must update TT sogKn immediately at 0 ticks");
  const osdMan15 = stMan15.nmeaOut.find(s => s.startsWith("$RAOSD,"));
  assert.ok(osdMan15 && verifyFar2127NmeaSentence(osdMan15));
  assert.equal(osdMan15.split("*")[0].split(",")[5], "15.0", "C5-M02: $RAOSD speed must update to 15.0 immediately at 0 ticks");
  const ttmMan15 = stMan15.nmeaOut.find(s => s.startsWith("$RATTM,01,"));
  assert.ok(ttmMan15 && verifyFar2127NmeaSentence(ttmMan15));
  assert.equal(
    ttmMan15.split("*")[0].split(",")[5],
    stMan15.arpaAis.arpaTargets[0].sogKn.toFixed(1),
    "C5-M02: $RATTM speed must match updated TT sogKn immediately at 0 ticks",
  );

  // Edit setDeg (0 -> 9°) & driftKn (0 -> 3.0 kn) via Menu 6 (0 ticks!)
  let bDrift = sendFar(bManSpd, { kind: "press", control: "menu" }, scen);
  bDrift = sendFar(bDrift, { kind: "keypad", control: "keypad", key: "6" }, scen);
  for (let k = 0; k < 4; k++) bDrift = sendFar(bDrift, { kind: "pad", control: "cursor_pad", direction: "down" }, scen);
  bDrift = sendFar(bDrift, { kind: "press", control: "enter_mark" }, scen); // edit setDeg
  for (let k = 0; k < 9; k++) bDrift = sendFar(bDrift, { kind: "pad", control: "cursor_pad", direction: "right" }, scen); // 9 deg
  bDrift = sendFar(bDrift, { kind: "press", control: "enter_mark" }, scen); // confirm setDeg
  bDrift = sendFar(bDrift, { kind: "pad", control: "cursor_pad", direction: "down" }, scen); // driftKn
  bDrift = sendFar(bDrift, { kind: "press", control: "enter_mark" }, scen); // edit driftKn
  for (let k = 0; k < 30; k++) bDrift = sendFar(bDrift, { kind: "pad", control: "cursor_pad", direction: "right" }, scen); // +3.0 kn (step 0.1)
  bDrift = sendFar(bDrift, { kind: "press", control: "enter_mark" }, scen); // confirm driftKn (0 ticks!)
  const stDrift = devState(bDrift);
  assert.equal(stDrift.setDeg, 9);
  assert.equal(stDrift.driftKn, 3);
  assert.notEqual(stDrift.arpaAis.ownshipVector.endDxNm, stMan15.arpaAis.ownshipVector.endDxNm, "C5-M02: setDeg/driftKn must update ownshipVector immediately");
  const osdDrift = stDrift.nmeaOut.find(s => s.startsWith("$RAOSD,"));
  assert.ok(osdDrift && verifyFar2127NmeaSentence(osdDrift));
  assert.equal(osdDrift.split("*")[0].split(",")[7], "9.0", "C5-M02: $RAOSD set must update to 9.0 at 0 ticks");
  assert.equal(osdDrift.split("*")[0].split(",")[8], "3.0", "C5-M02: $RAOSD drift must update to 3.0 at 0 ticks");

  // Cycle vector_time (6 -> 12 -> 15 -> 0/OFF, 0 ticks!)
  let bVec = sendFar(bManSpd, { kind: "press", control: "vector_time" }, scen); // 6 -> 12
  assert.equal(devState(bVec).arpaAis.vectorTimeMin, 12);
  assert.equal(devState(bVec).arpaAis.ownshipVector.timeMin, 12, "C5-M02: ownshipVector.timeMin must update immediately at 0 ticks");
  assert.equal(devState(bVec).arpaAis.arpaTargets[0].vector.timeMin, 12, "C5-M02: TT vector.timeMin must update immediately at 0 ticks");
  bVec = sendFar(bVec, { kind: "press", control: "vector_time" }, scen); // 12 -> 15
  bVec = sendFar(bVec, { kind: "press", control: "vector_time" }, scen); // 15 -> 0 (OFF)
  assert.equal(devState(bVec).arpaAis.vectorTimeMin, 0);
  assert.equal(devState(bVec).arpaAis.ownshipVector.visible, false, "C5-M02: ownshipVector.visible must drop to false immediately on vectorTimeMin=0");
  assert.equal(devState(bVec).arpaAis.arpaTargets[0].vector.visible, false, "C5-M02: TT vector.visible must drop to false immediately on vectorTimeMin=0");
  assert.ok(devState(bVec).arpaAis.ais.targets.every(a => a.vector.visible === false));

  bSpdMan = sendFar(bSpdMan, { kind: "press", control: "vector_mode" }, scen); // TRUE -> REL (0 ticks!)
  assert.equal(devState(bSpdMan).arpaAis.arpaTargets[0].vector.mode, "REL");
  assert.ok(devState(bSpdMan).arpaAis.ais.targets.every(a => a.vector.mode === "REL"));

  // Canonical JSON check: zero -0 / NaN / Infinity / undefined / Map / Set / TypedArray across synced arpaAis state
  const checkCanonical = val => {
    if (typeof val === "number") {
      assert.equal(Number.isFinite(val), true);
      assert.equal(Object.is(val, -0), false);
    } else if (Array.isArray(val)) {
      for (const item of val) checkCanonical(item);
    } else if (val && typeof val === "object") {
      assert.equal(val instanceof Map || val instanceof Set || ArrayBuffer.isView(val), false);
      for (const v of Object.values(val)) {
        assert.notEqual(v, undefined);
        checkCanonical(v);
      }
    }
  };
  checkCanonical(st2Untog.arpaAis);
  checkCanonical(stSpdRef.arpaAis);
  checkCanonical(devState(bSpdMan).arpaAis);
  checkCanonical(devState(bAisCpaOff).arpaAis);
  checkCanonical(stDrift.arpaAis);
  checkCanonical(devState(bVec).arpaAis);
});

test("T5-05 [C1-H05, C1-L01 / Core Gap #4]: Factory Reset preserves active faults & NMEA output immediately, and {kind:'push', control:'tb_wheel'} works in lcd-test & confirm-factory-reset", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let b = bootBridgeToTx(scen, { fixtures: { headingSensorFault: true } });
  assert.ok(probeFar2127(devState(b)).activeAlarmIds.includes("hdgFault"));
  assert.ok(devState(b).nmeaOut.length >= 3);

  // Open Menu 9 -> Item 4 (LCD Test) and verify { kind: "push", control: "tb_wheel" } advances pattern!
  b = sendFar(b, { kind: "press", control: "menu" }, scen);
  b = sendFar(b, { kind: "keypad", control: "keypad", key: "9" }, scen);
  b = sendFar(b, { kind: "keypad", control: "keypad", key: "4" }, scen);
  assert.equal(devState(b).selfTest.mode, "lcd-test");
  assert.equal(devState(b).selfTest.lcdPatternIndex, 0);
  b = sendFar(b, { kind: "push", control: "tb_wheel" }, scen);
  assert.equal(devState(b).selfTest.lcdPatternIndex, 1, "C1-L01: push tb_wheel must advance lcd-test pattern");
  b = sendFar(b, { kind: "press", control: "tb_right" }, scen); // exit lcd-test

  // Open Menu 9 -> Item 7 (Factory Reset), toggle YES, confirm via { kind: "push", control: "tb_wheel" }
  b = sendFar(b, { kind: "press", control: "menu" }, scen);
  b = sendFar(b, { kind: "keypad", control: "keypad", key: "9" }, scen);
  b = sendFar(b, { kind: "keypad", control: "keypad", key: "7" }, scen);
  assert.equal(devState(b).selfTest.mode, "confirm-factory-reset");
  b = sendFar(b, { kind: "pad", control: "cursor_pad", direction: "right" }, scen);
  assert.equal(devState(b).selfTest.confirmReset, true);
  b = sendFar(b, { kind: "push", control: "tb_wheel" }, scen);

  // Immediately after reset (ZERO subsequent ticks!)
  const st = devState(b);
  const p = probeFar2127(st);
  assert.equal(st.selfTest.mode, "none", "C1-L01: push tb_wheel must confirm factory reset");
  assert.equal(st.powerState, "transmit");
  assert.equal(st.statusCue, "FACTORY RESET COMPLETE");
  assert.equal(p.effectivePresentationMode, "HU");
  assert.ok(p.activeAlarmIds.includes("hdgFault"), "C1-H05: active hdgFault alarm must survive Factory Reset immediately");
  assert.ok(st.nmeaOut.some(s => s.startsWith("$RAOSD,")), "C1-H05: $RAOSD must be emitted immediately after reset");
  assert.ok(st.nmeaOut.some(s => s.startsWith("$RARSD,")), "C1-H05: $RARSD must be emitted immediately after reset");
  assert.ok(st.nmeaOut.some(s => s.startsWith("$RAALR,")), "C1-H05: $RAALR must be emitted immediately after reset");

  // Also test Factory Reset while in standby with gpsSensorFault
  let bStby = bootBridgeToTx(scen, { fixtures: { gpsSensorFault: true } });
  bStby = sendFar(bStby, { kind: "press", control: "stby_tx" }, scen); // -> standby
  assert.equal(devState(bStby).powerState, "standby");
  bStby = sendFar(bStby, { kind: "press", control: "menu" }, scen);
  bStby = sendFar(bStby, { kind: "keypad", control: "keypad", key: "9" }, scen);
  bStby = sendFar(bStby, { kind: "keypad", control: "keypad", key: "7" }, scen);
  bStby = sendFar(bStby, { kind: "pad", control: "cursor_pad", direction: "right" }, scen);
  bStby = sendFar(bStby, { kind: "push", control: "tb_wheel" }, scen);
  assert.equal(devState(bStby).powerState, "standby");
  assert.ok(probeFar2127(devState(bStby)).activeAlarmIds.includes("gpsFault"));
  assert.ok(devState(bStby).nmeaOut.length >= 3);

  // C3-M03: Holding target_cancel (and hl_off) across Menu 9 -> Factory Reset latches *PendingRelease
  // so releasing the stale pre-reset hold key after acquiring a new target does NOT fire ALL TT CANCELLED!
  let bHoldReset = bootBridgeToTx(scen, { restoreSettings: { presentationMode: "NU" }, fixtures: { fastArpaAcq: true } });
  bHoldReset = sendFar(bHoldReset, { kind: "down", control: "target_cancel" }, scen);
  bHoldReset = sendFar(bHoldReset, { kind: "down", control: "hl_off" }, scen);
  bHoldReset = sendFar(bHoldReset, { kind: "press", control: "menu" }, scen);
  bHoldReset = sendFar(bHoldReset, { kind: "keypad", control: "keypad", key: "9" }, scen);
  bHoldReset = sendFar(bHoldReset, { kind: "keypad", control: "keypad", key: "7" }, scen);
  bHoldReset = sendFar(bHoldReset, { kind: "pad", control: "cursor_pad", direction: "right" }, scen);
  bHoldReset = sendFar(bHoldReset, { kind: "push", control: "tb_wheel" }, scen);
  assert.equal(devState(bHoldReset).statusCue, "FACTORY RESET COMPLETE");
  assert.equal(devState(bHoldReset).heldControls.target_cancel, false);
  assert.equal(devState(bHoldReset).heldControls.targetCancelPendingRelease, true, "C3-M03: targetCancelPendingRelease must latch on Factory Reset");
  assert.equal(devState(bHoldReset).heldControls.hlOffPendingRelease, true, "C3-M03: hlOffPendingRelease must latch on Factory Reset");
  // Acquire T01 and release stale pre-reset target_cancel -> MUST be suppressed!
  const t0 = bHoldReset.maritimeWorld.targets[0];
  const o0 = bHoldReset.maritimeWorld.ownship;
  const hRad0 = (o0.hdgDeg * Math.PI) / 180;
  const dLat0 = (t0.lat - o0.lat) * 60;
  const dLon0 = (t0.lon - o0.lon) * 60 * Math.cos(((o0.lat + t0.lat) * 0.5 * Math.PI) / 180);
  // Reset reverted presentationMode to HU -> project in HU frame
  const relE = dLon0 * Math.cos(hRad0) - dLat0 * Math.sin(hRad0);
  const relN = dLon0 * Math.sin(hRad0) + dLat0 * Math.cos(hRad0);
  const acqX = Math.round(500 + (relE / 6) * 430);
  const acqY = Math.round(512 - (relN / 6) * 430);
  bHoldReset = sendFar(bHoldReset, { kind: "touch", control: "trackball", x: acqX, y: acqY, phase: "move" }, scen);
  bHoldReset = sendFar(bHoldReset, { kind: "press", control: "acq" }, scen);
  assert.equal(devState(bHoldReset).arpaAis.arpaTargets.length, 1);
  bHoldReset = sendFar(bHoldReset, { kind: "up", control: "target_cancel", durationMs: 2500 }, scen);
  assert.equal(devState(bHoldReset).arpaAis.arpaTargets.length, 1, "C3-M03: stale pre-reset target_cancel release must NOT cancel TT");
  assert.notEqual(devState(bHoldReset).statusCue, "ALL TT CANCELLED");
  // Fresh down+up after pending release cleared works cleanly
  bHoldReset = sendFar(bHoldReset, { kind: "down", control: "target_cancel" }, scen);
  bHoldReset = sendFar(bHoldReset, { kind: "up", control: "target_cancel", durationMs: 1500 }, scen);
  assert.equal(devState(bHoldReset).arpaAis.arpaTargets.length, 0);
});

test("T5-06 [C1-M01 / Core Gap #2]: Zero 360° bearing wrap leaks across EBL, inst_helm, cursor, buildEblProbe & radar-signal visibleContacts", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let b = bootBridgeToTx(scen, { restoreSettings: { presentationMode: "NU" } });

  // 1) analog ebl 359.96 -> 0 (never 360)
  b = sendFar(b, { kind: "analog", control: "ebl", value: 359.96 }, scen);
  assert.equal(devState(b).ebl1.deg, 0);
  assert.equal(probeFar2127(devState(b)).ebl1.trueBearingDeg, 0);

  // 2) analog inst_helm 359.96 -> 0 (never 360)
  b = sendFar(b, { kind: "analog", control: "inst_helm", value: 359.96 }, scen);
  assert.equal(devState(b).instructorOverrides.helmDeg, 0);

  // 3) buildEblProbe with ownHdg = 0.04 & ebl1.deg = 0 -> relBearingDeg = 0 (never 360)
  b = sendFar(b, { kind: "analog", control: "inst_helm", value: 0.04 }, scen);
  b = sendFar(b, { kind: "analog", control: "ebl", value: 0 }, scen);
  const eblProbe = probeFar2127(devState(b)).ebl1;
  assert.ok(eblProbe.relBearingDeg >= 0 && eblProbe.relBearingDeg < 360, `Expected <360, got ${eblProbe.relBearingDeg}`);
  assert.equal(eblProbe.relBearingDeg, 0);

  // 4) cursor just west of due North -> bearingDeg wraps cleanly to 0 (never 360)
  b = sendFar(b, { kind: "touch", control: "trackball", x: 500, y: 200, phase: "move" }, scen);
  b = sendFar(b, { kind: "pointer", control: "trackball", dx: -0.01, dy: 0 }, scen);
  assert.ok(devState(b).cursor.bearingDeg >= 0 && devState(b).cursor.bearingDeg < 360, `cursor.bearingDeg=${devState(b).cursor.bearingDeg}`);

  // 5) radar-signal.mjs visibleContacts (primary & second-trace) just west of due North -> bearingDeg < 360
  const own = { lat: 10.0, lon: 106.0, hdgDeg: 0, cogDeg: 0, sogKn: 0 };
  const pPrimary = placeAtNm(10.0, 106.0, 359.9999, 2.0);
  const pSecond = placeAtNm(10.0, 106.0, 359.9999, 24.0); // > S2 unamb ~21.8 NM
  const sig = evaluateFar2127PolarEchoGrid({
    worldState: {
      simTick: 1,
      ownship: own,
      targets: [
        { mmsi: "574999001", name: "NORTH WRAP 1", lat: pPrimary.lat, lon: pPrimary.lon, sogKn: 0, cogDeg: 0, rcsSqm: 500 },
        { mmsi: "574999002", name: "NORTH WRAP 2ND", lat: pSecond.lat, lon: pSecond.lon, sogKn: 0, cogDeg: 0, rcsSqm: 20000 },
      ],
    },
    radarState: { powerMode: "transmit", rangeNm: 6, pulse: "S1", prfHz: 3800, gain: 65, secondEchoRej: false },
    seed: 2127,
    simTick: 1,
  });
  assert.ok(sig.visibleContacts.length >= 1);
  for (const c of sig.visibleContacts) {
    assert.ok(c.bearingDeg >= 0 && c.bearingDeg < 360, `visibleContact ${c.id} leaked bearingDeg=${c.bearingDeg}`);
  }
});

test("T5-07 [C1-M02, C1-M06 / Core Gap #6]: Pre-power-off held keys do NOT fire after reboot, and standby tick(5) === 5 x tick(1)", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let b = bootBridgeToTx(scen, { restoreSettings: { presentationMode: "NU" }, fixtures: { fastArpaAcq: true } });

  // Acquire T01 using exact NU projection
  const tgt = b.maritimeWorld.targets[0];
  const own = b.maritimeWorld.ownship;
  const dyNm = (tgt.lat - own.lat) * 60;
  const dxNm = (tgt.lon - own.lon) * 60 * Math.cos(((own.lat + tgt.lat) * 0.5 * Math.PI) / 180);
  const pxX = Math.round(500 + (dxNm / 6) * 430);
  const pxY = Math.round(512 - (dyNm / 6) * 430);
  b = sendFar(b, { kind: "touch", control: "trackball", x: pxX, y: pxY, phase: "move" }, scen);
  b = sendFar(b, { kind: "press", control: "acq" }, scen);
  b = sendTick(b, 3, scen);
  assert.equal(devState(b).arpaAis.arpaTargets.length, 1);

  // C1-M02: Hold target_cancel while powering OFF (>3000ms), reboot to TX, then release stale target_cancel
  let bPow = sendFar(b, { kind: "down", control: "target_cancel" }, scen);
  bPow = sendFar(bPow, { kind: "down", control: "power" }, scen);
  bPow = sendFar(bPow, { kind: "ui-tick", elapsedMs: 3100 }, scen);
  assert.equal(devState(bPow).powerState, "off");
  assert.equal(devState(bPow).heldControls.targetCancelPendingRelease, true);
  bPow = sendFar(bPow, { kind: "up", control: "power", durationMs: 3100 }, scen);
  // Reboot back to transmit
  bPow = sendFar(bPow, { kind: "down", control: "power" }, scen);
  bPow = sendFar(bPow, { kind: "up", control: "power", durationMs: 80 }, scen);
  bPow = sendTick(bPow, 1, scen);
  bPow = sendFar(bPow, { kind: "press", control: "stby_tx" }, scen);
  bPow = sendTick(bPow, 1, scen);
  // Acquire T01 again (standby/off cleared runtime tracks) so we verify stale release won't cancel it
  bPow = sendFar(bPow, { kind: "touch", control: "trackball", x: pxX, y: pxY, phase: "move" }, scen);
  bPow = sendFar(bPow, { kind: "press", control: "acq" }, scen);
  assert.equal(devState(bPow).arpaAis.arpaTargets.length, 1);
  // Release the stale pre-power-off target_cancel hold -> MUST be ignored!
  bPow = sendFar(bPow, { kind: "up", control: "target_cancel", durationMs: 5000 }, scen);
  assert.equal(devState(bPow).arpaAis.arpaTargets.length, 1, "C1-M02: stale pre-power-off target_cancel release must NOT cancel TT");
  assert.notEqual(devState(bPow).statusCue, "ALL TT CANCELLED");
  // Fresh down+up afterwards MUST work normally
  bPow = sendFar(bPow, { kind: "down", control: "target_cancel" }, scen);
  bPow = sendFar(bPow, { kind: "up", control: "target_cancel", durationMs: 1500 }, scen);
  assert.equal(devState(bPow).arpaAis.arpaTargets.length, 0);

  // C1-M06: Standby multi-step tick(steps: 5) vs 5 x tick(steps: 1) equivalence
  const bStbyBase = sendFar(b, { kind: "press", control: "stby_tx" }, scen);
  assert.equal(devState(bStbyBase).powerState, "standby");

  let bOneByOne = bStbyBase;
  for (let i = 0; i < 5; i++) {
    bOneByOne = sendTick(bOneByOne, 1, scen);
  }
  const bBatched = sendTick(bStbyBase, 5, scen);

  assert.equal(devState(bBatched).arpaAis.arpaTargets[0].status, "lost");
  assert.equal(devState(bBatched).arpaAis.arpaTargets[0].missTicks, devState(bOneByOne).arpaAis.arpaTargets[0].missTicks);
  assert.deepEqual(
    probeFar2127(devState(bBatched)).activeAlarmIds,
    probeFar2127(devState(bOneByOne)).activeAlarmIds,
    "C1-M06: standby tick(5) alarm queue must match 5 x tick(1)",
  );
  assert.ok(probeFar2127(devState(bBatched)).activeAlarmIds.includes("ttLost"));
});

test("T5-08 [C1-M03, C1-M04, C1-L03, C1-L04]: Anchor Watch radius edit preserves drag/acked, negative/unwrapped sector arcs classify accurately, AIS ACT_ONLY sleep prunes immediately, and $RATTD caps at 0xFF sentences", () => {
  // C1-M03: Anchor Watch radius edit while dragging preserves driftNm, dragging & acked
  let awSt = configureFar2127AnchorWatch(initialFar2127ArpaAisState(), {
    enabled: true,
    radiusNm: 0.05,
    dropLat: 10.0,
    dropLon: 106.0,
  });
  const driftedPos = placeAtNm(10.0, 106.0, 90, 0.165);
  awSt = stepFar2127ArpaAis(awSt, {
    worldState: { simTick: 10, ownship: { lat: driftedPos.lat, lon: driftedPos.lon, hdgDeg: 90, cogDeg: 90, sogKn: 1 }, targets: [] },
    simTick: 10,
  });
  assert.equal(awSt.anchorWatch.dragging, true);
  assert.ok(awSt.anchorWatch.driftNm > 0.15);
  assert.ok(awSt.alarms.queue.some(a => a.id === "anchorWatch" && !a.acked));

  // Ack then edit radius from 0.05 to 0.10 (still < 0.165 NM)
  awSt = acknowledgeFar2127Alarm(awSt, "anchorWatch").state;
  assert.equal(awSt.anchorWatch.acked, true);
  const editedDrag = configureFar2127AnchorWatch(awSt, { radiusNm: 0.10 });
  assert.ok(editedDrag.anchorWatch.driftNm > 0.15, "C1-M03: editing radiusNm must NOT zero driftNm");
  assert.equal(editedDrag.anchorWatch.dragging, true, "C1-M03: vessel must remain dragging when driftNm > new radiusNm");
  assert.equal(editedDrag.anchorWatch.acked, true, "C1-M03: acked flag must be preserved while still dragging");
  assert.ok(editedDrag.alarms.queue.some(a => a.id === "anchorWatch" && a.acked === true));

  // Widen radius to 0.25 (> 0.165 NM) -> clears dragging & alarm cleanly
  const widened = configureFar2127AnchorWatch(editedDrag, { radiusNm: 0.25 });
  assert.equal(widened.anchorWatch.dragging, false);
  assert.equal(widened.alarms.queue.some(a => a.id === "anchorWatch"), false);

  // C1-M04: Narrow negative/unwrapped sector arcs & isPointInFar2127Sector start===end parity
  assert.equal(isFar2127BearingInSector(90, -10, 355, false), false);
  assert.equal(isFar2127BearingInSector(352, -10, 355, false), true);
  assert.equal(isFar2127BearingInSector(180, 350, -350, false), false);
  assert.equal(isFar2127BearingInSector(0, 350, -350, false), true);
  const azNarrow = updateFar2127ZoneConfig(initialFar2127ArpaAisState(), "az1", { startBrgDeg: -10, endBrgDeg: 355 }).az1;
  assert.equal(azNarrow.fullCircle, false);
  assert.equal(azNarrow.startBrgDeg, 350);
  assert.equal(azNarrow.endBrgDeg, 355);
  assert.equal(
    isPointInFar2127Sector(3, 180, { innerNm: 1, outerNm: 5, startBrgDeg: 45, endBrgDeg: 45 }),
    isFar2127BearingInSector(180, 45, 45),
    "C1-M04: isPointInFar2127Sector must match isFar2127BearingInSector when fullCircle is omitted",
  );

  // C1-L03: setFar2127AisTargetState("sleep") in ACT_ONLY mode prunes immediately & syncs displayedCount
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  const ws = initialMaritimeWorldState(scen);
  const bus = projectMaritimeSensorBus(scen, ws);
  let aisSt = { ...initialFar2127ArpaAisState(), ais: { ...initialFar2127ArpaAisState().ais, displayMode: "ACT_ONLY" } };
  for (const cand of bus.aisTargets) {
    aisSt = setFar2127AisTargetState(aisSt, cand.mmsi, "activate");
  }
  aisSt = stepFar2127ArpaAis(aisSt, { worldState: ws, maritimeBus: bus, scenario: scen, simTick: 1 });
  const nonDangerAct = aisSt.ais.targets.find(t => !t.dangerous && t.activated);
  assert.ok(nonDangerAct, "Expected activated non-dangerous AIS target in ACT_ONLY mode");
  const prevDisplayed = aisSt.ais.displayedCount;
  const sleptSt = setFar2127AisTargetState(aisSt, nonDangerAct.mmsi, "sleep");
  assert.equal(sleptSt.ais.targets.some(t => t.mmsi === nonDangerAct.mmsi), false, "C1-L03: sleeping AIS target must be pruned in ACT_ONLY mode");
  assert.equal(sleptSt.ais.displayedCount, sleptSt.ais.targets.length);
  assert.equal(sleptSt.ais.displayedCount, prevDisplayed - 1);

  // C1-L04: encodeFar2127Rattd caps at 255 sentences (0xFF) so total-sentences field is strictly 2 hex digits
  const manyTargets = Array.from({ length: 800 }, (_, idx) => ({
    targetNumber: (idx % 100) + 1,
    bearingDeg: (idx * 7) % 360,
    cogDeg: 90,
    sogKn: 10,
    rangeNm: 3.5,
    cpaNm: 1.2,
    tcpaMin: 10,
  }));
  const ttdList = encodeFar2127Rattd(manyTargets, { simTick: 5 });
  assert.equal(ttdList.length, 255, "C1-L04: $RATTD must cap at 255 (0xFF) sentences");
  for (let i = 0; i < ttdList.length; i++) {
    assert.ok(verifyFar2127NmeaSentence(ttdList[i]), `Invalid $RATTD checksum at index ${i}`);
    assert.ok(ttdList[i].length <= 82);
    const fields = ttdList[i].split("*")[0].split(",");
    assert.equal(fields[1], "FF", "Total sentence count must be 2-hex-digit FF");
    assert.match(fields[2], /^[0-9A-F]{2}$/, "Sentence number must be strictly 2 hex digits");
  }

  // C3-H01: updateFar2127ZoneConfig(0, 0) / (90, 90) with omitted fullCircle => fullCircle: true,
  // while explicit fullCircle: false preserves 0°-wide sliver!
  const g1ZeroZero = updateFar2127ZoneConfig(initialFar2127ArpaAisState(), "guard1", { startBrgDeg: 0, endBrgDeg: 0 }).guard1;
  assert.equal(g1ZeroZero.fullCircle, true, "C3-H01: start===end with omitted fullCircle must resolve to fullCircle=true");
  assert.equal(g1ZeroZero.startBrgDeg, 0);
  assert.equal(g1ZeroZero.endBrgDeg, 360);
  assert.equal(isPointInFar2127Sector(2, 180, g1ZeroZero), true);
  const g1Ninety = updateFar2127ZoneConfig(initialFar2127ArpaAisState(), "guard1", { startBrgDeg: 90, endBrgDeg: 90 }).guard1;
  assert.equal(g1Ninety.fullCircle, true);
  const g1Sliver = updateFar2127ZoneConfig(initialFar2127ArpaAisState(), "guard1", { startBrgDeg: 0, endBrgDeg: 0, fullCircle: false }).guard1;
  assert.equal(g1Sliver.fullCircle, false, "Explicit fullCircle: false must preserve 0°-wide sliver");
  assert.equal(g1Sliver.startBrgDeg, 0);
  assert.equal(g1Sliver.endBrgDeg, 0);
  assert.equal(isPointInFar2127Sector(2, 180, g1Sliver), false);

  // C3-M02: Anchor Watch radius edit & enable under gpsSensorFault: true NEVER leaks faulted GPS or raises phantom anchorWatch alarm
  let bAw = bootBridgeToTx(scen, { restoreSettings: { anchorWatchMode: "ON", anchorWatchRadiusNm: 0.05 } });
  bAw = sendTick(bAw, 20, scen); // vessel drifts > 0.05 NM (protocol max 20 steps per tick)
  bAw = sendTick(bAw, 10, scen);
  assert.equal(devState(bAw).arpaAis.anchorWatch.dragging, true);
  assert.ok(probeFar2127(devState(bAw)).activeAlarmIds.includes("anchorWatch"));
  // Inject gpsSensorFault -> anchorWatch clears immediately
  bAw = sendFar(bAw, { kind: "training-fixture", fixture: "gpsSensorFault", enabled: true }, scen);
  assert.equal(devState(bAw).arpaAis.anchorWatch.dragging, false);
  assert.equal(probeFar2127(devState(bAw)).activeAlarmIds.includes("anchorWatch"), false);
  assert.ok(probeFar2127(devState(bAw)).activeAlarmIds.includes("gpsFault"));
  // Edit anchorWatchRadiusNm via Menu 3 -> Item 13 (0-based index 12, 0 ticks!) while gpsSensorFault is active
  bAw = sendFar(bAw, { kind: "press", control: "menu" }, scen);
  bAw = sendFar(bAw, { kind: "keypad", control: "keypad", key: "3" }, scen);
  for (let k = 0; k < 12; k++) bAw = sendFar(bAw, { kind: "pad", control: "cursor_pad", direction: "down" }, scen);
  bAw = sendFar(bAw, { kind: "press", control: "enter_mark" }, scen);
  bAw = sendFar(bAw, { kind: "pad", control: "cursor_pad", direction: "right" }, scen); // 0.05 -> 0.10
  bAw = sendFar(bAw, { kind: "press", control: "enter_mark" }, scen);
  assert.equal(devState(bAw).arpaAis.anchorWatch.radiusNm, 0.1);
  assert.equal(devState(bAw).arpaAis.anchorWatch.dragging, false, "C3-M02: radius edit under gpsSensorFault must NOT raise phantom dragging");
  assert.equal(devState(bAw).arpaAis.anchorWatch.driftNm, 0);
  assert.equal(devState(bAw).arpaAis.anchorWatch.driftM, 0);
  assert.equal(devState(bAw).arpaAis.anchorWatch.driftBearingDeg, null);
  assert.equal(probeFar2127(devState(bAw)).activeAlarmIds.includes("anchorWatch"), false, "C3-M02: must NOT raise phantom anchorWatch alarm under GPS fault");

  // Enabling anchorWatchMode: ON while gpsSensorFault is active must NOT latch faulted GPS coordinates (even across ticks!)
  let bAwFault = bootBridgeToTx(scen, { fixtures: { gpsSensorFault: true } });
  bAwFault = sendFar(bAwFault, { kind: "press", control: "menu" }, scen);
  bAwFault = sendFar(bAwFault, { kind: "keypad", control: "keypad", key: "3" }, scen);
  for (let k = 0; k < 11; k++) bAwFault = sendFar(bAwFault, { kind: "pad", control: "cursor_pad", direction: "down" }, scen);
  bAwFault = sendFar(bAwFault, { kind: "press", control: "enter_mark" }, scen);
  bAwFault = sendFar(bAwFault, { kind: "pad", control: "cursor_pad", direction: "right" }, scen); // OFF -> ON
  bAwFault = sendFar(bAwFault, { kind: "press", control: "enter_mark" }, scen);
  assert.equal(devState(bAwFault).arpaAis.anchorWatch.enabled, true);
  assert.equal(devState(bAwFault).arpaAis.anchorWatch.dropLat, null, "C3-M02: must NOT latch faulted GPS dropLat");
  assert.equal(devState(bAwFault).arpaAis.anchorWatch.dropLon, null, "C3-M02: must NOT latch faulted GPS dropLon");
  assert.equal(devState(bAwFault).arpaAis.anchorWatch.driftBearingDeg, null);
  bAwFault = sendTick(bAwFault, 2, scen);
  assert.equal(devState(bAwFault).arpaAis.anchorWatch.dropLat, null, "C3-M02: subsequent ticks under GPS fault must NOT latch faulted GPS");
  assert.equal(devState(bAwFault).arpaAis.anchorWatch.dragging, false);
  assert.equal(probeFar2127(devState(bAwFault)).activeAlarmIds.includes("anchorWatch"), false);

  // C3-M04 Part A: Clicking ais box ALL -> OFF immediately prunes ais.targets, clears displayedCount & aisCpaDanger (0 ticks!)
  let bAis = bootBridgeToTx(scen, { restoreSettings: { aisDisplayMode: "ALL", cpaLimitNm: 3.0, tcpaLimitMin: 30 } });
  assert.ok(devState(bAis).arpaAis.ais.targets.length > 0);
  assert.ok(probeFar2127(devState(bAis)).activeAlarmIds.includes("aisCpaDanger"), "Expected active aisCpaDanger before switching AIS OFF");
  bAis = moveToBox(bAis, "ais", scen);
  bAis = sendFar(bAis, { kind: "press", control: "tb_left" }, scen); // ALL -> OFF (0 ticks!)
  const stAisOff = devState(bAis);
  const pAisOff = probeFar2127(stAisOff);
  assert.equal(pAisOff.aisDisplayMode, "OFF");
  assert.equal(pAisOff.aisEnabled, false);
  assert.equal(stAisOff.arpaAis.ais.targets.length, 0, "C3-M04: switching AIS to OFF must immediately clear ais.targets");
  assert.equal(pAisOff.aisDisplayedCount, 0, "C3-M04: switching AIS to OFF must immediately zero displayedCount");
  assert.equal(pAisOff.activeAlarmIds.includes("aisCpaDanger"), false, "C3-M04: switching AIS to OFF must immediately clear aisCpaDanger");

  // C3-M04 Part B: Switching AIS ALL -> ACT_ONLY via Menu 4 immediately prunes sleeping AIS targets (0 ticks!)
  let bActOnly = bootBridgeToTx(scen, { restoreSettings: { aisDisplayMode: "ALL", cpaLimitNm: 0.1, tcpaLimitMin: 1 } });
  const totalAll = devState(bActOnly).arpaAis.ais.targets.length;
  assert.ok(totalAll >= 3);
  assert.ok(devState(bActOnly).arpaAis.ais.targets.some(t => !t.activated && !t.selected && !t.dangerous), "Expected sleeping AIS targets in ALL mode");
  bActOnly = sendFar(bActOnly, { kind: "press", control: "menu" }, scen);
  bActOnly = sendFar(bActOnly, { kind: "keypad", control: "keypad", key: "4" }, scen);
  for (let k = 0; k < 13; k++) bActOnly = sendFar(bActOnly, { kind: "pad", control: "cursor_pad", direction: "down" }, scen);
  bActOnly = sendFar(bActOnly, { kind: "press", control: "enter_mark" }, scen); // edit aisDisplayMode (currently ALL)
  bActOnly = sendFar(bActOnly, { kind: "pad", control: "cursor_pad", direction: "right" }, scen); // ALL -> FILT
  bActOnly = sendFar(bActOnly, { kind: "pad", control: "cursor_pad", direction: "right" }, scen); // FILT -> ACT_ONLY
  bActOnly = sendFar(bActOnly, { kind: "press", control: "enter_mark" }, scen); // confirm ACT_ONLY (0 ticks!)
  assert.equal(devState(bActOnly).arpaAis.ais.displayMode, "ACT_ONLY");
  assert.ok(
    devState(bActOnly).arpaAis.ais.targets.every(t => t.activated || t.selected || t.dangerous),
    "C3-M04: switching to ACT_ONLY must immediately prune sleeping non-dangerous AIS targets",
  );
  assert.equal(devState(bActOnly).arpaAis.ais.displayedCount, devState(bActOnly).arpaAis.ais.targets.length);
  assert.ok(devState(bActOnly).arpaAis.ais.targets.length < totalAll);

  // C3-M04 Part C: Sleeping a FUSED non-dangerous AIS target in ACT_ONLY mode clears dangling fusion.pairs & tt.fused!
  const openScen = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  const wsOpen = initialMaritimeWorldState(openScen);
  const busOpen = projectMaritimeSensorBus(openScen, wsOpen);
  const nonDangerCand = busOpen.aisTargets.find(a => a.mmsi === "574031001");
  assert.ok(nonDangerCand);
  let fusedActSt = initialFar2127ArpaAisState();
  fusedActSt = {
    ...fusedActSt,
    ais: { ...fusedActSt.ais, displayMode: "ACT_ONLY" },
    fusion: { ...fusedActSt.fusion, enabled: true },
    cpaLimitNm: 0.1,
    tcpaLimitMin: 1,
  };
  fusedActSt = setFar2127AisTargetState(fusedActSt, nonDangerCand.mmsi, "activate");
  const acqRes = acquireFar2127ArpaTarget(fusedActSt, wsOpen, { mmsi: nonDangerCand.mmsi, simTick: 1 });
  assert.equal(acqRes.ok, true);
  fusedActSt = acqRes.state;
  for (let tk = 1; tk <= 3; tk++) {
    fusedActSt = stepFar2127ArpaAis(fusedActSt, {
      worldState: wsOpen,
      maritimeBus: busOpen,
      scenario: openScen,
      fixtures: { fastArpaAcq: true },
      simTick: tk,
    });
  }
  assert.equal(fusedActSt.fusion.pairs.length, 1, "Expected fused TT+AIS pair in ACT_ONLY mode");
  assert.equal(fusedActSt.arpaTargets[0].fused, true);
  assert.equal(fusedActSt.arpaTargets[0].fusedWithMmsi, nonDangerCand.mmsi);
  const sleptFused = setFar2127AisTargetState(fusedActSt, nonDangerCand.mmsi, "sleep");
  assert.equal(sleptFused.ais.targets.some(a => a.mmsi === nonDangerCand.mmsi), false);
  assert.equal(sleptFused.ais.displayedCount, 0);
  assert.equal(sleptFused.fusion.pairs.length, 0, "C3-M04: sleeping fused AIS in ACT_ONLY must remove dangling fusion.pairs");
  assert.equal(sleptFused.arpaTargets[0].fused, false, "C3-M04: sleeping fused AIS in ACT_ONLY must clear tt.fused");
  assert.equal(sleptFused.arpaTargets[0].fusedWithMmsi, null, "C3-M04: sleeping fused AIS in ACT_ONLY must clear tt.fusedWithMmsi");
  assert.equal(sleptFused.arpaTargets[0].fusionBadge, null, "C3-M04: sleeping fused AIS in ACT_ONLY must clear tt.fusionBadge");
});

test("T5-09 [C1-L02 / Core Gap #5]: SART telemetry reports inactive/0 dots on zero-gain blank grid and respects terrain LOS occlusion while open-water SAR renders all 12 dots", () => {
  // 1) gain=0, sart=false -> zero grid, sartActive=false, sartDotsRendered=0
  const sar = FAR2127_SAR_SART_FAULTS_SCENARIO;
  const wsSar = initialMaritimeWorldState(sar);
  const zeroGain = evaluateFar2127PolarEchoGrid({
    worldState: wsSar,
    scenario: sar,
    radarState: { powerMode: "transmit", rangeNm: 12, gain: 0, sart: false },
    seed: sar.seed,
    simTick: 1,
  });
  assert.equal(zeroGain.stats.peakLevel, 0);
  assert.equal(zeroGain.sartActive, false, "C1-L02: sartActive must be false on blank gain=0 grid");
  assert.equal(zeroGain.stats.sartDotsRendered, 0, "C1-L02: sartDotsRendered must be 0 on blank gain=0 grid");
  assert.equal(zeroGain.stats.sartPeakLevel, 0);
  assert.equal(zeroGain.stats.sartEnergy, 0);

  // 2) Open-water SAR with sart=true -> all 12 dots still render cleanly
  const openSar = evaluateFar2127PolarEchoGrid({
    worldState: wsSar,
    scenario: sar,
    radarState: { powerMode: "transmit", rangeNm: 12, gain: 55, sart: true },
    seed: sar.seed,
    simTick: 1,
  });
  assert.equal(openSar.sartActive, true);
  assert.equal(openSar.stats.sartDotsRendered, 12);
  assert.ok(openSar.stats.sartPeakLevel >= 215);

  // 3) SART beacon placed directly behind Hòn Đá Bạc (SHADOW COASTER 07 position) is occluded!
  const clutter = FAR2127_CLUTTER_HARBOR_SCENARIO;
  const shadowShip = clutter.traffic.find(t => t.mmsi === "574021001");
  assert.ok(shadowShip);
  const occludedSartScenario = createCustomFar2127Scenario(clutter, {
    sartBeacon: { active: true, lat: shadowShip.lat, lon: shadowShip.lon, dotCount: 12, dotSpacingNm: 0.64 },
  });
  const wsClutter = initialMaritimeWorldState(occludedSartScenario);
  for (const sartFlag of [false, true]) {
    const occRes = evaluateFar2127PolarEchoGrid({
      worldState: wsClutter,
      scenario: occludedSartScenario,
      radarState: { powerMode: "transmit", rangeNm: 12, gain: 65, sart: sartFlag },
      seed: clutter.seed,
      simTick: 1,
    });
    assert.equal(occRes.stats.sartDotsRendered, 0, `C1-L02: occluded SART (sart=${sartFlag}) must render 0 dots`);
    assert.equal(occRes.stats.sartPeakLevel, 0);
    assert.equal(occRes.stats.sartEnergy, 0);
  }
});

test("T5-10 [C1-M07]: lessons.mjs L05 rejects inst_helm/inst_speed ownship overrides, and probe mode validates options.startSeq", () => {
  // Part A: Bridge & standalone L05 with analog inst_helm=180 cheat MUST FAIL with OWNSHIP_MUTATED_DURING_TRIAL
  const openSea = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  let b = bootBridgeToTx(openSea, { fixtures: { fastArpaAcq: true } });
  b = sendFar(b, { kind: "press", control: "range_plus" }, openSea); // 12 NM
  b = sendFar(b, { kind: "press", control: "acq" }, openSea);
  b = sendTick(b, 3, openSea);
  // Attempt to steer ownship away using instructor helm override
  b = sendFar(b, { kind: "analog", control: "inst_helm", value: 180 }, openSea);
  b = sendFar(b, { kind: "press", control: "f4" }, openSea); // STATIC
  b = sendFar(b, { kind: "press", control: "f4" }, openSea); // DYNAMIC
  b = moveToBox(b, "trial", openSea);
  b = sendFar(b, { kind: "rotate", control: "tb_wheel", steps: 1 }, openSea); // +5 deg
  const cheatRes = assessFar2127Lesson("FAR2127-LEARN-05", b, { scenario: openSea });
  assert.equal(cheatRes.passed, false, "C1-M07: L05 with inst_helm override must fail");
  assert.ok(cheatRes.reasons.includes("OWNSHIP_MUTATED_DURING_TRIAL"), `Expected OWNSHIP_MUTATED_DURING_TRIAL, got ${cheatRes.reasons}`);

  // Also verify analog inst_speed=0 override fails closed with OWNSHIP_MUTATED_DURING_TRIAL (even if reset to -1 afterwards!)
  let bSpd = bootBridgeToTx(openSea, { fixtures: { fastArpaAcq: true } });
  bSpd = sendFar(bSpd, { kind: "press", control: "range_plus" }, openSea);
  bSpd = sendFar(bSpd, { kind: "press", control: "acq" }, openSea);
  bSpd = sendTick(bSpd, 3, openSea);
  bSpd = sendFar(bSpd, { kind: "analog", control: "inst_speed", value: 0 }, openSea);
  bSpd = sendFar(bSpd, { kind: "press", control: "f4" }, openSea); // STATIC
  bSpd = sendFar(bSpd, { kind: "press", control: "f4" }, openSea); // DYNAMIC
  bSpd = sendFar(bSpd, { kind: "analog", control: "inst_speed", value: -1 }, openSea); // attempt to cover tracks
  const speedCheatRes = assessFar2127Lesson("FAR2127-LEARN-05", bSpd, { scenario: openSea });
  assert.equal(speedCheatRes.passed, false);
  assert.ok(speedCheatRes.reasons.includes("OWNSHIP_MUTATED_DURING_TRIAL"));

  // Part B: Probe-mode startSeq validation rejects negative, NaN, float, and >0 values fail-closed
  const validL1Probe = {
    powerState: "transmit",
    rangeNm: 3,
    pulseLength: "S2",
    effectivePresentationMode: "NU",
    menuOpen: false,
    simTick: 2,
  };
  assert.equal(assessFar2127Lesson("FAR2127-LEARN-01", validL1Probe).passed, true);
  assert.equal(assessFar2127Lesson("FAR2127-LEARN-01", validL1Probe, { startSeq: 0 }).passed, true);
  for (const badSeq of [-5, NaN, 1.5, Infinity, 1, "0"]) {
    const res = assessFar2127Lesson("FAR2127-LEARN-01", validL1Probe, { startSeq: badSeq });
    assert.equal(res.passed, false, `C1-M07: probe-mode startSeq=${String(badSeq)} must fail`);
    assert.ok(res.reasons.includes("INVALID_LESSON_BOUNDARY"), `Expected INVALID_LESSON_BOUNDARY for startSeq=${String(badSeq)}`);
  }
});

/* ========================================================================== *
 * PART 2: DIRECT UNIT TESTS FOR input-controls.mjs, ppi-renderer.mjs &
 *         build_far2127_standalone.mjs (BUG-UI-01, 02, 05, 06, 08, 09
 *         + GAP-UI-01, 02, 06)
 * ========================================================================== */

test("T5-11 [BUG-UI-05, BUG-UI-06 / GAP-UI-01]: Comprehensive direct unit tests for ALL 9 exports of web/far2127/input-controls.mjs", () => {
  // 0) Re-exports present
  assert.equal(typeof bindHoldControl, "function");
  assert.equal(typeof createFcvHardwareBuzzer, "function");

  // (a) mapFar2127AnalogValue: bounds, blank strings, booleans, canonical +0, VRM scaling
  assert.equal(mapFar2127AnalogValue("gain", ""), null, "Blank string must return null");
  assert.equal(mapFar2127AnalogValue("brill", "   "), null, "Whitespace string must return null");
  assert.equal(mapFar2127AnalogValue("gain", null), null);
  assert.equal(mapFar2127AnalogValue("gain", undefined), null);
  assert.equal(mapFar2127AnalogValue("gain", false), null);
  assert.equal(mapFar2127AnalogValue("gain", NaN), null);
  assert.equal(mapFar2127AnalogValue("gain", Infinity), null);
  assert.equal(mapFar2127AnalogValue("unknown_ctrl", 50), null);
  assert.equal(mapFar2127AnalogValue("gain", -10), 0);
  assert.equal(mapFar2127AnalogValue("gain", 150), 100);
  assert.equal(mapFar2127AnalogValue("brill", 5), 20);
  assert.equal(Object.is(mapFar2127AnalogValue("ebl", -360), 0), true, "-360 must normalize to canonical +0");
  assert.equal(Object.is(mapFar2127AnalogValue("ebl", -0), 0), true, "-0 must normalize to canonical +0");
  assert.equal(mapFar2127AnalogValue("ebl", -10), 350);
  for (const r of [0.125, 1.5, 6, 48, 120]) {
    assert.equal(mapFar2127AnalogValue("vrm", 50, r), Math.round(r * 0.5 * 1000) / 1000);
  }

  // (b) bindFar2127RotaryControl: input+change dedupe, wheel ±deltaY/deltaX, Arrows, tb_wheel, dispose
  const rotEvents = [];
  const rotEl = createFakeEventTarget({ value: "60" });
  const rotHandle = bindFar2127RotaryControl({
    element: rotEl,
    control: "gain",
    emit: e => rotEvents.push(e),
  });
  rotEl.emitEvent("input");
  rotEl.emitEvent("change"); // identical raw -> deduped!
  assert.equal(rotEvents.length, 1);
  assert.deepEqual(rotEvents[0], { kind: "analog", control: "gain", value: 60 });
  rotEl.value = "62";
  rotEl.emitEvent("change"); // distinct -> emitted!
  assert.equal(rotEvents.length, 2);
  rotEl.emitEvent("wheel", { deltaY: -120, deltaX: 0 });
  rotEl.emitEvent("wheel", { deltaY: 0, deltaX: 40 });
  const kRes = rotEl.emitEvent("keydown", { key: "ArrowRight" });
  assert.equal(kRes.prevented, true);
  assert.equal(kRes.stopped, true);
  rotEl.emitEvent("keydown", { key: "ArrowDown" });
  rotEl.emitEvent("keydown", { key: "ArrowRight", ctrlKey: true }); // ignored
  assert.deepEqual(rotEvents.slice(2), [
    { kind: "rotate", control: "gain", steps: 1 },
    { kind: "rotate", control: "gain", steps: -1 },
    { kind: "rotate", control: "gain", steps: 1 },
    { kind: "rotate", control: "gain", steps: -1 },
  ]);
  rotHandle.dispose();
  rotEl.emitEvent("keydown", { key: "ArrowRight" });
  assert.equal(rotEvents.length, 6, "Disposed rotary control must not emit");

  const tbWheelEvs = [];
  const tbWheelEl = createFakeEventTarget({ value: "50" });
  const tbWheelH = bindFar2127RotaryControl({ element: tbWheelEl, control: "tb_wheel", emit: e => tbWheelEvs.push(e) });
  tbWheelEl.emitEvent("input");
  assert.equal(tbWheelEvs.length, 0, "tb_wheel must suppress analog input events");
  tbWheelH.dispose();
  assert.throws(() => bindFar2127RotaryControl({ element: rotEl, control: "bad", emit: () => {} }), TypeError);

  // (c) bindFar2127RepeatPadControl: fake timer repeats + visibilitychange & blur cancel + dispose
  const padEvents = [];
  const timers = new Map();
  let nextTimer = 1;
  const fakeDoc = createFakeEventTarget({ hidden: false });
  const fakeWin = createFakeEventTarget();
  const padBtn = createFakeEventTarget({ setPointerCapture() {} });
  const padHandle = bindFar2127RepeatPadControl({
    button: padBtn,
    direction: "up",
    emit: e => padEvents.push(e),
    documentTarget: fakeDoc,
    windowTarget: fakeWin,
    schedule: (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; },
    cancelTimer: id => { timers.delete(id); },
  });
  padBtn.emitEvent("pointerdown", { button: 0, isPrimary: true, pointerId: 1 });
  assert.equal(padEvents.length, 1);
  assert.equal(padBtn.classList.contains("pressing"), true);
  // Fire initial repeat timer
  const firstTimer = [...timers.values()][0];
  timers.clear();
  firstTimer.fn();
  assert.equal(padEvents.length, 2);
  // BUG-UI-05: visibilitychange (hidden = true) cancels repeat timer & pressing cleanly!
  fakeDoc.hidden = true;
  fakeDoc.emitEvent("visibilitychange");
  assert.equal(padBtn.classList.contains("pressing"), false);
  assert.equal(timers.size, 0, "visibilitychange must clear pending repeat timer");
  // Keyboard Space -> window blur cancels
  fakeDoc.hidden = false;
  padBtn.emitEvent("keydown", { key: " ", repeat: false });
  assert.equal(padEvents.length, 3);
  fakeWin.emitEvent("blur");
  assert.equal(padBtn.classList.contains("pressing"), false);
  assert.equal(timers.size, 0);
  padHandle.dispose();
  assert.equal(fakeDoc.listenerCount("visibilitychange"), 0);

  // (d) bindFar2127SxgaPointer: rect scaling, dedupe, resetCursorCache, zero/Infinity/NaN/non-primary suppression
  const sxgaEvents = [];
  let hoveredBox = null;
  let currentRect = { left: 100, top: 50, width: 640, height: 512 }; // 2:1 scale
  const fakeCanvas = createFakeEventTarget({ getBoundingClientRect: () => currentRect });
  const sxgaHandle = bindFar2127SxgaPointer({
    canvas: fakeCanvas,
    emit: e => sxgaEvents.push(e),
    onHoverBox: id => { hoveredBox = id; },
  });
  // Map center of tx_stby box
  const txBox = FAR2127_SCREEN_BOX_MAP.tx_stby;
  const cx = currentRect.left + ((txBox.x + txBox.w / 2) / FAR2127_SCREEN_GEOMETRY.width) * currentRect.width;
  const cy = currentRect.top + ((txBox.y + txBox.h / 2) / FAR2127_SCREEN_GEOMETRY.height) * currentRect.height;
  fakeCanvas.emitEvent("pointermove", { clientX: cx, clientY: cy, isPrimary: true });
  fakeCanvas.emitEvent("pointermove", { clientX: cx, clientY: cy, isPrimary: true }); // deduped!
  assert.equal(hoveredBox, "tx_stby");
  assert.equal(sxgaEvents.length, 1);
  assert.equal(hitTestFar2127Screen(sxgaEvents[0].x, sxgaEvents[0].y).boxId, "tx_stby");
  sxgaHandle.resetCursorCache();
  fakeCanvas.emitEvent("pointerdown", { clientX: cx, clientY: cy, button: 0, isPrimary: true });
  assert.equal(sxgaEvents.length, 3); // touch + tb_left
  assert.equal(sxgaEvents[2].control, "tb_left");
  // BUG-UI-06: zero rect, Infinity rect, NaN coords, and isPrimary === false must emit ZERO events!
  const beforeBad = sxgaEvents.length;
  fakeCanvas.emitEvent("pointermove", { clientX: cx + 10, clientY: cy, isPrimary: false });
  fakeCanvas.emitEvent("pointerdown", { clientX: cx + 10, clientY: cy, button: 0, isPrimary: false });
  currentRect = { left: 0, top: 0, width: 0, height: 0 };
  fakeCanvas.emitEvent("pointerdown", { clientX: 10, clientY: 10, button: 0, isPrimary: true });
  fakeCanvas.emitEvent("wheel", { clientX: 10, clientY: 10, deltaY: -100 });
  currentRect = { left: 0, top: 0, width: Infinity, height: 512 };
  fakeCanvas.emitEvent("pointerdown", { clientX: 10, clientY: 10, button: 0, isPrimary: true });
  currentRect = { left: 0, top: 0, width: 640, height: 512 };
  fakeCanvas.emitEvent("pointerdown", { clientX: NaN, clientY: 10, button: 2, isPrimary: true });
  assert.equal(sxgaEvents.length, beforeBad, "BUG-UI-06: invalid rects/coords/non-primary pointers must emit 0 events");
  assert.equal(fakeCanvas.emitEvent("contextmenu").prevented, true);
  assert.equal(fakeCanvas.emitEvent("auxclick", { button: 1 }).prevented, true);
  sxgaHandle.dispose();

  // (e) bindFar2127TrackballSurface: clamp ±500, NaN non-poisoning, -0 avoidance, visibilitychange, Arrows
  const tbEvents = [];
  const tbDoc = createFakeEventTarget({ hidden: false });
  const tbWin = createFakeEventTarget();
  const tbEl = createFakeEventTarget({ setPointerCapture() {} });
  const tbHandle = bindFar2127TrackballSurface({
    element: tbEl,
    emit: e => tbEvents.push(e),
    sensitivity: 2,
    documentTarget: tbDoc,
    windowTarget: tbWin,
  });
  tbEl.emitEvent("pointerdown", { button: 0, isPrimary: true, pointerId: 7, clientX: 100, clientY: 100 });
  // Small negative delta rounding to -0 -> canonical +0 (with non-zero dy)
  tbEl.emitEvent("pointermove", { pointerId: 7, clientX: 99.9, clientY: 104 });
  assert.equal(tbEvents.length, 1);
  assert.equal(Object.is(tbEvents[0].dx, 0), true, "BUG-UI-06: trackball dx must be canonical +0, never -0");
  assert.equal(tbEvents[0].dy, 8);
  // NaN move must be ignored AND must NOT poison subsequent valid move!
  tbEl.emitEvent("pointermove", { pointerId: 7, clientX: NaN, clientY: 110 });
  assert.equal(tbEvents.length, 1, "BUG-UI-06: NaN move must not emit");
  tbEl.emitEvent("pointermove", { pointerId: 7, clientX: 105, clientY: 109 });
  assert.equal(tbEvents.length, 2, "BUG-UI-06: drag must remain unpoisoned after NaN");
  assert.equal(Number.isFinite(tbEvents[1].dx) && tbEvents[1].dx === 10, true);
  assert.equal(Number.isFinite(tbEvents[1].dy) && tbEvents[1].dy === 10, true);
  // Clamping ±500
  tbEl.emitEvent("pointermove", { pointerId: 7, clientX: 1000, clientY: -1000 });
  assert.deepEqual(tbEvents[2], { kind: "pointer", control: "trackball", dx: 500, dy: -500 });
  // visibilitychange cancels drag
  tbDoc.hidden = true;
  tbDoc.emitEvent("visibilitychange");
  assert.equal(tbEl.classList.contains("pressing"), false);
  // Arrow keys
  tbEl.emitEvent("keydown", { key: "ArrowLeft" });
  assert.deepEqual(tbEvents[3], { kind: "pointer", control: "trackball", dx: -16, dy: 0 });
  tbHandle.dispose();

  // (f) shouldRouteFar2127Shortcut full matrix
  assert.equal(shouldRouteFar2127Shortcut({ key: "m", target: { tagName: "CANVAS" } }), true);
  assert.equal(shouldRouteFar2127Shortcut({ key: "m", defaultPrevented: true, target: { tagName: "CANVAS" } }), false);
  assert.equal(shouldRouteFar2127Shortcut({ key: "m", repeat: true, target: { tagName: "CANVAS" } }), false);
  assert.equal(shouldRouteFar2127Shortcut({ key: "m", ctrlKey: true, target: { tagName: "CANVAS" } }), false);
  for (const tag of ["INPUT", "TEXTAREA", "SELECT"]) {
    assert.equal(shouldRouteFar2127Shortcut({ key: "m", target: { tagName: tag } }), false);
  }
  assert.equal(shouldRouteFar2127Shortcut({ key: "m", target: { tagName: "DIV", isContentEditable: true } }), false);
  assert.equal(shouldRouteFar2127Shortcut({ key: "m", target: { tagName: "DIV", closest: sel => sel.includes("tab") } }), false);
  assert.equal(shouldRouteFar2127Shortcut({ key: "m", target: { tagName: "DIV", closest: sel => sel.includes(".training-panel") } }), false);
  assert.equal(shouldRouteFar2127Shortcut({ key: "Enter", target: { tagName: "BUTTON" } }), false);
  assert.equal(shouldRouteFar2127Shortcut({ key: " ", target: { tagName: "BUTTON" } }), false);
  assert.equal(shouldRouteFar2127Shortcut({ key: "m", target: { tagName: "BUTTON" } }), true);
  assert.equal(shouldRouteFar2127Shortcut({ key: "ArrowUp", target: { tagName: "DIV", id: "trackball-ball" } }), false);

  // (g) classifyFar2127HardwareSound full matrix
  assert.equal(classifyFar2127HardwareSound({ powerState: "off" }, { powerState: "warmup" }, { kind: "up" }), "power-on");
  assert.equal(classifyFar2127HardwareSound({ powerState: "transmit" }, { powerState: "off" }, { kind: "ui-tick" }), "power-off");
  assert.equal(classifyFar2127HardwareSound({ powerState: "transmit" }, { powerState: "transmit", alarmAudioLevel: "HIGH", arpaAis: { alarms: { buzzerActive: true } } }, { kind: "tick" }), "alarm");
  assert.equal(classifyFar2127HardwareSound({ powerState: "transmit" }, { powerState: "transmit", alarmAudioLevel: "OFF", arpaAis: { alarms: { buzzerActive: true } } }, { kind: "tick" }), null);
  assert.equal(classifyFar2127HardwareSound({ powerState: "transmit" }, { powerState: "transmit" }, { kind: "rotate" }), "detent");
  assert.equal(classifyFar2127HardwareSound({ powerState: "transmit" }, { powerState: "transmit", alarmAudioLevel: "MED" }, { kind: "press" }), "key");
  assert.equal(classifyFar2127HardwareSound({ powerState: "transmit" }, { powerState: "transmit", alarmAudioLevel: "OFF" }, { kind: "press" }), "tactile");
  assert.equal(classifyFar2127HardwareSound({ powerState: "off" }, { powerState: "off", alarmAudioLevel: "HIGH" }, { kind: "press", control: "menu" }), null);
  assert.equal(classifyFar2127HardwareSound({ powerState: "transmit" }, { powerState: "transmit" }, { kind: "pointer" }), null);
  assert.equal(classifyFar2127HardwareSound({ powerState: "transmit" }, { powerState: "transmit" }, { kind: "press" }, { speakerEnabled: false }), null);

  // (h) bindFar2127InstructorTabs: non-CSS-ident aria-controls safety + dispose() allows clean re-bind!
  function buildFakeTabRoot(panelIds) {
    let focusedTab = null;
    const tabs = panelIds.map((pid, idx) => ({
      attrs: { role: "tab", "aria-controls": pid, "aria-selected": idx === 0 ? "true" : "false" },
      tabIndex: idx === 0 ? 0 : -1,
      getAttribute(k) { return this.attrs[k] ?? null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      focus() { focusedTab = idx; },
      closest(sel) { return sel === '[role="tab"]' ? this : null; },
    }));
    const panels = panelIds.map((pid, idx) => ({
      id: pid,
      hidden: idx !== 0,
      getAttribute: k => (k === "role" ? "tabpanel" : null),
    }));
    const tablist = createFakeEventTarget({
      hidden: true,
      querySelectorAll: sel => (sel === '[role="tab"]' ? tabs : []),
    });
    const root = createFakeEventTarget({
      dataset: {},
      querySelector: sel => (sel === ".d15-tablist" ? tablist : sel === ".d15-live-rail" ? {} : null),
      querySelectorAll: sel => (sel === '[role="tabpanel"]' ? panels : []),
    });
    return { root, tablist, tabs, panels, getFocused: () => focusedTab };
  }
  // Non-CSS-ident IDs must NOT throw SyntaxError!
  const weirdTabs = buildFakeTabRoot(["p:0[a]", "p:1[b]", "p:2[c]", "p:3[d]", "p:4[e]"]);
  const tabCtrl1 = bindFar2127InstructorTabs(weirdTabs.root);
  assert.ok(tabCtrl1, "bindFar2127InstructorTabs must handle arbitrary aria-controls IDs safely");
  weirdTabs.tablist.emitEvent("keydown", { key: "ArrowRight", target: weirdTabs.tabs[0] });
  assert.equal(tabCtrl1.getActiveIndex(), 1);
  assert.equal(weirdTabs.getFocused(), 1);
  weirdTabs.tablist.emitEvent("keydown", { key: "End", target: weirdTabs.tabs[1] });
  assert.equal(tabCtrl1.getActiveIndex(), 4);
  weirdTabs.tablist.emitEvent("click", { target: weirdTabs.tabs[2] });
  assert.equal(tabCtrl1.getActiveIndex(), 2);
  // BUG-UI-06: dispose() clears dataset.d15TabsReady so re-bind succeeds!
  tabCtrl1.dispose();
  assert.equal(weirdTabs.root.dataset.d15TabsReady, undefined);
  const tabCtrl2 = bindFar2127InstructorTabs(weirdTabs.root);
  assert.ok(tabCtrl2, "BUG-UI-06: bindFar2127InstructorTabs must be re-bindable after dispose()");
  tabCtrl2.dispose();
});

test("T5-12 [BUG-UI-01, BUG-UI-02, BUG-UI-09 / GAP-UI-02]: ppi-renderer renders custom state.blindSectors, stress105Targets echoes, prioritized fault badges, OOB LUT guard & degenerate canvases", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;

  // (a) BUG-UI-01: custom state.blindSectors attenuates rendered PPI pixels, invalidates cache & draws guide lines
  const mainCanvas = createRecordingCanvas(SXGA_WIDTH, SXGA_HEIGHT);
  let offscreenCanvas = null;
  const renderer = createFar2127PpiRenderer(mainCanvas, {
    createOffscreenCanvas: (w, h) => {
      offscreenCanvas = createRecordingCanvas(w, h);
      return offscreenCanvas;
    },
  });
  const bNoBlind = bootBridgeToTx(scen);
  renderer.render({ state: devState(bNoBlind), worldState: bNoBlind.maritimeWorld, scenario: scen, nowMs: 1000 });
  const imgNoBlind = new Uint8ClampedArray(offscreenCanvas.getLastImageData());
  const evalsBefore = renderer.getMetrics().echoEvaluations;

  const customBlindState = {
    ...devState(bNoBlind),
    blindSectors: [{ enabled: true, startDeg: 0, endDeg: 135, relative: false, attenuation: 1 }],
  };
  mainCanvas.clearLogs();
  renderer.render({ state: customBlindState, worldState: bNoBlind.maritimeWorld, scenario: scen, nowMs: 1000 });
  const imgWithBlind = new Uint8ClampedArray(offscreenCanvas.getLastImageData());
  assert.ok(renderer.getMetrics().echoEvaluations > evalsBefore, "BUG-UI-01: state.blindSectors change must invalidate echo cache");
  assert.ok(diffByteCount(imgNoBlind, imgWithBlind) > 0, "BUG-UI-01: custom state.blindSectors must visibly attenuate rendered PPI RGBA pixels");
  const dashedGuideSet = mainCanvas.getCalls().some(c => c[0] === "setLineDash" && c[1][0] === 4 && c[1][1] === 6);
  assert.equal(dashedGuideSet, true, "BUG-UI-01: custom state.blindSectors must draw dashed blind-sector guide rays");

  // Polish parity: handcrafted state omitting blindSector1On/2On defaults to enabled (!== false) matching buildSafeStateForRadarSignal
  const omittedFlagBlindState = {
    ...customBlindState,
  };
  delete omittedFlagBlindState.blindSector1On;
  delete omittedFlagBlindState.blindSector2On;
  mainCanvas.clearLogs();
  renderer.render({ state: omittedFlagBlindState, worldState: bNoBlind.maritimeWorld, scenario: scen, nowMs: 1000 });
  assert.equal(
    mainCanvas.getCalls().some(c => c[0] === "setLineDash" && c[1][0] === 4 && c[1][1] === 6),
    true,
    "drawBlindSectorGuides must default omitted blindSector1On to enabled (!== false)",
  );

  // (b) BUG-UI-02: fixtures.stress105Targets renders additional stress target echoes without mutating worldState or scenario
  const origTargetLen = bNoBlind.maritimeWorld.targets.length;
  const origScenLen = scen.traffic.length;
  const stressState = {
    ...devState(bNoBlind),
    fixtures: { ...devState(bNoBlind).fixtures, stress105Targets: true },
  };
  renderer.render({ state: stressState, worldState: bNoBlind.maritimeWorld, scenario: scen, nowMs: 1000 });
  const imgStress = new Uint8ClampedArray(offscreenCanvas.getLastImageData());
  assert.ok(diffByteCount(imgNoBlind, imgStress) > 0, "BUG-UI-02: fixtures.stress105Targets must render radar echoes on PPI");
  assert.equal(bNoBlind.maritimeWorld.targets.length, origTargetLen, "worldState must not be mutated");
  assert.equal(scen.traffic.length, origScenLen, "scenario must not be mutated");

  // (c) BUG-UI-09: All 5 critical fault badges NEVER evicted behind 2x ZOOM / OFF CTR
  const allFaultsState = {
    ...devState(bNoBlind),
    zoom: { active: true, factor: 2, xFrac: 0.1, yFrac: 0.1, lat: null, lon: null },
    offCenter: { active: true, xFrac: 0.2, yFrac: 0.2 },
    pm31: { active: true, degraded: true, arcLevel: 0.3 },
    dsp: { ...devState(bNoBlind).dsp, sartMode: true },
    effectiveModes: { ...devState(bNoBlind).effectiveModes, hdgValid: false, presentationMode: "HU" },
    fixtures: {
      ...devState(bNoBlind).fixtures,
      headingSensorFault: true,
      pmDegraded: true,
      triggerFault: true,
      videoFault: true,
      azimuthFault: true,
      headlineFault: true,
    },
  };
  mainCanvas.clearLogs();
  renderer.render({ state: allFaultsState, worldState: bNoBlind.maritimeWorld, scenario: scen, nowMs: 1000 });
  const renderedTexts = mainCanvas.getTexts();
  for (const faultText of ["TRIG FAULT", "VIDEO FAULT", "AZIMUTH FAULT", "HEADLINE FAULT", "HDG LOST (HU)"]) {
    assert.ok(renderedTexts.includes(faultText), `BUG-UI-09: critical fault badge "${faultText}" must NOT be evicted`);
  }

  // (d) BUG-UI-09: rasterizeFar2127PolarToRgba clamps OOB positive LUT index to packedPpiFill (both aligned & unaligned)
  const tinyEcho = new Uint8Array(16 * 16);
  const oobLut = new Int32Array([0, 999999, -1, -2]);
  const alignedOut = new Uint8ClampedArray(16);
  rasterizeFar2127PolarToRgba({
    outRgba: alignedOut,
    lut: oobLut,
    echoGrid: tinyEcho,
    bearingBins: 16,
    rangeBins: 16,
    paletteId: "DAY-GRY",
    echoColor: "YELLOW",
  });
  assert.equal(alignedOut[7], 255, "OOB LUT pixel alpha must be 255 (packedPpiFill), never transparent 0");
  assert.deepEqual([...alignedOut.slice(4, 8)], [...alignedOut.slice(12, 16)], "OOB LUT pixel must match LUT_OUT_OF_RANGE ppiFill");

  // Unaligned byteOffset (offset=1)
  const rawBuf = new ArrayBuffer(20);
  const unalignedOut = new Uint8ClampedArray(rawBuf, 1, 16);
  rasterizeFar2127PolarToRgba({
    outRgba: unalignedOut,
    lut: oobLut,
    echoGrid: tinyEcho,
    bearingBins: 16,
    rangeBins: 16,
    paletteId: "DAY-GRY",
    echoColor: "YELLOW",
  });
  assert.equal(unalignedOut[7], 255, "Unaligned OOB LUT pixel alpha must be 255 (packedPpiFill)");

  // (e) GAP-UI-02: Degenerate canvas dimensions (0x0, 1x1, 641x513) emit ZERO non-finite draw args
  for (const [w, h] of [[0, 0], [1, 1], [641, 513]]) {
    const c = createRecordingCanvas(w, h);
    const r = createFar2127PpiRenderer(c, { forceSpokeFallback: true });
    r.render({ state: devState(bNoBlind), worldState: bNoBlind.maritimeWorld, scenario: scen, nowMs: 1000 });
    assert.deepEqual(c.getNonFiniteCalls(), [], `Degenerate ${w}x${h} canvas must emit 0 non-finite draw args`);
  }
});

test("T5-13 [BUG-UI-08 / GAP-UI-06]: build_far2127_standalone.mjs ESM escapes, CSS dangerous data: URLs, 43-case JS lexer matrix, circular graph & --check/--out symlink guards", async () => {
  // (a) BUG-UI-08: ESM string escapes (\x, \u, \u{}) parity with Node 22 ESM loader
  const escapedSrc = 'import { x } from "./\\x61.mjs";\nimport { y } from "./\\u0062.mjs";\nimport { z } from "./\\u{63}.mjs";\nexport const sum = x + y + z;\n';
  const specs = findModuleSpecifiers(escapedSrc).map(s => s.value);
  assert.deepEqual(specs, ["./a.mjs", "./b.mjs", "./c.mjs"]);
  assert.throws(() => tokenizeModule('import "./\\xZZ.mjs";'), SyntaxError);
  assert.throws(() => tokenizeModule('import "./\\u{110000}.mjs";'), SyntaxError);

  // (b) GAP-UI-06: 43-case JS regex/division/class/arrow/async/static-block disambiguation matrix + trailing-comma import()
  const lexerCases = [
    'const r = /import "fake"/g;',
    'const a = 10 / 2 / 5;',
    'const b = (1 + 2) / 3;',
    'return /from "fake"/i;',
    'throw /export * from "fake"/;',
    'if (ok) /regex/.test("x");',
    'while (false) /regex/.test("x");',
    'for (;;) /regex/.test("x");',
    'class C { static { const r = /import "x"/; } m() { return 1 / 2; } }',
    'class D { #p = 1 / 2; get v() { return /a/; } set v(x) { this.#p = x / 2; } }',
    'const f = async (x) => /abc/.test(x);',
    'const g = async x => x / 2;',
    'const o = { import() { return 1; }, m: () => /re/ };',
    'o.import("./not-a-specifier.mjs");',
    'const t = `hello ${/re/.source} world`;',
    'const u = `nested ${`inner ${1 / 2}`}`;',
    'switch (x) { case 1: /re/.test("a"); default: /re2/.test("b"); }',
    'try { foo(); } catch (e) { /err/.test(e); }',
    'const arr = [/a/, /b/, 4 / 2];',
    'const c1 = x ? /a/ : /b/;',
    'const c2 = !/a/.test(s);',
    'const c3 = typeof /a/;',
    'const c4 = void /a/;',
    'const c5 = delete o.x; /a/.test("a");',
    'const c6 = "a" in o ? /yes/ : /no/;',
    'const c7 = x instanceof RegExp ? /y/ : /n/;',
    'function* gen() { yield /abc/; }',
    'async function af() { await /abc/; }',
    'do { break; } while (0); /after/.test("x");',
    'lbl: { continue lbl; }',
    'debugger; /afterDbg/.test("x");',
    'const i1 = a++ / 2;',
    'const i2 = a-- / 2;',
    'const i3 = ++a / 2;',
    'const i4 = this / 2;',
    'const i5 = [1][0] / 2;',
    'const i6 = fn() / 2;',
    'const i7 = ({ a: 1 }).a / 2;',
    'class E extends Base { async *gen() { yield /z/; } }',
    'export default class { static async m() { return /z/; } }',
    'const arrowObj = x => ({ k: /re/ });',
    'const lineBreak = () => {\nreturn\n/re/.test("x");\n};',
    'const trailingDyn = import("./real_trailing.mjs",);',
  ];
  assert.equal(lexerCases.length, 43);
  const matrixSpecs = findModuleSpecifiers(lexerCases.join("\n")).map(s => s.value);
  assert.deepEqual(matrixSpecs, ["./real_trailing.mjs"], "Only genuine trailing-comma dynamic import should resolve across all 43 cases");

  // (c) Isolated /tmp fixture testing: escaped ESM bundle + Node 22 live parity, circular A<->B, </script> escape, CSS data: rejection, --check zero-write & symlink guard
  const tmpDir = await mkdtemp(path.join(resolveShortTempRoot(), "far2127-t5-bnd-"));
  try {
    const makeFixture = async (name, { stylesCss, appSource, extraFiles = [] }) => {
      const dir = path.join(tmpDir, name);
      await mkdir(path.join(dir, "web", "far2127"), { recursive: true });
      await mkdir(path.join(dir, "src"), { recursive: true });
      await writeFile(path.join(dir, "web", "favicon.svg"), '<svg xmlns="http://www.w3.org/2000/svg"></svg>', "utf8");
      await writeFile(path.join(dir, "web", "far2127", "styles.css"), stylesCss, "utf8");
      await writeFile(
        path.join(dir, "web", "far2127", "index.html"),
        '<!doctype html><html><head><meta charset="utf-8"><link rel="icon" type="image/svg+xml" href="/web/favicon.svg"><link rel="stylesheet" href="/web/far2127/styles.css"><script type="module" src="/web/far2127/app.mjs"></script></head><body></body></html>',
        "utf8",
      );
      const depImports = [];
      for (let k = 1; k <= 14; k++) {
        await writeFile(path.join(dir, "web", "far2127", `_d${k}.mjs`), `export const d${k} = ${k};\n`, "utf8");
        depImports.push(`import { d${k} } from "./_d${k}.mjs";`);
      }
      await writeFile(path.join(dir, "web", "far2127", "app.mjs"), `${depImports.join("\n")}\n${appSource}`, "utf8");
      for (const f of extraFiles) {
        const full = path.join(dir, f.rel);
        await mkdir(path.dirname(full), { recursive: true });
        await writeFile(full, f.content, "utf8");
      }
      return dir;
    };

    // Escaped specifiers + circular A <-> B + </script></style> escaping + deterministic SHA-256
    const dirGood = await makeFixture("good-esc-circ", {
      stylesCss: 'body { background: url("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="); content: "</style>"; }\n',
      appSource: `${escapedSrc}import { ringA } from "./ringA.mjs";\nexport const trap = "</script>";\nexport const total = sum + ringA();\n`,
      extraFiles: [
        { rel: "web/far2127/a.mjs", content: "export const x = 40;\n" },
        { rel: "web/far2127/b.mjs", content: "export const y = 44;\n" },
        { rel: "web/far2127/c.mjs", content: "export const z = 45;\n" },
        { rel: "web/far2127/ringA.mjs", content: 'import { ringB } from "./ringB.mjs"; export function ringA() { return ringB(1); }\n' },
        { rel: "web/far2127/ringB.mjs", content: 'import { ringA } from "./ringA.mjs"; export function ringB(n) { return n > 0 ? 7 : ringA(); }\n' },
      ],
    });
    const liveMod = await import(pathToFileURL(path.join(dirGood, "web/far2127/app.mjs")).href);
    assert.equal(liveMod.sum, 129, "Node 22 live ESM import of escaped specifiers must resolve to 129");
    assert.equal(liveMod.total, 136);

    const b1 = await buildStandaloneHtml({ rootDir: dirGood, write: false });
    const b2 = await buildStandaloneHtml({ rootDir: dirGood, write: false });
    assert.equal(b1.status, "STANDALONE_HTML_CHECK_PASS");
    assert.equal(b1.sha256, b2.sha256, "Repeated builds must produce identical SHA-256");

    // BUG-UI-08 & DEF-UI-01: Dangerous CSS data: URLs (including W3C string line continuations & mixed escapes) MUST reject fail-closed!
    for (const [slug, css] of [
      ["css-data-html", 'body { background: url("data:text/html,<script>alert(1)</script>"); }\n'],
      ["css-data-svg-raw", 'body { background: url("data:image/svg+xml,<svg onload=alert(1)>"); }\n'],
      ["css-data-escaped", 'body { background: url("\\64 ata:text/html,evil"); }\n'],
      ["css-data-lc-lf", 'body { background: url("data:text\\\n/html,<script>alert(1)</script>"); }\n'],
      ["css-data-lc-crlf", 'body { background: url("data:\\\r\ntext/html,<script>alert(1)</script>"); }\n'],
      ["css-data-lc-svg", 'body { background: url("data:image/svg+\\\nxml,<svg onload=alert(1)>"); }\n'],
      ["css-data-lc-xhtml", 'body { background: url("data:application/xhtml+\\\nxml,<html/>"); }\n'],
      ["css-data-lc-ff", 'body { background: url("data:text\\\f/html,<script>1</script>"); }\n'],
      ["css-data-lc-cr", 'body { background: url("data:text\\\r/html,<script>1</script>"); }\n'],
      ["css-data-lc-scheme", 'body { background: url("da\\\nta:text/html,<script>1</script>"); }\n'],
      ["css-data-lc-mixed-hex", 'body { background: url("\\64\\\nata:text/html,<script>1</script>"); }\n'],
      ["css-data-hex-tab", 'body { background: url("da\\09 ta:text/html,<script>1</script>"); }\n'],
    ]) {
      const badDir = await makeFixture(slug, { stylesCss: css, appSource: "export const ok = 1;\n" });
      await assert.rejects(
        () => buildStandaloneHtml({ rootDir: badDir, write: false }),
        /Disallowed CSS data URL/i,
        `BUG-UI-08/DEF-UI-01: ${slug} must be rejected fail-closed`,
      );
    }
    const badUnquotedLc = await makeFixture("css-unquoted-lc", {
      stylesCss: 'body { background: url(data:text\\\n/html,<script>1</script>); }\n',
      appSource: "export const ok = 1;\n",
    });
    await assert.rejects(
      () => buildStandaloneHtml({ rootDir: badUnquotedLc, write: false }),
      /Malformed unquoted CSS url/i,
      "DEF-UI-01: unquoted CSS url() with backslash+newline must fail closed",
    );

    // DEF-UI-03: W3C CSS Syntax Level 3 §4.3.4/§4.3.7 hex-escape + trailing-newline quote-parity desync
    // (ALL 11 stylesheet & inline-style variants + sibling backslash-escape vectors MUST fail closed,
    // while legitimate CSS strings with hex escapes continue to pass cleanly!)
    const defUi03Dir = await makeFixture("def-ui-03-reuse", {
      stylesCss: 'body { content: "\\2022 "; }\n.a::before { content: "\\61\n"; }\n.b::after { content: "\\000061\r\n"; }\n',
      appSource: "export const ok = 1;\n",
    });
    const legitHexBuild = await buildStandaloneHtml({ rootDir: defUi03Dir, write: false });
    assert.equal(legitHexBuild.status, "STANDALONE_HTML_CHECK_PASS", "Legitimate CSS strings with hex escapes + trailing newline must still pass");

    const defUi03CssPath = path.join(defUi03Dir, "web", "far2127", "styles.css");
    const defUi03HtmlPath = path.join(defUi03Dir, "web", "far2127", "index.html");
    const cleanDefUi03Html = await readFile(defUi03HtmlPath, "utf8");

    const defUi03StylesheetCases = [
      ["hex-lf-svg", '#t1 { content: "\\61\n"; background-image: url(\'data:image/svg+xml,<svg onload=alert(1)>\'); content: ""; }\n'],
      ["hex-crlf-html", '#t2 { content: "\\61\r\n"; background-image: url(\'data:text/html,<script>alert(1)</script>\'); content: ""; }\n'],
      ["hex-cr-html", '#t2b { content: "\\61\r"; background-image: url(\'data:text/html,<script>alert(1)</script>\'); content: ""; }\n'],
      ["hex-ff-unquoted", '#t3 { content: "\\61\f"; background-image: url(data:text/html,evil); content: ""; }\n'],
      ["hex-lf-import", '.a { content: "\\61\n"; } @import \'https://evil.example/x.css\'; .b { content: ""; }\n'],
      ["hex-lf-imageset", '#t4 { content: "\\61\n"; background-image: image-set(\'https://evil.example/x.png\' 1x); content: ""; }\n'],
      ["hex-lf-escaped-url", '#t5 { content: "\\61\n"; background-image: \\75rl(\'https://evil.example/x.png\'); content: ""; }\n'],
      ["hex-6digit-lf", '#t6 { content: "\\000061\n"; background-image: url(\'data:text/html,evil\'); content: ""; }\n'],
      ["hex-singlequote-lf", "#t7 { content: '\\61\n'; background-image: url(\"data:text/html,<script>alert(1)</script>\"); content: ''; }\n"],
      // Proactive W3C CSS Syntax Level 3 sibling checks
      ["outside-escaped-dquote", '#s1 { x: \\"; background-image: url("https://evil.example/x.png"); content: ""; }\n'],
      ["outside-escaped-squote", "#s2 { x: \\'; background-image: url('https://evil.example/x.png'); content: ''; }\n"],
      ["escaped-url-hex-lf", '#s3 { background-image: \\75\nrl("https://evil.example/x.png"); }\n'],
      ["escaped-import-hex-lf", '@\\69\nmport "https://evil.example/x.css";\n'],
      ["unquoted-url-hex-lf", '#s4 { background-image: url(\\64\nata:text/html,evil); }\n'],
      ["unquoted-url-mid-hex-lf", '#s5 { background-image: url(data:\\74\next/html,evil); }\n'],
      ["quoted-url-hex-lf", '#s6 { background-image: url("data:\\74\next/html,evil"); }\n'],
    ];
    for (const [slug, css] of defUi03StylesheetCases) {
      await writeFile(defUi03CssPath, css, "utf8");
      await assert.rejects(
        () => buildStandaloneHtml({ rootDir: defUi03Dir, write: false }),
        /Disallowed CSS|Unsupported|Malformed|Unterminated/i,
        `DEF-UI-03: stylesheet case ${slug} MUST be rejected fail-closed`,
      );
    }

    // Restore clean stylesheet and test inline HTML style="..." entity hex-escape + newline attacks
    await writeFile(defUi03CssPath, 'body { color: #0f0; }\n', "utf8");
    const defUi03InlineCases = [
      ["inline-lf-url", '<div style="content: \'\\61&#10;\'; background-image: url(https://evil.example/a.png); content: \'\'"></div>'],
      ["inline-crlf-imageset", '<div style="content: \'\\61&#13;&#10;\'; background-image: image-set(url(https://evil.example/a.png) 1x); content: \'\'"></div>'],
      ["inline-hex-entity-lf", '<div style="content: \'\\61&#x0a;\'; background-image: \\75\nrl(https://evil.example/b.png); content: \'\'"></div>'],
      ["inline-newline-named", '<div style="content: \'\\61&NewLine;\'; background-image: url(https://evil.example/c.png); content: \'\'"></div>'],
    ];
    for (const [slug, snippet] of defUi03InlineCases) {
      await writeFile(defUi03HtmlPath, cleanDefUi03Html.replace("<body></body>", `<body>${snippet}</body>`), "utf8");
      await assert.rejects(
        () => buildStandaloneHtml({ rootDir: defUi03Dir, write: false }),
        /Unsafe inline style attribute/i,
        `DEF-UI-03: inline style case ${slug} MUST be rejected fail-closed`,
      );
    }
    // Restore clean HTML and confirm clean build still passes
    await writeFile(defUi03HtmlPath, cleanDefUi03Html, "utf8");
    const afterClean = await buildStandaloneHtml({ rootDir: defUi03Dir, write: false });
    assert.equal(afterClean.status, "STANDALONE_HTML_CHECK_PASS");

    // DEF-UI-04 + W3C CSS Syntax Level 3 (§3.3 + §4.3) Tokenizer Direct Unit & Adversarial Suite
    // 1. Direct tokenizeCss coverage of ALL 25 W3C §4.3 token types
    const all25Sample = [
      '@media (min-width: 10px) {',
      '  #id_1 + #0unr > a[href="ok"] , <!-- -->',
      '  { opacity: 0.5; width: 50%; background: url(./ok.svg);',
      '    bad1: url(a b); bad2: "unclosed',
      '    ; color: rgb(1, 2, 3); }',
      '}',
    ].join('\n');
    const all25Tokens = tokenizeCss(all25Sample);
    const seenTypes = new Set(all25Tokens.map(t => t.type));
    for (const expectedType of [
      "at-keyword", "whitespace", "(", "ident", "colon", "dimension", ")",
      "{", "hash", "delim", "function", "[", "string", "]", "comma",
      "CDO", "CDC", "number", "percentage", "url", "bad-url", "bad-string",
      "semicolon", "}", "eof",
    ]) {
      assert.ok(seenTypes.has(expectedType), `tokenizeCss must emit W3C §4.3 token type "${expectedType}"`);
    }
    const idHash = all25Tokens.find(t => t.type === "hash" && t.value === "id_1");
    const unrHash = all25Tokens.find(t => t.type === "hash" && t.value === "0unr");
    assert.equal(idHash?.flag, "id");
    assert.equal(unrHash?.flag, "unrestricted");

    // 2. §3.3 preprocessing parity: NUL, unpaired surrogates -> U+FFFD, valid surrogate pair -> scalar, exact UTF-16 spans
    const preSrc = "/* c1\r\n*/a\r\nb\f\"\0\uD800x\uDC00\uD83D\uDE00\"";
    const preToks = tokenizeCss(preSrc);
    assert.equal(preToks[0].type, "ident");
    assert.equal(preSrc.slice(preToks[0].start, preToks[0].end), "a");
    assert.equal(preToks[1].type, "whitespace");
    assert.equal(preSrc.slice(preToks[1].start, preToks[1].end), "\r\n");
    const strTok = preToks.find(t => t.type === "string");
    assert.ok(strTok);
    assert.equal(strTok.value, "\uFFFD\uFFFDx\uFFFD\u{1F600}", "§3.3 NUL/unpaired surrogates -> U+FFFD & valid pair -> astral scalar");
    assert.equal(preSrc.slice(strTok.start, strTok.end), "\"\0\uD800x\uDC00\uD83D\uDE00\"");

    // 3. Comment-as-non-whitespace-boundary proof (root cause of DEF-UI-04)
    const gluedProbe = tokenizeCss('re\\64/**/image-set("https://evil.example/x.png" 1x)');
    assert.equal(gluedProbe[0].type, "ident");
    assert.equal(gluedProbe[0].value, "red");
    assert.equal(gluedProbe[0].escaped, true);
    assert.equal(gluedProbe[1].type, "function");
    assert.equal(gluedProbe[1].value, "image-set");
    assert.equal(gluedProbe[1].escaped, false);

    // 4. Strictly O(L) PERF-1 bound on 10,000 CSS hex escapes
    const tPerfStart = performance.now();
    const perfToks = tokenizeCss("\\61 ".repeat(10000));
    const perfMs = performance.now() - tPerfStart;
    assert.equal(perfToks[0].type, "ident");
    assert.equal(perfToks[0].value.length, 10000);
    assert.ok(perfMs < 500, `tokenizeCss O(L) PERF-1 exceeded budget: ${perfMs.toFixed(1)} ms`);

    // 5. ALL 13 DEF-UI-04 stylesheet vectors (#a1..#a7, #a10..#a15) MUST reject fail-closed
    const defUi04StylesheetCases = [
      ["a1-imageset", '#a1 { background: re\\64/**/image-set("https://evil.example/a1.png" 1x); }\n'],
      ["a2-webkit-imageset", '#a2 { background: re\\64/**/-webkit-image-set("https://evil.example/a2.png" 1x); }\n'],
      ["a3-esc-url-https", '#a3 { background: re\\64/**/\\75rl("https://evil.example/a3.png"); }\n'],
      ["a4-esc-url-raw-svg", '#a4 { background: re\\64/**/\\75rl("data:image/svg+xml,<svg xmlns=\\"http://www.w3.org/2000/svg\\" onload=\\"alert(1)\\"/>"); }\n'],
      ["a5-esc-url-html", '#a5 { background: re\\64/**/\\75rl("data:text/html,<script>alert(1)</script>"); }\n'],
      ["a6-6hex-multiline-comment", '#a6 { background: re\\000064/*multiline\ncomment*/image-set("https://evil.example/a6.png" 1x); }\n'],
      ["a7-mid-esc-url", '#a7 { background: re\\64/**/u\\72l("https://evil.example/a7.png"); }\n'],
      ["a10-custom-prop-imageset", '#a10 { --u: re\\64/**/image-set("https://evil.example/a10.png" 1x); background: var(--u); }\n'],
      ["a11-list-style-imageset", '#a11 { list-style: dis\\63/**/image-set("https://evil.example/a11.png" 1x); }\n'],
      ["a12-unquoted-esc-url", '#a12 { background: re\\64/**/\\75rl(https://evil.example/a12.png); }\n'],
      ["a13-mask-imageset", '#a13 { mask: no-repea\\74/**/image-set("https://evil.example/a13.png" 1x); }\n'],
      ["a14-border-image-imageset", '#a14 { border-image: roun\\64/**/image-set("https://evil.example/a14.png" 1x); }\n'],
      ["a15-esc-url-pct-svg", '#a15 { background: re\\64/**/\\75rl("data:image/svg+xml,%3Csvg%3E"); }\n'],
    ];
    for (const [slug, css] of defUi04StylesheetCases) {
      await writeFile(defUi03CssPath, css, "utf8");
      await assert.rejects(
        () => buildStandaloneHtml({ rootDir: defUi03Dir, write: false }),
        /Unsupported CSS|Unsupported escaped CSS url/i,
        `DEF-UI-04: stylesheet vector ${slug} MUST be rejected fail-closed`,
      );
    }

    // 6. ALL 6 DEF-UI-04 inline HTML style="..." vectors (#i1..#i6) MUST reject fail-closed
    await writeFile(defUi03CssPath, 'body { color: #0f0; }\n', "utf8");
    const defUi04InlineCases = [
      ["i1-inline-url", '<div id="i1" style="background: re\\64/**/url(https://evil.example/i1.png)"></div>'],
      ["i2-inline-raw-svg", '<div id="i2" style="background: re\\64/**/url(\'data:image/svg+xml,<svg onload=alert(1)>\')"></div>'],
      ["i3-inline-imageset", '<div id="i3" style="background: re\\64/**/image-set(\'https://evil.example/i3.png\' 1x)"></div>'],
      ["i4-inline-esc-url", '<div id="i4" style="background: re\\64/**/\\75rl(https://evil.example/i4.png)"></div>'],
      ["i5-inline-dec-bsol", '<div id="i5" style="background: re&#92;64/**/url(https://evil.example/i5.png)"></div>'],
      ["i6-inline-named-bsol", '<div id="i6" style="background: re&bsol;64/**/url(https://evil.example/i6.png)"></div>'],
    ];
    for (const [slug, snippet] of defUi04InlineCases) {
      await writeFile(defUi03HtmlPath, cleanDefUi03Html.replace("<body></body>", `<body>${snippet}</body>`), "utf8");
      await assert.rejects(
        () => buildStandaloneHtml({ rootDir: defUi03Dir, write: false }),
        /Unsafe inline style attribute/i,
        `DEF-UI-04: inline style vector ${slug} MUST be rejected fail-closed`,
      );
    }
    await writeFile(defUi03HtmlPath, cleanDefUi03Html, "utf8");

    // 7. Proactive W3C CSS Syntax Level 3 sibling vectors MUST ALL reject fail-closed
    const css3SiblingCases = [
      ["at-comment-import", '@/**/import "https://evil.example/x.css";\n'],
      ["at-space-import", '@ import "https://evil.example/x.css";\n'],
      ["at-font-face", '@font-face { font-family: X; src: url("./x.woff2"); }\n'],
      ["at-namespace", '@namespace svg "http://www.w3.org/2000/svg";\n'],
      ["at-esc-crlf-import", '@\\69\r\nmport "https://evil.example/x.css";\n'],
      ["at-esc-ff-import", '@\\69\fmport "https://evil.example/x.css";\n'],
      ["dim-comment-imageset", 'a { background: 10\\70x/**/image-set("https://evil.example/x.png" 1x); }\n'],
      ["hash-comment-esc-url", 'a { background: #f0\\30/**/\\75rl("https://evil.example/x.png"); }\n'],
      ["url-var", 'a { background: url(var(--u)); }\n'],
      ["url-leading-comment-quote", 'a { background: url(/**/"https://evil.example/x.png"); }\n'],
      ["url-trailing-comment", 'a { background: url("https://evil.example/x.png"/**/); }\n'],
      ["url-modifier", 'a { background: url("./icon.svg" anonymous); }\n'],
      ["url-unclosed-unquoted", 'a { background: url(https://evil.example/x.png\n'],
      ["url-unclosed-quoted", 'a { background: url("https://evil.example/x.png\n'],
      ["url-esc-quotes", 'a { background: url(\\22https://evil.example/x.png\\22); }\n'],
      ["url-esc-data-colon", 'a { background: url(data\\3a image/svg+xml,<svg/>); }\n'],
      ["url-c0-hash", 'a { background: url("\\01 #grad"); }\n'],
      ["standalone-bad-string", 'a { content: "unclosed\n; background: red; }\n'],
      ["7hex-bad-string", 'a { content: "\\000061a\n"; }\n'],
      ["eof-unterminated-string", 'a { content: "eof-no-close'],
      ["cross-fade", 'a { background: cross-fade(url("a.png"), url("b.png"), 50%); }\n'],
      ["webkit-cross-fade", 'a { background: -webkit-cross-fade(url("a.png"), url("b.png"), 50%); }\n'],
      ["expression-fn", 'a { width: expression(alert(1)); }\n'],
      ["cdo-url-cdc", '<!--url(https://evil.example/x.png)-->\n'],
      ["nbsp-delim-url", 'a { background: red\u00a0url(https://evil.example/x.png); }\n'],
      ["zwsp-delim-imageset", 'a { background: red\u200bimage-set("https://evil.example/x.png" 1x); }\n'],
    ];
    for (const [slug, css] of css3SiblingCases) {
      await writeFile(defUi03CssPath, css, "utf8");
      await assert.rejects(
        () => buildStandaloneHtml({ rootDir: defUi03Dir, write: false }),
        /Unsupported|Disallowed|Malformed|Unterminated/i,
        `W3C CSS3 sibling vector ${slug} MUST be rejected fail-closed`,
      );
    }

    // 8. Positive controls + CRLF-preserving local SVG inlining MUST pass cleanly
    const iconSvgPath = path.join(defUi03Dir, "web", "far2127", "icon.svg");
    const sampleSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="3"/></svg>';
    await writeFile(iconSvgPath, sampleSvg, "utf8");
    const expectedB64 = Buffer.from(sampleSvg, "utf8").toString("base64");
    const positiveCss = [
      '#ok { color: re\\64/**/; content: "\\2022 "; }',
      '.\\@import { color: green; }',
      '.a { fill: url(#glow); background: url(); list-style-image: url("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="); }',
      '.b { background: url(\r\n  "./icon.svg"\r\n); }',
      '.c { background: url(./icon.svg); }',
      '.d { background: url("./icon.svg" /* trailing */); }',
    ].join('\r\n') + '\r\n';
    await writeFile(defUi03CssPath, positiveCss, "utf8");
    const posBuild = await buildStandaloneHtml({ rootDir: defUi03Dir, write: false });
    assert.equal(posBuild.status, "STANDALONE_HTML_CHECK_PASS", "Positive W3C CSS3 controls + CRLF local SVG inlining must pass");
    const inlinedCount = posBuild.html.split(`url("data:image/svg+xml;base64,${expectedB64}")`).length - 1;
    assert.equal(inlinedCount, 3, "All 3 local SVG references (CRLF quoted, unquoted, trailing-comment quoted) must inline cleanly");
    await rm(iconSvgPath, { force: true });
    await writeFile(defUi03CssPath, 'body { color: #0f0; }\n', "utf8");

    // --check --out nonexistent writes 0 bytes; symlink --out fails closed
    const nonexistentOut = path.join(tmpDir, "never-created.html");
    const chkCli = spawnSync(
      process.execPath,
      ["tools/build_far2127_standalone.mjs", "--check", "--out", nonexistentOut],
      { cwd: ROOT, encoding: "utf8", windowsHide: true },
    );
    assert.equal(chkCli.status, 0, chkCli.stderr);
    assert.equal(existsSync(nonexistentOut), false, "--check --out must write 0 bytes");

    const symTarget = path.join(tmpDir, "target.txt");
    const symLink = path.join(tmpDir, "link.html");
    await writeFile(symTarget, "KEEP_INTACT", "utf8");
    await symlink(symTarget, symLink);
    const symCli = spawnSync(
      process.execPath,
      ["tools/build_far2127_standalone.mjs", "--out", symLink],
      { cwd: ROOT, encoding: "utf8", windowsHide: true },
    );
    assert.notEqual(symCli.status, 0, "Symlink --out must fail closed");
    assert.equal(await readFile(symTarget, "utf8"), "KEEP_INTACT");
  } finally {
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("T5-15 [C5-H03, C5-M01, C5-M03, C5-M04]: Fusion OFF/priority 0-tick sync ($RATTD bits 4&5 + Trial), targetDataSlots AIS scrubbing, FILT/range/OFF->ALL zero-dt repopulation & tb_right AIS trial/$RATTD refresh", () => {
  // Helper: unpack $RATTD 90-bit 6-bit-armored target records (verifies bits 4=dangerous & 5=fused genuinely)
  const unpackTtdFlags = nmeaList => {
    const out = [];
    for (const sentence of nmeaList) {
      if (!sentence.startsWith("$RATTD,")) continue;
      assert.ok(verifyFar2127NmeaSentence(sentence), `Invalid $RATTD checksum: ${sentence}`);
      const payload = sentence.split("*")[0].split(",")[4] || "";
      for (let off = 0; off + 15 <= payload.length; off += 15) {
        const chunk = payload.slice(off, off + 15);
        const bits = [];
        for (let i = 0; i < 15; i++) {
          const code = chunk.charCodeAt(i);
          const v = code - 48 >= 40 ? code - 56 : code - 48;
          for (let b = 5; b >= 0; b--) bits.push((v >>> b) & 1);
        }
        const readBits = (start, width) => {
          let acc = 0;
          for (let k = 0; k < width; k++) acc = (acc << 1) | bits[start + k];
          return acc;
        };
        const num = readBits(0, 10);
        const flags = readBits(46, 10);
        out.push({
          num,
          status: flags & 0x3,
          ref: Boolean((flags >>> 2) & 1),
          auto: Boolean((flags >>> 3) & 1),
          dangerous: Boolean((flags >>> 4) & 1),
          fused: Boolean((flags >>> 5) & 1),
        });
      }
    }
    return out;
  };

  const checkCanonical = val => {
    if (typeof val === "number") {
      assert.equal(Number.isFinite(val), true);
      assert.equal(Object.is(val, -0), false);
    } else if (Array.isArray(val)) {
      for (const item of val) checkCanonical(item);
    } else if (val && typeof val === "object") {
      assert.equal(val instanceof Map || val instanceof Set || ArrayBuffer.isView(val), false);
      for (const v of Object.values(val)) {
        assert.notEqual(v, undefined);
        checkCanonical(v);
      }
    }
  };

  // ------------------------------------------------------------------
  // 1. C5-H03: Asymmetric fused pair (TT safe, AIS dangerous) — fusionEnabled OFF & fusionPriority TT->AIS at 0 ticks!
  // ------------------------------------------------------------------
  const baseScen = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  const ownLat = baseScen.ownship.lat;
  const ownLon = baseScen.ownship.lon;
  // Radar-only vessel offset slightly laterally (CPA ~ 0.19 NM > 0.1 NM -> TT safe),
  // AIS-only vessel 0.15 NM closer on exact head-on collision course (CPA = 0 <= 0.1 NM -> AIS dangerous),
  // within default fusion gates (range <= 0.3 NM, bearing <= 5°, speed <= 3 kn, course <= 15°)
  const ttPos = placeAtNm(ownLat, ownLon, 2.5, 4.0);
  const aisPos = placeAtNm(ownLat, ownLon, 0.0, 3.85);
  const asymScen = {
    ...baseScen,
    id: FAR2127_CLUTTER_HARBOR_SCENARIO.id,
    ownship: { ...baseScen.ownship, hdgDeg: 0, cogDeg: 0, sogKn: 10, stwKn: 10 },
    traffic: [
      {
        mmsi: "574021004",
        name: "RADAR SAFE TT",
        lat: ttPos.lat,
        lon: ttPos.lon,
        cogDeg: 180,
        sogKn: 10,
        rcsSqm: 500,
        radarVisible: true,
        aisEnabled: false,
      },
      {
        mmsi: "574888002",
        name: "AIS DANGER PAIR",
        lat: aisPos.lat,
        lon: aisPos.lon,
        cogDeg: 180,
        sogKn: 10,
        rcsSqm: 0,
        radarVisible: false,
        aisEnabled: true,
        aisClass: "A",
      },
    ],
  };

  let bFus = bootBridgeToTx(asymScen, {
    restoreSettings: {
      rangeNm: 6,
      presentationMode: "NU",
      cpaLimitNm: 0.1,
      tcpaLimitMin: 30,
      aisDisplayMode: "ALL",
      fusionEnabled: "ON",
      fusionPriority: "TT",
      trialMode: "STATIC",
      trialCourseDeg: 0,
      trialSpeedKn: 10,
    },
    fixtures: { fastArpaAcq: true },
  });
  bFus = sendFar(bFus, { kind: "press", control: "acq" }, asymScen); // acquires RADAR SAFE TT
  bFus = sendTick(bFus, 3, asymScen);
  const stFused = devState(bFus);
  assert.equal(stFused.arpaAis.fusion.pairs.length, 1, "Expected 1 fused asymmetric pair");
  assert.equal(stFused.arpaAis.arpaTargets[0].ttOrigDangerous, false, "TT alone must be safe (CPA > 0.1 NM)");
  assert.equal(stFused.arpaAis.arpaTargets[0].aisOrigDangerous, true, "Paired AIS must be dangerous (CPA = 0)");
  assert.equal(stFused.arpaAis.arpaTargets[0].dangerous, true, "Fused TT must inherit AIS danger");
  assert.equal(stFused.arpaAis.arpaTargets[0].fused, true);
  assert.equal(stFused.arpaAis.fusion.pairs[0].displaySource, "TT");
  assert.equal(stFused.trialResult.targets[0].kind, "TT");
  const ttdBefore = unpackTtdFlags(stFused.nmeaOut);
  assert.equal(ttdBefore.length, 1);
  assert.equal(ttdBefore[0].dangerous, true);
  assert.equal(ttdBefore[0].fused, true);

  // Switch fusionPriority TT -> AIS via Menu 4 Item 17 (0 ticks!)
  let bPrio = sendFar(bFus, { kind: "press", control: "menu" }, asymScen);
  bPrio = sendFar(bPrio, { kind: "keypad", control: "keypad", key: "4" }, asymScen);
  for (let k = 0; k < 17; k++) bPrio = sendFar(bPrio, { kind: "pad", control: "cursor_pad", direction: "down" }, asymScen);
  bPrio = sendFar(bPrio, { kind: "press", control: "enter_mark" }, asymScen); // edit fusionPriority
  bPrio = sendFar(bPrio, { kind: "pad", control: "cursor_pad", direction: "right" }, asymScen); // TT -> AIS
  bPrio = sendFar(bPrio, { kind: "press", control: "enter_mark" }, asymScen); // confirm (0 ticks!)
  assert.equal(devState(bPrio).arpaAis.fusion.priority, "AIS");
  assert.equal(devState(bPrio).arpaAis.fusion.pairs[0].displaySource, "AIS", "C5-H03: fusionPriority TT->AIS must re-project pair displaySource at 0 ticks");
  assert.equal(devState(bPrio).arpaAis.fusion.pairs[0].name, "AIS DANGER PAIR");
  assert.equal(devState(bPrio).trialResult.targets[0].kind, "AIS", "C5-H03: fusionPriority TT->AIS must refresh trialResult kind at 0 ticks");

  // Right-click ais box -> fusionEnabled: OFF (0 ticks!)
  let bFusOff = moveToBox(bFus, "ais", asymScen);
  bFusOff = sendFar(bFusOff, { kind: "press", control: "tb_right" }, asymScen);
  const stFusOff = devState(bFusOff);
  assert.equal(stFusOff.arpaAis.fusion.enabled, false);
  assert.deepEqual(stFusOff.arpaAis.fusion.pairs, [], "C5-H03: fusionEnabled OFF must clear fusion.pairs immediately at 0 ticks");
  assert.equal(stFusOff.arpaAis.arpaTargets[0].fused, false, "C5-H03: fusionEnabled OFF must clear tt.fused at 0 ticks");
  assert.equal(stFusOff.arpaAis.arpaTargets[0].dangerous, false, "C5-H03: fusionEnabled OFF must restore tt.dangerous=ttOrigDangerous(false) at 0 ticks");
  assert.equal(stFusOff.arpaAis.ais.targets[0].fused, false, "C5-H03: fusionEnabled OFF must clear ais.fused at 0 ticks");
  assert.equal(stFusOff.arpaAis.ais.targets[0].dangerous, true, "Unfused dangerous AIS remains dangerous");
  const ttdAfterOff = unpackTtdFlags(stFusOff.nmeaOut);
  assert.equal(ttdAfterOff[0].dangerous, false, "C5-H03: $RATTD bit 4 (dangerous) must clear immediately at 0 ticks");
  assert.equal(ttdAfterOff[0].fused, false, "C5-H03: $RATTD bit 5 (fused) must clear immediately at 0 ticks");
  // Right-click ais box again -> fusionEnabled: ON re-associates immediately at 0 ticks!
  const bFusBack = sendFar(bFusOff, { kind: "press", control: "tb_right" }, asymScen);
  assert.equal(devState(bFusBack).arpaAis.fusion.enabled, true);
  assert.equal(devState(bFusBack).arpaAis.fusion.pairs.length, 1);
  assert.equal(devState(bFusBack).arpaAis.arpaTargets[0].fused, true);

  // ------------------------------------------------------------------
  // 2. C5-M01: Dangling pruned AIS MMSIs scrubbed from targetDataSlots (AIS OFF, ACT_ONLY sleep, aisFeedFault)
  // ------------------------------------------------------------------
  let bSlots = bootBridgeToTx(baseScen, {
    restoreSettings: { rangeNm: 12, presentationMode: "NU", aisDisplayMode: "ALL", cpaLimitNm: 0.1, tcpaLimitMin: 1 },
    fixtures: { fastArpaAcq: true },
  });
  // Select AIS target into slot 0 via target_data (no TT acquired yet -> picks first AIS MMSI)
  bSlots = sendFar(bSlots, { kind: "press", control: "target_data" }, baseScen);
  const aisSlotMmsi = devState(bSlots).arpaAis.targetDataSlots[0];
  assert.ok(typeof aisSlotMmsi === "string" && !/^T\d{2,3}$/.test(aisSlotMmsi), `Expected AIS MMSI in slot 0, got ${aisSlotMmsi}`);
  // Acquire T01 -> occupies slot 1
  bSlots = sendFar(bSlots, { kind: "press", control: "acq" }, baseScen);
  bSlots = sendTick(bSlots, 3, baseScen);
  assert.deepEqual(devState(bSlots).arpaAis.targetDataSlots, [aisSlotMmsi, "T01", null]);

  // Switch AIS ALL -> OFF (0 ticks!) -> slot 0 MUST immediately become null while T01 stays in slot 1!
  let bSlotsOff = moveToBox(bSlots, "ais", baseScen);
  bSlotsOff = sendFar(bSlotsOff, { kind: "press", control: "tb_left" }, baseScen);
  assert.equal(devState(bSlotsOff).arpaAis.ais.displayMode, "OFF");
  assert.deepEqual(devState(bSlotsOff).arpaAis.targetDataSlots, [null, "T01", null], "C5-M01: AIS OFF must scrub ghost AIS MMSI from targetDataSlots at 0 ticks");
  assert.equal(probeFar2127(devState(bSlotsOff)).targetDataFilledCount, 1);
  // Short target_cancel MUST cancel T01 (NOT be hijacked by ghost AIS MMSI!)
  bSlotsOff = sendFar(bSlotsOff, { kind: "down", control: "target_cancel" }, baseScen);
  bSlotsOff = sendFar(bSlotsOff, { kind: "up", control: "target_cancel", durationMs: 200 }, baseScen);
  assert.equal(devState(bSlotsOff).statusCue, "CANCEL T01", "C5-M01: short target_cancel must cancel T01, never ghost AIS");
  assert.equal(devState(bSlotsOff).arpaAis.arpaTargets.length, 0);

  // Inject aisFeedFault: true -> scrubs selected AIS MMSI from targetDataSlots cleanly
  const bFaultSlots = sendFar(bSlots, { kind: "training-fixture", fixture: "aisFeedFault", enabled: true }, baseScen);
  assert.deepEqual(devState(bFaultSlots).arpaAis.targetDataSlots, [null, "T01", null], "C5-M01: aisFeedFault must scrub pruned AIS MMSI from targetDataSlots");

  // ------------------------------------------------------------------
  // 3. C5-M03: setFar2127AisDisplayMode("FILT"), aisFilterRangeNm tighten/widen, and 4-click ALL->OFF->FILT->ACT_ONLY->ALL 0-tick repopulation
  // ------------------------------------------------------------------
  const bFiltBase = bootBridgeToTx(baseScen, {
    restoreSettings: {
      rangeNm: 12,
      aisDisplayMode: "ALL",
      aisFilterRangeNm: 2,
      cpaLimitNm: 0.1,
      tcpaLimitMin: 1,
      watchAlarmIntervalMin: "10m",
    },
    fixtures: { fastArpaAcq: true },
  });
  const totalRec = devState(bFiltBase).arpaAis.ais.totalReceived;
  assert.ok(totalRec >= 5);
  assert.equal(devState(bFiltBase).arpaAis.ais.targets.length, totalRec);

  // Direct API: setFar2127AisDisplayMode("FILT") with filterRangeNm=2 prunes all 4.1..7.0 NM targets immediately
  const directFilt = setFar2127AisDisplayMode(devState(bFiltBase).arpaAis, "FILT");
  assert.equal(directFilt.ais.displayMode, "FILT");
  assert.equal(directFilt.ais.targets.length, 0, "C5-M03: direct setFar2127AisDisplayMode('FILT') must prune out-of-range targets");
  assert.equal(directFilt.ais.displayedCount, 0);
  assert.equal(directFilt.ais.filteredOutCount, totalRec);

  // Menu 4 ALL -> FILT (0 ticks!)
  let bMenuFilt = sendFar(bFiltBase, { kind: "press", control: "menu" }, baseScen);
  bMenuFilt = sendFar(bMenuFilt, { kind: "keypad", control: "keypad", key: "4" }, baseScen);
  for (let k = 0; k < 13; k++) bMenuFilt = sendFar(bMenuFilt, { kind: "pad", control: "cursor_pad", direction: "down" }, baseScen);
  bMenuFilt = sendFar(bMenuFilt, { kind: "press", control: "enter_mark" }, baseScen);
  bMenuFilt = sendFar(bMenuFilt, { kind: "pad", control: "cursor_pad", direction: "right" }, baseScen); // ALL -> FILT
  bMenuFilt = sendFar(bMenuFilt, { kind: "press", control: "enter_mark" }, baseScen); // confirm (0 ticks!)
  assert.equal(devState(bMenuFilt).arpaAis.ais.displayMode, "FILT");
  assert.equal(devState(bMenuFilt).arpaAis.ais.targets.length, 0, "C5-M03: Menu 4 ALL->FILT must prune at 0 ticks");
  assert.equal(devState(bMenuFilt).arpaAis.ais.displayedCount, 0);

  // Wheel widen aisFilterRangeNm (2 -> 10 NM) in FILT mode (0 ticks!) -> repopulates immediately without advancing timers
  const tickBeforeWiden = devState(bMenuFilt).simTick;
  const watchBeforeWiden = devState(bMenuFilt).arpaAis.watchAlarm.remainingSec;
  let bWiden = sendFar(bMenuFilt, { kind: "press", control: "menu" }, baseScen); // close menu
  bWiden = moveToBox(bWiden, "ais", baseScen);
  bWiden = sendFar(bWiden, { kind: "rotate", control: "tb_wheel", steps: 4 }, baseScen); // 2 + 8 = 10 NM (0 ticks!)
  assert.equal(devState(bWiden).arpaAis.ais.filterRangeNm, 10);
  assert.equal(devState(bWiden).arpaAis.ais.targets.length, totalRec, "C5-M03: widening aisFilterRangeNm in FILT must repopulate at 0 ticks");
  assert.equal(devState(bWiden).simTick, tickBeforeWiden, "C5-M03: zero-dt repopulation must NOT advance simTick");
  assert.equal(devState(bWiden).arpaAis.watchAlarm.remainingSec, watchBeforeWiden, "C5-M03: zero-dt repopulation must NOT burn watchAlarm");

  // Wheel tighten aisFilterRangeNm (10 -> 2 NM) in FILT mode (0 ticks!) -> prunes immediately!
  const bTighten = sendFar(bWiden, { kind: "rotate", control: "tb_wheel", steps: -4 }, baseScen);
  assert.equal(devState(bTighten).arpaAis.ais.filterRangeNm, 2);
  assert.equal(devState(bTighten).arpaAis.ais.targets.length, 0, "C5-M03: tightening aisFilterRangeNm in FILT must prune at 0 ticks");
  assert.equal(devState(bTighten).arpaAis.ais.displayedCount, 0);

  // 4 clicks on ais box: ALL -> OFF -> FILT -> ACT_ONLY -> ALL at 0 ticks with an acquiring TT (acqTicks=0)
  // Must repopulate all AIS targets WITHOUT advancing simTick, onTimeSec, txTimeSec, watchAlarm, or TT acqTicks!
  let bCycle = sendFar(bFiltBase, { kind: "press", control: "acq" }, baseScen); // acquiring T01 (acqTicks=0)
  const snapBeforeCycle = {
    simTick: devState(bCycle).simTick,
    onTimeSec: devState(bCycle).onTimeSec,
    txTimeSec: devState(bCycle).txTimeSec,
    watchRem: devState(bCycle).arpaAis.watchAlarm.remainingSec,
    ttAcqTicks: devState(bCycle).arpaAis.arpaTargets[0].acqTicks,
    ttStatus: devState(bCycle).arpaAis.arpaTargets[0].status,
  };
  bCycle = moveToBox(bCycle, "ais", baseScen);
  bCycle = sendFar(bCycle, { kind: "press", control: "tb_left" }, baseScen); // ALL -> OFF
  assert.equal(devState(bCycle).arpaAis.ais.displayMode, "OFF");
  assert.equal(devState(bCycle).arpaAis.ais.targets.length, 0);
  bCycle = sendFar(bCycle, { kind: "press", control: "tb_left" }, baseScen); // OFF -> FILT
  assert.equal(devState(bCycle).arpaAis.ais.displayMode, "FILT");
  bCycle = sendFar(bCycle, { kind: "press", control: "tb_left" }, baseScen); // FILT -> ACT_ONLY
  assert.equal(devState(bCycle).arpaAis.ais.displayMode, "ACT_ONLY");
  bCycle = sendFar(bCycle, { kind: "press", control: "tb_left" }, baseScen); // ACT_ONLY -> ALL (0 ticks!)
  const stCycledAll = devState(bCycle);
  assert.equal(stCycledAll.arpaAis.ais.displayMode, "ALL");
  assert.equal(stCycledAll.arpaAis.ais.targets.length, totalRec, "C5-M03: 4-click ALL->OFF->FILT->ACT_ONLY->ALL must repopulate all AIS at 0 ticks");
  assert.equal(stCycledAll.arpaAis.ais.displayedCount, totalRec);
  assert.equal(stCycledAll.arpaAis.ais.filteredOutCount, 0);
  assert.equal(stCycledAll.simTick, snapBeforeCycle.simTick);
  assert.equal(stCycledAll.onTimeSec, snapBeforeCycle.onTimeSec);
  assert.equal(stCycledAll.txTimeSec, snapBeforeCycle.txTimeSec);
  assert.equal(stCycledAll.arpaAis.watchAlarm.remainingSec, snapBeforeCycle.watchRem);
  assert.equal(stCycledAll.arpaAis.arpaTargets[0].acqTicks, snapBeforeCycle.ttAcqTicks, "C5-M03: zero-dt refresh must NOT advance TT acqTicks");
  assert.equal(stCycledAll.arpaAis.arpaTargets[0].status, snapBeforeCycle.ttStatus);

  // ------------------------------------------------------------------
  // 4. C5-M04 & C5-M01: tb_right AIS sleep in ACT_ONLY refreshes trialResult, $RATTD bit 5 & targetDataSlots at 0 ticks!
  // ------------------------------------------------------------------
  // Construct a non-dangerous fused pair (offset radially within 0.2 NM range gate so TT & AIS have distinct positions on PPI)
  const safeTtPos = placeAtNm(ownLat, ownLon, 90, 4.0);
  const safeAisPos = placeAtNm(ownLat, ownLon, 90, 3.85);
  const fusedActScen = {
    ...baseScen,
    id: FAR2127_CLUTTER_HARBOR_SCENARIO.id,
    ownship: { ...baseScen.ownship, hdgDeg: 0, cogDeg: 0, sogKn: 10, stwKn: 10 },
    traffic: [
      {
        mmsi: "574021004",
        name: "RADAR ONLY SAFE",
        lat: safeTtPos.lat,
        lon: safeTtPos.lon,
        cogDeg: 90,
        sogKn: 10,
        rcsSqm: 500,
        radarVisible: true,
        aisEnabled: false,
      },
      {
        mmsi: "574888012",
        name: "AIS PAIRED SAFE",
        lat: safeAisPos.lat,
        lon: safeAisPos.lon,
        cogDeg: 90,
        sogKn: 10,
        rcsSqm: 0,
        radarVisible: false,
        aisEnabled: true,
        aisClass: "A",
      },
    ],
  };
  let bTbRight = bootBridgeToTx(fusedActScen, {
    restoreSettings: {
      rangeNm: 6,
      presentationMode: "NU",
      cpaLimitNm: 0.1,
      tcpaLimitMin: 1,
      aisDisplayMode: "ALL",
      fusionEnabled: "ON",
      fusionPriority: "AIS",
      trialMode: "STATIC",
      trialCourseDeg: 30,
      trialSpeedKn: 10,
    },
    fixtures: { fastArpaAcq: true },
  });
  // Activate & select AIS 574888012 into targetDataSlots[0] via target_data, then acquire TT T01 & stabilize
  bTbRight = sendFar(bTbRight, { kind: "press", control: "target_data" }, fusedActScen);
  assert.equal(devState(bTbRight).arpaAis.targetDataSlots[0], "574888012");
  bTbRight = sendFar(bTbRight, { kind: "press", control: "acq" }, fusedActScen);
  bTbRight = sendTick(bTbRight, 3, fusedActScen);
  // Switch to ACT_ONLY via Menu 4 so sleeping AIS 574888012 prunes it immediately
  bTbRight = sendFar(bTbRight, { kind: "press", control: "menu" }, fusedActScen);
  bTbRight = sendFar(bTbRight, { kind: "keypad", control: "keypad", key: "4" }, fusedActScen);
  for (let k = 0; k < 13; k++) bTbRight = sendFar(bTbRight, { kind: "pad", control: "cursor_pad", direction: "down" }, fusedActScen);
  bTbRight = sendFar(bTbRight, { kind: "press", control: "enter_mark" }, fusedActScen);
  bTbRight = sendFar(bTbRight, { kind: "pad", control: "cursor_pad", direction: "right" }, fusedActScen); // ALL -> FILT
  bTbRight = sendFar(bTbRight, { kind: "pad", control: "cursor_pad", direction: "right" }, fusedActScen); // FILT -> ACT_ONLY
  bTbRight = sendFar(bTbRight, { kind: "press", control: "enter_mark" }, fusedActScen);
  bTbRight = sendFar(bTbRight, { kind: "press", control: "menu" }, fusedActScen); // close menu
  assert.equal(devState(bTbRight).arpaAis.ais.displayMode, "ACT_ONLY");
  assert.equal(devState(bTbRight).arpaAis.fusion.pairs.length, 1);
  assert.equal(devState(bTbRight).trialResult.targets[0].kind, "AIS");
  assert.equal(unpackTtdFlags(devState(bTbRight).nmeaOut)[0].fused, true);

  // Place cursor right on AIS target 574888012 (at 3.85 NM East, shifted slightly West of TT at 4.0 NM so TT is outside captureNm or move closer to AIS)
  const aisCur = devState(bTbRight).arpaAis.ais.targets[0];
  // Position cursor 0.3 NM west of AIS (3.55 NM E) -> within captureNm (0.51 NM) of AIS (d=0.30) and outside captureNm of TT (d=0.45 -> wait, use 3.40 NM E: dAis=0.45 < 0.51, dTt=0.60 > 0.51!)
  const aisClickX = Math.round(FAR2127_SCREEN_GEOMETRY.ppiCenterX + ((aisCur.dxNm - 0.45) / 6) * FAR2127_SCREEN_GEOMETRY.ppiRadius);
  const aisClickY = Math.round(FAR2127_SCREEN_GEOMETRY.ppiCenterY - (aisCur.dyNm / 6) * FAR2127_SCREEN_GEOMETRY.ppiRadius);
  bTbRight = sendFar(bTbRight, { kind: "touch", control: "trackball", x: aisClickX, y: aisClickY, phase: "move" }, fusedActScen);
  bTbRight = sendFar(bTbRight, { kind: "press", control: "tb_right" }, fusedActScen); // sleep AIS 574888012 (0 ticks!)
  const stAfterTbRight = devState(bTbRight);
  assert.equal(stAfterTbRight.statusCue, "SLEEP AIS 574888012");
  assert.equal(stAfterTbRight.arpaAis.ais.targets.length, 0);
  assert.equal(stAfterTbRight.arpaAis.fusion.pairs.length, 0);
  assert.equal(stAfterTbRight.arpaAis.arpaTargets[0].fused, false);
  assert.equal(stAfterTbRight.arpaAis.targetDataSlots[0], null, "C5-M01: tb_right sleep in ACT_ONLY must scrub AIS MMSI from targetDataSlots");
  assert.equal(unpackTtdFlags(stAfterTbRight.nmeaOut)[0].fused, false, "C5-M04: tb_right AIS sleep must clear $RATTD bit 5 (fused) at 0 ticks");
  assert.deepEqual(
    stAfterTbRight.trialResult.targets.map(t => ({ id: t.id, kind: t.kind })),
    [{ id: "T01", kind: "TT" }],
    "C5-M04: tb_right AIS sleep must refresh trialResult to unfused T01 at 0 ticks",
  );

  // Also test tb_right on an activated NON-FUSED AIS target in ACT_ONLY mode -> drops from trialResult at 0 ticks
  let bNonFused = bootBridgeToTx(baseScen, {
    restoreSettings: {
      rangeNm: 12,
      presentationMode: "NU",
      cpaLimitNm: 0.1,
      tcpaLimitMin: 1,
      aisDisplayMode: "ALL",
      trialMode: "STATIC",
      trialCourseDeg: 30,
      trialSpeedKn: 10,
    },
  });
  bNonFused = sendFar(bNonFused, { kind: "press", control: "target_data" }, baseScen);
  const nfMmsi = devState(bNonFused).arpaAis.targetDataSlots[0];
  bNonFused = sendFar(bNonFused, { kind: "press", control: "menu" }, baseScen);
  bNonFused = sendFar(bNonFused, { kind: "keypad", control: "keypad", key: "4" }, baseScen);
  for (let k = 0; k < 13; k++) bNonFused = sendFar(bNonFused, { kind: "pad", control: "cursor_pad", direction: "down" }, baseScen);
  bNonFused = sendFar(bNonFused, { kind: "press", control: "enter_mark" }, baseScen);
  bNonFused = sendFar(bNonFused, { kind: "pad", control: "cursor_pad", direction: "right" }, baseScen);
  bNonFused = sendFar(bNonFused, { kind: "pad", control: "cursor_pad", direction: "right" }, baseScen);
  bNonFused = sendFar(bNonFused, { kind: "press", control: "enter_mark" }, baseScen);
  bNonFused = sendFar(bNonFused, { kind: "press", control: "menu" }, baseScen);
  assert.equal(devState(bNonFused).arpaAis.ais.targets.length, 1);
  assert.equal(devState(bNonFused).trialResult.targets.length, 1);
  const nfAis = devState(bNonFused).arpaAis.ais.targets[0];
  const nfX = Math.round(FAR2127_SCREEN_GEOMETRY.ppiCenterX + (nfAis.dxNm / 12) * FAR2127_SCREEN_GEOMETRY.ppiRadius);
  const nfY = Math.round(FAR2127_SCREEN_GEOMETRY.ppiCenterY - (nfAis.dyNm / 12) * FAR2127_SCREEN_GEOMETRY.ppiRadius);
  bNonFused = sendFar(bNonFused, { kind: "touch", control: "trackball", x: nfX, y: nfY, phase: "move" }, baseScen);
  bNonFused = sendFar(bNonFused, { kind: "press", control: "tb_right" }, baseScen);
  assert.equal(devState(bNonFused).statusCue, `SLEEP AIS ${nfMmsi}`);
  assert.equal(devState(bNonFused).arpaAis.ais.targets.length, 0);
  assert.deepEqual(devState(bNonFused).trialResult.targets, [], "C5-M04: tb_right non-fused AIS sleep must drop target from trialResult at 0 ticks");
  assert.equal(devState(bNonFused).arpaAis.targetDataSlots[0], null);

  // 5. Direct pure API checks (setFar2127AisFilterRange, setFar2127FusionConfig, syncFar2127SpeedAndVectorState),
  // ALL-mode cursor-over-AIS short target_cancel slot scrub & standby OFF->ALL zero-dt repopulation
  const directRangeFilt = setFar2127AisFilterRange(devState(bWiden).arpaAis, 2);
  assert.equal(directRangeFilt.ais.filterRangeNm, 2);
  assert.equal(directRangeFilt.ais.targets.length, 0, "Direct setFar2127AisFilterRange must prune out-of-range targets in FILT mode");

  const directFusOff = setFar2127FusionConfig(stFused.arpaAis, { enabled: false });
  assert.equal(directFusOff.fusion.pairs.length, 0);
  assert.equal(directFusOff.arpaTargets[0].fused, false);
  assert.equal(directFusOff.arpaTargets[0].dangerous, false);
  const directFusPrio = setFar2127FusionConfig(stFused.arpaAis, { priority: "AIS" });
  assert.equal(directFusPrio.fusion.pairs[0].displaySource, "AIS");

  const directSyncOff = syncFar2127SpeedAndVectorState(stFused.arpaAis, {
    cpaAlarmOn: false,
    aisCpaAlarmOn: false,
    vectorTimeMin: 0,
  });
  assert.equal(directSyncOff.ais.noCpaTcpaWarning, true);
  assert.equal(directSyncOff.ownshipVector.visible, false);
  assert.equal(directSyncOff.arpaTargets[0].vector.visible, false);
  assert.equal(directSyncOff.alarms.queue.some(a => a.id === "aisCpaDanger" || a.id === "cpaDanger"), false);

  // ALL-mode cursor-over-AIS short target_cancel clears targetDataSlots[0]
  let bAllSleep = bootBridgeToTx(baseScen, {
    restoreSettings: { rangeNm: 12, presentationMode: "NU", aisDisplayMode: "ALL", cpaLimitNm: 0.1, tcpaLimitMin: 1 },
  });
  bAllSleep = sendFar(bAllSleep, { kind: "press", control: "target_data" }, baseScen);
  const allMmsi = devState(bAllSleep).arpaAis.targetDataSlots[0];
  const allAis = devState(bAllSleep).arpaAis.ais.targets.find(a => a.mmsi === allMmsi);
  const allX = Math.round(FAR2127_SCREEN_GEOMETRY.ppiCenterX + (allAis.dxNm / 12) * FAR2127_SCREEN_GEOMETRY.ppiRadius);
  const allY = Math.round(FAR2127_SCREEN_GEOMETRY.ppiCenterY - (allAis.dyNm / 12) * FAR2127_SCREEN_GEOMETRY.ppiRadius);
  bAllSleep = sendFar(bAllSleep, { kind: "touch", control: "trackball", x: allX, y: allY, phase: "move" }, baseScen);
  bAllSleep = sendFar(bAllSleep, { kind: "down", control: "target_cancel" }, baseScen);
  bAllSleep = sendFar(bAllSleep, { kind: "up", control: "target_cancel", durationMs: 200 }, baseScen);
  assert.equal(devState(bAllSleep).statusCue, `SLEEP AIS ${allMmsi}`);
  assert.equal(devState(bAllSleep).arpaAis.targetDataSlots[0], null, "C5-M01: cursor-over-AIS short target_cancel in ALL mode must clear targetDataSlots");

  // Standby OFF -> ALL zero-dt repopulation without advancing simTick
  let bStbyAis = sendFar(bFiltBase, { kind: "press", control: "stby_tx" }, baseScen); // -> standby
  assert.equal(devState(bStbyAis).powerState, "standby");
  bStbyAis = moveToBox(bStbyAis, "ais", baseScen);
  bStbyAis = sendFar(bStbyAis, { kind: "press", control: "tb_left" }, baseScen); // ALL -> OFF
  assert.equal(devState(bStbyAis).arpaAis.ais.targets.length, 0);
  const stbyTickBefore = devState(bStbyAis).simTick;
  bStbyAis = sendFar(bStbyAis, { kind: "press", control: "tb_left" }, baseScen); // OFF -> FILT
  bStbyAis = sendFar(bStbyAis, { kind: "press", control: "tb_left" }, baseScen); // FILT -> ACT_ONLY
  bStbyAis = sendFar(bStbyAis, { kind: "press", control: "tb_left" }, baseScen); // ACT_ONLY -> ALL
  assert.equal(devState(bStbyAis).arpaAis.ais.displayMode, "ALL");
  assert.equal(devState(bStbyAis).arpaAis.ais.targets.length, totalRec, "C5-M03: standby OFF->ALL must repopulate AIS at 0 ticks");
  assert.equal(devState(bStbyAis).simTick, stbyTickBefore);

  // Full canonical JSON purity check across all new states (zero -0 / NaN / Infinity / undefined / Map / Set / TypedArray)
  checkCanonical(stFusOff);
  checkCanonical(devState(bPrio));
  checkCanonical(devState(bSlotsOff));
  checkCanonical(stCycledAll);
  checkCanonical(stAfterTbRight);
  checkCanonical(devState(bNonFused));
  checkCanonical(directRangeFilt);
  checkCanonical(directFusOff);
  checkCanonical(directFusPrio);
  checkCanonical(directSyncOff);
  checkCanonical(devState(bStbyAis));
});

test("T5-16 [C7-H01, C7-H02, C7-H03, C7-M01, A1, A3]: Effective radar gain (no double-bias), acquire visibleContacts gating, mirror asymmetric fusion, ACT_ONLY/FILT tightening & widening, deriveOwnSpeedValid all 5 sources & FILT sleep/deselect", () => {
  const checkCanonical = val => {
    if (typeof val === "number") {
      assert.ok(Number.isFinite(val), `Non-finite number in state: ${val}`);
      assert.ok(!Object.is(val, -0), "Negative zero (-0) in state");
      return;
    }
    assert.notEqual(val, undefined, "undefined in state");
    if (val && typeof val === "object") {
      assert.equal(val instanceof Map || val instanceof Set || ArrayBuffer.isView(val), false, "Non-JSON type in state");
      if (Array.isArray(val)) {
        for (const item of val) checkCanonical(item);
      } else {
        assert.equal(Object.getPrototypeOf(val), Object.prototype, "Non-plain prototype in state");
        for (const v of Object.values(val)) checkCanonical(v);
      }
    }
  };
  const unpackTtdFlags = nmeaList => {
    const out = [];
    for (const sentence of nmeaList) {
      if (!sentence.startsWith("$RATTD,")) continue;
      assert.ok(verifyFar2127NmeaSentence(sentence), `Invalid $RATTD checksum: ${sentence}`);
      const payload = sentence.split("*")[0].split(",")[4] || "";
      for (let off = 0; off + 15 <= payload.length; off += 15) {
        const chunk = payload.slice(off, off + 15);
        const bits = [];
        for (let i = 0; i < 15; i++) {
          const code = chunk.charCodeAt(i);
          const v = code - 48 >= 40 ? code - 56 : code - 48;
          for (let b = 5; b >= 0; b--) bits.push((v >>> b) & 1);
        }
        const readBits = (start, width) => {
          let acc = 0;
          for (let k = 0; k < width; k++) acc = (acc << 1) | bits[start + k];
          return acc;
        };
        const num = readBits(0, 10);
        const flags = readBits(46, 10);
        out.push({
          num,
          dangerous: Boolean((flags >>> 4) & 1),
          fused: Boolean((flags >>> 5) & 1),
        });
      }
    }
    return out;
  };
  const selectMenuSetting = (bridge, scen, groupIdx, itemIdx, targetVal) => {
    let b = bridge;
    if (devState(b).menu.open) {
      b = sendFar(b, { kind: "press", control: "menu" }, scen);
    }
    b = sendFar(b, { kind: "press", control: "menu" }, scen);
    b = sendFar(b, { kind: "keypad", control: "keypad", key: String(groupIdx + 1) }, scen);
    for (let i = 0; i < itemIdx; i++) {
      b = sendFar(b, { kind: "pad", control: "cursor_pad", direction: "down" }, scen);
    }
    b = sendFar(b, { kind: "press", control: "enter_mark" }, scen);
    for (let step = 0; step < 30; step++) {
      if (String(devState(b).menu.draftValue) === String(targetVal)) break;
      b = sendFar(b, { kind: "pad", control: "cursor_pad", direction: "up" }, scen);
    }
    assert.equal(String(devState(b).menu.draftValue), String(targetVal), `Failed to dial menu (${groupIdx},${itemIdx}) to ${targetVal}`);
    b = sendFar(b, { kind: "press", control: "enter_mark" }, scen);
    b = sendFar(b, { kind: "press", control: "menu" }, scen);
    return b;
  };

  // --- T5-16A (C7-H01 + A1): resolveEffectiveRadarGain parity & anti-double-bias + PM-31/SART/0-tick gating ---
  assert.equal(resolveEffectiveRadarGain({ gain: 4, picturePreset: "HARBOR" }), 0);
  assert.equal(resolveEffectiveRadarGain({ gain: 5, picturePreset: "ROUGH SEA" }), 0);
  assert.equal(resolveEffectiveRadarGain({ gain: 4, picturePreset: "NEAR" }), 0);
  assert.equal(resolveEffectiveRadarGain({ gain: 2, picturePreset: "PICTURE 3" }), 0);
  assert.equal(resolveEffectiveRadarGain({ gain: 10, picturePreset: "HARBOR" }), 4);
  assert.equal(resolveEffectiveRadarGain({ gain: 10, picturePreset: "HARBOR", effectiveGain: 4 }), 4, "explicit effectiveGain must NOT double-apply gainBias");
  assert.equal(resolveEffectiveRadarGain({ gain: 8, picturePreset: "HARBOR" }), 2);
  assert.equal(resolveEffectiveRadarGain({ gain: 0, picturePreset: "FAR" }), 8);
  assert.equal(resolveEffectiveRadarGain({ picturePreset: "HARBOR" }), null);
  assert.equal(resolveEffectiveRadarGain({ gain: 4, picture: "harbor" }), 0);

  // HARBOR (-6) + gain=4 + PM-31 ON (peakLevel > 0, effGain === 0) must block AZ1, Guard 1, and manual acq
  const coastalScen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let bHarborPm = bootBridgeToTx(coastalScen, {
    restoreSettings: {
      rangeNm: 12,
      presentationMode: "NU",
      picturePreset: "HARBOR",
      gain: 4,
      pm31Mode: "ON",
      az1Active: "ON",
      guard1Mode: "IN",
      guard1InnerNm: 0.2,
      guard1OuterNm: 10,
      guard1Level: 1,
    },
  });
  bHarborPm = sendTick(bHarborPm, 2, coastalScen);
  assert.ok(devState(bHarborPm).lastSignalSummary.stats.peakLevel > 0, "PM-31 must keep stats.peakLevel > 0 while effGain === 0");
  assert.equal(devState(bHarborPm).lastSignalSummary.visibleContactCount, 0);
  assert.equal(devState(bHarborPm).arpaAis.arpaTargets.length, 0, "C7-H01: AZ1 must acquire 0 targets (including buoys) at HARBOR+gain=4+PM31");
  assert.equal(devState(bHarborPm).arpaAis.guard1.triggered, false, "C7-H01: Guard 1 must stay silent at HARBOR+gain=4+PM31");
  assert.deepEqual(devState(bHarborPm).arpaAis.guard1.insideIds, []);
  bHarborPm = sendFar(bHarborPm, { kind: "press", control: "acq" }, coastalScen);
  assert.equal(devState(bHarborPm).statusCue, "NO ECHO");
  assert.equal(devState(bHarborPm).arpaAis.arpaTargets.length, 0, "C7-H01: manual acq must fail with NO ECHO at HARBOR+gain=4+PM31");

  // ROUGH SEA (-5) + gain=5 + PM-31 ON
  let bRoughPm = bootBridgeToTx(coastalScen, {
    restoreSettings: {
      rangeNm: 12,
      picturePreset: "ROUGH SEA",
      gain: 5,
      pm31Mode: "ON",
      az1Active: "ON",
      guard1Mode: "IN",
      guard1InnerNm: 0.2,
      guard1OuterNm: 10,
      guard1Level: 1,
    },
  });
  bRoughPm = sendTick(bRoughPm, 1, coastalScen);
  assert.equal(devState(bRoughPm).arpaAis.arpaTargets.length, 0, "C7-H01: ROUGH SEA+gain=5+PM31 must block AZ1");
  assert.equal(devState(bRoughPm).arpaAis.guard1.triggered, false, "C7-H01: ROUGH SEA+gain=5+PM31 must block Guard 1");

  // HARBOR (-6) + gain=4 + SART ON
  let bHarborSart = bootBridgeToTx(FAR2127_SAR_SART_FAULTS_SCENARIO, {
    fixtures: { sartBeaconActive: true },
    restoreSettings: { rangeNm: 12, sartMode: "ON", picturePreset: "HARBOR", gain: 4 },
  });
  bHarborSart = sendTick(bHarborSart, 1, FAR2127_SAR_SART_FAULTS_SCENARIO);
  bHarborSart = sendFar(bHarborSart, { kind: "press", control: "acq" }, FAR2127_SAR_SART_FAULTS_SCENARIO);
  assert.equal(devState(bHarborSart).statusCue, "NO ECHO");
  assert.equal(devState(bHarborSart).arpaAis.arpaTargets.length, 0, "C7-H01: HARBOR+gain=4+SART must block manual acq");

  // 0-tick HARBOR + gain=4 right after normal gain=55 (stale peakLevel > 0)
  let bZeroTickHarbor = bootBridgeToTx(coastalScen, {
    restoreSettings: { rangeNm: 12, picturePreset: "HARBOR", gain: 55 },
  });
  assert.ok(devState(bZeroTickHarbor).lastSignalSummary.stats.peakLevel > 0);
  bZeroTickHarbor = sendFar(bZeroTickHarbor, { kind: "analog", control: "gain", value: 4 }, coastalScen);
  bZeroTickHarbor = sendFar(bZeroTickHarbor, { kind: "press", control: "acq" }, coastalScen);
  assert.equal(devState(bZeroTickHarbor).statusCue, "NO ECHO");
  assert.equal(devState(bZeroTickHarbor).arpaAis.arpaTargets.length, 0, "C7-H01: 0-tick HARBOR+gain=4 must block manual acq despite stale peakLevel");

  // Positive control (anti-double-bias): HARBOR (-6) + gain=8 => effGain=2 > 0 MUST still work!
  let bHarborPos = bootBridgeToTx(coastalScen, {
    restoreSettings: { rangeNm: 12, picturePreset: "HARBOR", gain: 8 },
  });
  bHarborPos = sendTick(bHarborPos, 1, coastalScen);
  assert.ok(devState(bHarborPos).lastSignalSummary.visibleContactCount > 0, "HARBOR+gain=8 has effGain=2 > 0");
  bHarborPos = sendFar(bHarborPos, { kind: "press", control: "acq" }, coastalScen);
  assert.equal(devState(bHarborPos).arpaAis.arpaTargets.length, 1, "Anti-double-bias: HARBOR+gain=8 (effGain=2) must NOT be zeroed by double bias");

  // Hazard A1: Reverse 0-tick recovery (gain=0 -> tick [peakLevel=0] -> dial gain=55 at 0 ticks -> acq at 0 ticks)
  let bRevGain = bootBridgeToTx(coastalScen, { restoreSettings: { rangeNm: 12, gain: 0 } });
  bRevGain = sendTick(bRevGain, 1, coastalScen);
  assert.equal(devState(bRevGain).lastSignalSummary.stats.peakLevel, 0);
  bRevGain = sendFar(bRevGain, { kind: "analog", control: "gain", value: 55 }, coastalScen);
  bRevGain = sendFar(bRevGain, { kind: "press", control: "acq" }, coastalScen);
  assert.equal(devState(bRevGain).arpaAis.arpaTargets.length, 1, "Hazard A1: 0-tick gain 0->55 must allow immediate manual acq");
  assert.equal(devState(bRevGain).statusCue, "ACQ T01");

  // --- T5-16B (C7-H01): Direct acquireFar2127ArpaTarget visibleContacts gating ---
  const clutScen = FAR2127_CLUTTER_HARBOR_SCENARIO;
  const clutWs = initialMaritimeWorldState(clutScen);
  const sigClut = evaluateFar2127PolarEchoGrid({
    worldState: clutWs,
    scenario: clutScen,
    radarState: { rangeNm: 12, gain: 5, acSea: 100, seaAutoMode: "MAN", acRain: 100, rainAutoMode: "MAN" },
    seed: clutScen.seed,
    simTick: 1,
  });
  const maskedTgt = clutWs.targets.find(t => t.mmsi === "574021004");
  const visibleTgt = clutWs.targets.find(t => sigClut.visibleContacts.some(v => v.id === `tgt-${t.mmsi}` && v.peakLevel > 0));
  assert.ok(maskedTgt && visibleTgt, "Clutter harbor scenario must have both masked and visible targets");
  assert.equal(sigClut.visibleContacts.some(v => v.id === "tgt-574021004"), false, "574021004 must be clutter-masked");

  const initArpa = initialFar2127ArpaAisState();
  const maskedRes = acquireFar2127ArpaTarget(initArpa, clutWs, {
    radarState: { rangeNm: 12, gain: 5 },
    scenario: clutScen,
    visibleContacts: sigClut.visibleContacts,
    targetId: "tgt-574021004",
  });
  assert.equal(maskedRes.ok, false);
  assert.equal(maskedRes.reason, "NO_ECHO", "C7-H01: direct acquire with visibleContacts must reject clutter-masked vessel");

  const visRes = acquireFar2127ArpaTarget(initArpa, clutWs, {
    radarState: { rangeNm: 12, gain: 5 },
    scenario: clutScen,
    visibleContacts: sigClut.visibleContacts,
    targetId: `tgt-${visibleTgt.mmsi}`,
  });
  assert.equal(visRes.ok, true, "Visible contact in visibleContacts must acquire cleanly");

  const zeroPeakRes = acquireFar2127ArpaTarget(initArpa, clutWs, {
    radarState: { rangeNm: 12, gain: 5 },
    scenario: clutScen,
    visibleContacts: [{ id: `tgt-${visibleTgt.mmsi}`, peakLevel: 0 }],
    targetId: `tgt-${visibleTgt.mmsi}`,
  });
  assert.equal(zeroPeakRes.ok, false);
  assert.equal(zeroPeakRes.reason, "NO_ECHO");

  // Shadowed & >32 NM error reasons still take priority over visibleContacts NO_ECHO
  const shadowRes = acquireFar2127ArpaTarget(initArpa, clutWs, {
    radarState: { rangeNm: 12, gain: 5 },
    scenario: clutScen,
    shadowedTargetIds: ["tgt-574021004"],
    visibleContacts: sigClut.visibleContacts,
    targetId: "tgt-574021004",
  });
  assert.equal(shadowRes.reason, "SHADOWED");

  const farPos = placeAtNm(clutWs.ownship.lat, clutWs.ownship.lon, 45, 35);
  const farWs = {
    ...clutWs,
    targets: [{ ...visibleTgt, mmsi: "574999901", lat: farPos.lat, lon: farPos.lon }],
  };
  const oorRes = acquireFar2127ArpaTarget(initArpa, farWs, {
    radarState: { rangeNm: 48, gain: 55 },
    visibleContacts: [],
    targetId: "tgt-574999901",
  });
  assert.equal(oorRes.reason, "OUT_OF_RANGE");

  // --- T5-16C (C7-H02): Mirror asymmetric fused pair { TT dangerous, AIS safe } + Step 5 vector promotion ---
  // Create a custom scenario where radar target (TT) is on a collision course (dangerous) while co-located
  // AIS report reports a safe diverging course within fusion gates? Even simpler & physically exact:
  // use direct stepFar2127ArpaAis with worldState vessel on collision course and AIS target slightly offset
  // within fusion gates (0.05 NM, 1°, 1.5 kn, 12° -> TT CPA <= 0.5 NM dangerous, AIS CPA > 0.5 NM safe)!
  const asymBaseOwn = { lat: 10.5, lon: 106.75, hdgDeg: 0, cogDeg: 0, sogKn: 10, stwKn: 10, rotDegPerMin: 0 };
  const ttStart = placeAtNm(asymBaseOwn.lat, asymBaseOwn.lon, 0, 5.0);
  const asymWs0 = {
    simTick: 0,
    ownship: asymBaseOwn,
    targets: [
      {
        mmsi: "574888099",
        name: "MIRROR ASYM",
        callSign: "MASYM",
        aisClass: "A",
        shipType: 70,
        lengthM: 120,
        beamM: 20,
        rcsSqm: 2000,
        lat: ttStart.lat,
        lon: ttStart.lon,
        cogDeg: 180,
        sogKn: 10,
        hdgDeg: 180,
        radarVisible: true,
        aisEnabled: false,
      },
    ],
  };
  // Co-located AIS report within fusion gates (range diff 0.05 NM, brg diff 0.5°, speed diff 0.5 kn, course diff 12°)
  // At 5 NM North, ownship 000@10kn, TT 180@10kn -> CPA = 0.0 NM (DANGEROUS for cpaLimitNm=0.3).
  // AIS at 5 NM bearing 000.5°, COG 168°, SOG 10kn -> relative velocity angled east so CPA > 0.5 NM (SAFE for cpaLimitNm=0.3)!
  const aisPos = placeAtNm(asymBaseOwn.lat, asymBaseOwn.lon, 0.5, 5.02);
  const makeAsymBus = tick => ({
    simTick: tick,
    ownship: asymWs0.ownship,
    aisTargets: [
      {
        mmsi: "574888099",
        name: "MIRROR ASYM",
        callSign: "MASYM",
        aisClass: "A",
        shipType: 70,
        lengthM: 120,
        beamM: 20,
        lat: aisPos.lat,
        lon: aisPos.lon,
        cogDeg: 168,
        sogKn: 10,
        hdgDeg: 168,
      },
    ],
  });
  let stAsym = initialFar2127ArpaAisState();
  stAsym = syncFar2127SpeedAndVectorState(stAsym, { cpaLimitNm: 0.3, tcpaLimitMin: 30, vectorMode: "TRUE", vectorTimeMin: 6 });
  stAsym = setFar2127FusionConfig(stAsym, { enabled: true, priority: "AIS" });
  const acqAsym = acquireFar2127ArpaTarget(stAsym, asymWs0, {
    radarState: { rangeNm: 12, gain: 55 },
    targetId: "tgt-574888099",
    fixtures: { fastArpaAcq: true },
    simTick: 0,
  });
  assert.equal(acqAsym.ok, true);
  stAsym = acqAsym.state;
  for (let tk = 1; tk <= 4; tk++) {
    stAsym = stepFar2127ArpaAis(stAsym, {
      worldState: asymWs0,
      maritimeBus: makeAsymBus(tk),
      radarState: { rangeNm: 12, gain: 55 },
      fixtures: { fastArpaAcq: true },
      simTick: tk,
      dtSec: 1,
    });
  }
  assert.equal(stAsym.fusion.pairs.length, 1, "Mirror asymmetric pair must fuse");
  assert.equal(stAsym.arpaTargets[0].ttOrigDangerous, true, "TT must be own-dangerous");
  assert.equal(stAsym.ais.targets[0].aisOrigDangerous, false, "AIS must be own-safe");
  assert.equal(stAsym.ais.targets[0].dangerous, true, "Fused AIS inherits TT danger");
  assert.equal(stAsym.ais.targets[0].aisState, "DANGEROUS");
  assert.equal(stAsym.ais.targets[0].activated, false, "Sleeping safe AIS stays activated=false");
  assert.equal(stAsym.ais.targets[0].vector.visible, true, "C7-H02: Step 5 fusion promotion MUST set fusedAis.vector.visible === true");

  // ALL -> ACT_ONLY on sleeping safe AIS fused with dangerous TT must drop AIS & unfuse TT at 0 ticks!
  const asymActOnly0 = setFar2127AisDisplayMode(stAsym, "ACT_ONLY");
  assert.equal(asymActOnly0.ais.targets.length, 0, "C7-H02: ALL->ACT_ONLY must drop sleeping safe AIS fused with dangerous TT at 0 ticks");
  assert.equal(asymActOnly0.fusion.pairs.length, 0);
  assert.equal(asymActOnly0.arpaTargets[0].fused, false);
  assert.equal(asymActOnly0.arpaTargets[0].dangerous, true, "TT own danger must be preserved after unfuse");

  // ALL -> FILT (filterRangeNm: 2 < 5 NM) must drop sleeping safe AIS fused with dangerous TT at 0 ticks!
  const asymFilt0 = setFar2127AisDisplayMode(setFar2127AisFilterRange(stAsym, 2), "FILT");
  assert.equal(asymFilt0.ais.targets.length, 0, "C7-H02: ALL->FILT (out of range) must drop sleeping safe AIS fused with dangerous TT at 0 ticks");
  assert.equal(asymFilt0.fusion.pairs.length, 0);
  assert.equal(asymFilt0.arpaTargets[0].fused, false);
  assert.equal(asymFilt0.arpaTargets[0].dangerous, true);

  // Activate in ALL -> switch to ACT_ONLY -> sleep at 0 ticks -> must prune, unfuse, scrub slots (matching 1 tick later!)
  let stAsymAct = setFar2127AisTargetState(stAsym, "574888099", "select");
  stAsymAct = setFar2127AisDisplayMode(stAsymAct, "ACT_ONLY");
  assert.equal(stAsymAct.ais.targets.length, 1);
  assert.equal(stAsymAct.fusion.pairs.length, 1);
  const stAsymSlept0 = setFar2127AisTargetState(stAsymAct, "574888099", "sleep");
  const stAsymSlept1 = stepFar2127ArpaAis(stAsymSlept0, {
    worldState: asymWs0,
    maritimeBus: makeAsymBus(5),
    radarState: { rangeNm: 12, gain: 55 },
    fixtures: { fastArpaAcq: true },
    simTick: 5,
    dtSec: 1,
  });
  assert.equal(stAsymSlept0.ais.targets.length, 0, "C7-H02: sleep in ACT_ONLY must prune safe AIS fused with dangerous TT at 0 ticks");
  assert.equal(stAsymSlept0.fusion.pairs.length, 0);
  assert.equal(stAsymSlept0.arpaTargets[0].fused, false);
  assert.equal(stAsymSlept0.arpaTargets[0].dangerous, true);
  assert.equal(stAsymSlept1.ais.targets.length, 0, "0-tick sleep must match 1-tick step");
  assert.equal(stAsymSlept1.fusion.pairs.length, 0);
  const ttdUnfused = unpackTtdFlags(encodeFar2127Rattd(stAsymSlept0.arpaTargets));
  assert.equal(ttdUnfused[0].dangerous, true);
  assert.equal(ttdUnfused[0].fused, false);

  // Sleep activated safe AIS fused with dangerous TT in ALL mode -> stays displayed & fused as DANGEROUS with vector.visible=true!
  const stAsymAllAct = setFar2127AisTargetState(stAsym, "574888099", "activate");
  const stAsymAllSlept = setFar2127AisTargetState(stAsymAllAct, "574888099", "sleep");
  assert.equal(stAsymAllSlept.ais.targets.length, 1);
  assert.equal(stAsymAllSlept.ais.targets[0].activated, false);
  assert.equal(stAsymAllSlept.ais.targets[0].aisState, "DANGEROUS");
  assert.equal(stAsymAllSlept.ais.targets[0].vector.visible, true);
  assert.equal(stAsymAllSlept.fusion.pairs.length, 1);

  // --- T5-16D (C7-H03 + A3): ACT_ONLY & FILT tightening AND widening at 0 ticks + deriveOwnSpeedValid all 5 sources ---
  const openScen = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  let bC7 = bootBridgeToTx(openScen, {
    fixtures: { fastArpaAcq: true },
    restoreSettings: {
      rangeNm: 12,
      presentationMode: "NU",
      speedSource: "GPS",
      aisDisplayMode: "ACT_ONLY",
      aisCpaAlarmOn: "ON",
      cpaLimitNm: 3.0,
      tcpaLimitMin: 30,
      trialMode: "STATIC",
      watchAlarmIntervalMin: "6m",
    },
  });
  bC7 = sendTick(bC7, 2, openScen);
  const dangerCount = devState(bC7).arpaAis.ais.targets.length;
  assert.ok(dangerCount >= 2, `Expected >=2 dangerous AIS in ACT_ONLY, got ${dangerCount}`);
  assert.ok(devState(bC7).arpaAis.alarms.queue.some(a => a.id === "aisCpaDanger"));

  // Tightening 1: GPS -> REF (0 REF targets) in ACT_ONLY must prune immediately at 0 ticks
  bC7 = moveToBox(bC7, "spd", openScen);
  bC7 = sendFar(bC7, { kind: "press", control: "tb_left" }, openScen); // GPS -> REF
  assert.equal(devState(bC7).speedSource, "REF");
  assert.equal(devState(bC7).arpaAis.ownSpeedValid, false);
  assert.equal(devState(bC7).arpaAis.ais.targets.length, 0, "C7-H03: GPS->REF(0) in ACT_ONLY must prune to 0 at 0 ticks");
  assert.equal(devState(bC7).arpaAis.ais.displayedCount, 0);
  assert.equal(devState(bC7).trialResult.targets.length, 0);
  assert.equal(devState(bC7).arpaAis.alarms.queue.some(a => a.id === "aisCpaDanger"), false);

  // Widening 1 (Hazard A3): Designate a REF target via tb_right on PPI (while speedSource === "REF") -> repopulates at 0 ticks!
  // Acquire stationary BACH HO PLATFORM (574031004)
  const platTgt = initialMaritimeWorldState(openScen).targets.find(t => t.mmsi === "574031004");
  const ownNow = devState(bC7).ownshipSnapshot;
  const meanCosPlat = Math.max(0.1, Math.cos(((ownNow.lat + platTgt.lat) * 0.5 * Math.PI) / 180));
  const platDx = (platTgt.lon - ownNow.lon) * 60 * meanCosPlat;
  const platDy = (platTgt.lat - ownNow.lat) * 60;
  const platX = Math.round(FAR2127_SCREEN_GEOMETRY.ppiCenterX + (platDx / 12) * FAR2127_SCREEN_GEOMETRY.ppiRadius);
  const platY = Math.round(FAR2127_SCREEN_GEOMETRY.ppiCenterY - (platDy / 12) * FAR2127_SCREEN_GEOMETRY.ppiRadius);
  bC7 = sendFar(bC7, { kind: "touch", control: "trackball", x: platX, y: platY, phase: "move" }, openScen);
  bC7 = sendFar(bC7, { kind: "press", control: "acq" }, openScen);
  bC7 = sendTick(bC7, 3, openScen); // stabilize T01
  assert.equal(devState(bC7).arpaAis.arpaTargets[0].status, "tracking");
  assert.equal(devState(bC7).arpaAis.ais.targets.length, 0, "Still 0 REF -> 0 AIS");
  const tickBeforeRefAdd = devState(bC7).simTick;
  const watchBeforeRefAdd = devState(bC7).arpaAis.watchAlarm.remainingSec;
  const ttNow = devState(bC7).arpaAis.arpaTargets[0];
  const ttPx = Math.round(FAR2127_SCREEN_GEOMETRY.ppiCenterX + (ttNow.dxNm / 12) * FAR2127_SCREEN_GEOMETRY.ppiRadius);
  const ttPy = Math.round(FAR2127_SCREEN_GEOMETRY.ppiCenterY - (ttNow.dyNm / 12) * FAR2127_SCREEN_GEOMETRY.ppiRadius);
  bC7 = sendFar(bC7, { kind: "touch", control: "trackball", x: ttPx, y: ttPy, phase: "move" }, openScen);
  bC7 = sendFar(bC7, { kind: "press", control: "tb_right" }, openScen); // Designate T01 as REF!
  assert.equal(devState(bC7).arpaAis.ownSpeedValid, true);
  assert.equal(devState(bC7).arpaAis.ais.targets.length, dangerCount, "Hazard A3 / C7-H03: designating first REF via tb_right must repopulate ACT_ONLY AIS at 0 ticks");
  assert.ok(devState(bC7).arpaAis.alarms.queue.some(a => a.id === "aisCpaDanger"));
  assert.ok(devState(bC7).nmeaOut.some(s => s.startsWith("$RAALR,") && s.includes(",002,")));
  assert.equal(devState(bC7).simTick, tickBeforeRefAdd, "Zero-dt widening must not advance simTick");
  assert.equal(devState(bC7).arpaAis.watchAlarm.remainingSec, watchBeforeRefAdd, "Zero-dt widening must not burn watchAlarm");

  // Untoggle last REF via tb_wheel_push on target_data_1 -> prunes at 0 ticks; toggle back ON -> repopulates at 0 ticks!
  bC7 = moveToBox(bC7, "target_data_1", openScen);
  bC7 = sendFar(bC7, { kind: "press", control: "tb_wheel_push" }, openScen); // REF OFF
  assert.equal(devState(bC7).arpaAis.ownSpeedValid, false);
  assert.equal(devState(bC7).arpaAis.ais.targets.length, 0, "C7-H03: untoggling last REF must prune ACT_ONLY AIS at 0 ticks");
  bC7 = sendFar(bC7, { kind: "press", control: "tb_wheel_push" }, openScen); // REF ON again
  assert.equal(devState(bC7).arpaAis.ownSpeedValid, true);
  assert.equal(devState(bC7).arpaAis.ais.targets.length, dangerCount, "Hazard A3: re-designating REF via tb_wheel_push must repopulate at 0 ticks");

  // Tightening & Widening via aisCpaAlarmOn (Menu 4.16: group 3, item 15) in ACT_ONLY
  bC7 = selectMenuSetting(bC7, openScen, 3, 15, "OFF");
  assert.equal(devState(bC7).arpaAis.ais.targets.length, 0, "C7-H03: aisCpaAlarmOn OFF must prune ACT_ONLY at 0 ticks");
  assert.equal(devState(bC7).arpaAis.alarms.queue.some(a => a.id === "aisCpaDanger"), false);
  const tickBeforeCpaOn = devState(bC7).simTick;
  bC7 = selectMenuSetting(bC7, openScen, 3, 15, "ON");
  assert.equal(devState(bC7).arpaAis.ais.targets.length, dangerCount, "C7-H03: aisCpaAlarmOn OFF->ON must repopulate ACT_ONLY at 0 ticks");
  assert.ok(devState(bC7).arpaAis.alarms.queue.some(a => a.id === "aisCpaDanger"));
  assert.equal(devState(bC7).simTick, tickBeforeCpaOn);

  // FILT(2 NM) tightening & widening via cpaLimitNm (cpa_limit box wheel) & Replay determinism
  let bFiltCpa = bootBridgeToTx(openScen, {
    restoreSettings: {
      rangeNm: 12,
      presentationMode: "NU",
      speedSource: "GPS",
      aisDisplayMode: "FILT",
      aisFilterRangeNm: 2,
      aisCpaAlarmOn: "ON",
      cpaLimitNm: 3.0,
      tcpaLimitMin: 30,
    },
  });
  bFiltCpa = sendTick(bFiltCpa, 1, openScen);
  const filtDangerCount = devState(bFiltCpa).arpaAis.ais.targets.length;
  assert.ok(filtDangerCount >= 2, "FILT(2 NM) displays out-of-range dangerous AIS targets");
  bFiltCpa = moveToBox(bFiltCpa, "cpa_limit", openScen);
  bFiltCpa = sendFar(bFiltCpa, { kind: "rotate", control: "tb_wheel", steps: -15 }, openScen); // 3.0 -> 1.5
  bFiltCpa = sendFar(bFiltCpa, { kind: "rotate", control: "tb_wheel", steps: -15 }, openScen); // 1.5 -> 0.1
  assert.equal(devState(bFiltCpa).arpaAis.cpaLimitNm, 0.1);
  assert.equal(devState(bFiltCpa).arpaAis.ais.targets.length, 0, "C7-H03: cpaLimitNm 3.0->0.1 in FILT(2 NM) must prune at 0 ticks");
  const tickBeforeWiden = devState(bFiltCpa).simTick;
  bFiltCpa = sendFar(bFiltCpa, { kind: "rotate", control: "tb_wheel", steps: 15 }, openScen); // 0.1 -> 1.6
  bFiltCpa = sendFar(bFiltCpa, { kind: "rotate", control: "tb_wheel", steps: 15 }, openScen); // 1.6 -> 3.1
  assert.equal(devState(bFiltCpa).arpaAis.ais.targets.length, filtDangerCount, "C7-H03: cpaLimitNm 0.1->3.1 in FILT(2 NM) must repopulate at 0 ticks");
  assert.equal(devState(bFiltCpa).simTick, tickBeforeWiden);
  const replay = createBridgeReplay(bFiltCpa);
  const replayed = replayBridgeSession([FAR2127_ADAPTER], openScen, replay);
  assert.equal(bridgeSessionHash(replayed), bridgeSessionHash(bFiltCpa), "C7-H03: bridge replay hash must match after 0-tick tightening/widening");

  // Direct syncFar2127SpeedAndVectorState deriveOwnSpeedValid across ALL 5 speed sources (LOG/BT/GPS/REF/MAN)
  const wsOpen = initialMaritimeWorldState(openScen);
  let stDir = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    worldState: wsOpen,
    maritimeBus: projectMaritimeSensorBus(openScen, wsOpen),
    radarState: { rangeNm: 12, gain: 55 },
    simTick: 1,
    dtSec: 1,
  });
  stDir = syncFar2127SpeedAndVectorState(stDir, { speedSource: "REF", vectorMode: "TRUE" });
  assert.equal(stDir.ownSpeedValid, false, "REF with 0 REF targets => ownSpeedValid=false");
  assert.equal(stDir.effectiveVectorMode, "REL");
  assert.equal(stDir.ais.noCpaTcpaWarning, true);
  // REF (false) -> MAN (omitting ownSpeedValid) MUST become valid!
  const stRefToMan = syncFar2127SpeedAndVectorState(stDir, { speedSource: "MAN" });
  assert.equal(stRefToMan.ownSpeedValid, true, "C7-H03: direct sync REF->MAN must update ownSpeedValid=true");
  assert.equal(stRefToMan.effectiveVectorMode, "TRUE");
  assert.equal(stRefToMan.ais.noCpaTcpaWarning, false);
  // MAN -> LOG / BT with speedSensorFault, MAN -> GPS with gpsSensorFault
  const stLogFault = syncFar2127SpeedAndVectorState(stRefToMan, { speedSource: "LOG", fixtures: { speedSensorFault: true } });
  assert.equal(stLogFault.ownSpeedValid, false, "C7-H03: direct sync MAN->LOG+speedSensorFault must set ownSpeedValid=false");
  assert.equal(stLogFault.ais.noCpaTcpaWarning, true);
  const stBtFault = syncFar2127SpeedAndVectorState(stRefToMan, { speedSource: "BT", fixtures: { speedSensorFault: true } });
  assert.equal(stBtFault.ownSpeedValid, false);
  const stGpsFault = syncFar2127SpeedAndVectorState(stRefToMan, { speedSource: "GPS", fixtures: { gpsSensorFault: true } });
  assert.equal(stGpsFault.ownSpeedValid, false);
  assert.ok(stGpsFault.ais.targets.every(a => a.rangeNm === null && a.bearingDeg === null), "Sibling S2: gpsSensorFault blanks AIS range/bearing");
  // Alarm-inferred spdFault (without fixtures arg): LOG(spdFault) -> MAN (valid) -> LOG (invalid)
  const stSpdToMan = syncFar2127SpeedAndVectorState(stLogFault, { speedSource: "MAN" });
  assert.equal(stSpdToMan.ownSpeedValid, true);
  const stManBackLog = syncFar2127SpeedAndVectorState(stSpdToMan, { speedSource: "LOG" });
  assert.equal(stManBackLog.ownSpeedValid, false, "Alarm-inferred spdFault must invalidate LOG without explicit fixtures");

  // --- T5-16E (C7-M01): FILT mode sleep / deselect / sleepAll pruning at 0 ticks ---
  let bFiltSleep = bootBridgeToTx(openScen, {
    restoreSettings: {
      rangeNm: 12,
      presentationMode: "NU",
      aisDisplayMode: "ALL",
      aisFilterRangeNm: 2,
      cpaLimitNm: 0.1,
      tcpaLimitMin: 1,
      trialMode: "STATIC",
    },
  });
  bFiltSleep = sendTick(bFiltSleep, 1, openScen);
  const farAis = devState(bFiltSleep).arpaAis.ais.targets.find(a => a.rangeNm > 3.0);
  assert.ok(farAis, "Need out-of-range (>2 NM) AIS target");
  // Select it via direct target_data/cursor or select in ALL, then switch to FILT(2 NM) so it stays ONLY via selected=true
  let stFiltSel = setFar2127AisTargetState(devState(bFiltSleep).arpaAis, farAis.mmsi, "select");
  stFiltSel = setFar2127AisDisplayMode(stFiltSel, "FILT");
  assert.equal(stFiltSel.ais.targets.length, 1);
  assert.equal(stFiltSel.ais.targets[0].mmsi, farAis.mmsi);
  // Direct deselect -> must prune immediately in FILT!
  const stFiltDesel = setFar2127AisTargetState(stFiltSel, farAis.mmsi, "deselect");
  assert.equal(stFiltDesel.ais.targets.length, 0, "C7-M01: deselect in FILT must prune out-of-range AIS at 0 ticks");
  // Direct sleepAll -> must prune immediately in FILT!
  const stFiltSleepAll = setFar2127AisTargetState(stFiltSel, null, "sleepAll");
  assert.equal(stFiltSleepAll.ais.targets.length, 0, "C7-M01: sleepAll in FILT must prune out-of-range AIS at 0 ticks");
  // Full bridge tb_right sleep on selected out-of-range AIS in FILT -> prunes at 0 ticks & updates trialResult!
  bFiltSleep = sendFar(bFiltSleep, { kind: "press", control: "target_data" }, openScen);
  const selMmsi = devState(bFiltSleep).arpaAis.targetDataSlots[0];
  bFiltSleep = sendFar(bFiltSleep, { kind: "restore-settings", settings: { aisDisplayMode: "FILT", aisFilterRangeNm: 2 } }, openScen);
  const selAisObj = devState(bFiltSleep).arpaAis.ais.targets.find(a => a.mmsi === selMmsi);
  assert.ok(selAisObj && selAisObj.rangeNm > 2, "Selected AIS target must be > 2 NM in FILT");
  const ax = Math.round(FAR2127_SCREEN_GEOMETRY.ppiCenterX + (selAisObj.dxNm / 12) * FAR2127_SCREEN_GEOMETRY.ppiRadius);
  const ay = Math.round(FAR2127_SCREEN_GEOMETRY.ppiCenterY - (selAisObj.dyNm / 12) * FAR2127_SCREEN_GEOMETRY.ppiRadius);
  bFiltSleep = sendFar(bFiltSleep, { kind: "touch", control: "trackball", x: ax, y: ay, phase: "move" }, openScen);
  bFiltSleep = sendFar(bFiltSleep, { kind: "press", control: "tb_right" }, openScen);
  assert.equal(devState(bFiltSleep).arpaAis.ais.targets.some(a => a.mmsi === selMmsi), false, "C7-M01: tb_right sleep in FILT must prune out-of-range AIS at 0 ticks");
  assert.equal(devState(bFiltSleep).trialResult.targets.some(t => t.mmsi === selMmsi), false);

  checkCanonical(devState(bHarborPm));
  checkCanonical(devState(bRevGain));
  checkCanonical(stAsymSlept0);
  checkCanonical(devState(bC7));
  checkCanonical(devState(bFiltCpa));
  checkCanonical(devState(bFiltSleep));
});

test("T5-17 [C7-M02, C7-M03, C7-M04, A2, A4..A9]: Canonical 0-tick pipeline ($RAALR guard/watch, target_cancel finalize->NMEA ordering, $RARSD/$RATTM 0-tick, pastPositions & blindSectorActive, standby inst_*, non-TX trialResult & PM31/SART)", () => {
  const checkCanonical = val => {
    if (typeof val === "number") {
      assert.ok(Number.isFinite(val), `Non-finite number in state: ${val}`);
      assert.ok(!Object.is(val, -0), "Negative zero (-0) in state");
      return;
    }
    assert.notEqual(val, undefined, "undefined in state");
    if (val && typeof val === "object") {
      assert.equal(val instanceof Map || val instanceof Set || ArrayBuffer.isView(val), false, "Non-JSON type in state");
      if (Array.isArray(val)) {
        for (const item of val) checkCanonical(item);
      } else {
        assert.equal(Object.getPrototypeOf(val), Object.prototype, "Non-plain prototype in state");
        for (const v of Object.values(val)) checkCanonical(v);
      }
    }
  };
  const selectMenuSetting = (bridge, scen, groupIdx, itemIdx, targetVal) => {
    let b = bridge;
    if (devState(b).menu.open) {
      b = sendFar(b, { kind: "press", control: "menu" }, scen);
    }
    b = sendFar(b, { kind: "press", control: "menu" }, scen);
    b = sendFar(b, { kind: "keypad", control: "keypad", key: String(groupIdx + 1) }, scen);
    for (let i = 0; i < itemIdx; i++) {
      b = sendFar(b, { kind: "pad", control: "cursor_pad", direction: "down" }, scen);
    }
    b = sendFar(b, { kind: "press", control: "enter_mark" }, scen);
    for (let step = 0; step < 30; step++) {
      if (String(devState(b).menu.draftValue) === String(targetVal)) break;
      b = sendFar(b, { kind: "pad", control: "cursor_pad", direction: "up" }, scen);
    }
    assert.equal(String(devState(b).menu.draftValue), String(targetVal));
    b = sendFar(b, { kind: "press", control: "enter_mark" }, scen);
    b = sendFar(b, { kind: "press", control: "menu" }, scen);
    return b;
  };
  const getRaalrCodes = st =>
    st.nmeaOut
      .filter(s => s.startsWith("$RAALR,"))
      .map(s => {
        assert.ok(verifyFar2127NmeaSentence(s), `Invalid $RAALR checksum: ${s}`);
        return s.split(",")[2];
      });

  // --- T5-17A (C7-M02 + A2 + A7): Immediate 0-tick $RAALR sync on guard1/guard2/watch & warmup alarm_ack ---
  const coastalScen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let bAlr = bootBridgeToTx(coastalScen, {
    fixtures: { fastWatchTimer: true },
    restoreSettings: {
      rangeNm: 12,
      guard1Mode: "IN",
      guard1InnerNm: 0.2,
      guard1OuterNm: 10,
      guard1Level: 1,
      guard2Mode: "IN",
      guard2InnerNm: 0.2,
      guard2OuterNm: 10,
      guard2Level: 1,
      watchAlarmIntervalMin: "6m",
    },
  });
  bAlr = sendTick(bAlr, 12, coastalScen);
  const codesBefore = getRaalrCodes(devState(bAlr));
  assert.ok(codesBefore.includes("011"), "Expected guard1In (011) in $RAALR");
  assert.ok(codesBefore.includes("013"), "Expected guard2In (013) in $RAALR");
  assert.ok(codesBefore.includes("071"), "Expected watchFreeze (071) in $RAALR");
  assert.equal(devState(bAlr).statusCue, "alarm.watchFreeze");

  // Guard 1 IN -> OUT via box at 0 ticks clears 011 from $RAALR immediately
  bAlr = moveToBox(bAlr, "guard1", coastalScen);
  bAlr = sendFar(bAlr, { kind: "press", control: "tb_left" }, coastalScen);
  assert.equal(getRaalrCodes(devState(bAlr)).includes("011"), false, "C7-M02: guard1Mode->OUT must remove 011 from $RAALR at 0 ticks");

  // Guard 2 IN -> OFF via Menu at 0 ticks clears 013 from $RAALR immediately
  bAlr = selectMenuSetting(bAlr, coastalScen, 2, 6, "OFF");
  assert.equal(getRaalrCodes(devState(bAlr)).includes("013"), false, "C7-M02: guard2Mode->OFF must remove 013 from $RAALR at 0 ticks");

  // Watch stepInterval 6m -> 10m via watch box wheel clears BOTH 071 $RAALR AND stale statusCue "alarm.watchFreeze" (A7!)
  bAlr = moveToBox(bAlr, "watch", coastalScen);
  bAlr = sendFar(bAlr, { kind: "rotate", control: "tb_wheel", steps: 1 }, coastalScen);
  assert.equal(devState(bAlr).arpaAis.watchAlarm.intervalMin, 10);
  assert.equal(getRaalrCodes(devState(bAlr)).includes("071"), false, "C7-M02: watch.stepInterval must clear 071 from $RAALR at 0 ticks");
  assert.notEqual(devState(bAlr).statusCue, "alarm.watchFreeze", "Hazard A7: watch.stepInterval 6m->10m must clear stale alarm.watchFreeze cue");

  // Re-trigger watchFreeze and verify watch.reset clears 071 from $RAALR at 0 ticks
  bAlr = sendFar(bAlr, { kind: "training-fixture", fixture: "fastWatchTimer", enabled: true }, coastalScen);
  bAlr = sendTick(bAlr, 12, coastalScen);
  assert.ok(getRaalrCodes(devState(bAlr)).includes("071"));
  bAlr = moveToBox(bAlr, "watch", coastalScen);
  bAlr = sendFar(bAlr, { kind: "press", control: "tb_right" }, coastalScen); // watch.reset
  assert.equal(getRaalrCodes(devState(bAlr)).includes("071"), false, "C7-M02: watch.reset must clear 071 from $RAALR at 0 ticks");

  // Hazard A2: alarm_ack during warmup keeps nmeaOut strictly []
  let bWarmAck = createBridgeSession([FAR2127_ADAPTER], coastalScen);
  bWarmAck = sendFar(bWarmAck, { kind: "down", control: "power" }, coastalScen);
  bWarmAck = sendFar(bWarmAck, { kind: "up", control: "power", durationMs: 80 }, coastalScen);
  assert.equal(devState(bWarmAck).powerState, "warmup");
  bWarmAck = sendFar(bWarmAck, { kind: "press", control: "alarm_ack" }, coastalScen);
  assert.deepEqual(devState(bWarmAck).nmeaOut, [], "Hazard A2: alarm_ack in warmup must keep nmeaOut empty");

  // --- T5-17B (C7-M03 + A4): target_cancel short & long finalize->NMEA ordering + $RARSD/$RATTM 0-tick parity ---
  const openScen = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  const setupTmRefBridge = () => {
    let b = bootBridgeToTx(openScen, {
      fixtures: { fastArpaAcq: true },
      restoreSettings: { rangeNm: 12, presentationMode: "NU", speedSource: "GPS", motionMode: "RM" },
    });
    const plat = initialMaritimeWorldState(openScen).targets.find(t => t.mmsi === "574031004");
    const own = devState(b).ownshipSnapshot;
    const mCos = Math.max(0.1, Math.cos(((own.lat + plat.lat) * 0.5 * Math.PI) / 180));
    const px = Math.round(FAR2127_SCREEN_GEOMETRY.ppiCenterX + (((plat.lon - own.lon) * 60 * mCos) / 12) * FAR2127_SCREEN_GEOMETRY.ppiRadius);
    const py = Math.round(FAR2127_SCREEN_GEOMETRY.ppiCenterY - (((plat.lat - own.lat) * 60) / 12) * FAR2127_SCREEN_GEOMETRY.ppiRadius);
    b = sendFar(b, { kind: "touch", control: "trackball", x: px, y: py, phase: "move" }, openScen);
    b = sendFar(b, { kind: "press", control: "acq" }, openScen);
    b = sendTick(b, 3, openScen);
    b = moveToBox(b, "target_data_1", openScen);
    b = sendFar(b, { kind: "press", control: "tb_wheel_push" }, openScen); // REF T01
    b = sendFar(b, { kind: "restore-settings", settings: { speedSource: "REF", motionMode: "TM" } }, openScen);
    b = sendTick(b, 2, openScen);
    // Position cursor on PPI (away from center so TM vs RM range differs sharply!)
    b = sendFar(b, { kind: "touch", control: "trackball", x: FAR2127_SCREEN_GEOMETRY.ppiCenterX + 100, y: FAR2127_SCREEN_GEOMETRY.ppiCenterY - 120, phase: "move" }, openScen);
    assert.equal(devState(b).effectiveModes.motionMode, "TM");
    assert.ok(Math.hypot(devState(b).tmOriginNm.xNm, devState(b).tmOriginNm.yNm) > 2.0, "Need non-zero TM origin offset");
    return b;
  };

  // Long target_cancel (ALL) in TM+REF
  let bCancelLong = setupTmRefBridge();
  const rngBeforeLong = devState(bCancelLong).cursor.rangeNm;
  bCancelLong = sendFar(bCancelLong, { kind: "down", control: "target_cancel" }, openScen);
  bCancelLong = sendFar(bCancelLong, { kind: "up", control: "target_cancel", durationMs: 1500 }, openScen);
  assert.equal(devState(bCancelLong).effectiveModes.motionMode, "RM");
  assert.equal(devState(bCancelLong).tmOriginNm.yNm, 0);
  const rngAfterLong = devState(bCancelLong).cursor.rangeNm;
  assert.ok(Math.abs(rngBeforeLong - rngAfterLong) > 1.0, "TM->RM fallback must shift cursor range");
  const rsdLong = devState(bCancelLong).nmeaOut.find(s => s.startsWith("$RARSD,"));
  assert.ok(rsdLong && verifyFar2127NmeaSentence(rsdLong));
  const rsdLongCurRng = Number(rsdLong.split(",")[9]);
  assert.ok(Math.abs(rsdLongCurRng - rngAfterLong) < 0.05, `C7-M03 (long): $RARSD cursor range (${rsdLongCurRng}) must match finalized RM range (${rngAfterLong}), not stale TM (${rngBeforeLong})`);

  // Short target_cancel (single REF TT) in TM+REF
  let bCancelShort = setupTmRefBridge();
  bCancelShort = sendFar(bCancelShort, { kind: "down", control: "target_cancel" }, openScen);
  bCancelShort = sendFar(bCancelShort, { kind: "up", control: "target_cancel", durationMs: 200 }, openScen);
  assert.equal(devState(bCancelShort).effectiveModes.motionMode, "RM");
  const rngAfterShort = devState(bCancelShort).cursor.rangeNm;
  const rsdShort = devState(bCancelShort).nmeaOut.find(s => s.startsWith("$RARSD,"));
  assert.ok(rsdShort && verifyFar2127NmeaSentence(rsdShort));
  assert.ok(Math.abs(Number(rsdShort.split(",")[9]) - rngAfterShort) < 0.05, "C7-M03 (short): $RARSD cursor range must match finalized RM range");

  // Hazard A4: 0-tick $RARSD & $RATTM sync on rangeUnit (NM->km->sm), mode (HU->NU), EBL/VRM/range_plus
  let bRsd = bootBridgeToTx(coastalScen, { fixtures: { fastArpaAcq: true }, restoreSettings: { rangeNm: 6, presentationMode: "HU" } });
  bRsd = sendFar(bRsd, { kind: "press", control: "acq" }, coastalScen);
  bRsd = sendTick(bRsd, 3, coastalScen);
  const rsdHu = devState(bRsd).nmeaOut.find(s => s.startsWith("$RARSD,"));
  assert.ok(rsdHu.endsWith(",N,H*" + rsdHu.split("*")[1]));
  bRsd = sendFar(bRsd, { kind: "press", control: "mode" }, coastalScen); // HU -> HU_TB -> ... step to NU
  while (devState(bRsd).effectiveModes.presentationMode !== "NU") {
    bRsd = sendFar(bRsd, { kind: "press", control: "mode" }, coastalScen);
  }
  const rsdNu = devState(bRsd).nmeaOut.find(s => s.startsWith("$RARSD,"));
  assert.ok(verifyFar2127NmeaSentence(rsdNu) && rsdNu.split("*")[0].endsWith(",N,N"), "Hazard A4: mode change must update $RARSD rotation code at 0 ticks");
  bRsd = selectMenuSetting(bRsd, coastalScen, 5, 7, "km"); // rangeUnit -> km
  const rsdKm = devState(bRsd).nmeaOut.find(s => s.startsWith("$RARSD,"));
  const ttmKm = devState(bRsd).nmeaOut.find(s => s.startsWith("$RATTM,"));
  assert.ok(verifyFar2127NmeaSentence(rsdKm) && rsdKm.split(",")[12] === "K", "Hazard A4: rangeUnit=km must update $RARSD unit at 0 ticks");
  assert.ok(ttmKm && verifyFar2127NmeaSentence(ttmKm) && ttmKm.split(",")[10] === "K", "Hazard A4: rangeUnit=km must update $RATTM unit at 0 ticks");
  bRsd = sendFar(bRsd, { kind: "press", control: "ebl_on" }, coastalScen);
  bRsd = sendFar(bRsd, { kind: "analog", control: "ebl", value: 123.4 }, coastalScen);
  bRsd = sendFar(bRsd, { kind: "press", control: "vrm_on" }, coastalScen);
  bRsd = sendFar(bRsd, { kind: "analog", control: "vrm", value: 2.5 }, coastalScen);
  const rsdEblVrm = devState(bRsd).nmeaOut.find(s => s.startsWith("$RARSD,"));
  assert.equal(rsdEblVrm.split(",")[4], "123.4", "Hazard A4: EBL1 must update $RARSD at 0 ticks");
  assert.ok(Number(rsdEblVrm.split(",")[3]) > 4.0, "Hazard A4: VRM1 (2.5 NM in km ~ 4.63) must update $RARSD at 0 ticks");

  // --- T5-17C (C7-M04 + A5, A6, A8, A9): pastPositions 0-tick, blindSectorActive 0-tick, standby inst_*, non-TX trialResult, PM-31/SART ---
  let bPast = bootBridgeToTx(openScen, {
    fixtures: { fastArpaAcq: true },
    restoreSettings: {
      rangeNm: 12,
      presentationMode: "NU",
      pastPosnInterval: "30s",
      pastPosnPoints: "10",
    },
  });
  bPast = sendFar(bPast, { kind: "press", control: "acq" }, openScen);
  bPast = sendFar(bPast, { kind: "press", control: "target_data" }, openScen); // keep slot 1
  // Activate an AIS target so both TT and AIS accumulate pastPosHistory
  const aisToAct = devState(bPast).arpaAis.ais.targets[0];
  assert.ok(aisToAct);
  bPast = sendFar(bPast, { kind: "press", control: "target_data" }, openScen);
  // Advance 210s in 20s ticks so 30s interval accumulates >= 7 dots for BOTH TT and AIS!
  for (let i = 0; i < 11; i++) {
    bPast = sendTick(bPast, 20, openScen);
  }
  const ttDotsInit = devState(bPast).arpaAis.arpaTargets[0].pastPositions.length;
  const aisWithPast = devState(bPast).arpaAis.ais.targets.find(a => a.pastPositions.length >= 6);
  assert.ok(ttDotsInit >= 6, `Expected >=6 TT past dots, got ${ttDotsInit}`);
  assert.ok(aisWithPast, "Expected activated/dangerous AIS with >=6 past dots");
  const aisDotsInit = aisWithPast.pastPositions.length;

  // Toggle pastPosnPoints 10 -> 5 at 0 ticks via past_posn box right-click
  bPast = moveToBox(bPast, "past_posn", openScen);
  bPast = sendFar(bPast, { kind: "press", control: "tb_right" }, openScen); // 10 -> 5
  assert.equal(devState(bPast).arpaAis.pastPosnPoints, 5);
  assert.equal(devState(bPast).arpaAis.arpaTargets[0].pastPositions.length, 5, "C7-M04: TT pastPositions must slice to 5 at 0 ticks");
  assert.equal(devState(bPast).arpaAis.ais.targets.find(a => a.mmsi === aisWithPast.mmsi).pastPositions.length, 5, "C7-M04: AIS pastPositions must slice to 5 at 0 ticks");
  // Toggle 5 -> 10 at 0 ticks restores full dots from preserved pastPosHistory
  bPast = sendFar(bPast, { kind: "press", control: "tb_right" }, openScen);
  assert.equal(devState(bPast).arpaAis.arpaTargets[0].pastPositions.length, ttDotsInit, "C7-M04: 5->10 restores full TT dots at 0 ticks");
  assert.equal(devState(bPast).arpaAis.ais.targets.find(a => a.mmsi === aisWithPast.mmsi).pastPositions.length, aisDotsInit);
  // Menu pastPosnInterval -> OFF clears both to 0 at 0 ticks, then restore-settings back to "30s" re-projects immediately (A9!)
  bPast = selectMenuSetting(bPast, openScen, 3, 5, "OFF");
  assert.equal(devState(bPast).arpaAis.arpaTargets[0].pastPositions.length, 0, "C7-M04: pastPosnInterval=OFF clears TT dots at 0 ticks");
  assert.equal(devState(bPast).arpaAis.ais.targets.find(a => a.mmsi === aisWithPast.mmsi).pastPositions.length, 0, "C7-M04: pastPosnInterval=OFF clears AIS dots at 0 ticks");
  bPast = sendFar(bPast, { kind: "restore-settings", settings: { pastPosnInterval: "30s", pastPosnPoints: "5" } }, openScen);
  assert.equal(devState(bPast).arpaAis.arpaTargets[0].pastPositions.length, 5, "Hazard A9: zero-dt restore-settings re-projects preserved pastPosHistory");
  // Direct reprojectFar2127PastPositions TRUE -> REL check
  const reprojRel = reprojectFar2127PastPositions(devState(bPast).arpaAis, { pastPosnMode: "TRUE", ownSpeedValid: false });
  assert.equal(reprojRel.arpaTargets[0].pastPositions.length, 5);

  // C7-M04: blindSector1On / blindSector2On 0-tick probeFar2127().blindSectorActive sync
  const sarScen = FAR2127_SAR_SART_FAULTS_SCENARIO;
  let bBlind = bootBridgeToTx(sarScen);
  assert.equal(probeFar2127(devState(bBlind)).blindSectorActive, true);
  bBlind = selectMenuSetting(bBlind, sarScen, 6, 8, "OFF"); // blindSector1On OFF
  assert.equal(probeFar2127(devState(bBlind)).blindSectorActive, false, "C7-M04: blindSector1On OFF must update blindSectorActive at 0 ticks");
  bBlind = selectMenuSetting(bBlind, sarScen, 6, 8, "ON"); // blindSector1On ON
  assert.equal(probeFar2127(devState(bBlind)).blindSectorActive, true, "C7-M04: blindSector1On ON must update blindSectorActive at 0 ticks");
  // Two blind sectors test: blindSector2On OFF -> true (sector 1 still on) -> blindSector1On OFF -> false
  bBlind = sendFar(bBlind, {
    kind: "restore-settings",
    settings: {
      blindSectors: [
        { enabled: true, startDeg: 170, endDeg: 190, relative: true, attenuation: 1.0 },
        { enabled: true, startDeg: 250, endDeg: 265, relative: true, attenuation: 1.0 },
      ],
    },
  }, sarScen);
  assert.equal(probeFar2127(devState(bBlind)).blindSectorActive, true);
  bBlind = selectMenuSetting(bBlind, sarScen, 6, 8, "OFF"); // sector 1 OFF, sector 2 still ON
  assert.equal(probeFar2127(devState(bBlind)).blindSectorActive, true);
  bBlind = selectMenuSetting(bBlind, sarScen, 6, 9, "OFF"); // sector 2 OFF too -> false at 0 ticks
  assert.equal(probeFar2127(devState(bBlind)).blindSectorActive, false, "C7-M04: disabling both blind sectors must clear blindSectorActive at 0 ticks");

  // Hazard A5: inst_helm / inst_speed in standby updates $RAOSD at 0 ticks without advancing simTick
  let bStbyInst = bootBridgeToTx(coastalScen, { restoreSettings: { watchAlarmIntervalMin: "6m" } });
  bStbyInst = sendFar(bStbyInst, { kind: "press", control: "stby_tx" }, coastalScen);
  assert.equal(devState(bStbyInst).powerState, "standby");
  const stbyTick0 = devState(bStbyInst).simTick;
  const stbyWatch0 = devState(bStbyInst).arpaAis.watchAlarm.remainingSec;
  bStbyInst = sendFar(bStbyInst, { kind: "analog", control: "inst_helm", value: 215 }, coastalScen);
  bStbyInst = sendFar(bStbyInst, { kind: "analog", control: "inst_speed", value: 14.5 }, coastalScen);
  const osdStby = devState(bStbyInst).nmeaOut.find(s => s.startsWith("$RAOSD,"));
  assert.ok(osdStby && verifyFar2127NmeaSentence(osdStby));
  assert.equal(osdStby.split(",")[1], "215.0", "Hazard A5: inst_helm in standby must update $RAOSD heading at 0 ticks");
  assert.equal(devState(bStbyInst).simTick, stbyTick0);
  assert.equal(devState(bStbyInst).arpaAis.watchAlarm.remainingSec, stbyWatch0);

  // Hazard A6: trialResult stays null outside transmit (TX->STBY + tick(2), and restore-settings trialMode while OFF)
  let bTrialStby = bootBridgeToTx(openScen, { restoreSettings: { trialMode: "STATIC" } });
  assert.ok(devState(bTrialStby).trialResult !== null);
  bTrialStby = sendFar(bTrialStby, { kind: "press", control: "stby_tx" }, openScen);
  assert.equal(devState(bTrialStby).trialResult, null);
  bTrialStby = sendTick(bTrialStby, 2, openScen);
  assert.equal(devState(bTrialStby).trialResult, null, "Hazard A6: standby tick must NEVER resurrect trialResult");
  assert.equal(probeFar2127(devState(bTrialStby)).trialActive, false);
  let bTrialOff = createBridgeSession([FAR2127_ADAPTER], openScen);
  bTrialOff = sendFar(bTrialOff, { kind: "restore-settings", settings: { trialMode: "STATIC" } }, openScen);
  assert.equal(devState(bTrialOff).trialResult, null, "Hazard A6: restore-settings trialMode while OFF must keep trialResult === null");

  // Hazard A8: pm31Mode fault zeroing + tune sync + sartMode OFF clearing sartModeActive badge at 0 ticks
  let bPmSart = bootBridgeToTx(coastalScen, { restoreSettings: { rangeNm: 12 } });
  bPmSart = selectMenuSetting(bPmSart, coastalScen, 8, 0, "ON"); // pm31Mode ON
  const arcNominal = devState(bPmSart).pm31.arcLevel;
  assert.ok(arcNominal > 0.5);
  assert.equal(devState(bPmSart).lastSignalSummary.pmArcLevel, arcNominal, "Hazard A8: pm31Mode ON syncs lastSignalSummary.pmArcLevel at 0 ticks");
  bPmSart = sendFar(bPmSart, { kind: "analog", control: "tune", value: 10 }, coastalScen);
  assert.ok(devState(bPmSart).pm31.arcLevel < arcNominal, "Hazard A8: manual detune reduces pm31.arcLevel at 0 ticks");
  assert.equal(devState(bPmSart).lastSignalSummary.pmArcLevel, devState(bPmSart).pm31.arcLevel);
  bPmSart = sendFar(bPmSart, { kind: "training-fixture", fixture: "triggerFault", enabled: true }, coastalScen);
  assert.equal(devState(bPmSart).pm31.arcLevel, 0, "Hazard A8: triggerFault zeroes pm31.arcLevel");
  assert.equal(devState(bPmSart).lastSignalSummary.pmArcLevel, 0);

  let bSartOff = bootBridgeToTx(coastalScen);
  bSartOff = selectMenuSetting(bSartOff, coastalScen, 0, 7, "ON"); // sartMode ON while TX
  bSartOff = sendTick(bSartOff, 1, coastalScen);
  assert.equal(devState(bSartOff).lastSignalSummary.stats.sartModeActive, true);
  bSartOff = selectMenuSetting(bSartOff, coastalScen, 0, 7, "OFF"); // sartMode OFF
  assert.equal(devState(bSartOff).lastSignalSummary.stats.sartModeActive, false, "Hazard A8: sartMode OFF must clear sartModeActive immediately at 0 ticks");
  assert.equal(devState(bSartOff).lastSignalSummary.sartActive, false);

  checkCanonical(devState(bAlr));
  checkCanonical(devState(bCancelLong));
  checkCanonical(devState(bCancelShort));
  checkCanonical(devState(bRsd));
  checkCanonical(devState(bPast));
  checkCanonical(devState(bBlind));
  checkCanonical(devState(bStbyInst));
  checkCanonical(devState(bTrialStby));
  checkCanonical(devState(bTrialOff));
  checkCanonical(devState(bPmSart));
  checkCanonical(devState(bSartOff));
});

test("T5-18 [R2-CANON-01, R2-CANON-02, C9-H01, C9-H02, C9-M01]: Canonical-JSON sweep on minimal inputs, 0-tick fusion re-association across speed/drift/set/REF/hdg/multi-candidate sleep, landmass shadow LOS on range step/A1/ergonomic acq & AIS scaledOutline range-change sync", () => {
  const assertCanonicalStrict = (label, val) => {
    const walk = (x, p) => {
      assert.notEqual(x, undefined, `${label}: ${p} must not be undefined`);
      if (typeof x === "number") {
        assert.ok(Number.isFinite(x), `${label}: ${p} non-finite (${x})`);
        assert.ok(!Object.is(x, -0), `${label}: ${p} must not be -0`);
        return;
      }
      if (x && typeof x === "object") {
        assert.equal(x instanceof Map || x instanceof Set || ArrayBuffer.isView(x), false, `${label}: ${p} non-JSON container`);
        if (Array.isArray(x)) {
          for (let i = 0; i < x.length; i++) walk(x[i], `${p}[${i}]`);
        } else {
          assert.equal(Object.getPrototypeOf(x), Object.prototype, `${label}: ${p} non-plain prototype`);
          for (const [k, v] of Object.entries(x)) walk(v, `${p}.${k}`);
        }
      }
    };
    walk(val, "$");
    stableSerialize(val);
  };

  const unpackTtdFlags = nmeaList => {
    const out = [];
    for (const sentence of nmeaList) {
      if (!sentence.startsWith("$RATTD,")) continue;
      assert.ok(verifyFar2127NmeaSentence(sentence), `Invalid $RATTD checksum: ${sentence}`);
      const payload = sentence.split("*")[0].split(",")[4] || "";
      for (let off = 0; off + 15 <= payload.length; off += 15) {
        const chunk = payload.slice(off, off + 15);
        const bits = [];
        for (let i = 0; i < 15; i++) {
          const code = chunk.charCodeAt(i);
          const v = code - 48 >= 40 ? code - 56 : code - 48;
          for (let b = 5; b >= 0; b--) bits.push((v >>> b) & 1);
        }
        const readBits = (start, width) => {
          let acc = 0;
          for (let k = 0; k < width; k++) acc = (acc << 1) | bits[start + k];
          return acc;
        };
        const num = readBits(0, 10);
        const flags = readBits(46, 10);
        out.push({
          num,
          dangerous: Boolean((flags >>> 4) & 1),
          fused: Boolean((flags >>> 5) & 1),
        });
      }
    }
    return out;
  };

  // -------------------------------------------------------------------------
  // T5-18A [R2-CANON-01, R2-CANON-02]: Direct stableSerialize sweep across
  // minimal valid JSON-canonical inputs omitting optional fields
  // -------------------------------------------------------------------------
  const ownMin = { lat: 10.5, lon: 106.75, hdgDeg: 0, cogDeg: 0, sogKn: 12, stwKn: 12 };
  const baseAa = initialFar2127ArpaAisState();
  const minTtSafe = {
    targetId: "T01",
    targetNumber: 1,
    status: "tracking",
    rangeNm: 2.0,
    bearingDeg: 45,
    dxNm: 1.4142,
    dyNm: 1.4142,
    rvxKn: 0,
    rvyKn: -12,
    cogDeg: 0,
    sogKn: 0,
    cpaNm: 1.414,
    tcpaMin: 7.071,
    dangerous: false,
    fused: false,
  };
  const minAisSafe = {
    mmsi: "574099999",
    name: "MINIMAL AIS",
    aisClass: "A",
    rangeNm: 2.0,
    bearingDeg: 45,
    dxNm: 1.4142,
    dyNm: 1.4142,
    sogKn: 0,
    cogDeg: 0,
    aisState: "SLEEPING",
    activated: false,
    selected: false,
    dangerous: false,
    lost: false,
    fused: false,
  };
  const minState = {
    ...baseAa,
    lastOwnship: ownMin,
    pastPosnInterval: "1m",
    arpaTargets: [minTtSafe],
    ais: { ...baseAa.ais, targets: [minAisSafe] },
  };
  assertCanonicalStrict("minState precondition", minState);

  // R2-CANON-01: setFar2127AisTargetState must NEVER emit pastPositions: undefined
  for (const act of ["activate", "select", "activateAll", "sleep", "sleepAll", "deselect"]) {
    const out = setFar2127AisTargetState(minState, "574099999", act);
    assertCanonicalStrict(`R2-CANON-01 setFar2127AisTargetState(${act})`, out);
    assert.ok(Array.isArray(out.ais.targets[0].pastPositions));
  }

  // R2-CANON-02: setFar2127FusionConfig / buildFusedPairMembers must NEVER emit vector: undefined
  const fusedMin = setFar2127FusionConfig(minState, { enabled: true });
  assertCanonicalStrict("R2-CANON-02 setFar2127FusionConfig(on)", fusedMin);
  assert.equal(fusedMin.fusion.pairs.length, 1);
  assert.ok(fusedMin.ais.targets[0].vector && typeof fusedMin.ais.targets[0].vector === "object");
  assertCanonicalStrict("R2-CANON-02 setFar2127FusionConfig(AIS)", setFar2127FusionConfig(fusedMin, { priority: "AIS" }));
  assertCanonicalStrict("R2-CANON-02 setFar2127FusionConfig(off)", setFar2127FusionConfig(fusedMin, { enabled: false }));

  // Bare state with lastOwnship: null and sparse targets omitting IDs/optional fields
  const bareNullOwn = { ...minState, lastOwnship: null };
  assertCanonicalStrict("bareNullOwn activate", setFar2127AisTargetState(bareNullOwn, "574099999", "activate"));
  assertCanonicalStrict("bareNullOwn fusion on", setFar2127FusionConfig(bareNullOwn, { enabled: true }));
  const sparseNoId = {
    ...baseAa,
    arpaTargets: [{ status: "tracking", rangeNm: 1, bearingDeg: 0 }],
    ais: { ...baseAa.ais, targets: [{ rangeNm: 1, bearingDeg: 0 }] },
  };
  assertCanonicalStrict("sparseNoId fusion on", setFar2127FusionConfig(sparseNoId, { enabled: true }));
  assertCanonicalStrict("sparseNoId sync", syncFar2127SpeedAndVectorState(sparseNoId, { speedSource: "GPS" }));

  // Sibling mutators canonical-JSON sweep
  assertCanonicalStrict("syncSpeedVector", syncFar2127SpeedAndVectorState(minState, { speedSource: "MAN", manualSpeedKn: 15, vectorMode: "TRUE" }));
  assertCanonicalStrict("reprojectPast", reprojectFar2127PastPositions(minState, { pastPosnInterval: "2m", pastPosnPoints: 10, pastPosnMode: "TRUE" }));
  assertCanonicalStrict("aisMode ACT_ONLY", setFar2127AisDisplayMode(minState, "ACT_ONLY"));
  assertCanonicalStrict("aisMode FILT", setFar2127AisDisplayMode(minState, "FILT"));
  assertCanonicalStrict("aisMode OFF", setFar2127AisDisplayMode(minState, "OFF"));
  assertCanonicalStrict("aisFilterRange", setFar2127AisFilterRange(minState, 5));
  assertCanonicalStrict("syncScaledOutlines(1.5)", syncFar2127AisScaledOutlines(minState, 1.5));
  assertCanonicalStrict("syncScaledOutlines(3.0)", syncFar2127AisScaledOutlines(minState, 3.0));
  assertCanonicalStrict("toggleRef", toggleFar2127RefTarget(minState, "T01"));
  assertCanonicalStrict("cancelTt", cancelFar2127ArpaTarget(minState, "T01"));
  assertCanonicalStrict("updateZone az1", updateFar2127ZoneConfig(minState, "az1", { enabled: true }));
  assertCanonicalStrict("configWatch", configureFar2127WatchAlarm(minState, { intervalMin: 6 }));
  assertCanonicalStrict("configAnchor", configureFar2127AnchorWatch(minState, { enabled: true, ownship: ownMin }));
  assertCanonicalStrict("ackAlarm", acknowledgeFar2127Alarm(minState, "ALL"));
  assertCanonicalStrict("selectSlot", selectFar2127TargetDataSlot(minState, 0, "T01"));
  assertCanonicalStrict("clearSlot", clearFar2127TargetDataSlot(minState, 0));
  assertCanonicalStrict("clearStandby", clearFar2127RuntimeOnStandby(minState));
  assertCanonicalStrict("trialStatic", computeFar2127TrialManeuver(minState, { ownship: ownMin, trialParams: { mode: "STATIC", trialCourseDeg: 90, trialSpeedKn: 10 } }));
  assertCanonicalStrict("summarize", summarizeFar2127ArpaAisState(minState));

  // -------------------------------------------------------------------------
  // T5-18B [C9-H01]: 0-tick === 1-tick [FUSION] re-association parity across
  // factory open-sea-trial GPS->MAN, tightening/widening, LOG drift/set,
  // REF designation, direct hdgValid false->true & multi-candidate ACT_ONLY/FILT
  // -------------------------------------------------------------------------
  // 1) Factory-default far2127-open-sea-trial GPS -> MAN
  {
    const scen = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
    let b = bootBridgeToTx(scen, {
      fixtures: { fastArpaAcq: true },
      restoreSettings: { fusionEnabled: "ON", trialMode: "STATIC", trialCourseDeg: 45, trialSpeedKn: 12, speedSource: "GPS", manualSpeedKn: 0 },
    });
    b = sendFar(b, { kind: "press", control: "acq" }, scen);
    b = sendTick(b, 3, scen);
    assert.ok(devState(b).arpaAis.fusion.pairs.length >= 1, "open-sea-trial precondition: fused pair expected in GPS");

    let guard = 0;
    while (devState(b).speedSource !== "MAN" && guard++ < 8) {
      b = moveToBox(b, "spd", scen);
      b = sendFar(b, { kind: "press", control: "tb_left" }, scen);
    }
    assert.equal(devState(b).speedSource, "MAN");
    const st0 = devState(b);
    const b1 = sendTick(b, 1, scen);
    const st1 = devState(b1);
    assert.deepEqual(
      st0.arpaAis.fusion.pairs.map(p => p.id),
      st1.arpaAis.fusion.pairs.map(p => p.id),
      "C9-H01: open-sea-trial GPS->MAN fusion.pairs 0-tick must match 1-tick",
    );
    assert.equal(
      st0.trialResult.targets.length,
      st1.trialResult.targets.length,
      "C9-H01: open-sea-trial GPS->MAN trialResult.targets.length 0-tick must match 1-tick",
    );
    assert.deepEqual(unpackTtdFlags(st0.nmeaOut), unpackTtdFlags(st1.nmeaOut), "C9-H01: open-sea-trial $RATTD 0-vs-1 parity");
    assertCanonicalStrict("open-sea-trial GPS->MAN", st0);
  }

  // 2) Asymmetric { TT safe, AIS dangerous } tightening & widening via bridge + direct API
  {
    const own0 = { lat: 10.5, lon: 106.75, hdgDeg: 0, cogDeg: 0, sogKn: 12, stwKn: 12 };
    const pT = placeAtNm(own0.lat, own0.lon, 0, 2.0);
    const pB = placeAtNm(own0.lat, own0.lon, 0.15, 2.02); // second candidate inside T01 gates
    const customScen = {
      ...FAR2127_OPEN_SEA_TRIAL_SCENARIO,
      ownship: own0,
      landmasses: [],
      traffic: [
        // TT safe (cpaAlarmOn=OFF) + AIS dangerous (aisCpaAlarmOn=ON), plus second AIS candidate inside T01 gates
        { mmsi: "574888201", name: "CAND A", lat: pT.lat, lon: pT.lon, sogKn: 12, cogDeg: 180, hdgDeg: 180, rcsSqm: 800, lengthM: 120, beamM: 20, aisClass: "A" },
        { mmsi: "574888202", name: "CAND B", lat: pB.lat, lon: pB.lon, sogKn: 12, cogDeg: 180, hdgDeg: 180, rcsSqm: 0, radarVisible: false, lengthM: 120, beamM: 20, aisClass: "A" },
      ],
    };
    let b = bootBridgeToTx(customScen, {
      fixtures: { fastArpaAcq: true },
      restoreSettings: {
        rangeNm: 12,
        presentationMode: "NU",
        fusionEnabled: "ON",
        fusionPriority: "AIS",
        speedSource: "GPS",
        manualSpeedKn: 40,
        cpaAlarmOn: "OFF",
        aisCpaAlarmOn: "ON",
        cpaLimitNm: 2.0,
        tcpaLimitMin: 20,
        trialMode: "STATIC",
        trialCourseDeg: 45,
        trialSpeedKn: 12,
      },
    });
    b = sendFar(b, { kind: "press", control: "acq" }, customScen);
    b = sendTick(b, 3, customScen);
    assert.deepEqual(devState(b).arpaAis.fusion.pairs.map(p => p.id), ["T01+574888201"]);
    assert.equal(devState(b).arpaAis.arpaTargets[0].fused, true);
    assert.equal(devState(b).arpaAis.arpaTargets[0].dangerous, true, "Safe TT inherits AIS danger while fused");
    assert.deepEqual(unpackTtdFlags(devState(b).nmeaOut), [{ num: 1, dangerous: true, fused: true }]);

    // Tighten: GPS -> MAN (manualSpeedKn=40 violates speedGateKn -> unfuses at 0 ticks)
    let bMan = b;
    let guard = 0;
    while (devState(bMan).speedSource !== "MAN" && guard++ < 8) {
      bMan = moveToBox(bMan, "spd", customScen);
      bMan = sendFar(bMan, { kind: "press", control: "tb_left" }, customScen);
    }
    assert.equal(devState(bMan).speedSource, "MAN");
    const man0 = devState(bMan);
    assert.equal(man0.arpaAis.fusion.pairs.length, 0, "C9-H01: GPS->MAN(40kn) must unfuse at 0 ticks");
    assert.equal(man0.arpaAis.arpaTargets[0].fused, false);
    assert.equal(man0.arpaAis.arpaTargets[0].dangerous, false, "C9-H01: unfused safe TT must drop inherited AIS danger at 0 ticks");
    assert.deepEqual(unpackTtdFlags(man0.nmeaOut), [{ num: 1, dangerous: false, fused: false }]);
    const man1 = devState(sendTick(bMan, 1, customScen));
    assert.equal(man0.arpaAis.fusion.pairs.length, man1.arpaAis.fusion.pairs.length);
    assert.equal(man0.trialResult.targets.length, man1.trialResult.targets.length);
    assert.deepEqual(unpackTtdFlags(man0.nmeaOut), unpackTtdFlags(man1.nmeaOut));

    // Widen: MAN(40kn) -> GPS -> immediately re-fuses at 0 ticks
    let bGps = bMan;
    guard = 0;
    while (devState(bGps).speedSource !== "GPS" && guard++ < 8) {
      bGps = moveToBox(bGps, "spd", customScen);
      bGps = sendFar(bGps, { kind: "press", control: "tb_left" }, customScen);
    }
    assert.equal(devState(bGps).speedSource, "GPS");
    const gps0 = devState(bGps);
    assert.deepEqual(gps0.arpaAis.fusion.pairs.map(p => p.id), ["T01+574888201"], "C9-H01: MAN(40kn)->GPS must re-fuse at 0 ticks");
    assert.equal(gps0.arpaAis.arpaTargets[0].dangerous, true);
    assert.deepEqual(unpackTtdFlags(gps0.nmeaOut), [{ num: 1, dangerous: true, fused: true }]);
    const gps1 = devState(sendTick(bGps, 1, customScen));
    assert.deepEqual(gps0.arpaAis.fusion.pairs.map(p => p.id), gps1.arpaAis.fusion.pairs.map(p => p.id));
    assert.equal(gps0.trialResult.targets.length, gps1.trialResult.targets.length);

    // Direct arpa-ais gates: manualSpeedKn 12->32, LOG driftKn 0->8, LOG setDeg 0->90, MAN(40)->REF(invalid), hdgValid false->true
    const aaBase = devState(b).arpaAis;
    const aaMan12 = syncFar2127SpeedAndVectorState(aaBase, { speedSource: "MAN", manualSpeedKn: 12 });
    assert.deepEqual(aaMan12.fusion.pairs.map(p => p.id), ["T01+574888201"]);
    const aaMan32 = syncFar2127SpeedAndVectorState(aaMan12, { manualSpeedKn: 32 });
    assert.equal(aaMan32.fusion.pairs.length, 0, "C9-H01: manualSpeedKn 12->32 kn must unfuse at 0 ticks");

    const aaLogDrift = syncFar2127SpeedAndVectorState(aaBase, { speedSource: "LOG", driftKn: 8.0, setDeg: 0 });
    assert.equal(aaLogDrift.fusion.pairs.length, 0, "C9-H01: LOG driftKn 0->8 kn must unfuse at 0 ticks");

    const aaLogSet = syncFar2127SpeedAndVectorState(aaBase, { speedSource: "LOG", driftKn: 3.5, setDeg: 90 });
    assert.equal(aaLogSet.fusion.pairs.length, 0, "C9-H01: LOG setDeg=90 at driftKn=3.5 must unfuse by courseGateDeg at 0 ticks");

    const aaRefInvalid = syncFar2127SpeedAndVectorState(aaMan32, { speedSource: "REF" });
    assert.equal(aaRefInvalid.arpaTargets[0].sogKn, null);
    assert.deepEqual(aaRefInvalid.fusion.pairs.map(p => p.id), ["T01+574888201"], "C9-H01: MAN->REF(invalid) must fuse by range/bearing at 0 ticks");

    const aaHdgOff = syncFar2127SpeedAndVectorState(aaBase, { hdgValid: false });
    assert.equal(aaHdgOff.fusion.pairs.length, 0);
    const aaHdgOn = syncFar2127SpeedAndVectorState(aaHdgOff, { hdgValid: true });
    assert.deepEqual(aaHdgOn.fusion.pairs.map(p => p.id), ["T01+574888201"], "C9-H01: direct hdgValid false->true must re-fuse at 0 ticks");

    // Multi-candidate ACT_ONLY sleep -> immediate re-association to 574888202 at 0 ticks
    let aaAct = syncFar2127SpeedAndVectorState(aaBase, { cpaAlarmOn: false, aisCpaAlarmOn: false });
    aaAct = setFar2127AisTargetState(aaAct, "574888201", "activate");
    aaAct = setFar2127AisTargetState(aaAct, "574888202", "activate");
    aaAct = setFar2127AisDisplayMode(aaAct, "ACT_ONLY");
    assert.deepEqual(aaAct.fusion.pairs.map(p => p.id), ["T01+574888201"]);
    const aaSleepA = setFar2127AisTargetState(aaAct, "574888201", "sleep");
    assert.deepEqual(aaSleepA.fusion.pairs.map(p => p.id), ["T01+574888202"], "C9-H01: ACT_ONLY sleep must immediately re-associate T01 with 574888202 at 0 ticks");
    assert.equal(aaSleepA.arpaTargets[0].fused, true);
    assert.equal(aaSleepA.arpaTargets[0].fusedWithMmsi, "574888202");
    assertCanonicalStrict("aaSleepA", aaSleepA);
  }

  // 3) REF designation shifting TT estimated speeds across fusion gate
  {
    const own0 = { lat: 10.5, lon: 106.75, hdgDeg: 0, cogDeg: 0, sogKn: 12, stwKn: 12 };
    const p1 = placeAtNm(own0.lat, own0.lon, 90, 3.0);
    const p2 = placeAtNm(own0.lat, own0.lon, 0, 2.0);
    const worldRef = {
      simTick: 1,
      ownship: own0,
      targets: [
        { mmsi: "574888301", name: "MOVING REF", lat: p1.lat, lon: p1.lon, sogKn: 25, cogDeg: 180, rcsSqm: 500 },
        { mmsi: "574888302", name: "OTHER SHIP", lat: p2.lat, lon: p2.lon, sogKn: 10, cogDeg: 0, rcsSqm: 500 },
      ],
    };
    const busRef = { aisTargets: worldRef.targets.map(t => ({ ...t, aisClass: "A" })) };
    let st = setFar2127FusionConfig(initialFar2127ArpaAisState(), { enabled: true });
    st = acquireFar2127ArpaTarget(st, worldRef, { mmsi: "574888301", fastAcq: true }).state;
    st = acquireFar2127ArpaTarget(st, worldRef, { mmsi: "574888302", fastAcq: true }).state;
    st = stepFar2127ArpaAis(st, { worldState: worldRef, maritimeBus: busRef, radarState: { rangeNm: 12, speedSource: "GPS", gain: 60 }, fixtures: { fastArpaAcq: true }, simTick: 2 });
    st = stepFar2127ArpaAis(st, { worldState: worldRef, maritimeBus: busRef, radarState: { rangeNm: 12, speedSource: "GPS", gain: 60 }, fixtures: { fastArpaAcq: true }, simTick: 3 });
    st = syncFar2127SpeedAndVectorState(st, { speedSource: "REF" });
    assert.equal(st.fusion.pairs.length, 2);
    const refAfter = toggleFar2127RefTarget(st, "T01").state;
    const refTick = stepFar2127ArpaAis(refAfter, { worldState: worldRef, maritimeBus: busRef, radarState: { rangeNm: 12, speedSource: "REF", gain: 60 }, fixtures: { fastArpaAcq: true }, simTick: 4, dtSec: 0 });
    assert.deepEqual(refAfter.fusion.pairs.map(p => p.id), refTick.fusion.pairs.map(p => p.id), "C9-H01: REF designation 0-vs-1 fusion parity");
    assert.equal(refAfter.fusion.pairs.length, 0);
    assertCanonicalStrict("refAfter", refAfter);
  }

  // -------------------------------------------------------------------------
  // T5-18C [C9-H02]: far2127-clutter-harbor SHADOW COASTER 07 (tgt-574021001)
  // blocked on 1.5->12 NM range_plus, A1 (gain 0->55), and ergonomic center acq
  // -------------------------------------------------------------------------
  {
    const scen = FAR2127_CLUTTER_HARBOR_SCENARIO;
    const cursorOnMmsi = (b, mmsi) => {
      const ds = devState(b);
      const tgt = b.maritimeWorld.targets.find(t => String(t.mmsi) === String(mmsi));
      assert.ok(tgt, `target ${mmsi} missing`);
      const ow = b.maritimeWorld.ownship;
      const meanCos = Math.cos(((ow.lat + tgt.lat) * 0.5 * Math.PI) / 180);
      const dxNm = (tgt.lon - ow.lon) * 60 * meanCos;
      const dyNm = (tgt.lat - ow.lat) * 60;
      const xPx = Math.round(FAR2127_SCREEN_GEOMETRY.ppiCenterX + (dxNm / ds.rangeNm) * FAR2127_SCREEN_GEOMETRY.ppiRadius);
      const yPx = Math.round(FAR2127_SCREEN_GEOMETRY.ppiCenterY - (dyNm / ds.rangeNm) * FAR2127_SCREEN_GEOMETRY.ppiRadius);
      return sendFar(b, { kind: "touch", control: "trackball", x: xPx, y: yPx, phase: "move" }, scen);
    };

    // (a) 1.5 NM -> range_plus to 12 NM at 0 ticks -> acq on shadowed 574021001
    let ba = bootBridgeToTx(scen, { fixtures: { fastArpaAcq: true }, restoreSettings: { rangeNm: 1.5, presentationMode: "NU" } });
    assert.deepEqual(devState(ba).lastSignalSummary.shadowedTargetIds, []);
    while (devState(ba).rangeNm < 12) ba = sendFar(ba, { kind: "press", control: "range_plus" }, scen);
    ba = cursorOnMmsi(ba, "574021001");
    ba = sendFar(ba, { kind: "press", control: "acq" }, scen);
    assert.equal(devState(ba).statusCue, "NO ECHO", "C9-H02(a): 1.5->12 NM 0-tick acq must block shadowed target");
    assert.equal(devState(ba).arpaAis.arpaTargets.length, 0);

    // (b) A1 path: gain=0 @ 1.5 NM -> range_plus to 12 NM -> gain=55 -> acq on 574021001
    let bb = bootBridgeToTx(scen, { fixtures: { fastArpaAcq: true }, restoreSettings: { rangeNm: 1.5, presentationMode: "NU" } });
    bb = sendFar(bb, { kind: "analog", control: "gain", value: 0 }, scen);
    bb = sendTick(bb, 1, scen);
    assert.equal(devState(bb).lastSignalSummary.stats.peakLevel, 0);
    while (devState(bb).rangeNm < 12) bb = sendFar(bb, { kind: "press", control: "range_plus" }, scen);
    bb = sendFar(bb, { kind: "analog", control: "gain", value: 55 }, scen);
    bb = cursorOnMmsi(bb, "574021001");
    bb = sendFar(bb, { kind: "press", control: "acq" }, scen);
    assert.equal(devState(bb).statusCue, "NO ECHO", "C9-H02(b): A1 gain 0->55 path must adopt live shadowedTargetIds");
    assert.equal(devState(bb).arpaAis.arpaTargets.length, 0);

    // (c) Center-cursor ergonomic acq @ 1.5 NM must NEVER acquire tgt-574021001
    let bc = bootBridgeToTx(scen, { fixtures: { fastArpaAcq: true }, restoreSettings: { rangeNm: 1.5, presentationMode: "NU" } });
    for (let i = 0; i < 6; i++) bc = sendFar(bc, { kind: "press", control: "acq" }, scen);
    const srcIds = devState(bc).arpaAis.arpaTargets.map(t => t.sourceId);
    assert.equal(srcIds.includes("tgt-574021001"), false, `C9-H02(c): ergonomic acq @ 1.5 NM must block headland-shadowed target, got ${srcIds}`);
    assert.ok(srcIds.length >= 1, "Unshadowed harbor targets must still be acquired");
    assertCanonicalStrict("clutter-harbor bc", devState(bc));
  }

  // -------------------------------------------------------------------------
  // T5-18D [C9-M01]: applyRangeChange 0-tick ais.targets[i].scaledOutline
  // parity across 3.0 <-> 1.5 <-> 0.75 NM
  // -------------------------------------------------------------------------
  {
    const baseScen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
    const vlccPos = placeAtNm(baseScen.ownship.lat, baseScen.ownship.lon, 45, 0.8);
    const scen = {
      ...baseScen,
      traffic: [
        ...baseScen.traffic,
        { mmsi: "574990001", name: "VLCC SCALED", lat: vlccPos.lat, lon: vlccPos.lon, sogKn: 0, cogDeg: 0, hdgDeg: 0, lengthM: 380, beamM: 60, rcsSqm: 2000, aisClass: "A" },
      ],
    };
    let b = bootBridgeToTx(scen, { restoreSettings: { rangeNm: 3.0 } });
    const getScaled = st => st.arpaAis.ais.targets.find(a => a.mmsi === "574990001")?.scaledOutline;
    assert.equal(getScaled(devState(b)), false, "3.0 NM baseline scaledOutline=false");

    // 3.0 -> 1.5 NM (0 ticks === 1 tick)
    b = sendFar(b, { kind: "press", control: "range_minus" }, scen);
    assert.equal(devState(b).rangeNm, 1.5);
    assert.equal(getScaled(devState(b)), true, "C9-M01: 3.0->1.5 NM must set scaledOutline=true at 0 ticks");
    assert.equal(getScaled(devState(b)), getScaled(devState(sendTick(b, 1, scen))));

    // 1.5 -> 0.75 NM (target @ 0.8 NM > 0.75 NM -> false at 0 ticks === 1 tick)
    b = sendFar(b, { kind: "press", control: "range_minus" }, scen);
    assert.equal(devState(b).rangeNm, 0.75);
    assert.equal(getScaled(devState(b)), false, "C9-M01: 1.5->0.75 NM must set scaledOutline=false when target range > rangeNm");
    assert.equal(getScaled(devState(b)), getScaled(devState(sendTick(b, 1, scen))));

    // 0.75 -> 1.5 -> 3.0 NM (0 ticks === 1 tick)
    b = sendFar(b, { kind: "press", control: "range_plus" }, scen);
    assert.equal(getScaled(devState(b)), true);
    b = sendFar(b, { kind: "press", control: "range_plus" }, scen);
    assert.equal(devState(b).rangeNm, 3.0);
    assert.equal(getScaled(devState(b)), false, "C9-M01: 1.5->3.0 NM must set scaledOutline=false at 0 ticks");
    assert.equal(getScaled(devState(b)), getScaled(devState(sendTick(b, 1, scen))));
    assertCanonicalStrict("C9-M01 final state", devState(b));
  }
});

/* ========================================================================== *
 * PART 3: LIVE HEADLESS CHROME CDP HARDENING (SINGLE EPHEMERAL SERVER +
 *         SINGLE CHROME SESSION) — BUG-UI-03, 04, 05, 07, 10, 11 &
 *         GAP-UI-03, 04, 05, 07, 08, 09, 10
 * ========================================================================== */

test("T5-14 [BUG-UI-03, 04, 05, 07, 10, 11 / GAP-UI-03..05, 07..10]: Consolidated live Headless Chrome CDP hardening across I/O, holds, knobs, sliders, Bridge Sync, fault injection, EN/VI & responsive/a11y", { timeout: 60000 }, async () => {
  const srv = await startLocalServer();
  const cdp = await openSharedCdpBrowser(srv.origin);

  // Pre-build a genuine FCV-588-only replay and a genuine FAR-2127 replay for Sub-test 14A
  let fcvOnlyBridge = createBridgeSession([FCV588_ADAPTER], FAR2127_COASTAL_FAIRWAY_SCENARIO);
  fcvOnlyBridge = dispatchBridgeInput(fcvOnlyBridge, [FCV588_ADAPTER], "bridge", { kind: "tick", steps: 1 }, FAR2127_COASTAL_FAIRWAY_SCENARIO);
  const fcvOnlyReplayJson = JSON.stringify(createBridgeReplay(fcvOnlyBridge));

  const farValidBridge = bootBridgeToTx(FAR2127_COASTAL_FAIRWAY_SCENARIO);
  const farValidHash = bridgeSessionHash(farValidBridge);
  const farValidReplayJson = JSON.stringify(createBridgeReplay(farValidBridge));

  try {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 960,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.navigateAndWait(`${srv.origin}/far2127`);

    // Track unhandledrejection in page
    await cdp.evalJson(`(() => {
      window.__t5Unhandled = [];
      window.addEventListener("unhandledrejection", ev => window.__t5Unhandled.push(String(ev.reason)));
      return true;
    })()`);

    // ------------------------------------------------------------------
    // 14A [BUG-UI-03, BUG-UI-04 / GAP-UI-03]: Settings JSON I/O, Replay File Import & localStorage
    // ------------------------------------------------------------------
    const ioRes = await cdp.evalJson(`(async () => {
      const click = id => document.getElementById(id).click();
      const setIo = txt => { document.getElementById("settings-json-io").value = txt; };
      const stStatus = () => ({
        state: document.getElementById("settings-status").dataset.state,
        text: document.getElementById("settings-status").textContent,
      });

      // Export valid settings while OFF
      click("btn-export-settings");
      const validExport = document.getElementById("settings-json-io").value;

      // Reject empty, malformed, oversized (>18KB), tampered __proto__+extra-key FAR2127_SETTINGS_TRANSFER_V1
      const results = {};
      setIo(""); click("btn-import-settings"); results.empty = stStatus();
      setIo("{bad json"); click("btn-import-settings"); results.malformed = stStatus();
      setIo("x".repeat(20000)); click("btn-import-settings"); results.oversized = stStatus();
      setIo('{"__proto__":{"polluted":true},"schema":"FAR2127_SETTINGS_TRANSFER_V1","evilInjectedKey":"tampered","encodedSettings":' + JSON.stringify(validExport) + '}');
      click("btn-import-settings"); results.protoTampered = stStatus();
      // Valid transfer wrapper while OFF succeeds
      setIo(JSON.stringify({ schema: "FAR2127_SETTINGS_TRANSFER_V1", encodedSettings: validExport }));
      click("btn-import-settings"); results.validWrapperOff = stStatus();

      // Local storage save -> load while OFF -> corrupt -> fail-closed -> clear
      click("btn-save-local");
      click("btn-load-local");
      results.localLoadOk = document.getElementById("local-storage-status").textContent;
      localStorage.setItem(${JSON.stringify(FAR2127_SETTINGS_STORAGE_KEY)}, "{corrupted");
      click("btn-load-local");
      results.localCorrupt = document.getElementById("local-storage-status").textContent;
      click("btn-clear-local");
      results.localAfterClear = localStorage.getItem(${JSON.stringify(FAR2127_SETTINGS_STORAGE_KEY)});

      // Replay file import via DataTransfer: FCV-588-only rejected, tampered rejected, valid FAR-2127 passes with hash.slice(-8)
      async function importReplayFile(name, content) {
        const inp = document.getElementById("input-import-replay");
        const dt = new DataTransfer();
        dt.items.add(new File([content], name, { type: "application/json" }));
        inp.files = dt.files;
        click("btn-import-replay");
        await new Promise(r => setTimeout(r, 80));
        return {
          state: document.getElementById("replay-status").dataset.state,
          text: document.getElementById("replay-status").textContent,
        };
      }
      results.replayMalformed = await importReplayFile("bad.json", "{nope");
      results.replayFcvOnly = await importReplayFile("fcv.json", ${JSON.stringify(fcvOnlyReplayJson)});
      results.replayFarValid = await importReplayFile("far.json", ${JSON.stringify(farValidReplayJson)});

      // Power ON -> settings import rejected while POWER ON
      const pwr = document.getElementById("btn-power");
      pwr.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, isPrimary: true, pointerId: 1 }));
      pwr.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, isPrimary: true, pointerId: 1 }));
      await new Promise(r => setTimeout(r, 50));
      setIo(validExport);
      click("btn-import-settings");
      results.importWhileOn = stStatus();

      return results;
    })()`);

    assert.equal(ioRes.empty.state, "err");
    assert.equal(ioRes.malformed.state, "err");
    assert.equal(ioRes.oversized.state, "err");
    assert.equal(ioRes.protoTampered.state, "err", "BUG-UI-03: __proto__/extra-key transfer envelope MUST be rejected fail-closed");
    assert.equal(ioRes.validWrapperOff.state, "ok", "Clean FAR2127_SETTINGS_TRANSFER_V1 wrapper while OFF must succeed");
    assert.equal(ioRes.importWhileOn.state, "err", "Settings import while POWER ON must fail closed");
    assert.match(ioRes.localCorrupt, /Từ chối|Rejected/i);
    assert.equal(ioRes.localAfterClear, null);
    assert.equal(ioRes.replayMalformed.state, "err");
    assert.equal(ioRes.replayFcvOnly.state, "err", "BUG-UI-04: FCV-588-only replay MUST be rejected in FAR-2127 console");
    assert.equal(ioRes.replayFarValid.state, "ok", "Valid FAR-2127 replay must pass");
    assert.ok(ioRes.replayFarValid.text.includes(farValidHash.slice(-8)), `BUG-UI-04: replay status must include actual 8-hex digest ${farValidHash.slice(-8)}, got ${ioRes.replayFarValid.text}`);
    assert.equal(ioRes.replayFarValid.text.includes("f0-fnv1a"), false, "BUG-UI-04: must NOT print static f0-fnv1a prefix");

    // Skip warmup and enter TX for operational tests
    await cdp.evalJson(`(() => {
      document.getElementById("btn-skip-warmup").click();
      document.getElementById("btn-stby-tx").click();
      return document.getElementById("lcd").dataset.powerState;
    })()`);

    // ------------------------------------------------------------------
    // 14B [BUG-UI-05 / GAP-UI-04]: visibilitychange & RCU-014 -> RCU-015 hold/repeat cancellation
    // ------------------------------------------------------------------
    const holdRes = await cdp.evalJson(`(async () => {
      // Pause timer so stat-events only reflects cursor_pad repeats cleanly
      document.getElementById("btn-pause").click();
      const origHiddenDesc = Object.getOwnPropertyDescriptor(Document.prototype, "hidden");
      let mockHidden = false;
      Object.defineProperty(document, "hidden", { configurable: true, get: () => mockHidden });

      // 1) Hold #btn-hl-off via keyboard Space, then fire visibilitychange (hidden=true)
      const hlBtn = document.getElementById("btn-hl-off");
      hlBtn.focus();
      hlBtn.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
      const hlPressBefore = hlBtn.classList.contains("pressing");
      mockHidden = true;
      document.dispatchEvent(new Event("visibilitychange"));
      const hlPressAfterVis = hlBtn.classList.contains("pressing");

      // 2) Hold #pad-up via keyboard Enter, then fire visibilitychange -> zero runaway repeats over 400ms
      mockHidden = false;
      const padUp = document.getElementById("pad-up");
      padUp.focus();
      padUp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      const padPressBefore = padUp.classList.contains("pressing");
      mockHidden = true;
      document.dispatchEvent(new Event("visibilitychange"));
      const padPressAfterVis = padUp.classList.contains("pressing");
      const evAfterVis = Number(document.getElementById("stat-events").textContent);
      await new Promise(r => setTimeout(r, 400));
      const evAfterWait = Number(document.getElementById("stat-events").textContent);

      // Restore document.hidden
      mockHidden = false;
      if (origHiddenDesc) Object.defineProperty(document, "hidden", origHiddenDesc);
      else delete document.hidden;

      // 3) Hold #btn-hl-off via Space then switch RCU-014 -> RCU-015
      hlBtn.focus();
      hlBtn.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
      const hlBeforeRcu = hlBtn.classList.contains("pressing");
      document.getElementById("btn-rcu-switch").click();
      const panelHidden = document.getElementById("rcu014-only-panel").hidden;
      const hlAfterRcu = hlBtn.classList.contains("pressing");
      // Switch back to RCU-014 for knob tests
      document.getElementById("btn-rcu-switch").click();

      return {
        hlPressBefore,
        hlPressAfterVis,
        padPressBefore,
        padPressAfterVis,
        padRepeatDeltaWhileHidden: evAfterWait - evAfterVis,
        hlBeforeRcu,
        panelHidden,
        hlAfterRcu,
      };
    })()`);

    assert.equal(holdRes.hlPressBefore, true);
    assert.equal(holdRes.hlPressAfterVis, false, "BUG-UI-05: visibilitychange must cancel active hl_off hold");
    assert.equal(holdRes.padPressBefore, true);
    assert.equal(holdRes.padPressAfterVis, false, "BUG-UI-05: visibilitychange must cancel active cursor_pad repeat");
    assert.equal(holdRes.padRepeatDeltaWhileHidden, 0, "BUG-UI-05: ZERO runaway cursor_pad repeats while hidden");
    assert.equal(holdRes.hlBeforeRcu, true);
    assert.equal(holdRes.panelHidden, true);
    assert.equal(holdRes.hlAfterRcu, false, "BUG-UI-05: RCU-014 -> RCU-015 switch must cancel active RCU-014 holds");

    // ------------------------------------------------------------------
    // 14C [BUG-UI-07, BUG-UI-10 / GAP-UI-05]: Focused rotary knob sync + Instructor sliders single-dispatch & thumb reset + Apply Ownship
    // ------------------------------------------------------------------
    const ctrlRes = await cdp.evalJson(`(() => {
      // BUG-UI-07: Focus #knob-gain, rotate via ArrowRight x3 & wheel deltaY:-100 while still focused
      const gainInp = document.getElementById("knob-gain");
      gainInp.focus();
      const activeId = document.activeElement?.id;
      for (let i = 0; i < 3; i++) {
        gainInp.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
      }
      const afterArrows = { sliderVal: gainInp.value, badgeVal: document.getElementById("badge-gain").textContent };
      gainInp.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true, cancelable: true }));
      const afterWheel = { sliderVal: gainInp.value, badgeVal: document.getElementById("badge-gain").textContent };

      // BUG-UI-10: All 5 instructor sliders dispatch exactly 1 event on input+change & reset thumb on Default
      const sliderPairs = [
        ["slider-sea-state", "btn-sea-default", "val-sea-state", "6"],
        ["slider-rain-rate", "btn-rain-default", "val-rain-rate", "5"],
        ["slider-interference", "btn-interference-default", "val-interference", "3"],
        ["slider-inst-helm", "btn-helm-default", "val-inst-helm", "210"],
        ["slider-inst-speed", "btn-speed-default", "val-inst-speed", "22"],
      ];
      const sliderChecks = [];
      for (const [sId, bId, vId, testVal] of sliderPairs) {
        const el = document.getElementById(sId);
        const before = Number(document.getElementById("stat-events").textContent);
        el.value = testVal;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        const after = Number(document.getElementById("stat-events").textContent);
        document.getElementById(bId).click();
        sliderChecks.push({
          id: sId,
          delta: after - before,
          badgeAfterDefault: document.getElementById(vId).textContent,
          thumbAfterDefault: el.value,
          testVal,
        });
      }

      // Apply Ownship custom kinematics
      document.getElementById("input-own-hdg").value = "135";
      document.getElementById("input-own-sog").value = "18.5";
      document.getElementById("btn-apply-ownship").click();
      const ownAfterApply = {
        hdg: document.getElementById("stat-hdg").textContent,
        sog: document.getElementById("stat-sog").textContent,
      };

      return { activeId, afterArrows, afterWheel, sliderChecks, ownAfterApply };
    })()`);

    assert.equal(ctrlRes.activeId, "knob-gain");
    assert.equal(ctrlRes.afterArrows.sliderVal, ctrlRes.afterArrows.badgeVal, "BUG-UI-07: focused knob slider value must track badge on ArrowRight");
    assert.equal(ctrlRes.afterWheel.sliderVal, ctrlRes.afterWheel.badgeVal, "BUG-UI-07: focused knob slider value must track badge on wheel");
    for (const sc of ctrlRes.sliderChecks) {
      assert.equal(sc.delta, 1, `BUG-UI-10: ${sc.id} input+change must dispatch exactly 1 event, got ${sc.delta}`);
      assert.equal(sc.badgeAfterDefault, "AUTO", `BUG-UI-10: ${sc.id} badge must reset to AUTO`);
      assert.notEqual(sc.thumbAfterDefault, sc.testVal, `BUG-UI-10: ${sc.id} thumb must reset from ${sc.testVal} back to default`);
    }
    assert.equal(ctrlRes.ownAfterApply.hdg, "135.0°");
    assert.equal(ctrlRes.ownAfterApply.sog, "18.5 kn");

    // DEF-UI-02: Real CDP Input.dispatchMouseEvent drag-release-outside on #knob-gain & #slider-sea-state
    // plus mid-drag visibilitychange must clear draggingKnobControl & draggingInstSlider cleanly!
    const gainBox = await cdp.evalJson(`(() => {
      const el = document.getElementById("knob-gain");
      el.scrollIntoView({ block: "center" });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.5, right: r.right - 4, belowY: r.bottom + 80 };
    })()`);
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: gainBox.x, y: gainBox.y, button: "left", clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: gainBox.x + 12, y: gainBox.y, buttons: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: gainBox.x + 12, y: gainBox.belowY, buttons: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: gainBox.x + 12, y: gainBox.belowY, button: "left", clickCount: 1 });
    const afterOutsideKnob = await cdp.evalJson(`(() => {
      const el = document.getElementById("knob-gain");
      const badge = document.getElementById("badge-gain");
      const startBadge = Number(badge.textContent);
      for (let i = 0; i < 3; i++) {
        el.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
      }
      const afterArrow = { sliderVal: el.value, badgeVal: badge.textContent };
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true, cancelable: true }));
      const afterWheel = { sliderVal: el.value, badgeVal: badge.textContent };
      return { activeId: document.activeElement?.id, startBadge, afterArrow, afterWheel };
    })()`);
    assert.equal(afterOutsideKnob.activeId, "knob-gain");
    assert.equal(
      afterOutsideKnob.afterArrow.sliderVal,
      afterOutsideKnob.afterArrow.badgeVal,
      "DEF-UI-02: #knob-gain slider must NOT freeze after mouse drag released outside track",
    );
    assert.equal(
      afterOutsideKnob.afterWheel.sliderVal,
      afterOutsideKnob.afterWheel.badgeVal,
      "DEF-UI-02: #knob-gain slider must sync on wheel after outside mouse release",
    );

    // Mid-drag visibilitychange on #knob-gain must clear draggingKnobControl cleanly
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: gainBox.x, y: gainBox.y, button: "left", clickCount: 1 });
    const afterVisKnob = await cdp.evalJson(`(() => {
      const origHiddenDesc = Object.getOwnPropertyDescriptor(Document.prototype, "hidden");
      let mockHidden = true;
      Object.defineProperty(document, "hidden", { configurable: true, get: () => mockHidden });
      document.dispatchEvent(new Event("visibilitychange"));
      mockHidden = false;
      if (origHiddenDesc) Object.defineProperty(document, "hidden", origHiddenDesc);
      else delete document.hidden;
      const el = document.getElementById("knob-gain");
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
      return { sliderVal: el.value, badgeVal: document.getElementById("badge-gain").textContent };
    })()`);
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: gainBox.x, y: gainBox.y, button: "left", clickCount: 1 });
    assert.equal(
      afterVisKnob.sliderVal,
      afterVisKnob.badgeVal,
      "DEF-UI-02: visibilitychange mid-drag must clear draggingKnobControl",
    );

    // Real CDP mouse drag-release-outside on #slider-sea-state + #btn-sea-default reset
    const seaBox = await cdp.evalJson(`(() => {
      document.getElementById("d15-tab-scenarios").click();
      const el = document.getElementById("slider-sea-state");
      el.scrollIntoView({ block: "center" });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.5, targetX: r.left + r.width * 0.85, belowY: r.bottom + 80 };
    })()`);
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: seaBox.x, y: seaBox.y, button: "left", clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: seaBox.targetX, y: seaBox.y, buttons: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: seaBox.targetX, y: seaBox.belowY, buttons: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: seaBox.targetX, y: seaBox.belowY, button: "left", clickCount: 1 });
    const afterOutsideSea = await cdp.evalJson(`(() => {
      const el = document.getElementById("slider-sea-state");
      const valBefore = el.value;
      const badgeBefore = document.getElementById("val-sea-state").textContent;
      document.getElementById("btn-sea-default").click();
      const res = {
        valBefore,
        badgeBefore,
        valAfter: el.value,
        badgeAfter: document.getElementById("val-sea-state").textContent,
      };
      document.getElementById("d15-tab-session").click();
      return res;
    })()`);
    assert.notEqual(afterOutsideSea.badgeBefore, "AUTO");
    assert.equal(afterOutsideSea.badgeAfter, "AUTO", "DEF-UI-02: #val-sea-state must reset to AUTO");
    assert.equal(afterOutsideSea.valAfter, "2", "DEF-UI-02: #slider-sea-state thumb must reset to scenario default 2 after outside mouse release");

    // ------------------------------------------------------------------
    // 14D [GAP-UI-07]: 3-Device Bridge Sync cross-scenario switching, FCV/MDC power & Lesson 08 UI
    // ------------------------------------------------------------------
    const bridgeRes = await cdp.evalJson(`(() => {
      const chk = document.getElementById("chk-bridge-sync");
      chk.checked = true;
      chk.dispatchEvent(new Event("change", { bubbles: true }));
      const readoutInit = document.getElementById("bridge-sync-readout").textContent;
      document.getElementById("btn-fcv-power").click();
      document.getElementById("btn-mdc-power").click();
      const readoutPowered = document.getElementById("bridge-sync-readout").textContent;
      // Switch scenario while Bridge Sync is active
      const sel = document.getElementById("scenario-select");
      sel.value = "far2127-sar-sart-faults";
      sel.dispatchEvent(new Event("change", { bubbles: true }));
      document.getElementById("btn-step").click();
      document.getElementById("btn-verify-replay").click();
      const replayAfterSwitch = document.getElementById("replay-status").dataset.state;
      // Launch & grade FAR2127-LEARN-08
      const lSel = document.getElementById("lesson-select");
      lSel.value = "FAR2127-LEARN-08";
      lSel.dispatchEvent(new Event("change", { bubbles: true }));
      document.getElementById("btn-start-lesson").click();
      document.getElementById("btn-grade-lesson").click();
      const lessonText = document.getElementById("lesson-result").textContent;
      // Turn bridge sync back off cleanly
      chk.checked = false;
      chk.dispatchEvent(new Event("change", { bubbles: true }));
      return { readoutInit, readoutPowered, replayAfterSwitch, lessonText };
    })()`);

    assert.match(bridgeRes.readoutInit, /FCV-588.*MDC-2060/);
    assert.notEqual(bridgeRes.readoutPowered, bridgeRes.readoutInit);
    assert.equal(bridgeRes.replayAfterSwitch, "ok", "3-Device Bridge Sync cross-scenario replay must pass");
    assert.match(bridgeRes.lessonText, /FAR2127-LEARN-08.*REPLAY VERIFIED/);

    // ------------------------------------------------------------------
    // 14F [BUG-UI-11 / GAP-UI-09]: Full EN/VI Localization across Tab 1 Help, mobile note & footer disclaimer
    // ------------------------------------------------------------------
    const locRes = await cdp.evalJson(`(() => {
      const snap = () => ({
        lang: document.documentElement.lang,
        legal: document.querySelector('[role="note"]').textContent,
        mobile: document.getElementById("mobile-training-note").textContent,
        footer: document.getElementById("footer-disclaimer").textContent,
        scDigits: document.getElementById("sc-digits").textContent,
        scMenu: document.getElementById("sc-menu").textContent,
        scEnter: document.getElementById("sc-enter").textContent,
        scArrows: document.getElementById("sc-arrows").textContent,
        scRange: document.getElementById("sc-range").textContent,
        scTxAck: document.getElementById("sc-tx-ack").textContent,
        scFkeys: document.getElementById("sc-fkeys").textContent,
        scFs: document.getElementById("sc-fs").textContent,
        rcuList: document.getElementById("help-rcu-list").textContent,
        sxgaList: document.getElementById("help-sxga-list").textContent,
      });
      const vi1 = snap();
      document.getElementById("btn-lang-toggle").click();
      const en = snap();
      document.getElementById("btn-lang-toggle").click();
      const vi2 = snap();
      return { vi1, en, vi2 };
    })()`);

    assert.equal(locRes.vi1.lang, "vi");
    assert.equal(locRes.en.lang, "en");
    assert.equal(locRes.vi2.lang, "vi");
    const LEGAL_NOTICE = "PUBLIC REFERENCE / NOT HARDWARE VALIDATED / TRAINING ONLY";
    assert.equal(locRes.vi1.legal, LEGAL_NOTICE);
    assert.equal(locRes.en.legal, LEGAL_NOTICE, "Legal [role='note'] banner MUST stay verbatim across EN/VI toggle");
    assert.equal(locRes.vi2.legal, LEGAL_NOTICE);
    for (const field of ["mobile", "footer", "scDigits", "scMenu", "scEnter", "scArrows", "scRange", "scTxAck", "scFkeys", "scFs", "rcuList", "sxgaList"]) {
      assert.notEqual(locRes.en[field], locRes.vi1[field], `BUG-UI-11: ${field} must localize to EN`);
      assert.equal(locRes.vi2[field], locRes.vi1[field], `BUG-UI-11: ${field} must restore cleanly back to VI`);
    }

    // ------------------------------------------------------------------
    // 14E [GAP-UI-08]: Fault injection — throwing AudioContext, rejecting Fullscreen, throwing localStorage
    // ------------------------------------------------------------------
    await cdp.evalJson(`(() => {
      // Inject rejecting Fullscreen & throwing localStorage
      const origReqFs = document.documentElement.requestFullscreen;
      document.documentElement.requestFullscreen = () => Promise.reject(new DOMException("NotAllowedError"));
      const origGet = Storage.prototype.getItem;
      const origSet = Storage.prototype.setItem;
      const origRem = Storage.prototype.removeItem;
      Storage.prototype.getItem = () => { throw new DOMException("SecurityError"); };
      Storage.prototype.setItem = () => { throw new DOMException("SecurityError"); };
      Storage.prototype.removeItem = () => { throw new DOMException("SecurityError"); };

      document.getElementById("btn-fullscreen").click();
      document.getElementById("btn-save-local").click();
      document.getElementById("btn-load-local").click();
      document.getElementById("btn-clear-local").click();
      document.getElementById("btn-audio-toggle").click();
      document.getElementById("btn-audio-toggle").click();

      // Restore originals cleanly
      document.documentElement.requestFullscreen = origReqFs;
      Storage.prototype.getItem = origGet;
      Storage.prototype.setItem = origSet;
      Storage.prototype.removeItem = origRem;
      return true;
    })()`);
    await sleep(60);
    // Also unit-test web/key-feedback.mjs directly with throwing & suspended AudioContext
    {
      const prevAC = globalThis.AudioContext;
      const prevWebkit = globalThis.webkitAudioContext;
      try {
        globalThis.AudioContext = undefined;
        globalThis.webkitAudioContext = undefined;
        const bMissing = createFcvHardwareBuzzer();
        assert.doesNotThrow(() => bMissing.play("key"));

        globalThis.AudioContext = class ThrowingAC {
          constructor() { throw new Error("Audio blocked"); }
        };
        const bThrow = createFcvHardwareBuzzer();
        assert.doesNotThrow(() => bThrow.play("alarm"));

        globalThis.AudioContext = class SuspendedAC {
          constructor() { this.state = "suspended"; this.currentTime = 0; this.destination = {}; }
          resume() { return Promise.reject(new Error("Autoplay blocked")); }
          createOscillator() {
            return {
              type: "sine",
              frequency: { setValueAtTime() {} },
              connect() {},
              start() {},
              stop() {},
            };
          }
          createGain() {
            return {
              gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
              connect() {},
            };
          }
        };
        const bSusp = createFcvHardwareBuzzer();
        assert.doesNotThrow(() => bSusp.play("power-on"));
      } finally {
        globalThis.AudioContext = prevAC;
        globalThis.webkitAudioContext = prevWebkit;
      }
    }

    // ------------------------------------------------------------------
    // 14G [GAP-UI-10]: Responsive Viewport Matrix (390..1440), mobile >=44px touch targets, prefers-reduced-motion & forced-colors
    // ------------------------------------------------------------------
    for (const [vw, vh] of [[390, 844], [700, 900], [1024, 768], [1280, 900], [1440, 960]]) {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: vw,
        height: vh,
        deviceScaleFactor: 1,
        mobile: vw <= 700,
      });
      const vpInfo = await cdp.evalJson(`(() => {
        const overflowX = document.documentElement.scrollWidth - window.innerWidth;
        let smallTouchTargets = [];
        if (window.innerWidth <= 700) {
          const btns = document.querySelectorAll(".hardware-key, .keypad-btn, .range-btn, .stby-tx-btn, .power-button, .pad-btn, .tb-btn, .d15-btn");
          for (const b of btns) {
            const r = b.getBoundingClientRect();
            if (r.width > 0 && r.height > 0 && (r.width < 43.5 || r.height < 43.5)) {
              smallTouchTargets.push({ id: b.id || b.className, w: Math.round(r.width), h: Math.round(r.height) });
            }
          }
        }
        return { overflowX, smallTouchTargets };
      })()`);
      assert.ok(vpInfo.overflowX <= 1, `Viewport ${vw}x${vh} had horizontal overflowX=${vpInfo.overflowX}`);
      if (vw === 390) {
        assert.deepEqual(vpInfo.smallTouchTargets, [], `Mobile 390x844 had buttons <44px: ${JSON.stringify(vpInfo.smallTouchTargets)}`);
      }
    }

    // Emulate prefers-reduced-motion: reduce
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    const rmStyle = await cdp.evalJson(`(() => {
      const cs = getComputedStyle(document.getElementById("btn-power"));
      return { transitionProperty: cs.transitionProperty, animationName: cs.animationName };
    })()`);
    assert.equal(rmStyle.transitionProperty, "none");
    assert.equal(rmStyle.animationName, "none");

    // Emulate forced-colors: active
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "forced-colors", value: "active" }],
    });
    const fcStyle = await cdp.evalJson(`(() => {
      const tabCs = getComputedStyle(document.getElementById("d15-tab-session"));
      const btnCs = getComputedStyle(document.getElementById("btn-power"));
      return { tabOutlineStyle: tabCs.outlineStyle, btnBorderWidth: btnCs.borderTopWidth };
    })()`);
    assert.equal(fcStyle.tabOutlineStyle, "solid");
    assert.notEqual(fcStyle.btnBorderWidth, "0px");

    const unhandled = await cdp.evalJson(`window.__t5Unhandled`);
    assert.deepEqual(unhandled, [], `Unexpected unhandledrejection events: ${JSON.stringify(unhandled)}`);
    assert.deepEqual(cdp.consoleErrors, [], `Unexpected console errors: ${JSON.stringify(cdp.consoleErrors)}`);
    assert.deepEqual(cdp.pageErrors, [], `Unexpected page errors: ${JSON.stringify(cdp.pageErrors)}`);
    assert.deepEqual(cdp.externalNetworkRequests, [], `Unexpected external requests: ${JSON.stringify(cdp.externalNetworkRequests)}`);
    assert.deepEqual(cdp.networkErrors, [], `Unexpected network errors: ${JSON.stringify(cdp.networkErrors)}`);
  } finally {
    await cdp.close();
    await srv.close();
  }
});
