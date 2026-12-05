import test from "node:test";
import assert from "node:assert/strict";

import {
  createSession,
  dispatch,
  sessionHash,
} from "../src/core/session.mjs";
import {
  createBridgeSession,
  dispatchBridgeInput,
  bridgeSessionHash,
} from "../src/core/device-runtime.mjs";
import {
  FAR2127_ID,
  FAR2127_SCREEN_BOXES,
  FAR2127_SCREEN_GEOMETRY,
} from "../src/devices/far2127/spec.mjs";
import {
  FAR2127_COASTAL_FAIRWAY_SCENARIO,
  FAR2127_CLUTTER_HARBOR_SCENARIO,
  FAR2127_OPEN_SEA_TRIAL_SCENARIO,
  FAR2127_SAR_SART_FAULTS_SCENARIO,
  FAR2127_BRIDGE_SYNC_SCENARIO,
  createCustomFar2127Scenario,
} from "../src/devices/far2127/scenarios.mjs";
import { tFar2127 } from "../src/devices/far2127/i18n.mjs";
import { probeFar2127 } from "../src/devices/far2127/model.mjs";
import { FAR2127_ADAPTER } from "../src/devices/far2127/adapter.mjs";
import { FCV588_ADAPTER } from "../src/devices/fcv588/adapter.mjs";
import { MDC2060_ADAPTER } from "../src/devices/mdc2060/adapter.mjs";
import {
  FAR2127_TRAINING_LESSONS,
  FAR2127_LESSONS,
  getFar2127LessonById,
  getFar2127Lesson,
  assessFar2127Lesson,
} from "../src/devices/far2127/lessons.mjs";

const SOLO_ADAPTERS = [FAR2127_ADAPTER];
const THREE_ADAPTERS = [FCV588_ADAPTER, MDC2060_ADAPTER, FAR2127_ADAPTER];

function sendDev(b, input, scen, adapters = SOLO_ADAPTERS) {
  return dispatchBridgeInput(b, adapters, FAR2127_ID, input, scen);
}

function sendTick(b, steps, scen, adapters = SOLO_ADAPTERS) {
  return dispatchBridgeInput(b, adapters, "bridge", { kind: "tick", steps }, scen);
}

function holdKey(b, control, durationMs, scen, adapters = SOLO_ADAPTERS) {
  let next = sendDev(b, { kind: "down", control }, scen, adapters);
  next = sendDev(next, { kind: "up", control, durationMs }, scen, adapters);
  return next;
}

function bootBridgeToTx(scen, opts = {}) {
  const adapters = opts.adapters || SOLO_ADAPTERS;
  let b = createBridgeSession(adapters, scen);
  b = sendDev(b, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, scen, adapters);
  if (opts.fastArpaAcq) {
    b = sendDev(b, { kind: "training-fixture", fixture: "fastArpaAcq", enabled: true }, scen, adapters);
  }
  b = holdKey(b, "power", 200, scen, adapters);
  b = sendDev(b, { kind: "press", control: "stby_tx" }, scen, adapters);
  return b;
}

function moveToBox(b, boxId, scen, adapters = SOLO_ADAPTERS) {
  const box = FAR2127_SCREEN_BOXES.find(x => x.id === boxId);
  assert.ok(box, `missing box ${boxId}`);
  return sendDev(
    b,
    {
      kind: "touch",
      control: "trackball",
      x: box.x + Math.floor(box.w / 2),
      y: box.y + Math.floor(box.h / 2),
      phase: "move",
    },
    scen,
    adapters
  );
}

function openMenuItem(b, groupNum, itemIndex, scen, adapters = SOLO_ADAPTERS) {
  let next = sendDev(b, { kind: "press", control: "menu" }, scen, adapters);
  next = sendDev(next, { kind: "keypad", control: "keypad", key: String(groupNum) }, scen, adapters);
  for (let i = 0; i < itemIndex; i++) {
    next = sendDev(next, { kind: "pad", control: "cursor_pad", direction: "down" }, scen, adapters);
  }
  return next;
}

function projectTargetToScreenPx(state, target) {
  const { ppiCenterX, ppiCenterY, ppiRadius } = FAR2127_SCREEN_GEOMETRY;
  const hdg = state.effectiveModes.presentationMode === "NU" ? 0 : state.ownshipSnapshot.hdgDeg;
  const relBrgRad = (((target.bearingDeg - hdg) % 360 + 360) % 360) * (Math.PI / 180);
  const rFrac = target.rangeNm / state.rangeNm;
  return {
    x: Math.round(ppiCenterX + rFrac * ppiRadius * Math.sin(relBrgRad)),
    y: Math.round(ppiCenterY - rFrac * ppiRadius * Math.cos(relBrgRad)),
  };
}

test("1. Lesson catalog (8 lessons), deep freeze, disclaimers & 1:1 locked i18n parity", () => {
  assert.equal(FAR2127_TRAINING_LESSONS.length, 8);
  assert.equal(FAR2127_LESSONS, FAR2127_TRAINING_LESSONS);
  assert.equal(getFar2127Lesson, getFar2127LessonById);
  assert.equal(Object.isFrozen(FAR2127_TRAINING_LESSONS), true);

  for (let i = 0; i < 8; i++) {
    const id = `FAR2127-LEARN-0${i + 1}`;
    const l = getFar2127LessonById(id);
    assert.ok(l, `missing ${id}`);
    assert.equal(Object.isFrozen(l), true);
    assert.equal(l.id, id);
    assert.equal(l.profileId, FAR2127_ID);
    assert.equal(l.hardwareValidated, false);
    assert.equal(l.releaseApproved, false);
    assert.equal(l.titleEn, tFar2127("en", `lesson.${id}.title`));
    assert.equal(l.titleVi, tFar2127("vi", `lesson.${id}.title`));
    assert.equal(l.instructionEn, tFar2127("en", `lesson.${id}.desc`));
    assert.equal(l.instructionVi, tFar2127("vi", `lesson.${id}.desc`));
    assert.ok(l.criteria.length >= 4);
  }
  assert.equal(getFar2127LessonById("NONEXISTENT"), null);
  assert.equal(getFar2127LessonById(null), null);
});

test("2. FAR2127-LEARN-01: Startup, Warm-Up, Range/Pulse & Mode (pass, polymorphic order, probe-only, fail modes)", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let s = createSession(FAR2127_ADAPTER, scen);
  s = dispatch(s, FAR2127_ADAPTER, { kind: "training-fixture", fixture: "fastWarmup", enabled: true }, scen);
  s = dispatch(s, FAR2127_ADAPTER, { kind: "down", control: "power" }, scen);
  s = dispatch(s, FAR2127_ADAPTER, { kind: "up", control: "power", durationMs: 200 }, scen);
  s = dispatch(s, FAR2127_ADAPTER, { kind: "tick", steps: 5 }, scen);
  s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "stby_tx" }, scen);
  s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "range_minus" }, scen); // 3 NM
  // Cycle pulse at 3 NM via pulse box (M2 -> S2)
  const pBox = FAR2127_SCREEN_BOXES.find(x => x.id === "pulse");
  s = dispatch(s, FAR2127_ADAPTER, { kind: "touch", control: "trackball", x: pBox.x + 10, y: pBox.y + 10, phase: "move" }, scen);
  s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "tb_left" }, scen);
  // Switch presentation mode HU -> HU_TB -> CU -> NU
  s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "mode" }, scen);
  s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "mode" }, scen);
  s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "mode" }, scen);

  // Polymorphic argument order parity
  const r1 = assessFar2127Lesson("FAR2127-LEARN-01", s);
  const r2 = assessFar2127Lesson(s, "FAR2127-LEARN-01");
  assert.deepEqual(r1, r2);
  assert.equal(r1.passed, true);
  assert.equal(r1.score, 1);
  assert.equal(r1.replayVerified, true);
  assert.equal(r1.probeOnly, false);
  assert.equal(r1.hardwareApproved, false);

  // Plain probe grading
  const rProbe = assessFar2127Lesson("FAR2127-LEARN-01", probeFar2127(s.deviceState));
  assert.equal(rProbe.passed, true);
  assert.equal(rProbe.probeOnly, true);
  assert.equal(rProbe.replayVerified, false);

  // Fail mode: premature stby_tx during warmup triggers ACTION_WHILE_POWERED_OFF
  let sBad = createSession(FAR2127_ADAPTER, scen);
  sBad = dispatch(sBad, FAR2127_ADAPTER, { kind: "training-fixture", fixture: "fastWarmup", enabled: true }, scen);
  sBad = dispatch(sBad, FAR2127_ADAPTER, { kind: "down", control: "power" }, scen);
  sBad = dispatch(sBad, FAR2127_ADAPTER, { kind: "up", control: "power", durationMs: 200 }, scen);
  sBad = dispatch(sBad, FAR2127_ADAPTER, { kind: "press", control: "stby_tx" }, scen); // premature!
  sBad = dispatch(sBad, FAR2127_ADAPTER, { kind: "tick", steps: 5 }, scen);
  sBad = dispatch(sBad, FAR2127_ADAPTER, { kind: "press", control: "stby_tx" }, scen);
  sBad = dispatch(sBad, FAR2127_ADAPTER, { kind: "press", control: "range_minus" }, scen);
  sBad = dispatch(sBad, FAR2127_ADAPTER, { kind: "touch", control: "trackball", x: pBox.x + 10, y: pBox.y + 10, phase: "move" }, scen);
  sBad = dispatch(sBad, FAR2127_ADAPTER, { kind: "press", control: "tb_left" }, scen);
  sBad = dispatch(sBad, FAR2127_ADAPTER, { kind: "press", control: "mode" }, scen);
  sBad = dispatch(sBad, FAR2127_ADAPTER, { kind: "press", control: "mode" }, scen);
  const fBad = assessFar2127Lesson("FAR2127-LEARN-01", sBad);
  assert.equal(fBad.passed, false);
  assert.ok(fBad.reasons.includes("ACTION_WHILE_POWERED_OFF"));
});

test("3. FAR2127-LEARN-02: Clutter Suppression & DSP Optimization (pass & over-suppression failure)", () => {
  const scen = FAR2127_CLUTTER_HARBOR_SCENARIO;
  let b = bootBridgeToTx(scen);
  b = sendDev(b, { kind: "analog", control: "gain", value: 65 }, scen);
  b = sendDev(b, { kind: "analog", control: "ac_sea", value: 45 }, scen);
  b = sendDev(b, { kind: "analog", control: "ac_rain", value: 30 }, scen);
  b = moveToBox(b, "picture", scen);
  b = sendDev(b, { kind: "press", control: "tb_left" }, scen); // PICTURE 2 (ir=2, es=1, eav=1)

  const passRes = assessFar2127Lesson("FAR2127-LEARN-02", b);
  assert.equal(passRes.passed, true);
  assert.equal(passRes.replayVerified, true);

  // Over-suppress sea clutter (acSea = 95) -> fails SEA_CLUTTER_OVER_SUPPRESSED
  const bOver = sendDev(b, { kind: "analog", control: "ac_sea", value: 95 }, scen);
  const failRes = assessFar2127Lesson("FAR2127-LEARN-02", bOver);
  assert.equal(failRes.passed, false);
  assert.ok(failRes.reasons.includes("SEA_CLUTTER_OVER_SUPPRESSED"));
});

test("4. FAR2127-LEARN-03: EBL Offset, VRM, Parallel Index & Zoom (pass & incomplete failures)", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let b = bootBridgeToTx(scen);
  b = sendDev(b, { kind: "press", control: "ebl_on" }, scen);
  b = sendDev(b, { kind: "press", control: "vrm_on" }, scen);
  b = sendDev(b, { kind: "touch", control: "trackball", x: 640, y: 420, phase: "move" }, scen);
  b = sendDev(b, { kind: "press", control: "ebl_offset" }, scen);
  b = holdKey(b, "index_line", 300, scen); // PI1
  b = sendDev(b, { kind: "press", control: "off_center" }, scen);

  const passRes = assessFar2127Lesson("FAR2127-LEARN-03", b);
  assert.equal(passRes.passed, true);
  assert.equal(passRes.replayVerified, true);

  // Turning off PI fails closed
  const bNoPi = holdKey(b, "index_line", 900, scen); // PI OFF
  const failRes = assessFar2127Lesson("FAR2127-LEARN-03", bNoPi);
  assert.equal(failRes.passed, false);
  assert.ok(failRes.reasons.includes("PI_LINES_INACTIVE"));
});

test("5. FAR2127-LEARN-04: IMO ARPA Tracking, AZ1/AZ2 & REF Target (pass, standalone reject & missing REF fail)", () => {
  const scen = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  let b = bootBridgeToTx(scen, { fastArpaAcq: true });
  b = sendDev(b, { kind: "press", control: "range_plus" }, scen); // 12 NM
  b = sendTick(b, 1, scen);

  // Manual acquire nearest target (PACIFIC TITAN)
  b = sendDev(b, { kind: "press", control: "acq" }, scen);
  // Enable AZ1 (covers 3..6 NM, 315..45 rel -> captures BACH HO PLATFORM REF @ 4.50 NM & FISHING VESSEL 79 @ 4.22 NM!)
  b = moveToBox(b, "az1", scen);
  b = sendDev(b, { kind: "press", control: "tb_left" }, scen);
  // Advance 4 ticks so manual & AZ1 auto targets stabilize to "tracking"
  b = sendTick(b, 4, scen);

  // Before designating REF target -> fails REF_TARGET_NOT_LOCKED
  const noRef = assessFar2127Lesson("FAR2127-LEARN-04", b);
  assert.equal(noRef.passed, false);
  assert.ok(noRef.reasons.includes("REF_TARGET_NOT_LOCKED"));

  // Locate stationary BACH HO PLATFORM REF (mmsi 574031004) among tracked ARPA targets & right-click it to designate REF!
  const st = b.devices[FAR2127_ID].deviceState;
  const refCand = st.arpaAis.arpaTargets.find(t => t.mmsi === "574031004");
  assert.ok(refCand, "expected AZ1 to auto-acquire stationary BACH HO PLATFORM REF");
  const pos = projectTargetToScreenPx(st, refCand);
  b = sendDev(b, { kind: "touch", control: "trackball", x: pos.x, y: pos.y, phase: "move" }, scen);
  b = sendDev(b, { kind: "press", control: "tb_right" }, scen); // toggles REF (R)!
  // Switch speedSource to REF via spd box (LOG -> BT -> GPS -> REF)
  b = moveToBox(b, "spd", scen);
  b = sendDev(b, { kind: "press", control: "tb_left" }, scen); // BT
  b = sendDev(b, { kind: "press", control: "tb_left" }, scen); // GPS
  b = sendDev(b, { kind: "press", control: "tb_left" }, scen); // REF
  b = sendTick(b, 1, scen);

  const passRes = assessFar2127Lesson("FAR2127-LEARN-04", b);
  assert.equal(passRes.passed, true, `L04 reasons: ${passRes.reasons.join(",")}`);
  assert.equal(passRes.replayVerified, true);

  // Standalone session fails REQUIRES_BRIDGE_SESSION
  const solo = createSession(FAR2127_ADAPTER, scen);
  const soloFail = assessFar2127Lesson("FAR2127-LEARN-04", solo);
  assert.equal(soloFail.passed, false);
  assert.ok(soloFail.reasons.includes("REQUIRES_BRIDGE_SESSION"));
});

test("6. FAR2127-LEARN-05: Static & Dynamic Trial Maneuver (pass & unsafe trial course failure)", () => {
  const scen = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  let b = bootBridgeToTx(scen, { fastArpaAcq: true });
  b = sendDev(b, { kind: "press", control: "range_plus" }, scen); // 12 NM
  // Increase TCPA limit to 20 min via Menu 4.5 (8 steps from 12 -> 20)
  b = openMenuItem(b, 4, 4, scen);
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
  for (let i = 0; i < 8; i++) b = sendDev(b, { kind: "pad", control: "cursor_pad", direction: "up" }, scen);
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
  b = sendDev(b, { kind: "press", control: "menu" }, scen);
  assert.equal(probeFar2127(b.devices[FAR2127_ID].deviceState).menuOpen, false);

  b = sendTick(b, 1, scen);
  b = sendDev(b, { kind: "press", control: "acq" }, scen); // PACIFIC TITAN
  b = sendDev(b, { kind: "press", control: "acq" }, scen); // second vessel
  b = sendTick(b, 3, scen);

  // Press f4 (TRIAL_TOGGLE): OFF -> STATIC -> DYNAMIC
  b = sendDev(b, { kind: "press", control: "f4" }, scen); // STATIC (course 000 still dangerous!)
  b = sendDev(b, { kind: "press", control: "f4" }, scen); // DYNAMIC (course 000 still dangerous!)
  const unsafeRes = assessFar2127Lesson("FAR2127-LEARN-05", b);
  assert.equal(unsafeRes.passed, false);
  assert.ok(unsafeRes.reasons.includes("TRIAL_MANEUVER_STILL_DANGEROUS"));

  // Alter Trial Course to starboard 090 deg via trial box wheel (18 steps * 5 deg = 90 deg; clears all vessels beyond 2.0 NM CPA)
  b = moveToBox(b, "trial", scen);
  for (let i = 0; i < 18; i++) {
    b = sendDev(b, { kind: "rotate", control: "tb_wheel", steps: 1 }, scen);
  }
  const passRes = assessFar2127Lesson("FAR2127-LEARN-05", b);
  assert.equal(passRes.passed, true, `L05 reasons: ${passRes.reasons.join(",")}`);
  assert.equal(passRes.replayVerified, true);
});

test("7. FAR2127-LEARN-06: AIS Targets, Fusion, Target List & Guard Zones (pass & unacked alarm fail)", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let b = bootBridgeToTx(scen, { fastArpaAcq: true });
  b = sendTick(b, 1, scen);

  // Acquire several vessels manually so AIS-equipped vessels (e.g. MEKONG BARGE 08 / VUNG TAU TANKER) fuse!
  for (let i = 0; i < 5; i++) b = sendDev(b, { kind: "press", control: "acq" }, scen);
  b = sendTick(b, 3, scen);

  // Activate an AIS target via target_data (cycle until AIS target activated, or right-click AIS box)
  const st = b.devices[FAR2127_ID].deviceState;
  const aisTarget = st.arpaAis.ais.targets[0];
  assert.ok(aisTarget, "expected AIS targets on coastal fairway");
  const aisPos = projectTargetToScreenPx(st, aisTarget);
  b = sendDev(b, { kind: "touch", control: "trackball", x: aisPos.x, y: aisPos.y, phase: "move" }, scen);
  b = sendDev(b, { kind: "press", control: "target_data" }, scen);

  // Enable TT/AIS [FUSION] via ais box right-click
  b = moveToBox(b, "ais", scen);
  b = sendDev(b, { kind: "press", control: "tb_right" }, scen);
  // Arm GUARD 1 = IN via guard1 box left-click
  b = moveToBox(b, "guard1", scen);
  b = sendDev(b, { kind: "press", control: "tb_left" }, scen);
  // Open Target List (default sorted by CPA)
  b = sendDev(b, { kind: "press", control: "target_list" }, scen);
  b = sendTick(b, 1, scen);

  // Before ALARM ACK -> fails ALARM_NOT_ACKNOWLEDGED!
  const beforeAck = assessFar2127Lesson("FAR2127-LEARN-06", b);
  assert.equal(beforeAck.passed, false);
  assert.ok(beforeAck.reasons.includes("ALARM_NOT_ACKNOWLEDGED"));

  // Acknowledge all active alarms via ALARM ACK
  for (let i = 0; i < 6; i++) {
    if (!probeFar2127(b.devices[FAR2127_ID].deviceState).buzzerActive) break;
    b = sendDev(b, { kind: "press", control: "alarm_ack" }, scen);
  }
  const passRes = assessFar2127Lesson("FAR2127-LEARN-06", b);
  assert.equal(passRes.passed, true, `L06 reasons: ${passRes.reasons.join(",")}`);
  assert.equal(passRes.replayVerified, true);
});

test("8. FAR2127-LEARN-07: SAR SART Mode, PM-31 & Sensor Faults (pass & missing PM-31 fail)", () => {
  const scen = FAR2127_SAR_SART_FAULTS_SCENARIO;
  let b = bootBridgeToTx(scen);
  b = sendTick(b, 1, scen);

  // Enable SART via Menu 1.8
  b = openMenuItem(b, 1, 7, scen);
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
  b = sendDev(b, { kind: "pad", control: "cursor_pad", direction: "up" }, scen);
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
  b = sendDev(b, { kind: "press", control: "menu" }, scen);
  assert.equal(probeFar2127(b.devices[FAR2127_ID].deviceState).menuOpen, false);
  b = sendTick(b, 1, scen);

  // Without PM-31 -> fails PM31_NOT_VERIFIED
  const noPm = assessFar2127Lesson("FAR2127-LEARN-07", b);
  assert.equal(noPm.passed, false);
  assert.ok(noPm.reasons.includes("PM31_NOT_VERIFIED"));

  // Enable PM-31 via Menu 9.1
  b = openMenuItem(b, 9, 0, scen);
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
  b = sendDev(b, { kind: "pad", control: "cursor_pad", direction: "up" }, scen);
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);
  b = sendDev(b, { kind: "press", control: "menu" }, scen);
  assert.equal(probeFar2127(b.devices[FAR2127_ID].deviceState).menuOpen, false);
  b = sendTick(b, 1, scen);

  // Acknowledge any active alarms
  for (let i = 0; i < 4; i++) {
    if (!probeFar2127(b.devices[FAR2127_ID].deviceState).buzzerActive) break;
    b = sendDev(b, { kind: "press", control: "alarm_ack" }, scen);
  }
  const passRes = assessFar2127Lesson("FAR2127-LEARN-07", b);
  assert.equal(passRes.passed, true, `L07 reasons: ${passRes.reasons.join(",")}`);
  assert.equal(passRes.replayVerified, true);
});

test("9. FAR2127-LEARN-08: Watch/Anchor Alarm, Trails, RCU-015 & 3-Device Bridge Sync (pass, MISSING_BRIDGE_ADAPTERS & fail modes)", () => {
  const scen = FAR2127_BRIDGE_SYNC_SCENARIO;
  let b = bootBridgeToTx(scen, { adapters: THREE_ADAPTERS });

  // Interleave foreign FCV-588 & MDC-2060 inputs to prove zero interference with FAR-2127 grading!
  b = dispatchBridgeInput(b, THREE_ADAPTERS, FCV588_ADAPTER.id, { kind: "down", control: "power" }, scen);
  b = dispatchBridgeInput(b, THREE_ADAPTERS, FCV588_ADAPTER.id, { kind: "up", control: "power", durationMs: 200 }, scen);
  b = dispatchBridgeInput(b, THREE_ADAPTERS, MDC2060_ADAPTER.id, { kind: "training-fixture", fixture: "skipPreheat", enabled: true }, scen);
  b = dispatchBridgeInput(b, THREE_ADAPTERS, MDC2060_ADAPTER.id, { kind: "down", control: "power" }, scen);
  b = dispatchBridgeInput(b, THREE_ADAPTERS, MDC2060_ADAPTER.id, { kind: "up", control: "power", durationMs: 200 }, scen);

  // Configure Watch Alarm ON (6m) via watch box
  b = moveToBox(b, "watch", scen, THREE_ADAPTERS);
  b = sendDev(b, { kind: "press", control: "tb_left" }, scen, THREE_ADAPTERS);
  // Configure Anchor Watch ON via Menu 3.12
  b = openMenuItem(b, 3, 11, scen, THREE_ADAPTERS);
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen, THREE_ADAPTERS);
  b = sendDev(b, { kind: "pad", control: "cursor_pad", direction: "up" }, scen, THREE_ADAPTERS);
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen, THREE_ADAPTERS);
  b = sendDev(b, { kind: "press", control: "menu" }, scen, THREE_ADAPTERS);
  assert.equal(probeFar2127(b.devices[FAR2127_ID].deviceState).menuOpen, false);
  // Enable TRUE trails via trail_mode box
  b = moveToBox(b, "trail_mode", scen, THREE_ADAPTERS);
  b = sendDev(b, { kind: "press", control: "tb_left" }, scen, THREE_ADAPTERS);
  // Switch to RCU-015
  b = sendDev(b, { kind: "press", control: "rcu_switch" }, scen, THREE_ADAPTERS);
  // Advance shared bridge clock
  b = sendTick(b, 4, scen, THREE_ADAPTERS);

  // Strict isolation check: omitting options.adapters on multi-device bridge fails closed with MISSING_BRIDGE_ADAPTERS!
  const missingAdapters = assessFar2127Lesson("FAR2127-LEARN-08", b);
  assert.equal(missingAdapters.passed, false);
  assert.ok(missingAdapters.reasons.includes("MISSING_BRIDGE_ADAPTERS"));

  // Passing options.adapters + requireMultiDevice passes cleanly!
  const passRes = assessFar2127Lesson("FAR2127-LEARN-08", b, {
    adapters: THREE_ADAPTERS,
    requireMultiDevice: true,
  });
  assert.equal(passRes.passed, true, `L08 reasons: ${passRes.reasons.join(",")}`);
  assert.equal(passRes.replayVerified, true);
});

test("10. Security, startSeq/startSessionHash boundaries, carryover anti-cheat, restore-settings cheat, Proxies & custom scenario", () => {
  const scen = FAR2127_CLUTTER_HARBOR_SCENARIO;

  // Carryover anti-cheat: complete L02 BEFORE startSeq, then do nothing -> MUST FAIL!
  let b = bootBridgeToTx(scen);
  b = sendDev(b, { kind: "analog", control: "gain", value: 65 }, scen);
  b = sendDev(b, { kind: "analog", control: "ac_sea", value: 45 }, scen);
  b = sendDev(b, { kind: "analog", control: "ac_rain", value: 30 }, scen);
  b = moveToBox(b, "picture", scen);
  b = sendDev(b, { kind: "press", control: "tb_left" }, scen);

  const boundarySeq = b.history.length;
  const boundaryHash = bridgeSessionHash(b);
  const carryoverFail = assessFar2127Lesson("FAR2127-LEARN-02", b, {
    startSeq: boundarySeq,
    startSessionHash: boundaryHash,
  });
  assert.equal(carryoverFail.passed, false);
  assert.ok(carryoverFail.reasons.includes("NO_IN_ATTEMPT_DSP_CHANGE"));

  // Perform a genuine DSP edit AFTER startSeq -> passes!
  const bAfter = sendDev(b, { kind: "analog", control: "gain", value: 62 }, scen);
  const afterPass = assessFar2127Lesson("FAR2127-LEARN-02", bAfter, {
    startSeq: boundarySeq,
    startSessionHash: boundaryHash,
  });
  assert.equal(afterPass.passed, true);
  assert.equal(afterPass.replayVerified, true);

  // Missing or wrong startSessionHash fails closed
  const noHash = assessFar2127Lesson("FAR2127-LEARN-02", bAfter, { startSeq: boundarySeq });
  assert.equal(noHash.passed, false);
  assert.ok(noHash.reasons.includes("INVALID_LESSON_BOUNDARY"));

  const badHash = assessFar2127Lesson("FAR2127-LEARN-02", bAfter, {
    startSeq: boundarySeq,
    startSessionHash: "f0-fnv1a32-deadbeef",
  });
  assert.equal(badHash.passed, false);
  assert.ok(badHash.reasons.includes("LESSON_BOUNDARY_MISMATCH"));

  // startSeq: -0 normalized to 0
  const negZero = assessFar2127Lesson("FAR2127-LEARN-02", bAfter, { startSeq: -0 });
  assert.equal(Object.is(negZero.startSeq, -0), false);
  assert.equal(negZero.passed, true);

  // restore-settings cheat inside graded window -> WRONG_TRAINING_CONTEXT
  let sCheat = createSession(FAR2127_ADAPTER, scen);
  sCheat = dispatch(sCheat, FAR2127_ADAPTER, { kind: "restore-settings", settings: { gain: 65, acSea: 45, acRain: 30, picturePreset: "PICTURE 2" } }, scen);
  sCheat = dispatch(sCheat, FAR2127_ADAPTER, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, scen);
  sCheat = dispatch(sCheat, FAR2127_ADAPTER, { kind: "down", control: "power" }, scen);
  sCheat = dispatch(sCheat, FAR2127_ADAPTER, { kind: "up", control: "power", durationMs: 200 }, scen);
  sCheat = dispatch(sCheat, FAR2127_ADAPTER, { kind: "press", control: "stby_tx" }, scen);
  const cheatRes = assessFar2127Lesson("FAR2127-LEARN-02", sCheat);
  assert.equal(cheatRes.passed, false);
  assert.ok(cheatRes.reasons.includes("WRONG_TRAINING_CONTEXT"));

  // Tampered deviceState -> REPLAY_STATE_MISMATCH
  const tampered = {
    ...bAfter,
    devices: {
      ...bAfter.devices,
      [FAR2127_ID]: {
        ...bAfter.devices[FAR2127_ID],
        deviceState: {
          ...bAfter.devices[FAR2127_ID].deviceState,
          rangeNm: 48,
        },
      },
    },
  };
  const tamperRes = assessFar2127Lesson("FAR2127-LEARN-02", tampered);
  assert.equal(tamperRes.passed, false);
  assert.equal(tamperRes.replayVerified, false);
  assert.ok(tamperRes.reasons.includes("REPLAY_STATE_MISMATCH"));

  // Custom scenario via createCustomFar2127Scenario + options.scenario
  const customScen = createCustomFar2127Scenario(FAR2127_CLUTTER_HARBOR_SCENARIO, { seaState: 5 });
  let bCust = bootBridgeToTx(customScen);
  bCust = sendDev(bCust, { kind: "analog", control: "gain", value: 60 }, customScen);
  bCust = sendDev(bCust, { kind: "analog", control: "ac_sea", value: 50 }, customScen);
  bCust = sendDev(bCust, { kind: "analog", control: "ac_rain", value: 35 }, customScen);
  bCust = moveToBox(bCust, "picture", customScen);
  bCust = sendDev(bCust, { kind: "press", control: "tb_left" }, customScen);
  const custRes = assessFar2127Lesson("FAR2127-LEARN-02", bCust, { scenario: customScen });
  assert.equal(custRes.passed, true);
  assert.equal(custRes.replayVerified, true);

  // Hostile / revoked Proxies & malformed inputs NEVER throw!
  const { proxy: revoked, revoke } = Proxy.revocable({}, {});
  revoke();
  const hostile = new Proxy({}, {
    get() { throw new Error("boom"); },
    getPrototypeOf() { throw new Error("boom"); },
  });
  for (const bad of [null, undefined, {}, { events: [], deviceState: {} }, revoked, hostile]) {
    const res = assessFar2127Lesson("FAR2127-LEARN-01", bad);
    assert.equal(res.passed, false);
    assert.equal(res.replayVerified, false);
  }
  const badOpts = assessFar2127Lesson("FAR2127-LEARN-02", bAfter, hostile);
  assert.equal(badOpts.passed, false);
  assert.ok(badOpts.reasons.includes("INVALID_LESSON_BOUNDARY"));
});

test("11. Iteration 2 Anti-Cheat & Security Matrix (B1-B7: adapters Proxy, Object.prototype, forged probes, L01/L05/L06/L07 regressions)", () => {
  // (B1) Hostile/revoked options.adapters Proxy on multi-device bridge NEVER throws!
  const bSync = bootBridgeToTx(FAR2127_BRIDGE_SYNC_SCENARIO, { adapters: THREE_ADAPTERS });
  const { proxy: revokedAdapters, revoke: revokeAdapters } = Proxy.revocable([], {});
  revokeAdapters();
  const hostileAdapterElem = new Proxy({ id: FAR2127_ID }, {
    get() { throw new Error("adapter-boom"); },
  });
  for (const badAdapters of [revokedAdapters, [hostileAdapterElem]]) {
    const r = assessFar2127Lesson("FAR2127-LEARN-08", bSync, { adapters: badAdapters });
    assert.equal(r.passed, false);
    assert.ok(r.reasons.includes("MISSING_BRIDGE_ADAPTERS"));
  }

  // (B2) Object.prototype pollution immunity across probe-only & session grading!
  try {
    Object.prototype.rangeNm = 3;
    Object.prototype.pulseLength = "M2";
    Object.prototype.effectivePresentationMode = "NU";
    Object.prototype.menuOpen = false;
    Object.prototype.gain = 60;
    Object.prototype.acSea = 40;
    Object.prototype.acRain = 30;
    Object.prototype.ir = "2";
    Object.prototype.picturePreset = "PICTURE 2";
    Object.prototype.startSeq = 9999;
    Object.prototype.requireMultiDevice = true;

    const bareProbe = { powerState: "transmit", rangeNm: 3, simTick: 1 };
    const pollutedL01 = assessFar2127Lesson("FAR2127-LEARN-01", bareProbe);
    assert.equal(pollutedL01.passed, false, "polluted Object.prototype must not pass L01 probe");
    const pollutedL02 = assessFar2127Lesson("FAR2127-LEARN-02", bareProbe);
    assert.equal(pollutedL02.passed, false, "polluted Object.prototype must not pass L02 probe");
  } finally {
    delete Object.prototype.rangeNm;
    delete Object.prototype.pulseLength;
    delete Object.prototype.effectivePresentationMode;
    delete Object.prototype.menuOpen;
    delete Object.prototype.gain;
    delete Object.prototype.acSea;
    delete Object.prototype.acRain;
    delete Object.prototype.ir;
    delete Object.prototype.picturePreset;
    delete Object.prototype.startSeq;
    delete Object.prototype.requireMultiDevice;
  }

  // (B3) All 8 forged-probe string-coercion & wildcard-enum exploits fail closed!
  assert.equal(assessFar2127Lesson("FAR2127-LEARN-01", {
    powerState: "transmit", rangeNm: "3", simTick: 1,
    pulseLength: "M1", effectivePresentationMode: "NU", menuOpen: false,
  }).passed, false);
  assert.equal(assessFar2127Lesson("FAR2127-LEARN-02", {
    powerState: "transmit", rangeNm: 6, simTick: 1,
    gain: "60", acSea: "40", acRain: "30", ir: "BOGUS", picturePreset: "BOGUS", es: "BOGUS", eav: "BOGUS",
  }).passed, false);
  assert.equal(assessFar2127Lesson("FAR2127-LEARN-03", {
    powerState: "transmit", rangeNm: 6, simTick: 1,
    ebl1Active: true, vrm1Active: true, eblOffsetActive: true, piActiveSet: "BOGUS", offCenterActive: true,
  }).passed, false);
  assert.equal(assessFar2127Lesson("FAR2127-LEARN-04", {
    powerState: "transmit", rangeNm: 12, simTick: 5,
    arpaCount: "99", arpaTrackingCount: "99", arpaManualCount: "99", arpaAutoCount: "99",
    az1Active: true, refTargetCount: "1", refValid: true, speedSource: "REF", stabilizationMode: "GND STAB",
    targetDataFilledCount: "1",
  }).passed, false);
  assert.equal(assessFar2127Lesson("FAR2127-LEARN-05", {
    powerState: "transmit", rangeNm: 12, simTick: 5,
    arpaTrackingCount: "1", trialMode: "DYNAMIC", trialActive: true, trialAllSafe: true, trialDangerousCount: "0",
  }).passed, false);
  assert.equal(assessFar2127Lesson("FAR2127-LEARN-06", {
    powerState: "transmit", rangeNm: 6, simTick: 5,
    aisDisplayMode: "BOGUS", aisActivatedCount: "1", fusionEnabled: true, fusionPairCount: "1",
    targetListOpen: true, targetListSort: "CPA", guard1Mode: "IN", guard1Triggered: true,
    activeAlarmCount: "1", buzzerActive: false,
  }).passed, false);
  const forgedL07Pm = assessFar2127Lesson("FAR2127-LEARN-07", {
    powerState: "transmit", rangeNm: 12, simTick: 2,
    sartActive: true, sartMode: true, sartDotsRendered: 12, pm31Active: true, pm31ArcLevel: "0.9", buzzerActive: false,
  });
  assert.equal(forgedL07Pm.passed, false);
  assert.ok(forgedL07Pm.reasons.includes("PM31_NOT_VERIFIED"));
  const forgedL07Sart = assessFar2127Lesson("FAR2127-LEARN-07", {
    powerState: "transmit", rangeNm: 12, simTick: 2,
    sartActive: true, sartMode: true, sartDotsRendered: 0, pm31Active: true, pm31ArcLevel: 0.9, buzzerActive: false,
  });
  assert.equal(forgedL07Sart.passed, false);
  assert.ok(forgedL07Sart.reasons.includes("SART_NOT_VERIFIED"));
  assert.equal(assessFar2127Lesson("FAR2127-LEARN-08", {
    powerState: "transmit", rangeNm: 6, simTick: 1,
    watchAlarmEnabled: true, watchDisplayFrozen: false, anchorWatchEnabled: true,
    trailMode: "TRUE", trailTime: "BOGUS", rcuVariant: "RCU-015",
  }).passed, false);

  // (B4) FAR2127-LEARN-01: premature tx_stby right-click, M1 pulse valid, no-pulse-change rejected, gradesStartup with startSeq>0!
  const fw = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  const pBox = FAR2127_SCREEN_BOXES.find(x => x.id === "pulse");
  const txBox = FAR2127_SCREEN_BOXES.find(x => x.id === "tx_stby");

  // Premature tx_stby tb_right during warmup -> ACTION_WHILE_POWERED_OFF
  let sPrem = createSession(FAR2127_ADAPTER, fw);
  sPrem = dispatch(sPrem, FAR2127_ADAPTER, { kind: "training-fixture", fixture: "fastWarmup", enabled: true }, fw);
  sPrem = dispatch(sPrem, FAR2127_ADAPTER, { kind: "down", control: "power" }, fw);
  sPrem = dispatch(sPrem, FAR2127_ADAPTER, { kind: "up", control: "power", durationMs: 200 }, fw);
  sPrem = dispatch(sPrem, FAR2127_ADAPTER, { kind: "touch", control: "trackball", x: txBox.x + 10, y: txBox.y + 10, phase: "move" }, fw);
  sPrem = dispatch(sPrem, FAR2127_ADAPTER, { kind: "press", control: "tb_right" }, fw); // premature!
  sPrem = dispatch(sPrem, FAR2127_ADAPTER, { kind: "tick", steps: 5 }, fw);
  sPrem = dispatch(sPrem, FAR2127_ADAPTER, { kind: "press", control: "stby_tx" }, fw);
  sPrem = dispatch(sPrem, FAR2127_ADAPTER, { kind: "press", control: "range_minus" }, fw);
  sPrem = dispatch(sPrem, FAR2127_ADAPTER, { kind: "touch", control: "trackball", x: pBox.x + 10, y: pBox.y + 10, phase: "move" }, fw);
  sPrem = dispatch(sPrem, FAR2127_ADAPTER, { kind: "press", control: "tb_left" }, fw);
  sPrem = dispatch(sPrem, FAR2127_ADAPTER, { kind: "press", control: "mode" }, fw);
  sPrem = dispatch(sPrem, FAR2127_ADAPTER, { kind: "press", control: "mode" }, fw);
  assert.ok(assessFar2127Lesson("FAR2127-LEARN-01", sPrem).reasons.includes("ACTION_WHILE_POWERED_OFF"));

  // Valid M1 pulse at 3 NM (cycle M2 -> S2 -> M1) passes; NEVER cycling pulse fails PULSE_NOT_VERIFIED!
  let sNoPulse = createSession(FAR2127_ADAPTER, fw);
  sNoPulse = dispatch(sNoPulse, FAR2127_ADAPTER, { kind: "training-fixture", fixture: "fastWarmup", enabled: true }, fw);
  sNoPulse = dispatch(sNoPulse, FAR2127_ADAPTER, { kind: "down", control: "power" }, fw);
  sNoPulse = dispatch(sNoPulse, FAR2127_ADAPTER, { kind: "up", control: "power", durationMs: 200 }, fw);
  sNoPulse = dispatch(sNoPulse, FAR2127_ADAPTER, { kind: "tick", steps: 5 }, fw);
  sNoPulse = dispatch(sNoPulse, FAR2127_ADAPTER, { kind: "press", control: "stby_tx" }, fw);
  sNoPulse = dispatch(sNoPulse, FAR2127_ADAPTER, { kind: "press", control: "range_minus" }, fw); // 3 NM, M2 (untouched!)
  sNoPulse = dispatch(sNoPulse, FAR2127_ADAPTER, { kind: "press", control: "mode" }, fw);
  sNoPulse = dispatch(sNoPulse, FAR2127_ADAPTER, { kind: "press", control: "mode" }, fw); // CU
  assert.equal(assessFar2127Lesson("FAR2127-LEARN-01", sNoPulse).passed, false);
  assert.ok(assessFar2127Lesson("FAR2127-LEARN-01", sNoPulse).reasons.includes("PULSE_NOT_VERIFIED"));

  let sM1 = dispatch(sNoPulse, FAR2127_ADAPTER, { kind: "touch", control: "trackball", x: pBox.x + 10, y: pBox.y + 10, phase: "move" }, fw);
  sM1 = dispatch(sM1, FAR2127_ADAPTER, { kind: "press", control: "tb_left" }, fw); // M3 (valid at 3 NM per spec!)
  assert.equal(probeFar2127(sM1.deviceState).pulseLength, "M3");
  assert.equal(assessFar2127Lesson("FAR2127-LEARN-01", sM1).passed, true, "3 NM M3 pulse must pass L01");
  sM1 = dispatch(sM1, FAR2127_ADAPTER, { kind: "press", control: "tb_left" }, fw); // S2
  sM1 = dispatch(sM1, FAR2127_ADAPTER, { kind: "press", control: "tb_left" }, fw); // M1
  assert.equal(probeFar2127(sM1.deviceState).pulseLength, "M1");
  assert.equal(assessFar2127Lesson("FAR2127-LEARN-01", sM1).passed, true, "3 NM M1 pulse must pass L01");

  // gradesStartup: true honored when startSeq > 0 (pre-booted TX before startSeq fails MISSING_STARTUP_TRANSITION!)
  let sPreTx = createSession(FAR2127_ADAPTER, fw);
  sPreTx = dispatch(sPreTx, FAR2127_ADAPTER, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, fw);
  sPreTx = dispatch(sPreTx, FAR2127_ADAPTER, { kind: "down", control: "power" }, fw);
  sPreTx = dispatch(sPreTx, FAR2127_ADAPTER, { kind: "up", control: "power", durationMs: 200 }, fw);
  sPreTx = dispatch(sPreTx, FAR2127_ADAPTER, { kind: "press", control: "stby_tx" }, fw);
  const preTxSeq = sPreTx.events.length;
  const preTxHash = sessionHash(sPreTx);
  sPreTx = dispatch(sPreTx, FAR2127_ADAPTER, { kind: "press", control: "range_minus" }, fw);
  sPreTx = dispatch(sPreTx, FAR2127_ADAPTER, { kind: "touch", control: "trackball", x: pBox.x + 10, y: pBox.y + 10, phase: "move" }, fw);
  sPreTx = dispatch(sPreTx, FAR2127_ADAPTER, { kind: "press", control: "tb_left" }, fw);
  sPreTx = dispatch(sPreTx, FAR2127_ADAPTER, { kind: "press", control: "mode" }, fw);
  sPreTx = dispatch(sPreTx, FAR2127_ADAPTER, { kind: "press", control: "mode" }, fw);
  const l01PreBoot = assessFar2127Lesson("FAR2127-LEARN-01", sPreTx, { startSeq: preTxSeq, startSessionHash: preTxHash });
  assert.equal(l01PreBoot.passed, false);
  assert.ok(l01PreBoot.reasons.includes("MISSING_STARTUP_TRANSITION"));

  // (B5) FAR2127-LEARN-05: carryover passive tick/ui-tick fails; zero-maneuver fails; skipping STATIC fails!
  const openSea = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  let bL5Zero = bootBridgeToTx(openSea, { fastArpaAcq: true });
  bL5Zero = sendDev(bL5Zero, { kind: "press", control: "range_plus" }, openSea);
  bL5Zero = sendTick(bL5Zero, 1, openSea);
  bL5Zero = sendDev(bL5Zero, { kind: "press", control: "acq" }, openSea);
  bL5Zero = sendTick(bL5Zero, 3, openSea);
  bL5Zero = sendDev(bL5Zero, { kind: "press", control: "f4" }, openSea); // STATIC
  bL5Zero = sendDev(bL5Zero, { kind: "press", control: "f4" }, openSea); // DYNAMIC (no course/speed change!)
  const zeroManeuverRes = assessFar2127Lesson("FAR2127-LEARN-05", bL5Zero);
  assert.equal(zeroManeuverRes.passed, false, "zero-maneuver L05 must fail");
  assert.ok(zeroManeuverRes.reasons.includes("TRIAL_MANEUVER_NOT_ALTERED"));

  // Alter course to 060 deg -> passes!
  let bL5Done = moveToBox(bL5Zero, "trial", openSea);
  for (let i = 0; i < 12; i++) bL5Done = sendDev(bL5Done, { kind: "rotate", control: "tb_wheel", steps: 1 }, openSea);
  assert.equal(assessFar2127Lesson("FAR2127-LEARN-05", bL5Done).passed, true);

  // Carryover after startSeq with passive tick(1) + ui-tick(250) + brill_cycle -> MUST FAIL!
  const l5Seq = bL5Done.history.length;
  const l5Hash = bridgeSessionHash(bL5Done);
  let bL5Carry = sendTick(bL5Done, 1, openSea);
  bL5Carry = sendDev(bL5Carry, { kind: "ui-tick", elapsedMs: 250 }, openSea);
  bL5Carry = sendDev(bL5Carry, { kind: "press", control: "brill_cycle" }, openSea);
  const l5CarryRes = assessFar2127Lesson("FAR2127-LEARN-05", bL5Carry, { startSeq: l5Seq, startSessionHash: l5Hash });
  assert.equal(l5CarryRes.passed, false, "L05 carryover with passive events must fail");
  assert.ok(l5CarryRes.reasons.includes("TRIAL_DYNAMIC_NOT_ACTIVE"));

  // Skipping STATIC (OFF -> DYNAMIC directly via Menu 4.10) -> MUST FAIL TRIAL_DYNAMIC_NOT_ACTIVE!
  let bL5SkipStatic = bootBridgeToTx(openSea, { fastArpaAcq: true });
  bL5SkipStatic = sendDev(bL5SkipStatic, { kind: "press", control: "range_plus" }, openSea);
  bL5SkipStatic = sendTick(bL5SkipStatic, 1, openSea);
  bL5SkipStatic = sendDev(bL5SkipStatic, { kind: "press", control: "acq" }, openSea);
  bL5SkipStatic = sendTick(bL5SkipStatic, 3, openSea);
  bL5SkipStatic = openMenuItem(bL5SkipStatic, 4, 9, openSea); // Menu 4.10 Trial Mode
  bL5SkipStatic = sendDev(bL5SkipStatic, { kind: "press", control: "enter_mark" }, openSea);
  bL5SkipStatic = sendDev(bL5SkipStatic, { kind: "pad", control: "cursor_pad", direction: "down" }, openSea); // OFF -> DYNAMIC
  bL5SkipStatic = sendDev(bL5SkipStatic, { kind: "press", control: "enter_mark" }, openSea);
  bL5SkipStatic = sendDev(bL5SkipStatic, { kind: "press", control: "menu" }, openSea);
  assert.equal(probeFar2127(bL5SkipStatic.devices[FAR2127_ID].deviceState).menuOpen, false);
  bL5SkipStatic = moveToBox(bL5SkipStatic, "trial", openSea);
  for (let i = 0; i < 12; i++) bL5SkipStatic = sendDev(bL5SkipStatic, { kind: "rotate", control: "tb_wheel", steps: 1 }, openSea);
  const skipStaticRes = assessFar2127Lesson("FAR2127-LEARN-05", bL5SkipStatic);
  assert.equal(skipStaticRes.passed, false, "L05 skipping STATIC mode must fail");
  assert.ok(skipStaticRes.reasons.includes("TRIAL_DYNAMIC_NOT_ACTIVE"));

  // (B6) FAR2127-LEARN-06: carryover no-op alarm_ack when buzzer is already silent MUST FAIL!
  let bL6 = bootBridgeToTx(fw, { fastArpaAcq: true });
  bL6 = sendTick(bL6, 1, fw);
  for (let i = 0; i < 5; i++) bL6 = sendDev(bL6, { kind: "press", control: "acq" }, fw);
  bL6 = sendTick(bL6, 3, fw);
  const ais0 = bL6.devices[FAR2127_ID].deviceState.arpaAis.ais.targets[0];
  const ais0Pos = projectTargetToScreenPx(bL6.devices[FAR2127_ID].deviceState, ais0);
  bL6 = sendDev(bL6, { kind: "touch", control: "trackball", x: ais0Pos.x, y: ais0Pos.y, phase: "move" }, fw);
  bL6 = sendDev(bL6, { kind: "press", control: "target_data" }, fw);
  bL6 = moveToBox(bL6, "ais", fw);
  bL6 = sendDev(bL6, { kind: "press", control: "tb_right" }, fw);
  bL6 = moveToBox(bL6, "guard1", fw);
  bL6 = sendDev(bL6, { kind: "press", control: "tb_left" }, fw);
  bL6 = sendDev(bL6, { kind: "press", control: "target_list" }, fw);
  bL6 = sendTick(bL6, 1, fw);
  for (let i = 0; i < 6; i++) {
    if (!probeFar2127(bL6.devices[FAR2127_ID].deviceState).buzzerActive) break;
    bL6 = sendDev(bL6, { kind: "press", control: "alarm_ack" }, fw);
  }
  assert.equal(assessFar2127Lesson("FAR2127-LEARN-06", bL6).passed, true);
  const l6Seq = bL6.history.length;
  const l6Hash = bridgeSessionHash(bL6);
  const bL6Noop = sendDev(bL6, { kind: "press", control: "alarm_ack" }, fw);
  const l6CarryRes = assessFar2127Lesson("FAR2127-LEARN-06", bL6Noop, { startSeq: l6Seq, startSessionHash: l6Hash });
  assert.equal(l6CarryRes.passed, false, "L06 carryover via no-op alarm_ack must fail");
  assert.ok(l6CarryRes.reasons.includes("FUSION_NOT_ASSOCIATED"));
  assert.ok(l6CarryRes.reasons.includes("ALARM_NOT_ACKNOWLEDGED"));

  // (B7) FAR2127-LEARN-07: SART ON in scenario with NO SART beacon (sartDotsRendered === 0) MUST FAIL!
  let bL7NoBeacon = bootBridgeToTx(fw);
  bL7NoBeacon = sendTick(bL7NoBeacon, 1, fw);
  bL7NoBeacon = openMenuItem(bL7NoBeacon, 1, 7, fw); // SART ON
  bL7NoBeacon = sendDev(bL7NoBeacon, { kind: "press", control: "enter_mark" }, fw);
  bL7NoBeacon = sendDev(bL7NoBeacon, { kind: "pad", control: "cursor_pad", direction: "up" }, fw);
  bL7NoBeacon = sendDev(bL7NoBeacon, { kind: "press", control: "enter_mark" }, fw);
  bL7NoBeacon = sendDev(bL7NoBeacon, { kind: "press", control: "menu" }, fw);
  assert.equal(probeFar2127(bL7NoBeacon.devices[FAR2127_ID].deviceState).menuOpen, false);
  bL7NoBeacon = openMenuItem(bL7NoBeacon, 9, 0, fw); // PM-31 ON
  bL7NoBeacon = sendDev(bL7NoBeacon, { kind: "press", control: "enter_mark" }, fw);
  bL7NoBeacon = sendDev(bL7NoBeacon, { kind: "pad", control: "cursor_pad", direction: "up" }, fw);
  bL7NoBeacon = sendDev(bL7NoBeacon, { kind: "press", control: "enter_mark" }, fw);
  bL7NoBeacon = sendDev(bL7NoBeacon, { kind: "press", control: "menu" }, fw);
  assert.equal(probeFar2127(bL7NoBeacon.devices[FAR2127_ID].deviceState).menuOpen, false);
  bL7NoBeacon = sendTick(bL7NoBeacon, 1, fw);
  assert.equal(probeFar2127(bL7NoBeacon.devices[FAR2127_ID].deviceState).sartDotsRendered, 0);
  const l7NoBeaconRes = assessFar2127Lesson("FAR2127-LEARN-07", bL7NoBeacon);
  assert.equal(l7NoBeaconRes.passed, false, "L07 must fail when scenario has no SART beacon");
  assert.ok(l7NoBeaconRes.reasons.includes("SART_NOT_VERIFIED"));
});

test("12. Anti-Cheat & Numeric Bounds Regression Suite (L-REG-1..L-REG-8 + positive counterparts)", () => {
  const fw = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  const openSea = FAR2127_OPEN_SEA_TRIAL_SCENARIO;

  // L-REG-1 (C2-Bug #1): L04 passive-tick AZ1 auto-acq carryover fails; genuine manual acq after startSeq passes
  {
    let b = bootBridgeToTx(openSea, { fastArpaAcq: true });
    b = sendDev(b, { kind: "press", control: "range_plus" }, openSea); // 12 NM
    b = sendTick(b, 1, openSea);
    b = sendDev(b, { kind: "press", control: "acq" }, openSea);
    b = moveToBox(b, "az1", openSea);
    b = sendDev(b, { kind: "press", control: "tb_left" }, openSea);
    b = sendDev(b, { kind: "rotate", control: "tb_wheel", steps: 2 }, openSea); // outerNm = 7.0 NM
    b = sendTick(b, 3, openSea);
    b = moveToBox(b, "target_data_1", openSea);
    b = sendDev(b, { kind: "press", control: "tb_wheel_push" }, openSea); // designate REF
    b = moveToBox(b, "spd", openSea);
    b = sendDev(b, { kind: "press", control: "tb_left" }, openSea); // BT
    b = sendDev(b, { kind: "press", control: "tb_left" }, openSea); // GPS
    b = sendDev(b, { kind: "press", control: "tb_left" }, openSea); // REF
    b = sendTick(b, 1, openSea);
    assert.equal(assessFar2127Lesson("FAR2127-LEARN-04", b, { scenario: openSea }).passed, true);
    const startCount = probeFar2127(b.devices[FAR2127_ID].deviceState).arpaCount;
    assert.equal(startCount, 3);

    const startSeq = b.history.length;
    const startSessionHash = bridgeSessionHash(b);
    const bPassive = sendTick(b, 10, openSea);
    assert.ok(probeFar2127(bPassive.devices[FAR2127_ID].deviceState).arpaCount > startCount);

    const passiveRes = assessFar2127Lesson("FAR2127-LEARN-04", bPassive, {
      startSeq,
      startSessionHash,
      scenario: openSea,
    });
    assert.equal(passiveRes.passed, false, "L04 passive-tick AZ1 auto-acq carryover must fail");
    assert.ok(passiveRes.reasons.includes("INSUFFICIENT_MANUAL_AND_AUTO_ARPA"));

    // Positive counterpart: dispatching one genuine manual acq after startSeq passes cleanly
    const bGenuine = sendDev(bPassive, { kind: "press", control: "acq" }, openSea);
    const genuineRes = assessFar2127Lesson("FAR2127-LEARN-04", bGenuine, {
      startSeq,
      startSessionHash,
      scenario: openSea,
    });
    assert.equal(genuineRes.passed, true, `L04 genuine post-startSeq manual acq must pass, reasons=${genuineRes.reasons.join(",")}`);
  }

  // L-REG-2a & L-REG-2b (C2-Bug #2): L06 zero-alarm_ack guard-off bypass & passive-tick AIS auto-activation carryover fail;
  // authentic alarm-box tb_left / tb_wheel_push / push tb_wheel ack passes, while menuOpen over alarm box does not alias ack!
  {
    const buildL06PreAck = () => {
      let b = bootBridgeToTx(fw, { fastArpaAcq: true });
      b = sendTick(b, 1, fw);
      for (let i = 0; i < 5; i++) b = sendDev(b, { kind: "press", control: "acq" }, fw);
      b = sendTick(b, 3, fw);
      const st = b.devices[FAR2127_ID].deviceState;
      const ais0 = st.arpaAis.ais.targets[0];
      const ais0Pos = projectTargetToScreenPx(st, ais0);
      b = sendDev(b, { kind: "touch", control: "trackball", x: ais0Pos.x, y: ais0Pos.y, phase: "move" }, fw);
      b = sendDev(b, { kind: "press", control: "target_data" }, fw);
      b = moveToBox(b, "ais", fw);
      b = sendDev(b, { kind: "press", control: "tb_right" }, fw);
      b = moveToBox(b, "guard1", fw);
      b = sendDev(b, { kind: "press", control: "tb_left" }, fw);
      b = sendDev(b, { kind: "rotate", control: "tb_wheel", steps: 10 }, fw);
      b = sendDev(b, { kind: "press", control: "target_list" }, fw);
      b = sendTick(b, 1, fw);
      return b;
    };

    let b6 = buildL06PreAck();
    for (let i = 0; i < 6; i++) {
      if (!probeFar2127(b6.devices[FAR2127_ID].deviceState).buzzerActive) break;
      b6 = sendDev(b6, { kind: "press", control: "alarm_ack" }, fw);
    }
    assert.equal(assessFar2127Lesson("FAR2127-LEARN-06", b6).passed, true);
    const l6Seq = b6.history.length;
    const l6Hash = bridgeSessionHash(b6);

    // L-REG-2a: Disabling alarm source (guard2 IN -> OFF) without alarm_ack must fail ALARM_NOT_ACKNOWLEDGED
    let b6a = sendDev(b6, { kind: "press", control: "target_list" }, fw);
    b6a = moveToBox(b6a, "guard2", fw);
    b6a = sendDev(b6a, { kind: "press", control: "tb_left" }, fw); // IN
    b6a = sendDev(b6a, { kind: "rotate", control: "tb_wheel", steps: 10 }, fw);
    b6a = sendTick(b6a, 1, fw);
    assert.equal(probeFar2127(b6a.devices[FAR2127_ID].deviceState).buzzerActive, true);
    b6a = moveToBox(b6a, "guard2", fw);
    b6a = sendDev(b6a, { kind: "press", control: "tb_left" }, fw); // OUT
    b6a = sendDev(b6a, { kind: "press", control: "tb_left" }, fw); // OFF
    b6a = sendTick(b6a, 1, fw);
    assert.equal(probeFar2127(b6a.devices[FAR2127_ID].deviceState).buzzerActive, false);
    b6a = sendDev(b6a, { kind: "press", control: "target_list" }, fw);
    const res6a = assessFar2127Lesson("FAR2127-LEARN-06", b6a, { startSeq: l6Seq, startSessionHash: l6Hash });
    assert.equal(res6a.passed, false, "L06 disabling alarm source without alarm_ack must fail");
    assert.ok(res6a.reasons.includes("ALARM_NOT_ACKNOWLEDGED"));

    // L-REG-2b: Passive-tick AIS auto-activation carryover + alarm_ack (0 AIS/Fusion/Guard/TargetList actions) fails
    let b6b = b6;
    for (let i = 0; i < 6; i++) b6b = sendTick(b6b, 10, fw);
    assert.ok(probeFar2127(b6b.devices[FAR2127_ID].deviceState).aisActivatedCount >= 2);
    for (let i = 0; i < 6; i++) {
      if (!probeFar2127(b6b.devices[FAR2127_ID].deviceState).buzzerActive) break;
      b6b = sendDev(b6b, { kind: "press", control: "alarm_ack" }, fw);
    }
    const res6b = assessFar2127Lesson("FAR2127-LEARN-06", b6b, { startSeq: l6Seq, startSessionHash: l6Hash });
    assert.equal(res6b.passed, false, "L06 passive-tick AIS auto-activation carryover must fail");
    assert.ok(res6b.reasons.includes("FUSION_NOT_ASSOCIATED"));

    // Positive counterparts: authentic alarm box ack via tb_left, tb_wheel_push, and push tb_wheel ALL pass!
    for (const ackInput of [
      { kind: "press", control: "tb_left" },
      { kind: "press", control: "tb_wheel_push" },
      { kind: "push", control: "tb_wheel" },
    ]) {
      let bBoxAck = buildL06PreAck();
      bBoxAck = moveToBox(bBoxAck, "alarm", fw);
      for (let i = 0; i < 6; i++) {
        if (!probeFar2127(bBoxAck.devices[FAR2127_ID].deviceState).buzzerActive) break;
        bBoxAck = sendDev(bBoxAck, ackInput, fw);
      }
      const boxAckRes = assessFar2127Lesson("FAR2127-LEARN-06", bBoxAck);
      assert.equal(boxAckRes.passed, true, `L06 alarm box ack via ${ackInput.kind}:${ackInput.control} must pass, reasons=${boxAckRes.reasons.join(",")}`);
    }

    // Menu open while hovered over alarm box + tb_left must NOT count as sawAlarmAck
    let bMenuOverAlarm = buildL06PreAck();
    bMenuOverAlarm = moveToBox(bMenuOverAlarm, "alarm", fw);
    bMenuOverAlarm = sendDev(bMenuOverAlarm, { kind: "press", control: "menu" }, fw);
    assert.equal(probeFar2127(bMenuOverAlarm.devices[FAR2127_ID].deviceState).menuOpen, true);
    bMenuOverAlarm = sendDev(bMenuOverAlarm, { kind: "press", control: "tb_left" }, fw);
    bMenuOverAlarm = sendDev(bMenuOverAlarm, { kind: "press", control: "menu" }, fw);
    assert.equal(probeFar2127(bMenuOverAlarm.devices[FAR2127_ID].deviceState).menuOpen, false);
    const menuOverRes = assessFar2127Lesson("FAR2127-LEARN-06", bMenuOverAlarm);
    assert.equal(menuOverRes.passed, false);
    assert.ok(menuOverRes.reasons.includes("ALARM_NOT_ACKNOWLEDGED"));
  }

  // L-REG-3 (C2-Bug #3): L05 OFF->STATIC auto-init f4-only carryover fails; genuine trial wheel edit passes
  {
    let b = bootBridgeToTx(openSea, { fastArpaAcq: true });
    b = sendDev(b, { kind: "press", control: "range_plus" }, openSea);
    b = sendTick(b, 1, openSea);
    b = sendDev(b, { kind: "press", control: "acq" }, openSea);
    b = sendTick(b, 3, openSea);
    b = sendDev(b, { kind: "press", control: "f4" }, openSea); // STATIC
    b = sendDev(b, { kind: "press", control: "f4" }, openSea); // DYNAMIC
    b = moveToBox(b, "trial", openSea);
    for (let i = 0; i < 12; i++) b = sendDev(b, { kind: "rotate", control: "tb_wheel", steps: 1 }, openSea); // 60 deg
    b = openMenuItem(b, 4, 11, openSea); // Menu 4.12 Trial Speed
    b = sendDev(b, { kind: "press", control: "enter_mark" }, openSea);
    for (let i = 0; i < 30; i++) b = sendDev(b, { kind: "pad", control: "cursor_pad", direction: "down" }, openSea);
    b = sendDev(b, { kind: "press", control: "enter_mark" }, openSea);
    b = sendDev(b, { kind: "press", control: "menu" }, openSea);
    assert.equal(probeFar2127(b.devices[FAR2127_ID].deviceState).menuOpen, false);
    assert.equal(probeFar2127(b.devices[FAR2127_ID].deviceState).trialSpeedKn, 0);
    assert.equal(probeFar2127(b.devices[FAR2127_ID].deviceState).trialCourseDeg, 60);

    const l5Seq = b.history.length;
    const l5Hash = bridgeSessionHash(b);
    let bF4Only = sendDev(b, { kind: "press", control: "f4" }, openSea); // OFF
    bF4Only = sendDev(bF4Only, { kind: "press", control: "f4" }, openSea); // STATIC (auto-inits trialSpeedKn: 0 -> 14)
    bF4Only = sendDev(bF4Only, { kind: "press", control: "f4" }, openSea); // DYNAMIC
    const f4Res = assessFar2127Lesson("FAR2127-LEARN-05", bF4Only, { startSeq: l5Seq, startSessionHash: l5Hash });
    assert.equal(f4Res.passed, false, "L05 OFF->STATIC auto-init f4-only carryover must fail");
    assert.ok(f4Res.reasons.includes("TRIAL_MANEUVER_NOT_ALTERED"));

    // Positive counterpart: wheeling trial box +1 step in DYNAMIC passes!
    let bWheelEdit = moveToBox(bF4Only, "trial", openSea);
    bWheelEdit = sendDev(bWheelEdit, { kind: "rotate", control: "tb_wheel", steps: 1 }, openSea);
    const wheelRes = assessFar2127Lesson("FAR2127-LEARN-05", bWheelEdit, { startSeq: l5Seq, startSessionHash: l5Hash });
    assert.equal(wheelRes.passed, true, `L05 genuine post-startSeq trial edit must pass, reasons=${wheelRes.reasons.join(",")}`);
  }

  // L-REG-4 (C2-NB1): L01 6 -> 3 -> 1.5 -> 3 NM range-clamp pulse side effect fails; genuine pulse box click passes
  {
    let s = createSession(FAR2127_ADAPTER, fw);
    s = dispatch(s, FAR2127_ADAPTER, { kind: "training-fixture", fixture: "fastWarmup", enabled: true }, fw);
    s = dispatch(s, FAR2127_ADAPTER, { kind: "down", control: "power" }, fw);
    s = dispatch(s, FAR2127_ADAPTER, { kind: "up", control: "power", durationMs: 200 }, fw);
    s = dispatch(s, FAR2127_ADAPTER, { kind: "tick", steps: 5 }, fw);
    s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "stby_tx" }, fw);
    s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "range_minus" }, fw); // 3 NM, M2
    s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "range_minus" }, fw); // 1.5 NM, M2
    s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "range_minus" }, fw); // 0.75 NM, clamps M2 -> M1
    s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "range_plus" }, fw); // 1.5 NM, stays M1
    s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "range_plus" }, fw); // 3 NM, stays M1
    s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "mode" }, fw);
    s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "mode" }, fw);
    s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "mode" }, fw); // NU
    assert.equal(probeFar2127(s.deviceState).rangeNm, 3);
    assert.equal(probeFar2127(s.deviceState).pulseLength, "M1");

    const clampRes = assessFar2127Lesson("FAR2127-LEARN-01", s);
    assert.equal(clampRes.passed, false, "L01 range-clamp pulse side effect must NOT satisfy pulse verification");
    assert.ok(clampRes.reasons.includes("PULSE_NOT_VERIFIED"));

    // Positive counterpart: clicking pulse box at 3 NM passes!
    const pBox = FAR2127_SCREEN_BOXES.find(x => x.id === "pulse");
    let sPulse = dispatch(s, FAR2127_ADAPTER, { kind: "touch", control: "trackball", x: pBox.x + 10, y: pBox.y + 10, phase: "move" }, fw);
    sPulse = dispatch(sPulse, FAR2127_ADAPTER, { kind: "press", control: "tb_left" }, fw);
    assert.equal(assessFar2127Lesson("FAR2127-LEARN-01", sPulse).passed, true);
  }

  // L-REG-5 (C2-NB2): Complete probe-only numeric bounds & consistency matrix across ALL 8 lessons
  {
    const baseProbes = {
      "FAR2127-LEARN-01": {
        powerState: "transmit", rangeNm: 3, simTick: 5,
        pulseLength: "M1", effectivePresentationMode: "NU", menuOpen: false,
      },
      "FAR2127-LEARN-02": {
        powerState: "transmit", rangeNm: 6, simTick: 1,
        gain: 60, acSea: 40, seaAutoMode: "MAN", acRain: 30, rainAutoMode: "MAN",
        ir: "2", picturePreset: "PICTURE 2", es: "1", eav: "1",
      },
      "FAR2127-LEARN-03": {
        powerState: "transmit", rangeNm: 6, simTick: 1,
        ebl1Active: true, vrm1Active: true, eblOffsetActive: true,
        piActiveSet: "PI1", offCenterActive: true,
      },
      "FAR2127-LEARN-04": {
        powerState: "transmit", rangeNm: 12, simTick: 5,
        arpaCount: 3, arpaTrackingCount: 3, arpaManualCount: 1, arpaAutoCount: 2,
        az1Active: true, refTargetCount: 1, refValid: true,
        speedSource: "REF", stabilizationMode: "GND STAB", targetDataFilledCount: 1,
      },
      "FAR2127-LEARN-05": {
        powerState: "transmit", rangeNm: 12, simTick: 5,
        arpaTrackingCount: 2, trialMode: "DYNAMIC", trialActive: true,
        trialAllSafe: true, trialDangerousCount: 0,
        trialCourseDeg: 90, ownshipCogDeg: 0, trialSpeedKn: 14, ownshipSogKn: 14,
      },
      "FAR2127-LEARN-06": {
        powerState: "transmit", rangeNm: 6, simTick: 5,
        aisDisplayMode: "ALL", aisActivatedCount: 1, fusionEnabled: true, fusionPairCount: 1,
        targetListOpen: true, targetListSort: "CPA", guard1Mode: "IN", guard1Triggered: true,
        activeAlarmCount: 2, unackedAlarmCount: 0, buzzerActive: false,
      },
      "FAR2127-LEARN-07": {
        powerState: "transmit", rangeNm: 12, simTick: 2,
        sartActive: true, sartMode: true, sartDotsRendered: 12,
        pm31Active: true, pm31ArcLevel: 0.92, buzzerActive: false, unackedAlarmCount: 0,
      },
      "FAR2127-LEARN-08": {
        powerState: "transmit", rangeNm: 6, simTick: 4,
        watchAlarmEnabled: true, watchDisplayFrozen: false, anchorWatchEnabled: true,
        trailMode: "TRUE", trailTime: "6m", rcuVariant: "RCU-015",
      },
    };

    // Confirm all 8 valid baseline probes pass before mutating individual fields!
    for (const [id, probe] of Object.entries(baseProbes)) {
      const r = assessFar2127Lesson(id, probe);
      assert.equal(r.passed, true, `baseline probe for ${id} must pass, reasons=${r.reasons.join(",")}`);
    }

    // Shared detectInputMode bounds reject across ALL 8 lessons
    for (const [id, probe] of Object.entries(baseProbes)) {
      for (const badPatch of [
        { simTick: -5 },
        { simTick: 1.5 },
        { rangeNm: 0 },
        { rangeNm: -3 },
        { rangeNm: 999 },
        { powerState: "BOGUS" },
      ]) {
        const r = assessFar2127Lesson(id, { ...probe, ...badPatch });
        assert.equal(r.passed, false, `${id} must reject ${JSON.stringify(badPatch)}`);
      }
    }

    // Per-lesson upper/lower/consistency bounds
    const perLessonMutants = [
      ["FAR2127-LEARN-02", { acRain: 999 }, "RAIN_CLUTTER_OUT_OF_RANGE"],
      ["FAR2127-LEARN-02", { acRain: 100.1 }, "RAIN_CLUTTER_OUT_OF_RANGE"],
      ["FAR2127-LEARN-02", { seaAutoMode: "AUTO", acSea: 999 }, null],
      ["FAR2127-LEARN-02", { rainAutoMode: "AUTO", acRain: 999 }, null],
      ["FAR2127-LEARN-02", { seaAutoMode: "BOGUS", acSea: 45 }, null],
      ["FAR2127-LEARN-03", { offCenterActive: true, zoomActive: true }, "OFF_CENTER_AND_ZOOM_OFF"],
      ["FAR2127-LEARN-04", { arpaCount: 2, arpaTrackingCount: 2, arpaManualCount: 1, arpaAutoCount: 1, refTargetCount: 5 }, "REF_TARGET_NOT_LOCKED"],
      ["FAR2127-LEARN-04", { arpaCount: 101, arpaAutoCount: 100 }, "INSUFFICIENT_MANUAL_AND_AUTO_ARPA"],
      ["FAR2127-LEARN-04", { arpaCount: 2.5 }, "INSUFFICIENT_MANUAL_AND_AUTO_ARPA"],
      ["FAR2127-LEARN-04", { arpaCount: 3, arpaTrackingCount: 4 }, "INSUFFICIENT_MANUAL_AND_AUTO_ARPA"],
      ["FAR2127-LEARN-04", { arpaCount: 3, arpaManualCount: 2, arpaAutoCount: 2 }, "INSUFFICIENT_MANUAL_AND_AUTO_ARPA"],
      ["FAR2127-LEARN-04", { refTargetCount: 6 }, "REF_TARGET_NOT_LOCKED"],
      ["FAR2127-LEARN-04", { targetDataFilledCount: 4 }, "TARGET_DATA_SLOT_EMPTY"],
      ["FAR2127-LEARN-05", { arpaTrackingCount: 101 }, "NO_STABILIZED_ARPA_TARGET"],
      ["FAR2127-LEARN-05", { trialCourseDeg: 999 }, "TRIAL_MANEUVER_NOT_ALTERED"],
      ["FAR2127-LEARN-05", { trialSpeedKn: 999 }, "TRIAL_MANEUVER_NOT_ALTERED"],
      ["FAR2127-LEARN-05", { trialCourseDeg: 0, ownshipCogDeg: 0, trialSpeedKn: 14, ownshipSogKn: 14 }, "TRIAL_MANEUVER_NOT_ALTERED"],
      ["FAR2127-LEARN-06", { aisActivatedCount: 1001 }, "AIS_TARGET_NOT_ACTIVATED"],
      ["FAR2127-LEARN-06", { fusionPairCount: 101 }, "FUSION_NOT_ASSOCIATED"],
      ["FAR2127-LEARN-06", { activeAlarmCount: 22 }, "ALARM_NOT_ACKNOWLEDGED"],
      ["FAR2127-LEARN-06", { activeAlarmCount: 1.5 }, "ALARM_NOT_ACKNOWLEDGED"],
      ["FAR2127-LEARN-06", { buzzerActive: false, unackedAlarmCount: 1 }, "ALARM_NOT_ACKNOWLEDGED"],
      ["FAR2127-LEARN-07", { pm31ArcLevel: 999 }, "PM31_NOT_VERIFIED"],
      ["FAR2127-LEARN-07", { pm31ArcLevel: 1.01 }, "PM31_NOT_VERIFIED"],
      ["FAR2127-LEARN-07", { sartDotsRendered: 13 }, "SART_NOT_VERIFIED"],
      ["FAR2127-LEARN-07", { sartDotsRendered: 999 }, "SART_NOT_VERIFIED"],
      ["FAR2127-LEARN-07", { sartDotsRendered: 0.5 }, "SART_NOT_VERIFIED"],
      ["FAR2127-LEARN-07", { buzzerActive: false, unackedAlarmCount: 1 }, "ALARM_BUZZER_UNACKED"],
      ["FAR2127-LEARN-08", { simTick: 0 }, "BRIDGE_CLOCK_NOT_ADVANCED"],
      ["FAR2127-LEARN-08", { simTick: 1.5 }, null],
      ["FAR2127-LEARN-08", { simTick: -1 }, null],
    ];

    for (const [id, patch, expectedReason] of perLessonMutants) {
      const r = assessFar2127Lesson(id, { ...baseProbes[id], ...patch });
      assert.equal(r.passed, false, `${id} must reject ${JSON.stringify(patch)}`);
      if (expectedReason) {
        assert.ok(r.reasons.includes(expectedReason), `${id} with ${JSON.stringify(patch)} expected ${expectedReason}, got ${r.reasons.join(",")}`);
      }
    }
  }

  // L-REG-6: Factory Reset inside confirm-factory-reset must NOT trip L01 sawPulseChange or L07 sawSartRestored
  {
    let s = createSession(FAR2127_ADAPTER, fw);
    s = dispatch(s, FAR2127_ADAPTER, { kind: "training-fixture", fixture: "fastWarmup", enabled: true }, fw);
    s = dispatch(s, FAR2127_ADAPTER, { kind: "down", control: "power" }, fw);
    s = dispatch(s, FAR2127_ADAPTER, { kind: "up", control: "power", durationMs: 200 }, fw);
    s = dispatch(s, FAR2127_ADAPTER, { kind: "tick", steps: 5 }, fw);
    s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "stby_tx" }, fw);
    s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "range_minus" }, fw); // 3 NM
    s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "range_minus" }, fw); // 1.5 NM
    s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "range_minus" }, fw); // 0.75 NM -> clamps M2 -> M1
    s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "range_plus" }, fw); // 1.5 NM (M1)
    s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "range_plus" }, fw); // 3 NM (M1)
    s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "range_plus" }, fw); // 6 NM (M1)
    // Open Menu 9.7 Factory Reset -> YES (resets M1 -> M2 while range stays 6 NM!)
    s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "menu" }, fw);
    s = dispatch(s, FAR2127_ADAPTER, { kind: "keypad", control: "keypad", key: "9" }, fw);
    for (let i = 0; i < 6; i++) s = dispatch(s, FAR2127_ADAPTER, { kind: "pad", control: "cursor_pad", direction: "down" }, fw);
    s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "enter_mark" }, fw);
    assert.equal(probeFar2127(s.deviceState).selfTestMode, "confirm-factory-reset");
    s = dispatch(s, FAR2127_ADAPTER, { kind: "pad", control: "cursor_pad", direction: "right" }, fw);
    s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "enter_mark" }, fw);
    assert.equal(probeFar2127(s.deviceState).pulseLength, "M2");
    s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "range_minus" }, fw); // 3 NM
    s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "mode" }, fw);
    s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "mode" }, fw);
    s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "mode" }, fw); // NU
    const frPulseRes = assessFar2127Lesson("FAR2127-LEARN-01", s);
    assert.equal(frPulseRes.passed, false, "L01 Factory Reset pulse reset must NOT satisfy sawPulseChange");
    assert.ok(frPulseRes.reasons.includes("PULSE_NOT_VERIFIED"));

    // L07 Factory Reset while SART ON must NOT satisfy sawSartRestored
    const sar = FAR2127_SAR_SART_FAULTS_SCENARIO;
    let bFrSart = bootBridgeToTx(sar);
    bFrSart = sendTick(bFrSart, 1, sar);
    bFrSart = openMenuItem(bFrSart, 1, 7, sar); // SART ON
    bFrSart = sendDev(bFrSart, { kind: "press", control: "enter_mark" }, sar);
    bFrSart = sendDev(bFrSart, { kind: "pad", control: "cursor_pad", direction: "up" }, sar);
    bFrSart = sendDev(bFrSart, { kind: "press", control: "enter_mark" }, sar);
    bFrSart = sendDev(bFrSart, { kind: "press", control: "menu" }, sar);
    assert.equal(probeFar2127(bFrSart.devices[FAR2127_ID].deviceState).menuOpen, false);
    bFrSart = sendTick(bFrSart, 1, sar);
    // Factory reset clears sartMode back to false without operator Menu 1.8 OFF
    bFrSart = openMenuItem(bFrSart, 9, 6, sar);
    bFrSart = sendDev(bFrSart, { kind: "press", control: "enter_mark" }, sar);
    bFrSart = sendDev(bFrSart, { kind: "pad", control: "cursor_pad", direction: "right" }, sar);
    bFrSart = sendDev(bFrSart, { kind: "press", control: "enter_mark" }, sar);
    assert.equal(probeFar2127(bFrSart.devices[FAR2127_ID].deviceState).sartMode, false);
    bFrSart = openMenuItem(bFrSart, 9, 0, sar); // PM-31 ON
    bFrSart = sendDev(bFrSart, { kind: "press", control: "enter_mark" }, sar);
    bFrSart = sendDev(bFrSart, { kind: "pad", control: "cursor_pad", direction: "up" }, sar);
    bFrSart = sendDev(bFrSart, { kind: "press", control: "enter_mark" }, sar);
    bFrSart = sendDev(bFrSart, { kind: "press", control: "menu" }, sar);
    assert.equal(probeFar2127(bFrSart.devices[FAR2127_ID].deviceState).menuOpen, false);
    bFrSart = sendTick(bFrSart, 1, sar);
    for (let i = 0; i < 4; i++) {
      if (!probeFar2127(bFrSart.devices[FAR2127_ID].deviceState).buzzerActive) break;
      bFrSart = sendDev(bFrSart, { kind: "press", control: "alarm_ack" }, sar);
    }
    const frSartRes = assessFar2127Lesson("FAR2127-LEARN-07", bFrSart);
    assert.equal(frSartRes.passed, false, "L07 Factory Reset clearing SART must NOT satisfy sawSartRestored");
    assert.ok(frSartRes.reasons.includes("SART_NOT_VERIFIED"));
  }

  // L-REG-7: L07 0-tick SART ON -> OFF toggle on SAR scenario must fail; 1-tick sweep in SART mode passes!
  {
    const sar = FAR2127_SAR_SART_FAULTS_SCENARIO;
    let bZeroTick = bootBridgeToTx(sar);
    bZeroTick = sendTick(bZeroTick, 1, sar);
    // SART ON via Menu 1.8
    bZeroTick = openMenuItem(bZeroTick, 1, 7, sar);
    bZeroTick = sendDev(bZeroTick, { kind: "press", control: "enter_mark" }, sar);
    bZeroTick = sendDev(bZeroTick, { kind: "pad", control: "cursor_pad", direction: "up" }, sar);
    bZeroTick = sendDev(bZeroTick, { kind: "press", control: "enter_mark" }, sar);
    // Immediately SART OFF with ZERO ticks in SART mode!
    bZeroTick = sendDev(bZeroTick, { kind: "press", control: "enter_mark" }, sar);
    bZeroTick = sendDev(bZeroTick, { kind: "pad", control: "cursor_pad", direction: "down" }, sar);
    bZeroTick = sendDev(bZeroTick, { kind: "press", control: "enter_mark" }, sar);
    bZeroTick = sendDev(bZeroTick, { kind: "press", control: "menu" }, sar);
    assert.equal(probeFar2127(bZeroTick.devices[FAR2127_ID].deviceState).menuOpen, false);
    // Enable PM-31 ON + tick + ack
    bZeroTick = openMenuItem(bZeroTick, 9, 0, sar);
    bZeroTick = sendDev(bZeroTick, { kind: "press", control: "enter_mark" }, sar);
    bZeroTick = sendDev(bZeroTick, { kind: "pad", control: "cursor_pad", direction: "up" }, sar);
    bZeroTick = sendDev(bZeroTick, { kind: "press", control: "enter_mark" }, sar);
    bZeroTick = sendDev(bZeroTick, { kind: "press", control: "menu" }, sar);
    assert.equal(probeFar2127(bZeroTick.devices[FAR2127_ID].deviceState).menuOpen, false);
    bZeroTick = sendTick(bZeroTick, 1, sar);
    for (let i = 0; i < 4; i++) {
      if (!probeFar2127(bZeroTick.devices[FAR2127_ID].deviceState).buzzerActive) break;
      bZeroTick = sendDev(bZeroTick, { kind: "press", control: "alarm_ack" }, sar);
    }
    const zeroTickRes = assessFar2127Lesson("FAR2127-LEARN-07", bZeroTick);
    assert.equal(zeroTickRes.passed, false, "L07 0-tick SART ON->OFF without radar sweep must fail SART_NOT_VERIFIED");
    assert.ok(zeroTickRes.reasons.includes("SART_NOT_VERIFIED"));

    // Positive counterpart: SART ON -> tick(1) -> SART OFF -> PM-31 ON -> tick(1) -> ack passes!
    let bOneTick = bootBridgeToTx(sar);
    bOneTick = sendTick(bOneTick, 1, sar);
    bOneTick = openMenuItem(bOneTick, 1, 7, sar);
    bOneTick = sendDev(bOneTick, { kind: "press", control: "enter_mark" }, sar);
    bOneTick = sendDev(bOneTick, { kind: "pad", control: "cursor_pad", direction: "up" }, sar);
    bOneTick = sendDev(bOneTick, { kind: "press", control: "enter_mark" }, sar);
    bOneTick = sendTick(bOneTick, 1, sar);
    bOneTick = sendDev(bOneTick, { kind: "press", control: "enter_mark" }, sar);
    bOneTick = sendDev(bOneTick, { kind: "pad", control: "cursor_pad", direction: "down" }, sar);
    bOneTick = sendDev(bOneTick, { kind: "press", control: "enter_mark" }, sar);
    bOneTick = sendDev(bOneTick, { kind: "press", control: "menu" }, sar);
    assert.equal(probeFar2127(bOneTick.devices[FAR2127_ID].deviceState).menuOpen, false);
    bOneTick = openMenuItem(bOneTick, 9, 0, sar);
    bOneTick = sendDev(bOneTick, { kind: "press", control: "enter_mark" }, sar);
    bOneTick = sendDev(bOneTick, { kind: "pad", control: "cursor_pad", direction: "up" }, sar);
    bOneTick = sendDev(bOneTick, { kind: "press", control: "enter_mark" }, sar);
    bOneTick = sendDev(bOneTick, { kind: "press", control: "menu" }, sar);
    assert.equal(probeFar2127(bOneTick.devices[FAR2127_ID].deviceState).menuOpen, false);
    bOneTick = sendTick(bOneTick, 1, sar);
    for (let i = 0; i < 4; i++) {
      if (!probeFar2127(bOneTick.devices[FAR2127_ID].deviceState).buzzerActive) break;
      bOneTick = sendDev(bOneTick, { kind: "press", control: "alarm_ack" }, sar);
    }
    const oneTickRes = assessFar2127Lesson("FAR2127-LEARN-07", bOneTick);
    assert.equal(oneTickRes.passed, true, `L07 with genuine SART sweep + restore must pass, reasons=${oneTickRes.reasons.join(",")}`);
  }
});

test("13. M6-T1 Regressions — sawRestoreCheat Populates Diagnostic Criteria While Enforcing WRONG_TRAINING_CONTEXT Fail-Closed", () => {
  const fw = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let b = bootBridgeToTx(fw);
  b = sendDev(b, { kind: "restore-settings", settings: { gain: 62 } }, fw);
  const resBridge = assessFar2127Lesson("FAR2127-LEARN-01", b);
  assert.equal(resBridge.passed, false);
  assert.ok(resBridge.reasons.includes("WRONG_TRAINING_CONTEXT"));
  assert.ok(Array.isArray(resBridge.criteria) && resBridge.criteria.length >= 4, "Bridge sawRestoreCheat must still populate diagnostic criteria");

  let s = createSession(FAR2127_ADAPTER, fw);
  s = dispatch(s, FAR2127_ADAPTER, { kind: "restore-settings", settings: { gain: 62 } }, fw);
  s = dispatch(s, FAR2127_ADAPTER, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, fw);
  s = dispatch(s, FAR2127_ADAPTER, { kind: "down", control: "power" }, fw);
  s = dispatch(s, FAR2127_ADAPTER, { kind: "up", control: "power", durationMs: 200 }, fw);
  s = dispatch(s, FAR2127_ADAPTER, { kind: "press", control: "stby_tx" }, fw);
  const resSolo = assessFar2127Lesson("FAR2127-LEARN-01", s);
  assert.equal(resSolo.passed, false);
  assert.ok(resSolo.reasons.includes("WRONG_TRAINING_CONTEXT"));
  assert.ok(Array.isArray(resSolo.criteria) && resSolo.criteria.length >= 4, "Standalone sawRestoreCheat must still populate diagnostic criteria");
});

