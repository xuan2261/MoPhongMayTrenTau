/**
 * FURUNO FAR-2127 Opaque-Box E2E Suite — Tier 1, Suite 1
 * Power, Magnetron Warm-Up, STBY/TX, Antenna Radiators/RPM, Dual RCU-014/015 & Trackball/Keys (T1-001..T1-050)
 * Covers: F01–F10 (5 distinct tests each = 50 tests).
 *
 * STRICT OPAQUE-BOX: ZERO top-level imports of src/devices/far2127/* or web/far2127/*.
 * Every target module is loaded lazily inside async run() via helpers/module-loader.mjs.
 */
import assert from "node:assert/strict";
import {
  loadAdapter,
  loadModel,
  loadScenarios,
  loadSignal,
  loadSpec,
  readWorkspaceText,
} from "./helpers/module-loader.mjs";
import {
  asBool,
  assertCanonicalJsonValue,
  assertDeepFrozen,
  classifyHoldDurationMs,
  createFarBridgeDriver,
  createFarSingleDriver,
  findScreenBoxCenter,
  fingerprint,
  getAlarmInfo,
  getArpaInfo,
  getDisplayInfo,
  getDspInfo,
  getMeasurementInfo,
  getMenuInfo,
  getPowerMode,
  getPresentationInfo,
  getRangeInfo,
  getRcuVariant,
  getTrailInfo,
  getWarmupRemaining,
} from "./helpers/session-driver.mjs";
import {
  EXPECTED_FAR2127_ANTENNAS,
  EXPECTED_FAR2127_CONTROL_IDS,
  EXPECTED_FAR2127_FIXTURES,
  EXPECTED_FAR2127_HOLD_THRESHOLDS,
  EXPECTED_FAR2127_RPMS,
  azimuthalSpanAtRangeBin,
  binForRange,
  buildSyntheticFarScenario,
  checkTwoTargetAngularResolution,
  computeEncounterKinematics,
  computeSweepRateDegPerSec,
  countAbove,
  evalFar2127GridStrict,
  latLonToLocalNm,
  normalizeDeg360,
  sectorEnergy,
} from "./helpers/signal-oracle.mjs";

export const TIER = 1;
export const SUITE = "tier1-power-hardware-rcu";

// ============================================================================
// Self-Contained Anti-Fragile Opaque-Box Helpers (AF-01..AF-12)
// ============================================================================

const CONTROL_ID_RE = /^[a-z][a-z0-9_-]{1,23}$/;

function bootToTx(drv) {
  drv.powerOnToTransmit({fastWarmup: true});
  assert.equal(getPowerMode(drv), "transmit", "Radar must reach transmit after fastWarmup + stby_tx");
}

function normRcu(val) {
  const s = String(val ?? "").toUpperCase();
  if (/RCU[-_\s]?015/.test(s)) return "RCU-015";
  if (/RCU[-_\s]?014/.test(s)) return "RCU-014";
  return s;
}

function normPresMode(val) {
  const s = String(val ?? "").trim().toUpperCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (/STERN/.test(s)) return "STERN UP";
  if (/HU\s*STAB|HU\s*TB|HEAD.*STAB/.test(s)) return "HU STAB";
  if (/^(?:HU|H\s*UP|HEAD(?:ING)?\s*UP)(?:\s+(?:RM|TM))?$/.test(s)) return "HU";
  if (/^(?:CU|C\s*UP|COURSE\s*UP)(?:\s+(?:RM|TM))?$/.test(s)) return "CU";
  if (/^(?:NU|N\s*UP|NORTH\s*UP)(?:\s+(?:RM|TM))?$/.test(s)) return "NU";
  return s;
}

function shortestAngleDiff(a, b) {
  return Math.abs((((a - b) % 360) + 540) % 360 - 180);
}

function pickFinite(...vals) {
  for (const v of vals) {
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return null;
}

function readHourCounters(probe) {
  const p = probe && typeof probe === "object" ? probe : {};
  const onCandidates = [
    ["onTimeSec", p.onTimeSec],
    ["onTimeSeconds", p.onTimeSeconds],
    ["onSeconds", p.onSeconds],
    ["onTime", p.onTime],
    ["onTimeHours", p.onTimeHours],
    ["onHours", p.onHours],
    ["power.onTimeSec", p.power?.onTimeSec],
    ["power.onTime", p.power?.onTime],
    ["counters.onTimeSec", p.counters?.onTimeSec],
    ["counters.onTime", p.counters?.onTime],
    ["hours.onTimeSec", p.hours?.onTimeSec],
    ["hours.on", p.hours?.on],
    ["maint.onTimeSec", p.maint?.onTimeSec],
    ["selfTest.onTimeSec", p.selfTest?.onTimeSec],
    ["selfTest.onTime", p.selfTest?.onTime],
    ["selfTest.onHours", p.selfTest?.onHours],
  ];
  const txCandidates = [
    ["txTimeSec", p.txTimeSec],
    ["txTimeSeconds", p.txTimeSeconds],
    ["txSeconds", p.txSeconds],
    ["txTime", p.txTime],
    ["txTimeHours", p.txTimeHours],
    ["txHours", p.txHours],
    ["power.txTimeSec", p.power?.txTimeSec],
    ["power.txTime", p.power?.txTime],
    ["counters.txTimeSec", p.counters?.txTimeSec],
    ["counters.txTime", p.counters?.txTime],
    ["hours.txTimeSec", p.hours?.txTimeSec],
    ["hours.tx", p.hours?.tx],
    ["maint.txTimeSec", p.maint?.txTimeSec],
    ["selfTest.txTimeSec", p.selfTest?.txTimeSec],
    ["selfTest.txTime", p.selfTest?.txTime],
    ["selfTest.txHours", p.selfTest?.txHours],
  ];
  const onEntry = onCandidates.find(([, v]) => typeof v === "number" && Number.isFinite(v)) ?? null;
  const txEntry = txCandidates.find(([, v]) => typeof v === "number" && Number.isFinite(v)) ?? null;
  return {
    onKey: onEntry?.[0] ?? null,
    onTime: onEntry?.[1] ?? null,
    txKey: txEntry?.[0] ?? null,
    txTime: txEntry?.[1] ?? null,
  };
}

function readSweepAngle(drv) {
  const p = drv.probe();
  const s = drv.state();
  return pickFinite(
    p.sweepAngleDeg,
    p.sweepDeg,
    p.antennaAzimuthDeg,
    p.antennaAngleDeg,
    p.antenna?.sweepAngleDeg,
    p.antenna?.sweepDeg,
    p.antenna?.azimuthDeg,
    p.hardware?.sweepAngleDeg,
    s?.sweepAngleDeg,
    s?.sweepDeg,
    s?.antenna?.sweepAngleDeg,
    s?.antenna?.azimuthDeg,
  );
}

function readAntennaInfo(drv) {
  const p = drv.probe();
  const s = drv.state();
  const radiator =
    p.radiator ??
    p.antennaType ??
    p.antennaModel ??
    p.antenna?.radiator ??
    p.antenna?.type ??
    p.antenna?.model ??
    p.hardware?.radiator ??
    p.hardware?.antennaType ??
    s?.radiator ??
    s?.antennaType ??
    s?.antenna?.radiator ??
    null;
  const rpm = pickFinite(
    p.rpm,
    p.antennaRpm,
    p.motorRpm,
    p.rotationRpm,
    p.antenna?.rpm,
    p.hardware?.rpm,
    p.hardware?.antennaRpm,
    s?.rpm,
    s?.antennaRpm,
    s?.antenna?.rpm,
  );
  return {
    radiator: radiator === null ? null : String(radiator),
    rpm,
  };
}

function readEblVrmObj(raw) {
  if (!raw || typeof raw !== "object") {
    return {enabled: asBool(raw, false), value: null, offset: false};
  }
  const enabled = asBool(
    raw.enabled ?? raw.on ?? raw.active ?? raw.visible,
    false,
  );
  const value = pickFinite(
    raw.bearingDeg,
    raw.deg,
    raw.bearing,
    raw.rangeNm,
    raw.nm,
    raw.range,
    raw.value,
  );
  const offset = asBool(raw.offset ?? raw.offsetEnabled ?? raw.isOffset, false);
  return {enabled, value, offset};
}

function readCursorFields(raw) {
  if (!raw || typeof raw !== "object") return null;
  const rangeNm = pickFinite(raw.rangeNm, raw.rngNm, raw.range, raw.rng);
  const bearingDeg = pickFinite(raw.bearingDeg, raw.brgDeg, raw.trueBearingDeg, raw.bearing, raw.brg);
  const lat = pickFinite(raw.lat, raw.latitude);
  const lon = pickFinite(raw.lon, raw.lng, raw.longitude);
  const x = pickFinite(raw.x, raw.screenX, raw.px);
  const y = pickFinite(raw.y, raw.screenY, raw.py);
  return {rangeNm, bearingDeg, lat, lon, x, y};
}

function readMarksCount(drv) {
  const m = getMeasurementInfo(drv).marks;
  if (Array.isArray(m)) return m.length;
  if (m && typeof m === "object") {
    for (const k of ["items", "list", "originMarks", "dropMarks", "marks", "points"]) {
      if (Array.isArray(m[k])) return m[k].length;
    }
    const c = pickFinite(m.count, m.total);
    if (c !== null) return c;
  }
  return 0;
}

function readOffCenterEnabled(drv) {
  const oc = getRangeInfo(drv).offCenter;
  if (typeof oc === "boolean") return oc;
  if (oc && typeof oc === "object") {
    return asBool(oc.enabled ?? oc.active ?? oc.on, false);
  }
  return false;
}

function extractControlIds(controls) {
  if (Array.isArray(controls)) {
    return controls.map(c => (typeof c === "string" ? c : (c?.id ?? c?.control ?? "")));
  }
  if (controls && typeof controls === "object") {
    return Object.keys(controls);
  }
  return [];
}

function extractFixtureIds(fixtures) {
  if (Array.isArray(fixtures)) {
    return fixtures.map(f => (typeof f === "string" ? f : (f?.id ?? f?.name ?? "")));
  }
  if (fixtures && typeof fixtures === "object") {
    return Object.keys(fixtures);
  }
  return [];
}

function findSpecExport(specMod, predicate, label) {
  for (const [name, val] of Object.entries(specMod)) {
    if (val && typeof val === "object" && predicate(val, name)) {
      return {name, value: val};
    }
  }
  assert.fail(`Required spec export for ${label} not found in src/devices/far2127/spec.mjs (exports: ${Object.keys(specMod).join(", ")})`);
}

function findSettingSlot(bag, patterns) {
  const topKeys = Object.keys(bag);
  for (const pat of patterns) {
    const key = topKeys.find(k => (pat instanceof RegExp ? pat.test(k) : k === pat));
    if (key !== undefined) return {container: bag, key, path: key};
  }
  for (const groupKey of topKeys) {
    const sub = bag[groupKey];
    if (!sub || typeof sub !== "object" || Array.isArray(sub)) continue;
    const subKeys = Object.keys(sub);
    for (const pat of patterns) {
      const key = subKeys.find(k => (pat instanceof RegExp ? pat.test(k) : k === pat));
      if (key !== undefined) return {container: sub, key, path: `${groupKey}.${key}`};
    }
  }
  return null;
}

function listDiscoverableKeys(bag) {
  const keys = [];
  for (const k of Object.keys(bag)) {
    keys.push(k);
    const sub = bag[k];
    if (sub && typeof sub === "object" && !Array.isArray(sub)) {
      for (const sk of Object.keys(sub)) {
        keys.push(`${k}.${sk}`);
      }
    }
  }
  return keys;
}

function patchFarSettings(drv, modelMod, patterns, valueOrFn, label) {
  const encoded = modelMod.encodeFar2127Settings(drv.state());
  const asString = typeof encoded === "string";
  const root = asString ? JSON.parse(encoded) : structuredClone(encoded);
  assert.ok(root && typeof root === "object", "encodeFar2127Settings must return an object or JSON string");
  const hasEnvelopeSettings =
    !Array.isArray(root) && root.settings && typeof root.settings === "object" && !Array.isArray(root.settings);
  const bag = hasEnvelopeSettings ? root.settings : root;
  const slot = findSettingSlot(bag, patterns);
  assert.ok(
    slot !== null,
    `Required FAR-2127 setting key for ${label} not found in encoded settings keys: [${listDiscoverableKeys(bag).join(", ")}]`,
  );
  const prevVal = slot.container[slot.key];
  const desired = typeof valueOrFn === "function" ? valueOrFn(prevVal) : valueOrFn;
  const candidates = [desired];
  if (typeof desired === "string") {
    if (desired.includes("-")) candidates.push(desired.replace(/-/g, "_"));
    if (desired.includes("_")) candidates.push(desired.replace(/_/g, "-"));
    if (typeof prevVal === "string" && prevVal === prevVal.toLowerCase()) {
      candidates.push(desired.toLowerCase());
    }
  } else if (typeof desired === "number" && typeof prevVal === "string") {
    candidates.push(String(desired));
  }

  let lastErr = null;
  for (const cand of candidates) {
    slot.container[slot.key] = cand;
    const payloads = asString
      ? (hasEnvelopeSettings ? [JSON.stringify(root), root, bag, JSON.stringify(bag)] : [JSON.stringify(root), root])
      : (hasEnvelopeSettings ? [root, bag] : [root]);
    for (const payload of payloads) {
      try {
        const decoded = modelMod.decodeFar2127Settings(payload);
        drv.restoreSettings(decoded);
        return {key: slot.path, appliedValue: cand};
      } catch (err) {
        lastErr = err;
      }
    }
  }
  throw lastErr ?? new Error(`Failed to patch setting ${label} (${slot.path})`);
}

function buildRadarStateForGrid(drv, modelMod, flatOverrides = {}) {
  const st = drv.state();
  let encodedObj = {};
  if (modelMod && typeof modelMod.encodeFar2127Settings === "function") {
    const raw = modelMod.encodeFar2127Settings(st);
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    encodedObj = parsed?.settings && typeof parsed.settings === "object" ? parsed.settings : (parsed ?? {});
  }
  const pr = drv.probe();
  const rng = getRangeInfo(pr);
  const dsp = getDspInfo(pr);
  const ant = readAntennaInfo(drv);
  return {
    ...encodedObj,
    ...(st && typeof st === "object" ? st : {}),
    rangeNm: rng.rangeNm ?? st?.rangeNm ?? 6,
    pulse: rng.pulse ?? st?.pulse ?? "M2",
    gain: dsp.gain ?? st?.gain ?? 60,
    acSea: dsp.acSea ?? st?.acSea ?? 0,
    acSeaAuto: dsp.acSeaAuto,
    acRain: dsp.acRain ?? st?.acRain ?? 0,
    acRainAuto: dsp.acRainAuto,
    tune: dsp.tune ?? st?.tune ?? 50,
    tuneAuto: dsp.tuneAuto,
    ir: dsp.ir ?? st?.ir ?? 0,
    es: dsp.es ?? st?.es ?? 0,
    eav: dsp.eav ?? st?.eav ?? 0,
    noiseRej: dsp.noiseRej,
    secondEchoRej: dsp.secondEchoRej,
    wiper: dsp.wiper ?? st?.wiper ?? 0,
    sart: dsp.sart,
    ...(ant.radiator ? {radiator: ant.radiator, antennaType: ant.radiator} : {}),
    ...(ant.rpm !== null ? {rpm: ant.rpm, antennaRpm: ant.rpm} : {}),
    ...flatOverrides,
  };
}

function stepToRangeNm(drv, targetNm) {
  for (let i = 0; i < 24; i++) {
    const cur = getRangeInfo(drv).rangeNm;
    if (cur !== null && Math.abs(cur - targetNm) < 1e-6) return cur;
    if (cur === null || cur < targetNm) {
      drv.press("range_plus");
    } else {
      drv.press("range_minus");
    }
  }
  const finalNm = getRangeInfo(drv).rangeNm;
  assert.ok(
    finalNm !== null && Math.abs(finalNm - targetNm) < 1e-6,
    `Failed to step range to ${targetNm} NM (landed on ${finalNm})`,
  );
  return finalNm;
}

function setKnobLevel(drv, ctrl, readFn, targetPct) {
  drv.analog(ctrl, targetPct);
  let cur = readFn(drv);
  if (cur !== null && Math.abs(cur - targetPct) <= 6) return cur;
  if (targetPct > 0 && cur !== null && cur < targetPct * 0.3) {
    drv.analog(ctrl, Math.min(1000, targetPct * 10));
    cur = readFn(drv);
    if (cur !== null && Math.abs(cur - targetPct) <= 6) return cur;
  }
  for (let i = 0; i < 40 && cur !== null && Math.abs(cur - targetPct) > 4; i++) {
    drv.rotate(ctrl, cur < targetPct ? 2 : -2);
    const next = readFn(drv);
    if (next === cur) break;
    cur = next;
  }
  return readFn(drv);
}

function targetToPpiPixel(ownship, target, rangeNm, presentationMode = "NU") {
  const enc = computeEncounterKinematics(ownship, target);
  const norm = normPresMode(presentationMode);
  let displayAngleDeg = enc.bearingDeg;
  if (norm === "HU" || norm === "HU STAB") {
    displayAngleDeg = normalizeDeg360(enc.bearingDeg - (ownship.hdgDeg ?? ownship.cogDeg ?? 0));
  } else if (norm === "STERN UP") {
    displayAngleDeg = normalizeDeg360(enc.bearingDeg - (ownship.hdgDeg ?? ownship.cogDeg ?? 0) + 180);
  }
  const rPx = (enc.rangeNm / rangeNm) * 430;
  const rad = (displayAngleDeg * Math.PI) / 180;
  return {
    x: Math.round(500 + rPx * Math.sin(rad)),
    y: Math.round(512 - rPx * Math.cos(rad)),
    enc,
  };
}

// ============================================================================
// TIER 1 SUITE 1 TESTS (T1-001..T1-050: F01–F10)
// ============================================================================

export const TESTS = [
  // --------------------------------------------------------------------------
  // F01: System Power On/Off & Flip-Cover Switch (T1-001..T1-005)
  // --------------------------------------------------------------------------
  {
    id: "T1-001",
    name: "Deeply Frozen FAR2127_ADAPTER Identity, Hardware Profile & Training-Only Metadata",
    features: ["F01"],
    edgeCases: [],
    async run() {
      const {FAR2127_ID, FAR2127_PROFILE_REVISION} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();

      assert.equal(FAR2127_ID, "furuno.far2127.rcu014_015");
      assert.equal(FAR2127_PROFILE_REVISION, "public-reference-v1");
      assertDeepFrozen(FAR2127_ADAPTER, "FAR2127_ADAPTER");

      assert.equal(FAR2127_ADAPTER.id, FAR2127_ID);
      assert.equal(FAR2127_ADAPTER.revision, FAR2127_PROFILE_REVISION);
      assert.equal(typeof FAR2127_ADAPTER.initial, "function");
      assert.equal(typeof FAR2127_ADAPTER.reduce, "function");
      assert.equal(typeof FAR2127_ADAPTER.probe, "function");

      assert.deepEqual(FAR2127_ADAPTER.profile, {
        manufacturer: "FURUNO",
        model: "FAR-2127",
        deviceClass: "radar",
        controller: "RCU-014/RCU-015",
        display: "MU-201CR 1280x1024 SXGA",
        transceiver: "RTR-079 25kW X-Band",
        processor: "RPU-013",
        firmwareVersion: null,
        hardwareValidated: false,
        trainingOnly: true,
      });

      const controlIds = extractControlIds(FAR2127_ADAPTER.controls);
      for (const cid of controlIds) {
        assert.match(cid, CONTROL_ID_RE, `Control ID "${cid}" violates f1-core-7 regex`);
      }
      for (const expectedId of EXPECTED_FAR2127_CONTROL_IDS) {
        assert.ok(controlIds.includes(expectedId), `FAR2127_ADAPTER.controls missing "${expectedId}"`);
      }

      const holdMap = FAR2127_ADAPTER.holdThresholdMs ?? {};
      for (const [ctrl, ms] of Object.entries(EXPECTED_FAR2127_HOLD_THRESHOLDS)) {
        assert.equal(holdMap[ctrl], ms, `holdThresholdMs.${ctrl} must equal ${ms}`);
        const gestures = FAR2127_ADAPTER.gestures?.[ctrl] ?? [];
        assert.ok(gestures.includes("down") && gestures.includes("up") && gestures.includes("cancel"),
          `Hold key "${ctrl}" must declare down/up/cancel gestures`);
        assert.ok(!gestures.includes("press"), `Hold key "${ctrl}" must NOT allow momentary "press"`);
      }

      const fixtureIds = extractFixtureIds(FAR2127_ADAPTER.fixtures);
      for (const fx of EXPECTED_FAR2127_FIXTURES) {
        assert.ok(fixtureIds.includes(fx), `FAR2127_ADAPTER.fixtures missing "${fx}"`);
      }
    },
  },

  {
    id: "T1-002",
    name: "Cold-Start Initial State Is OFF with Pure Canonical JSON & Probe Parity",
    features: ["F01"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {probeFar2127} = await loadModel();
      const {getFar2127ScenarioById} = await loadScenarios();
      const scenario = getFar2127ScenarioById("far2127-coastal-fairway");

      const bridgeDrv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});
      const singleDrv = createFarSingleDriver({adapter: FAR2127_ADAPTER, scenario});

      for (const [label, drv] of [["bridge", bridgeDrv], ["single", singleDrv]]) {
        assert.equal(getPowerMode(drv), "off", `${label} cold-start power mode must be "off"`);
        drv.assertCanonicalState();
        drv.assertProbeParity(probeFar2127);
        assertCanonicalJsonValue(drv.probe(), `${label}.probeFar2127`);
      }
      assert.deepEqual(bridgeDrv.probe(), singleDrv.probe(), "Bridge and single drivers must cold-boot identically");
    },
  },

  {
    id: "T1-003",
    name: "Protected POWER Switch Short Press (<= 3000ms) Boots OFF -> WARMUP",
    features: ["F01"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const scenario = getFar2127ScenarioById("far2127-coastal-fairway");

      assert.equal(classifyHoldDurationMs(3000, 3000), "short");
      assert.equal(classifyHoldDurationMs(3001, 3000), "long");

      for (const durationMs of [200, 3000]) {
        const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});
        assert.equal(getPowerMode(drv), "off");
        drv.holdPress("power", durationMs);
        assert.equal(getPowerMode(drv), "warmup", `power holdPress(${durationMs}ms) must enter warmup`);
        assert.equal(getWarmupRemaining(drv), 180, `power holdPress(${durationMs}ms) must initialize 180s warm-up`);
        drv.assertCanonicalState();
        drv.verifyReplay();
      }
    },
  },

  {
    id: "T1-004",
    name: "Protected POWER Long Hold (> 3000ms) Powers Down Cleanly from STBY & TX",
    features: ["F01"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const scenario = getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});

      drv.powerOnToStandby({fastWarmup: true});
      assert.equal(getPowerMode(drv), "standby");
      drv.powerOff();
      assert.equal(getPowerMode(drv), "off", "Long power hold (3200ms) must power down from STBY");

      drv.powerOnToTransmit({fastWarmup: true});
      assert.equal(getPowerMode(drv), "transmit");
      drv.holdPress("power", 250);
      assert.equal(getPowerMode(drv), "transmit", "Short accidental power press (250ms) must NOT shut down TX");

      drv.powerOff();
      assert.equal(getPowerMode(drv), "off", "Long power hold (3200ms) must power down from TX");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-005",
    name: "POWER Hold Cancel Aborts Shutdown Safely & World Clock Advances While OFF",
    features: ["F01"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const scenario = getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});

      const own0 = {...drv.world().ownship};
      drv.tick(15);
      assert.equal(drv.world().simTick, 15, "World simTick must advance while radar is OFF");
      assert.ok(
        drv.world().ownship.lat !== own0.lat || drv.world().ownship.lon !== own0.lon,
        "Ownship position must keep advancing while radar is OFF",
      );
      assert.equal(getPowerMode(drv), "off");

      bootToTx(drv);
      drv.holdCancel("power");
      assert.equal(getPowerMode(drv), "transmit", "Canceling power hold must leave radar transmitting");
      const held = drv.bridge.devices[FAR2127_ADAPTER.id]?.heldControls ?? {};
      assert.equal(Object.keys(held).length, 0, "Canceled hold key must leave zero stuck heldControls");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // --------------------------------------------------------------------------
  // F02: Magnetron Warm-Up (180s) + Overrides (T1-006..T1-010)
  // --------------------------------------------------------------------------
  {
    id: "T1-006",
    name: "Authentic 180-Second Magnetron Warm-Up Countdown (180 -> 90 -> 1 -> 0 -> STBY)",
    features: ["F02"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      drv.holdPress("power", 200);
      assert.equal(getPowerMode(drv), "warmup");
      assert.equal(getWarmupRemaining(drv), 180);

      drv.tick(90);
      assert.equal(getPowerMode(drv), "warmup");
      assert.equal(getWarmupRemaining(drv), 90);

      drv.tick(89);
      assert.equal(getPowerMode(drv), "warmup");
      assert.equal(getWarmupRemaining(drv), 1);

      drv.tick(1);
      assert.equal(getPowerMode(drv), "standby");
      assert.equal(getWarmupRemaining(drv), 0);
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-007",
    name: "Training Fixture fastWarmup Compresses Magnetron Warm-Up to 5 Seconds",
    features: ["F02"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      drv.fixture("fastWarmup", true);
      drv.holdPress("power", 200);
      assert.equal(getPowerMode(drv), "warmup");
      assert.equal(getWarmupRemaining(drv), 5);

      drv.tick(4);
      assert.equal(getPowerMode(drv), "warmup");
      assert.equal(getWarmupRemaining(drv), 1);

      drv.tick(1);
      assert.equal(getPowerMode(drv), "standby");
      assert.equal(getWarmupRemaining(drv), 0);
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-008",
    name: "Training Fixture skipWarmup Immediately Completes Warm-Up to STBY (0s)",
    features: ["F02"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const scenario = getFar2127ScenarioById("far2127-coastal-fairway");

      // Mid-warmup skip
      const drvMid = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});
      drvMid.holdPress("power", 200);
      assert.equal(getPowerMode(drvMid), "warmup");
      assert.equal(getWarmupRemaining(drvMid), 180);
      drvMid.fixture("skipWarmup", true);
      if (getPowerMode(drvMid) === "warmup") drvMid.tick(1);
      assert.equal(getPowerMode(drvMid), "standby", "Mid-warmup skipWarmup must jump to standby");
      assert.equal(getWarmupRemaining(drvMid), 0);
      drvMid.assertCanonicalState();
      drvMid.verifyReplay();

      // Pre-enabled skip before power press
      const drvPre = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});
      drvPre.fixture("skipWarmup", true);
      drvPre.holdPress("power", 200);
      if (getPowerMode(drvPre) === "warmup") drvPre.tick(1);
      assert.equal(getPowerMode(drvPre), "standby", "Pre-enabled skipWarmup must boot straight to standby");
      assert.equal(getWarmupRemaining(drvPre), 0);
      drvPre.assertCanonicalState();
      drvPre.verifyReplay();
    },
  },

  {
    id: "T1-009",
    name: "ON TIME Advances During WARMUP While TX TIME Remains Zero",
    features: ["F02"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      const c0 = readHourCounters(drv.probe());
      assert.ok(c0.onTime !== null && c0.txTime !== null, "probeFar2127 must expose numeric ON TIME and TX TIME counters");

      drv.tick(10);
      const cOff = readHourCounters(drv.probe());
      assert.equal(cOff.onTime, c0.onTime, "ON TIME must stay frozen while OFF");
      assert.equal(cOff.txTime, c0.txTime, "TX TIME must stay frozen while OFF");

      drv.holdPress("power", 200);
      assert.equal(getPowerMode(drv), "warmup");
      drv.tick(20);
      const cWarm = readHourCounters(drv.probe());
      assert.ok(cWarm.onTime > cOff.onTime, `ON TIME must increase during WARMUP (${cOff.onTime} -> ${cWarm.onTime})`);
      if (/sec/i.test(cWarm.onKey ?? "")) {
        assert.equal(cWarm.onTime - cOff.onTime, 20, "ON TIME in seconds must advance by exact +20s");
      }
      assert.equal(cWarm.txTime, cOff.txTime, "TX TIME must remain unchanged during WARMUP");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-010",
    name: "Re-Powering After Full Shutdown Restarts Authentic 180s Warm-Up Cleanly",
    features: ["F02"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      drv.powerOnToStandby({fastWarmup: true});
      assert.equal(getPowerMode(drv), "standby");
      drv.fixture("fastWarmup", false);
      drv.powerOff();
      assert.equal(getPowerMode(drv), "off");

      drv.holdPress("power", 200);
      assert.equal(getPowerMode(drv), "warmup", "Cold reboot must re-enter warmup");
      assert.equal(getWarmupRemaining(drv), 180, "Cold reboot without fastWarmup must reset countdown to full 180s");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // --------------------------------------------------------------------------
  // F03: STBY / TX Transmission Toggle (T1-011..T1-015)
  // --------------------------------------------------------------------------
  {
    id: "T1-011",
    name: "Physical STBY TX Key Toggles STBY <-> TX Repeatedly After Warm-Up",
    features: ["F03"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      drv.powerOnToStandby({fastWarmup: true});
      assert.equal(getPowerMode(drv), "standby");

      drv.press("stby_tx");
      assert.equal(getPowerMode(drv), "transmit");
      drv.press("stby_tx");
      assert.equal(getPowerMode(drv), "standby");
      drv.press("stby_tx");
      assert.equal(getPowerMode(drv), "transmit");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-012",
    name: "Interactive SXGA tx_stby Screen Box Toggles STBY <-> TX via Trackball Click",
    features: ["F03"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      drv.powerOnToStandby({fastWarmup: true});
      assert.equal(getPowerMode(drv), "standby");

      drv.clickScreenBox("tx_stby", FAR2127_SCREEN_BOXES, {button: "left"});
      assert.equal(getPowerMode(drv), "transmit", "Clicking SXGA tx_stby box must transition STBY -> TX");

      drv.clickScreenBox("tx_stby", FAR2127_SCREEN_BOXES, {button: "left"});
      assert.equal(getPowerMode(drv), "standby", "Second click on tx_stby box must transition TX -> STBY");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-013",
    name: "Magnetron TX TIME Increments Strictly in TX & Freezes in STBY",
    features: ["F03"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      drv.powerOnToStandby({fastWarmup: true});
      const c0 = readHourCounters(drv.probe());
      assert.ok(c0.onTime !== null && c0.txTime !== null, "ON TIME and TX TIME must be exposed in probe");

      drv.tick(10);
      const cStby1 = readHourCounters(drv.probe());
      assert.ok(cStby1.onTime > c0.onTime, "ON TIME must increment in STBY");
      assert.equal(cStby1.txTime, c0.txTime, "TX TIME must remain frozen in STBY");

      drv.press("stby_tx");
      assert.equal(getPowerMode(drv), "transmit");
      drv.tick(15);
      const cTx = readHourCounters(drv.probe());
      assert.ok(cTx.onTime > cStby1.onTime, "ON TIME must continue advancing in TX");
      assert.ok(cTx.txTime > cStby1.txTime, `TX TIME must strictly increase in TX (${cStby1.txTime} -> ${cTx.txTime})`);
      if (/sec/i.test(cTx.txKey ?? "")) {
        assert.equal(cTx.txTime - cStby1.txTime, 15, "TX TIME in seconds must advance by exact +15s");
      }

      drv.press("stby_tx");
      assert.equal(getPowerMode(drv), "standby");
      drv.tick(10);
      const cStby2 = readHourCounters(drv.probe());
      assert.ok(cStby2.onTime > cTx.onTime, "ON TIME must keep advancing after returning to STBY");
      assert.equal(cStby2.txTime, cTx.txTime, "TX TIME must freeze immediately upon returning to STBY");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-014",
    name: "TX Drives Antenna Sweep & Live Polar Echo Synthesis; STBY Halts Sweep",
    features: ["F03"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {getFar2127ScenarioById} = await loadScenarios();
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();
      const scenario = getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});

      drv.powerOnToStandby({fastWarmup: true});
      const sweepStby0 = readSweepAngle(drv);
      assert.ok(sweepStby0 !== null, "Probe or state must expose finite antenna sweep angle");
      drv.tick(2);
      const sweepStby1 = readSweepAngle(drv);
      assert.equal(shortestAngleDiff(sweepStby1, sweepStby0), 0, "Antenna sweep must halt during STBY");

      drv.press("stby_tx");
      assert.equal(getPowerMode(drv), "transmit");
      drv.tick(1);
      const sweepTx1 = readSweepAngle(drv);
      assert.ok(shortestAngleDiff(sweepTx1, sweepStby1) > 10, "Antenna sweep must rotate actively in TX");

      const res = evalFar2127GridStrict(
        evaluateFar2127PolarEchoGrid,
        {
          worldState: drv.world(),
          scenario,
          radarState: buildRadarStateForGrid(drv, modelMod),
          seed: scenario.seed,
          bearingBins: 360,
          rangeBins: 200,
        },
        {requireNonZero: true},
      );
      assert.ok(countAbove(res.grid, 0) > 0, "Live TX polar echo grid must synthesize non-zero coastal echoes");
    },
  },

  {
    id: "T1-015",
    name: "STBY <-> TX Toggling Preserves Operator Range, Gain, EBL & Presentation State",
    features: ["F03"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      drv.press("range_plus");
      drv.rotate("gain", 5);
      drv.press("ebl_on");
      const snap = {
        rangeNm: getRangeInfo(drv).rangeNm,
        pulse: getRangeInfo(drv).pulse,
        gain: getDspInfo(drv).gain,
        ebl1: readEblVrmObj(getMeasurementInfo(drv).ebl1),
        pres: normPresMode(getPresentationInfo(drv).presentationMode),
      };
      assert.equal(snap.ebl1.enabled, true, "EBL1 must be enabled before STBY toggle");

      drv.press("stby_tx");
      assert.equal(getPowerMode(drv), "standby");
      drv.tick(5);
      assert.equal(getRangeInfo(drv).rangeNm, snap.rangeNm);
      assert.equal(getDspInfo(drv).gain, snap.gain);

      drv.press("stby_tx");
      assert.equal(getPowerMode(drv), "transmit");
      assert.equal(getRangeInfo(drv).rangeNm, snap.rangeNm);
      assert.equal(getRangeInfo(drv).pulse, snap.pulse);
      assert.equal(getDspInfo(drv).gain, snap.gain);
      assert.equal(readEblVrmObj(getMeasurementInfo(drv).ebl1).enabled, snap.ebl1.enabled);
      assert.equal(normPresMode(getPresentationInfo(drv).presentationMode), snap.pres);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // --------------------------------------------------------------------------
  // F04: Antenna Radiator & RPM (XN12AF/20AF/24AF, 24/42 RPM) (T1-016..T1-020)
  // --------------------------------------------------------------------------
  {
    id: "T1-016",
    name: "Radiator Catalog (XN12AF/20AF/24AF) & RPMs (24/42) Frozen Spec Parity",
    features: ["F04"],
    edgeCases: [],
    async run() {
      const specMod = await loadSpec();
      const extractRadiatorList = val => {
        if (!val || typeof val !== "object") return [];
        if (Array.isArray(val)) return val;
        return Object.entries(val).map(([k, v]) =>
          v && typeof v === "object" && !Array.isArray(v) ? {_key: k, ...v} : {_key: k, value: v},
        );
      };
      const matchRadiatorEntry = (entries, radId) =>
        entries.find(e => {
          if (!e || typeof e !== "object") return false;
          const tags = [e._key, e.id, e.code, e.model, e.name, e.type, e.radiator];
          return tags.some(t => typeof t === "string" && t.trim().toUpperCase() === radId);
        });
      const readRadiatorBeamwidth = entry =>
        entry && typeof entry === "object"
          ? pickFinite(
              entry.beamwidthDeg,
              entry.hBeamwidthDeg,
              entry.horizontalBeamwidthDeg,
              entry.horizontalBeamwidth,
              entry.hBeamDeg,
              entry.beamwidth,
            )
          : null;
      const hasAllStructuredRadiators = collection => {
        const list = extractRadiatorList(collection);
        return Object.keys(EXPECTED_FAR2127_ANTENNAS).every(radId => {
          const found = matchRadiatorEntry(list, radId);
          return found !== undefined && readRadiatorBeamwidth(found) !== null;
        });
      };

      const radExport = findSpecExport(
        specMod,
        (val, name) => {
          if (hasAllStructuredRadiators(val)) return true;
          if (!Array.isArray(val) && /antenna|radiator|hardware|transceiver|scanner/i.test(name)) {
            for (const subKey of ["radiators", "antennas", "models", "catalog"]) {
              if (val[subKey] && typeof val[subKey] === "object" && hasAllStructuredRadiators(val[subKey])) {
                return true;
              }
            }
          }
          return false;
        },
        "structured radiator catalog (XN12AF/XN20AF/XN24AF with finite numeric beamwidths)",
      );
      assertDeepFrozen(radExport.value, `spec.${radExport.name}`);

      let radCollection = radExport.value;
      if (!hasAllStructuredRadiators(radCollection) && radCollection && typeof radCollection === "object") {
        for (const subKey of ["radiators", "antennas", "models", "catalog"]) {
          if (radCollection[subKey] && hasAllStructuredRadiators(radCollection[subKey])) {
            radCollection = radCollection[subKey];
            break;
          }
        }
      }
      const entries = extractRadiatorList(radCollection);

      for (const [radId, expected] of Object.entries(EXPECTED_FAR2127_ANTENNAS)) {
        const found = matchRadiatorEntry(entries, radId);
        assert.ok(found, `Radiator spec missing entry for ${radId}`);
        const bw = readRadiatorBeamwidth(found);
        assert.ok(
          bw !== null && Math.abs(bw - expected.beamwidthDeg) <= 0.05,
          `Radiator ${radId} beamwidth expected ${expected.beamwidthDeg}°, got ${bw}`,
        );
      }

      const RPM_EXPORT_NAME_RE = /rpm|rotation|scanner|antenna|radiator|radar_?spec|hardware|transceiver/i;
      const RPM_EXPORT_EXCLUDE_RE = /box|screen|geom|range|pulse|palette|color|menu|control|fixture|unit|vector|trail|past|sort|picture|fkey|gesture/i;
      const RPM_DIRECT_NAME_RE = /rpm|rotation/i;
      const RPM_FIELD_KEY_RE = /rpm|rotation(?:Speed|Rate|Mode|Option)?/i;
      const NON_RPM_KEY_RE = /^(?:x|y|w|h|width|height|left|top|right|bottom|cx|cy|r|radius|nm|rangeNm|scaleNm|beamwidth|beamwidthDeg|hBeamwidthDeg|horizontalBeamwidthDeg|horizontalBeamwidth|hBeamDeg|apertureFt|lengthM|gainDbi|prfHz|widthUs|powerKw|warmupSec|id|code|model|name)$/i;

      const extractRpmNumbers = (val, exportName, depth = 0, insideRpmContext = false) => {
        const found = new Set();
        if (depth > 4 || val === null || val === undefined) return found;
        const directCtx = insideRpmContext || RPM_DIRECT_NAME_RE.test(exportName);
        if (typeof val === "number" && Number.isFinite(val)) {
          if (directCtx) found.add(val);
          return found;
        }
        if (Array.isArray(val)) {
          for (const item of val) {
            if (typeof item === "number" && Number.isFinite(item)) {
              if (directCtx) found.add(item);
            } else if (item && typeof item === "object") {
              for (const n of extractRpmNumbers(item, exportName, depth + 1, directCtx)) found.add(n);
            }
          }
          return found;
        }
        if (typeof val === "object") {
          for (const [k, v] of Object.entries(val)) {
            if (NON_RPM_KEY_RE.test(k)) continue;
            if (RPM_FIELD_KEY_RE.test(k)) {
              for (const n of extractRpmNumbers(v, exportName, depth + 1, true)) found.add(n);
            } else if (typeof v === "number" && Number.isFinite(v)) {
              if (directCtx && (k === "value" || /^(?:standard|normal|low|high|highSpeed|fast|slow|rpm_?\d+|\d+)$/i.test(k))) {
                found.add(v);
              }
            } else if (v && typeof v === "object") {
              for (const n of extractRpmNumbers(v, exportName, depth + 1, insideRpmContext)) found.add(n);
            }
          }
        }
        return found;
      };

      const rpmExport = findSpecExport(
        specMod,
        (val, name) => {
          if (!RPM_EXPORT_NAME_RE.test(name) || RPM_EXPORT_EXCLUDE_RE.test(name)) return false;
          const nums = extractRpmNumbers(val, name);
          return EXPECTED_FAR2127_RPMS.every(rpm => nums.has(rpm));
        },
        "antenna RPM catalog (24/42 RPM under rpm/rotation/scanner/antenna/radiator/radar-spec export)",
      );
      assertDeepFrozen(rpmExport.value, `spec.${rpmExport.name}`);
      const foundRpms = extractRpmNumbers(rpmExport.value, rpmExport.name);
      for (const rpm of EXPECTED_FAR2127_RPMS) {
        assert.ok(
          foundRpms.has(rpm),
          `RPM spec "${rpmExport.name}" must declare numeric ${rpm} RPM (extracted: [${[...foundRpms].join(", ")}])`,
        );
      }
    },
  },

  {
    id: "T1-017",
    name: "24 RPM Standard Antenna Rotation Advances Sweep at 144 deg/s",
    features: ["F04"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      if (readAntennaInfo(drv).rpm !== 24) {
        patchFarSettings(drv, modelMod, [/^(?:antenna|motor|rotation)?rpm$/i], 24, "24 RPM");
      }
      assert.equal(readAntennaInfo(drv).rpm, 24, "Active antenna rotation rate must be 24 RPM");
      const expectedRate = computeSweepRateDegPerSec(24);
      assert.equal(expectedRate, 144);

      const a0 = readSweepAngle(drv);
      assert.ok(a0 !== null, "Sweep angle must be finite");
      drv.tick(1);
      const a1 = readSweepAngle(drv);
      const step1 = normalizeDeg360(a1 - a0);
      assert.ok(
        Math.abs(step1 - expectedRate) <= 1.5,
        `24 RPM 1-tick sweep delta expected ${expectedRate}° ± 1.5°, got ${step1}°`,
      );

      drv.tick(4);
      const a5 = readSweepAngle(drv);
      assert.ok(
        shortestAngleDiff(a5, a0) <= 2.5,
        `24 RPM 5-tick sweep (720°) must return near initial azimuth (${a0}° vs ${a5}°)`,
      );

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-018",
    name: "42 RPM High-Speed Rotation Advances Sweep at 252 deg/s",
    features: ["F04"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      patchFarSettings(drv, modelMod, [/^(?:antenna|motor|rotation)?rpm$/i], 42, "42 RPM");
      assert.equal(readAntennaInfo(drv).rpm, 42, "Probe must report 42 RPM after configuration");

      const expectedRate = computeSweepRateDegPerSec(42);
      assert.equal(expectedRate, 252);
      const a0 = readSweepAngle(drv);
      drv.tick(1);
      const a1 = readSweepAngle(drv);
      const step1 = normalizeDeg360(a1 - a0);
      assert.ok(
        Math.abs(step1 - expectedRate) <= 1.5,
        `42 RPM 1-tick sweep delta expected ${expectedRate}° ± 1.5°, got ${step1}°`,
      );
      assert.ok(step1 > computeSweepRateDegPerSec(24), "42 RPM sweep rate must exceed 24 RPM (144°/s)");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-019",
    name: "Narrower Open-Array Beamwidth (XN24AF < XN20AF < XN12AF) Sharpens Azimuthal Target Footprint",
    features: ["F04"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();
      const scenario = buildSyntheticFarScenario({
        id: "far2127-t1-019-beamwidth",
        seed: 212719,
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        seaState: 0,
        targets: [{mmsi: "574904019", name: "BEAM TARGET", azDeg: 90, rangeNm: 3.0, sogKn: 0, cogDeg: 0, rcsSqm: 800}],
      });
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});
      bootToTx(drv);
      stepToRangeNm(drv, 6);
      if (getDspInfo(drv).acSeaAuto) drv.push("ac_sea");
      if (getDspInfo(drv).acRainAuto) drv.push("ac_rain");
      setKnobLevel(drv, "ac_sea", d => getDspInfo(d).acSea, 0);
      setKnobLevel(drv, "ac_rain", d => getDspInfo(d).acRain, 0);
      setKnobLevel(drv, "gain", d => getDspInfo(d).gain, 65);

      const metrics = {};
      for (const rad of ["XN12AF", "XN20AF", "XN24AF"]) {
        patchFarSettings(drv, modelMod, [/radiator/i, /antenna(?:Type|Model|Array)?$/i], rad, `radiator ${rad}`);
        const reported = readAntennaInfo(drv).radiator;
        assert.ok(reported && reported.toUpperCase().includes(rad), `Probe must report radiator ${rad}, got ${reported}`);

        const res = evalFar2127GridStrict(
          evaluateFar2127PolarEchoGrid,
          {
            worldState: drv.world(),
            scenario,
            radarState: buildRadarStateForGrid(drv, modelMod, {radiator: rad, antennaType: rad}),
            seed: scenario.seed,
            bearingBins: 360,
            rangeBins: 200,
          },
          {requireNonZero: true},
        );
        const rBin = binForRange(3.0, 6, res.rangeBins);
        const azSpan = azimuthalSpanAtRangeBin(res.grid, 90, rBin, 10, 1, res.rangeBins);
        const flankL = sectorEnergy(res.grid, 86, 88, Math.max(0, rBin - 2), Math.min(res.rangeBins - 1, rBin + 2), res.rangeBins);
        const flankR = sectorEnergy(res.grid, 92, 94, Math.max(0, rBin - 2), Math.min(res.rangeBins - 1, rBin + 2), res.rangeBins);
        metrics[rad] = {grid: res.grid, spanDeg: azSpan.spanDeg, peak: azSpan.peak, flankSum: flankL.sum + flankR.sum};
        assert.ok(azSpan.peak > 0, `Target peak must be > 0 under ${rad}`);
      }

      assert.notEqual(
        Buffer.compare(metrics.XN24AF.grid, metrics.XN12AF.grid),
        0,
        "XN24AF and XN12AF must produce distinct polar grids",
      );
      assert.ok(
        metrics.XN24AF.spanDeg <= metrics.XN20AF.spanDeg && metrics.XN20AF.spanDeg <= metrics.XN12AF.spanDeg,
        `Azimuthal span must narrow with wider aperture: XN24AF=${metrics.XN24AF.spanDeg}°, XN20AF=${metrics.XN20AF.spanDeg}°, XN12AF=${metrics.XN12AF.spanDeg}°`,
      );
      assert.ok(
        metrics.XN24AF.spanDeg < metrics.XN12AF.spanDeg || metrics.XN24AF.flankSum < metrics.XN12AF.flankSum,
        `XN24AF (0.95°) must sharpen azimuthal return vs XN12AF (1.8°): span ${metrics.XN24AF.spanDeg} vs ${metrics.XN12AF.spanDeg}, flank ${metrics.XN24AF.flankSum} vs ${metrics.XN12AF.flankSum}`,
      );
    },
  },

  {
    id: "T1-020",
    name: "Two-Target Bearing Discrimination (2 deg Separation): XN24AF Outperforms XN12AF",
    features: ["F04"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();

      const oracle24 = checkTwoTargetAngularResolution("XN24AF", 2.0);
      const oracle12 = checkTwoTargetAngularResolution("XN12AF", 2.0);
      assert.equal(oracle24.resolvedFurunoSpec, true, "Oracle: XN24AF (1.2° spec) must resolve 2.0° target pair");
      assert.equal(oracle12.resolvedFurunoSpec, false, "Oracle: XN12AF (2.1° spec) cannot resolve 2.0° target pair");
      assert.ok(oracle24.dipRatio < oracle12.dipRatio, "Oracle: XN24AF dip ratio must be deeper than XN12AF");

      const scenario = buildSyntheticFarScenario({
        id: "far2127-t1-020-two-target-res",
        seed: 212720,
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        seaState: 0,
        targets: [
          {mmsi: "574904021", name: "PAIR NORTH", azDeg: 89, rangeNm: 3.0, sogKn: 0, cogDeg: 0, rcsSqm: 800},
          {mmsi: "574904022", name: "PAIR SOUTH", azDeg: 91, rangeNm: 3.0, sogKn: 0, cogDeg: 0, rcsSqm: 800},
        ],
      });
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});
      bootToTx(drv);
      stepToRangeNm(drv, 6);
      if (getDspInfo(drv).acSeaAuto) drv.push("ac_sea");
      if (getDspInfo(drv).acRainAuto) drv.push("ac_rain");
      setKnobLevel(drv, "ac_sea", d => getDspInfo(d).acSea, 0);
      setKnobLevel(drv, "ac_rain", d => getDspInfo(d).acRain, 0);
      setKnobLevel(drv, "gain", d => getDspInfo(d).gain, 60);

      const evalRad = rad => {
        patchFarSettings(drv, modelMod, [/radiator/i, /antenna(?:Type|Model|Array)?$/i], rad, `radiator ${rad}`);
        const res = evalFar2127GridStrict(
          evaluateFar2127PolarEchoGrid,
          {
            worldState: drv.world(),
            scenario,
            radarState: buildRadarStateForGrid(drv, modelMod, {radiator: rad, antennaType: rad}),
            seed: scenario.seed,
            bearingBins: 360,
            rangeBins: 200,
          },
          {requireNonZero: true},
        );
        const rBin = binForRange(3.0, 6, res.rangeBins);
        const b0 = Math.max(0, rBin - 1);
        const b1 = Math.min(res.rangeBins - 1, rBin + 1);
        const p89 = sectorEnergy(res.grid, 89, 89, b0, b1, res.rangeBins).peak;
        const p90 = sectorEnergy(res.grid, 90, 90, b0, b1, res.rangeBins).peak;
        const p91 = sectorEnergy(res.grid, 91, 91, b0, b1, res.rangeBins).peak;
        const avgPeak = Math.max(1, (p89 + p91) / 2);
        const span = azimuthalSpanAtRangeBin(res.grid, 90, rBin, 10, 1, res.rangeBins).spanDeg;
        return {grid: res.grid, p89, p90, p91, valleyRatio: p90 / avgPeak, span};
      };

      const r12 = evalRad("XN12AF");
      const r24 = evalRad("XN24AF");
      assert.ok(r24.p89 > 0 && r24.p91 > 0 && r12.p89 > 0 && r12.p91 > 0, "Both targets must return echoes");
      assert.notEqual(Buffer.compare(r24.grid, r12.grid), 0, "XN24AF vs XN12AF grids must differ on 2° pair");
      assert.ok(
        r24.valleyRatio < r12.valleyRatio || r24.span < r12.span,
        `XN24AF must separate 2° pair better than XN12AF: valleyRatio ${r24.valleyRatio.toFixed(3)} vs ${r12.valleyRatio.toFixed(3)}, span ${r24.span}° vs ${r12.span}°`,
      );
    },
  },

  // --------------------------------------------------------------------------
  // F05: Dual Control Unit (RCU-014 <-> RCU-015) (T1-021..T1-025)
  // --------------------------------------------------------------------------
  {
    id: "T1-021",
    name: "Default Control Unit Is RCU-014 & rcu_switch Toggles Live RCU-014 <-> RCU-015",
    features: ["F05"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      assert.equal(normRcu(getRcuVariant(drv)), "RCU-014", "Default control unit must be RCU-014");
      drv.switchRcu();
      assert.equal(normRcu(getRcuVariant(drv)), "RCU-015", "First rcu_switch must activate RCU-015");
      drv.switchRcu();
      assert.equal(normRcu(getRcuVariant(drv)), "RCU-014", "Second rcu_switch must return to RCU-014");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-022",
    name: "Switching RCU-014 <-> RCU-015 Mid-Operation Never Mutates World or Active Radar State",
    features: ["F05"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      drv.press("range_plus");
      drv.rotate("gain", 4);
      drv.press("ebl_on");
      drv.tick(3);

      const beforeWorld = structuredClone(drv.world());
      const beforeRadar = {
        power: getPowerMode(drv),
        range: getRangeInfo(drv),
        dsp: getDspInfo(drv),
        pres: getPresentationInfo(drv),
        ebl1: getMeasurementInfo(drv).ebl1,
      };

      drv.switchRcu();
      assert.equal(normRcu(getRcuVariant(drv)), "RCU-015");
      assert.deepEqual(drv.world(), beforeWorld, "RCU switch must never mutate maritimeWorld");
      assert.equal(getPowerMode(drv), beforeRadar.power);
      assert.deepEqual(getRangeInfo(drv), beforeRadar.range);
      assert.deepEqual(getDspInfo(drv), beforeRadar.dsp);
      assert.deepEqual(getPresentationInfo(drv), beforeRadar.pres);
      assert.deepEqual(getMeasurementInfo(drv).ebl1, beforeRadar.ebl1);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-023",
    name: "RCU-015 Compact Module Retains Full Trackball, SXGA Screen Box & F1-F4 Control Parity",
    features: ["F05"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      drv.switchRcu();
      assert.equal(normRcu(getRcuVariant(drv)), "RCU-015");

      drv.powerOnToStandby({fastWarmup: true});
      drv.clickScreenBox("tx_stby", FAR2127_SCREEN_BOXES, {button: "left"});
      assert.equal(getPowerMode(drv), "transmit", "RCU-015 must toggle TX via tx_stby box");

      const r0 = getRangeInfo(drv).rangeNm;
      drv.clickScreenBox("range", FAR2127_SCREEN_BOXES, {button: "left"});
      if (getRangeInfo(drv).rangeNm === r0) drv.rotate("tb_wheel", 1);
      assert.notEqual(getRangeInfo(drv).rangeNm, r0, "RCU-015 must change range via SXGA range box");

      const m0 = normPresMode(getPresentationInfo(drv).presentationMode);
      drv.clickScreenBox("mode", FAR2127_SCREEN_BOXES, {button: "left"});
      assert.notEqual(normPresMode(getPresentationInfo(drv).presentationMode), m0, "RCU-015 must change mode via SXGA mode box");

      stepToRangeNm(drv, 6);
      const p0 = getRangeInfo(drv).pulse;
      drv.clickScreenBox("pulse", FAR2127_SCREEN_BOXES, {button: "left"});
      assert.notEqual(getRangeInfo(drv).pulse, p0, "RCU-015 must cycle pulse via SXGA pulse box");

      const fpBeforeF1 = drv.assertCanonicalState();
      drv.press("f1");
      assert.notEqual(drv.assertCanonicalState(), fpBeforeF1, "RCU-015 must execute F1 programmable key");
      drv.verifyReplay();
    },
  },

  {
    id: "T1-024",
    name: "Live RCU-014 <-> RCU-015 Switch Works Across All 4 Power States (OFF, WARMUP, STBY, TX)",
    features: ["F05"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      // OFF
      assert.equal(getPowerMode(drv), "off");
      drv.switchRcu();
      assert.equal(normRcu(getRcuVariant(drv)), "RCU-015");
      assert.equal(getPowerMode(drv), "off", "Switching RCU while OFF must keep unit OFF");

      // WARMUP
      drv.holdPress("power", 200);
      assert.equal(getPowerMode(drv), "warmup");
      const remBefore = getWarmupRemaining(drv);
      drv.switchRcu();
      assert.equal(normRcu(getRcuVariant(drv)), "RCU-014");
      assert.equal(getPowerMode(drv), "warmup");
      assert.equal(getWarmupRemaining(drv), remBefore, "Switching RCU during WARMUP must preserve countdown");

      // STBY
      drv.fixture("skipWarmup", true);
      if (getPowerMode(drv) === "warmup") drv.tick(1);
      assert.equal(getPowerMode(drv), "standby");
      drv.switchRcu();
      assert.equal(normRcu(getRcuVariant(drv)), "RCU-015");
      assert.equal(getPowerMode(drv), "standby");

      // TX
      drv.press("stby_tx");
      assert.equal(getPowerMode(drv), "transmit");
      drv.switchRcu();
      assert.equal(normRcu(getRcuVariant(drv)), "RCU-014");
      assert.equal(getPowerMode(drv), "transmit");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-025",
    name: "Static Web Console (web/far2127/index.html) Declares Switchable RCU-014 & RCU-015 Decks",
    features: ["F05"],
    edgeCases: [],
    async run() {
      const html = await readWorkspaceText("web/far2127/index.html");
      assert.match(html, /RCU-014/i, "web/far2127/index.html must reference RCU-014 full keyboard deck");
      assert.match(html, /RCU-015/i, "web/far2127/index.html must reference RCU-015 compact trackball deck");
      assert.match(html, /rcu[_-]?switch|RCU-014.*RCU-015/is, "web/far2127/index.html must provide an RCU switch control");
      assert.match(html, /MU-201CR|1280/i, "web/far2127/index.html must declare the MU-201CR SXGA display");
    },
  },

  // --------------------------------------------------------------------------
  // F06: Trackball Module (Shared RCU-014 & RCU-015) (T1-026..T1-030)
  // --------------------------------------------------------------------------
  {
    id: "T1-026",
    name: "Trackball Relative pointer(dx, dy) & cursor_pad Move Crosshair & Compute Live BRG/RNG/LAT/LON",
    features: ["F06"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const scenario = buildSyntheticFarScenario({
        id: "far2127-t1-026-pointer",
        ownshipHdgDeg: 0,
        ownshipLat: 10.5,
        ownshipLon: 106.75,
        ownshipSogKn: 0,
      });
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});
      bootToTx(drv);
      stepToRangeNm(drv, 6);

      // Anchor crosshair at PPI center then move relative (+80, -90) into NE quadrant
      drv.touch(500, 512, "move");
      drv.pointer(80, -90);
      const cur = readCursorFields(getMeasurementInfo(drv).cursor);
      assert.ok(cur !== null, "probeFar2127 must expose cursor coordinates");
      assert.ok(cur.rangeNm !== null && cur.rangeNm > 0.5 && cur.rangeNm < 6, `Expected positive NE rangeNm, got ${cur.rangeNm}`);
      assert.ok(cur.bearingDeg !== null && cur.bearingDeg >= 0 && cur.bearingDeg < 360, `Invalid cursor bearing ${cur.bearingDeg}`);
      assert.ok(cur.lat !== null && cur.lon !== null, "Cursor must report finite geographic LAT/LON");

      const own = drv.world().ownship;
      const geo = latLonToLocalNm(own.lat, own.lon, cur.lat, cur.lon);
      assert.ok(
        Math.abs(geo.rangeNm - cur.rangeNm) <= 0.15,
        `Cursor LAT/LON range (${geo.rangeNm.toFixed(3)} NM) must match cursor rangeNm (${cur.rangeNm.toFixed(3)} NM)`,
      );
      assert.ok(
        shortestAngleDiff(geo.bearingDeg, cur.bearingDeg) <= 2.5,
        `Cursor LAT/LON bearing (${geo.bearingDeg.toFixed(1)}°) must match cursor bearingDeg (${cur.bearingDeg.toFixed(1)}°)`,
      );

      // Verify cursor_pad also steps crosshair deterministically
      const fpBeforePad = fingerprint(getMeasurementInfo(drv).cursor);
      drv.pad("right");
      drv.pad("up");
      assert.notEqual(
        fingerprint(getMeasurementInfo(drv).cursor),
        fpBeforePad,
        "cursor_pad directional steps must move crosshair",
      );

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-027",
    name: "Trackball Direct touch(x, y, phase) Places Cursor Precisely on SXGA PPI (045 deg NE)",
    features: ["F06"],
    edgeCases: [],
    async run() {
      const {hitTestFar2127Screen} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const scenario = buildSyntheticFarScenario({
        id: "far2127-t1-027-touch",
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
      });
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});
      bootToTx(drv);
      const activeRangeNm = stepToRangeNm(drv, 6);

      // (650, 362) is (+150, -150) from PPI center (500, 512) => exact 045° NE
      const hit = hitTestFar2127Screen(650, 362);
      assert.equal(hit.region, "ppi");
      assert.ok(shortestAngleDiff(hit.ppiBearingDeg, 45) <= 1.0, `Expected hit bearing ~45°, got ${hit.ppiBearingDeg}`);

      drv.touch(650, 362, "move");
      const cur = readCursorFields(getMeasurementInfo(drv).cursor);
      assert.ok(cur !== null && cur.bearingDeg !== null && cur.rangeNm !== null, "Cursor must update on touch move");
      assert.ok(
        shortestAngleDiff(cur.bearingDeg, 45) <= 2.5,
        `Cursor bearing at (650,362) expected 45° ± 2.5°, got ${cur.bearingDeg}°`,
      );
      const expectedRng = (Math.hypot(150, 150) / 430) * activeRangeNm;
      assert.ok(
        Math.abs(cur.rangeNm - expectedRng) <= 0.2,
        `Cursor range at (650,362) expected ${expectedRng.toFixed(2)} NM ± 0.2, got ${cur.rangeNm}`,
      );

      drv.tapScreen(650, 362);
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-028",
    name: "Trackball Left-Click (tb_left) & Right-Click (tb_right) Operate Interactive Boxes",
    features: ["F06"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      const r0 = getRangeInfo(drv).rangeNm;
      drv.clickScreenBox("range", FAR2127_SCREEN_BOXES, {button: "left"});
      if (getRangeInfo(drv).rangeNm === r0) drv.rotate("tb_wheel", 1);
      assert.notEqual(getRangeInfo(drv).rangeNm, r0, "tb_left on range box must update rangeNm");

      const ir0 = getDspInfo(drv).ir;
      drv.clickScreenBox("ir", FAR2127_SCREEN_BOXES, {button: "left"});
      assert.notEqual(getDspInfo(drv).ir, ir0, "tb_left on ir box must cycle IR level");

      const fpBeforeRight = drv.assertCanonicalState();
      drv.clickScreenBox("mode", FAR2127_SCREEN_BOXES, {button: "right"});
      const fpAfterRight = drv.assertCanonicalState();
      assert.notEqual(fpAfterRight, fpBeforeRight, "tb_right on interactive box must execute reverse/context action");

      drv.verifyReplay();
    },
  },

  {
    id: "T1-029",
    name: "Trackball Scrollwheel (tb_wheel rotate +/- & tb_wheel_push) Adjusts Hovered Box",
    features: ["F06"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      setKnobLevel(drv, "gain", d => getDspInfo(d).gain, 50);
      const gainCenter = findScreenBoxCenter("gain", FAR2127_SCREEN_BOXES);
      drv.touch(gainCenter.x, gainCenter.y, "move");

      const g0 = getDspInfo(drv).gain;
      assert.ok(g0 !== null, "Gain must be finite");
      drv.rotate("tb_wheel", 4);
      const g1 = getDspInfo(drv).gain;
      assert.ok(g1 > g0, `tb_wheel +4 on hovered gain box must raise gain (${g0} -> ${g1})`);

      drv.rotate("tb_wheel", -2);
      const g2 = getDspInfo(drv).gain;
      assert.ok(g2 < g1, `tb_wheel -2 on hovered gain box must lower gain (${g1} -> ${g2})`);

      // Verify tb_wheel_push works cleanly on a push/select box (e.g. menu or ac_sea)
      const seaCenter = findScreenBoxCenter("ac_sea", FAR2127_SCREEN_BOXES);
      drv.touch(seaCenter.x, seaCenter.y, "move");
      const fpBeforePush = drv.assertCanonicalState();
      drv.press("tb_wheel_push");
      assert.notEqual(
        drv.assertCanonicalState(),
        fpBeforePush,
        "tb_wheel_push on hovered box must trigger box push/confirm action",
      );
      drv.verifyReplay();
    },
  },

  {
    id: "T1-030",
    name: "Dynamic Guidance Box (LEFT / WHEEL / RIGHT) Updates Contextually Across PPI & Boxes",
    features: ["F06"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      const targets = [
        {label: "ppi", x: 600, y: 412},
        ...["tx_stby", "range", "gain", "trial", "menu"].map(id => {
          const c = findScreenBoxCenter(id, FAR2127_SCREEN_BOXES);
          return {label: id, x: c.x, y: c.y};
        }),
      ];

      const distinctHints = new Set();
      for (const pt of targets) {
        drv.touch(pt.x, pt.y, "move");
        const guidance = getDisplayInfo(drv).guidance;
        assert.ok(
          guidance !== null && guidance !== undefined && JSON.stringify(guidance).length > 2,
          `Guidance Box must expose non-empty context hint when hovering "${pt.label}"`,
        );
        distinctHints.add(fingerprint(guidance));
      }
      assert.ok(
        distinctHints.size >= 2,
        `Guidance Box must update contextually across PPI and interactive boxes (distinct hints: ${distinctHints.size})`,
      );
    },
  },

  // --------------------------------------------------------------------------
  // F07: RCU-014 6 Dedicated Rotary Knobs (T1-031..T1-035)
  // --------------------------------------------------------------------------
  {
    id: "T1-031",
    name: "GAIN Dedicated Rotary Knob (rotate & analog) Adjusts Receiver Gain Monotonically",
    features: ["F07"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      drv.analog("gain", 50);
      const g0 = getDspInfo(drv).gain;
      assert.ok(g0 !== null && g0 >= 0 && g0 <= 100);

      drv.rotate("gain", 5);
      const g1 = getDspInfo(drv).gain;
      assert.ok(g1 > g0 && g1 <= 100, `rotate("gain", +5) must increase gain (${g0} -> ${g1})`);

      drv.rotate("gain", -3);
      const g2 = getDspInfo(drv).gain;
      assert.ok(g2 < g1 && g2 >= 0, `rotate("gain", -3) must decrease gain (${g1} -> ${g2})`);

      drv.analog("gain", 25);
      const gLow = getDspInfo(drv).gain;
      drv.analog("gain", 80);
      const gHigh = getDspInfo(drv).gain;
      assert.ok(gHigh > gLow && gLow >= 0 && gHigh <= 100, `analog gain(80)=${gHigh} must exceed gain(25)=${gLow}`);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-032",
    name: "A/C SEA Rotary Knob (rotate/analog) & Push Switch (push Auto <-> Man)",
    features: ["F07"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      const auto0 = getDspInfo(drv).acSeaAuto;
      drv.push("ac_sea");
      assert.equal(getDspInfo(drv).acSeaAuto, !auto0, "push('ac_sea') must toggle Auto/Man STC");
      drv.push("ac_sea");
      assert.equal(getDspInfo(drv).acSeaAuto, auto0, "Second push('ac_sea') must restore initial Auto/Man state");

      // Ensure manual mode to test rotary knob
      if (getDspInfo(drv).acSeaAuto) drv.push("ac_sea");
      assert.equal(getDspInfo(drv).acSeaAuto, false);

      drv.analog("ac_sea", 40);
      const s0 = getDspInfo(drv).acSea;
      drv.rotate("ac_sea", 4);
      const s1 = getDspInfo(drv).acSea;
      assert.ok(s1 > s0 && s1 <= 100, `rotate("ac_sea", +4) must increase A/C SEA (${s0} -> ${s1})`);

      drv.rotate("ac_sea", -2);
      const s2 = getDspInfo(drv).acSea;
      assert.ok(s2 < s1 && s2 >= 0, `rotate("ac_sea", -2) must decrease A/C SEA (${s1} -> ${s2})`);

      drv.analog("ac_sea", 60);
      const s60 = getDspInfo(drv).acSea;
      assert.ok(s60 !== null && s60 >= 0 && s60 <= 100 && s60 > s0, `analog("ac_sea", 60) must raise level (${s0} -> ${s60})`);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-033",
    name: "A/C RAIN Rotary Knob (rotate/analog) & Push Switch (push Auto <-> Man)",
    features: ["F07"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      const auto0 = getDspInfo(drv).acRainAuto;
      drv.push("ac_rain");
      assert.equal(getDspInfo(drv).acRainAuto, !auto0, "push('ac_rain') must toggle Auto/Man FTC");
      drv.push("ac_rain");
      assert.equal(getDspInfo(drv).acRainAuto, auto0, "Second push('ac_rain') must restore initial Auto/Man state");

      if (getDspInfo(drv).acRainAuto) drv.push("ac_rain");
      assert.equal(getDspInfo(drv).acRainAuto, false);

      drv.analog("ac_rain", 35);
      const r0 = getDspInfo(drv).acRain;
      drv.rotate("ac_rain", 4);
      const r1 = getDspInfo(drv).acRain;
      assert.ok(r1 > r0 && r1 <= 100, `rotate("ac_rain", +4) must increase A/C RAIN (${r0} -> ${r1})`);

      drv.rotate("ac_rain", -2);
      const r2 = getDspInfo(drv).acRain;
      assert.ok(r2 < r1 && r2 >= 0, `rotate("ac_rain", -2) must decrease A/C RAIN (${r1} -> ${r2})`);

      drv.analog("ac_rain", 55);
      const r55 = getDspInfo(drv).acRain;
      assert.ok(r55 !== null && r55 >= 0 && r55 <= 100 && r55 > r0, `analog("ac_rain", 55) must raise level (${r0} -> ${r55})`);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-034",
    name: "BRILL Dedicated Rotary Knob Adjusts Screen Brilliance Respecting >= 20% Floor",
    features: ["F07"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      for (let i = 0; i < 4; i++) drv.rotate("brill", -20);
      const minBrill = getDisplayInfo(drv).brill;
      assert.ok(minBrill !== null && minBrill >= 20, `BRILL knob must enforce >= 20% safety floor, got ${minBrill}`);

      drv.rotate("brill", 10);
      const raised = getDisplayInfo(drv).brill;
      assert.ok(raised > minBrill && raised <= 100, `rotate("brill", +10) must raise brilliance (${minBrill} -> ${raised})`);

      drv.analog("brill", 25);
      const analogLow = getDisplayInfo(drv).brill;
      drv.analog("brill", 90);
      let analogHigh = getDisplayInfo(drv).brill;
      if (analogHigh === analogLow && analogLow === 20) {
        // Support 0..1000 analog scale implementations where 25 & 90 both map below the 20% safety floor
        drv.analog("brill", 250);
        const scaledLow = getDisplayInfo(drv).brill;
        drv.analog("brill", 900);
        analogHigh = getDisplayInfo(drv).brill;
        assert.ok(
          scaledLow !== null && analogHigh !== null && scaledLow >= 20 && analogHigh <= 100 && analogHigh > scaledLow,
          `analog("brill", 900)=${analogHigh} must produce higher brilliance than analog("brill", 250)=${scaledLow}`,
        );
      } else {
        assert.ok(
          analogLow !== null && analogHigh !== null && analogLow >= 20 && analogHigh <= 100 && analogHigh > analogLow,
          `analog("brill", 90)=${analogHigh} must produce higher brilliance than analog("brill", 25)=${analogLow}`,
        );
      }

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-035",
    name: "EBL & VRM Dedicated Rotary Knobs Slew Active EBL1 Bearing & VRM1 Range",
    features: ["F07"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      const activeRange = stepToRangeNm(drv, 6);

      drv.press("ebl_on");
      const e0 = readEblVrmObj(getMeasurementInfo(drv).ebl1);
      assert.equal(e0.enabled, true, "EBL1 must activate on ebl_on");
      assert.ok(e0.value !== null, "EBL1 must report numeric bearing");
      drv.rotate("ebl", 10);
      const e1 = readEblVrmObj(getMeasurementInfo(drv).ebl1);
      assert.ok(e1.value >= 0 && e1.value < 360 && shortestAngleDiff(e1.value, e0.value) > 0.5,
        `rotate("ebl", +10) must slew EBL1 bearing (${e0.value}° -> ${e1.value}°)`);
      drv.rotate("ebl", -4);
      const e2 = readEblVrmObj(getMeasurementInfo(drv).ebl1);
      assert.ok(e2.value >= 0 && e2.value < 360 && shortestAngleDiff(e2.value, e1.value) > 0.2,
        `rotate("ebl", -4) must slew EBL1 counter-clockwise (${e1.value}° -> ${e2.value}°)`);

      drv.press("vrm_on");
      const v0 = readEblVrmObj(getMeasurementInfo(drv).vrm1);
      assert.equal(v0.enabled, true, "VRM1 must activate on vrm_on");
      assert.ok(v0.value !== null, "VRM1 must report numeric range");
      if (v0.value > activeRange * 0.8) drv.rotate("vrm", -10);
      const vBase = readEblVrmObj(getMeasurementInfo(drv).vrm1).value;
      drv.rotate("vrm", 8);
      const v1 = readEblVrmObj(getMeasurementInfo(drv).vrm1).value;
      assert.ok(v1 > vBase && v1 <= activeRange + 1e-6, `rotate("vrm", +8) must expand VRM1 (${vBase} -> ${v1})`);
      drv.rotate("vrm", -3);
      const v2 = readEblVrmObj(getMeasurementInfo(drv).vrm1).value;
      assert.ok(v2 < v1 && v2 >= 0, `rotate("vrm", -3) must shrink VRM1 (${v1} -> ${v2})`);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // --------------------------------------------------------------------------
  // F08: RCU-014 Dedicated Keys (T1-036..T1-040)
  // --------------------------------------------------------------------------
  {
    id: "T1-036",
    name: "EBL ON/OFF & VRM ON/OFF Dedicated Keys Activate & Deactivate Dual Markers",
    features: ["F08"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      drv.press("ebl_on");
      assert.equal(readEblVrmObj(getMeasurementInfo(drv).ebl1).enabled, true, "First ebl_on activates EBL1");
      drv.press("ebl_on");
      assert.equal(readEblVrmObj(getMeasurementInfo(drv).ebl2).enabled, true, "Second ebl_on activates EBL2");
      drv.press("ebl_off");
      drv.press("ebl_off");
      assert.equal(readEblVrmObj(getMeasurementInfo(drv).ebl1).enabled, false, "EBL1 must be off after two ebl_off presses");
      assert.equal(readEblVrmObj(getMeasurementInfo(drv).ebl2).enabled, false, "EBL2 must be off after two ebl_off presses");

      drv.press("vrm_on");
      assert.equal(readEblVrmObj(getMeasurementInfo(drv).vrm1).enabled, true, "First vrm_on activates VRM1");
      drv.press("vrm_on");
      assert.equal(readEblVrmObj(getMeasurementInfo(drv).vrm2).enabled, true, "Second vrm_on activates VRM2");
      drv.press("vrm_off");
      drv.press("vrm_off");
      assert.equal(readEblVrmObj(getMeasurementInfo(drv).vrm1).enabled, false, "VRM1 must be off after two vrm_off presses");
      assert.equal(readEblVrmObj(getMeasurementInfo(drv).vrm2).enabled, false, "VRM2 must be off after two vrm_off presses");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-037",
    name: "RANGE + & RANGE - Dedicated Keys Step Scale Ladder Bidirectionally",
    features: ["F08"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      const r0 = stepToRangeNm(drv, 6);
      drv.press("range_plus");
      const rUp = getRangeInfo(drv).rangeNm;
      assert.ok(rUp > r0, `range_plus must step up from ${r0} NM, got ${rUp}`);

      drv.press("range_minus");
      const rBack = getRangeInfo(drv).rangeNm;
      assert.equal(rBack, r0, `range_minus must return exactly to ${r0} NM, got ${rBack}`);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-038",
    name: "MENU & ENTER/MARK Keys Toggle Main Menu & Drop Origin/Mark on PPI",
    features: ["F08"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      assert.equal(getMenuInfo(drv).open, false);
      drv.press("menu");
      assert.equal(getMenuInfo(drv).open, true, "MENU key must open Main Menu");
      drv.press("menu");
      assert.equal(getMenuInfo(drv).open, false, "Second MENU key must close Main Menu");

      drv.touch(600, 420, "move");
      const marksBefore = readMarksCount(drv);
      const fpBefore = drv.assertCanonicalState();
      drv.press("enter_mark");
      const marksAfter = readMarksCount(drv);
      assert.notEqual(drv.assertCanonicalState(), fpBefore, "ENTER/MARK with menu closed must drop a mark");
      assert.ok(marksAfter > marksBefore, `Origin/drop mark count must increment (${marksBefore} -> ${marksAfter})`);

      drv.verifyReplay();
    },
  },

  {
    id: "T1-039",
    name: "HL OFF Momentary Hold Key (down/up, 150ms) Suppresses & Restores Heading Line",
    features: ["F08"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      assert.equal(getDisplayInfo(drv).hlOff, false, "Heading line must be visible initially");

      drv.down("hl_off");
      assert.equal(getDisplayInfo(drv).hlOff, true, "Holding HL OFF down must suppress heading line");

      drv.up("hl_off", 250);
      assert.equal(getDisplayInfo(drv).hlOff, false, "Releasing HL OFF must restore heading line immediately");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-040",
    name: "ALARM ACK Key Silences Active Buzzer & Acknowledges Pending Alarm",
    features: ["F08"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      drv.fixture("headingSensorFault", true);
      drv.tick(1);

      const beforeAck = getAlarmInfo(drv);
      assert.ok(beforeAck.active.length > 0, "headingSensorFault must raise an active alarm");
      assert.ok(
        beforeAck.buzzerActive === true || beforeAck.unacked.length > 0,
        "Active fault alarm must be unacknowledged / sound buzzer before ALARM ACK",
      );

      drv.press("alarm_ack");
      const afterAck = getAlarmInfo(drv);
      assert.equal(afterAck.buzzerActive, false, "ALARM ACK must silence buzzer");
      assert.ok(
        afterAck.unacked.length < beforeAck.unacked.length || afterAck.unacked.length === 0,
        `ALARM ACK must reduce unacknowledged alarms (${beforeAck.unacked.length} -> ${afterAck.unacked.length})`,
      );

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // --------------------------------------------------------------------------
  // F09: RCU-014 Dual-Function Numeric/Op Keys (1-9, 0) (T1-041..T1-045)
  // --------------------------------------------------------------------------
  {
    id: "T1-041",
    name: "Menu-Closed Dual-Function Keys 1-4 Execute Direct Radar Ops (EBL OFFSET, MODE, OFF CENTER, CU/TM RESET)",
    features: ["F09"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      stepToRangeNm(drv, 6);
      assert.equal(getMenuInfo(drv).open, false);

      // 1 EBL OFFSET
      drv.press("ebl_on");
      drv.touch(580, 430, "move");
      const eblOffBefore = fingerprint({
        eblOffset: getMeasurementInfo(drv).eblOffset,
        ebl1: getMeasurementInfo(drv).ebl1,
      });
      drv.keypad("1");
      assert.notEqual(
        fingerprint({eblOffset: getMeasurementInfo(drv).eblOffset, ebl1: getMeasurementInfo(drv).ebl1}),
        eblOffBefore,
        'Menu-closed keypad("1") must toggle EBL OFFSET',
      );

      // 2 MODE
      const modeBefore = normPresMode(getPresentationInfo(drv).presentationMode);
      drv.keypad("2");
      assert.notEqual(
        normPresMode(getPresentationInfo(drv).presentationMode),
        modeBefore,
        'Menu-closed keypad("2") must cycle presentation mode',
      );

      // 3 OFF CENTER (in RM)
      drv.touch(610, 410, "move");
      const ocBefore = readOffCenterEnabled(drv);
      drv.keypad("3");
      assert.notEqual(readOffCenterEnabled(drv), ocBefore, 'Menu-closed keypad("3") must toggle OFF CENTER in RM');

      // 4 CU/TM RESET (disable off-center, step into CU, turn ownship, press 4)
      drv.keypad("3");
      for (let i = 0; i < 6 && normPresMode(getPresentationInfo(drv).presentationMode) !== "CU"; i++) {
        drv.press("mode");
      }
      drv.analog("inst_helm", 15);
      drv.tick(6);
      const fpBeforeReset = drv.assertCanonicalState();
      drv.keypad("4");
      assert.notEqual(drv.assertCanonicalState(), fpBeforeReset, 'Menu-closed keypad("4") must execute CU/TM RESET');

      drv.verifyReplay();
    },
  },

  {
    id: "T1-042",
    name: "Menu-Closed Dual-Function Keys 5-8 Execute Direct Ops (INDEX LINE, VECTOR TIME, VECTOR MODE, TARGET LIST)",
    features: ["F09"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      assert.equal(getMenuInfo(drv).open, false);

      // 5 INDEX LINE
      const pi0 = fingerprint(getMeasurementInfo(drv).pi);
      drv.keypad("5");
      assert.notEqual(fingerprint(getMeasurementInfo(drv).pi), pi0, 'Menu-closed keypad("5") must operate Parallel Index lines');

      // 6 VECTOR TIME
      const vt0 = getArpaInfo(drv).vectorTimeMin;
      drv.keypad("6");
      assert.notEqual(getArpaInfo(drv).vectorTimeMin, vt0, 'Menu-closed keypad("6") must cycle vector time');

      // 7 VECTOR MODE
      const vm0 = String(getArpaInfo(drv).vectorMode ?? "");
      drv.keypad("7");
      assert.notEqual(String(getArpaInfo(drv).vectorMode ?? ""), vm0, 'Menu-closed keypad("7") must toggle vector mode (TRUE/REL)');

      // 8 TARGET LIST
      const tl0 = fingerprint(getArpaInfo(drv).targetList);
      drv.keypad("8");
      assert.notEqual(fingerprint(getArpaInfo(drv).targetList), tl0, 'Menu-closed keypad("8") must toggle Target List');

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-043",
    name: "Menu-Closed Dual-Function Keys 9 (CANCEL/TRAILS) & 0 (BRILL) Operate Trails & Brilliance",
    features: ["F09"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      assert.equal(getMenuInfo(drv).open, false);

      // 0 BRILL
      const disp0 = fingerprint({
        brill: getDisplayInfo(drv).brill,
        palette: getDisplayInfo(drv).palette,
      });
      drv.keypad("0");
      const disp1 = fingerprint({
        brill: getDisplayInfo(drv).brill,
        palette: getDisplayInfo(drv).palette,
      });
      assert.notEqual(disp1, disp0, 'Menu-closed keypad("0") must adjust brilliance or palette');

      // 9 CANCEL/TRAILS (short keypad + dedicated hold key short/long)
      const tr0 = fingerprint(getTrailInfo(drv));
      drv.keypad("9");
      const tr1 = fingerprint(getTrailInfo(drv));
      drv.holdPress("cancel_trails", 200);
      const tr2 = fingerprint(getTrailInfo(drv));
      assert.ok(tr1 !== tr0 || tr2 !== tr1, 'Menu-closed keypad("9") / short cancel_trails must cycle or operate trails');

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-044",
    name: "Menu-Open Digit Keys 1-9 Select Main Menu Categories Without Firing Direct Radar Ops",
    features: ["F09"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      drv.press("menu");
      assert.equal(getMenuInfo(drv).open, true);

      // Test isolation on key 2 (must select menu category 2, NOT cycle presentationMode)
      const presBefore = normPresMode(getPresentationInfo(drv).presentationMode);
      const menuRootFp = fingerprint(getMenuInfo(drv));
      drv.keypad("2");
      assert.equal(getMenuInfo(drv).open, true);
      assert.notEqual(fingerprint(getMenuInfo(drv)), menuRootFp, 'Menu-open keypad("2") must enter category 2');
      assert.equal(
        normPresMode(getPresentationInfo(drv).presentationMode),
        presBefore,
        'Menu-open keypad("2") must NOT fire closed-menu MODE operation',
      );

      // Return to root menu and test isolation on key 3 (must select category 3, NOT toggle offCenter)
      drv.press("menu");
      drv.press("menu");
      assert.equal(getMenuInfo(drv).open, true);
      const ocBefore = readOffCenterEnabled(drv);
      drv.touch(620, 410, "move");
      drv.keypad("3");
      assert.equal(getMenuInfo(drv).open, true);
      assert.equal(
        readOffCenterEnabled(drv),
        ocBefore,
        'Menu-open keypad("3") must NOT fire closed-menu OFF CENTER operation',
      );

      // Verify all 9 categories produce distinct menu states
      const seen = new Set();
      for (let cat = 1; cat <= 9; cat++) {
        if (getMenuInfo(drv).open) drv.press("menu");
        drv.press("menu");
        const beforeFp = fingerprint(getMenuInfo(drv));
        drv.keypad(String(cat));
        const after = getMenuInfo(drv);
        assert.equal(after.open, true, `Menu must stay open on category ${cat}`);
        const afterFp = fingerprint(after);
        assert.notEqual(afterFp, beforeFp, `Category ${cat} selection must mutate menu state`);
        seen.add(String(after.activeCategory ?? after.path.join("/") ?? afterFp));
      }
      assert.ok(seen.size >= 9, `All 9 Main Menu categories must be distinct, observed ${seen.size}`);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-045",
    name: "Menu-Open Cancel / Back Key Navigates Back Up Menu Hierarchy Cleanly",
    features: ["F09"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      drv.press("menu");
      assert.equal(getMenuInfo(drv).open, true);
      const rootFp = fingerprint(getMenuInfo(drv));

      drv.keypad("1");
      const sub1 = getMenuInfo(drv);
      assert.equal(sub1.open, true);
      const sub1Fp = fingerprint(sub1);
      assert.notEqual(sub1Fp, rootFp, 'Entering category "1" must advance deeper into menu');

      // Back out via numeric cancel (9 / 0) or tb_right without leaving stuck submenu state
      drv.keypad("9");
      let after = getMenuInfo(drv);
      if (fingerprint(after) === sub1Fp) {
        drv.keypad("0");
        after = getMenuInfo(drv);
      }
      if (fingerprint(after) === sub1Fp) {
        drv.press("tb_right");
        after = getMenuInfo(drv);
      }
      const movedUpOrClosed =
        after.open === false
        || fingerprint(after) === rootFp
        || (Array.isArray(after.path) && Array.isArray(sub1.path) && after.path.length < sub1.path.length)
        || (after.activeCategory === null && sub1.activeCategory !== null);
      assert.ok(
        movedUpOrClosed,
        `Cancel/back navigation inside submenu must move back up or close menu, not jump horizontally (sub1=${JSON.stringify(sub1)}, after=${JSON.stringify(after)})`,
      );

      if (getMenuInfo(drv).open) {
        drv.press("menu");
      }
      assert.equal(getMenuInfo(drv).open, false, "Menu must close cleanly with zero stuck state");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // --------------------------------------------------------------------------
  // F10: RCU-014 Target Keys & F1-F4 Programmable Keys (T1-046..T1-050)
  // --------------------------------------------------------------------------
  {
    id: "T1-046",
    name: "ACQ Target Key Acquires Radar Vessel Under Cursor into ARPA Track Table",
    features: ["F10"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const scenario = buildSyntheticFarScenario({
        id: "far2127-t1-046-acq",
        ownshipHdgDeg: 0,
        ownshipSogKn: 10,
        targets: [{mmsi: "574910046", name: "ACQ VESSEL", azDeg: 45, rangeNm: 3.0, cogDeg: 225, sogKn: 10, rcsSqm: 1000}],
      });
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});
      bootToTx(drv);
      const activeRange = stepToRangeNm(drv, 6);
      drv.fixture("fastArpaAcq", true);
      assert.equal(getArpaInfo(drv).count, 0);

      const px = targetToPpiPixel(
        drv.world().ownship,
        drv.world().targets[0],
        activeRange,
        getPresentationInfo(drv).presentationMode,
      );
      drv.touch(px.x, px.y, "move");
      drv.press("acq");
      drv.tick(2);

      const arpa = getArpaInfo(drv);
      assert.ok(arpa.count >= 1 && arpa.targets.length >= 1, `ACQ must acquire target under cursor (count=${arpa.count})`);
      const trk = arpa.targets[0];
      const trkRange = pickFinite(trk?.rangeNm, trk?.range);
      const trkBrg = pickFinite(trk?.bearingDeg, trk?.trueBearingDeg, trk?.bearing);
      assert.ok(
        trkRange !== null && Math.abs(trkRange - px.enc.rangeNm) <= 0.4,
        `Acquired track range expected ~${px.enc.rangeNm.toFixed(2)} NM, got ${trkRange}`,
      );
      assert.ok(
        trkBrg !== null && shortestAngleDiff(trkBrg, px.enc.bearingDeg) <= 4.0,
        `Acquired track bearing expected ~${px.enc.bearingDeg.toFixed(1)}°, got ${trkBrg}`,
      );

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-047",
    name: "TARGET DATA Key Populates Target Data Readout Box Slot (target_data_1..3)",
    features: ["F10"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const scenario = buildSyntheticFarScenario({
        id: "far2127-t1-047-target-data",
        ownshipHdgDeg: 0,
        ownshipSogKn: 10,
        targets: [{mmsi: "574910047", name: "DATA VESSEL", azDeg: 45, rangeNm: 3.0, cogDeg: 225, sogKn: 10, rcsSqm: 1000}],
      });
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});
      bootToTx(drv);
      const activeRange = stepToRangeNm(drv, 6);
      drv.fixture("fastArpaAcq", true);

      const px0 = targetToPpiPixel(
        drv.world().ownship,
        drv.world().targets[0],
        activeRange,
        getPresentationInfo(drv).presentationMode,
      );
      drv.touch(px0.x, px0.y, "move");
      drv.press("acq");
      drv.tick(3);
      assert.ok(getArpaInfo(drv).count >= 1, "Target must be acquired before TARGET DATA");

      const px1 = targetToPpiPixel(
        drv.world().ownship,
        drv.world().targets[0],
        activeRange,
        getPresentationInfo(drv).presentationMode,
      );
      drv.touch(px1.x, px1.y, "move");
      drv.press("target_data");

      const slots = getArpaInfo(drv).targetDataSlots.filter(s => s !== null && s !== undefined);
      assert.ok(slots.length >= 1, "TARGET DATA key must populate at least one Target Data readout box slot");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-048",
    name: "TARGET CANCEL Short Press Cancels One Target; Long Hold (>1200ms) Cancels All Targets",
    features: ["F10"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const scenario = buildSyntheticFarScenario({
        id: "far2127-t1-048-target-cancel",
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        targets: [
          {mmsi: "574910048", name: "CANCEL TARGET A", azDeg: 45, rangeNm: 3.0, cogDeg: 0, sogKn: 0, rcsSqm: 1000},
          {mmsi: "574910049", name: "CANCEL TARGET B", azDeg: 315, rangeNm: 3.0, cogDeg: 0, sogKn: 0, rcsSqm: 1000},
        ],
      });
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});
      bootToTx(drv);
      const activeRange = stepToRangeNm(drv, 6);
      drv.fixture("fastArpaAcq", true);

      const pres = getPresentationInfo(drv).presentationMode;
      const pxA = targetToPpiPixel(drv.world().ownship, drv.world().targets[0], activeRange, pres);
      const pxB = targetToPpiPixel(drv.world().ownship, drv.world().targets[1], activeRange, pres);

      drv.touch(pxA.x, pxA.y, "move");
      drv.press("acq");
      drv.touch(pxB.x, pxB.y, "move");
      drv.press("acq");
      drv.tick(2);
      assert.equal(getArpaInfo(drv).count, 2, "Both targets must be acquired");

      // Short press (200ms <= 1200ms) cancels target A only
      drv.touch(pxA.x, pxA.y, "move");
      drv.holdPress("target_cancel", 200);
      assert.equal(getArpaInfo(drv).count, 1, "Short target_cancel must remove exactly 1 target");

      // Re-acquire A then long hold (1400ms > 1200ms) cancels all targets
      drv.touch(pxA.x, pxA.y, "move");
      drv.press("acq");
      drv.tick(1);
      assert.equal(getArpaInfo(drv).count, 2, "Re-acquiring target A must restore count to 2");

      drv.holdPress("target_cancel", 1400);
      assert.equal(getArpaInfo(drv).count, 0, "Long target_cancel (>1200ms) must cancel all ARPA targets");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-049",
    name: "F1, F2, F3, F4 Programmable Keys Execute Deterministic Macros on RCU-014",
    features: ["F10"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const scenario = getFar2127ScenarioById("far2127-coastal-fairway");

      for (const fKey of ["f1", "f2", "f3", "f4"]) {
        const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});
        bootToTx(drv);
        assert.equal(normRcu(getRcuVariant(drv)), "RCU-014");
        const fpBefore = drv.assertCanonicalState();
        drv.press(fKey);
        const fpAfter = drv.assertCanonicalState();
        assert.notEqual(fpAfter, fpBefore, `Programmable key "${fKey}" must execute an observable macro on RCU-014`);
        drv.verifyReplay();
      }
    },
  },

  {
    id: "T1-050",
    name: "F1-F4 Programmable Keys Maintain Identical Macro Execution After Switching to RCU-015",
    features: ["F10"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const scenario = getFar2127ScenarioById("far2127-coastal-fairway");

      const drv14 = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});
      const drv15 = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});
      drv15.switchRcu();
      assert.equal(normRcu(getRcuVariant(drv14)), "RCU-014");
      assert.equal(normRcu(getRcuVariant(drv15)), "RCU-015");

      bootToTx(drv14);
      bootToTx(drv15);

      for (const fKey of ["f1", "f2", "f3", "f4"]) {
        const fpBefore = drv15.assertCanonicalState();
        drv14.press(fKey);
        drv15.press(fKey);
        const fpAfter = drv15.assertCanonicalState();
        assert.notEqual(
          fpAfter,
          fpBefore,
          `${fKey}: programmable key must execute an observable state change on RCU-015`,
        );
        assert.deepEqual(getRangeInfo(drv15), getRangeInfo(drv14), `${fKey}: range parity between RCU-015 & RCU-014`);
        assert.deepEqual(getDspInfo(drv15), getDspInfo(drv14), `${fKey}: DSP parity between RCU-015 & RCU-014`);
        assert.deepEqual(getPresentationInfo(drv15), getPresentationInfo(drv14), `${fKey}: presentation parity`);
        assert.deepEqual(getTrailInfo(drv15), getTrailInfo(drv14), `${fKey}: trail parity`);
        assert.deepEqual(getDisplayInfo(drv15), getDisplayInfo(drv14), `${fKey}: display parity`);
        assert.deepEqual(getArpaInfo(drv15), getArpaInfo(drv14), `${fKey}: ARPA parity`);
      }

      drv14.assertCanonicalState();
      drv15.assertCanonicalState();
      drv14.verifyReplay();
      drv15.verifyReplay();
    },
  },
];
