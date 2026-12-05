/**
 * Tier 2 Opaque-Box E2E Suite 5: IMO ARPA/TT (100), Vectors/Past Positions,
 * Reference Targets (REF), Multi-Target Data/List, Trial Maneuver, AIS (1000) & [FUSION] Bounds.
 * Covers T2-127..T2-162 (36 tests: F25:6, F26..F31:5 each;
 *   E04: T2-134,154; E06: T2-127,128; E07: T2-129,130; E08: T2-148,149; E14: T2-153,158,159,160).
 * STRICT OPAQUE-BOX: ZERO top-level imports of src/devices/far2127/* or web/far2127/*.
 */
import assert from "node:assert/strict";
import {
  loadAdapter,
  loadArpaAis,
  loadScenarios,
} from "./helpers/module-loader.mjs";
import {
  advanceMaritimeWorld,
  assertCanonicalJsonValue,
  createFarBridgeDriver,
  deepCloneFreeze,
  fingerprint,
  getArpaInfo,
  getPowerMode,
  initialMaritimeWorldState,
  projectMaritimeSensorBus,
} from "./helpers/session-driver.mjs";
import {
  buildSyntheticFarScenario,
  buildSyntheticMaritimeBus,
  offsetLatLon,
  predictDynamicTrialManeuver,
  predictStaticTrialManeuver,
} from "./helpers/signal-oracle.mjs";

export const TIER = 2;
export const SUITE = "tier2-arpa-ais-trial-bounds";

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
    pastPosnInterval: "OFF",
    pastPosnPoints: 5,
    pastPosnMode: "TRUE",
    cpaAlarmOn: true,
    cpaLimitNm: 1.0,
    tcpaLimitMin: 30,
    speedSource: "LOG",
    manualSpeedKn: 10,
    setDeg: 0,
    driftKn: 0,
    aisDisplayMode: "ALL",
    aisFilterRangeNm: 24,
    aisFilterClasses: ["A", "B", "ATON", "SART"],
    aisCpaAlarmOn: true,
    aisScaledSymbolOn: true,
    fusionEnabled: true,
    fusionPriority: "TT",
    fusionRangeGateNm: 0.2,
    fusionBearingGateDeg: 3.0,
    fusionSpeedGateKn: 2.5,
    fusionCourseGateDeg: 15.0,
    ...overrides,
  };
}

function buildManyTargetsScenario(count, {minRangeNm = 2.0, maxRangeNm = 23.0, sogKn = 0} = {}) {
  const targets = [];
  const span = maxRangeNm - minRangeNm;
  for (let i = 0; i < count; i++) {
    const azDeg = (i * 137.508) % 360;
    const rangeNm = Math.round((minRangeNm + ((i % 21) / 20) * span) * 100) / 100;
    targets.push({
      mmsi: `57480${String(i + 1).padStart(4, "0")}`,
      name: `MASS VESSEL ${i + 1}`,
      azDeg,
      rangeNm,
      sogKn,
      cogDeg: (i * 37) % 360,
      rcsSqm: 1200,
    });
  }
  return buildSyntheticFarScenario({
    id: `far2127-mass-${count}`,
    seed: 55100 + count,
    ownshipLat: 10.5,
    ownshipLon: 106.75,
    ownshipHdgDeg: 0,
    ownshipSogKn: 0,
    targets,
  });
}

function stabilizeSingleTarget(arpaMod, scen, {radarOverrides = {}, fixtures = {fastArpaAcq: true}, steps = 4} = {}) {
  let ws = initialMaritimeWorldState(scen);
  let bus = projectMaritimeSensorBus(scen, ws);
  let st = arpaMod.initialFar2127ArpaAisState();
  const radarState = makeFlatRadarState(radarOverrides);
  const acq = arpaMod.acquireFar2127ArpaTarget(st, ws, {
    mmsi: ws.targets[0].mmsi,
    acquisitionType: "M",
    radarState,
    maritimeBus: bus,
    scenario: scen,
    fixtures,
    simTick: 0,
  });
  assert.equal(acq.ok, true, `Initial target acquisition must succeed: ${acq.reason}`);
  st = acq.state;
  for (let tick = 1; tick <= steps; tick++) {
    ws = advanceMaritimeWorld(scen, ws, 1);
    bus = projectMaritimeSensorBus(scen, ws);
    st = arpaMod.stepFar2127ArpaAis(st, {
      worldState: ws,
      maritimeBus: bus,
      radarState,
      scenario: scen,
      shadowedTargetIds: [],
      fixtures,
      simTick: tick,
    });
  }
  return {st, ws, bus, radarState, targetId: acq.targetId};
}

function makeAisEntryFromOffset({ownship, mmsi, name, dxNm, dyNm, cogDeg, sogKn, shipClass = "A"}) {
  const rangeNm = Math.hypot(dxNm, dyNm);
  const bearingDeg = rangeNm < 1e-9 ? 0 : (((Math.atan2(dxNm, dyNm) * 180) / Math.PI) % 360 + 360) % 360;
  const pos = offsetLatLon(ownship.lat, ownship.lon, bearingDeg, rangeNm);
  return {
    mmsi,
    name,
    callSign: `3W${mmsi.slice(-3)}`,
    shipClass,
    classType: shipClass,
    aisClass: shipClass,
    shipType: shipClass === "B" ? 37 : 70,
    navStatus: 0,
    lat: pos.lat,
    lon: pos.lon,
    sogKn,
    cogDeg,
    hdgDeg: cogDeg,
    rotDegPerMin: 0,
    lengthM: 120,
    beamM: 20,
    rangeNm,
    bearingDeg,
    dxNm,
    dyNm,
  };
}

export const TESTS = [
  // =========================================================================
  // Feature F25: IMO ARPA / TT (100 Targets, Manual & AZ1/AZ2 Auto-Acq)
  // =========================================================================
  {
    id: "T2-127",
    name: "ARPA 100-Target Manual Capacity Boundary: 101st Acquisition Rejected with TARGET FULL (MAN)",
    features: ["F25"],
    edgeCases: ["E06"],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildManyTargetsScenario(105, {minRangeNm: 2.0, maxRangeNm: 24.0, sogKn: 0});
      const ws = initialMaritimeWorldState(scen);
      const bus = projectMaritimeSensorBus(scen, ws);
      const radarState = makeFlatRadarState({rangeNm: 48});
      let st = arpaMod.initialFar2127ArpaAisState();

      // Acquire 100 distinct targets manually (T01..T100)
      for (let i = 0; i < 100; i++) {
        const res = arpaMod.acquireFar2127ArpaTarget(st, ws, {
          mmsi: ws.targets[i].mmsi,
          acquisitionType: "M",
          radarState,
          maritimeBus: bus,
          scenario: scen,
          simTick: 1,
        });
        assert.equal(res.ok, true, `Target ${i + 1}/100 acquisition must succeed (reason=${res.reason})`);
        assert.equal(res.targetId, `T${String(i + 1).padStart(2, "0")}`);
        st = res.state;
      }
      assert.equal(st.arpaTargets.length, 100, "ARPA table must hold exactly 100 tracks");
      const snap100 = fingerprint(st.arpaTargets);

      // 101st manual acquisition must fail closed with TARGET FULL (MAN)
      const over = arpaMod.acquireFar2127ArpaTarget(st, ws, {
        mmsi: ws.targets[100].mmsi,
        acquisitionType: "M",
        radarState,
        maritimeBus: bus,
        scenario: scen,
        simTick: 2,
      });
      assert.equal(over.ok, false, "101st manual acquisition must be rejected");
      assert.equal(over.reason, "TARGET_FULL_MAN");
      assert.equal(over.statusCue, "TARGET FULL (MAN)");
      assert.equal(over.alarmId, "ttFullMan");
      st = over.state;
      assert.equal(st.arpaTargets.length, 100, "Existing 100 tracks must stay intact");
      assert.equal(fingerprint(st.arpaTargets), snap100, "Rejected 101st acquisition must not alter existing 100 tracks");
      assert.equal(st.targetFullMan, true);
      assert.equal(st.capacityStatus, "TARGET-FULL");
      assert.ok(st.alarms.queue.some(a => a.id === "ttFullMan"), "ttFullMan alarm must be queued");

      // Cancel T05 -> clears capacity flags and frees slot T05 for reuse
      const cancelled = arpaMod.cancelFar2127ArpaTarget(st, "T05");
      assert.equal(cancelled.ok, true);
      assert.deepEqual(cancelled.cancelledIds, ["T05"]);
      assert.equal(cancelled.remainingCount, 99);
      st = cancelled.state;
      assert.equal(st.targetFullMan, false);
      assert.equal(st.capacityStatus, null);

      const reused = arpaMod.acquireFar2127ArpaTarget(st, ws, {
        mmsi: ws.targets[100].mmsi,
        acquisitionType: "M",
        radarState,
        maritimeBus: bus,
        scenario: scen,
        simTick: 3,
      });
      assert.equal(reused.ok, true, "101st target must succeed after cancelling T05");
      assert.equal(reused.targetId, "T05", "Freed lowest slot T05 must be reused");
      assertCanonicalJsonValue(reused.state, "arpaState100");
    },
  },

  {
    id: "T2-128",
    name: "ARPA 100-Target AZ1/AZ2 Auto-Acquisition Capacity Boundary: 101st+ Rejected with TARGET FULL (AUTO)",
    features: ["F25"],
    edgeCases: ["E06"],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildManyTargetsScenario(105, {minRangeNm: 2.0, maxRangeNm: 24.0, sogKn: 0});
      let ws = initialMaritimeWorldState(scen);
      let st = arpaMod.initialFar2127ArpaAisState();
      st = arpaMod.updateFar2127ZoneConfig(st, "az1", {
        enabled: true,
        innerNm: 1.5,
        outerNm: 26.0,
        fullCircle: true,
      });
      const radarState = makeFlatRadarState({
        rangeNm: 48,
        az1Active: true,
        az1InnerNm: 1.5,
        az1OuterNm: 26.0,
        az1FullCircle: true,
      });

      for (let tick = 1; tick <= 6; tick++) {
        ws = advanceMaritimeWorld(scen, ws, 1);
        const bus = projectMaritimeSensorBus(scen, ws);
        st = arpaMod.stepFar2127ArpaAis(st, {
          worldState: ws,
          maritimeBus: bus,
          radarState,
          scenario: scen,
          shadowedTargetIds: [],
          fixtures: {fastArpaAcq: true},
          simTick: tick,
        });
        if (st.arpaTargets.length === 100 && st.targetFullAuto) break;
      }

      assert.equal(st.arpaTargets.length, 100, "AZ1 auto-acquisition must cap strictly at 100 targets");
      assert.equal(st.targetFullAuto, true, "101st+ AZ1 target must set targetFullAuto=true");
      assert.equal(st.capacityStatus, "TARGET-FULL");
      assert.equal(st.lastCapacityCue, "TARGET FULL (AUTO)");
      assert.ok(st.alarms.queue.some(a => a.id === "ttFullAuto"), "ttFullAuto alarm must be raised in queue");
      assertCanonicalJsonValue(st, "arpaAzAutoFullState");
    },
  },

  {
    id: "T2-129",
    name: "ARPA Tracked Target Behind Landmass Shadow Transitions to LOST & Triggers LOST TRGT Alarm + Ack",
    features: ["F25"],
    edgeCases: ["E07"],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 10,
        targets: [{mmsi: "574925101", name: "SHADOW VESSEL", azDeg: 45, rangeNm: 3.5, cogDeg: 225, sogKn: 10}],
      });
      let {st, ws, radarState} = stabilizeSingleTarget(arpaMod, scen, {fixtures: {fastArpaAcq: true}, steps: 4});
      const t0 = st.arpaTargets[0];
      assert.equal(t0.status, "tracking", "Target must be stabilized in tracking state before shadowing");
      const sourceId = t0.sourceId;

      // Shadow target for 2 ticks (fastArpaAcq lostMissTicks === 2)
      for (let tick = 5; tick <= 6; tick++) {
        ws = advanceMaritimeWorld(scen, ws, 1);
        st = arpaMod.stepFar2127ArpaAis(st, {
          worldState: ws,
          maritimeBus: projectMaritimeSensorBus(scen, ws),
          radarState,
          scenario: scen,
          shadowedTargetIds: [sourceId],
          fixtures: {fastArpaAcq: true},
          simTick: tick,
        });
      }

      const tLost = st.arpaTargets[0];
      assert.equal(tLost.status, "lost", "Shadowed target must transition to lost");
      assert.equal(tLost.lostAcked, false, "Newly lost target must be unacknowledged");
      assert.equal(tLost.cpaNm, null, "Lost target must blank CPA");
      assert.equal(tLost.tcpaMin, null, "Lost target must blank TCPA");
      assert.equal(tLost.vector.visible, false, "Lost target must hide vector");
      const lostAlarm = st.alarms.queue.find(a => a.id === "ttLost");
      assert.ok(lostAlarm, "ttLost alarm must be present in alarms queue");
      assert.equal(lostAlarm.priority, 3, "ttLost alarm must have priority 3 (LOST)");
      assert.equal(st.alarms.buzzerActive, true, "Unacked ttLost alarm must sound buzzer");

      // Acknowledge ttLost -> clears queue & silences buzzer
      const ackRes = arpaMod.acknowledgeFar2127Alarm(st, "ttLost");
      assert.equal(ackRes.ok, true);
      st = ackRes.state;
      assert.equal(st.arpaTargets[0].lostAcked, true, "acknowledgeFar2127Alarm must set lostAcked=true");
      assert.equal(st.alarms.queue.some(a => a.id === "ttLost"), false, "Acknowledged ttLost must clear from queue");
      assert.equal(st.alarms.buzzerActive, false, "Buzzer must silence after acknowledging sole alarm");

      // Remove shadow next tick -> target recovers to tracking with missTicks === 0
      ws = advanceMaritimeWorld(scen, ws, 1);
      st = arpaMod.stepFar2127ArpaAis(st, {
        worldState: ws,
        maritimeBus: projectMaritimeSensorBus(scen, ws),
        radarState,
        scenario: scen,
        shadowedTargetIds: [],
        fixtures: {fastArpaAcq: true},
        simTick: 7,
      });
      assert.equal(st.arpaTargets[0].status, "tracking", "Unshadowed target must recover to tracking");
      assert.equal(st.arpaTargets[0].missTicks, 0, "Recovered target must reset missTicks to 0");
      assertCanonicalJsonValue(st, "arpaLostRecoverState");
    },
  },

  {
    id: "T2-130",
    name: "ARPA Target Exceeding 32 NM Limit Transitions to LOST & Direct Acquisition > 32 NM Rejected",
    features: ["F25"],
    edgeCases: ["E07"],
    async run() {
      const arpaMod = await loadArpaAis();
      // Part 1: Direct acquisition > 32 NM rejected
      const scenFar = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        targets: [{mmsi: "574925201", name: "DISTANT SHIP", azDeg: 90, rangeNm: 33.5, cogDeg: 90, sogKn: 0}],
      });
      const wsFar = initialMaritimeWorldState(scenFar);
      const resFar = arpaMod.acquireFar2127ArpaTarget(arpaMod.initialFar2127ArpaAisState(), wsFar, {
        mmsi: "574925201",
        acquisitionType: "M",
        radarState: makeFlatRadarState({rangeNm: 48}),
        maritimeBus: projectMaritimeSensorBus(scenFar, wsFar),
        scenario: scenFar,
        simTick: 0,
      });
      assert.equal(resFar.ok, false, "Acquiring target at 33.5 NM (> 32 NM) must fail");
      assert.equal(resFar.reason, "OUT_OF_RANGE");
      assert.equal(resFar.statusCue, "OUT OF RANGE");

      // Part 2: Acquire at 31.9 NM, stabilize, then move to 33.0 NM without fastArpaAcq (lostMissTicks = 5)
      const scenEdge = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        targets: [{mmsi: "574925202", name: "EDGE SHIP", azDeg: 90, rangeNm: 31.9, cogDeg: 90, sogKn: 0}],
      });
      let {st, radarState} = stabilizeSingleTarget(arpaMod, scenEdge, {
        radarOverrides: {rangeNm: 48},
        fixtures: {fastArpaAcq: true},
        steps: 3,
      });
      assert.equal(st.arpaTargets[0].status, "tracking");

      const scenBeyond = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        targets: [{mmsi: "574925202", name: "EDGE SHIP", azDeg: 90, rangeNm: 33.0, cogDeg: 90, sogKn: 0}],
      });
      const wsBeyond = initialMaritimeWorldState(scenBeyond);
      const busBeyond = projectMaritimeSensorBus(scenBeyond, wsBeyond);

      // Misses 1..4 must NOT yet mark lost under normal (non-fast) 5-tick loss window
      for (let miss = 1; miss <= 4; miss++) {
        st = arpaMod.stepFar2127ArpaAis(st, {
          worldState: wsBeyond,
          maritimeBus: busBeyond,
          radarState,
          scenario: scenBeyond,
          shadowedTargetIds: [],
          fixtures: {},
          simTick: 10 + miss,
        });
        assert.notEqual(st.arpaTargets[0].status, "lost", `Target > 32 NM must not mark lost early on miss ${miss}/5`);
      }

      // Miss 5 transitions to lost and raises ttLost alarm
      st = arpaMod.stepFar2127ArpaAis(st, {
        worldState: wsBeyond,
        maritimeBus: busBeyond,
        radarState,
        scenario: scenBeyond,
        shadowedTargetIds: [],
        fixtures: {},
        simTick: 15,
      });
      assert.equal(st.arpaTargets[0].status, "lost", "Target > 32 NM must transition to lost on miss 5");
      assert.ok(st.alarms.queue.some(a => a.id === "ttLost"), "ttLost alarm must fire on > 32 NM loss");
      assertCanonicalJsonValue(st, "arpaOutOfRangeLost");
    },
  },

  {
    id: "T2-131",
    name: "ARPA Manual Acquisition Rejects STBY, HW Faults, Blind Sector, Duplicate & Empty-Water Cursor",
    features: ["F25"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 10,
        targets: [{mmsi: "574925301", name: "REJ TEST", azDeg: 45, rangeNm: 3.0, cogDeg: 180, sogKn: 10}],
      });
      const ws = initialMaritimeWorldState(scen);
      const bus = projectMaritimeSensorBus(scen, ws);
      let st = arpaMod.initialFar2127ArpaAisState();

      // (a) Standby mode
      const rStby = arpaMod.acquireFar2127ArpaTarget(st, ws, {
        mmsi: "574925301",
        radarState: makeFlatRadarState({powerMode: "standby", transmitting: false}),
        maritimeBus: bus,
        simTick: 0,
      });
      assert.equal(rStby.ok, false);
      assert.equal(rStby.reason, "RADAR_NOT_TRANSMITTING");
      assert.equal(rStby.statusCue, "STBY");

      // (b) Hardware triggerFault
      const rHw = arpaMod.acquireFar2127ArpaTarget(st, ws, {
        mmsi: "574925301",
        radarState: makeFlatRadarState(),
        maritimeBus: bus,
        fixtures: {triggerFault: true},
        simTick: 0,
      });
      assert.equal(rHw.ok, false);
      assert.equal(rHw.reason, "RADAR_NOT_TRANSMITTING");

      // (c) Shadowed / blind sector target
      const rShadow = arpaMod.acquireFar2127ArpaTarget(st, ws, {
        mmsi: "574925301",
        radarState: makeFlatRadarState({blindSectors: [{enabled: true, startDeg: 30, endDeg: 60}]}),
        shadowedTargetIds: ["574925301"],
        maritimeBus: bus,
        simTick: 0,
      });
      assert.equal(rShadow.ok, false);
      assert.equal(rShadow.reason, "SHADOWED");
      assert.equal(rShadow.statusCue, "NO ECHO");

      // (d) Valid acquisition followed by duplicate acquisition
      const rOk = arpaMod.acquireFar2127ArpaTarget(st, ws, {
        mmsi: "574925301",
        radarState: makeFlatRadarState(),
        maritimeBus: bus,
        simTick: 1,
      });
      assert.equal(rOk.ok, true);
      st = rOk.state;

      const rDup = arpaMod.acquireFar2127ArpaTarget(st, ws, {
        mmsi: "574925301",
        radarState: makeFlatRadarState(),
        maritimeBus: bus,
        simTick: 2,
      });
      assert.equal(rDup.ok, false);
      assert.equal(rDup.reason, "ALREADY_TRACKED");

      // (e) Cursor in empty water
      const rEmpty = arpaMod.acquireFar2127ArpaTarget(st, ws, {
        rangeNm: 10.0,
        bearingDeg: 220,
        radarState: makeFlatRadarState(),
        maritimeBus: bus,
        simTick: 3,
      });
      assert.equal(rEmpty.ok, false);
      assert.equal(rEmpty.reason, "NO_ECHO");
      assertCanonicalJsonValue(st, "arpaRejectChecks");
    },
  },

  {
    id: "T2-132",
    name: "ARPA Cancel Non-Existent/Invalid ID Is Safe No-Op & AZ Zone Bounds Clamp to 32 NM Max",
    features: ["F25"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      let st = arpaMod.initialFar2127ArpaAisState();
      const baseFp = fingerprint(st);

      for (const badId of ["T99", "INVALID", 0, 101, null, undefined]) {
        const res = arpaMod.cancelFar2127ArpaTarget(st, badId);
        assert.equal(res.ok, false, `Cancelling invalid ID ${String(badId)} must return ok=false`);
        assert.deepEqual(res.cancelledIds, []);
        assertCanonicalJsonValue(res.state, `cancelInvalid(${String(badId)})`);
      }
      assert.equal(fingerprint(st), baseFp, "Original state must remain unmutated");

      // AZ1 clamping bounds: inner >= 0.1, outer <= 32.0, inner < outer
      const stClamped = arpaMod.updateFar2127ZoneConfig(st, "az1", {
        enabled: true,
        innerNm: -5,
        outerNm: 90,
      });
      assert.ok(stClamped.az1.innerNm >= 0.1, `AZ1 innerNm must clamp >= 0.1, got ${stClamped.az1.innerNm}`);
      assert.ok(stClamped.az1.outerNm <= 32.0, `AZ1 outerNm must clamp <= 32.0, got ${stClamped.az1.outerNm}`);
      assert.ok(stClamped.az1.outerNm >= stClamped.az1.innerNm + 0.05, "AZ1 outerNm must stay >= innerNm + 0.05");

      // Inverted bounds (inner > outer) must normalize cleanly without NaN or inversion
      const stInv = arpaMod.updateFar2127ZoneConfig(st, "az2", {
        enabled: true,
        innerNm: 20,
        outerNm: 10,
      });
      assert.ok(stInv.az2.outerNm > stInv.az2.innerNm && stInv.az2.outerNm <= 32.0, "AZ2 inverted bounds must normalize with outer > inner <= 32");
      assertCanonicalJsonValue(stInv, "arpaAzClamped");
    },
  },

  // =========================================================================
  // Feature F26: ARPA/AIS Vectors (TRUE/REL, OFF/30s/1-60m) & Past Positions
  // =========================================================================
  {
    id: "T2-133",
    name: "Vector Time Bounds Clamping (OFF=0, 30s=0.5, 1..60 min) & Preset Wrap-Around",
    features: ["F26"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 10,
        targets: [{mmsi: "574926101", name: "VEC SHIP", azDeg: 90, rangeNm: 4.0, cogDeg: 0, sogKn: 12}],
      });
      let {st, ws} = stabilizeSingleTarget(arpaMod, scen, {radarOverrides: {vectorMode: "TRUE", vectorTimeMin: 6}});

      const stepWithVec = (vectorTimeMin, simTick) => arpaMod.stepFar2127ArpaAis(st, {
        worldState: ws,
        maritimeBus: projectMaritimeSensorBus(scen, ws),
        radarState: makeFlatRadarState({vectorMode: "TRUE", vectorTimeMin}),
        scenario: scen,
        shadowedTargetIds: [],
        fixtures: {fastArpaAcq: true},
        simTick,
      });

      const sOff = stepWithVec(0, 10);
      assert.equal(sOff.arpaTargets[0].vector.visible, false, "vectorTimeMin=0 must hide vector");

      const sHalf = stepWithVec(0.5, 11);
      assert.equal(sHalf.arpaTargets[0].vector.visible, true, "vectorTimeMin=0.5 (30s) must show vector");
      assert.ok(Math.abs(sHalf.arpaTargets[0].vector.lengthNm - 0.1) < 0.03, `30s vector at 12 kn should be ~0.1 NM, got ${sHalf.arpaTargets[0].vector.lengthNm}`);

      const sHigh = stepWithVec(999, 12);
      assert.equal(sHigh.vectorTimeMin, 60, "vectorTimeMin=999 must clamp strictly to 60 min");

      const sNeg = stepWithVec(-5, 13);
      assert.equal(sNeg.vectorTimeMin, 0, "vectorTimeMin=-5 must clamp strictly to 0 (OFF)");
      assert.equal(sNeg.arpaTargets[0].vector.visible, false);

      // Preset cycle wrap-around
      assert.equal(arpaMod.cycleFar2127VectorTimePreset(15, 1), 0, "Cycling +1 past 15m preset must wrap to 0 (OFF)");
      assert.equal(arpaMod.cycleFar2127VectorTimePreset(0, -1), 15, "Cycling -1 below 0 (OFF) must wrap to 15m");
      assertCanonicalJsonValue(sHigh, "arpaVectorClamped");
    },
  },

  {
    id: "T2-134",
    name: "Heading Sensor Failure Forces TRUE Vectors & Past Positions to REL & Blanks True Kinematics",
    features: ["F26"],
    edgeCases: ["E04"],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 30,
        ownshipSogKn: 12,
        targets: [{mmsi: "574926201", name: "HDG FAULT TGT", azDeg: 60, rangeNm: 4.0, cogDeg: 240, sogKn: 14}],
      });
      const baseOverrides = {
        vectorMode: "TRUE",
        vectorTimeMin: 6,
        pastPosnMode: "TRUE",
        pastPosnInterval: "30s",
        pastPosnPoints: 5,
      };
      let {st, ws, radarState} = stabilizeSingleTarget(arpaMod, scen, {radarOverrides: baseOverrides, steps: 4});

      assert.equal(st.hdgValid, true);
      assert.equal(st.effectiveVectorMode, "TRUE");
      assert.ok(Number.isFinite(st.arpaTargets[0].bearingDeg), "Healthy HDG must produce finite true bearingDeg");
      assert.ok(Number.isFinite(st.arpaTargets[0].cogDeg), "Healthy HDG must produce finite cogDeg");
      assert.ok(Number.isFinite(st.arpaTargets[0].sogKn), "Healthy HDG must produce finite sogKn");

      // Inject headingSensorFault -> TRUE degrades to REL and True kinematics blank cleanly
      ws = advanceMaritimeWorld(scen, ws, 1);
      st = arpaMod.stepFar2127ArpaAis(st, {
        worldState: ws,
        maritimeBus: projectMaritimeSensorBus(scen, ws),
        radarState,
        scenario: scen,
        shadowedTargetIds: [],
        fixtures: {fastArpaAcq: true, headingSensorFault: true},
        simTick: 5,
      });

      const tFault = st.arpaTargets[0];
      assert.equal(st.hdgValid, false, "headingSensorFault must set hdgValid=false");
      assert.equal(st.effectiveVectorMode, "REL", "headingSensorFault must force effectiveVectorMode to REL");
      assert.equal(tFault.bearingDeg, null, "True bearingDeg must blank under headingSensorFault");
      assert.equal(tFault.bearingRef, "R", "bearingRef must degrade to R");
      assert.equal(tFault.courseRef, "R", "courseRef must degrade to R");
      assert.equal(tFault.cogDeg, null, "True cogDeg must blank under headingSensorFault");
      assert.equal(tFault.sogKn, null, "True sogKn must blank under headingSensorFault");
      assert.equal(tFault.bcrNm, null, "bcrNm must blank under headingSensorFault");
      assert.equal(tFault.bctMin, null, "bctMin must blank under headingSensorFault");
      assert.equal(tFault.vector.mode, "REL", "Target vector mode must degrade to REL");
      assert.ok(st.alarms.queue.some(a => a.id === "hdgFault"), "hdgFault alarm must be active");
      assertCanonicalJsonValue(st, "arpaHdgFaultRel");
    },
  },

  {
    id: "T2-135",
    name: "Speed Sensor Failure Forces TRUE Vectors to REL on LOG/BT While Preserving GPS/MAN Fallback",
    features: ["F26"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 10,
        targets: [{mmsi: "574926301", name: "SPD FAULT TGT", azDeg: 45, rangeNm: 4.0, cogDeg: 225, sogKn: 10}],
      });
      let {st, ws} = stabilizeSingleTarget(arpaMod, scen, {radarOverrides: {vectorMode: "TRUE", speedSource: "LOG"}, steps: 4});
      assert.equal(st.effectiveVectorMode, "TRUE");

      // Speed fault on LOG -> degrades to REL and raises spdFault
      ws = advanceMaritimeWorld(scen, ws, 1);
      st = arpaMod.stepFar2127ArpaAis(st, {
        worldState: ws,
        maritimeBus: projectMaritimeSensorBus(scen, ws),
        radarState: makeFlatRadarState({vectorMode: "TRUE", speedSource: "LOG"}),
        scenario: scen,
        shadowedTargetIds: [],
        fixtures: {fastArpaAcq: true, speedSensorFault: true},
        simTick: 5,
      });
      assert.equal(st.ownSpeedValid, false, "speedSensorFault on LOG must set ownSpeedValid=false");
      assert.equal(st.effectiveVectorMode, "REL", "speedSensorFault on LOG must degrade effectiveVectorMode to REL");
      assert.ok(st.alarms.queue.some(a => a.id === "spdFault"), "spdFault alarm must be active");

      // Switch speedSource to MAN (10 kn) -> recovers TRUE vectors even while LOG sensor remains faulted
      ws = advanceMaritimeWorld(scen, ws, 1);
      st = arpaMod.stepFar2127ArpaAis(st, {
        worldState: ws,
        maritimeBus: projectMaritimeSensorBus(scen, ws),
        radarState: makeFlatRadarState({vectorMode: "TRUE", speedSource: "MAN", manualSpeedKn: 10}),
        scenario: scen,
        shadowedTargetIds: [],
        fixtures: {fastArpaAcq: true, speedSensorFault: true},
        simTick: 6,
      });
      assert.equal(st.ownSpeedValid, true, "Switching to MAN speed must restore ownSpeedValid=true");
      assert.equal(st.effectiveVectorMode, "TRUE", "Switching to MAN speed must restore TRUE vector mode");
      assertCanonicalJsonValue(st, "arpaSpdFallback");
    },
  },

  {
    id: "T2-136",
    name: "Past Position History Strictly Capped at 5 or 10 Dots, Cleared When OFF & Suppressed on Lost",
    features: ["F26"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 8,
        targets: [{mmsi: "574926401", name: "PAST POSN SHIP", azDeg: 90, rangeNm: 5.0, cogDeg: 0, sogKn: 10}],
      });
      let {st, ws} = stabilizeSingleTarget(arpaMod, scen, {
        radarOverrides: {pastPosnInterval: "30s", pastPosnPoints: 5, pastPosnMode: "TRUE"},
        steps: 3,
      });

      // Step 15 intervals of 30s with pastPosnPoints=5 -> strictly capped at 5
      let simTick = 30;
      for (let i = 0; i < 15; i++) {
        ws = advanceMaritimeWorld(scen, ws, 30);
        simTick += 30;
        st = arpaMod.stepFar2127ArpaAis(st, {
          worldState: ws,
          maritimeBus: projectMaritimeSensorBus(scen, ws),
          radarState: makeFlatRadarState({pastPosnInterval: "30s", pastPosnPoints: 5, pastPosnMode: "TRUE"}),
          scenario: scen,
          shadowedTargetIds: [],
          fixtures: {fastArpaAcq: true},
          simTick,
          dtSec: 30,
        });
      }
      assert.equal(st.arpaTargets[0].pastPositions.length, 5, "pastPositions must cap strictly at 5 dots");

      // Switch to pastPosnPoints=10 and step 15 more intervals -> strictly capped at 10
      for (let i = 0; i < 15; i++) {
        ws = advanceMaritimeWorld(scen, ws, 30);
        simTick += 30;
        st = arpaMod.stepFar2127ArpaAis(st, {
          worldState: ws,
          maritimeBus: projectMaritimeSensorBus(scen, ws),
          radarState: makeFlatRadarState({pastPosnInterval: "30s", pastPosnPoints: 10, pastPosnMode: "TRUE"}),
          scenario: scen,
          shadowedTargetIds: [],
          fixtures: {fastArpaAcq: true},
          simTick,
          dtSec: 30,
        });
      }
      assert.equal(st.arpaTargets[0].pastPositions.length, 10, "pastPositions must cap strictly at 10 dots");

      // Turn pastPosnInterval OFF -> clears dots immediately
      ws = advanceMaritimeWorld(scen, ws, 1);
      simTick += 1;
      st = arpaMod.stepFar2127ArpaAis(st, {
        worldState: ws,
        maritimeBus: projectMaritimeSensorBus(scen, ws),
        radarState: makeFlatRadarState({pastPosnInterval: "OFF", pastPosnPoints: 10}),
        scenario: scen,
        shadowedTargetIds: [],
        fixtures: {fastArpaAcq: true},
        simTick,
      });
      assert.equal(st.arpaTargets[0].pastPositions.length, 0, "pastPosnInterval=OFF must clear pastPositions");

      // Rebuild dots then lose target -> suppressed on lost target
      for (let i = 0; i < 3; i++) {
        ws = advanceMaritimeWorld(scen, ws, 30);
        simTick += 30;
        st = arpaMod.stepFar2127ArpaAis(st, {
          worldState: ws,
          maritimeBus: projectMaritimeSensorBus(scen, ws),
          radarState: makeFlatRadarState({pastPosnInterval: "30s", pastPosnPoints: 5}),
          scenario: scen,
          shadowedTargetIds: [],
          fixtures: {fastArpaAcq: true},
          simTick,
          dtSec: 30,
        });
      }
      assert.ok(st.arpaTargets[0].pastPositions.length >= 2, "Must accumulate past position dots before loss check");

      const sourceId = st.arpaTargets[0].sourceId;
      for (let m = 0; m < 2; m++) {
        ws = advanceMaritimeWorld(scen, ws, 1);
        simTick += 1;
        st = arpaMod.stepFar2127ArpaAis(st, {
          worldState: ws,
          maritimeBus: projectMaritimeSensorBus(scen, ws),
          radarState: makeFlatRadarState({pastPosnInterval: "30s", pastPosnPoints: 5}),
          scenario: scen,
          shadowedTargetIds: [sourceId],
          fixtures: {fastArpaAcq: true},
          simTick,
        });
      }
      assert.equal(st.arpaTargets[0].status, "lost");
      assert.equal(st.arpaTargets[0].pastPositions.length, 0, "Lost target must clear pastPositions");
      assertCanonicalJsonValue(st, "arpaPastPosnBounds");
    },
  },

  {
    id: "T2-137",
    name: "Vector Mode & Time Bounds Through FAR2127_ADAPTER Under headingSensorFault with Replay",
    features: ["F26"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([loadAdapter(), loadScenarios()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv, {useSkipWarmup: true});

      // Ensure TRUE vector mode before injecting heading fault
      for (let i = 0; i < 4; i++) {
        if (String(getArpaInfo(drv).vectorMode ?? "").toUpperCase() === "TRUE") break;
        drv.press("vector_mode");
      }
      drv.fixture("headingSensorFault", true);
      drv.tick(2);

      const probeFault = drv.probe();
      const arpaFault = getArpaInfo(drv);
      const effVecMode = String(
        probeFault?.arpa?.effectiveVectorMode
        ?? probeFault?.effectiveVectorMode
        ?? arpaFault.vectorMode
        ?? "",
      ).toUpperCase();
      assert.match(effVecMode, /REL/, `headingSensorFault must force REL vector mode through adapter, got "${effVecMode}"`);

      // Cycle vector_time repeatedly across full preset ring without out-of-bounds values
      for (let i = 0; i < 12; i++) {
        drv.press("vector_time");
        const vt = getArpaInfo(drv).vectorTimeMin;
        if (vt !== null) {
          assert.ok(vt >= 0 && vt <= 60, `vectorTimeMin must stay in [0, 60], got ${vt}`);
        }
      }

      drv.fixture("headingSensorFault", false);
      drv.tick(2);
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // =========================================================================
  // Feature F27: Reference Target (REF / R) Ground Stabilization
  // =========================================================================
  {
    id: "T2-138",
    name: "Reference Target Capacity Cap: 6th Simultaneous R Designation Rejected with REF_FULL",
    features: ["F27"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildManyTargetsScenario(6, {minRangeNm: 2.0, maxRangeNm: 8.0, sogKn: 0});
      let ws = initialMaritimeWorldState(scen);
      let bus = projectMaritimeSensorBus(scen, ws);
      const radarState = makeFlatRadarState();
      let st = arpaMod.initialFar2127ArpaAisState();

      for (let i = 0; i < 6; i++) {
        const acq = arpaMod.acquireFar2127ArpaTarget(st, ws, {
          mmsi: ws.targets[i].mmsi,
          radarState,
          maritimeBus: bus,
          scenario: scen,
          simTick: 0,
        });
        assert.equal(acq.ok, true);
        st = acq.state;
      }
      for (let t = 1; t <= 3; t++) {
        ws = advanceMaritimeWorld(scen, ws, 1);
        bus = projectMaritimeSensorBus(scen, ws);
        st = arpaMod.stepFar2127ArpaAis(st, {
          worldState: ws,
          maritimeBus: bus,
          radarState,
          scenario: scen,
          shadowedTargetIds: [],
          fixtures: {fastArpaAcq: true},
          simTick: t,
        });
      }

      // Designate T01..T05 as REF (all succeed)
      for (let i = 1; i <= 5; i++) {
        const id = `T0${i}`;
        const res = arpaMod.toggleFar2127RefTarget(st, id);
        assert.equal(res.ok, true, `REF designation ${i}/5 (${id}) must succeed`);
        assert.equal(res.action, "added");
        assert.equal(res.refCount, i);
        assert.equal(res.maxRefTargets, 5);
        st = res.state;
      }

      // 6th designation (T06) rejected with REF_FULL
      const sixth = arpaMod.toggleFar2127RefTarget(st, "T06");
      assert.equal(sixth.ok, false, "6th simultaneous REF target must be rejected");
      assert.equal(sixth.reason, "REF_FULL");
      assert.equal(sixth.maxRefTargets, 5);
      assert.equal(sixth.refCount, 5);
      assert.equal(sixth.state.arpaTargets.find(t => (t.targetId ?? t.id) === "T06").referenceTarget, false);
      assert.equal(sixth.state.refTargetIds.length, 5);
      assertCanonicalJsonValue(sixth.state, "arpaRefFullState");
    },
  },

  {
    id: "T2-139",
    name: "Reference Target Rejects Unknown & Lost Targets (TARGET_NOT_FOUND / TARGET_LOST)",
    features: ["F27"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 8,
        targets: [{mmsi: "574927201", name: "REF LOST BUOY", azDeg: 90, rangeNm: 3.0, cogDeg: 0, sogKn: 0}],
      });
      let {st, ws, radarState} = stabilizeSingleTarget(arpaMod, scen, {steps: 3});

      // Unknown target rejected
      const unk = arpaMod.toggleFar2127RefTarget(st, "T99");
      assert.equal(unk.ok, false);
      assert.equal(unk.reason, "TARGET_NOT_FOUND");

      // Lose T01 behind shadow -> designating lost target rejected with TARGET_LOST
      const sourceId = st.arpaTargets[0].sourceId;
      for (let tick = 4; tick <= 5; tick++) {
        ws = advanceMaritimeWorld(scen, ws, 1);
        st = arpaMod.stepFar2127ArpaAis(st, {
          worldState: ws,
          maritimeBus: projectMaritimeSensorBus(scen, ws),
          radarState,
          scenario: scen,
          shadowedTargetIds: [sourceId],
          fixtures: {fastArpaAcq: true},
          simTick: tick,
        });
      }
      assert.equal(st.arpaTargets[0].status, "lost");
      const lostRes = arpaMod.toggleFar2127RefTarget(st, "T01");
      assert.equal(lostRes.ok, false);
      assert.equal(lostRes.reason, "TARGET_LOST");
      assertCanonicalJsonValue(lostRes.state, "arpaRefLostReject");
    },
  },

  {
    id: "T2-140",
    name: "Moving-Ship REF Target Trap Detects movingDistortion & Biases Derived SPD: REF Vector",
    features: ["F27"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 12,
        targets: [{mmsi: "574927301", name: "MOVING TRAP SHIP", azDeg: 45, rangeNm: 4.0, cogDeg: 90, sogKn: 14}],
      });
      let {st, ws} = stabilizeSingleTarget(arpaMod, scen, {radarOverrides: {speedSource: "REF"}, steps: 4});
      const refAdd = arpaMod.toggleFar2127RefTarget(st, "T01");
      assert.equal(refAdd.ok, true);
      st = refAdd.state;

      ws = advanceMaritimeWorld(scen, ws, 1);
      st = arpaMod.stepFar2127ArpaAis(st, {
        worldState: ws,
        maritimeBus: projectMaritimeSensorBus(scen, ws),
        radarState: makeFlatRadarState({speedSource: "REF"}),
        scenario: scen,
        shadowedTargetIds: [],
        fixtures: {fastArpaAcq: true},
        simTick: 5,
      });

      assert.equal(st.refSolution.valid, true, "Active moving REF still produces a computed solution");
      assert.equal(st.refSolution.movingDistortion, true, "Moving vessel designated as REF must flag movingDistortion=true");
      assert.ok(st.refSolution.distortionKn > 5, `Moving 14 kn REF distortion must exceed 5 kn, got ${st.refSolution.distortionKn}`);
      assert.ok(st.refSolution.movingRefIds.includes("T01"), "movingRefIds must include T01");
      assert.ok(
        Math.abs(st.refSolution.sogKn - 12) > 3,
        `Biased SPD: REF speed (${st.refSolution.sogKn} kn) must diverge sharply from true ownship 12 kn`,
      );
      assertCanonicalJsonValue(st, "arpaMovingRefTrap");
    },
  },

  {
    id: "T2-141",
    name: "SPD: REF Without Active Reference Targets (or After REF Loss) Degrades ownSpeedValid to False",
    features: ["F27"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 10,
        targets: [{mmsi: "574927401", name: "FIXED RACON", azDeg: 60, rangeNm: 3.0, cogDeg: 0, sogKn: 0}],
      });
      let {st, ws} = stabilizeSingleTarget(arpaMod, scen, {radarOverrides: {speedSource: "REF", vectorMode: "TRUE"}, steps: 3});

      // Zero REF targets designated -> SPD: REF fails closed
      assert.equal(st.refSolution.valid, false, "SPD: REF with 0 REF targets must set refSolution.valid=false");
      assert.equal(st.ownSpeedValid, false, "SPD: REF with 0 REF targets must set ownSpeedValid=false");
      assert.equal(st.effectiveVectorMode, "REL", "Invalid SPD: REF must force effectiveVectorMode=REL");

      // Designate stationary target as REF -> ownSpeedValid recovers to true
      st = arpaMod.toggleFar2127RefTarget(st, "T01").state;
      ws = advanceMaritimeWorld(scen, ws, 1);
      st = arpaMod.stepFar2127ArpaAis(st, {
        worldState: ws,
        maritimeBus: projectMaritimeSensorBus(scen, ws),
        radarState: makeFlatRadarState({speedSource: "REF", vectorMode: "TRUE"}),
        scenario: scen,
        shadowedTargetIds: [],
        fixtures: {fastArpaAcq: true},
        simTick: 4,
      });
      assert.equal(st.refSolution.valid, true);
      assert.equal(st.ownSpeedValid, true);
      assert.equal(st.effectiveVectorMode, "TRUE");

      // Shadow sole REF target until lost -> SPD: REF degrades back to false
      const sourceId = st.arpaTargets[0].sourceId;
      for (let tick = 5; tick <= 6; tick++) {
        ws = advanceMaritimeWorld(scen, ws, 1);
        st = arpaMod.stepFar2127ArpaAis(st, {
          worldState: ws,
          maritimeBus: projectMaritimeSensorBus(scen, ws),
          radarState: makeFlatRadarState({speedSource: "REF", vectorMode: "TRUE"}),
          scenario: scen,
          shadowedTargetIds: [sourceId],
          fixtures: {fastArpaAcq: true},
          simTick: tick,
        });
      }
      assert.equal(st.arpaTargets[0].status, "lost");
      assert.equal(st.refSolution.valid, false, "Lost sole REF target must invalidate refSolution");
      assert.equal(st.ownSpeedValid, false, "Lost sole REF target must degrade ownSpeedValid=false");
      assertCanonicalJsonValue(st, "arpaRefLossDegrade");
    },
  },

  {
    id: "T2-142",
    name: "REF Target Ground Stabilization Under headingSensorFault Fails Closed (refSolution.valid === false)",
    features: ["F27"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 45,
        ownshipSogKn: 10,
        targets: [{mmsi: "574927501", name: "STATIONARY MARK", azDeg: 90, rangeNm: 3.0, cogDeg: 0, sogKn: 0}],
      });
      let {st, ws} = stabilizeSingleTarget(arpaMod, scen, {radarOverrides: {speedSource: "REF", vectorMode: "TRUE"}, steps: 3});
      st = arpaMod.toggleFar2127RefTarget(st, "T01").state;

      ws = advanceMaritimeWorld(scen, ws, 1);
      st = arpaMod.stepFar2127ArpaAis(st, {
        worldState: ws,
        maritimeBus: projectMaritimeSensorBus(scen, ws),
        radarState: makeFlatRadarState({speedSource: "REF", vectorMode: "TRUE"}),
        scenario: scen,
        shadowedTargetIds: [],
        fixtures: {fastArpaAcq: true, headingSensorFault: true},
        simTick: 4,
      });

      assert.equal(st.refSolution.valid, false, "REF solution must fail closed under headingSensorFault");
      assert.equal(st.ownSpeedValid, false, "ownSpeedValid must fail closed under headingSensorFault");
      assert.equal(st.effectiveVectorMode, "REL", "Vectors must degrade to REL under headingSensorFault");
      assertCanonicalJsonValue(st, "arpaRefHdgFault");
    },
  },

  // =========================================================================
  // Feature F28: Multi-Target Data Boxes (3 Slots) & Sortable Target List
  // =========================================================================
  {
    id: "T2-143",
    name: "Target Data Slots (3-Slot Cap) Reject Out-of-Bounds Indices, Empty Refs & Deduplicate Moves",
    features: ["F28"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      let st = arpaMod.initialFar2127ArpaAisState();
      assert.deepEqual(st.targetDataSlots, [null, null, null]);

      // Invalid indices & empty refs must be clean no-ops
      for (const badIdx of [-1, 3, 1.5, Number.NaN]) {
        st = arpaMod.selectFar2127TargetDataSlot(st, badIdx, "T01");
        assert.deepEqual(st.targetDataSlots, [null, null, null], `Invalid slot index ${String(badIdx)} must be no-op`);
      }
      st = arpaMod.selectFar2127TargetDataSlot(st, 0, "");
      assert.deepEqual(st.targetDataSlots, [null, null, null], "Empty target ref must be no-op");

      // Fill 3 slots then 2-arg add T04 -> FIFO shift ["T02", "T03", "T04"]
      st = arpaMod.selectFar2127TargetDataSlot(st, "T01");
      st = arpaMod.selectFar2127TargetDataSlot(st, "T02");
      st = arpaMod.selectFar2127TargetDataSlot(st, "T03");
      assert.deepEqual(st.targetDataSlots, ["T01", "T02", "T03"]);

      st = arpaMod.selectFar2127TargetDataSlot(st, "T04");
      assert.deepEqual(st.targetDataSlots, ["T02", "T03", "T04"], "4th target via 2-arg select must FIFO shift 3-slot cap");

      // Move existing T04 explicitly to slot 0 -> deduplicates (zero duplicates!)
      st = arpaMod.selectFar2127TargetDataSlot(st, 0, "T04");
      assert.deepEqual(st.targetDataSlots, ["T04", "T03", null], "Moving T04 to slot 0 must vacate old slot without duplicate");

      // Out-of-bounds clear is no-op; ALL clears all 3
      const beforeBadClear = fingerprint(st.targetDataSlots);
      st = arpaMod.clearFar2127TargetDataSlot(st, -1);
      st = arpaMod.clearFar2127TargetDataSlot(st, 3);
      assert.equal(fingerprint(st.targetDataSlots), beforeBadClear);

      st = arpaMod.clearFar2127TargetDataSlot(st, "ALL");
      assert.deepEqual(st.targetDataSlots, [null, null, null]);
      assertCanonicalJsonValue(st, "arpaTargetDataSlots");
    },
  },

  {
    id: "T2-144",
    name: "sortFar2127TargetList Edge Cases: Non-Array, Empty, Invalid sortBy & Input Immutability",
    features: ["F28"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      assert.deepEqual(arpaMod.sortFar2127TargetList(null, "CPA"), []);
      assert.deepEqual(arpaMod.sortFar2127TargetList(undefined, "TCPA"), []);
      assert.deepEqual(arpaMod.sortFar2127TargetList({}, "RANGE"), []);
      assert.deepEqual(arpaMod.sortFar2127TargetList([], "RANGE"), []);

      const frozenInput = deepCloneFreeze([
        {id: "T02", name: "BETA", cpaNm: 1.8, tcpaMin: 12, bcrNm: 1.5, bctMin: 14, rangeNm: 4.0, sogKn: 10},
        {id: "T01", name: "ALPHA", cpaNm: 0.4, tcpaMin: 8, bcrNm: 0.5, bctMin: 10, rangeNm: 3.0, sogKn: 15},
      ]);
      const beforeFp = fingerprint(frozenInput);
      const fallbackSorted = arpaMod.sortFar2127TargetList(frozenInput, "BOGUS_SORT_KEY");
      assert.equal(fingerprint(frozenInput), beforeFp, "sortFar2127TargetList must never mutate input array");
      assert.deepEqual(
        fallbackSorted.map(t => t.id),
        ["T01", "T02"],
        "Invalid sortBy key must fall back cleanly to CPA ascending",
      );
      assertCanonicalJsonValue(fallbackSorted, "sortedFallbackList");
    },
  },

  {
    id: "T2-145",
    name: "sortFar2127TargetList Null/Receding/Past Grouping & Deterministic Tie-Breaking Across All 7 Keys",
    features: ["F28"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const mixed = deepCloneFreeze([
        {id: "T05", name: "", cpaNm: null, tcpaMin: null, bcrNm: null, bctMin: null, rangeNm: 9.0, sogKn: null},
        {id: "T04", name: "DELTA", cpaNm: 0.2, tcpaMin: -10, bcrNm: -0.5, bctMin: -8, rangeNm: 5.0, sogKn: 8},
        {id: "T03", name: "CHARLIE", cpaNm: 0.5, tcpaMin: 15, bcrNm: 1.0, bctMin: 12, rangeNm: 4.0, sogKn: 12},
        {id: "T02", name: "ALPHA", cpaNm: 0.5, tcpaMin: 10, bcrNm: 0.4, bctMin: 6, rangeNm: 2.5, sogKn: 18},
        {id: "T01", name: "BRAVO", cpaNm: 0.5, tcpaMin: 10, bcrNm: 0.4, bctMin: 6, rangeNm: 2.5, sogKn: 14},
      ]);

      // CPA: closing targets (T01/T02/T03) precede receding (T04) & null (T05); tie breaks by range then canonical ID
      const byCpa = arpaMod.sortFar2127TargetList(mixed, "CPA").map(t => t.id);
      assert.deepEqual(byCpa.slice(0, 3), ["T01", "T02", "T03"], `CPA sort closing+tie-break wrong: ${byCpa}`);
      assert.equal(byCpa[4], "T05", "Null CPA must sort last");

      // TCPA: positive future TCPA first (T01/T02 @ 10m, T03 @ 15m), receding (-10m) after, null last
      const byTcpa = arpaMod.sortFar2127TargetList(mixed, "TCPA").map(t => t.id);
      assert.deepEqual(byTcpa.slice(0, 3), ["T01", "T02", "T03"], `TCPA sort wrong: ${byTcpa}`);
      assert.equal(byTcpa[4], "T05", "Null TCPA must sort last");

      // BCR & BCT: valid future ahead crossings before astern/past before null
      const byBcr = arpaMod.sortFar2127TargetList(mixed, "BCR").map(t => t.id);
      assert.equal(byBcr[4], "T05", "Null BCR must sort last");
      assert.ok(byBcr.indexOf("T01") < byBcr.indexOf("T03"), "Smaller positive BCR (0.4) must precede larger (1.0)");

      const byBct = arpaMod.sortFar2127TargetList(mixed, "BCT").map(t => t.id);
      assert.deepEqual(byBct.slice(0, 3), ["T01", "T02", "T03"], `BCT future-first sort wrong: ${byBct}`);
      assert.equal(byBct[4], "T05", "Null BCT must sort last");

      // RANGE: nearest ascending (2.5 -> 4.0 -> 5.0 -> 9.0)
      const byRange = arpaMod.sortFar2127TargetList(mixed, "RANGE").map(t => t.id);
      assert.deepEqual(byRange, ["T01", "T02", "T03", "T04", "T05"]);

      // SPEED: fastest descending (18 -> 14 -> 12 -> 8 -> null)
      const bySpeed = arpaMod.sortFar2127TargetList(mixed, "SPEED").map(t => t.id);
      assert.deepEqual(bySpeed, ["T02", "T01", "T03", "T04", "T05"]);

      // NAME: ASCII ascending with empty name last (ALPHA, BRAVO, CHARLIE, DELTA, "")
      const byName = arpaMod.sortFar2127TargetList(mixed, "NAME").map(t => t.id);
      assert.deepEqual(byName, ["T02", "T01", "T03", "T04", "T05"]);
    },
  },

  {
    id: "T2-146",
    name: "Target Data Slots Auto-Clear on Single Target Cancel & Cancel-All Without Orphan References",
    features: ["F28"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildManyTargetsScenario(3, {minRangeNm: 2.0, maxRangeNm: 6.0, sogKn: 0});
      const ws = initialMaritimeWorldState(scen);
      const bus = projectMaritimeSensorBus(scen, ws);
      const radarState = makeFlatRadarState();
      let st = arpaMod.initialFar2127ArpaAisState();

      for (let i = 0; i < 3; i++) {
        st = arpaMod.acquireFar2127ArpaTarget(st, ws, {
          mmsi: ws.targets[i].mmsi,
          radarState,
          maritimeBus: bus,
          scenario: scen,
          simTick: 0,
        }).state;
      }
      st = arpaMod.selectFar2127TargetDataSlot(st, 0, "T01");
      st = arpaMod.selectFar2127TargetDataSlot(st, 1, "T02");
      st = arpaMod.selectFar2127TargetDataSlot(st, 2, "T03");
      assert.deepEqual(st.targetDataSlots, ["T01", "T02", "T03"]);

      // Cancel T02 -> slot 1 clears cleanly without shifting/orphaning
      st = arpaMod.cancelFar2127ArpaTarget(st, "T02").state;
      assert.deepEqual(st.targetDataSlots, ["T01", null, "T03"]);

      // Cancel ALL -> all 3 slots clear cleanly
      st = arpaMod.cancelFar2127ArpaTarget(st, "ALL").state;
      assert.deepEqual(st.targetDataSlots, [null, null, null]);
      assertCanonicalJsonValue(st, "arpaSlotsAutoClear");
    },
  },

  {
    id: "T2-147",
    name: "target_data & target_list Keys Safely Handle Zero Tracked Targets Without Crash or Corruption",
    features: ["F28"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([loadAdapter(), loadScenarios()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv, {useSkipWarmup: true});

      assert.equal(getArpaInfo(drv).count, 0, "Fresh TX session starts with 0 tracked ARPA targets");
      drv.press("target_data");
      drv.press("target_list");
      drv.press("target_list");
      drv.press("target_data");

      const arpa = getArpaInfo(drv);
      assert.ok(arpa.targetDataSlots.length <= 3, `targetDataSlots must stay bounded <= 3, got ${arpa.targetDataSlots.length}`);
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // =========================================================================
  // Feature F29: Trial Maneuver (OFF, STATIC, DYNAMIC)
  // =========================================================================
  {
    id: "T2-148",
    name: "STATIC Trial Maneuver Deeply Frozen Non-Mutation of Ownship, State & Live ARPA/AIS Tracks",
    features: ["F29"],
    edgeCases: ["E08"],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipLat: 10.5,
        ownshipLon: 106.75,
        ownshipHdgDeg: 0,
        ownshipSogKn: 12,
        targets: [{mmsi: "574929101", name: "HEAD ON TRIAL", azDeg: 0, rangeNm: 6.0, cogDeg: 180, sogKn: 12}],
      });
      const {st, ws} = stabilizeSingleTarget(arpaMod, scen, {steps: 3});

      const frozenState = deepCloneFreeze(st);
      const frozenOwnship = deepCloneFreeze(ws.ownship);
      const frozenArpa = deepCloneFreeze(st.arpaTargets);
      const frozenAis = deepCloneFreeze(st.ais.targets);
      const fpState = fingerprint(frozenState);
      const fpOwn = fingerprint(frozenOwnship);
      const fpArpa = fingerprint(frozenArpa);
      const fpAis = fingerprint(frozenAis);

      const res = arpaMod.computeFar2127TrialManeuver(frozenState, {
        ownship: frozenOwnship,
        trialParams: {mode: "STATIC", trialCourseDeg: 45, trialSpeedKn: 12, delayMin: 3},
        arpaTargets: frozenArpa,
        aisTargets: frozenAis,
        cpaLimitNm: 1.0,
        tcpaLimitMin: 30,
      });

      assert.equal(res.active, true);
      assert.equal(res.mode, "STATIC");
      assert.equal(res.symbol, "T");
      assert.equal(res.statusCue, "TRIAL STATIC");
      assert.ok(res.targets.length >= 1, "Trial Maneuver must predict at least 1 tracked target");

      const ttPred = res.targets.find(t => t.kind === "TT");
      assert.ok(ttPred, "Trial result must include TT prediction");
      const oracle = predictStaticTrialManeuver(frozenOwnship, frozenArpa[0], {
        trialCourseDeg: 45,
        trialSpeedKn: 12,
        delayMin: 3,
      });
      assert.ok(
        Math.abs(ttPred.trialCpaNm - oracle.trialCpaNm) <= 0.02,
        `STATIC trialCpaNm (${ttPred.trialCpaNm}) must match oracle (${oracle.trialCpaNm}) ± 0.02 NM`,
      );
      assert.ok(
        Math.abs(ttPred.trialTcpaMin - oracle.trialTcpaMin) <= 0.15,
        `STATIC trialTcpaMin (${ttPred.trialTcpaMin}) must match oracle (${oracle.trialTcpaMin}) ± 0.15 min`,
      );

      // Every input must remain byte-identical
      assert.equal(fingerprint(frozenState), fpState);
      assert.equal(fingerprint(frozenOwnship), fpOwn);
      assert.equal(fingerprint(frozenArpa), fpArpa);
      assert.equal(fingerprint(frozenAis), fpAis);

      // OFF mode returns clean inactive result
      const offRes = arpaMod.computeFar2127TrialManeuver(frozenState, {
        ownship: frozenOwnship,
        trialParams: {mode: "OFF"},
        arpaTargets: frozenArpa,
        aisTargets: frozenAis,
      });
      assert.equal(offRes.active, false);
      assert.equal(offRes.symbol, null);
      assert.deepEqual(offRes.targets, []);
      assertCanonicalJsonValue(res, "staticTrialResult");
    },
  },

  {
    id: "T2-149",
    name: "DYNAMIC Trial Maneuver Non-Mutation, Finite Turn/Accel Rate Differentiation & Fast-Rate Convergence",
    features: ["F29"],
    edgeCases: ["E08"],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipLat: 10.5,
        ownshipLon: 106.75,
        ownshipHdgDeg: 0,
        ownshipSogKn: 12,
        targets: [{mmsi: "574929201", name: "DYN TRIAL SHIP", azDeg: 0, rangeNm: 6.0, cogDeg: 180, sogKn: 12}],
      });
      const {st, ws} = stabilizeSingleTarget(arpaMod, scen, {steps: 3});

      const frozenState = deepCloneFreeze(st);
      const frozenOwnship = deepCloneFreeze(ws.ownship);
      const frozenArpa = deepCloneFreeze(st.arpaTargets);
      const fpState = fingerprint(frozenState);
      const fpOwn = fingerprint(frozenOwnship);

      const staticRes = arpaMod.computeFar2127TrialManeuver(frozenState, {
        ownship: frozenOwnship,
        trialParams: {mode: "STATIC", trialCourseDeg: 45, trialSpeedKn: 12, delayMin: 3},
        arpaTargets: frozenArpa,
        aisTargets: [],
        cpaLimitNm: 1.0,
        tcpaLimitMin: 30,
      });

      const dynSlow = arpaMod.computeFar2127TrialManeuver(frozenState, {
        ownship: frozenOwnship,
        trialParams: {
          mode: "DYNAMIC",
          trialCourseDeg: 45,
          trialSpeedKn: 12,
          delayMin: 3,
          turnRateDegPerSec: 1.0,
          accelKnPerSec: 0.05,
        },
        arpaTargets: frozenArpa,
        aisTargets: [],
        cpaLimitNm: 1.0,
        tcpaLimitMin: 30,
      });

      assert.equal(dynSlow.active, true);
      assert.equal(dynSlow.mode, "DYNAMIC");
      assert.equal(dynSlow.symbol, "T");
      assert.equal(dynSlow.statusCue, "TRIAL DYNAMIC");
      assert.ok(dynSlow.settleTimeMin > 3.0, `DYNAMIC settleTimeMin must exceed delayMin (3), got ${dynSlow.settleTimeMin}`);
      assert.ok(Array.isArray(dynSlow.ownshipPath) && dynSlow.ownshipPath.length >= 3, "DYNAMIC trial must produce ownshipPath >= 3 waypoints");

      const oracleDyn = predictDynamicTrialManeuver(frozenOwnship, frozenArpa[0], {
        trialCourseDeg: 45,
        trialSpeedKn: 12,
        delayMin: 3,
        turnRateDegPerSec: 1.0,
        accelKnPerSec: 0.05,
      });
      const slowCpa = dynSlow.targets[0].trialCpaNm;
      const staticCpa = staticRes.targets[0].trialCpaNm;
      assert.ok(
        Math.abs(slowCpa - oracleDyn.trialCpaNm) <= 0.03,
        `DYNAMIC trialCpaNm (${slowCpa}) must match oracle (${oracleDyn.trialCpaNm}) ± 0.03 NM`,
      );
      assert.notEqual(slowCpa, staticCpa, "Finite-rate DYNAMIC trial CPA must strictly differ from instantaneous STATIC CPA");

      // Fast turn/accel rate converges closer to STATIC
      const dynFast = arpaMod.computeFar2127TrialManeuver(frozenState, {
        ownship: frozenOwnship,
        trialParams: {
          mode: "DYNAMIC",
          trialCourseDeg: 45,
          trialSpeedKn: 12,
          delayMin: 3,
          turnRateDegPerSec: 20.0,
          accelKnPerSec: 5.0,
        },
        arpaTargets: frozenArpa,
        aisTargets: [],
        cpaLimitNm: 1.0,
        tcpaLimitMin: 30,
      });
      const fastCpa = dynFast.targets[0].trialCpaNm;
      assert.ok(
        Math.abs(fastCpa - staticCpa) < Math.abs(slowCpa - staticCpa),
        `Fast DYNAMIC (${fastCpa}) must converge closer to STATIC (${staticCpa}) than slow DYNAMIC (${slowCpa})`,
      );

      assert.equal(fingerprint(frozenState), fpState);
      assert.equal(fingerprint(frozenOwnship), fpOwn);
      assertCanonicalJsonValue(dynSlow, "dynamicTrialResult");
    },
  },

  {
    id: "T2-150",
    name: "Trial Maneuver Extreme Parameter Clamping (Speed, Delay, Turn Rate, Accel, Course Wrap & Missing Ownship)",
    features: ["F29"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const st = arpaMod.initialFar2127ArpaAisState();
      const ownship = {lat: 10.5, lon: 106.75, cogDeg: 0, hdgDeg: 0, sogKn: 12};

      // High out-of-range parameters clamp to contract ceilings & course wraps mod 360
      const highRes = arpaMod.computeFar2127TrialManeuver(st, {
        ownship,
        trialParams: {
          mode: "DYNAMIC",
          trialCourseDeg: 750,
          trialSpeedKn: 250,
          delayMin: 90,
          turnRateDegPerSec: 0.001,
          accelKnPerSec: 99,
        },
        arpaTargets: [],
        aisTargets: [],
        cpaLimitNm: 0.001,
        tcpaLimitMin: 500,
      });
      assert.equal(highRes.trialCourseDeg, 30, "750 deg must normalize to 30 deg");
      assert.equal(highRes.trialSpeedKn, 99.9, "trialSpeedKn must clamp <= 99.9");
      assert.equal(highRes.delayMin, 30, "delayMin must clamp <= 30");
      assert.equal(highRes.turnRateDegPerSec, 0.1, "turnRateDegPerSec must clamp >= 0.1");
      assert.equal(highRes.accelKnPerSec, 5.0, "accelKnPerSec must clamp <= 5.0");

      // Negative out-of-range parameters clamp to contract floors
      const lowRes = arpaMod.computeFar2127TrialManeuver(st, {
        ownship,
        trialParams: {
          mode: "DYNAMIC",
          trialCourseDeg: -30,
          trialSpeedKn: -10,
          delayMin: -5,
          turnRateDegPerSec: 999,
          accelKnPerSec: -2,
        },
        arpaTargets: [],
        aisTargets: [],
      });
      assert.equal(lowRes.trialCourseDeg, 330, "-30 deg must normalize to 330 deg");
      assert.equal(lowRes.trialSpeedKn, 0, "Negative trialSpeedKn must clamp to 0");
      assert.equal(lowRes.delayMin, 0, "Negative delayMin must clamp to 0");
      assert.equal(lowRes.turnRateDegPerSec, 20.0, "turnRateDegPerSec must clamp <= 20.0");
      assert.equal(lowRes.accelKnPerSec, 0.005, "Negative accelKnPerSec must clamp >= 0.005");

      // Missing ownship fails gracefully without throwing
      const noOwn = arpaMod.computeFar2127TrialManeuver(st, {
        ownship: null,
        trialParams: {mode: "STATIC", trialCourseDeg: 90, trialSpeedKn: 10, delayMin: 2},
        arpaTargets: [],
        aisTargets: [],
      });
      assert.equal(noOwn.active, false);
      assert.deepEqual(noOwn.targets, []);
      assertCanonicalJsonValue(highRes, "trialHighClamp");
      assertCanonicalJsonValue(lowRes, "trialLowClamp");
    },
  },

  {
    id: "T2-151",
    name: "Trial Maneuver Phase-1 Delay CPA Capture Prevents False-Safe Prediction When Collision Occurs Before Turn",
    features: ["F29"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const ownship = {lat: 10.5, lon: 106.75, cogDeg: 0, hdgDeg: 0, sogKn: 12};
      // Head-on 1.2 NM dead ahead, closing at 24 kn -> collision at t = 3.0 min (< delayMin = 5 min)
      const targetPos = offsetLatLon(ownship.lat, ownship.lon, 0, 1.2);
      const arpaTargets = [{
        id: "T01",
        targetId: "T01",
        name: "IMMINENT COLLISION",
        status: "tracking",
        lat: targetPos.lat,
        lon: targetPos.lon,
        dxNm: 0,
        dyNm: 1.2,
        rangeNm: 1.2,
        bearingDeg: 0,
        cogDeg: 180,
        sogKn: 12,
      }];

      const res = arpaMod.computeFar2127TrialManeuver(arpaMod.initialFar2127ArpaAisState(), {
        ownship,
        trialParams: {mode: "STATIC", trialCourseDeg: 90, trialSpeedKn: 12, delayMin: 5},
        arpaTargets,
        aisTargets: [],
        cpaLimitNm: 0.5,
        tcpaLimitMin: 30,
      });

      assert.equal(res.active, true);
      assert.equal(res.targets.length, 1);
      const pred = res.targets[0];
      assert.ok(pred.trialCpaNm < 0.05, `Phase-1 collision CPA must be < 0.05 NM, got ${pred.trialCpaNm}`);
      assert.ok(pred.trialTcpaMin <= 3.2 && pred.trialTcpaMin >= 2.8, `Phase-1 collision TCPA must be ~3.0 min, got ${pred.trialTcpaMin}`);
      assert.ok(
        pred.cpaPhase === "DELAY" || pred.cpaPhase === "PRE_MANEUVER",
        `Pre-maneuver collision must report cpaPhase DELAY/PRE_MANEUVER, got ${pred.cpaPhase}`,
      );
      assert.equal(pred.trialDangerous, true, "Pre-maneuver collision must flag trialDangerous=true");
      assert.equal(res.allSafe, false, "allSafe must be false when collision occurs during delay phase");
      assertCanonicalJsonValue(res, "trialPhase1DelayCpa");
    },
  },

  {
    id: "T2-152",
    name: "Trial Maneuver Handles Parallel Equal-Speed (Zero Rel Vel), Zero-Speed & Receding Targets Without NaN",
    features: ["F29"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const ownship = {lat: 10.5, lon: 106.75, cogDeg: 0, hdgDeg: 0, sogKn: 12};
      const mkTgt = (id, azDeg, rangeNm, cogDeg, sogKn) => {
        const p = offsetLatLon(ownship.lat, ownship.lon, azDeg, rangeNm);
        return {id, targetId: id, name: id, status: "tracking", lat: p.lat, lon: p.lon, rangeNm, bearingDeg: azDeg, cogDeg, sogKn};
      };
      const arpaTargets = [
        mkTgt("T01", 90, 2.0, 0, 12),   // Parallel equal-speed
        mkTgt("T02", 0, 3.0, 0, 18),    // Receding collinear
        mkTgt("T03", 180, 4.0, 180, 0), // Stationary astern
      ];

      for (const mode of ["STATIC", "DYNAMIC"]) {
        const res1 = arpaMod.computeFar2127TrialManeuver(arpaMod.initialFar2127ArpaAisState(), {
          ownship,
          trialParams: {mode, trialCourseDeg: 0, trialSpeedKn: 12, delayMin: 2},
          arpaTargets,
          aisTargets: [],
        });
        assertCanonicalJsonValue(res1, `trialEdge(${mode},parallel)`);
        assert.equal(res1.targets.length, 3);

        // Zero-speed ownship & zero-speed trial
        const resZero = arpaMod.computeFar2127TrialManeuver(arpaMod.initialFar2127ArpaAisState(), {
          ownship: {...ownship, sogKn: 0},
          trialParams: {mode, trialCourseDeg: 90, trialSpeedKn: 0, delayMin: 0},
          arpaTargets,
          aisTargets: [],
        });
        assertCanonicalJsonValue(resZero, `trialEdge(${mode},zeroSpeed)`);
        assert.equal(resZero.targets.length, 3);
      }
    },
  },

  // =========================================================================
  // Feature F30: AIS Target Display (1000 Targets), States, Filters & Voyage
  // =========================================================================
  {
    id: "T2-153",
    name: "AIS 1000-Target Stress Capacity Boundary (stress1000Ais): Hard Cap at 1000 with TARGET-FULL Alarm",
    features: ["F30"],
    edgeCases: ["E14"],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({ownshipHdgDeg: 0, ownshipSogKn: 10});
      const ws = initialMaritimeWorldState(scen);
      const bus = projectMaritimeSensorBus(scen, ws);

      const st = arpaMod.stepFar2127ArpaAis(arpaMod.initialFar2127ArpaAisState(), {
        worldState: ws,
        maritimeBus: bus,
        radarState: makeFlatRadarState({aisDisplayMode: "ALL", aisFilterRangeNm: 96, rangeNm: 96}),
        scenario: scen,
        shadowedTargetIds: [],
        fixtures: {stress1000Ais: true},
        simTick: 1,
      });

      assert.ok(st.ais.totalReceived >= 1020, `stress1000Ais must ingest >= 1020 raw targets, got ${st.ais.totalReceived}`);
      assert.equal(st.ais.targets.length, 1000, "AIS table must cap strictly at 1000 targets");
      assert.equal(st.ais.displayedCount, 1000, "All 1000 targets within 96 NM must display cleanly");
      assert.ok(st.ais.droppedCount >= 20, `Dropped excess count must be >= 20, got ${st.ais.droppedCount}`);
      assert.equal(st.ais.targetFull, true);
      assert.equal(st.ais.capacityStatus, "TARGET-FULL");
      assert.ok(st.alarms.queue.some(a => a.id === "aisFull"), "aisFull alarm must be queued");
      assertCanonicalJsonValue(st, "aisStress1000State");
    },
  },

  {
    id: "T2-154",
    name: "NO CPA/TCPA FOR AIS Warning Raised on headingSensorFault, gpsSensorFault & aisCpaAlarmOn=false",
    features: ["F30"],
    edgeCases: ["E04"],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 12,
        targets: [{mmsi: "574930201", name: "AIS CPA CHECK", azDeg: 0, rangeNm: 4.0, cogDeg: 180, sogKn: 12}],
      });
      const ws = initialMaritimeWorldState(scen);
      const bus = projectMaritimeSensorBus(scen, ws);

      const runStep = (radarOverrides, fixtures, tick) => arpaMod.stepFar2127ArpaAis(arpaMod.initialFar2127ArpaAisState(), {
        worldState: ws,
        maritimeBus: bus,
        radarState: makeFlatRadarState({aisDisplayMode: "ALL", aisCpaAlarmOn: true, ...radarOverrides}),
        scenario: scen,
        shadowedTargetIds: [],
        fixtures,
        simTick: tick,
      });

      // Baseline healthy sensors + aisCpaAlarmOn=true -> no warning
      const healthy = runStep({}, {}, 1);
      assert.equal(healthy.ais.noCpaTcpaWarning, false);
      assert.equal(healthy.ais.cpaAlarmCue, null);

      // (a) headingSensorFault
      const hdgFault = runStep({}, {headingSensorFault: true}, 2);
      assert.equal(hdgFault.ais.noCpaTcpaWarning, true);
      assert.equal(hdgFault.ais.cpaAlarmCue, "NO CPA/TCPA FOR AIS");

      // (b) gpsSensorFault
      const gpsFault = runStep({}, {gpsSensorFault: true}, 3);
      assert.equal(gpsFault.ais.noCpaTcpaWarning, true);
      assert.equal(gpsFault.ais.cpaAlarmCue, "NO CPA/TCPA FOR AIS");

      // (c) aisCpaAlarmOn=false
      const cpaOff = runStep({aisCpaAlarmOn: false}, {}, 4);
      assert.equal(cpaOff.ais.noCpaTcpaWarning, true);
      assert.equal(cpaOff.ais.cpaAlarmCue, "NO CPA/TCPA FOR AIS");

      // Recovery -> warning clears cleanly
      const recovered = arpaMod.stepFar2127ArpaAis(hdgFault, {
        worldState: ws,
        maritimeBus: bus,
        radarState: makeFlatRadarState({aisDisplayMode: "ALL", aisCpaAlarmOn: true}),
        scenario: scen,
        shadowedTargetIds: [],
        fixtures: {},
        simTick: 5,
      });
      assert.equal(recovered.ais.noCpaTcpaWarning, false);
      assert.equal(recovered.ais.cpaAlarmCue, null);
      assertCanonicalJsonValue(recovered, "aisNoCpaRecovery");
    },
  },

  {
    id: "T2-155",
    name: "AIS Feed Failure (aisFeedFault) Clears AIS Overlay, Sets feedActive=false & Raises aisFault Alarm",
    features: ["F30"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 10,
        targets: [
          {mmsi: "574930301", name: "AIS ONE", azDeg: 30, rangeNm: 3.0, cogDeg: 180, sogKn: 10},
          {mmsi: "574930302", name: "AIS TWO", azDeg: 120, rangeNm: 4.0, cogDeg: 300, sogKn: 12},
        ],
      });
      const ws = initialMaritimeWorldState(scen);
      const bus = projectMaritimeSensorBus(scen, ws);
      const radarState = makeFlatRadarState({aisDisplayMode: "ALL"});

      let st = arpaMod.stepFar2127ArpaAis(arpaMod.initialFar2127ArpaAisState(), {
        worldState: ws,
        maritimeBus: bus,
        radarState,
        scenario: scen,
        fixtures: {},
        simTick: 1,
      });
      assert.equal(st.ais.feedActive, true);
      assert.equal(st.ais.targets.length, 2);

      // Inject aisFeedFault
      st = arpaMod.stepFar2127ArpaAis(st, {
        worldState: ws,
        maritimeBus: bus,
        radarState,
        scenario: scen,
        fixtures: {aisFeedFault: true},
        simTick: 2,
      });
      assert.equal(st.ais.feedActive, false);
      assert.equal(st.ais.targets.length, 0);
      assert.equal(st.ais.displayedCount, 0);
      assert.ok(st.alarms.queue.some(a => a.id === "aisFault"), "aisFault alarm must be raised");

      // Recover feed
      st = arpaMod.stepFar2127ArpaAis(st, {
        worldState: ws,
        maritimeBus: bus,
        radarState,
        scenario: scen,
        fixtures: {aisFeedFault: false},
        simTick: 3,
      });
      assert.equal(st.ais.feedActive, true);
      assert.equal(st.ais.targets.length, 2);
      assert.equal(st.alarms.queue.some(a => a.id === "aisFault"), false);
      assertCanonicalJsonValue(st, "aisFeedRecovery");
    },
  },

  {
    id: "T2-156",
    name: "AIS Filter Boundaries: Range 1..96 NM Clamp, North-Wrap Sector (350..10), Empty Class Filter & Display OFF",
    features: ["F30"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 10,
        targets: [
          // Non-dangerous receding targets so AIS filters are not overridden by collision safety alarm
          {mmsi: "574930401", name: "NORTH WEST", azDeg: 358, rangeNm: 3.0, cogDeg: 0, sogKn: 15},
          {mmsi: "574930402", name: "NORTH EAST", azDeg: 5, rangeNm: 3.0, cogDeg: 0, sogKn: 15},
          {mmsi: "574930403", name: "SOUTH SHIP", azDeg: 180, rangeNm: 3.0, cogDeg: 180, sogKn: 15},
        ],
      });
      const ws = initialMaritimeWorldState(scen);
      const bus = projectMaritimeSensorBus(scen, ws);
      const busFp = fingerprint(bus);

      // Range filter clamping 0 -> 1 and 500 -> 96 under FILT mode
      const sMin = arpaMod.stepFar2127ArpaAis(arpaMod.initialFar2127ArpaAisState(), {
        worldState: ws,
        maritimeBus: bus,
        radarState: makeFlatRadarState({aisDisplayMode: "FILT", aisFilterRangeNm: 0}),
        scenario: scen,
        simTick: 1,
      });
      assert.equal(sMin.ais.filterRangeNm, 1, "aisFilterRangeNm=0 must clamp to 1 NM");
      assert.equal(sMin.ais.displayedCount, 0, "Safe targets at 3 NM must be filtered out by 1 NM clamp in FILT mode");

      const sMax = arpaMod.stepFar2127ArpaAis(arpaMod.initialFar2127ArpaAisState(), {
        worldState: ws,
        maritimeBus: bus,
        radarState: makeFlatRadarState({aisDisplayMode: "FILT", aisFilterRangeNm: 500}),
        scenario: scen,
        simTick: 2,
      });
      assert.equal(sMax.ais.filterRangeNm, 96, "aisFilterRangeNm=500 must clamp to 96 NM");
      assert.equal(sMax.ais.displayedCount, 3);

      // North-wrap sector 350..10 keeps 358° and 5°, excludes 180°
      const sSec = arpaMod.stepFar2127ArpaAis(arpaMod.initialFar2127ArpaAisState(), {
        worldState: ws,
        maritimeBus: bus,
        radarState: makeFlatRadarState({
          aisDisplayMode: "FILT",
          aisFilterRangeNm: 24,
          aisFilterSector: {enabled: true, startBrgDeg: 350, endBrgDeg: 10, bearingRef: "T", fullCircle: false},
        }),
        scenario: scen,
        simTick: 3,
      });
      const shownMmsis = sSec.ais.targets.map(t => t.mmsi).sort();
      assert.deepEqual(shownMmsis, ["574930401", "574930402"], `North-wrap sector 350..10 must keep only 358° & 5°, got ${shownMmsis}`);

      // Empty class filter displays 0 in FILT mode
      const sNoClass = arpaMod.stepFar2127ArpaAis(arpaMod.initialFar2127ArpaAisState(), {
        worldState: ws,
        maritimeBus: bus,
        radarState: makeFlatRadarState({aisDisplayMode: "FILT", aisFilterClasses: []}),
        scenario: scen,
        simTick: 4,
      });
      assert.equal(sNoClass.ais.displayedCount, 0, "Empty aisFilterClasses must display 0 AIS targets");

      // Display OFF hides all without mutating maritimeBus
      const sOff = arpaMod.stepFar2127ArpaAis(arpaMod.initialFar2127ArpaAisState(), {
        worldState: ws,
        maritimeBus: bus,
        radarState: makeFlatRadarState({aisDisplayMode: "OFF"}),
        scenario: scen,
        simTick: 5,
      });
      assert.equal(sOff.ais.displayedCount, 0, "aisDisplayMode=OFF must display 0 targets");
      assert.equal(fingerprint(bus), busFp, "AIS filtering must never mutate maritimeBus");
      assertCanonicalJsonValue(sSec, "aisSectorWrapState");
    },
  },

  {
    id: "T2-157",
    name: "AIS Deduplication on Duplicate MMSI, Malformed Entries & setFar2127AisTargetState Invalid Action Safety",
    features: ["F30"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({ownshipHdgDeg: 0, ownshipSogKn: 10});
      const ws = initialMaritimeWorldState(scen);
      const valid1 = makeAisEntryFromOffset({ownship: ws.ownship, mmsi: "574930501", name: "DUP FIRST", dxNm: 2, dyNm: 2, cogDeg: 45, sogKn: 14});
      const valid1Dup = makeAisEntryFromOffset({ownship: ws.ownship, mmsi: "574930501", name: "DUP SECOND", dxNm: 2.1, dyNm: 2, cogDeg: 45, sogKn: 14});
      const valid2 = makeAisEntryFromOffset({ownship: ws.ownship, mmsi: "574930502", name: "VALID TWO", dxNm: -2, dyNm: 3, cogDeg: 315, sogKn: 14});
      const malformedBus = buildSyntheticMaritimeBus({
        simTick: 1,
        ownship: ws.ownship,
        aisTargets: [null, undefined, {mmsi: "", name: "EMPTY MMSI"}, valid1, valid1Dup, valid2],
      });

      let st = arpaMod.stepFar2127ArpaAis(arpaMod.initialFar2127ArpaAisState(), {
        worldState: ws,
        maritimeBus: malformedBus,
        radarState: makeFlatRadarState({aisDisplayMode: "ALL"}),
        scenario: scen,
        simTick: 1,
      });
      assert.equal(st.ais.targets.length, 2, "Duplicate MMSI & malformed entries must deduplicate cleanly to 2 valid AIS targets");
      assert.deepEqual(st.ais.targets.map(t => t.mmsi).sort(), ["574930501", "574930502"]);

      // Invalid action / empty MMSI must be safe no-ops
      const beforeNoOp = fingerprint(st);
      st = arpaMod.setFar2127AisTargetState(st, "", "activate");
      st = arpaMod.setFar2127AisTargetState(st, "574930501", "BOGUS_ACTION");
      assert.equal(fingerprint(st), beforeNoOp, "Empty MMSI or bogus action must leave state unchanged");

      // activateAll / sleepAll bulk transitions
      st = arpaMod.setFar2127AisTargetState(st, null, "activateAll");
      assert.equal(st.ais.targets.every(t => t.activated === true), true, "activateAll must activate all AIS targets");

      st = arpaMod.setFar2127AisTargetState(st, null, "sleepAll");
      assert.equal(st.ais.targets.every(t => t.dangerous || t.activated === false), true, "sleepAll must sleep non-dangerous AIS targets");
      assertCanonicalJsonValue(st, "aisDedupBulkState");
    },
  },

  // =========================================================================
  // Feature F31: TT / AIS Target Association ([FUSION])
  // =========================================================================
  {
    id: "T2-158",
    name: "[FUSION] Gate Boundary Enforcement: Exceeding Any Single Gate (Range, Bearing, Speed, Course) Prevents Fusion",
    features: ["F31"],
    edgeCases: ["E14"],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipLat: 10.5,
        ownshipLon: 106.75,
        ownshipHdgDeg: 0,
        ownshipSogKn: 10,
        targets: [{mmsi: "574931101", name: "GATE VESSEL", azDeg: 90, rangeNm: 4.0, cogDeg: 0, sogKn: 10}],
      });
      const {st: baseSt, ws} = stabilizeSingleTarget(arpaMod, scen, {steps: 4});
      const tt = baseSt.arpaTargets[0];
      const baseGates = {
        fusionEnabled: true,
        fusionPriority: "TT",
        fusionRangeGateNm: 0.2,
        fusionBearingGateDeg: 3.0,
        fusionSpeedGateKn: 2.5,
        fusionCourseGateDeg: 15.0,
      };

      const runWithPerturbedAis = (aisPatch, tick) => {
        const rangeNm = aisPatch.rangeNm ?? tt.rangeNm;
        const bearingDeg = aisPatch.bearingDeg ?? tt.bearingDeg;
        const rad = (bearingDeg * Math.PI) / 180;
        const aisEntry = makeAisEntryFromOffset({
          ownship: ws.ownship,
          mmsi: "574931101",
          name: "GATE VESSEL",
          dxNm: rangeNm * Math.sin(rad),
          dyNm: rangeNm * Math.cos(rad),
          cogDeg: aisPatch.cogDeg ?? tt.cogDeg,
          sogKn: aisPatch.sogKn ?? tt.sogKn,
        });
        const bus = buildSyntheticMaritimeBus({
          simTick: tick,
          ownship: ws.ownship,
          radarContacts: projectMaritimeSensorBus(scen, ws).radarContacts,
          aisTargets: [aisEntry],
        });
        return arpaMod.stepFar2127ArpaAis(baseSt, {
          worldState: ws,
          maritimeBus: bus,
          radarState: makeFlatRadarState(baseGates),
          scenario: scen,
          fixtures: {fastArpaAcq: true},
          simTick: tick,
        });
      };

      // Baseline inside all 4 gates -> fuses cleanly
      const fused = runWithPerturbedAis({}, 10);
      assert.equal(fused.fusion.pairs.length, 1, "Matched TT+AIS inside all 4 gates must fuse");
      assert.equal(fused.fusion.pairs[0].badge, "[FUSION]");

      // Perturb ONE gate at a time strictly beyond threshold -> fusion MUST fail in all 4 cases
      const failRange = runWithPerturbedAis({rangeNm: tt.rangeNm + 0.35}, 11);
      assert.equal(failRange.fusion.pairs.length, 0, "Exceeding range gate (0.35 > 0.20 NM) must prevent fusion");

      const failBrg = runWithPerturbedAis({bearingDeg: (tt.bearingDeg + 5.0) % 360}, 12);
      assert.equal(failBrg.fusion.pairs.length, 0, "Exceeding bearing gate (5.0 > 3.0 deg) must prevent fusion");

      const failSpd = runWithPerturbedAis({sogKn: tt.sogKn + 4.0}, 13);
      assert.equal(failSpd.fusion.pairs.length, 0, "Exceeding speed gate (4.0 > 2.5 kn) must prevent fusion");

      const failCse = runWithPerturbedAis({cogDeg: (tt.cogDeg + 25.0) % 360}, 14);
      assert.equal(failCse.fusion.pairs.length, 0, "Exceeding course gate (25.0 > 15.0 deg) must prevent fusion");
      assertCanonicalJsonValue(fused, "fusionGateState");
    },
  },

  {
    id: "T2-159",
    name: "[FUSION] Safety Invariant: Dangerous TT + Safe AIS & Safe TT + Dangerous AIS Never Drop Collision Alarm Under Either Priority",
    features: ["F31"],
    edgeCases: ["E14"],
    async run() {
      const arpaMod = await loadArpaAis();
      // Analytical asymmetric pair strictly inside all 4 gates (dR=0, dB=0, dS=2.0<=2.5, dC=14<=15):
      // Ownship (0,0) hdg=0 sog=10. At (dx=3.5, dy=3.5) [az=45°, r=4.95 NM]:
      //   DANGER kinematics: cog=270°, sog=10 kn -> CPA = 0.00 NM (< 0.8 NM limit, TCPA = 21 min)
      //   SAFE kinematics:   cog=284°, sog=12 kn -> CPA = 1.17 NM (> 0.8 NM limit, TCPA = 21 min)
      const cases = [
        {label: "Dangerous TT + Safe AIS", ttCog: 270, ttSog: 10, aisCog: 284, aisSog: 12},
        {label: "Safe TT + Dangerous AIS", ttCog: 284, ttSog: 12, aisCog: 270, aisSog: 10},
      ];

      for (const c of cases) {
        const scen = buildSyntheticFarScenario({
          ownshipLat: 10.5,
          ownshipLon: 106.75,
          ownshipHdgDeg: 0,
          ownshipSogKn: 10,
          targets: [{
            mmsi: "574931201",
            name: "ASYM FUSION",
            azDeg: 45,
            rangeNm: Math.hypot(3.5, 3.5),
            cogDeg: c.ttCog,
            sogKn: c.ttSog,
          }],
        });
        const {st: baseSt, ws} = stabilizeSingleTarget(arpaMod, scen, {
          radarOverrides: {cpaLimitNm: 0.8, tcpaLimitMin: 30, aisCpaAlarmOn: true},
          steps: 4,
        });
        const tt = baseSt.arpaTargets[0];
        const rad = (tt.bearingDeg * Math.PI) / 180;
        const aisEntry = makeAisEntryFromOffset({
          ownship: ws.ownship,
          mmsi: "574931201",
          name: "ASYM FUSION",
          dxNm: tt.rangeNm * Math.sin(rad),
          dyNm: tt.rangeNm * Math.cos(rad),
          cogDeg: c.aisCog,
          sogKn: c.aisSog,
        });
        const bus = buildSyntheticMaritimeBus({
          simTick: 10,
          ownship: ws.ownship,
          radarContacts: projectMaritimeSensorBus(scen, ws).radarContacts,
          aisTargets: [aisEntry],
        });

        for (const priority of ["TT", "AIS"]) {
          const st = arpaMod.stepFar2127ArpaAis(baseSt, {
            worldState: ws,
            maritimeBus: bus,
            radarState: makeFlatRadarState({
              cpaLimitNm: 0.8,
              tcpaLimitMin: 30,
              aisCpaAlarmOn: true,
              fusionEnabled: true,
              fusionPriority: priority,
            }),
            scenario: scen,
            fixtures: {fastArpaAcq: true},
            simTick: 10,
          });
          assert.equal(st.fusion.pairs.length, 1, `${c.label} (${priority}): must fuse inside gates`);
          assert.equal(st.fusion.pairs[0].dangerous, true, `${c.label} (${priority}): fused pair must preserve dangerous=true`);
          assert.equal(st.arpaTargets[0].dangerous, true, `${c.label} (${priority}): fused TT must propagate dangerous=true`);
          assert.equal(st.ais.targets[0].dangerous, true, `${c.label} (${priority}): fused AIS must propagate dangerous=true`);
          assert.ok(
            st.alarms.queue.some(a => a.category === "COLLISION" && a.priority === 1),
            `${c.label} (${priority}): priority-1 COLLISION alarm must never be dropped`,
          );
          assertCanonicalJsonValue(st, `fusionSafety(${priority})`);
        }
      }
    },
  },

  {
    id: "T2-160",
    name: "[FUSION] 1-to-1 Optimal Greedy Matching When Multiple AIS Targets Fall Inside Gates + Clean Unfuse on Cancel",
    features: ["F31"],
    edgeCases: ["E14"],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipLat: 10.5,
        ownshipLon: 106.75,
        ownshipHdgDeg: 0,
        ownshipSogKn: 10,
        targets: [{mmsi: "574931301", name: "GREEDY TT", azDeg: 90, rangeNm: 4.0, cogDeg: 0, sogKn: 10}],
      });
      const {st: baseSt, ws} = stabilizeSingleTarget(arpaMod, scen, {steps: 4});
      const tt = baseSt.arpaTargets[0];
      const rad = (tt.bearingDeg * Math.PI) / 180;

      // Two AIS targets inside gates: closer at +0.02 NM, farther at +0.15 NM
      const aisClose = makeAisEntryFromOffset({
        ownship: ws.ownship,
        mmsi: "574931311",
        name: "CLOSER AIS",
        dxNm: (tt.rangeNm + 0.02) * Math.sin(rad),
        dyNm: (tt.rangeNm + 0.02) * Math.cos(rad),
        cogDeg: tt.cogDeg,
        sogKn: tt.sogKn,
      });
      const aisFar = makeAisEntryFromOffset({
        ownship: ws.ownship,
        mmsi: "574931312",
        name: "FARTHER AIS",
        dxNm: (tt.rangeNm + 0.15) * Math.sin(rad),
        dyNm: (tt.rangeNm + 0.15) * Math.cos(rad),
        cogDeg: tt.cogDeg,
        sogKn: tt.sogKn,
      });
      const bus = buildSyntheticMaritimeBus({
        simTick: 10,
        ownship: ws.ownship,
        radarContacts: projectMaritimeSensorBus(scen, ws).radarContacts,
        aisTargets: [aisFar, aisClose], // Put farther first to ensure optimal greedy picks closer, not first!
      });

      let st = arpaMod.stepFar2127ArpaAis(baseSt, {
        worldState: ws,
        maritimeBus: bus,
        radarState: makeFlatRadarState({fusionEnabled: true, fusionPriority: "TT"}),
        scenario: scen,
        fixtures: {fastArpaAcq: true},
        simTick: 10,
      });

      assert.equal(st.fusion.pairs.length, 1, "1 TT with 2 nearby AIS targets must produce strict 1-to-1 fusion");
      assert.equal(st.fusion.pairs[0].mmsi ?? st.fusion.pairs[0].aisMmsi, "574931311", "Optimal greedy matching must select closer AIS target (0.02 NM vs 0.15 NM)");
      const closeRec = st.ais.targets.find(a => a.mmsi === "574931311");
      const farRec = st.ais.targets.find(a => a.mmsi === "574931312");
      assert.equal(closeRec.fused, true);
      assert.equal(farRec.fused, false);

      // Cancel TT -> unfuses partner AIS cleanly
      const cancelRes = arpaMod.cancelFar2127ArpaTarget(st, "T01");
      assert.equal(cancelRes.ok, true);
      st = cancelRes.state;
      assert.equal(st.fusion.pairs.length, 0, "Cancelling TT must immediately remove fusion pair");
      const unfusedAis = st.ais.targets.find(a => a.mmsi === "574931311");
      assert.equal(unfusedAis.fused, false);
      assert.equal(unfusedAis.fusedWithTargetId, null);
      assert.equal(unfusedAis.fusionBadge, null);
      assertCanonicalJsonValue(st, "fusionGreedyUnfuse");
    },
  },

  {
    id: "T2-161",
    name: "[FUSION] Automatically Inhibited Under headingSensorFault, gpsSensorFault, aisFeedFault or AIS Display OFF",
    features: ["F31"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipLat: 10.5,
        ownshipLon: 106.75,
        ownshipHdgDeg: 0,
        ownshipSogKn: 10,
        targets: [{mmsi: "574931401", name: "INHIBIT SHIP", azDeg: 45, rangeNm: 4.0, cogDeg: 180, sogKn: 10}],
      });
      const {st: baseSt, ws, bus} = stabilizeSingleTarget(arpaMod, scen, {steps: 4});
      assert.equal(baseSt.fusion.pairs.length, 1, "Healthy baseline must have 1 fused pair");

      const inhibitCases = [
        {label: "headingSensorFault", radarOverrides: {}, fixtures: {headingSensorFault: true}},
        {label: "gpsSensorFault", radarOverrides: {}, fixtures: {gpsSensorFault: true}},
        {label: "aisFeedFault", radarOverrides: {}, fixtures: {aisFeedFault: true}},
        {label: "aisDisplayMode=OFF", radarOverrides: {aisDisplayMode: "OFF"}, fixtures: {}},
      ];

      let tick = 10;
      for (const ic of inhibitCases) {
        const st = arpaMod.stepFar2127ArpaAis(baseSt, {
          worldState: ws,
          maritimeBus: bus,
          radarState: makeFlatRadarState(ic.radarOverrides),
          scenario: scen,
          fixtures: {fastArpaAcq: true, ...ic.fixtures},
          simTick: tick++,
        });
        assert.equal(st.fusion.pairs.length, 0, `Fusion must automatically inhibit under ${ic.label}`);
        assertCanonicalJsonValue(st, `fusionInhibit(${ic.label})`);
      }
    },
  },

  {
    id: "T2-162",
    name: "[FUSION] Gate Parameter Clamping Bounds & Unstabilized (Acquiring) / Lost TT Never Fuses",
    features: ["F31"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipLat: 10.5,
        ownshipLon: 106.75,
        ownshipHdgDeg: 0,
        ownshipSogKn: 10,
        targets: [{mmsi: "574931501", name: "UNSTAB SHIP", azDeg: 60, rangeNm: 4.0, cogDeg: 240, sogKn: 10}],
      });
      let ws = initialMaritimeWorldState(scen);
      let bus = projectMaritimeSensorBus(scen, ws);
      let st = arpaMod.initialFar2127ArpaAisState();

      // Test gate parameter low/high clamping
      const sLow = arpaMod.stepFar2127ArpaAis(st, {
        worldState: ws,
        maritimeBus: bus,
        radarState: makeFlatRadarState({
          fusionRangeGateNm: 0.001,
          fusionBearingGateDeg: 0.01,
          fusionSpeedGateKn: 0.01,
          fusionCourseGateDeg: 0.1,
        }),
        scenario: scen,
        simTick: 1,
      });
      assert.equal(sLow.fusion.rangeGateNm ?? sLow.fusion.gates?.rangeNm, 0.02);
      assert.equal(sLow.fusion.bearingGateDeg ?? sLow.fusion.gates?.bearingDeg, 0.5);
      assert.equal(sLow.fusion.speedGateKn ?? sLow.fusion.gates?.speedKn, 0.5);
      assert.equal(sLow.fusion.courseGateDeg ?? sLow.fusion.gates?.courseDeg, 2.0);

      const sHigh = arpaMod.stepFar2127ArpaAis(st, {
        worldState: ws,
        maritimeBus: bus,
        radarState: makeFlatRadarState({
          fusionRangeGateNm: 99,
          fusionBearingGateDeg: 90,
          fusionSpeedGateKn: 90,
          fusionCourseGateDeg: 180,
        }),
        scenario: scen,
        simTick: 2,
      });
      assert.equal(sHigh.fusion.rangeGateNm ?? sHigh.fusion.gates?.rangeNm, 2.0);
      assert.equal(sHigh.fusion.bearingGateDeg ?? sHigh.fusion.gates?.bearingDeg, 15.0);
      assert.equal(sHigh.fusion.speedGateKn ?? sHigh.fusion.gates?.speedKn, 15.0);
      assert.equal(sHigh.fusion.courseGateDeg ?? sHigh.fusion.gates?.courseDeg, 60.0);

      // Newly acquired (status: "acquiring", non-fast) TT must NOT fuse yet
      const acq = arpaMod.acquireFar2127ArpaTarget(st, ws, {
        mmsi: "574931501",
        radarState: makeFlatRadarState(),
        maritimeBus: bus,
        scenario: scen,
        simTick: 3,
      });
      assert.equal(acq.ok, true);
      st = acq.state;
      ws = advanceMaritimeWorld(scen, ws, 1);
      bus = projectMaritimeSensorBus(scen, ws);
      st = arpaMod.stepFar2127ArpaAis(st, {
        worldState: ws,
        maritimeBus: bus,
        radarState: makeFlatRadarState(),
        scenario: scen,
        fixtures: {}, // Normal stabilization takes > 1 tick
        simTick: 4,
      });
      assert.equal(st.arpaTargets[0].status, "acquiring", "Target on first normal tick must still be acquiring");
      assert.equal(st.fusion.pairs.length, 0, "Unstabilized acquiring TT must NEVER fuse");

      // Stabilize then lose target -> lost TT must NEVER fuse
      for (let t = 5; t <= 8; t++) {
        ws = advanceMaritimeWorld(scen, ws, 1);
        bus = projectMaritimeSensorBus(scen, ws);
        st = arpaMod.stepFar2127ArpaAis(st, {
          worldState: ws,
          maritimeBus: bus,
          radarState: makeFlatRadarState(),
          scenario: scen,
          fixtures: {fastArpaAcq: true},
          simTick: t,
        });
      }
      assert.equal(st.arpaTargets[0].status, "tracking");
      assert.equal(st.fusion.pairs.length, 1);

      const sourceId = st.arpaTargets[0].sourceId;
      for (let t = 9; t <= 10; t++) {
        ws = advanceMaritimeWorld(scen, ws, 1);
        bus = projectMaritimeSensorBus(scen, ws);
        st = arpaMod.stepFar2127ArpaAis(st, {
          worldState: ws,
          maritimeBus: bus,
          radarState: makeFlatRadarState(),
          scenario: scen,
          shadowedTargetIds: [sourceId],
          fixtures: {fastArpaAcq: true},
          simTick: t,
        });
      }
      assert.equal(st.arpaTargets[0].status, "lost");
      assert.equal(st.fusion.pairs.length, 0, "Lost TT must NEVER remain fused");
      assertCanonicalJsonValue(st, "fusionUnstabLostState");
    },
  },
];
