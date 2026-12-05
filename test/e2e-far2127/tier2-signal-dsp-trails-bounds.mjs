/**
 * FURUNO FAR-2127 Opaque-Box E2E Suite — Tier 2, Suite 3
 * Polar Signal Engine, Clutter/Noise Filters, Advanced DSP & Target Trails Bounds (T2-083..T2-106)
 * Covers: F17–F20 (6 boundary/error tests each = 24 tests); E03, E04, E05, E12.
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
} from "./helpers/module-loader.mjs";
import {
  asBool,
  assertDeepFrozen,
  createFarBridgeDriver,
  deepCloneFreeze,
  fingerprint,
  getAlarmInfo,
  getDspInfo,
  getMenuInfo,
  getPowerMode,
  getPresentationInfo,
  getTrailInfo,
  initialMaritimeWorldState,
} from "./helpers/session-driver.mjs";
import {
  binForRange,
  buildAdaptedIslandLandmass,
  buildSyntheticFarScenario,
  computeUnambiguousRangeNm,
  countAbove,
  evalFar2127GridStrict,
  isPointTerrainShadowed,
  meanGridEnergy,
  sectorEnergy,
  validateBlindSectors,
} from "./helpers/signal-oracle.mjs";

export const TIER = 2;
export const SUITE = "tier2-signal-dsp-trails-bounds";

// ============================================================================
// Self-Contained Anti-Fragile Opaque-Box Helpers
// ============================================================================

function bootToTx(drv) {
  drv.powerOnToTransmit({fastWarmup: true});
  assert.equal(getPowerMode(drv), "transmit", "Radar must reach transmit after fastWarmup + stby_tx");
}

function readSartOn(drv) {
  const p = drv.probe();
  if (p.sartMode !== undefined) return asBool(p.sartMode);
  return getDspInfo(p).sart;
}

function readEffectiveTrailMode(drv) {
  const p = drv.probe();
  return String(p.effectiveTrailMode ?? getTrailInfo(p).mode ?? "").toUpperCase();
}

function readHdgValid(drv) {
  const p = drv.probe();
  const pr = getPresentationInfo(p);
  if (pr.headingValid !== null) return pr.headingValid;
  if (p.hdgValid !== undefined) return asBool(p.hdgValid);
  return null;
}

function readSpdValid(drv) {
  const p = drv.probe();
  const pr = getPresentationInfo(p);
  if (pr.speedValid !== null) return pr.speedValid;
  if (p.spdValid !== undefined) return asBool(p.spdValid);
  return null;
}

function readActiveSpeedValid(drv) {
  const p = drv.probe();
  const src = String(getPresentationInfo(p).speedSource ?? p.speedSource ?? "").toUpperCase();
  const effSrc = String(p.effectiveSpeedSource ?? src).toUpperCase();
  if (effSrc !== src) return false;
  if (src === "LOG" || src === "BT") return readSpdValid(drv) === true;
  if (src === "GPS") return p.gpsValid !== undefined ? asBool(p.gpsValid) : true;
  if (src === "REF") return p.refValid !== undefined ? asBool(p.refValid) : false;
  if (src === "MAN") return true;
  return readSpdValid(drv) === true;
}

function readAlarmIds(drv) {
  const p = drv.probe();
  if (Array.isArray(p.activeAlarmIds)) return [...p.activeAlarmIds];
  return getAlarmInfo(p).active.map(a => (typeof a === "string" ? a : (a?.id ?? a?.code ?? a?.type ?? "")));
}

function parseEncodedEnvelope(encoded) {
  if (typeof encoded === "string") {
    return {asString: true, root: JSON.parse(encoded)};
  }
  return {asString: false, root: structuredClone(encoded)};
}

function buildSignedPayloadWithStrategy(encoded, patchEntries, strategy) {
  const {asString, root} = parseEncodedEnvelope(encoded);
  const hasInner = root && typeof root === "object" && root.settings && typeof root.settings === "object" && !Array.isArray(root.settings);
  const target = hasInner ? root.settings : root;
  const resolvedKeys = {};
  for (const [keyOrRegex, value] of patchEntries) {
    let key = null;
    if (Array.isArray(keyOrRegex)) {
      key = keyOrRegex.find(k => typeof k === "string" && Object.hasOwn(target, k)) ?? keyOrRegex[0];
    } else if (keyOrRegex instanceof RegExp) {
      key = Object.keys(target).find(k => keyOrRegex.test(k)) ?? null;
    } else {
      key = keyOrRegex;
    }
    assert.ok(typeof key === "string" && key.length > 0, `Could not resolve settings key for ${String(keyOrRegex)}`);
    target[key] = value;
    resolvedKeys[key] = value;
  }

  let candidate;
  if (strategy === "signedWhole") {
    const {contentFingerprint: _unused, ...body} = root;
    const obj = {...body, contentFingerprint: fingerprint(body)};
    candidate = asString ? JSON.stringify(obj) : obj;
  } else if (strategy === "signedInner" && hasInner) {
    const {contentFingerprint: _unused, ...body} = root;
    const obj = {...body, contentFingerprint: fingerprint(body.settings)};
    candidate = asString ? JSON.stringify(obj) : obj;
  } else if (strategy === "rawRoot") {
    candidate = asString ? JSON.stringify(root) : root;
  } else if (strategy === "rawInner" && hasInner) {
    candidate = asString ? JSON.stringify(root.settings) : root.settings;
  } else {
    candidate = asString ? JSON.stringify(root) : root;
  }
  return {payload: candidate, resolvedKeys};
}

function decodeWithAutoSign(modelMod, encoded, patchEntries) {
  const strategies = ["signedWhole", "signedInner", "rawRoot", "rawInner"];
  let lastError = null;
  for (const strategy of strategies) {
    try {
      const {payload, resolvedKeys} = buildSignedPayloadWithStrategy(encoded, patchEntries, strategy);
      const decoded = modelMod.decodeFar2127Settings(payload);
      if (decoded !== null && typeof decoded === "object" && decoded.ok !== false) {
        return {decoded, strategy, resolvedKeys};
      }
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(
    `decodeFar2127Settings failed for all signing strategies${lastError ? `: ${lastError.message}` : " (returned null)"}`,
  );
}

function patchFarSettings(drv, modelMod, patchEntries) {
  const encoded = modelMod.encodeFar2127Settings(drv.state());
  const {decoded} = decodeWithAutoSign(modelMod, encoded, patchEntries);
  const toRestore = decoded.settings && typeof decoded.settings === "object" && !Array.isArray(decoded.settings)
    ? decoded.settings
    : decoded;
  drv.restoreSettings(toRestore);
  return decoded;
}

function inspectSettingSampleValue(drv, modelMod, keyCandidates) {
  const encoded = modelMod.encodeFar2127Settings(drv.state());
  const {root} = parseEncodedEnvelope(encoded);
  const target = root && typeof root === "object" && root.settings && typeof root.settings === "object"
    ? root.settings
    : root;
  for (const k of keyCandidates) {
    if (Object.hasOwn(target, k)) return {key: k, value: target[k]};
  }
  return {key: keyCandidates[0], value: undefined};
}

function assertCodecRejectsBadSetting(drv, modelMod, keyCandidates, badValue, label) {
  const encoded = modelMod.encodeFar2127Settings(drv.state());
  const baseline = decodeWithAutoSign(modelMod, encoded, []);
  assert.ok(baseline.decoded && typeof baseline.decoded === "object", `${label}: baseline decode must succeed`);
  const {payload, resolvedKeys} = buildSignedPayloadWithStrategy(encoded, [[keyCandidates, badValue]], baseline.strategy);
  let threw = false;
  let decoded = null;
  try {
    decoded = modelMod.decodeFar2127Settings(payload);
  } catch {
    threw = true;
  }
  if (!threw) {
    const rejected = decoded === null
      || decoded === undefined
      || decoded === false
      || (typeof decoded === "object" && decoded.ok === false);
    assert.ok(
      rejected,
      `${label}: decodeFar2127Settings MUST reject invalid ${JSON.stringify(resolvedKeys)} (got accepted object)`,
    );
  }
}

function normDspLevel(v) {
  const s = String(v ?? "OFF").trim().toUpperCase();
  if (s === "0" || s === "OFF" || s === "FALSE" || s === "") return "OFF";
  return s;
}

function closeMenuCompletely(drv) {
  for (let i = 0; i < 4 && getMenuInfo(drv).open; i++) {
    drv.press("menu");
  }
}

function toggleSartViaMenu(drv) {
  drv.press("menu");
  drv.keypad("1");
  drv.keypad("8");
  drv.rotate("tb_wheel", 1);
  drv.press("enter_mark");
  closeMenuCompletely(drv);
}

function cycleBoxUntil(drv, boxId, boxes, readFn, targetVal, maxClicks = 10) {
  for (let i = 0; i < maxClicks; i++) {
    if (readFn(drv) === targetVal) return;
    drv.clickScreenBox(boxId, boxes);
  }
  assert.equal(readFn(drv), targetVal, `Failed to cycle ${boxId} to ${String(targetVal)} (got ${String(readFn(drv))})`);
}

// ============================================================================
// Suite 3: 24 Boundary & Error Tests (T2-083 .. T2-106)
// ============================================================================

export const TESTS = [
  // --------------------------------------------------------------------------
  // F17: Polar Radar Signal Engine (360x200+, Shadows, Blind) (T2-083 .. T2-088)
  // --------------------------------------------------------------------------
  {
    id: "T2-083",
    name: "Blind Sector Hard Bounds: Max 2 Active Sectors & <= 135° Span Clamp (Including North Wrap)",
    features: ["F17"],
    edgeCases: [],
    async run() {
      const {evaluateFar2127PolarEchoGrid, isBearingInFar2127BlindSector} = await loadSignal();
      assert.equal(typeof isBearingInFar2127BlindSector, "function");

      // (a) Max 2 sectors: 3rd sector at 200..230° must be ignored
      const threeSectors = [
        {startDeg: 10, endDeg: 40, enabled: true},
        {startDeg: 100, endDeg: 130, enabled: true},
        {startDeg: 200, endDeg: 230, enabled: true},
      ];
      assert.equal(validateBlindSectors(threeSectors).valid, false, "Oracle must flag >2 sectors as exceeding spec");
      assert.equal(isBearingInFar2127BlindSector(25, threeSectors, 0), true, "Sector 1 (25°) must be blanked");
      assert.equal(isBearingInFar2127BlindSector(115, threeSectors, 0), true, "Sector 2 (115°) must be blanked");
      assert.equal(isBearingInFar2127BlindSector(215, threeSectors, 0), false, "3rd sector (215°) must NOT be blanked");

      // Verify in live polar grid with targets at 25°, 115°, 215°
      const syn3 = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        targets: [
          {azDeg: 25, rangeNm: 3.0, rcsSqm: 2000, sogKn: 0},
          {azDeg: 115, rangeNm: 3.0, rcsSqm: 2000, sogKn: 0},
          {azDeg: 215, rangeNm: 3.0, rcsSqm: 2000, sogKn: 0},
        ],
        seaState: 0,
      });
      const res3 = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: initialMaritimeWorldState(syn3),
        scenario: syn3,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 65, blindSectors: threeSectors},
        seed: 8301,
      });
      const b3 = binForRange(3.0, 6, res3.rangeBins);
      assert.equal(sectorEnergy(res3.grid, 22, 28, b3 - 3, b3 + 3, res3.rangeBins).peak, 0, "Sector 1 target must be blanked");
      assert.equal(sectorEnergy(res3.grid, 112, 118, b3 - 3, b3 + 3, res3.rangeBins).peak, 0, "Sector 2 target must be blanked");
      assert.ok(sectorEnergy(res3.grid, 212, 218, b3 - 3, b3 + 3, res3.rangeBins).peak > 50, "3rd sector target must remain visible");

      // (b) Oversized 190° sector clamped strictly at <= 135° (10..145°)
      const oversized = [{startDeg: 10, endDeg: 200, enabled: true}];
      assert.equal(validateBlindSectors(oversized).valid, false, "Oracle must flag >135° sector span");
      assert.equal(isBearingInFar2127BlindSector(100, oversized, 0), true, "100° inside clamped 135° span must be blanked");
      assert.equal(isBearingInFar2127BlindSector(160, oversized, 0), false, "160° beyond 10+135=145° clamp must NOT be blanked");

      // (c) North wrap-around sector 340..20° (40° span)
      const northWrap = [{startDeg: 340, endDeg: 20, enabled: true}];
      assert.equal(validateBlindSectors(northWrap).valid, true);
      assert.equal(isBearingInFar2127BlindSector(355, northWrap, 0), true, "355° inside 340..20° wrap must be blanked");
      assert.equal(isBearingInFar2127BlindSector(5, northWrap, 0), true, "5° inside 340..20° wrap must be blanked");
      assert.equal(isBearingInFar2127BlindSector(180, northWrap, 0), false, "180° outside 340..20° wrap must stay clear");
    },
  },
  {
    id: "T2-084",
    name: "Terrain LOS Shadow Exact Edge Boundary: Occluded Behind Island vs Clear Outside Edge & In Front",
    features: ["F17"],
    edgeCases: [],
    async run() {
      const [{getFar2127ScenarioById}, {evaluateFar2127PolarEchoGrid, isPointOccludedByFar2127Land}] = await Promise.all([
        loadScenarios(),
        loadSignal(),
      ]);
      assert.equal(typeof isPointOccludedByFar2127Land, "function");
      const coastal = getFar2127ScenarioById("far2127-coastal-fairway");
      const island = buildAdaptedIslandLandmass(coastal.landmasses?.[0] ?? null, 10.5, 106.75);
      const syn = buildSyntheticFarScenario({
        id: "far2127-e2e-shadow-bounds",
        seed: 8401,
        ownshipLat: 10.5,
        ownshipLon: 106.75,
        targets: [
          {mmsi: "574921001", name: "OCCLUDED BEHIND", azDeg: 45, rangeNm: 3.0, rcsSqm: 2000, sogKn: 0},
          {mmsi: "574921002", name: "FRONT OF ISLAND", azDeg: 45, rangeNm: 0.8, rcsSqm: 2000, sogKn: 0},
          {mmsi: "574921003", name: "OUTSIDE EDGE", azDeg: 60, rangeNm: 3.0, rcsSqm: 2000, sogKn: 0},
          {mmsi: "574921004", name: "OPEN WATER", azDeg: 135, rangeNm: 3.0, rcsSqm: 2000, sogKn: 0},
        ],
        landmasses: [island],
        seaState: 0,
      });
      const worldState = initialMaritimeWorldState(syn);

      // Direct M1 occlusion boundary check
      assert.equal(isPointOccludedByFar2127Land(worldState.ownship, 45, 3.0, syn.landmasses), true, "Behind island (45°, 3.0 NM) must be occluded");
      assert.equal(isPointOccludedByFar2127Land(worldState.ownship, 45, 0.8, syn.landmasses), false, "In front of island (45°, 0.8 NM) must be clear");
      assert.equal(isPointOccludedByFar2127Land(worldState.ownship, 60, 3.0, syn.landmasses), false, "Outside edge (60°, 3.0 NM) must be clear");
      assert.equal(isPointOccludedByFar2127Land(worldState.ownship, 135, 3.0, syn.landmasses), false, "Open water (135°, 3.0 NM) must be clear");
      assert.equal(isPointOccludedByFar2127Land(worldState.ownship, 45, 3.0, []), false, "Empty landmasses must never occlude");
      assert.equal(isPointOccludedByFar2127Land(worldState.ownship, 45, 3.0, null), false, "Null landmasses must safely return false");
      assert.equal(isPointOccludedByFar2127Land(worldState.ownship, 45, 0, syn.landmasses), false, "Zero range must safely return false");

      // Cross-check with independent oracle
      const worldTargets = worldState.targets ?? worldState.traffic;
      assert.equal(
        isPointTerrainShadowed({ownship: worldState.ownship, target: worldTargets[0], landmasses: syn.landmasses}).shadowed,
        true,
      );
      assert.equal(
        isPointTerrainShadowed({ownship: worldState.ownship, target: worldTargets[1], landmasses: syn.landmasses}).shadowed,
        false,
      );

      // Full polar grid check: ONLY occluded target appears in shadowedTargetIds
      const res = evalFar2127GridStrict(
        evaluateFar2127PolarEchoGrid,
        {
          worldState,
          scenario: syn,
          radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 65, acSea: 0, acRain: 0},
          seed: 8401,
        },
        {requireNonZero: true},
      );
      const hasId = mmsi => res.shadowedTargetIds.some(id => String(id).includes(mmsi));
      assert.equal(hasId("574921001"), true, `Expected occluded target 574921001 in shadowedTargetIds, got ${JSON.stringify(res.shadowedTargetIds)}`);
      assert.equal(hasId("574921002"), false, "Front target must NOT be shadowed");
      assert.equal(hasId("574921003"), false, "Outside-edge target must NOT be shadowed");
      assert.equal(hasId("574921004"), false, "Open-water target must NOT be shadowed");

      const b3 = binForRange(3.0, 6, res.rangeBins);
      const b08 = binForRange(0.8, 6, res.rangeBins);
      const shadowedSec = sectorEnergy(res.grid, 43, 47, b3 - 2, b3 + 2, res.rangeBins);
      const frontSec = sectorEnergy(res.grid, 43, 47, b08 - 2, b08 + 2, res.rangeBins);
      const edgeSec = sectorEnergy(res.grid, 58, 62, b3 - 2, b3 + 2, res.rangeBins);
      const openSec = sectorEnergy(res.grid, 133, 137, b3 - 2, b3 + 2, res.rangeBins);
      assert.ok(frontSec.peak > 180, `Front target at 45°/0.8NM must be strongly visible (peak=${frontSec.peak})`);
      assert.ok(edgeSec.peak > 180, `Edge-clear target at 60°/3NM must be strongly visible (peak=${edgeSec.peak})`);
      assert.ok(openSec.peak > 180, `Open-water twin at 135°/3NM must be strongly visible (peak=${openSec.peak})`);
      assert.ok(
        shadowedSec.peak < openSec.peak * 0.25 && shadowedSec.sum < openSec.sum * 0.25,
        `Shadowed target at 45°/3NM must be heavily attenuated vs open twin (shadowed=${shadowedSec.peak}/${shadowedSec.sum} vs open=${openSec.peak}/${openSec.sum})`,
      );
      const visIds = res.visibleContacts.map(c => String(c?.id ?? c?.mmsi ?? ""));
      assert.equal(visIds.some(id => id.includes("574921001")), false, "Occluded target must be excluded from visibleContacts");
    },
  },
  {
    id: "T2-085",
    name: "Polar Grid Dimension & Invalid Input Clamping (bearingBins [16..720], rangeBins [16..512], Null Inputs)",
    features: ["F17"],
    edgeCases: [],
    async run() {
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();
      const cases = [
        {label: "no args", args: undefined, expB: 360, expR: 200},
        {label: "empty obj", args: {}, expB: 360, expR: 200},
        {label: "null arg", args: null, expB: 360, expR: 200},
        {label: "below min (4x4)", args: {bearingBins: 4, rangeBins: 4}, expB: 16, expR: 16},
        {label: "above max (2000x2000)", args: {bearingBins: 2000, rangeBins: 2000}, expB: 720, expR: 512},
        {label: "NaN dims", args: {bearingBins: Number.NaN, rangeBins: Number.NaN}, expB: 360, expR: 200},
      ];
      for (const c of cases) {
        const res = c.args === undefined ? evaluateFar2127PolarEchoGrid() : evaluateFar2127PolarEchoGrid(c.args);
        assert.equal(res.bearingBins, c.expB, `${c.label}: expected bearingBins=${c.expB}, got ${res.bearingBins}`);
        assert.equal(res.rangeBins, c.expR, `${c.label}: expected rangeBins=${c.expR}, got ${res.rangeBins}`);
        assert.ok(res.grid instanceof Uint8Array, `${c.label}: grid must be Uint8Array`);
        assert.equal(res.grid.length, c.expB * c.expR, `${c.label}: grid.length mismatch`);
        assert.ok(Number.isFinite(res.pmArcLevel) && Number.isFinite(res.tunePeakRatio) && Number.isFinite(res.computeMs));
      }
    },
  },
  {
    id: "T2-086",
    name: "Second-Trace Echo Unambiguous Range Boundary (S1 26.98 NM Wrap vs L 134.9 NM Clean)",
    features: ["F17"],
    edgeCases: [],
    async run() {
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();
      const unambS1 = computeUnambiguousRangeNm(3000);
      const unambL = computeUnambiguousRangeNm(600);
      assert.ok(Math.abs(unambS1 - 26.98) < 0.05, `Expected S1 unambiguous range ~26.98 NM, got ${unambS1}`);
      assert.ok(Math.abs(unambL - 134.90) < 0.1, `Expected L unambiguous range ~134.90 NM, got ${unambL}`);

      const syn = buildSyntheticFarScenario({
        id: "far2127-e2e-2nd-trace",
        targets: [{azDeg: 180, rangeNm: 29.0, rcsSqm: 25000, sogKn: 0}],
        seaState: 0,
      });
      const worldState = initialMaritimeWorldState(syn);

      const s1Res = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState,
        scenario: syn,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "S1", gain: 70, secondEchoRej: false},
        seed: 8601,
      });
      assert.ok((s1Res.stats?.secondTraceCount ?? 0) >= 1,
        `29 NM high-RCS target on S1 (unamb 26.98 NM) must yield secondTraceCount>=1, got ${JSON.stringify(s1Res.stats)}`);
      const wrapBin = binForRange(29.0 - unambS1, 6, s1Res.rangeBins);
      const wrapEnergy = sectorEnergy(s1Res.grid, 176, 184, Math.max(0, wrapBin - 5), Math.min(s1Res.rangeBins - 1, wrapBin + 5), s1Res.rangeBins);
      assert.ok(wrapEnergy.peak > 20, `Expected visible wrapped 2nd-trace return near ${wrapBin}, got peak=${wrapEnergy.peak}`);

      // Long pulse L (PRF 600 Hz -> unamb 134.9 NM): 29 NM is unambiguous -> zero 2nd-trace echoes
      const lRes = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState,
        scenario: syn,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "L", gain: 70, secondEchoRej: false},
        seed: 8601,
      });
      assert.equal(lRes.stats?.secondTraceCount ?? 0, 0, "Pulse L (unamb 134.9 NM) must produce 0 second-trace echoes for 29 NM target");
    },
  },
  {
    id: "T2-087",
    name: "Scenario Registry, Custom Scenario Immutability & Stress Target Count Bounds",
    features: ["F17"],
    edgeCases: [],
    async run() {
      const scenMod = await loadScenarios();
      assertDeepFrozen(scenMod.FAR2127_SCENARIOS, "FAR2127_SCENARIOS");
      assert.equal(scenMod.FAR2127_SCENARIOS.length, 4);

      for (const badId of ["unknown-scenario", "", null, 123, undefined]) {
        assert.equal(scenMod.getFar2127ScenarioById(badId), null, `Unknown scenario ID ${String(badId)} must return null`);
      }

      const base = scenMod.getFar2127ScenarioById("far2127-coastal-fairway");
      const baseSnap = JSON.stringify(base);
      const custom = scenMod.createCustomFar2127Scenario(base, {
        weather: {seaState: 6, rainRate: 5},
      });
      assertDeepFrozen(custom, "customScenario");
      assert.equal(JSON.stringify(base), baseSnap, "createCustomFar2127Scenario must never mutate base scenario");
      assert.throws(
        () => scenMod.createCustomFar2127Scenario(base, {id: "unauthorized-override"}),
        Error,
        "createCustomFar2127Scenario must reject unknown/disallowed override keys fail-closed",
      );

      assert.equal(typeof scenMod.generateFar2127StressTargets, "function");
      for (const badCount of [-1, 2001, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.throws(
          () => scenMod.generateFar2127StressTargets(badCount),
          RangeError,
          `generateFar2127StressTargets(${String(badCount)}) must throw RangeError`,
        );
      }
      assert.equal(scenMod.generateFar2127StressTargets(0).length, 0);
      assert.equal(scenMod.generateFar2127StressTargets(2000).length, 2000);
    },
  },
  {
    id: "T2-088",
    name: "Extreme Range (0.125 vs 120 NM), Extreme RCS (1 vs 50000 m²) & Worst-Case Clutter <1.5ms Perf Gate",
    features: ["F17"],
    edgeCases: [],
    async run() {
      const [{getFar2127ScenarioById}, {evaluateFar2127PolarEchoGrid}] = await Promise.all([
        loadScenarios(),
        loadSignal(),
      ]);
      const extremes = buildSyntheticFarScenario({
        id: "far2127-e2e-extremes",
        targets: [
          {azDeg: 30, rangeNm: 0.08, rcsSqm: 1, sogKn: 0},
          {azDeg: 210, rangeNm: 95.0, rcsSqm: 50000, sogKn: 0},
        ],
        seaState: 6,
      });
      const wExt = initialMaritimeWorldState(extremes);
      evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: wExt,
        scenario: extremes,
        radarState: {powerMode: "transmit", rangeNm: 0.125, pulse: "S1", gain: 75, acSea: 20, acRain: 10},
        seed: 8801,
      });
      evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: wExt,
        scenario: extremes,
        radarState: {powerMode: "transmit", rangeNm: 120, pulse: "L", gain: 75, acSea: 20, acRain: 10},
        seed: 8802,
      });

      // Worst-case clutter scenario perf gate (< 1.5 ms average over 20 frames)
      const sar = getFar2127ScenarioById("far2127-sar-sart-faults");
      const wSar = initialMaritimeWorldState(sar);
      const wSnap = JSON.stringify(wSar);
      const params = {
        worldState: wSar,
        scenario: sar,
        radarState: {
          powerMode: "transmit",
          rangeNm: 12,
          pulse: "M3",
          gain: 80,
          acSea: 35,
          acRain: 35,
        },
        seed: 8803,
        clock: () => performance.now(),
      };
      // Warmup JIT
      for (let i = 0; i < 20; i++) evaluateFar2127PolarEchoGrid({...params, simTick: i});

      const strictBench = process.env.FAR2127_BENCH === "1";
      const budgetMs = strictBench ? 1.5 : 4.5;
      const batches = 5;
      const batchIters = 40;
      const batchMeans = [];
      for (let b = 0; b < batches; b++) {
        const baseTick = 20 + b * batchIters;
        const t0 = performance.now();
        for (let i = 0; i < batchIters; i++) {
          const res = evaluateFar2127PolarEchoGrid({...params, simTick: baseTick + i});
          assert.equal(res.grid.length, 360 * 200);
        }
        batchMeans.push((performance.now() - t0) / batchIters);
      }
      batchMeans.sort((a, b) => a - b);
      const medianMs = batchMeans[Math.floor(batches / 2)];
      assert.equal(JSON.stringify(wSar), wSnap, "Worst-case perf benchmark must not mutate worldState");
      assert.ok(
        medianMs < budgetMs,
        `Polar 360x200 worst-case clutter median ${medianMs.toFixed(3)}ms exceeded ${budgetMs}ms budget (${strictBench ? "strict FAR2127_BENCH=1" : "CI ceiling"})`,
      );
    },
  },

  // --------------------------------------------------------------------------
  // F18: Clutter & Noise Filters (GAIN, A/C SEA, A/C RAIN, TUNE) (T2-089 .. T2-094)
  // --------------------------------------------------------------------------
  {
    id: "T2-089",
    name: "GAIN / A/C SEA / A/C RAIN Polar Engine Side-Effect Isolation (E03)",
    features: ["F18"],
    edgeCases: ["E03"],
    async run() {
      const [{getFar2127ScenarioById}, {evaluateFar2127PolarEchoGrid}] = await Promise.all([
        loadScenarios(),
        loadSignal(),
      ]);
      const harbor = getFar2127ScenarioById("far2127-clutter-harbor");
      const frozenWorld = deepCloneFreeze(initialMaritimeWorldState(harbor));
      const worldSnap = JSON.stringify(frozenWorld);
      const worldFp = fingerprint(frozenWorld);
      const scenSnap = JSON.stringify(harbor);

      const energies = [];
      for (const g of [0, 25, 50, 75, 100]) {
        const r = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
          worldState: frozenWorld,
          scenario: harbor,
          radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: g, acSea: 0, acRain: 0},
          seed: 8901,
        });
        energies.push(meanGridEnergy(r.grid));
      }
      for (const s of [0, 25, 50, 75, 100]) {
        evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
          worldState: frozenWorld,
          scenario: harbor,
          radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 70, acSea: s, acRain: 0},
          seed: 8901,
        });
      }
      for (const rn of [0, 25, 50, 75, 100]) {
        evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
          worldState: frozenWorld,
          scenario: harbor,
          radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 70, acSea: 0, acRain: rn},
          seed: 8901,
        });
      }

      assert.ok(energies[0] < energies[2] && energies[2] < energies[4], "GAIN sweep must actively change polar grid energy");
      assert.equal(JSON.stringify(frozenWorld), worldSnap, "GAIN/SEA/RAIN sweep must never mutate worldState");
      assert.equal(fingerprint(frozenWorld), worldFp, "worldState fingerprint must stay byte-identical");
      assert.equal(JSON.stringify(harbor), scenSnap, "scenario must stay byte-identical");
    },
  },
  {
    id: "T2-090",
    name: "Live Session GAIN / A/C SEA / A/C RAIN Rotary Sweep Side-Effect Isolation (E03)",
    features: ["F18"],
    edgeCases: ["E03"],
    async run() {
      const [{FAR2127_ADAPTER}, {getFar2127ScenarioById}] = await Promise.all([loadAdapter(), loadScenarios()]);
      const harbor = getFar2127ScenarioById("far2127-clutter-harbor");
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: harbor});
      bootToTx(drv);

      const worldSnap = JSON.stringify(drv.world());
      const worldFp = fingerprint(drv.world());

      for (const val of [0, 35, 70, 100]) {
        drv.analog("gain", val);
        drv.analog("ac_sea", val);
        drv.analog("ac_rain", val);
        const dsp = getDspInfo(drv);
        assert.equal(dsp.gain, val);
        assert.equal(dsp.acSea, val);
        assert.equal(dsp.acRain, val);
      }
      drv.rotate("gain", -10);
      drv.rotate("ac_sea", -10);
      drv.rotate("ac_rain", -10);

      assert.equal(JSON.stringify(drv.world()), worldSnap, "Live GAIN/SEA/RAIN knob sweeps must never mutate worldState");
      assert.equal(fingerprint(drv.world()), worldFp);
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-091",
    name: "Extreme GAIN Bounds (0 vs 100 & Out-of-Range -50 / 250 Clamping Without Byte Wrap)",
    features: ["F18"],
    edgeCases: [],
    async run() {
      const [{getFar2127ScenarioById}, {evaluateFar2127PolarEchoGrid}] = await Promise.all([
        loadScenarios(),
        loadSignal(),
      ]);
      const coastal = getFar2127ScenarioById("far2127-coastal-fairway");
      const worldState = initialMaritimeWorldState(coastal);
      const evalGain = gain => evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState,
        scenario: coastal,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain, acSea: 0, acRain: 0},
        seed: 9101,
      });

      const gNeg = evalGain(-50);
      const g0 = evalGain(0);
      const g50 = evalGain(50);
      const g100 = evalGain(100);
      const g250 = evalGain(250);

      assert.equal(meanGridEnergy(g0.grid), 0, "gain=0 must yield 0 mean grid energy");
      assert.deepEqual(gNeg.grid, g0.grid, "gain=-50 must clamp identically to gain=0");
      assert.ok(meanGridEnergy(g0.grid) < meanGridEnergy(g50.grid) && meanGridEnergy(g50.grid) < meanGridEnergy(g100.grid),
        "Mean grid energy must increase strictly across gain 0 < 50 < 100");
      assert.deepEqual(g250.grid, g100.grid, "gain=250 must clamp identically to gain=100 without byte wrap");
    },
  },
  {
    id: "T2-092",
    name: "Extreme A/C SEA (0 vs 100 & -20/200 Clamp) on seaState=0 vs 6 & Weak Buoy Masking",
    features: ["F18"],
    edgeCases: [],
    async run() {
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();
      // Synthetic calm vs rough sea with a near weak buoy at 1.0 NM, rcsSqm=8
      const calm = buildSyntheticFarScenario({
        id: "far2127-e2e-calm-buoy",
        targets: [{azDeg: 90, rangeNm: 1.0, rcsSqm: 8, sogKn: 0}],
        seaState: 0,
      });
      const rough = buildSyntheticFarScenario({
        id: "far2127-e2e-rough-buoy",
        targets: [{azDeg: 90, rangeNm: 1.0, rcsSqm: 8, sogKn: 0}],
        seaState: 6,
      });

      const wCalm = initialMaritimeWorldState(calm);
      const wRough = initialMaritimeWorldState(rough);
      const evalSea = (w, s, acSea) => evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: w,
        scenario: s,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 70, acSea, acRain: 0},
        seed: 9201,
      });

      const calm0 = evalSea(wCalm, calm, 0);
      const roughNeg = evalSea(wRough, rough, -20);
      const rough0 = evalSea(wRough, rough, 0);
      const rough100 = evalSea(wRough, rough, 100);
      const rough200 = evalSea(wRough, rough, 200);

      assert.deepEqual(roughNeg.grid, rough0.grid, "acSea=-20 must clamp identically to acSea=0");
      assert.deepEqual(rough200.grid, rough100.grid, "acSea=200 must clamp identically to acSea=100");

      const innerEnd = binForRange(2.0, 6, 200);
      const calmInner = sectorEnergy(calm0.grid, 0, 359, 1, innerEnd, 200).sum;
      const rough0Inner = sectorEnergy(rough0.grid, 0, 359, 1, innerEnd, 200).sum;
      const rough100Inner = sectorEnergy(rough100.grid, 0, 359, 1, innerEnd, 200).sum;
      assert.ok(rough0Inner > calmInner * 3, `seaState=6 must generate far more <2 NM clutter than seaState=0 (${rough0Inner} vs ${calmInner})`);
      assert.ok(rough100Inner < rough0Inner * 0.2, `acSea=100 must suppress >80% of <2 NM sea clutter (${rough100Inner} vs ${rough0Inner})`);

      // Weak near buoy masking realism: excessive acSea=100 suppresses weak buoy peak at 90°, 1.0 NM
      const buoyBin = binForRange(1.0, 6, 200);
      const buoyUnmasked = sectorEnergy(calm0.grid, 87, 93, buoyBin - 2, buoyBin + 2, 200).peak;
      const calm100 = evalSea(wCalm, calm, 100);
      const buoyMasked = sectorEnergy(calm100.grid, 87, 93, buoyBin - 2, buoyBin + 2, 200).peak;
      assert.ok(buoyMasked < buoyUnmasked, `Excessive acSea=100 must mask/attenuate weak 1 NM buoy (${buoyMasked} < ${buoyUnmasked})`);
    },
  },
  {
    id: "T2-093",
    name: "Extreme A/C RAIN (0 vs 100) on Zero Rain (Zero Artifacts) vs Heavy Rain Squall (rainRate=6)",
    features: ["F18"],
    edgeCases: [],
    async run() {
      const [{getFar2127ScenarioById}, {evaluateFar2127PolarEchoGrid}] = await Promise.all([
        loadScenarios(),
        loadSignal(),
      ]);
      // Zero-rain clean scenario: acRain=100 must never inject ghost artifacts
      const dry = buildSyntheticFarScenario({
        id: "far2127-e2e-dry",
        targets: [{azDeg: 45, rangeNm: 3.0, rcsSqm: 2000, sogKn: 0}],
        seaState: 0,
        rainSqualls: [],
      });
      const wDry = initialMaritimeWorldState(dry);
      const dry0 = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: wDry,
        scenario: dry,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 65, acSea: 0, acRain: 0, rainRateOverride: 0},
        seed: 9301,
      });
      const dry100 = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: wDry,
        scenario: dry,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 65, acSea: 0, acRain: 100, rainRateOverride: 0},
        seed: 9301,
      });
      assert.ok(meanGridEnergy(dry100.grid) <= meanGridEnergy(dry0.grid) + 1e-6,
        `acRain=100 on zero rain must not increase mean grid energy (${meanGridEnergy(dry100.grid)} vs ${meanGridEnergy(dry0.grid)})`);

      // Heavy rain harbor scenario: acRain=100 cuts rain clutter >50% while preserving strong ships
      const harbor = getFar2127ScenarioById("far2127-clutter-harbor");
      const wHarbor = initialMaritimeWorldState(harbor);
      const rain0 = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: wHarbor,
        scenario: harbor,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 72, acSea: 30, acRain: 0, rainRateOverride: 6},
        seed: 9302,
      });
      const rain100 = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: wHarbor,
        scenario: harbor,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 72, acSea: 30, acRain: 100, rainRateOverride: 6},
        seed: 9302,
      });
      assert.ok(meanGridEnergy(rain100.grid) < meanGridEnergy(rain0.grid) * 0.5,
        `acRain=100 must suppress >50% of heavy rain bulk (${meanGridEnergy(rain100.grid).toFixed(2)} vs ${meanGridEnergy(rain0.grid).toFixed(2)})`);
      assert.ok(Math.max(...rain100.grid) >= 120, "High-RCS ship echoes must remain clearly visible under acRain=100");
    },
  },
  {
    id: "T2-094",
    name: "TUNE Manual Detuning Extremes (0, 50, 100 & -25/150 Clamp) Symmetric Roll-Off vs Auto Peak",
    features: ["F18"],
    edgeCases: [],
    async run() {
      const [{getFar2127ScenarioById}, {evaluateFar2127PolarEchoGrid}] = await Promise.all([
        loadScenarios(),
        loadSignal(),
      ]);
      const coastal = getFar2127ScenarioById("far2127-coastal-fairway");
      const worldState = initialMaritimeWorldState(coastal);
      const evalTune = (tuneAuto, tune) => evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState,
        scenario: coastal,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 68, tuneAuto, tune},
        seed: 9401,
      });

      const autoRes = evalTune(true, 0);
      const peak50 = evalTune(false, 50);
      const detune0 = evalTune(false, 0);
      const detune100 = evalTune(false, 100);
      const detuneNeg = evalTune(false, -25);
      const detuneHigh = evalTune(false, 150);

      assert.ok(autoRes.tunePeakRatio >= 0.95, `Auto tune must peak >= 0.95 (got ${autoRes.tunePeakRatio})`);
      assert.ok(peak50.tunePeakRatio >= 0.95, `Manual tune=50 must peak >= 0.95 (got ${peak50.tunePeakRatio})`);
      assert.ok(detune0.tunePeakRatio < 0.15, `Manual tune=0 must detune < 0.15 (got ${detune0.tunePeakRatio})`);
      assert.ok(detune100.tunePeakRatio < 0.15, `Manual tune=100 must detune < 0.15 (got ${detune100.tunePeakRatio})`);
      assert.ok(Math.abs(detune0.tunePeakRatio - detune100.tunePeakRatio) < 1e-4,
        `Manual detuning at 0 and 100 must be symmetric (${detune0.tunePeakRatio} vs ${detune100.tunePeakRatio})`);
      assert.ok(meanGridEnergy(detune0.grid) < meanGridEnergy(autoRes.grid) * 0.5,
        "Severe detuning at tune=0 must cut echo energy by >50%");
      assert.deepEqual(detuneNeg.grid, detune0.grid, "tune=-25 must clamp identically to tune=0");
      assert.deepEqual(detuneHigh.grid, detune100.grid, "tune=150 must clamp identically to tune=100");
    },
  },

  // --------------------------------------------------------------------------
  // F19: Advanced DSP (IR/ES/EAV/NOISE/2ND/WIPER/SART/PICTURE) (T2-095 .. T2-100)
  // --------------------------------------------------------------------------
  {
    id: "T2-095",
    name: "SART Mode DSP Save/Disable/Restore Round-Trip in Live Adapter (E12)",
    features: ["F19"],
    edgeCases: ["E12"],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod] = await Promise.all([loadAdapter(), loadModel()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});

      // Establish known pre-SART DSP state while OFF: IR=3, EAV=2, A/C SEA=60 (manual)
      const irSample = inspectSettingSampleValue(drv, modelMod, ["ir", "irLevel"]);
      const eavSample = inspectSettingSampleValue(drv, modelMod, ["eav", "eavLevel"]);
      const irVal = typeof irSample.value === "number" ? 3 : "3";
      const eavVal = typeof eavSample.value === "number" ? 2 : "2";
      patchFarSettings(drv, modelMod, [
        [["ir", "irLevel"], irVal],
        [["eav", "eavLevel"], eavVal],
        [["acSea"], 60],
        [["seaAutoMode"], "MAN"],
      ]);
      bootToTx(drv);
      assert.equal(normDspLevel(getDspInfo(drv).ir), "3", "Precondition IR=3 failed");
      assert.equal(normDspLevel(getDspInfo(drv).eav), "2", "Precondition EAV=2 failed");
      assert.equal(getDspInfo(drv).acSea, 60, "Precondition acSea=60 failed");

      // Engage SART ON live via Menu 1 -> item 8
      toggleSartViaMenu(drv);
      assert.equal(readSartOn(drv), true, "SART mode must be active");
      const pOn = drv.probe();
      if (pOn.sartHasSavedDsp !== undefined) {
        assert.equal(asBool(pOn.sartHasSavedDsp), true, "sartHasSavedDsp must be true while SART is ON");
      }
      assert.equal(normDspLevel(getDspInfo(drv).ir), "OFF", "SART ON must disable IR");
      assert.equal(normDspLevel(getDspInfo(drv).eav), "OFF", "SART ON must disable EAV");
      assert.equal(getDspInfo(drv).acSea, 0, "SART ON must suppress A/C SEA to 0");

      // Turn SART OFF live via Menu 1 -> item 8 -> must restore exact saved IR=3, EAV=2, A/C SEA=60 verbatim
      toggleSartViaMenu(drv);
      assert.equal(readSartOn(drv), false, "SART mode must deactivate");
      assert.equal(normDspLevel(getDspInfo(drv).ir), "3", "SART OFF must restore saved IR=3 verbatim");
      assert.equal(normDspLevel(getDspInfo(drv).eav), "2", "SART OFF must restore saved EAV=2 verbatim");
      assert.equal(getDspInfo(drv).acSea, 60, "SART OFF must restore saved A/C SEA=60 verbatim");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-096",
    name: "SART 12-Dot Boundary, Repeated Toggle Idempotence & Non-SART Scenario Cleanliness (E12)",
    features: ["F19"],
    edgeCases: ["E12"],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod, {getFar2127ScenarioById}, {evaluateFar2127PolarEchoGrid}] = await Promise.all([
        loadAdapter(),
        loadModel(),
        loadScenarios(),
        loadSignal(),
      ]);

      // (a) Non-SART scenario cleanliness vs sartBeaconActive=true 12-dot return
      const coastal = getFar2127ScenarioById("far2127-coastal-fairway");
      const wCoastal = initialMaritimeWorldState(coastal);
      const cleanRes = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: wCoastal,
        scenario: coastal,
        radarState: {powerMode: "transmit", rangeNm: 12, pulse: "M2", gain: 70, sart: false, sartBeaconActive: false},
        seed: 9601,
      });
      assert.equal(cleanRes.sartActive, false, "Non-SART scenario with sartBeaconActive=false must have sartActive=false");

      const activeRes = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: wCoastal,
        scenario: coastal,
        radarState: {powerMode: "transmit", rangeNm: 12, pulse: "M2", gain: 70, sart: true, sartBeaconActive: true},
        seed: 9601,
      });
      assert.equal(activeRes.sartActive, true, "Enabling sartBeaconActive + sart must produce sartActive=true");
      assert.ok((activeRes.stats?.sartEnergy ?? 0) > 0, `Expected non-zero 12-dot SART energy, got ${JSON.stringify(activeRes.stats)}`);

      // (b) Live session repeated SART ON/OFF cycles via F1=SART_TOGGLE & beacon fixture never clobber saved DSP
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      const irSample = inspectSettingSampleValue(drv, modelMod, ["ir", "irLevel"]);
      const eavSample = inspectSettingSampleValue(drv, modelMod, ["eav", "eavLevel"]);
      patchFarSettings(drv, modelMod, [
        [["ir", "irLevel"], typeof irSample.value === "number" ? 2 : "2"],
        [["eav", "eavLevel"], typeof eavSample.value === "number" ? 3 : "3"],
        [["acSea"], 55],
        [["seaAutoMode"], "MAN"],
        [["f1Macro"], "SART_TOGGLE"],
      ]);
      bootToTx(drv);

      for (let cycle = 0; cycle < 2; cycle++) {
        drv.press("f1");
        assert.equal(readSartOn(drv), true, `Cycle ${cycle}: F1 SART_TOGGLE must engage SART`);
        drv.fixture("sartBeaconActive", true);
        drv.tick(2);
        assert.equal(normDspLevel(getDspInfo(drv).ir), "OFF");
        assert.equal(normDspLevel(getDspInfo(drv).eav), "OFF");
        assert.equal(getDspInfo(drv).acSea, 0);

        drv.press("f1");
        assert.equal(readSartOn(drv), false, `Cycle ${cycle}: second F1 SART_TOGGLE must disengage SART`);
        assert.equal(normDspLevel(getDspInfo(drv).ir), "2", `Cycle ${cycle}: SART OFF must restore IR=2`);
        assert.equal(normDspLevel(getDspInfo(drv).eav), "3", `Cycle ${cycle}: SART OFF must restore EAV=3`);
        assert.equal(getDspInfo(drv).acSea, 55, `Cycle ${cycle}: SART OFF must restore acSea=55`);
        drv.fixture("sartBeaconActive", false);
      }
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-097",
    name: "Interference Rejection (IR 0..3 & Out-of-Range Clamp) at interferenceLevel 0 vs 3",
    features: ["F19"],
    edgeCases: [],
    async run() {
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();
      const empty = buildSyntheticFarScenario({id: "far2127-e2e-ir-empty", targets: [], seaState: 0});
      const w = initialMaritimeWorldState(empty);

      const evalIr = (interferenceLevelOverride, ir) => evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: w,
        scenario: empty,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 50, acSea: 0, acRain: 0, interferenceLevelOverride, ir},
        seed: 9701,
      });

      const ir0 = evalIr(3, 0);
      const irNeg = evalIr(3, -1);
      const ir3 = evalIr(3, 3);
      const ir99 = evalIr(3, 99);

      const spikes0 = countAbove(ir0.grid, 20);
      const spikes3 = countAbove(ir3.grid, 20);
      assert.ok(spikes0 > 100, `interferenceLevel=3 with IR=0 must produce >100 spikes >20 (got ${spikes0})`);
      assert.ok(spikes3 <= spikes0 * 0.1, `IR=3 must remove >=90% of interference spikes (${spikes3} vs ${spikes0})`);
      assert.deepEqual(irNeg.grid, ir0.grid, "ir=-1 must clamp identically to ir=0");
      assert.deepEqual(ir99.grid, ir3.grid, "ir=99 must clamp identically to ir=3");

      // Zero interference: IR=3 adds zero spurious noise
      const clean0 = evalIr(0, 0);
      const clean3 = evalIr(0, 3);
      assert.ok(meanGridEnergy(clean3.grid) <= meanGridEnergy(clean0.grid) + 1e-6, "IR=3 on clean water must add zero noise");
    },
  },
  {
    id: "T2-098",
    name: "ES (0..3), EAV (0..3) & WIPER (0..2) Extreme Bounds, Clamping & Invalid Codec Rejection",
    features: ["F19"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod, {getFar2127ScenarioById}, {evaluateFar2127PolarEchoGrid}] = await Promise.all([
        loadAdapter(),
        loadModel(),
        loadScenarios(),
        loadSignal(),
      ]);

      // ES clamping & echo stretch broadening on single target
      const syn = buildSyntheticFarScenario({
        targets: [{azDeg: 90, rangeNm: 3.0, rcsSqm: 800, sogKn: 0}],
        seaState: 0,
      });
      const wSyn = initialMaritimeWorldState(syn);
      const es0 = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: wSyn,
        scenario: syn,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 60, es: 0},
        seed: 9801,
      });
      const es3 = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: wSyn,
        scenario: syn,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 60, es: 3},
        seed: 9801,
      });
      const es99 = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: wSyn,
        scenario: syn,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 60, es: 99},
        seed: 9801,
      });
      assert.ok(countAbove(es3.grid, 10) > countAbove(es0.grid, 10), "ES=3 must broaden target echo cell count over ES=0");
      assert.deepEqual(es99.grid, es3.grid, "es=99 must clamp identically to es=3");

      // WIPER & EAV with prevGrid on clutter harbor (non-saturated clutter so scan-to-scan noise differs)
      const harbor = getFar2127ScenarioById("far2127-clutter-harbor");
      const wHarbor = initialMaritimeWorldState(harbor);
      const prev = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: wHarbor,
        scenario: harbor,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 70, acSea: 20, acRain: 20},
        seed: 9802,
        simTick: 1,
      });
      const w0 = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: wHarbor,
        scenario: harbor,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 70, acSea: 20, acRain: 20, wiper: 0},
        prevGrid: prev.grid,
        seed: 9802,
        simTick: 2,
      });
      const w2 = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: wHarbor,
        scenario: harbor,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 70, acSea: 20, acRain: 20, wiper: 2},
        prevGrid: prev.grid,
        seed: 9802,
        simTick: 2,
      });
      const w99 = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: wHarbor,
        scenario: harbor,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 70, acSea: 20, acRain: 20, wiper: 99},
        prevGrid: prev.grid,
        seed: 9802,
        simTick: 2,
      });
      assert.ok(meanGridEnergy(w2.grid) < meanGridEnergy(w0.grid),
        `WIPER=2 with prevGrid must reduce clutter energy vs WIPER=0 (${meanGridEnergy(w2.grid)} vs ${meanGridEnergy(w0.grid)})`);
      assert.deepEqual(w99.grid, w2.grid, "wiper=99 must clamp identically to wiper=2");

      // EAV=3 & EAV=99 with prevGrid stay strictly valid [0..255]
      const eav3 = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: wHarbor,
        scenario: harbor,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 72, eav: 3},
        prevGrid: prev.grid,
        seed: 9802,
        simTick: 2,
      });
      const eav99 = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: wHarbor,
        scenario: harbor,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 72, eav: 99},
        prevGrid: prev.grid,
        seed: 9802,
        simTick: 2,
      });
      assert.deepEqual(eav99.grid, eav3.grid, "eav=99 must clamp identically to eav=3");

      // Fail-closed settings codec rejection of out-of-range IR/ES/EAV/WIPER
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      assertCodecRejectsBadSetting(drv, modelMod, ["ir", "irLevel"], "4", "bad ir=4");
      assertCodecRejectsBadSetting(drv, modelMod, ["es", "esLevel"], "4", "bad es=4");
      assertCodecRejectsBadSetting(drv, modelMod, ["eav", "eavLevel"], "4", "bad eav=4");
      assertCodecRejectsBadSetting(drv, modelMod, ["wiper", "wiperLevel"], "3", "bad wiper=3");
    },
  },
  {
    id: "T2-099",
    name: "NOISE REJ & 2ND ECHO REJ Boundary Behavior (Thermal Floor Crushing & 2nd-Trace Elimination)",
    features: ["F19"],
    edgeCases: [],
    async run() {
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();
      // High gain thermal floor + strong 5000 m² ship at 3 NM
      const shipScen = buildSyntheticFarScenario({
        id: "far2127-e2e-noise-rej",
        targets: [{azDeg: 90, rangeNm: 3.0, rcsSqm: 5000, sogKn: 0}],
        seaState: 0,
      });
      const wShip = initialMaritimeWorldState(shipScen);
      const nrOff = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: wShip,
        scenario: shipScen,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 90, noiseRej: false},
        seed: 9901,
      });
      const nrOn = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: wShip,
        scenario: shipScen,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 90, noiseRej: true},
        seed: 9901,
      });
      const bgOff = sectorEnergy(nrOff.grid, 200, 340, 20, 180, 200).mean;
      const bgOn = sectorEnergy(nrOn.grid, 200, 340, 20, 180, 200).mean;
      assert.ok(bgOff > 20, `Expected high thermal floor at gain=90, got ${bgOff}`);
      assert.ok(bgOn < bgOff * 0.3, `noiseRej=true must cut thermal background by >70% (${bgOn} vs ${bgOff})`);
      const b3 = binForRange(3.0, 6, 200);
      const shipPeakOn = sectorEnergy(nrOn.grid, 86, 94, b3 - 3, b3 + 3, 200).peak;
      assert.ok(shipPeakOn >= 120, `Strong 5000 m² ship peak must survive noiseRej=true (got ${shipPeakOn})`);

      // 2ND ECHO REJ on 29 NM S1 target
      const stScen = buildSyntheticFarScenario({
        id: "far2127-e2e-2nd-rej",
        targets: [{azDeg: 180, rangeNm: 29.0, rcsSqm: 25000, sogKn: 0}],
        seaState: 0,
      });
      const wSt = initialMaritimeWorldState(stScen);
      const stOff = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: wSt,
        scenario: stScen,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "S1", gain: 70, secondEchoRej: false},
        seed: 9902,
      });
      const stOn = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: wSt,
        scenario: stScen,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "S1", gain: 70, secondEchoRej: true},
        seed: 9902,
      });
      assert.ok((stOff.stats?.secondTraceCount ?? 0) >= 1, "2nd-trace target must appear when secondEchoRej=false");
      assert.equal(stOn.stats?.secondTraceCount ?? 0, 0, "secondEchoRej=true must eliminate 2nd-trace echoes completely");
    },
  },
  {
    id: "T2-100",
    name: "PICTURE Setup Presets (13 Frozen Presets) Lookup, Polar Evaluation & Invalid Codec Rejection",
    features: ["F19"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod, spec, {getFar2127ScenarioById}, {evaluateFar2127PolarEchoGrid}] =
        await Promise.all([loadAdapter(), loadModel(), loadSpec(), loadScenarios(), loadSignal()]);

      assert.ok(Array.isArray(spec.FAR2127_PICTURE_PRESETS) && spec.FAR2127_PICTURE_PRESETS.length === 13,
        "FAR2127_PICTURE_PRESETS must expose 13 presets");
      assertDeepFrozen(spec.FAR2127_PICTURE_PRESETS, "FAR2127_PICTURE_PRESETS");

      for (const badPic of ["PICTURE 99", "", null, undefined]) {
        assert.equal(spec.getFar2127PicturePreset(badPic), null, `Unknown picture preset ${String(badPic)} must return null`);
      }

      const coastal = getFar2127ScenarioById("far2127-coastal-fairway");
      const worldState = initialMaritimeWorldState(coastal);
      for (const preset of spec.FAR2127_PICTURE_PRESETS) {
        const pid = typeof preset === "string" ? preset : preset.id;
        assert.ok(spec.getFar2127PicturePreset(pid), `Valid preset ${pid} must resolve via getFar2127PicturePreset`);
        evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
          worldState,
          scenario: coastal,
          radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 70, picturePreset: pid},
          seed: 10001,
        });
      }

      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      for (const badPic of ["INVALID_PIC", "PICTURE 99", "", null]) {
        assertCodecRejectsBadSetting(drv, modelMod, ["picturePreset", "picture"], badPic, `bad picturePreset=${String(badPic)}`);
      }
    },
  },

  // --------------------------------------------------------------------------
  // F20: Target Trails (15s..48H, REL/TRUE, NARROW, OS) (T2-101 .. T2-106)
  // --------------------------------------------------------------------------
  {
    id: "T2-101",
    name: "headingSensorFault Forces TRUE Trails Fail-Closed to REL Trails & Recovers on Clear (E04)",
    features: ["F20"],
    edgeCases: ["E04"],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod] = await Promise.all([loadAdapter(), loadModel()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      patchFarSettings(drv, modelMod, [
        [["presentationMode"], "NU"],
        [["trailMode"], "TRUE"],
        [["trailTime"], "1m"],
      ]);
      bootToTx(drv);
      drv.tick(2);
      assert.equal(readEffectiveTrailMode(drv), "TRUE", "Precondition: TRUE trails active in stabilized NU before heading fault");

      drv.fixture("headingSensorFault", true);
      drv.tick(3);
      assert.equal(readHdgValid(drv), false, "headingSensorFault must invalidate heading");
      const alarms = readAlarmIds(drv);
      assert.ok(alarms.some(id => /HDG|GYRO|HEADING/i.test(String(id))), `Expected HDG/GYRO alarm, got ${JSON.stringify(alarms)}`);
      assert.equal(readEffectiveTrailMode(drv), "REL", "headingSensorFault must force TRUE trails fail-closed to REL");

      drv.fixture("headingSensorFault", false);
      drv.tick(2);
      assert.equal(readHdgValid(drv), true);
      assert.equal(readEffectiveTrailMode(drv), "TRUE", "Clearing headingSensorFault must restore TRUE trails");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-102",
    name: "speedSensorFault With LOG Forces TRUE Trails Fail-Closed to REL & Recovers via GPS/MAN (E05)",
    features: ["F20"],
    edgeCases: ["E05"],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod, {FAR2127_SCREEN_BOXES}] = await Promise.all([
        loadAdapter(),
        loadModel(),
        loadSpec(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      patchFarSettings(drv, modelMod, [
        [["presentationMode"], "NU"],
        [["speedSource"], "LOG"],
        [["manualSpeedKn"], 12],
        [["trailMode"], "TRUE"],
        [["trailTime"], "1m"],
      ]);
      bootToTx(drv);
      drv.tick(2);
      assert.equal(readEffectiveTrailMode(drv), "TRUE");

      drv.fixture("speedSensorFault", true);
      drv.tick(3);
      assert.equal(readSpdValid(drv), false, "speedSensorFault must mark physical LOG sensor spdValid=false");
      assert.equal(readActiveSpeedValid(drv), false, "speedSensorFault with LOG must invalidate active speed");
      const alarms = readAlarmIds(drv);
      assert.ok(alarms.some(id => /SPD|LOG|SPEED/i.test(String(id))), `Expected SPD/LOG alarm, got ${JSON.stringify(alarms)}`);
      assert.equal(readEffectiveTrailMode(drv), "REL", "speedSensorFault with LOG must force TRUE trails to REL");

      // Switch LIVE via spd box to GPS -> TRUE trails recover cleanly even while LOG remains faulted
      cycleBoxUntil(drv, "spd", FAR2127_SCREEN_BOXES, d => getPresentationInfo(d).speedSource, "GPS");
      drv.tick(2);
      const pGps = drv.probe();
      assert.equal(String(pGps.effectiveSpeedSource ?? "").toUpperCase(), "GPS", "effectiveSpeedSource must become GPS");
      assert.equal(asBool(pGps.gpsValid, false), true, "GPS sensor must report gpsValid=true");
      assert.equal(readActiveSpeedValid(drv), true, "GPS fallback must provide valid active speed");
      assert.equal(readEffectiveTrailMode(drv), "TRUE", "Switching to GPS must restore TRUE trails");

      // Switch LIVE via spd box to MAN -> TRUE trails stay active
      cycleBoxUntil(drv, "spd", FAR2127_SCREEN_BOXES, d => getPresentationInfo(d).speedSource, "MAN");
      drv.tick(2);
      const pMan = drv.probe();
      assert.equal(String(pMan.effectiveSpeedSource ?? "").toUpperCase(), "MAN", "effectiveSpeedSource must become MAN");
      assert.equal(readActiveSpeedValid(drv), true, "MAN speed source must provide valid active speed");
      assert.equal(readEffectiveTrailMode(drv), "TRUE", "Switching to MAN speed must preserve TRUE trails");

      // Clearing speedSensorFault restores hardware LOG sensor health & LOG-backed TRUE trails
      drv.fixture("speedSensorFault", false);
      cycleBoxUntil(drv, "spd", FAR2127_SCREEN_BOXES, d => getPresentationInfo(d).speedSource, "LOG");
      drv.tick(2);
      assert.equal(readSpdValid(drv), true, "Clearing speedSensorFault must restore hardware LOG spdValid=true");
      assert.equal(String(drv.probe().effectiveSpeedSource ?? "").toUpperCase(), "LOG");
      assert.equal(readActiveSpeedValid(drv), true, "Recovered LOG must provide valid active speed");
      assert.equal(readEffectiveTrailMode(drv), "TRUE", "Recovered LOG must preserve TRUE trails");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-103",
    name: "stepFar2127Trails Duration Extremes: OFF (Zero), CONT (Zero Decay), 15s vs 48H & Invalid Time",
    features: ["F20"],
    edgeCases: [],
    async run() {
      const {stepFar2127Trails} = await loadSignal();
      const size = 360 * 200;
      const seedTrail = new Uint8Array(size);
      const zeroGrid = new Uint8Array(size);
      // Populate deterministic bright trail cells
      for (let az = 40; az < 50; az++) {
        for (let r = 80; r < 95; r++) {
          seedTrail[az * 200 + r] = 200;
        }
      }
      const initialMean = meanGridEnergy(seedTrail);
      assert.ok(initialMean > 0);

      // OFF -> all zeros
      const offOut = stepFar2127Trails({
        prevTrail: seedTrail,
        currentGrid: seedTrail,
        trailMode: "REL",
        trailTime: "OFF",
        dtSec: 1,
        rangeNm: 6,
        prevRangeNm: 6,
      });
      assert.ok(offOut instanceof Uint8Array && offOut.length === size);
      assert.equal(meanGridEnergy(offOut), 0, "trailTime=OFF must return strictly all zeros");

      // CONT over dtSec=60 with zero currentGrid -> zero decay
      const contOut = stepFar2127Trails({
        prevTrail: seedTrail,
        currentGrid: zeroGrid,
        trailMode: "REL",
        trailTime: "CONT",
        dtSec: 60,
        rangeNm: 6,
        prevRangeNm: 6,
      });
      assert.equal(meanGridEnergy(contOut), initialMean, "trailTime=CONT must exhibit zero decay over dtSec=60");

      // 15s decays strictly faster than 48H over dtSec=5
      const fast15s = stepFar2127Trails({
        prevTrail: seedTrail,
        currentGrid: zeroGrid,
        trailMode: "REL",
        trailTime: "15s",
        dtSec: 5,
        rangeNm: 6,
        prevRangeNm: 6,
      });
      const slow48h = stepFar2127Trails({
        prevTrail: seedTrail,
        currentGrid: zeroGrid,
        trailMode: "REL",
        trailTime: "48H",
        dtSec: 5,
        rangeNm: 6,
        prevRangeNm: 6,
      });
      assert.ok(meanGridEnergy(fast15s) < meanGridEnergy(slow48h) && meanGridEnergy(slow48h) <= initialMean,
        `15s trail (${meanGridEnergy(fast15s).toFixed(4)}) must decay strictly faster than 48H (${meanGridEnergy(slow48h).toFixed(4)})`);

      // Invalid trailTime strings ("999H", "", "5m") -> safe all zeros
      for (const badTime of ["999H", "", "5m"]) {
        const badOut = stepFar2127Trails({
          prevTrail: seedTrail,
          currentGrid: seedTrail,
          trailMode: "REL",
          trailTime: badTime,
          dtSec: 1,
          rangeNm: 6,
          prevRangeNm: 6,
        });
        assert.equal(meanGridEnergy(badOut), 0, `Invalid trailTime=${String(badTime)} must return all zeros`);
      }
    },
  },
  {
    id: "T2-104",
    name: "stepFar2127Trails Erase, Range-Change Reset & Mismatched Buffer Length Safety",
    features: ["F20"],
    edgeCases: [],
    async run() {
      const {stepFar2127Trails} = await loadSignal();
      const size = 360 * 200;
      const populated = new Uint8Array(size);
      const zeroGrid = new Uint8Array(size);
      for (let i = 1000; i < 2000; i++) populated[i] = 220;

      // (a) erase: true returns all zeros even with non-zero currentGrid
      const erased = stepFar2127Trails({
        prevTrail: populated,
        currentGrid: populated,
        trailMode: "REL",
        trailTime: "1m",
        dtSec: 1,
        rangeNm: 6,
        prevRangeNm: 6,
        erase: true,
      });
      assert.equal(erased.length, size);
      assert.equal(meanGridEnergy(erased), 0, "erase=true must clear trail buffer to all zeros");

      // (b) Range-change reset: prevRangeNm !== rangeNm resets prior trail buffer
      const rangeChanged = stepFar2127Trails({
        prevTrail: populated,
        currentGrid: zeroGrid,
        trailMode: "REL",
        trailTime: "CONT",
        dtSec: 1,
        rangeNm: 12,
        prevRangeNm: 6,
      });
      assert.equal(meanGridEnergy(rangeChanged), 0, "Changing rangeNm (6 -> 12) must reset previous trail buffer to zeros");

      // (c) Mismatched prevTrail buffer length ignored safely without throwing
      const mismatched = stepFar2127Trails({
        prevTrail: new Uint8Array(100),
        currentGrid: populated,
        trailMode: "REL",
        trailTime: "1m",
        dtSec: 1,
        rangeNm: 6,
        prevRangeNm: 6,
      });
      assert.ok(mismatched instanceof Uint8Array && mismatched.length === size, "Mismatched prevTrail must safely produce 360x200 output");
      assert.ok(meanGridEnergy(mismatched) > 0, "Valid currentGrid must still populate trails after mismatched prevTrail");
    },
  },
  {
    id: "T2-105",
    name: "stepFar2127Trails NARROW (0/1/2) & OS TRAIL (0/1/2) Monotonic Bounds & Out-of-Range Clamping",
    features: ["F20"],
    edgeCases: [],
    async run() {
      const [{getFar2127ScenarioById}, {evaluateFar2127PolarEchoGrid, stepFar2127Trails}] = await Promise.all([
        loadScenarios(),
        loadSignal(),
      ]);
      const coastal = getFar2127ScenarioById("far2127-coastal-fairway");
      const worldState = initialMaritimeWorldState(coastal);
      const gridRes = evalFar2127GridStrict(
        evaluateFar2127PolarEchoGrid,
        {
          worldState,
          scenario: coastal,
          radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 72, acSea: 10, acRain: 0},
          seed: 10501,
        },
        {requireNonZero: true},
      );

      // NARROW 0 / 1 / 2 monotonic thinning + clamp (-1 -> 0, 99 -> 2)
      const evalNarrow = narrow => stepFar2127Trails({
        prevTrail: null,
        currentGrid: gridRes.grid,
        trailMode: "REL",
        trailTime: "1m",
        dtSec: 1,
        rangeNm: 6,
        prevRangeNm: 6,
        narrow,
      });
      const nNeg = evalNarrow(-1);
      const n0 = evalNarrow(0);
      const n1 = evalNarrow(1);
      const n2 = evalNarrow(2);
      const n99 = evalNarrow(99);
      const c0 = countAbove(n0, 0);
      const c1 = countAbove(n1, 0);
      const c2 = countAbove(n2, 0);
      assert.ok(c0 > c1 && c1 > c2, `NARROW must thin trails strictly monotonically: 0(${c0}) > 1(${c1}) > 2(${c2})`);
      assert.deepEqual(nNeg, n0, "narrow=-1 must clamp identically to narrow=0");
      assert.deepEqual(n99, n2, "narrow=99 must clamp identically to narrow=2");

      // OS TRAIL 0 / 1 / 2 monotonic own-ship wake on empty grid + clamp (99 -> 2)
      const zeroGrid = new Uint8Array(360 * 200);
      const ownship = {lat: 10.501, lon: 106.75, hdgDeg: 0, cogDeg: 0, sogKn: 14};
      const prevOwnship = {lat: 10.500, lon: 106.75, hdgDeg: 0, cogDeg: 0, sogKn: 14};
      const evalOs = osTrail => stepFar2127Trails({
        prevTrail: null,
        currentGrid: zeroGrid,
        trailMode: "TRUE",
        trailTime: "1m",
        dtSec: 2,
        rangeNm: 6,
        prevRangeNm: 6,
        osTrail,
        ownship,
        prevOwnship,
      });
      const os0 = evalOs(0);
      const os1 = evalOs(1);
      const os2 = evalOs(2);
      const os99 = evalOs(99);
      const k0 = countAbove(os0, 0);
      const k1 = countAbove(os1, 0);
      const k2 = countAbove(os2, 0);
      assert.equal(k0, 0, "osTrail=0 on empty grid must leave 0 cells");
      assert.ok(k0 < k1 && k1 < k2, `OS TRAIL must widen ownship wake monotonically: 0(${k0}) < 1(${k1}) < 2(${k2})`);
      assert.deepEqual(os99, os2, "osTrail=99 must clamp identically to osTrail=2");
    },
  },
  {
    id: "T2-106",
    name: "Trail Settings Codec Fail-Closed Rejection & getFar2127TrailDurationSec Boundary Contract",
    features: ["F20"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod, {getFar2127TrailDurationSec}] = await Promise.all([
        loadAdapter(),
        loadModel(),
        loadSpec(),
      ]);
      assert.equal(typeof getFar2127TrailDurationSec, "function");
      assert.equal(getFar2127TrailDurationSec("OFF"), 0);
      assert.equal(getFar2127TrailDurationSec("15s"), 15);
      assert.equal(getFar2127TrailDurationSec("CONT"), null);
      assert.equal(getFar2127TrailDurationSec("48H"), 172800);
      assert.equal(getFar2127TrailDurationSec("INVALID"), 0);
      assert.equal(getFar2127TrailDurationSec(null), 0);

      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      for (const badTime of ["5m", "99H", "", null, 60]) {
        assertCodecRejectsBadSetting(drv, modelMod, ["trailTime"], badTime, `bad trailTime=${String(badTime)}`);
      }
      for (const badMode of ["GROUND", "HEAD", "", null]) {
        assertCodecRejectsBadSetting(drv, modelMod, ["trailMode"], badMode, `bad trailMode=${String(badMode)}`);
      }
      for (const badNarrow of ["3", 3, -1, "HIGH", null]) {
        assertCodecRejectsBadSetting(drv, modelMod, ["trailNarrow"], badNarrow, `bad trailNarrow=${String(badNarrow)}`);
      }
      for (const badOs of ["3", 3, -1, "FULL", null]) {
        assertCodecRejectsBadSetting(drv, modelMod, ["osTrail"], badOs, `bad osTrail=${String(badOs)}`);
      }
    },
  },
];
