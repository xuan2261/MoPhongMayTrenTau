/**
 * Independent Mathematical & Physical Oracle for FURUNO FAR-2127 Opaque-Box E2E Verification.
 * Zero third-party dependencies.
 * STRICT OPAQUE-BOX & INDEPENDENCE:
 * - ZERO imports of src/devices/far2127/*
 * - ZERO imports of src/core/maritime-world.mjs (all tangent-plane kinematics, CPA/TCPA/BCR/BCT,
 *   Trial Maneuver integration, and IEC 61162-1 NMEA *XX XOR checksums are implemented independently).
 */
import assert from "node:assert/strict";
import {TRAINING_SCENARIO} from "../../../src/core/scenario.mjs";

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) {
    deepFreeze(value[key]);
  }
  return Object.freeze(value);
}

function snapZero(v) {
  if (!Number.isFinite(v)) return v;
  return Math.abs(v) < 1e-12 ? 0 : (Object.is(v, -0) ? 0 : v);
}

// ============================================================================
// 1. Frozen Physical Constants & FAR-2127 Domain Lookup Tables (PROJECT.md)
// ============================================================================

export const SPEED_OF_LIGHT_MPS = 299792458;
export const METERS_PER_NM = 1852;
export const EFFECTIVE_EARTH_RADIUS_M = (4 / 3) * 6371000;

export const EXPECTED_FAR2127_PULSES = deepFreeze({
  S1: {code: "S1", widthUs: 0.07, prfHz: 3000, prfLongRangeHz: 3000, radialFootprintM: (SPEED_OF_LIGHT_MPS * 0.07e-6) / 2},
  S2: {code: "S2", widthUs: 0.15, prfHz: 3000, prfLongRangeHz: 3000, radialFootprintM: (SPEED_OF_LIGHT_MPS * 0.15e-6) / 2},
  M1: {code: "M1", widthUs: 0.30, prfHz: 1500, prfLongRangeHz: 1500, radialFootprintM: (SPEED_OF_LIGHT_MPS * 0.30e-6) / 2},
  M2: {code: "M2", widthUs: 0.50, prfHz: 1000, prfLongRangeHz: 1000, radialFootprintM: (SPEED_OF_LIGHT_MPS * 0.50e-6) / 2},
  M3: {code: "M3", widthUs: 0.70, prfHz: 1000, prfLongRangeHz: 1000, radialFootprintM: (SPEED_OF_LIGHT_MPS * 0.70e-6) / 2},
  L: {code: "L", widthUs: 1.20, prfHz: 600, prfLongRangeHz: 500, radialFootprintM: (SPEED_OF_LIGHT_MPS * 1.20e-6) / 2},
});

export const EXPECTED_FAR2127_PULSE_CODES = Object.freeze(["S1", "S2", "M1", "M2", "M3", "L"]);

export const EXPECTED_FAR2127_NON_IMO_RANGES = deepFreeze([
  {nm: 0.125, imo: true, ringIntervalNm: 0.025, ringCount: 5, allowedPulses: ["S1"], defaultPulse: "S1", prfHz: 3000},
  {nm: 0.25, imo: true, ringIntervalNm: 0.05, ringCount: 5, allowedPulses: ["S1"], defaultPulse: "S1", prfHz: 3000},
  {nm: 0.5, imo: true, ringIntervalNm: 0.1, ringCount: 5, allowedPulses: ["S1", "S2"], defaultPulse: "S1", prfHz: 3000},
  {nm: 0.75, imo: true, ringIntervalNm: 0.25, ringCount: 3, allowedPulses: ["S1", "S2", "M1"], defaultPulse: "S2", prfHz: 3000},
  {nm: 1, imo: false, ringIntervalNm: 0.25, ringCount: 4, allowedPulses: ["S1", "S2", "M1"], defaultPulse: "S2", prfHz: 3000},
  {nm: 1.5, imo: true, ringIntervalNm: 0.25, ringCount: 6, allowedPulses: ["S1", "S2", "M1", "M2"], defaultPulse: "M1", prfHz: 1500},
  {nm: 2, imo: false, ringIntervalNm: 0.5, ringCount: 4, allowedPulses: ["S2", "M1", "M2"], defaultPulse: "M1", prfHz: 1500},
  {nm: 3, imo: true, ringIntervalNm: 0.5, ringCount: 6, allowedPulses: ["S2", "M1", "M2", "M3"], defaultPulse: "M2", prfHz: 1000},
  {nm: 4, imo: false, ringIntervalNm: 1.0, ringCount: 4, allowedPulses: ["S2", "M1", "M2", "M3"], defaultPulse: "M2", prfHz: 1000},
  {nm: 6, imo: true, ringIntervalNm: 1.0, ringCount: 6, allowedPulses: ["M1", "M2", "M3", "L"], defaultPulse: "M3", prfHz: 1000},
  {nm: 8, imo: false, ringIntervalNm: 2.0, ringCount: 4, allowedPulses: ["M1", "M2", "M3", "L"], defaultPulse: "M3", prfHz: 1000},
  {nm: 12, imo: true, ringIntervalNm: 2.0, ringCount: 6, allowedPulses: ["M2", "M3", "L"], defaultPulse: "M3", prfHz: 1000},
  {nm: 16, imo: false, ringIntervalNm: 4.0, ringCount: 4, allowedPulses: ["M2", "M3", "L"], defaultPulse: "L", prfHz: 600},
  {nm: 24, imo: true, ringIntervalNm: 4.0, ringCount: 6, allowedPulses: ["M3", "L"], defaultPulse: "L", prfHz: 600},
  {nm: 32, imo: false, ringIntervalNm: 8.0, ringCount: 4, allowedPulses: ["M3", "L"], defaultPulse: "L", prfHz: 600},
  {nm: 48, imo: true, ringIntervalNm: 8.0, ringCount: 6, allowedPulses: ["L"], defaultPulse: "L", prfHz: 600},
  {nm: 96, imo: true, ringIntervalNm: 16.0, ringCount: 6, allowedPulses: ["L"], defaultPulse: "L", prfHz: 500},
  {nm: 120, imo: false, ringIntervalNm: 20.0, ringCount: 6, allowedPulses: ["L"], defaultPulse: "L", prfHz: 500},
]);

export const EXPECTED_FAR2127_IMO_RANGES = Object.freeze(
  EXPECTED_FAR2127_NON_IMO_RANGES.filter(r => r.imo),
);

export const EXPECTED_FAR2127_ANTENNAS = deepFreeze({
  XN12AF: {id: "XN12AF", apertureFt: 4.0, lengthM: 1.20, beamwidthDeg: 1.8, bearingDiscriminationDeg: 2.1, gainDbi: 28},
  XN20AF: {id: "XN20AF", apertureFt: 6.5, lengthM: 1.98, beamwidthDeg: 1.23, bearingDiscriminationDeg: 1.5, gainDbi: 30},
  XN24AF: {id: "XN24AF", apertureFt: 8.0, lengthM: 2.43, beamwidthDeg: 0.95, bearingDiscriminationDeg: 1.2, gainDbi: 31},
});

export const EXPECTED_FAR2127_RADIATORS = EXPECTED_FAR2127_ANTENNAS;

export const EXPECTED_FAR2127_RPMS = Object.freeze([24, 42]);

export const EXPECTED_FAR2127_PALETTES = Object.freeze([
  "DAY-GRY",
  "DAY-BLU",
  "DUSK-GRY",
  "DUSK-BLU",
  "NIGHT-GRY",
  "NIGHT-BLU",
]);

export const EXPECTED_FAR2127_ECHO_COLORS = Object.freeze([
  "YELLOW",
  "GREEN",
  "WHITE",
  "MULTI",
]);

export const EXPECTED_FAR2127_HOLD_THRESHOLDS = Object.freeze({
  power: 3000,
  hl_off: 150,
  index_line: 800,
  cancel_trails: 800,
  target_cancel: 1200,
});

export const EXPECTED_FAR2127_CONTROL_IDS = Object.freeze([
  // 5 hold keys
  "power",
  "hl_off",
  "index_line",
  "cancel_trails",
  "target_cancel",
  // 28 momentary press keys
  "stby_tx",
  "alarm_ack",
  "range_plus",
  "range_minus",
  "ebl_on",
  "ebl_off",
  "vrm_on",
  "vrm_off",
  "menu",
  "enter_mark",
  "acq",
  "target_data",
  "ebl_offset",
  "mode",
  "off_center",
  "cu_tm_reset",
  "vector_time",
  "vector_mode",
  "target_list",
  "brill_cycle",
  "f1",
  "f2",
  "f3",
  "f4",
  "tb_left",
  "tb_right",
  "tb_wheel_push",
  "rcu_switch",
  // 8 rotary/analog/push controls
  "gain",
  "ac_sea",
  "ac_rain",
  "tune",
  "brill",
  "ebl",
  "vrm",
  "tb_wheel",
  // 3 trackball / keypad / pad controls
  "trackball",
  "keypad",
  "cursor_pad",
  // 5 instructor-side analog controls
  "inst_sea_state",
  "inst_rain_rate",
  "inst_interference",
  "inst_helm",
  "inst_speed",
]);

export const EXPECTED_FAR2127_FIXTURES = Object.freeze([
  "fastWarmup",
  "skipWarmup",
  "fastArpaAcq",
  "fastWatchTimer",
  "headingSensorFault",
  "speedSensorFault",
  "gpsSensorFault",
  "aisFeedFault",
  "pmDegraded",
  "sartBeaconActive",
  "triggerFault",
  "videoFault",
  "azimuthFault",
  "headlineFault",
  "stress1000Ais",
  "stress105Targets",
]);

export const EXPECTED_FAR2127_SCREEN_GEOMETRY = Object.freeze({
  width: 1280,
  height: 1024,
  ppiCenterX: 500,
  ppiCenterY: 512,
  ppiRadius: 430,
});

export const EXPECTED_FAR2127_SCREEN_BOX_IDS = Object.freeze([
  // Top-Left & Echo/RF (16)
  "tx_stby",
  "range",
  "rings",
  "pulse",
  "mode",
  "tm_rm",
  "off_center",
  "zoom",
  "tuning",
  "gain",
  "ac_sea",
  "ac_rain",
  "ir",
  "es",
  "eav",
  "picture",
  // Top-Right Nav Data (6)
  "hdg",
  "spd",
  "cog_sog",
  "posn",
  "utc",
  "nav_data",
  // Right Panel ARPA/AIS/Alarms/Menu (18)
  "cursor",
  "tt_vector",
  "cpa_limit",
  "past_posn",
  "trial",
  "az1",
  "az2",
  "guard1",
  "guard2",
  "target_data_1",
  "target_data_2",
  "target_data_3",
  "target_list",
  "ais",
  "alarm",
  "watch",
  "cu_tm_reset",
  "menu",
  // Bottom-Left (5)
  "brill",
  "hl_off",
  "ebl1",
  "ebl2",
  "mark",
  // Bottom-Right & Guidance (6)
  "vrm1",
  "vrm2",
  "pi",
  "trail_mode",
  "trail_time",
  "guidance",
]);

export const EXPECTED_FAR2127_SCENARIO_IDS = Object.freeze([
  "far2127-coastal-fairway",
  "far2127-clutter-harbor",
  "far2127-open-sea-trial",
  "far2127-sar-sart-faults",
]);

export const EXPECTED_FAR2127_LESSON_IDS = Object.freeze([
  "FAR2127-LEARN-01",
  "FAR2127-LEARN-02",
  "FAR2127-LEARN-03",
  "FAR2127-LEARN-04",
  "FAR2127-LEARN-05",
  "FAR2127-LEARN-06",
  "FAR2127-LEARN-07",
  "FAR2127-LEARN-08",
]);

// ============================================================================
// 2. Subsystem 1 — Radar Equation SNR / Detection Scaling & Polar Grid Metrics
// ============================================================================

/**
 * Matched-filter X-band radar equation SNR in dB:
 *   SNR_dB = refSnrDb + 10*log10(rcsSqm/100) - 40*log10(rangeNm)
 *            + 10*log10(pulseUs/0.07) + 2*(gainDbi - 30) - lossDb
 */
export function computeRadarSnrDb({
  rangeNm,
  rcsSqm,
  pulseUs,
  gainDbi = undefined,
  antennaType = null,
  lossDb = 0,
  refSnrDb = 40,
} = {}) {
  const resolvedGainDbi = gainDbi !== undefined
    ? gainDbi
    : (antennaType && EXPECTED_FAR2127_ANTENNAS[antennaType]
      ? EXPECTED_FAR2127_ANTENNAS[antennaType].gainDbi
      : 30);
  if (!Number.isFinite(rangeNm) || rangeNm <= 0) {
    throw new RangeError(`rangeNm must be finite > 0, got ${rangeNm}`);
  }
  if (!Number.isFinite(rcsSqm) || rcsSqm <= 0) {
    throw new RangeError(`rcsSqm must be finite > 0, got ${rcsSqm}`);
  }
  if (!Number.isFinite(pulseUs) || pulseUs <= 0) {
    throw new RangeError(`pulseUs must be finite > 0, got ${pulseUs}`);
  }
  if (!Number.isFinite(resolvedGainDbi) || !Number.isFinite(lossDb) || !Number.isFinite(refSnrDb)) {
    throw new RangeError("gainDbi, lossDb, and refSnrDb must be finite numbers");
  }
  return snapZero(
    refSnrDb
    + 10 * Math.log10(rcsSqm / 100)
    - 40 * Math.log10(rangeNm)
    + 10 * Math.log10(pulseUs / 0.07)
    + 2 * (resolvedGainDbi - 30)
    - lossDb,
  );
}

export function computeRadarPowerRatio(a, b) {
  return 10 ** ((computeRadarSnrDb(a) - computeRadarSnrDb(b)) / 10);
}

export function computePulseRadialFootprintM(pulseUs) {
  if (!Number.isFinite(pulseUs) || pulseUs <= 0) {
    throw new RangeError(`pulseUs must be finite > 0, got ${pulseUs}`);
  }
  return (SPEED_OF_LIGHT_MPS * pulseUs * 1e-6) / 2;
}

export function computePulseRadialFootprintNm(pulseUs) {
  return computePulseRadialFootprintM(pulseUs) / METERS_PER_NM;
}

export function computeUnambiguousRangeNm(prfHz) {
  if (!Number.isFinite(prfHz) || prfHz <= 0) {
    throw new RangeError(`prfHz must be finite > 0, got ${prfHz}`);
  }
  return (SPEED_OF_LIGHT_MPS / (2 * prfHz)) / METERS_PER_NM;
}

export function binForRange(rangeNm, activeRangeNm, rangeBins = 200) {
  if (!Number.isFinite(rangeNm) || !Number.isFinite(activeRangeNm) || activeRangeNm <= 0) return 0;
  return Math.max(0, Math.min(rangeBins - 1, Math.floor((rangeNm / activeRangeNm) * rangeBins)));
}

export function sectorEnergy(grid, azStart, azEnd, binStart, binEnd, rangeBins = 200) {
  if (!Number.isFinite(azStart) || !Number.isFinite(azEnd)) {
    throw new RangeError(`sectorEnergy azimuth bounds must be finite, got (${azStart}, ${azEnd})`);
  }
  if (!Number.isFinite(binStart) || !Number.isFinite(binEnd)) {
    throw new RangeError(`sectorEnergy range bin bounds must be finite, got (${binStart}, ${binEnd})`);
  }
  if (!Number.isInteger(rangeBins) || rangeBins <= 0) {
    throw new RangeError(`sectorEnergy rangeBins must be a positive integer, got ${rangeBins}`);
  }
  const b0 = Math.max(0, Math.floor(binStart));
  const b1 = Math.min(rangeBins - 1, Math.floor(binEnd));
  const start = ((Math.floor(azStart) % 360) + 360) % 360;
  let end = ((Math.floor(azEnd) % 360) + 360) % 360;
  if (start > end) {
    end += 360;
  }
  let sum = 0;
  let peak = 0;
  let countAbove1 = 0;
  let countNonZero = 0;
  let cells = 0;
  for (let a = start; a <= end; a++) {
    const az = ((a % 360) + 360) % 360;
    const base = az * rangeBins;
    for (let b = b0; b <= b1; b++) {
      const v = grid[base + b];
      sum += v;
      if (v > peak) peak = v;
      if (v > 0) countNonZero++;
      if (v >= 2) countAbove1++;
      cells++;
    }
  }
  return {
    sum,
    peak,
    countNonZero,
    countAbove1,
    cells,
    mean: cells > 0 ? sum / cells : 0,
  };
}

export function meanGridEnergy(grid) {
  if (!grid || grid.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < grid.length; i++) sum += grid[i];
  return sum / grid.length;
}

export function countAbove(grid, threshold = 0) {
  let count = 0;
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] > threshold) count++;
  }
  return count;
}

export function radialSpanAtAzimuth(grid, azDeg, binStart = 0, binEnd = null, threshold = 1, rangeBins = 200) {
  const resolvedEnd = binEnd === null ? rangeBins - 1 : binEnd;
  const az = ((Math.round(azDeg) % 360) + 360) % 360;
  const base = az * rangeBins;
  let count = 0;
  let minBin = -1;
  let maxBin = -1;
  for (let b = Math.max(0, binStart); b <= Math.min(rangeBins - 1, resolvedEnd); b++) {
    if (grid[base + b] >= threshold) {
      count++;
      if (minBin === -1) minBin = b;
      maxBin = b;
    }
  }
  return {count, span: minBin === -1 ? 0 : (maxBin - minBin + 1), minBin, maxBin};
}

export function azimuthalSpanAtRangeBin(
  grid,
  centerAzDeg,
  rangeBin,
  windowHalfDeg = 10,
  threshold = 1,
  rangeBins = 200,
) {
  const bin = Math.max(0, Math.min(rangeBins - 1, Math.floor(rangeBin)));
  const center = Math.round(centerAzDeg);
  let count = 0;
  let peak = 0;
  let minOffsetDeg = null;
  let maxOffsetDeg = null;
  for (let offset = -windowHalfDeg; offset <= windowHalfDeg; offset++) {
    const az = (((center + offset) % 360) + 360) % 360;
    const v = grid[az * rangeBins + bin];
    if (v > peak) peak = v;
    if (v >= threshold) {
      count++;
      if (minOffsetDeg === null) minOffsetDeg = offset;
      maxOffsetDeg = offset;
    }
  }
  return {
    count,
    spanDeg: minOffsetDeg === null ? 0 : (maxOffsetDeg - minOffsetDeg + 1),
    peak,
    minOffsetDeg,
    maxOffsetDeg,
  };
}

/**
 * Invokes evaluateFar2127PolarEchoGrid and enforces the PROJECT.md polar grid contract:
 * - bearingBins === 360, rangeBins >= 200, grid instanceof Uint8Array, length === bearingBins * rangeBins
 * - visibleContacts & shadowedTargetIds arrays, boolean sartActive, finite computeMs / pmArcLevel / tunePeakRatio
 * - worldState is NOT mutated
 */
export function evalFar2127GridStrict(
  evaluateFar2127PolarEchoGrid,
  params,
  {requireNonZero = false, maxComputeMs = 15} = {},
) {
  assert.equal(typeof evaluateFar2127PolarEchoGrid, "function", "evaluateFar2127PolarEchoGrid must be a function");
  const worldBefore = params?.worldState ? JSON.stringify(params.worldState) : null;
  const res = evaluateFar2127PolarEchoGrid(params);
  if (worldBefore !== null) {
    assert.equal(
      JSON.stringify(params.worldState),
      worldBefore,
      "evaluateFar2127PolarEchoGrid must not mutate worldState",
    );
  }
  assert.ok(res && typeof res === "object", "evaluateFar2127PolarEchoGrid must return an object");
  assert.equal(res.bearingBins, 360, `bearingBins must be 360, got ${res.bearingBins}`);
  assert.ok(
    Number.isInteger(res.rangeBins) && res.rangeBins >= 200,
    `rangeBins must be integer >= 200, got ${res.rangeBins}`,
  );
  assert.ok(res.grid instanceof Uint8Array, "grid must be a Uint8Array");
  assert.equal(
    res.grid.length,
    res.bearingBins * res.rangeBins,
    `grid.length (${res.grid.length}) must equal bearingBins * rangeBins (${res.bearingBins * res.rangeBins})`,
  );
  assert.ok(Array.isArray(res.visibleContacts), "visibleContacts must be an Array");
  assert.ok(Array.isArray(res.shadowedTargetIds), "shadowedTargetIds must be an Array");
  assert.equal(typeof res.sartActive, "boolean", "sartActive must be a boolean");
  assert.ok(Number.isFinite(res.pmArcLevel), `pmArcLevel must be finite, got ${res.pmArcLevel}`);
  assert.ok(Number.isFinite(res.tunePeakRatio), `tunePeakRatio must be finite, got ${res.tunePeakRatio}`);
  assert.ok(Number.isFinite(res.computeMs) && res.computeMs >= 0, `computeMs must be finite >= 0, got ${res.computeMs}`);
  if (maxComputeMs !== null && Number.isFinite(maxComputeMs)) {
    assert.ok(
      res.computeMs <= maxComputeMs,
      `evaluateFar2127PolarEchoGrid computeMs (${res.computeMs}) exceeded cap (${maxComputeMs}ms)`,
    );
  }
  let nonZeroCount = 0;
  for (let i = 0; i < res.grid.length; i++) {
    const v = res.grid[i];
    if (!Number.isInteger(v) || v < 0 || v > 255) {
      assert.fail(`grid[${i}] invalid byte value: ${v}`);
    }
    if (v > 0) nonZeroCount++;
  }
  if (requireNonZero) {
    assert.ok(nonZeroCount > 0, "evaluateFar2127PolarEchoGrid grid must contain non-zero echoes (requireNonZero=true)");
  }
  return res;
}

// ============================================================================
// 3. Subsystem 2 — Antenna Angular Resolution & Beamwidth Checks
// ============================================================================

export function twoWayBeamPattern(deltaAzDeg, beamwidthDeg) {
  if (!Number.isFinite(deltaAzDeg) || !Number.isFinite(beamwidthDeg) || beamwidthDeg <= 0) {
    throw new RangeError(`Invalid beam pattern inputs: deltaAzDeg=${deltaAzDeg}, beamwidthDeg=${beamwidthDeg}`);
  }
  const ratio = deltaAzDeg / beamwidthDeg;
  return Math.exp(-8 * Math.LN2 * ratio * ratio);
}

export function checkTwoTargetAngularResolution(antennaType, angularSepDeg) {
  const spec = EXPECTED_FAR2127_ANTENNAS[antennaType];
  if (!spec) {
    throw new Error(`Unknown FAR-2127 antenna radiator: ${String(antennaType)}`);
  }
  if (!Number.isFinite(angularSepDeg) || angularSepDeg < 0) {
    throw new RangeError(`angularSepDeg must be finite >= 0, got ${angularSepDeg}`);
  }
  const peak = 1 + twoWayBeamPattern(angularSepDeg, spec.beamwidthDeg);
  const midpoint = 2 * twoWayBeamPattern(angularSepDeg / 2, spec.beamwidthDeg);
  const dipRatio = midpoint / peak;
  const dipDb = -10 * Math.log10(Math.min(1, dipRatio));
  return {
    antennaType,
    beamwidthDeg: spec.beamwidthDeg,
    bearingDiscriminationDeg: spec.bearingDiscriminationDeg,
    angularSepDeg,
    peak,
    midpoint,
    dipRatio,
    dipDb: snapZero(dipDb),
    resolvedRayleigh3dB: dipRatio <= 0.5,
    resolvedFurunoSpec: angularSepDeg >= spec.bearingDiscriminationDeg,
  };
}

export function computeSweepRateDegPerSec(rpm) {
  if (!Number.isFinite(rpm) || rpm <= 0) {
    throw new RangeError(`rpm must be finite > 0, got ${rpm}`);
  }
  return (rpm * 360) / 60;
}

// ============================================================================
// 4. Subsystem 3 — LOS Terrain Shadowing & Blind-Sector Azimuth Occlusion
// ============================================================================

export function normalizeDeg360(deg) {
  if (!Number.isFinite(deg)) throw new RangeError(`Expected finite angle, got ${deg}`);
  return snapZero(((deg % 360) + 360) % 360);
}

export function normalizeSignedDeg180(deg) {
  const n = normalizeDeg360(deg);
  return snapZero(n >= 180 ? n - 360 : n);
}

export function wrapLon180(lon) {
  if (!Number.isFinite(lon)) throw new RangeError(`Expected finite longitude, got ${lon}`);
  let v = ((lon + 180) % 360 + 360) % 360 - 180;
  if (v === -180 && lon > 0) v = 180;
  return snapZero(v);
}

export function latLonToLocalNm(originLat, originLon, targetLat, targetLon) {
  const meanLatRad = ((originLat + targetLat) * 0.5) * DEG_TO_RAD;
  const cosLat = Math.max(0.1, Math.cos(meanLatRad));
  const dxNm = snapZero(wrapLon180(targetLon - originLon) * 60 * cosLat);
  const dyNm = snapZero((targetLat - originLat) * 60);
  const rangeNm = snapZero(Math.hypot(dxNm, dyNm));
  const bearingDeg = rangeNm < 1e-9 ? 0 : normalizeDeg360(Math.atan2(dxNm, dyNm) * RAD_TO_DEG);
  return {dxNm, dyNm, rangeNm, bearingDeg};
}

export function offsetLatLon(originLat, originLon, bearingDeg, rangeNm) {
  const rad = normalizeDeg360(bearingDeg) * DEG_TO_RAD;
  const dNorthNm = rangeNm * Math.cos(rad);
  const dEastNm = rangeNm * Math.sin(rad);
  const nextLat = Math.max(-89.9, Math.min(89.9, originLat + dNorthNm / 60));
  const cosLat = Math.max(0.1, Math.cos(((originLat + nextLat) * 0.5) * DEG_TO_RAD));
  const nextLon = wrapLon180(originLon + dEastNm / (60 * cosLat));
  return {
    lat: Math.round(nextLat * 1e6) / 1e6,
    lon: Math.round(nextLon * 1e6) / 1e6,
  };
}

/**
 * Exact 2D ray-segment intersection:
 * Ray P(t) = t * (ux, uy) for t > 0; Segment Q(s) = (ax, ay) + s * ((bx - ax), (by - ay)) for s in [0, 1].
 * Returns smallest positive intersection distance t, or null if no intersection.
 */
export function raySegmentIntersectNm(ux, uy, ax, ay, bx, by) {
  const ex = bx - ax;
  const ey = by - ay;
  const det = ux * ey - uy * ex;
  const crossA = ax * uy - ay * ux;
  if (Math.abs(det) > 1e-12) {
    const t = (ax * ey - ay * ex) / det;
    const s = crossA / det;
    if (t > 1e-9 && s >= -1e-9 && s <= 1 + 1e-9) {
      return t;
    }
    return null;
  }
  if (Math.abs(crossA) <= 1e-9) {
    const uSq = ux * ux + uy * uy;
    if (uSq <= 1e-12) return null;
    const tA = (ax * ux + ay * uy) / uSq;
    const tB = (bx * ux + by * uy) / uSq;
    const tMin = Math.min(tA, tB);
    const tMax = Math.max(tA, tB);
    if (tMax <= 1e-9) return null;
    return tMin > 1e-9 ? tMin : 1e-9;
  }
  return null;
}

export function rayPolygonMinIntersectionNm(bearingDeg, polygonLocalNm) {
  if (!Array.isArray(polygonLocalNm) || polygonLocalNm.length < 3) return Infinity;
  const rad = normalizeDeg360(bearingDeg) * DEG_TO_RAD;
  const ux = Math.sin(rad);
  const uy = Math.cos(rad);
  let minT = Infinity;
  const n = polygonLocalNm.length;
  for (let i = 0; i < n; i++) {
    const a = polygonLocalNm[i];
    const b = polygonLocalNm[(i + 1) % n];
    const ax = a.xNm ?? a.dxNm ?? a.eastNm ?? a.x;
    const ay = a.yNm ?? a.dyNm ?? a.northNm ?? a.y;
    const bx = b.xNm ?? b.dxNm ?? b.eastNm ?? b.x;
    const by = b.yNm ?? b.dyNm ?? b.northNm ?? b.y;
    const t = raySegmentIntersectNm(ux, uy, ax, ay, bx, by);
    if (t !== null && t < minT) {
      minT = t;
    }
  }
  return minT;
}

function extractPolygonVertices(landmass) {
  if (Array.isArray(landmass)) return landmass;
  if (!landmass || typeof landmass !== "object") return [];
  for (const key of ["polygon", "points", "vertices", "coords", "coordinates"]) {
    if (Array.isArray(landmass[key]) && landmass[key].length >= 3) {
      return landmass[key];
    }
  }
  return [];
}

function vertexToLocalNm(v, originLat, originLon, landmass = null) {
  if (Array.isArray(v) && v.length >= 2) {
    const isLonLat = landmass && typeof landmass === "object" && landmass.vertexOrder === "lonlat";
    return isLonLat
      ? latLonToLocalNm(originLat, originLon, v[1], v[0])
      : latLonToLocalNm(originLat, originLon, v[0], v[1]);
  }
  if (v && typeof v === "object") {
    if (Number.isFinite(v.lat) && Number.isFinite(v.lon)) {
      return latLonToLocalNm(originLat, originLon, v.lat, v.lon);
    }
    const xNm = v.xNm ?? v.dxNm ?? v.eastNm ?? v.x;
    const yNm = v.yNm ?? v.dyNm ?? v.northNm ?? v.y;
    if (Number.isFinite(xNm) && Number.isFinite(yNm)) {
      return {dxNm: xNm, dyNm: yNm, xNm, yNm};
    }
  }
  throw new TypeError(`Unsupported polygon vertex format: ${JSON.stringify(v)}`);
}

export function isPointTerrainShadowed({
  ownship,
  target,
  landmasses = [],
  antennaHeightM = 15,
  targetHeightM = 15,
  useElevationCheck = false,
} = {}) {
  const originLat = ownship?.lat ?? 0;
  const originLon = ownship?.lon ?? 0;
  let targetRangeNm;
  let targetBearingDeg;
  if (Number.isFinite(target?.bearingDeg) && Number.isFinite(target?.rangeNm)) {
    targetRangeNm = target.rangeNm;
    targetBearingDeg = normalizeDeg360(target.bearingDeg);
  } else if (Number.isFinite(target?.dxNm) && Number.isFinite(target?.dyNm)) {
    targetRangeNm = Math.hypot(target.dxNm, target.dyNm);
    targetBearingDeg = targetRangeNm < 1e-9 ? 0 : normalizeDeg360(Math.atan2(target.dxNm, target.dyNm) * RAD_TO_DEG);
  } else if (Number.isFinite(target?.lat) && Number.isFinite(target?.lon)) {
    const loc = latLonToLocalNm(originLat, originLon, target.lat, target.lon);
    targetRangeNm = loc.rangeNm;
    targetBearingDeg = loc.bearingDeg;
  } else {
    throw new TypeError("isPointTerrainShadowed requires target with {lat,lon}, {dxNm,dyNm}, or {bearingDeg,rangeNm}");
  }

  let closestBlockRangeNm = Infinity;
  const interveningHits = [];
  for (const lm of landmasses) {
    const rawPts = extractPolygonVertices(lm);
    if (rawPts.length < 3) continue;
    const localPoly = rawPts.map(v => vertexToLocalNm(v, originLat, originLon, lm));
    const hitNm = rayPolygonMinIntersectionNm(targetBearingDeg, localPoly);
    if (hitNm < closestBlockRangeNm) {
      closestBlockRangeNm = hitNm;
    }
    if (hitNm < targetRangeNm - 1e-6) {
      interveningHits.push({
        hitNm,
        elevationM: Number.isFinite(lm?.elevationM) ? lm.elevationM : 45,
      });
    }
  }

  if (interveningHits.length === 0) {
    return {
      shadowed: false,
      blockRangeNm: closestBlockRangeNm,
      targetRangeNm,
      targetBearingDeg,
    };
  }

  if (!useElevationCheck) {
    return {
      shadowed: true,
      blockRangeNm: closestBlockRangeNm,
      targetRangeNm,
      targetBearingDeg,
    };
  }

  const dTgtM = Math.max(1, targetRangeNm * METERS_PER_NM);
  const alphaT = (targetHeightM - antennaHeightM) / dTgtM - dTgtM / (2 * EFFECTIVE_EARTH_RADIUS_M);
  let bestAlphaL = -Infinity;
  let bestOccludingRangeNm = Infinity;
  let occluded = false;

  for (const hit of interveningHits) {
    const dLandM = Math.max(1, hit.hitNm * METERS_PER_NM);
    const alphaL = (hit.elevationM - antennaHeightM) / dLandM - dLandM / (2 * EFFECTIVE_EARTH_RADIUS_M);
    if (alphaL >= alphaT && (!occluded || alphaL > bestAlphaL || (alphaL === bestAlphaL && hit.hitNm < bestOccludingRangeNm))) {
      occluded = true;
      bestAlphaL = alphaL;
      bestOccludingRangeNm = hit.hitNm;
    }
  }

  return {
    shadowed: occluded,
    blockRangeNm: occluded ? bestOccludingRangeNm : closestBlockRangeNm,
    targetRangeNm,
    targetBearingDeg,
  };
}

export function isRayOccludedByPolygon(ownship, target, polygonOrLandmass) {
  return isPointTerrainShadowed({
    ownship,
    target,
    landmasses: [polygonOrLandmass],
    useElevationCheck: false,
  }).shadowed;
}

export function computeRadarHorizonNm(antennaHeightM, targetHeightM = 0) {
  if (!Number.isFinite(antennaHeightM) || !Number.isFinite(targetHeightM)) {
    throw new RangeError("antennaHeightM and targetHeightM must be finite numbers");
  }
  return 2.22 * (Math.sqrt(Math.max(0, antennaHeightM)) + Math.sqrt(Math.max(0, targetHeightM)));
}

export function validateBlindSectors(sectors) {
  if (!Array.isArray(sectors)) {
    return {valid: false, reason: "blind sectors must be an array", spansDeg: []};
  }
  const enabled = sectors.filter(s => s && s.enabled !== false);
  if (enabled.length > 2) {
    return {valid: false, reason: `at most 2 enabled blind sectors allowed, got ${enabled.length}`, spansDeg: []};
  }
  const spansDeg = [];
  for (let i = 0; i < enabled.length; i++) {
    const s = enabled[i];
    if (!Number.isFinite(s.startDeg) || !Number.isFinite(s.endDeg)) {
      return {valid: false, reason: `blind sector[${i}] has non-finite startDeg/endDeg`, spansDeg};
    }
    const spanDeg = normalizeDeg360(s.endDeg - s.startDeg);
    if (!(spanDeg > 0 && spanDeg <= 135)) {
      return {
        valid: false,
        reason: `blind sector[${i}] span ${spanDeg}° out of allowed range (0°, 135°]`,
        spansDeg,
      };
    }
    spansDeg.push(spanDeg);
  }
  return {valid: true, reason: null, spansDeg};
}

export function isAzimuthInBlindSector(azDeg, sector, {relative = false, ownshipHdgDeg = 0} = {}) {
  if (!sector || sector.enabled === false) return false;
  if (!Number.isFinite(sector.startDeg) || !Number.isFinite(sector.endDeg)) return false;
  const s = normalizeDeg360(sector.startDeg);
  const e = normalizeDeg360(sector.endDeg);
  const span = normalizeDeg360(e - s);
  if (span === 0) return false;
  const testAz = relative ? normalizeDeg360(azDeg - ownshipHdgDeg) : normalizeDeg360(azDeg);
  return normalizeDeg360(testAz - s) <= span + 1e-9;
}

export function isBearingInSector(bearingDeg, startDeg, endDeg) {
  return isAzimuthInBlindSector(bearingDeg, {startDeg, endDeg, enabled: true});
}

// ============================================================================
// 5. Subsystem 4 — Independent Navigational CPA, TCPA, BCR & BCT Kinematics
// ============================================================================

function resolveRelativePositionNm(ownship, target) {
  if (Number.isFinite(target?.dxNm) && Number.isFinite(target?.dyNm)) {
    const dxNm = snapZero(target.dxNm);
    const dyNm = snapZero(target.dyNm);
    const rangeNm = snapZero(Math.hypot(dxNm, dyNm));
    const bearingDeg = rangeNm < 1e-9 ? 0 : normalizeDeg360(Math.atan2(dxNm, dyNm) * RAD_TO_DEG);
    return {dxNm, dyNm, rangeNm, bearingDeg};
  }
  if (
    Number.isFinite(ownship?.lat)
    && Number.isFinite(ownship?.lon)
    && Number.isFinite(target?.lat)
    && Number.isFinite(target?.lon)
  ) {
    return latLonToLocalNm(ownship.lat, ownship.lon, target.lat, target.lon);
  }
  throw new TypeError("Encounter kinematics requires {lat,lon} on ownship & target or {dxNm,dyNm} on target");
}

function velocityComponentsKn(cogDeg, sogKn) {
  const rad = normalizeDeg360(cogDeg) * DEG_TO_RAD;
  return {
    vx: sogKn * Math.sin(rad),
    vy: sogKn * Math.cos(rad),
  };
}

/**
 * Exact tangent-plane navigational encounter oracle:
 * computes rangeNm, bearingDeg, relBearingDeg, relSpeedKn, cpaNm, geometricCpaNm, tcpaMin,
 * bcrNm, bcrAbsNm, bctMin, isClosing, isReceding, relMotionStatus, crossingTimeStatus, crossingSide.
 */
export function computeEncounterKinematics(ownship, target) {
  const {dxNm, dyNm, rangeNm, bearingDeg} = resolveRelativePositionNm(ownship, target);
  const hdgDeg = normalizeDeg360(ownship.hdgDeg ?? ownship.cogDeg ?? 0);
  const relBearingDeg = normalizeSignedDeg180(bearingDeg - hdgDeg);

  const ownV = velocityComponentsKn(ownship.cogDeg ?? 0, ownship.sogKn ?? 0);
  const tgtV = velocityComponentsKn(target.cogDeg ?? 0, target.sogKn ?? 0);
  const rvx = tgtV.vx - ownV.vx;
  const rvy = tgtV.vy - ownV.vy;
  const relSpeedSq = rvx * rvx + rvy * rvy;
  const relSpeedKn = snapZero(Math.sqrt(relSpeedSq));

  let tcpaMin;
  let cpaNm;
  let geometricCpaNm;
  let isClosing;
  let isReceding;
  let relMotionStatus;

  if (relSpeedSq <= 1e-9) {
    tcpaMin = 0;
    cpaNm = rangeNm;
    geometricCpaNm = rangeNm;
    isClosing = false;
    isReceding = false;
    relMotionStatus = "STATIONARY_REL";
  } else {
    const tcpaHr = -(dxNm * rvx + dyNm * rvy) / relSpeedSq;
    tcpaMin = snapZero(60 * tcpaHr);
    geometricCpaNm = snapZero(Math.abs(dxNm * rvy - dyNm * rvx) / relSpeedKn);
    if (tcpaHr > 0) {
      cpaNm = geometricCpaNm;
      isClosing = true;
      isReceding = false;
      relMotionStatus = "CLOSING";
    } else {
      cpaNm = rangeNm;
      isClosing = false;
      isReceding = true;
      relMotionStatus = "RECEDING";
    }
  }

  // Heading-line frame: bow h_hat = (sin H, cos H), starboard s_hat = (cos H, -sin H)
  const hRad = hdgDeg * DEG_TO_RAD;
  const sinH = Math.sin(hRad);
  const cosH = Math.cos(hRad);
  const s0 = dxNm * cosH - dyNm * sinH;
  const a0 = dxNm * sinH + dyNm * cosH;
  const vrs = rvx * cosH - rvy * sinH;
  const vrh = rvx * sinH + rvy * cosH;

  let bctMin;
  let bcrNm;
  let bcrAbsNm;
  let crossingTimeStatus;
  let crossingSide;

  if (Math.abs(vrs) > 1e-9) {
    const tBcHr = -s0 / vrs;
    bctMin = snapZero(60 * tBcHr);
    bcrNm = snapZero(a0 + vrh * tBcHr);
    bcrAbsNm = snapZero(Math.abs(bcrNm));
    crossingTimeStatus = bctMin > 1e-9 ? "FUTURE" : "PAST";
    crossingSide = Math.abs(bcrNm) < 1e-6 ? "BOW" : (bcrNm > 0 ? "AHEAD" : "ASTERN");
  } else if (Math.abs(s0) <= 1e-6 && Math.abs(vrh) > 1e-9) {
    const tBcHr = -a0 / vrh;
    bctMin = snapZero(60 * tBcHr);
    bcrNm = 0;
    bcrAbsNm = 0;
    crossingTimeStatus = bctMin > 1e-9 ? "FUTURE" : "PAST";
    crossingSide = "BOW";
  } else {
    bctMin = null;
    bcrNm = null;
    bcrAbsNm = null;
    crossingTimeStatus = "NONE";
    crossingSide = "NONE";
  }

  return {
    dxNm,
    dyNm,
    rangeNm,
    bearingDeg,
    trueBearingDeg: bearingDeg,
    relBearingDeg,
    relSpeedKn,
    cpaNm,
    geometricCpaNm,
    tcpaMin,
    bcrNm,
    bcrAbsNm,
    bctMin,
    isClosing,
    isReceding,
    relMotionStatus,
    crossingTimeStatus,
    crossingSide,
  };
}

export const computeOracleEncounter = computeEncounterKinematics;

// ============================================================================
// 6. Subsystem 5 — Independent Static & Dynamic Trial Maneuver Predictors
// ============================================================================

function clampedSegmentMin(dx0, dy0, rvx, rvy, tMinHr, tMaxHr) {
  const r2 = rvx * rvx + rvy * rvy;
  let tau = 0;
  if (r2 > 1e-12) {
    tau = -(dx0 * rvx + dy0 * rvy) / r2;
  }
  const span = tMaxHr - tMinHr;
  const clampedTau = Math.max(0, Math.min(span, tau));
  const d = Math.hypot(dx0 + rvx * clampedTau, dy0 + rvy * clampedTau);
  return {d: snapZero(d), tHr: snapZero(tMinHr + clampedTau)};
}

export function predictStaticTrialManeuver(ownship, target, {
  trialCourseDeg,
  trialSpeedKn,
  delayMin = 0,
} = {}) {
  if (!Number.isFinite(delayMin) || delayMin < 0 || delayMin > 30) {
    throw new RangeError(`delayMin must be in [0, 30], got ${delayMin}`);
  }
  if (!Number.isFinite(trialSpeedKn) || trialSpeedKn < 0 || trialSpeedKn > 99) {
    throw new RangeError(`trialSpeedKn must be in [0, 99], got ${trialSpeedKn}`);
  }
  if (!Number.isFinite(trialCourseDeg)) {
    throw new RangeError(`trialCourseDeg must be finite, got ${trialCourseDeg}`);
  }

  const {dxNm, dyNm} = resolveRelativePositionNm(ownship, target);
  const ownV0 = velocityComponentsKn(ownship.cogDeg ?? 0, ownship.sogKn ?? 0);
  const tgtV = velocityComponentsKn(target.cogDeg ?? 0, target.sogKn ?? 0);
  const rv1x = tgtV.vx - ownV0.vx;
  const rv1y = tgtV.vy - ownV0.vy;
  const tdHr = delayMin / 60;

  // Phase 1: [0, td]
  const phase1 = clampedSegmentMin(dxNm, dyNm, rv1x, rv1y, 0, tdHr);

  // Relative position at end of delay
  const dxDelay = snapZero(dxNm + rv1x * tdHr);
  const dyDelay = snapZero(dyNm + rv1y * tdHr);

  // Phase 2: [td, +inf)
  const ownV2 = velocityComponentsKn(trialCourseDeg, trialSpeedKn);
  const rv2x = tgtV.vx - ownV2.vx;
  const rv2y = tgtV.vy - ownV2.vy;
  const phase2 = clampedSegmentMin(dxDelay, dyDelay, rv2x, rv2y, tdHr, Infinity);

  const cpaDuringDelay = phase1.d < phase2.d;
  const best = cpaDuringDelay ? phase1 : phase2;

  return {
    mode: "STATIC",
    trialCpaNm: best.d,
    trialTcpaMin: snapZero(best.tHr * 60),
    postDelayCpaNm: phase2.d,
    postDelayTcpaMin: snapZero(phase2.tHr * 60),
    delayMin,
    cpaDuringDelay,
    delayEndRelPosNm: {dx: dxDelay, dy: dyDelay},
  };
}

export function predictDynamicTrialManeuver(ownship, target, {
  trialCourseDeg,
  trialSpeedKn,
  delayMin = 0,
  turnRateDegPerSec = 1.0,
  accelKnPerSec = 0.05,
  dtSec = 0.5,
} = {}) {
  if (!Number.isFinite(delayMin) || delayMin < 0 || delayMin > 30) {
    throw new RangeError(`delayMin must be in [0, 30], got ${delayMin}`);
  }
  if (!Number.isFinite(trialSpeedKn) || trialSpeedKn < 0 || trialSpeedKn > 99) {
    throw new RangeError(`trialSpeedKn must be in [0, 99], got ${trialSpeedKn}`);
  }
  if (!Number.isFinite(trialCourseDeg)) {
    throw new RangeError(`trialCourseDeg must be finite, got ${trialCourseDeg}`);
  }
  if (!Number.isFinite(turnRateDegPerSec) || turnRateDegPerSec <= 0) {
    throw new RangeError(`turnRateDegPerSec must be finite > 0, got ${turnRateDegPerSec}`);
  }
  if (!Number.isFinite(accelKnPerSec) || accelKnPerSec <= 0) {
    throw new RangeError(`accelKnPerSec must be finite > 0, got ${accelKnPerSec}`);
  }
  if (!Number.isFinite(dtSec) || dtSec <= 0 || dtSec > 1.0) {
    throw new RangeError(`dtSec must be in (0, 1.0], got ${dtSec}`);
  }

  const {dxNm, dyNm} = resolveRelativePositionNm(ownship, target);
  const c0 = normalizeDeg360(ownship.cogDeg ?? 0);
  const v0 = ownship.sogKn ?? 0;
  const dC = normalizeSignedDeg180(trialCourseDeg - c0);
  const dV = trialSpeedKn - v0;
  const turnSec = Math.abs(dC) / turnRateDegPerSec;
  const accelSec = Math.abs(dV) / accelKnPerSec;
  const delaySec = delayMin * 60;
  const doneSec = delaySec + Math.max(turnSec, accelSec);

  const tgtV = velocityComponentsKn(target.cogDeg ?? 0, target.sogKn ?? 0);

  function ownshipKinematicsAtSec(tSec) {
    if (tSec <= delaySec) {
      return {cDeg: c0, vKn: v0};
    }
    const elapsed = tSec - delaySec;
    const cFrac = turnSec > 0 ? Math.min(1, elapsed / turnSec) : 1;
    const vFrac = accelSec > 0 ? Math.min(1, elapsed / accelSec) : 1;
    return {
      cDeg: normalizeDeg360(c0 + dC * cFrac),
      vKn: v0 + dV * vFrac,
    };
  }

  // Integrate ownship & target across [0, doneSec] using RK2 midpoint rule
  let ox = 0;
  let oy = 0;
  let tx = dxNm;
  let ty = dyNm;
  let bestD = Math.hypot(tx - ox, ty - oy);
  let bestSec = 0;

  let t = 0;
  while (t < doneSec - 1e-12) {
    const nextT = Math.min(doneSec, t + dtSec);
    // Split cleanly at delaySec boundary if a step would straddle it
    const stepEnd = (t < delaySec - 1e-12 && nextT > delaySec + 1e-12) ? delaySec : nextT;
    const dt = stepEnd - t;
    const mid = ownshipKinematicsAtSec(t + dt * 0.5);
    const ownMidV = velocityComponentsKn(mid.cDeg, mid.vKn);
    const dtHr = dt / 3600;
    ox += ownMidV.vx * dtHr;
    oy += ownMidV.vy * dtHr;
    tx += tgtV.vx * dtHr;
    ty += tgtV.vy * dtHr;
    t = stepEnd;

    const d = Math.hypot(tx - ox, ty - oy);
    if (d < bestD) {
      bestD = d;
      bestSec = t;
    }
  }

  // Analytical post-transition minimum for t >= doneSec / 3600
  const postDx = tx - ox;
  const postDy = ty - oy;
  const ownSteadyV = velocityComponentsKn(trialCourseDeg, trialSpeedKn);
  const rvPostX = tgtV.vx - ownSteadyV.vx;
  const rvPostY = tgtV.vy - ownSteadyV.vy;
  const doneHr = doneSec / 3600;
  const post = clampedSegmentMin(postDx, postDy, rvPostX, rvPostY, doneHr, Infinity);
  const postTransitionCpaNm = post.d;
  const postTransitionTcpaMin = snapZero(post.tHr * 60);

  const usePost = postTransitionCpaNm <= bestD;
  return {
    mode: "DYNAMIC",
    trialCpaNm: usePost ? postTransitionCpaNm : snapZero(bestD),
    trialTcpaMin: usePost ? postTransitionTcpaMin : snapZero(bestSec / 60),
    postTransitionCpaNm,
    postTransitionTcpaMin,
    transitionDoneMin: snapZero(doneSec / 60),
    delayMin,
    turnDurationSec: snapZero(turnSec),
    accelDurationSec: snapZero(accelSec),
  };
}

// ============================================================================
// 7. Subsystem 6 — Independent IEC 61162-1 NMEA-0183 *XX Checksum & $RA* Validator
// ============================================================================

export function computeNmeaXorChecksum(body) {
  if (typeof body !== "string" || body.length === 0) {
    throw new TypeError("NMEA sentence body must be a non-empty string");
  }
  let xor = 0;
  for (let i = 0; i < body.length; i++) {
    xor ^= body.charCodeAt(i) & 0xff;
  }
  return xor.toString(16).toUpperCase().padStart(2, "0");
}

export function formatIndependentNmea(talkerFormatter, fields = []) {
  if (typeof talkerFormatter !== "string" || !/^[A-Z]{5}$/.test(talkerFormatter)) {
    throw new TypeError(`Invalid NMEA talker+formatter: ${String(talkerFormatter)}`);
  }
  const body = fields.length > 0 ? `${talkerFormatter},${fields.join(",")}` : talkerFormatter;
  return `$${body}*${computeNmeaXorChecksum(body)}`;
}

export function validateNmeaChecksum(sentence) {
  if (typeof sentence !== "string") {
    return {
      valid: false,
      checksumValid: false,
      declaredChecksum: null,
      computedChecksum: null,
      talker: null,
      formatter: null,
      fields: [],
      length: 0,
      exceedsIec82: false,
      reason: "sentence must be a string",
    };
  }
  const trimmed = sentence.replace(/\r?\n$/, "");
  const match = trimmed.match(/^\$([\x20-\x23\x25-\x29\x2B-\x7E]+)\*([0-9A-F]{2})$/);
  if (!match) {
    return {
      valid: false,
      checksumValid: false,
      declaredChecksum: null,
      computedChecksum: null,
      talker: null,
      formatter: null,
      fields: [],
      length: trimmed.length,
      exceedsIec82: trimmed.length > 82,
      reason: "malformed IEC 61162-1 framing or invalid checksum format",
    };
  }
  const body = match[1];
  const declaredChecksum = match[2];
  const computedChecksum = computeNmeaXorChecksum(body);
  const checksumValid = declaredChecksum === computedChecksum;
  const parts = body.split(",");
  const header = parts[0] ?? "";
  const headerOk = /^[A-Z]{5}$/.test(header);
  const talker = headerOk ? header.slice(0, 2) : null;
  const formatter = headerOk ? header.slice(2, 5) : null;
  const fields = parts.slice(1);
  let reason = null;
  if (!headerOk) reason = `invalid NMEA address header "${header}"`;
  else if (!checksumValid) reason = `checksum mismatch: declared *${declaredChecksum}, computed *${computedChecksum}`;

  return {
    valid: headerOk && checksumValid,
    checksumValid,
    declaredChecksum,
    computedChecksum,
    talker,
    formatter,
    fields,
    length: trimmed.length,
    exceedsIec82: trimmed.length > 82,
    reason,
  };
}

const STRICT_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

function isFiniteNumericField(val, {allowEmpty = false, min = -Infinity, max = Infinity} = {}) {
  if (val === "") return allowEmpty;
  if (typeof val !== "string" || !STRICT_DECIMAL_RE.test(val)) return false;
  const num = Number(val);
  return Number.isFinite(num) && num >= min && num <= max;
}

export function parseAndValidateFar2127Nmea(sentence) {
  const base = validateNmeaChecksum(sentence);
  if (!base.valid) return base;
  if (base.talker !== "RA") {
    return {...base, valid: false, reason: `expected FAR-2127 radar talker "RA", got "${base.talker}"`};
  }
  const f = base.fields;
  const type = `${base.talker}${base.formatter}`;

  if (type === "RATTM") {
    if (f.length < 12 || f.length > 15) {
      return {...base, valid: false, reason: `RATTM expects 12..15 fields, got ${f.length}`};
    }
    const ok =
      isFiniteNumericField(f[0], {min: 0, max: 100})
      && isFiniteNumericField(f[1], {min: 0})
      && isFiniteNumericField(f[2], {min: 0, max: 360})
      && (f[3] === "T" || f[3] === "R")
      && isFiniteNumericField(f[4], {min: 0})
      && isFiniteNumericField(f[5], {min: 0, max: 360})
      && (f[6] === "T" || f[6] === "R")
      && isFiniteNumericField(f[7], {min: 0})
      && isFiniteNumericField(f[8])
      && (f[9] === "N" || f[9] === "K" || f[9] === "S")
      && (f[11] === "L" || f[11] === "Q" || f[11] === "T")
      && (f.length < 13 || f[12] === "" || f[12] === "R");
    return ok ? base : {...base, valid: false, reason: `RATTM field validation failed: ${f.join(",")}`};
  }

  if (type === "RATTD") {
    if (f.length < 4) {
      return {...base, valid: false, reason: `RATTD expects >= 4 fields, got ${f.length}`};
    }
    const hexOk = v => /^[0-9A-F]{2}$/.test(v) && parseInt(v, 16) >= 1;
    const ok = hexOk(f[0]) && hexOk(f[1]);
    return ok ? base : {...base, valid: false, reason: `RATTD total/index hex invalid: ${f[0]},${f[1]}`};
  }

  if (type === "RAOSD") {
    if (f.length !== 9) {
      return {...base, valid: false, reason: `RAOSD expects 9 fields, got ${f.length}`};
    }
    const refOk = v => v === "" || /^[BMWPR]$/.test(v);
    const ok =
      isFiniteNumericField(f[0], {allowEmpty: true})
      && (f[1] === "A" || f[1] === "V")
      && isFiniteNumericField(f[2], {allowEmpty: true})
      && refOk(f[3])
      && isFiniteNumericField(f[4], {allowEmpty: true})
      && refOk(f[5])
      && isFiniteNumericField(f[6], {allowEmpty: true})
      && isFiniteNumericField(f[7], {allowEmpty: true})
      && (f[8] === "N" || f[8] === "K" || f[8] === "S");
    return ok ? base : {...base, valid: false, reason: `RAOSD field validation failed: ${f.join(",")}`};
  }

  if (type === "RARSD") {
    if (f.length !== 13) {
      return {...base, valid: false, reason: `RARSD expects 13 fields, got ${f.length}`};
    }
    let ok = true;
    for (let i = 0; i <= 9; i++) {
      if (!isFiniteNumericField(f[i], {allowEmpty: true})) {
        ok = false;
        break;
      }
    }
    ok = ok
      && isFiniteNumericField(f[10], {min: 1e-6})
      && (f[11] === "N" || f[11] === "K" || f[11] === "S")
      && (f[12] === "C" || f[12] === "H" || f[12] === "N");
    return ok ? base : {...base, valid: false, reason: `RARSD field validation failed: ${f.join(",")}`};
  }

  if (type === "RAALR") {
    if (f.length !== 5) {
      return {...base, valid: false, reason: `RAALR expects 5 fields, got ${f.length}`};
    }
    const ok =
      f[0].trim().length > 0
      && f[1].trim().length > 0
      && (f[2] === "A" || f[2] === "V")
      && (f[3] === "A" || f[3] === "V")
      && typeof f[4] === "string";
    return ok ? base : {...base, valid: false, reason: `RAALR field validation failed: ${f.join(",")}`};
  }

  return {...base, valid: false, reason: `unsupported FAR-2127 sentence formatter "${type}"`};
}

// ============================================================================
// 8. Synthetic Deterministic Scenario & Maritime Bus Builders
// ============================================================================

export function buildSyntheticFarScenario({
  id = "far2127-e2e-synthetic",
  seed = 202601,
  ownshipLat = 10.5,
  ownshipLon = 106.75,
  ownshipHdgDeg = 0,
  ownshipSogKn = 12,
  targets = [],
  landmasses = [],
  buoys = [],
  seaState = 0,
  windDirDeg = 90,
  rainSqualls = [],
} = {}) {
  const traffic = targets.map((t, idx) => {
    const pos = Number.isFinite(t.lat) && Number.isFinite(t.lon)
      ? {lat: t.lat, lon: t.lon}
      : offsetLatLon(ownshipLat, ownshipLon, t.azDeg ?? 0, t.rangeNm ?? 3);
    return {
      mmsi: t.mmsi ?? `57490${String(idx + 1).padStart(4, "0")}`,
      name: t.name ?? `E2E TARGET ${idx + 1}`,
      callSign: t.callSign ?? `3WE${idx + 1}`,
      navStatus: t.navStatus ?? 0,
      shipType: t.shipType ?? 70,
      lat: pos.lat,
      lon: pos.lon,
      sogKn: t.sogKn ?? 10,
      cogDeg: t.cogDeg ?? 180,
      hdgDeg: t.hdgDeg ?? t.cogDeg ?? 180,
      rotDegPerMin: t.rotDegPerMin ?? 0,
      lengthM: t.lengthM ?? 110,
      beamM: t.beamM ?? 18,
      rcsSqm: t.rcsSqm ?? 800,
    };
  });

  return deepFreeze({
    id,
    version: 1,
    label: "Synthetic FAR-2127 E2E Scenario",
    seed,
    syntheticOwnship: TRAINING_SCENARIO.syntheticOwnship,
    bottomClassification: TRAINING_SCENARIO.bottomClassification,
    bottomDepthM: TRAINING_SCENARIO.bottomDepthM,
    bottomVariationM: TRAINING_SCENARIO.bottomVariationM,
    fish: [],
    ownship: {
      mmsi: "574002127",
      name: "MV FAR2127 E2E",
      callSign: "3WF27",
      lat: ownshipLat,
      lon: ownshipLon,
      sogKn: ownshipSogKn,
      stwKn: ownshipSogKn,
      cogDeg: ownshipHdgDeg,
      hdgDeg: ownshipHdgDeg,
      rotDegPerMin: 0,
      rudderDeg: 0,
      waterTempC: 24,
      draftM: 4.5,
    },
    traffic,
    landmasses,
    buoys,
    weather: {
      seaState,
      windDirDeg,
      rainSqualls,
    },
  });
}

export function buildAdaptedIslandLandmass(templateLandmass = null, ownshipLat = 10.5, ownshipLon = 106.75) {
  const cornersPolar = [
    {az: 40, r: 1.4},
    {az: 50, r: 1.4},
    {az: 50, r: 2.1},
    {az: 40, r: 2.1},
  ];
  const latLonPts = cornersPolar.map(c => offsetLatLon(ownshipLat, ownshipLon, c.az, c.r));
  const nmPts = cornersPolar.map(c => {
    const rad = c.az * DEG_TO_RAD;
    return {
      xNm: Math.round(c.r * Math.sin(rad) * 1e4) / 1e4,
      yNm: Math.round(c.r * Math.cos(rad) * 1e4) / 1e4,
      eastNm: Math.round(c.r * Math.sin(rad) * 1e4) / 1e4,
      northNm: Math.round(c.r * Math.cos(rad) * 1e4) / 1e4,
    };
  });

  if (templateLandmass && typeof templateLandmass === "object") {
    const polyKey = ["polygon", "points", "vertices", "coords", "coordinates"].find(
      k => Array.isArray(templateLandmass[k]) && templateLandmass[k].length >= 3,
    );
    if (polyKey) {
      const sample = templateLandmass[polyKey][0];
      let adaptedPts;
      let vertexOrder = null;
      if (Array.isArray(sample)) {
        const firstIsLat = templateLandmass.vertexOrder === "latlon"
          ? true
          : templateLandmass.vertexOrder === "lonlat"
            ? false
            : Math.abs(sample[0] - ownshipLat) < Math.abs(sample[0] - ownshipLon);
        adaptedPts = latLonPts.map(p => (firstIsLat ? [p.lat, p.lon] : [p.lon, p.lat]));
        vertexOrder = firstIsLat ? "latlon" : "lonlat";
      } else if (sample && typeof sample === "object") {
        if ("lat" in sample && "lon" in sample) {
          adaptedPts = latLonPts.map(p => ({lat: p.lat, lon: p.lon}));
        } else if ("xNm" in sample && "yNm" in sample) {
          adaptedPts = nmPts.map(p => ({xNm: p.xNm, yNm: p.yNm}));
        } else if ("eastNm" in sample && "northNm" in sample) {
          adaptedPts = nmPts.map(p => ({eastNm: p.eastNm, northNm: p.northNm}));
        } else if ("x" in sample && "y" in sample) {
          adaptedPts = nmPts.map(p => ({x: p.xNm, y: p.yNm}));
        } else {
          adaptedPts = latLonPts;
        }
      } else {
        adaptedPts = latLonPts;
      }
      const adapted = {
        id: "island-far2127-shadow",
        name: "FAR-2127 Shadow Island",
        elevationM: templateLandmass.elevationM ?? 45,
        [polyKey]: adaptedPts,
      };
      if (vertexOrder) {
        adapted.vertexOrder = vertexOrder;
      }
      return deepFreeze(adapted);
    }
  }

  return deepFreeze({
    id: "island-far2127-shadow",
    name: "FAR-2127 Shadow Island",
    elevationM: 45,
    polygon: latLonPts,
    points: latLonPts,
  });
}

export function buildSyntheticIslandShadowScenario(templateLandmass = null) {
  const ownshipLat = 10.5;
  const ownshipLon = 106.75;
  const island = buildAdaptedIslandLandmass(templateLandmass, ownshipLat, ownshipLon);
  return buildSyntheticFarScenario({
    id: "far2127-e2e-island-shadow",
    seed: 90927,
    ownshipLat,
    ownshipLon,
    targets: [
      {mmsi: "574921001", name: "OCCLUDED TWIN", azDeg: 45, rangeNm: 3.0, rcsSqm: 1200, sogKn: 0, cogDeg: 0},
      {mmsi: "574921002", name: "OPEN WATER TWIN", azDeg: 135, rangeNm: 3.0, rcsSqm: 1200, sogKn: 0, cogDeg: 0},
    ],
    landmasses: [island],
    seaState: 0,
  });
}

export function buildSyntheticMaritimeBus({
  simTick = 0,
  ownship = null,
  radarContacts = [],
  aisTargets = [],
  depthM = 32.0,
  sentences = [],
} = {}) {
  const own = ownship ?? {
    mmsi: "574002127",
    name: "MV FAR2127 E2E",
    callSign: "3WF27",
    lat: 10.5,
    lon: 106.75,
    sogKn: 12.0,
    stwKn: 11.8,
    cogDeg: 0.0,
    hdgDeg: 0.0,
    rotDegPerMin: 0,
    waterTempC: 24,
    draftM: 4.5,
  };
  return deepFreeze({
    contractVersion: "nmea0183-bridge-bus-v1",
    scenarioId: "far2127-e2e-synthetic-bus",
    simTick,
    ownship: own,
    depthM,
    depthBelowTransducerM: Math.max(0, depthM - 4.5),
    sentences,
    radarContacts,
    aisTargets,
    busFingerprint: "f0-fnv1a32-00000000",
  });
}

// ============================================================================
// 9. Self-Test Suite (All 12 Analytical Ground-Truth Cases)
// ============================================================================

function assertNear(actual, expected, tol, label) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tol,
    `${label}: expected ${expected} ± ${tol}, got ${actual}`,
  );
}

export function runSignalOracleSelfTest() {
  const cases = [];
  const runCase = (id, name, fn) => {
    fn();
    cases.push({id, name, status: "PASS"});
  };

  // Case 1: Head-On Closing Collision
  runCase("ORACLE-01", "Head-On Closing Collision", () => {
    const res = computeEncounterKinematics(
      {cogDeg: 0, hdgDeg: 0, sogKn: 12},
      {dxNm: 0, dyNm: 6, cogDeg: 180, sogKn: 12},
    );
    assertNear(res.rangeNm, 6.0, 1e-6, "rangeNm");
    assertNear(res.bearingDeg, 0.0, 1e-6, "bearingDeg");
    assertNear(res.relSpeedKn, 24.0, 1e-6, "relSpeedKn");
    assertNear(res.cpaNm, 0.0, 1e-6, "cpaNm");
    assertNear(res.tcpaMin, 15.0, 1e-6, "tcpaMin");
    assertNear(res.bcrNm, 0.0, 1e-6, "bcrNm");
    assertNear(res.bctMin, 15.0, 1e-6, "bctMin");
    assert.equal(res.crossingTimeStatus, "FUTURE");
    assert.equal(res.crossingSide, "BOW");
  });

  // Case 2: 90° Crossing — Ahead of Bow
  runCase("ORACLE-02", "90° Crossing — Ahead of Bow", () => {
    const res = computeEncounterKinematics(
      {cogDeg: 0, hdgDeg: 0, sogKn: 10},
      {dxNm: 4, dyNm: 5, cogDeg: 270, sogKn: 10},
    );
    assertNear(res.rangeNm, Math.hypot(4, 5), 1e-5, "rangeNm");
    assertNear(res.relSpeedKn, 10 * Math.SQRT2, 1e-5, "relSpeedKn");
    assertNear(res.cpaNm, Math.SQRT1_2, 1e-5, "cpaNm");
    assertNear(res.tcpaMin, 27.0, 1e-5, "tcpaMin");
    assertNear(res.bcrNm, 1.0, 1e-6, "bcrNm");
    assertNear(res.bctMin, 24.0, 1e-6, "bctMin");
    assert.equal(res.crossingTimeStatus, "FUTURE");
    assert.equal(res.crossingSide, "AHEAD");
  });

  // Case 3: 90° Crossing — Astern
  runCase("ORACLE-03", "90° Crossing — Astern", () => {
    const res = computeEncounterKinematics(
      {cogDeg: 0, hdgDeg: 0, sogKn: 10},
      {dxNm: 4, dyNm: 3, cogDeg: 270, sogKn: 10},
    );
    assertNear(res.rangeNm, 5.0, 1e-6, "rangeNm");
    assertNear(res.bearingDeg, 53.130102, 1e-5, "bearingDeg");
    assertNear(res.cpaNm, Math.SQRT1_2, 1e-5, "cpaNm");
    assertNear(res.tcpaMin, 21.0, 1e-5, "tcpaMin");
    assertNear(res.bcrNm, -1.0, 1e-6, "bcrNm");
    assertNear(res.bctMin, 24.0, 1e-6, "bctMin");
    assert.equal(res.crossingTimeStatus, "FUTURE");
    assert.equal(res.crossingSide, "ASTERN");
  });

  // Case 4: Receding Vessel (Collinear & Off-Axis)
  runCase("ORACLE-04", "Receding Vessel (Collinear & Off-Axis)", () => {
    const a = computeEncounterKinematics(
      {cogDeg: 0, hdgDeg: 0, sogKn: 10},
      {dxNm: 0, dyNm: 5, cogDeg: 0, sogKn: 15},
    );
    assertNear(a.cpaNm, 5.0, 1e-6, "collinear cpaNm");
    assertNear(a.geometricCpaNm, 0.0, 1e-6, "collinear geometricCpaNm");
    assertNear(a.tcpaMin, -60.0, 1e-6, "collinear tcpaMin");
    assert.equal(a.isReceding, true);
    assertNear(a.bctMin, -60.0, 1e-6, "collinear bctMin");
    assert.equal(a.crossingTimeStatus, "PAST");

    const b = computeEncounterKinematics(
      {cogDeg: 0, hdgDeg: 0, sogKn: 10},
      {dxNm: 2, dyNm: 4, cogDeg: 45, sogKn: 15},
    );
    assertNear(b.cpaNm, Math.hypot(2, 4), 1e-5, "off-axis cpaNm");
    assertNear(b.tcpaMin, -12.5667, 1e-3, "off-axis tcpaMin");
    assertNear(b.bctMin, -11.3137, 1e-3, "off-axis bctMin");
    assertNear(b.bcrNm, 3.8856, 1e-3, "off-axis bcrNm");
    assert.equal(b.isReceding, true);
  });

  // Case 5: Parallel Equal-Speed Vessels
  runCase("ORACLE-05", "Parallel Equal-Speed Vessels", () => {
    const res = computeEncounterKinematics(
      {cogDeg: 90, hdgDeg: 90, sogKn: 12},
      {dxNm: 0, dyNm: 2, cogDeg: 90, sogKn: 12},
    );
    assert.equal(res.relSpeedKn, 0);
    assertNear(res.cpaNm, 2.0, 1e-6, "cpaNm");
    assert.equal(res.tcpaMin, 0);
    assert.equal(res.bcrNm, null);
    assert.equal(res.bctMin, null);
    assert.equal(res.crossingTimeStatus, "NONE");
    assert.equal(res.crossingSide, "NONE");
    assert.equal(res.relMotionStatus, "STATIONARY_REL");
  });

  // Case 6: Static Trial Maneuver
  runCase("ORACLE-06", "Static Trial Maneuver", () => {
    const own = {cogDeg: 0, hdgDeg: 0, sogKn: 12};
    const tgt = {dxNm: 0, dyNm: 6, cogDeg: 180, sogKn: 12};
    const res = predictStaticTrialManeuver(own, tgt, {
      trialCourseDeg: 45,
      trialSpeedKn: 12,
      delayMin: 3,
    });
    const expectedCpa = 4.8 * Math.sin(22.5 * DEG_TO_RAD);
    assertNear(res.trialCpaNm, expectedCpa, 1e-5, "static trialCpaNm");
    assertNear(res.trialTcpaMin, 15.0, 1e-5, "static trialTcpaMin");
  });

  // Case 7: Dynamic Trial Maneuver & Fast-Limit Convergence
  runCase("ORACLE-07", "Dynamic Trial Maneuver & Convergence", () => {
    const own = {cogDeg: 0, hdgDeg: 0, sogKn: 12};
    const tgt = {dxNm: 0, dyNm: 6, cogDeg: 180, sogKn: 12};
    const staticRes = predictStaticTrialManeuver(own, tgt, {
      trialCourseDeg: 45,
      trialSpeedKn: 12,
      delayMin: 3,
    });
    const dyn = predictDynamicTrialManeuver(own, tgt, {
      trialCourseDeg: 45,
      trialSpeedKn: 12,
      delayMin: 3,
      turnRateDegPerSec: 1.0,
      accelKnPerSec: 0.05,
    });
    assertNear(dyn.trialCpaNm, 1.779478, 5e-4, "dynamic trialCpaNm");
    assertNear(dyn.trialTcpaMin, 14.979454, 5e-3, "dynamic trialTcpaMin");
    assertNear(dyn.transitionDoneMin, 3.75, 1e-6, "transitionDoneMin");
    assert.ok(dyn.trialCpaNm < staticRes.trialCpaNm, "dynamic CPA must be strictly < static CPA");

    const dynFast = predictDynamicTrialManeuver(own, tgt, {
      trialCourseDeg: 45,
      trialSpeedKn: 12,
      delayMin: 3,
      turnRateDegPerSec: 1000,
      accelKnPerSec: 1000,
    });
    assertNear(dynFast.trialCpaNm, 1.836880, 1e-3, "fast dynamic CPA convergence");
    assertNear(dynFast.trialTcpaMin, 15.0, 1e-2, "fast dynamic TCPA convergence");
  });

  // Case 8: Radar Equation SNR Scaling
  runCase("ORACLE-08", "Radar Equation SNR Scaling", () => {
    const base = computeRadarSnrDb({rangeNm: 1, rcsSqm: 100, pulseUs: 0.07});
    const doubleR = computeRadarSnrDb({rangeNm: 2, rcsSqm: 100, pulseUs: 0.07});
    const tenRcs = computeRadarSnrDb({rangeNm: 1, rcsSqm: 1000, pulseUs: 0.07});
    const longPulse = computeRadarSnrDb({rangeNm: 1, rcsSqm: 100, pulseUs: 1.20});
    const pmLoss = computeRadarSnrDb({rangeNm: 1, rcsSqm: 100, pulseUs: 0.07, lossDb: 10});

    assertNear(base, 40.0, 1e-6, "base SNR");
    assertNear(doubleR, 27.9588, 1e-4, "2 NM SNR");
    assertNear(doubleR - base, -40 * Math.log10(2), 1e-6, "2x range delta");
    assertNear(
      computeRadarPowerRatio(
        {rangeNm: 2, rcsSqm: 100, pulseUs: 0.07},
        {rangeNm: 1, rcsSqm: 100, pulseUs: 0.07},
      ),
      1 / 16,
      1e-6,
      "2x range power ratio",
    );
    assertNear(tenRcs, 50.0, 1e-6, "10x RCS SNR");
    assertNear(longPulse, 52.3408, 1e-4, "L pulse SNR");
    assertNear(pmLoss, 30.0, 1e-6, "PM -10 dB loss");
  });

  // Case 9: Antenna Beamwidth Resolution & RPM Sweep Rates
  runCase("ORACLE-09", "Antenna Beamwidth Resolution", () => {
    const r12 = checkTwoTargetAngularResolution("XN12AF", 1.4);
    const r20 = checkTwoTargetAngularResolution("XN20AF", 1.4);
    const r24 = checkTwoTargetAngularResolution("XN24AF", 1.4);
    assertNear(r12.dipRatio, 0.8354, 1e-3, "XN12AF dipRatio@1.4");
    assert.equal(r12.resolvedRayleigh3dB, false);
    assertNear(r20.dipRatio, 0.3317, 1e-3, "XN20AF dipRatio@1.4");
    assert.equal(r20.resolvedRayleigh3dB, true);
    assertNear(r24.dipRatio, 0.0985, 1e-3, "XN24AF dipRatio@1.4");
    assert.equal(r24.resolvedRayleigh3dB, true);
    assert.equal(r24.resolvedFurunoSpec, true);

    assert.equal(checkTwoTargetAngularResolution("XN12AF", 2.2).resolvedRayleigh3dB, true);
    assert.equal(checkTwoTargetAngularResolution("XN20AF", 2.2).resolvedRayleigh3dB, true);
    assert.equal(checkTwoTargetAngularResolution("XN24AF", 2.2).resolvedRayleigh3dB, true);
    assert.equal(computeSweepRateDegPerSec(24), 144);
    assert.equal(computeSweepRateDegPerSec(42), 252);
  });

  // Case 10: Terrain LOS Shadow & Blind Sector Rules
  runCase("ORACLE-10", "Terrain LOS Shadow & Blind Sector", () => {
    const ownship = {lat: 10.5, lon: 106.75};
    const island = buildAdaptedIslandLandmass(null, ownship.lat, ownship.lon);
    const occluded = isPointTerrainShadowed({
      ownship,
      target: {bearingDeg: 45, rangeNm: 3.0},
      landmasses: [island],
    });
    const clear = isPointTerrainShadowed({
      ownship,
      target: {bearingDeg: 135, rangeNm: 3.0},
      landmasses: [island],
    });
    assert.equal(occluded.shadowed, true);
    assertNear(occluded.blockRangeNm, 1.4, 0.05, "island front edge blockRangeNm");
    assert.equal(clear.shadowed, false);

    const wrapSector = {startDeg: 340, endDeg: 20, enabled: true};
    assert.equal(isAzimuthInBlindSector(350, wrapSector), true);
    assert.equal(isAzimuthInBlindSector(0, wrapSector), true);
    assert.equal(isAzimuthInBlindSector(20, wrapSector), true);
    assert.equal(isAzimuthInBlindSector(25, wrapSector), false);

    assert.equal(validateBlindSectors([wrapSector]).valid, true);
    assert.equal(validateBlindSectors([{startDeg: 10, endDeg: 160, enabled: true}]).valid, false);
    assert.equal(
      validateBlindSectors([
        {startDeg: 10, endDeg: 40, enabled: true},
        {startDeg: 80, endDeg: 110, enabled: true},
        {startDeg: 200, endDeg: 230, enabled: true},
      ]).valid,
      false,
    );
  });

  // Case 11: NMEA-0183 *XX Round-Trip (All 5 $RA* Sentences)
  runCase("ORACLE-11", "NMEA-0183 *XX Round-Trip (All 5 $RA*)", () => {
    const vectors = [
      ["$RATTM,01,5.00,053.1,T,10.0,270.0,T,0.71,27.0,N,TARGET01,T,,000000.00,M*1F", "1F"],
      ["$RAOSD,000.0,A,000.0,W,10.0,W,0.0,0.0,N*77", "77"],
      ["$RARSD,0.00,0.0,1.50,045.0,0.00,0.0,3.00,090.0,2.50,060.0,6.0,N,H*6A", "6A"],
      ["$RAALR,000100.00,001,A,V,CPA/TCPA ALARM*61", "61"],
      ["$RATTD,01,01,0,000000000000,0*7B", "7B"],
    ];
    for (const [sentence, expectedHex] of vectors) {
      const parsed = parseAndValidateFar2127Nmea(sentence);
      assert.equal(parsed.valid, true, `Expected valid FAR-2127 NMEA sentence: ${sentence} (${parsed.reason})`);
      assert.equal(parsed.computedChecksum, expectedHex, `Checksum mismatch on ${sentence}`);
      assert.equal(parsed.declaredChecksum, expectedHex);
    }
  });

  // Case 12: NMEA Corruption Rejection
  runCase("ORACLE-12", "NMEA Corruption Rejection", () => {
    const corrupted = [
      "$RATTM,01,5.01,053.1,T,10.0,270.0,T,0.71,27.0,N,TARGET01,T,,000000.00,M*1F",
      "$RATTM,01,5.00,053.1,T,10.0,270.0,T,0.71,27.0,N,TARGET01,T,,000000.00,M*1E",
      "$GPTTM,01,5.00,053.1,T,10.0,270.0,T,0.71,27.0,N,TARGET01,T,,000000.00,M*0E",
      "$RATTM,01,5.00,053.1,T,10.0,270.0,T,0.71,27.0,N,TARGET01,T,,000000.00,M*1f",
      "$RATTM,01,5.00,053.1,T,10.0,270.0,T,0.71,27.0,N,TARGET01,T,,000000.00,M",
    ];
    for (const bad of corrupted) {
      const parsed = parseAndValidateFar2127Nmea(bad);
      assert.equal(parsed.valid, false, `Corrupted NMEA sentence must be rejected: ${bad}`);
    }
  });

  return {
    total: cases.length,
    passed: cases.length,
    failed: 0,
    cases,
  };
}
