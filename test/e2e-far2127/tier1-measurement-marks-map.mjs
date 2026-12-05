/**
 * Tier 1 Opaque-Box E2E Suite 4: Measurement Tools (EBL1/2, VRM1/2, PI1-4),
 * Cursor, Marks, Own-Ship Outline & Radar Map / Nav Lines.
 * Covers T1-107..T1-126 (20 tests: F21:5, F22:5, F23:5, F24:5).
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
  createFarBridgeDriver,
  fingerprint,
  getDisplayInfo,
  getMeasurementInfo,
  getPowerMode,
  getRangeInfo,
} from "./helpers/session-driver.mjs";
import {
  buildSyntheticFarScenario,
  latLonToLocalNm,
  normalizeDeg360,
  normalizeSignedDeg180,
} from "./helpers/signal-oracle.mjs";

export const TIER = 1;
export const SUITE = "tier1-measurement-marks-map";

function bootToTx(drv, {useSkipWarmup = false} = {}) {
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

function patchSettingsSafe(drv, model, mutator, id = drv.targetId) {
  const encoded = model.encodeFar2127Settings(drv.state(id));
  const decoded = model.decodeFar2127Settings(encoded);
  const isEnvelope = typeof encoded === "string"
    || (encoded && typeof encoded === "object" && (Object.hasOwn(encoded, "contentFingerprint") || Object.hasOwn(encoded, "schemaVersion")));
  const draft = structuredClone(decoded);
  const target = unwrapSettingsObject(draft);
  const keys = Object.keys(target).sort();
  mutator(target, keys, draft);
  let restoredPayload;
  if (isEnvelope) {
    let directOk = false;
    try {
      restoredPayload = model.decodeFar2127Settings(draft);
      directOk = true;
    } catch {
      // Envelope codecs with integrity fingerprints require re-encoding from a state proxy
    }
    if (!directOk) {
      const stateProxy = structuredClone(drv.state(id));
      if (stateProxy && typeof stateProxy.settings === "object" && stateProxy.settings !== null && !Array.isArray(stateProxy.settings)) {
        Object.assign(stateProxy.settings, target);
      } else {
        Object.assign(stateProxy, target);
      }
      const reEncoded = model.encodeFar2127Settings(stateProxy);
      restoredPayload = model.decodeFar2127Settings(reEncoded);
    }
  } else {
    restoredPayload = model.decodeFar2127Settings(draft);
  }
  return drv.restoreSettings(unwrapSettingsObject(restoredPayload), id);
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

function setSettingByCandidates(target, flatPatterns, nestedPaths, value, label) {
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
  assert.fail(`Required setting key for ${label} not found in encoded settings keys: [${Object.keys(target).sort().join(", ")}]`);
}

function polarToPpiXY(geom, bearingDeg, rangeNm, scaleNm, {ownshipHdgDeg = 0, mode = "HU"} = {}) {
  const normMode = String(mode ?? "HU").toUpperCase();
  const dispBrg = normMode.startsWith("NU") ? bearingDeg : normalizeDeg360(bearingDeg - ownshipHdgDeg);
  const frac = Math.min(0.92, Math.max(0.08, rangeNm / scaleNm));
  const rad = (dispBrg * Math.PI) / 180;
  return {
    x: Math.round(geom.ppiCenterX + frac * geom.ppiRadius * Math.sin(rad)),
    y: Math.round(geom.ppiCenterY - frac * geom.ppiRadius * Math.cos(rad)),
  };
}

function readEbl(raw) {
  if (!raw || typeof raw !== "object") {
    return {active: false, bearingDeg: null, trueBearingDeg: null, relBearingDeg: null, mode: null};
  }
  const active = asBool(raw.active ?? raw.enabled ?? raw.on ?? raw.visible, false);
  const bearingDeg = [raw.bearingDeg, raw.bearing, raw.valueDeg, raw.angleDeg, raw.deg].find(
    v => typeof v === "number" && Number.isFinite(v),
  ) ?? null;
  const trueBearingDeg = [raw.trueBearingDeg, raw.bearingTrueDeg].find(
    v => typeof v === "number" && Number.isFinite(v),
  ) ?? null;
  const relBearingDeg = [raw.relBearingDeg, raw.bearingRelDeg].find(
    v => typeof v === "number" && Number.isFinite(v),
  ) ?? null;
  const mode = raw.mode ?? raw.ref ?? raw.reference ?? raw.bearingMode ?? null;
  return {active, bearingDeg, trueBearingDeg, relBearingDeg, mode};
}

function readEblOffset(raw) {
  if (typeof raw === "boolean") {
    return {active: raw, dxNm: null, dyNm: null, lat: null, lon: null, rangeNm: null, bearingDeg: null, x: null, y: null};
  }
  if (!raw || typeof raw !== "object") {
    return {active: false, dxNm: null, dyNm: null, lat: null, lon: null, rangeNm: null, bearingDeg: null, x: null, y: null};
  }
  const origin = raw.origin && typeof raw.origin === "object" ? raw.origin : raw;
  const active = asBool(raw.active ?? raw.enabled ?? raw.on ?? raw.offset, false);
  const pickNum = (...vals) => vals.find(v => typeof v === "number" && Number.isFinite(v)) ?? null;
  return {
    active,
    dxNm: pickNum(raw.dxNm, origin.dxNm, raw.offsetXNm, origin.xNm),
    dyNm: pickNum(raw.dyNm, origin.dyNm, raw.offsetYNm, origin.yNm),
    lat: pickNum(raw.lat, origin.lat, raw.originLat),
    lon: pickNum(raw.lon, origin.lon, raw.originLon),
    rangeNm: pickNum(raw.rangeNm, origin.rangeNm, raw.offsetRangeNm),
    bearingDeg: pickNum(raw.bearingDeg, origin.bearingDeg, raw.offsetBearingDeg),
    x: pickNum(raw.x, origin.x, raw.originX),
    y: pickNum(raw.y, origin.y, raw.originY),
  };
}

function readVrm(raw) {
  if (!raw || typeof raw !== "object") {
    return {active: false, rangeNm: null, displayValue: null};
  }
  const active = asBool(raw.active ?? raw.enabled ?? raw.on ?? raw.visible, false);
  const rangeNm = [raw.rangeNm, raw.nm, raw.range, raw.valueNm, raw.value].find(
    v => typeof v === "number" && Number.isFinite(v),
  ) ?? null;
  const displayValue = [raw.displayValue, raw.displayRange, raw.unitValue].find(
    v => typeof v === "number" && Number.isFinite(v),
  ) ?? null;
  return {active, rangeNm, displayValue};
}

function readPi(raw) {
  if (!raw || typeof raw !== "object") {
    return {active: false, sets: [], lineCount: null, bearingDeg: null, orientation: null, intervalNm: null, lengthNm: null};
  }
  const sets = Array.isArray(raw.sets)
    ? raw.sets
    : Array.isArray(raw.lines)
      ? raw.lines
      : Array.isArray(raw.indexLines)
        ? raw.indexLines
        : [];
  const activeSets = sets.filter(s => s && asBool(s.enabled ?? s.active ?? s.visible ?? s.on, false));
  const active = asBool(raw.active ?? raw.enabled ?? raw.visible ?? raw.on, activeSets.length > 0);
  const primary = activeSets[0] ?? sets[0] ?? raw;
  const pickNum = (...vals) => vals.find(v => typeof v === "number" && Number.isFinite(v)) ?? null;
  return {
    active,
    sets,
    activeSets,
    lineCount: pickNum(raw.lineCount, raw.count, raw.linesPerSet, raw.numLines, primary?.lineCount),
    bearingDeg: pickNum(primary?.bearingDeg, primary?.bearing, raw.bearingDeg, raw.bearing),
    orientation: primary?.orientation ?? primary?.mode ?? primary?.ref ?? raw.orientation ?? raw.mode ?? raw.bearingMode ?? null,
    intervalNm: pickNum(primary?.intervalNm, primary?.spacingNm, primary?.interval, raw.intervalNm, raw.spacingNm),
    lengthNm: pickNum(
      primary?.lengthNm,
      primary?.length,
      primary?.truncationNm,
      primary?.lineLengthNm,
      raw.lengthNm,
      raw.length,
      raw.truncationNm,
      raw.lineLengthNm,
    ),
  };
}

function readCursor(raw) {
  if (!raw || typeof raw !== "object") {
    return {x: null, y: null, rangeNm: null, bearingDeg: null, lat: null, lon: null};
  }
  const pickNum = (...vals) => vals.find(v => typeof v === "number" && Number.isFinite(v)) ?? null;
  return {
    x: pickNum(raw.x, raw.px, raw.screenX),
    y: pickNum(raw.y, raw.py, raw.screenY),
    rangeNm: pickNum(raw.rangeNm, raw.rngNm, raw.range),
    bearingDeg: pickNum(raw.bearingDeg, raw.brgDeg, raw.trueBearingDeg, raw.bearing),
    lat: pickNum(raw.lat, raw.latitude),
    lon: pickNum(raw.lon, raw.longitude),
  };
}

function readMarks(rawMarks, state) {
  const candidates = [rawMarks, state?.marks, state?.plotter, state?.radarMap];
  let list = [];
  let mapEnabled = null;
  let navLines = [];
  let waypoints = [];
  let stabilization = null;

  for (const src of candidates) {
    if (!src) continue;
    if (Array.isArray(src)) {
      if (list.length === 0) list = src;
      continue;
    }
    if (typeof src === "object") {
      const foundList = src.dropMarks ?? src.originMarks ?? src.marks ?? src.items ?? src.list;
      if (Array.isArray(foundList) && list.length === 0) list = foundList;
      if (mapEnabled === null) {
        const rawEn = src.radarMapEnabled ?? src.mapEnabled ?? src.radarMap?.enabled ?? src.map?.enabled ?? (typeof src.radarMap === "boolean" ? src.radarMap : undefined);
        if (rawEn !== undefined) mapEnabled = asBool(rawEn);
      }
      const nl = src.navLines ?? src.radarMap?.navLines ?? src.map?.navLines;
      if (Array.isArray(nl) && navLines.length === 0) navLines = nl;
      const wp = src.waypoints ?? src.radarMap?.waypoints ?? src.map?.waypoints;
      if (Array.isArray(wp) && waypoints.length === 0) waypoints = wp;
      if (stabilization === null) {
        stabilization = src.stabilization ?? src.markStabilization ?? src.originMarkMode ?? src.mode ?? null;
      }
    }
  }
  if (stabilization === null && state && typeof state === "object") {
    stabilization = state.markStabilization ?? state.originMarkMode ?? state.markMode ?? null;
  }
  return {list, mapEnabled, navLines, waypoints, stabilization};
}

function normRefMode(val) {
  const s = String(val ?? "").trim().toUpperCase();
  if (s === "T" || s === "TRUE" || s.startsWith("TRUE")) return "T";
  if (s === "R" || s === "REL" || s.startsWith("REL")) return "R";
  return s;
}

export const TESTS = [
  // =========================================================================
  // Feature F21: Dual Electronic Bearing Lines (EBL1, EBL2) & EBL OFFSET
  // =========================================================================
  {
    id: "T1-107",
    name: "EBL1 Activation, Rotary CW/CCW Bearing Sweep (000.0-359.9 deg) & Off Toggle",
    features: ["F21"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([loadAdapter(), loadScenarios()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv);

      drv.press("ebl_on");
      const e0 = readEbl(getMeasurementInfo(drv).ebl1);
      assert.equal(e0.active, true, "ebl_on must activate EBL1");
      assert.ok(e0.bearingDeg !== null && e0.bearingDeg >= 0 && e0.bearingDeg < 360, `Initial EBL1 bearing out of [0,360): ${e0.bearingDeg}`);

      drv.rotate("ebl", 15);
      const e1 = readEbl(getMeasurementInfo(drv).ebl1);
      assert.ok(e1.bearingDeg !== null && e1.bearingDeg >= 0 && e1.bearingDeg < 360, `CW EBL1 bearing out of [0,360): ${e1.bearingDeg}`);
      const cwDelta = normalizeDeg360(e1.bearingDeg - e0.bearingDeg);
      assert.ok(cwDelta > 0 && cwDelta < 180, `CW rotate("ebl", +15) must advance bearing clockwise, got delta ${cwDelta}`);

      // Sweep CCW across 0°/360° boundary to verify wraparound normalization
      drv.rotate("ebl", -30);
      const e2 = readEbl(getMeasurementInfo(drv).ebl1);
      assert.ok(e2.bearingDeg !== null && e2.bearingDeg >= 0 && e2.bearingDeg < 360, `CCW EBL1 bearing must stay in [0,360), got ${e2.bearingDeg}`);
      const ccwDelta = normalizeDeg360(e1.bearingDeg - e2.bearingDeg);
      assert.ok(ccwDelta > 0 && ccwDelta < 180, `CCW rotate("ebl", -30) must move counter-clockwise, got delta ${ccwDelta}`);

      // Continue CCW to ensure 0° wrap produces valid [0, 360) values
      for (let i = 0; i < 12; i++) {
        drv.rotate("ebl", -10);
        const cur = readEbl(getMeasurementInfo(drv).ebl1);
        assert.ok(cur.bearingDeg !== null && cur.bearingDeg >= 0 && cur.bearingDeg < 360, `Wrapped EBL1 bearing invalid: ${cur.bearingDeg}`);
      }

      drv.press("ebl_off");
      const eOff = readEbl(getMeasurementInfo(drv).ebl1);
      assert.equal(eOff.active, false, "ebl_off must deactivate EBL1");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-108",
    name: "EBL2 Independent Activation & Adjustment Without Disturbing Active EBL1",
    features: ["F21"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_BOXES}, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv);

      drv.clickScreenBox("ebl1", FAR2127_SCREEN_BOXES);
      if (!readEbl(getMeasurementInfo(drv).ebl1).active) {
        drv.press("ebl_on");
      }
      drv.rotate("ebl", 12);
      const e1Before = readEbl(getMeasurementInfo(drv).ebl1);
      assert.equal(e1Before.active, true, "EBL1 must be active before activating EBL2");
      assert.ok(e1Before.bearingDeg !== null, "EBL1 must expose finite bearingDeg");

      drv.clickScreenBox("ebl2", FAR2127_SCREEN_BOXES);
      if (!readEbl(getMeasurementInfo(drv).ebl2).active) {
        drv.press("ebl_on");
      }
      const e2Init = readEbl(getMeasurementInfo(drv).ebl2);
      assert.equal(e2Init.active, true, "EBL2 must activate cleanly via SXGA ebl2 box / ebl_on");

      drv.rotate("ebl", 25);
      let e2After = readEbl(getMeasurementInfo(drv).ebl2);
      if (e2After.bearingDeg === e2Init.bearingDeg) {
        drv.rotate("tb_wheel", 10);
        e2After = readEbl(getMeasurementInfo(drv).ebl2);
      }
      const e1After = readEbl(getMeasurementInfo(drv).ebl1);

      assert.equal(e1After.active, true, "EBL1 must remain active when EBL2 is adjusted");
      assert.equal(e2After.active, true, "EBL2 must remain active");
      assert.ok(Math.abs(e1After.bearingDeg - e1Before.bearingDeg) < 1e-6, `Adjusting EBL2 must not disturb EBL1 (${e1Before.bearingDeg} -> ${e1After.bearingDeg})`);
      assert.ok(e2After.bearingDeg !== null && e2After.bearingDeg >= 0 && e2After.bearingDeg < 360, `EBL2 bearing out of range: ${e2After.bearingDeg}`);
      assert.ok(Math.abs(normalizeSignedDeg180(e2After.bearingDeg - e1After.bearingDeg)) > 1e-3, "EBL2 bearing must be independently distinct from EBL1");

      drv.assertCanonicalState();
    },
  },

  {
    id: "T1-109",
    name: "EBL True (T) vs Relative (R) Bearing Reference Mode & Heading Reconciliation",
    features: ["F21"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_BOXES}, model, {FAR2127_ADAPTER}] = await Promise.all([
        loadSpec(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 90,
        ownshipSogKn: 0,
      });
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv, {useSkipWarmup: true});

      drv.press("ebl_on");
      drv.rotate("ebl", 15);
      const before = readEbl(getMeasurementInfo(drv).ebl1);
      assert.equal(before.active, true, "EBL1 must be active");
      assert.ok(before.bearingDeg !== null && before.bearingDeg >= 0 && before.bearingDeg < 360);
      const modeBefore = normRefMode(before.mode);
      assert.ok(modeBefore === "T" || modeBefore === "R", `Initial EBL1 mode must be T or R, got ${before.mode}`);

      // Toggle T <-> R via right-click on ebl1 box, falling back to settings codec if right-click opens context menu
      drv.clickScreenBox("ebl1", FAR2127_SCREEN_BOXES, {button: "right"});
      let after = readEbl(getMeasurementInfo(drv).ebl1);
      if (normRefMode(after.mode) === modeBefore) {
        const targetMode = modeBefore === "T" ? "R" : "T";
        patchSettingsSafe(drv, model, target => {
          setSettingByCandidates(
            target,
            [/^ebl1?Ref$/i, /^ebl1?Mode$/i, /^eblBearingMode$/i, /^eblRef$/i],
            [
              [[/^ebl1$/i, /^ebl$/i], [/^mode$/i, /^ref$/i, /^reference$/i, /^bearingMode$/i]],
              [[/^measurement$/i], [/^ebl1?Mode$/i, /^eblRef$/i]],
            ],
            cur => {
              const s = String(cur ?? "").toUpperCase();
              if (s === "TRUE" || s === "REL") return targetMode === "T" ? "TRUE" : "REL";
              return targetMode;
            },
            "EBL reference mode (T/R)",
          );
        });
        after = readEbl(getMeasurementInfo(drv).ebl1);
      }

      const modeAfter = normRefMode(after.mode);
      assert.ok(modeAfter === "T" || modeAfter === "R", `Updated EBL1 mode must be T or R, got ${after.mode}`);
      assert.notEqual(modeAfter, modeBefore, `EBL1 reference mode must toggle from ${modeBefore} to opposite mode`);
      assert.ok(after.bearingDeg !== null && after.bearingDeg >= 0 && after.bearingDeg < 360);

      if (after.trueBearingDeg !== null && after.relBearingDeg !== null) {
        const expectedTrue = normalizeDeg360(after.relBearingDeg + 90);
        const diff = Math.abs(normalizeSignedDeg180(after.trueBearingDeg - expectedTrue));
        assert.ok(diff <= 0.25, `EBL true (${after.trueBearingDeg}°) vs rel+90° (${expectedTrue}°) mismatch: ${diff}°`);
      }

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-110",
    name: "EBL OFFSET Origin Detachment via ebl_offset / Dual-Function Key 1 & Reset Toggle",
    features: ["F21"],
    edgeCases: [],
    async run() {
      const [{hitTestFar2127Screen}, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv);

      drv.press("ebl_on");
      const hit1 = hitTestFar2127Screen(640, 380);
      assert.equal(hit1.region, "ppi", "Test coordinate (640, 380) must lie inside PPI");
      drv.touch(640, 380, "move");

      drv.press("ebl_offset");
      const off1 = readEblOffset(getMeasurementInfo(drv).eblOffset);
      assert.equal(off1.active, true, "First ebl_offset press must detach EBL origin to PPI cursor");
      const hasOffsetCoord = (off1.dxNm !== null && Math.hypot(off1.dxNm, off1.dyNm ?? 0) > 1e-3)
        || (off1.rangeNm !== null && off1.rangeNm > 1e-3)
        || (off1.lat !== null && off1.lon !== null)
        || (off1.x !== null && off1.y !== null);
      assert.equal(hasOffsetCoord, true, "Active EBL OFFSET must carry non-zero detached origin coordinates");

      // Second press resets origin back to ownship
      drv.press("ebl_offset");
      const offReset = readEblOffset(getMeasurementInfo(drv).eblOffset);
      assert.equal(offReset.active, false, "Second ebl_offset press must reset origin back to ownship");

      // Dual-function keypad "1" (with menu closed) must also engage EBL OFFSET
      const hit2 = hitTestFar2127Screen(610, 410);
      assert.equal(hit2.region, "ppi", "Test coordinate (610, 410) must lie inside PPI");
      drv.touch(610, 410, "move");
      drv.keypad("1");
      const offKey1 = readEblOffset(getMeasurementInfo(drv).eblOffset);
      assert.equal(offKey1.active, true, 'Dual-function keypad("1") with menu closed must activate EBL OFFSET');

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-111",
    name: "Target-to-Target Bearing via EBL OFFSET Cross-Checked Against Independent Oracle",
    features: ["F21"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_GEOMETRY, hitTestFar2127Screen}, {FAR2127_ADAPTER}] = await Promise.all([
        loadSpec(),
        loadAdapter(),
      ]);
      const scen = buildSyntheticFarScenario({
        ownshipLat: 10.5,
        ownshipLon: 106.75,
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        targets: [
          {mmsi: "574911101", name: "REF SHIP A", azDeg: 0, rangeNm: 2.0, cogDeg: 0, sogKn: 0, rcsSqm: 900},
          {mmsi: "574911102", name: "REF SHIP B", azDeg: 90, rangeNm: 2.0, cogDeg: 0, sogKn: 0, rcsSqm: 900},
        ],
      });
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv, {useSkipWarmup: true});

      for (let i = 0; i < 20 && (getRangeInfo(drv).rangeNm ?? 0) < 6; i++) {
        drv.press("range_plus");
      }
      const scaleNm = getRangeInfo(drv).rangeNm;
      assert.ok(Number.isFinite(scaleNm) && scaleNm >= 6, `range_plus must advance scale to >= 6 NM, got ${scaleNm}`);
      const wsBefore = drv.world();
      const targetsFpBefore = fingerprint(wsBefore.targets);
      const tgtA = wsBefore.targets[0];
      const tgtB = wsBefore.targets[1];
      const oracleAB = latLonToLocalNm(tgtA.lat, tgtA.lon, tgtB.lat, tgtB.lon);
      assert.ok(Math.abs(oracleAB.bearingDeg - 135) < 1.0, `Oracle A->B bearing should be ~135°, got ${oracleAB.bearingDeg}`);

      const posA = polarToPpiXY(FAR2127_SCREEN_GEOMETRY, 0, 2.0, scaleNm, {ownshipHdgDeg: 0, mode: "NU"});
      assert.equal(hitTestFar2127Screen(posA.x, posA.y).region, "ppi", "Target A projection must lie in PPI");
      drv.touch(posA.x, posA.y, "move");
      drv.press("ebl_offset");
      drv.press("ebl_on");

      const meas0 = getMeasurementInfo(drv);
      const off = readEblOffset(meas0.eblOffset);
      const ebl0 = readEbl(meas0.ebl1);
      assert.equal(off.active, true, "EBL OFFSET must be active on Target A");
      assert.equal(ebl0.active, true, "EBL1 must be active while offset");
      assert.ok(ebl0.bearingDeg !== null && ebl0.bearingDeg >= 0 && ebl0.bearingDeg < 360, `Initial offset EBL1 bearing invalid: ${ebl0.bearingDeg}`);

      // Verify offset origin matches Target A across all 4 supported coordinate representations (fail closed if absent)
      if (off.lat !== null && off.lon !== null) {
        const err = latLonToLocalNm(tgtA.lat, tgtA.lon, off.lat, off.lon);
        assert.ok(err.rangeNm <= 0.35, `Offset origin (${off.lat},${off.lon}) must match Target A within 0.35 NM, got ${err.rangeNm} NM`);
      } else if (off.dxNm !== null && off.dyNm !== null) {
        const errNm = Math.hypot(off.dxNm - 0, off.dyNm - 2.0);
        assert.ok(errNm <= 0.35, `Offset local origin (${off.dxNm},${off.dyNm}) must match Target A (0, 2.0) within 0.35 NM, got ${errNm} NM`);
      } else if (off.rangeNm !== null && off.bearingDeg !== null) {
        const rad = (off.bearingDeg * Math.PI) / 180;
        const oxNm = off.rangeNm * Math.sin(rad);
        const oyNm = off.rangeNm * Math.cos(rad);
        const errNm = Math.hypot(oxNm - 0, oyNm - 2.0);
        assert.ok(errNm <= 0.35, `Offset polar origin (${off.rangeNm} NM @ ${off.bearingDeg}°) must match Target A (2.0 NM @ 000°) within 0.35 NM, got ${errNm.toFixed(3)} NM`);
      } else if (off.x !== null && off.y !== null) {
        let errNm;
        if (Math.hypot(off.x, off.y) > 10) {
          const oxNm = ((off.x - FAR2127_SCREEN_GEOMETRY.ppiCenterX) / FAR2127_SCREEN_GEOMETRY.ppiRadius) * scaleNm;
          const oyNm = ((FAR2127_SCREEN_GEOMETRY.ppiCenterY - off.y) / FAR2127_SCREEN_GEOMETRY.ppiRadius) * scaleNm;
          errNm = Math.hypot(oxNm - 0, oyNm - 2.0);
        } else if (Math.hypot(off.x, off.y) <= 1.05) {
          const errCanvas = Math.hypot(off.x * scaleNm - 0, -off.y * scaleNm - 2.0);
          const errNorth = Math.hypot(off.x * scaleNm - 0, off.y * scaleNm - 2.0);
          errNm = Math.min(errCanvas, errNorth);
        } else {
          errNm = Math.hypot(off.x - 0, off.y - 2.0);
        }
        assert.ok(errNm <= 0.35, `Offset (x,y)=(${off.x},${off.y}) must match Target A within 0.35 NM, got ${errNm.toFixed(3)} NM`);
      } else {
        assert.fail(`Active EBL OFFSET must expose valid origin coordinates (lat/lon, dxNm/dyNm, rangeNm/bearingDeg, or x/y), got ${JSON.stringify(meas0.eblOffset)}`);
      }

      // Steer offset EBL1 toward Target B and verify measured bearing matches oracleAB (~135°)
      drv.rotate("ebl", 1);
      const eblStep1 = readEbl(getMeasurementInfo(drv).ebl1);
      assert.ok(eblStep1.bearingDeg !== null && eblStep1.bearingDeg >= 0 && eblStep1.bearingDeg < 360);
      const signedStep = normalizeSignedDeg180(eblStep1.bearingDeg - ebl0.bearingDeg);
      const stepMag = Math.abs(signedStep);
      assert.ok(stepMag > 1e-4 && stepMag <= 5.0, `Offset EBL1 rotary step must be finite in (0, 5] deg, got ${signedStep}°`);
      const stepSign = signedStep > 0 ? 1 : -1;

      let curBrg = eblStep1.bearingDeg;
      for (let iter = 0; iter < 10; iter++) {
        const errDeg = normalizeSignedDeg180(oracleAB.bearingDeg - curBrg);
        if (Math.abs(errDeg) <= Math.max(stepMag * 0.6, 0.5)) break;
        const deltaSteps = Math.max(-1800, Math.min(1800, Math.round((errDeg / stepMag) * stepSign)));
        if (deltaSteps === 0) break;
        drv.rotate("ebl", deltaSteps);
        const nextEbl = readEbl(getMeasurementInfo(drv).ebl1);
        assert.ok(nextEbl.bearingDeg !== null && nextEbl.bearingDeg >= 0 && nextEbl.bearingDeg < 360, `EBL1 bearing out of [0,360): ${nextEbl.bearingDeg}`);
        curBrg = nextEbl.bearingDeg;
      }

      const finalMeas = getMeasurementInfo(drv);
      const finalEbl = readEbl(finalMeas.ebl1);
      assert.equal(readEblOffset(finalMeas.eblOffset).active, true, "EBL OFFSET must remain active while steering EBL1 onto Target B");
      assert.equal(finalEbl.active, true, "EBL1 must remain active after steering onto Target B");
      const brgErr = Math.abs(normalizeSignedDeg180(finalEbl.bearingDeg - oracleAB.bearingDeg));
      const brgTol = Math.max(stepMag, 1.5);
      assert.ok(
        brgErr <= brgTol,
        `Offset EBL1 bearing (${finalEbl.bearingDeg}°) toward Target B must match oracleAB (${oracleAB.bearingDeg.toFixed(2)}°) within ${brgTol.toFixed(2)}°, got error ${brgErr.toFixed(2)}°`,
      );

      assert.equal(fingerprint(drv.world().targets), targetsFpBefore, "EBL OFFSET measurement must never mutate world targets");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // =========================================================================
  // Feature F22: Dual Variable Range Markers (VRM1, VRM2)
  // =========================================================================
  {
    id: "T1-112",
    name: "VRM1 Activation, Rotary Range Ring Expansion/Contraction & Off Toggle",
    features: ["F22"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([loadAdapter(), loadScenarios()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv);

      const scaleNm = getRangeInfo(drv).rangeNm;
      assert.ok(scaleNm > 0, "Active radar rangeNm must be positive");

      drv.press("vrm_on");
      const v0 = readVrm(getMeasurementInfo(drv).vrm1);
      assert.equal(v0.active, true, "vrm_on must activate VRM1");
      assert.ok(v0.rangeNm !== null && v0.rangeNm >= 0 && v0.rangeNm <= scaleNm + 1e-6, `Initial VRM1 range out of [0, ${scaleNm}]: ${v0.rangeNm}`);

      drv.rotate("vrm", 10);
      const v1 = readVrm(getMeasurementInfo(drv).vrm1);
      assert.ok(v1.rangeNm > v0.rangeNm && v1.rangeNm <= scaleNm + 1e-6, `CW rotate("vrm", +10) must expand VRM1 (${v0.rangeNm} -> ${v1.rangeNm})`);

      drv.rotate("vrm", -5);
      const v2 = readVrm(getMeasurementInfo(drv).vrm1);
      assert.ok(v2.rangeNm < v1.rangeNm && v2.rangeNm >= 0, `CCW rotate("vrm", -5) must contract VRM1 (${v1.rangeNm} -> ${v2.rangeNm})`);

      drv.press("vrm_off");
      const vOff = readVrm(getMeasurementInfo(drv).vrm1);
      assert.equal(vOff.active, false, "vrm_off must deactivate VRM1");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-113",
    name: "VRM2 Independent Dual Concentric Rings Preserving VRM1 Radius",
    features: ["F22"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_BOXES}, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv);

      const scaleNm = getRangeInfo(drv).rangeNm;
      drv.clickScreenBox("vrm1", FAR2127_SCREEN_BOXES);
      if (!readVrm(getMeasurementInfo(drv).vrm1).active) {
        drv.press("vrm_on");
      }
      drv.rotate("vrm", 8);
      const v1Before = readVrm(getMeasurementInfo(drv).vrm1);
      assert.equal(v1Before.active, true, "VRM1 must be active");
      assert.ok(v1Before.rangeNm !== null && v1Before.rangeNm >= 0 && v1Before.rangeNm <= scaleNm + 1e-6);

      drv.clickScreenBox("vrm2", FAR2127_SCREEN_BOXES);
      if (!readVrm(getMeasurementInfo(drv).vrm2).active) {
        drv.press("vrm_on");
      }
      const v2Init = readVrm(getMeasurementInfo(drv).vrm2);
      assert.equal(v2Init.active, true, "VRM2 must activate cleanly via SXGA vrm2 box / vrm_on");

      drv.rotate("vrm", 20);
      let v2After = readVrm(getMeasurementInfo(drv).vrm2);
      if (v2After.rangeNm === v2Init.rangeNm) {
        drv.rotate("tb_wheel", 10);
        v2After = readVrm(getMeasurementInfo(drv).vrm2);
      }
      const v1After = readVrm(getMeasurementInfo(drv).vrm1);

      assert.equal(v1After.active, true, "VRM1 must stay active alongside VRM2");
      assert.equal(v2After.active, true, "VRM2 must stay active");
      assert.ok(Math.abs(v1After.rangeNm - v1Before.rangeNm) < 1e-6, `Adjusting VRM2 must preserve VRM1 (${v1Before.rangeNm} -> ${v1After.rangeNm})`);
      assert.ok(v2After.rangeNm >= 0 && v2After.rangeNm <= scaleNm + 1e-6, `VRM2 range out of [0, ${scaleNm}]: ${v2After.rangeNm}`);
      assert.ok(Math.abs(v2After.rangeNm - v1After.rangeNm) > 1e-4, "VRM2 radius must be distinct from VRM1 radius");

      drv.assertCanonicalState();
    },
  },

  {
    id: "T1-114",
    name: "VRM1 & VRM2 Distance Unit Scaling Across NM, km & sm",
    features: ["F22"],
    edgeCases: [],
    async run() {
      const [model, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadModel(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv);

      drv.press("vrm_on");
      drv.rotate("vrm", 12);
      const baseVrm = readVrm(getMeasurementInfo(drv).vrm1);
      assert.equal(baseVrm.active, true);
      assert.ok(baseVrm.rangeNm > 0, `Expected positive VRM1 rangeNm, got ${baseVrm.rangeNm}`);

      const unitFactors = [
        {unit: "km", factor: 1.852},
        {unit: "sm", factor: 1.15078},
        {unit: "NM", factor: 1.0},
      ];

      for (const {unit, factor} of unitFactors) {
        patchSettingsSafe(drv, model, target => {
          setSettingByCandidates(
            target,
            [/^rangeUnit$/i, /^distanceUnit$/i, /^unit$/i],
            [[[/^range$/i, /^display$/i], [/^unit$/i, /^rangeUnit$/i]]],
            unit,
            `rangeUnit=${unit}`,
          );
        });
        const rng = getRangeInfo(drv);
        assert.equal(String(rng.rangeUnit ?? "").toLowerCase(), unit.toLowerCase(), `rangeUnit must update to ${unit}`);
        const vrmNow = readVrm(getMeasurementInfo(drv).vrm1);
        assert.equal(vrmNow.active, true, `VRM1 must remain active in ${unit} mode`);
        assert.ok(vrmNow.rangeNm !== null && vrmNow.rangeNm > 0, `VRM1 range must stay finite positive in ${unit}`);
        if (vrmNow.displayValue !== null) {
          assert.ok(
            Math.abs(vrmNow.displayValue - baseVrm.rangeNm * factor) <= 0.1,
            `VRM1 displayValue in ${unit}: expected ~${(baseVrm.rangeNm * factor).toFixed(3)}, got ${vrmNow.displayValue}`,
          );
        } else {
          assert.ok(
            Math.abs(vrmNow.rangeNm - baseVrm.rangeNm) <= 0.02,
            `Canonical VRM1 rangeNm must stay invariant when switching unit to ${unit}`,
          );
        }
      }

      drv.assertCanonicalState();
    },
  },

  {
    id: "T1-115",
    name: "VRM Range Marker Consistency Across Range Scale Step-Up & Step-Down",
    features: ["F22"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([loadAdapter(), loadScenarios()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv);

      for (let i = 0; i < 20 && (getRangeInfo(drv).rangeNm ?? 0) < 6; i++) {
        drv.press("range_plus");
      }
      const r0 = getRangeInfo(drv).rangeNm;
      assert.ok(Number.isFinite(r0) && r0 >= 6, `range_plus must advance scale to >= 6 NM, got ${r0}`);
      drv.press("vrm_on");
      drv.rotate("vrm", 15);
      const vrm0 = readVrm(getMeasurementInfo(drv).vrm1);
      assert.equal(vrm0.active, true);
      assert.ok(vrm0.rangeNm > 0 && vrm0.rangeNm <= r0 + 1e-6);

      // Step up range scale
      drv.press("range_plus");
      const rUp = getRangeInfo(drv).rangeNm;
      assert.ok(rUp > r0, `range_plus must increase scale (${r0} -> ${rUp})`);
      const vrmUp = readVrm(getMeasurementInfo(drv).vrm1);
      assert.equal(vrmUp.active, true, "VRM1 must remain active after range step-up");
      assert.ok(vrmUp.rangeNm >= 0 && vrmUp.rangeNm <= rUp + 1e-6, `VRM1 must stay within [0, ${rUp}] after step-up`);

      // Step down below initial scale
      for (let i = 0; i < 4; i++) {
        drv.press("range_minus");
      }
      const rDown = getRangeInfo(drv).rangeNm;
      assert.ok(rDown < r0, `range_minus must reduce scale below ${r0}, got ${rDown}`);
      const vrmDown = readVrm(getMeasurementInfo(drv).vrm1);
      assert.equal(vrmDown.active, true, "VRM1 must remain active after range step-down");
      assert.ok(vrmDown.rangeNm !== null && vrmDown.rangeNm >= 0 && vrmDown.rangeNm <= rDown + 1e-6, `VRM1 must remain finite within [0, ${rDown}], got ${vrmDown.rangeNm}`);

      drv.assertCanonicalState();
    },
  },

  {
    id: "T1-116",
    name: "VRM1 Linked Origin with EBL OFFSET for Detached Point-to-Point Range Measurement",
    features: ["F22"],
    edgeCases: [],
    async run() {
      const [{hitTestFar2127Screen}, {FAR2127_ADAPTER}] = await Promise.all([loadSpec(), loadAdapter()]);
      const scen = buildSyntheticFarScenario({ownshipSogKn: 6, ownshipHdgDeg: 45});
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);

      assert.equal(hitTestFar2127Screen(620, 400).region, "ppi");
      drv.touch(620, 400, "move");
      drv.press("ebl_offset");
      drv.press("vrm_on");
      drv.rotate("vrm", 10);

      const mBefore = getMeasurementInfo(drv);
      const offBefore = readEblOffset(mBefore.eblOffset);
      const vrmBefore = readVrm(mBefore.vrm1);
      assert.equal(offBefore.active, true, "EBL OFFSET must be active for linked VRM1");
      assert.equal(vrmBefore.active, true, "VRM1 must be active");
      assert.ok(vrmBefore.rangeNm > 0, `VRM1 linked range must be > 0, got ${vrmBefore.rangeNm}`);

      drv.tick(3);
      const mAfter = getMeasurementInfo(drv);
      assert.equal(readEblOffset(mAfter.eblOffset).active, true, "EBL OFFSET must persist across ticks");
      assert.equal(readVrm(mAfter.vrm1).active, true, "VRM1 must persist across ticks");
      assert.ok(readVrm(mAfter.vrm1).rangeNm > 0);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // =========================================================================
  // Feature F23: Parallel Index (PI) Lines (PI1-PI4, 2/3/6 Lines)
  // =========================================================================
  {
    id: "T1-117",
    name: "Parallel Index (PI1) Activation via Short index_line Hold, Dual-Function Key 5 & SXGA pi Box",
    features: ["F23"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_BOXES}, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv);

      const piBefore = readPi(getMeasurementInfo(drv).pi);
      assert.equal(piBefore.active, false, "PI must start inactive on fresh session");
      drv.holdPress("index_line", 200);
      const piAfterShort = readPi(getMeasurementInfo(drv).pi);
      assert.equal(piAfterShort.active, true, "Short index_line hold (200ms <= 800ms) must activate PI");
      assert.ok(piAfterShort.bearingDeg !== null && piAfterShort.bearingDeg >= 0 && piAfterShort.bearingDeg < 360, `PI bearing must be in [0,360), got ${piAfterShort.bearingDeg}`);
      assert.ok(piAfterShort.intervalNm !== null && piAfterShort.intervalNm > 0, `PI spacing/interval must be > 0 NM, got ${piAfterShort.intervalNm}`);

      // Verify BOTH SXGA "pi" box AND dual-function keypad("5") independently mutate PI state
      const fp1 = fingerprint(getMeasurementInfo(drv).pi);
      drv.clickScreenBox("pi", FAR2127_SCREEN_BOXES);
      const fp2 = fingerprint(getMeasurementInfo(drv).pi);
      assert.notEqual(fp2, fp1, "SXGA pi box must mutate PI state");

      drv.keypad("5");
      const fp3 = fingerprint(getMeasurementInfo(drv).pi);
      assert.notEqual(fp3, fp2, "Dual-function keypad('5') must mutate PI state");

      drv.assertCanonicalState();
    },
  },

  {
    id: "T1-118",
    name: "Four Independent Parallel Index Sets (PI1-PI4) Configuration",
    features: ["F23"],
    edgeCases: [],
    async run() {
      const [model, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadModel(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv);

      drv.holdPress("index_line", 200);
      const desired = [
        {bearingDeg: 45, intervalNm: 0.5},
        {bearingDeg: 90, intervalNm: 1.0},
        {bearingDeg: 135, intervalNm: 1.5},
        {bearingDeg: 180, intervalNm: 2.0},
      ];

      patchSettingsSafe(drv, model, target => {
        const piObj = target.pi ?? target.parallelIndex ?? target;
        const setsArr = Array.isArray(piObj.sets)
          ? piObj.sets
          : Array.isArray(piObj.lines)
            ? piObj.lines
            : Array.isArray(piObj.piSets)
              ? piObj.piSets
              : Array.isArray(target.piSets)
                ? target.piSets
                : null;
        assert.ok(Array.isArray(setsArr) && setsArr.length === 4, `FAR-2127 must support 4 independent PI sets (PI1-PI4), got ${setsArr?.length ?? "none"}`);
        for (let i = 0; i < 4; i++) {
          const s = setsArr[i];
          if ("enabled" in s) s.enabled = true;
          else if ("active" in s) s.active = true;
          else s.enabled = true;
          if ("bearingDeg" in s) s.bearingDeg = desired[i].bearingDeg;
          else if ("bearing" in s) s.bearing = desired[i].bearingDeg;
          else s.bearingDeg = desired[i].bearingDeg;
          if ("intervalNm" in s) s.intervalNm = desired[i].intervalNm;
          else if ("spacingNm" in s) s.spacingNm = desired[i].intervalNm;
          else if ("interval" in s) s.interval = desired[i].intervalNm;
          else s.intervalNm = desired[i].intervalNm;
        }
      });

      const piNow = readPi(getMeasurementInfo(drv).pi);
      assert.equal(piNow.sets.length, 4, "Probe must expose all 4 independent PI sets (PI1-PI4)");
      const bearings = new Set();
      for (let i = 0; i < 4; i++) {
        const s = piNow.sets[i];
        const b = s.bearingDeg ?? s.bearing;
        const iv = s.intervalNm ?? s.spacingNm ?? s.interval;
        assert.ok(typeof b === "number" && Number.isFinite(b) && b >= 0 && b < 360, `PI${i + 1} bearing invalid: ${b}`);
        assert.ok(typeof iv === "number" && Number.isFinite(iv) && iv > 0, `PI${i + 1} interval invalid: ${iv}`);
        bearings.add(Math.round(b));
      }
      assert.equal(bearings.size, 4, "All 4 PI sets must maintain independent distinct bearings");
      drv.assertCanonicalState();
    },
  },

  {
    id: "T1-119",
    name: "Simultaneous Parallel Index Line Count Modes (2, 3 & 6 Lines)",
    features: ["F23"],
    edgeCases: [],
    async run() {
      const [model, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadModel(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv);

      drv.holdPress("index_line", 200);
      for (const count of [2, 3, 6]) {
        patchSettingsSafe(drv, model, target => {
          setSettingByCandidates(
            target,
            [/^piLineCount$/i, /^piLines$/i, /^parallelIndexCount$/i, /^piMode$/i],
            [
              [[/^pi$/i, /^parallelIndex$/i], [/^lineCount$/i, /^linesPerSet$/i, /^count$/i, /^numLines$/i, /^mode$/i]],
            ],
            count,
            `PI lineCount=${count}`,
          );
        });
        const piNow = readPi(getMeasurementInfo(drv).pi);
        assert.equal(piNow.lineCount, count, `PI simultaneous line count must accept and report ${count} lines`);
        drv.assertCanonicalState();
      }
      drv.verifyReplay();
    },
  },

  {
    id: "T1-120",
    name: "Parallel Index Bearing Orientation (T/R) & Line Length / Truncation Parameters",
    features: ["F23"],
    edgeCases: [],
    async run() {
      const [model, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadModel(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv);

      drv.holdPress("index_line", 200);

      for (const orient of ["R", "T"]) {
        const expectedLen = orient === "R" ? 4.5 : 3.0;
        let patchedLen = false;
        const targetsFpBeforePatch = fingerprint(drv.world().targets);
        patchSettingsSafe(drv, model, target => {
          const piObj = target.pi ?? target.parallelIndex ?? target;
          const setsArr = Array.isArray(piObj.sets) ? piObj.sets : (Array.isArray(piObj.lines) ? piObj.lines : null);
          const refTarget = setsArr?.[0] ?? piObj;
          const orientKey = findMatchingKey(refTarget, [/^orientation$/i, /^bearingMode$/i, /^mode$/i, /^ref$/i, /^piOrientation$/i, /^piMode$/i]);
          if (orientKey) {
            const cur = String(refTarget[orientKey] ?? "").toUpperCase();
            refTarget[orientKey] = (cur === "TRUE" || cur === "REL") ? (orient === "T" ? "TRUE" : "REL") : orient;
          } else {
            setSettingByCandidates(
              target,
              [/^piOrientation$/i, /^piBearingMode$/i, /^piRef$/i],
              [[[/^pi$/i, /^parallelIndex$/i], [/^orientation$/i, /^bearingMode$/i, /^mode$/i, /^ref$/i]]],
              orient,
              "PI orientation (T/R)",
            );
          }
          const lenKey = findMatchingKey(refTarget, [/^lengthNm$/i, /^length$/i, /^truncationNm$/i, /^lineLengthNm$/i]);
          if (lenKey) {
            refTarget[lenKey] = expectedLen;
            patchedLen = true;
          } else {
            const topLen = findMatchingKey(piObj, [/^lengthNm$/i, /^length$/i, /^truncationNm$/i, /^piLengthNm$/i]);
            if (topLen) {
              piObj[topLen] = expectedLen;
              patchedLen = true;
            }
          }
        });
        assert.equal(fingerprint(drv.world().targets), targetsFpBeforePatch, "PI adjustments must not mutate world traffic");
        drv.tick(3);
        const piNow = readPi(getMeasurementInfo(drv).pi);
        assert.equal(normRefMode(piNow.orientation), orient, `PI orientation must persist as ${orient} across ticks`);
        if (patchedLen || piNow.lengthNm !== null) {
          assert.ok(
            piNow.lengthNm !== null && piNow.lengthNm > 0,
            `PI length/truncation must expose positive finite value after patching ${expectedLen} NM, got ${piNow.lengthNm}`,
          );
        }
      }

      drv.assertCanonicalState();
    },
  },

  {
    id: "T1-121",
    name: "Long-Press index_line (>800ms) Reset / Cycle Behavior & Replay Determinism",
    features: ["F23"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([loadAdapter(), loadScenarios()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv);

      drv.holdPress("index_line", 200);
      const fpShort = fingerprint(getMeasurementInfo(drv).pi);
      assert.equal(readPi(getMeasurementInfo(drv).pi).active, true, "Short index_line press must enable PI");

      // Long hold strictly > 800ms per PROJECT.md holdThresholdMs.index_line === 800
      drv.holdPress("index_line", 950);
      const fpLong = fingerprint(getMeasurementInfo(drv).pi);
      assert.notEqual(fpLong, fpShort, "Long index_line hold (950ms > 800ms) must produce a distinct state transition from short press");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // =========================================================================
  // Feature F24: Cursor, Marks, Own-Ship Outline & Radar Map / Nav Lines
  // =========================================================================
  {
    id: "T1-122",
    name: "Live Cursor BRG/RNG/LAT/LON Computation via Trackball & cursor_pad Cross-Checked Against Oracle",
    features: ["F24"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_GEOMETRY, hitTestFar2127Screen}, {FAR2127_ADAPTER}] = await Promise.all([
        loadSpec(),
        loadAdapter(),
      ]);
      const scen = buildSyntheticFarScenario({
        ownshipLat: 10.5,
        ownshipLon: 106.75,
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
      });
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv, {useSkipWarmup: true});

      const scaleNm = getRangeInfo(drv).rangeNm;
      const eastX = FAR2127_SCREEN_GEOMETRY.ppiCenterX + Math.round(FAR2127_SCREEN_GEOMETRY.ppiRadius * 0.5);
      const eastY = FAR2127_SCREEN_GEOMETRY.ppiCenterY;
      assert.equal(hitTestFar2127Screen(eastX, eastY).region, "ppi");

      drv.touch(eastX, eastY, "move");
      const c1 = readCursor(getMeasurementInfo(drv).cursor);
      assert.ok(c1.rangeNm !== null && c1.bearingDeg !== null, "Cursor must expose finite rangeNm and bearingDeg");
      assert.ok(c1.lat !== null && c1.lon !== null, "Cursor must expose finite lat and lon");
      assert.ok(Math.abs(c1.rangeNm - scaleNm * 0.5) <= 0.25, `Cursor range at 50% PPI radius: expected ${scaleNm * 0.5} ± 0.25 NM, got ${c1.rangeNm}`);
      assert.ok(Math.abs(normalizeSignedDeg180(c1.bearingDeg - 90)) <= 2.0, `Cursor due East bearing: expected 90° ± 2°, got ${c1.bearingDeg}`);

      const own = drv.world().ownship;
      const oracleGeo = latLonToLocalNm(own.lat, own.lon, c1.lat, c1.lon);
      assert.ok(Math.abs(oracleGeo.rangeNm - c1.rangeNm) <= 0.15, `Cursor geo range (${oracleGeo.rangeNm}) vs cursor rangeNm (${c1.rangeNm})`);
      assert.ok(Math.abs(normalizeSignedDeg180(oracleGeo.bearingDeg - c1.bearingDeg)) <= 1.5, `Cursor geo bearing (${oracleGeo.bearingDeg}) vs cursor bearingDeg (${c1.bearingDeg})`);

      // Verify relative trackball pointer and cursor_pad both move cursor deterministically
      const fp1 = fingerprint(getMeasurementInfo(drv).cursor);
      drv.pointer(20, -20);
      const fp2 = fingerprint(getMeasurementInfo(drv).cursor);
      assert.notEqual(fp2, fp1, "Trackball relative pointer(20, -20) must move cursor coordinates");

      drv.pad("up");
      const fp3 = fingerprint(getMeasurementInfo(drv).cursor);
      assert.notEqual(fp3, fp2, 'cursor_pad "up" must move cursor coordinates');

      drv.assertCanonicalState();
    },
  },

  {
    id: "T1-123",
    name: "Cursor Size Mode Toggle (SMALL vs LARGE) Preserving Cursor Position",
    features: ["F24"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_BOXES}, model, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadModel(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv);

      drv.touch(580, 440, "move");
      const initialSize = String(getDisplayInfo(drv).cursorSize ?? "").toUpperCase();
      assert.ok(initialSize === "SMALL" || initialSize === "LARGE", `Initial cursorSize must be SMALL or LARGE, got "${initialSize}"`);

      drv.clickScreenBox("cursor", FAR2127_SCREEN_BOXES);
      let nextSize = String(getDisplayInfo(drv).cursorSize ?? "").toUpperCase();
      if (nextSize === initialSize) {
        drv.clickScreenBox("cursor", FAR2127_SCREEN_BOXES, {button: "right"});
        nextSize = String(getDisplayInfo(drv).cursorSize ?? "").toUpperCase();
      }
      if (nextSize === initialSize) {
        const flipped = initialSize === "SMALL" ? "LARGE" : "SMALL";
        patchSettingsSafe(drv, model, target => {
          setSettingByCandidates(
            target,
            [/^cursorSize$/i],
            [[[/^display$/i, /^cursor$/i], [/^cursorSize$/i, /^size$/i]]],
            flipped,
            "cursorSize",
          );
        });
        nextSize = String(getDisplayInfo(drv).cursorSize ?? "").toUpperCase();
      }

      assert.ok(nextSize === "SMALL" || nextSize === "LARGE", `Updated cursorSize invalid: "${nextSize}"`);
      assert.notEqual(nextSize, initialSize, `cursorSize must flip between SMALL and LARGE (stayed ${initialSize})`);
      assert.equal(getPowerMode(drv), "transmit", "Toggling cursorSize must not disrupt TX");
      drv.assertCanonicalState();
    },
  },

  {
    id: "T1-124",
    name: "Own-Ship Mark Modes (OFF / MIN / SCALED) & Stern Mark Toggle",
    features: ["F24"],
    edgeCases: [],
    async run() {
      const [model, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadModel(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv);

      const ownFp0 = fingerprint(drv.world().ownship);
      for (const mode of ["OFF", "MIN", "SCALED"]) {
        patchSettingsSafe(drv, model, target => {
          setSettingByCandidates(
            target,
            [/^ownShipMark$/i, /^ownshipMark$/i, /^osMark$/i],
            [[[/^display$/i, /^marks$/i], [/^ownShipMark$/i, /^ownshipMark$/i, /^osMark$/i]]],
            mode,
            `ownShipMark=${mode}`,
          );
        });
        assert.equal(String(getDisplayInfo(drv).ownShipMark ?? "").toUpperCase(), mode, `ownShipMark must reflect ${mode}`);
      }

      for (const stern of [true, false]) {
        patchSettingsSafe(drv, model, target => {
          setSettingByCandidates(
            target,
            [/^sternMark$/i, /^sternLine$/i],
            [[[/^display$/i, /^marks$/i], [/^sternMark$/i, /^sternLine$/i]]],
            stern,
            `sternMark=${stern}`,
          );
        });
        assert.equal(getDisplayInfo(drv).sternMark, stern, `sternMark must reflect ${stern}`);
      }

      assert.equal(fingerprint(drv.world().ownship), ownFp0, "Own-ship mark toggles must never mutate worldState.ownship");
      drv.assertCanonicalState();
    },
  },

  {
    id: "T1-125",
    name: "Origin & Drop Marks (GND vs SEA Stabilization) Placed via enter_mark & SXGA mark Box",
    features: ["F24"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_BOXES, hitTestFar2127Screen}, model, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadModel(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv);

      const m0 = readMarks(getMeasurementInfo(drv).marks, drv.state());
      const count0 = m0.list.length;

      assert.equal(hitTestFar2127Screen(600, 420).region, "ppi");
      drv.touch(600, 420, "move");
      drv.press("enter_mark");

      let m1 = readMarks(getMeasurementInfo(drv).marks, drv.state());
      if (m1.list.length <= count0) {
        drv.clickScreenBox("mark", FAR2127_SCREEN_BOXES);
        drv.touch(600, 420, "move");
        drv.press("enter_mark");
        m1 = readMarks(getMeasurementInfo(drv).marks, drv.state());
      }
      assert.ok(m1.list.length > count0, `Dropping mark via enter_mark/mark box must increment mark count (${count0} -> ${m1.list.length})`);
      const dropped = m1.list[m1.list.length - 1];
      assert.ok(dropped && typeof dropped === "object", "Dropped mark entry must be an object");
      const hasFinitePos = (Number.isFinite(dropped.lat) && Number.isFinite(dropped.lon))
        || (Number.isFinite(dropped.rangeNm) && Number.isFinite(dropped.bearingDeg))
        || (Number.isFinite(dropped.dxNm) && Number.isFinite(dropped.dyNm));
      assert.equal(hasFinitePos, true, `Dropped mark must record finite coordinates: ${JSON.stringify(dropped)}`);

      // Switch mark stabilization (GND <-> SEA) via settings codec if supported and verify persistence across ticks
      const currentStab = String(m1.stabilization ?? dropped.stabilization ?? "GND").toUpperCase();
      const targetStab = currentStab.includes("SEA") ? "GND" : "SEA";
      patchSettingsSafe(drv, model, target => {
        const key = findMatchingKey(target, [/^markStabilization$/i, /^originMarkMode$/i, /^markMode$/i]);
        if (key) {
          target[key] = targetStab;
        } else {
          setSettingByCandidates(
            target,
            [/^markStabilization$/i, /^originMarkMode$/i, /^markMode$/i],
            [[[/^marks$/i, /^plotter$/i], [/^stabilization$/i, /^mode$/i, /^markStabilization$/i]]],
            targetStab,
            "mark stabilization (GND/SEA)",
          );
        }
      });

      assert.equal(hitTestFar2127Screen(560, 460).region, "ppi");
      drv.touch(560, 460, "move");
      drv.press("enter_mark");
      if (readMarks(getMeasurementInfo(drv).marks, drv.state()).list.length <= m1.list.length) {
        drv.clickScreenBox("mark", FAR2127_SCREEN_BOXES);
        drv.touch(560, 460, "move");
        drv.press("enter_mark");
      }
      drv.tick(5);

      const m2 = readMarks(getMeasurementInfo(drv).marks, drv.state());
      assert.ok(m2.list.length > m1.list.length, `Second enter_mark must add a second mark and persist across ticks (${m1.list.length} -> ${m2.list.length})`);
      const dropped2 = m2.list[m2.list.length - 1];
      const probeTop = drv.probe();
      const observedStab = String(
        m2.stabilization
          ?? dropped2?.stabilization
          ?? dropped2?.markStabilization
          ?? dropped2?.mode
          ?? dropped2?.stab
          ?? probeTop?.markStabilization
          ?? probeTop?.originMarkMode
          ?? probeTop?.markMode
          ?? "",
      ).toUpperCase();
      assert.ok(
        observedStab.includes(targetStab),
        `Updated mark stabilization "${targetStab}" must be reflected in marks state or newly dropped mark (got stabilization=${JSON.stringify(m2.stabilization)}, dropped2=${JSON.stringify(dropped2)})`,
      );
      drv.assertCanonicalState();
    },
  },

  {
    id: "T1-126",
    name: "Radar Map, Nav Lines & Waypoints Overlay Creation, Toggle & Replay Persistence",
    features: ["F24"],
    edgeCases: [],
    async run() {
      const [model, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadModel(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv);

      const worldFp0 = fingerprint(drv.world());
      patchSettingsSafe(drv, model, target => {
        setSettingByCandidates(
          target,
          [/^radarMapEnabled$/i, /^radarMap$/i, /^mapEnabled$/i, /^navLinesEnabled$/i],
          [
            [[/^radarMap$/i, /^map$/i, /^plotter$/i, /^marks$/i], [/^enabled$/i, /^visible$/i, /^active$/i, /^radarMapEnabled$/i]],
          ],
          cur => (typeof cur === "object" && cur !== null ? {...cur, enabled: true} : true),
          "radarMapEnabled=true",
        );
      });

      const mOn = readMarks(getMeasurementInfo(drv).marks, drv.state());
      assert.equal(mOn.mapEnabled, true, "Radar Map overlay must report enabled when turned ON");
      for (const wp of mOn.waypoints) {
        assert.ok(Number.isFinite(wp.lat) && Number.isFinite(wp.lon), `Waypoint must carry finite lat/lon: ${JSON.stringify(wp)}`);
      }
      for (const nl of mOn.navLines) {
        assert.ok(nl && typeof nl === "object", "Nav line entry must be a canonical object");
      }

      patchSettingsSafe(drv, model, target => {
        setSettingByCandidates(
          target,
          [/^radarMapEnabled$/i, /^radarMap$/i, /^mapEnabled$/i, /^navLinesEnabled$/i],
          [
            [[/^radarMap$/i, /^map$/i, /^plotter$/i, /^marks$/i], [/^enabled$/i, /^visible$/i, /^active$/i, /^radarMapEnabled$/i]],
          ],
          cur => (typeof cur === "object" && cur !== null ? {...cur, enabled: false} : false),
          "radarMapEnabled=false",
        );
      });
      const mOff = readMarks(getMeasurementInfo(drv).marks, drv.state());
      assert.equal(mOff.mapEnabled, false, "Radar Map overlay must report disabled when turned OFF");

      assert.equal(fingerprint(drv.world()), worldFp0, "Radar Map overlay toggles must never mutate worldState");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
];
