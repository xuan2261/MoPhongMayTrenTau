/**
 * Tier 2 Opaque-Box E2E Suite 4: Measurement Tools (EBL1/2, VRM1/2, PI1-4),
 * Cursor, Marks, Own-Ship Outline & Radar Map Boundary / Edge-Case Tests.
 * Covers T2-107..T2-126 (20 tests: F21:5, F22:5, F23:5, F24:5; E09: T2-107, T2-112).
 * STRICT OPAQUE-BOX: ZERO top-level imports of src/devices/far2127/* or web/far2127/*.
 */
import assert from "node:assert/strict";
import {
  loadAdapter,
  loadModel,
  loadScenarios,
  loadSpec,
} from "./helpers/module-loader.mjs";
import {
  asBool,
  classifyHoldDurationMs,
  createFarBridgeDriver,
  fingerprint,
  getDisplayInfo,
  getMeasurementInfo,
  getMenuInfo,
  getPowerMode,
  getPresentationInfo,
  getRangeInfo,
} from "./helpers/session-driver.mjs";
import {
  buildSyntheticFarScenario,
} from "./helpers/signal-oracle.mjs";

export const TIER = 2;
export const SUITE = "tier2-measurement-marks-bounds";

function bootToTx(drv, {useSkipWarmup = true} = {}) {
  if (useSkipWarmup) {
    drv.fixture("skipWarmup", true);
    drv.holdPress("power", 150);
    if (getPowerMode(drv) === "warmup") {
      drv.tick(1);
    }
    if (getPowerMode(drv) !== "transmit") {
      drv.press("stby_tx");
    }
  } else {
    drv.powerOnToTransmit({fastWarmup: true});
  }
  assert.equal(getPowerMode(drv), "transmit", "FAR-2127 must reach transmit mode");
}

function unwrapSettingsObject(decoded) {
  if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
    if (decoded.settings && typeof decoded.settings === "object" && !Array.isArray(decoded.settings)) {
      return decoded.settings;
    }
    return decoded;
  }
  assert.fail(`decodeFar2127Settings must return a plain settings object, got ${typeof decoded}`);
}

/**
 * Anti-fragile settings patch helper handling BOTH throwing and null-returning codecs,
 * fingerprinted envelope codecs, AND f1-core-7 powerState==="off" restore gating.
 */
function patchSettingsSafe(drv, model, mutator, id = drv.targetId) {
  const encoded = model.encodeFar2127Settings(drv.state(id));
  const decoded = model.decodeFar2127Settings(encoded);
  assert.ok(
    decoded && typeof decoded === "object" && !Array.isArray(decoded) && decoded.ok !== false,
    "Freshly encoded settings must decode cleanly before patching",
  );
  const draft = structuredClone(decoded);
  const target = unwrapSettingsObject(draft);
  const keys = Object.keys(target).sort();
  mutator(target, keys, draft);

  let restoredPayload = null;
  let directOk = false;
  try {
    const candidate = model.decodeFar2127Settings(draft);
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate) && candidate.ok !== false) {
      restoredPayload = candidate;
      directOk = true;
    }
  } catch (err) {
    assert.equal(
      err instanceof ReferenceError || err instanceof SyntaxError,
      false,
      `patchSettingsSafe: unexpected code error decoding draft: ${err}`,
    );
    // Envelope codecs with integrity fingerprints require direct settings object restore
  }

  const prevMode = getPowerMode(drv, id);
  const settingsObj = directOk ? unwrapSettingsObject(restoredPayload) : target;
  if (prevMode !== "off") {
    try {
      return drv.restoreSettings(settingsObj, id);
    } catch (err) {
      assert.equal(
        err instanceof ReferenceError || err instanceof SyntaxError,
        false,
        `patchSettingsSafe: unexpected code error during restoreSettings: ${err}`,
      );
      // f1-core-7 enforces restore-settings only while powerState === "off"
      drv.powerOff(id);
      const res = drv.restoreSettings(settingsObj, id);
      if (prevMode === "transmit") {
        bootToTx(drv, {useSkipWarmup: true});
      } else if (prevMode === "standby") {
        drv.fixture("skipWarmup", true, id);
        drv.holdPress("power", 150, id);
      }
      return res;
    }
  }
  return drv.restoreSettings(settingsObj, id);
}

function findMatchingKey(obj, patterns) {
  if (!obj || typeof obj !== "object") return null;
  const keys = Object.keys(obj);
  for (const pat of patterns) {
    const hit = keys.find(k => (pat instanceof RegExp ? pat.test(k) : k === pat));
    if (hit) return hit;
  }
  return null;
}

function trySetSettingByCandidates(target, flatPatterns, nestedPaths, value) {
  const flatKey = findMatchingKey(target, flatPatterns);
  if (flatKey) {
    target[flatKey] = typeof value === "function" ? value(target[flatKey], flatKey, target) : value;
    return flatKey;
  }
  for (const [parentPats, childPats] of nestedPaths) {
    const pKey = findMatchingKey(target, parentPats);
    if (pKey && target[pKey] && typeof target[pKey] === "object" && !Array.isArray(target[pKey])) {
      const cKey = findMatchingKey(target[pKey], childPats);
      if (cKey) {
        target[pKey][cKey] = typeof value === "function" ? value(target[pKey][cKey], `${pKey}.${cKey}`, target[pKey]) : value;
        return `${pKey}.${cKey}`;
      }
    }
  }
  return null;
}

function setSettingByCandidates(target, flatPatterns, nestedPaths, value, label) {
  const hit = trySetSettingByCandidates(target, flatPatterns, nestedPaths, value);
  if (hit) return hit;
  assert.fail(`Required setting key for ${label} not found in encoded settings keys: [${Object.keys(target).sort().join(", ")}]`);
}

function assertCodecRejectedOrClamped(decodeFn, payload, validateClampedFn, label) {
  let threw = false;
  let result;
  try {
    result = decodeFn(payload);
  } catch (err) {
    assert.equal(err instanceof ReferenceError || err instanceof SyntaxError, false, `${label}: unexpected code error ${err}`);
    threw = true;
  }
  assert.equal(({}).polluted, undefined, `${label}: Object.prototype must never be polluted`);
  if (threw) return {rejected: true, result: null};
  if (result === null || result === undefined || result === false || (typeof result === "object" && result.ok === false)) {
    return {rejected: true, result};
  }
  if (typeof validateClampedFn === "function") {
    validateClampedFn(unwrapSettingsObject(result));
    return {rejected: false, result};
  }
  assert.fail(`${label}: expected decodeFar2127Settings to reject payload, but returned ${JSON.stringify(result)}`);
}

function buildSignedSettingsPayload(encoded, mutator, strategy) {
  const isStr = typeof encoded === "string";
  const root = isStr ? JSON.parse(encoded) : structuredClone(encoded);
  const hasInner = root && typeof root === "object" && root.settings && typeof root.settings === "object" && !Array.isArray(root.settings);
  const target = hasInner ? root.settings : root;
  mutator(target, root);
  // Preserve JS-typed mutated target for direct restoreSettings() verification
  const mutatedTarget = structuredClone(target);

  let envelopeObj;
  if (strategy === "signedWhole") {
    const {contentFingerprint: _unused, ...rawBody} = root;
    const body = isStr ? JSON.parse(JSON.stringify(rawBody)) : rawBody;
    envelopeObj = {...body, contentFingerprint: fingerprint(body)};
  } else if (strategy === "signedInner" && hasInner) {
    const {contentFingerprint: _unused, ...rawBody} = root;
    const body = isStr ? JSON.parse(JSON.stringify(rawBody)) : rawBody;
    envelopeObj = {...body, contentFingerprint: fingerprint(body.settings)};
  } else if (strategy === "rawInner" && hasInner) {
    envelopeObj = isStr ? JSON.parse(JSON.stringify(root.settings)) : root.settings;
  } else {
    envelopeObj = isStr ? JSON.parse(JSON.stringify(root)) : root;
  }
  return {
    payload: isStr ? JSON.stringify(envelopeObj) : envelopeObj,
    target: mutatedTarget,
  };
}

function detectSignedSettingsStrategy(model, encoded, positiveMutator, verifyPositiveFn, label) {
  let lastErr = null;
  for (const strategy of ["signedWhole", "signedInner", "rawRoot", "rawInner"]) {
    try {
      const {payload} = buildSignedSettingsPayload(encoded, positiveMutator, strategy);
      const decoded = model.decodeFar2127Settings(payload);
      if (decoded && typeof decoded === "object" && !Array.isArray(decoded) && decoded.ok !== false) {
        const unwrapped = unwrapSettingsObject(decoded);
        if (typeof verifyPositiveFn === "function") verifyPositiveFn(unwrapped);
        return {strategy, decoded: unwrapped};
      }
    } catch (err) {
      assert.equal(
        err instanceof ReferenceError || err instanceof SyntaxError,
        false,
        `${label}: unexpected code error probing signing strategy ${strategy}: ${err}`,
      );
      lastErr = err;
    }
  }
  assert.fail(
    `${label}: signed positive control failed across all signing strategies${lastErr ? ` (${lastErr.message})` : ""}`,
  );
}

function stepRangeTo(drv, targetNm) {
  for (let i = 0; i < 25; i++) {
    const cur = getRangeInfo(drv).rangeNm;
    if (cur !== null && Math.abs(cur - targetNm) < 1e-6) return cur;
    if (cur === null || cur < targetNm) {
      drv.press("range_plus");
    } else {
      drv.press("range_minus");
    }
  }
  const finalRange = getRangeInfo(drv).rangeNm;
  assert.ok(
    finalRange !== null && Math.abs(finalRange - targetNm) < 1e-6,
    `Expected to reach range ${targetNm} NM, ended at ${finalRange} NM`,
  );
  return finalRange;
}

function pickNum(...vals) {
  return vals.find(v => typeof v === "number" && Number.isFinite(v)) ?? null;
}

/** Probe readers supporting BOTH flat probeFar2127 fields AND nested getMeasurementInfo objects */
function readEbl(drv, idx = 1) {
  const p = drv.probe() ?? {};
  const m = getMeasurementInfo(drv);
  const raw = idx === 1 ? m.ebl1 : m.ebl2;
  const obj = raw && typeof raw === "object" ? raw : {};
  const activeKey = idx === 1 ? "ebl1Active" : "ebl2Active";
  const degKey = idx === 1 ? "ebl1Deg" : "ebl2Deg";
  const refKey = idx === 1 ? "ebl1Ref" : "ebl2Ref";
  return {
    active: asBool(p[activeKey] ?? obj.active ?? obj.enabled ?? obj.on ?? obj.visible, false),
    bearingDeg: pickNum(p[degKey], obj.bearingDeg, obj.bearing, obj.valueDeg, obj.angleDeg, obj.deg),
    mode: p[refKey] ?? obj.mode ?? obj.ref ?? obj.reference ?? obj.bearingMode ?? null,
  };
}

function readEblOffset(drv) {
  const p = drv.probe() ?? {};
  const raw = getMeasurementInfo(drv).eblOffset;
  const obj = raw && typeof raw === "object" ? raw : {};
  const origin = obj.origin && typeof obj.origin === "object" ? obj.origin : obj;
  const active = asBool(
    p.eblOffsetActive ?? (typeof raw === "boolean" ? raw : (obj.active ?? obj.enabled ?? obj.on ?? obj.offset)),
    false,
  );
  return {
    active,
    dxNm: pickNum(p.eblOffsetDxNm, obj.dxNm, origin.dxNm, obj.offsetXNm, origin.xNm),
    dyNm: pickNum(p.eblOffsetDyNm, obj.dyNm, origin.dyNm, obj.offsetYNm, origin.yNm),
    lat: pickNum(p.eblOffsetLat, obj.lat, origin.lat, obj.originLat),
    lon: pickNum(p.eblOffsetLon, obj.lon, origin.lon, obj.originLon),
    rangeNm: pickNum(p.eblOffsetRangeNm, obj.rangeNm, origin.rangeNm, obj.offsetRangeNm),
    bearingDeg: pickNum(p.eblOffsetBearingDeg, obj.bearingDeg, origin.bearingDeg, obj.offsetBearingDeg),
    x: pickNum(p.eblOffsetX, obj.x, origin.x, obj.originX),
    y: pickNum(p.eblOffsetY, obj.y, origin.y, obj.originY),
    normR: pickNum(p.eblOffsetNormR, obj.normR, origin.normR, obj.ppiNormR),
  };
}

function readVrm(drv, idx = 1) {
  const p = drv.probe() ?? {};
  const m = getMeasurementInfo(drv);
  const raw = idx === 1 ? m.vrm1 : m.vrm2;
  const obj = raw && typeof raw === "object" ? raw : {};
  const activeKey = idx === 1 ? "vrm1Active" : "vrm2Active";
  const nmKey = idx === 1 ? "vrm1Nm" : "vrm2Nm";
  return {
    active: asBool(p[activeKey] ?? obj.active ?? obj.enabled ?? obj.on ?? obj.visible, false),
    rangeNm: pickNum(p[nmKey], obj.rangeNm, obj.nm, obj.range, obj.valueNm, obj.value),
  };
}

function readPiInfo(drv) {
  const p = drv.probe() ?? {};
  const raw = getMeasurementInfo(drv).pi;
  const obj = raw && typeof raw === "object" ? raw : {};
  const sets = Array.isArray(obj.sets)
    ? obj.sets
    : Array.isArray(obj.lines)
      ? obj.lines
      : Array.isArray(obj.piSets)
        ? obj.piSets
        : [obj.pi1, obj.pi2, obj.pi3, obj.pi4].filter(Boolean);
  const activeSets = sets.filter(s => s && asBool(s.active ?? s.enabled ?? s.on ?? s.visible, false));
  const flatActiveSet = p.piActiveSet !== undefined ? String(p.piActiveSet).toUpperCase() : null;
  const flatActive = flatActiveSet !== null ? (flatActiveSet !== "OFF" && flatActiveSet !== "" && flatActiveSet !== "NONE") : null;
  const active = flatActive !== null ? flatActive : asBool(obj.active ?? obj.enabled ?? obj.on ?? obj.visible, activeSets.length > 0);
  return {
    active,
    activeSet: flatActiveSet,
    activeCount: activeSets.length,
    lineCount: pickNum(p.piLineCount, obj.lineCount, obj.linesPerSet, obj.numLines, obj.count, activeSets[0]?.lineCount),
    sets,
    intervalNm: pickNum(p.piIntervalNm, obj.intervalNm, obj.spacingNm, activeSets[0]?.intervalNm, sets[0]?.intervalNm),
    bearingDeg: pickNum(p.piBearingDeg, obj.bearingDeg, activeSets[0]?.bearingDeg, sets[0]?.bearingDeg),
    mode: p.piBearingRef ?? obj.mode ?? obj.bearingMode ?? obj.ref ?? activeSets[0]?.mode ?? null,
  };
}

function readCursor(drv) {
  const p = drv.probe() ?? {};
  const raw = getMeasurementInfo(drv).cursor;
  const obj = raw && typeof raw === "object" ? raw : {};
  return {
    x: pickNum(p.cursorXPx, obj.x, obj.screenX, obj.px),
    y: pickNum(p.cursorYPx, obj.y, obj.screenY, obj.py),
    rangeNm: pickNum(p.cursorRangeNm, obj.rangeNm, obj.range, obj.nm),
    bearingDeg: pickNum(p.cursorBearingDeg, obj.bearingDeg, obj.bearing, obj.trueBearingDeg, obj.relBearingDeg),
    lat: pickNum(p.cursorLat, obj.lat, obj.latitude),
    lon: pickNum(p.cursorLon, obj.lon, obj.longitude),
    region: p.cursorRegion ?? obj.region ?? null,
    gpsValid: p.gpsValid !== undefined ? asBool(p.gpsValid) : (obj.gpsValid !== undefined ? asBool(obj.gpsValid) : null),
  };
}

function readDropMarkCount(drv) {
  const p = drv.probe() ?? {};
  if (typeof p.dropMarkCount === "number" && Number.isFinite(p.dropMarkCount)) {
    return p.dropMarkCount;
  }
  const rawMarks = getMeasurementInfo(drv).marks;
  if (Array.isArray(rawMarks)) return rawMarks.length;
  for (const k of ["originMarks", "dropMarks", "items"]) {
    if (Array.isArray(rawMarks?.[k])) return rawMarks[k].length;
  }
  return 0;
}

function hasDetachedOrigin(off, geom) {
  if (off.dxNm !== null && off.dyNm !== null && Math.hypot(off.dxNm, off.dyNm) > 1e-4) return true;
  if (off.rangeNm !== null && off.rangeNm > 1e-4) return true;
  if (off.x !== null && off.y !== null && Math.hypot(off.x - geom.ppiCenterX, off.y - geom.ppiCenterY) > 5) return true;
  if (off.lat !== null && off.lon !== null) return true;
  return false;
}

export const TESTS = [
  // =========================================================================
  // Feature F21: Dual Electronic Bearing Lines (EBL1, EBL2) & EBL OFFSET
  // =========================================================================
  {
    id: "T2-107",
    name: "EBL OFFSET Origin Persistence Across Range Changes & Clean Second-Press Reset to Ownship",
    features: ["F21"],
    edgeCases: ["E09"],
    async run() {
      const [{FAR2127_SCREEN_GEOMETRY}, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv, {useSkipWarmup: true});
      stepRangeTo(drv, 6);

      drv.press("ebl_on");
      assert.equal(readEbl(drv, 1).active, true, "EBL1 must activate before EBL OFFSET");

      const offX = FAR2127_SCREEN_GEOMETRY.ppiCenterX + 120;
      const offY = FAR2127_SCREEN_GEOMETRY.ppiCenterY - 90;
      drv.touch(offX, offY, "move");
      drv.press("ebl_offset");

      const off1 = readEblOffset(drv);
      assert.equal(off1.active, true, "EBL OFFSET must become active on first ebl_offset press inside PPI");
      assert.equal(
        hasDetachedOrigin(off1, FAR2127_SCREEN_GEOMETRY),
        true,
        `EBL OFFSET must record a non-zero detached origin, got ${JSON.stringify(off1)}`,
      );

      // Step range up (12 NM) and down (3 NM) -> offset origin must persist cleanly
      stepRangeTo(drv, 12);
      const offUp = readEblOffset(drv);
      assert.equal(offUp.active, true, "EBL OFFSET must persist when stepping range UP to 12 NM");
      assert.equal(hasDetachedOrigin(offUp, FAR2127_SCREEN_GEOMETRY), true, "Detached origin must remain finite after range UP");
      if (off1.rangeNm !== null && offUp.rangeNm !== null) {
        assert.ok(Math.abs(offUp.rangeNm - off1.rangeNm) < 0.05, "Physical offset rangeNm must stay invariant on range UP");
      }

      stepRangeTo(drv, 3);
      const offDown = readEblOffset(drv);
      assert.equal(offDown.active, true, "EBL OFFSET must persist when stepping range DOWN to 3 NM");
      assert.equal(hasDetachedOrigin(offDown, FAR2127_SCREEN_GEOMETRY), true, "Detached origin must remain finite after range DOWN");

      // Second press resets origin back to ownship
      drv.press("ebl_offset");
      const offReset = readEblOffset(drv);
      assert.equal(offReset.active, false, "Second ebl_offset press must reset EBL OFFSET cleanly to ownship");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T2-108",
    name: "EBL1 & EBL2 000.0/359.9 Degree Wrap-Around Bounds (CW Over 360 & CCW Below 0)",
    features: ["F21"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([loadAdapter(), loadScenarios()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv, {useSkipWarmup: true});

      drv.press("ebl_on");
      const e1Start = readEbl(drv, 1);
      assert.equal(e1Start.active, true, "EBL1 must activate on ebl_on");

      let sawHighCw = false;
      let sawLowCw = false;
      let movedCw = false;
      for (let i = 0; i < 40; i++) {
        drv.rotate("ebl", 20);
        const cur = readEbl(drv, 1);
        assert.ok(cur.bearingDeg !== null && Number.isFinite(cur.bearingDeg), `EBL1 CW step ${i} must have finite bearing`);
        assert.ok(cur.bearingDeg >= 0 && cur.bearingDeg < 360, `EBL1 bearing out of [0, 360): ${cur.bearingDeg}`);
        assert.equal(Object.is(cur.bearingDeg, -0), false, "EBL1 bearing must never be -0");
        if (cur.bearingDeg !== e1Start.bearingDeg) movedCw = true;
        if (cur.bearingDeg >= 300) sawHighCw = true;
        if (cur.bearingDeg <= 60) sawLowCw = true;
      }
      assert.equal(movedCw, true, "Rotating EBL CW must change EBL1 bearing");
      assert.ok(sawHighCw && sawLowCw, "EBL1 CW rotation must wrap cleanly across 359.9 -> 000.0");

      // Sweep CCW below 0
      let sawHighCcw = false;
      let sawLowCcw = false;
      for (let i = 0; i < 40; i++) {
        drv.rotate("ebl", -20);
        const cur = readEbl(drv, 1);
        assert.ok(cur.bearingDeg !== null && cur.bearingDeg >= 0 && cur.bearingDeg < 360, `EBL1 CCW bearing out of [0, 360): ${cur.bearingDeg}`);
        assert.equal(Object.is(cur.bearingDeg, -0), false, "EBL1 CCW bearing must never be -0");
        if (cur.bearingDeg >= 300) sawHighCcw = true;
        if (cur.bearingDeg <= 60) sawLowCcw = true;
      }
      assert.ok(sawHighCcw && sawLowCcw, "EBL1 CCW rotation must wrap cleanly across 000.0 -> 359.9");

      // Activate EBL2 and sweep independently without altering EBL1
      const e1Frozen = readEbl(drv, 1).bearingDeg;
      drv.press("ebl_on");
      assert.equal(readEbl(drv, 2).active, true, "Second ebl_on press must activate EBL2");
      const e2Init = readEbl(drv, 2).bearingDeg;
      let e2Moved = false;
      for (let i = 0; i < 30; i++) {
        drv.rotate("ebl", i < 15 ? 20 : -20);
        const e1Now = readEbl(drv, 1).bearingDeg;
        const e2Now = readEbl(drv, 2).bearingDeg;
        assert.ok(e2Now !== null && e2Now >= 0 && e2Now < 360, `EBL2 bearing out of [0, 360): ${e2Now}`);
        assert.equal(e1Now, e1Frozen, "Adjusting active EBL2 must not alter EBL1 bearing");
        if (e2Now !== e2Init) e2Moved = true;
      }
      assert.equal(e2Moved, true, "Rotating EBL while EBL2 is active must move EBL2");
      drv.assertCanonicalState();
    },
  },

  {
    id: "T2-109",
    name: "EBL Rotary/Analog Lockout While OFF/WARMUP, TX Wrap/Slot-2 Bounds & Dual-Slot ebl_off Idempotency",
    features: ["F21"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([loadAdapter(), loadScenarios()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});

      // (1) Powered OFF lockout: rotary, analog, push & ebl_on must never power on or activate EBL1/EBL2
      assert.equal(getPowerMode(drv), "off");
      drv.rotate("ebl", 15);
      drv.rotate("ebl", -15);
      drv.analog("ebl", 120);
      drv.push("ebl");
      drv.press("ebl_on");
      assert.equal(getPowerMode(drv), "off", "EBL inputs while OFF must keep radar powered OFF");
      assert.equal(readEbl(drv, 1).active, false, "EBL1 must remain OFF while powered OFF");
      assert.equal(readEbl(drv, 2).active, false, "EBL2 must remain OFF while powered OFF");

      // (2) Magnetron WARMUP lockout: rotary, analog & ebl_on must remain blocked
      drv.fixture("fastWarmup", true);
      drv.holdPress("power", 150);
      assert.equal(getPowerMode(drv), "warmup", "Short power press must enter warmup");
      drv.rotate("ebl", 15);
      drv.analog("ebl", 120);
      drv.press("ebl_on");
      assert.equal(getPowerMode(drv), "warmup", "EBL inputs during WARMUP must keep radar in warmup");
      assert.equal(readEbl(drv, 1).active, false, "EBL1 must remain OFF during WARMUP");
      assert.equal(readEbl(drv, 2).active, false, "EBL2 must remain OFF during WARMUP");

      // (3) Enter TX: assert strict [0, 360) wrap bounds, no -0, and EBL2 slot isolation BEFORE any ebl_off
      drv.tick(5);
      assert.equal(getPowerMode(drv), "standby", "Completing fastWarmup must reach standby");
      drv.press("stby_tx");
      assert.equal(getPowerMode(drv), "transmit", "stby_tx must reach transmit");
      assert.equal(readEbl(drv, 1).active, false, "EBL1 must start OFF upon entering TX");
      assert.equal(readEbl(drv, 2).active, false, "EBL2 must start OFF upon entering TX");

      drv.rotate("ebl", 15);
      drv.rotate("ebl", -15);
      drv.analog("ebl", -45);
      drv.analog("ebl", 725);
      const e1 = readEbl(drv, 1);
      assert.ok(
        e1.bearingDeg !== null && Number.isFinite(e1.bearingDeg) && e1.bearingDeg >= 0 && e1.bearingDeg < 360 && !Object.is(e1.bearingDeg, -0),
        `EBL1 bearing must stay finite in [0, 360) without -0 after rotary/analog sweep, got ${e1.bearingDeg}`,
      );
      assert.equal(readEbl(drv, 2).active, false, "Rotating/setting EBL1 must never ghost-activate or corrupt EBL2");

      // (4) Dual-slot ebl_off tear-down & idempotency
      if (!readEbl(drv, 1).active) drv.press("ebl_on");
      drv.press("ebl_on");
      assert.equal(readEbl(drv, 1).active, true, "EBL1 must be active before dual-slot tear-down");
      assert.equal(readEbl(drv, 2).active, true, "EBL2 must be active before dual-slot tear-down");

      drv.press("ebl_off");
      const activeAfterFirstOff = (readEbl(drv, 1).active ? 1 : 0) + (readEbl(drv, 2).active ? 1 : 0);
      assert.equal(activeAfterFirstOff, 1, "First ebl_off press must deactivate exactly one active EBL slot");

      drv.press("ebl_off");
      assert.equal(readEbl(drv, 1).active, false, "Second ebl_off press must leave EBL1 OFF");
      assert.equal(readEbl(drv, 2).active, false, "Second ebl_off press must leave EBL2 OFF");

      // Extra ebl_off presses when already OFF must be idempotent no-ops
      drv.press("ebl_off");
      drv.press("ebl_off");
      assert.equal(readEbl(drv, 1).active, false, "Idempotent ebl_off must keep EBL1 OFF");
      assert.equal(readEbl(drv, 2).active, false, "Idempotent ebl_off must keep EBL2 OFF");
      assert.equal(readEblOffset(drv).active, false, "EBL OFFSET must remain OFF when both EBL slots are OFF");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T2-110",
    name: "EBL True Bearing Mode Degrades Safely to Relative Under headingSensorFault",
    features: ["F21"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_BOXES}, {FAR2127_ADAPTER}] = await Promise.all([loadSpec(), loadAdapter()]);
      const scen = buildSyntheticFarScenario({ownshipHdgDeg: 75, ownshipSogKn: 10});
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv, {useSkipWarmup: true});

      // Switch presentation to North-Up so True bearing mode is valid
      for (let i = 0; i < 8; i++) {
        const pm = String(getPresentationInfo(drv).presentationMode ?? "").toUpperCase();
        if (pm.includes("NU") || pm.includes("NORTH")) break;
        drv.press("mode");
      }
      drv.press("ebl_on");
      drv.rotate("ebl", 12);
      const eBefore = readEbl(drv, 1);
      assert.equal(eBefore.active, true, "EBL1 must be active");
      if (eBefore.mode && /^R/i.test(String(eBefore.mode))) {
        drv.clickScreenBox("ebl1", FAR2127_SCREEN_BOXES);
      }

      drv.fixture("headingSensorFault", true);
      drv.tick(2);

      const pFault = drv.probe();
      const presFault = getPresentationInfo(drv);
      const eFault = readEbl(drv, 1);
      assert.equal(eFault.active, true, "EBL1 must remain active during headingSensorFault");
      assert.ok(
        eFault.bearingDeg !== null && Number.isFinite(eFault.bearingDeg) && eFault.bearingDeg >= 0 && eFault.bearingDeg < 360,
        `EBL1 bearing must remain finite in [0, 360) during headingSensorFault, got ${eFault.bearingDeg}`,
      );
      const degradedMode = eFault.mode ? /^R/i.test(String(eFault.mode)) : false;
      const hdgInvalid = pFault.hdgValid === false || presFault.headingValid === false;
      assert.ok(
        degradedMode || hdgInvalid,
        `headingSensorFault must degrade EBL True mode to Relative or flag hdgValid=false (mode=${eFault.mode}, hdgValid=${pFault.hdgValid})`,
      );
      drv.assertCanonicalState();

      // Clear fault and verify clean recovery
      drv.fixture("headingSensorFault", false);
      drv.tick(2);
      const eRec = readEbl(drv, 1);
      assert.equal(eRec.active, true, "EBL1 must remain active after clearing headingSensorFault");
      assert.ok(eRec.bearingDeg !== null && Number.isFinite(eRec.bearingDeg), "EBL1 bearing must remain finite after recovery");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T2-111",
    name: "EBL OFFSET Blocked While OFF/WARMUP, Non-TX Safe in STBY & Clamped/Rejected Outside PPI Circle",
    features: ["F21"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_GEOMETRY, hitTestFar2127Screen}, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});

      // (1) Powered OFF lockout: ebl_on, ebl_offset, keypad("1") must remain blocked
      assert.equal(getPowerMode(drv), "off");
      drv.press("ebl_on");
      drv.press("ebl_offset");
      drv.keypad("1");
      assert.equal(getPowerMode(drv), "off", "EBL OFFSET controls while OFF must not power on radar");
      assert.equal(readEbl(drv, 1).active, false, "EBL1 must stay OFF while radar is powered OFF");
      assert.equal(readEblOffset(drv).active, false, "EBL OFFSET must stay OFF while radar is powered OFF");

      // (2) Magnetron WARMUP lockout: moving cursor inside PPI + ebl_on/ebl_offset/keypad("1") must stay blocked
      drv.fixture("fastWarmup", true);
      drv.holdPress("power", 150);
      assert.equal(getPowerMode(drv), "warmup", "Short power press must enter warmup");
      drv.touch(620, 400, "move");
      drv.press("ebl_on");
      drv.press("ebl_offset");
      drv.keypad("1");
      assert.equal(getPowerMode(drv), "warmup", "EBL OFFSET inputs during WARMUP must keep radar in warmup");
      assert.equal(readEbl(drv, 1).active, false, "EBL1 must stay OFF during WARMUP");
      assert.equal(readEblOffset(drv).active, false, "EBL OFFSET must stay OFF during WARMUP");

      // (3) Standby non-TX safety: never leaks TX or increments txTimeSec; if offset activates in STBY, resets cleanly
      drv.tick(5);
      assert.equal(getPowerMode(drv), "standby");
      drv.press("ebl_offset");
      assert.equal(getPowerMode(drv), "standby", "ebl_offset in STBY must never leak into transmit mode");
      assert.equal(drv.probe().txTimeSec, 0, "ebl_offset in STBY must never increment txTimeSec");
      if (readEblOffset(drv).active) {
        drv.press("ebl_offset");
        assert.equal(readEblOffset(drv).active, false, "Second ebl_offset press in STBY must reset cleanly to OFF");
      }

      // (4) Enter TX and test both genuine outside-PPI (5, 500) AND off-PPI box (1220, 980) coordinates
      drv.press("stby_tx");
      assert.equal(getPowerMode(drv), "transmit");
      if (!readEbl(drv, 1).active) drv.press("ebl_on");
      assert.equal(readEbl(drv, 1).active, true, "EBL1 must be active in TX");

      assert.equal(hitTestFar2127Screen(5, 500).region, "outside", "(5, 500) must lie in outside region");
      assert.notEqual(hitTestFar2127Screen(1220, 980).region, "ppi", "(1220, 980) must lie outside PPI circle");

      const activeScale = getRangeInfo(drv).rangeNm ?? 6;
      for (const [x, y, label] of [
        [5, 500, "outside-region (5,500)"],
        [1220, 980, "off-PPI box (1220,980)"],
      ]) {
        drv.touch(x, y, "move");
        drv.press("ebl_offset");
        const offOut = readEblOffset(drv);
        if (offOut.active) {
          if (offOut.normR !== null) {
            assert.ok(offOut.normR <= 1.0 + 1e-6, `${label}: clamped EBL OFFSET normR must stay <= 1.0, got ${offOut.normR}`);
          }
          if (offOut.rangeNm !== null) {
            assert.ok(offOut.rangeNm <= activeScale + 1e-6, `${label}: clamped EBL OFFSET rangeNm (${offOut.rangeNm}) must stay <= active scale (${activeScale})`);
          }
          if (offOut.x !== null && offOut.y !== null) {
            const distPx = Math.hypot(offOut.x - FAR2127_SCREEN_GEOMETRY.ppiCenterX, offOut.y - FAR2127_SCREEN_GEOMETRY.ppiCenterY);
            assert.ok(distPx <= FAR2127_SCREEN_GEOMETRY.ppiRadius + 1, `${label}: clamped EBL OFFSET pixel radius (${distPx}) must stay inside PPI (${FAR2127_SCREEN_GEOMETRY.ppiRadius})`);
          }
          drv.press("ebl_offset");
          assert.equal(readEblOffset(drv).active, false, `${label}: second ebl_offset press must reset offset cleanly`);
        } else {
          assert.equal(offOut.active, false, `${label}: outside-PPI cursor cleanly rejected EBL OFFSET`);
        }
      }
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // =========================================================================
  // Feature F22: Dual Variable Range Markers (VRM1, VRM2)
  // =========================================================================
  {
    id: "T2-112",
    name: "VRM1 Linked to EBL OFFSET Origin Persists Across Scale Changes & Unlinks Cleanly on Reset",
    features: ["F22"],
    edgeCases: ["E09"],
    async run() {
      const [{FAR2127_SCREEN_GEOMETRY}, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv, {useSkipWarmup: true});
      stepRangeTo(drv, 6);

      drv.press("ebl_on");
      drv.press("vrm_on");
      drv.rotate("vrm", 10);
      const vBefore = readVrm(drv, 1);
      assert.equal(vBefore.active, true, "VRM1 must activate on vrm_on");
      assert.ok(vBefore.rangeNm !== null && vBefore.rangeNm > 0, `VRM1 must have positive rangeNm, got ${vBefore.rangeNm}`);

      drv.touch(FAR2127_SCREEN_GEOMETRY.ppiCenterX + 100, FAR2127_SCREEN_GEOMETRY.ppiCenterY - 80, "move");
      drv.press("ebl_offset");

      assert.equal(readEblOffset(drv).active, true, "EBL OFFSET must be active when linking with VRM1");
      assert.equal(readVrm(drv, 1).active, true, "VRM1 must remain active when linked to EBL OFFSET origin");

      // Step scale up to 12 NM and down to 1.5 NM -> VRM1 stays active and bounded
      stepRangeTo(drv, 12);
      const vUp = readVrm(drv, 1);
      assert.equal(readEblOffset(drv).active, true, "EBL OFFSET must persist on range step UP");
      assert.equal(vUp.active, true);
      assert.ok(vUp.rangeNm !== null && vUp.rangeNm >= 0 && vUp.rangeNm <= 12 + 1e-6);

      stepRangeTo(drv, 1.5);
      const vDown = readVrm(drv, 1);
      assert.equal(readEblOffset(drv).active, true, "EBL OFFSET must persist on range step DOWN");
      assert.equal(vDown.active, true);
      assert.ok(vDown.rangeNm !== null && vDown.rangeNm >= 0 && vDown.rangeNm <= 1.5 + 1e-6, `VRM1 must stay within 1.5 NM scale, got ${vDown.rangeNm}`);

      // Reset EBL OFFSET -> unlinks cleanly to ownship while VRM1 stays valid
      drv.press("ebl_offset");
      assert.equal(readEblOffset(drv).active, false, "Second ebl_offset press must unlink/reset offset to ownship");
      const vAfterReset = readVrm(drv, 1);
      assert.equal(vAfterReset.active, true, "VRM1 must stay active after EBL OFFSET reset");
      assert.ok(vAfterReset.rangeNm !== null && vAfterReset.rangeNm >= 0 && vAfterReset.rangeNm <= 1.5 + 1e-6);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T2-113",
    name: "VRM1 & VRM2 Lower/Upper Range Bounds Clamp Strictly to [0, activeRangeNm]",
    features: ["F22"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([loadAdapter(), loadScenarios()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv, {useSkipWarmup: true});
      const scaleNm = stepRangeTo(drv, 6);

      drv.press("vrm_on");
      assert.equal(readVrm(drv, 1).active, true, "VRM1 must activate");

      // Extreme CCW -> lower clamp at >= 0, never -0
      drv.rotate("vrm", -120);
      const v1Min = readVrm(drv, 1);
      assert.ok(v1Min.rangeNm !== null && v1Min.rangeNm >= 0, `VRM1 must not go below 0, got ${v1Min.rangeNm}`);
      assert.equal(Object.is(v1Min.rangeNm, -0), false, "VRM1 rangeNm must never be -0");

      // Extreme CW -> upper clamp at <= activeRangeNm
      drv.rotate("vrm", 300);
      const v1Max = readVrm(drv, 1);
      assert.ok(v1Max.rangeNm !== null && v1Max.rangeNm <= scaleNm + 1e-6, `VRM1 must clamp <= ${scaleNm} NM, got ${v1Max.rangeNm}`);
      assert.ok(v1Max.rangeNm > scaleNm * 0.5, `Extreme CW rotation must move VRM1 toward upper bound, got ${v1Max.rangeNm}`);

      // Repeat for VRM2 independently without corrupting VRM1
      const v1Snapshot = v1Max.rangeNm;
      drv.press("vrm_on");
      assert.equal(readVrm(drv, 2).active, true, "Second vrm_on must activate VRM2");

      drv.rotate("vrm", -120);
      const v2Min = readVrm(drv, 2);
      assert.ok(v2Min.rangeNm !== null && v2Min.rangeNm >= 0 && !Object.is(v2Min.rangeNm, -0), `VRM2 lower clamp invalid: ${v2Min.rangeNm}`);

      drv.rotate("vrm", 300);
      const v2Max = readVrm(drv, 2);
      assert.ok(v2Max.rangeNm !== null && v2Max.rangeNm <= scaleNm + 1e-6, `VRM2 must clamp <= ${scaleNm} NM, got ${v2Max.rangeNm}`);
      assert.equal(readVrm(drv, 1).rangeNm, v1Snapshot, "Adjusting VRM2 must not alter VRM1 rangeNm");

      drv.assertCanonicalState();
    },
  },

  {
    id: "T2-114",
    name: "VRM Range Clamps Automatically When Stepping Down From 24 NM to 0.125 NM",
    features: ["F22"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([loadAdapter(), loadScenarios()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv, {useSkipWarmup: true});
      stepRangeTo(drv, 24);

      drv.press("vrm_on");
      drv.rotate("vrm", 120);
      const vHigh = readVrm(drv, 1);
      assert.ok(vHigh.rangeNm !== null && vHigh.rangeNm >= 6.0, `VRM1 on 24 NM scale should reach >= 6 NM, got ${vHigh.rangeNm}`);

      stepRangeTo(drv, 0.125);
      const vClamped = readVrm(drv, 1);
      assert.equal(vClamped.active, true, "VRM1 must stay active after stepping down to 0.125 NM");
      assert.ok(
        vClamped.rangeNm !== null && vClamped.rangeNm >= 0 && vClamped.rangeNm <= 0.125 + 1e-6,
        `VRM1 must clamp to <= 0.125 NM on minimum scale, got ${vClamped.rangeNm}`,
      );
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T2-115",
    name: "VRM Rotary/Analog Lockout While OFF/WARMUP, TX Clamp/Slot-2 Bounds & Dual-Slot vrm_off Idempotency",
    features: ["F22"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([loadAdapter(), loadScenarios()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});

      // (1) Powered OFF lockout: rotary, analog, push & vrm_on must never power on or activate VRM1/VRM2
      assert.equal(getPowerMode(drv), "off");
      drv.rotate("vrm", 10);
      drv.rotate("vrm", -10);
      drv.analog("vrm", 3.5);
      drv.push("vrm");
      drv.press("vrm_on");
      assert.equal(getPowerMode(drv), "off", "VRM inputs while OFF must keep radar powered OFF");
      assert.equal(readVrm(drv, 1).active, false, "VRM1 must remain OFF while powered OFF");
      assert.equal(readVrm(drv, 2).active, false, "VRM2 must remain OFF while powered OFF");

      // (2) Magnetron WARMUP lockout: rotary, analog & vrm_on must remain blocked
      drv.fixture("fastWarmup", true);
      drv.holdPress("power", 150);
      assert.equal(getPowerMode(drv), "warmup", "Short power press must enter warmup");
      drv.rotate("vrm", 10);
      drv.analog("vrm", 3.5);
      drv.press("vrm_on");
      assert.equal(getPowerMode(drv), "warmup", "VRM inputs during WARMUP must keep radar in warmup");
      assert.equal(readVrm(drv, 1).active, false, "VRM1 must remain OFF during WARMUP");
      assert.equal(readVrm(drv, 2).active, false, "VRM2 must remain OFF during WARMUP");

      // (3) Enter TX: assert strict [0, scaleNm] clamp bounds, no -0, and VRM2 slot isolation IMMEDIATELY BEFORE any vrm_off
      drv.tick(5);
      assert.equal(getPowerMode(drv), "standby", "Completing fastWarmup must reach standby");
      drv.press("stby_tx");
      assert.equal(getPowerMode(drv), "transmit", "stby_tx must reach transmit");
      const scaleNm = getRangeInfo(drv).rangeNm;
      assert.ok(scaleNm !== null && scaleNm > 0, `Active range scale must be positive, got ${scaleNm}`);
      assert.equal(readVrm(drv, 1).active, false, "VRM1 must start OFF upon entering TX");
      assert.equal(readVrm(drv, 2).active, false, "VRM2 must start OFF upon entering TX");

      drv.rotate("vrm", 10);
      drv.rotate("vrm", -10);
      drv.analog("vrm", -50);
      drv.analog("vrm", 500);
      const v1 = readVrm(drv, 1);
      assert.ok(
        v1.rangeNm !== null && Number.isFinite(v1.rangeNm) && v1.rangeNm >= 0 && v1.rangeNm <= scaleNm + 1e-6 && !Object.is(v1.rangeNm, -0),
        `VRM1 rangeNm must stay finite in [0, ${scaleNm}] without -0 after rotary/analog sweep, got ${v1.rangeNm}`,
      );
      assert.equal(readVrm(drv, 2).active, false, "Rotating/setting VRM1 must never ghost-activate or corrupt VRM2");

      // (4) Dual-slot vrm_off tear-down & idempotency
      if (!readVrm(drv, 1).active) drv.press("vrm_on");
      drv.press("vrm_on");
      assert.equal(readVrm(drv, 1).active, true, "VRM1 must be active before dual-slot tear-down");
      assert.equal(readVrm(drv, 2).active, true, "VRM2 must be active before dual-slot tear-down");

      drv.press("vrm_off");
      const activeAfterFirstOff = (readVrm(drv, 1).active ? 1 : 0) + (readVrm(drv, 2).active ? 1 : 0);
      assert.equal(activeAfterFirstOff, 1, "First vrm_off press must deactivate exactly one active VRM slot");

      drv.press("vrm_off");
      assert.equal(readVrm(drv, 1).active, false, "Second vrm_off press must leave VRM1 OFF");
      assert.equal(readVrm(drv, 2).active, false, "Second vrm_off press must leave VRM2 OFF");

      // Extra vrm_off presses when already OFF must be idempotent no-ops
      drv.press("vrm_off");
      drv.press("vrm_off");
      assert.equal(readVrm(drv, 1).active, false, "Idempotent vrm_off must keep VRM1 OFF");
      assert.equal(readVrm(drv, 2).active, false, "Idempotent vrm_off must keep VRM2 OFF");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T2-116",
    name: "VRM Unit Conversion Boundary Parity (NM <-> km <-> sm) Preserves Physical Radius",
    features: ["F22"],
    edgeCases: [],
    async run() {
      const [spec, model, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadModel(),
        loadAdapter(),
        loadScenarios(),
      ]);
      // Verify M1 conversion helpers directly at scale extremes (0.125, 6, 96 NM)
      assert.equal(typeof spec.convertFar2127NmToUnit, "function", "spec.mjs must export convertFar2127NmToUnit");
      assert.equal(typeof spec.convertFar2127UnitToNm, "function", "spec.mjs must export convertFar2127UnitToNm");
      for (const nm of [0.125, 6, 96]) {
        const km = spec.convertFar2127NmToUnit(nm, "km");
        const sm = spec.convertFar2127NmToUnit(nm, "sm");
        assert.ok(km > sm && sm > nm, `Expected km (${km}) > sm (${sm}) > NM (${nm})`);
        assert.ok(Math.abs(spec.convertFar2127UnitToNm(km, "km") - nm) < 1e-4, `km round-trip failed for ${nm} NM`);
        assert.ok(Math.abs(spec.convertFar2127UnitToNm(sm, "sm") - nm) < 1e-4, `sm round-trip failed for ${nm} NM`);
      }

      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv, {useSkipWarmup: true});
      stepRangeTo(drv, 6);

      drv.press("vrm_on");
      drv.rotate("vrm", 15);
      const baseNm = readVrm(drv, 1).rangeNm;
      assert.ok(baseNm !== null && baseNm > 0, `VRM1 must have positive baseline rangeNm, got ${baseNm}`);

      for (const unit of ["km", "sm", "NM"]) {
        patchSettingsSafe(drv, model, target => {
          setSettingByCandidates(
            target,
            [/^rangeUnit$/i, /^distanceUnit$/i, /^unit$/i],
            [[[/^range$/i, /^display$/i], [/^unit$/i, /^rangeUnit$/i]]],
            unit,
            "rangeUnit",
          );
        });
        assert.equal(getRangeInfo(drv).rangeUnit, unit, `rangeUnit must update to ${unit}`);
        drv.press("vrm_on");
        const vNow = readVrm(drv, 1);
        assert.equal(vNow.active, true, `VRM1 must remain active in ${unit} mode`);
        assert.ok(
          vNow.rangeNm !== null && vNow.rangeNm > 0 && vNow.rangeNm <= 6.0 + 1e-6,
          `VRM1 physical radius must remain valid in [0, 6] NM under unit ${unit}, got ${vNow.rangeNm}`,
        );
      }
      drv.assertCanonicalState();
    },
  },

  // =========================================================================
  // Feature F23: Parallel Index (PI) Lines (PI1-PI4, 2/3/6 Lines)
  // =========================================================================
  {
    id: "T2-117",
    name: "index_line Exact Hold Boundary (800ms Short vs 801ms Long) & Cancel Cleanliness",
    features: ["F23"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([loadAdapter(), loadScenarios()]);
      // Core protocol strict > boundary check
      assert.equal(classifyHoldDurationMs(800, 800), "short", "800ms on 800ms threshold must classify as short");
      assert.equal(classifyHoldDurationMs(801, 800), "long", "801ms on 800ms threshold must classify as long");

      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv, {useSkipWarmup: true});

      const beforeCancel = fingerprint(readPiInfo(drv));
      drv.down("index_line");
      assert.equal(
        Object.hasOwn(drv.bridge.devices[drv.targetId].heldControls, "index_line"),
        true,
        "Core bridge runtime must record active index_line hold after down",
      );
      drv.cancel("index_line");
      assert.equal(fingerprint(readPiInfo(drv)), beforeCancel, "holdCancel(index_line) must not mutate PI state");
      assert.equal(
        Object.hasOwn(drv.bridge.devices[drv.targetId].heldControls, "index_line"),
        false,
        "holdCancel must clear index_line from core bridge heldControls",
      );

      // Exact 800ms = short press -> activates/cycles PI
      drv.holdPress("index_line", 800);
      const afterShort = readPiInfo(drv);
      const afterShortFp = fingerprint(afterShort);
      assert.ok(
        afterShort.active || afterShortFp !== beforeCancel,
        "Short press (800ms) on index_line must toggle/cycle PI active",
      );

      // 801ms = long press -> resets/clears PI
      drv.holdPress("index_line", 801);
      const afterLong = readPiInfo(drv);
      const afterLongFp = fingerprint(afterLong);
      assert.ok(
        !afterLong.active || afterLongFp !== afterShortFp,
        "Long press (801ms) on index_line must perform distinct reset/clear PI action",
      );

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T2-118",
    name: "PI1-PI4 Line Count Clamped Strictly to Valid Set {2, 3, 6} & Invalid Counts Rejected",
    features: ["F23"],
    edgeCases: [],
    async run() {
      const [model, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadModel(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv, {useSkipWarmup: true});

      let discoveredKey = null;
      for (const validCount of [2, 3, 6]) {
        patchSettingsSafe(drv, model, target => {
          discoveredKey = setSettingByCandidates(
            target,
            [/^piLineCount$/i, /^piLines$/i, /^parallelIndexLines$/i, /^piCount$/i, /^indexLineCount$/i],
            [[[/^pi$/i, /^parallelIndex$/i], [/^lineCount$/i, /^lines$/i, /^count$/i, /^numLines$/i]]],
            cur => (typeof cur === "string" ? String(validCount) : validCount),
            "piLineCount",
          );
        });
        const pi = readPiInfo(drv);
        assert.ok(pi.sets.length <= 4, `PI set count must never exceed 4 (PI1..PI4), got ${pi.sets.length}`);
        assert.equal(pi.lineCount, validCount, `Valid PI line count ${validCount} must apply cleanly (got ${pi.lineCount})`);
      }

      // Invalid counts {0, 1, 4, 7, -2} (both numeric & string) must be rejected fail-closed or clamped into {2, 3, 6}
      const piCountPats = [/^piLineCount$/i, /^piLines$/i, /^parallelIndexLines$/i, /^piCount$/i, /^indexLineCount$/i];
      const piCountNested = [[[/^pi$/i, /^parallelIndex$/i], [/^lineCount$/i, /^lines$/i, /^count$/i, /^numLines$/i]]];
      const validSet = new Set([2, 3, 6, "2", "3", "6"]);
      const baseEncoded = model.encodeFar2127Settings(drv.state());

      // Signed positive control: proves re-signed valid JSON envelope decodes cleanly
      const {strategy} = detectSignedSettingsStrategy(
        model,
        baseEncoded,
        target => {
          setSettingByCandidates(target, piCountPats, piCountNested, cur => (typeof cur === "string" ? "6" : 6), "piLineCount positive control");
        },
        decoded => {
          const val = discoveredKey?.includes(".")
            ? decoded[discoveredKey.split(".")[0]]?.[discoveredKey.split(".")[1]]
            : decoded[discoveredKey];
          assert.equal(Number(val), 6, `Signed positive control piLineCount=6 must decode to 6, got ${val}`);
        },
        "T2-118 piLineCount",
      );

      const offDrv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      for (const badCount of [0, 1, 4, 7, -2, "0", "1", "4", "7", "-2"]) {
        const {payload: signedBadPayload, target: badTarget} = buildSignedSettingsPayload(
          baseEncoded,
          target => {
            setSettingByCandidates(target, piCountPats, piCountNested, badCount, "piLineCount");
          },
          strategy,
        );
        assertCodecRejectedOrClamped(
          model.decodeFar2127Settings,
          signedBadPayload,
          clamped => {
            const val = discoveredKey?.includes(".")
              ? clamped[discoveredKey.split(".")[0]]?.[discoveredKey.split(".")[1]]
              : clamped[discoveredKey];
            assert.ok(validSet.has(val), `Invalid PI lineCount ${String(badCount)} must be rejected or clamped into {2,3,6}, got ${val}`);
          },
          `signed-piLineCount=${String(badCount)}`,
        );
        assert.throws(
          () => offDrv.restoreSettings(badTarget),
          err => err instanceof TypeError || err instanceof RangeError,
          `restoreSettings must reject invalid piLineCount=${String(badCount)}`,
        );
      }
      drv.assertCanonicalState();
    },
  },

  {
    id: "T2-119",
    name: "PI Interval & Truncation Length Clamping Bounds (Non-Negative, Within Range Scale)",
    features: ["F23"],
    edgeCases: [],
    async run() {
      const [model, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadModel(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv, {useSkipWarmup: true});
      drv.holdPress("index_line", 200);

      const piIntPats = [/^piIntervalNm$/i, /^piSpacingNm$/i, /^pi1IntervalNm$/i, /^indexLineIntervalNm$/i];
      const piIntNested = [[[/^pi$/i, /^parallelIndex$/i, /^pi1$/i], [/^intervalNm$/i, /^spacingNm$/i, /^interval$/i]]];
      const baseEncoded = model.encodeFar2127Settings(drv.state());

      // Signed positive control: proves re-signed valid piIntervalNm decodes cleanly
      let intervalKey = null;
      const {strategy} = detectSignedSettingsStrategy(
        model,
        baseEncoded,
        target => {
          intervalKey = setSettingByCandidates(target, piIntPats, piIntNested, 1.25, "piIntervalNm positive control");
        },
        decoded => {
          const val = intervalKey.includes(".")
            ? decoded[intervalKey.split(".")[0]]?.[intervalKey.split(".")[1]]
            : decoded[intervalKey];
          assert.equal(val, 1.25, `Signed positive control piIntervalNm=1.25 must decode cleanly, got ${val}`);
        },
        "T2-119 piIntervalNm",
      );
      assert.ok(intervalKey, "piIntervalNm setting key must be discovered unconditionally");

      // Valid min/max boundary positive controls (0.05 NM and 24.0 NM)
      for (const validBound of [0.05, 24.0]) {
        const {payload} = buildSignedSettingsPayload(
          baseEncoded,
          target => {
            setSettingByCandidates(target, piIntPats, piIntNested, validBound, `piIntervalNm=${validBound}`);
          },
          strategy,
        );
        const dec = model.decodeFar2127Settings(payload);
        assert.ok(dec && typeof dec === "object" && dec.ok !== false, `Signed valid bound piIntervalNm=${validBound} must decode cleanly`);
        const decObj = unwrapSettingsObject(dec);
        const val = intervalKey.includes(".") ? decObj[intervalKey.split(".")[0]]?.[intervalKey.split(".")[1]] : decObj[intervalKey];
        assert.equal(val, validBound, `Signed valid bound piIntervalNm=${validBound} must preserve value, got ${val}`);
      }

      const offDrv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      for (const [badVal, label] of [
        [-5, "negative PI interval (-5)"],
        [-0.05, "negative PI interval (-0.05)"],
        [0, "zero PI interval (0)"],
        [24.05, "above-max PI interval (24.05)"],
        [100, "extreme PI interval (100)"],
        [Number.NaN, "NaN PI interval"],
        [null, "null PI interval"],
        ["bad", "string PI interval"],
      ]) {
        const {payload: signedBadPayload, target: badTarget} = buildSignedSettingsPayload(
          baseEncoded,
          target => {
            setSettingByCandidates(target, piIntPats, piIntNested, badVal, label);
          },
          strategy,
        );
        assertCodecRejectedOrClamped(
          model.decodeFar2127Settings,
          signedBadPayload,
          clamped => {
            const val = intervalKey.includes(".")
              ? clamped[intervalKey.split(".")[0]]?.[intervalKey.split(".")[1]]
              : clamped[intervalKey];
            assert.ok(typeof val === "number" && Number.isFinite(val) && val >= 0.05 && val <= 24.0, `${label}: clamped interval out of [0.05, 24.0], got ${val}`);
          },
          label,
        );
        assert.throws(
          () => offDrv.restoreSettings(badTarget),
          err => err instanceof TypeError || err instanceof RangeError,
          `restoreSettings must reject ${label}`,
        );
      }

      // Step range down to 0.25 NM -> PI intervals & truncation lengths must stay non-null finite >= 0
      stepRangeTo(drv, 0.25);
      const pi = readPiInfo(drv);
      assert.ok(
        pi.intervalNm !== null && Number.isFinite(pi.intervalNm) && pi.intervalNm >= 0 && !Object.is(pi.intervalNm, -0),
        `PI interval must be non-null finite >= 0 on 0.25 NM, got ${pi.intervalNm}`,
      );
      for (const s of pi.sets) {
        if (typeof s.intervalNm === "number") {
          assert.ok(Number.isFinite(s.intervalNm) && s.intervalNm >= 0, `PI set intervalNm must be finite >= 0, got ${s.intervalNm}`);
        }
        if (typeof s.lengthNm === "number") {
          assert.ok(Number.isFinite(s.lengthNm) && s.lengthNm >= 0, `PI set lengthNm must be finite >= 0, got ${s.lengthNm}`);
        }
      }
      drv.assertCanonicalState();
    },
  },

  {
    id: "T2-120",
    name: "PI Bearing 0/360 Wrap & True-to-Relative Fallback Under headingSensorFault",
    features: ["F23"],
    edgeCases: [],
    async run() {
      const [{FAR2127_MAIN_MENU_TREE}, model, {FAR2127_ADAPTER}] = await Promise.all([
        loadSpec(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = buildSyntheticFarScenario({ownshipHdgDeg: 60, ownshipSogKn: 10});
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: scen});

      // (1) Signed codec bounds on piBearingDeg (positive controls 359.5 & 0; negative controls rejected fail-closed)
      const piBrgPats = [/^piBearingDeg$/i, /^pi1BearingDeg$/i];
      const piBrgNested = [[[/^pi$/i, /^parallelIndex$/i, /^pi1$/i], [/^bearingDeg$/i, /^bearing$/i]]];
      const baseEncoded = model.encodeFar2127Settings(drv.state());
      let bearingKey = null;
      const {strategy} = detectSignedSettingsStrategy(
        model,
        baseEncoded,
        target => {
          bearingKey = setSettingByCandidates(target, piBrgPats, piBrgNested, 359.5, "piBearingDeg positive control");
        },
        decoded => {
          const val = bearingKey.includes(".")
            ? decoded[bearingKey.split(".")[0]]?.[bearingKey.split(".")[1]]
            : decoded[bearingKey];
          assert.equal(val, 359.5, `Signed positive control piBearingDeg=359.5 must decode cleanly, got ${val}`);
        },
        "T2-120 piBearingDeg",
      );
      assert.ok(bearingKey, "piBearingDeg setting key must be discovered unconditionally");

      // Positive control at exact lower boundary 0°
      {
        const {payload} = buildSignedSettingsPayload(
          baseEncoded,
          target => {
            setSettingByCandidates(target, piBrgPats, piBrgNested, 0, "piBearingDeg=0");
          },
          strategy,
        );
        const dec0 = model.decodeFar2127Settings(payload);
        assert.ok(dec0 && typeof dec0 === "object" && dec0.ok !== false, "Signed piBearingDeg=0 must decode cleanly");
        const decObj = unwrapSettingsObject(dec0);
        const val0 = bearingKey.includes(".") ? decObj[bearingKey.split(".")[0]]?.[bearingKey.split(".")[1]] : decObj[bearingKey];
        assert.equal(val0, 0, `Signed piBearingDeg=0 must preserve 0, got ${val0}`);
      }

      const offDrv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: scen});
      for (const [badBrg, label] of [
        [-1, "piBearingDeg=-1"],
        [-0.5, "piBearingDeg=-0.5"],
        [360, "piBearingDeg=360"],
        [400, "piBearingDeg=400"],
        [Number.NaN, "piBearingDeg=NaN"],
        [null, "piBearingDeg=null"],
      ]) {
        const {payload: signedBadPayload, target: badTarget} = buildSignedSettingsPayload(
          baseEncoded,
          target => {
            setSettingByCandidates(target, piBrgPats, piBrgNested, badBrg, label);
          },
          strategy,
        );
        assertCodecRejectedOrClamped(
          model.decodeFar2127Settings,
          signedBadPayload,
          null,
          `signed-${label}`,
        );
        assert.throws(
          () => offDrv.restoreSettings(badTarget),
          err => err instanceof TypeError || err instanceof RangeError,
          `restoreSettings must reject ${label}`,
        );
      }

      // (2) Configure PI1 in True (T) orientation at 359.5° while OFF (unconditional key resolution), then boot to TX
      patchSettingsSafe(drv, model, target => {
        setSettingByCandidates(
          target,
          [/^piActiveSet$/i, /^activePiSet$/i],
          [[[/^pi$/i, /^parallelIndex$/i], [/^activeSet$/i]]],
          "PI1",
          "piActiveSet",
        );
        setSettingByCandidates(
          target,
          [/^piBearingRef$/i, /^piBearingMode$/i, /^piMode$/i, /^piRef$/i],
          [[[/^pi$/i, /^parallelIndex$/i, /^pi1$/i], [/^bearingRef$/i, /^bearingMode$/i, /^mode$/i, /^ref$/i]]],
          "T",
          "piBearingRef",
        );
        setSettingByCandidates(
          target,
          piBrgPats,
          piBrgNested,
          359.5,
          "piBearingDeg",
        );
      });
      bootToTx(drv, {useSkipWarmup: true});

      // (3) Live 0°/360° CW & CCW wrap-around via Menu 2 item piBearingDeg
      const menu2 = FAR2127_MAIN_MENU_TREE[1];
      assert.ok(menu2 && Array.isArray(menu2.items), "FAR2127_MAIN_MENU_TREE[1] must define Menu 2 items");
      const brgIdx = menu2.items.findIndex(it => /piBearingDeg/i.test(String(it?.settingKey ?? it?.action ?? it?.key ?? it?.id ?? "")));
      assert.ok(brgIdx >= 0, "Menu 2 must contain piBearingDeg item");
      const brgDigit = String(menu2.items[brgIdx].index ?? (brgIdx + 1));

      const piInit = readPiInfo(drv);
      assert.equal(piInit.active, true, "PI1 must be active after boot");
      assert.equal(piInit.bearingDeg, 359.5, `Initial PI bearing must be 359.5°, got ${piInit.bearingDeg}`);
      assert.equal(piInit.mode, "T", `Initial PI bearingRef must be "T", got ${piInit.mode}`);

      // Step CW across 359.5° -> 000.0°
      drv.press("menu");
      assert.equal(getMenuInfo(drv).open, true, "Main Menu must open for Menu 2 PI bearing wrap test");
      drv.keypad("2");
      drv.keypad(brgDigit);
      drv.rotate("tb_wheel", 1);
      drv.press("enter_mark");
      const piWrapCw = readPiInfo(drv);
      assert.ok(
        piWrapCw.bearingDeg !== null && Number.isFinite(piWrapCw.bearingDeg) && piWrapCw.bearingDeg >= 0 && piWrapCw.bearingDeg < 5 && !Object.is(piWrapCw.bearingDeg, -0),
        `CW step from 359.5° must wrap across 360° into [0, 5) without -0, got ${piWrapCw.bearingDeg}`,
      );

      // Step CCW back across 000.0° -> 359.5°
      drv.keypad(brgDigit);
      drv.rotate("tb_wheel", -1);
      drv.press("enter_mark");
      const piWrapCcw = readPiInfo(drv);
      assert.ok(
        piWrapCcw.bearingDeg !== null && Number.isFinite(piWrapCcw.bearingDeg) && piWrapCcw.bearingDeg >= 355 && piWrapCcw.bearingDeg < 360 && !Object.is(piWrapCcw.bearingDeg, -0),
        `CCW step across 0° must wrap cleanly into [355, 360) without -0, got ${piWrapCcw.bearingDeg}`,
      );

      // Close Menu cleanly
      drv.press("menu");
      if (getMenuInfo(drv).open) drv.press("menu");
      assert.equal(getMenuInfo(drv).open, false, "Main Menu must close cleanly after PI bearing wrap test");

      // (4) Unconditional True -> Relative -> True fallback under headingSensorFault
      const piBefore = readPiInfo(drv);
      assert.equal(piBefore.mode, "T", "PI bearingRef must be True (T) before headingSensorFault");
      assert.ok(
        piBefore.bearingDeg !== null && Number.isFinite(piBefore.bearingDeg) && piBefore.bearingDeg >= 0 && piBefore.bearingDeg < 360,
        `PI bearing before fault must be finite in [0, 360), got ${piBefore.bearingDeg}`,
      );

      drv.fixture("headingSensorFault", true);
      drv.tick(2);
      const piFault = readPiInfo(drv);
      assert.equal(drv.probe().hdgValid, false, "hdgValid must be false under headingSensorFault");
      assert.equal(piFault.mode, "R", "PI bearingRef must degrade fail-closed from T to R under headingSensorFault");
      assert.ok(
        piFault.bearingDeg !== null && Number.isFinite(piFault.bearingDeg) && piFault.bearingDeg >= 0 && piFault.bearingDeg < 360,
        `PI bearing under headingSensorFault must stay finite in [0, 360), got ${piFault.bearingDeg}`,
      );
      drv.assertCanonicalState();

      drv.fixture("headingSensorFault", false);
      drv.tick(2);
      const piRec = readPiInfo(drv);
      assert.equal(drv.probe().hdgValid, true, "hdgValid must recover after clearing headingSensorFault");
      assert.equal(piRec.mode, "T", "PI bearingRef must recover cleanly back to T after clearing headingSensorFault");
      assert.ok(
        piRec.bearingDeg !== null && Number.isFinite(piRec.bearingDeg) && piRec.bearingDeg >= 0 && piRec.bearingDeg < 360,
        `PI bearing after recovery must stay finite in [0, 360), got ${piRec.bearingDeg}`,
      );
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T2-121",
    name: "PI Direct Operation Blocked When Powered OFF & Isolated When Main Menu Is Open",
    features: ["F23"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([loadAdapter(), loadScenarios()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});

      // Blocked when powered OFF
      assert.equal(getPowerMode(drv), "off");
      drv.holdPress("index_line", 200);
      assert.equal(readPiInfo(drv).active, false, "index_line must not activate PI while powered OFF");

      // Boot TX, ensure PI is OFF, open Main Menu, send keypad "5" -> selects Menu 5 PLOTTER without toggling PI
      bootToTx(drv, {useSkipWarmup: true});
      assert.equal(readPiInfo(drv).active, false, "PI should start OFF");

      drv.press("menu");
      assert.equal(getMenuInfo(drv).open, true, "Main Menu must open on menu press");

      const piBeforeMenuDigit = readPiInfo(drv).active;
      drv.keypad("5");
      const menuAfter = getMenuInfo(drv);
      const pAfter = drv.probe();
      const piAfterMenuDigit = readPiInfo(drv).active;
      assert.equal(piAfterMenuDigit, piBeforeMenuDigit, "Pressing keypad 5 while Main Menu is open must NOT trigger direct PI toggle");
      assert.equal(menuAfter.open, true, "Main Menu must remain open when navigating to category 5");
      const catText = `${String(menuAfter.activeCategory ?? "")} ${menuAfter.path.join(" ")}`.toUpperCase();
      assert.ok(
        /5|PLOTTER/.test(catText) || pAfter.menuGroupIndex === 4,
        `Keypad 5 in Main Menu must select category 5 (PLOTTER, menuGroupIndex=4), got menuGroupIndex=${pAfter.menuGroupIndex}, catText="${catText}"`,
      );

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // =========================================================================
  // Feature F24: Cursor, Marks, Own-Ship Outline & Radar Map / Nav Lines
  // =========================================================================
  {
    id: "T2-122",
    name: "Cursor Screen Coordinate Clamping at SXGA 1280x1024 Edges & Outside-PPI Handling",
    features: ["F24"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_GEOMETRY}, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv, {useSkipWarmup: true});

      const assertCursorBounds = label => {
        const cur = readCursor(drv);
        assert.ok(cur.x !== null && cur.x >= 0 && cur.x <= FAR2127_SCREEN_GEOMETRY.width, `${label}: cursor x out of [0,1280]: ${cur.x}`);
        assert.ok(cur.y !== null && cur.y >= 0 && cur.y <= FAR2127_SCREEN_GEOMETRY.height, `${label}: cursor y out of [0,1024]: ${cur.y}`);
        if (cur.rangeNm !== null) assert.ok(Number.isFinite(cur.rangeNm) && cur.rangeNm >= 0, `${label}: cursor rangeNm invalid: ${cur.rangeNm}`);
        if (cur.bearingDeg !== null) assert.ok(Number.isFinite(cur.bearingDeg) && cur.bearingDeg >= 0 && cur.bearingDeg < 360, `${label}: cursor bearingDeg invalid: ${cur.bearingDeg}`);
        drv.assertCanonicalState();
      };

      drv.touch(0, 0, "move");
      assertCursorBounds("top-left edge (0,0)");

      drv.touch(1279, 1023, "move");
      assertCursorBounds("bottom-right edge (1279,1023)");

      // Push well past top-left with repeated extreme negative pointer deltas
      drv.pointer(-500, -500);
      drv.pointer(-500, -500);
      drv.pointer(-500, -500);
      assertCursorBounds("extreme negative pointer");
      assert.equal(readCursor(drv).x, 0, "Cursor x must clamp cleanly to 0");
      assert.equal(readCursor(drv).y, 0, "Cursor y must clamp cleanly to 0");

      // Push well past bottom-right with repeated extreme positive pointer deltas
      drv.pointer(500, 500);
      drv.pointer(500, 500);
      drv.pointer(500, 500);
      assertCursorBounds("extreme positive pointer");
      const bottomRight = readCursor(drv);
      assert.ok(bottomRight.x >= 1279 && bottomRight.x <= 1280, `Cursor x must clamp to SXGA right edge, got ${bottomRight.x}`);
      assert.ok(bottomRight.y >= 1023 && bottomRight.y <= 1024, `Cursor y must clamp to SXGA bottom edge, got ${bottomRight.y}`);
    },
  },

  {
    id: "T2-123",
    name: "Cursor LAT/LON Blanks/Degrades Safely Under gpsSensorFault While Keeping Polar BRG/RNG",
    features: ["F24"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_GEOMETRY}, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv, {useSkipWarmup: true});

      drv.touch(FAR2127_SCREEN_GEOMETRY.ppiCenterX + 100, FAR2127_SCREEN_GEOMETRY.ppiCenterY, "move");
      drv.tick(1);
      const cOk = readCursor(drv);
      assert.ok(cOk.rangeNm !== null && cOk.rangeNm > 0, `Inside-PPI cursor must compute positive rangeNm, got ${cOk.rangeNm}`);
      assert.ok(cOk.bearingDeg !== null && Number.isFinite(cOk.bearingDeg), `Inside-PPI cursor must compute finite bearingDeg, got ${cOk.bearingDeg}`);
      assert.ok(cOk.lat !== null && cOk.lon !== null, `Healthy GPS must provide cursor lat/lon, got (${cOk.lat}, ${cOk.lon})`);

      drv.fixture("gpsSensorFault", true);
      drv.tick(2);
      const cFault = readCursor(drv);
      assert.ok(cFault.rangeNm !== null && cFault.rangeNm > 0, `Polar rangeNm must stay available during gpsSensorFault, got ${cFault.rangeNm}`);
      assert.ok(
        (cFault.lat === null && cFault.lon === null) || cFault.gpsValid === false,
        `gpsSensorFault must blank cursor lat/lon or flag gpsValid=false, got ${JSON.stringify(cFault)}`,
      );
      drv.assertCanonicalState();

      // Recover GPS
      drv.fixture("gpsSensorFault", false);
      drv.tick(2);
      const cRec = readCursor(drv);
      assert.ok(cRec.lat !== null && cRec.lon !== null, "Clearing gpsSensorFault must restore finite cursor lat/lon");
      drv.verifyReplay();
    },
  },

  {
    id: "T2-124",
    name: "Own-Ship Outline Scaled Mode Visibility Bounds (Short <= 1.5 NM vs Long 12-96 NM)",
    features: ["F24"],
    edgeCases: [],
    async run() {
      const [model, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadModel(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv, {useSkipWarmup: true});

      for (const modeVal of ["OFF", "MIN", "SCALED"]) {
        patchSettingsSafe(drv, model, target => {
          setSettingByCandidates(
            target,
            [/^ownShipMark$/i, /^ownshipMark$/i, /^ownShipOutline$/i, /^osMark$/i],
            [[[/^marks?$/i, /^display$/i, /^plotter$/i], [/^ownShipMark$/i, /^ownshipMark$/i, /^outline$/i]]],
            modeVal,
            "ownShipMark",
          );
          trySetSettingByCandidates(
            target,
            [/^sternMark$/i, /^sternLine$/i],
            [[[/^marks?$/i, /^display$/i], [/^sternMark$/i, /^sternLine$/i]]],
            cur => (typeof cur === "string" ? (modeVal === "SCALED" ? "ON" : "OFF") : (modeVal === "SCALED")),
          );
        });
        const disp = getDisplayInfo(drv);
        assert.equal(String(disp.ownShipMark ?? "").toUpperCase(), modeVal, `ownShipMark must reflect ${modeVal}`);
      }

      // Check SCALED mode across short range (0.5 NM <= 1.5 NM) and long range (24 NM)
      stepRangeTo(drv, 0.5);
      assert.equal(String(getDisplayInfo(drv).ownShipMark ?? "").toUpperCase(), "SCALED");
      assert.equal(getRangeInfo(drv).rangeNm, 0.5);

      stepRangeTo(drv, 24);
      assert.equal(String(getDisplayInfo(drv).ownShipMark ?? "").toUpperCase(), "SCALED");
      assert.equal(getRangeInfo(drv).rangeNm, 24);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T2-125",
    name: "Origin/Drop Marks Capacity Bounds & GND vs SEA Stabilization Under Sensor Faults",
    features: ["F24"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_GEOMETRY}, model, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadModel(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv, {useSkipWarmup: true});

      // Rapidly drop 30 marks at distinct PPI coordinates to test capacity bounding & canonical JSON
      for (let i = 0; i < 30; i++) {
        const angle = (i * 12) * (Math.PI / 180);
        const rPx = 80 + (i % 5) * 50;
        const x = Math.round(FAR2127_SCREEN_GEOMETRY.ppiCenterX + rPx * Math.sin(angle));
        const y = Math.round(FAR2127_SCREEN_GEOMETRY.ppiCenterY - rPx * Math.cos(angle));
        drv.touch(x, y, "move");
        drv.press("enter_mark");
      }

      const markCount = readDropMarkCount(drv);
      assert.ok(markCount >= 1, `enter_mark inside PPI must create at least 1 mark, got ${markCount}`);
      assert.ok(markCount <= 100, `Mark list must remain cleanly bounded, got ${markCount}`);

      // Toggle mark stabilization between GND and SEA, then inject gpsSensorFault
      for (const stab of ["GND", "SEA"]) {
        patchSettingsSafe(drv, model, target => {
          trySetSettingByCandidates(
            target,
            [/^originMarkMode$/i, /^markStab$/i, /^markStabilization$/i, /^originMarkStab$/i],
            [[[/^marks?$/i, /^plotter$/i], [/^stab$/i, /^stabilization$/i, /^mode$/i]]],
            stab,
          );
        });
      }
      drv.fixture("gpsSensorFault", true);
      drv.tick(2);
      drv.assertCanonicalState();
    },
  },

  {
    id: "T2-126",
    name: "Radar Map / Nav Lines / Waypoints Fail-Closed Toggle & Zero-Mutation of WorldState",
    features: ["F24"],
    edgeCases: [],
    async run() {
      const [model, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadModel(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv, {useSkipWarmup: true});

      const worldBefore = fingerprint(drv.world());

      // Toggle Radar Map / Nav Lines / Waypoints ON across range & presentation changes, then OFF
      for (const on of [true, false]) {
        patchSettingsSafe(drv, model, target => {
          const hitMap = trySetSettingByCandidates(
            target,
            [/^radarMapDisplay$/i, /^radarMapOn$/i, /^radarMapEnabled$/i, /^radarMap$/i, /^mapEnabled$/i, /^navLinesDisplay$/i, /^navLinesOn$/i],
            [[[/^radarMap$/i, /^map$/i, /^plotter$/i], [/^enabled$/i, /^on$/i, /^active$/i, /^visible$/i, /^display$/i]]],
            cur => (typeof cur === "string" ? (on ? "ON" : "OFF") : on),
          );
          const hitNav = trySetSettingByCandidates(
            target,
            [/^navLinesDisplay$/i, /^navLinesOn$/i, /^navLinesEnabled$/i],
            [[[/^radarMap$/i, /^map$/i, /^plotter$/i], [/^navLines$/i, /^navLinesDisplay$/i]]],
            cur => (typeof cur === "string" ? (on ? "ON" : "OFF") : on),
          );
          const hitWp = trySetSettingByCandidates(
            target,
            [/^waypointsDisplay$/i, /^waypointsOn$/i, /^waypointsEnabled$/i, /^showWaypoints$/i],
            [[[/^radarMap$/i, /^map$/i, /^plotter$/i], [/^waypoints$/i, /^waypointsDisplay$/i]]],
            cur => (typeof cur === "string" ? (on ? "ON" : "OFF") : on),
          );
          assert.ok(
            hitMap || hitNav || hitWp,
            `Expected Radar Map / Nav Lines / Waypoints toggle in settings, got keys: [${Object.keys(target).sort().join(", ")}]`,
          );
        });
        if (on) {
          drv.press("range_plus");
          drv.press("mode");
        }
      }

      assert.equal(
        fingerprint(drv.world()),
        worldBefore,
        "Toggling Radar Map / Nav Lines / Waypoints must NEVER mutate worldState ownship or traffic",
      );
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
];
