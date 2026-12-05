import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  stableSerialize,
  fingerprint,
  snapshotEventData,
} from "../src/core/protocol.mjs";
import {
  initialMaritimeWorldState,
  advanceMaritimeWorld,
  projectMaritimeSensorBus,
  computeTargetEncounter,
  nmeaChecksum,
} from "../src/core/maritime-world.mjs";
import {
  FAR2127_RADAR_SPECS,
  FAR2127_VECTOR_TIME_PRESETS,
  FAR2127_PAST_POSN_INTERVALS,
  FAR2127_TARGET_LIST_SORT_KEYS,
  deepFreeze,
} from "../src/devices/far2127/spec.mjs";
import {
  FAR2127_COASTAL_FAIRWAY_SCENARIO,
  FAR2127_CLUTTER_HARBOR_SCENARIO,
  FAR2127_OPEN_SEA_TRIAL_SCENARIO,
  FAR2127_SAR_SART_FAULTS_SCENARIO,
  FAR2127_BRIDGE_SYNC_SCENARIO,
  applyFar2127StressFixture,
} from "../src/devices/far2127/scenarios.mjs";
import { evaluateFar2127PolarEchoGrid } from "../src/devices/far2127/radar-signal.mjs";
import { localizeFar2127Alarm } from "../src/devices/far2127/i18n.mjs";

import {
  FAR2127_ALARM_PRIORITIES,
  FAR2127_GUARD_LEVEL_THRESHOLDS,
  FAR2127_WATCH_INTERVALS_MIN,
  initialFar2127ArpaAisState,
  acquireFar2127ArpaTarget,
  cancelFar2127ArpaTarget,
  toggleFar2127RefTarget,
  stepFar2127ArpaAis,
  computeFar2127TrialManeuver,
  sortFar2127TargetList,
  encodeFar2127NmeaSentences,
  encodeFar2127Raosd,
  encodeFar2127Rarsd,
  encodeFar2127Rattm,
  encodeFar2127Rattd,
  encodeFar2127Raalr,
  verifyFar2127NmeaSentence,
  sanitizeFar2127NmeaField,
  cycleFar2127VectorTimePreset,
  computeFar2127BowCrossing,
  computeFar2127RefSpeedVector,
  isFar2127BearingInSector,
  isPointInFar2127Sector,
  acknowledgeFar2127Alarm,
  configureFar2127WatchAlarm,
  resetFar2127WatchAlarm,
  configureFar2127AnchorWatch,
  updateFar2127ZoneConfig,
  setFar2127AisTargetState,
  selectFar2127TargetDataSlot,
  clearFar2127TargetDataSlot,
  clearFar2127RuntimeOnStandby,
  summarizeFar2127ArpaAisState,
} from "../src/devices/far2127/arpa-ais.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

/* ========================================================================== *
 * Shared Test Verification Helpers
 * ========================================================================== */

function assertJsonCanonical(value, path = "$") {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return;
  }
  if (typeof value === "number") {
    assert.equal(Number.isFinite(value), true, `${path} must be finite number, got ${value}`);
    assert.equal(Object.is(value, -0), false, `${path} must not be -0`);
    return;
  }
  assert.notEqual(value, undefined, `${path} must not be undefined`);
  assert.equal(typeof value, "object", `${path} must be JSON-canonical value, got ${typeof value}`);

  if (Array.isArray(value)) {
    assert.equal(
      Reflect.ownKeys(value).length,
      value.length + 1,
      `${path} array must be dense with no extra properties`
    );
    for (let i = 0; i < value.length; i++) {
      assert.equal(Object.hasOwn(value, i), true, `${path}[${i}] must not be sparse hole`);
      assertJsonCanonical(value[i], `${path}[${i}]`);
    }
    return;
  }

  const proto = Object.getPrototypeOf(value);
  assert.equal(
    proto === Object.prototype || proto === null,
    true,
    `${path} must be plain object (not Map/Set/TypedArray/class)`
  );
  const keys = Reflect.ownKeys(value);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    assert.equal(typeof k, "string", `${path} must not have symbol keys`);
    assert.equal(
      k !== "__proto__" && k !== "constructor" && k !== "prototype",
      true,
      `${path} must not contain reserved key ${k}`
    );
    const desc = Object.getOwnPropertyDescriptor(value, k);
    assert.equal(Boolean(desc && Object.hasOwn(desc, "value")), true, `${path}.${k} must be data property`);
    assertJsonCanonical(value[k], `${path}.${k}`);
  }
}

function assertValidNmea(sentence, expectedTalkerFormatter = null) {
  assert.equal(typeof sentence, "string", "NMEA sentence must be string");
  assert.match(
    sentence,
    /^\$RA[A-Z]{3},[^$*\r\n]*\*[0-9A-F]{2}$/,
    `Malformed NMEA sentence: ${sentence}`
  );
  const star = sentence.lastIndexOf("*");
  const body = sentence.slice(1, star);
  const cs = sentence.slice(star + 1);
  assert.equal(nmeaChecksum(body), cs, `Checksum mismatch on ${sentence}`);
  assert.equal(verifyFar2127NmeaSentence(sentence), true, `verifyFar2127NmeaSentence failed on ${sentence}`);
  assert.equal(sentence.includes("NaN"), false, `NaN leaked in ${sentence}`);
  assert.equal(sentence.includes("Infinity"), false, `Infinity leaked in ${sentence}`);
  assert.equal(sentence.includes("-0.0"), false, `-0.0 leaked in ${sentence}`);
  if (expectedTalkerFormatter) {
    assert.equal(sentence.startsWith(`$${expectedTalkerFormatter},`), true, `Expected $${expectedTalkerFormatter} in ${sentence}`);
  }
  return body.split(",");
}

function makeWorldAndBus(scenario) {
  const worldState = initialMaritimeWorldState(scenario);
  const maritimeBus = projectMaritimeSensorBus(scenario, worldState);
  return { worldState, maritimeBus };
}

function placeAt(originLat, originLon, brgDeg, rangeNm) {
  const rad = (brgDeg * Math.PI) / 180;
  const lat = Math.round((originLat + (rangeNm * Math.cos(rad)) / 60) * 1e6) / 1e6;
  const cosLat = Math.max(0.1, Math.cos(((originLat + lat) * 0.5 * Math.PI) / 180));
  const lon = Math.round((originLon + (rangeNm * Math.sin(rad)) / (60 * cosLat)) * 1e6) / 1e6;
  return { lat, lon };
}

function approxEqual(actual, expected, tol = 1e-2, msg = "") {
  assert.equal(typeof actual, "number", `${msg} expected number, got ${actual}`);
  assert.equal(
    Math.abs(actual - expected) <= tol,
    true,
    `${msg} expected ${expected} ± ${tol}, got ${actual}`
  );
}

/* ========================================================================== *
 * Group 1: Static Guardrails & Zero-Banned-API Audit
 * ========================================================================== */

test("Group 1: Static audit — zero banned APIs, tokens, Node builtins, Map/Set, or cross-device refs in arpa-ais.mjs", async () => {
  const rel = "src/devices/far2127/arpa-ais.mjs";
  const src = await readFile(resolve(REPO_ROOT, rel), "utf8");

  const forbiddenPatterns = [
    /import\.meta/,
    /\beval\s*\(/,
    /\bnew\s+Function\b/,
    /\bMath\.random\b/,
    /\bDate\.now\b/,
    /\bperformance\.now\b/,
    /["'`]node:/,
    /\bprocess\./,
    /https?:\/\//,
    /\bfcv588\b/i,
    /\bmdc2060\b/i,
    /\bnew\s+(?:Map|Set|WeakMap|WeakSet)\b/,
  ];
  const forbiddenExactTokens = [
    "innerHTML",
    "outerHTML",
    "insertAdjacentHTML",
    "write",
    "writeln",
    "XMLHttpRequest",
    "WebSocket",
    "EventSource",
    "fetch",
    "serial",
    "usb",
    "bluetooth",
  ];
  const identOrLiteralRe = new RegExp(
    `(?:\\b(?:${forbiddenExactTokens.join("|")})\\b|["'\`](?:${forbiddenExactTokens.join("|")})["'\`])`
  );

  for (const pat of forbiddenPatterns) {
    assert.equal(pat.test(src), false, `${rel} matched forbidden pattern ${pat}`);
  }
  const tokenMatch = src.match(identOrLiteralRe);
  assert.equal(tokenMatch, null, `${rel} contained forbidden token: ${tokenMatch?.[0]}`);
});

/* ========================================================================== *
 * Group 2: Initial State, JSON-Canonical Purity, Determinism & Immutability
 * ========================================================================== */

test("Group 2: Initial state, JSON-canonical purity, stableSerialize, snapshotEventData, determinism & zero-mutation", () => {
  const s0 = initialFar2127ArpaAisState();
  assertJsonCanonical(s0, "initialState");
  assert.match(fingerprint(s0), /^f0-fnv1a32-[0-9a-f]{8}$/);
  assert.equal(typeof stableSerialize(s0), "string");
  assert.doesNotThrow(() => snapshotEventData(s0, { freeze: true }));

  assert.equal(s0.arpaTargets.length, 0);
  assert.deepEqual(s0.targetDataSlots, [null, null, null]);
  assert.equal(s0.stabilizationMode, "SEA STAB");
  assert.equal(s0.ais.displayMode, "ALL");
  assert.equal(s0.targetListSort, "CPA");

  // Deep-freeze all inputs and confirm zero mutation + bit-exact determinism
  const scenario = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  const { worldState, maritimeBus } = makeWorldAndBus(scenario);
  const frozenInit = deepFreeze(initialFar2127ArpaAisState());
  const frozenRadar = deepFreeze({
    rangeNm: 12,
    speedSource: "GPS",
    vectorMode: "TRUE",
    vectorTimeMin: 6,
    fusionEnabled: "ON",
    fusionPriority: "TT",
  });
  const worldFpBefore = fingerprint(worldState);
  const busFpBefore = fingerprint(maritimeBus);
  const stateFpBefore = fingerprint(frozenInit);

  const acq1 = acquireFar2127ArpaTarget(frozenInit, worldState, { mmsi: "574031001", scenario });
  const acq2 = acquireFar2127ArpaTarget(frozenInit, worldState, { mmsi: "574031001", scenario });
  assert.equal(acq1.ok, true);
  assert.equal(fingerprint(acq1), fingerprint(acq2));
  assertJsonCanonical(acq1, "acq1");
  assert.doesNotThrow(() => snapshotEventData(acq1, { freeze: true }));

  const stepA = stepFar2127ArpaAis(acq1.state, {
    worldState,
    maritimeBus,
    radarState: frozenRadar,
    scenario,
    fixtures: { fastArpaAcq: true },
    simTick: 1,
  });
  const stepB = stepFar2127ArpaAis(acq2.state, {
    worldState,
    maritimeBus,
    radarState: frozenRadar,
    scenario,
    fixtures: { fastArpaAcq: true },
    simTick: 1,
  });

  assert.equal(fingerprint(stepA), fingerprint(stepB));
  assertJsonCanonical(stepA, "stepA");
  assert.doesNotThrow(() => snapshotEventData(stepA, { freeze: true }));
  assert.equal(fingerprint(worldState), worldFpBefore);
  assert.equal(fingerprint(maritimeBus), busFpBefore);
  assert.equal(fingerprint(frozenInit), stateFpBefore);

  // Bridge Sync scenario compatibility (14 core fields only, no extended scenario metadata)
  const bridge = makeWorldAndBus(FAR2127_BRIDGE_SYNC_SCENARIO);
  const bridgeStep = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    worldState: bridge.worldState,
    maritimeBus: bridge.maritimeBus,
    scenario: FAR2127_BRIDGE_SYNC_SCENARIO,
    simTick: 1,
  });
  assertJsonCanonical(bridgeStep, "bridgeStep");
  assert.equal(bridgeStep.ais.targets.length, 2);
});

/* ========================================================================== *
 * Group 3: Manual ARPA Acquisition, Stabilization, 32 NM Cap, Shadowing & Lost Target (E07)
 * ========================================================================== */

test("Group 3A: Manual ARPA acquisition by ID/cursor/buoy, 10-tick vs 2-tick fastArpaAcq & CPA danger", () => {
  const scenario = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  let world = initialMaritimeWorldState(scenario);
  let bus = projectMaritimeSensorBus(scenario, world);

  // Reject AIS-only non-radar target (SY PHANTOM AIS: rcsSqm === 0, radarVisible === false)
  let st = initialFar2127ArpaAisState();
  const rejectPhantom = acquireFar2127ArpaTarget(st, world, { mmsi: "574031006", scenario });
  assert.equal(rejectPhantom.ok, false);
  assert.equal(rejectPhantom.reason, "NO_ECHO");
  assert.equal(rejectPhantom.statusCue, "NO ECHO");

  // Reject empty water cursor
  const rejectEmpty = acquireFar2127ArpaTarget(st, world, { rangeNm: 25, bearingDeg: 180, scenario });
  assert.equal(rejectEmpty.ok, false);
  assert.equal(rejectEmpty.reason, "NO_ECHO");

  // Acquire PACIFIC TITAN by raw MMSI ("574031001")
  const acq1 = acquireFar2127ArpaTarget(st, world, { mmsi: "574031001", scenario });
  assert.equal(acq1.ok, true);
  assert.equal(acq1.targetId, "T01");
  assert.equal(acq1.target.status, "acquiring");
  st = acq1.state;

  // Acquire ASIA MERIDIAN by "tgt-<mmsi>" ID
  const acq2 = acquireFar2127ArpaTarget(st, world, { contactId: "tgt-574031002", scenario });
  assert.equal(acq2.ok, true);
  assert.equal(acq2.targetId, "T02");
  st = acq2.state;

  // Acquire CORAL TANKER by cursor position (polar)
  const coral = world.targets.find((t) => t.mmsi === "574031003");
  const coralEnc = computeTargetEncounter(world.ownship, coral);
  const acq3 = acquireFar2127ArpaTarget(st, world, {
    rangeNm: coralEnc.rangeNm,
    bearingDeg: coralEnc.bearingDeg,
    scenario,
  });
  assert.equal(acq3.ok, true);
  assert.equal(acq3.targetId, "T03");
  assert.equal(acq3.target.mmsi, "574031003");
  st = acq3.state;

  // Acquire stationary reference buoy (buoy-odas-ref-1)
  const acqBuoy = acquireFar2127ArpaTarget(st, world, { targetId: "buoy-odas-ref-1", scenario });
  assert.equal(acqBuoy.ok, true);
  assert.equal(acqBuoy.targetId, "T04");
  assert.equal(acqBuoy.target.isBuoy, true);
  st = acqBuoy.state;

  // Authentic 10-tick stabilization: tick 1..9 remain "acquiring", tick 10 becomes "tracking"
  for (let tick = 1; tick <= 9; tick++) {
    world = advanceMaritimeWorld(scenario, world, 1);
    bus = projectMaritimeSensorBus(scenario, world);
    st = stepFar2127ArpaAis(st, {
      worldState: world,
      maritimeBus: bus,
      scenario,
      radarState: { tcpaLimitMin: 20, cpaLimitNm: 1.0, speedSource: "GPS" },
      simTick: tick,
    });
    assert.equal(st.arpaTargets[0].status, "acquiring", `tick ${tick} should still be acquiring`);
    assert.equal(st.arpaTargets[0].dangerous, false);
  }
  world = advanceMaritimeWorld(scenario, world, 1);
  bus = projectMaritimeSensorBus(scenario, world);
  st = stepFar2127ArpaAis(st, {
    worldState: world,
    maritimeBus: bus,
    scenario,
    radarState: { tcpaLimitMin: 20, cpaLimitNm: 1.0, speedSource: "GPS" },
    simTick: 10,
  });
  assert.equal(st.arpaTargets[0].status, "tracking");
  assert.equal(st.arpaTargets[0].stabilized, true);
  assert.equal(st.arpaTargets[0].dangerous, true);
  assert.equal(st.alarms.queue.some((a) => a.id === "cpaDanger"), true);

  // Fast stabilization (fastArpaAcq: true): stabilizes in 2 ticks
  let fastSt = initialFar2127ArpaAisState();
  fastSt = acquireFar2127ArpaTarget(fastSt, world, { mmsi: "574031001", scenario }).state;
  fastSt = stepFar2127ArpaAis(fastSt, { worldState: world, maritimeBus: bus, scenario, fixtures: { fastArpaAcq: true }, simTick: 11 });
  assert.equal(fastSt.arpaTargets[0].status, "acquiring");
  fastSt = stepFar2127ArpaAis(fastSt, { worldState: world, maritimeBus: bus, scenario, fixtures: { fastArpaAcq: true }, simTick: 12 });
  assert.equal(fastSt.arpaTargets[0].status, "tracking");
});

test("Group 3B: Shadowed target (E07 Lost Target + OME-35190 ACK + Recovery), 32 NM max range & radar-only finite-diff velocity", () => {
  // 1. Clutter Harbor: SHADOW COASTER 07 occluded behind island
  const harbor = FAR2127_CLUTTER_HARBOR_SCENARIO;
  const hWorld = initialMaritimeWorldState(harbor);
  const hBus = projectMaritimeSensorBus(harbor, hWorld);
  const gridRes = evaluateFar2127PolarEchoGrid({
    worldState: hWorld,
    scenario: harbor,
    radarState: { rangeNm: 6, powerMode: "transmit", txMode: "TX" },
    seed: harbor.seed,
  });
  assert.equal(gridRes.shadowedTargetIds.includes("tgt-574021001"), true);

  // Reject acquiring while shadowed
  const rejShadow = acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), hWorld, {
    mmsi: "574021001",
    scenario: harbor,
    shadowedTargetIds: gridRes.shadowedTargetIds,
  });
  assert.equal(rejShadow.ok, false);
  assert.equal(rejShadow.reason, "SHADOWED");

  // Acquire when clear, stabilize, then enter shadow -> Lost Target (ttLost) -> ACK -> Recovery
  let st = acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), hWorld, { mmsi: "574021001", scenario: harbor }).state;
  st = stepFar2127ArpaAis(st, { worldState: hWorld, maritimeBus: hBus, scenario: harbor, fixtures: { fastArpaAcq: true }, simTick: 1 });
  st = stepFar2127ArpaAis(st, { worldState: hWorld, maritimeBus: hBus, scenario: harbor, fixtures: { fastArpaAcq: true }, simTick: 2 });
  assert.equal(st.arpaTargets[0].status, "tracking");

  // Miss 1 (coasting), Miss 2 (lost with fastArpaAcq)
  st = stepFar2127ArpaAis(st, {
    worldState: hWorld,
    maritimeBus: hBus,
    scenario: harbor,
    shadowedTargetIds: ["574021001"], // raw MMSI format also matched
    fixtures: { fastArpaAcq: true },
    simTick: 3,
  });
  assert.equal(st.arpaTargets[0].status, "tracking");
  assert.equal(st.arpaTargets[0].missTicks, 1);

  st = stepFar2127ArpaAis(st, {
    worldState: hWorld,
    maritimeBus: hBus,
    scenario: harbor,
    shadowedTargetIds: ["tgt-574021001"],
    fixtures: { fastArpaAcq: true },
    simTick: 4,
  });
  assert.equal(st.arpaTargets[0].status, "lost");
  assert.equal(st.arpaTargets[0].dangerous, false);
  assert.equal(st.alarms.queue.some((a) => a.id === "ttLost"), true);

  // OME-35190 Note 1: ACK ttLost silences current lost target without losing track
  const acked = acknowledgeFar2127Alarm(st, "ttLost");
  assert.equal(acked.ok, true);
  assert.equal(acked.state.arpaTargets[0].lostAcked, true);
  assert.equal(acked.state.alarms.queue.some((a) => a.id === "ttLost"), false);

  // Echo returns -> recovers cleanly to "tracking"
  const recovered = stepFar2127ArpaAis(acked.state, {
    worldState: hWorld,
    maritimeBus: hBus,
    scenario: harbor,
    shadowedTargetIds: [],
    fixtures: { fastArpaAcq: true },
    simTick: 5,
  });
  assert.equal(recovered.arpaTargets[0].status, "tracking");
  assert.equal(recovered.arpaTargets[0].missTicks, 0);

  // 2. 32 NM Max Range Cap (reject acquisition > 32 NM & lose track when receding past 32 NM)
  const sar = FAR2127_SAR_SART_FAULTS_SCENARIO;
  let sarWorld = initialMaritimeWorldState(sar);
  // VLCC 2ND-TRACE starts at ~31.5 NM (acquirable), recedes past 32 NM after advancing
  let sarSt = acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), sarWorld, { mmsi: "574041005", scenario: sar }).state;
  assert.equal(sarSt.arpaTargets.length, 1);
  // Advance 600 seconds so VLCC recedes from 31.5 NM to 32.398 NM (> 32 NM)
  sarWorld = advanceMaritimeWorld(sar, sarWorld, 600);
  const vlcc = sarWorld.targets.find((t) => t.mmsi === "574041005");
  assert.equal(computeTargetEncounter(sarWorld.ownship, vlcc).rangeNm > 32, true);

  // Attempting to acquire a > 32 NM contact fails cleanly with OUT_OF_RANGE
  const outRej = acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), sarWorld, { mmsi: "574041005", scenario: sar });
  assert.equal(outRej.ok, false);
  assert.equal(outRej.reason, "OUT_OF_RANGE");
  assert.equal(outRej.statusCue, "OUT OF RANGE");

  // Tracked VLCC receding past 32 NM transitions to "lost"
  sarSt = stepFar2127ArpaAis(sarSt, { worldState: sarWorld, scenario: sar, fixtures: { fastArpaAcq: true }, simTick: 601 });
  sarSt = stepFar2127ArpaAis(sarSt, { worldState: sarWorld, scenario: sar, fixtures: { fastArpaAcq: true }, simTick: 602 });
  assert.equal(sarSt.arpaTargets[0].status, "lost");

  // 3. Finite-difference velocity fallback when radar contact omits sogKn/cogDeg
  const own = { lat: 10.0, lon: 106.0, hdgDeg: 0, cogDeg: 0, sogKn: 0, stwKn: 0 };
  const p0 = placeAt(10.0, 106.0, 90, 5.0);
  const p1 = placeAt(10.0, 106.0, 90, 5.0 - 12 / 3600); // Moving West at 12 kn (closing head-on on 270 deg)
  const p2 = placeAt(10.0, 106.0, 90, 5.0 - 24 / 3600);
  let fdSt = acquireFar2127ArpaTarget(
    initialFar2127ArpaAisState(),
    { simTick: 0, ownship: own, targets: [{ mmsi: "900000001", name: "RADAR ONLY", lat: p0.lat, lon: p0.lon, rcsSqm: 200 }] },
    { mmsi: "900000001" }
  ).state;
  fdSt = stepFar2127ArpaAis(fdSt, {
    worldState: { simTick: 1, ownship: own, targets: [{ mmsi: "900000001", name: "RADAR ONLY", lat: p1.lat, lon: p1.lon, rcsSqm: 200 }] },
    radarState: { speedSource: "GPS" },
    fixtures: { fastArpaAcq: true },
    simTick: 1,
  });
  fdSt = stepFar2127ArpaAis(fdSt, {
    worldState: { simTick: 2, ownship: own, targets: [{ mmsi: "900000001", name: "RADAR ONLY", lat: p2.lat, lon: p2.lon, rcsSqm: 200 }] },
    radarState: { speedSource: "GPS" },
    fixtures: { fastArpaAcq: true },
    simTick: 2,
  });
  assert.equal(fdSt.arpaTargets[0].status, "tracking");
  approxEqual(fdSt.arpaTargets[0].sogKn, 12.0, 0.25, "finite-diff sogKn");
  approxEqual(fdSt.arpaTargets[0].cogDeg, 270.0, 1.0, "finite-diff cogDeg");
});

/* ========================================================================== *
 * Group 4: 100-TT Capacity Cap (E05), Slot Reuse, Cancel & Standby Runtime Clear
 * ========================================================================== */

test("Group 4: 100-TT hard cap, T01..T100 IDs, TARGET FULL (MAN), slot reuse & cancel ALL", () => {
  const stressScen = applyFar2127StressFixture(FAR2127_OPEN_SEA_TRIAL_SCENARIO, "stress105Targets");
  const { worldState } = makeWorldAndBus(stressScen);
  const radarEligible = stressScen.traffic.filter(
    (t) => t.radarVisible !== false && t.rcsSqm > 0 && computeTargetEncounter(worldState.ownship, t).rangeNm <= 32
  );
  assert.equal(radarEligible.length >= 105, true);

  let st = initialFar2127ArpaAisState();
  for (let i = 0; i < 100; i++) {
    const res = acquireFar2127ArpaTarget(st, worldState, { mmsi: radarEligible[i].mmsi, scenario: stressScen });
    assert.equal(res.ok, true, `Acquisition #${i + 1} should succeed`);
    st = res.state;
  }
  assert.equal(st.arpaTargets.length, 100);
  assert.equal(st.arpaTargets[0].targetId, "T01");
  assert.equal(st.arpaTargets[98].targetId, "T99");
  assert.equal(st.arpaTargets[99].targetId, "T100");
  assert.equal(st.capacityStatus, "TARGET-FULL");

  // Duplicate contact rejection
  const dup = acquireFar2127ArpaTarget(st, worldState, { mmsi: radarEligible[0].mmsi, scenario: stressScen });
  assert.equal(dup.ok, false);
  assert.equal(dup.reason, "ALREADY_TRACKED");
  assert.equal(dup.targetId, "T01");

  // 101st acquisition cleanly rejected -> ttFullMan & existing 100 tracks intact
  const fp100Before = fingerprint(st.arpaTargets);
  const over = acquireFar2127ArpaTarget(st, worldState, { mmsi: radarEligible[100].mmsi, scenario: stressScen });
  assert.equal(over.ok, false);
  assert.equal(over.reason, "TARGET_FULL_MAN");
  assert.equal(over.statusCue, "TARGET FULL (MAN)");
  assert.equal(over.alarmId, "ttFullMan");
  assert.equal(over.state.arpaTargets.length, 100);
  assert.equal(fingerprint(over.state.arpaTargets), fp100Before);
  assert.equal(over.state.targetFullMan, true);
  assert.equal(over.state.alarms.queue.some((a) => a.id === "ttFullMan"), true);
  st = over.state;

  // Cancel T02 and T100 -> clears targetFullMan & reuses lowest unused slot T02 first, then T100
  const c1 = cancelFar2127ArpaTarget(st, "T02");
  assert.equal(c1.ok, true);
  assert.deepEqual(c1.cancelledIds, ["T02"]);
  assert.equal(c1.remainingCount, 99);
  assert.equal(c1.state.targetFullMan, false);
  assert.equal(c1.state.capacityStatus, null);
  const c2 = cancelFar2127ArpaTarget(c1.state, "T100");
  assert.equal(c2.ok, true);
  assert.equal(c2.remainingCount, 98);

  const reAcq1 = acquireFar2127ArpaTarget(c2.state, worldState, { mmsi: radarEligible[100].mmsi, scenario: stressScen });
  assert.equal(reAcq1.ok, true);
  assert.equal(reAcq1.targetId, "T02");
  const reAcq2 = acquireFar2127ArpaTarget(reAcq1.state, worldState, { mmsi: radarEligible[101].mmsi, scenario: stressScen });
  assert.equal(reAcq2.ok, true);
  assert.equal(reAcq2.targetId, "T100");

  // Invalid cancel (null / empty) is fail-closed and preserves targets
  const badCancel = cancelFar2127ArpaTarget(reAcq2.state, null);
  assert.equal(badCancel.ok, false);
  assert.equal(badCancel.remainingCount, 100);

  // Cancel ALL wipes all 100 tracks cleanly
  const cAll = cancelFar2127ArpaTarget(reAcq2.state, "ALL");
  assert.equal(cAll.ok, true);
  assert.equal(cAll.cancelledIds.length, 100);
  assert.equal(cAll.remainingCount, 0);
  assert.equal(cAll.state.arpaTargets.length, 0);

  // Standby runtime clear resets transient guard state while preserving zone geometry
  let gSt = updateFar2127ZoneConfig(initialFar2127ArpaAisState(), "guard1", { mode: "IN", innerNm: 1, outerNm: 8, fullCircle: true });
  gSt = stepFar2127ArpaAis(gSt, { worldState, scenario: stressScen, simTick: 1 });
  assert.equal(gSt.guard1.triggered, true);
  const stby = clearFar2127RuntimeOnStandby(gSt);
  assert.equal(stby.guard1.mode, "IN");
  assert.equal(stby.guard1.outerNm, 8);
  assert.equal(stby.guard1.triggered, false);
  assert.deepEqual(stby.guard1.insideIds, []);
});

/* ========================================================================== *
 * Group 5: Bow Crossing (BCR / BCT) Golden Vectors & 3 Target Data Slots
 * ========================================================================== */

test("Group 5: Signed BCR/BCT golden math across scenarios, 360-heading collision sweep & 3 Target Data Slots", () => {
  // 1. Golden BCR/BCT checks on far2127-coastal-fairway
  const cf = initialMaritimeWorldState(FAR2127_COASTAL_FAIRWAY_SCENARIO);
  const cfExpected = {
    "574011001": { bcrNm: null, bctMin: null }, // EAST SEA CARRIER (parallel opposing)
    "574011002": { bcrNm: 0.758, bctMin: 11.105 }, // ORIENTAL STAR (ahead, future)
    "574011003": { bcrNm: -0.37, bctMin: 13.293 }, // FISHING JUNK 12 (astern, future)
    "574011004": { bcrNm: 0.125, bctMin: 18.634 }, // COASTAL LAUNCH 04 (ahead, future)
    "574011005": { bcrNm: null, bctMin: null }, // MEKONG BARGE 08 (parallel same)
    "574011006": { bcrNm: -1.606, bctMin: 16.017 }, // CON DAO EXPRESS (astern, future)
  };
  for (const [mmsi, exp] of Object.entries(cfExpected)) {
    const tgt = cf.targets.find((t) => t.mmsi === mmsi);
    const bc = computeFar2127BowCrossing(cf.ownship, tgt);
    if (exp.bcrNm === null) {
      assert.equal(bc.bcrNm, null, `${mmsi} bcrNm should be null`);
      assert.equal(bc.bctMin, null, `${mmsi} bctMin should be null`);
    } else {
      approxEqual(bc.bcrNm, exp.bcrNm, 0.005, `${mmsi} bcrNm`);
      approxEqual(bc.bctMin, exp.bctMin, 0.01, `${mmsi} bctMin`);
    }
  }

  // 2. Golden BCR/BCT checks on far2127-open-sea-trial (hdg 358, cog 000, sog 14)
  const os = initialMaritimeWorldState(FAR2127_OPEN_SEA_TRIAL_SCENARIO);
  const osExpected = {
    "574031001": { bcrNm: 0.298, bctMin: 13.45 }, // PACIFIC TITAN
    "574031002": { bcrNm: 0.965, bctMin: 14.443 }, // ASIA MERIDIAN
    "574031003": { bcrNm: 1.894, bctMin: 61.94 }, // CORAL TANKER
    "574031005": { bcrNm: -2.257, bctMin: 26.185 }, // FISHING VESSEL 79
  };
  for (const [mmsi, exp] of Object.entries(osExpected)) {
    const tgt = os.targets.find((t) => t.mmsi === mmsi);
    const bc = computeFar2127BowCrossing(os.ownship, tgt);
    approxEqual(bc.bcrNm, exp.bcrNm, 0.005, `${mmsi} bcrNm`);
    approxEqual(bc.bctMin, exp.bctMin, 0.01, `${mmsi} bctMin`);
  }

  // 3. Golden BCR/BCT checks on far2127-clutter-harbor (past crossing bctMin < 0)
  const ch = initialMaritimeWorldState(FAR2127_CLUTTER_HARBOR_SCENARIO);
  const tug = ch.targets.find((t) => t.name === "EMERGING TUG 03");
  const feeder = ch.targets.find((t) => t.name === "HARBOR FEEDER 02");
  const tugBc = computeFar2127BowCrossing(ch.ownship, tug);
  const feederBc = computeFar2127BowCrossing(ch.ownship, feeder);
  approxEqual(tugBc.bcrNm, 3.587, 0.01, "EMERGING TUG 03 bcrNm");
  approxEqual(tugBc.bctMin, -4.735, 0.01, "EMERGING TUG 03 bctMin");
  approxEqual(feederBc.bcrNm, -2.933, 0.01, "HARBOR FEEDER 02 bcrNm");
  approxEqual(feederBc.bctMin, 22.0, 0.02, "HARBOR FEEDER 02 bctMin");

  // 4. Full 360-heading dead-ahead collision sweep (zero float drop at any heading 0..359)
  for (let h = 0; h < 360; h++) {
    const own = { lat: 10.0, lon: 106.0, hdgDeg: h, cogDeg: h, sogKn: 10 };
    const rad = (h * Math.PI) / 180;
    const tgt = {
      dxNm: 5.0 * Math.sin(rad),
      dyNm: 5.0 * Math.cos(rad),
      cogDeg: (h + 180) % 360,
      sogKn: 10,
    };
    const bc = computeFar2127BowCrossing(own, tgt);
    assert.equal(bc.bcrNm, 0, `heading ${h} dead-ahead bcrNm must be 0`);
    approxEqual(bc.bctMin, 15.0, 0.002, `heading ${h} dead-ahead bctMin`);
  }

  // 5. Stationary ownship, both stationary, sensor-fault blanking
  const statOwn = { lat: 10, lon: 106, hdgDeg: 0, cogDeg: 0, sogKn: 0 };
  const crossingTgt = { dxNm: 2, dyNm: 1, cogDeg: 270, sogKn: 12 };
  const bcStat = computeFar2127BowCrossing(statOwn, crossingTgt);
  approxEqual(bcStat.bcrNm, 1.0, 0.002, "stationary ownship ahead BCR");
  approxEqual(bcStat.bctMin, 10.0, 0.002, "stationary ownship BCT");

  const bcBothStat = computeFar2127BowCrossing(statOwn, { dxNm: 2, dyNm: 1, cogDeg: 0, sogKn: 0 });
  assert.deepEqual(bcBothStat, { bcrNm: null, bctMin: null });

  const bcFault = computeFar2127BowCrossing(statOwn, crossingTgt, { headingValid: false });
  assert.deepEqual(bcFault, { bcrNm: null, bctMin: null });

  // 6. 3 simultaneous Target Data Slots (target_data_1..3) + auto-cleanup on TT cancel
  let st = initialFar2127ArpaAisState();
  st = acquireFar2127ArpaTarget(st, os, { mmsi: "574031001", scenario: FAR2127_OPEN_SEA_TRIAL_SCENARIO }).state;
  st = acquireFar2127ArpaTarget(st, os, { mmsi: "574031002", scenario: FAR2127_OPEN_SEA_TRIAL_SCENARIO }).state;
  st = selectFar2127TargetDataSlot(st, 0, "T01");
  st = selectFar2127TargetDataSlot(st, 1, "T02");
  st = selectFar2127TargetDataSlot(st, 2, "574031006");
  assert.deepEqual(st.targetDataSlots, ["T01", "T02", "574031006"]);

  // Cancelling T01 clears slot 0 while preserving slots 1 & 2
  st = cancelFar2127ArpaTarget(st, "T01").state;
  assert.deepEqual(st.targetDataSlots, [null, "T02", "574031006"]);
  st = clearFar2127TargetDataSlot(st, 1);
  assert.deepEqual(st.targetDataSlots, [null, null, "574031006"]);
  st = clearFar2127TargetDataSlot(st, "ALL");
  assert.deepEqual(st.targetDataSlots, [null, null, null]);
});

/* ========================================================================== *
 * Group 6: Dual Auto-Acquisition Zones (AZ1 & AZ2) + TARGET FULL (AUTO)
 * ========================================================================== */

test("Group 6: Dual AZ1/AZ2 (350->10 wrap, 360 full circle, R/T ref, shadow exclusion & ttFullAuto at 100 cap)", () => {
  // Sector wrap math verification
  assert.equal(isFar2127BearingInSector(355, 350, 10, false), true);
  assert.equal(isFar2127BearingInSector(0, 350, 10, false), true);
  assert.equal(isFar2127BearingInSector(5, 350, 10, false), true);
  assert.equal(isFar2127BearingInSector(180, 350, 10, false), false);
  assert.equal(isFar2127BearingInSector(123, 0, 360, true), true);
  assert.equal(isPointInFar2127Sector(4.5, 359, { innerNm: 2, outerNm: 6, startBrgDeg: 350, endBrgDeg: 10, fullCircle: false }), true);
  assert.equal(isPointInFar2127Sector(1.5, 359, { innerNm: 2, outerNm: 6, startBrgDeg: 350, endBrgDeg: 10, fullCircle: false }), false);

  // Synthetic targets placed specifically in AZ1 (350->10 wrap) and AZ2 (170->190) + 1 shadowed + 1 AIS-only
  const own = { lat: 11.0, lon: 109.0, hdgDeg: 0, cogDeg: 0, sogKn: 10, stwKn: 10 };
  const pAz1 = placeAt(11.0, 109.0, 358, 4.0);
  const pAz2 = placeAt(11.0, 109.0, 180, 8.0);
  const pShadow = placeAt(11.0, 109.0, 2, 4.2);
  const pAisOnly = placeAt(11.0, 109.0, 1, 4.5);
  const world = {
    simTick: 1,
    ownship: own,
    targets: [
      { mmsi: "600000001", name: "NORTH BOW", lat: pAz1.lat, lon: pAz1.lon, sogKn: 10, cogDeg: 180, rcsSqm: 500 },
      { mmsi: "600000002", name: "SOUTH STERN", lat: pAz2.lat, lon: pAz2.lon, sogKn: 10, cogDeg: 0, rcsSqm: 500 },
      { mmsi: "600000003", name: "SHADOWED", lat: pShadow.lat, lon: pShadow.lon, sogKn: 5, cogDeg: 90, rcsSqm: 500 },
      { mmsi: "600000004", name: "AIS ONLY", lat: pAisOnly.lat, lon: pAisOnly.lon, sogKn: 5, cogDeg: 90, rcsSqm: 0, radarVisible: false },
    ],
  };

  let st = initialFar2127ArpaAisState();
  st = updateFar2127ZoneConfig(st, "az1", { enabled: true, innerNm: 2.0, outerNm: 6.0, startBrgDeg: 350, endBrgDeg: 10, bearingRef: "R" });
  st = updateFar2127ZoneConfig(st, "az2", { enabled: true, innerNm: 7.0, outerNm: 10.0, startBrgDeg: 170, endBrgDeg: 190, bearingRef: "T" });
  st = stepFar2127ArpaAis(st, { worldState: world, shadowedTargetIds: ["tgt-600000003"], simTick: 1 });

  assert.equal(st.arpaTargets.length, 2);
  const tAz1 = st.arpaTargets.find((t) => t.mmsi === "600000001");
  const tAz2 = st.arpaTargets.find((t) => t.mmsi === "600000002");
  assert.equal(tAz1.acquisitionType, "A");
  assert.equal(tAz1.azZoneId, "AZ1");
  assert.equal(tAz2.acquisitionType, "A");
  assert.equal(tAz2.azZoneId, "AZ2");

  // Stress 105 targets with full-circle AZ1 (0.5..32 NM) -> hits 100 cap and raises ttFullAuto
  const stressScen = applyFar2127StressFixture(FAR2127_OPEN_SEA_TRIAL_SCENARIO, "stress105Targets");
  const { worldState: sw, maritimeBus: sb } = makeWorldAndBus(stressScen);
  let autoSt = updateFar2127ZoneConfig(initialFar2127ArpaAisState(), "az1", {
    enabled: true,
    innerNm: 0.5,
    outerNm: 32.0,
    startBrgDeg: 0,
    endBrgDeg: 360,
    fullCircle: true,
  });
  autoSt = stepFar2127ArpaAis(autoSt, { worldState: sw, maritimeBus: sb, scenario: stressScen, simTick: 1 });
  assert.equal(autoSt.arpaTargets.length, 100);
  assert.equal(autoSt.targetFullAuto, true);
  assert.equal(autoSt.capacityStatus, "TARGET-FULL");
  assert.equal(autoSt.lastCapacityCue, "TARGET FULL (AUTO)");
  assert.equal(autoSt.alarms.queue.some((a) => a.id === "ttFullAuto"), true);
});

/* ========================================================================== *
 * Group 7: Vectors, Past Positions (5/10, 6 intervals) & Sensor Faults (E04)
 * ========================================================================== */

test("Group 7: Vectors (TRUE/REL/OFF/30s/1-60m), Past Positions (5/10 dots, REL/TRUE re-projection) & HDG/SPD fail-closed (E04)", () => {
  // Vector time preset cycle helper
  assert.equal(cycleFar2127VectorTimePreset(0, 1), 0.5);
  assert.equal(cycleFar2127VectorTimePreset(0.5, 1), 1);
  assert.equal(cycleFar2127VectorTimePreset(15, 1), 0);

  const scenario = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  let world = initialMaritimeWorldState(scenario);
  let bus = projectMaritimeSensorBus(scenario, world);

  let st = acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), world, { mmsi: "574031001", scenario }).state;
  st = acquireFar2127ArpaTarget(st, world, { mmsi: "574031004", scenario }).state; // BACH HO PLATFORM REF (stationary)

  // Step 12 samples spaced 30s apart with pastPosnInterval="30s", pastPosnPoints=10, vectorMode="TRUE"
  for (let s = 1; s <= 12; s++) {
    world = advanceMaritimeWorld(scenario, world, 30);
    bus = projectMaritimeSensorBus(scenario, world);
    st = stepFar2127ArpaAis(st, {
      worldState: world,
      maritimeBus: bus,
      scenario,
      radarState: {
        speedSource: "GPS",
        vectorMode: "TRUE",
        vectorTimeMin: 6,
        pastPosnInterval: "30s",
        pastPosnPoints: 10,
        pastPosnMode: "TRUE",
      },
      fixtures: { fastArpaAcq: true },
      simTick: s * 30,
    });
  }

  const titan = st.arpaTargets.find((t) => t.mmsi === "574031001");
  const rig = st.arpaTargets.find((t) => t.mmsi === "574031004");
  assert.equal(titan.status, "tracking");
  assert.equal(titan.vector.mode, "TRUE");
  assert.equal(titan.vector.visible, true);
  // 15 kn * (6/60) hr = 1.5 NM vector length
  approxEqual(titan.vector.lengthNm, 1.5, 0.02, "TRUE 6-min vector length");
  assert.equal(st.ownshipVector.visible, true);
  approxEqual(st.ownshipVector.lengthNm, 1.4, 0.02, "Ownship 6-min TRUE vector length");

  // Past positions capped strictly at 10
  assert.equal(titan.pastPositions.length, 10);
  // In TRUE frame, stationary rig's past dots all share its current true offset (dx, dy)
  assert.equal(rig.pastPositions.length, 10);
  approxEqual(rig.pastPositions[0].dxNm, rig.pastPositions[9].dxNm, 0.01, "Stationary rig TRUE dots collapse X");
  approxEqual(rig.pastPositions[0].dyNm, rig.pastPositions[9].dyNm, 0.01, "Stationary rig TRUE dots collapse Y");

  // Switching 10 -> 5 trims immediately, and toggling TRUE -> REL immediately re-projects dots!
  const st5Rel = stepFar2127ArpaAis(st, {
    worldState: world,
    maritimeBus: bus,
    scenario,
    radarState: {
      speedSource: "GPS",
      vectorMode: "REL",
      vectorTimeMin: "30s",
      pastPosnInterval: "30s",
      pastPosnPoints: 5,
      pastPosnMode: "REL",
    },
    fixtures: { fastArpaAcq: true },
    simTick: 12 * 30 + 1,
  });
  const rigRel = st5Rel.arpaTargets.find((t) => t.mmsi === "574031004");
  assert.equal(rigRel.pastPositions.length, 5);
  // In REL frame, stationary rig drifts South as ownship moves North -> earliest dot dy != latest dot dy!
  assert.equal(Math.abs(rigRel.pastPositions[0].dyNm - rigRel.pastPositions[4].dyNm) > 0.3, true);
  assert.equal(rigRel.vector.timeMin, 0.5);

  // Switching pastPosnInterval to "OFF" clears projected dots immediately
  const stOff = stepFar2127ArpaAis(st5Rel, {
    worldState: world,
    maritimeBus: bus,
    scenario,
    radarState: { pastPosnInterval: "OFF", vectorTimeMin: 0 },
    fixtures: { fastArpaAcq: true },
    simTick: 12 * 30 + 2,
  });
  assert.equal(stOff.arpaTargets[0].pastPositions.length, 0);
  assert.equal(stOff.arpaTargets[0].vector.visible, false);

  // E04 Heading Sensor Fault: blanks bearingDeg, cogDeg, sogKn, bcrNm, bctMin; forces REL; raises hdgFault
  const stHdgFault = stepFar2127ArpaAis(st, {
    worldState: world,
    maritimeBus: bus,
    scenario,
    radarState: { vectorMode: "TRUE", vectorTimeMin: 6, speedSource: "GPS" },
    fixtures: { headingSensorFault: true, fastArpaAcq: true },
    simTick: 400,
  });
  const tHdg = stHdgFault.arpaTargets[0];
  assert.equal(stHdgFault.hdgValid, false);
  assert.equal(stHdgFault.effectiveVectorMode, "REL");
  assert.equal(tHdg.bearingDeg, null);
  assert.equal(tHdg.bearingRef, "R");
  assert.equal(tHdg.cogDeg, null);
  assert.equal(tHdg.sogKn, null);
  assert.equal(tHdg.bcrNm, null);
  assert.equal(tHdg.bctMin, null);
  assert.equal(Number.isFinite(tHdg.cpaNm), true);
  assert.equal(Number.isFinite(tHdg.tcpaMin), true);
  assert.equal(stHdgFault.alarms.queue.some((a) => a.id === "hdgFault"), true);

  // E04 Speed Sensor Fault on LOG: forces REL vectors, blanks true cog/sog, keeps CPA/TCPA/BCR/BCT valid, raises spdFault
  const stSpdFault = stepFar2127ArpaAis(st, {
    worldState: world,
    maritimeBus: bus,
    scenario,
    radarState: { vectorMode: "TRUE", vectorTimeMin: 6, speedSource: "LOG" },
    fixtures: { speedSensorFault: true, fastArpaAcq: true },
    simTick: 401,
  });
  const tSpd = stSpdFault.arpaTargets[0];
  assert.equal(stSpdFault.ownSpeedValid, false);
  assert.equal(stSpdFault.effectiveVectorMode, "REL");
  assert.equal(tSpd.cogDeg, null);
  assert.equal(tSpd.sogKn, null);
  assert.equal(Number.isFinite(tSpd.bearingDeg), true);
  assert.equal(Number.isFinite(tSpd.bcrNm), true);
  assert.equal(stSpdFault.alarms.queue.some((a) => a.id === "spdFault"), true);

  // Switching speedSource to MAN recovers ownSpeedValid even while LOG fault persists
  const stManRecover = stepFar2127ArpaAis(stSpdFault, {
    worldState: world,
    maritimeBus: bus,
    scenario,
    radarState: { vectorMode: "TRUE", vectorTimeMin: 6, speedSource: "MAN", manualSpeedKn: 14 },
    fixtures: { speedSensorFault: true, fastArpaAcq: true },
    simTick: 402,
  });
  assert.equal(stManRecover.ownSpeedValid, true);
  assert.equal(stManRecover.effectiveVectorMode, "TRUE");
  assert.equal(Number.isFinite(stManRecover.arpaTargets[0].sogKn), true);
});

/* ========================================================================== *
 * Group 8: Reference Targets (Up to 5 R) & Moving-Ship Distortion Physics
 * ========================================================================== */

test("Group 8: Up to 5 REF targets (6th rejected), stationary BACH HO PLATFORM REF exact GND STAB & moving PACIFIC TITAN distortion", () => {
  const scenario = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  const { worldState, maritimeBus } = makeWorldAndBus(scenario);

  // Acquire all 6 radar-visible targets in Scenario 3
  const radarMmsis = ["574031001", "574031002", "574031003", "574031004", "574031005", "574031007"];
  let st = initialFar2127ArpaAisState();
  for (const mmsi of radarMmsis) {
    st = acquireFar2127ArpaTarget(st, worldState, { mmsi, scenario }).state;
  }
  st = stepFar2127ArpaAis(st, { worldState, maritimeBus, scenario, fixtures: { fastArpaAcq: true }, simTick: 1 });
  st = stepFar2127ArpaAis(st, { worldState, maritimeBus, scenario, fixtures: { fastArpaAcq: true }, simTick: 2 });

  // 1. Cap at 5 REF targets; 6th rejected cleanly without corrupting existing 5
  let capSt = st;
  for (let i = 1; i <= 5; i++) {
    const res = toggleFar2127RefTarget(capSt, `T0${i}`);
    assert.equal(res.ok, true);
    assert.equal(res.action, "added");
    assert.equal(res.refCount, i);
    capSt = res.state;
  }
  const refFpBefore = fingerprint(capSt.refTargetIds);
  const rej6 = toggleFar2127RefTarget(capSt, "T06");
  assert.equal(rej6.ok, false);
  assert.equal(rej6.reason, "REF_FULL");
  assert.equal(rej6.maxRefTargets, 5);
  assert.equal(rej6.refCount, 5);
  assert.equal(fingerprint(rej6.state.refTargetIds), refFpBefore);

  // 2. Stationary REF (BACH HO PLATFORM REF = T04): exact ground stabilization, zero distortion!
  const rigRef = toggleFar2127RefTarget(st, "T04");
  assert.equal(rigRef.ok, true);
  const stRig = stepFar2127ArpaAis(rigRef.state, {
    worldState,
    maritimeBus,
    scenario,
    radarState: { speedSource: "REF", vectorMode: "TRUE" },
    fixtures: { fastArpaAcq: true },
    simTick: 3,
  });
  assert.equal(stRig.stabilizationMode, "GND STAB");
  assert.equal(stRig.ownSpeedValid, true);
  assert.equal(stRig.refSolution.valid, true);
  assert.equal(stRig.refSolution.movingDistortion, false);
  approxEqual(stRig.refSolution.distortionKn, 0.0, 0.01, "stationary REF distortion");
  approxEqual(stRig.refSolution.sogKn, 14.0, 0.02, "stationary REF derived own SOG");
  approxEqual(stRig.refSolution.cogDeg, 0.0, 0.05, "stationary REF derived own COG");
  const rigTrack = stRig.arpaTargets.find((t) => t.targetId === "T04");
  const titanTrackOk = stRig.arpaTargets.find((t) => t.targetId === "T01");
  approxEqual(rigTrack.sogKn, 0.0, 0.01, "stationary rig reads 0.0 kn");
  approxEqual(titanTrackOk.sogKn, 15.0, 0.02, "PACIFIC TITAN true SOG exact under stationary REF");
  approxEqual(titanTrackOk.cogDeg, 285.0, 0.1, "PACIFIC TITAN true COG exact under stationary REF");

  // 3. Moving Ship Erroneously Locked as REF (PACIFIC TITAN = T01, 15 kn @ 285°):
  // Exact -v_target distortion on all targets while radar-relative CPA/TCPA stay invariant!
  const movingRef = toggleFar2127RefTarget(st, "T01");
  assert.equal(movingRef.ok, true);
  const stMov = stepFar2127ArpaAis(movingRef.state, {
    worldState,
    maritimeBus,
    scenario,
    radarState: { speedSource: "REF", vectorMode: "TRUE" },
    fixtures: { fastArpaAcq: true },
    simTick: 3,
  });
  assert.equal(stMov.refSolution.valid, true);
  assert.equal(stMov.refSolution.movingDistortion, true);
  approxEqual(stMov.refSolution.distortionKn, 15.0, 0.05, "moving REF distortion magnitude");
  assert.deepEqual(stMov.refSolution.movingRefIds, ["T01"]);

  const titanAsRef = stMov.arpaTargets.find((t) => t.targetId === "T01");
  const rigDistorted = stMov.arpaTargets.find((t) => t.targetId === "T04");
  // PACIFIC TITAN falsely reads 0 kn, stationary rig falsely appears moving at 15 kn on reciprocal 105°!
  approxEqual(titanAsRef.sogKn, 0.0, 0.02, "moving REF target itself reads 0 kn");
  approxEqual(rigDistorted.sogKn, 15.0, 0.05, "stationary rig falsely appears at 15 kn");
  approxEqual(rigDistorted.cogDeg, 105.0, 0.2, "stationary rig falsely appears on 105 deg");
  // Radar-relative CPA & TCPA stay physically invariant!
  assert.equal(titanAsRef.cpaNm, titanTrackOk.cpaNm);
  assert.equal(titanAsRef.tcpaMin, titanTrackOk.tcpaMin);
});

/* ========================================================================== *
 * Group 9: Trial Maneuver (OFF, STATIC, DYNAMIC) — Golden Math & Zero Mutation (E08)
 * ========================================================================== */

test("Group 9: Trial Maneuver STATIC vs DYNAMIC golden values, mid-deceleration CPA catch, convergence & E08 zero-mutation", () => {
  const scenario = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  const { worldState, maritimeBus } = makeWorldAndBus(scenario);

  // Track PACIFIC TITAN (TT) & ASIA MERIDIAN (TT), keep CORAL TANKER in AIS -> proves mixed TT + AIS evaluation
  let st = initialFar2127ArpaAisState();
  st = acquireFar2127ArpaTarget(st, worldState, { mmsi: "574031001", scenario }).state;
  st = acquireFar2127ArpaTarget(st, worldState, { mmsi: "574031002", scenario }).state;
  st = stepFar2127ArpaAis(st, {
    worldState,
    maritimeBus,
    scenario,
    radarState: { speedSource: "GPS", fusionEnabled: "ON", cpaLimitNm: 1.0, tcpaLimitMin: 20 },
    fixtures: { fastArpaAcq: true },
    simTick: 1,
  });
  st = stepFar2127ArpaAis(st, {
    worldState,
    maritimeBus,
    scenario,
    radarState: { speedSource: "GPS", fusionEnabled: "ON", cpaLimitNm: 1.0, tcpaLimitMin: 20 },
    fixtures: { fastArpaAcq: true },
    simTick: 2,
  });

  // Deep-freeze inputs to prove E08 strict zero-mutation
  const frozenSt = deepFreeze(st);
  const frozenOwn = deepFreeze({ ...worldState.ownship });
  const fpStBefore = fingerprint(frozenSt);
  const fpOwnBefore = fingerprint(frozenOwn);

  // 1. OFF mode
  const resOff = computeFar2127TrialManeuver(frozenSt, {
    ownship: frozenOwn,
    trialParams: { mode: "OFF", trialCourseDeg: 45, trialSpeedKn: 14, delayMin: 2 },
  });
  assert.equal(resOff.active, false);
  assert.equal(resOff.mode, "OFF");
  assert.equal(resOff.symbol, null);
  assert.equal(resOff.targets.length, 0);

  // 2. STATIC zero-change (000°, 14 kn, delay 0) matches live encounter exactly
  const staticZero = computeFar2127TrialManeuver(frozenSt, {
    ownship: frozenOwn,
    trialParams: { mode: "STATIC", trialCourseDeg: 0, trialSpeedKn: 14, delayMin: 0 },
    arpaTargets: worldState.targets.filter((t) => ["574031001", "574031002", "574031003"].includes(t.mmsi)),
    aisTargets: [],
    cpaLimitNm: 1.0,
    tcpaLimitMin: 20,
  });
  assertJsonCanonical(staticZero, "staticZero");
  assert.equal(staticZero.active, true);
  assert.equal(staticZero.symbol, "T");
  assert.equal(staticZero.statusCue, "TRIAL STATIC");
  const zTitan = staticZero.targets.find((t) => t.mmsi === "574031001");
  const zAsia = staticZero.targets.find((t) => t.mmsi === "574031002");
  const zCoral = staticZero.targets.find((t) => t.mmsi === "574031003");
  approxEqual(zTitan.trialCpaNm, 0.25, 0.005, "STATIC 0-change TITAN CPA");
  approxEqual(zTitan.trialTcpaMin, 14.0, 0.01, "STATIC 0-change TITAN TCPA");
  approxEqual(zAsia.trialCpaNm, 0.4, 0.005, "STATIC 0-change ASIA CPA");
  approxEqual(zAsia.trialTcpaMin, 16.5, 0.01, "STATIC 0-change ASIA TCPA");
  approxEqual(zCoral.trialCpaNm, 1.88, 0.01, "STATIC 0-change CORAL CPA");
  approxEqual(zCoral.trialTcpaMin, 65.101, 0.02, "STATIC 0-change CORAL TCPA");
  assert.equal(staticZero.dangerousInTrial, 2);
  assert.equal(staticZero.allSafe, false);

  // 3. STATIC vs DYNAMIC starboard alteration (045°, 14 kn, delay 2m) — golden values!
  const threeShips = worldState.targets.filter((t) => ["574031001", "574031002", "574031003"].includes(t.mmsi));
  const static45 = computeFar2127TrialManeuver(frozenSt, {
    ownship: frozenOwn,
    trialParams: { mode: "STATIC", trialCourseDeg: 45, trialSpeedKn: 14, delayMin: 2 },
    arpaTargets: threeShips,
    aisTargets: [],
    cpaLimitNm: 1.0,
    tcpaLimitMin: 20,
  });
  const dyn45 = computeFar2127TrialManeuver(frozenSt, {
    ownship: frozenOwn,
    trialParams: { mode: "DYNAMIC", trialCourseDeg: 45, trialSpeedKn: 14, delayMin: 2, turnRateDegPerSec: 1.0, accelKnPerSec: 0.05 },
    arpaTargets: threeShips,
    aisTargets: [],
    cpaLimitNm: 1.0,
    tcpaLimitMin: 20,
  });
  assertJsonCanonical(dyn45, "dyn45");
  assert.equal(dyn45.statusCue, "TRIAL DYNAMIC");
  approxEqual(static45.settleTimeMin, 2.0, 0.001, "STATIC settleTimeMin");
  approxEqual(dyn45.settleTimeMin, 2.75, 0.001, "DYNAMIC settleTimeMin");
  approxEqual(static45.targets[0].trialCpaNm, 1.504, 0.005, "STATIC 045 TITAN CPA");
  approxEqual(static45.targets[0].trialTcpaMin, 9.663, 0.01, "STATIC 045 TITAN TCPA");
  approxEqual(static45.targets[1].trialCpaNm, 1.933, 0.005, "STATIC 045 ASIA CPA");
  approxEqual(static45.targets[2].trialCpaNm, 3.499, 0.005, "STATIC 045 CORAL CPA");

  approxEqual(dyn45.targets[0].trialCpaNm, 1.457, 0.005, "DYNAMIC 045 TITAN CPA");
  approxEqual(dyn45.targets[0].trialTcpaMin, 9.779, 0.01, "DYNAMIC 045 TITAN TCPA");
  approxEqual(dyn45.targets[1].trialCpaNm, 1.878, 0.005, "DYNAMIC 045 ASIA CPA");
  approxEqual(dyn45.targets[2].trialCpaNm, 3.48, 0.005, "DYNAMIC 045 CORAL CPA");
  assert.equal(static45.allSafe, true);
  assert.equal(dyn45.allSafe, true);
  assert.equal(dyn45.ownshipPath.length > 2, true);

  // 4. Speed reduction (000°, 4 kn, delay 2m): proves DURING_MANEUVER mid-deceleration CPA catch!
  const staticSlow = computeFar2127TrialManeuver(frozenSt, {
    ownship: frozenOwn,
    trialParams: { mode: "STATIC", trialCourseDeg: 0, trialSpeedKn: 4, delayMin: 2 },
    arpaTargets: threeShips,
    aisTargets: [],
  });
  const dynSlow = computeFar2127TrialManeuver(frozenSt, {
    ownship: frozenOwn,
    trialParams: { mode: "DYNAMIC", trialCourseDeg: 0, trialSpeedKn: 4, delayMin: 2, turnRateDegPerSec: 1.0, accelKnPerSec: 0.05 },
    arpaTargets: threeShips,
    aisTargets: [],
  });
  approxEqual(dynSlow.settleTimeMin, 5.333, 0.005, "deceleration settleTimeMin");
  approxEqual(staticSlow.targets[0].trialCpaNm, 2.206, 0.005, "STATIC slow TITAN CPA");
  approxEqual(dynSlow.targets[0].trialCpaNm, 1.928, 0.005, "DYNAMIC slow TITAN CPA");
  approxEqual(staticSlow.targets[2].trialCpaNm, 4.975, 0.005, "STATIC slow CORAL CPA");
  approxEqual(dynSlow.targets[2].trialCpaNm, 4.891, 0.005, "DYNAMIC slow CORAL CPA");
  approxEqual(dynSlow.targets[2].trialTcpaMin, 4.417, 0.02, "DYNAMIC slow CORAL mid-decel TCPA");
  assert.equal(dynSlow.targets[2].cpaPhase, "DURING_MANEUVER");

  // 5. Convergence: fast turn/accel rates in DYNAMIC converge smoothly to STATIC
  const dynFast = computeFar2127TrialManeuver(frozenSt, {
    ownship: frozenOwn,
    trialParams: { mode: "DYNAMIC", trialCourseDeg: 45, trialSpeedKn: 14, delayMin: 2, turnRateDegPerSec: 20.0, accelKnPerSec: 5.0 },
    arpaTargets: threeShips,
    aisTargets: [],
  });
  approxEqual(dynFast.targets[0].trialCpaNm, static45.targets[0].trialCpaNm, 0.01, "DYNAMIC->STATIC convergence");

  // 6. Evaluates BOTH TT and unfused AIS targets from state without mutating state or ownship
  const mixedRes = computeFar2127TrialManeuver(frozenSt, {
    trialParams: { mode: "STATIC", trialCourseDeg: 0, trialSpeedKn: 14, delayMin: 0 },
  });
  assert.equal(mixedRes.targets.some((t) => t.kind === "TT"), true);
  assert.equal(mixedRes.targets.some((t) => t.kind === "AIS"), true);
  assert.equal(fingerprint(frozenSt), fpStBefore);
  assert.equal(fingerprint(frozenOwn), fpOwnBefore);
});

/* ========================================================================== *
 * Group 10: 1000-AIS Display (E06), Filters, States, Scaled Outlines & NO CPA/TCPA FOR AIS
 * ========================================================================== */

test("Group 10: 1000-AIS cap (stress1000Ais), OFF/ALL/FILT/ACT_ONLY, states, scaled outlines, aisFeedFault & NO CPA/TCPA FOR AIS", () => {
  const scenario = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  const { worldState, maritimeBus } = makeWorldAndBus(scenario);

  // 1. Scenario metadata filtering: FISHING VESSEL 79 & BACH HO PLATFORM REF (aisEnabled: false) excluded; SY PHANTOM AIS included!
  let st = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    worldState,
    maritimeBus,
    scenario,
    radarState: { rangeNm: 1.5, speedSource: "GPS", cpaLimitNm: 1.0, tcpaLimitMin: 20 },
    simTick: 1,
  });
  assert.equal(st.ais.targets.some((a) => a.mmsi === "574031005"), false, "Radar-only FISHING VESSEL 79 must be excluded from AIS");
  assert.equal(st.ais.targets.some((a) => a.mmsi === "574031004"), false, "Fixed rig must be excluded from AIS");
  const phantom = st.ais.targets.find((a) => a.mmsi === "574031006");
  const titanAis = st.ais.targets.find((a) => a.mmsi === "574031001");
  assert.equal(Boolean(phantom), true);
  assert.equal(phantom.aisClass, "B");
  assert.equal(phantom.destination, "NHA TRANG");
  assert.equal(titanAis.aisClass, "A");
  assert.equal(titanAis.imo, "9423001");
  assert.equal(titanAis.destination, "SINGAPORE");
  assert.equal(titanAis.draughtM, 11.5);
  assert.equal(titanAis.aisState, "DANGEROUS");
  assert.equal(st.alarms.queue.some((a) => a.id === "aisCpaDanger"), true);

  // 2. Manual activate/sleep/select & ACT_ONLY / FILT / OFF modes
  st = setFar2127AisTargetState(st, "574031006", "activate");
  assert.equal(st.ais.targets.find((a) => a.mmsi === "574031006").aisState, "ACTIVATED");
  st = setFar2127AisTargetState(st, "574031006", "select");
  assert.equal(st.ais.targets.find((a) => a.mmsi === "574031006").aisState, "SELECTED");
  st = setFar2127AisTargetState(st, "574031006", "sleep");
  assert.equal(st.ais.targets.find((a) => a.mmsi === "574031006").aisState, "SLEEPING");

  // FILT mode: Class B only (dangerous Class A still bypasses filter!)
  const stFilt = stepFar2127ArpaAis(st, {
    worldState,
    maritimeBus,
    scenario,
    radarState: {
      aisDisplayMode: "FILT",
      aisFilterRangeNm: 20,
      aisFilterClasses: ["B"],
      speedSource: "GPS",
      cpaLimitNm: 1.0,
      tcpaLimitMin: 20,
    },
    simTick: 2,
  });
  assert.equal(stFilt.ais.targets.some((a) => a.mmsi === "574031006"), true);
  assert.equal(stFilt.ais.targets.some((a) => a.mmsi === "574031007"), false, "Non-dangerous Class A filtered out");
  assert.equal(stFilt.ais.targets.some((a) => a.mmsi === "574031001"), true, "Dangerous Class A bypasses FILT");

  // OFF mode hides AIS targets
  const stOff = stepFar2127ArpaAis(st, { worldState, maritimeBus, scenario, radarState: { aisDisplayMode: "OFF" }, simTick: 3 });
  assert.equal(stOff.ais.targets.length, 0);

  // 3. Scaled outline eligibility (rangeNm <= 1.5 NM & inside rangeNm)
  const nearPos = placeAt(11.2, 109.5, 45, 1.0);
  const nearWorld = {
    simTick: 1,
    ownship: worldState.ownship,
    targets: [{ mmsi: "700000001", name: "CLOSE SHIP", lat: nearPos.lat, lon: nearPos.lon, sogKn: 8, cogDeg: 90, lengthM: 180, beamM: 28, rcsSqm: 2000 }],
  };
  const stScaled15 = stepFar2127ArpaAis(initialFar2127ArpaAisState(), { worldState: nearWorld, radarState: { rangeNm: 1.5, speedSource: "GPS" }, simTick: 1 });
  assert.equal(stScaled15.ais.targets[0].scaledOutline, true);
  const stScaled3 = stepFar2127ArpaAis(initialFar2127ArpaAisState(), { worldState: nearWorld, radarState: { rangeNm: 3.0, speedSource: "GPS" }, simTick: 2 });
  assert.equal(stScaled3.ais.targets[0].scaledOutline, false);

  // 4. "NO CPA/TCPA FOR AIS" when aisCpaAlarmOn === OFF OR GPS/HDG fault
  const stNoCpaOff = stepFar2127ArpaAis(st, {
    worldState,
    maritimeBus,
    scenario,
    radarState: { aisCpaAlarmOn: "OFF", speedSource: "GPS", cpaLimitNm: 1.0, tcpaLimitMin: 20 },
    simTick: 4,
  });
  assert.equal(stNoCpaOff.ais.noCpaTcpaWarning, true);
  assert.equal(stNoCpaOff.ais.cpaAlarmCue, "NO CPA/TCPA FOR AIS");
  assert.equal(stNoCpaOff.alarms.queue.some((a) => a.id === "aisCpaDanger"), false);

  const stGpsFault = stepFar2127ArpaAis(st, {
    worldState,
    maritimeBus,
    scenario,
    radarState: { aisCpaAlarmOn: "ON", speedSource: "GPS" },
    fixtures: { gpsSensorFault: true },
    simTick: 5,
  });
  assert.equal(stGpsFault.ais.noCpaTcpaWarning, true);
  assert.equal(stGpsFault.ais.cpaAlarmCue, "NO CPA/TCPA FOR AIS");
  assert.equal(stGpsFault.ais.targets[0].cpaNm, null);
  assert.equal(stGpsFault.ais.targets[0].rangeNm, null);
  assert.equal(stGpsFault.alarms.queue.some((a) => a.id === "gpsFault"), true);

  // 5. aisFeedFault suppresses AIS, raises aisFault, leaves radar TT 100% untouched!
  let ttAndAis = acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), worldState, { mmsi: "574031001", scenario }).state;
  ttAndAis = stepFar2127ArpaAis(ttAndAis, { worldState, maritimeBus, scenario, fixtures: { fastArpaAcq: true }, simTick: 1 });
  ttAndAis = stepFar2127ArpaAis(ttAndAis, { worldState, maritimeBus, scenario, fixtures: { fastArpaAcq: true, aisFeedFault: true }, simTick: 2 });
  assert.equal(ttAndAis.ais.feedActive, false);
  assert.equal(ttAndAis.ais.targets.length, 0);
  assert.equal(ttAndAis.alarms.queue.some((a) => a.id === "aisFault"), true);
  assert.equal(ttAndAis.arpaTargets.length, 1);
  assert.equal(ttAndAis.arpaTargets[0].status, "tracking");

  // 6. E06: 1000-AIS cap with deterministic fixtures.stress1000Ais augmentation (even from 7-target bus!)
  let stStress = setFar2127AisTargetState(initialFar2127ArpaAisState(), "574031006", "select");
  stStress = stepFar2127ArpaAis(stStress, {
    worldState,
    maritimeBus,
    scenario,
    radarState: { speedSource: "GPS", aisDisplayMode: "ALL" },
    fixtures: { stress1000Ais: true },
    simTick: 1,
  });
  assert.equal(stStress.ais.totalReceived >= 1020, true);
  assert.equal(stStress.ais.targets.length, 1000);
  assert.equal(stStress.ais.droppedCount, stStress.ais.totalReceived - 1000);
  assert.equal(stStress.ais.targetFull, true);
  assert.equal(stStress.ais.capacityStatus, "TARGET-FULL");
  assert.equal(stStress.alarms.queue.some((a) => a.id === "aisFull"), true);
  // Selected target preserved even under 1000 cap
  assert.equal(stStress.ais.targets.some((a) => a.mmsi === "574031006"), true);
});

/* ========================================================================== *
 * Group 11: TT / AIS Target Association ([FUSION]) & Collision-Preservation Invariant
 * ========================================================================== */

test("Group 11: [FUSION] 1-to-1 gates, priority TT/AIS, instant un-association & mandatory collision preservation", () => {
  const scenario = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  const { worldState, maritimeBus } = makeWorldAndBus(scenario);

  // Acquire PACIFIC TITAN (AIS+Radar), FISHING VESSEL 79 (Radar-only)
  let st = initialFar2127ArpaAisState();
  st = acquireFar2127ArpaTarget(st, worldState, { mmsi: "574031001", scenario }).state;
  st = acquireFar2127ArpaTarget(st, worldState, { mmsi: "574031005", scenario }).state;

  // Step 2 ticks with fusionEnabled: ON, priority: AIS
  st = stepFar2127ArpaAis(st, {
    worldState,
    maritimeBus,
    scenario,
    radarState: { speedSource: "GPS", fusionEnabled: "ON", fusionPriority: "AIS", cpaLimitNm: 1.0, tcpaLimitMin: 20 },
    fixtures: { fastArpaAcq: true },
    simTick: 1,
  });
  st = stepFar2127ArpaAis(st, {
    worldState,
    maritimeBus,
    scenario,
    radarState: { speedSource: "GPS", fusionEnabled: "ON", fusionPriority: "AIS", cpaLimitNm: 1.0, tcpaLimitMin: 20 },
    fixtures: { fastArpaAcq: true },
    simTick: 2,
  });

  // PACIFIC TITAN fused; FISHING VESSEL 79 (radar-only) and SY PHANTOM AIS (AIS-only) stay unfused
  assert.equal(st.fusion.pairs.length, 1);
  assert.equal(st.fusion.pairs[0].targetId, "T01");
  assert.equal(st.fusion.pairs[0].mmsi, "574031001");
  assert.equal(st.fusion.pairs[0].badge, "[FUSION]");
  assert.equal(st.fusion.pairs[0].displaySource, "AIS");
  assert.equal(st.arpaTargets.find((t) => t.targetId === "T01").fused, true);
  assert.equal(st.arpaTargets.find((t) => t.targetId === "T02").fused, false);
  assert.equal(st.ais.targets.find((a) => a.mmsi === "574031006").fused, false);

  // Instant un-association when AIS position diverges outside gate (> 0.2 NM)
  const divergedBus = {
    ...maritimeBus,
    aisTargets: maritimeBus.aisTargets.map((a) => (
      a.mmsi === "574031001" ? { ...a, lat: a.lat + 0.02 } : a // +1.2 NM shift
    )),
  };
  const stDiv = stepFar2127ArpaAis(st, {
    worldState,
    maritimeBus: divergedBus,
    scenario,
    radarState: { speedSource: "GPS", fusionEnabled: "ON", fusionPriority: "AIS" },
    fixtures: { fastArpaAcq: true },
    simTick: 3,
  });
  assert.equal(stDiv.fusion.pairs.length, 0);
  assert.equal(stDiv.arpaTargets.find((t) => t.targetId === "T01").fused, false);
  assert.equal(stDiv.ais.targets.find((a) => a.mmsi === "574031001").fused, false);

  // MANDATORY COLLISION-PRESERVATION INVARIANT:
  // Case A: ONLY TT breaches CPA/TCPA (AIS slightly off course so AIS CPA > limit), fusionPriority = "AIS"
  const own = { lat: 11.0, lon: 109.0, hdgDeg: 0, cogDeg: 0, sogKn: 10, stwKn: 10 };
  const pClose = placeAt(11.0, 109.0, 0, 3.0);
  const wA = {
    simTick: 1,
    ownship: own,
    targets: [{ mmsi: "800000001", name: "ASYM SHIP", lat: pClose.lat, lon: pClose.lon, sogKn: 10, cogDeg: 180, rcsSqm: 1000 }], // TT CPA = 0.0 NM (DANGEROUS)
  };
  const busA = {
    simTick: 1,
    ownship: own,
    aisTargets: [{ mmsi: "800000001", name: "ASYM SHIP", lat: pClose.lat, lon: pClose.lon, sogKn: 10, cogDeg: 192, rcsSqm: 1000 }], // Within 15° gate, AIS CPA ~ 0.31 NM > 0.25 limit!
  };
  let stA = acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), wA, { mmsi: "800000001" }).state;
  for (let tick = 1; tick <= 2; tick++) {
    stA = stepFar2127ArpaAis(stA, {
      worldState: wA,
      maritimeBus: busA,
      radarState: { speedSource: "GPS", fusionEnabled: "ON", fusionPriority: "AIS", cpaLimitNm: 0.25, tcpaLimitMin: 20 },
      fixtures: { fastArpaAcq: true },
      simTick: tick,
    });
  }
  assert.equal(stA.fusion.pairs.length, 1);
  assert.equal(stA.fusion.pairs[0].ttDangerous, true);
  assert.equal(stA.fusion.pairs[0].aisDangerous, false);
  assert.equal(stA.fusion.pairs[0].dangerous, true, "Collision MUST be preserved when TT dangerous under AIS priority");
  assert.equal(stA.alarms.queue.some((a) => a.category === "COLLISION"), true);

  // Case B: ONLY AIS breaches CPA/TCPA (TT safe), fusionPriority = "TT"
  const wB = {
    simTick: 1,
    ownship: own,
    targets: [{ mmsi: "800000001", name: "ASYM SHIP", lat: pClose.lat, lon: pClose.lon, sogKn: 10, cogDeg: 192, rcsSqm: 1000 }], // TT CPA ~ 0.31 > 0.25 (SAFE)
  };
  const busB = {
    simTick: 1,
    ownship: own,
    aisTargets: [{ mmsi: "800000001", name: "ASYM SHIP", lat: pClose.lat, lon: pClose.lon, sogKn: 10, cogDeg: 180, rcsSqm: 1000 }], // AIS CPA = 0.0 (DANGEROUS)
  };
  let stB = acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), wB, { mmsi: "800000001" }).state;
  for (let tick = 1; tick <= 2; tick++) {
    stB = stepFar2127ArpaAis(stB, {
      worldState: wB,
      maritimeBus: busB,
      radarState: { speedSource: "GPS", fusionEnabled: "ON", fusionPriority: "TT", cpaLimitNm: 0.25, tcpaLimitMin: 20 },
      fixtures: { fastArpaAcq: true },
      simTick: tick,
    });
  }
  assert.equal(stB.fusion.pairs.length, 1);
  assert.equal(stB.fusion.pairs[0].ttDangerous, false);
  assert.equal(stB.fusion.pairs[0].aisDangerous, true);
  assert.equal(stB.fusion.pairs[0].dangerous, true, "Collision MUST be preserved when AIS dangerous under TT priority");
  assert.equal(stB.alarms.queue.some((a) => a.category === "COLLISION"), true);
});

/* ========================================================================== *
 * Group 12: Dual Guard Zones (GUARD 1 & GUARD 2, IN/OUT, Levels 1-4, Wrap)
 * ========================================================================== */

test("Group 12: Dual GUARD 1/2 (IN/OUT, levels 1-4 monotonic sensitivity, 350->10 wrap, shadow/AIS-only exclusion)", () => {
  const own = { lat: 10.0, lon: 106.0, hdgDeg: 0, cogDeg: 0, sogKn: 0, stwKn: 0 };
  const pWeak = placeAt(10.0, 106.0, 358, 2.0); // Inside 350->10 wrap sector
  const pStrong = placeAt(10.0, 106.0, 180, 4.5); // Inside guard2
  const pShadow = placeAt(10.0, 106.0, 2, 2.0);
  const pZeroRcs = placeAt(10.0, 106.0, 0, 2.0);
  const world = {
    simTick: 1,
    ownship: own,
    targets: [
      { mmsi: "910000001", name: "WEAK SKIFF", lat: pWeak.lat, lon: pWeak.lon, sogKn: 0, cogDeg: 0, rcsSqm: 15 },
      { mmsi: "910000002", name: "BIG CARGO", lat: pStrong.lat, lon: pStrong.lon, sogKn: 0, cogDeg: 0, rcsSqm: 1200 },
      { mmsi: "910000003", name: "SHADOW CRAFT", lat: pShadow.lat, lon: pShadow.lon, sogKn: 0, cogDeg: 0, rcsSqm: 1500 },
      { mmsi: "910000004", name: "PHANTOM AIS", lat: pZeroRcs.lat, lon: pZeroRcs.lon, sogKn: 0, cogDeg: 0, rcsSqm: 0, radarVisible: false },
    ],
  };

  // Monotonic level thresholds (1..4) on weak skiff (rcsSqm: 15 -> triggers Level 1 >=5, rejected at Level 2 >=30)
  let gLvl1 = updateFar2127ZoneConfig(initialFar2127ArpaAisState(), "guard1", {
    mode: "IN", innerNm: 1.0, outerNm: 3.0, startBrgDeg: 350, endBrgDeg: 10, level: 1,
  });
  gLvl1 = stepFar2127ArpaAis(gLvl1, { worldState: world, shadowedTargetIds: ["tgt-910000003"], simTick: 1 });
  assert.equal(gLvl1.guard1.triggered, true);
  assert.deepEqual(gLvl1.guard1.insideIds, ["tgt-910000001"]); // Shadowed & zero-RCS excluded!
  assert.equal(gLvl1.alarms.queue.some((a) => a.id === "guard1In"), true);

  let gLvl2 = updateFar2127ZoneConfig(gLvl1, "guard1", { level: 2 });
  gLvl2 = stepFar2127ArpaAis(gLvl2, { worldState: world, shadowedTargetIds: ["tgt-910000003"], simTick: 2 });
  assert.equal(gLvl2.guard1.triggered, false);

  // Also test peakLevel threshold when visibleContacts provided (peakLevel 120 triggers Level 3 >=112, not Level 4 >=168)
  const vis = [{ id: "tgt-910000001", mmsi: "910000001", rangeNm: 2.0, bearingDeg: 358, peakLevel: 120, secondTrace: false }];
  let gVis3 = updateFar2127ZoneConfig(initialFar2127ArpaAisState(), "guard1", {
    mode: "IN", innerNm: 1.0, outerNm: 3.0, startBrgDeg: 350, endBrgDeg: 10, level: 3,
  });
  gVis3 = stepFar2127ArpaAis(gVis3, { worldState: world, visibleContacts: vis, radarState: { rangeNm: 6 }, simTick: 1 });
  assert.equal(gVis3.guard1.triggered, true);
  let gVis4 = updateFar2127ZoneConfig(gVis3, "guard1", { level: 4 });
  gVis4 = stepFar2127ArpaAis(gVis4, { worldState: world, visibleContacts: vis, radarState: { rangeNm: 6 }, simTick: 2 });
  assert.equal(gVis4.guard1.triggered, false);

  // GUARD 2 OUT mode: arm with BIG CARGO inside -> exits -> triggers guard2Out -> re-enters -> clears!
  let gOut = updateFar2127ZoneConfig(initialFar2127ArpaAisState(), "guard2", {
    mode: "OUT", innerNm: 3.5, outerNm: 5.5, startBrgDeg: 0, endBrgDeg: 360, fullCircle: true, level: 4,
  });
  gOut = stepFar2127ArpaAis(gOut, { worldState: world, simTick: 1 });
  assert.equal(gOut.guard2.armed, true);
  assert.equal(gOut.guard2.triggered, false);
  assert.deepEqual(gOut.guard2.capturedIds, ["tgt-910000002"]);

  // Move BIG CARGO outside 5.5 NM (to 7.0 NM) -> triggers guard2Out!
  const pOutside = placeAt(10.0, 106.0, 180, 7.0);
  const worldExit = {
    ...world,
    simTick: 2,
    targets: world.targets.map((t) => (t.mmsi === "910000002" ? { ...t, lat: pOutside.lat, lon: pOutside.lon } : t)),
  };
  gOut = stepFar2127ArpaAis(gOut, { worldState: worldExit, simTick: 2 });
  assert.equal(gOut.guard2.triggered, true);
  assert.deepEqual(gOut.guard2.departedIds, ["tgt-910000002"]);
  assert.equal(gOut.alarms.queue.some((a) => a.id === "guard2Out"), true);

  // Re-enter -> clears guard2Out cleanly!
  gOut = stepFar2127ArpaAis(gOut, { worldState: world, simTick: 3 });
  assert.equal(gOut.guard2.triggered, false);
  assert.deepEqual(gOut.guard2.departedIds, []);
  assert.equal(gOut.alarms.queue.some((a) => a.id === "guard2Out"), false);
});

/* ========================================================================== *
 * Group 13: Watch Alarm (0:00 Red Freeze, E13) & Anchor Watch (NM/m & Antimeridian)
 * ========================================================================== */

test("Group 13: Watch Alarm 0:00 red freeze + reset/ACK (E13) & Anchor Watch drift (NM/m & antimeridian)", () => {
  const own = { lat: 10.0, lon: 106.0, hdgDeg: 0, cogDeg: 0, sogKn: 0, stwKn: 0 };
  const world = { simTick: 0, ownship: own, targets: [] };

  // Verify all valid intervals (6, 10, 12, 15, 20m)
  for (const m of FAR2127_WATCH_INTERVALS_MIN) {
    const w = configureFar2127WatchAlarm(initialFar2127ArpaAisState(), { intervalMin: m });
    assert.equal(w.watchAlarm.intervalMin, m);
    assert.equal(w.watchAlarm.enabled, m > 0);
    assert.equal(w.watchAlarm.remainingSec, m * 60);
  }

  // fastWatchTimer: 10-tick countdown -> freezes permanently at 0:00 red!
  let st = configureFar2127WatchAlarm(initialFar2127ArpaAisState(), { intervalMin: "6m", fixtures: { fastWatchTimer: true } });
  assert.equal(st.watchAlarm.remainingSec, 10);
  for (let tick = 1; tick <= 9; tick++) {
    st = stepFar2127ArpaAis(st, { worldState: world, fixtures: { fastWatchTimer: true }, simTick: tick });
    assert.equal(st.watchAlarm.expired, false);
    assert.equal(st.watchAlarm.color, "normal");
  }
  assert.equal(st.watchAlarm.remainingSec, 1);

  // Tick 10 hits 0:00 -> red freeze
  st = stepFar2127ArpaAis(st, { worldState: world, fixtures: { fastWatchTimer: true }, simTick: 10 });
  assert.equal(st.watchAlarm.remainingSec, 0);
  assert.equal(st.watchAlarm.expired, true);
  assert.equal(st.watchAlarm.color, "red");
  assert.equal(st.watchAlarm.frozen, true);
  assert.equal(st.watchAlarm.displayFrozen, true);
  assert.equal(st.alarms.queue.some((a) => a.id === "watchFreeze"), true);

  // Subsequent ticks remain permanently frozen at 0:00 red!
  st = stepFar2127ArpaAis(st, { worldState: world, fixtures: { fastWatchTimer: true }, simTick: 15 });
  assert.equal(st.watchAlarm.remainingSec, 0);
  assert.equal(st.watchAlarm.expired, true);
  assert.equal(st.watchAlarm.color, "red");

  // E13: ALARM ACK unfreezes and resets Watch timer cleanly
  const ackWatch = acknowledgeFar2127Alarm(st, "TOP", { fixtures: { fastWatchTimer: true } });
  assert.equal(ackWatch.ok, true);
  assert.equal(ackWatch.state.watchAlarm.expired, false);
  assert.equal(ackWatch.state.watchAlarm.frozen, false);
  assert.equal(ackWatch.state.watchAlarm.color, "normal");
  assert.equal(ackWatch.state.watchAlarm.remainingSec, 10);
  assert.equal(ackWatch.state.alarms.queue.some((a) => a.id === "watchFreeze"), false);

  // Explicit resetFar2127WatchAlarm also unfreezes cleanly
  const resetSt = resetFar2127WatchAlarm(st, { fixtures: { fastWatchTimer: true } });
  assert.equal(resetSt.watchAlarm.expired, false);
  assert.equal(resetSt.watchAlarm.remainingSec, 10);

  // Anchor Watch: NM & m conversion (1852 m/NM) + antimeridian wrap (±179.999°)
  const antiOwn0 = { lat: 0.0, lon: 179.999, hdgDeg: 90, cogDeg: 90, sogKn: 0, stwKn: 0 };
  let aw = configureFar2127AnchorWatch(initialFar2127ArpaAisState(), {
    enabled: true,
    radiusM: 370.4, // exact 0.2 NM
    ownship: antiOwn0,
  });
  approxEqual(aw.anchorWatch.radiusNm, 0.2, 0.0005, "anchor radiusNm");
  approxEqual(aw.anchorWatch.radiusM, 370.4, 0.1, "anchor radiusM");

  // Drift slightly across antimeridian (+0.002° = 0.12 NM <= 0.2 NM -> safe!)
  const antiOwnSafe = { ...antiOwn0, lon: -179.999 };
  aw = stepFar2127ArpaAis(aw, { worldState: { simTick: 1, ownship: antiOwnSafe, targets: [] }, simTick: 1 });
  approxEqual(aw.anchorWatch.driftNm, 0.12, 0.005, "antimeridian safe drift");
  assert.equal(aw.anchorWatch.dragging, false);

  // Drift further across antimeridian (+0.005° = 0.30 NM > 0.2 NM -> DRAGGING!)
  const antiOwnDrag = { ...antiOwn0, lon: -179.996 };
  aw = stepFar2127ArpaAis(aw, { worldState: { simTick: 2, ownship: antiOwnDrag, targets: [] }, simTick: 2 });
  approxEqual(aw.anchorWatch.driftNm, 0.3, 0.005, "antimeridian drag driftNm");
  approxEqual(aw.anchorWatch.driftM, 555.6, 5.0, "antimeridian drag driftM");
  assert.equal(aw.anchorWatch.dragging, true);
  assert.equal(aw.alarms.queue.some((a) => a.id === "anchorWatch"), true);
});

/* ========================================================================== *
 * Group 14: 7-Key Target List Sort, 7-Tier Alarm Queue & EN/VI i18n Alignment
 * ========================================================================== */

test("Group 14: All 7 Target List sort keys, 7-tier priority alarm ordering, single-top ACK, re-trigger & EN/VI alarm localization", () => {
  const sample = deepFreeze([
    { targetId: "T01", name: "ZETA", cpaNm: 0.8, tcpaMin: 10, bcrNm: -0.5, bctMin: 8, rangeNm: 4.0, sogKn: 12 },
    { targetId: "T02", name: "ALPHA", cpaNm: 0.3, tcpaMin: 15, bcrNm: 0.4, bctMin: 12, rangeNm: 6.0, sogKn: 18 },
    { targetId: "T03", name: "BETA", cpaNm: 0.2, tcpaMin: -5, bcrNm: 1.2, bctMin: -3, rangeNm: 2.0, sogKn: 8 },
    { targetId: "T04", name: "", cpaNm: null, tcpaMin: null, bcrNm: null, bctMin: null, rangeNm: 1.5, sogKn: null },
    { targetId: "T05", name: "GAMMA", cpaNm: 0.3, tcpaMin: 8, bcrNm: 0.1, bctMin: 5, rangeNm: 5.0, sogKn: 18 },
  ]);
  const fpBefore = fingerprint(sample);

  assert.deepEqual(sortFar2127TargetList(sample, "CPA").map((t) => t.targetId), ["T05", "T02", "T01", "T03", "T04"]);
  assert.deepEqual(sortFar2127TargetList(sample, "TCPA").map((t) => t.targetId), ["T05", "T01", "T02", "T03", "T04"]);
  assert.deepEqual(sortFar2127TargetList(sample, "BCR").map((t) => t.targetId), ["T05", "T02", "T01", "T03", "T04"]);
  assert.deepEqual(sortFar2127TargetList(sample, "BCT").map((t) => t.targetId), ["T05", "T01", "T02", "T03", "T04"]);
  assert.deepEqual(sortFar2127TargetList(sample, "RANGE").map((t) => t.targetId), ["T04", "T03", "T01", "T05", "T02"]);
  assert.deepEqual(sortFar2127TargetList(sample, "SPEED").map((t) => t.targetId), ["T05", "T02", "T01", "T03", "T04"]);
  assert.deepEqual(sortFar2127TargetList(sample, "NAME").map((t) => t.targetId), ["T02", "T03", "T05", "T01", "T04"]);
  // Invalid sortBy falls back fail-closed to CPA
  assert.deepEqual(sortFar2127TargetList(sample, "BOGUS").map((t) => t.targetId), ["T05", "T02", "T01", "T03", "T04"]);
  // Input array strictly unmutated
  assert.equal(fingerprint(sample), fpBefore);

  // Verify ALL 7 alarm priority tiers simultaneously + TOP single ACK + new-entity re-trigger
  const own = { lat: 10.0, lon: 106.0, hdgDeg: 0, cogDeg: 0, sogKn: 10, stwKn: 10 };
  const pDanger = placeAt(10.0, 106.0, 0, 2.5);
  const pGuard = placeAt(10.0, 106.0, 90, 2.0);
  const world = {
    simTick: 1,
    ownship: own,
    targets: [
      { mmsi: "920000001", name: "DANGER 1", lat: pDanger.lat, lon: pDanger.lon, sogKn: 10, cogDeg: 180, rcsSqm: 1000 },
      { mmsi: "920000002", name: "GUARD INTRUDER", lat: pGuard.lat, lon: pGuard.lon, sogKn: 0, cogDeg: 0, rcsSqm: 1000 },
      { mmsi: "920000003", name: "WILL LOSE", lat: pGuard.lat, lon: pGuard.lon, sogKn: 0, cogDeg: 0, rcsSqm: 1000 },
    ],
  };

  let st = initialFar2127ArpaAisState();
  st = acquireFar2127ArpaTarget(st, world, { mmsi: "920000001" }).state;
  st = acquireFar2127ArpaTarget(st, world, { mmsi: "920000003" }).state;
  st = updateFar2127ZoneConfig(st, "guard1", { mode: "IN", innerNm: 1.0, outerNm: 3.0, startBrgDeg: 80, endBrgDeg: 100, level: 1 });
  st = configureFar2127WatchAlarm(st, { intervalMin: 6, fixtures: { fastWatchTimer: true } });
  st = configureFar2127AnchorWatch(st, { enabled: true, radiusNm: 0.1, dropLat: 10.01, dropLon: 106.0 });

  for (let tick = 1; tick <= 10; tick++) {
    st = stepFar2127ArpaAis(st, {
      worldState: world,
      radarState: { speedSource: "GPS", cpaLimitNm: 1.0, tcpaLimitMin: 20 },
      shadowedTargetIds: tick >= 9 ? ["tgt-920000003"] : [],
      fixtures: { fastArpaAcq: true, fastWatchTimer: true, pmDegraded: true, stress1000Ais: true },
      simTick: tick,
    });
  }

  // Verify strict priority ordering: COLLISION(1) > GUARD(2) > LOST(3) > TARGET_FULL(4) > SENSOR(5) > ANCHOR(6) > WATCH(7)
  const prios = st.alarms.queue.map((a) => a.priority);
  for (let i = 1; i < prios.length; i++) {
    assert.equal(prios[i] >= prios[i - 1], true, `Alarm queue must be sorted by priority: ${prios}`);
  }
  assert.equal(st.alarms.queue[0].category, "COLLISION");
  assert.equal(st.alarms.queue.some((a) => a.category === "GUARD"), true);
  assert.equal(st.alarms.queue.some((a) => a.category === "LOST"), true);
  assert.equal(st.alarms.queue.some((a) => a.category === "TARGET_FULL"), true);
  assert.equal(st.alarms.queue.some((a) => a.category === "SENSOR"), true);
  assert.equal(st.alarms.queue.some((a) => a.category === "ANCHOR"), true);
  assert.equal(st.alarms.queue.some((a) => a.category === "WATCH"), true);

  // Single "TOP" ACK acknowledges ONLY the highest-priority unacked alarm and keeps it visually active
  const beforeUnacked = st.alarms.unackedCount;
  const ackTop = acknowledgeFar2127Alarm(st, "TOP");
  assert.equal(ackTop.acknowledgedIds.length, 1);
  assert.equal(ackTop.state.alarms.unackedCount, beforeUnacked - 1);
  assert.equal(ackTop.state.alarms.queue[0].acked, true);
  assert.equal(ackTop.state.alarms.queue[0].visualActive, true);
  assert.equal(ackTop.state.alarms.buzzerActive, true);

  // Entity-signature re-trigger: a BRAND-NEW dangerous TT target un-acks cpaDanger!
  const pDanger2 = placeAt(10.0, 106.0, 0, 2.2);
  const world2 = {
    ...world,
    simTick: 11,
    targets: [
      ...world.targets,
      { mmsi: "920000004", name: "DANGER 2", lat: pDanger2.lat, lon: pDanger2.lon, sogKn: 10, cogDeg: 180, rcsSqm: 1000 },
    ],
  };
  let reSt = acquireFar2127ArpaTarget(ackTop.state, world2, { mmsi: "920000004" }).state;
  reSt = stepFar2127ArpaAis(reSt, { worldState: world2, radarState: { speedSource: "GPS", cpaLimitNm: 1.0, tcpaLimitMin: 20 }, fixtures: { fastArpaAcq: true }, simTick: 11 });
  reSt = stepFar2127ArpaAis(reSt, { worldState: world2, radarState: { speedSource: "GPS", cpaLimitNm: 1.0, tcpaLimitMin: 20 }, fixtures: { fastArpaAcq: true }, simTick: 12 });
  const cpaAl = reSt.alarms.queue.find((a) => a.id === "cpaDanger");
  assert.equal(Boolean(cpaAl), true);
  assert.equal(cpaAl.acked, false, "New dangerous target MUST re-trigger unacked cpaDanger");

  // Verify 100% of all 21 FAR-2127 alarm IDs localize cleanly in BOTH English and Vietnamese via M1 i18n.mjs!
  const allAlarmIds = [
    "cpaDanger", "aisCpaDanger", "guard1In", "guard1Out", "guard2In", "guard2Out",
    "ttLost", "ttFullMan", "ttFullAuto", "aisFull", "watchFreeze", "anchorWatch",
    "hdgFault", "spdFault", "gpsFault", "aisFault", "triggerFault", "videoFault",
    "azimuthFault", "headlineFault", "pmDegraded",
  ];
  for (const id of allAlarmIds) {
    const en = localizeFar2127Alarm(id, "en");
    const vi = localizeFar2127Alarm(id, "vi");
    assert.equal(typeof en === "string" && en.length > 0 && !en.startsWith("alarm."), true, `EN alarm i18n missing for ${id}: ${en}`);
    assert.equal(typeof vi === "string" && vi.length > 0 && !vi.startsWith("alarm."), true, `VI alarm i18n missing for ${id}: ${vi}`);
    assert.notEqual(en, vi, `EN and VI strings should be localized distinctly for ${id}`);
  }
});

/* ========================================================================== *
 * Group 15: Full IEC 61162-1 $RA* NMEA Output Suite ($RAOSD/RSD/TTM/TTD/ALR)
 * ========================================================================== */

test("Group 15: Full $RA* NMEA suite (OSD/RSD/TTM/TTD/ALR), T100->00, diacritics, injection defense & fault blanking", () => {
  // 1. Field sanitizer defense against Vietnamese diacritics & NMEA injection
  assert.equal(sanitizeFar2127NmeaField("Tàu Đánh Cá 01", 20), "Tau Danh Ca 01");
  assert.equal(sanitizeFar2127NmeaField("EVIL$*,!\\^~\r\nSHIP", 20), "EVILSHIP");
  assert.equal(sanitizeFar2127NmeaField({ [Symbol.toPrimitive]() { throw new Error("boom"); } }, 20), "");

  const ownship = { lat: 11.2, lon: 109.5, hdgDeg: 358.0, cogDeg: 0.0, sogKn: 14.0, stwKn: 13.5 };
  const radarState = {
    rangeNm: 12,
    rangeUnit: "NM",
    presentationMode: "NU",
    speedSource: "GPS",
    setDeg: 15,
    driftKn: 0.8,
    ebl1: { active: true, deg: 45.2, offsetActive: false },
    vrm1: { active: true, nm: 3.25 },
    cursor: { rangeNm: 4.5, bearingDeg: 120.4 },
  };
  const targets = [
    {
      targetNumber: 1,
      targetId: "T01",
      name: "Tàu Đánh Cá $*,!01",
      status: "tracking",
      referenceTarget: true,
      acquisitionType: "A",
      rangeNm: 4.5,
      bearingDeg: 45.0,
      relBearingDeg: 47.0,
      bearingRef: "T",
      courseRef: "T",
      sogKn: 12.5,
      cogDeg: 280.0,
      relSpeedKn: 18.2,
      relCourseDeg: 225.0,
      cpaNm: -0.001, // must NEVER output "-0.0"
      tcpaMin: -0.01,
    },
    {
      targetNumber: 100,
      targetId: "T100",
      name: "MAX TARGET 100",
      status: "lost",
      referenceTarget: false,
      acquisitionType: "M",
      rangeNm: 28.1,
      bearingDeg: 359.9,
      relBearingDeg: 1.9,
      bearingRef: "T",
      courseRef: "T",
      sogKn: null,
      cogDeg: null,
      relSpeedKn: null,
      relCourseDeg: null,
      cpaNm: null,
      tcpaMin: null,
    },
  ];
  const alarms = [
    { id: "cpaDanger", alrId: "001", active: true, acked: false, text: "CPA$*,!RISK", simTick: 3661 },
    { id: "ttLost", alrId: "021", active: true, acked: true, text: "LOST TARGET", simTick: 3661 },
  ];

  const sentences = encodeFar2127NmeaSentences({ ownship, radarState, arpaTargets: targets, alarms, simTick: 3661 });
  assert.equal(sentences.length, 1 + 1 + 2 + 1 + 2); // 1 OSD, 1 RSD, 2 TTM, 1 TTD, 2 ALR

  const osdFields = assertValidNmea(sentences[0], "RAOSD");
  assert.equal(osdFields.length, 10); // formatter + 9 fields
  assert.equal(osdFields[1], "358.0");
  assert.equal(osdFields[2], "A");
  assert.equal(osdFields[3], "0.0");
  assert.equal(osdFields[4], "P");
  assert.equal(osdFields[5], "14.0");

  const rsdFields = assertValidNmea(sentences[1], "RARSD");
  assert.equal(rsdFields.length, 14); // formatter + 13 fields
  assert.equal(rsdFields[3], "3.25");
  assert.equal(rsdFields[4], "45.2");
  assert.equal(rsdFields[12], "N");
  assert.equal(rsdFields[13], "N"); // North-Up

  const ttm1 = assertValidNmea(sentences[2], "RATTM");
  assert.equal(ttm1.length, 16); // formatter + 15 fields
  assert.equal(ttm1[1], "01");
  assert.equal(ttm1[11], "Tau Danh Ca 01");
  assert.equal(ttm1[12], "T");
  assert.equal(ttm1[13], "R");
  assert.equal(ttm1[14], "010101.00");
  assert.equal(ttm1[15], "A");

  const ttm100 = assertValidNmea(sentences[3], "RATTM");
  assert.equal(ttm100[1], "00"); // IEC 61162-1 2-digit wrap for T100
  assert.equal(ttm100[12], "L");
  assert.equal(ttm100[13], "");
  assert.equal(ttm100[15], "M");

  const ttd = assertValidNmea(sentences[4], "RATTD");
  assert.equal(ttd.length, 6); // formatter + 5 fields
  assert.equal(ttd[1], "01");
  assert.equal(ttd[2], "01");
  assert.equal(ttd[4].length, 30); // 2 targets * 15 six-bit chars
  assert.equal(ttd[5], "0");
  assert.equal(sentences[4].length <= 82, true);

  const alr1 = assertValidNmea(sentences[5], "RAALR");
  assert.equal(alr1.length, 6);
  assert.equal(alr1[2], "001");
  assert.equal(alr1[3], "A");
  assert.equal(alr1[4], "V");
  assert.equal(alr1[5], "CPARISK");

  const alr2 = assertValidNmea(sentences[6], "RAALR");
  assert.equal(alr2[2], "021");
  assert.equal(alr2[4], "A");

  // 0 targets -> 0 $RATTD sentences
  assert.deepEqual(encodeFar2127Rattd([], { simTick: 0 }), []);

  // 100 targets -> 34 $RATTD chunks, every single sentence <= 82 chars & valid checksum
  const hundredTts = Array.from({ length: 100 }, (_, i) => ({
    targetNumber: i + 1,
    targetId: `T${String(i + 1).padStart(2, "0")}`,
    status: "tracking",
    rangeNm: 1 + (i % 30),
    bearingDeg: (i * 3.6) % 360,
    sogKn: 10,
    cogDeg: 90,
    cpaNm: 0.5,
    tcpaMin: 12,
  }));
  const ttd100 = encodeFar2127Rattd(hundredTts, { simTick: 100 });
  assert.equal(ttd100.length, 34);
  for (const s of ttd100) {
    assertValidNmea(s, "RATTD");
    assert.equal(s.length <= 82, true, `$RATTD exceeded 82 chars: ${s.length}`);
  }

  // Heading & Speed Sensor Fault Blanking on $RAOSD and $RATTM
  const osdHdgFault = assertValidNmea(encodeFar2127Raosd({
    ownship,
    radarState,
    fixtures: { headingSensorFault: true },
  }), "RAOSD");
  assert.equal(osdHdgFault[1], "");
  assert.equal(osdHdgFault[2], "V");
  assert.equal(osdHdgFault[3], "");
  assert.equal(osdHdgFault[5], "");

  const osdSpdFault = assertValidNmea(encodeFar2127Raosd({
    ownship,
    radarState: { ...radarState, speedSource: "LOG" },
    fixtures: { speedSensorFault: true },
  }), "RAOSD");
  assert.equal(osdSpdFault[1], "358.0");
  assert.equal(osdSpdFault[2], "A");
  assert.equal(osdSpdFault[3], "");
  assert.equal(osdSpdFault[5], "");

  const ttmHdgFault = assertValidNmea(encodeFar2127Rattm(targets[0], {
    radarState,
    fixtures: { headingSensorFault: true },
    simTick: 10,
  }), "RATTM");
  assert.equal(ttmHdgFault[4], "R");
  assert.equal(ttmHdgFault[7], "R");
});

/* ========================================================================== *
 * Group 16: Adversarial Hardening, Prototype Immunity & 100 TT + 1000 AIS Benchmark
 * ========================================================================== */

test("Group 16: Prototype-pollution/corrupt-input immunity & 100 TT + 1000 AIS Node 22 stress benchmark", () => {
  const poisonThrower = { [Symbol.toPrimitive]() { throw new Error("primitive boom"); } };
  const inheritedState = Object.create({
    speedSource: "GPS",
    cpaLimitNm: 99,
    vectorMode: "TRUE",
  });
  const pollutedInput = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"x":2}}');

  // Corrupt world/contacts/state never throw and never leak NaN/-0/undefined
  const corruptWorld = {
    simTick: NaN,
    ownship: { lat: 10.5, lon: 106.75, hdgDeg: -0, cogDeg: 359.9999, sogKn: -0, stwKn: NaN },
    targets: [
      null,
      { mmsi: poisonThrower, lat: 10.6, lon: 106.8, sogKn: 10, cogDeg: 90, rcsSqm: 100 },
      { mmsi: "999000001", name: poisonThrower, lat: NaN, lon: Infinity, sogKn: NaN, cogDeg: undefined, rcsSqm: 100 },
      { mmsi: "999000002", name: "VALID", lat: 10.55, lon: 106.75, sogKn: -0, cogDeg: 359.9999, rcsSqm: 200 },
    ],
  };

  const stPoison = stepFar2127ArpaAis(inheritedState, {
    worldState: corruptWorld,
    maritimeBus: null,
    radarState: pollutedInput,
    shadowedTargetIds: [poisonThrower, null, "tgt-999000001"],
    simTick: 1,
  });
  assert.equal(Object.prototype.polluted, undefined);
  assertJsonCanonical(stPoison, "stPoison");
  assert.match(fingerprint(stPoison), /^f0-fnv1a32-[0-9a-f]{8}$/);
  assert.doesNotThrow(() => snapshotEventData(summarizeFar2127ArpaAisState(stPoison), { freeze: true }));

  // Verify 100 TT + 1000 AIS full stress workload performance & JSON-canonical integrity
  const scen1000 = applyFar2127StressFixture(FAR2127_OPEN_SEA_TRIAL_SCENARIO, "stress1000Ais");
  const { worldState: sw, maritimeBus: sb } = makeWorldAndBus(scen1000);

  let stressSt = updateFar2127ZoneConfig(initialFar2127ArpaAisState(), "az1", {
    enabled: true, innerNm: 0.5, outerNm: 32, startBrgDeg: 0, endBrgDeg: 360, fullCircle: true,
  });
  stressSt = updateFar2127ZoneConfig(stressSt, "guard1", {
    mode: "IN", innerNm: 1.0, outerNm: 8.0, startBrgDeg: 0, endBrgDeg: 360, fullCircle: true, level: 2,
  });
  // Stabilize all 100 TT + populate 1000 AIS + run [FUSION]
  for (let tick = 1; tick <= 3; tick++) {
    stressSt = stepFar2127ArpaAis(stressSt, {
      worldState: sw,
      maritimeBus: sb,
      scenario: scen1000,
      radarState: {
        speedSource: "GPS",
        vectorMode: "TRUE",
        vectorTimeMin: 6,
        pastPosnInterval: "30s",
        pastPosnPoints: 5,
        fusionEnabled: "ON",
        fusionPriority: "TT",
        aisDisplayMode: "ALL",
      },
      fixtures: { fastArpaAcq: true },
      simTick: tick,
    });
  }

  assert.equal(stressSt.arpaTargets.length, 100);
  assert.equal(stressSt.ais.targets.length, 1000);
  assert.equal(stressSt.fusion.pairs.length >= 90, true);
  assertJsonCanonical(stressSt, "stressSt(100TT+1000AIS)");
  assert.match(fingerprint(stressSt), /^f0-fnv1a32-[0-9a-f]{8}$/);
  const compact = summarizeFar2127ArpaAisState(stressSt);
  assertJsonCanonical(compact, "compactSummary");
  assert.doesNotThrow(() => snapshotEventData(compact, { freeze: true }));

  // Benchmark 15 iterations of stepFar2127ArpaAis + DYNAMIC Trial + Sort + NMEA on 100 TT + 1000 AIS
  const iters = 15;
  const t0 = performance.now();
  let curBench = stressSt;
  for (let k = 0; k < iters; k++) {
    curBench = stepFar2127ArpaAis(curBench, {
      worldState: sw,
      maritimeBus: sb,
      scenario: scen1000,
      radarState: { speedSource: "GPS", vectorMode: "TRUE", fusionEnabled: "ON", aisDisplayMode: "ALL" },
      fixtures: { fastArpaAcq: true },
      simTick: 10 + k,
    });
  }
  const stepMs = (performance.now() - t0) / iters;

  const t1 = performance.now();
  let trialOut = null;
  for (let k = 0; k < iters; k++) {
    trialOut = computeFar2127TrialManeuver(curBench, {
      trialParams: { mode: "DYNAMIC", trialCourseDeg: 45, trialSpeedKn: 10, delayMin: 2 },
    });
  }
  const trialMs = (performance.now() - t1) / iters;

  const t2 = performance.now();
  const sorted = sortFar2127TargetList(curBench.ais.targets, "CPA");
  const nmea = encodeFar2127NmeaSentences({
    ownship: sw.ownship,
    radarState: { rangeNm: 12, speedSource: "GPS" },
    arpaTargets: curBench.arpaTargets,
    alarms: curBench.alarms,
    simTick: 20,
  });
  const sortNmeaMs = performance.now() - t2;

  assert.equal(sorted.length, 1000);
  assert.equal(trialOut.targets.length >= 1000, true);
  assert.equal(nmea.length >= 136, true); // 1 OSD + 1 RSD + 100 TTM + 34 TTD + ALR
  // Generous CI budget (< 50 ms step, < 25 ms dynamic trial across 1000 targets)
  assert.equal(stepMs < 50, true, `100 TT + 1000 AIS step too slow: ${stepMs.toFixed(2)} ms`);
  assert.equal(trialMs < 25, true, `1000-target DYNAMIC trial too slow: ${trialMs.toFixed(2)} ms`);
  console.log(
    `[FAR-2127 M2 Stress Benchmark 100 TT + 1000 AIS] step=${stepMs.toFixed(2)}ms/tick, dynamicTrial=${trialMs.toFixed(2)}ms, sort1000+nmea100=${sortNmeaMs.toFixed(2)}ms`
  );
});

/* ========================================================================== *
 * Group 17: Regression — M1 Blind-Sector Parity, Zero-Width Guard, 32.0004 NM & Negative Range BCR
 * ========================================================================== */

test("Group 17 (FIX-1 & FIX-12): M1 blind-sector schema parity (Scenario 4 aft-mast, 135 deg cap, zero-width), 32.0004 NM & negative rangeNm BCR", () => {
  // 1. Scenario 4 aft-mast blind sector ({ startRelDeg: 172, endRelDeg: 188, attenuation: 1.0 })
  const sar = FAR2127_SAR_SART_FAULTS_SCENARIO;
  const sarBase = initialMaritimeWorldState(sar);
  const asternBrg = (sarBase.ownship.hdgDeg + 180) % 360;
  const asternPos = placeAt(sarBase.ownship.lat, sarBase.ownship.lon, asternBrg, 3.0);
  const clearPos = placeAt(sarBase.ownship.lat, sarBase.ownship.lon, (sarBase.ownship.hdgDeg + 90) % 360, 3.0);
  const sarWithAstern = {
    ...sarBase,
    targets: [
      ...sarBase.targets,
      { mmsi: "574099999", name: "ASTERN BLIND", lat: asternPos.lat, lon: asternPos.lon, sogKn: 0, cogDeg: 0, rcsSqm: 500 },
      { mmsi: "574099998", name: "STBD CLEAR", lat: clearPos.lat, lon: clearPos.lon, sogKn: 0, cogDeg: 0, rcsSqm: 500 },
    ],
  };

  // Manual acquisition of target inside Scenario 4 aft-mast blind sector MUST reject with SHADOWED
  const rejAstern = acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), sarWithAstern, {
    mmsi: "574099999",
    scenario: sar,
  });
  assert.equal(rejAstern.ok, false);
  assert.equal(rejAstern.reason, "SHADOWED");

  // Clear starboard target acquires cleanly, while AZ1 and GUARD 1 exclude the aft-mast target
  let stBlind = updateFar2127ZoneConfig(initialFar2127ArpaAisState(), "az1", {
    enabled: true, innerNm: 1.0, outerNm: 5.0, startBrgDeg: 0, endBrgDeg: 360, fullCircle: true,
  });
  stBlind = updateFar2127ZoneConfig(stBlind, "guard1", {
    mode: "IN", innerNm: 1.0, outerNm: 5.0, startBrgDeg: 0, endBrgDeg: 360, fullCircle: true, level: 1,
  });
  stBlind = stepFar2127ArpaAis(stBlind, { worldState: sarWithAstern, scenario: sar, simTick: 1 });
  assert.equal(stBlind.arpaTargets.some((t) => t.mmsi === "574099999"), false, "AZ1 must exclude aft-mast blind target");
  assert.equal(stBlind.arpaTargets.some((t) => t.mmsi === "574099998"), true, "AZ1 must acquire clear starboard target");
  assert.equal(stBlind.guard1.insideIds.includes("tgt-574099999"), false, "GUARD 1 must exclude aft-mast blind target");
  assert.equal(stBlind.guard1.insideIds.includes("tgt-574099998"), true, "GUARD 1 must detect clear starboard target");

  // Disabling blindSector1On reveals the astern target cleanly
  const acqUnblinded = acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), sarWithAstern, {
    mmsi: "574099999",
    scenario: sar,
    radarState: { blindSector1On: false },
  });
  assert.equal(acqUnblinded.ok, true);

  // 2. 135-deg span cap, widthDeg, relative flag, blindSector1/2 & zero-width blind sector immunity
  const own = { lat: 10.0, lon: 107.0, hdgDeg: 30, cogDeg: 30, sogKn: 0, stwKn: 0 };
  const p220 = placeAt(10.0, 107.0, 220, 3.0); // Inside clamped 90..225 true sector
  const p260 = placeAt(10.0, 107.0, 260, 3.0); // Beyond 90 + 135 = 225 -> NOT blinded
  const wCap = {
    simTick: 1,
    ownship: own,
    targets: [
      { mmsi: "970000001", name: "T220", lat: p220.lat, lon: p220.lon, sogKn: 0, cogDeg: 0, rcsSqm: 500 },
      { mmsi: "970000002", name: "T260", lat: p260.lat, lon: p260.lon, sogKn: 0, cogDeg: 0, rcsSqm: 500 },
    ],
  };
  const blindOversize = [{ startDeg: 90, endDeg: 300, relative: false, attenuation: 1.0 }];
  assert.equal(
    acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), wCap, { mmsi: "970000001", radarState: { blindSectors: blindOversize } }).reason,
    "SHADOWED"
  );
  assert.equal(
    acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), wCap, { mmsi: "970000002", radarState: { blindSectors: blindOversize } }).ok,
    true
  );

  // Zero-width blind sector ({ startDeg: 90, endDeg: 90 } or { startRelDeg: 90, endRelDeg: 90 }) NEVER blinds!
  const blindZero = [
    { startDeg: 90, endDeg: 90, relative: false, attenuation: 1.0 },
    { startRelDeg: 180, endRelDeg: 180, attenuation: 1.0 },
  ];
  assert.equal(
    acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), wCap, { mmsi: "970000001", radarState: { blindSectors: blindZero } }).ok,
    true
  );
  // widthDeg & blindSector2 slot support
  const acqWidthBlind = acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), wCap, {
    mmsi: "970000001",
    radarState: { blindSector1: null, blindSector2: { startDeg: 210, widthDeg: 20, relative: false, attenuation: 1.0 }, blindSector1On: false, blindSector2On: true },
  });
  assert.equal(acqWidthBlind.ok, false);
  assert.equal(acqWidthBlind.reason, "SHADOWED");

  // 3. isFar2127BearingInSector zero-width sector guard
  assert.equal(isFar2127BearingInSector(270, 90, 90, false), false);
  assert.equal(isFar2127BearingInSector(90, 90, 90, false), true);
  assert.equal(isFar2127BearingInSector(270, 0, 0), true); // Omitted fullCircle compatibility
  assert.equal(isFar2127BearingInSector(270, 0, 360, false), true);

  // 4. Unrounded 32.0004 NM rejected (> 32.0 NM), 31.999 NM accepted
  const ownEq = { lat: 0.0, lon: 100.0, hdgDeg: 0, cogDeg: 0, sogKn: 0, stwKn: 0 };
  const latOver = 32.0004 / 60; // exact dy = 32.0004 NM (rounds to 32.000 at 3 decimals!)
  const latInside = 31.999 / 60;
  const w32 = {
    simTick: 1,
    ownship: ownEq,
    targets: [
      { mmsi: "970000010", name: "OVER 32.0004", lat: latOver, lon: 100.0, sogKn: 0, cogDeg: 0, rcsSqm: 1000 },
      { mmsi: "970000011", name: "IN 31.999", lat: latInside, lon: 100.0, sogKn: 0, cogDeg: 0, rcsSqm: 1000 },
    ],
  };
  const rej32 = acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), w32, { mmsi: "970000010" });
  assert.equal(rej32.ok, false);
  assert.equal(rej32.reason, "OUT_OF_RANGE");
  const ok31999 = acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), w32, { mmsi: "970000011" });
  assert.equal(ok31999.ok, true);

  // 5. Negative rangeNm guard in computeFar2127BowCrossing
  assert.deepEqual(
    computeFar2127BowCrossing(ownEq, { rangeNm: -5, bearingDeg: 90, cogDeg: 270, sogKn: 10 }),
    { bcrNm: null, bctMin: null }
  );
});

/* ========================================================================== *
 * Group 18: Regression — headingSensorFault, headlineFault, Coasting Recovery & Cursor Acquire
 * ========================================================================== */

test("Group 18 (FIX-2 & FIX-8): headingSensorFault bow AZ1/GUARD1 on hdg 090, AIS blanking, headlineFault AIS BCR/BCT, coasting recovery & cursor skip invisible", () => {
  // 1. Ownship heading 090 (East), dead-ahead target due East (true 090, rel 000, 4 NM)
  const own90 = { lat: 10.0, lon: 106.0, hdgDeg: 90, cogDeg: 90, sogKn: 10, stwKn: 10 };
  const pEast = placeAt(10.0, 106.0, 90, 4.0);
  const wEast = {
    simTick: 1,
    ownship: own90,
    targets: [
      { mmsi: "980000001", name: "BOW SHIP", lat: pEast.lat, lon: pEast.lon, sogKn: 10, cogDeg: 270, rcsSqm: 500 },
    ],
  };
  let st = updateFar2127ZoneConfig(initialFar2127ArpaAisState(), "az1", {
    enabled: true, innerNm: 2, outerNm: 6, startBrgDeg: 350, endBrgDeg: 10, bearingRef: "R",
  });
  st = updateFar2127ZoneConfig(st, "az2", {
    enabled: true, innerNm: 2, outerNm: 6, startBrgDeg: 80, endBrgDeg: 100, bearingRef: "T",
  });
  st = updateFar2127ZoneConfig(st, "guard1", {
    mode: "IN", innerNm: 2, outerNm: 6, startBrgDeg: 350, endBrgDeg: 10, bearingRef: "R", level: 1,
  });
  st = updateFar2127ZoneConfig(st, "guard2", {
    mode: "IN", innerNm: 2, outerNm: 6, startBrgDeg: 80, endBrgDeg: 100, bearingRef: "T", level: 1,
  });

  // Under headingSensorFault, physical bow relative AZ1 & GUARD 1 MUST still work on hdg 090!
  const stFault = stepFar2127ArpaAis(st, {
    worldState: wEast,
    fixtures: { headingSensorFault: true },
    simTick: 1,
  });
  assert.equal(stFault.arpaTargets.length, 1, "Relative AZ1 must acquire dead-ahead ship under headingSensorFault on hdg 090");
  assert.equal(stFault.arpaTargets[0].azZoneId, "AZ1");
  assert.equal(stFault.arpaTargets[0].bearingDeg, null);
  assert.equal(stFault.arpaTargets[0].bearingRef, "R");
  approxEqual(stFault.arpaTargets[0].relBearingDeg, 0, 0.05, "tick-0 relBearingDeg dead ahead");
  assert.equal(stFault.guard1.triggered, true, "Relative GUARD 1 must trigger under headingSensorFault on hdg 090");
  assert.equal(stFault.guard2.triggered, false, "True-referenced GUARD 2 must stay disabled under headingSensorFault");
  // AIS target MUST blank both bearingDeg and relBearingDeg under headingSensorFault (never leak 90 deg!)
  assert.equal(stFault.ais.targets[0].bearingDeg, null);
  assert.equal(stFault.ais.targets[0].relBearingDeg, null);

  // Relative AIS filterSector MUST NOT falsely match using bogus 0 heading under headingSensorFault
  const stAisSecFault = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    worldState: wEast,
    radarState: {
      aisDisplayMode: "FILT",
      aisFilterSector: { enabled: true, startBrgDeg: 80, endBrgDeg: 100, bearingRef: "R", fullCircle: false },
    },
    fixtures: { headingSensorFault: true },
    simTick: 1,
  });
  assert.equal(stAisSecFault.ais.targets.length, 0, "Relative AIS sector must not match true bearing 090 as relative under headingSensorFault");

  // 2. headlineFault consistently blanks bcrNm & bctMin to null on BOTH ARPA TT and AIS!
  const pCross = placeAt(10.0, 106.0, 45, 3.0);
  const wCross = {
    simTick: 1,
    ownship: { lat: 10.0, lon: 106.0, hdgDeg: 0, cogDeg: 0, sogKn: 10, stwKn: 10 },
    targets: [
      { mmsi: "980000002", name: "CROSSING", lat: pCross.lat, lon: pCross.lon, sogKn: 10, cogDeg: 270, rcsSqm: 500 },
    ],
  };
  let hlSt = acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), wCross, { mmsi: "980000002" }).state;
  hlSt = stepFar2127ArpaAis(hlSt, { worldState: wCross, radarState: { speedSource: "GPS" }, fixtures: { fastArpaAcq: true }, simTick: 1 });
  hlSt = stepFar2127ArpaAis(hlSt, { worldState: wCross, radarState: { speedSource: "GPS" }, fixtures: { fastArpaAcq: true }, simTick: 2 });
  assert.notEqual(hlSt.arpaTargets[0].bcrNm, null);
  assert.notEqual(hlSt.ais.targets[0].bcrNm, null);
  const hlFaultSt = stepFar2127ArpaAis(hlSt, {
    worldState: wCross,
    radarState: { speedSource: "GPS" },
    fixtures: { fastArpaAcq: true, headlineFault: true },
    simTick: 3,
  });
  assert.equal(hlFaultSt.arpaTargets[0].bcrNm, null);
  assert.equal(hlFaultSt.arpaTargets[0].bctMin, null);
  assert.equal(hlFaultSt.ais.targets[0].bcrNm, null, "headlineFault must blank AIS bcrNm");
  assert.equal(hlFaultSt.ais.targets[0].bctMin, null, "headlineFault must blank AIS bctMin");

  // 3. Coasting TT recovery after headingSensorFault NEVER fabricates bearingDeg: 0 (due North)!
  const pSouth = placeAt(10.0, 106.0, 180, 4.0);
  const wSouth = {
    simTick: 1,
    ownship: own90, // hdg 090 -> target due South (180) has relBearingDeg = +90
    targets: [
      { mmsi: "980000003", name: "SOUTH SHIP", lat: pSouth.lat, lon: pSouth.lon, sogKn: 0, cogDeg: 0, rcsSqm: 500 },
    ],
  };
  let coastSt = acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), wSouth, { mmsi: "980000003" }).state;
  coastSt = stepFar2127ArpaAis(coastSt, { worldState: wSouth, fixtures: { fastArpaAcq: true }, simTick: 1 });
  coastSt = stepFar2127ArpaAis(coastSt, { worldState: wSouth, fixtures: { fastArpaAcq: true }, simTick: 2 });
  coastSt = stepFar2127ArpaAis(coastSt, { worldState: wSouth, fixtures: { fastArpaAcq: true, headingSensorFault: true }, simTick: 3 });
  assert.equal(coastSt.arpaTargets[0].bearingDeg, null);
  // Clear headingSensorFault while shadowing target (missTicks = 1, coasting in "tracking" status)
  coastSt = stepFar2127ArpaAis(coastSt, {
    worldState: wSouth,
    shadowedTargetIds: ["tgt-980000003"],
    fixtures: { fastArpaAcq: true },
    simTick: 4,
  });
  assert.equal(coastSt.arpaTargets[0].status, "tracking");
  assert.equal(coastSt.arpaTargets[0].missTicks, 1);
  approxEqual(coastSt.arpaTargets[0].bearingDeg, 180.0, 0.05, "Coasting recovery must reconstruct 180 deg, not fabricate 0 deg");

  // 4. Cursor acquisition skips closer invisible AIS-only craft & supports maritimeBus.ownship fallback
  const pAisOnly = placeAt(10.0, 106.0, 0, 3.0);
  const pRadarReal = placeAt(10.0, 106.0, 0, 3.2);
  const wMixed = {
    simTick: 1,
    ownship: { lat: 10.0, lon: 106.0, hdgDeg: 0, cogDeg: 0, sogKn: 0, stwKn: 0 },
    targets: [
      { mmsi: "980000010", name: "INVISIBLE AIS", lat: pAisOnly.lat, lon: pAisOnly.lon, sogKn: 0, cogDeg: 0, rcsSqm: 0, radarVisible: false },
      { mmsi: "980000011", name: "REAL RADAR", lat: pRadarReal.lat, lon: pRadarReal.lon, sogKn: 0, cogDeg: 0, rcsSqm: 500 },
    ],
  };
  const cursorAcq = acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), wMixed, {
    rangeNm: 3.05,
    bearingDeg: 0,
    captureRadiusNm: 1.0,
  });
  assert.equal(cursorAcq.ok, true);
  assert.equal(cursorAcq.target.mmsi, "980000011", "Cursor must skip closer invisible AIS-only target and capture real echo");

  const busOnlyAcq = acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), null, {
    maritimeBus: {
      simTick: 1,
      ownship: { lat: 10.0, lon: 106.0, hdgDeg: 0, cogDeg: 0, sogKn: 0, stwKn: 0 },
      radarContacts: [{ contactId: "tgt-980000020", rangeNm: 4.0, bearingDeg: 45, rcsSqm: 400 }],
    },
    contactId: "tgt-980000020",
  });
  assert.equal(busOnlyAcq.ok, true);
  assert.equal(busOnlyAcq.targetId, "T01");
});

/* ========================================================================== *
 * Group 19: Regression — Un-Fused AIS Restore, 7 Non-Step Sensor Alarm Preservation, Alarm Shrink & 5-REF Cap Race
 * ========================================================================== */

test("Group 19 (FIX-3, FIX-4, FIX-5, FIX-9): cancel unfused AIS restore, 7 non-step helpers preserve SENSOR alarms, alarm entity shrink & 5-REF lost+recover", () => {
  // 1. Asymmetric fused TT-dangerous / AIS-safe pair: cancel("ALL") & single cancel restore AIS cleanly without spurious aisCpaDanger
  const own = { lat: 11.0, lon: 109.0, hdgDeg: 0, cogDeg: 0, sogKn: 10, stwKn: 10 };
  const pClose = placeAt(11.0, 109.0, 0, 3.0);
  const wAsym = {
    simTick: 1,
    ownship: own,
    targets: [{ mmsi: "800000001", name: "ASYM SHIP", lat: pClose.lat, lon: pClose.lon, sogKn: 10, cogDeg: 180, rcsSqm: 1000 }],
  };
  const busAsym = {
    simTick: 1,
    ownship: own,
    aisTargets: [{ mmsi: "800000001", name: "ASYM SHIP", lat: pClose.lat, lon: pClose.lon, sogKn: 10, cogDeg: 192, rcsSqm: 1000 }],
  };
  let fusedSt = acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), wAsym, { mmsi: "800000001" }).state;
  for (let tick = 1; tick <= 2; tick++) {
    fusedSt = stepFar2127ArpaAis(fusedSt, {
      worldState: wAsym,
      maritimeBus: busAsym,
      radarState: { speedSource: "GPS", fusionEnabled: "ON", fusionPriority: "AIS", cpaLimitNm: 0.25, tcpaLimitMin: 20 },
      fixtures: { fastArpaAcq: true, pmDegraded: true },
      simTick: tick,
    });
  }
  assert.equal(fusedSt.ais.targets[0].fused, true);
  assert.equal(fusedSt.ais.targets[0].aisOrigDangerous, false);
  assert.equal(fusedSt.ais.targets[0].dangerous, true);
  assert.equal(fusedSt.ais.targets[0].aisState, "DANGEROUS");
  fusedSt = acknowledgeFar2127Alarm(fusedSt, "pmDegraded").state;

  const cancelAllRes = cancelFar2127ArpaTarget(fusedSt, "ALL");
  assert.equal(cancelAllRes.ok, true);
  assert.equal(cancelAllRes.state.ais.targets[0].fused, false);
  assert.equal(cancelAllRes.state.ais.targets[0].dangerous, false);
  assert.equal(cancelAllRes.state.ais.targets[0].aisState, "SLEEPING");
  assert.equal(cancelAllRes.state.ais.targets[0].vector.visible, false);
  assert.equal(cancelAllRes.state.alarms.queue.some((a) => a.id === "aisCpaDanger"), false, "cancel ALL must NOT raise spurious aisCpaDanger");
  assert.equal(cancelAllRes.state.alarms.queue.some((a) => a.id === "pmDegraded" && a.acked === true), true, "cancel ALL must preserve ACKed pmDegraded");

  const cancelOneRes = cancelFar2127ArpaTarget(fusedSt, "T01");
  assert.equal(cancelOneRes.ok, true);
  assert.equal(cancelOneRes.state.ais.targets[0].fused, false);
  assert.equal(cancelOneRes.state.ais.targets[0].dangerous, false);
  assert.equal(cancelOneRes.state.ais.targets[0].aisState, "SLEEPING");
  assert.equal(cancelOneRes.state.ais.targets[0].vector.visible, false);
  assert.equal(cancelOneRes.state.alarms.queue.some((a) => a.id === "aisCpaDanger"), false);

  // 2. ALL 7 non-step helpers preserve active & ACKed SENSOR alarms with zero spurious re-buzz on next step
  let sensSt = acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), wAsym, { mmsi: "800000001" }).state;
  sensSt = stepFar2127ArpaAis(sensSt, {
    worldState: wAsym,
    fixtures: { headingSensorFault: true, pmDegraded: true },
    simTick: 1,
  });
  sensSt = acknowledgeFar2127Alarm(sensSt, "ALL").state;
  assert.equal(sensSt.alarms.buzzerActive, false);
  assert.equal(sensSt.alarms.queue.length, 2);

  const helperStates = [
    ["cancel(T01)", cancelFar2127ArpaTarget(sensSt, "T01").state],
    ["cancel(ALL)", cancelFar2127ArpaTarget(sensSt, "ALL").state],
    ["configureWatch", configureFar2127WatchAlarm(sensSt, { intervalMin: 6 })],
    ["resetWatch", resetFar2127WatchAlarm(configureFar2127WatchAlarm(sensSt, { intervalMin: 6 }))],
    ["configureAnchor", configureFar2127AnchorWatch(sensSt, { enabled: true, radiusNm: 0.2, ownship: own })],
    ["updateZone(guard1)", updateFar2127ZoneConfig(sensSt, "guard1", { mode: "IN", innerNm: 8, outerNm: 10, level: 2 })],
    ["clearStandby", clearFar2127RuntimeOnStandby(sensSt)],
  ];
  for (const [label, hs] of helperStates) {
    assert.equal(hs.alarms.queue.some((a) => a.id === "hdgFault" && a.acked === true), true, `${label} must preserve ACKed hdgFault`);
    assert.equal(hs.alarms.queue.some((a) => a.id === "pmDegraded" && a.acked === true), true, `${label} must preserve ACKed pmDegraded`);
    assert.equal(hs.alarms.buzzerActive, false, `${label} must keep buzzer quiet`);
    const nextTick = stepFar2127ArpaAis(hs, {
      worldState: wAsym,
      fixtures: { headingSensorFault: true, pmDegraded: true },
      simTick: 2,
    });
    assert.equal(nextTick.alarms.queue.some((a) => a.id === "hdgFault" && a.acked === true), true, `${label} nextTick must keep hdgFault acked`);
    assert.equal(nextTick.alarms.queue.some((a) => a.id === "pmDegraded" && a.acked === true), true, `${label} nextTick must keep pmDegraded acked`);
    assert.equal(nextTick.alarms.buzzerActive, false, `${label} followed by step must NOT spuriously re-buzz ACKed sensor faults`);
  }

  // Also test 101st manual acquire without fixtures preserving active ACKed SENSOR alarm
  const stressScen = applyFar2127StressFixture(FAR2127_OPEN_SEA_TRIAL_SCENARIO, "stress105Targets");
  const { worldState: sw } = makeWorldAndBus(stressScen);
  const elig = stressScen.traffic.filter(
    (t) => t.radarVisible !== false && t.rcsSqm > 0 && computeTargetEncounter(sw.ownship, t).rangeNm <= 32
  );
  let fullSt = initialFar2127ArpaAisState();
  for (let i = 0; i < 100; i++) {
    fullSt = acquireFar2127ArpaTarget(fullSt, sw, { mmsi: elig[i].mmsi, scenario: stressScen }).state;
  }
  fullSt = stepFar2127ArpaAis(fullSt, { worldState: sw, scenario: stressScen, fixtures: { pmDegraded: true }, simTick: 1 });
  fullSt = acknowledgeFar2127Alarm(fullSt, "pmDegraded").state;
  const overNoFix = acquireFar2127ArpaTarget(fullSt, sw, { mmsi: elig[100].mmsi, scenario: stressScen });
  assert.equal(overNoFix.ok, false);
  assert.equal(overNoFix.state.alarms.queue.some((a) => a.id === "pmDegraded" && a.acked === true), true);
  assert.equal(overNoFix.state.alarms.queue.some((a) => a.id === "ttFullMan" && a.acked === false), true);

  // 3. FIX-5: Alarm entity-signature shrink when cleared -> re-entry immediately re-triggers buzzer!
  const pA = placeAt(10.0, 106.0, 0, 3.0);
  const pB = placeAt(10.0, 106.0, 90, 3.0);
  const ownStat = { lat: 10.0, lon: 106.0, hdgDeg: 0, cogDeg: 0, sogKn: 0, stwKn: 0 };
  const makeTwoWorld = (bCog, tick) => ({
    simTick: tick,
    ownship: ownStat,
    targets: [
      { mmsi: "990000001", name: "SHIP A", lat: pA.lat, lon: pA.lon, sogKn: 12, cogDeg: 180, rcsSqm: 500 },
      { mmsi: "990000002", name: "SHIP B", lat: pB.lat, lon: pB.lon, sogKn: 12, cogDeg: bCog, rcsSqm: 500 },
    ],
  });
  let sigSt = initialFar2127ArpaAisState();
  sigSt = acquireFar2127ArpaTarget(sigSt, makeTwoWorld(270, 0), { mmsi: "990000001" }).state;
  sigSt = acquireFar2127ArpaTarget(sigSt, makeTwoWorld(270, 0), { mmsi: "990000002" }).state;
  for (let tick = 1; tick <= 2; tick++) {
    sigSt = stepFar2127ArpaAis(sigSt, {
      worldState: makeTwoWorld(270, tick),
      radarState: { aisDisplayMode: "OFF", cpaLimitNm: 1.0, tcpaLimitMin: 20 },
      fixtures: { fastArpaAcq: true },
      simTick: tick,
    });
  }
  assert.deepEqual(sigSt.alarms.queue.find((a) => a.id === "cpaDanger").entities, ["T01", "T02"]);
  sigSt = acknowledgeFar2127Alarm(sigSt, "cpaDanger").state;
  assert.equal(sigSt.alarms.buzzerActive, false);
  assert.equal(sigSt.alarms.ackedSignatures.cpaDanger, "T01,T02");

  // Tick 3: SHIP B turns away (cog=90, safe) -> acked signature shrinks to "T01"
  sigSt = stepFar2127ArpaAis(sigSt, {
    worldState: makeTwoWorld(90, 3),
    radarState: { aisDisplayMode: "OFF", cpaLimitNm: 1.0, tcpaLimitMin: 20 },
    fixtures: { fastArpaAcq: true },
    simTick: 3,
  });
  assert.equal(sigSt.alarms.buzzerActive, false);
  assert.equal(sigSt.alarms.ackedSignatures.cpaDanger, "T01");

  // Tick 4: SHIP B turns back onto direct collision course (cog=270) -> MUST re-trigger unacked buzzer!
  sigSt = stepFar2127ArpaAis(sigSt, {
    worldState: makeTwoWorld(270, 4),
    radarState: { aisDisplayMode: "OFF", cpaLimitNm: 1.0, tcpaLimitMin: 20 },
    fixtures: { fastArpaAcq: true },
    simTick: 4,
  });
  const cpaRe = sigSt.alarms.queue.find((a) => a.id === "cpaDanger");
  assert.equal(cpaRe.acked, false, "Re-entering entity T02 MUST re-trigger unacked cpaDanger");
  assert.equal(sigSt.alarms.buzzerActive, true);

  // 4. FIX-9: 5-REF cap integrity across Lost+Recover + un-toggling lost REF
  const scen3 = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  const { worldState: w3, maritimeBus: b3 } = makeWorldAndBus(scen3);
  const sixMmsis = ["574031001", "574031002", "574031003", "574031004", "574031005", "574031007"];
  let refSt = initialFar2127ArpaAisState();
  for (const m of sixMmsis) {
    refSt = acquireFar2127ArpaTarget(refSt, w3, { mmsi: m, scenario: scen3 }).state;
  }
  refSt = stepFar2127ArpaAis(refSt, { worldState: w3, maritimeBus: b3, scenario: scen3, fixtures: { fastArpaAcq: true }, simTick: 1 });
  refSt = stepFar2127ArpaAis(refSt, { worldState: w3, maritimeBus: b3, scenario: scen3, fixtures: { fastArpaAcq: true }, simTick: 2 });
  for (let i = 1; i <= 5; i++) {
    refSt = toggleFar2127RefTarget(refSt, `T0${i}`).state;
  }
  // Shadow T01 until lost
  refSt = stepFar2127ArpaAis(refSt, { worldState: w3, maritimeBus: b3, scenario: scen3, shadowedTargetIds: ["tgt-574031001"], fixtures: { fastArpaAcq: true }, simTick: 3 });
  refSt = stepFar2127ArpaAis(refSt, { worldState: w3, maritimeBus: b3, scenario: scen3, shadowedTargetIds: ["tgt-574031001"], fixtures: { fastArpaAcq: true }, simTick: 4 });
  assert.equal(refSt.arpaTargets.find((t) => t.targetId === "T01").status, "lost");

  // Adding T06 while 5 tracks (including lost T01) still carry referenceTarget:true MUST be rejected (REF_FULL)!
  const rejRace = toggleFar2127RefTarget(refSt, "T06");
  assert.equal(rejRace.ok, false);
  assert.equal(rejRace.reason, "REF_FULL");

  // Un-toggling lost REF T01 MUST succeed cleanly, freeing slot for T06!
  const unRefLost = toggleFar2127RefTarget(refSt, "T01");
  assert.equal(unRefLost.ok, true);
  assert.equal(unRefLost.action, "removed");
  assert.equal(unRefLost.state.arpaTargets.find((t) => t.targetId === "T01").referenceTarget, false);

  const add6After = toggleFar2127RefTarget(unRefLost.state, "T06");
  assert.equal(add6After.ok, true);
  assert.equal(add6After.action, "added");
  const recovered = stepFar2127ArpaAis(add6After.state, {
    worldState: w3,
    maritimeBus: b3,
    scenario: scen3,
    shadowedTargetIds: [],
    fixtures: { fastArpaAcq: true },
    simTick: 5,
  });
  assert.equal(recovered.arpaTargets.filter((t) => t.referenceTarget).length, 5);
  assert.equal(recovered.refTargetIds.length, 5);
});

/* ========================================================================== *
 * Group 20: Regression — Trial Maneuver Frame Parity, Fused Safety, Opening Continuity & Extreme Step Cap
 * ========================================================================== */

test("Group 20 (FIX-6): Trial Maneuver SPD:LOG/REF parity, fused TT+AIS safety, opening continuity, raw ID fallback & extreme-duration cap", () => {
  // 1. Velocity frame parity under default SPD:LOG and moving SPD:REF
  const scen3 = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  const { worldState: w3, maritimeBus: b3 } = makeWorldAndBus(scen3);
  let logSt = initialFar2127ArpaAisState();
  logSt = acquireFar2127ArpaTarget(logSt, w3, { mmsi: "574031001", scenario: scen3 }).state;
  logSt = acquireFar2127ArpaTarget(logSt, w3, { mmsi: "574031004", scenario: scen3 }).state; // Stationary rig
  for (let tick = 1; tick <= 2; tick++) {
    logSt = stepFar2127ArpaAis(logSt, {
      worldState: w3,
      maritimeBus: b3,
      scenario: scen3,
      radarState: { speedSource: "LOG", cpaLimitNm: 1.0, tcpaLimitMin: 20 },
      fixtures: { fastArpaAcq: true },
      simTick: tick,
    });
  }
  const zeroLog = computeFar2127TrialManeuver(logSt, {
    ownship: w3.ownship,
    trialParams: { mode: "STATIC", trialCourseDeg: 0, trialSpeedKn: 14, delayMin: 0 },
    aisTargets: [],
  });
  const logT01 = zeroLog.targets.find((t) => t.targetId === "T01");
  approxEqual(logT01.trialCpaNm, logSt.arpaTargets[0].cpaNm, 0.002, "SPD:LOG zero-change Trial CPA parity");
  approxEqual(logT01.trialTcpaMin, logSt.arpaTargets[0].tcpaMin, 0.005, "SPD:LOG zero-change Trial TCPA parity");

  // Moving ship T01 locked as REF -> zero-change Trial MUST still match live CPA/TCPA!
  let movRefSt = toggleFar2127RefTarget(logSt, "T01").state;
  movRefSt = stepFar2127ArpaAis(movRefSt, {
    worldState: w3,
    maritimeBus: b3,
    scenario: scen3,
    radarState: { speedSource: "REF", cpaLimitNm: 1.0, tcpaLimitMin: 20 },
    fixtures: { fastArpaAcq: true },
    simTick: 3,
  });
  const zeroRef = computeFar2127TrialManeuver(movRefSt, {
    ownship: w3.ownship,
    trialParams: { mode: "STATIC", trialCourseDeg: 0, trialSpeedKn: 14, delayMin: 0 },
    aisTargets: [],
  });
  const refT01 = zeroRef.targets.find((t) => t.targetId === "T01");
  const refT02 = zeroRef.targets.find((t) => t.targetId === "T02");
  approxEqual(refT01.trialCpaNm, movRefSt.arpaTargets[0].cpaNm, 0.002, "Moving SPD:REF zero-change T01 CPA parity");
  assert.equal(refT01.trialDangerous, true);
  assert.equal(refT02.trialDangerous, false);

  // 2. Fused TT+AIS safety under BOTH TT and AIS priorities + missing TT velocity fallback
  const own0 = { lat: 10.0, lon: 106.0, hdgDeg: 0, cogDeg: 0, sogKn: 0, stwKn: 0 };
  const pWest = placeAt(10.0, 106.0, 270, 3.0);
  const fusedTtSafe = {
    targetId: "T01",
    mmsi: "880000001",
    name: "FUSED TT",
    status: "tracking",
    fused: true,
    fusedWithMmsi: "880000001",
    lat: pWest.lat,
    lon: pWest.lon,
    sogKn: 10,
    cogDeg: 45, // safe: CPA ~ 2.121 NM
  };
  const fusedAisDanger = {
    mmsi: "880000001",
    name: "FUSED AIS",
    aisState: "DANGEROUS",
    fused: true,
    fusedWithTargetId: "T01",
    lat: pWest.lat,
    lon: pWest.lon,
    sogKn: 10,
    cogDeg: 90, // direct collision: CPA = 0.0 NM
  };
  const stPriAis = { ...initialFar2127ArpaAisState(), fusion: { ...initialFar2127ArpaAisState().fusion, enabled: true, priority: "AIS" } };
  const trPriAis = computeFar2127TrialManeuver(stPriAis, {
    ownship: own0,
    trialParams: { mode: "STATIC", trialCourseDeg: 0, trialSpeedKn: 0, delayMin: 0 },
    arpaTargets: [fusedTtSafe],
    aisTargets: [fusedAisDanger],
    cpaLimitNm: 1.0,
    tcpaLimitMin: 30,
  });
  assert.equal(trPriAis.targets.length, 1);
  assert.equal(trPriAis.targets[0].kind, "AIS");
  assert.equal(trPriAis.targets[0].trialDangerous, true);
  assert.equal(trPriAis.dangerousInTrial, 1);
  approxEqual(trPriAis.targets[0].trialCpaNm, 0.0, 0.005);

  const stPriTt = { ...initialFar2127ArpaAisState(), fusion: { ...initialFar2127ArpaAisState().fusion, enabled: true, priority: "TT" } };
  const trPriTt = computeFar2127TrialManeuver(stPriTt, {
    ownship: own0,
    trialParams: { mode: "STATIC", trialCourseDeg: 0, trialSpeedKn: 0, delayMin: 0 },
    arpaTargets: [fusedTtSafe],
    aisTargets: [fusedAisDanger],
    cpaLimitNm: 1.0,
    tcpaLimitMin: 30,
  });
  assert.equal(trPriTt.targets.length, 1);
  assert.equal(trPriTt.targets[0].kind, "TT");
  assert.equal(trPriTt.targets[0].trialDangerous, true, "Must preserve fused AIS collision danger even under TT priority");
  assert.equal(trPriTt.dangerousInTrial, 1);

  // Fused TT missing velocity falls back to valid fused AIS counterpart (NEVER drops vessel!)
  const fusedTtNoVel = { ...fusedTtSafe, sogKn: null, cogDeg: null };
  const trFallback = computeFar2127TrialManeuver(stPriTt, {
    ownship: own0,
    trialParams: { mode: "STATIC", trialCourseDeg: 0, trialSpeedKn: 0, delayMin: 0 },
    arpaTargets: [fusedTtNoVel],
    aisTargets: [fusedAisDanger],
    cpaLimitNm: 1.0,
    tcpaLimitMin: 30,
  });
  assert.equal(trFallback.targets.length, 1);
  assert.equal(trFallback.targets[0].kind, "AIS");
  assert.equal(trFallback.dangerousInTrial, 1);

  // 3. Opening-target DYNAMIC -> STATIC continuity (no discontinuous jump to 0!)
  const ownOpen = { lat: 10.0, lon: 106.0, hdgDeg: 0, cogDeg: 0, sogKn: 10, stwKn: 10 };
  const pAstern = placeAt(10.0, 106.0, 200, 3.0);
  const openTgt = [{ targetId: "T01", mmsi: "880000010", lat: pAstern.lat, lon: pAstern.lon, sogKn: 10, cogDeg: 180 }];
  const staticOpen = computeFar2127TrialManeuver(initialFar2127ArpaAisState(), {
    ownship: ownOpen,
    trialParams: { mode: "STATIC", trialCourseDeg: 15, trialSpeedKn: 10, delayMin: 0 },
    arpaTargets: openTgt,
    aisTargets: [],
  });
  const dynOpenFast = computeFar2127TrialManeuver(initialFar2127ArpaAisState(), {
    ownship: ownOpen,
    trialParams: { mode: "DYNAMIC", trialCourseDeg: 15, trialSpeedKn: 10, delayMin: 0, turnRateDegPerSec: 20, accelKnPerSec: 5 },
    arpaTargets: openTgt,
    aisTargets: [],
  });
  const dynOpenEps0 = computeFar2127TrialManeuver(initialFar2127ArpaAisState(), {
    ownship: ownOpen,
    trialParams: { mode: "DYNAMIC", trialCourseDeg: 0, trialSpeedKn: 10, delayMin: 0 },
    arpaTargets: openTgt,
    aisTargets: [],
  });
  const dynOpenEps1 = computeFar2127TrialManeuver(initialFar2127ArpaAisState(), {
    ownship: ownOpen,
    trialParams: { mode: "DYNAMIC", trialCourseDeg: 0.001, trialSpeedKn: 10, delayMin: 0 },
    arpaTargets: openTgt,
    aisTargets: [],
  });
  assert.equal(staticOpen.targets[0].trialTcpaMin < -1, true);
  approxEqual(dynOpenFast.targets[0].trialTcpaMin, staticOpen.targets[0].trialTcpaMin, 0.05, "Opening DYNAMIC->STATIC convergence");
  approxEqual(dynOpenEps1.targets[0].trialTcpaMin, dynOpenEps0.targets[0].trialTcpaMin, 0.01, "Opening DYNAMIC eps continuity");

  // 4. Raw world targets lacking targetId fall back cleanly to mmsi / raw-idx and targetId: null
  const rawTrial = computeFar2127TrialManeuver(initialFar2127ArpaAisState(), {
    ownship: own0,
    trialParams: { mode: "STATIC", trialCourseDeg: 0, trialSpeedKn: 0, delayMin: 0 },
    arpaTargets: [
      { mmsi: "880000020", name: "RAW MMSI", lat: pWest.lat, lon: pWest.lon, sogKn: 5, cogDeg: 90 },
      { name: "ANON", lat: pWest.lat, lon: pWest.lon, sogKn: 5, cogDeg: 90 },
    ],
    aisTargets: [],
  });
  assert.equal(rawTrial.targets[0].id, "880000020");
  assert.equal(rawTrial.targets[0].targetId, null);
  assert.equal(rawTrial.targets[1].id, "raw-1");
  assert.equal(rawTrial.targets[1].targetId, null);

  // 5. Extreme-duration DYNAMIC step cap (0 -> 99.9 kn @ 0.005 kn/s = 19,980 s) runs fast & canonical
  const twoHundred = Array.from({ length: 200 }, (_, i) => ({
    mmsi: String(881000000 + i),
    dxNm: 2 + (i % 10),
    dyNm: 1 + (i % 8),
    sogKn: 10,
    cogDeg: (i * 17) % 360,
  }));
  const tStart = performance.now();
  const extremeOut = computeFar2127TrialManeuver(initialFar2127ArpaAisState(), {
    ownship: own0,
    trialParams: { mode: "DYNAMIC", trialCourseDeg: 90, trialSpeedKn: 99.9, delayMin: 0, turnRateDegPerSec: 1, accelKnPerSec: 0.005 },
    arpaTargets: [],
    aisTargets: twoHundred,
  });
  const extremeMs = performance.now() - tStart;
  approxEqual(extremeOut.settleTimeMin, 333.0, 0.01, "Extreme DYNAMIC settle time");
  assert.equal(extremeOut.targets.length, 200);
  assert.equal(extremeMs < 100, true, `Extreme DYNAMIC trial took too long: ${extremeMs.toFixed(2)} ms`);
  assertJsonCanonical(extremeOut, "extremeOut");
});

/* ========================================================================== *
 * Group 21: Regression — Zone fullCircle/360° Clamping, IEC 61162-1 NMEA Edge Cases & Prototype Immunity
 * ========================================================================== */

test("Group 21 (FIX-7, FIX-10, FIX-11): GUARD 2 sector narrowing, fullCircle preservation, 360 wrap, NMEA km/sm/359.96/<=82/faults & prototype/corrupt queue hardening", () => {
  // 1. GUARD 2 sector narrowing via radarState & updateFar2127ZoneConfig fullCircle preservation
  const own0 = { lat: 10.0, lon: 106.0, hdgDeg: 0, cogDeg: 0, sogKn: 0, stwKn: 0 };
  const pSouth = placeAt(10.0, 106.0, 180, 4.0);
  const wSouth = {
    simTick: 1,
    ownship: own0,
    targets: [{ mmsi: "960000001", name: "SOUTH", lat: pSouth.lat, lon: pSouth.lon, sogKn: 0, cogDeg: 0, rcsSqm: 500 }],
  };
  const g2Narrow = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    worldState: wSouth,
    radarState: { guard2Mode: "IN", guard2InnerNm: 2, guard2OuterNm: 6, guard2StartBrg: 350, guard2EndBrg: 10 },
    simTick: 1,
  });
  assert.equal(g2Narrow.guard2.fullCircle, false);
  assert.equal(g2Narrow.guard2.startBrgDeg, 350);
  assert.equal(g2Narrow.guard2.endBrgDeg, 10);
  assert.equal(g2Narrow.guard2.triggered, false, "Narrowed GUARD 2 (350->10) must NOT trigger on target at 180 deg");

  // Unrelated patch on fullCircle zone preserves fullCircle:true and canonical 0..360
  let zSt = updateFar2127ZoneConfig(initialFar2127ArpaAisState(), "az1", { startBrgDeg: 45, endBrgDeg: 135, fullCircle: true });
  assert.equal(zSt.az1.fullCircle, true);
  assert.equal(zSt.az1.startBrgDeg, 0);
  assert.equal(zSt.az1.endBrgDeg, 360);
  zSt = updateFar2127ZoneConfig(zSt, "az1", { enabled: true });
  assert.equal(zSt.az1.fullCircle, true);
  assert.equal(zSt.az1.endBrgDeg, 360);

  let g2Patch = updateFar2127ZoneConfig(initialFar2127ArpaAisState(), "guard2", { mode: "IN", startBrgDeg: 90, fullCircle: true });
  g2Patch = updateFar2127ZoneConfig(g2Patch, "guard2", { level: 3 });
  assert.equal(g2Patch.guard2.fullCircle, true);
  assert.equal(g2Patch.guard2.startBrgDeg, 0);
  assert.equal(g2Patch.guard2.endBrgDeg, 360);

  // 359.9999 deg on non-fullCircle zone & aisFilterSector wraps cleanly to 0 (NEVER 360)
  const zWrap = updateFar2127ZoneConfig(initialFar2127ArpaAisState(), "guard1", {
    startBrgDeg: 10, endBrgDeg: 359.9999, fullCircle: false,
  });
  assert.equal(zWrap.guard1.endBrgDeg, 0);
  const fsWrap = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    worldState: wSouth,
    radarState: { aisFilterSector: { enabled: true, startBrgDeg: 359.9999, endBrgDeg: 359.9999, fullCircle: false } },
    simTick: 1,
  });
  assert.equal(fsWrap.ais.filterSector.startBrgDeg, 0);
  assert.equal(fsWrap.ais.filterSector.endBrgDeg, 0);

  // 2. IEC 61162-1 NMEA: 359.96 -> "0.0" wrap (zero "360.0"), $RATTD % 3600 wrap
  const osdWrap = assertValidNmea(encodeFar2127Raosd({
    ownship: { lat: 10, lon: 106, hdgDeg: 359.96, cogDeg: 359.98, sogKn: 10, stwKn: 10 },
    radarState: { speedSource: "GPS", setDeg: 359.97, driftKn: 1.0 },
  }), "RAOSD");
  assert.equal(osdWrap[1], "0.0");
  assert.equal(osdWrap[3], "0.0");
  assert.equal(osdWrap[7], "0.0");

  const rsdWrap = assertValidNmea(encodeFar2127Rarsd({
    radarState: {
      rangeNm: 6,
      rangeUnit: "NM",
      ebl1: { active: true, deg: 359.96, offsetActive: true, originRangeNm: -5.2, originBearingDeg: 359.96 },
      vrm1: { active: true, nm: 2.0 },
      cursor: { rangeNm: 3.0, bearingDeg: 359.96 },
    },
  }), "RARSD");
  assert.equal(rsdWrap[1], "0.0"); // negative originRangeNm clamped to 0.0
  assert.equal(rsdWrap[2], "0.0");
  assert.equal(rsdWrap[4], "0.0");
  assert.equal(rsdWrap[10], "0.0");

  const ttmWrapSent = encodeFar2127Rattm({
    targetNumber: 42,
    name: "Dao Phu Quoc Very Long Vessel Name Exceeding Limit",
    status: "tracking",
    referenceTarget: true,
    acquisitionType: "A",
    rangeNm: 17.34,
    bearingDeg: 359.96,
    sogKn: 19.7,
    cogDeg: 359.96,
    cpaNm: -3.5, // negative CPA clamped to 0.00
    tcpaMin: -12.4,
  }, { radarState: { speedSource: "GPS", rangeUnit: "NM" }, simTick: 45296 });
  assert.equal(ttmWrapSent.length <= 82, true, `$RATTM must be <= 82 chars, got ${ttmWrapSent.length}: ${ttmWrapSent}`);
  const ttmWrap = assertValidNmea(ttmWrapSent, "RATTM");
  assert.equal(ttmWrap[3], "0.0");
  assert.equal(ttmWrap[6], "0.0");
  assert.equal(ttmWrap[8], "0.00");

  // $RATTD 6-bit decode confirms brgScaled === 0 & cseScaled === 0 (never 3600)
  const ttdWrap = encodeFar2127Rattd([{ targetNumber: 1, bearingDeg: 359.96, cogDeg: 359.96, sogKn: 10, rangeNm: 2, cpaNm: 1, tcpaMin: 5 }], { simTick: 1 });
  const ttdPayload = assertValidNmea(ttdWrap[0], "RATTD")[4];
  let bits = "";
  for (let i = 0; i < ttdPayload.length; i++) {
    const c = ttdPayload.charCodeAt(i);
    const v = c < 88 ? c - 48 : c - 56;
    bits += v.toString(2).padStart(6, "0");
  }
  assert.equal(parseInt(bits.slice(10, 22), 2), 0, "$RATTD brgScaled must wrap 3600 -> 0");
  assert.equal(parseInt(bits.slice(34, 46), 2), 0, "$RATTD cseScaled must wrap 3600 -> 0");

  // 3. km & sm unit conversions in $RARSD & $RATTM + extreme value non-scientific clamping
  const rsdKm = assertValidNmea(encodeFar2127Rarsd({
    radarState: { rangeNm: 6, rangeUnit: "km", vrm1: { active: true, nm: 2.0 }, cursor: { rangeNm: 1.0, bearingDeg: 90 } },
  }), "RARSD");
  assert.equal(rsdKm[3], "3.70"); // 2.0 * 1.852
  assert.equal(rsdKm[9], "1.85"); // 1.0 * 1.852
  assert.equal(rsdKm[11], "11.112"); // 6 * 1.852
  assert.equal(rsdKm[12], "K");

  const ttmSm = assertValidNmea(encodeFar2127Rattm({
    targetNumber: 1, status: "tracking", rangeNm: 10.0, bearingDeg: 45, sogKn: 10.0, cogDeg: 90, cpaNm: 2.0, tcpaMin: 5.0,
  }, { radarState: { speedSource: "GPS", rangeUnit: "sm" }, simTick: 10 }), "RATTM");
  assert.equal(ttmSm[2], "11.51"); // 10 * 1.150779448
  assert.equal(ttmSm[5], "11.5");
  assert.equal(ttmSm[8], "2.30");
  assert.equal(ttmSm[9], "5.0"); // minutes NOT scaled
  assert.equal(ttmSm[10], "S");

  const ttmHuge = encodeFar2127Rattm({ targetNumber: 1, status: "tracking", rangeNm: 1e25, bearingDeg: 0, sogKn: 10, cogDeg: 0, cpaNm: 1e25, tcpaMin: 1e25 });
  assert.equal(ttmHuge.includes("e+"), false, "Must never emit scientific notation in NMEA");
  assertValidNmea(ttmHuge, "RATTM");

  // 4. Fault-blanking consistency: $RAOSD speedSensorFault overrides ownSpeedValid:true; $RATTM GPS+gpsSensorFault -> "R"
  const osdFaultOverride = assertValidNmea(encodeFar2127Raosd({
    ownship: { lat: 10, lon: 106, hdgDeg: 90, cogDeg: 90, sogKn: 12, stwKn: 12 },
    radarState: { speedSource: "LOG", ownSpeedValid: true },
    fixtures: { speedSensorFault: true },
  }), "RAOSD");
  assert.equal(osdFaultOverride[3], "");
  assert.equal(osdFaultOverride[5], "");

  const ttmGpsFault = assertValidNmea(encodeFar2127Rattm({
    targetNumber: 1, status: "tracking", rangeNm: 5, bearingDeg: 90, bearingRef: "T",
    sogKn: 12, cogDeg: 180, courseRef: "T", relSpeedKn: 10, relCourseDeg: 200,
  }, { radarState: { speedSource: "GPS" }, fixtures: { gpsSensorFault: true }, simTick: 5 }), "RATTM");
  assert.equal(ttmGpsFault[4], "T");
  assert.equal(ttmGpsFault[7], "R", "GPS + gpsSensorFault must degrade $RATTM courseRef to R");

  // 5. Prototype-key lookup immunity & corrupt alarms.queue resilience
  const alrProto = assertValidNmea(encodeFar2127Raalr({ id: "toString" }, { simTick: 5 }), "RAALR");
  assert.equal(alrProto[2], "099");
  assert.equal(alrProto[5], "toString");
  const alrCtor = assertValidNmea(encodeFar2127Raalr({ id: "constructor" }, { simTick: 5 }), "RAALR");
  assert.equal(alrCtor[2], "099");

  const corruptAck = acknowledgeFar2127Alarm({
    alarms: { queue: [null, undefined, { id: "__proto__", signature: "x" }, { id: "cpaDanger", signature: "T01" }] },
  }, "ALL");
  assert.equal(corruptAck.ok, true);
  assert.deepEqual(corruptAck.acknowledgedIds, ["cpaDanger"]);
  assert.equal(Object.hasOwn(corruptAck.state.alarms.ackedSignatures, "__proto__"), false);
  assertJsonCanonical(corruptAck.state, "corruptAckState");

  // Inherited prototype property immunity on partial track/AIS inputs (Chal1 D6)
  const inheritedTrack = Object.assign(Object.create({ status: "lost" }), { targetNumber: 1, targetId: "T01" });
  const refToggleInherited = toggleFar2127RefTarget({ arpaTargets: [inheritedTrack] }, "T01");
  assert.equal(refToggleInherited.ok, true);
  assert.equal(refToggleInherited.action, "added");
  const inheritedAis = Object.assign(Object.create({ fused: true }), { mmsi: "574000001", aisState: "SLEEPING", activated: false, dangerous: false });
  const cancelInherited = cancelFar2127ArpaTarget({ arpaTargets: [{ targetNumber: 1, targetId: "T01" }], ais: { targets: [inheritedAis] } }, "ALL");
  assert.equal(cancelInherited.ok, true);
  assert.equal(cancelInherited.state.ais.targets[0].aisState, "SLEEPING");
});

/* ========================================================================== *
 * Group 22: Regression — M3 Ergonomics Polish & Additional AIS/Fusion Coverage
 * ========================================================================== */

test("Group 22 (FIX-13 & Coverage): AIS paused vector toggle, activateAll/sleepAll, ACT_ONLY, sector wrap, LOST AIS, data slot bounds/case, anchorWatch.acked, sort empty targetId & Fusion wrap/competition", () => {
  const scen = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  const { worldState, maritimeBus } = makeWorldAndBus(scen);

  // 1. setFar2127AisTargetState immediately updates vector.visible + activateAll/sleepAll
  let st = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    worldState,
    maritimeBus,
    scenario: scen,
    radarState: { speedSource: "GPS", vectorMode: "TRUE", vectorTimeMin: 6 },
    simTick: 1,
  });
  const sleepingBefore = st.ais.targets.find((a) => a.mmsi === "574031006");
  assert.equal(sleepingBefore.aisState, "SLEEPING");
  assert.equal(sleepingBefore.vector.visible, false);

  st = setFar2127AisTargetState(st, "574031006", "activate");
  const actAfter = st.ais.targets.find((a) => a.mmsi === "574031006");
  assert.equal(actAfter.aisState, "ACTIVATED");
  assert.equal(actAfter.vector.visible, true, "Activating AIS target must immediately make vector visible");
  assert.equal(actAfter.vector.lengthNm > 0, true);

  st = setFar2127AisTargetState(st, "574031006", "sleep");
  assert.equal(st.ais.targets.find((a) => a.mmsi === "574031006").vector.visible, false);

  st = setFar2127AisTargetState(st, null, "activateAll");
  assert.equal(st.ais.targets.every((a) => a.activated && a.vector.visible), true);
  // ACT_ONLY shows only activated/selected/dangerous targets
  st = setFar2127AisTargetState(st, null, "sleepAll");
  const stActOnly = stepFar2127ArpaAis(st, {
    worldState,
    maritimeBus,
    scenario: scen,
    radarState: { aisDisplayMode: "ACT_ONLY", speedSource: "GPS", cpaLimitNm: 0.1, tcpaLimitMin: 1 },
    simTick: 2,
  });
  assert.equal(stActOnly.ais.targets.length, 0);

  // 2. AIS filterSector (350->10 wrap), LOST AIS state & NO CPA/TCPA under heading/speed fault
  const own0 = { lat: 10.0, lon: 106.0, hdgDeg: 0, cogDeg: 0, sogKn: 10, stwKn: 10 };
  const pNorth = placeAt(10.0, 106.0, 358, 4.0);
  const pSouth = placeAt(10.0, 106.0, 180, 4.0);
  const busSec = {
    simTick: 1,
    ownship: own0,
    aisTargets: [
      { mmsi: "770000001", name: "NORTH", lat: pNorth.lat, lon: pNorth.lon, sogKn: 5, cogDeg: 0 },
      { mmsi: "770000002", name: "SOUTH", lat: pSouth.lat, lon: pSouth.lon, sogKn: 5, cogDeg: 180 },
      { mmsi: "770000003", name: "LOST VESSEL", lat: null, lon: null, lost: true, sogKn: 0, cogDeg: 0 },
    ],
  };
  const stSec = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    maritimeBus: busSec,
    radarState: {
      speedSource: "GPS",
      aisDisplayMode: "FILT",
      aisFilterSector: { enabled: true, startBrgDeg: 350, endBrgDeg: 10, bearingRef: "R" },
    },
    simTick: 1,
  });
  assert.equal(stSec.ais.targets.some((a) => a.mmsi === "770000001"), true);
  assert.equal(stSec.ais.targets.some((a) => a.mmsi === "770000002"), false);
  const stAllLost = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    maritimeBus: busSec,
    radarState: { speedSource: "LOG", aisDisplayMode: "ALL" },
    fixtures: { speedSensorFault: true },
    simTick: 2,
  });
  assert.equal(stAllLost.ais.targets.find((a) => a.mmsi === "770000003").aisState, "LOST");
  assert.equal(stAllLost.ais.noCpaTcpaWarning, true);
  assert.equal(stAllLost.ais.cpaAlarmCue, "NO CPA/TCPA FOR AIS");

  // 3. selectFar2127TargetDataSlot out-of-bounds guard & lowercase canonicalization
  let slotSt = initialFar2127ArpaAisState();
  slotSt = selectFar2127TargetDataSlot(slotSt, 5, "T01");
  assert.deepEqual(slotSt.targetDataSlots, [null, null, null]);
  slotSt = selectFar2127TargetDataSlot(slotSt, -1, "T01");
  assert.deepEqual(slotSt.targetDataSlots, [null, null, null]);
  slotSt = selectFar2127TargetDataSlot(slotSt, 0, "t01");
  assert.deepEqual(slotSt.targetDataSlots, ["T01", null, null]);

  // 4. anchorWatch.acked syncs to true on ALARM ACK
  let awSt = configureFar2127AnchorWatch(initialFar2127ArpaAisState(), {
    enabled: true, radiusNm: 0.1, dropLat: 10.0, dropLon: 106.0,
  });
  awSt = stepFar2127ArpaAis(awSt, {
    worldState: { simTick: 1, ownship: { ...own0, lat: 10.01 }, targets: [] },
    simTick: 1,
  });
  assert.equal(awSt.anchorWatch.dragging, true);
  assert.equal(awSt.anchorWatch.acked, false);
  const awAck = acknowledgeFar2127Alarm(awSt, "TOP");
  assert.equal(awAck.state.anchorWatch.acked, true);

  // 5. targetCanonicalSortId falls through on empty targetId: ""
  const tieA = [{ targetId: "", mmsi: "574000002", rangeNm: 3 }, { targetId: "", mmsi: "574000001", rangeNm: 3 }];
  const tieB = [tieA[1], tieA[0]];
  assert.deepEqual(
    sortFar2127TargetList(tieA, "RANGE").map((x) => x.mmsi),
    sortFar2127TargetList(tieB, "RANGE").map((x) => x.mmsi)
  );
  assert.deepEqual(sortFar2127TargetList(tieA, "RANGE").map((x) => x.mmsi), ["574000001", "574000002"]);

  // 6. [FUSION] North wrap (359.5 <-> 0.5), speed-gate rejection & speedSensorFault fusion without ground-truth leak
  const p3595 = placeAt(10.0, 106.0, 359.5, 4.0);
  const p0005 = placeAt(10.0, 106.0, 0.5, 4.02);
  const wWrap = {
    simTick: 1,
    ownship: own0,
    targets: [{ mmsi: "760000001", name: "WRAP TT", lat: p3595.lat, lon: p3595.lon, sogKn: 10, cogDeg: 180, rcsSqm: 500 }],
  };
  const busWrapOk = {
    simTick: 1,
    ownship: own0,
    aisTargets: [{ mmsi: "760000001", name: "WRAP AIS", lat: p0005.lat, lon: p0005.lon, sogKn: 10.5, cogDeg: 182 }],
  };
  const busWrapFastReject = {
    simTick: 1,
    ownship: own0,
    aisTargets: [{ mmsi: "760000001", name: "WRAP AIS FAST", lat: p0005.lat, lon: p0005.lon, sogKn: 25, cogDeg: 180 }],
  };
  let fSt = acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), wWrap, { mmsi: "760000001" }).state;
  for (let tick = 1; tick <= 2; tick++) {
    fSt = stepFar2127ArpaAis(fSt, {
      worldState: wWrap,
      maritimeBus: busWrapOk,
      radarState: { speedSource: "GPS", fusionEnabled: "ON", fusionPriority: "TT" },
      fixtures: { fastArpaAcq: true },
      simTick: tick,
    });
  }
  assert.equal(fSt.fusion.pairs.length, 1, "359.5 <-> 0.5 North wrap MUST fuse");

  const fRejSpd = stepFar2127ArpaAis(fSt, {
    worldState: wWrap,
    maritimeBus: busWrapFastReject,
    radarState: { speedSource: "GPS", fusionEnabled: "ON", fusionSpeedGateKn: 2.5 },
    fixtures: { fastArpaAcq: true },
    simTick: 3,
  });
  assert.equal(fRejSpd.fusion.pairs.length, 0, "Speed mismatch > speedGateKn must reject fusion");

  // Under speedSensorFault (tt.sogKn === null), fusion relies on range+bearing without leaking hidden ground-truth trueSogKn
  const fSpdFault = stepFar2127ArpaAis(fSt, {
    worldState: wWrap,
    maritimeBus: busWrapFastReject,
    radarState: { speedSource: "LOG", fusionEnabled: "ON", fusionSpeedGateKn: 2.5 },
    fixtures: { fastArpaAcq: true, speedSensorFault: true },
    simTick: 4,
  });
  assert.equal(fSpdFault.arpaTargets[0].sogKn, null);
  assert.equal(fSpdFault.fusion.pairs.length, 1, "Range+bearing match fuses under speedSensorFault without leaking ground truth");

  // 7. [FUSION] 2-on-2 greedy competition yields deterministic 1-to-1 bijection + headingSensorFault NO CPA/TCPA FOR AIS
  const pG1 = placeAt(10.0, 106.0, 45.0, 4.0);
  const pG2 = placeAt(10.0, 106.0, 45.8, 4.05);
  const wComp = {
    simTick: 1,
    ownship: own0,
    targets: [
      { mmsi: "761000001", name: "COMP 1", lat: pG1.lat, lon: pG1.lon, sogKn: 10, cogDeg: 90, rcsSqm: 500 },
      { mmsi: "761000002", name: "COMP 2", lat: pG2.lat, lon: pG2.lon, sogKn: 10, cogDeg: 90, rcsSqm: 500 },
    ],
  };
  const busComp = {
    simTick: 1,
    ownship: own0,
    aisTargets: [
      { mmsi: "761000002", name: "COMP 2", lat: pG2.lat, lon: pG2.lon, sogKn: 10, cogDeg: 90 },
      { mmsi: "761000001", name: "COMP 1", lat: pG1.lat, lon: pG1.lon, sogKn: 10, cogDeg: 90 },
    ],
  };
  let compSt = acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), wComp, { mmsi: "761000001" }).state;
  compSt = acquireFar2127ArpaTarget(compSt, wComp, { mmsi: "761000002" }).state;
  for (let tick = 1; tick <= 2; tick++) {
    compSt = stepFar2127ArpaAis(compSt, {
      worldState: wComp,
      maritimeBus: busComp,
      radarState: { speedSource: "GPS", fusionEnabled: "ON", fusionPriority: "TT" },
      fixtures: { fastArpaAcq: true },
      simTick: tick,
    });
  }
  assert.equal(compSt.fusion.pairs.length, 2);
  const pairedTts = compSt.fusion.pairs.map((p) => p.targetId).sort();
  const pairedMmsis = compSt.fusion.pairs.map((p) => p.mmsi).sort();
  assert.deepEqual(pairedTts, ["T01", "T02"]);
  assert.deepEqual(pairedMmsis, ["761000001", "761000002"]);

  const stHdgNoCpa = stepFar2127ArpaAis(compSt, {
    worldState: wComp,
    maritimeBus: busComp,
    radarState: { speedSource: "GPS", aisCpaAlarmOn: "ON" },
    fixtures: { fastArpaAcq: true, headingSensorFault: true },
    simTick: 3,
  });
  assert.equal(stHdgNoCpa.ais.noCpaTcpaWarning, true);
  assert.equal(stHdgNoCpa.ais.cpaAlarmCue, "NO CPA/TCPA FOR AIS");
});

/* ========================================================================== *
 * Group 23 (R1, R2, R3, R4a, R4b): Trial Kink-Exact Step Bound, Pass 1/2
 *   ownProp & Canonicality, Zero -0 / Extreme Overflow Guards, Near-360 Zone
 *   Quantization & Strict <= 82-Char $RATTM/$RARSD + Anchor ACK Reset
 * ========================================================================== */

test("Group 23 (R1-R4b): Trial kink-exact turn/accel, Pass 1/2 ownProp, zero -0/1e306 overflow, near-360 zones & <=82 NMEA", () => {
  const own0 = { lat: 10.0, lon: 106.0, hdgDeg: 0, cogDeg: 0, sogKn: 12, stwKn: 12 };

  // Helper: independent fine-step 0.01s RK2 oracle for DYNAMIC trial trajectory
  const rk2DynamicOracle = (s0, c0, sT, cT, turnRate, accelRate, tEndSec) => {
    const dt = 0.01;
    let dC = ((((cT - c0) + 180) % 360) + 360) % 360 - 180;
    if (Math.abs(dC + 180) < 1e-9) dC = 180;
    const turnDir = dC >= 0 ? 1 : -1;
    const spDir = (sT - s0) >= 0 ? 1 : -1;
    let remC = Math.abs(dC);
    let remS = Math.abs(sT - s0);
    let curC = c0;
    let curS = s0;
    let ox = 0;
    let oy = 0;
    let t = 0;
    while (t < tEndSec - 1e-9) {
      const h = Math.min(dt, tEndSec - t);
      const sc = Math.min(remC, turnRate * h);
      const ss = Math.min(remS, accelRate * h);
      const cMid = (curC + turnDir * sc * 0.5) * (Math.PI / 180);
      const sMid = curS + spDir * ss * 0.5;
      ox += sMid * Math.sin(cMid) * (h / 3600);
      oy += sMid * Math.cos(cMid) * (h / 3600);
      curC = ((curC + turnDir * sc) % 360 + 360) % 360;
      curS += spDir * ss;
      remC = Math.max(0, remC - sc);
      remS = Math.max(0, remS - ss);
      t += h;
    }
    return { ox, oy };
  };

  // --- R1: Direct 0.000 NM collision detection on fast turn + slow decel ---
  for (const s0 of [99.9, 50.0]) {
    const posAt180 = rk2DynamicOracle(s0, 0, 0, 180, 20.0, 0.005, 180);
    const outDirect = computeFar2127TrialManeuver(null, {
      ownship: { lat: 10.0, lon: 106.0, hdgDeg: 0, cogDeg: 0, sogKn: s0, stwKn: s0 },
      trialParams: { mode: "DYNAMIC", trialCourseDeg: 180, trialSpeedKn: 0, delayMin: 0, turnRateDegPerSec: 20.0, accelKnPerSec: 0.005 },
      arpaTargets: [{ targetId: "T01", status: "tracking", dxNm: posAt180.ox, dyNm: posAt180.oy, cogDeg: 0, sogKn: 0 }],
      cpaLimitNm: 0.25,
      tcpaLimitMin: 20,
    });
    assertJsonCanonical(outDirect);
    assert.equal(outDirect.targets.length, 1);
    assert.ok(
      outDirect.targets[0].trialCpaNm < 0.005,
      `s0=${s0} direct collision CPA must be < 0.005 NM, got ${outDirect.targets[0].trialCpaNm}`
    );
    assert.equal(outDirect.targets[0].trialDangerous, true, `s0=${s0} direct collision MUST be dangerous`);
    assert.equal(outDirect.allSafe, false, `s0=${s0} direct collision MUST NOT be declared allSafe`);
  }

  // R1 moving target RK2 parity (< 0.005 NM)
  const movBrgRad = 175 * (Math.PI / 180);
  const movDx0 = 5.0 * Math.sin(movBrgRad);
  const movDy0 = 5.0 * Math.cos(movBrgRad);
  const movOut = computeFar2127TrialManeuver(null, {
    ownship: { lat: 10.0, lon: 106.0, hdgDeg: 0, cogDeg: 0, sogKn: 99.9, stwKn: 99.9 },
    trialParams: { mode: "DYNAMIC", trialCourseDeg: 180, trialSpeedKn: 0, delayMin: 0, turnRateDegPerSec: 20.0, accelKnPerSec: 0.005 },
    arpaTargets: [{ targetId: "T01", status: "tracking", dxNm: movDx0, dyNm: movDy0, cogDeg: 0, sogKn: 10 }],
    cpaLimitNm: 0.25,
    tcpaLimitMin: 30,
  });
  // Independent 0.05s RK2 CPA scan for the moving target
  let oracleMinCpa = Infinity;
  {
    const dt = 0.05;
    let remC = 180;
    let remS = 99.9;
    let curC = 0;
    let curS = 99.9;
    let ox = 0;
    let oy = 0;
    for (let step = 0; step <= 6000; step++) {
      const tHr = (step * dt) / 3600;
      const d = Math.hypot(movDx0 - ox, movDy0 + 10 * tHr - oy);
      if (d < oracleMinCpa) oracleMinCpa = d;
      const sc = Math.min(remC, 20.0 * dt);
      const ss = Math.min(remS, 0.005 * dt);
      const cMid = (curC + sc * 0.5) * (Math.PI / 180);
      const sMid = curS - ss * 0.5;
      ox += sMid * Math.sin(cMid) * (dt / 3600);
      oy += sMid * Math.cos(cMid) * (dt / 3600);
      curC = (curC + sc) % 360;
      curS -= ss;
      remC = Math.max(0, remC - sc);
      remS = Math.max(0, remS - ss);
    }
  }
  assert.ok(
    Math.abs(movOut.targets[0].trialCpaNm - oracleMinCpa) < 0.005,
    `Moving target RK2 parity error too high: got=${movOut.targets[0].trialCpaNm}, oracle=${oracleMinCpa.toFixed(4)}`
  );

  // R1 performance check on 1,100 targets (100 TT + 1000 AIS)
  const perfArpa = [];
  for (let i = 0; i < 100; i++) {
    perfArpa.push({ targetId: `T${String(i + 1).padStart(2, "0")}`, status: "tracking", dxNm: 2 + i * 0.1, dyNm: -3, cogDeg: 0, sogKn: 10 });
  }
  const perfAis = [];
  for (let i = 0; i < 1000; i++) {
    perfAis.push({ mmsi: String(574800000 + i), lost: false, dxNm: -4 + (i % 40) * 0.2, dyNm: -5 + Math.floor(i / 40) * 0.2, cogDeg: 45, sogKn: 12 });
  }
  const tStartPerf = performance.now();
  const perfTrial = computeFar2127TrialManeuver(null, {
    ownship: { lat: 10.0, lon: 106.0, hdgDeg: 0, cogDeg: 0, sogKn: 99.9, stwKn: 99.9 },
    trialParams: { mode: "DYNAMIC", trialCourseDeg: 180, trialSpeedKn: 0, delayMin: 0, turnRateDegPerSec: 20.0, accelKnPerSec: 0.005 },
    arpaTargets: perfArpa,
    aisTargets: perfAis,
    cpaLimitNm: 1.0,
    tcpaLimitMin: 20,
  });
  const perfElapsedMs = performance.now() - tStartPerf;
  assert.equal(perfTrial.targets.length, 1100);
  assert.ok(perfElapsedMs < 120, `1100-target kink-exact DYNAMIC trial took ${perfElapsedMs.toFixed(2)} ms`);

  // --- R2: Partial track stepped through Pass 1/2 (detected + missed), summarizeFar2127ArpaAisState & polar cursor cogDeg fallback ---
  const pPart = placeAt(10.0, 106.0, 90, 3.0);
  const partialState = {
    arpaTargets: [
      { targetNumber: 1, targetId: "T01", sourceId: "tgt-574100001", status: "tracking", stabilized: true, lat: pPart.lat, lon: pPart.lon },
    ],
  };
  const stepPartialDet = stepFar2127ArpaAis(partialState, {
    worldState: {
      simTick: 1,
      ownship: own0,
      targets: [{ mmsi: "574100001", name: "PARTIAL", lat: pPart.lat, lon: pPart.lon, sogKn: 10, cogDeg: 180, rcsSqm: 200 }],
    },
    simTick: 1,
  });
  assertJsonCanonical(stepPartialDet);
  assert.equal(typeof stableSerialize(stepPartialDet), "string");
  const ptDet = stepPartialDet.arpaTargets[0];
  assert.equal(ptDet.isBuoy, false);
  assert.equal(ptDet.referenceTarget, false);
  assert.equal(ptDet.acquisitionType, "M");
  assert.equal(ptDet.azZoneId, null);
  assert.equal(ptDet.mmsi, null);
  assert.deepEqual(ptDet.pastPosHistory, []);
  assert.equal(ptDet.lastPastPosTick, null);
  for (const [k, v] of Object.entries(ptDet)) {
    assert.notEqual(v, undefined, `Detected partial track key ${k} must not be undefined`);
  }

  const stepPartialMiss = stepFar2127ArpaAis(partialState, {
    worldState: { simTick: 2, ownship: own0, targets: [] },
    simTick: 2,
  });
  assertJsonCanonical(stepPartialMiss);
  assert.equal(typeof stableSerialize(stepPartialMiss), "string");
  for (const [k, v] of Object.entries(stepPartialMiss.arpaTargets[0])) {
    assert.notEqual(v, undefined, `Missed partial track key ${k} must not be undefined`);
  }

  const emptyRefSum = summarizeFar2127ArpaAisState({ refSolution: {} });
  assertJsonCanonical(emptyRefSum);
  assert.equal(emptyRefSum.refValid, false);
  assert.equal(emptyRefSum.refMovingDistortion, false);
  assert.equal(typeof stableSerialize(emptyRefSum), "string");

  // Polar relative cursor fallback to cogDeg when hdgDeg is null
  const wCogFallback = {
    simTick: 1,
    ownship: { lat: 10.0, lon: 106.0, hdgDeg: null, cogDeg: 90, sogKn: 10, stwKn: 10 },
    targets: [{ mmsi: "574100099", name: "COG CURSOR", lat: pPart.lat, lon: pPart.lon, sogKn: 8, cogDeg: 180, rcsSqm: 200 }],
  };
  const acqCogCursor = acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), wCogFallback, {
    rangeNm: 3.0,
    bearingDeg: 0, // relative 0° + cogDeg 90° = true 090° where target sits
    bearingRef: "R",
    captureRadiusNm: 0.5,
  });
  assert.equal(acqCogCursor.ok, true, "Polar relative cursor must fall back to cogDeg when hdgDeg is null");
  assert.equal(acqCogCursor.target.mmsi, "574100099");

  // --- R3: Zero -0 leaks from fractional negatives & extreme 1e306 overflow guards ---
  const watchNegZero = configureFar2127WatchAlarm(initialFar2127ArpaAisState(), { intervalMin: -0.1 });
  assertJsonCanonical(watchNegZero);
  assert.equal(Object.is(watchNegZero.watchAlarm.intervalMin, -0), false);
  const watchNegStr = configureFar2127WatchAlarm(initialFar2127ArpaAisState(), { intervalMin: "-0" });
  assertJsonCanonical(watchNegStr);
  assert.equal(Object.is(watchNegStr.watchAlarm.intervalMin, -0), false);

  const wNegTick = {
    simTick: -0.5,
    ownship: own0,
    targets: [{ mmsi: "574200001", name: "NEG ZERO", lat: pPart.lat, lon: pPart.lon, sogKn: 10, cogDeg: 90, navStatus: -0.5, shipType: -0.5, rcsSqm: 200 }],
  };
  const acqNegTick = acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), wNegTick, { mmsi: "574200001", simTick: -0.5 });
  assertJsonCanonical(acqNegTick.state);
  assert.equal(Object.is(acqNegTick.state.arpaTargets[0].lastSeenTick, -0), false);

  const stepNegTick = stepFar2127ArpaAis(
    {
      lastSimTick: -0.5,
      alarms: { queue: [{ id: "pmDegraded", priority: -0.5, simTick: -0.5 }] },
    },
    {
      worldState: wNegTick,
      maritimeBus: { simTick: -0.5, ownship: own0, aisTargets: wNegTick.targets },
      simTick: -0.5,
    }
  );
  assertJsonCanonical(stepNegTick);
  assert.equal(Object.is(stepNegTick.lastSimTick, -0), false);
  assert.equal(Object.is(stepNegTick.ais.targets[0].navStatus, -0), false);
  assert.equal(Object.is(stepNegTick.ais.targets[0].shipType, -0), false);

  const normNegQueue = configureFar2127WatchAlarm(
    { lastSimTick: -0.5, alarms: { queue: [{ id: "pmDegraded", priority: -0.5, simTick: -0.5 }] } },
    { intervalMin: 0 }
  );
  assertJsonCanonical(normNegQueue);

  // Extreme finite 1e306 values never leak Infinity or NaN
  const ownExtreme = { lat: 10.0, lon: 106.0, hdgDeg: 0, cogDeg: 0, sogKn: 1e306, stwKn: 1e306, rotDegPerMin: 1e306 };
  const wExtreme = {
    simTick: 1,
    ownship: ownExtreme,
    targets: [{ mmsi: "574300001", name: "EXTREME", lat: pPart.lat, lon: pPart.lon, sogKn: 1e306, cogDeg: 180, rcsSqm: 1e306 }],
  };
  const busExtreme = {
    simTick: 1,
    ownship: ownExtreme,
    aisTargets: [{ mmsi: "574300001", name: "EXTREME", lat: pPart.lat, lon: pPart.lon, sogKn: 1e306, cogDeg: 180, lengthM: 1e306, beamM: 1e306, draughtM: 1e306, rotDegPerMin: 1e306 }],
  };
  let extSt = acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), wExtreme, { mmsi: "574300001" }).state;
  extSt = stepFar2127ArpaAis(extSt, { worldState: wExtreme, maritimeBus: busExtreme, fixtures: { fastArpaAcq: true }, simTick: 1 });
  extSt = stepFar2127ArpaAis(extSt, { worldState: wExtreme, maritimeBus: busExtreme, fixtures: { fastArpaAcq: true }, simTick: 2 });
  assertJsonCanonical(extSt);
  assert.equal(typeof stableSerialize(extSt), "string");
  const refExt = computeFar2127RefSpeedVector([{ targetId: "T01", referenceTarget: true, status: "tracking", rvxKn: 1e306, rvyKn: -1e306 }], ownExtreme);
  assertJsonCanonical(refExt);
  const bcExt = computeFar2127BowCrossing(ownExtreme, { rangeNm: 1e306, bearingDeg: 45, sogKn: 1e306, cogDeg: 225 });
  assertJsonCanonical(bcExt);
  const trialExt = computeFar2127TrialManeuver(extSt, {
    ownship: ownExtreme,
    trialParams: { mode: "STATIC", trialCourseDeg: 90, trialSpeedKn: 15, delayMin: 0 },
    arpaTargets: [{ targetId: "T01", status: "tracking", dxNm: 1e306, dyNm: 1e306, sogKn: 1e306, cogDeg: 180 }],
  });
  assertJsonCanonical(trialExt);

  // --- R4a: Near-360° zone quantization inversion ---
  const g1Near0 = updateFar2127ZoneConfig(initialFar2127ArpaAisState(), "guard1", {
    mode: "IN", innerNm: 1, outerNm: 5, startBrgDeg: 0, endBrgDeg: 359.9999,
  }).guard1;
  assert.equal(g1Near0.fullCircle, true);
  assert.equal(g1Near0.startBrgDeg, 0);
  assert.equal(g1Near0.endBrgDeg, 360);
  assert.equal(isPointInFar2127Sector(3.0, 180, g1Near0), true);

  const g1Near10 = updateFar2127ZoneConfig(initialFar2127ArpaAisState(), "guard1", {
    mode: "IN", innerNm: 1, outerNm: 5, startBrgDeg: 10, endBrgDeg: 9.9999,
  }).guard1;
  assert.equal(g1Near10.fullCircle, true);
  assert.equal(g1Near10.startBrgDeg, 0);
  assert.equal(g1Near10.endBrgDeg, 360);
  assert.equal(isPointInFar2127Sector(3.0, 180, g1Near10), true);

  const g1ExpFalse0 = updateFar2127ZoneConfig(initialFar2127ArpaAisState(), "guard1", {
    mode: "IN", innerNm: 1, outerNm: 5, startBrgDeg: 0, endBrgDeg: 359.9999, fullCircle: false,
  }).guard1;
  assert.equal(g1ExpFalse0.fullCircle, false);
  assert.equal(g1ExpFalse0.startBrgDeg, 0);
  assert.equal(g1ExpFalse0.endBrgDeg, 359.999);
  assert.equal(isPointInFar2127Sector(3.0, 180, g1ExpFalse0), true, "explicitFull:false must not collapse to 0..0 ray");

  const g1ExpFalse10 = updateFar2127ZoneConfig(initialFar2127ArpaAisState(), "guard1", {
    mode: "IN", innerNm: 1, outerNm: 5, startBrgDeg: 10, endBrgDeg: 9.9999, fullCircle: false,
  }).guard1;
  assert.equal(g1ExpFalse10.fullCircle, false);
  assert.equal(g1ExpFalse10.startBrgDeg, 10);
  assert.equal(g1ExpFalse10.endBrgDeg, 9.999);
  assert.equal(isPointInFar2127Sector(3.0, 180, g1ExpFalse10), true);

  const pSouth = placeAt(10.0, 106.0, 180, 4.0);
  const busSouth = {
    simTick: 1,
    ownship: own0,
    aisTargets: [{ mmsi: "574400001", name: "SOUTH AIS", lat: pSouth.lat, lon: pSouth.lon, sogKn: 8, cogDeg: 0 }],
  };
  const aisNear0 = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    maritimeBus: busSouth,
    radarState: { aisDisplayMode: "FILT", aisFilterSector: { enabled: true, startBrgDeg: 0, endBrgDeg: 359.9999, bearingRef: "R" } },
    simTick: 1,
  });
  assert.equal(aisNear0.ais.filterSector.fullCircle, true);
  assert.equal(aisNear0.ais.displayedCount, 1);

  const aisNear10False = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    maritimeBus: busSouth,
    radarState: { aisDisplayMode: "FILT", aisFilterSector: { enabled: true, startBrgDeg: 10, endBrgDeg: 9.9999, fullCircle: false, bearingRef: "R" } },
    simTick: 1,
  });
  assert.equal(aisNear10False.ais.filterSector.fullCircle, false);
  assert.equal(aisNear10False.ais.filterSector.startBrgDeg, 10);
  assert.equal(aisNear10False.ais.filterSector.endBrgDeg, 9.999);
  assert.equal(aisNear10False.ais.displayedCount, 1);

  // --- R4b: Strict <= 82-char $RARSD & $RATTM across max ranges + 1e25, and anchorWatch.acked reset on disable ---
  const rsdCases = [
    { rangeNm: 96, rangeUnit: "km", val: 96 },
    { rangeNm: 120, rangeUnit: "NM", val: 120 },
    { rangeNm: 120, rangeUnit: "km", val: 120 },
    { rangeNm: 120, rangeUnit: "sm", val: 120 },
    { rangeNm: 120, rangeUnit: "km", val: 1e25 },
  ];
  for (const tc of rsdCases) {
    const sent = encodeFar2127Rarsd({
      radarState: {
        rangeNm: tc.rangeNm,
        rangeUnit: tc.rangeUnit,
        presentationMode: "NU",
        ebl1: { active: true, deg: 359.9, offsetActive: true, originRangeNm: tc.val, originBearingDeg: 359.9 },
        vrm1: { active: true, nm: tc.val },
        ebl2: { active: true, deg: 359.9, offsetActive: true, originRangeNm: tc.val, originBearingDeg: 359.9 },
        vrm2: { active: true, nm: tc.val },
        cursor: { rangeNm: tc.val, bearingDeg: 359.9 },
      },
    });
    assert.ok(sent.length <= 82, `$RARSD (${tc.rangeNm} ${tc.rangeUnit}, val=${tc.val}) exceeded 82 chars (${sent.length}): ${sent}`);
    assert.equal(sent.includes("e+"), false);
    assertValidNmea(sent, "RARSD");
  }

  const ttmExtreme = encodeFar2127Rattm({
    targetNumber: 100,
    status: "tracking",
    referenceTarget: true,
    rangeNm: 1e25,
    bearingDeg: 359.8,
    bearingRef: "T",
    sogKn: 1e25,
    cogDeg: 359.8,
    courseRef: "T",
    cpaNm: 1e25,
    tcpaMin: -1e25,
    name: "LONGVESSELNAME1234567890",
  }, { radarState: { rangeUnit: "km" }, simTick: 86399 });
  assert.ok(ttmExtreme.length <= 82, `$RATTM extreme exceeded 82 chars (${ttmExtreme.length}): ${ttmExtreme}`);
  assert.equal(ttmExtreme.includes("e+"), false);
  const ttmExtFields = assertValidNmea(ttmExtreme, "RATTM");
  assert.equal(ttmExtFields[2], "999.99");
  assert.equal(ttmExtFields[5], "999.9");
  assert.equal(ttmExtFields[8], "999.99");
  assert.equal(ttmExtFields[9], "-999.9");

  // anchorWatch.acked resets to false when disabled via radarState: { anchorWatchMode: "OFF" }
  let awOffSt = configureFar2127AnchorWatch(initialFar2127ArpaAisState(), {
    enabled: true, radiusNm: 0.1, dropLat: 10.0, dropLon: 106.0,
  });
  awOffSt = stepFar2127ArpaAis(awOffSt, {
    worldState: { simTick: 1, ownship: { ...own0, lat: 10.01 }, targets: [] },
    simTick: 1,
  });
  assert.equal(awOffSt.anchorWatch.dragging, true);
  awOffSt = acknowledgeFar2127Alarm(awOffSt, "TOP").state;
  assert.equal(awOffSt.anchorWatch.acked, true);
  awOffSt = stepFar2127ArpaAis(awOffSt, {
    worldState: { simTick: 2, ownship: { ...own0, lat: 10.01 }, targets: [] },
    radarState: { anchorWatchMode: "OFF" },
    simTick: 2,
  });
  assert.equal(awOffSt.anchorWatch.enabled, false);
  assert.equal(awOffSt.anchorWatch.dragging, false);
  assert.equal(awOffSt.anchorWatch.acked, false);
  assertJsonCanonical(awOffSt);
});

/* ========================================================================== *
 * Group 24 (D1 & O1): Trial Phase 2 Exact All-Chord Minimum Scan (Repros A-E)
 *   & Partial Track Slot Allocation / Prototype-Safe Acquire Sort
 * ========================================================================== */

test("Group 24 (D1 & O1): Trial Phase 2 all-chord minimum scan (Repros A-E) & partial-track slot allocation / sort safety", () => {
  // --- D1: All 5 iter3_chal1 Reproducers A-E (direct 0.000 NM collisions inside coarse post-turn chords) ---
  const rk2DynamicAt = (s0, c0, sT, cT, turnRate, accelRate, tEndSec) => {
    const dt = 0.005;
    let dC = ((((cT - c0) + 180) % 360) + 360) % 360 - 180;
    if (Math.abs(dC + 180) < 1e-9) dC = 180;
    const turnDir = dC >= 0 ? 1 : -1;
    const spDir = (sT - s0) >= 0 ? 1 : -1;
    let remC = Math.abs(dC);
    let remS = Math.abs(sT - s0);
    let curC = c0;
    let curS = s0;
    let ox = 0;
    let oy = 0;
    let t = 0;
    while (t < tEndSec - 1e-9) {
      const h = Math.min(dt, tEndSec - t);
      const sc = Math.min(remC, turnRate * h);
      const ss = Math.min(remS, accelRate * h);
      const cMid = (curC + turnDir * sc * 0.5) * (Math.PI / 180);
      const sMid = curS + spDir * ss * 0.5;
      ox += sMid * Math.sin(cMid) * (h / 3600);
      oy += sMid * Math.cos(cMid) * (h / 3600);
      curC = ((curC + turnDir * sc) % 360 + 360) % 360;
      curS += spDir * ss;
      remC = Math.max(0, remC - sc);
      remS = Math.max(0, remS - ss);
      t += h;
    }
    return { ox, oy };
  };

  // Repro A: 99.9 -> 0 @ 0.005 + 180° @ 20°/s, Tgt 50 kn @ 085°
  const outA = computeFar2127TrialManeuver(null, {
    ownship: { lat: 10.0, lon: 106.0, hdgDeg: 0, cogDeg: 0, sogKn: 99.9, stwKn: 99.9 },
    trialParams: { mode: "DYNAMIC", trialCourseDeg: 180, trialSpeedKn: 0, delayMin: 0, turnRateDegPerSec: 20.0, accelKnPerSec: 0.005 },
    arpaTargets: [{ targetId: "T01", status: "tracking", dxNm: -0.080739, dyNm: -0.251816, cogDeg: 85, sogKn: 50 }],
    cpaLimitNm: 0.25,
    tcpaLimitMin: 20,
  });
  assertJsonCanonical(outA);
  assert.ok(outA.targets[0].trialCpaNm < 0.005, `Repro A CPA must be < 0.005 NM, got ${outA.targets[0].trialCpaNm}`);
  assert.ok(Math.abs(outA.targets[0].trialTcpaMin - 0.289) <= 0.02, `Repro A TCPA expected ~+0.289 min, got ${outA.targets[0].trialTcpaMin}`);
  assert.equal(outA.targets[0].cpaPhase, "DURING_MANEUVER");
  assert.equal(outA.targets[0].trialDangerous, true);
  assert.equal(outA.allSafe, false);

  // Repro B: 50 -> 0 @ 0.005 + 180° @ 20°/s, Tgt 20 kn @ 090°
  const outB = computeFar2127TrialManeuver(null, {
    ownship: { lat: 10.0, lon: 106.0, hdgDeg: 0, cogDeg: 0, sogKn: 50.0, stwKn: 50.0 },
    trialParams: { mode: "DYNAMIC", trialCourseDeg: 180, trialSpeedKn: 0, delayMin: 0, turnRateDegPerSec: 20.0, accelKnPerSec: 0.005 },
    arpaTargets: [{ targetId: "T01", status: "tracking", dxNm: 0.006392, dyNm: -0.057788, cogDeg: 90, sogKn: 20 }],
    cpaLimitNm: 0.25,
    tcpaLimitMin: 20,
  });
  assertJsonCanonical(outB);
  assert.ok(outB.targets[0].trialCpaNm < 0.005, `Repro B CPA must be < 0.005 NM, got ${outB.targets[0].trialCpaNm}`);
  assert.ok(outB.targets[0].trialTcpaMin > 0, `Repro B TCPA must be > 0, got ${outB.targets[0].trialTcpaMin}`);
  assert.ok(Math.abs(outB.targets[0].trialTcpaMin - 0.219) <= 0.02, `Repro B TCPA expected ~+0.219 min, got ${outB.targets[0].trialTcpaMin}`);
  assert.equal(outB.targets[0].cpaPhase, "DURING_MANEUVER");
  assert.equal(outB.targets[0].trialDangerous, true);
  assert.equal(outB.allSafe, false);

  // Repro C: 99.9 -> 0 @ 0.005 + 180° @ 10°/s, Tgt 75 kn @ 100°
  const outC = computeFar2127TrialManeuver(null, {
    ownship: { lat: 10.0, lon: 106.0, hdgDeg: 0, cogDeg: 0, sogKn: 99.9, stwKn: 99.9 },
    trialParams: { mode: "DYNAMIC", trialCourseDeg: 180, trialSpeedKn: 0, delayMin: 0, turnRateDegPerSec: 10.0, accelKnPerSec: 0.005 },
    arpaTargets: [{ targetId: "T01", status: "tracking", dxNm: -0.222257, dyNm: -0.135436, cogDeg: 100, sogKn: 75 }],
    cpaLimitNm: 0.25,
    tcpaLimitMin: 20,
  });
  assertJsonCanonical(outC);
  assert.ok(outC.targets[0].trialCpaNm < 0.005, `Repro C CPA must be < 0.005 NM, got ${outC.targets[0].trialCpaNm}`);
  assert.ok(Math.abs(outC.targets[0].trialTcpaMin - 0.439) <= 0.02, `Repro C TCPA expected ~+0.439 min, got ${outC.targets[0].trialTcpaMin}`);
  assert.equal(outC.targets[0].cpaPhase, "DURING_MANEUVER");
  assert.equal(outC.targets[0].trialDangerous, true);
  assert.equal(outC.allSafe, false);

  // Repro D: delayMin=5, 99.9 -> 0 @ 0.005 + 180° @ 20°/s, Tgt 50 kn @ 085°
  const delay5Hr = 5 / 60;
  const tvxD = 50 * Math.sin(85 * (Math.PI / 180));
  const tvyD = 50 * Math.cos(85 * (Math.PI / 180));
  const outD = computeFar2127TrialManeuver(null, {
    ownship: { lat: 10.0, lon: 106.0, hdgDeg: 0, cogDeg: 0, sogKn: 99.9, stwKn: 99.9 },
    trialParams: { mode: "DYNAMIC", trialCourseDeg: 180, trialSpeedKn: 0, delayMin: 5, turnRateDegPerSec: 20.0, accelKnPerSec: 0.005 },
    arpaTargets: [{
      targetId: "T01",
      status: "tracking",
      dxNm: -0.080739 - tvxD * delay5Hr,
      dyNm: 99.9 * delay5Hr - 0.251816 - tvyD * delay5Hr,
      cogDeg: 85,
      sogKn: 50,
    }],
    cpaLimitNm: 0.15,
    tcpaLimitMin: 20,
  });
  assertJsonCanonical(outD);
  assert.ok(outD.targets[0].trialCpaNm < 0.005, `Repro D CPA must be < 0.005 NM, got ${outD.targets[0].trialCpaNm}`);
  assert.ok(Math.abs(outD.targets[0].trialTcpaMin - 5.289) <= 0.02, `Repro D TCPA expected ~+5.289 min, got ${outD.targets[0].trialTcpaMin}`);
  assert.equal(outD.targets[0].cpaPhase, "DURING_MANEUVER");
  assert.equal(outD.targets[0].trialDangerous, true);
  assert.equal(outD.allSafe, false);

  // Repro E: 25 -> 0 @ 0.005 + 180° @ 15°/s, Tgt 15 kn @ 090°
  const tMidE = 12 + (25 / 0.005 / 1200) / 2;
  const posE = rk2DynamicAt(25, 0, 0, 180, 15.0, 0.005, tMidE);
  const outE = computeFar2127TrialManeuver(null, {
    ownship: { lat: 10.0, lon: 106.0, hdgDeg: 0, cogDeg: 0, sogKn: 25.0, stwKn: 25.0 },
    trialParams: { mode: "DYNAMIC", trialCourseDeg: 180, trialSpeedKn: 0, delayMin: 0, turnRateDegPerSec: 15.0, accelKnPerSec: 0.005 },
    arpaTargets: [{
      targetId: "T01",
      status: "tracking",
      dxNm: posE.ox - 15 * (tMidE / 3600),
      dyNm: posE.oy,
      cogDeg: 90,
      sogKn: 15,
    }],
    cpaLimitNm: 0.25,
    tcpaLimitMin: 20,
  });
  assertJsonCanonical(outE);
  assert.ok(outE.targets[0].trialCpaNm < 0.005, `Repro E CPA must be < 0.005 NM, got ${outE.targets[0].trialCpaNm}`);
  assert.ok(outE.targets[0].trialTcpaMin > 0, `Repro E TCPA must be > 0, got ${outE.targets[0].trialTcpaMin}`);
  assert.ok(Math.abs(outE.targets[0].trialTcpaMin - 0.235) <= 0.02, `Repro E TCPA expected ~+0.235 min, got ${outE.targets[0].trialTcpaMin}`);
  assert.equal(outE.targets[0].cpaPhase, "DURING_MANEUVER");
  assert.equal(outE.targets[0].trialDangerous, true);
  assert.equal(outE.allSafe, false);

  // --- O1: Partial existing track without targetNumber allocates non-colliding slot & sorts prototype-safely ---
  const pNew1 = placeAt(10.0, 106.0, 45, 3.0);
  const pNew2 = placeAt(10.0, 106.0, 120, 4.0);
  const wO1 = {
    simTick: 1,
    ownship: { lat: 10.0, lon: 106.0, hdgDeg: 0, cogDeg: 0, sogKn: 10, stwKn: 10 },
    targets: [
      { mmsi: "574910001", name: "NEW ONE", lat: pNew1.lat, lon: pNew1.lon, sogKn: 10, cogDeg: 180, rcsSqm: 500 },
      { mmsi: "574910002", name: "NEW TWO", lat: pNew2.lat, lon: pNew2.lon, sogKn: 12, cogDeg: 270, rcsSqm: 500 },
    ],
  };

  // Partial existing T01 (omitting targetNumber) -> new acquire MUST allocate T02 (never duplicate T01)
  const acqAfterPartialT01 = acquireFar2127ArpaTarget(
    { arpaTargets: [{ targetId: "T01", sourceId: "tgt-existing" }] },
    wO1,
    { mmsi: "574910001" }
  );
  assert.equal(acqAfterPartialT01.ok, true);
  assert.equal(acqAfterPartialT01.targetId, "T02");
  assert.equal(acqAfterPartialT01.target.targetNumber, 2);
  assert.deepEqual(
    acqAfterPartialT01.state.arpaTargets.map((t) => t.targetId),
    ["T01", "T02"]
  );
  assertJsonCanonical(acqAfterPartialT01.state);

  // Partial existing T02 (omitting targetNumber) + polluted Object.prototype.targetNumber -> allocates T01 then T03 & sorts cleanly
  Object.defineProperty(Object.prototype, "targetNumber", {
    value: 99,
    configurable: true,
    enumerable: true,
    writable: true,
  });
  try {
    const acqFirst = acquireFar2127ArpaTarget(
      { arpaTargets: [{ targetId: "T02", sourceId: "tgt-222" }] },
      wO1,
      { mmsi: "574910001" }
    );
    assert.equal(acqFirst.ok, true);
    assert.equal(acqFirst.targetId, "T01");
    assert.deepEqual(
      acqFirst.state.arpaTargets.map((t) => t.targetId),
      ["T01", "T02"]
    );

    const acqSecond = acquireFar2127ArpaTarget(acqFirst.state, wO1, { mmsi: "574910002" });
    assert.equal(acqSecond.ok, true);
    assert.equal(acqSecond.targetId, "T03");
    assert.deepEqual(
      acqSecond.state.arpaTargets.map((t) => t.targetId),
      ["T01", "T02", "T03"]
    );
  } finally {
    delete Object.prototype.targetNumber;
  }
});

/* ========================================================================== *
 * Group 25: M6-T1 Nested radarState Config Ingestion, REF Aliases & Class B Inference
 * ========================================================================== */

test("Group 25 (C3a-C3e): nested az1/az2, pastPositions seconds, refTargets/refSpeedKn/isRef, nested ais/aisFilters/Class B & guard/anchor/fusion", () => {
  const own = { lat: 10.5, lon: 106.75, hdgDeg: 0, cogDeg: 0, sogKn: 12, stwKn: 12 };
  const pN = placeAt(10.5, 106.75, 10, 2.0);
  const pS = placeAt(10.5, 106.75, 180, 2.2);
  const pFar = placeAt(10.5, 106.75, 10, 8.0);
  const world = {
    simTick: 1,
    ownship: own,
    targets: [
      { mmsi: "574999001", name: "CARGO A", shipType: 70, lat: pN.lat, lon: pN.lon, sogKn: 0, cogDeg: 0, rcsSqm: 900 },
      { mmsi: "574999002", name: "PLEASURE B", shipType: 37, lat: pS.lat, lon: pS.lon, sogKn: 5, cogDeg: 180, rcsSqm: 50 },
      { mmsi: "574999003", name: "FAR CARGO", shipType: 70, lat: pFar.lat, lon: pFar.lon, sogKn: 8, cogDeg: 0, rcsSqm: 900 },
    ],
  };
  const bus = { simTick: 1, ownship: own, aisTargets: world.targets };

  // 1. Nested az1 + numeric pastPosnIntervalSec + nested fusion
  let st = initialFar2127ArpaAisState();
  st = stepFar2127ArpaAis(st, {
    worldState: world,
    maritimeBus: bus,
    radarState: {
      az1: { enabled: true, innerNm: 1.5, outerNm: 3.0, startDeg: 350, endDeg: 30 },
      pastPosnIntervalSec: 30,
      pastPosnCount: 10,
      fusion: { enabled: true, priority: "TT", rangeGateNm: 0.3, bearingGateDeg: 5, speedGateKn: 3 },
    },
    fixtures: { fastArpaAcq: true },
    simTick: 1,
  });
  assert.equal(st.az1.enabled, true);
  assert.equal(st.pastPosnInterval, "30s");
  assert.equal(st.pastPosnPoints, 10);
  assert.equal(st.fusion.enabled, true);
  assert.equal(st.arpaTargets.length, 1, "Nested az1 must auto-acquire North vessel at 10 deg / 2.0 NM");
  assert.equal(st.arpaTargets[0].mmsi, "574999001");

  // Flat-key strict precedence over nested az1
  const stFlat = stepFar2127ArpaAis(st, {
    worldState: world,
    maritimeBus: bus,
    radarState: { az1Active: false, az1: { enabled: true } },
    fixtures: { fastArpaAcq: true },
    simTick: 2,
  });
  assert.equal(stFlat.az1.enabled, false, "Flat az1Active must take strict precedence over nested az1.enabled");

  // 2. REF aliases: refTargets, refSpeedKn & target.isRef
  const tid = stFlat.arpaTargets[0].targetId;
  const refOn = toggleFar2127RefTarget(stFlat, tid);
  assert.equal(refOn.ok, true);
  assert.deepEqual(refOn.state.refTargets, [tid]);
  assert.equal(refOn.state.arpaTargets[0].isRef, true);
  const stRef = stepFar2127ArpaAis(refOn.state, {
    worldState: world,
    maritimeBus: bus,
    radarState: { speedSource: "REF" },
    fixtures: { fastArpaAcq: true },
    simTick: 3,
  });
  assert.ok(typeof stRef.refSpeedKn === "number" && Math.abs(stRef.refSpeedKn - 12.0) <= 0.5, `Expected refSpeedKn ~12, got ${stRef.refSpeedKn}`);
  assert.deepEqual(stRef.refTargets, [tid]);
  assert.equal(stRef.arpaTargets[0].isRef, true);

  // 3. Nested AIS filters (range, sector, CLASS_A excluding shipType=37 Class B) & activated/selected MMSIs
  const stAisFilt = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    worldState: world,
    maritimeBus: bus,
    radarState: {
      ais: {
        enabled: true,
        maxRangeNm: 3.0,
        classFilter: "CLASS_A",
        activatedMmsis: ["574999001"],
        selectedMmsi: "574999001",
      },
    },
    simTick: 1,
  });
  assert.equal(stAisFilt.ais.displayMode, "FILT");
  assert.equal(stAisFilt.ais.targets.length, 1, "CLASS_A + 3.0 NM filter must keep only CARGO A (excluding shipType=37 Class B and 8 NM ship)");
  assert.equal(stAisFilt.ais.targets[0].mmsi, "574999001");
  assert.equal(stAisFilt.ais.targets[0].selected, true);
  assert.equal(stAisFilt.ais.targets[0].activated, true);

  // Explicit aisClass="A" overrides shipType=37 inference
  const worldExplicitA = {
    ...world,
    targets: [{ ...world.targets[1], aisClass: "A" }],
  };
  const stExplicitA = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    worldState: worldExplicitA,
    maritimeBus: { simTick: 1, ownship: own, aisTargets: worldExplicitA.targets },
    radarState: { ais: { enabled: true, maxRangeNm: 5.0, classFilter: "CLASS_A" } },
    simTick: 1,
  });
  assert.equal(stExplicitA.ais.targets.length, 1, "Explicit aisClass='A' must override shipType 37 Class B default");

  // 4. Nested guard1 (IN), guard2 (OUT across 2 ticks), and nested anchorWatch (anchorLat/anchorLon/limitNm)
  let stGuard = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    worldState: world,
    maritimeBus: bus,
    radarState: {
      guard1: { enabled: true, mode: "IN", innerNm: 1.5, outerNm: 3.0, startDeg: 350, endDeg: 30, level: 2 },
      guard2: { enabled: true, mode: "OUT", innerNm: 1.5, outerNm: 3.0, startDeg: 160, endDeg: 200, level: 2 },
      anchorWatch: { enabled: true, anchorLat: 10.5, anchorLon: 106.75, limitNm: 0.15 },
    },
    simTick: 1,
  });
  assert.equal(stGuard.guard1.triggered, true);
  assert.equal(stGuard.guard2.triggered, false);
  assert.equal(stGuard.anchorWatch.dragging, false);

  const worldMoved = {
    simTick: 2,
    ownship: { ...own, lat: 10.5 + 0.25 / 60 },
    targets: [
      world.targets[0],
      { ...world.targets[1], lat: placeAt(10.5 + 0.25 / 60, 106.75, 180, 5.0).lat, lon: placeAt(10.5 + 0.25 / 60, 106.75, 180, 5.0).lon },
    ],
  };
  stGuard = stepFar2127ArpaAis(stGuard, {
    worldState: worldMoved,
    maritimeBus: { simTick: 2, ownship: worldMoved.ownship, aisTargets: worldMoved.targets },
    radarState: {
      guard1: { enabled: true, mode: "IN", innerNm: 1.5, outerNm: 3.0, startDeg: 350, endDeg: 30, level: 2 },
      guard2: { enabled: true, mode: "OUT", innerNm: 1.5, outerNm: 3.0, startDeg: 160, endDeg: 200, level: 2 },
      anchorWatch: { enabled: true, anchorLat: 10.5, anchorLon: 106.75, limitNm: 0.15 },
    },
    simTick: 2,
  });
  assert.equal(stGuard.guard2.triggered, true, "Nested guard2 OUT must preserve armed state and trigger on departure");
  assert.equal(stGuard.anchorWatch.dragging, true, "Nested anchorWatch must latch anchorLat/anchorLon and trigger on >0.15 NM drift");
  assertJsonCanonical(stGuard);
});

/* ========================================================================== *
 * Group 26: M6-T1 Iter2 Hardening — Chal2-D1..D5 & 8 Symmetric Edge Cases
 * ========================================================================== */

test("Group 26 (Iter2): flat bearing precedence, AIS filter trigger, string-boolean coercion, isRef sync & sleptMmsis re-activation", () => {
  const own = { lat: 10.5, lon: 106.75, hdgDeg: 0, cogDeg: 0, sogKn: 10, stwKn: 10 };
  const pNear = placeAt(10.5, 106.75, 10, 2.0);
  const pFar = placeAt(10.5, 106.75, 45, 30.0);
  const world2 = {
    simTick: 1,
    ownship: own,
    targets: [
      { mmsi: "574990111", name: "NEAR SHIP", shipType: 70, lat: pNear.lat, lon: pNear.lon, sogKn: 10, cogDeg: 0, rcsSqm: 900 },
      { mmsi: "574990222", name: "FAR SHIP", shipType: 70, lat: pFar.lat, lon: pFar.lon, sogKn: 5, cogDeg: 90, rcsSqm: 1200 },
    ],
  };
  const bus2 = { simTick: 1, ownship: own, aisTargets: world2.targets };

  // 1. Chal2-D1 & D1-S1: flat bearings override nested fullCircle:true across az1, az2, guard1, guard2; null fullCircle does not clobber bearings
  const stZones = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    worldState: world2,
    maritimeBus: bus2,
    radarState: {
      az1StartBrg: 350, az1EndBrg: 10, az1: { enabled: true, startBrgDeg: 0, endBrgDeg: 360, fullCircle: true },
      az2StartBrg: 350, az2EndBrg: 10, az2: { enabled: true, startBrgDeg: 0, endBrgDeg: 360, fullCircle: true },
      guard1StartBrg: 350, guard1EndBrg: 10, guard1: { enabled: true, mode: "IN", startBrgDeg: 0, endBrgDeg: 360, fullCircle: true },
      guard2StartBrg: 350, guard2EndBrg: 10, guard2: { enabled: true, mode: "IN", startBrgDeg: 0, endBrgDeg: 360, fullCircle: true },
    },
    simTick: 1,
  });
  for (const zKey of ["az1", "az2", "guard1", "guard2"]) {
    assert.equal(stZones[zKey].startBrgDeg, 350, `${zKey} flat startBrg must win`);
    assert.equal(stZones[zKey].endBrgDeg, 10, `${zKey} flat endBrg must win`);
    assert.equal(stZones[zKey].fullCircle, false, `${zKey} nested fullCircle:true must not clobber flat sector`);
  }
  const stNullFull = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    worldState: world2,
    maritimeBus: bus2,
    radarState: { az2: { enabled: true, startDeg: 350, endDeg: 10, fullCircle: null } },
    simTick: 1,
  });
  assert.equal(stNullFull.az2.startBrgDeg, 350);
  assert.equal(stNullFull.az2.endBrgDeg, 10);
  assert.equal(stNullFull.az2.fullCircle, false);

  // D1-S2: flat aisFilterSector overrides nested ais.sectorFilter AND does not flip ALL -> FILT
  const stFlatSec = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    worldState: world2,
    maritimeBus: bus2,
    radarState: {
      aisFilterSector: { enabled: false },
      ais: { enabled: true, sectorFilter: { enabled: true, startDeg: 330, endDeg: 30 } },
    },
    simTick: 1,
  });
  assert.equal(stFlatSec.ais.filterSector.enabled, false);
  assert.equal(stFlatSec.ais.displayMode, "ALL");
  assert.equal(stFlatSec.ais.targets.length, 2);

  // 2. Chal2-D2 & D2-S1/S2: disabled/empty/ALL/invalid nested AIS filters keep displayMode="ALL" & display both 2 NM + 30 NM vessels
  for (const rs of [
    { ais: { enabled: true, sectorFilter: { enabled: false } } },
    { ais: { enabled: true, sectorFilter: {} } },
    { aisFilters: { sectorEnabled: false } },
    { ais: { enabled: true, classFilter: "ALL" } },
    { aisFilters: { classFilter: "ALL" } },
    { ais: { enabled: true, classFilter: "INVALID" } },
    { ais: { enabled: true, maxRangeNm: "bad" } },
  ]) {
    const stKeepAll = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
      worldState: world2,
      maritimeBus: bus2,
      radarState: rs,
      simTick: 1,
    });
    assert.equal(stKeepAll.ais.displayMode, "ALL", `expected ALL for ${JSON.stringify(rs)}`);
    assert.equal(stKeepAll.ais.targets.length, 2, `expected both vessels for ${JSON.stringify(rs)}`);
  }

  // 3. Chal2-D3 & D3-S1..S4: string-boolean coercion ("FALSE", "0", "OFF", "ON") across AIS, guard, pastPositions, sector fullCircle, cloneZone & extractBlindSectors
  assert.equal(
    stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
      worldState: world2, maritimeBus: bus2,
      radarState: { ais: { enabled: "FALSE", maxRangeNm: 3 } }, simTick: 1,
    }).ais.displayMode,
    "OFF"
  );
  assert.equal(
    stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
      worldState: world2, maritimeBus: bus2,
      radarState: { aisEnabled: "0", aisFilters: { maxRangeNm: 3 } }, simTick: 1,
    }).ais.displayMode,
    "OFF"
  );
  const stGuardFalsy = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    worldState: world2, maritimeBus: bus2,
    radarState: { guard1: { enabled: "FALSE", mode: "IN" }, guard2: { enabled: "0", mode: "OUT" } },
    simTick: 1,
  });
  assert.equal(stGuardFalsy.guard1.mode, "OFF");
  assert.equal(stGuardFalsy.guard2.mode, "OFF");

  assert.equal(
    stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
      worldState: world2, maritimeBus: bus2,
      radarState: { pastPositions: { enabled: "OFF", intervalSec: 30 } }, simTick: 1,
    }).pastPosnInterval,
    "OFF"
  );
  assert.equal(
    stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
      worldState: world2, maritimeBus: bus2,
      radarState: { pastPositions: { enabled: "FALSE", intervalSec: 30 } }, simTick: 1,
    }).pastPosnInterval,
    "OFF"
  );

  const stSecFullOn = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    worldState: world2, maritimeBus: bus2,
    radarState: { aisFilterSector: { enabled: true, startBrgDeg: 350, endBrgDeg: 10, fullCircle: "ON" } },
    simTick: 1,
  });
  assert.equal(stSecFullOn.ais.filterSector.fullCircle, true);

  const stCloneFull = updateFar2127ZoneConfig(initialFar2127ArpaAisState(), "az1", {
    startBrgDeg: 10, endBrgDeg: 50, fullCircle: "ON",
  });
  assert.equal(stCloneFull.az1.fullCircle, true);

  const acqDisabledBs = acquireFar2127ArpaTarget(initialFar2127ArpaAisState(), world2, {
    mmsi: "574990111",
    radarState: { blindSectors: [{ enabled: "OFF", startDeg: 0, endDeg: 30 }] },
  });
  assert.equal(acqDisabledBs.ok, true, "blindSector with enabled:'OFF' must not block acquisition");

  // 4. Chal2-D4: normalizeState syncs per-target isRef with referenceTarget
  const rawSt = {
    ...initialFar2127ArpaAisState(),
    arpaTargets: [
      { targetId: "T01", targetNumber: 1, mmsi: "574990111", status: "tracking", referenceTarget: true },
      { targetId: "T02", targetNumber: 2, mmsi: "574990222", status: "tracking", referenceTarget: false, isRef: true },
      { targetId: "T03", targetNumber: 3, mmsi: "574990333", status: "tracking", referenceTarget: false },
    ],
    refTargetIds: ["T01"],
  };
  const afterCancel = cancelFar2127ArpaTarget(rawSt, "T03");
  assert.equal(afterCancel.ok, true);
  assert.equal(afterCancel.state.arpaTargets[0].isRef, true);
  assert.equal(afterCancel.state.arpaTargets[1].isRef, false);

  // 5. Chal2-D5: radarState activation/selection wakes previously slept MMSI and clears it from sleptMmsis
  let stSleep = setFar2127AisTargetState(initialFar2127ArpaAisState(), "574990111", "sleep");
  stSleep = setFar2127AisTargetState(stSleep, "574990222", "sleep");
  assert.deepEqual(stSleep.ais.sleptMmsis, ["574990111", "574990222"]);

  const stWokenAct = stepFar2127ArpaAis(stSleep, {
    worldState: world2,
    maritimeBus: bus2,
    radarState: { ais: { enabled: true, activatedMmsis: ["574990111"] } },
    simTick: 1,
  });
  const t111Act = stWokenAct.ais.targets.find(t => t.mmsi === "574990111");
  assert.equal(t111Act.activated, true);
  assert.equal(t111Act.aisState, "ACTIVATED");
  assert.equal(stWokenAct.ais.sleptMmsis.includes("574990111"), false);
  assert.equal(stWokenAct.ais.sleptMmsis.includes("574990222"), true);

  // Same via selectedMmsi: subsequent deselect stays ACTIVATED (not SLEEPING)
  const stWokenSel = stepFar2127ArpaAis(stSleep, {
    worldState: world2,
    maritimeBus: bus2,
    radarState: { ais: { enabled: true, selectedMmsi: "574990111" } },
    simTick: 1,
  });
  assert.equal(stWokenSel.ais.sleptMmsis.includes("574990111"), false);
  const stDesel = setFar2127AisTargetState(stWokenSel, "574990111", "deselect");
  const stAfterDesel = stepFar2127ArpaAis(stDesel, {
    worldState: world2,
    maritimeBus: bus2,
    radarState: { ais: { enabled: true } },
    simTick: 2,
  });
  const t111Desel = stAfterDesel.ais.targets.find(t => t.mmsi === "574990111");
  assert.equal(t111Desel.aisState, "ACTIVATED");
  assertJsonCanonical(stAfterDesel);

  // 6. Iter2-Chal2-D1: multi-tick sectorFilter enable -> ALL -> null/INVALID enabled stays ALL (2 targets), while ON/true enters FILT (1 target)
  let stSecMulti = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    worldState: world2,
    maritimeBus: bus2,
    radarState: { ais: { enabled: true, sectorFilter: { enabled: true, startDeg: 330, endDeg: 30, bearingRef: "T" } } },
    simTick: 1,
  });
  assert.equal(stSecMulti.ais.displayMode, "FILT");
  assert.equal(stSecMulti.ais.targets.length, 1);
  stSecMulti = stepFar2127ArpaAis(stSecMulti, {
    worldState: world2,
    maritimeBus: bus2,
    radarState: { aisDisplayMode: "ALL" },
    simTick: 2,
  });
  assert.equal(stSecMulti.ais.displayMode, "ALL");
  assert.equal(stSecMulti.ais.targets.length, 2);
  for (const rsInvalid of [
    { ais: { enabled: true, sectorFilter: { enabled: null } } },
    { ais: { enabled: true, sectorFilter: { enabled: "INVALID" } } },
    { aisFilters: { sectorEnabled: null } },
  ]) {
    const stStayAll = stepFar2127ArpaAis(stSecMulti, {
      worldState: world2,
      maritimeBus: bus2,
      radarState: rsInvalid,
      simTick: 3,
    });
    assert.equal(stStayAll.ais.displayMode, "ALL", `expected ALL to persist for ${JSON.stringify(rsInvalid)}`);
    assert.equal(stStayAll.ais.targets.length, 2, `expected 2 vessels to stay visible for ${JSON.stringify(rsInvalid)}`);
  }
  for (const rsValidOn of [
    { ais: { enabled: true, sectorFilter: { enabled: "ON" } } },
    { ais: { enabled: true, sectorFilter: { enabled: true } } },
  ]) {
    const stEnterFilt = stepFar2127ArpaAis(stSecMulti, {
      worldState: world2,
      maritimeBus: bus2,
      radarState: rsValidOn,
      simTick: 3,
    });
    assert.equal(stEnterFilt.ais.displayMode, "FILT", `expected FILT for ${JSON.stringify(rsValidOn)}`);
    assert.equal(stEnterFilt.ais.targets.length, 1, `expected 1 filtered vessel for ${JSON.stringify(rsValidOn)}`);
  }
});

/* ========================================================================== *
 * Group 27: M6-T3 AIS Class Inference Narrowing (ITU-R M.1371-5 Table 53) &
 *           Scenario-Backed vs Bus-Only FILT Matrix Regression
 * ========================================================================== */

test("Group 27 (M6-T3): AIS class inference matrix (shipType 37/36/70), scenario Class B retention, and bus-only FILT parity", () => {
  const own = { lat: 10.5, lon: 106.75, hdgDeg: 0, cogDeg: 0, sogKn: 10, stwKn: 10 };
  const p1 = placeAt(10.5, 106.75, 20, 3.0);
  const p2 = placeAt(10.5, 106.75, 40, 3.2);
  const p3 = placeAt(10.5, 106.75, 60, 3.4);
  const p4 = placeAt(10.5, 106.75, 80, 3.6);
  const p5 = placeAt(10.5, 106.75, 100, 3.8);
  const p6 = placeAt(10.5, 106.75, 120, 4.0);
  const p7 = placeAt(10.5, 106.75, 140, 4.2);

  // (a) Stripped-bus (no scenario, no explicit aisClass unless specified) AIS class inference matrix
  const matrixTargets = [
    { mmsi: "574880001", name: "PLEASURE DEF", shipType: 37, lat: p1.lat, lon: p1.lon, sogKn: 5, cogDeg: 20, rcsSqm: 30 },
    { mmsi: "574880002", name: "PLEASURE EXP A", shipType: 37, aisClass: "A", lat: p2.lat, lon: p2.lon, sogKn: 5, cogDeg: 40, rcsSqm: 30 },
    { mmsi: "574880003", name: "PLEASURE BOGUS", shipType: 37, aisClass: "BOGUS", lat: p3.lat, lon: p3.lon, sogKn: 5, cogDeg: 60, rcsSqm: 30 },
    { mmsi: "574880004", name: "SAILING DEF", shipType: 36, lat: p4.lat, lon: p4.lon, sogKn: 6, cogDeg: 80, rcsSqm: 60 },
    { mmsi: "574880005", name: "SAILING EXP B", shipType: 36, aisClass: "B", lat: p5.lat, lon: p5.lon, sogKn: 6, cogDeg: 100, rcsSqm: 60 },
    { mmsi: "574880006", name: "SAILING BOGUS", shipType: 36, aisClass: "BOGUS", lat: p6.lat, lon: p6.lon, sogKn: 6, cogDeg: 120, rcsSqm: 60 },
    { mmsi: "574880007", name: "CARGO DEF", shipType: 70, lat: p7.lat, lon: p7.lon, sogKn: 12, cogDeg: 140, rcsSqm: 1500 },
  ];
  const matrixWorld = { simTick: 1, ownship: own, targets: matrixTargets };
  const matrixBus = { simTick: 1, ownship: own, aisTargets: matrixTargets };

  const stMatrix = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    worldState: matrixWorld,
    maritimeBus: matrixBus,
    radarState: { rangeNm: 12, aisDisplayMode: "ALL" },
    simTick: 1,
  });
  const classByMmsi = Object.fromEntries(stMatrix.ais.targets.map((t) => [t.mmsi, t.aisClass]));
  assert.equal(classByMmsi["574880001"], "B", "shipType 37 (Pleasure craft) without aisClass must infer Class B");
  assert.equal(classByMmsi["574880002"], "A", "shipType 37 with explicit aisClass='A' must resolve to Class A");
  assert.equal(classByMmsi["574880003"], "B", "shipType 37 with invalid aisClass='BOGUS' must fall back to Class B");
  assert.equal(classByMmsi["574880004"], "A", "shipType 36 (Sailing) without aisClass or scenario must default to Class A");
  assert.equal(classByMmsi["574880005"], "B", "shipType 36 with explicit aisClass='B' must resolve to Class B");
  assert.equal(classByMmsi["574880006"], "A", "shipType 36 with invalid aisClass='BOGUS' must fall back to Class A");
  assert.equal(classByMmsi["574880007"], "A", "shipType 70 (Cargo) without aisClass must default to Class A");
  assertJsonCanonical(stMatrix);

  // (b) Scenario-backed FAR2127_OPEN_SEA_TRIAL_SCENARIO: 574031006 (SY PHANTOM AIS) stays Class B via meta.aisClass
  const openSea = makeWorldAndBus(FAR2127_OPEN_SEA_TRIAL_SCENARIO);
  const baseAis = initialFar2127ArpaAisState();
  const openSeaFiltAll = stepFar2127ArpaAis(
    { ...baseAis, ais: { ...baseAis.ais, displayMode: "FILT", filterRangeNm: 24 } },
    { worldState: openSea.worldState, maritimeBus: openSea.maritimeBus, scenario: FAR2127_OPEN_SEA_TRIAL_SCENARIO, radarState: { rangeNm: 12 }, simTick: 1 },
  );
  const openSeaFiltA = stepFar2127ArpaAis(
    { ...baseAis, ais: { ...baseAis.ais, displayMode: "FILT", filterRangeNm: 24, filterClasses: ["A"] } },
    { worldState: openSea.worldState, maritimeBus: openSea.maritimeBus, scenario: FAR2127_OPEN_SEA_TRIAL_SCENARIO, radarState: { rangeNm: 12 }, simTick: 1 },
  );
  const openSeaFiltB = stepFar2127ArpaAis(
    { ...baseAis, ais: { ...baseAis.ais, displayMode: "FILT", filterRangeNm: 24, filterClasses: ["B"] } },
    { worldState: openSea.worldState, maritimeBus: openSea.maritimeBus, scenario: FAR2127_OPEN_SEA_TRIAL_SCENARIO, radarState: { rangeNm: 12 }, simTick: 1 },
  );
  const phantomScenario = openSeaFiltAll.ais.targets.find((t) => t.mmsi === "574031006");
  assert.ok(phantomScenario, "Scenario-backed Open Sea Trial must include 574031006 SY PHANTOM AIS");
  assert.equal(phantomScenario.aisClass, "B", "Scenario-backed 574031006 must keep explicit meta.aisClass='B'");
  assert.equal(openSeaFiltAll.ais.displayedCount, 5, "Scenario-backed FILT all must display 5 AIS-enabled vessels");
  assert.equal(openSeaFiltA.ais.displayedCount, 4, "Scenario-backed FILT ['A'] must display 4 Class A vessels");
  assert.equal(openSeaFiltB.ais.displayedCount, 1, "Scenario-backed FILT ['B'] must display 1 Class B vessel (574031006)");
  assert.equal(openSeaFiltB.ais.targets[0].mmsi, "574031006");

  // (c) Scenario-backed FAR2127_CLUTTER_HARBOR_SCENARIO: 574021006 (PILOT BOAT 05, shipType 50) stays Class B via meta.aisClass
  const harbor = makeWorldAndBus(FAR2127_CLUTTER_HARBOR_SCENARIO);
  const harborAll = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    worldState: harbor.worldState,
    maritimeBus: harbor.maritimeBus,
    scenario: FAR2127_CLUTTER_HARBOR_SCENARIO,
    radarState: { rangeNm: 12, aisDisplayMode: "ALL" },
    simTick: 1,
  });
  const pilotBoat = harborAll.ais.targets.find((t) => t.mmsi === "574021006");
  assert.ok(pilotBoat, "Scenario-backed Clutter Harbor must include 574021006 PILOT BOAT 05");
  assert.equal(pilotBoat.shipType, 50);
  assert.equal(pilotBoat.aisClass, "B", "Scenario-backed 574021006 must keep explicit meta.aisClass='B'");

  // (d) Bus-only (no scenario) FAR2127_OPEN_SEA_TRIAL_SCENARIO FILT range/sector/class matrix + canonical JSON & determinism
  const runBusOnlyMatrix = () => {
    const resFilt24 = stepFar2127ArpaAis(
      { ...baseAis, ais: { ...baseAis.ais, displayMode: "FILT", filterRangeNm: 24 } },
      { worldState: openSea.worldState, maritimeBus: openSea.maritimeBus, radarState: { rangeNm: 12 }, simTick: 1 },
    );
    const resFilt2 = stepFar2127ArpaAis(
      { ...baseAis, ais: { ...baseAis.ais, displayMode: "FILT", filterRangeNm: 2 } },
      { worldState: openSea.worldState, maritimeBus: openSea.maritimeBus, radarState: { rangeNm: 12 }, simTick: 1 },
    );
    const resSector = stepFar2127ArpaAis(
      {
        ...baseAis,
        ais: {
          ...baseAis.ais,
          displayMode: "FILT",
          filterRangeNm: 24,
          filterSector: { enabled: true, startBrgDeg: 0, endBrgDeg: 90, bearingRef: "T", fullCircle: false },
        },
      },
      { worldState: openSea.worldState, maritimeBus: openSea.maritimeBus, radarState: { rangeNm: 12 }, simTick: 1 },
    );
    const resClassA = stepFar2127ArpaAis(
      { ...baseAis, ais: { ...baseAis.ais, displayMode: "FILT", filterRangeNm: 24, filterClasses: ["A"] } },
      { worldState: openSea.worldState, maritimeBus: openSea.maritimeBus, radarState: { rangeNm: 12 }, simTick: 1 },
    );
    const resClassB = stepFar2127ArpaAis(
      { ...baseAis, ais: { ...baseAis.ais, displayMode: "FILT", filterRangeNm: 24, filterClasses: ["B"] } },
      { worldState: openSea.worldState, maritimeBus: openSea.maritimeBus, radarState: { rangeNm: 12 }, simTick: 1 },
    );
    return { resFilt24, resFilt2, resSector, resClassA, resClassB };
  };

  const run1 = runBusOnlyMatrix();
  const run2 = runBusOnlyMatrix();
  assert.equal(run1.resFilt24.ais.displayedCount, 7, "Bus-only FILT 24 NM must display all 7 projected targets");
  assert.equal(run1.resFilt2.ais.displayedCount, 0, "Bus-only FILT 2 NM must filter out all distant targets");
  assert.equal(run1.resSector.ais.displayedCount, 3, "Bus-only FILT sector 0..90 deg T must display 3 in-sector targets");
  assert.equal(run1.resClassA.ais.displayedCount, 7, "Bus-only FILT ['A'] must retain all 7 targets");
  assert.equal(run1.resClassA.ais.displayedCount, run1.resFilt24.ais.displayedCount, "Bus-only resClassA must equal resFilt24");
  assert.equal(run1.resClassB.ais.displayedCount, 0, "Bus-only FILT ['B'] must display 0 targets");
  assert.ok(run1.resClassB.ais.displayedCount < run1.resClassA.ais.displayedCount, "resClassB must be strictly less than resClassA");

  assertJsonCanonical(openSeaFiltAll);
  assertJsonCanonical(harborAll);
  assertJsonCanonical(run1);
  assert.equal(JSON.stringify(run1), JSON.stringify(run2), "Bus-only FILT matrix must be bit-for-bit deterministic");

  // (e) C1-D1: Whitespace-padded explicit a.aisClass & prototype-inherited property rejection
  const inheritedTarget = Object.assign(
    Object.create({ aisClass: "B" }),
    { mmsi: "574880105", name: "PROTO CARGO", shipType: 70, lat: p5.lat, lon: p5.lon, sogKn: 10, cogDeg: 100, rcsSqm: 1200 },
  );
  const wsExplicitTargets = [
    { mmsi: "574880101", name: "WS CLASS B", shipType: 70, aisClass: " b ", lat: p1.lat, lon: p1.lon, sogKn: 8, cogDeg: 20, rcsSqm: 800 },
    { mmsi: "574880102", name: "WS CLASS A", shipType: 37, aisClass: " A ", lat: p2.lat, lon: p2.lon, sogKn: 6, cogDeg: 40, rcsSqm: 35 },
    { mmsi: "574880103", name: "WS ATON", shipType: 70, aisClass: " aton ", lat: p3.lat, lon: p3.lon, sogKn: 0, cogDeg: 60, rcsSqm: 50 },
    { mmsi: "574880104", name: "WS SART", shipType: 70, aisClass: "\tSART\n", lat: p4.lat, lon: p4.lon, sogKn: 0, cogDeg: 80, rcsSqm: 10 },
    inheritedTarget,
  ];
  const stWsExplicit = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    worldState: { simTick: 1, ownship: own, targets: wsExplicitTargets },
    maritimeBus: { simTick: 1, ownship: own, aisTargets: wsExplicitTargets },
    radarState: { rangeNm: 12, aisDisplayMode: "ALL" },
    simTick: 1,
  });
  const wsClassByMmsi = Object.fromEntries(stWsExplicit.ais.targets.map((t) => [t.mmsi, t.aisClass]));
  assert.equal(wsClassByMmsi["574880101"], "B", "whitespace-padded a.aisClass=' b ' on shipType 70 must resolve to 'B'");
  assert.equal(wsClassByMmsi["574880102"], "A", "whitespace-padded a.aisClass=' A ' on shipType 37 must resolve to 'A'");
  assert.equal(wsClassByMmsi["574880103"], "ATON", "whitespace-padded a.aisClass=' aton ' on shipType 70 must resolve to 'ATON'");
  assert.equal(wsClassByMmsi["574880104"], "SART", "whitespace-padded a.aisClass='\\tSART\\n' on shipType 70 must resolve to 'SART'");
  assert.equal(wsClassByMmsi["574880105"], "A", "prototype-inherited aisClass must be ignored by ownProp and default to 'A'");
  assertJsonCanonical(stWsExplicit);

  // (f) C1-D1 & C1-D2: Whitespace-padded meta.aisClass and empty/invalid a.aisClass fallthrough to scenario meta.aisClass
  const fallthroughScenario = {
    id: "unit-ais-class-fallthrough",
    traffic: [
      { mmsi: "574880201", name: "META WS B", shipType: 36, aisEnabled: true, aisClass: " b " },
      { mmsi: "574880202", name: "EMPTY FALLTHROUGH", shipType: 36, aisEnabled: true, aisClass: "B" },
      { mmsi: "574880203", name: "WS-ONLY FALLTHROUGH", shipType: 36, aisEnabled: true, aisClass: "B" },
      { mmsi: "574880204", name: "INVALID FALLTHROUGH", shipType: 36, aisEnabled: true, aisClass: "B" },
      { mmsi: "574880205", name: "NONSTR FALLTHROUGH", shipType: 36, aisEnabled: true, aisClass: "B" },
      { mmsi: "574880206", name: "EXPLICIT OVERRIDES META", shipType: 36, aisEnabled: true, aisClass: "B" },
      { mmsi: "574880207", name: "BOTH INVALID ST37", shipType: 37, aisEnabled: true, aisClass: "BAD_META" },
      { mmsi: "574880208", name: "BOTH INVALID ST36", shipType: 36, aisEnabled: true, aisClass: "BAD_META" },
    ],
  };
  const p8 = placeAt(10.5, 106.75, 160, 4.4);
  const fallthroughTargets = [
    { mmsi: "574880201", name: "META WS B", shipType: 36, lat: p1.lat, lon: p1.lon, sogKn: 5, cogDeg: 20, rcsSqm: 20 },
    { mmsi: "574880202", name: "EMPTY FALLTHROUGH", shipType: 36, aisClass: "", lat: p2.lat, lon: p2.lon, sogKn: 5, cogDeg: 40, rcsSqm: 20 },
    { mmsi: "574880203", name: "WS-ONLY FALLTHROUGH", shipType: 36, aisClass: "   \t ", lat: p3.lat, lon: p3.lon, sogKn: 5, cogDeg: 60, rcsSqm: 20 },
    { mmsi: "574880204", name: "INVALID FALLTHROUGH", shipType: 36, aisClass: "INVALID", lat: p4.lat, lon: p4.lon, sogKn: 5, cogDeg: 80, rcsSqm: 20 },
    { mmsi: "574880205", name: "NONSTR FALLTHROUGH", shipType: 36, aisClass: 42, lat: p5.lat, lon: p5.lon, sogKn: 5, cogDeg: 100, rcsSqm: 20 },
    { mmsi: "574880206", name: "EXPLICIT OVERRIDES META", shipType: 36, aisClass: " a ", lat: p6.lat, lon: p6.lon, sogKn: 5, cogDeg: 120, rcsSqm: 20 },
    { mmsi: "574880207", name: "BOTH INVALID ST37", shipType: 37, aisClass: "INVALID", lat: p7.lat, lon: p7.lon, sogKn: 5, cogDeg: 140, rcsSqm: 20 },
    { mmsi: "574880208", name: "BOTH INVALID ST36", shipType: 36, aisClass: "", lat: p8.lat, lon: p8.lon, sogKn: 5, cogDeg: 160, rcsSqm: 20 },
  ];
  const stFallthrough = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    worldState: { simTick: 1, ownship: own, targets: fallthroughTargets },
    maritimeBus: { simTick: 1, ownship: own, aisTargets: fallthroughTargets },
    scenario: fallthroughScenario,
    radarState: { rangeNm: 12, aisDisplayMode: "ALL" },
    simTick: 1,
  });
  const ftClassByMmsi = Object.fromEntries(stFallthrough.ais.targets.map((t) => [t.mmsi, t.aisClass]));
  assert.equal(ftClassByMmsi["574880201"], "B", "whitespace-padded meta.aisClass=' b ' on shipType 36 must resolve to 'B'");
  assert.equal(ftClassByMmsi["574880202"], "B", "empty a.aisClass='' must fall through to valid meta.aisClass='B'");
  assert.equal(ftClassByMmsi["574880203"], "B", "whitespace-only a.aisClass must fall through to valid meta.aisClass='B'");
  assert.equal(ftClassByMmsi["574880204"], "B", "invalid a.aisClass='INVALID' must fall through to valid meta.aisClass='B'");
  assert.equal(ftClassByMmsi["574880205"], "B", "non-string a.aisClass must fall through to valid meta.aisClass='B'");
  assert.equal(ftClassByMmsi["574880206"], "A", "valid trimmed a.aisClass=' a ' must still override meta.aisClass='B'");
  assert.equal(ftClassByMmsi["574880207"], "B", "invalid a.aisClass + invalid meta.aisClass on shipType 37 must fall back to 'B'");
  assert.equal(ftClassByMmsi["574880208"], "A", "empty a.aisClass + invalid meta.aisClass on shipType 36 must fall back to 'A'");
  assertJsonCanonical(stFallthrough);

  // Confirm without scenario meta, empty/invalid a.aisClass still falls back to inferredDefaultClass
  const noMetaTargets = [
    { mmsi: "574880211", name: "NOMETA EMPTY 37", shipType: 37, aisClass: "", lat: p1.lat, lon: p1.lon, sogKn: 5, cogDeg: 20, rcsSqm: 20 },
    { mmsi: "574880212", name: "NOMETA INVALID 37", shipType: 37, aisClass: "INVALID", lat: p2.lat, lon: p2.lon, sogKn: 5, cogDeg: 40, rcsSqm: 20 },
    { mmsi: "574880213", name: "NOMETA EMPTY 36", shipType: 36, aisClass: "", lat: p3.lat, lon: p3.lon, sogKn: 5, cogDeg: 60, rcsSqm: 20 },
    { mmsi: "574880214", name: "NOMETA INVALID 36", shipType: 36, aisClass: "INVALID", lat: p4.lat, lon: p4.lon, sogKn: 5, cogDeg: 80, rcsSqm: 20 },
  ];
  const stNoMeta = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    worldState: { simTick: 1, ownship: own, targets: noMetaTargets },
    maritimeBus: { simTick: 1, ownship: own, aisTargets: noMetaTargets },
    radarState: { rangeNm: 12, aisDisplayMode: "ALL" },
    simTick: 1,
  });
  const nmClassByMmsi = Object.fromEntries(stNoMeta.ais.targets.map((t) => [t.mmsi, t.aisClass]));
  assert.equal(nmClassByMmsi["574880211"], "B", "without meta, empty a.aisClass on shipType 37 must fall back to 'B'");
  assert.equal(nmClassByMmsi["574880212"], "B", "without meta, invalid a.aisClass on shipType 37 must fall back to 'B'");
  assert.equal(nmClassByMmsi["574880213"], "A", "without meta, empty a.aisClass on shipType 36 must fall back to 'A'");
  assert.equal(nmClassByMmsi["574880214"], "A", "without meta, invalid a.aisClass on shipType 36 must fall back to 'A'");
  assertJsonCanonical(stNoMeta);

  // (g) C1-D3: normalizeState state.ais.filterClasses whitespace & CLASS_A/CLASS_B parity with radarState.aisFilterClasses + empty [] preservation
  const filterFleet = [
    { mmsi: "574880301", name: "FLEET A", shipType: 70, aisClass: "A", lat: p1.lat, lon: p1.lon, sogKn: 8, cogDeg: 20, rcsSqm: 800 },
    { mmsi: "574880302", name: "FLEET B", shipType: 37, aisClass: "B", lat: p2.lat, lon: p2.lon, sogKn: 6, cogDeg: 40, rcsSqm: 40 },
    { mmsi: "574880303", name: "FLEET ATON", shipType: 70, aisClass: "ATON", lat: p3.lat, lon: p3.lon, sogKn: 0, cogDeg: 60, rcsSqm: 50 },
    { mmsi: "574880304", name: "FLEET SART", shipType: 70, aisClass: "SART", lat: p4.lat, lon: p4.lon, sogKn: 0, cogDeg: 80, rcsSqm: 15 },
  ];
  const fleetWorld = { simTick: 1, ownship: own, targets: filterFleet };
  const fleetBus = { simTick: 1, ownship: own, aisTargets: filterFleet };
  const runFilterParity = () => {
    const stStateWsB = stepFar2127ArpaAis(
      { ...baseAis, ais: { ...baseAis.ais, displayMode: "FILT", filterRangeNm: 24, filterClasses: [" b "] } },
      { worldState: fleetWorld, maritimeBus: fleetBus, radarState: { rangeNm: 12 }, simTick: 1 },
    );
    const stRadarWsB = stepFar2127ArpaAis(
      { ...baseAis, ais: { ...baseAis.ais, displayMode: "FILT", filterRangeNm: 24 } },
      { worldState: fleetWorld, maritimeBus: fleetBus, radarState: { rangeNm: 12, aisFilterClasses: [" b "] }, simTick: 1 },
    );
    const stStateClassAB = stepFar2127ArpaAis(
      { ...baseAis, ais: { ...baseAis.ais, displayMode: "FILT", filterRangeNm: 24, filterClasses: [" class_a ", " class_b ", " a "] } },
      { worldState: fleetWorld, maritimeBus: fleetBus, radarState: { rangeNm: 12 }, simTick: 1 },
    );
    const stRadarClassAB = stepFar2127ArpaAis(
      { ...baseAis, ais: { ...baseAis.ais, displayMode: "FILT", filterRangeNm: 24 } },
      { worldState: fleetWorld, maritimeBus: fleetBus, radarState: { rangeNm: 12, aisFilterClasses: [" class_a ", " class_b ", " a "] }, simTick: 1 },
    );
    const stStateEmpty = stepFar2127ArpaAis(
      { ...baseAis, ais: { ...baseAis.ais, displayMode: "FILT", filterRangeNm: 24, filterClasses: [] } },
      { worldState: fleetWorld, maritimeBus: fleetBus, radarState: { rangeNm: 12 }, simTick: 1 },
    );
    const stRadarEmpty = stepFar2127ArpaAis(
      { ...baseAis, ais: { ...baseAis.ais, displayMode: "FILT", filterRangeNm: 24 } },
      { worldState: fleetWorld, maritimeBus: fleetBus, radarState: { rangeNm: 12, aisFilterClasses: [] }, simTick: 1 },
    );
    return { stStateWsB, stRadarWsB, stStateClassAB, stRadarClassAB, stStateEmpty, stRadarEmpty };
  };

  const fp1 = runFilterParity();
  const fp2 = runFilterParity();
  assert.deepEqual(fp1.stStateWsB.ais.filterClasses, ["B"], "state.ais.filterClasses [' b '] must normalize to ['B']");
  assert.deepEqual(fp1.stRadarWsB.ais.filterClasses, ["B"], "radarState.aisFilterClasses [' b '] must normalize to ['B']");
  assert.deepEqual(fp1.stStateWsB.ais.targets.map((t) => t.mmsi), ["574880302"]);
  assert.equal(JSON.stringify(fp1.stStateWsB), JSON.stringify(fp1.stRadarWsB), "state.ais.filterClasses [' b '] must match radarState.aisFilterClasses [' b '] bit-for-bit");

  assert.deepEqual(fp1.stStateClassAB.ais.filterClasses, ["A", "B"], "state.ais.filterClasses [' class_a ', ' class_b ', ' a '] must map & dedupe to ['A', 'B']");
  assert.deepEqual(fp1.stStateClassAB.ais.targets.map((t) => t.mmsi), ["574880301", "574880302"]);
  assert.equal(JSON.stringify(fp1.stStateClassAB), JSON.stringify(fp1.stRadarClassAB), "state.ais.filterClasses CLASS_A/CLASS_B must match radarState.aisFilterClasses bit-for-bit");

  assert.deepEqual(fp1.stStateEmpty.ais.filterClasses, [], "explicit state.ais.filterClasses [] must stay []");
  assert.equal(fp1.stStateEmpty.ais.displayedCount, 0, "explicit state.ais.filterClasses [] must filter out all safe unselected targets");
  assert.equal(JSON.stringify(fp1.stStateEmpty), JSON.stringify(fp1.stRadarEmpty), "explicit empty filterClasses [] must match radarState.aisFilterClasses [] bit-for-bit");

  assertJsonCanonical(fp1);
  assert.equal(JSON.stringify(fp1), JSON.stringify(fp2), "filterClasses normalization parity suite must be bit-for-bit deterministic");
});

test("Group 21: stress1000Ais anchors to initial scenario.ownship and propagates linearly with simTick without teleporting", () => {
  const scenario = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  const w0 = initialMaritimeWorldState(scenario);
  const b0 = projectMaritimeSensorBus(scenario, w0);

  let w120 = w0;
  for (let t = 0; t < 120; t++) {
    w120 = advanceMaritimeWorld(scenario, w120, 1);
  }
  const b120 = projectMaritimeSensorBus(scenario, w120);
  // Sanity: ownship actually steamed significantly north over 120s (~0.467 NM = ~0.0078 deg)
  assert.ok(Math.abs(w120.ownship.lat - w0.ownship.lat) > 0.006, "ownship must advance over 120 ticks");

  const st0 = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    worldState: w0,
    maritimeBus: b0,
    scenario,
    radarState: { speedSource: "GPS", aisDisplayMode: "ALL", aisFilterRangeNm: 96, rangeNm: 96 },
    fixtures: { stress1000Ais: true },
    simTick: 0,
  });
  const st120 = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    worldState: w120,
    maritimeBus: b120,
    scenario,
    radarState: { speedSource: "GPS", aisDisplayMode: "ALL", aisFilterRangeNm: 96, rangeNm: 96 },
    fixtures: { stress1000Ais: true },
    simTick: 120,
  });

  // Also test with ownship artificially displaced by (+0.05 deg lat, +0.05 deg lon) at same simTick=120
  const shiftedOwn = {
    ...w120.ownship,
    lat: Number((w120.ownship.lat + 0.05).toFixed(6)),
    lon: Number((w120.ownship.lon + 0.05).toFixed(6)),
  };
  const st120Shifted = stepFar2127ArpaAis(initialFar2127ArpaAisState(), {
    worldState: { ...w120, ownship: shiftedOwn },
    maritimeBus: { ...b120, ownship: shiftedOwn },
    scenario,
    radarState: { speedSource: "GPS", aisDisplayMode: "ALL", aisFilterRangeNm: 96, rangeNm: 96 },
    fixtures: { stress1000Ais: true },
    simTick: 120,
  });

  assert.ok(st0.ais.totalReceived >= 1020);
  assert.equal(st0.ais.targets.length, 1000);
  assert.equal(st120.ais.targets.length, 1000);
  assert.equal(st120.ais.targetFull, true);
  assert.equal(st120.alarms.queue.some((a) => a.id === "aisFull"), true);

  const byMmsi0 = new Map(st0.ais.targets.map((t) => [t.mmsi, t]));
  const byMmsi120 = new Map(st120.ais.targets.map((t) => [t.mmsi, t]));
  const byMmsiShifted = new Map(st120Shifted.ais.targets.map((t) => [t.mmsi, t]));

  const DEG_RAD = Math.PI / 180;
  let verifiedCount = 0;
  for (const [mmsi, t0] of byMmsi0.entries()) {
    if (!mmsi.startsWith("57491")) continue;
    const t120 = byMmsi120.get(mmsi);
    const tShift = byMmsiShifted.get(mmsi);
    if (!t120 || !tShift) continue;

    // 1. Live ownship position shift MUST NOT teleport stress AIS target world coordinates
    assert.equal(tShift.lat, t120.lat, `stress AIS ${mmsi} lat must not teleport with live ownship`);
    assert.equal(tShift.lon, t120.lon, `stress AIS ${mmsi} lon must not teleport with live ownship`);

    // 2. Position at simTick=120 must match deterministic linear propagation from simTick=0 along own COG/SOG
    const dtHr = 120 / 3600;
    const distNm = t0.sogKn * dtHr;
    const cogRad = t0.cogDeg * DEG_RAD;
    const expLat = t0.lat + (distNm * Math.cos(cogRad)) / 60;
    const meanCos = Math.max(0.1, Math.cos(((t0.lat + expLat) * 0.5) * DEG_RAD));
    const expLon = t0.lon + (distNm * Math.sin(cogRad)) / (60 * meanCos);
    assert.ok(
      Math.abs(t120.lat - expLat) < 1e-4,
      `stress AIS ${mmsi} lat propagation mismatch: got ${t120.lat}, expected ${expLat.toFixed(6)}`
    );
    assert.ok(
      Math.abs(t120.lon - expLon) < 1e-4,
      `stress AIS ${mmsi} lon propagation mismatch: got ${t120.lon}, expected ${expLon.toFixed(6)}`
    );
    // 3. Target with non-zero SOG must actually move over 120s
    if (t0.sogKn >= 4) {
      assert.ok(
        Math.hypot(t120.lat - t0.lat, t120.lon - t0.lon) > 0.001,
        `stress AIS ${mmsi} (sog=${t0.sogKn}kn) must propagate over 120s`
      );
    }
    verifiedCount++;
    if (verifiedCount >= 25) break;
  }
  assert.ok(verifiedCount >= 25, `expected >= 25 verified stress AIS targets, got ${verifiedCount}`);
  assertJsonCanonical(st120, "stress1000Ais_t120");
});

