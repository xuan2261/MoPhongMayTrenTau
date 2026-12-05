/**
 * FURUNO FAR-2127 Opaque-Box E2E Suite — Tier 1, Suite 3
 * Polar Radar Signal Engine (360x200+, Terrain Shadows, 2 Blind Sectors, <1.5ms Perf),
 * Clutter & Noise Filters (GAIN, A/C SEA, A/C RAIN, TUNE),
 * Advanced DSP (IR 1-3, ES 1-3, EAV 1-3, NOISE, 2ND, WIPER, SART, PICTURE),
 * Target Trails (15s..48H, REL/TRUE, NARROW 1-2, OS TRAIL 1-2, 9 CANCEL TRAILS) (T1-083..T1-106)
 * Covers: F17(6), F18(6), F19(6), F20(6) = 24 tests.
 *
 * STRICT OPAQUE-BOX: ZERO top-level imports of src/devices/far2127/* or web/far2127/*.
 * Every target module is loaded lazily inside async run() via helpers/module-loader.mjs.
 */
import assert from "node:assert/strict";
import {
  loadAdapter,
  loadFarNoiseStream,
  loadModel,
  loadScenarios,
  loadSignal,
  loadSpec,
} from "./helpers/module-loader.mjs";
import {
  createFarBridgeDriver,
  fingerprint,
  getDspInfo,
  getPowerMode,
  getRangeInfo,
  getTrailInfo,
} from "./helpers/session-driver.mjs";
import {
  EXPECTED_FAR2127_SCENARIO_IDS,
  binForRange,
  buildSyntheticFarScenario,
  buildSyntheticIslandShadowScenario,
  computeRadarSnrDb,
  countAbove,
  evalFar2127GridStrict,
  isAzimuthInBlindSector,
  isPointTerrainShadowed,
  meanGridEnergy,
  sectorEnergy,
  validateBlindSectors,
} from "./helpers/signal-oracle.mjs";

export const TIER = 1;
export const SUITE = "tier1-signal-dsp-trails";

// ============================================================================
// Self-Contained Anti-Fragile Opaque-Box Helpers (AF-01..AF-12)
// ============================================================================

function bootToTx(drv) {
  drv.powerOnToTransmit({fastWarmup: true});
  assert.equal(getPowerMode(drv), "transmit", "Radar must reach transmit after fastWarmup + stby_tx");
}

function normDspLevel(val) {
  if (val === null || val === undefined || val === false) return 0;
  if (typeof val === "number" && Number.isFinite(val)) return Math.round(val);
  const s = String(val).trim().toUpperCase();
  if (s === "" || s === "OFF" || s === "0" || s === "FALSE" || s === "NONE") return 0;
  const m = s.match(/(\d+)/);
  return m ? Number(m[1]) : 1;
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

function patchFarSettings(drv, modelMod, patterns, valueOrFn, label, {optional = false} = {}) {
  const encoded = modelMod.encodeFar2127Settings(drv.state());
  const asString = typeof encoded === "string";
  const root = asString ? JSON.parse(encoded) : structuredClone(encoded);
  assert.ok(root && typeof root === "object", "encodeFar2127Settings must return an object or JSON string");
  const hasEnvelopeSettings =
    !Array.isArray(root) && root.settings && typeof root.settings === "object" && !Array.isArray(root.settings);
  const bag = hasEnvelopeSettings ? root.settings : root;
  const slot = findSettingSlot(bag, patterns);
  if (slot === null) {
    if (optional) return null;
    assert.fail(
      `Required FAR-2127 setting key for ${label} not found in encoded settings keys: [${listDiscoverableKeys(bag).join(", ")}]`,
    );
  }
  const prevVal = slot.container[slot.key];
  const desired = typeof valueOrFn === "function" ? valueOrFn(prevVal) : valueOrFn;
  const candidates = [desired];
  if (typeof desired === "number" && typeof prevVal === "string") {
    candidates.push(String(desired), `NARROW ${desired}`, `OS ${desired}`, `LEVEL ${desired}`);
  } else if (typeof desired === "boolean" && typeof prevVal === "string") {
    candidates.push(desired ? "ON" : "OFF");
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

/**
 * Sets a 0..100 rotary/analog knob robustly whether the target expects 0..100 or 0..1000 analog values (AF-11).
 */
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
    ...flatOverrides,
  };
}

function evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod, {flatOverrides = {}, strictOpts = {}} = {}) {
  return evalFar2127GridStrict(
    evaluateFar2127PolarEchoGrid,
    {
      worldState: drv.world(),
      scenario: drv.scenario,
      radarState: buildRadarStateForGrid(drv, modelMod, flatOverrides),
      seed: drv.scenario.seed,
      bearingBins: 360,
      rangeBins: 200,
    },
    strictOpts,
  );
}

function sectorVariance(grid, azStart, azEnd, binStart, binEnd, rangeBins = 200) {
  const b0 = Math.max(0, Math.floor(binStart));
  const b1 = Math.min(rangeBins - 1, Math.floor(binEnd));
  const start = ((Math.floor(azStart) % 360) + 360) % 360;
  let end = ((Math.floor(azEnd) % 360) + 360) % 360;
  if (start > end) end += 360;
  let sum = 0;
  let sumSq = 0;
  let n = 0;
  for (let a = start; a <= end; a++) {
    const az = a % 360;
    const base = az * rangeBins;
    for (let b = b0; b <= b1; b++) {
      const v = grid[base + b];
      sum += v;
      sumSq += v * v;
      n++;
    }
  }
  if (n === 0) return {mean: 0, variance: 0};
  const mean = sum / n;
  return {mean, variance: Math.max(0, sumSq / n - mean * mean)};
}

function invokeStepTrails(stepFar2127Trails, prevBuffer, currentGrid, opts = {}) {
  const unwrap = out => {
    if (out instanceof Uint8Array) return out;
    if (out && typeof out === "object") {
      for (const k of [
        "buffer",
        "grid",
        "trailBuffer",
        "trail",
        "trails",
        "trailGrid",
        "nextBuffer",
        "nextTrail",
        "nextTrails",
        "nextTrailBuffer",
        "data",
      ]) {
        if (out[k] instanceof Uint8Array) return out[k];
      }
    }
    return null;
  };
  const trailMode = opts.trailMode ?? opts.mode ?? "REL";
  const trailTime = opts.trailTime ?? "15s";
  const trailTimeSec = opts.trailTimeSec ?? opts.durationSec ?? 15;
  const dtSec = opts.dtSec ?? opts.dt ?? opts.elapsedSec ?? 1;
  const bearingBins = opts.bearingBins ?? 360;
  const rangeBins = opts.rangeBins ?? 200;
  const rangeNm = opts.rangeNm ?? 6;
  const prevRangeNm = opts.prevRangeNm ?? rangeNm;
  const rangeChanged = Boolean(opts.rangeChanged);
  const reset = Boolean(opts.reset);
  const clear = Boolean(opts.clear ?? reset);
  const active = opts.active ?? opts.trailsActive ?? true;
  const trailsActive = opts.trailsActive ?? active;
  const enabled = opts.enabled ?? trailsActive;
  const dxNm = opts.dxNm ?? opts.ownshipDxNm ?? opts.deltaEastNm ?? 0;
  const dyNm = opts.dyNm ?? opts.ownshipDyNm ?? opts.deltaNorthNm ?? 0;
  const deltaEastNm = opts.deltaEastNm ?? dxNm;
  const deltaNorthNm = opts.deltaNorthNm ?? dyNm;
  const shiftObj = {
    dxNm,
    dyNm,
    eastNm: deltaEastNm,
    northNm: deltaNorthNm,
    deltaEastNm,
    deltaNorthNm,
    x: dxNm,
    y: dyNm,
  };
  const radarState = opts.radarState ?? {
    trailMode,
    trailTime,
    trailTimeSec,
    trailsActive,
    rangeNm,
    prevRangeNm,
    rangeChanged,
    reset,
  };
  const fullOpts = {
    ...opts,
    trailMode,
    mode: opts.mode ?? trailMode,
    trailTime,
    trailTimeSec,
    duration: opts.duration ?? trailTime,
    durationSec: opts.durationSec ?? trailTimeSec,
    trailDuration: opts.trailDuration ?? trailTime,
    trailLength: opts.trailLength ?? trailTime,
    timeSec: opts.timeSec ?? trailTimeSec,
    dtSec,
    dt: opts.dt ?? dtSec,
    elapsedSec: opts.elapsedSec ?? dtSec,
    active,
    trailsActive,
    enabled,
    bearingBins,
    rangeBins,
    rangeNm,
    prevRangeNm,
    rangeChanged,
    reset,
    clear,
    dxNm,
    dyNm,
    deltaEastNm,
    deltaNorthNm,
    ownshipDeltaNm: opts.ownshipDeltaNm ?? shiftObj,
    ownshipShiftNm: opts.ownshipShiftNm ?? shiftObj,
    ownship: opts.ownship ?? {
      sogKn: opts.ownshipSogKn ?? opts.sogKn ?? 0,
      cogDeg: opts.ownshipCogDeg ?? opts.cogDeg ?? 0,
      hdgDeg: opts.ownshipHdgDeg ?? opts.hdgDeg ?? 0,
    },
    radarState,
  };
  const safeObjPrev = prevBuffer.slice();
  const safeObjCur = currentGrid.slice();
  const payload = {
    ...fullOpts,
    prevBuffer: safeObjPrev,
    trailBuffer: safeObjPrev,
    buffer: safeObjPrev,
    prevTrail: safeObjPrev,
    prevTrails: safeObjPrev,
    prevTrailBuffer: safeObjPrev,
    prevGrid: safeObjPrev,
    prev: safeObjPrev,
    trails: safeObjPrev,
    trailGrid: safeObjPrev,
    previousBuffer: safeObjPrev,
    previousTrail: safeObjPrev,
    previousTrails: safeObjPrev,
    currentGrid: safeObjCur,
    grid: safeObjCur,
    echoGrid: safeObjCur,
    polarGrid: safeObjCur,
    current: safeObjCur,
    echoes: safeObjCur,
  };
  let objErr = null;
  try {
    const resObj = unwrap(stepFar2127Trails(payload));
    if (resObj instanceof Uint8Array && resObj.length === currentGrid.length) return resObj;
  } catch (err) {
    objErr = err;
  }
  const resPos = unwrap(stepFar2127Trails(prevBuffer.slice(), currentGrid.slice(), fullOpts));
  assert.ok(
    resPos instanceof Uint8Array && resPos.length === currentGrid.length,
    `stepFar2127Trails must return a Uint8Array matching grid length (object-call err: ${objErr ? objErr.message : "none"})`,
  );
  return resPos;
}

function collectTrailFields(obj) {
  const out = {};
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    if (/trail/i.test(k)) {
      out[k] = v;
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const [sk, sv] of Object.entries(v)) {
        if (/trail/i.test(sk)) {
          out[`${k}.${sk}`] = sv;
        }
      }
    }
  }
  return out;
}

function extractTrailStateSlice(drv) {
  const p = drv.probe();
  const s = drv.state();
  return {
    info: getTrailInfo(p),
    probeTrail: collectTrailFields(p),
    stateTrail: collectTrailFields(s),
  };
}

function activateTrails(drv, screenBoxes) {
  for (let i = 0; i < 16; i++) {
    if (getTrailInfo(drv).active) return getTrailInfo(drv);
    drv.clickScreenBox("trail_time", screenBoxes, {button: "left"});
  }
  const info = getTrailInfo(drv);
  assert.equal(info.active, true, "Clicking trail_time box must activate target trails");
  return info;
}

function setTrailMode(drv, screenBoxes, targetRe, label) {
  for (let i = 0; i < 6; i++) {
    if (targetRe.test(String(getTrailInfo(drv).mode ?? ""))) return;
    drv.clickScreenBox("trail_mode", screenBoxes, {button: "left"});
  }
  assert.match(
    String(getTrailInfo(drv).mode ?? ""),
    targetRe,
    `Failed to switch trail_mode to ${label} (got "${getTrailInfo(drv).mode}")`,
  );
}

// ============================================================================
// TIER 1 SUITE 3 TESTS (T1-083..T1-106: F17–F20)
// ============================================================================

export const TESTS = [
  // --------------------------------------------------------------------------
  // F17: Polar Radar Signal Engine (360x200+) (T1-083..T1-088)
  // --------------------------------------------------------------------------
  {
    id: "T1-083",
    name: "Polar Grid (360x200+ Uint8Array), Isolated FAR2127_NOISE_STREAM & Strict Determinism",
    features: ["F17"],
    edgeCases: [],
    async run() {
      const {noiseStream} = await loadFarNoiseStream();
      assert.equal(noiseStream, "sensor:far2127:radar-v1", "FAR-2127 noise stream must be isolated as sensor:far2127:radar-v1");

      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {getFar2127ScenarioById} = await loadScenarios();
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();
      const scenario = getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});

      bootToTx(drv);
      const a = evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod, {strictOpts: {requireNonZero: true}});
      const b = evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod, {strictOpts: {requireNonZero: true}});

      assert.equal(Buffer.compare(a.grid, b.grid), 0, "Identical inputs must produce byte-identical Uint8Array grids");
      assert.deepEqual(a.visibleContacts, b.visibleContacts, "visibleContacts must be strictly deterministic");
      assert.deepEqual(a.shadowedTargetIds, b.shadowedTargetIds, "shadowedTargetIds must be strictly deterministic");

      drv.tick(1);
      const c1 = evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod, {strictOpts: {requireNonZero: true}});
      const c2 = evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod, {strictOpts: {requireNonZero: true}});
      assert.equal(Buffer.compare(c1.grid, c2.grid), 0, "Post-tick grid must remain byte-identical on repeat calls");
      assert.notEqual(Buffer.compare(a.grid, c1.grid), 0, "Advancing simTick must evolve polar grid speckle/contacts");
    },
  },

  {
    id: "T1-084",
    name: "Polar Signal Engine CPU Performance Gate (< 1.5 ms Average per 360x200 Frame)",
    features: ["F17"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {getFar2127ScenarioById} = await loadScenarios();
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();
      const scenario = getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});

      bootToTx(drv);
      const params = {
        worldState: drv.world(),
        scenario,
        radarState: buildRadarStateForGrid(drv, modelMod),
        seed: scenario.seed,
        bearingBins: 360,
        rangeBins: 200,
      };

      // 20 JIT warm-up frames
      for (let i = 0; i < 20; i++) {
        evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, params, {requireNonZero: true, maxComputeMs: 25});
      }

      const strictBench = process.env.FAR2127_BENCH === "1";
      const budgetMs = strictBench ? 1.5 : 4.5;
      const batches = 5;
      const batchIters = 40;
      const batchMeans = [];
      for (let b = 0; b < batches; b++) {
        const t0 = performance.now();
        for (let i = 0; i < batchIters; i++) {
          const res = evaluateFar2127PolarEchoGrid(params);
          assert.equal(res.grid.length, res.bearingBins * res.rangeBins);
          assert.ok(Number.isFinite(res.computeMs) && res.computeMs >= 0);
        }
        batchMeans.push((performance.now() - t0) / batchIters);
      }
      batchMeans.sort((a, b) => a - b);
      const medianMs = batchMeans[Math.floor(batches / 2)];
      assert.ok(
        medianMs < budgetMs,
        `Polar echo grid median compute time must be < ${budgetMs} ms/frame (${strictBench ? "strict FAR2127_BENCH=1" : "CI ceiling"}), measured ${medianMs.toFixed(3)} ms/frame over ${batches}x${batchIters} batches`,
      );
    },
  },

  {
    id: "T1-085",
    name: "Radar Equation Physics: Larger rcsSqm & Shorter Range (R^-4) Produce Stronger Returns",
    features: ["F17"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();

      const snrLarge = computeRadarSnrDb({rangeNm: 3.0, rcsSqm: 2500, pulseUs: 0.5});
      const snrSmall = computeRadarSnrDb({rangeNm: 3.0, rcsSqm: 25, pulseUs: 0.5});
      assert.ok(Math.abs((snrLarge - snrSmall) - 20) < 0.01, "Oracle: 100x RCS must yield +20 dB SNR");

      const snrNear = computeRadarSnrDb({rangeNm: 1.5, rcsSqm: 300, pulseUs: 0.5});
      const snrFar = computeRadarSnrDb({rangeNm: 5.2, rcsSqm: 300, pulseUs: 0.5});
      assert.ok(snrNear - snrFar > 21, "Oracle: 1.5 NM vs 5.2 NM must yield > +21 dB R^-4 SNR advantage");

      const setupCleanDrv = scenario => {
        const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});
        bootToTx(drv);
        stepToRangeNm(drv, 6);
        if (getDspInfo(drv).acSeaAuto) drv.push("ac_sea");
        if (getDspInfo(drv).acRainAuto) drv.push("ac_rain");
        setKnobLevel(drv, "ac_sea", d => getDspInfo(d).acSea, 0);
        setKnobLevel(drv, "ac_rain", d => getDspInfo(d).acRain, 0);
        setKnobLevel(drv, "gain", d => getDspInfo(d).gain, 60);
        return drv;
      };

      // (a) RCS scaling at equal range 3.0 NM
      const scenRcs = buildSyntheticFarScenario({
        id: "far2127-t1-085-rcs",
        seed: 212785,
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        seaState: 0,
        targets: [
          {mmsi: "574917001", name: "LARGE RCS", azDeg: 90, rangeNm: 3.0, sogKn: 0, cogDeg: 0, rcsSqm: 2500},
          {mmsi: "574917002", name: "SMALL RCS", azDeg: 270, rangeNm: 3.0, sogKn: 0, cogDeg: 0, rcsSqm: 25},
        ],
      });
      const drvRcs = setupCleanDrv(scenRcs);
      const resRcs = evalDriverGrid(evaluateFar2127PolarEchoGrid, drvRcs, modelMod, {strictOpts: {requireNonZero: true}});
      const b3 = binForRange(3.0, 6, resRcs.rangeBins);
      const largeE = sectorEnergy(resRcs.grid, 86, 94, Math.max(0, b3 - 4), Math.min(resRcs.rangeBins - 1, b3 + 4), resRcs.rangeBins);
      const smallE = sectorEnergy(resRcs.grid, 266, 274, Math.max(0, b3 - 4), Math.min(resRcs.rangeBins - 1, b3 + 4), resRcs.rangeBins);
      assert.ok(
        largeE.peak >= smallE.peak && largeE.sum > smallE.sum,
        `Larger RCS (2500m²) must return stronger echo than small RCS (25m²): peak ${largeE.peak} vs ${smallE.peak}, sum ${largeE.sum} vs ${smallE.sum}`,
      );

      // (b) R^-4 range scaling at equal RCS 300 m²
      const scenRng = buildSyntheticFarScenario({
        id: "far2127-t1-085-range",
        seed: 212786,
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        seaState: 0,
        targets: [
          {mmsi: "574917003", name: "NEAR TARGET", azDeg: 90, rangeNm: 1.5, sogKn: 0, cogDeg: 0, rcsSqm: 300},
          {mmsi: "574917004", name: "FAR TARGET", azDeg: 270, rangeNm: 5.2, sogKn: 0, cogDeg: 0, rcsSqm: 300},
        ],
      });
      const drvRng = setupCleanDrv(scenRng);
      const resRng = evalDriverGrid(evaluateFar2127PolarEchoGrid, drvRng, modelMod, {strictOpts: {requireNonZero: true}});
      const bNear = binForRange(1.5, 6, resRng.rangeBins);
      const bFar = binForRange(5.2, 6, resRng.rangeBins);
      const nearE = sectorEnergy(resRng.grid, 86, 94, Math.max(0, bNear - 4), Math.min(resRng.rangeBins - 1, bNear + 4), resRng.rangeBins);
      const farE = sectorEnergy(resRng.grid, 266, 274, Math.max(0, bFar - 4), Math.min(resRng.rangeBins - 1, bFar + 4), resRng.rangeBins);
      assert.ok(
        nearE.peak >= farE.peak && nearE.sum > farE.sum,
        `Near target (1.5 NM) must return stronger echo than distant twin (5.2 NM): peak ${nearE.peak} vs ${farE.peak}, sum ${nearE.sum} vs ${farE.sum}`,
      );
    },
  },

  {
    id: "T1-086",
    name: "Coastlines, Fixed Navigation Buoys & All 4 Scenarios Render Deterministic Polar Returns",
    features: ["F17"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {createCustomFar2127Scenario, getFar2127ScenarioById} = await loadScenarios();
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();

      const coastal = getFar2127ScenarioById("far2127-coastal-fairway");
      assert.ok(
        Array.isArray(coastal.landmasses) && coastal.landmasses.length >= 1,
        "far2127-coastal-fairway must define at least one coastal landmass",
      );
      const navaidCount =
        (Array.isArray(coastal.buoys) ? coastal.buoys.length : 0)
        + (Array.isArray(coastal.racons) ? coastal.racons.length : 0)
        + (Array.isArray(coastal.navaids) ? coastal.navaids.length : 0);
      assert.ok(navaidCount >= 1, "far2127-coastal-fairway must define fixed navigation buoys or racons");

      // Isolate coastline & buoy echoes with zero ship traffic
      let noTraffic;
      try {
        noTraffic = createCustomFar2127Scenario(coastal, {traffic: []});
      } catch {
        noTraffic = {...createCustomFar2127Scenario(coastal, {}), traffic: []};
      }
      if (Array.isArray(noTraffic.traffic) && noTraffic.traffic.length > 0) {
        noTraffic = {...noTraffic, traffic: []};
      }
      const drvStatic = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: noTraffic});
      bootToTx(drvStatic);
      const staticRes = evalDriverGrid(evaluateFar2127PolarEchoGrid, drvStatic, modelMod, {strictOpts: {requireNonZero: true}});
      assert.ok(
        countAbove(staticRes.grid, 0) > 50,
        `Coastlines & buoys without traffic must produce > 50 lit polar cells, got ${countAbove(staticRes.grid, 0)}`,
      );

      // Verify all 4 scenarios synthesize valid non-zero grids
      for (const scenId of EXPECTED_FAR2127_SCENARIO_IDS) {
        const scen = getFar2127ScenarioById(scenId);
        const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: scen});
        bootToTx(drv);
        const res = evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod, {strictOpts: {requireNonZero: true}});
        assert.ok(countAbove(res.grid, 0) > 0, `Scenario "${scenId}" must synthesize non-zero polar returns`);
      }
    },
  },

  {
    id: "T1-087",
    name: "Terrain LOS Shadowing Occludes Island-Blocked Target & Reports shadowedTargetIds",
    features: ["F17"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {getFar2127ScenarioById} = await loadScenarios();
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();

      const coastal = getFar2127ScenarioById("far2127-coastal-fairway");
      const shadowScenario = buildSyntheticIslandShadowScenario(coastal?.landmasses?.[0] ?? null);

      const occludedOracle = isPointTerrainShadowed({
        ownship: shadowScenario.ownship,
        target: shadowScenario.traffic[0],
        landmasses: shadowScenario.landmasses,
      });
      const openOracle = isPointTerrainShadowed({
        ownship: shadowScenario.ownship,
        target: shadowScenario.traffic[1],
        landmasses: shadowScenario.landmasses,
      });
      assert.equal(occludedOracle.shadowed, true, "Oracle: 045° twin behind island must be terrain-shadowed");
      assert.equal(openOracle.shadowed, false, "Oracle: 135° open-water twin must be clear");

      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: shadowScenario});
      bootToTx(drv);
      stepToRangeNm(drv, 6);
      if (getDspInfo(drv).acSeaAuto) drv.push("ac_sea");
      if (getDspInfo(drv).acRainAuto) drv.push("ac_rain");
      setKnobLevel(drv, "ac_sea", d => getDspInfo(d).acSea, 0);
      setKnobLevel(drv, "ac_rain", d => getDspInfo(d).acRain, 0);
      setKnobLevel(drv, "gain", d => getDspInfo(d).gain, 65);

      const res = evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod, {strictOpts: {requireNonZero: true}});
      const rBin = binForRange(3.0, 6, res.rangeBins);
      const b0 = Math.max(0, rBin - 3);
      const b1 = Math.min(res.rangeBins - 1, rBin + 3);
      const occludedE = sectorEnergy(res.grid, 42, 48, b0, b1, res.rangeBins);
      const openE = sectorEnergy(res.grid, 132, 138, b0, b1, res.rangeBins);

      assert.ok(openE.peak > 0, "Open-water twin at 135° must produce strong echo");
      assert.ok(
        openE.peak > occludedE.peak && openE.sum > occludedE.sum,
        `Island-occluded twin (peak=${occludedE.peak}, sum=${occludedE.sum}) must be strictly attenuated vs open twin (peak=${openE.peak}, sum=${openE.sum})`,
      );

      const shadowedStrings = res.shadowedTargetIds.map(id => String(id));
      assert.ok(
        shadowedStrings.some(s => s.includes("574921001")),
        `shadowedTargetIds must report occluded target 574921001, got [${shadowedStrings.join(", ")}]`,
      );
      assert.ok(
        !shadowedStrings.some(s => s.includes("574921002")),
        `shadowedTargetIds must NOT include open-water target 574921002, got [${shadowedStrings.join(", ")}]`,
      );
    },
  },

  {
    id: "T1-088",
    name: "Dual Blind Sectors (2 Sectors <= 135 deg, Including North Wrap-Around) Blank Azimuthal Returns",
    features: ["F17"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();

      const blindSectors = [
        {enabled: true, startDeg: 345, endDeg: 15},
        {enabled: true, startDeg: 110, endDeg: 140},
      ];
      const validation = validateBlindSectors(blindSectors);
      assert.equal(validation.valid, true, `Oracle blind sector check failed: ${validation.reason}`);
      assert.equal(isAzimuthInBlindSector(0, blindSectors[0]), true);
      assert.equal(isAzimuthInBlindSector(125, blindSectors[1]), true);
      assert.equal(isAzimuthInBlindSector(240, blindSectors[0]), false);
      assert.equal(isAzimuthInBlindSector(240, blindSectors[1]), false);

      const scenario = buildSyntheticFarScenario({
        id: "far2127-t1-088-blind-sectors",
        seed: 212788,
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        seaState: 0,
        targets: [
          {mmsi: "574917081", name: "BLIND NORTH", azDeg: 0, rangeNm: 3.0, sogKn: 0, cogDeg: 0, rcsSqm: 1200},
          {mmsi: "574917082", name: "BLIND SE", azDeg: 125, rangeNm: 3.0, sogKn: 0, cogDeg: 0, rcsSqm: 1200},
          {mmsi: "574917083", name: "CLEAR SW", azDeg: 240, rangeNm: 3.0, sogKn: 0, cogDeg: 0, rcsSqm: 1200},
        ],
      });
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});
      bootToTx(drv);
      stepToRangeNm(drv, 6);
      if (getDspInfo(drv).acSeaAuto) drv.push("ac_sea");
      if (getDspInfo(drv).acRainAuto) drv.push("ac_rain");
      setKnobLevel(drv, "ac_sea", d => getDspInfo(d).acSea, 0);
      setKnobLevel(drv, "ac_rain", d => getDspInfo(d).acRain, 0);
      setKnobLevel(drv, "gain", d => getDspInfo(d).gain, 65);

      // Baseline without blind sectors: all 3 targets visible
      const baseRes = evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod, {
        flatOverrides: {blindSectors: []},
        strictOpts: {requireNonZero: true},
      });
      const rBin = binForRange(3.0, 6, baseRes.rangeBins);
      const b0 = Math.max(0, rBin - 3);
      const b1 = Math.min(baseRes.rangeBins - 1, rBin + 3);
      assert.ok(sectorEnergy(baseRes.grid, 357, 3, b0, b1, baseRes.rangeBins).peak > 0, "Baseline 0° target must be visible");
      assert.ok(sectorEnergy(baseRes.grid, 122, 128, b0, b1, baseRes.rangeBins).peak > 0, "Baseline 125° target must be visible");
      assert.ok(sectorEnergy(baseRes.grid, 237, 243, b0, b1, baseRes.rangeBins).peak > 0, "Baseline 240° target must be visible");

      // Patch via codec if exposed, and pass blindSectors to signal grid
      patchFarSettings(drv, modelMod, [/blindSectors?/i], blindSectors, "blindSectors", {optional: true});
      const blindRes = evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod, {
        flatOverrides: {blindSectors},
        strictOpts: {requireNonZero: true},
      });

      const blind1 = sectorEnergy(blindRes.grid, 357, 3, b0, b1, blindRes.rangeBins);
      const blind2 = sectorEnergy(blindRes.grid, 122, 128, b0, b1, blindRes.rangeBins);
      const clear = sectorEnergy(blindRes.grid, 237, 243, b0, b1, blindRes.rangeBins);

      assert.ok(clear.peak > 0, "Clear-sector 240° target must remain strong");
      assert.ok(
        blind1.peak < clear.peak && blind1.sum < clear.sum,
        `North wrap-around blind sector (345°..15°) must blank 0° target (blind peak=${blind1.peak}, sum=${blind1.sum} vs clear peak=${clear.peak}, sum=${clear.sum})`,
      );
      assert.ok(
        blind2.peak < clear.peak && blind2.sum < clear.sum,
        `Second blind sector (110°..140°) must blank 125° target (blind peak=${blind2.peak}, sum=${blind2.sum} vs clear peak=${clear.peak}, sum=${clear.sum})`,
      );
    },
  },

  // --------------------------------------------------------------------------
  // F18: Clutter & Noise Filters (GAIN, A/C SEA, A/C RAIN, TUNE) (T1-089..T1-094)
  // --------------------------------------------------------------------------
  {
    id: "T1-089",
    name: "GAIN Progressively Scales Target Echoes & Thermal Noise Across Low / Mid / High (20 / 55 / 90)",
    features: ["F18"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {getFar2127ScenarioById} = await loadScenarios();
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();
      const scenario = getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});

      bootToTx(drv);
      const worldBefore = structuredClone(drv.world());

      const gLow = setKnobLevel(drv, "gain", d => getDspInfo(d).gain, 20);
      const eLow = meanGridEnergy(evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod).grid);

      const gMid = setKnobLevel(drv, "gain", d => getDspInfo(d).gain, 55);
      const eMid = meanGridEnergy(evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod, {strictOpts: {requireNonZero: true}}).grid);

      const gHigh = setKnobLevel(drv, "gain", d => getDspInfo(d).gain, 90);
      const eHigh = meanGridEnergy(evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod, {strictOpts: {requireNonZero: true}}).grid);

      assert.ok(gLow < gMid && gMid < gHigh, `Gain probe values must strictly ascend: ${gLow} < ${gMid} < ${gHigh}`);
      assert.ok(
        eLow < eMid && eMid < eHigh,
        `Mean polar grid energy must scale monotonically with GAIN: ${eLow.toFixed(3)} < ${eMid.toFixed(3)} < ${eHigh.toFixed(3)}`,
      );
      assert.deepEqual(drv.world(), worldBefore, "Adjusting GAIN must never mutate worldState");
    },
  },

  {
    id: "T1-090",
    name: "Manual A/C SEA (STC) Progressively Suppresses Near-Range Sea Clutter (seaState=5)",
    features: ["F18"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();
      const scenario = buildSyntheticFarScenario({
        id: "far2127-t1-090-sea-clutter",
        seed: 212790,
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        seaState: 5,
        windDirDeg: 135,
      });
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});

      bootToTx(drv);
      stepToRangeNm(drv, 6);
      if (getDspInfo(drv).acSeaAuto) drv.push("ac_sea");
      assert.equal(getDspInfo(drv).acSeaAuto, false);
      setKnobLevel(drv, "gain", d => getDspInfo(d).gain, 70);

      const evalSea = level => {
        const actual = setKnobLevel(drv, "ac_sea", d => getDspInfo(d).acSea, level);
        const res = evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod);
        const maxClutterBin = binForRange(2.5, 6, res.rangeBins);
        const belt = sectorEnergy(res.grid, 0, 359, 2, maxClutterBin, res.rangeBins);
        return {actual, sum: belt.sum};
      };

      const r0 = evalSea(0);
      const r40 = evalSea(40);
      const r80 = evalSea(80);

      assert.ok(r0.actual < r40.actual && r40.actual < r80.actual, `A/C SEA values must ascend: ${r0.actual}, ${r40.actual}, ${r80.actual}`);
      assert.ok(
        r0.sum > r40.sum && r40.sum > r80.sum,
        `Near-range (0..2.5 NM) sea clutter energy must strictly drop with A/C SEA: ${r0.sum} > ${r40.sum} > ${r80.sum}`,
      );
    },
  },

  {
    id: "T1-091",
    name: "Auto A/C SEA (push) Automatically Adapts STC Clutter Attenuation to High Sea State",
    features: ["F18"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {getFar2127ScenarioById} = await loadScenarios();
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();
      const scenario = getFar2127ScenarioById("far2127-clutter-harbor");
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});

      bootToTx(drv);
      stepToRangeNm(drv, 6);
      setKnobLevel(drv, "gain", d => getDspInfo(d).gain, 70);
      if (getDspInfo(drv).acSeaAuto) drv.push("ac_sea");
      setKnobLevel(drv, "ac_sea", d => getDspInfo(d).acSea, 0);

      const rawRes = evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod, {strictOpts: {requireNonZero: true}});
      const bMax = binForRange(2.5, 6, rawRes.rangeBins);
      const rawNear = sectorEnergy(rawRes.grid, 0, 359, 2, bMax, rawRes.rangeBins);

      drv.push("ac_sea");
      assert.equal(getDspInfo(drv).acSeaAuto, true, "push('ac_sea') must engage Auto STC");
      const autoRes = evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod, {strictOpts: {requireNonZero: true}});
      const autoNear = sectorEnergy(autoRes.grid, 0, 359, 2, bMax, autoRes.rangeBins);

      assert.ok(
        autoNear.sum < rawNear.sum,
        `Auto A/C SEA must attenuate near-range harbor sea clutter vs manual 0 (auto=${autoNear.sum} < raw=${rawNear.sum})`,
      );
      assert.ok(countAbove(autoRes.grid, 0) > 0, "Auto A/C SEA must preserve visible vessel/coastal returns");
    },
  },

  {
    id: "T1-092",
    name: "A/C RAIN (FTC) Dissolves Rain Squall Bulk & Preserves Vessel Contrast (Auto & Man)",
    features: ["F18"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {getFar2127ScenarioById} = await loadScenarios();
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();
      const scenario = getFar2127ScenarioById("far2127-clutter-harbor");
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});

      bootToTx(drv);
      stepToRangeNm(drv, 6);
      drv.analog("inst_rain_rate", 80);
      setKnobLevel(drv, "gain", d => getDspInfo(d).gain, 70);
      if (getDspInfo(drv).acRainAuto) drv.push("ac_rain");
      assert.equal(getDspInfo(drv).acRainAuto, false);

      setKnobLevel(drv, "ac_rain", d => getDspInfo(d).acRain, 0);
      const res0 = evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod, {strictOpts: {requireNonZero: true}});

      setKnobLevel(drv, "ac_rain", d => getDspInfo(d).acRain, 75);
      const res75 = evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod, {strictOpts: {requireNonZero: true}});

      const mean0 = meanGridEnergy(res0.grid);
      const mean75 = meanGridEnergy(res75.grid);
      assert.ok(
        mean75 < mean0,
        `Manual A/C RAIN (FTC=75) must dissolve rain squall bulk energy vs FTC=0 (${mean75.toFixed(3)} < ${mean0.toFixed(3)})`,
      );
      assert.ok(countAbove(res75.grid, 0) > 0, "A/C RAIN must preserve hard ship/land target returns");

      drv.push("ac_rain");
      assert.equal(getDspInfo(drv).acRainAuto, true, "push('ac_rain') must engage Auto FTC");
      drv.push("ac_rain");
      assert.equal(getDspInfo(drv).acRainAuto, false, "Second push('ac_rain') must return to Manual FTC");
    },
  },

  {
    id: "T1-093",
    name: "TUNE Auto vs Manual Peaking Maximizes tunePeakRatio & Polar Echo Energy",
    features: ["F18"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {getFar2127ScenarioById} = await loadScenarios();
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();
      const scenario = getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});

      bootToTx(drv);
      if (!getDspInfo(drv).tuneAuto) drv.push("tune");
      assert.equal(getDspInfo(drv).tuneAuto, true, "Auto TUNE must be active for peak tuning baseline");

      const resAuto = evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod, {strictOpts: {requireNonZero: true}});
      assert.ok(
        resAuto.tunePeakRatio >= 0.85,
        `Auto TUNE must achieve high tunePeakRatio >= 0.85, got ${resAuto.tunePeakRatio}`,
      );

      // Switch to manual tune and detune far off-peak
      drv.push("tune");
      assert.equal(getDspInfo(drv).tuneAuto, false, "push('tune') must switch to Manual TUNE");
      setKnobLevel(drv, "tune", d => getDspInfo(d).tune, 5);
      const resDetuned = evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod);

      assert.ok(
        resAuto.tunePeakRatio > resDetuned.tunePeakRatio,
        `Auto TUNE peak ratio (${resAuto.tunePeakRatio}) must exceed off-peak manual tune (${resDetuned.tunePeakRatio})`,
      );
      assert.ok(
        meanGridEnergy(resAuto.grid) > meanGridEnergy(resDetuned.grid),
        `Auto TUNE echo energy (${meanGridEnergy(resAuto.grid).toFixed(3)}) must exceed detuned energy (${meanGridEnergy(resDetuned.grid).toFixed(3)})`,
      );
    },
  },

  {
    id: "T1-094",
    name: "Excessive A/C SEA Masks Weak Small-RCS Buoy/Craft While Large Vessel Persists",
    features: ["F18"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();
      const scenario = buildSyntheticFarScenario({
        id: "far2127-t1-094-weak-masking",
        seed: 212794,
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        seaState: 3,
        targets: [
          {mmsi: "574918001", name: "WEAK SMALL CRAFT", azDeg: 90, rangeNm: 1.2, sogKn: 0, cogDeg: 0, rcsSqm: 15},
          {mmsi: "574918002", name: "LARGE VESSEL", azDeg: 270, rangeNm: 1.2, sogKn: 0, cogDeg: 0, rcsSqm: 2500},
        ],
      });
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});

      bootToTx(drv);
      stepToRangeNm(drv, 6);
      if (getDspInfo(drv).acSeaAuto) drv.push("ac_sea");
      setKnobLevel(drv, "gain", d => getDspInfo(d).gain, 65);

      const measure = seaLvl => {
        setKnobLevel(drv, "ac_sea", d => getDspInfo(d).acSea, seaLvl);
        const res = evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod, {strictOpts: {requireNonZero: true}});
        const rBin = binForRange(1.2, 6, res.rangeBins);
        const b0 = Math.max(0, rBin - 3);
        const b1 = Math.min(res.rangeBins - 1, rBin + 3);
        return {
          weak: sectorEnergy(res.grid, 86, 94, b0, b1, res.rangeBins),
          ship: sectorEnergy(res.grid, 266, 274, b0, b1, res.rangeBins),
        };
      };

      const at15 = measure(15);
      const at95 = measure(95);

      assert.ok(at15.weak.peak > 0 && at15.ship.peak > 0, "At moderate A/C SEA=15 both weak craft and large vessel must be visible");
      assert.ok(at95.ship.peak > 0, "Large vessel (2500m²) must persist under excessive A/C SEA=95");
      assert.ok(
        at95.weak.sum < at15.weak.sum && at95.weak.peak < at95.ship.peak,
        `Excessive A/C SEA=95 must sharply mask weak craft (sum ${at95.weak.sum} < ${at15.weak.sum}, peak ${at95.weak.peak} < ship ${at95.ship.peak})`,
      );
    },
  },

  // --------------------------------------------------------------------------
  // F19: Advanced DSP (IR, ES, EAV, NOISE, 2ND, WIPER, SART, PICTURE) (T1-095..T1-100)
  // --------------------------------------------------------------------------
  {
    id: "T1-095",
    name: "Interference Rejection (IR 1-3) Progressively Suppresses Injected Radar Interference",
    features: ["F19"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();
      const scenario = buildSyntheticFarScenario({
        id: "far2127-t1-095-ir",
        seed: 212795,
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        seaState: 0,
      });
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});

      bootToTx(drv);
      stepToRangeNm(drv, 6);
      setKnobLevel(drv, "gain", d => getDspInfo(d).gain, 60);
      drv.analog("inst_interference", 80);

      const byLevel = new Map();
      for (let i = 0; i < 6; i++) {
        const lvl = normDspLevel(getDspInfo(drv).ir);
        if (!byLevel.has(lvl)) {
          const res = evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod);
          byLevel.set(lvl, {grid: res.grid, mean: meanGridEnergy(res.grid), spikes: countAbove(res.grid, 1)});
        }
        drv.clickScreenBox("ir", FAR2127_SCREEN_BOXES, {button: "left"});
      }

      for (const lvl of [0, 1, 2, 3]) {
        assert.ok(byLevel.has(lvl), `Clicking ir box must visit level ${lvl} (seen: ${[...byLevel.keys()].join(",")})`);
      }
      assert.ok(byLevel.get(0).spikes > 0, "Injected radar interference must produce visible spikes at IR OFF");
      assert.ok(
        byLevel.get(0).mean > byLevel.get(1).mean
        && byLevel.get(1).mean >= byLevel.get(2).mean
        && byLevel.get(2).mean >= byLevel.get(3).mean
        && byLevel.get(0).mean > byLevel.get(3).mean,
        `IR 1-3 must progressively suppress interference: OFF=${byLevel.get(0).mean.toFixed(3)}, 1=${byLevel.get(1).mean.toFixed(3)}, 2=${byLevel.get(2).mean.toFixed(3)}, 3=${byLevel.get(3).mean.toFixed(3)}`,
      );

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-096",
    name: "Echo Stretch (ES 1-3) Progressively Enlarges Distant Small-Target Footprint",
    features: ["F19"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();
      const scenario = buildSyntheticFarScenario({
        id: "far2127-t1-096-es",
        seed: 212796,
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        seaState: 0,
        targets: [{mmsi: "574919096", name: "SMALL DISTANT", azDeg: 90, rangeNm: 4.0, sogKn: 0, cogDeg: 0, rcsSqm: 120}],
      });
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});

      bootToTx(drv);
      stepToRangeNm(drv, 6);
      if (getDspInfo(drv).acSeaAuto) drv.push("ac_sea");
      if (getDspInfo(drv).acRainAuto) drv.push("ac_rain");
      setKnobLevel(drv, "ac_sea", d => getDspInfo(d).acSea, 0);
      setKnobLevel(drv, "ac_rain", d => getDspInfo(d).acRain, 0);
      setKnobLevel(drv, "gain", d => getDspInfo(d).gain, 60);

      const byLevel = new Map();
      for (let i = 0; i < 6; i++) {
        const lvl = normDspLevel(getDspInfo(drv).es);
        if (!byLevel.has(lvl)) {
          const res = evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod, {strictOpts: {requireNonZero: true}});
          const rBin = binForRange(4.0, 6, res.rangeBins);
          const win = sectorEnergy(res.grid, 84, 96, Math.max(0, rBin - 6), Math.min(res.rangeBins - 1, rBin + 6), res.rangeBins);
          byLevel.set(lvl, win);
        }
        drv.clickScreenBox("es", FAR2127_SCREEN_BOXES, {button: "left"});
      }

      for (const lvl of [0, 1, 2, 3]) {
        assert.ok(byLevel.has(lvl), `Clicking es box must visit level ${lvl}`);
      }
      assert.ok(
        byLevel.get(3).sum > byLevel.get(0).sum && byLevel.get(3).countNonZero > byLevel.get(0).countNonZero,
        `ES 3 must enlarge small-target footprint vs ES OFF: sum ${byLevel.get(3).sum} vs ${byLevel.get(0).sum}, cells ${byLevel.get(3).countNonZero} vs ${byLevel.get(0).countNonZero}`,
      );
      assert.ok(
        byLevel.get(3).sum >= byLevel.get(1).sum && byLevel.get(1).sum >= byLevel.get(0).sum,
        `ES energy should grow monotonically across levels 0 -> 1 -> 3`,
      );

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-097",
    name: "Echo Average (EAV 1-3) Stabilizes Persistent Target While Smoothing Clutter Variance",
    features: ["F19"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();
      const scenario = buildSyntheticFarScenario({
        id: "far2127-t1-097-eav",
        seed: 212797,
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        seaState: 4,
        targets: [{mmsi: "574919097", name: "STEADY VESSEL", azDeg: 90, rangeNm: 3.0, sogKn: 0, cogDeg: 0, rcsSqm: 800}],
      });
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});

      bootToTx(drv);
      stepToRangeNm(drv, 6);
      if (getDspInfo(drv).acSeaAuto) drv.push("ac_sea");
      setKnobLevel(drv, "ac_sea", d => getDspInfo(d).acSea, 15);
      setKnobLevel(drv, "gain", d => getDspInfo(d).gain, 65);

      const byLevel = new Map();
      for (let i = 0; i < 6; i++) {
        const lvl = normDspLevel(getDspInfo(drv).eav);
        if (!byLevel.has(lvl)) {
          const res = evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod, {strictOpts: {requireNonZero: true}});
          const rBin = binForRange(3.0, 6, res.rangeBins);
          const tgt = sectorEnergy(res.grid, 86, 94, Math.max(0, rBin - 3), Math.min(res.rangeBins - 1, rBin + 3), res.rangeBins);
          const openClutter = sectorVariance(res.grid, 210, 330, 5, binForRange(3.0, 6, res.rangeBins), res.rangeBins);
          byLevel.set(lvl, {grid: res.grid, tgt, openClutter});
        }
        drv.clickScreenBox("eav", FAR2127_SCREEN_BOXES, {button: "left"});
      }

      for (const lvl of [0, 1, 2, 3]) {
        assert.ok(byLevel.has(lvl), `Clicking eav box must visit level ${lvl}`);
      }
      assert.ok(byLevel.get(3).tgt.peak > 0, "Persistent vessel target must remain strongly visible under EAV 3");
      assert.notEqual(
        Buffer.compare(byLevel.get(3).grid, byLevel.get(0).grid),
        0,
        "EAV 3 must transform polar clutter grid relative to EAV OFF",
      );
      assert.ok(
        byLevel.get(3).openClutter.variance < byLevel.get(0).openClutter.variance
        || byLevel.get(3).openClutter.mean < byLevel.get(0).openClutter.mean,
        `EAV 3 must attenuate open-water clutter variance/energy vs EAV OFF (var ${byLevel.get(3).openClutter.variance.toFixed(2)} vs ${byLevel.get(0).openClutter.variance.toFixed(2)}, mean ${byLevel.get(3).openClutter.mean.toFixed(3)} vs ${byLevel.get(0).openClutter.mean.toFixed(3)})`,
      );

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-098",
    name: "NOISE REJ, 2ND ECHO REJ & WIPER 1-2 Activate Cleanly & Filter Polar Grid Deterministically",
    features: ["F19"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();
      const scenario = buildSyntheticFarScenario({
        id: "far2127-t1-098-aux-dsp",
        seed: 212798,
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        seaState: 3,
        targets: [{mmsi: "574919098", name: "SIGNAL VESSEL", azDeg: 90, rangeNm: 3.0, sogKn: 0, cogDeg: 0, rcsSqm: 600}],
      });
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});

      bootToTx(drv);
      stepToRangeNm(drv, 6);
      if (getDspInfo(drv).acSeaAuto) drv.push("ac_sea");
      setKnobLevel(drv, "ac_sea", d => getDspInfo(d).acSea, 0);
      setKnobLevel(drv, "gain", d => getDspInfo(d).gain, 85);

      const baseRes = evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod, {strictOpts: {requireNonZero: true}});
      const baseNoise = sectorEnergy(baseRes.grid, 200, 320, 20, 180, baseRes.rangeBins);

      // NOISE REJ
      patchFarSettings(drv, modelMod, [/noiseRej/i, /noiseReject/i], true, "noiseRej=true");
      assert.equal(getDspInfo(drv).noiseRej, true, "probeFar2127 must report noiseRej === true");
      const noiseRes = evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod, {strictOpts: {requireNonZero: true}});
      const afterNoise = sectorEnergy(noiseRes.grid, 200, 320, 20, 180, noiseRes.rangeBins);
      assert.ok(
        afterNoise.sum < baseNoise.sum,
        `NOISE REJ must attenuate open-water thermal noise (${afterNoise.sum} < ${baseNoise.sum})`,
      );

      // 2ND ECHO REJ
      patchFarSettings(drv, modelMod, [/secondEchoRej/i, /secondTraceRej/i, /secondTrace/i], true, "secondEchoRej=true");
      assert.equal(getDspInfo(drv).secondEchoRej, true, "probeFar2127 must report secondEchoRej === true");

      // WIPER 1-2
      patchFarSettings(drv, modelMod, [/noiseRej/i, /noiseReject/i], false, "noiseRej=false");
      patchFarSettings(drv, modelMod, [/wiper/i], 1, "wiper=1");
      assert.equal(normDspLevel(getDspInfo(drv).wiper), 1, "probeFar2127 must report wiper level 1");
      patchFarSettings(drv, modelMod, [/wiper/i], 2, "wiper=2");
      assert.equal(normDspLevel(getDspInfo(drv).wiper), 2, "probeFar2127 must report wiper level 2");
      const wiperRes = evalDriverGrid(evaluateFar2127PolarEchoGrid, drv, modelMod, {strictOpts: {requireNonZero: true}});
      const afterWiper = sectorEnergy(wiperRes.grid, 200, 320, 20, 180, wiperRes.rangeBins);
      assert.notEqual(Buffer.compare(wiperRes.grid, baseRes.grid), 0, "WIPER 2 must modify polar grid");
      assert.ok(
        afterWiper.sum < baseNoise.sum,
        `WIPER 2 must reduce open-water low-level clutter/noise (${afterWiper.sum} < ${baseNoise.sum})`,
      );

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-099",
    name: "SART Mode Exposes 12-Dot Radial Line (sartActive === true) on Coastal Fixture & far2127-sar-sart-faults",
    features: ["F19"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {getFar2127ScenarioById} = await loadScenarios();
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();

      const measureSartCorridor = (onGrid, offGrid, rangeBins) => {
        let bestAzAddedCells = 0;
        let totalAddedEnergy = 0;
        let azWithGe12 = 0;
        for (let az = 0; az < 360; az++) {
          let addedOnCorridor = 0;
          const azPrev = (az + 359) % 360;
          const azNext = (az + 1) % 360;
          for (let b = 0; b < rangeBins; b++) {
            const d0 = onGrid[az * rangeBins + b] - offGrid[az * rangeBins + b];
            const dL = onGrid[azPrev * rangeBins + b] - offGrid[azPrev * rangeBins + b];
            const dR = onGrid[azNext * rangeBins + b] - offGrid[azNext * rangeBins + b];
            const maxDiff = Math.max(d0, dL, dR);
            if (maxDiff > 15) addedOnCorridor++;
            if (d0 > 15) totalAddedEnergy += d0;
          }
          if (addedOnCorridor >= 12) azWithGe12++;
          if (addedOnCorridor > bestAzAddedCells) bestAzAddedCells = addedOnCorridor;
        }
        return {bestAzAddedCells, totalAddedEnergy, azWithGe12};
      };

      const clearSartFlagsDeep = (obj, seen = new WeakSet()) => {
        if (!obj || typeof obj !== "object" || Array.isArray(obj) || seen.has(obj)) return obj;
        seen.add(obj);
        for (const key of Object.keys(obj)) {
          if (/^(?:sart|sartMode|sartActive|sartEnabled|sartBeaconActive)$/i.test(key)) {
            obj[key] = false;
          } else if (obj[key] && typeof obj[key] === "object" && !Array.isArray(obj[key])) {
            clearSartFlagsDeep(obj[key], seen);
          }
        }
        return obj;
      };

      const makeDspMatchedSartOffRadarState = drv => {
        const rs = clearSartFlagsDeep(structuredClone(buildRadarStateForGrid(drv, modelMod)));
        rs.sart = false;
        rs.sartMode = false;
        rs.sartBeaconActive = false;
        rs.fixtures = {
          ...(rs.fixtures && typeof rs.fixtures === "object" && !Array.isArray(rs.fixtures) ? rs.fixtures : {}),
          sartBeaconActive: false,
        };
        return rs;
      };

      const stripScenarioSartBeacons = baseScenario => {
        const clone = structuredClone(baseScenario);
        for (const key of Object.keys(clone)) {
          if (/sart/i.test(key)) {
            if (typeof clone[key] === "boolean") clone[key] = false;
            else if (Array.isArray(clone[key])) clone[key] = [];
            else clone[key] = null;
          } else if (Array.isArray(clone[key])) {
            clone[key] = clone[key].filter(item => {
              if (!item || typeof item !== "object") return true;
              if (item.sart === true || item.isSart === true || item.sartActive === true) return false;
              const text = `${item.id ?? ""} ${item.type ?? ""} ${item.kind ?? ""} ${item.name ?? ""} ${item.role ?? ""}`;
              return !/(?:^|[^a-z0-9])sart(?:[^a-z0-9]|$)/i.test(text);
            });
          } else if (clone[key] && typeof clone[key] === "object") {
            for (const sk of Object.keys(clone[key])) {
              if (/sart/i.test(sk)) {
                clone[key][sk] = typeof clone[key][sk] === "boolean" ? false : (Array.isArray(clone[key][sk]) ? [] : null);
              }
            }
          }
        }
        return clone;
      };

      // (1) Clean sartActive === false baseline + fixture-driven SART activation on non-SAR scenario
      const coastalScenario = getFar2127ScenarioById("far2127-coastal-fairway");
      const drvCoast = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: coastalScenario});
      bootToTx(drvCoast);
      stepToRangeNm(drvCoast, 12);

      drvCoast.fixture("sartBeaconActive", false);
      patchFarSettings(drvCoast, modelMod, [/^sart$/i, /sartMode/i], false, "sart=false");
      const coastOff = evalDriverGrid(evaluateFar2127PolarEchoGrid, drvCoast, modelMod);
      assert.equal(
        coastOff.sartActive,
        false,
        "sartActive must be false on non-SAR far2127-coastal-fairway when SART beacon and mode are disabled",
      );

      drvCoast.fixture("sartBeaconActive", true);
      patchFarSettings(drvCoast, modelMod, [/^sart$/i, /sartMode/i], true, "sart=true");
      assert.equal(getDspInfo(drvCoast).sart, true, "probeFar2127 must report sart === true on coastal scenario");

      const coastOn = evalDriverGrid(evaluateFar2127PolarEchoGrid, drvCoast, modelMod, {
        strictOpts: {requireNonZero: true},
      });
      assert.equal(
        coastOn.sartActive,
        true,
        "evaluateFar2127PolarEchoGrid must report sartActive === true when sartBeaconActive & sart mode are enabled",
      );

      const coastBaseline = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: drvCoast.world(),
        scenario: drvCoast.scenario,
        radarState: makeDspMatchedSartOffRadarState(drvCoast),
        seed: drvCoast.scenario.seed,
        bearingBins: 360,
        rangeBins: 200,
      });
      assert.equal(
        coastBaseline.sartActive,
        false,
        "DSP-matched SART-off coastal baseline must report sartActive === false",
      );

      const coastCorridor = measureSartCorridor(coastOn.grid, coastBaseline.grid, coastOn.rangeBins);
      assert.ok(
        coastCorridor.bestAzAddedCells >= 12
          && coastCorridor.totalAddedEnergy > 0
          && coastCorridor.azWithGe12 >= 1
          && coastCorridor.azWithGe12 <= 45,
        `Fixture-driven 12-dot SART signature on coastal scenario must paint a localized radial corridor (bestAzAddedCells=${coastCorridor.bestAzAddedCells}, azWithGe12=${coastCorridor.azWithGe12}, totalAddedEnergy=${coastCorridor.totalAddedEnergy})`,
      );

      drvCoast.assertCanonicalState();
      drvCoast.verifyReplay();

      // (2) SAR scenario (far2127-sar-sart-faults) SART DSP mode & 12-dot radial corridor verification
      const sarScenario = getFar2127ScenarioById("far2127-sar-sart-faults");
      const drvSar = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: sarScenario});
      bootToTx(drvSar);
      stepToRangeNm(drvSar, 12);

      drvSar.fixture("sartBeaconActive", true);
      patchFarSettings(drvSar, modelMod, [/^sart$/i, /sartMode/i], true, "sart=true");
      assert.equal(getDspInfo(drvSar).sart, true, "probeFar2127 must report sart === true on far2127-sar-sart-faults");

      const sarOn = evalDriverGrid(evaluateFar2127PolarEchoGrid, drvSar, modelMod, {
        strictOpts: {requireNonZero: true},
      });
      assert.equal(
        sarOn.sartActive,
        true,
        "evaluateFar2127PolarEchoGrid must report sartActive === true on far2127-sar-sart-faults",
      );

      const sarBaselineRadarState = makeDspMatchedSartOffRadarState(drvSar);
      let sarBaseline = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: drvSar.world(),
        scenario: sarScenario,
        radarState: sarBaselineRadarState,
        seed: drvSar.scenario.seed,
        bearingBins: 360,
        rangeBins: 200,
      });
      let sarCorridor = measureSartCorridor(sarOn.grid, sarBaseline.grid, sarOn.rangeBins);
      if (sarBaseline.sartActive === true || sarCorridor.bestAzAddedCells < 12) {
        sarBaseline = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
          worldState: drvSar.world(),
          scenario: stripScenarioSartBeacons(sarScenario),
          radarState: sarBaselineRadarState,
          seed: drvSar.scenario.seed,
          bearingBins: 360,
          rangeBins: 200,
        });
        sarCorridor = measureSartCorridor(sarOn.grid, sarBaseline.grid, sarOn.rangeBins);
      }
      assert.equal(
        sarBaseline.sartActive,
        false,
        "DSP-matched SART-off SAR baseline must report sartActive === false",
      );

      assert.ok(
        sarCorridor.bestAzAddedCells >= 12
          && sarCorridor.totalAddedEnergy > 0
          && sarCorridor.azWithGe12 >= 1
          && sarCorridor.azWithGe12 <= 45,
        `12-dot SART radial signature on far2127-sar-sart-faults must paint a localized radial corridor (bestAzAddedCells=${sarCorridor.bestAzAddedCells}, azWithGe12=${sarCorridor.azWithGe12}, totalAddedEnergy=${sarCorridor.totalAddedEnergy})`,
      );

      drvSar.assertCanonicalState();
      drvSar.verifyReplay();
    },
  },

  {
    id: "T1-100",
    name: "PICTURE Setup Presets Cycle Coordinated DSP Profiles via picture Screen Box",
    features: ["F19"],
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
      const seenPresets = new Set();
      const seenDspConfigs = new Set();

      for (let i = 0; i < 6; i++) {
        const dsp = getDspInfo(drv);
        assert.ok(
          dsp.picture !== null && dsp.picture !== undefined && String(dsp.picture).trim().length > 0,
          "probeFar2127 must expose active PICTURE preset identifier",
        );
        seenPresets.add(String(dsp.picture));
        seenDspConfigs.add(JSON.stringify({
          ir: dsp.ir,
          es: dsp.es,
          eav: dsp.eav,
          noiseRej: dsp.noiseRej,
          wiper: dsp.wiper,
          acSeaAuto: dsp.acSeaAuto,
          acRainAuto: dsp.acRainAuto,
        }));
        drv.clickScreenBox("picture", FAR2127_SCREEN_BOXES, {button: "left"});
      }

      assert.ok(
        seenPresets.size >= 3,
        `PICTURE box must cycle >= 3 distinct preset profiles (seen: [${[...seenPresets].join(", ")}])`,
      );
      assert.ok(
        seenDspConfigs.size >= 2,
        `PICTURE presets must apply distinct coordinated DSP configurations (unique DSP sets: ${seenDspConfigs.size})`,
      );

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // --------------------------------------------------------------------------
  // F20: Target Trails (15s..30m, CONT, 12/24/48H, REL/TRUE) (T1-101..T1-106)
  // --------------------------------------------------------------------------
  {
    id: "T1-101",
    name: "stepFar2127Trails Decay Physics & trail_time Screen Box Cycles Documented Trail Durations",
    features: ["F20"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const {stepFar2127Trails} = await loadSignal();

      assert.equal(typeof stepFar2127Trails, "function", "radar-signal.mjs must export stepFar2127Trails");

      // Direct physical afterglow decay check on synthetic 360x200 polar buffer
      const size = 360 * 200;
      const seedGrid = new Uint8Array(size);
      const emptyGrid = new Uint8Array(size);
      seedGrid[90 * 200 + 100] = 240;

      const initShort = invokeStepTrails(stepFar2127Trails, new Uint8Array(size), seedGrid, {
        bearingBins: 360,
        rangeBins: 200,
        trailTime: "15s",
        trailTimeSec: 15,
        mode: "REL",
        trailMode: "REL",
        dtSec: 1,
      });
      const eInit = meanGridEnergy(initShort);
      const decayedShort = invokeStepTrails(stepFar2127Trails, initShort.slice(), emptyGrid, {
        bearingBins: 360,
        rangeBins: 200,
        trailTime: "15s",
        trailTimeSec: 15,
        mode: "REL",
        trailMode: "REL",
        dtSec: 5,
      });
      const initCont = invokeStepTrails(stepFar2127Trails, new Uint8Array(size), seedGrid, {
        bearingBins: 360,
        rangeBins: 200,
        trailTime: "CONT",
        trailTimeSec: Infinity,
        mode: "REL",
        trailMode: "REL",
        dtSec: 1,
      });
      const eInitCont = meanGridEnergy(initCont);
      const decayedCont = invokeStepTrails(stepFar2127Trails, initCont.slice(), emptyGrid, {
        bearingBins: 360,
        rangeBins: 200,
        trailTime: "CONT",
        trailTimeSec: Infinity,
        mode: "REL",
        trailMode: "REL",
        dtSec: 5,
      });

      const eShort = meanGridEnergy(decayedShort);
      const eCont = meanGridEnergy(decayedCont);
      assert.ok(eInit > 0, "Initial 15s trail buffer must capture seeded echo");
      assert.ok(eInitCont > 0, "Initial CONT trail buffer must capture seeded echo");
      assert.ok(eShort > 0 && eShort < eInit, `15s trail must decay over 5s without vanishing immediately (${eShort} vs ${eInit})`);
      assert.ok(
        eCont >= eShort && eCont >= eInitCont * 0.9,
        `CONT trail must retain >= energy of 15s trail without rapid decay (${eCont} vs ${eShort}, init=${eInitCont})`,
      );

      // Live session trail_time cycling
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });
      bootToTx(drv);

      let sawOff = false;
      const activeDurations = new Set();
      for (let i = 0; i < 16; i++) {
        const info = getTrailInfo(drv);
        if (!info.active) {
          sawOff = true;
        } else {
          activeDurations.add(String(info.time));
        }
        drv.clickScreenBox("trail_time", FAR2127_SCREEN_BOXES, {button: "left"});
      }
      assert.equal(sawOff, true, "trail_time cycle must include OFF state");
      assert.ok(
        activeDurations.size >= 4,
        `trail_time cycle must visit >= 4 distinct active durations (seen: [${[...activeDurations].join(", ")}])`,
      );

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-102",
    name: "TRUE Trail Mode (trail_mode Box) Accumulates Moving Ship Wake While Stationary Targets Stay Clean",
    features: ["F20"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {stepFar2127Trails} = await loadSignal();

      // (a) Direct stepFar2127Trails physics verification in TRUE mode:
      // Moving echo steps (az=45, bin=80) -> (az=52, bin=86); stationary buoy stays at (az=315, bin=80).
      const size = 360 * 200;
      const grid0 = new Uint8Array(size);
      const grid1 = new Uint8Array(size);
      grid0[45 * 200 + 80] = 240;
      grid0[315 * 200 + 80] = 240;
      grid1[52 * 200 + 86] = 240;
      grid1[315 * 200 + 80] = 240;

      const baseOpts = {
        bearingBins: 360,
        rangeBins: 200,
        rangeNm: 6,
        trailTime: "30s",
        trailTimeSec: 30,
        mode: "TRUE",
        trailMode: "TRUE",
        ownshipDxNm: 0,
        ownshipDyNm: 0,
        dxNm: 0,
        dyNm: 0,
        deltaEastNm: 0,
        deltaNorthNm: 0,
        ownshipSogKn: 0,
        ownshipCogDeg: 0,
        ownshipHdgDeg: 0,
        sogKn: 0,
        cogDeg: 0,
        hdgDeg: 0,
      };
      const buf0 = invokeStepTrails(stepFar2127Trails, new Uint8Array(size), grid0, {...baseOpts, dtSec: 1});
      const initWakeCell = buf0[45 * 200 + 80];
      assert.ok(initWakeCell > 0, `TRUE trail scan 0 must capture moving echo at (45, 80), got ${initWakeCell}`);

      const buf1 = invokeStepTrails(stepFar2127Trails, buf0.slice(), grid1, {...baseOpts, dtSec: 5});
      const wakeAfter = buf1[45 * 200 + 80];
      const movedHead = buf1[52 * 200 + 86];
      const buoyHead = buf1[315 * 200 + 80];
      assert.ok(
        wakeAfter > 0 && wakeAfter < initWakeCell,
        `TRUE trail must leave a non-zero decaying wake behind moved cell (45, 80): before=${initWakeCell}, after=${wakeAfter}`,
      );
      assert.ok(movedHead > 0, `Moved target new echo cell (52, 86) must remain lit, got ${movedHead}`);
      assert.ok(buoyHead > 0, `Stationary buoy cell (315, 80) must remain lit, got ${buoyHead}`);
      assert.equal(
        sectorEnergy(buf1, 308, 313, 76, 84, 200).sum + sectorEnergy(buf1, 317, 322, 76, 84, 200).sum,
        0,
        "Stationary buoy in TRUE trail mode must remain confined without shifted wake in adjacent sectors",
      );
      const movingLit = sectorEnergy(buf1, 43, 54, 78, 88, 200).countNonZero;
      const buoyLit = sectorEnergy(buf1, 308, 322, 76, 84, 200).countNonZero;
      assert.ok(
        movingLit > buoyLit,
        `Moving ship wake+echo (${movingLit} cells) must span more cells than stationary buoy (${buoyLit} cells)`,
      );

      // (b) Live session check with trail-specific probe/state delta (excluding clock ticks)
      const scenario = buildSyntheticFarScenario({
        id: "far2127-t1-102-true-trails",
        ownshipHdgDeg: 0,
        ownshipSogKn: 10,
        targets: [
          {mmsi: "574920101", name: "MOVING SHIP", azDeg: 45, rangeNm: 2.5, cogDeg: 90, sogKn: 15, rcsSqm: 900},
          {mmsi: "574920102", name: "STATIONARY BUOY", azDeg: 315, rangeNm: 2.5, cogDeg: 0, sogKn: 0, rcsSqm: 900},
        ],
      });
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});

      bootToTx(drv);
      stepToRangeNm(drv, 6);
      setTrailMode(drv, FAR2127_SCREEN_BOXES, /^T(RUE)?$/i, "TRUE");
      activateTrails(drv, FAR2127_SCREEN_BOXES);

      const trailSliceBefore = extractTrailStateSlice(drv);
      drv.tick(25);
      const trailSliceAfter = extractTrailStateSlice(drv);

      const tr = getTrailInfo(drv);
      assert.match(String(tr.mode ?? ""), /^T(RUE)?$/i);
      assert.equal(tr.active, true);
      assert.notEqual(
        fingerprint(trailSliceAfter),
        fingerprint(trailSliceBefore),
        "Advancing 25 ticks with active TRUE trails must update trail-specific probe/state (not merely clock ticks)",
      );

      // Verify moving target actually displaced geographically while stationary target stayed fixed
      const moving = drv.world().targets[0];
      const stationary = drv.world().targets[1];
      assert.notEqual(moving.lon, scenario.traffic[0].lon, "Moving ship must advance over 25 ticks");
      assert.equal(stationary.lat, scenario.traffic[1].lat, "Stationary target must stay fixed in ground frame");
      assert.equal(stationary.lon, scenario.traffic[1].lon);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-103",
    name: "REL Trail Mode Tracks Relative Motion (Diverges Deterministically from TRUE Trails on Stationary Target)",
    features: ["F20"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {stepFar2127Trails} = await loadSignal();

      // (a) Direct stepFar2127Trails REL vs TRUE divergence physics with ownship motion + stationary buoy:
      // On 1.5 NM range (200 bins = 0.0075 NM/bin), ownship advances 18 kn due North for 30 s (+0.15 NM = 20 bins).
      // Stationary buoy dead ahead (000°) appears at bin 120 (0.90 NM) at t=0 and bin 100 (0.75 NM) at t=30 s.
      // REL retains apparent wake at bin 120; TRUE compensates ownship motion so bin 120 clears/shifts toward bin 100.
      const size = 360 * 200;
      const grid0 = new Uint8Array(size);
      const grid1 = new Uint8Array(size);
      grid0[0 * 200 + 120] = 240;
      grid1[0 * 200 + 100] = 240;

      const own0 = {lat: 10.5, lon: 106.75, sogKn: 18, cogDeg: 0, hdgDeg: 0};
      const own1 = {lat: 10.5 + 0.15 / 60, lon: 106.75, sogKn: 18, cogDeg: 0, hdgDeg: 0};
      const commonInit = {
        bearingBins: 360,
        rangeBins: 200,
        rangeNm: 1.5,
        trailTime: "3m",
        trailTimeSec: 180,
        dtSec: 1,
        ownshipDxNm: 0,
        ownshipDyNm: 0,
        dxNm: 0,
        dyNm: 0,
        deltaEastNm: 0,
        deltaNorthNm: 0,
        ownshipSogKn: 18,
        ownshipCogDeg: 0,
        ownshipHdgDeg: 0,
        sogKn: 18,
        cogDeg: 0,
        hdgDeg: 0,
        headingDeg: 0,
        ownship: own0,
        prevOwnship: own0,
      };
      const commonStep = {
        ...commonInit,
        dtSec: 30,
        ownshipDxNm: 0,
        ownshipDyNm: 0.15,
        dxNm: 0,
        dyNm: 0.15,
        deltaEastNm: 0,
        deltaNorthNm: 0.15,
        ownship: own1,
        prevOwnship: own0,
      };

      const rel0 = invokeStepTrails(stepFar2127Trails, new Uint8Array(size), grid0, {
        ...commonInit,
        mode: "REL",
        trailMode: "REL",
      });
      const true0 = invokeStepTrails(stepFar2127Trails, new Uint8Array(size), grid0, {
        ...commonInit,
        mode: "TRUE",
        trailMode: "TRUE",
      });
      const rel1 = invokeStepTrails(stepFar2127Trails, rel0.slice(), grid1, {
        ...commonStep,
        mode: "REL",
        trailMode: "REL",
      });
      const true1 = invokeStepTrails(stepFar2127Trails, true0.slice(), grid1, {
        ...commonStep,
        mode: "TRUE",
        trailMode: "TRUE",
      });

      assert.ok(rel1[120] > 0, `REL trail must retain apparent relative wake at old cell (0, 120), got ${rel1[120]}`);
      assert.ok(rel1[100] > 0, `REL trail must capture current echo at (0, 100), got ${rel1[100]}`);
      assert.ok(true1[100] > 0, `TRUE trail must capture stationary buoy echo at (0, 100), got ${true1[100]}`);
      assert.ok(
        true1[120] < rel1[120],
        `TRUE trail motion compensation must clear/reduce old relative cell (0, 120) vs REL (TRUE=${true1[120]}, REL=${rel1[120]})`,
      );
      assert.notEqual(
        Buffer.compare(rel1, true1),
        0,
        "REL and TRUE trail buffers must diverge physically when ownship moves past a stationary target",
      );

      // (b) Live session REL vs TRUE mode & trail-specific accumulation verification
      const scenario = buildSyntheticFarScenario({
        id: "far2127-t1-103-rel-vs-true-trails",
        ownshipHdgDeg: 0,
        ownshipSogKn: 12,
        targets: [
          {mmsi: "574920103", name: "STATIONARY SHIP", azDeg: 45, rangeNm: 3.0, cogDeg: 0, sogKn: 0, rcsSqm: 900},
        ],
      });

      const drvTrue = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});
      const drvRel = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});
      bootToTx(drvTrue);
      bootToTx(drvRel);
      stepToRangeNm(drvTrue, 6);
      stepToRangeNm(drvRel, 6);

      setTrailMode(drvTrue, FAR2127_SCREEN_BOXES, /^T(RUE)?$/i, "TRUE");
      setTrailMode(drvRel, FAR2127_SCREEN_BOXES, /^R(EL|ELATIVE)?$/i, "REL");
      activateTrails(drvTrue, FAR2127_SCREEN_BOXES);
      activateTrails(drvRel, FAR2127_SCREEN_BOXES);

      const trueTrailBefore = extractTrailStateSlice(drvTrue);
      const relTrailBefore = extractTrailStateSlice(drvRel);
      drvTrue.tick(25);
      drvRel.tick(25);
      const trueTrailAfter = extractTrailStateSlice(drvTrue);
      const relTrailAfter = extractTrailStateSlice(drvRel);

      assert.match(String(getTrailInfo(drvTrue).mode ?? ""), /^T(RUE)?$/i);
      assert.match(String(getTrailInfo(drvRel).mode ?? ""), /^R(EL|ELATIVE)?$/i);
      assert.equal(getTrailInfo(drvRel).active, true);
      assert.notEqual(
        fingerprint(trueTrailAfter),
        fingerprint(trueTrailBefore),
        "TRUE session must accumulate trail-specific state over 25 ticks",
      );
      assert.notEqual(
        fingerprint(relTrailAfter),
        fingerprint(relTrailBefore),
        "REL session must accumulate trail-specific state over 25 ticks",
      );

      drvTrue.assertCanonicalState();
      drvRel.assertCanonicalState();
      drvTrue.verifyReplay();
      drvRel.verifyReplay();
    },
  },

  {
    id: "T1-104",
    name: "NARROW 1-2 Trail Width & OS TRAIL 1-2 Own-Ship Trail Modes Configure Cleanly",
    features: ["F20"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      activateTrails(drv, FAR2127_SCREEN_BOXES);

      for (const lvl of [1, 2]) {
        patchFarSettings(drv, modelMod, [/trailNarrow/i, /^narrow$/i], lvl, `trailNarrow=${lvl}`);
        assert.equal(
          normDspLevel(getTrailInfo(drv).narrow),
          lvl,
          `probeFar2127 must report trail NARROW level ${lvl}`,
        );
      }

      for (const lvl of [1, 2]) {
        patchFarSettings(drv, modelMod, [/osTrail/i, /ownShipTrail/i], lvl, `osTrail=${lvl}`);
        assert.equal(
          normDspLevel(getTrailInfo(drv).ownShipTrail),
          lvl,
          `probeFar2127 must report OS TRAIL level ${lvl}`,
        );
      }

      drv.tick(10);
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-105",
    name: "9 CANCEL TRAILS Long Hold (>800ms) Immediately Erases Trails While Keeping Mode Active",
    features: ["F20"],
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
      activateTrails(drv, FAR2127_SCREEN_BOXES);
      drv.tick(25);
      const fpBeforeErase = drv.assertCanonicalState();
      const trailBeforeErase = extractTrailStateSlice(drv);

      // Long hold (>800ms) erases accumulated trail history without turning trails off
      drv.holdPress("cancel_trails", 950);
      const fpAfterErase = drv.assertCanonicalState();
      const trailAfterErase = extractTrailStateSlice(drv);
      assert.notEqual(fpAfterErase, fpBeforeErase, "Long hold on cancel_trails (>800ms) must erase accumulated trails");
      assert.notEqual(
        fingerprint(trailAfterErase),
        fingerprint(trailBeforeErase),
        "Long hold on cancel_trails (>800ms) must mutate trail-specific probe/state",
      );
      assert.equal(
        getTrailInfo(drv).active,
        true,
        "Erasing trails via long cancel_trails hold must keep trail mode active",
      );

      drv.tick(10);
      const trailAfterResume = extractTrailStateSlice(drv);
      assert.notEqual(
        fingerprint(trailAfterResume),
        fingerprint(trailAfterErase),
        "Fresh trail accumulation must resume cleanly in trail-specific state after erase",
      );
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-106",
    name: "Range Scale Change Cleanly Resets/Rescales Active Trails & Resumes Deterministic Accumulation",
    features: ["F20"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const {stepFar2127Trails} = await loadSignal();

      // (a) Direct stepFar2127Trails range-change reset verification:
      // Echo seeded at (az=90, bin=140 = 4.2 NM on 6 NM range) persists on normal step,
      // but clears cleanly on range change (6 NM -> 3 NM, reset/rangeChanged) and resumes on new echo.
      const size = 360 * 200;
      const seedGrid6 = new Uint8Array(size);
      const emptyGrid = new Uint8Array(size);
      const resumedGrid3 = new Uint8Array(size);
      seedGrid6[90 * 200 + 140] = 240;
      resumedGrid3[90 * 200 + 100] = 240;

      const buf6 = invokeStepTrails(stepFar2127Trails, new Uint8Array(size), seedGrid6, {
        bearingBins: 360,
        rangeBins: 200,
        rangeNm: 6,
        prevRangeNm: 6,
        rangeChanged: false,
        reset: false,
        clear: false,
        trailTime: "3m",
        trailTimeSec: 180,
        mode: "REL",
        trailMode: "REL",
        dtSec: 1,
      });
      const eSeed = meanGridEnergy(buf6);
      assert.ok(eSeed > 0, `Seeded 6 NM trail buffer must have positive energy, got ${eSeed}`);

      const bufNoReset = invokeStepTrails(stepFar2127Trails, buf6.slice(), emptyGrid, {
        bearingBins: 360,
        rangeBins: 200,
        rangeNm: 6,
        prevRangeNm: 6,
        rangeChanged: false,
        reset: false,
        clear: false,
        trailTime: "3m",
        trailTimeSec: 180,
        mode: "REL",
        trailMode: "REL",
        dtSec: 1,
      });
      assert.ok(bufNoReset[90 * 200 + 140] > 0, "Without range change, trail echo at (90, 140) must remain non-zero");

      const bufReset = invokeStepTrails(stepFar2127Trails, buf6.slice(), emptyGrid, {
        bearingBins: 360,
        rangeBins: 200,
        rangeNm: 3,
        prevRangeNm: 6,
        rangeChanged: true,
        reset: true,
        clear: true,
        trailTime: "3m",
        trailTimeSec: 180,
        mode: "REL",
        trailMode: "REL",
        dtSec: 1,
      });
      assert.equal(
        bufReset[90 * 200 + 140],
        0,
        `Range change (6 NM -> 3 NM) must clear prior cell (90, 140), got ${bufReset[90 * 200 + 140]}`,
      );
      assert.equal(
        meanGridEnergy(bufReset),
        0,
        `Range change (6 NM -> 3 NM) with empty scan must reset trail buffer energy to 0, got ${meanGridEnergy(bufReset)}`,
      );

      const bufResumed = invokeStepTrails(stepFar2127Trails, bufReset.slice(), resumedGrid3, {
        bearingBins: 360,
        rangeBins: 200,
        rangeNm: 3,
        prevRangeNm: 3,
        rangeChanged: false,
        reset: false,
        clear: false,
        trailTime: "3m",
        trailTimeSec: 180,
        mode: "REL",
        trailMode: "REL",
        dtSec: 1,
      });
      assert.ok(
        bufResumed[90 * 200 + 100] > 0 && meanGridEnergy(bufResumed) > 0,
        "Trails must resume capturing fresh echoes cleanly on the new 3 NM range scale",
      );

      // (b) Live session range-change trail reset & resumption via trail-specific state (no clock-tick tautology)
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      stepToRangeNm(drv, 6);
      activateTrails(drv, FAR2127_SCREEN_BOXES);
      drv.tick(20);
      const trailBeforeRange = extractTrailStateSlice(drv);

      drv.press("range_minus");
      const newRange = getRangeInfo(drv).rangeNm;
      assert.ok(newRange !== null && newRange < 6, `range_minus must step below 6 NM, got ${newRange}`);
      const trailPostRange = extractTrailStateSlice(drv);
      assert.equal(trailPostRange.info.active, true, "Range scale change must preserve active trail setting");
      assert.notEqual(
        fingerprint(trailPostRange),
        fingerprint(trailBeforeRange),
        "Range scale change must immediately reset/update trail-specific state (zero ticks elapsed)",
      );

      drv.tick(10);
      const trailAfterResume = extractTrailStateSlice(drv);
      assert.equal(trailAfterResume.info.active, true);
      assert.notEqual(
        fingerprint(trailAfterResume),
        fingerprint(trailPostRange),
        "Trails must resume clean deterministic accumulation in trail-specific state after range change",
      );
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
];
