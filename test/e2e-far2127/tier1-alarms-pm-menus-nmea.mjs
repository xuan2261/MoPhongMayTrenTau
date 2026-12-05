/**
 * Tier 1 Opaque-Box E2E Suite 6: Alarms (GUARD 1/2, CPA/TCPA, Watch, Anchor, Sensor),
 * Performance Monitor (PM-31), Self-Test / Panel Test / LCD Test,
 * Numbered Main Menu (1-9) & Context Submenus, NMEA-0183 $RA* & 3-Device Bridge Sync.
 * Covers T1-163..T1-182 (20 tests: F32:5, F33:5, F34:5, F35:5).
 * STRICT OPAQUE-BOX: ZERO top-level imports of src/devices/far2127/* or web/far2127/*.
 */
import assert from "node:assert/strict";
import {
  loadAdapter,
  loadArpaAis,
  loadModel,
  loadScenarios,
  loadSignal,
  loadSpec,
} from "./helpers/module-loader.mjs";
import {
  DEFAULT_BRIDGE_WORLD_SCENARIO,
  FCV588_ADAPTER,
  MDC2060_ADAPTER,
  advanceMaritimeWorld,
  asBool,
  assertCanonicalJsonValue,
  assertDeepFrozen,
  assertValidNmeaSentence,
  createFarBridgeDriver,
  fingerprint,
  getAlarmInfo,
  getArpaInfo,
  getDisplayInfo,
  getMenuInfo,
  getNmeaOut,
  getPowerMode,
  getPresentationInfo,
  getRangeInfo,
  initialMaritimeWorldState,
  projectMaritimeSensorBus,
} from "./helpers/session-driver.mjs";
import {
  buildSyntheticFarScenario,
  computeEncounterKinematics,
  evalFar2127GridStrict,
  meanGridEnergy,
  normalizeDeg360,
  parseAndValidateFar2127Nmea,
} from "./helpers/signal-oracle.mjs";

export const TIER = 1;
export const SUITE = "tier1-alarms-pm-menus-nmea";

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

function unwrapArpaState(res, label = "arpaAisState") {
  const st = res && typeof res === "object" && res.state && typeof res.state === "object"
    ? res.state
    : res && typeof res === "object" && res.arpaState && typeof res.arpaState === "object"
      ? res.arpaState
      : res;
  assert.ok(st && typeof st === "object", `${label} must be an object`);
  assertCanonicalJsonValue(st, label);
  return st;
}

function extractArpaTargets(st) {
  const list = st?.arpaTargets ?? st?.targets ?? st?.ttTargets ?? st?.tt?.targets ?? st?.tracks ?? [];
  assert.ok(Array.isArray(list), "ARPA targets must be an Array");
  return list;
}

function extractAlarms(st) {
  const raw = st?.alarms?.queue ?? st?.alarms?.active ?? (Array.isArray(st?.alarms) ? st.alarms : null) ?? st?.activeAlarms ?? [];
  return Array.isArray(raw) ? raw : [];
}

function alarmSignature(alarm) {
  if (!alarm) return "";
  if (typeof alarm === "string") return alarm.toUpperCase();
  return [alarm.id, alarm.type, alarm.code, alarm.category, alarm.kind, alarm.name, alarm.message]
    .filter(Boolean)
    .join(" ")
    .toUpperCase();
}

function readHourCounters(probe) {
  const pickNum = (...vals) => vals.find(v => typeof v === "number" && Number.isFinite(v)) ?? null;
  const onTime = pickNum(
    probe.onTimeSec, probe.onTimeSeconds, probe.onTime, probe.onTimeHours,
    probe.power?.onTimeSec, probe.power?.onTime,
    probe.counters?.onTimeSec, probe.counters?.onTime,
    probe.hours?.onTimeSec, probe.hours?.onTime,
  );
  const txTime = pickNum(
    probe.txTimeSec, probe.txTimeSeconds, probe.txTime, probe.txTimeHours,
    probe.power?.txTimeSec, probe.power?.txTime,
    probe.counters?.txTimeSec, probe.counters?.txTime,
    probe.hours?.txTimeSec, probe.hours?.txTime,
  );
  return {onTime, txTime};
}

function isDiagActive(raw) {
  if (!raw) return false;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "object") {
    return asBool(raw.active ?? raw.open ?? raw.enabled ?? raw.running ?? raw.passed ?? raw.status, false);
  }
  return asBool(raw, false);
}

/**
 * Anti-fragile Menu 9 diagnostic activator (AF-10): enters Menu 9 TEST/INITIALIZE
 * and locates selfTest / panelTest / lcdTest via numbered sub-items or wheel navigation
 * without assuming a fixed hard-coded row slot index.
 */
function activateMenu9Diagnostic(drv, propName) {
  const openMenu9 = () => {
    if (getMenuInfo(drv).open) drv.press("menu");
    if (getMenuInfo(drv).open) drv.press("menu");
    drv.press("menu");
    assert.equal(getMenuInfo(drv).open, true, "MENU key must open Main Menu");
    drv.keypad("9");
    assert.equal(getMenuInfo(drv).open, true, "Menu 9 TEST/INITIALIZE must remain open");
  };

  // Pass 1: Try keypad sub-item selectors "1".."4" inside Menu 9 (never touching destructive high-index factory reset)
  for (const digit of ["1", "2", "3", "4"]) {
    openMenu9();
    drv.keypad(digit);
    if (isDiagActive(getMenuInfo(drv)[propName])) {
      return getMenuInfo(drv)[propName];
    }
    // Exit any other diagnostic mode cleanly before trying next digit
    drv.press("menu");
    if (getMenuInfo(drv).open) drv.press("menu");
  }

  // Pass 2: Wheel selection + enter_mark inside Menu 9 across first 4 entries
  for (let steps = 0; steps < 4; steps++) {
    openMenu9();
    if (steps > 0) drv.rotate("tb_wheel", steps);
    drv.press("enter_mark");
    if (isDiagActive(getMenuInfo(drv)[propName])) {
      return getMenuInfo(drv)[propName];
    }
    drv.press("menu");
    if (getMenuInfo(drv).open) drv.press("menu");
  }

  assert.fail(`Unable to activate Menu 9 diagnostic "${propName}" via keypad("1".."4") or tb_wheel+enter_mark`);
}

function makeRadarState(overrides = {}) {
  return {
    rangeNm: 12,
    rangeUnit: "NM",
    presentationMode: "NU",
    motionMode: "RM",
    cpaLimitNm: 1.0,
    tcpaLimitMin: 20,
    vectorMode: "TRUE",
    vectorTimeMin: 6,
    aisEnabled: true,
    ais: {enabled: true, maxRangeNm: 24},
    headingValid: true,
    speedValid: true,
    ...overrides,
  };
}

function targetToPpiPixel(geom, ownship, target, scaleNm, presentationMode = "HU") {
  const enc = computeEncounterKinematics(ownship, target);
  const modeStr = String(presentationMode ?? "HU").toUpperCase();
  const isHeadUp = modeStr.startsWith("HU") || modeStr.startsWith("H-UP") || modeStr.startsWith("H_UP");
  const angleDeg = isHeadUp
    ? normalizeDeg360(enc.bearingDeg - (ownship.hdgDeg ?? ownship.cogDeg ?? 0))
    : enc.bearingDeg;
  const rFrac = Math.min(0.95, Math.max(0.05, enc.rangeNm / scaleNm));
  const rad = (angleDeg * Math.PI) / 180;
  return {
    x: Math.round(geom.ppiCenterX + rFrac * geom.ppiRadius * Math.sin(rad)),
    y: Math.round(geom.ppiCenterY - rFrac * geom.ppiRadius * Math.cos(rad)),
  };
}

function readWatchState(raw) {
  if (!raw || typeof raw !== "object") {
    return {enabled: asBool(raw, false), remainingSec: null, expired: false};
  }
  const rem = [raw.remainingSec, raw.remaining, raw.timeRemainingSec, raw.countdownSec, raw.secondsLeft].find(
    v => typeof v === "number" && Number.isFinite(v),
  ) ?? null;
  const expired = asBool(raw.expired ?? raw.triggered ?? raw.alarm ?? raw.red ?? raw.frozen, rem === 0 && asBool(raw.enabled ?? raw.active, false));
  return {
    enabled: asBool(raw.enabled ?? raw.active ?? raw.on, rem !== null && rem >= 0),
    remainingSec: rem,
    expired,
  };
}

function findMenuTreeExport(specMod) {
  for (const [key, val] of Object.entries(specMod)) {
    if (!val || typeof val !== "object") continue;
    if (Array.isArray(val) && val.length === 9) {
      const joined = JSON.stringify(val).toUpperCase();
      if (joined.includes("ECHO") && joined.includes("ALARM") && joined.includes("TEST")) {
        return {name: key, tree: val, entries: val};
      }
    }
    if (!Array.isArray(val)) {
      const vals = Object.values(val);
      if (vals.length === 9) {
        const joined = JSON.stringify(val).toUpperCase();
        if (joined.includes("ECHO") && joined.includes("ALARM") && joined.includes("TEST")) {
          return {name: key, tree: val, entries: vals};
        }
      }
    }
  }
  assert.fail(`Could not locate 9-category Main Menu tree export in spec.mjs (exports: ${Object.keys(specMod).sort().join(", ")})`);
}

export const TESTS = [
  // =========================================================================
  // Feature F32: Alarms (GUARD 1/2, CPA/TCPA, Watch, Anchor Watch, Sensor)
  // =========================================================================
  {
    id: "T1-163",
    name: "Dual Guard Zones (GUARD 1 IN & GUARD 2 OUT) Independent Annular Intrusion & Exit Detection",
    features: ["F32"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const radarState = makeRadarState({
        guard1: {enabled: true, active: true, mode: "IN", innerNm: 1.5, outerNm: 3.0, startBrgDeg: 30, endBrgDeg: 70, startDeg: 30, endDeg: 70, level: 2},
        guard2: {enabled: true, active: true, mode: "OUT", innerNm: 1.5, outerNm: 3.5, startBrgDeg: 200, endBrgDeg: 250, startDeg: 200, endDeg: 250, level: 3},
      });

      // Tick 1: Contact A enters GUARD 1 (IN) while Contact B is inside GUARD 2 (OUT) -> GUARD 1 triggers, GUARD 2 quiet
      const scen1 = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        targets: [
          {mmsi: "574932001", name: "G1 INTRUDER", azDeg: 45, rangeNm: 2.2, cogDeg: 0, sogKn: 0},
          {mmsi: "574932002", name: "G2 MONITORED", azDeg: 225, rangeNm: 2.5, cogDeg: 0, sogKn: 0},
        ],
      });
      const ws1 = initialMaritimeWorldState(scen1);
      const bus1 = projectMaritimeSensorBus(scen1, ws1);

      let st = unwrapArpaState(arpaMod.initialFar2127ArpaAisState());
      st = unwrapArpaState(arpaMod.stepFar2127ArpaAis(st, {
        worldState: ws1,
        maritimeBus: bus1,
        radarState,
        shadowedTargetIds: [],
        fixtures: {},
        simTick: 1,
      }));
      const alarms1 = extractAlarms(st).map(alarmSignature);
      const g1Hit = alarms1.some(s => /GUARD\s*1|GZ\s*1|GUARD_1/.test(s)) || asBool(st.guard1?.alarm ?? st.guard1?.triggered, false);
      const g2HitEarly = alarms1.some(s => /GUARD\s*2|GZ\s*2|GUARD_2/.test(s)) || asBool(st.guard2?.alarm ?? st.guard2?.triggered, false);
      assert.equal(g1Hit, true, `GUARD 1 (IN) must trigger when target is at 45°/2.2 NM; alarms=[${alarms1.join(" | ")}]`);
      assert.equal(g2HitEarly, false, `GUARD 2 (OUT) must stay quiet while target remains inside zone; alarms=[${alarms1.join(" | ")}]`);

      // Tick 2: Contact B exits GUARD 2 (moves to 5.0 NM) -> GUARD 2 (OUT) triggers independently
      const scen2 = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        targets: [
          {mmsi: "574932001", name: "G1 INTRUDER", azDeg: 45, rangeNm: 2.2, cogDeg: 0, sogKn: 0},
          {mmsi: "574932002", name: "G2 EXITED", azDeg: 225, rangeNm: 5.0, cogDeg: 0, sogKn: 0},
        ],
      });
      const ws2 = initialMaritimeWorldState(scen2);
      const bus2 = projectMaritimeSensorBus(scen2, ws2);
      st = unwrapArpaState(arpaMod.stepFar2127ArpaAis(st, {
        worldState: ws2,
        maritimeBus: bus2,
        radarState,
        shadowedTargetIds: [],
        fixtures: {},
        simTick: 2,
      }));
      const alarms2 = extractAlarms(st).map(alarmSignature);
      const g2Hit = alarms2.some(s => /GUARD\s*2|GZ\s*2|GUARD_2/.test(s)) || asBool(st.guard2?.alarm ?? st.guard2?.triggered, false);
      assert.equal(g2Hit, true, `GUARD 2 (OUT) must trigger when monitored target exits zone; alarms=[${alarms2.join(" | ")}]`);
    },
  },

  {
    id: "T1-164",
    name: "Configurable CPA (0.1-20 NM) & TCPA (1-99 min) Thresholds Trigger & Clear Collision Alarm",
    features: ["F32"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const az = (Math.atan2(4, 5) * 180) / Math.PI;
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 10,
        targets: [
          {mmsi: "574932101", name: "ORACLE02 CROSSER", azDeg: az, rangeNm: Math.hypot(4, 5), cogDeg: 270, sogKn: 10},
        ],
      });
      let ws = initialMaritimeWorldState(scen);
      let st = unwrapArpaState(arpaMod.initialFar2127ArpaAisState());
      const enc0 = computeEncounterKinematics(ws.ownship, ws.targets[0]);
      st = unwrapArpaState(arpaMod.acquireFar2127ArpaTarget(st, ws, {
        mmsi: ws.targets[0].mmsi,
        targetId: ws.targets[0].mmsi,
        contactId: `tgt-${ws.targets[0].mmsi}`,
        bearingDeg: enc0.bearingDeg,
        rangeNm: enc0.rangeNm,
        lat: ws.targets[0].lat,
        lon: ws.targets[0].lon,
        simTick: 0,
        fastArpaAcq: true,
      }));

      // Stabilize under wide CPA/TCPA limits (1.5 NM, 35 min) -> cpa ~0.71 NM & tcpa ~27 min MUST alarm
      for (let tick = 1; tick <= 6; tick++) {
        ws = advanceMaritimeWorld(scen, ws, 1);
        const bus = projectMaritimeSensorBus(scen, ws);
        st = unwrapArpaState(arpaMod.stepFar2127ArpaAis(st, {
          worldState: ws,
          maritimeBus: bus,
          radarState: makeRadarState({cpaLimitNm: 1.5, tcpaLimitMin: 35}),
          shadowedTargetIds: [],
          fixtures: {fastArpaAcq: true},
          simTick: tick,
        }));
      }
      const trkWide = extractArpaTargets(st)[0];
      const alarmsWide = extractAlarms(st).map(alarmSignature);
      assert.equal(
        asBool(trkWide?.dangerous ?? trkWide?.isDangerous, false) || alarmsWide.some(s => /CPA|COLLISION/.test(s)),
        true,
        `CPA ~0.71 NM / TCPA ~27m must trigger collision alarm under limits (1.5 NM, 35m); alarms=[${alarmsWide.join(" | ")}]`,
      );

      // Tighten limits to (0.3 NM, 15 min) -> collision alarm must clear for this crossing target
      ws = advanceMaritimeWorld(scen, ws, 1);
      const busTight = projectMaritimeSensorBus(scen, ws);
      st = unwrapArpaState(arpaMod.stepFar2127ArpaAis(st, {
        worldState: ws,
        maritimeBus: busTight,
        radarState: makeRadarState({cpaLimitNm: 0.3, tcpaLimitMin: 15}),
        shadowedTargetIds: [],
        fixtures: {fastArpaAcq: true},
        simTick: 7,
      }));
      const trkTight = extractArpaTargets(st)[0];
      const alarmsTight = extractAlarms(st).map(alarmSignature);
      assert.equal(asBool(trkTight?.dangerous ?? trkTight?.isDangerous, false), false, "Target with CPA ~0.71 NM must NOT be dangerous under 0.3 NM / 15m limits");
      assert.equal(alarmsTight.some(s => /CPA|COLLISION/.test(s)), false, "Collision alarm must clear when thresholds no longer violated");
    },
  },

  {
    id: "T1-165",
    name: "Watch Alarm Countdown Lifecycle, Expiration Alert & Reset via watch Box / alarm_ack",
    features: ["F32"],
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
      drv.fixture("fastWatchTimer", true);

      drv.clickScreenBox("watch", FAR2127_SCREEN_BOXES);
      let w0 = readWatchState(getAlarmInfo(drv).watch);
      if (!w0.enabled) {
        patchSettingsSafe(drv, model, target => {
          setSettingByCandidates(
            target,
            [/^watchAlarmEnabled$/i, /^watchEnabled$/i, /^watchTimerMin$/i],
            [[[/^watch$/i, /^watchAlarm$/i, /^alarms$/i], [/^enabled$/i, /^active$/i, /^watchAlarmEnabled$/i]]],
            cur => (typeof cur === "number" ? Math.max(1, cur || 6) : true),
            "watchAlarmEnabled",
          );
        });
        w0 = readWatchState(getAlarmInfo(drv).watch);
      }
      assert.equal(w0.enabled, true, "Watch Alarm must activate cleanly");
      assert.ok(w0.remainingSec !== null && w0.remainingSec > 0, `Watch Alarm must start with positive countdown, got ${w0.remainingSec}`);

      drv.tick(1);
      const w1 = readWatchState(getAlarmInfo(drv).watch);
      assert.ok(w1.remainingSec !== null && w1.remainingSec < w0.remainingSec, `Watch countdown must decrement on tick (${w0.remainingSec} -> ${w1.remainingSec})`);

      // Advance under fastWatchTimer until expiration
      let expired = false;
      for (let i = 0; i < 60; i++) {
        const al = getAlarmInfo(drv);
        const ws = readWatchState(al.watch);
        if (ws.expired || ws.remainingSec === 0 || al.queue.some(a => /WATCH/.test(alarmSignature(a)))) {
          expired = true;
          break;
        }
        drv.tick(1);
      }
      assert.equal(expired, true, "Watch Alarm must expire and trigger alert under fastWatchTimer");

      // Reset via watch box / alarm_ack
      drv.clickScreenBox("watch", FAR2127_SCREEN_BOXES);
      if (
        readWatchState(getAlarmInfo(drv).watch).expired
        || getAlarmInfo(drv).queue.some(a => /WATCH/.test(alarmSignature(a)))
      ) {
        drv.press("alarm_ack");
      }
      const alReset = getAlarmInfo(drv);
      const wReset = readWatchState(alReset.watch);
      const watchStillInQueue = alReset.queue.some(a => /WATCH/.test(alarmSignature(a)));
      assert.equal(wReset.expired, false, "Resetting Watch Alarm must clear expired alert state");
      assert.ok(
        !watchStillInQueue || (wReset.remainingSec ?? 0) > 0,
        `Resetting Watch Alarm must clear WATCH alarm from queue or restart countdown > 0 (remainingSec=${wReset.remainingSec}, queue=[${alReset.queue.map(alarmSignature).join(" | ")}])`,
      );
      drv.assertCanonicalState();
    },
  },

  {
    id: "T1-166",
    name: "Anchor Watch Alarm Stays Quiet Within Swing Radius & Triggers on Drift Beyond Limit",
    features: ["F32"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipLat: 10.5,
        ownshipLon: 106.75,
        ownshipHdgDeg: 0,
        ownshipSogKn: 6, // 0.1 NM/min -> 0.017 NM at 10s, 0.20 NM at 120s
      });
      const ws0 = initialMaritimeWorldState(scen);
      const radarState = makeRadarState({
        anchorWatch: {
          enabled: true,
          active: true,
          anchorLat: ws0.ownship.lat,
          anchorLon: ws0.ownship.lon,
          lat: ws0.ownship.lat,
          lon: ws0.ownship.lon,
          radiusNm: 0.15,
          limitNm: 0.15,
        },
      });

      // Inside swing radius (~0.017 NM < 0.15 NM)
      const wsNear = advanceMaritimeWorld(scen, ws0, 10);
      const stNear = unwrapArpaState(arpaMod.stepFar2127ArpaAis(arpaMod.initialFar2127ArpaAisState(), {
        worldState: wsNear,
        maritimeBus: projectMaritimeSensorBus(scen, wsNear),
        radarState,
        shadowedTargetIds: [],
        fixtures: {},
        simTick: 10,
      }));
      const nearAlarms = extractAlarms(stNear).map(alarmSignature);
      const nearTriggered = nearAlarms.some(s => /ANCHOR/.test(s)) || asBool(stNear.anchorWatch?.alarm ?? stNear.anchorWatch?.triggered, false);
      assert.equal(nearTriggered, false, "Anchor Watch must stay quiet when ownship drift (~0.017 NM) < 0.15 NM radius");

      // Outside swing radius (~0.20 NM > 0.15 NM)
      const wsFar = advanceMaritimeWorld(scen, ws0, 120);
      const stFar = unwrapArpaState(arpaMod.stepFar2127ArpaAis(stNear, {
        worldState: wsFar,
        maritimeBus: projectMaritimeSensorBus(scen, wsFar),
        radarState,
        shadowedTargetIds: [],
        fixtures: {},
        simTick: 120,
      }));
      const farAlarms = extractAlarms(stFar).map(alarmSignature);
      const farTriggered = farAlarms.some(s => /ANCHOR/.test(s)) || asBool(stFar.anchorWatch?.alarm ?? stFar.anchorWatch?.triggered, false);
      assert.equal(farTriggered, true, `Anchor Watch must trigger when ownship drifts ~0.20 NM > 0.15 NM; alarms=[${farAlarms.join(" | ")}]`);
    },
  },

  {
    id: "T1-167",
    name: "Alarm Priority Queue Ordering & alarm_ack Buzzer Silencing Preserving Persistent Visual Alert",
    features: ["F32"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_GEOMETRY}, {FAR2127_ADAPTER}] = await Promise.all([loadSpec(), loadAdapter()]);
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 12,
        targets: [
          {mmsi: "574932401", name: "HEAD ON DANGER", azDeg: 0, rangeNm: 3.5, cogDeg: 180, sogKn: 12},
        ],
      });
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv, {useSkipWarmup: true});
      drv.fixture("fastArpaAcq", true);
      for (let i = 0; i < 20 && (getRangeInfo(drv).rangeNm ?? 0) < 6; i++) {
        drv.press("range_plus");
      }
      assert.ok(
        Number.isFinite(getRangeInfo(drv).rangeNm) && getRangeInfo(drv).rangeNm >= 6,
        `range_plus must advance scale to >= 6 NM, got ${getRangeInfo(drv).rangeNm}`,
      );

      // Acquire closing head-on collision vessel + inject sensor fault for multi-alarm queue
      const w = drv.world();
      const px = targetToPpiPixel(FAR2127_SCREEN_GEOMETRY, w.ownship, w.targets[0], getRangeInfo(drv).rangeNm, getPresentationInfo(drv).presentationMode);
      drv.touch(px.x, px.y, "move");
      drv.press("acq");
      drv.fixture("gpsSensorFault", true);
      drv.tick(5);

      const beforeAck = getAlarmInfo(drv);
      assert.ok(beforeAck.queue.length >= 2, `Expected >= 2 concurrent active alarms (CPA + GPS fault), got ${beforeAck.queue.length}`);
      assert.equal(beforeAck.buzzerActive, true, "Unacknowledged active alarms must drive audible buzzer");
      const topSig = alarmSignature(beforeAck.queue[0]);
      assert.match(topSig, /CPA|COLLISION|DANGER/, `Highest-priority collision alarm must lead alarm queue, got "${topSig}"`);

      // Acknowledge all queued alarms via alarm_ack
      for (let i = 0; i < beforeAck.queue.length; i++) {
        drv.press("alarm_ack");
        if (!getAlarmInfo(drv).buzzerActive) break;
      }
      const afterAck = getAlarmInfo(drv);
      assert.equal(afterAck.buzzerActive, false, "alarm_ack must silence audible buzzer");
      assert.ok(afterAck.queue.length >= 1, "Persistent visual alarm(s) must remain visible in queue while fault/danger condition persists");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // =========================================================================
  // Feature F33: Performance Monitor (PM-31), Self-Test, Panel Test & LCD Test
  // =========================================================================
  {
    id: "T1-168",
    name: "Calibrated PM-31 Performance Monitor Produces Positive RF Monitor Arc in Polar Signal Engine",
    features: ["F33"],
    edgeCases: [],
    async run() {
      const [{evaluateFar2127PolarEchoGrid}, {FAR2127_SCENARIOS}] = await Promise.all([loadSignal(), loadScenarios()]);
      const scen = FAR2127_SCENARIOS[0];
      const ws = initialMaritimeWorldState(scen);

      const baseRadar = {
        powerMode: "transmit",
        powerState: "transmit",
        transmitting: true,
        tx: true,
        rangeNm: 12,
        pulse: "M3",
        gain: 60,
        acSea: 0,
        acRain: 0,
        tune: 50,
        tuneAuto: true,
      };

      const pmOff = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: ws,
        scenario: scen,
        radarState: {
          ...baseRadar,
          pm31: false,
          pmEnabled: false,
          pmActive: false,
          pm31Active: false,
          pm31Enabled: false,
          pmMonitor: false,
          pmOn: false,
          performanceMonitor: false,
          performanceMonitorEnabled: false,
          performanceMonitorActive: false,
          pmMode: "OFF",
          pm: {enabled: false, active: false, degraded: false},
        },
        seed: scen.seed,
        bearingBins: 360,
        rangeBins: 200,
      }, {requireNonZero: true, maxComputeMs: 15});

      const makePmOnState = nested => ({
        ...baseRadar,
        pm31: nested ? {enabled: true, active: true, degraded: false} : true,
        pmEnabled: true,
        pmActive: true,
        pm31Active: true,
        pm31Enabled: true,
        pmMonitor: true,
        pmOn: true,
        performanceMonitor: nested ? {enabled: true, active: true, degraded: false} : true,
        performanceMonitorEnabled: true,
        performanceMonitorActive: true,
        pmMode: "ON",
        pmDegraded: false,
        pm: {enabled: true, active: true, degraded: false},
        fixtures: {pmDegraded: false},
      });

      let pmOn = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: ws,
        scenario: scen,
        radarState: makePmOnState(false),
        seed: scen.seed,
        bearingBins: 360,
        rangeBins: 200,
      }, {requireNonZero: true, maxComputeMs: 15});
      if (pmOn.pmArcLevel === 0) {
        pmOn = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
          worldState: ws,
          scenario: scen,
          radarState: makePmOnState(true),
          seed: scen.seed,
          bearingBins: 360,
          rangeBins: 200,
        }, {requireNonZero: true, maxComputeMs: 15});
      }

      assert.ok(pmOn.pmArcLevel > 0, `PM-31 ON must yield positive calibrated pmArcLevel > 0, got ${pmOn.pmArcLevel}`);
      assert.ok(pmOn.pmArcLevel > pmOff.pmArcLevel, `PM-31 ON pmArcLevel (${pmOn.pmArcLevel}) must exceed PM-31 OFF (${pmOff.pmArcLevel})`);
      assert.equal(pmOff.pmArcLevel, 0, `PM-31 OFF pmArcLevel must be 0, got ${pmOff.pmArcLevel}`);
    },
  },

  {
    id: "T1-169",
    name: "PM-31 -10 dB Degradation Fault (pmDegraded) Measurably Reduces PM Arc & Echo Energy",
    features: ["F33"],
    edgeCases: [],
    async run() {
      const [{evaluateFar2127PolarEchoGrid}, {FAR2127_SCENARIOS}] = await Promise.all([loadSignal(), loadScenarios()]);
      const scen = FAR2127_SCENARIOS[0];
      const ws = initialMaritimeWorldState(scen);

      const makeState = (degradedFlag, nested) => ({
        powerMode: "transmit",
        powerState: "transmit",
        transmitting: true,
        tx: true,
        rangeNm: 12,
        pulse: "M3",
        gain: 60,
        acSea: 0,
        acRain: 0,
        tune: 50,
        tuneAuto: true,
        pm31: nested ? {enabled: true, active: true, degraded: degradedFlag} : true,
        pmEnabled: true,
        pmActive: true,
        pm31Active: true,
        pm31Enabled: true,
        pmMonitor: true,
        pmOn: true,
        performanceMonitor: nested ? {enabled: true, active: true, degraded: degradedFlag} : true,
        performanceMonitorEnabled: true,
        performanceMonitorActive: true,
        pmMode: "ON",
        pmDegraded: degradedFlag,
        pm: {enabled: true, active: true, degraded: degradedFlag},
        fixtures: {pmDegraded: degradedFlag},
      });

      let useNested = false;
      let nominal = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: ws,
        scenario: scen,
        radarState: makeState(false, false),
        seed: scen.seed,
        bearingBins: 360,
        rangeBins: 200,
      }, {requireNonZero: true, maxComputeMs: 15});
      if (nominal.pmArcLevel === 0) {
        useNested = true;
        nominal = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
          worldState: ws,
          scenario: scen,
          radarState: makeState(false, true),
          seed: scen.seed,
          bearingBins: 360,
          rangeBins: 200,
        }, {requireNonZero: true, maxComputeMs: 15});
      }

      const degraded = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: ws,
        scenario: scen,
        radarState: makeState(true, useNested),
        seed: scen.seed,
        bearingBins: 360,
        rangeBins: 200,
      }, {requireNonZero: false, maxComputeMs: 15});

      assert.ok(nominal.pmArcLevel > 0, `Nominal PM-31 must produce pmArcLevel > 0, got ${nominal.pmArcLevel}`);
      assert.ok(
        degraded.pmArcLevel < nominal.pmArcLevel,
        `pmDegraded (-10 dB) must reduce pmArcLevel (${nominal.pmArcLevel} -> ${degraded.pmArcLevel})`,
      );
      const eNom = meanGridEnergy(nominal.grid);
      const eDeg = meanGridEnergy(degraded.grid);
      assert.ok(
        eDeg < eNom,
        `pmDegraded (-10 dB) must measurably reduce polar echo grid energy (${eNom.toFixed(4)} -> ${eDeg.toFixed(4)})`,
      );
    },
  },

  {
    id: "T1-170",
    name: "System Self-Test Diagnostics (CPU/ROM/RAM/NMEA) & ON TIME / TX TIME Hour Counters",
    features: ["F33"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([loadAdapter(), loadScenarios()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});

      // Boot to STBY via skipWarmup
      drv.fixture("skipWarmup", true);
      drv.holdPress("power", 150);
      if (getPowerMode(drv) === "warmup") drv.tick(1);
      assert.equal(getPowerMode(drv), "standby");

      const c0 = readHourCounters(drv.probe());
      assert.ok(c0.onTime !== null && c0.txTime !== null, "probeFar2127 must expose finite ON TIME and TX TIME counters");

      drv.tick(10);
      const cStby = readHourCounters(drv.probe());
      assert.ok(cStby.onTime > c0.onTime, `ON TIME must advance in STBY (${c0.onTime} -> ${cStby.onTime})`);
      assert.equal(cStby.txTime, c0.txTime, `TX TIME must NOT advance in STBY (${c0.txTime} vs ${cStby.txTime})`);

      drv.press("stby_tx");
      assert.equal(getPowerMode(drv), "transmit");
      drv.tick(10);
      const cTx = readHourCounters(drv.probe());
      assert.ok(cTx.onTime > cStby.onTime, `ON TIME must advance in TX (${cStby.onTime} -> ${cTx.onTime})`);
      assert.ok(cTx.txTime > cStby.txTime, `TX TIME must advance in TX (${cStby.txTime} -> ${cTx.txTime})`);

      const selfTest = activateMenu9Diagnostic(drv, "selfTest");
      assert.ok(selfTest && typeof selfTest === "object", "Self-Test must expose structured diagnostic object");
      const text = JSON.stringify(selfTest).toUpperCase();
      assert.match(text, /CPU|ROM|RAM|NMEA|OK|PASS/, `Self-Test must report CPU/ROM/RAM/NMEA diagnostic checks: ${text}`);

      drv.assertCanonicalState();
    },
  },

  {
    id: "T1-171",
    name: "Panel Key Test Diagnostic Overlay Records Physical RCU Presses Without Mutating Radar Settings",
    features: ["F33"],
    edgeCases: [],
    async run() {
      const [model, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadModel(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv);

      const settingsBefore = fingerprint(model.encodeFar2127Settings(drv.state()));
      const pt0 = activateMenu9Diagnostic(drv, "panelTest");
      const ptFp0 = fingerprint(pt0);

      // Press physical RCU keys during Panel Test — must record diagnostic press without mutating radar settings
      drv.press("f1");
      drv.press("range_plus");
      drv.press("acq");

      const pt1 = getMenuInfo(drv).panelTest;
      assert.equal(isDiagActive(pt1), true, "Panel Test must remain active while recording test key presses");
      assert.notEqual(fingerprint(pt1), ptFp0, "Panel Test diagnostic state must record physical RCU key presses");

      // Exit Panel Test cleanly
      drv.press("menu");
      if (isDiagActive(getMenuInfo(drv).panelTest)) {
        drv.press("tb_right");
      }
      if (isDiagActive(getMenuInfo(drv).panelTest)) {
        drv.press("menu");
      }
      assert.equal(isDiagActive(getMenuInfo(drv).panelTest), false, "Panel Test must exit cleanly");
      assert.equal(
        fingerprint(model.encodeFar2127Settings(drv.state())),
        settingsBefore,
        "Panel Key Test must NOT mutate saved radar settings",
      );
      drv.assertCanonicalState();
    },
  },

  {
    id: "T1-172",
    name: "LCD Color Pattern Test Diagnostic Overlay Cycles Patterns & Restores Live PPI with Replay",
    features: ["F33"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([loadAdapter(), loadScenarios()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv);

      const paletteBefore = getDisplayInfo(drv).palette;
      const brillBefore = getDisplayInfo(drv).brill;

      const lcd0 = activateMenu9Diagnostic(drv, "lcdTest");
      const fp0 = fingerprint(lcd0);

      // Step LCD color pattern
      drv.press("enter_mark");
      let fp1 = fingerprint(getMenuInfo(drv).lcdTest);
      if (fp1 === fp0) {
        drv.press("tb_left");
        fp1 = fingerprint(getMenuInfo(drv).lcdTest);
      }
      if (fp1 === fp0) {
        drv.rotate("tb_wheel", 1);
        fp1 = fingerprint(getMenuInfo(drv).lcdTest);
      }
      assert.notEqual(fp1, fp0, "LCD Color Pattern Test must advance pattern state on operator input");

      // Exit LCD Test cleanly
      drv.press("menu");
      if (isDiagActive(getMenuInfo(drv).lcdTest)) {
        drv.press("tb_right");
      }
      if (isDiagActive(getMenuInfo(drv).lcdTest)) {
        drv.press("menu");
      }
      assert.equal(isDiagActive(getMenuInfo(drv).lcdTest), false, "LCD Test must exit cleanly to live PPI");
      assert.equal(getPowerMode(drv), "transmit", "Exiting LCD Test must preserve transmit mode");
      assert.equal(getDisplayInfo(drv).palette, paletteBefore, "LCD Test must preserve user palette");
      assert.equal(getDisplayInfo(drv).brill, brillBefore, "LCD Test must preserve screen brilliance");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // =========================================================================
  // Feature F34: Numbered Main Menu (1-9) & Context Submenus
  // =========================================================================
  {
    id: "T1-173",
    name: "spec.mjs Declares Deeply Frozen 9-Category Numbered Main Menu Tree (1 ECHO .. 9 TEST/INITIALIZE)",
    features: ["F34"],
    edgeCases: [],
    async run() {
      const spec = await loadSpec();
      const {name, tree, entries} = findMenuTreeExport(spec);
      assertDeepFrozen(tree, `spec.${name}`);
      assert.equal(entries.length, 9, `Main Menu tree must have exact 9 categories, got ${entries.length}`);

      const expectedKeywords = [
        /ECHO/i,
        /MARK/i,
        /ALARM/i,
        /TT|AIS/i,
        /PLOTTER|MAP/i,
        /NAV/i,
        /F[-_\s]?KEY|CUSTOM/i,
        /BRILL|DISPLAY/i,
        /TEST|INIT/i,
      ];
      for (let i = 0; i < 9; i++) {
        const entry = entries[i];
        const serial = JSON.stringify(entry);
        assert.match(serial, expectedKeywords[i], `Menu category ${i + 1} must match ${expectedKeywords[i]}, got ${serial}`);
        const subItems = entry?.items ?? entry?.children ?? entry?.submenus ?? entry?.options;
        if (Array.isArray(subItems)) {
          assert.ok(subItems.length >= 1, `Menu category ${i + 1} must declare >= 1 submenu item`);
        }
      }
    },
  },

  {
    id: "T1-174",
    name: "Main Menu Open & Close via Physical menu Key & SXGA menu Box Without Interrupting TX",
    features: ["F34"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_BOXES}, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv);

      assert.equal(getMenuInfo(drv).open, false, "Main Menu must start closed");
      drv.press("menu");
      assert.equal(getMenuInfo(drv).open, true, "Physical MENU key must open Main Menu");
      assert.equal(getPowerMode(drv), "transmit", "Opening Main Menu must not interrupt TX");

      const tickBefore = drv.world().simTick;
      drv.tick(3);
      assert.equal(drv.world().simTick, tickBefore + 3, "World simulation clock must continue advancing while Main Menu is open");

      drv.press("menu");
      assert.equal(getMenuInfo(drv).open, false, "Second MENU key press must close Main Menu");

      drv.clickScreenBox("menu", FAR2127_SCREEN_BOXES);
      assert.equal(getMenuInfo(drv).open, true, "Clicking SXGA 'menu' box must open Main Menu");
      drv.clickScreenBox("menu", FAR2127_SCREEN_BOXES);
      if (getMenuInfo(drv).open) drv.press("menu");
      assert.equal(getMenuInfo(drv).open, false, "Closing Main Menu via SXGA box / menu key must restore clean state");

      drv.assertCanonicalState();
    },
  },

  {
    id: "T1-175",
    name: "Numbered Keypad Navigation (1-9 Select Categories, Back/0 Exit) Inside Open Main Menu",
    features: ["F34"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([loadAdapter(), loadScenarios()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv);

      const seenCategories = new Set();
      for (let cat = 1; cat <= 9; cat++) {
        if (getMenuInfo(drv).open) drv.press("menu");
        if (getMenuInfo(drv).open) drv.press("menu");
        drv.press("menu");
        assert.equal(getMenuInfo(drv).open, true);

        const beforeFp = fingerprint(getMenuInfo(drv));
        drv.keypad(String(cat));
        const after = getMenuInfo(drv);
        assert.equal(after.open, true, `Menu must stay open after selecting category ${cat}`);
        const afterFp = fingerprint(after);
        assert.notEqual(afterFp, beforeFp, `keypad("${cat}") must enter category ${cat} inside open Main Menu`);
        seenCategories.add(String(after.activeCategory ?? after.path.join("/") ?? afterFp));

        // Step back via tb_right or keypad("0")
        drv.press("tb_right");
      }
      assert.ok(seenCategories.size >= 9, `All 9 numbered Main Menu categories must map to distinct states, got ${seenCategories.size}`);

      // Verify clean menu close via keypad("0") / menu
      if (getMenuInfo(drv).open) drv.keypad("0");
      if (getMenuInfo(drv).open) drv.press("menu");
      assert.equal(getMenuInfo(drv).open, false, "Menu must close cleanly after numbered navigation");
      drv.assertCanonicalState();
    },
  },

  {
    id: "T1-176",
    name: "Trackball Wheel / Cursor Navigation & Commit Edits a Radar Setting Inside Main Menu",
    features: ["F34"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([loadAdapter(), loadScenarios()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv);

      // Test wheel + enter_mark + tb_right navigation on RCU-014 AND RCU-015
      for (const variantIdx of [0, 1]) {
        if (variantIdx === 1) drv.switchRcu();
        drv.press("menu");
        assert.equal(getMenuInfo(drv).open, true);

        const beforeNav = fingerprint(getMenuInfo(drv));
        drv.rotate("tb_wheel", 1);
        drv.press("enter_mark");
        const afterEnter = fingerprint(getMenuInfo(drv));
        assert.notEqual(afterEnter, beforeNav, "tb_wheel + enter_mark must navigate into a Main Menu category");

        // Adjust an item inside the entered submenu via wheel + tb_wheel_push / tb_left
        drv.rotate("tb_wheel", 1);
        const beforeEdit = fingerprint(drv.probe());
        drv.press("tb_wheel_push");
        if (fingerprint(drv.probe()) === beforeEdit) {
          drv.press("tb_left");
        }
        assert.notEqual(
          fingerprint(drv.probe()),
          beforeEdit,
          "Committing submenu item via tb_wheel_push / tb_left must mutate menu/setting state",
        );
        drv.press("tb_right");
        if (getMenuInfo(drv).open) drv.press("menu");
        if (getMenuInfo(drv).open) drv.press("menu");
        assert.equal(getMenuInfo(drv).open, false, "Main Menu must close cleanly after trackball navigation");
      }

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-177",
    name: "Right-Click (tb_right) Context Submenus on Interactive SXGA Boxes",
    features: ["F34"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_BOXES}, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv);

      let responsiveCount = 0;
      for (const boxId of ["tt_vector", "pi", "ais", "ebl1"]) {
        const beforeFp = fingerprint(drv.probe());
        drv.clickScreenBox(boxId, FAR2127_SCREEN_BOXES, {button: "right"});
        const afterFp = fingerprint(drv.probe());
        if (afterFp !== beforeFp) {
          responsiveCount += 1;
        }
        if (getMenuInfo(drv).open) {
          drv.press("tb_right");
          if (getMenuInfo(drv).open) drv.press("menu");
        }
      }
      assert.ok(responsiveCount >= 2, `Right-clicking interactive SXGA boxes must trigger context submenus/modes on >=2 boxes, got ${responsiveCount}`);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // =========================================================================
  // Feature F35: Internal NMEA-0183 / IEC 61162-1 Bus & 3-Device Bridge Sync
  // =========================================================================
  {
    id: "T1-178",
    name: "encodeFar2127NmeaSentences Emits All 5 Valid IEC 61162-1 $RA* Sentences ($RATTM/$RATTD/$RAOSD/$RARSD/$RAALR)",
    features: ["F35"],
    edgeCases: [],
    async run() {
      const {encodeFar2127NmeaSentences} = await loadArpaAis();
      const raw = encodeFar2127NmeaSentences({
        ownship: {
          lat: 10.5,
          lon: 106.75,
          hdgDeg: 45.0,
          cogDeg: 46.5,
          sogKn: 12.4,
          stwKn: 12.0,
          setDeg: 90.0,
          driftKn: 0.5,
        },
        radarState: {
          powerMode: "transmit",
          rangeNm: 12.0,
          rangeUnit: "NM",
          presentationMode: "NU",
          headingValid: true,
          speedValid: true,
          speedSource: "LOG",
          ebl1: {active: true, bearingDeg: 65.5, mode: "T"},
          vrm1: {active: true, rangeNm: 3.25},
          ebl2: {active: true, bearingDeg: 120.0, mode: "T"},
          vrm2: {active: true, rangeNm: 6.5},
          cursor: {rangeNm: 4.1, bearingDeg: 82.0},
        },
        arpaTargets: [
          {
            id: "T01",
            number: 1,
            name: "MV ALPHA",
            rangeNm: 4.25,
            bearingDeg: 52.3,
            cogDeg: 225.0,
            sogKn: 14.2,
            cpaNm: 0.25,
            tcpaMin: 9.5,
            status: "TRACKING",
            isRef: false,
            dangerous: true,
          },
          {
            id: "T02",
            number: 2,
            name: "FIXED REF",
            rangeNm: 2.1,
            bearingDeg: 140.0,
            cogDeg: 0.0,
            sogKn: 0.0,
            cpaNm: 2.1,
            tcpaMin: 0.0,
            status: "TRACKING",
            isRef: true,
            dangerous: false,
          },
        ],
        alarms: [
          {id: "CPA", code: "001", active: true, acked: false, message: "CPA/TCPA ALARM"},
        ],
      });

      const sentences = Array.isArray(raw) ? raw : (raw?.sentences ?? []);
      assert.ok(Array.isArray(sentences) && sentences.length >= 5, `Expected >= 5 $RA* NMEA sentences, got ${sentences.length}`);

      const seenTypes = new Set();
      for (const s of sentences) {
        assertValidNmeaSentence(s);
        const parsed = parseAndValidateFar2127Nmea(s);
        assert.equal(parsed.valid, true, `Invalid IEC 61162-1 $RA* sentence "${s}": ${parsed.reason}`);
        seenTypes.add(`${parsed.talker}${parsed.formatter}`);
      }

      for (const req of ["RATTM", "RATTD", "RAOSD", "RARSD", "RAALR"]) {
        assert.equal(seenTypes.has(req), true, `encodeFar2127NmeaSentences missing required $${req} sentence (got [${[...seenTypes].join(", ")}])`);
      }
    },
  },

  {
    id: "T1-179",
    name: "Live FAR2127_ADAPTER Consumes Maritime Bus ($HEHDT/$VWVHW/$GPRMC/$GPVTG) & Emits Live Valid $RA* Output",
    features: ["F35"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([loadAdapter(), loadScenarios()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv);
      drv.tick(5);

      const bus = drv.bus();
      assert.equal(bus.sentences.length, 7, `Core maritime bus must emit 7 sentences, got ${bus.sentences.length}`);
      const busHeaders = new Set();
      for (const s of bus.sentences) {
        assertValidNmeaSentence(s);
        busHeaders.add(s.slice(1, 6));
      }
      for (const hdr of ["SDDBT", "SDDPT", "HEHDT", "VWVHW", "VWMTW", "GPRMC", "GPVTG"]) {
        assert.equal(busHeaders.has(hdr), true, `Core maritime bus missing $${hdr}`);
      }

      const nmeaOut = getNmeaOut(drv);
      assert.ok(nmeaOut.length >= 2, `Live transmitting FAR2127_ADAPTER must emit valid $RA* sentences via getNmeaOut, got ${nmeaOut.length}`);
      for (const s of nmeaOut) {
        assertValidNmeaSentence(s);
        const parsed = parseAndValidateFar2127Nmea(s);
        assert.equal(parsed.valid, true, `Live emitted FAR-2127 NMEA invalid: ${s} (${parsed.reason})`);
      }

      drv.assertCanonicalState();
    },
  },

  {
    id: "T1-180",
    name: "3-Device Bridge Sync Co-Initializes FCV-588 + MDC-2060 + FAR-2127 on Shared Maritime World",
    features: ["F35"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_BRIDGE_SYNC_SCENARIO}] = await Promise.all([loadAdapter(), loadScenarios()]);
      assert.equal(
        FAR2127_BRIDGE_SYNC_SCENARIO.id,
        DEFAULT_BRIDGE_WORLD_SCENARIO.id,
        "FAR2127_BRIDGE_SYNC_SCENARIO must wrap DEFAULT_BRIDGE_WORLD_SCENARIO unmodified",
      );

      const drv = createFarBridgeDriver({
        adapters: [FCV588_ADAPTER, MDC2060_ADAPTER, FAR2127_ADAPTER],
        scenario: DEFAULT_BRIDGE_WORLD_SCENARIO,
        targetId: FAR2127_ADAPTER.id,
      });

      assert.deepEqual(
        drv.bridge.deviceOrder,
        [FCV588_ADAPTER.id, MDC2060_ADAPTER.id, FAR2127_ADAPTER.id],
        "3-device bridge deviceOrder must preserve [FCV-588, MDC-2060, FAR-2127]",
      );
      assert.equal(drv.bus().sentences.length, 7);

      drv.tick(10);
      assert.equal(drv.world().simTick, 10, "Shared maritime world must advance to simTick=10");
      assert.equal(drv.bus().simTick, 10, "Shared sensor bus must advance to simTick=10");
      assert.ok(Number.isFinite(drv.bus().depthM) && drv.bus().depthM > 0, "Shared sensor bus depthM must stay finite positive");

      for (const id of [FCV588_ADAPTER.id, MDC2060_ADAPTER.id, FAR2127_ADAPTER.id]) {
        drv.assertCanonicalState(id);
      }
    },
  },

  {
    id: "T1-181",
    name: "3-Device Bridge Sync Enforces Strict Cross-Device State Isolation (FCV-588 <-> MDC-2060 <-> FAR-2127)",
    features: ["F35"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({
        adapters: [FCV588_ADAPTER, MDC2060_ADAPTER, FAR2127_ADAPTER],
        scenario: DEFAULT_BRIDGE_WORLD_SCENARIO,
        targetId: FAR2127_ADAPTER.id,
      });

      // Operate FAR-2127 using strictly FAR-2127-targeted inputs (ZERO "bridge" ticks) ->
      // FCV-588 and MDC-2060 deviceStates MUST remain byte-identical
      const fcvBefore = fingerprint(drv.state(FCV588_ADAPTER.id));
      const mdcBefore = fingerprint(drv.state(MDC2060_ADAPTER.id));
      const farInitial = fingerprint(drv.state(FAR2127_ADAPTER.id));

      drv.fixture("skipWarmup", true, FAR2127_ADAPTER.id);
      drv.holdPress("power", 150, FAR2127_ADAPTER.id);
      if (getPowerMode(drv, FAR2127_ADAPTER.id) === "warmup") {
        drv.fixture("skipWarmup", true, FAR2127_ADAPTER.id);
      }
      if (getPowerMode(drv, FAR2127_ADAPTER.id) !== "transmit") {
        drv.press("stby_tx", FAR2127_ADAPTER.id);
      }
      drv.press("range_minus", FAR2127_ADAPTER.id);
      drv.rotate("gain", 4, FAR2127_ADAPTER.id);
      drv.switchRcu(FAR2127_ADAPTER.id);
      drv.press("ebl_on", FAR2127_ADAPTER.id);

      assert.notEqual(fingerprint(drv.state(FAR2127_ADAPTER.id)), farInitial, "Operating FAR-2127 must mutate FAR-2127 deviceState");
      assert.equal(fingerprint(drv.state(FCV588_ADAPTER.id)), fcvBefore, "Operating FAR-2127 must NEVER mutate FCV-588 deviceState");
      assert.equal(fingerprint(drv.state(MDC2060_ADAPTER.id)), mdcBefore, "Operating FAR-2127 must NEVER mutate MDC-2060 deviceState");

      // Operate FCV-588 & MDC-2060 -> FAR-2127 state MUST remain byte-identical
      const farBefore = fingerprint(drv.state(FAR2127_ADAPTER.id));

      drv.holdPress("power", 150, FCV588_ADAPTER.id);
      drv.press("range", FCV588_ADAPTER.id);
      drv.rotate("gain", 2, FCV588_ADAPTER.id);

      drv.fixture("skipPreheat", true, MDC2060_ADAPTER.id);
      drv.holdPress("power", 150, MDC2060_ADAPTER.id);
      drv.press("stby_tx", MDC2060_ADAPTER.id);
      drv.press("range_down", MDC2060_ADAPTER.id);

      assert.notEqual(fingerprint(drv.state(FCV588_ADAPTER.id)), fcvBefore, "Operating FCV-588 must mutate FCV-588 deviceState");
      assert.notEqual(fingerprint(drv.state(MDC2060_ADAPTER.id)), mdcBefore, "Operating MDC-2060 must mutate MDC-2060 deviceState");
      assert.equal(fingerprint(drv.state(FAR2127_ADAPTER.id)), farBefore, "Operating FCV-588 and MDC-2060 must NEVER mutate FAR-2127 deviceState");
    },
  },

  {
    id: "T1-182",
    name: "3-Device Bridge Sync Deterministic Replay (createBridgeReplay -> replayBridgeSession)",
    features: ["F35"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({
        adapters: [FCV588_ADAPTER, MDC2060_ADAPTER, FAR2127_ADAPTER],
        scenario: DEFAULT_BRIDGE_WORLD_SCENARIO,
        targetId: FAR2127_ADAPTER.id,
      });

      // Power on all 3 instruments with fast warm-up / preheat
      drv.holdPress("power", 150, FCV588_ADAPTER.id);
      drv.fixture("fastPreheat", true, MDC2060_ADAPTER.id);
      drv.holdPress("power", 150, MDC2060_ADAPTER.id);
      drv.fixture("fastWarmup", true, FAR2127_ADAPTER.id);
      drv.holdPress("power", 150, FAR2127_ADAPTER.id);

      drv.tick(5);

      drv.press("stby_tx", MDC2060_ADAPTER.id);
      drv.press("stby_tx", FAR2127_ADAPTER.id);
      drv.press("range", FCV588_ADAPTER.id);
      drv.press("range_down", MDC2060_ADAPTER.id);
      drv.press("ebl_on", FAR2127_ADAPTER.id);
      drv.rotate("ebl", 6, FAR2127_ADAPTER.id);

      drv.tick(5);

      const {envelope, restored, hash} = drv.verifyReplay();
      assert.equal(envelope.deviceOrder.length, 3, "3-device bridge replay envelope must record 3 devices");
      assert.equal(envelope.finalBridgeHash, hash, "Envelope finalBridgeHash must equal verified replay hash");
      assert.deepEqual(restored.maritimeWorld, drv.world(), "Replayed maritimeWorld must deep-equal live maritimeWorld");
      for (const id of [FCV588_ADAPTER.id, MDC2060_ADAPTER.id, FAR2127_ADAPTER.id]) {
        assert.deepEqual(restored.devices[id].deviceState, drv.state(id), `Replayed ${id} deviceState must match live state`);
      }
    },
  },
];
