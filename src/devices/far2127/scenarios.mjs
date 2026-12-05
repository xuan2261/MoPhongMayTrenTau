/**
 * FURUNO FAR-2127 Marine Radar — Four Deterministic 2D Maritime Training
 * Scenarios, Core Bridge-Sync Wrapper, Fail-Closed Custom Scenario Builder,
 * and Deterministic Stress Target Generators (105+ TT / 1000+ AIS).
 *
 * Pure deterministic ESM module: zero DOM, zero Node builtins, zero wall-clock
 * timers, zero nondeterministic entropy, 100% JSON-canonical frozen exports.
 * PUBLIC REFERENCE / NOT HARDWARE VALIDATED / TRAINING ONLY.
 */
import {
  DEFAULT_BRIDGE_WORLD_SCENARIO,
  computeTargetEncounter,
} from "../../core/maritime-world.mjs";
import { fingerprint } from "../../core/protocol.mjs";
import { streamSeed, noise01 } from "../../core/scenario.mjs";
import { deepFreeze } from "./spec.mjs";

const DEG_TO_RAD = Math.PI / 180;

const cleanZero = v => (Object.is(v, -0) ? 0 : v);
const round3 = v => cleanZero(Math.round(v * 1e3) / 1e3);
const round6 = v => cleanZero(Math.round(v * 1e6) / 1e6);

function normalizeDeg360(deg) {
  const mod = deg % 360;
  const norm = mod < 0 ? mod + 360 : mod;
  return cleanZero(norm >= 360 ? 0 : norm);
}

function roundDeg360(deg) {
  const r = round3(normalizeDeg360(deg));
  return r >= 360 ? 0 : cleanZero(r);
}

function clampLat(lat) {
  return Math.max(-85, Math.min(85, lat));
}

function wrapLon180(lon) {
  if (lon >= -180 && lon <= 180) return cleanZero(lon);
  return cleanZero(((((lon + 180) % 360) + 360) % 360) - 180);
}

function offsetLatLon(originLat, originLon, bearingDeg, rangeNm) {
  const brgRad = normalizeDeg360(bearingDeg) * DEG_TO_RAD;
  const lat = round6(clampLat(originLat + (rangeNm * Math.cos(brgRad)) / 60));
  const cosLat = Math.max(0.1, Math.cos(((originLat + lat) * 0.5) * DEG_TO_RAD));
  const lon = round6(wrapLon180(originLon + (rangeNm * Math.sin(brgRad)) / (60 * cosLat)));
  return { lat, lon };
}

function makeAllowDict(keys) {
  const dict = Object.create(null);
  for (let i = 0; i < keys.length; i++) {
    dict[keys[i]] = true;
  }
  return Object.freeze(dict);
}

function assertSafePlainObject(obj, allowDict, label) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new TypeError(`invalid ${label} object`);
  }
  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError(`non-plain ${label} object`);
  }
  const keys = Reflect.ownKeys(obj);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (typeof key === "symbol") {
      throw new TypeError(`symbol key forbidden in ${label}`);
    }
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      throw new TypeError(`reserved key forbidden in ${label}: ${key}`);
    }
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc || !desc.enumerable || !Object.hasOwn(desc, "value")) {
      throw new TypeError(`non-enumerable or accessor property forbidden in ${label}: ${key}`);
    }
    if (allowDict && !Object.hasOwn(allowDict, key)) {
      throw new TypeError(`unknown key in ${label}: ${key}`);
    }
  }
}

function requireFiniteInRange(value, min, max, name) {
  if (typeof value !== "number") {
    throw new TypeError(`${name} must be a number`);
  }
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new RangeError(`${name} must be finite within ${min}..${max}`);
  }
  return value;
}

function requireSafeString(value, maxLen, name) {
  if (typeof value !== "string" || value.length > maxLen) {
    throw new TypeError(`${name} must be a string (<= ${maxLen} chars)`);
  }
  return value;
}

function finiteOr(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function isReservedKey(key) {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

function assertNoReservedKeysDeep(value, seen = []) {
  if (!value || typeof value !== "object") return;
  if (
    Object.hasOwn(value, "__proto__") ||
    Object.hasOwn(value, "constructor") ||
    Object.hasOwn(value, "prototype")
  ) {
    throw new TypeError("reserved key forbidden in base scenario");
  }
  if (seen.includes(value)) return;
  let pushed = false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const child = value[i];
      if (child && typeof child === "object") {
        if (!pushed) {
          seen.push(value);
          pushed = true;
        }
        assertNoReservedKeysDeep(child, seen);
      }
    }
    return;
  }
  const keys = Reflect.ownKeys(value);
  for (let i = 0; i < keys.length; i++) {
    const desc = Object.getOwnPropertyDescriptor(value, keys[i]);
    if (desc && Object.hasOwn(desc, "value") && desc.value && typeof desc.value === "object") {
      if (!pushed) {
        seen.push(value);
        pushed = true;
      }
      assertNoReservedKeysDeep(desc.value, seen);
    }
  }
}

function containsNegativeZero(value, seen = []) {
  if (typeof value === "number") return Object.is(value, -0);
  if (!value || typeof value !== "object") return false;
  if (seen.includes(value)) return false;
  let pushed = false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const child = value[i];
      if (typeof child === "number") {
        if (Object.is(child, -0)) return true;
      } else if (child && typeof child === "object") {
        if (!pushed) {
          seen.push(value);
          pushed = true;
        }
        if (containsNegativeZero(child, seen)) return true;
      }
    }
    return false;
  }
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    const desc = Object.getOwnPropertyDescriptor(value, keys[i]);
    if (!desc || !Object.hasOwn(desc, "value")) continue;
    const child = desc.value;
    if (typeof child === "number") {
      if (Object.is(child, -0)) return true;
    } else if (child && typeof child === "object") {
      if (!pushed) {
        seen.push(value);
        pushed = true;
      }
      if (containsNegativeZero(child, seen)) return true;
    }
  }
  return false;
}

function isDeeplyFrozen(value, seen = []) {
  if (!value || typeof value !== "object") return true;
  if (!Object.isFrozen(value)) return false;
  if (seen.includes(value)) return true;
  const keys = Reflect.ownKeys(value);
  let pushed = false;
  for (let i = 0; i < keys.length; i++) {
    const desc = Object.getOwnPropertyDescriptor(value, keys[i]);
    if (desc && Object.hasOwn(desc, "value") && desc.value && typeof desc.value === "object") {
      if (!pushed) {
        seen.push(value);
        pushed = true;
      }
      if (!isDeeplyFrozen(desc.value, seen)) return false;
    }
  }
  return true;
}

function cloneIfNotDeeplyFrozen(value, seen = []) {
  if (!value || typeof value !== "object") return value;
  if (
    Object.hasOwn(value, "__proto__") ||
    Object.hasOwn(value, "constructor") ||
    Object.hasOwn(value, "prototype")
  ) {
    throw new TypeError("reserved key forbidden in base scenario");
  }
  if (isDeeplyFrozen(value)) return value;
  if (seen.includes(value)) {
    throw new TypeError("cyclic reference in base scenario");
  }
  seen.push(value);
  let out;
  if (Array.isArray(value)) {
    out = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      out[i] = cloneIfNotDeeplyFrozen(value[i], seen);
    }
  } else {
    out = {};
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (isReservedKey(k)) {
        throw new TypeError("reserved key forbidden in base scenario");
      }
      out[k] = cloneIfNotDeeplyFrozen(value[k], seen);
    }
  }
  seen.pop();
  return out;
}

/* ========================================================================== *
 * Scenario 1: Coastal Fairway & TSS (EBL Offset & Parallel Index Training)
 * ========================================================================== */

export const FAR2127_COASTAL_FAIRWAY_SCENARIO = deepFreeze({
  id: "far2127-coastal-fairway",
  version: 1,
  seed: 21271,
  label: "Luồng hàng hải ven biển & Phân luồng TSS — Huấn luyện EBL Offset & PI",
  bottomDepthM: 26.0,
  bottomVariationM: 2.5,
  fish: [],
  syntheticOwnship: {
    lat: 10.35,
    lon: 107.0,
    speedKn: 12.0,
    courseDeg: 90.0,
    temperatureC: 27.5,
  },
  bottomClassification: {
    sourceClass: "SYNTHETIC_FIXTURE",
    classes: { Mud: 0.3, Sand: 0.5, Gravel: 0.15, Rock: 0.05 },
  },
  ownship: {
    mmsi: "574002127",
    name: "MV FAR EAST 27",
    callSign: "3WFE7",
    lat: 10.35,
    lon: 107.0,
    sogKn: 12.0,
    stwKn: 11.8,
    cogDeg: 90.0,
    hdgDeg: 90.0,
    rotDegPerMin: 0.0,
    rudderDeg: 0.0,
    waterTempC: 27.5,
    draftM: 6.2,
  },
  traffic: [
    {
      mmsi: "574011001",
      name: "EAST SEA CARRIER",
      callSign: "3WESC",
      navStatus: 0,
      shipType: 70,
      lat: 10.368333,
      lon: 107.088103,
      sogKn: 15.0,
      cogDeg: 270.0,
      hdgDeg: 270.0,
      rotDegPerMin: 0.0,
      lengthM: 182,
      beamM: 28,
      rcsSqm: 2600,
      aisEnabled: true,
      radarVisible: true,
      aisClass: "A",
      destination: "VUNG TAU",
      draughtM: 9.4,
      imo: "9421001",
    },
    {
      mmsi: "574011002",
      name: "ORIENTAL STAR",
      callSign: "3WORS",
      navStatus: 0,
      shipType: 71,
      lat: 10.319678,
      lon: 107.072051,
      sogKn: 12.0,
      cogDeg: 325.0,
      hdgDeg: 324.0,
      rotDegPerMin: 0.0,
      lengthM: 165,
      beamM: 25,
      rcsSqm: 2100,
      aisEnabled: true,
      radarVisible: true,
      aisClass: "A",
      destination: "CAI MEP",
      draughtM: 8.8,
      imo: "9421002",
    },
    {
      mmsi: "574011003",
      name: "FISHING JUNK 12",
      callSign: "",
      navStatus: 7,
      shipType: 30,
      lat: 10.33,
      lon: 107.042355,
      sogKn: 5.5,
      cogDeg: 350.0,
      hdgDeg: 348.0,
      rotDegPerMin: 0.0,
      lengthM: 22,
      beamM: 6,
      rcsSqm: 58,
      aisEnabled: false,
      radarVisible: true,
      aisClass: null,
      destination: "",
      draughtM: 2.2,
      imo: null,
    },
    {
      mmsi: "574011004",
      name: "COASTAL LAUNCH 04",
      callSign: "",
      navStatus: 0,
      shipType: 37,
      lat: 10.3675,
      lon: 107.027109,
      sogKn: 8.0,
      cogDeg: 115.0,
      hdgDeg: 114.0,
      rotDegPerMin: 0.0,
      lengthM: 16,
      beamM: 4.5,
      rcsSqm: 34,
      aisEnabled: false,
      radarVisible: true,
      aisClass: null,
      destination: "",
      draughtM: 1.6,
      imo: null,
    },
    {
      mmsi: "574011005",
      name: "MEKONG BARGE 08",
      callSign: "3WMB8",
      navStatus: 0,
      shipType: 70,
      lat: 10.345833,
      lon: 107.040661,
      sogKn: 7.0,
      cogDeg: 90.0,
      hdgDeg: 89.0,
      rotDegPerMin: 0.0,
      lengthM: 92,
      beamM: 16,
      rcsSqm: 920,
      aisEnabled: true,
      radarVisible: true,
      aisClass: "A",
      destination: "PHAN THIET",
      draughtM: 4.6,
      imo: "9421005",
    },
    {
      mmsi: "574011006",
      name: "CON DAO EXPRESS",
      callSign: "3WCDE",
      navStatus: 0,
      shipType: 40,
      lat: 10.315,
      lon: 106.939011,
      sogKn: 21.0,
      cogDeg: 68.0,
      hdgDeg: 67.0,
      rotDegPerMin: 0.0,
      lengthM: 58,
      beamM: 12,
      rcsSqm: 440,
      aisEnabled: true,
      radarVisible: true,
      aisClass: "A",
      destination: "CON DAO",
      draughtM: 2.8,
      imo: "9421006",
    },
    {
      mmsi: "574011007",
      name: "VUNG TAU TANKER",
      callSign: "3WVTT",
      navStatus: 1,
      shipType: 80,
      lat: 10.3825,
      lon: 106.984751,
      sogKn: 0.0,
      cogDeg: 0.0,
      hdgDeg: 135.0,
      rotDegPerMin: 0.0,
      lengthM: 148,
      beamM: 24,
      rcsSqm: 1550,
      aisEnabled: true,
      radarVisible: true,
      aisClass: "A",
      destination: "VUNG TAU ANCH",
      draughtM: 8.2,
      imo: "9421007",
    },
  ],
  landmasses: [
    {
      id: "coast-north-headland",
      name: "Mũi Nghinh Phong (PI Headland)",
      kind: "headland",
      elevationM: 95,
      reflectivity: 0.98,
      headlandTip: { lat: 10.38, lon: 107.050829 },
      polygon: [
        { lat: 10.403333, lon: 106.872922 },
        { lat: 10.395, lon: 106.932226 },
        { lat: 10.393333, lon: 106.983056 },
        { lat: 10.390833, lon: 107.023721 },
        { lat: 10.385833, lon: 107.042358 },
        { lat: 10.38, lon: 107.050829 },
        { lat: 10.3875, lon: 107.057607 },
        { lat: 10.395833, lon: 107.088107 },
        { lat: 10.401667, lon: 107.144022 },
        { lat: 10.436667, lon: 107.14403 },
        { lat: 10.436667, lon: 106.872915 },
      ],
    },
    {
      id: "island-hon-mieu",
      name: "Hòn Miễu",
      kind: "island",
      elevationM: 52,
      reflectivity: 0.95,
      polygon: [
        { lat: 10.385, lon: 106.945781 },
        { lat: 10.383333, lon: 106.957642 },
        { lat: 10.389167, lon: 106.962725 },
        { lat: 10.395833, lon: 106.958488 },
        { lat: 10.395, lon: 106.947475 },
        { lat: 10.39, lon: 106.942392 },
      ],
    },
    {
      id: "shoal-cape-se",
      name: "Đảo Cạn Đông Nam",
      kind: "island",
      elevationM: 38,
      reflectivity: 0.94,
      polygon: [
        { lat: 10.285, lon: 107.103338 },
        { lat: 10.288333, lon: 107.115197 },
        { lat: 10.281667, lon: 107.12536 },
        { lat: 10.271667, lon: 107.120276 },
        { lat: 10.273333, lon: 107.106724 },
        { lat: 10.28, lon: 107.099949 },
      ],
    },
  ],
  buoys: [
    { id: "buoy-fw-0", name: "FAIRWAY ZERO", buoyType: "safe-water", lat: 10.35, lon: 107.025414, rcsSqm: 26 },
    { id: "buoy-fw-port-1", name: "FW PORT 1", buoyType: "port", lat: 10.36, lon: 107.047439, rcsSqm: 24 },
    { id: "buoy-fw-stbd-2", name: "FW STBD 2", buoyType: "starboard", lat: 10.34, lon: 107.047438, rcsSqm: 24 },
    { id: "buoy-headland-card", name: "HEADLAND S CARD", buoyType: "south-cardinal", lat: 10.374167, lon: 107.050829, rcsSqm: 28, isReferenceCandidate: true },
    { id: "buoy-fw-turn", name: "FW TURN", buoyType: "safe-water", lat: 10.35, lon: 107.093183, rcsSqm: 26 },
  ],
  racons: [],
  sartBeacon: null,
  blindSectors: [],
  secondTraceSources: [],
  radarMap: {
    navLines: [
      {
        id: "tss-sep-line",
        name: "TSS Separation Line",
        kind: "tss",
        lineStyle: "dashed",
        points: [
          { lat: 10.359167, lon: 106.949172 },
          { lat: 10.359167, lon: 107.050828 },
          { lat: 10.359167, lon: 107.135541 },
        ],
      },
      {
        id: "tss-south-edge",
        name: "TSS South Boundary",
        kind: "tss",
        lineStyle: "solid",
        points: [
          { lat: 10.339167, lon: 106.949174 },
          { lat: 10.339167, lon: 107.050826 },
          { lat: 10.339167, lon: 107.135536 },
        ],
      },
      {
        id: "headland-safety-contour",
        name: "Headland 10m Contour",
        kind: "contour",
        lineStyle: "dotted",
        points: [
          { lat: 10.385, lon: 107.020332 },
          { lat: 10.380833, lon: 107.040664 },
          { lat: 10.375, lon: 107.050829 },
          { lat: 10.3825, lon: 107.06269 },
          { lat: 10.389167, lon: 107.088106 },
        ],
      },
    ],
    waypoints: [
      { id: "WP01", name: "Fairway Entry", lat: 10.35, lon: 107.025414, turnRadiusNm: 0.5 },
      { id: "WP02", name: "Headland Abeam", lat: 10.35, lon: 107.050827, turnRadiusNm: 0.5 },
      { id: "WP03", name: "TSS Exit", lat: 10.35, lon: 107.110125, turnRadiusNm: 0.8 },
    ],
    marks: [
      { id: "mark-headland-ref", name: "PI Headland Tip", symbol: "cross", lat: 10.38, lon: 107.050829 },
      { id: "mark-anchorage", name: "Vung Tau Anchorage", symbol: "anchorage", lat: 10.3825, lon: 106.984751 },
    ],
  },
  weather: {
    seaState: 2,
    rainRate: 1,
    windDirDeg: 135,
    windSpeedKn: 11,
    interferenceLevel: 0,
    interferenceSource: false,
    rainSqualls: [
      {
        id: "squall-fw-1",
        name: "Mây mưa nhẹ Đông Bắc",
        lat: 10.396667,
        lon: 107.10505,
        radiusNm: 1.15,
        intensity: 0.35,
        driftKn: 6.0,
        driftDirDeg: 315.0,
      },
    ],
  },
});

/* ========================================================================== *
 * Scenario 2: Clutter Harbor, Shadow Island, Rain Squalls & Racon K
 * ========================================================================== */

export const FAR2127_CLUTTER_HARBOR_SCENARIO = deepFreeze({
  id: "far2127-clutter-harbor",
  version: 1,
  seed: 21272,
  label: "Cửa cảng đông tàu, nhiễu sóng/mưa, bóng khuất đảo & Racon",
  bottomDepthM: 18.5,
  bottomVariationM: 2.0,
  fish: [],
  syntheticOwnship: {
    lat: 10.28,
    lon: 107.0,
    speedKn: 8.0,
    courseDeg: 45.0,
    temperatureC: 26.8,
  },
  bottomClassification: {
    sourceClass: "SYNTHETIC_FIXTURE",
    classes: { Mud: 0.45, Sand: 0.4, Gravel: 0.1, Rock: 0.05 },
  },
  ownship: {
    mmsi: "574002127",
    name: "MV FAR EAST 27",
    callSign: "3WFE7",
    lat: 10.28,
    lon: 107.0,
    sogKn: 8.0,
    stwKn: 7.8,
    cogDeg: 45.0,
    hdgDeg: 45.0,
    rotDegPerMin: 0.0,
    rudderDeg: 0.0,
    waterTempC: 26.8,
    draftM: 5.5,
  },
  traffic: [
    {
      mmsi: "574021001",
      name: "SHADOW COASTER 07",
      callSign: "3WSC7",
      navStatus: 0,
      shipType: 70,
      lat: 10.301946,
      lon: 107.061283,
      sogKn: 5.5,
      cogDeg: 58.0,
      hdgDeg: 58.0,
      rotDegPerMin: 0.0,
      lengthM: 88,
      beamM: 14,
      rcsSqm: 520,
      aisEnabled: true,
      radarVisible: true,
      aisClass: "A",
      destination: "CAT LAI",
      draughtM: 5.1,
      imo: "9422001",
    },
    {
      mmsi: "574021002",
      name: "EMERGING TUG 03",
      callSign: "3WET3",
      navStatus: 0,
      shipType: 52,
      lat: 10.311455,
      lon: 107.04482,
      sogKn: 7.5,
      cogDeg: 110.0,
      hdgDeg: 109.0,
      rotDegPerMin: 0.0,
      lengthM: 32,
      beamM: 9.5,
      rcsSqm: 180,
      aisEnabled: true,
      radarVisible: true,
      aisClass: "A",
      destination: "HARBOR ASSIST",
      draughtM: 3.4,
      imo: "9422002",
    },
    {
      mmsi: "574021003",
      name: "HARBOR FEEDER 02",
      callSign: "3WHF2",
      navStatus: 0,
      shipType: 71,
      lat: 10.332308,
      lon: 107.017275,
      sogKn: 9.0,
      cogDeg: 198.0,
      hdgDeg: 197.0,
      rotDegPerMin: 0.0,
      lengthM: 138,
      beamM: 21,
      rcsSqm: 1500,
      aisEnabled: true,
      radarVisible: true,
      aisClass: "A",
      destination: "SAIGON PORT",
      draughtM: 7.6,
      imo: "9422003",
    },
    {
      mmsi: "574021004",
      name: "SAMPAN WEAK 01",
      callSign: "",
      navStatus: 7,
      shipType: 30,
      lat: 10.298431,
      lon: 107.013116,
      sogKn: 4.5,
      cogDeg: 310.0,
      hdgDeg: 308.0,
      rotDegPerMin: 0.0,
      lengthM: 11,
      beamM: 3.2,
      rcsSqm: 12,
      aisEnabled: false,
      radarVisible: true,
      aisClass: null,
      destination: "",
      draughtM: 1.1,
      imo: null,
    },
    {
      mmsi: "574021005",
      name: "SKIFF WEAK 02",
      callSign: "",
      navStatus: 0,
      shipType: 37,
      lat: 10.275941,
      lon: 107.029354,
      sogKn: 5.0,
      cogDeg: 15.0,
      hdgDeg: 14.0,
      rotDegPerMin: 0.0,
      lengthM: 13,
      beamM: 3.6,
      rcsSqm: 16,
      aisEnabled: false,
      radarVisible: true,
      aisClass: null,
      destination: "",
      draughtM: 1.3,
      imo: null,
    },
    {
      mmsi: "574021006",
      name: "PILOT BOAT 05",
      callSign: "3WPB5",
      navStatus: 0,
      shipType: 50,
      lat: 10.30565,
      lon: 107.028953,
      sogKn: 11.0,
      cogDeg: 225.0,
      hdgDeg: 224.0,
      rotDegPerMin: 0.0,
      lengthM: 18,
      beamM: 5.2,
      rcsSqm: 42,
      aisEnabled: true,
      radarVisible: true,
      aisClass: "B",
      destination: "PILOT STN",
      draughtM: 1.9,
      imo: null,
    },
    {
      mmsi: "574021007",
      name: "HARBOR DREDGER",
      callSign: "3WHD7",
      navStatus: 3,
      shipType: 33,
      lat: 10.244251,
      lon: 107.030484,
      sogKn: 2.0,
      cogDeg: 50.0,
      hdgDeg: 48.0,
      rotDegPerMin: 0.0,
      lengthM: 76,
      beamM: 16,
      rcsSqm: 780,
      aisEnabled: true,
      radarVisible: true,
      aisClass: "A",
      destination: "DREDGING OPS",
      draughtM: 4.8,
      imo: "9422007",
    },
  ],
  landmasses: [
    {
      id: "island-hon-da-bac",
      name: "Hòn Đá Bạc (Shadow Island)",
      kind: "island",
      elevationM: 72,
      reflectivity: 0.97,
      polygon: [
        { lat: 10.298174, lon: 107.027384 },
        { lat: 10.292786, lon: 107.026643 },
        { lat: 10.287056, lon: 107.028762 },
        { lat: 10.283484, lon: 107.033692 },
        { lat: 10.285799, lon: 107.041935 },
        { lat: 10.294536, lon: 107.040589 },
        { lat: 10.301638, lon: 107.035195 },
      ],
    },
    {
      id: "harbor-coast-nw",
      name: "Bờ Tây Bắc Cửa Cảng",
      kind: "coastline",
      elevationM: 45,
      reflectivity: 0.96,
      polygon: [
        { lat: 10.3, lon: 106.918692 },
        { lat: 10.316667, lon: 106.942405 },
        { lat: 10.331667, lon: 106.96612 },
        { lat: 10.343333, lon: 106.993224 },
        { lat: 10.353333, lon: 107.016941 },
        { lat: 10.38, lon: 107.016941 },
        { lat: 10.38, lon: 106.906823 },
        { lat: 10.296667, lon: 106.906835 },
      ],
    },
    {
      id: "breakwater-north",
      name: "Đê Chắn Sóng Bắc",
      kind: "breakwater",
      elevationM: 14,
      reflectivity: 0.98,
      polygon: [
        { lat: 10.336667, lon: 107.023716 },
        { lat: 10.3325, lon: 107.035574 },
        { lat: 10.335, lon: 107.038115 },
        { lat: 10.34, lon: 107.026257 },
      ],
    },
  ],
  buoys: [
    { id: "buoy-hb-weak-1", name: "HB WEAK PORT 1", buoyType: "port", lat: 10.297709, lon: 107.004823, rcsSqm: 9 },
    { id: "buoy-hb-weak-2", name: "HB WEAK STBD 2", buoyType: "starboard", lat: 10.294878, lon: 107.019355, rcsSqm: 11 },
    { id: "buoy-hb-weak-3", name: "HB DANGER 3", buoyType: "isolated-danger", lat: 10.266265, lon: 107.029935, rcsSqm: 14 },
    { id: "buoy-hb-shadow", name: "HB SHADOW STBD", buoyType: "starboard", lat: 10.297956, lon: 107.05014, rcsSqm: 18 },
    { id: "buoy-hb-racon", name: "HB RACON K BUOY", buoyType: "safe-water", lat: 10.317712, lon: 107.03833, rcsSqm: 32 },
  ],
  racons: [
    {
      id: "racon-harbor-k",
      name: "RACON K — HARBOR APPROACH",
      lat: 10.317712,
      lon: 107.03833,
      morseChar: "K",
      morsePattern: "-.-",
      band: "X",
      radialLengthNm: 1.5,
      dutyCycleSec: 20,
      activeSec: 14,
    },
  ],
  sartBeacon: null,
  blindSectors: [],
  secondTraceSources: [],
  radarMap: {
    navLines: [
      {
        id: "hb-approach-axis",
        name: "Harbor Approach 045°",
        kind: "fairway",
        lineStyle: "dashed",
        points: [
          { lat: 10.28, lon: 107.0 },
          { lat: 10.317667, lon: 107.038283 },
          { lat: 10.338333, lon: 107.05929 },
        ],
      },
      {
        id: "hb-shadow-caution",
        name: "Island Shadow Caution Arc",
        kind: "caution",
        lineStyle: "dotted",
        points: [
          { lat: 10.302963, lon: 107.03735 },
          { lat: 10.295391, lon: 107.042977 },
          { lat: 10.286031, lon: 107.043612 },
        ],
      },
    ],
    waypoints: [
      { id: "HB-WP1", name: "Racon K Gate", lat: 10.317712, lon: 107.03833, turnRadiusNm: 0.4 },
      { id: "HB-WP2", name: "Breakwater Entrance", lat: 10.336177, lon: 107.047911, turnRadiusNm: 0.35 },
    ],
    marks: [
      { id: "mark-racon-k", name: "RACON K", symbol: "racon", lat: 10.317712, lon: 107.03833 },
    ],
  },
  weather: {
    seaState: 4,
    rainRate: 4,
    windDirDeg: 60,
    windSpeedKn: 21,
    interferenceLevel: 0,
    interferenceSource: false,
    rainSqualls: [
      {
        id: "squall-hb-1",
        name: "Đám mưa giông cửa luồng",
        lat: 10.332308,
        lon: 107.017275,
        radiusNm: 1.35,
        intensity: 0.85,
        driftKn: 7.5,
        driftDirDeg: 210.0,
      },
      {
        id: "squall-hb-2",
        name: "Đám mưa bờ Tây Bắc",
        lat: 10.325968,
        lon: 106.984819,
        radiusNm: 1.25,
        intensity: 0.78,
        driftKn: 7.5,
        driftDirDeg: 210.0,
      },
    ],
  },
});

/* ========================================================================== *
 * Scenario 3: Open-Sea Multi-Ship Trial Maneuver, REF & AIS Fusion
 * ========================================================================== */

export const FAR2127_OPEN_SEA_TRIAL_SCENARIO = deepFreeze({
  id: "far2127-open-sea-trial",
  version: 1,
  seed: 21273,
  label: "Biển khơi đa tàu cắt hướng — Diễn tập Trial Maneuver, REF & AIS Fusion",
  bottomDepthM: 120.0,
  bottomVariationM: 6.0,
  fish: [],
  syntheticOwnship: {
    lat: 11.2,
    lon: 109.5,
    speedKn: 14.0,
    courseDeg: 0.0,
    temperatureC: 28.0,
  },
  bottomClassification: {
    sourceClass: "SYNTHETIC_FIXTURE",
    classes: { Mud: 0.65, Sand: 0.25, Gravel: 0.05, Rock: 0.05 },
  },
  ownship: {
    mmsi: "574002127",
    name: "MV FAR EAST 27",
    callSign: "3WFE7",
    lat: 11.2,
    lon: 109.5,
    sogKn: 14.0,
    stwKn: 13.5,
    cogDeg: 0.0,
    hdgDeg: 358.0,
    rotDegPerMin: 0.0,
    rudderDeg: 0.0,
    waterTempC: 28.0,
    draftM: 6.2,
  },
  traffic: [
    {
      mmsi: "574031001",
      name: "PACIFIC TITAN",
      callSign: "3WPT1",
      navStatus: 0,
      shipType: 71,
      lat: 11.242763,
      lon: 109.555012,
      sogKn: 15.0,
      cogDeg: 285.0,
      hdgDeg: 284.0,
      rotDegPerMin: 0.0,
      lengthM: 225,
      beamM: 32,
      rcsSqm: 3200,
      aisEnabled: true,
      radarVisible: true,
      aisClass: "A",
      destination: "SINGAPORE",
      draughtM: 11.5,
      imo: "9423001",
    },
    {
      mmsi: "574031002",
      name: "ASIA MERIDIAN",
      callSign: "3WAM2",
      navStatus: 0,
      shipType: 70,
      lat: 11.308056,
      lon: 109.452687,
      sogKn: 14.5,
      cogDeg: 128.0,
      hdgDeg: 127.0,
      rotDegPerMin: 0.0,
      lengthM: 196,
      beamM: 30,
      rcsSqm: 2600,
      aisEnabled: true,
      radarVisible: true,
      aisClass: "A",
      destination: "MANILA",
      draughtM: 10.2,
      imo: "9423002",
    },
    {
      mmsi: "574031003",
      name: "CORAL TANKER",
      callSign: "3WCT3",
      navStatus: 0,
      shipType: 80,
      lat: 11.243333,
      lon: 109.574763,
      sogKn: 14.0,
      cogDeg: 342.0,
      hdgDeg: 341.0,
      rotDegPerMin: 0.0,
      lengthM: 180,
      beamM: 28,
      rcsSqm: 2100,
      aisEnabled: true,
      radarVisible: true,
      aisClass: "A",
      destination: "DA NANG",
      draughtM: 9.8,
      imo: "9423003",
    },
    {
      mmsi: "574031004",
      name: "BACH HO PLATFORM REF",
      callSign: "",
      navStatus: 5,
      shipType: 99,
      lat: 11.253033,
      lon: 109.445932,
      sogKn: 0.0,
      cogDeg: 0.0,
      hdgDeg: 0.0,
      rotDegPerMin: 0.0,
      lengthM: 65,
      beamM: 55,
      rcsSqm: 950,
      aisEnabled: false,
      radarVisible: true,
      aisClass: null,
      destination: "FIXED RIG",
      draughtM: 0.0,
      imo: null,
      isReferenceCandidate: true,
    },
    {
      mmsi: "574031005",
      name: "FISHING VESSEL 79",
      callSign: "",
      navStatus: 7,
      shipType: 30,
      lat: 11.256667,
      lon: 109.45752,
      sogKn: 6.0,
      cogDeg: 80.0,
      hdgDeg: 78.0,
      rotDegPerMin: 0.0,
      lengthM: 24,
      beamM: 6.5,
      rcsSqm: 78,
      aisEnabled: false,
      radarVisible: true,
      aisClass: null,
      destination: "",
      draughtM: 2.4,
      imo: null,
    },
    {
      mmsi: "574031006",
      name: "SY PHANTOM AIS",
      callSign: "3WPA6",
      navStatus: 8,
      shipType: 36,
      lat: 11.278333,
      lon: 109.552677,
      sogKn: 7.0,
      cogDeg: 220.0,
      hdgDeg: 218.0,
      rotDegPerMin: 0.0,
      lengthM: 14,
      beamM: 4.2,
      rcsSqm: 0,
      aisEnabled: true,
      radarVisible: false,
      aisClass: "B",
      destination: "NHA TRANG",
      draughtM: 1.8,
      imo: null,
    },
    {
      mmsi: "574031007",
      name: "NORTHERN BULKER",
      callSign: "3WNB7",
      navStatus: 0,
      shipType: 70,
      lat: 11.216667,
      lon: 109.418444,
      sogKn: 11.5,
      cogDeg: 5.0,
      hdgDeg: 4.0,
      rotDegPerMin: 0.0,
      lengthM: 175,
      beamM: 27,
      rcsSqm: 1750,
      aisEnabled: true,
      radarVisible: true,
      aisClass: "A",
      destination: "HAI PHONG",
      draughtM: 9.6,
      imo: "9423007",
    },
  ],
  landmasses: [],
  buoys: [
    {
      id: "buoy-odas-ref-1",
      name: "ODAS REF BUOY 01",
      buoyType: "special",
      lat: 11.17,
      lon: 109.54757,
      rcsSqm: 45,
      isReferenceCandidate: true,
    },
  ],
  racons: [],
  sartBeacon: null,
  blindSectors: [],
  secondTraceSources: [],
  radarMap: {
    navLines: [
      {
        id: "open-sea-track-000",
        name: "Planned Track 000°",
        kind: "route",
        lineStyle: "dashed",
        points: [
          { lat: 11.166667, lon: 109.5 },
          { lat: 11.3, lon: 109.5 },
          { lat: 11.4, lon: 109.5 },
        ],
      },
    ],
    waypoints: [
      { id: "OS-WP1", name: "North Leg WP1", lat: 11.3, lon: 109.5, turnRadiusNm: 1.0 },
      { id: "OS-WP2", name: "North Leg WP2", lat: 11.4, lon: 109.5, turnRadiusNm: 1.0 },
    ],
    marks: [
      { id: "mark-ref-rig", name: "Bach Ho Ref Rig", symbol: "diamond", lat: 11.253033, lon: 109.445932 },
    ],
  },
  weather: {
    seaState: 2,
    rainRate: 0,
    windDirDeg: 45,
    windSpeedKn: 12,
    interferenceLevel: 0,
    interferenceSource: false,
    rainSqualls: [],
  },
});

/* ========================================================================== *
 * Scenario 4: SAR 9 GHz 12-Dot SART, Heavy Clutter, Interference,
 * 2nd-Trace Echoes, Blind Sector & Sensor-Fault Training
 * ========================================================================== */

export const FAR2127_SAR_SART_FAULTS_SCENARIO = deepFreeze({
  id: "far2127-sar-sart-faults",
  version: 1,
  seed: 21274,
  label: "Tìm kiếm cứu nạn SART 12 chấm, Nhiễu đồng kênh, 2nd-Trace & Sự cố cảm biến",
  bottomDepthM: 68.0,
  bottomVariationM: 4.5,
  fish: [],
  syntheticOwnship: {
    lat: 10.6,
    lon: 107.8,
    speedKn: 12.0,
    courseDeg: 30.0,
    temperatureC: 25.5,
  },
  bottomClassification: {
    sourceClass: "SYNTHETIC_FIXTURE",
    classes: { Mud: 0.25, Sand: 0.55, Gravel: 0.15, Rock: 0.05 },
  },
  ownship: {
    mmsi: "574002127",
    name: "MV FAR EAST 27",
    callSign: "3WFE7",
    lat: 10.6,
    lon: 107.8,
    sogKn: 12.0,
    stwKn: 11.4,
    cogDeg: 30.0,
    hdgDeg: 30.0,
    rotDegPerMin: 0.0,
    rudderDeg: 0.0,
    waterTempC: 25.5,
    draftM: 6.2,
  },
  traffic: [
    {
      mmsi: "574041001",
      name: "LIFEBOAT SART 01",
      callSign: "",
      navStatus: 14,
      shipType: 99,
      lat: 10.632863,
      lon: 107.862883,
      sogKn: 1.0,
      cogDeg: 230.0,
      hdgDeg: 230.0,
      rotDegPerMin: 0.0,
      lengthM: 8.5,
      beamM: 3.0,
      rcsSqm: 12,
      aisEnabled: false,
      radarVisible: true,
      aisClass: null,
      destination: "DISTRESS",
      draughtM: 0.8,
      imo: null,
    },
    {
      mmsi: "574041002",
      name: "SAR CUTTER 412",
      callSign: "3WSAR",
      navStatus: 0,
      shipType: 51,
      lat: 10.651164,
      lon: 107.792684,
      sogKn: 15.0,
      cogDeg: 90.0,
      hdgDeg: 89.0,
      rotDegPerMin: 0.0,
      lengthM: 68,
      beamM: 11,
      rcsSqm: 420,
      aisEnabled: true,
      radarVisible: true,
      aisClass: "A",
      destination: "SAR OPS",
      draughtM: 3.6,
      imo: "9424002",
    },
    {
      mmsi: "574041003",
      name: "MV RESCUE ASSIST",
      callSign: "3WRA3",
      navStatus: 0,
      shipType: 70,
      lat: 10.559147,
      lon: 107.889125,
      sogKn: 11.0,
      cogDeg: 330.0,
      hdgDeg: 329.0,
      rotDegPerMin: 0.0,
      lengthM: 160,
      beamM: 24,
      rcsSqm: 1850,
      aisEnabled: true,
      radarVisible: true,
      aisClass: "A",
      destination: "SAR DATUM",
      draughtM: 8.5,
      imo: "9424003",
    },
    {
      mmsi: "574041004",
      name: "FISHING SURVIVOR",
      callSign: "",
      navStatus: 7,
      shipType: 30,
      lat: 10.636252,
      lon: 107.817199,
      sogKn: 3.0,
      cogDeg: 210.0,
      hdgDeg: 208.0,
      rotDegPerMin: 0.0,
      lengthM: 18,
      beamM: 5.0,
      rcsSqm: 28,
      aisEnabled: false,
      radarVisible: true,
      aisClass: null,
      destination: "",
      draughtM: 1.9,
      imo: null,
    },
    {
      mmsi: "574041005",
      name: "VLCC 2ND-TRACE",
      callSign: "3WVL5",
      navStatus: 0,
      shipType: 80,
      lat: 10.169945,
      lon: 108.106143,
      sogKn: 13.0,
      cogDeg: 240.0,
      hdgDeg: 239.0,
      rotDegPerMin: 0.0,
      lengthM: 332,
      beamM: 60,
      rcsSqm: 22000,
      aisEnabled: true,
      radarVisible: true,
      aisClass: "A",
      destination: "SINGAPORE",
      draughtM: 19.5,
      imo: "9424005",
    },
  ],
  landmasses: [
    {
      id: "distant-volcanic-range",
      name: "Dãy Núi Xa (60.5 NM)",
      kind: "mountain",
      elevationM: 680,
      reflectivity: 1.0,
      polygon: [
        { lat: 11.055504, lon: 106.889819 },
        { lat: 11.173576, lon: 106.965835 },
        { lat: 11.286545, lon: 107.050135 },
        { lat: 11.297011, lon: 107.011539 },
        { lat: 11.200343, lon: 106.926868 },
        { lat: 11.087468, lon: 106.866538 },
      ],
    },
  ],
  buoys: [],
  racons: [],
  sartBeacon: {
    id: "sart-lifeboat-01",
    name: "SART LIFEBOAT 01 (9 GHz)",
    active: true,
    lat: 10.632863,
    lon: 107.862883,
    dotCount: 12,
    dotSpacingNm: 0.64,
    frequencyGhz: 9.41,
  },
  blindSectors: [
    {
      id: "aft-mast",
      name: "Aft Mast Shadow",
      startRelDeg: 172,
      endRelDeg: 188,
      attenuation: 1.0,
    },
  ],
  secondTraceSources: [
    {
      id: "st-vlcc-145",
      name: "VLCC 2nd-Trace (31.5 NM)",
      kind: "vlcc",
      trafficMmsi: "574041005",
      lat: 10.169945,
      lon: 108.106143,
      trueRangeNm: 31.5,
      bearingDeg: 145.0,
      angularSpanDeg: 2.0,
      radialDepthNm: 0.25,
      rcsSqm: 22000,
    },
    {
      id: "st-mountain-305",
      name: "Distant Mountain 2nd-Trace (60.5 NM)",
      kind: "mountain-coast",
      lat: 11.178356,
      lon: 106.958877,
      trueRangeNm: 60.5,
      bearingDeg: 305.0,
      angularSpanDeg: 16.0,
      radialDepthNm: 1.4,
      rcsSqm: 50000,
    },
    {
      id: "st-ridge-250",
      name: "Distant Ridge 2nd-Trace (87.8 NM)",
      kind: "mountain-coast",
      lat: 10.099511,
      lon: 106.402173,
      trueRangeNm: 87.8,
      bearingDeg: 250.0,
      angularSpanDeg: 14.0,
      radialDepthNm: 1.6,
      rcsSqm: 60000,
    },
  ],
  radarMap: {
    navLines: [
      {
        id: "sar-datum-box",
        name: "SAR Expanding Square Datum Box",
        kind: "sar",
        lineStyle: "dashed",
        points: [
          { lat: 10.607863, lon: 107.837447 },
          { lat: 10.607863, lon: 107.888319 },
          { lat: 10.657863, lon: 107.888321 },
          { lat: 10.657863, lon: 107.837445 },
          { lat: 10.607863, lon: 107.837447 },
        ],
      },
    ],
    waypoints: [
      { id: "SAR-DATUM", name: "SART Datum", lat: 10.632863, lon: 107.862883, turnRadiusNm: 0.3 },
      { id: "SAR-WP1", name: "Search Leg 1", lat: 10.632863, lon: 107.88832, turnRadiusNm: 0.3 },
      { id: "SAR-WP2", name: "Search Leg 2", lat: 10.657863, lon: 107.888321, turnRadiusNm: 0.3 },
    ],
    marks: [
      { id: "mark-sart-datum", name: "SART 12-Dot Datum", symbol: "danger", lat: 10.632863, lon: 107.862883 },
    ],
  },
  weather: {
    seaState: 5,
    rainRate: 5,
    windDirDeg: 50,
    windSpeedKn: 28,
    interferenceLevel: 2,
    interferenceSource: true,
    rainSqualls: [
      {
        id: "squall-sar-1",
        name: "Đám mưa giông Đông",
        lat: 10.60835,
        lon: 107.860448,
        radiusNm: 1.5,
        intensity: 0.85,
        driftKn: 9.0,
        driftDirDeg: 230.0,
      },
      {
        id: "squall-sar-2",
        name: "Đám mưa giông Tây Bắc",
        lat: 10.663509,
        lon: 107.762693,
        radiusNm: 1.4,
        intensity: 0.8,
        driftKn: 9.0,
        driftDirDeg: 230.0,
      },
    ],
  },
  faultReadiness: [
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
  ],
});

/* ========================================================================== *
 * Scenario Registry & Lookup
 * ========================================================================== */

export const FAR2127_SCENARIOS = deepFreeze([
  FAR2127_COASTAL_FAIRWAY_SCENARIO,
  FAR2127_CLUTTER_HARBOR_SCENARIO,
  FAR2127_OPEN_SEA_TRIAL_SCENARIO,
  FAR2127_SAR_SART_FAULTS_SCENARIO,
]);

// Strict reference equality to unmodified core bridge scenario.
export const FAR2127_BRIDGE_SYNC_SCENARIO = DEFAULT_BRIDGE_WORLD_SCENARIO;

export const FAR2127_ALL_SCENARIOS = Object.freeze([
  ...FAR2127_SCENARIOS,
  FAR2127_BRIDGE_SYNC_SCENARIO,
]);

export const FAR2127_STRESS_NOISE_STREAM = "sensor:far2127:stress-targets-v1";

export function getFar2127ScenarioById(id) {
  if (typeof id !== "string" || id.length === 0) return null;
  for (let i = 0; i < FAR2127_SCENARIOS.length; i++) {
    if (FAR2127_SCENARIOS[i].id === id) return FAR2127_SCENARIOS[i];
  }
  if (id === FAR2127_BRIDGE_SYNC_SCENARIO.id || id === "far2127-bridge-sync") {
    return FAR2127_BRIDGE_SYNC_SCENARIO;
  }
  return null;
}

/* ========================================================================== *
 * Fail-Closed Custom Scenario Builder
 * ========================================================================== */

const OWNSHIP_ALLOW = makeAllowDict([
  "hdgDeg", "cogDeg", "sogKn", "stwKn", "lat", "lon",
  "rotDegPerMin", "rudderDeg", "waterTempC", "draftM",
  "name", "mmsi", "callSign",
]);

const WEATHER_ALLOW = makeAllowDict([
  "seaState", "rainRate", "windDirDeg", "windSpeedKn",
  "interference", "interferenceLevel", "interferenceSource", "rainSqualls",
]);

const SQUALL_ALLOW = makeAllowDict([
  "id", "name", "lat", "lon", "radiusNm", "intensity", "driftKn", "driftDirDeg",
]);

const BLIND_SECTOR_ALLOW = makeAllowDict([
  "id", "name", "startRelDeg", "endRelDeg", "attenuation",
]);

const SART_ALLOW = makeAllowDict([
  "id", "name", "active", "lat", "lon", "dotCount", "dotSpacingNm", "frequencyGhz",
]);

const TOP_OVERRIDE_ALLOW = makeAllowDict([
  "hdgDeg", "cogDeg", "sogKn", "stwKn", "lat", "lon",
  "rotDegPerMin", "rudderDeg", "waterTempC", "draftM",
  "name", "mmsi", "callSign",
  "ownship",
  "seaState", "rainRate", "windDirDeg", "windSpeedKn",
  "interference", "interferenceLevel",
  "weather",
  "blindSectors",
  "sartBeacon",
  "seed",
]);

function sanitizeBaseOwnship(base) {
  const o = base.ownship && typeof base.ownship === "object" ? base.ownship : null;
  const s = base.syntheticOwnship && typeof base.syntheticOwnship === "object" ? base.syntheticOwnship : null;
  const lat = round6(clampLat(finiteOr(o?.lat, finiteOr(s?.lat, 10.5))));
  const lon = round6(wrapLon180(finiteOr(o?.lon, finiteOr(s?.lon, 106.75))));
  const sogKn = round3(Math.max(0, Math.min(99.9, finiteOr(o?.sogKn, finiteOr(s?.speedKn, 0)))));
  const stwKn = round3(Math.max(0, Math.min(99.9, finiteOr(o?.stwKn, sogKn))));
  const cogDeg = roundDeg360(finiteOr(o?.cogDeg, finiteOr(s?.courseDeg, 0)));
  const hdgDeg = roundDeg360(finiteOr(o?.hdgDeg, cogDeg));
  const rotDegPerMin = round3(Math.max(-180, Math.min(180, finiteOr(o?.rotDegPerMin, 0))));
  const rudderDeg = round3(Math.max(-35, Math.min(35, finiteOr(o?.rudderDeg, 0))));
  const waterTempC = round3(Math.max(-2, Math.min(40, finiteOr(o?.waterTempC, finiteOr(s?.temperatureC, 25)))));
  const draftM = round3(Math.max(0.5, Math.min(30, finiteOr(o?.draftM, 5.0))));
  return {
    mmsi: typeof o?.mmsi === "string" && o.mmsi.length > 0 ? o.mmsi : "574002127",
    name: typeof o?.name === "string" && o.name.length > 0 ? o.name : "MV FAR EAST 27",
    callSign: typeof o?.callSign === "string" ? o.callSign : "3WFE7",
    lat,
    lon,
    sogKn,
    stwKn,
    cogDeg,
    hdgDeg,
    rotDegPerMin,
    rudderDeg,
    waterTempC,
    draftM,
  };
}

function validateOwnshipFields(src, target, flags) {
  if (Object.hasOwn(src, "lat")) {
    target.lat = round6(requireFiniteInRange(src.lat, -85, 85, "lat"));
  }
  if (Object.hasOwn(src, "lon")) {
    target.lon = round6(requireFiniteInRange(src.lon, -180, 180, "lon"));
  }
  if (Object.hasOwn(src, "hdgDeg")) {
    target.hdgDeg = roundDeg360(requireFiniteInRange(src.hdgDeg, -360, 720, "hdgDeg"));
    flags.hdgSet = true;
  }
  if (Object.hasOwn(src, "cogDeg")) {
    target.cogDeg = roundDeg360(requireFiniteInRange(src.cogDeg, -360, 720, "cogDeg"));
    flags.cogSet = true;
  }
  if (Object.hasOwn(src, "sogKn")) {
    target.sogKn = round3(requireFiniteInRange(src.sogKn, 0, 99.9, "sogKn"));
    flags.sogSet = true;
  }
  if (Object.hasOwn(src, "stwKn")) {
    target.stwKn = round3(requireFiniteInRange(src.stwKn, 0, 99.9, "stwKn"));
    flags.stwSet = true;
  }
  if (Object.hasOwn(src, "rotDegPerMin")) {
    target.rotDegPerMin = round3(requireFiniteInRange(src.rotDegPerMin, -180, 180, "rotDegPerMin"));
  }
  if (Object.hasOwn(src, "rudderDeg")) {
    target.rudderDeg = round3(requireFiniteInRange(src.rudderDeg, -35, 35, "rudderDeg"));
  }
  if (Object.hasOwn(src, "waterTempC")) {
    target.waterTempC = round3(requireFiniteInRange(src.waterTempC, -2, 40, "waterTempC"));
  }
  if (Object.hasOwn(src, "draftM")) {
    target.draftM = round3(requireFiniteInRange(src.draftM, 0.5, 30, "draftM"));
  }
  if (Object.hasOwn(src, "name")) {
    target.name = requireSafeString(src.name, 64, "ownship.name");
  }
  if (Object.hasOwn(src, "mmsi")) {
    target.mmsi = requireSafeString(src.mmsi, 16, "ownship.mmsi");
  }
  if (Object.hasOwn(src, "callSign")) {
    target.callSign = requireSafeString(src.callSign, 16, "ownship.callSign");
  }
}

function validateSqualls(rawSqualls) {
  if (!Array.isArray(rawSqualls) || rawSqualls.length > 16) {
    throw new TypeError("weather.rainSqualls must be an array (<= 16 entries)");
  }
  const out = [];
  for (let i = 0; i < rawSqualls.length; i++) {
    const sq = rawSqualls[i];
    assertSafePlainObject(sq, SQUALL_ALLOW, `weather.rainSqualls[${i}]`);
    const id = Object.hasOwn(sq, "id")
      ? requireSafeString(sq.id, 48, `rainSqualls[${i}].id`)
      : `squall-${i + 1}`;
    const name = Object.hasOwn(sq, "name")
      ? requireSafeString(sq.name, 64, `rainSqualls[${i}].name`)
      : id;
    const lat = round6(requireFiniteInRange(sq.lat, -85, 85, `rainSqualls[${i}].lat`));
    const lon = round6(requireFiniteInRange(sq.lon, -180, 180, `rainSqualls[${i}].lon`));
    const radiusNm = round3(requireFiniteInRange(sq.radiusNm, 0.1, 20, `rainSqualls[${i}].radiusNm`));
    const intensity = round3(requireFiniteInRange(sq.intensity, 0, 1, `rainSqualls[${i}].intensity`));
    const driftKn = Object.hasOwn(sq, "driftKn")
      ? round3(requireFiniteInRange(sq.driftKn, 0, 60, `rainSqualls[${i}].driftKn`))
      : 0;
    const driftDirDeg = Object.hasOwn(sq, "driftDirDeg")
      ? roundDeg360(requireFiniteInRange(sq.driftDirDeg, -360, 720, `rainSqualls[${i}].driftDirDeg`))
      : 0;
    out.push({ id, name, lat, lon, radiusNm, intensity, driftKn, driftDirDeg });
  }
  return out;
}

function validateWeatherFields(src, target) {
  if (Object.hasOwn(src, "seaState")) {
    target.seaState = round3(requireFiniteInRange(src.seaState, 0, 6, "seaState"));
  }
  if (Object.hasOwn(src, "rainRate")) {
    target.rainRate = round3(requireFiniteInRange(src.rainRate, 0, 6, "rainRate"));
  }
  if (Object.hasOwn(src, "windDirDeg")) {
    target.windDirDeg = roundDeg360(requireFiniteInRange(src.windDirDeg, -360, 720, "windDirDeg"));
  }
  if (Object.hasOwn(src, "windSpeedKn")) {
    target.windSpeedKn = round3(requireFiniteInRange(src.windSpeedKn, 0, 120, "windSpeedKn"));
  }
  if (Object.hasOwn(src, "interference")) {
    if (typeof src.interference === "boolean") {
      target.interferenceLevel = src.interference ? 2 : 0;
      target.interferenceSource = src.interference;
    } else {
      const lvl = round3(requireFiniteInRange(src.interference, 0, 3, "interference"));
      target.interferenceLevel = lvl;
      target.interferenceSource = lvl > 0;
    }
  }
  if (Object.hasOwn(src, "interferenceLevel")) {
    const lvl = round3(requireFiniteInRange(src.interferenceLevel, 0, 3, "interferenceLevel"));
    target.interferenceLevel = lvl;
    target.interferenceSource = lvl > 0;
  }
  if (Object.hasOwn(src, "interferenceSource")) {
    if (typeof src.interferenceSource !== "boolean") {
      throw new TypeError("weather.interferenceSource must be boolean");
    }
    target.interferenceSource = src.interferenceSource;
    if (!src.interferenceSource) {
      target.interferenceLevel = 0;
    } else if (target.interferenceLevel <= 0) {
      target.interferenceLevel = 2;
    }
  }
  if (Object.hasOwn(src, "rainSqualls")) {
    target.rainSqualls = validateSqualls(src.rainSqualls);
  }
}

function validateBlindSectors(raw) {
  if (!Array.isArray(raw)) {
    throw new TypeError("blindSectors must be an array");
  }
  if (raw.length > 2) {
    throw new RangeError("blindSectors supports at most 2 sectors");
  }
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const sec = raw[i];
    assertSafePlainObject(sec, BLIND_SECTOR_ALLOW, `blindSectors[${i}]`);
    const startRelDeg = roundDeg360(
      requireFiniteInRange(sec.startRelDeg, -360, 720, `blindSectors[${i}].startRelDeg`)
    );
    const endRelDeg = roundDeg360(
      requireFiniteInRange(sec.endRelDeg, -360, 720, `blindSectors[${i}].endRelDeg`)
    );
    const span = round3(normalizeDeg360(endRelDeg - startRelDeg));
    if (span <= 0 || span > 135) {
      throw new RangeError(`blindSectors[${i}] arc span must be > 0 and <= 135 deg`);
    }
    const attenuation = Object.hasOwn(sec, "attenuation")
      ? round3(requireFiniteInRange(sec.attenuation, 0.001, 1, `blindSectors[${i}].attenuation`))
      : 1.0;
    const id = Object.hasOwn(sec, "id")
      ? requireSafeString(sec.id, 48, `blindSectors[${i}].id`)
      : `blind-sector-${i + 1}`;
    const name = Object.hasOwn(sec, "name")
      ? requireSafeString(sec.name, 64, `blindSectors[${i}].name`)
      : `Blind Sector ${i + 1}`;
    out.push({ id, name, startRelDeg, endRelDeg, attenuation });
  }
  return out;
}

function validateSartBeacon(raw, baseBeacon, ownship) {
  if (raw === null) return null;
  assertSafePlainObject(raw, SART_ALLOW, "sartBeacon");
  const active = Object.hasOwn(raw, "active") ? raw.active : true;
  if (typeof active !== "boolean") {
    throw new TypeError("sartBeacon.active must be boolean");
  }
  const baseObj = baseBeacon && typeof baseBeacon === "object" && !Array.isArray(baseBeacon)
    ? baseBeacon
    : null;
  const defaultPos = offsetLatLon(ownship.lat, ownship.lon, 62, 4.2);
  const lat = Object.hasOwn(raw, "lat")
    ? round6(requireFiniteInRange(raw.lat, -85, 85, "sartBeacon.lat"))
    : (baseObj && typeof baseObj.lat === "number" && Number.isFinite(baseObj.lat) && baseObj.lat >= -85 && baseObj.lat <= 85
      ? round6(baseObj.lat)
      : defaultPos.lat);
  const lon = Object.hasOwn(raw, "lon")
    ? round6(requireFiniteInRange(raw.lon, -180, 180, "sartBeacon.lon"))
    : (baseObj && typeof baseObj.lon === "number" && Number.isFinite(baseObj.lon) && baseObj.lon >= -180 && baseObj.lon <= 180
      ? round6(baseObj.lon)
      : defaultPos.lon);
  let dotCount = 12;
  if (Object.hasOwn(raw, "dotCount")) {
    if (!Number.isInteger(raw.dotCount) || raw.dotCount < 1 || raw.dotCount > 12) {
      throw new RangeError("sartBeacon.dotCount must be integer 1..12");
    }
    dotCount = cleanZero(raw.dotCount);
  } else if (baseObj && Number.isInteger(baseObj.dotCount) && baseObj.dotCount >= 1 && baseObj.dotCount <= 12) {
    dotCount = cleanZero(baseObj.dotCount);
  }
  const dotSpacingNm = Object.hasOwn(raw, "dotSpacingNm")
    ? round3(requireFiniteInRange(raw.dotSpacingNm, 0.1, 2.0, "sartBeacon.dotSpacingNm"))
    : (baseObj && typeof baseObj.dotSpacingNm === "number" && Number.isFinite(baseObj.dotSpacingNm) && baseObj.dotSpacingNm >= 0.1 && baseObj.dotSpacingNm <= 2.0
      ? round3(baseObj.dotSpacingNm)
      : 0.64);
  const frequencyGhz = Object.hasOwn(raw, "frequencyGhz")
    ? round3(requireFiniteInRange(raw.frequencyGhz, 9.2, 9.5, "sartBeacon.frequencyGhz"))
    : (baseObj && typeof baseObj.frequencyGhz === "number" && Number.isFinite(baseObj.frequencyGhz) && baseObj.frequencyGhz >= 9.2 && baseObj.frequencyGhz <= 9.5
      ? round3(baseObj.frequencyGhz)
      : 9.41);
  const id = Object.hasOwn(raw, "id")
    ? requireSafeString(raw.id, 48, "sartBeacon.id")
    : (baseObj && typeof baseObj.id === "string" && baseObj.id.length > 0 && baseObj.id.length <= 48
      ? baseObj.id
      : "sart-custom-01");
  const name = Object.hasOwn(raw, "name")
    ? requireSafeString(raw.name, 64, "sartBeacon.name")
    : (baseObj && typeof baseObj.name === "string" && baseObj.name.length > 0 && baseObj.name.length <= 64
      ? baseObj.name
      : "SART BEACON (9 GHz)");
  return { id, name, active, lat, lon, dotCount, dotSpacingNm, frequencyGhz };
}

export function createCustomFar2127Scenario(
  baseScenario = FAR2127_COASTAL_FAIRWAY_SCENARIO,
  overrides = {}
) {
  const base = baseScenario === undefined || baseScenario === null
    ? FAR2127_COASTAL_FAIRWAY_SCENARIO
    : baseScenario;
  if (
    !base ||
    typeof base !== "object" ||
    Array.isArray(base) ||
    typeof base.id !== "string" ||
    base.id.length === 0 ||
    !Number.isInteger(base.version) ||
    !Number.isSafeInteger(base.seed)
  ) {
    throw new TypeError("invalid base scenario for FAR-2127");
  }
  assertNoReservedKeysDeep(base);
  const rawOverrides = overrides === undefined || overrides === null ? {} : overrides;
  assertSafePlainObject(rawOverrides, TOP_OVERRIDE_ALLOW, "scenario overrides");

  const baseOwn = sanitizeBaseOwnship(base);
  const nextOwn = { ...baseOwn };
  const ownFlags = { hdgSet: false, cogSet: false, sogSet: false, stwSet: false };

  if (Object.hasOwn(rawOverrides, "ownship")) {
    assertSafePlainObject(rawOverrides.ownship, OWNSHIP_ALLOW, "overrides.ownship");
    validateOwnshipFields(rawOverrides.ownship, nextOwn, ownFlags);
  }
  validateOwnshipFields(rawOverrides, nextOwn, ownFlags);

  if (ownFlags.hdgSet && !ownFlags.cogSet) {
    nextOwn.cogDeg = nextOwn.hdgDeg;
  }
  if (ownFlags.sogSet && !ownFlags.stwSet) {
    nextOwn.stwKn = nextOwn.sogKn;
  }

  const nextSyntheticOwnship = {
    lat: nextOwn.lat,
    lon: nextOwn.lon,
    speedKn: nextOwn.sogKn,
    courseDeg: nextOwn.cogDeg,
    temperatureC: nextOwn.waterTempC,
  };

  let nextSeed = cleanZero(base.seed);
  if (Object.hasOwn(rawOverrides, "seed")) {
    if (typeof rawOverrides.seed !== "number" || !Number.isSafeInteger(rawOverrides.seed)) {
      throw new RangeError("seed must be a safe integer");
    }
    nextSeed = cleanZero(rawOverrides.seed);
  }

  const hasWeatherOverride =
    Object.hasOwn(rawOverrides, "weather") ||
    Object.hasOwn(rawOverrides, "seaState") ||
    Object.hasOwn(rawOverrides, "rainRate") ||
    Object.hasOwn(rawOverrides, "windDirDeg") ||
    Object.hasOwn(rawOverrides, "windSpeedKn") ||
    Object.hasOwn(rawOverrides, "interference") ||
    Object.hasOwn(rawOverrides, "interferenceLevel");

  let nextWeather;
  if (hasWeatherOverride) {
    const bw = base.weather && typeof base.weather === "object" ? base.weather : null;
    nextWeather = {
      seaState: round3(Math.max(0, Math.min(6, finiteOr(bw?.seaState, 0)))),
      rainRate: round3(Math.max(0, Math.min(6, finiteOr(bw?.rainRate, 0)))),
      windDirDeg: roundDeg360(finiteOr(bw?.windDirDeg, 0)),
      windSpeedKn: round3(Math.max(0, Math.min(120, finiteOr(bw?.windSpeedKn, 0)))),
      interferenceLevel: round3(Math.max(0, Math.min(3, finiteOr(bw?.interferenceLevel, 0)))),
      interferenceSource: Boolean(bw?.interferenceSource),
      rainSqualls: Array.isArray(bw?.rainSqualls) ? cloneIfNotDeeplyFrozen(bw.rainSqualls) : [],
    };
    if (Object.hasOwn(rawOverrides, "weather")) {
      assertSafePlainObject(rawOverrides.weather, WEATHER_ALLOW, "overrides.weather");
      validateWeatherFields(rawOverrides.weather, nextWeather);
    }
    validateWeatherFields(rawOverrides, nextWeather);
  }

  const hasBlindOverride = Object.hasOwn(rawOverrides, "blindSectors");
  const nextBlindSectors = hasBlindOverride
    ? validateBlindSectors(rawOverrides.blindSectors)
    : undefined;

  const hasSartOverride = Object.hasOwn(rawOverrides, "sartBeacon");
  const nextSartBeacon = hasSartOverride
    ? validateSartBeacon(rawOverrides.sartBeacon, base.sartBeacon ?? null, nextOwn)
    : undefined;

  const baseCompare = {
    seed: base.seed,
    ownship: base.ownship ?? null,
    syntheticOwnship: base.syntheticOwnship ?? null,
    ...(hasWeatherOverride ? { weather: base.weather ?? null } : {}),
    ...(hasBlindOverride ? { blindSectors: base.blindSectors ?? null } : {}),
    ...(hasSartOverride ? { sartBeacon: base.sartBeacon ?? null } : {}),
  };
  const nextCompare = {
    seed: nextSeed,
    ownship: nextOwn,
    syntheticOwnship: nextSyntheticOwnship,
    ...(hasWeatherOverride ? { weather: nextWeather } : {}),
    ...(hasBlindOverride ? { blindSectors: nextBlindSectors } : {}),
    ...(hasSartOverride ? { sartBeacon: nextSartBeacon } : {}),
  };

  if (isDeeplyFrozen(base) && !containsNegativeZero(baseCompare)) {
    let identical = false;
    try {
      identical = fingerprint(baseCompare) === fingerprint(nextCompare);
    } catch {
      identical = false;
    }
    if (identical) {
      return base;
    }
  }

  const rootId = String(base.id).replace(/-custom-[0-9a-f]{8}$/, "");
  const suffix = fingerprint({ rootId, nextCompare }).slice(-8);

  const derived = {};
  const baseKeys = Object.keys(base);
  for (let i = 0; i < baseKeys.length; i++) {
    const k = baseKeys[i];
    if (isReservedKey(k)) {
      throw new TypeError("reserved key forbidden in base scenario");
    }
    derived[k] = cloneIfNotDeeplyFrozen(base[k]);
  }
  derived.id = `${rootId}-custom-${suffix}`;
  derived.seed = nextSeed;
  derived.ownship = nextOwn;
  derived.syntheticOwnship = nextSyntheticOwnship;
  if (hasWeatherOverride) derived.weather = nextWeather;
  if (hasBlindOverride) derived.blindSectors = nextBlindSectors;
  if (hasSartOverride) derived.sartBeacon = nextSartBeacon;

  return deepFreeze(derived);
}

/* ========================================================================== *
 * Deterministic Stress-Target Generators (105+ TT / 1000+ AIS)
 * ========================================================================== */

const STRESS_OPTS_ALLOW = makeAllowDict([
  "originLat", "originLon", "seed", "minRangeNm", "maxRangeNm",
  "mmsiStart", "aisEnabled", "radarVisible", "aisClass", "namePrefix",
]);

const STRESS_SHIP_TYPES = Object.freeze([70, 71, 80, 60, 30, 40]);

export function generateFar2127StressTargets(count, opts = {}) {
  if (!Number.isInteger(count) || count < 0 || count > 2000) {
    throw new RangeError("stress target count must be an integer in 0..2000");
  }
  const safeOpts = opts === undefined || opts === null ? {} : opts;
  assertSafePlainObject(safeOpts, STRESS_OPTS_ALLOW, "stress target options");

  const originLat = Object.hasOwn(safeOpts, "originLat")
    ? requireFiniteInRange(safeOpts.originLat, -85, 85, "originLat")
    : 11.2;
  const originLon = Object.hasOwn(safeOpts, "originLon")
    ? requireFiniteInRange(safeOpts.originLon, -180, 180, "originLon")
    : 109.5;
  const seed = Object.hasOwn(safeOpts, "seed")
    ? (typeof safeOpts.seed === "number" && Number.isSafeInteger(safeOpts.seed)
      ? cleanZero(safeOpts.seed)
      : (() => { throw new RangeError("seed must be safe integer"); })())
    : 21279;
  const minRangeNm = Object.hasOwn(safeOpts, "minRangeNm")
    ? requireFiniteInRange(safeOpts.minRangeNm, 0.2, 100, "minRangeNm")
    : 1.2;
  const maxRangeNm = Object.hasOwn(safeOpts, "maxRangeNm")
    ? requireFiniteInRange(safeOpts.maxRangeNm, minRangeNm, 120, "maxRangeNm")
    : Math.max(minRangeNm, 28.5);
  const mmsiStart = Object.hasOwn(safeOpts, "mmsiStart")
    ? (() => {
      if (!Number.isInteger(safeOpts.mmsiStart) || safeOpts.mmsiStart < 100000000 || safeOpts.mmsiStart > 999990000) {
        throw new RangeError("mmsiStart must be integer in 100000000..999990000");
      }
      return safeOpts.mmsiStart;
    })()
    : 574900001;
  const aisEnabled = Object.hasOwn(safeOpts, "aisEnabled")
    ? (typeof safeOpts.aisEnabled === "boolean" ? safeOpts.aisEnabled : (() => { throw new TypeError("aisEnabled must be boolean"); })())
    : true;
  const radarVisible = Object.hasOwn(safeOpts, "radarVisible")
    ? (typeof safeOpts.radarVisible === "boolean" ? safeOpts.radarVisible : (() => { throw new TypeError("radarVisible must be boolean"); })())
    : true;
  const aisClass = Object.hasOwn(safeOpts, "aisClass")
    ? (safeOpts.aisClass === null || safeOpts.aisClass === "A" || safeOpts.aisClass === "B" || safeOpts.aisClass === "ATON" || safeOpts.aisClass === "SART"
      ? safeOpts.aisClass
      : (() => { throw new TypeError("invalid aisClass"); })())
    : (aisEnabled ? "A" : null);
  const namePrefix = Object.hasOwn(safeOpts, "namePrefix")
    ? requireSafeString(safeOpts.namePrefix, 24, "namePrefix")
    : "STRESS SHIP";

  const sSeed = streamSeed(seed, FAR2127_STRESS_NOISE_STREAM);
  const spanNm = maxRangeNm - minRangeNm;
  const denom = Math.max(1, count);
  const out = new Array(count);

  for (let i = 0; i < count; i++) {
    const brgDeg = normalizeDeg360(i * 137.507764 + noise01(sSeed, i, 1) * 4.5);
    const rngNm = minRangeNm + ((i + noise01(sSeed, i, 2)) / denom) * spanNm;
    const pos = offsetLatLon(originLat, originLon, brgDeg, rngNm);
    const sogKn = round3(4 + noise01(sSeed, i, 3) * 14);
    const cogDeg = roundDeg360(noise01(sSeed, i, 4) * 360);
    const hdgDeg = roundDeg360(cogDeg + (noise01(sSeed, i, 5) - 0.5) * 2.0);
    const shipType = STRESS_SHIP_TYPES[i % STRESS_SHIP_TYPES.length];
    const sizeU = noise01(sSeed, i, 6);
    const lengthM = round3(25 + sizeU * 195);
    const beamM = round3(6 + sizeU * 26);
    const rcsSqm = radarVisible ? round3(120 + sizeU * 2280) : 0;
    const mmsi = String(mmsiStart + i);
    const seqTag = String(i + 1).padStart(4, "0");

    out[i] = {
      mmsi,
      name: `${namePrefix} ${seqTag}`,
      callSign: aisEnabled ? `3WS${String(i % 1000).padStart(3, "0")}` : "",
      navStatus: 0,
      shipType,
      lat: pos.lat,
      lon: pos.lon,
      sogKn,
      cogDeg,
      hdgDeg,
      rotDegPerMin: 0,
      lengthM,
      beamM,
      rcsSqm,
      aisEnabled,
      radarVisible,
      aisClass: aisEnabled ? aisClass : null,
      destination: aisEnabled ? "OPEN SEA" : "",
      draughtM: round3(2.5 + sizeU * 9.5),
      imo: aisEnabled && aisClass === "A" ? String(9500000 + i) : null,
    };
  }

  return deepFreeze(out);
}

export function applyFar2127StressFixture(
  scenario = FAR2127_OPEN_SEA_TRIAL_SCENARIO,
  fixtureName
) {
  const base = scenario === undefined || scenario === null
    ? FAR2127_OPEN_SEA_TRIAL_SCENARIO
    : scenario;
  if (
    !base ||
    typeof base !== "object" ||
    Array.isArray(base) ||
    typeof base.id !== "string" ||
    base.id.length === 0 ||
    !Number.isInteger(base.version) ||
    !Number.isSafeInteger(base.seed)
  ) {
    throw new TypeError("invalid scenario for stress fixture");
  }
  assertNoReservedKeysDeep(base);
  if (fixtureName !== "stress105Targets" && fixtureName !== "stress1000Ais") {
    const label = typeof fixtureName === "string" ? fixtureName : typeof fixtureName;
    throw new TypeError(`unsupported stress fixture: ${label}`);
  }

  const ownship = sanitizeBaseOwnship(base);
  const existingTraffic = Array.isArray(base.traffic) ? base.traffic : [];
  const usedMmsi = Object.create(null);
  let existingRadarWithin30 = 0;
  let existingAisCount = 0;

  for (let i = 0; i < existingTraffic.length; i++) {
    const t = existingTraffic[i];
    if (!t || typeof t !== "object") continue;
    if (typeof t.mmsi === "string" || typeof t.mmsi === "number") {
      usedMmsi[String(t.mmsi)] = true;
    }
    const rcsVal = typeof t.rcsSqm === "number"
      ? t.rcsSqm
      : (t.rcsSqm === undefined || t.rcsSqm === null ? 100 : NaN);
    const isRadar = t.radarVisible !== false && Number.isFinite(rcsVal) && rcsVal > 0;
    if (isRadar && typeof t.lat === "number" && Number.isFinite(t.lat) && typeof t.lon === "number" && Number.isFinite(t.lon)) {
      const enc = computeTargetEncounter(ownship, t);
      if (enc.rangeNm <= 30) existingRadarWithin30++;
    }
    if (t.aisEnabled !== false) existingAisCount++;
  }

  const is105 = fixtureName === "stress105Targets";
  const needed = is105
    ? Math.max(0, 105 - existingRadarWithin30)
    : Math.max(0, 1020 - existingAisCount);

  const generated = needed > 0
    ? generateFar2127StressTargets(needed, {
      originLat: ownship.lat,
      originLon: ownship.lon,
      seed: streamSeed(cleanZero(base.seed), fixtureName),
      minRangeNm: is105 ? 1.2 : 1.5,
      maxRangeNm: is105 ? 28.5 : 42.0,
      mmsiStart: is105 ? 574900001 : 574910001,
      aisEnabled: true,
      radarVisible: true,
      aisClass: "A",
      namePrefix: is105 ? "TT STRESS" : "AIS STRESS",
    })
    : [];

  let nextMmsiNum = is105 ? 574900001 : 574910001;
  const dedupedGenerated = generated.map(t => {
    let mmsi = t.mmsi;
    if (Object.hasOwn(usedMmsi, mmsi)) {
      while (Object.hasOwn(usedMmsi, String(nextMmsiNum))) {
        nextMmsiNum++;
      }
      mmsi = String(nextMmsiNum);
      nextMmsiNum++;
    }
    usedMmsi[mmsi] = true;
    return mmsi === t.mmsi ? t : { ...t, mmsi };
  });

  const baseRootId = String(base.id).replace(/-fixture-(stress105Targets|stress1000Ais)$/, "");
  const derived = {};
  const baseKeys = Object.keys(base);
  for (let i = 0; i < baseKeys.length; i++) {
    const k = baseKeys[i];
    if (isReservedKey(k)) {
      throw new TypeError("reserved key forbidden in base scenario");
    }
    if (k === "traffic") continue;
    derived[k] = cloneIfNotDeeplyFrozen(base[k]);
  }
  derived.id = `${baseRootId}-fixture-${fixtureName}`;
  derived.seed = cleanZero(base.seed);
  derived.ownship = ownship;
  if (Object.hasOwn(base, "syntheticOwnship") || Object.hasOwn(base, "ownship")) {
    derived.syntheticOwnship = {
      lat: ownship.lat,
      lon: ownship.lon,
      speedKn: ownship.sogKn,
      courseDeg: ownship.cogDeg,
      temperatureC: ownship.waterTempC,
    };
  }
  derived.traffic = [
    ...existingTraffic.map(item => cloneIfNotDeeplyFrozen(item)),
    ...dedupedGenerated,
  ];

  return deepFreeze(derived);
}
