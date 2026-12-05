/**
 * FURUNO FAR-2127 Opaque-Box E2E Suite — Tier 3A (Cross-Feature Pairwise Combinations)
 * Radar Signal, Measurement, DSP, Display, Ranges, Modes, Off-Center/Zoom, EBL/VRM/PI,
 * Palettes, Brilliance & Target Trails Pairwise Interactions (T3-001..T3-022, 22 tests).
 *
 * STRICT OPAQUE-BOX: ZERO top-level imports of src/devices/far2127/* or web/far2127/*.
 * All target modules are loaded lazily inside async run() via helpers/module-loader.mjs.
 */
import assert from "node:assert/strict";
import {
  loadAdapter,
  loadI18n,
  loadModel,
  loadScenarios,
  loadSignal,
  loadSpec,
} from "./helpers/module-loader.mjs";
import {
  asBool,
  createFarBridgeDriver,
  findScreenBoxCenter,
  getDisplayInfo,
  getDspInfo,
  getMeasurementInfo,
  getMenuInfo,
  getPowerMode,
  getPresentationInfo,
  getRangeInfo,
  getTrailInfo,
  getWarmupRemaining,
} from "./helpers/session-driver.mjs";
import {
  EXPECTED_FAR2127_ECHO_COLORS,
  EXPECTED_FAR2127_NON_IMO_RANGES,
  EXPECTED_FAR2127_PALETTES,
  EXPECTED_FAR2127_PULSES,
  EXPECTED_FAR2127_SCREEN_BOX_IDS,
  EXPECTED_FAR2127_SCREEN_GEOMETRY,
  azimuthalSpanAtRangeBin,
  binForRange,
  buildSyntheticFarScenario,
  buildSyntheticIslandShadowScenario,
  checkTwoTargetAngularResolution,
  computePulseRadialFootprintNm,
  computeRadarSnrDb,
  computeSweepRateDegPerSec,
  evalFar2127GridStrict,
  isAzimuthInBlindSector,
  isPointTerrainShadowed,
  meanGridEnergy,
  normalizeDeg360,
  radialSpanAtAzimuth,
  sectorEnergy,
  validateBlindSectors,
} from "./helpers/signal-oracle.mjs";

export const TIER = 3;
export const SUITE = "tier3-radar-measurement-dsp-combos";

// ============================================================================
// Self-Contained Anti-Fragile Opaque-Box Helpers
// ============================================================================

function unwrapSettingsObject(decoded) {
  if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
    if (decoded.settings && typeof decoded.settings === "object" && !Array.isArray(decoded.settings)) {
      return decoded.settings;
    }
    return decoded;
  }
  return null;
}

function adaptSettingValue(prevVal, desired) {
  if (typeof desired === "function") return desired(prevVal);
  if (typeof desired === "boolean" && typeof prevVal === "string") {
    const up = prevVal.toUpperCase();
    if (up === "ON" || up === "OFF") return desired ? "ON" : "OFF";
  }
  if (typeof desired === "number" && typeof prevVal === "string") {
    if (desired === 0 && (prevVal.toUpperCase() === "OFF" || /^\d+$/.test(prevVal))) {
      return prevVal.toUpperCase() === "OFF" ? "OFF" : "0";
    }
    if (prevVal.toUpperCase() === "OFF" || /^\d+$/.test(prevVal)) {
      return String(desired);
    }
  }
  return desired;
}

function findSettingKey(bag, patterns) {
  if (!bag || typeof bag !== "object") return null;
  const keys = Object.keys(bag);
  for (const pat of patterns) {
    const hit = keys.find(k => (pat instanceof RegExp ? pat.test(k) : k === pat));
    if (hit !== undefined) return hit;
  }
  return null;
}

function setSetting(bag, patterns, value, label, {optional = false} = {}) {
  const key = findSettingKey(bag, patterns);
  if (key !== null) {
    bag[key] = adaptSettingValue(bag[key], value);
    return key;
  }
  if (optional) return null;
  assert.fail(`Setting key for ${label} not found in [${Object.keys(bag).sort().join(", ")}]`);
}

/**
 * Applies settings via canonical f1-core-7 restore-settings (strictly when powerState === "off").
 * If radar is currently powered ON and allowPowerCycle is true, cleanly powers off, restores, and boots back to TX.
 */
function patchFar2127Settings(drv, model, mutator, {id = drv.targetId, allowPowerCycle = true} = {}) {
  const wasMode = getPowerMode(drv, id);
  const encoded = model.encodeFar2127Settings(drv.state(id));
  const decoded = model.decodeFar2127Settings(encoded);
  const plain = unwrapSettingsObject(decoded);
  assert.ok(plain, "decodeFar2127Settings(encodeFar2127Settings(state)) must return a non-null plain object");
  const target = structuredClone(plain);
  mutator(target, Object.keys(target).sort());

  let payload = target;
  try {
    const direct = model.decodeFar2127Settings(target);
    const unwrapped = unwrapSettingsObject(direct);
    if (unwrapped) payload = unwrapped;
  } catch {
    payload = target;
  }

  if (wasMode === "off") {
    return drv.restoreSettings(payload, id);
  }
  assert.equal(allowPowerCycle, true, "restore-settings requires powerState === 'off'");
  drv.powerOff(id);
  drv.restoreSettings(payload, id);
  if (wasMode === "transmit") {
    drv.powerOnToTransmit({skipWarmup: true, id});
  } else if (wasMode === "standby") {
    drv.powerOnToStandby({skipWarmup: true, id});
  }
  return drv.bridge;
}

function closeMenuIfOpen(drv, id = drv.targetId) {
  for (let i = 0; i < 4 && getMenuInfo(drv, id).open; i++) {
    drv.press("menu", id);
  }
  assert.equal(getMenuInfo(drv, id).open, false, "Menu must be closed");
}

function readDecodedSetting(drv, model, settingKey, id = drv.targetId) {
  if (settingKey === "sartMode") {
    return asBool(drv.probe(id).sartMode) ? "ON" : "OFF";
  }
  const dec = unwrapSettingsObject(model.decodeFar2127Settings(model.encodeFar2127Settings(drv.state(id))));
  return dec ? dec[settingKey] : undefined;
}

function probeToRadarState(drv, overrides = {}) {
  const p = drv.probe();
  return {
    rangeNm: p.rangeNm,
    pulseLength: p.pulseLength,
    antennaType: p.antennaType,
    radiatorType: p.antennaType,
    antennaRpm: p.antennaRpm,
    gain: p.gain,
    acSea: p.acSea,
    seaAutoMode: p.seaAutoMode,
    acRain: p.acRain,
    rainAutoMode: p.rainAutoMode,
    tune: p.tune,
    tuneMode: p.tuneMode,
    ir: normLevel(p.ir),
    es: normLevel(p.es),
    eav: normLevel(p.eav),
    noiseRej: asBool(p.noiseRej),
    secondEchoRej: asBool(p.secondEchoRej),
    wiper: normLevel(p.wiper),
    sartMode: asBool(p.sartMode),
    pm31Active: asBool(p.pm31Active),
    pmDegraded: asBool(p.pm31Degraded),
    fixtures: p.fixtures,
    ...overrides,
  };
}

/**
 * Authentic live-TX Main Menu 1-9 operator helper using public FAR2127_MAIN_MENU_TREE.
 * Commits each step cleanly (enter_mark -> tb_wheel -> enter_mark) without ever powering off.
 */
function setMenuSetting(drv, spec, model, settingKey, desiredValue, id = drv.targetId) {
  const tree = spec.FAR2127_MAIN_MENU_TREE;
  assert.ok(Array.isArray(tree), "spec.FAR2127_MAIN_MENU_TREE must be an Array");
  let groupDigit = -1;
  let itemIdx = -1;
  for (let g = 0; g < tree.length; g++) {
    const items = tree[g].items ?? [];
    const idx = items.findIndex(it => it && (it.key === settingKey || it.settingKey === settingKey));
    if (idx >= 0) {
      groupDigit = g + 1;
      itemIdx = idx;
      break;
    }
  }
  assert.ok(groupDigit >= 1 && itemIdx >= 0, `Menu item "${settingKey}" not found in FAR2127_MAIN_MENU_TREE`);

  const curVal = readDecodedSetting(drv, model, settingKey, id);
  const wantVal = adaptSettingValue(curVal, desiredValue);
  if (String(curVal) === String(wantVal)) return curVal;

  closeMenuIfOpen(drv, id);
  drv.press("menu", id);
  drv.keypad(String(groupDigit), "keypad", id);
  for (let i = 0; i < itemIdx; i++) {
    drv.rotate("tb_wheel", 1, id);
  }

  let matched = false;
  for (let step = 0; step < 60; step++) {
    const now = readDecodedSetting(drv, model, settingKey, id);
    if (typeof wantVal === "number" && typeof now === "number") {
      if (Math.abs(now - wantVal) <= 0.1) {
        matched = true;
        break;
      }
      drv.press("enter_mark", id);
      drv.rotate("tb_wheel", wantVal > now ? 1 : -1, id);
      drv.press("enter_mark", id);
    } else {
      if (String(now) === String(wantVal)) {
        matched = true;
        break;
      }
      drv.press("enter_mark", id);
      drv.rotate("tb_wheel", 1, id);
      drv.press("enter_mark", id);
    }
  }
  closeMenuIfOpen(drv, id);
  const finalVal = readDecodedSetting(drv, model, settingKey, id);
  assert.ok(
    matched || String(finalVal) === String(wantVal),
    `Menu setting "${settingKey}" failed to reach "${String(wantVal)}" (final="${String(finalVal)}")`,
  );
  return finalVal;
}

function normLevel(val) {
  if (val === null || val === undefined || val === false) return 0;
  if (typeof val === "number" && Number.isFinite(val)) return Math.round(val);
  const s = String(val).trim().toUpperCase();
  if (s === "" || s === "OFF" || s === "0" || s === "FALSE" || s === "NONE") return 0;
  const m = s.match(/(\d+)/);
  return m ? Number(m[1]) : 1;
}

function isPiActive(probe) {
  const setVal = probe.piActiveSet;
  if (typeof setVal === "number") return setVal > 0;
  if (typeof setVal === "string") return setVal.trim().toUpperCase() !== "OFF" && setVal.trim().length > 0;
  return asBool(probe.piActive);
}

function readTxTimeSec(drv) {
  const p = drv.probe();
  for (const v of [p.txTimeSec, p.txTime, p.txHoursSec, p.counters?.txTimeSec, drv.state()?.txTimeSec]) {
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return 0;
}

function bootToTx(drv, {fastWarmup = true, skipWarmup = false} = {}) {
  drv.powerOnToTransmit({fastWarmup, skipWarmup});
  assert.equal(getPowerMode(drv), "transmit", "FAR-2127 must enter transmit mode");
}

function stepToRangeNm(drv, targetNm, {maxSteps = 24} = {}) {
  for (let i = 0; i < maxSteps; i++) {
    const cur = getRangeInfo(drv).rangeNm;
    if (Number.isFinite(cur) && Math.abs(cur - targetNm) < 1e-6) return cur;
    if (!Number.isFinite(cur)) break;
    drv.press(cur < targetNm ? "range_plus" : "range_minus");
  }
  return getRangeInfo(drv).rangeNm;
}

function ppiCoordForBearingRange(bearingDeg, rangeNm, activeRangeNm, geom, ownshipHdgDeg = 0, presMode = "HU") {
  const modeNorm = String(presMode ?? "HU").toUpperCase();
  const displayAngleDeg = modeNorm.startsWith("HU")
    ? normalizeDeg360(bearingDeg - ownshipHdgDeg)
    : normalizeDeg360(bearingDeg);
  const rad = (displayAngleDeg * Math.PI) / 180;
  const rPx = Math.min(0.92, Math.max(0.05, rangeNm / activeRangeNm)) * geom.ppiRadius;
  return {
    x: Math.round(geom.ppiCenterX + rPx * Math.sin(rad)),
    y: Math.round(geom.ppiCenterY - rPx * Math.cos(rad)),
  };
}

function extractTrailArray(result) {
  if (result instanceof Uint8Array || result instanceof Float32Array || Array.isArray(result)) return result;
  if (result && typeof result === "object") {
    for (const k of ["trails", "trailGrid", "buffer", "grid", "nextTrails"]) {
      const v = result[k];
      if (v instanceof Uint8Array || v instanceof Float32Array || Array.isArray(v)) return v;
    }
  }
  return null;
}

function sumArray(arr) {
  let s = 0;
  for (let i = 0; i < arr.length; i++) s += arr[i];
  return s;
}

// ============================================================================
// Tier 3A Tests (T3-001..T3-022)
// ============================================================================

export const TESTS = [
  {
    id: "T3-001",
    name: "Power OFF/WARMUP/STBY/TX transitions x World clock continuity & premature TX block",
    features: ["F01", "F02", "F03"],
    edgeCases: ["E01", "E02"],
    async run() {
      const [spec, scenarios, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-coastal-fairway");
      assert.ok(scen, "far2127-coastal-fairway scenario must exist");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});

      // E02: World clock advances while radar is OFF
      assert.equal(getPowerMode(drv), "off");
      const ownBeforeOff = structuredClone(drv.world().ownship);
      drv.tick(5);
      assert.equal(drv.world().simTick, 5, "World simTick must advance to 5 while radar is OFF");
      const movedOff = Math.hypot(
        drv.world().ownship.lat - ownBeforeOff.lat,
        drv.world().ownship.lon - ownBeforeOff.lon,
      );
      assert.ok(movedOff > 0, "Ownship must advance deterministically while radar is OFF");

      // Power ON -> WARMUP (180s authentic)
      drv.holdPress("power", 150);
      assert.equal(getPowerMode(drv), "warmup", "Short power press must enter warmup");
      assert.equal(getWarmupRemaining(drv), 180, "Authentic magnetron warm-up must start at 180s");

      // E01: Both physical stby_tx key and SXGA tx_stby box MUST be blocked during warmup
      drv.press("stby_tx");
      assert.equal(getPowerMode(drv), "warmup", "stby_tx must be blocked during magnetron warmup");
      drv.clickScreenBox("tx_stby", spec.FAR2127_SCREEN_BOXES);
      assert.equal(getPowerMode(drv), "warmup", "SXGA tx_stby box click must be blocked during warmup");
      assert.equal(readTxTimeSec(drv), 0, "txTime must remain 0 during warmup");

      // Tick authentic 180s -> STANDBY
      drv.tick(180);
      assert.equal(getPowerMode(drv), "standby", "Warmup must transition to standby after 180s");
      assert.equal(drv.world().simTick, 185, "World simTick must equal 185 after 5 OFF + 180 warmup ticks");

      // E02: World clock advances in STANDBY while txTime stays 0
      drv.tick(5);
      assert.equal(drv.world().simTick, 190, "World simTick must advance to 190 during standby");
      assert.equal(readTxTimeSec(drv), 0, "txTime must stay 0 in standby");

      // Transition to TX -> txTime increments
      drv.press("stby_tx");
      assert.equal(getPowerMode(drv), "transmit", "stby_tx from standby must enter transmit");
      drv.tick(10);
      assert.equal(drv.world().simTick, 200);
      assert.ok(readTxTimeSec(drv) >= 10, `txTime must increment >= 10s in TX (got ${readTxTimeSec(drv)})`);

      drv.assertCanonicalState();
      drv.assertProbeParity(model.probeFar2127);
      drv.verifyReplay();
    },
  },

  {
    id: "T3-002",
    name: "Range step-down (12 NM L -> 0.25 NM S1) x TX/STBY preservation & 48/96 NM L-only clamp",
    features: ["F03", "F13"],
    edgeCases: ["E11"],
    async run() {
      const [spec, scenarios, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);

      // Step to 12 NM and select Long pulse L live via Menu 1 / pulse box
      assert.equal(stepToRangeNm(drv, 12), 12, "Must reach 12 NM scale");
      setMenuSetting(drv, spec, model, "pulseLength", "L");
      assert.equal(getRangeInfo(drv).rangeNm, 12);
      assert.equal(String(getRangeInfo(drv).pulse).toUpperCase(), "L", "12 NM must accept L pulse");

      // E11: Step down to 0.25 NM -> pulse MUST auto-clamp to S1 while TX stays active
      assert.equal(stepToRangeNm(drv, 0.25), 0.25, "Must step down to 0.25 NM");
      const at025 = getRangeInfo(drv);
      const spec025 = EXPECTED_FAR2127_NON_IMO_RANGES.find(r => r.nm === 0.25);
      assert.ok(spec025.allowedPulses.includes(String(at025.pulse).toUpperCase()), `0.25 NM pulse must clamp to S1, got ${at025.pulse}`);
      assert.equal(String(at025.pulse).toUpperCase(), "S1");
      assert.equal(getPowerMode(drv), "transmit", "Stepping range must preserve transmit mode");

      // Toggle STBY -> TX and confirm 0.25 NM & S1 preserved
      drv.press("stby_tx");
      assert.equal(getPowerMode(drv), "standby");
      drv.press("stby_tx");
      assert.equal(getPowerMode(drv), "transmit");
      assert.equal(getRangeInfo(drv).rangeNm, 0.25, "0.25 NM scale must survive STBY/TX toggle");
      assert.equal(String(getRangeInfo(drv).pulse).toUpperCase(), "S1", "S1 pulse must survive STBY/TX toggle");

      // Step up to 48 NM and 96 NM -> pulse MUST clamp to L only
      assert.equal(stepToRangeNm(drv, 48), 48, "Must step up to 48 NM");
      assert.equal(String(getRangeInfo(drv).pulse).toUpperCase(), "L", "48 NM allows L pulse only");
      assert.equal(stepToRangeNm(drv, 96), 96, "Must step up to 96 NM");
      assert.equal(String(getRangeInfo(drv).pulse).toUpperCase(), "L", "96 NM allows L pulse only");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-003",
    name: "Radiator (XN12AF/20AF/24AF) x Pulse (S1/M2/L) x Polar angular & radial spread oracle",
    features: ["F04", "F13", "F17"],
    edgeCases: [],
    async run() {
      const [signal, model, adapterMod] = await Promise.all([
        loadSignal(),
        loadModel(),
        loadAdapter(),
      ]);
      const synthetic = buildSyntheticFarScenario({
        id: "far2127-e2e-t3003-radiator-pulse",
        seed: 300301,
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        seaState: 0,
        targets: [
          {mmsi: "574930001", name: "POINT CALIBRATOR", azDeg: 90, rangeNm: 3.0, sogKn: 0, cogDeg: 0, rcsSqm: 500},
        ],
      });

      // Independent physics check: XN24AF resolves 1.4 deg; XN12AF does not; SNR increases with gain & pulse
      assert.equal(checkTwoTargetAngularResolution("XN12AF", 1.4).resolvedRayleigh3dB, false);
      assert.equal(checkTwoTargetAngularResolution("XN24AF", 1.4).resolvedRayleigh3dB, true);
      assert.ok(
        computeRadarSnrDb({rangeNm: 3, rcsSqm: 500, pulseUs: 0.07, antennaType: "XN24AF"})
        > computeRadarSnrDb({rangeNm: 3, rcsSqm: 500, pulseUs: 0.07, antennaType: "XN12AF"}),
      );
      assert.ok(
        computePulseRadialFootprintNm(EXPECTED_FAR2127_PULSES.L.widthUs)
        > computePulseRadialFootprintNm(EXPECTED_FAR2127_PULSES.M2.widthUs),
      );
      assert.ok(
        computePulseRadialFootprintNm(EXPECTED_FAR2127_PULSES.M2.widthUs)
        > computePulseRadialFootprintNm(EXPECTED_FAR2127_PULSES.S1.widthUs),
      );

      // Evaluate across all 3 radiators at 6 NM with M1 pulse (configure while OFF per f1-core-7, then boot to TX)
      const radResults = {};
      for (const ant of ["XN12AF", "XN20AF", "XN24AF"]) {
        const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: synthetic});
        patchFar2127Settings(drv, model, s => {
          setSetting(s, ["radiatorType", "antennaType", /radiator|antenna.*type/i], ant, "radiatorType");
          setSetting(s, ["rangeNm"], 6, "rangeNm");
          setSetting(s, ["pulseLength", "pulse"], "M1", "pulseLength");
          setSetting(s, ["gain"], 62, "gain", {optional: true});
          setSetting(s, ["acSea"], 0, "acSea", {optional: true});
          setSetting(s, ["acRain"], 0, "acRain", {optional: true});
        });
        bootToTx(drv, {skipWarmup: true});
        const res = evalFar2127GridStrict(signal.evaluateFar2127PolarEchoGrid, {
          worldState: drv.world(),
          scenario: synthetic,
          radarState: probeToRadarState(drv),
          seed: synthetic.seed,
        }, {requireNonZero: true});
        const tgtBin = binForRange(3.0, 6.0, res.rangeBins);
        const azMetrics = azimuthalSpanAtRangeBin(res.grid, 90, tgtBin, 12, 10, res.rangeBins);
        radResults[ant] = {res, azMetrics};
        assert.ok(azMetrics.peak > 0, `${ant} must detect 3 NM target at az=90`);
      }

      assert.ok(
        radResults.XN24AF.azMetrics.spanDeg <= radResults.XN12AF.azMetrics.spanDeg,
        `Narrower XN24AF beam (0.95°) span (${radResults.XN24AF.azMetrics.spanDeg}°) must be <= XN12AF (1.8°) span (${radResults.XN12AF.azMetrics.spanDeg}°)`,
      );

      // Compare radial footprint across S1 (0.07us), M2 (0.50us), L (1.20us) at 6 NM
      const pulseSpans = {};
      const baseDrv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: synthetic});
      bootToTx(baseDrv, {skipWarmup: true});
      for (const pulseCode of ["S1", "M2", "L"]) {
        const res = evalFar2127GridStrict(signal.evaluateFar2127PolarEchoGrid, {
          worldState: baseDrv.world(),
          scenario: synthetic,
          radarState: probeToRadarState(baseDrv, {
            rangeNm: 6,
            antennaType: "XN20AF",
            radiatorType: "XN20AF",
            pulseLength: pulseCode,
            gain: 65,
            acSea: 0,
            acRain: 0,
          }),
          seed: synthetic.seed,
        }, {requireNonZero: true});
        const tgtBin = binForRange(3.0, 6.0, res.rangeBins);
        const radSpan = radialSpanAtAzimuth(res.grid, 90, Math.max(0, tgtBin - 15), Math.min(res.rangeBins - 1, tgtBin + 15), 10, res.rangeBins);
        pulseSpans[pulseCode] = radSpan;
        assert.ok(radSpan.count >= 1, `Pulse ${pulseCode} must produce radial echo return at az=90`);
      }

      assert.ok(
        pulseSpans.L.span >= pulseSpans.M2.span && pulseSpans.M2.span >= pulseSpans.S1.span,
        `Radial span must order L >= M2 >= S1 (got L=${pulseSpans.L.span}, M2=${pulseSpans.M2.span}, S1=${pulseSpans.S1.span})`,
      );
    },
  },

  {
    id: "T3-004",
    name: "Antenna RPM (24 vs 42 RPM) x Terrain LOS shadow & 2 blind sectors",
    features: ["F04", "F17"],
    edgeCases: [],
    async run() {
      const [scenarios, signal, model, adapterMod] = await Promise.all([
        loadScenarios(),
        loadSignal(),
        loadModel(),
        loadAdapter(),
      ]);
      const baseScen = scenarios.getFar2127ScenarioById("far2127-coastal-fairway");
      const templateLm = baseScen?.landmasses?.[0] ?? null;
      const shadowScen = buildSyntheticIslandShadowScenario(templateLm);

      const occludedCheck = isPointTerrainShadowed({
        ownship: shadowScen.ownship,
        target: {bearingDeg: 45, rangeNm: 3.0},
        landmasses: shadowScen.landmasses,
      });
      const clearCheck = isPointTerrainShadowed({
        ownship: shadowScen.ownship,
        target: {bearingDeg: 135, rangeNm: 3.0},
        landmasses: shadowScen.landmasses,
      });
      assert.equal(occludedCheck.shadowed, true, "Oracle confirms target at 45°/3NM is shadowed by island");
      assert.equal(clearCheck.shadowed, false, "Oracle confirms open-water twin at 135°/3NM is unshadowed");

      const blindSectors = [
        {enabled: true, startDeg: 160, endDeg: 210},
        {enabled: true, startDeg: 260, endDeg: 310},
      ];
      assert.equal(validateBlindSectors(blindSectors).valid, true, "Two 50° blind sectors must be valid");
      assert.equal(isAzimuthInBlindSector(185, blindSectors[0]), true);
      assert.equal(isAzimuthInBlindSector(285, blindSectors[1]), true);
      assert.equal(computeSweepRateDegPerSec(24), 144);
      assert.equal(computeSweepRateDegPerSec(42), 252);

      const sweepByRpm = {};
      for (const rpm of [24, 42]) {
        const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: shadowScen});
        patchFar2127Settings(drv, model, s => {
          setSetting(s, ["antennaRpm", "rpm"], rpm, "antennaRpm");
          setSetting(s, ["rangeNm"], 6, "rangeNm");
          setSetting(s, ["blindSector1On"], true, "blindSector1On", {optional: true});
          setSetting(s, ["blindSector2On"], true, "blindSector2On", {optional: true});
          setSetting(s, ["gain"], 68, "gain", {optional: true});
          setSetting(s, ["acSea"], 0, "acSea", {optional: true});
        });
        bootToTx(drv, {skipWarmup: true});

        const radarState = probeToRadarState(drv, {
          blindSectors,
          antennaRpm: rpm,
        });
        const res = evalFar2127GridStrict(signal.evaluateFar2127PolarEchoGrid, {
          worldState: drv.world(),
          scenario: shadowScen,
          radarState,
          seed: shadowScen.seed,
        }, {requireNonZero: true});

        const tgtBin = binForRange(3.0, 6.0, res.rangeBins);
        const shadowedEnergy = sectorEnergy(res.grid, 43, 47, Math.max(0, tgtBin - 3), Math.min(res.rangeBins - 1, tgtBin + 3), res.rangeBins);
        const openEnergy = sectorEnergy(res.grid, 133, 137, Math.max(0, tgtBin - 3), Math.min(res.rangeBins - 1, tgtBin + 3), res.rangeBins);
        assert.ok(openEnergy.peak > 20, `RPM ${rpm}: open-water twin at 135° must have strong echo (peak=${openEnergy.peak})`);
        assert.ok(
          shadowedEnergy.sum < openEnergy.sum * 0.25,
          `RPM ${rpm}: terrain-shadowed target at 45° (${shadowedEnergy.sum}) must be strongly attenuated vs open twin (${openEnergy.sum})`,
        );
        assert.ok(res.shadowedTargetIds.length >= 1, `RPM ${rpm}: shadowedTargetIds must identify occluded target`);

        const blind1 = sectorEnergy(res.grid, 170, 200, 10, res.rangeBins - 1, res.rangeBins);
        const blind2 = sectorEnergy(res.grid, 270, 300, 10, res.rangeBins - 1, res.rangeBins);
        assert.equal(blind1.peak, 0, `RPM ${rpm}: Blind Sector 1 (170..200°) must be fully blanked`);
        assert.equal(blind2.peak, 0, `RPM ${rpm}: Blind Sector 2 (270..300°) must be fully blanked`);

        const sweepBefore = drv.probe().sweepAzimuthDeg ?? drv.probe().sweepAngleDeg ?? 0;
        drv.tick(1);
        const sweepAfter = drv.probe().sweepAzimuthDeg ?? drv.probe().sweepAngleDeg ?? 0;
        sweepByRpm[rpm] = normalizeDeg360(sweepAfter - sweepBefore);
      }

      assert.equal(sweepByRpm[24], 144, "24 RPM must advance exactly 144° per 1s tick");
      assert.equal(sweepByRpm[42], 252, "42 RPM must advance exactly 252° per 1s tick");
    },
  },

  {
    id: "T3-005",
    name: "GAIN/A/C SEA/A/C RAIN rotary sweep x worldState immutability x weak buoy masking",
    features: ["F07", "F18"],
    edgeCases: ["E03"],
    async run() {
      const [scenarios, signal, model, adapterMod] = await Promise.all([
        loadScenarios(),
        loadSignal(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-clutter-harbor");
      assert.ok(scen, "far2127-clutter-harbor must exist");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);

      // E03: Snapshot worldState before sweeping all 3 clutter/gain knobs across full range
      const worldBefore = JSON.stringify(drv.world());
      drv.rotate("gain", 15);
      drv.rotate("gain", -20);
      drv.analog("gain", 600);
      drv.rotate("ac_sea", 20);
      drv.analog("ac_sea", -500);
      drv.rotate("ac_rain", 18);
      drv.analog("ac_rain", 400);
      assert.equal(JSON.stringify(drv.world()), worldBefore, "GAIN/SEA/RAIN sweeps must NEVER mutate worldState (E03)");

      // Build clutter scenario with close-range weak buoy (small RCS) + strong cargo vessel
      const weakBuoyScen = buildSyntheticFarScenario({
        id: "far2127-e2e-t3005-weak-buoy",
        seed: 300501,
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        seaState: 4,
        rainSqualls: [{lat: 10.52, lon: 106.76, radiusNm: 2.0, intensity: 0.8}],
        targets: [
          {mmsi: "574930051", name: "WEAK BUOY", azDeg: 60, rangeNm: 1.2, sogKn: 0, cogDeg: 0, rcsSqm: 5},
          {mmsi: "574930052", name: "CARGO SHIP", azDeg: 180, rangeNm: 2.5, sogKn: 0, cogDeg: 0, rcsSqm: 2500},
        ],
      });

      const dBalanced = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: weakBuoyScen});
      patchFar2127Settings(dBalanced, model, s => {
        setSetting(s, ["rangeNm"], 3, "rangeNm");
        setSetting(s, ["gain"], 72, "gain");
        setSetting(s, ["acSea"], 10, "acSea");
        setSetting(s, ["acRain"], 5, "acRain");
        setSetting(s, ["seaAutoMode"], "MAN", "seaAutoMode", {optional: true});
        setSetting(s, ["rainAutoMode"], "MAN", "rainAutoMode", {optional: true});
      });
      bootToTx(dBalanced, {skipWarmup: true});
      const balanced = evalFar2127GridStrict(signal.evaluateFar2127PolarEchoGrid, {
        worldState: dBalanced.world(),
        scenario: weakBuoyScen,
        radarState: probeToRadarState(dBalanced),
        seed: weakBuoyScen.seed,
      }, {requireNonZero: true});

      const dClamped = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: weakBuoyScen});
      patchFar2127Settings(dClamped, model, s => {
        setSetting(s, ["rangeNm"], 3, "rangeNm");
        setSetting(s, ["gain"], 20, "gain");
        setSetting(s, ["acSea"], 100, "acSea");
        setSetting(s, ["acRain"], 100, "acRain");
        setSetting(s, ["seaAutoMode"], "MAN", "seaAutoMode", {optional: true});
        setSetting(s, ["rainAutoMode"], "MAN", "rainAutoMode", {optional: true});
      });
      bootToTx(dClamped, {skipWarmup: true});
      const overClamped = evalFar2127GridStrict(signal.evaluateFar2127PolarEchoGrid, {
        worldState: dClamped.world(),
        scenario: weakBuoyScen,
        radarState: probeToRadarState(dClamped),
        seed: weakBuoyScen.seed,
      });

      const buoyBin = binForRange(1.2, 3.0, balanced.rangeBins);
      const buoyBalanced = sectorEnergy(balanced.grid, 57, 63, Math.max(0, buoyBin - 3), Math.min(balanced.rangeBins - 1, buoyBin + 3), balanced.rangeBins);
      const buoyClamped = sectorEnergy(overClamped.grid, 57, 63, Math.max(0, buoyBin - 3), Math.min(overClamped.rangeBins - 1, buoyBin + 3), overClamped.rangeBins);

      assert.ok(meanGridEnergy(overClamped.grid) < meanGridEnergy(balanced.grid), "Excessive STC/FTC/low-gain must reduce total grid energy");
      assert.ok(
        buoyClamped.sum < buoyBalanced.sum,
        `Weak close buoy energy must drop under extreme A/C SEA=100, A/C RAIN=100, GAIN=20 (${buoyClamped.sum} vs ${buoyBalanced.sum})`,
      );
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-006",
    name: "Heavy clutter (seaState=5, rain=5, interference) x A/C SEA + A/C RAIN + IR 3 + EAV 2 + NOISE REJ",
    features: ["F18", "F19"],
    edgeCases: [],
    async run() {
      const [spec, scenarios, signal, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadSignal(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-sar-sart-faults");
      assert.ok(scen, "far2127-sar-sart-faults scenario must exist");

      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      patchFar2127Settings(drv, model, s => {
        setSetting(s, ["rangeNm"], 6, "rangeNm");
        setSetting(s, ["gain"], 70, "gain");
        setSetting(s, ["acSea"], 0, "acSea");
        setSetting(s, ["acRain"], 0, "acRain");
        setSetting(s, ["seaAutoMode"], "MAN", "seaAutoMode", {optional: true});
        setSetting(s, ["rainAutoMode"], "MAN", "rainAutoMode", {optional: true});
        setSetting(s, ["ir"], "OFF", "ir");
        setSetting(s, ["eav"], "OFF", "eav");
        setSetting(s, ["noiseRej"], "OFF", "noiseRej");
      });
      bootToTx(drv, {skipWarmup: true});
      const rawRes = evalFar2127GridStrict(signal.evaluateFar2127PolarEchoGrid, {
        worldState: drv.world(),
        scenario: scen,
        radarState: probeToRadarState(drv),
        seed: scen.seed,
      }, {requireNonZero: true});

      // Engage full clutter & noise rejection stack live in TX via knobs (0..100 scale) + Main Menu 1 ECHO
      drv.analog("ac_sea", 55);
      drv.analog("ac_rain", 45);
      setMenuSetting(drv, spec, model, "ir", "3");
      setMenuSetting(drv, spec, model, "eav", "2");
      setMenuSetting(drv, spec, model, "noiseRej", "ON");

      const p = drv.probe();
      const dsp = getDspInfo(drv);
      assert.equal(normLevel(dsp.ir ?? p.ir), 3, "IR must be set to level 3");
      assert.equal(normLevel(dsp.eav ?? p.eav), 2, "EAV must be set to level 2");
      assert.equal(asBool(dsp.noiseRej ?? p.noiseRej), true, "NOISE REJ must be enabled");

      const filteredRes = evalFar2127GridStrict(signal.evaluateFar2127PolarEchoGrid, {
        worldState: drv.world(),
        scenario: scen,
        radarState: probeToRadarState(drv),
        seed: scen.seed,
      }, {requireNonZero: true});

      const rawMean = meanGridEnergy(rawRes.grid);
      const filtMean = meanGridEnergy(filteredRes.grid);
      assert.ok(
        filtMean < rawMean * 0.85,
        `Full DSP clutter stack must reduce mean grid energy by >= 15% (raw=${rawMean.toFixed(3)}, filtered=${filtMean.toFixed(3)})`,
      );
      assert.ok(filteredRes.visibleContacts.length > 0, "Legitimate vessels must remain detectable after clutter suppression");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-007",
    name: "SART ON x Pre-existing IR=3, EAV=2, A/C SEA=60 save/disable/restore round-trip",
    features: ["F18", "F19"],
    edgeCases: ["E12"],
    async run() {
      const [spec, scenarios, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-sar-sart-faults");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});

      // Configure distinctive pre-SART DSP values before boot, then boot to TX
      patchFar2127Settings(drv, model, s => {
        setSetting(s, ["seaAutoMode"], "MAN", "seaAutoMode", {optional: true});
        setSetting(s, ["acSea"], 60, "acSea");
        setSetting(s, ["ir"], "3", "ir");
        setSetting(s, ["eav"], "2", "eav");
        setSetting(s, ["sartMode"], "OFF", "sartMode", {optional: true});
      });
      bootToTx(drv, {fastWarmup: true});
      const beforeDsp = getDspInfo(drv);
      assert.equal(normLevel(beforeDsp.ir), 3);
      assert.equal(normLevel(beforeDsp.eav), 2);
      assert.equal(beforeDsp.acSea, 60);

      // E12: Toggle SART ON live in TX via Menu 1 ECHO -> saves & disables IR/EAV/A/C SEA
      setMenuSetting(drv, spec, model, "sartMode", "ON");
      drv.tick(1);
      const duringProbe = drv.probe();
      const duringDsp = getDspInfo(drv);
      assert.equal(asBool(duringProbe.sartMode ?? duringDsp.sart), true, "SART mode must be active");
      assert.equal(normLevel(duringProbe.ir ?? duringDsp.ir), 0, "SART ON must disable IR (E12)");
      assert.equal(normLevel(duringProbe.eav ?? duringDsp.eav), 0, "SART ON must disable EAV (E12)");
      assert.equal(duringProbe.acSea ?? duringDsp.acSea, 0, "SART ON must zero A/C SEA (E12)");

      // E12: Toggle SART OFF live in TX -> restores saved IR=3, EAV=2, A/C SEA=60 verbatim
      setMenuSetting(drv, spec, model, "sartMode", "OFF");
      drv.tick(1);
      const afterProbe = drv.probe();
      const afterDsp = getDspInfo(drv);
      assert.equal(asBool(afterProbe.sartMode ?? afterDsp.sart), false, "SART mode must turn OFF");
      assert.equal(normLevel(afterProbe.ir ?? afterDsp.ir), 3, "SART OFF must restore saved IR=3 verbatim (E12)");
      assert.equal(normLevel(afterProbe.eav ?? afterDsp.eav), 2, "SART OFF must restore saved EAV=2 verbatim (E12)");
      assert.equal(afterProbe.acSea ?? afterDsp.acSea, 60, "SART OFF must restore saved A/C SEA=60 verbatim (E12)");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-008",
    name: "SART ON x far2127-sar-sart-faults 12-dot polar return x PICTURE preset recovery",
    features: ["F17", "F19"],
    edgeCases: ["E12"],
    async run() {
      const [spec, scenarios, signal, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadSignal(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-sar-sart-faults");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv, {fastWarmup: true});
      assert.equal(stepToRangeNm(drv, 12), 12, "12 NM scale exposes full 12-dot SART line");

      drv.fixture("sartBeaconActive", true);
      setMenuSetting(drv, spec, model, "sartMode", "ON");
      drv.tick(2);

      const sartRes = evalFar2127GridStrict(signal.evaluateFar2127PolarEchoGrid, {
        worldState: drv.world(),
        scenario: scen,
        radarState: probeToRadarState(drv),
        seed: scen.seed,
      }, {requireNonZero: true});
      assert.equal(sartRes.sartActive, true, "evaluateFar2127PolarEchoGrid must report sartActive=true");

      let maxDotTransitions = 0;
      for (let az = 0; az < 360; az++) {
        const base = az * sartRes.rangeBins;
        let transitions = 0;
        let inPeak = false;
        for (let b = 5; b < sartRes.rangeBins; b++) {
          const high = sartRes.grid[base + b] >= 120;
          if (high && !inPeak) {
            transitions++;
            inPeak = true;
          } else if (!high) {
            inPeak = false;
          }
        }
        if (transitions > maxDotTransitions) maxDotTransitions = transitions;
      }
      assert.ok(
        maxDotTransitions >= 6,
        `SART 12-dot polar return must show >= 6 distinct radial dot peaks along beacon bearing (got ${maxDotTransitions})`,
      );

      // Turn SART OFF and recover via PICTURE preset live in TX
      setMenuSetting(drv, spec, model, "sartMode", "OFF");
      setMenuSetting(drv, spec, model, "picturePreset", "HARBOR");
      drv.tick(1);
      const afterProbe = drv.probe();
      assert.equal(asBool(afterProbe.sartMode ?? getDspInfo(drv).sart), false);
      assert.match(String(afterProbe.picturePreset ?? getDspInfo(drv).picture ?? ""), /HARBOR/i);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-009",
    name: "Range scale change x PULSE clamp x Target Trails buffer reset/rescale",
    features: ["F13", "F20"],
    edgeCases: ["E11"],
    async run() {
      const [scenarios, signal, model, adapterMod] = await Promise.all([
        loadScenarios(),
        loadSignal(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      patchFar2127Settings(drv, model, s => {
        setSetting(s, ["rangeNm"], 12, "rangeNm");
        setSetting(s, ["pulseLength"], "L", "pulseLength");
        setSetting(s, ["trailTime"], "6m", "trailTime");
        setSetting(s, ["trailMode"], "REL", "trailMode");
      });
      bootToTx(drv, {fastWarmup: true});
      const epochBefore = drv.probe().trailEraseEpoch;
      assert.ok(Number.isFinite(epochBefore), `trailEraseEpoch must be finite before range change (got ${epochBefore})`);

      // Accumulate trails over 5 frames at 12 NM using flat probeToRadarState & singular prevTrail
      let trailBuf = null;
      for (let i = 0; i < 5; i++) {
        drv.tick(1);
        const gridRes = evalFar2127GridStrict(signal.evaluateFar2127PolarEchoGrid, {
          worldState: drv.world(),
          scenario: scen,
          radarState: probeToRadarState(drv),
          seed: scen.seed + i,
        }, {requireNonZero: true});
        const out = signal.stepFar2127Trails({
          prevTrail: trailBuf,
          currentGrid: gridRes.grid,
          grid: gridRes.grid,
          bearingBins: gridRes.bearingBins,
          rangeBins: gridRes.rangeBins,
          trailTime: "6m",
          trailMode: "REL",
          rangeNm: 12,
          prevRangeNm: 12,
          dtSec: 1,
          simTick: drv.world().simTick,
        });
        trailBuf = extractTrailArray(out);
        assert.ok(trailBuf && trailBuf.length === gridRes.grid.length, "stepFar2127Trails must return matching polar trail array");
      }
      const accumulatedSum = sumArray(trailBuf);
      assert.ok(accumulatedSum > 0, `Trails must accumulate non-zero energy across 5 frames (sum=${accumulatedSum})`);

      // Frame-2 persistence & decay proof on an all-zero echo grid (proves prevTrail genuinely carries history)
      const zeroGrid = new Uint8Array(trailBuf.length);
      const persistOut = signal.stepFar2127Trails({
        prevTrail: trailBuf,
        currentGrid: zeroGrid,
        grid: zeroGrid,
        bearingBins: 360,
        rangeBins: Math.floor(trailBuf.length / 360),
        trailTime: "6m",
        trailMode: "REL",
        rangeNm: 12,
        prevRangeNm: 12,
        dtSec: 10,
        simTick: drv.world().simTick + 1,
      });
      const persistedBuf = extractTrailArray(persistOut);
      assert.ok(persistedBuf instanceof Uint8Array && persistedBuf.length === trailBuf.length, "Persistence step must return Uint8Array");
      const persistedSum = sumArray(persistedBuf);
      assert.ok(
        persistedSum > 0 && persistedSum < accumulatedSum,
        `Trails must persist and decay smoothly on a zero echo grid (0 < ${persistedSum} < ${accumulatedSum})`,
      );

      // E11: Step range down to 0.5 NM -> pulse clamps to S1/S2 and range change itself clears trails (NO reset/erase cheat)
      assert.equal(stepToRangeNm(drv, 0.5), 0.5);
      const pulseAfter = String(getRangeInfo(drv).pulse).toUpperCase();
      assert.ok(["S1", "S2"].includes(pulseAfter), `0.5 NM range must clamp L pulse to S1/S2, got ${pulseAfter}`);

      const resetOut = signal.stepFar2127Trails({
        prevTrail: trailBuf,
        currentGrid: zeroGrid,
        grid: zeroGrid,
        bearingBins: 360,
        rangeBins: Math.floor(trailBuf.length / 360),
        trailTime: "6m",
        trailMode: "REL",
        rangeNm: 0.5,
        prevRangeNm: 12,
        dtSec: 1,
        simTick: drv.world().simTick + 2,
      });
      const resetBuf = extractTrailArray(resetOut);
      assert.ok(resetBuf instanceof Uint8Array, "Range-change stepFar2127Trails must return valid array");
      assert.equal(sumArray(resetBuf), 0, "Range change (prevRangeNm=12 -> rangeNm=0.5) must clear ghost trails without erase flag");

      const epochAfter = drv.probe().trailEraseEpoch;
      assert.ok(
        Number.isFinite(epochAfter) && epochAfter > epochBefore,
        `trailEraseEpoch must strictly increment on range change (${epochBefore} -> ${epochAfter})`,
      );
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-010",
    name: "Presentation mode (HU vs NU TM) x TRUE/REL Trails fallback & recovery",
    features: ["F14", "F20"],
    edgeCases: [],
    async run() {
      const [spec, scenarios, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);

      // NU + TM + TRUE trails live via Menu -> effective trail mode MUST be TRUE
      setMenuSetting(drv, spec, model, "presentationMode", "NU");
      setMenuSetting(drv, spec, model, "motionMode", "TM");
      setMenuSetting(drv, spec, model, "trailMode", "TRUE");
      setMenuSetting(drv, spec, model, "trailTime", "6m");
      drv.tick(2);
      const p1 = drv.probe();
      assert.equal(String(p1.effectivePresentationMode ?? getPresentationInfo(drv).presentationMode).toUpperCase(), "NU");
      assert.equal(String(p1.effectiveMotionMode ?? getPresentationInfo(drv).motionMode).toUpperCase(), "TM");
      assert.equal(String(p1.effectiveTrailMode ?? getTrailInfo(drv).mode).toUpperCase(), "TRUE");

      // Switch to unstabilized HU (or heading loss) -> effective trail mode degrades to REL
      setMenuSetting(drv, spec, model, "presentationMode", "HU");
      drv.tick(2);
      const effHu = String(drv.probe().effectiveTrailMode ?? getTrailInfo(drv).mode).toUpperCase();
      if (effHu !== "REL") {
        drv.fixture("headingSensorFault", true);
        drv.tick(2);
        assert.equal(
          String(drv.probe().effectiveTrailMode ?? getTrailInfo(drv).mode).toUpperCase(),
          "REL",
          "TRUE trails must degrade to REL when heading sensor is lost",
        );
        drv.fixture("headingSensorFault", false);
      } else {
        assert.equal(effHu, "REL");
      }

      // Recover NU + TM -> TRUE trails restore
      setMenuSetting(drv, spec, model, "presentationMode", "NU");
      setMenuSetting(drv, spec, model, "motionMode", "TM");
      drv.tick(2);
      assert.equal(
        String(drv.probe().effectiveTrailMode ?? getTrailInfo(drv).mode).toUpperCase(),
        "TRUE",
        "TRUE trails must recover when NU TM & valid heading return",
      );

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-011",
    name: "OFF CENTER (75% clamp) x TM mode exclusion & 96/120 NM max-range exclusion",
    features: ["F16"],
    edgeCases: [],
    async run() {
      const [spec, scenarios, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);
      assert.equal(stepToRangeNm(drv, 6), 6);

      // Position cursor near PPI rim (>85% radius) and activate OFF CENTER
      const g = spec.FAR2127_SCREEN_GEOMETRY;
      const rimX = Math.round(g.ppiCenterX + g.ppiRadius * 0.92);
      const rimY = g.ppiCenterY;
      drv.touch(rimX, rimY, "move");
      drv.press("off_center");
      const pOn = drv.probe();
      assert.equal(asBool(pOn.offCenterActive), true, "off_center on 6 NM RM must activate Off-Center");
      assert.ok((pOn.offCenterFrac ?? 0) <= 0.75 + 1e-6, `Off-Center fraction must clamp to <= 0.75 (got ${pOn.offCenterFrac})`);

      // Switching to TM live MUST exclude / deactivate Off-Center
      setMenuSetting(drv, spec, model, "presentationMode", "NU");
      setMenuSetting(drv, spec, model, "motionMode", "TM");
      drv.tick(1);
      assert.equal(asBool(drv.probe().offCenterActive), false, "True Motion (TM) must disable Off-Center");

      // Return to RM, step to 96 NM max IMO range -> OFF CENTER must be disabled
      setMenuSetting(drv, spec, model, "motionMode", "RM");
      assert.equal(stepToRangeNm(drv, 96), 96);
      drv.touch(rimX, rimY, "move");
      drv.press("off_center");
      assert.equal(asBool(drv.probe().offCenterActive), false, "Off-Center must be disabled on max 96 NM range");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-012",
    name: "2x ZOOM x 0.125 NM exclusion x TM exclusion x OFF CENTER mutual interaction",
    features: ["F16"],
    edgeCases: [],
    async run() {
      const [spec, scenarios, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);
      assert.equal(stepToRangeNm(drv, 6), 6);

      // Move cursor inside PPI and activate 2x ZOOM via SXGA zoom box
      const g = spec.FAR2127_SCREEN_GEOMETRY;
      drv.touch(g.ppiCenterX + 120, g.ppiCenterY - 80, "move");
      drv.clickScreenBox("zoom", spec.FAR2127_SCREEN_BOXES);
      assert.equal(asBool(drv.probe().zoomActive), true, "2x ZOOM must activate on 6 NM RM");

      // Mutual interaction with OFF CENTER: activating off_center must cleanly turn off zoom
      drv.touch(g.ppiCenterX + 150, g.ppiCenterY, "move");
      drv.press("off_center");
      const pAfterOff = drv.probe();
      assert.equal(
        asBool(pAfterOff.zoomActive) && asBool(pAfterOff.offCenterActive),
        false,
        "2x ZOOM and OFF CENTER must not simultaneously corrupt PPI geometry",
      );

      // Turn off off-center, re-enable zoom, then step down to 0.125 NM -> ZOOM MUST deactivate
      if (asBool(drv.probe().offCenterActive)) drv.press("off_center");
      drv.touch(g.ppiCenterX + 100, g.ppiCenterY - 60, "move");
      drv.clickScreenBox("zoom", spec.FAR2127_SCREEN_BOXES);
      assert.equal(asBool(drv.probe().zoomActive), true);
      assert.equal(stepToRangeNm(drv, 0.125), 0.125);
      assert.equal(asBool(drv.probe().zoomActive), false, "2x ZOOM must be disabled on 0.125 NM");

      // Step to 6 NM + TM -> ZOOM must remain excluded
      assert.equal(stepToRangeNm(drv, 6), 6);
      setMenuSetting(drv, spec, model, "presentationMode", "NU");
      setMenuSetting(drv, spec, model, "motionMode", "TM");
      drv.clickScreenBox("zoom", spec.FAR2127_SCREEN_BOXES);
      assert.equal(asBool(drv.probe().zoomActive), false, "2x ZOOM must be disabled in TM");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-013",
    name: "Trackball cursor x EBL OFFSET x VRM1 linked target-to-target measurement",
    features: ["F06", "F21", "F22"],
    edgeCases: ["E09"],
    async run() {
      const [spec, scenarios, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-open-sea-trial");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);
      assert.equal(stepToRangeNm(drv, 6), 6);
      setMenuSetting(drv, spec, model, "presentationMode", "NU");

      drv.press("ebl_on");
      drv.press("vrm_on");
      const g = spec.FAR2127_SCREEN_GEOMETRY;

      // Move cursor to point A (bearing 045°, 2.0 NM) and anchor EBL OFFSET (E09)
      const ptA = ppiCoordForBearingRange(45, 2.0, 6.0, g, drv.world().ownship.hdgDeg, "NU");
      drv.touch(ptA.x, ptA.y, "move");
      drv.press("ebl_offset");

      const pOffset = drv.probe();
      assert.equal(asBool(pOffset.eblOffsetActive), true, "EBL OFFSET must activate at cursor A");
      assert.ok(Number.isFinite(pOffset.eblOffsetRangeNm) && pOffset.eblOffsetRangeNm > 0.5, "Offset origin range must be finite > 0.5 NM");

      // Move cursor to point B (bearing 135°, 3.0 NM) and rotate EBL/VRM for linked target-to-target readout
      const ptB = ppiCoordForBearingRange(135, 3.0, 6.0, g, drv.world().ownship.hdgDeg, "NU");
      drv.touch(ptB.x, ptB.y, "move");
      drv.rotate("ebl", 10);
      drv.rotate("vrm", 10);

      const pMeas = drv.probe();
      const measRng = pMeas.eblOffsetMeasuredRangeNm ?? pMeas.vrm1Nm;
      const measBrg = pMeas.eblOffsetMeasuredBearingDeg ?? pMeas.ebl1Deg;
      assert.ok(Number.isFinite(measRng) && measRng > 0, `Target-to-target measured range must be finite > 0 (got ${measRng})`);
      assert.ok(Number.isFinite(measBrg) && measBrg >= 0 && measBrg < 360, `Target-to-target bearing must be in [0,360) (got ${measBrg})`);

      // E09: Second ebl_offset press MUST reset origin back to ownship
      drv.press("ebl_offset");
      assert.equal(asBool(drv.probe().eblOffsetActive), false, "Second ebl_offset must reset origin to ownship (E09)");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-014",
    name: "EBL/VRM rotary knobs x EBL OFFSET x Range scale change persistence",
    features: ["F07", "F21", "F22"],
    edgeCases: ["E09"],
    async run() {
      const [spec, scenarios, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);
      assert.equal(stepToRangeNm(drv, 6), 6);

      drv.press("ebl_on");
      drv.press("vrm_on");
      const eblBefore = drv.probe().ebl1Deg ?? 0;
      const vrmBefore = drv.probe().vrm1Nm ?? 0;
      drv.rotate("ebl", 15);
      drv.rotate("vrm", 10);
      assert.notEqual(drv.probe().ebl1Deg, eblBefore, "EBL rotary knob must adjust EBL1 bearing");
      assert.notEqual(drv.probe().vrm1Nm, vrmBefore, "VRM rotary knob must adjust VRM1 range");

      // Anchor EBL OFFSET away from ownship
      const g = spec.FAR2127_SCREEN_GEOMETRY;
      drv.touch(g.ppiCenterX + 140, g.ppiCenterY - 90, "move");
      drv.press("ebl_offset");
      assert.equal(asBool(drv.probe().eblOffsetActive), true, "EBL OFFSET must be active");

      // Step range up (6 -> 12 NM) and down (12 -> 3 NM)
      drv.press("range_plus");
      const rUp = getRangeInfo(drv).rangeNm;
      assert.ok(rUp > 6, `range_plus from 6 NM must increase range (got ${rUp})`);
      assert.equal(asBool(drv.probe().eblOffsetActive), true, "EBL OFFSET must persist across range_plus");
      assert.ok(Number.isFinite(drv.probe().vrm1Nm) && drv.probe().vrm1Nm >= 0 && drv.probe().vrm1Nm <= rUp + 1e-6);

      stepToRangeNm(drv, 3);
      assert.equal(asBool(drv.probe().eblOffsetActive), true, "EBL OFFSET must persist across range_minus");
      assert.ok(Number.isFinite(drv.probe().vrm1Nm) && drv.probe().vrm1Nm >= 0 && drv.probe().vrm1Nm <= 3 + 1e-6, "VRM1 must clamp safely within 3 NM scale");

      // Reset offset cleanly
      drv.press("ebl_offset");
      assert.equal(asBool(drv.probe().eblOffsetActive), false, "Second ebl_offset press must reset to ownship");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-015",
    name: "HL OFF momentary hold/cancel x EBL1/EBL2 active overlay preservation",
    features: ["F08", "F21"],
    edgeCases: ["E10"],
    async run() {
      const [scenarios, adapterMod] = await Promise.all([
        loadScenarios(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);

      // Activate both EBL1 and EBL2 with distinct bearings
      drv.press("ebl_on");
      drv.rotate("ebl", 12);
      drv.press("ebl_on");
      drv.rotate("ebl", 20);
      const ebl1Before = drv.probe().ebl1Deg;
      const ebl2Before = drv.probe().ebl2Deg;
      assert.equal(asBool(drv.probe().ebl1Active), true);
      assert.equal(asBool(drv.probe().ebl2Active), true);

      // E10: Hold HL OFF down -> heading line suppressed while EBL1 & EBL2 remain intact
      assert.equal(drv.probe().hlOffHeld, false, "Precondition: heading line visible before hl_off down");
      drv.down("hl_off");
      assert.equal(drv.probe().hlOffHeld, true, "hl_off down must set probe.hlOffHeld=true (heading line hidden)");
      assert.equal(
        Object.hasOwn(drv.bridge.devices[drv.targetId].heldControls ?? {}, "hl_off"),
        true,
        "bridge device heldControls must register active hl_off hold before cancel (E10)",
      );
      assert.equal(asBool(drv.probe().ebl1Active), true, "EBL1 must remain active while HL OFF is held");
      assert.equal(asBool(drv.probe().ebl2Active), true, "EBL2 must remain active while HL OFF is held");
      assert.equal(drv.probe().ebl1Deg, ebl1Before);
      assert.equal(drv.probe().ebl2Deg, ebl2Before);

      // E10: Cancel (window blur) must immediately restore heading line with zero stuck heldControls
      drv.cancel("hl_off");
      assert.equal(drv.probe().hlOffHeld, false, "cancel(hl_off) must clear probe.hlOffHeld immediately (heading line restored)");
      assert.equal(
        Object.keys(drv.bridge.devices[drv.targetId].heldControls ?? {}).length,
        0,
        "bridge device heldControls map must be empty after cancel(hl_off) (E10)",
      );
      assert.equal(drv.probe().ebl1Deg, ebl1Before);
      assert.equal(drv.probe().ebl2Deg, ebl2Before);

      // Normal down -> up release also restores cleanly
      drv.down("hl_off");
      assert.equal(drv.probe().hlOffHeld, true, "Normal hl_off down must set probe.hlOffHeld=true");
      drv.up("hl_off", 200);
      assert.equal(drv.probe().hlOffHeld, false, "Normal hl_off up must clear probe.hlOffHeld=false");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-016",
    name: "Dual-function key 5 INDEX LINE (short/long) x PI1-PI4 (2/3/6 lines) x Menu open digit 5",
    features: ["F09", "F23"],
    edgeCases: [],
    async run() {
      const [spec, scenarios, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);

      // Menu closed: short-press index_line activates PI lines ("PI1".."PI4")
      assert.equal(getMenuInfo(drv).open, false);
      drv.holdPress("index_line", 200);
      assert.equal(isPiActive(drv.probe()), true, `Short-press index_line with menu closed must activate PI lines (got ${drv.probe().piActiveSet})`);

      // Cycle 2 / 3 / 6 simultaneous PI lines live via Menu 2 MARK
      for (const lineCount of [2, 3, 6]) {
        setMenuSetting(drv, spec, model, "piLineCount", String(lineCount));
        const p = drv.probe();
        assert.equal(Number(p.piLineCount), lineCount, `PI line count must support ${lineCount} lines`);
        assert.ok(Number.isFinite(p.piBearingDeg), "PI bearing must be finite");
        assert.ok(Number.isFinite(p.piIntervalNm) && p.piIntervalNm > 0, "PI interval must be finite > 0");
      }

      // Open Main Menu -> keypad "5" MUST navigate Menu 5 PLOTTER (groupIndex 4) rather than toggling PI off
      const piSetBeforeMenu = drv.probe().piActiveSet;
      drv.press("menu");
      assert.equal(getMenuInfo(drv).open, true, "Main Menu must open");
      drv.keypad("5");
      const menuAfter5 = drv.probe();
      assert.equal(getMenuInfo(drv).open, true, "Menu must stay open inside group 5");
      assert.equal(menuAfter5.menuLevel, "group", "Keypad '5' in Main Menu must enter group level");
      assert.equal(menuAfter5.menuGroupIndex, 4, "Keypad '5' in Main Menu must select 0-based groupIndex 4 (5 PLOTTER)");
      assert.equal(menuAfter5.piActiveSet, piSetBeforeMenu, "Keypad '5' inside Menu must not toggle PI lines directly");

      closeMenuIfOpen(drv);
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-017",
    name: "PI1-PI4 (T/R orientation) x Radar Map / Origin Marks x Presentation rotation",
    features: ["F23", "F24"],
    edgeCases: [],
    async run() {
      const [spec, scenarios, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);

      // Enable PI1 with True bearing ref + Radar Map + drop Origin Mark via enter_mark
      setMenuSetting(drv, spec, model, "piActiveSet", "PI1");
      setMenuSetting(drv, spec, model, "piBearingRef", "T");
      setMenuSetting(drv, spec, model, "radarMapDisplay", "ON");

      const g = spec.FAR2127_SCREEN_GEOMETRY;
      drv.touch(g.ppiCenterX + 110, g.ppiCenterY - 110, "move");
      drv.press("enter_mark");

      const pInit = drv.probe();
      assert.ok((pInit.dropMarkCount ?? 0) >= 1, `enter_mark must drop at least 1 mark (got ${pInit.dropMarkCount})`);
      assert.equal(asBool(pInit.radarMapDisplay), true, "Radar Map must be enabled");

      const piBrgBefore = pInit.piBearingDeg;
      const marksBefore = pInit.dropMarkCount;

      // Rotate presentation HU -> NU -> CU: True PI bearing & Origin Marks persist cleanly
      for (const mode of ["HU", "NU", "CU"]) {
        setMenuSetting(drv, spec, model, "presentationMode", mode);
        drv.tick(1);
        const p = drv.probe();
        assert.equal(String(p.effectivePresentationMode ?? p.presentationMode).toUpperCase(), mode);
        assert.equal(p.piBearingDeg, piBrgBefore, `PI True bearing must stay constant across ${mode} rotation`);
        assert.equal(p.dropMarkCount, marksBefore, `Origin/drop marks must persist across ${mode} rotation`);
        assert.equal(asBool(p.radarMapDisplay), true, `Radar Map must remain active in ${mode}`);
      }

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-018",
    name: "Own Ship Mark (OFF/MIN/SCALED) x Short range (<=1.5 NM) vs Long range (12 NM) x Stern Mark",
    features: ["F24"],
    edgeCases: [],
    async run() {
      const [spec, scenarios, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);

      // Test all 3 Own Ship Mark modes + Stern Mark at short range (0.75 NM <= 1.5 NM)
      assert.equal(stepToRangeNm(drv, 0.75), 0.75);
      for (const osMode of ["OFF", "MIN", "SCALED"]) {
        setMenuSetting(drv, spec, model, "ownShipMark", osMode);
        setMenuSetting(drv, spec, model, "sternMark", osMode !== "OFF" ? "ON" : "OFF");
        const p = drv.probe();
        assert.equal(String(p.ownShipMark ?? getDisplayInfo(drv).ownShipMark).toUpperCase(), osMode);
        assert.equal(asBool(p.sternMark ?? getDisplayInfo(drv).sternMark), osMode !== "OFF");
      }

      // Keep SCALED + Stern Mark ON, step to long range (12 NM) -> configured SCALED mode & Stern Mark persist cleanly
      assert.equal(stepToRangeNm(drv, 12), 12);
      drv.tick(2);
      const pLong = drv.probe();
      assert.equal(
        String(pLong.ownShipMark ?? getDisplayInfo(drv).ownShipMark).toUpperCase(),
        "SCALED",
        "Own Ship Mark SCALED setting must persist cleanly at 12 NM long range",
      );
      assert.equal(asBool(pLong.sternMark ?? getDisplayInfo(drv).sternMark), true, "Stern Mark must remain ON at 12 NM");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-019",
    name: "SXGA 1280x1024 hit-test across all 51 boxes x Guidance Box context hints",
    features: ["F11"],
    edgeCases: [],
    async run() {
      const [spec, scenarios, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadAdapter(),
      ]);
      const g = spec.FAR2127_SCREEN_GEOMETRY;
      assert.deepEqual(
        {width: g.width, height: g.height, ppiCenterX: g.ppiCenterX, ppiCenterY: g.ppiCenterY, ppiRadius: g.ppiRadius},
        EXPECTED_FAR2127_SCREEN_GEOMETRY,
        "FAR2127_SCREEN_GEOMETRY must match exact MU-201CR 1280x1024 SXGA contract",
      );

      // Verify all 51 canonical interactive boxes hit-test cleanly with zero overlap/misses
      for (const boxId of EXPECTED_FAR2127_SCREEN_BOX_IDS) {
        const center = findScreenBoxCenter(boxId, spec.FAR2127_SCREEN_BOXES);
        const hit = spec.hitTestFar2127Screen(center.x, center.y);
        assert.equal(hit.region, "box", `Center of box "${boxId}" (${center.x},${center.y}) must hit region="box"`);
        assert.equal(hit.boxId, boxId, `Center of box "${boxId}" must resolve to exact boxId "${boxId}", got "${hit.boxId}"`);
      }

      // Verify PPI center hits region="ppi"
      const ppiHit = spec.hitTestFar2127Screen(g.ppiCenterX, g.ppiCenterY);
      assert.equal(ppiHit.region, "ppi");
      assert.equal(ppiHit.boxId, null);

      // Live session hover across key boxes updates Guidance Box LEFT / WHEEL / RIGHT actions uniquely
      const scen = scenarios.getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);

      const seenActionTriples = new Set();
      for (const boxId of ["tx_stby", "range", "gain", "ebl1", "trial", "menu"]) {
        const c = findScreenBoxCenter(boxId, spec.FAR2127_SCREEN_BOXES);
        drv.touch(c.x, c.y, "move");
        const p = drv.probe();
        assert.equal(p.guidanceBoxId ?? p.cursorHoverBoxId, boxId, `Hovering "${boxId}" must set guidanceBoxId="${boxId}"`);
        const left = String(p.guidanceLeftAction ?? "");
        const wheel = String(p.guidanceWheelAction ?? "");
        const right = String(p.guidanceRightAction ?? "");
        assert.ok(left.length > 0 && right.length > 0, `Hovering "${boxId}" must populate Guidance Box LEFT/RIGHT actions`);
        seenActionTriples.add(`${left}|${wheel}|${right}`);
      }
      assert.ok(seenActionTriples.size >= 5, `Guidance Box actions must adapt dynamically per box (distinct=${seenActionTriples.size})`);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-020",
    name: "6 Color Palettes (DAY/DUSK/NIGHT x GRY/BLU) x 4 Echo Colors (YELLOW/GREEN/WHITE/MULTI)",
    features: ["F12"],
    edgeCases: [],
    async run() {
      const [spec, scenarios, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);

      let combosVerified = 0;
      for (const palette of EXPECTED_FAR2127_PALETTES) {
        setMenuSetting(drv, spec, model, "colorPalette", palette);
        for (const echoColor of EXPECTED_FAR2127_ECHO_COLORS) {
          setMenuSetting(drv, spec, model, "echoColor", echoColor);
          const p = drv.probe();
          const disp = getDisplayInfo(drv);
          assert.equal(String(p.paletteId ?? disp.palette).toUpperCase(), palette);
          assert.equal(String(p.echoColor ?? disp.echoColor).toUpperCase(), echoColor);
          combosVerified++;
        }
      }
      assert.equal(combosVerified, 24, "Must verify all 6 x 4 = 24 palette/echo-color combinations");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-021",
    name: "BRILL floor (>=20%) x Panel Dimmer (0..100) x EN/VI palette label localization",
    features: ["F12", "F36"],
    edgeCases: [],
    async run() {
      const [spec, scenarios, i18n, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadI18n(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);

      // Crank BRILL knob aggressively downward -> hard >=20% floor MUST hold
      for (let i = 0; i < 5; i++) {
        drv.rotate("brill", -20);
      }
      drv.analog("brill", -1000);
      const brillLow = drv.probe().screenBrillPct ?? getDisplayInfo(drv).brill;
      assert.ok(Number.isFinite(brillLow) && brillLow >= 20, `Screen brilliance must enforce >=20% floor (got ${brillLow})`);

      // Panel dimmer reaches its menu minimum (10%)..100% independently while screen stays >= 20%
      setMenuSetting(drv, spec, model, "panelDimmerPct", 10);
      const dimmerLow = drv.probe().panelDimmer ?? getDisplayInfo(drv).panelDimmer;
      assert.ok(Number.isFinite(dimmerLow) && dimmerLow <= 10, `Panel dimmer must go down to <= 10% (got ${dimmerLow})`);
      assert.ok((drv.probe().screenBrillPct ?? getDisplayInfo(drv).brill) >= 20, "Screen brilliance must stay >= 20% when panel dimmer is dimmed");

      setMenuSetting(drv, spec, model, "panelDimmerPct", 100);
      assert.equal(drv.probe().panelDimmer ?? getDisplayInfo(drv).panelDimmer, 100);

      // Verify EN/VI i18n key parity and palette label localization via public i18n.mjs exports
      assert.ok(
        Array.isArray(i18n.FAR2127_I18N_EN_KEYS) && i18n.FAR2127_I18N_EN_KEYS.length > 50,
        `FAR2127_I18N_EN_KEYS must contain > 50 keys (got ${i18n.FAR2127_I18N_EN_KEYS?.length})`,
      );
      assert.deepEqual(
        i18n.FAR2127_I18N_VI_KEYS,
        i18n.FAR2127_I18N_EN_KEYS,
        "FAR2127_I18N_VI_KEYS must match FAR2127_I18N_EN_KEYS 1:1",
      );
      for (const palette of EXPECTED_FAR2127_PALETTES) {
        const key = `palette.${palette}`;
        const enLabel = i18n.tFar2127("en", key);
        const viLabel = i18n.tFar2127("vi", key);
        const enChoice = i18n.localizeFar2127Choice(palette, "en");
        const viChoice = i18n.localizeFar2127Choice(palette, "vi");
        assert.ok(typeof enLabel === "string" && enLabel.length > 0 && enLabel !== key, `Missing EN label for ${palette}`);
        assert.ok(typeof viLabel === "string" && viLabel.length > 0 && viLabel !== key, `Missing VI label for ${palette}`);
        assert.notEqual(viLabel, enLabel, `VI label for ${palette} must differ from EN ("${viLabel}" vs "${enLabel}")`);
        assert.equal(enChoice, enLabel, `localizeFar2127Choice("${palette}", "en") must match tFar2127`);
        assert.equal(viChoice, viLabel, `localizeFar2127Choice("${palette}", "vi") must match tFar2127`);
      }
      setMenuSetting(drv, spec, model, "language", "vi");
      assert.equal(drv.probe().language, "vi");
      setMenuSetting(drv, spec, model, "language", "en");
      assert.equal(drv.probe().language, "en");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-022",
    name: "9 CANCEL TRAILS (short cycle vs long erase) x NARROW 1-2 x OS TRAIL 1-2",
    features: ["F20"],
    edgeCases: [],
    async run() {
      const [spec, scenarios, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);

      // Configure active trails + NARROW2 + OS TRAIL 2 live via Menu 5 PLOTTER
      setMenuSetting(drv, spec, model, "trailTime", "6m");
      setMenuSetting(drv, spec, model, "trailNarrow", "NARROW2");
      setMenuSetting(drv, spec, model, "osTrail", "2");
      drv.tick(5);

      const timeBefore = drv.probe().trailTime ?? getTrailInfo(drv).time;
      const epochBefore = drv.probe().trailEraseEpoch ?? 0;

      // Short press cancel_trails (200ms <= 800ms threshold) -> cycles trail time without erasing epoch
      drv.holdPress("cancel_trails", 200);
      const timeAfterShort = drv.probe().trailTime ?? getTrailInfo(drv).time;
      const epochAfterShort = drv.probe().trailEraseEpoch ?? 0;
      assert.notEqual(timeAfterShort, timeBefore, `Short-press cancel_trails must cycle trail time (stayed ${timeBefore})`);
      assert.equal(epochAfterShort, epochBefore, "Short-press cancel_trails must NOT increment trailEraseEpoch");

      // Long press cancel_trails (950ms > 800ms threshold) -> erases accumulated trails while preserving NARROW/OS settings
      drv.holdPress("cancel_trails", 950);
      const pAfterLong = drv.probe();
      assert.ok(
        (pAfterLong.trailEraseEpoch ?? 0) > epochBefore,
        `Long-press cancel_trails (>800ms) must increment trailEraseEpoch (before=${epochBefore}, after=${pAfterLong.trailEraseEpoch})`,
      );
      assert.equal(normLevel(pAfterLong.trailNarrow ?? getTrailInfo(drv).narrow), 2, "NARROW 2 must survive trail erase");
      assert.equal(normLevel(pAfterLong.osTrail ?? getTrailInfo(drv).ownShipTrail), 2, "OS TRAIL 2 must survive trail erase");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
];
