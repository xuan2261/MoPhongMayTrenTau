/**
 * Tier 1 Opaque-Box E2E Suite 5: IMO ARPA/TT (100 Targets, AZ1/AZ2), Vectors & Past Posn,
 * Reference Targets (REF/R), Multi-Target Data Boxes & Sortable Target List,
 * Trial Maneuver (STATIC/DYNAMIC), AIS (1000 Targets) & TT/AIS [FUSION].
 * Covers T1-127..T1-162 (36 tests: F25:6, F26:5, F27:5, F28:5, F29:5, F30:5, F31:5).
 * STRICT OPAQUE-BOX: ZERO top-level imports of src/devices/far2127/* or web/far2127/*.
 */
import assert from "node:assert/strict";
import {
  loadAdapter,
  loadArpaAis,
  loadModel,
  loadScenarios,
  loadSpec,
} from "./helpers/module-loader.mjs";
import {
  advanceMaritimeWorld,
  asBool,
  assertCanonicalJsonValue,
  createFarBridgeDriver,
  deepCloneFreeze,
  fingerprint,
  getAisInfo,
  getArpaInfo,
  getPowerMode,
  getPresentationInfo,
  getRangeInfo,
  getTrialInfo,
  initialMaritimeWorldState,
  projectMaritimeSensorBus,
} from "./helpers/session-driver.mjs";
import {
  buildSyntheticFarScenario,
  computeEncounterKinematics,
  normalizeDeg360,
  offsetLatLon,
  predictDynamicTrialManeuver,
  predictStaticTrialManeuver,
} from "./helpers/signal-oracle.mjs";

export const TIER = 1;
export const SUITE = "tier1-arpa-ais-trial-fusion";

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

function extractAisTargets(st) {
  const list = st?.aisTargets ?? st?.ais?.targets ?? st?.ais?.list ?? [];
  assert.ok(Array.isArray(list), "AIS targets must be an Array");
  return list;
}

function extractRefTargets(st) {
  if (Array.isArray(st?.refTargets)) return st.refTargets;
  if (Array.isArray(st?.referenceTargets)) return st.referenceTargets;
  return extractArpaTargets(st).filter(t => t && asBool(t.isRef ?? t.ref ?? t.refTarget, false));
}

function extractAlarms(st) {
  const raw = st?.alarms?.queue ?? st?.alarms?.active ?? (Array.isArray(st?.alarms) ? st.alarms : null) ?? st?.activeAlarms ?? [];
  return Array.isArray(raw) ? raw : [];
}

function extractTrialPredictions(res) {
  if (Array.isArray(res)) return res;
  if (!res || typeof res !== "object") return [];
  if (Array.isArray(res.targets)) return res.targets;
  if (Array.isArray(res.predictions)) return res.predictions;
  if (Array.isArray(res.trialTargets)) return res.trialTargets;
  const combined = [];
  if (Array.isArray(res.arpaPredictions)) combined.push(...res.arpaPredictions);
  else if (Array.isArray(res.arpaTargets)) combined.push(...res.arpaTargets);
  if (Array.isArray(res.aisPredictions)) combined.push(...res.aisPredictions);
  else if (Array.isArray(res.aisTargets)) combined.push(...res.aisTargets);
  return combined;
}

function getTargetId(t) {
  return t?.id ?? t?.targetId ?? t?.ttId ?? t?.trackId ?? null;
}

function pickFinite(...vals) {
  for (const v of vals) {
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return null;
}

function makeAcquireParams(ownship, target, simTick = 0, extra = {}) {
  const enc = computeEncounterKinematics(ownship, target);
  return {
    targetId: target.mmsi,
    mmsi: target.mmsi,
    contactId: `tgt-${target.mmsi}`,
    bearingDeg: enc.bearingDeg,
    rangeNm: enc.rangeNm,
    lat: target.lat,
    lon: target.lon,
    manual: true,
    source: "MANUAL",
    simTick,
    ...extra,
  };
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
    pastPosn: "OFF",
    pastPosnIntervalSec: 0,
    pastPosnCount: 5,
    aisEnabled: true,
    ais: {
      enabled: true,
      maxRangeNm: 24,
      rangeFilterNm: 24,
      sectorFilter: null,
      classFilter: "ALL",
      scaledOutline: true,
    },
    fusionEnabled: false,
    fusionPriority: "TT",
    fusion: {
      enabled: false,
      priority: "TT",
      rangeGateNm: 0.3,
      bearingGateDeg: 5,
      speedGateKn: 3,
    },
    headingValid: true,
    speedValid: true,
    speedSource: "LOG",
    ...overrides,
  };
}

function isTrackingStatus(t) {
  const s = String(t?.status ?? t?.state ?? "").trim().toUpperCase();
  return s === "TRACKING" || s === "TRACKED" || s === "STEADY" || s === "ACTIVE" || s === "DANGEROUS" || s === "T";
}

function stabilizeTracks(arpaMod, st0, scen, ws0, radarState, {fastArpaAcq = true, maxTicks = 12} = {}) {
  let st = st0;
  let ws = ws0;
  let bus = projectMaritimeSensorBus(scen, ws);
  let ticksUsed = 0;
  for (let tick = 1; tick <= maxTicks; tick++) {
    ws = advanceMaritimeWorld(scen, ws, 1);
    bus = projectMaritimeSensorBus(scen, ws);
    st = unwrapArpaState(arpaMod.stepFar2127ArpaAis(st, {
      worldState: ws,
      maritimeBus: bus,
      radarState,
      shadowedTargetIds: [],
      fixtures: {fastArpaAcq},
      simTick: tick,
    }));
    ticksUsed = tick;
    const tracks = extractArpaTargets(st);
    if (tracks.length > 0 && tracks.every(isTrackingStatus)) {
      break;
    }
  }
  return {st, ws, bus, ticksUsed};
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
    enc,
  };
}

function isTargetFused(t, st) {
  if (!t) return false;
  if (asBool(t.fused ?? t.isFused ?? t.associated ?? t.fusion?.associated ?? t.fusion?.fused, false)) return true;
  if (t.associatedMmsi || t.fusedMmsi || t.associatedTargetId || t.fusedTargetId) return true;
  const pairs = st?.fusedPairs ?? st?.associations ?? st?.fusion?.pairs ?? [];
  if (Array.isArray(pairs) && pairs.length > 0) return true;
  return false;
}

function normVectorMode(mode) {
  const s = String(mode ?? "").trim().toUpperCase();
  if (s === "T" || s.startsWith("TRUE")) return "TRUE";
  if (s === "R" || s.startsWith("REL")) return "REL";
  return s;
}

export const TESTS = [
  // =========================================================================
  // Feature F25: IMO ARPA / TT (100 Targets, Manual & AZ1/AZ2 Auto-Acq)
  // =========================================================================
  {
    id: "T1-127",
    name: "Manual ARPA Acquisition Assigns Sequential IDs (T01..T03) with Pure Immutable JSON State",
    features: ["F25"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 10,
        targets: [
          {mmsi: "574925001", name: "ALPHA VESSEL", azDeg: 20, rangeNm: 3.0, cogDeg: 180, sogKn: 12},
          {mmsi: "574925002", name: "BRAVO VESSEL", azDeg: 75, rangeNm: 4.5, cogDeg: 250, sogKn: 14},
          {mmsi: "574925003", name: "CHARLIE VESSEL", azDeg: 310, rangeNm: 6.0, cogDeg: 130, sogKn: 9},
        ],
      });
      const ws = initialMaritimeWorldState(scen);
      const s0 = deepCloneFreeze(unwrapArpaState(arpaMod.initialFar2127ArpaAisState(), "initialArpaAisState"));
      assert.equal(extractArpaTargets(s0).length, 0, "Initial ARPA state must have 0 targets");

      let st = s0;
      for (let i = 0; i < 3; i++) {
        st = unwrapArpaState(
          arpaMod.acquireFar2127ArpaTarget(st, ws, makeAcquireParams(ws.ownship, ws.targets[i], 0)),
          `acquireStep${i + 1}`,
        );
      }

      // s0 must remain completely untouched
      assert.equal(extractArpaTargets(s0).length, 0, "acquireFar2127ArpaTarget must never mutate prior state");
      const tracks = extractArpaTargets(st);
      assert.equal(tracks.length, 3, `Expected 3 acquired ARPA targets, got ${tracks.length}`);

      const ids = tracks.map(getTargetId);
      assert.equal(new Set(ids).size, 3, `Acquired targets must receive 3 unique IDs, got [${ids.join(", ")}]`);
      for (const id of ids) {
        assert.ok(
          /^(?:T0?[1-3]|[1-3])$/i.test(String(id)),
          `Sequential ARPA target ID must follow T01..T03 (or 1..3), got "${String(id)}"`,
        );
      }
      const cap = pickFinite(st.maxTargets, st.capacity, st.tt?.maxTargets, st.tt?.capacity);
      if (cap !== null) {
        assert.ok(cap > 0 && cap <= 100, `ARPA capacity must respect 100-target IMO cap, got ${cap}`);
      }
    },
  },

  {
    id: "T1-128",
    name: "ARPA Track Stabilization Lifecycle (Acquiring -> Tracking) Under Normal & fastArpaAcq Ticks",
    features: ["F25"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 10,
        targets: [
          {mmsi: "574925011", name: "STEADY CROSSER", azDeg: 40, rangeNm: 4.0, cogDeg: 240, sogKn: 12},
        ],
      });
      const radarState = makeRadarState();

      // Path A: fastArpaAcq stabilization (<= 5 ticks per AF-08)
      const wsFast0 = initialMaritimeWorldState(scen);
      let stFast = unwrapArpaState(arpaMod.initialFar2127ArpaAisState());
      stFast = unwrapArpaState(arpaMod.acquireFar2127ArpaTarget(
        stFast,
        wsFast0,
        makeAcquireParams(wsFast0.ownship, wsFast0.targets[0], 0, {fastArpaAcq: true}),
      ));
      const fastRes = stabilizeTracks(arpaMod, stFast, scen, wsFast0, radarState, {fastArpaAcq: true, maxTicks: 8});
      const fastTrack = extractArpaTargets(fastRes.st)[0];
      assert.equal(isTrackingStatus(fastTrack), true, `fastArpaAcq track must stabilize to TRACKING, got status=${fastTrack?.status}`);
      assert.ok(fastRes.ticksUsed <= 6, `fastArpaAcq should stabilize rapidly (<=6 ticks), took ${fastRes.ticksUsed}`);

      // Verify full stabilized kinematics fields
      for (const [label, val] of [
        ["rangeNm", pickFinite(fastTrack.rangeNm, fastTrack.range)],
        ["bearingDeg", pickFinite(fastTrack.bearingDeg, fastTrack.bearing)],
        ["cogDeg", pickFinite(fastTrack.cogDeg, fastTrack.courseDeg, fastTrack.cseDeg)],
        ["sogKn", pickFinite(fastTrack.sogKn, fastTrack.speedKn, fastTrack.spdKn)],
        ["cpaNm", pickFinite(fastTrack.cpaNm, fastTrack.cpa)],
        ["tcpaMin", pickFinite(fastTrack.tcpaMin, fastTrack.tcpa)],
      ]) {
        assert.ok(val !== null, `Stabilized ARPA track missing finite ${label}: ${JSON.stringify(fastTrack)}`);
      }

      // Path B: Normal-rate stabilization (<= 35 ticks per AF-08)
      const wsNorm0 = initialMaritimeWorldState(scen);
      let stNorm = unwrapArpaState(arpaMod.initialFar2127ArpaAisState());
      stNorm = unwrapArpaState(arpaMod.acquireFar2127ArpaTarget(
        stNorm,
        wsNorm0,
        makeAcquireParams(wsNorm0.ownship, wsNorm0.targets[0], 0),
      ));
      const normRes = stabilizeTracks(arpaMod, stNorm, scen, wsNorm0, radarState, {fastArpaAcq: false, maxTicks: 35});
      const normTrack = extractArpaTargets(normRes.st)[0];
      assert.equal(isTrackingStatus(normTrack), true, `Normal ARPA track must stabilize within 35 ticks, got status=${normTrack?.status}`);
      assert.ok(fastRes.ticksUsed <= normRes.ticksUsed, `fastArpaAcq (${fastRes.ticksUsed}) must stabilize at least as fast as normal (${normRes.ticksUsed})`);
    },
  },

  {
    id: "T1-129",
    name: "ARPA CPA, TCPA, BCR & BCT Math Verified Against Independent Signal Oracle (Head-On, Ahead & Astern)",
    features: ["F25"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const ownLat = 10.5;
      const ownLon = 106.75;
      const aheadAz = (Math.atan2(4, 5) * 180) / Math.PI;
      const asternAz = (Math.atan2(4, 3) * 180) / Math.PI;
      const scen = buildSyntheticFarScenario({
        ownshipLat: ownLat,
        ownshipLon: ownLon,
        ownshipHdgDeg: 0,
        ownshipSogKn: 10,
        targets: [
          {mmsi: "574925101", name: "HEAD ON", azDeg: 0, rangeNm: 6.0, cogDeg: 180, sogKn: 10},
          {mmsi: "574925102", name: "CROSS AHEAD", azDeg: aheadAz, rangeNm: Math.hypot(4, 5), cogDeg: 270, sogKn: 10},
          {mmsi: "574925103", name: "CROSS ASTERN", azDeg: asternAz, rangeNm: 5.0, cogDeg: 270, sogKn: 10},
        ],
      });
      const ws0 = initialMaritimeWorldState(scen);
      let st = unwrapArpaState(arpaMod.initialFar2127ArpaAisState());
      for (const tgt of ws0.targets) {
        st = unwrapArpaState(arpaMod.acquireFar2127ArpaTarget(
          st,
          ws0,
          makeAcquireParams(ws0.ownship, tgt, 0, {fastArpaAcq: true}),
        ));
      }
      const {st: stReady, ws} = stabilizeTracks(arpaMod, st, scen, ws0, makeRadarState(), {fastArpaAcq: true, maxTicks: 10});
      const tracks = extractArpaTargets(stReady);
      assert.equal(tracks.length, 3, "All 3 geometry targets must remain tracked");

      for (let i = 0; i < 3; i++) {
        const wsTgt = ws.targets[i];
        const oracle = computeEncounterKinematics(ws.ownship, wsTgt);
        const track = tracks.find(t => t.mmsi === wsTgt.mmsi || t.contactId === `tgt-${wsTgt.mmsi}`) ?? tracks[i];
        assert.equal(isTrackingStatus(track), true, `Track ${wsTgt.name} must be TRACKING`);

        const cpa = pickFinite(track.cpaNm, track.cpa);
        const tcpa = pickFinite(track.tcpaMin, track.tcpa);
        const bcr = pickFinite(track.bcrNm, track.bcr);
        const bct = pickFinite(track.bctMin, track.bct);

        assert.ok(cpa !== null && Math.abs(cpa - oracle.cpaNm) <= 0.02, `${wsTgt.name} CPA ${cpa} vs oracle ${oracle.cpaNm}`);
        assert.ok(tcpa !== null && Math.abs(tcpa - oracle.tcpaMin) <= 0.15, `${wsTgt.name} TCPA ${tcpa} vs oracle ${oracle.tcpaMin}`);
        assert.ok(bct !== null && Math.abs(bct - oracle.bctMin) <= 0.15, `${wsTgt.name} BCT ${bct} vs oracle ${oracle.bctMin}`);

        if (oracle.crossingSide === "ASTERN") {
          // TEST_INFRA.md §6.8 astern BCR rule: signed negative OR positive with crossingSide="ASTERN"
          assert.ok(bcr !== null, `${wsTgt.name} astern crossing must report finite BCR`);
          const signedOk = Math.abs(bcr - oracle.bcrNm) <= 0.02;
          const absWithSideOk = Math.abs(bcr - oracle.bcrAbsNm) <= 0.02
            && String(track.crossingSide ?? track.bcrSide ?? "").toUpperCase().includes("ASTERN");
          assert.ok(signedOk || absWithSideOk, `${wsTgt.name} astern BCR ${bcr} vs oracle ${oracle.bcrNm}`);
        } else {
          assert.ok(bcr !== null && Math.abs(bcr - oracle.bcrNm) <= 0.02, `${wsTgt.name} BCR ${bcr} vs oracle ${oracle.bcrNm}`);
        }
      }
    },
  },

  {
    id: "T1-130",
    name: "AZ1 & AZ2 Independent Auto-Acquisition Annular Zones Acquire Intruders & Ignore Outside Contacts",
    features: ["F25"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        targets: [
          {mmsi: "574925201", name: "AZ1 INTRUDER", azDeg: 45, rangeNm: 2.5, cogDeg: 225, sogKn: 0},
          {mmsi: "574925202", name: "AZ2 INTRUDER", azDeg: 220, rangeNm: 5.0, cogDeg: 40, sogKn: 0},
          {mmsi: "574925203", name: "OUTSIDE CONTACT", azDeg: 120, rangeNm: 8.0, cogDeg: 90, sogKn: 0},
        ],
      });
      const ws = initialMaritimeWorldState(scen);
      const bus = projectMaritimeSensorBus(scen, ws);
      const radarState = makeRadarState({
        az1: {enabled: true, active: true, innerNm: 1.5, outerNm: 3.5, startBrgDeg: 30, endBrgDeg: 60, startDeg: 30, endDeg: 60},
        az2: {enabled: true, active: true, innerNm: 4.0, outerNm: 6.5, startBrgDeg: 200, endBrgDeg: 240, startDeg: 200, endDeg: 240},
      });

      let st = unwrapArpaState(arpaMod.initialFar2127ArpaAisState());
      for (let tick = 1; tick <= 3; tick++) {
        st = unwrapArpaState(arpaMod.stepFar2127ArpaAis(st, {
          worldState: ws,
          maritimeBus: bus,
          radarState,
          shadowedTargetIds: [],
          fixtures: {fastArpaAcq: true},
          simTick: tick,
        }));
      }

      const tracks = extractArpaTargets(st);
      assert.equal(tracks.length, 2, `AZ1+AZ2 must auto-acquire exactly the 2 inside contacts, got ${tracks.length}`);
      const mmsis = new Set(tracks.map(t => t.mmsi ?? String(t.contactId ?? "").replace(/^tgt-/, "")));
      assert.equal(mmsis.has("574925201"), true, "AZ1 intruder must be auto-acquired");
      assert.equal(mmsis.has("574925202"), true, "AZ2 intruder must be auto-acquired");
      assert.equal(mmsis.has("574925203"), false, "Contact outside AZ1 and AZ2 must NOT be auto-acquired");
    },
  },

  {
    id: "T1-131",
    name: "Single Target Cancel (cancelFar2127ArpaTarget) & Cancel-All (ALL / target_cancel Hold)",
    features: ["F25"],
    edgeCases: [],
    async run() {
      const [arpaMod, {FAR2127_SCREEN_GEOMETRY}, {FAR2127_ADAPTER}] = await Promise.all([
        loadArpaAis(),
        loadSpec(),
        loadAdapter(),
      ]);
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        targets: [
          {mmsi: "574925301", name: "CANCEL ONE", azDeg: 30, rangeNm: 2.5, cogDeg: 180, sogKn: 8},
          {mmsi: "574925302", name: "CANCEL TWO", azDeg: 110, rangeNm: 3.0, cogDeg: 270, sogKn: 8},
          {mmsi: "574925303", name: "CANCEL THREE", azDeg: 250, rangeNm: 3.5, cogDeg: 90, sogKn: 8},
        ],
      });

      // Part 1: Pure arpa-ais.mjs single cancel & cancel-all
      const ws = initialMaritimeWorldState(scen);
      let st = unwrapArpaState(arpaMod.initialFar2127ArpaAisState());
      for (const tgt of ws.targets) {
        st = unwrapArpaState(arpaMod.acquireFar2127ArpaTarget(st, ws, makeAcquireParams(ws.ownship, tgt, 0)));
      }
      assert.equal(extractArpaTargets(st).length, 3);
      const firstId = getTargetId(extractArpaTargets(st)[0]);
      st = unwrapArpaState(arpaMod.cancelFar2127ArpaTarget(st, firstId));
      const remaining = extractArpaTargets(st);
      assert.equal(remaining.length, 2, "Single cancel must leave exactly 2 tracks");
      assert.equal(remaining.some(t => getTargetId(t) === firstId), false, "Cancelled target ID must be removed");

      st = unwrapArpaState(arpaMod.cancelFar2127ArpaTarget(st, "ALL"));
      assert.equal(extractArpaTargets(st).length, 0, 'cancelFar2127ArpaTarget(st, "ALL") must remove all tracks');

      // Part 2: FAR2127_ADAPTER short (<=1200ms) vs long (>1200ms) target_cancel hold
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

      for (let i = 0; i < 3; i++) {
        const w = drv.world();
        const px = targetToPpiPixel(FAR2127_SCREEN_GEOMETRY, w.ownship, w.targets[i], getRangeInfo(drv).rangeNm, getPresentationInfo(drv).presentationMode);
        drv.touch(px.x, px.y, "move");
        drv.press("acq");
      }
      drv.tick(3);
      assert.equal(getArpaInfo(drv).count, 3, "Adapter must hold 3 acquired targets before cancel test");

      // Move cursor to first target and issue short target_cancel (200ms <= 1200ms)
      const wNow = drv.world();
      const px0 = targetToPpiPixel(FAR2127_SCREEN_GEOMETRY, wNow.ownship, wNow.targets[0], getRangeInfo(drv).rangeNm, getPresentationInfo(drv).presentationMode);
      drv.touch(px0.x, px0.y, "move");
      drv.holdPress("target_cancel", 200);
      assert.equal(getArpaInfo(drv).count, 2, "Short target_cancel (200ms <= 1200ms) must cancel 1 target");

      // Long target_cancel (1400ms > 1200ms threshold) cancels ALL remaining targets
      drv.holdPress("target_cancel", 1400);
      assert.equal(getArpaInfo(drv).count, 0, "Long target_cancel (1400ms > 1200ms) must cancel all remaining targets");

      drv.assertCanonicalState();
    },
  },

  {
    id: "T1-132",
    name: "End-to-End ARPA Acquisition via FAR2127_ADAPTER Trackball + acq Key with Dangerous CPA Flag & Replay",
    features: ["F25"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_GEOMETRY, hitTestFar2127Screen}, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const scen = FAR2127_SCENARIOS.find(s => s.id === "far2127-open-sea-trial") ?? FAR2127_SCENARIOS[2];
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv, {useSkipWarmup: true});
      drv.fixture("fastArpaAcq", true);

      const scaleNm = getRangeInfo(drv).rangeNm;
      const w = drv.world();
      // Select closest closing target within active scale
      const ranked = w.targets
        .map(t => ({t, enc: computeEncounterKinematics(w.ownship, t)}))
        .filter(item => item.enc.rangeNm > 0.2 && item.enc.rangeNm < scaleNm * 0.9)
        .sort((a, b) => a.enc.cpaNm - b.enc.cpaNm);
      assert.ok(ranked.length >= 1, "far2127-open-sea-trial must contain targets inside active range scale");

      const chosen = ranked[0];
      const px = targetToPpiPixel(FAR2127_SCREEN_GEOMETRY, w.ownship, chosen.t, scaleNm, getPresentationInfo(drv).presentationMode);
      assert.equal(hitTestFar2127Screen(px.x, px.y).region, "ppi");
      drv.touch(px.x, px.y, "move");
      drv.press("acq");
      drv.tick(6);

      const arpa = getArpaInfo(drv);
      assert.ok(arpa.count >= 1 && arpa.targets.length >= 1, "Trackball + acq must acquire target in FAR2127_ADAPTER");
      const trk = arpa.targets[0];
      assert.equal(isTrackingStatus(trk), true, `Acquired target must reach TRACKING, got ${trk.status}`);
      assert.ok(pickFinite(trk.cpaNm, trk.cpa) !== null && pickFinite(trk.tcpaMin, trk.tcpa) !== null, "Tracked target must expose finite CPA/TCPA");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // =========================================================================
  // Feature F26: ARPA/AIS Vectors (TRUE/REL, OFF/30s/1-60m) & Past Positions
  // =========================================================================
  {
    id: "T1-133",
    name: "ARPA/AIS Vector Mode Toggle (TRUE vs REL) via vector_mode Key & SXGA tt_vector Box",
    features: ["F26"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_BOXES}, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[2]});
      bootToTx(drv);

      const m0 = normVectorMode(getArpaInfo(drv).vectorMode);
      assert.ok(m0 === "TRUE" || m0 === "REL", `Initial vectorMode must be TRUE or REL, got ${getArpaInfo(drv).vectorMode}`);

      drv.press("vector_mode");
      const m1 = normVectorMode(getArpaInfo(drv).vectorMode);
      assert.ok(m1 === "TRUE" || m1 === "REL");
      assert.notEqual(m1, m0, "vector_mode key must toggle between TRUE and REL");

      drv.press("vector_mode");
      const m2 = normVectorMode(getArpaInfo(drv).vectorMode);
      assert.equal(m2, m0, "Second vector_mode press must restore original vector mode");

      const beforeBox = fingerprint({mode: getArpaInfo(drv).vectorMode, time: getArpaInfo(drv).vectorTimeMin});
      drv.clickScreenBox("tt_vector", FAR2127_SCREEN_BOXES);
      const afterBox = fingerprint({mode: getArpaInfo(drv).vectorMode, time: getArpaInfo(drv).vectorTimeMin});
      assert.notEqual(afterBox, beforeBox, "Clicking SXGA tt_vector box must update vector mode or vector time");

      drv.assertCanonicalState();
    },
  },

  {
    id: "T1-134",
    name: "Vector Time Preset Cycling (OFF, 30s, 1, 2, 3, 4, 5, 6, 12, 15 min) via vector_time Key",
    features: ["F26"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([loadAdapter(), loadScenarios()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[2]});
      bootToTx(drv);

      const validPresets = new Set([0, 0.5, 1, 2, 3, 4, 5, 6, 12, 15, 30, 60]);
      const visited = new Set();
      const t0 = getArpaInfo(drv).vectorTimeMin;
      if (t0 !== null) visited.add(t0);

      for (let i = 0; i < 12; i++) {
        drv.press("vector_time");
        const val = getArpaInfo(drv).vectorTimeMin;
        assert.ok(typeof val === "number" && Number.isFinite(val) && val >= 0 && val <= 60, `vectorTimeMin out of [0, 60]: ${val}`);
        assert.equal(validPresets.has(val), true, `vector_time stepped to non-standard preset ${val} min`);
        visited.add(val);
      }

      assert.ok(visited.size >= 5, `vector_time must cycle through >= 5 distinct FAR-2127 presets, visited [${[...visited].join(", ")}]`);
      drv.assertCanonicalState();
    },
  },

  {
    id: "T1-135",
    name: "Fine Vector Length Range (1-60 min) via Wheel/Settings & Linear Vector Scaling",
    features: ["F26"],
    edgeCases: [],
    async run() {
      const [model, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadModel(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[2]});
      bootToTx(drv);

      for (const mins of [6, 15, 30, 60]) {
        patchSettingsSafe(drv, model, target => {
          setSettingByCandidates(
            target,
            [/^vectorTimeMin$/i, /^vectorLengthMin$/i, /^ttVectorMin$/i],
            [[[/^arpa$/i, /^tt$/i, /^vector$/i], [/^vectorTimeMin$/i, /^timeMin$/i, /^lengthMin$/i]]],
            mins,
            `vectorTimeMin=${mins}`,
          );
        });
        const actual = getArpaInfo(drv).vectorTimeMin;
        assert.equal(actual, mins, `Vector length must accept and preserve ${mins} min across 1-60 min range`);
        drv.assertCanonicalState();
      }
    },
  },

  {
    id: "T1-136",
    name: "Past Positions History (5 vs 10 Dots) & Interval Selection (OFF/30s/1/2/3/6m)",
    features: ["F26"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        targets: [
          {mmsi: "574926001", name: "PAST POSN SHIP", azDeg: 45, rangeNm: 4.0, cogDeg: 270, sogKn: 12},
        ],
      });

      const runHistory = dotCap => {
        let ws = initialMaritimeWorldState(scen);
        let st = unwrapArpaState(arpaMod.initialFar2127ArpaAisState());
        st = unwrapArpaState(arpaMod.acquireFar2127ArpaTarget(
          st,
          ws,
          makeAcquireParams(ws.ownship, ws.targets[0], 0, {fastArpaAcq: true}),
        ));
        const radarState = makeRadarState({
          pastPosn: "30s",
          pastPosnIntervalSec: 30,
          pastPosnCount: dotCap,
          pastPositions: {enabled: true, intervalSec: 30, count: dotCap, maxDots: dotCap},
        });
        for (let tick = 1; tick <= 360; tick++) {
          ws = advanceMaritimeWorld(scen, ws, 1);
          const bus = projectMaritimeSensorBus(scen, ws);
          st = unwrapArpaState(arpaMod.stepFar2127ArpaAis(st, {
            worldState: ws,
            maritimeBus: bus,
            radarState,
            shadowedTargetIds: [],
            fixtures: {fastArpaAcq: true},
            simTick: tick,
          }));
        }
        const trk = extractArpaTargets(st)[0];
        const dots = trk?.pastPositions ?? trk?.pastPosn ?? trk?.history ?? [];
        assert.ok(Array.isArray(dots), "Tracked target must expose pastPositions array");
        return dots;
      };

      const dots5 = runHistory(5);
      const dots10 = runHistory(10);
      assert.equal(dots5.length, 5, `pastPosnCount=5 must cap history at 5 dots, got ${dots5.length}`);
      assert.equal(dots10.length, 10, `pastPosnCount=10 must grow beyond 5 and cap at 10 dots, got ${dots10.length}`);
      const uniq10 = new Set(dots10.map(d => `${d.lat ?? d.x ?? d.rangeNm},${d.lon ?? d.y ?? d.bearingDeg}`));
      assert.ok(uniq10.size >= 8, `Past position dots on moving ship must record distinct chronological positions, got ${uniq10.size}`);
    },
  },

  {
    id: "T1-137",
    name: "Unified Vector & Past Position Configuration Across Simultaneous ARPA TT & AIS Targets with Replay",
    features: ["F26"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_BOXES, FAR2127_SCREEN_GEOMETRY}, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const scen = FAR2127_SCENARIOS.find(s => s.id === "far2127-open-sea-trial") ?? FAR2127_SCENARIOS[2];
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv, {useSkipWarmup: true});
      drv.fixture("fastArpaAcq", true);

      if (!getAisInfo(drv).enabled) {
        drv.clickScreenBox("ais", FAR2127_SCREEN_BOXES);
      }
      const w = drv.world();
      const scaleNm = getRangeInfo(drv).rangeNm;
      const inRange = w.targets.find(t => computeEncounterKinematics(w.ownship, t).rangeNm < scaleNm * 0.85) ?? w.targets[0];
      const px = targetToPpiPixel(FAR2127_SCREEN_GEOMETRY, w.ownship, inRange, scaleNm, getPresentationInfo(drv).presentationMode);
      drv.touch(px.x, px.y, "move");
      drv.press("acq");

      const ppBefore = fingerprint(getArpaInfo(drv).pastPosn);
      drv.clickScreenBox("past_posn", FAR2127_SCREEN_BOXES);
      const ppAfter = fingerprint(getArpaInfo(drv).pastPosn);
      assert.notEqual(ppAfter, ppBefore, "Clicking SXGA past_posn box must update past position interval/state");

      drv.press("vector_time");
      drv.tick(6);

      assert.ok(getArpaInfo(drv).count >= 1, "ARPA track must remain active alongside AIS");
      assert.ok(getAisInfo(drv).count >= 1, "AIS targets must remain displayed alongside ARPA");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // =========================================================================
  // Feature F27: Reference Target (REF / R) Ground Stabilization
  // =========================================================================
  {
    id: "T1-138",
    name: "Designate & Clear Single Stationary Reference Target (R) via toggleFar2127RefTarget",
    features: ["F27"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 10,
        targets: [
          {mmsi: "574927001", name: "FIXED BEACON", azDeg: 40, rangeNm: 3.0, cogDeg: 0, sogKn: 0},
        ],
      });
      const ws0 = initialMaritimeWorldState(scen);
      let st = unwrapArpaState(arpaMod.initialFar2127ArpaAisState());
      st = unwrapArpaState(arpaMod.acquireFar2127ArpaTarget(st, ws0, makeAcquireParams(ws0.ownship, ws0.targets[0], 0, {fastArpaAcq: true})));
      const {st: stReady} = stabilizeTracks(arpaMod, st, scen, ws0, makeRadarState(), {fastArpaAcq: true, maxTicks: 8});

      const frozen = deepCloneFreeze(stReady);
      const tgtId = getTargetId(extractArpaTargets(frozen)[0]);
      const stOn = unwrapArpaState(arpaMod.toggleFar2127RefTarget(frozen, tgtId));
      assert.equal(extractRefTargets(frozen).length, 0, "toggleFar2127RefTarget must never mutate input state");
      assert.equal(extractRefTargets(stOn).length, 1, "Designating stationary target must add 1 R reference target");

      const stOff = unwrapArpaState(arpaMod.toggleFar2127RefTarget(stOn, tgtId));
      assert.equal(extractRefTargets(stOff).length, 0, "Second toggleFar2127RefTarget must clear R designation");
    },
  },

  {
    id: "T1-139",
    name: "Multi-Reference Target Support Up to 5 Simultaneous Stationary R Targets",
    features: ["F27"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 8,
        targets: [
          {mmsi: "574927101", name: "REF 1", azDeg: 20, rangeNm: 2.0, cogDeg: 0, sogKn: 0},
          {mmsi: "574927102", name: "REF 2", azDeg: 90, rangeNm: 2.5, cogDeg: 0, sogKn: 0},
          {mmsi: "574927103", name: "REF 3", azDeg: 160, rangeNm: 3.0, cogDeg: 0, sogKn: 0},
          {mmsi: "574927104", name: "REF 4", azDeg: 230, rangeNm: 3.5, cogDeg: 0, sogKn: 0},
          {mmsi: "574927105", name: "REF 5", azDeg: 310, rangeNm: 4.0, cogDeg: 0, sogKn: 0},
        ],
      });
      const ws0 = initialMaritimeWorldState(scen);
      let st = unwrapArpaState(arpaMod.initialFar2127ArpaAisState());
      for (const t of ws0.targets) {
        st = unwrapArpaState(arpaMod.acquireFar2127ArpaTarget(st, ws0, makeAcquireParams(ws0.ownship, t, 0, {fastArpaAcq: true})));
      }
      ({st} = stabilizeTracks(arpaMod, st, scen, ws0, makeRadarState(), {fastArpaAcq: true, maxTicks: 8}));

      const ids = extractArpaTargets(st).map(getTargetId);
      assert.equal(ids.length, 5);
      for (const id of ids) {
        st = unwrapArpaState(arpaMod.toggleFar2127RefTarget(st, id));
      }
      const refs = extractRefTargets(st);
      assert.equal(refs.length, 5, `FAR-2127 must support 5 simultaneous R reference targets, got ${refs.length}`);
      const refIds = refs.map(r => (typeof r === "string" || typeof r === "number" ? String(r) : String(getTargetId(r))));
      assert.equal(new Set(refIds).size, 5, "All 5 reference target IDs must be distinct");
    },
  },

  {
    id: "T1-140",
    name: "Ground-Stabilized Ownship Speed Derivation (SPD: REF / GND STAB) from Stationary R Target",
    features: ["F27"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 90,
        ownshipSogKn: 12,
        targets: [
          {mmsi: "574927201", name: "FIXED PLATFORM", azDeg: 45, rangeNm: 3.0, cogDeg: 0, sogKn: 0},
        ],
      });
      let ws = initialMaritimeWorldState(scen);
      let st = unwrapArpaState(arpaMod.initialFar2127ArpaAisState());
      st = unwrapArpaState(arpaMod.acquireFar2127ArpaTarget(st, ws, makeAcquireParams(ws.ownship, ws.targets[0], 0, {fastArpaAcq: true})));
      ({st, ws} = stabilizeTracks(arpaMod, st, scen, ws, makeRadarState(), {fastArpaAcq: true, maxTicks: 6}));

      const tgtId = getTargetId(extractArpaTargets(st)[0]);
      st = unwrapArpaState(arpaMod.toggleFar2127RefTarget(st, tgtId));
      assert.equal(extractRefTargets(st).length, 1);

      ws = advanceMaritimeWorld(scen, ws, 5);
      const bus = projectMaritimeSensorBus(scen, ws);
      st = unwrapArpaState(arpaMod.stepFar2127ArpaAis(st, {
        worldState: ws,
        maritimeBus: bus,
        radarState: makeRadarState({speedSource: "REF", stabilization: "GND"}),
        shadowedTargetIds: [],
        fixtures: {fastArpaAcq: true},
        simTick: ws.simTick,
      }));

      const refSpeed = pickFinite(
        st.refSpeedKn,
        st.refVector?.speedKn,
        st.refVector?.sogKn,
        st.groundSpeedKn,
        st.ownshipRefSpeedKn,
        st.refStab?.speedKn,
        st.refStab?.sogKn,
        st.gndStab?.speedKn,
        st.gndStab?.sogKn,
        st.groundStab?.speedKn,
        st.groundStab?.sogKn,
        st.ref?.speedKn,
        st.ref?.sogKn,
        st.refDerived?.speedKn,
        st.refDerived?.sogKn,
        st.derivedSpeedKn,
        st.speedKn,
      );
      assert.ok(
        refSpeed !== null,
        `stepFar2127ArpaAis in SPD:REF/GND STAB mode with active R target must expose derived ground speed (state keys: [${Object.keys(st).sort().join(", ")}])`,
      );
      assert.ok(Math.abs(refSpeed - 12.0) <= 0.8, `Derived REF ground speed must track ownship 12.0 kn, got ${refSpeed}`);
      assert.equal(extractRefTargets(st).length, 1, "Stationary R target must remain active during GND STAB feed");
    },
  },

  {
    id: "T1-141",
    name: "Cancelling One Designated Reference Target Preserves Remaining R Targets & ARPA Tracks",
    features: ["F27"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 10,
        targets: [
          {mmsi: "574927301", name: "REF A", azDeg: 30, rangeNm: 2.0, cogDeg: 0, sogKn: 0},
          {mmsi: "574927302", name: "REF B", azDeg: 120, rangeNm: 2.5, cogDeg: 0, sogKn: 0},
          {mmsi: "574927303", name: "REF C", azDeg: 210, rangeNm: 3.0, cogDeg: 0, sogKn: 0},
          {mmsi: "574927304", name: "MOVING SHIP", azDeg: 300, rangeNm: 4.0, cogDeg: 140, sogKn: 14},
        ],
      });
      const ws0 = initialMaritimeWorldState(scen);
      let st = unwrapArpaState(arpaMod.initialFar2127ArpaAisState());
      for (const t of ws0.targets) {
        st = unwrapArpaState(arpaMod.acquireFar2127ArpaTarget(st, ws0, makeAcquireParams(ws0.ownship, t, 0, {fastArpaAcq: true})));
      }
      ({st} = stabilizeTracks(arpaMod, st, scen, ws0, makeRadarState(), {fastArpaAcq: true, maxTicks: 8}));

      const tracks = extractArpaTargets(st);
      assert.equal(tracks.length, 4);
      const refIds = tracks.slice(0, 3).map(getTargetId);
      for (const id of refIds) {
        st = unwrapArpaState(arpaMod.toggleFar2127RefTarget(st, id));
      }
      assert.equal(extractRefTargets(st).length, 3);

      st = unwrapArpaState(arpaMod.cancelFar2127ArpaTarget(st, refIds[0]));
      assert.equal(extractArpaTargets(st).length, 3, "Cancelling 1 of 4 targets must leave 3 tracks");
      const refsAfter = extractRefTargets(st);
      assert.equal(refsAfter.length, 2, "Cancelling 1 R target must leave 2 R targets");
      const remainingRefIdSet = new Set(refsAfter.map(r => (typeof r === "string" || typeof r === "number" ? String(r) : String(getTargetId(r)))));
      assert.equal(remainingRefIdSet.has(String(refIds[0])), false, "Cancelled R target must be removed from refTargets");
    },
  },

  {
    id: "T1-142",
    name: "Reference Target Ground Stabilization Integration Through FAR2127_ADAPTER with Replay",
    features: ["F27"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_GEOMETRY}, model, {FAR2127_ADAPTER}] = await Promise.all([
        loadSpec(),
        loadModel(),
        loadAdapter(),
      ]);
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 10,
        targets: [
          {mmsi: "574927401", name: "FIXED BUOY", azDeg: 45, rangeNm: 2.5, cogDeg: 0, sogKn: 0, rcsSqm: 900},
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

      const moveOverBuoy = () => {
        const wCur = drv.world();
        const pxCur = targetToPpiPixel(FAR2127_SCREEN_GEOMETRY, wCur.ownship, wCur.targets[0], getRangeInfo(drv).rangeNm, getPresentationInfo(drv).presentationMode);
        drv.touch(pxCur.x, pxCur.y, "move");
      };
      moveOverBuoy();
      drv.press("acq");
      drv.tick(5);
      assert.ok(getArpaInfo(drv).count >= 1, "Stationary target must be acquired");

      // Designate the acquired stationary buoy as an R reference target BEFORE switching speedSource to REF
      const acquiredId = getTargetId(getArpaInfo(drv).targets[0]);
      if (getArpaInfo(drv).refTargets.length === 0) {
        moveOverBuoy();
        drv.press("tb_right");
        if (getArpaInfo(drv).refTargets.length === 0 && asBool(drv.probe()?.menu?.open ?? drv.probe()?.menuOpen, false)) {
          drv.press("menu");
        }
      }
      if (getArpaInfo(drv).refTargets.length === 0) {
        moveOverBuoy();
        drv.press("acq");
      }
      if (getArpaInfo(drv).refTargets.length === 0 && acquiredId !== null) {
        const encoded = model.encodeFar2127Settings(drv.state());
        const decoded = unwrapSettingsObject(model.decodeFar2127Settings(encoded));
        const hasRefKey = Boolean(
          findMatchingKey(decoded, [/^refTargets?$/i, /^referenceTargets?$/i, /^refTargetIds?$/i])
          || findMatchingKey(decoded.arpa ?? decoded.tt ?? {}, [/^refTargets?$/i, /^referenceTargets?$/i, /^refTargetIds?$/i]),
        );
        if (hasRefKey) {
          patchSettingsSafe(drv, model, target => {
            setSettingByCandidates(
              target,
              [/^refTargets?$/i, /^referenceTargets?$/i, /^refTargetIds?$/i],
              [[[/^arpa$/i, /^tt$/i], [/^refTargets?$/i, /^referenceTargets?$/i, /^refTargetIds?$/i]]],
              [acquiredId],
              "refTargets",
            );
          });
        }
      }
      if (getArpaInfo(drv).refTargets.length === 0) {
        moveOverBuoy();
        drv.press("tb_wheel_push");
        if (asBool(drv.probe()?.menu?.open ?? drv.probe()?.menuOpen, false)) {
          drv.press("menu");
        }
      }
      assert.ok(getArpaInfo(drv).count >= 1, "Stationary buoy must remain acquired before switching to SPD: REF");

      patchSettingsSafe(drv, model, target => {
        setSettingByCandidates(
          target,
          [/^speedSource$/i, /^spdSource$/i],
          [[[/^stabilization$/i, /^presentation$/i, /^nav$/i], [/^speedSource$/i, /^spdSource$/i]]],
          "REF",
          "speedSource=REF",
        );
      });
      drv.tick(5);

      const pres = getPresentationInfo(drv);
      assert.equal(String(pres.speedSource ?? "").toUpperCase(), "REF", `speedSource must switch to REF, got ${pres.speedSource}`);
      assert.match(String(pres.stabilization ?? "").toUpperCase(), /GND/, `SPD: REF must indicate GND STAB, got ${pres.stabilization}`);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // =========================================================================
  // Feature F28: Multi-Target Data Boxes (3 Slots) & Sortable Target List
  // =========================================================================
  {
    id: "T1-143",
    name: "Populate All 3 Simultaneous Target Data Box Slots (target_data_1..3) with Complete Kinematics",
    features: ["F28"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_GEOMETRY}, {FAR2127_ADAPTER}] = await Promise.all([loadSpec(), loadAdapter()]);
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 10,
        targets: [
          {mmsi: "574928001", name: "SLOT SHIP 1", azDeg: 25, rangeNm: 2.5, cogDeg: 205, sogKn: 12},
          {mmsi: "574928002", name: "SLOT SHIP 2", azDeg: 110, rangeNm: 3.0, cogDeg: 290, sogKn: 14},
          {mmsi: "574928003", name: "SLOT SHIP 3", azDeg: 300, rangeNm: 3.5, cogDeg: 120, sogKn: 11},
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

      for (let i = 0; i < 3; i++) {
        const w = drv.world();
        const px = targetToPpiPixel(FAR2127_SCREEN_GEOMETRY, w.ownship, w.targets[i], getRangeInfo(drv).rangeNm, getPresentationInfo(drv).presentationMode);
        drv.touch(px.x, px.y, "move");
        drv.press("acq");
      }
      drv.tick(5);

      for (let i = 0; i < 3; i++) {
        const w = drv.world();
        const px = targetToPpiPixel(FAR2127_SCREEN_GEOMETRY, w.ownship, w.targets[i], getRangeInfo(drv).rangeNm, getPresentationInfo(drv).presentationMode);
        drv.touch(px.x, px.y, "move");
        drv.press("target_data");
      }

      const arpa = getArpaInfo(drv);
      const filled = arpa.targetDataSlots.filter(s => s !== null && s !== undefined);
      assert.equal(filled.length, 3, `All 3 target data slots must be populated, got ${filled.length}`);

      const slotIds = new Set();
      for (const slot of filled) {
        const sid = typeof slot === "string" ? slot : getTargetId(slot);
        assert.ok(sid !== null, `Target data slot must identify target: ${JSON.stringify(slot)}`);
        slotIds.add(String(sid));
        const resolved = typeof slot === "object" && slot !== null && pickFinite(slot.rangeNm, slot.range) !== null
          ? slot
          : arpa.targets.find(t => String(getTargetId(t)) === String(sid));
        assert.ok(resolved, `Slotted target ${sid} must resolve to tracked kinematics`);
        for (const [field, val] of [
          ["BRG", pickFinite(resolved.bearingDeg, resolved.bearing, resolved.brgDeg)],
          ["RNG", pickFinite(resolved.rangeNm, resolved.range, resolved.rngNm)],
          ["CSE", pickFinite(resolved.cogDeg, resolved.courseDeg, resolved.cseDeg)],
          ["SPD", pickFinite(resolved.sogKn, resolved.speedKn, resolved.spdKn)],
          ["CPA", pickFinite(resolved.cpaNm, resolved.cpa)],
          ["TCPA", pickFinite(resolved.tcpaMin, resolved.tcpa)],
          ["BCR", pickFinite(resolved.bcrNm, resolved.bcr)],
          ["BCT", pickFinite(resolved.bctMin, resolved.bct)],
        ]) {
          assert.ok(val !== null, `Target data slot ${sid} missing finite ${field}`);
        }
      }
      assert.equal(slotIds.size, 3, "3 target data slots must hold 3 distinct targets");
      drv.assertCanonicalState();
    },
  },

  {
    id: "T1-144",
    name: "Target Data Box Slot Replacement & Automatic Clearing on Target Cancel",
    features: ["F28"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_GEOMETRY}, {FAR2127_ADAPTER}] = await Promise.all([loadSpec(), loadAdapter()]);
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 8,
        targets: [
          {mmsi: "574928101", name: "SLOT A", azDeg: 20, rangeNm: 2.2, cogDeg: 200, sogKn: 10},
          {mmsi: "574928102", name: "SLOT B", azDeg: 110, rangeNm: 2.8, cogDeg: 290, sogKn: 10},
          {mmsi: "574928103", name: "SLOT C", azDeg: 210, rangeNm: 3.2, cogDeg: 30, sogKn: 10},
          {mmsi: "574928104", name: "SLOT D", azDeg: 315, rangeNm: 3.6, cogDeg: 135, sogKn: 10},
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

      for (let i = 0; i < 4; i++) {
        const w = drv.world();
        const px = targetToPpiPixel(FAR2127_SCREEN_GEOMETRY, w.ownship, w.targets[i], getRangeInfo(drv).rangeNm, getPresentationInfo(drv).presentationMode);
        drv.touch(px.x, px.y, "move");
        drv.press("acq");
      }
      drv.tick(5);

      // Fill slots with targets 0, 1, 2
      for (let i = 0; i < 3; i++) {
        const w = drv.world();
        const px = targetToPpiPixel(FAR2127_SCREEN_GEOMETRY, w.ownship, w.targets[i], getRangeInfo(drv).rangeNm, getPresentationInfo(drv).presentationMode);
        drv.touch(px.x, px.y, "move");
        drv.press("target_data");
      }
      const beforeSlots = getArpaInfo(drv).targetDataSlots.filter(Boolean);
      assert.equal(beforeSlots.length, 3);
      const cancelledTrack = getArpaInfo(drv).targets.find(t => t.mmsi === "574928101") ?? getArpaInfo(drv).targets[0];
      const cancelledId = String(getTargetId(cancelledTrack));

      // Cancel target 0 via short target_cancel over its PPI position
      const wNow = drv.world();
      const px0 = targetToPpiPixel(FAR2127_SCREEN_GEOMETRY, wNow.ownship, wNow.targets[0], getRangeInfo(drv).rangeNm, getPresentationInfo(drv).presentationMode);
      drv.touch(px0.x, px0.y, "move");
      drv.holdPress("target_cancel", 200);

      const afterCancelSlots = getArpaInfo(drv).targetDataSlots.filter(Boolean);
      const afterIds = afterCancelSlots.map(s => String(typeof s === "string" ? s : getTargetId(s)));
      assert.equal(afterIds.includes(cancelledId), false, `Cancelled target ${cancelledId} must be automatically cleared from targetDataSlots`);
      assert.ok(afterCancelSlots.length <= 2, "Remaining slotted count must drop after cancel");

      // Select target 3 into freed slot
      const wNext = drv.world();
      const px3 = targetToPpiPixel(FAR2127_SCREEN_GEOMETRY, wNext.ownship, wNext.targets[3], getRangeInfo(drv).rangeNm, getPresentationInfo(drv).presentationMode);
      drv.touch(px3.x, px3.y, "move");
      drv.press("target_data");
      assert.equal(getArpaInfo(drv).targetDataSlots.filter(Boolean).length, 3, "Newly selected target must occupy the freed slot cleanly");

      drv.assertCanonicalState();
    },
  },

  {
    id: "T1-145",
    name: "sortFar2127TargetList Orders Accurately by Collision-Risk Keys (CPA, TCPA, BCR, BCT)",
    features: ["F28"],
    edgeCases: [],
    async run() {
      const {sortFar2127TargetList} = await loadArpaAis();
      const sample = deepCloneFreeze([
        {id: "T01", name: "DELTA", cpaNm: 1.8, tcpaMin: 22, bcrNm: 1.4, bctMin: 18, rangeNm: 5.5, sogKn: 14, speedKn: 14},
        {id: "T02", name: "ALPHA", cpaNm: 0.2, tcpaMin: 8, bcrNm: 0.3, bctMin: 6, rangeNm: 2.1, sogKn: 18, speedKn: 18},
        {id: "T03", name: "ECHO", cpaNm: 3.1, tcpaMin: 35, bcrNm: 2.9, bctMin: 30, rangeNm: 7.4, sogKn: 9, speedKn: 9},
        {id: "T04", name: "BRAVO", cpaNm: 0.7, tcpaMin: 12, bcrNm: 0.9, bctMin: 11, rangeNm: 3.6, sogKn: 22, speedKn: 22},
        {id: "T05", name: "CHARLIE", cpaNm: 1.2, tcpaMin: 16, bcrNm: 0.5, bctMin: 14, rangeNm: 4.2, sogKn: 11, speedKn: 11},
      ]);
      const snapBefore = JSON.stringify(sample);

      for (const [sortKey, field] of [
        ["CPA", "cpaNm"],
        ["TCPA", "tcpaMin"],
        ["BCR", "bcrNm"],
        ["BCT", "bctMin"],
      ]) {
        const sorted = sortFar2127TargetList(sample, sortKey);
        assert.ok(Array.isArray(sorted) && sorted.length === 5, `sortFar2127TargetList(${sortKey}) must return 5 items`);
        for (let i = 1; i < sorted.length; i++) {
          assert.ok(
            sorted[i - 1][field] <= sorted[i][field],
            `sortFar2127TargetList(${sortKey}) must order ${field} ascending: ${sorted[i - 1][field]} > ${sorted[i][field]}`,
          );
        }
      }
      assert.equal(JSON.stringify(sample), snapBefore, "sortFar2127TargetList must never mutate input array");
    },
  },

  {
    id: "T1-146",
    name: "sortFar2127TargetList Orders Accurately by Navigational/Identity Keys (RANGE, SPEED, NAME)",
    features: ["F28"],
    edgeCases: [],
    async run() {
      const {sortFar2127TargetList} = await loadArpaAis();
      const sample = deepCloneFreeze([
        {id: "T01", name: "CHARLIE", rangeNm: 6.2, sogKn: 12, speedKn: 12, cpaNm: 1.5, tcpaMin: 15, bcrNm: 1.0, bctMin: 12},
        {id: "T02", name: "ECHO", rangeNm: 1.4, sogKn: 24, speedKn: 24, cpaNm: 0.4, tcpaMin: 6, bcrNm: 0.2, bctMin: 5},
        {id: "T03", name: "ALPHA", rangeNm: 8.8, sogKn: 5, speedKn: 5, cpaNm: 2.5, tcpaMin: 25, bcrNm: 2.0, bctMin: 20},
        {id: "T04", name: "DELTA", rangeNm: 3.1, sogKn: 17, speedKn: 17, cpaNm: 0.9, tcpaMin: 11, bcrNm: 0.8, bctMin: 10},
        {id: "T05", name: "BRAVO", rangeNm: 4.9, sogKn: 9, speedKn: 9, cpaNm: 1.1, tcpaMin: 14, bcrNm: 1.2, bctMin: 13},
      ]);
      const snapBefore = JSON.stringify(sample);

      const byRange = sortFar2127TargetList(sample, "RANGE");
      assert.equal(byRange.length, 5);
      for (let i = 1; i < byRange.length; i++) {
        assert.ok(byRange[i - 1].rangeNm <= byRange[i].rangeNm, "RANGE sort must be ascending");
      }

      // AF-09: SPEED may be descending (fastest first, FURUNO convention) OR ascending
      const bySpeed = sortFar2127TargetList(sample, "SPEED");
      assert.equal(bySpeed.length, 5);
      const speeds = bySpeed.map(t => t.sogKn ?? t.speedKn);
      const isAsc = speeds.every((v, i) => i === 0 || speeds[i - 1] <= v);
      const isDesc = speeds.every((v, i) => i === 0 || speeds[i - 1] >= v);
      assert.ok(isAsc || isDesc, `SPEED sort must be strictly monotonic (asc or desc), got [${speeds.join(", ")}]`);

      const byName = sortFar2127TargetList(sample, "NAME");
      assert.deepEqual(byName.map(t => t.name), ["ALPHA", "BRAVO", "CHARLIE", "DELTA", "ECHO"], "NAME sort must be alphabetical ascending");

      assert.equal(JSON.stringify(sample), snapBefore, "sortFar2127TargetList must never mutate input array");
    },
  },

  {
    id: "T1-147",
    name: "Target List Overlay Activation & Sort Key Cycling via target_list Key & SXGA Box",
    features: ["F28"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_BOXES}, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const scen = FAR2127_SCENARIOS.find(s => s.id === "far2127-open-sea-trial") ?? FAR2127_SCENARIOS[2];
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);

      const readListOpen = () => {
        const tl = getArpaInfo(drv).targetList;
        if (typeof tl === "boolean") return tl;
        return asBool(tl?.open ?? tl?.visible ?? tl?.active, false);
      };

      assert.equal(readListOpen(), false, "Target List must start closed");
      drv.press("target_list");
      assert.equal(readListOpen(), true, "target_list key must open Target List overlay");

      const fpBeforeCycle = fingerprint(getArpaInfo(drv).targetList);
      drv.rotate("tb_wheel", 1);
      if (fingerprint(getArpaInfo(drv).targetList) === fpBeforeCycle) {
        drv.clickScreenBox("target_list", FAR2127_SCREEN_BOXES, {button: "right"});
      }
      assert.notEqual(
        fingerprint(getArpaInfo(drv).targetList),
        fpBeforeCycle,
        "Target List sort key must cycle via tb_wheel or right-click on target_list",
      );
      assert.equal(readListOpen(), true, "Cycling Target List sort key must keep Target List open");

      drv.press("target_list");
      assert.equal(readListOpen(), false, "Second target_list key press must close Target List cleanly");

      drv.clickScreenBox("target_list", FAR2127_SCREEN_BOXES);
      assert.equal(readListOpen(), true, "Clicking SXGA target_list box must open Target List");
      drv.clickScreenBox("target_list", FAR2127_SCREEN_BOXES);
      assert.equal(readListOpen(), false, "Clicking SXGA target_list box again must close Target List");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // =========================================================================
  // Feature F29: Trial Maneuver (OFF, STATIC, DYNAMIC)
  // =========================================================================
  {
    id: "T1-148",
    name: "STATIC Trial Maneuver Prediction Verified Against Independent Signal Oracle",
    features: ["F29"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const ownship = deepCloneFreeze({lat: 10.5, lon: 106.75, cogDeg: 0, hdgDeg: 0, sogKn: 12});
      const tgtPos = offsetLatLon(ownship.lat, ownship.lon, 0, 6.0);
      const arpaTgt = deepCloneFreeze({
        id: "T01",
        mmsi: "574929001",
        lat: tgtPos.lat,
        lon: tgtPos.lon,
        rangeNm: 6.0,
        bearingDeg: 0,
        cogDeg: 180,
        courseDeg: 180,
        sogKn: 12,
        speedKn: 12,
        status: "TRACKING",
      });
      const st0 = deepCloneFreeze(unwrapArpaState(arpaMod.initialFar2127ArpaAisState()));
      const trialParams = deepCloneFreeze({
        mode: "STATIC",
        courseDeg: 45,
        trialCourseDeg: 45,
        speedKn: 12,
        trialSpeedKn: 12,
        delayMin: 3,
        delay: 3,
      });

      const res = arpaMod.computeFar2127TrialManeuver(st0, {
        ownship,
        trialParams,
        arpaTargets: [arpaTgt],
        aisTargets: [],
        cpaLimitNm: 1.0,
        tcpaLimitMin: 20,
      });
      assertCanonicalJsonValue(res, "staticTrialResult");
      const preds = extractTrialPredictions(res);
      assert.ok(preds.length >= 1, "computeFar2127TrialManeuver must return prediction for T01");

      const oracle = predictStaticTrialManeuver(ownship, arpaTgt, {
        trialCourseDeg: 45,
        trialSpeedKn: 12,
        delayMin: 3,
      });
      const pred = preds[0];
      const predCpa = pickFinite(pred.trialCpaNm, pred.cpaNm, pred.cpa);
      const predTcpa = pickFinite(pred.trialTcpaMin, pred.tcpaMin, pred.tcpa);

      assert.ok(predCpa !== null && Math.abs(predCpa - oracle.trialCpaNm) <= 0.05, `STATIC Trial CPA ${predCpa} vs oracle ${oracle.trialCpaNm}`);
      assert.ok(predTcpa !== null && Math.abs(predTcpa - oracle.trialTcpaMin) <= 0.25, `STATIC Trial TCPA ${predTcpa} vs oracle ${oracle.trialTcpaMin}`);
      assert.ok(predCpa > 1.5, "45° starboard alteration with 3m delay must open CPA > 1.5 NM");
      assert.equal(asBool(pred.dangerous ?? pred.trialDangerous, false), false, "Predicted CPA > 1.0 NM limit must clear danger flag");
    },
  },

  {
    id: "T1-149",
    name: "DYNAMIC Trial Maneuver (Turn Rate & Acceleration) Strictly Differentiates from STATIC & Matches Oracle",
    features: ["F29"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const ownship = {lat: 10.5, lon: 106.75, cogDeg: 0, hdgDeg: 0, sogKn: 12};
      const tgtPos = offsetLatLon(ownship.lat, ownship.lon, 0, 6.0);
      const arpaTgt = {
        id: "T01",
        mmsi: "574929101",
        lat: tgtPos.lat,
        lon: tgtPos.lon,
        rangeNm: 6.0,
        bearingDeg: 0,
        cogDeg: 180,
        courseDeg: 180,
        sogKn: 12,
        speedKn: 12,
        status: "TRACKING",
      };
      const st0 = unwrapArpaState(arpaMod.initialFar2127ArpaAisState());

      const staticRes = arpaMod.computeFar2127TrialManeuver(st0, {
        ownship,
        trialParams: {mode: "STATIC", courseDeg: 45, trialCourseDeg: 45, speedKn: 12, trialSpeedKn: 12, delayMin: 3, delay: 3},
        arpaTargets: [arpaTgt],
        aisTargets: [],
        cpaLimitNm: 1.0,
        tcpaLimitMin: 20,
      });
      const dynRes = arpaMod.computeFar2127TrialManeuver(st0, {
        ownship,
        trialParams: {
          mode: "DYNAMIC",
          courseDeg: 45,
          trialCourseDeg: 45,
          speedKn: 12,
          trialSpeedKn: 12,
          delayMin: 3,
          delay: 3,
          turnRateDegPerSec: 1.0,
          turnRate: 1.0,
          accelKnPerSec: 0.05,
          accel: 0.05,
        },
        arpaTargets: [arpaTgt],
        aisTargets: [],
        cpaLimitNm: 1.0,
        tcpaLimitMin: 20,
      });
      assertCanonicalJsonValue(dynRes, "dynamicTrialResult");

      const sPred = extractTrialPredictions(staticRes)[0];
      const dPred = extractTrialPredictions(dynRes)[0];
      const staticCpa = pickFinite(sPred?.trialCpaNm, sPred?.cpaNm, sPred?.cpa);
      const dynCpa = pickFinite(dPred?.trialCpaNm, dPred?.cpaNm, dPred?.cpa);
      const dynTcpa = pickFinite(dPred?.trialTcpaMin, dPred?.tcpaMin, dPred?.tcpa);

      const oracleDyn = predictDynamicTrialManeuver(ownship, arpaTgt, {
        trialCourseDeg: 45,
        trialSpeedKn: 12,
        delayMin: 3,
        turnRateDegPerSec: 1.0,
        accelKnPerSec: 0.05,
      });
      const oracleStatic = predictStaticTrialManeuver(ownship, arpaTgt, {
        trialCourseDeg: 45,
        trialSpeedKn: 12,
        delayMin: 3,
      });

      assert.ok(oracleDyn.trialCpaNm < oracleStatic.trialCpaNm, "Sanity: oracle dynamic CPA < static CPA");
      assert.ok(dynCpa !== null && staticCpa !== null && dynCpa < staticCpa, `DYNAMIC Trial CPA (${dynCpa}) must be strictly smaller than STATIC (${staticCpa}) due to finite turn lag`);
      assert.ok(Math.abs(dynCpa - oracleDyn.trialCpaNm) <= 0.08, `DYNAMIC Trial CPA ${dynCpa} vs oracle ${oracleDyn.trialCpaNm}`);
      assert.ok(dynTcpa !== null && Math.abs(dynTcpa - oracleDyn.trialTcpaMin) <= 0.35, `DYNAMIC Trial TCPA ${dynTcpa} vs oracle ${oracleDyn.trialTcpaMin}`);
    },
  },

  {
    id: "T1-150",
    name: "Trial Maneuver Evaluates Simultaneous ARPA TT & AIS Targets Together",
    features: ["F29"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const ownship = {lat: 10.5, lon: 106.75, cogDeg: 0, hdgDeg: 0, sogKn: 12};
      const mkTarget = (id, mmsi, az, rng, cog, sog) => {
        const p = offsetLatLon(ownship.lat, ownship.lon, az, rng);
        return {id, mmsi, lat: p.lat, lon: p.lon, rangeNm: rng, bearingDeg: az, cogDeg: cog, courseDeg: cog, sogKn: sog, speedKn: sog, status: "TRACKING"};
      };
      const arpaTargets = [
        mkTarget("T01", "574929201", 0, 6.0, 180, 12),
        mkTarget("T02", "574929202", 45, 5.0, 270, 10),
      ];
      const aisTargets = [
        mkTarget("AIS-1", "574929203", 315, 5.0, 90, 11),
        mkTarget("AIS-2", "574929204", 20, 7.0, 200, 14),
      ];

      const st0 = unwrapArpaState(arpaMod.initialFar2127ArpaAisState());
      const res = arpaMod.computeFar2127TrialManeuver(st0, {
        ownship,
        trialParams: {mode: "STATIC", courseDeg: 35, trialCourseDeg: 35, speedKn: 10, trialSpeedKn: 10, delayMin: 2, delay: 2},
        arpaTargets,
        aisTargets,
        cpaLimitNm: 1.0,
        tcpaLimitMin: 20,
      });
      assertCanonicalJsonValue(res, "multiTargetTrialResult");

      const preds = extractTrialPredictions(res);
      assert.ok(preds.length >= 4, `Trial Maneuver must predict across all 2 TT + 2 AIS targets (>=4), got ${preds.length}`);

      for (const src of [...arpaTargets, ...aisTargets]) {
        const oracle = predictStaticTrialManeuver(ownship, src, {trialCourseDeg: 35, trialSpeedKn: 10, delayMin: 2});
        const match = preds.find(p => p.mmsi === src.mmsi || getTargetId(p) === src.id);
        assert.ok(match, `Missing trial prediction for target ${src.id}/${src.mmsi}`);
        const cpa = pickFinite(match.trialCpaNm, match.cpaNm, match.cpa);
        assert.ok(cpa !== null && Math.abs(cpa - oracle.trialCpaNm) <= 0.05, `Target ${src.id} trial CPA ${cpa} vs oracle ${oracle.trialCpaNm}`);
      }
    },
  },

  {
    id: "T1-151",
    name: "Trial Maneuver Session Lifecycle (OFF -> STATIC -> DYNAMIC -> OFF) Preserves Live Ownship & ARPA History",
    features: ["F29"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_BOXES, FAR2127_SCREEN_GEOMETRY}, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const scen = FAR2127_SCENARIOS.find(s => s.id === "far2127-open-sea-trial") ?? FAR2127_SCENARIOS[2];
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv, {useSkipWarmup: true});
      drv.fixture("fastArpaAcq", true);

      const w = drv.world();
      const scaleNm = getRangeInfo(drv).rangeNm;
      const inRange = w.targets.find(t => computeEncounterKinematics(w.ownship, t).rangeNm < scaleNm * 0.85) ?? w.targets[0];
      const px = targetToPpiPixel(FAR2127_SCREEN_GEOMETRY, w.ownship, inRange, scaleNm, getPresentationInfo(drv).presentationMode);
      drv.touch(px.x, px.y, "move");
      drv.press("acq");
      drv.tick(4);

      const ownBefore = fingerprint(drv.world().ownship);
      const arpaBefore = fingerprint(getArpaInfo(drv).targets);
      assert.equal(getTrialInfo(drv).active, false, "Trial Maneuver must start OFF");

      // Step through OFF -> STATIC -> DYNAMIC -> OFF via SXGA trial box
      const seenModes = new Set([String(getTrialInfo(drv).mode).toUpperCase()]);
      for (let i = 0; i < 4; i++) {
        drv.clickScreenBox("trial", FAR2127_SCREEN_BOXES);
        const info = getTrialInfo(drv);
        seenModes.add(String(info.mode).toUpperCase());
        assert.equal(fingerprint(drv.world().ownship), ownBefore, "Activating/stepping Trial MUST NOT mutate live worldState.ownship");
        assert.equal(fingerprint(getArpaInfo(drv).targets), arpaBefore, "Trial Maneuver MUST NOT mutate live ARPA track history");
        if (i === 0) {
          assert.equal(info.active, true, "First click on trial box must activate Trial Maneuver");
        }
        if (String(info.mode).toUpperCase() === "OFF" && seenModes.size >= 3) {
          break;
        }
      }
      assert.equal(seenModes.has("STATIC") || seenModes.has("DYNAMIC"), true, `Trial box must enter STATIC/DYNAMIC, saw [${[...seenModes].join(", ")}]`);
      for (let i = 0; i < 6 && getTrialInfo(drv).active; i++) {
        drv.clickScreenBox("trial", FAR2127_SCREEN_BOXES);
      }
      assert.equal(getTrialInfo(drv).active, false, "Trial Maneuver must return cleanly to OFF");
      drv.assertCanonicalState();
    },
  },

  {
    id: "T1-152",
    name: "Trial Course, Speed & Delay Parameter Adjustments Update Predicted Vectors Deterministically with Replay",
    features: ["F29"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_BOXES, FAR2127_SCREEN_GEOMETRY}, model, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadModel(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const scen = FAR2127_SCENARIOS.find(s => s.id === "far2127-open-sea-trial") ?? FAR2127_SCENARIOS[2];
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv, {useSkipWarmup: true});
      drv.fixture("fastArpaAcq", true);

      const w = drv.world();
      const scaleNm = getRangeInfo(drv).rangeNm;
      const inRange = w.targets.find(t => computeEncounterKinematics(w.ownship, t).rangeNm < scaleNm * 0.85) ?? w.targets[0];
      const px = targetToPpiPixel(FAR2127_SCREEN_GEOMETRY, w.ownship, inRange, scaleNm, getPresentationInfo(drv).presentationMode);
      drv.touch(px.x, px.y, "move");
      drv.press("acq");
      drv.tick(4);

      drv.clickScreenBox("trial", FAR2127_SCREEN_BOXES);
      assert.equal(getTrialInfo(drv).active, true);
      const baseTrial = getTrialInfo(drv);
      const baseCourse = baseTrial.courseDeg ?? w.ownship.cogDeg;
      const baseSpeed = baseTrial.speedKn ?? w.ownship.sogKn;
      const newCourse = normalizeDeg360(baseCourse + 30);
      const newSpeed = Math.max(2, Math.round((baseSpeed - 4) * 10) / 10);

      patchSettingsSafe(drv, model, target => {
        setSettingByCandidates(
          target,
          [/^trialCourseDeg$/i, /^trialCourse$/i],
          [[[/^trial$/i, /^trialManeuver$/i], [/^courseDeg$/i, /^trialCourseDeg$/i, /^course$/i]]],
          newCourse,
          "trialCourseDeg",
        );
        setSettingByCandidates(
          target,
          [/^trialSpeedKn$/i, /^trialSpeed$/i],
          [[[/^trial$/i, /^trialManeuver$/i], [/^speedKn$/i, /^trialSpeedKn$/i, /^speed$/i]]],
          newSpeed,
          "trialSpeedKn",
        );
        setSettingByCandidates(
          target,
          [/^trialDelayMin$/i, /^trialDelay$/i],
          [[[/^trial$/i, /^trialManeuver$/i], [/^delayMin$/i, /^delay$/i]]],
          5,
          "trialDelayMin",
        );
      });
      drv.tick(1);

      const updated = getTrialInfo(drv);
      assert.equal(updated.active, true);
      assert.ok(updated.courseDeg !== null && Math.abs(updated.courseDeg - newCourse) <= 0.5, `Trial course expected ${newCourse}, got ${updated.courseDeg}`);
      assert.ok(updated.speedKn !== null && Math.abs(updated.speedKn - newSpeed) <= 0.5, `Trial speed expected ${newSpeed}, got ${updated.speedKn}`);
      assert.equal(updated.delayMin, 5, `Trial delay expected 5 min, got ${updated.delayMin}`);

      for (let i = 0; i < 6 && getTrialInfo(drv).active; i++) {
        drv.clickScreenBox("trial", FAR2127_SCREEN_BOXES);
      }
      assert.equal(getTrialInfo(drv).active, false, "Trial Maneuver must return cleanly to OFF");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // =========================================================================
  // Feature F30: AIS Target Display (1000 Targets), States, Filters & Voyage Details
  // =========================================================================
  {
    id: "T1-153",
    name: "AIS Overlay Ingests All Scenario maritimeBus.aisTargets with Valid Kinematics & Identity",
    features: ["F30"],
    edgeCases: [],
    async run() {
      const [arpaMod, {FAR2127_SCENARIOS}] = await Promise.all([loadArpaAis(), loadScenarios()]);
      const scen = FAR2127_SCENARIOS.find(s => s.id === "far2127-open-sea-trial") ?? FAR2127_SCENARIOS[2];
      const ws = initialMaritimeWorldState(scen);
      const bus = projectMaritimeSensorBus(scen, ws);
      assert.ok(bus.aisTargets.length > 0, "far2127-open-sea-trial must broadcast AIS targets");

      let st = unwrapArpaState(arpaMod.initialFar2127ArpaAisState());
      st = unwrapArpaState(arpaMod.stepFar2127ArpaAis(st, {
        worldState: ws,
        maritimeBus: bus,
        radarState: makeRadarState({rangeNm: 24, ais: {enabled: true, maxRangeNm: 48, rangeFilterNm: 48, classFilter: "ALL"}}),
        shadowedTargetIds: [],
        fixtures: {},
        simTick: 1,
      }));

      const aisList = extractAisTargets(st);
      assert.equal(aisList.length, bus.aisTargets.length, `Expected all ${bus.aisTargets.length} AIS targets ingested, got ${aisList.length}`);
      for (const a of aisList) {
        assert.ok(typeof a.mmsi === "string" && a.mmsi.length > 0, "AIS target must expose mmsi");
        assert.ok(typeof a.name === "string" && a.name.length > 0, "AIS target must expose vessel name");
        for (const [k, v] of [
          ["rangeNm", pickFinite(a.rangeNm, a.range)],
          ["bearingDeg", pickFinite(a.bearingDeg, a.bearing)],
          ["cogDeg", pickFinite(a.cogDeg, a.courseDeg)],
          ["sogKn", pickFinite(a.sogKn, a.speedKn)],
          ["cpaNm", pickFinite(a.cpaNm, a.cpa)],
          ["tcpaMin", pickFinite(a.tcpaMin, a.tcpa)],
        ]) {
          assert.ok(v !== null, `AIS target ${a.mmsi} missing finite ${k}`);
        }
      }
    },
  },

  {
    id: "T1-154",
    name: "AIS Target Lifecycle States (Sleeping, Activated, Dangerous, Selected, Scaled Outline)",
    features: ["F30"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 12,
        targets: [
          {mmsi: "574930101", name: "FAR SLEEPING", azDeg: 180, rangeNm: 10.0, cogDeg: 180, sogKn: 10, lengthM: 80, beamM: 14},
          {mmsi: "574930102", name: "SELECTED ACTIVE", azDeg: 90, rangeNm: 3.0, cogDeg: 90, sogKn: 10, lengthM: 120, beamM: 20},
          {mmsi: "574930103", name: "LARGE DANGEROUS", azDeg: 0, rangeNm: 1.2, cogDeg: 180, sogKn: 12, lengthM: 220, beamM: 32},
        ],
      });
      const ws = initialMaritimeWorldState(scen);
      const bus = projectMaritimeSensorBus(scen, ws);

      let st = unwrapArpaState(arpaMod.initialFar2127ArpaAisState());
      st = unwrapArpaState(arpaMod.stepFar2127ArpaAis(st, {
        worldState: ws,
        maritimeBus: bus,
        radarState: makeRadarState({
          rangeNm: 1.5,
          cpaLimitNm: 1.0,
          tcpaLimitMin: 20,
          ais: {
            enabled: true,
            maxRangeNm: 24,
            rangeFilterNm: 24,
            activatedMmsis: ["574930102"],
            selectedMmsi: "574930102",
            scaledOutline: true,
          },
          activatedAisMmsis: ["574930102"],
          selectedAisMmsi: "574930102",
        }),
        shadowedTargetIds: [],
        fixtures: {},
        simTick: 1,
      }));

      const aisList = extractAisTargets(st);
      const tSleep = aisList.find(a => a.mmsi === "574930101");
      const tSel = aisList.find(a => a.mmsi === "574930102");
      const tDang = aisList.find(a => a.mmsi === "574930103");
      assert.ok(tSleep && tSel && tDang, "All 3 AIS lifecycle targets must be present");

      const readAisLifecycle = t => {
        const rawStr = String(t.status ?? t.state ?? t.aisState ?? t.displayState ?? t.lifecycleState ?? "").trim().toUpperCase();
        const hasSleepingFlag = t.sleeping !== undefined || t.isSleeping !== undefined;
        const hasActivatedFlag = t.activated !== undefined || t.isActivated !== undefined || t.active !== undefined;
        const hasSelectedFlag = t.selected !== undefined || t.isSelected !== undefined;
        const isDangerous = rawStr.includes("DANGER") || asBool(t.dangerous ?? t.isDangerous, false);
        const isSelected = rawStr.includes("SELECT") || (hasSelectedFlag && asBool(t.selected ?? t.isSelected, false));
        const isActivated = rawStr.includes("ACTIV") || (hasActivatedFlag && asBool(t.activated ?? t.isActivated ?? t.active, false));
        const isSleeping = rawStr.includes("SLEEP")
          || (hasSleepingFlag && asBool(t.sleeping ?? t.isSleeping, false))
          || (hasActivatedFlag && !asBool(t.activated ?? t.isActivated ?? t.active, false) && !isDangerous && !isSelected);
        return {rawStr, isSleeping, isActivated, isSelected, isDangerous};
      };

      const lcSleep = readAisLifecycle(tSleep);
      const lcSel = readAisLifecycle(tSel);
      const lcDang = readAisLifecycle(tDang);

      assert.equal(lcDang.isDangerous, true, `Head-on close AIS ship must be flagged DANGEROUS: ${JSON.stringify(tDang)}`);
      assert.equal(lcSleep.isDangerous, false, `Far receding vessel must not be dangerous: ${JSON.stringify(tSleep)}`);
      assert.equal(lcSleep.isSleeping, true, `Far non-activated AIS target must report SLEEPING / non-activated lifecycle state: ${JSON.stringify(tSleep)}`);
      assert.equal(lcSleep.isSelected, false, `Sleeping AIS target must not be flagged selected: ${JSON.stringify(tSleep)}`);
      assert.equal(
        lcSel.isActivated || lcSel.isSelected,
        true,
        `Activated/selected AIS target (574930102) must report ACTIVATED and/or SELECTED lifecycle state: ${JSON.stringify(tSel)}`,
      );
      assert.equal(lcSel.isSleeping, false, `Activated/selected AIS target must NOT be sleeping: ${JSON.stringify(tSel)}`);
      assert.equal(tDang.lengthM, 220, "AIS vessel must preserve lengthM for scaled outline rendering");
      assert.equal(tDang.beamM, 32, "AIS vessel must preserve beamM for scaled outline rendering");
    },
  },

  {
    id: "T1-155",
    name: "AIS Range & Sector Filters Exclude Out-of-Bounds Vessels Without Mutating maritimeBus",
    features: ["F30"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        targets: [
          {mmsi: "574930201", name: "NEAR NORTH", azDeg: 0, rangeNm: 2.0, cogDeg: 0, sogKn: 5},
          {mmsi: "574930202", name: "NEAR SOUTH", azDeg: 180, rangeNm: 2.0, cogDeg: 180, sogKn: 5},
          {mmsi: "574930203", name: "FAR NORTH", azDeg: 0, rangeNm: 8.0, cogDeg: 0, sogKn: 5},
          {mmsi: "574930204", name: "FAR SOUTH", azDeg: 180, rangeNm: 8.0, cogDeg: 180, sogKn: 5},
        ],
      });
      const ws = initialMaritimeWorldState(scen);
      const bus = projectMaritimeSensorBus(scen, ws);
      const busFp = fingerprint(bus);

      // Step 1: Range filter <= 3.0 NM
      const stRange = unwrapArpaState(arpaMod.stepFar2127ArpaAis(arpaMod.initialFar2127ArpaAisState(), {
        worldState: ws,
        maritimeBus: bus,
        radarState: makeRadarState({
          ais: {enabled: true, maxRangeNm: 3.0, rangeFilterNm: 3.0},
          aisFilters: {maxRangeNm: 3.0, rangeNm: 3.0},
        }),
        shadowedTargetIds: [],
        fixtures: {},
        simTick: 1,
      }));
      const rangeList = extractAisTargets(stRange);
      assert.equal(rangeList.length, 2, `Range filter <=3.0 NM must keep exactly 2 vessels, got ${rangeList.length}`);
      assert.ok(rangeList.every(a => (a.rangeNm ?? a.range) <= 3.01), "Filtered AIS targets must all satisfy rangeNm <= 3.0");

      // Step 2: Range <= 3.0 NM AND Sector 330°..030° (wrapping across North)
      const stSector = unwrapArpaState(arpaMod.stepFar2127ArpaAis(arpaMod.initialFar2127ArpaAisState(), {
        worldState: ws,
        maritimeBus: bus,
        radarState: makeRadarState({
          ais: {
            enabled: true,
            maxRangeNm: 3.0,
            rangeFilterNm: 3.0,
            sectorFilter: {enabled: true, startDeg: 330, endDeg: 30, startBrgDeg: 330, endBrgDeg: 30},
          },
          aisFilters: {
            maxRangeNm: 3.0,
            rangeNm: 3.0,
            sectorEnabled: true,
            sectorStartDeg: 330,
            sectorEndDeg: 30,
            sector: {enabled: true, startDeg: 330, endDeg: 30},
          },
        }),
        shadowedTargetIds: [],
        fixtures: {},
        simTick: 1,
      }));
      const sectorList = extractAisTargets(stSector);
      assert.equal(sectorList.length, 1, `Range+sector filter must keep only NEAR NORTH, got ${sectorList.length}`);
      assert.equal(sectorList[0].mmsi, "574930201", "Remaining vessel must be NEAR NORTH (574930201)");
      assert.equal(fingerprint(bus), busFp, "AIS filtering must never mutate maritimeBus");
    },
  },

  {
    id: "T1-156",
    name: "AIS Vessel Class / Type Filter & Full Voyage Detail Readout",
    features: ["F30"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 8,
        targets: [
          {mmsi: "574930301", name: "MV SAIGON CARGO", callSign: "3WSC1", shipType: 70, navStatus: 0, azDeg: 30, rangeNm: 3.0, cogDeg: 210, sogKn: 14, lengthM: 185, beamM: 28},
          {mmsi: "574930302", name: "SY PLEASURE B", callSign: "3WPB2", shipType: 37, navStatus: 8, azDeg: 140, rangeNm: 3.5, cogDeg: 320, sogKn: 7, lengthM: 14, beamM: 4},
        ],
      });
      const ws = initialMaritimeWorldState(scen);
      const bus = projectMaritimeSensorBus(scen, ws);

      const stAll = unwrapArpaState(arpaMod.stepFar2127ArpaAis(arpaMod.initialFar2127ArpaAisState(), {
        worldState: ws,
        maritimeBus: bus,
        radarState: makeRadarState({ais: {enabled: true, maxRangeNm: 24, classFilter: "ALL"}}),
        shadowedTargetIds: [],
        fixtures: {},
        simTick: 1,
      }));
      const cargo = extractAisTargets(stAll).find(a => a.mmsi === "574930301");
      assert.ok(cargo, "Cargo AIS vessel must be present when classFilter=ALL");
      assert.equal(cargo.name, "MV SAIGON CARGO");
      assert.equal(cargo.callSign, "3WSC1");
      assert.equal(cargo.shipType, 70);
      assert.equal(cargo.navStatus, 0);
      assert.equal(cargo.lengthM, 185);
      assert.equal(cargo.beamM, 28);

      // Filter to Class A only (excluding Class B pleasure craft shipType 37)
      const stClassA = unwrapArpaState(arpaMod.stepFar2127ArpaAis(arpaMod.initialFar2127ArpaAisState(), {
        worldState: ws,
        maritimeBus: bus,
        radarState: makeRadarState({
          ais: {enabled: true, maxRangeNm: 24, classFilter: "CLASS_A"},
          aisFilters: {classFilter: "CLASS_A", shipClass: "A"},
        }),
        shadowedTargetIds: [],
        fixtures: {},
        simTick: 1,
      }));
      const filtered = extractAisTargets(stClassA);
      assert.equal(filtered.length, 1, `CLASS_A filter must keep only Class A cargo ship, got ${filtered.length}`);
      assert.equal(filtered[0].mmsi, "574930301");
    },
  },

  {
    id: "T1-157",
    name: "AIS Display Toggle (OFF <-> ON) via SXGA ais Box Preserves World Targets & Replay Parity",
    features: ["F30"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_BOXES}, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const scen = FAR2127_SCENARIOS.find(s => s.id === "far2127-open-sea-trial") ?? FAR2127_SCENARIOS[2];
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv);

      const busCount = drv.bus().aisTargets.length;
      assert.ok(busCount > 0, "Scenario maritimeBus must contain AIS targets");

      // Step ais box through ON and OFF states (supports 2-state OFF/ON or 3-state OFF/ON/FILT)
      let sawOn = false;
      let sawOff = false;
      for (let i = 0; i < 6; i++) {
        drv.tick(1);
        const info = getAisInfo(drv);
        assert.equal(drv.bus().aisTargets.length, busCount, "Toggling AIS display must never mutate maritimeBus.aisTargets");
        if (info.enabled) {
          assert.ok(info.count > 0, "When AIS display is ON, displayed AIS target count must be > 0");
          sawOn = true;
        } else {
          assert.equal(info.count, 0, "When AIS display is OFF, displayed AIS target count must be 0");
          sawOff = true;
        }
        if (sawOn && sawOff) break;
        drv.clickScreenBox("ais", FAR2127_SCREEN_BOXES);
      }
      assert.equal(sawOn && sawOff, true, "Clicking SXGA ais box must toggle cleanly between ON and OFF");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // =========================================================================
  // Feature F31: TT / AIS Target Association ([FUSION])
  // =========================================================================
  {
    id: "T1-158",
    name: "Collocated TT & AIS Targets Within Range/Bearing/Speed Gates Automatically Fuse ([FUSION])",
    features: ["F31"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 10,
        targets: [
          {mmsi: "574931001", name: "FUSION PARTNER", azDeg: 45, rangeNm: 3.0, cogDeg: 225, sogKn: 10},
        ],
      });
      const ws0 = initialMaritimeWorldState(scen);
      let st = unwrapArpaState(arpaMod.initialFar2127ArpaAisState());
      st = unwrapArpaState(arpaMod.acquireFar2127ArpaTarget(st, ws0, makeAcquireParams(ws0.ownship, ws0.targets[0], 0, {fastArpaAcq: true})));

      const radarState = makeRadarState({
        aisEnabled: true,
        fusionEnabled: true,
        fusionPriority: "TT",
        fusion: {enabled: true, priority: "TT", rangeGateNm: 0.3, bearingGateDeg: 5, speedGateKn: 3},
      });
      const {st: stReady} = stabilizeTracks(arpaMod, st, scen, ws0, radarState, {fastArpaAcq: true, maxTicks: 8});

      const tt = extractArpaTargets(stReady)[0];
      const ais = extractAisTargets(stReady)[0];
      assert.ok(tt && ais, "Both TT and AIS representations must exist for collocated ship");
      assert.equal(
        isTargetFused(tt, stReady) || isTargetFused(ais, stReady),
        true,
        "Collocated TT and AIS target within range/bearing/speed gates must fuse under [FUSION]",
      );
    },
  },

  {
    id: "T1-159",
    name: "Non-Collocated TT & AIS Targets Outside Association Gates Remain Distinct (No False Fusion)",
    features: ["F31"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        targets: [
          {mmsi: "574931101", name: "TT ONLY TARGET", azDeg: 45, rangeNm: 3.0, cogDeg: 90, sogKn: 10},
          {mmsi: "574931102", name: "AIS ONLY TARGET", azDeg: 225, rangeNm: 5.0, cogDeg: 270, sogKn: 12},
        ],
      });
      const ws = initialMaritimeWorldState(scen);
      const rawBus = projectMaritimeSensorBus(scen, ws);
      // Supply ONLY Target B in AIS feed while acquiring ONLY Target A as TT
      const splitBus = {
        ...rawBus,
        aisTargets: rawBus.aisTargets.filter(a => a.mmsi === "574931102"),
      };

      let st = unwrapArpaState(arpaMod.initialFar2127ArpaAisState());
      st = unwrapArpaState(arpaMod.acquireFar2127ArpaTarget(st, ws, makeAcquireParams(ws.ownship, ws.targets[0], 0, {fastArpaAcq: true})));
      const radarState = makeRadarState({
        aisEnabled: true,
        fusionEnabled: true,
        fusionPriority: "TT",
        fusion: {enabled: true, priority: "TT", rangeGateNm: 0.3, bearingGateDeg: 5, speedGateKn: 3},
      });

      for (let tick = 1; tick <= 5; tick++) {
        st = unwrapArpaState(arpaMod.stepFar2127ArpaAis(st, {
          worldState: ws,
          maritimeBus: splitBus,
          radarState,
          shadowedTargetIds: [],
          fixtures: {fastArpaAcq: true},
          simTick: tick,
        }));
      }

      const tt = extractArpaTargets(st)[0];
      const ais = extractAisTargets(st)[0];
      assert.ok(tt && ais, "Independent TT and AIS tracks must both be retained");
      assert.equal(isTargetFused(tt, st), false, "TT 180° away from AIS target must NEVER false-fuse");
      assert.equal(isTargetFused(ais, st), false, "AIS 180° away from TT target must NEVER false-fuse");
    },
  },

  {
    id: "T1-160",
    name: "Fusion Priority Setting (TT Priority vs AIS Priority) Governs Merged Track Source",
    features: ["F31"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 10,
        targets: [
          {mmsi: "574931201", name: "PRIORITY SHIP", azDeg: 35, rangeNm: 3.0, cogDeg: 215, sogKn: 12},
        ],
      });

      const runWithPriority = priority => {
        let ws = initialMaritimeWorldState(scen);
        let st = unwrapArpaState(arpaMod.initialFar2127ArpaAisState());
        st = unwrapArpaState(arpaMod.acquireFar2127ArpaTarget(st, ws, makeAcquireParams(ws.ownship, ws.targets[0], 0, {fastArpaAcq: true})));
        const radarState = makeRadarState({
          aisEnabled: true,
          fusionEnabled: true,
          fusionPriority: priority,
          fusion: {enabled: true, priority, rangeGateNm: 0.3, bearingGateDeg: 5, speedGateKn: 3},
        });
        // Supply a slight within-gate kinematic delta between radar TT (12.0 kn) and AIS (+0.04 NM, 13.0 kn)
        for (let tick = 1; tick <= 8; tick++) {
          ws = advanceMaritimeWorld(scen, ws, 1);
          const rawBus = projectMaritimeSensorBus(scen, ws);
          const ais0 = rawBus.aisTargets[0];
          const shiftedPos = offsetLatLon(ais0.lat, ais0.lon, 35, 0.04);
          const encShifted = computeEncounterKinematics(ws.ownship, {
            ...ais0,
            lat: shiftedPos.lat,
            lon: shiftedPos.lon,
            sogKn: ais0.sogKn + 1.0,
          });
          const perturbedAis = {
            ...ais0,
            lat: shiftedPos.lat,
            lon: shiftedPos.lon,
            sogKn: ais0.sogKn + 1.0,
            ...(typeof ais0.speedKn === "number" ? {speedKn: ais0.speedKn + 1.0} : {}),
            ...(typeof ais0.rangeNm === "number" ? {rangeNm: encShifted.rangeNm} : {}),
            ...(typeof ais0.bearingDeg === "number" ? {bearingDeg: encShifted.bearingDeg} : {}),
          };
          const offsetBus = {...rawBus, aisTargets: [perturbedAis]};
          st = unwrapArpaState(arpaMod.stepFar2127ArpaAis(st, {
            worldState: ws,
            maritimeBus: offsetBus,
            radarState,
            shadowedTargetIds: [],
            fixtures: {fastArpaAcq: true},
            simTick: tick,
          }));
          const tracks = extractArpaTargets(st);
          if (tracks.length > 0 && tracks.every(isTrackingStatus) && tick >= 4) {
            break;
          }
        }
        return st;
      };

      const stTt = runWithPriority("TT");
      const stAis = runWithPriority("AIS");

      const tt1 = extractArpaTargets(stTt)[0];
      const ais1 = extractAisTargets(stTt)[0];
      const tt2 = extractArpaTargets(stAis)[0];
      const ais2 = extractAisTargets(stAis)[0];

      assert.equal(isTargetFused(tt1, stTt) || isTargetFused(ais1, stTt), true, "Pair within 0.04 NM / 1.0 kn gate must fuse under TT priority");
      assert.equal(isTargetFused(tt2, stAis) || isTargetFused(ais2, stAis), true, "Pair within 0.04 NM / 1.0 kn gate must fuse under AIS priority");
      assert.notEqual(fingerprint(stTt), fingerprint(stAis), "TT priority and AIS priority must produce distinct fusion outcomes");

      const readRecordedPriority = (st, tt, ais) => {
        const pair0 = (st.fusedPairs ?? st.associations ?? st.fusion?.pairs ?? [])[0] ?? null;
        const merged0 = (st.mergedTargets ?? st.fusedTargets ?? [])[0] ?? pair0?.merged ?? null;
        const candidates = [
          st.fusionPriority,
          st.fusion?.priority,
          st.fusion?.primarySource,
          pair0?.priority,
          pair0?.primarySource,
          pair0?.source,
          pair0?.winner,
          merged0?.priority,
          merged0?.primarySource,
          merged0?.source,
          tt?.fusionPriority,
          tt?.primarySource,
          tt?.fusionSource,
          tt?.fusion?.priority,
          tt?.fusion?.primarySource,
          ais?.fusionPriority,
          ais?.primarySource,
          ais?.fusionSource,
          ais?.fusion?.priority,
          ais?.fusion?.primarySource,
        ];
        for (const c of candidates) {
          if (typeof c === "string" && c.trim().length > 0) {
            const u = c.trim().toUpperCase();
            if (u === "TT" || u === "ARPA" || u === "RADAR") return "TT";
            if (u === "AIS") return "AIS";
          }
        }
        return null;
      };

      const prio1 = readRecordedPriority(stTt, tt1, ais1);
      const prio2 = readRecordedPriority(stAis, tt2, ais2);
      assert.equal(prio1, "TT", `Expected explicit TT priority/primarySource recorded in fusion state/targets/pairs, got ${String(prio1)}`);
      assert.equal(prio2, "AIS", `Expected explicit AIS priority/primarySource recorded in fusion state/targets/pairs, got ${String(prio2)}`);

      // Verify prioritized sensor kinematics are preserved (radar TT = 12.0 kn vs AIS = 13.0 kn)
      const isSuppressed = t => asBool(t?.suppressed ?? t?.isSuppressed ?? t?.hiddenByFusion ?? t?.fusionSuppressed ?? t?.secondary ?? t?.isSecondary, false)
        || String(t?.fusionRole ?? t?.role ?? "").toUpperCase() === "SECONDARY";
      const isPrimary = t => asBool(t?.primary ?? t?.isPrimary ?? t?.fusionPrimary ?? t?.displayPrimary, false)
        || String(t?.fusionRole ?? t?.role ?? "").toUpperCase() === "PRIMARY";
      const pickMergedSpeed = st => {
        const pair0 = (st.fusedPairs ?? st.associations ?? st.fusion?.pairs ?? [])[0] ?? null;
        const merged0 = (st.mergedTargets ?? st.fusedTargets ?? [])[0] ?? pair0?.merged ?? pair0;
        return pickFinite(merged0?.sogKn, merged0?.speedKn);
      };

      const mergedSpdTt = pickMergedSpeed(stTt);
      const mergedSpdAis = pickMergedSpeed(stAis);
      const hasRoleFlags = isPrimary(tt1) || isSuppressed(ais1) || isPrimary(ais1) || isSuppressed(tt1)
        || isPrimary(tt2) || isSuppressed(ais2) || isPrimary(ais2) || isSuppressed(tt2);

      if (hasRoleFlags) {
        assert.ok(
          (isPrimary(tt1) || isSuppressed(ais1)) && !isPrimary(ais1) && !isSuppressed(tt1),
          "TT-priority fusion role flags must mark radar TT as primary / AIS as suppressed without contradiction",
        );
        assert.ok(
          (isPrimary(ais2) || isSuppressed(tt2)) && !isPrimary(tt2) && !isSuppressed(ais2),
          "AIS-priority fusion role flags must mark AIS as primary / radar TT as suppressed without contradiction",
        );
      }

      if (mergedSpdTt !== null || mergedSpdAis !== null) {
        assert.ok(mergedSpdTt !== null && Math.abs(mergedSpdTt - 12.0) <= 0.4, `TT-priority merged speed must preserve radar TT 12.0 kn, got ${mergedSpdTt}`);
        assert.ok(mergedSpdAis !== null && Math.abs(mergedSpdAis - 13.0) <= 0.4, `AIS-priority merged speed must preserve AIS 13.0 kn, got ${mergedSpdAis}`);
      } else {
        const spdTt = pickFinite(tt1.sogKn, tt1.speedKn);
        const spdAis = pickFinite(ais2.sogKn, ais2.speedKn);
        assert.ok(spdTt !== null && Math.abs(spdTt - 12.0) <= 0.4, `TT-priority primary/radar track must preserve 12.0 kn, got ${spdTt}`);
        assert.ok(spdAis !== null && Math.abs(spdAis - 13.0) <= 0.4, `AIS-priority primary/AIS track must preserve 13.0 kn, got ${spdAis}`);
      }
    },
  },

  {
    id: "T1-161",
    name: "Fused [FUSION] Dangerous Pair Strictly Preserves CPA/TCPA Collision Alarm",
    features: ["F31"],
    edgeCases: [],
    async run() {
      const arpaMod = await loadArpaAis();
      const scen = buildSyntheticFarScenario({
        ownshipHdgDeg: 0,
        ownshipSogKn: 12,
        targets: [
          {mmsi: "574931301", name: "COLLISION RISK", azDeg: 0, rangeNm: 4.0, cogDeg: 180, sogKn: 12},
        ],
      });
      const ws0 = initialMaritimeWorldState(scen);
      let st = unwrapArpaState(arpaMod.initialFar2127ArpaAisState());
      st = unwrapArpaState(arpaMod.acquireFar2127ArpaTarget(st, ws0, makeAcquireParams(ws0.ownship, ws0.targets[0], 0, {fastArpaAcq: true})));
      const radarState = makeRadarState({
        cpaLimitNm: 1.0,
        tcpaLimitMin: 20,
        aisEnabled: true,
        fusionEnabled: true,
        fusionPriority: "AIS",
        fusion: {enabled: true, priority: "AIS", rangeGateNm: 0.3, bearingGateDeg: 5, speedGateKn: 3},
      });
      const {st: stReady} = stabilizeTracks(arpaMod, st, scen, ws0, radarState, {fastArpaAcq: true, maxTicks: 8});

      const tt = extractArpaTargets(stReady)[0];
      const ais = extractAisTargets(stReady)[0];
      assert.equal(isTargetFused(tt, stReady) || isTargetFused(ais, stReady), true, "Head-on TT+AIS pair must fuse");

      const dangerMarked = asBool(tt?.dangerous ?? tt?.isDangerous, false)
        || asBool(ais?.dangerous ?? ais?.isDangerous, false);
      const alarms = extractAlarms(stReady);
      const hasCpaAlarm = alarms.some(a => /CPA|COLLISION|DANGER/i.test(String(a?.id ?? a?.type ?? a?.code ?? a?.message ?? "")));
      assert.equal(dangerMarked, true, "Fused dangerous target must NEVER lose dangerous flag");
      assert.equal(hasCpaAlarm, true, "Fused dangerous target must preserve CPA/TCPA collision alarm");
    },
  },

  {
    id: "T1-162",
    name: "Toggling [FUSION] ON <-> OFF Cleanly Merges & Separates Tracks Through FAR2127_ADAPTER with Replay",
    features: ["F31"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_BOXES, FAR2127_SCREEN_GEOMETRY}, model, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadModel(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const scen = FAR2127_SCENARIOS.find(s => s.id === "far2127-open-sea-trial") ?? FAR2127_SCENARIOS[2];
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: scen});
      bootToTx(drv, {useSkipWarmup: true});
      drv.fixture("fastArpaAcq", true);

      if (!getAisInfo(drv).enabled) {
        drv.clickScreenBox("ais", FAR2127_SCREEN_BOXES);
      }
      const w = drv.world();
      const scaleNm = getRangeInfo(drv).rangeNm;
      const inRange = w.targets.find(t => computeEncounterKinematics(w.ownship, t).rangeNm < scaleNm * 0.85) ?? w.targets[0];
      const px = targetToPpiPixel(FAR2127_SCREEN_GEOMETRY, w.ownship, inRange, scaleNm, getPresentationInfo(drv).presentationMode);
      drv.touch(px.x, px.y, "move");
      drv.press("acq");
      drv.tick(4);

      patchSettingsSafe(drv, model, target => {
        setSettingByCandidates(
          target,
          [/^fusionEnabled$/i, /^targetFusion$/i, /^aisFusion$/i],
          [[[/^fusion$/i, /^ais$/i, /^arpa$/i], [/^enabled$/i, /^fusionEnabled$/i]]],
          true,
          "fusionEnabled=true",
        );
      });
      drv.tick(2);
      assert.equal(getAisInfo(drv).fusionEnabled, true, "[FUSION] must report enabled when toggled ON");

      patchSettingsSafe(drv, model, target => {
        setSettingByCandidates(
          target,
          [/^fusionEnabled$/i, /^targetFusion$/i, /^aisFusion$/i],
          [[[/^fusion$/i, /^ais$/i, /^arpa$/i], [/^enabled$/i, /^fusionEnabled$/i]]],
          false,
          "fusionEnabled=false",
        );
      });
      drv.tick(2);
      assert.equal(getAisInfo(drv).fusionEnabled, false, "[FUSION] must report disabled when toggled OFF");
      assert.ok(getArpaInfo(drv).count >= 1 && getAisInfo(drv).count >= 1, "Disabling [FUSION] must keep TT and AIS tracks intact and independent");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
];
