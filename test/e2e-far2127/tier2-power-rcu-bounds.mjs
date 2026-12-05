/**
 * FURUNO FAR-2127 Opaque-Box E2E Suite — Tier 2, Suite 1
 * Power, Magnetron Warm-Up, STBY/TX, Antenna Radiators/RPM, Dual RCU-014/015 & Trackball/Keys Bounds (T2-001..T2-050)
 * Covers: F01–F10 (5 boundary/error tests each = 50 tests); E01, E02, E10, E18.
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
  CORE_CONTRACT_VERSION,
  EVENT_SCHEMA_VERSION,
  REPLAY_ENVELOPE_VERSION,
  TICK_DURATION_MS,
  asBool,
  assertCanonicalJsonValue,
  assertDeepFrozen,
  classifyHoldDurationMs,
  createFarBridgeDriver,
  fingerprint,
  getAlarmInfo,
  getArpaInfo,
  getDisplayInfo,
  getDspInfo,
  getMeasurementInfo,
  getMenuInfo,
  getPowerMode,
  getRangeInfo,
  getRcuVariant,
  getTrailInfo,
  getWarmupRemaining,
  initialMaritimeWorldState,
  validateInput,
} from "./helpers/session-driver.mjs";
import {
  EXPECTED_FAR2127_ANTENNAS,
  EXPECTED_FAR2127_CONTROL_IDS,
  EXPECTED_FAR2127_FIXTURES,
  EXPECTED_FAR2127_HOLD_THRESHOLDS,
  EXPECTED_FAR2127_RPMS,
  buildSyntheticFarScenario,
  checkTwoTargetAngularResolution,
  computeRadarSnrDb,
  computeSweepRateDegPerSec,
  countAbove,
  evalFar2127GridStrict,
  latLonToLocalNm,
  meanGridEnergy,
  normalizeDeg360,
} from "./helpers/signal-oracle.mjs";

export const TIER = 2;
export const SUITE = "tier2-power-rcu-bounds";

// ============================================================================
// Self-Contained Anti-Fragile Opaque-Box Helpers
// ============================================================================

const CONTROL_ID_RE = /^[a-z][a-z0-9_-]{1,23}$/;

function bootToTx(drv) {
  drv.powerOnToTransmit({fastWarmup: true});
  assert.equal(getPowerMode(drv), "transmit", "Radar must reach transmit after fastWarmup + stby_tx");
}

function normRcu(val) {
  const s = String(val ?? "").toUpperCase();
  if (/RCU[-_\s]?015/.test(s)) return "RCU-015";
  if (/RCU[-_\s]?014/.test(s)) return "RCU-014";
  return s;
}

function pickFinite(...vals) {
  for (const v of vals) {
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return null;
}

function readHours(drv) {
  const p = drv.probe();
  return {
    onTimeSec: pickFinite(p.onTimeSec, p.power?.onTimeSec, p.counters?.onTimeSec, p.hours?.onTimeSec),
    txTimeSec: pickFinite(p.txTimeSec, p.power?.txTimeSec, p.counters?.txTimeSec, p.hours?.txTimeSec),
  };
}

function readBrill(drv) {
  const p = drv.probe();
  return pickFinite(getDisplayInfo(p).brill, p.screenBrillPct, p.display?.screenBrillPct);
}

function readHlOff(drv) {
  const p = drv.probe();
  return getDisplayInfo(p).hlOff || asBool(p.hlOffHeld, false);
}

function readSweepAngle(drv) {
  const p = drv.probe();
  return pickFinite(
    p.sweepAzimuthDeg,
    p.sweepAngleDeg,
    p.sweepDeg,
    p.antennaAzimuthDeg,
    p.antenna?.sweepAzimuthDeg,
    p.antenna?.sweepAngleDeg,
  );
}

function readCursor(drv) {
  const p = drv.probe();
  const c = getMeasurementInfo(p).cursor;
  return {
    x: pickFinite(p.cursorXPx, c?.x, p.cursorX),
    y: pickFinite(p.cursorYPx, c?.y, p.cursorY),
    region: p.cursorRegion ?? c?.region ?? null,
    hoverBoxId: p.cursorHoverBoxId ?? c?.hoverBoxId ?? null,
    rangeNm: pickFinite(p.cursorRangeNm, c?.rangeNm),
    bearingDeg: pickFinite(p.cursorBearingDeg, c?.bearingDeg),
  };
}

function readEbl1(drv) {
  const p = drv.probe();
  const e = getMeasurementInfo(p).ebl1;
  return {
    active: asBool(p.ebl1Active ?? e?.enabled ?? e?.active, false),
    deg: pickFinite(p.ebl1Deg, e?.bearingDeg, e?.deg),
  };
}

function readVrm1(drv) {
  const p = drv.probe();
  const v = getMeasurementInfo(p).vrm1;
  return {
    active: asBool(p.vrm1Active ?? v?.enabled ?? v?.active, false),
    nm: pickFinite(p.vrm1Nm, v?.rangeNm, v?.nm),
  };
}

function readOffCenter(drv) {
  const p = drv.probe();
  const r = getRangeInfo(p);
  return {
    active: asBool(p.offCenterActive ?? r.offCenter?.enabled ?? r.offCenter, false),
    frac: pickFinite(p.offCenterFrac, r.offCenter?.normR, 0) ?? 0,
  };
}

function readSeaAuto(drv) {
  const p = drv.probe();
  return getDspInfo(p).acSeaAuto || String(p.seaAutoMode ?? "").toUpperCase() === "AUTO";
}

function readRainAuto(drv) {
  const p = drv.probe();
  return getDspInfo(p).acRainAuto || String(p.rainAutoMode ?? "").toUpperCase() === "AUTO";
}

function readTuneAuto(drv) {
  const p = drv.probe();
  return getDspInfo(p).tuneAuto || String(p.tuneMode ?? "").toUpperCase() === "AUTO";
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
  return {payload: candidate, resolvedKeys, targetSample: target};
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
  // Step 1: prove signing strategy produces a valid decodable baseline envelope
  const baseline = decodeWithAutoSign(modelMod, encoded, []);
  assert.ok(baseline.decoded && typeof baseline.decoded === "object", `${label}: baseline decode must succeed`);
  // Step 2: inject the invalid value with fresh valid signature using the same strategy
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

function assertRejectsInvalidInput(adapter, drv, input, expectedErrClass, label) {
  assert.throws(
    () => validateInput(input, adapter),
    expectedErrClass,
    `${label}: validateInput must reject`,
  );
  assert.throws(
    () => drv.dispatch(input),
    expectedErrClass,
    `${label}: drv.dispatch must reject`,
  );
}

function closeMenuCompletely(drv) {
  for (let i = 0; i < 4 && getMenuInfo(drv).open; i++) {
    drv.press("menu");
  }
}

function worldTargets(world) {
  return Array.isArray(world?.targets) ? world.targets : (Array.isArray(world?.traffic) ? world.traffic : []);
}

function positionCursorOnTrafficTarget(drv, target, geom) {
  const world = drv.world();
  const own = world.ownship;
  const activeRangeNm = getRangeInfo(drv).rangeNm ?? 6;
  const {rangeNm: rngNm, bearingDeg: trueBrgDeg} = latLonToLocalNm(own.lat, own.lon, target.lat, target.lon);
  const pres = String(drv.probe().effectivePresentationMode ?? drv.probe().presentationMode ?? "HU").toUpperCase();
  const displayBrgDeg = pres === "NU" ? trueBrgDeg : normalizeDeg360(trueBrgDeg - (own.hdgDeg ?? 0));
  const rad = (displayBrgDeg * Math.PI) / 180;
  const normR = rngNm / activeRangeNm;
  const px = Math.round(geom.ppiCenterX + Math.sin(rad) * normR * geom.ppiRadius);
  const py = Math.round(geom.ppiCenterY - Math.cos(rad) * normR * geom.ppiRadius);
  drv.touch(px, py, "move");
  return {px, py, rngNm, trueBrgDeg};
}

// ============================================================================
// Suite 1: 50 Boundary & Error Tests (T2-001 .. T2-050)
// ============================================================================

export const TESTS = [
  // --------------------------------------------------------------------------
  // F01: System Power On/Off & Flip-Cover Switch (T2-001 .. T2-005)
  // --------------------------------------------------------------------------
  {
    id: "T2-001",
    name: "World Clock Isolation While Radar Is OFF (Ownship & Traffic Advance Deterministically)",
    features: ["F01"],
    edgeCases: ["E02"],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      assert.equal(getPowerMode(drv), "off", "Initial power state must be off");
      const w0 = drv.world();
      assert.equal(w0.simTick, 0, "Initial world simTick must be 0");
      const own0 = {lat: w0.ownship.lat, lon: w0.ownship.lon};
      const traffic0 = worldTargets(w0).map(t => ({mmsi: t.mmsi, lat: t.lat, lon: t.lon, sogKn: t.sogKn}));

      drv.tick(20);
      assert.equal(getPowerMode(drv), "off", "Radar must remain off while world ticks");
      const w1 = drv.world();
      assert.equal(w1.simTick, 20, "World simTick must advance to 20 while radar is OFF");
      const ownDelta = Math.abs(w1.ownship.lat - own0.lat) + Math.abs(w1.ownship.lon - own0.lon);
      assert.ok(ownDelta > 1e-6, `Ownship must move during 20 ticks while radar is OFF (delta=${ownDelta})`);
      const movedTraffic = worldTargets(w1).filter((t, i) => {
        const prev = traffic0[i];
        return prev && (Math.abs(t.lat - prev.lat) + Math.abs(t.lon - prev.lon) > 1e-6);
      });
      assert.ok(movedTraffic.length >= 1, "Moving traffic vessels must advance while radar is OFF");
      const hours = readHours(drv);
      assert.equal(hours.txTimeSec, 0, "txTimeSec must remain 0 while radar is OFF");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-002",
    name: "Power Hold-Key Blur/Cancel Aborts Power-On & Power-Off With Zero Stuck Hold State",
    features: ["F01"],
    edgeCases: ["E10"],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      assert.equal(getPowerMode(drv), "off");

      // Cancel during OFF must not power on and must clear heldControls
      drv.down("power");
      drv.cancel("power");
      assert.equal(getPowerMode(drv), "off", "Cancel after down(power) while OFF must remain off");
      // Second down/cancel proves no stuck hold state
      drv.down("power");
      drv.cancel("power");
      assert.equal(getPowerMode(drv), "off");

      // Boot to transmit, then cancel power-off hold
      bootToTx(drv);
      drv.down("power");
      drv.cancel("power");
      assert.equal(getPowerMode(drv), "transmit", "Cancel after down(power) while TX must abort power-off");
      // Second down/cancel proves zero stuck hold
      drv.down("power");
      drv.cancel("power");
      assert.equal(getPowerMode(drv), "transmit");

      // Subsequent genuine long hold still shuts down cleanly
      drv.holdPress("power", 3200);
      assert.equal(getPowerMode(drv), "off", "Genuine >3000ms power hold must still shut down after prior cancels");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-003",
    name: "Exact Power Hold Boundary: 3000ms Short Stays ON vs 3001ms Long Powers OFF",
    features: ["F01"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      assert.equal(classifyHoldDurationMs(3000, 3000), "short", "3000ms must classify as short (strict > boundary)");
      assert.equal(classifyHoldDurationMs(3001, 3000), "long", "3001ms must classify as long");

      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      bootToTx(drv);
      drv.holdPress("power", 3000);
      assert.equal(getPowerMode(drv), "transmit", "Exact 3000ms hold must NOT power off FAR-2127");
      drv.holdPress("power", 3001);
      assert.equal(getPowerMode(drv), "off", "Exact 3001ms hold must power off FAR-2127");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-004",
    name: "Power Edge Protocol Integrity: Reject Direct Press, Duplicate Down, Orphan Up/Cancel & Invalid Duration",
    features: ["F01"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      const beforeHash = drv.hash();

      assertRejectsInvalidInput(FAR2127_ADAPTER, drv, {kind: "press", control: "power"}, TypeError, "press power");
      assert.throws(() => drv.up("power", 100), Error, "Orphan up(power) must be rejected");
      assert.throws(() => drv.cancel("power"), Error, "Orphan cancel(power) must be rejected");
      assert.equal(drv.hash(), beforeHash, "Rejected power events must not mutate session");

      drv.down("power");
      assert.throws(() => drv.down("power"), Error, "Duplicate down(power) while held must be rejected");
      for (const badDur of [-1, 120001, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.throws(
          () => drv.up("power", badDur),
          RangeError,
          `Invalid power up duration ${String(badDur)} must throw RangeError`,
        );
      }
      drv.cancel("power");
      assert.equal(getPowerMode(drv), "off");
      drv.assertCanonicalState();
    },
  },
  {
    id: "T2-005",
    name: "Long Power Hold (>3000ms) Cleanly Shuts Down From Every Active State (WARMUP, STANDBY, TRANSMIT)",
    features: ["F01"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();

      // (a) Shutdown from WARMUP
      const dWarm = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      dWarm.holdPress("power", 150);
      assert.equal(getPowerMode(dWarm), "warmup");
      dWarm.holdPress("power", 3001);
      assert.equal(getPowerMode(dWarm), "off", "Long power hold from warmup must shut down");
      dWarm.assertCanonicalState();
      dWarm.verifyReplay();

      // (b) Shutdown from STANDBY
      const dStby = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      dStby.powerOnToStandby({fastWarmup: true});
      assert.equal(getPowerMode(dStby), "standby");
      dStby.holdPress("power", 3001);
      assert.equal(getPowerMode(dStby), "off", "Long power hold from standby must shut down");
      dStby.assertCanonicalState();
      dStby.verifyReplay();

      // (c) Shutdown from TRANSMIT
      const dTx = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      bootToTx(dTx);
      dTx.holdPress("power", 3001);
      assert.equal(getPowerMode(dTx), "off", "Long power hold from transmit must shut down");
      dTx.assertCanonicalState();
      dTx.verifyReplay();
    },
  },

  // --------------------------------------------------------------------------
  // F02: Magnetron Warm-Up (180s) + Overrides (T2-006 .. T2-010)
  // --------------------------------------------------------------------------
  {
    id: "T2-006",
    name: "Magnetron Warm-Up TX Block: stby_tx Key Blocked Throughout Authentic 180s Countdown",
    features: ["F02"],
    edgeCases: ["E01"],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      drv.holdPress("power", 150);
      assert.equal(getPowerMode(drv), "warmup");
      assert.equal(getWarmupRemaining(drv), 180, "Authentic warmup must start at 180s");

      // Attempt TX at t=0, t=60, t=179
      for (const deltaTicks of [0, 60, 119]) {
        if (deltaTicks > 0) drv.tick(deltaTicks);
        drv.press("stby_tx");
        assert.equal(getPowerMode(drv), "warmup", "stby_tx must remain blocked during warmup");
        const p = drv.probe();
        const cue = p.statusCue ?? p.statusMessage ?? p.lastCue ?? p.guidance?.left ?? "";
        assert.ok(typeof cue === "string" && cue.length > 0, "Blocked TX during warmup must provide a status cue");
        assert.equal(readHours(drv).txTimeSec, 0, "txTimeSec must stay 0 throughout warmup");
      }
      assert.equal(getWarmupRemaining(drv), 1, "At t=179s warmupRemainingSec must be 1");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-007",
    name: "Magnetron Warm-Up TX Block: SXGA tx_stby Box Blocked During fastWarmup Until Exact 5th Tick",
    features: ["F02"],
    edgeCases: ["E01"],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCREEN_BOXES}] = await Promise.all([loadAdapter(), loadSpec()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      drv.fixture("fastWarmup", true);
      drv.holdPress("power", 150);
      assert.equal(getPowerMode(drv), "warmup");
      assert.equal(getWarmupRemaining(drv), 5, "fastWarmup must start at 5s");

      // Tick 0: clicking tx_stby box must remain blocked
      drv.clickScreenBox("tx_stby", FAR2127_SCREEN_BOXES);
      assert.equal(getPowerMode(drv), "warmup", "tx_stby box click at t=0 must remain in warmup");
      assert.equal(readHours(drv).txTimeSec, 0);

      // Tick 4: 1s remaining, still blocked
      drv.tick(4);
      assert.equal(getPowerMode(drv), "warmup");
      assert.equal(getWarmupRemaining(drv), 1);
      drv.clickScreenBox("tx_stby", FAR2127_SCREEN_BOXES);
      assert.equal(getPowerMode(drv), "warmup", "tx_stby box click at t=4 must remain in warmup");
      assert.equal(readHours(drv).txTimeSec, 0);

      // Exact 5th tick reaches standby; tx_stby now enters transmit
      drv.tick(1);
      assert.equal(getPowerMode(drv), "standby");
      assert.equal(getWarmupRemaining(drv), 0);
      drv.clickScreenBox("tx_stby", FAR2127_SCREEN_BOXES);
      assert.equal(getPowerMode(drv), "transmit", "tx_stby box click after warmup must enter transmit");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-008",
    name: "Authentic 180s Magnetron Warm-Up Exact Boundary: 179 Ticks Still Warmup vs 180 Ticks Standby",
    features: ["F02"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      drv.holdPress("power", 150);
      drv.tick(179);
      assert.equal(getPowerMode(drv), "warmup", "After 179 ticks radar must still be in warmup");
      assert.equal(getWarmupRemaining(drv), 1, "After 179 ticks remaining warmup must be 1s");
      drv.press("stby_tx");
      assert.equal(getPowerMode(drv), "warmup", "TX must still be blocked at 179s");

      drv.tick(1);
      assert.equal(getPowerMode(drv), "standby", "Exact 180th tick must transition warmup -> standby");
      assert.equal(getWarmupRemaining(drv), 0);
      drv.press("stby_tx");
      assert.equal(getPowerMode(drv), "transmit");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-009",
    name: "Warm-Up Override Boundaries (fastWarmup & skipWarmup) Never Underflow Below 0s",
    features: ["F02"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();

      // skipWarmup immediate transition
      const dSkip = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      dSkip.fixture("skipWarmup", true);
      dSkip.holdPress("power", 150);
      assert.equal(getPowerMode(dSkip), "standby", "skipWarmup must transition immediately to standby");
      assert.equal(getWarmupRemaining(dSkip), 0);
      dSkip.tick(5);
      assert.equal(getWarmupRemaining(dSkip), 0, "warmupRemainingSec must never underflow below 0");

      // Mid-warmup override toggling
      const dMid = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      dMid.holdPress("power", 150);
      dMid.tick(3);
      dMid.fixture("fastWarmup", true);
      dMid.tick(2);
      assert.ok(getWarmupRemaining(dMid) >= 0, "warmupRemainingSec >= 0 after enabling fastWarmup mid-warmup");
      dMid.fixture("fastWarmup", false);
      dMid.tick(2);
      assert.ok(getWarmupRemaining(dMid) >= 0);
      dMid.fixture("skipWarmup", true);
      assert.equal(getPowerMode(dMid), "standby");
      assert.equal(getWarmupRemaining(dMid), 0);
      dMid.fixture("skipWarmup", false);
      dMid.tick(5);
      assert.equal(getWarmupRemaining(dMid), 0);
      dMid.assertCanonicalState();
      dMid.verifyReplay();
    },
  },
  {
    id: "T2-010",
    name: "ON TIME vs TX TIME Counter Bounds Across OFF, WARMUP, STANDBY & TRANSMIT",
    features: ["F02"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});

      // OFF: 5 ticks -> both 0
      drv.tick(5);
      let h = readHours(drv);
      assert.equal(h.onTimeSec, 0, "onTimeSec must be 0 in OFF");
      assert.equal(h.txTimeSec, 0, "txTimeSec must be 0 in OFF");

      // WARMUP (fastWarmup 5s): onTime increments, txTime remains 0
      drv.fixture("fastWarmup", true);
      drv.holdPress("power", 150);
      drv.tick(5);
      assert.equal(getPowerMode(drv), "standby");
      h = readHours(drv);
      assert.ok(h.onTimeSec >= 5, `onTimeSec must advance during warmup (got ${h.onTimeSec})`);
      assert.equal(h.txTimeSec, 0, "txTimeSec must remain 0 during warmup");

      // STANDBY: 5 ticks -> onTime +5, txTime still 0
      const onBeforeStby = h.onTimeSec;
      drv.tick(5);
      h = readHours(drv);
      assert.equal(h.onTimeSec, onBeforeStby + 5, "onTimeSec must advance +5 in standby");
      assert.equal(h.txTimeSec, 0, "txTimeSec must stay 0 in standby");

      // TRANSMIT: 5 ticks -> both +5
      drv.press("stby_tx");
      assert.equal(getPowerMode(drv), "transmit");
      const onBeforeTx = h.onTimeSec;
      drv.tick(5);
      h = readHours(drv);
      assert.equal(h.onTimeSec, onBeforeTx + 5, "onTimeSec must advance +5 in transmit");
      assert.equal(h.txTimeSec, 5, "txTimeSec must advance +5 in transmit");

      // OFF again: counters freeze
      drv.powerOff();
      assert.equal(getPowerMode(drv), "off");
      const frozenOn = h.onTimeSec;
      const frozenTx = h.txTimeSec;
      drv.tick(5);
      h = readHours(drv);
      assert.equal(h.onTimeSec, frozenOn, "onTimeSec must freeze after power off");
      assert.equal(h.txTimeSec, frozenTx, "txTimeSec must freeze after power off");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // --------------------------------------------------------------------------
  // F03: STBY / TX Transmission Toggle (T2-011 .. T2-015)
  // --------------------------------------------------------------------------
  {
    id: "T2-011",
    name: "stby_tx Key & tx_stby Box Strictly Blocked in OFF & WARMUP States With Zero RF Grid Output",
    features: ["F03"],
    edgeCases: ["E01"],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCREEN_BOXES}, {getFar2127ScenarioById}, {evaluateFar2127PolarEchoGrid}] =
        await Promise.all([loadAdapter(), loadSpec(), loadScenarios(), loadSignal()]);
      const coastal = getFar2127ScenarioById("far2127-coastal-fairway");
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: coastal});

      // In OFF
      drv.press("stby_tx");
      drv.clickScreenBox("tx_stby", FAR2127_SCREEN_BOXES);
      assert.equal(getPowerMode(drv), "off", "stby_tx key & box must be blocked in OFF");
      assert.equal(readHours(drv).txTimeSec, 0);
      const offGrid = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: drv.world(),
        scenario: coastal,
        radarState: {powerMode: "off", rangeNm: 6, pulse: "M2", gain: 80},
        seed: 21271,
      });
      assert.equal(meanGridEnergy(offGrid.grid), 0, "Polar RF grid must be strictly zero in OFF");

      // In WARMUP
      drv.holdPress("power", 150);
      assert.equal(getPowerMode(drv), "warmup");
      drv.press("stby_tx");
      drv.clickScreenBox("tx_stby", FAR2127_SCREEN_BOXES);
      assert.equal(getPowerMode(drv), "warmup", "stby_tx key & box must be blocked in WARMUP");
      assert.equal(readHours(drv).txTimeSec, 0);
      const warmGrid = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState: drv.world(),
        scenario: coastal,
        radarState: {powerMode: "warmup", rangeNm: 6, pulse: "M2", gain: 80},
        seed: 21271,
      });
      assert.equal(meanGridEnergy(warmGrid.grid), 0, "Polar RF grid must be strictly zero in WARMUP");
      drv.assertCanonicalState();
    },
  },
  {
    id: "T2-012",
    name: "World Clock Isolation in STANDBY: World Advances While TX Remains Silent",
    features: ["F03"],
    edgeCases: ["E02"],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      drv.powerOnToStandby({fastWarmup: true});
      assert.equal(getPowerMode(drv), "standby");
      const w0 = drv.world();
      const own0 = {lat: w0.ownship.lat, lon: w0.ownship.lon};
      const traffic0 = worldTargets(w0).map(t => ({lat: t.lat, lon: t.lon}));

      drv.tick(20);
      assert.equal(getPowerMode(drv), "standby", "Radar must remain in standby");
      const w1 = drv.world();
      assert.equal(w1.simTick, w0.simTick + 20, "World clock must advance by 20 ticks in standby");
      const ownDelta = Math.abs(w1.ownship.lat - own0.lat) + Math.abs(w1.ownship.lon - own0.lon);
      assert.ok(ownDelta > 1e-6, "Ownship must advance while radar is in STANDBY");
      const moved = worldTargets(w1).some((t, i) => Math.abs(t.lat - traffic0[i].lat) + Math.abs(t.lon - traffic0[i].lon) > 1e-6);
      assert.ok(moved, "Traffic must advance while radar is in STANDBY");
      assert.equal(readHours(drv).txTimeSec, 0, "txTimeSec must stay 0 throughout STANDBY");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-013",
    name: "Rapid STBY <-> TX Toggling (10 Cycles) Preserves Settings & Canonical Replay",
    features: ["F03"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      bootToTx(drv);

      // Step to 12 NM and set gain to 72
      while ((getRangeInfo(drv).rangeNm ?? 6) < 12) drv.press("range_plus");
      while ((getRangeInfo(drv).rangeNm ?? 6) > 12) drv.press("range_minus");
      assert.equal(getRangeInfo(drv).rangeNm, 12);
      drv.analog("gain", 72);
      assert.equal(getDspInfo(drv).gain, 72);

      for (let i = 0; i < 10; i++) {
        drv.press("stby_tx");
        assert.equal(getPowerMode(drv), "standby", `Cycle ${i}: must enter standby`);
        drv.tick(1);
        drv.press("stby_tx");
        assert.equal(getPowerMode(drv), "transmit", `Cycle ${i}: must enter transmit`);
        drv.tick(1);
      }

      assert.equal(getRangeInfo(drv).rangeNm, 12, "Range must be preserved across 10 STBY<->TX cycles");
      assert.equal(getDspInfo(drv).gain, 72, "Gain must be preserved across 10 STBY<->TX cycles");
      assert.ok(readHours(drv).txTimeSec >= 10, "txTimeSec must accumulate across TX cycles");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-014",
    name: "Polar Signal Engine Returns Strictly Zero Echoes Across All Non-TX States",
    features: ["F03"],
    edgeCases: [],
    async run() {
      const [{getFar2127ScenarioById}, {evaluateFar2127PolarEchoGrid}] = await Promise.all([
        loadScenarios(),
        loadSignal(),
      ]);
      const coastal = getFar2127ScenarioById("far2127-coastal-fairway");
      const worldState = initialMaritimeWorldState(coastal);

      const nonTxConfigs = [
        {powerMode: "off"},
        {powerMode: "warmup"},
        {powerMode: "standby"},
        {powerMode: "stby"},
        {txMode: "STBY"},
        {txMode: "OFF"},
        {transmitting: false},
      ];
      for (const cfg of nonTxConfigs) {
        const res = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
          worldState,
          scenario: coastal,
          radarState: {rangeNm: 6, pulse: "M2", gain: 75, ...cfg},
          seed: 21271,
        });
        assert.equal(meanGridEnergy(res.grid), 0, `Non-TX config ${JSON.stringify(cfg)} must return zero grid energy`);
        assert.equal(res.visibleContacts.length, 0, `Non-TX config ${JSON.stringify(cfg)} must report 0 visibleContacts`);
        assert.equal(res.sartActive, false, `Non-TX config ${JSON.stringify(cfg)} must keep sartActive=false`);
      }

      // Contrast with live TX to ensure scenario itself produces echoes
      const txRes = evalFar2127GridStrict(
        evaluateFar2127PolarEchoGrid,
        {
          worldState,
          scenario: coastal,
          radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 75},
          seed: 21271,
        },
        {requireNonZero: true},
      );
      assert.ok(meanGridEnergy(txRes.grid) > 0, "Active TX grid must be non-zero for valid contrast");
    },
  },
  {
    id: "T2-015",
    name: "Transceiver Hardware Fault Bounds (triggerFault, videoFault, azimuthFault, headlineFault)",
    features: ["F03"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {getFar2127ScenarioById}, {evaluateFar2127PolarEchoGrid}] = await Promise.all([
        loadAdapter(),
        loadScenarios(),
        loadSignal(),
      ]);
      const coastal = getFar2127ScenarioById("far2127-coastal-fairway");
      const worldState = initialMaritimeWorldState(coastal);

      // M1 polar engine: triggerFault -> zero grid AND tunePeakRatio === 0
      const trigRes = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState,
        scenario: coastal,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 75, triggerFault: true},
        seed: 21271,
      });
      assert.equal(meanGridEnergy(trigRes.grid), 0, "triggerFault must suppress all RF grid echoes");
      assert.equal(trigRes.tunePeakRatio, 0, "triggerFault must drop tunePeakRatio to 0");

      // M1 polar engine: videoFault -> zero grid while tunePeakRatio stays > 0.5
      const vidRes = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
        worldState,
        scenario: coastal,
        radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 75, videoFault: true},
        seed: 21271,
      });
      assert.equal(meanGridEnergy(vidRes.grid), 0, "videoFault must suppress video grid output");
      assert.ok(vidRes.tunePeakRatio > 0.5, `videoFault must preserve RF tunePeakRatio > 0.5 (got ${vidRes.tunePeakRatio})`);

      // Live session: toggle all 4 hardware fault fixtures ON then OFF
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: coastal});
      bootToTx(drv);
      const hwFixtures = ["triggerFault", "videoFault", "azimuthFault", "headlineFault"];
      for (const fx of hwFixtures) {
        drv.fixture(fx, true);
        drv.tick(2);
        const alarms = readAlarmIds(drv);
        assert.ok(alarms.length >= 1, `Enabling ${fx} must raise an active hardware fault alarm`);
        drv.assertCanonicalState();
        drv.fixture(fx, false);
        drv.tick(2);
      }
      drv.verifyReplay();
    },
  },

  // --------------------------------------------------------------------------
  // F04: Antenna Radiator & RPM (XN12AF/20AF/24AF, 24/42 RPM) (T2-016 .. T2-020)
  // --------------------------------------------------------------------------
  {
    id: "T2-016",
    name: "Radiator Specs (XN12AF/20AF/24AF) Deeply Frozen & Unknown Radiator Safely Falls Back to XN20AF",
    features: ["F04"],
    edgeCases: [],
    async run() {
      const [spec, {evaluateFar2127PolarEchoGrid}] = await Promise.all([loadSpec(), loadSignal()]);
      assert.ok(spec.FAR2127_RADIATORS && typeof spec.FAR2127_RADIATORS === "object", "FAR2127_RADIATORS required");
      assertDeepFrozen(spec.FAR2127_RADIATORS, "FAR2127_RADIATORS");
      for (const [id, exp] of Object.entries(EXPECTED_FAR2127_ANTENNAS)) {
        const entry = spec.FAR2127_RADIATORS[id];
        assert.ok(entry, `Missing radiator spec ${id}`);
        assert.equal(entry.horizontalBeamwidthDeg, exp.beamwidthDeg, `${id} horizontalBeamwidthDeg mismatch`);
      }
      const rpmOpts = spec.FAR2127_ANTENNA_RPMS ?? spec.FAR2127_RADAR_SPECS?.rpmOptions ?? spec.FAR2127_RADAR_SPECS?.antennaRpmOptions;
      if (Array.isArray(rpmOpts)) {
        assert.deepEqual([...rpmOpts].sort((a, b) => a - b), [...EXPECTED_FAR2127_RPMS]);
      }

      const syn = buildSyntheticFarScenario({
        targets: [{azDeg: 90, rangeNm: 3.0, rcsSqm: 500, sogKn: 0}],
        seaState: 0,
      });
      const worldState = initialMaritimeWorldState(syn);
      const base = evalFar2127GridStrict(
        evaluateFar2127PolarEchoGrid,
        {worldState, scenario: syn, radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 60, radiator: "XN20AF"}, seed: 7001},
        {requireNonZero: true},
      );
      for (const badRad of ["XN99XX", null, ""]) {
        const fallback = evalFar2127GridStrict(evaluateFar2127PolarEchoGrid, {
          worldState,
          scenario: syn,
          radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 60, radiator: badRad},
          seed: 7001,
        });
        assert.deepEqual(fallback.grid, base.grid, `Unknown radiator ${String(badRad)} must fall back identically to XN20AF`);
      }
    },
  },
  {
    id: "T2-017",
    name: "Antenna Beamwidth Resolution Boundary: XN24AF < XN20AF < XN12AF Azimuth Spread & Peak Gain Order",
    features: ["F04"],
    edgeCases: [],
    async run() {
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();
      const syn = buildSyntheticFarScenario({
        targets: [{azDeg: 90, rangeNm: 3.0, rcsSqm: 500, sogKn: 0}],
        seaState: 0,
      });
      const worldState = initialMaritimeWorldState(syn);
      const runFor = radiator => evalFar2127GridStrict(
        evaluateFar2127PolarEchoGrid,
        {
          worldState,
          scenario: syn,
          radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 55, acSea: 0, acRain: 0, radiator},
          seed: 7002,
        },
        {requireNonZero: true},
      );
      const g12 = runFor("XN12AF");
      const g20 = runFor("XN20AF");
      const g24 = runFor("XN24AF");
      const cells12 = countAbove(g12.grid, 20);
      const cells20 = countAbove(g20.grid, 20);
      const cells24 = countAbove(g24.grid, 20);
      const peak12 = Math.max(...g12.grid);
      const peak20 = Math.max(...g20.grid);
      const peak24 = Math.max(...g24.grid);

      assert.ok(cells24 <= cells20 && cells20 <= cells12 && cells24 < cells12,
        `Narrower beam must yield tighter spread: XN24AF(${cells24}) <= XN20AF(${cells20}) <= XN12AF(${cells12})`);
      assert.ok(peak24 >= peak20 && peak20 >= peak12 && peak24 > peak12,
        `Higher gain radiator must yield stronger peak: XN24AF(${peak24}) >= XN20AF(${peak20}) >= XN12AF(${peak12})`);

      // Cross-check with independent physics oracle
      const snr12 = computeRadarSnrDb({rangeNm: 3, rcsSqm: 500, pulseUs: 0.5, antennaType: "XN12AF"});
      const snr20 = computeRadarSnrDb({rangeNm: 3, rcsSqm: 500, pulseUs: 0.5, antennaType: "XN20AF"});
      const snr24 = computeRadarSnrDb({rangeNm: 3, rcsSqm: 500, pulseUs: 0.5, antennaType: "XN24AF"});
      assert.ok(snr24 > snr20 && snr20 > snr12);
      assert.equal(checkTwoTargetAngularResolution("XN24AF", 1.3).resolvedRayleigh3dB, true);
      assert.equal(checkTwoTargetAngularResolution("XN12AF", 1.3).resolvedRayleigh3dB, false);
    },
  },
  {
    id: "T2-018",
    name: "Out-of-Bounds beamwidthDeg Clamps Cleanly in Polar Signal Engine",
    features: ["F04"],
    edgeCases: [],
    async run() {
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();
      const syn = buildSyntheticFarScenario({
        targets: [{azDeg: 120, rangeNm: 2.5, rcsSqm: 600, sogKn: 0}],
        seaState: 0,
      });
      const worldState = initialMaritimeWorldState(syn);
      const evalBw = beamwidthDeg => evalFar2127GridStrict(
        evaluateFar2127PolarEchoGrid,
        {
          worldState,
          scenario: syn,
          radarState: {powerMode: "transmit", rangeNm: 6, pulse: "M2", gain: 60, beamwidthDeg},
          seed: 7003,
        },
        {requireNonZero: true},
      );

      const minClamped = evalBw(0.5);
      const zeroBw = evalBw(0);
      const negBw = evalBw(-10);
      assert.deepEqual(zeroBw.grid, minClamped.grid, "beamwidthDeg=0 must clamp to 0.5°");
      assert.deepEqual(negBw.grid, minClamped.grid, "beamwidthDeg=-10 must clamp to 0.5°");

      const maxClamped = evalBw(4.0);
      const hugeBw = evalBw(99);
      assert.deepEqual(hugeBw.grid, maxClamped.grid, "beamwidthDeg=99 must clamp to 4.0°");

      // NaN & Infinity must recover safely without corrupting grid
      const nanBw = evalBw(Number.NaN);
      const infBw = evalBw(Number.POSITIVE_INFINITY);
      assert.ok(countAbove(nanBw.grid, 10) > 0, "beamwidthDeg=NaN must safely use finite fallback");
      assert.ok(countAbove(infBw.grid, 10) > 0, "beamwidthDeg=Infinity must safely use finite fallback");
    },
  },
  {
    id: "T2-019",
    name: "Settings Codec Fail-Closed Rejection of Invalid Radiator Type & Antenna RPM Values",
    features: ["F04"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod] = await Promise.all([loadAdapter(), loadModel()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});

      // Valid radiator values must decode cleanly
      for (const rad of ["XN12AF", "XN20AF", "XN24AF"]) {
        patchFarSettings(drv, modelMod, [[["radiatorType", "radiator"], rad]]);
      }
      // Valid RPM values (matching codec type string vs number)
      const rpmSample = inspectSettingSampleValue(drv, modelMod, ["antennaRpm", "rpm"]);
      const asStr = typeof rpmSample.value === "string";
      patchFarSettings(drv, modelMod, [[["antennaRpm", "rpm"], asStr ? "42" : 42]]);
      patchFarSettings(drv, modelMod, [[["antennaRpm", "rpm"], asStr ? "24" : 24]]);

      // Invalid radiator values must be rejected fail-closed
      for (const badRad of ["XN99XX", "", 123, null]) {
        assertCodecRejectsBadSetting(drv, modelMod, ["radiatorType", "radiator"], badRad, `invalid radiator=${String(badRad)}`);
      }
      // Invalid antenna RPM values must be rejected fail-closed
      for (const badRpm of [0, "0", 60, "60", -24, "-24", "fast", null]) {
        assertCodecRejectsBadSetting(drv, modelMod, ["antennaRpm", "rpm"], badRpm, `invalid rpm=${String(badRpm)}`);
      }
    },
  },
  {
    id: "T2-020",
    name: "Antenna Sweep Azimuth 360° Wrap-Around & 24/42 RPM Bounds (Halted in OFF/STBY)",
    features: ["F04"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod] = await Promise.all([loadAdapter(), loadModel()]);
      assert.equal(computeSweepRateDegPerSec(24), 144);
      assert.equal(computeSweepRateDegPerSec(42), 252);

      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      const azOff0 = readSweepAngle(drv);
      assert.ok(azOff0 !== null && azOff0 >= 0 && azOff0 < 360, `Expected valid initial sweep angle, got ${azOff0}`);
      drv.tick(3);
      assert.equal(readSweepAngle(drv), azOff0, "Sweep azimuth must halt while radar is OFF");

      drv.powerOnToStandby({fastWarmup: true});
      const azStby0 = readSweepAngle(drv);
      drv.tick(3);
      assert.equal(readSweepAngle(drv), azStby0, "Sweep azimuth must halt while radar is in STANDBY");

      drv.press("stby_tx");
      assert.equal(getPowerMode(drv), "transmit");
      const angles24 = [readSweepAngle(drv)];
      for (let i = 0; i < 4; i++) {
        drv.tick(1);
        const a = readSweepAngle(drv);
        assert.ok(a !== null && a >= 0 && a < 360, `Sweep angle must remain in [0, 360), got ${a}`);
        angles24.push(a);
      }
      const step24 = normalizeDeg360(angles24[1] - angles24[0]);
      assert.ok(Math.abs(step24 - 144) < 5, `24 RPM sweep step should be ~144°/tick, got ${step24}°`);

      // Switch to 42 RPM live via Main Menu 7 -> item 8 (antennaRpm) and verify faster sweep rate (252°/s)
      drv.press("menu");
      drv.keypad("7");
      drv.keypad("8");
      drv.rotate("tb_wheel", 1);
      drv.press("enter_mark");
      closeMenuCompletely(drv);
      assert.equal(String(drv.probe().antennaRpm), "42", "Menu 7 item 8 must switch antennaRpm to 42");
      const before42 = readSweepAngle(drv);
      drv.tick(1);
      const after42 = readSweepAngle(drv);
      assert.ok(after42 >= 0 && after42 < 360);
      const step42 = normalizeDeg360(after42 - before42);
      assert.ok(Math.abs(step42 - 252) < 5, `42 RPM sweep step should be ~252°/tick, got ${step42}°`);
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // --------------------------------------------------------------------------
  // F05: Dual Control Unit (RCU-014 <-> RCU-015) (T2-021 .. T2-025)
  // --------------------------------------------------------------------------
  {
    id: "T2-021",
    name: "Rapid RCU-014 <-> RCU-015 Switching (12 Cycles) Preserves World & Radar State Bit-Identically",
    features: ["F05"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      bootToTx(drv);
      while ((getRangeInfo(drv).rangeNm ?? 6) < 12) drv.press("range_plus");
      drv.analog("gain", 68);
      drv.press("ebl_on");

      const worldBefore = JSON.stringify(drv.world());
      const pulseBefore = getRangeInfo(drv).pulse;
      const eblBefore = readEbl1(drv);
      const startRcu = normRcu(getRcuVariant(drv));
      assert.equal(startRcu, "RCU-014");

      for (let i = 1; i <= 12; i++) {
        drv.switchRcu();
        const expected = i % 2 === 1 ? "RCU-015" : "RCU-014";
        assert.equal(normRcu(getRcuVariant(drv)), expected, `Switch #${i} must yield ${expected}`);
      }

      assert.equal(JSON.stringify(drv.world()), worldBefore, "World state must remain byte-identical across RCU switches");
      assert.equal(getRangeInfo(drv).rangeNm, 12);
      assert.equal(getRangeInfo(drv).pulse, pulseBefore);
      assert.equal(getDspInfo(drv).gain, 68);
      assert.deepEqual(readEbl1(drv), eblBefore);
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-022",
    name: "Settings Codec Fail-Closed Rejection of Invalid rcuVariant Values",
    features: ["F05"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod] = await Promise.all([loadAdapter(), loadModel()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});

      patchFarSettings(drv, modelMod, [[["rcuVariant"], "RCU-015"]]);
      assert.equal(normRcu(getRcuVariant(drv)), "RCU-015");
      patchFarSettings(drv, modelMod, [[["rcuVariant"], "RCU-014"]]);
      assert.equal(normRcu(getRcuVariant(drv)), "RCU-014");

      for (const badRcu of ["RCU-016", "RCU-000", "", null, 14, "rcu-014"]) {
        assertCodecRejectsBadSetting(drv, modelMod, ["rcuVariant"], badRcu, `invalid rcuVariant=${String(badRcu)}`);
      }
    },
  },
  {
    id: "T2-023",
    name: "RCU-014 <-> RCU-015 Switch During OFF & WARMUP Never Leaks Power-On or TX",
    features: ["F05"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      assert.equal(getPowerMode(drv), "off");
      drv.switchRcu();
      assert.equal(normRcu(getRcuVariant(drv)), "RCU-015");
      assert.equal(getPowerMode(drv), "off", "Switching RCU while OFF must keep radar OFF");
      assert.equal(readHours(drv).txTimeSec, 0);

      drv.holdPress("power", 150);
      assert.equal(getPowerMode(drv), "warmup");
      drv.switchRcu();
      assert.equal(normRcu(getRcuVariant(drv)), "RCU-014");
      assert.equal(getPowerMode(drv), "warmup", "Switching RCU during WARMUP must keep radar in WARMUP");
      assert.equal(readHours(drv).txTimeSec, 0);
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-024",
    name: "RCU-015 Compact Module Enforces Identical Bounds & Replay Determinism as RCU-014",
    features: ["F05"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCREEN_BOXES}] = await Promise.all([loadAdapter(), loadSpec()]);
      const runSeq = switchTo015 => {
        const d = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
        if (switchTo015) d.switchRcu();
        assert.equal(normRcu(getRcuVariant(d)), switchTo015 ? "RCU-015" : "RCU-014");
        bootToTx(d);
        d.clickScreenBox("range", FAR2127_SCREEN_BOXES);
        d.clickScreenBox("pulse", FAR2127_SCREEN_BOXES);
        d.clickScreenBox("mode", FAR2127_SCREEN_BOXES);
        d.clickScreenBox("brill", FAR2127_SCREEN_BOXES);
        for (let i = 0; i < 4; i++) d.pointer(500, 500);
        for (const fk of ["f1", "f2", "f3", "f4"]) d.press(fk);
        d.assertCanonicalState();
        d.verifyReplay();
        return {
          range: getRangeInfo(d),
          brill: readBrill(d),
          cur: readCursor(d),
          power: getPowerMode(d),
        };
      };
      const res14 = runSeq(false);
      const res15 = runSeq(true);
      assert.equal(res15.power, res14.power, "RCU-015 power mode must match RCU-014");
      assert.equal(res15.range.rangeNm, res14.range.rangeNm, "RCU-015 range must match RCU-014");
      assert.equal(res15.range.pulse, res14.range.pulse, "RCU-015 pulse must match RCU-014");
      assert.equal(res15.brill, res14.brill, "RCU-015 brilliance must match RCU-014");
      assert.ok(res15.brill >= 20 && res15.brill <= 100, `RCU-015 brilliance must stay in [20, 100], got ${res15.brill}`);
      assert.equal(res15.cur.x, res14.cur.x, "RCU-015 cursor X clamp must match RCU-014 identically");
      assert.equal(res15.cur.y, res14.cur.y, "RCU-015 cursor Y clamp must match RCU-014 identically");
    },
  },
  {
    id: "T2-025",
    name: "Adapter Profile & Spec Metadata Lockstep RCU-014/015 Identity & Governance Freeze",
    features: ["F05"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, spec] = await Promise.all([loadAdapter(), loadSpec()]);
      assertDeepFrozen(FAR2127_ADAPTER, "FAR2127_ADAPTER");
      if (spec.FAR2127_PROFILE) assertDeepFrozen(spec.FAR2127_PROFILE, "FAR2127_PROFILE");

      assert.equal(FAR2127_ADAPTER.id, "furuno.far2127.rcu014_015");
      assert.equal(FAR2127_ADAPTER.revision, "public-reference-v1");
      assert.equal(FAR2127_ADAPTER.profile.manufacturer, "FURUNO");
      assert.equal(FAR2127_ADAPTER.profile.model, "FAR-2127");
      assert.equal(FAR2127_ADAPTER.profile.controller, "RCU-014/RCU-015");
      assert.equal(FAR2127_ADAPTER.profile.firmwareVersion, null);
      assert.equal(FAR2127_ADAPTER.profile.hardwareValidated, false);
      assert.equal(FAR2127_ADAPTER.profile.trainingOnly, true);

      assert.throws(() => {
        FAR2127_ADAPTER.profile.hardwareValidated = true;
      }, TypeError, "Mutating frozen FAR2127_ADAPTER.profile must throw TypeError");
    },
  },

  // --------------------------------------------------------------------------
  // F06: Trackball Module (Shared RCU-014 & RCU-015) (T2-026 .. T2-030)
  // --------------------------------------------------------------------------
  {
    id: "T2-026",
    name: "Protocol Bounds (E18) for Trackball (pointer/touch) & cursor_pad (pad) Gestures",
    features: ["F06"],
    edgeCases: ["E18"],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});

      // Invalid pointer events
      for (const badPtr of [
        {kind: "pointer", control: "trackball", dx: 0, dy: 0},
        {kind: "pointer", control: "trackball", dx: 501, dy: 0},
        {kind: "pointer", control: "trackball", dx: 0, dy: -501},
        {kind: "pointer", control: "trackball", dx: Number.NaN, dy: 1},
        {kind: "pointer", control: "trackball", dx: 1, dy: Number.POSITIVE_INFINITY},
      ]) {
        assertRejectsInvalidInput(FAR2127_ADAPTER, drv, badPtr, RangeError, `bad pointer ${JSON.stringify(badPtr)}`);
      }
      assertRejectsInvalidInput(
        FAR2127_ADAPTER,
        drv,
        {kind: "pointer", control: "trackball", dx: 1, dy: 1, extraField: true},
        TypeError,
        "pointer extraField",
      );

      // Invalid touch events
      for (const badTouch of [
        {kind: "touch", control: "trackball", x: -1, y: 100, phase: "move"},
        {kind: "touch", control: "trackball", x: 100, y: -1, phase: "move"},
        {kind: "touch", control: "trackball", x: 4097, y: 100, phase: "move"},
        {kind: "touch", control: "trackball", x: 100, y: 4097, phase: "move"},
        {kind: "touch", control: "trackball", x: 100, y: 100, phase: "drag"},
        {kind: "touch", control: "trackball", x: Number.NaN, y: 100, phase: "move"},
        {kind: "touch", control: "trackball", x: 100, y: 100, phase: "move", unknownProp: 1},
      ]) {
        assertRejectsInvalidInput(FAR2127_ADAPTER, drv, badTouch, TypeError, `bad touch ${JSON.stringify(badTouch)}`);
      }

      // Invalid pad events
      for (const badPad of [
        {kind: "pad", control: "cursor_pad", direction: "diag"},
        {kind: "pad", control: "trackball", direction: "up"},
        {kind: "pad", control: "cursor_pad", direction: "up", extra: 1},
      ]) {
        assertRejectsInvalidInput(FAR2127_ADAPTER, drv, badPad, TypeError, `bad pad ${JSON.stringify(badPad)}`);
      }
    },
  },
  {
    id: "T2-027",
    name: "Extreme Trackball Pointer Sweeps Clamp Cursor Strictly Inside SXGA [0..1280] x [0..1024]",
    features: ["F06"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCREEN_GEOMETRY}] = await Promise.all([loadAdapter(), loadSpec()]);
      const {width, height} = FAR2127_SCREEN_GEOMETRY;
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      bootToTx(drv);

      // Contract (spec_miner_survey_1 F06, finalized M1 spec.mjs:1102, T2-122):
      // Cursor coordinates clamp inside continuous SXGA viewport [0..width] x [0..height] ([0..1280] x [0..1024]).
      const sweeps = [
        {dx: 500, dy: 500, n: 5, expectX: "max", expectY: "max"},
        {dx: -500, dy: -500, n: 10, expectX: "min", expectY: "min"},
        {dx: 500, dy: -500, n: 5, expectX: "max", expectY: "min"},
        {dx: -500, dy: 500, n: 5, expectX: "min", expectY: "max"},
      ];
      for (const {dx, dy, n, expectX, expectY} of sweeps) {
        for (let i = 0; i < n; i++) drv.pointer(dx, dy);
        const cur = readCursor(drv);
        assert.ok(Number.isFinite(cur.x) && cur.x >= 0 && cur.x <= width, `cursorX must clamp to [0..${width}], got ${cur.x}`);
        assert.ok(Number.isFinite(cur.y) && cur.y >= 0 && cur.y <= height, `cursorY must clamp to [0..${height}], got ${cur.y}`);
        if (expectX === "min") {
          assert.equal(cur.x, 0, `Extreme negative X sweep must clamp to 0, got ${cur.x}`);
        } else {
          assert.ok(cur.x >= width - 1 && cur.x <= width, `Extreme positive X sweep must clamp to SXGA right edge [${width - 1}..${width}], got ${cur.x}`);
        }
        if (expectY === "min") {
          assert.equal(cur.y, 0, `Extreme negative Y sweep must clamp to 0, got ${cur.y}`);
        } else {
          assert.ok(cur.y >= height - 1 && cur.y <= height, `Extreme positive Y sweep must clamp to SXGA bottom edge [${height - 1}..${height}], got ${cur.y}`);
        }
        assert.ok(cur.rangeNm !== null && Number.isFinite(cur.rangeNm) && cur.rangeNm >= 0, `cursor rangeNm must be finite >= 0, got ${cur.rangeNm}`);
        assert.ok(cur.bearingDeg !== null && Number.isFinite(cur.bearingDeg) && cur.bearingDeg >= 0 && cur.bearingDeg < 360, `cursor bearingDeg invalid: ${cur.bearingDeg}`);
        drv.assertCanonicalState();
      }
    },
  },
  {
    id: "T2-028",
    name: "High-Resolution Touch Coordinates (1280..4096) Clamped Safely Within SXGA [0..1280] x [0..1024]",
    features: ["F06"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCREEN_GEOMETRY}] = await Promise.all([loadAdapter(), loadSpec()]);
      const {width, height} = FAR2127_SCREEN_GEOMETRY;
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      bootToTx(drv);

      drv.touch(4096, 4096, "move");
      let cur = readCursor(drv);
      assert.ok(
        cur.x >= width - 1 && cur.x <= width && cur.y >= height - 1 && cur.y <= height,
        `Touch(4096,4096) must clamp to SXGA bottom-right edge [${width - 1}..${width}]x[${height - 1}..${height}], got (${cur.x},${cur.y})`,
      );

      drv.touch(2000, 1500, "down");
      drv.touch(2000, 1500, "up");
      cur = readCursor(drv);
      assert.ok(
        cur.x >= width - 1 && cur.x <= width && cur.y >= height - 1 && cur.y <= height,
        `Touch(2000,1500) must clamp to SXGA bottom-right edge [${width - 1}..${width}]x[${height - 1}..${height}], got (${cur.x},${cur.y})`,
      );

      drv.touch(0, 0, "cancel");
      cur = readCursor(drv);
      assert.equal(cur.x, 0, `Touch(0,0,cancel) must stay at x=0, got ${cur.x}`);
      assert.equal(cur.y, 0, `Touch(0,0,cancel) must stay at y=0, got ${cur.y}`);
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-029",
    name: "Trackball Clicks & Wheel on Outside Region or While OFF Fail Safely Without Corruption",
    features: ["F06"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {hitTestFar2127Screen}] = await Promise.all([loadAdapter(), loadSpec()]);
      // Pick a coordinate verified to be strictly in "outside" region
      let outsidePt = {x: 500, y: 5};
      if (hitTestFar2127Screen(outsidePt.x, outsidePt.y).region !== "outside") {
        outsidePt = {x: 500, y: 1020};
      }
      assert.equal(hitTestFar2127Screen(outsidePt.x, outsidePt.y).region, "outside");

      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      // While OFF
      drv.touch(outsidePt.x, outsidePt.y, "move");
      drv.press("tb_left");
      drv.press("tb_right");
      drv.press("tb_wheel_push");
      drv.rotate("tb_wheel", 3);
      assert.equal(getPowerMode(drv), "off", "Trackball outside clicks while OFF must not power on or TX");
      assert.equal(readHours(drv).txTimeSec, 0);
      drv.assertCanonicalState();

      // While TX
      bootToTx(drv);
      drv.touch(outsidePt.x, outsidePt.y, "move");
      drv.press("tb_left");
      drv.press("tb_right");
      drv.press("tb_wheel_push");
      drv.rotate("tb_wheel", -3);
      assert.equal(getPowerMode(drv), "transmit");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-030",
    name: "Trackball Scrollwheel (tb_wheel) Step Bounds (±20 Accepted vs 0 / ±21 / Float Rejected)",
    features: ["F06"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      for (const badStep of [0, 21, -21, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        assertRejectsInvalidInput(
          FAR2127_ADAPTER,
          drv,
          {kind: "rotate", control: "tb_wheel", steps: badStep},
          RangeError,
          `tb_wheel steps=${String(badStep)}`,
        );
      }
      bootToTx(drv);
      drv.dispatch({kind: "rotate", control: "tb_wheel", steps: 20});
      drv.dispatch({kind: "rotate", control: "tb_wheel", steps: -20});
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // --------------------------------------------------------------------------
  // F07: RCU-014 6 Dedicated Rotary Knobs (T2-031 .. T2-035)
  // --------------------------------------------------------------------------
  {
    id: "T2-031",
    name: "Protocol Bounds (E18) for All 6 RCU-014 Rotary Knobs (rotate, analog, push & Rejected Hold Edges)",
    features: ["F07"],
    edgeCases: ["E18"],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      const knobs = ["gain", "ac_sea", "ac_rain", "tune", "brill", "ebl", "vrm"];
      for (const k of knobs) {
        for (const badStep of [0, 21, -21, 1.5, Number.NaN]) {
          assertRejectsInvalidInput(FAR2127_ADAPTER, drv, {kind: "rotate", control: k, steps: badStep}, RangeError, `${k} rotate=${badStep}`);
        }
        for (const badVal of [-1001, 1001, Number.NaN, Number.POSITIVE_INFINITY]) {
          assertRejectsInvalidInput(FAR2127_ADAPTER, drv, {kind: "analog", control: k, value: badVal}, RangeError, `${k} analog=${badVal}`);
        }
        assertRejectsInvalidInput(FAR2127_ADAPTER, drv, {kind: "down", control: k}, TypeError, `${k} down`);
        assertRejectsInvalidInput(FAR2127_ADAPTER, drv, {kind: "up", control: k, durationMs: 100}, TypeError, `${k} up`);
        assertRejectsInvalidInput(FAR2127_ADAPTER, drv, {kind: "cancel", control: k}, TypeError, `${k} cancel`);
      }
    },
  },
  {
    id: "T2-032",
    name: "GAIN, A/C SEA, A/C RAIN & TUNE Knobs Clamp Strictly Within [0, 100] at Both Extremes",
    features: ["F07"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      bootToTx(drv);

      const checks = [
        {ctrl: "gain", read: () => getDspInfo(drv).gain},
        {ctrl: "ac_sea", read: () => getDspInfo(drv).acSea},
        {ctrl: "ac_rain", read: () => getDspInfo(drv).acRain},
        {ctrl: "tune", read: () => getDspInfo(drv).tune},
      ];
      for (const {ctrl, read} of checks) {
        drv.analog(ctrl, -1000);
        drv.rotate(ctrl, -100);
        const low = read();
        assert.equal(low, 0, `${ctrl} extreme low must clamp to 0 (got ${low})`);
        assert.equal(Object.is(low, -0), false, `${ctrl} must never be -0`);

        drv.analog(ctrl, 1000);
        drv.rotate(ctrl, 100);
        const high = read();
        assert.equal(high, 100, `${ctrl} extreme high must clamp to 100 (got ${high})`);
      }
      drv.assertCanonicalState();
    },
  },
  {
    id: "T2-033",
    name: "BRILL Rotary Knob Hard Safety Floor (>= 20%) & Ceiling (<= 100%) Under Extreme Sweeps",
    features: ["F07"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      bootToTx(drv);

      drv.analog("brill", -1000);
      assert.ok(readBrill(drv) >= 20, `analog(brill, -1000) must respect 20% safety floor (got ${readBrill(drv)})`);
      drv.analog("brill", 0);
      assert.ok(readBrill(drv) >= 20, `analog(brill, 0) must respect 20% safety floor (got ${readBrill(drv)})`);
      drv.rotate("brill", -120);
      assert.equal(readBrill(drv), 20, "Extreme downward rotation must clamp BRILL at 20%");

      drv.analog("brill", 1000);
      assert.ok(readBrill(drv) <= 100, `analog(brill, 1000) must clamp <= 100 (got ${readBrill(drv)})`);
      drv.rotate("brill", 120);
      assert.equal(readBrill(drv), 100, "Extreme upward rotation must clamp BRILL at 100%");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-034",
    name: "EBL Rotary Knob 0°/360° Continuous Wrap-Around & VRM Rotary Knob [0, rangeNm] Clamping",
    features: ["F07"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      bootToTx(drv);
      const rangeNm = getRangeInfo(drv).rangeNm ?? 6;
      drv.press("ebl_on");
      drv.press("vrm_on");
      assert.equal(readEbl1(drv).active, true);
      assert.equal(readVrm1(drv).active, true);

      drv.rotate("ebl", -200);
      let ebl = readEbl1(drv);
      assert.ok(Number.isFinite(ebl.deg) && ebl.deg >= 0 && ebl.deg < 360, `EBL must wrap inside [0, 360), got ${ebl.deg}`);
      assert.equal(Object.is(ebl.deg, -0), false);

      drv.rotate("ebl", 200);
      ebl = readEbl1(drv);
      assert.ok(Number.isFinite(ebl.deg) && ebl.deg >= 0 && ebl.deg < 360, `EBL must wrap inside [0, 360), got ${ebl.deg}`);

      drv.rotate("vrm", -200);
      let vrm = readVrm1(drv);
      assert.ok(Number.isFinite(vrm.nm) && vrm.nm >= 0 && vrm.nm <= rangeNm + 1e-6, `VRM min must clamp >= 0, got ${vrm.nm}`);

      drv.rotate("vrm", 200);
      vrm = readVrm1(drv);
      assert.ok(Number.isFinite(vrm.nm) && vrm.nm > 0 && vrm.nm <= rangeNm + 1e-6, `VRM max must clamp <= rangeNm(${rangeNm}), got ${vrm.nm}`);
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-035",
    name: "Rotary Knob Push Switches & Knobs Operated While Radar Is OFF Stay Safe & Non-Transmitting",
    features: ["F07"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      const worldOff = JSON.stringify(drv.world());

      for (const k of ["gain", "ac_sea", "ac_rain", "tune", "brill"]) {
        drv.rotate(k, 5);
        drv.analog(k, 40);
      }
      for (const pk of ["ac_sea", "ac_rain", "tune"]) {
        drv.push(pk);
      }
      assert.equal(getPowerMode(drv), "off", "Operating knobs while OFF must not power on");
      assert.equal(readHours(drv).txTimeSec, 0);
      assert.equal(JSON.stringify(drv.world()), worldOff);

      bootToTx(drv);
      const worldTx = JSON.stringify(drv.world());
      for (const [ctrl, reader] of [
        ["ac_sea", readSeaAuto],
        ["ac_rain", readRainAuto],
        ["tune", readTuneAuto],
      ]) {
        const before = reader(drv);
        drv.push(ctrl);
        const mid = reader(drv);
        assert.notEqual(mid, before, `push(${ctrl}) must toggle Auto/Man mode`);
        drv.push(ctrl);
        assert.equal(reader(drv), before, `Second push(${ctrl}) must restore original Auto/Man mode`);
      }
      assert.equal(JSON.stringify(drv.world()), worldTx, "Push switches must never mutate worldState");
      drv.assertCanonicalState();
    },
  },

  // --------------------------------------------------------------------------
  // F08: RCU-014 Dedicated Keys (T2-036 .. T2-040)
  // --------------------------------------------------------------------------
  {
    id: "T2-036",
    name: "HL OFF Hold-Key Cancel (E10) & Exact 150ms Boundary Restores Heading Line Immediately",
    features: ["F08"],
    edgeCases: ["E10"],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      assert.equal(classifyHoldDurationMs(150, 150), "short");
      assert.equal(classifyHoldDurationMs(151, 150), "long");

      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      bootToTx(drv);
      assert.equal(readHlOff(drv), false, "Heading line must initially be visible (hlOff=false)");

      drv.down("hl_off");
      assert.equal(readHlOff(drv), true, "Holding hl_off down must hide heading line");
      drv.cancel("hl_off");
      assert.equal(readHlOff(drv), false, "cancel(hl_off) must immediately restore heading line with zero stuck hold");

      // Exact 150ms & 151ms hold-release cycles must both succeed and restore HL on release
      drv.down("hl_off");
      assert.equal(readHlOff(drv), true);
      drv.up("hl_off", 150);
      assert.equal(readHlOff(drv), false);

      drv.down("hl_off");
      assert.equal(readHlOff(drv), true);
      drv.up("hl_off", 151);
      assert.equal(readHlOff(drv), false);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-037",
    name: "Protocol Bounds (E18) for Dedicated Keys & All 49 Canonical Control IDs Regex Verification",
    features: ["F08"],
    edgeCases: ["E18"],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});

      assert.equal(FAR2127_ADAPTER.controls.length, 49, "FAR2127_ADAPTER must declare exactly 49 canonical controls");
      assert.deepEqual(
        [...FAR2127_ADAPTER.controls].sort(),
        [...EXPECTED_FAR2127_CONTROL_IDS].sort(),
        "FAR2127_ADAPTER.controls must match EXPECTED_FAR2127_CONTROL_IDS",
      );
      for (const cid of FAR2127_ADAPTER.controls) {
        assert.match(cid, CONTROL_ID_RE, `Control ID "${cid}" violates /^[a-z][a-z0-9_-]{1,23}$/`);
      }

      // Hold key rejects press
      assertRejectsInvalidInput(FAR2127_ADAPTER, drv, {kind: "press", control: "hl_off"}, TypeError, "press hl_off");

      // Momentary keys reject down/up/cancel
      const momentary = ["stby_tx", "range_plus", "range_minus", "ebl_on", "vrm_on", "menu", "enter_mark", "alarm_ack"];
      for (const k of momentary) {
        assertRejectsInvalidInput(FAR2127_ADAPTER, drv, {kind: "down", control: k}, TypeError, `down ${k}`);
        assertRejectsInvalidInput(FAR2127_ADAPTER, drv, {kind: "up", control: k, durationMs: 100}, TypeError, `up ${k}`);
        assertRejectsInvalidInput(FAR2127_ADAPTER, drv, {kind: "cancel", control: k}, TypeError, `cancel ${k}`);
      }
    },
  },
  {
    id: "T2-038",
    name: "Idempotent No-Op Safety for ebl_off, vrm_off & alarm_ack When Already Inactive/Empty",
    features: ["F08"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      bootToTx(drv);

      const pBefore = drv.probe();
      const alarmBefore = getAlarmInfo(pBefore);
      assert.equal(readAlarmIds(drv).length, 0, "Precondition: clean TX session must start with empty alarm queue");
      assert.equal(alarmBefore.buzzerActive, false, "Precondition: buzzerActive must be false on empty alarm queue");

      for (let i = 0; i < 3; i++) {
        drv.press("ebl_off");
        drv.press("vrm_off");
        drv.press("alarm_ack");
      }
      const pAfter = drv.probe();
      const alarmAfter = getAlarmInfo(pAfter);
      const unackedCount = pickFinite(pAfter.unackedAlarmCount, pAfter.alarms?.unackedCount, alarmAfter.unacked.length);
      const activeAlarmCount = pickFinite(pAfter.activeAlarmCount, readAlarmIds(drv).length);

      assert.equal(readEbl1(drv).active, false, "Repeated ebl_off when inactive must keep EBL1 off");
      assert.equal(readVrm1(drv).active, false, "Repeated vrm_off when inactive must keep VRM1 off");
      assert.equal(readAlarmIds(drv).length, 0, "Repeated alarm_ack on empty queue must keep activeAlarmIds empty");
      assert.equal(activeAlarmCount, 0, "Repeated alarm_ack on empty queue must keep activeAlarmCount === 0");
      assert.equal(unackedCount, 0, "Repeated alarm_ack on empty queue must keep unackedCount === 0");
      assert.equal(alarmAfter.buzzerActive, false, "Repeated alarm_ack on empty queue must keep buzzerActive === false");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-039",
    name: "Dedicated RANGE - / RANGE + Keys Saturate Cleanly Without Wrap-Around (0.125 NM .. 96/120 NM)",
    features: ["F08"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      bootToTx(drv);

      for (let i = 0; i < 25; i++) drv.press("range_minus");
      assert.equal(getRangeInfo(drv).rangeNm, 0.125, "RANGE - must saturate at 0.125 NM");
      drv.press("range_minus");
      assert.equal(getRangeInfo(drv).rangeNm, 0.125, "Extra RANGE - at 0.125 NM must NOT wrap");

      for (let i = 0; i < 25; i++) drv.press("range_plus");
      assert.equal(getRangeInfo(drv).rangeNm, 96, "RANGE + in IMO mode must saturate at 96 NM");
      drv.press("range_plus");
      assert.equal(getRangeInfo(drv).rangeNm, 96, "Extra RANGE + at 96 NM must NOT wrap to 0.125 or 120");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-040",
    name: "Dedicated Keys Pressed While OFF Never Leak TX or Corrupt Replay Determinism",
    features: ["F08"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      const keys = ["range_plus", "range_minus", "ebl_on", "vrm_on", "menu", "enter_mark", "alarm_ack", "mode", "off_center", "cu_tm_reset"];
      for (const k of keys) drv.press(k);
      assert.equal(getPowerMode(drv), "off", "Dedicated keys while OFF must never power on or TX");
      assert.equal(readHours(drv).txTimeSec, 0);
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // --------------------------------------------------------------------------
  // F09: RCU-014 Dual-Function Numeric/Op Keys (1-9, 0) (T2-041 .. T2-045)
  // --------------------------------------------------------------------------
  {
    id: "T2-041",
    name: "5 INDEX LINE (index_line) Hold-Key Cancel (E10) & Exact 800ms Threshold Boundary",
    features: ["F09"],
    edgeCases: ["E10"],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      assert.equal(classifyHoldDurationMs(800, 800), "short");
      assert.equal(classifyHoldDurationMs(801, 800), "long");

      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      bootToTx(drv);

      const readPiState = d => {
        const p = d.probe();
        const nested = getMeasurementInfo(p).pi;
        const piObj = nested && typeof nested === "object" ? nested : {};
        return {
          piActiveSet: p.piActiveSet ?? piObj.activeSet ?? null,
          piLineCount: pickFinite(p.piLineCount, piObj.lineCount),
          piBearingDeg: pickFinite(p.piBearingDeg, piObj.bearingDeg),
          piIntervalNm: pickFinite(p.piIntervalNm, piObj.intervalNm),
        };
      };
      const coreHeld = () => drv.bridge.devices[drv.targetId].heldControls;

      const before = readPiState(drv);
      assert.equal(before.piActiveSet, "OFF", `Initial PI set must be "OFF", got ${String(before.piActiveSet)}`);
      assert.ok(before.piLineCount !== null && before.piLineCount >= 2, `piLineCount must be finite >= 2, got ${before.piLineCount}`);
      assert.ok(before.piBearingDeg !== null && before.piBearingDeg >= 0 && before.piBearingDeg < 360, `piBearingDeg invalid: ${before.piBearingDeg}`);
      assert.ok(before.piIntervalNm !== null && before.piIntervalNm > 0, `piIntervalNm must be > 0, got ${before.piIntervalNm}`);
      assert.equal(Object.hasOwn(coreHeld(), "index_line"), false, "Precondition: index_line must not be held");

      // E10: down -> cancel must register then clear core heldControls without mutating PI state
      drv.down("index_line");
      assert.equal(Object.hasOwn(coreHeld(), "index_line"), true, "down(index_line) must register active hold in core heldControls");
      assert.deepEqual(readPiState(drv), before, "down(index_line) alone must not mutate PI state before release");
      drv.cancel("index_line");
      assert.equal(Object.hasOwn(coreHeld(), "index_line"), false, "cancel(index_line) must clear index_line from core heldControls (E10)");
      assert.equal(Object.keys(coreHeld()).length, 0, "cancel(index_line) must leave zero stuck holds in core heldControls (E10)");
      assert.deepEqual(readPiState(drv), before, "cancel(index_line) must not mutate PI state");

      // Exact 800ms short press activates PI1, and second 800ms short press cycles PI1 -> PI2
      drv.holdPress("index_line", 800);
      const afterShort1 = readPiState(drv);
      assert.equal(afterShort1.piActiveSet, "PI1", `Exact 800ms short index_line press must activate PI1 (got ${String(afterShort1.piActiveSet)})`);
      assert.notEqual(afterShort1.piActiveSet, before.piActiveSet, "800ms short press must change PI active set from OFF");
      assert.equal(Object.hasOwn(coreHeld(), "index_line"), false, "Short release must clear core heldControls");

      drv.holdPress("index_line", 800);
      const afterShort2 = readPiState(drv);
      assert.equal(afterShort2.piActiveSet, "PI2", `Second 800ms short index_line press must cycle PI1 -> PI2 (got ${String(afterShort2.piActiveSet)})`);
      assert.notEqual(afterShort2.piActiveSet, afterShort1.piActiveSet, "Successive 800ms short presses must cycle distinct PI sets");

      // Exact 801ms long press toggles PI display OFF (distinct from 800ms short cycling to PI3)
      drv.holdPress("index_line", 801);
      const afterLong = readPiState(drv);
      assert.equal(afterLong.piActiveSet, "OFF", `Exact 801ms long index_line press must toggle PI OFF (got ${String(afterLong.piActiveSet)})`);
      assert.notEqual(afterLong.piActiveSet, afterShort2.piActiveSet, "801ms long press must produce distinct state from 800ms short press");
      assert.equal(Object.hasOwn(coreHeld(), "index_line"), false, "Long release must clear core heldControls");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-042",
    name: "9 CANCEL TRAILS (cancel_trails) Hold-Key Cancel (E10) & Exact 800ms Threshold Boundary",
    features: ["F09"],
    edgeCases: ["E10"],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod] = await Promise.all([loadAdapter(), loadModel()]);
      assert.equal(classifyHoldDurationMs(800, 800), "short");
      assert.equal(classifyHoldDurationMs(801, 800), "long");

      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      patchFarSettings(drv, modelMod, [[["trailTime"], "1m"]]);
      bootToTx(drv);
      drv.tick(5);
      const epochBefore = pickFinite(drv.probe().trailEraseEpoch, drv.probe().trails?.eraseEpoch, 0);
      const timeBefore = getTrailInfo(drv).time;

      drv.down("cancel_trails");
      drv.cancel("cancel_trails");
      const epochAfterCancel = pickFinite(drv.probe().trailEraseEpoch, drv.probe().trails?.eraseEpoch, 0);
      assert.equal(epochAfterCancel, epochBefore, "cancel(cancel_trails) must not trigger trail erase");
      assert.equal(getTrailInfo(drv).time, timeBefore, "cancel(cancel_trails) must not alter trailTime");

      // Long press (801ms) erases trails
      drv.holdPress("cancel_trails", 801);
      const epochAfterLong = pickFinite(drv.probe().trailEraseEpoch, drv.probe().trails?.eraseEpoch, 0);
      assert.ok(epochAfterLong > epochBefore, `Long cancel_trails (801ms) must increment trailEraseEpoch (${epochBefore} -> ${epochAfterLong})`);
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-043",
    name: "Protocol Bounds (E18) for Keypad Tokens & Dual-Function Hold Controls",
    features: ["F09"],
    edgeCases: ["E18"],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});

      for (const badKey of ["", "123456789", "!@#", " ", "1 2", 123]) {
        assertRejectsInvalidInput(
          FAR2127_ADAPTER,
          drv,
          {kind: "keypad", control: "keypad", key: badKey},
          TypeError,
          `keypad key=${JSON.stringify(badKey)}`,
        );
      }
      assertRejectsInvalidInput(
        FAR2127_ADAPTER,
        drv,
        {kind: "keypad", control: "keypad", key: "1", extra: true},
        TypeError,
        "keypad extra prop",
      );
      assertRejectsInvalidInput(FAR2127_ADAPTER, drv, {kind: "press", control: "index_line"}, TypeError, "press index_line");
      assertRejectsInvalidInput(FAR2127_ADAPTER, drv, {kind: "press", control: "cancel_trails"}, TypeError, "press cancel_trails");
    },
  },
  {
    id: "T2-044",
    name: "Unused/Non-Digit Valid Keypad Tokens (*, #, +, -, A) Fail Safely in Both Menu-Closed & Menu-Open States",
    features: ["F09"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      bootToTx(drv);

      const tokens = ["*", "#", "+", "-", "A"];
      for (const tok of tokens) drv.keypad(tok);
      assert.equal(getMenuInfo(drv).open, false, "Non-digit keypad tokens must not spontaneously open menu");

      drv.press("menu");
      assert.equal(getMenuInfo(drv).open, true);
      for (const tok of tokens) drv.keypad(tok);
      assert.equal(getMenuInfo(drv).open, true, "Non-digit keypad tokens while menu open must keep menu stable");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-045",
    name: "Menu-Open vs Menu-Closed Dual-Function Isolation: Digits 1–9 Never Leak Direct Radar Ops While Menu Open",
    features: ["F09"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      bootToTx(drv);
      assert.equal(asBool(drv.probe().eblOffsetActive, false), false);
      assert.equal(readOffCenter(drv).active, false);

      drv.press("menu");
      assert.equal(getMenuInfo(drv).open, true, "Menu must open before digit isolation check");
      drv.keypad("1");
      drv.keypad("3");
      assert.equal(
        asBool(drv.probe().eblOffsetActive, false),
        false,
        "Digit '1' while menu open must NOT trigger direct EBL OFFSET",
      );
      assert.equal(
        readOffCenter(drv).active,
        false,
        "Digit '3' while menu open must NOT trigger direct OFF CENTER",
      );

      closeMenuCompletely(drv);
      assert.equal(getMenuInfo(drv).open, false, "Menu must close cleanly via hierarchical menu escape");
      drv.assertCanonicalState();
    },
  },

  // --------------------------------------------------------------------------
  // F10: RCU-014 Target Keys & F1-F4 Programmable Keys (T2-046 .. T2-050)
  // --------------------------------------------------------------------------
  {
    id: "T2-046",
    name: "TARGET CANCEL (target_cancel) Hold-Key Cancel (E10) & Exact 1200ms Threshold Boundary",
    features: ["F10"],
    edgeCases: ["E10"],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCREEN_GEOMETRY}, {getFar2127ScenarioById}] = await Promise.all([
        loadAdapter(),
        loadSpec(),
        loadScenarios(),
      ]);
      assert.equal(classifyHoldDurationMs(1200, 1200), "short");
      assert.equal(classifyHoldDurationMs(1201, 1200), "long");

      const scenario = getFar2127ScenarioById("far2127-open-sea-trial");
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});
      drv.fixture("fastArpaAcq", true);
      bootToTx(drv);
      drv.tick(2);

      // Acquire a visible traffic target within range
      const world = drv.world();
      const rangeNm = getRangeInfo(drv).rangeNm ?? 6;
      const targets = worldTargets(world);
      const candidate = targets.find(t => {
        const {rangeNm: r} = latLonToLocalNm(world.ownship.lat, world.ownship.lon, t.lat, t.lon);
        return r > 0.4 && r < rangeNm * 0.85;
      }) ?? targets[0];
      assert.ok(candidate, "Scenario must provide a traffic target to acquire");
      positionCursorOnTrafficTarget(drv, candidate, FAR2127_SCREEN_GEOMETRY);
      drv.press("acq");
      drv.tick(1);

      const countBefore = getArpaInfo(drv).count;
      assert.ok(countBefore >= 1, `Expected at least 1 acquired ARPA target, got ${countBefore}`);

      // Cancel hold on target_cancel must NOT cancel target or leave stuck hold
      drv.down("target_cancel");
      drv.cancel("target_cancel");
      assert.equal(getArpaInfo(drv).count, countBefore, "cancel(target_cancel) must preserve acquired targets");

      // Long press (>1200ms) cancels all targets
      drv.holdPress("target_cancel", 1201);
      assert.equal(getArpaInfo(drv).count, 0, "Long holdPress(target_cancel, 1201) must cancel all tracked targets");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-047",
    name: "Protocol Bounds (E18) for Target/F-Keys, Fixtures & Core Contract Versions",
    features: ["F10"],
    edgeCases: ["E18"],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});

      assert.equal(CORE_CONTRACT_VERSION, "f1-core-7");
      assert.equal(EVENT_SCHEMA_VERSION, 5);
      assert.equal(REPLAY_ENVELOPE_VERSION, 7);
      assert.equal(TICK_DURATION_MS, 1000);
      assert.equal(FAR2127_ADAPTER.fixtures.length, 16);
      assert.deepEqual([...FAR2127_ADAPTER.fixtures].sort(), [...EXPECTED_FAR2127_FIXTURES].sort());

      for (const [holdKey, thresh] of Object.entries(EXPECTED_FAR2127_HOLD_THRESHOLDS)) {
        assert.equal(classifyHoldDurationMs(thresh, thresh), "short", `${holdKey} exact threshold must be short`);
        assert.equal(classifyHoldDurationMs(thresh + 1, thresh), "long", `${holdKey} threshold+1 must be long`);
      }

      assertRejectsInvalidInput(FAR2127_ADAPTER, drv, {kind: "press", control: "target_cancel"}, TypeError, "press target_cancel");
      for (const k of ["acq", "target_data", "f1", "f2", "f3", "f4"]) {
        assertRejectsInvalidInput(FAR2127_ADAPTER, drv, {kind: "down", control: k}, TypeError, `down ${k}`);
        assertRejectsInvalidInput(FAR2127_ADAPTER, drv, {kind: "up", control: k, durationMs: 100}, TypeError, `up ${k}`);
        assertRejectsInvalidInput(FAR2127_ADAPTER, drv, {kind: "cancel", control: k}, TypeError, `cancel ${k}`);
      }
      assertRejectsInvalidInput(
        FAR2127_ADAPTER,
        drv,
        {kind: "training-fixture", fixture: "fakeFixture", enabled: true},
        TypeError,
        "unknown fixture",
      );
      assertRejectsInvalidInput(
        FAR2127_ADAPTER,
        drv,
        {kind: "training-fixture", fixture: "fastWarmup", enabled: "true"},
        TypeError,
        "non-boolean fixture enabled",
      );
    },
  },
  {
    id: "T2-048",
    name: "ACQ on Empty Water & TARGET DATA / TARGET CANCEL With Zero Tracked Targets Fail Gracefully",
    features: ["F10"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const emptyWater = buildSyntheticFarScenario({id: "far2127-e2e-empty-water", targets: []});
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: emptyWater});
      bootToTx(drv);

      drv.touch(600, 400, "move");
      drv.press("acq");
      drv.press("target_data");
      drv.holdPress("target_cancel", 200);
      drv.holdPress("target_cancel", 1300);

      assert.equal(getArpaInfo(drv).count, 0, "Empty water ACQ must keep arpaCount=0");
      const filled = getArpaInfo(drv).targetDataSlots.filter(Boolean).length;
      assert.equal(filled, 0, "TARGET DATA with zero tracked targets must leave 0 filled slots");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-049",
    name: "F1–F4 Programmable Macro Settings Codec Bounds (All 18 Valid Macros Accepted vs Invalid Rejected)",
    features: ["F10"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod, spec] = await Promise.all([loadAdapter(), loadModel(), loadSpec()]);
      assert.ok(Array.isArray(spec.FAR2127_FKEY_MACROS) && spec.FAR2127_FKEY_MACROS.length === 18,
        "FAR2127_FKEY_MACROS must contain 18 macros");
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      const macroIds = spec.FAR2127_FKEY_MACROS.map(m => (typeof m === "string" ? m : m.id));
      const fKeys = ["f1Macro", "f2Macro", "f3Macro", "f4Macro"];

      // All 18 valid macros decode cleanly
      for (let i = 0; i < macroIds.length; i++) {
        const key = fKeys[i % 4];
        patchFarSettings(drv, modelMod, [[[key], macroIds[i]]]);
      }

      // Invalid macro tokens rejected fail-closed across f1Macro..f4Macro
      for (const fk of fKeys) {
        for (const badMacro of ["HACK_MACRO", "", null, 99]) {
          assertCodecRejectsBadSetting(drv, modelMod, [fk], badMacro, `${fk}=${String(badMacro)}`);
        }
      }
      drv.assertCanonicalState();
    },
  },
  {
    id: "T2-050",
    name: "F1–F4 Keys Pressed During OFF & WARMUP Never Leak TX or Mutate World on RCU-014 & RCU-015",
    features: ["F10"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      for (const variant of ["RCU-014", "RCU-015"]) {
        const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
        if (variant === "RCU-015") drv.switchRcu();
        assert.equal(normRcu(getRcuVariant(drv)), variant);

        const wOff = JSON.stringify(drv.world());
        for (const fk of ["f1", "f2", "f3", "f4"]) drv.press(fk);
        assert.equal(getPowerMode(drv), "off", `${variant} F1-F4 in OFF must stay off`);
        assert.equal(readHours(drv).txTimeSec, 0);
        assert.equal(JSON.stringify(drv.world()), wOff);

        drv.holdPress("power", 150);
        assert.equal(getPowerMode(drv), "warmup");
        const wWarm = JSON.stringify(drv.world());
        for (const fk of ["f1", "f2", "f3", "f4"]) drv.press(fk);
        assert.equal(getPowerMode(drv), "warmup", `${variant} F1-F4 in WARMUP must stay warmup`);
        assert.equal(readHours(drv).txTimeSec, 0);
        assert.equal(JSON.stringify(drv.world()), wWarm);
        drv.assertCanonicalState();
        drv.verifyReplay();
      }
    },
  },
];
