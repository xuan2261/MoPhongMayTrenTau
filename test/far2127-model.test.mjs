import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  stableSerialize,
  snapshotEventData,
  fingerprint,
} from "../src/core/protocol.mjs";
import {
  createSession,
  dispatch,
  sessionHash,
  createReplayEnvelope,
  replay,
} from "../src/core/session.mjs";
import {
  createBridgeSession,
  dispatchBridgeInput,
  bridgeSessionHash,
  createBridgeReplay,
  replayBridgeSession,
} from "../src/core/device-runtime.mjs";
import {
  FAR2127_ID,
  FAR2127_PROFILE_REVISION,
  FAR2127_CONTROLS,
  FAR2127_HOLD_THRESHOLDS_MS,
  FAR2127_FIXTURES,
  FAR2127_RADAR_SPECS,
  FAR2127_SCREEN_GEOMETRY,
  FAR2127_SCREEN_BOXES,
  FAR2127_PICTURE_PRESETS,
  FAR2127_FKEY_MACROS,
  FAR2127_MAIN_MENU_TREE,
  FAR2127_RANGES_IMO,
  FAR2127_RANGES_NON_IMO,
  FAR2127_PALETTE_IDS,
  FAR2127_TARGET_LIST_SORT_KEYS,
} from "../src/devices/far2127/spec.mjs";
import {
  FAR2127_COASTAL_FAIRWAY_SCENARIO,
  FAR2127_CLUTTER_HARBOR_SCENARIO,
  FAR2127_OPEN_SEA_TRIAL_SCENARIO,
  FAR2127_SAR_SART_FAULTS_SCENARIO,
  FAR2127_BRIDGE_SYNC_SCENARIO,
} from "../src/devices/far2127/scenarios.mjs";
import { evaluateFar2127PolarEchoGrid } from "../src/devices/far2127/radar-signal.mjs";
import { verifyFar2127NmeaSentence, sortFar2127TargetList } from "../src/devices/far2127/arpa-ais.mjs";
import {
  FAR2127_SETTINGS_STORAGE_KEY,
  FAR2127_SETTINGS_SCHEMA_VERSION,
  FAR2127_SETTINGS_ALLOWLIST,
  FAR2127_MENU_ENTRY_ORDER_IDS,
  encodeFar2127Settings,
  decodeFar2127Settings,
  initialFar2127State,
  reduceFar2127,
  probeFar2127,
  buildFar2127RadarSignalState,
} from "../src/devices/far2127/model.mjs";
import { FAR2127_ADAPTER } from "../src/devices/far2127/adapter.mjs";
import { hasFar2127Key } from "../src/devices/far2127/i18n.mjs";

const ADAPTERS = [FAR2127_ADAPTER];

function assertDeepFrozen(value, seen = new WeakSet(), p = "root") {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return;
  if (typeof value === "function") return;
  if (seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, `expected ${p} to be frozen`);
  for (const k of Object.keys(value)) {
    assertDeepFrozen(value[k], seen, `${p}.${k}`);
  }
}

function assertCanonicalJsonTree(value, seen = new WeakSet(), p = "root") {
  if (value === null || typeof value === "boolean" || typeof value === "string") return;
  if (typeof value === "number") {
    assert.equal(Number.isFinite(value), true, `non-finite number at ${p}: ${value}`);
    assert.equal(Object.is(value, -0), false, `negative zero at ${p}`);
    return;
  }
  assert.equal(typeof value, "object", `forbidden type ${typeof value} at ${p}`);
  assert.equal(ArrayBuffer.isView(value), false, `TypedArray forbidden at ${p}`);
  assert.equal(value instanceof Map, false, `Map forbidden at ${p}`);
  assert.equal(value instanceof Set, false, `Set forbidden at ${p}`);
  assert.equal(seen.has(value), false, `cycle at ${p}`);
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assert.equal(Object.hasOwn(value, i), true, `sparse array at ${p}[${i}]`);
      assertCanonicalJsonTree(value[i], seen, `${p}[${i}]`);
    }
  } else {
    const proto = Object.getPrototypeOf(value);
    assert.ok(proto === Object.prototype || proto === null, `non-plain prototype at ${p}`);
    for (const k of Object.keys(value)) {
      assertCanonicalJsonTree(value[k], seen, `${p}.${k}`);
    }
  }
  seen.delete(value);
}

function sendDev(bridge, input, scenario) {
  return dispatchBridgeInput(bridge, ADAPTERS, FAR2127_ID, input, scenario);
}

function sendTick(bridge, steps, scenario) {
  return dispatchBridgeInput(bridge, ADAPTERS, "bridge", { kind: "tick", steps }, scenario);
}

function holdKey(bridge, control, durationMs, scenario) {
  let b = sendDev(bridge, { kind: "down", control }, scenario);
  b = sendDev(b, { kind: "up", control, durationMs }, scenario);
  return b;
}

function bootToTx(scenario = FAR2127_COASTAL_FAIRWAY_SCENARIO, opts = {}) {
  let b = createBridgeSession(ADAPTERS, scenario);
  if (opts.skipWarmup !== false) {
    b = sendDev(b, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, scenario);
  }
  if (opts.fastArpaAcq) {
    b = sendDev(b, { kind: "training-fixture", fixture: "fastArpaAcq", enabled: true }, scenario);
  }
  b = holdKey(b, "power", 200, scenario);
  if (opts.skipWarmup === false) {
    b = sendTick(b, 5, scenario);
  }
  b = sendDev(b, { kind: "press", control: "stby_tx" }, scenario);
  return b;
}

function devState(bridge) {
  return bridge.devices[FAR2127_ID].deviceState;
}

function moveToBox(bridge, boxId, scenario) {
  const box = FAR2127_SCREEN_BOXES.find(b => b.id === boxId);
  assert.ok(box, `missing box ${boxId}`);
  const x = box.x + Math.floor(box.w / 2);
  const y = box.y + Math.floor(box.h / 2);
  return sendDev(bridge, { kind: "touch", control: "trackball", x, y, phase: "move" }, scenario);
}

function openMenuItem(bridge, groupNum, itemIndex, scenario) {
  let b = sendDev(bridge, { kind: "press", control: "menu" }, scenario);
  b = sendDev(b, { kind: "keypad", control: "keypad", key: String(groupNum) }, scenario);
  for (let i = 0; i < itemIndex; i++) {
    b = sendDev(b, { kind: "pad", control: "cursor_pad", direction: "down" }, scenario);
  }
  return b;
}

test("1. Frozen FAR2127_ADAPTER contract, canonical initial state & pure source guardrails", () => {
  assertDeepFrozen(FAR2127_ADAPTER);
  assert.equal(FAR2127_ADAPTER.id, FAR2127_ID);
  assert.equal(FAR2127_ADAPTER.revision, FAR2127_PROFILE_REVISION);
  assert.equal(FAR2127_ADAPTER.controls.length, 49);
  assert.equal(FAR2127_ADAPTER.fixtures.length, 16);
  assert.deepEqual(FAR2127_ADAPTER.holdThresholdMs, FAR2127_HOLD_THRESHOLDS_MS);
  assert.equal(FAR2127_MENU_ENTRY_ORDER_IDS.length, 98);
  assert.equal(FAR2127_SETTINGS_SCHEMA_VERSION, 1);
  assert.ok(FAR2127_SETTINGS_STORAGE_KEY.includes("far2127"));
  assert.ok(Object.keys(FAR2127_SETTINGS_ALLOWLIST).length <= 256);

  const s1 = createSession(FAR2127_ADAPTER, FAR2127_COASTAL_FAIRWAY_SCENARIO);
  const b1 = createBridgeSession(ADAPTERS, FAR2127_COASTAL_FAIRWAY_SCENARIO);
  assert.equal(s1.meta.profileHash, b1.meta.deviceProfiles[0].profileHash);

  const init = initialFar2127State();
  assertCanonicalJsonTree(init);
  assert.equal(typeof stableSerialize(init), "string");
  const probe = probeFar2127(init);
  assertCanonicalJsonTree(probe);
  assert.equal(typeof stableSerialize(probe), "string");
  snapshotEventData(probe, { freeze: true });

  // Verify strict isolation and zero banned APIs across src/devices/far2127/{model,adapter,lessons}.mjs
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  for (const rel of [
    "src/devices/far2127/model.mjs",
    "src/devices/far2127/adapter.mjs",
    "src/devices/far2127/lessons.mjs",
  ]) {
    const src = fs.readFileSync(path.join(rootDir, rel), "utf8");
    assert.doesNotMatch(src, /from\s+["'][^"']*(fcv588|mdc2060)/i, `${rel} must not import sibling devices`);
    assert.doesNotMatch(src, /\b(Math\.random|Date\.now|performance\.now|import\.meta|eval\s*\(|new\s+Function|fetch\s*\(|WebSocket|XMLHttpRequest)\b/, `${rel} contains banned API`);
    assert.doesNotMatch(src, /from\s+["']node:/, `${rel} must not import Node builtins`);
  }
});

test("2. Power on/off, authentic 180s & fast 5s warm-up, ON/TX time & world clock isolation (F01-F03, E01-E02)", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let b = createBridgeSession(ADAPTERS, scen);

  // E02: World clock advances even while OFF
  b = sendTick(b, 4, scen);
  assert.equal(b.maritimeWorld.simTick, 4);
  assert.equal(probeFar2127(devState(b)).simTick, 4);
  assert.equal(probeFar2127(devState(b)).powerState, "off");
  assert.equal(probeFar2127(devState(b)).onTimeSec, 0);

  // skipWarmup while OFF does NOT boot
  b = sendDev(b, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, scen);
  assert.equal(probeFar2127(devState(b)).powerState, "off");
  b = sendDev(b, { kind: "training-fixture", fixture: "skipWarmup", enabled: false }, scen);

  // Authentic 180s warm-up
  b = holdKey(b, "power", 200, scen);
  assert.equal(probeFar2127(devState(b)).powerState, "warmup");
  assert.equal(probeFar2127(devState(b)).warmupRemainingSec, 180);

  // E01: stby_tx blocked during warmup
  b = sendDev(b, { kind: "press", control: "stby_tx" }, scen);
  assert.equal(probeFar2127(devState(b)).powerState, "warmup");
  assert.equal(probeFar2127(devState(b)).statusCue, "power.txBlockedWarmup");

  // Step 175 ticks -> still warmup (5s left); ON TIME accrues, TX TIME stays 0
  for (let i = 0; i < 8; i++) b = sendTick(b, 20, scen);
  b = sendTick(b, 15, scen);
  assert.equal(probeFar2127(devState(b)).powerState, "warmup");
  assert.equal(probeFar2127(devState(b)).warmupRemainingSec, 5);
  assert.equal(probeFar2127(devState(b)).onTimeSec, 175);
  assert.equal(probeFar2127(devState(b)).txTimeSec, 0);

  // Final 5 ticks -> strictly standby (never skips straight to transmit!)
  b = sendTick(b, 5, scen);
  assert.equal(probeFar2127(devState(b)).powerState, "standby");
  assert.equal(probeFar2127(devState(b)).warmupRemainingSec, 0);
  assert.equal(probeFar2127(devState(b)).onTimeSec, 180);
  assert.equal(probeFar2127(devState(b)).txTimeSec, 0);

  // Enter TX -> TX TIME & sweepAzimuthDeg accrue
  b = sendDev(b, { kind: "press", control: "stby_tx" }, scen);
  assert.equal(probeFar2127(devState(b)).powerState, "transmit");
  b = sendTick(b, 3, scen);
  assert.equal(probeFar2127(devState(b)).onTimeSec, 183);
  assert.equal(probeFar2127(devState(b)).txTimeSec, 3);
  assert.ok(probeFar2127(devState(b)).sweepAzimuthDeg > 0);

  // fastWarmup mid-warmup clamps to 5s
  let b2 = createBridgeSession(ADAPTERS, scen);
  b2 = holdKey(b2, "power", 200, scen);
  assert.equal(probeFar2127(devState(b2)).warmupRemainingSec, 180);
  b2 = sendDev(b2, { kind: "training-fixture", fixture: "fastWarmup", enabled: true }, scen);
  assert.equal(probeFar2127(devState(b2)).warmupRemainingSec, 5);
  b2 = sendTick(b2, 5, scen);
  assert.equal(probeFar2127(devState(b2)).powerState, "standby");
});

test("3. All 5 hold keys, strict > threshold, ui-tick cutoff, clock-skew guard & cancel safety (E10)", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let b = bootToTx(scen);

  // Direct "press" on any of the 5 hold keys is rejected by core protocol
  for (const ctrl of ["power", "hl_off", "index_line", "cancel_trails", "target_cancel"]) {
    assert.throws(() => sendDev(b, { kind: "press", control: ctrl }, scen));
  }

  // power: exactly 3000ms is SHORT (stays powered); 3001ms is LONG (powers off)
  b = holdKey(b, "power", 3000, scen);
  assert.equal(probeFar2127(devState(b)).powerState, "transmit");
  b = holdKey(b, "power", 3001, scen);
  assert.equal(probeFar2127(devState(b)).powerState, "off");

  // Re-boot & test ui-tick > 3000ms immediate power-off + clock-skew short up(2950) swallowed
  b = holdKey(b, "power", 200, scen);
  b = sendDev(b, { kind: "press", control: "stby_tx" }, scen);
  b = sendDev(b, { kind: "down", control: "power" }, scen);
  b = sendDev(b, { kind: "ui-tick", elapsedMs: 3000 }, scen);
  assert.equal(probeFar2127(devState(b)).powerState, "transmit");
  b = sendDev(b, { kind: "ui-tick", elapsedMs: 1 }, scen);
  assert.equal(probeFar2127(devState(b)).powerState, "off");
  // Clock-skew short up after ui-tick cutoff must NOT reboot!
  b = sendDev(b, { kind: "up", control: "power", durationMs: 2950 }, scen);
  assert.equal(probeFar2127(devState(b)).powerState, "off");

  // Re-boot & test power cancel preserves open menu intact
  b = holdKey(b, "power", 200, scen);
  b = sendDev(b, { kind: "press", control: "stby_tx" }, scen);
  b = sendDev(b, { kind: "press", control: "menu" }, scen);
  b = sendDev(b, { kind: "down", control: "power" }, scen);
  b = sendDev(b, { kind: "ui-tick", elapsedMs: 2000 }, scen);
  b = sendDev(b, { kind: "cancel", control: "power" }, scen);
  assert.equal(probeFar2127(devState(b)).powerState, "transmit");
  assert.equal(probeFar2127(devState(b)).menuOpen, true);
  b = sendDev(b, { kind: "press", control: "menu" }, scen);

  // hl_off: down hides, up or cancel restores immediately
  b = sendDev(b, { kind: "down", control: "hl_off" }, scen);
  assert.equal(probeFar2127(devState(b)).hlOffHeld, true);
  b = sendDev(b, { kind: "cancel", control: "hl_off" }, scen);
  assert.equal(probeFar2127(devState(b)).hlOffHeld, false);
  b = sendDev(b, { kind: "down", control: "hl_off" }, scen);
  assert.equal(probeFar2127(devState(b)).hlOffHeld, true);
  b = sendDev(b, { kind: "up", control: "hl_off", durationMs: 200 }, scen);
  assert.equal(probeFar2127(devState(b)).hlOffHeld, false);

  // index_line: short cycles PI1->PI2->PI3->PI4; long toggles PI OFF/ON remembering last set; cancel no-ops
  b = holdKey(b, "index_line", 300, scen);
  assert.equal(probeFar2127(devState(b)).piActiveSet, "PI1");
  b = holdKey(b, "index_line", 800, scen);
  assert.equal(probeFar2127(devState(b)).piActiveSet, "PI2");
  b = holdKey(b, "index_line", 801, scen);
  assert.equal(probeFar2127(devState(b)).piActiveSet, "OFF");
  b = holdKey(b, "index_line", 900, scen);
  assert.equal(probeFar2127(devState(b)).piActiveSet, "PI2");
  b = sendDev(b, { kind: "down", control: "index_line" }, scen);
  b = sendDev(b, { kind: "cancel", control: "index_line" }, scen);
  assert.equal(probeFar2127(devState(b)).piActiveSet, "PI2");

  // cancel_trails: short cycles trail time; long (>800ms) erases trails; cancel no-ops
  const tBefore = probeFar2127(devState(b)).trailTime;
  b = holdKey(b, "cancel_trails", 400, scen);
  assert.notEqual(probeFar2127(devState(b)).trailTime, tBefore);
  const epochBefore = probeFar2127(devState(b)).trailEraseEpoch;
  b = holdKey(b, "cancel_trails", 801, scen);
  assert.equal(probeFar2127(devState(b)).trailEraseEpoch, epochBefore + 1);
  b = sendDev(b, { kind: "down", control: "cancel_trails" }, scen);
  b = sendDev(b, { kind: "cancel", control: "cancel_trails" }, scen);
  assert.equal(probeFar2127(devState(b)).trailEraseEpoch, epochBefore + 1);

  // target_cancel: acquire 2 TT, short cancels 1, long (>1200ms) cancels ALL, cancel no-ops
  b = sendTick(b, 1, scen);
  b = sendDev(b, { kind: "press", control: "acq" }, scen);
  b = sendDev(b, { kind: "press", control: "acq" }, scen);
  b = sendDev(b, { kind: "press", control: "acq" }, scen);
  assert.equal(probeFar2127(devState(b)).arpaCount, 3);
  b = holdKey(b, "target_cancel", 1200, scen);
  assert.equal(probeFar2127(devState(b)).arpaCount, 2);
  b = sendDev(b, { kind: "down", control: "target_cancel" }, scen);
  b = sendDev(b, { kind: "cancel", control: "target_cancel" }, scen);
  assert.equal(probeFar2127(devState(b)).arpaCount, 2);
  b = holdKey(b, "target_cancel", 1201, scen);
  assert.equal(probeFar2127(devState(b)).arpaCount, 0);
});

test("4. Dual RCU-014 <-> RCU-015 live switch preserves radar, world & ARPA state (F05)", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let b = bootToTx(scen);
  b = sendTick(b, 1, scen);
  b = sendDev(b, { kind: "press", control: "acq" }, scen);
  const worldBefore = fingerprint(b.maritimeWorld);
  const rangeBefore = probeFar2127(devState(b)).rangeNm;
  const arpaBefore = fingerprint(devState(b).arpaAis);

  b = sendDev(b, { kind: "press", control: "rcu_switch" }, scen);
  assert.equal(probeFar2127(devState(b)).rcuVariant, "RCU-015");
  assert.equal(fingerprint(b.maritimeWorld), worldBefore);
  assert.equal(probeFar2127(devState(b)).rangeNm, rangeBefore);
  assert.equal(fingerprint(devState(b).arpaAis), arpaBefore);

  b = sendDev(b, { kind: "press", control: "rcu_switch" }, scen);
  assert.equal(probeFar2127(devState(b)).rcuVariant, "RCU-014");
});

test("5. Ranges (11 IMO / 18 NON-IMO), automatic pulse clamping (E11), units & range-change trail reset (F13)", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let b = bootToTx(scen);

  // Range change increments trailEraseEpoch and walks up to max IMO range (96 NM) -> pulse clamps to L
  const epochBeforeRange = probeFar2127(devState(b)).trailEraseEpoch;
  b = sendDev(b, { kind: "press", control: "range_plus" }, scen);
  assert.equal(probeFar2127(devState(b)).trailEraseEpoch, epochBeforeRange + 1);
  for (let i = 0; i < 11; i++) b = sendDev(b, { kind: "press", control: "range_plus" }, scen);
  assert.equal(probeFar2127(devState(b)).rangeNm, 96);
  assert.equal(probeFar2127(devState(b)).pulseLength, "L");

  // Walk down to 3 NM -> pulse clamps from L to M2; down to 0.125 NM -> S1
  const seenImo = new Set([probeFar2127(devState(b)).rangeNm]);
  for (let i = 0; i < 12; i++) {
    b = sendDev(b, { kind: "press", control: "range_minus" }, scen);
    seenImo.add(probeFar2127(devState(b)).rangeNm);
  }
  assert.equal(seenImo.size, FAR2127_RANGES_IMO.length);
  assert.equal(probeFar2127(devState(b)).rangeNm, 0.125);
  assert.equal(probeFar2127(devState(b)).pulseLength, "S1");

  // Switch to NON_IMO via Menu 6.7 -> walk all 18 ranges up to 120 NM
  b = openMenuItem(b, 6, 6, scen);
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
  b = sendDev(b, { kind: "pad", control: "cursor_pad", direction: "up" }, scen);
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
  b = sendDev(b, { kind: "press", control: "menu" }, scen);
  assert.equal(probeFar2127(devState(b)).menuOpen, false);
  assert.equal(probeFar2127(devState(b)).rangeSet, "NON_IMO");

  const seenNonImo = new Set([probeFar2127(devState(b)).rangeNm]);
  for (let i = 0; i < 20; i++) {
    b = sendDev(b, { kind: "press", control: "range_plus" }, scen);
    seenNonImo.add(probeFar2127(devState(b)).rangeNm);
  }
  assert.equal(seenNonImo.size, FAR2127_RANGES_NON_IMO.length);
  assert.equal(probeFar2127(devState(b)).rangeNm, 120);

  // Switch back NON_IMO (120 NM) -> IMO snaps cleanly to 96 NM
  b = openMenuItem(b, 6, 6, scen);
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
  b = sendDev(b, { kind: "pad", control: "cursor_pad", direction: "up" }, scen);
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
  assert.equal(probeFar2127(devState(b)).rangeSet, "IMO");
  assert.equal(probeFar2127(devState(b)).rangeNm, 96);
});

test("6. Presentation modes, TM 75% auto-reset, tick associativity, stabilization & HDG/SPD/GPS fail-closed (F14-F15, E04)", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let b = bootToTx(scen);
  b = sendTick(b, 1, scen);

  // Cycle HU -> HU_TB -> CU -> NU -> STERN_UP -> HU
  const modes = [probeFar2127(devState(b)).presentationMode];
  for (let i = 0; i < 4; i++) {
    b = sendDev(b, { kind: "press", control: "mode" }, scen);
    modes.push(probeFar2127(devState(b)).presentationMode);
  }
  assert.deepEqual(modes, ["HU", "HU_TB", "CU", "NU", "STERN_UP"]);

  // Switch to NU + TM on 0.125 NM so TM progresses quickly & auto-resets at 75%
  b = sendDev(b, { kind: "press", control: "mode" }, scen); // HU
  b = sendDev(b, { kind: "press", control: "mode" }, scen); // HU_TB
  b = sendDev(b, { kind: "press", control: "mode" }, scen); // CU
  b = sendDev(b, { kind: "press", control: "mode" }, scen); // NU
  for (let i = 0; i < 6; i++) b = sendDev(b, { kind: "press", control: "range_minus" }, scen);
  assert.equal(probeFar2127(devState(b)).rangeNm, 0.125);
  b = moveToBox(b, "tm_rm", scen);
  b = sendDev(b, { kind: "press", control: "tb_left" }, scen);
  assert.equal(probeFar2127(devState(b)).effectiveMotionMode, "TM");

  // Tick associativity: 20x1 vs 1x20 gives identical TM origin
  let bA = b;
  for (let i = 0; i < 20; i++) bA = sendTick(bA, 1, scen);
  let bB = sendTick(b, 20, scen);
  assert.deepEqual(devState(bA).tmOriginNm, devState(bB).tmOriginNm);

  // Continue advancing until 75% auto-reset triggers
  let prevX = devState(bA).tmOriginNm.xFrac;
  let sawReset = false;
  for (let i = 0; i < 8; i++) {
    bA = sendTick(bA, 10, scen);
    if (devState(bA).tmOriginNm.xFrac < prevX) sawReset = true;
    prevX = devState(bA).tmOriginNm.xFrac;
  }
  assert.equal(sawReset, true, "TM origin must auto-reset at 75% edge");

  // E04: headingSensorFault forces HU RM, REL vectors, R bearing, null off-origin cursor lat/lon, GYRO alarm
  bA = sendDev(bA, { kind: "press", control: "vector_mode" }, scen); // TRUE
  bA = sendDev(bA, { kind: "touch", control: "trackball", x: 620, y: 400, phase: "move" }, scen);
  assert.notEqual(probeFar2127(devState(bA)).cursorLat, null);
  bA = sendDev(bA, { kind: "training-fixture", fixture: "headingSensorFault", enabled: true }, scen);
  const pHdgFault = probeFar2127(devState(bA));
  assert.equal(pHdgFault.effectivePresentationMode, "HU");
  assert.equal(pHdgFault.effectiveMotionMode, "RM");
  assert.equal(pHdgFault.effectiveVectorMode, "REL");
  assert.equal(pHdgFault.ebl1Ref, "R");
  assert.equal(pHdgFault.cursorLat, null);
  assert.equal(pHdgFault.noCpaTcpaWarning, true);
  assert.ok(pHdgFault.activeAlarmIds.includes("hdgFault"));

  // Recover headingSensorFault -> restores NU TM & T ref cleanly!
  bA = sendDev(bA, { kind: "training-fixture", fixture: "headingSensorFault", enabled: false }, scen);
  assert.equal(probeFar2127(devState(bA)).effectivePresentationMode, "NU");
  assert.equal(probeFar2127(devState(bA)).effectiveMotionMode, "TM");
  assert.equal(probeFar2127(devState(bA)).ebl1Ref, "T");

  // speedSensorFault -> RM fallback & LOG alarm
  bA = sendDev(bA, { kind: "training-fixture", fixture: "speedSensorFault", enabled: true }, scen);
  assert.equal(probeFar2127(devState(bA)).effectiveMotionMode, "RM");
  assert.equal(probeFar2127(devState(bA)).effectiveSpeedSource, "MAN");
  assert.ok(probeFar2127(devState(bA)).activeAlarmIds.includes("spdFault"));

  // gpsSensorFault -> blanks cursor lat/lon & GPS alarm
  bA = sendDev(bA, { kind: "training-fixture", fixture: "gpsSensorFault", enabled: true }, scen);
  assert.equal(probeFar2127(devState(bA)).cursorLat, null);
  assert.ok(probeFar2127(devState(bA)).activeAlarmIds.includes("gpsFault"));
});

test("7. Off-Center (<=75%) & 2x Zoom mutual exclusions and range/TM guards (F16)", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let b = bootToTx(scen);

  // Move cursor near edge of PPI -> off_center clamps <= 0.75
  b = sendDev(b, { kind: "touch", control: "trackball", x: 910, y: 512, phase: "move" }, scen);
  b = sendDev(b, { kind: "press", control: "off_center" }, scen);
  assert.equal(probeFar2127(devState(b)).offCenterActive, true);
  assert.ok(probeFar2127(devState(b)).offCenterFrac <= 0.75);

  // Enabling 2x Zoom disables Off-Center (mutually exclusive)
  b = moveToBox(b, "zoom", scen);
  b = sendDev(b, { kind: "press", control: "tb_left" }, scen);
  assert.equal(probeFar2127(devState(b)).zoomActive, true);
  assert.equal(probeFar2127(devState(b)).offCenterActive, false);

  // Stepping range down to 0.125 NM auto-clears Zoom and blocks re-enabling
  for (let i = 0; i < 6; i++) b = sendDev(b, { kind: "press", control: "range_minus" }, scen);
  assert.equal(probeFar2127(devState(b)).rangeNm, 0.125);
  assert.equal(probeFar2127(devState(b)).zoomActive, false);
  b = moveToBox(b, "zoom", scen);
  b = sendDev(b, { kind: "press", control: "tb_left" }, scen);
  assert.equal(probeFar2127(devState(b)).zoomActive, false);

  // Stepping range up to max range (96 NM) blocks Off-Center
  for (let i = 0; i < 12; i++) b = sendDev(b, { kind: "press", control: "range_plus" }, scen);
  assert.equal(probeFar2127(devState(b)).rangeNm, 96);
  b = sendDev(b, { kind: "press", control: "off_center" }, scen);
  assert.equal(probeFar2127(devState(b)).offCenterActive, false);
});

test("8. Rotary knobs, E03 Gain/Clutter non-mutation, all 13 PICTURE presets & E12 SART save/restore (F07, F18-F19)", () => {
  const scen = FAR2127_CLUTTER_HARBOR_SCENARIO;
  let b = bootToTx(scen);
  b = sendTick(b, 1, scen);
  b = sendDev(b, { kind: "press", control: "acq" }, scen);
  b = sendTick(b, 1, scen);

  // E03: Adjusting GAIN, A/C SEA, A/C RAIN never mutates worldState or ARPA kinematics
  const worldSnap = fingerprint(b.maritimeWorld);
  const ttBefore = devState(b).arpaAis.arpaTargets[0];
  b = sendDev(b, { kind: "analog", control: "gain", value: 78 }, scen);
  b = sendDev(b, { kind: "rotate", control: "ac_sea", steps: 10 }, scen);
  b = sendDev(b, { kind: "push", control: "ac_sea" }, scen); // AUTO
  b = sendDev(b, { kind: "analog", control: "ac_rain", value: 42 }, scen);
  b = sendDev(b, { kind: "push", control: "ac_rain" }, scen); // AUTO
  b = sendDev(b, { kind: "analog", control: "tune", value: 50 }, scen);
  b = sendDev(b, { kind: "analog", control: "brill", value: 5 }, scen); // clamps to 20% floor!
  assert.equal(probeFar2127(devState(b)).screenBrillPct, 20);
  assert.equal(fingerprint(b.maritimeWorld), worldSnap);
  assert.deepEqual(devState(b).arpaAis.arpaTargets[0], ttBefore);

  // Verify all 13 PICTURE presets sync IR/ES/EAV/noiseRej/wiper immediately
  b = moveToBox(b, "picture", scen);
  for (let i = 0; i < FAR2127_PICTURE_PRESETS.length; i++) {
    const p = probeFar2127(devState(b));
    const spec = FAR2127_PICTURE_PRESETS.find(x => x.id === p.picturePreset);
    assert.ok(spec);
    assert.equal(p.ir, String(spec.ir));
    assert.equal(p.es, String(spec.es));
    assert.equal(p.eav, String(spec.eav));
    assert.equal(p.noiseRej, spec.noiseRej);
    assert.equal(p.wiper, String(spec.wiper));
    b = sendDev(b, { kind: "press", control: "tb_left" }, scen);
  }

  // E12: SART OFF -> ON -> OFF saves and restores exact pre-SART DSP + range + pulse bit-for-bit
  b = sendDev(b, { kind: "press", control: "range_minus" }, scen); // 3 NM
  b = sendDev(b, { kind: "analog", control: "gain", value: 68 }, scen);
  b = sendDev(b, { kind: "push", control: "ac_sea" }, scen); // MAN
  b = sendDev(b, { kind: "analog", control: "ac_sea", value: 34 }, scen);
  const preSart = {
    rangeNm: devState(b).rangeNm,
    pulseLength: devState(b).pulseLength,
    dsp: { ...devState(b).dsp, sartMode: false, sartSavedDsp: null },
  };
  // Enable SART via Menu 1.8
  b = openMenuItem(b, 1, 7, scen);
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
  b = sendDev(b, { kind: "pad", control: "cursor_pad", direction: "up" }, scen);
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
  assert.equal(probeFar2127(devState(b)).sartMode, true);
  assert.equal(probeFar2127(devState(b)).rangeNm, 12);
  assert.equal(probeFar2127(devState(b)).ir, "OFF");
  assert.equal(probeFar2127(devState(b)).acSea, 0);
  assert.equal(probeFar2127(devState(b)).sartHasSavedDsp, true);

  // Disable SART -> exact bit-for-bit restore!
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
  b = sendDev(b, { kind: "pad", control: "cursor_pad", direction: "down" }, scen);
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
  assert.equal(probeFar2127(devState(b)).sartMode, false);
  assert.equal(devState(b).rangeNm, preSart.rangeNm);
  assert.equal(devState(b).pulseLength, preSart.pulseLength);
  assert.deepEqual(devState(b).dsp, preSart.dsp);
});

test("9. Dual EBL1/2, VRM1/2, EBL OFFSET linked target-to-target measurement & PI/Drop Marks (F21-F24, E09)", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let b = bootToTx(scen);
  b = sendTick(b, 1, scen);

  // EBL1 & EBL2 + VRM1 & VRM2
  b = sendDev(b, { kind: "press", control: "ebl_on" }, scen);
  b = sendDev(b, { kind: "rotate", control: "ebl", steps: 15 }, scen);
  b = sendDev(b, { kind: "press", control: "ebl_on" }, scen);
  b = sendDev(b, { kind: "analog", control: "ebl", value: 120 }, scen);
  assert.equal(probeFar2127(devState(b)).ebl1Active, true);
  assert.equal(probeFar2127(devState(b)).ebl2Active, true);
  assert.equal(probeFar2127(devState(b)).ebl2Deg, 120);

  b = sendDev(b, { kind: "press", control: "vrm_on" }, scen);
  b = sendDev(b, { kind: "analog", control: "vrm", value: 2.5 }, scen);
  b = sendDev(b, { kind: "press", control: "vrm_on" }, scen);
  assert.equal(probeFar2127(devState(b)).vrm1Active, true);
  assert.equal(probeFar2127(devState(b)).vrm1Nm, 2.5);
  assert.equal(probeFar2127(devState(b)).vrm2Active, true);

  // E09: EBL OFFSET detaches origin to cursor & measures linked vector to new cursor position
  b = sendDev(b, { kind: "touch", control: "trackball", x: 600, y: 412, phase: "move" }, scen);
  b = sendDev(b, { kind: "press", control: "ebl_offset" }, scen);
  assert.equal(probeFar2127(devState(b)).eblOffsetActive, true);
  assert.ok(probeFar2127(devState(b)).eblOffsetRangeNm > 0.5);
  b = sendDev(b, { kind: "touch", control: "trackball", x: 700, y: 512, phase: "move" }, scen);
  assert.ok(probeFar2127(devState(b)).eblOffsetMeasuredRangeNm > 0.5);
  // Reflected in $RARSD after tick
  b = sendTick(b, 1, scen);
  const rsd = devState(b).nmeaOut.find(s => s.startsWith("$RARSD,"));
  assert.ok(rsd && verifyFar2127NmeaSentence(rsd));
  // Toggle EBL OFFSET off -> restores origin to (0,0)
  b = sendDev(b, { kind: "press", control: "ebl_offset" }, scen);
  assert.equal(probeFar2127(devState(b)).eblOffsetActive, false);
  assert.equal(probeFar2127(devState(b)).eblOffsetRangeNm, 0);

  // Drop marks bounded <= 40
  for (let i = 0; i < 45; i++) {
    b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
  }
  assert.equal(probeFar2127(devState(b)).dropMarkCount, 40);
});

test("10. All 51 SXGA interactive boxes (128 unique actions, 143 genuine dispatches) & live Guidance Box parity (F06, F11)", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let b = bootToTx(scen);
  b = sendTick(b, 1, scen);
  b = sendDev(b, { kind: "press", control: "acq" }, scen);
  b = sendTick(b, 1, scen);

  const dispatchedActions = new Set();
  let dispatchedCount = 0;

  for (const box of FAR2127_SCREEN_BOXES) {
    // Ensure overlays/menus are closed and radar is transmitting before hovering each box
    while (devState(b).menu.open) {
      b = sendDev(b, { kind: "press", control: "menu" }, scen);
    }
    if (devState(b).targetListOpen) {
      b = sendDev(b, { kind: "press", control: "target_list" }, scen);
    }
    if (devState(b).powerState === "standby") {
      b = sendDev(b, { kind: "press", control: "stby_tx" }, scen);
    }

    b = moveToBox(b, box.id, scen);
    const p = probeFar2127(devState(b));
    assert.equal(p.cursorRegion, "box", `box ${box.id} hit region`);
    assert.equal(p.cursorHoverBoxId, box.id, `box ${box.id} hover id`);
    assert.equal(p.guidanceBoxId, box.id);
    assert.equal(p.guidanceLeftAction, box.leftAction || "guidance.action.none");
    assert.equal(p.guidanceWheelAction, box.wheelAction || "guidance.action.none");
    assert.equal(p.guidanceRightAction, box.rightAction || "guidance.action.none");

    // 1. Left-click action (always genuinely dispatched)
    if (box.leftAction) {
      b = sendDev(b, { kind: "press", control: "tb_left" }, scen);
      dispatchedActions.add(box.leftAction);
      dispatchedCount += 1;
      if (box.id === "menu") {
        assert.equal(devState(b).menu.open, true, "menu.toggle via tb_left must open menu");
      } else {
        assert.equal(devState(b).menu.open, false, `box ${box.id} leftAction must not unexpectedly open menu`);
      }
      if (box.id === "target_list") {
        assert.equal(devState(b).targetListOpen, true, "targetList.toggle via tb_left must open target list");
      } else {
        assert.equal(devState(b).targetListOpen, false, `box ${box.id} leftAction must not unexpectedly open target list`);
      }
    }

    // 2. Wheel action (always genuinely dispatched — NO skip guard, NO else-if padding!)
    //    - menu: menu.open === true -> tb_wheel dispatches menu.scroll (advances menuGroupIndex)
    //    - target_list: targetListOpen === true -> tb_wheel dispatches targetList.cycleSort (advances targetListSort)
    //    - all other boxes: overlays verified closed -> tb_wheel dispatches box.wheelAction directly
    if (box.wheelAction) {
      const beforeWheel = probeFar2127(devState(b));
      b = sendDev(b, { kind: "rotate", control: "tb_wheel", steps: 1 }, scen);
      dispatchedActions.add(box.wheelAction);
      dispatchedCount += 1;
      const afterWheel = probeFar2127(devState(b));
      if (box.id === "menu") {
        assert.equal(devState(b).menu.open, true, "menu must remain open while dispatching menu.scroll");
        assert.equal(
          afterWheel.menuGroupIndex,
          (beforeWheel.menuGroupIndex + 1) % FAR2127_MAIN_MENU_TREE.length,
          "menu.scroll via tb_wheel must advance menuGroupIndex"
        );
      } else if (box.id === "target_list") {
        assert.equal(devState(b).targetListOpen, true, "target list must remain open while dispatching targetList.cycleSort");
        assert.notEqual(
          afterWheel.targetListSort,
          beforeWheel.targetListSort,
          "targetList.cycleSort via tb_wheel must cycle targetListSort"
        );
      }
    }

    // 3. Right-click action (always genuinely dispatched while overlay stays open for menu/target_list!)
    if (box.rightAction) {
      if (box.id === "menu") {
        assert.equal(devState(b).menu.open, true, "menu must remain open before tb_right (menu.close)");
      } else {
        assert.equal(devState(b).menu.open, false, `box ${box.id} must not have menu open before tb_right`);
      }
      if (box.id === "target_list") {
        assert.equal(devState(b).targetListOpen, true, "target list must remain open before tb_right (targetList.close)");
      } else {
        assert.equal(devState(b).targetListOpen, false, `box ${box.id} must not have target list open before tb_right`);
      }
      b = moveToBox(b, box.id, scen);
      b = sendDev(b, { kind: "press", control: "tb_right" }, scen);
      dispatchedActions.add(box.rightAction);
      dispatchedCount += 1;
      if (box.id === "menu") {
        assert.equal(devState(b).menu.open, false, "menu.close via tb_right must close open menu");
      }
      if (box.id === "target_list") {
        assert.equal(devState(b).targetListOpen, false, "targetList.close via tb_right must close open target list");
      }
    }

    assertCanonicalJsonTree(probeFar2127(devState(b)));

    // Cleanly reset any overlay opened by box.rightAction (e.g. *.menu, menu.openNavData, guidance menu.toggle)
    while (devState(b).menu.open) {
      b = sendDev(b, { kind: "press", control: "menu" }, scen);
    }
    if (devState(b).targetListOpen) {
      b = sendDev(b, { kind: "press", control: "target_list" }, scen);
    }
    if (devState(b).powerState === "standby") {
      b = sendDev(b, { kind: "press", control: "stby_tx" }, scen);
    }
  }

  assert.equal(FAR2127_SCREEN_BOXES.length, 51);
  assert.equal(dispatchedCount, 143);
  assert.equal(dispatchedActions.size, 128);
});

test("11. All 18 F-key macros, dual-function numeric keypad & Self-Test / Panel Test / LCD Test / Factory Reset (F09-F10, F33-F34)", () => {
  const scen = FAR2127_SAR_SART_FAULTS_SCENARIO;
  let b = bootToTx(scen);
  b = sendTick(b, 1, scen);

  // Test all 18 F-key macros by restoring f1Macro on a clean booted session and pressing f1
  for (let idx = 0; idx < FAR2127_FKEY_MACROS.length; idx++) {
    const macro = FAR2127_FKEY_MACROS[idx];
    let t = createBridgeSession(ADAPTERS, scen);
    t = sendDev(t, { kind: "restore-settings", settings: { f1Macro: macro } }, scen);
    t = sendDev(t, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, scen);
    t = holdKey(t, "power", 200, scen);
    t = sendDev(t, { kind: "press", control: "stby_tx" }, scen);
    t = sendTick(t, 1, scen);
    const before = probeFar2127(devState(t));
    t = sendDev(t, { kind: "press", control: "f1" }, scen);
    const after = probeFar2127(devState(t));
    assert.notEqual(fingerprint(before), fingerprint(after), `F-key macro ${macro} must produce observable effect`);
  }

  // Dual-function keypad "1".."9", "0" when menu closed — verify every digit mutates radar state
  for (const digit of ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"]) {
    const fpBefore = fingerprint(devState(b));
    b = sendDev(b, { kind: "keypad", control: "keypad", key: digit }, scen);
    assert.notEqual(fingerprint(devState(b)), fpBefore, `keypad digit ${digit} must mutate state`);
  }
  if (devState(b).targetListOpen) b = sendDev(b, { kind: "press", control: "target_list" }, scen);

  // Self-Test, Panel Test & LCD Test mutate ZERO saved settings!
  const savedSettingsBeforeTests = encodeFar2127Settings(devState(b));

  // Self-Test (Menu 9.2)
  b = openMenuItem(b, 9, 1, scen);
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
  assert.equal(probeFar2127(devState(b)).selfTestMode, "self-test");
  assert.equal(probeFar2127(devState(b)).selfTestStatus, "PASS");
  b = sendDev(b, { kind: "press", control: "menu" }, scen);
  assert.equal(probeFar2127(devState(b)).selfTestMode, "none");

  // Panel Test (Menu 9.3)
  b = openMenuItem(b, 9, 2, scen);
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
  assert.equal(probeFar2127(devState(b)).selfTestMode, "panel-test");
  b = sendDev(b, { kind: "press", control: "range_plus" }, scen);
  b = sendDev(b, { kind: "keypad", control: "keypad", key: "5" }, scen);
  assert.equal(probeFar2127(devState(b)).panelTestLastControl, "keypad:5");
  assert.equal(probeFar2127(devState(b)).panelTestPressCount, 2);
  b = sendDev(b, { kind: "press", control: "menu" }, scen);

  // LCD Color Pattern Test (Menu 9.4)
  b = openMenuItem(b, 9, 3, scen);
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
  assert.equal(probeFar2127(devState(b)).selfTestMode, "lcd-test");
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
  assert.equal(probeFar2127(devState(b)).lcdTestPatternIndex, 1);
  b = sendDev(b, { kind: "press", control: "menu" }, scen);

  assert.equal(encodeFar2127Settings(devState(b)), savedSettingsBeforeTests);

  // PM-31 nominal vs -10 dB pmDegraded
  b = openMenuItem(b, 9, 0, scen);
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
  b = sendDev(b, { kind: "pad", control: "cursor_pad", direction: "up" }, scen);
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
  b = sendDev(b, { kind: "press", control: "menu" }, scen);
  assert.equal(probeFar2127(devState(b)).menuOpen, false);
  b = sendTick(b, 1, scen);
  const nomArc = probeFar2127(devState(b)).pm31ArcLevel;
  assert.ok(nomArc > 0.7, `expected nominal PM-31 arc > 0.7, got ${nomArc}`);
  b = sendDev(b, { kind: "training-fixture", fixture: "pmDegraded", enabled: true }, scen);
  const degArc = probeFar2127(devState(b)).pm31ArcLevel;
  assert.ok(degArc > 0 && degArc < nomArc * 0.4, `expected degraded PM-31 arc ~ -10 dB, got ${degArc} vs ${nomArc}`);
  assert.ok(probeFar2127(devState(b)).activeAlarmIds.includes("pmDegraded"));

  // Factory Reset confirmation: cancel keeps state; confirm resets settings while preserving ON/TX time & RCU!
  b = sendDev(b, { kind: "press", control: "rcu_switch" }, scen); // RCU-015
  const onBefore = probeFar2127(devState(b)).onTimeSec;
  const txBefore = probeFar2127(devState(b)).txTimeSec;
  b = openMenuItem(b, 9, 6, scen);
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
  assert.equal(probeFar2127(devState(b)).selfTestMode, "confirm-factory-reset");
  // Default is NO -> enter cancels
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
  assert.equal(probeFar2127(devState(b)).pm31Active, true);
  // Open again, toggle YES, confirm -> resets pm31Active=false but preserves onTimeSec/txTimeSec/rcuVariant!
  b = openMenuItem(b, 9, 6, scen);
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
  b = sendDev(b, { kind: "pad", control: "cursor_pad", direction: "right" }, scen);
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
  assert.equal(probeFar2127(devState(b)).pm31Active, false);
  assert.equal(probeFar2127(devState(b)).onTimeSec, onBefore);
  assert.equal(probeFar2127(devState(b)).txTimeSec, txBefore);
  assert.equal(probeFar2127(devState(b)).rcuVariant, "RCU-015");
});

test("12. Stress 105 Targets (100-TT cap), Stress 1000 AIS, Watch Alarm 0:00 Red Freeze (E13), & Zero TypedArray Leakage", () => {
  const scen = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  let b = bootToTx(scen, { fastArpaAcq: true });
  b = sendDev(b, { kind: "training-fixture", fixture: "stress105Targets", enabled: true }, scen);
  b = sendDev(b, { kind: "training-fixture", fixture: "stress1000Ais", enabled: true }, scen);
  b = sendDev(b, { kind: "training-fixture", fixture: "fastWatchTimer", enabled: true }, scen);
  b = sendTick(b, 1, scen);

  // Verify 1000-AIS cap & snapshotEventData safety under full stress!
  const pStress = probeFar2127(devState(b));
  assert.equal(pStress.aisTargetFull, true);
  assert.ok(pStress.aisDisplayedCount <= 1000 && pStress.aisDisplayedCount >= 900);
  assertCanonicalJsonTree(devState(b));
  assertCanonicalJsonTree(pStress);
  assert.equal(typeof stableSerialize(devState(b)), "string");
  assert.equal(typeof stableSerialize(pStress), "string");
  snapshotEventData(pStress, { freeze: true });

  // Acquire 101 targets manually -> caps strictly at 100 & raises TARGET FULL (MAN)
  for (let i = 0; i < 101; i++) {
    b = sendDev(b, { kind: "press", control: "acq" }, scen);
  }
  const pCap = probeFar2127(devState(b));
  assert.equal(pCap.arpaCount, 100);
  assert.equal(pCap.arpaFullMan, true);
  assert.ok(pCap.activeAlarmIds.includes("ttFullMan"));

  // Check all emitted $RA* NMEA sentences pass strict checksum verification
  b = sendTick(b, 1, scen);
  const nmea = devState(b).nmeaOut;
  assert.ok(nmea.length >= 100);
  for (const s of nmea) {
    assert.equal(verifyFar2127NmeaSentence(s), true, `invalid NMEA sentence: ${s}`);
  }
  assert.equal(probeFar2127(devState(b)).hasRaosd, true);
  assert.equal(probeFar2127(devState(b)).hasRarsd, true);
  assert.equal(probeFar2127(devState(b)).hasRattm, true);
  assert.equal(probeFar2127(devState(b)).hasRattd, true);
  assert.equal(probeFar2127(devState(b)).hasRaalr, true);

  // E13: Watch Alarm ticks down to 0:00 red freeze, ALARM ACK unfreezes & resets!
  b = moveToBox(b, "watch", scen);
  b = sendDev(b, { kind: "press", control: "tb_left" }, scen);
  assert.equal(probeFar2127(devState(b)).watchAlarmEnabled, true);
  b = sendTick(b, 10, scen);
  assert.equal(probeFar2127(devState(b)).watchExpired, true);
  assert.equal(probeFar2127(devState(b)).watchDisplayFrozen, true);
  assert.equal(devState(b).arpaAis.watchAlarm.color, "red");
  b = sendDev(b, { kind: "press", control: "alarm_ack" }, scen);
  assert.equal(probeFar2127(devState(b)).watchDisplayFrozen, false);
  assert.equal(probeFar2127(devState(b)).watchRemainingSec, 10);
});

test("13. Fail-closed Settings Codec (E16) & All-Power-State restore-settings", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let b = bootToTx(scen);
  b = sendDev(b, { kind: "press", control: "range_minus" }, scen); // 3 NM
  b = sendDev(b, { kind: "analog", control: "gain", value: 64 }, scen);
  b = sendDev(b, { kind: "press", control: "brill_cycle" }, scen); // DAY-BLU

  // Round-trip from full deviceState
  const encoded = encodeFar2127Settings(devState(b));
  const decoded = decodeFar2127Settings(encoded);
  assert.ok(decoded !== null);
  assert.equal(decoded.rangeNm, 3);
  assert.equal(decoded.gain, 64);
  assert.equal(decoded.colorPalette, "DAY-BLU");

  // Round-trip from flat settings subset
  const subEnc = encodeFar2127Settings({ rangeNm: 12, pulseLength: "M3", gain: 72, colorPalette: "NIGHT-BLU" });
  const subDec = decodeFar2127Settings(subEnc);
  assert.deepEqual(subDec, { rangeNm: 12, pulseLength: "M3", gain: 72, colorPalette: "NIGHT-BLU" });

  // Fail-closed decode rejections (never throws!)
  assert.equal(decodeFar2127Settings(null), null);
  assert.equal(decodeFar2127Settings(123), null);
  assert.equal(decodeFar2127Settings(""), null);
  assert.equal(decodeFar2127Settings("{broken"), null);
  assert.equal(decodeFar2127Settings("x".repeat(20000)), null);
  assert.equal(decodeFar2127Settings(encoded.replace("DAY-BLU", "NIGHT-GRY")), null); // forged fingerprint
  assert.equal(decodeFar2127Settings(encoded.replace('"schemaVersion":1', '"schemaVersion":2')), null);
  assert.equal(decodeFar2127Settings(encoded.replace(FAR2127_ID, "evil.device")), null);
  assert.equal(decodeFar2127Settings('{"__proto__":{"polluted":true}}'), null);

  // Direct encoder rejections
  assert.throws(() => encodeFar2127Settings({}));
  assert.throws(() => encodeFar2127Settings({ unknownKey: 1 }));
  assert.throws(() => encodeFar2127Settings({ skipWarmup: true })); // fixture forbidden!
  assert.throws(() => encodeFar2127Settings({ fastWarmup: true }));
  assert.throws(() => encodeFar2127Settings({ gain: NaN }));
  assert.throws(() => encodeFar2127Settings({ gain: Infinity }));
  assert.throws(() => encodeFar2127Settings({ gain: -0 }));
  assert.throws(() => encodeFar2127Settings({ gain: 101 }));
  assert.throws(() => encodeFar2127Settings({ screenBrillPct: 10 })); // below 20% floor
  assert.throws(() => encodeFar2127Settings({ guard1InnerNm: 5, guard1OuterNm: 3 }));
  assert.throws(() => encodeFar2127Settings({ motionMode: "TM", offCenter: "ON" }));
  assert.throws(() => encodeFar2127Settings({ motionMode: "TM", zoom: "ON" }));
  assert.throws(() => encodeFar2127Settings({ offCenter: "ON", zoom: "ON" }));
  assert.throws(() => encodeFar2127Settings({ rangeNm: 0.125, zoom: "ON" }));
  assert.throws(() => encodeFar2127Settings({ rangeNm: 0.125, pulseLength: "L" }));
  assert.throws(() => encodeFar2127Settings({ rangeSet: "IMO", rangeNm: 120 }));
  assert.throws(() => encodeFar2127Settings({ sartMode: "ON" }));
  assert.throws(() => encodeFar2127Settings(new Date()));
  const withGetter = {};
  Object.defineProperty(withGetter, "gain", { enumerable: true, get() { return 50; } });
  assert.throws(() => encodeFar2127Settings(withGetter));
  const withSym = { gain: 50, [Symbol("x")]: 1 };
  assert.throws(() => encodeFar2127Settings(withSym));
  const withProto = JSON.parse('{"gain":50,"__proto__":{"x":1}}');
  assert.throws(() => encodeFar2127Settings(withProto));

  // restore-settings preserves powerState & never grants fixtures
  let bOff = createBridgeSession(ADAPTERS, scen);
  bOff = sendDev(bOff, { kind: "restore-settings", settings: subDec }, scen);
  assert.equal(probeFar2127(devState(bOff)).rangeNm, 12);
  assert.equal(probeFar2127(devState(bOff)).pulseLength, "M3");
  assert.equal(probeFar2127(devState(bOff)).paletteId, "NIGHT-BLU");
  assert.equal(probeFar2127(devState(bOff)).fixtures.skipWarmup, false);

  // Validated restore-settings works in warmup, standby, transmit while preserving powerState & failing closed on invalid settings
  bOff = holdKey(bOff, "power", 200, scen); // warmup
  bOff = sendDev(bOff, { kind: "restore-settings", settings: { gain: 68 } }, scen);
  assert.equal(probeFar2127(devState(bOff)).powerState, "warmup");
  assert.equal(probeFar2127(devState(bOff)).gain, 68);
  assert.throws(() => sendDev(bOff, { kind: "restore-settings", settings: { skipWarmup: true } }, scen), TypeError);
  bOff = sendDev(bOff, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, scen); // standby
  bOff = sendDev(bOff, { kind: "restore-settings", settings: { gain: 70 } }, scen);
  assert.equal(probeFar2127(devState(bOff)).powerState, "standby");
  assert.equal(probeFar2127(devState(bOff)).gain, 70);
  bOff = sendDev(bOff, { kind: "press", control: "stby_tx" }, scen); // transmit
  bOff = sendDev(bOff, { kind: "restore-settings", settings: { gain: 74, sartMode: "ON" } }, scen);
  assert.equal(probeFar2127(devState(bOff)).powerState, "transmit");
  assert.equal(probeFar2127(devState(bOff)).gain, 74);
  assert.equal(probeFar2127(devState(bOff)).sartMode, true);
  assert.throws(() => sendDev(bOff, { kind: "restore-settings", settings: { unknownKey: 1 } }, scen), TypeError);
});

test("14. Standalone & Bridge Replay Determinism, Full Tamper Matrix & Direct Non-Finite Guards (E16, E18)", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;

  // Standalone session replay
  let s = createSession(FAR2127_ADAPTER, scen);
  s = dispatch(s, FAR2127_ADAPTER, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, scen);
  s = dispatch(s, FAR2127_ADAPTER, { kind: "down", control: "power" }, scen);
  s = dispatch(s, FAR2127_ADAPTER, { kind: "up", control: "power", durationMs: 200 }, scen);
  s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "stby_tx" }, scen);
  s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "range_minus" }, scen);
  s = dispatch(s, FAR2127_ADAPTER, { kind: "tick", steps: 2 }, scen);
  const env = createReplayEnvelope(s);
  const replayed = replay(FAR2127_ADAPTER, scen, env);
  assert.equal(sessionHash(replayed), sessionHash(s));

  // Tamper checks
  assert.throws(() => replay(FAR2127_ADAPTER, scen, { ...env, finalSessionHash: "f0-fnv1a32-00000000" }), /content mismatch/);
  const forgedBody = {
    envelopeVersion: env.envelopeVersion,
    deviceId: env.deviceId,
    profileRevision: env.profileRevision,
    scenarioId: env.scenarioId,
    scenarioVersion: env.scenarioVersion,
    meta: env.meta,
    events: env.events,
    finalSessionHash: "f0-fnv1a32-00000000",
  };
  assert.throws(
    () => replay(FAR2127_ADAPTER, scen, { ...forgedBody, contentFingerprint: fingerprint(forgedBody) }),
    /final state hash mismatch|reducer drift/
  );
  assert.throws(() => replay(FAR2127_ADAPTER, scen, { ...env, envelopeVersion: 6 }), /invalid replay envelope/);

  // Bridge session replay
  let b = bootToTx(scen);
  b = sendTick(b, 2, scen);
  b = sendDev(b, { kind: "press", control: "acq" }, scen);
  b = sendTick(b, 2, scen);
  const bEnv = createBridgeReplay(b);
  const bReplayed = replayBridgeSession(ADAPTERS, scen, bEnv);
  assert.equal(bridgeSessionHash(bReplayed), bridgeSessionHash(b));

  // Direct reduceFar2127 non-finite guards (E18)
  const st = devState(b);
  assert.throws(() => reduceFar2127(st, { kind: "analog", control: "gain", value: NaN }), RangeError);
  assert.throws(() => reduceFar2127(st, { kind: "analog", control: "inst_sea_state", value: Infinity }), RangeError);
  assert.throws(() => reduceFar2127(st, { kind: "rotate", control: "gain", steps: NaN }), RangeError);
  assert.throws(() => reduceFar2127(st, { kind: "pointer", control: "trackball", dx: NaN, dy: 1 }), RangeError);
  assert.throws(() => reduceFar2127(st, { kind: "touch", control: "trackball", x: Infinity, y: 10, phase: "move" }), RangeError);
  assert.throws(() => reduceFar2127(st, { kind: "ui-tick", elapsedMs: -5 }), RangeError);
  assert.throws(() => reduceFar2127(st, { kind: "tick", steps: 0 }), RangeError);

  // buildFar2127RadarSignalState sanity
  const sigState = buildFar2127RadarSignalState(st);
  assert.equal(sigState.powerMode, "transmit");
  assert.equal(sigState.txMode, "TX");
  assert.equal(sigState.transmitting, true);
});

test("15. Exhaustive walk of all 98 Main Menu items (Groups 1-9) via trackball/pad/keypad", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let b = bootToTx(scen);
  b = sendTick(b, 1, scen);

  let visited = 0;
  for (let g = 0; g < FAR2127_MAIN_MENU_TREE.length; g++) {
    const grp = FAR2127_MAIN_MENU_TREE[g];
    for (let i = 0; i < grp.items.length; i++) {
      const item = grp.items[i];
      // Close any overlay/menu cleanly before navigating to group g+1, item i
      if (devState(b).selfTest.mode !== "none") {
        b = sendDev(b, { kind: "press", control: "menu" }, scen);
      }
      while (devState(b).menu.open) {
        b = sendDev(b, { kind: "press", control: "menu" }, scen);
      }
      b = openMenuItem(b, grp.number, i, scen);
      assert.equal(devState(b).menu.groupIndex, g);
      assert.equal(devState(b).menu.itemIndex, i);

      if (item.type === "choice" || item.type === "number") {
        b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
        assert.equal(devState(b).menu.editing, true, `expected editing true for ${grp.id}.${item.key}`);
        b = sendDev(b, { kind: "pad", control: "cursor_pad", direction: "up" }, scen);
        b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
        assert.equal(devState(b).menu.editing, false);
        // If SART got turned ON, turn it OFF so subsequent items see normal DSP
        if (item.key === "sartMode" && devState(b).dsp.sartMode) {
          b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
          b = sendDev(b, { kind: "pad", control: "cursor_pad", direction: "down" }, scen);
          b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
        }
      } else if (item.type === "action") {
        b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
        if (devState(b).selfTest.mode !== "none") {
          b = sendDev(b, { kind: "press", control: "menu" }, scen);
        }
      } else if (item.type === "readonly") {
        b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
        assert.equal(devState(b).menu.editing, false);
      } else {
        assert.fail(`unexpected menu item type: ${item.type}`);
      }
      assertCanonicalJsonTree(probeFar2127(devState(b)));
      visited += 1;
    }
  }
  assert.equal(visited, 98);
});

test("16. M1+M2 LOS land occlusion blocking ARPA acq, Lost Target (E07), tb_wheel_push REF toggle & AIS slot sleep", () => {
  // LOS land occlusion in clutter-harbor: SHADOW COASTER 07 (3.85 NM @ 070 deg) is behind island-hon-da-bac
  const harbor = FAR2127_CLUTTER_HARBOR_SCENARIO;
  let b = bootToTx(harbor, { fastArpaAcq: true });
  b = sendTick(b, 1, harbor);
  const pHarbor = probeFar2127(devState(b));
  assert.ok(pHarbor.shadowedTargetCount >= 1);
  assert.ok(devState(b).lastSignalSummary.shadowedTargetIds.includes("tgt-574021001"));

  // Move cursor directly onto occluded SHADOW COASTER 07 (3.85 NM @ 070 deg true, ownship hdg=45 => rel=+25 deg)
  const relRad = 25 * (Math.PI / 180);
  const rFrac = 3.85 / devState(b).rangeNm;
  const sx = Math.round(500 + rFrac * 430 * Math.sin(relRad));
  const sy = Math.round(512 - rFrac * 430 * Math.cos(relRad));
  b = sendDev(b, { kind: "touch", control: "trackball", x: sx, y: sy, phase: "move" }, harbor);
  b = sendDev(b, { kind: "press", control: "acq" }, harbor);
  assert.equal(probeFar2127(devState(b)).arpaCount, 0, "occluded target must NOT be acquired");

  // Acquire a visible target from center, stabilize, then trigger videoFault -> Lost Target alarm (E07)
  b = sendDev(b, { kind: "touch", control: "trackball", x: 500, y: 512, phase: "move" }, harbor);
  b = sendDev(b, { kind: "press", control: "acq" }, harbor);
  b = sendTick(b, 3, harbor);
  assert.equal(probeFar2127(devState(b)).arpaTrackingCount, 1);

  // Toggle REF via tb_wheel_push on target_data_1 holding T01!
  b = moveToBox(b, "target_data_1", harbor);
  b = sendDev(b, { kind: "press", control: "tb_wheel_push" }, harbor);
  assert.equal(probeFar2127(devState(b)).refTargetCount, 1);
  // Toggle REF off again via tb_wheel_push
  b = sendDev(b, { kind: "press", control: "tb_wheel_push" }, harbor);
  assert.equal(probeFar2127(devState(b)).refTargetCount, 0);

  // E07: videoFault causes tracked TT to become "lost" and raises ttLost alarm
  b = sendDev(b, { kind: "training-fixture", fixture: "videoFault", enabled: true }, harbor);
  b = sendTick(b, 3, harbor);
  assert.equal(probeFar2127(devState(b)).arpaLostCount, 1);
  assert.ok(probeFar2127(devState(b)).activeAlarmIds.includes("ttLost"));
  b = sendDev(b, { kind: "press", control: "alarm_ack" }, harbor);

  // Short target_cancel sleeps an activated AIS target held in targetDataSlots[0]
  const fw = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let bAis = bootToTx(fw);
  bAis = sendTick(bAis, 1, fw);
  bAis = sendDev(bAis, { kind: "press", control: "target_data" }, fw); // selects & activates first AIS target into slot 0
  assert.ok(probeFar2127(devState(bAis)).aisActivatedCount >= 1);
  const slotBefore = devState(bAis).arpaAis.targetDataSlots[0];
  assert.ok(typeof slotBefore === "string" && !slotBefore.startsWith("T"));
  bAis = holdKey(bAis, "target_cancel", 400, fw);
  assert.equal(devState(bAis).arpaAis.targetDataSlots[0], null);
  assert.ok(devState(bAis).arpaAis.ais.sleptMmsis.includes(slotBefore));
});

test("17. Guard inner/outer restore directions, SART-active settings export & Trial Maneuver non-mutation (E08)", () => {
  const scen = FAR2127_OPEN_SEA_TRIAL_SCENARIO;

  // Both guard1 inner/outer restore directions (above old outer & below old inner)
  let b1 = createBridgeSession(ADAPTERS, scen);
  b1 = sendDev(b1, { kind: "restore-settings", settings: { guard1InnerNm: 5.0, guard1OuterNm: 10.0 } }, scen);
  assert.equal(devState(b1).arpaAis.guard1.innerNm, 5.0);
  assert.equal(devState(b1).arpaAis.guard1.outerNm, 10.0);

  let b2 = createBridgeSession(ADAPTERS, scen);
  b2 = sendDev(b2, { kind: "restore-settings", settings: { guard1InnerNm: 0.5, guard1OuterNm: 1.0 } }, scen);
  assert.equal(devState(b2).arpaAis.guard1.innerNm, 0.5);
  assert.equal(devState(b2).arpaAis.guard1.outerNm, 1.0);

  // Exporting settings while SART + Zoom are active on pre-SART 0.125 NM always produces valid decodable payload
  let bSart = bootToTx(scen);
  for (let i = 0; i < 6; i++) bSart = sendDev(bSart, { kind: "press", control: "range_minus" }, scen); // 0.125 NM
  bSart = openMenuItem(bSart, 1, 7, scen); // SART ON -> jumps to 12 NM
  bSart = sendDev(bSart, { kind: "press", control: "enter_mark" }, scen);
  bSart = sendDev(bSart, { kind: "pad", control: "cursor_pad", direction: "up" }, scen);
  bSart = sendDev(bSart, { kind: "press", control: "enter_mark" }, scen);
  bSart = sendDev(bSart, { kind: "press", control: "menu" }, scen);
  assert.equal(probeFar2127(devState(bSart)).menuOpen, false);
  bSart = moveToBox(bSart, "zoom", scen);
  bSart = sendDev(bSart, { kind: "press", control: "tb_left" }, scen); // Zoom ON at 12 NM
  const sartExport = encodeFar2127Settings(devState(bSart));
  const sartDecoded = decodeFar2127Settings(sartExport);
  assert.ok(sartDecoded !== null);
  assert.equal(sartDecoded.rangeNm, 0.125);
  assert.equal(sartDecoded.zoom, "OFF");
  assert.equal(sartDecoded.sartMode, "OFF");

  // E08: STATIC & DYNAMIC Trial Maneuver NEVER mutates maritimeWorld ownship kinematics
  let bTr = bootToTx(scen, { fastArpaAcq: true });
  bTr = sendTick(bTr, 1, scen);
  bTr = sendDev(bTr, { kind: "press", control: "acq" }, scen);
  bTr = sendTick(bTr, 3, scen);
  const worldBefore = fingerprint(bTr.maritimeWorld);
  const cogBefore = bTr.maritimeWorld.ownship.cogDeg;
  const sogBefore = bTr.maritimeWorld.ownship.sogKn;
  bTr = sendDev(bTr, { kind: "press", control: "f4" }, scen); // STATIC
  assert.equal(probeFar2127(devState(bTr)).trialMode, "STATIC");
  bTr = sendDev(bTr, { kind: "press", control: "f4" }, scen); // DYNAMIC
  assert.equal(probeFar2127(devState(bTr)).trialMode, "DYNAMIC");
  bTr = moveToBox(bTr, "trial", scen);
  for (let i = 0; i < 18; i++) bTr = sendDev(bTr, { kind: "rotate", control: "tb_wheel", steps: 1 }, scen);
  assert.equal(fingerprint(bTr.maritimeWorld), worldBefore);
  assert.equal(bTr.maritimeWorld.ownship.cogDeg, cogBefore);
  assert.equal(bTr.maritimeWorld.ownship.sogKn, sogBefore);
});

test("18. Zero-dt non-tick preservation (R1-B1) & warmup-crossing multi-step tick associativity (R1-B7 / C2-B3)", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;

  // (A) Zero-dt calls (inst_*, training-fixture, stby_tx) must NEVER burn watchAlarm, advance ARPA acq/missTicks, or trip Guard OUT
  let b = bootToTx(scen);
  b = sendTick(b, 1, scen);
  b = moveToBox(b, "watch", scen);
  b = sendDev(b, { kind: "press", control: "tb_left" }, scen); // 6m = 360s
  b = sendDev(b, { kind: "press", control: "acq" }, scen); // T01 acquiring (acqTicks=0)
  // Arm Guard 1 in OUT mode
  b = moveToBox(b, "guard1", scen);
  b = sendDev(b, { kind: "press", control: "tb_left" }, scen); // IN
  b = sendDev(b, { kind: "press", control: "tb_left" }, scen); // OUT
  b = sendTick(b, 1, scen); // watch=359s, T01 acqTicks=1 (acquiring), guard1 armed

  const watchBefore = probeFar2127(devState(b)).watchRemainingSec;
  const t01Before = devState(b).arpaAis.arpaTargets[0];
  const g1Before = devState(b).arpaAis.guard1;
  assert.equal(watchBefore, 359);
  assert.equal(t01Before.status, "acquiring");
  assert.equal(t01Before.acqTicks, 1);

  for (let i = 0; i < 10; i++) {
    b = sendDev(b, { kind: "analog", control: "inst_sea_state", value: i % 7 }, scen);
  }
  b = sendDev(b, { kind: "training-fixture", fixture: "pmDegraded", enabled: true }, scen);
  b = sendDev(b, { kind: "training-fixture", fixture: "pmDegraded", enabled: false }, scen);
  b = sendDev(b, { kind: "training-fixture", fixture: "videoFault", enabled: true }, scen);
  b = sendDev(b, { kind: "training-fixture", fixture: "videoFault", enabled: false }, scen);

  assert.equal(probeFar2127(devState(b)).watchRemainingSec, 359, "zero-dt must never burn watchRemainingSec");
  assert.equal(devState(b).arpaAis.arpaTargets[0].acqTicks, 1, "zero-dt must never advance acqTicks");
  assert.equal(devState(b).arpaAis.arpaTargets[0].missTicks, 0, "zero-dt must never advance missTicks");
  assert.equal(devState(b).arpaAis.arpaTargets[0].status, "acquiring");
  assert.deepEqual(devState(b).arpaAis.guard1, g1Before, "zero-dt must never advance Guard OUT state machine");

  // Also check fastArpaAcq toggle while acquiring with acqTicks=1 does NOT prematurely stabilize at dtSec=0
  b = sendDev(b, { kind: "training-fixture", fixture: "fastArpaAcq", enabled: true }, scen);
  assert.equal(devState(b).arpaAis.arpaTargets[0].status, "acquiring");
  assert.equal(devState(b).arpaAis.arpaTargets[0].acqTicks, 1);

  // STBY -> TX with watchRemainingSec === 1 must NOT expire or freeze display!
  let bEdge = createBridgeSession(ADAPTERS, scen);
  bEdge = sendDev(bEdge, { kind: "restore-settings", settings: { watchAlarmIntervalMin: "6m" } }, scen);
  bEdge = sendDev(bEdge, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, scen);
  bEdge = sendDev(bEdge, { kind: "training-fixture", fixture: "fastWatchTimer", enabled: true }, scen);
  bEdge = holdKey(bEdge, "power", 200, scen); // standby, remainingSec=10
  bEdge = sendTick(bEdge, 9, scen); // remainingSec=1
  assert.equal(probeFar2127(devState(bEdge)).watchRemainingSec, 1);
  assert.equal(probeFar2127(devState(bEdge)).watchDisplayFrozen, false);
  bEdge = sendDev(bEdge, { kind: "press", control: "stby_tx" }, scen); // zero-dt TX transition!
  assert.equal(probeFar2127(devState(bEdge)).watchRemainingSec, 1);
  assert.equal(probeFar2127(devState(bEdge)).watchDisplayFrozen, false);

  // (B) Warmup-crossing multi-step tick associativity: 10x1 === 1x10 (fastWarmup=5s, fastWatchTimer=10s)
  let wBase = createBridgeSession(ADAPTERS, scen);
  wBase = sendDev(wBase, { kind: "restore-settings", settings: { watchAlarmIntervalMin: "6m" } }, scen);
  wBase = sendDev(wBase, { kind: "training-fixture", fixture: "fastWarmup", enabled: true }, scen);
  wBase = sendDev(wBase, { kind: "training-fixture", fixture: "fastWatchTimer", enabled: true }, scen);
  wBase = holdKey(wBase, "power", 200, scen); // warmup 5s, watch=10s

  let wSingle = wBase;
  for (let i = 0; i < 10; i++) wSingle = sendTick(wSingle, 1, scen);
  const wBulk = sendTick(wBase, 10, scen);

  assert.equal(probeFar2127(devState(wSingle)).watchRemainingSec, 5);
  assert.equal(probeFar2127(devState(wBulk)).watchRemainingSec, 5);
  assert.equal(probeFar2127(devState(wSingle)).watchDisplayFrozen, false);
  assert.equal(probeFar2127(devState(wBulk)).watchDisplayFrozen, false);
  assert.deepEqual(probeFar2127(devState(wSingle)), probeFar2127(devState(wBulk)));

  // Authentic 180s warmup crossing: 175 ticks -> 5s left, then 20x1 vs 1x20 -> identical watchRemainingSec === 345
  let aBase = createBridgeSession(ADAPTERS, scen);
  aBase = sendDev(aBase, { kind: "restore-settings", settings: { watchAlarmIntervalMin: "6m" } }, scen);
  aBase = holdKey(aBase, "power", 200, scen); // warmup 180s, watch=360s
  for (let i = 0; i < 8; i++) aBase = sendTick(aBase, 20, scen);
  aBase = sendTick(aBase, 15, scen); // 5s warmup remaining
  let aSingle = aBase;
  for (let i = 0; i < 20; i++) aSingle = sendTick(aSingle, 1, scen);
  const aBulk = sendTick(aBase, 20, scen);
  assert.equal(probeFar2127(devState(aSingle)).watchRemainingSec, 345);
  assert.equal(probeFar2127(devState(aBulk)).watchRemainingSec, 345);
  assert.deepEqual(probeFar2127(devState(aSingle)), probeFar2127(devState(aBulk)));
});

test("19. EBL OFFSET reprojection/non-clobbering (R1-B2/C1-B9), 2x ZOOM from Off-Center (R1-B5), clampOffsetVec <=0.75 (C1-B11) & TM radial clamp (R1-B4)", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let b = bootToTx(scen);
  b = sendTick(b, 1, scen);

  // Switch to NU so bearings map directly to screen coordinates
  b = sendDev(b, { kind: "press", control: "mode" }, scen); // HU_TB
  b = sendDev(b, { kind: "press", control: "mode" }, scen); // CU
  b = sendDev(b, { kind: "press", control: "mode" }, scen); // NU
  assert.equal(probeFar2127(devState(b)).presentationMode, "NU");

  // Place EBL OFFSET origin at 3 NM @ 090T (x = 500 + 0.5*430 = 715, y = 512)
  b = sendDev(b, { kind: "touch", control: "trackball", x: 715, y: 512, phase: "move" }, scen);
  b = sendDev(b, { kind: "press", control: "ebl_offset" }, scen);
  assert.ok(Math.abs(devState(b).eblOffset.originXFrac - 0.5) < 1e-3);
  assert.ok(Math.abs(devState(b).eblOffset.originYFrac) < 1e-3);

  // Move inside PPI to measure vector
  b = sendDev(b, { kind: "touch", control: "trackball", x: 600, y: 412, phase: "move" }, scen);
  const measBefore = {
    rng: probeFar2127(devState(b)).eblOffsetMeasuredRangeNm,
    brg: probeFar2127(devState(b)).eblOffsetMeasuredBearingDeg,
    ebl1: probeFar2127(devState(b)).ebl1Deg,
    vrm1: probeFar2127(devState(b)).vrm1Nm,
  };
  assert.ok(measBefore.rng > 1.0);

  // Hovering an off-PPI SXGA box MUST NOT overwrite EBL OFFSET measurement or EBL1/VRM1!
  b = moveToBox(b, "alarm", scen);
  assert.equal(probeFar2127(devState(b)).eblOffsetMeasuredRangeNm, measBefore.rng);
  assert.equal(probeFar2127(devState(b)).eblOffsetMeasuredBearingDeg, measBefore.brg);
  assert.equal(probeFar2127(devState(b)).ebl1Deg, measBefore.ebl1);
  assert.equal(probeFar2127(devState(b)).vrm1Nm, measBefore.vrm1);

  // Rotating EBL and VRM knobs while EBL OFFSET is active MUST NOT be clobbered!
  b = sendDev(b, { kind: "rotate", control: "ebl", steps: 20 }, scen);
  b = sendDev(b, { kind: "rotate", control: "vrm", steps: 10 }, scen);
  assert.notEqual(probeFar2127(devState(b)).ebl1Deg, measBefore.ebl1);
  assert.notEqual(probeFar2127(devState(b)).vrm1Nm, measBefore.vrm1);

  // Range 6 -> 12 NM reprojects originXFrac from 0.5 -> 0.25!
  b = sendDev(b, { kind: "press", control: "range_plus" }, scen);
  assert.equal(probeFar2127(devState(b)).rangeNm, 12);
  assert.ok(Math.abs(devState(b).eblOffset.originXFrac - 0.25) < 0.01);
  assert.ok(Math.abs(devState(b).ebl1.originXFrac - 0.25) < 0.01);

  // Turning bound EBL1 off via ebl1 box clears eblOffset completely!
  b = moveToBox(b, "ebl1", scen);
  b = sendDev(b, { kind: "press", control: "tb_left" }, scen);
  assert.equal(probeFar2127(devState(b)).ebl1Active, false);
  assert.equal(probeFar2127(devState(b)).eblOffsetActive, false);
  assert.equal(devState(b).ebl1.offsetActive, false);

  // 2x ZOOM activated while OFF CENTER preserves radar-relative position without jumping to ownship
  let bZ = bootToTx(scen);
  bZ = sendTick(bZ, 1, scen);
  bZ = sendDev(bZ, { kind: "press", control: "off_center" }, scen); // default offCenter yFrac=0.45
  assert.equal(devState(bZ).offCenter.yFrac, 0.45);
  const rngUnderCenterBefore = probeFar2127(devState(bZ)).cursorRangeNm;
  const latBefore = probeFar2127(devState(bZ)).cursorLat;
  const lonBefore = probeFar2127(devState(bZ)).cursorLon;
  assert.ok(Math.abs(rngUnderCenterBefore - 2.7) < 0.05);
  // Activate 2x Zoom via F1 programmed to ZOOM_TOGGLE (or keypad/F-key while cursor remains on PPI center!)
  bZ = sendDev(bZ, { kind: "press", control: "menu" }, scen);
  bZ = sendDev(bZ, { kind: "keypad", control: "keypad", key: "7" }, scen); // F-Key group, f1Macro
  bZ = sendDev(bZ, { kind: "press", control: "enter_mark" }, scen);
  // Step from EBL_OFFSET (0) to ZOOM_TOGGLE (7)
  for (let i = 0; i < 7; i++) bZ = sendDev(bZ, { kind: "pad", control: "cursor_pad", direction: "up" }, scen);
  bZ = sendDev(bZ, { kind: "press", control: "enter_mark" }, scen);
  bZ = sendDev(bZ, { kind: "press", control: "menu" }, scen);
  assert.equal(probeFar2127(devState(bZ)).menuOpen, false);
  assert.equal(probeFar2127(devState(bZ)).f1Macro, "ZOOM_TOGGLE");
  bZ = sendDev(bZ, { kind: "press", control: "f1" }, scen);
  assert.equal(probeFar2127(devState(bZ)).zoomActive, true);
  assert.equal(probeFar2127(devState(bZ)).offCenterActive, false);
  assert.ok(Math.abs(devState(bZ).zoom.yFrac + 0.45) < 0.01, `expected zoom.yFrac=-0.45, got ${devState(bZ).zoom.yFrac}`);
  assert.ok(Math.abs(probeFar2127(devState(bZ)).cursorRangeNm - rngUnderCenterBefore) < 0.05);
  assert.equal(devState(bZ).zoom.lat, latBefore);
  assert.equal(devState(bZ).zoom.lon, lonBefore);

  // clampOffsetVec strictly <= 0.75 across all 360 angles at PPI rim!
  let bC = bootToTx(scen);
  for (let deg = 0; deg < 360; deg += 3) {
    const rad = deg * (Math.PI / 180);
    const x = Math.round(500 + 425 * Math.sin(rad));
    const y = Math.round(512 - 425 * Math.cos(rad));
    bC = sendDev(bC, { kind: "touch", control: "trackball", x, y, phase: "move" }, scen);
    bC = sendDev(bC, { kind: "press", control: "off_center" }, scen);
    const frac = Math.hypot(devState(bC).offCenter.xFrac, devState(bC).offCenter.yFrac);
    assert.ok(frac <= 0.75, `offCenter radial overshoot at ${deg} deg: ${frac}`);
    bC = sendDev(bC, { kind: "press", control: "off_center" }, scen); // toggle off
  }

  // TM radial clamp on range drop (cog=45 deg, 6 NM -> 1.5 NM): hypot(xFrac,yFrac) <= 0.75 and xNm/rangeNm == xFrac
  let bTm = bootToTx(FAR2127_CLUTTER_HARBOR_SCENARIO); // cog=45
  bTm = sendTick(bTm, 1, FAR2127_CLUTTER_HARBOR_SCENARIO);
  bTm = sendDev(bTm, { kind: "press", control: "mode" }, FAR2127_CLUTTER_HARBOR_SCENARIO);
  bTm = sendDev(bTm, { kind: "press", control: "mode" }, FAR2127_CLUTTER_HARBOR_SCENARIO);
  bTm = sendDev(bTm, { kind: "press", control: "mode" }, FAR2127_CLUTTER_HARBOR_SCENARIO); // NU
  bTm = moveToBox(bTm, "tm_rm", FAR2127_CLUTTER_HARBOR_SCENARIO);
  bTm = sendDev(bTm, { kind: "press", control: "tb_left" }, FAR2127_CLUTTER_HARBOR_SCENARIO); // TM
  bTm = sendDev(bTm, { kind: "press", control: "range_minus" }, FAR2127_CLUTTER_HARBOR_SCENARIO); // 3 NM
  bTm = sendDev(bTm, { kind: "press", control: "range_minus" }, FAR2127_CLUTTER_HARBOR_SCENARIO); // 1.5 NM
  const tm = devState(bTm).tmOriginNm;
  assert.ok(Math.hypot(tm.xFrac, tm.yFrac) <= 0.75, `TM diagonal overshoot: ${Math.hypot(tm.xFrac, tm.yFrac)}`);
  assert.ok(Math.abs(tm.xNm / devState(bTm).rangeNm - tm.xFrac) < 1e-3);
  assert.ok(Math.abs(tm.yNm / devState(bTm).rangeNm - tm.yFrac) < 1e-3);
});

test("20. Heading-fault HU cursor hit-testing (R1-B3), off-center center-pixel guard, fail-closed speed/GPS/REF (R1-B6/C1-B4) & warmup effectiveVectorMode (C1-B12)", () => {
  const harbor = FAR2127_CLUTTER_HARBOR_SCENARIO; // ownship hdg=45
  let b = bootToTx(harbor, { fastArpaAcq: true });
  b = sendTick(b, 1, harbor);
  b = sendDev(b, { kind: "press", control: "acq" }, harbor); // acquires nearest visible T01
  b = sendTick(b, 3, harbor);
  const t01 = devState(b).arpaAis.arpaTargets[0];
  assert.equal(t01.status, "tracking");

  // Trigger headingSensorFault -> HU display, cursor reads relative bearings
  b = sendDev(b, { kind: "training-fixture", fixture: "headingSensorFault", enabled: true }, harbor);
  // Project T01 to HU screen pixel using its ship-relative bearing!
  const relRad = (t01.relBearingDeg * Math.PI) / 180;
  const rFrac = t01.rangeNm / devState(b).rangeNm;
  const hx = Math.round(500 + rFrac * 430 * Math.sin(relRad));
  const hy = Math.round(512 - rFrac * 430 * Math.cos(relRad));
  b = sendDev(b, { kind: "touch", control: "trackball", x: hx, y: hy, phase: "move" }, harbor);
  // Right-click on HU pixel toggles REF on T01!
  b = sendDev(b, { kind: "press", control: "tb_right" }, harbor);
  assert.equal(probeFar2127(devState(b)).refTargetCount, 1, "HU pixel tb_right must hit T01 under headingSensorFault");
  // Short target_cancel on HU pixel cancels T01!
  b = holdKey(b, "target_cancel", 400, harbor);
  assert.equal(probeFar2127(devState(b)).arpaCount, 0, "HU pixel target_cancel must hit T01 under headingSensorFault");
  // Re-acquire directly via HU pixel!
  b = sendDev(b, { kind: "press", control: "acq" }, harbor);
  assert.equal(probeFar2127(devState(b)).arpaCount, 1, "HU pixel acq must acquire target under headingSensorFault");

  // Off-Center center-pixel guard: when off-center, (500, 512) is NOT ownship so acq hit-tests
  // the actual radar position under (500, 512) instead of falling back to nearest-to-ownship!
  b = sendDev(b, { kind: "training-fixture", fixture: "headingSensorFault", enabled: false }, harbor);
  b = holdKey(b, "target_cancel", 1300, harbor); // cancel all
  assert.equal(probeFar2127(devState(b)).arpaCount, 0);
  // Shift ownship South -> (500, 512) lands on PILOT BOAT 05 (574021006, 2.3 NM ahead), NOT nearest SAMPAN WEAK 01 (574021004, 1.35 NM)
  b = sendDev(b, { kind: "touch", control: "trackball", x: 500, y: 700, phase: "move" }, harbor);
  b = sendDev(b, { kind: "press", control: "off_center" }, harbor);
  assert.equal(probeFar2127(devState(b)).offCenterActive, true);
  b = sendDev(b, { kind: "touch", control: "trackball", x: 500, y: 512, phase: "move" }, harbor);
  b = sendDev(b, { kind: "press", control: "acq" }, harbor);
  assert.equal(probeFar2127(devState(b)).arpaCount, 1);
  assert.equal(devState(b).arpaAis.arpaTargets[0].mmsi, "574021006", "off-center (500,512) must acquire target under pixel, not nearest-to-ownship");
  // Now shift ownship North -> (500, 512) lands on empty water ~3 NM dead astern (rel=180 deg) -> acq acquires nothing!
  b = holdKey(b, "target_cancel", 1300, harbor);
  b = sendDev(b, { kind: "press", control: "off_center" }, harbor); // off
  b = sendDev(b, { kind: "touch", control: "trackball", x: 500, y: 300, phase: "move" }, harbor);
  b = sendDev(b, { kind: "press", control: "off_center" }, harbor); // on (yFrac ~ -0.49)
  b = sendDev(b, { kind: "touch", control: "trackball", x: 500, y: 512, phase: "move" }, harbor);
  b = sendDev(b, { kind: "press", control: "acq" }, harbor);
  assert.equal(probeFar2127(devState(b)).arpaCount, 0, "off-center (500,512) over open water must not fallback-acquire");

  // Fail-closed speed/GPS/REF stabilization symmetry
  let bS = bootToTx(FAR2127_COASTAL_FAIRWAY_SCENARIO);
  bS = sendTick(bS, 1, FAR2127_COASTAL_FAIRWAY_SCENARIO);
  bS = sendDev(bS, { kind: "press", control: "mode" }, FAR2127_COASTAL_FAIRWAY_SCENARIO);
  bS = sendDev(bS, { kind: "press", control: "mode" }, FAR2127_COASTAL_FAIRWAY_SCENARIO);
  bS = sendDev(bS, { kind: "press", control: "mode" }, FAR2127_COASTAL_FAIRWAY_SCENARIO); // NU
  bS = moveToBox(bS, "tm_rm", FAR2127_COASTAL_FAIRWAY_SCENARIO);
  bS = sendDev(bS, { kind: "press", control: "tb_left" }, FAR2127_COASTAL_FAIRWAY_SCENARIO); // TM
  bS = moveToBox(bS, "trail_mode", FAR2127_COASTAL_FAIRWAY_SCENARIO);
  bS = sendDev(bS, { kind: "press", control: "tb_left" }, FAR2127_COASTAL_FAIRWAY_SCENARIO); // TRUE trails
  bS = sendDev(bS, { kind: "press", control: "vector_mode" }, FAR2127_COASTAL_FAIRWAY_SCENARIO); // TRUE vectors

  // Switch speedSource to GPS (LOG -> BT -> GPS)
  bS = moveToBox(bS, "spd", FAR2127_COASTAL_FAIRWAY_SCENARIO);
  bS = sendDev(bS, { kind: "press", control: "tb_left" }, FAR2127_COASTAL_FAIRWAY_SCENARIO); // BT
  bS = sendDev(bS, { kind: "press", control: "tb_left" }, FAR2127_COASTAL_FAIRWAY_SCENARIO); // GPS

  // With GPS healthy + speedSensorFault=true: TM, TRUE trails, TRUE vectors remain valid!
  bS = sendDev(bS, { kind: "training-fixture", fixture: "speedSensorFault", enabled: true }, FAR2127_COASTAL_FAIRWAY_SCENARIO);
  assert.equal(probeFar2127(devState(bS)).effectiveSpeedSource, "GPS");
  assert.equal(probeFar2127(devState(bS)).effectiveMotionMode, "TM");
  assert.equal(probeFar2127(devState(bS)).effectiveTrailMode, "TRUE");
  assert.equal(probeFar2127(devState(bS)).effectiveVectorMode, "TRUE");

  // With GPS faulted while speedSource=GPS: TM -> RM, TRUE trails -> REL, TRUE vectors -> REL!
  bS = sendDev(bS, { kind: "training-fixture", fixture: "gpsSensorFault", enabled: true }, FAR2127_COASTAL_FAIRWAY_SCENARIO);
  assert.equal(probeFar2127(devState(bS)).effectiveSpeedSource, "MAN");
  assert.equal(probeFar2127(devState(bS)).effectiveMotionMode, "RM");
  assert.equal(probeFar2127(devState(bS)).effectiveTrailMode, "REL");
  assert.equal(probeFar2127(devState(bS)).effectiveVectorMode, "REL");

  // Switch speedSource to REF without locked ref target -> RM, REL trails, REL vectors!
  bS = sendDev(bS, { kind: "training-fixture", fixture: "gpsSensorFault", enabled: false }, FAR2127_COASTAL_FAIRWAY_SCENARIO);
  bS = sendDev(bS, { kind: "training-fixture", fixture: "speedSensorFault", enabled: false }, FAR2127_COASTAL_FAIRWAY_SCENARIO);
  bS = moveToBox(bS, "spd", FAR2127_COASTAL_FAIRWAY_SCENARIO);
  bS = sendDev(bS, { kind: "press", control: "tb_left" }, FAR2127_COASTAL_FAIRWAY_SCENARIO); // REF (un-locked)
  assert.equal(probeFar2127(devState(bS)).effectiveSpeedSource, "MAN");
  assert.equal(probeFar2127(devState(bS)).effectiveMotionMode, "RM");
  assert.equal(probeFar2127(devState(bS)).effectiveTrailMode, "REL");
  assert.equal(probeFar2127(devState(bS)).effectiveVectorMode, "REL");

  // Warmup + vectorMode="TRUE" restored + headingSensorFault=true -> effectiveVectorMode === "REL" immediately!
  let bW = createBridgeSession(ADAPTERS, FAR2127_COASTAL_FAIRWAY_SCENARIO);
  bW = sendDev(bW, { kind: "restore-settings", settings: { vectorMode: "TRUE" } }, FAR2127_COASTAL_FAIRWAY_SCENARIO);
  bW = holdKey(bW, "power", 200, FAR2127_COASTAL_FAIRWAY_SCENARIO); // warmup
  assert.equal(probeFar2127(devState(bW)).effectiveVectorMode, "TRUE");
  bW = sendDev(bW, { kind: "training-fixture", fixture: "headingSensorFault", enabled: true }, FAR2127_COASTAL_FAIRWAY_SCENARIO);
  assert.equal(probeFar2127(devState(bW)).effectiveVectorMode, "REL");
});

test("21. SART NON_IMO->IMO & powerOff (R2-B7/C1-B7), restore-settings ordering (R2-B6/C1-B6), hl_off/rcu_switch overlays (C1-B5/B10), strict bounds (C1-B13a), multi-step wheel, Guidance i18n & Object.prototype immunity (C1-B1/B2)", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;

  // (A) SART active after NON_IMO (120 NM) -> IMO switch: encode/decode & SART OFF both succeed cleanly!
  let bSart = createBridgeSession(ADAPTERS, scen);
  bSart = sendDev(bSart, { kind: "restore-settings", settings: { rangeSet: "NON_IMO", rangeNm: 120 } }, scen);
  bSart = sendDev(bSart, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, scen);
  bSart = holdKey(bSart, "power", 200, scen);
  bSart = sendDev(bSart, { kind: "press", control: "stby_tx" }, scen);
  // Enable SART via Menu 1.8 (saves 120 NM)
  bSart = openMenuItem(bSart, 1, 7, scen);
  bSart = sendDev(bSart, { kind: "press", control: "enter_mark" }, scen);
  bSart = sendDev(bSart, { kind: "pad", control: "cursor_pad", direction: "up" }, scen);
  bSart = sendDev(bSart, { kind: "press", control: "enter_mark" }, scen);
  bSart = sendDev(bSart, { kind: "press", control: "menu" }, scen);
  assert.equal(probeFar2127(devState(bSart)).menuOpen, false);
  // Switch rangeSet to IMO via Menu 6.7 while SART active
  bSart = openMenuItem(bSart, 6, 6, scen);
  bSart = sendDev(bSart, { kind: "press", control: "enter_mark" }, scen);
  bSart = sendDev(bSart, { kind: "pad", control: "cursor_pad", direction: "up" }, scen);
  bSart = sendDev(bSart, { kind: "press", control: "enter_mark" }, scen);
  bSart = sendDev(bSart, { kind: "press", control: "menu" }, scen);
  assert.equal(probeFar2127(devState(bSart)).menuOpen, false);
  assert.equal(probeFar2127(devState(bSart)).rangeSet, "IMO");
  const sartEnc = encodeFar2127Settings(devState(bSart));
  const sartDec = decodeFar2127Settings(sartEnc);
  assert.ok(sartDec !== null && sartDec.rangeNm === 96);

  // Power off while SART active restores pre-SART DSP & clears sartMode/sartSavedDsp!
  const bOffSart = holdKey(bSart, "power", 3100, scen);
  assert.equal(probeFar2127(devState(bOffSart)).powerState, "off");
  assert.equal(probeFar2127(devState(bOffSart)).sartMode, false);
  assert.equal(probeFar2127(devState(bOffSart)).sartHasSavedDsp, false);
  assert.equal(probeFar2127(devState(bOffSart)).rangeNm, 96);

  // (B) TX -> STBY clears trialResult
  let bTr = bootToTx(FAR2127_OPEN_SEA_TRIAL_SCENARIO, { fastArpaAcq: true });
  bTr = sendTick(bTr, 1, FAR2127_OPEN_SEA_TRIAL_SCENARIO);
  bTr = sendDev(bTr, { kind: "press", control: "acq" }, FAR2127_OPEN_SEA_TRIAL_SCENARIO);
  bTr = sendTick(bTr, 3, FAR2127_OPEN_SEA_TRIAL_SCENARIO);
  bTr = sendDev(bTr, { kind: "press", control: "f4" }, FAR2127_OPEN_SEA_TRIAL_SCENARIO); // STATIC
  assert.equal(probeFar2127(devState(bTr)).trialActive, true);
  bTr = sendDev(bTr, { kind: "press", control: "stby_tx" }, FAR2127_OPEN_SEA_TRIAL_SCENARIO); // STBY
  assert.equal(devState(bTr).trialResult, null);
  assert.equal(probeFar2127(devState(bTr)).trialActive, false);

  // (C) restore-settings TM -> RM + offCenter/zoom & presentationMode before motionMode!
  let bR = createBridgeSession(ADAPTERS, scen);
  bR = sendDev(bR, { kind: "restore-settings", settings: { motionMode: "TM", presentationMode: "NU" } }, scen);
  assert.equal(probeFar2127(devState(bR)).effectiveMotionMode, "TM");
  bR = sendDev(bR, { kind: "restore-settings", settings: { motionMode: "RM", offCenter: "ON" } }, scen);
  assert.equal(probeFar2127(devState(bR)).offCenterActive, true);
  assert.equal(probeFar2127(devState(bR)).statusCue, "");
  bR = sendDev(bR, { kind: "restore-settings", settings: { motionMode: "TM" } }, scen);
  bR = sendDev(bR, { kind: "restore-settings", settings: { motionMode: "RM", zoom: "ON" } }, scen);
  assert.equal(probeFar2127(devState(bR)).zoomActive, true);
  assert.equal(probeFar2127(devState(bR)).statusCue, "");

  // (D) Strict min/max bounds in settings codec (zero 1e-9 fuzz!)
  assert.throws(() => encodeFar2127Settings({ gain: -5e-10 }), RangeError);
  assert.throws(() => encodeFar2127Settings({ gain: 100 + 5e-10 }), RangeError);
  assert.throws(() => encodeFar2127Settings({ cpaLimitNm: 0.1 - 5e-10 }), RangeError);

  // (E) hl_off unstickability across power-hold & overlays, and rcu_switch blocked in ALL diagnostic overlays
  let bH = bootToTx(scen);
  bH = sendDev(bH, { kind: "down", control: "hl_off" }, scen);
  assert.equal(probeFar2127(devState(bH)).hlOffHeld, true);
  bH = sendDev(bH, { kind: "down", control: "power" }, scen);
  bH = sendDev(bH, { kind: "up", control: "hl_off", durationMs: 200 }, scen);
  bH = sendDev(bH, { kind: "cancel", control: "power" }, scen);
  assert.equal(probeFar2127(devState(bH)).hlOffHeld, false, "hl_off released during power-hold must clear hlOffHeld");

  // rcu_switch blocked in self-test, lcd-test, confirm-factory-reset, and panel-test
  for (const itemIdx of [1, 2, 3, 6]) {
    const rcuBefore = probeFar2127(devState(bH)).rcuVariant;
    bH = openMenuItem(bH, 9, itemIdx, scen);
    bH = sendDev(bH, { kind: "press", control: "enter_mark" }, scen);
    assert.notEqual(probeFar2127(devState(bH)).selfTestMode, "none");
    bH = sendDev(bH, { kind: "press", control: "rcu_switch" }, scen);
    assert.equal(probeFar2127(devState(bH)).rcuVariant, rcuBefore, `rcu_switch must not swap deck inside overlay item ${itemIdx}`);
    bH = sendDev(bH, { kind: "press", control: "menu" }, scen);
    assert.equal(probeFar2127(devState(bH)).selfTestMode, "none");
  }

  // (F) Warmup tx_stby box cue & multi-step tb_wheel + immediate tunePeakRatio sync + Guidance i18n parity
  let bWarm = createBridgeSession(ADAPTERS, scen);
  bWarm = holdKey(bWarm, "power", 200, scen); // warmup
  bWarm = moveToBox(bWarm, "tx_stby", scen);
  bWarm = sendDev(bWarm, { kind: "press", control: "tb_left" }, scen);
  assert.equal(probeFar2127(devState(bWarm)).statusCue, "power.txBlockedWarmup");
  // Hold index_line during warmup, finish warmup, release -> must NOT spuriously enable PI!
  bWarm = sendDev(bWarm, { kind: "down", control: "index_line" }, scen);
  bWarm = sendDev(bWarm, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, scen);
  bWarm = sendDev(bWarm, { kind: "up", control: "index_line", durationMs: 200 }, scen);
  assert.equal(probeFar2127(devState(bWarm)).piActiveSet, "OFF");

  // Multi-step tb_wheel on gain box & immediate tunePeakRatio update via tuning box
  bWarm = sendDev(bWarm, { kind: "press", control: "stby_tx" }, scen);
  bWarm = moveToBox(bWarm, "gain", scen);
  const g0 = probeFar2127(devState(bWarm)).gain;
  bWarm = sendDev(bWarm, { kind: "rotate", control: "tb_wheel", steps: 5 }, scen);
  assert.equal(probeFar2127(devState(bWarm)).gain, g0 + 10);
  bWarm = moveToBox(bWarm, "tuning", scen);
  bWarm = sendDev(bWarm, { kind: "rotate", control: "tb_wheel", steps: -10 }, scen);
  assert.ok(probeFar2127(devState(bWarm)).tunePeakRatio < 0.75, "tuning box wheel must immediately update tunePeakRatio");

  // Verify Guidance Box keys resolve in locked i18n.mjs (both EN and VI) across menu, targetList, and selfTest overlay
  const checkGuidanceI18n = probe => {
    for (const act of [probe.guidanceLeftAction, probe.guidanceWheelAction, probe.guidanceRightAction]) {
      for (const lang of ["en", "vi"]) {
        const ok = hasFar2127Key(lang, act) || hasFar2127Key(lang, `guidance.action.${act}`);
        assert.equal(ok, true, `guidance action key missing in i18n.mjs (${lang}): ${act}`);
      }
    }
  };
  bWarm = sendDev(bWarm, { kind: "press", control: "menu" }, scen);
  checkGuidanceI18n(probeFar2127(devState(bWarm)));
  bWarm = sendDev(bWarm, { kind: "press", control: "menu" }, scen);
  bWarm = sendDev(bWarm, { kind: "press", control: "target_list" }, scen);
  checkGuidanceI18n(probeFar2127(devState(bWarm)));
  bWarm = sendDev(bWarm, { kind: "press", control: "target_list" }, scen);
  bWarm = openMenuItem(bWarm, 9, 1, scen);
  bWarm = sendDev(bWarm, { kind: "press", control: "enter_mark" }, scen);
  assert.equal(probeFar2127(devState(bWarm)).selfTestMode, "self-test");
  checkGuidanceI18n(probeFar2127(devState(bWarm)));
  bWarm = sendDev(bWarm, { kind: "press", control: "menu" }, scen);
  assert.equal(probeFar2127(devState(bWarm)).selfTestMode, "none");

  // (G) Object.prototype pollution immunity (C1-B1, C1-B2)
  try {
    Object.prototype.motionMode = "TM";
    Object.prototype.offCenter = "ON";
    Object.prototype.rangeSet = "NON_IMO";
    Object.prototype.steps = 999;
    Object.prototype.wrap = true;
    Object.prototype.maritimeBus = { simTick: 99999 };
    Object.prototype.tick = 88888;

    // Codec stays completely unaffected by polluted Object.prototype!
    const pEnc = encodeFar2127Settings({ gain: 60 });
    const pDec = decodeFar2127Settings(pEnc);
    assert.deepEqual(pDec, { gain: 60 });

    // Reducer ignores polluted steps/maritimeBus/tick/wrap!
    const stInit = initialFar2127State();
    const afterTick = reduceFar2127(stInit, { kind: "tick" });
    assert.equal(afterTick.simTick, 1, "polluted Object.prototype.steps/maritimeBus/tick must not hijack simTick");
  } finally {
    delete Object.prototype.motionMode;
    delete Object.prototype.offCenter;
    delete Object.prototype.rangeSet;
    delete Object.prototype.steps;
    delete Object.prototype.wrap;
    delete Object.prototype.maritimeBus;
    delete Object.prototype.tick;
  }
});

test("22. Regression Suite (M-REG-1..M-REG-11: zero-dt lost split-brain, Object.prototype signal seal, off-PPI mark/EBL, partial restore, overlay holds, TM round4, rotate steps:0 & watchFreeze STBY, Bridge Sync seal, monotonic marks, uniform numeric validation & standalone/custom stress105Targets)", () => {
  const fw = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  const openSea = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  const sar = FAR2127_SAR_SART_FAULTS_SCENARIO;
  const assertNoNullProto = (value, seen = new WeakSet(), p = "root") => {
    if (value === null || typeof value !== "object") return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) assertNoNullProto(value[i], seen, `${p}[${i}]`);
    } else {
      assert.equal(Object.getPrototypeOf(value), Object.prototype, `null-proto or non-Object.prototype leaked at ${p}`);
      for (const k of Object.keys(value)) assertNoNullProto(value[k], seen, `${p}.${k}`);
    }
    seen.delete(value);
  };

  // M-REG-1a: Lost fused / dangerous TT must stay lost across fusion, AIS, cpaDanger & ttLost on dtSec=0 videoFault clear
  {
    let b = createBridgeSession(ADAPTERS, openSea);
    b = sendDev(b, { kind: "restore-settings", settings: { cpaLimitNm: 2.0, tcpaLimitMin: 30, fusionEnabled: "ON" } }, openSea);
    b = sendDev(b, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, openSea);
    b = sendDev(b, { kind: "training-fixture", fixture: "fastArpaAcq", enabled: true }, openSea);
    b = holdKey(b, "power", 200, openSea);
    b = sendDev(b, { kind: "press", control: "stby_tx" }, openSea);
    b = sendTick(b, 1, openSea);
    b = sendDev(b, { kind: "press", control: "acq" }, openSea);
    b = sendTick(b, 3, openSea);
    b = sendDev(b, { kind: "training-fixture", fixture: "videoFault", enabled: true }, openSea);
    b = sendTick(b, 2, openSea);
    assert.equal(devState(b).arpaAis.arpaTargets[0].status, "lost");

    b = sendDev(b, { kind: "training-fixture", fixture: "videoFault", enabled: false }, openSea);
    const t01 = devState(b).arpaAis.arpaTargets.find(t => t.targetId === "T01");
    assert.equal(t01.status, "lost");
    assert.equal(t01.dangerous, false);
    assert.equal(t01.fused, false);
    assert.equal(
      devState(b).arpaAis.fusion.pairs.some(p => p.targetId === "T01"),
      false,
      "lost TT must not appear in fusion.pairs"
    );
    assert.equal(
      devState(b).arpaAis.ais.targets.some(a => a.fused === true && a.fusedWithTargetId === "T01"),
      false,
      "AIS target must not stay fused with lost TT"
    );
    const cpaAl = devState(b).arpaAis.alarms.queue.find(a => a.id === "cpaDanger");
    assert.equal(Boolean(cpaAl && cpaAl.entities.includes("T01")), false, "lost TT must not raise cpaDanger");
    const lostAl = devState(b).arpaAis.alarms.queue.find(a => a.id === "ttLost");
    assert.ok(lostAl && lostAl.entities.includes("T01"), "lost TT must remain in ttLost alarm");

    // M-REG-1d: Acked lost TT under fastArpaAcq=true must retain lostAcked=true when fastArpaAcq toggled false at dtSec=0
    for (let i = 0; i < 6; i++) {
      if (!probeFar2127(devState(b)).buzzerActive) break;
      b = sendDev(b, { kind: "press", control: "alarm_ack" }, openSea);
    }
    assert.equal(devState(b).arpaAis.arpaTargets.find(t => t.targetId === "T01").lostAcked, true);
    b = sendDev(b, { kind: "training-fixture", fixture: "fastArpaAcq", enabled: false }, openSea);
    assert.equal(devState(b).arpaAis.arpaTargets.find(t => t.targetId === "T01").lostAcked, true);
    assert.equal(devState(b).arpaAis.alarms.queue.some(a => a.id === "ttLost" && !a.acked), false);
  }

  // M-REG-1b: Lost REF target must NOT re-validate refSolution / TM / TRUE vectors at dtSec=0
  {
    let b = createBridgeSession(ADAPTERS, fw);
    b = sendDev(b, { kind: "restore-settings", settings: { speedSource: "REF", motionMode: "TM", presentationMode: "NU", vectorMode: "TRUE" } }, fw);
    b = sendDev(b, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, fw);
    b = sendDev(b, { kind: "training-fixture", fixture: "fastArpaAcq", enabled: true }, fw);
    b = holdKey(b, "power", 200, fw);
    b = sendDev(b, { kind: "press", control: "stby_tx" }, fw);
    b = sendTick(b, 1, fw);
    b = sendDev(b, { kind: "press", control: "acq" }, fw);
    b = sendTick(b, 3, fw);
    b = moveToBox(b, "target_data_1", fw);
    b = sendDev(b, { kind: "press", control: "tb_wheel_push" }, fw); // designate REF
    b = sendDev(b, { kind: "training-fixture", fixture: "videoFault", enabled: true }, fw);
    b = sendTick(b, 2, fw);
    assert.equal(devState(b).arpaAis.arpaTargets[0].status, "lost");

    b = sendDev(b, { kind: "training-fixture", fixture: "videoFault", enabled: false }, fw);
    const p = probeFar2127(devState(b));
    assert.equal(devState(b).arpaAis.arpaTargets[0].status, "lost");
    assert.equal(p.refValid, false, "lost REF target must not validate refSolution at dtSec=0");
    assert.equal(p.effectiveMotionMode, "RM");
    assert.equal(p.effectiveVectorMode, "REL");
    assert.equal(p.effectiveSpeedSource, "MAN");
    assert.ok(p.activeAlarmIds.includes("ttLost"));
  }

  // M-REG-1c: Dual-lost 1-visible / 1-occluded TT must preserve BOTH entities in ttLost.entities on dtSec=0
  {
    let b = createBridgeSession(ADAPTERS, sar);
    b = sendDev(b, { kind: "restore-settings", settings: { blindSector1On: "ON" } }, sar);
    b = sendDev(b, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, sar);
    b = sendDev(b, { kind: "training-fixture", fixture: "fastArpaAcq", enabled: true }, sar);
    b = holdKey(b, "power", 200, sar);
    b = sendDev(b, { kind: "press", control: "stby_tx" }, sar);
    b = sendTick(b, 1, sar);
    b = sendDev(b, { kind: "press", control: "acq" }, sar);
    b = sendDev(b, { kind: "press", control: "acq" }, sar);
    b = sendTick(b, 3, sar);
    b = sendDev(b, { kind: "training-fixture", fixture: "videoFault", enabled: true }, sar);
    b = sendTick(b, 2, sar);
    assert.deepEqual(
      devState(b).arpaAis.arpaTargets.map(t => [t.targetId, t.status, t.lostAcked]),
      [["T01", "lost", false], ["T02", "lost", false]]
    );
    b = sendDev(b, { kind: "analog", control: "inst_helm", value: 172 }, sar);
    b = sendDev(b, { kind: "training-fixture", fixture: "videoFault", enabled: false }, sar);
    assert.deepEqual(
      devState(b).arpaAis.arpaTargets.map(t => [t.targetId, t.status, t.lostAcked]),
      [["T01", "lost", false], ["T02", "lost", false]]
    );
    const lostAl = devState(b).arpaAis.alarms.queue.find(a => a.id === "ttLost");
    assert.ok(lostAl, "ttLost alarm must remain active");
    assert.deepEqual(lostAl.entities, ["T01", "T02"], "visible lost T01 must NOT be dropped from ttLost.entities when T02 is occluded");
  }

  // M-REG-2: Complete Object.prototype pollution seal across signal, radarMap & blindSectors
  {
    let bClean = bootToTx(fw);
    bClean = sendTick(bClean, 1, fw);
    const cleanProbe = probeFar2127(devState(bClean));
    const cleanSummary = devState(bClean).lastSignalSummary;

    try {
      Object.prototype.radarMap = { navLines: [{}], waypoints: [{}], marks: [{}] };
      Object.prototype.triggerFault = true;
      Object.prototype.videoFault = true;
      Object.prototype.azimuthFault = true;
      Object.prototype.headlineFault = true;
      Object.prototype.sartBeaconActive = true;
      Object.prototype.sart = true;
      Object.prototype.seaStateOverride = 6;
      Object.prototype.pmMode = "ON";
      Object.prototype.blindSectors = [{ startDeg: 0, endDeg: 359, relative: true }];
      Object.prototype.racon = { code: "Z", rangeNm: 1 };
      Object.prototype.clock = 99999;
      Object.prototype.bearingBins = 12;
      Object.prototype.enabled = false;

      let bPolluted = bootToTx(fw);
      bPolluted = sendTick(bPolluted, 1, fw);
      assert.deepEqual(probeFar2127(devState(bPolluted)), cleanProbe, "polluted Object.prototype signal keys must not affect probeFar2127");
      assert.deepEqual(devState(bPolluted).lastSignalSummary, cleanSummary, "polluted Object.prototype signal keys must not leak into evaluateFar2127PolarEchoGrid");
      assertCanonicalJsonTree(devState(bPolluted));

      // Bridge-sync scenario (no own radarMap) must stay {0, 0, 0}
      let bNoMap = bootToTx(FAR2127_BRIDGE_SYNC_SCENARIO);
      bNoMap = sendTick(bNoMap, 1, FAR2127_BRIDGE_SYNC_SCENARIO);
      assert.deepEqual(
        {
          n: devState(bNoMap).radarMap.navLinesCount,
          w: devState(bNoMap).radarMap.waypointsCount,
          m: devState(bNoMap).radarMap.scenarioMarksCount,
        },
        { n: 0, w: 0, m: 0 }
      );

      // SAR blind sector must still skip target 574041004 (placed in aft-mast 172-188 rel via inst_helm=205) even with Object.prototype.enabled = false
      let bSar = createBridgeSession(ADAPTERS, sar);
      bSar = sendDev(bSar, { kind: "restore-settings", settings: { blindSector1On: "ON" } }, sar);
      bSar = sendDev(bSar, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, sar);
      bSar = holdKey(bSar, "power", 200, sar);
      bSar = sendDev(bSar, { kind: "press", control: "stby_tx" }, sar);
      bSar = sendDev(bSar, { kind: "analog", control: "inst_helm", value: 205 }, sar);
      bSar = sendTick(bSar, 1, sar);
      for (let i = 0; i < 6; i++) bSar = sendDev(bSar, { kind: "press", control: "acq" }, sar);
      const acquiredMmsis = devState(bSar).arpaAis.arpaTargets.map(t => t.mmsi);
      assert.equal(acquiredMmsis.includes("574041004"), false, "polluted Object.prototype.enabled=false must not disable blind sector skip");
      assert.equal(acquiredMmsis.length, 4, "all 4 non-blind SAR targets should still be acquired");
    } finally {
      delete Object.prototype.radarMap;
      delete Object.prototype.triggerFault;
      delete Object.prototype.videoFault;
      delete Object.prototype.azimuthFault;
      delete Object.prototype.headlineFault;
      delete Object.prototype.sartBeaconActive;
      delete Object.prototype.sart;
      delete Object.prototype.seaStateOverride;
      delete Object.prototype.pmMode;
      delete Object.prototype.blindSectors;
      delete Object.prototype.racon;
      delete Object.prototype.clock;
      delete Object.prototype.bearingBins;
      delete Object.prototype.enabled;
    }
  }

  // M-REG-3: Off-PPI mark box tb_left (dropMarkAtCursor) & tb_right (toggleEblOffset) stay cleanly inside PPI
  {
    let b = bootToTx(fw);
    b = sendTick(b, 1, fw);
    b = moveToBox(b, "mark", fw);
    assert.equal(devState(b).cursor.region, "box");

    b = sendDev(b, { kind: "press", control: "tb_left" }, fw);
    assert.equal(devState(b).marks.length, 1);
    const m = devState(b).marks[0];
    assert.equal(Math.hypot(m.xFrac, m.yFrac), 0);
    assert.equal(m.rangeNm, 0);

    b = sendDev(b, { kind: "press", control: "tb_right" }, fw);
    const eo = devState(b).eblOffset;
    assert.equal(eo.active, true);
    assert.equal(Math.hypot(eo.originXFrac, eo.originYFrac), 0);
    assert.equal(eo.originRangeNm, 0);
  }

  // M-REG-4: Partial restore-settings preserves existing offCenter / zoom while explicit exclusions still enforce cleanly
  {
    const s1 = reduceFar2127(initialFar2127State(), { kind: "restore-settings", settings: { motionMode: "RM", offCenter: "ON" } });
    assert.equal(s1.offCenter.active, true);
    const s2 = reduceFar2127(s1, { kind: "restore-settings", settings: { gain: 72 } });
    assert.equal(s2.dsp.gain, 72);
    assert.equal(s2.offCenter.active, true, "partial restore-settings must preserve existing offCenter");
    assert.equal(reduceFar2127(s2, { kind: "restore-settings", settings: { zoom: "ON" } }).offCenter.active, false);
    assert.equal(reduceFar2127(s2, { kind: "restore-settings", settings: { rangeNm: 96 } }).offCenter.active, false);
    assert.equal(reduceFar2127(s2, { kind: "restore-settings", settings: { presentationMode: "NU", motionMode: "TM" } }).offCenter.active, false);

    const z1 = reduceFar2127(initialFar2127State(), { kind: "restore-settings", settings: { motionMode: "RM", zoom: "ON" } });
    assert.equal(z1.zoom.active, true);
    const z2 = reduceFar2127(z1, { kind: "restore-settings", settings: { gain: 72 } });
    assert.equal(z2.dsp.gain, 72);
    assert.equal(z2.zoom.active, true, "partial restore-settings must preserve existing zoom");
    assert.equal(reduceFar2127(z2, { kind: "restore-settings", settings: { offCenter: "ON" } }).zoom.active, false);
    assert.equal(reduceFar2127(z2, { kind: "restore-settings", settings: { rangeNm: 0.125 } }).zoom.active, false);
    assert.equal(reduceFar2127(z2, { kind: "restore-settings", settings: { presentationMode: "NU", motionMode: "TM" } }).zoom.active, false);
  }

  // M-REG-5: Hold keys pressed down inside ALL 4 diagnostic overlays do NOT fire after exit; panel-test logging intact
  {
    let b = bootToTx(fw);
    b = sendTick(b, 1, fw);
    b = sendDev(b, { kind: "press", control: "acq" }, fw);
    assert.equal(probeFar2127(devState(b)).arpaCount, 1);
    assert.equal(probeFar2127(devState(b)).piActiveSet, "OFF");

    for (const itemIdx of [1, 2, 3, 6]) {
      for (const [ctrl, dur] of [["index_line", 900], ["cancel_trails", 900], ["target_cancel", 1300]]) {
        const piBefore = probeFar2127(devState(b)).piActiveSet;
        const trailEpochBefore = probeFar2127(devState(b)).trailEraseEpoch;
        const arpaBefore = probeFar2127(devState(b)).arpaCount;

        b = openMenuItem(b, 9, itemIdx, fw);
        b = sendDev(b, { kind: "press", control: "enter_mark" }, fw);
        assert.notEqual(probeFar2127(devState(b)).selfTestMode, "none");
        b = sendDev(b, { kind: "down", control: ctrl }, fw);
        b = sendDev(b, { kind: "press", control: "menu" }, fw);
        assert.equal(probeFar2127(devState(b)).selfTestMode, "none");
        b = sendDev(b, { kind: "up", control: ctrl, durationMs: dur }, fw);

        assert.equal(probeFar2127(devState(b)).piActiveSet, piBefore, `${ctrl} down inside overlay ${itemIdx} must not activate PI on exit`);
        assert.equal(probeFar2127(devState(b)).trailEraseEpoch, trailEpochBefore, `${ctrl} down inside overlay ${itemIdx} must not erase trails`);
        assert.equal(probeFar2127(devState(b)).arpaCount, arpaBefore, `${ctrl} down inside overlay ${itemIdx} must not cancel TT`);
      }
    }

    // Confirming factory reset while index_line is held down preserves indexLinePendingRelease
    b = openMenuItem(b, 9, 6, fw);
    b = sendDev(b, { kind: "press", control: "enter_mark" }, fw);
    b = sendDev(b, { kind: "down", control: "index_line" }, fw);
    b = sendDev(b, { kind: "pad", control: "cursor_pad", direction: "right" }, fw);
    b = sendDev(b, { kind: "press", control: "enter_mark" }, fw);
    assert.equal(probeFar2127(devState(b)).selfTestMode, "none");
    b = sendDev(b, { kind: "up", control: "index_line", durationMs: 300 }, fw);
    assert.equal(probeFar2127(devState(b)).piActiveSet, "OFF", "index_line held across factory reset must not enable PI");

    // panel-test still records normal presses including hold-key press inside panel-test
    b = openMenuItem(b, 9, 2, fw);
    b = sendDev(b, { kind: "press", control: "enter_mark" }, fw);
    assert.equal(probeFar2127(devState(b)).selfTestMode, "panel-test");
    b = holdKey(b, "index_line", 300, fw);
    assert.equal(probeFar2127(devState(b)).panelTestLastControl, "index_line");
    assert.equal(probeFar2127(devState(b)).panelTestPressCount, 1);
    b = sendDev(b, { kind: "press", control: "menu" }, fw);
    assert.equal(probeFar2127(devState(b)).selfTestMode, "none");
  }

  // M-REG-6: stepTmOriginOneSecond post-round4 boundary never exceeds 0.75
  {
    let stTm = initialFar2127State();
    stTm = reduceFar2127(stTm, { kind: "restore-settings", settings: { rangeSet: "NON_IMO", rangeNm: 1, presentationMode: "NU", motionMode: "TM" } });
    stTm = reduceFar2127(stTm, { kind: "training-fixture", fixture: "skipWarmup", enabled: true });
    stTm = reduceFar2127(stTm, { kind: "down", control: "power" });
    stTm = reduceFar2127(stTm, { kind: "press", control: "power", hold: false });
    stTm = reduceFar2127(stTm, { kind: "press", control: "stby_tx" });
    stTm = reduceFar2127(stTm, { kind: "analog", control: "inst_helm", value: 24 });
    stTm = reduceFar2127(stTm, { kind: "analog", control: "inst_speed", value: 0.1 });
    stTm = { ...stTm, tmOriginNm: { xNm: 0.305035, yNm: -0.685125, xFrac: 0.305, yFrac: -0.6851 } };
    const stTmNext = reduceFar2127(stTm, { kind: "tick", steps: 1 });
    const tmHypot = Math.hypot(stTmNext.tmOriginNm.xFrac, stTmNext.tmOriginNm.yFrac);
    assert.ok(tmHypot <= 0.75, `stepTmOriginOneSecond must never exceed 0.75 after round4, got ${tmHypot}`);
    assert.ok(Math.abs(stTmNext.tmOriginNm.xNm / stTmNext.rangeNm - stTmNext.tmOriginNm.xFrac) < 1e-3);
    assert.ok(Math.abs(stTmNext.tmOriginNm.yNm / stTmNext.rangeNm - stTmNext.tmOriginNm.yFrac) < 1e-3);
  }

  // M-REG-7: Direct reduceFar2127 rotate steps:0 throws RangeError & TX -> STBY preserves alarm.watchFreeze
  {
    let b = createBridgeSession(ADAPTERS, fw);
    b = sendDev(b, { kind: "restore-settings", settings: { watchAlarmIntervalMin: "6m" } }, fw);
    b = sendDev(b, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, fw);
    b = sendDev(b, { kind: "training-fixture", fixture: "fastWatchTimer", enabled: true }, fw);
    b = holdKey(b, "power", 200, fw);
    b = sendDev(b, { kind: "press", control: "stby_tx" }, fw);

    const txState = devState(b);
    assert.throws(() => reduceFar2127(txState, { kind: "rotate", control: "tb_wheel", steps: 0 }), RangeError);
    assert.throws(() => reduceFar2127(txState, { kind: "rotate", control: "gain", steps: 0 }), RangeError);

    b = sendTick(b, 10, fw);
    assert.equal(probeFar2127(devState(b)).watchDisplayFrozen, true);
    assert.equal(probeFar2127(devState(b)).statusCue, "alarm.watchFreeze");

    b = sendDev(b, { kind: "press", control: "stby_tx" }, fw);
    assert.equal(probeFar2127(devState(b)).powerState, "standby");
    assert.equal(probeFar2127(devState(b)).watchDisplayFrozen, true);
    assert.equal(probeFar2127(devState(b)).statusCue, "alarm.watchFreeze");
  }

  // M-REG-8 (ITER3-BUG-01): Complete Object.prototype seal on FAR2127_BRIDGE_SYNC_SCENARIO (6 NM, 0.5 NM & stress105Targets)
  // and frozen landmasses (reflectivity=0), with ZERO Object.create(null) leaks on deviceState / probe / signalState
  {
    const runBridgeSyncCase = (settings, stress = false) => {
      let b = createBridgeSession(ADAPTERS, FAR2127_BRIDGE_SYNC_SCENARIO);
      b = sendDev(b, { kind: "restore-settings", settings }, FAR2127_BRIDGE_SYNC_SCENARIO);
      b = sendDev(b, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, FAR2127_BRIDGE_SYNC_SCENARIO);
      if (stress) {
        b = sendDev(b, { kind: "training-fixture", fixture: "stress105Targets", enabled: true }, FAR2127_BRIDGE_SYNC_SCENARIO);
      }
      b = holdKey(b, "power", 200, FAR2127_BRIDGE_SYNC_SCENARIO);
      b = sendDev(b, { kind: "press", control: "stby_tx" }, FAR2127_BRIDGE_SYNC_SCENARIO);
      b = sendTick(b, 1, FAR2127_BRIDGE_SYNC_SCENARIO);
      return devState(b);
    };

    const clean6 = runBridgeSyncCase({ rangeNm: 6, gain: 70, ir: "OFF" }, false);
    const clean05 = runBridgeSyncCase({ rangeNm: 0.5, gain: 65, ir: "OFF" }, false);
    const cleanStress = runBridgeSyncCase({ rangeNm: 6, gain: 70, ir: "OFF" }, true);
    let bLandClean = bootToTx(fw);
    bLandClean = sendTick(bLandClean, 1, fw);
    const cleanLand = devState(bLandClean);
    assert.equal(clean6.lastSignalSummary.visibleContactCount, 2);

    try {
      Object.prototype.radarVisible = false;
      Object.prototype.seaState = 6;
      Object.prototype.rainRate = 6;
      Object.prototype.rainSqualls = [{ lat: 10.5, lon: 106.753, radiusNm: 0.4, intensity: 1.0 }];
      Object.prototype.interferenceSource = true;
      Object.prototype.interferenceLevel = 3;
      Object.prototype.reflectivity = 0;

      const pol6 = runBridgeSyncCase({ rangeNm: 6, gain: 70, ir: "OFF" }, false);
      const pol05 = runBridgeSyncCase({ rangeNm: 0.5, gain: 65, ir: "OFF" }, false);
      const polStress = runBridgeSyncCase({ rangeNm: 6, gain: 70, ir: "OFF" }, true);
      let bLandPol = bootToTx(fw);
      bLandPol = sendTick(bLandPol, 1, fw);
      const polLand = devState(bLandPol);

      assert.deepEqual(pol6.lastSignalSummary, clean6.lastSignalSummary, "Bridge Sync 6 NM signal summary must be bit-identical under pollution");
      assert.deepEqual(probeFar2127(pol6), probeFar2127(clean6), "Bridge Sync 6 NM probe must be bit-identical under pollution");
      assert.deepEqual(pol05.lastSignalSummary, clean05.lastSignalSummary, "Bridge Sync 0.5 NM signal summary must be bit-identical under pollution");
      assert.deepEqual(probeFar2127(pol05), probeFar2127(clean05), "Bridge Sync 0.5 NM probe must be bit-identical under pollution");
      assert.deepEqual(polStress.lastSignalSummary, cleanStress.lastSignalSummary, "Bridge Sync stress105Targets signal summary must be bit-identical under pollution");
      assert.deepEqual(probeFar2127(polStress), probeFar2127(cleanStress), "Bridge Sync stress105Targets probe must be bit-identical under pollution");
      assert.deepEqual(polLand.lastSignalSummary, cleanLand.lastSignalSummary, "Coastal Fairway frozen landmasses must resist Object.prototype.reflectivity=0");
      assert.deepEqual(probeFar2127(polLand), probeFar2127(cleanLand));

      for (const st of [pol6, pol05, polStress, polLand]) {
        assertCanonicalJsonTree(st);
        assertNoNullProto(st);
        assertNoNullProto(probeFar2127(st));
        assertNoNullProto(buildFar2127RadarSignalState(st));
      }
    } finally {
      delete Object.prototype.radarVisible;
      delete Object.prototype.seaState;
      delete Object.prototype.rainRate;
      delete Object.prototype.rainSqualls;
      delete Object.prototype.interferenceSource;
      delete Object.prototype.interferenceLevel;
      delete Object.prototype.reflectivity;
    }
  }

  // M-REG-9 (ITER3-BUG-02): Monotonic unique drop-mark IDs past ring-buffer capacity (105 drops -> M66..M105)
  {
    let b = bootToTx(fw);
    b = sendTick(b, 1, fw);
    for (let i = 0; i < 105; i++) {
      b = sendDev(b, { kind: "press", control: "enter_mark" }, fw);
    }
    const marks = devState(b).marks;
    assert.equal(marks.length, 40);
    assert.equal(new Set(marks.map(m => m.id)).size, 40, "all 40 ring-buffer mark IDs must be strictly unique");
    assert.deepEqual(
      marks.map(m => m.id),
      Array.from({ length: 40 }, (_, i) => `M${String(66 + i).padStart(2, "0")}`)
    );
  }

  // M-REG-10: Direct reduceFar2127 validates numeric inputs uniformly even while powerState === "off" or power is held
  {
    const offState = initialFar2127State();
    assert.equal(offState.powerState, "off");
    assert.throws(() => reduceFar2127(offState, { kind: "rotate", control: "gain", steps: 0 }), RangeError);
    assert.throws(() => reduceFar2127(offState, { kind: "analog", control: "gain", value: Number.NaN }), RangeError);
    assert.throws(() => reduceFar2127(offState, { kind: "pointer", control: "trackball", dx: Number.POSITIVE_INFINITY, dy: 0 }), RangeError);
    assert.throws(() => reduceFar2127(offState, { kind: "touch", control: "trackball", x: Number.NaN, y: 10 }), RangeError);
    assert.equal(reduceFar2127(offState, { kind: "rotate", control: "gain", steps: 2 }), offState);

    const heldPowerState = reduceFar2127(offState, { kind: "down", control: "power" });
    assert.throws(() => reduceFar2127(heldPowerState, { kind: "rotate", control: "gain", steps: 0 }), RangeError);

    // Warmup pointer/touch accepts only control === "trackball" cleanly
    let warmupSt = reduceFar2127(offState, { kind: "down", control: "power" });
    warmupSt = reduceFar2127(warmupSt, { kind: "press", control: "power", hold: false });
    assert.equal(warmupSt.powerState, "warmup");
    assert.equal(reduceFar2127(warmupSt, { kind: "pointer", control: "gain", dx: 15, dy: 10 }), warmupSt);
    assert.equal(reduceFar2127(warmupSt, { kind: "touch", control: "gain", x: 100, y: 100 }), warmupSt);
    const warmupMoved = reduceFar2127(warmupSt, { kind: "pointer", control: "trackball", dx: 15, dy: 10 });
    assert.equal(warmupMoved.cursor.xPx, warmupSt.cursor.xPx + 15);
    assert.equal(warmupMoved.cursor.yPx, warmupSt.cursor.yPx + 10);
  }

  // M-REG-11 (M3-ITER4-R1-B1): stress105Targets works cleanly across ALL 5 official scenarios via single-device
  // createSession, direct reduceFar2127, and custom-ID createBridgeSession with zero TypeError and strict canonicality
  {
    const officialScenarios = [
      FAR2127_COASTAL_FAIRWAY_SCENARIO,
      FAR2127_CLUTTER_HARBOR_SCENARIO,
      FAR2127_OPEN_SEA_TRIAL_SCENARIO,
      FAR2127_SAR_SART_FAULTS_SCENARIO,
      FAR2127_BRIDGE_SYNC_SCENARIO,
    ];
    for (const sc of officialScenarios) {
      let sess = createSession(FAR2127_ADAPTER, sc);
      sess = dispatch(sess, FAR2127_ADAPTER, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, sc);
      sess = dispatch(sess, FAR2127_ADAPTER, { kind: "training-fixture", fixture: "stress105Targets", enabled: true }, sc);
      sess = dispatch(sess, FAR2127_ADAPTER, { kind: "down", control: "power" }, sc);
      sess = dispatch(sess, FAR2127_ADAPTER, { kind: "up", control: "power", durationMs: 200 }, sc);
      sess = dispatch(sess, FAR2127_ADAPTER, { kind: "press", control: "stby_tx" }, sc);
      sess = dispatch(sess, FAR2127_ADAPTER, { kind: "tick", steps: 2 }, sc);
      sess = dispatch(sess, FAR2127_ADAPTER, { kind: "press", control: "acq" }, sc);
      sess = dispatch(sess, FAR2127_ADAPTER, { kind: "tick", steps: 1 }, sc);

      const st = sess.deviceState;
      const pr = probeFar2127(st);
      assert.equal(pr.powerState, "transmit", `single-device ${sc.id} must reach TX under stress105Targets`);
      assert.ok(st.lastSignalSummary.visibleContactCount > 0, `single-device ${sc.id} must populate radar contacts under stress105Targets`);
      assert.ok(pr.arpaCount >= 1, `single-device ${sc.id} must acquire an ARPA target under stress105Targets`);
      assertCanonicalJsonTree(st);
      assertNoNullProto(st);
      assertNoNullProto(pr);
      assertNoNullProto(buildFar2127RadarSignalState(st));
    }

    // Direct reduceFar2127 + stress105Targets
    let stDirect = initialFar2127State();
    stDirect = reduceFar2127(stDirect, { kind: "training-fixture", fixture: "skipWarmup", enabled: true });
    stDirect = reduceFar2127(stDirect, { kind: "training-fixture", fixture: "stress105Targets", enabled: true });
    stDirect = reduceFar2127(stDirect, { kind: "down", control: "power" });
    stDirect = reduceFar2127(stDirect, { kind: "press", control: "power", hold: false });
    stDirect = reduceFar2127(stDirect, { kind: "press", control: "stby_tx" });
    stDirect = reduceFar2127(stDirect, { kind: "tick", steps: 2 });
    stDirect = reduceFar2127(stDirect, { kind: "press", control: "acq" });
    stDirect = reduceFar2127(stDirect, { kind: "tick", steps: 1 });
    const prDirect = probeFar2127(stDirect);
    assert.equal(prDirect.powerState, "transmit");
    assert.ok(stDirect.lastSignalSummary.visibleContactCount > 0, "direct reduceFar2127 must populate contacts under stress105Targets");
    assert.ok(prDirect.arpaCount >= 1, "direct reduceFar2127 must acquire an ARPA target under stress105Targets");
    assertCanonicalJsonTree(stDirect);
    assertNoNullProto(stDirect);
    assertNoNullProto(prDirect);
    assertNoNullProto(buildFar2127RadarSignalState(stDirect));

    // Custom-ID createBridgeSession ("custom-world-001") + stress105Targets
    const customIdScenario = Object.freeze({ ...FAR2127_BRIDGE_SYNC_SCENARIO, id: "custom-world-001" });
    let bCustom = createBridgeSession(ADAPTERS, customIdScenario);
    bCustom = sendDev(bCustom, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, customIdScenario);
    bCustom = sendDev(bCustom, { kind: "training-fixture", fixture: "stress105Targets", enabled: true }, customIdScenario);
    bCustom = holdKey(bCustom, "power", 200, customIdScenario);
    bCustom = sendDev(bCustom, { kind: "press", control: "stby_tx" }, customIdScenario);
    bCustom = sendTick(bCustom, 2, customIdScenario);
    bCustom = sendDev(bCustom, { kind: "press", control: "acq" }, customIdScenario);
    bCustom = sendTick(bCustom, 1, customIdScenario);
    const stCustom = devState(bCustom);
    const prCustom = probeFar2127(stCustom);
    assert.equal(prCustom.powerState, "transmit");
    assert.ok(stCustom.lastSignalSummary.visibleContactCount > 0, "custom-ID bridge session must populate contacts under stress105Targets");
    assert.ok(prCustom.arpaCount >= 1, "custom-ID bridge session must acquire an ARPA target under stress105Targets");
    assertCanonicalJsonTree(stCustom);
    assertNoNullProto(stCustom);
    assertNoNullProto(prCustom);
    assertNoNullProto(buildFar2127RadarSignalState(stCustom));
  }
});

test("23. M6-T1 Regressions — Structured probeFar2127, snapshotEventData <=1000 Cap, Plain-Object Codec, tmResetCount, Trail Accumulation, EBL Offset Slot-1 & Menu Toggle", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;

  // 1. Structured probeFar2127 sub-objects & snapshotEventData safety under 100 ARPA + 1000 AIS
  let b = bootToTx(scen, { fastArpaAcq: true });
  b = sendDev(b, { kind: "training-fixture", fixture: "stress105Targets", enabled: true }, scen);
  b = sendDev(b, { kind: "training-fixture", fixture: "stress1000Ais", enabled: true }, scen);
  b = sendTick(b, 1, scen);
  for (let i = 0; i < 100; i++) b = sendDev(b, { kind: "press", control: "acq" }, scen);
  b = sendTick(b, 3, scen);
  const pFull = probeFar2127(devState(b));
  assert.equal(pFull.arpaTargets.length, 100);
  assert.equal(pFull.aisCount, pFull.aisDisplayedCount);
  assert.equal(Object.hasOwn(pFull, "aisTargets"), false, "probeFar2127 must NEVER embed 1000-element aisTargets array");
  assert.equal(pFull.ringIntervalNm, 1);
  assert.equal(pFull.ringCount, 6);
  assert.equal(pFull.imoMode, true);
  assert.equal(typeof pFull.ebl1, "object");
  assert.equal(typeof pFull.vrm1, "object");
  assert.equal(typeof pFull.pi, "object");
  assert.equal(pFull.pi.sets.length, 4);
  assert.equal(typeof pFull.cursor, "object");
  assert.equal(typeof pFull.marks, "object");
  assert.equal(typeof pFull.alarms, "object");
  assert.equal(typeof pFull.menu, "object");
  assert.ok(Array.isArray(pFull.nmeaOut) && pFull.nmeaOut.length > 0);
  // snapshotEventData throws if >1000 nodes
  snapshotEventData(pFull, { freeze: true });

  // 2. decodeFar2127Settings accepts validated plain settings objects, rejects tampered envelope objects
  const plainDec = decodeFar2127Settings({
    imoMode: false,
    panelDimmerPct: 0,
    trailNarrow: 2,
    osTrail: 2,
    piLineCount: 6,
    radarMapEnabled: false,
    blindSectors: [{ enabled: true, startDeg: 345, endDeg: 15 }],
  });
  assert.ok(plainDec !== null);
  assert.equal(plainDec.imoMode, false);
  assert.equal(plainDec.panelDimmerPct, 0);
  assert.equal(plainDec.trailNarrow, "NARROW2");
  assert.equal(plainDec.osTrail, "2");
  assert.equal(plainDec.piLineCount, "6");
  assert.equal(plainDec.radarMapEnabled, false);
  assert.equal(plainDec.blindSectors.length, 1);
  // Tampered envelope object must be strictly rejected
  const encObj = JSON.parse(encodeFar2127Settings(devState(b)));
  encObj.settings.gain = 99;
  assert.equal(decodeFar2127Settings(encObj), null, "Tampered envelope object without re-signed contentFingerprint must return null");

  // 3. EBL Offset preserves slot 1 on subsequent ebl_on / vrm_on (T1-111 / T1-116)
  let bOff = bootToTx(scen);
  bOff = sendDev(bOff, { kind: "touch", control: "trackball", x: 640, y: 400, phase: "move" }, scen);
  bOff = sendDev(bOff, { kind: "press", control: "ebl_offset" }, scen);
  assert.equal(probeFar2127(devState(bOff)).eblOffsetActive, true);
  bOff = sendDev(bOff, { kind: "press", control: "ebl_on" }, scen);
  assert.equal(devState(bOff).eblActiveSlot, 1);
  assert.equal(devState(bOff).ebl2.active, false);
  bOff = sendDev(bOff, { kind: "press", control: "vrm_on" }, scen);
  assert.equal(devState(bOff).vrmActiveSlot, 1);
  assert.equal(devState(bOff).vrm2.active, false);

  // 4. Deterministic trail accumulation & reset + tmResetCount + tb_left closing hovered menu box + AIS cycle ALL->OFF->FILT->ACT_ONLY
  let bTr = bootToTx(scen);
  bTr = sendTick(bTr, 10, scen);
  assert.equal(probeFar2127(devState(bTr)).trailAccumulatedSec, 10);
  bTr = holdKey(bTr, "cancel_trails", 950, scen);
  assert.equal(probeFar2127(devState(bTr)).trailAccumulatedSec, 0);

  bTr = sendDev(bTr, { kind: "press", control: "mode" }, scen);
  bTr = sendDev(bTr, { kind: "press", control: "mode" }, scen);
  bTr = sendDev(bTr, { kind: "press", control: "mode" }, scen); // NU
  bTr = moveToBox(bTr, "tm_rm", scen);
  bTr = sendDev(bTr, { kind: "press", control: "tb_left" }, scen); // TM
  bTr = sendTick(bTr, 5, scen);
  bTr = sendDev(bTr, { kind: "press", control: "cu_tm_reset" }, scen);
  assert.equal(probeFar2127(devState(bTr)).tmResetCount, 1);
  assert.equal(probeFar2127(devState(bTr)).tmOffset.resetCount, 1);

  // Clicking SXGA menu box twice opens then closes cleanly
  bTr = moveToBox(bTr, "menu", scen);
  bTr = sendDev(bTr, { kind: "press", control: "tb_left" }, scen);
  assert.equal(probeFar2127(devState(bTr)).menu.open, true);
  bTr = sendDev(bTr, { kind: "press", control: "tb_left" }, scen);
  assert.equal(probeFar2127(devState(bTr)).menu.open, false);

  // AIS box cycles ALL -> OFF -> FILT -> ACT_ONLY -> ALL
  bTr = moveToBox(bTr, "ais", scen);
  const aisSeq = [probeFar2127(devState(bTr)).aisDisplayMode];
  for (let i = 0; i < 4; i++) {
    bTr = sendDev(bTr, { kind: "press", control: "tb_left" }, scen);
    aisSeq.push(probeFar2127(devState(bTr)).aisDisplayMode);
  }
  assert.deepEqual(aisSeq, ["ALL", "OFF", "FILT", "ACT_ONLY", "ALL"]);
});

test("24. M6-T1 Iter2 Hardening — Codec Security (C-01..C-10), Blind-Sector Sync/ARPA, Cold-OFF SART, Alias Reconciliation & VRM/EBL Cleanup", () => {
  const fw = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  const openSea = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  const sar = FAR2127_SAR_SART_FAULTS_SCENARIO;

  // 1. C-01: Blind-sector <= 135 deg cap, full-circle rejection, post-rounding idempotency & [0, 360) wrap
  for (const bad of [
    [{ enabled: true, startDeg: 0, endDeg: 136 }],
    [{ enabled: true, startDeg: 0, endDeg: 200 }],
    [{ enabled: true, startDeg: 0, endDeg: 350 }],
    [{ enabled: true, startDeg: 250, endDeg: 60 }],
    [{ enabled: true, startDeg: 0, endDeg: 360 }],
    [{ enabled: true, startDeg: 360, endDeg: 0 }],
    [{ enabled: true, startDeg: 0.049999999999, endDeg: 135.05 }],
  ]) {
    assert.equal(decodeFar2127Settings({ blindSectors: bad }), null, `decode must reject blindSectors ${JSON.stringify(bad)}`);
    assert.throws(() => encodeFar2127Settings({ blindSectors: bad }), RangeError);
    assert.throws(() => reduceFar2127(initialFar2127State(), { kind: "restore-settings", settings: { blindSectors: bad } }), RangeError);
  }
  for (const good of [
    [{ enabled: true, startDeg: 0, endDeg: 135 }],
    [{ enabled: true, startDeg: 300, endDeg: 75 }],
    [{ enabled: true, startDeg: 345, endDeg: 15 }],
  ]) {
    const dec = decodeFar2127Settings({ blindSectors: good });
    assert.ok(dec !== null, `decode must accept valid blindSectors ${JSON.stringify(good)}`);
  }
  const wrapBs = decodeFar2127Settings({ blindSectors: [{ enabled: true, startDeg: 359.96, endDeg: 10 }] });
  assert.ok(wrapBs !== null);
  assert.equal(wrapBs.blindSectors[0].startDeg, 0, "359.96 must normalize to 0, never 360");

  // 2. C-02 & C-09: Object.prototype pollution immunity on blindSectors & options.forEncode
  try {
    Object.prototype.startDeg = 10;
    Object.prototype.endDeg = 20;
    Object.prototype.enabled = true;
    Object.prototype.forEncode = true;
    assert.equal(decodeFar2127Settings({ blindSectors: [{}] }), null);
    assert.equal(decodeFar2127Settings({ blindSectors: [{ enabled: true }] }), null);
    assert.throws(() => encodeFar2127Settings({ blindSectors: [{}] }), RangeError);
    // Polluted Object.prototype.forEncode must not block decodeFar2127Settings({ sartMode: "ON" })
    const decSart = decodeFar2127Settings({ sartMode: "ON" });
    assert.ok(decSart !== null && decSart.sartMode === "ON");
  } finally {
    delete Object.prototype.startDeg;
    delete Object.prototype.endDeg;
    delete Object.prototype.enabled;
    delete Object.prototype.forEncode;
  }

  // 3. C-03: Canonical dense array enforcement on pi.sets & blindSectors (zero getter execution)
  class SubArr extends Array {}
  let getterRan = false;
  const getterBs = [];
  Object.defineProperty(getterBs, 0, {
    enumerable: true,
    get() { getterRan = true; return { enabled: true, startDeg: 10, endDeg: 20 }; },
  });
  const getterPi = [];
  for (let i = 0; i < 4; i++) {
    Object.defineProperty(getterPi, i, {
      enumerable: true,
      get() { getterRan = true; return {}; },
    });
  }
  const extraPropBs = [{ enabled: true, startDeg: 10, endDeg: 20 }];
  extraPropBs.evil = 1;
  const symPropBs = [{ enabled: true, startDeg: 10, endDeg: 20 }];
  symPropBs[Symbol("x")] = 1;
  const sparseBs = new Array(1);
  const subBs = new SubArr({ enabled: true, startDeg: 10, endDeg: 20 });
  const extraPropPi = [{}, {}, {}, {}];
  extraPropPi.evil = 1;
  const symPropPi = [{}, {}, {}, {}];
  symPropPi[Symbol("x")] = 1;
  const sparsePi = new Array(4);
  const subPi = new SubArr({}, {}, {}, {});

  for (const badArr of [getterBs, extraPropBs, symPropBs, sparseBs, subBs]) {
    assert.equal(decodeFar2127Settings({ blindSectors: badArr }), null);
    assert.throws(() => reduceFar2127(initialFar2127State(), { kind: "restore-settings", settings: { blindSectors: badArr } }), TypeError);
  }
  for (const badPiArr of [getterPi, extraPropPi, symPropPi, sparsePi, subPi]) {
    assert.equal(decodeFar2127Settings({ pi: { sets: badPiArr } }), null);
    assert.throws(() => reduceFar2127(initialFar2127State(), { kind: "restore-settings", settings: { pi: { sets: badPiArr } } }), TypeError);
  }
  assert.equal(getterRan, false, "array index getters must NEVER execute");

  // 4. C-04 & C-07: pi.sets id & alias validation + conflict rejection + 359.96 wrap
  for (const badSet0 of [
    { id: () => "evil" },
    { id: "SMUGGLED" },
    { id: "PI2" },
    { active: Number.NaN },
    { bearing: 999 },
    { enabled: true, active: false },
    { bearingDeg: 45, bearing: 90 },
    { ref: "T", orientation: "R" },
    { intervalNm: 0.5, spacingNm: 1.0 },
    { lengthNm: 6, length: 12 },
  ]) {
    assert.equal(decodeFar2127Settings({ pi: { sets: [badSet0, {}, {}, {}] } }), null);
    assert.throws(() => reduceFar2127(initialFar2127State(), { kind: "restore-settings", settings: { pi: { sets: [badSet0, {}, {}, {}] } } }));
  }
  const goodPi = decodeFar2127Settings({
    pi: {
      sets: [
        { id: "PI1", enabled: true, active: true, bearingDeg: 45, bearing: 45, ref: "T", orientation: "TRUE", intervalNm: 0.5, spacingNm: 0.5, lengthNm: 6, length: 6 },
        { id: "PI2", bearingDeg: 359.96 },
        { id: "PI3" },
        { id: "PI4" },
      ],
    },
  });
  assert.ok(goodPi !== null);
  assert.equal(goodPi.pi.sets[0].enabled, true);
  assert.equal(goodPi.pi.sets[0].bearingDeg, 45);
  assert.equal(goodPi.pi.sets[1].bearingDeg, 0, "pi.sets bearingDeg 359.96 must normalize to 0");

  // 5. C-05: Signed envelope tamper immunity on BOTH strings & objects (raw settings hashing)
  const baseEnvStr = encodeFar2127Settings(initialFar2127State());
  assert.ok(decodeFar2127Settings(baseEnvStr) !== null);
  assert.ok(decodeFar2127Settings(JSON.parse(baseEnvStr)) !== null);
  const tamperMutations = [
    e => { e.settings.pi.sets[0].id = "PI1"; },
    e => { e.settings.pi.sets[0].id = "SMUGGLED"; },
    e => { e.settings.pi.sets[0].active = false; },
    e => { e.settings.imoMode = "   IMO   "; },
    e => { e.settings.piLineCount = 2; },
    e => { e.settings.antennaRpm = 24; },
    e => { e.settings.pi.sets[0].bearingDeg = 360; },
  ];
  for (const mutate of tamperMutations) {
    const forged = JSON.parse(baseEnvStr);
    mutate(forged);
    assert.equal(decodeFar2127Settings(JSON.stringify(forged)), null, "unsigned string envelope mutation must return null");
    assert.equal(decodeFar2127Settings(forged), null, "unsigned object envelope mutation must return null");
  }
  // Valid signedWhole re-signed mutation (non-canonical alias) still passes
  const resigned = JSON.parse(baseEnvStr);
  resigned.settings.trailNarrow = 2;
  const resignedBody = {
    schemaVersion: resigned.schemaVersion,
    deviceId: resigned.deviceId,
    profileClass: resigned.profileClass,
    profileRevision: resigned.profileRevision,
    settings: resigned.settings,
  };
  resigned.contentFingerprint = fingerprint(resignedBody);
  const resignedDec = decodeFar2127Settings(JSON.stringify(resigned));
  assert.ok(resignedDec !== null && resignedDec.trailNarrow === "NARROW2");

  // 6. C-06 & C-08: Raw >16384 UTF-8 byte ceiling (getter-free, toJSON-free, cycle/DAG-safe, exact boundary)
  const hugeImo = { imoMode: `${" ".repeat(20000)}IMO` };
  const hugePiId = { pi: { sets: [{ id: "A".repeat(25000) }, {}, {}, {}] } };
  for (const big of [hugeImo, hugePiId]) {
    assert.equal(decodeFar2127Settings(big), null);
    assert.throws(() => encodeFar2127Settings(big), RangeError);
    assert.throws(() => reduceFar2127(initialFar2127State(), { kind: "restore-settings", settings: big }), RangeError);
  }
  // Oversized JS envelope object (>16384 bytes) rejected directly
  const hugeEnv = JSON.parse(baseEnvStr);
  hugeEnv.settings.imoMode = `${" ".repeat(20000)}IMO`;
  assert.equal(decodeFar2127Settings(hugeEnv), null);

  // Exact byte-limit boundary (16384 vs 16385) with getter/toJSON/cycle/DAG checks
  const exactKeyPad = "k".repeat(16384 - '{"":1}'.length);
  const exact16384 = { [exactKeyPad]: 1 };
  // Passes 16384 byte gate and fails downstream on unknown key (TypeError), whereas 16385 fails byte gate (RangeError)
  assert.throws(() => encodeFar2127Settings(exact16384), TypeError);
  assert.throws(() => encodeFar2127Settings({ [`${exactKeyPad}x`]: 1 }), RangeError);

  let dspGetterRan = false;
  const evilDevState = { powerState: "off", arpaAis: {} };
  Object.defineProperty(evilDevState, "dsp", {
    enumerable: true,
    get() { dspGetterRan = true; return {}; },
  });
  assert.throws(() => encodeFar2127Settings(evilDevState), TypeError);
  assert.equal(dspGetterRan, false, "isDeviceStateObject must NEVER invoke dsp getter");

  let toJsonRan = false;
  const withToJson = { gain: 50, toJSON() { toJsonRan = true; return { gain: 50 }; } };
  assert.equal(decodeFar2127Settings(withToJson), null);
  assert.equal(toJsonRan, false, "assertRawSettingsByteLimit must NEVER invoke toJSON");

  const cyc = { gain: 50 };
  cyc.pi = cyc;
  assert.equal(decodeFar2127Settings(cyc), null);
  assert.throws(() => encodeFar2127Settings(cyc), TypeError);

  // Billion-laughs DAG fails closed cleanly
  let dag = { a: "xxxxxxxxxxxxxxxx" };
  for (let i = 0; i < 6; i++) dag = { a: dag, b: dag, c: dag, d: dag };
  assert.equal(decodeFar2127Settings({ pi: dag }), null);
  assert.throws(() => encodeFar2127Settings({ pi: dag }), RangeError);

  // 7. Cold-OFF restore-settings with sartMode:"ON" preserves all restored settings (Rev1 D2, Chal1 D5)
  const coldOffRestored = reduceFar2127(initialFar2127State(), {
    kind: "restore-settings",
    settings: {
      sartMode: "ON",
      rangeNm: 3,
      pulseLength: "M1",
      gain: 72,
      acSea: 35,
      ir: "3",
      eav: "2",
      tuneMode: "AUTO",
    },
  });
  assert.equal(coldOffRestored.powerState, "off");
  assert.equal(coldOffRestored.dsp.sartMode, false);
  assert.equal(coldOffRestored.dsp.sartSavedDsp, null);
  assert.equal(coldOffRestored.rangeNm, 3);
  assert.equal(coldOffRestored.pulseLength, "M1");
  assert.equal(coldOffRestored.dsp.gain, 72);
  assert.equal(coldOffRestored.dsp.acSea, 35);
  assert.equal(coldOffRestored.dsp.ir, "3");
  assert.equal(coldOffRestored.dsp.eav, "2");
  assert.equal(coldOffRestored.dsp.tuneMode, "AUTO");
  assert.equal(coldOffRestored.dsp.tune, 50);
  assert.equal(coldOffRestored.lastSignalSummary.tunePeakRatio, 0.98);
  assert.equal(coldOffRestored.trails.eraseEpoch, 1);

  const coldOffSartOnly = reduceFar2127(initialFar2127State(), {
    kind: "restore-settings",
    settings: { sartMode: "ON" },
  });
  assert.equal(coldOffSartOnly.dsp.sartMode, false);
  assert.equal(coldOffSartOnly.rangeNm, 6);
  assert.equal(coldOffSartOnly.trails.eraseEpoch, 0);

  // 8. blindSector1On / blindSector2On sync with state.blindSectors[i].enabled & signal blanking (Chal1 D6)
  let bBs = bootToTx(fw);
  bBs = sendDev(bBs, {
    kind: "restore-settings",
    settings: {
      blindSectors: [{ enabled: false, startDeg: 10, endDeg: 50, relative: false, attenuation: 1 }],
      gain: 75,
    },
  }, fw);
  assert.equal(devState(bBs).blindSector1On, false);
  assert.equal(devState(bBs).blindSectors[0].enabled, false);
  bBs = sendDev(bBs, { kind: "restore-settings", settings: { blindSector1On: "ON" } }, fw);
  assert.equal(devState(bBs).blindSector1On, true);
  assert.equal(devState(bBs).blindSectors[0].enabled, true);
  assert.equal(probeFar2127(devState(bBs)).blindSectorActive, true);
  const tgt30Lat = 10.5 + (3 * Math.cos((30 * Math.PI) / 180)) / 60;
  const tgt30Lon = 106.75 + (3 * Math.sin((30 * Math.PI) / 180)) / (60 * Math.cos((10.5 * Math.PI) / 180));
  const sigWorld = {
    simTick: 1,
    ownship: { lat: 10.5, lon: 106.75, hdgDeg: 0, cogDeg: 0, sogKn: 0, stwKn: 0 },
    targets: [{ mmsi: "574880001", name: "BLIND TEST", lat: tgt30Lat, lon: tgt30Lon, sogKn: 0, cogDeg: 0, rcsSqm: 2000 }],
  };
  const sigBlank = evaluateFar2127PolarEchoGrid({
    worldState: sigWorld,
    radarState: buildFar2127RadarSignalState(devState(bBs)),
    simTick: 1,
  });
  let maxAt30 = 0;
  for (let rb = 0; rb < 200; rb++) maxAt30 = Math.max(maxAt30, sigBlank.grid[30 * 200 + rb]);
  assert.equal(maxAt30, 0, "blindSector1On=ON must sync blindSectors[0].enabled=true and blank 30 deg sector");
  bBs = sendDev(bBs, { kind: "restore-settings", settings: { blindSector1On: "OFF" } }, fw);
  assert.equal(devState(bBs).blindSector1On, false);
  assert.equal(devState(bBs).blindSectors[0].enabled, false);
  // Full-snapshot mutation of blindSector1On: "ON" while blindSectors[0].enabled remained false
  const bsSnap = decodeFar2127Settings(encodeFar2127Settings(devState(bBs)));
  bsSnap.blindSector1On = "ON";
  bBs = sendDev(bBs, { kind: "restore-settings", settings: bsSnap }, fw);
  assert.equal(devState(bBs).blindSector1On, true);
  assert.equal(devState(bBs).blindSectors[0].enabled, true);
  // Sector 2 flag sync
  bBs = sendDev(bBs, {
    kind: "restore-settings",
    settings: {
      blindSectors: [
        { enabled: true, startDeg: 10, endDeg: 50, relative: false, attenuation: 1 },
        { enabled: false, startDeg: 140, endDeg: 200, relative: false, attenuation: 1 },
      ],
    },
  }, fw);
  assert.equal(devState(bBs).blindSector2On, false);
  bBs = sendDev(bBs, { kind: "restore-settings", settings: { blindSector2On: "ON" } }, fw);
  assert.equal(devState(bBs).blindSector2On, true);
  assert.equal(devState(bBs).blindSectors[1].enabled, true);
  assert.equal(devState(bBs).blindSectors[0].enabled, true);

  // 9. buildArpaRadarState forwards state.blindSectors to PPI-cursor acq & AZ1 auto-acq, while null falls back to scenario (Rev2 D3)
  let bArpa = bootToTx(openSea, { fastArpaAcq: true });
  bArpa = sendDev(bArpa, {
    kind: "restore-settings",
    settings: {
      presentationMode: "NU",
      rangeNm: 12,
      blindSectors: [{ enabled: true, startDeg: 7, endDeg: 97, relative: false, attenuation: 1 }],
      blindSector1On: "ON",
    },
  }, openSea);
  bArpa = sendTick(bArpa, 1, openSea);
  const ais574 = devState(bArpa).arpaAis.ais.targets.find(t => t.mmsi === "574031001");
  assert.ok(ais574, "openSea target 574031001 must be present in AIS");
  const pxX = Math.round(FAR2127_SCREEN_GEOMETRY.ppiCenterX + (ais574.dxNm / 12) * FAR2127_SCREEN_GEOMETRY.ppiRadius);
  const pxY = Math.round(FAR2127_SCREEN_GEOMETRY.ppiCenterY - (ais574.dyNm / 12) * FAR2127_SCREEN_GEOMETRY.ppiRadius);
  bArpa = sendDev(bArpa, { kind: "touch", control: "trackball", x: pxX, y: pxY, phase: "move" }, openSea);
  bArpa = sendDev(bArpa, { kind: "press", control: "acq" }, openSea);
  assert.equal(probeFar2127(devState(bArpa)).arpaCount, 0, "PPI-cursor acq must block target inside restored state.blindSectors");

  // AZ1 auto-acq also blocked inside restored blind sector
  bArpa = sendDev(bArpa, { kind: "restore-settings", settings: { az1Active: "ON" } }, openSea);
  bArpa = sendTick(bArpa, 3, openSea);
  assert.equal(
    devState(bArpa).arpaAis.arpaTargets.some(t => t.mmsi === "574031001"),
    false,
    "AZ1 auto-acq must not acquire target inside restored blind sector"
  );

  // Scenario fallback preserved when state.blindSectors === null (SAR aft-mast blind sector)
  let bSarFb = bootToTx(sar);
  bSarFb = sendDev(bSarFb, { kind: "analog", control: "inst_helm", value: 205 }, sar);
  bSarFb = sendTick(bSarFb, 1, sar);
  assert.equal(devState(bSarFb).blindSectors, null);
  for (let i = 0; i < 6; i++) bSarFb = sendDev(bSarFb, { kind: "press", control: "acq" }, sar);
  assert.equal(devState(bSarFb).arpaAis.arpaTargets.some(t => t.mmsi === "574041004"), false);

  // 10. Alias-conflict cross-field fail-closed enforcement (Chal1 D7a, C-10)
  const nonImoState = reduceFar2127(initialFar2127State(), { kind: "restore-settings", settings: { rangeSet: "NON_IMO" } });
  assert.throws(
    () => reduceFar2127(nonImoState, { kind: "restore-settings", settings: { rangeSet: "IMO", imoMode: false, rangeNm: 120 } }),
    RangeError
  );
  assert.throws(
    () => reduceFar2127(nonImoState, { kind: "restore-settings", settings: { rangeSet: "IMO", imoMode: false, rangeNm: 96, offCenter: "ON" } }),
    RangeError
  );
  assert.throws(
    () => encodeFar2127Settings({ rangeSet: "IMO", imoMode: false }),
    RangeError
  );
  const t1064Compat = reduceFar2127(initialFar2127State(), {
    kind: "restore-settings",
    settings: { rangeSet: "IMO", imoMode: false, rangeNm: 6 },
  });
  assert.equal(t1064Compat.rangeSet, "NON_IMO");

  // 11. pi.sets 0.1 deg round-trip preservation onto fresh state & flat piBearingDeg override (Chal1 D7b, C-10)
  for (const brg of [10.3, 359.8]) {
    const sSrc = reduceFar2127(initialFar2127State(), {
      kind: "restore-settings",
      settings: {
        piActiveSet: "PI1",
        pi: {
          sets: [
            { enabled: true, bearingDeg: brg, ref: "T", intervalNm: 0.5, lengthNm: 6, truncate: false },
            { enabled: false, bearingDeg: 0, ref: "T", intervalNm: 0.5, lengthNm: 6, truncate: false },
            { enabled: false, bearingDeg: 0, ref: "T", intervalNm: 0.5, lengthNm: 6, truncate: false },
            { enabled: false, bearingDeg: 0, ref: "T", intervalNm: 0.5, lengthNm: 6, truncate: false },
          ],
        },
      },
    });
    const rtDec = decodeFar2127Settings(encodeFar2127Settings(sSrc));
    assert.ok(rtDec !== null);
    const sDst = reduceFar2127(initialFar2127State(), { kind: "restore-settings", settings: rtDec });
    assert.equal(sDst.pi.sets.PI1.bearingDeg, brg, `PI1 bearingDeg ${brg} must round-trip cleanly onto fresh state`);
  }
  // T2-120 style flat piBearingDeg mutation on cloned snapshot still applies 359.5
  const baseDec = decodeFar2127Settings(encodeFar2127Settings(initialFar2127State()));
  baseDec.piActiveSet = "PI1";
  baseDec.piBearingDeg = 359.5;
  const sFlatPi = reduceFar2127(initialFar2127State(), { kind: "restore-settings", settings: baseDec });
  assert.equal(sFlatPi.pi.sets.PI1.bearingDeg, 359.5);

  // 12. Stale autoActivatedVrm1 / autoActivatedEbl1 cleanup & unitFactorFor single source of truth (Rev2 Minors 1-2)
  let bVrm = bootToTx(fw);
  bVrm = sendDev(bVrm, { kind: "touch", control: "trackball", x: 640, y: 400, phase: "move" }, fw);
  bVrm = sendDev(bVrm, { kind: "press", control: "ebl_offset" }, fw);
  assert.equal(devState(bVrm).eblOffset.autoActivatedVrm1, true);
  bVrm = sendDev(bVrm, { kind: "press", control: "vrm_off" }, fw);
  assert.equal(devState(bVrm).vrm1.active, false);
  assert.equal(devState(bVrm).eblOffset.autoActivatedVrm1, false);
  bVrm = sendDev(bVrm, { kind: "press", control: "vrm_on" }, fw);
  assert.equal(devState(bVrm).vrm1.active, true);
  bVrm = sendDev(bVrm, { kind: "press", control: "vrm_on" }, fw);
  assert.equal(devState(bVrm).vrm2.active, true, "second vrm_on after vrm_off must activate VRM2");

  // Symmetric ebl1.toggle & vrm1.toggle cleanup
  let bTog = bootToTx(fw);
  bTog = sendDev(bTog, { kind: "touch", control: "trackball", x: 640, y: 400, phase: "move" }, fw);
  bTog = sendDev(bTog, { kind: "press", control: "ebl_offset" }, fw);
  bTog = moveToBox(bTog, "vrm1", fw);
  bTog = sendDev(bTog, { kind: "press", control: "tb_left" }, fw);
  assert.equal(devState(bTog).eblOffset.autoActivatedVrm1, false);
  bTog = moveToBox(bTog, "ebl1", fw);
  bTog = sendDev(bTog, { kind: "press", control: "tb_left" }, fw);
  assert.equal(devState(bTog).eblOffset.autoActivatedEbl1, false);

  // unitFactorFor uses FAR2127_RADAR_SPECS.unitConversions.sm (1.150779448) with Object.hasOwn guard
  const stSm = reduceFar2127(initialFar2127State(), { kind: "restore-settings", settings: { rangeNm: 12, rangeUnit: "sm" } });
  const prSm = probeFar2127(stSm);
  assert.equal(
    prSm.vrm1.displayValue,
    Math.round(stSm.vrm1.nm * FAR2127_RADAR_SPECS.unitConversions.sm * 1000) / 1000
  );
  const prBadUnit = probeFar2127({ ...stSm, vrm1: { ...stSm.vrm1, unit: "constructor" } });
  assert.equal(prBadUnit.vrm1.displayValue, stSm.vrm1.nm);

  // 13. I2-D1: Exhaustive 0..3599 tenth-degree exactness in normalizeDeg360Round1 & 0/720 half-degree export drift
  let tenthDrift = 0;
  for (let i = 0; i < 3600; i++) {
    const exactDeg = i / 10;
    const endDeg = ((i + 300) % 3600) / 10;
    const dec = decodeFar2127Settings({
      pi: { sets: [{ bearingDeg: exactDeg }, {}, {}, {}] },
      blindSectors: [{ startDeg: exactDeg, endDeg }],
    });
    if (
      dec === null ||
      dec.pi.sets[0].bearingDeg !== exactDeg ||
      dec.blindSectors[0].startDeg !== exactDeg ||
      dec.blindSectors[0].endDeg !== endDeg
    ) {
      tenthDrift++;
    }
  }
  assert.equal(tenthDrift, 0, `expected 0/3600 tenth-degree drift, got ${tenthDrift}`);
  const exactDec = decodeFar2127Settings({
    pi: { sets: [{ bearingDeg: 10.3 }, { bearingDeg: 45.2 }, { bearingDeg: 0.1 }, { bearingDeg: 359.96 }] },
    blindSectors: [{ startDeg: 10.3, endDeg: 45.2 }],
  });
  assert.equal(exactDec.pi.sets[0].bearingDeg, 10.3);
  assert.equal(exactDec.pi.sets[1].bearingDeg, 45.2);
  assert.equal(exactDec.pi.sets[2].bearingDeg, 0.1);
  assert.equal(exactDec.pi.sets[3].bearingDeg, 0);
  assert.equal(exactDec.blindSectors[0].startDeg, 10.3);
  assert.equal(exactDec.blindSectors[0].endDeg, 45.2);
  const stExactBs = reduceFar2127(initialFar2127State(), {
    kind: "restore-settings",
    settings: { blindSectors: [{ startDeg: 10.3, endDeg: 45.2 }] },
  });
  assert.equal(stExactBs.blindSectors[0].startDeg, 10.3);
  assert.equal(stExactBs.blindSectors[0].endDeg, 45.2);
  const basePiState = initialFar2127State();
  const makePiBrgState = brg => ({
    ...basePiState,
    pi: {
      ...basePiState.pi,
      activeSet: "PI1",
      lastActiveSet: "PI1",
      sets: { ...basePiState.pi.sets, PI1: { ...basePiState.pi.sets.PI1, bearingDeg: brg } },
    },
  });
  let halfDrift = 0;
  for (let i = 0; i < 720; i++) {
    const h = i / 2;
    const dec = decodeFar2127Settings(encodeFar2127Settings(makePiBrgState(h)));
    if (!dec || dec.piBearingDeg !== h || dec.pi.sets[0].bearingDeg !== h) halfDrift++;
  }
  assert.equal(halfDrift, 0, `expected 0/720 half-degree export drift, got ${halfDrift}`);
  for (const wrapBrg of [-0, 360, -0.04, 359.96]) {
    const decWrap = decodeFar2127Settings(encodeFar2127Settings(makePiBrgState(wrapBrg)));
    assert.ok(decWrap !== null);
    assert.equal(Object.is(decWrap.pi.sets[0].bearingDeg, 0), true);
    assert.equal(Object.is(decWrap.piBearingDeg, 0), true);
  }

  // 14. I2-D2: PI2 configured -> piActiveSet:"OFF" -> encode->decode->restore preserves BOTH PI1 & PI2 without clobbering
  let sPi2Off = reduceFar2127(initialFar2127State(), {
    kind: "restore-settings",
    settings: {
      pi: {
        sets: [
          { enabled: false, bearingDeg: 10.3, ref: "T", intervalNm: 0.5, lengthNm: 6, truncate: false },
          { enabled: true, bearingDeg: 123.7, ref: "R", intervalNm: 1.25, lengthNm: 8, truncate: true },
          {},
          {},
        ],
      },
      piActiveSet: "PI2",
    },
  });
  sPi2Off = reduceFar2127(sPi2Off, { kind: "restore-settings", settings: { piActiveSet: "OFF" } });
  const pi2OffDec = decodeFar2127Settings(encodeFar2127Settings(sPi2Off));
  assert.ok(pi2OffDec !== null);
  assert.equal(pi2OffDec.piActiveSet, "OFF");
  const rtPi2OffFresh = reduceFar2127(initialFar2127State(), { kind: "restore-settings", settings: pi2OffDec });
  assert.equal(rtPi2OffFresh.pi.activeSet, "OFF");
  assert.equal(rtPi2OffFresh.pi.sets.PI1.bearingDeg, 10.3);
  assert.equal(rtPi2OffFresh.pi.sets.PI1.intervalNm, 0.5);
  assert.equal(rtPi2OffFresh.pi.sets.PI1.bearingRef, "T");
  assert.equal(rtPi2OffFresh.pi.sets.PI2.bearingDeg, 123.7);
  assert.equal(rtPi2OffFresh.pi.sets.PI2.intervalNm, 1.25);
  assert.equal(rtPi2OffFresh.pi.sets.PI2.bearingRef, "R");
  // Explicit flat override on PI OFF snapshot still applies 359.5 cleanly
  const offOverrideDec = decodeFar2127Settings(encodeFar2127Settings(initialFar2127State()));
  assert.equal(offOverrideDec.piActiveSet, "OFF");
  offOverrideDec.piBearingDeg = 359.5;
  const rtOffOverride = reduceFar2127(initialFar2127State(), { kind: "restore-settings", settings: offOverrideDec });
  assert.equal(rtOffOverride.pi.sets.PI1.bearingDeg, 359.5);

  // 15. I2-D3: effValidated null-prototype seal prevents Object.prototype.offCenter="ON" from breaking max-range restore
  const sMaxImo = reduceFar2127(initialFar2127State(), {
    kind: "restore-settings",
    settings: { rangeSet: "IMO", rangeNm: 96 },
  });
  const sMaxNonImo = reduceFar2127(initialFar2127State(), {
    kind: "restore-settings",
    settings: { rangeSet: "NON_IMO", rangeNm: 120 },
  });
  try {
    Object.prototype.offCenter = "ON";
    Object.prototype.sartMode = "ON";
    const rImo = reduceFar2127(sMaxImo, { kind: "restore-settings", settings: { gain: 62 } });
    const rNonImo = reduceFar2127(sMaxNonImo, { kind: "restore-settings", settings: { gain: 64 } });
    assert.equal(rImo.dsp.gain, 62);
    assert.equal(rImo.offCenter.active, false);
    assert.equal(rNonImo.dsp.gain, 64);
    assert.equal(rNonImo.offCenter.active, false);
  } finally {
    delete Object.prototype.offCenter;
    delete Object.prototype.sartMode;
  }
});

test("25. M6-T2 Regressions — Unstabilized HU+TM Exclusion (T2-070) & probeFar2127().eblOffset SXGA Pixel Projection (T2-111)", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  const assertNoNegZero = (obj, label) => {
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === "number") {
        assert.equal(Number.isFinite(v), true, `${label}.${k} must be finite, got ${v}`);
        assert.equal(Object.is(v, -0), false, `${label}.${k} must never be -0`);
      }
    }
  };

  // --- D1 (T2-070): Live tm_rm, F-key TM_RM_TOGGLE, and Menu 6.2 rejection in HU ---
  {
    let b = bootToTx(scen);
    b = sendTick(b, 1, scen);
    // Activate off-center first to verify refused TM in HU preserves existing offCenter
    b = sendDev(b, { kind: "touch", control: "trackball", x: 600, y: 460, phase: "move" }, scen);
    b = sendDev(b, { kind: "press", control: "off_center" }, scen);
    assert.equal(probeFar2127(devState(b)).offCenterActive, true);
    assert.equal(probeFar2127(devState(b)).effectivePresentationMode, "HU");
    assert.equal(probeFar2127(devState(b)).effectiveMotionMode, "RM");

    // 1a. Live tm_rm box click in HU
    b = moveToBox(b, "tm_rm", scen);
    b = sendDev(b, { kind: "press", control: "tb_left" }, scen);
    let p = probeFar2127(devState(b));
    assert.equal(p.presentationMode, "HU");
    assert.equal(p.effectivePresentationMode, "HU");
    assert.equal(p.motionMode, "RM");
    assert.equal(p.effectiveMotionMode, "RM");
    assert.equal(p.tmOffsetFrac, 0);
    assert.equal(p.tmOffset.normR, 0);
    assert.equal(p.statusCue, "TM UNAVAILABLE IN HU");
    assert.equal(p.offCenterActive, true, "refused TM in HU must preserve offCenter");
    assertCanonicalJsonTree(p);

    // 1b. Live F-key TM_RM_TOGGLE in HU (with zoom active to verify zoom preservation too)
    b = sendDev(b, { kind: "press", control: "off_center" }, scen); // turn offCenter off
    b = moveToBox(b, "zoom", scen);
    b = sendDev(b, { kind: "press", control: "tb_left" }, scen);
    assert.equal(probeFar2127(devState(b)).zoomActive, true);
    b = sendDev(b, { kind: "restore-settings", settings: { f1Macro: "TM_RM_TOGGLE" } }, scen);
    assert.equal(probeFar2127(devState(b)).statusCue, "");
    b = sendDev(b, { kind: "press", control: "f1" }, scen);
    p = probeFar2127(devState(b));
    assert.equal(p.presentationMode, "HU");
    assert.equal(p.effectivePresentationMode, "HU");
    assert.equal(p.motionMode, "RM");
    assert.equal(p.effectiveMotionMode, "RM");
    assert.equal(p.tmOffsetFrac, 0);
    assert.equal(p.statusCue, "TM UNAVAILABLE IN HU");
    assert.equal(p.zoomActive, true, "refused TM_RM_TOGGLE in HU must preserve zoom");
    assertCanonicalJsonTree(p);

    // 1c. Live Menu 6.2 (motionMode = TM) in HU
    b = openMenuItem(b, 6, 1, scen);
    b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
    b = sendDev(b, { kind: "pad", control: "cursor_pad", direction: "up" }, scen);
    b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
    b = sendDev(b, { kind: "press", control: "menu" }, scen);
    p = probeFar2127(devState(b));
    assert.equal(p.presentationMode, "HU");
    assert.equal(p.effectivePresentationMode, "HU");
    assert.equal(p.motionMode, "RM");
    assert.equal(p.effectiveMotionMode, "RM");
    assert.equal(p.tmOffsetFrac, 0);
    assert.equal(p.statusCue, "TM UNAVAILABLE IN HU");
    assert.equal(p.zoomActive, true, "refused Menu 6.2 TM in HU must preserve zoom");
  }

  // --- D1 (T2-070 Session B): restore-settings { presentationMode: "HU", motionMode: "TM" } ---
  {
    const dec = decodeFar2127Settings({ presentationMode: "HU", motionMode: "TM" });
    assert.ok(dec !== null, "codec must accept { presentationMode: 'HU', motionMode: 'TM' } for fail-closed restore");
    let b = createBridgeSession(ADAPTERS, scen);
    b = sendDev(b, { kind: "restore-settings", settings: dec }, scen);
    b = sendDev(b, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, scen);
    b = holdKey(b, "power", 200, scen);
    b = sendDev(b, { kind: "press", control: "stby_tx" }, scen);
    b = sendTick(b, 2, scen);
    let p = probeFar2127(devState(b));
    assert.equal(p.presentationMode, "HU");
    assert.equal(p.effectivePresentationMode, "HU");
    assert.equal(p.motionMode, "RM", "restored HU + TM must clamp configured motionMode to RM");
    assert.equal(p.effectiveMotionMode, "RM", "restored HU + TM must clamp effectiveMotionMode to RM");
    assert.equal(p.tmOffsetFrac, 0);
    assert.equal(p.tmOffset.xFrac, 0);
    assert.equal(p.tmOffset.yFrac, 0);
    assert.equal(p.tmOffset.xNm, 0);
    assert.equal(p.tmOffset.yNm, 0);
    assert.equal(p.tmOffset.normR, 0);
    assertCanonicalJsonTree(p);

    // Subsequent HU -> HU_TB must NOT secretly activate TM (no hidden TM bomb)
    b = sendDev(b, { kind: "press", control: "mode" }, scen);
    p = probeFar2127(devState(b));
    assert.equal(p.presentationMode, "HU_TB");
    assert.equal(p.effectivePresentationMode, "HU_TB");
    assert.equal(p.motionMode, "RM");
    assert.equal(p.effectiveMotionMode, "RM");
    assert.equal(p.tmOffsetFrac, 0);

    // HU_TB IS azimuth-stabilized, so clicking tm_rm in HU_TB MUST succeed
    b = moveToBox(b, "tm_rm", scen);
    b = sendDev(b, { kind: "press", control: "tb_left" }, scen);
    p = probeFar2127(devState(b));
    assert.equal(p.effectivePresentationMode, "HU_TB");
    assert.equal(p.effectiveMotionMode, "TM");
    assert.ok(p.tmOffsetFrac > 0.5, "HU_TB TM must initialize reset TM offset");
  }

  // --- D1: Live NU + TM -> HU drops TM to RM & zeroes tmOriginNm; transient HDG/SPD faults recover NU + TM ---
  {
    let b = bootToTx(scen);
    b = sendTick(b, 1, scen);
    // Cycle to NU (HU -> HU_TB -> CU -> NU) and enable TM
    for (let i = 0; i < 3; i++) b = sendDev(b, { kind: "press", control: "mode" }, scen);
    assert.equal(probeFar2127(devState(b)).effectivePresentationMode, "NU");
    b = moveToBox(b, "tm_rm", scen);
    b = sendDev(b, { kind: "press", control: "tb_left" }, scen);
    b = sendTick(b, 2, scen);
    assert.equal(probeFar2127(devState(b)).effectiveMotionMode, "TM");
    assert.ok(probeFar2127(devState(b)).tmOffsetFrac > 0);

    // Transient headingSensorFault zeroes tmOffsetFrac while degraded & restores NU + TM on clearance
    b = sendDev(b, { kind: "training-fixture", fixture: "headingSensorFault", enabled: true }, scen);
    let p = probeFar2127(devState(b));
    assert.equal(p.effectivePresentationMode, "HU");
    assert.equal(p.effectiveMotionMode, "RM");
    assert.equal(p.tmOffsetFrac, 0);
    assert.equal(p.tmOffset.xFrac, 0);
    assert.equal(p.tmOffset.yFrac, 0);
    assert.equal(devState(b).tmOriginNm.xNm, 0);
    assert.equal(devState(b).tmOriginNm.yNm, 0);
    b = sendDev(b, { kind: "training-fixture", fixture: "headingSensorFault", enabled: false }, scen);
    b = sendTick(b, 2, scen);
    p = probeFar2127(devState(b));
    assert.equal(p.effectivePresentationMode, "NU");
    assert.equal(p.effectiveMotionMode, "TM");

    // Transient speedSensorFault on LOG zeroes tmOffsetFrac while degraded & restores NU + TM on clearance
    b = sendDev(b, { kind: "press", control: "cu_tm_reset" }, scen);
    assert.ok(probeFar2127(devState(b)).tmOffsetFrac > 0.5);
    b = sendDev(b, { kind: "training-fixture", fixture: "speedSensorFault", enabled: true }, scen);
    p = probeFar2127(devState(b));
    assert.equal(p.effectiveMotionMode, "RM");
    assert.equal(p.tmOffsetFrac, 0);
    assert.equal(p.tmOffset.normR, 0);
    b = sendDev(b, { kind: "training-fixture", fixture: "speedSensorFault", enabled: false }, scen);
    b = sendTick(b, 2, scen);
    p = probeFar2127(devState(b));
    assert.equal(p.effectivePresentationMode, "NU");
    assert.equal(p.effectiveMotionMode, "TM");

    // Live NU + TM -> STERN_UP -> HU drops motionMode to RM and zeroes tmOriginNm
    b = sendDev(b, { kind: "press", control: "cu_tm_reset" }, scen);
    assert.ok(probeFar2127(devState(b)).tmOffsetFrac > 0.5);
    b = sendDev(b, { kind: "press", control: "mode" }, scen); // STERN_UP
    assert.equal(probeFar2127(devState(b)).effectiveMotionMode, "TM");
    b = sendDev(b, { kind: "press", control: "mode" }, scen); // HU
    p = probeFar2127(devState(b));
    assert.equal(p.presentationMode, "HU");
    assert.equal(p.effectivePresentationMode, "HU");
    assert.equal(p.motionMode, "RM");
    assert.equal(p.effectiveMotionMode, "RM");
    assert.equal(p.tmOffsetFrac, 0);
    assert.deepEqual(devState(b).tmOriginNm, { xNm: 0, yNm: 0, xFrac: 0, yFrac: 0 });
  }

  // --- D2 (T2-111): probeFar2127().eblOffset SXGA pixel coords + xFrac/yFrac/normR ---
  {
    const { ppiCenterX, ppiCenterY, ppiRadius } = FAR2127_SCREEN_GEOMETRY;
    let b = bootToTx(scen);
    b = sendTick(b, 1, scen);

    // 2a. Inactive eblOffset emits canonical (500, 512), normR === 0, zero -0
    let p = probeFar2127(devState(b));
    assert.equal(p.eblOffset.active, false);
    assert.equal(p.eblOffset.x, ppiCenterX);
    assert.equal(p.eblOffset.y, ppiCenterY);
    assert.equal(p.eblOffset.xPx, ppiCenterX);
    assert.equal(p.eblOffset.yPx, ppiCenterY);
    assert.equal(p.eblOffset.xFrac, 0);
    assert.equal(p.eblOffset.yFrac, 0);
    assert.equal(p.eblOffset.normR, 0);
    assertNoNegZero(p.eblOffset, "inactive eblOffset");
    assertCanonicalJsonTree(p);

    // 2b. Outside-PPI (5, 500) and off-PPI box (1220, 980) fall back to ownship (500, 512)
    b = sendDev(b, { kind: "press", control: "ebl_on" }, scen);
    for (const [cx, cy, label] of [
      [5, 500, "outside-PPI (5,500)"],
      [1220, 980, "off-PPI box (1220,980)"],
    ]) {
      b = sendDev(b, { kind: "touch", control: "trackball", x: cx, y: cy, phase: "move" }, scen);
      b = sendDev(b, { kind: "press", control: "ebl_offset" }, scen);
      p = probeFar2127(devState(b));
      assert.equal(p.eblOffset.active, true, `${label}: eblOffset must activate at ownship`);
      assert.equal(p.eblOffset.x, ppiCenterX, `${label}: x`);
      assert.equal(p.eblOffset.y, ppiCenterY, `${label}: y`);
      assert.equal(p.eblOffset.xPx, ppiCenterX, `${label}: xPx`);
      assert.equal(p.eblOffset.yPx, ppiCenterY, `${label}: yPx`);
      assert.equal(p.eblOffset.xFrac, 0, `${label}: xFrac`);
      assert.equal(p.eblOffset.yFrac, 0, `${label}: yFrac`);
      assert.equal(p.eblOffset.normR, 0, `${label}: normR`);
      assert.ok(Math.hypot(p.eblOffset.x - ppiCenterX, p.eblOffset.y - ppiCenterY) <= ppiRadius);
      assertNoNegZero(p.eblOffset, label);
      assertCanonicalJsonTree(p);
      // Reset cleanly on second press
      b = sendDev(b, { kind: "press", control: "ebl_offset" }, scen);
      assert.equal(probeFar2127(devState(b)).eblOffset.active, false);
    }

    // 2c. In-PPI (620, 422) round-trips within 0.1 px in Centered RM, Off-Center RM, and 2x ZOOM
    const assertRoundTripAt620_422 = (session, modeLabel) => {
      let s = sendDev(session, { kind: "touch", control: "trackball", x: 620, y: 422, phase: "move" }, scen);
      s = sendDev(s, { kind: "press", control: "ebl_offset" }, scen);
      const pr = probeFar2127(devState(s));
      assert.equal(pr.eblOffset.active, true, `${modeLabel}: eblOffset must be active`);
      assert.equal(pr.eblOffset.x, pr.eblOffset.xPx, `${modeLabel}: x === xPx`);
      assert.equal(pr.eblOffset.y, pr.eblOffset.yPx, `${modeLabel}: y === yPx`);
      assert.ok(Math.abs(pr.eblOffset.x - 620) <= 0.1, `${modeLabel}: x=${pr.eblOffset.x} must match 620 within 0.1 px`);
      assert.ok(Math.abs(pr.eblOffset.y - 422) <= 0.1, `${modeLabel}: y=${pr.eblOffset.y} must match 422 within 0.1 px`);
      assert.ok(pr.eblOffset.normR > 0 && pr.eblOffset.normR <= 1.0, `${modeLabel}: normR=${pr.eblOffset.normR}`);
      assert.ok(Math.hypot(pr.eblOffset.x - ppiCenterX, pr.eblOffset.y - ppiCenterY) <= ppiRadius);
      assertNoNegZero(pr.eblOffset, modeLabel);
      assertCanonicalJsonTree(pr);
      // Reset offset
      return sendDev(s, { kind: "press", control: "ebl_offset" }, scen);
    };

    // Centered RM
    b = assertRoundTripAt620_422(b, "centered RM");

    // Off-Center RM
    b = sendDev(b, { kind: "touch", control: "trackball", x: 580, y: 470, phase: "move" }, scen);
    b = sendDev(b, { kind: "press", control: "off_center" }, scen);
    assert.equal(probeFar2127(devState(b)).offCenterActive, true);
    b = assertRoundTripAt620_422(b, "off-center RM");
    b = sendDev(b, { kind: "press", control: "off_center" }, scen);
    assert.equal(probeFar2127(devState(b)).offCenterActive, false);

    // 2x ZOOM (at non-zero zoom center via ZOOM_TOGGLE macro so zoom.xFrac/yFrac are exercised)
    b = sendDev(b, { kind: "restore-settings", settings: { f2Macro: "ZOOM_TOGGLE" } }, scen);
    b = sendDev(b, { kind: "touch", control: "trackball", x: 560, y: 460, phase: "move" }, scen);
    b = sendDev(b, { kind: "press", control: "f2" }, scen);
    assert.equal(probeFar2127(devState(b)).zoomActive, true);
    assert.ok(Math.hypot(probeFar2127(devState(b)).zoom.xFrac, probeFar2127(devState(b)).zoom.yFrac) > 0.05);
    b = assertRoundTripAt620_422(b, "2x ZOOM");
  }
});

test("32. Target Data 1/2/3 directional wheel scroll (5+ targets) & Target List modal (fusion row match, click-through block, scroll clamp/reset)", () => {
  const scen = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  let b = bootToTx(scen, { fastArpaAcq: true });
  b = sendDev(b, { kind: "restore-settings", settings: { aisDisplayMode: "ALL", rangeNm: 12, speedSource: "GPS" } }, scen);
  b = sendTick(b, 2, scen);

  // Acquire nearest 3 radar echoes from center (includes AIS-equipped PACIFIC TITAN) so pool has >= 7 targets & fused pairs
  b = sendDev(b, { kind: "touch", control: "trackball", x: 500, y: 512, phase: "move" }, scen);
  b = sendDev(b, { kind: "press", control: "acq" }, scen);
  b = sendDev(b, { kind: "press", control: "acq" }, scen);
  b = sendDev(b, { kind: "press", control: "acq" }, scen);
  b = sendTick(b, 4, scen);

  const st0 = devState(b);
  assert.ok(st0.arpaAis.arpaTargets.length >= 2, `expected >= 2 tracked TT, got ${st0.arpaAis.arpaTargets.length}`);
  assert.ok(st0.arpaAis.ais.targets.length >= 4, `expected >= 4 AIS targets, got ${st0.arpaAis.ais.targets.length}`);

  const buildPool = (st) => [
    ...st.arpaAis.arpaTargets.map((t) => t.targetId),
    ...st.arpaAis.ais.targets.map((a) => a.mmsi),
  ];
  const pool = buildPool(st0);
  assert.ok(pool.length >= 6, `expected >= 6 targets in Target Data pool, got ${pool.length}`);

  // --- Part A: Target Data 1/2/3 wheel scroll (+1/-1, wrap-around, skip other 2 slots, reach 5th+ target) ---
  {
    let s = b;
    // Clear all 3 slots via right-click first, then populate via left-click to verify both are preserved
    for (const boxId of ["target_data_1", "target_data_2", "target_data_3"]) {
      s = moveToBox(s, boxId, scen);
      s = sendDev(s, { kind: "press", control: "tb_right" }, scen);
    }
    assert.deepEqual(devState(s).arpaAis.targetDataSlots, [null, null, null], "right-click must clear all 3 Target Data slots");

    for (const boxId of ["target_data_1", "target_data_2", "target_data_3"]) {
      s = moveToBox(s, boxId, scen);
      s = sendDev(s, { kind: "press", control: "tb_left" }, scen);
    }
    const initSlots = devState(s).arpaAis.targetDataSlots.slice();
    assert.deepEqual(initSlots, [pool[0], pool[1], pool[2]], "left-click must populate slots 1..3 sequentially");

    // Expected cycle for slot 1 when slots 2 & 3 hold pool[1] & pool[2]: [pool[0], pool[3], pool[4], ..., pool[n-1]]
    const expectedSlot1Cycle = pool.filter((ref) => ref !== initSlots[1] && ref !== initSlots[2]);
    assert.ok(expectedSlot1Cycle.length >= 4, "cycle must include 5th+ targets beyond first 3");

    s = moveToBox(s, "target_data_1", scen);
    // Step forward (+1) through entire cycle and verify wrap-around back to pool[0]
    const visitedFwd = [devState(s).arpaAis.targetDataSlots[0]];
    for (let k = 1; k <= expectedSlot1Cycle.length; k++) {
      s = sendDev(s, { kind: "rotate", control: "tb_wheel", steps: 1 }, scen);
      const slots = devState(s).arpaAis.targetDataSlots;
      assert.equal(slots[1], initSlots[1], "scrolling slot 1 must not disturb slot 2");
      assert.equal(slots[2], initSlots[2], "scrolling slot 1 must not disturb slot 3");
      visitedFwd.push(slots[0]);
    }
    assert.deepEqual(
      visitedFwd,
      [...expectedSlot1Cycle, expectedSlot1Cycle[0]],
      "slot 1 wheel +1 must step through all 5th+ targets skipping other 2 slots and wrap cleanly"
    );

    // Step backward (-1) through entire cycle and verify reverse wrap-around
    const visitedRev = [];
    for (let k = expectedSlot1Cycle.length - 1; k >= 0; k--) {
      s = sendDev(s, { kind: "rotate", control: "tb_wheel", steps: -1 }, scen);
      const slots = devState(s).arpaAis.targetDataSlots;
      assert.equal(slots[1], initSlots[1], "scrolling slot 1 backward must not disturb slot 2");
      assert.equal(slots[2], initSlots[2], "scrolling slot 1 backward must not disturb slot 3");
      visitedRev.push(slots[0]);
    }
    assert.deepEqual(
      visitedRev,
      [...expectedSlot1Cycle.slice(1).reverse(), expectedSlot1Cycle[0]],
      "slot 1 wheel -1 must reverse cleanly through all available targets"
    );

    // Verify slot 2 and slot 3 also scroll directionally without disturbing peer slots
    const beforeSlot2 = devState(s).arpaAis.targetDataSlots.slice();
    s = moveToBox(s, "target_data_2", scen);
    s = sendDev(s, { kind: "rotate", control: "tb_wheel", steps: 1 }, scen);
    assert.equal(devState(s).arpaAis.targetDataSlots[0], beforeSlot2[0]);
    assert.equal(devState(s).arpaAis.targetDataSlots[2], beforeSlot2[2]);
    assert.notEqual(devState(s).arpaAis.targetDataSlots[1], beforeSlot2[1]);
    s = sendDev(s, { kind: "rotate", control: "tb_wheel", steps: -1 }, scen);
    assert.equal(devState(s).arpaAis.targetDataSlots[1], beforeSlot2[1], "slot 2 -1 must undo +1");

    const beforeSlot3 = devState(s).arpaAis.targetDataSlots.slice();
    s = moveToBox(s, "target_data_3", scen);
    s = sendDev(s, { kind: "rotate", control: "tb_wheel", steps: 1 }, scen);
    assert.equal(devState(s).arpaAis.targetDataSlots[0], beforeSlot3[0]);
    assert.equal(devState(s).arpaAis.targetDataSlots[1], beforeSlot3[1]);
    assert.notEqual(devState(s).arpaAis.targetDataSlots[2], beforeSlot3[2]);
    s = sendDev(s, { kind: "rotate", control: "tb_wheel", steps: -1 }, scen);
    assert.equal(devState(s).arpaAis.targetDataSlots[2], beforeSlot3[2], "slot 3 -1 must undo +1");
  }

  // --- Part B: Target List modal (a) [FUSION] duplicate filtering in enter_mark ---
  {
    const expectedVisibleRefs = (aa) => {
      const fusionOn = Boolean(aa.fusion && aa.fusion.enabled);
      const priority = aa.fusion && aa.fusion.priority === "AIS" ? "AIS" : "TT";
      const combined = [];
      for (const t of aa.arpaTargets) {
        if (fusionOn && t.fused && priority === "AIS") continue;
        combined.push(t);
      }
      if (aa.ais.displayMode !== "OFF") {
        for (const a of aa.ais.targets) {
          if (fusionOn && a.fused && priority === "TT") continue;
          combined.push(a);
        }
      }
      return sortFar2127TargetList(combined, aa.targetListSort).map((item) => item.targetId || item.mmsi);
    };

    // Enable fusion with TT priority
    let s = sendDev(b, { kind: "restore-settings", settings: { fusionEnabled: "ON", fusionPriority: "TT" } }, scen);
    s = sendTick(s, 2, scen);
    const aaTt = devState(s).arpaAis;
    assert.ok(aaTt.fusion.pairs.length >= 1, "expected at least 1 fused TT+AIS pair");
    const fusedPair = aaTt.fusion.pairs[0];
    const visRefsTt = expectedVisibleRefs(aaTt);
    assert.ok(visRefsTt.includes(fusedPair.targetId), "TT priority must show fused TT");
    assert.ok(!visRefsTt.includes(fusedPair.mmsi), "TT priority must hide secondary fused AIS duplicate");

    // Open Target List and confirm ENTER at every row index selects exact displayed row
    s = sendDev(s, { kind: "press", control: "target_list" }, scen);
    assert.equal(devState(s).targetListOpen, true);
    assert.equal(devState(s).targetListScroll, 0);
    for (let idx = 0; idx < visRefsTt.length; idx++) {
      if (idx > 0) {
        s = sendDev(s, { kind: "pad", control: "cursor_pad", direction: "down" }, scen);
      }
      assert.equal(devState(s).targetListScroll, idx);
      s = sendDev(s, { kind: "press", control: "enter_mark" }, scen);
      assert.equal(
        devState(s).statusCue,
        `TARGET DATA ${visRefsTt[idx]}`,
        `TT priority row ${idx} ENTER must select exact visible row ${visRefsTt[idx]}`
      );
    }

    // Switch to AIS priority and verify fused TT duplicate is filtered out while AIS primary is selected
    s = sendDev(s, { kind: "press", control: "target_list" }, scen); // close
    s = sendDev(s, { kind: "restore-settings", settings: { fusionPriority: "AIS" } }, scen);
    s = sendTick(s, 1, scen);
    const aaAis = devState(s).arpaAis;
    const visRefsAis = expectedVisibleRefs(aaAis);
    assert.ok(visRefsAis.includes(fusedPair.mmsi), "AIS priority must show fused AIS");
    assert.ok(!visRefsAis.includes(fusedPair.targetId), "AIS priority must hide secondary fused TT duplicate");

    s = sendDev(s, { kind: "press", control: "target_list" }, scen); // reopen
    assert.equal(devState(s).targetListScroll, 0);
    for (let idx = 0; idx < visRefsAis.length; idx++) {
      if (idx > 0) {
        s = sendDev(s, { kind: "pad", control: "cursor_pad", direction: "down" }, scen);
      }
      s = sendDev(s, { kind: "press", control: "enter_mark" }, scen);
      assert.equal(
        devState(s).statusCue,
        `TARGET DATA ${visRefsAis[idx]}`,
        `AIS priority row ${idx} ENTER must select exact visible row ${visRefsAis[idx]}`
      );
    }

    // --- Part C: Modal click-through blocking on target_data_1..3 & scroll clamp / reset ---
    // Populate all 3 slots deterministically first
    s = sendDev(s, { kind: "press", control: "target_list" }, scen); // close
    for (const boxId of ["target_data_1", "target_data_2", "target_data_3"]) {
      s = moveToBox(s, boxId, scen);
      s = sendDev(s, { kind: "press", control: "tb_right" }, scen);
    }
    for (const boxId of ["target_data_1", "target_data_2", "target_data_3"]) {
      s = moveToBox(s, boxId, scen);
      s = sendDev(s, { kind: "press", control: "tb_left" }, scen);
    }
    const protectedSlots = devState(s).arpaAis.targetDataSlots.slice();
    assert.equal(protectedSlots.every((v) => v !== null), true, "all 3 slots must be populated before opening modal");

    // Open Target List & verify scroll clamps cleanly to [0, visible.length - 1]
    s = sendDev(s, { kind: "press", control: "target_list" }, scen);
    assert.equal(devState(s).targetListOpen, true);
    assert.equal(devState(s).targetListScroll, 0);

    const maxIdx = Math.max(0, visRefsAis.length - 1);
    for (let k = 0; k < visRefsAis.length + 10; k++) {
      s = sendDev(s, { kind: "pad", control: "cursor_pad", direction: "down" }, scen);
    }
    assert.equal(
      devState(s).targetListScroll,
      maxIdx,
      `targetListScroll must clamp strictly at list.length - 1 (${maxIdx})`
    );
    for (let k = 0; k < visRefsAis.length + 10; k++) {
      s = sendDev(s, { kind: "pad", control: "cursor_pad", direction: "up" }, scen);
    }
    assert.equal(devState(s).targetListScroll, 0, "targetListScroll must clamp at 0 on up");

    // Scroll down to row 2, then test click-through blocking on target_data_1, target_data_2, target_data_3
    s = sendDev(s, { kind: "pad", control: "cursor_pad", direction: "down" }, scen);
    s = sendDev(s, { kind: "pad", control: "cursor_pad", direction: "down" }, scen);
    assert.equal(devState(s).targetListScroll, Math.min(2, maxIdx));

    for (const boxId of ["target_data_1", "target_data_2", "target_data_3"]) {
      s = moveToBox(s, boxId, scen);
      s = sendDev(s, { kind: "press", control: "tb_left" }, scen);
      assert.equal(devState(s).targetListOpen, true, `tb_left on covered ${boxId} must keep Target List open`);
      assert.deepEqual(
        devState(s).arpaAis.targetDataSlots,
        protectedSlots,
        `tb_left on covered ${boxId} must NOT click through to targetData.selectSlot`
      );
      s = sendDev(s, { kind: "press", control: "tb_wheel_push" }, scen);
      assert.deepEqual(
        devState(s).arpaAis.targetDataSlots,
        protectedSlots,
        `tb_wheel_push on covered ${boxId} must NOT click through`
      );
    }

    // Right-click inside covered target_data_2 must close Target List, reset scroll=0, and NOT clear slot 2!
    s = moveToBox(s, "target_data_2", scen);
    s = sendDev(s, { kind: "press", control: "tb_right" }, scen);
    assert.equal(devState(s).targetListOpen, false, "tb_right inside Target List overlay must close overlay");
    assert.equal(devState(s).targetListScroll, 0, "tb_right close must reset targetListScroll to 0");
    assert.deepEqual(
      devState(s).arpaAis.targetDataSlots,
      protectedSlots,
      "tb_right inside Target List overlay must NOT clear hidden target_data_2 slot"
    );

    // Verify scroll resets to 0 on cancel_trails, target_list toggle, menu open, and target_list right-click close
    const closeActions = [
      () => sendDev(s, { kind: "press", control: "target_list" }, scen),
      () => holdKey(s, "cancel_trails", 150, scen),
      () => {
        let m = sendDev(s, { kind: "press", control: "menu" }, scen);
        assert.equal(devState(m).menu.open, true);
        return sendDev(m, { kind: "press", control: "menu" }, scen);
      },
      () => {
        const m = moveToBox(s, "target_list", scen);
        return sendDev(m, { kind: "press", control: "tb_right" }, scen);
      },
    ];
    for (const doClose of closeActions) {
      s = sendDev(s, { kind: "press", control: "target_list" }, scen);
      assert.equal(devState(s).targetListOpen, true);
      assert.equal(devState(s).targetListScroll, 0);
      s = sendDev(s, { kind: "pad", control: "cursor_pad", direction: "down" }, scen);
      assert.equal(devState(s).targetListScroll, Math.min(1, maxIdx));
      s = doClose();
      assert.equal(devState(s).targetListOpen, false);
      assert.equal(devState(s).targetListScroll, 0);
    }

    assertCanonicalJsonTree(probeFar2127(devState(s)));
  }
});




