/**
 * FURUNO FAR-2127 Marine Radar — Authoritative Public-Reference Specifications,
 * Hardware Contracts, Range/Pulse Matrices, Original Training Palettes,
 * 1280x1024 SXGA Interactive Box Geometry, Picture/Trail/F-Key Tables, and
 * Numbered Main Menu (1-9).
 *
 * Pure deterministic ESM module: zero DOM, zero Node builtins, zero wall-clock
 * timers, zero nondeterministic entropy, 100% JSON-canonical frozen exports.
 * PUBLIC REFERENCE / NOT HARDWARE VALIDATED / TRAINING ONLY.
 */

function deepFreezeInner(value, seen) {
  if (!value || typeof value !== "object") {
    return value;
  }
  if (seen.includes(value)) {
    return value;
  }
  if (!Object.isFrozen(value)) {
    Object.freeze(value);
  }
  const keys = Reflect.ownKeys(value);
  let pushed = false;
  for (let i = 0; i < keys.length; i++) {
    const desc = Object.getOwnPropertyDescriptor(value, keys[i]);
    if (desc && Object.hasOwn(desc, "value") && desc.value && typeof desc.value === "object") {
      if (!pushed) {
        seen.push(value);
        pushed = true;
      }
      deepFreezeInner(desc.value, seen);
    }
  }
  return value;
}

export function deepFreeze(value) {
  return deepFreezeInner(value, []);
}

const cleanZero = v => (Object.is(v, -0) ? 0 : v);
const round2 = v => cleanZero(Math.round(v * 1e2) / 1e2);
const round3 = v => cleanZero(Math.round(v * 1e3) / 1e3);
const round4 = v => cleanZero(Math.round(v * 1e4) / 1e4);

function hexToRgb(hex) {
  const clean = String(hex).replace(/^#/, "");
  const num = Number.parseInt(clean, 16);
  return Object.freeze([(num >> 16) & 255, (num >> 8) & 255, num & 255]);
}

/* ========================================================================== *
 * 1. Device Identity, Hardware Profile & Core Protocol Contract
 * ========================================================================== */

export const FAR2127_ID = "furuno.far2127.rcu014_015";
export const FAR2127_PROFILE_REVISION = "public-reference-v1";
export const FAR2127_NOISE_STREAM = "sensor:far2127:radar-v1";

export const FAR2127_PROFILE = deepFreeze({
  manufacturer: "FURUNO",
  model: "FAR-2127",
  deviceClass: "radar",
  controller: "RCU-014/RCU-015",
  display: "MU-201CR 1280x1024 SXGA",
  transceiver: "RTR-079 25kW X-Band",
  processor: "RPU-013",
  firmwareVersion: null,
  hardwareValidated: false,
  trainingOnly: true,
});

export const FAR2127_RADIATORS = deepFreeze({
  XN12AF: {
    id: "XN12AF",
    lengthFt: 4,
    horizontalBeamwidthDeg: 1.8,
    verticalBeamwidthDeg: 20,
    gainDbi: 28,
    sidelobeDb: -24,
    antGainFactor: 0.92,
  },
  XN20AF: {
    id: "XN20AF",
    lengthFt: 6.5,
    horizontalBeamwidthDeg: 1.23,
    verticalBeamwidthDeg: 20,
    gainDbi: 30,
    sidelobeDb: -28,
    antGainFactor: 1.0,
  },
  XN24AF: {
    id: "XN24AF",
    lengthFt: 8,
    horizontalBeamwidthDeg: 0.95,
    verticalBeamwidthDeg: 20,
    gainDbi: 31,
    sidelobeDb: -28,
    antGainFactor: 1.12,
  },
});

export const FAR2127_HOLD_THRESHOLDS_MS = deepFreeze({
  power: 3000,
  hl_off: 150,
  index_line: 800,
  cancel_trails: 800,
  target_cancel: 1200,
});

export const FAR2127_CONTROLS = deepFreeze([
  // Hold keys (5)
  "power",
  "hl_off",
  "index_line",
  "cancel_trails",
  "target_cancel",
  // Momentary press keys (28)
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
  // Rotary / analog / push knobs & trackball scrollwheel (8)
  "gain",
  "ac_sea",
  "ac_rain",
  "tune",
  "brill",
  "ebl",
  "vrm",
  "tb_wheel",
  // Trackball, keypad & cursor pad (3)
  "trackball",
  "keypad",
  "cursor_pad",
  // Instructor-side analog inputs (5)
  "inst_sea_state",
  "inst_rain_rate",
  "inst_interference",
  "inst_helm",
  "inst_speed",
]);

export const FAR2127_GESTURES = deepFreeze({
  // Hold controls: strictly down / up / cancel (core rejects press on hold keys)
  power: ["down", "up", "cancel"],
  hl_off: ["down", "up", "cancel"],
  index_line: ["down", "up", "cancel"],
  cancel_trails: ["down", "up", "cancel"],
  target_cancel: ["down", "up", "cancel"],
  // Momentary press keys
  stby_tx: ["press"],
  alarm_ack: ["press"],
  range_plus: ["press"],
  range_minus: ["press"],
  ebl_on: ["press"],
  ebl_off: ["press"],
  vrm_on: ["press"],
  vrm_off: ["press"],
  menu: ["press"],
  enter_mark: ["press"],
  acq: ["press"],
  target_data: ["press"],
  ebl_offset: ["press"],
  mode: ["press"],
  off_center: ["press"],
  cu_tm_reset: ["press"],
  vector_time: ["press"],
  vector_mode: ["press"],
  target_list: ["press"],
  brill_cycle: ["press"],
  f1: ["press"],
  f2: ["press"],
  f3: ["press"],
  f4: ["press"],
  tb_left: ["press"],
  tb_right: ["press"],
  tb_wheel_push: ["press"],
  rcu_switch: ["press"],
  // Rotary / analog / push controls
  gain: ["rotate", "analog", "push"],
  ac_sea: ["rotate", "analog", "push"],
  ac_rain: ["rotate", "analog", "push"],
  tune: ["rotate", "analog", "push"],
  brill: ["rotate", "analog", "push"],
  ebl: ["rotate", "analog", "push"],
  vrm: ["rotate", "analog", "push"],
  tb_wheel: ["rotate", "push"],
  // Trackball, keypad, directional pad
  trackball: ["pointer", "touch"],
  keypad: ["keypad"],
  cursor_pad: ["pad"],
  // Instructor-side analog sliders
  inst_sea_state: ["analog"],
  inst_rain_rate: ["analog"],
  inst_interference: ["analog"],
  inst_helm: ["analog"],
  inst_speed: ["analog"],
});

export const FAR2127_FIXTURES = deepFreeze([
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

export const FAR2127_RADAR_SPECS = deepFreeze({
  id: FAR2127_ID,
  revision: FAR2127_PROFILE_REVISION,
  noiseStream: FAR2127_NOISE_STREAM,
  manufacturer: "FURUNO",
  model: "FAR-2127",
  deviceClass: "radar",
  displayUnit: "MU-201CR",
  displayDiagonalInches: 20.1,
  screenWidthPx: 1280,
  screenHeightPx: 1024,
  processorUnit: "RPU-013",
  transceiverUnit: "RTR-079",
  performanceMonitor: "PM-31",
  controllers: ["RCU-014", "RCU-015"],
  defaultController: "RCU-014",
  txPowerKw: 25,
  band: "X-band",
  frequencyMhz: 9410,
  frequencyToleranceMhz: 30,
  radiators: FAR2127_RADIATORS,
  defaultRadiator: "XN20AF",
  rpmOptions: [24, 42],
  defaultRpm: 24,
  warmupAuthenticSec: 180,
  warmupFastSec: 5,
  maxArpaTargets: 100,
  maxArpaRangeNm: 32,
  maxRefTargets: 5,
  arpaStabilizeTicks: 10,
  arpaFastStabilizeTicks: 2,
  maxAisTargets: 1000,
  maxTargetDataSlots: 3,
  maxBlindSectors: 2,
  maxBlindSectorSpanDeg: 135,
  maxGuardZones: 2,
  maxAcqZones: 2,
  maxPiSets: 4,
  piLineCountOptions: [2, 3, 6],
  offCenterMaxFrac: 0.75,
  tmResetEdgeFrac: 0.75,
  zoomFactor: 2,
  minBrilliancePct: 20,
  polarAzimuths: 360,
  polarRangeBins: 200,
  echoLevels: 16,
  defaultRangeNm: 6,
  holdThresholdMs: FAR2127_HOLD_THRESHOLDS_MS,
  unitConversions: { NM: 1, km: 1.852, sm: 1.150779448 },
  sourceClass: "PUBLIC_REFERENCE_TRAINING_SPECS",
});

/* ========================================================================== *
 * 2. Ranges (11 IMO / 18 Non-IMO), Pulse Matrix & Unit Helpers
 * ========================================================================== */

export const FAR2127_RANGE_SETS = deepFreeze(["IMO", "NON_IMO"]);
export const FAR2127_RANGE_UNITS = deepFreeze(["NM", "km", "sm"]);
export const FAR2127_UNIT_CONVERSIONS = FAR2127_RADAR_SPECS.unitConversions;
export const FAR2127_PULSE_ORDER = deepFreeze(["S1", "S2", "M1", "M2", "M3", "L"]);
export const FAR2127_PRESENTATION_MODES = deepFreeze(["HU", "HU_TB", "CU", "NU", "STERN_UP"]);
export const FAR2127_MOTION_MODES = deepFreeze(["RM", "TM"]);
export const FAR2127_SPEED_SOURCES = deepFreeze(["LOG", "BT", "GPS", "REF", "MAN"]);
export const FAR2127_RCU_VARIANTS = deepFreeze(["RCU-014", "RCU-015"]);
export const FAR2127_VECTOR_TIME_PRESETS = deepFreeze([1, 2, 3, 4, 5, 6, 12, 15]);
export const FAR2127_PAST_POSN_INTERVALS = deepFreeze(["OFF", "30s", "1m", "2m", "3m", "6m"]);
export const FAR2127_TARGET_LIST_SORT_KEYS = deepFreeze([
  "CPA", "TCPA", "BCR", "BCT", "RANGE", "SPEED", "NAME",
]);

export const FAR2127_PULSES = deepFreeze({
  S1: {
    id: "S1",
    durationUs: 0.07,
    pulseNm: 0.0057,
    minBins: 0.55,
    prfHz: 3000,
    radialSpreadBins: 0.7,
    snrMultiplier: 0.78,
    gainBoost: 0.9,
    minRangeM: 22,
    unambiguousNm: 26.98,
  },
  S2: {
    id: "S2",
    durationUs: 0.15,
    pulseNm: 0.0121,
    minBins: 0.72,
    prfHz: 3000,
    radialSpreadBins: 1.0,
    snrMultiplier: 0.9,
    gainBoost: 0.96,
    minRangeM: 32,
    unambiguousNm: 26.98,
  },
  M1: {
    id: "M1",
    durationUs: 0.3,
    pulseNm: 0.0243,
    minBins: 0.92,
    prfHz: 1500,
    radialSpreadBins: 1.4,
    snrMultiplier: 1.05,
    gainBoost: 1.0,
    minRangeM: 55,
    unambiguousNm: 53.96,
  },
  M2: {
    id: "M2",
    durationUs: 0.5,
    pulseNm: 0.0405,
    minBins: 1.15,
    prfHz: 1000,
    radialSpreadBins: 1.9,
    snrMultiplier: 1.2,
    gainBoost: 1.06,
    minRangeM: 90,
    unambiguousNm: 80.94,
  },
  M3: {
    id: "M3",
    durationUs: 0.7,
    pulseNm: 0.0567,
    minBins: 1.38,
    prfHz: 1000,
    radialSpreadBins: 2.3,
    snrMultiplier: 1.32,
    gainBoost: 1.12,
    minRangeM: 120,
    unambiguousNm: 80.94,
  },
  L: {
    id: "L",
    durationUs: 1.2,
    pulseNm: 0.0971,
    minBins: 1.8,
    prfHz: 600,
    longRangePrfHz: 500,
    radialSpreadBins: 3.1,
    snrMultiplier: 1.5,
    gainBoost: 1.22,
    minRangeM: 190,
    unambiguousNm: 134.9,
    longRangeUnambiguousNm: 161.87,
  },
});

export const FAR2127_RANGES_NON_IMO = deepFreeze([
  { nm: 0.125, ringNm: 0.025, rings: 5, imo: true,  allowedPulses: ["S1"],             defaultPulse: "S1" },
  { nm: 0.25,  ringNm: 0.05,  rings: 5, imo: true,  allowedPulses: ["S1"],             defaultPulse: "S1" },
  { nm: 0.5,   ringNm: 0.1,   rings: 5, imo: true,  allowedPulses: ["S1", "S2"],       defaultPulse: "S1" },
  { nm: 0.75,  ringNm: 0.25,  rings: 3, imo: true,  allowedPulses: ["S1", "S2", "M1"],       defaultPulse: "S2" },
  { nm: 1,     ringNm: 0.25,  rings: 4, imo: false, allowedPulses: ["S1", "S2", "M1"],       defaultPulse: "S2" },
  { nm: 1.5,   ringNm: 0.25,  rings: 6, imo: true,  allowedPulses: ["S1", "S2", "M1", "M2"], defaultPulse: "M1" },
  { nm: 2,     ringNm: 0.5,   rings: 4, imo: false, allowedPulses: ["S2", "M1", "M2"],       defaultPulse: "M1" },
  { nm: 3,     ringNm: 0.5,   rings: 6, imo: true,  allowedPulses: ["S2", "M1", "M2", "M3"], defaultPulse: "M2" },
  { nm: 4,     ringNm: 1,     rings: 4, imo: false, allowedPulses: ["S2", "M1", "M2", "M3"], defaultPulse: "M2" },
  { nm: 6,     ringNm: 1,     rings: 6, imo: true,  allowedPulses: ["M1", "M2", "M3", "L"],  defaultPulse: "M3" },
  { nm: 8,     ringNm: 2,     rings: 4, imo: false, allowedPulses: ["M1", "M2", "M3", "L"],  defaultPulse: "M3" },
  { nm: 12,    ringNm: 2,     rings: 6, imo: true,  allowedPulses: ["M2", "M3", "L"],        defaultPulse: "M3" },
  { nm: 16,    ringNm: 4,     rings: 4, imo: false, allowedPulses: ["M2", "M3", "L"],        defaultPulse: "L" },
  { nm: 24,    ringNm: 4,     rings: 6, imo: true,  allowedPulses: ["M3", "L"],              defaultPulse: "L" },
  { nm: 32,    ringNm: 8,     rings: 4, imo: false, allowedPulses: ["M3", "L"],              defaultPulse: "L" },
  { nm: 48,    ringNm: 8,     rings: 6, imo: true,  allowedPulses: ["L"],              defaultPulse: "L" },
  { nm: 96,    ringNm: 16,    rings: 6, imo: true,  allowedPulses: ["L"],              defaultPulse: "L" },
  { nm: 120,   ringNm: 20,    rings: 6, imo: false, allowedPulses: ["L"],              defaultPulse: "L" },
]);

export const FAR2127_RANGES_IMO = deepFreeze(
  FAR2127_RANGES_NON_IMO.filter(entry => entry.imo)
);

export function getFar2127Ranges(rangeSet = "IMO") {
  return rangeSet === "NON_IMO" ? FAR2127_RANGES_NON_IMO : FAR2127_RANGES_IMO;
}

export function getFar2127RangeEntry(rangeNm, rangeSet = "NON_IMO") {
  const table = getFar2127Ranges(rangeSet);
  const target = Number.isFinite(rangeNm) ? rangeNm : FAR2127_RADAR_SPECS.defaultRangeNm;
  if (target <= table[0].nm) return table[0];
  if (target >= table[table.length - 1].nm) return table[table.length - 1];
  let best = table[0];
  let bestDiff = Math.abs(best.nm - target);
  for (let i = 0; i < table.length; i++) {
    const entry = table[i];
    if (entry.nm === target) return entry;
    const diff = Math.abs(entry.nm - target);
    if (diff < bestDiff) {
      best = entry;
      bestDiff = diff;
    }
  }
  return best;
}

export function clampFar2127PulseForRange(rangeNm, pulseId) {
  const entry = getFar2127RangeEntry(rangeNm, "NON_IMO");
  const idx = FAR2127_PULSE_ORDER.indexOf(pulseId);
  if (idx < 0) return entry.defaultPulse;
  if (entry.allowedPulses.includes(pulseId)) return pulseId;
  const minAllowedIdx = FAR2127_PULSE_ORDER.indexOf(entry.allowedPulses[0]);
  if (idx < minAllowedIdx) return entry.allowedPulses[0];
  return entry.allowedPulses[entry.allowedPulses.length - 1];
}

export function cycleFar2127PulseForRange(rangeNm, currentPulseId, delta = 1) {
  const entry = getFar2127RangeEntry(rangeNm, "NON_IMO");
  const allowed = entry.allowedPulses;
  if (allowed.length <= 1) return allowed[0];
  const clamped = clampFar2127PulseForRange(entry.nm, currentPulseId);
  const curIdx = allowed.indexOf(clamped);
  const step = Number.isFinite(delta) ? Math.trunc(delta) : 1;
  const nextIdx = (((curIdx + step) % allowed.length) + allowed.length) % allowed.length;
  return allowed[nextIdx];
}

export function convertFar2127NmToUnit(nm, unit = "NM") {
  if (!Number.isFinite(nm) || nm < 0) return null;
  const factor =
    typeof unit === "string" && Object.hasOwn(FAR2127_UNIT_CONVERSIONS, unit)
      ? FAR2127_UNIT_CONVERSIONS[unit]
      : 1;
  const out = nm * factor;
  return Number.isFinite(out) ? cleanZero(out) : null;
}

export function convertFar2127UnitToNm(value, unit = "NM") {
  if (!Number.isFinite(value) || value < 0) return null;
  const factor =
    typeof unit === "string" && Object.hasOwn(FAR2127_UNIT_CONVERSIONS, unit)
      ? FAR2127_UNIT_CONVERSIONS[unit]
      : 1;
  const out = value / factor;
  return Number.isFinite(out) ? cleanZero(out) : null;
}

export function formatFar2127Range(rangeNm, unit = "NM", options = {}) {
  if (!Number.isFinite(rangeNm) || rangeNm < 0) return "--";
  const safeUnit =
    typeof unit === "string" && Object.hasOwn(FAR2127_UNIT_CONVERSIONS, unit)
      ? unit
      : "NM";
  const includeUnit = options?.includeUnit !== false;
  const scaled = convertFar2127NmToUnit(rangeNm, safeUnit);
  if (scaled === null || !Number.isFinite(scaled)) return "--";
  let numStr;
  if (scaled === 0) {
    numStr = "0";
  } else if (scaled < 0.1) {
    numStr = String(cleanZero(Number(scaled.toFixed(3))));
  } else if (scaled < 1) {
    numStr = String(cleanZero(Number(scaled.toFixed(3))));
  } else if (scaled < 10) {
    numStr = String(cleanZero(Number(scaled.toFixed(2))));
  } else if (scaled < 100) {
    numStr = String(cleanZero(Number(scaled.toFixed(1))));
  } else if (scaled < 1e15) {
    numStr = String(cleanZero(Math.round(scaled * 10) / 10));
  } else {
    numStr = String(cleanZero(scaled));
  }
  return includeUnit ? `${numStr} ${safeUnit}` : numStr;
}

export function getFar2127StabilizationMode(speedSource) {
  if (speedSource === "BT" || speedSource === "GPS" || speedSource === "REF") {
    return "GND STAB";
  }
  return "SEA STAB";
}

/* ========================================================================== *
 * 3. Six Original Training Color Palettes & Four 16-Level Echo Color LUTs
 * ========================================================================== */

export const FAR2127_PALETTE_IDS = deepFreeze([
  "DAY-GRY",
  "DAY-BLU",
  "DUSK-GRY",
  "DUSK-BLU",
  "NIGHT-GRY",
  "NIGHT-BLU",
]);

function makePalette(cfg) {
  return deepFreeze({
    id: cfg.id,
    sourceClass: "ORIGINAL_TRAINING_ARTWORK",
    isLightBackground: false,
    timeOfDay: cfg.timeOfDay,
    themeTone: cfg.themeTone,
    luminanceScale: cfg.luminanceScale,
    background: cfg.background,
    backgroundRgb: hexToRgb(cfg.background),
    ppiFill: cfg.ppiFill,
    ppiFillRgb: hexToRgb(cfg.ppiFill),
    panelBg: cfg.panelBg,
    panelBgRgb: hexToRgb(cfg.panelBg),
    panelBgHover: cfg.panelBgHover,
    panelBgActive: cfg.panelBgActive,
    panelBorder: cfg.panelBorder,
    panelBorderRgb: hexToRgb(cfg.panelBorder),
    panelBorderActive: cfg.panelBorderActive,
    textPrimary: cfg.textPrimary,
    textPrimaryRgb: hexToRgb(cfg.textPrimary),
    textSecondary: cfg.textSecondary,
    textSecondaryRgb: hexToRgb(cfg.textSecondary),
    textMuted: cfg.textMuted,
    textAccent: cfg.textAccent,
    textAccentRgb: hexToRgb(cfg.textAccent),
    ringColor: cfg.ringColor,
    ringColorRgb: hexToRgb(cfg.ringColor),
    compassColor: cfg.compassColor,
    compassColorRgb: hexToRgb(cfg.compassColor),
    headingLineColor: cfg.headingLineColor,
    headingLineColorRgb: hexToRgb(cfg.headingLineColor),
    sweepBeamColor: cfg.sweepBeamColor,
    sternLineColor: cfg.sternLineColor,
    ebl1Color: cfg.ebl1Color,
    ebl2Color: cfg.ebl2Color,
    vrm1Color: cfg.vrm1Color,
    vrm2Color: cfg.vrm2Color,
    piLineColor: cfg.piLineColor,
    cursorColor: cfg.cursorColor,
    ttColor: cfg.ttColor,
    aisColor: cfg.aisColor,
    refTargetColor: cfg.refTargetColor,
    trialColor: cfg.trialColor,
    dangerColor: cfg.dangerColor,
    warningColor: cfg.warningColor,
    okColor: cfg.okColor,
    azZoneColor: cfg.azZoneColor,
    guardZoneColor: cfg.guardZoneColor,
    guardZoneAlarmColor: cfg.guardZoneAlarmColor,
    mapColor: cfg.mapColor,
    pmArcColor: cfg.pmArcColor,
    trailColor: cfg.trailColor,
    trailRgb: hexToRgb(cfg.trailColor),
    ownshipTrailColor: cfg.ownshipTrailColor,
    guidanceBg: cfg.guidanceBg,
    guidanceBorder: cfg.guidanceBorder,
    guidanceText: cfg.guidanceText,
    menuBg: cfg.menuBg,
    menuBorder: cfg.menuBorder,
    menuHighlight: cfg.menuHighlight,
    menuHeaderBg: cfg.menuHeaderBg,
    barTrack: cfg.barTrack,
    barFillGain: cfg.barFillGain,
    barFillSea: cfg.barFillSea,
    barFillRain: cfg.barFillRain,
    barFillTune: cfg.barFillTune,
  });
}

export const FAR2127_COLOR_PALETTES = deepFreeze({
  "DAY-GRY": makePalette({
    id: "DAY-GRY",
    timeOfDay: "DAY",
    themeTone: "GRY",
    luminanceScale: 1.0,
    background: "#1b2026",
    ppiFill: "#0d1117",
    panelBg: "#232931",
    panelBgHover: "#2d3540",
    panelBgActive: "#1f4259",
    panelBorder: "#4a5868",
    panelBorderActive: "#5ce6ff",
    textPrimary: "#f0f5fa",
    textSecondary: "#b0c2d4",
    textMuted: "#8ea3b8",
    textAccent: "#5ce6ff",
    ringColor: "#3c4b5c",
    compassColor: "#8ca4bd",
    headingLineColor: "#ffffff",
    sweepBeamColor: "#6bf0ff",
    sternLineColor: "#9eb4cc",
    ebl1Color: "#66e0ff",
    ebl2Color: "#ffb84d",
    vrm1Color: "#66e0ff",
    vrm2Color: "#ffb84d",
    piLineColor: "#c8a8ff",
    cursorColor: "#ffe866",
    ttColor: "#7cff8e",
    aisColor: "#4ce6ff",
    refTargetColor: "#ff9ef5",
    trialColor: "#ffae42",
    dangerColor: "#ff6e6e",
    warningColor: "#ffcc33",
    okColor: "#4ce07a",
    azZoneColor: "#58d4ff",
    guardZoneColor: "#ffc845",
    guardZoneAlarmColor: "#ff3b3b",
    mapColor: "#7ca6cc",
    pmArcColor: "#7aff8c",
    trailColor: "#4da3ff",
    ownshipTrailColor: "#b8dcff",
    guidanceBg: "#1b232c",
    guidanceBorder: "#56708a",
    guidanceText: "#e6f2ff",
    menuBg: "#1a2029",
    menuBorder: "#6482a0",
    menuHighlight: "#265373",
    menuHeaderBg: "#273545",
    barTrack: "#14191f",
    barFillGain: "#4ce07a",
    barFillSea: "#54b8ff",
    barFillRain: "#7dd6ff",
    barFillTune: "#ffd64f",
  }),
  "DAY-BLU": makePalette({
    id: "DAY-BLU",
    timeOfDay: "DAY",
    themeTone: "BLU",
    luminanceScale: 1.0,
    background: "#081c3a",
    ppiFill: "#041026",
    panelBg: "#0d254a",
    panelBgHover: "#143463",
    panelBgActive: "#174b80",
    panelBorder: "#2f5d96",
    panelBorderActive: "#5eeaff",
    textPrimary: "#f2f8ff",
    textSecondary: "#96c4eb",
    textMuted: "#7aa4d0",
    textAccent: "#5eeaff",
    ringColor: "#244f82",
    compassColor: "#6eaee3",
    headingLineColor: "#eef7ff",
    sweepBeamColor: "#72f2ff",
    sternLineColor: "#85b9e8",
    ebl1Color: "#6be8ff",
    ebl2Color: "#ffc259",
    vrm1Color: "#6be8ff",
    vrm2Color: "#ffc259",
    piLineColor: "#d1b3ff",
    cursorColor: "#ffed73",
    ttColor: "#7aff9a",
    aisColor: "#5ceaff",
    refTargetColor: "#ffa6f8",
    trialColor: "#ffb74d",
    dangerColor: "#ff6e6e",
    warningColor: "#ffd242",
    okColor: "#52e883",
    azZoneColor: "#66dcff",
    guardZoneColor: "#ffd052",
    guardZoneAlarmColor: "#ff4040",
    mapColor: "#64a4e0",
    pmArcColor: "#7dff94",
    trailColor: "#54b4ff",
    ownshipTrailColor: "#c2e4ff",
    guidanceBg: "#091d3b",
    guidanceBorder: "#3a70b0",
    guidanceText: "#ebf6ff",
    menuBg: "#091b36",
    menuBorder: "#4582c4",
    menuHighlight: "#184c82",
    menuHeaderBg: "#12325e",
    barTrack: "#051226",
    barFillGain: "#52e883",
    barFillSea: "#54c2ff",
    barFillRain: "#85e0ff",
    barFillTune: "#ffdb5c",
  }),
  "DUSK-GRY": makePalette({
    id: "DUSK-GRY",
    timeOfDay: "DUSK",
    themeTone: "GRY",
    luminanceScale: 0.78,
    background: "#12151a",
    ppiFill: "#080a0e",
    panelBg: "#181c22",
    panelBgHover: "#222830",
    panelBgActive: "#173447",
    panelBorder: "#38424f",
    panelBorderActive: "#4ec4db",
    textPrimary: "#d8e0e8",
    textSecondary: "#9eb0c2",
    textMuted: "#8293a6",
    textAccent: "#4ec4db",
    ringColor: "#2c3540",
    compassColor: "#68798a",
    headingLineColor: "#dde6f0",
    sweepBeamColor: "#54c7db",
    sternLineColor: "#7d8fa1",
    ebl1Color: "#54bed6",
    ebl2Color: "#d99b3d",
    vrm1Color: "#54bed6",
    vrm2Color: "#d99b3d",
    piLineColor: "#a689d9",
    cursorColor: "#d9c552",
    ttColor: "#62cf72",
    aisColor: "#42bfd6",
    refTargetColor: "#d984d1",
    trialColor: "#db9337",
    dangerColor: "#f25c5c",
    warningColor: "#d9ae2b",
    okColor: "#42bf69",
    azZoneColor: "#48b0d4",
    guardZoneColor: "#d9a938",
    guardZoneAlarmColor: "#e03636",
    mapColor: "#6082a1",
    pmArcColor: "#64d673",
    trailColor: "#3d83cc",
    ownshipTrailColor: "#93b3d4",
    guidanceBg: "#13181f",
    guidanceBorder: "#415569",
    guidanceText: "#cedae6",
    menuBg: "#12171d",
    menuBorder: "#4b6278",
    menuHighlight: "#1c3f57",
    menuHeaderBg: "#1d2733",
    barTrack: "#0d1014",
    barFillGain: "#42bf69",
    barFillSea: "#459cd6",
    barFillRain: "#66b5d6",
    barFillTune: "#d9b741",
  }),
  "DUSK-BLU": makePalette({
    id: "DUSK-BLU",
    timeOfDay: "DUSK",
    themeTone: "BLU",
    luminanceScale: 0.78,
    background: "#051226",
    ppiFill: "#030a18",
    panelBg: "#091933",
    panelBgHover: "#0f2447",
    panelBgActive: "#123861",
    panelBorder: "#234570",
    panelBorderActive: "#49c4de",
    textPrimary: "#d4e4f7",
    textSecondary: "#8cb5de",
    textMuted: "#6d94bd",
    textAccent: "#49c4de",
    ringColor: "#1a3a61",
    compassColor: "#5286b8",
    headingLineColor: "#d4e6fa",
    sweepBeamColor: "#56cbe3",
    sternLineColor: "#6c97c2",
    ebl1Color: "#56c6de",
    ebl2Color: "#d9a043",
    vrm1Color: "#56c6de",
    vrm2Color: "#d9a043",
    piLineColor: "#ae93de",
    cursorColor: "#decb5b",
    ttColor: "#62d47e",
    aisColor: "#48c2de",
    refTargetColor: "#de8bd6",
    trialColor: "#de9a3c",
    dangerColor: "#f25c5c",
    warningColor: "#deb433",
    okColor: "#45c770",
    azZoneColor: "#52b8db",
    guardZoneColor: "#deb140",
    guardZoneAlarmColor: "#e33939",
    mapColor: "#4d84bd",
    pmArcColor: "#68db7b",
    trailColor: "#4091d6",
    ownshipTrailColor: "#9bc2e8",
    guidanceBg: "#07152b",
    guidanceBorder: "#2d578a",
    guidanceText: "#c9dff5",
    menuBg: "#061329",
    menuBorder: "#346499",
    menuHighlight: "#133b66",
    menuHeaderBg: "#0d2547",
    barTrack: "#030c1a",
    barFillGain: "#45c770",
    barFillSea: "#45a4de",
    barFillRain: "#6bbfde",
    barFillTune: "#debd47",
  }),
  "NIGHT-GRY": makePalette({
    id: "NIGHT-GRY",
    timeOfDay: "NIGHT",
    themeTone: "GRY",
    luminanceScale: 0.55,
    background: "#060708",
    ppiFill: "#020304",
    panelBg: "#0c0d10",
    panelBgHover: "#171412",
    panelBgActive: "#2b1c12",
    panelBorder: "#3a261c",
    panelBorderActive: "#f2a85a",
    textPrimary: "#d98c4a",
    textSecondary: "#c48044",
    textMuted: "#ae713d",
    textAccent: "#f2a85a",
    ringColor: "#362014",
    compassColor: "#784924",
    headingLineColor: "#e09448",
    sweepBeamColor: "#c97c38",
    sternLineColor: "#8c572b",
    ebl1Color: "#d98e43",
    ebl2Color: "#c76b30",
    vrm1Color: "#d98e43",
    vrm2Color: "#c76b30",
    piLineColor: "#b8734d",
    cursorColor: "#f0b454",
    ttColor: "#c98b38",
    aisColor: "#b87a3d",
    refTargetColor: "#cf6c53",
    trialColor: "#eb9436",
    dangerColor: "#ef5252",
    warningColor: "#d98c26",
    okColor: "#7da842",
    azZoneColor: "#a86832",
    guardZoneColor: "#c97d26",
    guardZoneAlarmColor: "#e02b2b",
    mapColor: "#6e4727",
    pmArcColor: "#9cb548",
    trailColor: "#8c5323",
    ownshipTrailColor: "#b57238",
    guidanceBg: "#0a090a",
    guidanceBorder: "#4d3121",
    guidanceText: "#d98c4a",
    menuBg: "#0a0a0c",
    menuBorder: "#593824",
    menuHighlight: "#332014",
    menuHeaderBg: "#1c130e",
    barTrack: "#050506",
    barFillGain: "#b87d35",
    barFillSea: "#9e6632",
    barFillRain: "#b3743b",
    barFillTune: "#d99b38",
  }),
  "NIGHT-BLU": makePalette({
    id: "NIGHT-BLU",
    timeOfDay: "NIGHT",
    themeTone: "BLU",
    luminanceScale: 0.55,
    background: "#020610",
    ppiFill: "#01030a",
    panelBg: "#050c1d",
    panelBgHover: "#0b1630",
    panelBgActive: "#172747",
    panelBorder: "#1f3352",
    panelBorderActive: "#e8a458",
    textPrimary: "#cc8846",
    textSecondary: "#bd7f48",
    textMuted: "#ad7442",
    textAccent: "#e8a458",
    ringColor: "#172945",
    compassColor: "#4c6b96",
    headingLineColor: "#d69249",
    sweepBeamColor: "#b5783a",
    sternLineColor: "#6b7ea3",
    ebl1Color: "#cc8a47",
    ebl2Color: "#ba6a34",
    vrm1Color: "#cc8a47",
    vrm2Color: "#ba6a34",
    piLineColor: "#a3745b",
    cursorColor: "#e6ab50",
    ttColor: "#bd843a",
    aisColor: "#6991bd",
    refTargetColor: "#c2695b",
    trialColor: "#de8d38",
    dangerColor: "#f05454",
    warningColor: "#d18726",
    okColor: "#6f9e47",
    azZoneColor: "#5378a6",
    guardZoneColor: "#bd7828",
    guardZoneAlarmColor: "#db2c2c",
    mapColor: "#3d5982",
    pmArcColor: "#8fad4b",
    trailColor: "#3b5f94",
    ownshipTrailColor: "#6c8ec2",
    guidanceBg: "#040a17",
    guidanceBorder: "#294166",
    guidanceText: "#cc8846",
    menuBg: "#040914",
    menuBorder: "#304b75",
    menuHighlight: "#172a4a",
    menuHeaderBg: "#0b1730",
    barTrack: "#02050d",
    barFillGain: "#ab7838",
    barFillSea: "#4f77a8",
    barFillRain: "#668cb8",
    barFillTune: "#cf933a",
  }),
});

export const FAR2127_ECHO_COLOR_IDS = deepFreeze(["YELLOW", "GREEN", "WHITE", "MULTI"]);

function makeEchoLut(id, hexList) {
  return deepFreeze({
    id,
    sourceClass: "ORIGINAL_TRAINING_ARTWORK",
    levels: hexList.length,
    hex: hexList,
    rgb: hexList.map(hexToRgb),
  });
}

export const FAR2127_ECHO_COLOR_LUTS = deepFreeze({
  YELLOW: makeEchoLut("YELLOW", [
    "#000000", "#261f04", "#3b3006", "#524309",
    "#6b570c", "#856c0f", "#9e8112", "#b89716",
    "#cfac19", "#e3c01d", "#f0cf24", "#f7dc2e",
    "#fae546", "#fced68", "#fff38c", "#fffab8",
  ]),
  GREEN: makeEchoLut("GREEN", [
    "#000000", "#06210b", "#0b3613", "#114d1c",
    "#176626", "#1e8031", "#26993d", "#2fb34a",
    "#3acc57", "#4ae067", "#5ef078", "#78f78d",
    "#94fc9f", "#b0ffb8", "#ccffd1", "#e6ffea",
  ]),
  WHITE: makeEchoLut("WHITE", [
    "#000000", "#182029", "#24303d", "#324152",
    "#415366", "#52667a", "#647a8f", "#778ea3",
    "#8ba2b8", "#a0b6cc", "#b5cadf", "#c9dcf0",
    "#dae8f7", "#e8f2fc", "#f5faff", "#ffffff",
  ]),
  MULTI: makeEchoLut("MULTI", [
    "#000000", "#0d3b1e", "#15592b", "#1f7a38",
    "#2d9e44", "#47bd46", "#78d43c", "#b5e32d",
    "#e3dc24", "#f7c41d", "#fa9b19", "#f57416",
    "#ed5016", "#e32d1b", "#f01828", "#ff3044",
  ]),
});

export function resolveFar2127EchoColor(echoColorId, level, maxLevel = 15) {
  if (!Number.isFinite(level) || level <= 0) return null;
  const lut =
    typeof echoColorId === "string" && Object.hasOwn(FAR2127_ECHO_COLOR_LUTS, echoColorId)
      ? FAR2127_ECHO_COLOR_LUTS[echoColorId]
      : FAR2127_ECHO_COLOR_LUTS.YELLOW;
  const denom = Number.isFinite(maxLevel) && maxLevel > 0 ? maxLevel : 15;
  const scaled = Math.ceil((level / denom) * (lut.levels - 1));
  const idx = Math.max(1, Math.min(lut.levels - 1, scaled));
  return lut.hex[idx];
}

/* ========================================================================== *
 * 4. Canonical SXGA 1280x1024 Screen Geometry & All 51 Interactive Boxes
 * ========================================================================== */

export const FAR2127_SCREEN_GEOMETRY = deepFreeze({
  width: 1280,
  height: 1024,
  ppiCenterX: 500,
  ppiCenterY: 512,
  ppiRadius: 430,
});

export const FAR2127_SCREEN_BOXES = deepFreeze([
  // Top-Left operational strip (9 boxes)
  { id: "tx_stby",       x: 8,    y: 6,   w: 96,  h: 30,  regionGroup: "top_left",         labelKey: "box.tx_stby",       leftAction: "tx.toggle",              wheelAction: null,                     rightAction: "tx.toggle" },
  { id: "range",         x: 108,  y: 6,   w: 104, h: 30,  regionGroup: "top_left",         labelKey: "box.range",         leftAction: "range.stepUp",           wheelAction: "range.step",             rightAction: "range.stepDown" },
  { id: "rings",         x: 216,  y: 6,   w: 96,  h: 30,  regionGroup: "top_left",         labelKey: "box.rings",         leftAction: "rings.toggle",           wheelAction: "rings.brillStep",        rightAction: "rings.toggle" },
  { id: "pulse",         x: 316,  y: 6,   w: 72,  h: 30,  regionGroup: "top_left",         labelKey: "box.pulse",         leftAction: "pulse.cycle",            wheelAction: "pulse.step",             rightAction: "pulse.resetDefault" },
  { id: "mode",          x: 392,  y: 6,   w: 118, h: 30,  regionGroup: "top_left",         labelKey: "box.mode",          leftAction: "mode.cycle",             wheelAction: "mode.step",              rightAction: "mode.menu" },
  { id: "tm_rm",         x: 514,  y: 6,   w: 68,  h: 30,  regionGroup: "top_left",         labelKey: "box.tm_rm",         leftAction: "motion.toggle",          wheelAction: "motion.toggle",          rightAction: "cuTm.reset" },
  { id: "off_center",    x: 586,  y: 6,   w: 104, h: 30,  regionGroup: "top_left",         labelKey: "box.off_center",    leftAction: "offCenter.toggle",       wheelAction: null,                     rightAction: "offCenter.reset" },
  { id: "zoom",          x: 694,  y: 6,   w: 96,  h: 30,  regionGroup: "top_left",         labelKey: "box.zoom",          leftAction: "zoom.toggle",            wheelAction: null,                     rightAction: "zoom.reset" },
  { id: "cu_tm_reset",   x: 794,  y: 6,   w: 138, h: 30,  regionGroup: "top_left",         labelKey: "box.cu_tm_reset",   leftAction: "cuTm.reset",             wheelAction: null,                     rightAction: "cuTm.reset" },
  // Top DSP strip (6 boxes)
  { id: "tuning",        x: 8,    y: 40,  w: 152, h: 30,  regionGroup: "top_dsp",          labelKey: "box.tuning",        leftAction: "tune.toggleAuto",        wheelAction: "tune.step",              rightAction: "tune.toggleAuto" },
  { id: "gain",          x: 164,  y: 40,  w: 152, h: 30,  regionGroup: "top_dsp",          labelKey: "box.gain",          leftAction: "gain.select",            wheelAction: "gain.step",              rightAction: "gain.resetNominal" },
  { id: "ac_sea",        x: 320,  y: 40,  w: 162, h: 30,  regionGroup: "top_dsp",          labelKey: "box.ac_sea",        leftAction: "acSea.toggleAuto",       wheelAction: "acSea.step",             rightAction: "acSea.toggleAuto" },
  { id: "ac_rain",       x: 486,  y: 40,  w: 162, h: 30,  regionGroup: "top_dsp",          labelKey: "box.ac_rain",       leftAction: "acRain.toggleAuto",      wheelAction: "acRain.step",            rightAction: "acRain.toggleAuto" },
  { id: "picture",       x: 652,  y: 40,  w: 156, h: 30,  regionGroup: "top_dsp",          labelKey: "box.picture",       leftAction: "picture.cycle",          wheelAction: "picture.step",           rightAction: "picture.menu" },
  { id: "hl_off",        x: 812,  y: 40,  w: 120, h: 30,  regionGroup: "top_dsp",          labelKey: "box.hl_off",        leftAction: "hl.temporaryHide",       wheelAction: null,                     rightAction: "hl.toggleSternMark" },
  // Left DSP vertical strip (3 boxes)
  { id: "ir",            x: 8,    y: 78,  w: 136, h: 30,  regionGroup: "left_dsp",         labelKey: "box.ir",            leftAction: "ir.cycle",               wheelAction: "ir.step",                rightAction: "ir.off" },
  { id: "es",            x: 8,    y: 112, w: 136, h: 30,  regionGroup: "left_dsp",         labelKey: "box.es",            leftAction: "es.cycle",               wheelAction: "es.step",                rightAction: "es.off" },
  { id: "eav",           x: 8,    y: 146, w: 136, h: 30,  regionGroup: "left_dsp",         labelKey: "box.eav",           leftAction: "eav.cycle",              wheelAction: "eav.step",               rightAction: "eav.off" },
  // Bottom-Left EBL boxes (2 boxes)
  { id: "ebl1",          x: 8,    y: 882, w: 186, h: 30,  regionGroup: "bottom_left",      labelKey: "box.ebl1",          leftAction: "ebl1.toggle",            wheelAction: "ebl1.step",              rightAction: "ebl1.toggleRef" },
  { id: "ebl2",          x: 8,    y: 916, w: 186, h: 30,  regionGroup: "bottom_left",      labelKey: "box.ebl2",          leftAction: "ebl2.toggle",            wheelAction: "ebl2.step",              rightAction: "ebl2.toggleRef" },
  // Bottom-Right-of-PPI VRM boxes (2 boxes)
  { id: "vrm1",          x: 746,  y: 882, w: 186, h: 30,  regionGroup: "bottom_right_ppi", labelKey: "box.vrm1",          leftAction: "vrm1.toggle",            wheelAction: "vrm1.step",              rightAction: "vrm1.toggleUnit" },
  { id: "vrm2",          x: 746,  y: 916, w: 186, h: 30,  regionGroup: "bottom_right_ppi", labelKey: "box.vrm2",          leftAction: "vrm2.toggle",            wheelAction: "vrm2.step",              rightAction: "vrm2.toggleUnit" },
  // Bottom bar (6 boxes)
  { id: "mark",          x: 8,    y: 958, w: 146, h: 56,  regionGroup: "bottom_bar",       labelKey: "box.mark",          leftAction: "mark.dropAtCursor",      wheelAction: "mark.cycleType",         rightAction: "eblOffset.toggle" },
  { id: "pi",            x: 158,  y: 958, w: 164, h: 56,  regionGroup: "bottom_bar",       labelKey: "box.pi",            leftAction: "pi.toggle",              wheelAction: "pi.stepInterval",        rightAction: "pi.cycleCount" },
  { id: "trail_mode",    x: 326,  y: 958, w: 146, h: 56,  regionGroup: "bottom_bar",       labelKey: "box.trail_mode",    leftAction: "trail.toggleMode",       wheelAction: "trail.toggleMode",       rightAction: "trail.erase" },
  { id: "trail_time",    x: 476,  y: 958, w: 146, h: 56,  regionGroup: "bottom_bar",       labelKey: "box.trail_time",    leftAction: "trail.cycleTime",        wheelAction: "trail.stepTime",         rightAction: "trail.off" },
  { id: "brill",         x: 626,  y: 958, w: 150, h: 56,  regionGroup: "bottom_bar",       labelKey: "box.brill",         leftAction: "brill.cyclePalette",     wheelAction: "brill.step",             rightAction: "brill.menu" },
  { id: "menu",          x: 780,  y: 958, w: 152, h: 56,  regionGroup: "bottom_bar",       labelKey: "box.menu",          leftAction: "menu.toggle",            wheelAction: "menu.scroll",            rightAction: "menu.close" },
  // Right sidebar — Ownship & Navigation data (7 boxes)
  { id: "hdg",           x: 940,  y: 6,   w: 165, h: 36,  regionGroup: "right_nav",        labelKey: "box.hdg",           leftAction: "nav.hdgInfo",            wheelAction: null,                     rightAction: "menu.openNavData" },
  { id: "spd",           x: 1109, y: 6,   w: 165, h: 36,  regionGroup: "right_nav",        labelKey: "box.spd",           leftAction: "spd.cycleSource",        wheelAction: "spd.stepManual",         rightAction: "spd.toggleStab" },
  { id: "cog_sog",       x: 940,  y: 46,  w: 334, h: 30,  regionGroup: "right_nav",        labelKey: "box.cog_sog",       leftAction: "nav.cogSogInfo",         wheelAction: null,                     rightAction: "menu.openNavData" },
  { id: "posn",          x: 940,  y: 80,  w: 334, h: 32,  regionGroup: "right_nav",        labelKey: "box.posn",          leftAction: "nav.posnInfo",           wheelAction: null,                     rightAction: "menu.openNavData" },
  { id: "utc",           x: 940,  y: 116, w: 165, h: 28,  regionGroup: "right_nav",        labelKey: "box.utc",           leftAction: "nav.utcInfo",            wheelAction: null,                     rightAction: "menu.openNavData" },
  { id: "watch",         x: 1109, y: 116, w: 165, h: 28,  regionGroup: "right_nav",        labelKey: "box.watch",         leftAction: "watch.toggle",           wheelAction: "watch.stepInterval",     rightAction: "watch.reset" },
  { id: "nav_data",      x: 940,  y: 148, w: 334, h: 34,  regionGroup: "right_nav",        labelKey: "box.nav_data",      leftAction: "nav.cyclePage",          wheelAction: "nav.cyclePage",          rightAction: "menu.openNavData" },
  // Right sidebar — Cursor readout (1 box)
  { id: "cursor",        x: 940,  y: 186, w: 334, h: 48,  regionGroup: "right_cursor",     labelKey: "box.cursor",        leftAction: "cursor.toggleSize",      wheelAction: "cursor.toggleUnit",      rightAction: "cursor.toggleRef" },
  // Right sidebar — ARPA / AIS / Guard / Trial controls (10 boxes)
  { id: "tt_vector",     x: 940,  y: 238, w: 165, h: 34,  regionGroup: "right_arpa",       labelKey: "box.tt_vector",     leftAction: "tt.toggleVectorMode",    wheelAction: "tt.stepVectorTime",      rightAction: "tt.cycleVectorPreset" },
  { id: "cpa_limit",     x: 1109, y: 238, w: 165, h: 34,  regionGroup: "right_arpa",       labelKey: "box.cpa_limit",     leftAction: "tt.toggleCpaAlarm",      wheelAction: "tt.stepCpaLimit",        rightAction: "tt.stepTcpaLimit" },
  { id: "past_posn",     x: 940,  y: 276, w: 165, h: 34,  regionGroup: "right_arpa",       labelKey: "box.past_posn",     leftAction: "tt.cyclePastPosn",       wheelAction: "tt.stepPastPosn",        rightAction: "tt.togglePastDots" },
  { id: "trial",         x: 1109, y: 276, w: 165, h: 34,  regionGroup: "right_arpa",       labelKey: "box.trial",         leftAction: "trial.cycleMode",        wheelAction: "trial.stepCourse",       rightAction: "trial.off" },
  { id: "az1",           x: 940,  y: 314, w: 165, h: 32,  regionGroup: "right_arpa",       labelKey: "box.az1",           leftAction: "az1.toggle",             wheelAction: "az1.stepOuter",          rightAction: "az1.menu" },
  { id: "az2",           x: 1109, y: 314, w: 165, h: 32,  regionGroup: "right_arpa",       labelKey: "box.az2",           leftAction: "az2.toggle",             wheelAction: "az2.stepOuter",          rightAction: "az2.menu" },
  { id: "guard1",        x: 940,  y: 350, w: 165, h: 32,  regionGroup: "right_arpa",       labelKey: "box.guard1",        leftAction: "guard1.cycleMode",       wheelAction: "guard1.stepOuter",       rightAction: "guard1.menu" },
  { id: "guard2",        x: 1109, y: 350, w: 165, h: 32,  regionGroup: "right_arpa",       labelKey: "box.guard2",        leftAction: "guard2.cycleMode",       wheelAction: "guard2.stepOuter",       rightAction: "guard2.menu" },
  { id: "ais",           x: 940,  y: 386, w: 165, h: 34,  regionGroup: "right_arpa",       labelKey: "box.ais",           leftAction: "ais.cycleDisplay",       wheelAction: "ais.stepFilterRange",    rightAction: "ais.toggleFusion" },
  { id: "target_list",   x: 1109, y: 386, w: 165, h: 34,  regionGroup: "right_arpa",       labelKey: "box.target_list",   leftAction: "targetList.toggle",      wheelAction: "targetList.cycleSort",   rightAction: "targetList.close" },
  // Right sidebar — 3 Multi-Target Data Slots (3 boxes)
  { id: "target_data_1", x: 940,  y: 424, w: 334, h: 126, regionGroup: "right_targets",    labelKey: "box.target_data_1", leftAction: "targetData.selectSlot1", wheelAction: "targetData.scrollSlot1", rightAction: "targetData.clearSlot1" },
  { id: "target_data_2", x: 940,  y: 554, w: 334, h: 126, regionGroup: "right_targets",    labelKey: "box.target_data_2", leftAction: "targetData.selectSlot2", wheelAction: "targetData.scrollSlot2", rightAction: "targetData.clearSlot2" },
  { id: "target_data_3", x: 940,  y: 684, w: 334, h: 126, regionGroup: "right_targets",    labelKey: "box.target_data_3", leftAction: "targetData.selectSlot3", wheelAction: "targetData.scrollSlot3", rightAction: "targetData.clearSlot3" },
  // Right sidebar — Alarm & Trackball Guidance Box (2 boxes)
  { id: "alarm",         x: 940,  y: 814, w: 334, h: 66,  regionGroup: "right_bottom",     labelKey: "box.alarm",         leftAction: "alarm.ack",              wheelAction: "alarm.cycleView",        rightAction: "alarm.menu" },
  { id: "guidance",      x: 940,  y: 884, w: 334, h: 134, regionGroup: "right_bottom",     labelKey: "box.guidance",      leftAction: "guidance.toggleHelp",    wheelAction: null,                     rightAction: "menu.toggle" },
]);

export const FAR2127_SCREEN_BOX_MAP = deepFreeze(
  Object.fromEntries(FAR2127_SCREEN_BOXES.map(box => [box.id, box]))
);

export function hitTestFar2127Screen(x, y) {
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    Math.abs(x) > 1e12 ||
    Math.abs(y) > 1e12
  ) {
    return {
      region: "outside",
      boxId: null,
      ppiDx: 0,
      ppiDy: 0,
      ppiNormR: 0,
      ppiBearingDeg: 0,
    };
  }
  const { width, height, ppiCenterX, ppiCenterY, ppiRadius } = FAR2127_SCREEN_GEOMETRY;
  const rawDx = x - ppiCenterX;
  const rawDy = y - ppiCenterY;
  const dist = Math.hypot(rawDx, rawDy);
  const ppiDx = round3(rawDx);
  const ppiDy = round3(rawDy);
  const ppiNormR = round4(dist / ppiRadius);
  let ppiBearingDeg = 0;
  if (dist > 0) {
    const deg = ((Math.atan2(rawDx, -rawDy) * 180) / Math.PI + 360) % 360;
    const rounded = round2(deg);
    ppiBearingDeg = rounded >= 360 ? 0 : rounded;
  }
  if (
    !Number.isFinite(ppiDx) ||
    !Number.isFinite(ppiDy) ||
    !Number.isFinite(ppiNormR) ||
    !Number.isFinite(ppiBearingDeg)
  ) {
    return {
      region: "outside",
      boxId: null,
      ppiDx: 0,
      ppiDy: 0,
      ppiNormR: 0,
      ppiBearingDeg: 0,
    };
  }

  if (x < 0 || x > width || y < 0 || y > height) {
    return { region: "outside", boxId: null, ppiDx, ppiDy, ppiNormR, ppiBearingDeg };
  }
  if (dist <= ppiRadius) {
    return { region: "ppi", boxId: null, ppiDx, ppiDy, ppiNormR, ppiBearingDeg };
  }
  for (let i = 0; i < FAR2127_SCREEN_BOXES.length; i++) {
    const b = FAR2127_SCREEN_BOXES[i];
    if (x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) {
      return { region: "box", boxId: b.id, ppiDx, ppiDy, ppiNormR, ppiBearingDeg };
    }
  }
  return { region: "outside", boxId: null, ppiDx, ppiDy, ppiNormR, ppiBearingDeg };
}

/* ========================================================================== *
 * 5. PICTURE Presets, F1-F4 Programmable Macros, Trails & Main Menu (1-9)
 * ========================================================================== */

export const FAR2127_PICTURE_PRESETS = deepFreeze([
  { id: "PICTURE 1", labelKey: "picture.PICTURE 1", ir: 2, es: "OFF", eav: "OFF", noiseRej: "OFF", wiper: "OFF", seaAutoBias: 0,  rainAutoBias: 0, gainBias: 0 },
  { id: "PICTURE 2", labelKey: "picture.PICTURE 2", ir: 2, es: 1,     eav: 1,     noiseRej: "OFF", wiper: "OFF", seaAutoBias: 4,  rainAutoBias: 0, gainBias: 2 },
  { id: "PICTURE 3", labelKey: "picture.PICTURE 3", ir: 3, es: 1,     eav: 2,     noiseRej: "ON",  wiper: 1,     seaAutoBias: 10, rainAutoBias: 8, gainBias: -2 },
  { id: "PICTURE 4", labelKey: "picture.PICTURE 4", ir: 2, es: 2,     eav: 1,     noiseRej: "ON",  wiper: "OFF", seaAutoBias: -4, rainAutoBias: 0, gainBias: 6 },
  { id: "NEAR",      labelKey: "picture.NEAR",      ir: 1, es: "OFF", eav: "OFF", noiseRej: "OFF", wiper: "OFF", seaAutoBias: 6,  rainAutoBias: 0, gainBias: -4 },
  { id: "FAR",       labelKey: "picture.FAR",       ir: 2, es: 3,     eav: 2,     noiseRej: "ON",  wiper: "OFF", seaAutoBias: -6, rainAutoBias: 0, gainBias: 8 },
  { id: "NEAR BUOY", labelKey: "picture.NEAR BUOY", ir: 1, es: 1,     eav: 1,     noiseRej: "OFF", wiper: "OFF", seaAutoBias: 4,  rainAutoBias: 2, gainBias: 3 },
  { id: "FAR BUOY",  labelKey: "picture.FAR BUOY",  ir: 2, es: 2,     eav: 2,     noiseRej: "ON",  wiper: "OFF", seaAutoBias: -2, rainAutoBias: 0, gainBias: 7 },
  { id: "ROUGH SEA", labelKey: "picture.ROUGH SEA", ir: 3, es: 1,     eav: 3,     noiseRej: "ON",  wiper: 2,     seaAutoBias: 18, rainAutoBias: 4, gainBias: -5 },
  { id: "SHIP",      labelKey: "picture.SHIP",      ir: 2, es: 2,     eav: 1,     noiseRej: "ON",  wiper: "OFF", seaAutoBias: 2,  rainAutoBias: 0, gainBias: 4 },
  { id: "HARBOR",    labelKey: "picture.HARBOR",    ir: 1, es: "OFF", eav: "OFF", noiseRej: "OFF", wiper: "OFF", seaAutoBias: 8,  rainAutoBias: 4, gainBias: -6 },
  { id: "COAST",     labelKey: "picture.COAST",     ir: 2, es: 1,     eav: 1,     noiseRej: "OFF", wiper: "OFF", seaAutoBias: 2,  rainAutoBias: 0, gainBias: 1 },
  { id: "ICE",       labelKey: "picture.ICE",       ir: 2, es: 2,     eav: 3,     noiseRej: "ON",  wiper: 1,     seaAutoBias: 12, rainAutoBias: 6, gainBias: 6 },
]);

export const FAR2127_PICTURE_PRESET_MAP = deepFreeze(
  Object.fromEntries(FAR2127_PICTURE_PRESETS.map(p => [p.id, p]))
);

export function getFar2127PicturePreset(id) {
  if (typeof id !== "string" || id.length === 0) return null;
  return Object.hasOwn(FAR2127_PICTURE_PRESET_MAP, id)
    ? FAR2127_PICTURE_PRESET_MAP[id]
    : null;
}

export const FAR2127_FKEY_MACROS = deepFreeze([
  "EBL_OFFSET",
  "OFF_CENTER",
  "TRAIL_CYCLE",
  "TRIAL_TOGGLE",
  "MODE_CYCLE",
  "TM_RM_TOGGLE",
  "CU_TM_RESET",
  "ZOOM_TOGGLE",
  "PICTURE_CYCLE",
  "IR_STEP",
  "ES_STEP",
  "EAV_STEP",
  "SART_TOGGLE",
  "PI_TOGGLE",
  "AIS_CYCLE",
  "PALETTE_CYCLE",
  "PM31_TOGGLE",
  "TARGET_LIST",
]);

export const FAR2127_DEFAULT_FKEY_ASSIGNMENTS = deepFreeze({
  f1: "EBL_OFFSET",
  f2: "OFF_CENTER",
  f3: "TRAIL_CYCLE",
  f4: "TRIAL_TOGGLE",
});

export const FAR2127_TRAIL_TIME_PRESETS = deepFreeze([
  { id: "OFF",  durationSec: 0,      continuous: false },
  { id: "15s",  durationSec: 15,     continuous: false },
  { id: "30s",  durationSec: 30,     continuous: false },
  { id: "1m",   durationSec: 60,     continuous: false },
  { id: "3m",   durationSec: 180,    continuous: false },
  { id: "6m",   durationSec: 360,    continuous: false },
  { id: "15m",  durationSec: 900,    continuous: false },
  { id: "30m",  durationSec: 1800,   continuous: false },
  { id: "CONT", durationSec: null,   continuous: true },
  { id: "12H",  durationSec: 43200,  continuous: false },
  { id: "24H",  durationSec: 86400,  continuous: false },
  { id: "48H",  durationSec: 172800, continuous: false },
]);

const TRAIL_TIME_MAP = Object.freeze(
  Object.fromEntries(FAR2127_TRAIL_TIME_PRESETS.map(p => [p.id, p]))
);

export function getFar2127TrailDurationSec(presetId) {
  if (typeof presetId !== "string" || !Object.hasOwn(TRAIL_TIME_MAP, presetId)) {
    return 0;
  }
  return TRAIL_TIME_MAP[presetId].durationSec;
}

const PICTURE_ID_LIST = FAR2127_PICTURE_PRESETS.map(p => p.id);
const TRAIL_ID_LIST = FAR2127_TRAIL_TIME_PRESETS.map(p => p.id);

export const FAR2127_MAIN_MENU_TREE = deepFreeze([
  {
    number: 1,
    id: "echo",
    labelKey: "menu.group.echo",
    items: [
      { index: 1,  key: "picturePreset", labelKey: "menu.item.picturePreset", type: "choice", choices: PICTURE_ID_LIST },
      { index: 2,  key: "ir",            labelKey: "menu.item.ir",            type: "choice", choices: ["OFF", "1", "2", "3"] },
      { index: 3,  key: "es",            labelKey: "menu.item.es",            type: "choice", choices: ["OFF", "1", "2", "3"] },
      { index: 4,  key: "eav",           labelKey: "menu.item.eav",           type: "choice", choices: ["OFF", "1", "2", "3"] },
      { index: 5,  key: "noiseRej",      labelKey: "menu.item.noiseRej",      type: "choice", choices: ["OFF", "ON"] },
      { index: 6,  key: "secondEchoRej", labelKey: "menu.item.secondEchoRej", type: "choice", choices: ["OFF", "ON"] },
      { index: 7,  key: "wiper",         labelKey: "menu.item.wiper",         type: "choice", choices: ["OFF", "1", "2"] },
      { index: 8,  key: "sartMode",      labelKey: "menu.item.sartMode",      type: "choice", choices: ["OFF", "ON"] },
      { index: 9,  key: "pulseLength",   labelKey: "menu.item.pulseLength",   type: "choice", choices: FAR2127_PULSE_ORDER },
      { index: 10, key: "tuneMode",      labelKey: "menu.item.tuneMode",      type: "choice", choices: ["AUTO", "MAN"] },
      { index: 11, key: "seaAutoMode",   labelKey: "menu.item.seaAutoMode",   type: "choice", choices: ["AUTO", "MAN"] },
      { index: 12, key: "rainAutoMode",  labelKey: "menu.item.rainAutoMode",  type: "choice", choices: ["AUTO", "MAN"] },
    ],
  },
  {
    number: 2,
    id: "mark",
    labelKey: "menu.group.mark",
    items: [
      { index: 1,  key: "piActiveSet",      labelKey: "menu.item.piActiveSet",      type: "choice", choices: ["OFF", "PI1", "PI2", "PI3", "PI4"] },
      { index: 2,  key: "piLineCount",      labelKey: "menu.item.piLineCount",      type: "choice", choices: ["2", "3", "6"] },
      { index: 3,  key: "piBearingRef",     labelKey: "menu.item.piBearingRef",     type: "choice", choices: ["T", "R"] },
      { index: 4,  key: "piIntervalNm",     labelKey: "menu.item.piIntervalNm",     type: "number", min: 0.05, max: 24.0, step: 0.05, unit: "NM" },
      { index: 5,  key: "piBearingDeg",     labelKey: "menu.item.piBearingDeg",     type: "number", min: 0, max: 359.5, step: 0.5, unit: "deg", wrap: true },
      { index: 6,  key: "cursorSize",       labelKey: "menu.item.cursorSize",       type: "choice", choices: ["SMALL", "LARGE"] },
      { index: 7,  key: "ownShipMark",      labelKey: "menu.item.ownShipMark",      type: "choice", choices: ["OFF", "MIN", "SCALED"] },
      { index: 8,  key: "sternMark",        labelKey: "menu.item.sternMark",        type: "choice", choices: ["OFF", "ON"] },
      { index: 9,  key: "eblOffsetRef",     labelKey: "menu.item.eblOffsetRef",     type: "choice", choices: ["GND", "SEA"] },
      { index: 10, key: "originMarkMode",   labelKey: "menu.item.originMarkMode",   type: "choice", choices: ["GND", "SEA"] },
      { index: 11, key: "dropMarkAction",   labelKey: "menu.item.dropMarkAction",   type: "action", action: "mark.dropAtCursor" },
      { index: 12, key: "clearMarksAction", labelKey: "menu.item.clearMarksAction", type: "action", action: "mark.clearAll" },
    ],
  },
  {
    number: 3,
    id: "alarm",
    labelKey: "menu.group.alarm",
    items: [
      { index: 1,  key: "guard1Mode",            labelKey: "menu.item.guard1Mode",            type: "choice", choices: ["OFF", "IN", "OUT"] },
      { index: 2,  key: "guard1InnerNm",         labelKey: "menu.item.guard1InnerNm",         type: "number", min: 0.1, max: 48.0, step: 0.1, unit: "NM" },
      { index: 3,  key: "guard1OuterNm",         labelKey: "menu.item.guard1OuterNm",         type: "number", min: 0.2, max: 64.0, step: 0.1, unit: "NM" },
      { index: 4,  key: "guard1StartBrg",        labelKey: "menu.item.guard1StartBrg",        type: "number", min: 0, max: 359, step: 1, unit: "deg", wrap: true },
      { index: 5,  key: "guard1EndBrg",          labelKey: "menu.item.guard1EndBrg",          type: "number", min: 0, max: 359, step: 1, unit: "deg", wrap: true },
      { index: 6,  key: "guard1Level",           labelKey: "menu.item.guard1Level",           type: "choice", choices: ["1", "2", "3", "4"] },
      { index: 7,  key: "guard2Mode",            labelKey: "menu.item.guard2Mode",            type: "choice", choices: ["OFF", "IN", "OUT"] },
      { index: 8,  key: "guard2InnerNm",         labelKey: "menu.item.guard2InnerNm",         type: "number", min: 0.1, max: 48.0, step: 0.1, unit: "NM" },
      { index: 9,  key: "guard2OuterNm",         labelKey: "menu.item.guard2OuterNm",         type: "number", min: 0.2, max: 64.0, step: 0.1, unit: "NM" },
      { index: 10, key: "guard2Level",           labelKey: "menu.item.guard2Level",           type: "choice", choices: ["1", "2", "3", "4"] },
      { index: 11, key: "watchAlarmIntervalMin", labelKey: "menu.item.watchAlarmIntervalMin", type: "choice", choices: ["OFF", "6m", "10m", "12m", "15m", "20m"] },
      { index: 12, key: "anchorWatchMode",       labelKey: "menu.item.anchorWatchMode",       type: "choice", choices: ["OFF", "ON"] },
      { index: 13, key: "anchorWatchRadiusNm",   labelKey: "menu.item.anchorWatchRadiusNm",   type: "number", min: 0.05, max: 5.0, step: 0.05, unit: "NM" },
      { index: 14, key: "alarmAudioLevel",       labelKey: "menu.item.alarmAudioLevel",       type: "choice", choices: ["OFF", "LOW", "MID", "HIGH"] },
    ],
  },
  {
    number: 4,
    id: "tt_ais",
    labelKey: "menu.group.tt_ais",
    items: [
      { index: 1,  key: "vectorMode",       labelKey: "menu.item.vectorMode",       type: "choice", choices: ["TRUE", "REL"] },
      { index: 2,  key: "vectorTimeMin",    labelKey: "menu.item.vectorTimeMin",    type: "number", min: 1, max: 60, step: 1, unit: "min" },
      { index: 3,  key: "cpaAlarmOn",       labelKey: "menu.item.cpaAlarmOn",       type: "choice", choices: ["OFF", "ON"] },
      { index: 4,  key: "cpaLimitNm",       labelKey: "menu.item.cpaLimitNm",       type: "number", min: 0.1, max: 20.0, step: 0.1, unit: "NM" },
      { index: 5,  key: "tcpaLimitMin",     labelKey: "menu.item.tcpaLimitMin",     type: "number", min: 1, max: 99, step: 1, unit: "min" },
      { index: 6,  key: "pastPosnInterval", labelKey: "menu.item.pastPosnInterval", type: "choice", choices: FAR2127_PAST_POSN_INTERVALS },
      { index: 7,  key: "pastPosnPoints",   labelKey: "menu.item.pastPosnPoints",   type: "choice", choices: ["5", "10"] },
      { index: 8,  key: "az1Active",        labelKey: "menu.item.az1Active",        type: "choice", choices: ["OFF", "ON"] },
      { index: 9,  key: "az2Active",        labelKey: "menu.item.az2Active",        type: "choice", choices: ["OFF", "ON"] },
      { index: 10, key: "trialMode",        labelKey: "menu.item.trialMode",        type: "choice", choices: ["OFF", "STATIC", "DYNAMIC"] },
      { index: 11, key: "trialCourseDeg",   labelKey: "menu.item.trialCourseDeg",   type: "number", min: 0, max: 359, step: 1, unit: "deg", wrap: true },
      { index: 12, key: "trialSpeedKn",     labelKey: "menu.item.trialSpeedKn",     type: "number", min: 0, max: 40, step: 0.5, unit: "kn" },
      { index: 13, key: "trialDelayMin",    labelKey: "menu.item.trialDelayMin",    type: "number", min: 0, max: 30, step: 1, unit: "min" },
      { index: 14, key: "aisDisplayMode",   labelKey: "menu.item.aisDisplayMode",   type: "choice", choices: ["OFF", "ALL", "FILT", "ACT_ONLY"] },
      { index: 15, key: "aisFilterRangeNm", labelKey: "menu.item.aisFilterRangeNm", type: "number", min: 1, max: 96, step: 1, unit: "NM" },
      { index: 16, key: "aisCpaAlarmOn",    labelKey: "menu.item.aisCpaAlarmOn",    type: "choice", choices: ["OFF", "ON"] },
      { index: 17, key: "fusionEnabled",    labelKey: "menu.item.fusionEnabled",    type: "choice", choices: ["OFF", "ON"] },
      { index: 18, key: "fusionPriority",   labelKey: "menu.item.fusionPriority",   type: "choice", choices: ["TT", "AIS"] },
      { index: 19, key: "targetListSort",   labelKey: "menu.item.targetListSort",   type: "choice", choices: FAR2127_TARGET_LIST_SORT_KEYS },
    ],
  },
  {
    number: 5,
    id: "plotter",
    labelKey: "menu.group.plotter",
    items: [
      { index: 1, key: "trailMode",        labelKey: "menu.item.trailMode",        type: "choice", choices: ["REL", "TRUE"] },
      { index: 2, key: "trailTime",        labelKey: "menu.item.trailTime",        type: "choice", choices: TRAIL_ID_LIST },
      { index: 3, key: "trailNarrow",      labelKey: "menu.item.trailNarrow",      type: "choice", choices: ["OFF", "NARROW1", "NARROW2"] },
      { index: 4, key: "osTrail",          labelKey: "menu.item.osTrail",          type: "choice", choices: ["OFF", "1", "2"] },
      { index: 5, key: "radarMapDisplay",  labelKey: "menu.item.radarMapDisplay",  type: "choice", choices: ["OFF", "ON"] },
      { index: 6, key: "navLinesDisplay",  labelKey: "menu.item.navLinesDisplay",  type: "choice", choices: ["OFF", "ON"] },
      { index: 7, key: "waypointsDisplay", labelKey: "menu.item.waypointsDisplay", type: "choice", choices: ["OFF", "ON"] },
      { index: 8, key: "eraseTrailsAction",labelKey: "menu.item.eraseTrailsAction",type: "action", action: "trail.erase" },
    ],
  },
  {
    number: 6,
    id: "nav_data",
    labelKey: "menu.group.nav_data",
    items: [
      { index: 1, key: "presentationMode", labelKey: "menu.item.presentationMode", type: "choice", choices: FAR2127_PRESENTATION_MODES },
      { index: 2, key: "motionMode",       labelKey: "menu.item.motionMode",       type: "choice", choices: FAR2127_MOTION_MODES },
      { index: 3, key: "speedSource",      labelKey: "menu.item.speedSource",      type: "choice", choices: FAR2127_SPEED_SOURCES },
      { index: 4, key: "manualSpeedKn",    labelKey: "menu.item.manualSpeedKn",    type: "number", min: 0, max: 99.9, step: 0.5, unit: "kn" },
      { index: 5, key: "setDeg",           labelKey: "menu.item.setDeg",           type: "number", min: 0, max: 359, step: 1, unit: "deg", wrap: true },
      { index: 6, key: "driftKn",          labelKey: "menu.item.driftKn",          type: "number", min: 0, max: 9.9, step: 0.1, unit: "kn" },
      { index: 7, key: "rangeSet",         labelKey: "menu.item.rangeSet",         type: "choice", choices: FAR2127_RANGE_SETS },
      { index: 8, key: "rangeUnit",        labelKey: "menu.item.rangeUnit",        type: "choice", choices: FAR2127_RANGE_UNITS },
      { index: 9, key: "ringsOn",          labelKey: "menu.item.ringsOn",          type: "choice", choices: ["OFF", "ON"] },
    ],
  },
  {
    number: 7,
    id: "fkey_customize",
    labelKey: "menu.group.fkey_customize",
    items: [
      { index: 1,  key: "f1Macro",        labelKey: "menu.item.f1Macro",        type: "choice", choices: FAR2127_FKEY_MACROS },
      { index: 2,  key: "f2Macro",        labelKey: "menu.item.f2Macro",        type: "choice", choices: FAR2127_FKEY_MACROS },
      { index: 3,  key: "f3Macro",        labelKey: "menu.item.f3Macro",        type: "choice", choices: FAR2127_FKEY_MACROS },
      { index: 4,  key: "f4Macro",        labelKey: "menu.item.f4Macro",        type: "choice", choices: FAR2127_FKEY_MACROS },
      { index: 5,  key: "rcuVariant",     labelKey: "menu.item.rcuVariant",     type: "choice", choices: FAR2127_RCU_VARIANTS },
      { index: 6,  key: "language",       labelKey: "menu.item.language",       type: "choice", choices: ["en", "vi"] },
      { index: 7,  key: "radiatorType",   labelKey: "menu.item.radiatorType",   type: "choice", choices: ["XN12AF", "XN20AF", "XN24AF"] },
      { index: 8,  key: "antennaRpm",     labelKey: "menu.item.antennaRpm",     type: "choice", choices: ["24", "42"] },
      { index: 9,  key: "blindSector1On", labelKey: "menu.item.blindSector1On", type: "choice", choices: ["OFF", "ON"] },
      { index: 10, key: "blindSector2On", labelKey: "menu.item.blindSector2On", type: "choice", choices: ["OFF", "ON"] },
    ],
  },
  {
    number: 8,
    id: "brill_display",
    labelKey: "menu.group.brill_display",
    items: [
      { index: 1, key: "colorPalette",   labelKey: "menu.item.colorPalette",   type: "choice", choices: FAR2127_PALETTE_IDS },
      { index: 2, key: "echoColor",      labelKey: "menu.item.echoColor",      type: "choice", choices: FAR2127_ECHO_COLOR_IDS },
      { index: 3, key: "screenBrillPct", labelKey: "menu.item.screenBrillPct", type: "number", min: 20, max: 100, step: 5, unit: "%" },
      { index: 4, key: "panelDimmerPct", labelKey: "menu.item.panelDimmerPct", type: "number", min: 0, max: 100, step: 5, unit: "%" },
      { index: 5, key: "ringsBrillPct",  labelKey: "menu.item.ringsBrillPct",  type: "number", min: 0, max: 100, step: 5, unit: "%" },
      { index: 6, key: "hlBrillPct",     labelKey: "menu.item.hlBrillPct",     type: "number", min: 20, max: 100, step: 5, unit: "%" },
      { index: 7, key: "marksBrillPct",  labelKey: "menu.item.marksBrillPct",  type: "number", min: 20, max: 100, step: 5, unit: "%" },
    ],
  },
  {
    number: 9,
    id: "test_initialize",
    labelKey: "menu.group.test_initialize",
    items: [
      { index: 1, key: "pm31Mode",           labelKey: "menu.item.pm31Mode",           type: "choice", choices: ["OFF", "ON"] },
      { index: 2, key: "selfTestAction",     labelKey: "menu.item.selfTestAction",     type: "action", action: "test.selfTest" },
      { index: 3, key: "panelTestAction",    labelKey: "menu.item.panelTestAction",    type: "action", action: "test.panelTest" },
      { index: 4, key: "lcdTestAction",      labelKey: "menu.item.lcdTestAction",      type: "action", action: "test.lcdTest" },
      { index: 5, key: "onTimeHours",        labelKey: "menu.item.onTimeHours",        type: "readonly", unit: "h" },
      { index: 6, key: "txTimeHours",        labelKey: "menu.item.txTimeHours",        type: "readonly", unit: "h" },
      { index: 7, key: "factoryResetAction", labelKey: "menu.item.factoryResetAction", type: "action", action: "system.factoryReset" },
    ],
  },
]);
