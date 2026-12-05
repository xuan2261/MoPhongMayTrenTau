/**
 * FURUNO FAR-2127 Marine Radar — Pure Deterministic State Reducer,
 * Fail-Closed Settings Codec, SXGA Interactive Box Engine & Probe.
 *
 * PUBLIC REFERENCE / NOT HARDWARE VALIDATED / TRAINING ONLY.
 * Strictly pure, deterministic browser-safe ESM without DOM, Node builtins,
 * host clocks, randomness, or TypedArray/Map/Set/undefined/NaN/-0 in state or probe.
 */
import { fingerprint } from "../../core/protocol.mjs";
import {
  FAR2127_ID,
  FAR2127_PROFILE_REVISION,
  FAR2127_HOLD_THRESHOLDS_MS,
  FAR2127_RADAR_SPECS,
  FAR2127_RANGE_SETS,
  FAR2127_RANGE_UNITS,
  FAR2127_PULSE_ORDER,
  FAR2127_PRESENTATION_MODES,
  FAR2127_MOTION_MODES,
  FAR2127_SPEED_SOURCES,
  FAR2127_RCU_VARIANTS,
  FAR2127_PALETTE_IDS,
  FAR2127_ECHO_COLOR_IDS,
  FAR2127_SCREEN_GEOMETRY,
  FAR2127_SCREEN_BOX_MAP,
  FAR2127_PICTURE_PRESETS,
  FAR2127_FKEY_MACROS,
  FAR2127_DEFAULT_FKEY_ASSIGNMENTS,
  FAR2127_TRAIL_TIME_PRESETS,
  FAR2127_MAIN_MENU_TREE,
  FAR2127_PAST_POSN_INTERVALS,
  FAR2127_TARGET_LIST_SORT_KEYS,
  getFar2127Ranges,
  getFar2127RangeEntry,
  clampFar2127PulseForRange,
  cycleFar2127PulseForRange,
  getFar2127StabilizationMode,
  hitTestFar2127Screen,
  getFar2127PicturePreset,
  deepFreeze,
} from "./spec.mjs";
import {
  getFar2127ScenarioById,
  applyFar2127StressFixture,
} from "./scenarios.mjs";
import {
  evaluateFar2127PolarEchoGrid,
  isBearingInFar2127BlindSector,
} from "./radar-signal.mjs";
import {
  initialFar2127ArpaAisState,
  resolveEffectiveRadarGain,
  acquireFar2127ArpaTarget,
  cancelFar2127ArpaTarget,
  toggleFar2127RefTarget,
  stepFar2127ArpaAis,
  computeFar2127TrialManeuver,
  sortFar2127TargetList,
  encodeFar2127NmeaSentences,
  cycleFar2127VectorTimePreset,
  acknowledgeFar2127Alarm,
  configureFar2127WatchAlarm,
  resetFar2127WatchAlarm,
  configureFar2127AnchorWatch,
  updateFar2127ZoneConfig,
  setFar2127AisTargetState,
  setFar2127AisDisplayMode,
  setFar2127AisFilterRange,
  setFar2127FusionConfig,
  syncFar2127AisScaledOutlines,
  syncFar2127SpeedAndVectorState,
  reprojectFar2127PastPositions,
  selectFar2127TargetDataSlot,
  clearFar2127TargetDataSlot,
  clearFar2127RuntimeOnStandby,
  summarizeFar2127ArpaAisState,
  FAR2127_WATCH_INTERVALS_MIN,
} from "./arpa-ais.mjs";

/* ========================================================================== *
 * 1. Canonical Constants, Math & Prototype-Safe Helpers
 * ========================================================================== */

export const FAR2127_SETTINGS_STORAGE_KEY =
  "mophongmaytrentau.far2127.public-reference.settings.v1";
export const FAR2127_SETTINGS_SCHEMA_VERSION = 1;
const FAR2127_SETTINGS_MAX_BYTES = 16384;
const FAR2127_SETTINGS_PROFILE_CLASS = "PUBLIC_REFERENCE";
const FAR2127_MAX_DROP_MARKS = 40;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const RESERVED_KEYS = Object.freeze(["__proto__", "constructor", "prototype"]);
const MARK_TYPES = Object.freeze(["cross", "circle", "square", "danger", "anchorage"]);
const AIS_DISPLAY_CYCLE = Object.freeze(["ALL", "OFF", "FILT", "ACT_ONLY"]);
const GUARD_MODE_CYCLE = Object.freeze(["OFF", "IN", "OUT"]);
const TRIAL_MODE_CYCLE = Object.freeze(["OFF", "STATIC", "DYNAMIC"]);
const PI_SET_ORDER = Object.freeze(["PI1", "PI2", "PI3", "PI4"]);
const PI_LINE_COUNTS = Object.freeze([2, 3, 6]);
const WATCH_CHOICE_LABELS = Object.freeze(["OFF", "6m", "10m", "12m", "15m", "20m"]);
const WATCH_LABEL_TO_MIN = Object.freeze({
  OFF: 0,
  "6m": 6,
  "10m": 10,
  "12m": 12,
  "15m": 15,
  "20m": 20,
});
const WATCH_MIN_TO_LABEL = Object.freeze({
  0: "OFF",
  6: "6m",
  10: "10m",
  12: "12m",
  15: "15m",
  20: "20m",
});
const PICTURE_IDS = Object.freeze(FAR2127_PICTURE_PRESETS.map(p => p.id));
const TRAIL_TIME_IDS = Object.freeze(FAR2127_TRAIL_TIME_PRESETS.map(p => p.id));
const EXPECTED_ENVELOPE_KEY_SIG =
  "contentFingerprint|deviceId|profileClass|profileRevision|schemaVersion|settings";

function cleanZero(v) {
  return Object.is(v, -0) ? 0 : v;
}

function clamp(v, lo, hi) {
  const c = v < lo ? lo : v > hi ? hi : v;
  return cleanZero(c);
}

function round1(v) {
  return cleanZero(Math.round(v * 10) / 10);
}

function round2(v) {
  return cleanZero(Math.round(v * 100) / 100);
}

function round3(v) {
  return cleanZero(Math.round(v * 1000) / 1000);
}

function round4(v) {
  return cleanZero(Math.round(v * 10000) / 10000);
}

function round6(v) {
  return cleanZero(Math.round(v * 1000000) / 1000000);
}

function normalizeDeg360(deg) {
  if (!Number.isFinite(deg)) return 0;
  const n = ((deg % 360) + 360) % 360;
  return cleanZero(n >= 360 ? 0 : n);
}

function normalizeSignedDeg180(deg) {
  if (!Number.isFinite(deg)) return 0;
  let d = ((deg + 180) % 360 + 360) % 360 - 180;
  if (d <= -180) d += 360;
  return cleanZero(d);
}

function wrapLon180(lon) {
  if (!Number.isFinite(lon)) return 0;
  let w = ((lon + 180) % 360 + 360) % 360 - 180;
  if (w < -180) w += 360;
  return cleanZero(w);
}

function ownProp(obj, key) {
  return obj != null && Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function toNullProtoShallow(obj) {
  if (!obj || typeof obj !== "object") return obj;
  return Object.assign(Object.create(null), obj);
}

let cachedNullTrafficSrc = null;
let cachedNullTrafficOut = null;
let cachedNullLandSrc = null;
let cachedNullLandOut = null;

function isAllItemsFrozen(arr) {
  if (!Object.isFrozen(arr)) return false;
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    if (item && typeof item === "object" && !Object.isFrozen(item)) return false;
  }
  return true;
}

function toNullProtoRecordList(arr) {
  if (!Array.isArray(arr)) return undefined;
  const out = new Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    out[i] = item && typeof item === "object" && !Array.isArray(item)
      ? Object.assign(Object.create(null), item)
      : item;
  }
  return out;
}

function toFrozenNullProtoRecordList(arr) {
  const out = new Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    out[i] = item && typeof item === "object" && !Array.isArray(item)
      ? Object.freeze(Object.assign(Object.create(null), item))
      : item;
  }
  return Object.freeze(out);
}

function buildNullProtoSignalScenario(scenario) {
  if (!scenario || typeof scenario !== "object") return null;
  const out = Object.assign(Object.create(null), scenario);
  const rawWeather = ownProp(scenario, "weather");
  if (rawWeather && typeof rawWeather === "object" && !Array.isArray(rawWeather)) {
    const w = Object.assign(Object.create(null), rawWeather);
    const sq = ownProp(rawWeather, "rainSqualls");
    if (Array.isArray(sq)) w.rainSqualls = toNullProtoRecordList(sq);
    out.weather = w;
  } else {
    out.weather = Object.create(null);
  }
  const rawOwn = ownProp(scenario, "ownship");
  if (rawOwn && typeof rawOwn === "object") out.ownship = toNullProtoShallow(rawOwn);
  const rawSynOwn = ownProp(scenario, "syntheticOwnship");
  if (rawSynOwn && typeof rawSynOwn === "object") out.syntheticOwnship = toNullProtoShallow(rawSynOwn);
  const rawBlind = ownProp(scenario, "blindSectors");
  if (Array.isArray(rawBlind)) out.blindSectors = toNullProtoRecordList(rawBlind);
  const rawBuoys = ownProp(scenario, "buoys");
  if (Array.isArray(rawBuoys)) {
    const wrappedBuoys = new Array(rawBuoys.length);
    for (let i = 0; i < rawBuoys.length; i++) {
      const b = rawBuoys[i];
      if (!b || typeof b !== "object") {
        wrappedBuoys[i] = b;
      } else {
        const nb = Object.assign(Object.create(null), b);
        const rac = ownProp(b, "racon");
        if (rac && typeof rac === "object") nb.racon = toNullProtoShallow(rac);
        wrappedBuoys[i] = nb;
      }
    }
    out.buoys = wrappedBuoys;
  }
  const rawRacons = ownProp(scenario, "racons");
  if (Array.isArray(rawRacons)) out.racons = toNullProtoRecordList(rawRacons);
  const rawSarts = ownProp(scenario, "sartBeacons");
  if (Array.isArray(rawSarts)) out.sartBeacons = toNullProtoRecordList(rawSarts);
  const rawSart = ownProp(scenario, "sartBeacon");
  if (rawSart && typeof rawSart === "object") out.sartBeacon = toNullProtoShallow(rawSart);
  const rawSt1 = ownProp(scenario, "secondTraceSources");
  if (Array.isArray(rawSt1)) out.secondTraceSources = toNullProtoRecordList(rawSt1);
  const rawSt2 = ownProp(scenario, "secondTraceTargets");
  if (Array.isArray(rawSt2)) out.secondTraceTargets = toNullProtoRecordList(rawSt2);
  // Wrap scenario.traffic & scenario.landmasses into null-prototype records;
  // cache frozen arrays by reference so M1 landCache/trafficMetaCache keep O(1) hits.
  const rawTraffic = ownProp(scenario, "traffic");
  if (Array.isArray(rawTraffic)) {
    if (rawTraffic === cachedNullTrafficSrc || rawTraffic === cachedNullTrafficOut) {
      out.traffic = cachedNullTrafficOut;
    } else if (isAllItemsFrozen(rawTraffic)) {
      cachedNullTrafficSrc = rawTraffic;
      cachedNullTrafficOut = toFrozenNullProtoRecordList(rawTraffic);
      out.traffic = cachedNullTrafficOut;
    } else {
      out.traffic = toNullProtoRecordList(rawTraffic);
    }
  }
  const rawLandmasses = ownProp(scenario, "landmasses");
  if (Array.isArray(rawLandmasses)) {
    if (rawLandmasses === cachedNullLandSrc || rawLandmasses === cachedNullLandOut) {
      out.landmasses = cachedNullLandOut;
    } else if (isAllItemsFrozen(rawLandmasses)) {
      cachedNullLandSrc = rawLandmasses;
      cachedNullLandOut = toFrozenNullProtoRecordList(rawLandmasses);
      out.landmasses = cachedNullLandOut;
    } else {
      out.landmasses = toNullProtoRecordList(rawLandmasses);
    }
  }
  return out;
}

function buildNullProtoWorldState(worldState) {
  if (!worldState || typeof worldState !== "object") return null;
  const out = Object.assign(Object.create(null), worldState);
  const own = ownProp(worldState, "ownship");
  if (own && typeof own === "object") out.ownship = toNullProtoShallow(own);
  const tgts = ownProp(worldState, "targets");
  if (Array.isArray(tgts)) out.targets = toNullProtoRecordList(tgts);
  const buoys = ownProp(worldState, "buoys");
  if (Array.isArray(buoys)) out.buoys = toNullProtoRecordList(buoys);
  return out;
}

function buildNullProtoRadarState(radarState) {
  if (!radarState || typeof radarState !== "object") return null;
  const out = Object.assign(Object.create(null), radarState);
  const fix = ownProp(radarState, "fixtures");
  if (fix && typeof fix === "object") out.fixtures = toNullProtoShallow(fix);
  const bs = ownProp(radarState, "blindSectors");
  if (Array.isArray(bs)) out.blindSectors = toNullProtoRecordList(bs);
  const refSol = ownProp(radarState, "refSolution");
  if (refSol && typeof refSol === "object") out.refSolution = toNullProtoShallow(refSol);
  return out;
}

function roundDegInt360(deg) {
  const n = normalizeDeg360(deg);
  return n >= 359.5 ? 0 : Math.round(n);
}

function normalizeDeg360Round1(deg) {
  const r = round1(normalizeDeg360(deg));
  return r >= 360 ? 0 : cleanZero(r);
}

function normalizeDeg360Round2(deg) {
  const r = round2(normalizeDeg360(deg));
  return r >= 360 ? 0 : cleanZero(r);
}

function normalizeDeg360Round3(deg) {
  const r = round3(normalizeDeg360(deg));
  return r >= 360 ? 0 : cleanZero(r);
}

function exportPiBearingHalfDeg(deg) {
  const n = normalizeDeg360(deg);
  return cleanZero(n >= 359.75 ? 0 : round1(Math.round(n * 2) / 2));
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasReservedOwnKey(obj) {
  const keys = Reflect.ownKeys(obj);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (typeof k === "symbol") return true;
    if (RESERVED_KEYS.includes(k)) return true;
  }
  return false;
}

function utf8ByteLength(str) {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function assertCanonicalDenseArray(arr, label, maxLen = 256) {
  if (!Array.isArray(arr) || Object.getPrototypeOf(arr) !== Array.prototype) {
    throw new TypeError(`${label} must be a canonical plain array`);
  }
  if (arr.length > maxLen) {
    throw new RangeError(`${label} exceeds maximum length ${maxLen}`);
  }
  if (Reflect.ownKeys(arr).length !== arr.length + 1) {
    throw new TypeError(`${label} contains non-canonical array keys or symbols`);
  }
  for (let i = 0; i < arr.length; i++) {
    const desc = Object.getOwnPropertyDescriptor(arr, String(i));
    if (!desc || desc.enumerable !== true || !Object.hasOwn(desc, "value")) {
      throw new TypeError(`${label}[${i}] must be an own enumerable data element`);
    }
  }
}

function measureJsonStringUtf8Bytes(str, remainingBudget) {
  if (str.length + 2 > remainingBudget) {
    throw new RangeError("FAR-2127 settings exceeds 16384 byte ceiling");
  }
  let bytes = 2; // opening + closing quotes
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (
      code === 0x22 || code === 0x5c ||
      code === 0x08 || code === 0x0c ||
      code === 0x0a || code === 0x0d || code === 0x09
    ) {
      bytes += 2;
    } else if (code < 0x20) {
      bytes += 6; // \u00xx
    } else if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < str.length) {
        const next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i += 1;
        } else {
          bytes += 6; // lone high surrogate -> \ud8xx
        }
      } else {
        bytes += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6; // lone low surrogate -> \udcxx
    } else {
      bytes += 3;
    }
    if (bytes > remainingBudget) {
      throw new RangeError("FAR-2127 settings exceeds 16384 byte ceiling");
    }
  }
  return bytes;
}

function assertRawSettingsByteLimit(root, maxBytes = FAR2127_SETTINGS_MAX_BYTES) {
  let bytes = 0;
  const ancestors = new Set();
  function walk(node, depth) {
    if (depth > 8) {
      throw new TypeError("settings nesting depth exceeds limit");
    }
    if (node === null) {
      bytes += 4;
      if (bytes > maxBytes) throw new RangeError("FAR-2127 settings exceeds 16384 byte ceiling");
      return;
    }
    const t = typeof node;
    if (t === "boolean") {
      bytes += node ? 4 : 5;
      if (bytes > maxBytes) throw new RangeError("FAR-2127 settings exceeds 16384 byte ceiling");
      return;
    }
    if (t === "number") {
      if (!Number.isFinite(node) || Object.is(node, -0)) {
        throw new RangeError("non-finite or negative-zero number in settings");
      }
      bytes += String(node).length;
      if (bytes > maxBytes) throw new RangeError("FAR-2127 settings exceeds 16384 byte ceiling");
      return;
    }
    if (t === "string") {
      bytes += measureJsonStringUtf8Bytes(node, maxBytes - bytes);
      return;
    }
    if (t !== "object") {
      throw new TypeError(`unsupported value type in settings: ${t}`);
    }
    if (ancestors.has(node)) {
      throw new TypeError("cyclic reference forbidden in settings");
    }
    ancestors.add(node);
    try {
      if (Array.isArray(node)) {
        assertCanonicalDenseArray(node, "settings array", 256);
        bytes += 2;
        if (bytes > maxBytes) throw new RangeError("FAR-2127 settings exceeds 16384 byte ceiling");
        for (let i = 0; i < node.length; i++) {
          const desc = Object.getOwnPropertyDescriptor(node, String(i));
          if (i > 0) {
            bytes += 1;
            if (bytes > maxBytes) throw new RangeError("FAR-2127 settings exceeds 16384 byte ceiling");
          }
          walk(desc.value, depth + 1);
        }
        return;
      }
      if (!isPlainObject(node)) {
        throw new TypeError("non-plain object forbidden in settings");
      }
      if (Object.getOwnPropertySymbols(node).length > 0) {
        throw new TypeError("symbol keys forbidden in settings");
      }
      const keys = Object.getOwnPropertyNames(node);
      if (keys.length > 256) {
        throw new RangeError("settings key count exceeds allowlist limit");
      }
      bytes += 2;
      if (bytes > maxBytes) throw new RangeError("FAR-2127 settings exceeds 16384 byte ceiling");
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (RESERVED_KEYS.includes(k)) {
          throw new TypeError(`reserved key forbidden in settings: ${k}`);
        }
        const desc = Object.getOwnPropertyDescriptor(node, k);
        if (!desc || desc.enumerable !== true || !Object.hasOwn(desc, "value")) {
          throw new TypeError(`non-enumerable or accessor field forbidden: ${k}`);
        }
        if (i > 0) {
          bytes += 1;
          if (bytes > maxBytes) throw new RangeError("FAR-2127 settings exceeds 16384 byte ceiling");
        }
        bytes += measureJsonStringUtf8Bytes(k, maxBytes - bytes);
        bytes += 1;
        if (bytes > maxBytes) throw new RangeError("FAR-2127 settings exceeds 16384 byte ceiling");
        walk(desc.value, depth + 1);
      }
    } finally {
      ancestors.delete(node);
    }
  }
  walk(root, 0);
  return bytes;
}

function cycleList(list, current, delta = 1) {
  const idx = list.indexOf(current);
  const start = idx >= 0 ? idx : 0;
  const step = delta >= 0 ? 1 : -1;
  return list[(start + step + list.length) % list.length];
}

function clampOffsetVec(xFrac, yFrac, maxFrac) {
  const x = Number.isFinite(xFrac) ? cleanZero(xFrac) : 0;
  const y = Number.isFinite(yFrac) ? cleanZero(yFrac) : 0;
  const r = Math.hypot(x, y);
  if (r === 0) return { xFrac: 0, yFrac: 0 };
  if (r <= maxFrac) {
    const rx = round4(x);
    const ry = round4(y);
    if (Math.hypot(rx, ry) <= maxFrac) {
      return { xFrac: rx, yFrac: ry };
    }
    return {
      xFrac: cleanZero(Math.trunc(x * 10000) / 10000),
      yFrac: cleanZero(Math.trunc(y * 10000) / 10000),
    };
  }
  const scale = maxFrac / r;
  return {
    xFrac: cleanZero(Math.trunc(x * scale * 10000) / 10000),
    yFrac: cleanZero(Math.trunc(y * scale * 10000) / 10000),
  };
}

function normalizeChoiceLevel(val) {
  if (val === "OFF" || val === 0 || val === "0" || val === false || val === null || val === undefined) {
    return "OFF";
  }
  return String(val);
}

function emptySignalStats() {
  return {
    peakLevel: 0,
    sartModeActive: false,
    sartDotsRendered: 0,
    sartPeakLevel: 0,
    sartEnergy: 0,
    secondTraceCount: 0,
    azimuthFault: false,
    headlineFault: false,
    headlineShiftDeg: 0,
  };
}

function emptySignalSummary(tunePeakRatio = 0.98) {
  return {
    visibleContactCount: 0,
    shadowedTargetIds: [],
    sartActive: false,
    pmArcLevel: 0,
    tunePeakRatio: cleanZero(round4(tunePeakRatio)),
    blindSectorActive: false,
    stats: emptySignalStats(),
  };
}

/* ========================================================================== *
 * 2. Menu Order Index & Fail-Closed Settings Allowlist + Codec (E16)
 * ========================================================================== */

const _menuOrderIds = [];
const _allowlistRaw = {};
const _menuItemByKey = Object.create(null);

for (let g = 0; g < FAR2127_MAIN_MENU_TREE.length; g++) {
  const grp = FAR2127_MAIN_MENU_TREE[g];
  for (let i = 0; i < grp.items.length; i++) {
    const item = grp.items[i];
    _menuOrderIds.push(`${grp.id}.${item.key}`);
    _menuItemByKey[item.key] = item;
    if (item.type === "choice") {
      _allowlistRaw[item.key] = {
        type: "choice",
        choices: item.choices.slice(),
      };
    } else if (item.type === "number") {
      _allowlistRaw[item.key] = {
        type: "number",
        min: item.min,
        max: item.max,
        step: item.step,
        integer: Number.isInteger(item.step) && Number.isInteger(item.min) && Number.isInteger(item.max),
      };
    }
  }
}

// Add direct operational persistable settings + structured aliases (total 100 keys <= 256)
_allowlistRaw.gain = { type: "number", min: 0, max: 100, step: 1, integer: false };
_allowlistRaw.acSea = { type: "number", min: 0, max: 100, step: 1, integer: false };
_allowlistRaw.acRain = { type: "number", min: 0, max: 100, step: 1, integer: false };
_allowlistRaw.tune = { type: "number", min: 0, max: 100, step: 1, integer: false };
_allowlistRaw.rangeNm = {
  type: "number",
  min: 0.125,
  max: 120,
  step: 0.001,
  integer: false,
};
_allowlistRaw.offCenter = { type: "choice", choices: ["OFF", "ON"] };
_allowlistRaw.zoom = { type: "choice", choices: ["OFF", "ON"] };
_allowlistRaw.imoMode = { type: "boolean-imo" };
_allowlistRaw.pi = { type: "pi-sets" };
_allowlistRaw.radarMapEnabled = { type: "boolean-flag" };
_allowlistRaw.blindSectors = { type: "blind-sectors" };

export const FAR2127_MENU_ENTRY_ORDER_IDS = deepFreeze(_menuOrderIds);
export const FAR2127_SETTINGS_ALLOWLIST = deepFreeze(_allowlistRaw);
const ALLOWLIST_KEY_COUNT = Object.keys(FAR2127_SETTINGS_ALLOWLIST).length;

const ENVELOPE_META_KEYS = Object.freeze([
  "schemaVersion",
  "deviceId",
  "profileClass",
  "profileRevision",
  "contentFingerprint",
  "settings",
]);

const PI_SET_ALLOWED_KEYS = Object.freeze([
  "id",
  "enabled",
  "active",
  "bearingDeg",
  "bearing",
  "ref",
  "bearingRef",
  "orientation",
  "mode",
  "intervalNm",
  "spacingNm",
  "interval",
  "lengthNm",
  "length",
  "truncate",
]);

const BLIND_SECTOR_ALLOWED_KEYS = Object.freeze([
  "enabled",
  "startDeg",
  "endDeg",
  "relative",
  "attenuation",
]);

function isValidRangeForSet(rangeNm, rangeSet) {
  const table = getFar2127Ranges(rangeSet === "NON_IMO" ? "NON_IMO" : "IMO");
  for (let i = 0; i < table.length; i++) {
    if (Math.abs(table[i].nm - rangeNm) <= 1e-9) return true;
  }
  return false;
}

function normalizeChoiceSettingValue(key, spec, val) {
  let normVal = val;
  if (spec.choices.length === 2 && spec.choices[0] === "OFF" && spec.choices[1] === "ON") {
    if (val === true) normVal = "ON";
    else if (val === false) normVal = "OFF";
  } else if (typeof val === "number" && Number.isFinite(val) && !Object.is(val, -0) && Number.isInteger(val)) {
    const asStr = String(val);
    if (spec.choices.includes(asStr)) {
      normVal = asStr;
    } else if (val === 0 && spec.choices[0] === "OFF") {
      normVal = "OFF";
    } else if (key === "trailNarrow" && (val === 1 || val === 2)) {
      normVal = val === 1 ? "NARROW1" : "NARROW2";
    } else if (key === "osTrail" && (val === 1 || val === 2)) {
      normVal = String(val);
    }
  } else if (typeof val === "string") {
    if (key === "trailNarrow" && (val === "NARROW 1" || val === "NARROW 2")) {
      normVal = val === "NARROW 1" ? "NARROW1" : "NARROW2";
    } else if (key === "osTrail" && (val === "OS 1" || val === "OS 2")) {
      normVal = val === "OS 1" ? "1" : "2";
    }
  }
  if (typeof normVal !== "string" || !spec.choices.includes(normVal)) {
    throw new RangeError(`invalid choice for ${key}`);
  }
  return normVal;
}

function validatePiSetsObject(rawPi) {
  if (!isPlainObject(rawPi)) {
    throw new TypeError("pi must be a plain object");
  }
  if (Object.getOwnPropertySymbols(rawPi).length > 0 || hasReservedOwnKey(rawPi)) {
    throw new TypeError("reserved or symbol keys forbidden in pi");
  }
  const piKeys = Object.getOwnPropertyNames(rawPi);
  if (piKeys.length !== 1 || piKeys[0] !== "sets") {
    throw new TypeError("pi must contain only sets");
  }
  const setsDesc = Object.getOwnPropertyDescriptor(rawPi, "sets");
  if (!setsDesc || setsDesc.enumerable !== true || !Object.hasOwn(setsDesc, "value")) {
    throw new TypeError("pi.sets must be an enumerable own value");
  }
  const rawSets = setsDesc.value;
  assertCanonicalDenseArray(rawSets, "pi.sets", 4);
  if (rawSets.length !== 4) {
    throw new RangeError("pi.sets must be a 4-element array");
  }
  const refAliasKeys = ["ref", "bearingRef", "orientation", "mode"];
  const intAliasKeys = ["intervalNm", "spacingNm", "interval"];
  const lenAliasKeys = ["lengthNm", "length"];
  const cleanSets = [];
  for (let i = 0; i < 4; i++) {
    const item = Object.getOwnPropertyDescriptor(rawSets, String(i)).value;
    if (!isPlainObject(item) || Object.getOwnPropertySymbols(item).length > 0 || hasReservedOwnKey(item)) {
      throw new TypeError("pi.sets entry must be a clean plain object");
    }
    const itemKeys = Object.getOwnPropertyNames(item);
    for (let k = 0; k < itemKeys.length; k++) {
      const ik = itemKeys[k];
      if (!PI_SET_ALLOWED_KEYS.includes(ik)) {
        throw new TypeError(`unknown key in pi.sets[${i}]: ${ik}`);
      }
      const idesc = Object.getOwnPropertyDescriptor(item, ik);
      if (!idesc || idesc.enumerable !== true || !Object.hasOwn(idesc, "value")) {
        throw new TypeError(`non-enumerable or accessor key in pi.sets[${i}]: ${ik}`);
      }
    }
    if (Object.hasOwn(item, "id")) {
      if (item.id !== PI_SET_ORDER[i]) {
        throw new RangeError(`pi.sets[${i}].id must be ${PI_SET_ORDER[i]}`);
      }
    }
    const hasEnabled = Object.hasOwn(item, "enabled");
    const hasActive = Object.hasOwn(item, "active");
    let normEnabled = false;
    if (hasEnabled) {
      if (typeof item.enabled !== "boolean") {
        throw new RangeError(`pi.sets[${i}].enabled must be boolean`);
      }
      normEnabled = item.enabled;
    }
    if (hasActive) {
      if (typeof item.active !== "boolean") {
        throw new RangeError(`pi.sets[${i}].active must be boolean`);
      }
      if (hasEnabled && item.active !== normEnabled) {
        throw new RangeError(`pi.sets[${i}] conflicting enabled/active aliases`);
      }
      normEnabled = item.active;
    }
    const hasBearingDeg = Object.hasOwn(item, "bearingDeg");
    const hasBearing = Object.hasOwn(item, "bearing");
    let normBrg = 0;
    if (hasBearingDeg) {
      const v = item.bearingDeg;
      if (typeof v !== "number" || !Number.isFinite(v) || Object.is(v, -0) || v < 0 || v > 360) {
        throw new RangeError(`pi.sets[${i}].bearingDeg out of range`);
      }
      normBrg = v;
    }
    if (hasBearing) {
      const v = item.bearing;
      if (typeof v !== "number" || !Number.isFinite(v) || Object.is(v, -0) || v < 0 || v > 360) {
        throw new RangeError(`pi.sets[${i}].bearing out of range`);
      }
      if (hasBearingDeg && Math.abs(v - normBrg) > 1e-9) {
        throw new RangeError(`pi.sets[${i}] conflicting bearingDeg/bearing aliases`);
      }
      normBrg = v;
    }
    let normRef = null;
    for (let rk = 0; rk < refAliasKeys.length; rk++) {
      const ak = refAliasKeys[rk];
      if (!Object.hasOwn(item, ak)) continue;
      const rawR = item[ak];
      if (typeof rawR !== "string" || rawR.length > 16) {
        throw new RangeError(`pi.sets[${i}].${ak} invalid`);
      }
      const u = rawR.trim().toUpperCase();
      let parsedR;
      if (u === "T" || u === "TRUE") parsedR = "T";
      else if (u === "R" || u === "REL") parsedR = "R";
      else throw new RangeError(`pi.sets[${i}].${ak} invalid`);
      if (normRef !== null && parsedR !== normRef) {
        throw new RangeError(`pi.sets[${i}] conflicting ref aliases`);
      }
      normRef = parsedR;
    }
    if (normRef === null) normRef = "T";
    let normInt = null;
    for (let ik = 0; ik < intAliasKeys.length; ik++) {
      const ak = intAliasKeys[ik];
      if (!Object.hasOwn(item, ak)) continue;
      const v = item[ak];
      if (typeof v !== "number" || !Number.isFinite(v) || Object.is(v, -0) || v < 0.05 || v > 24.0) {
        throw new RangeError(`pi.sets[${i}].${ak} out of range`);
      }
      if (normInt !== null && Math.abs(v - normInt) > 1e-9) {
        throw new RangeError(`pi.sets[${i}] conflicting intervalNm aliases`);
      }
      normInt = v;
    }
    if (normInt === null) normInt = 0.5;
    let normLen = null;
    for (let lk = 0; lk < lenAliasKeys.length; lk++) {
      const ak = lenAliasKeys[lk];
      if (!Object.hasOwn(item, ak)) continue;
      const v = item[ak];
      if (typeof v !== "number" || !Number.isFinite(v) || Object.is(v, -0) || v < 0.1 || v > 96.0) {
        throw new RangeError(`pi.sets[${i}].${ak} out of range`);
      }
      if (normLen !== null && Math.abs(v - normLen) > 1e-9) {
        throw new RangeError(`pi.sets[${i}] conflicting lengthNm aliases`);
      }
      normLen = v;
    }
    if (normLen === null) normLen = 6;
    const rawTrunc = Object.hasOwn(item, "truncate") ? item.truncate : false;
    if (typeof rawTrunc !== "boolean") {
      throw new RangeError(`pi.sets[${i}].truncate must be boolean`);
    }
    cleanSets.push({
      enabled: normEnabled,
      bearingDeg: normalizeDeg360Round1(normBrg),
      ref: normRef,
      intervalNm: cleanZero(round2(normInt)),
      lengthNm: cleanZero(round2(normLen)),
      truncate: rawTrunc,
    });
  }
  return { sets: cleanSets };
}

function validateBlindSectorsArray(rawList) {
  assertCanonicalDenseArray(rawList, "blindSectors", FAR2127_RADAR_SPECS.maxBlindSectors);
  const maxSpan = FAR2127_RADAR_SPECS.maxBlindSectorSpanDeg;
  const out = [];
  for (let i = 0; i < rawList.length; i++) {
    const sec = Object.getOwnPropertyDescriptor(rawList, String(i)).value;
    if (!isPlainObject(sec) || Object.getOwnPropertySymbols(sec).length > 0 || hasReservedOwnKey(sec)) {
      throw new TypeError("blindSector entry must be a clean plain object");
    }
    const secKeys = Object.getOwnPropertyNames(sec);
    for (let k = 0; k < secKeys.length; k++) {
      const sk = secKeys[k];
      if (!BLIND_SECTOR_ALLOWED_KEYS.includes(sk)) {
        throw new TypeError(`unknown key in blindSectors[${i}]: ${sk}`);
      }
      const sdesc = Object.getOwnPropertyDescriptor(sec, sk);
      if (!sdesc || sdesc.enumerable !== true || !Object.hasOwn(sdesc, "value")) {
        throw new TypeError(`non-enumerable or accessor key in blindSectors[${i}]: ${sk}`);
      }
    }
    const enabled = Object.hasOwn(sec, "enabled") ? sec.enabled : true;
    if (typeof enabled !== "boolean") {
      throw new RangeError(`blindSectors[${i}].enabled must be boolean`);
    }
    const startDeg = ownProp(sec, "startDeg");
    const endDeg = ownProp(sec, "endDeg");
    if (typeof startDeg !== "number" || !Number.isFinite(startDeg) || Object.is(startDeg, -0) || startDeg < 0 || startDeg > 360) {
      throw new RangeError(`blindSectors[${i}].startDeg out of range`);
    }
    if (typeof endDeg !== "number" || !Number.isFinite(endDeg) || Object.is(endDeg, -0) || endDeg < 0 || endDeg > 360) {
      throw new RangeError(`blindSectors[${i}].endDeg out of range`);
    }
    const rawDiff = endDeg - startDeg;
    const rawSpan = Math.abs(rawDiff) >= 360 - 1e-9 ? 360 : ((rawDiff % 360) + 360) % 360;
    if (rawSpan > maxSpan + 1e-9) {
      throw new RangeError(`blindSectors[${i}] span exceeds ${maxSpan} deg maximum`);
    }
    const normStart = normalizeDeg360Round1(startDeg);
    const normEnd = normalizeDeg360Round1(endDeg);
    const normSpan = ((normEnd - normStart) % 360 + 360) % 360;
    if (normSpan > maxSpan + 1e-9) {
      throw new RangeError(`blindSectors[${i}] span exceeds ${maxSpan} deg maximum`);
    }
    const entry = {
      enabled,
      startDeg: normStart,
      endDeg: normEnd,
    };
    if (Object.hasOwn(sec, "relative")) {
      if (typeof sec.relative !== "boolean") {
        throw new RangeError(`blindSectors[${i}].relative must be boolean`);
      }
      entry.relative = sec.relative;
    }
    if (Object.hasOwn(sec, "attenuation")) {
      if (typeof sec.attenuation !== "number" || !Number.isFinite(sec.attenuation) || Object.is(sec.attenuation, -0) || sec.attenuation < 0 || sec.attenuation > 1) {
        throw new RangeError(`blindSectors[${i}].attenuation out of range`);
      }
      entry.attenuation = cleanZero(sec.attenuation);
    }
    out.push(entry);
  }
  return out;
}

function validateFar2127Settings(raw, options = null) {
  const forEncode = ownProp(options, "forEncode") === true;
  if (!isPlainObject(raw)) {
    throw new TypeError("settings must be a plain object");
  }
  assertRawSettingsByteLimit(raw, FAR2127_SETTINGS_MAX_BYTES);
  if (Object.getOwnPropertySymbols(raw).length > 0) {
    throw new TypeError("symbol keys forbidden in settings");
  }
  const ownNames = Object.getOwnPropertyNames(raw);
  if (ownNames.length === 0) {
    throw new RangeError("settings must contain at least one allowlisted key");
  }
  if (ownNames.length > ALLOWLIST_KEY_COUNT || ownNames.length > 256) {
    throw new RangeError("settings key count exceeds allowlist limit");
  }

  const cleanNull = Object.create(null);
  for (let i = 0; i < ownNames.length; i++) {
    const key = ownNames[i];
    if (RESERVED_KEYS.includes(key)) {
      throw new TypeError(`reserved key forbidden in settings: ${key}`);
    }
    const desc = Object.getOwnPropertyDescriptor(raw, key);
    if (!desc || desc.enumerable !== true || !Object.hasOwn(desc, "value")) {
      throw new TypeError(`non-enumerable or accessor field forbidden: ${key}`);
    }
    if (!Object.hasOwn(FAR2127_SETTINGS_ALLOWLIST, key)) {
      throw new TypeError(`unknown setting key: ${key}`);
    }
    const spec = FAR2127_SETTINGS_ALLOWLIST[key];
    const val = desc.value;

    if (spec.type === "choice") {
      const normVal = normalizeChoiceSettingValue(key, spec, val);
      if (key === "sartMode" && normVal === "ON" && forEncode) {
        throw new RangeError("transient sartMode cannot be persisted as ON");
      }
      cleanNull[key] = normVal;
    } else if (spec.type === "number") {
      if (typeof val !== "number" || !Number.isFinite(val)) {
        throw new RangeError(`invalid numeric value for ${key}`);
      }
      if (Object.is(val, -0)) {
        throw new RangeError(`negative zero forbidden for ${key}`);
      }
      if (val < spec.min || val > spec.max) {
        throw new RangeError(`out-of-range value for ${key}`);
      }
      if (spec.integer && !Number.isInteger(val)) {
        throw new RangeError(`integer required for ${key}`);
      }
      cleanNull[key] = cleanZero(val);
    } else if (spec.type === "boolean-imo") {
      if (typeof val === "boolean") {
        cleanNull[key] = val;
      } else if (typeof val === "string") {
        if (val.length > 16) {
          throw new RangeError(`invalid imoMode value for ${key}`);
        }
        const up = val.trim().toUpperCase();
        if (up === "IMO" || up === "ON" || up === "TRUE") cleanNull[key] = true;
        else if (up === "NON_IMO" || up === "NON-IMO" || up === "OFF" || up === "FALSE") cleanNull[key] = false;
        else throw new RangeError(`invalid imoMode value: ${val}`);
      } else {
        throw new RangeError(`invalid imoMode value for ${key}`);
      }
    } else if (spec.type === "boolean-flag") {
      if (typeof val === "boolean") {
        cleanNull[key] = val;
      } else if (val === "ON") {
        cleanNull[key] = true;
      } else if (val === "OFF") {
        cleanNull[key] = false;
      } else {
        throw new RangeError(`invalid boolean flag value for ${key}`);
      }
    } else if (spec.type === "pi-sets") {
      cleanNull[key] = validatePiSetsObject(val);
    } else if (spec.type === "blind-sectors") {
      cleanNull[key] = validateBlindSectorsArray(val);
    }
  }

  // Cross-field invariants (fail-closed & Object.prototype pollution immune)
  const hasRangeSet = cleanNull.rangeSet !== undefined;
  const hasImoMode = cleanNull.imoMode !== undefined;
  const imoRangeSet = hasImoMode ? (cleanNull.imoMode ? "IMO" : "NON_IMO") : null;
  if (forEncode && hasRangeSet && hasImoMode && cleanNull.rangeSet !== imoRangeSet) {
    throw new RangeError("conflicting rangeSet and imoMode cannot be encoded");
  }
  const effRangeSet = hasRangeSet ? cleanNull.rangeSet : (imoRangeSet ?? "IMO");
  const rangeSetDisagrees = !forEncode && hasRangeSet && hasImoMode && cleanNull.rangeSet !== imoRangeSet;
  const effRangeNm = cleanNull.rangeNm !== undefined ? cleanNull.rangeNm : FAR2127_RADAR_SPECS.defaultRangeNm;
  if (cleanNull.rangeNm !== undefined) {
    const validForEff = isValidRangeForSet(cleanNull.rangeNm, effRangeSet);
    const validForAlt = rangeSetDisagrees && isValidRangeForSet(cleanNull.rangeNm, imoRangeSet);
    if (!validForEff && !validForAlt) {
      throw new RangeError(`rangeNm ${cleanNull.rangeNm} invalid for rangeSet ${effRangeSet}`);
    }
  }
  if (cleanNull.pulseLength !== undefined) {
    const clamped = clampFar2127PulseForRange(effRangeNm, cleanNull.pulseLength);
    if (clamped !== cleanNull.pulseLength) {
      throw new RangeError(`pulseLength ${cleanNull.pulseLength} disallowed at range ${effRangeNm} NM`);
    }
  }

  const g1In = cleanNull.guard1InnerNm !== undefined ? cleanNull.guard1InnerNm : 1.5;
  const g1Out = cleanNull.guard1OuterNm !== undefined ? cleanNull.guard1OuterNm : 3.0;
  if (g1In > g1Out - 0.05 + 1e-9) {
    throw new RangeError("guard1InnerNm must be strictly less than guard1OuterNm");
  }
  const g2In = cleanNull.guard2InnerNm !== undefined ? cleanNull.guard2InnerNm : 3.0;
  const g2Out = cleanNull.guard2OuterNm !== undefined ? cleanNull.guard2OuterNm : 6.0;
  if (g2In > g2Out - 0.05 + 1e-9) {
    throw new RangeError("guard2InnerNm must be strictly less than guard2OuterNm");
  }

  const effMotion = cleanNull.motionMode !== undefined ? cleanNull.motionMode : "RM";
  const effOffCenter = cleanNull.offCenter !== undefined ? cleanNull.offCenter : "OFF";
  const effZoom = cleanNull.zoom !== undefined ? cleanNull.zoom : "OFF";
  if (effMotion === "TM" && effOffCenter === "ON") {
    throw new RangeError("offCenter cannot be ON in TM motionMode");
  }
  if (effMotion === "TM" && effZoom === "ON") {
    throw new RangeError("zoom cannot be ON in TM motionMode");
  }
  if (effOffCenter === "ON" && effZoom === "ON") {
    throw new RangeError("offCenter and zoom are mutually exclusive");
  }
  if (effZoom === "ON" && effRangeNm <= 0.125 + 1e-9) {
    throw new RangeError("zoom cannot be ON at 0.125 NM");
  }

  const maxRangeForSet = (effRangeSet === "NON_IMO" || (rangeSetDisagrees && imoRangeSet === "NON_IMO")) ? 120 : 96;
  if (effOffCenter === "ON" && effRangeNm >= maxRangeForSet - 1e-9) {
    throw new RangeError("offCenter cannot be ON at maximum range");
  }

  return { ...cleanNull };
}

function isDeviceStateObject(obj) {
  if (!isPlainObject(obj) || Object.getOwnPropertySymbols(obj).length > 0 || hasReservedOwnKey(obj)) {
    return false;
  }
  const pDesc = Object.getOwnPropertyDescriptor(obj, "powerState");
  const dDesc = Object.getOwnPropertyDescriptor(obj, "dsp");
  const aDesc = Object.getOwnPropertyDescriptor(obj, "arpaAis");
  return Boolean(
    pDesc && pDesc.enumerable === true && Object.hasOwn(pDesc, "value") &&
    dDesc && dDesc.enumerable === true && Object.hasOwn(dDesc, "value") && isPlainObject(dDesc.value) &&
    aDesc && aDesc.enumerable === true && Object.hasOwn(aDesc, "value") && isPlainObject(aDesc.value)
  );
}

function extractSettingsFromDeviceState(state) {
  const aa = state.arpaAis;
  const activePiKey = state.pi.activeSet !== "OFF" ? state.pi.activeSet : (state.pi.lastActiveSet || "PI1");
  const activePiObj = Object.hasOwn(state.pi.sets, activePiKey) ? state.pi.sets[activePiKey] : state.pi.sets.PI1;
  const watchLabel = Object.hasOwn(WATCH_MIN_TO_LABEL, aa.watchAlarm.intervalMin)
    ? WATCH_MIN_TO_LABEL[aa.watchAlarm.intervalMin]
    : "OFF";
  const rawRangeNm = state.dsp.sartMode && state.dsp.sartSavedDsp
    ? state.dsp.sartSavedDsp.rangeNm
    : state.rangeNm;
  const effRangeNm = getFar2127RangeEntry(rawRangeNm, state.rangeSet).nm;
  const effPulse = clampFar2127PulseForRange(
    effRangeNm,
    state.dsp.sartMode && state.dsp.sartSavedDsp
      ? state.dsp.sartSavedDsp.pulseLength
      : state.pulseLength
  );
  const srcDsp = state.dsp.sartMode && state.dsp.sartSavedDsp ? state.dsp.sartSavedDsp : state.dsp;
  const vecMin = aa.vectorTimeMin < 1 ? 1 : Math.round(clamp(aa.vectorTimeMin, 1, 60));

  return {
    picturePreset: srcDsp.picturePreset,
    ir: srcDsp.ir,
    es: srcDsp.es,
    eav: srcDsp.eav,
    noiseRej: srcDsp.noiseRej,
    secondEchoRej: srcDsp.secondEchoRej,
    wiper: srcDsp.wiper,
    sartMode: "OFF",
    pulseLength: effPulse,
    tuneMode: srcDsp.tuneMode,
    seaAutoMode: srcDsp.seaAutoMode,
    rainAutoMode: srcDsp.rainAutoMode,
    piActiveSet: state.pi.activeSet,
    piLineCount: String(state.pi.lineCount),
    piBearingRef: activePiObj.bearingRef,
    piIntervalNm: round2(clamp(activePiObj.intervalNm, 0.05, 24.0)),
    piBearingDeg: exportPiBearingHalfDeg(activePiObj.bearingDeg),
    pi: {
      sets: PI_SET_ORDER.map(id => {
        const ps = state.pi.sets[id];
        return {
          enabled: Boolean(ps.enabled),
          bearingDeg: normalizeDeg360Round1(ps.bearingDeg),
          ref: ps.bearingRef === "R" ? "R" : "T",
          intervalNm: cleanZero(round2(clamp(ps.intervalNm, 0.05, 24.0))),
          lengthNm: cleanZero(round2(clamp(ps.lengthNm, 0.1, 96.0))),
          truncate: Boolean(ps.truncate),
        };
      }),
    },
    cursorSize: state.cursor.size,
    ownShipMark: state.ownShipMark,
    sternMark: state.sternMark ? "ON" : "OFF",
    eblOffsetRef: state.eblOffset.ref,
    originMarkMode: state.originMarkMode,
    guard1Mode: aa.guard1.mode,
    guard1InnerNm: round3(clamp(aa.guard1.innerNm, 0.1, 48.0)),
    guard1OuterNm: round3(Math.max(clamp(aa.guard1.outerNm, 0.2, 64.0), round3(clamp(aa.guard1.innerNm, 0.1, 48.0)) + 0.05)),
    guard1StartBrg: Math.round(clamp(normalizeDeg360(aa.guard1.startBrgDeg) >= 359.5 ? 0 : normalizeDeg360(aa.guard1.startBrgDeg), 0, 359)),
    guard1EndBrg: Math.round(clamp(normalizeDeg360(aa.guard1.endBrgDeg) >= 359.5 ? 0 : normalizeDeg360(aa.guard1.endBrgDeg), 0, 359)),
    guard1Level: String(clamp(Math.round(aa.guard1.level), 1, 4)),
    guard2Mode: aa.guard2.mode,
    guard2InnerNm: round3(clamp(aa.guard2.innerNm, 0.1, 48.0)),
    guard2OuterNm: round3(Math.max(clamp(aa.guard2.outerNm, 0.2, 64.0), round3(clamp(aa.guard2.innerNm, 0.1, 48.0)) + 0.05)),
    guard2Level: String(clamp(Math.round(aa.guard2.level), 1, 4)),
    watchAlarmIntervalMin: watchLabel,
    anchorWatchMode: aa.anchorWatch.enabled ? "ON" : "OFF",
    anchorWatchRadiusNm: round2(clamp(aa.anchorWatch.radiusNm, 0.05, 5.0)),
    alarmAudioLevel: state.alarmAudioLevel,
    vectorMode: aa.vectorMode,
    vectorTimeMin: vecMin,
    cpaAlarmOn: aa.cpaAlarmOn ? "ON" : "OFF",
    cpaLimitNm: round1(clamp(aa.cpaLimitNm, 0.1, 20.0)),
    tcpaLimitMin: Math.round(clamp(aa.tcpaLimitMin, 1, 99)),
    pastPosnInterval: aa.pastPosnInterval,
    pastPosnPoints: String(aa.pastPosnPoints === 10 ? 10 : 5),
    az1Active: aa.az1.enabled ? "ON" : "OFF",
    az2Active: aa.az2.enabled ? "ON" : "OFF",
    trialMode: aa.trial.mode,
    trialCourseDeg: Math.round(clamp(normalizeDeg360(aa.trial.trialCourseDeg) >= 359.5 ? 0 : normalizeDeg360(aa.trial.trialCourseDeg), 0, 359)),
    trialSpeedKn: round1(clamp(aa.trial.trialSpeedKn, 0, 40)),
    trialDelayMin: Math.round(clamp(aa.trial.delayMin, 0, 30)),
    aisDisplayMode: aa.ais.displayMode,
    aisFilterRangeNm: Math.round(clamp(aa.ais.filterRangeNm, 1, 96)),
    aisCpaAlarmOn: aa.ais.cpaAlarmOn ? "ON" : "OFF",
    fusionEnabled: aa.fusion.enabled ? "ON" : "OFF",
    fusionPriority: aa.fusion.priority,
    targetListSort: aa.targetListSort,
    trailMode: state.trails.mode,
    trailTime: state.trails.time,
    trailNarrow: state.trails.narrow,
    osTrail: state.trails.osTrail,
    radarMapDisplay: state.radarMap.displayOn ? "ON" : "OFF",
    radarMapEnabled: Boolean(state.radarMap.displayOn),
    navLinesDisplay: state.radarMap.navLinesOn ? "ON" : "OFF",
    waypointsDisplay: state.radarMap.waypointsOn ? "ON" : "OFF",
    presentationMode: state.presentationMode,
    motionMode: state.motionMode,
    speedSource: state.speedSource,
    manualSpeedKn: round1(clamp(state.manualSpeedKn, 0, 99.9)),
    setDeg: Math.round(clamp(normalizeDeg360(state.setDeg) >= 359.5 ? 0 : normalizeDeg360(state.setDeg), 0, 359)),
    driftKn: round1(clamp(state.driftKn, 0, 9.9)),
    rangeSet: state.rangeSet,
    imoMode: state.rangeSet === "IMO",
    rangeUnit: state.rangeUnit,
    ringsOn: state.ringsOn ? "ON" : "OFF",
    f1Macro: state.fKeyAssignments.f1,
    f2Macro: state.fKeyAssignments.f2,
    f3Macro: state.fKeyAssignments.f3,
    f4Macro: state.fKeyAssignments.f4,
    rcuVariant: state.rcuVariant,
    language: state.language,
    radiatorType: state.antennaType,
    antennaRpm: String(state.antennaRpm),
    blindSectors: Array.isArray(state.blindSectors)
      ? state.blindSectors.map(sec => ({
        enabled: Boolean(sec.enabled),
        startDeg: normalizeDeg360Round1(sec.startDeg),
        endDeg: normalizeDeg360Round1(sec.endDeg),
        ...(Object.hasOwn(sec, "relative") ? { relative: Boolean(sec.relative) } : {}),
        ...(Object.hasOwn(sec, "attenuation") ? { attenuation: cleanZero(sec.attenuation) } : {}),
      }))
      : [],
    blindSector1On: state.blindSector1On ? "ON" : "OFF",
    blindSector2On: state.blindSector2On ? "ON" : "OFF",
    colorPalette: state.paletteId,
    echoColor: state.echoColor,
    screenBrillPct: Math.round(clamp(state.brill.screenPct, 20, 100)),
    panelDimmerPct: Math.round(clamp(state.panelDimmer, 0, 100)),
    ringsBrillPct: Math.round(clamp(state.brill.ringsPct, 0, 100)),
    hlBrillPct: Math.round(clamp(state.brill.hlPct, 20, 100)),
    marksBrillPct: Math.round(clamp(state.brill.marksPct, 20, 100)),
    pm31Mode: state.pm31.active ? "ON" : "OFF",
    gain: round1(clamp(srcDsp.gain, 0, 100)),
    acSea: round1(clamp(srcDsp.acSea, 0, 100)),
    acRain: round1(clamp(srcDsp.acRain, 0, 100)),
    tune: round1(clamp(srcDsp.tune, 0, 100)),
    rangeNm: effRangeNm,
    offCenter: (state.offCenter.active && state.motionMode !== "TM" && !state.zoom.active && effRangeNm < (state.rangeSet === "NON_IMO" ? 120 : 96) - 1e-9) ? "ON" : "OFF",
    zoom: (state.zoom.active && state.motionMode !== "TM" && effRangeNm > 0.125 + 1e-9) ? "ON" : "OFF",
  };
}

export function encodeFar2127Settings(settingsOrDeviceState) {
  const source = isDeviceStateObject(settingsOrDeviceState)
    ? extractSettingsFromDeviceState(settingsOrDeviceState)
    : settingsOrDeviceState;
  const clean = validateFar2127Settings(source, { forEncode: true });
  const body = {
    schemaVersion: FAR2127_SETTINGS_SCHEMA_VERSION,
    deviceId: FAR2127_ID,
    profileClass: FAR2127_SETTINGS_PROFILE_CLASS,
    profileRevision: FAR2127_PROFILE_REVISION,
    settings: clean,
  };
  const envelope = {
    ...body,
    contentFingerprint: fingerprint(body),
  };
  const serialized = JSON.stringify(envelope);
  if (utf8ByteLength(serialized) > FAR2127_SETTINGS_MAX_BYTES) {
    throw new RangeError("encoded FAR-2127 settings exceeds 16384 byte ceiling");
  }
  return serialized;
}

function verifySignedEnvelopeObject(parsed) {
  if (!isPlainObject(parsed)) return null;
  if (Object.getOwnPropertySymbols(parsed).length > 0 || hasReservedOwnKey(parsed)) return null;

  const ownNames = Object.getOwnPropertyNames(parsed);
  const keySig = ownNames.slice().sort().join("|");
  if (keySig !== EXPECTED_ENVELOPE_KEY_SIG) return null;

  for (let i = 0; i < ownNames.length; i++) {
    const desc = Object.getOwnPropertyDescriptor(parsed, ownNames[i]);
    if (!desc || desc.enumerable !== true || !Object.hasOwn(desc, "value")) return null;
  }

  // Enforce <= 16384 UTF-8 bytes getter-free on BOTH string-parsed and direct JS envelope objects
  assertRawSettingsByteLimit(parsed, FAR2127_SETTINGS_MAX_BYTES);

  if (parsed.schemaVersion !== FAR2127_SETTINGS_SCHEMA_VERSION) return null;
  if (parsed.deviceId !== FAR2127_ID) return null;
  if (parsed.profileClass !== FAR2127_SETTINGS_PROFILE_CLASS) return null;
  if (parsed.profileRevision !== FAR2127_PROFILE_REVISION) return null;
  if (typeof parsed.contentFingerprint !== "string" || parsed.contentFingerprint.length === 0) {
    return null;
  }

  // Validate first so parsed.settings is guaranteed canonical-structure, getter-free, JSON-safe
  const cleanSettings = validateFar2127Settings(parsed.settings, { forEncode: false });
  // Compute fingerprint strictly over EXACT RAW parsed.settings (NOT post-normalization cleanSettings!)
  const rawBody = {
    schemaVersion: parsed.schemaVersion,
    deviceId: parsed.deviceId,
    profileClass: parsed.profileClass,
    profileRevision: parsed.profileRevision,
    settings: parsed.settings,
  };
  if (parsed.contentFingerprint !== fingerprint(rawBody)) return null;

  return cleanSettings;
}

export function decodeFar2127Settings(rawPayload) {
  try {
    if (typeof rawPayload === "string") {
      if (rawPayload.length === 0 || rawPayload.length > FAR2127_SETTINGS_MAX_BYTES) return null;
      if (utf8ByteLength(rawPayload) > FAR2127_SETTINGS_MAX_BYTES) return null;
      const parsed = JSON.parse(rawPayload);
      return verifySignedEnvelopeObject(parsed);
    }
    if (isPlainObject(rawPayload)) {
      if (Object.getOwnPropertySymbols(rawPayload).length > 0 || hasReservedOwnKey(rawPayload)) {
        return null;
      }
      let hasEnvelopeKey = false;
      for (let i = 0; i < ENVELOPE_META_KEYS.length; i++) {
        if (Object.hasOwn(rawPayload, ENVELOPE_META_KEYS[i])) {
          hasEnvelopeKey = true;
          break;
        }
      }
      if (hasEnvelopeKey) {
        return verifySignedEnvelopeObject(rawPayload);
      }
      const cleanSettings = validateFar2127Settings(rawPayload, { forEncode: false });
      const serialized = JSON.stringify(cleanSettings);
      if (utf8ByteLength(serialized) > FAR2127_SETTINGS_MAX_BYTES) return null;
      return cleanSettings;
    }
    return null;
  } catch {
    return null;
  }
}

/* ========================================================================== *
 * 3. Initial Canonical Device State
 * ========================================================================== */

export function initialFar2127State() {
  return {
    // Power & Timers
    powerState: "off",
    warmupRemainingSec: 0,
    onTimeSec: 0,
    txTimeSec: 0,
    sweepAzimuthDeg: 0,

    // Control Unit & Antenna Hardware
    rcuVariant: FAR2127_RADAR_SPECS.defaultController,
    antennaType: FAR2127_RADAR_SPECS.defaultRadiator,
    antennaRpm: FAR2127_RADAR_SPECS.defaultRpm,
    blindSectors: null,
    blindSector1On: true,
    blindSector2On: true,

    // Range & Pulse
    rangeSet: "IMO",
    rangeUnit: "NM",
    rangeNm: FAR2127_RADAR_SPECS.defaultRangeNm,
    pulseLength: "M2",
    ringsOn: true,
    hlOffHeld: false,

    // Presentation, Motion & Stabilization
    presentationMode: "HU",
    motionMode: "RM",
    cuLockedHeadingDeg: 0,
    tmOriginNm: { xNm: 0, yNm: 0, xFrac: 0, yFrac: 0 },
    tmResetCount: 0,
    speedSource: "LOG",
    manualSpeedKn: 0,
    setDeg: 0,
    driftKn: 0,
    effectiveModes: {
      presentationMode: "HU",
      motionMode: "RM",
      speedSource: "LOG",
      stabilizationMode: "SEA STAB",
      trailMode: "REL",
      vectorMode: "REL",
      bearingRef: "T",
      hdgValid: true,
      spdValid: true,
      gpsValid: true,
    },

    // Off-Center & 2x Zoom
    offCenter: { active: false, xFrac: 0, yFrac: 0 },
    zoom: { active: false, factor: 2, xFrac: 0, yFrac: 0, lat: null, lon: null },

    // Receiver, Clutter & Advanced DSP + SART Save/Restore
    dsp: {
      gain: 55,
      acSea: 0,
      seaAutoMode: "MAN",
      acRain: 0,
      rainAutoMode: "MAN",
      tune: 50,
      tuneMode: "AUTO",
      picturePreset: "PICTURE 1",
      ir: "2",
      es: "OFF",
      eav: "OFF",
      noiseRej: "OFF",
      secondEchoRej: "OFF",
      wiper: "OFF",
      sartMode: false,
      sartSavedDsp: null,
    },

    // Trails (JSON-canonical config + erase epoch + deterministic tick accumulation)
    trails: {
      mode: "REL",
      effectiveMode: "REL",
      time: "1m",
      narrow: "OFF",
      osTrail: "OFF",
      eraseEpoch: 0,
      lastRangeNm: FAR2127_RADAR_SPECS.defaultRangeNm,
      accumulatedSec: 0,
      ownshipShiftEastNm: 0,
      ownshipShiftNorthNm: 0,
    },

    // Display, Palettes & Brilliance
    paletteId: "DAY-GRY",
    echoColor: "YELLOW",
    brill: {
      screenPct: 80,
      ringsPct: 60,
      hlPct: 80,
      marksPct: 80,
    },
    panelDimmer: 70,
    alarmAudioLevel: "MID",
    navDataPage: 0,

    // Cursor & Trackball Hover
    cursor: {
      xPx: FAR2127_SCREEN_GEOMETRY.ppiCenterX,
      yPx: FAR2127_SCREEN_GEOMETRY.ppiCenterY,
      region: "ppi",
      hoverBoxId: null,
      xFrac: 0,
      yFrac: 0,
      rangeNm: 0,
      bearingDeg: 0,
      relBearingDeg: 0,
      lat: null,
      lon: null,
      size: "SMALL",
      unit: "NM",
      ref: "T",
    },

    // Dual EBL, EBL Offset & Dual VRM ($RARSD aligned)
    ebl1: {
      active: false,
      deg: 0,
      ref: "T",
      offsetActive: false,
      originXFrac: 0,
      originYFrac: 0,
      originRangeNm: 0,
      originBearingDeg: 0,
      originLat: null,
      originLon: null,
    },
    ebl2: {
      active: false,
      deg: 45,
      ref: "T",
      offsetActive: false,
      originXFrac: 0,
      originYFrac: 0,
      originRangeNm: 0,
      originBearingDeg: 0,
      originLat: null,
      originLon: null,
    },
    eblActiveSlot: 1,
    eblOffset: {
      active: false,
      eblSlot: 1,
      ref: "GND",
      originXFrac: 0,
      originYFrac: 0,
      originRangeNm: 0,
      originBearingDeg: 0,
      originLat: null,
      originLon: null,
      linkedVrmSlot: 1,
      measuredBearingDeg: 0,
      measuredRangeNm: 0,
      autoActivatedEbl1: false,
      autoActivatedVrm1: false,
    },
    vrm1: { active: false, nm: 1.5, unit: "NM" },
    vrm2: { active: false, nm: 3.0, unit: "NM" },
    vrmActiveSlot: 1,

    // Parallel Index Lines (PI1-PI4, 2/3/6 lines)
    pi: {
      activeSet: "OFF",
      lastActiveSet: "PI1",
      lineCount: 2,
      sets: {
        PI1: { enabled: false, bearingDeg: 90, bearingRef: "T", intervalNm: 0.5, lengthNm: 6, truncate: false },
        PI2: { enabled: false, bearingDeg: 0, bearingRef: "T", intervalNm: 1.0, lengthNm: 6, truncate: false },
        PI3: { enabled: false, bearingDeg: 45, bearingRef: "T", intervalNm: 0.5, lengthNm: 6, truncate: false },
        PI4: { enabled: false, bearingDeg: 135, bearingRef: "T", intervalNm: 1.0, lengthNm: 6, truncate: false },
      },
    },

    // Marks, Own-Ship Outline & Radar Map
    ownShipMark: "MIN",
    sternMark: false,
    originMarkMode: "GND",
    activeMarkType: "cross",
    marks: [],
    radarMap: {
      displayOn: true,
      navLinesOn: true,
      waypointsOn: true,
      loadedScenarioId: null,
      navLinesCount: 0,
      waypointsCount: 0,
      scenarioMarksCount: 0,
    },

    // PM-31 & Diagnostics (non-mutating settings!)
    pm31: {
      active: false,
      degraded: false,
      arcLevel: 0,
    },
    selfTest: {
      mode: "none",
      status: "IDLE",
      cpuOk: true,
      romOk: true,
      ramOk: true,
      nmeaOk: true,
      lastControl: null,
      pressCount: 0,
      lcdPatternIndex: 0,
      confirmReset: false,
    },

    // Numbered Main Menu (1-9)
    menu: {
      open: false,
      level: "root",
      groupIndex: 0,
      itemIndex: 0,
      editing: false,
      draftValue: null,
    },

    // Programmable F1-F4 Keys
    fKeyAssignments: { ...FAR2127_DEFAULT_FKEY_ASSIGNMENTS },

    // Target List Overlay
    targetListOpen: false,
    targetListScroll: 0,

    // Live Guidance Box
    guidance: {
      context: "ppi",
      boxId: null,
      leftAction: "guidance.ppiLeft",
      wheelAction: "guidance.ppiWheel",
      rightAction: "guidance.ppiRight",
      helpExpanded: false,
    },

    // Hold-Key Tracking & Power-Hold Guard
    heldControls: {
      power: false,
      powerElapsedMs: 0,
      powerRemainingMs: FAR2127_HOLD_THRESHOLDS_MS.power,
      powerOffPendingRelease: false,
      hl_off: false,
      hlOffPendingRelease: false,
      index_line: false,
      indexLinePendingRelease: false,
      cancel_trails: false,
      cancelTrailsPendingRelease: false,
      target_cancel: false,
      targetCancelPendingRelease: false,
    },

    // 16 Training Fixtures
    fixtures: {
      fastWarmup: false,
      skipWarmup: false,
      fastArpaAcq: false,
      fastWatchTimer: false,
      headingSensorFault: false,
      speedSensorFault: false,
      gpsSensorFault: false,
      aisFeedFault: false,
      pmDegraded: false,
      sartBeaconActive: false,
      triggerFault: false,
      videoFault: false,
      azimuthFault: false,
      headlineFault: false,
      stress1000Ais: false,
      stress105Targets: false,
    },

    // Instructor Overrides (-1 = scenario/world default)
    instructorOverrides: {
      seaState: -1,
      rainRate: -1,
      interference: -1,
      helmDeg: -1,
      speedKn: -1,
    },

    // Ownship Snapshot
    ownshipSnapshot: {
      lat: null,
      lon: null,
      hdgDeg: 0,
      cogDeg: 0,
      sogKn: 0,
      stwKn: null,
      depthM: null,
      waterTempC: null,
    },

    // ARPA / AIS / Trial / Guard / Watch / Anchor / Alarms
    arpaAis: initialFar2127ArpaAisState(),
    trialResult: null,

    // Compact JSON-canonical signal summary (NO Uint8Array / Float32Array!)
    lastSignalSummary: emptySignalSummary(0.98),

    // Outgoing $RA* NMEA-0183 sentences
    nmeaOut: [],

    // Status Cue, Language & Clocks
    statusCue: "",
    language: "en",
    simTick: 0,
    uiTickMs: 0,
  };
}

/* ========================================================================== *
 * 4. Ephemeral Scenario / World Resolution & Subsystem State Builders
 * ========================================================================== */

function resolveScenarioForBus(scenarioId) {
  if (typeof scenarioId === "string" && scenarioId.length > 0) {
    const exact = getFar2127ScenarioById(scenarioId);
    if (exact) return exact;
    const stripped = scenarioId
      .replace(/-custom-[0-9a-f]{8}$/i, "")
      .replace(/-fixture-(stress105Targets|stress1000Ais)$/, "");
    const fallback = getFar2127ScenarioById(stripped);
    if (fallback) return fallback;
  }
  return null;
}

function buildFallbackStandaloneScenario(ownship) {
  return {
    id: "far2127-standalone",
    version: 1,
    seed: 21271,
    ownship: ownship || {
      lat: 10.5,
      lon: 106.75,
      hdgDeg: 0,
      cogDeg: 0,
      sogKn: 0,
      stwKn: 0,
      rotDegPerMin: 0,
      waterTempC: 18,
      draftM: 5,
    },
    traffic: [],
    weather: { seaState: 0, rainRate: 0, windDirDeg: 0, windSpeedKn: 0, interferenceLevel: 0, rainSqualls: [] },
    landmasses: [],
    buoys: [],
    racons: [],
    blindSectors: [],
    sartBeacon: null,
  };
}

function resolveBaseOwnship(state, maritimeBus, sensorObservation) {
  const inst = state.instructorOverrides;
  let base = null;
  const busOwn = maritimeBus && typeof maritimeBus === "object" ? ownProp(maritimeBus, "ownship") : undefined;
  const obsNav = sensorObservation && typeof sensorObservation === "object" ? ownProp(sensorObservation, "navigation") : undefined;
  if (busOwn && typeof busOwn === "object") {
    const oLat = ownProp(busOwn, "lat");
    const oLon = ownProp(busOwn, "lon");
    const oHdg = ownProp(busOwn, "hdgDeg");
    const oCog = ownProp(busOwn, "cogDeg");
    const oSog = ownProp(busOwn, "sogKn");
    const oStw = ownProp(busOwn, "stwKn");
    const oRot = ownProp(busOwn, "rotDegPerMin");
    const oTemp = ownProp(busOwn, "waterTempC");
    const bDepth = ownProp(maritimeBus, "depthM");
    base = {
      lat: Number.isFinite(oLat) ? round6(oLat) : 10.5,
      lon: Number.isFinite(oLon) ? round6(oLon) : 106.75,
      hdgDeg: Number.isFinite(oHdg) ? normalizeDeg360Round3(oHdg) : 0,
      cogDeg: Number.isFinite(oCog) ? normalizeDeg360Round3(oCog) : 0,
      sogKn: Number.isFinite(oSog) ? round3(Math.max(0, oSog)) : 0,
      stwKn: Number.isFinite(oStw) ? round3(Math.max(0, oStw)) : (Number.isFinite(oSog) ? round3(Math.max(0, oSog)) : 0),
      rotDegPerMin: Number.isFinite(oRot) ? round3(oRot) : 0,
      depthM: Number.isFinite(bDepth) ? round3(bDepth) : null,
      waterTempC: Number.isFinite(oTemp) ? round2(oTemp) : null,
    };
  } else if (obsNav && typeof obsNav === "object") {
    const pos = ownProp(obsNav, "position");
    const posLat = pos && typeof pos === "object" ? ownProp(pos, "lat") : undefined;
    const posLon = pos && typeof pos === "object" ? ownProp(pos, "lon") : undefined;
    const navSpd = ownProp(obsNav, "speedKn");
    const navCrs = ownProp(obsNav, "courseDeg");
    const navDepth = ownProp(obsNav, "depthM");
    const obsBotDepth = ownProp(sensorObservation, "bottomDepthM");
    const navTemp = ownProp(obsNav, "temperatureC");
    const spd = Number.isFinite(navSpd) ? round3(Math.max(0, navSpd)) : 0;
    const crs = Number.isFinite(navCrs) ? normalizeDeg360Round3(navCrs) : 0;
    base = {
      lat: Number.isFinite(posLat) ? round6(posLat) : 10.5,
      lon: Number.isFinite(posLon) ? round6(posLon) : 106.75,
      hdgDeg: crs,
      cogDeg: crs,
      sogKn: spd,
      stwKn: spd,
      rotDegPerMin: 0,
      depthM: Number.isFinite(navDepth) ? round3(navDepth) : (Number.isFinite(obsBotDepth) ? round3(obsBotDepth) : null),
      waterTempC: Number.isFinite(navTemp) ? round2(navTemp) : null,
    };
  } else if (state.ownshipSnapshot && state.ownshipSnapshot.lat !== null && state.ownshipSnapshot.lon !== null) {
    base = {
      lat: state.ownshipSnapshot.lat,
      lon: state.ownshipSnapshot.lon,
      hdgDeg: state.ownshipSnapshot.hdgDeg,
      cogDeg: state.ownshipSnapshot.cogDeg,
      sogKn: state.ownshipSnapshot.sogKn,
      stwKn: state.ownshipSnapshot.stwKn ?? state.ownshipSnapshot.sogKn,
      rotDegPerMin: 0,
      depthM: state.ownshipSnapshot.depthM,
      waterTempC: state.ownshipSnapshot.waterTempC,
    };
  } else {
    base = {
      lat: 10.5,
      lon: 106.75,
      hdgDeg: 0,
      cogDeg: 0,
      sogKn: 0,
      stwKn: 0,
      rotDegPerMin: 0,
      depthM: null,
      waterTempC: null,
    };
  }

  // Apply local instructor helm/speed overrides ephemerally without touching worldState/bus
  if (inst.helmDeg >= 0) {
    base = { ...base, hdgDeg: normalizeDeg360Round3(inst.helmDeg), cogDeg: normalizeDeg360Round3(inst.helmDeg) };
  }
  if (inst.speedKn >= 0) {
    const sp = round3(clamp(inst.speedKn, 0, 99.9));
    base = { ...base, sogKn: sp, stwKn: sp };
  }
  return base;
}

function buildOwnshipSnapshot(rawOwnship, fixtures) {
  const gpsValid = !fixtures.gpsSensorFault;
  const hdgValid = !fixtures.headingSensorFault;
  const spdValid = !fixtures.speedSensorFault;
  return {
    lat: gpsValid ? round6(rawOwnship.lat) : null,
    lon: gpsValid ? round6(rawOwnship.lon) : null,
    hdgDeg: hdgValid ? normalizeDeg360Round2(rawOwnship.hdgDeg) : 0,
    cogDeg: gpsValid ? normalizeDeg360Round2(rawOwnship.cogDeg) : 0,
    sogKn: gpsValid ? round2(Math.max(0, rawOwnship.sogKn)) : 0,
    stwKn: spdValid && rawOwnship.stwKn !== null ? round2(Math.max(0, rawOwnship.stwKn)) : null,
    depthM: rawOwnship.depthM !== null ? round2(rawOwnship.depthM) : null,
    waterTempC: rawOwnship.waterTempC !== null ? round2(rawOwnship.waterTempC) : null,
  };
}

function propagateTargetLinear(t, simTick) {
  const mmsi = ownProp(t, "mmsi");
  const name = ownProp(t, "name");
  const latRaw = ownProp(t, "lat");
  const lonRaw = ownProp(t, "lon");
  const lat = Number.isFinite(latRaw) ? latRaw : 0;
  const lon = Number.isFinite(lonRaw) ? lonRaw : 0;
  const sogRaw = ownProp(t, "sogKn");
  const cogRaw = ownProp(t, "cogDeg");
  const hdgRaw = ownProp(t, "hdgDeg");
  const rcsRaw = ownProp(t, "rcsSqm");
  const radarVisRaw = ownProp(t, "radarVisible");
  const aisEnabledRaw = ownProp(t, "aisEnabled");
  const aisClassRaw = ownProp(t, "aisClass");
  const shipTypeRaw = ownProp(t, "shipType");
  const lengthRaw = ownProp(t, "lengthM");
  const beamRaw = ownProp(t, "beamM");

  const safeCog = Number.isFinite(cogRaw) ? cogRaw : 0;
  const safeHdg = Number.isFinite(hdgRaw) ? hdgRaw : safeCog;
  const dtHr = Math.max(0, simTick) / 3600;
  if (dtHr <= 0 || !Number.isFinite(sogRaw) || sogRaw <= 0) {
    return {
      mmsi: String(mmsi),
      name: String(name || mmsi),
      lat: round6(lat),
      lon: round6(lon),
      sogKn: round3(Math.max(0, Number.isFinite(sogRaw) ? sogRaw : 0)),
      cogDeg: normalizeDeg360Round3(safeCog),
      hdgDeg: normalizeDeg360Round3(safeHdg),
      rcsSqm: Number.isFinite(rcsRaw) ? rcsRaw : 120,
      radarVisible: radarVisRaw !== false,
      aisEnabled: aisEnabledRaw !== false,
      aisClass: aisClassRaw || "A",
      shipType: Number.isFinite(shipTypeRaw) ? shipTypeRaw : 70,
      lengthM: Number.isFinite(lengthRaw) ? lengthRaw : 80,
      beamM: Number.isFinite(beamRaw) ? beamRaw : 14,
    };
  }
  const cogRad = normalizeDeg360(safeCog) * DEG_TO_RAD;
  const distNm = sogRaw * dtHr;
  const dLat = (distNm * Math.cos(cogRad)) / 60;
  const nextLat = clamp(lat + dLat, -85, 85);
  const meanCos = Math.max(0.1, Math.cos(((lat + nextLat) * 0.5) * DEG_TO_RAD));
  const dLon = (distNm * Math.sin(cogRad)) / (60 * meanCos);
  const nextLon = wrapLon180(lon + dLon);
  return {
    mmsi: String(mmsi),
    name: String(name || mmsi),
    lat: round6(nextLat),
    lon: round6(nextLon),
    sogKn: round3(Math.max(0, sogRaw)),
    cogDeg: normalizeDeg360Round3(safeCog),
    hdgDeg: normalizeDeg360Round3(safeHdg),
    rcsSqm: Number.isFinite(rcsRaw) ? rcsRaw : 120,
    radarVisible: radarVisRaw !== false,
    aisEnabled: aisEnabledRaw !== false,
    aisClass: aisClassRaw || "A",
    shipType: Number.isFinite(shipTypeRaw) ? shipTypeRaw : 70,
    lengthM: Number.isFinite(lengthRaw) ? lengthRaw : 80,
    beamM: Number.isFinite(beamRaw) ? beamRaw : 14,
  };
}

function buildEffectiveWorldAndScenario(state, maritimeBus, sensorObservation, simTick) {
  const effOwnship = resolveBaseOwnship(state, maritimeBus, sensorObservation);
  const busScenarioId = maritimeBus && typeof maritimeBus === "object" ? ownProp(maritimeBus, "scenarioId") : undefined;
  const resolvedScenario = resolveScenarioForBus(busScenarioId);
  let effScenario = resolvedScenario || buildFallbackStandaloneScenario(effOwnship);

  const rcsByMmsi = Object.create(null);
  const busRadarContacts = maritimeBus && typeof maritimeBus === "object" ? ownProp(maritimeBus, "radarContacts") : undefined;
  if (Array.isArray(busRadarContacts)) {
    for (let i = 0; i < busRadarContacts.length; i++) {
      const rc = busRadarContacts[i];
      if (!rc || typeof rc !== "object") continue;
      const cid = String(ownProp(rc, "contactId") || "");
      const mmsi = cid.startsWith("tgt-") ? cid.slice(4) : cid;
      const rcRcs = ownProp(rc, "rcsSqm");
      if (mmsi && Number.isFinite(rcRcs)) rcsByMmsi[mmsi] = rcRcs;
    }
  }
  const scenMetaByMmsi = Object.create(null);
  const scenTraffic = ownProp(effScenario, "traffic");
  if (Array.isArray(scenTraffic)) {
    for (let i = 0; i < scenTraffic.length; i++) {
      const tr = scenTraffic[i];
      const trMmsi = tr && typeof tr === "object" ? ownProp(tr, "mmsi") : undefined;
      if (typeof trMmsi === "string") scenMetaByMmsi[trMmsi] = tr;
    }
  }

  const baseTargets = [];
  const seenMmsi = Object.create(null);
  const busAisTargets = maritimeBus && typeof maritimeBus === "object" ? ownProp(maritimeBus, "aisTargets") : undefined;
  if (Array.isArray(busAisTargets)) {
    for (let i = 0; i < busAisTargets.length; i++) {
      const a = busAisTargets[i];
      const aMmsi = a && typeof a === "object" ? ownProp(a, "mmsi") : undefined;
      if (typeof aMmsi !== "string") continue;
      const meta = scenMetaByMmsi[aMmsi] || null;
      const metaRcs = meta ? ownProp(meta, "rcsSqm") : undefined;
      const rcs = Object.hasOwn(rcsByMmsi, aMmsi)
        ? rcsByMmsi[aMmsi]
        : (Number.isFinite(metaRcs) ? metaRcs : 120);
      seenMmsi[aMmsi] = true;
      baseTargets.push({
        mmsi: aMmsi,
        name: ownProp(a, "name") || (meta ? ownProp(meta, "name") : aMmsi),
        lat: ownProp(a, "lat"),
        lon: ownProp(a, "lon"),
        sogKn: ownProp(a, "sogKn"),
        cogDeg: ownProp(a, "cogDeg"),
        hdgDeg: ownProp(a, "hdgDeg"),
        lengthM: ownProp(a, "lengthM"),
        beamM: ownProp(a, "beamM"),
        shipType: ownProp(a, "shipType"),
        navStatus: ownProp(a, "navStatus"),
        rcsSqm: rcs,
        radarVisible: meta ? ownProp(meta, "radarVisible") !== false : rcs > 0,
        aisEnabled: meta ? ownProp(meta, "aisEnabled") !== false : true,
        aisClass: (meta && ownProp(meta, "aisClass")) ? ownProp(meta, "aisClass") : "A",
      });
    }
  }

  if (state.fixtures.stress105Targets === true) {
    // Ephemeral stress105Targets augmentation — NEVER mutates scenario/bus, NEVER stored on deviceState!
    const stressBase = resolvedScenario || effScenario;
    const stressScenario = applyFar2127StressFixture(buildNullProtoSignalScenario(stressBase), "stress105Targets");
    effScenario = stressScenario;
    const extraTargets = [];
    const stressTraffic = ownProp(stressScenario, "traffic");
    if (Array.isArray(stressTraffic)) {
      for (let i = 0; i < stressTraffic.length; i++) {
        const tr = stressTraffic[i];
        const trMmsi = tr && typeof tr === "object" ? ownProp(tr, "mmsi") : undefined;
        if (typeof trMmsi !== "string" || seenMmsi[trMmsi]) continue;
        seenMmsi[trMmsi] = true;
        extraTargets.push(propagateTargetLinear(tr, simTick));
      }
    }
    return {
      effectiveScenario: effScenario,
      effectiveWorldState: {
        simTick,
        ownship: effOwnship,
        targets: [...baseTargets, ...extraTargets],
      },
      effOwnship,
      hasBridgeTargets: true,
    };
  }

  return {
    effectiveScenario: effScenario,
    effectiveWorldState: {
      simTick,
      ownship: effOwnship,
      targets: baseTargets,
    },
    effOwnship,
    hasBridgeTargets: Boolean(maritimeBus),
  };
}

export function buildFar2127RadarSignalState(deviceState) {
  const s = deviceState;
  const inst = s.instructorOverrides;
  const transmitting = s.powerState === "transmit";
  const txMode = s.powerState === "transmit" ? "TX" : (s.powerState === "off" ? "OFF" : "STBY");
  return {
    powerMode: s.powerState,
    txMode,
    transmitting,
    rangeNm: s.rangeNm,
    rangeUnit: s.rangeUnit,
    presentationMode: s.effectiveModes.presentationMode,
    radiator: s.antennaType,
    radiatorType: s.antennaType,
    antenna: s.antennaType,
    beamwidthDeg: null,
    pulse: s.pulseLength,
    pulseLength: s.pulseLength,
    prfHz: null,
    gain: s.dsp.gain,
    acSea: s.dsp.acSea,
    seaAutoMode: s.dsp.seaAutoMode,
    acSeaAuto: s.dsp.seaAutoMode === "AUTO",
    acRain: s.dsp.acRain,
    rainAutoMode: s.dsp.rainAutoMode,
    acRainAuto: s.dsp.rainAutoMode === "AUTO",
    tune: s.dsp.tune,
    tuneMode: s.dsp.tuneMode,
    tuneAuto: s.dsp.tuneMode !== "MAN",
    tuneCenter: 50,
    picturePreset: s.dsp.picturePreset,
    picture: s.dsp.picturePreset,
    ir: s.dsp.ir,
    es: s.dsp.es,
    eav: s.dsp.eav,
    noiseRej: s.dsp.noiseRej,
    secondEchoRej: s.dsp.secondEchoRej,
    secondTraceRej: s.dsp.secondEchoRej,
    wiper: s.dsp.wiper,
    sartMode: s.dsp.sartMode,
    sart: s.dsp.sartMode,
    sartBeaconActive: Boolean(s.fixtures.sartBeaconActive),
    pm31Mode: s.pm31.active ? "ON" : "OFF",
    pmMode: s.pm31.active ? "ON" : "OFF",
    pmActive: s.pm31.active,
    pmDegraded: Boolean(s.fixtures.pmDegraded),
    txPowerKw: 25,
    triggerFault: Boolean(s.fixtures.triggerFault),
    videoFault: Boolean(s.fixtures.videoFault),
    azimuthFault: Boolean(s.fixtures.azimuthFault),
    headlineFault: Boolean(s.fixtures.headlineFault),
    seaStateOverride: inst.seaState >= 0 ? inst.seaState : null,
    rainRateOverride: inst.rainRate >= 0 ? inst.rainRate : null,
    interferenceLevelOverride: inst.interference >= 0 ? inst.interference : null,
    interferenceLevel: null,
    blindSectors: Array.isArray(s.blindSectors) && s.blindSectors.length > 0
      ? s.blindSectors.map(sec => ({ ...sec }))
      : null,
    blindSector1: null,
    blindSector2: null,
    blindSector1On: s.blindSector1On,
    blindSector2On: s.blindSector2On,
    fixtures: { ...s.fixtures },
    simTick: s.simTick,
  };
}

function buildArpaRadarState(state) {
  // Keep deviceState.arpaAis as single source of truth for ARPA/AIS/Guard/Watch/Anchor/Trial/Vector!
  // Only pass radar-level fields + speed/drift fields that live on both layers.
  // C7-H01 contract: pass RAW `gain: state.dsp.gain` + `picturePreset: state.dsp.picturePreset`
  // (identical to buildFar2127RadarSignalState). arpa-ais.mjs's resolveEffectiveRadarGain(radarState)
  // applies preset.gainBias ONCE (matching radar-signal.mjs:2077-2078), so gainBias is NEVER applied twice.
  return {
    powerMode: state.powerState,
    txMode: state.powerState === "transmit" ? "TX" : (state.powerState === "off" ? "OFF" : "STBY"),
    transmitting: state.powerState === "transmit",
    rangeNm: state.rangeNm,
    rangeUnit: state.rangeUnit,
    presentationMode: state.effectiveModes.presentationMode,
    gain: state.dsp.gain,
    picturePreset: state.dsp.picturePreset,
    speedSource: state.speedSource,
    manualSpeedKn: state.manualSpeedKn,
    setDeg: state.setDeg,
    driftKn: state.driftKn,
    ownSpeedValid: !state.fixtures.headingSensorFault && isActiveSpeedValid(state.speedSource, state.fixtures, state.arpaAis),
    refSolution: state.arpaAis.refSolution,
    blindSectors: Array.isArray(state.blindSectors) && state.blindSectors.length > 0
      ? state.blindSectors.map(sec => ({ ...sec }))
      : null,
    blindSector1On: state.blindSector1On,
    blindSector2On: state.blindSector2On,
    ebl1: state.ebl1,
    ebl2: state.ebl2,
    vrm1: state.vrm1,
    vrm2: state.vrm2,
    cursor: state.cursor,
    fixtures: state.fixtures,
  };
}

function computeTunePeakRatioLocal(dsp, fixtures) {
  if (fixtures.triggerFault) return 0;
  if (dsp.tuneMode === "AUTO") return 0.98;
  return round4(Math.exp(-0.5 * Math.pow((dsp.tune - 50) / 22, 2)));
}

function computeBlindSectorActive(scenario, state) {
  const stateBs = Array.isArray(state.blindSectors) && state.blindSectors.length > 0 ? state.blindSectors : null;
  const bs = stateBs ?? (scenario && typeof scenario === "object" ? ownProp(scenario, "blindSectors") : undefined);
  if (!Array.isArray(bs) || bs.length === 0) {
    return false;
  }
  const has1 = bs[0] && ownProp(bs[0], "enabled") !== false && state.blindSector1On;
  const has2 = bs[1] && ownProp(bs[1], "enabled") !== false && state.blindSector2On;
  return Boolean(has1 || has2);
}

function computePm31ArcLevelLocal(state) {
  if (
    state.powerState !== "transmit" ||
    !state.pm31.active ||
    state.fixtures.triggerFault ||
    state.fixtures.videoFault
  ) {
    return 0;
  }
  const tuneRatio = computeTunePeakRatioLocal(state.dsp, state.fixtures);
  const nom = 0.95 * (0.25 + 0.75 * tuneRatio);
  return round4(nom * (state.fixtures.pmDegraded ? 0.316227766 : 1.0));
}

/* ========================================================================== *
 * 5. Effective Modes, Cursor / EBL Offset / TM Projection & Guidance Box
 * ========================================================================== */

function isActiveSpeedValid(speedSource, fixtures, arpaAis) {
  if (speedSource === "LOG" || speedSource === "BT") {
    return !fixtures.speedSensorFault;
  }
  if (speedSource === "GPS") {
    return !fixtures.gpsSensorFault;
  }
  if (speedSource === "REF") {
    return Boolean(arpaAis && arpaAis.refSolution && arpaAis.refSolution.valid === true);
  }
  return true;
}

function computeEffectiveModes(state, fixtures, arpaAis) {
  const hdgValid = !fixtures.headingSensorFault;
  const spdValid = !fixtures.speedSensorFault;
  const gpsValid = !fixtures.gpsSensorFault;

  const effPres = hdgValid ? state.presentationMode : "HU";

  const activeSpeedValid = isActiveSpeedValid(state.speedSource, fixtures, arpaAis);
  const effSpdSrc = activeSpeedValid ? state.speedSource : "MAN";

  const stabMode = getFar2127StabilizationMode(effSpdSrc);

  const canTm =
    state.motionMode === "TM" &&
    hdgValid &&
    activeSpeedValid &&
    effPres !== "HU";
  const effMotion = canTm ? "TM" : "RM";

  const canTrueTrails =
    state.trails.mode === "TRUE" &&
    hdgValid &&
    activeSpeedValid &&
    effPres !== "HU";
  const effTrailMode = canTrueTrails ? "TRUE" : "REL";

  const requestedVec = arpaAis ? arpaAis.vectorMode : "REL";
  const effVectorMode = (hdgValid && activeSpeedValid && requestedVec === "TRUE") ? "TRUE" : "REL";

  return {
    presentationMode: effPres,
    motionMode: effMotion,
    speedSource: effSpdSrc,
    stabilizationMode: stabMode,
    trailMode: effTrailMode,
    vectorMode: effVectorMode,
    bearingRef: hdgValid ? "T" : "R",
    hdgValid,
    spdValid,
    gpsValid,
  };
}

function getScreenUpHeadingDeg(state) {
  const mode = state.effectiveModes.presentationMode;
  const hdg = state.effectiveModes.hdgValid ? state.ownshipSnapshot.hdgDeg : 0;
  if (mode === "NU") return 0;
  if (mode === "CU") return normalizeDeg360(state.cuLockedHeadingDeg);
  if (mode === "STERN_UP") return normalizeDeg360(hdg + 180);
  // HU and HU_TB put own heading at top
  return normalizeDeg360(hdg);
}

function getDisplayOriginFrac(state) {
  if (state.effectiveModes.motionMode === "TM") {
    return { xFrac: state.tmOriginNm.xFrac, yFrac: state.tmOriginNm.yFrac };
  }
  if (state.offCenter.active) {
    return { xFrac: state.offCenter.xFrac, yFrac: state.offCenter.yFrac };
  }
  return { xFrac: 0, yFrac: 0 };
}

function screenPxToRadarCoords(xPx, yPx, state) {
  const { ppiCenterX, ppiCenterY, ppiRadius } = FAR2127_SCREEN_GEOMETRY;
  const sx = (xPx - ppiCenterX) / ppiRadius;
  const sy = (yPx - ppiCenterY) / ppiRadius;

  let rx;
  let ry;
  if (state.zoom.active) {
    rx = state.zoom.xFrac + sx * 0.5;
    ry = state.zoom.yFrac + sy * 0.5;
  } else {
    const orig = getDisplayOriginFrac(state);
    rx = sx - orig.xFrac;
    ry = sy - orig.yFrac;
  }

  const distFrac = Math.hypot(rx, ry);
  const rangeNm = round3(distFrac * state.rangeNm);
  const screenBrgDeg = distFrac > 1e-7
    ? normalizeDeg360(Math.atan2(rx, -ry) * RAD_TO_DEG)
    : 0;
  const screenUpDeg = getScreenUpHeadingDeg(state);
  const trueBearingDeg = normalizeDeg360Round2(screenBrgDeg + screenUpDeg);
  const ownHdg = state.effectiveModes.hdgValid ? state.ownshipSnapshot.hdgDeg : 0;
  const relBearingDeg = round2(normalizeSignedDeg180(trueBearingDeg - ownHdg));

  const rad = trueBearingDeg * DEG_TO_RAD;
  const dxNm = round4(rangeNm * Math.sin(rad));
  const dyNm = round4(rangeNm * Math.cos(rad));

  let lat = null;
  let lon = null;
  if (
    state.effectiveModes.gpsValid &&
    state.ownshipSnapshot.lat !== null &&
    state.ownshipSnapshot.lon !== null &&
    (rangeNm <= 1e-6 || state.effectiveModes.hdgValid)
  ) {
    const dLat = dyNm / 60;
    const rawLat = clamp(state.ownshipSnapshot.lat + dLat, -85, 85);
    const meanCos = Math.max(0.1, Math.cos(((state.ownshipSnapshot.lat + rawLat) * 0.5) * DEG_TO_RAD));
    const dLon = dxNm / (60 * meanCos);
    lat = round6(rawLat);
    lon = round6(wrapLon180(state.ownshipSnapshot.lon + dLon));
  }

  return {
    xFrac: round4(sx),
    yFrac: round4(sy),
    rxFrac: round4(rx),
    ryFrac: round4(ry),
    rangeNm,
    bearingDeg: trueBearingDeg,
    relBearingDeg,
    dxNm,
    dyNm,
    lat,
    lon,
  };
}

function recomputeCursorAndOffset(state, cursorMoved = false) {
  const xPx = round2(clamp(state.cursor.xPx, 0, FAR2127_SCREEN_GEOMETRY.width));
  const yPx = round2(clamp(state.cursor.yPx, 0, FAR2127_SCREEN_GEOMETRY.height));
  const hit = hitTestFar2127Screen(xPx, yPx);
  const coords = screenPxToRadarCoords(xPx, yPx, state);

  const nextCursor = {
    ...state.cursor,
    xPx,
    yPx,
    region: hit.region,
    hoverBoxId: hit.boxId,
    xFrac: coords.xFrac,
    yFrac: coords.yFrac,
    rangeNm: coords.rangeNm,
    bearingDeg: coords.bearingDeg,
    relBearingDeg: coords.relBearingDeg,
    lat: coords.lat,
    lon: coords.lon,
  };

  let nextEblOffset = state.eblOffset;
  let nextEbl1 = state.ebl1;
  let nextEbl2 = state.ebl2;
  let nextVrm1 = state.vrm1;
  let nextVrm2 = state.vrm2;

  if (state.eblOffset.active) {
    let origRangeNm = state.eblOffset.originRangeNm;
    let origBearingDeg = state.eblOffset.originBearingDeg;

    // Recompute GND-stabilized offset origin geographically when ownship moves and GPS+HDG are valid
    if (
      state.eblOffset.ref === "GND" &&
      state.effectiveModes.gpsValid &&
      state.effectiveModes.hdgValid &&
      state.eblOffset.originLat !== null &&
      state.eblOffset.originLon !== null &&
      state.ownshipSnapshot.lat !== null &&
      state.ownshipSnapshot.lon !== null
    ) {
      const dLatNm = (state.eblOffset.originLat - state.ownshipSnapshot.lat) * 60;
      const meanCos = Math.max(0.1, Math.cos(((state.ownshipSnapshot.lat + state.eblOffset.originLat) * 0.5) * DEG_TO_RAD));
      const dLonNm = wrapLon180(state.eblOffset.originLon - state.ownshipSnapshot.lon) * 60 * meanCos;
      origRangeNm = round3(Math.hypot(dLonNm, dLatNm));
      origBearingDeg = origRangeNm > 1e-6
        ? normalizeDeg360Round2(Math.atan2(dLonNm, dLatNm) * RAD_TO_DEG)
        : 0;
    }

    // Always reproject originXFrac / originYFrac using current rangeNm and screenUpHeadingDeg
    const screenUpDeg = getScreenUpHeadingDeg(state);
    const origDistFrac = state.rangeNm > 1e-9 ? (origRangeNm / state.rangeNm) : 0;
    const origScreenRad = normalizeDeg360(origBearingDeg - screenUpDeg) * DEG_TO_RAD;
    const projXFrac = round4(origDistFrac * Math.sin(origScreenRad));
    const projYFrac = round4(-origDistFrac * Math.cos(origScreenRad));

    nextEblOffset = {
      ...state.eblOffset,
      originXFrac: projXFrac,
      originYFrac: projYFrac,
      originRangeNm: origRangeNm,
      originBearingDeg: origBearingDeg,
    };
    if (state.eblOffset.eblSlot === 1) {
      nextEbl1 = {
        ...nextEbl1,
        offsetActive: true,
        originXFrac: projXFrac,
        originYFrac: projYFrac,
        originRangeNm: origRangeNm,
        originBearingDeg: origBearingDeg,
      };
    } else {
      nextEbl2 = {
        ...nextEbl2,
        offsetActive: true,
        originXFrac: projXFrac,
        originYFrac: projYFrac,
        originRangeNm: origRangeNm,
        originBearingDeg: origBearingDeg,
      };
    }

    // Update cursor-coupled vector & linked EBL/VRM ONLY when cursor moves inside PPI!
    // Never corrupt from off-PPI SXGA box hover and never overwrite explicit EBL/VRM knob adjustments!
    if (cursorMoved && hit.region === "ppi") {
      const origRad = origBearingDeg * DEG_TO_RAD;
      const oxNm = origRangeNm * Math.sin(origRad);
      const oyNm = origRangeNm * Math.cos(origRad);
      const ddx = coords.dxNm - oxNm;
      const ddy = coords.dyNm - oyNm;
      const measRng = round3(Math.hypot(ddx, ddy));
      const measBrg = measRng > 1e-6 ? normalizeDeg360Round2(Math.atan2(ddx, ddy) * RAD_TO_DEG) : 0;
      nextEblOffset = {
        ...nextEblOffset,
        measuredBearingDeg: measBrg,
        measuredRangeNm: measRng,
      };
      const ownHdg = state.effectiveModes.hdgValid ? state.ownshipSnapshot.hdgDeg : 0;
      if (state.eblOffset.eblSlot === 1) {
        const linkedDeg = nextEbl1.ref === "R" && state.effectiveModes.hdgValid
          ? normalizeDeg360Round2(measBrg - ownHdg)
          : measBrg;
        nextEbl1 = { ...nextEbl1, deg: linkedDeg };
      } else {
        const linkedDeg = nextEbl2.ref === "R" && state.effectiveModes.hdgValid
          ? normalizeDeg360Round2(measBrg - ownHdg)
          : measBrg;
        nextEbl2 = { ...nextEbl2, deg: linkedDeg };
      }
      const clampedVrm = round3(clamp(measRng, 0, state.rangeNm));
      if (state.eblOffset.linkedVrmSlot === 1 && nextVrm1.active) {
        nextVrm1 = { ...nextVrm1, nm: clampedVrm };
      } else if (state.eblOffset.linkedVrmSlot === 2 && nextVrm2.active) {
        nextVrm2 = { ...nextVrm2, nm: clampedVrm };
      }
    }
  }

  // Recompute Guidance Box (100% aligned with locked i18n.mjs keys!)
  let guidanceContext = "outside";
  let guidanceBoxId = null;
  let leftAction = "guidance.action.none";
  let wheelAction = "guidance.action.none";
  let rightAction = "guidance.action.none";

  if (state.selfTest.mode !== "none") {
    guidanceContext = "overlay";
    leftAction = "menu.toggle";
    wheelAction = "menu.scroll";
    rightAction = "menu.close";
  } else if (state.menu.open) {
    guidanceContext = "menu";
    leftAction = "menu.toggle";
    wheelAction = "menu.scroll";
    rightAction = "menu.close";
  } else if (state.targetListOpen) {
    guidanceContext = "overlay";
    leftAction = "targetData.selectSlot1";
    wheelAction = "targetList.cycleSort";
    rightAction = "targetList.close";
  } else if (hit.region === "box" && hit.boxId) {
    const box = ownProp(FAR2127_SCREEN_BOX_MAP, hit.boxId);
    if (box) {
      guidanceContext = "box";
      guidanceBoxId = box.id;
      leftAction = ownProp(box, "leftAction") || "guidance.action.none";
      wheelAction = ownProp(box, "wheelAction") || "guidance.action.none";
      rightAction = ownProp(box, "rightAction") || "guidance.action.none";
    }
  } else if (hit.region === "ppi") {
    guidanceContext = "ppi";
    leftAction = "guidance.ppiLeft";
    wheelAction = "guidance.ppiWheel";
    rightAction = "guidance.ppiRight";
  }

  return {
    ...state,
    cursor: { ...nextCursor, ref: state.cursor.ref },
    ebl1: nextEbl1,
    ebl2: nextEbl2,
    eblOffset: nextEblOffset,
    vrm1: nextVrm1,
    vrm2: nextVrm2,
    guidance: {
      context: guidanceContext,
      boxId: guidanceBoxId,
      leftAction,
      wheelAction,
      rightAction,
      helpExpanded: state.guidance.helpExpanded,
    },
  };
}

function finalizeState(state, options = null) {
  const cursorMoved = Boolean(options && options.cursorMoved === true);
  const effModes = computeEffectiveModes(state, state.fixtures, state.arpaAis);
  const nextTrails = {
    ...state.trails,
    effectiveMode: effModes.trailMode,
  };
  let nextOffCenter = state.offCenter;
  let nextZoom = state.zoom;
  let nextTmOriginNm = state.tmOriginNm;
  if (effModes.motionMode === "TM") {
    if (nextOffCenter.active) nextOffCenter = { active: false, xFrac: 0, yFrac: 0 };
    if (nextZoom.active) nextZoom = { active: false, factor: 2, xFrac: 0, yFrac: 0, lat: null, lon: null };
  } else if (
    nextTmOriginNm.xNm !== 0 ||
    nextTmOriginNm.yNm !== 0 ||
    nextTmOriginNm.xFrac !== 0 ||
    nextTmOriginNm.yFrac !== 0
  ) {
    nextTmOriginNm = { xNm: 0, yNm: 0, xFrac: 0, yFrac: 0 };
  }
  if (state.rangeNm <= 0.125 + 1e-9 && nextZoom.active) {
    nextZoom = { active: false, factor: 2, xFrac: 0, yFrac: 0, lat: null, lon: null };
  }
  const maxRange = state.rangeSet === "NON_IMO" ? 120 : 96;
  if (state.rangeNm >= maxRange - 1e-9 && nextOffCenter.active) {
    nextOffCenter = { active: false, xFrac: 0, yFrac: 0 };
  }

  const pmArc = computePm31ArcLevelLocal(state);
  let nextSignalSummary = state.lastSignalSummary;
  if (
    state.powerState === "transmit" &&
    nextSignalSummary &&
    nextSignalSummary.pmArcLevel !== pmArc
  ) {
    nextSignalSummary = {
      ...nextSignalSummary,
      pmArcLevel: pmArc,
    };
  }

  const withEff = {
    ...state,
    effectiveModes: effModes,
    trails: nextTrails,
    tmOriginNm: nextTmOriginNm,
    offCenter: nextOffCenter,
    zoom: nextZoom,
    pm31: {
      ...state.pm31,
      degraded: Boolean(state.fixtures.pmDegraded),
      arcLevel: pmArc,
    },
    lastSignalSummary: nextSignalSummary,
  };
  return recomputeCursorAndOffset(withEff, cursorMoved);
}

function refreshTrialManeuver(state, ownship) {
  if (!state.arpaAis || state.arpaAis.trial.mode === "OFF" || state.powerState !== "transmit") {
    return state.trialResult === null ? state : { ...state, trialResult: null };
  }
  const own = ownship || state.arpaAis.lastOwnship || {
    lat: state.ownshipSnapshot.lat ?? 10.5,
    lon: state.ownshipSnapshot.lon ?? 106.75,
    hdgDeg: state.ownshipSnapshot.hdgDeg,
    cogDeg: state.ownshipSnapshot.cogDeg,
    sogKn: state.ownshipSnapshot.sogKn,
    stwKn: state.ownshipSnapshot.stwKn ?? state.ownshipSnapshot.sogKn,
    rotDegPerMin: 0,
  };
  const result = computeFar2127TrialManeuver(
    state.arpaAis,
    Object.assign(Object.create(null), {
      ownship: toNullProtoShallow(own),
      trialParams: toNullProtoShallow(state.arpaAis.trial),
      arpaTargets: state.arpaAis.arpaTargets,
      aisTargets: state.arpaAis.ais.targets,
      cpaLimitNm: state.arpaAis.cpaLimitNm,
      tcpaLimitMin: state.arpaAis.tcpaLimitMin,
    })
  );
  return { ...state, trialResult: result };
}

function refreshNmeaOut(state, ownship) {
  if (state.powerState === "off" || state.powerState === "warmup") {
    return state.nmeaOut.length === 0 ? state : { ...state, nmeaOut: [] };
  }
  const own = ownship || state.arpaAis.lastOwnship || {
    lat: state.ownshipSnapshot.lat ?? 10.5,
    lon: state.ownshipSnapshot.lon ?? 106.75,
    hdgDeg: state.ownshipSnapshot.hdgDeg,
    cogDeg: state.ownshipSnapshot.cogDeg,
    sogKn: state.ownshipSnapshot.sogKn,
    stwKn: state.ownshipSnapshot.stwKn ?? state.ownshipSnapshot.sogKn,
    rotDegPerMin: 0,
  };
  const sentences = encodeFar2127NmeaSentences(
    Object.assign(Object.create(null), {
      ownship: toNullProtoShallow(own),
      radarState: buildNullProtoRadarState(buildArpaRadarState(state)),
      refSolution: toNullProtoShallow(state.arpaAis.refSolution),
      arpaTargets: state.arpaAis.arpaTargets,
      alarms: toNullProtoShallow(state.arpaAis.alarms),
      fixtures: toNullProtoShallow(state.fixtures),
      simTick: state.simTick,
    })
  );
  return { ...state, nmeaOut: sentences };
}

function needsNmeaRefresh(prev, next) {
  if (!prev) return true;
  if (prev.powerState !== next.powerState || prev.simTick !== next.simTick) return true;
  if (prev.arpaAis !== next.arpaAis) return true;
  if (prev.ownshipSnapshot !== next.ownshipSnapshot || prev.fixtures !== next.fixtures) return true;
  if (
    prev.speedSource !== next.speedSource ||
    prev.manualSpeedKn !== next.manualSpeedKn ||
    prev.setDeg !== next.setDeg ||
    prev.driftKn !== next.driftKn
  ) {
    return true;
  }
  if (
    prev.rangeNm !== next.rangeNm ||
    prev.rangeUnit !== next.rangeUnit ||
    prev.effectiveModes.presentationMode !== next.effectiveModes.presentationMode
  ) {
    return true;
  }
  if (
    prev.ebl1 !== next.ebl1 ||
    prev.ebl2 !== next.ebl2 ||
    prev.vrm1 !== next.vrm1 ||
    prev.vrm2 !== next.vrm2 ||
    prev.eblOffset !== next.eblOffset
  ) {
    return true;
  }
  if (
    prev.cursor.rangeNm !== next.cursor.rangeNm ||
    prev.cursor.bearingDeg !== next.cursor.bearingDeg
  ) {
    return true;
  }
  return false;
}

/**
 * Single canonical post-mutation derived-state pipeline.
 * SOLE caller of finalizeState, refreshTrialManeuver, and refreshNmeaOut across model.mjs.
 * Guarantees strict invariant order:
 *   0. 0-tick blindSectorActive sync (when transmit & blind-sector fields mutated)
 *   1. finalizeState(working, { cursorMoved })
 *   2. refreshTrialManeuver(next, effOwnship)
 *   3. refreshNmeaOut(next, effOwnship)
 */
function commitDerivedState(state, effOwnship = null, options = null) {
  const opts = options && typeof options === "object" ? options : null;
  const prev = opts ? (ownProp(opts, "prevState") ?? null) : null;
  const cursorMoved = Boolean(opts && ownProp(opts, "cursorMoved") === true);
  const forceTrial = Boolean(opts && ownProp(opts, "refreshTrial") === true);
  const forceNmea = opts && Object.hasOwn(opts, "refreshNmea") ? opts.refreshNmea : undefined;
  const maritimeBus = opts ? (ownProp(opts, "maritimeBus") ?? null) : null;

  let working = state;

  // Step 0 (C7-M04): immediate 0-tick blindSectorActive sync when blind-sector settings mutate in TX
  if (
    working.powerState === "transmit" &&
    prev !== null &&
    (prev.blindSector1On !== working.blindSector1On ||
      prev.blindSector2On !== working.blindSector2On ||
      prev.blindSectors !== working.blindSectors)
  ) {
    const busScenarioId = maritimeBus && typeof maritimeBus === "object"
      ? ownProp(maritimeBus, "scenarioId")
      : undefined;
    const scenarioForBlind =
      resolveScenarioForBus(busScenarioId) ||
      resolveScenarioForBus(working.radarMap.loadedScenarioId);
    const active = computeBlindSectorActive(scenarioForBlind, working);
    if (working.lastSignalSummary.blindSectorActive !== active) {
      working = {
        ...working,
        lastSignalSummary: {
          ...working.lastSignalSummary,
          blindSectorActive: active,
        },
      };
    }
  }

  // Step 1: finalizeState ALWAYS runs FIRST
  let next = finalizeState(working, cursorMoved ? { cursorMoved: true } : null);

  // Step 2: refreshTrialManeuver ALWAYS runs SECOND (strictly after finalizeState)
  if (next.powerState !== "transmit" || !next.arpaAis || next.arpaAis.trial.mode === "OFF") {
    if (next.trialResult !== null) {
      next = { ...next, trialResult: null };
    }
  } else if (
    forceTrial ||
    prev === null ||
    prev.powerState !== next.powerState ||
    prev.arpaAis !== next.arpaAis ||
    prev.ownshipSnapshot !== next.ownshipSnapshot ||
    prev.effectiveModes.vectorMode !== next.effectiveModes.vectorMode ||
    next.trialResult === null
  ) {
    next = refreshTrialManeuver(next, effOwnship);
  }

  // Step 3: refreshNmeaOut ALWAYS runs THIRD (strictly after finalizeState & refreshTrialManeuver)
  if (next.powerState === "off" || next.powerState === "warmup") {
    if (next.nmeaOut.length > 0) {
      next = { ...next, nmeaOut: [] };
    }
  } else if (forceNmea === true || (forceNmea !== false && needsNmeaRefresh(prev, next))) {
    next = refreshNmeaOut(next, effOwnship);
  }

  return next;
}

/**
 * Single-source-of-truth predicate for zero-dt AIS widening repopulation (C5-M03 + C7-H03).
 * Covers ALL dispatchers (Menu, SXGA boxes, F-keys, REF toggle, keypad, knobs):
 *   1. aisDisplayMode widening (OFF/FILT/ACT_ONLY -> different non-OFF mode)
 *   2. aisFilterRangeNm increase in FILT mode while hidden AIS targets exist
 *   3. ownSpeedValid false->true (speedSource or REF designation), aisCpaAlarmOn false->true,
 *      cpaLimitNm increase, or tcpaLimitMin increase in ACT_ONLY/FILT while hidden AIS targets exist
 */
function shouldZeroDtRepopulateAis(prevState, nextState, maritimeBus = null) {
  if (!prevState || !nextState) return false;
  if (prevState.powerState !== nextState.powerState) return false;
  if (nextState.powerState !== "transmit" && nextState.powerState !== "standby") {
    return false;
  }
  const prevAa = prevState.arpaAis;
  const nextAa = nextState.arpaAis;
  if (!prevAa || !nextAa || !nextAa.ais) return false;
  if (nextState.fixtures.aisFeedFault === true || nextAa.ais.feedActive !== true) {
    return false;
  }
  const prevMode = prevAa.ais.displayMode;
  const nextMode = nextAa.ais.displayMode;
  if (nextMode === "OFF") return false;

  // 1. Display mode widened (OFF->ALL/FILT/ACT_ONLY, FILT->ALL/ACT_ONLY, ACT_ONLY->ALL/FILT)
  if (nextMode !== prevMode && prevMode !== "ALL") {
    return true;
  }

  const busAis = maritimeBus && typeof maritimeBus === "object"
    ? ownProp(maritimeBus, "aisTargets")
    : undefined;
  const hasHiddenTargets =
    nextAa.ais.filteredOutCount > 0 ||
    nextAa.ais.totalReceived > nextAa.ais.displayedCount ||
    (Array.isArray(busAis) && busAis.length > nextAa.ais.displayedCount);
  if (!hasHiddenTargets) return false;

  // 2. FILT range filter widened
  if (nextMode === "FILT" && nextAa.ais.filterRangeNm > prevAa.ais.filterRangeNm) {
    return true;
  }

  // 3. AIS CPA sensitivity or ownship speed validity widened in ACT_ONLY or FILT
  if (nextMode === "ACT_ONLY" || nextMode === "FILT") {
    const canEvaluateAisCpaNow =
      !nextState.fixtures.headingSensorFault &&
      !nextState.fixtures.gpsSensorFault &&
      nextAa.ownSpeedValid === true &&
      nextAa.ais.cpaAlarmOn === true;
    if (!canEvaluateAisCpaNow) return false;

    const speedBecameValid = prevAa.ownSpeedValid !== true && nextAa.ownSpeedValid === true;
    const aisCpaTurnedOn = prevAa.ais.cpaAlarmOn !== true && nextAa.ais.cpaAlarmOn === true;
    const cpaWidened = nextAa.cpaLimitNm > prevAa.cpaLimitNm + 1e-9;
    const tcpaWidened = nextAa.tcpaLimitMin > prevAa.tcpaLimitMin;
    if (speedBecameValid || aisCpaTurnedOn || cpaWidened || tcpaWidened) {
      return true;
    }
  }

  return false;
}

function runZeroDtRefreshForPowerState(state, maritimeBus, sensorObservation) {
  if (state.powerState === "transmit") {
    return runTransmitSignalAndArpaStep(state, maritimeBus, sensorObservation, state.simTick, 0);
  }
  if (state.powerState === "standby") {
    return runStandbyArpaStep(state, maritimeBus, sensorObservation, state.simTick, 0);
  }
  return state;
}

function commitOperationalState(prevState, nextState, context = null) {
  if (nextState === prevState) return prevState;
  const ctx = context && typeof context === "object" ? context : null;
  const effOwnship = ctx ? (ownProp(ctx, "effOwnship") ?? null) : null;
  const maritimeBus = ctx ? (ownProp(ctx, "maritimeBus") ?? null) : null;
  const sensorObservation = ctx ? (ownProp(ctx, "sensorObservation") ?? null) : null;
  const cursorMoved = Boolean(ctx && ownProp(ctx, "cursorMoved") === true);
  const refreshTrial = Boolean(ctx && ownProp(ctx, "refreshTrial") === true);
  const hasRefreshNmea = Boolean(ctx && Object.hasOwn(ctx, "refreshNmea"));
  const refreshNmea = hasRefreshNmea ? ctx.refreshNmea : undefined;

  if (shouldZeroDtRepopulateAis(prevState, nextState, maritimeBus)) {
    return runZeroDtRefreshForPowerState(nextState, maritimeBus, sensorObservation);
  }

  return commitDerivedState(nextState, effOwnship, {
    prevState,
    cursorMoved,
    refreshTrial,
    ...(hasRefreshNmea ? { refreshNmea } : {}),
    maritimeBus,
  });
}

function syncRadarMapFromScenario(state, scenario) {
  const rm = scenario && typeof scenario === "object" ? ownProp(scenario, "radarMap") : undefined;
  if (!rm || typeof rm !== "object") return state.radarMap;
  const navLines = ownProp(rm, "navLines");
  const waypoints = ownProp(rm, "waypoints");
  const marks = ownProp(rm, "marks");
  const scenId = ownProp(scenario, "id");
  return {
    ...state.radarMap,
    loadedScenarioId: typeof scenId === "string" && scenId ? scenId : null,
    navLinesCount: Array.isArray(navLines) ? navLines.length : 0,
    waypointsCount: Array.isArray(waypoints) ? waypoints.length : 0,
    scenarioMarksCount: Array.isArray(marks) ? marks.length : 0,
  };
}

function stepTmOriginOneSecond(state, effOwnship) {
  if (state.effectiveModes.motionMode !== "TM" || state.powerState !== "transmit") {
    return { tmOriginNm: state.tmOriginNm, didReset: false };
  }
  const spd = state.effectiveModes.speedSource === "MAN"
    ? state.manualSpeedKn
    : (state.effectiveModes.speedSource === "LOG"
      ? (effOwnship.stwKn ?? effOwnship.sogKn)
      : effOwnship.sogKn);
  const crs = state.effectiveModes.hdgValid ? effOwnship.cogDeg : 0;
  const screenUpDeg = getScreenUpHeadingDeg(state);
  const screenCourseRad = normalizeDeg360(crs - screenUpDeg) * DEG_TO_RAD;
  const stepNm = Math.max(0, spd) / 3600;
  const nextXNm = state.tmOriginNm.xNm + stepNm * Math.sin(screenCourseRad);
  const nextYNm = state.tmOriginNm.yNm - stepNm * Math.cos(screenCourseRad);
  const xFrac = nextXNm / state.rangeNm;
  const yFrac = nextYNm / state.rangeNm;
  const rxFrac = round4(xFrac);
  const ryFrac = round4(yFrac);
  const resetFrac = FAR2127_RADAR_SPECS.tmResetEdgeFrac;

  if (Math.hypot(xFrac, yFrac) >= resetFrac || Math.hypot(rxFrac, ryFrac) > resetFrac) {
    // Auto-reset to 75% opposite ownship course (guaranteed hypot <= 0.75 after round4)
    const clamped = clampOffsetVec(-Math.sin(screenCourseRad) * resetFrac, Math.cos(screenCourseRad) * resetFrac, resetFrac);
    return {
      tmOriginNm: {
        xNm: round4(clamped.xFrac * state.rangeNm),
        yNm: round4(clamped.yFrac * state.rangeNm),
        xFrac: clamped.xFrac,
        yFrac: clamped.yFrac,
      },
      didReset: true,
    };
  }
  return {
    tmOriginNm: {
      xNm: round4(nextXNm),
      yNm: round4(nextYNm),
      xFrac: rxFrac,
      yFrac: ryFrac,
    },
    didReset: false,
  };
}

function computeResetTmOrigin(state, effOwnship) {
  const crs = state.effectiveModes.hdgValid
    ? (effOwnship ? effOwnship.cogDeg : state.ownshipSnapshot.cogDeg)
    : 0;
  const screenUpDeg = getScreenUpHeadingDeg(state);
  const screenCourseRad = normalizeDeg360(crs - screenUpDeg) * DEG_TO_RAD;
  const resetFrac = FAR2127_RADAR_SPECS.tmResetEdgeFrac;
  const clamped = clampOffsetVec(-Math.sin(screenCourseRad) * resetFrac, Math.cos(screenCourseRad) * resetFrac, resetFrac);
  return {
    xNm: round4(clamped.xFrac * state.rangeNm),
    yNm: round4(clamped.yFrac * state.rangeNm),
    xFrac: clamped.xFrac,
    yFrac: clamped.yFrac,
  };
}

/* ========================================================================== *
 * 6. Signal & ARPA Pipeline Execution (Zero TypedArray Leakage!)
 * ========================================================================== */

function mergePreservedZeroDtAlarms(prevAlarms, steppedAlarms, preserveIds) {
  if (!prevAlarms || !Array.isArray(prevAlarms.queue) || preserveIds.length === 0) {
    return steppedAlarms;
  }
  const existingIds = Object.create(null);
  const nextQueue = Array.isArray(steppedAlarms.queue) ? steppedAlarms.queue.slice() : [];
  for (let i = 0; i < nextQueue.length; i++) {
    if (nextQueue[i] && typeof nextQueue[i].id === "string") existingIds[nextQueue[i].id] = true;
  }
  const nextAckSigs = { ...(steppedAlarms.ackedSignatures || {}) };
  const prevAckSigs = prevAlarms.ackedSignatures || {};
  let added = false;
  for (let i = 0; i < prevAlarms.queue.length; i++) {
    const al = prevAlarms.queue[i];
    if (!al || typeof al.id !== "string") continue;
    if (!preserveIds.includes(al.id) || existingIds[al.id]) continue;
    nextQueue.push({ ...al });
    existingIds[al.id] = true;
    if (Object.hasOwn(prevAckSigs, al.id)) {
      nextAckSigs[al.id] = prevAckSigs[al.id];
    }
    added = true;
  }
  if (!added) return steppedAlarms;
  nextQueue.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.alrId < b.alrId ? -1 : (a.alrId > b.alrId ? 1 : 0);
  });
  let unackedCount = 0;
  let topUnackedAlarm = null;
  for (let i = 0; i < nextQueue.length; i++) {
    if (!nextQueue[i].acked) {
      unackedCount += 1;
      if (topUnackedAlarm === null) topUnackedAlarm = nextQueue[i];
    }
  }
  return {
    queue: nextQueue,
    activeCount: nextQueue.length,
    unackedCount,
    buzzerActive: unackedCount > 0,
    topAlarm: nextQueue.length > 0 ? nextQueue[0] : null,
    topUnackedAlarm,
    ackedSignatures: nextAckSigs,
  };
}

function runZeroDtArpaRefresh(prevArpa, stepParams) {
  // Zero-dt refresh (stby_tx, training-fixture, inst_*, skipWarmup boot, exact warmup completion):
  // Refresh ownship/AIS/fusion/sensor/HW alarms without burning watchAlarm.remainingSec,
  // without advancing ARPA acqTicks/missTicks/status/pastPosHistory, and without advancing
  // guard-zone or AZ auto-acquisition state machines.
  const prevWatch = prevArpa.watchAlarm;
  const prevById = Object.create(null);
  const zeroDtShadowedIds = Array.isArray(stepParams.shadowedTargetIds)
    ? stepParams.shadowedTargetIds.slice()
    : [];
  const seededTargets = [];
  for (let i = 0; i < prevArpa.arpaTargets.length; i++) {
    const t = prevArpa.arpaTargets[i];
    if (!t) continue;
    prevById[t.targetId] = t;
    if (t.status === "acquiring") {
      // Setting acqTicks=0 & missTicks=0 prevents M2 (+1) from ever crossing >=2 thresholds
      seededTargets.push({ ...t, stabilized: false, acqTicks: 0, missTicks: 0 });
    } else if (t.status === "tracking") {
      seededTargets.push({ ...t, stabilized: true, missTicks: 0 });
    } else {
      // Lost targets MUST stay undetected on dtSec===0 so M2 Steps 1-8 never promote them into
      // tracking, REF, [FUSION], or cpaDanger, and never drop them from ttLost or reset lostAcked.
      if (typeof t.sourceId === "string" && t.sourceId) zeroDtShadowedIds.push(t.sourceId);
      if (typeof t.mmsi === "string" && t.mmsi) zeroDtShadowedIds.push(t.mmsi);
      seededTargets.push({
        ...t,
        missTicks: Math.max(Number.isFinite(t.missTicks) ? t.missTicks : 0, 5),
      });
    }
  }
  const prevAisByMmsi = Object.create(null);
  for (let i = 0; i < prevArpa.ais.targets.length; i++) {
    const a = prevArpa.ais.targets[i];
    if (a && typeof a.mmsi === "string") prevAisByMmsi[a.mmsi] = a;
  }

  const seededArpa = {
    ...prevArpa,
    arpaTargets: seededTargets,
    az1: { ...prevArpa.az1, enabled: false },
    az2: { ...prevArpa.az2, enabled: false },
    guard1: { ...prevArpa.guard1, mode: "OFF" },
    guard2: { ...prevArpa.guard2, mode: "OFF" },
    watchAlarm: prevWatch.enabled && !prevWatch.expired
      ? { ...prevWatch, enabled: false }
      : prevWatch,
  };

  const stepped = stepFar2127ArpaAis(
    seededArpa,
    Object.assign(Object.create(null), stepParams, {
      shadowedTargetIds: zeroDtShadowedIds,
      dtSec: 0,
    })
  );

  const restoredTargets = [];
  let hasUnackedLost = false;
  for (let i = 0; i < stepped.arpaTargets.length; i++) {
    const t = stepped.arpaTargets[i];
    const prev = Object.hasOwn(prevById, t.targetId) ? prevById[t.targetId] : null;
    if (!prev) {
      restoredTargets.push(t);
      continue;
    }
    if (prev.status === "lost") {
      if (!prev.lostAcked) hasUnackedLost = true;
      restoredTargets.push({
        ...prev,
        bearingDeg: t.bearingDeg,
        bearingRef: t.bearingRef,
        vector: { ...prev.vector, mode: stepped.effectiveVectorMode },
      });
    } else {
      restoredTargets.push({
        ...t,
        status: prev.status,
        stabilized: prev.stabilized,
        acqTicks: prev.acqTicks,
        missTicks: prev.missTicks,
        lostAcked: prev.lostAcked,
        pastPosHistory: prev.pastPosHistory,
        lastPastPosTick: prev.lastPastPosTick,
        pastPositions: prev.pastPositions,
        lastSeenTick: prev.lastSeenTick,
      });
    }
  }

  const restoredAisTargets = stepped.ais.targets.map(a => {
    const prevA = a && typeof a.mmsi === "string" && Object.hasOwn(prevAisByMmsi, a.mmsi)
      ? prevAisByMmsi[a.mmsi]
      : null;
    if (!prevA) return a;
    return {
      ...a,
      pastPosHistory: prevA.pastPosHistory,
      lastPastPosTick: prevA.lastPastPosTick,
      pastPositions: prevA.pastPositions,
    };
  });

  const preserveAlarmIds = [];
  if (prevArpa.guard1.mode === "IN" && prevArpa.guard1.triggered) preserveAlarmIds.push("guard1In");
  if (prevArpa.guard1.mode === "OUT" && prevArpa.guard1.triggered) preserveAlarmIds.push("guard1Out");
  if (prevArpa.guard2.mode === "IN" && prevArpa.guard2.triggered) preserveAlarmIds.push("guard2In");
  if (prevArpa.guard2.mode === "OUT" && prevArpa.guard2.triggered) preserveAlarmIds.push("guard2Out");
  if (hasUnackedLost) preserveAlarmIds.push("ttLost");

  const mergedAlarms = mergePreservedZeroDtAlarms(prevArpa.alarms, stepped.alarms, preserveAlarmIds);

  const zeroDtArpa = {
    ...stepped,
    arpaTargets: restoredTargets,
    ais: { ...stepped.ais, targets: restoredAisTargets },
    az1: prevArpa.az1,
    az2: prevArpa.az2,
    guard1: prevArpa.guard1,
    guard2: prevArpa.guard2,
    watchAlarm: prevWatch,
    targetFullMan: prevArpa.targetFullMan,
    targetFullAuto: prevArpa.targetFullAuto,
    capacityStatus: prevArpa.capacityStatus,
    lastCapacityCue: prevArpa.lastCapacityCue,
    alarms: mergedAlarms,
  };
  return reprojectFar2127PastPositions(zeroDtArpa, {
    ownship: (stepParams.worldState && ownProp(stepParams.worldState, "ownship")) || stepped.lastOwnship,
  });
}

function runTransmitSignalAndArpaStep(state, maritimeBus, sensorObservation, simTick, dtSec) {
  const { effectiveScenario, effectiveWorldState, effOwnship } =
    buildEffectiveWorldAndScenario(state, maritimeBus, sensorObservation, simTick);

  const signalRadarState = buildFar2127RadarSignalState({ ...state, simTick });
  const nullWorld = buildNullProtoWorldState(effectiveWorldState);
  const nullScenario = buildNullProtoSignalScenario(effectiveScenario);
  const scenSeed = ownProp(effectiveScenario, "seed");
  const sig = evaluateFar2127PolarEchoGrid(
    Object.assign(Object.create(null), {
      worldState: nullWorld,
      scenario: nullScenario,
      radarState: buildNullProtoRadarState(signalRadarState),
      seed: Number.isInteger(scenSeed) ? scenSeed : 21271,
      simTick,
    })
  );

  // Extract ONLY JSON-canonical summary; discard sig.grid (Uint8Array) & sig.shadowMinRangeByBearing (Float32Array) immediately!
  const visibleContacts = Array.isArray(sig.visibleContacts) ? sig.visibleContacts : [];
  const shadowedTargetIds = Array.isArray(sig.shadowedTargetIds) ? sig.shadowedTargetIds.slice() : [];
  const lastSignalSummary = {
    visibleContactCount: visibleContacts.length,
    shadowedTargetIds,
    sartActive: Boolean(sig.sartActive),
    pmArcLevel: cleanZero(round4(Number.isFinite(sig.pmArcLevel) ? sig.pmArcLevel : 0)),
    tunePeakRatio: cleanZero(round4(Number.isFinite(sig.tunePeakRatio) ? sig.tunePeakRatio : 0)),
    blindSectorActive: computeBlindSectorActive(effectiveScenario, state),
    stats: {
      peakLevel: cleanZero(sig.stats?.peakLevel ?? 0),
      sartModeActive: Boolean(sig.stats?.sartModeActive),
      sartDotsRendered: cleanZero(sig.stats?.sartDotsRendered ?? 0),
      sartPeakLevel: cleanZero(sig.stats?.sartPeakLevel ?? 0),
      sartEnergy: cleanZero(round2(sig.stats?.sartEnergy ?? 0)),
      secondTraceCount: cleanZero(sig.stats?.secondTraceCount ?? 0),
      azimuthFault: Boolean(sig.stats?.azimuthFault),
      headlineFault: Boolean(sig.stats?.headlineFault),
      headlineShiftDeg: cleanZero(round3(sig.stats?.headlineShiftDeg ?? 0)),
    },
  };

  const arpaRadarState = buildNullProtoRadarState(buildArpaRadarState(state));
  const nullFixtures = toNullProtoShallow(state.fixtures);
  const nullBus = maritimeBus && typeof maritimeBus === "object" ? toNullProtoShallow(maritimeBus) : null;
  const sigPeakLevel = lastSignalSummary.stats.peakLevel;
  let nextArpa = state.arpaAis;
  if (dtSec <= 0) {
    nextArpa = runZeroDtArpaRefresh(
      state.arpaAis,
      Object.assign(Object.create(null), {
        worldState: nullWorld,
        maritimeBus: nullBus,
        radarState: arpaRadarState,
        shadowedTargetIds,
        visibleContacts,
        signalPeakLevel: sigPeakLevel,
        scenario: nullScenario,
        fixtures: nullFixtures,
        simTick,
      })
    );
  } else {
    const sweepCount = Math.round(dtSec);
    const startStepTick = simTick - sweepCount + 1;
    for (let s = 0; s < sweepCount; s++) {
      const stepTick = startStepTick + s;
      nextArpa = stepFar2127ArpaAis(
        nextArpa,
        Object.assign(Object.create(null), {
          worldState: nullWorld,
          maritimeBus: nullBus,
          radarState: arpaRadarState,
          shadowedTargetIds,
          visibleContacts,
          signalPeakLevel: sigPeakLevel,
          scenario: nullScenario,
          fixtures: nullFixtures,
          simTick: stepTick,
          dtSec: 1,
        })
      );
    }
  }

  let next = {
    ...state,
    ownshipSnapshot: buildOwnshipSnapshot(effOwnship, state.fixtures),
    radarMap: syncRadarMapFromScenario(state, effectiveScenario),
    arpaAis: nextArpa,
    pm31: {
      ...state.pm31,
      degraded: Boolean(state.fixtures.pmDegraded),
      arcLevel: state.pm31.active ? lastSignalSummary.pmArcLevel : 0,
    },
    lastSignalSummary,
    statusCue: nextArpa.watchAlarm.displayFrozen
      ? "alarm.watchFreeze"
      : (state.statusCue === "alarm.watchFreeze" ? "" : state.statusCue),
  };

  return commitDerivedState(next, effOwnship, {
    refreshTrial: true,
    refreshNmea: true,
  });
}

function runStandbyArpaStep(state, maritimeBus, sensorObservation, simTick, dtSec) {
  const { effectiveScenario, effectiveWorldState, effOwnship } =
    buildEffectiveWorldAndScenario(state, maritimeBus, sensorObservation, simTick);

  const stepArgs = Object.assign(Object.create(null), {
    worldState: buildNullProtoWorldState(effectiveWorldState),
    maritimeBus: maritimeBus && typeof maritimeBus === "object" ? toNullProtoShallow(maritimeBus) : null,
    radarState: buildNullProtoRadarState(buildArpaRadarState(state)),
    shadowedTargetIds: [],
    visibleContacts: [],
    scenario: buildNullProtoSignalScenario(effectiveScenario),
    fixtures: toNullProtoShallow(state.fixtures),
    simTick,
  });
  let nextArpa = state.arpaAis;
  if (dtSec <= 0) {
    nextArpa = runZeroDtArpaRefresh(state.arpaAis, stepArgs);
  } else {
    const sweepCount = Math.round(dtSec);
    const startStepTick = simTick - sweepCount + 1;
    for (let s = 0; s < sweepCount; s++) {
      const stepTick = startStepTick + s;
      nextArpa = stepFar2127ArpaAis(
        nextArpa,
        Object.assign(Object.create(null), stepArgs, { simTick: stepTick, dtSec: 1 })
      );
    }
  }

  let next = {
    ...state,
    ownshipSnapshot: buildOwnshipSnapshot(effOwnship, state.fixtures),
    radarMap: syncRadarMapFromScenario(state, effectiveScenario),
    arpaAis: nextArpa,
    pm31: { ...state.pm31, degraded: Boolean(state.fixtures.pmDegraded), arcLevel: 0 },
    lastSignalSummary: emptySignalSummary(computeTunePeakRatioLocal(state.dsp, state.fixtures)),
    statusCue: nextArpa.watchAlarm.displayFrozen
      ? "alarm.watchFreeze"
      : (state.statusCue === "alarm.watchFreeze" ? "" : state.statusCue),
  };
  return commitDerivedState(next, effOwnship, {
    refreshTrial: true,
    refreshNmea: true,
  });
}

/* ========================================================================== *
 * 7. Power-Off, Factory Reset, Range / Picture / SART Helpers
 * ========================================================================== */

function powerOffState(state) {
  const base = state.dsp.sartMode ? applySartModeToggle(state, false) : state;
  return commitDerivedState({
    ...base,
    powerState: "off",
    warmupRemainingSec: 0,
    hlOffHeld: false,
    pm31: { ...base.pm31, active: false, arcLevel: 0 },
    selfTest: {
      mode: "none",
      status: "IDLE",
      cpuOk: true,
      romOk: true,
      ramOk: true,
      nmeaOk: true,
      lastControl: null,
      pressCount: 0,
      lcdPatternIndex: 0,
      confirmReset: false,
    },
    menu: { open: false, level: "root", groupIndex: 0, itemIndex: 0, editing: false, draftValue: null },
    targetListOpen: false,
    targetListScroll: 0,
    trails: {
      ...base.trails,
      accumulatedSec: 0,
      ownshipShiftEastNm: 0,
      ownshipShiftNorthNm: 0,
    },
    eblOffset: {
      ...base.eblOffset,
      autoActivatedEbl1: false,
      autoActivatedVrm1: false,
    },
    heldControls: {
      ...base.heldControls,
      power: false,
      powerElapsedMs: 0,
      powerRemainingMs: FAR2127_HOLD_THRESHOLDS_MS.power,
      hl_off: false,
      index_line: false,
      cancel_trails: false,
      target_cancel: false,
      hlOffPendingRelease: Boolean(base.heldControls.hl_off || base.heldControls.hlOffPendingRelease),
      indexLinePendingRelease: Boolean(base.heldControls.index_line || base.heldControls.indexLinePendingRelease),
      cancelTrailsPendingRelease: Boolean(base.heldControls.cancel_trails || base.heldControls.cancelTrailsPendingRelease),
      targetCancelPendingRelease: Boolean(base.heldControls.target_cancel || base.heldControls.targetCancelPendingRelease),
    },
    arpaAis: clearFar2127RuntimeOnStandby(base.arpaAis),
    trialResult: null,
    lastSignalSummary: emptySignalSummary(0),
    nmeaOut: [],
    statusCue: "",
  }, null, { refreshTrial: false, refreshNmea: false });
}

function executeFactoryReset(state, maritimeBus = null, sensorObservation = null) {
  const fresh = initialFar2127State();
  const resetBase = {
    ...fresh,
    powerState: state.powerState,
    warmupRemainingSec: state.warmupRemainingSec,
    onTimeSec: state.onTimeSec,
    txTimeSec: state.txTimeSec,
    sweepAzimuthDeg: state.sweepAzimuthDeg,
    rcuVariant: state.rcuVariant,
    fixtures: { ...state.fixtures },
    instructorOverrides: { ...state.instructorOverrides },
    ownshipSnapshot: { ...state.ownshipSnapshot },
    radarMap: { ...fresh.radarMap, loadedScenarioId: state.radarMap.loadedScenarioId },
    heldControls: {
      ...fresh.heldControls,
      hlOffPendingRelease: Boolean(state.heldControls.hl_off || state.heldControls.hlOffPendingRelease),
      indexLinePendingRelease: Boolean(state.heldControls.index_line || state.heldControls.indexLinePendingRelease),
      cancelTrailsPendingRelease: Boolean(state.heldControls.cancel_trails || state.heldControls.cancelTrailsPendingRelease),
      targetCancelPendingRelease: Boolean(state.heldControls.target_cancel || state.heldControls.targetCancelPendingRelease),
    },
    simTick: state.simTick,
    uiTickMs: state.uiTickMs,
    statusCue: "FACTORY RESET COMPLETE",
  };
  if (resetBase.powerState === "transmit") {
    return {
      ...runTransmitSignalAndArpaStep(resetBase, maritimeBus, sensorObservation, resetBase.simTick, 0),
      statusCue: "FACTORY RESET COMPLETE",
    };
  }
  if (resetBase.powerState === "standby") {
    return {
      ...runStandbyArpaStep(resetBase, maritimeBus, sensorObservation, resetBase.simTick, 0),
      statusCue: "FACTORY RESET COMPLETE",
    };
  }
  return commitDerivedState(resetBase, null, { refreshTrial: false, refreshNmea: false });
}

function applyRangeChange(state, targetRangeNm, nextRangeSet = state.rangeSet) {
  const entry = getFar2127RangeEntry(targetRangeNm, nextRangeSet);
  const nextRangeNm = entry.nm;
  const rangeChanged = Math.abs(nextRangeNm - state.rangeNm) > 1e-9;
  const nextPulse = clampFar2127PulseForRange(nextRangeNm, state.pulseLength);
  const maxRange = nextRangeSet === "NON_IMO" ? 120 : 96;

  let nextZoom = state.zoom;
  if (nextRangeNm <= 0.125 + 1e-9 && nextZoom.active) {
    nextZoom = { active: false, factor: 2, xFrac: 0, yFrac: 0, lat: null, lon: null };
  }
  let nextOffCenter = state.offCenter;
  if (nextRangeNm >= maxRange - 1e-9 && nextOffCenter.active) {
    nextOffCenter = { active: false, xFrac: 0, yFrac: 0 };
  }

  const nextVrm1 = { ...state.vrm1, nm: round3(clamp(state.vrm1.nm, 0, nextRangeNm)) };
  const nextVrm2 = { ...state.vrm2, nm: round3(clamp(state.vrm2.nm, 0, nextRangeNm)) };
  const nextTrails = rangeChanged
    ? {
      ...state.trails,
      eraseEpoch: state.trails.eraseEpoch + 1,
      lastRangeNm: nextRangeNm,
      accumulatedSec: 0,
      ownshipShiftEastNm: 0,
      ownshipShiftNorthNm: 0,
    }
    : state.trails;

  const rawTmXFrac = state.tmOriginNm.xNm / nextRangeNm;
  const rawTmYFrac = state.tmOriginNm.yNm / nextRangeNm;
  const clampedTm = clampOffsetVec(rawTmXFrac, rawTmYFrac, FAR2127_RADAR_SPECS.tmResetEdgeFrac);
  const nextTm = {
    xNm: round4(clampedTm.xFrac * nextRangeNm),
    yNm: round4(clampedTm.yFrac * nextRangeNm),
    xFrac: clampedTm.xFrac,
    yFrac: clampedTm.yFrac,
  };

  return {
    ...state,
    rangeSet: nextRangeSet,
    rangeNm: nextRangeNm,
    pulseLength: nextPulse,
    vrm1: nextVrm1,
    vrm2: nextVrm2,
    zoom: nextZoom,
    offCenter: nextOffCenter,
    trails: nextTrails,
    tmOriginNm: nextTm,
    arpaAis: syncFar2127AisScaledOutlines(state.arpaAis, nextRangeNm),
  };
}

function stepRangeByIndex(state, delta) {
  const table = getFar2127Ranges(state.rangeSet);
  let idx = 0;
  let bestDiff = Infinity;
  for (let i = 0; i < table.length; i++) {
    const d = Math.abs(table[i].nm - state.rangeNm);
    if (d < bestDiff) {
      bestDiff = d;
      idx = i;
    }
  }
  if (delta === 0) return state;
  const step = (typeof delta === "number" && Number.isFinite(delta))
    ? (Math.trunc(delta) || (delta < 0 ? -1 : 1))
    : 1;
  const nextIdx = clamp(idx + step, 0, table.length - 1);
  return applyRangeChange(state, table[nextIdx].nm, state.rangeSet);
}

function applyPicturePreset(state, presetId) {
  const preset = getFar2127PicturePreset(presetId);
  if (!preset) return state;
  return {
    ...state,
    dsp: {
      ...state.dsp,
      picturePreset: preset.id,
      ir: normalizeChoiceLevel(preset.ir),
      es: normalizeChoiceLevel(preset.es),
      eav: normalizeChoiceLevel(preset.eav),
      noiseRej: preset.noiseRej === "ON" ? "ON" : "OFF",
      wiper: normalizeChoiceLevel(preset.wiper),
    },
  };
}

function applySartModeToggle(state, enable) {
  const wantOn = Boolean(enable);
  if (wantOn === state.dsp.sartMode) return state;

  if (wantOn) {
    const saved = {
      rangeNm: state.rangeNm,
      pulseLength: state.pulseLength,
      gain: state.dsp.gain,
      acSea: state.dsp.acSea,
      seaAutoMode: state.dsp.seaAutoMode,
      acRain: state.dsp.acRain,
      rainAutoMode: state.dsp.rainAutoMode,
      tune: state.dsp.tune,
      tuneMode: state.dsp.tuneMode,
      picturePreset: state.dsp.picturePreset,
      ir: state.dsp.ir,
      es: state.dsp.es,
      eav: state.dsp.eav,
      noiseRej: state.dsp.noiseRej,
      secondEchoRej: state.dsp.secondEchoRej,
      wiper: state.dsp.wiper,
    };
    let next = applyRangeChange(state, 12, state.rangeSet);
    const sartDsp = {
      ...next.dsp,
      acSea: 0,
      seaAutoMode: "MAN",
      acRain: 0,
      rainAutoMode: "MAN",
      tuneMode: "MAN",
      tune: 40,
      ir: "OFF",
      es: "OFF",
      eav: "OFF",
      noiseRej: "OFF",
      secondEchoRej: "OFF",
      wiper: "OFF",
      sartMode: true,
      sartSavedDsp: saved,
    };
    next = {
      ...next,
      pulseLength: clampFar2127PulseForRange(12, "L"),
      dsp: sartDsp,
      lastSignalSummary: {
        ...next.lastSignalSummary,
        tunePeakRatio: computeTunePeakRatioLocal(sartDsp, next.fixtures),
      },
      statusCue: "status.sartActive",
    };
    return next;
  }

  // Turning OFF: restore exact pre-SART DSP + range + pulse bit-for-bit (clamped to current rangeSet)!
  const saved = state.dsp.sartSavedDsp;
  if (!saved) {
    return {
      ...state,
      dsp: { ...state.dsp, sartMode: false, sartSavedDsp: null },
      lastSignalSummary: {
        ...state.lastSignalSummary,
        sartActive: Boolean(state.lastSignalSummary.stats.sartDotsRendered > 0),
        stats: { ...state.lastSignalSummary.stats, sartModeActive: false },
      },
      statusCue: "",
    };
  }
  let next = applyRangeChange(state, saved.rangeNm, state.rangeSet);
  const restoredDsp = {
    ...next.dsp,
    gain: saved.gain,
    acSea: saved.acSea,
    seaAutoMode: saved.seaAutoMode,
    acRain: saved.acRain,
    rainAutoMode: saved.rainAutoMode,
    tune: saved.tune,
    tuneMode: saved.tuneMode,
    picturePreset: saved.picturePreset,
    ir: saved.ir,
    es: saved.es,
    eav: saved.eav,
    noiseRej: saved.noiseRej,
    secondEchoRej: saved.secondEchoRej,
    wiper: saved.wiper,
    sartMode: false,
    sartSavedDsp: null,
  };
  next = {
    ...next,
    pulseLength: clampFar2127PulseForRange(next.rangeNm, saved.pulseLength),
    dsp: restoredDsp,
    lastSignalSummary: {
      ...next.lastSignalSummary,
      sartActive: Boolean(next.lastSignalSummary.stats.sartDotsRendered > 0),
      tunePeakRatio: computeTunePeakRatioLocal(restoredDsp, next.fixtures),
      stats: { ...next.lastSignalSummary.stats, sartModeActive: false },
    },
    statusCue: "",
  };
  return next;
}

function toggleOffCenter(state, forceOff = false) {
  if (forceOff || state.offCenter.active) {
    return { ...state, offCenter: { active: false, xFrac: 0, yFrac: 0 } };
  }
  if (state.effectiveModes.motionMode === "TM") {
    return { ...state, statusCue: "status.offCenterDisabledTm" };
  }
  const maxRange = state.rangeSet === "NON_IMO" ? 120 : 96;
  if (state.rangeNm >= maxRange - 1e-9) {
    return { ...state, statusCue: "OFF CENTER UNAVAILABLE AT MAX RANGE" };
  }
  const curAtCenter = Math.hypot(state.cursor.xFrac, state.cursor.yFrac) < 0.02 || state.cursor.region !== "ppi";
  const vec = curAtCenter
    ? { xFrac: 0, yFrac: 0.45 }
    : clampOffsetVec(state.cursor.xFrac, state.cursor.yFrac, FAR2127_RADAR_SPECS.offCenterMaxFrac);
  return {
    ...state,
    offCenter: { active: true, xFrac: vec.xFrac, yFrac: vec.yFrac },
    zoom: { active: false, factor: 2, xFrac: 0, yFrac: 0, lat: null, lon: null },
  };
}

function toggleZoom(state, forceOff = false) {
  if (forceOff || state.zoom.active) {
    return { ...state, zoom: { active: false, factor: 2, xFrac: 0, yFrac: 0, lat: null, lon: null } };
  }
  if (state.rangeNm <= 0.125 + 1e-9) {
    return { ...state, statusCue: "status.zoomDisabledMinRange" };
  }
  if (state.effectiveModes.motionMode === "TM") {
    return { ...state, statusCue: "ZOOM UNAVAILABLE IN TM" };
  }
  const useCursor = state.cursor.region === "ppi";
  let vec = { xFrac: 0, yFrac: 0 };
  let zLat = state.effectiveModes.gpsValid ? state.ownshipSnapshot.lat : null;
  let zLon = state.effectiveModes.gpsValid ? state.ownshipSnapshot.lon : null;
  if (useCursor) {
    const coords = screenPxToRadarCoords(state.cursor.xPx, state.cursor.yPx, state);
    vec = clampOffsetVec(coords.rxFrac, coords.ryFrac, 0.75);
    const distFrac = Math.hypot(vec.xFrac, vec.yFrac);
    const zoomRangeNm = distFrac * state.rangeNm;
    if (
      state.effectiveModes.gpsValid &&
      state.ownshipSnapshot.lat !== null &&
      state.ownshipSnapshot.lon !== null &&
      (zoomRangeNm <= 1e-6 || state.effectiveModes.hdgValid)
    ) {
      const screenBrgDeg = distFrac > 1e-7
        ? normalizeDeg360(Math.atan2(vec.xFrac, -vec.yFrac) * RAD_TO_DEG)
        : 0;
      const trueBrgRad = normalizeDeg360(screenBrgDeg + getScreenUpHeadingDeg(state)) * DEG_TO_RAD;
      const dxNm = zoomRangeNm * Math.sin(trueBrgRad);
      const dyNm = zoomRangeNm * Math.cos(trueBrgRad);
      const rawLat = clamp(state.ownshipSnapshot.lat + dyNm / 60, -85, 85);
      const meanCos = Math.max(0.1, Math.cos(((state.ownshipSnapshot.lat + rawLat) * 0.5) * DEG_TO_RAD));
      zLat = round6(rawLat);
      zLon = round6(wrapLon180(state.ownshipSnapshot.lon + dxNm / (60 * meanCos)));
    } else {
      zLat = null;
      zLon = null;
    }
  }
  return {
    ...state,
    zoom: {
      active: true,
      factor: FAR2127_RADAR_SPECS.zoomFactor,
      xFrac: vec.xFrac,
      yFrac: vec.yFrac,
      lat: zLat,
      lon: zLon,
    },
    offCenter: { active: false, xFrac: 0, yFrac: 0 },
  };
}

function buildOwnshipFallbackRadarCoords(state) {
  const gpsOk =
    state.effectiveModes.gpsValid &&
    state.ownshipSnapshot.lat !== null &&
    state.ownshipSnapshot.lon !== null;
  return {
    xFrac: 0,
    yFrac: 0,
    rxFrac: 0,
    ryFrac: 0,
    rangeNm: 0,
    bearingDeg: 0,
    relBearingDeg: 0,
    dxNm: 0,
    dyNm: 0,
    lat: gpsOk ? state.ownshipSnapshot.lat : null,
    lon: gpsOk ? state.ownshipSnapshot.lon : null,
  };
}

function toggleEblOffset(state) {
  if (state.eblOffset.active) {
    return {
      ...state,
      ebl1: { ...state.ebl1, offsetActive: false, originXFrac: 0, originYFrac: 0, originRangeNm: 0, originBearingDeg: 0, originLat: null, originLon: null },
      ebl2: { ...state.ebl2, offsetActive: false, originXFrac: 0, originYFrac: 0, originRangeNm: 0, originBearingDeg: 0, originLat: null, originLon: null },
      eblOffset: {
        ...state.eblOffset,
        active: false,
        originXFrac: 0,
        originYFrac: 0,
        originRangeNm: 0,
        originBearingDeg: 0,
        originLat: null,
        originLon: null,
        measuredBearingDeg: 0,
        measuredRangeNm: 0,
        autoActivatedEbl1: false,
        autoActivatedVrm1: false,
      },
    };
  }
  const slot = state.eblActiveSlot === 2 ? 2 : 1;
  const vrmSlot = state.vrmActiveSlot === 2 ? 2 : 1;
  const coords = state.cursor.region === "ppi"
    ? screenPxToRadarCoords(state.cursor.xPx, state.cursor.yPx, state)
    : buildOwnshipFallbackRadarCoords(state);
  const orig = {
    offsetActive: true,
    originXFrac: coords.rxFrac,
    originYFrac: coords.ryFrac,
    originRangeNm: coords.rangeNm,
    originBearingDeg: coords.bearingDeg,
    originLat: coords.lat,
    originLon: coords.lon,
  };
  return {
    ...state,
    ebl1: slot === 1 ? { ...state.ebl1, active: true, ...orig } : { ...state.ebl1, offsetActive: false },
    ebl2: slot === 2 ? { ...state.ebl2, active: true, ...orig } : { ...state.ebl2, offsetActive: false },
    vrm1: vrmSlot === 1 ? { ...state.vrm1, active: true } : state.vrm1,
    vrm2: vrmSlot === 2 ? { ...state.vrm2, active: true } : state.vrm2,
    eblOffset: {
      ...state.eblOffset,
      active: true,
      eblSlot: slot,
      linkedVrmSlot: vrmSlot,
      originXFrac: coords.rxFrac,
      originYFrac: coords.ryFrac,
      originRangeNm: coords.rangeNm,
      originBearingDeg: coords.bearingDeg,
      originLat: coords.lat,
      originLon: coords.lon,
      measuredBearingDeg: 0,
      measuredRangeNm: 0,
      autoActivatedEbl1: slot === 1 && !state.ebl1.active,
      autoActivatedVrm1: vrmSlot === 1 && !state.vrm1.active,
    },
  };
}

function dropMarkAtCursor(state) {
  const coords = state.cursor.region === "ppi"
    ? screenPxToRadarCoords(state.cursor.xPx, state.cursor.yPx, state)
    : buildOwnshipFallbackRadarCoords(state);
  let maxNum = 0;
  for (let i = 0; i < state.marks.length; i++) {
    const rawId = state.marks[i] && typeof state.marks[i].id === "string" ? state.marks[i].id : "";
    if (rawId.startsWith("M")) {
      const n = Number.parseInt(rawId.slice(1), 10);
      if (Number.isSafeInteger(n) && n > maxNum) maxNum = n;
    }
  }
  const nextId = `M${String(maxNum + 1).padStart(2, "0")}`;
  const mark = {
    id: nextId,
    type: state.activeMarkType,
    mode: state.originMarkMode,
    xFrac: coords.rxFrac,
    yFrac: coords.ryFrac,
    rangeNm: coords.rangeNm,
    bearingDeg: coords.bearingDeg,
    lat: coords.lat,
    lon: coords.lon,
    createdTick: state.simTick,
  };
  const nextMarks = state.marks.length >= FAR2127_MAX_DROP_MARKS
    ? [...state.marks.slice(state.marks.length - FAR2127_MAX_DROP_MARKS + 1), mark]
    : [...state.marks, mark];
  return { ...state, marks: nextMarks, statusCue: `MARK ${mark.type.toUpperCase()} DROPPED` };
}

/* ========================================================================== *
 * 8. Unified Setting Read / Write (Menu 1-9 & restore-settings)
 * ========================================================================== */

function readMenuSettingValue(state, key) {
  const aa = state.arpaAis;
  const activePiKey = state.pi.activeSet !== "OFF" ? state.pi.activeSet : (state.pi.lastActiveSet || "PI1");
  const activePi = state.pi.sets[activePiKey] || state.pi.sets.PI1;
  switch (key) {
    case "picturePreset": return state.dsp.picturePreset;
    case "ir": return state.dsp.ir;
    case "es": return state.dsp.es;
    case "eav": return state.dsp.eav;
    case "noiseRej": return state.dsp.noiseRej;
    case "secondEchoRej": return state.dsp.secondEchoRej;
    case "wiper": return state.dsp.wiper;
    case "sartMode": return state.dsp.sartMode ? "ON" : "OFF";
    case "pulseLength": return state.pulseLength;
    case "tuneMode": return state.dsp.tuneMode;
    case "seaAutoMode": return state.dsp.seaAutoMode;
    case "rainAutoMode": return state.dsp.rainAutoMode;
    case "piActiveSet": return state.pi.activeSet;
    case "piLineCount": return String(state.pi.lineCount);
    case "piBearingRef": return activePi.bearingRef;
    case "piIntervalNm": return activePi.intervalNm;
    case "piBearingDeg": return activePi.bearingDeg;
    case "cursorSize": return state.cursor.size;
    case "ownShipMark": return state.ownShipMark;
    case "sternMark": return state.sternMark ? "ON" : "OFF";
    case "eblOffsetRef": return state.eblOffset.ref;
    case "originMarkMode": return state.originMarkMode;
    case "guard1Mode": return aa.guard1.mode;
    case "guard1InnerNm": return aa.guard1.innerNm;
    case "guard1OuterNm": return aa.guard1.outerNm;
    case "guard1StartBrg": return roundDegInt360(aa.guard1.startBrgDeg);
    case "guard1EndBrg": return roundDegInt360(aa.guard1.endBrgDeg);
    case "guard1Level": return String(aa.guard1.level);
    case "guard2Mode": return aa.guard2.mode;
    case "guard2InnerNm": return aa.guard2.innerNm;
    case "guard2OuterNm": return aa.guard2.outerNm;
    case "guard2Level": return String(aa.guard2.level);
    case "watchAlarmIntervalMin":
      return Object.hasOwn(WATCH_MIN_TO_LABEL, aa.watchAlarm.intervalMin)
        ? WATCH_MIN_TO_LABEL[aa.watchAlarm.intervalMin]
        : "OFF";
    case "anchorWatchMode": return aa.anchorWatch.enabled ? "ON" : "OFF";
    case "anchorWatchRadiusNm": return aa.anchorWatch.radiusNm;
    case "alarmAudioLevel": return state.alarmAudioLevel;
    case "vectorMode": return aa.vectorMode;
    case "vectorTimeMin": return aa.vectorTimeMin;
    case "cpaAlarmOn": return aa.cpaAlarmOn ? "ON" : "OFF";
    case "cpaLimitNm": return aa.cpaLimitNm;
    case "tcpaLimitMin": return aa.tcpaLimitMin;
    case "pastPosnInterval": return aa.pastPosnInterval;
    case "pastPosnPoints": return String(aa.pastPosnPoints);
    case "az1Active": return aa.az1.enabled ? "ON" : "OFF";
    case "az2Active": return aa.az2.enabled ? "ON" : "OFF";
    case "trialMode": return aa.trial.mode;
    case "trialCourseDeg": return roundDegInt360(aa.trial.trialCourseDeg);
    case "trialSpeedKn": return aa.trial.trialSpeedKn;
    case "trialDelayMin": return aa.trial.delayMin;
    case "aisDisplayMode": return aa.ais.displayMode;
    case "aisFilterRangeNm": return aa.ais.filterRangeNm;
    case "aisCpaAlarmOn": return aa.ais.cpaAlarmOn ? "ON" : "OFF";
    case "fusionEnabled": return aa.fusion.enabled ? "ON" : "OFF";
    case "fusionPriority": return aa.fusion.priority;
    case "targetListSort": return aa.targetListSort;
    case "trailMode": return state.trails.mode;
    case "trailTime": return state.trails.time;
    case "trailNarrow": return state.trails.narrow;
    case "osTrail": return state.trails.osTrail;
    case "radarMapDisplay": return state.radarMap.displayOn ? "ON" : "OFF";
    case "navLinesDisplay": return state.radarMap.navLinesOn ? "ON" : "OFF";
    case "waypointsDisplay": return state.radarMap.waypointsOn ? "ON" : "OFF";
    case "presentationMode": return state.presentationMode;
    case "motionMode": return state.motionMode;
    case "speedSource": return state.speedSource;
    case "manualSpeedKn": return state.manualSpeedKn;
    case "setDeg": return state.setDeg;
    case "driftKn": return state.driftKn;
    case "rangeSet": return state.rangeSet;
    case "rangeUnit": return state.rangeUnit;
    case "ringsOn": return state.ringsOn ? "ON" : "OFF";
    case "f1Macro": return state.fKeyAssignments.f1;
    case "f2Macro": return state.fKeyAssignments.f2;
    case "f3Macro": return state.fKeyAssignments.f3;
    case "f4Macro": return state.fKeyAssignments.f4;
    case "rcuVariant": return state.rcuVariant;
    case "language": return state.language;
    case "radiatorType": return state.antennaType;
    case "antennaRpm": return String(state.antennaRpm);
    case "blindSector1On": return state.blindSector1On ? "ON" : "OFF";
    case "blindSector2On": return state.blindSector2On ? "ON" : "OFF";
    case "colorPalette": return state.paletteId;
    case "echoColor": return state.echoColor;
    case "screenBrillPct": return state.brill.screenPct;
    case "panelDimmerPct": return state.panelDimmer;
    case "ringsBrillPct": return state.brill.ringsPct;
    case "hlBrillPct": return state.brill.hlPct;
    case "marksBrillPct": return state.brill.marksPct;
    case "pm31Mode": return state.pm31.active ? "ON" : "OFF";
    case "onTimeHours": return round2(state.onTimeSec / 3600);
    case "txTimeHours": return round2(state.txTimeSec / 3600);
    default: return null;
  }
}

function applySettingKeyValue(
  state,
  key,
  value,
  effOwnship = null,
  fromRestore = false
) {
  const activePiKey = state.pi.activeSet !== "OFF" ? state.pi.activeSet : (state.pi.lastActiveSet || "PI1");
  const activePi = state.pi.sets[activePiKey] || state.pi.sets.PI1;
  const syncArpaSpeedVectorCpa = (patch, extraState = null) => {
    const nextSpeedSource = ownProp(patch, "speedSource") !== undefined ? ownProp(patch, "speedSource") : state.speedSource;
    const nextHdgValid = !state.fixtures.headingSensorFault;
    const nextOwnSpdValid = nextHdgValid && isActiveSpeedValid(nextSpeedSource, state.fixtures, state.arpaAis);
    return {
      ...state,
      ...(extraState || {}),
      arpaAis: syncFar2127SpeedAndVectorState(state.arpaAis, {
        ...patch,
        speedSource: nextSpeedSource,
        hdgValid: nextHdgValid,
        ownSpeedValid: nextOwnSpdValid,
        ownship: effOwnship || state.arpaAis.lastOwnship,
        fixtures: state.fixtures,
      }),
    };
  };

  switch (key) {
    case "picturePreset":
      return applyPicturePreset(state, value);
    case "ir":
      return { ...state, dsp: { ...state.dsp, ir: String(value) } };
    case "es":
      return { ...state, dsp: { ...state.dsp, es: String(value) } };
    case "eav":
      return { ...state, dsp: { ...state.dsp, eav: String(value) } };
    case "noiseRej":
      return { ...state, dsp: { ...state.dsp, noiseRej: value === "ON" ? "ON" : "OFF" } };
    case "secondEchoRej":
      return { ...state, dsp: { ...state.dsp, secondEchoRej: value === "ON" ? "ON" : "OFF" } };
    case "wiper":
      return { ...state, dsp: { ...state.dsp, wiper: String(value) } };
    case "sartMode":
      return applySartModeToggle(state, value === "ON");
    case "pulseLength":
      return { ...state, pulseLength: clampFar2127PulseForRange(state.rangeNm, value) };
    case "tuneMode": {
      const nextDsp = { ...state.dsp, tuneMode: value === "MAN" ? "MAN" : "AUTO" };
      return {
        ...state,
        dsp: nextDsp,
        lastSignalSummary: {
          ...state.lastSignalSummary,
          tunePeakRatio: computeTunePeakRatioLocal(nextDsp, state.fixtures),
        },
      };
    }
    case "seaAutoMode":
      return { ...state, dsp: { ...state.dsp, seaAutoMode: value === "AUTO" ? "AUTO" : "MAN" } };
    case "rainAutoMode":
      return { ...state, dsp: { ...state.dsp, rainAutoMode: value === "AUTO" ? "AUTO" : "MAN" } };
    case "gain":
      return { ...state, dsp: { ...state.dsp, gain: round1(clamp(value, 0, 100)) } };
    case "acSea":
      return { ...state, dsp: { ...state.dsp, acSea: round1(clamp(value, 0, 100)) } };
    case "acRain":
      return { ...state, dsp: { ...state.dsp, acRain: round1(clamp(value, 0, 100)) } };
    case "tune": {
      const nextDsp = { ...state.dsp, tune: round1(clamp(value, 0, 100)) };
      return {
        ...state,
        dsp: nextDsp,
        lastSignalSummary: {
          ...state.lastSignalSummary,
          tunePeakRatio: computeTunePeakRatioLocal(nextDsp, state.fixtures),
        },
      };
    }
    case "piActiveSet": {
      if (value === "OFF") {
        return { ...state, pi: { ...state.pi, activeSet: "OFF" } };
      }
      if (!PI_SET_ORDER.includes(value)) return state;
      return {
        ...state,
        pi: {
          ...state.pi,
          activeSet: value,
          lastActiveSet: value,
          sets: {
            ...state.pi.sets,
            [value]: { ...state.pi.sets[value], enabled: true },
          },
        },
      };
    }
    case "piLineCount": {
      const n = Number(value);
      return { ...state, pi: { ...state.pi, lineCount: PI_LINE_COUNTS.includes(n) ? n : 2 } };
    }
    case "piBearingRef":
      return {
        ...state,
        pi: {
          ...state.pi,
          sets: { ...state.pi.sets, [activePiKey]: { ...activePi, bearingRef: value === "R" ? "R" : "T" } },
        },
      };
    case "piIntervalNm":
      return {
        ...state,
        pi: {
          ...state.pi,
          sets: { ...state.pi.sets, [activePiKey]: { ...activePi, intervalNm: round2(clamp(value, 0.05, 24.0)) } },
        },
      };
    case "piBearingDeg":
      return {
        ...state,
        pi: {
          ...state.pi,
          sets: { ...state.pi.sets, [activePiKey]: { ...activePi, bearingDeg: normalizeDeg360Round1(value) } },
        },
      };
    case "pi": {
      const setsArr = value && Array.isArray(value.sets) ? value.sets : null;
      if (!setsArr || setsArr.length !== 4) return state;
      const nextSets = { ...state.pi.sets };
      for (let i = 0; i < 4; i++) {
        const id = PI_SET_ORDER[i];
        const s = setsArr[i];
        nextSets[id] = {
          enabled: Boolean(s.enabled),
          bearingDeg: normalizeDeg360Round1(s.bearingDeg),
          bearingRef: s.ref === "R" ? "R" : "T",
          intervalNm: round2(clamp(s.intervalNm, 0.05, 24.0)),
          lengthNm: round2(clamp(s.lengthNm, 0.1, 96.0)),
          truncate: Boolean(s.truncate),
        };
      }
      return { ...state, pi: { ...state.pi, sets: nextSets } };
    }
    case "cursorSize":
      return { ...state, cursor: { ...state.cursor, size: value === "LARGE" ? "LARGE" : "SMALL" } };
    case "ownShipMark":
      return { ...state, ownShipMark: value };
    case "sternMark":
      return { ...state, sternMark: value === "ON" };
    case "eblOffsetRef":
      return { ...state, eblOffset: { ...state.eblOffset, ref: value === "SEA" ? "SEA" : "GND" } };
    case "originMarkMode":
      return { ...state, originMarkMode: value === "SEA" ? "SEA" : "GND" };
    case "guard1Mode":
      return { ...state, arpaAis: updateFar2127ZoneConfig(state.arpaAis, "guard1", { mode: value }) };
    case "guard1InnerNm":
      return { ...state, arpaAis: updateFar2127ZoneConfig(state.arpaAis, "guard1", { innerNm: value }) };
    case "guard1OuterNm":
      return { ...state, arpaAis: updateFar2127ZoneConfig(state.arpaAis, "guard1", { outerNm: value }) };
    case "guard1StartBrg":
      return { ...state, arpaAis: updateFar2127ZoneConfig(state.arpaAis, "guard1", { startBrgDeg: value }) };
    case "guard1EndBrg":
      return { ...state, arpaAis: updateFar2127ZoneConfig(state.arpaAis, "guard1", { endBrgDeg: value }) };
    case "guard1Level":
      return { ...state, arpaAis: updateFar2127ZoneConfig(state.arpaAis, "guard1", { level: Number(value) }) };
    case "guard2Mode":
      return { ...state, arpaAis: updateFar2127ZoneConfig(state.arpaAis, "guard2", { mode: value }) };
    case "guard2InnerNm":
      return { ...state, arpaAis: updateFar2127ZoneConfig(state.arpaAis, "guard2", { innerNm: value }) };
    case "guard2OuterNm":
      return { ...state, arpaAis: updateFar2127ZoneConfig(state.arpaAis, "guard2", { outerNm: value }) };
    case "guard2Level":
      return { ...state, arpaAis: updateFar2127ZoneConfig(state.arpaAis, "guard2", { level: Number(value) }) };
    case "watchAlarmIntervalMin": {
      const mins = Object.hasOwn(WATCH_LABEL_TO_MIN, value) ? WATCH_LABEL_TO_MIN[value] : 0;
      const nextArpa = configureFar2127WatchAlarm(state.arpaAis, { intervalMin: mins, fixtures: state.fixtures });
      return {
        ...state,
        arpaAis: nextArpa,
        statusCue: !nextArpa.watchAlarm.displayFrozen && state.statusCue === "alarm.watchFreeze" ? "" : state.statusCue,
      };
    }
    case "anchorWatchMode":
      return {
        ...state,
        arpaAis: configureFar2127AnchorWatch(state.arpaAis, {
          enabled: value === "ON",
          ownship: state.fixtures.gpsSensorFault ? null : (effOwnship || state.arpaAis.lastOwnship),
          fixtures: state.fixtures,
          relatch: value === "ON",
        }),
      };
    case "anchorWatchRadiusNm":
      return {
        ...state,
        arpaAis: configureFar2127AnchorWatch(state.arpaAis, {
          radiusNm: value,
          ownship: state.fixtures.gpsSensorFault ? null : (effOwnship || state.arpaAis.lastOwnship),
          fixtures: state.fixtures,
        }),
      };
    case "alarmAudioLevel":
      return { ...state, alarmAudioLevel: value };
    case "vectorMode":
      return syncArpaSpeedVectorCpa({ vectorMode: value === "TRUE" ? "TRUE" : "REL" });
    case "vectorTimeMin":
      return syncArpaSpeedVectorCpa({ vectorTimeMin: round1(clamp(value, 0, 60)) });
    case "cpaAlarmOn":
      return syncArpaSpeedVectorCpa({ cpaAlarmOn: value === "ON" });
    case "cpaLimitNm":
      return syncArpaSpeedVectorCpa({ cpaLimitNm: round1(clamp(value, 0.1, 20.0)) });
    case "tcpaLimitMin":
      return syncArpaSpeedVectorCpa({ tcpaLimitMin: Math.round(clamp(value, 1, 99)) });
    case "pastPosnInterval":
      return {
        ...state,
        arpaAis: reprojectFar2127PastPositions(state.arpaAis, {
          pastPosnInterval: value,
          ownship: effOwnship || state.arpaAis.lastOwnship,
        }),
      };
    case "pastPosnPoints":
      return {
        ...state,
        arpaAis: reprojectFar2127PastPositions(state.arpaAis, {
          pastPosnPoints: value === "10" ? 10 : 5,
          ownship: effOwnship || state.arpaAis.lastOwnship,
        }),
      };
    case "az1Active":
      return { ...state, arpaAis: updateFar2127ZoneConfig(state.arpaAis, "az1", { enabled: value === "ON" }) };
    case "az2Active":
      return { ...state, arpaAis: updateFar2127ZoneConfig(state.arpaAis, "az2", { enabled: value === "ON" }) };
    case "trialMode": {
      const own = effOwnship || state.arpaAis.lastOwnship || state.ownshipSnapshot;
      const curTrial = state.arpaAis.trial;
      const initSpeed = (!fromRestore && value !== "OFF" && curTrial.mode === "OFF" && curTrial.trialSpeedKn === 0 && own && own.sogKn > 0)
        ? round1(clamp(own.sogKn, 0, 40))
        : curTrial.trialSpeedKn;
      const initCourse = (!fromRestore && value !== "OFF" && curTrial.mode === "OFF" && curTrial.trialCourseDeg === 0 && own)
        ? normalizeDeg360Round1(own.cogDeg ?? own.hdgDeg ?? 0)
        : curTrial.trialCourseDeg;
      return {
        ...state,
        arpaAis: {
          ...state.arpaAis,
          trial: { ...curTrial, mode: value, trialCourseDeg: initCourse, trialSpeedKn: initSpeed },
        },
      };
    }
    case "trialCourseDeg":
      return {
        ...state,
        arpaAis: { ...state.arpaAis, trial: { ...state.arpaAis.trial, trialCourseDeg: normalizeDeg360Round1(value) } },
      };
    case "trialSpeedKn":
      return {
        ...state,
        arpaAis: { ...state.arpaAis, trial: { ...state.arpaAis.trial, trialSpeedKn: round1(clamp(value, 0, 40)) } },
      };
    case "trialDelayMin":
      return {
        ...state,
        arpaAis: { ...state.arpaAis, trial: { ...state.arpaAis.trial, delayMin: Math.round(clamp(value, 0, 30)) } },
      };
    case "aisDisplayMode":
      return {
        ...state,
        arpaAis: setFar2127AisDisplayMode(state.arpaAis, value),
      };
    case "aisFilterRangeNm":
      return {
        ...state,
        arpaAis: setFar2127AisFilterRange(state.arpaAis, Math.round(clamp(value, 1, 96))),
      };
    case "aisCpaAlarmOn":
      return syncArpaSpeedVectorCpa({ aisCpaAlarmOn: value === "ON" });
    case "fusionEnabled":
      return {
        ...state,
        arpaAis: setFar2127FusionConfig(state.arpaAis, {
          enabled: value === "ON",
          fixtures: state.fixtures,
        }),
      };
    case "fusionPriority":
      return {
        ...state,
        arpaAis: setFar2127FusionConfig(state.arpaAis, {
          priority: value === "AIS" ? "AIS" : "TT",
          fixtures: state.fixtures,
        }),
      };
    case "targetListSort":
      return { ...state, arpaAis: { ...state.arpaAis, targetListSort: value } };
    case "trailMode": {
      const nextMode = value === "TRUE" ? "TRUE" : "REL";
      const changed = nextMode !== state.trails.mode;
      return {
        ...state,
        trails: {
          ...state.trails,
          mode: nextMode,
          ...(changed ? { accumulatedSec: 0, ownshipShiftEastNm: 0, ownshipShiftNorthNm: 0 } : {}),
        },
      };
    }
    case "trailTime":
      return {
        ...state,
        trails: {
          ...state.trails,
          time: value,
          ...(value === "OFF" ? { accumulatedSec: 0, ownshipShiftEastNm: 0, ownshipShiftNorthNm: 0 } : {}),
        },
      };
    case "trailNarrow":
      return { ...state, trails: { ...state.trails, narrow: value } };
    case "osTrail":
      return { ...state, trails: { ...state.trails, osTrail: value } };
    case "radarMapDisplay":
      return { ...state, radarMap: { ...state.radarMap, displayOn: value === "ON" } };
    case "radarMapEnabled":
      return { ...state, radarMap: { ...state.radarMap, displayOn: Boolean(value) } };
    case "navLinesDisplay":
      return { ...state, radarMap: { ...state.radarMap, navLinesOn: value === "ON" } };
    case "waypointsDisplay":
      return { ...state, radarMap: { ...state.radarMap, waypointsOn: value === "ON" } };
    case "presentationMode": {
      const cuLock = value === "CU" ? state.ownshipSnapshot.hdgDeg : state.cuLockedHeadingDeg;
      const modeChanged = value !== state.presentationMode;
      const dropTmForHu = value === "HU" && state.motionMode === "TM";
      return {
        ...state,
        presentationMode: value,
        motionMode: dropTmForHu ? "RM" : state.motionMode,
        tmOriginNm: dropTmForHu ? { xNm: 0, yNm: 0, xFrac: 0, yFrac: 0 } : state.tmOriginNm,
        cuLockedHeadingDeg: cuLock,
        trails: modeChanged
          ? {
            ...state.trails,
            eraseEpoch: state.trails.eraseEpoch + 1,
            accumulatedSec: 0,
            ownshipShiftEastNm: 0,
            ownshipShiftNorthNm: 0,
          }
          : state.trails,
      };
    }
    case "motionMode": {
      const requestedMotion = value === "TM" ? "TM" : "RM";
      const effPresNow = state.fixtures.headingSensorFault ? "HU" : state.presentationMode;
      if (!fromRestore && requestedMotion === "TM" && effPresNow === "HU") {
        return {
          ...state,
          motionMode: "RM",
          tmOriginNm: { xNm: 0, yNm: 0, xFrac: 0, yFrac: 0 },
          statusCue: "TM UNAVAILABLE IN HU",
        };
      }
      const nextMotion = (requestedMotion === "TM" && state.presentationMode !== "HU") ? "TM" : "RM";
      const canActivateTmNow =
        nextMotion === "TM" &&
        !state.fixtures.headingSensorFault &&
        isActiveSpeedValid(state.speedSource, state.fixtures, state.arpaAis);
      const tmOriginNm = nextMotion === "TM"
        ? computeResetTmOrigin({ ...state, motionMode: "TM" }, effOwnship)
        : { xNm: 0, yNm: 0, xFrac: 0, yFrac: 0 };
      return {
        ...state,
        motionMode: nextMotion,
        tmOriginNm,
        offCenter: canActivateTmNow ? { active: false, xFrac: 0, yFrac: 0 } : state.offCenter,
        zoom: canActivateTmNow ? { active: false, factor: 2, xFrac: 0, yFrac: 0, lat: null, lon: null } : state.zoom,
      };
    }
    case "speedSource":
      return syncArpaSpeedVectorCpa({ speedSource: value }, { speedSource: value });
    case "manualSpeedKn": {
      const v = round1(clamp(value, 0, 99.9));
      return syncArpaSpeedVectorCpa({ manualSpeedKn: v }, { manualSpeedKn: v });
    }
    case "setDeg": {
      const v = roundDegInt360(value);
      return syncArpaSpeedVectorCpa({ setDeg: v }, { setDeg: v });
    }
    case "driftKn": {
      const v = round1(clamp(value, 0, 9.9));
      return syncArpaSpeedVectorCpa({ driftKn: v }, { driftKn: v });
    }
    case "imoMode": {
      const nextSet = value ? "IMO" : "NON_IMO";
      return applyRangeChange(state, state.rangeNm, nextSet);
    }
    case "rangeSet": {
      const nextSet = value === "NON_IMO" ? "NON_IMO" : "IMO";
      return applyRangeChange(state, state.rangeNm, nextSet);
    }
    case "rangeNm":
      return applyRangeChange(state, value, state.rangeSet);
    case "rangeUnit":
      return { ...state, rangeUnit: value, vrm1: { ...state.vrm1, unit: value }, vrm2: { ...state.vrm2, unit: value } };
    case "ringsOn":
      return { ...state, ringsOn: value === "ON" };
    case "offCenter":
      return value === "ON"
        ? (state.offCenter.active ? state : toggleOffCenter(state, false))
        : toggleOffCenter(state, true);
    case "zoom":
      return value === "ON"
        ? (state.zoom.active ? state : toggleZoom(state, false))
        : toggleZoom(state, true);
    case "f1Macro":
      return { ...state, fKeyAssignments: { ...state.fKeyAssignments, f1: value } };
    case "f2Macro":
      return { ...state, fKeyAssignments: { ...state.fKeyAssignments, f2: value } };
    case "f3Macro":
      return { ...state, fKeyAssignments: { ...state.fKeyAssignments, f3: value } };
    case "f4Macro":
      return { ...state, fKeyAssignments: { ...state.fKeyAssignments, f4: value } };
    case "rcuVariant":
      return { ...state, rcuVariant: value === "RCU-015" ? "RCU-015" : "RCU-014" };
    case "language":
      return { ...state, language: value === "vi" ? "vi" : "en" };
    case "radiatorType":
      return { ...state, antennaType: value };
    case "antennaRpm":
      return { ...state, antennaRpm: value === "42" || value === 42 ? 42 : 24 };
    case "blindSectors": {
      if (!Array.isArray(value) || value.length === 0) {
        return { ...state, blindSectors: null };
      }
      const nextBs = value.map(sec => ({ ...sec }));
      return {
        ...state,
        blindSectors: nextBs,
        blindSector1On: Boolean(nextBs[0]?.enabled ?? true),
        blindSector2On: nextBs.length > 1 ? Boolean(nextBs[1]?.enabled ?? true) : state.blindSector2On,
      };
    }
    case "blindSector1On": {
      const on = value === "ON";
      const nextBs = Array.isArray(state.blindSectors) && state.blindSectors.length > 0
        ? state.blindSectors.map((sec, idx) => (idx === 0 ? { ...sec, enabled: on } : { ...sec }))
        : state.blindSectors;
      return { ...state, blindSector1On: on, blindSectors: nextBs };
    }
    case "blindSector2On": {
      const on = value === "ON";
      const nextBs = Array.isArray(state.blindSectors) && state.blindSectors.length > 1
        ? state.blindSectors.map((sec, idx) => (idx === 1 ? { ...sec, enabled: on } : { ...sec }))
        : state.blindSectors;
      return { ...state, blindSector2On: on, blindSectors: nextBs };
    }
    case "colorPalette":
      return { ...state, paletteId: value };
    case "echoColor":
      return { ...state, echoColor: value };
    case "screenBrillPct":
      return { ...state, brill: { ...state.brill, screenPct: Math.round(clamp(value, FAR2127_RADAR_SPECS.minBrilliancePct, 100)) } };
    case "panelDimmerPct":
      return { ...state, panelDimmer: Math.round(clamp(value, 0, 100)) };
    case "ringsBrillPct":
      return { ...state, brill: { ...state.brill, ringsPct: Math.round(clamp(value, 0, 100)) } };
    case "hlBrillPct":
      return { ...state, brill: { ...state.brill, hlPct: Math.round(clamp(value, 20, 100)) } };
    case "marksBrillPct":
      return { ...state, brill: { ...state.brill, marksPct: Math.round(clamp(value, 20, 100)) } };
    case "pm31Mode": {
      const on = value === "ON";
      const nextPm = { active: on, degraded: Boolean(state.fixtures.pmDegraded), arcLevel: 0 };
      const arc = computePm31ArcLevelLocal({ ...state, pm31: nextPm });
      return {
        ...state,
        pm31: { ...nextPm, arcLevel: arc },
        lastSignalSummary: state.powerState === "transmit"
          ? { ...state.lastSignalSummary, pmArcLevel: arc }
          : state.lastSignalSummary,
        statusCue: on ? (state.fixtures.pmDegraded ? "status.pm31Degraded" : "status.pm31Active") : "",
      };
    }
    default:
      return state;
  }
}

/* ========================================================================== *
 * 9. Target Matching, Acquisition, Selection, Cancellation & REF Helpers
 * ========================================================================== */

function cursorToPhysicalRadarDxDy(state, effOwnship = null) {
  const coords = screenPxToRadarCoords(state.cursor.xPx, state.cursor.yPx, state);
  if (state.effectiveModes.hdgValid) {
    return coords;
  }
  // Under headingSensorFault, display falls back to Head-Up (screenUpDeg = 0), so
  // coords.bearingDeg is ship-relative. Rotate by physical ownship heading strictly
  // for matching physical True-NE target/echo positions without exposing heading on display.
  const physHdg = (effOwnship && Number.isFinite(effOwnship.hdgDeg))
    ? effOwnship.hdgDeg
    : (state.arpaAis && state.arpaAis.lastOwnship && Number.isFinite(state.arpaAis.lastOwnship.hdgDeg)
      ? state.arpaAis.lastOwnship.hdgDeg
      : 0);
  const physTrueRad = normalizeDeg360(coords.bearingDeg + physHdg) * DEG_TO_RAD;
  return {
    ...coords,
    dxNm: round4(coords.rangeNm * Math.sin(physTrueRad)),
    dyNm: round4(coords.rangeNm * Math.cos(physTrueRad)),
  };
}

function findTrackedTtUnderCursor(state, effOwnship = null) {
  const coords = cursorToPhysicalRadarDxDy(state, effOwnship);
  const captureNm = Math.max(0.45, state.rangeNm * 0.085);
  let best = null;
  let bestDist = captureNm + 1e-9;
  const list = state.arpaAis.arpaTargets;
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    if (!t) continue;
    const d = Math.hypot(t.dxNm - coords.dxNm, t.dyNm - coords.dyNm);
    if (d < bestDist) {
      bestDist = d;
      best = t;
    }
  }
  return best;
}

function findAisTargetUnderCursor(state, effOwnship = null) {
  const coords = cursorToPhysicalRadarDxDy(state, effOwnship);
  const captureNm = Math.max(0.45, state.rangeNm * 0.085);
  let best = null;
  let bestDist = captureNm + 1e-9;
  const list = state.arpaAis.ais.targets;
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (!a || !Number.isFinite(a.dxNm) || !Number.isFinite(a.dyNm)) continue;
    const d = Math.hypot(a.dxNm - coords.dxNm, a.dyNm - coords.dyNm);
    if (d < bestDist) {
      bestDist = d;
      best = a;
    }
  }
  return best;
}

function isCursorNearPpiCenter(state) {
  const dx = state.cursor.xPx - FAR2127_SCREEN_GEOMETRY.ppiCenterX;
  const dy = state.cursor.yPx - FAR2127_SCREEN_GEOMETRY.ppiCenterY;
  return Math.hypot(dx, dy) <= 4;
}

function isOwnshipCenteredCursor(state) {
  return (
    !state.offCenter.active &&
    !state.zoom.active &&
    state.effectiveModes.motionMode !== "TM" &&
    isCursorNearPpiCenter(state)
  );
}

function performManualAcquisition(state, maritimeBus, sensorObservation) {
  if (state.powerState !== "transmit") {
    return { ...state, statusCue: "power.txBlockedWarmup" };
  }
  const { effectiveScenario, effectiveWorldState, effOwnship } =
    buildEffectiveWorldAndScenario(state, maritimeBus, sensorObservation, state.simTick);

  const radarState = buildNullProtoRadarState(buildArpaRadarState(state));
  const nullWorld = buildNullProtoWorldState(effectiveWorldState);
  const nullScenario = buildNullProtoSignalScenario(effectiveScenario);
  const nullFixtures = toNullProtoShallow(state.fixtures);
  const nullBus = maritimeBus && typeof maritimeBus === "object" ? toNullProtoShallow(maritimeBus) : null;
  const hasLandmasses =
    Array.isArray(ownProp(effectiveScenario, "landmasses")) &&
    effectiveScenario.landmasses.length > 0;
  const radarEchoesAvailable =
    resolveEffectiveRadarGain(state.dsp) > 0 &&
    !state.fixtures.triggerFault &&
    !state.fixtures.videoFault &&
    !state.fixtures.azimuthFault;
  const sigSeed = Number.isInteger(ownProp(effectiveScenario, "seed"))
    ? ownProp(effectiveScenario, "seed")
    : 21271;
  let shadowedTargetIds = state.lastSignalSummary.shadowedTargetIds;
  let signalPeakLevel = state.lastSignalSummary.stats.peakLevel;
  const needLivePeak = signalPeakLevel <= 0 && radarEchoesAvailable;
  const maxShadowRangeNm = state.fixtures.stress105Targets
    ? state.rangeNm
    : Math.max(state.rangeNm, FAR2127_RADAR_SPECS.maxArpaRangeNm);

  if (needLivePeak) {
    const liveSig = evaluateFar2127PolarEchoGrid(
      Object.assign(Object.create(null), {
        worldState: nullWorld,
        scenario: nullScenario,
        radarState: buildNullProtoRadarState(buildFar2127RadarSignalState(state)),
        seed: sigSeed,
        simTick: state.simTick,
      })
    );
    signalPeakLevel = cleanZero(liveSig.stats?.peakLevel ?? 0);
    if (Array.isArray(liveSig.shadowedTargetIds)) {
      shadowedTargetIds = liveSig.shadowedTargetIds;
    }
  }

  if (hasLandmasses && radarEchoesAvailable && (!needLivePeak || maxShadowRangeNm > state.rangeNm + 1e-9)) {
    const baseSigRadar = buildFar2127RadarSignalState(state);
    const expandedRange = maxShadowRangeNm > state.rangeNm + 1e-9;
    const shadowSig = evaluateFar2127PolarEchoGrid(
      Object.assign(Object.create(null), {
        worldState: nullWorld,
        scenario: nullScenario,
        radarState: buildNullProtoRadarState({
          ...baseSigRadar,
          rangeNm: maxShadowRangeNm,
          ...(expandedRange ? { pulse: "L", pulseLength: "L" } : {}),
        }),
        seed: sigSeed,
        simTick: state.simTick,
      })
    );
    if (Array.isArray(shadowSig.shadowedTargetIds)) {
      shadowedTargetIds = shadowSig.shadowedTargetIds;
    }
  }
  let res;

  if (isOwnshipCenteredCursor(state) || state.cursor.region !== "ppi") {
    // Ergonomic center/keyboard acquisition: select nearest untracked visible non-shadowed,
    // non-blind-sector radar target within 32 NM
    const trackedSource = Object.create(null);
    for (let i = 0; i < state.arpaAis.arpaTargets.length; i++) {
      const t = state.arpaAis.arpaTargets[i];
      if (t.sourceId) trackedSource[t.sourceId] = true;
      if (t.mmsi) trackedSource[t.mmsi] = true;
    }
    const shadowMap = Object.create(null);
    for (let i = 0; i < shadowedTargetIds.length; i++) shadowMap[shadowedTargetIds[i]] = true;

    const activeBlindSectors = [];
    const scenBlind = (Array.isArray(state.blindSectors) && state.blindSectors.length > 0)
      ? state.blindSectors
      : ownProp(effectiveScenario, "blindSectors");
    if (Array.isArray(scenBlind)) {
      const isFullBlind = sec => {
        if (!sec || ownProp(sec, "enabled") === false) return false;
        const att = ownProp(sec, "attenuation");
        return att === undefined || (typeof att === "number" && Number.isFinite(att) && att >= 0.95);
      };
      if (isFullBlind(scenBlind[0]) && state.blindSector1On) {
        activeBlindSectors.push(toNullProtoShallow(scenBlind[0]));
      }
      if (isFullBlind(scenBlind[1]) && state.blindSector2On) {
        activeBlindSectors.push(toNullProtoShallow(scenBlind[1]));
      }
    }

    let bestTargetId = null;
    let bestRange = Infinity;
    const candidates = effectiveWorldState.targets;
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      if (!c || c.radarVisible === false || !(c.rcsSqm > 0)) continue;
      const cid = `tgt-${c.mmsi}`;
      if (trackedSource[cid] || trackedSource[c.mmsi]) continue;
      if (shadowMap[cid] || shadowMap[c.mmsi]) continue;
      const meanCos = Math.max(0.1, Math.cos(((effOwnship.lat + c.lat) * 0.5) * DEG_TO_RAD));
      const dx = wrapLon180(c.lon - effOwnship.lon) * 60 * meanCos;
      const dy = (c.lat - effOwnship.lat) * 60;
      const rng = Math.hypot(dx, dy);
      if (activeBlindSectors.length > 0 && rng > 1e-6) {
        const candTrueBrg = normalizeDeg360(Math.atan2(dx, dy) * RAD_TO_DEG);
        if (isBearingInFar2127BlindSector(candTrueBrg, activeBlindSectors, effOwnship.hdgDeg)) {
          continue;
        }
      }
      if (rng <= FAR2127_RADAR_SPECS.maxArpaRangeNm && rng < bestRange) {
        bestRange = rng;
        bestTargetId = cid;
      }
    }
    if (bestTargetId) {
      res = acquireFar2127ArpaTarget(
        state.arpaAis,
        nullWorld,
        Object.assign(Object.create(null), {
          radarState,
          fixtures: nullFixtures,
          maritimeBus: nullBus,
          scenario: nullScenario,
          shadowedTargetIds,
          signalPeakLevel,
          targetId: bestTargetId,
          simTick: state.simTick,
        })
      );
    } else {
      res = acquireFar2127ArpaTarget(
        state.arpaAis,
        nullWorld,
        Object.assign(Object.create(null), {
          radarState,
          fixtures: nullFixtures,
          maritimeBus: nullBus,
          scenario: nullScenario,
          shadowedTargetIds,
          signalPeakLevel,
          dxNm: 0,
          dyNm: 0,
          captureRadiusNm: 0.05,
          simTick: state.simTick,
        })
      );
    }
  } else {
    const physCoords = cursorToPhysicalRadarDxDy(state, effOwnship);
    res = acquireFar2127ArpaTarget(
      state.arpaAis,
      nullWorld,
      Object.assign(Object.create(null), {
        radarState,
        fixtures: nullFixtures,
        maritimeBus: nullBus,
        scenario: nullScenario,
        shadowedTargetIds,
        signalPeakLevel,
        dxNm: physCoords.dxNm,
        dyNm: physCoords.dyNm,
        captureRadiusNm: Math.max(0.55, state.rangeNm * 0.1),
        simTick: state.simTick,
      })
    );
  }

  let nextArpa = res.state;
  if (res.ok && res.targetId) {
    const hasEmpty = nextArpa.targetDataSlots.includes(null);
    if (hasEmpty) {
      nextArpa = selectFar2127TargetDataSlot(nextArpa, res.targetId);
    }
  }
  return {
    ...state,
    arpaAis: nextArpa,
    statusCue: res.ok ? `ACQ ${res.targetId}` : (res.statusCue || res.reason || "NO ECHO"),
  };
}

const TARGET_LIST_OVERLAY_RECT = Object.freeze({ x: 940, y: 424, w: 334, h: 386 });
const TARGET_LIST_COVERED_BOXES = Object.freeze(
  Object.assign(Object.create(null), {
    target_data_1: true,
    target_data_2: true,
    target_data_3: true,
  })
);

function isCursorOnTargetListOverlay(cursor) {
  if (!cursor || typeof cursor !== "object") return false;
  if (cursor.region === "box" && cursor.hoverBoxId && TARGET_LIST_COVERED_BOXES[cursor.hoverBoxId]) {
    return true;
  }
  const x = cursor.xPx;
  const y = cursor.yPx;
  return (
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    x >= TARGET_LIST_OVERLAY_RECT.x &&
    x <= TARGET_LIST_OVERLAY_RECT.x + TARGET_LIST_OVERLAY_RECT.w &&
    y >= TARGET_LIST_OVERLAY_RECT.y &&
    y <= TARGET_LIST_OVERLAY_RECT.y + TARGET_LIST_OVERLAY_RECT.h
  );
}

function buildVisibleTargetList(arpaAis) {
  const aa = arpaAis && typeof arpaAis === "object" ? arpaAis : null;
  if (!aa) return [];
  const combined = [];
  const fusionObj = ownProp(aa, "fusion");
  const fusionOn = Boolean(fusionObj && ownProp(fusionObj, "enabled") === true);
  const fusionPriority = fusionObj && ownProp(fusionObj, "priority") === "AIS" ? "AIS" : "TT";

  const arpaTargets = ownProp(aa, "arpaTargets");
  if (Array.isArray(arpaTargets)) {
    for (let i = 0; i < arpaTargets.length; i++) {
      const t = arpaTargets[i];
      if (!t || typeof t !== "object") continue;
      if (fusionOn && ownProp(t, "fused") === true && fusionPriority === "AIS") continue;
      combined.push(t);
    }
  }
  const aisObj = ownProp(aa, "ais");
  const aisTargets = aisObj && typeof aisObj === "object" ? ownProp(aisObj, "targets") : null;
  if (aisObj && ownProp(aisObj, "displayMode") !== "OFF" && Array.isArray(aisTargets)) {
    for (let i = 0; i < aisTargets.length; i++) {
      const a = aisTargets[i];
      if (!a || typeof a !== "object") continue;
      if (fusionOn && ownProp(a, "fused") === true && fusionPriority === "TT") continue;
      combined.push(a);
    }
  }
  return sortFar2127TargetList(combined, ownProp(aa, "targetListSort") || "CPA");
}

function performTargetDataSelect(state, explicitSlotIndex = null, effOwnship = null, scrollDir = 0) {
  let nextArpa = state.arpaAis;
  const isScroll = typeof scrollDir === "number" && Number.isFinite(scrollDir) && scrollDir !== 0;
  const ttUnder = !isScroll && !isOwnshipCenteredCursor(state) && state.cursor.region === "ppi"
    ? findTrackedTtUnderCursor(state, effOwnship)
    : null;
  const aisUnder = !isScroll && !ttUnder && !isOwnshipCenteredCursor(state) && state.cursor.region === "ppi"
    ? findAisTargetUnderCursor(state, effOwnship)
    : null;

  let chosenRef = null;
  if (ttUnder) {
    chosenRef = ttUnder.targetId;
  } else if (aisUnder) {
    nextArpa = setFar2127AisTargetState(nextArpa, aisUnder.mmsi, "select");
    chosenRef = aisUnder.mmsi;
  } else {
    // Cycle across tracked TT targets then displayed AIS targets
    const pool = [
      ...nextArpa.arpaTargets.map(t => ({ ref: t.targetId, isAis: false })),
      ...nextArpa.ais.targets.map(a => ({ ref: a.mmsi, isAis: true })),
    ];
    if (pool.length === 0) {
      return { ...state, statusCue: "NO TARGET" };
    }
    const slotSet = nextArpa.targetDataSlots;
    let pick = null;
    if (isScroll) {
      const slotIdx = explicitSlotIndex !== null ? explicitSlotIndex : 0;
      const curSlotRef = slotSet[slotIdx];
      const otherSlots = slotSet.filter((ref, i) => i !== slotIdx && ref !== null);
      const step = scrollDir < 0 ? -1 : 1;
      const curIdx = curSlotRef !== null ? pool.findIndex(p => p.ref === curSlotRef) : -1;
      if (curIdx >= 0) {
        for (let k = 1; k <= pool.length; k++) {
          const idx = ((curIdx + k * step) % pool.length + pool.length) % pool.length;
          if (!otherSlots.includes(pool[idx].ref)) {
            pick = pool[idx];
            break;
          }
        }
      } else {
        for (let k = 0; k < pool.length; k++) {
          const idx = step > 0 ? k : (pool.length - 1 - k);
          if (!otherSlots.includes(pool[idx].ref)) {
            pick = pool[idx];
            break;
          }
        }
      }
      if (!pick) {
        pick = pool[step > 0 ? 0 : pool.length - 1];
      }
    } else {
      pick = pool.find(p => !slotSet.includes(p.ref)) || null;
      if (!pick) {
        const curSlotRef = explicitSlotIndex !== null ? slotSet[explicitSlotIndex] : slotSet[0];
        const curIdx = pool.findIndex(p => p.ref === curSlotRef);
        pick = pool[(curIdx + 1) % pool.length];
      }
    }
    if (pick.isAis) {
      nextArpa = setFar2127AisTargetState(nextArpa, pick.ref, "select");
    }
    chosenRef = pick.ref;
  }

  nextArpa = explicitSlotIndex !== null
    ? selectFar2127TargetDataSlot(nextArpa, explicitSlotIndex, chosenRef)
    : selectFar2127TargetDataSlot(nextArpa, chosenRef);

  return { ...state, arpaAis: nextArpa, statusCue: `TARGET DATA ${chosenRef}` };
}

function performTargetCancelShort(state, effOwnship) {
  if (state.powerState !== "transmit") return state;
  const ttUnder = !isOwnshipCenteredCursor(state) && state.cursor.region === "ppi"
    ? findTrackedTtUnderCursor(state, effOwnship)
    : null;
  if (ttUnder) {
    const res = cancelFar2127ArpaTarget(state.arpaAis, ttUnder.targetId);
    return { ...state, arpaAis: res.state, statusCue: `CANCEL ${ttUnder.targetId}` };
  }
  const aisUnder = !isOwnshipCenteredCursor(state) && state.cursor.region === "ppi"
    ? findAisTargetUnderCursor(state, effOwnship)
    : null;
  if (aisUnder && aisUnder.activated) {
    let nextArpa = setFar2127AisTargetState(state.arpaAis, aisUnder.mmsi, "sleep");
    const slotIdx = nextArpa.targetDataSlots.indexOf(aisUnder.mmsi);
    if (slotIdx >= 0) {
      nextArpa = clearFar2127TargetDataSlot(nextArpa, slotIdx);
    }
    return { ...state, arpaAis: nextArpa, statusCue: `SLEEP AIS ${aisUnder.mmsi}` };
  }
  // Fallback: cancel TT or sleep activated AIS target in first occupied Target Data slot
  for (let i = 0; i < state.arpaAis.targetDataSlots.length; i++) {
    const ref = state.arpaAis.targetDataSlots[i];
    if (typeof ref === "string" && /^T\d{2,3}$/.test(ref)) {
      const res = cancelFar2127ArpaTarget(state.arpaAis, ref);
      return { ...state, arpaAis: res.state, statusCue: `CANCEL ${ref}` };
    }
    if (typeof ref === "string" && ref.length > 0) {
      let nextArpa = setFar2127AisTargetState(state.arpaAis, ref, "sleep");
      nextArpa = clearFar2127TargetDataSlot(nextArpa, i);
      return { ...state, arpaAis: nextArpa, statusCue: `SLEEP AIS ${ref}` };
    }
  }
  if (state.arpaAis.arpaTargets.length > 0) {
    const lastId = state.arpaAis.arpaTargets[state.arpaAis.arpaTargets.length - 1].targetId;
    const res = cancelFar2127ArpaTarget(state.arpaAis, lastId);
    return { ...state, arpaAis: res.state, statusCue: `CANCEL ${lastId}` };
  }
  return state;
}

function performAlarmAck(state) {
  let res = acknowledgeFar2127Alarm(state.arpaAis, "TOP", { fixtures: state.fixtures });
  let nextArpa = res.state;
  // E13: Pressing ALARM ACK always unfreezes watchDisplayFrozen even if higher-priority alarm was at top
  if (nextArpa.watchAlarm.displayFrozen) {
    const wRes = acknowledgeFar2127Alarm(nextArpa, "watchFreeze", { fixtures: state.fixtures });
    nextArpa = wRes.state;
    if (nextArpa.watchAlarm.displayFrozen) {
      nextArpa = resetFar2127WatchAlarm(nextArpa, { fixtures: state.fixtures });
    }
  }
  return {
    ...state,
    arpaAis: nextArpa,
    statusCue: res.ok || state.arpaAis.watchAlarm.displayFrozen ? "ALARM ACK" : state.statusCue,
  };
}

/* ========================================================================== *
 * 10. All 18 F-Key Macros, Menu Actions & All 128 SXGA Screen Box Actions
 * ========================================================================== */

function openMenuAtGroup(state, groupIndex, itemIndex = 0) {
  return {
    ...state,
    targetListOpen: false,
    targetListScroll: 0,
    selfTest: state.selfTest.mode !== "none" ? { ...state.selfTest, mode: "none", confirmReset: false } : state.selfTest,
    menu: {
      open: true,
      level: "group",
      groupIndex: clamp(groupIndex, 0, FAR2127_MAIN_MENU_TREE.length - 1),
      itemIndex: clamp(itemIndex, 0, FAR2127_MAIN_MENU_TREE[clamp(groupIndex, 0, FAR2127_MAIN_MENU_TREE.length - 1)].items.length - 1),
      editing: false,
      draftValue: null,
    },
  };
}

function executeDiagnosticAction(state, actionId) {
  const clearHlHeld = {
    hlOffHeld: false,
    heldControls: {
      ...state.heldControls,
      hl_off: false,
      hlOffPendingRelease: Boolean(state.heldControls.hl_off || state.heldControls.hlOffPendingRelease),
    },
  };
  if (actionId === "test.selfTest") {
    const hwFault = Boolean(
      state.fixtures.triggerFault ||
      state.fixtures.videoFault ||
      state.fixtures.azimuthFault ||
      state.fixtures.headlineFault
    );
    const nmeaOk = !(state.fixtures.headingSensorFault && state.fixtures.gpsSensorFault);
    return {
      ...state,
      ...clearHlHeld,
      menu: { ...state.menu, open: false, editing: false, draftValue: null },
      targetListOpen: false,
      targetListScroll: 0,
      selfTest: {
        ...state.selfTest,
        mode: "self-test",
        status: hwFault ? "FAULT" : "PASS",
        cpuOk: true,
        romOk: true,
        ramOk: true,
        nmeaOk,
      },
      statusCue: hwFault ? "SELF TEST FAULT" : "status.selfTestPass",
    };
  }
  if (actionId === "test.panelTest") {
    return {
      ...state,
      ...clearHlHeld,
      menu: { ...state.menu, open: false, editing: false, draftValue: null },
      targetListOpen: false,
      targetListScroll: 0,
      selfTest: {
        ...state.selfTest,
        mode: "panel-test",
        lastControl: null,
        pressCount: 0,
      },
      statusCue: "PANEL TEST ACTIVE",
    };
  }
  if (actionId === "test.lcdTest") {
    return {
      ...state,
      ...clearHlHeld,
      menu: { ...state.menu, open: false, editing: false, draftValue: null },
      targetListOpen: false,
      targetListScroll: 0,
      selfTest: {
        ...state.selfTest,
        mode: "lcd-test",
        lcdPatternIndex: 0,
      },
      statusCue: "LCD TEST PATTERN 1/6",
    };
  }
  if (actionId === "system.factoryReset") {
    return {
      ...state,
      ...clearHlHeld,
      menu: { ...state.menu, open: false, editing: false, draftValue: null },
      targetListOpen: false,
      targetListScroll: 0,
      selfTest: {
        ...state.selfTest,
        mode: "confirm-factory-reset",
        confirmReset: false,
      },
      statusCue: "CONFIRM RESTORE DEFAULTS?",
    };
  }
  if (actionId === "mark.dropAtCursor") {
    return dropMarkAtCursor(state);
  }
  if (actionId === "mark.clearAll") {
    return { ...state, marks: [], statusCue: "MARKS CLEARED" };
  }
  if (actionId === "trail.erase") {
    return {
      ...state,
      trails: {
        ...state.trails,
        eraseEpoch: state.trails.eraseEpoch + 1,
        accumulatedSec: 0,
        ownshipShiftEastNm: 0,
        ownshipShiftNorthNm: 0,
      },
      statusCue: "TRAILS ERASED",
    };
  }
  return state;
}

function executeFKeyMacro(state, macroId, maritimeBus, sensorObservation, effOwnship) {
  switch (macroId) {
    case "EBL_OFFSET":
      return toggleEblOffset(state);
    case "OFF_CENTER":
      return toggleOffCenter(state, false);
    case "TRAIL_CYCLE":
      return applySettingKeyValue(state, "trailTime", cycleList(TRAIL_TIME_IDS, state.trails.time, 1), effOwnship);
    case "TRIAL_TOGGLE": {
      const nextMode = cycleList(TRIAL_MODE_CYCLE, state.arpaAis.trial.mode, 1);
      return applySettingKeyValue(state, "trialMode", nextMode, effOwnship);
    }
    case "MODE_CYCLE":
      return applySettingKeyValue(state, "presentationMode", cycleList(FAR2127_PRESENTATION_MODES, state.presentationMode, 1), effOwnship);
    case "TM_RM_TOGGLE":
      return applySettingKeyValue(state, "motionMode", state.motionMode === "TM" ? "RM" : "TM", effOwnship);
    case "CU_TM_RESET": {
      const isTm = state.effectiveModes.motionMode === "TM";
      return {
        ...state,
        cuLockedHeadingDeg: state.ownshipSnapshot.hdgDeg,
        tmOriginNm: isTm
          ? computeResetTmOrigin(state, effOwnship)
          : state.tmOriginNm,
        tmResetCount: isTm ? state.tmResetCount + 1 : state.tmResetCount,
        statusCue: "CU/TM RESET",
      };
    }
    case "ZOOM_TOGGLE":
      return toggleZoom(state, false);
    case "PICTURE_CYCLE":
      return applyPicturePreset(state, cycleList(PICTURE_IDS, state.dsp.picturePreset, 1));
    case "IR_STEP":
      return applySettingKeyValue(state, "ir", cycleList(["OFF", "1", "2", "3"], state.dsp.ir, 1));
    case "ES_STEP":
      return applySettingKeyValue(state, "es", cycleList(["OFF", "1", "2", "3"], state.dsp.es, 1));
    case "EAV_STEP":
      return applySettingKeyValue(state, "eav", cycleList(["OFF", "1", "2", "3"], state.dsp.eav, 1));
    case "SART_TOGGLE":
      return applySartModeToggle(state, !state.dsp.sartMode);
    case "PI_TOGGLE": {
      if (state.pi.activeSet === "OFF") {
        return applySettingKeyValue(state, "piActiveSet", state.pi.lastActiveSet || "PI1");
      }
      return applySettingKeyValue(state, "piActiveSet", "OFF");
    }
    case "AIS_CYCLE":
      return applySettingKeyValue(
        state,
        "aisDisplayMode",
        cycleList(AIS_DISPLAY_CYCLE, state.arpaAis.ais.displayMode, 1),
        effOwnship
      );
    case "PALETTE_CYCLE":
      return applySettingKeyValue(state, "colorPalette", cycleList(FAR2127_PALETTE_IDS, state.paletteId, 1));
    case "PM31_TOGGLE":
      return applySettingKeyValue(state, "pm31Mode", state.pm31.active ? "OFF" : "ON");
    case "TARGET_LIST":
      return {
        ...state,
        targetListOpen: !state.targetListOpen,
        targetListScroll: 0,
        menu: !state.targetListOpen ? { ...state.menu, open: false, editing: false, draftValue: null } : state.menu,
      };
    default:
      return state;
  }
}

function toggleTxStandby(state, maritimeBus, sensorObservation, effOwnship = null) {
  if (state.powerState === "off") return state;
  if (state.powerState === "warmup") {
    return { ...state, statusCue: "power.txBlockedWarmup" };
  }
  if (state.powerState === "standby") {
    const txState = { ...state, powerState: "transmit", statusCue: "" };
    return runTransmitSignalAndArpaStep(txState, maritimeBus, sensorObservation, state.simTick, 0);
  }
  // transmit -> standby
  const clearedArpa = clearFar2127RuntimeOnStandby(state.arpaAis);
  const stbyState = {
    ...state,
    powerState: "standby",
    arpaAis: clearedArpa,
    trialResult: null,
    pm31: { ...state.pm31, arcLevel: 0 },
    trails: {
      ...state.trails,
      eraseEpoch: state.trails.eraseEpoch + 1,
      accumulatedSec: 0,
      ownshipShiftEastNm: 0,
      ownshipShiftNorthNm: 0,
    },
    lastSignalSummary: emptySignalSummary(computeTunePeakRatioLocal(state.dsp, state.fixtures)),
    statusCue: clearedArpa.watchAlarm.displayFrozen ? "alarm.watchFreeze" : "",
  };
  return commitDerivedState(stbyState, effOwnship, { prevState: state, refreshNmea: true });
}

function executeScreenBoxAction(state, actionId, delta, maritimeBus, sensorObservation, effOwnship) {
  if (delta === 0) return state;
  const mag = (typeof delta === "number" && Number.isFinite(delta))
    ? (Math.trunc(delta) || (delta < 0 ? -1 : 1))
    : 1;
  const dir = mag >= 0 ? 1 : -1;
  switch (actionId) {
    // Top-Left
    case "tx.toggle":
      return toggleTxStandby(state, maritimeBus, sensorObservation, effOwnship);
    case "range.stepUp":
      return stepRangeByIndex(state, 1);
    case "range.stepDown":
      return stepRangeByIndex(state, -1);
    case "range.step":
      return stepRangeByIndex(state, mag);
    case "rings.toggle":
      return { ...state, ringsOn: !state.ringsOn };
    case "rings.brillStep":
      return { ...state, brill: { ...state.brill, ringsPct: Math.round(clamp(state.brill.ringsPct + mag * 5, 0, 100)) } };
    case "pulse.cycle":
      return { ...state, pulseLength: cycleFar2127PulseForRange(state.rangeNm, state.pulseLength, 1) };
    case "pulse.step":
      return { ...state, pulseLength: cycleFar2127PulseForRange(state.rangeNm, state.pulseLength, dir) };
    case "pulse.resetDefault":
      return { ...state, pulseLength: getFar2127RangeEntry(state.rangeNm, "NON_IMO").defaultPulse };
    case "mode.cycle":
      return applySettingKeyValue(state, "presentationMode", cycleList(FAR2127_PRESENTATION_MODES, state.presentationMode, 1), effOwnship);
    case "mode.step":
      return applySettingKeyValue(state, "presentationMode", cycleList(FAR2127_PRESENTATION_MODES, state.presentationMode, dir), effOwnship);
    case "mode.menu":
      return openMenuAtGroup(state, 5, 0);
    case "motion.toggle":
      return applySettingKeyValue(state, "motionMode", state.motionMode === "TM" ? "RM" : "TM", effOwnship);
    case "cuTm.reset":
      return executeFKeyMacro(state, "CU_TM_RESET", maritimeBus, sensorObservation, effOwnship);
    case "offCenter.toggle":
      return toggleOffCenter(state, false);
    case "offCenter.reset":
      return toggleOffCenter(state, true);
    case "zoom.toggle":
      return toggleZoom(state, false);
    case "zoom.reset":
      return toggleZoom(state, true);

    // Top DSP
    case "tune.toggleAuto":
      return applySettingKeyValue(state, "tuneMode", state.dsp.tuneMode === "AUTO" ? "MAN" : "AUTO");
    case "tune.step": {
      const nextDsp = { ...state.dsp, tuneMode: "MAN", tune: round1(clamp(state.dsp.tune + mag * 2, 0, 100)) };
      return {
        ...state,
        dsp: nextDsp,
        lastSignalSummary: {
          ...state.lastSignalSummary,
          tunePeakRatio: computeTunePeakRatioLocal(nextDsp, state.fixtures),
        },
      };
    }
    case "gain.select":
      return { ...state, statusCue: `GAIN ${state.dsp.gain}` };
    case "gain.step":
      return { ...state, dsp: { ...state.dsp, gain: round1(clamp(state.dsp.gain + mag * 2, 0, 100)) } };
    case "gain.resetNominal":
      return { ...state, dsp: { ...state.dsp, gain: 55 } };
    case "acSea.toggleAuto":
      return { ...state, dsp: { ...state.dsp, seaAutoMode: state.dsp.seaAutoMode === "AUTO" ? "MAN" : "AUTO" } };
    case "acSea.step":
      return { ...state, dsp: { ...state.dsp, acSea: round1(clamp(state.dsp.acSea + mag * 2, 0, 100)) } };
    case "acRain.toggleAuto":
      return { ...state, dsp: { ...state.dsp, rainAutoMode: state.dsp.rainAutoMode === "AUTO" ? "MAN" : "AUTO" } };
    case "acRain.step":
      return { ...state, dsp: { ...state.dsp, acRain: round1(clamp(state.dsp.acRain + mag * 2, 0, 100)) } };
    case "picture.cycle":
      return applyPicturePreset(state, cycleList(PICTURE_IDS, state.dsp.picturePreset, 1));
    case "picture.step":
      return applyPicturePreset(state, cycleList(PICTURE_IDS, state.dsp.picturePreset, dir));
    case "picture.menu":
      return openMenuAtGroup(state, 0, 0);
    case "hl.temporaryHide":
      return { ...state, hlOffHeld: !state.hlOffHeld };
    case "hl.toggleSternMark":
      return { ...state, sternMark: !state.sternMark };

    // Left DSP
    case "ir.cycle":
      return applySettingKeyValue(state, "ir", cycleList(["OFF", "1", "2", "3"], state.dsp.ir, 1));
    case "ir.step":
      return applySettingKeyValue(state, "ir", cycleList(["OFF", "1", "2", "3"], state.dsp.ir, dir));
    case "ir.off":
      return applySettingKeyValue(state, "ir", "OFF");
    case "es.cycle":
      return applySettingKeyValue(state, "es", cycleList(["OFF", "1", "2", "3"], state.dsp.es, 1));
    case "es.step":
      return applySettingKeyValue(state, "es", cycleList(["OFF", "1", "2", "3"], state.dsp.es, dir));
    case "es.off":
      return applySettingKeyValue(state, "es", "OFF");
    case "eav.cycle":
      return applySettingKeyValue(state, "eav", cycleList(["OFF", "1", "2", "3"], state.dsp.eav, 1));
    case "eav.step":
      return applySettingKeyValue(state, "eav", cycleList(["OFF", "1", "2", "3"], state.dsp.eav, dir));
    case "eav.off":
      return applySettingKeyValue(state, "eav", "OFF");

    // EBL1 / EBL2
    case "ebl1.toggle": {
      if (state.ebl1.active) {
        const base = state.eblOffset.active && state.eblOffset.eblSlot === 1
          ? toggleEblOffset(state)
          : state;
        return {
          ...base,
          ebl1: { ...base.ebl1, active: false },
          eblActiveSlot: 1,
          eblOffset: base.eblOffset.autoActivatedEbl1
            ? { ...base.eblOffset, autoActivatedEbl1: false }
            : base.eblOffset,
        };
      }
      return {
        ...state,
        ebl1: { ...state.ebl1, active: true },
        eblActiveSlot: 1,
        eblOffset: state.eblOffset.autoActivatedEbl1
          ? { ...state.eblOffset, autoActivatedEbl1: false }
          : state.eblOffset,
      };
    }
    case "ebl1.step":
      return { ...state, ebl1: { ...state.ebl1, active: true, deg: normalizeDeg360Round1(state.ebl1.deg + mag * 1) }, eblActiveSlot: 1 };
    case "ebl1.toggleRef":
      return { ...state, ebl1: { ...state.ebl1, ref: state.ebl1.ref === "T" ? "R" : "T" } };
    case "ebl2.toggle": {
      if (state.ebl2.active) {
        const base = state.eblOffset.active && state.eblOffset.eblSlot === 2
          ? toggleEblOffset(state)
          : state;
        return { ...base, ebl2: { ...base.ebl2, active: false }, eblActiveSlot: 2 };
      }
      return { ...state, ebl2: { ...state.ebl2, active: true }, eblActiveSlot: 2 };
    }
    case "ebl2.step":
      return { ...state, ebl2: { ...state.ebl2, active: true, deg: normalizeDeg360Round1(state.ebl2.deg + mag * 1) }, eblActiveSlot: 2 };
    case "ebl2.toggleRef":
      return { ...state, ebl2: { ...state.ebl2, ref: state.ebl2.ref === "T" ? "R" : "T" } };

    // VRM1 / VRM2
    case "vrm1.toggle":
      return {
        ...state,
        vrm1: { ...state.vrm1, active: !state.vrm1.active },
        vrmActiveSlot: 1,
        eblOffset: state.eblOffset.autoActivatedVrm1
          ? { ...state.eblOffset, autoActivatedVrm1: false }
          : state.eblOffset,
      };
    case "vrm1.step": {
      const inc = Math.max(0.01, round3(state.rangeNm * 0.02));
      return { ...state, vrm1: { ...state.vrm1, active: true, nm: round3(clamp(state.vrm1.nm + mag * inc, 0, state.rangeNm)) }, vrmActiveSlot: 1 };
    }
    case "vrm1.toggleUnit": {
      const nextU = cycleList(FAR2127_RANGE_UNITS, state.vrm1.unit, 1);
      return { ...state, vrm1: { ...state.vrm1, unit: nextU } };
    }
    case "vrm2.toggle":
      return { ...state, vrm2: { ...state.vrm2, active: !state.vrm2.active }, vrmActiveSlot: 2 };
    case "vrm2.step": {
      const inc = Math.max(0.01, round3(state.rangeNm * 0.02));
      return { ...state, vrm2: { ...state.vrm2, active: true, nm: round3(clamp(state.vrm2.nm + mag * inc, 0, state.rangeNm)) }, vrmActiveSlot: 2 };
    }
    case "vrm2.toggleUnit": {
      const nextU = cycleList(FAR2127_RANGE_UNITS, state.vrm2.unit, 1);
      return { ...state, vrm2: { ...state.vrm2, unit: nextU } };
    }

    // Bottom Bar
    case "mark.dropAtCursor":
      return dropMarkAtCursor(state);
    case "mark.cycleType":
      return { ...state, activeMarkType: cycleList(MARK_TYPES, state.activeMarkType, dir) };
    case "eblOffset.toggle":
      return toggleEblOffset(state);
    case "pi.toggle": {
      const nextSet = state.pi.activeSet === "OFF"
        ? (state.pi.lastActiveSet || "PI1")
        : cycleList(["PI1", "PI2", "PI3", "PI4", "OFF"], state.pi.activeSet, 1);
      return applySettingKeyValue(state, "piActiveSet", nextSet);
    }
    case "pi.stepInterval": {
      const key = state.pi.activeSet !== "OFF" ? state.pi.activeSet : (state.pi.lastActiveSet || "PI1");
      const cur = state.pi.sets[key].intervalNm;
      return applySettingKeyValue(state, "piIntervalNm", round2(clamp(cur + mag * 0.1, 0.05, 24.0)));
    }
    case "pi.cycleCount": {
      const nextCnt = cycleList(PI_LINE_COUNTS, state.pi.lineCount, 1);
      return { ...state, pi: { ...state.pi, lineCount: nextCnt } };
    }
    case "trail.toggleMode":
      return applySettingKeyValue(state, "trailMode", state.trails.mode === "TRUE" ? "REL" : "TRUE");
    case "trail.erase":
      return executeDiagnosticAction(state, "trail.erase");
    case "trail.cycleTime":
      return applySettingKeyValue(state, "trailTime", cycleList(TRAIL_TIME_IDS, state.trails.time, 1));
    case "trail.stepTime":
      return applySettingKeyValue(state, "trailTime", cycleList(TRAIL_TIME_IDS, state.trails.time, dir));
    case "trail.off":
      return applySettingKeyValue(state, "trailTime", "OFF");
    case "brill.cyclePalette":
      return applySettingKeyValue(state, "colorPalette", cycleList(FAR2127_PALETTE_IDS, state.paletteId, 1));
    case "brill.step":
      return applySettingKeyValue(state, "screenBrillPct", clamp(state.brill.screenPct + mag * 5, FAR2127_RADAR_SPECS.minBrilliancePct, 100));
    case "brill.menu":
      return openMenuAtGroup(state, 7, 0);
    case "menu.toggle":
      return state.menu.open
        ? { ...state, menu: { ...state.menu, open: false, level: "root", editing: false, draftValue: null } }
        : { ...state, targetListOpen: false, targetListScroll: 0, menu: { ...state.menu, open: true, level: "root", editing: false, draftValue: null } };
    case "menu.scroll": {
      if (!state.menu.open) return state;
      if (state.menu.level === "root") {
        const g = (state.menu.groupIndex + dir + FAR2127_MAIN_MENU_TREE.length) % FAR2127_MAIN_MENU_TREE.length;
        return { ...state, menu: { ...state.menu, groupIndex: g, itemIndex: 0 } };
      }
      const grp = FAR2127_MAIN_MENU_TREE[state.menu.groupIndex];
      const it = (state.menu.itemIndex + dir + grp.items.length) % grp.items.length;
      return { ...state, menu: { ...state.menu, itemIndex: it } };
    }
    case "menu.close":
      return { ...state, menu: { ...state.menu, open: false, editing: false, draftValue: null } };

    // Right Nav
    case "nav.hdgInfo":
      return { ...state, statusCue: state.effectiveModes.hdgValid ? `HDG ${state.ownshipSnapshot.hdgDeg}T` : "status.hdgLostFallbackHu" };
    case "nav.cogSogInfo":
      return { ...state, statusCue: `COG ${state.ownshipSnapshot.cogDeg} / SOG ${state.ownshipSnapshot.sogKn}kn` };
    case "nav.posnInfo":
      return { ...state, statusCue: state.effectiveModes.gpsValid ? "POSN OK" : "alarm.gpsFault" };
    case "nav.utcInfo":
      return { ...state, statusCue: `TICK ${state.simTick}s` };
    case "nav.cyclePage":
      return { ...state, navDataPage: (state.navDataPage + (dir >= 0 ? 1 : 2)) % 3 };
    case "menu.openNavData":
      return openMenuAtGroup(state, 5, 0);
    case "spd.cycleSource":
      return applySettingKeyValue(state, "speedSource", cycleList(FAR2127_SPEED_SOURCES, state.speedSource, 1), effOwnship);
    case "spd.stepManual":
      return applySettingKeyValue(state, "manualSpeedKn", round1(clamp(state.manualSpeedKn + mag * 0.5, 0, 99.9)), effOwnship);
    case "spd.toggleStab": {
      const nextSrc = getFar2127StabilizationMode(state.speedSource) === "SEA STAB" ? "GPS" : "LOG";
      return applySettingKeyValue(state, "speedSource", nextSrc, effOwnship);
    }
    case "watch.toggle": {
      const curMin = state.arpaAis.watchAlarm.intervalMin;
      const nextMin = curMin === 0 ? 6 : 0;
      const nextArpa = configureFar2127WatchAlarm(state.arpaAis, { intervalMin: nextMin, fixtures: state.fixtures });
      return {
        ...state,
        arpaAis: nextArpa,
        statusCue: !nextArpa.watchAlarm.displayFrozen && state.statusCue === "alarm.watchFreeze" ? "" : state.statusCue,
      };
    }
    case "watch.stepInterval": {
      const curMin = state.arpaAis.watchAlarm.intervalMin;
      const nextMin = cycleList(FAR2127_WATCH_INTERVALS_MIN, curMin, dir);
      const nextArpa = configureFar2127WatchAlarm(state.arpaAis, { intervalMin: nextMin, fixtures: state.fixtures });
      return {
        ...state,
        arpaAis: nextArpa,
        statusCue: !nextArpa.watchAlarm.displayFrozen && state.statusCue === "alarm.watchFreeze" ? "" : state.statusCue,
      };
    }
    case "watch.reset":
      return { ...state, arpaAis: resetFar2127WatchAlarm(state.arpaAis, { fixtures: state.fixtures }), statusCue: "" };

    // Right Cursor
    case "cursor.toggleSize":
      return { ...state, cursor: { ...state.cursor, size: state.cursor.size === "SMALL" ? "LARGE" : "SMALL" } };
    case "cursor.toggleUnit":
      return { ...state, cursor: { ...state.cursor, unit: cycleList(FAR2127_RANGE_UNITS, state.cursor.unit, dir) } };
    case "cursor.toggleRef":
      return { ...state, cursor: { ...state.cursor, ref: state.cursor.ref === "T" ? "R" : "T" } };

    // Right ARPA / AIS / Guard / Trial
    case "tt.toggleVectorMode":
      return applySettingKeyValue(state, "vectorMode", state.arpaAis.vectorMode === "TRUE" ? "REL" : "TRUE", effOwnship);
    case "tt.stepVectorTime": {
      const cur = state.arpaAis.vectorTimeMin;
      const nextV = clamp(Math.round(cur) + mag, 1, 60);
      return applySettingKeyValue(state, "vectorTimeMin", nextV, effOwnship);
    }
    case "tt.cycleVectorPreset":
      return applySettingKeyValue(state, "vectorTimeMin", cycleFar2127VectorTimePreset(state.arpaAis.vectorTimeMin, 1), effOwnship);
    case "tt.toggleCpaAlarm":
      return applySettingKeyValue(state, "cpaAlarmOn", state.arpaAis.cpaAlarmOn ? "OFF" : "ON", effOwnship);
    case "tt.stepCpaLimit":
      return applySettingKeyValue(state, "cpaLimitNm", round1(clamp(state.arpaAis.cpaLimitNm + mag * 0.1, 0.1, 20.0)), effOwnship);
    case "tt.stepTcpaLimit":
      return applySettingKeyValue(state, "tcpaLimitMin", clamp(state.arpaAis.tcpaLimitMin + mag * 1, 1, 99), effOwnship);
    case "tt.cyclePastPosn":
      return applySettingKeyValue(state, "pastPosnInterval", cycleList(FAR2127_PAST_POSN_INTERVALS, state.arpaAis.pastPosnInterval, 1), effOwnship);
    case "tt.stepPastPosn":
      return applySettingKeyValue(state, "pastPosnInterval", cycleList(FAR2127_PAST_POSN_INTERVALS, state.arpaAis.pastPosnInterval, dir), effOwnship);
    case "tt.togglePastDots":
      return applySettingKeyValue(state, "pastPosnPoints", state.arpaAis.pastPosnPoints === 10 ? "5" : "10", effOwnship);
    case "trial.cycleMode":
      return applySettingKeyValue(state, "trialMode", cycleList(TRIAL_MODE_CYCLE, state.arpaAis.trial.mode, 1), effOwnship);
    case "trial.stepCourse":
      return applySettingKeyValue(state, "trialCourseDeg", normalizeDeg360(state.arpaAis.trial.trialCourseDeg + mag * 5), effOwnship);
    case "trial.off":
      return applySettingKeyValue(state, "trialMode", "OFF", effOwnship);
    case "az1.toggle":
      return applySettingKeyValue(state, "az1Active", state.arpaAis.az1.enabled ? "OFF" : "ON", effOwnship);
    case "az1.stepOuter":
      return { ...state, arpaAis: updateFar2127ZoneConfig(state.arpaAis, "az1", { outerNm: round2(clamp(state.arpaAis.az1.outerNm + mag * 0.5, state.arpaAis.az1.innerNm + 0.1, 32)) }) };
    case "az1.menu":
      return openMenuAtGroup(state, 3, 7);
    case "az2.toggle":
      return applySettingKeyValue(state, "az2Active", state.arpaAis.az2.enabled ? "OFF" : "ON", effOwnship);
    case "az2.stepOuter":
      return { ...state, arpaAis: updateFar2127ZoneConfig(state.arpaAis, "az2", { outerNm: round2(clamp(state.arpaAis.az2.outerNm + mag * 0.5, state.arpaAis.az2.innerNm + 0.1, 32)) }) };
    case "az2.menu":
      return openMenuAtGroup(state, 3, 8);
    case "guard1.cycleMode":
      return applySettingKeyValue(state, "guard1Mode", cycleList(GUARD_MODE_CYCLE, state.arpaAis.guard1.mode, 1), effOwnship);
    case "guard1.stepOuter":
      return applySettingKeyValue(state, "guard1OuterNm", round1(clamp(state.arpaAis.guard1.outerNm + mag * 0.5, state.arpaAis.guard1.innerNm + 0.1, 64.0)), effOwnship);
    case "guard1.menu":
      return openMenuAtGroup(state, 2, 0);
    case "guard2.cycleMode":
      return applySettingKeyValue(state, "guard2Mode", cycleList(GUARD_MODE_CYCLE, state.arpaAis.guard2.mode, 1), effOwnship);
    case "guard2.stepOuter":
      return applySettingKeyValue(state, "guard2OuterNm", round1(clamp(state.arpaAis.guard2.outerNm + mag * 0.5, state.arpaAis.guard2.innerNm + 0.1, 64.0)), effOwnship);
    case "guard2.menu":
      return openMenuAtGroup(state, 2, 6);
    case "ais.cycleDisplay":
      return applySettingKeyValue(
        state,
        "aisDisplayMode",
        cycleList(AIS_DISPLAY_CYCLE, state.arpaAis.ais.displayMode, 1),
        effOwnship
      );
    case "ais.stepFilterRange":
      return applySettingKeyValue(
        state,
        "aisFilterRangeNm",
        clamp(state.arpaAis.ais.filterRangeNm + mag * 2, 1, 96),
        effOwnship
      );
    case "ais.toggleFusion":
      return applySettingKeyValue(state, "fusionEnabled", state.arpaAis.fusion.enabled ? "OFF" : "ON", effOwnship);
    case "targetList.toggle":
      return executeFKeyMacro(state, "TARGET_LIST", maritimeBus, sensorObservation, effOwnship);
    case "targetList.cycleSort":
      return applySettingKeyValue(state, "targetListSort", cycleList(FAR2127_TARGET_LIST_SORT_KEYS, state.arpaAis.targetListSort, dir), effOwnship);
    case "targetList.close":
      return { ...state, targetListOpen: false, targetListScroll: 0 };

    // 3 Target Data Slots
    case "targetData.selectSlot1": return performTargetDataSelect(state, 0, effOwnship);
    case "targetData.selectSlot2": return performTargetDataSelect(state, 1, effOwnship);
    case "targetData.selectSlot3": return performTargetDataSelect(state, 2, effOwnship);
    case "targetData.scrollSlot1": return performTargetDataSelect(state, 0, effOwnship, dir);
    case "targetData.scrollSlot2": return performTargetDataSelect(state, 1, effOwnship, dir);
    case "targetData.scrollSlot3": return performTargetDataSelect(state, 2, effOwnship, dir);
    case "targetData.clearSlot1": return { ...state, arpaAis: clearFar2127TargetDataSlot(state.arpaAis, 0) };
    case "targetData.clearSlot2": return { ...state, arpaAis: clearFar2127TargetDataSlot(state.arpaAis, 1) };
    case "targetData.clearSlot3": return { ...state, arpaAis: clearFar2127TargetDataSlot(state.arpaAis, 2) };

    // Alarm & Guidance
    case "alarm.ack":
      return performAlarmAck(state);
    case "alarm.cycleView":
      return { ...state, statusCue: state.arpaAis.alarms.topAlarm ? state.arpaAis.alarms.topAlarm.text : "alarm.noActiveAlarm" };
    case "alarm.menu":
      return openMenuAtGroup(state, 2, 0);
    case "guidance.toggleHelp":
      return { ...state, guidance: { ...state.guidance, helpExpanded: !state.guidance.helpExpanded } };
    default:
      return state;
  }
}

/* ========================================================================== *
 * 11. Menu Navigation Helpers (Trackball / Cursor Pad / RCU-014 Keypad)
 * ========================================================================== */

function stepDraftValue(item, currentDraft, delta) {
  const dir = delta >= 0 ? 1 : -1;
  if (item.type === "choice") {
    return cycleList(item.choices, String(currentDraft), dir);
  }
  if (item.type === "number") {
    const step = ownProp(item, "step") || 1;
    let next = (Number.isFinite(currentDraft) ? currentDraft : item.min) + dir * step;
    if (ownProp(item, "wrap") === true) {
      const span = item.max - item.min + step;
      next = ((next - item.min) % span + span) % span + item.min;
    } else {
      next = clamp(next, item.min, item.max);
    }
    return step < 0.1 ? round2(next) : (step < 1 ? round1(next) : Math.round(next));
  }
  return currentDraft;
}

function menuConfirm(state, effOwnship) {
  const grp = FAR2127_MAIN_MENU_TREE[state.menu.groupIndex];
  if (state.menu.level === "root") {
    return { ...state, menu: { ...state.menu, level: "group", itemIndex: 0, editing: false, draftValue: null } };
  }
  const item = grp.items[state.menu.itemIndex];
  if (!item || item.type === "readonly") return state;
  if (item.type === "action") {
    return executeDiagnosticAction(state, item.action);
  }
  if (!state.menu.editing) {
    return {
      ...state,
      menu: { ...state.menu, editing: true, draftValue: readMenuSettingValue(state, item.key) },
    };
  }
  const applied = applySettingKeyValue(state, item.key, state.menu.draftValue, effOwnship, false);
  return {
    ...applied,
    menu: { ...applied.menu, editing: false, draftValue: null },
  };
}

function menuBack(state) {
  if (state.menu.editing) {
    return { ...state, menu: { ...state.menu, editing: false, draftValue: null } };
  }
  if (state.menu.level === "group") {
    return { ...state, menu: { ...state.menu, level: "root", itemIndex: 0 } };
  }
  return { ...state, menu: { ...state.menu, open: false } };
}

/* ========================================================================== *
 * 12. Main Pure Deterministic Reducer
 * ========================================================================== */

function resolveCurrentSimTick(state, event) {
  const evKind = ownProp(event, "kind");
  const evSteps = ownProp(event, "steps");
  const steps = evKind === "tick" ? (Number.isInteger(evSteps) ? evSteps : 1) : 0;
  const bus = ownProp(event, "maritimeBus");
  if (bus && typeof bus === "object" && Number.isInteger(ownProp(bus, "simTick"))) {
    return ownProp(bus, "simTick");
  }
  const obs = ownProp(event, "sensorObservation");
  const nav = obs && typeof obs === "object" ? ownProp(obs, "navigation") : undefined;
  if (nav && typeof nav === "object" && Number.isInteger(ownProp(nav, "observedAtTick"))) {
    return ownProp(nav, "observedAtTick");
  }
  const evTick = ownProp(event, "tick");
  if (Number.isInteger(evTick)) {
    return evTick + steps;
  }
  return state.simTick + steps;
}

export function reduceFar2127(deviceState, event) {
  if (!event || typeof event !== "object") return deviceState;
  const evKind = ownProp(event, "kind");
  const evControl = ownProp(event, "control");
  const maritimeBus = ownProp(event, "maritimeBus") ?? null;
  const sensorObservation = ownProp(event, "sensorObservation") ?? null;
  const simTick = resolveCurrentSimTick(deviceState, event);

  // 1. restore-settings: fail-closed in all power states, preserves powerState, NEVER grants fixtures
  if (evKind === "restore-settings") {
    const validated = validateFar2127Settings(ownProp(event, "settings"), { forEncode: false });
    const effValidated = Object.assign(Object.create(null), validated);

    // Reconcile structured/alias keys against flat counterparts when both appear in a full snapshot
    if (Object.hasOwn(effValidated, "imoMode")) {
      const prevImo = deviceState.rangeSet === "IMO";
      const hasRangeSet = Object.hasOwn(effValidated, "rangeSet");
      if (!hasRangeSet || (effValidated.rangeSet === deviceState.rangeSet && effValidated.imoMode !== prevImo)) {
        effValidated.rangeSet = effValidated.imoMode ? "IMO" : "NON_IMO";
      }
      delete effValidated.imoMode;
    }
    // Post-reconciliation cross-field enforcement against resolved rangeSet / rangeNm
    const resolvedRangeSet = Object.hasOwn(effValidated, "rangeSet")
      ? effValidated.rangeSet
      : deviceState.rangeSet;
    const resolvedRangeNm = Object.hasOwn(effValidated, "rangeNm")
      ? effValidated.rangeNm
      : deviceState.rangeNm;
    if (Object.hasOwn(effValidated, "rangeNm") && !isValidRangeForSet(effValidated.rangeNm, resolvedRangeSet)) {
      throw new RangeError(`rangeNm ${effValidated.rangeNm} invalid for rangeSet ${resolvedRangeSet}`);
    }
    const resolvedMaxRange = resolvedRangeSet === "NON_IMO" ? 120 : 96;
    if (effValidated.offCenter === "ON" && resolvedRangeNm >= resolvedMaxRange - 1e-9) {
      throw new RangeError("offCenter cannot be ON at maximum range");
    }
    if (Object.hasOwn(effValidated, "radarMapEnabled")) {
      const prevMap = Boolean(deviceState.radarMap.displayOn);
      const hasFlatMap = Object.hasOwn(effValidated, "radarMapDisplay");
      const flatMapBool = hasFlatMap ? effValidated.radarMapDisplay === "ON" : prevMap;
      if (!hasFlatMap || (flatMapBool === prevMap && effValidated.radarMapEnabled !== prevMap)) {
        effValidated.radarMapDisplay = effValidated.radarMapEnabled ? "ON" : "OFF";
      }
      delete effValidated.radarMapEnabled;
    }
    if (Object.hasOwn(effValidated, "pi")) {
      const prevActivePiKey = deviceState.pi.activeSet !== "OFF"
        ? deviceState.pi.activeSet
        : (deviceState.pi.lastActiveSet || "PI1");
      const prevActivePi = ownProp(deviceState.pi.sets, prevActivePiKey) || deviceState.pi.sets.PI1;
      const prevExportedDeg = exportPiBearingHalfDeg(prevActivePi.bearingDeg);
      const prevExportedInt = round2(clamp(prevActivePi.intervalNm, 0.05, 24.0));
      const nextActivePiKey = Object.hasOwn(effValidated, "piActiveSet")
        ? (effValidated.piActiveSet !== "OFF"
          ? effValidated.piActiveSet
          : (deviceState.pi.lastActiveSet || "PI1"))
        : prevActivePiKey;
      const targetPiIdx = PI_SET_ORDER.indexOf(nextActivePiKey);
      const targetPiSet = targetPiIdx >= 0 ? effValidated.pi.sets[targetPiIdx] : null;
      const targetExportedDeg = targetPiSet ? exportPiBearingHalfDeg(targetPiSet.bearingDeg) : null;
      const hasFlatDeg = Object.hasOwn(effValidated, "piBearingDeg");
      const hasFlatInt = Object.hasOwn(effValidated, "piIntervalNm");
      const hasFlatRef = Object.hasOwn(effValidated, "piBearingRef");
      const piOffMatchesExportedSet =
        effValidated.piActiveSet === "OFF" &&
        hasFlatDeg &&
        hasFlatInt &&
        hasFlatRef &&
        effValidated.pi.sets.some(set => (
          Math.abs(effValidated.piBearingDeg - exportPiBearingHalfDeg(set.bearingDeg)) <= 1e-6 &&
          Math.abs(effValidated.piIntervalNm - set.intervalNm) <= 1e-6 &&
          effValidated.piBearingRef === set.ref
        ));
      if (
        hasFlatDeg &&
        (
          piOffMatchesExportedSet ||
          Math.abs(effValidated.piBearingDeg - prevExportedDeg) <= 1e-6 ||
          (targetExportedDeg !== null && Math.abs(effValidated.piBearingDeg - targetExportedDeg) <= 1e-6)
        )
      ) {
        delete effValidated.piBearingDeg;
      }
      if (
        hasFlatInt &&
        (
          piOffMatchesExportedSet ||
          Math.abs(effValidated.piIntervalNm - prevExportedInt) <= 1e-6 ||
          (targetPiSet !== null && Math.abs(effValidated.piIntervalNm - targetPiSet.intervalNm) <= 1e-6)
        )
      ) {
        delete effValidated.piIntervalNm;
      }
      if (
        hasFlatRef &&
        (
          piOffMatchesExportedSet ||
          effValidated.piBearingRef === prevActivePi.bearingRef ||
          (targetPiSet !== null && effValidated.piBearingRef === targetPiSet.ref)
        )
      ) {
        delete effValidated.piBearingRef;
      }
    }
    if (Object.hasOwn(effValidated, "blindSectors") && Array.isArray(effValidated.blindSectors) && effValidated.blindSectors.length > 0) {
      if (Object.hasOwn(effValidated, "blindSector1On") && (effValidated.blindSector1On === "ON") === Boolean(deviceState.blindSector1On)) {
        delete effValidated.blindSector1On;
      }
      if (Object.hasOwn(effValidated, "blindSector2On") && (effValidated.blindSector2On === "ON") === Boolean(deviceState.blindSector2On)) {
        delete effValidated.blindSector2On;
      }
    }
    if (deviceState.powerState === "off" && effValidated.sartMode === "ON") {
      // Transient SART mode is never engaged while powered off; skip before apply loop
      // so restored rangeNm/pulseLength/DSP/trails/VRM/tunePeakRatio are never overwritten.
      delete effValidated.sartMode;
    }

    const restoreOwnship = deviceState.powerState !== "off"
      ? resolveBaseOwnship(deviceState, maritimeBus, sensorObservation)
      : null;

    let next = {
      ...deviceState,
      statusCue: "",
    };
    // Deterministic ordering: sartMode(OFF) -> rangeSet -> rangeNm -> pulseLength -> picturePreset
    // -> presentationMode -> motionMode -> speedSource -> pi/blindSectors -> other -> offCenter/zoom -> sartMode(ON)
    const rankOf = k => {
      if (k === "sartMode") return effValidated.sartMode === "ON" ? 12 : -1;
      if (k === "rangeSet") return 0;
      if (k === "rangeNm") return 1;
      if (k === "pulseLength") return 2;
      if (k === "picturePreset") return 3;
      if (k === "presentationMode") return 4;
      if (k === "motionMode") return 5;
      if (k === "speedSource") return 6;
      if (k === "pi" || k === "piActiveSet" || k === "blindSectors") return 7;
      if (k === "offCenter" || k === "zoom") return 11;
      return 10;
    };
    const orderedKeys = Object.keys(effValidated).sort((a, b) => (
      rankOf(a) - rankOf(b) || (a < b ? -1 : a > b ? 1 : 0)
    ));
    const hasBothGuard1Brgs =
      Object.hasOwn(effValidated, "guard1StartBrg") &&
      Object.hasOwn(effValidated, "guard1EndBrg");
    for (let i = 0; i < orderedKeys.length; i++) {
      const k = orderedKeys[i];
      if (hasBothGuard1Brgs && k === "guard1EndBrg") {
        continue;
      }
      if (hasBothGuard1Brgs && k === "guard1StartBrg") {
        next = {
          ...next,
          arpaAis: updateFar2127ZoneConfig(next.arpaAis, "guard1", {
            startBrgDeg: effValidated.guard1StartBrg,
            endBrgDeg: effValidated.guard1EndBrg,
          }),
        };
        continue;
      }
      next = applySettingKeyValue(next, k, effValidated[k], restoreOwnship, true);
      if (k === "presentationMode" || k === "motionMode" || k === "speedSource") {
        next = {
          ...next,
          effectiveModes: computeEffectiveModes(next, next.fixtures, next.arpaAis),
        };
      }
    }
    if (deviceState.powerState === "off") {
      // Enforce transient modes OFF while powered off and clear any transient cue
      next = {
        ...next,
        dsp: { ...next.dsp, sartMode: false, sartSavedDsp: null },
        trialResult: null,
        lastSignalSummary: emptySignalSummary(computeTunePeakRatioLocal(next.dsp, next.fixtures)),
        nmeaOut: [],
        statusCue: "",
      };
      return commitDerivedState(next, null, {
        prevState: deviceState,
        refreshTrial: false,
        refreshNmea: false,
      });
    }
    if (next.powerState === "transmit") {
      return runTransmitSignalAndArpaStep(next, maritimeBus, sensorObservation, next.simTick, 0);
    }
    if (next.powerState === "standby") {
      return runStandbyArpaStep(next, maritimeBus, sensorObservation, next.simTick, 0);
    }
    return commitDerivedState(next, restoreOwnship, {
      prevState: deviceState,
      refreshTrial: false,
      refreshNmea: false,
    });
  }

  // 2. training-fixture: always active (even behind menus/overlays/power-hold)
  if (evKind === "training-fixture") {
    const prevFixtures = deviceState.fixtures;
    const evFixture = ownProp(event, "fixture");
    const evEnabled = ownProp(event, "enabled");
    if (typeof evFixture !== "string" || !Object.hasOwn(prevFixtures, evFixture)) {
      throw new TypeError(`unknown training fixture: ${String(evFixture)}`);
    }
    if (typeof evEnabled !== "boolean") {
      throw new TypeError("training-fixture enabled must be boolean");
    }
    const nextFixtures = { ...prevFixtures, [evFixture]: evEnabled };
    let nextPower = deviceState.powerState;
    let nextWarmup = deviceState.warmupRemainingSec;

    if (evFixture === "skipWarmup" && evEnabled === true && deviceState.powerState === "warmup") {
      nextPower = "standby";
      nextWarmup = 0;
    } else if (evFixture === "fastWarmup" && evEnabled === true && deviceState.powerState === "warmup") {
      nextWarmup = Math.min(deviceState.warmupRemainingSec, FAR2127_RADAR_SPECS.warmupFastSec);
    }

    let next = {
      ...deviceState,
      powerState: nextPower,
      warmupRemainingSec: nextWarmup,
      fixtures: nextFixtures,
    };

    if (evFixture === "fastWatchTimer" && evEnabled === true && next.arpaAis.watchAlarm.enabled && next.arpaAis.watchAlarm.remainingSec > 10) {
      next = {
        ...next,
        arpaAis: { ...next.arpaAis, watchAlarm: { ...next.arpaAis.watchAlarm, remainingSec: 10 } },
      };
    }

    if (nextPower === "transmit") {
      return runTransmitSignalAndArpaStep(next, maritimeBus, sensorObservation, next.simTick, 0);
    }
    if (nextPower === "standby") {
      return runStandbyArpaStep(next, maritimeBus, sensorObservation, next.simTick, 0);
    }
    return commitDerivedState(next, null, {
      prevState: deviceState,
      refreshTrial: false,
      refreshNmea: false,
    });
  }

  // 3. Instructor analogs: always active, non-finite throws RangeError
  if (
    evKind === "analog" &&
    (evControl === "inst_sea_state" ||
      evControl === "inst_rain_rate" ||
      evControl === "inst_interference" ||
      evControl === "inst_helm" ||
      evControl === "inst_speed")
  ) {
    const evValue = ownProp(event, "value");
    if (typeof evValue !== "number" || !Number.isFinite(evValue)) {
      throw new RangeError(`${evControl} analog value must be finite`);
    }
    const raw = cleanZero(evValue);
    const nextInst = { ...deviceState.instructorOverrides };
    if (evControl === "inst_sea_state") {
      nextInst.seaState = raw < 0 ? -1 : clamp(Math.round(raw), 0, 6);
    } else if (evControl === "inst_rain_rate") {
      nextInst.rainRate = raw < 0 ? -1 : clamp(Math.round(raw), 0, 6);
    } else if (evControl === "inst_interference") {
      nextInst.interference = raw < 0 ? -1 : clamp(Math.round(raw), 0, 3);
    } else if (evControl === "inst_helm") {
      nextInst.helmDeg = raw < 0 ? -1 : normalizeDeg360Round1(raw);
    } else if (evControl === "inst_speed") {
      nextInst.speedKn = raw < 0 ? -1 : round1(clamp(raw, 0, 99.9));
    }
    const next = { ...deviceState, instructorOverrides: nextInst };
    if (next.powerState === "transmit") {
      return runTransmitSignalAndArpaStep(next, maritimeBus, sensorObservation, next.simTick, 0);
    }
    if (next.powerState === "standby") {
      return runStandbyArpaStep(next, maritimeBus, sensorObservation, next.simTick, 0);
    }
    const effOwn = resolveBaseOwnship(next, maritimeBus, sensorObservation);
    return commitDerivedState(
      { ...next, ownshipSnapshot: buildOwnshipSnapshot(effOwn, next.fixtures) },
      effOwn,
      { prevState: deviceState, refreshTrial: false, refreshNmea: false }
    );
  }

  // 4. ui-tick: advances uiTickMs and power-hold countdown (strict > 3000ms)
  if (evKind === "ui-tick") {
    const evElapsedMs = ownProp(event, "elapsedMs");
    if (typeof evElapsedMs !== "number" || !Number.isFinite(evElapsedMs) || evElapsedMs < 0) {
      throw new RangeError("ui-tick elapsedMs must be a non-negative finite number");
    }
    const elapsedMs = cleanZero(evElapsedMs);
    const nextUiTickMs = deviceState.uiTickMs + elapsedMs;
    if (deviceState.heldControls.power && deviceState.powerState !== "off") {
      const nextElapsed = deviceState.heldControls.powerElapsedMs + elapsedMs;
      if (nextElapsed > FAR2127_HOLD_THRESHOLDS_MS.power) {
        const off = powerOffState(deviceState);
        return {
          ...off,
          uiTickMs: nextUiTickMs,
          heldControls: { ...off.heldControls, powerOffPendingRelease: true },
        };
      }
      return {
        ...deviceState,
        uiTickMs: nextUiTickMs,
        heldControls: {
          ...deviceState.heldControls,
          powerElapsedMs: nextElapsed,
          powerRemainingMs: Math.max(0, FAR2127_HOLD_THRESHOLDS_MS.power - nextElapsed),
        },
      };
    }
    return { ...deviceState, uiTickMs: nextUiTickMs };
  }

  // 5. tick: world clock ALWAYS advances even while OFF (E02)!
  if (evKind === "tick") {
    const evSteps = ownProp(event, "steps");
    const rawSteps = evSteps === undefined ? 1 : evSteps;
    if (typeof rawSteps !== "number" || !Number.isFinite(rawSteps) || !Number.isInteger(rawSteps) || rawSteps < 1 || rawSteps > 20) {
      throw new RangeError("tick steps must be an integer 1..20");
    }
    const steps = cleanZero(rawSteps);
    if (deviceState.powerState === "off") {
      return { ...deviceState, simTick };
    }

    const nextOnTime = deviceState.onTimeSec + steps;
    if (deviceState.powerState === "warmup") {
      const standbyElapsedSec = Math.max(0, steps - deviceState.warmupRemainingSec);
      const nextWarmup = Math.max(0, deviceState.warmupRemainingSec - steps);
      const reachedStandby = nextWarmup === 0;
      const baseWarm = {
        ...deviceState,
        simTick,
        onTimeSec: nextOnTime,
        warmupRemainingSec: nextWarmup,
        powerState: reachedStandby ? "standby" : "warmup",
        statusCue: reachedStandby ? "" : deviceState.statusCue,
      };
      if (reachedStandby) {
        return runStandbyArpaStep(baseWarm, maritimeBus, sensorObservation, simTick, standbyElapsedSec);
      }
      const effOwn = resolveBaseOwnship(baseWarm, maritimeBus, sensorObservation);
      return commitDerivedState(
        { ...baseWarm, ownshipSnapshot: buildOwnshipSnapshot(effOwn, baseWarm.fixtures) },
        effOwn,
        { prevState: deviceState, refreshTrial: false, refreshNmea: false }
      );
    }

    if (deviceState.powerState === "standby") {
      const baseStby = { ...deviceState, simTick, onTimeSec: nextOnTime };
      return runStandbyArpaStep(baseStby, maritimeBus, sensorObservation, simTick, steps);
    }

    // powerState === "transmit"
    const effOwn = resolveBaseOwnship(deviceState, maritimeBus, sensorObservation);
    const degPerSec = deviceState.antennaRpm === 42 ? 252 : 144;
    const nextSweep = normalizeDeg360Round2(deviceState.sweepAzimuthDeg + degPerSec * steps);

    let nextTrails = deviceState.trails;
    if (deviceState.trails.time !== "OFF") {
      const nextAccumSec = deviceState.trails.accumulatedSec + steps;
      if (deviceState.effectiveModes.trailMode === "TRUE") {
        const spd = Number.isFinite(effOwn.sogKn) ? Math.max(0, effOwn.sogKn) : 0;
        const cogRad = normalizeDeg360(Number.isFinite(effOwn.cogDeg) ? effOwn.cogDeg : 0) * DEG_TO_RAD;
        const dNm = (spd * steps) / 3600;
        nextTrails = {
          ...deviceState.trails,
          accumulatedSec: nextAccumSec,
          ownshipShiftEastNm: round4(deviceState.trails.ownshipShiftEastNm + dNm * Math.sin(cogRad)),
          ownshipShiftNorthNm: round4(deviceState.trails.ownshipShiftNorthNm + dNm * Math.cos(cogRad)),
        };
      } else {
        nextTrails = {
          ...deviceState.trails,
          accumulatedSec: nextAccumSec,
        };
      }
    }

    let curTmState = {
      ...deviceState,
      simTick,
      onTimeSec: nextOnTime,
      txTimeSec: deviceState.txTimeSec + steps,
      sweepAzimuthDeg: nextSweep,
      trails: nextTrails,
    };
    if (curTmState.effectiveModes.motionMode === "TM") {
      for (let s = 0; s < steps; s++) {
        const tmStep = stepTmOriginOneSecond(curTmState, effOwn);
        curTmState = {
          ...curTmState,
          tmOriginNm: tmStep.tmOriginNm,
          tmResetCount: tmStep.didReset ? curTmState.tmResetCount + 1 : curTmState.tmResetCount,
        };
      }
    }

    return runTransmitSignalAndArpaStep(curTmState, maritimeBus, sensorObservation, simTick, steps);
  }

  // 6. POWER hold key (down / cancel / synthesized press with hold)
  if (evControl === "power") {
    if (evKind === "down") {
      if (deviceState.powerState === "off") {
        return {
          ...deviceState,
          heldControls: {
            ...deviceState.heldControls,
            power: true,
            powerElapsedMs: 0,
            powerRemainingMs: FAR2127_HOLD_THRESHOLDS_MS.power,
            powerOffPendingRelease: false,
          },
        };
      }
      return {
        ...deviceState,
        heldControls: {
          ...deviceState.heldControls,
          power: true,
          powerElapsedMs: 0,
          powerRemainingMs: FAR2127_HOLD_THRESHOLDS_MS.power,
        },
      };
    }
    if (evKind === "cancel") {
      return {
        ...deviceState,
        heldControls: {
          ...deviceState.heldControls,
          power: false,
          powerElapsedMs: 0,
          powerRemainingMs: FAR2127_HOLD_THRESHOLDS_MS.power,
          powerOffPendingRelease: false,
        },
      };
    }
    if (evKind === "press") {
      const hold = ownProp(event, "hold") === "long" ? "long" : "short";
      if (deviceState.heldControls.powerOffPendingRelease) {
        return {
          ...deviceState,
          heldControls: {
            ...deviceState.heldControls,
            power: false,
            powerElapsedMs: 0,
            powerRemainingMs: FAR2127_HOLD_THRESHOLDS_MS.power,
            powerOffPendingRelease: false,
          },
        };
      }
      if (hold === "long") {
        if (deviceState.powerState !== "off") {
          return powerOffState(deviceState);
        }
        return {
          ...deviceState,
          heldControls: {
            ...deviceState.heldControls,
            power: false,
            powerElapsedMs: 0,
            powerRemainingMs: FAR2127_HOLD_THRESHOLDS_MS.power,
          },
        };
      }
      // hold === "short"
      if (deviceState.powerState === "off") {
        const skip = deviceState.fixtures.skipWarmup === true;
        const fast = deviceState.fixtures.fastWarmup === true;
        const nextPower = skip ? "standby" : "warmup";
        const nextWarmup = skip
          ? 0
          : (fast ? FAR2127_RADAR_SPECS.warmupFastSec : FAR2127_RADAR_SPECS.warmupAuthenticSec);
        const booted = {
          ...deviceState,
          powerState: nextPower,
          warmupRemainingSec: nextWarmup,
          heldControls: {
            ...deviceState.heldControls,
            power: false,
            powerElapsedMs: 0,
            powerRemainingMs: FAR2127_HOLD_THRESHOLDS_MS.power,
            powerOffPendingRelease: false,
          },
          statusCue: "",
        };
        if (nextPower === "standby") {
          return runStandbyArpaStep(booted, maritimeBus, sensorObservation, deviceState.simTick, 0);
        }
        const effOwn = resolveBaseOwnship(booted, maritimeBus, sensorObservation);
        return commitDerivedState(
          { ...booted, ownshipSnapshot: buildOwnshipSnapshot(effOwn, booted.fixtures) },
          effOwn,
          { prevState: deviceState, refreshTrial: false, refreshNmea: false }
        );
      }
      return {
        ...deviceState,
        heldControls: {
          ...deviceState.heldControls,
          power: false,
          powerElapsedMs: 0,
          powerRemainingMs: FAR2127_HOLD_THRESHOLDS_MS.power,
        },
      };
    }
  }

  // Allow rcu_switch even while powered off (pure hardware deck swap), blocked in ALL diagnostic overlays!
  if (evKind === "press" && evControl === "rcu_switch" && !deviceState.heldControls.power && deviceState.selfTest.mode === "none") {
    return commitDerivedState(
      {
        ...deviceState,
        rcuVariant: deviceState.rcuVariant === "RCU-014" ? "RCU-015" : "RCU-014",
      },
      null,
      { prevState: deviceState }
    );
  }

  // Extract and validate finite numbers uniformly on direct reduceFar2127 calls across ALL power states (E18)
  const evStepsVal = ownProp(event, "steps");
  const evValueVal = ownProp(event, "value");
  const evDxVal = ownProp(event, "dx");
  const evDyVal = ownProp(event, "dy");
  const evXVal = ownProp(event, "x");
  const evYVal = ownProp(event, "y");
  const evHoldVal = ownProp(event, "hold");
  const evDirVal = ownProp(event, "direction");
  const evKeyVal = ownProp(event, "key");

  if (evKind === "rotate") {
    if (typeof evStepsVal !== "number" || !Number.isFinite(evStepsVal) || !Number.isInteger(evStepsVal) || evStepsVal === 0) {
      throw new RangeError("rotate steps must be a non-zero finite integer");
    }
  } else if (evKind === "analog") {
    if (typeof evValueVal !== "number" || !Number.isFinite(evValueVal)) {
      throw new RangeError("analog value must be finite");
    }
  } else if (evKind === "pointer") {
    if (typeof evDxVal !== "number" || !Number.isFinite(evDxVal) || typeof evDyVal !== "number" || !Number.isFinite(evDyVal)) {
      throw new RangeError("pointer dx/dy must be finite");
    }
  } else if (evKind === "touch") {
    if (typeof evXVal !== "number" || !Number.isFinite(evXVal) || typeof evYVal !== "number" || !Number.isFinite(evYVal)) {
      throw new RangeError("touch x/y must be finite");
    }
  }

  // Track other 4 hold keys' pending-release flags when OFF or while POWER is held (E10)
  const isHoldOther =
    evControl === "hl_off" ||
    evControl === "index_line" ||
    evControl === "cancel_trails" ||
    evControl === "target_cancel";

  const holdPendingKey =
    evControl === "hl_off" ? "hlOffPendingRelease"
      : evControl === "index_line" ? "indexLinePendingRelease"
        : evControl === "cancel_trails" ? "cancelTrailsPendingRelease"
          : "targetCancelPendingRelease";

  if (deviceState.powerState === "off" || deviceState.heldControls.power) {
    if (isHoldOther) {
      if (evKind === "down") {
        return { ...deviceState, heldControls: { ...deviceState.heldControls, [holdPendingKey]: true } };
      }
      if (evKind === "cancel" || evKind === "press") {
        return {
          ...deviceState,
          hlOffHeld: evControl === "hl_off" ? false : deviceState.hlOffHeld,
          heldControls: { ...deviceState.heldControls, [evControl]: false, [holdPendingKey]: false },
        };
      }
    }
    return deviceState;
  }

  const effOwnship = resolveBaseOwnship(deviceState, maritimeBus, sensorObservation);

  // 7. Global ALARM ACK (works everywhere including warmup, menus, overlays, watch freeze!)
  if (evKind === "press" && evControl === "alarm_ack") {
    if (deviceState.selfTest.mode === "panel-test") {
      return {
        ...deviceState,
        selfTest: { ...deviceState.selfTest, lastControl: "alarm_ack", pressCount: deviceState.selfTest.pressCount + 1 },
      };
    }
    return commitDerivedState(performAlarmAck(deviceState), effOwnship, {
      prevState: deviceState,
      refreshNmea: true,
    });
  }

  // 8. Diagnostic Overlays (Self-Test, Panel Test, LCD Test, Confirm Factory Reset — F33)
  if (deviceState.selfTest.mode !== "none") {
    const mode = deviceState.selfTest.mode;
    const isExit =
      (evKind === "press" && (evControl === "menu" || evControl === "tb_right")) ||
      (evKind === "press" && evControl === "cancel_trails" && evHoldVal === "short");

    // Track all 4 hold keys across diagnostic overlays so down-inside -> release-after-exit
    // cannot fire operational actions, and hl_off can never stick (E10/F33).
    const holdDownPatch = (isHoldOther && evKind === "down")
      ? {
          heldControls: { ...deviceState.heldControls, [holdPendingKey]: true },
        }
      : null;

    const holdReleasePatch = (isHoldOther && (evKind === "cancel" || evKind === "press"))
      ? {
          hlOffHeld: evControl === "hl_off" ? false : deviceState.hlOffHeld,
          heldControls: { ...deviceState.heldControls, [evControl]: false, [holdPendingKey]: false },
        }
      : null;

    if (mode === "panel-test") {
      if (evKind === "press" && (evControl === "menu" || (evControl === "cancel_trails" && evHoldVal === "short"))) {
        return commitDerivedState({
          ...deviceState,
          ...(holdReleasePatch || {}),
          selfTest: { ...deviceState.selfTest, mode: "none" },
          statusCue: "",
        }, effOwnship, { prevState: deviceState });
      }
      if (evKind === "down") {
        return holdDownPatch ? { ...deviceState, ...holdDownPatch } : deviceState;
      }
      if (evKind === "cancel") {
        return holdReleasePatch ? { ...deviceState, ...holdReleasePatch } : deviceState;
      }
      const label = evKind === "keypad" ? `keypad:${evKeyVal}` : String(evControl || evKind);
      return {
        ...deviceState,
        ...(holdReleasePatch || {}),
        selfTest: {
          ...deviceState.selfTest,
          lastControl: label,
          pressCount: deviceState.selfTest.pressCount + 1,
        },
      };
    }

    if (holdDownPatch) {
      return { ...deviceState, ...holdDownPatch };
    }

    if (isExit) {
      return commitDerivedState({
        ...deviceState,
        ...(holdReleasePatch || {}),
        selfTest: { ...deviceState.selfTest, mode: "none", confirmReset: false },
        statusCue: "",
      }, effOwnship, { prevState: deviceState });
    }

    if (holdReleasePatch) {
      return { ...deviceState, ...holdReleasePatch };
    }

    if (mode === "lcd-test") {
      if (
        (evKind === "press" && (evControl === "enter_mark" || evControl === "tb_left" || evControl === "tb_wheel_push")) ||
        (evKind === "push" && evControl === "tb_wheel") ||
        evKind === "pad" ||
        (evKind === "rotate" && evControl === "tb_wheel")
      ) {
        const dir = (evKind === "pad" && (evDirVal === "left" || evDirVal === "up")) || (evKind === "rotate" && evStepsVal < 0)
          ? -1
          : 1;
        const nextIdx = (deviceState.selfTest.lcdPatternIndex + dir + 6) % 6;
        return {
          ...deviceState,
          selfTest: { ...deviceState.selfTest, lcdPatternIndex: nextIdx },
          statusCue: `LCD TEST PATTERN ${nextIdx + 1}/6`,
        };
      }
      return deviceState;
    }

    if (mode === "confirm-factory-reset") {
      if (evKind === "pad" || (evKind === "rotate" && evControl === "tb_wheel")) {
        return {
          ...deviceState,
          selfTest: { ...deviceState.selfTest, confirmReset: !deviceState.selfTest.confirmReset },
        };
      }
      if (
        (evKind === "press" && (evControl === "enter_mark" || evControl === "tb_left" || evControl === "tb_wheel_push")) ||
        (evKind === "push" && evControl === "tb_wheel")
      ) {
        if (deviceState.selfTest.confirmReset) {
          return executeFactoryReset(deviceState, maritimeBus, sensorObservation);
        }
        return commitDerivedState({
          ...deviceState,
          selfTest: { ...deviceState.selfTest, mode: "none", confirmReset: false },
          statusCue: "FACTORY RESET CANCELLED",
        }, effOwnship, { prevState: deviceState });
      }
      return deviceState;
    }

    // self-test overlay: ignore mutating controls until exit
    return deviceState;
  }

  // 9. Warmup block for TX and operational controls (allow tx block cue, brilliance, palette, cursor, alarm_ack)
  if (deviceState.powerState === "warmup") {
    if (isHoldOther) {
      if (evKind === "down") {
        return { ...deviceState, heldControls: { ...deviceState.heldControls, [holdPendingKey]: true } };
      }
      if (evKind === "cancel" || evKind === "press") {
        return {
          ...deviceState,
          hlOffHeld: evControl === "hl_off" ? false : deviceState.hlOffHeld,
          heldControls: { ...deviceState.heldControls, [evControl]: false, [holdPendingKey]: false },
        };
      }
    }
    if (
      (evKind === "press" && evControl === "stby_tx") ||
      (deviceState.cursor.region === "box" &&
        deviceState.cursor.hoverBoxId === "tx_stby" &&
        ((evKind === "press" && (evControl === "tb_left" || evControl === "tb_right" || evControl === "tb_wheel_push")) ||
          (evKind === "push" && evControl === "tb_wheel")))
    ) {
      return { ...deviceState, statusCue: "power.txBlockedWarmup" };
    }
    if (evKind === "press" && evControl === "brill_cycle") {
      return commitDerivedState(
        applySettingKeyValue(deviceState, "colorPalette", cycleList(FAR2127_PALETTE_IDS, deviceState.paletteId, 1)),
        null,
        { prevState: deviceState }
      );
    }
    if (evControl === "brill" && (evKind === "rotate" || evKind === "analog")) {
      const nextPct = evKind === "analog"
        ? Math.round(clamp(cleanZero(evValueVal), FAR2127_RADAR_SPECS.minBrilliancePct, 100))
        : Math.round(clamp(deviceState.brill.screenPct + evStepsVal * 5, FAR2127_RADAR_SPECS.minBrilliancePct, 100));
      return commitDerivedState(
        applySettingKeyValue(deviceState, "screenBrillPct", nextPct),
        null,
        { prevState: deviceState }
      );
    }
    if (evControl === "trackball" && (evKind === "pointer" || evKind === "touch")) {
      // Allow moving trackball cursor during warmup cleanly
      const nx = evKind === "touch" ? cleanZero(evXVal) : deviceState.cursor.xPx + cleanZero(evDxVal);
      const ny = evKind === "touch" ? cleanZero(evYVal) : deviceState.cursor.yPx + cleanZero(evDyVal);
      return commitDerivedState(
        { ...deviceState, cursor: { ...deviceState.cursor, xPx: nx, yPx: ny } },
        null,
        { prevState: deviceState, cursorMoved: true }
      );
    }
    return deviceState;
  }

  // 10-15. All Operational Controls -> Single Canonical Commit Gate (commitOperationalState)
  const opResult = dispatchOperationalControl(deviceState, {
    evKind,
    evControl,
    evStepsVal,
    evValueVal,
    evDxVal,
    evDyVal,
    evXVal,
    evYVal,
    evHoldVal,
    evDirVal,
    evKeyVal,
    effOwnship,
    maritimeBus,
    sensorObservation,
  });
  if (opResult.alreadyCommitted) {
    return opResult.state;
  }
  return commitOperationalState(deviceState, opResult.state, {
    effOwnship,
    maritimeBus,
    sensorObservation,
    cursorMoved: opResult.cursorMoved === true,
    refreshTrial: opResult.refreshTrial === true,
    ...(Object.hasOwn(opResult, "refreshNmea") ? { refreshNmea: opResult.refreshNmea } : {}),
  });
}

function dispatchOperationalControl(deviceState, ctx) {
  const {
    evKind,
    evControl,
    evStepsVal,
    evValueVal,
    evDxVal,
    evDyVal,
    evXVal,
    evYVal,
    evHoldVal,
    evDirVal,
    evKeyVal,
    effOwnship,
    maritimeBus,
    sensorObservation,
  } = ctx;

  const runBox = (actionId, delta) => {
    if (actionId === "tx.toggle") {
      return {
        state: toggleTxStandby(deviceState, maritimeBus, sensorObservation, effOwnship),
        alreadyCommitted: true,
      };
    }
    return {
      state: executeScreenBoxAction(deviceState, actionId, delta, maritimeBus, sensorObservation, effOwnship),
    };
  };

  // 10. Remaining 4 Hold Keys (hl_off, index_line, cancel_trails, target_cancel — E10)
  if (evControl === "hl_off") {
    if (evKind === "down") {
      return {
        state: {
          ...deviceState,
          hlOffHeld: true,
          heldControls: { ...deviceState.heldControls, hl_off: true, hlOffPendingRelease: false },
        },
      };
    }
    if (evKind === "cancel" || evKind === "press") {
      return {
        state: {
          ...deviceState,
          hlOffHeld: false,
          heldControls: { ...deviceState.heldControls, hl_off: false, hlOffPendingRelease: false },
        },
      };
    }
  }

  if (evControl === "index_line") {
    if (evKind === "down") {
      return {
        state: { ...deviceState, heldControls: { ...deviceState.heldControls, index_line: true, indexLinePendingRelease: false } },
        alreadyCommitted: true,
      };
    }
    if (evKind === "cancel") {
      return {
        state: { ...deviceState, heldControls: { ...deviceState.heldControls, index_line: false, indexLinePendingRelease: false } },
        alreadyCommitted: true,
      };
    }
    if (evKind === "press") {
      const pending = deviceState.heldControls.indexLinePendingRelease;
      const cleared = { ...deviceState, heldControls: { ...deviceState.heldControls, index_line: false, indexLinePendingRelease: false } };
      if (pending) return { state: cleared, alreadyCommitted: true };
      if (evHoldVal === "long") {
        // Long (>800ms): toggle PI display ON/OFF remembering lastActiveSet
        if (cleared.pi.activeSet !== "OFF") {
          return {
            state: {
              ...cleared,
              pi: { ...cleared.pi, lastActiveSet: cleared.pi.activeSet, activeSet: "OFF" },
            },
          };
        }
        const restoreSet = cleared.pi.lastActiveSet || "PI1";
        return { state: applySettingKeyValue(cleared, "piActiveSet", restoreSet) };
      }
      // Short (<=800ms): cycle PI1 -> PI2 -> PI3 -> PI4 (enabling PI display if currently OFF)
      const nextSet = cleared.pi.activeSet === "OFF"
        ? (cleared.pi.lastActiveSet || "PI1")
        : cycleList(PI_SET_ORDER, cleared.pi.activeSet, 1);
      return { state: applySettingKeyValue(cleared, "piActiveSet", nextSet) };
    }
  }

  if (evControl === "cancel_trails") {
    if (evKind === "down") {
      return {
        state: { ...deviceState, heldControls: { ...deviceState.heldControls, cancel_trails: true, cancelTrailsPendingRelease: false } },
        alreadyCommitted: true,
      };
    }
    if (evKind === "cancel") {
      return {
        state: { ...deviceState, heldControls: { ...deviceState.heldControls, cancel_trails: false, cancelTrailsPendingRelease: false } },
        alreadyCommitted: true,
      };
    }
    if (evKind === "press") {
      const pending = deviceState.heldControls.cancelTrailsPendingRelease;
      const cleared = { ...deviceState, heldControls: { ...deviceState.heldControls, cancel_trails: false, cancelTrailsPendingRelease: false } };
      if (pending) return { state: cleared, alreadyCommitted: true };
      if (evHoldVal === "long") {
        return { state: executeDiagnosticAction(cleared, "trail.erase") };
      }
      // Short (<=800ms): close menu/targetList if open, else cycle trails.time
      if (cleared.menu.open) return { state: menuBack(cleared) };
      if (cleared.targetListOpen) return { state: { ...cleared, targetListOpen: false, targetListScroll: 0 } };
      return { state: applySettingKeyValue(cleared, "trailTime", cycleList(TRAIL_TIME_IDS, cleared.trails.time, 1)) };
    }
  }

  if (evControl === "target_cancel") {
    if (evKind === "down") {
      return {
        state: { ...deviceState, heldControls: { ...deviceState.heldControls, target_cancel: true, targetCancelPendingRelease: false } },
        alreadyCommitted: true,
      };
    }
    if (evKind === "cancel") {
      return {
        state: { ...deviceState, heldControls: { ...deviceState.heldControls, target_cancel: false, targetCancelPendingRelease: false } },
        alreadyCommitted: true,
      };
    }
    if (evKind === "press") {
      const pending = deviceState.heldControls.targetCancelPendingRelease;
      const cleared = { ...deviceState, heldControls: { ...deviceState.heldControls, target_cancel: false, targetCancelPendingRelease: false } };
      if (pending || cleared.powerState !== "transmit") return { state: cleared, alreadyCommitted: true };
      if (evHoldVal === "long") {
        const res = cancelFar2127ArpaTarget(cleared.arpaAis, "ALL");
        return { state: { ...cleared, arpaAis: res.state, statusCue: "ALL TT CANCELLED" } };
      }
      return { state: performTargetCancelShort(cleared, effOwnship) };
    }
  }

  // 11. Trackball pointer & touch movement
  if (evControl === "trackball") {
    if (evKind === "pointer") {
      const nx = clamp(deviceState.cursor.xPx + cleanZero(evDxVal), 0, FAR2127_SCREEN_GEOMETRY.width);
      const ny = clamp(deviceState.cursor.yPx + cleanZero(evDyVal), 0, FAR2127_SCREEN_GEOMETRY.height);
      return { state: { ...deviceState, cursor: { ...deviceState.cursor, xPx: nx, yPx: ny } }, cursorMoved: true };
    }
    if (evKind === "touch") {
      const nx = clamp(cleanZero(evXVal), 0, FAR2127_SCREEN_GEOMETRY.width);
      const ny = clamp(cleanZero(evYVal), 0, FAR2127_SCREEN_GEOMETRY.height);
      return { state: { ...deviceState, cursor: { ...deviceState.cursor, xPx: nx, yPx: ny } }, cursorMoved: true };
    }
  }

  // 12. Dedicated Rotary / Analog / Push Knobs (gain, ac_sea, ac_rain, tune, brill, ebl, vrm, tb_wheel)
  if (evControl === "gain") {
    if (evKind === "rotate") {
      return { state: applySettingKeyValue(deviceState, "gain", clamp(deviceState.dsp.gain + evStepsVal * 2, 0, 100)) };
    }
    if (evKind === "analog") {
      return { state: applySettingKeyValue(deviceState, "gain", clamp(cleanZero(evValueVal), 0, 100)) };
    }
    if (evKind === "push") {
      return { state: applySettingKeyValue(deviceState, "gain", 55) };
    }
  }
  if (evControl === "ac_sea") {
    if (evKind === "rotate") {
      return { state: applySettingKeyValue(deviceState, "acSea", clamp(deviceState.dsp.acSea + evStepsVal * 2, 0, 100)) };
    }
    if (evKind === "analog") {
      return { state: applySettingKeyValue(deviceState, "acSea", clamp(cleanZero(evValueVal), 0, 100)) };
    }
    if (evKind === "push") {
      return { state: applySettingKeyValue(deviceState, "seaAutoMode", deviceState.dsp.seaAutoMode === "AUTO" ? "MAN" : "AUTO") };
    }
  }
  if (evControl === "ac_rain") {
    if (evKind === "rotate") {
      return { state: applySettingKeyValue(deviceState, "acRain", clamp(deviceState.dsp.acRain + evStepsVal * 2, 0, 100)) };
    }
    if (evKind === "analog") {
      return { state: applySettingKeyValue(deviceState, "acRain", clamp(cleanZero(evValueVal), 0, 100)) };
    }
    if (evKind === "push") {
      return { state: applySettingKeyValue(deviceState, "rainAutoMode", deviceState.dsp.rainAutoMode === "AUTO" ? "MAN" : "AUTO") };
    }
  }
  if (evControl === "tune") {
    if (evKind === "rotate") {
      const next = { ...deviceState, dsp: { ...deviceState.dsp, tuneMode: "MAN", tune: round1(clamp(deviceState.dsp.tune + evStepsVal * 2, 0, 100)) } };
      return { state: { ...next, lastSignalSummary: { ...next.lastSignalSummary, tunePeakRatio: computeTunePeakRatioLocal(next.dsp, next.fixtures) } } };
    }
    if (evKind === "analog") {
      const next = { ...deviceState, dsp: { ...deviceState.dsp, tuneMode: "MAN", tune: round1(clamp(cleanZero(evValueVal), 0, 100)) } };
      return { state: { ...next, lastSignalSummary: { ...next.lastSignalSummary, tunePeakRatio: computeTunePeakRatioLocal(next.dsp, next.fixtures) } } };
    }
    if (evKind === "push") {
      const next = applySettingKeyValue(deviceState, "tuneMode", deviceState.dsp.tuneMode === "AUTO" ? "MAN" : "AUTO");
      return { state: { ...next, lastSignalSummary: { ...next.lastSignalSummary, tunePeakRatio: computeTunePeakRatioLocal(next.dsp, next.fixtures) } } };
    }
  }
  if (evControl === "brill") {
    if (evKind === "rotate") {
      return { state: applySettingKeyValue(deviceState, "screenBrillPct", clamp(deviceState.brill.screenPct + evStepsVal * 5, FAR2127_RADAR_SPECS.minBrilliancePct, 100)) };
    }
    if (evKind === "analog") {
      return { state: applySettingKeyValue(deviceState, "screenBrillPct", clamp(cleanZero(evValueVal), FAR2127_RADAR_SPECS.minBrilliancePct, 100)) };
    }
    if (evKind === "push") {
      return { state: applySettingKeyValue(deviceState, "colorPalette", cycleList(FAR2127_PALETTE_IDS, deviceState.paletteId, 1)) };
    }
  }
  if (evControl === "ebl") {
    const slotKey = deviceState.eblActiveSlot === 2 ? "ebl2" : "ebl1";
    if (evKind === "rotate") {
      return {
        state: {
          ...deviceState,
          [slotKey]: { ...deviceState[slotKey], active: true, deg: normalizeDeg360Round1(deviceState[slotKey].deg + evStepsVal * 1) },
        },
      };
    }
    if (evKind === "analog") {
      return {
        state: {
          ...deviceState,
          [slotKey]: { ...deviceState[slotKey], active: true, deg: normalizeDeg360Round1(cleanZero(evValueVal)) },
        },
      };
    }
    if (evKind === "push") {
      return { state: { ...deviceState, eblActiveSlot: deviceState.eblActiveSlot === 1 ? 2 : 1 } };
    }
  }
  if (evControl === "vrm") {
    const slotKey = deviceState.vrmActiveSlot === 2 ? "vrm2" : "vrm1";
    if (evKind === "rotate") {
      const inc = Math.max(0.01, round3(deviceState.rangeNm * 0.02));
      return {
        state: {
          ...deviceState,
          [slotKey]: { ...deviceState[slotKey], active: true, nm: round3(clamp(deviceState[slotKey].nm + evStepsVal * inc, 0, deviceState.rangeNm)) },
        },
      };
    }
    if (evKind === "analog") {
      return {
        state: {
          ...deviceState,
          [slotKey]: { ...deviceState[slotKey], active: true, nm: round3(clamp(cleanZero(evValueVal), 0, deviceState.rangeNm)) },
        },
      };
    }
    if (evKind === "push") {
      return { state: { ...deviceState, vrmActiveSlot: deviceState.vrmActiveSlot === 1 ? 2 : 1 } };
    }
  }
  if (evControl === "tb_wheel") {
    if (evKind === "push") {
      return {
        state: reduceFar2127(deviceState, {
          kind: "press",
          control: "tb_wheel_push",
          ...(maritimeBus ? { maritimeBus } : {}),
          ...(sensorObservation ? { sensorObservation } : {}),
        }),
        alreadyCommitted: true,
      };
    }
    if (evKind === "rotate") {
      const steps = evStepsVal;
      if (deviceState.menu.open) {
        if (deviceState.menu.editing) {
          const item = FAR2127_MAIN_MENU_TREE[deviceState.menu.groupIndex].items[deviceState.menu.itemIndex];
          return {
            state: {
              ...deviceState,
              menu: { ...deviceState.menu, draftValue: stepDraftValue(item, deviceState.menu.draftValue, steps) },
            },
          };
        }
        return runBox("menu.scroll", steps);
      }
      if (deviceState.targetListOpen) {
        return runBox("targetList.cycleSort", steps);
      }
      if (deviceState.cursor.region === "box" && deviceState.cursor.hoverBoxId) {
        const box = ownProp(FAR2127_SCREEN_BOX_MAP, deviceState.cursor.hoverBoxId);
        const wheelAction = box ? ownProp(box, "wheelAction") : undefined;
        if (wheelAction) {
          return runBox(wheelAction, steps);
        }
      }
      // On PPI: wheel steps range scale cleanly
      return { state: stepRangeByIndex(deviceState, steps) };
    }
  }

  // 13. Cursor Directional Pad (`cursor_pad`)
  if (evKind === "pad" && evControl === "cursor_pad") {
    const dir = evDirVal;
    if (deviceState.menu.open) {
      const grp = FAR2127_MAIN_MENU_TREE[deviceState.menu.groupIndex];
      if (deviceState.menu.editing) {
        const item = grp.items[deviceState.menu.itemIndex];
        const delta = (dir === "up" || dir === "right") ? 1 : -1;
        return {
          state: {
            ...deviceState,
            menu: { ...deviceState.menu, draftValue: stepDraftValue(item, deviceState.menu.draftValue, delta) },
          },
        };
      }
      if (deviceState.menu.level === "root") {
        const d = (dir === "down" || dir === "right") ? 1 : -1;
        const g = (deviceState.menu.groupIndex + d + FAR2127_MAIN_MENU_TREE.length) % FAR2127_MAIN_MENU_TREE.length;
        return { state: { ...deviceState, menu: { ...deviceState.menu, groupIndex: g, itemIndex: 0 } } };
      }
      if (dir === "left" || dir === "right") {
        const d = dir === "right" ? 1 : -1;
        const g = (deviceState.menu.groupIndex + d + FAR2127_MAIN_MENU_TREE.length) % FAR2127_MAIN_MENU_TREE.length;
        return { state: { ...deviceState, menu: { ...deviceState.menu, groupIndex: g, itemIndex: 0 } } };
      }
      const d = dir === "down" ? 1 : -1;
      const it = (deviceState.menu.itemIndex + d + grp.items.length) % grp.items.length;
      return { state: { ...deviceState, menu: { ...deviceState.menu, itemIndex: it } } };
    }
    if (deviceState.targetListOpen) {
      if (dir === "left" || dir === "right") {
        return runBox("targetList.cycleSort", dir === "right" ? 1 : -1);
      }
      const visibleList = buildVisibleTargetList(deviceState.arpaAis);
      const maxScroll = Math.max(0, visibleList.length - 1);
      const baseScroll = clamp(deviceState.targetListScroll, 0, maxScroll);
      const nextScroll = clamp(baseScroll + (dir === "down" ? 1 : -1), 0, maxScroll);
      return { state: { ...deviceState, targetListScroll: nextScroll } };
    }
    const nudge = 20;
    const nx = clamp(deviceState.cursor.xPx + (dir === "right" ? nudge : dir === "left" ? -nudge : 0), 0, FAR2127_SCREEN_GEOMETRY.width);
    const ny = clamp(deviceState.cursor.yPx + (dir === "down" ? nudge : dir === "up" ? -nudge : 0), 0, FAR2127_SCREEN_GEOMETRY.height);
    return { state: { ...deviceState, cursor: { ...deviceState.cursor, xPx: nx, yPx: ny } }, cursorMoved: true };
  }

  // 14. RCU-014 Dual-Function Numeric Keypad (`keypad` "0".."9")
  if (evKind === "keypad" && evControl === "keypad") {
    const key = String(evKeyVal);
    if (deviceState.menu.open) {
      if (key === "0") {
        return { state: menuBack(deviceState) };
      }
      if (/^[1-9]$/.test(key)) {
        const num = Number(key);
        if (deviceState.menu.level === "root") {
          return { state: openMenuAtGroup(deviceState, num - 1, 0) };
        }
        const grp = FAR2127_MAIN_MENU_TREE[deviceState.menu.groupIndex];
        const idx = num - 1;
        if (idx < grp.items.length) {
          const selected = { ...deviceState, menu: { ...deviceState.menu, itemIndex: idx, editing: false, draftValue: null } };
          return { state: menuConfirm(selected, effOwnship) };
        }
        return { state: deviceState, alreadyCommitted: true };
      }
      return { state: deviceState, alreadyCommitted: true };
    }
    // Menu closed: dual-function direct operational keys
    switch (key) {
      case "1": return { state: toggleEblOffset(deviceState) };
      case "2": return { state: applySettingKeyValue(deviceState, "presentationMode", cycleList(FAR2127_PRESENTATION_MODES, deviceState.presentationMode, 1), effOwnship) };
      case "3": return { state: toggleOffCenter(deviceState, false) };
      case "4": return { state: executeFKeyMacro(deviceState, "CU_TM_RESET", maritimeBus, sensorObservation, effOwnship) };
      case "5": {
        const nextSet = deviceState.pi.activeSet === "OFF"
          ? (deviceState.pi.lastActiveSet || "PI1")
          : cycleList(PI_SET_ORDER, deviceState.pi.activeSet, 1);
        return { state: applySettingKeyValue(deviceState, "piActiveSet", nextSet) };
      }
      case "6": return { state: applySettingKeyValue(deviceState, "vectorTimeMin", cycleFar2127VectorTimePreset(deviceState.arpaAis.vectorTimeMin, 1), effOwnship) };
      case "7": return { state: applySettingKeyValue(deviceState, "vectorMode", deviceState.arpaAis.vectorMode === "TRUE" ? "REL" : "TRUE", effOwnship) };
      case "8": return { state: executeFKeyMacro(deviceState, "TARGET_LIST", maritimeBus, sensorObservation, effOwnship) };
      case "9": return { state: applySettingKeyValue(deviceState, "trailTime", cycleList(TRAIL_TIME_IDS, deviceState.trails.time, 1)) };
      case "0": return { state: applySettingKeyValue(deviceState, "colorPalette", cycleList(FAR2127_PALETTE_IDS, deviceState.paletteId, 1)) };
      default: return { state: deviceState, alreadyCommitted: true };
    }
  }

  // 15. All 28 Momentary Press Controls
  if (evKind === "press") {
    switch (evControl) {
      case "stby_tx":
        return {
          state: toggleTxStandby(deviceState, maritimeBus, sensorObservation, effOwnship),
          alreadyCommitted: true,
        };
      case "range_plus":
        return { state: stepRangeByIndex(deviceState, 1) };
      case "range_minus":
        return { state: stepRangeByIndex(deviceState, -1) };
      case "ebl_on": {
        if (!deviceState.ebl1.active) {
          return {
            state: {
              ...deviceState,
              ebl1: { ...deviceState.ebl1, active: true },
              eblActiveSlot: 1,
              eblOffset: deviceState.eblOffset.autoActivatedEbl1
                ? { ...deviceState.eblOffset, autoActivatedEbl1: false }
                : deviceState.eblOffset,
            },
          };
        }
        if (deviceState.eblOffset.active && deviceState.eblOffset.autoActivatedEbl1) {
          return {
            state: {
              ...deviceState,
              eblActiveSlot: 1,
              eblOffset: { ...deviceState.eblOffset, autoActivatedEbl1: false },
            },
          };
        }
        if (!deviceState.ebl2.active) {
          return { state: { ...deviceState, ebl2: { ...deviceState.ebl2, active: true }, eblActiveSlot: 2 } };
        }
        return { state: { ...deviceState, eblActiveSlot: deviceState.eblActiveSlot === 1 ? 2 : 1 } };
      }
      case "ebl_off": {
        const slot = deviceState.eblActiveSlot;
        let next = deviceState;
        if (slot === 2 && next.ebl2.active) {
          if (next.eblOffset.active && next.eblOffset.eblSlot === 2) {
            next = toggleEblOffset(next);
          }
          return { state: { ...next, ebl2: { ...next.ebl2, active: false }, eblActiveSlot: 1 } };
        }
        if (next.eblOffset.active && next.eblOffset.eblSlot === 1) {
          next = toggleEblOffset(next);
        }
        return {
          state: {
            ...next,
            ebl1: { ...next.ebl1, active: false },
            eblActiveSlot: next.ebl2.active ? 2 : 1,
            eblOffset: next.eblOffset.autoActivatedEbl1
              ? { ...next.eblOffset, autoActivatedEbl1: false }
              : next.eblOffset,
          },
        };
      }
      case "vrm_on": {
        if (!deviceState.vrm1.active) {
          return {
            state: {
              ...deviceState,
              vrm1: { ...deviceState.vrm1, active: true },
              vrmActiveSlot: 1,
              eblOffset: deviceState.eblOffset.autoActivatedVrm1
                ? { ...deviceState.eblOffset, autoActivatedVrm1: false }
                : deviceState.eblOffset,
            },
          };
        }
        if (deviceState.eblOffset.active && deviceState.eblOffset.autoActivatedVrm1) {
          return {
            state: {
              ...deviceState,
              vrmActiveSlot: 1,
              eblOffset: { ...deviceState.eblOffset, autoActivatedVrm1: false },
            },
          };
        }
        if (!deviceState.vrm2.active) {
          return { state: { ...deviceState, vrm2: { ...deviceState.vrm2, active: true }, vrmActiveSlot: 2 } };
        }
        return { state: { ...deviceState, vrmActiveSlot: deviceState.vrmActiveSlot === 1 ? 2 : 1 } };
      }
      case "vrm_off": {
        if (deviceState.vrmActiveSlot === 2 && deviceState.vrm2.active) {
          return { state: { ...deviceState, vrm2: { ...deviceState.vrm2, active: false }, vrmActiveSlot: 1 } };
        }
        return {
          state: {
            ...deviceState,
            vrm1: { ...deviceState.vrm1, active: false },
            vrmActiveSlot: deviceState.vrm2.active ? 2 : 1,
            eblOffset: deviceState.eblOffset.autoActivatedVrm1
              ? { ...deviceState.eblOffset, autoActivatedVrm1: false }
              : deviceState.eblOffset,
          },
        };
      }
      case "ebl_offset":
        return { state: toggleEblOffset(deviceState) };
      case "mode":
        return { state: applySettingKeyValue(deviceState, "presentationMode", cycleList(FAR2127_PRESENTATION_MODES, deviceState.presentationMode, 1), effOwnship) };
      case "off_center":
        return { state: toggleOffCenter(deviceState, false) };
      case "cu_tm_reset":
        return { state: executeFKeyMacro(deviceState, "CU_TM_RESET", maritimeBus, sensorObservation, effOwnship) };
      case "vector_time":
        return { state: applySettingKeyValue(deviceState, "vectorTimeMin", cycleFar2127VectorTimePreset(deviceState.arpaAis.vectorTimeMin, 1), effOwnship) };
      case "vector_mode":
        return { state: applySettingKeyValue(deviceState, "vectorMode", deviceState.arpaAis.vectorMode === "TRUE" ? "REL" : "TRUE", effOwnship) };
      case "target_list":
        return { state: executeFKeyMacro(deviceState, "TARGET_LIST", maritimeBus, sensorObservation, effOwnship) };
      case "brill_cycle":
        return { state: applySettingKeyValue(deviceState, "colorPalette", cycleList(FAR2127_PALETTE_IDS, deviceState.paletteId, 1)) };
      case "menu":
        return {
          state: deviceState.menu.open
            ? { ...deviceState, menu: { ...deviceState.menu, open: false, level: "root", editing: false, draftValue: null } }
            : { ...deviceState, targetListOpen: false, targetListScroll: 0, menu: { ...deviceState.menu, open: true, level: "root", editing: false, draftValue: null } },
        };
      case "enter_mark": {
        if (deviceState.menu.open) {
          return { state: menuConfirm(deviceState, effOwnship) };
        }
        if (deviceState.targetListOpen) {
          const sorted = buildVisibleTargetList(deviceState.arpaAis);
          const pick = sorted[clamp(deviceState.targetListScroll, 0, Math.max(0, sorted.length - 1))];
          if (pick) {
            const ref = pick.targetId || pick.mmsi;
            let nextArpa = deviceState.arpaAis;
            if (!pick.targetId && pick.mmsi) {
              nextArpa = setFar2127AisTargetState(nextArpa, pick.mmsi, "select");
            }
            nextArpa = selectFar2127TargetDataSlot(nextArpa, ref);
            return { state: { ...deviceState, arpaAis: nextArpa, statusCue: `TARGET DATA ${ref}` } };
          }
          return { state: deviceState, alreadyCommitted: true };
        }
        return { state: dropMarkAtCursor(deviceState) };
      }
      case "acq":
        return { state: performManualAcquisition(deviceState, maritimeBus, sensorObservation) };
      case "target_data":
        return { state: performTargetDataSelect(deviceState, null, effOwnship) };
      case "f1":
      case "f2":
      case "f3":
      case "f4":
        return { state: executeFKeyMacro(deviceState, ownProp(deviceState.fKeyAssignments, evControl), maritimeBus, sensorObservation, effOwnship) };
      case "tb_left": {
        if (deviceState.menu.open && deviceState.cursor.region === "box" && deviceState.cursor.hoverBoxId === "menu") {
          return runBox("menu.toggle", 1);
        }
        if (deviceState.menu.open) {
          return { state: menuConfirm(deviceState, effOwnship) };
        }
        if (deviceState.targetListOpen && isCursorOnTargetListOverlay(deviceState.cursor)) {
          return { state: deviceState, alreadyCommitted: true };
        }
        if (deviceState.cursor.region === "box" && deviceState.cursor.hoverBoxId) {
          const box = ownProp(FAR2127_SCREEN_BOX_MAP, deviceState.cursor.hoverBoxId);
          const leftAction = box ? ownProp(box, "leftAction") : undefined;
          if (leftAction) {
            return runBox(leftAction, 1);
          }
          return { state: deviceState, alreadyCommitted: true };
        }
        if (deviceState.cursor.region === "ppi") {
          const ttUnder = findTrackedTtUnderCursor(deviceState, effOwnship);
          if (ttUnder) {
            return {
              state: {
                ...deviceState,
                arpaAis: selectFar2127TargetDataSlot(deviceState.arpaAis, ttUnder.targetId),
                statusCue: `TARGET DATA ${ttUnder.targetId}`,
              },
            };
          }
          const aisUnder = findAisTargetUnderCursor(deviceState, effOwnship);
          if (aisUnder && !aisUnder.activated) {
            let nextArpa = setFar2127AisTargetState(deviceState.arpaAis, aisUnder.mmsi, "select");
            nextArpa = selectFar2127TargetDataSlot(nextArpa, aisUnder.mmsi);
            return { state: { ...deviceState, arpaAis: nextArpa, statusCue: `AIS ${aisUnder.mmsi}` } };
          }
          if (deviceState.powerState === "transmit") {
            return { state: performManualAcquisition(deviceState, maritimeBus, sensorObservation) };
          }
        }
        return { state: deviceState, alreadyCommitted: true };
      }
      case "tb_right": {
        if (deviceState.menu.open) {
          return { state: menuBack(deviceState) };
        }
        if (deviceState.targetListOpen && (deviceState.cursor.region !== "box" || isCursorOnTargetListOverlay(deviceState.cursor))) {
          return { state: { ...deviceState, targetListOpen: false, targetListScroll: 0 } };
        }
        if (deviceState.cursor.region === "box" && deviceState.cursor.hoverBoxId) {
          const box = ownProp(FAR2127_SCREEN_BOX_MAP, deviceState.cursor.hoverBoxId);
          const rightAction = box ? ownProp(box, "rightAction") : undefined;
          if (rightAction) {
            return runBox(rightAction, 1);
          }
          return { state: deviceState, alreadyCommitted: true };
        }
        if (deviceState.cursor.region === "ppi") {
          // Dedicated ergonomic REF (R) designation on tracked TT under cursor!
          const ttUnder = findTrackedTtUnderCursor(deviceState, effOwnship);
          if (ttUnder) {
            const refRes = toggleFar2127RefTarget(deviceState.arpaAis, ttUnder.targetId);
            return {
              state: {
                ...deviceState,
                arpaAis: refRes.state,
                statusCue: refRes.ok ? (refRes.action === "added" ? `REF ${ttUnder.targetId}` : `REF OFF ${ttUnder.targetId}`) : (refRes.reason || "REF ERR"),
              },
            };
          }
          const aisUnder = findAisTargetUnderCursor(deviceState, effOwnship);
          if (aisUnder) {
            const act = aisUnder.activated ? "sleep" : "activate";
            let nextArpa = setFar2127AisTargetState(deviceState.arpaAis, aisUnder.mmsi, act);
            if (act === "sleep") {
              const slotIdx = nextArpa.targetDataSlots.indexOf(aisUnder.mmsi);
              if (slotIdx >= 0) {
                nextArpa = clearFar2127TargetDataSlot(nextArpa, slotIdx);
              }
            }
            return {
              state: {
                ...deviceState,
                arpaAis: nextArpa,
                statusCue: `${act.toUpperCase()} AIS ${aisUnder.mmsi}`,
              },
            };
          }
          if (deviceState.zoom.active) return { state: toggleZoom(deviceState, true) };
          if (deviceState.offCenter.active) return { state: toggleOffCenter(deviceState, true) };
          return { state: { ...deviceState, menu: { ...deviceState.menu, open: true, level: "root", editing: false, draftValue: null } } };
        }
        return { state: deviceState, alreadyCommitted: true };
      }
      case "tb_wheel_push": {
        if (deviceState.menu.open) {
          return { state: menuConfirm(deviceState, effOwnship) };
        }
        if (deviceState.targetListOpen && isCursorOnTargetListOverlay(deviceState.cursor)) {
          return { state: deviceState, alreadyCommitted: true };
        }
        if (deviceState.cursor.region === "box" && deviceState.cursor.hoverBoxId) {
          const boxId = deviceState.cursor.hoverBoxId;
          // Ergonomic REF toggle on target_data_1/2/3 holding a tracked TT!
          if (boxId === "target_data_1" || boxId === "target_data_2" || boxId === "target_data_3") {
            const slotIdx = boxId === "target_data_1" ? 0 : boxId === "target_data_2" ? 1 : 2;
            const ref = deviceState.arpaAis.targetDataSlots[slotIdx];
            if (typeof ref === "string" && /^T\d{2,3}$/.test(ref)) {
              const refRes = toggleFar2127RefTarget(deviceState.arpaAis, ref);
              return {
                state: {
                  ...deviceState,
                  arpaAis: refRes.state,
                  statusCue: refRes.ok ? (refRes.action === "added" ? `REF ${ref}` : `REF OFF ${ref}`) : (refRes.reason || "REF ERR"),
                },
              };
            }
          }
          const box = ownProp(FAR2127_SCREEN_BOX_MAP, boxId);
          const leftAction = box ? ownProp(box, "leftAction") : undefined;
          if (leftAction) {
            return runBox(leftAction, 1);
          }
        }
        return { state: deviceState, alreadyCommitted: true };
      }
      default:
        return { state: deviceState, alreadyCommitted: true };
    }
  }

  return { state: deviceState, alreadyCommitted: true };
}

/* ========================================================================== *
 * 13. Canonical Semantic Probe (`probeFar2127`) — Compact & `snapshotEventData`-Safe
 * ========================================================================== */

export function probeFar2127(deviceState) {
  const s = deviceState && typeof deviceState === "object" ? deviceState : initialFar2127State();
  const aa = s.arpaAis || initialFar2127ArpaAisState();
  const sum = summarizeFar2127ArpaAisState(aa);
  const activePiKey = s.pi.activeSet !== "OFF" ? s.pi.activeSet : (s.pi.lastActiveSet || "PI1");
  const activePi = ownProp(s.pi.sets, activePiKey) || s.pi.sets.PI1;
  const rangeEntry = getFar2127RangeEntry(s.rangeNm, s.rangeSet);
  const nmea = Array.isArray(s.nmeaOut) ? s.nmeaOut : [];

  let hasRaosd = false;
  let hasRarsd = false;
  let hasRattm = false;
  let hasRattd = false;
  let hasRaalr = false;
  for (let i = 0; i < nmea.length; i++) {
    const line = nmea[i];
    if (typeof line !== "string") continue;
    if (line.startsWith("$RAOSD,")) hasRaosd = true;
    else if (line.startsWith("$RARSD,")) hasRarsd = true;
    else if (line.startsWith("$RATTM,")) hasRattm = true;
    else if (line.startsWith("$RATTD,")) hasRattd = true;
    else if (line.startsWith("$RAALR,")) hasRaalr = true;
  }

  let arpaManualCount = 0;
  let arpaAutoCount = 0;
  for (let i = 0; i < aa.arpaTargets.length; i++) {
    const t = aa.arpaTargets[i];
    if (!t) continue;
    if (t.acquisitionType === "A") arpaAutoCount += 1;
    else arpaManualCount += 1;
  }

  const activeAlarmIds = aa.alarms && Array.isArray(aa.alarms.queue)
    ? aa.alarms.queue.map(a => a.id)
    : [];
  const alarmQueue = (aa.alarms && Array.isArray(aa.alarms.queue) ? aa.alarms.queue : []).map(a => ({
    id: a.id,
    category: a.category,
    priority: cleanZero(a.priority),
    code: a.alrId,
    message: a.text,
    text: a.text,
    active: Boolean(a.active),
    acked: Boolean(a.acked),
  }));
  const targetDataFilledCount = sum.targetDataSlots.filter(x => x !== null).length;

  const hdgValid = Boolean(s.effectiveModes.hdgValid);
  const ownHdg = hdgValid ? cleanZero(s.ownshipSnapshot.hdgDeg) : 0;
  const buildEblProbe = ebl => {
    const effRef = hdgValid ? ebl.ref : "R";
    const deg = cleanZero(ebl.deg);
    const trueBearingDeg = effRef === "T"
      ? deg
      : (hdgValid ? normalizeDeg360Round1(deg + ownHdg) : null);
    const relBearingDeg = effRef === "R"
      ? deg
      : normalizeDeg360Round1(deg - ownHdg);
    return {
      enabled: Boolean(ebl.active),
      active: Boolean(ebl.active),
      bearingDeg: deg,
      deg,
      mode: effRef,
      ref: effRef,
      trueBearingDeg,
      relBearingDeg,
      offset: Boolean(ebl.offsetActive),
    };
  };
  const unitFactorFor = unit => (
    typeof unit === "string" && Object.hasOwn(FAR2127_RADAR_SPECS.unitConversions, unit)
      ? FAR2127_RADAR_SPECS.unitConversions[unit]
      : FAR2127_RADAR_SPECS.unitConversions.NM
  );
  const vrm1Unit = s.vrm1.unit || s.rangeUnit;
  const vrm2Unit = s.vrm2.unit || s.rangeUnit;
  const tmActive = s.effectiveModes.motionMode === "TM";
  const tmNormR = tmActive ? cleanZero(round4(Math.hypot(s.tmOriginNm.xFrac, s.tmOriginNm.yFrac))) : 0;
  const offCenterNormR = round4(Math.hypot(s.offCenter.xFrac, s.offCenter.yFrac));
  let eblOfsSx = 0;
  let eblOfsSy = 0;
  if (s.eblOffset.active) {
    if (s.zoom.active) {
      eblOfsSx = (s.eblOffset.originXFrac - s.zoom.xFrac) * s.zoom.factor;
      eblOfsSy = (s.eblOffset.originYFrac - s.zoom.yFrac) * s.zoom.factor;
    } else {
      const dispOrig = getDisplayOriginFrac(s);
      eblOfsSx = s.eblOffset.originXFrac + dispOrig.xFrac;
      eblOfsSy = s.eblOffset.originYFrac + dispOrig.yFrac;
    }
  }
  const eblOfsXPx = cleanZero(round2(FAR2127_SCREEN_GEOMETRY.ppiCenterX + eblOfsSx * FAR2127_SCREEN_GEOMETRY.ppiRadius));
  const eblOfsYPx = cleanZero(round2(FAR2127_SCREEN_GEOMETRY.ppiCenterY + eblOfsSy * FAR2127_SCREEN_GEOMETRY.ppiRadius));
  const eblOfsNormR = cleanZero(round4(Math.hypot(eblOfsSx, eblOfsSy)));
  const curGroup = FAR2127_MAIN_MENU_TREE[s.menu.groupIndex] || FAR2127_MAIN_MENU_TREE[0];

  const compactArpaTargets = aa.arpaTargets.map(t => ({
    id: t.targetId,
    targetId: t.targetId,
    number: cleanZero(t.targetNumber),
    mmsi: t.mmsi ?? null,
    sourceId: t.sourceId ?? null,
    status: String(t.status ?? "").toUpperCase(),
    acquisitionType: t.acquisitionType,
    rangeNm: cleanZero(t.rangeNm),
    bearingDeg: t.bearingDeg === null ? null : cleanZero(t.bearingDeg),
    relBearingDeg: t.relBearingDeg === null ? null : cleanZero(t.relBearingDeg),
    cogDeg: t.cogDeg === null ? null : cleanZero(t.cogDeg),
    sogKn: t.sogKn === null ? null : cleanZero(t.sogKn),
    cpaNm: t.cpaNm === null ? null : cleanZero(t.cpaNm),
    tcpaMin: t.tcpaMin === null ? null : cleanZero(t.tcpaMin),
    bcrNm: t.bcrNm === null ? null : cleanZero(t.bcrNm),
    bctMin: t.bctMin === null ? null : cleanZero(t.bctMin),
    dangerous: Boolean(t.dangerous),
    isRef: Boolean(t.referenceTarget),
  }));

  return {
    // Power & Timers
    powerState: s.powerState,
    powerMode: s.powerState,
    transmitting: s.powerState === "transmit",
    warmupRemainingSec: cleanZero(s.warmupRemainingSec),
    onTimeSec: cleanZero(s.onTimeSec),
    txTimeSec: cleanZero(s.txTimeSec),
    sweepAzimuthDeg: cleanZero(s.sweepAzimuthDeg),
    sweepAngleDeg: cleanZero(s.sweepAzimuthDeg),

    // Control Unit & Antenna
    rcuVariant: s.rcuVariant,
    antennaType: s.antennaType,
    antennaRpm: cleanZero(s.antennaRpm),
    blindSector1On: Boolean(s.blindSector1On),
    blindSector2On: Boolean(s.blindSector2On),
    blindSectorActive: Boolean(s.lastSignalSummary?.blindSectorActive),

    // Range, Pulse & Rings
    rangeSet: s.rangeSet,
    imoMode: s.rangeSet === "IMO",
    rangeUnit: s.rangeUnit,
    rangeNm: cleanZero(s.rangeNm),
    pulseLength: s.pulseLength,
    pulse: s.pulseLength,
    ringIntervalNm: cleanZero(rangeEntry.ringNm),
    ringCount: cleanZero(rangeEntry.rings),
    ringsOn: Boolean(s.ringsOn),
    ringsVisible: Boolean(s.ringsOn),
    hlOffHeld: Boolean(s.hlOffHeld),
    hlOff: Boolean(s.hlOffHeld),

    // Presentation, Motion & Stabilization
    presentationMode: s.presentationMode,
    effectivePresentationMode: s.effectiveModes.presentationMode,
    motionMode: s.motionMode,
    effectiveMotionMode: s.effectiveModes.motionMode,
    cuLockedHeadingDeg: cleanZero(s.cuLockedHeadingDeg),
    tmOffsetFrac: tmNormR,
    tmResetCount: cleanZero(s.tmResetCount),
    tmOffset: {
      xFrac: tmActive ? cleanZero(s.tmOriginNm.xFrac) : 0,
      yFrac: tmActive ? cleanZero(s.tmOriginNm.yFrac) : 0,
      xNm: tmActive ? cleanZero(s.tmOriginNm.xNm) : 0,
      yNm: tmActive ? cleanZero(s.tmOriginNm.yNm) : 0,
      normR: tmNormR,
      resetCount: cleanZero(s.tmResetCount),
    },
    speedSource: s.speedSource,
    effectiveSpeedSource: s.effectiveModes.speedSource,
    stabilizationMode: s.effectiveModes.stabilizationMode,
    manualSpeedKn: cleanZero(s.manualSpeedKn),
    setDeg: cleanZero(s.setDeg),
    driftKn: cleanZero(s.driftKn),
    hdgValid,
    headingValid: hdgValid,
    spdValid: Boolean(s.effectiveModes.spdValid),
    speedValid: Boolean(s.effectiveModes.spdValid),
    gpsValid: Boolean(s.effectiveModes.gpsValid),

    // Off-Center & Zoom
    offCenterActive: Boolean(s.offCenter.active),
    offCenterFrac: offCenterNormR,
    offCenter: {
      enabled: Boolean(s.offCenter.active),
      active: Boolean(s.offCenter.active),
      xFrac: cleanZero(s.offCenter.xFrac),
      yFrac: cleanZero(s.offCenter.yFrac),
      normR: offCenterNormR,
    },
    zoomActive: Boolean(s.zoom.active),
    zoom: {
      enabled: Boolean(s.zoom.active),
      active: Boolean(s.zoom.active),
      factor: s.zoom.active ? cleanZero(s.zoom.factor) : 1,
      xFrac: cleanZero(s.zoom.xFrac),
      yFrac: cleanZero(s.zoom.yFrac),
    },

    // DSP & SART
    gain: cleanZero(s.dsp.gain),
    acSea: cleanZero(s.dsp.acSea),
    seaAutoMode: s.dsp.seaAutoMode,
    acSeaAuto: s.dsp.seaAutoMode === "AUTO",
    acRain: cleanZero(s.dsp.acRain),
    rainAutoMode: s.dsp.rainAutoMode,
    acRainAuto: s.dsp.rainAutoMode === "AUTO",
    tune: cleanZero(s.dsp.tune),
    tuneMode: s.dsp.tuneMode,
    tuneAuto: s.dsp.tuneMode === "AUTO",
    tunePeakRatio: cleanZero(s.lastSignalSummary?.tunePeakRatio ?? 0),
    picturePreset: s.dsp.picturePreset,
    ir: s.dsp.ir,
    es: s.dsp.es,
    eav: s.dsp.eav,
    noiseRej: s.dsp.noiseRej,
    secondEchoRej: s.dsp.secondEchoRej,
    wiper: s.dsp.wiper,
    sartMode: Boolean(s.dsp.sartMode),
    sartActive: Boolean(s.lastSignalSummary?.sartActive || s.dsp.sartMode),
    sartDotsRendered: cleanZero(s.lastSignalSummary?.stats?.sartDotsRendered ?? 0),
    sartHasSavedDsp: s.dsp.sartSavedDsp !== null,

    // Trails
    trailMode: s.trails.mode,
    effectiveTrailMode: s.trails.effectiveMode,
    trailTime: s.trails.time,
    trailNarrow: s.trails.narrow,
    osTrail: s.trails.osTrail,
    trailEraseEpoch: cleanZero(s.trails.eraseEpoch),
    trailAccumulatedSec: cleanZero(s.trails.accumulatedSec),
    trailOwnshipShiftEastNm: cleanZero(s.trails.ownshipShiftEastNm),
    trailOwnshipShiftNorthNm: cleanZero(s.trails.ownshipShiftNorthNm),

    // Display & Palette
    paletteId: s.paletteId,
    palette: s.paletteId,
    colorPalette: s.paletteId,
    echoColor: s.echoColor,
    screenBrillPct: cleanZero(s.brill.screenPct),
    brill: cleanZero(s.brill.screenPct),
    panelDimmer: cleanZero(s.panelDimmer),
    ringsBrillPct: cleanZero(s.brill.ringsPct),
    hlBrillPct: cleanZero(s.brill.hlPct),
    marksBrillPct: cleanZero(s.brill.marksPct),

    // Cursor & Guidance
    cursorXPx: cleanZero(s.cursor.xPx),
    cursorYPx: cleanZero(s.cursor.yPx),
    cursorRegion: s.cursor.region,
    cursorHoverBoxId: s.cursor.hoverBoxId,
    cursorRangeNm: cleanZero(s.cursor.rangeNm),
    cursorBearingDeg: cleanZero(s.cursor.bearingDeg),
    cursorRelBearingDeg: cleanZero(s.cursor.relBearingDeg),
    cursorLat: s.cursor.lat,
    cursorLon: s.cursor.lon,
    cursorSize: s.cursor.size,
    cursorRef: hdgValid ? s.cursor.ref : "R",
    cursor: {
      x: cleanZero(s.cursor.xPx),
      y: cleanZero(s.cursor.yPx),
      xPx: cleanZero(s.cursor.xPx),
      yPx: cleanZero(s.cursor.yPx),
      region: s.cursor.region,
      hoverBoxId: s.cursor.hoverBoxId,
      rangeNm: cleanZero(s.cursor.rangeNm),
      bearingDeg: cleanZero(s.cursor.bearingDeg),
      relBearingDeg: cleanZero(s.cursor.relBearingDeg),
      lat: s.cursor.lat,
      lon: s.cursor.lon,
      size: s.cursor.size,
      ref: hdgValid ? s.cursor.ref : "R",
    },
    guidanceContext: s.guidance.context,
    guidanceBoxId: s.guidance.boxId,
    guidanceLeftAction: s.guidance.leftAction,
    guidanceWheelAction: s.guidance.wheelAction,
    guidanceRightAction: s.guidance.rightAction,
    guidance: {
      context: s.guidance.context,
      boxId: s.guidance.boxId,
      leftAction: s.guidance.leftAction,
      wheelAction: s.guidance.wheelAction,
      rightAction: s.guidance.rightAction,
    },

    // EBL / VRM / EBL Offset / PI / Marks / Map
    ebl1Active: Boolean(s.ebl1.active),
    ebl1Deg: cleanZero(s.ebl1.deg),
    ebl1Ref: hdgValid ? s.ebl1.ref : "R",
    ebl1: buildEblProbe(s.ebl1),
    ebl2Active: Boolean(s.ebl2.active),
    ebl2Deg: cleanZero(s.ebl2.deg),
    ebl2Ref: hdgValid ? s.ebl2.ref : "R",
    ebl2: buildEblProbe(s.ebl2),
    eblOffsetActive: Boolean(s.eblOffset.active),
    eblOffsetRangeNm: cleanZero(s.eblOffset.originRangeNm),
    eblOffsetBearingDeg: cleanZero(s.eblOffset.originBearingDeg),
    eblOffsetMeasuredRangeNm: cleanZero(s.eblOffset.measuredRangeNm),
    eblOffsetMeasuredBearingDeg: cleanZero(s.eblOffset.measuredBearingDeg),
    eblOffset: {
      enabled: Boolean(s.eblOffset.active),
      active: Boolean(s.eblOffset.active),
      ref: s.eblOffset.ref,
      eblSlot: cleanZero(s.eblOffset.eblSlot),
      rangeNm: cleanZero(s.eblOffset.originRangeNm),
      bearingDeg: cleanZero(s.eblOffset.originBearingDeg),
      lat: s.eblOffset.originLat,
      lon: s.eblOffset.originLon,
      x: eblOfsXPx,
      y: eblOfsYPx,
      xPx: eblOfsXPx,
      yPx: eblOfsYPx,
      xFrac: cleanZero(s.eblOffset.originXFrac),
      yFrac: cleanZero(s.eblOffset.originYFrac),
      normR: eblOfsNormR,
      measuredRangeNm: cleanZero(s.eblOffset.measuredRangeNm),
      measuredBearingDeg: cleanZero(s.eblOffset.measuredBearingDeg),
    },
    vrm1Active: Boolean(s.vrm1.active),
    vrm1Nm: cleanZero(s.vrm1.nm),
    vrm1: {
      enabled: Boolean(s.vrm1.active),
      active: Boolean(s.vrm1.active),
      rangeNm: cleanZero(s.vrm1.nm),
      nm: cleanZero(s.vrm1.nm),
      unit: vrm1Unit,
      displayValue: cleanZero(round3(s.vrm1.nm * unitFactorFor(vrm1Unit))),
    },
    vrm2Active: Boolean(s.vrm2.active),
    vrm2Nm: cleanZero(s.vrm2.nm),
    vrm2: {
      enabled: Boolean(s.vrm2.active),
      active: Boolean(s.vrm2.active),
      rangeNm: cleanZero(s.vrm2.nm),
      nm: cleanZero(s.vrm2.nm),
      unit: vrm2Unit,
      displayValue: cleanZero(round3(s.vrm2.nm * unitFactorFor(vrm2Unit))),
    },
    piActiveSet: s.pi.activeSet,
    piLineCount: cleanZero(s.pi.lineCount),
    piBearingDeg: cleanZero(activePi.bearingDeg),
    piBearingRef: hdgValid ? activePi.bearingRef : "R",
    piIntervalNm: cleanZero(activePi.intervalNm),
    pi: {
      enabled: s.pi.activeSet !== "OFF",
      active: s.pi.activeSet !== "OFF",
      activeSet: s.pi.activeSet,
      lineCount: cleanZero(s.pi.lineCount),
      bearingDeg: cleanZero(activePi.bearingDeg),
      orientation: hdgValid ? activePi.bearingRef : "R",
      ref: hdgValid ? activePi.bearingRef : "R",
      intervalNm: cleanZero(activePi.intervalNm),
      lengthNm: cleanZero(activePi.lengthNm),
      sets: PI_SET_ORDER.map(id => {
        const ps = s.pi.sets[id];
        const ref = hdgValid ? ps.bearingRef : "R";
        return {
          id,
          enabled: Boolean(ps.enabled),
          active: s.pi.activeSet === id,
          bearingDeg: cleanZero(ps.bearingDeg),
          orientation: ref,
          ref,
          intervalNm: cleanZero(ps.intervalNm),
          lengthNm: cleanZero(ps.lengthNm),
          truncate: Boolean(ps.truncate),
        };
      }),
    },
    ownShipMark: s.ownShipMark,
    sternMark: Boolean(s.sternMark),
    originMarkMode: s.originMarkMode,
    dropMarkCount: s.marks.length,
    radarMapDisplay: Boolean(s.radarMap.displayOn),
    navLinesDisplay: Boolean(s.radarMap.navLinesOn),
    waypointsDisplay: Boolean(s.radarMap.waypointsOn),
    marks: {
      count: s.marks.length,
      items: s.marks.map(m => ({
        id: m.id,
        type: m.type,
        mode: m.mode,
        stabilization: m.mode,
        rangeNm: cleanZero(m.rangeNm),
        bearingDeg: cleanZero(m.bearingDeg),
        lat: m.lat,
        lon: m.lon,
        createdTick: cleanZero(m.createdTick),
      })),
      stabilization: s.originMarkMode,
      originMarkMode: s.originMarkMode,
      radarMapEnabled: Boolean(s.radarMap.displayOn),
      mapEnabled: Boolean(s.radarMap.displayOn),
      navLinesEnabled: Boolean(s.radarMap.navLinesOn),
      waypointsEnabled: Boolean(s.radarMap.waypointsOn),
      navLines: [],
      waypoints: [],
    },

    // ARPA (100 cap), AZ1/AZ2, REF, Target Data Slots
    arpaCount: sum.arpaCount,
    arpaManualCount,
    arpaAutoCount,
    arpaTrackingCount: sum.trackingCount,
    arpaAcquiringCount: sum.acquiringCount,
    arpaLostCount: sum.lostCount,
    arpaDangerousCount: sum.dangerousTtCount,
    arpaFullMan: sum.targetFullMan,
    arpaFullAuto: sum.targetFullAuto,
    arpaTargets: compactArpaTargets,
    vectorMode: sum.vectorMode,
    effectiveVectorMode: (s.powerState === "off" || s.powerState === "warmup")
      ? s.effectiveModes.vectorMode
      : ((s.effectiveModes.vectorMode === "TRUE" && sum.effectiveVectorMode === "TRUE") ? "TRUE" : "REL"),
    vectorTimeMin: cleanZero(sum.vectorTimeMin),
    pastPosnInterval: aa.pastPosnInterval,
    pastPosnPoints: cleanZero(aa.pastPosnPoints),
    pastPosnCount: cleanZero(aa.pastPosnPoints),
    pastPosn: {
      interval: aa.pastPosnInterval,
      points: cleanZero(aa.pastPosnPoints),
    },
    cpaAlarmOn: Boolean(aa.cpaAlarmOn),
    cpaLimitNm: cleanZero(aa.cpaLimitNm),
    tcpaLimitMin: cleanZero(aa.tcpaLimitMin),
    az1Active: Boolean(aa.az1.enabled),
    az2Active: Boolean(aa.az2.enabled),
    refTargetCount: sum.refCount,
    refTargetIds: sum.refTargetIds.slice(),
    refTargets: sum.refTargetIds.slice(),
    refValid: sum.refValid,
    targetDataSlots: sum.targetDataSlots.slice(),
    targetDataFilledCount,

    // Trial Maneuver
    trialMode: aa.trial.mode,
    trialActive: Boolean(s.trialResult && s.trialResult.active),
    trialCourseDeg: cleanZero(aa.trial.trialCourseDeg),
    trialSpeedKn: cleanZero(aa.trial.trialSpeedKn),
    trialDelayMin: cleanZero(aa.trial.delayMin),
    trialDangerousCount: s.trialResult ? cleanZero(s.trialResult.dangerousCount) : 0,
    trialAllSafe: s.trialResult ? Boolean(s.trialResult.allSafe) : true,

    // AIS (1000 cap — NEVER embed 1000-element aisTargets array in probe!) & Fusion
    aisDisplayMode: sum.aisDisplayMode,
    aisEnabled: sum.aisDisplayMode !== "OFF",
    aisFilterRangeNm: cleanZero(aa.ais.filterRangeNm),
    aisCpaAlarmOn: Boolean(aa.ais.cpaAlarmOn),
    aisFeedActive: sum.aisFeedActive,
    aisDisplayedCount: sum.aisDisplayedCount,
    aisCount: cleanZero(sum.aisDisplayedCount),
    aisActivatedCount: sum.aisActivatedCount,
    aisDangerousCount: sum.aisDangerousCount,
    aisTargetFull: sum.aisTargetFull,
    aisFullAlarm: Boolean(sum.aisTargetFull),
    noCpaTcpaWarning: sum.noCpaTcpaWarning,
    noCpaTcpaForAis: Boolean(sum.noCpaTcpaWarning),
    fusionEnabled: sum.fusionEnabled,
    fusionPriority: sum.fusionPriority,
    fusionPairCount: sum.fusionPairCount,

    // Guard 1/2, Watch, Anchor, Alarms
    guard1Mode: aa.guard1.mode,
    guard1Triggered: sum.guard1Triggered,
    guard1: {
      mode: aa.guard1.mode,
      enabled: aa.guard1.mode !== "OFF",
      triggered: Boolean(aa.guard1.triggered),
      innerNm: cleanZero(aa.guard1.innerNm),
      outerNm: cleanZero(aa.guard1.outerNm),
      startBrgDeg: cleanZero(aa.guard1.startBrgDeg),
      endBrgDeg: cleanZero(aa.guard1.endBrgDeg),
      level: cleanZero(aa.guard1.level),
    },
    guard2Mode: aa.guard2.mode,
    guard2Triggered: sum.guard2Triggered,
    guard2: {
      mode: aa.guard2.mode,
      enabled: aa.guard2.mode !== "OFF",
      triggered: Boolean(aa.guard2.triggered),
      innerNm: cleanZero(aa.guard2.innerNm),
      outerNm: cleanZero(aa.guard2.outerNm),
      startBrgDeg: cleanZero(aa.guard2.startBrgDeg),
      endBrgDeg: cleanZero(aa.guard2.endBrgDeg),
      level: cleanZero(aa.guard2.level),
    },
    watchAlarmEnabled: Boolean(aa.watchAlarm.enabled),
    watchAlarmIntervalMin: cleanZero(aa.watchAlarm.intervalMin),
    watchRemainingSec: cleanZero(sum.watchRemainingSec),
    watchExpired: sum.watchAlarmExpired,
    watchDisplayFrozen: sum.watchDisplayFrozen,
    watch: {
      enabled: Boolean(aa.watchAlarm.enabled),
      intervalMin: cleanZero(aa.watchAlarm.intervalMin),
      remainingSec: cleanZero(sum.watchRemainingSec),
      expired: Boolean(sum.watchAlarmExpired),
      frozen: Boolean(sum.watchDisplayFrozen),
      displayFrozen: Boolean(sum.watchDisplayFrozen),
    },
    anchorWatchEnabled: Boolean(aa.anchorWatch.enabled),
    anchorWatchRadiusNm: cleanZero(aa.anchorWatch.radiusNm),
    anchorWatchDragging: sum.anchorWatchDragging,
    anchorWatch: {
      enabled: Boolean(aa.anchorWatch.enabled),
      radiusNm: cleanZero(aa.anchorWatch.radiusNm),
      driftNm: cleanZero(aa.anchorWatch.driftNm),
      dragging: Boolean(sum.anchorWatchDragging),
      triggered: Boolean(sum.anchorWatchDragging),
    },
    sensorFaults: {
      heading: Boolean(s.fixtures.headingSensorFault),
      speed: Boolean(s.fixtures.speedSensorFault),
      gps: Boolean(s.fixtures.gpsSensorFault),
      ais: Boolean(s.fixtures.aisFeedFault),
    },
    hardwareFaults: {
      trigger: Boolean(s.fixtures.triggerFault),
      video: Boolean(s.fixtures.videoFault),
      azimuth: Boolean(s.fixtures.azimuthFault),
      headline: Boolean(s.fixtures.headlineFault),
      pmDegraded: Boolean(s.fixtures.pmDegraded),
    },
    activeAlarmCount: sum.activeAlarmCount,
    unackedAlarmCount: sum.unackedAlarmCount,
    buzzerActive: sum.buzzerActive,
    topAlarmId: sum.topAlarmId,
    activeAlarmIds,
    alarms: {
      queue: alarmQueue,
      buzzerActive: Boolean(sum.buzzerActive),
      activeCount: cleanZero(sum.activeAlarmCount),
      unackedCount: cleanZero(sum.unackedAlarmCount),
    },

    // PM-31, Self-Test, Menu, Target List, F-Keys, NMEA, Meta
    pm31Active: Boolean(s.pm31.active),
    pm31Degraded: Boolean(s.pm31.degraded),
    pm31ArcLevel: cleanZero(s.pm31.arcLevel),
    pm31: {
      active: Boolean(s.pm31.active),
      degraded: Boolean(s.pm31.degraded),
      arcLevel: cleanZero(s.pm31.arcLevel),
    },
    selfTestMode: s.selfTest.mode,
    selfTestStatus: s.selfTest.status,
    panelTestLastControl: s.selfTest.lastControl,
    panelTestPressCount: cleanZero(s.selfTest.pressCount),
    lcdTestPatternIndex: cleanZero(s.selfTest.lcdPatternIndex),
    selfTest: {
      active: s.selfTest.mode === "self-test",
      mode: s.selfTest.mode,
      status: s.selfTest.status,
      cpuOk: Boolean(s.selfTest.cpuOk),
      romOk: Boolean(s.selfTest.romOk),
      ramOk: Boolean(s.selfTest.ramOk),
      nmeaOk: Boolean(s.selfTest.nmeaOk),
      onTimeSec: cleanZero(s.onTimeSec),
      txTimeSec: cleanZero(s.txTimeSec),
    },
    panelTest: {
      active: s.selfTest.mode === "panel-test",
      lastControl: s.selfTest.lastControl,
      pressCount: cleanZero(s.selfTest.pressCount),
    },
    lcdTest: {
      active: s.selfTest.mode === "lcd-test",
      patternIndex: cleanZero(s.selfTest.lcdPatternIndex),
    },
    menuOpen: Boolean(s.menu.open),
    menuLevel: s.menu.level,
    menuGroupIndex: cleanZero(s.menu.groupIndex),
    menuItemIndex: cleanZero(s.menu.itemIndex),
    menuEditing: Boolean(s.menu.editing),
    menu: {
      open: Boolean(s.menu.open),
      level: s.menu.level,
      groupIndex: cleanZero(s.menu.groupIndex),
      itemIndex: cleanZero(s.menu.itemIndex),
      editing: Boolean(s.menu.editing),
      activeCategory: s.menu.open && s.menu.level === "group" ? curGroup.number : null,
      path: !s.menu.open
        ? []
        : (s.menu.level === "root" ? ["MAIN"] : ["MAIN", curGroup.id]),
    },
    targetListOpen: Boolean(s.targetListOpen),
    targetListSort: sum.targetListSort,
    targetList: {
      open: Boolean(s.targetListOpen),
      sort: sum.targetListSort,
      sortBy: sum.targetListSort,
      scroll: cleanZero(s.targetListScroll),
    },
    f1Macro: s.fKeyAssignments.f1,
    f2Macro: s.fKeyAssignments.f2,
    f3Macro: s.fKeyAssignments.f3,
    f4Macro: s.fKeyAssignments.f4,
    nmeaOutCount: nmea.length,
    nmeaOut: nmea.slice(),
    hasRaosd,
    hasRarsd,
    hasRattm,
    hasRattd,
    hasRaalr,
    visibleContactCount: cleanZero(s.lastSignalSummary?.visibleContactCount ?? 0),
    shadowedTargetCount: Array.isArray(s.lastSignalSummary?.shadowedTargetIds) ? s.lastSignalSummary.shadowedTargetIds.length : 0,
    ownshipCogDeg: cleanZero(s.ownshipSnapshot.cogDeg),
    ownshipHdgDeg: cleanZero(s.ownshipSnapshot.hdgDeg),
    ownshipSogKn: cleanZero(s.ownshipSnapshot.sogKn),
    ownshipDepthM: s.ownshipSnapshot.depthM,
    statusCue: s.statusCue,
    language: s.language,
    fixtures: { ...s.fixtures },
    simTick: cleanZero(s.simTick),
    uiTickMs: cleanZero(s.uiTickMs),
  };
}
