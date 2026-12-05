/**
 * Tier 2 Opaque-Box E2E Suite 6: Alarms (Guard 1/2, CPA/TCPA, Watch 0:00 Freeze, Anchor, Priority),
 * Performance Monitor (PM-31), Self-Test/Panel/LCD Test, Main Menu 1-9 & $RA* NMEA / 3-Device Bridge Bounds.
 * Covers T2-163..T2-182 (20 tests: F32:5, F33:5, F34:5, F35:5; E13: T2-163, T2-164).
 * STRICT OPAQUE-BOX: ZERO top-level imports of src/devices/far2127/* or web/far2127/*.
 */
import assert from "node:assert/strict";
import {
  loadAdapter,
  loadArpaAis,
  loadScenarios,
  loadSignal,
  loadSpec,
} from "./helpers/module-loader.mjs";
import {
  DEFAULT_BRIDGE_WORLD_SCENARIO,
  FCV588_ADAPTER,
  MDC2060_ADAPTER,
  advanceMaritimeWorld,
  assertCanonicalJsonValue,
  assertDeepFrozen,
  createBridgeReplay,
  createFarBridgeDriver,
  fingerprint,
  getAlarmInfo,
  getDisplayInfo,
  getMenuInfo,
  getPowerMode,
  getPresentationInfo,
  getRangeInfo,
  initialMaritimeWorldState,
  projectMaritimeSensorBus,
  replayBridgeSession,
} from "./helpers/session-driver.mjs";
import {
  buildSyntheticFarScenario,
  evalFar2127GridStrict,
  meanGridEnergy,
  parseAndValidateFar2127Nmea,
} from "./helpers/signal-oracle.mjs";

export const TIER = 2;
export const SUITE = "tier2-alarms-pm-menus-nmea-bounds";

function bootToTx(drv, {useSkipWarmup = true} = {}) {
  if (useSkipWarmup) {
    drv.fixture("skipWarmup", true);
    drv.holdPress("power", 150);
    if (getPowerMode(drv) === "warmup") drv.tick(1);
    if (getPowerMode(drv) !== "transmit") drv.press("stby_tx");
  } else {
    drv.powerOnToTransmit({fastWarmup: true});
  }
  assert.equal(getPowerMode(drv), "transmit", "FAR-2127 must reach transmit mode");
}

function makeFlatRadarState(overrides = {}) {
  return {
    transmitting: true,
    powerMode: "transmit",
    txMode: "TX",
    rangeNm: 12,
    vectorMode: "TRUE",
    vectorTimeMin: 6,
    cpaAlarmOn: true,
    cpaLimitNm: 1.0,
    tcpaLimitMin: 30,
    speedSource: "LOG",
    aisDisplayMode: "ALL",
    aisFilterRangeNm: 24,
    aisCpaAlarmOn: true,
    ...overrides,
  };
}

function readDisplaySnapshot(drv) {
  const p = drv.probe() ?? {};
  const d = getDisplayInfo(drv);
  return {
    brill: p.screenBrillPct ?? d.brill ?? null,
    palette: p.paletteId ?? d.palette ?? null,
    echoColor: p.echoColor ?? d.echoColor ?? null,
  };
}

function readHourCounters(drv) {
  const p = drv.probe();
  const s = drv.state();
  const pick = (...vals) => vals.find(v => typeof v === "number" && Number.isFinite(v)) ?? null;
  return {
    onTime: pick(
      p?.onTimeSec, p?.onTimeHours, p?.onTime, p?.power?.onTimeSec, p?.power?.onTimeHours, p?.power?.onTime,
      p?.hours?.onTimeSec, p?.hours?.onTime, p?.selfTest?.onTimeSec,
      s?.onTimeSec, s?.onTime, s?.power?.onTimeSec,
    ),
    txTime: pick(
      p?.txTimeSec, p?.txTimeHours, p?.txTime, p?.power?.txTimeSec, p?.power?.txTimeHours, p?.power?.txTime,
      p?.hours?.txTimeSec, p?.hours?.txTime, p?.selfTest?.txTimeSec,
      s?.txTimeSec, s?.txTime, s?.power?.txTimeSec,
    ),
  };
}

function openMenu9SubMode(drv, mainMenuTree, actionPattern) {
  const menu9 = mainMenuTree[8];
  assert.ok(menu9 && Array.isArray(menu9.items), "FAR2127_MAIN_MENU_TREE[8] must define Menu 9 items");
  const item = menu9.items.find(it => actionPattern.test(String(it?.action ?? it?.key ?? it?.id ?? "")));
  assert.ok(item, `Menu 9 missing item matching ${actionPattern}`);
  const digit = String(item.index ?? (menu9.items.indexOf(item) + 1));
  drv.press("menu");
  assert.equal(getMenuInfo(drv).open, true, "Main Menu must open on menu press");
  drv.keypad("9");
  drv.keypad(digit);
  return digit;
}

function readActiveAlarmSignatures(drv) {
  const al = getAlarmInfo(drv);
  const p = drv.probe();
  const fromQueue = al.queue.map(a => `${a?.id ?? ""} ${a?.text ?? ""}`);
  const fromFlat = Array.isArray(p?.activeAlarmIds) ? p.activeAlarmIds.map(String) : [];
  return [...fromQueue, ...fromFlat].join(" | ");
}

export const TESTS = [
  // =========================================================================
  // Feature F32: Alarms (GUARD 1/2, CPA/TCPA, Watch 0:00 Freeze, Anchor, Queue)
  // =========================================================================
  {
    id: "T2-163",
    name: "Watch Alarm 0:00 Red Display Freeze Boundary: Freezes at 0:00 Without Going Negative & Raises watchFreeze Alarm",
    features: ["F32"],
    edgeCases: ["E13"],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({ownshipHdgDeg: 0, ownshipSogKn: 10});
      let ws = initialMaritimeWorldState(scen);
      const fixtures = {fastWatchTimer: true};
      const radarState = makeFlatRadarState();

      let st = arpaMod.configureFar2127WatchAlarm(arpaMod.initialFar2127ArpaAisState(), {
        intervalMin: 6,
        fixtures,
      });
      assert.equal(st.watchAlarm.remainingSec, 10, "fastWatchTimer must initialize 6m watch countdown to 10s");
      assert.equal(st.watchAlarm.color, "normal");
      assert.equal(st.watchAlarm.frozen, false);

      // Step 9 ticks -> remainingSec === 1, still normal and not frozen
      for (let tick = 1; tick <= 9; tick++) {
        ws = advanceMaritimeWorld(scen, ws, 1);
        st = arpaMod.stepFar2127ArpaAis(st, {
          worldState: ws,
          maritimeBus: projectMaritimeSensorBus(scen, ws),
          radarState,
          scenario: scen,
          fixtures,
          simTick: tick,
        });
      }
      assert.equal(st.watchAlarm.remainingSec, 1, "Watch timer must be at 1s right before 0:00 freeze");
      assert.equal(st.watchAlarm.expired, false);
      assert.equal(st.watchAlarm.frozen, false);

      // Tick 10 hits 0:00 -> red display freeze + watchFreeze alarm (priority 7) + buzzer
      ws = advanceMaritimeWorld(scen, ws, 1);
      st = arpaMod.stepFar2127ArpaAis(st, {
        worldState: ws,
        maritimeBus: projectMaritimeSensorBus(scen, ws),
        radarState,
        scenario: scen,
        fixtures,
        simTick: 10,
      });
      assert.equal(st.watchAlarm.remainingSec, 0, "Watch timer must freeze at exact 0:00");
      assert.equal(st.watchAlarm.expired, true);
      assert.equal(st.watchAlarm.color, "red");
      assert.equal(st.watchAlarm.frozen, true);
      assert.equal(st.watchAlarm.displayFrozen, true);
      const watchAlr = st.alarms.queue.find(a => a.id === "watchFreeze");
      assert.ok(watchAlr, "watchFreeze alarm must be raised at 0:00");
      assert.equal(watchAlr.priority, 7, "watchFreeze must have priority 7 (WATCH)");
      assert.equal(st.alarms.buzzerActive, true);

      // 5 additional ticks -> stays strictly frozen at 0:00 red, NEVER goes negative
      for (let tick = 11; tick <= 15; tick++) {
        ws = advanceMaritimeWorld(scen, ws, 1);
        st = arpaMod.stepFar2127ArpaAis(st, {
          worldState: ws,
          maritimeBus: projectMaritimeSensorBus(scen, ws),
          radarState,
          scenario: scen,
          fixtures,
          simTick: tick,
        });
        assert.equal(st.watchAlarm.remainingSec, 0, `Tick ${tick}: frozen watch timer must NEVER go negative`);
        assert.equal(st.watchAlarm.color, "red");
        assert.equal(st.watchAlarm.frozen, true);
        assert.equal(st.watchAlarm.displayFrozen, true);
      }
      assertCanonicalJsonValue(st, "watchAlarmFreezeState");
    },
  },

  {
    id: "T2-164",
    name: "Watch Alarm 0:00 Freeze Reset via acknowledgeFar2127Alarm & resetFar2127WatchAlarm + Invalid Interval Bounds",
    features: ["F32"],
    edgeCases: ["E13"],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({ownshipHdgDeg: 0, ownshipSogKn: 10});
      let ws = initialMaritimeWorldState(scen);
      const fixtures = {fastWatchTimer: true};
      const radarState = makeFlatRadarState();

      // Drive to frozen 0:00 red state
      let frozen = arpaMod.configureFar2127WatchAlarm(arpaMod.initialFar2127ArpaAisState(), {
        intervalMin: 6,
        fixtures,
      });
      for (let tick = 1; tick <= 10; tick++) {
        ws = advanceMaritimeWorld(scen, ws, 1);
        frozen = arpaMod.stepFar2127ArpaAis(frozen, {
          worldState: ws,
          maritimeBus: projectMaritimeSensorBus(scen, ws),
          radarState,
          scenario: scen,
          fixtures,
          simTick: tick,
        });
      }
      assert.equal(frozen.watchAlarm.frozen, true);
      assert.equal(frozen.watchAlarm.color, "red");

      // Path (a): Reset via acknowledgeFar2127Alarm("watchFreeze")
      const ackRes = arpaMod.acknowledgeFar2127Alarm(frozen, "watchFreeze", {fixtures});
      assert.equal(ackRes.ok, true);
      assert.equal(ackRes.state.watchAlarm.expired, false);
      assert.equal(ackRes.state.watchAlarm.color, "normal");
      assert.equal(ackRes.state.watchAlarm.frozen, false);
      assert.equal(ackRes.state.watchAlarm.displayFrozen, false);
      assert.equal(ackRes.state.watchAlarm.remainingSec, 10);
      assert.equal(ackRes.state.alarms.queue.some(a => a.id === "watchFreeze"), false);

      // Path (b): Reset via resetFar2127WatchAlarm
      const resetSt = arpaMod.resetFar2127WatchAlarm(frozen, {fixtures});
      assert.equal(resetSt.watchAlarm.expired, false);
      assert.equal(resetSt.watchAlarm.color, "normal");
      assert.equal(resetSt.watchAlarm.frozen, false);
      assert.equal(resetSt.watchAlarm.displayFrozen, false);
      assert.equal(resetSt.watchAlarm.remainingSec, 10);
      assert.equal(resetSt.alarms.queue.some(a => a.id === "watchFreeze"), false);

      // Invalid intervals fall back cleanly inside FAR2127_WATCH_INTERVALS_MIN
      const allowed = new Set(arpaMod.FAR2127_WATCH_INTERVALS_MIN);
      assert.deepEqual([...arpaMod.FAR2127_WATCH_INTERVALS_MIN], [0, 6, 10, 12, 15, 20]);
      for (const badInt of [-5, 7, 99, "bad"]) {
        const cfg = arpaMod.configureFar2127WatchAlarm(arpaMod.initialFar2127ArpaAisState(), {
          intervalMin: badInt,
          fixtures,
        });
        assert.ok(
          allowed.has(cfg.watchAlarm.intervalMin),
          `Invalid watch interval ${String(badInt)} must normalize into [0,6,10,12,15,20], got ${cfg.watchAlarm.intervalMin}`,
        );
        assertCanonicalJsonValue(cfg, `watchBadInt(${String(badInt)})`);
      }
    },
  },

  {
    id: "T2-165",
    name: "Dual Guard Zones (GUARD 1/2) Sensitivity Levels 1-4 Thresholding, North Wrap-Around & Standby Disarm",
    features: ["F32"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scenIn = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        targets: [{mmsi: "574932101", name: "WEAK BOAT", azDeg: 0, rangeNm: 2.2, cogDeg: 0, sogKn: 0, rcsSqm: 20}],
      });
      const wsIn = initialMaritimeWorldState(scenIn);
      const busIn = projectMaritimeSensorBus(scenIn, wsIn);

      // Guard 1 IN across North wrap (350..10): level 1 (minRcsSqm=5) triggers on 20 m^2 target
      let st1 = arpaMod.updateFar2127ZoneConfig(arpaMod.initialFar2127ArpaAisState(), "guard1", {
        mode: "IN",
        innerNm: 1.5,
        outerNm: 3.0,
        startBrgDeg: 350,
        endBrgDeg: 10,
        bearingRef: "T",
        fullCircle: false,
        level: 1,
      });
      st1 = arpaMod.stepFar2127ArpaAis(st1, {
        worldState: wsIn,
        maritimeBus: busIn,
        radarState: makeFlatRadarState({guard1Mode: "IN", guard1Level: 1}),
        scenario: scenIn,
        simTick: 1,
      });
      assert.ok(st1.alarms.queue.some(a => a.id === "guard1In"), "Guard 1 IN level 1 must trigger on 20 m^2 target at 0° wrap");

      // Raise Guard 1 to level 4 (minRcsSqm=600) -> weak 20 m^2 target stays quiet
      let st4 = arpaMod.updateFar2127ZoneConfig(arpaMod.initialFar2127ArpaAisState(), "guard1", {
        mode: "IN",
        innerNm: 1.5,
        outerNm: 3.0,
        startBrgDeg: 350,
        endBrgDeg: 10,
        bearingRef: "T",
        fullCircle: false,
        level: 4,
      });
      st4 = arpaMod.stepFar2127ArpaAis(st4, {
        worldState: wsIn,
        maritimeBus: busIn,
        radarState: makeFlatRadarState({guard1Mode: "IN", guard1Level: 4}),
        scenario: scenIn,
        simTick: 1,
      });
      assert.equal(st4.alarms.queue.some(a => a.id === "guard1In"), false, "Guard 1 IN level 4 (600 m^2) must NOT trigger on 20 m^2 target");

      // Guard 2 OUT: arming tick while target is inside (no alarm yet), then target departs outside -> guard2Out
      let stOut = arpaMod.updateFar2127ZoneConfig(arpaMod.initialFar2127ArpaAisState(), "guard2", {
        mode: "OUT",
        innerNm: 1.5,
        outerNm: 3.0,
        fullCircle: true,
        level: 1,
      });
      stOut = arpaMod.stepFar2127ArpaAis(stOut, {
        worldState: wsIn,
        maritimeBus: busIn,
        radarState: makeFlatRadarState({guard2Mode: "OUT", guard2Level: 1}),
        scenario: scenIn,
        simTick: 1,
      });
      assert.equal(stOut.alarms.queue.some(a => a.id === "guard2Out"), false, "Guard 2 OUT must arm on first tick while target is inside");

      const scenOut = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        targets: [{mmsi: "574932101", name: "WEAK BOAT", azDeg: 0, rangeNm: 4.5, cogDeg: 0, sogKn: 0, rcsSqm: 20}],
      });
      const wsOut = initialMaritimeWorldState(scenOut);
      stOut = arpaMod.stepFar2127ArpaAis(stOut, {
        worldState: wsOut,
        maritimeBus: projectMaritimeSensorBus(scenOut, wsOut),
        radarState: makeFlatRadarState({guard2Mode: "OUT", guard2Level: 1}),
        scenario: scenOut,
        simTick: 2,
      });
      assert.ok(stOut.alarms.queue.some(a => a.id === "guard2Out"), "Guard 2 OUT must fire when armed target departs zone");

      // Standby clears/disarms guard zones cleanly
      const disarmed = arpaMod.clearFar2127RuntimeOnStandby(stOut);
      assert.equal(disarmed.alarms.queue.some(a => a.category === "GUARD"), false, "clearFar2127RuntimeOnStandby must clear active GUARD alarms");
      assertCanonicalJsonValue(disarmed, "guardStandbyDisarm");
    },
  },

  {
    id: "T2-166",
    name: "Anchor Watch Radius Clamping [0.01..5.0 NM] & Fail-Safe Suppression Under gpsSensorFault",
    features: ["F32"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipLat: 10.5,
        ownshipLon: 106.75,
        ownshipHdgDeg: 0,
        ownshipSogKn: 6, // 0.1 NM/min -> 0.30 NM in 180s
      });
      const ws0 = initialMaritimeWorldState(scen);
      const base = arpaMod.initialFar2127ArpaAisState();

      // Radius bounds clamping [0.01, 5.0]
      const lowClamp = arpaMod.configureFar2127AnchorWatch(base, {enabled: true, radiusNm: 0.0001, ownship: ws0.ownship});
      assert.equal(lowClamp.anchorWatch.radiusNm, 0.01, "Anchor watch radius must clamp >= 0.01 NM");
      const highClamp = arpaMod.configureFar2127AnchorWatch(base, {enabled: true, radiusNm: 50, ownship: ws0.ownship});
      assert.equal(highClamp.anchorWatch.radiusNm, 5.0, "Anchor watch radius must clamp <= 5.0 NM");

      // Arm at 0.15 NM, drift 0.30 NM -> dragging=true & anchorWatch alarm active
      let st = arpaMod.configureFar2127AnchorWatch(base, {
        enabled: true,
        radiusNm: 0.15,
        dropLat: ws0.ownship.lat,
        dropLon: ws0.ownship.lon,
        ownship: ws0.ownship,
      });
      const wsDrifted = advanceMaritimeWorld(scen, ws0, 180);
      st = arpaMod.stepFar2127ArpaAis(st, {
        worldState: wsDrifted,
        maritimeBus: projectMaritimeSensorBus(scen, wsDrifted),
        radarState: makeFlatRadarState(),
        scenario: scen,
        fixtures: {},
        simTick: 180,
      });
      assert.equal(st.anchorWatch.dragging, true, "0.30 NM drift beyond 0.15 NM radius must set dragging=true");
      assert.ok(st.alarms.queue.some(a => a.id === "anchorWatch"), "anchorWatch alarm must fire when dragging");

      // Under gpsSensorFault -> dragging fails safe to false while gpsFault sensor alarm fires
      st = arpaMod.stepFar2127ArpaAis(st, {
        worldState: wsDrifted,
        maritimeBus: projectMaritimeSensorBus(scen, wsDrifted),
        radarState: makeFlatRadarState(),
        scenario: scen,
        fixtures: {gpsSensorFault: true},
        simTick: 181,
      });
      assert.equal(st.anchorWatch.dragging, false, "Anchor Watch must fail safe (dragging=false) under gpsSensorFault");
      assert.ok(st.alarms.queue.some(a => a.id === "gpsFault"), "gpsFault sensor alarm must be active");
      assertCanonicalJsonValue(st, "anchorWatchGpsFault");
    },
  },

  {
    id: "T2-167",
    name: "Unified Alarm Priority Queue Ordering (1..7), Selective TOP vs ALL Ack & Empty-Queue Ack No-Op",
    features: ["F32"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      // Empty queue ack must be clean no-op
      const emptyAck = arpaMod.acknowledgeFar2127Alarm(arpaMod.initialFar2127ArpaAisState(), "TOP");
      assert.equal(emptyAck.ok, false);
      assert.deepEqual(emptyAck.acknowledgedIds, []);

      // Construct 5 concurrent priority tiers: COLLISION(1), GUARD(2), LOST(3), SENSOR(5), WATCH(7)
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 12,
        targets: [
          {mmsi: "574932501", name: "CPA DANGER", azDeg: 0, rangeNm: 4.0, cogDeg: 180, sogKn: 12, rcsSqm: 1200},
          {mmsi: "574932502", name: "GUARD INTRUDER", azDeg: 90, rangeNm: 2.2, cogDeg: 90, sogKn: 0, rcsSqm: 1200},
          {mmsi: "574932503", name: "WILL BE LOST", azDeg: 270, rangeNm: 5.0, cogDeg: 270, sogKn: 0, rcsSqm: 1200},
        ],
      });
      let ws = initialMaritimeWorldState(scen);
      let bus = projectMaritimeSensorBus(scen, ws);
      const fixtures = {fastArpaAcq: true, fastWatchTimer: true};
      const radarState = makeFlatRadarState({cpaLimitNm: 1.0, tcpaLimitMin: 30, guard1Mode: "IN", guard1Level: 1});

      let st = arpaMod.initialFar2127ArpaAisState();
      st = arpaMod.updateFar2127ZoneConfig(st, "guard1", {mode: "IN", innerNm: 1.5, outerNm: 3.0, startBrgDeg: 70, endBrgDeg: 110, bearingRef: "T", fullCircle: false, level: 1});
      st = arpaMod.configureFar2127WatchAlarm(st, {intervalMin: 6, fixtures});

      // Acquire T01 (collision) and T02 (will be lost)
      st = arpaMod.acquireFar2127ArpaTarget(st, ws, {mmsi: "574932501", radarState, maritimeBus: bus, scenario: scen, simTick: 0}).state;
      st = arpaMod.acquireFar2127ArpaTarget(st, ws, {mmsi: "574932503", radarState, maritimeBus: bus, scenario: scen, simTick: 0}).state;
      const lostSourceId = st.arpaTargets[1].sourceId;

      // Step 8 ticks to stabilize both targets, then shadow T02 on ticks 9..10 (also expires watch at tick 10) + gpsSensorFault
      for (let tick = 1; tick <= 10; tick++) {
        ws = advanceMaritimeWorld(scen, ws, 1);
        bus = projectMaritimeSensorBus(scen, ws);
        st = arpaMod.stepFar2127ArpaAis(st, {
          worldState: ws,
          maritimeBus: bus,
          radarState,
          scenario: scen,
          shadowedTargetIds: tick >= 9 ? [lostSourceId] : [],
          fixtures: tick >= 10 ? {...fixtures, gpsSensorFault: true} : fixtures,
          simTick: tick,
        });
      }

      const q = st.alarms.queue;
      assert.ok(q.length >= 4, `Expected >= 4 concurrent priority alarms, got ${q.length}: [${q.map(a => `${a.id}:${a.priority}`).join(", ")}]`);
      for (let i = 1; i < q.length; i++) {
        assert.ok(q[i - 1].priority <= q[i].priority, `Alarm queue must be sorted by ascending priority: [${q.map(a => `${a.id}:${a.priority}`).join(", ")}]`);
      }
      assert.equal(q[0].priority, 1, "Priority-1 COLLISION alarm must lead the queue");
      assert.equal(st.alarms.buzzerActive, true);

      // Selective TOP ack acknowledges ONLY top alarm while lower unacked keep buzzer active
      const topId = st.alarms.topUnackedAlarm.id;
      const topAck = arpaMod.acknowledgeFar2127Alarm(st, "TOP", {fixtures});
      assert.equal(topAck.ok, true);
      assert.deepEqual(topAck.acknowledgedIds, [topId]);
      assert.equal(topAck.state.alarms.buzzerActive, true, "Remaining lower-priority unacked alarms must keep buzzer active");

      // ALL ack silences buzzer completely
      const allAck = arpaMod.acknowledgeFar2127Alarm(topAck.state, "ALL", {fixtures});
      assert.equal(allAck.ok, true);
      assert.equal(allAck.state.alarms.unackedCount, 0);
      assert.equal(allAck.state.alarms.buzzerActive, false);
      assertCanonicalJsonValue(allAck.state, "alarmPriorityAckAll");
    },
  },

  // =========================================================================
  // Feature F33: Performance Monitor (PM-31), Self-Test, Panel Test & LCD Test
  // =========================================================================
  {
    id: "T2-168",
    name: "PM-31 Polar Signal Engine Bounds: pmArcLevel === 0 When OFF/STBY & Monotonic Drop Under pmDegraded (-10 dB)",
    features: ["F33"],
    edgeCases: [],
    async run() {
      const [{evaluateFar2127PolarEchoGrid}, {FAR2127_SCENARIOS}] = await Promise.all([loadSignal(), loadScenarios()]);
      const scen = FAR2127_SCENARIOS[0];
      const ws = initialMaritimeWorldState(scen);
      const base = {
        rangeNm: 12,
        pulse: "M3",
        gain: 60,
        acSea: 0,
        acRain: 0,
        tune: 50,
        tuneAuto: true,
      };

      // (a) PM-31 OFF in TX -> pmArcLevel === 0
      const pmOff = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: ws,
        scenario: scen,
        radarState: {...base, powerMode: "transmit", transmitting: true, pm31Mode: "OFF", pmMode: "OFF", pm31: false, pmActive: false, pmEnabled: false},
        seed: scen.seed,
      }, {requireNonZero: true});
      assert.equal(pmOff.pmArcLevel, 0, "PM-31 OFF must report pmArcLevel === 0");

      // (b) PM-31 ON while in STBY -> pmArcLevel === 0
      const pmStby = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: ws,
        scenario: scen,
        radarState: {...base, powerMode: "standby", transmitting: false, pm31Mode: "ON", pmMode: "ON", pm31: true, pmActive: true, pmEnabled: true},
        seed: scen.seed,
      }, {requireNonZero: false});
      assert.equal(pmStby.pmArcLevel, 0, "PM-31 in STBY must report pmArcLevel === 0");

      // (c) PM-31 ON healthy in TX -> pmArcLevel > 0
      const pmHealthy = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: ws,
        scenario: scen,
        radarState: {...base, powerMode: "transmit", transmitting: true, pm31Mode: "ON", pmMode: "ON", pm31: true, pmActive: true, pmEnabled: true, pmDegraded: false, fixtures: {pmDegraded: false}},
        seed: scen.seed,
      }, {requireNonZero: true});
      assert.ok(pmHealthy.pmArcLevel > 0, `Healthy PM-31 ON in TX must produce pmArcLevel > 0, got ${pmHealthy.pmArcLevel}`);

      // (d) PM-31 ON with pmDegraded (-10 dB) -> monotonic drop in pmArcLevel AND echo energy
      const pmDegraded = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: ws,
        scenario: scen,
        radarState: {...base, powerMode: "transmit", transmitting: true, pm31Mode: "ON", pmMode: "ON", pm31: true, pmActive: true, pmEnabled: true, pmDegraded: true, fixtures: {pmDegraded: true}},
        seed: scen.seed,
      }, {requireNonZero: false});
      assert.ok(
        pmDegraded.pmArcLevel < pmHealthy.pmArcLevel,
        `pmDegraded (-10 dB) must drop pmArcLevel (${pmDegraded.pmArcLevel}) strictly below healthy (${pmHealthy.pmArcLevel})`,
      );
      assert.ok(
        meanGridEnergy(pmDegraded.grid) < meanGridEnergy(pmHealthy.grid),
        "pmDegraded (-10 dB) must drop overall radar echo grid energy",
      );
    },
  },

  {
    id: "T2-169",
    name: "PM-31 & Self-Test Blocked While Powered OFF; Hour Counters Monotonic & Never Negative",
    features: ["F33"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_BOXES}, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});

      // Powered OFF: actively attempt Menu 9 / PM-31 / Self-Test / Panel & LCD tests -> all MUST remain blocked!
      assert.equal(getPowerMode(drv), "off");
      drv.press("menu");
      drv.clickScreenBox("menu", FAR2127_SCREEN_BOXES);
      drv.keypad("9");
      drv.keypad("1"); // Menu 9 item 1: PM-31
      drv.keypad("2"); // Menu 9 item 2: Self-Test
      drv.keypad("3"); // Menu 9 item 3: Panel Key Test
      drv.keypad("4"); // Menu 9 item 4: LCD Color Pattern Test
      drv.tick(10);

      const pOff = drv.probe();
      assert.equal(getPowerMode(drv), "off", "Attempting Menu 9 / PM-31 / Self-Test while OFF must never power on radar");
      assert.equal(getMenuInfo(drv).open, false, "Main Menu must remain closed while powered OFF");
      assert.equal(pOff.pm31Active, false, "PM-31 must remain inactive (pm31Active === false) while powered OFF");
      assert.equal(pOff.pm31ArcLevel, 0, "PM-31 arc level must stay 0 while powered OFF");
      assert.equal(pOff.selfTestMode, "none", 'Self-Test must remain blocked (selfTestMode === "none") while powered OFF');
      const cOff = readHourCounters(drv);
      assert.equal(cOff.txTime, 0, "TX counter must stay 0 while powered OFF");
      assert.ok(cOff.onTime !== null && cOff.onTime >= 0, `ON counter must be non-null and >= 0 while OFF, got ${cOff.onTime}`);

      // Boot to STBY and tick 5s -> ON increments, TX stays 0
      drv.powerOnToStandby({fastWarmup: true});
      assert.equal(getPowerMode(drv), "standby");
      const cStby0 = readHourCounters(drv);
      drv.tick(5);
      const cStby1 = readHourCounters(drv);
      assert.ok(cStby0.onTime !== null && cStby1.onTime !== null, "Adapter probe/state must expose ON time counter");
      assert.ok(cStby1.onTime > cStby0.onTime, `ON counter must increment in STBY (${cStby0.onTime} -> ${cStby1.onTime})`);
      assert.equal(cStby1.txTime, cStby0.txTime, `TX counter must NOT increment in STBY (${cStby0.txTime} -> ${cStby1.txTime})`);

      // Enter TX and tick 5s -> BOTH ON and TX increment monotonically
      drv.press("stby_tx");
      assert.equal(getPowerMode(drv), "transmit");
      const cTx0 = readHourCounters(drv);
      drv.tick(5);
      const cTx1 = readHourCounters(drv);
      assert.ok(cTx1.onTime > cTx0.onTime, `ON counter must increment in TX (${cTx0.onTime} -> ${cTx1.onTime})`);
      assert.ok(cTx1.txTime > cTx0.txTime, `TX counter must increment in TX (${cTx0.txTime} -> ${cTx1.txTime})`);
      assert.ok(cTx1.onTime >= cTx1.txTime && cTx1.txTime >= 0);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T2-170",
    name: "Hardware Fault Fixtures (triggerFault, videoFault, azimuthFault, headlineFault) Raise Distinct Alarms & Recover",
    features: ["F33"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([loadAdapter(), loadScenarios()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv, {useSkipWarmup: true});

      const hwFaults = [
        {fixture: "triggerFault", pattern: /TRIG/i},
        {fixture: "videoFault", pattern: /VIDEO/i},
        {fixture: "azimuthFault", pattern: /AZIM|BP|BEARING/i},
        {fixture: "headlineFault", pattern: /HEAD|HL/i},
      ];

      for (const f of hwFaults) {
        drv.fixture(f.fixture, true);
        drv.tick(2);
        const al = getAlarmInfo(drv);
        const sigs = readActiveAlarmSignatures(drv);
        const hwInfo = JSON.stringify(al.hardwareFaults ?? {});
        assert.ok(
          f.pattern.test(sigs) || f.pattern.test(hwInfo),
          `Hardware fixture ${f.fixture} must raise matching fault/alarm (sigs=[${sigs}], hw=${hwInfo})`,
        );
        drv.assertCanonicalState();
        drv.fixture(f.fixture, false);
        drv.tick(2);
      }

      // After clearing all 4, none of the 4 HW fault alarms remain active
      const clearedSigs = readActiveAlarmSignatures(drv);
      for (const f of hwFaults) {
        assert.equal(f.pattern.test(clearedSigs), false, `Cleared ${f.fixture} must not persist in alarm queue: [${clearedSigs}]`);
      }
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T2-171",
    name: "Panel Key Test Mode Isolates Physical Key Presses From Radar Settings & Exits Cleanly",
    features: ["F33"],
    edgeCases: [],
    async run() {
      const [{FAR2127_MAIN_MENU_TREE}, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv, {useSkipWarmup: true});

      const rangeBefore = getRangeInfo(drv).rangeNm;
      const modeBefore = getPresentationInfo(drv).presentationMode;
      const dispBefore = readDisplaySnapshot(drv);
      assert.ok(typeof dispBefore.brill === "number" && Number.isFinite(dispBefore.brill), `screenBrillPct must be finite before Panel Test, got ${dispBefore.brill}`);
      assert.ok(typeof dispBefore.palette === "string" && dispBefore.palette.length > 0, `paletteId must be non-empty before Panel Test, got ${dispBefore.palette}`);

      openMenu9SubMode(drv, FAR2127_MAIN_MENU_TREE, /panelTest|panel\.?test/i);
      const pTest = drv.probe();
      assert.ok(
        /panel/i.test(String(pTest?.selfTestMode ?? "")) || Boolean(getMenuInfo(drv).panelTest),
        `Must enter Panel Key Test mode via Menu 9, got selfTestMode=${String(pTest?.selfTestMode)}`,
      );

      // Press/rotate operational radar controls during Panel Test -> radar range/mode/palette/brilliance must NOT mutate
      drv.press("range_plus");
      drv.press("mode");
      drv.press("brill_cycle");
      drv.rotate("brill", -4);
      const dispDuring = readDisplaySnapshot(drv);
      assert.equal(getRangeInfo(drv).rangeNm, rangeBefore, "range_plus during Panel Key Test must NOT change active range scale");
      assert.equal(getPresentationInfo(drv).presentationMode, modeBefore, "mode press during Panel Key Test must NOT change presentation mode");
      assert.equal(dispDuring.palette, dispBefore.palette, "brill_cycle during Panel Key Test must NOT change color palette");
      assert.equal(dispDuring.brill, dispBefore.brill, "brill rotation during Panel Key Test must NOT alter screen brilliance");

      // Exit Panel Test cleanly via menu/cancel and confirm normal radar keys work again
      drv.press("menu");
      if (/panel/i.test(String(drv.probe()?.selfTestMode ?? ""))) drv.keypad("9");
      if (getMenuInfo(drv).open) drv.press("menu");
      assert.equal(drv.probe().selfTestMode, "none", 'Panel Key Test must exit back to selfTestMode === "none"');
      drv.press("range_plus");
      assert.notEqual(getRangeInfo(drv).rangeNm, rangeBefore, "Exiting Panel Test must restore normal range_plus operation");
      drv.assertCanonicalState();
    },
  },

  {
    id: "T2-172",
    name: "LCD Color Pattern Test Exits Cleanly Without Corrupting Palette, Echo Color or Brilliance",
    features: ["F33"],
    edgeCases: [],
    async run() {
      const [{FAR2127_MAIN_MENU_TREE}, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv, {useSkipWarmup: true});

      const beforeDisp = readDisplaySnapshot(drv);
      assert.ok(typeof beforeDisp.palette === "string" && beforeDisp.palette.length > 0, `paletteId must be non-empty before LCD Test, got ${beforeDisp.palette}`);
      assert.ok(typeof beforeDisp.echoColor === "string" && beforeDisp.echoColor.length > 0, `echoColor must be non-empty before LCD Test, got ${beforeDisp.echoColor}`);
      assert.ok(typeof beforeDisp.brill === "number" && Number.isFinite(beforeDisp.brill), `screenBrillPct must be finite before LCD Test, got ${beforeDisp.brill}`);

      openMenu9SubMode(drv, FAR2127_MAIN_MENU_TREE, /lcdTest|lcd\.?test/i);
      const pLcd = drv.probe();
      assert.ok(
        /lcd/i.test(String(pLcd?.selfTestMode ?? "")) || Boolean(getMenuInfo(drv).lcdTest),
        `Must enter LCD Color Pattern Test mode via Menu 9, got selfTestMode=${String(pLcd?.selfTestMode)}`,
      );

      // Cycle pattern steps via enter_mark / tb_left then exit cleanly
      drv.press("enter_mark");
      drv.press("tb_left");
      drv.press("menu");
      if (/lcd/i.test(String(drv.probe()?.selfTestMode ?? ""))) drv.keypad("9");
      if (getMenuInfo(drv).open) drv.press("menu");
      assert.equal(drv.probe().selfTestMode, "none", 'LCD Color Pattern Test must exit back to selfTestMode === "none"');

      const afterDisp = readDisplaySnapshot(drv);
      assert.equal(afterDisp.palette, beforeDisp.palette, "LCD Color Pattern Test exit must preserve original paletteId");
      assert.equal(afterDisp.echoColor, beforeDisp.echoColor, "LCD Color Pattern Test exit must preserve original echoColor");
      assert.equal(afterDisp.brill, beforeDisp.brill, "LCD Color Pattern Test exit must preserve original screenBrillPct");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // =========================================================================
  // Feature F34: Numbered Main Menu (1-9) & Context Submenus
  // =========================================================================
  {
    id: "T2-173",
    name: "FAR2127_MAIN_MENU_TREE Structural Integrity: Deeply Frozen, Exact 9 Categories (1..9), Unique IDs & Non-Empty Sub-Items",
    features: ["F34"],
    edgeCases: [],
    async run() {
      const spec = await loadSpec();
      const tree = spec.FAR2127_MAIN_MENU_TREE;
      assert.ok(Array.isArray(tree), "spec.mjs must export FAR2127_MAIN_MENU_TREE array");
      assert.equal(tree.length, 9, `FAR2127_MAIN_MENU_TREE must have exactly 9 categories (1..9), got ${tree.length}`);
      assertDeepFrozen(tree, "FAR2127_MAIN_MENU_TREE");

      const ids = new Set();
      for (let i = 0; i < 9; i++) {
        const cat = tree[i];
        const expectedNum = i + 1;
        const catNum = cat.number ?? cat.index ?? cat.key ?? cat.digit;
        assert.equal(Number(catNum), expectedNum, `Category[${i}] must be numbered ${expectedNum}, got ${String(catNum)}`);
        assert.ok(typeof cat.id === "string" && cat.id.trim().length > 0, `Category ${expectedNum} must have non-empty id`);
        assert.equal(ids.has(cat.id), false, `Duplicate main menu category id "${cat.id}"`);
        ids.add(cat.id);
        const subItems = cat.items ?? cat.children ?? cat.submenus ?? [];
        assert.ok(Array.isArray(subItems) && subItems.length > 0, `Category ${expectedNum} (${cat.id}) must have non-empty sub-items`);
      }

      // Strict-mode mutation attempt must throw TypeError
      assert.throws(() => {
        tree.push({id: "hack"});
      }, TypeError, "Frozen FAR2127_MAIN_MENU_TREE must reject mutation");
      assert.throws(() => {
        tree[0].id = "mutated";
      }, TypeError, "Frozen FAR2127_MAIN_MENU_TREE entries must reject property mutation");
    },
  },

  {
    id: "T2-174",
    name: "Main Menu Blocked While Powered OFF & Closed Cleanly on Power Shutdown",
    features: ["F34"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_BOXES}, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});

      // Powered OFF: menu key & menu box must not open Main Menu
      assert.equal(getPowerMode(drv), "off");
      drv.press("menu");
      drv.clickScreenBox("menu", FAR2127_SCREEN_BOXES);
      assert.equal(getMenuInfo(drv).open, false, "Main Menu must remain closed while powered OFF");

      // Boot TX, open Main Menu, then hold power > 3s -> closes menu and enters OFF
      bootToTx(drv, {useSkipWarmup: true});
      drv.press("menu");
      assert.equal(getMenuInfo(drv).open, true, "Main Menu must open in TX");

      drv.powerOff();
      assert.equal(getPowerMode(drv), "off", "3200ms power hold must shut radar OFF");
      assert.equal(getMenuInfo(drv).open, false, "Powering OFF must cleanly close open Main Menu");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T2-175",
    name: "Main Menu Out-of-Bounds Keypad & Wheel Navigation Never Crashes or Escapes Menu Bounds",
    features: ["F34"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([loadAdapter(), loadScenarios()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv, {useSkipWarmup: true});

      const rangeBefore = getRangeInfo(drv).rangeNm;
      drv.press("menu");
      assert.equal(getMenuInfo(drv).open, true);

      // Extreme wheel rolls + edge keypad tokens
      drv.rotate("tb_wheel", 20);
      drv.rotate("tb_wheel", -20);
      drv.keypad("0");
      drv.keypad("*");
      drv.keypad("#");
      drv.keypad("9");
      drv.keypad("9");
      drv.keypad("9");

      // Must still be valid canonical state and never corrupt active range scale
      assert.equal(getRangeInfo(drv).rangeNm, rangeBefore, "Out-of-bounds menu navigation must not corrupt radar range scale");
      drv.assertCanonicalState();

      // Ensure menu can be closed cleanly
      if (getMenuInfo(drv).open) drv.press("menu");
      assert.equal(getMenuInfo(drv).open, false, "Menu must close cleanly after edge keypad/wheel stress");
      drv.verifyReplay();
    },
  },

  {
    id: "T2-176",
    name: "Context Submenu (tb_right) Outside Interactive Boxes or On Non-Menu Areas Fails Gracefully",
    features: ["F34"],
    edgeCases: [],
    async run() {
      const [{hitTestFar2127Screen}, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv, {useSkipWarmup: true});

      // Verify genuine outside-box / outside-PPI coordinates before sending tb_right
      const outsidePts = [[5, 500], [5, 700]];
      for (const [x, y] of outsidePts) {
        const hit = hitTestFar2127Screen(x, y);
        assert.equal(hit.region, "outside", `Coordinate (${x},${y}) must be outside PPI and interactive boxes`);
        drv.touch(x, y, "move");
        drv.press("tb_right");
      }

      // Must not crash, toggle TX/STBY, or leave corrupt state; radar stays in transmit
      assert.equal(getPowerMode(drv), "transmit");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T2-177",
    name: "Menu Open Preserves Live World Clock, Active TX & ARPA Tracking (Zero Simulation Freeze)",
    features: ["F34"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([loadAdapter(), loadScenarios()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv, {useSkipWarmup: true});

      const tickBefore = drv.world().simTick;
      const latBefore = drv.world().ownship.lat;
      const lonBefore = drv.world().ownship.lon;

      drv.press("menu");
      assert.equal(getMenuInfo(drv).open, true, "Main Menu must be open");

      drv.tick(5);
      assert.equal(drv.world().simTick, tickBefore + 5, "World clock must advance by 5 ticks while Main Menu is open");
      assert.equal(getPowerMode(drv), "transmit", "Opening Main Menu must preserve active TX state");
      assert.ok(
        drv.world().ownship.lat !== latBefore || drv.world().ownship.lon !== lonBefore,
        "Ownship motion must continue while Main Menu is open",
      );

      drv.press("menu");
      assert.equal(getMenuInfo(drv).open, false);
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // =========================================================================
  // Feature F35: Internal NMEA-0183 $RA* Bus & 3-Device Bridge Sync
  // =========================================================================
  {
    id: "T2-178",
    name: "NMEA Field Sanitizer Strips Delimiters ($*,!^~), Control Chars & Vietnamese Diacritics Preventing Sentence Injection",
    features: ["F35"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const cleaned = arpaMod.sanitizeFar2127NmeaField("Tàu Đỏ$GPGGA,1,2*FF\r\n!^~", 20);
      assert.equal(typeof cleaned, "string");
      assert.ok(cleaned.length <= 20, `Sanitized field exceeded maxLen 20: "${cleaned}"`);
      assert.doesNotMatch(cleaned, /[\$*,!\^~\r\n]/, `Sanitized field retained forbidden NMEA delimiter: "${cleaned}"`);
      assert.ok(cleaned.includes("D"), `Vietnamese Đ must transliterate cleanly to D, got "${cleaned}"`);

      // Pass hostile target name & alarm text into encoders -> output MUST still pass strict IEC 61162-1 validation
      const ttm = arpaMod.encodeFar2127Rattm({
        targetNumber: 7,
        id: "T07",
        name: "EVIL$GPGGA,1,2*FF\r\n!^~",
        status: "tracking",
        rangeNm: 3.25,
        bearingDeg: 45.2,
        bearingRef: "T",
        sogKn: 12.5,
        cogDeg: 180.0,
        courseRef: "T",
        cpaNm: 0.45,
        tcpaMin: 12.3,
        referenceTarget: false,
        acquisitionType: "M",
      }, {simTick: 60});
      assert.ok(ttm.length <= 82, `$RATTM must stay <= 82 chars, got ${ttm.length}: ${ttm}`);
      assert.equal(ttm.indexOf("$", 1), -1, `$RATTM must contain ZERO embedded $ delimiters: ${ttm}`);
      const pTtm = parseAndValidateFar2127Nmea(ttm);
      assert.equal(pTtm.valid, true, `Sanitized $RATTM must pass strict validator: ${ttm} (${pTtm.reason})`);

      const alr = arpaMod.encodeFar2127Raalr({
        alrId: "001",
        active: true,
        acked: false,
        text: "Tàu Đỏ$FAKE,1,2*99\r\n!^~ALARM",
      }, {simTick: 60});
      assert.ok(alr.length <= 82, `$RAALR must stay <= 82 chars, got ${alr.length}: ${alr}`);
      assert.equal(alr.indexOf("$", 1), -1, `$RAALR must contain ZERO embedded $ delimiters: ${alr}`);
      const pAlr = parseAndValidateFar2127Nmea(alr);
      assert.equal(pAlr.valid, true, `Sanitized $RAALR must pass strict validator: ${alr} (${pAlr.reason})`);
    },
  },

  {
    id: "T2-179",
    name: "NMEA 100-Target Boundary: Target #100 Encodes as \"00\" in $RATTM & $RATTD Chunks 100 Targets into 34 Valid <=82-Char Sentences",
    features: ["F35"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const targets100 = [];
      for (let i = 1; i <= 100; i++) {
        targets100.push({
          targetNumber: i,
          id: `T${String(i).padStart(2, "0")}`,
          name: `TGT${i}`,
          status: "tracking",
          rangeNm: 2.0 + (i % 20) * 0.5,
          bearingDeg: (i * 3.5) % 360,
          bearingRef: "T",
          sogKn: 10.0,
          cogDeg: (i * 7) % 360,
          courseRef: "T",
          cpaNm: 1.5,
          tcpaMin: 20.0,
          referenceTarget: false,
          acquisitionType: "M",
        });
      }

      // Target #100 encodes as "00" per IEC 61162-1 TTM 2-digit convention
      const ttm100 = arpaMod.encodeFar2127Rattm(targets100[99], {simTick: 120});
      const parsed100 = parseAndValidateFar2127Nmea(ttm100);
      assert.equal(parsed100.valid, true, `$RATTM for target #100 invalid: ${ttm100} (${parsed100.reason})`);
      assert.equal(parsed100.fields[0], "00", `Target #100 must encode field[0]="00", got "${parsed100.fields[0]}"`);
      assert.ok(ttm100.length <= 82);

      // 100 targets chunk into ceil(100 / 3) = 34 (0x22) valid <=82-char $RATTD sentences
      const ttdList = arpaMod.encodeFar2127Rattd(targets100, {simTick: 120});
      assert.equal(ttdList.length, 34, `100 targets must chunk into 34 $RATTD sentences, got ${ttdList.length}`);
      for (let i = 0; i < ttdList.length; i++) {
        const s = ttdList[i];
        assert.ok(s.length <= 82, `$RATTD[${i}] exceeded 82 chars (${s.length}): ${s}`);
        const parsed = parseAndValidateFar2127Nmea(s);
        assert.equal(parsed.valid, true, `$RATTD[${i}] failed validator: ${s} (${parsed.reason})`);
        assert.equal(parsed.fields[0], "22", `$RATTD[${i}] total hex must be "22" (34), got "${parsed.fields[0]}"`);
        const expectedIdxHex = (i + 1).toString(16).toUpperCase().padStart(2, "0");
        assert.equal(parsed.fields[1], expectedIdxHex, `$RATTD[${i}] seq hex mismatch: expected ${expectedIdxHex}, got ${parsed.fields[1]}`);
      }
    },
  },

  {
    id: "T2-180",
    name: "NMEA Sensor Fault Degradation ($RAOSD \"V\" & $RATTM \"R\") & verifyFar2127NmeaSentence Corruption Rejection",
    features: ["F35"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const ownship = {lat: 10.5, lon: 106.75, hdgDeg: 90, cogDeg: 90, sogKn: 12, stwKn: 12};

      // Under headingSensorFault: $RAOSD status="V" with blank HDG, $RATTM refs="R"
      const osdFault = arpaMod.encodeFar2127Raosd({
        ownship,
        radarState: makeFlatRadarState(),
        fixtures: {headingSensorFault: true},
      });
      const pOsd = parseAndValidateFar2127Nmea(osdFault);
      assert.equal(pOsd.valid, true, `Degraded $RAOSD must still be valid NMEA: ${osdFault} (${pOsd.reason})`);
      assert.equal(pOsd.fields[1], "V", `$RAOSD status under headingSensorFault must be "V", got "${pOsd.fields[1]}"`);
      assert.equal(pOsd.fields[0], "", `$RAOSD heading field under headingSensorFault must blank, got "${pOsd.fields[0]}"`);

      const ttmFault = arpaMod.encodeFar2127Rattm({
        targetNumber: 1,
        id: "T01",
        name: "FAULT REL",
        status: "tracking",
        rangeNm: 4.0,
        bearingDeg: null,
        relBearingDeg: 35.0,
        bearingRef: "R",
        sogKn: null,
        relSpeedKn: 14.0,
        cogDeg: null,
        relCourseDeg: 215.0,
        courseRef: "R",
        cpaNm: 0.8,
        tcpaMin: 15.0,
        acquisitionType: "M",
      }, {fixtures: {headingSensorFault: true}, simTick: 30});
      const pTtm = parseAndValidateFar2127Nmea(ttmFault);
      assert.equal(pTtm.valid, true, `Degraded $RATTM must still be valid NMEA: ${ttmFault} (${pTtm.reason})`);
      assert.equal(pTtm.fields[3], "R", `$RATTM bearingRef must be "R" under headingSensorFault`);
      assert.equal(pTtm.fields[6], "R", `$RATTM courseRef must be "R" under headingSensorFault`);

      // verifyFar2127NmeaSentence positive & corruption checks
      assert.equal(arpaMod.verifyFar2127NmeaSentence(osdFault), true);
      assert.equal(arpaMod.verifyFar2127NmeaSentence(ttmFault), true);

      const starIdx = ttmFault.lastIndexOf("*");
      const origHex = ttmFault.slice(starIdx + 1);
      const flippedHex = ((parseInt(origHex, 16) ^ 0x01) & 0xff).toString(16).toUpperCase().padStart(2, "0");
      const corruptedSamples = [
        ttmFault.replace("$RATTM", "$GPTTM"),                                                // Wrong talker GP instead of RA
        "$RATTM,01,5.00,053.1,T,10.0,270.0,T,0.71,27.0,N,TARGET01,T,,000000.00,M*1f",         // Lowercase hex checksum (*1f vs *1F)
        `${ttmFault.slice(0, starIdx + 1)}${flippedHex}`,                                     // 1-bit flipped checksum
        ttmFault.slice(0, starIdx),                                                           // Missing *XX
        `${ttmFault}\r\n$EXTRA*00`,                                                           // Embedded CRLF injection
        null,
        123,
        {},
      ];
      for (const bad of corruptedSamples) {
        assert.equal(
          arpaMod.verifyFar2127NmeaSentence(bad),
          false,
          `verifyFar2127NmeaSentence must reject corrupted/invalid input: ${String(bad)}`,
        );
      }
    },
  },

  {
    id: "T2-181",
    name: "3-Device Bridge Sync Rejects Unknown Target Device ID & Invalid Inputs Without Corrupting Peer Devices",
    features: ["F35"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({
        adapters: [FCV588_ADAPTER, MDC2060_ADAPTER, FAR2127_ADAPTER],
        scenario: DEFAULT_BRIDGE_WORLD_SCENARIO,
        targetId: FAR2127_ADAPTER.id,
      });
      drv.tick(3);

      const fcvBefore = fingerprint(drv.state(FCV588_ADAPTER.id));
      const mdcBefore = fingerprint(drv.state(MDC2060_ADAPTER.id));
      const farBefore = fingerprint(drv.state(FAR2127_ADAPTER.id));

      // Unknown target device ID must throw fail-closed
      assert.throws(() => {
        drv.dispatch({kind: "press", control: "stby_tx"}, "unknown.device");
      }, "Dispatching to unknown bridge device ID must throw");

      // Invalid FAR-2127 control must throw fail-closed
      assert.throws(() => {
        drv.dispatch({kind: "press", control: "nonexistent_ctrl"}, FAR2127_ADAPTER.id);
      }, "Dispatching unknown FAR-2127 control must throw");

      // Peer FCV-588, MDC-2060 & FAR-2127 states stay byte-identical
      assert.equal(fingerprint(drv.state(FCV588_ADAPTER.id)), fcvBefore, "FCV-588 state must stay untouched after rejected dispatch");
      assert.equal(fingerprint(drv.state(MDC2060_ADAPTER.id)), mdcBefore, "MDC-2060 state must stay untouched after rejected dispatch");
      assert.equal(fingerprint(drv.state(FAR2127_ADAPTER.id)), farBefore, "FAR-2127 state must stay untouched after rejected dispatch");
    },
  },

  {
    id: "T2-182",
    name: "3-Device Bridge Sync Replay Rejects Cross-Device Tampered Envelope & Preserves World Bus Purity",
    features: ["F35"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const adapters = [FCV588_ADAPTER, MDC2060_ADAPTER, FAR2127_ADAPTER];
      const drv = createFarBridgeDriver({
        adapters,
        scenario: DEFAULT_BRIDGE_WORLD_SCENARIO,
        targetId: FAR2127_ADAPTER.id,
      });

      // Run synchronized multi-device ops
      drv.tick(2);
      drv.fixture("skipWarmup", true, FAR2127_ADAPTER.id);
      drv.holdPress("power", 150, FAR2127_ADAPTER.id);
      drv.press("stby_tx", FAR2127_ADAPTER.id);
      drv.press("range_plus", FAR2127_ADAPTER.id);
      drv.tick(3);

      // Valid bridge replay passes exact hash check
      const {envelope} = drv.verifyReplay();

      // Tamper finalBridgeHash -> replayBridgeSession MUST reject
      const badHash = structuredClone(envelope);
      badHash.finalBridgeHash = badHash.finalBridgeHash.slice(0, -1) + (badHash.finalBridgeHash.endsWith("0") ? "1" : "0");
      assert.throws(
        () => replayBridgeSession(adapters, DEFAULT_BRIDGE_WORLD_SCENARIO, badHash),
        "Tampered finalBridgeHash must be rejected",
      );

      // Tamper history[i].targetId -> replayBridgeSession MUST reject
      const badTarget = structuredClone(envelope);
      const nonBridgeIdx = badTarget.history.findIndex(e => (e.targetId ?? e.target) === FAR2127_ADAPTER.id);
      assert.ok(nonBridgeIdx >= 0, "Replay history must contain FAR-2127 targeted event");
      if (Object.hasOwn(badTarget.history[nonBridgeIdx], "targetId")) {
        badTarget.history[nonBridgeIdx].targetId = MDC2060_ADAPTER.id;
      } else {
        badTarget.history[nonBridgeIdx].target = MDC2060_ADAPTER.id;
      }
      assert.throws(
        () => replayBridgeSession(adapters, DEFAULT_BRIDGE_WORLD_SCENARIO, badTarget),
        "Tampered history event target device must be rejected",
      );

      // Tamper deviceOrder list -> replayBridgeSession MUST reject
      const badDevices = structuredClone(envelope);
      if (Array.isArray(badDevices.deviceOrder)) {
        badDevices.deviceOrder = badDevices.deviceOrder.slice(0, 2);
      } else {
        badDevices.devices = badDevices.devices.slice(0, 2);
      }
      assert.throws(
        () => replayBridgeSession(adapters, DEFAULT_BRIDGE_WORLD_SCENARIO, badDevices),
        "Tampered bridge deviceOrder list must be rejected",
      );

      // Core bridge sensorBus preserves unmodified world scenario identity
      assert.equal(drv.bus().scenarioId, DEFAULT_BRIDGE_WORLD_SCENARIO.id);
      drv.assertCanonicalState();
    },
  },
];
