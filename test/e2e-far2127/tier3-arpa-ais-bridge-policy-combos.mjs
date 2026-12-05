/**
 * FURUNO FAR-2127 Opaque-Box E2E Suite — Tier 3B (Cross-Feature Pairwise Combinations)
 * ARPA/TT (100), Trial Maneuver, AIS (1000), Fusion, Reference Target, Guard/Watch/Sensor Alarms,
 * PM-31, Dual RCU-014/015 Switch, Settings/Replay Codec, 3-Device Bridge Sync, $RA* NMEA,
 * Main Menu 1-9, Self-Test, Standalone Bundle, Electron Isolation & Register Governance
 * (T3-023..T3-044, 22 tests).
 *
 * STRICT OPAQUE-BOX: ZERO top-level imports of src/devices/far2127/*, web/far2127/*,
 * or tools/build_far2127_standalone.mjs. All target modules load lazily inside async run().
 */
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {existsSync} from "node:fs";
import {mkdtemp, readFile, readdir, rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  REPO_ROOT,
  loadAdapter,
  loadArpaAis,
  loadLessons,
  loadModel,
  loadScenarios,
  loadSignal,
  loadSpec,
  readWorkspaceJson,
  readWorkspaceText,
  requireWorkspaceFile,
} from "./helpers/module-loader.mjs";
import {
  BRIDGE_RUNTIME_VERSION,
  CORE_CONTRACT_VERSION,
  DEFAULT_BRIDGE_WORLD_SCENARIO,
  EVENT_SCHEMA_VERSION,
  FCV588_ADAPTER,
  MDC2060_ADAPTER,
  REPLAY_ENVELOPE_VERSION,
  asBool,
  assertCanonicalJsonValue,
  assertDeepFrozen,
  assertValidNmeaSentence,
  bridgeSessionHash,
  createBridgeReplay,
  createFarBridgeDriver,
  createFarSingleDriver,
  createReplayEnvelope,
  fingerprint,
  getAisInfo,
  getAlarmInfo,
  getArpaInfo,
  getMenuInfo,
  getPowerMode,
  getPresentationInfo,
  getRangeInfo,
  getRcuVariant,
  getTrialInfo,
  initialMaritimeWorldState,
  projectMaritimeSensorBus,
  replay,
  replayBridgeSession,
  sessionHash,
} from "./helpers/session-driver.mjs";
import {
  EXPECTED_FAR2127_CONTROL_IDS,
  EXPECTED_FAR2127_LESSON_IDS,
  EXPECTED_FAR2127_SCENARIO_IDS,
  buildSyntheticFarScenario,
  buildSyntheticIslandShadowScenario,
  evalFar2127GridStrict,
  latLonToLocalNm,
  normalizeDeg360,
  offsetLatLon,
  parseAndValidateFar2127Nmea,
  predictDynamicTrialManeuver,
  predictStaticTrialManeuver,
} from "./helpers/signal-oracle.mjs";

export const TIER = 3;
export const SUITE = "tier3-arpa-ais-bridge-policy-combos";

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
    acRain: p.acRain,
    tune: p.tune,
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
  for (let step = 0; step < 80; step++) {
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

function assertCodecRejects(decodeFn, badPayload, label) {
  let rejected = false;
  try {
    const res = decodeFn(badPayload);
    rejected = res === null || res === undefined || res === false || res?.ok === false || res?.valid === false;
  } catch (err) {
    assert.ok(!(err instanceof ReferenceError || err instanceof SyntaxError), `${label}: unexpected JS bug: ${err}`);
    rejected = true;
  }
  assert.equal(rejected, true, `${label}: decodeFar2127Settings MUST fail closed (throw or return null)`);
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

function worldTargets(world) {
  return Array.isArray(world?.targets) ? world.targets : (Array.isArray(world?.traffic) ? world.traffic : []);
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

function acquireTargetViaCursor(drv, spec, target) {
  const p = drv.probe();
  const rangeNm = getRangeInfo(drv).rangeNm ?? 6;
  const pres = p.effectivePresentationMode ?? p.presentationMode ?? "HU";
  const pt = ppiCoordForTarget(drv.world().ownship, target, rangeNm, spec.FAR2127_SCREEN_GEOMETRY, pres);
  drv.touch(pt.x, pt.y, "move");
  drv.press("acq");
  return pt;
}

function readArpaList(stateOrObj) {
  if (!stateOrObj || typeof stateOrObj !== "object") return [];
  if (Array.isArray(stateOrObj.arpaTargets)) return stateOrObj.arpaTargets;
  if (Array.isArray(stateOrObj.targets)) return stateOrObj.targets;
  if (Array.isArray(stateOrObj.tracks)) return stateOrObj.tracks;
  if (Array.isArray(stateOrObj.arpa?.targets)) return stateOrObj.arpa.targets;
  if (Array.isArray(stateOrObj.arpaAis?.arpaTargets)) return stateOrObj.arpaAis.arpaTargets;
  return [];
}

function readAlarmIds(drv) {
  const p = drv.probe();
  if (Array.isArray(p.activeAlarmIds)) return p.activeAlarmIds.map(String);
  const info = getAlarmInfo(drv);
  return info.active.map(a => String(typeof a === "string" ? a : (a?.id ?? a?.code ?? a?.type ?? "")));
}

async function walkDirectoryRel(absDir, baseDir = absDir) {
  const out = [];
  if (!existsSync(absDir)) return out;
  const entries = await readdir(absDir, {withFileTypes: true});
  for (const e of entries) {
    const full = path.join(absDir, e.name);
    const rel = path.relative(baseDir, full);
    out.push(rel);
    if (e.isDirectory()) {
      out.push(...await walkDirectoryRel(full, baseDir));
    }
  }
  return out;
}

// ============================================================================
// Tier 3B Tests (T3-023..T3-044)
// ============================================================================

export const TESTS = [
  {
    id: "T3-023",
    name: "Gyro headingSensorFault x Speed speedSensorFault in NU TM + TRUE Vectors + SEA STAB",
    features: ["F14", "F15", "F26"],
    edgeCases: ["E04", "E05"],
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

      setMenuSetting(drv, spec, model, "presentationMode", "NU");
      setMenuSetting(drv, spec, model, "motionMode", "TM");
      setMenuSetting(drv, spec, model, "vectorMode", "TRUE");
      setMenuSetting(drv, spec, model, "speedSource", "LOG");
      drv.tick(2);
      const healthy = drv.probe();
      assert.equal(String(healthy.effectivePresentationMode ?? getPresentationInfo(drv).presentationMode).toUpperCase(), "NU");
      assert.equal(String(healthy.effectiveMotionMode ?? getPresentationInfo(drv).motionMode).toUpperCase(), "TM");
      assert.equal(String(healthy.effectiveVectorMode ?? getArpaInfo(drv).vectorMode).toUpperCase(), "TRUE");

      // E04: Inject Gyro headingSensorFault -> degrades NU TM -> HU RM & TRUE -> REL + raises HDG/GYRO alarm
      drv.fixture("headingSensorFault", true);
      drv.tick(2);
      const hdgLost = drv.probe();
      assert.equal(asBool(hdgLost.hdgValid ?? hdgLost.headingValid), false, "headingSensorFault must invalidate hdgValid (E04)");
      assert.equal(String(hdgLost.effectivePresentationMode ?? hdgLost.presentationMode).toUpperCase(), "HU", "Gyro loss must degrade NU to HU (E04)");
      assert.equal(String(hdgLost.effectiveMotionMode ?? hdgLost.motionMode).toUpperCase(), "RM", "Gyro loss must degrade TM to RM (E04)");
      assert.equal(String(hdgLost.effectiveVectorMode ?? hdgLost.vectorMode).toUpperCase(), "REL", "Gyro loss must force REL vectors (E04)");
      const hdgAlarms = readAlarmIds(drv).join(" ");
      assert.match(hdgAlarms, /GYRO|HDG|HEADING/i, `Gyro loss must raise HDG/GYRO alarm (got "${hdgAlarms}")`);

      // Clear heading fault, inject Speed sensor fault (E05) -> degrades TM -> RM until switched to MAN speed
      drv.fixture("headingSensorFault", false);
      drv.fixture("speedSensorFault", true);
      drv.tick(2);
      const spdLost = drv.probe();
      assert.equal(asBool(spdLost.spdValid ?? spdLost.speedValid), false, "speedSensorFault must invalidate spdValid on LOG (E05)");
      assert.equal(String(spdLost.effectiveMotionMode ?? spdLost.motionMode).toUpperCase(), "RM", "LOG speed loss must degrade TM to RM (E05)");
      const spdAlarms = readAlarmIds(drv).join(" ");
      assert.match(spdAlarms, /SPD|LOG|SPEED/i, `Speed fault must raise LOG/SPD alarm (got "${spdAlarms}")`);

      // Switch speedSource to MAN live -> recovers TM cleanly even while LOG sensor remains faulted
      setMenuSetting(drv, spec, model, "speedSource", "MAN");
      setMenuSetting(drv, spec, model, "manualSpeedKn", 12);
      drv.tick(2);
      const recovered = drv.probe();
      assert.equal(String(recovered.effectiveMotionMode ?? recovered.motionMode).toUpperCase(), "TM", "Switching speedSource to MAN must restore TM (E05)");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-024",
    name: "headingSensorFault x AIS targets (NO CPA/TCPA FOR AIS) x GND STAB",
    features: ["F15", "F30"],
    edgeCases: ["E04"],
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

      setMenuSetting(drv, spec, model, "aisDisplayMode", "ALL");
      setMenuSetting(drv, spec, model, "speedSource", "GPS");
      drv.tick(3);
      const pOk = drv.probe();
      assert.ok((pOk.aisDisplayedCount ?? getAisInfo(drv).count) > 0, "AIS targets must be displayed on coastal fairway");
      assert.match(String(pOk.stabilizationMode ?? getPresentationInfo(drv).stabilization ?? ""), /GND/i, "GPS speedSource must indicate GND STAB");
      assert.equal(asBool(pOk.noCpaTcpaWarning ?? getAisInfo(drv).noCpaTcpaForAis), false, "NO CPA/TCPA FOR AIS warning must be false when sensors healthy");

      // E04: Inject headingSensorFault -> NO CPA/TCPA FOR AIS raised while AIS stays crash-free & canonical
      drv.fixture("headingSensorFault", true);
      drv.tick(3);
      const pFault = drv.probe();
      assert.equal(asBool(pFault.hdgValid ?? pFault.headingValid), false);
      const warningRaised = asBool(pFault.noCpaTcpaWarning ?? getAisInfo(drv).noCpaTcpaForAis)
        || /NO.?CPA|AIS.*CPA|HDG|GYRO/i.test(readAlarmIds(drv).join(" "));
      assert.equal(warningRaised, true, "headingSensorFault with active AIS must raise NO CPA/TCPA FOR AIS warning/alarm (E04)");

      // Clear heading fault -> warning clears cleanly
      drv.fixture("headingSensorFault", false);
      drv.tick(2);
      assert.equal(asBool(drv.probe().hdgValid ?? drv.probe().headingValid), true);
      assert.equal(asBool(drv.probe().noCpaTcpaWarning ?? getAisInfo(drv).noCpaTcpaForAis), false, "NO CPA/TCPA FOR AIS must clear once heading recovers");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-025",
    name: "AZ1 + AZ2 auto-acquisition x 100-TT capacity boundary x 5/10 Past Position dots",
    features: ["F25", "F26"],
    edgeCases: ["E06"],
    async run() {
      const [spec, scenarios, arpaMod, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadArpaAis(),
        loadModel(),
        loadAdapter(),
      ]);

      // Part 1: Direct arpa-ais.mjs 100-TT capacity boundary check (101st manual rejected cleanly)
      const targets105 = [];
      for (let i = 0; i < 105; i++) {
        const az = (i * 3.3) % 360;
        const rng = 1.5 + (i % 10) * 0.6;
        targets105.push({
          mmsi: `57498${String(i + 1).padStart(4, "0")}`,
          name: `STRESS TT ${i + 1}`,
          azDeg: az,
          rangeNm: rng,
          sogKn: 8,
          cogDeg: (az + 180) % 360,
          rcsSqm: 600,
        });
      }
      const stressScen = buildSyntheticFarScenario({
        id: "far2127-e2e-t3025-105tt",
        seed: 302501,
        targets: targets105,
      });
      const world = initialMaritimeWorldState(stressScen);
      const tgts = worldTargets(world);
      assert.equal(tgts.length, 105, "Synthetic stress scenario must contain 105 targets");
      let arpaState = arpaMod.initialFar2127ArpaAisState();
      assertCanonicalJsonValue(arpaState, "initialFar2127ArpaAisState");

      for (let i = 0; i < 100; i++) {
        const t = tgts[i];
        const loc = latLonToLocalNm(world.ownship.lat, world.ownship.lon, t.lat, t.lon);
        const res = arpaMod.acquireFar2127ArpaTarget(arpaState, world, {
          targetId: t.mmsi,
          mmsi: t.mmsi,
          lat: t.lat,
          lon: t.lon,
          rangeNm: loc.rangeNm,
          bearingDeg: loc.bearingDeg,
          source: "MAN",
          mode: "MAN",
          simTick: 1,
        });
        arpaState = res?.state ?? res;
      }
      assert.equal(readArpaList(arpaState).length, 100, "Must acquire exactly 100 ARPA targets");

      // E06: 101st manual acquisition MUST be rejected cleanly with TARGET FULL (MAN)
      const t101 = tgts[100];
      const loc101 = latLonToLocalNm(world.ownship.lat, world.ownship.lon, t101.lat, t101.lon);
      const res101 = arpaMod.acquireFar2127ArpaTarget(arpaState, world, {
        targetId: t101.mmsi,
        mmsi: t101.mmsi,
        lat: t101.lat,
        lon: t101.lon,
        rangeNm: loc101.rangeNm,
        bearingDeg: loc101.bearingDeg,
        source: "MAN",
        mode: "MAN",
        simTick: 2,
      });
      const state101 = res101?.state ?? res101;
      assert.equal(readArpaList(state101).length, 100, "101st manual ARPA acquisition must NOT exceed 100 cap (E06)");
      const fullManFlag = Boolean(
        res101?.ok === false
        || /FULL/i.test(String(res101?.reason ?? res101?.statusCue ?? res101?.alarmId ?? ""))
        || state101?.arpaFullMan
        || state101?.fullMan,
      );
      assert.equal(fullManFlag, true, "101st manual acquisition must raise TARGET FULL (MAN) signal (E06)");
      assertCanonicalJsonValue(state101, "arpaStateAfter101");

      // Part 2: Live session with stress105Targets + fastArpaAcq + AZ1 & AZ2 + Past Posn 5 -> 10 dots
      const scen = scenarios.getFar2127ScenarioById("far2127-open-sea-trial");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);
      drv.fixture("fastArpaAcq", true);
      drv.fixture("stress105Targets", true);
      setMenuSetting(drv, spec, model, "az1Active", "ON");
      setMenuSetting(drv, spec, model, "az2Active", "ON");
      setMenuSetting(drv, spec, model, "pastPosnInterval", "30s");
      setMenuSetting(drv, spec, model, "pastPosnPoints", "5");
      drv.tick(8);
      const p5 = drv.probe();
      assert.ok((p5.arpaCount ?? getArpaInfo(drv).count) <= 100, "Live session ARPA tracks must never exceed 100 (E06)");
      assert.equal(Number(p5.pastPosnPoints), 5);

      setMenuSetting(drv, spec, model, "pastPosnPoints", "10");
      drv.tick(4);
      assert.equal(Number(drv.probe().pastPosnPoints), 10, "Past Position points must switch cleanly from 5 to 10");
      assert.ok((drv.probe().arpaCount ?? getArpaInfo(drv).count) <= 100);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-026",
    name: "Terrain landmass shadow x Tracked TT -> LOST TRGT x GUARD 1/2 intrusion x ALARM ACK",
    features: ["F25", "F32"],
    edgeCases: ["E06", "E07"],
    async run() {
      const [scenarios, arpaMod, model, adapterMod] = await Promise.all([
        loadScenarios(),
        loadArpaAis(),
        loadModel(),
        loadAdapter(),
      ]);

      // Part 1: Direct arpa-ais E07 (shadow -> LOST TRGT) x E06 (100-TT cap with LOST slot & 101st rejection)
      const baseShadow = buildSyntheticIslandShadowScenario(null);
      const extraTraffic = [];
      for (let i = 0; i < 101; i++) {
        const az = 100 + ((i * 2.5) % 240);
        const rng = 1.5 + (i % 10) * 0.5;
        const pos = offsetLatLon(baseShadow.ownship.lat, baseShadow.ownship.lon, az, rng);
        extraTraffic.push({
          id: `t3026-cap-${i + 1}`,
          mmsi: `57496${String(i + 1).padStart(4, "0")}`,
          name: `CAP VESSEL ${i + 1}`,
          lat: pos.lat,
          lon: pos.lon,
          sogKn: 6,
          cogDeg: 180,
          hdgDeg: 180,
          rcsSqm: 500,
          lengthM: 80,
          beamM: 14,
        });
      }
      const shadowScen = {...baseShadow, traffic: [...baseShadow.traffic, ...extraTraffic]};
      const world = initialMaritimeWorldState(shadowScen);
      const bus = projectMaritimeSensorBus(shadowScen, world);
      let arpaState = arpaMod.initialFar2127ArpaAisState();

      const tgts = worldTargets(world);
      const occludedTarget = tgts[0];
      const openTarget = tgts[1];
      assert.ok(openTarget && tgts.length >= 103, "Combined shadow + capacity scenario must have >= 103 targets");
      const locOcc = latLonToLocalNm(world.ownship.lat, world.ownship.lon, occludedTarget.lat, occludedTarget.lon);
      const acqRes = arpaMod.acquireFar2127ArpaTarget(arpaState, world, {
        targetId: occludedTarget.mmsi,
        mmsi: occludedTarget.mmsi,
        lat: occludedTarget.lat,
        lon: occludedTarget.lon,
        rangeNm: locOcc.rangeNm,
        bearingDeg: locOcc.bearingDeg,
        source: "MAN",
        simTick: 1,
      });
      arpaState = acqRes?.state ?? acqRes;
      const track0 = readArpaList(arpaState)[0];
      assert.ok(track0, "Must acquire target before testing landmass shadow loss");

      const radarCfg = {
        rangeNm: 12,
        cpaLimitNm: 1.0,
        tcpaLimitMin: 15,
        guard1Mode: "IN",
        guard1InnerNm: 2.0,
        guard1OuterNm: 4.0,
        guard1StartBrg: 110,
        guard1EndBrg: 160,
        guard2Mode: "OFF",
        fastArpaAcq: true,
      };
      const shadowIds = [occludedTarget.mmsi, track0.sourceId, track0.targetId].filter(Boolean);
      for (let tick = 1; tick <= 25; tick++) {
        const stepped = arpaMod.stepFar2127ArpaAis(arpaState, {
          worldState: world,
          maritimeBus: bus,
          radarState: radarCfg,
          shadowedTargetIds: shadowIds,
          fixtures: {fastArpaAcq: true},
          simTick: tick,
        });
        arpaState = stepped?.state ?? stepped;
      }

      const tracksAfter = readArpaList(arpaState);
      const lostTrack = tracksAfter.find(t =>
        String(t?.status ?? t?.state ?? "").toUpperCase() === "LOST" || t?.lost === true,
      );
      assert.ok(lostTrack, `Shadowed TT must transition to LOST (E07); tracks=${JSON.stringify(tracksAfter)}`);

      // E06 x E07: Fill remaining 99 slots alongside LOST track -> total 100 -> 101st manual acquisition MUST fail TARGET FULL (MAN)
      for (let i = 2; i < 101; i++) {
        const tg = tgts[i];
        const loc = latLonToLocalNm(world.ownship.lat, world.ownship.lon, tg.lat, tg.lon);
        const r = arpaMod.acquireFar2127ArpaTarget(arpaState, world, {
          targetId: tg.mmsi,
          mmsi: tg.mmsi,
          lat: tg.lat,
          lon: tg.lon,
          rangeNm: loc.rangeNm,
          bearingDeg: loc.bearingDeg,
          source: "MAN",
          simTick: 26,
        });
        arpaState = r?.state ?? r;
      }
      assert.equal(readArpaList(arpaState).length, 100, "1 LOST + 99 tracked targets must fill exact 100-TT capacity (E06)");

      const tg101 = tgts[101];
      const loc101 = latLonToLocalNm(world.ownship.lat, world.ownship.lon, tg101.lat, tg101.lon);
      const res101 = arpaMod.acquireFar2127ArpaTarget(arpaState, world, {
        targetId: tg101.mmsi,
        mmsi: tg101.mmsi,
        lat: tg101.lat,
        lon: tg101.lon,
        rangeNm: loc101.rangeNm,
        bearingDeg: loc101.bearingDeg,
        source: "MAN",
        simTick: 27,
      });
      const state101 = res101?.state ?? res101;
      assert.equal(res101?.ok, false, "101st manual acquisition must be rejected when 100-TT table is full (E06)");
      assert.match(
        String(res101?.reason ?? res101?.statusCue ?? ""),
        /FULL/i,
        `101st acquisition rejection must indicate TARGET FULL (MAN), got reason=${res101?.reason}, cue=${res101?.statusCue}`,
      );
      assert.equal(readArpaList(state101).length, 100, "Track table must remain strictly capped at 100 (E06)");

      // Cancelling the LOST track frees its slot so the 101st target acquires cleanly
      const afterCancel = arpaMod.cancelFar2127ArpaTarget(state101, track0.targetId);
      const reAcq = arpaMod.acquireFar2127ArpaTarget(afterCancel?.state ?? afterCancel, world, {
        targetId: tg101.mmsi,
        mmsi: tg101.mmsi,
        lat: tg101.lat,
        lon: tg101.lon,
        rangeNm: loc101.rangeNm,
        bearingDeg: loc101.bearingDeg,
        source: "MAN",
        simTick: 28,
      });
      assert.equal(reAcq?.ok, true, "Cancelling LOST track must free a slot for the 101st target (E06 x E07)");
      assert.equal(readArpaList(reAcq?.state ?? reAcq).length, 100, "Re-acquired table must return to exact 100 tracks");

      // Part 2: Live session Guard 1 intrusion (relative bearing sector) + ALARM ACK buzzer silence
      const scen = scenarios.getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      const traffic0 = worldTargets(drv.world())[0];
      const own = drv.world().ownship;
      const loc0 = latLonToLocalNm(own.lat, own.lon, traffic0.lat, traffic0.lon);
      const relBrg0 = normalizeDeg360(loc0.bearingDeg - (own.hdgDeg ?? 0));
      patchFar2127Settings(drv, model, s => {
        setSetting(s, ["guard1Mode"], "IN", "guard1Mode");
        setSetting(s, ["guard1InnerNm"], Math.max(0.2, Math.round((loc0.rangeNm - 1.5) * 10) / 10), "guard1InnerNm", {optional: true});
        setSetting(s, ["guard1OuterNm"], Math.round((loc0.rangeNm + 2.0) * 10) / 10, "guard1OuterNm", {optional: true});
        setSetting(s, ["guard1StartBrg"], Math.round(normalizeDeg360(relBrg0 - 30)), "guard1StartBrg", {optional: true});
        setSetting(s, ["guard1EndBrg"], Math.round(normalizeDeg360(relBrg0 + 30)), "guard1EndBrg", {optional: true});
      });
      bootToTx(drv, {fastWarmup: true});
      drv.tick(3);
      assert.equal(asBool(drv.probe().guard1Triggered), true, "Guard Zone 1 IN must trigger on intruding vessel");
      assert.equal(asBool(drv.probe().buzzerActive ?? getAlarmInfo(drv).buzzerActive), true, "Guard intrusion must sound buzzer");

      // Acknowledge all queued active alarms via sequential ALARM ACK presses
      const unackedBefore = drv.probe().unackedAlarmCount ?? 1;
      drv.press("alarm_ack");
      assert.ok((drv.probe().unackedAlarmCount ?? 0) < unackedBefore, "First alarm_ack must decrement unackedAlarmCount");
      for (let i = 0; i < 6 && asBool(drv.probe().buzzerActive); i++) {
        drv.press("alarm_ack");
      }
      assert.equal(asBool(drv.probe().buzzerActive ?? getAlarmInfo(drv).buzzerActive), false, "Sequential alarm_ack must silence buzzer");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-027",
    name: "ACQ / TARGET DATA / TARGET CANCEL (short vs long) x 3 Target Data slots",
    features: ["F10", "F25", "F28"],
    edgeCases: [],
    async run() {
      const [spec, scenarios, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-open-sea-trial");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);
      drv.fixture("fastArpaAcq", true);
      assert.equal(stepToRangeNm(drv, 12), 12);

      // Acquire 3 distinct targets via trackball cursor + ACQ key
      const candidates = worldTargets(drv.world()).slice(0, 3);
      assert.ok(candidates.length >= 3, "far2127-open-sea-trial must have >= 3 traffic vessels");
      for (const tgt of candidates) {
        acquireTargetViaCursor(drv, spec, tgt);
        drv.press("target_data");
      }
      drv.tick(6);

      const p3 = drv.probe();
      const count3 = p3.arpaCount ?? getArpaInfo(drv).count;
      assert.ok(count3 >= 3, `Must acquire >= 3 ARPA targets (got ${count3})`);
      const filled = p3.targetDataFilledCount ?? (p3.targetDataSlots ?? []).filter(Boolean).length;
      assert.ok(filled >= 1 && filled <= 3, `Target Data slots must hold 1..3 populated readouts (got ${filled})`);

      // Short press target_cancel (250ms <= 1200ms threshold) -> cancels single selected target
      drv.holdPress("target_cancel", 250);
      const countAfterShort = drv.probe().arpaCount ?? getArpaInfo(drv).count;
      assert.equal(countAfterShort, count3 - 1, `Short target_cancel must remove exactly 1 target (${count3} -> ${countAfterShort})`);

      // Long press target_cancel (1400ms > 1200ms threshold) -> cancels ALL tracked targets
      drv.holdPress("target_cancel", 1400);
      const countAfterLong = drv.probe().arpaCount ?? getArpaInfo(drv).count;
      assert.equal(countAfterLong, 0, `Long target_cancel (>1200ms) must cancel ALL tracked targets (got ${countAfterLong})`);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-028",
    name: "STATIC vs DYNAMIC Trial Maneuver (delay, turnRate, accel) x Non-mutation of live worldState & ARPA",
    features: ["F29"],
    edgeCases: ["E08"],
    async run() {
      const [spec, scenarios, arpaMod, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadArpaAis(),
        loadModel(),
        loadAdapter(),
      ]);

      // Part 1: Independent mathematical cross-check against signal-oracle.mjs
      const own = {lat: 10.5, lon: 106.75, cogDeg: 0, hdgDeg: 0, sogKn: 12};
      const tgtPos = offsetLatLon(own.lat, own.lon, 0, 6.0);
      const tgt = {
        targetId: "T01",
        mmsi: "574930281",
        lat: tgtPos.lat,
        lon: tgtPos.lon,
        dxNm: 0,
        dyNm: 6.0,
        rangeNm: 6.0,
        bearingDeg: 0,
        cogDeg: 180,
        trueCogDeg: 180,
        sogKn: 12,
        trueSogKn: 12,
        status: "tracking",
        stabilized: true,
      };
      const oracleStatic = predictStaticTrialManeuver(
        {cogDeg: 0, hdgDeg: 0, sogKn: 12},
        {dxNm: 0, dyNm: 6.0, cogDeg: 180, sogKn: 12},
        {trialCourseDeg: 45, trialSpeedKn: 12, delayMin: 3},
      );
      const oracleDyn = predictDynamicTrialManeuver(
        {cogDeg: 0, hdgDeg: 0, sogKn: 12},
        {dxNm: 0, dyNm: 6.0, cogDeg: 180, sogKn: 12},
        {trialCourseDeg: 45, trialSpeedKn: 12, delayMin: 3, turnRateDegPerSec: 1.0, accelKnPerSec: 0.05},
      );
      assert.ok(oracleStatic.trialCpaNm > 1.5, "45° starboard alteration must yield safe CPA > 1.5 NM");
      assert.ok(oracleDyn.trialCpaNm < oracleStatic.trialCpaNm, "Dynamic finite turn rate CPA < instantaneous static CPA");

      const initArpa = arpaMod.initialFar2127ArpaAisState();
      const staticOut = arpaMod.computeFar2127TrialManeuver(initArpa, {
        ownship: own,
        trialParams: {mode: "STATIC", courseDeg: 45, trialCourseDeg: 45, speedKn: 12, trialSpeedKn: 12, delayMin: 3},
        arpaTargets: [tgt],
        aisTargets: [],
        cpaLimitNm: 1.0,
        tcpaLimitMin: 20,
      });
      const dynOut = arpaMod.computeFar2127TrialManeuver(initArpa, {
        ownship: own,
        trialParams: {
          mode: "DYNAMIC",
          courseDeg: 45,
          trialCourseDeg: 45,
          speedKn: 12,
          trialSpeedKn: 12,
          delayMin: 3,
          turnRateDegPerSec: 1.0,
          accelKnPerSec: 0.05,
        },
        arpaTargets: [tgt],
        aisTargets: [],
        cpaLimitNm: 1.0,
        tcpaLimitMin: 20,
      });
      assertCanonicalJsonValue(staticOut, "staticTrialOutput");
      assertCanonicalJsonValue(dynOut, "dynamicTrialOutput");
      const sPred = (staticOut.predictions ?? staticOut.targets ?? staticOut.arpaPredictions ?? [])[0];
      const dPred = (dynOut.predictions ?? dynOut.targets ?? dynOut.arpaPredictions ?? [])[0];
      assert.ok(sPred && Number.isFinite(sPred.trialCpaNm ?? sPred.cpaNm), "Static Trial must output numeric trialCpaNm");
      assert.ok(dPred && Number.isFinite(dPred.trialCpaNm ?? dPred.cpaNm), "Dynamic Trial must output numeric trialCpaNm");
      assert.ok(
        Math.abs((sPred.trialCpaNm ?? sPred.cpaNm) - oracleStatic.trialCpaNm) <= 0.15,
        `Static Trial CPA (${sPred.trialCpaNm ?? sPred.cpaNm}) must agree with oracle (${oracleStatic.trialCpaNm})`,
      );
      assert.ok(
        Math.abs((dPred.trialCpaNm ?? dPred.cpaNm) - oracleDyn.trialCpaNm) <= 0.25,
        `Dynamic Trial CPA (${dPred.trialCpaNm ?? dPred.cpaNm}) must agree with oracle (${oracleDyn.trialCpaNm})`,
      );

      // Part 2: E08 Live session non-mutation of worldState & live ARPA targets via live Menu 4 TT•AIS
      const scen = scenarios.getFar2127ScenarioById("far2127-open-sea-trial");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);
      drv.fixture("fastArpaAcq", true);
      acquireTargetViaCursor(drv, spec, worldTargets(drv.world())[0]);
      drv.tick(5);

      const worldBefore = JSON.stringify(drv.world());
      const arpaBefore = JSON.stringify(readArpaList(drv.state()));

      for (const trialMode of ["STATIC", "DYNAMIC"]) {
        setMenuSetting(drv, spec, model, "trialMode", trialMode);
        assert.equal(asBool(drv.probe().trialActive ?? getTrialInfo(drv).active), true, `${trialMode} Trial must activate`);
        assert.equal(String(drv.probe().trialMode ?? getTrialInfo(drv).mode).toUpperCase(), trialMode);
        assert.equal(JSON.stringify(drv.world()), worldBefore, `${trialMode} Trial must NOT mutate live worldState (E08)`);
        assert.equal(JSON.stringify(readArpaList(drv.state())), arpaBefore, `${trialMode} Trial must NOT mutate live ARPA track history (E08)`);
      }

      // Turn Trial OFF -> restores live vectors cleanly
      setMenuSetting(drv, spec, model, "trialMode", "OFF");
      assert.equal(asBool(drv.probe().trialActive ?? getTrialInfo(drv).active), false, "Trial OFF must deactivate Trial");
      assert.equal(JSON.stringify(drv.world()), worldBefore);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-029",
    name: "DYNAMIC Trial Maneuver x Fused [FUSION] TT+AIS dangerous target x Target List 7-key sort",
    features: ["F28", "F29", "F30", "F31"],
    edgeCases: ["E08", "E14"],
    async run() {
      const [spec, scenarios, arpaMod, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadArpaAis(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-open-sea-trial");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);
      drv.fixture("fastArpaAcq", true);
      assert.equal(stepToRangeNm(drv, 12), 12);

      // Enable AIS + Fusion live via Menu 4 TT•AIS and acquire crossing traffic so TT+AIS fuse (E14)
      setMenuSetting(drv, spec, model, "aisDisplayMode", "ALL");
      setMenuSetting(drv, spec, model, "fusionEnabled", "ON");
      for (const tgt of worldTargets(drv.world()).slice(0, 3)) {
        acquireTargetViaCursor(drv, spec, tgt);
      }
      drv.tick(6);

      const pFused = drv.probe();
      assert.ok((pFused.fusionPairCount ?? 0) >= 1, `Collocated TT+AIS targets must fuse (fusionPairCount=${pFused.fusionPairCount})`);

      // Run DYNAMIC Trial Maneuver live without mutating live world (E08)
      const worldBefore = JSON.stringify(drv.world());
      setMenuSetting(drv, spec, model, "trialMode", "DYNAMIC");
      assert.equal(asBool(drv.probe().trialActive), true);
      assert.equal(JSON.stringify(drv.world()), worldBefore, "DYNAMIC Trial with fused targets must not mutate worldState (E08)");

      // Verify sortFar2127TargetList across ALL 7 keys: CPA, TCPA, BCR, BCT, RANGE, SPEED, NAME
      const sampleTargets = [
        {targetId: "T01", name: "CHARLIE", cpaNm: 2.1, tcpaMin: 18.0, bcrNm: 1.5, bctMin: 20.0, rangeNm: 5.0, sogKn: 10.0, speedKn: 10.0},
        {targetId: "T02", name: "ALPHA", cpaNm: 0.3, tcpaMin: 6.5, bcrNm: 0.2, bctMin: 7.0, rangeNm: 2.2, sogKn: 18.5, speedKn: 18.5},
        {targetId: "T03", name: "BRAVO", cpaNm: 1.0, tcpaMin: 11.2, bcrNm: 0.8, bctMin: 12.5, rangeNm: 3.4, sogKn: 14.0, speedKn: 14.0},
      ];
      for (const [sortKey, field] of [
        ["CPA", "cpaNm"],
        ["TCPA", "tcpaMin"],
        ["BCR", "bcrNm"],
        ["BCT", "bctMin"],
        ["RANGE", "rangeNm"],
        ["SPEED", "sogKn"],
        ["NAME", "name"],
      ]) {
        const sorted = arpaMod.sortFar2127TargetList(sampleTargets, sortKey);
        assert.equal(sorted.length, 3, `sortFar2127TargetList(${sortKey}) must preserve all items`);
        if (sortKey === "NAME") {
          assert.deepEqual(sorted.map(t => t.name), ["ALPHA", "BRAVO", "CHARLIE"], "NAME sort must be alphabetical ascending");
        } else if (sortKey === "SPEED") {
          const vals = sorted.map(t => t.sogKn ?? t.speedKn);
          assert.ok(
            (vals[0] >= vals[1] && vals[1] >= vals[2]) || (vals[0] <= vals[1] && vals[1] <= vals[2]),
            `SPEED sort must be monotonic (got ${vals})`,
          );
        } else {
          const vals = sorted.map(t => t[field]);
          assert.ok(vals[0] <= vals[1] && vals[1] <= vals[2], `${sortKey} sort must be ascending (got ${vals})`);
        }
      }

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-030",
    name: "Reference Target (REF / R, up to 5) x SPD: REF (GND STAB) x Moving-ship REF trap",
    features: ["F15", "F27"],
    edgeCases: ["E05"],
    async run() {
      const [spec, arpaMod, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadArpaAis(),
        loadModel(),
        loadAdapter(),
      ]);

      // Part 1: Direct arpa-ais.mjs 5-REF-target cap check (6th rejected cleanly)
      const sixTargets = Array.from({length: 6}, (_, i) => ({
        mmsi: `57493030${i + 1}`,
        name: `STATIONARY BUOY ${i + 1}`,
        azDeg: 30 + i * 45,
        rangeNm: 2.0 + i * 0.4,
        sogKn: 0,
        cogDeg: 0,
        rcsSqm: 400,
      }));
      const refScen = buildSyntheticFarScenario({id: "far2127-e2e-t3030-ref5", seed: 303001, targets: sixTargets});
      const world = initialMaritimeWorldState(refScen);
      let arpaState = arpaMod.initialFar2127ArpaAisState();

      const ids = [];
      for (const t of worldTargets(world)) {
        const loc = latLonToLocalNm(world.ownship.lat, world.ownship.lon, t.lat, t.lon);
        const r = arpaMod.acquireFar2127ArpaTarget(arpaState, world, {
          targetId: t.mmsi,
          mmsi: t.mmsi,
          lat: t.lat,
          lon: t.lon,
          rangeNm: loc.rangeNm,
          bearingDeg: loc.bearingDeg,
          source: "MAN",
          simTick: 1,
        });
        arpaState = r?.state ?? r;
        const tracks = readArpaList(arpaState);
        ids.push(tracks[tracks.length - 1].targetId ?? tracks[tracks.length - 1].id);
      }

      for (let i = 0; i < 5; i++) {
        const r = arpaMod.toggleFar2127RefTarget(arpaState, ids[i]);
        arpaState = r?.state ?? r;
      }
      const refCount5 = readArpaList(arpaState).filter(t => t.referenceTarget || t.isRef || t.isRefTarget).length;
      assert.equal(refCount5, 5, "Must allow designating up to 5 Reference Targets (R)");

      // 6th REF target must be rejected/capped at 5
      const r6 = arpaMod.toggleFar2127RefTarget(arpaState, ids[5]);
      const state6 = r6?.state ?? r6;
      const refCount6 = readArpaList(state6).filter(t => t.referenceTarget || t.isRef || t.isRefTarget).length;
      assert.equal(refCount6, 5, "6th Reference Target designation must be capped cleanly at 5");

      // Part 2: Moving-ship REF trap & E05 speedSensorFault fallback to SPD: REF (GND STAB)
      const movingRefScen = buildSyntheticFarScenario({
        id: "far2127-e2e-t3030-moving-ref",
        seed: 303002,
        ownshipHdgDeg: 0,
        ownshipSogKn: 10,
        targets: [
          {mmsi: "574930309", name: "MOVING REF TRAP", azDeg: 45, rangeNm: 2.5, sogKn: 12, cogDeg: 90, rcsSqm: 900},
        ],
      });
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: movingRefScen});
      bootToTx(drv);
      drv.fixture("fastArpaAcq", true);
      const tMov = worldTargets(drv.world())[0];
      const pt = acquireTargetViaCursor(drv, spec, tMov);
      drv.tick(4);

      // Designate tracked moving vessel as REF via Trackball Right-Click + switch SPD: REF under speedSensorFault (E05)
      drv.touch(pt.x, pt.y, "move");
      drv.press("tb_right");
      assert.ok((drv.probe().refTargetCount ?? 0) >= 1, "Trackball right-click on acquired target must designate REF target");

      drv.fixture("speedSensorFault", true);
      setMenuSetting(drv, spec, model, "speedSource", "REF");
      drv.tick(3);
      const pRef = drv.probe();
      assert.match(String(pRef.stabilizationMode ?? getPresentationInfo(drv).stabilization ?? ""), /GND/i, "SPD: REF must indicate GND STAB (E05)");

      // Direct moving-ship REF computation check via arpaMod
      let mState = arpaMod.initialFar2127ArpaAisState();
      const mWorld = initialMaritimeWorldState(movingRefScen);
      const mBus = projectMaritimeSensorBus(movingRefScen, mWorld);
      const mt = worldTargets(mWorld)[0];
      const mLoc = latLonToLocalNm(mWorld.ownship.lat, mWorld.ownship.lon, mt.lat, mt.lon);
      mState = (arpaMod.acquireFar2127ArpaTarget(mState, mWorld, {
        targetId: mt.mmsi,
        mmsi: mt.mmsi,
        lat: mt.lat,
        lon: mt.lon,
        rangeNm: mLoc.rangeNm,
        bearingDeg: mLoc.bearingDeg,
        source: "MAN",
        simTick: 1,
      }))?.state ?? mState;
      const mTrackId = readArpaList(mState)[0].targetId;
      mState = (arpaMod.toggleFar2127RefTarget(mState, mTrackId))?.state ?? mState;
      const mStep = arpaMod.stepFar2127ArpaAis(mState, {
        worldState: mWorld,
        maritimeBus: mBus,
        radarState: {rangeNm: 6, speedSource: "REF", fastArpaAcq: true},
        shadowedTargetIds: [],
        fixtures: {fastArpaAcq: true},
        simTick: 3,
      });
      mState = mStep?.state ?? mStep;
      assertCanonicalJsonValue(mState, "movingRefArpaState");
      assert.ok(mState.refSolution && mState.refSolution.valid === true, "Moving-ship REF must produce valid refSolution");
      assert.equal(
        mState.refSolution.movingDistortion,
        true,
        "Designating a 12-kn moving vessel as REF must flag refSolution.movingDistortion === true",
      );
      assert.ok(
        Number.isFinite(mState.refSolution.distortionKn) && mState.refSolution.distortionKn > 5,
        `Moving-ship REF distortionKn must exceed 5 kn (got ${mState.refSolution.distortionKn})`,
      );
      assert.ok(
        Number.isFinite(mState.refSolution.sogKn) && Math.abs(mState.refSolution.sogKn - 10) > 2,
        `Moving-ship REF trap must distort ground speed away from true 10 kn ownship speed (got ${mState.refSolution.sogKn} kn)`,
      );

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-031",
    name: "stress1000Ais (1000 cap) x AIS Range/Sector/Class Filters x [FUSION] TT vs AIS priority",
    features: ["F30", "F31"],
    edgeCases: ["E14"],
    async run() {
      const [spec, scenarios, arpaMod, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadArpaAis(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-open-sea-trial");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);
      drv.fixture("fastArpaAcq", true);
      drv.fixture("stress1000Ais", true);

      setMenuSetting(drv, spec, model, "aisDisplayMode", "ALL");
      setMenuSetting(drv, spec, model, "aisFilterRangeNm", 24);
      setMenuSetting(drv, spec, model, "fusionEnabled", "ON");
      setMenuSetting(drv, spec, model, "fusionPriority", "TT");
      drv.tick(3);

      // E14: 1000-target AIS cap with TARGET-FULL and zero crash
      const pFull = drv.probe();
      const countStress = pFull.aisDisplayedCount ?? getAisInfo(drv).count;
      assert.ok(countStress > 10 && countStress <= 1000, `stress1000Ais must cap cleanly at <= 1000 targets (got ${countStress})`);
      assert.equal(asBool(pFull.aisTargetFull ?? getAisInfo(drv).fullAlarm), true, "stress1000Ais must assert AIS TARGET-FULL flag (E14)");

      // Turn off stress fixture and switch to "FILT" mode so AIS Range Filter (24 -> 2 NM) strictly applies
      drv.fixture("stress1000Ais", false);
      setMenuSetting(drv, spec, model, "aisDisplayMode", "FILT");
      setMenuSetting(drv, spec, model, "aisFilterRangeNm", 24);
      drv.tick(2);
      const count24 = drv.probe().aisDisplayedCount ?? getAisInfo(drv).count;
      assert.ok(count24 > 0, `AIS FILT mode at 24 NM must display scenario targets (got ${count24})`);
      setMenuSetting(drv, spec, model, "aisFilterRangeNm", 2);
      drv.tick(2);
      const count2 = drv.probe().aisDisplayedCount ?? getAisInfo(drv).count;
      assert.ok(count2 < count24, `Tightening AIS range filter 24->2 NM in FILT mode must reduce displayed AIS count (${count2} < ${count24})`);

      // Verify AIS Range, Sector, and Class filters in "FILT" mode via arpaMod.stepFar2127ArpaAis
      const fWorld = initialMaritimeWorldState(scen);
      const fBus = projectMaritimeSensorBus(scen, fWorld);
      const baseAis = arpaMod.initialFar2127ArpaAisState();
      const resFilt24 = arpaMod.stepFar2127ArpaAis(
        {...baseAis, ais: {...baseAis.ais, displayMode: "FILT", filterRangeNm: 24}},
        {worldState: fWorld, maritimeBus: fBus, radarState: {rangeNm: 12}, simTick: 1},
      );
      const resFilt2 = arpaMod.stepFar2127ArpaAis(
        {...baseAis, ais: {...baseAis.ais, displayMode: "FILT", filterRangeNm: 2}},
        {worldState: fWorld, maritimeBus: fBus, radarState: {rangeNm: 12}, simTick: 1},
      );
      const resSector = arpaMod.stepFar2127ArpaAis(
        {
          ...baseAis,
          ais: {
            ...baseAis.ais,
            displayMode: "FILT",
            filterRangeNm: 24,
            filterSector: {enabled: true, startBrgDeg: 0, endBrgDeg: 90, bearingRef: "T", fullCircle: false},
          },
        },
        {worldState: fWorld, maritimeBus: fBus, radarState: {rangeNm: 12}, simTick: 1},
      );
      const resClassA = arpaMod.stepFar2127ArpaAis(
        {...baseAis, ais: {...baseAis.ais, displayMode: "FILT", filterRangeNm: 24, filterClasses: ["A"]}},
        {worldState: fWorld, maritimeBus: fBus, radarState: {rangeNm: 12}, simTick: 1},
      );
      const resClassB = arpaMod.stepFar2127ArpaAis(
        {...baseAis, ais: {...baseAis.ais, displayMode: "FILT", filterRangeNm: 24, filterClasses: ["B"]}},
        {worldState: fWorld, maritimeBus: fBus, radarState: {rangeNm: 12}, simTick: 1},
      );
      assert.ok(resFilt24.ais.displayedCount >= 5, `FILT 24 NM baseline must show >= 5 AIS targets (got ${resFilt24.ais.displayedCount})`);
      assert.ok(resFilt2.ais.displayedCount < resFilt24.ais.displayedCount, `FILT 2 NM must filter distant AIS (${resFilt2.ais.displayedCount} < ${resFilt24.ais.displayedCount})`);
      assert.ok(
        resSector.ais.displayedCount >= 1 && resSector.ais.displayedCount < resFilt24.ais.displayedCount,
        `FILT Sector 0..90°T must retain in-sector and drop out-of-sector AIS (${resSector.ais.displayedCount} of ${resFilt24.ais.displayedCount})`,
      );
      assert.equal(resClassA.ais.displayedCount, resFilt24.ais.displayedCount, "FILT Class A must keep all Class A scenario vessels");
      assert.ok(
        resClassB.ais.displayedCount < resClassA.ais.displayedCount,
        `FILT Class B only must exclude safe Class A vessels (${resClassB.ais.displayedCount} < ${resClassA.ais.displayedCount})`,
      );

      // Restore 24 NM & ALL display mode, acquire collocated TT+AIS pair, toggle fusionPriority TT <-> AIS
      setMenuSetting(drv, spec, model, "aisFilterRangeNm", 24);
      setMenuSetting(drv, spec, model, "aisDisplayMode", "ALL");
      assert.equal(stepToRangeNm(drv, 12), 12);
      acquireTargetViaCursor(drv, spec, worldTargets(drv.world())[0]);
      drv.tick(5);

      for (const prio of ["TT", "AIS"]) {
        setMenuSetting(drv, spec, model, "fusionPriority", prio);
        drv.tick(1);
        const p = drv.probe();
        assert.equal(String(p.fusionPriority ?? getAisInfo(drv).fusionPriority).toUpperCase(), prio, `Fusion priority must switch to ${prio}`);
        assert.ok((p.fusionPairCount ?? 0) >= 1, `Fusion pair must stay associated under ${prio} priority (E14)`);
      }

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-032",
    name: "PM-31 (pmDegraded -10 dB) x GUARD 1/2 x WATCH alarm 0:00 freeze priority queue",
    features: ["F32", "F33"],
    edgeCases: ["E07", "E13"],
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
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      const traffic0 = worldTargets(drv.world())[0];
      const own = drv.world().ownship;
      const loc0 = latLonToLocalNm(own.lat, own.lon, traffic0.lat, traffic0.lon);
      const relBrg0 = normalizeDeg360(loc0.bearingDeg - (own.hdgDeg ?? 0));

      // Configure PM-31, Guard 1 IN (relative sector), and Watch Alarm ("6m") before boot
      patchFar2127Settings(drv, model, s => {
        setSetting(s, ["pm31Mode"], "ON", "pm31Mode");
        setSetting(s, ["watchAlarmIntervalMin"], "6m", "watchAlarmIntervalMin");
        setSetting(s, ["guard1Mode"], "IN", "guard1Mode");
        setSetting(s, ["guard1InnerNm"], Math.max(0.2, Math.round((loc0.rangeNm - 1.5) * 10) / 10), "guard1InnerNm", {optional: true});
        setSetting(s, ["guard1OuterNm"], Math.round((loc0.rangeNm + 2.0) * 10) / 10, "guard1OuterNm", {optional: true});
        setSetting(s, ["guard1StartBrg"], Math.round(normalizeDeg360(relBrg0 - 45)), "guard1StartBrg", {optional: true});
        setSetting(s, ["guard1EndBrg"], Math.round(normalizeDeg360(relBrg0 + 45)), "guard1EndBrg", {optional: true});
      });
      bootToTx(drv, {fastWarmup: true});
      drv.tick(1);

      // Healthy PM-31 arc baseline
      const healthyGrid = evalFar2127GridStrict(signal.evaluateFar2127PolarEchoGrid, {
        worldState: drv.world(),
        scenario: scen,
        radarState: probeToRadarState(drv),
        seed: scen.seed,
      });

      // Enable pmDegraded (-10 dB) -> PM-31 arc drops materially & pm31Degraded=true
      drv.fixture("pmDegraded", true);
      drv.tick(1);
      const degradedGrid = evalFar2127GridStrict(signal.evaluateFar2127PolarEchoGrid, {
        worldState: drv.world(),
        scenario: scen,
        radarState: probeToRadarState(drv),
        seed: scen.seed,
      });
      assert.equal(asBool(drv.probe().pm31Degraded), true, "pmDegraded fixture must flag pm31Degraded=true");
      assert.ok(
        degradedGrid.pmArcLevel < healthyGrid.pmArcLevel,
        `pmDegraded (-10 dB) must lower pmArcLevel (${degradedGrid.pmArcLevel} < ${healthyGrid.pmArcLevel})`,
      );

      // E13: Advance fastWatchTimer until Watch reaches 0:00 red freeze concurrently with Guard/PM alarms
      drv.fixture("fastWatchTimer", true);
      for (let i = 0; i < 40 && !asBool(drv.probe().watchExpired); i++) {
        drv.tick(2);
      }
      const pFrozen = drv.probe();
      assert.equal(asBool(pFrozen.watchExpired), true, "Watch Alarm must expire under fastWatchTimer (E13)");
      assert.equal(pFrozen.watchRemainingSec, 0, "Expired Watch Alarm must freeze at 0:00 (E13)");
      assert.equal(asBool(pFrozen.watchDisplayFrozen), true, "Expired Watch Alarm must assert watchDisplayFrozen (E13)");
      assert.ok((pFrozen.activeAlarmCount ?? readAlarmIds(drv).length) >= 2, "Multiple concurrent alarms must queue cleanly");

      // E07/E13: sequential alarm_ack acknowledges queued alarms & silences buzzer; watch box right-click clears 0:00 freeze
      const unackedBefore = drv.probe().unackedAlarmCount ?? 1;
      drv.press("alarm_ack");
      assert.ok((drv.probe().unackedAlarmCount ?? 0) < unackedBefore, "First alarm_ack must decrement unackedAlarmCount");
      for (let i = 0; i < 8 && asBool(drv.probe().buzzerActive); i++) {
        drv.press("alarm_ack");
      }
      assert.equal(asBool(drv.probe().buzzerActive), false, "Sequential alarm_ack must silence buzzer");
      drv.clickScreenBox("watch", spec.FAR2127_SCREEN_BOXES, {button: "right"});
      const pReset = drv.probe();
      assert.equal(asBool(pReset.watchDisplayFrozen), false, "Watch box reset must clear 0:00 red freeze (E13)");
      assert.ok((pReset.watchRemainingSec ?? 0) > 0, "Watch countdown must restart > 0 after reset (E13)");

      // E07: Shadowed ARPA target -> LOST TRGT queued alongside PM-31 (pmDegraded) & Watch 0:00 freeze in priority order
      const lWorld = initialMaritimeWorldState(scen);
      const lBus = projectMaritimeSensorBus(scen, lWorld);
      let lState = arpaMod.initialFar2127ArpaAisState();
      const lTarget = worldTargets(lWorld)[0];
      const lLoc = latLonToLocalNm(lWorld.ownship.lat, lWorld.ownship.lon, lTarget.lat, lTarget.lon);
      lState = (arpaMod.acquireFar2127ArpaTarget(lState, lWorld, {
        targetId: lTarget.mmsi,
        mmsi: lTarget.mmsi,
        lat: lTarget.lat,
        lon: lTarget.lon,
        rangeNm: lLoc.rangeNm,
        bearingDeg: lLoc.bearingDeg,
        source: "MAN",
        simTick: 1,
      }))?.state ?? lState;
      const lTrack0 = readArpaList(lState)[0];
      assert.ok(lTrack0, "T3-032 must acquire an ARPA target before testing E07 LOST TRGT priority");
      const lShadowIds = [lTarget.mmsi, lTrack0.sourceId, lTrack0.targetId].filter(Boolean);
      lState = arpaMod.configureFar2127WatchAlarm(lState, {enabled: true, intervalMin: 6});
      for (let k = 1; k <= 40; k++) {
        const stepped = arpaMod.stepFar2127ArpaAis(lState, {
          worldState: lWorld,
          maritimeBus: lBus,
          radarState: {rangeNm: 12, fastArpaAcq: true},
          shadowedTargetIds: lShadowIds,
          fixtures: {fastArpaAcq: true, pmDegraded: true, fastWatchTimer: true},
          simTick: k,
        });
        lState = stepped?.state ?? stepped;
      }
      const lostEntry = readArpaList(lState).find(t => String(t?.status ?? "").toUpperCase() === "LOST");
      assert.ok(lostEntry, "Shadowed target must enter LOST status (E07)");
      const q = lState.alarms?.queue ?? [];
      const lostAlarm = q.find(a => a.id === "ttLost" || /LOST/i.test(`${a.id} ${a.text}`));
      const pmAlarm = q.find(a => a.id === "pmDegraded" || /PM/i.test(`${a.id} ${a.text}`));
      const watchAlarm = q.find(a => a.category === "WATCH" || /WATCH/i.test(`${a.id} ${a.text}`));
      assert.ok(lostAlarm, `LOST TRGT alarm must be active in queue (E07); queue=${JSON.stringify(q.map(a => a.id))}`);
      assert.ok(pmAlarm, "pmDegraded alarm must be active concurrently in queue");
      assert.ok(watchAlarm, "watchFreeze alarm must be active concurrently in queue (E13)");
      assert.ok(
        lostAlarm.priority < pmAlarm.priority && pmAlarm.priority < watchAlarm.priority,
        `Priority queue must rank LOST (${lostAlarm.priority}) < PM (${pmAlarm.priority}) < WATCH (${watchAlarm.priority})`,
      );
      const unackedPreAck = lState.alarms.unackedCount;
      const ackedState = arpaMod.acknowledgeFar2127Alarm(lState, lostAlarm.id);
      assert.ok(
        (ackedState?.state ?? ackedState).alarms.unackedCount < unackedPreAck,
        "Acknowledging LOST TRGT must decrement unackedCount (E07)",
      );

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-033",
    name: "Live RCU-014 <-> RCU-015 console switch mid-operation x Trackball + SXGA box full parity",
    features: ["F05", "F06", "F11"],
    edgeCases: [],
    async run() {
      const [spec, scenarios, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);

      assert.equal(getRcuVariant(drv), "RCU-014", "Default control unit must start as RCU-014");
      drv.switchRcu();
      assert.equal(getRcuVariant(drv), "RCU-015", "rcu_switch must live-switch deck to RCU-015");

      // Operate exclusively via Trackball + SXGA boxes in RCU-015 mode
      const rangeBefore = getRangeInfo(drv).rangeNm;
      drv.clickScreenBox("range", spec.FAR2127_SCREEN_BOXES, {button: "left"});
      assert.notEqual(getRangeInfo(drv).rangeNm, rangeBefore, "SXGA range box left-click must change range in RCU-015");

      const modeBefore = drv.probe().presentationMode;
      drv.clickScreenBox("mode", spec.FAR2127_SCREEN_BOXES, {button: "left"});
      assert.notEqual(drv.probe().presentationMode, modeBefore, "SXGA mode box must cycle presentation mode in RCU-015");

      drv.clickScreenBox("ebl1", spec.FAR2127_SCREEN_BOXES, {button: "left"});
      assert.equal(asBool(drv.probe().ebl1Active), true, "SXGA ebl1 box must activate EBL1 in RCU-015");

      drv.clickScreenBox("vrm1", spec.FAR2127_SCREEN_BOXES, {button: "left"});
      assert.equal(asBool(drv.probe().vrm1Active), true, "SXGA vrm1 box must activate VRM1 in RCU-015");

      // Open Menu via left-click on menu box, close via right-click (menu.close per Guidance Box)
      drv.clickScreenBox("menu", spec.FAR2127_SCREEN_BOXES, {button: "left"});
      assert.equal(getMenuInfo(drv).open, true, "SXGA menu box left-click must open Main Menu in RCU-015");
      drv.clickScreenBox("menu", spec.FAR2127_SCREEN_BOXES, {button: "right"});
      assert.equal(getMenuInfo(drv).open, false, "SXGA menu box right-click (menu.close) must close Main Menu in RCU-015");

      // Switch back to RCU-014
      drv.switchRcu();
      assert.equal(getRcuVariant(drv), "RCU-014", "Second rcu_switch must restore RCU-014");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-034",
    name: "RCU-014 <-> RCU-015 switch x Preserves active ARPA tracks, EBL/VRM, range & world clock",
    features: ["F05"],
    edgeCases: [],
    async run() {
      const [spec, scenarios, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-open-sea-trial");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);
      drv.fixture("fastArpaAcq", true);
      assert.equal(stepToRangeNm(drv, 12), 12);

      drv.press("ebl_on");
      drv.rotate("ebl", 10);
      drv.press("vrm_on");
      drv.rotate("vrm", 8);
      acquireTargetViaCursor(drv, spec, worldTargets(drv.world())[0]);
      drv.tick(5);

      const worldSnap = JSON.stringify(drv.world());
      const pBefore = drv.probe();
      assert.ok((pBefore.arpaCount ?? getArpaInfo(drv).count) >= 1, "Must have >=1 active ARPA track before RCU switch");

      // RCU-014 -> RCU-015 -> RCU-014 without mutating radar/ARPA/measurement/world state
      for (const expectedRcu of ["RCU-015", "RCU-014"]) {
        drv.switchRcu();
        assert.equal(getRcuVariant(drv), expectedRcu);
        const pNow = drv.probe();
        assert.equal(JSON.stringify(drv.world()), worldSnap, `RCU switch to ${expectedRcu} must NOT mutate worldState`);
        assert.equal(pNow.arpaCount, pBefore.arpaCount, `RCU switch to ${expectedRcu} must preserve ARPA track count`);
        assert.equal(pNow.rangeNm, pBefore.rangeNm, `RCU switch to ${expectedRcu} must preserve range scale`);
        assert.equal(pNow.ebl1Deg, pBefore.ebl1Deg, `RCU switch to ${expectedRcu} must preserve EBL1 bearing`);
        assert.equal(pNow.vrm1Nm, pBefore.vrm1Nm, `RCU switch to ${expectedRcu} must preserve VRM1 range`);
        assert.equal(getPowerMode(drv), "transmit", `RCU switch to ${expectedRcu} must preserve TX state`);
      }

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-035",
    name: "Settings export/import (encodeFar2127Settings/decodeFar2127Settings) x Power cycle & Replay determinism",
    features: ["F01", "F37"],
    edgeCases: ["E16"],
    async run() {
      const [spec, scenarios, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-coastal-fairway");
      const drv1 = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv1);

      // Customize diverse settings live in TX via keys & Main Menu
      assert.equal(stepToRangeNm(drv1, 12), 12);
      setMenuSetting(drv1, spec, model, "colorPalette", "NIGHT-BLU");
      setMenuSetting(drv1, spec, model, "language", "vi");
      drv1.press("ebl_on");
      drv1.rotate("ebl", 9);
      drv1.press("vrm_on");
      drv1.rotate("vrm", 6);

      const exported = model.encodeFar2127Settings(drv1.state());
      const decoded = model.decodeFar2127Settings(exported);
      const plainRestored = unwrapSettingsObject(decoded);
      assert.ok(plainRestored, "Exported settings must decode cleanly");

      // Power OFF (> 3000ms hold)
      drv1.powerOff();
      assert.equal(getPowerMode(drv1), "off", "powerOff (>3000ms) must power down unit");
      drv1.verifyReplay();

      // Fresh OFF session restores decoded settings before powering ON
      const drv2 = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      drv2.restoreSettings(plainRestored);
      bootToTx(drv2);
      const p2 = drv2.probe();
      assert.equal(p2.rangeNm, 12, "Restored rangeNm must equal 12 NM");
      assert.equal(String(p2.paletteId).toUpperCase(), "NIGHT-BLU", "Restored paletteId must equal NIGHT-BLU");
      assert.equal(p2.language, "vi", "Restored language must equal 'vi'");
      drv2.verifyReplay();

      // E16: Fail-closed rejection of tampered / malicious payloads
      assertCodecRejects(model.decodeFar2127Settings, null, "null payload");
      assertCodecRejects(model.decodeFar2127Settings, '{"__proto__":{"polluted":true}}', "__proto__ JSON");
      assertCodecRejects(model.decodeFar2127Settings, '{"constructor":{"prototype":{"x":1}}}', "constructor JSON");
      assertCodecRejects(model.decodeFar2127Settings, {unknownEvilKey: 999}, "unknown key");
      const oversized = {};
      for (let i = 0; i < 260; i++) oversized[`k_${i}`] = i;
      assertCodecRejects(model.decodeFar2127Settings, oversized, ">256 keys");
      if (typeof exported === "string") {
        const tampered = JSON.parse(exported);
        if (typeof tampered.contentFingerprint === "string") {
          tampered.contentFingerprint = "f0-fnv1a32-deadbeef";
          assertCodecRejects(model.decodeFar2127Settings, JSON.stringify(tampered), "tampered contentFingerprint");
        }
      }
    },
  },

  {
    id: "T3-036",
    name: "fastWarmup / skipWarmup fixtures x Replay envelope contentFingerprint & finalSessionHash stability",
    features: ["F02", "F37"],
    edgeCases: ["E16"],
    async run() {
      const [scenarios, adapterMod] = await Promise.all([
        loadScenarios(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-coastal-fairway");

      function runScript(useSkip) {
        const s = createFarSingleDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
        s.powerOnToTransmit({fastWarmup: !useSkip, skipWarmup: useSkip});
        s.press("range_plus");
        s.rotate("gain", 5);
        s.tick(6);
        return s;
      }

      // Bit-identical determinism for both fastWarmup and skipWarmup single-device sessions
      for (const useSkip of [false, true]) {
        const dA = runScript(useSkip);
        const dB = runScript(useSkip);
        const envA = createReplayEnvelope(dA.session);
        const envB = createReplayEnvelope(dB.session);
        assert.equal(envA.envelopeVersion, REPLAY_ENVELOPE_VERSION, "envelopeVersion must equal 7");
        assert.equal(envA.contentFingerprint, envB.contentFingerprint, `contentFingerprint must be deterministic (skipWarmup=${useSkip})`);
        assert.equal(envA.finalSessionHash, envB.finalSessionHash, `finalSessionHash must be deterministic (skipWarmup=${useSkip})`);
        assert.equal(dA.verifyReplay().hash, sessionHash(dB.session));

        // E16: Every replay envelope tamper MUST throw fail-closed
        const badFp = structuredClone(envA);
        badFp.contentFingerprint = "f0-fnv1a32-00000000";
        assert.throws(() => replay(adapterMod.FAR2127_ADAPTER, scen, badFp), "Tampered contentFingerprint must throw");

        const badHash = structuredClone(envA);
        badHash.finalSessionHash = "f0-fnv1a32-ffffffff";
        assert.throws(() => replay(adapterMod.FAR2127_ADAPTER, scen, badHash), "Tampered finalSessionHash must throw");

        const logKey = Array.isArray(envA.events) ? "events" : "history";
        assert.ok(Array.isArray(envA[logKey]) && envA[logKey].length > 0, "Replay envelope must contain non-empty event log");

        const badTick = structuredClone(envA);
        badTick[logKey][0].tick += 99;
        assert.throws(() => replay(adapterMod.FAR2127_ADAPTER, scen, badTick), "Tampered event[0].tick must throw");

        const badSeq = structuredClone(envA);
        badSeq[logKey][0].seq += 1;
        assert.throws(() => replay(adapterMod.FAR2127_ADAPTER, scen, badSeq), "Tampered event[0].seq must throw");
      }
    },
  },

  {
    id: "T3-037",
    name: "3-Device Bridge Sync (FCV-588 + MDC-2060 + FAR-2127) x Synchronized bridge ticks & device isolation",
    features: ["F35"],
    edgeCases: ["E02"],
    async run() {
      const [adapterMod] = await Promise.all([loadAdapter()]);
      const adapters = [FCV588_ADAPTER, MDC2060_ADAPTER, adapterMod.FAR2127_ADAPTER];
      const drv = createFarBridgeDriver({
        adapters,
        scenario: DEFAULT_BRIDGE_WORLD_SCENARIO,
        targetId: adapterMod.FAR2127_ADAPTER.id,
      });

      assert.equal(BRIDGE_RUNTIME_VERSION, 1);
      assert.deepEqual(drv.bridge.deviceOrder, [FCV588_ADAPTER.id, MDC2060_ADAPTER.id, adapterMod.FAR2127_ADAPTER.id]);

      // E02: Advance 10 synchronized bridge ticks while FAR-2127 is OFF
      assert.equal(getPowerMode(drv, adapterMod.FAR2127_ADAPTER.id), "off");
      drv.tick(10);
      assert.equal(drv.world().simTick, 10, "Shared maritime world must advance to tick 10 while FAR-2127 is OFF (E02)");
      assert.equal(drv.bus().simTick, 10, "Shared sensorBus must stay synchronized at tick 10");

      // Operate FAR-2127 only -> FCV-588 and MDC-2060 states MUST remain byte-identical
      const fcvSnap1 = fingerprint(drv.state(FCV588_ADAPTER.id));
      const mdcSnap1 = fingerprint(drv.state(MDC2060_ADAPTER.id));
      drv.fixture("skipWarmup", true, adapterMod.FAR2127_ADAPTER.id);
      drv.holdPress("power", 150, adapterMod.FAR2127_ADAPTER.id);
      drv.press("stby_tx", adapterMod.FAR2127_ADAPTER.id);
      drv.press("range_plus", adapterMod.FAR2127_ADAPTER.id);
      assert.equal(fingerprint(drv.state(FCV588_ADAPTER.id)), fcvSnap1, "FAR-2127 inputs must NEVER mutate FCV-588 state");
      assert.equal(fingerprint(drv.state(MDC2060_ADAPTER.id)), mdcSnap1, "FAR-2127 inputs must NEVER mutate MDC-2060 state");

      // Operate FCV-588 and MDC-2060 only -> FAR-2127 state MUST remain byte-identical
      const farSnap1 = fingerprint(drv.state(adapterMod.FAR2127_ADAPTER.id));
      drv.holdPress("power", 150, FCV588_ADAPTER.id);
      drv.press("range", FCV588_ADAPTER.id);
      drv.fixture("skipPreheat", true, MDC2060_ADAPTER.id);
      drv.holdPress("power", 150, MDC2060_ADAPTER.id);
      drv.press("stby_tx", MDC2060_ADAPTER.id);
      assert.equal(fingerprint(drv.state(adapterMod.FAR2127_ADAPTER.id)), farSnap1, "FCV-588 & MDC-2060 inputs must NEVER mutate FAR-2127 state");

      // Tick all 3 active devices synchronously and confirm all 3 canonical states
      drv.tick(10);
      assert.equal(drv.world().simTick, 20);
      for (const a of adapters) {
        drv.assertCanonicalState(a.id);
      }
      drv.verifyReplay();
    },
  },

  {
    id: "T3-038",
    name: "3-Device Bridge Sync x createBridgeReplay & replayBridgeSession exact finalBridgeHash + tamper fail-closed",
    features: ["F35"],
    edgeCases: [],
    async run() {
      const [adapterMod] = await Promise.all([loadAdapter()]);
      const adapters = [FCV588_ADAPTER, MDC2060_ADAPTER, adapterMod.FAR2127_ADAPTER];
      const drv = createFarBridgeDriver({
        adapters,
        scenario: DEFAULT_BRIDGE_WORLD_SCENARIO,
        targetId: adapterMod.FAR2127_ADAPTER.id,
      });

      // Interleaved 3-device bridge operations using exact adapter control IDs
      drv.holdPress("power", 150, FCV588_ADAPTER.id);
      drv.press("range", FCV588_ADAPTER.id);
      drv.fixture("skipPreheat", true, MDC2060_ADAPTER.id);
      drv.holdPress("power", 150, MDC2060_ADAPTER.id);
      drv.press("stby_tx", MDC2060_ADAPTER.id);
      drv.press("range_up", MDC2060_ADAPTER.id);
      drv.powerOnToTransmit({fastWarmup: true, id: adapterMod.FAR2127_ADAPTER.id});
      drv.press("range_plus", adapterMod.FAR2127_ADAPTER.id);
      drv.press("ebl_on", adapterMod.FAR2127_ADAPTER.id);
      drv.switchRcu(adapterMod.FAR2127_ADAPTER.id);
      drv.tick(20);

      const env = createBridgeReplay(drv.bridge);
      assert.equal(env.bridgeVersion, BRIDGE_RUNTIME_VERSION);
      assert.deepEqual(env.deviceOrder, [FCV588_ADAPTER.id, MDC2060_ADAPTER.id, adapterMod.FAR2127_ADAPTER.id]);

      const restored = replayBridgeSession(adapters, DEFAULT_BRIDGE_WORLD_SCENARIO, env);
      assert.equal(bridgeSessionHash(restored), env.finalBridgeHash, "replayBridgeSession must match exact finalBridgeHash");
      assert.deepEqual(restored.maritimeWorld, drv.world(), "Replayed maritimeWorld must be identical");
      for (const a of adapters) {
        assert.deepEqual(restored.devices[a.id].deviceState, drv.state(a.id), `Replayed state for ${a.id} must be identical`);
      }

      // Tamper rejection checks
      const badHash = structuredClone(env);
      badHash.finalBridgeHash = "f0-fnv1a32-deadbeef";
      assert.throws(() => replayBridgeSession(adapters, DEFAULT_BRIDGE_WORLD_SCENARIO, badHash), "Tampered finalBridgeHash must throw");

      const badFp = structuredClone(env);
      badFp.contentFingerprint = "f0-fnv1a32-12345678";
      assert.throws(() => replayBridgeSession(adapters, DEFAULT_BRIDGE_WORLD_SCENARIO, badFp), "Tampered contentFingerprint must throw");

      const badOrder = structuredClone(env);
      badOrder.deviceOrder = [...badOrder.deviceOrder].reverse();
      assert.throws(() => replayBridgeSession(adapters, DEFAULT_BRIDGE_WORLD_SCENARIO, badOrder), "Tampered deviceOrder must throw");
    },
  },

  {
    id: "T3-039",
    name: "$RATTM/$RATTD/$RAOSD/$RARSD/$RAALR NMEA checksum validation x Core protocol bounds & Electron isolation",
    features: ["F35", "F38"],
    edgeCases: ["E17", "E18"],
    async run() {
      const [arpaMod, adapterMod] = await Promise.all([
        loadArpaAis(),
        loadAdapter(),
      ]);

      // 1) Validate all 5 FAR-2127 $RA* NMEA sentences via BOTH core & independent XOR oracle
      const sentences = arpaMod.encodeFar2127NmeaSentences({
        ownship: {hdgDeg: 45.2, cogDeg: 46.0, sogKn: 12.4, stwKn: 12.0, setDeg: 180, driftKn: 0.4},
        radarState: {
          rangeNm: 6.0,
          rangeUnit: "NM",
          presentationMode: "NU",
          ebl1Deg: 120.5,
          vrm1Nm: 2.35,
          ebl2Deg: 240.0,
          vrm2Nm: 4.10,
          cursorRangeNm: 3.12,
          cursorBearingDeg: 88.4,
          speedSource: "LOG",
          hdgValid: true,
        },
        arpaTargets: [
          {
            targetId: "T01",
            targetNumber: 1,
            name: "MV TEST",
            rangeNm: 3.5,
            bearingDeg: 92.4,
            sogKn: 11.2,
            cogDeg: 270.0,
            cpaNm: 0.65,
            tcpaMin: 12.4,
            status: "tracking",
            referenceTarget: false,
          },
        ],
        alarms: [
          {id: "CPA_TCPA", code: "001", active: true, acked: false, message: "CPA/TCPA ALARM"},
        ],
        simTick: 42,
      });

      assert.ok(Array.isArray(sentences) && sentences.length >= 5, `Expected >= 5 $RA* sentences, got ${sentences?.length}`);
      const headers = new Set();
      for (const s of sentences) {
        assertValidNmeaSentence(s);
        const parsed = parseAndValidateFar2127Nmea(s);
        assert.equal(parsed.valid, true, `Independent $RA* NMEA validator rejected "${s}": ${parsed.reason}`);
        headers.add(`${parsed.talker}${parsed.formatter}`);

        const starIdx = s.lastIndexOf("*");
        const flippedChar = s[starIdx - 1] === "0" ? "1" : "0";
        const tampered = `${s.slice(0, starIdx - 1)}${flippedChar}${s.slice(starIdx)}`;
        assert.equal(parseAndValidateFar2127Nmea(tampered).valid, false, `1-char tamper must fail checksum: ${tampered}`);
      }
      for (const reqHdr of ["RATTM", "RATTD", "RAOSD", "RARSD", "RAALR"]) {
        assert.ok(headers.has(reqHdr), `encodeFar2127NmeaSentences must emit $${reqHdr} (emitted: [${[...headers].join(", ")}])`);
      }

      // 2) E18: Core protocol constants & all 49 canonical FAR-2127 control IDs
      assert.equal(CORE_CONTRACT_VERSION, "f1-core-7");
      assert.equal(EVENT_SCHEMA_VERSION, 5);
      assert.equal(REPLAY_ENVELOPE_VERSION, 7);
      assertDeepFrozen(adapterMod.FAR2127_ADAPTER, "FAR2127_ADAPTER");

      const controls = adapterMod.FAR2127_ADAPTER.controls;
      const controlIds = Array.isArray(controls)
        ? controls.map(c => (typeof c === "string" ? c : c.id))
        : Object.keys(controls);
      assert.equal(controlIds.length, EXPECTED_FAR2127_CONTROL_IDS.length, `Expected exact ${EXPECTED_FAR2127_CONTROL_IDS.length} control IDs`);
      for (const cid of controlIds) {
        assert.match(cid, /^[a-z][a-z0-9_-]{1,23}$/, `Control ID "${cid}" violates f1-core-7 regex (E18)`);
      }
      for (const expectedId of EXPECTED_FAR2127_CONTROL_IDS) {
        assert.ok(controlIds.includes(expectedId), `FAR2127_ADAPTER.controls missing canonical ID "${expectedId}"`);
      }

      // 3) E17: Cross-device FCV-588 Electron packaging isolation (0 FAR-2127 files/references)
      const electronDir = path.join(REPO_ROOT, "apps", "fcv588-electron-p30");
      const electronFiles = await walkDirectoryRel(electronDir);
      const leakedFiles = electronFiles.filter(f => /far2127/i.test(f));
      assert.deepEqual(leakedFiles, [], `apps/fcv588-electron-p30/ must contain 0 FAR-2127 files (E17): ${leakedFiles.join(", ")}`);

      const syncScript = await readWorkspaceText("tools/sync_fcv588_electron.mjs");
      assert.doesNotMatch(syncScript, /far2127/i, "tools/sync_fcv588_electron.mjs must contain 0 far2127 references (E17)");
    },
  },

  {
    id: "T3-040",
    name: "Main Menu 1-9 navigation (Trackball vs digits 1-9, 0 / 9 CANCEL) x F1-F4 programmable macros",
    features: ["F09", "F10", "F34"],
    edgeCases: [],
    async run() {
      const [scenarios, adapterMod] = await Promise.all([
        loadScenarios(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);

      // Open Main Menu and navigate categories 1..8 via digits (0-based groupIndex 0..7) & return back to root
      drv.press("menu");
      assert.equal(getMenuInfo(drv).open, true, "MENU key must open Main Menu");
      for (let d = 1; d <= 8; d++) {
        drv.keypad(String(d));
        const p = drv.probe();
        assert.equal(getMenuInfo(drv).open, true);
        assert.equal(p.menuLevel, "group", `Digit '${d}' must enter group level`);
        assert.equal(p.menuGroupIndex, d - 1, `Digit '${d}' must enter 0-based Main Menu groupIndex ${d - 1}`);
        // Return back to root via MENU or right-click
        drv.press("menu");
        if (drv.probe().menuLevel !== "root" && getMenuInfo(drv).open) {
          drv.press("tb_right");
        }
        if (!getMenuInfo(drv).open) drv.press("menu");
      }
      // Also exercise digit "9" (Menu 9 TEST/INITIALIZE) and "0" / back cleanly
      drv.keypad("9");
      assert.equal(drv.probe().menuGroupIndex, 8, "Digit '9' must enter 0-based groupIndex 8 (9 TEST/INITIALIZE)");
      drv.press("menu");

      // Navigate via Trackball wheel + wheel push + right click back
      drv.rotate("tb_wheel", 1);
      drv.press("tb_wheel_push");
      drv.press("tb_right");
      closeMenuIfOpen(drv);

      // Execute all 4 programmable F-keys F1..F4 and assert each mutates drv.probe() deterministically
      const fKeyChecks = [
        {
          key: "f1",
          verify: (before, after) => {
            assert.equal(asBool(before.eblOffsetActive), false, "Precondition: EBL OFFSET off before f1");
            assert.equal(asBool(after.eblOffsetActive), true, "f1 (EBL_OFFSET) must activate EBL OFFSET");
            assert.equal(asBool(after.ebl1Active), true, "f1 (EBL_OFFSET) must activate EBL1");
            assert.equal(asBool(after.vrm1Active), true, "f1 (EBL_OFFSET) must activate VRM1");
          },
        },
        {
          key: "f2",
          verify: (before, after) => {
            assert.equal(asBool(before.offCenterActive), false, "Precondition: Off-Center off before f2");
            assert.equal(asBool(after.offCenterActive), true, "f2 (OFF_CENTER) must activate Off-Center");
            assert.ok((after.offCenterFrac ?? 0) > 0, `f2 (OFF_CENTER) must set offCenterFrac > 0 (got ${after.offCenterFrac})`);
          },
        },
        {
          key: "f3",
          verify: (before, after) => {
            assert.notEqual(after.trailTime, before.trailTime, `f3 (TRAIL_CYCLE) must advance trailTime (${before.trailTime} -> ${after.trailTime})`);
          },
        },
        {
          key: "f4",
          verify: (before, after) => {
            assert.equal(asBool(before.trialActive), false, "Precondition: Trial off before f4");
            assert.equal(asBool(after.trialActive), true, "f4 (TRIAL_TOGGLE) must activate Trial Maneuver");
            assert.equal(String(after.trialMode).toUpperCase(), "STATIC", "f4 (TRIAL_TOGGLE) must engage STATIC Trial");
          },
        },
      ];
      for (const {key, verify} of fKeyChecks) {
        const before = drv.probe();
        drv.press(key);
        const after = drv.probe();
        assert.notEqual(JSON.stringify(after), JSON.stringify(before), `Programmable key ${key} must mutate radar probe state`);
        verify(before, after);
        drv.assertCanonicalState();
      }
      drv.verifyReplay();
    },
  },

  {
    id: "T3-041",
    name: "Concurrent multi-alarm queue (COLLISION > GUARD > LOST > SENSOR > WATCH) x ALARM ACK & Hold-key cancel",
    features: ["F08", "F32"],
    edgeCases: ["E10", "E13"],
    async run() {
      const [spec, scenarios, model, adapterMod] = await Promise.all([
        loadSpec(),
        loadScenarios(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = scenarios.getFar2127ScenarioById("far2127-open-sea-trial");
      const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
      const t0 = worldTargets(drv.world())[0];
      const own = drv.world().ownship;
      const loc0 = latLonToLocalNm(own.lat, own.lon, t0.lat, t0.lon);
      const relBrg0 = normalizeDeg360(loc0.bearingDeg - (own.hdgDeg ?? 0));

      // Configure wide CPA limit, Guard 1 IN covering traffic0 (relative sector), and Watch Alarm ("6m") before boot
      patchFar2127Settings(drv, model, s => {
        setSetting(s, ["cpaLimitNm"], 3.0, "cpaLimitNm", {optional: true});
        setSetting(s, ["tcpaLimitMin"], 60, "tcpaLimitMin", {optional: true});
        setSetting(s, ["guard1Mode"], "IN", "guard1Mode");
        setSetting(s, ["guard1InnerNm"], Math.max(0.2, Math.round((loc0.rangeNm - 1.5) * 10) / 10), "guard1InnerNm", {optional: true});
        setSetting(s, ["guard1OuterNm"], Math.round((loc0.rangeNm + 2.0) * 10) / 10, "guard1OuterNm", {optional: true});
        setSetting(s, ["guard1StartBrg"], Math.round(normalizeDeg360(relBrg0 - 45)), "guard1StartBrg", {optional: true});
        setSetting(s, ["guard1EndBrg"], Math.round(normalizeDeg360(relBrg0 + 45)), "guard1EndBrg", {optional: true});
        setSetting(s, ["watchAlarmIntervalMin"], "6m", "watchAlarmIntervalMin");
      });
      bootToTx(drv);
      drv.fixture("fastArpaAcq", true);
      drv.fixture("fastWatchTimer", true);
      acquireTargetViaCursor(drv, spec, worldTargets(drv.world())[0]);
      drv.fixture("headingSensorFault", true);

      for (let i = 0; i < 40 && !asBool(drv.probe().watchExpired); i++) {
        drv.tick(2);
      }

      const pAlarms = drv.probe();
      const activeIds = readAlarmIds(drv);
      assert.ok(activeIds.length >= 2, `Expected >= 2 concurrent active alarms (got [${activeIds.join(", ")}])`);
      assert.equal(asBool(pAlarms.watchExpired), true, "Watch Alarm must expire (E13)");
      assert.equal(asBool(pAlarms.buzzerActive), true, "Unacknowledged alarms must activate buzzer");

      // Priority check: topAlarmId must NOT be WATCH when higher-severity Guard/Collision/Sensor alarm is active
      const topId = String(pAlarms.topAlarmId ?? activeIds[0] ?? "");
      assert.doesNotMatch(topId, /^WATCH/i, `Higher-severity alarm must outrank WATCH in priority queue (topAlarmId="${topId}")`);

      // Sequential ALARM ACK acknowledges top alarm each press and silences buzzer once queue is acked
      const unackedQueueBefore = drv.probe().unackedAlarmCount ?? 1;
      drv.press("alarm_ack");
      assert.ok((drv.probe().unackedAlarmCount ?? 0) < unackedQueueBefore, "First ALARM ACK must acknowledge top-priority alarm");
      for (let i = 0; i < 8 && asBool(drv.probe().buzzerActive); i++) {
        drv.press("alarm_ack");
      }
      assert.equal(asBool(drv.probe().buzzerActive), false, "ALARM ACK must silence buzzer once all active alarms are acknowledged");
      assert.ok(readAlarmIds(drv).length >= 1, "Visual alarms must remain displayed while conditions persist");

      // E10: Mid-alarm down("power") -> cancel("power") aborts power-off with zero stuck hold
      drv.down("power");
      assert.equal(
        Object.hasOwn(drv.bridge.devices[drv.targetId].heldControls ?? {}, "power"),
        true,
        "bridge device heldControls must register active power hold before cancel (E10)",
      );
      drv.cancel("power");
      assert.equal(getPowerMode(drv), "transmit", "cancel('power') must abort shutdown and keep radar transmitting (E10)");
      assert.equal(drv.probe().powerState, "transmit", "probe.powerState must remain 'transmit' after cancel('power') (E10)");
      assert.equal(Object.keys(drv.bridge.devices[drv.targetId].heldControls ?? {}).length, 0, "bridge heldControls must be empty after cancel (E10)");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-042",
    name: "Menu 9 TEST/INITIALIZE (Self-Test, Panel Test, LCD Test) x Zero mutation of saved user settings",
    features: ["F33", "F34"],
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
      patchFar2127Settings(drv, model, s => {
        setSetting(s, ["rangeNm"], 12, "rangeNm");
        setSetting(s, ["colorPalette"], "DUSK-BLU", "colorPalette");
        setSetting(s, ["gain"], 72, "gain");
      });
      bootToTx(drv, {fastWarmup: true});
      drv.press("ebl_on");
      const settingsBefore = model.encodeFar2127Settings(drv.state());

      // Run Self-Test, Panel Test, and LCD Test via Menu 9 TEST/INITIALIZE actions
      triggerMenuAction(drv, spec, "selfTestAction");
      assert.equal(drv.probe().selfTestMode, "self-test", "Menu 9 selfTestAction must enter self-test mode");
      assert.equal(drv.probe().selfTestStatus, "PASS", "Self-Test must report PASS");
      drv.press("menu");

      triggerMenuAction(drv, spec, "panelTestAction");
      assert.equal(drv.probe().selfTestMode, "panel-test", "Menu 9 panelTestAction must enter panel-test mode");
      drv.press("range_plus");
      assert.ok((drv.probe().panelTestPressCount ?? 0) >= 1, "Panel Test must count test key presses without changing user range");
      drv.press("menu");

      triggerMenuAction(drv, spec, "lcdTestAction");
      assert.equal(drv.probe().selfTestMode, "lcd-test", "Menu 9 lcdTestAction must enter lcd-test mode");
      drv.press("enter_mark");
      drv.press("menu");
      closeMenuIfOpen(drv);

      const settingsAfter = model.encodeFar2127Settings(drv.state());
      assert.equal(settingsAfter, settingsBefore, "Menu 9 Self-Test/Panel/LCD diagnostics must NEVER mutate saved user settings");
      assert.equal(getRangeInfo(drv).rangeNm, 12);
      assert.equal(String(drv.probe().paletteId).toUpperCase(), "DUSK-BLU");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T3-043",
    name: "Offline Standalone HTML bundle (--check SHA-256 determinism) x Strict CSP connect-src 'none' x prefers-reduced-motion",
    features: ["F36", "F38"],
    edgeCases: ["E15"],
    timeoutMs: 45000,
    async run() {
      await requireWorkspaceFile("tools/build_far2127_standalone.mjs");
      const cssText = await readWorkspaceText("web/far2127/styles.css");

      // E15: Verify styles.css enforces transition: none !important under prefers-reduced-motion, forced-colors, and >=44px touch targets
      const rmHeader = /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)\s*\{/i.exec(cssText);
      assert.ok(rmHeader, "web/far2127/styles.css must define @media (prefers-reduced-motion: reduce) (E15)");
      const rmIdx = rmHeader.index;
      let rmDepth = 0;
      let rmEnd = -1;
      for (let i = rmIdx + rmHeader[0].length - 1; i < cssText.length; i++) {
        if (cssText[i] === "{") rmDepth++;
        else if (cssText[i] === "}") {
          rmDepth--;
          if (rmDepth === 0) {
            rmEnd = i;
            break;
          }
        }
      }
      assert.ok(rmEnd > rmIdx, "web/far2127/styles.css must contain balanced @media (prefers-reduced-motion: reduce) block (E15)");
      const rmBlock = cssText.slice(rmIdx, rmEnd + 1);
      assert.match(
        rmBlock,
        /transition\s*:\s*none\s*!important/i,
        "web/far2127/styles.css must enforce transition: none !important inside prefers-reduced-motion: reduce (E15)",
      );
      assert.match(cssText, /@media\s*\(\s*forced-colors\s*:\s*active\s*\)/i, "web/far2127/styles.css must include @media (forced-colors: active)");
      assert.match(cssText, /(?:min-height|min-width|height|width)\s*:\s*(?:4[4-9]|[5-9]\d)px/i, "web/far2127/styles.css must include >= 44px touch target rules");

      const check1 = execFileSync(process.execPath, ["tools/build_far2127_standalone.mjs", "--check"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      });
      const check2 = execFileSync(process.execPath, ["tools/build_far2127_standalone.mjs", "--check"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      });
      assert.equal(check1, check2, "build_far2127_standalone.mjs --check output must be deterministic across runs");

      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "f2127_t3043_"));
      try {
        const outA = path.join(tmpDir, "a.html");
        const outB = path.join(tmpDir, "b.html");
        execFileSync(process.execPath, ["tools/build_far2127_standalone.mjs", "--out", outA], {cwd: REPO_ROOT});
        execFileSync(process.execPath, ["tools/build_far2127_standalone.mjs", "--out", outB], {cwd: REPO_ROOT});
        const [htmlA, htmlB] = await Promise.all([readFile(outA, "utf8"), readFile(outB, "utf8")]);
        assert.ok(htmlA.length > 10000, "Standalone FAR-2127 HTML bundle must be substantial");
        assert.equal(htmlA, htmlB, "Two standalone builds must be 100% byte-identical");
        assert.match(htmlA, /<meta[^>]+Content-Security-Policy[^>]+connect-src\s+'none'/i, "Standalone HTML must inject offline CSP connect-src 'none'");
        assert.match(htmlA, /<script[^>]+type=["']importmap["'][^>]*>[\s\S]*far2127:\/\//i, "Standalone HTML must contain far2127:// importmap");
      } finally {
        await rm(tmpDir, {recursive: true, force: true});
      }
    },
  },

  {
    id: "T3-044",
    name: "device-register.json index 2 governance (HOLD, firmwareVersion: null) x All 4 scenarios + 8 lessons probe purity",
    features: ["F37", "F38"],
    edgeCases: ["E16"],
    async run() {
      const [scenarios, model, adapterMod, lessonsMod] = await Promise.all([
        loadScenarios(),
        loadModel(),
        loadAdapter(),
        loadLessons(),
      ]);

      // 1) Lockstep governance audit of docs/evidence/device-register.json index 2
      const reg = await readWorkspaceJson("docs/evidence/device-register.json");
      assert.ok(Array.isArray(reg.devices) && reg.devices.length === 6, `device-register.json must keep devices.length === 6 (got ${reg.devices?.length})`);
      const entry = reg.devices[2];
      assert.equal(entry.profileId, "furuno.far2127.rcu014_015", "device-register.json[2].profileId must be furuno.far2127.rcu014_015");
      assert.equal(entry.profileRevision, "public-reference-v1");
      assert.equal(entry.controllerVariant, "RCU-014/RCU-015");
      assert.equal(entry.firmwareVersion, null, "firmwareVersion must remain null");
      assert.equal(entry.evidenceStatus, "public-reference-hardware-unverified");
      assert.equal(entry.releaseApproval, "HOLD", "releaseApproval must remain HOLD");
      assert.equal(entry.implementationStatus, "F1_PUBLIC_REFERENCE_PARTIAL");
      assert.equal(entry.assetLicenseClearance, false, "assetLicenseClearance must remain false");

      // 2) All 4 scenarios probe JSON-canonical purity
      assert.equal(scenarios.FAR2127_SCENARIOS.length, 4);
      for (const sid of EXPECTED_FAR2127_SCENARIO_IDS) {
        const scen = scenarios.getFar2127ScenarioById(sid);
        assert.ok(scen, `Scenario ${sid} must exist`);
        const drv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen});
        bootToTx(drv);
        drv.tick(2);
        const pr = model.probeFar2127(drv.state());
        assertCanonicalJsonValue(pr, `probeFar2127(${sid})`);
        drv.assertProbeParity(model.probeFar2127);
      }

      // 3) All 8 graded lessons metadata, legal compliance boundary & fail-closed rejection (E16)
      assert.equal(lessonsMod.FAR2127_TRAINING_LESSONS.length, 8);
      const scen0 = scenarios.getFar2127ScenarioById("far2127-coastal-fairway");
      const baseDrv = createFarBridgeDriver({adapter: adapterMod.FAR2127_ADAPTER, scenario: scen0});
      for (const lid of EXPECTED_FAR2127_LESSON_IDS) {
        const meta = lessonsMod.FAR2127_TRAINING_LESSONS.find(l => l.id === lid);
        assert.ok(meta, `Lesson ${lid} must be present in FAR2127_TRAINING_LESSONS`);
        const baseline = lessonsMod.assessFar2127Lesson(lid, baseDrv.bridge, {scenario: scen0});
        assertCanonicalJsonValue(baseline, `assessFar2127Lesson(${lid})`);
        assert.equal(baseline.passed, false, `Powered-off baseline must fail ${lid}`);
        assert.equal(baseline.hardwareApproved, false, `${lid}: hardwareApproved must be false`);
        assert.equal(baseline.publicReleaseEligible, false, `${lid}: publicReleaseEligible must be false`);
        assert.equal(baseline.firmwareInstalled, null, `${lid}: firmwareInstalled must be null`);
      }

      // E16: Unknown lesson ID and tampered witness must fail closed
      let unknownRejected = false;
      try {
        const r = lessonsMod.assessFar2127Lesson("FAR2127-LEARN-99", baseDrv.bridge, {scenario: scen0});
        unknownRejected = r === null || r === undefined || r.passed === false;
      } catch (err) {
        assert.ok(!(err instanceof ReferenceError || err instanceof SyntaxError));
        unknownRejected = true;
      }
      assert.equal(unknownRejected, true, "Unknown lesson ID must fail closed (E16)");

      let tamperRejected = false;
      try {
        const r = lessonsMod.assessFar2127Lesson("FAR2127-LEARN-01", baseDrv.bridge, {
          scenario: scen0,
          startSeq: 0,
          startSessionHash: "f0-fnv1a32-deadbeef",
        });
        tamperRejected = r === null || r === undefined || r.passed === false || r.replayVerified === false;
      } catch (err) {
        assert.ok(!(err instanceof ReferenceError || err instanceof SyntaxError));
        tamperRejected = true;
      }
      assert.equal(tamperRejected, true, "Tampered replay witness must fail closed (E16)");
    },
  },
];
