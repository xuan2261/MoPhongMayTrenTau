import test from "node:test";
import assert from "node:assert/strict";

import { fingerprint } from "../src/core/protocol.mjs";
import { DEFAULT_BRIDGE_WORLD_SCENARIO } from "../src/core/maritime-world.mjs";
import {
  BRIDGE_RUNTIME_VERSION,
  createBridgeSession,
  dispatchBridgeInput,
  bridgeSessionHash,
  createBridgeReplay,
  replayBridgeSession,
} from "../src/core/device-runtime.mjs";
import { FCV588_ADAPTER } from "../src/devices/fcv588/adapter.mjs";
import { MDC2060_ADAPTER } from "../src/devices/mdc2060/adapter.mjs";
import { FAR2127_ADAPTER } from "../src/devices/far2127/adapter.mjs";
import { FAR2127_BRIDGE_SYNC_SCENARIO } from "../src/devices/far2127/scenarios.mjs";
import { FAR2127_SCREEN_BOXES } from "../src/devices/far2127/spec.mjs";
import { verifyFar2127NmeaSentence } from "../src/devices/far2127/arpa-ais.mjs";
import { probeFar2127 } from "../src/devices/far2127/model.mjs";
import { assessFar2127Lesson } from "../src/devices/far2127/lessons.mjs";

const SCENARIO = DEFAULT_BRIDGE_WORLD_SCENARIO;
const TWO_ADAPTERS = [FCV588_ADAPTER, FAR2127_ADAPTER];
const THREE_ADAPTERS = [FCV588_ADAPTER, MDC2060_ADAPTER, FAR2127_ADAPTER];
const FCV_ID = FCV588_ADAPTER.id;
const MDC_ID = MDC2060_ADAPTER.id;
const FAR_ID = FAR2127_ADAPTER.id;

function verifyGenericNmeaChecksum(sentence) {
  assert.match(sentence, /^\$[A-Za-z0-9,.-]+\*[0-9A-F]{2}$/);
  const star = sentence.indexOf("*");
  const body = sentence.slice(1, star);
  const expected = sentence.slice(star + 1);
  let xor = 0;
  for (let i = 0; i < body.length; i++) xor ^= body.charCodeAt(i);
  assert.equal(xor.toString(16).toUpperCase().padStart(2, "0"), expected);
}

test("1. 2-Device Bridge Sync ([FCV-588, FAR-2127]) strict bidirectional isolation & replay parity", () => {
  assert.equal(FAR2127_BRIDGE_SYNC_SCENARIO, DEFAULT_BRIDGE_WORLD_SCENARIO);

  let bridge = createBridgeSession(TWO_ADAPTERS, SCENARIO);
  assert.equal(bridge.bridgeVersion, BRIDGE_RUNTIME_VERSION);
  assert.deepEqual(bridge.deviceOrder, [FCV_ID, FAR_ID]);

  // Device-targeted tick must throw; bridge-targeted control press must throw
  assert.throws(
    () => dispatchBridgeInput(bridge, TWO_ADAPTERS, FAR_ID, { kind: "tick", steps: 1 }, SCENARIO),
    /bridge/
  );
  assert.throws(
    () => dispatchBridgeInput(bridge, TWO_ADAPTERS, "bridge", { kind: "press", control: "stby_tx" }, SCENARIO),
    /synchronized tick/
  );

  // Power on both independently without advancing world clock
  bridge = dispatchBridgeInput(bridge, TWO_ADAPTERS, FCV_ID, { kind: "down", control: "power" }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, TWO_ADAPTERS, FCV_ID, { kind: "up", control: "power", durationMs: 200 }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, TWO_ADAPTERS, FAR_ID, { kind: "training-fixture", fixture: "fastWarmup", enabled: true }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, TWO_ADAPTERS, FAR_ID, { kind: "down", control: "power" }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, TWO_ADAPTERS, FAR_ID, { kind: "up", control: "power", durationMs: 200 }, SCENARIO);
  assert.equal(bridge.maritimeWorld.simTick, 0);

  // Advance synchronized world clock 5 ticks: FCV-588 -> on; FAR-2127 -> standby
  bridge = dispatchBridgeInput(bridge, TWO_ADAPTERS, "bridge", { kind: "tick", steps: 5 }, SCENARIO);
  assert.equal(bridge.maritimeWorld.simTick, 5);
  assert.equal(bridge.devices[FCV_ID].deviceState.power, "on");
  assert.equal(bridge.devices[FAR_ID].deviceState.powerState, "standby");

  // Hammer FAR-2127 across all gesture families -> FCV-588 & bus stay byte-identical
  const fcvFpBefore = fingerprint(bridge.devices[FCV_ID].deviceState);
  const busFpBefore = bridge.sensorBus.busFingerprint;
  const farInputs = [
    { kind: "press", control: "stby_tx" },
    { kind: "press", control: "range_minus" },
    { kind: "rotate", control: "gain", steps: 4 },
    { kind: "analog", control: "ac_sea", value: 30 },
    { kind: "push", control: "ac_rain" },
    { kind: "down", control: "hl_off" },
    { kind: "up", control: "hl_off", durationMs: 200 },
    { kind: "down", control: "index_line" },
    { kind: "cancel", control: "index_line" },
    { kind: "pad", control: "cursor_pad", direction: "right" },
    { kind: "pointer", control: "trackball", dx: 25, dy: -15 },
    { kind: "touch", control: "trackball", x: 520, y: 480, phase: "move" },
    { kind: "keypad", control: "keypad", key: "2" },
    { kind: "ui-tick", elapsedMs: 250 },
    { kind: "analog", control: "inst_sea_state", value: 3 },
  ];
  for (const inp of farInputs) {
    bridge = dispatchBridgeInput(bridge, TWO_ADAPTERS, FAR_ID, inp, SCENARIO);
  }
  assert.equal(fingerprint(bridge.devices[FCV_ID].deviceState), fcvFpBefore);
  assert.equal(bridge.sensorBus.busFingerprint, busFpBefore);
  assert.equal(bridge.maritimeWorld.simTick, 5);

  // Replay parity
  const env = createBridgeReplay(bridge);
  const replayed = replayBridgeSession(TWO_ADAPTERS, SCENARIO, env);
  assert.equal(bridgeSessionHash(replayed), bridgeSessionHash(bridge));
});

test("2. 3-Device Simultaneous Bridge Sync ([FCV-588, MDC-2060, FAR-2127]) strict 3-way isolation proof", () => {
  let bridge = createBridgeSession(THREE_ADAPTERS, SCENARIO);
  assert.deepEqual(bridge.deviceOrder, [FCV_ID, MDC_ID, FAR_ID]);

  // Boot all 3 instruments on shared bridge clock
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FCV_ID, { kind: "down", control: "power" }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FCV_ID, { kind: "up", control: "power", durationMs: 200 }, SCENARIO);

  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, MDC_ID, { kind: "training-fixture", fixture: "fastPreheat", enabled: true }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, MDC_ID, { kind: "down", control: "power" }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, MDC_ID, { kind: "up", control: "power", durationMs: 200 }, SCENARIO);

  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "training-fixture", fixture: "fastWarmup", enabled: true }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "down", control: "power" }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "up", control: "power", durationMs: 200 }, SCENARIO);

  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, "bridge", { kind: "tick", steps: 5 }, SCENARIO);
  assert.equal(bridge.devices[FCV_ID].deviceState.power, "on");
  assert.equal(bridge.devices[MDC_ID].deviceState.powerMode, "standby");
  assert.equal(bridge.devices[FAR_ID].deviceState.powerState, "standby");

  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, MDC_ID, { kind: "press", control: "stby_tx" }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "press", control: "stby_tx" }, SCENARIO);
  assert.equal(bridge.devices[MDC_ID].deviceState.powerMode, "transmit");
  assert.equal(bridge.devices[FAR_ID].deviceState.powerState, "transmit");

  // (A) Hammer FAR-2127 -> FCV-588 & MDC-2060 byte-identical!
  const fcvFp1 = fingerprint(bridge.devices[FCV_ID].deviceState);
  const mdcFp1 = fingerprint(bridge.devices[MDC_ID].deviceState);
  for (const inp of [
    { kind: "press", control: "range_plus" },
    { kind: "press", control: "rcu_switch" },
    { kind: "press", control: "ebl_on" },
    { kind: "press", control: "vrm_on" },
    { kind: "press", control: "acq" },
    { kind: "press", control: "f4" },
  ]) {
    bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, inp, SCENARIO);
  }
  assert.equal(fingerprint(bridge.devices[FCV_ID].deviceState), fcvFp1);
  assert.equal(fingerprint(bridge.devices[MDC_ID].deviceState), mdcFp1);

  // (B) Hammer MDC-2060 -> FCV-588 & FAR-2127 byte-identical!
  const fcvFp2 = fingerprint(bridge.devices[FCV_ID].deviceState);
  const farFp2 = fingerprint(bridge.devices[FAR_ID].deviceState);
  for (const inp of [
    { kind: "press", control: "range_down" },
    { kind: "rotate", control: "gain", steps: 3 },
    { kind: "press", control: "f2" },
    { kind: "pad", control: "cursorpad", direction: "up" },
  ]) {
    bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, MDC_ID, inp, SCENARIO);
  }
  assert.equal(fingerprint(bridge.devices[FCV_ID].deviceState), fcvFp2);
  assert.equal(fingerprint(bridge.devices[FAR_ID].deviceState), farFp2);

  // (C) Hammer FCV-588 -> MDC-2060 & FAR-2127 byte-identical!
  const mdcFp3 = fingerprint(bridge.devices[MDC_ID].deviceState);
  const farFp3 = fingerprint(bridge.devices[FAR_ID].deviceState);
  for (const inp of [
    { kind: "press", control: "range" },
    { kind: "pad", control: "trackpad", direction: "right" },
    { kind: "press", control: "enter" },
    { kind: "rotate", control: "mode", steps: 1 },
    { kind: "rotate", control: "gain", steps: 2 },
  ]) {
    bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FCV_ID, inp, SCENARIO);
  }
  assert.equal(fingerprint(bridge.devices[MDC_ID].deviceState), mdcFp3);
  assert.equal(fingerprint(bridge.devices[FAR_ID].deviceState), farFp3);
});

test("3. 3-Device Shared NMEA-0183 Bus Parity, Simultaneous $RA* Output, Exact Replay & Tamper Rejection", () => {
  let bridge = createBridgeSession(THREE_ADAPTERS, SCENARIO);

  // Boot all 3 cleanly
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FCV_ID, { kind: "down", control: "power" }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FCV_ID, { kind: "up", control: "power", durationMs: 200 }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, MDC_ID, { kind: "training-fixture", fixture: "skipPreheat", enabled: true }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, MDC_ID, { kind: "down", control: "power" }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, MDC_ID, { kind: "up", control: "power", durationMs: 200 }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, MDC_ID, { kind: "press", control: "stby_tx" }, SCENARIO);

  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "training-fixture", fixture: "fastArpaAcq", enabled: true }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "down", control: "power" }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "up", control: "power", durationMs: 200 }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "press", control: "stby_tx" }, SCENARIO);

  // Advance 4 synchronized ticks -> shared bus populated
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, "bridge", { kind: "tick", steps: 4 }, SCENARIO);
  const bus = bridge.sensorBus;
  assert.equal(bus.radarContacts.length, 2);
  assert.equal(bus.aisTargets.length, 2);
  for (const s of bus.sentences) verifyGenericNmeaChecksum(s);

  const mdcDepth = bridge.devices[MDC_ID].deviceState.ownshipSnapshot.depthM;
  const farDepth = probeFar2127(bridge.devices[FAR_ID].deviceState).ownshipDepthM;
  assert.ok(Math.abs(mdcDepth - bus.depthM) < 0.02);
  assert.ok(Math.abs(farDepth - bus.depthM) < 0.02);

  // Acquire ATA target on MDC-2060 and ARPA target on FAR-2127 simultaneously
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, MDC_ID, { kind: "press", control: "f2" }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "press", control: "acq" }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, "bridge", { kind: "tick", steps: 6 }, SCENARIO);

  // Both radars emit valid checksummed $RA* sentences concurrently
  const mdcTtm = bridge.devices[MDC_ID].deviceState.ata.rattmSentences;
  assert.equal(mdcTtm.length, 1);
  verifyGenericNmeaChecksum(mdcTtm[0]);

  const farNmea = bridge.devices[FAR_ID].deviceState.nmeaOut;
  assert.ok(farNmea.some(s => s.startsWith("$RAOSD,")));
  assert.ok(farNmea.some(s => s.startsWith("$RARSD,")));
  assert.ok(farNmea.some(s => s.startsWith("$RATTM,")));
  assert.ok(farNmea.some(s => s.startsWith("$RATTD,")));
  for (const s of farNmea) assert.equal(verifyFar2127NmeaSentence(s), true, `bad FAR NMEA: ${s}`);

  // Exact 3-device deterministic replay
  const env = createBridgeReplay(bridge);
  const replayed = replayBridgeSession(THREE_ADAPTERS, SCENARIO, env);
  assert.equal(bridgeSessionHash(replayed), bridgeSessionHash(bridge));

  // Tamper rejection checks
  assert.throws(
    () => replayBridgeSession(THREE_ADAPTERS, SCENARIO, { ...env, finalBridgeHash: "f0-fnv1a32-00000000" }),
    /fingerprint|mismatch/
  );
  // Swapped device order rejected
  assert.throws(
    () => replayBridgeSession([MDC2060_ADAPTER, FCV588_ADAPTER, FAR2127_ADAPTER], SCENARIO, env),
    /device|order|mismatch/
  );
  // Drifted FAR2127_ADAPTER holdThresholdMs rejected
  const driftedFar = Object.freeze({
    ...FAR2127_ADAPTER,
    holdThresholdMs: Object.freeze({ ...FAR2127_ADAPTER.holdThresholdMs, power: 2500 }),
  });
  assert.throws(
    () => replayBridgeSession([FCV588_ADAPTER, MDC2060_ADAPTER, driftedFar], SCENARIO, env),
    /profile|mismatch/
  );
});

test("4. Cross-Device Lesson Verification (FAR2127-LEARN-08 inside live 3-device Bridge Sync session)", () => {
  let bridge = createBridgeSession(THREE_ADAPTERS, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FCV_ID, { kind: "down", control: "power" }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FCV_ID, { kind: "up", control: "power", durationMs: 200 }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, MDC_ID, { kind: "training-fixture", fixture: "skipPreheat", enabled: true }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, MDC_ID, { kind: "down", control: "power" }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, MDC_ID, { kind: "up", control: "power", durationMs: 200 }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, MDC_ID, { kind: "press", control: "stby_tx" }, SCENARIO);

  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "down", control: "power" }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "up", control: "power", durationMs: 200 }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "press", control: "stby_tx" }, SCENARIO);

  // Operate FAR-2127 for L08 while FCV-588 & MDC-2060 also receive live inputs
  const watchBox = FAR2127_SCREEN_BOXES.find(b => b.id === "watch");
  const trailBox = FAR2127_SCREEN_BOXES.find(b => b.id === "trail_mode");
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "touch", control: "trackball", x: watchBox.x + 10, y: watchBox.y + 10, phase: "move" }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "press", control: "tb_left" }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "press", control: "menu" }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "keypad", control: "keypad", key: "3" }, SCENARIO);
  for (let i = 0; i < 11; i++) {
    bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "pad", control: "cursor_pad", direction: "down" }, SCENARIO);
  }
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "press", control: "enter_mark" }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "pad", control: "cursor_pad", direction: "up" }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "press", control: "enter_mark" }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "press", control: "menu" }, SCENARIO);
  assert.equal(probeFar2127(bridge.devices[FAR_ID].deviceState).menuOpen, false);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "touch", control: "trackball", x: trailBox.x + 10, y: trailBox.y + 10, phase: "move" }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "press", control: "tb_left" }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FAR_ID, { kind: "press", control: "rcu_switch" }, SCENARIO);

  // Interleave sibling commands
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, FCV_ID, { kind: "rotate", control: "gain", steps: 1 }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, MDC_ID, { kind: "rotate", control: "gain", steps: 2 }, SCENARIO);
  bridge = dispatchBridgeInput(bridge, THREE_ADAPTERS, "bridge", { kind: "tick", steps: 5 }, SCENARIO);

  const res = assessFar2127Lesson("FAR2127-LEARN-08", bridge, {
    adapters: THREE_ADAPTERS,
    requireMultiDevice: true,
  });
  assert.equal(res.passed, true, `3-device L08 reasons: ${res.reasons.join(",")}`);
  assert.equal(res.replayVerified, true);
});

test("5. 3-Device Warmup-Crossing Tick Associativity, Zero-dt Preservation & Hostile Adapter Proxy Safety", () => {
  // Warmup-crossing associativity in 3-device bridge: 10x1 vs 1x10 yields identical FAR-2127 probe & watchRemainingSec=5
  let base = createBridgeSession(THREE_ADAPTERS, SCENARIO);
  base = dispatchBridgeInput(base, THREE_ADAPTERS, FAR_ID, { kind: "restore-settings", settings: { watchAlarmIntervalMin: "6m" } }, SCENARIO);
  base = dispatchBridgeInput(base, THREE_ADAPTERS, FAR_ID, { kind: "training-fixture", fixture: "fastWarmup", enabled: true }, SCENARIO);
  base = dispatchBridgeInput(base, THREE_ADAPTERS, FAR_ID, { kind: "training-fixture", fixture: "fastWatchTimer", enabled: true }, SCENARIO);
  base = dispatchBridgeInput(base, THREE_ADAPTERS, FAR_ID, { kind: "down", control: "power" }, SCENARIO);
  base = dispatchBridgeInput(base, THREE_ADAPTERS, FAR_ID, { kind: "up", control: "power", durationMs: 200 }, SCENARIO);

  let step1 = base;
  for (let i = 0; i < 10; i++) {
    step1 = dispatchBridgeInput(step1, THREE_ADAPTERS, "bridge", { kind: "tick", steps: 1 }, SCENARIO);
  }
  const step10 = dispatchBridgeInput(base, THREE_ADAPTERS, "bridge", { kind: "tick", steps: 10 }, SCENARIO);

  assert.equal(probeFar2127(step1.devices[FAR_ID].deviceState).watchRemainingSec, 5);
  assert.equal(probeFar2127(step10.devices[FAR_ID].deviceState).watchRemainingSec, 5);
  assert.deepEqual(
    probeFar2127(step1.devices[FAR_ID].deviceState),
    probeFar2127(step10.devices[FAR_ID].deviceState)
  );

  // Zero-dt stby_tx & inst_* calls on FAR-2127 preserve watchRemainingSec and leave FCV/MDC byte-identical
  const fcvFp = fingerprint(step1.devices[FCV_ID].deviceState);
  const mdcFp = fingerprint(step1.devices[MDC_ID].deviceState);
  let afterZeroDt = dispatchBridgeInput(step1, THREE_ADAPTERS, FAR_ID, { kind: "press", control: "stby_tx" }, SCENARIO);
  afterZeroDt = dispatchBridgeInput(afterZeroDt, THREE_ADAPTERS, FAR_ID, { kind: "analog", control: "inst_sea_state", value: 4 }, SCENARIO);
  assert.equal(probeFar2127(afterZeroDt.devices[FAR_ID].deviceState).watchRemainingSec, 5);
  assert.equal(fingerprint(afterZeroDt.devices[FCV_ID].deviceState), fcvFp);
  assert.equal(fingerprint(afterZeroDt.devices[MDC_ID].deviceState), mdcFp);

  // Hostile revoked Proxy passed as options.adapters fails closed without throwing!
  const { proxy: revoked, revoke } = Proxy.revocable([], {});
  revoke();
  const badRes = assessFar2127Lesson("FAR2127-LEARN-08", afterZeroDt, { adapters: revoked });
  assert.equal(badRes.passed, false);
  assert.ok(badRes.reasons.includes("MISSING_BRIDGE_ADAPTERS"));
});

