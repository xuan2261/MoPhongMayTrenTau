/**
 * FURUNO FAR-2127 Opaque-Box E2E Suite — Tier 4A (End-to-End Watchkeeping Workflows & Graded Lessons)
 * 4 Core Watchkeeping Scenarios, All 8 Graded Lessons (FAR2127-LEARN-01..08),
 * 3-Device Simultaneous Bridge Watchkeeping Drill (FCV-588 + MDC-2060 + FAR-2127),
 * and Full Lifecycle Audit (T4-001..T4-014, 14 tests).
 *
 * STRICT OPAQUE-BOX: ZERO top-level imports of src/devices/far2127/* or web/far2127/*.
 * All target modules load lazily inside async run() via helpers/module-loader.mjs.
 */
import assert from "node:assert/strict";
import {
  loadAdapter,
  loadArpaAis,
  loadLessons,
  loadModel,
  loadScenarios,
  loadSignal,
  loadSpec,
} from "./helpers/module-loader.mjs";
import {
  DEFAULT_BRIDGE_WORLD_SCENARIO,
  FCV588_ADAPTER,
  MDC2060_ADAPTER,
  asBool,
  assertCanonicalJsonValue,
  assertValidNmeaSentence,
  bridgeSessionHash,
  createBridgeReplay,
  createFarBridgeDriver,
  fingerprint,
  getAisInfo,
  getArpaInfo,
  getMenuInfo,
  getPowerMode,
  getRangeInfo,
  getRcuVariant,
  getTrialInfo,
  getWarmupRemaining,
  replayBridgeSession,
} from "./helpers/session-driver.mjs";
import {
  evalFar2127GridStrict,
  latLonToLocalNm,
  meanGridEnergy,
  normalizeDeg360,
  parseAndValidateFar2127Nmea,
} from "./helpers/signal-oracle.mjs";

export const TIER = 4;
export const SUITE = "tier4-watchkeeping-lessons-workflows";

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
    pmActive: asBool(p.pm31Active),
    pm31Active: asBool(p.pm31Active),
    pm31Mode: asBool(p.pm31Active) ? "ON" : "OFF",
    pmDegraded: asBool(p.pm31Degraded),
    fixtures: p.fixtures,
    ...overrides,
  };
}

function findMenuLocation(spec, key) {
  const tree = spec.FAR2127_MAIN_MENU_TREE;
  assert.ok(Array.isArray(tree), "spec.FAR2127_MAIN_MENU_TREE must be an Array");
  for (let g = 0; g < tree.length; g++) {
    const items = tree[g].items ?? [];
    const idx = items.findIndex(it => it && (it.key === key || it.settingKey === key || it.action === key));
    if (idx >= 0) return {groupDigit: g + 1, itemIdx: idx};
  }
  return null;
}

function setMenuSetting(drv, spec, model, settingKey, desiredValue, id = drv.targetId) {
  const loc = findMenuLocation(spec, settingKey);
  assert.ok(loc, `Menu item "${settingKey}" not found in FAR2127_MAIN_MENU_TREE`);
  const curVal = readDecodedSetting(drv, model, settingKey, id);
  const wantVal = adaptSettingValue(curVal, desiredValue);
  if (String(curVal) === String(wantVal)) return curVal;

  closeMenuIfOpen(drv, id);
  drv.press("menu", id);
  drv.keypad(String(loc.groupDigit), "keypad", id);
  for (let i = 0; i < loc.itemIdx; i++) {
    drv.rotate("tb_wheel", 1, id);
  }

  let matched = false;
  for (let step = 0; step < 90; step++) {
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

function triggerMenuAction(drv, spec, actionKey, id = drv.targetId) {
  const loc = findMenuLocation(spec, actionKey);
  assert.ok(loc, `Menu action "${actionKey}" not found in FAR2127_MAIN_MENU_TREE`);
  closeMenuIfOpen(drv, id);
  drv.press("menu", id);
  drv.keypad(String(loc.groupDigit), "keypad", id);
  for (let i = 0; i < loc.itemIdx; i++) {
    drv.rotate("tb_wheel", 1, id);
  }
  drv.press("enter_mark", id);
}

function sumArray(arr) {
  let s = 0;
  for (let i = 0; i < arr.length; i++) s += arr[i];
  return s;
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

function bootToTx(drv, {fastWarmup = true, skipWarmup = false, id = drv.targetId} = {}) {
  drv.powerOnToTransmit({fastWarmup, skipWarmup, id});
  assert.equal(getPowerMode(drv, id), "transmit", "FAR-2127 must enter transmit mode");
}

function stepToRangeNm(drv, targetNm, {maxSteps = 24, id = drv.targetId} = {}) {
  for (let i = 0; i < maxSteps; i++) {
    const cur = getRangeInfo(drv, id).rangeNm;
    if (Number.isFinite(cur) && Math.abs(cur - targetNm) < 1e-6) return cur;
    if (!Number.isFinite(cur)) break;
    drv.press(cur < targetNm ? "range_plus" : "range_minus", id);
  }
  return getRangeInfo(drv, id).rangeNm;
}

function worldTargets(world) {
  return Array.isArray(world?.targets) ? world.targets : (Array.isArray(world?.traffic) ? world.traffic : []);
}

function readArpaList(stateOrObj) {
  if (!stateOrObj || typeof stateOrObj !== "object") return [];
  if (Array.isArray(stateOrObj.arpaTargets)) return stateOrObj.arpaTargets;
  if (Array.isArray(stateOrObj.targets)) return stateOrObj.targets;
  if (Array.isArray(stateOrObj.arpa?.targets)) return stateOrObj.arpa.targets;
  if (Array.isArray(stateOrObj.arpaAis?.arpaTargets)) return stateOrObj.arpaAis.arpaTargets;
  return [];
}

function ppiCoordForTarget(ownship, target, activeRangeNm, geom, presMode = "HU") {
  const loc = latLonToLocalNm(ownship.lat, ownship.lon, target.lat, target.lon);
  const modeNorm = String(presMode ?? "HU").toUpperCase();
  const displayAngleDeg = modeNorm.startsWith("HU")
    ? normalizeDeg360(loc.bearingDeg - (ownship.hdgDeg ?? 0))
    : normalizeDeg360(loc.bearingDeg);
  const rad = (displayAngleDeg * Math.PI) / 180;
  const frac = Math.min(0.95, loc.rangeNm / activeRangeNm);
  return {
    x: Math.round(geom.ppiCenterX + frac * geom.ppiRadius * Math.sin(rad)),
    y: Math.round(geom.ppiCenterY - frac * geom.ppiRadius * Math.cos(rad)),
    rangeNm: loc.rangeNm,
    bearingDeg: loc.bearingDeg,
  };
}

function acquireTargetViaCursor(drv, spec, target, id = drv.targetId) {
  const p = drv.probe(id);
  const rangeNm = getRangeInfo(drv, id).rangeNm ?? 6;
  const pres = p.effectivePresentationMode ?? p.presentationMode ?? "HU";
  const pt = ppiCoordForTarget(drv.world().ownship, target, rangeNm, spec.FAR2127_SCREEN_GEOMETRY, pres);
  drv.touch(pt.x, pt.y, "move", "trackball", id);
  drv.press("acq", id);
  return pt;
}

function resolveLessonScenario(lessonsMod, scenariosMod, lessonId, fallbackScenarioId) {
  const meta = lessonsMod.FAR2127_TRAINING_LESSONS.find(l => l.id === lessonId);
  assert.ok(meta, `Lesson metadata "${lessonId}" must exist in FAR2127_TRAINING_LESSONS`);
  const recId = meta.recommendedScenarioId ?? meta.scenarioId ?? fallbackScenarioId;
  let scen = recId ? scenariosMod.getFar2127ScenarioById(recId) : null;
  if (!scen && recId === DEFAULT_BRIDGE_WORLD_SCENARIO.id) {
    scen = scenariosMod.FAR2127_BRIDGE_SYNC_SCENARIO ?? DEFAULT_BRIDGE_WORLD_SCENARIO;
  }
  if (!scen) {
    scen = scenariosMod.getFar2127ScenarioById(fallbackScenarioId) ?? scenariosMod.FAR2127_SCENARIOS[0];
  }
  assert.ok(scen, `Resolved scenario for ${lessonId} must be non-null`);
  return {meta, scen, isBridgeSync: recId === DEFAULT_BRIDGE_WORLD_SCENARIO.id};
}

function assertLessonBaselineFails(lessonsMod, lessonId, drv, scen) {
  const baseline = lessonsMod.assessFar2127Lesson(lessonId, drv.bridge, {scenario: scen});
  assertCanonicalJsonValue(baseline, `baseline(${lessonId})`);
  assert.equal(baseline.passed, false, `${lessonId}: incomplete baseline must fail closed (anti-rubber-stamp)`);
  assert.ok((baseline.score ?? 0) < 100, `${lessonId}: incomplete baseline score must be < 100 (got ${baseline.score})`);
  assert.ok(Array.isArray(baseline.reasons) && baseline.reasons.length > 0, `${lessonId}: baseline must explain failing criteria`);
  assert.equal(baseline.hardwareApproved, false);
  assert.equal(baseline.publicReleaseEligible, false);
  assert.equal(baseline.firmwareInstalled, null);
  return baseline;
}

function assertLessonPassedAndTamperProof(lessonsMod, model, lessonId, drv, scen, {id = drv.targetId, adapters = null} = {}) {
  const opts = adapters ? {scenario: scen, adapters} : {scenario: scen};
  const res1 = lessonsMod.assessFar2127Lesson(lessonId, drv.bridge, opts);
  const res2 = lessonsMod.assessFar2127Lesson(lessonId, drv.bridge, opts);
  assertCanonicalJsonValue(res1, `passed(${lessonId})`);
  assert.deepEqual(res2, res1, `${lessonId}: assessFar2127Lesson must be 100% deterministic`);
  assert.equal(
    res1.passed,
    true,
    `${lessonId}: completed watchkeeping workflow must PASS (score=${res1.score}, reasons=${JSON.stringify(res1.reasons)})`,
  );
  assert.equal(res1.replayVerified, true, `${lessonId}: replayVerified must be true on live bridge session`);
  assert.ok(Number.isFinite(res1.score) && res1.score > 0, `${lessonId}: score must be > 0 (got ${res1.score})`);
  assert.equal(res1.hardwareApproved, false);
  assert.equal(res1.publicReleaseEligible, false);
  assert.equal(res1.firmwareInstalled, null);

  const direct = lessonsMod.assessFar2127Lesson(lessonId, model.probeFar2127(drv.state(id)), opts);
  assertCanonicalJsonValue(direct, `directProbe(${lessonId})`);

  let tamperFailedClosed = false;
  try {
    const tampered = lessonsMod.assessFar2127Lesson(lessonId, drv.bridge, {
      ...opts,
      startSeq: 0,
      startSessionHash: "f0-fnv1a32-deadbeef",
    });
    tamperFailedClosed = tampered === null || tampered === undefined || tampered.passed === false || tampered.replayVerified === false;
  } catch (err) {
    assert.ok(!(err instanceof ReferenceError || err instanceof SyntaxError), `${lessonId}: unexpected JS bug on tamper check: ${err}`);
    tamperFailedClosed = true;
  }
  assert.equal(tamperFailedClosed, true, `${lessonId}: tampered startSessionHash witness MUST fail closed`);

  drv.verifyReplay();
  return res1;
}

function findSafeDynamicTrialLive(drv, spec, model) {
  setMenuSetting(drv, spec, model, "trialMode", "DYNAMIC");
  setMenuSetting(drv, spec, model, "trialSpeedKn", 4);
  setMenuSetting(drv, spec, model, "trialDelayMin", 2);
  const trialBox = spec.FAR2127_SCREEN_BOXES.find(b => b.id === "trial") ?? spec.FAR2127_SCREEN_BOXES.trial;
  const cx = Math.round(trialBox.x + trialBox.w / 2);
  const cy = Math.round(trialBox.y + trialBox.h / 2);
  drv.touch(cx, cy, "move");
  for (let i = 0; i < 72; i++) {
    const p = drv.probe();
    if (asBool(p.trialAllSafe) || p.trialDangerousCount === 0) return p.trialCourseDeg;
    drv.rotate("tb_wheel", 1);
  }
  return drv.probe().trialCourseDeg;
}

// ============================================================================
// Tier 4A Tests (T4-001..T4-014)
// ============================================================================

export const TESTS = [
  {
    id: "T4-001",
    name: "Scenario 1 (far2127-coastal-fairway) full coastal fairway watchkeeping workflow",
    features: ["F03", "F04", "F13", "F14", "F16", "F17", "F21", "F22", "F23", "F24", "F37"],
    edgeCases: [],
    async run() {
      const [spec, scenarios, signal, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadSignal(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-coastal-fairway");
      assert.ok(scen, "far2127-coastal-fairway must exist");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv, {fastWarmup: true});

      // Configure coastal watchkeeping setup live: 3 NM, NU, XN20AF/24 RPM, Radar Map, Off-Center
      assert.equal(stepToRangeNm(drv, 3), 3);
      setMenuSetting(drv, spec, model, "radiatorType", "XN20AF");
      setMenuSetting(drv, spec, model, "antennaRpm", "24");
      setMenuSetting(drv, spec, model, "presentationMode", "NU");
      setMenuSetting(drv, spec, model, "radarMapDisplay", "ON");

      const g = spec.FAR2127_SCREEN_GEOMETRY;
      drv.touch(g.ppiCenterX - 100, g.ppiCenterY + 120, "move");
      drv.press("off_center");
      assert.equal(asBool(drv.probe().offCenterActive), true, "Off-center must activate for look-ahead");

      // Verify polar radar echo grid detects coastal contacts/land within performance budget
      const gridRes = evalFar2127GridStrict(signal.evaluateFar2127PolarEchoGrid, {
        worldState: drv.world(),
        scenario: scen,
        radarState: probeToRadarState(drv),
        seed: scen.seed,
      }, {requireNonZero: true, maxComputeMs: 15});
      assert.ok(gridRes.visibleContacts.length > 0, "Coastal fairway must produce visible radar contacts");

      // Activate EBL1/2, VRM1/2, PI lines, and drop Origin Mark
      drv.press("ebl_on");
      drv.rotate("ebl", 8);
      drv.press("ebl_on");
      drv.rotate("ebl", 15);
      drv.press("vrm_on");
      drv.rotate("vrm", 6);
      drv.press("vrm_on");
      drv.rotate("vrm", 12);
      drv.holdPress("index_line", 200);
      drv.touch(g.ppiCenterX + 80, g.ppiCenterY - 90, "move");
      drv.press("enter_mark");

      drv.tick(15);
      const p = drv.probe();
      assert.equal(asBool(p.ebl1Active), true);
      assert.equal(asBool(p.ebl2Active), true);
      assert.equal(asBool(p.vrm1Active), true);
      assert.equal(asBool(p.vrm2Active), true);
      assert.equal(isPiActive(p), true, "PI line set must be active");
      assert.ok((p.dropMarkCount ?? 0) >= 1, "Origin mark must be recorded");
      assert.equal(asBool(p.radarMapDisplay), true);

      drv.assertCanonicalState();
      drv.assertProbeParity(model.probeFar2127);
      drv.verifyReplay();
    },
  },

  {
    id: "T4-002",
    name: "Scenario 2 (far2127-clutter-harbor) heavy sea/rain clutter suppression, DSP & trails workflow",
    features: ["F17", "F18", "F19", "F20", "F37"],
    edgeCases: ["E03"],
    async run() {
      const [spec, scenarios, signal, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadSignal(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-clutter-harbor");
      assert.ok(scen, "far2127-clutter-harbor must exist");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});

      // Raw clutter setup before boot
      patchFar2127Settings(drv, model, s => {
        setSetting(s, ["rangeNm"], 3, "rangeNm");
        setSetting(s, ["gain"], 72, "gain");
        setSetting(s, ["acSea"], 0, "acSea");
        setSetting(s, ["acRain"], 0, "acRain");
        setSetting(s, ["seaAutoMode"], "MAN", "seaAutoMode", {optional: true});
        setSetting(s, ["rainAutoMode"], "MAN", "rainAutoMode", {optional: true});
        setSetting(s, ["ir"], "OFF", "ir");
        setSetting(s, ["es"], "OFF", "es");
        setSetting(s, ["eav"], "OFF", "eav");
      });
      bootToTx(drv, {fastWarmup: true});
      const rawGrid = evalFar2127GridStrict(signal.evaluateFar2127PolarEchoGrid, {
        worldState: drv.world(),
        scenario: scen,
        radarState: probeToRadarState(drv),
        seed: scen.seed,
      }, {requireNonZero: true});

      // E03: Snapshot worldState before rotary clutter & DSP adjustments live in TX (0..100 analog scale)
      const worldBefore = JSON.stringify(drv.world());
      drv.analog("gain", 60);
      drv.analog("ac_sea", 45);
      drv.analog("ac_rain", 35);
      setMenuSetting(drv, spec, model, "ir", "2");
      setMenuSetting(drv, spec, model, "es", "2");
      setMenuSetting(drv, spec, model, "eav", "2");
      setMenuSetting(drv, spec, model, "picturePreset", "HARBOR");
      setMenuSetting(drv, spec, model, "trailMode", "TRUE");
      setMenuSetting(drv, spec, model, "trailTime", "3m");
      assert.equal(JSON.stringify(drv.world()), worldBefore, "Clutter/DSP adjustments must NOT mutate worldState (E03)");

      const tunedGrid = evalFar2127GridStrict(signal.evaluateFar2127PolarEchoGrid, {
        worldState: drv.world(),
        scenario: scen,
        radarState: probeToRadarState(drv),
        seed: scen.seed,
      }, {requireNonZero: true});
      assert.ok(
        meanGridEnergy(tunedGrid.grid) < meanGridEnergy(rawGrid.grid),
        `Clutter tuning must reduce grid noise (${meanGridEnergy(tunedGrid.grid).toFixed(3)} < ${meanGridEnergy(rawGrid.grid).toFixed(3)})`,
      );
      assert.ok(tunedGrid.visibleContacts.length > 0, "Harbor targets must remain visible after clutter suppression");

      // Step trail decay across 4 ticks using flat probeToRadarState & singular prevTrail
      let trails = null;
      for (let i = 0; i < 4; i++) {
        drv.tick(1);
        const g = evalFar2127GridStrict(signal.evaluateFar2127PolarEchoGrid, {
          worldState: drv.world(),
          scenario: scen,
          radarState: probeToRadarState(drv),
          seed: scen.seed + i,
        });
        const out = signal.stepFar2127Trails({
          prevTrail: trails,
          currentGrid: g.grid,
          grid: g.grid,
          bearingBins: g.bearingBins,
          rangeBins: g.rangeBins,
          trailTime: "3m",
          trailMode: "TRUE",
          rangeNm: 3,
          prevRangeNm: 3,
          dtSec: 1,
          simTick: drv.world().simTick,
          ownship: drv.world().ownship,
        });
        trails = out instanceof Uint8Array ? out : (out?.trails ?? out?.trailGrid ?? out?.buffer ?? out?.grid);
        assert.ok(trails instanceof Uint8Array, "stepFar2127Trails must return Uint8Array trail buffer");
      }
      const accTrailSum = sumArray(trails);
      assert.ok(accTrailSum > 0, `Harbor trails must accumulate non-zero energy across 4 ticks (got ${accTrailSum})`);

      // Verify frame-to-frame persistence & decay onto an empty echo grid
      const zeroGrid = new Uint8Array(trails.length);
      const persistOut = signal.stepFar2127Trails({
        prevTrail: trails,
        currentGrid: zeroGrid,
        grid: zeroGrid,
        bearingBins: 360,
        rangeBins: Math.floor(trails.length / 360),
        trailTime: "3m",
        trailMode: "TRUE",
        rangeNm: 3,
        prevRangeNm: 3,
        dtSec: 2,
        simTick: drv.world().simTick + 1,
        ownship: drv.world().ownship,
      });
      const persistedTrails = persistOut instanceof Uint8Array
        ? persistOut
        : (persistOut?.trails ?? persistOut?.trailGrid ?? persistOut?.buffer ?? persistOut?.grid);
      assert.ok(persistedTrails instanceof Uint8Array, "Persistence step must return Uint8Array");
      const persistedSum = sumArray(persistedTrails);
      assert.ok(
        persistedSum > 0 && persistedSum < accTrailSum,
        `TRUE trails must persist & decay smoothly across frames (0 < ${persistedSum} < ${accTrailSum})`,
      );

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T4-003",
    name: "Scenario 3 (far2127-open-sea-trial) multi-ship ARPA, AIS Fusion, Target List & Dynamic Trial Maneuver workflow",
    features: ["F25", "F26", "F28", "F29", "F30", "F31", "F37"],
    edgeCases: ["E08"],
    async run() {
      const [spec, scenarios, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-open-sea-trial");
      assert.ok(scen, "far2127-open-sea-trial must exist");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv, {fastWarmup: true});
      drv.fixture("fastArpaAcq", true);
      assert.equal(stepToRangeNm(drv, 12), 12);

      // Enable AIS + Fusion + TRUE vectors + Past Positions + AZ1 live
      setMenuSetting(drv, spec, model, "aisDisplayMode", "ALL");
      setMenuSetting(drv, spec, model, "fusionEnabled", "ON");
      setMenuSetting(drv, spec, model, "vectorMode", "TRUE");
      setMenuSetting(drv, spec, model, "vectorTimeMin", 12);
      setMenuSetting(drv, spec, model, "pastPosnInterval", "1m");
      setMenuSetting(drv, spec, model, "az1Active", "ON");

      // Manually acquire 2 targets and populate Target Data slots
      for (const tgt of worldTargets(drv.world()).slice(0, 2)) {
        acquireTargetViaCursor(drv, spec, tgt);
        drv.press("target_data");
      }
      drv.tick(10);

      const pPre = drv.probe();
      assert.ok((pPre.arpaCount ?? getArpaInfo(drv).count) >= 2, `Must track >= 2 ARPA targets (got ${pPre.arpaCount})`);
      assert.ok((pPre.aisDisplayedCount ?? getAisInfo(drv).count) >= 2, "AIS targets must be displayed");
      assert.ok((pPre.fusionPairCount ?? 0) >= 1, "TT + AIS targets must fuse");

      // Open Target List sorted by CPA
      drv.press("target_list");
      setMenuSetting(drv, spec, model, "targetListSort", "CPA");
      if (!asBool(drv.probe().targetListOpen)) drv.press("target_list");
      assert.equal(asBool(drv.probe().targetListOpen), true, "Target List must open");

      // E08: Run DYNAMIC Trial Maneuver live to safe course/speed without mutating live worldState or ARPA tracks
      const worldBefore = JSON.stringify(drv.world());
      const arpaBefore = JSON.stringify(readArpaList(drv.state()));
      findSafeDynamicTrialLive(drv, spec, model);
      const pTrial = drv.probe();
      assert.equal(asBool(pTrial.trialActive ?? getTrialInfo(drv).active), true);
      assert.equal(String(pTrial.trialMode ?? getTrialInfo(drv).mode).toUpperCase(), "DYNAMIC");
      assert.equal(JSON.stringify(drv.world()), worldBefore, "DYNAMIC Trial Maneuver must NOT mutate live worldState (E08)");
      assert.equal(JSON.stringify(readArpaList(drv.state())), arpaBefore, "DYNAMIC Trial Maneuver must NOT mutate live ARPA tracks (E08)");

      // Turn Trial OFF -> restores live mode cleanly
      setMenuSetting(drv, spec, model, "trialMode", "OFF");
      assert.equal(asBool(drv.probe().trialActive), false);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T4-004",
    name: "Scenario 4 (far2127-sar-sart-faults) 12-dot SART search, PM-31 degradation & gyro/speed fault drill",
    features: ["F17", "F19", "F32", "F33", "F37"],
    edgeCases: ["E04", "E05", "E07", "E12"],
    async run() {
      const [spec, scenarios, signal, arpaMod, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadSignal(),
        loadArpaAis(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-sar-sart-faults");
      assert.ok(scen, "far2127-sar-sart-faults must exist");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});

      // E12: Pre-configure IR=3, EAV=2, A/C SEA=50 before boot
      patchFar2127Settings(drv, model, s => {
        setSetting(s, ["rangeNm"], 12, "rangeNm");
        setSetting(s, ["seaAutoMode"], "MAN", "seaAutoMode", {optional: true});
        setSetting(s, ["ir"], "3", "ir");
        setSetting(s, ["eav"], "2", "eav");
        setSetting(s, ["acSea"], 50, "acSea");
      });
      bootToTx(drv, {fastWarmup: true});

      drv.fixture("sartBeaconActive", true);
      setMenuSetting(drv, spec, model, "sartMode", "ON");
      drv.tick(2);
      const sartGrid = evalFar2127GridStrict(signal.evaluateFar2127PolarEchoGrid, {
        worldState: drv.world(),
        scenario: scen,
        radarState: probeToRadarState(drv),
        seed: scen.seed,
      }, {requireNonZero: true});
      assert.equal(sartGrid.sartActive, true, "SAR scenario with SART ON must render SART beacon");
      assert.equal(normLevel(drv.probe().ir), 0);
      assert.equal(normLevel(drv.probe().eav), 0);
      assert.equal(drv.probe().acSea, 0);

      setMenuSetting(drv, spec, model, "sartMode", "OFF");
      assert.equal(normLevel(drv.probe().ir), 3, "SART OFF must restore IR=3 (E12)");
      assert.equal(normLevel(drv.probe().eav), 2, "SART OFF must restore EAV=2 (E12)");
      assert.equal(drv.probe().acSea, 50, "SART OFF must restore A/C SEA=50 (E12)");

      // PM-31 degradation drill
      setMenuSetting(drv, spec, model, "pm31Mode", "ON");
      const pmHealthy = evalFar2127GridStrict(signal.evaluateFar2127PolarEchoGrid, {
        worldState: drv.world(),
        scenario: scen,
        radarState: probeToRadarState(drv),
        seed: scen.seed,
      }).pmArcLevel;
      drv.fixture("pmDegraded", true);
      drv.tick(1);
      const pmDeg = evalFar2127GridStrict(signal.evaluateFar2127PolarEchoGrid, {
        worldState: drv.world(),
        scenario: scen,
        radarState: probeToRadarState(drv),
        seed: scen.seed,
      }).pmArcLevel;
      assert.equal(asBool(drv.probe().pm31Degraded), true);
      assert.ok(pmDeg < pmHealthy, `pmDegraded must reduce PM-31 arc (${pmDeg} < ${pmHealthy})`);

      // E04 + E05: Simultaneous headingSensorFault + speedSensorFault -> graceful HU RM degradation + alarms + ALARM ACK
      setMenuSetting(drv, spec, model, "presentationMode", "NU");
      setMenuSetting(drv, spec, model, "motionMode", "TM");
      setMenuSetting(drv, spec, model, "speedSource", "LOG");
      drv.fixture("headingSensorFault", true);
      drv.fixture("speedSensorFault", true);
      drv.tick(2);
      const pFault = drv.probe();
      assert.equal(asBool(pFault.hdgValid), false, "E04 heading fault");
      assert.equal(asBool(pFault.spdValid), false, "E05 speed fault");
      assert.equal(String(pFault.effectivePresentationMode).toUpperCase(), "HU");
      assert.equal(String(pFault.effectiveMotionMode).toUpperCase(), "RM");
      for (let i = 0; i < 8 && asBool(drv.probe().buzzerActive); i++) {
        drv.press("alarm_ack");
      }
      assert.equal(asBool(drv.probe().buzzerActive), false, "ALARM ACK silences sensor fault buzzer");

      // E07: Verify tracked target loss when shadowed
      let st = arpaMod.initialFar2127ArpaAisState();
      const baseTick = drv.world().simTick;
      const t0 = worldTargets(drv.world())[0];
      const loc0 = latLonToLocalNm(drv.world().ownship.lat, drv.world().ownship.lon, t0.lat, t0.lon);
      st = (arpaMod.acquireFar2127ArpaTarget(st, drv.world(), {
        targetId: t0.mmsi,
        mmsi: t0.mmsi,
        lat: t0.lat,
        lon: t0.lon,
        rangeNm: loc0.rangeNm,
        bearingDeg: loc0.bearingDeg,
        source: "MAN",
        simTick: baseTick,
      }))?.state ?? st;
      const tTrack = readArpaList(st)[0];
      assert.ok(tTrack, "Target must be acquired before testing landmass shadow loss (E07)");
      const shadowIds = [t0.mmsi, tTrack.sourceId, tTrack.targetId].filter(Boolean);
      for (let k = 1; k <= 25; k++) {
        const stepped = arpaMod.stepFar2127ArpaAis(st, {
          worldState: drv.world(),
          maritimeBus: drv.bus(),
          radarState: {rangeNm: 12, fastArpaAcq: true},
          shadowedTargetIds: shadowIds,
          fixtures: {fastArpaAcq: true},
          simTick: baseTick + k,
        });
        st = stepped?.state ?? stepped;
      }
      const lostFound = readArpaList(st).some(t => String(t?.status ?? "").toUpperCase() === "LOST" || t?.lost);
      assert.equal(lostFound, true, "Shadowed target must transition to LOST (E07)");

      drv.fixture("headingSensorFault", false);
      drv.fixture("speedSensorFault", false);
      drv.fixture("pmDegraded", false);
      drv.tick(2);
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T4-005",
    name: "Graded Lesson FAR2127-LEARN-01 (Startup, Warm-Up, TX, Range & Clutter) — pass + replay + E01 fail check",
    features: ["F01", "F02", "F03", "F07", "F08", "F13", "F18", "F37"],
    edgeCases: ["E01"],
    async run() {
      const [spec, scenarios, model, adapterMod, lessonsMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadModel(),
        loadAdapter(),
        loadLessons(),
      ]);
      const {scen} = resolveLessonScenario(lessonsMod, scenarios, "FAR2127-LEARN-01", "far2127-coastal-fairway");

      // 1) Baseline OFF fails
      const baseDrv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      assertLessonBaselineFails(lessonsMod, "FAR2127-LEARN-01", baseDrv, scen);

      // 2) Negative E01 premature TX attempt during warmup MUST remain warmup & fail lesson
      const negDrv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      negDrv.fixture("fastWarmup", true);
      negDrv.holdPress("power", 150);
      assert.equal(getPowerMode(negDrv), "warmup");
      negDrv.press("stby_tx");
      assert.equal(getPowerMode(negDrv), "warmup", "Premature stby_tx must stay blocked during warmup (E01)");
      const negRes = lessonsMod.assessFar2127Lesson("FAR2127-LEARN-01", negDrv.bridge, {scenario: scen});
      assert.equal(negRes.passed, false, "Premature TX during warmup must not pass FAR2127-LEARN-01");

      // 3) Clean positive operator workflow
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv, {fastWarmup: true});
      assert.equal(stepToRangeNm(drv, 3), 3);
      drv.clickScreenBox("pulse", spec.FAR2127_SCREEN_BOXES);
      setMenuSetting(drv, spec, model, "presentationMode", "NU");
      drv.rotate("gain", 3);
      drv.rotate("ac_sea", 4);
      closeMenuIfOpen(drv);
      drv.tick(2);

      assertLessonPassedAndTamperProof(lessonsMod, model, "FAR2127-LEARN-01", drv, scen);
    },
  },

  {
    id: "T4-006",
    name: "Graded Lesson FAR2127-LEARN-02 (Clutter/DSP, Presentation, TM, Off-Center, Trails & Stab)",
    features: ["F14", "F15", "F16", "F20", "F27", "F37"],
    edgeCases: [],
    async run() {
      const [spec, scenarios, model, adapterMod, lessonsMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadModel(),
        loadAdapter(),
        loadLessons(),
      ]);
      const {scen} = resolveLessonScenario(lessonsMod, scenarios, "FAR2127-LEARN-02", "far2127-clutter-harbor");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      assertLessonBaselineFails(lessonsMod, "FAR2127-LEARN-02", drv, scen);

      bootToTx(drv, {fastWarmup: true});
      drv.fixture("fastArpaAcq", true);
      assert.equal(stepToRangeNm(drv, 3), 3);
      const g = spec.FAR2127_SCREEN_GEOMETRY;

      // F16: Exercise & directly assert Off-Center (<= 75% clamp) and 2x ZOOM in 3 NM RM
      drv.touch(g.ppiCenterX + 100, g.ppiCenterY - 80, "move");
      drv.press("off_center");
      assert.equal(asBool(drv.probe().offCenterActive), true, "F16: Off-Center must activate in 3 NM RM");
      assert.ok((drv.probe().offCenterFrac ?? 0) > 0 && (drv.probe().offCenterFrac ?? 0) <= 0.75 + 1e-6, "F16: Off-Center must clamp <= 0.75");
      drv.press("off_center");
      assert.equal(asBool(drv.probe().offCenterActive), false, "F16: Second off_center must recenter");
      drv.clickScreenBox("zoom", spec.FAR2127_SCREEN_BOXES);
      assert.equal(asBool(drv.probe().zoomActive), true, "F16: 2x ZOOM must activate in 3 NM RM");
      drv.clickScreenBox("zoom", spec.FAR2127_SCREEN_BOXES);
      assert.equal(asBool(drv.probe().zoomActive), false, "F16: 2x ZOOM must deactivate cleanly");

      // F27 + F15: Acquire close harbor target (< 2.8 NM in RM), designate REF (R), verify SPD: REF -> GND STAB
      const closeTarget = worldTargets(drv.world()).find(t =>
        latLonToLocalNm(drv.world().ownship.lat, drv.world().ownship.lon, t.lat, t.lon).rangeNm < 2.8,
      );
      assert.ok(closeTarget, "far2127-clutter-harbor must contain an in-range (<2.8 NM) target for F27 REF");
      const ptAcq = acquireTargetViaCursor(drv, spec, closeTarget);
      drv.tick(4);
      const closeNow = worldTargets(drv.world()).find(t => t.mmsi === closeTarget.mmsi) ?? closeTarget;
      const ptRef = ppiCoordForTarget(
        drv.world().ownship,
        closeNow,
        getRangeInfo(drv).rangeNm ?? 3,
        g,
        drv.probe().effectivePresentationMode ?? "HU",
      );
      drv.touch(ptRef.x, ptRef.y, "move");
      drv.press("tb_right");
      if ((drv.probe().refTargetCount ?? 0) === 0) {
        drv.touch(ptAcq.x, ptAcq.y, "move");
        drv.press("tb_right");
      }
      setMenuSetting(drv, spec, model, "speedSource", "REF");
      drv.tick(2);
      assert.ok((drv.probe().refTargetCount ?? 0) >= 1, `F27: REF target must be designated (got ${drv.probe().refTargetCount})`);
      assert.equal(drv.probe().stabilizationMode, "GND STAB", "F15/F27: SPD: REF must engage GND STAB");

      // F14 + F20 + FAR2127-LEARN-02 clutter/DSP balance (GAIN 35-85, A/C SEA 15-80, A/C RAIN >=15, IR + HARBOR)
      drv.analog("gain", 60);
      drv.analog("ac_sea", 42);
      drv.analog("ac_rain", 32);
      setMenuSetting(drv, spec, model, "ir", "2");
      setMenuSetting(drv, spec, model, "es", "1");
      setMenuSetting(drv, spec, model, "eav", "1");
      setMenuSetting(drv, spec, model, "picturePreset", "HARBOR");
      setMenuSetting(drv, spec, model, "presentationMode", "NU");
      setMenuSetting(drv, spec, model, "motionMode", "TM");
      setMenuSetting(drv, spec, model, "trailMode", "TRUE");
      setMenuSetting(drv, spec, model, "trailTime", "3m");
      drv.tick(2);
      assert.equal(drv.probe().effectivePresentationMode, "NU", "F14: Presentation mode must be NU");
      assert.equal(drv.probe().effectiveMotionMode, "TM", "F14: Motion mode must be TM");
      assert.equal(drv.probe().effectiveTrailMode, "TRUE", "F20: Effective trail mode must be TRUE");
      assert.equal(drv.probe().trailTime, "3m", "F20: Trail time must be 3m");

      assertLessonPassedAndTamperProof(lessonsMod, model, "FAR2127-LEARN-02", drv, scen);
    },
  },

  {
    id: "T4-007",
    name: "Graded Lesson FAR2127-LEARN-03 (EBL1/2, VRM1/2, EBL OFFSET, PI & Off-Center/Zoom)",
    features: ["F06", "F07", "F08", "F21", "F22", "F37"],
    edgeCases: ["E09"],
    async run() {
      const [spec, scenarios, model, adapterMod, lessonsMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadModel(),
        loadAdapter(),
        loadLessons(),
      ]);
      const {scen} = resolveLessonScenario(lessonsMod, scenarios, "FAR2127-LEARN-03", "far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      assertLessonBaselineFails(lessonsMod, "FAR2127-LEARN-03", drv, scen);

      bootToTx(drv, {fastWarmup: true});
      assert.equal(stepToRangeNm(drv, 6), 6);
      const g = spec.FAR2127_SCREEN_GEOMETRY;

      drv.press("ebl_on");
      drv.rotate("ebl", 10);
      drv.press("vrm_on");
      drv.rotate("vrm", 8);

      // E09: Move trackball cursor and engage EBL OFFSET
      drv.touch(g.ppiCenterX + 120, g.ppiCenterY - 100, "move");
      drv.press("ebl_offset");
      assert.equal(asBool(drv.probe().eblOffsetActive), true, "EBL OFFSET must be active for LEARN-03 (E09)");

      // Activate PI1 & Off-Center
      drv.holdPress("index_line", 200);
      drv.touch(g.ppiCenterX - 90, g.ppiCenterY + 110, "move");
      drv.press("off_center");
      drv.tick(2);

      assertLessonPassedAndTamperProof(lessonsMod, model, "FAR2127-LEARN-03", drv, scen);

      // E09: Verify second ebl_offset resets cleanly to ownship after grading
      drv.press("ebl_offset");
      assert.equal(asBool(drv.probe().eblOffsetActive), false, "Second ebl_offset press must reset origin to ownship (E09)");
      drv.verifyReplay();
    },
  },

  {
    id: "T4-008",
    name: "Graded Lesson FAR2127-LEARN-04 (ARPA Tracking, AZ1, REF Target, Target Data & PI/Marks/Menu)",
    features: ["F09", "F23", "F24", "F34", "F37"],
    edgeCases: [],
    async run() {
      const [spec, scenarios, model, adapterMod, lessonsMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadModel(),
        loadAdapter(),
        loadLessons(),
      ]);
      const {scen} = resolveLessonScenario(lessonsMod, scenarios, "FAR2127-LEARN-04", "far2127-open-sea-trial");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      assertLessonBaselineFails(lessonsMod, "FAR2127-LEARN-04", drv, scen);

      bootToTx(drv, {fastWarmup: true});
      drv.fixture("fastArpaAcq", true);
      assert.equal(stepToRangeNm(drv, 12), 12);

      // Exercise & directly assert PI (F09/F23), Main Menu digit navigation (F09/F34), and Origin Mark (F24)
      drv.holdPress("index_line", 200);
      assert.equal(isPiActive(drv.probe()), true, "F09/F23: Short-press index_line must activate PI lines");
      drv.press("menu");
      assert.equal(getMenuInfo(drv).open, true, "F34: MENU key must open Main Menu");
      drv.keypad("5");
      assert.equal(drv.probe().menuGroupIndex, 4, "F09/F34: Digit '5' in Main Menu must select groupIndex 4 (5 PLOTTER)");
      closeMenuIfOpen(drv);
      const g = spec.FAR2127_SCREEN_GEOMETRY;
      drv.touch(g.ppiCenterX + 70, g.ppiCenterY - 70, "move");
      drv.press("enter_mark");
      assert.ok((drv.probe().dropMarkCount ?? 0) >= 1, `F24: enter_mark must drop an origin mark (got ${drv.probe().dropMarkCount})`);

      // Acquire manual ARPA target + enable AZ1 auto-acquisition + populate Target Data
      const tgts = worldTargets(drv.world());
      const t0 = tgts[0];
      const pt0 = acquireTargetViaCursor(drv, spec, t0);
      drv.press("target_data");
      setMenuSetting(drv, spec, model, "az1Active", "ON");
      drv.tick(10);

      // Designate a tracked target as REF (R) via Trackball right-click & set SPD: REF (GND STAB)
      const ptRef = ppiCoordForTarget(
        drv.world().ownship,
        t0,
        getRangeInfo(drv).rangeNm ?? 12,
        g,
        drv.probe().effectivePresentationMode ?? "HU",
      );
      drv.touch(ptRef.x, ptRef.y, "move");
      drv.press("tb_right");
      if ((drv.probe().refTargetCount ?? 0) === 0) {
        drv.touch(pt0.x, pt0.y, "move");
        drv.press("tb_right");
      }
      setMenuSetting(drv, spec, model, "speedSource", "REF");
      drv.tick(4);

      assertLessonPassedAndTamperProof(lessonsMod, model, "FAR2127-LEARN-04", drv, scen);
    },
  },

  {
    id: "T4-009",
    name: "Graded Lesson FAR2127-LEARN-05 (Static & Dynamic Trial Maneuver + ARPA Vectors/Past Posn)",
    features: ["F10", "F25", "F26", "F27", "F37"],
    edgeCases: [],
    async run() {
      const [spec, scenarios, model, adapterMod, lessonsMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadModel(),
        loadAdapter(),
        loadLessons(),
      ]);
      const {scen} = resolveLessonScenario(lessonsMod, scenarios, "FAR2127-LEARN-05", "far2127-open-sea-trial");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      assertLessonBaselineFails(lessonsMod, "FAR2127-LEARN-05", drv, scen);

      bootToTx(drv, {fastWarmup: true});
      drv.fixture("fastArpaAcq", true);
      assert.equal(stepToRangeNm(drv, 12), 12);

      const g = spec.FAR2127_SCREEN_GEOMETRY;
      const tgts = worldTargets(drv.world());
      const stationaryRef = tgts.find(t => (t.sogKn ?? 0) < 0.5) ?? tgts[0];
      const movingTgt = tgts.find(t => t.mmsi !== stationaryRef.mmsi) ?? tgts[1];
      const ptRefInit = acquireTargetViaCursor(drv, spec, stationaryRef);
      acquireTargetViaCursor(drv, spec, movingTgt);
      drv.press("target_data");
      setMenuSetting(drv, spec, model, "vectorMode", "TRUE");
      setMenuSetting(drv, spec, model, "vectorTimeMin", 12);
      setMenuSetting(drv, spec, model, "pastPosnInterval", "1m");
      drv.tick(6);

      // F27: Designate stationary REF target (R) & verify SPD: REF -> GND STAB
      const refNow = worldTargets(drv.world()).find(t => t.mmsi === stationaryRef.mmsi) ?? stationaryRef;
      const ptRefNow = ppiCoordForTarget(
        drv.world().ownship,
        refNow,
        getRangeInfo(drv).rangeNm ?? 12,
        g,
        drv.probe().effectivePresentationMode ?? "HU",
      );
      drv.touch(ptRefNow.x, ptRefNow.y, "move");
      drv.press("tb_right");
      if ((drv.probe().refTargetCount ?? 0) === 0) {
        drv.touch(ptRefInit.x, ptRefInit.y, "move");
        drv.press("tb_right");
      }
      setMenuSetting(drv, spec, model, "speedSource", "REF");
      drv.tick(2);

      const pPreTrial = drv.probe();
      assert.ok((pPreTrial.arpaTrackingCount ?? 0) >= 2, `F25: Must track >= 2 stabilized ARPA targets (got ${pPreTrial.arpaTrackingCount})`);
      assert.ok((pPreTrial.targetDataFilledCount ?? 0) >= 1, "F10: target_data must populate Target Data slot");
      assert.equal(pPreTrial.effectiveVectorMode, "TRUE", "F26: Vector mode must be TRUE");
      assert.equal(Number(pPreTrial.vectorTimeMin), 12, "F26: Vector time must be 12m");
      assert.equal(pPreTrial.pastPosnInterval, "1m", "F26: Past Posn interval must be 1m");
      assert.ok((pPreTrial.refTargetCount ?? 0) >= 1, `F27: Stationary REF target must be designated (got ${pPreTrial.refTargetCount})`);
      assert.equal(asBool(pPreTrial.refValid), true, "F27: Stationary REF solution must be valid");
      assert.equal(pPreTrial.stabilizationMode, "GND STAB", "F27: SPD: REF must engage GND STAB");

      const ownBefore = JSON.stringify(drv.world().ownship);
      findSafeDynamicTrialLive(drv, spec, model);
      assert.equal(JSON.stringify(drv.world().ownship), ownBefore, "Trial Maneuver must NOT mutate live ownship");
      assert.equal(asBool(drv.probe().trialActive), true);

      assertLessonPassedAndTamperProof(lessonsMod, model, "FAR2127-LEARN-05", drv, scen);
    },
  },

  {
    id: "T4-010",
    name: "Graded Lesson FAR2127-LEARN-06 (AIS, [FUSION], Target List CPA Sort, Guard 1 & ACK + Trial Non-Mutation)",
    features: ["F29", "F37"],
    edgeCases: ["E08"],
    async run() {
      const [spec, scenarios, model, adapterMod, lessonsMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadModel(),
        loadAdapter(),
        loadLessons(),
      ]);
      const {scen} = resolveLessonScenario(lessonsMod, scenarios, "FAR2127-LEARN-06", "far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      assertLessonBaselineFails(lessonsMod, "FAR2127-LEARN-06", drv, scen);

      bootToTx(drv, {fastWarmup: true});
      drv.fixture("fastArpaAcq", true);
      assert.equal(stepToRangeNm(drv, 12), 12);

      // Enable AIS + Fusion + Guard Zone 1 IN live via Menu (no restore-settings!) so training context stays pure
      setMenuSetting(drv, spec, model, "aisDisplayMode", "ALL");
      setMenuSetting(drv, spec, model, "fusionEnabled", "ON");
      setMenuSetting(drv, spec, model, "targetListSort", "CPA");
      setMenuSetting(drv, spec, model, "guard1Mode", "IN");
      setMenuSetting(drv, spec, model, "guard1OuterNm", 6);
      for (const tgt of worldTargets(drv.world()).slice(0, 2)) {
        acquireTargetViaCursor(drv, spec, tgt);
      }
      drv.tick(6);

      // Open Target List & acknowledge all queued Guard/CPA alarms
      if (!asBool(drv.probe().targetListOpen)) drv.press("target_list");
      for (let i = 0; i < 6 && asBool(drv.probe().buzzerActive); i++) {
        drv.press("alarm_ack");
      }

      // E08: Verify Trial Maneuver non-mutation alongside LEARN-06
      const worldSnap = JSON.stringify(drv.world());
      setMenuSetting(drv, spec, model, "trialMode", "STATIC");
      assert.equal(JSON.stringify(drv.world()), worldSnap, "Trial activation must not mutate worldState (E08)");
      setMenuSetting(drv, spec, model, "trialMode", "OFF");
      if (!asBool(drv.probe().targetListOpen)) drv.press("target_list");
      for (let i = 0; i < 6 && asBool(drv.probe().buzzerActive); i++) {
        drv.press("alarm_ack");
      }

      assertLessonPassedAndTamperProof(lessonsMod, model, "FAR2127-LEARN-06", drv, scen);
    },
  },

  {
    id: "T4-011",
    name: "Graded Lesson FAR2127-LEARN-07 (SAR SART Mode, PM-31 & Sensor Faults + E14 AIS Cap/Fusion Check)",
    features: ["F10", "F28", "F30", "F31", "F37"],
    edgeCases: ["E14"],
    async run() {
      const [spec, scenarios, model, adapterMod, lessonsMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadModel(),
        loadAdapter(),
        loadLessons(),
      ]);
      const {scen} = resolveLessonScenario(lessonsMod, scenarios, "FAR2127-LEARN-07", "far2127-sar-sart-faults");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      assertLessonBaselineFails(lessonsMod, "FAR2127-LEARN-07", drv, scen);

      bootToTx(drv, {fastWarmup: true});
      assert.equal(stepToRangeNm(drv, 12), 12);

      // Enable SART beacon + SART mode + PM-31 live via Menu & acknowledge active alarms
      drv.fixture("sartBeaconActive", true);
      setMenuSetting(drv, spec, model, "sartMode", "ON");
      setMenuSetting(drv, spec, model, "pm31Mode", "ON");
      drv.tick(4);
      drv.press("alarm_ack");

      assertLessonPassedAndTamperProof(lessonsMod, model, "FAR2127-LEARN-07", drv, scen);

      // Companion F10 + F28 + F30 + F31 + E14 workflow on open-sea-trial (collocated TT+AIS traffic)
      const fusionScen = scenarios.getFar2127ScenarioById("far2127-open-sea-trial");
      assert.ok(fusionScen, "far2127-open-sea-trial must exist for F31/E14 verification");
      const capDrv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: fusionScen});
      bootToTx(capDrv, {fastWarmup: true});
      capDrv.fixture("fastArpaAcq", true);
      capDrv.fixture("stress1000Ais", true);
      setMenuSetting(capDrv, spec, model, "aisDisplayMode", "ALL");
      setMenuSetting(capDrv, spec, model, "fusionEnabled", "ON");
      capDrv.tick(2);
      const stressCount = capDrv.probe().aisDisplayedCount ?? 0;
      assert.ok(stressCount > 10 && stressCount <= 1000, `F30/E14: AIS cap must hold 10 < count <= 1000 (got ${stressCount})`);
      assert.equal(asBool(capDrv.probe().aisTargetFull), true, "F30/E14: stress1000Ais must raise TARGET-FULL");

      // Turn off stress1000Ais -> acquire collocated TT+AIS target (F10/F31), populate Target Data + sorted Target List (F28), trigger f1 macro (F10)
      capDrv.fixture("stress1000Ais", false);
      assert.equal(stepToRangeNm(capDrv, 12), 12);
      acquireTargetViaCursor(capDrv, spec, worldTargets(capDrv.world())[0]);
      capDrv.press("target_data");
      capDrv.tick(6);

      const f1Before = asBool(capDrv.probe().eblOffsetActive);
      capDrv.press("f1");
      assert.notEqual(asBool(capDrv.probe().eblOffsetActive), f1Before, "F10: f1 programmable macro must mutate EBL OFFSET state");

      capDrv.press("target_list");
      setMenuSetting(capDrv, spec, model, "targetListSort", "CPA");
      if (!asBool(capDrv.probe().targetListOpen)) capDrv.press("target_list");

      const pFusion = capDrv.probe();
      assert.ok((pFusion.aisDisplayedCount ?? 0) >= 2, `F30: Live AIS targets must be displayed (got ${pFusion.aisDisplayedCount})`);
      assert.ok((pFusion.targetDataFilledCount ?? 0) >= 1, `F28: Target Data slot must be populated (got ${pFusion.targetDataFilledCount})`);
      assert.equal(asBool(pFusion.targetListOpen), true, "F28: Target List must open");
      assert.equal(pFusion.targetListSort, "CPA", "F28: Target List must sort by CPA");
      assert.ok((pFusion.fusionPairCount ?? 0) >= 1, `F31/E14: Collocated TT+AIS target must fuse (got ${pFusion.fusionPairCount})`);
      capDrv.assertCanonicalState();
      capDrv.verifyReplay();
    },
  },

  {
    id: "T4-012",
    name: "Graded Lesson FAR2127-LEARN-08 (Watch/Anchor Alarm, TRUE Trails, RCU-015 & 3-Device Bridge Sync)",
    features: ["F19", "F32", "F33", "F34", "F37"],
    edgeCases: ["E12", "E13"],
    async run() {
      const [spec, scenarios, model, adapterMod, lessonsMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadModel(),
        loadAdapter(),
        loadLessons(),
      ]);
      const {scen} = resolveLessonScenario(lessonsMod, scenarios, "FAR2127-LEARN-08", DEFAULT_BRIDGE_WORLD_SCENARIO.id);
      const adapters = [FCV588_ADAPTER, MDC2060_ADAPTER, adapterMod.FAR2127_ADAPTER];
      const drv = createFarBridgeDriver({
        adapters,
        scenario: scen,
        targetId: adapterMod.FAR2127_ADAPTER.id,
      });
      assertLessonBaselineFails(lessonsMod, "FAR2127-LEARN-08", drv, scen);

      // Power ON all 3 bridge devices cleanly
      drv.holdPress("power", 150, FCV588_ADAPTER.id);
      drv.fixture("skipPreheat", true, MDC2060_ADAPTER.id);
      drv.holdPress("power", 150, MDC2060_ADAPTER.id);
      drv.press("stby_tx", MDC2060_ADAPTER.id);
      bootToTx(drv, {fastWarmup: true});

      // E12 verification: SART save/restore cleanly live via Menu 1 ECHO
      setMenuSetting(drv, spec, model, "ir", "2");
      setMenuSetting(drv, spec, model, "sartMode", "ON");
      assert.equal(normLevel(drv.probe().ir), 0, "SART ON disables IR (E12)");
      setMenuSetting(drv, spec, model, "sartMode", "OFF");
      assert.equal(normLevel(drv.probe().ir), 2, "SART OFF restores IR=2 (E12)");

      // F33 + F34: Verify PM-31 Performance Monitor and Menu 9 Self-Test cleanly without breaking LEARN-08
      setMenuSetting(drv, spec, model, "pm31Mode", "ON");
      drv.tick(1);
      assert.equal(asBool(drv.probe().pm31Active), true, "F33: PM-31 mode must activate");
      assert.ok(Number.isFinite(drv.probe().pm31ArcLevel) && drv.probe().pm31ArcLevel > 0, "F33: PM-31 must emit non-zero RF arc");
      triggerMenuAction(drv, spec, "selfTestAction");
      assert.equal(drv.probe().selfTestMode, "self-test", "F33/F34: Menu 9 selfTestAction must enter self-test mode");
      assert.equal(drv.probe().selfTestStatus, "PASS", "F33: Self-Test must report PASS");
      drv.press("menu");
      closeMenuIfOpen(drv);

      // Configure Watch Alarm ("12m", unfrozen), Anchor Watch, TRUE trails, RCU-015, advance synchronized bridge clock
      setMenuSetting(drv, spec, model, "presentationMode", "NU");
      setMenuSetting(drv, spec, model, "motionMode", "TM");
      setMenuSetting(drv, spec, model, "trailMode", "TRUE");
      setMenuSetting(drv, spec, model, "trailTime", "6m");
      setMenuSetting(drv, spec, model, "watchAlarmIntervalMin", "12m");
      setMenuSetting(drv, spec, model, "anchorWatchMode", "ON");
      drv.switchRcu();
      assert.equal(getRcuVariant(drv), "RCU-015", "LEARN-08 requires RCU-015 deck active");
      drv.tick(10);

      assertLessonPassedAndTamperProof(lessonsMod, model, "FAR2127-LEARN-08", drv, scen, {adapters});

      // E13: Verify Watch Alarm 0:00 freeze & watch-box right-click reset
      drv.fixture("fastWatchTimer", true);
      for (let i = 0; i < 40 && !asBool(drv.probe().watchExpired); i++) {
        drv.tick(2);
      }
      assert.equal(asBool(drv.probe().watchExpired), true, "Watch Alarm must expire to 0:00 freeze (E13)");
      assert.equal(asBool(drv.probe().watchDisplayFrozen), true, "Watch Alarm display must freeze at 0:00 (E13)");
      drv.clickScreenBox("watch", spec.FAR2127_SCREEN_BOXES, {button: "right"});
      assert.equal(asBool(drv.probe().watchDisplayFrozen), false, "Watch box reset must clear freeze (E13)");
      drv.verifyReplay();
    },
  },

  {
    id: "T4-013",
    name: "3-Device Simultaneous Bridge Watchkeeping Drill (FCV-588 + MDC-2060 + FAR-2127) + replayBridgeSession exact match",
    features: ["F35"],
    edgeCases: [],
    async run() {
      const [spec, arpaMod, adapterMod] = await Promise.all([
        loadSpec(),
        loadArpaAis(),
        loadAdapter(),
      ]);
      const adapters = [FCV588_ADAPTER, MDC2060_ADAPTER, adapterMod.FAR2127_ADAPTER];
      const drv = createFarBridgeDriver({
        adapters,
        scenario: DEFAULT_BRIDGE_WORLD_SCENARIO,
        targetId: adapterMod.FAR2127_ADAPTER.id,
      });

      // Power ON all 3 bridge devices
      drv.holdPress("power", 150, FCV588_ADAPTER.id);
      drv.fixture("skipPreheat", true, MDC2060_ADAPTER.id);
      drv.holdPress("power", 150, MDC2060_ADAPTER.id);
      drv.press("stby_tx", MDC2060_ADAPTER.id);
      bootToTx(drv, {fastWarmup: true, id: adapterMod.FAR2127_ADAPTER.id});
      drv.fixture("fastArpaAcq", true, adapterMod.FAR2127_ADAPTER.id);

      // Interleaved 30-tick bridge watchkeeping operations
      for (let phase = 0; phase < 3; phase++) {
        const fcvBeforeFar = fingerprint(drv.state(FCV588_ADAPTER.id));
        const mdcBeforeFar = fingerprint(drv.state(MDC2060_ADAPTER.id));
        if (phase === 0) {
          drv.press("ebl_on", adapterMod.FAR2127_ADAPTER.id);
          drv.press("vrm_on", adapterMod.FAR2127_ADAPTER.id);
          acquireTargetViaCursor(drv, spec, worldTargets(drv.world())[0], adapterMod.FAR2127_ADAPTER.id);
        } else if (phase === 1) {
          drv.press("range_plus", adapterMod.FAR2127_ADAPTER.id);
          drv.switchRcu(adapterMod.FAR2127_ADAPTER.id);
        } else {
          drv.rotate("gain", 3, adapterMod.FAR2127_ADAPTER.id);
        }
        assert.equal(fingerprint(drv.state(FCV588_ADAPTER.id)), fcvBeforeFar, "FAR-2127 op must not mutate FCV-588");
        assert.equal(fingerprint(drv.state(MDC2060_ADAPTER.id)), mdcBeforeFar, "FAR-2127 op must not mutate MDC-2060");

        const farBeforePeers = fingerprint(drv.state(adapterMod.FAR2127_ADAPTER.id));
        drv.press("range", FCV588_ADAPTER.id);
        drv.press("range_up", MDC2060_ADAPTER.id);
        assert.equal(fingerprint(drv.state(adapterMod.FAR2127_ADAPTER.id)), farBeforePeers, "Peer device ops must not mutate FAR-2127");

        drv.tick(10);
      }

      // Validate all 7 shared core NMEA-0183 bridge bus sentences ($SDDBT..$GPVTG)
      const coreSentences = drv.bus().sentences ?? [];
      assert.equal(coreSentences.length, 7, `Shared maritime sensorBus must emit exact 7 NMEA sentences (got ${coreSentences.length})`);
      for (const s of coreSentences) {
        assertValidNmeaSentence(s);
      }
      for (const hdr of ["SDDBT", "SDDPT", "HEHDT", "VWVHW", "VWMTW", "GPRMC", "GPVTG"]) {
        assert.ok(coreSentences.some(s => s.startsWith(`$${hdr},`)), `Shared bridge bus missing $${hdr}`);
      }

      // Validate FAR-2127 emitted $RA* sentences via independent oracle
      const farNmea = arpaMod.encodeFar2127NmeaSentences({
        ownship: drv.world().ownship,
        radarState: drv.state(adapterMod.FAR2127_ADAPTER.id),
        arpaTargets: readArpaList(drv.state(adapterMod.FAR2127_ADAPTER.id)),
        alarms: [],
        simTick: drv.world().simTick,
      });
      assert.ok(farNmea.length >= 2);
      for (const s of farNmea) {
        assert.equal(parseAndValidateFar2127Nmea(s).valid, true, `Invalid FAR-2127 $RA* sentence: ${s}`);
      }

      // Verify exact replayBridgeSession match across all 3 devices
      const env = createBridgeReplay(drv.bridge);
      const restored = replayBridgeSession(adapters, DEFAULT_BRIDGE_WORLD_SCENARIO, env);
      assert.equal(bridgeSessionHash(restored), env.finalBridgeHash);
      for (const a of adapters) {
        assert.deepEqual(restored.devices[a.id].deviceState, drv.state(a.id));
      }
    },
  },

  {
    id: "T4-014",
    name: "Full Lifecycle Audit (OFF -> 180s WARMUP -> ST-BY -> TX -> Dual RCU -> Settings JSON Export/Import -> Replay -> 3s POWER Shutdown)",
    features: ["F01", "F02", "F03", "F04", "F05", "F08", "F09"],
    edgeCases: ["E01", "E02"],
    async run() {
      const [spec, scenarios, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});

      // Stage 1: OFF + E02 world clock continuity
      assert.equal(getPowerMode(drv), "off");
      drv.tick(5);
      assert.equal(drv.world().simTick, 5, "World clock must advance while OFF (E02)");

      // Stage 2: Authentic 180s WARMUP + E01 premature TX block
      drv.holdPress("power", 150);
      assert.equal(getPowerMode(drv), "warmup");
      assert.equal(getWarmupRemaining(drv), 180);
      drv.press("stby_tx");
      assert.equal(getPowerMode(drv), "warmup", "Premature TX blocked during 180s warmup (E01)");
      drv.tick(180);
      assert.equal(getPowerMode(drv), "standby");
      assert.equal(drv.world().simTick, 185);

      // Stage 3: TX + Dual RCU-014 <-> RCU-015 + Radiator/Range/EBL/VRM/Keypad ops live
      drv.press("stby_tx");
      assert.equal(getPowerMode(drv), "transmit");
      assert.equal(stepToRangeNm(drv, 12), 12);
      setMenuSetting(drv, spec, model, "radiatorType", "XN24AF");
      setMenuSetting(drv, spec, model, "antennaRpm", "42");
      setMenuSetting(drv, spec, model, "colorPalette", "DUSK-GRY");
      drv.press("ebl_on");
      drv.rotate("ebl", 10);
      drv.press("vrm_on");
      drv.rotate("vrm", 6);
      drv.switchRcu();
      assert.equal(getRcuVariant(drv), "RCU-015");
      drv.switchRcu();
      assert.equal(getRcuVariant(drv), "RCU-014");
      drv.press("menu");
      drv.keypad("1");
      closeMenuIfOpen(drv);
      drv.tick(10);

      // Stage 4: Export Settings JSON + Replay verify + 3.2s POWER Shutdown
      const exported = model.encodeFar2127Settings(drv.state());
      const decoded = unwrapSettingsObject(model.decodeFar2127Settings(exported));
      assert.ok(decoded, "Exported lifecycle settings must decode cleanly");

      drv.powerOff();
      assert.equal(getPowerMode(drv), "off", "3.2s POWER hold must shut down radar cleanly");
      drv.assertCanonicalState();
      drv.verifyReplay();

      // Stage 5: Cold OFF session imports exported settings & restores exact configuration
      const cold = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      cold.restoreSettings(decoded);
      bootToTx(cold, {skipWarmup: true});
      const pCold = cold.probe();
      assert.equal(pCold.rangeNm, 12, "Cold-restored rangeNm must equal 12 NM");
      assert.equal(String(pCold.paletteId).toUpperCase(), "DUSK-GRY", "Cold-restored paletteId must equal DUSK-GRY");
      assert.equal(pCold.antennaType, "XN24AF", "Cold-restored radiator must equal XN24AF");
      assert.equal(Number(pCold.antennaRpm), 42, "Cold-restored antennaRpm must equal 42");
      cold.assertCanonicalState();
      cold.verifyReplay();
    },
  },
];
