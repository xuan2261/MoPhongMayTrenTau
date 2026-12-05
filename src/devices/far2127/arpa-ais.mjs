import {
  computeTargetEncounter,
  formatNmeaSentence,
  nmeaChecksum,
} from "../../core/maritime-world.mjs";
import {
  FAR2127_RADAR_SPECS,
  FAR2127_UNIT_CONVERSIONS,
  FAR2127_VECTOR_TIME_PRESETS,
  FAR2127_PAST_POSN_INTERVALS,
  FAR2127_TARGET_LIST_SORT_KEYS,
  FAR2127_SPEED_SOURCES,
  getFar2127StabilizationMode,
  getFar2127PicturePreset,
  deepFreeze,
} from "./spec.mjs";
import { generateFar2127StressTargets } from "./scenarios.mjs";

/* ========================================================================== *
 * 1. Physical Constants, Frozen Tables & Canonical Helpers
 * ========================================================================== */

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const METERS_PER_NM = 1852;
const EPS_VEL_SQ = 1e-9;
const EPS_V_PERP = 1e-6;
const EPS_COLLINEAR = 1e-4;
const MAX_BCR_ABS_NM = 999.9;
const MAX_BCT_ABS_MIN = 999.9;
const RESERVED_KEYS = deepFreeze(["__proto__", "constructor", "prototype"]);

export const FAR2127_ALARM_PRIORITIES = deepFreeze({
  COLLISION: 1,
  GUARD: 2,
  LOST: 3,
  TARGET_FULL: 4,
  SENSOR: 5,
  ANCHOR: 6,
  WATCH: 7,
});

export const FAR2127_GUARD_LEVEL_THRESHOLDS = deepFreeze({
  1: { minPeakLevel: 24, minRcsSqm: 5 },
  2: { minPeakLevel: 64, minRcsSqm: 30 },
  3: { minPeakLevel: 112, minRcsSqm: 150 },
  4: { minPeakLevel: 168, minRcsSqm: 600 },
});

export const FAR2127_WATCH_INTERVALS_MIN = deepFreeze([0, 6, 10, 12, 15, 20]);

function createNullProtoMap(entries) {
  const out = Object.create(null);
  const keys = Object.keys(entries);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    out[k] = entries[k];
  }
  return deepFreeze(out);
}

const PAST_POSN_INTERVAL_SECONDS = createNullProtoMap({
  OFF: 0,
  "30s": 30,
  "1m": 60,
  "2m": 120,
  "3m": 180,
  "6m": 360,
});

const ALARM_CATALOG = createNullProtoMap({
  cpaDanger: { id: "cpaDanger", category: "COLLISION", priority: 1, alrId: "001", text: "CPA TCPA COLLISION RISK" },
  aisCpaDanger: { id: "aisCpaDanger", category: "COLLISION", priority: 1, alrId: "002", text: "AIS CPA TCPA ALARM" },
  guard1In: { id: "guard1In", category: "GUARD", priority: 2, alrId: "011", text: "GUARD 1 INTRUSION IN" },
  guard1Out: { id: "guard1Out", category: "GUARD", priority: 2, alrId: "012", text: "GUARD 1 DEPARTURE OUT" },
  guard2In: { id: "guard2In", category: "GUARD", priority: 2, alrId: "013", text: "GUARD 2 INTRUSION IN" },
  guard2Out: { id: "guard2Out", category: "GUARD", priority: 2, alrId: "014", text: "GUARD 2 DEPARTURE OUT" },
  ttLost: { id: "ttLost", category: "LOST", priority: 3, alrId: "021", text: "LOST TARGET" },
  ttFullMan: { id: "ttFullMan", category: "TARGET_FULL", priority: 4, alrId: "031", text: "TARGET FULL MAN" },
  ttFullAuto: { id: "ttFullAuto", category: "TARGET_FULL", priority: 4, alrId: "032", text: "TARGET FULL AUTO" },
  aisFull: { id: "aisFull", category: "TARGET_FULL", priority: 4, alrId: "033", text: "AIS CAPACITY FULL" },
  hdgFault: { id: "hdgFault", category: "SENSOR", priority: 5, alrId: "041", text: "HDG SENSOR FAULT" },
  spdFault: { id: "spdFault", category: "SENSOR", priority: 5, alrId: "042", text: "SPEED SENSOR FAULT" },
  gpsFault: { id: "gpsFault", category: "SENSOR", priority: 5, alrId: "043", text: "GPS POSN FAULT" },
  aisFault: { id: "aisFault", category: "SENSOR", priority: 5, alrId: "044", text: "AIS FEED FAULT" },
  triggerFault: { id: "triggerFault", category: "SENSOR", priority: 5, alrId: "045", text: "TX TRIGGER FAULT" },
  videoFault: { id: "videoFault", category: "SENSOR", priority: 5, alrId: "046", text: "RADAR VIDEO FAULT" },
  azimuthFault: { id: "azimuthFault", category: "SENSOR", priority: 5, alrId: "047", text: "AZIMUTH ENCODER FAULT" },
  headlineFault: { id: "headlineFault", category: "SENSOR", priority: 5, alrId: "048", text: "HEADLINE SYNC FAULT" },
  pmDegraded: { id: "pmDegraded", category: "SENSOR", priority: 5, alrId: "049", text: "PM-31 TX RX DEGRADED" },
  anchorWatch: { id: "anchorWatch", category: "ANCHOR", priority: 6, alrId: "061", text: "ANCHOR WATCH DRAG" },
  watchFreeze: { id: "watchFreeze", category: "WATCH", priority: 7, alrId: "071", text: "WATCH ALARM 0 00 FROZEN" },
});

const SPEED_SOURCE_NMEA_CODE = createNullProtoMap({
  LOG: "W",
  BT: "B",
  GPS: "P",
  REF: "R",
  MAN: "M",
});

const AIS_ALLOWED_CLASSES = deepFreeze(["A", "B", "ATON", "SART"]);

function cleanZero(v) {
  return v === 0 ? 0 : v;
}

function finiteNum(value, fallback = null) {
  return typeof value === "number" && Number.isFinite(value) ? cleanZero(value) : fallback;
}

function clamp(v, lo, hi) {
  const n = finiteNum(v, lo);
  if (n <= lo) return cleanZero(lo);
  if (n >= hi) return cleanZero(hi);
  return cleanZero(n);
}

const MAX_FINITE_ROUND = 1e12;
const MAX_PHYS_SPEED_KN = 1e6;
const MAX_PHYS_DIM_M = 1e6;
const MAX_PHYS_RCS_SQM = 1e9;
const MAX_PHYS_RANGE_NM = 1e6;

function truncInt(value, fallback = 0) {
  return cleanZero(Math.trunc(finiteNum(value, fallback)));
}

function roundInt(value, fallback = 0) {
  return cleanZero(Math.round(finiteNum(value, fallback)));
}

function clampFiniteRound(v) {
  if (typeof v !== "number" || Number.isNaN(v)) return 0;
  if (v >= MAX_FINITE_ROUND) return MAX_FINITE_ROUND;
  if (v <= -MAX_FINITE_ROUND) return -MAX_FINITE_ROUND;
  return cleanZero(v);
}

function round2(v) {
  const c = clampFiniteRound(v);
  return cleanZero(Math.round(c * 1e2) / 1e2);
}

function round3(v) {
  const c = clampFiniteRound(v);
  return cleanZero(Math.round(c * 1e3) / 1e3);
}

function round4(v) {
  const c = clampFiniteRound(v);
  return cleanZero(Math.round(c * 1e4) / 1e4);
}

function round6(v) {
  const c = clampFiniteRound(v);
  return cleanZero(Math.round(c * 1e6) / 1e6);
}

function normalizeDeg360(deg) {
  const n = finiteNum(deg, 0);
  const m = n % 360;
  const r = m < 0 ? m + 360 : m;
  return cleanZero(r >= 360 ? 0 : r);
}

function roundDeg360_3(deg) {
  const r = round3(normalizeDeg360(deg));
  return r >= 360 ? 0 : cleanZero(r);
}

function isCanonicalFullCircleRange(startRaw, endRaw, tol = 0.0005) {
  return (
    startRaw >= -1e-9 &&
    startRaw <= 360 + 1e-9 &&
    endRaw >= -1e-9 &&
    endRaw <= 360 + 1e-9 &&
    (endRaw - startRaw) >= 360 - tol
  );
}

function normalizeSectorArc(startRaw, endRaw, explicitFull) {
  const canonicalFull = isCanonicalFullCircleRange(startRaw, endRaw, 0.0005);
  const wrapSpan = Math.abs(endRaw - startRaw) > 1e-9 ? normalizeDeg360(endRaw - startRaw) : 0;
  const sameMod360 = Math.abs(normalizeDeg360(startRaw) - normalizeDeg360(endRaw)) <= 1e-9;
  const isNearFull = canonicalFull || wrapSpan >= 360 - 0.0005;
  if (explicitFull === true || (explicitFull !== false && (isNearFull || sameMod360))) {
    return { startBrgDeg: 0, endBrgDeg: 360, fullCircle: true };
  }
  const startBrgDeg = roundDeg360_3(startRaw);
  let endBrgDeg = roundDeg360_3(endRaw);
  if (startBrgDeg === endBrgDeg && (isNearFull || wrapSpan > 180)) {
    endBrgDeg = roundDeg360_3(startBrgDeg - 0.001);
  }
  return { startBrgDeg, endBrgDeg, fullCircle: false };
}

function normalizeSignedDeg180(deg) {
  const n = normalizeDeg360(deg + 180) - 180;
  return cleanZero(n);
}

function wrapLon180(lon) {
  const n = finiteNum(lon, 0);
  if (n >= -180 && n <= 180) return cleanZero(n);
  return cleanZero(((((n + 180) % 360) + 360) % 360) - 180);
}

function isPlainRecord(obj) {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return false;
  const proto = Object.getPrototypeOf(obj);
  return proto === Object.prototype || proto === null;
}

function ownProp(obj, key) {
  if (obj === null || typeof obj !== "object") return undefined;
  if (key === "__proto__" || key === "constructor" || key === "prototype") return undefined;
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function safeString(value, fallback = "") {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(cleanZero(value));
  if (typeof value === "boolean") return value ? "true" : "false";
  return fallback;
}

function parseBoolOrOnOff(value, fallback) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const up = value.trim().toUpperCase();
    if (up === "ON" || up === "TRUE" || up === "1") return true;
    if (up === "OFF" || up === "FALSE" || up === "0") return false;
  }
  return fallback;
}

function parseVectorTimeMin(value, fallback = 6) {
  if (typeof value === "string") {
    const t = value.trim().toUpperCase();
    if (t === "OFF" || t === "0") return 0;
    if (t === "30S" || t === "0.5" || t === "0.5M") return 0.5;
    const stripped = t.endsWith("M") ? t.slice(0, -1) : t;
    const parsed = Number(stripped);
    if (Number.isFinite(parsed)) value = parsed;
    else return fallback;
  }
  const n = finiteNum(value, null);
  if (n === null) return fallback;
  if (n <= 0) return 0;
  if (Math.abs(n - 0.5) < 1e-6) return 0.5;
  return clamp(roundInt(n), 1, 60);
}

const PAST_POSN_SECONDS_TO_LABEL = createNullProtoMap({
  0: "OFF",
  30: "30s",
  60: "1m",
  120: "2m",
  180: "3m",
  360: "6m",
});

function parsePastPosnInterval(value, fallback = "OFF") {
  if (typeof value === "number" && Number.isFinite(value)) {
    const key = String(Math.round(value));
    if (Object.hasOwn(PAST_POSN_SECONDS_TO_LABEL, key)) {
      return PAST_POSN_SECONDS_TO_LABEL[key];
    }
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (FAR2127_PAST_POSN_INTERVALS.includes(trimmed)) return trimmed;
    const up = trimmed.toUpperCase();
    if (up === "OFF") return "OFF";
    const lower = trimmed.toLowerCase();
    if (FAR2127_PAST_POSN_INTERVALS.includes(lower)) return lower;
    if (Object.hasOwn(PAST_POSN_SECONDS_TO_LABEL, trimmed)) {
      return PAST_POSN_SECONDS_TO_LABEL[trimmed];
    }
  }
  return fallback;
}

function parsePastPosnPoints(value, fallback = 5) {
  if (value === 10 || value === "10") return 10;
  if (value === 5 || value === "5") return 5;
  return fallback;
}

function refSpeedFromSolution(sol) {
  if (sol && typeof sol === "object" && ownProp(sol, "valid") === true) {
    const sog = finiteNum(ownProp(sol, "sogKn"), null);
    if (sog !== null) return cleanZero(sog);
  }
  return null;
}

function parseValidAisClass(raw) {
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toUpperCase();
  return (norm === "A" || norm === "B" || norm === "ATON" || norm === "SART") ? norm : null;
}

function parseAisClassFilterValue(rawVal) {
  if (Array.isArray(rawVal)) {
    const cls = [];
    for (let i = 0; i < rawVal.length; i++) {
      const c = safeString(rawVal[i], "").trim().toUpperCase();
      const mapped = c === "CLASS_A" ? "A" : (c === "CLASS_B" ? "B" : c);
      if (AIS_ALLOWED_CLASSES.includes(mapped) && !cls.includes(mapped)) cls.push(mapped);
    }
    return cls;
  }
  if (typeof rawVal === "string") {
    const up = rawVal.trim().toUpperCase();
    if (up === "ALL") return ["A", "B", "ATON", "SART"];
    if (up === "CLASS_A" || up === "A") return ["A"];
    if (up === "CLASS_B" || up === "B") return ["B"];
    if (up === "ATON") return ["ATON"];
    if (up === "SART") return ["SART"];
  }
  return null;
}

function normalizeMmsiList(rawList) {
  const out = [];
  const seen = Object.create(null);
  if (Array.isArray(rawList)) {
    for (let i = 0; i < rawList.length; i++) {
      const s = safeString(rawList[i], "").trim();
      if (s && !seen[s]) {
        seen[s] = true;
        out.push(s);
      }
    }
  } else if (typeof rawList === "string") {
    const s = rawList.trim();
    if (s) out.push(s);
  }
  return out;
}

function parseGuardLevel(value, fallback = 2) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return clamp(roundInt(value), 1, 4);
  }
  if (typeof value === "string") {
    const t = value.trim();
    if (t === "1" || t === "2" || t === "3" || t === "4") return Number(t);
  }
  return fallback;
}

function parseWatchIntervalMin(value, fallback = 0) {
  if (typeof value === "number" && Number.isFinite(value)) {
    const rounded = roundInt(value);
    if (FAR2127_WATCH_INTERVALS_MIN.includes(rounded)) return rounded;
    return fallback;
  }
  if (typeof value === "string") {
    const t = value.trim().toLowerCase();
    if (t === "off" || t === "0" || t === "0m") return 0;
    const stripped = t.endsWith("m") ? t.slice(0, -1) : t;
    const n = Number(stripped);
    if (Number.isInteger(n) && FAR2127_WATCH_INTERVALS_MIN.includes(n)) return cleanZero(n);
  }
  return fallback;
}

function parseSpeedSource(value, fallback = "LOG") {
  if (typeof value === "string") {
    const up = value.trim().toUpperCase();
    if (FAR2127_SPEED_SOURCES.includes(up)) return up;
  }
  return fallback;
}

function parseAisDisplayMode(value, fallback = "ALL") {
  if (typeof value === "string") {
    const up = value.trim().toUpperCase();
    if (up === "OFF" || up === "ALL" || up === "FILT" || up === "ACT_ONLY") return up;
  }
  return fallback;
}

function parseGuardMode(value, fallback = "OFF") {
  if (typeof value === "string") {
    const up = value.trim().toUpperCase();
    if (up === "OFF" || up === "IN" || up === "OUT") return up;
  }
  return fallback;
}

function parseTrialMode(value, fallback = "OFF") {
  if (typeof value === "string") {
    const up = value.trim().toUpperCase();
    if (up === "OFF" || up === "STATIC" || up === "DYNAMIC") return up;
  }
  return fallback;
}

function parseFusionPriority(value, fallback = "TT") {
  if (typeof value === "string") {
    const up = value.trim().toUpperCase();
    if (up === "TT" || up === "AIS") return up;
  }
  return fallback;
}

function parseTargetListSort(value, fallback = "CPA") {
  if (typeof value === "string") {
    const up = value.trim().toUpperCase();
    if (FAR2127_TARGET_LIST_SORT_KEYS.includes(up)) return up;
  }
  return fallback;
}

function formatTargetId(num) {
  return `T${String(num).padStart(2, "0")}`;
}

function parseTargetNumberFromId(rawId) {
  if (typeof rawId === "number" && Number.isInteger(rawId) && rawId >= 1 && rawId <= FAR2127_RADAR_SPECS.maxArpaTargets) {
    return rawId;
  }
  if (typeof rawId === "string") {
    const up = rawId.trim().toUpperCase();
    if (up.startsWith("T")) {
      const rest = up.slice(1);
      if (/^\d{1,3}$/.test(rest)) {
        const n = Number(rest);
        if (n >= 1 && n <= FAR2127_RADAR_SPECS.maxArpaTargets) return n;
      }
    }
  }
  return null;
}

function canonicalizeContactKey(rawId) {
  const s = safeString(rawId, "").trim();
  if (!s) return { raw: "", contactId: "", mmsi: "" };
  if (s.startsWith("tgt-")) {
    return { raw: s, contactId: s, mmsi: s.slice(4) };
  }
  return { raw: s, contactId: `tgt-${s}`, mmsi: s };
}

function compareAscii(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function tangentPlaneOffsetNm(originLat, originLon, targetLat, targetLon) {
  const meanLatRad = ((originLat + targetLat) * 0.5) * DEG_TO_RAD;
  const cosLat = Math.max(0.1, Math.cos(meanLatRad));
  const dyNm = (targetLat - originLat) * 60;
  const dxNm = wrapLon180(targetLon - originLon) * 60 * cosLat;
  const rangeNm = Math.hypot(dxNm, dyNm);
  const bearingDeg = rangeNm < 1e-9
    ? 0
    : normalizeDeg360(Math.atan2(dxNm, dyNm) * RAD_TO_DEG);
  return {
    dxNm: cleanZero(dxNm),
    dyNm: cleanZero(dyNm),
    rangeNm: cleanZero(rangeNm),
    bearingDeg: cleanZero(bearingDeg),
    cosLat,
  };
}

function sanitizeOwnship(raw) {
  if (!raw || typeof raw !== "object") return null;
  const lat = finiteNum(ownProp(raw, "lat"), null);
  const lon = finiteNum(ownProp(raw, "lon"), null);
  if (lat === null || lon === null) return null;
  const hdgRaw = finiteNum(ownProp(raw, "hdgDeg"), null);
  const cogRaw = finiteNum(ownProp(raw, "cogDeg"), hdgRaw);
  const sogRaw = finiteNum(ownProp(raw, "sogKn"), 0);
  const stwRaw = finiteNum(ownProp(raw, "stwKn"), sogRaw);
  const rotRaw = finiteNum(ownProp(raw, "rotDegPerMin"), 0);
  return {
    lat: round6(clamp(lat, -85, 85)),
    lon: round6(wrapLon180(lon)),
    hdgDeg: hdgRaw !== null ? roundDeg360_3(hdgRaw) : null,
    cogDeg: cogRaw !== null ? roundDeg360_3(cogRaw) : 0,
    sogKn: round3(clamp(sogRaw, 0, MAX_PHYS_SPEED_KN)),
    stwKn: round3(clamp(stwRaw, 0, MAX_PHYS_SPEED_KN)),
    rotDegPerMin: round3(clamp(rotRaw, -MAX_PHYS_SPEED_KN, MAX_PHYS_SPEED_KN)),
  };
}

function safeComputeEncounter(ownship, target) {
  const safeOwn = {
    lat: clamp(finiteNum(ownship.lat, 0), -85, 85),
    lon: wrapLon180(finiteNum(ownship.lon, 0)),
    hdgDeg: normalizeDeg360(finiteNum(ownship.hdgDeg, finiteNum(ownship.cogDeg, 0))),
    cogDeg: normalizeDeg360(finiteNum(ownship.cogDeg, finiteNum(ownship.hdgDeg, 0))),
    sogKn: clamp(finiteNum(ownship.sogKn, 0), 0, MAX_PHYS_SPEED_KN),
  };
  const safeTgt = {
    lat: clamp(finiteNum(target.lat, 0), -85, 85),
    lon: wrapLon180(finiteNum(target.lon, 0)),
    cogDeg: normalizeDeg360(finiteNum(target.cogDeg, 0)),
    sogKn: clamp(finiteNum(target.sogKn, 0), 0, MAX_PHYS_SPEED_KN),
  };
  const enc = computeTargetEncounter(safeOwn, safeTgt);
  const brg = finiteNum(enc.bearingDeg, 0);
  return {
    rangeNm: Math.max(0, finiteNum(enc.rangeNm, 0)),
    bearingDeg: brg >= 360 ? 0 : normalizeDeg360(brg),
    relBearingDeg: cleanZero(finiteNum(enc.relBearingDeg, 0)),
    relSpeedKn: Math.max(0, finiteNum(enc.relSpeedKn, 0)),
    cpaNm: Math.max(0, finiteNum(enc.cpaNm, 0)),
    tcpaMin: cleanZero(finiteNum(enc.tcpaMin, 0)),
  };
}

function makeVectorObj(mode, timeMin, visible, startDxNm, startDyNm, vxKn, vyKn) {
  const tHr = visible && timeMin > 0 ? timeMin / 60 : 0;
  const dX = visible ? vxKn * tHr : 0;
  const dY = visible ? vyKn * tHr : 0;
  const speedSq = vxKn * vxKn + vyKn * vyKn;
  const speedKn = visible ? round3(Math.sqrt(speedSq)) : 0;
  const courseDeg = visible && speedSq > 1e-12
    ? roundDeg360_3(Math.atan2(vxKn, vyKn) * RAD_TO_DEG)
    : 0;
  return {
    mode,
    timeMin: cleanZero(timeMin),
    visible: Boolean(visible),
    startDxNm: round4(startDxNm),
    startDyNm: round4(startDyNm),
    endDxNm: round4(startDxNm + dX),
    endDyNm: round4(startDyNm + dY),
    dxNm: round4(dX),
    dyNm: round4(dY),
    lengthNm: round4(Math.hypot(dX, dY)),
    courseDeg,
    speedKn,
  };
}

/* ========================================================================== *
 * 2. Exported Geometric Helpers (Sectors, Bow Crossing, REF Stabilization)
 * ========================================================================== */

export function isFar2127BearingInSector(bearingDeg, startBrgDeg, endBrgDeg, fullCircle = undefined) {
  const bVal = finiteNum(bearingDeg, null);
  if (bVal === null) return false;
  if (fullCircle === true) return true;
  const rawStart = finiteNum(startBrgDeg, 0);
  const rawEnd = finiteNum(endBrgDeg, 360);
  if (isCanonicalFullCircleRange(rawStart, rawEnd, 1e-9)) return true;
  const b = normalizeDeg360(bVal);
  const s = normalizeDeg360(rawStart);
  const e = normalizeDeg360(rawEnd);
  if (Math.abs(s - e) <= 1e-9) {
    if (fullCircle === false) {
      return Math.abs(normalizeSignedDeg180(b - s)) <= 1e-9;
    }
    return true;
  }
  if (s < e) {
    return b >= s - 1e-9 && b <= e + 1e-9;
  }
  return b >= s - 1e-9 || b <= e + 1e-9;
}

export function isPointInFar2127Sector(rangeNm, bearingDeg, zone) {
  if (!zone || typeof zone !== "object") return false;
  const r = finiteNum(rangeNm, null);
  const b = finiteNum(bearingDeg, null);
  if (r === null || b === null || r < 0) return false;
  const rawIn = finiteNum(ownProp(zone, "innerNm"), 0);
  const rawOut = finiteNum(ownProp(zone, "outerNm"), 0);
  const inner = Math.max(0, Math.min(rawIn, rawOut));
  const outer = Math.max(rawIn, rawOut);
  if (outer <= inner) return false;
  if (r < inner - 1e-9 || r > outer + 1e-9) return false;
  const rawFull = ownProp(zone, "fullCircle");
  return isFar2127BearingInSector(
    b,
    ownProp(zone, "startBrgDeg"),
    ownProp(zone, "endBrgDeg"),
    typeof rawFull === "boolean" ? rawFull : undefined
  );
}

export function computeFar2127BowCrossing(ownship, target, options = {}) {
  const opts = isPlainRecord(options) ? options : {};
  if (ownProp(opts, "headingValid") === false || ownProp(opts, "headlineFault") === true) {
    return { bcrNm: null, bctMin: null };
  }
  if (!ownship || typeof ownship !== "object" || !target || typeof target !== "object") {
    return { bcrNm: null, bctMin: null };
  }
  const ownHdg = finiteNum(ownProp(ownship, "hdgDeg"), null);
  if (ownHdg === null) {
    return { bcrNm: null, bctMin: null };
  }

  let dxNm = finiteNum(ownProp(target, "dxNm"), null);
  let dyNm = finiteNum(ownProp(target, "dyNm"), null);
  if (dxNm === null || dyNm === null) {
    const oLat = finiteNum(ownProp(ownship, "lat"), null);
    const oLon = finiteNum(ownProp(ownship, "lon"), null);
    const tLat = finiteNum(ownProp(target, "lat"), null);
    const tLon = finiteNum(ownProp(target, "lon"), null);
    if (oLat !== null && oLon !== null && tLat !== null && tLon !== null) {
      const off = tangentPlaneOffsetNm(oLat, oLon, tLat, tLon);
      dxNm = off.dxNm;
      dyNm = off.dyNm;
    } else {
      const rngRaw = finiteNum(ownProp(target, "rangeNm"), null);
      const brg = finiteNum(ownProp(target, "bearingDeg"), null);
      if (rngRaw === null || rngRaw < 0 || brg === null) return { bcrNm: null, bctMin: null };
      const rng = clamp(rngRaw, 0, MAX_PHYS_RANGE_NM);
      const rad = normalizeDeg360(brg) * DEG_TO_RAD;
      dxNm = rng * Math.sin(rad);
      dyNm = rng * Math.cos(rad);
    }
  }
  dxNm = clamp(dxNm, -MAX_PHYS_RANGE_NM, MAX_PHYS_RANGE_NM);
  dyNm = clamp(dyNm, -MAX_PHYS_RANGE_NM, MAX_PHYS_RANGE_NM);

  let rvx = finiteNum(ownProp(opts, "rvxKn"), finiteNum(ownProp(target, "rvxKn"), null));
  let rvy = finiteNum(ownProp(opts, "rvyKn"), finiteNum(ownProp(target, "rvyKn"), null));
  if (rvx === null || rvy === null) {
    const ownCog = finiteNum(ownProp(ownship, "cogDeg"), ownHdg);
    const ownSog = clamp(finiteNum(ownProp(ownship, "sogKn"), 0), 0, MAX_PHYS_SPEED_KN);
    const tgtCog = finiteNum(ownProp(target, "cogDeg"), null);
    const tgtSogRaw = finiteNum(ownProp(target, "sogKn"), null);
    if (tgtCog === null || tgtSogRaw === null) {
      return { bcrNm: null, bctMin: null };
    }
    const tgtSog = clamp(tgtSogRaw, 0, MAX_PHYS_SPEED_KN);
    const ownRad = normalizeDeg360(ownCog) * DEG_TO_RAD;
    const tgtRad = normalizeDeg360(tgtCog) * DEG_TO_RAD;
    const ovx = ownSog * Math.sin(ownRad);
    const ovy = ownSog * Math.cos(ownRad);
    const tvx = tgtSog * Math.sin(tgtRad);
    const tvy = tgtSog * Math.cos(tgtRad);
    rvx = tvx - ovx;
    rvy = tvy - ovy;
  } else {
    rvx = clamp(rvx, -MAX_PHYS_SPEED_KN, MAX_PHYS_SPEED_KN);
    rvy = clamp(rvy, -MAX_PHYS_SPEED_KN, MAX_PHYS_SPEED_KN);
  }

  const hRad = normalizeDeg360(ownHdg) * DEG_TO_RAD;
  return computeBowCrossingPrecomputed(dxNm, dyNm, rvx, rvy, Math.sin(hRad), Math.cos(hRad));
}

function computeBowCrossingPrecomputed(dxNm, dyNm, rvx, rvy, sinH, cosH) {
  const yAlong0 = dxNm * sinH + dyNm * cosH;
  const xPerp0 = dxNm * cosH - dyNm * sinH;
  const vAlong = rvx * sinH + rvy * cosH;
  const vPerp = rvx * cosH - rvy * sinH;

  if (Math.abs(vPerp) <= EPS_V_PERP) {
    if (Math.abs(xPerp0) <= EPS_COLLINEAR) {
      if (Math.abs(yAlong0) <= EPS_COLLINEAR) {
        return { bcrNm: 0, bctMin: 0 };
      }
      if (Math.abs(vAlong) > EPS_V_PERP) {
        const bctMin = (-yAlong0 / vAlong) * 60;
        if (Number.isFinite(bctMin) && Math.abs(bctMin) <= MAX_BCT_ABS_MIN) {
          return { bcrNm: 0, bctMin: round3(bctMin) };
        }
      }
    }
    return { bcrNm: null, bctMin: null };
  }

  const tBctHr = -xPerp0 / vPerp;
  const bctMin = tBctHr * 60;
  const bcrNm = yAlong0 + vAlong * tBctHr;
  if (
    !Number.isFinite(bcrNm) ||
    !Number.isFinite(bctMin) ||
    Math.abs(bcrNm) > MAX_BCR_ABS_NM ||
    Math.abs(bctMin) > MAX_BCT_ABS_MIN
  ) {
    return { bcrNm: null, bctMin: null };
  }
  return {
    bcrNm: round3(bcrNm),
    bctMin: round3(bctMin),
  };
}

export function computeFar2127RefSpeedVector(arpaTargets, ownship = null, options = {}) {
  const opts = isPlainRecord(options) ? options : {};
  const hdgValid = ownProp(opts, "hdgValid") !== false;
  const list = Array.isArray(arpaTargets) ? arpaTargets : [];
  const safeOwn = sanitizeOwnship(ownship);
  const hasOwnTrueVel = safeOwn !== null && Number.isFinite(safeOwn.sogKn) && Number.isFinite(safeOwn.cogDeg);
  const ownTrueVx = hasOwnTrueVel ? safeOwn.sogKn * Math.sin(safeOwn.cogDeg * DEG_TO_RAD) : 0;
  const ownTrueVy = hasOwnTrueVel ? safeOwn.sogKn * Math.cos(safeOwn.cogDeg * DEG_TO_RAD) : 0;

  let sumRvx = 0;
  let sumRvy = 0;
  const refTargetIds = [];
  const movingRefIds = [];

  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    if (!t || typeof t !== "object") continue;
    if (ownProp(t, "referenceTarget") !== true) continue;
    if (ownProp(t, "status") === "lost") continue;
    if (refTargetIds.length >= FAR2127_RADAR_SPECS.maxRefTargets) break;

    let rvx = finiteNum(ownProp(t, "rvxKn"), null);
    let rvy = finiteNum(ownProp(t, "rvyKn"), null);
    if (rvx === null || rvy === null) {
      const relSpdRaw = finiteNum(ownProp(t, "relSpeedKn"), null);
      const relCse = finiteNum(ownProp(t, "relCourseDeg"), null);
      if (relSpdRaw !== null && relCse !== null) {
        const relSpd = clamp(relSpdRaw, 0, MAX_PHYS_SPEED_KN);
        const rad = normalizeDeg360(relCse) * DEG_TO_RAD;
        rvx = relSpd * Math.sin(rad);
        rvy = relSpd * Math.cos(rad);
      } else if (hasOwnTrueVel) {
        const tSogRaw = finiteNum(ownProp(t, "trueSogKn"), finiteNum(ownProp(t, "sogKn"), null));
        const tCog = finiteNum(ownProp(t, "trueCogDeg"), finiteNum(ownProp(t, "cogDeg"), null));
        if (tSogRaw !== null && tCog !== null) {
          const tSog = clamp(tSogRaw, 0, MAX_PHYS_SPEED_KN);
          const rad = normalizeDeg360(tCog) * DEG_TO_RAD;
          rvx = tSog * Math.sin(rad) - ownTrueVx;
          rvy = tSog * Math.cos(rad) - ownTrueVy;
        }
      }
    } else {
      rvx = clamp(rvx, -MAX_PHYS_SPEED_KN, MAX_PHYS_SPEED_KN);
      rvy = clamp(rvy, -MAX_PHYS_SPEED_KN, MAX_PHYS_SPEED_KN);
    }
    if (rvx === null || rvy === null) continue;

    const id = safeString(ownProp(t, "targetId"), "");
    refTargetIds.push(id);
    sumRvx += rvx;
    sumRvy += rvy;

    const storedTrueSogRaw = finiteNum(ownProp(t, "trueSogKn"), null);
    const estTrueSog = storedTrueSogRaw !== null
      ? clamp(storedTrueSogRaw, 0, MAX_PHYS_SPEED_KN)
      : (hasOwnTrueVel ? Math.hypot(rvx + ownTrueVx, rvy + ownTrueVy) : 0);
    if (estTrueSog > 0.5) {
      movingRefIds.push(id);
    }
  }

  const k = refTargetIds.length;
  if (k === 0 || !hdgValid) {
    return {
      valid: false,
      active: false,
      count: k,
      refCount: k,
      refTargetIds,
      ownVxKn: 0,
      ownVyKn: 0,
      sogKn: 0,
      cogDeg: 0,
      movingDistortion: false,
      distortionKn: 0,
      movingRefIds: [],
    };
  }

  const ownVxKn = -(sumRvx / k);
  const ownVyKn = -(sumRvy / k);
  const speedSq = ownVxKn * ownVxKn + ownVyKn * ownVyKn;
  const sogKn = round3(Math.sqrt(speedSq));
  const cogDeg = speedSq > 1e-12
    ? roundDeg360_3(Math.atan2(ownVxKn, ownVyKn) * RAD_TO_DEG)
    : 0;
  const distortionKn = hasOwnTrueVel
    ? round3(Math.hypot(ownVxKn - ownTrueVx, ownVyKn - ownTrueVy))
    : 0;
  const movingDistortion = distortionKn > 0.05 || movingRefIds.length > 0;

  return {
    valid: true,
    active: true,
    count: k,
    refCount: k,
    refTargetIds,
    ownVxKn: round4(ownVxKn),
    ownVyKn: round4(ownVyKn),
    sogKn,
    cogDeg,
    movingDistortion,
    distortionKn,
    movingRefIds,
  };
}

/* ========================================================================== *
 * 3. Canonical State Initialization & Normalization
 * ========================================================================== */

function createEmptyRefSolution() {
  return {
    valid: false,
    active: false,
    count: 0,
    refCount: 0,
    refTargetIds: [],
    ownVxKn: 0,
    ownVyKn: 0,
    sogKn: 0,
    cogDeg: 0,
    movingDistortion: false,
    distortionKn: 0,
    movingRefIds: [],
  };
}

function createEmptyAlarmsState() {
  return {
    queue: [],
    activeCount: 0,
    unackedCount: 0,
    buzzerActive: false,
    topAlarm: null,
    topUnackedAlarm: null,
    ackedSignatures: {},
  };
}

export function initialFar2127ArpaAisState() {
  return {
    lastSimTick: 0,
    lastOwnship: null,
    vectorMode: "REL",
    effectiveVectorMode: "REL",
    vectorTimeMin: 6,
    pastPosnInterval: "OFF",
    pastPosnPoints: 5,
    pastPosnMode: "REL",
    cpaAlarmOn: true,
    cpaLimitNm: 2.0,
    tcpaLimitMin: 12,
    speedSource: "LOG",
    manualSpeedKn: 0,
    setDeg: 0,
    driftKn: 0,
    stabilizationMode: "SEA STAB",
    ownSpeedValid: true,
    hdgValid: true,
    ownshipVector: makeVectorObj("REL", 6, false, 0, 0, 0, 0),
    arpaTargets: [],
    refTargetIds: [],
    refTargets: [],
    refSpeedKn: null,
    refSolution: createEmptyRefSolution(),
    targetFullMan: false,
    targetFullAuto: false,
    capacityStatus: null,
    lastCapacityCue: null,
    targetDataSlots: [null, null, null],
    az1: {
      id: "AZ1",
      enabled: false,
      innerNm: 3.0,
      outerNm: 6.0,
      startBrgDeg: 315,
      endBrgDeg: 45,
      bearingRef: "R",
      fullCircle: false,
    },
    az2: {
      id: "AZ2",
      enabled: false,
      innerNm: 6.0,
      outerNm: 12.0,
      startBrgDeg: 0,
      endBrgDeg: 360,
      bearingRef: "R",
      fullCircle: true,
    },
    guard1: {
      id: "GUARD1",
      mode: "OFF",
      innerNm: 1.5,
      outerNm: 3.0,
      startBrgDeg: 315,
      endBrgDeg: 45,
      bearingRef: "R",
      fullCircle: false,
      level: 2,
      armed: false,
      triggered: false,
      insideIds: [],
      prevInsideIds: [],
      capturedIds: [],
      departedIds: [],
    },
    guard2: {
      id: "GUARD2",
      mode: "OFF",
      innerNm: 3.0,
      outerNm: 6.0,
      startBrgDeg: 0,
      endBrgDeg: 360,
      bearingRef: "R",
      fullCircle: true,
      level: 2,
      armed: false,
      triggered: false,
      insideIds: [],
      prevInsideIds: [],
      capturedIds: [],
      departedIds: [],
    },
    ais: {
      displayMode: "ALL",
      filterRangeNm: 24,
      filterSector: {
        enabled: false,
        startBrgDeg: 0,
        endBrgDeg: 360,
        bearingRef: "R",
        fullCircle: true,
      },
      filterClasses: ["A", "B", "ATON", "SART"],
      cpaAlarmOn: true,
      scaledSymbolOn: true,
      feedActive: true,
      noCpaTcpaWarning: false,
      cpaAlarmCue: null,
      targetFull: false,
      capacityStatus: null,
      totalReceived: 0,
      displayedCount: 0,
      filteredOutCount: 0,
      droppedCount: 0,
      activatedMmsis: [],
      sleptMmsis: [],
      selectedMmsis: [],
      targets: [],
    },
    fusion: {
      enabled: false,
      priority: "TT",
      rangeGateNm: 0.2,
      bearingGateDeg: 3.0,
      speedGateKn: 2.5,
      courseGateDeg: 15.0,
      pairs: [],
    },
    trial: {
      mode: "OFF",
      trialCourseDeg: 0,
      trialSpeedKn: 0,
      delayMin: 0,
      turnRateDegPerSec: 1.0,
      accelKnPerSec: 0.05,
    },
    watchAlarm: {
      intervalMin: 0,
      enabled: false,
      remainingSec: 0,
      expired: false,
      color: "normal",
      frozen: false,
      displayFrozen: false,
      acked: false,
    },
    anchorWatch: {
      enabled: false,
      dropLat: null,
      dropLon: null,
      radiusNm: 0.2,
      radiusM: round2(0.2 * METERS_PER_NM),
      driftNm: 0,
      driftM: 0,
      driftBearingDeg: 0,
      dragging: false,
      acked: false,
    },
    alarms: createEmptyAlarmsState(),
    targetListSort: "CPA",
    lastRadarRangeNm: FAR2127_RADAR_SPECS.defaultRangeNm,
  };
}

function cloneZone(raw, fallback, isAz) {
  if (!raw || typeof raw !== "object") return { ...fallback };
  const maxOuter = isAz ? FAR2127_RADAR_SPECS.maxArpaRangeNm : 64.0;
  const minInner = 0.1;
  let innerNm = clamp(finiteNum(ownProp(raw, "innerNm"), fallback.innerNm), minInner, maxOuter - 0.1);
  let outerNm = clamp(finiteNum(ownProp(raw, "outerNm"), fallback.outerNm), innerNm + 0.05, maxOuter);
  innerNm = round3(innerNm);
  outerNm = round3(outerNm);
  const startRaw = finiteNum(ownProp(raw, "startBrgDeg"), fallback.startBrgDeg);
  const endRaw = finiteNum(ownProp(raw, "endBrgDeg"), fallback.endBrgDeg);
  const rawExplicitFull = ownProp(raw, "fullCircle");
  const explicitFull = rawExplicitFull !== undefined
    ? parseBoolOrOnOff(rawExplicitFull, undefined)
    : undefined;
  const { startBrgDeg, endBrgDeg, fullCircle } = normalizeSectorArc(startRaw, endRaw, explicitFull);
  const bearingRef = ownProp(raw, "bearingRef") === "T" ? "T" : "R";

  if (isAz) {
    return {
      id: fallback.id,
      enabled: parseBoolOrOnOff(ownProp(raw, "enabled"), fallback.enabled),
      innerNm,
      outerNm,
      startBrgDeg,
      endBrgDeg,
      bearingRef,
      fullCircle,
    };
  }

  const copyIdArr = (key) => {
    const arr = ownProp(raw, key);
    if (!Array.isArray(arr)) return [];
    const out = [];
    for (let i = 0; i < arr.length; i++) {
      const s = safeString(arr[i], "");
      if (s) out.push(s);
    }
    return out;
  };

  return {
    id: fallback.id,
    mode: parseGuardMode(ownProp(raw, "mode"), fallback.mode),
    innerNm,
    outerNm,
    startBrgDeg,
    endBrgDeg,
    bearingRef,
    fullCircle,
    level: parseGuardLevel(ownProp(raw, "level"), fallback.level),
    armed: ownProp(raw, "armed") === true,
    triggered: ownProp(raw, "triggered") === true,
    insideIds: copyIdArr("insideIds"),
    prevInsideIds: copyIdArr("prevInsideIds"),
    capturedIds: copyIdArr("capturedIds"),
    departedIds: copyIdArr("departedIds"),
  };
}

function normalizeState(rawState) {
  const base = initialFar2127ArpaAisState();
  if (!rawState || typeof rawState !== "object") return base;

  const vectorMode = ownProp(rawState, "vectorMode") === "TRUE" ? "TRUE" : "REL";
  const vectorTimeMin = parseVectorTimeMin(ownProp(rawState, "vectorTimeMin"), base.vectorTimeMin);
  const pastPosnInterval = parsePastPosnInterval(ownProp(rawState, "pastPosnInterval"), base.pastPosnInterval);
  const pastPosnPoints = parsePastPosnPoints(ownProp(rawState, "pastPosnPoints"), base.pastPosnPoints);
  const pastPosnMode = ownProp(rawState, "pastPosnMode") === "TRUE" ? "TRUE" : "REL";
  const cpaAlarmOn = parseBoolOrOnOff(ownProp(rawState, "cpaAlarmOn"), true);
  const cpaLimitNm = round3(clamp(finiteNum(ownProp(rawState, "cpaLimitNm"), 2.0), 0.1, 20.0));
  const tcpaLimitMin = roundInt(clamp(finiteNum(ownProp(rawState, "tcpaLimitMin"), 12), 1, 99));
  const speedSource = parseSpeedSource(ownProp(rawState, "speedSource"), "LOG");
  const manualSpeedKn = round3(clamp(finiteNum(ownProp(rawState, "manualSpeedKn"), 0), 0, 99.9));
  const setDeg = roundDeg360_3(finiteNum(ownProp(rawState, "setDeg"), 0));
  const driftKn = round3(clamp(finiteNum(ownProp(rawState, "driftKn"), 0), 0, 20));
  const hdgValid = ownProp(rawState, "hdgValid") !== false;
  const ownSpeedValid = ownProp(rawState, "ownSpeedValid") !== false;
  const effectiveVectorMode = ownProp(rawState, "effectiveVectorMode") === "TRUE" && hdgValid && ownSpeedValid
    ? "TRUE"
    : "REL";

  const rawTargets = Array.isArray(ownProp(rawState, "arpaTargets")) ? ownProp(rawState, "arpaTargets") : [];
  const arpaTargets = [];
  for (let i = 0; i < rawTargets.length && arpaTargets.length < FAR2127_RADAR_SPECS.maxArpaTargets; i++) {
    const t = rawTargets[i];
    if (t && typeof t === "object") {
      const refFlag = ownProp(t, "referenceTarget") === true;
      arpaTargets.push(ownProp(t, "isRef") === refFlag ? t : { ...t, isRef: refFlag });
    }
  }

  const rawRefIds = Array.isArray(ownProp(rawState, "refTargetIds")) ? ownProp(rawState, "refTargetIds") : [];
  const refTargetIds = [];
  for (let i = 0; i < rawRefIds.length && refTargetIds.length < FAR2127_RADAR_SPECS.maxRefTargets; i++) {
    const s = safeString(rawRefIds[i], "");
    if (s) refTargetIds.push(s);
  }

  const rawSlots = Array.isArray(ownProp(rawState, "targetDataSlots")) ? ownProp(rawState, "targetDataSlots") : [];
  const targetDataSlots = [null, null, null];
  for (let i = 0; i < FAR2127_RADAR_SPECS.maxTargetDataSlots; i++) {
    const s = rawSlots[i];
    targetDataSlots[i] = typeof s === "string" && s.length > 0 ? s : null;
  }

  const rawAis = ownProp(rawState, "ais");
  const aisSrc = rawAis && typeof rawAis === "object" ? rawAis : base.ais;
  const rawFilterSector = ownProp(aisSrc, "filterSector");
  const fsStart = finiteNum(rawFilterSector && ownProp(rawFilterSector, "startBrgDeg"), 0);
  const fsEnd = finiteNum(rawFilterSector && ownProp(rawFilterSector, "endBrgDeg"), 360);
  const fsExplicitFull = rawFilterSector ? ownProp(rawFilterSector, "fullCircle") : undefined;
  const fsArc = normalizeSectorArc(fsStart, fsEnd, fsExplicitFull);

  const rawClasses = ownProp(aisSrc, "filterClasses");
  const filterClasses = [];
  if (Array.isArray(rawClasses)) {
    for (let i = 0; i < rawClasses.length; i++) {
      const c = safeString(rawClasses[i], "").trim().toUpperCase();
      const mapped = c === "CLASS_A" ? "A" : (c === "CLASS_B" ? "B" : c);
      if (AIS_ALLOWED_CLASSES.includes(mapped) && !filterClasses.includes(mapped)) {
        filterClasses.push(mapped);
      }
    }
  } else {
    filterClasses.push("A", "B", "ATON", "SART");
  }

  const copyStrList = (arr) => {
    if (!Array.isArray(arr)) return [];
    const seen = Object.create(null);
    const out = [];
    for (let i = 0; i < arr.length; i++) {
      const s = safeString(arr[i], "").trim();
      if (s && !seen[s]) {
        seen[s] = true;
        out.push(s);
      }
    }
    return out;
  };

  const rawFusion = ownProp(rawState, "fusion");
  const fSrc = rawFusion && typeof rawFusion === "object" ? rawFusion : base.fusion;

  const rawTrial = ownProp(rawState, "trial");
  const trSrc = rawTrial && typeof rawTrial === "object" ? rawTrial : base.trial;

  const rawWatch = ownProp(rawState, "watchAlarm");
  const wSrc = rawWatch && typeof rawWatch === "object" ? rawWatch : base.watchAlarm;
  const wInterval = parseWatchIntervalMin(ownProp(wSrc, "intervalMin"), 0);
  const wEnabled = ownProp(wSrc, "enabled") === true && wInterval > 0;
  const wExpired = wEnabled && ownProp(wSrc, "expired") === true;

  const rawAnchor = ownProp(rawState, "anchorWatch");
  const aSrc = rawAnchor && typeof rawAnchor === "object" ? rawAnchor : base.anchorWatch;
  const aRadiusNm = round4(clamp(finiteNum(ownProp(aSrc, "radiusNm"), 0.2), 0.01, 5.0));

  const rawAlarms = ownProp(rawState, "alarms");
  const alSrc = rawAlarms && typeof rawAlarms === "object" ? rawAlarms : base.alarms;
  const rawSigs = ownProp(alSrc, "ackedSignatures");
  const ackedSignatures = {};
  if (rawSigs && typeof rawSigs === "object") {
    const keys = Object.keys(rawSigs);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (!RESERVED_KEYS.includes(k) && typeof rawSigs[k] === "string") {
        ackedSignatures[k] = rawSigs[k];
      }
    }
  }

  const rawQueue = Array.isArray(ownProp(alSrc, "queue")) ? ownProp(alSrc, "queue") : [];
  const sanitizedQueue = [];
  for (let i = 0; i < rawQueue.length; i++) {
    const entry = rawQueue[i];
    if (!entry || typeof entry !== "object") continue;
    const id = safeString(ownProp(entry, "id"), "").trim();
    if (!id || RESERVED_KEYS.includes(id)) continue;
    const catalogMeta = Object.hasOwn(ALARM_CATALOG, id) ? ALARM_CATALOG[id] : null;
    const rawEnts = ownProp(entry, "entities");
    const entities = [];
    if (Array.isArray(rawEnts)) {
      for (let e = 0; e < rawEnts.length; e++) {
        const s = safeString(rawEnts[e], "");
        if (s) entities.push(s);
      }
    }
    const signature = safeString(ownProp(entry, "signature"), entities.length > 0 ? entities.join(",") : "ACTIVE");
    sanitizedQueue.push({
      id,
      category: safeString(ownProp(entry, "category"), catalogMeta ? catalogMeta.category : "SENSOR"),
      priority: truncInt(ownProp(entry, "priority"), catalogMeta ? catalogMeta.priority : 5),
      alrId: safeString(ownProp(entry, "alrId"), catalogMeta ? catalogMeta.alrId : "099"),
      text: safeString(ownProp(entry, "text"), catalogMeta ? catalogMeta.text : id),
      active: ownProp(entry, "active") !== false,
      visualActive: ownProp(entry, "visualActive") !== false,
      acked: ownProp(entry, "acked") === true,
      entities,
      signature,
      simTick: truncInt(ownProp(entry, "simTick"), 0),
    });
  }
  let sanUnackedCount = 0;
  let sanTopUnacked = null;
  for (let i = 0; i < sanitizedQueue.length; i++) {
    if (!sanitizedQueue[i].acked) {
      sanUnackedCount += 1;
      if (sanTopUnacked === null) sanTopUnacked = sanitizedQueue[i];
    }
  }

  return {
    lastSimTick: truncInt(ownProp(rawState, "lastSimTick"), 0),
    lastOwnship: sanitizeOwnship(ownProp(rawState, "lastOwnship")),
    vectorMode,
    effectiveVectorMode,
    vectorTimeMin,
    pastPosnInterval,
    pastPosnPoints,
    pastPosnMode,
    cpaAlarmOn,
    cpaLimitNm,
    tcpaLimitMin,
    speedSource,
    manualSpeedKn,
    setDeg,
    driftKn,
    stabilizationMode: getFar2127StabilizationMode(speedSource),
    ownSpeedValid,
    hdgValid,
    ownshipVector: ownProp(rawState, "ownshipVector") && typeof ownProp(rawState, "ownshipVector") === "object"
      ? ownProp(rawState, "ownshipVector")
      : base.ownshipVector,
    arpaTargets,
    refTargetIds,
    refTargets: refTargetIds.slice(),
    refSpeedKn: refSpeedFromSolution(
      ownProp(rawState, "refSolution") && typeof ownProp(rawState, "refSolution") === "object"
        ? ownProp(rawState, "refSolution")
        : null
    ),
    refSolution: ownProp(rawState, "refSolution") && typeof ownProp(rawState, "refSolution") === "object"
      ? ownProp(rawState, "refSolution")
      : createEmptyRefSolution(),
    targetFullMan: ownProp(rawState, "targetFullMan") === true,
    targetFullAuto: ownProp(rawState, "targetFullAuto") === true,
    capacityStatus: typeof ownProp(rawState, "capacityStatus") === "string" ? ownProp(rawState, "capacityStatus") : null,
    lastCapacityCue: typeof ownProp(rawState, "lastCapacityCue") === "string" ? ownProp(rawState, "lastCapacityCue") : null,
    targetDataSlots,
    az1: cloneZone(ownProp(rawState, "az1"), base.az1, true),
    az2: cloneZone(ownProp(rawState, "az2"), base.az2, true),
    guard1: cloneZone(ownProp(rawState, "guard1"), base.guard1, false),
    guard2: cloneZone(ownProp(rawState, "guard2"), base.guard2, false),
    ais: {
      displayMode: parseAisDisplayMode(ownProp(aisSrc, "displayMode"), "ALL"),
      filterRangeNm: roundInt(clamp(finiteNum(ownProp(aisSrc, "filterRangeNm"), 24), 1, 96)),
      filterSector: {
        enabled: ownProp(rawFilterSector, "enabled") === true,
        startBrgDeg: fsArc.startBrgDeg,
        endBrgDeg: fsArc.endBrgDeg,
        bearingRef: ownProp(rawFilterSector, "bearingRef") === "T" ? "T" : "R",
        fullCircle: fsArc.fullCircle,
      },
      filterClasses,
      cpaAlarmOn: parseBoolOrOnOff(ownProp(aisSrc, "cpaAlarmOn"), true),
      scaledSymbolOn: parseBoolOrOnOff(ownProp(aisSrc, "scaledSymbolOn"), true),
      feedActive: ownProp(aisSrc, "feedActive") !== false,
      noCpaTcpaWarning: ownProp(aisSrc, "noCpaTcpaWarning") === true,
      cpaAlarmCue: typeof ownProp(aisSrc, "cpaAlarmCue") === "string" ? ownProp(aisSrc, "cpaAlarmCue") : null,
      targetFull: ownProp(aisSrc, "targetFull") === true,
      capacityStatus: typeof ownProp(aisSrc, "capacityStatus") === "string" ? ownProp(aisSrc, "capacityStatus") : null,
      totalReceived: Math.max(0, truncInt(ownProp(aisSrc, "totalReceived"), 0)),
      displayedCount: Math.max(0, truncInt(ownProp(aisSrc, "displayedCount"), 0)),
      filteredOutCount: Math.max(0, truncInt(ownProp(aisSrc, "filteredOutCount"), 0)),
      droppedCount: Math.max(0, truncInt(ownProp(aisSrc, "droppedCount"), 0)),
      activatedMmsis: copyStrList(ownProp(aisSrc, "activatedMmsis")),
      sleptMmsis: copyStrList(ownProp(aisSrc, "sleptMmsis")),
      selectedMmsis: copyStrList(ownProp(aisSrc, "selectedMmsis")),
      targets: Array.isArray(ownProp(aisSrc, "targets"))
        ? ownProp(aisSrc, "targets").filter((a) => a && typeof a === "object").slice(0, FAR2127_RADAR_SPECS.maxAisTargets)
        : [],
    },
    fusion: {
      enabled: parseBoolOrOnOff(ownProp(fSrc, "enabled"), false),
      priority: parseFusionPriority(ownProp(fSrc, "priority"), "TT"),
      rangeGateNm: round3(clamp(finiteNum(ownProp(fSrc, "rangeGateNm"), 0.2), 0.02, 2.0)),
      bearingGateDeg: round3(clamp(finiteNum(ownProp(fSrc, "bearingGateDeg"), 3.0), 0.5, 15.0)),
      speedGateKn: round3(clamp(finiteNum(ownProp(fSrc, "speedGateKn"), 2.5), 0.5, 15.0)),
      courseGateDeg: round3(clamp(finiteNum(ownProp(fSrc, "courseGateDeg"), 15.0), 2.0, 60.0)),
      pairs: Array.isArray(ownProp(fSrc, "pairs"))
        ? ownProp(fSrc, "pairs").filter((p) => p && typeof p === "object")
        : [],
    },
    trial: {
      mode: parseTrialMode(ownProp(trSrc, "mode"), "OFF"),
      trialCourseDeg: roundDeg360_3(finiteNum(ownProp(trSrc, "trialCourseDeg"), 0)),
      trialSpeedKn: round3(clamp(finiteNum(ownProp(trSrc, "trialSpeedKn"), 0), 0, 99.9)),
      delayMin: round3(clamp(finiteNum(ownProp(trSrc, "delayMin"), 0), 0, 30)),
      turnRateDegPerSec: round3(clamp(finiteNum(ownProp(trSrc, "turnRateDegPerSec"), 1.0), 0.1, 20.0)),
      accelKnPerSec: round4(clamp(finiteNum(ownProp(trSrc, "accelKnPerSec"), 0.05), 0.005, 5.0)),
    },
    watchAlarm: {
      intervalMin: wInterval,
      enabled: wEnabled,
      remainingSec: wExpired ? 0 : Math.max(0, round3(finiteNum(ownProp(wSrc, "remainingSec"), wEnabled ? wInterval * 60 : 0))),
      expired: wExpired,
      color: wExpired ? "red" : "normal",
      frozen: wExpired,
      displayFrozen: wExpired,
      acked: ownProp(wSrc, "acked") === true,
    },
    anchorWatch: {
      enabled: ownProp(aSrc, "enabled") === true,
      dropLat: finiteNum(ownProp(aSrc, "dropLat"), null),
      dropLon: finiteNum(ownProp(aSrc, "dropLon"), null),
      radiusNm: aRadiusNm,
      radiusM: round2(aRadiusNm * METERS_PER_NM),
      driftNm: Math.max(0, round4(finiteNum(ownProp(aSrc, "driftNm"), 0))),
      driftM: Math.max(0, round2(finiteNum(ownProp(aSrc, "driftM"), 0))),
      driftBearingDeg: ownProp(aSrc, "driftBearingDeg") === null
        ? null
        : roundDeg360_3(finiteNum(ownProp(aSrc, "driftBearingDeg"), 0)),
      dragging: ownProp(aSrc, "dragging") === true,
      acked: ownProp(aSrc, "acked") === true,
    },
    alarms: {
      queue: sanitizedQueue,
      activeCount: sanitizedQueue.length,
      unackedCount: sanUnackedCount,
      buzzerActive: sanUnackedCount > 0,
      topAlarm: sanitizedQueue.length > 0 ? sanitizedQueue[0] : null,
      topUnackedAlarm: sanTopUnacked,
      ackedSignatures,
    },
    targetListSort: parseTargetListSort(ownProp(rawState, "targetListSort"), "CPA"),
    lastRadarRangeNm: clamp(finiteNum(ownProp(rawState, "lastRadarRangeNm"), FAR2127_RADAR_SPECS.defaultRangeNm), 0.125, 120),
  };
}

/* ========================================================================== *
 * 4. Contact Indexing, Blind-Sector / Shadow Checks & Priority Alarm Queue
 * ========================================================================== */

function buildScenarioMetaMap(scenario) {
  const byMmsi = Object.create(null);
  const traffic = scenario && typeof scenario === "object" ? ownProp(scenario, "traffic") : null;
  if (!Array.isArray(traffic)) return byMmsi;
  for (let i = 0; i < traffic.length; i++) {
    const t = traffic[i];
    if (!t || typeof t !== "object") continue;
    const mmsi = safeString(ownProp(t, "mmsi"), "").trim();
    if (mmsi) byMmsi[mmsi] = t;
  }
  return byMmsi;
}

function buildShadowedMap(shadowedTargetIds) {
  const map = Object.create(null);
  if (!Array.isArray(shadowedTargetIds)) return map;
  for (let i = 0; i < shadowedTargetIds.length; i++) {
    const raw = safeString(shadowedTargetIds[i], "").trim();
    if (!raw) continue;
    map[raw] = true;
    if (raw.startsWith("tgt-")) {
      const stripped = raw.slice(4);
      if (stripped) map[stripped] = true;
    } else {
      map[`tgt-${raw}`] = true;
    }
  }
  return map;
}

function buildVisiblePeakMap(visibleContacts) {
  const map = Object.create(null);
  if (!Array.isArray(visibleContacts)) return { hasVisibleFeed: false, map };
  for (let i = 0; i < visibleContacts.length; i++) {
    const c = visibleContacts[i];
    if (!c || typeof c !== "object") continue;
    if (ownProp(c, "secondTrace") === true) continue;
    const peak = finiteNum(ownProp(c, "peakLevel"), 0);
    const id = safeString(ownProp(c, "id"), "").trim();
    const mmsi = safeString(ownProp(c, "mmsi"), "").trim();
    if (id && (map[id] === undefined || peak > map[id])) map[id] = peak;
    if (mmsi && (map[mmsi] === undefined || peak > map[mmsi])) map[mmsi] = peak;
    if (mmsi) {
      const cid = `tgt-${mmsi}`;
      if (map[cid] === undefined || peak > map[cid]) map[cid] = peak;
    }
  }
  return { hasVisibleFeed: true, map };
}

function extractBlindSectors(radarState, scenario) {
  const out = [];
  const rs = radarState && typeof radarState === "object" ? radarState : null;
  const sc = scenario && typeof scenario === "object" ? scenario : null;
  let rawList = [];
  if (rs && Array.isArray(ownProp(rs, "blindSectors"))) {
    rawList = ownProp(rs, "blindSectors");
  } else if (rs && (ownProp(rs, "blindSector1") || ownProp(rs, "blindSector2"))) {
    rawList = [ownProp(rs, "blindSector1") ?? null, ownProp(rs, "blindSector2") ?? null];
  } else if (sc && Array.isArray(ownProp(sc, "blindSectors"))) {
    rawList = ownProp(sc, "blindSectors");
  }
  const s1On = rs && ownProp(rs, "blindSector1On") !== undefined ? parseBoolOrOnOff(ownProp(rs, "blindSector1On"), true) : true;
  const s2On = rs && ownProp(rs, "blindSector2On") !== undefined ? parseBoolOrOnOff(ownProp(rs, "blindSector2On"), true) : true;
  const maxSpan = FAR2127_RADAR_SPECS.maxBlindSectorSpanDeg;
  const limit = Math.min(rawList.length, FAR2127_RADAR_SPECS.maxBlindSectors);

  for (let i = 0; i < limit; i++) {
    if (i === 0 && s1On === false) continue;
    if (i === 1 && s2On === false) continue;
    const sec = rawList[i];
    if (!sec || typeof sec !== "object") continue;
    const rawSecEn = ownProp(sec, "enabled");
    if (rawSecEn !== undefined && parseBoolOrOnOff(rawSecEn, true) === false) continue;
    const attenuation = finiteNum(ownProp(sec, "attenuation"), 1.0);
    if (attenuation < 0.95) continue;

    let startDeg = null;
    let spanDeg = null;
    let isRel = true;

    const startRel = finiteNum(ownProp(sec, "startRelDeg"), null);
    const endRel = finiteNum(ownProp(sec, "endRelDeg"), null);
    const rawStartDeg = finiteNum(ownProp(sec, "startDeg"), null);
    const rawStartBrg = finiteNum(ownProp(sec, "startBrgDeg"), null);

    if (startRel !== null && endRel !== null) {
      startDeg = normalizeDeg360(startRel);
      spanDeg = Math.min(maxSpan, normalizeDeg360(endRel - startRel));
      isRel = true;
    } else if (rawStartDeg !== null) {
      startDeg = normalizeDeg360(rawStartDeg);
      const wDeg = finiteNum(ownProp(sec, "widthDeg"), null);
      const sDeg = finiteNum(ownProp(sec, "spanDeg"), null);
      const eDeg = finiteNum(ownProp(sec, "endDeg"), finiteNum(ownProp(sec, "endBrgDeg"), null));
      if (wDeg !== null) {
        spanDeg = clamp(wDeg, 0, maxSpan);
      } else if (sDeg !== null) {
        spanDeg = clamp(sDeg, 0, maxSpan);
      } else if (eDeg !== null) {
        spanDeg = Math.min(maxSpan, normalizeDeg360(eDeg - rawStartDeg));
      } else {
        continue;
      }
      if (ownProp(sec, "relative") !== undefined) {
        isRel = ownProp(sec, "relative") === true;
      } else if (ownProp(sec, "bearingRef") !== undefined) {
        isRel = ownProp(sec, "bearingRef") !== "T";
      } else if (ownProp(sec, "rel") !== undefined) {
        isRel = ownProp(sec, "rel") === true;
      } else {
        isRel = false;
      }
    } else if (rawStartBrg !== null) {
      startDeg = normalizeDeg360(rawStartBrg);
      const wDeg = finiteNum(ownProp(sec, "widthDeg"), null);
      const sDeg = finiteNum(ownProp(sec, "spanDeg"), null);
      const eDeg = finiteNum(ownProp(sec, "endBrgDeg"), finiteNum(ownProp(sec, "endDeg"), null));
      if (wDeg !== null) {
        spanDeg = clamp(wDeg, 0, maxSpan);
      } else if (sDeg !== null) {
        spanDeg = clamp(sDeg, 0, maxSpan);
      } else if (eDeg !== null) {
        spanDeg = Math.min(maxSpan, normalizeDeg360(eDeg - rawStartBrg));
      } else {
        continue;
      }
      if (ownProp(sec, "bearingRef") !== undefined) {
        isRel = ownProp(sec, "bearingRef") !== "T";
      } else if (ownProp(sec, "relative") !== undefined) {
        isRel = ownProp(sec, "relative") === true;
      } else {
        isRel = ownProp(sec, "rel") !== false;
      }
    } else {
      continue;
    }

    if (spanDeg === null || spanDeg <= 1e-9) continue;
    out.push({
      startDeg,
      spanDeg,
      isRel,
    });
  }
  return out;
}

function isBearingInFullBlindSector(bearingDeg, relBearingDeg, blindSectors) {
  if (!blindSectors || blindSectors.length === 0) return false;
  for (let i = 0; i < blindSectors.length; i++) {
    const s = blindSectors[i];
    const brg = s.isRel ? normalizeDeg360(relBearingDeg) : normalizeDeg360(bearingDeg);
    if (normalizeDeg360(brg - s.startDeg) <= s.spanDeg + 1e-9) {
      return true;
    }
  }
  return false;
}

function isRadarTransmitting(radarState) {
  if (!radarState || typeof radarState !== "object") return true;
  if (ownProp(radarState, "transmitting") === false) return false;
  const pm = safeString(ownProp(radarState, "powerMode"), "").toLowerCase();
  if (pm === "off" || pm === "warmup" || pm === "standby" || pm === "stby") return false;
  const tm = safeString(ownProp(radarState, "txMode"), "").toUpperCase();
  if (tm === "OFF" || tm === "STBY") return false;
  return true;
}

function resolvePicturePresetForArpa(radarState) {
  if (!radarState || typeof radarState !== "object") return null;
  const raw = ownProp(radarState, "picturePreset") ?? ownProp(radarState, "picture");
  if (typeof raw !== "string" || raw.length === 0) return null;
  const trimmed = raw.trim().toUpperCase();
  if (trimmed === "OFF" || trimmed === "NORMAL") return null;
  if (trimmed === "BUOY") return getFar2127PicturePreset("NEAR BUOY");
  return getFar2127PicturePreset(trimmed);
}

/**
 * Single source of truth for effective radar receiver gain (parity with radar-signal.mjs:1885-1892, 2077-2078).
 * Precedence:
 *   1. Explicit finite `effectiveGain` wins immediately (NEVER applies preset gainBias a second time).
 *   2. Raw finite `gain` + optional `picturePreset`/`picture` applies `gainBias` ONCE.
 *   3. Returns `null` when neither is provided (backward-compatible with callers omitting radarState.gain).
 */
export function resolveEffectiveRadarGain(radarState) {
  if (!radarState || typeof radarState !== "object") return null;
  const explicitEff = finiteNum(ownProp(radarState, "effectiveGain"), null);
  if (explicitEff !== null) {
    return clamp(explicitEff, 0, 100);
  }
  const rawGain = finiteNum(ownProp(radarState, "gain"), null);
  if (rawGain === null) return null;
  const picPreset = resolvePicturePresetForArpa(radarState);
  const bias = picPreset ? finiteNum(ownProp(picPreset, "gainBias"), 0) : 0;
  return clamp(clamp(rawGain, 0, 100) + bias, 0, 100);
}

function passesPeakGate(level, minPeakLevel) {
  if (level === null) return false;
  return minPeakLevel === null ? level > 0 : level >= minPeakLevel;
}

function isContactVisibleInFeed(
  contact,
  visiblePeakInfo,
  {
    minPeakLevel = null,
    minRcsSqm = 0,
    maxRangeNm = null,
    effectiveRadarGain = null,
    signalPeakLevel = null,
  } = {}
) {
  if (!visiblePeakInfo || !visiblePeakInfo.hasVisibleFeed) {
    return minRcsSqm > 0 ? contact.rcsSqm >= minRcsSqm : true;
  }
  if (maxRangeNm !== null && contact.rangeNm > maxRangeNm + 1e-9) {
    return false;
  }
  if (!contact.isBuoy) {
    return passesPeakGate(contact.peakLevel, minPeakLevel);
  }
  if (contact.peakLevel !== null) {
    return passesPeakGate(contact.peakLevel, minPeakLevel);
  }
  return (
    (effectiveRadarGain === null || effectiveRadarGain > 0) &&
    (signalPeakLevel === null || passesPeakGate(signalPeakLevel, minPeakLevel)) &&
    (minRcsSqm <= 0 || contact.rcsSqm >= minRcsSqm)
  );
}

function isAisOwnDangerous(target) {
  if (!target || typeof target !== "object") return false;
  const orig = ownProp(target, "aisOrigDangerous");
  if (orig !== undefined) return orig === true;
  return ownProp(target, "dangerous") === true;
}

function isTtOwnDangerous(target) {
  if (!target || typeof target !== "object") return false;
  const orig = ownProp(target, "ttOrigDangerous");
  if (orig !== undefined) return orig === true;
  return ownProp(target, "dangerous") === true;
}

function restoreUnfusedTtTarget(tt) {
  const ttDanger = isTtOwnDangerous(tt);
  return {
    ...tt,
    fused: false,
    fusedWithMmsi: null,
    fusionBadge: null,
    dangerous: ttDanger,
    ttOrigDangerous: ttDanger,
    aisOrigDangerous: false,
  };
}

function resolveFixtures(inputFixtures, radarState) {
  const rsFix = radarState && typeof radarState === "object" ? ownProp(radarState, "fixtures") : null;
  const inFix = inputFixtures && typeof inputFixtures === "object" ? inputFixtures : null;
  const flag = (k) => {
    if (inFix && Object.hasOwn(inFix, k)) return inFix[k] === true;
    if (rsFix && Object.hasOwn(rsFix, k)) return rsFix[k] === true;
    return false;
  };
  return {
    fastArpaAcq: flag("fastArpaAcq"),
    fastWatchTimer: flag("fastWatchTimer"),
    headingSensorFault: flag("headingSensorFault"),
    speedSensorFault: flag("speedSensorFault"),
    gpsSensorFault: flag("gpsSensorFault"),
    aisFeedFault: flag("aisFeedFault"),
    pmDegraded: flag("pmDegraded"),
    triggerFault: flag("triggerFault"),
    videoFault: flag("videoFault"),
    azimuthFault: flag("azimuthFault"),
    headlineFault: flag("headlineFault"),
    stress1000Ais: flag("stress1000Ais"),
    stress105Targets: flag("stress105Targets"),
  };
}

function buildRadarContactIndex({
  ownship,
  worldState,
  maritimeBus,
  scenario,
  scenarioMetaByMmsi,
  buoys,
  shadowedMap,
  visiblePeakInfo,
  blindSectors,
  hdgValid,
}) {
  const byKey = Object.create(null);
  const list = [];
  if (!ownship) return { byKey, list };

  const metaByMmsi = scenarioMetaByMmsi || buildScenarioMetaMap(scenario);
  const worldTargets = worldState && typeof worldState === "object" && Array.isArray(ownProp(worldState, "targets"))
    ? ownProp(worldState, "targets")
    : null;
  const busRadar = maritimeBus && typeof maritimeBus === "object" && Array.isArray(ownProp(maritimeBus, "radarContacts"))
    ? ownProp(maritimeBus, "radarContacts")
    : null;
  const ownHdg = ownship.hdgDeg !== null ? ownship.hdgDeg : (ownship.cogDeg !== null ? ownship.cogDeg : 0);

  if (worldTargets) {
    for (let i = 0; i < worldTargets.length; i++) {
      const t = worldTargets[i];
      if (!t || typeof t !== "object") continue;
      const lat = finiteNum(ownProp(t, "lat"), null);
      const lon = finiteNum(ownProp(t, "lon"), null);
      if (lat === null || lon === null) continue;
      const mmsi = safeString(ownProp(t, "mmsi"), "").trim() || `idx-${i}`;
      const contactId = `tgt-${mmsi}`;
      const meta = metaByMmsi[mmsi] || null;
      const rcsRaw = finiteNum(ownProp(t, "rcsSqm"), finiteNum(meta && ownProp(meta, "rcsSqm"), 100));
      const rcsSqm = clamp(rcsRaw, 0, MAX_PHYS_RCS_SQM);
      const radarVisible = (meta ? ownProp(meta, "radarVisible") !== false : true) &&
        ownProp(t, "radarVisible") !== false &&
        rcsSqm > 0;
      const off = tangentPlaneOffsetNm(ownship.lat, ownship.lon, lat, lon);
      const relBrg = normalizeSignedDeg180(off.bearingDeg - ownHdg);
      const shadowed = Boolean(shadowedMap[contactId] || shadowedMap[mmsi]);
      const inBlindSector = isBearingInFullBlindSector(off.bearingDeg, relBrg, blindSectors);
      const peakLevel = visiblePeakInfo.hasVisibleFeed
        ? (visiblePeakInfo.map[contactId] ?? visiblePeakInfo.map[mmsi] ?? null)
        : null;
      const sogKn = finiteNum(ownProp(t, "sogKn"), null);
      const cogDeg = finiteNum(ownProp(t, "cogDeg"), null);
      const record = {
        sourceId: contactId,
        contactId,
        mmsi,
        isBuoy: false,
        name: safeString(ownProp(t, "name"), safeString(meta && ownProp(meta, "name"), mmsi)),
        lat: round6(clamp(lat, -85, 85)),
        lon: round6(wrapLon180(lon)),
        dxNm: off.dxNm,
        dyNm: off.dyNm,
        rawRangeNm: off.rangeNm,
        rangeNm: round3(off.rangeNm),
        bearingDeg: roundDeg360_3(off.bearingDeg),
        relBearingDeg: round3(relBrg),
        sogKn: sogKn !== null ? round3(clamp(sogKn, 0, MAX_PHYS_SPEED_KN)) : null,
        cogDeg: cogDeg !== null ? roundDeg360_3(cogDeg) : null,
        rcsSqm: round3(rcsSqm),
        radarVisible,
        shadowed,
        inBlindSector,
        peakLevel,
        isReferenceCandidate: Boolean(ownProp(t, "isReferenceCandidate") ?? (meta && ownProp(meta, "isReferenceCandidate")) ?? false),
      };
      byKey[contactId] = record;
      byKey[mmsi] = record;
      list.push(record);
    }
  } else if (busRadar) {
    for (let i = 0; i < busRadar.length; i++) {
      const c = busRadar[i];
      if (!c || typeof c !== "object") continue;
      const rawCid = safeString(ownProp(c, "contactId") ?? ownProp(c, "id"), "").trim();
      if (!rawCid) continue;
      const norm = canonicalizeContactKey(rawCid);
      const rngRaw = finiteNum(ownProp(c, "rangeNm"), null);
      const brg = finiteNum(ownProp(c, "bearingDeg"), null);
      if (rngRaw === null || rngRaw < 0 || brg === null) continue;
      const rng = clamp(rngRaw, 0, MAX_PHYS_RANGE_NM);
      const meta = norm.mmsi ? (metaByMmsi[norm.mmsi] || null) : null;
      const rcsSqm = clamp(finiteNum(ownProp(c, "rcsSqm"), finiteNum(meta && ownProp(meta, "rcsSqm"), 100)), 0, MAX_PHYS_RCS_SQM);
      const radarVisible = (meta ? ownProp(meta, "radarVisible") !== false : true) && rcsSqm > 0;
      const rad = normalizeDeg360(brg) * DEG_TO_RAD;
      const dxNm = rng * Math.sin(rad);
      const dyNm = rng * Math.cos(rad);
      const lat = round6(clamp(ownship.lat + dyNm / 60, -85, 85));
      const cosLat = Math.max(0.1, Math.cos(((ownship.lat + lat) * 0.5) * DEG_TO_RAD));
      const lon = round6(wrapLon180(ownship.lon + dxNm / (60 * cosLat)));
      const relBrg = finiteNum(ownProp(c, "relBearingDeg"), normalizeSignedDeg180(brg - ownHdg));
      const shadowed = Boolean(shadowedMap[norm.contactId] || shadowedMap[norm.mmsi]);
      const inBlindSector = isBearingInFullBlindSector(brg, relBrg, blindSectors);
      const peakLevel = visiblePeakInfo.hasVisibleFeed
        ? (visiblePeakInfo.map[norm.contactId] ?? visiblePeakInfo.map[norm.mmsi] ?? null)
        : null;
      const record = {
        sourceId: norm.contactId,
        contactId: norm.contactId,
        mmsi: norm.mmsi,
        isBuoy: false,
        name: safeString(ownProp(c, "name"), safeString(meta && ownProp(meta, "name"), norm.contactId)),
        lat,
        lon,
        dxNm,
        dyNm,
        rawRangeNm: rng,
        rangeNm: round3(rng),
        bearingDeg: roundDeg360_3(brg),
        relBearingDeg: round3(relBrg),
        sogKn: null,
        cogDeg: null,
        rcsSqm: round3(rcsSqm),
        radarVisible,
        shadowed,
        inBlindSector,
        peakLevel,
        isReferenceCandidate: Boolean(meta && ownProp(meta, "isReferenceCandidate")),
      };
      byKey[norm.contactId] = record;
      if (norm.mmsi) byKey[norm.mmsi] = record;
      list.push(record);
    }
  }

  const buoyList = Array.isArray(buoys)
    ? buoys
    : (scenario && Array.isArray(ownProp(scenario, "buoys"))
      ? ownProp(scenario, "buoys")
      : (worldState && Array.isArray(ownProp(worldState, "buoys")) ? ownProp(worldState, "buoys") : []));

  for (let i = 0; i < buoyList.length; i++) {
    const b = buoyList[i];
    if (!b || typeof b !== "object") continue;
    const lat = finiteNum(ownProp(b, "lat"), null);
    const lon = finiteNum(ownProp(b, "lon"), null);
    if (lat === null || lon === null) continue;
    const id = safeString(ownProp(b, "id"), "").trim() || `buoy-${i}`;
    if (byKey[id]) continue;
    const rcsSqm = clamp(finiteNum(ownProp(b, "rcsSqm"), 25), 0, MAX_PHYS_RCS_SQM);
    const off = tangentPlaneOffsetNm(ownship.lat, ownship.lon, lat, lon);
    const relBrg = normalizeSignedDeg180(off.bearingDeg - ownHdg);
    const shadowed = Boolean(shadowedMap[id]);
    const inBlindSector = isBearingInFullBlindSector(off.bearingDeg, relBrg, blindSectors);
    const peakLevel = visiblePeakInfo.hasVisibleFeed ? (visiblePeakInfo.map[id] ?? null) : null;
    const record = {
      sourceId: id,
      contactId: id,
      mmsi: null,
      isBuoy: true,
      name: safeString(ownProp(b, "name"), id),
      lat: round6(clamp(lat, -85, 85)),
      lon: round6(wrapLon180(lon)),
      dxNm: off.dxNm,
      dyNm: off.dyNm,
      rawRangeNm: off.rangeNm,
      rangeNm: round3(off.rangeNm),
      bearingDeg: roundDeg360_3(off.bearingDeg),
      relBearingDeg: round3(relBrg),
      sogKn: 0,
      cogDeg: 0,
      rcsSqm: round3(rcsSqm),
      radarVisible: rcsSqm > 0,
      shadowed,
      inBlindSector,
      peakLevel,
      isReferenceCandidate: ownProp(b, "isReferenceCandidate") !== false,
    };
    byKey[id] = record;
    list.push(record);
  }

  return { byKey, list };
}

function buildPriorityAlarms(prevAlarms, activeDescriptors, simTick) {
  const prevAckSigs = (prevAlarms && typeof prevAlarms === "object" && isPlainRecord(ownProp(prevAlarms, "ackedSignatures")))
    ? ownProp(prevAlarms, "ackedSignatures")
    : {};
  const nextAckedSigs = {};
  const queue = [];

  for (let i = 0; i < activeDescriptors.length; i++) {
    const desc = activeDescriptors[i];
    const meta = Object.hasOwn(ALARM_CATALOG, desc.id) ? ALARM_CATALOG[desc.id] : null;
    if (!meta) continue;
    const entities = Array.isArray(desc.entities) ? [...desc.entities].sort(compareAscii) : [];
    const signature = entities.length > 0 ? entities.join(",") : "ACTIVE";
    const prevSig = Object.hasOwn(prevAckSigs, desc.id) ? prevAckSigs[desc.id] : undefined;

    let acked = false;
    if (typeof prevSig === "string") {
      if (entities.length === 0) {
        acked = true;
      } else {
        const prevTokens = Object.create(null);
        const parts = prevSig.split(",");
        for (let p = 0; p < parts.length; p++) {
          if (parts[p]) prevTokens[parts[p]] = true;
        }
        let hasNewEntity = false;
        for (let e = 0; e < entities.length; e++) {
          if (!prevTokens[entities[e]]) {
            hasNewEntity = true;
            break;
          }
        }
        acked = !hasNewEntity;
      }
    }

    if (acked) {
      nextAckedSigs[desc.id] = signature;
    }

    queue.push({
      id: meta.id,
      category: meta.category,
      priority: meta.priority,
      alrId: meta.alrId,
      text: meta.text,
      active: true,
      visualActive: true,
      acked,
      entities,
      signature,
      simTick,
    });
  }

  queue.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return compareAscii(a.alrId, b.alrId);
  });

  let unackedCount = 0;
  let topUnackedAlarm = null;
  for (let i = 0; i < queue.length; i++) {
    if (!queue[i].acked) {
      unackedCount += 1;
      if (topUnackedAlarm === null) topUnackedAlarm = queue[i];
    }
  }

  return {
    queue,
    activeCount: queue.length,
    unackedCount,
    buzzerActive: unackedCount > 0,
    topAlarm: queue.length > 0 ? queue[0] : null,
    topUnackedAlarm,
    ackedSignatures: nextAckedSigs,
  };
}

function buildActiveAlarmDescriptorsFromState(state, fixtures, prevAlarms = null) {
  const descriptors = [];
  const dangerTtIds = [];
  const lostUnackedIds = [];
  for (let i = 0; i < state.arpaTargets.length; i++) {
    const t = state.arpaTargets[i];
    if (!t || typeof t !== "object") continue;
    const st = ownProp(t, "status");
    const tid = safeString(ownProp(t, "targetId"), "");
    if (st === "tracking" && (ownProp(t, "ttOrigDangerous") === true || (ownProp(t, "dangerous") === true && ownProp(t, "fused") !== true))) {
      dangerTtIds.push(tid);
    } else if (st === "tracking" && ownProp(t, "fused") === true && ownProp(t, "dangerous") === true && state.fusion.priority === "TT" && ownProp(t, "aisOrigDangerous") !== true) {
      dangerTtIds.push(tid);
    }
    if (st === "lost" && ownProp(t, "lostAcked") !== true) {
      lostUnackedIds.push(tid);
    }
  }
  const dangerAisMmsis = [];
  if (state.ais.displayMode !== "OFF" && state.ais.feedActive && state.ais.cpaAlarmOn) {
    for (let i = 0; i < state.ais.targets.length; i++) {
      const a = state.ais.targets[i];
      if (!a || typeof a !== "object") continue;
      if (ownProp(a, "aisOrigDangerous") === true || (ownProp(a, "dangerous") === true && ownProp(a, "fused") !== true)) {
        const mmsi = safeString(ownProp(a, "mmsi"), "");
        if (mmsi) dangerAisMmsis.push(mmsi);
      }
    }
  }
  // Ensure fused collision safety invariant even if called directly without step
  for (let i = 0; i < state.fusion.pairs.length; i++) {
    const p = state.fusion.pairs[i];
    if (!p || typeof p !== "object") continue;
    if (ownProp(p, "dangerous") === true) {
      const ptid = safeString(ownProp(p, "targetId"), "");
      const pmmsi = safeString(ownProp(p, "mmsi"), "");
      const ptt = ownProp(p, "ttDangerous") === true;
      const pais = ownProp(p, "aisDangerous") === true;
      if (ptt && ptid && !dangerTtIds.includes(ptid)) dangerTtIds.push(ptid);
      if (
        pais &&
        pmmsi &&
        state.ais.displayMode !== "OFF" &&
        state.ais.feedActive &&
        state.ais.cpaAlarmOn &&
        !dangerAisMmsis.includes(pmmsi)
      ) {
        dangerAisMmsis.push(pmmsi);
      }
      if (!ptt && !pais && ptid && !dangerTtIds.includes(ptid)) dangerTtIds.push(ptid);
    }
  }

  if (dangerTtIds.length > 0) descriptors.push({ id: "cpaDanger", entities: dangerTtIds });
  if (dangerAisMmsis.length > 0) descriptors.push({ id: "aisCpaDanger", entities: dangerAisMmsis });

  if (state.guard1.mode === "IN" && state.guard1.triggered) {
    descriptors.push({ id: "guard1In", entities: state.guard1.insideIds });
  } else if (state.guard1.mode === "OUT" && state.guard1.triggered) {
    descriptors.push({ id: "guard1Out", entities: state.guard1.departedIds });
  }
  if (state.guard2.mode === "IN" && state.guard2.triggered) {
    descriptors.push({ id: "guard2In", entities: state.guard2.insideIds });
  } else if (state.guard2.mode === "OUT" && state.guard2.triggered) {
    descriptors.push({ id: "guard2Out", entities: state.guard2.departedIds });
  }

  if (lostUnackedIds.length > 0) descriptors.push({ id: "ttLost", entities: lostUnackedIds });
  if (state.targetFullMan) descriptors.push({ id: "ttFullMan", entities: ["MAN_100"] });
  if (state.targetFullAuto) descriptors.push({ id: "ttFullAuto", entities: ["AUTO_100"] });
  if (state.ais.targetFull) descriptors.push({ id: "aisFull", entities: ["AIS_1000"] });

  if (fixtures) {
    if (fixtures.headingSensorFault) descriptors.push({ id: "hdgFault", entities: ["HDG"] });
    if (fixtures.speedSensorFault) descriptors.push({ id: "spdFault", entities: ["SPD"] });
    if (fixtures.gpsSensorFault) descriptors.push({ id: "gpsFault", entities: ["GPS"] });
    if (fixtures.aisFeedFault) descriptors.push({ id: "aisFault", entities: ["AIS"] });
    if (fixtures.triggerFault) descriptors.push({ id: "triggerFault", entities: ["TX_TRIG"] });
    if (fixtures.videoFault) descriptors.push({ id: "videoFault", entities: ["VIDEO"] });
    if (fixtures.azimuthFault) descriptors.push({ id: "azimuthFault", entities: ["AZI"] });
    if (fixtures.headlineFault) descriptors.push({ id: "headlineFault", entities: ["HL"] });
    if (fixtures.pmDegraded) descriptors.push({ id: "pmDegraded", entities: ["PM31"] });
  } else if (prevAlarms && typeof prevAlarms === "object" && Array.isArray(ownProp(prevAlarms, "queue"))) {
    const prevQueue = ownProp(prevAlarms, "queue");
    const seenSensor = Object.create(null);
    for (let i = 0; i < prevQueue.length; i++) {
      const al = prevQueue[i];
      if (!al || typeof al !== "object") continue;
      const id = safeString(ownProp(al, "id"), "").trim();
      if (!id || seenSensor[id] || !Object.hasOwn(ALARM_CATALOG, id)) continue;
      const meta = ALARM_CATALOG[id];
      if (meta.category !== "SENSOR") continue;
      seenSensor[id] = true;
      const rawEnts = ownProp(al, "entities");
      const entities = [];
      if (Array.isArray(rawEnts)) {
        for (let e = 0; e < rawEnts.length; e++) {
          const s = safeString(rawEnts[e], "");
          if (s) entities.push(s);
        }
      }
      descriptors.push({ id, entities });
    }
  }

  if (state.anchorWatch.enabled && state.anchorWatch.dragging) {
    descriptors.push({ id: "anchorWatch", entities: ["ANCHOR"] });
  }
  if (state.watchAlarm.enabled && state.watchAlarm.expired) {
    descriptors.push({ id: "watchFreeze", entities: ["WATCH_0"] });
  }

  return descriptors;
}

/* ========================================================================== *
 * 5. ARPA Acquisition, Cancellation & Reference Target Toggle
 * ========================================================================== */

function allocateLowestArpaSlot(arpaTargets) {
  const used = Object.create(null);
  for (let i = 0; i < arpaTargets.length; i++) {
    const t = arpaTargets[i];
    const n = finiteNum(ownProp(t, "targetNumber"), parseTargetNumberFromId(ownProp(t, "targetId")));
    if (n !== null) {
      const slotNum = roundInt(n);
      if (slotNum >= 1 && slotNum <= FAR2127_RADAR_SPECS.maxArpaTargets) {
        used[slotNum] = true;
      }
    }
  }
  for (let num = 1; num <= FAR2127_RADAR_SPECS.maxArpaTargets; num++) {
    if (!used[num]) return num;
  }
  return null;
}

function createInitialArpaTrack({
  targetNumber,
  contact,
  ownship,
  hdgValid,
  acquisitionType,
  azZoneId,
  simTick,
  vectorMode,
  vectorTimeMin,
}) {
  const targetId = formatTargetId(targetNumber);
  let rvxKn = 0;
  let rvyKn = 0;
  let trueSogKn = 0;
  let trueCogDeg = 0;
  if (contact.sogKn !== null && contact.cogDeg !== null && ownship) {
    const ovx = ownship.sogKn * Math.sin(ownship.cogDeg * DEG_TO_RAD);
    const ovy = ownship.sogKn * Math.cos(ownship.cogDeg * DEG_TO_RAD);
    const tvx = contact.sogKn * Math.sin(contact.cogDeg * DEG_TO_RAD);
    const tvy = contact.sogKn * Math.cos(contact.cogDeg * DEG_TO_RAD);
    rvxKn = round4(tvx - ovx);
    rvyKn = round4(tvy - ovy);
    trueSogKn = round3(contact.sogKn);
    trueCogDeg = roundDeg360_3(contact.cogDeg);
  }
  return {
    targetNumber,
    targetId,
    sourceId: contact.sourceId,
    mmsi: contact.mmsi,
    isBuoy: contact.isBuoy === true,
    name: contact.name,
    status: "acquiring",
    stabilized: false,
    acqTicks: 0,
    missTicks: 0,
    lostAcked: false,
    acquisitionType: acquisitionType === "A" ? "A" : "M",
    azZoneId: acquisitionType === "A" ? (azZoneId || null) : null,
    referenceTarget: false,
    isRef: false,
    dangerous: false,
    ttOrigDangerous: false,
    aisOrigDangerous: false,
    fused: false,
    fusedWithMmsi: null,
    fusionBadge: null,
    lat: contact.lat,
    lon: contact.lon,
    dxNm: round4(contact.dxNm),
    dyNm: round4(contact.dyNm),
    rangeNm: contact.rangeNm,
    bearingDeg: hdgValid ? contact.bearingDeg : null,
    relBearingDeg: contact.relBearingDeg,
    bearingRef: hdgValid ? "T" : "R",
    courseRef: "R",
    cogDeg: null,
    sogKn: null,
    trueCogDeg,
    trueSogKn,
    relCourseDeg: null,
    relSpeedKn: null,
    rvxKn,
    rvyKn,
    cpaNm: null,
    tcpaMin: null,
    bcrNm: null,
    bctMin: null,
    vector: makeVectorObj(vectorMode, vectorTimeMin, false, contact.dxNm, contact.dyNm, 0, 0),
    pastPositions: [],
    pastPosHistory: [],
    lastPastPosTick: null,
    lastSeenTick: simTick,
    rcsSqm: contact.rcsSqm,
  };
}

export function acquireFar2127ArpaTarget(state, worldState, params = {}) {
  const cur = normalizeState(state);
  const p = params && typeof params === "object" ? params : {};
  const radarState = ownProp(p, "radarState");
  const hasExplicitFixtures = Boolean(
    (ownProp(p, "fixtures") && typeof ownProp(p, "fixtures") === "object") ||
    (radarState && typeof radarState === "object" && ownProp(radarState, "fixtures") && typeof ownProp(radarState, "fixtures") === "object")
  );
  const fixtures = resolveFixtures(ownProp(p, "fixtures"), radarState);
  const maritimeBus = ownProp(p, "maritimeBus");
  const scenario = ownProp(p, "scenario");
  const acqType = ownProp(p, "acquisitionType") === "A" ? "A" : "M";
  const azZoneId = acqType === "A" ? safeString(ownProp(p, "azZoneId"), "") || null : null;
  const simTick = truncInt(
    ownProp(p, "simTick"),
    finiteNum(worldState && ownProp(worldState, "simTick"), cur.lastSimTick)
  );

  if (!isRadarTransmitting(radarState) || fixtures.triggerFault || fixtures.videoFault || fixtures.azimuthFault) {
    return {
      state: cur,
      ok: false,
      target: null,
      targetId: null,
      reason: "RADAR_NOT_TRANSMITTING",
      statusCue: "STBY",
      alarmId: null,
    };
  }

  const effectiveRadarGain = resolveEffectiveRadarGain(radarState);
  const explicitRadarRangeNm = radarState && typeof radarState === "object"
    ? finiteNum(ownProp(radarState, "rangeNm"), null)
    : null;
  const signalPeakLevel = finiteNum(
    ownProp(p, "signalPeakLevel"),
    radarState && typeof radarState === "object" ? finiteNum(ownProp(radarState, "signalPeakLevel"), null) : null
  );
  if ((effectiveRadarGain !== null && effectiveRadarGain <= 0) || (signalPeakLevel !== null && signalPeakLevel <= 0)) {
    return {
      state: cur,
      ok: false,
      target: null,
      targetId: null,
      reason: "NO_ECHO",
      statusCue: "NO ECHO",
      alarmId: null,
    };
  }

  const ownship = sanitizeOwnship(worldState && ownProp(worldState, "ownship"))
    || sanitizeOwnship(maritimeBus && ownProp(maritimeBus, "ownship"))
    || cur.lastOwnship;
  if (!ownship) {
    return {
      state: cur,
      ok: false,
      target: null,
      targetId: null,
      reason: "NO_ECHO",
      statusCue: "NO ECHO",
      alarmId: null,
    };
  }

  const acqFaultFlags = inferFaultFlagsFromAlarms(cur.alarms, hasExplicitFixtures ? fixtures : null);
  const hdgValid = !acqFaultFlags.headingSensorFault && (hasExplicitFixtures || cur.hdgValid) && ownship.hdgDeg !== null;
  const shadowedMap = buildShadowedMap(ownProp(p, "shadowedTargetIds"));
  const visiblePeakInfo = buildVisiblePeakMap(ownProp(p, "visibleContacts"));
  const blindSectors = extractBlindSectors(radarState, scenario);

  const index = buildRadarContactIndex({
    ownship,
    worldState,
    maritimeBus,
    scenario,
    buoys: ownProp(p, "buoys"),
    shadowedMap,
    visiblePeakInfo,
    blindSectors,
    hdgValid,
  });

  let matched = null;
  const rawExplicitId = safeString(
    ownProp(p, "targetId") ?? ownProp(p, "contactId") ?? ownProp(p, "sourceId") ?? ownProp(p, "mmsi"),
    ""
  ).trim();

  if (rawExplicitId) {
    const norm = canonicalizeContactKey(rawExplicitId);
    matched = index.byKey[norm.raw] || index.byKey[norm.contactId] || index.byKey[norm.mmsi] || null;
  } else {
    let cursorDx = finiteNum(ownProp(p, "dxNm"), null);
    let cursorDy = finiteNum(ownProp(p, "dyNm"), null);
    if (cursorDx === null || cursorDy === null) {
      const cLat = finiteNum(ownProp(p, "lat"), null);
      const cLon = finiteNum(ownProp(p, "lon"), null);
      if (cLat !== null && cLon !== null) {
        const off = tangentPlaneOffsetNm(ownship.lat, ownship.lon, cLat, cLon);
        cursorDx = off.dxNm;
        cursorDy = off.dyNm;
      } else {
        const cRng = finiteNum(ownProp(p, "rangeNm"), null);
        const cBrg = finiteNum(ownProp(p, "bearingDeg"), null);
        if (cRng !== null && cRng >= 0 && cBrg !== null) {
          const brgTrue = ownProp(p, "bearingRef") === "R"
            ? normalizeDeg360(cBrg + (ownship.hdgDeg !== null ? ownship.hdgDeg : (ownship.cogDeg !== null ? ownship.cogDeg : 0)))
            : normalizeDeg360(cBrg);
          const rad = brgTrue * DEG_TO_RAD;
          cursorDx = cRng * Math.sin(rad);
          cursorDy = cRng * Math.cos(rad);
        }
      }
    }
    if (cursorDx !== null && cursorDy !== null) {
      const captureRadiusNm = Math.max(0.05, finiteNum(ownProp(p, "captureRadiusNm"), 1.0));
      let bestDist = captureRadiusNm + 1e-9;
      for (let i = 0; i < index.list.length; i++) {
        const c = index.list[i];
        if (!c.radarVisible || c.rcsSqm <= 0) continue;
        if (
          visiblePeakInfo.hasVisibleFeed &&
          !c.shadowed &&
          !c.inBlindSector &&
          !isContactVisibleInFeed(c, visiblePeakInfo, {
            minPeakLevel: null,
            maxRangeNm: explicitRadarRangeNm,
            effectiveRadarGain,
            signalPeakLevel,
          })
        ) {
          continue;
        }
        const d = Math.hypot(c.dxNm - cursorDx, c.dyNm - cursorDy);
        if (d < bestDist || (Math.abs(d - bestDist) <= 1e-9 && matched && compareAscii(c.sourceId, matched.sourceId) < 0)) {
          bestDist = d;
          matched = c;
        }
      }
    }
  }

  if (!matched || !matched.radarVisible || matched.rcsSqm <= 0) {
    return {
      state: cur,
      ok: false,
      target: null,
      targetId: null,
      reason: "NO_ECHO",
      statusCue: "NO ECHO",
      alarmId: null,
    };
  }

  if (matched.shadowed || matched.inBlindSector) {
    return {
      state: cur,
      ok: false,
      target: null,
      targetId: null,
      reason: "SHADOWED",
      statusCue: "NO ECHO",
      alarmId: null,
    };
  }

  if (matched.rawRangeNm > FAR2127_RADAR_SPECS.maxArpaRangeNm + 1e-9) {
    return {
      state: cur,
      ok: false,
      target: null,
      targetId: null,
      reason: "OUT_OF_RANGE",
      statusCue: "OUT OF RANGE",
      alarmId: null,
    };
  }

  if (
    visiblePeakInfo.hasVisibleFeed &&
    !isContactVisibleInFeed(matched, visiblePeakInfo, {
      minPeakLevel: null,
      maxRangeNm: explicitRadarRangeNm,
      effectiveRadarGain,
      signalPeakLevel,
    })
  ) {
    return {
      state: cur,
      ok: false,
      target: null,
      targetId: null,
      reason: "NO_ECHO",
      statusCue: "NO ECHO",
      alarmId: null,
    };
  }

  for (let i = 0; i < cur.arpaTargets.length; i++) {
    const existing = cur.arpaTargets[i];
    if (
      ownProp(existing, "sourceId") === matched.sourceId ||
      (matched.mmsi && ownProp(existing, "mmsi") === matched.mmsi)
    ) {
      return {
        state: cur,
        ok: false,
        target: existing,
        targetId: safeString(ownProp(existing, "targetId"), "") || null,
        reason: "ALREADY_TRACKED",
        statusCue: "ALREADY TRACKED",
        alarmId: null,
      };
    }
  }

  if (cur.arpaTargets.length >= FAR2127_RADAR_SPECS.maxArpaTargets) {
    const isAuto = acqType === "A";
    const alarmId = isAuto ? "ttFullAuto" : "ttFullMan";
    const statusCue = isAuto ? "TARGET FULL (AUTO)" : "TARGET FULL (MAN)";
    const reason = isAuto ? "TARGET_FULL_AUTO" : "TARGET_FULL_MAN";
    const nextState = {
      ...cur,
      lastOwnship: ownship,
      targetFullMan: isAuto ? cur.targetFullMan : true,
      targetFullAuto: isAuto ? true : cur.targetFullAuto,
      capacityStatus: "TARGET-FULL",
      lastCapacityCue: statusCue,
    };
    const descriptors = buildActiveAlarmDescriptorsFromState(
      nextState,
      hasExplicitFixtures ? fixtures : null,
      cur.alarms
    );
    nextState.alarms = buildPriorityAlarms(cur.alarms, descriptors, simTick);
    return {
      state: nextState,
      ok: false,
      target: null,
      targetId: null,
      reason,
      statusCue,
      alarmId,
    };
  }

  const slot = allocateLowestArpaSlot(cur.arpaTargets);
  const newTarget = createInitialArpaTrack({
    targetNumber: slot,
    contact: matched,
    ownship,
    hdgValid,
    acquisitionType: acqType,
    azZoneId,
    simTick,
    vectorMode: cur.effectiveVectorMode,
    vectorTimeMin: cur.vectorTimeMin,
  });

  const nextTargets = [...cur.arpaTargets, newTarget].sort((a, b) => {
    const na = finiteNum(ownProp(a, "targetNumber"), parseTargetNumberFromId(ownProp(a, "targetId")) ?? 999);
    const nb = finiteNum(ownProp(b, "targetNumber"), parseTargetNumberFromId(ownProp(b, "targetId")) ?? 999);
    return na - nb;
  });
  const atCap = nextTargets.length >= FAR2127_RADAR_SPECS.maxArpaTargets;
  const nextState = {
    ...cur,
    lastOwnship: ownship,
    arpaTargets: nextTargets,
    capacityStatus: atCap ? "TARGET-FULL" : null,
  };
  return {
    state: nextState,
    ok: true,
    target: newTarget,
    targetId: newTarget.targetId,
    reason: null,
    statusCue: null,
    alarmId: null,
  };
}

function computeAisTargetVectorForState(a, aisState, effectiveVectorMode, vectorTimeMin, ownship) {
  const isLost = ownProp(a, "lost") === true || aisState === "LOST";
  const rangeNm = finiteNum(ownProp(a, "rangeNm"), null);
  const dxNm = finiteNum(ownProp(a, "dxNm"), 0);
  const dyNm = finiteNum(ownProp(a, "dyNm"), 0);
  const mode = effectiveVectorMode === "TRUE" ? "TRUE" : "REL";
  const sog = finiteNum(ownProp(a, "sogKn"), null);
  const cog = finiteNum(ownProp(a, "cogDeg"), null);
  const validVectorKinematics = rangeNm !== null && sog !== null && cog !== null;
  const showVec = Boolean(vectorTimeMin > 0 && !isLost && aisState !== "SLEEPING" && validVectorKinematics);
  if (!showVec) {
    return makeVectorObj(mode, vectorTimeMin, false, dxNm, dyNm, 0, 0);
  }
  const tvx = Math.max(0, sog) * Math.sin(normalizeDeg360(cog) * DEG_TO_RAD);
  const tvy = Math.max(0, sog) * Math.cos(normalizeDeg360(cog) * DEG_TO_RAD);
  let vx = tvx;
  let vy = tvy;
  if (mode === "REL" && ownship) {
    const ovx = ownship.sogKn * Math.sin(normalizeDeg360(ownship.cogDeg) * DEG_TO_RAD);
    const ovy = ownship.sogKn * Math.cos(normalizeDeg360(ownship.cogDeg) * DEG_TO_RAD);
    vx = tvx - ovx;
    vy = tvy - ovy;
  }
  return makeVectorObj(mode, vectorTimeMin, true, dxNm, dyNm, vx, vy);
}

function restoreUnfusedAisTarget(a, actMap, vectorTimeMin, effectiveVectorMode, ownship, sleptMap = null) {
  const mmsi = safeString(ownProp(a, "mmsi"), "");
  const dangerous = isAisOwnDangerous(a);
  const selected = ownProp(a, "selected") === true;
  const lost = ownProp(a, "lost") === true || safeString(ownProp(a, "aisState"), "") === "LOST";
  const activated = Boolean(
    ((mmsi && actMap && actMap[mmsi]) && !(mmsi && sleptMap && sleptMap[mmsi])) ||
    selected ||
    dangerous
  );
  let aisState = "SLEEPING";
  if (lost) aisState = "LOST";
  else if (dangerous) aisState = "DANGEROUS";
  else if (selected) aisState = "SELECTED";
  else if (activated) aisState = "ACTIVATED";
  const vector = computeAisTargetVectorForState(a, aisState, effectiveVectorMode, vectorTimeMin, ownship);
  const keepPast = !lost && (activated || selected || dangerous);
  return {
    ...a,
    fused: false,
    fusedWithTargetId: null,
    fusionBadge: null,
    dangerous,
    aisOrigDangerous: dangerous,
    activated,
    aisState,
    vector,
    ...(keepPast ? {} : { pastPositions: [] }),
  };
}

function deriveOwnSpeedValid({
  speedSource,
  hdgValid,
  ownship = null,
  refSolution = null,
  manualSpeedKn = 0,
  faultFlags = null,
  requireOwnship = false,
}) {
  if (!hdgValid) return false;
  if (requireOwnship && !ownship) return false;
  const speedFault = Boolean(faultFlags && ownProp(faultFlags, "speedSensorFault") === true);
  const gpsFault = Boolean(faultFlags && ownProp(faultFlags, "gpsSensorFault") === true);
  if (speedSource === "LOG") {
    if (speedFault) return false;
    return ownship ? finiteNum(ownProp(ownship, "stwKn"), null) !== null : true;
  }
  if (speedSource === "BT") {
    if (speedFault) return false;
    return ownship ? finiteNum(ownProp(ownship, "sogKn"), null) !== null : true;
  }
  if (speedSource === "GPS") {
    if (gpsFault) return false;
    return ownship ? finiteNum(ownProp(ownship, "sogKn"), null) !== null : true;
  }
  if (speedSource === "REF") {
    return Boolean(refSolution && typeof refSolution === "object" && ownProp(refSolution, "valid") === true);
  }
  if (speedSource === "MAN") {
    return finiteNum(manualSpeedKn, null) !== null;
  }
  return false;
}

function computeRefDerivedSpeedAndVector(cur, nextRefSolution) {
  const faultFlags = inferFaultFlagsFromAlarms(cur.alarms, null);
  const ownSpeedValid = cur.speedSource === "REF"
    ? deriveOwnSpeedValid({
      speedSource: "REF",
      hdgValid: cur.hdgValid && !faultFlags.headingSensorFault,
      ownship: cur.lastOwnship,
      refSolution: nextRefSolution,
      manualSpeedKn: cur.manualSpeedKn,
      faultFlags,
      requireOwnship: false,
    })
    : cur.ownSpeedValid;
  const effectiveVectorMode = (cur.vectorMode === "TRUE" && cur.hdgValid && ownSpeedValid)
    ? "TRUE"
    : "REL";
  return { ownSpeedValid, effectiveVectorMode };
}

function computeOwnshipVelocityEstimate(state, ownship, refSolution, hdgValid, ownSpeedValid) {
  if (!hdgValid || !ownSpeedValid) {
    return { ownVxEst: 0, ownVyEst: 0, valid: false };
  }
  if (state.speedSource === "REF") {
    const sol = refSolution || state.refSolution;
    if (!sol || typeof sol !== "object" || ownProp(sol, "valid") !== true) {
      return { ownVxEst: 0, ownVyEst: 0, valid: false };
    }
    return {
      ownVxEst: finiteNum(ownProp(sol, "ownVxKn"), 0),
      ownVyEst: finiteNum(ownProp(sol, "ownVyKn"), 0),
      valid: true,
    };
  }
  if (!ownship || ownship.hdgDeg === null) {
    return { ownVxEst: 0, ownVyEst: 0, valid: false };
  }
  const ownCogRad = normalizeDeg360(ownship.cogDeg) * DEG_TO_RAD;
  const ownTrueVx = ownship.sogKn * Math.sin(ownCogRad);
  const ownTrueVy = ownship.sogKn * Math.cos(ownCogRad);
  const hRad = normalizeDeg360(ownship.hdgDeg) * DEG_TO_RAD;
  const setRad = normalizeDeg360(state.setDeg) * DEG_TO_RAD;
  const driftVx = state.driftKn * Math.sin(setRad);
  const driftVy = state.driftKn * Math.cos(setRad);
  if (state.speedSource === "LOG") {
    return {
      ownVxEst: ownship.stwKn * Math.sin(hRad) + driftVx,
      ownVyEst: ownship.stwKn * Math.cos(hRad) + driftVy,
      valid: true,
    };
  }
  if (state.speedSource === "BT" || state.speedSource === "GPS") {
    return { ownVxEst: ownTrueVx, ownVyEst: ownTrueVy, valid: true };
  }
  if (state.speedSource === "MAN") {
    return {
      ownVxEst: state.manualSpeedKn * Math.sin(hRad) + driftVx,
      ownVyEst: state.manualSpeedKn * Math.cos(hRad) + driftVy,
      valid: true,
    };
  }
  return { ownVxEst: 0, ownVyEst: 0, valid: false };
}

function inferFaultFlagsFromAlarms(alarms, fixtures = null) {
  if (fixtures && typeof fixtures === "object") {
    return {
      headingSensorFault: ownProp(fixtures, "headingSensorFault") === true,
      speedSensorFault: ownProp(fixtures, "speedSensorFault") === true,
      gpsSensorFault: ownProp(fixtures, "gpsSensorFault") === true,
      aisFeedFault: ownProp(fixtures, "aisFeedFault") === true,
      headlineFault: ownProp(fixtures, "headlineFault") === true,
    };
  }
  const out = {
    headingSensorFault: false,
    speedSensorFault: false,
    gpsSensorFault: false,
    aisFeedFault: false,
    headlineFault: false,
  };
  const q = alarms && typeof alarms === "object" ? ownProp(alarms, "queue") : null;
  if (Array.isArray(q)) {
    for (let i = 0; i < q.length; i++) {
      const al = q[i];
      if (!al || typeof al !== "object") continue;
      const id = safeString(ownProp(al, "id"), "");
      if (id === "hdgFault") out.headingSensorFault = true;
      else if (id === "spdFault") out.speedSensorFault = true;
      else if (id === "gpsFault") out.gpsSensorFault = true;
      else if (id === "aisFault") out.aisFeedFault = true;
      else if (id === "headlineFault") out.headlineFault = true;
    }
  }
  return out;
}

function projectFusionPair(pair, tt, ais, priority) {
  const ttOrigDangerous = ownProp(tt, "ttOrigDangerous") === true;
  const aisOrigDangerous = ownProp(ais, "aisOrigDangerous") === true;
  const fusedDangerous = Boolean(ttOrigDangerous || aisOrigDangerous);
  const useAis = priority === "AIS";
  const ttRange = ownProp(tt, "rangeNm") ?? null;
  const aisRange = ownProp(ais, "rangeNm") ?? null;
  const ttBrg = ownProp(tt, "bearingDeg") ?? null;
  const aisBrg = ownProp(ais, "bearingDeg") ?? null;
  const ttSog = ownProp(tt, "sogKn") ?? null;
  const aisSog = ownProp(ais, "sogKn") ?? null;
  const ttCog = ownProp(tt, "cogDeg") ?? null;
  const aisCog = ownProp(ais, "cogDeg") ?? null;
  const ttCpa = ownProp(tt, "cpaNm") ?? null;
  const aisCpa = ownProp(ais, "cpaNm") ?? null;
  const ttTcpa = ownProp(tt, "tcpaMin") ?? null;
  const aisTcpa = ownProp(ais, "tcpaMin") ?? null;
  const ttBcr = ownProp(tt, "bcrNm") ?? null;
  const aisBcr = ownProp(ais, "bcrNm") ?? null;
  const ttBct = ownProp(tt, "bctMin") ?? null;
  const aisBct = ownProp(ais, "bctMin") ?? null;
  return {
    ...pair,
    displaySource: priority,
    dangerous: fusedDangerous,
    ttDangerous: ttOrigDangerous,
    aisDangerous: aisOrigDangerous,
    ttCpaNm: ttCpa,
    ttTcpaMin: ttTcpa,
    aisCpaNm: aisCpa,
    aisTcpaMin: aisTcpa,
    name: useAis ? (safeString(ownProp(ais, "name"), "") || safeString(ownProp(tt, "name"), "")) : (safeString(ownProp(tt, "name"), "") || safeString(ownProp(ais, "name"), "")),
    rangeNm: useAis && aisRange !== null ? aisRange : ttRange,
    bearingDeg: useAis && aisBrg !== null ? aisBrg : ttBrg,
    sogKn: useAis && aisSog !== null ? aisSog : ttSog,
    cogDeg: useAis && aisCog !== null ? aisCog : ttCog,
    cpaNm: useAis && aisCpa !== null ? aisCpa : ttCpa,
    tcpaMin: useAis && aisTcpa !== null ? aisTcpa : ttTcpa,
    bcrNm: useAis && aisBcr !== null ? aisBcr : ttBcr,
    bctMin: useAis && aisBct !== null ? aisBct : ttBct,
  };
}

function computeAisScaledOutline(scaledSymbolOn, radarRangeNm, lengthM, beamM, rangeNm) {
  return Boolean(
    scaledSymbolOn &&
    radarRangeNm <= 1.5 + 1e-9 &&
    lengthM > 0 &&
    beamM > 0 &&
    rangeNm !== null &&
    rangeNm <= radarRangeNm + 1e-9
  );
}

function buildFusedPairMembers(tt, ais, vectorCtx = null) {
  const ttOrigDangerous = isTtOwnDangerous(tt);
  const aisOrigDangerous = isAisOwnDangerous(ais);
  // MANDATORY SAFETY INVARIANT: Never drop a collision alarm from EITHER TT or AIS
  const fusedDangerous = Boolean(ttOrigDangerous || aisOrigDangerous);
  const aisMmsi = safeString(ownProp(ais, "mmsi"), "");
  const ttId = safeString(ownProp(tt, "targetId"), "");

  const fusedTt = {
    ...tt,
    fused: true,
    fusedWithMmsi: aisMmsi || null,
    fusionBadge: "[FUSION]",
    dangerous: fusedDangerous,
    ttOrigDangerous,
    aisOrigDangerous,
  };

  const prevAisState = safeString(ownProp(ais, "aisState"), "SLEEPING");
  const isLost = ownProp(ais, "lost") === true || prevAisState === "LOST";
  const nextAisState = isLost ? "LOST" : (fusedDangerous ? "DANGEROUS" : prevAisState);
  let nextVector = ownProp(ais, "vector");
  if (
    vectorCtx &&
    nextAisState === "DANGEROUS" &&
    (nextAisState !== prevAisState || !(nextVector && ownProp(nextVector, "visible") === true && vectorCtx.vectorTimeMin > 0))
  ) {
    nextVector = computeAisTargetVectorForState(
      ais,
      nextAisState,
      vectorCtx.effectiveVectorMode,
      vectorCtx.vectorTimeMin,
      vectorCtx.ownship
    );
  }

  const fusedAis = {
    ...ais,
    fused: true,
    fusedWithTargetId: ttId || null,
    fusionBadge: "[FUSION]",
    dangerous: fusedDangerous,
    aisState: nextAisState,
    aisOrigDangerous,
    ...(nextVector !== undefined
      ? { vector: nextVector }
      : (vectorCtx
        ? {
          vector: computeAisTargetVectorForState(
            ais,
            nextAisState,
            vectorCtx.effectiveVectorMode,
            vectorCtx.vectorTimeMin,
            vectorCtx.ownship
          ),
        }
        : {})),
  };

  return { fusedTt, fusedAis };
}

function associateFusionPairs(arpaTargetsIn, aisTargetsIn, fusionConfig, vectorCtx = null) {
  const arpaTargets = arpaTargetsIn.slice();
  const aisTargets = aisTargetsIn.slice();
  const fusionPairs = [];
  if (arpaTargets.length === 0 || aisTargets.length === 0) {
    return { arpaTargets, aisTargets, fusionPairs };
  }

  const buckets = new Array(36);
  for (let b = 0; b < 36; b++) buckets[b] = [];
  for (let j = 0; j < aisTargets.length; j++) {
    const a = aisTargets[j];
    const aMmsi = a ? safeString(ownProp(a, "mmsi"), "") : "";
    const aRange = a ? finiteNum(ownProp(a, "rangeNm"), null) : null;
    const aBrg = a ? finiteNum(ownProp(a, "bearingDeg"), null) : null;
    if (!a || !aMmsi || ownProp(a, "lost") === true || aRange === null || aBrg === null) continue;
    const bucketIdx = Math.floor(normalizeDeg360(aBrg) / 10) % 36;
    buckets[bucketIdx].push(j);
  }

  const gR = fusionConfig.rangeGateNm;
  const gB = fusionConfig.bearingGateDeg;
  const gS = fusionConfig.speedGateKn;
  const gC = fusionConfig.courseGateDeg;
  const bucketSpan = Math.floor(gB / 10) + 1;
  const candidates = [];

  for (let i = 0; i < arpaTargets.length; i++) {
    const tt = arpaTargets[i];
    const ttId = tt ? safeString(ownProp(tt, "targetId"), "") : "";
    const ttRange = tt ? finiteNum(ownProp(tt, "rangeNm"), null) : null;
    const ttBrg = tt ? finiteNum(ownProp(tt, "bearingDeg"), null) : null;
    if (!tt || !ttId || ownProp(tt, "status") !== "tracking" || ttRange === null || ttBrg === null) continue;
    const centerBucket = Math.floor(normalizeDeg360(ttBrg) / 10) % 36;
    const seenAisIdx = Object.create(null);

    for (let off = -bucketSpan; off <= bucketSpan; off++) {
      const bIdx = (((centerBucket + off) % 36) + 36) % 36;
      const bucket = buckets[bIdx];
      for (let k = 0; k < bucket.length; k++) {
        const j = bucket[k];
        if (seenAisIdx[j]) continue;
        seenAisIdx[j] = true;
        const ais = aisTargets[j];
        const aisMmsi = safeString(ownProp(ais, "mmsi"), "");

        const dR = Math.abs(ttRange - ais.rangeNm);
        if (dR > gR + 1e-9) continue;
        const dB = Math.abs(normalizeSignedDeg180(ttBrg - ais.bearingDeg));
        if (dB > gB + 1e-9) continue;

        const ttSpd = ownProp(tt, "sogKn");
        const ttCse = ownProp(tt, "cogDeg");
        const aisSpd = ownProp(ais, "sogKn");
        const aisCse = ownProp(ais, "cogDeg");
        const dS = (Number.isFinite(ttSpd) && Number.isFinite(aisSpd))
          ? Math.abs(ttSpd - aisSpd)
          : 0;
        if (dS > gS + 1e-9) continue;

        const maxSpd = Math.max(finiteNum(ttSpd, 0), finiteNum(aisSpd, 0));
        const dC = (maxSpd >= 0.5 && Number.isFinite(ttCse) && Number.isFinite(aisCse))
          ? Math.abs(normalizeSignedDeg180(ttCse - aisCse))
          : 0;
        if (dC > gC + 1e-9) continue;

        const score = round6((dR / gR) ** 2 + (dB / gB) ** 2 + (dS / gS) ** 2 + (dC / gC) ** 2);
        candidates.push({ ttIdx: i, aisIdx: j, score, targetId: ttId, mmsi: aisMmsi });
      }
    }
  }

  candidates.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    const cmpT = compareAscii(a.targetId, b.targetId);
    if (cmpT !== 0) return cmpT;
    return compareAscii(a.mmsi, b.mmsi);
  });

  const usedTt = Object.create(null);
  const usedAis = Object.create(null);

  for (let c = 0; c < candidates.length; c++) {
    const cand = candidates[c];
    if (usedTt[cand.ttIdx] || usedAis[cand.aisIdx]) continue;
    usedTt[cand.ttIdx] = true;
    usedAis[cand.aisIdx] = true;

    const tt = arpaTargets[cand.ttIdx];
    const ais = aisTargets[cand.aisIdx];
    const { fusedTt, fusedAis } = buildFusedPairMembers(tt, ais, vectorCtx);
    arpaTargets[cand.ttIdx] = fusedTt;
    aisTargets[cand.aisIdx] = fusedAis;

    fusionPairs.push(projectFusionPair({
      id: `${cand.targetId}+${cand.mmsi}`,
      targetId: cand.targetId,
      mmsi: cand.mmsi,
      badge: "[FUSION]",
      score: round4(cand.score),
    }, fusedTt, fusedAis, fusionConfig.priority));
  }

  return { arpaTargets, aisTargets, fusionPairs };
}

function reprojectTargetPastPositionsList(
  arpaTargets,
  aisTargets,
  { pastPosnInterval, pastPosnPoints, effectivePastPosnMode, ownship }
) {
  const pastIntervalSec = Object.hasOwn(PAST_POSN_INTERVAL_SECONDS, pastPosnInterval)
    ? PAST_POSN_INTERVAL_SECONDS[pastPosnInterval]
    : 0;

  const nextArpaTargets = arpaTargets.map((t) => {
    if (!t || typeof t !== "object") return t;
    const isLost = ownProp(t, "status") === "lost";
    const rawHist = ownProp(t, "pastPosHistory");
    if (isLost || pastIntervalSec <= 0) {
      return { ...t, pastPositions: [] };
    }
    if (rawHist === undefined) return t;
    const hist = sanitizePastHistory(rawHist);
    return {
      ...t,
      pastPositions: projectPastPositions(hist, pastPosnPoints, effectivePastPosnMode, ownship, pastIntervalSec),
    };
  });

  const nextAisTargets = aisTargets.map((a) => {
    if (!a || typeof a !== "object") return a;
    const isLost = ownProp(a, "lost") === true || safeString(ownProp(a, "aisState"), "") === "LOST";
    const activeForPast = Boolean(
      ownProp(a, "activated") === true ||
      ownProp(a, "selected") === true ||
      isAisOwnDangerous(a)
    );
    const hasRange = finiteNum(ownProp(a, "rangeNm"), null) !== null;
    if (isLost || !activeForPast || !hasRange || pastIntervalSec <= 0) {
      return { ...a, pastPositions: [] };
    }
    const rawHist = ownProp(a, "pastPosHistory");
    if (rawHist === undefined) return a;
    const hist = sanitizePastHistory(rawHist);
    return {
      ...a,
      pastPositions: projectPastPositions(hist, pastPosnPoints, effectivePastPosnMode, ownship, pastIntervalSec),
    };
  });

  return { arpaTargets: nextArpaTargets, aisTargets: nextAisTargets };
}

export function reprojectFar2127PastPositions(state, patch = {}) {
  const cur = normalizeState(state);
  const p = patch && typeof patch === "object" ? patch : {};
  const nextInterval = ownProp(p, "pastPosnInterval") !== undefined
    ? parsePastPosnInterval(ownProp(p, "pastPosnInterval"), cur.pastPosnInterval)
    : cur.pastPosnInterval;
  const nextPoints = ownProp(p, "pastPosnPoints") !== undefined
    ? parsePastPosnPoints(ownProp(p, "pastPosnPoints"), cur.pastPosnPoints)
    : cur.pastPosnPoints;
  const nextMode = ownProp(p, "pastPosnMode") !== undefined
    ? (safeString(ownProp(p, "pastPosnMode"), "").toUpperCase() === "TRUE" ? "TRUE" : "REL")
    : cur.pastPosnMode;
  const ownship = sanitizeOwnship(ownProp(p, "ownship")) || cur.lastOwnship;
  const hdgValid = ownProp(p, "hdgValid") !== undefined ? ownProp(p, "hdgValid") === true : cur.hdgValid;
  const ownSpeedValid = ownProp(p, "ownSpeedValid") !== undefined ? ownProp(p, "ownSpeedValid") === true : cur.ownSpeedValid;
  const effectivePastPosnMode = (nextMode === "TRUE" && hdgValid && ownSpeedValid) ? "TRUE" : "REL";

  const projected = reprojectTargetPastPositionsList(cur.arpaTargets, cur.ais.targets, {
    pastPosnInterval: nextInterval,
    pastPosnPoints: nextPoints,
    effectivePastPosnMode,
    ownship,
  });

  return {
    ...cur,
    pastPosnInterval: nextInterval,
    pastPosnPoints: nextPoints,
    pastPosnMode: nextMode,
    arpaTargets: projected.arpaTargets,
    ais: {
      ...cur.ais,
      targets: projected.aisTargets,
    },
  };
}

function syncTargetsToSpeedAndVectorMode(state, ownshipInput = null, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const prevAlarms = ownProp(opts, "prevAlarms") ?? state.alarms;
  const rawFixtures = ownProp(opts, "fixtures");
  const alarmFixtures = rawFixtures && typeof rawFixtures === "object" ? rawFixtures : null;
  const faultFlags = inferFaultFlagsFromAlarms(prevAlarms, alarmFixtures);
  const ownship = sanitizeOwnship(ownshipInput) || state.lastOwnship;
  const hdgValid = state.hdgValid === true && !faultFlags.headingSensorFault;
  const ownSpeedValid = state.ownSpeedValid === true && hdgValid;
  const effVecMode = (state.vectorMode === "TRUE" && hdgValid && ownSpeedValid) ? "TRUE" : "REL";
  const effectivePastPosnMode = (state.pastPosnMode === "TRUE" && hdgValid && ownSpeedValid) ? "TRUE" : "REL";
  const velEst = computeOwnshipVelocityEstimate(state, ownship, state.refSolution, hdgValid, ownSpeedValid);
  const ownVxEst = velEst.ownVxEst;
  const ownVyEst = velEst.ownVyEst;
  const trueAllowed = Boolean(hdgValid && ownSpeedValid);
  const effectiveFeedActive = alarmFixtures !== null
    ? !faultFlags.aisFeedFault
    : (state.ais.feedActive && !faultFlags.aisFeedFault);

  const sensorCpaInvalid = Boolean(!hdgValid || faultFlags.gpsSensorFault || !ownSpeedValid);
  const noCpaTcpaWarning = Boolean(sensorCpaInvalid || !state.ais.cpaAlarmOn);
  const cpaAlarmCue = noCpaTcpaWarning ? "NO CPA/TCPA FOR AIS" : null;

  const ownshipVector = makeVectorObj(
    effVecMode,
    state.vectorTimeMin,
    effVecMode === "TRUE" && state.vectorTimeMin > 0 && trueAllowed && velEst.valid,
    0,
    0,
    ownVxEst,
    ownVyEst
  );

  const ownTrueVx = ownship ? ownship.sogKn * Math.sin(normalizeDeg360(ownship.cogDeg) * DEG_TO_RAD) : 0;
  const ownTrueVy = ownship ? ownship.sogKn * Math.cos(normalizeDeg360(ownship.cogDeg) * DEG_TO_RAD) : 0;
  const hRad = (hdgValid && ownship && ownship.hdgDeg !== null) ? normalizeDeg360(ownship.hdgDeg) * DEG_TO_RAD : 0;
  const sinH = Math.sin(hRad);
  const cosH = Math.cos(hRad);

  const nextArpaTargets = state.arpaTargets.map((t) => {
    if (!t || typeof t !== "object") return t;
    const status = safeString(ownProp(t, "status"), "acquiring");
    const dxNm = finiteNum(ownProp(t, "dxNm"), 0);
    const dyNm = finiteNum(ownProp(t, "dyNm"), 0);
    const rvxKn = finiteNum(ownProp(t, "rvxKn"), 0);
    const rvyKn = finiteNum(ownProp(t, "rvyKn"), 0);
    const prevBrg = finiteNum(ownProp(t, "bearingDeg"), null);
    let bearingDeg = hdgValid
      ? (prevBrg !== null
        ? roundDeg360_3(prevBrg)
        : (Math.hypot(dxNm, dyNm) > 1e-9 ? roundDeg360_3(Math.atan2(dxNm, dyNm) * RAD_TO_DEG) : 0))
      : null;
    const bearingRef = hdgValid ? "T" : "R";
    let bcrNm = ownProp(t, "bcrNm") ?? null;
    let bctMin = ownProp(t, "bctMin") ?? null;
    if (!hdgValid || faultFlags.headlineFault) {
      bcrNm = null;
      bctMin = null;
    } else if (status === "tracking" && bcrNm === null && ownship && ownship.hdgDeg !== null) {
      const bc = computeBowCrossingPrecomputed(dxNm, dyNm, rvxKn, rvyKn, sinH, cosH);
      bcrNm = bc.bcrNm;
      bctMin = bc.bctMin;
    }

    if (status === "tracking") {
      let cogDeg = null;
      let sogKn = null;
      let courseRef = "R";
      let vecVx = rvxKn;
      let vecVy = rvyKn;
      if (trueAllowed) {
        if (velEst.valid) {
          const tvxEst = ownVxEst + rvxKn;
          const tvyEst = ownVyEst + rvyKn;
          const estSpdSq = tvxEst * tvxEst + tvyEst * tvyEst;
          cogDeg = estSpdSq > 1e-12 ? roundDeg360_3(Math.atan2(tvxEst, tvyEst) * RAD_TO_DEG) : 0;
          sogKn = round3(Math.sqrt(estSpdSq));
          courseRef = "T";
          if (effVecMode === "TRUE") {
            vecVx = tvxEst;
            vecVy = tvyEst;
          }
        } else {
          const prevCog = finiteNum(ownProp(t, "cogDeg"), null);
          const prevSog = finiteNum(ownProp(t, "sogKn"), null);
          if (prevCog !== null && prevSog !== null) {
            cogDeg = roundDeg360_3(prevCog);
            sogKn = round3(Math.max(0, prevSog));
            courseRef = "T";
            if (effVecMode === "TRUE") {
              const rad = normalizeDeg360(cogDeg) * DEG_TO_RAD;
              vecVx = sogKn * Math.sin(rad);
              vecVy = sogKn * Math.cos(rad);
            }
          }
        }
      }
      const cpaNm = finiteNum(ownProp(t, "cpaNm"), null);
      const tcpaMin = finiteNum(ownProp(t, "tcpaMin"), null);
      const ttOrigDangerous = Boolean(
        state.cpaAlarmOn &&
        cpaNm !== null &&
        tcpaMin !== null &&
        tcpaMin > 0 &&
        tcpaMin <= state.tcpaLimitMin &&
        cpaNm <= state.cpaLimitNm
      );
      const vector = makeVectorObj(
        effVecMode,
        state.vectorTimeMin,
        state.vectorTimeMin > 0,
        dxNm,
        dyNm,
        vecVx,
        vecVy
      );
      return {
        ...t,
        bearingDeg,
        bearingRef,
        bcrNm,
        bctMin,
        courseRef,
        cogDeg,
        sogKn,
        vector,
        ttOrigDangerous,
        dangerous: ttOrigDangerous,
        aisOrigDangerous: false,
        fused: false,
        fusedWithMmsi: null,
        fusionBadge: null,
      };
    }

    const vector = makeVectorObj(effVecMode, state.vectorTimeMin, false, dxNm, dyNm, 0, 0);
    return {
      ...t,
      bearingDeg,
      bearingRef,
      bcrNm: null,
      bctMin: null,
      courseRef: "R",
      cogDeg: null,
      sogKn: null,
      vector,
      dangerous: false,
      ttOrigDangerous: false,
      aisOrigDangerous: false,
      fused: false,
      fusedWithMmsi: null,
      fusionBadge: null,
    };
  });

  const actMap = Object.create(null);
  for (let i = 0; i < state.ais.activatedMmsis.length; i++) actMap[state.ais.activatedMmsis[i]] = true;
  const sleptMap = Object.create(null);
  for (let i = 0; i < state.ais.sleptMmsis.length; i++) sleptMap[state.ais.sleptMmsis[i]] = true;
  const selMap = Object.create(null);
  for (let i = 0; i < state.ais.selectedMmsis.length; i++) selMap[state.ais.selectedMmsis[i]] = true;

  const nextAisTargets = state.ais.targets.map((a) => {
    if (!a || typeof a !== "object") return a;
    const mmsi = safeString(ownProp(a, "mmsi"), "");
    const lat = finiteNum(ownProp(a, "lat"), null);
    const lon = finiteNum(ownProp(a, "lon"), null);
    const isLost = ownProp(a, "lost") === true || safeString(ownProp(a, "aisState"), "") === "LOST";

    let rangeNm = finiteNum(ownProp(a, "rangeNm"), null);
    let bearingDeg = finiteNum(ownProp(a, "bearingDeg"), null);
    let relBearingDeg = finiteNum(ownProp(a, "relBearingDeg"), null);
    let cpaNm = null;
    let tcpaMin = null;
    let bcrNm = null;
    let bctMin = null;

    if (faultFlags.gpsSensorFault || isLost) {
      rangeNm = null;
      bearingDeg = null;
      relBearingDeg = null;
    } else if (!hdgValid) {
      bearingDeg = null;
      relBearingDeg = null;
    }

    if (!isLost && ownship && !faultFlags.gpsSensorFault && lat !== null && lon !== null) {
      const off = tangentPlaneOffsetNm(ownship.lat, ownship.lon, lat, lon);
      rangeNm = round3(off.rangeNm);
      if (hdgValid) {
        bearingDeg = roundDeg360_3(off.bearingDeg);
        relBearingDeg = ownship.hdgDeg !== null
          ? round3(normalizeSignedDeg180(off.bearingDeg - ownship.hdgDeg))
          : null;
      }
      if (!sensorCpaInvalid) {
        const sogRaw = clamp(finiteNum(ownProp(a, "sogKn"), 0), 0, MAX_PHYS_SPEED_KN);
        const cogRaw = finiteNum(ownProp(a, "cogDeg"), 0);
        const tvx = sogRaw * Math.sin(normalizeDeg360(cogRaw) * DEG_TO_RAD);
        const tvy = sogRaw * Math.cos(normalizeDeg360(cogRaw) * DEG_TO_RAD);
        const rvxKn = tvx - ownTrueVx;
        const rvyKn = tvy - ownTrueVy;
        const relSpeedSq = rvxKn * rvxKn + rvyKn * rvyKn;
        let tcpaHr = 0;
        let cpaRaw = off.rangeNm;
        if (relSpeedSq > EPS_VEL_SQ) {
          tcpaHr = -(off.dxNm * rvxKn + off.dyNm * rvyKn) / relSpeedSq;
          if (tcpaHr > 0) {
            cpaRaw = Math.hypot(off.dxNm + rvxKn * tcpaHr, off.dyNm + rvyKn * tcpaHr);
          }
        }
        cpaNm = round3(cpaRaw);
        tcpaMin = round3(tcpaHr * 60);
        const bc = (hdgValid && !faultFlags.headlineFault)
          ? computeBowCrossingPrecomputed(off.dxNm, off.dyNm, rvxKn, rvyKn, sinH, cosH)
          : { bcrNm: null, bctMin: null };
        bcrNm = bc.bcrNm;
        bctMin = bc.bctMin;
      }
    } else if (!isLost && !faultFlags.gpsSensorFault) {
      if (hdgValid && bearingDeg === null) {
        const adx = finiteNum(ownProp(a, "dxNm"), null);
        const ady = finiteNum(ownProp(a, "dyNm"), null);
        if (adx !== null && ady !== null && Math.hypot(adx, ady) > 1e-9) {
          bearingDeg = roundDeg360_3(Math.atan2(adx, ady) * RAD_TO_DEG);
          relBearingDeg = (ownship && ownship.hdgDeg !== null)
            ? round3(normalizeSignedDeg180(bearingDeg - ownship.hdgDeg))
            : null;
        }
      }
      if (!sensorCpaInvalid) {
        cpaNm = finiteNum(ownProp(a, "cpaNm"), null);
        tcpaMin = finiteNum(ownProp(a, "tcpaMin"), null);
        bcrNm = finiteNum(ownProp(a, "bcrNm"), null);
        bctMin = finiteNum(ownProp(a, "bctMin"), null);
      }
    }

    const aisOrigDangerous = Boolean(
      !isLost &&
      state.ais.cpaAlarmOn &&
      !sensorCpaInvalid &&
      state.ais.displayMode !== "OFF" &&
      effectiveFeedActive &&
      cpaNm !== null &&
      tcpaMin !== null &&
      tcpaMin > 0 &&
      tcpaMin <= state.tcpaLimitMin &&
      cpaNm <= state.cpaLimitNm
    );
    const selected = Boolean((mmsi && selMap[mmsi]) || ownProp(a, "selected") === true);
    const activated = Boolean(((mmsi && actMap[mmsi]) || selected || aisOrigDangerous) && !(mmsi && sleptMap[mmsi])) || aisOrigDangerous || selected;

    let aisState = "SLEEPING";
    if (isLost) aisState = "LOST";
    else if (aisOrigDangerous) aisState = "DANGEROUS";
    else if (selected) aisState = "SELECTED";
    else if (activated) aisState = "ACTIVATED";

    const scaledOutline = computeAisScaledOutline(
      state.ais.scaledSymbolOn,
      state.lastRadarRangeNm,
      finiteNum(ownProp(a, "lengthM"), 0),
      finiteNum(ownProp(a, "beamM"), 0),
      rangeNm
    );

    const nextGeomTarget = {
      ...a,
      rangeNm,
      bearingDeg,
      relBearingDeg,
    };
    const vector = computeAisTargetVectorForState(nextGeomTarget, aisState, effVecMode, state.vectorTimeMin, ownship);
    return {
      ...nextGeomTarget,
      cpaNm,
      tcpaMin,
      bcrNm,
      bctMin,
      activated,
      selected,
      dangerous: aisOrigDangerous,
      aisOrigDangerous,
      aisState,
      scaledOutline,
      vector,
      fused: false,
      fusedWithTargetId: null,
      fusionBadge: null,
    };
  });

  const vectorCtx = {
    effectiveVectorMode: effVecMode,
    vectorTimeMin: state.vectorTimeMin,
    ownship,
  };

  const projectedPast = reprojectTargetPastPositionsList(nextArpaTargets, nextAisTargets, {
    pastPosnInterval: state.pastPosnInterval,
    pastPosnPoints: state.pastPosnPoints,
    effectivePastPosnMode,
    ownship,
  });

  const intermediateState = {
    ...state,
    hdgValid,
    ownSpeedValid,
    effectiveVectorMode: effVecMode,
    ownshipVector,
    arpaTargets: projectedPast.arpaTargets,
    fusion: {
      ...state.fusion,
      pairs: [],
    },
  };

  return applyAisModeFilterAndUnfuse(
    intermediateState,
    effectiveFeedActive ? projectedPast.aisTargets : [],
    {
      aisPatch: {
        feedActive: effectiveFeedActive,
        noCpaTcpaWarning,
        cpaAlarmCue,
      },
      prevAlarms,
      fixtures: alarmFixtures,
      forceReassociateFusion: true,
      vectorCtx,
    }
  );
}

export function syncFar2127SpeedAndVectorState(state, patch = {}) {
  const cur = normalizeState(state);
  const p = patch && typeof patch === "object" ? patch : {};
  const nextSpeedSource = ownProp(p, "speedSource") !== undefined
    ? parseSpeedSource(ownProp(p, "speedSource"), cur.speedSource)
    : cur.speedSource;
  const nextVectorMode = ownProp(p, "vectorMode") !== undefined
    ? (ownProp(p, "vectorMode") === "TRUE" ? "TRUE" : "REL")
    : cur.vectorMode;
  const nextVectorTimeMin = ownProp(p, "vectorTimeMin") !== undefined
    ? parseVectorTimeMin(ownProp(p, "vectorTimeMin"), cur.vectorTimeMin)
    : cur.vectorTimeMin;
  const nextPastPosnInterval = ownProp(p, "pastPosnInterval") !== undefined
    ? parsePastPosnInterval(ownProp(p, "pastPosnInterval"), cur.pastPosnInterval)
    : cur.pastPosnInterval;
  const nextPastPosnPoints = ownProp(p, "pastPosnPoints") !== undefined
    ? parsePastPosnPoints(ownProp(p, "pastPosnPoints"), cur.pastPosnPoints)
    : cur.pastPosnPoints;
  const nextPastPosnMode = ownProp(p, "pastPosnMode") !== undefined
    ? (safeString(ownProp(p, "pastPosnMode"), "").toUpperCase() === "TRUE" ? "TRUE" : "REL")
    : cur.pastPosnMode;
  const nextManualSpeedKn = ownProp(p, "manualSpeedKn") !== undefined
    ? round3(clamp(finiteNum(ownProp(p, "manualSpeedKn"), cur.manualSpeedKn), 0, 99.9))
    : cur.manualSpeedKn;
  const nextSetDeg = ownProp(p, "setDeg") !== undefined
    ? roundDeg360_3(finiteNum(ownProp(p, "setDeg"), cur.setDeg))
    : cur.setDeg;
  const nextDriftKn = ownProp(p, "driftKn") !== undefined
    ? round3(clamp(finiteNum(ownProp(p, "driftKn"), cur.driftKn), 0, 20))
    : cur.driftKn;
  const nextCpaAlarmOn = ownProp(p, "cpaAlarmOn") !== undefined
    ? parseBoolOrOnOff(ownProp(p, "cpaAlarmOn"), cur.cpaAlarmOn)
    : cur.cpaAlarmOn;
  const nextCpaLimitNm = ownProp(p, "cpaLimitNm") !== undefined
    ? round3(clamp(finiteNum(ownProp(p, "cpaLimitNm"), cur.cpaLimitNm), 0.1, 20.0))
    : cur.cpaLimitNm;
  const nextTcpaLimitMin = ownProp(p, "tcpaLimitMin") !== undefined
    ? roundInt(clamp(finiteNum(ownProp(p, "tcpaLimitMin"), cur.tcpaLimitMin), 1, 99))
    : cur.tcpaLimitMin;
  const nextAisCpaAlarmOn = ownProp(p, "aisCpaAlarmOn") !== undefined
    ? parseBoolOrOnOff(ownProp(p, "aisCpaAlarmOn"), cur.ais.cpaAlarmOn)
    : cur.ais.cpaAlarmOn;

  const rawFixtures = ownProp(p, "fixtures");
  const alarmFixtures = rawFixtures && typeof rawFixtures === "object" ? rawFixtures : null;
  const faultFlags = inferFaultFlagsFromAlarms(cur.alarms, alarmFixtures);
  const ownship = sanitizeOwnship(ownProp(p, "ownship")) || cur.lastOwnship;
  const nextHdgValid = ownProp(p, "hdgValid") !== undefined
    ? Boolean(ownProp(p, "hdgValid") === true && !faultFlags.headingSensorFault)
    : (alarmFixtures !== null
      ? Boolean(!faultFlags.headingSensorFault && (ownship ? ownship.hdgDeg !== null : true))
      : Boolean(cur.hdgValid && !faultFlags.headingSensorFault));
  const derivedSpeedValid = deriveOwnSpeedValid({
    speedSource: nextSpeedSource,
    hdgValid: nextHdgValid,
    ownship,
    refSolution: cur.refSolution,
    manualSpeedKn: nextManualSpeedKn,
    faultFlags,
    requireOwnship: false,
  });
  const nextOwnSpeedValid = ownProp(p, "ownSpeedValid") !== undefined
    ? Boolean(ownProp(p, "ownSpeedValid") === true && derivedSpeedValid)
    : derivedSpeedValid;
  const nextEffVec = (nextVectorMode === "TRUE" && nextHdgValid && nextOwnSpeedValid) ? "TRUE" : "REL";
  const nextBase = {
    ...cur,
    speedSource: nextSpeedSource,
    stabilizationMode: getFar2127StabilizationMode(nextSpeedSource),
    manualSpeedKn: nextManualSpeedKn,
    setDeg: nextSetDeg,
    driftKn: nextDriftKn,
    vectorMode: nextVectorMode,
    vectorTimeMin: nextVectorTimeMin,
    pastPosnInterval: nextPastPosnInterval,
    pastPosnPoints: nextPastPosnPoints,
    pastPosnMode: nextPastPosnMode,
    cpaAlarmOn: nextCpaAlarmOn,
    cpaLimitNm: nextCpaLimitNm,
    tcpaLimitMin: nextTcpaLimitMin,
    hdgValid: nextHdgValid,
    ownSpeedValid: nextOwnSpeedValid,
    effectiveVectorMode: nextEffVec,
    ais: {
      ...cur.ais,
      cpaAlarmOn: nextAisCpaAlarmOn,
    },
  };
  return syncTargetsToSpeedAndVectorMode(nextBase, ownship, {
    fixtures: alarmFixtures,
    prevAlarms: cur.alarms,
  });
}

export function cancelFar2127ArpaTarget(state, targetIdOrAll) {
  const cur = normalizeState(state);
  const actMap = Object.create(null);
  for (let i = 0; i < cur.ais.activatedMmsis.length; i++) actMap[cur.ais.activatedMmsis[i]] = true;
  const sleptMap = Object.create(null);
  for (let i = 0; i < cur.ais.sleptMmsis.length; i++) sleptMap[cur.ais.sleptMmsis[i]] = true;

  if (typeof targetIdOrAll === "string") {
    const up = targetIdOrAll.trim().toUpperCase();
    if (up === "ALL" || up === "*") {
      const cancelledIds = cur.arpaTargets.map((t) => safeString(ownProp(t, "targetId"), ""));
      const cancelledMap = Object.create(null);
      for (let i = 0; i < cancelledIds.length; i++) {
        if (cancelledIds[i]) cancelledMap[cancelledIds[i]] = true;
      }
      const emptyRefSol = createEmptyRefSolution();
      const refDerived = computeRefDerivedSpeedAndVector(cur, emptyRefSol);
      const nextSlots = cur.targetDataSlots.map((slot) => (slot && cancelledMap[slot] ? null : slot));
      const nextAisTargets = cur.ais.targets.map((a) => (
        ownProp(a, "fused") === true
          ? restoreUnfusedAisTarget(a, actMap, cur.vectorTimeMin, refDerived.effectiveVectorMode, cur.lastOwnship, sleptMap)
          : a
      ));
      const nextState = syncTargetsToSpeedAndVectorMode({
        ...cur,
        ownSpeedValid: refDerived.ownSpeedValid,
        effectiveVectorMode: refDerived.effectiveVectorMode,
        arpaTargets: [],
        refTargetIds: [],
        refTargets: [],
        refSpeedKn: null,
        refSolution: emptyRefSol,
        targetFullMan: false,
        targetFullAuto: false,
        capacityStatus: null,
        lastCapacityCue: null,
        targetDataSlots: nextSlots,
        ais: { ...cur.ais, targets: nextAisTargets },
        fusion: { ...cur.fusion, pairs: [] },
      }, cur.lastOwnship, { prevAlarms: cur.alarms });
      return {
        state: nextState,
        ok: true,
        cancelledIds,
        remainingCount: 0,
      };
    }
  }

  const num = parseTargetNumberFromId(targetIdOrAll);
  if (num === null) {
    return {
      state: cur,
      ok: false,
      cancelledIds: [],
      remainingCount: cur.arpaTargets.length,
    };
  }
  const canonicalId = formatTargetId(num);
  let found = false;
  const nextTargets = [];
  for (let i = 0; i < cur.arpaTargets.length; i++) {
    if (safeString(ownProp(cur.arpaTargets[i], "targetId"), "") === canonicalId) {
      found = true;
    } else {
      nextTargets.push(cur.arpaTargets[i]);
    }
  }
  if (!found) {
    return {
      state: cur,
      ok: false,
      cancelledIds: [],
      remainingCount: cur.arpaTargets.length,
    };
  }

  const nextRefIds = cur.refTargetIds.filter((id) => id !== canonicalId);
  const nextSlots = cur.targetDataSlots.map((slot) => (slot === canonicalId ? null : slot));
  const nextPairs = cur.fusion.pairs.filter((pair) => safeString(ownProp(pair, "targetId"), "") !== canonicalId);
  const nextRefSolution = computeFar2127RefSpeedVector(nextTargets, cur.lastOwnship, { hdgValid: cur.hdgValid });
  const refDerived = computeRefDerivedSpeedAndVector(cur, nextRefSolution);
  const nextAisTargets = cur.ais.targets.map((a) => (
    ownProp(a, "fusedWithTargetId") === canonicalId
      ? restoreUnfusedAisTarget(a, actMap, cur.vectorTimeMin, refDerived.effectiveVectorMode, cur.lastOwnship, sleptMap)
      : a
  ));
  const belowCap = nextTargets.length < FAR2127_RADAR_SPECS.maxArpaTargets;

  const nextState = syncTargetsToSpeedAndVectorMode({
    ...cur,
    ownSpeedValid: refDerived.ownSpeedValid,
    effectiveVectorMode: refDerived.effectiveVectorMode,
    arpaTargets: nextTargets,
    refTargetIds: nextRefIds,
    refTargets: nextRefIds.slice(),
    refSpeedKn: refSpeedFromSolution(nextRefSolution),
    refSolution: nextRefSolution,
    targetFullMan: belowCap ? false : cur.targetFullMan,
    targetFullAuto: belowCap ? false : cur.targetFullAuto,
    capacityStatus: belowCap ? null : "TARGET-FULL",
    lastCapacityCue: belowCap ? null : cur.lastCapacityCue,
    targetDataSlots: nextSlots,
    ais: { ...cur.ais, targets: nextAisTargets },
    fusion: { ...cur.fusion, pairs: nextPairs },
  }, cur.lastOwnship, { prevAlarms: cur.alarms });

  return {
    state: nextState,
    ok: true,
    cancelledIds: [canonicalId],
    remainingCount: nextTargets.length,
  };
}

export function toggleFar2127RefTarget(state, targetId) {
  const cur = normalizeState(state);
  const num = parseTargetNumberFromId(targetId);
  const canonicalId = num !== null ? formatTargetId(num) : safeString(targetId, "").trim();
  const idx = cur.arpaTargets.findIndex((t) => safeString(ownProp(t, "targetId"), "") === canonicalId);
  const flaggedRefIds = [];
  const activeRefIds = [];
  for (let i = 0; i < cur.arpaTargets.length; i++) {
    const t = cur.arpaTargets[i];
    if (ownProp(t, "referenceTarget") === true) {
      const tid = safeString(ownProp(t, "targetId"), "");
      flaggedRefIds.push(tid);
      if (ownProp(t, "status") !== "lost") {
        activeRefIds.push(tid);
      }
    }
  }

  if (idx < 0) {
    return {
      state: cur,
      ok: false,
      action: null,
      reason: "TARGET_NOT_FOUND",
      targetId: canonicalId || null,
      maxRefTargets: FAR2127_RADAR_SPECS.maxRefTargets,
      refCount: activeRefIds.length,
      refSolution: cur.refSolution,
    };
  }

  const target = cur.arpaTargets[idx];
  const targetIdStr = safeString(ownProp(target, "targetId"), canonicalId);

  if (ownProp(target, "referenceTarget") === true) {
    const nextTargets = cur.arpaTargets.map((t, i) => (
      i === idx ? { ...t, referenceTarget: false, isRef: false } : t
    ));
    const nextRefIds = nextTargets
      .filter((t) => ownProp(t, "referenceTarget") === true && ownProp(t, "status") !== "lost")
      .map((t) => safeString(ownProp(t, "targetId"), ""));
    const nextRefSolution = computeFar2127RefSpeedVector(nextTargets, cur.lastOwnship, { hdgValid: cur.hdgValid });
    const refDerived = computeRefDerivedSpeedAndVector(cur, nextRefSolution);
    const nextState = syncTargetsToSpeedAndVectorMode({
      ...cur,
      ownSpeedValid: refDerived.ownSpeedValid,
      effectiveVectorMode: refDerived.effectiveVectorMode,
      arpaTargets: nextTargets,
      refTargetIds: nextRefIds,
      refTargets: nextRefIds.slice(),
      refSpeedKn: refSpeedFromSolution(nextRefSolution),
      refSolution: nextRefSolution,
    }, cur.lastOwnship, { prevAlarms: cur.alarms });
    return {
      state: nextState,
      ok: true,
      action: "removed",
      reason: null,
      targetId: targetIdStr,
      maxRefTargets: FAR2127_RADAR_SPECS.maxRefTargets,
      refCount: nextRefIds.length,
      refSolution: nextRefSolution,
    };
  }

  if (ownProp(target, "status") === "lost") {
    return {
      state: cur,
      ok: false,
      action: null,
      reason: "TARGET_LOST",
      targetId: targetIdStr,
      maxRefTargets: FAR2127_RADAR_SPECS.maxRefTargets,
      refCount: activeRefIds.length,
      refSolution: cur.refSolution,
    };
  }

  if (flaggedRefIds.length >= FAR2127_RADAR_SPECS.maxRefTargets) {
    return {
      state: cur,
      ok: false,
      action: null,
      reason: "REF_FULL",
      targetId: targetIdStr,
      maxRefTargets: FAR2127_RADAR_SPECS.maxRefTargets,
      refCount: flaggedRefIds.length,
      refSolution: cur.refSolution,
    };
  }

  const nextTargets = cur.arpaTargets.map((t, i) => (
    i === idx ? { ...t, referenceTarget: true, isRef: true } : t
  ));
  const nextRefIds = nextTargets
    .filter((t) => ownProp(t, "referenceTarget") === true && ownProp(t, "status") !== "lost")
    .map((t) => safeString(ownProp(t, "targetId"), ""));
  const nextRefSolution = computeFar2127RefSpeedVector(nextTargets, cur.lastOwnship, { hdgValid: cur.hdgValid });
  const refDerived = computeRefDerivedSpeedAndVector(cur, nextRefSolution);
  const nextState = syncTargetsToSpeedAndVectorMode({
    ...cur,
    ownSpeedValid: refDerived.ownSpeedValid,
    effectiveVectorMode: refDerived.effectiveVectorMode,
    arpaTargets: nextTargets,
    refTargetIds: nextRefIds,
    refTargets: nextRefIds.slice(),
    refSpeedKn: refSpeedFromSolution(nextRefSolution),
    refSolution: nextRefSolution,
  }, cur.lastOwnship, { prevAlarms: cur.alarms });
  return {
    state: nextState,
    ok: true,
    action: "added",
    reason: null,
    targetId: targetIdStr,
    maxRefTargets: FAR2127_RADAR_SPECS.maxRefTargets,
    refCount: nextRefIds.length,
    refSolution: nextRefSolution,
  };
}

/* ========================================================================== *
 * 6. Step Pipeline: ARPA, REF, AZ1/2, 1000-AIS, [FUSION], Guard 1/2, Watch/Anchor
 * ========================================================================== */

function sanitizePastHistory(prevHistory) {
  if (!Array.isArray(prevHistory)) return [];
  const slice = prevHistory.slice(-10);
  const out = [];
  for (let i = 0; i < slice.length; i++) {
    const dot = slice[i];
    if (!dot || typeof dot !== "object") continue;
    const lat = finiteNum(ownProp(dot, "lat"), null);
    const lon = finiteNum(ownProp(dot, "lon"), null);
    if (lat === null || lon === null) continue;
    out.push({
      simTick: truncInt(ownProp(dot, "simTick"), 0),
      lat: round6(clamp(lat, -85, 85)),
      lon: round6(wrapLon180(lon)),
      relDxNm: round4(finiteNum(ownProp(dot, "relDxNm"), 0)),
      relDyNm: round4(finiteNum(ownProp(dot, "relDyNm"), 0)),
    });
  }
  return out;
}

function projectPastPositions(history, maxDots, frame, ownship, intervalSec) {
  if (intervalSec <= 0 || !Array.isArray(history) || history.length === 0) return [];
  const slice = history.length > maxDots ? history.slice(history.length - maxDots) : history;
  const out = [];
  for (let i = 0; i < slice.length; i++) {
    const dot = slice[i];
    if (!dot || typeof dot !== "object") continue;
    const dotTick = truncInt(ownProp(dot, "simTick"), 0);
    const dotLat = finiteNum(ownProp(dot, "lat"), null);
    const dotLon = finiteNum(ownProp(dot, "lon"), null);
    const dotRelDx = finiteNum(ownProp(dot, "relDxNm"), 0);
    const dotRelDy = finiteNum(ownProp(dot, "relDyNm"), 0);
    if (frame === "TRUE" && ownship && dotLat !== null && dotLon !== null) {
      const off = tangentPlaneOffsetNm(ownship.lat, ownship.lon, dotLat, dotLon);
      out.push({
        simTick: dotTick,
        lat: dotLat,
        lon: dotLon,
        dxNm: round4(off.dxNm),
        dyNm: round4(off.dyNm),
      });
    } else {
      out.push({
        simTick: dotTick,
        lat: dotLat,
        lon: dotLon,
        dxNm: dotRelDx,
        dyNm: dotRelDy,
      });
    }
  }
  return out;
}

function updatePastHistory(prevHistory, prevLastTick, simTick, intervalSec, lat, lon, dxNm, dyNm) {
  const hist = sanitizePastHistory(prevHistory);
  const rawLastTick = finiteNum(prevLastTick, null);
  const lastTick = rawLastTick !== null ? truncInt(rawLastTick, 0) : null;
  if (intervalSec > 0 && lat !== null && lon !== null && (lastTick === null || (simTick - lastTick) >= intervalSec)) {
    const sample = {
      simTick: truncInt(simTick, 0),
      lat: round6(clamp(lat, -85, 85)),
      lon: round6(wrapLon180(lon)),
      relDxNm: round4(finiteNum(dxNm, 0)),
      relDyNm: round4(finiteNum(dyNm, 0)),
    };
    const nextHist = hist.length >= 10 ? [...hist.slice(hist.length - 9), sample] : [...hist, sample];
    return { history: nextHist, lastTick: truncInt(simTick, 0) };
  }
  return { history: hist, lastTick };
}

function evaluateGuardZoneSingle(
  zone,
  contacts,
  radarEchoesAvailable,
  hdgValid,
  hasVisibleFeed,
  radarRangeNm,
  radarGain = null,
  signalPeakLevel = null
) {
  if (zone.mode === "OFF") {
    return {
      ...zone,
      armed: false,
      triggered: false,
      insideIds: [],
      prevInsideIds: [],
      capturedIds: [],
      departedIds: [],
    };
  }

  if (
    !radarEchoesAvailable ||
    (zone.bearingRef === "T" && !hdgValid) ||
    (radarGain !== null && radarGain <= 0)
  ) {
    return {
      ...zone,
      triggered: false,
      insideIds: [],
      departedIds: [],
    };
  }

  const thresh = Object.hasOwn(FAR2127_GUARD_LEVEL_THRESHOLDS, zone.level)
    ? FAR2127_GUARD_LEVEL_THRESHOLDS[zone.level]
    : FAR2127_GUARD_LEVEL_THRESHOLDS[2];
  const insideIds = [];

  for (let i = 0; i < contacts.length; i++) {
    const c = contacts[i];
    if (!c.radarVisible || c.rcsSqm <= 0 || c.shadowed || c.inBlindSector) continue;
    const brg = zone.bearingRef === "T" ? c.bearingDeg : normalizeDeg360(c.relBearingDeg);
    if (!isPointInFar2127Sector(c.rangeNm, brg, zone)) continue;
    const qualifies = isContactVisibleInFeed(
      c,
      { hasVisibleFeed },
      {
        minPeakLevel: thresh.minPeakLevel,
        minRcsSqm: thresh.minRcsSqm,
        maxRangeNm: radarRangeNm,
        effectiveRadarGain: radarGain,
        signalPeakLevel,
      }
    );
    if (qualifies) insideIds.push(c.sourceId);
  }

  insideIds.sort(compareAscii);

  if (zone.mode === "IN") {
    return {
      ...zone,
      armed: true,
      triggered: insideIds.length > 0,
      prevInsideIds: zone.insideIds,
      insideIds,
      capturedIds: insideIds,
      departedIds: [],
    };
  }

  // mode === "OUT"
  if (!zone.armed) {
    return {
      ...zone,
      armed: true,
      triggered: false,
      prevInsideIds: insideIds,
      insideIds,
      capturedIds: insideIds,
      departedIds: [],
    };
  }

  const insideMap = Object.create(null);
  for (let i = 0; i < insideIds.length; i++) insideMap[insideIds[i]] = true;

  const baseCaptured = zone.capturedIds.length > 0 ? zone.capturedIds : zone.prevInsideIds;
  const capturedMap = Object.create(null);
  const nextCaptured = [];
  for (let i = 0; i < baseCaptured.length; i++) {
    const id = baseCaptured[i];
    if (!capturedMap[id]) {
      capturedMap[id] = true;
      nextCaptured.push(id);
    }
  }
  for (let i = 0; i < insideIds.length; i++) {
    const id = insideIds[i];
    if (!capturedMap[id]) {
      capturedMap[id] = true;
      nextCaptured.push(id);
    }
  }
  nextCaptured.sort(compareAscii);

  const departedIds = [];
  for (let i = 0; i < nextCaptured.length; i++) {
    const id = nextCaptured[i];
    if (!insideMap[id]) departedIds.push(id);
  }

  return {
    ...zone,
    armed: true,
    triggered: departedIds.length > 0,
    prevInsideIds: zone.insideIds,
    insideIds,
    capturedIds: nextCaptured,
    departedIds,
  };
}

function applyRadarStateConfig(cur, radarState, fixtures) {
  if (!radarState || typeof radarState !== "object") return cur;
  const rs = radarState;

  const vectorMode = ownProp(rs, "vectorMode") !== undefined
    ? (safeString(ownProp(rs, "vectorMode"), "").toUpperCase() === "TRUE" ? "TRUE" : "REL")
    : cur.vectorMode;
  const vectorTimeMin = ownProp(rs, "vectorTimeMin") !== undefined
    ? parseVectorTimeMin(ownProp(rs, "vectorTimeMin"), cur.vectorTimeMin)
    : cur.vectorTimeMin;
  const rawPastPositions = ownProp(rs, "pastPositions");
  const ppObj = rawPastPositions && typeof rawPastPositions === "object" && !Array.isArray(rawPastPositions)
    ? rawPastPositions
    : null;
  const rawPastEnabled = ppObj ? ownProp(ppObj, "enabled") : undefined;
  const rawPastInt =
    ownProp(rs, "pastPosnInterval") !== undefined
      ? ownProp(rs, "pastPosnInterval")
      : (ownProp(rs, "pastPosn") !== undefined
        ? ownProp(rs, "pastPosn")
        : (ownProp(rs, "pastPosnIntervalSec") !== undefined
          ? ownProp(rs, "pastPosnIntervalSec")
          : (ppObj
            ? (rawPastEnabled !== undefined && parseBoolOrOnOff(rawPastEnabled, true) === false
              ? "OFF"
              : (ownProp(ppObj, "interval") !== undefined
                ? ownProp(ppObj, "interval")
                : ownProp(ppObj, "intervalSec")))
            : undefined)));
  const pastPosnInterval = rawPastInt !== undefined
    ? parsePastPosnInterval(rawPastInt, cur.pastPosnInterval)
    : cur.pastPosnInterval;

  const rawPastPts =
    ownProp(rs, "pastPosnPoints") !== undefined
      ? ownProp(rs, "pastPosnPoints")
      : (ownProp(rs, "pastPosnCount") !== undefined
        ? ownProp(rs, "pastPosnCount")
        : (ppObj
          ? (ownProp(ppObj, "points") !== undefined
            ? ownProp(ppObj, "points")
            : (ownProp(ppObj, "count") !== undefined
              ? ownProp(ppObj, "count")
              : ownProp(ppObj, "maxDots")))
          : undefined));
  const pastPosnPoints = rawPastPts !== undefined
    ? parsePastPosnPoints(rawPastPts, cur.pastPosnPoints)
    : cur.pastPosnPoints;

  const pastPosnMode = ownProp(rs, "pastPosnMode") !== undefined
    ? (safeString(ownProp(rs, "pastPosnMode"), "").toUpperCase() === "TRUE" ? "TRUE" : "REL")
    : cur.pastPosnMode;
  const cpaAlarmOn = ownProp(rs, "cpaAlarmOn") !== undefined
    ? parseBoolOrOnOff(ownProp(rs, "cpaAlarmOn"), cur.cpaAlarmOn)
    : cur.cpaAlarmOn;
  const cpaLimitNm = ownProp(rs, "cpaLimitNm") !== undefined
    ? round3(clamp(finiteNum(ownProp(rs, "cpaLimitNm"), cur.cpaLimitNm), 0.1, 20.0))
    : cur.cpaLimitNm;
  const tcpaLimitMin = ownProp(rs, "tcpaLimitMin") !== undefined
    ? roundInt(clamp(finiteNum(ownProp(rs, "tcpaLimitMin"), cur.tcpaLimitMin), 1, 99))
    : cur.tcpaLimitMin;
  const speedSource = ownProp(rs, "speedSource") !== undefined
    ? parseSpeedSource(ownProp(rs, "speedSource"), cur.speedSource)
    : cur.speedSource;
  const manualSpeedKn = ownProp(rs, "manualSpeedKn") !== undefined
    ? round3(clamp(finiteNum(ownProp(rs, "manualSpeedKn"), cur.manualSpeedKn), 0, 99.9))
    : cur.manualSpeedKn;
  const setDeg = ownProp(rs, "setDeg") !== undefined
    ? roundDeg360_3(finiteNum(ownProp(rs, "setDeg"), cur.setDeg))
    : cur.setDeg;
  const driftKn = ownProp(rs, "driftKn") !== undefined
    ? round3(clamp(finiteNum(ownProp(rs, "driftKn"), cur.driftKn), 0, 20))
    : cur.driftKn;

  const rawAz1Obj = ownProp(rs, "az1");
  const az1Obj = rawAz1Obj && typeof rawAz1Obj === "object" && !Array.isArray(rawAz1Obj) ? rawAz1Obj : null;
  let az1 = cur.az1;
  if (
    az1Obj !== null ||
    ownProp(rs, "az1Active") !== undefined ||
    ownProp(rs, "az1InnerNm") !== undefined ||
    ownProp(rs, "az1OuterNm") !== undefined ||
    ownProp(rs, "az1StartBrg") !== undefined ||
    ownProp(rs, "az1EndBrg") !== undefined ||
    ownProp(rs, "az1BearingRef") !== undefined ||
    ownProp(rs, "az1FullCircle") !== undefined
  ) {
    const rawAz1En = ownProp(rs, "az1Active") !== undefined
      ? ownProp(rs, "az1Active")
      : (az1Obj ? (ownProp(az1Obj, "enabled") !== undefined ? ownProp(az1Obj, "enabled") : ownProp(az1Obj, "active")) : undefined);
    const rawAz1In = ownProp(rs, "az1InnerNm") !== undefined
      ? ownProp(rs, "az1InnerNm")
      : (az1Obj ? ownProp(az1Obj, "innerNm") : undefined);
    const rawAz1Out = ownProp(rs, "az1OuterNm") !== undefined
      ? ownProp(rs, "az1OuterNm")
      : (az1Obj ? ownProp(az1Obj, "outerNm") : undefined);
    const rawAz1Start = ownProp(rs, "az1StartBrg") !== undefined
      ? ownProp(rs, "az1StartBrg")
      : (az1Obj ? (ownProp(az1Obj, "startBrgDeg") !== undefined ? ownProp(az1Obj, "startBrgDeg") : ownProp(az1Obj, "startDeg")) : undefined);
    const rawAz1End = ownProp(rs, "az1EndBrg") !== undefined
      ? ownProp(rs, "az1EndBrg")
      : (az1Obj ? (ownProp(az1Obj, "endBrgDeg") !== undefined ? ownProp(az1Obj, "endBrgDeg") : ownProp(az1Obj, "endDeg")) : undefined);
    const rawAz1Ref = ownProp(rs, "az1BearingRef") !== undefined
      ? ownProp(rs, "az1BearingRef")
      : (az1Obj ? (ownProp(az1Obj, "bearingRef") !== undefined ? ownProp(az1Obj, "bearingRef") : ownProp(az1Obj, "ref")) : undefined);
    const flatAz1HasBrg =
      finiteNum(ownProp(rs, "az1StartBrg"), null) !== null ||
      finiteNum(ownProp(rs, "az1EndBrg"), null) !== null;
    const rawAz1Full = ownProp(rs, "az1FullCircle") !== undefined
      ? ownProp(rs, "az1FullCircle")
      : (flatAz1HasBrg ? undefined : (az1Obj ? ownProp(az1Obj, "fullCircle") : undefined));
    const az1HasBrg = finiteNum(rawAz1Start, null) !== null || finiteNum(rawAz1End, null) !== null;
    const az1Full = rawAz1Full !== undefined
      ? parseBoolOrOnOff(rawAz1Full, az1HasBrg ? undefined : az1.fullCircle)
      : (az1HasBrg ? undefined : az1.fullCircle);
    az1 = cloneZone({
      ...az1,
      enabled: rawAz1En !== undefined ? parseBoolOrOnOff(rawAz1En, az1.enabled) : az1.enabled,
      innerNm: rawAz1In !== undefined ? rawAz1In : az1.innerNm,
      outerNm: rawAz1Out !== undefined ? rawAz1Out : az1.outerNm,
      startBrgDeg: rawAz1Start !== undefined ? rawAz1Start : az1.startBrgDeg,
      endBrgDeg: rawAz1End !== undefined ? rawAz1End : az1.endBrgDeg,
      bearingRef: rawAz1Ref !== undefined ? rawAz1Ref : az1.bearingRef,
      fullCircle: az1Full,
    }, cur.az1, true);
  }

  const rawAz2Obj = ownProp(rs, "az2");
  const az2Obj = rawAz2Obj && typeof rawAz2Obj === "object" && !Array.isArray(rawAz2Obj) ? rawAz2Obj : null;
  let az2 = cur.az2;
  if (
    az2Obj !== null ||
    ownProp(rs, "az2Active") !== undefined ||
    ownProp(rs, "az2InnerNm") !== undefined ||
    ownProp(rs, "az2OuterNm") !== undefined ||
    ownProp(rs, "az2StartBrg") !== undefined ||
    ownProp(rs, "az2EndBrg") !== undefined ||
    ownProp(rs, "az2BearingRef") !== undefined ||
    ownProp(rs, "az2FullCircle") !== undefined
  ) {
    const rawAz2En = ownProp(rs, "az2Active") !== undefined
      ? ownProp(rs, "az2Active")
      : (az2Obj ? (ownProp(az2Obj, "enabled") !== undefined ? ownProp(az2Obj, "enabled") : ownProp(az2Obj, "active")) : undefined);
    const rawAz2In = ownProp(rs, "az2InnerNm") !== undefined
      ? ownProp(rs, "az2InnerNm")
      : (az2Obj ? ownProp(az2Obj, "innerNm") : undefined);
    const rawAz2Out = ownProp(rs, "az2OuterNm") !== undefined
      ? ownProp(rs, "az2OuterNm")
      : (az2Obj ? ownProp(az2Obj, "outerNm") : undefined);
    const rawAz2Start = ownProp(rs, "az2StartBrg") !== undefined
      ? ownProp(rs, "az2StartBrg")
      : (az2Obj ? (ownProp(az2Obj, "startBrgDeg") !== undefined ? ownProp(az2Obj, "startBrgDeg") : ownProp(az2Obj, "startDeg")) : undefined);
    const rawAz2End = ownProp(rs, "az2EndBrg") !== undefined
      ? ownProp(rs, "az2EndBrg")
      : (az2Obj ? (ownProp(az2Obj, "endBrgDeg") !== undefined ? ownProp(az2Obj, "endBrgDeg") : ownProp(az2Obj, "endDeg")) : undefined);
    const rawAz2Ref = ownProp(rs, "az2BearingRef") !== undefined
      ? ownProp(rs, "az2BearingRef")
      : (az2Obj ? (ownProp(az2Obj, "bearingRef") !== undefined ? ownProp(az2Obj, "bearingRef") : ownProp(az2Obj, "ref")) : undefined);
    const flatAz2HasBrg =
      finiteNum(ownProp(rs, "az2StartBrg"), null) !== null ||
      finiteNum(ownProp(rs, "az2EndBrg"), null) !== null;
    const rawAz2Full = ownProp(rs, "az2FullCircle") !== undefined
      ? ownProp(rs, "az2FullCircle")
      : (flatAz2HasBrg ? undefined : (az2Obj ? ownProp(az2Obj, "fullCircle") : undefined));
    const az2HasBrg = finiteNum(rawAz2Start, null) !== null || finiteNum(rawAz2End, null) !== null;
    const az2Full = rawAz2Full !== undefined
      ? parseBoolOrOnOff(rawAz2Full, az2HasBrg ? undefined : az2.fullCircle)
      : (az2HasBrg ? undefined : az2.fullCircle);
    az2 = cloneZone({
      ...az2,
      enabled: rawAz2En !== undefined ? parseBoolOrOnOff(rawAz2En, az2.enabled) : az2.enabled,
      innerNm: rawAz2In !== undefined ? rawAz2In : az2.innerNm,
      outerNm: rawAz2Out !== undefined ? rawAz2Out : az2.outerNm,
      startBrgDeg: rawAz2Start !== undefined ? rawAz2Start : az2.startBrgDeg,
      endBrgDeg: rawAz2End !== undefined ? rawAz2End : az2.endBrgDeg,
      bearingRef: rawAz2Ref !== undefined ? rawAz2Ref : az2.bearingRef,
      fullCircle: az2Full,
    }, cur.az2, true);
  }

  const rawG1Obj = ownProp(rs, "guard1");
  const g1Obj = rawG1Obj && typeof rawG1Obj === "object" && !Array.isArray(rawG1Obj) ? rawG1Obj : null;
  let guard1 = cur.guard1;
  if (
    g1Obj !== null ||
    ownProp(rs, "guard1Mode") !== undefined ||
    ownProp(rs, "guard1InnerNm") !== undefined ||
    ownProp(rs, "guard1OuterNm") !== undefined ||
    ownProp(rs, "guard1StartBrg") !== undefined ||
    ownProp(rs, "guard1EndBrg") !== undefined ||
    ownProp(rs, "guard1BearingRef") !== undefined ||
    ownProp(rs, "guard1FullCircle") !== undefined ||
    ownProp(rs, "guard1Level") !== undefined
  ) {
    let nextMode = guard1.mode;
    if (ownProp(rs, "guard1Mode") !== undefined) {
      nextMode = parseGuardMode(ownProp(rs, "guard1Mode"), guard1.mode);
    } else if (g1Obj !== null) {
      const rawEn = ownProp(g1Obj, "enabled") !== undefined ? ownProp(g1Obj, "enabled") : ownProp(g1Obj, "active");
      const rawMode = ownProp(g1Obj, "mode");
      if (rawEn !== undefined && parseBoolOrOnOff(rawEn, true) === false) {
        nextMode = "OFF";
      } else if (rawMode !== undefined) {
        nextMode = parseGuardMode(rawMode, guard1.mode);
      } else if (rawEn !== undefined && parseBoolOrOnOff(rawEn, false)) {
        nextMode = guard1.mode === "OFF" ? "IN" : guard1.mode;
      }
    }
    const rawG1In = ownProp(rs, "guard1InnerNm") !== undefined
      ? ownProp(rs, "guard1InnerNm")
      : (g1Obj ? ownProp(g1Obj, "innerNm") : undefined);
    const rawG1Out = ownProp(rs, "guard1OuterNm") !== undefined
      ? ownProp(rs, "guard1OuterNm")
      : (g1Obj ? ownProp(g1Obj, "outerNm") : undefined);
    const rawG1Start = ownProp(rs, "guard1StartBrg") !== undefined
      ? ownProp(rs, "guard1StartBrg")
      : (g1Obj ? (ownProp(g1Obj, "startBrgDeg") !== undefined ? ownProp(g1Obj, "startBrgDeg") : ownProp(g1Obj, "startDeg")) : undefined);
    const rawG1End = ownProp(rs, "guard1EndBrg") !== undefined
      ? ownProp(rs, "guard1EndBrg")
      : (g1Obj ? (ownProp(g1Obj, "endBrgDeg") !== undefined ? ownProp(g1Obj, "endBrgDeg") : ownProp(g1Obj, "endDeg")) : undefined);
    const rawG1Ref = ownProp(rs, "guard1BearingRef") !== undefined
      ? ownProp(rs, "guard1BearingRef")
      : (g1Obj ? (ownProp(g1Obj, "bearingRef") !== undefined ? ownProp(g1Obj, "bearingRef") : ownProp(g1Obj, "ref")) : undefined);
    const flatG1HasBrg =
      finiteNum(ownProp(rs, "guard1StartBrg"), null) !== null ||
      finiteNum(ownProp(rs, "guard1EndBrg"), null) !== null;
    const rawG1Full = ownProp(rs, "guard1FullCircle") !== undefined
      ? ownProp(rs, "guard1FullCircle")
      : (flatG1HasBrg ? undefined : (g1Obj ? ownProp(g1Obj, "fullCircle") : undefined));
    const rawG1Level = ownProp(rs, "guard1Level") !== undefined
      ? ownProp(rs, "guard1Level")
      : (g1Obj ? ownProp(g1Obj, "level") : undefined);
    const resetBase = nextMode !== guard1.mode;
    const g1HasBrg = finiteNum(rawG1Start, null) !== null || finiteNum(rawG1End, null) !== null;
    const g1Full = rawG1Full !== undefined
      ? parseBoolOrOnOff(rawG1Full, g1HasBrg ? undefined : guard1.fullCircle)
      : (g1HasBrg ? undefined : guard1.fullCircle);
    guard1 = cloneZone({
      ...guard1,
      mode: nextMode,
      innerNm: rawG1In !== undefined ? rawG1In : guard1.innerNm,
      outerNm: rawG1Out !== undefined ? rawG1Out : guard1.outerNm,
      startBrgDeg: rawG1Start !== undefined ? rawG1Start : guard1.startBrgDeg,
      endBrgDeg: rawG1End !== undefined ? rawG1End : guard1.endBrgDeg,
      bearingRef: rawG1Ref !== undefined ? rawG1Ref : guard1.bearingRef,
      fullCircle: g1Full,
      level: rawG1Level !== undefined ? rawG1Level : guard1.level,
      armed: resetBase ? false : guard1.armed,
      capturedIds: resetBase ? [] : guard1.capturedIds,
      departedIds: resetBase ? [] : guard1.departedIds,
    }, cur.guard1, false);
  }

  const rawG2Obj = ownProp(rs, "guard2");
  const g2Obj = rawG2Obj && typeof rawG2Obj === "object" && !Array.isArray(rawG2Obj) ? rawG2Obj : null;
  let guard2 = cur.guard2;
  if (
    g2Obj !== null ||
    ownProp(rs, "guard2Mode") !== undefined ||
    ownProp(rs, "guard2InnerNm") !== undefined ||
    ownProp(rs, "guard2OuterNm") !== undefined ||
    ownProp(rs, "guard2StartBrg") !== undefined ||
    ownProp(rs, "guard2EndBrg") !== undefined ||
    ownProp(rs, "guard2BearingRef") !== undefined ||
    ownProp(rs, "guard2FullCircle") !== undefined ||
    ownProp(rs, "guard2Level") !== undefined
  ) {
    let nextMode = guard2.mode;
    if (ownProp(rs, "guard2Mode") !== undefined) {
      nextMode = parseGuardMode(ownProp(rs, "guard2Mode"), guard2.mode);
    } else if (g2Obj !== null) {
      const rawEn = ownProp(g2Obj, "enabled") !== undefined ? ownProp(g2Obj, "enabled") : ownProp(g2Obj, "active");
      const rawMode = ownProp(g2Obj, "mode");
      if (rawEn !== undefined && parseBoolOrOnOff(rawEn, true) === false) {
        nextMode = "OFF";
      } else if (rawMode !== undefined) {
        nextMode = parseGuardMode(rawMode, guard2.mode);
      } else if (rawEn !== undefined && parseBoolOrOnOff(rawEn, false)) {
        nextMode = guard2.mode === "OFF" ? "IN" : guard2.mode;
      }
    }
    const rawG2In = ownProp(rs, "guard2InnerNm") !== undefined
      ? ownProp(rs, "guard2InnerNm")
      : (g2Obj ? ownProp(g2Obj, "innerNm") : undefined);
    const rawG2Out = ownProp(rs, "guard2OuterNm") !== undefined
      ? ownProp(rs, "guard2OuterNm")
      : (g2Obj ? ownProp(g2Obj, "outerNm") : undefined);
    const rawG2Start = ownProp(rs, "guard2StartBrg") !== undefined
      ? ownProp(rs, "guard2StartBrg")
      : (g2Obj ? (ownProp(g2Obj, "startBrgDeg") !== undefined ? ownProp(g2Obj, "startBrgDeg") : ownProp(g2Obj, "startDeg")) : undefined);
    const rawG2End = ownProp(rs, "guard2EndBrg") !== undefined
      ? ownProp(rs, "guard2EndBrg")
      : (g2Obj ? (ownProp(g2Obj, "endBrgDeg") !== undefined ? ownProp(g2Obj, "endBrgDeg") : ownProp(g2Obj, "endDeg")) : undefined);
    const rawG2Ref = ownProp(rs, "guard2BearingRef") !== undefined
      ? ownProp(rs, "guard2BearingRef")
      : (g2Obj ? (ownProp(g2Obj, "bearingRef") !== undefined ? ownProp(g2Obj, "bearingRef") : ownProp(g2Obj, "ref")) : undefined);
    const flatG2HasBrg =
      finiteNum(ownProp(rs, "guard2StartBrg"), null) !== null ||
      finiteNum(ownProp(rs, "guard2EndBrg"), null) !== null;
    const rawG2Full = ownProp(rs, "guard2FullCircle") !== undefined
      ? ownProp(rs, "guard2FullCircle")
      : (flatG2HasBrg ? undefined : (g2Obj ? ownProp(g2Obj, "fullCircle") : undefined));
    const rawG2Level = ownProp(rs, "guard2Level") !== undefined
      ? ownProp(rs, "guard2Level")
      : (g2Obj ? ownProp(g2Obj, "level") : undefined);
    const resetBase = nextMode !== guard2.mode;
    const g2HasBrg = finiteNum(rawG2Start, null) !== null || finiteNum(rawG2End, null) !== null;
    const g2Full = rawG2Full !== undefined
      ? parseBoolOrOnOff(rawG2Full, g2HasBrg ? undefined : guard2.fullCircle)
      : (g2HasBrg ? undefined : guard2.fullCircle);
    guard2 = cloneZone({
      ...guard2,
      mode: nextMode,
      innerNm: rawG2In !== undefined ? rawG2In : guard2.innerNm,
      outerNm: rawG2Out !== undefined ? rawG2Out : guard2.outerNm,
      startBrgDeg: rawG2Start !== undefined ? rawG2Start : guard2.startBrgDeg,
      endBrgDeg: rawG2End !== undefined ? rawG2End : guard2.endBrgDeg,
      bearingRef: rawG2Ref !== undefined ? rawG2Ref : guard2.bearingRef,
      fullCircle: g2Full,
      level: rawG2Level !== undefined ? rawG2Level : guard2.level,
      armed: resetBase ? false : guard2.armed,
      capturedIds: resetBase ? [] : guard2.capturedIds,
      departedIds: resetBase ? [] : guard2.departedIds,
    }, cur.guard2, false);
  }

  const rawAisObj = ownProp(rs, "ais");
  const aisObj = rawAisObj && typeof rawAisObj === "object" && !Array.isArray(rawAisObj) ? rawAisObj : null;
  const rawAisFiltersObj = ownProp(rs, "aisFilters");
  const aisFiltObj = rawAisFiltersObj && typeof rawAisFiltersObj === "object" && !Array.isArray(rawAisFiltersObj)
    ? rawAisFiltersObj
    : null;

  const rawRsFilterSector = ownProp(rs, "aisFilterSector");
  const hasFlatFilterSector = Boolean(
    rawRsFilterSector && typeof rawRsFilterSector === "object" && !Array.isArray(rawRsFilterSector)
  );
  const nestedSectorObj =
    (aisObj && ownProp(aisObj, "sectorFilter") && typeof ownProp(aisObj, "sectorFilter") === "object" && !Array.isArray(ownProp(aisObj, "sectorFilter"))
      ? ownProp(aisObj, "sectorFilter")
      : null) ||
    (aisFiltObj && ownProp(aisFiltObj, "sector") && typeof ownProp(aisFiltObj, "sector") === "object" && !Array.isArray(ownProp(aisFiltObj, "sector"))
      ? ownProp(aisFiltObj, "sector")
      : null) ||
    (aisFiltObj && (ownProp(aisFiltObj, "sectorEnabled") !== undefined || ownProp(aisFiltObj, "sectorStartDeg") !== undefined || ownProp(aisFiltObj, "sectorEndDeg") !== undefined)
      ? {
        enabled: ownProp(aisFiltObj, "sectorEnabled"),
        startBrgDeg: ownProp(aisFiltObj, "sectorStartDeg"),
        endBrgDeg: ownProp(aisFiltObj, "sectorEndDeg"),
        bearingRef: ownProp(aisFiltObj, "sectorBearingRef"),
      }
      : null);
  const effectiveSectorSrc = hasFlatFilterSector ? rawRsFilterSector : nestedSectorObj;
  let nextFilterSector = cur.ais.filterSector;
  if (effectiveSectorSrc) {
    const rawFsStart = ownProp(effectiveSectorSrc, "startBrgDeg") !== undefined
      ? ownProp(effectiveSectorSrc, "startBrgDeg")
      : ownProp(effectiveSectorSrc, "startDeg");
    const rawFsEnd = ownProp(effectiveSectorSrc, "endBrgDeg") !== undefined
      ? ownProp(effectiveSectorSrc, "endBrgDeg")
      : ownProp(effectiveSectorSrc, "endDeg");
    const hasStart = finiteNum(rawFsStart, null) !== null;
    const hasEnd = finiteNum(rawFsEnd, null) !== null;
    const fsStart = finiteNum(rawFsStart, nextFilterSector.startBrgDeg);
    const fsEnd = finiteNum(rawFsEnd, nextFilterSector.endBrgDeg);
    const rawExplicitFull = ownProp(effectiveSectorSrc, "fullCircle");
    const fsExplicitFull = rawExplicitFull !== undefined
      ? parseBoolOrOnOff(rawExplicitFull, (hasStart || hasEnd) ? undefined : nextFilterSector.fullCircle)
      : ((hasStart || hasEnd) ? undefined : nextFilterSector.fullCircle);
    const fsArc = normalizeSectorArc(fsStart, fsEnd, fsExplicitFull);
    const brgRefRaw = ownProp(effectiveSectorSrc, "bearingRef") !== undefined
      ? ownProp(effectiveSectorSrc, "bearingRef")
      : ownProp(effectiveSectorSrc, "ref");
    nextFilterSector = {
      enabled: parseBoolOrOnOff(ownProp(effectiveSectorSrc, "enabled"), nextFilterSector.enabled),
      startBrgDeg: fsArc.startBrgDeg,
      endBrgDeg: fsArc.endBrgDeg,
      bearingRef: brgRefRaw === "T" ? "T" : (brgRefRaw === "R" ? "R" : nextFilterSector.bearingRef),
      fullCircle: fsArc.fullCircle,
    };
  }

  const rawRsClasses = ownProp(rs, "aisFilterClasses");
  const aisObjClasses = aisObj
    ? (ownProp(aisObj, "classFilter") ?? ownProp(aisObj, "shipClass") ?? ownProp(aisObj, "filterClasses"))
    : undefined;
  const aisFiltClasses = aisFiltObj
    ? (ownProp(aisFiltObj, "classFilter") ?? ownProp(aisFiltObj, "shipClass") ?? ownProp(aisFiltObj, "filterClasses"))
    : undefined;
  const rawNestedClasses = aisObjClasses !== undefined ? aisObjClasses : aisFiltClasses;
  let nextFilterClasses = cur.ais.filterClasses;
  let parsedNestedClasses = null;
  if (rawRsClasses !== undefined) {
    const parsedCls = parseAisClassFilterValue(rawRsClasses);
    if (parsedCls !== null) nextFilterClasses = parsedCls;
  } else if (rawNestedClasses !== undefined) {
    parsedNestedClasses = parseAisClassFilterValue(rawNestedClasses);
    if (parsedNestedClasses !== null) nextFilterClasses = parsedNestedClasses;
  }

  const aisObjRange = aisObj
    ? (ownProp(aisObj, "rangeFilterNm") ?? ownProp(aisObj, "maxRangeNm") ?? ownProp(aisObj, "filterRangeNm"))
    : undefined;
  const aisFiltRange = aisFiltObj
    ? (ownProp(aisFiltObj, "rangeNm") ?? ownProp(aisFiltObj, "maxRangeNm") ?? ownProp(aisFiltObj, "rangeFilterNm"))
    : undefined;
  const rawNestedRange = aisObjRange !== undefined ? aisObjRange : aisFiltRange;
  const hasFlatFilterRange = ownProp(rs, "aisFilterRangeNm") !== undefined;
  const rawFilterRange = hasFlatFilterRange ? ownProp(rs, "aisFilterRangeNm") : rawNestedRange;

  const rawAisEnabled = ownProp(rs, "aisEnabled") !== undefined
    ? ownProp(rs, "aisEnabled")
    : (aisObj ? ownProp(aisObj, "enabled") : undefined);
  const hasNestedRangeFilter = !hasFlatFilterRange && finiteNum(rawNestedRange, null) !== null;
  const hasNestedSectorFilter =
    !hasFlatFilterSector &&
    nestedSectorObj !== null &&
    nextFilterSector.enabled === true &&
    (
      parseBoolOrOnOff(ownProp(nestedSectorObj, "enabled"), false) === true ||
      finiteNum(ownProp(nestedSectorObj, "startBrgDeg"), null) !== null ||
      finiteNum(ownProp(nestedSectorObj, "startDeg"), null) !== null ||
      finiteNum(ownProp(nestedSectorObj, "endBrgDeg"), null) !== null ||
      finiteNum(ownProp(nestedSectorObj, "endDeg"), null) !== null
    );
  const hasNestedClassFilter =
    rawRsClasses === undefined &&
    parsedNestedClasses !== null &&
    parsedNestedClasses.length < AIS_ALLOWED_CLASSES.length;
  const hasExplicitNestedFilter = hasNestedRangeFilter || hasNestedSectorFilter || hasNestedClassFilter;

  let nextAisDisplayMode = cur.ais.displayMode;
  if (ownProp(rs, "aisDisplayMode") !== undefined) {
    nextAisDisplayMode = parseAisDisplayMode(ownProp(rs, "aisDisplayMode"), cur.ais.displayMode);
  } else if (rawAisEnabled !== undefined && parseBoolOrOnOff(rawAisEnabled, true) === false) {
    nextAisDisplayMode = "OFF";
  } else if (hasExplicitNestedFilter && (cur.ais.displayMode !== "OFF" || parseBoolOrOnOff(rawAisEnabled, false))) {
    nextAisDisplayMode = "FILT";
  } else if (rawAisEnabled !== undefined && parseBoolOrOnOff(rawAisEnabled, false) && cur.ais.displayMode === "OFF") {
    nextAisDisplayMode = "ALL";
  }

  const rawActMmsis = ownProp(rs, "activatedAisMmsis") !== undefined
    ? ownProp(rs, "activatedAisMmsis")
    : (aisObj ? ownProp(aisObj, "activatedMmsis") : undefined);
  const rawSelMmsis = ownProp(rs, "selectedAisMmsi") !== undefined
    ? ownProp(rs, "selectedAisMmsi")
    : (aisObj
      ? (ownProp(aisObj, "selectedMmsis") !== undefined ? ownProp(aisObj, "selectedMmsis") : ownProp(aisObj, "selectedMmsi"))
      : undefined);
  let nextActivatedMmsis = cur.ais.activatedMmsis;
  if (rawActMmsis !== undefined) {
    nextActivatedMmsis = normalizeMmsiList(rawActMmsis);
  }
  let nextSelectedMmsis = cur.ais.selectedMmsis;
  if (rawSelMmsis !== undefined) {
    nextSelectedMmsis = normalizeMmsiList(rawSelMmsis);
  }
  if (nextSelectedMmsis.length > 0 && (rawActMmsis !== undefined || rawSelMmsis !== undefined)) {
    const actMerged = nextActivatedMmsis.slice();
    for (let i = 0; i < nextSelectedMmsis.length; i++) {
      if (!actMerged.includes(nextSelectedMmsis[i])) actMerged.push(nextSelectedMmsis[i]);
    }
    nextActivatedMmsis = actMerged;
  }
  let nextSleptMmsis = cur.ais.sleptMmsis;
  if ((rawActMmsis !== undefined || rawSelMmsis !== undefined) && cur.ais.sleptMmsis.length > 0) {
    const wokenMap = Object.create(null);
    if (rawActMmsis !== undefined) {
      for (let i = 0; i < nextActivatedMmsis.length; i++) wokenMap[nextActivatedMmsis[i]] = true;
    }
    if (rawSelMmsis !== undefined) {
      for (let i = 0; i < nextSelectedMmsis.length; i++) wokenMap[nextSelectedMmsis[i]] = true;
    }
    nextSleptMmsis = cur.ais.sleptMmsis.filter((m) => !wokenMap[m]);
  }

  const rawScaledSymbol = ownProp(rs, "aisScaledSymbolOn") !== undefined
    ? ownProp(rs, "aisScaledSymbolOn")
    : (aisObj
      ? (ownProp(aisObj, "scaledSymbolOn") !== undefined ? ownProp(aisObj, "scaledSymbolOn") : ownProp(aisObj, "scaledOutline"))
      : undefined);

  const ais = {
    ...cur.ais,
    displayMode: nextAisDisplayMode,
    filterRangeNm: rawFilterRange !== undefined
      ? roundInt(clamp(finiteNum(rawFilterRange, cur.ais.filterRangeNm), 1, 96))
      : cur.ais.filterRangeNm,
    filterSector: nextFilterSector,
    filterClasses: nextFilterClasses,
    cpaAlarmOn: ownProp(rs, "aisCpaAlarmOn") !== undefined
      ? parseBoolOrOnOff(ownProp(rs, "aisCpaAlarmOn"), cur.ais.cpaAlarmOn)
      : cur.ais.cpaAlarmOn,
    scaledSymbolOn: rawScaledSymbol !== undefined
      ? parseBoolOrOnOff(rawScaledSymbol, cur.ais.scaledSymbolOn)
      : cur.ais.scaledSymbolOn,
    activatedMmsis: nextActivatedMmsis,
    sleptMmsis: nextSleptMmsis,
    selectedMmsis: nextSelectedMmsis,
  };

  const rawFusObj = ownProp(rs, "fusion");
  const fusObj = rawFusObj && typeof rawFusObj === "object" && !Array.isArray(rawFusObj) ? rawFusObj : null;
  const rawFusEn = ownProp(rs, "fusionEnabled") !== undefined
    ? ownProp(rs, "fusionEnabled")
    : (fusObj ? ownProp(fusObj, "enabled") : undefined);
  const rawFusPrio = ownProp(rs, "fusionPriority") !== undefined
    ? ownProp(rs, "fusionPriority")
    : (fusObj ? ownProp(fusObj, "priority") : undefined);
  const rawFusR = ownProp(rs, "fusionRangeGateNm") !== undefined
    ? ownProp(rs, "fusionRangeGateNm")
    : (fusObj ? ownProp(fusObj, "rangeGateNm") : undefined);
  const rawFusB = ownProp(rs, "fusionBearingGateDeg") !== undefined
    ? ownProp(rs, "fusionBearingGateDeg")
    : (fusObj ? ownProp(fusObj, "bearingGateDeg") : undefined);
  const rawFusS = ownProp(rs, "fusionSpeedGateKn") !== undefined
    ? ownProp(rs, "fusionSpeedGateKn")
    : (fusObj ? ownProp(fusObj, "speedGateKn") : undefined);
  const rawFusC = ownProp(rs, "fusionCourseGateDeg") !== undefined
    ? ownProp(rs, "fusionCourseGateDeg")
    : (fusObj ? ownProp(fusObj, "courseGateDeg") : undefined);

  const fusion = {
    ...cur.fusion,
    enabled: rawFusEn !== undefined ? parseBoolOrOnOff(rawFusEn, cur.fusion.enabled) : cur.fusion.enabled,
    priority: rawFusPrio !== undefined ? parseFusionPriority(rawFusPrio, cur.fusion.priority) : cur.fusion.priority,
    rangeGateNm: rawFusR !== undefined
      ? round3(clamp(finiteNum(rawFusR, cur.fusion.rangeGateNm), 0.02, 2.0))
      : cur.fusion.rangeGateNm,
    bearingGateDeg: rawFusB !== undefined
      ? round3(clamp(finiteNum(rawFusB, cur.fusion.bearingGateDeg), 0.5, 15.0))
      : cur.fusion.bearingGateDeg,
    speedGateKn: rawFusS !== undefined
      ? round3(clamp(finiteNum(rawFusS, cur.fusion.speedGateKn), 0.5, 15.0))
      : cur.fusion.speedGateKn,
    courseGateDeg: rawFusC !== undefined
      ? round3(clamp(finiteNum(rawFusC, cur.fusion.courseGateDeg), 2.0, 60.0))
      : cur.fusion.courseGateDeg,
  };

  const trial = {
    ...cur.trial,
    mode: ownProp(rs, "trialMode") !== undefined
      ? parseTrialMode(ownProp(rs, "trialMode"), cur.trial.mode)
      : cur.trial.mode,
    trialCourseDeg: ownProp(rs, "trialCourseDeg") !== undefined
      ? roundDeg360_3(finiteNum(ownProp(rs, "trialCourseDeg"), cur.trial.trialCourseDeg))
      : cur.trial.trialCourseDeg,
    trialSpeedKn: ownProp(rs, "trialSpeedKn") !== undefined
      ? round3(clamp(finiteNum(ownProp(rs, "trialSpeedKn"), cur.trial.trialSpeedKn), 0, 99.9))
      : cur.trial.trialSpeedKn,
    delayMin: ownProp(rs, "trialDelayMin") !== undefined
      ? round3(clamp(finiteNum(ownProp(rs, "trialDelayMin"), cur.trial.delayMin), 0, 30))
      : cur.trial.delayMin,
  };

  let watchAlarm = cur.watchAlarm;
  if (ownProp(rs, "watchAlarmIntervalMin") !== undefined) {
    const nextInt = parseWatchIntervalMin(ownProp(rs, "watchAlarmIntervalMin"), cur.watchAlarm.intervalMin);
    if (nextInt !== cur.watchAlarm.intervalMin) {
      const fullSec = nextInt > 0 ? (fixtures.fastWatchTimer ? 10 : nextInt * 60) : 0;
      watchAlarm = {
        intervalMin: nextInt,
        enabled: nextInt > 0,
        remainingSec: fullSec,
        expired: false,
        color: "normal",
        frozen: false,
        displayFrozen: false,
        acked: false,
      };
    }
  }

  const rawAwObj = ownProp(rs, "anchorWatch");
  const awObj = rawAwObj && typeof rawAwObj === "object" && !Array.isArray(rawAwObj) ? rawAwObj : null;
  let anchorWatch = cur.anchorWatch;
  if (awObj !== null || ownProp(rs, "anchorWatchMode") !== undefined || ownProp(rs, "anchorWatchRadiusNm") !== undefined) {
    const rawAwEn = ownProp(rs, "anchorWatchMode") !== undefined
      ? ownProp(rs, "anchorWatchMode")
      : (awObj
        ? (ownProp(awObj, "enabled") !== undefined
          ? ownProp(awObj, "enabled")
          : (ownProp(awObj, "active") !== undefined ? ownProp(awObj, "active") : ownProp(awObj, "mode")))
        : undefined);
    const rawAwRad = ownProp(rs, "anchorWatchRadiusNm") !== undefined
      ? ownProp(rs, "anchorWatchRadiusNm")
      : (awObj ? (ownProp(awObj, "radiusNm") !== undefined ? ownProp(awObj, "radiusNm") : ownProp(awObj, "limitNm")) : undefined);
    const nextEn = rawAwEn !== undefined
      ? parseBoolOrOnOff(rawAwEn, anchorWatch.enabled)
      : anchorWatch.enabled;
    const nextRad = rawAwRad !== undefined
      ? round4(clamp(finiteNum(rawAwRad, anchorWatch.radiusNm), 0.01, 5.0))
      : anchorWatch.radiusNm;
    const rawDropLat = awObj
      ? (ownProp(awObj, "dropLat") !== undefined
        ? ownProp(awObj, "dropLat")
        : (ownProp(awObj, "anchorLat") !== undefined ? ownProp(awObj, "anchorLat") : ownProp(awObj, "lat")))
      : undefined;
    const rawDropLon = awObj
      ? (ownProp(awObj, "dropLon") !== undefined
        ? ownProp(awObj, "dropLon")
        : (ownProp(awObj, "anchorLon") !== undefined ? ownProp(awObj, "anchorLon") : ownProp(awObj, "lon")))
      : undefined;
    const explicitLat = finiteNum(rawDropLat, null);
    const explicitLon = finiteNum(rawDropLon, null);
    const hasExplicitDrop = explicitLat !== null && explicitLon !== null;
    anchorWatch = {
      ...anchorWatch,
      enabled: nextEn,
      radiusNm: nextRad,
      radiusM: round2(nextRad * METERS_PER_NM),
      dropLat: nextEn ? (hasExplicitDrop ? round6(clamp(explicitLat, -85, 85)) : anchorWatch.dropLat) : null,
      dropLon: nextEn ? (hasExplicitDrop ? round6(wrapLon180(explicitLon)) : anchorWatch.dropLon) : null,
      dragging: nextEn ? anchorWatch.dragging : false,
      acked: nextEn ? anchorWatch.acked : false,
    };
  }

  const targetListSort = ownProp(rs, "targetListSort") !== undefined
    ? parseTargetListSort(ownProp(rs, "targetListSort"), cur.targetListSort)
    : cur.targetListSort;

  const lastRadarRangeNm = ownProp(rs, "rangeNm") !== undefined
    ? clamp(finiteNum(ownProp(rs, "rangeNm"), cur.lastRadarRangeNm), 0.125, 120)
    : cur.lastRadarRangeNm;

  return {
    ...cur,
    vectorMode,
    vectorTimeMin,
    pastPosnInterval,
    pastPosnPoints,
    pastPosnMode,
    cpaAlarmOn,
    cpaLimitNm,
    tcpaLimitMin,
    speedSource,
    manualSpeedKn,
    setDeg,
    driftKn,
    stabilizationMode: getFar2127StabilizationMode(speedSource),
    az1,
    az2,
    guard1,
    guard2,
    ais,
    fusion,
    trial,
    watchAlarm,
    anchorWatch,
    targetListSort,
    lastRadarRangeNm,
  };
}

export function stepFar2127ArpaAis(state, input = {}) {
  const rawCur = normalizeState(state);
  const inp = input && typeof input === "object" ? input : {};
  const worldState = ownProp(inp, "worldState");
  const maritimeBus = ownProp(inp, "maritimeBus");
  const radarState = ownProp(inp, "radarState");
  const scenario = ownProp(inp, "scenario");
  const fixtures = resolveFixtures(ownProp(inp, "fixtures"), radarState);

  const cur = applyRadarStateConfig(rawCur, radarState, fixtures);
  const simTick = truncInt(
    ownProp(inp, "simTick"),
    finiteNum(
      worldState && ownProp(worldState, "simTick"),
      finiteNum(maritimeBus && ownProp(maritimeBus, "simTick"), cur.lastSimTick + 1)
    )
  );
  const explicitDt = finiteNum(ownProp(inp, "dtSec"), null);
  const dtSec = explicitDt !== null && explicitDt > 0
    ? clamp(explicitDt, 0.05, 3600)
    : (cur.lastOwnship !== null && simTick > cur.lastSimTick ? clamp(simTick - cur.lastSimTick, 1, 3600) : 1);

  const ownship = sanitizeOwnship(worldState && ownProp(worldState, "ownship"))
    || sanitizeOwnship(maritimeBus && ownProp(maritimeBus, "ownship"))
    || cur.lastOwnship;

  const hdgValid = !fixtures.headingSensorFault && ownship !== null && ownship.hdgDeg !== null;
  const transmitting = isRadarTransmitting(radarState);
  const radarEchoesAvailable = transmitting && !fixtures.triggerFault && !fixtures.videoFault && !fixtures.azimuthFault;

  const shadowedMap = buildShadowedMap(ownProp(inp, "shadowedTargetIds"));
  const visiblePeakInfo = buildVisiblePeakMap(ownProp(inp, "visibleContacts"));
  const blindSectors = extractBlindSectors(radarState, scenario);

  const scenarioMetaByMmsi = buildScenarioMetaMap(scenario);
  const radarIndex = buildRadarContactIndex({
    ownship,
    worldState,
    maritimeBus,
    scenario,
    scenarioMetaByMmsi,
    buoys: ownProp(inp, "buoys"),
    shadowedMap,
    visiblePeakInfo,
    blindSectors,
    hdgValid,
  });

  const stabilizeTicks = fixtures.fastArpaAcq
    ? FAR2127_RADAR_SPECS.arpaFastStabilizeTicks
    : FAR2127_RADAR_SPECS.arpaStabilizeTicks;
  const lostMissTicks = fixtures.fastArpaAcq ? 2 : 5;
  const ownTrueVx = ownship ? ownship.sogKn * Math.sin(ownship.cogDeg * DEG_TO_RAD) : 0;
  const ownTrueVy = ownship ? ownship.sogKn * Math.cos(ownship.cogDeg * DEG_TO_RAD) : 0;

  // Pass 1: Update raw radar observations, stabilization & lost state for all existing TT tracks
  const pass1Targets = [];
  const trackedSourceIds = Object.create(null);
  const trackedMmsis = Object.create(null);

  for (let i = 0; i < cur.arpaTargets.length; i++) {
    const prev = cur.arpaTargets[i];
    const prevNum = clamp(
      roundInt(
        finiteNum(ownProp(prev, "targetNumber"), parseTargetNumberFromId(ownProp(prev, "targetId")) ?? (i + 1)),
        i + 1
      ),
      1,
      FAR2127_RADAR_SPECS.maxArpaTargets
    );
    const prevTargetId = safeString(ownProp(prev, "targetId"), "").trim() || formatTargetId(prevNum);
    const prevSourceId = safeString(ownProp(prev, "sourceId"), "");
    const rawPrevMmsi = ownProp(prev, "mmsi");
    const prevMmsi = typeof rawPrevMmsi === "string" && rawPrevMmsi ? rawPrevMmsi : null;
    const prevIsBuoy = ownProp(prev, "isBuoy") === true;
    const prevAcqType = ownProp(prev, "acquisitionType") === "A" ? "A" : "M";
    const rawPrevAzZone = ownProp(prev, "azZoneId");
    const prevAzZoneId = typeof rawPrevAzZone === "string" && rawPrevAzZone ? rawPrevAzZone : null;
    const prevRefTarget = ownProp(prev, "referenceTarget") === true;
    const prevPastHistory = sanitizePastHistory(ownProp(prev, "pastPosHistory"));
    const rawPrevLastPast = finiteNum(ownProp(prev, "lastPastPosTick"), null);
    const prevLastPastTick = rawPrevLastPast !== null ? truncInt(rawPrevLastPast, 0) : null;

    if (prevSourceId) trackedSourceIds[prevSourceId] = true;
    if (prevMmsi) trackedMmsis[prevMmsi] = true;

    const contact = (prevSourceId ? radarIndex.byKey[prevSourceId] : null)
      || (prevMmsi ? radarIndex.byKey[prevMmsi] : null)
      || null;
    const detected = Boolean(
      radarEchoesAvailable &&
      ownship &&
      contact &&
      contact.radarVisible &&
      contact.rcsSqm > 0 &&
      !contact.shadowed &&
      !contact.inBlindSector &&
      contact.rawRangeNm <= FAR2127_RADAR_SPECS.maxArpaRangeNm + 1e-9
    );

    if (detected) {
      const nextAcqTicks = Math.max(0, truncInt(ownProp(prev, "acqTicks"), 0)) + 1;
      const stabilized = ownProp(prev, "stabilized") === true || nextAcqTicks >= stabilizeTicks;
      const status = stabilized ? "tracking" : "acquiring";

      let tvx = 0;
      let tvy = 0;
      let trueSogKn = 0;
      let trueCogDeg = 0;
      let hasVel = false;

      if (contact.sogKn !== null && contact.cogDeg !== null) {
        const rad = contact.cogDeg * DEG_TO_RAD;
        tvx = contact.sogKn * Math.sin(rad);
        tvy = contact.sogKn * Math.cos(rad);
        trueSogKn = contact.sogKn;
        trueCogDeg = contact.cogDeg;
        hasVel = true;
      } else {
        const prevLat = finiteNum(ownProp(prev, "lat"), null);
        const prevLon = finiteNum(ownProp(prev, "lon"), null);
        const prevTick = finiteNum(ownProp(prev, "lastSeenTick"), null);
        const dtVelSec = prevTick !== null && simTick > prevTick ? (simTick - prevTick) : dtSec;
        if (prevLat !== null && prevLon !== null && dtVelSec > 0) {
          const stepOff = tangentPlaneOffsetNm(prevLat, prevLon, contact.lat, contact.lon);
          const dtHr = dtVelSec / 3600;
          tvx = clamp(stepOff.dxNm / dtHr, -MAX_PHYS_SPEED_KN, MAX_PHYS_SPEED_KN);
          tvy = clamp(stepOff.dyNm / dtHr, -MAX_PHYS_SPEED_KN, MAX_PHYS_SPEED_KN);
          const spd = Math.hypot(tvx, tvy);
          trueSogKn = round3(clamp(spd, 0, MAX_PHYS_SPEED_KN));
          trueCogDeg = spd > 1e-6 ? roundDeg360_3(Math.atan2(tvx, tvy) * RAD_TO_DEG) : 0;
          hasVel = true;
        }
      }

      const rvxKn = hasVel
        ? clamp(tvx - ownTrueVx, -MAX_PHYS_SPEED_KN, MAX_PHYS_SPEED_KN)
        : clamp(finiteNum(ownProp(prev, "rvxKn"), 0), -MAX_PHYS_SPEED_KN, MAX_PHYS_SPEED_KN);
      const rvyKn = hasVel
        ? clamp(tvy - ownTrueVy, -MAX_PHYS_SPEED_KN, MAX_PHYS_SPEED_KN)
        : clamp(finiteNum(ownProp(prev, "rvyKn"), 0), -MAX_PHYS_SPEED_KN, MAX_PHYS_SPEED_KN);
      const relSpeedSq = rvxKn * rvxKn + rvyKn * rvyKn;
      const relSpeedKn = round3(Math.sqrt(relSpeedSq));
      const relCourseDeg = relSpeedSq > 1e-12
        ? roundDeg360_3(Math.atan2(rvxKn, rvyKn) * RAD_TO_DEG)
        : 0;

      const enc = safeComputeEncounter(ownship, {
        lat: contact.lat,
        lon: contact.lon,
        cogDeg: trueCogDeg,
        sogKn: trueSogKn,
      });

      pass1Targets.push({
        targetNumber: prevNum,
        targetId: prevTargetId,
        sourceId: prevSourceId,
        mmsi: prevMmsi,
        isBuoy: prevIsBuoy,
        name: contact.name || safeString(ownProp(prev, "name"), ""),
        status,
        stabilized,
        acqTicks: nextAcqTicks,
        missTicks: 0,
        lostAcked: false,
        acquisitionType: prevAcqType,
        azZoneId: prevAzZoneId,
        referenceTarget: prevRefTarget,
        isRef: prevRefTarget,
        fused: false,
        fusedWithMmsi: null,
        fusionBadge: null,
        lat: contact.lat,
        lon: contact.lon,
        dxNm: round4(contact.dxNm),
        dyNm: round4(contact.dyNm),
        rangeNm: enc.rangeNm,
        rawBearingDeg: enc.bearingDeg,
        relBearingDeg: enc.relBearingDeg,
        trueCogDeg,
        trueSogKn,
        rvxKn: round4(rvxKn),
        rvyKn: round4(rvyKn),
        relSpeedKn: enc.relSpeedKn,
        relCourseDeg,
        rawCpaNm: enc.cpaNm,
        rawTcpaMin: enc.tcpaMin,
        pastPosHistory: prevPastHistory,
        lastPastPosTick: prevLastPastTick,
        lastSeenTick: simTick,
        rcsSqm: contact.rcsSqm,
      });
    } else {
      const prevStatusRaw = safeString(ownProp(prev, "status"), "acquiring");
      const prevStatus = prevStatusRaw === "tracking" || prevStatusRaw === "lost" ? prevStatusRaw : "acquiring";
      const nextMiss = Math.max(0, truncInt(ownProp(prev, "missTicks"), 0)) + 1;
      const becameLost = nextMiss >= lostMissTicks;
      const nextStatus = becameLost ? "lost" : prevStatus;
      const lostAcked = becameLost
        ? (prevStatus === "lost" ? ownProp(prev, "lostAcked") === true : false)
        : false;
      const prevLat = finiteNum(ownProp(prev, "lat"), null);
      const prevLon = finiteNum(ownProp(prev, "lon"), null);
      const rawPrevLastSeen = finiteNum(ownProp(prev, "lastSeenTick"), null);
      pass1Targets.push({
        targetNumber: prevNum,
        targetId: prevTargetId,
        sourceId: prevSourceId,
        mmsi: prevMmsi,
        isBuoy: prevIsBuoy,
        name: safeString(ownProp(prev, "name"), ""),
        status: nextStatus,
        stabilized: ownProp(prev, "stabilized") === true,
        acqTicks: Math.max(0, truncInt(ownProp(prev, "acqTicks"), 0)),
        missTicks: nextMiss,
        lostAcked,
        acquisitionType: prevAcqType,
        azZoneId: prevAzZoneId,
        referenceTarget: prevRefTarget,
        isRef: prevRefTarget,
        dangerous: false,
        ttOrigDangerous: false,
        aisOrigDangerous: false,
        fused: false,
        fusedWithMmsi: null,
        fusionBadge: null,
        lat: prevLat !== null ? round6(clamp(prevLat, -85, 85)) : null,
        lon: prevLon !== null ? round6(wrapLon180(prevLon)) : null,
        dxNm: round4(clamp(finiteNum(ownProp(prev, "dxNm"), 0), -MAX_PHYS_RANGE_NM, MAX_PHYS_RANGE_NM)),
        dyNm: round4(clamp(finiteNum(ownProp(prev, "dyNm"), 0), -MAX_PHYS_RANGE_NM, MAX_PHYS_RANGE_NM)),
        rangeNm: round3(clamp(finiteNum(ownProp(prev, "rangeNm"), 0), 0, MAX_PHYS_RANGE_NM)),
        rawBearingDeg: finiteNum(ownProp(prev, "bearingDeg"), null),
        relBearingDeg: finiteNum(ownProp(prev, "relBearingDeg"), null),
        trueCogDeg: finiteNum(ownProp(prev, "trueCogDeg"), null) !== null ? roundDeg360_3(finiteNum(ownProp(prev, "trueCogDeg"), 0)) : null,
        trueSogKn: finiteNum(ownProp(prev, "trueSogKn"), null) !== null ? round3(clamp(finiteNum(ownProp(prev, "trueSogKn"), 0), 0, MAX_PHYS_SPEED_KN)) : null,
        relCourseDeg: finiteNum(ownProp(prev, "relCourseDeg"), null) !== null ? roundDeg360_3(finiteNum(ownProp(prev, "relCourseDeg"), 0)) : null,
        relSpeedKn: finiteNum(ownProp(prev, "relSpeedKn"), null) !== null ? round3(clamp(finiteNum(ownProp(prev, "relSpeedKn"), 0), 0, MAX_PHYS_SPEED_KN)) : null,
        rvxKn: round4(clamp(finiteNum(ownProp(prev, "rvxKn"), 0), -MAX_PHYS_SPEED_KN, MAX_PHYS_SPEED_KN)),
        rvyKn: round4(clamp(finiteNum(ownProp(prev, "rvyKn"), 0), -MAX_PHYS_SPEED_KN, MAX_PHYS_SPEED_KN)),
        rawCpaNm: finiteNum(ownProp(prev, "cpaNm"), null),
        rawTcpaMin: finiteNum(ownProp(prev, "tcpaMin"), null),
        pastPosHistory: prevPastHistory,
        lastPastPosTick: prevLastPastTick,
        lastSeenTick: rawPrevLastSeen !== null ? truncInt(rawPrevLastSeen, 0) : null,
        rcsSqm: round3(clamp(finiteNum(ownProp(prev, "rcsSqm"), 0), 0, MAX_PHYS_RCS_SQM)),
      });
    }
  }

  // Step 2: Reference Target Ground Stabilization & Ownship Effective Velocity
  const refSolution = computeFar2127RefSpeedVector(pass1Targets, ownship, { hdgValid });
  const refTargetIds = refSolution.refTargetIds;
  const stabilizationMode = getFar2127StabilizationMode(cur.speedSource);

  const hRad = hdgValid ? normalizeDeg360(ownship.hdgDeg) * DEG_TO_RAD : 0;
  const ownSpeedValid = deriveOwnSpeedValid({
    speedSource: cur.speedSource,
    hdgValid,
    ownship,
    refSolution,
    manualSpeedKn: cur.manualSpeedKn,
    faultFlags: fixtures,
    requireOwnship: true,
  });
  const velEst = computeOwnshipVelocityEstimate(cur, ownship, refSolution, hdgValid, ownSpeedValid);
  const ownVxEst = velEst.ownVxEst;
  const ownVyEst = velEst.ownVyEst;

  const effectiveVectorMode = (cur.vectorMode === "TRUE" && hdgValid && ownSpeedValid) ? "TRUE" : "REL";
  const effectivePastPosnMode = (cur.pastPosnMode === "TRUE" && hdgValid && ownSpeedValid) ? "TRUE" : "REL";
  const pastIntervalSec = Object.hasOwn(PAST_POSN_INTERVAL_SECONDS, cur.pastPosnInterval)
    ? PAST_POSN_INTERVAL_SECONDS[cur.pastPosnInterval]
    : 0;
  const ownshipVector = makeVectorObj(
    effectiveVectorMode,
    cur.vectorTimeMin,
    effectiveVectorMode === "TRUE" && cur.vectorTimeMin > 0 && hdgValid && ownSpeedValid,
    0,
    0,
    ownVxEst,
    ownVyEst
  );

  // Pass 2: Finalize TT True/Rel Kinematics, BCR/BCT, Danger, Vectors & Past Positions
  const arpaTargets = [];
  for (let i = 0; i < pass1Targets.length; i++) {
    const t = pass1Targets[i];
    const tNum = clamp(
      roundInt(
        finiteNum(ownProp(t, "targetNumber"), parseTargetNumberFromId(ownProp(t, "targetId")) ?? (i + 1)),
        i + 1
      ),
      1,
      FAR2127_RADAR_SPECS.maxArpaTargets
    );
    const tId = safeString(ownProp(t, "targetId"), "").trim() || formatTargetId(tNum);
    const tSourceId = safeString(ownProp(t, "sourceId"), "");
    const rawTMmsi = ownProp(t, "mmsi");
    const tMmsi = typeof rawTMmsi === "string" && rawTMmsi ? rawTMmsi : null;
    const tIsBuoy = ownProp(t, "isBuoy") === true;
    const tName = safeString(ownProp(t, "name"), "");
    const tStatusRaw = safeString(ownProp(t, "status"), "acquiring");
    const tStatus = tStatusRaw === "tracking" || tStatusRaw === "lost" ? tStatusRaw : "acquiring";
    const tStabilized = ownProp(t, "stabilized") === true;
    const tAcqTicks = Math.max(0, truncInt(ownProp(t, "acqTicks"), 0));
    const tMissTicks = Math.max(0, truncInt(ownProp(t, "missTicks"), 0));
    const tLostAcked = ownProp(t, "lostAcked") === true;
    const tAcqType = ownProp(t, "acquisitionType") === "A" ? "A" : "M";
    const rawTAzZone = ownProp(t, "azZoneId");
    const tAzZoneId = typeof rawTAzZone === "string" && rawTAzZone ? rawTAzZone : null;
    const tRefTarget = ownProp(t, "referenceTarget") === true;
    const tLat = finiteNum(ownProp(t, "lat"), null);
    const tLon = finiteNum(ownProp(t, "lon"), null);
    const tDxNm = finiteNum(ownProp(t, "dxNm"), 0);
    const tDyNm = finiteNum(ownProp(t, "dyNm"), 0);
    const tRangeNm = finiteNum(ownProp(t, "rangeNm"), 0);
    const tRawBearing = finiteNum(ownProp(t, "rawBearingDeg"), null);
    const tRelBearing = finiteNum(ownProp(t, "relBearingDeg"), null);
    const tTrueCog = finiteNum(ownProp(t, "trueCogDeg"), null);
    const tTrueSog = finiteNum(ownProp(t, "trueSogKn"), null);
    const tRelCourse = finiteNum(ownProp(t, "relCourseDeg"), null);
    const tRelSpeed = finiteNum(ownProp(t, "relSpeedKn"), null);
    const tRvxKn = finiteNum(ownProp(t, "rvxKn"), 0);
    const tRvyKn = finiteNum(ownProp(t, "rvyKn"), 0);
    const tRawCpa = finiteNum(ownProp(t, "rawCpaNm"), null);
    const tRawTcpa = finiteNum(ownProp(t, "rawTcpaMin"), null);
    const tPastHistory = sanitizePastHistory(ownProp(t, "pastPosHistory"));
    const rawTLastPast = finiteNum(ownProp(t, "lastPastPosTick"), null);
    const tLastPastTick = rawTLastPast !== null ? truncInt(rawTLastPast, 0) : null;
    const rawTLastSeen = finiteNum(ownProp(t, "lastSeenTick"), null);
    const tLastSeenTick = rawTLastSeen !== null ? truncInt(rawTLastSeen, 0) : null;
    const tRcsSqm = finiteNum(ownProp(t, "rcsSqm"), 0);

    if (tStatus === "tracking") {
      const bearingDeg = hdgValid
        ? (tRawBearing !== null
          ? roundDeg360_3(tRawBearing)
          : (ownship && ownship.hdgDeg !== null && tRelBearing !== null
            ? roundDeg360_3(ownship.hdgDeg + tRelBearing)
            : null))
        : null;
      const bearingRef = (hdgValid && bearingDeg !== null) ? "T" : "R";

      const tvxEst = ownVxEst + tRvxKn;
      const tvyEst = ownVyEst + tRvyKn;
      const estSpdSq = tvxEst * tvxEst + tvyEst * tvyEst;
      const cogDeg = (hdgValid && ownSpeedValid)
        ? (estSpdSq > 1e-12 ? roundDeg360_3(Math.atan2(tvxEst, tvyEst) * RAD_TO_DEG) : 0)
        : null;
      const sogKn = (hdgValid && ownSpeedValid) ? round3(Math.sqrt(estSpdSq)) : null;
      const courseRef = (hdgValid && ownSpeedValid) ? "T" : "R";

      const cpaNm = tRawCpa;
      const tcpaMin = tRawTcpa;
      const bc = computeFar2127BowCrossing(
        ownship,
        { dxNm: tDxNm, dyNm: tDyNm, rvxKn: tRvxKn, rvyKn: tRvyKn },
        { headingValid: hdgValid && !fixtures.headlineFault }
      );
      const dangerous = Boolean(
        cur.cpaAlarmOn &&
        cpaNm !== null &&
        tcpaMin !== null &&
        tcpaMin > 0 &&
        tcpaMin <= cur.tcpaLimitMin &&
        cpaNm <= cur.cpaLimitNm
      );

      const vecVx = effectiveVectorMode === "TRUE" ? tvxEst : tRvxKn;
      const vecVy = effectiveVectorMode === "TRUE" ? tvyEst : tRvyKn;
      const vector = makeVectorObj(
        effectiveVectorMode,
        cur.vectorTimeMin,
        cur.vectorTimeMin > 0,
        tDxNm,
        tDyNm,
        vecVx,
        vecVy
      );

      const pastUp = updatePastHistory(
        tPastHistory,
        tLastPastTick,
        simTick,
        pastIntervalSec,
        tLat,
        tLon,
        tDxNm,
        tDyNm
      );
      const pastPositions = projectPastPositions(
        pastUp.history,
        cur.pastPosnPoints,
        effectivePastPosnMode,
        ownship,
        pastIntervalSec
      );

      arpaTargets.push({
        targetNumber: tNum,
        targetId: tId,
        sourceId: tSourceId,
        mmsi: tMmsi,
        isBuoy: tIsBuoy,
        name: tName,
        status: "tracking",
        stabilized: true,
        acqTicks: tAcqTicks,
        missTicks: tMissTicks,
        lostAcked: false,
        acquisitionType: tAcqType,
        azZoneId: tAzZoneId,
        referenceTarget: tRefTarget,
        isRef: tRefTarget,
        dangerous,
        ttOrigDangerous: dangerous,
        aisOrigDangerous: false,
        fused: false,
        fusedWithMmsi: null,
        fusionBadge: null,
        lat: tLat,
        lon: tLon,
        dxNm: tDxNm,
        dyNm: tDyNm,
        rangeNm: tRangeNm,
        bearingDeg,
        relBearingDeg: tRelBearing,
        bearingRef,
        courseRef,
        cogDeg,
        sogKn,
        trueCogDeg: tTrueCog,
        trueSogKn: tTrueSog,
        relCourseDeg: tRelCourse,
        relSpeedKn: tRelSpeed,
        rvxKn: tRvxKn,
        rvyKn: tRvyKn,
        cpaNm,
        tcpaMin,
        bcrNm: bc.bcrNm,
        bctMin: bc.bctMin,
        vector,
        pastPositions,
        pastPosHistory: pastUp.history,
        lastPastPosTick: pastUp.lastTick,
        lastSeenTick: tLastSeenTick,
        rcsSqm: tRcsSqm,
      });
    } else {
      const isLost = tStatus === "lost";
      const bearingDeg = hdgValid
        ? (tRawBearing !== null
          ? roundDeg360_3(tRawBearing)
          : (!isLost && ownship && ownship.hdgDeg !== null && tRelBearing !== null
            ? roundDeg360_3(ownship.hdgDeg + tRelBearing)
            : null))
        : null;
      const pastPositions = isLost
        ? []
        : projectPastPositions(
          tPastHistory,
          cur.pastPosnPoints,
          effectivePastPosnMode,
          ownship,
          pastIntervalSec
        );
      arpaTargets.push({
        targetNumber: tNum,
        targetId: tId,
        sourceId: tSourceId,
        mmsi: tMmsi,
        isBuoy: tIsBuoy,
        name: tName,
        status: tStatus,
        stabilized: tStabilized,
        acqTicks: tAcqTicks,
        missTicks: tMissTicks,
        lostAcked: tLostAcked,
        acquisitionType: tAcqType,
        azZoneId: tAzZoneId,
        referenceTarget: tRefTarget,
        isRef: tRefTarget,
        dangerous: false,
        ttOrigDangerous: false,
        aisOrigDangerous: false,
        fused: false,
        fusedWithMmsi: null,
        fusionBadge: null,
        lat: tLat,
        lon: tLon,
        dxNm: tDxNm,
        dyNm: tDyNm,
        rangeNm: tRangeNm,
        bearingDeg,
        relBearingDeg: tRelBearing,
        bearingRef: (hdgValid && bearingDeg !== null) ? "T" : "R",
        courseRef: "R",
        cogDeg: null,
        sogKn: null,
        trueCogDeg: tTrueCog,
        trueSogKn: tTrueSog,
        relCourseDeg: isLost ? null : tRelCourse,
        relSpeedKn: isLost ? null : tRelSpeed,
        rvxKn: tRvxKn,
        rvyKn: tRvyKn,
        cpaNm: null,
        tcpaMin: null,
        bcrNm: null,
        bctMin: null,
        vector: makeVectorObj(effectiveVectorMode, cur.vectorTimeMin, false, tDxNm, tDyNm, 0, 0),
        pastPositions,
        pastPosHistory: tPastHistory,
        lastPastPosTick: tLastPastTick,
        lastSeenTick: tLastSeenTick,
        rcsSqm: tRcsSqm,
      });
    }
  }

  // Step 3: Auto-Acquisition Zones (AZ1, AZ2)
  const effectiveRadarGain = resolveEffectiveRadarGain(radarState);
  const signalPeakLevel = finiteNum(
    ownProp(inp, "signalPeakLevel"),
    radarState && typeof radarState === "object" ? finiteNum(ownProp(radarState, "signalPeakLevel"), null) : null
  );
  let targetFullMan = cur.targetFullMan;
  let targetFullAuto = cur.targetFullAuto;
  let lastCapacityCue = cur.lastCapacityCue;
  let azTriggeredFull = false;

  if (
    radarEchoesAvailable &&
    ownship &&
    (cur.az1.enabled || cur.az2.enabled) &&
    !(effectiveRadarGain !== null && effectiveRadarGain <= 0)
  ) {
    const candidates = [];
    for (let i = 0; i < radarIndex.list.length; i++) {
      const c = radarIndex.list[i];
      if (!c.radarVisible || c.rcsSqm <= 0 || c.shadowed || c.inBlindSector) continue;
      if (c.rawRangeNm > FAR2127_RADAR_SPECS.maxArpaRangeNm + 1e-9) continue;
      if (
        !isContactVisibleInFeed(c, visiblePeakInfo, {
          minPeakLevel: null,
          maxRangeNm: cur.lastRadarRangeNm,
          effectiveRadarGain,
          signalPeakLevel,
        })
      ) {
        continue;
      }
      if (trackedSourceIds[c.sourceId] || (c.mmsi && trackedMmsis[c.mmsi])) continue;
      candidates.push(c);
    }
    candidates.sort((a, b) => {
      if (a.rangeNm !== b.rangeNm) return a.rangeNm - b.rangeNm;
      return compareAscii(a.sourceId, b.sourceId);
    });

    const activeZones = [];
    if (cur.az1.enabled && (cur.az1.bearingRef !== "T" || hdgValid)) activeZones.push(cur.az1);
    if (cur.az2.enabled && (cur.az2.bearingRef !== "T" || hdgValid)) activeZones.push(cur.az2);

    for (let z = 0; z < activeZones.length; z++) {
      const zone = activeZones[z];
      const clampedZone = {
        ...zone,
        outerNm: Math.min(zone.outerNm, FAR2127_RADAR_SPECS.maxArpaRangeNm),
      };
      for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
        const c = candidates[cIdx];
        if (trackedSourceIds[c.sourceId] || (c.mmsi && trackedMmsis[c.mmsi])) continue;
        const brgForZone = clampedZone.bearingRef === "T" ? c.bearingDeg : normalizeDeg360(c.relBearingDeg);
        if (!isPointInFar2127Sector(c.rangeNm, brgForZone, clampedZone)) continue;

        if (arpaTargets.length >= FAR2127_RADAR_SPECS.maxArpaTargets) {
          azTriggeredFull = true;
          targetFullAuto = true;
          lastCapacityCue = "TARGET FULL (AUTO)";
          break;
        }

        const slot = allocateLowestArpaSlot(arpaTargets);
        const autoTrack = createInitialArpaTrack({
          targetNumber: slot,
          contact: c,
          ownship,
          hdgValid,
          acquisitionType: "A",
          azZoneId: clampedZone.id,
          simTick,
          vectorMode: effectiveVectorMode,
          vectorTimeMin: cur.vectorTimeMin,
        });
        arpaTargets.push(autoTrack);
        trackedSourceIds[c.sourceId] = true;
        if (c.mmsi) trackedMmsis[c.mmsi] = true;
      }
      if (azTriggeredFull) break;
    }
    arpaTargets.sort((a, b) => a.targetNumber - b.targetNumber);
  }

  if (arpaTargets.length < FAR2127_RADAR_SPECS.maxArpaTargets) {
    targetFullMan = false;
    targetFullAuto = false;
    lastCapacityCue = null;
  }
  const capacityStatus = arpaTargets.length >= FAR2127_RADAR_SPECS.maxArpaTargets ? "TARGET-FULL" : null;

  // Step 4: AIS Layer (1000-Cap, Filters, States, Scaled Outlines, NO CPA/TCPA FOR AIS)
  const sensorCpaInvalid = Boolean(fixtures.headingSensorFault || fixtures.gpsSensorFault || !ownSpeedValid);
  const noCpaTcpaWarning = Boolean(sensorCpaInvalid || !cur.ais.cpaAlarmOn);
  const cpaAlarmCue = noCpaTcpaWarning ? "NO CPA/TCPA FOR AIS" : null;

  const prevAisHistoryByMmsi = Object.create(null);
  for (let i = 0; i < cur.ais.targets.length; i++) {
    const pa = cur.ais.targets[i];
    const paMmsi = pa && typeof pa === "object" ? safeString(ownProp(pa, "mmsi"), "") : "";
    const paHist = pa && typeof pa === "object" ? ownProp(pa, "pastPosHistory") : null;
    if (paMmsi && Array.isArray(paHist) && paHist.length > 0) {
      prevAisHistoryByMmsi[paMmsi] = {
        history: paHist,
        lastTick: finiteNum(ownProp(pa, "lastPastPosTick"), null),
      };
    }
  }

  const activatedMap = Object.create(null);
  for (let i = 0; i < cur.ais.activatedMmsis.length; i++) activatedMap[cur.ais.activatedMmsis[i]] = true;
  const sleptMap = Object.create(null);
  for (let i = 0; i < cur.ais.sleptMmsis.length; i++) sleptMap[cur.ais.sleptMmsis[i]] = true;
  const selectedMap = Object.create(null);
  for (let i = 0; i < cur.ais.selectedMmsis.length; i++) selectedMap[cur.ais.selectedMmsis[i]] = true;
  const classAllowedMap = Object.create(null);
  for (let i = 0; i < cur.ais.filterClasses.length; i++) classAllowedMap[cur.ais.filterClasses[i]] = true;

  let nextAis = {
    ...cur.ais,
    feedActive: !fixtures.aisFeedFault,
    noCpaTcpaWarning,
    cpaAlarmCue,
    targetFull: false,
    capacityStatus: null,
    totalReceived: 0,
    displayedCount: 0,
    filteredOutCount: 0,
    droppedCount: 0,
    targets: [],
  };

  if (!fixtures.aisFeedFault) {
    const metaByMmsi = scenarioMetaByMmsi;
    const rawSource = (maritimeBus && Array.isArray(ownProp(maritimeBus, "aisTargets")))
      ? ownProp(maritimeBus, "aisTargets")
      : (worldState && Array.isArray(ownProp(worldState, "targets")) ? ownProp(worldState, "targets") : []);

    const seenRawMmsi = Object.create(null);
    const combinedRaw = [];
    for (let i = 0; i < rawSource.length; i++) {
      const a = rawSource[i];
      if (!a || typeof a !== "object") continue;
      const mmsi = safeString(ownProp(a, "mmsi"), "").trim();
      if (!mmsi || seenRawMmsi[mmsi]) continue;
      const meta = metaByMmsi[mmsi] || null;
      const aisEnabled = (meta ? ownProp(meta, "aisEnabled") !== false : true) && ownProp(a, "aisEnabled") !== false;
      if (!aisEnabled) continue;
      seenRawMmsi[mmsi] = true;
      combinedRaw.push(a);
    }

    // Deterministic stress1000Ais augmentation when incoming feed has < 1020 entries
    if (fixtures.stress1000Ais && combinedRaw.length < 1020) {
      const needed = 1020 - combinedRaw.length;
      const stressSeed = (scenario && Number.isSafeInteger(ownProp(scenario, "seed")))
        ? ownProp(scenario, "seed")
        : 21279;
      const scenOwn = scenario && typeof scenario === "object"
        ? (ownProp(scenario, "ownship") || ownProp(scenario, "syntheticOwnship") || null)
        : null;
      const anchorLat = finiteNum(scenOwn && ownProp(scenOwn, "lat"), null)
        ?? (ownship ? ownship.lat : 11.2);
      const anchorLon = finiteNum(scenOwn && ownProp(scenOwn, "lon"), null)
        ?? (ownship ? ownship.lon : 109.5);
      const generated = generateFar2127StressTargets(needed, {
        originLat: clamp(anchorLat, -85, 85),
        originLon: wrapLon180(anchorLon),
        seed: stressSeed,
        minRangeNm: 1.5,
        maxRangeNm: 42.0,
        mmsiStart: 574910001,
        aisEnabled: true,
        radarVisible: true,
        aisClass: "A",
        namePrefix: "AIS STRESS",
      });
      const dtHr = Math.max(0, simTick) / 3600;
      for (let i = 0; i < generated.length; i++) {
        const g = generated[i];
        if (!seenRawMmsi[g.mmsi]) {
          seenRawMmsi[g.mmsi] = true;
          if (dtHr > 0 && Number.isFinite(g.sogKn) && g.sogKn > 0) {
            const cogRad = normalizeDeg360(g.cogDeg) * DEG_TO_RAD;
            const distNm = g.sogKn * dtHr;
            const dLat = (distNm * Math.cos(cogRad)) / 60;
            const nextLat = clamp(g.lat + dLat, -85, 85);
            const meanCos = Math.max(0.1, Math.cos(((g.lat + nextLat) * 0.5) * DEG_TO_RAD));
            const dLon = (distNm * Math.sin(cogRad)) / (60 * meanCos);
            const nextLon = wrapLon180(g.lon + dLon);
            combinedRaw.push({ ...g, lat: round6(nextLat), lon: round6(nextLon) });
          } else {
            combinedRaw.push(g);
          }
        }
      }
    }

    const totalReceived = combinedRaw.length;
    const aisTargetFull = totalReceived >= FAR2127_RADAR_SPECS.maxAisTargets;

    if (cur.ais.displayMode === "OFF") {
      nextAis = {
        ...cur.ais,
        feedActive: true,
        noCpaTcpaWarning,
        cpaAlarmCue,
        targetFull: aisTargetFull,
        capacityStatus: aisTargetFull ? "TARGET-FULL" : null,
        totalReceived,
        displayedCount: 0,
        filteredOutCount: Math.min(totalReceived, FAR2127_RADAR_SPECS.maxAisTargets),
        droppedCount: Math.max(0, totalReceived - FAR2127_RADAR_SPECS.maxAisTargets),
        targets: [],
      };
    } else {
    const evaluatedAis = [];
    const ownHdgVal = hdgValid && ownship ? ownship.hdgDeg : null;
    const sinH = Math.sin(hRad);
    const cosH = Math.cos(hRad);

    for (let i = 0; i < combinedRaw.length; i++) {
      const a = combinedRaw[i];
      const mmsi = safeString(ownProp(a, "mmsi"), "").trim();
      const meta = metaByMmsi[mmsi] || null;
      const lat = finiteNum(ownProp(a, "lat"), null);
      const lon = finiteNum(ownProp(a, "lon"), null);
      const cogRaw = finiteNum(ownProp(a, "cogDeg"), 0);
      const sogRaw = clamp(finiteNum(ownProp(a, "sogKn"), 0), 0, MAX_PHYS_SPEED_KN);
      const hdgRaw = finiteNum(ownProp(a, "hdgDeg"), cogRaw);
      const rotRaw = clamp(finiteNum(ownProp(a, "rotDegPerMin"), 0), -MAX_PHYS_SPEED_KN, MAX_PHYS_SPEED_KN);
      const lengthM = round3(clamp(finiteNum(ownProp(a, "lengthM"), finiteNum(meta && ownProp(meta, "lengthM"), 30)), 0, MAX_PHYS_DIM_M));
      const beamM = round3(clamp(finiteNum(ownProp(a, "beamM"), finiteNum(meta && ownProp(meta, "beamM"), 8)), 0, MAX_PHYS_DIM_M));
      const navStatus = truncInt(ownProp(a, "navStatus"), finiteNum(meta && ownProp(meta, "navStatus"), 0));
      const shipType = truncInt(ownProp(a, "shipType"), finiteNum(meta && ownProp(meta, "shipType"), 70));
      // ITU-R M.1371-5 Table 53 & SOLAS Ch. V Reg. 19: only shipType 37 (Pleasure craft) defaults
      // to Class B when aisClass and scenario metadata are absent; shipType 36 (Sailing) defaults
      // to Class A unless explicit aisClass or scenario meta.aisClass declares "B".
      const inferredDefaultClass = shipType === 37 ? "B" : "A";
      const aisClass = parseValidAisClass(ownProp(a, "aisClass"))
        ?? parseValidAisClass(meta && ownProp(meta, "aisClass"))
        ?? inferredDefaultClass;
      const imoRaw = ownProp(a, "imo") ?? (meta && ownProp(meta, "imo"));
      const imoStr = safeString(imoRaw, "").trim();
      const imo = imoStr ? imoStr : null;
      const destination = safeString(ownProp(a, "destination"), safeString(meta && ownProp(meta, "destination"), ""));
      const draughtRaw = finiteNum(ownProp(a, "draughtM"), finiteNum(meta && ownProp(meta, "draughtM"), null));
      const draughtM = draughtRaw !== null ? clamp(draughtRaw, 0, MAX_PHYS_DIM_M) : null;
      const callSign = safeString(ownProp(a, "callSign"), safeString(meta && ownProp(meta, "callSign"), ""));
      const name = safeString(ownProp(a, "name"), safeString(meta && ownProp(meta, "name"), mmsi));
      const isLost = ownProp(a, "lost") === true || lat === null || lon === null;

      let rangeNm = null;
      let bearingDeg = null;
      let relBearingDeg = null;
      let dxNm = 0;
      let dyNm = 0;
      let cpaNm = null;
      let tcpaMin = null;
      let bcrNm = null;
      let bctMin = null;
      let rvxKn = 0;
      let rvyKn = 0;
      const tvx = sogRaw * Math.sin(normalizeDeg360(cogRaw) * DEG_TO_RAD);
      const tvy = sogRaw * Math.cos(normalizeDeg360(cogRaw) * DEG_TO_RAD);

      if (!isLost && ownship && !fixtures.gpsSensorFault) {
        const off = tangentPlaneOffsetNm(ownship.lat, ownship.lon, lat, lon);
        dxNm = off.dxNm;
        dyNm = off.dyNm;
        rangeNm = round3(off.rangeNm);
        const brgRounded = roundDeg360_3(off.bearingDeg);
        bearingDeg = hdgValid ? brgRounded : null;
        relBearingDeg = (hdgValid && ownHdgVal !== null)
          ? round3(normalizeSignedDeg180(off.bearingDeg - ownHdgVal))
          : null;
        rvxKn = tvx - ownTrueVx;
        rvyKn = tvy - ownTrueVy;
        if (!sensorCpaInvalid) {
          const relSpeedSq = rvxKn * rvxKn + rvyKn * rvyKn;
          let tcpaHr = 0;
          let cpaRaw = off.rangeNm;
          if (relSpeedSq > EPS_VEL_SQ) {
            tcpaHr = -(dxNm * rvxKn + dyNm * rvyKn) / relSpeedSq;
            if (tcpaHr > 0) {
              cpaRaw = Math.hypot(dxNm + rvxKn * tcpaHr, dyNm + rvyKn * tcpaHr);
            }
          }
          cpaNm = round3(cpaRaw);
          tcpaMin = round3(tcpaHr * 60);
          const bc = (hdgValid && !fixtures.headlineFault)
            ? computeBowCrossingPrecomputed(dxNm, dyNm, rvxKn, rvyKn, sinH, cosH)
            : { bcrNm: null, bctMin: null };
          bcrNm = bc.bcrNm;
          bctMin = bc.bctMin;
        }
      }

      const dangerous = Boolean(
        !isLost &&
        cur.ais.cpaAlarmOn &&
        !sensorCpaInvalid &&
        cur.ais.displayMode !== "OFF" &&
        cpaNm !== null &&
        tcpaMin !== null &&
        tcpaMin > 0 &&
        tcpaMin <= cur.tcpaLimitMin &&
        cpaNm <= cur.cpaLimitNm
      );
      const selected = Boolean(selectedMap[mmsi]);
      const activated = Boolean((activatedMap[mmsi] || selected || dangerous) && !sleptMap[mmsi]) || dangerous || selected;

      let aisState = "SLEEPING";
      if (isLost) aisState = "LOST";
      else if (dangerous) aisState = "DANGEROUS";
      else if (selected) aisState = "SELECTED";
      else if (activated) aisState = "ACTIVATED";

      const scaledOutline = computeAisScaledOutline(
        cur.ais.scaledSymbolOn,
        cur.lastRadarRangeNm,
        lengthM,
        beamM,
        rangeNm
      );

      const showVec = Boolean(!isLost && (activated || selected || dangerous) && cur.vectorTimeMin > 0 && rangeNm !== null);
      const vecVx = effectiveVectorMode === "TRUE" ? tvx : rvxKn;
      const vecVy = effectiveVectorMode === "TRUE" ? tvy : rvyKn;
      const vector = makeVectorObj(effectiveVectorMode, cur.vectorTimeMin, showVec, dxNm, dyNm, vecVx, vecVy);

      let pastPositions = [];
      let pastPosHistory = [];
      let lastPastPosTick = null;
      if (!isLost && (activated || selected || dangerous) && rangeNm !== null) {
        const prevHist = prevAisHistoryByMmsi[mmsi];
        const up = updatePastHistory(
          prevHist ? prevHist.history : [],
          prevHist ? prevHist.lastTick : null,
          simTick,
          pastIntervalSec,
          lat,
          lon,
          dxNm,
          dyNm
        );
        pastPosHistory = up.history;
        lastPastPosTick = up.lastTick;
        pastPositions = projectPastPositions(up.history, cur.pastPosnPoints, effectivePastPosnMode, ownship, pastIntervalSec);
      }

      evaluatedAis.push({
        mmsi,
        name,
        callSign,
        navStatus,
        shipType,
        aisClass,
        imo,
        destination,
        draughtM: draughtM !== null ? round3(draughtM) : null,
        lengthM,
        beamM,
        lat: lat !== null ? round6(clamp(lat, -85, 85)) : null,
        lon: lon !== null ? round6(wrapLon180(lon)) : null,
        dxNm: round4(dxNm),
        dyNm: round4(dyNm),
        rangeNm,
        bearingDeg,
        relBearingDeg,
        sogKn: round3(sogRaw),
        cogDeg: roundDeg360_3(cogRaw),
        hdgDeg: roundDeg360_3(hdgRaw),
        rotDegPerMin: round3(rotRaw),
        cpaNm,
        tcpaMin,
        bcrNm,
        bctMin,
        aisState,
        activated,
        selected,
        dangerous,
        aisOrigDangerous: dangerous,
        lost: isLost,
        scaledOutline,
        fused: false,
        fusedWithTargetId: null,
        fusionBadge: null,
        vector,
        pastPositions,
        pastPosHistory,
        lastPastPosTick,
      });
    }

    // Apply 1000-target capacity cap with deterministic priority preservation
    let capped = evaluatedAis;
    let droppedCount = 0;
    if (evaluatedAis.length > FAR2127_RADAR_SPECS.maxAisTargets) {
      capped = [...evaluatedAis].sort((a, b) => {
        const ra = a.selected ? 0 : (a.dangerous ? 1 : (a.activated ? 2 : 3));
        const rb = b.selected ? 0 : (b.dangerous ? 1 : (b.activated ? 2 : 3));
        if (ra !== rb) return ra - rb;
        const da = a.rangeNm !== null ? a.rangeNm : Number.POSITIVE_INFINITY;
        const db = b.rangeNm !== null ? b.rangeNm : Number.POSITIVE_INFINITY;
        if (da !== db) return da - db;
        return compareAscii(a.mmsi, b.mmsi);
      }).slice(0, FAR2127_RADAR_SPECS.maxAisTargets);
      droppedCount = evaluatedAis.length - FAR2127_RADAR_SPECS.maxAisTargets;
    }

    // Apply displayMode & filters (feedActive is true on this step inside !fixtures.aisFeedFault)
    const displayed = filterAisTargetsByDisplayMode({ ...cur.ais, feedActive: true }, capped);

    nextAis = {
      ...cur.ais,
      feedActive: true,
      noCpaTcpaWarning,
      cpaAlarmCue,
      targetFull: aisTargetFull,
      capacityStatus: aisTargetFull ? "TARGET-FULL" : null,
      totalReceived,
      displayedCount: displayed.length,
      filteredOutCount: Math.max(0, capped.length - displayed.length),
      droppedCount,
      targets: displayed,
    };
    }
  }

  // Step 5: [FUSION] TT / AIS Target Association (36-bucket spatial pre-filter + 4 gates + 1-to-1 greedy)
  let fusionPairs = [];
  let finalArpaTargets = arpaTargets;
  if (
    cur.fusion.enabled &&
    hdgValid &&
    nextAis.feedActive &&
    !fixtures.gpsSensorFault &&
    nextAis.displayMode !== "OFF" &&
    arpaTargets.length > 0 &&
    nextAis.targets.length > 0
  ) {
    const fused = associateFusionPairs(arpaTargets, nextAis.targets, cur.fusion, {
      effectiveVectorMode,
      vectorTimeMin: cur.vectorTimeMin,
      ownship,
    });
    finalArpaTargets = fused.arpaTargets;
    nextAis = { ...nextAis, targets: fused.aisTargets };
    fusionPairs = fused.fusionPairs;
  }

  // Step 6: Dual Guard Zones (GUARD 1 & GUARD 2)
  const guard1 = evaluateGuardZoneSingle(
    cur.guard1,
    radarIndex.list,
    radarEchoesAvailable,
    hdgValid,
    visiblePeakInfo.hasVisibleFeed,
    cur.lastRadarRangeNm,
    effectiveRadarGain,
    signalPeakLevel
  );
  const guard2 = evaluateGuardZoneSingle(
    cur.guard2,
    radarIndex.list,
    radarEchoesAvailable,
    hdgValid,
    visiblePeakInfo.hasVisibleFeed,
    cur.lastRadarRangeNm,
    effectiveRadarGain,
    signalPeakLevel
  );

  // Step 7: Watch Alarm (0:00 Red Freeze) & Anchor Watch
  let watchAlarm = cur.watchAlarm;
  if (watchAlarm.enabled && watchAlarm.intervalMin > 0) {
    if (watchAlarm.expired) {
      watchAlarm = {
        ...watchAlarm,
        remainingSec: 0,
        expired: true,
        color: "red",
        frozen: true,
        displayFrozen: true,
      };
    } else {
      const baseRem = (fixtures.fastWatchTimer && watchAlarm.remainingSec > 10)
        ? 10
        : watchAlarm.remainingSec;
      const nextRem = Math.max(0, round3(baseRem - dtSec));
      const expired = nextRem <= 0;
      watchAlarm = {
        ...watchAlarm,
        remainingSec: expired ? 0 : nextRem,
        expired,
        color: expired ? "red" : "normal",
        frozen: expired,
        displayFrozen: expired,
      };
    }
  }

  let anchorWatch = cur.anchorWatch;
  if (anchorWatch.enabled) {
    let dropLat = anchorWatch.dropLat;
    let dropLon = anchorWatch.dropLon;
    if (!fixtures.gpsSensorFault && (dropLat === null || dropLon === null) && ownship) {
      dropLat = ownship.lat;
      dropLon = ownship.lon;
    }
    if (!fixtures.gpsSensorFault && ownship && dropLat !== null && dropLon !== null) {
      const driftOff = tangentPlaneOffsetNm(dropLat, dropLon, ownship.lat, ownship.lon);
      const driftNm = round4(driftOff.rangeNm);
      const driftM = round2(driftNm * METERS_PER_NM);
      const driftBearingDeg = driftNm > 1e-9 ? roundDeg360_3(driftOff.bearingDeg) : 0;
      const dragging = driftNm > anchorWatch.radiusNm + 1e-9;
      anchorWatch = {
        ...anchorWatch,
        dropLat,
        dropLon,
        driftNm,
        driftM,
        driftBearingDeg,
        dragging,
        acked: dragging ? anchorWatch.acked : false,
      };
    } else {
      anchorWatch = {
        ...anchorWatch,
        dropLat,
        dropLon,
        driftNm: 0,
        driftM: 0,
        driftBearingDeg: fixtures.gpsSensorFault ? null : 0,
        dragging: false,
        acked: false,
      };
    }
  } else {
    anchorWatch = {
      ...anchorWatch,
      driftNm: 0,
      driftM: 0,
      driftBearingDeg: 0,
      dragging: false,
      acked: false,
    };
  }

  // Step 8: Assemble Next State & Unified Priority Alarm Queue
  const keptAisMmsis = Object.create(null);
  for (let i = 0; i < nextAis.targets.length; i++) {
    const m = safeString(ownProp(nextAis.targets[i], "mmsi"), "");
    if (m) keptAisMmsis[m] = true;
  }
  const nextTargetDataSlots = scrubTargetDataSlotsForAis(cur.targetDataSlots, keptAisMmsis);
  const nextState = {
    ...cur,
    lastSimTick: simTick,
    lastOwnship: ownship,
    effectiveVectorMode,
    stabilizationMode,
    ownSpeedValid,
    hdgValid,
    ownshipVector,
    arpaTargets: finalArpaTargets,
    refTargetIds,
    refTargets: refTargetIds.slice(),
    refSpeedKn: refSpeedFromSolution(refSolution),
    refSolution,
    targetFullMan,
    targetFullAuto,
    capacityStatus,
    lastCapacityCue,
    targetDataSlots: nextTargetDataSlots,
    guard1,
    guard2,
    ais: nextAis,
    fusion: {
      ...cur.fusion,
      pairs: fusionPairs,
    },
    watchAlarm,
    anchorWatch,
  };

  const alarmDescriptors = buildActiveAlarmDescriptorsFromState(nextState, fixtures);
  nextState.alarms = buildPriorityAlarms(cur.alarms, alarmDescriptors, simTick);

  return nextState;
}

/* ========================================================================== *
 * 7. Trial Maneuver (OFF, STATIC, DYNAMIC) — Strictly Pure & Non-Mutating
 * ========================================================================== */

export function computeFar2127TrialManeuver(state, params = {}) {
  const cur = state && typeof state === "object" ? normalizeState(state) : initialFar2127ArpaAisState();
  const p = params && typeof params === "object" ? params : {};
  const ownship = sanitizeOwnship(ownProp(p, "ownship")) || cur.lastOwnship;
  const rawTrial = ownProp(p, "trialParams") && typeof ownProp(p, "trialParams") === "object"
    ? ownProp(p, "trialParams")
    : cur.trial;

  const mode = parseTrialMode(ownProp(rawTrial, "mode"), cur.trial.mode);
  const cpaLimitNm = round3(clamp(finiteNum(ownProp(p, "cpaLimitNm"), cur.cpaLimitNm), 0.1, 20.0));
  const tcpaLimitMin = roundInt(clamp(finiteNum(ownProp(p, "tcpaLimitMin"), cur.tcpaLimitMin), 1, 99));
  const vectorMode = ownProp(rawTrial, "vectorMode") !== undefined
    ? (safeString(ownProp(rawTrial, "vectorMode"), "").toUpperCase() === "TRUE" ? "TRUE" : "REL")
    : cur.effectiveVectorMode;
  const vectorTimeMin = ownProp(rawTrial, "vectorTimeMin") !== undefined
    ? parseVectorTimeMin(ownProp(rawTrial, "vectorTimeMin"), cur.vectorTimeMin)
    : cur.vectorTimeMin;

  if (mode === "OFF" || !ownship) {
    return {
      active: false,
      mode: "OFF",
      symbol: null,
      statusCue: null,
      trialCourseDeg: cur.trial.trialCourseDeg,
      trialSpeedKn: cur.trial.trialSpeedKn,
      delayMin: cur.trial.delayMin,
      turnRateDegPerSec: cur.trial.turnRateDegPerSec,
      accelKnPerSec: cur.trial.accelKnPerSec,
      settleTimeMin: 0,
      ownshipPath: [],
      targets: [],
      dangerousInTrial: 0,
      dangerousCount: 0,
      allSafe: true,
    };
  }

  const c0 = normalizeDeg360(ownship.cogDeg ?? ownship.hdgDeg ?? 0);
  const s0 = clamp(finiteNum(ownship.sogKn, 0), 0, MAX_PHYS_SPEED_KN);
  const cT = roundDeg360_3(finiteNum(ownProp(rawTrial, "trialCourseDeg"), c0));
  const sT = round3(clamp(finiteNum(ownProp(rawTrial, "trialSpeedKn"), s0), 0, 99.9));
  const delayMin = round3(clamp(finiteNum(ownProp(rawTrial, "delayMin"), 0), 0, 30));
  const turnRateDegPerSec = round3(clamp(finiteNum(ownProp(rawTrial, "turnRateDegPerSec"), 1.0), 0.1, 20.0));
  const accelKnPerSec = round4(clamp(finiteNum(ownProp(rawTrial, "accelKnPerSec"), 0.05), 0.005, 5.0));

  const ovx0 = s0 * Math.sin(c0 * DEG_TO_RAD);
  const ovy0 = s0 * Math.cos(c0 * DEG_TO_RAD);
  const ovxT = sT * Math.sin(cT * DEG_TO_RAD);
  const ovyT = sT * Math.cos(cT * DEG_TO_RAD);
  const tDelayHr = delayMin / 60;

  // Phase 1 end position at t = tDelayHr
  const delayEndX = ovx0 * tDelayHr;
  const delayEndY = ovy0 * tDelayHr;

  // Phase 2 precomputed ownship trajectory
  const ownTimeHr = [tDelayHr];
  const ownX = [delayEndX];
  const ownY = [delayEndY];

  let tTransSec = 0;
  if (mode === "DYNAMIC") {
    let dC = normalizeSignedDeg180(cT - c0);
    if (Math.abs(dC + 180) < 1e-9) dC = 180;
    const dS = sT - s0;
    const tTurnSec = Math.abs(dC) / turnRateDegPerSec;
    const tAccelSec = Math.abs(dS) / accelKnPerSec;
    tTransSec = Math.max(tTurnSec, tAccelSec);

    if (tTransSec > 1e-9) {
      const turnDir = dC >= 0 ? 1 : -1;
      const spDir = dS >= 0 ? 1 : -1;
      let remC = Math.abs(dC);
      let remS = Math.abs(dS);
      let curC = c0;
      let curS = s0;
      let ox = delayEndX;
      let oy = delayEndY;
      let elapsed = 0;
      const dtStep = tTransSec <= 1200 ? 1.0 : (tTransSec / 1200);

      while (elapsed < tTransSec - 1e-9) {
        let dt = Math.min(dtStep, tTransSec - elapsed);
        if (remC > 1e-9) {
          const turnCap = Math.min(1.0, 2.0 / turnRateDegPerSec, remC / turnRateDegPerSec);
          if (turnCap > 1e-9 && turnCap < dt) dt = turnCap;
        }
        if (remS > 1e-9) {
          const accelEnd = remS / accelKnPerSec;
          if (accelEnd > 1e-9 && accelEnd < dt) dt = accelEnd;
        }
        const stepC = Math.min(remC, turnRateDegPerSec * dt);
        const stepS = Math.min(remS, accelKnPerSec * dt);
        const cMid = normalizeDeg360(curC + turnDir * stepC * 0.5);
        const sMid = curS + spDir * stepS * 0.5;
        const dtHr = dt / 3600;
        ox += sMid * Math.sin(cMid * DEG_TO_RAD) * dtHr;
        oy += sMid * Math.cos(cMid * DEG_TO_RAD) * dtHr;
        curC = normalizeDeg360(curC + turnDir * stepC);
        curS = curS + spDir * stepS;
        remC = Math.max(0, remC - stepC);
        remS = Math.max(0, remS - stepS);
        elapsed += dt;
        ownTimeHr.push(tDelayHr + elapsed / 3600);
        ownX.push(ox);
        ownY.push(oy);
      }
    }
  }

  const M = ownTimeHr.length - 1;
  const tSettleHr = ownTimeHr[M];
  const settleX = ownX[M];
  const settleY = ownY[M];
  const settleTimeMin = round3(tSettleHr * 60);

  // Build compact downsampled ownshipPath (<= 62 points) for PPI overlay
  const ownshipPath = [{ timeMin: 0, dxNm: 0, dyNm: 0 }];
  if (delayMin > 0) {
    ownshipPath.push({ timeMin: round3(delayMin), dxNm: round4(delayEndX), dyNm: round4(delayEndY) });
  }
  if (M > 0) {
    const stride = Math.max(1, Math.ceil(M / 58));
    for (let m = stride; m < M; m += stride) {
      ownshipPath.push({
        timeMin: round3(ownTimeHr[m] * 60),
        dxNm: round4(ownX[m]),
        dyNm: round4(ownY[m]),
      });
    }
    ownshipPath.push({
      timeMin: settleTimeMin,
      dxNm: round4(settleX),
      dyNm: round4(settleY),
    });
  }
  if (vectorTimeMin > 0) {
    const endHr = Math.max(tSettleHr, vectorTimeMin / 60);
    const postHr = endHr - tSettleHr;
    if (postHr > 1e-6) {
      ownshipPath.push({
        timeMin: round3(endHr * 60),
        dxNm: round4(settleX + ovxT * postHr),
        dyNm: round4(settleY + ovyT * postHr),
      });
    }
  }

  const arpaList = Array.isArray(ownProp(p, "arpaTargets")) ? ownProp(p, "arpaTargets") : cur.arpaTargets;
  const aisList = Array.isArray(ownProp(p, "aisTargets")) ? ownProp(p, "aisTargets") : cur.ais.targets;

  const sinCT = Math.sin(cT * DEG_TO_RAD);
  const cosCT = Math.cos(cT * DEG_TO_RAD);

  const evaluateSingleKinematics = (t) => {
    if (!t || typeof t !== "object") return null;

    let dx0 = null;
    let dy0 = null;
    const tLat = finiteNum(ownProp(t, "lat"), null);
    const tLon = finiteNum(ownProp(t, "lon"), null);
    if (tLat !== null && tLon !== null) {
      const off = tangentPlaneOffsetNm(ownship.lat, ownship.lon, tLat, tLon);
      dx0 = off.dxNm;
      dy0 = off.dyNm;
    } else {
      const rDx = finiteNum(ownProp(t, "dxNm"), null);
      const rDy = finiteNum(ownProp(t, "dyNm"), null);
      if (rDx !== null && rDy !== null) {
        dx0 = clamp(rDx, -MAX_PHYS_RANGE_NM, MAX_PHYS_RANGE_NM);
        dy0 = clamp(rDy, -MAX_PHYS_RANGE_NM, MAX_PHYS_RANGE_NM);
      } else {
        const rngRaw = finiteNum(ownProp(t, "rangeNm"), null);
        const brg = finiteNum(ownProp(t, "bearingDeg"), null);
        if (rngRaw !== null && rngRaw >= 0 && brg !== null) {
          const rng = clamp(rngRaw, 0, MAX_PHYS_RANGE_NM);
          const rad = normalizeDeg360(brg) * DEG_TO_RAD;
          dx0 = rng * Math.sin(rad);
          dy0 = rng * Math.cos(rad);
        }
      }
    }
    if (dx0 === null || dy0 === null) return null;

    const tgtSogRaw = finiteNum(ownProp(t, "trueSogKn"), finiteNum(ownProp(t, "sogKn"), null));
    const tgtCog = finiteNum(ownProp(t, "trueCogDeg"), finiteNum(ownProp(t, "cogDeg"), null));
    if (tgtSogRaw === null || tgtCog === null) return null;

    const tgtSog = clamp(tgtSogRaw, 0, MAX_PHYS_SPEED_KN);
    const tvx = tgtSog * Math.sin(normalizeDeg360(tgtCog) * DEG_TO_RAD);
    const tvy = tgtSog * Math.cos(normalizeDeg360(tgtCog) * DEG_TO_RAD);

    // Phase 1: Analytic min on [0, tDelayHr]
    const rvx1 = tvx - ovx0;
    const rvy1 = tvy - ovy0;
    const a1 = rvx1 * rvx1 + rvy1 * rvy1;
    const t1Unclamped = a1 > EPS_VEL_SQ ? -(dx0 * rvx1 + dy0 * rvy1) / a1 : 0;
    const t1 = tDelayHr > 0 ? clamp(t1Unclamped, 0, tDelayHr) : 0;
    const rx1 = dx0 + rvx1 * t1;
    const ry1 = dy0 + rvy1 * t1;
    let bestT = t1;
    let bestDistSq = rx1 * rx1 + ry1 * ry1;
    let bestPhase = "PRE_MANEUVER";

    // Phase 2 (DYNAMIC): exact single-pass all-segment chord minimum scan on [tDelayHr, tSettleHr]
    if (M > 0) {
      let rxPrev = dx0 + tvx * ownTimeHr[0] - ownX[0];
      let ryPrev = dy0 + tvy * ownTimeHr[0] - ownY[0];
      let p2BestSq = rxPrev * rxPrev + ryPrev * ryPrev;
      let p2BestT = ownTimeHr[0];
      for (let m = 1; m <= M; m++) {
        const rx = dx0 + tvx * ownTimeHr[m] - ownX[m];
        const ry = dy0 + tvy * ownTimeHr[m] - ownY[m];
        const d2 = rx * rx + ry * ry;
        if (d2 < p2BestSq) {
          p2BestSq = d2;
          p2BestT = ownTimeHr[m];
        }
        const drx = rx - rxPrev;
        const dry = ry - ryPrev;
        const dotA = rxPrev * drx + ryPrev * dry;
        if (dotA < 0) {
          const denom = drx * drx + dry * dry;
          if (-dotA < denom && denom > 1e-18) {
            const u = -dotA / denom;
            const mx = rxPrev + drx * u;
            const my = ryPrev + dry * u;
            const cd2 = mx * mx + my * my;
            if (cd2 < p2BestSq) {
              p2BestSq = cd2;
              p2BestT = ownTimeHr[m - 1] + (ownTimeHr[m] - ownTimeHr[m - 1]) * u;
            }
          }
        }
        rxPrev = rx;
        ryPrev = ry;
      }
      if (p2BestSq < bestDistSq - 1e-12) {
        bestDistSq = p2BestSq;
        bestT = p2BestT;
        bestPhase = "DURING_MANEUVER";
      }
    }

    // Phase 3: Analytic min on [tSettleHr, infinity)
    const pdx = dx0 + tvx * tSettleHr - settleX;
    const pdy = dy0 + tvy * tSettleHr - settleY;
    const rvx3 = tvx - ovxT;
    const rvy3 = tvy - ovyT;
    const a3 = rvx3 * rvx3 + rvy3 * rvy3;
    const tau = a3 > EPS_VEL_SQ ? -(pdx * rvx3 + pdy * rvy3) / a3 : 0;
    if (tau > 0) {
      const rx3 = pdx + rvx3 * tau;
      const ry3 = pdy + rvy3 * tau;
      const d3Sq = rx3 * rx3 + ry3 * ry3;
      if (d3Sq < bestDistSq - 1e-12) {
        bestDistSq = d3Sq;
        bestT = tSettleHr + tau;
        bestPhase = "POST_MANEUVER";
      }
    }

    const trialCpaNm = round3(Math.sqrt(Math.max(0, bestDistSq)));
    let trialTcpaMin;
    if (bestT === 0) {
      if (tSettleHr === 0 && a3 > EPS_VEL_SQ && tau <= 0) {
        trialTcpaMin = round3(tau * 60);
      } else if (tDelayHr === 0 && a3 > EPS_VEL_SQ && tau < 0 && (tSettleHr + tau) < 0) {
        trialTcpaMin = round3((tSettleHr + tau) * 60);
      } else if (t1Unclamped < 0) {
        trialTcpaMin = round3(t1Unclamped * 60);
      } else {
        trialTcpaMin = 0;
      }
    } else {
      trialTcpaMin = round3(bestT * 60);
    }

    const trialDangerous = Boolean(
      trialTcpaMin > 0 &&
      trialTcpaMin <= tcpaLimitMin &&
      trialCpaNm <= cpaLimitNm
    );

    // Trial BCR / BCT relative to settled trial course cT
    const yA = pdx * sinCT + pdy * cosCT;
    const xP = pdx * cosCT - pdy * sinCT;
    const vA = rvx3 * sinCT + rvy3 * cosCT;
    const vP = rvx3 * cosCT - rvy3 * sinCT;
    let trialBcrNm = null;
    let trialBctMin = null;
    if (Math.abs(vP) <= EPS_V_PERP) {
      if (Math.abs(xP) <= EPS_COLLINEAR) {
        if (Math.abs(yA) <= EPS_COLLINEAR) {
          trialBcrNm = 0;
          trialBctMin = round3(tSettleHr * 60);
        } else if (Math.abs(vA) > EPS_V_PERP) {
          const bctTotal = (tSettleHr + (-yA / vA)) * 60;
          if (Number.isFinite(bctTotal) && Math.abs(bctTotal) <= MAX_BCT_ABS_MIN) {
            trialBcrNm = 0;
            trialBctMin = round3(bctTotal);
          }
        }
      }
    } else {
      const tCrossHr = -xP / vP;
      const bctTotal = (tSettleHr + tCrossHr) * 60;
      const bcr = yA + vA * tCrossHr;
      if (
        Number.isFinite(bcr) &&
        Number.isFinite(bctTotal) &&
        Math.abs(bcr) <= MAX_BCR_ABS_NM &&
        Math.abs(bctTotal) <= MAX_BCT_ABS_MIN
      ) {
        trialBcrNm = round3(bcr);
        trialBctMin = round3(bctTotal);
      }
    }

    const vecVx = vectorMode === "TRUE" ? tvx : rvx3;
    const vecVy = vectorMode === "TRUE" ? tvy : rvy3;
    const vector = makeVectorObj(vectorMode, vectorTimeMin, vectorTimeMin > 0, dx0, dy0, vecVx, vecVy);

    return {
      trialCpaNm,
      trialTcpaMin,
      trialBcrNm,
      trialBctMin,
      trialDangerous,
      cpaPhase: bestPhase,
      postManeuverRelPosNm: {
        dxNm: round4(pdx),
        dyNm: round4(pdy),
      },
      vector,
    };
  };

  // Index non-lost AIS records for fused TT+AIS pairing before skipping
  const validAisEntries = [];
  const aisByMmsi = Object.create(null);
  const aisByFusedTargetId = Object.create(null);
  for (let i = 0; i < aisList.length; i++) {
    const a = aisList[i];
    if (!a || typeof a !== "object") continue;
    if (ownProp(a, "lost") === true || ownProp(a, "aisState") === "LOST") continue;
    const entry = { idx: i, raw: a };
    validAisEntries.push(entry);
    const mmsi = safeString(ownProp(a, "mmsi"), "").trim();
    if (mmsi && !aisByMmsi[mmsi]) aisByMmsi[mmsi] = entry;
    const fTid = safeString(ownProp(a, "fusedWithTargetId"), "").trim();
    if (ownProp(a, "fused") === true && fTid && !aisByFusedTargetId[fTid]) {
      aisByFusedTargetId[fTid] = entry;
    }
  }

  const consumedAisIdx = Object.create(null);
  const results = [];
  let dangerousInTrial = 0;

  for (let i = 0; i < arpaList.length; i++) {
    const t = arpaList[i];
    if (!t || typeof t !== "object") continue;
    const st = ownProp(t, "status");
    if (st === "lost" || st === "acquiring") continue;

    const rawTid = safeString(ownProp(t, "targetId"), "").trim();
    const fusedFlag = ownProp(t, "fused") === true;
    const fusedMmsi = safeString(ownProp(t, "fusedWithMmsi"), "").trim();
    let pairedAisEntry = null;
    if (fusedFlag && fusedMmsi && aisByMmsi[fusedMmsi] && !consumedAisIdx[aisByMmsi[fusedMmsi].idx]) {
      pairedAisEntry = aisByMmsi[fusedMmsi];
    } else if (rawTid && aisByFusedTargetId[rawTid] && !consumedAisIdx[aisByFusedTargetId[rawTid].idx]) {
      pairedAisEntry = aisByFusedTargetId[rawTid];
    }
    if (pairedAisEntry) {
      consumedAisIdx[pairedAisEntry.idx] = true;
    }

    const ttEval = evaluateSingleKinematics(t);
    const aisEval = pairedAisEntry ? evaluateSingleKinematics(pairedAisEntry.raw) : null;
    if (!ttEval && !aisEval) continue;

    let kind;
    let id;
    let targetIdOut;
    let mmsiOut;
    let nameOut;
    let chosenEval;
    let trialDangerous;

    if (ttEval && aisEval) {
      const a = pairedAisEntry.raw;
      const preferAis = cur.fusion.priority === "AIS";
      const primaryEval = preferAis ? aisEval : ttEval;
      const secondaryEval = preferAis ? ttEval : aisEval;
      trialDangerous = Boolean(ttEval.trialDangerous || aisEval.trialDangerous);
      chosenEval = (!primaryEval.trialDangerous && secondaryEval.trialDangerous) ? secondaryEval : primaryEval;
      const rawMmsi = safeString(ownProp(a, "mmsi"), safeString(ownProp(t, "mmsi"), "")).trim();
      kind = preferAis ? "AIS" : "TT";
      id = preferAis
        ? (rawMmsi || rawTid || `raw-${results.length}`)
        : (rawTid || rawMmsi || `raw-${results.length}`);
      targetIdOut = rawTid || null;
      mmsiOut = rawMmsi || null;
      nameOut = preferAis
        ? safeString(ownProp(a, "name"), safeString(ownProp(t, "name"), id))
        : safeString(ownProp(t, "name"), safeString(ownProp(a, "name"), id));
    } else if (ttEval) {
      const rawMmsi = safeString(ownProp(t, "mmsi"), "").trim();
      kind = "TT";
      id = rawTid || rawMmsi || `raw-${results.length}`;
      targetIdOut = rawTid || null;
      mmsiOut = rawMmsi || null;
      nameOut = safeString(ownProp(t, "name"), id);
      chosenEval = ttEval;
      trialDangerous = ttEval.trialDangerous;
    } else {
      const a = pairedAisEntry.raw;
      const rawMmsi = safeString(ownProp(a, "mmsi"), safeString(ownProp(t, "mmsi"), "")).trim();
      kind = "AIS";
      id = rawMmsi || rawTid || `raw-${results.length}`;
      targetIdOut = rawTid || null;
      mmsiOut = rawMmsi || null;
      nameOut = safeString(ownProp(a, "name"), safeString(ownProp(t, "name"), id));
      chosenEval = aisEval;
      trialDangerous = aisEval.trialDangerous;
    }

    if (trialDangerous) dangerousInTrial += 1;
    results.push({
      id,
      kind,
      targetId: targetIdOut,
      mmsi: mmsiOut,
      name: nameOut,
      trialCpaNm: chosenEval.trialCpaNm,
      trialTcpaMin: chosenEval.trialTcpaMin,
      trialBcrNm: chosenEval.trialBcrNm,
      trialBctMin: chosenEval.trialBctMin,
      trialDangerous,
      cpaPhase: chosenEval.cpaPhase,
      postManeuverRelPosNm: chosenEval.postManeuverRelPosNm,
      vector: chosenEval.vector,
    });
  }

  for (let i = 0; i < validAisEntries.length; i++) {
    const entry = validAisEntries[i];
    if (consumedAisIdx[entry.idx]) continue;
    const a = entry.raw;
    const aisEval = evaluateSingleKinematics(a);
    if (!aisEval) continue;
    const rawMmsi = safeString(ownProp(a, "mmsi"), "").trim();
    const id = rawMmsi || `raw-${results.length}`;
    if (aisEval.trialDangerous) dangerousInTrial += 1;
    results.push({
      id,
      kind: "AIS",
      targetId: null,
      mmsi: rawMmsi || null,
      name: safeString(ownProp(a, "name"), id),
      trialCpaNm: aisEval.trialCpaNm,
      trialTcpaMin: aisEval.trialTcpaMin,
      trialBcrNm: aisEval.trialBcrNm,
      trialBctMin: aisEval.trialBctMin,
      trialDangerous: aisEval.trialDangerous,
      cpaPhase: aisEval.cpaPhase,
      postManeuverRelPosNm: aisEval.postManeuverRelPosNm,
      vector: aisEval.vector,
    });
  }

  return {
    active: true,
    mode,
    symbol: "T",
    statusCue: mode === "DYNAMIC" ? "TRIAL DYNAMIC" : "TRIAL STATIC",
    trialCourseDeg: cT,
    trialSpeedKn: sT,
    delayMin,
    turnRateDegPerSec,
    accelKnPerSec,
    settleTimeMin,
    ownshipPath,
    targets: results,
    dangerousInTrial,
    dangerousCount: dangerousInTrial,
    allSafe: dangerousInTrial === 0,
  };
}

/* ========================================================================== *
 * 8. 7-Key Sortable Target List (Pure, Deterministic, Non-Mutating)
 * ========================================================================== */

function targetCanonicalSortId(t) {
  if (!t || typeof t !== "object") return "";
  const tid = safeString(ownProp(t, "targetId"), "").trim();
  if (tid) return tid;
  const mmsi = safeString(ownProp(t, "mmsi"), "").trim();
  if (mmsi) return mmsi;
  return safeString(ownProp(t, "id"), "").trim();
}

function compareTargetTieBreaker(a, b) {
  const ra = finiteNum(ownProp(a, "rangeNm"), null);
  const rb = finiteNum(ownProp(b, "rangeNm"), null);
  if (ra !== null && rb !== null) {
    if (ra !== rb) return ra - rb;
  } else if (ra !== null) {
    return -1;
  } else if (rb !== null) {
    return 1;
  }
  return compareAscii(targetCanonicalSortId(a), targetCanonicalSortId(b));
}

export function sortFar2127TargetList(targets, sortBy = "CPA") {
  if (!Array.isArray(targets)) return [];
  const key = parseTargetListSort(sortBy, "CPA");
  const copy = targets.slice();

  copy.sort((a, b) => {
    if (key === "CPA") {
      const ca = finiteNum(ownProp(a, "cpaNm"), null);
      const cb = finiteNum(ownProp(b, "cpaNm"), null);
      const ta = finiteNum(ownProp(a, "tcpaMin"), null);
      const tb = finiteNum(ownProp(b, "tcpaMin"), null);
      const ga = ca === null ? 2 : (ta !== null && ta > 0 ? 0 : 1);
      const gb = cb === null ? 2 : (tb !== null && tb > 0 ? 0 : 1);
      if (ga !== gb) return ga - gb;
      if (ga === 0) {
        if (ca !== cb) return ca - cb;
        if (ta !== tb) return ta - tb;
      } else if (ga === 1) {
        if (ca !== cb) return ca - cb;
      }
      return compareTargetTieBreaker(a, b);
    }

    if (key === "TCPA") {
      const ta = finiteNum(ownProp(a, "tcpaMin"), null);
      const tb = finiteNum(ownProp(b, "tcpaMin"), null);
      const ga = ta === null ? 2 : (ta > 0 ? 0 : 1);
      const gb = tb === null ? 2 : (tb > 0 ? 0 : 1);
      if (ga !== gb) return ga - gb;
      if (ga === 0 && ta !== tb) return ta - tb;
      if (ga === 1) {
        const aa = Math.abs(ta);
        const ab = Math.abs(tb);
        if (aa !== ab) return aa - ab;
      }
      return compareTargetTieBreaker(a, b);
    }

    if (key === "BCR") {
      const ba = finiteNum(ownProp(a, "bcrNm"), null);
      const bb = finiteNum(ownProp(b, "bcrNm"), null);
      const ta = finiteNum(ownProp(a, "bctMin"), null);
      const tb = finiteNum(ownProp(b, "bctMin"), null);
      const groupBcr = (bcr, bct) => {
        if (bcr === null) return 3;
        if (bct !== null && bct > 0) return bcr >= 0 ? 0 : 1;
        return 2;
      };
      const ga = groupBcr(ba, ta);
      const gb = groupBcr(bb, tb);
      if (ga !== gb) return ga - gb;
      if (ga === 0 && ba !== bb) return ba - bb;
      if ((ga === 1 || ga === 2)) {
        const aa = Math.abs(ba);
        const ab = Math.abs(bb);
        if (aa !== ab) return aa - ab;
      }
      return compareTargetTieBreaker(a, b);
    }

    if (key === "BCT") {
      const ta = finiteNum(ownProp(a, "bctMin"), null);
      const tb = finiteNum(ownProp(b, "bctMin"), null);
      const ga = ta === null ? 2 : (ta > 0 ? 0 : 1);
      const gb = tb === null ? 2 : (tb > 0 ? 0 : 1);
      if (ga !== gb) return ga - gb;
      if (ga === 0 && ta !== tb) return ta - tb;
      if (ga === 1) {
        const aa = Math.abs(ta);
        const ab = Math.abs(tb);
        if (aa !== ab) return aa - ab;
      }
      return compareTargetTieBreaker(a, b);
    }

    if (key === "RANGE") {
      return compareTargetTieBreaker(a, b);
    }

    if (key === "SPEED") {
      const sa = finiteNum(ownProp(a, "sogKn"), finiteNum(ownProp(a, "speedKn"), null));
      const sb = finiteNum(ownProp(b, "sogKn"), finiteNum(ownProp(b, "speedKn"), null));
      if (sa !== null && sb !== null) {
        if (sa !== sb) return sb - sa; // fastest first
      } else if (sa !== null) {
        return -1;
      } else if (sb !== null) {
        return 1;
      }
      return compareTargetTieBreaker(a, b);
    }

    // "NAME"
    const na = safeString(ownProp(a, "name"), "").trim().toUpperCase();
    const nb = safeString(ownProp(b, "name"), "").trim().toUpperCase();
    const ga = na.length > 0 ? 0 : 1;
    const gb = nb.length > 0 ? 0 : 1;
    if (ga !== gb) return ga - gb;
    if (ga === 0) {
      const cmp = compareAscii(na, nb);
      if (cmp !== 0) return cmp;
    }
    return compareTargetTieBreaker(a, b);
  });

  return copy;
}

/* ========================================================================== *
 * 9. IEC 61162-1 $RA* NMEA Output Suite ($RAOSD, $RARSD, $RATTM, $RATTD, $RAALR)
 * ========================================================================== */

export function sanitizeFar2127NmeaField(raw, maxLen = 32) {
  const limit = Math.max(0, truncInt(maxLen, 32));
  return safeString(raw, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/Đ/g, "D")
    .replace(/đ/g, "d")
    .replace(/[^\x20-\x7E]|[$*,!\\^~]/g, "")
    .trim()
    .slice(0, limit)
    .trim();
}

function fmtNmeaFixed(value, digits = 1, maxAbs = 9999.9) {
  const n = finiteNum(value, null);
  if (n === null) return "";
  const scale = 10 ** digits;
  const maxQuant = Math.floor(Math.max(0, finiteNum(maxAbs, 9999.9)) * scale + 1e-9) / scale;
  const clamped = clamp(n, -maxQuant, maxQuant);
  const rounded = clamp(cleanZero(Number(clamped.toFixed(digits))), -maxQuant, maxQuant);
  return cleanZero(rounded).toFixed(digits);
}

function fmtNmeaDeg(value, digits = 1) {
  const n = finiteNum(value, null);
  if (n === null) return "";
  const norm = normalizeDeg360(n);
  const rounded = cleanZero(Number(norm.toFixed(digits)));
  const wrapped = rounded >= 360 ? 0 : rounded;
  return wrapped.toFixed(digits);
}

function formatNmeaUtc(simTick) {
  const raw = truncInt(simTick, 0);
  const totalSec = ((raw % 86400) + 86400) % 86400;
  const hh = Math.floor(totalSec / 3600);
  const mm = Math.floor((totalSec % 3600) / 60);
  const ss = totalSec % 60;
  return `${String(hh).padStart(2, "0")}${String(mm).padStart(2, "0")}${String(ss).padStart(2, "0")}.00`;
}

function rangeUnitToNmeaCode(unit) {
  const s = safeString(unit, "NM").toLowerCase();
  if (s === "km") return "K";
  if (s === "sm") return "S";
  return "N";
}

function rangeUnitScale(unit) {
  const s = safeString(unit, "NM").toLowerCase();
  if (s === "km") return FAR2127_UNIT_CONVERSIONS.km;
  if (s === "sm") return FAR2127_UNIT_CONVERSIONS.sm;
  return FAR2127_UNIT_CONVERSIONS.NM;
}

function presentationToRsdCode(mode) {
  const up = safeString(mode, "HU").toUpperCase();
  if (up === "CU") return "C";
  if (up === "NU") return "N";
  return "H";
}

export function encodeFar2127Raosd(params = {}) {
  const p = params && typeof params === "object" ? params : {};
  const ownship = sanitizeOwnship(ownProp(p, "ownship"));
  const rs = ownProp(p, "radarState") && typeof ownProp(p, "radarState") === "object" ? ownProp(p, "radarState") : {};
  const fixtures = resolveFixtures(ownProp(p, "fixtures"), rs);

  const speedSource = parseSpeedSource(ownProp(rs, "speedSource"), "LOG");
  const speedRef = Object.hasOwn(SPEED_SOURCE_NMEA_CODE, speedSource) ? SPEED_SOURCE_NMEA_CODE[speedSource] : "W";
  const hdgValid = !fixtures.headingSensorFault && ownship !== null && ownship.hdgDeg !== null;

  const refSol = ownProp(p, "refSolution") ?? ownProp(rs, "refSolution");
  const hasValidRef = Boolean(
    refSol &&
    typeof refSol === "object" &&
    ownProp(refSol, "valid") === true &&
    finiteNum(ownProp(refSol, "sogKn"), null) !== null &&
    finiteNum(ownProp(refSol, "cogDeg"), null) !== null
  );

  const sensorFaultForSpeed =
    ((speedSource === "LOG" || speedSource === "BT") && fixtures.speedSensorFault) ||
    (speedSource === "GPS" && fixtures.gpsSensorFault);
  let ownSpeedValid;
  if (!hdgValid || sensorFaultForSpeed) {
    ownSpeedValid = false;
  } else if (speedSource === "REF" && refSol && typeof refSol === "object") {
    ownSpeedValid = hasValidRef && (typeof ownProp(rs, "ownSpeedValid") !== "boolean" || ownProp(rs, "ownSpeedValid") === true);
  } else if (typeof ownProp(rs, "ownSpeedValid") === "boolean") {
    ownSpeedValid = ownProp(rs, "ownSpeedValid");
  } else {
    ownSpeedValid = true;
  }

  const hdgStr = hdgValid ? fmtNmeaDeg(ownship.hdgDeg, 1) : "";
  const hdgStatus = hdgValid ? "A" : "V";
  const courseVal = (speedSource === "REF" && hasValidRef)
    ? finiteNum(ownProp(refSol, "cogDeg"), ownship ? ownship.cogDeg : 0)
    : (ownship ? ownship.cogDeg : null);
  const courseStr = (hdgValid && ownSpeedValid && courseVal !== null)
    ? fmtNmeaDeg(courseVal, 1)
    : "";
  const speedVal = ownship
    ? (speedSource === "REF" && hasValidRef
      ? finiteNum(ownProp(refSol, "sogKn"), ownship.sogKn)
      : (speedSource === "LOG"
        ? ownship.stwKn
        : (speedSource === "MAN" ? finiteNum(ownProp(rs, "manualSpeedKn"), ownship.sogKn) : ownship.sogKn)))
    : null;
  const speedStr = (hdgValid && ownSpeedValid && speedVal !== null)
    ? fmtNmeaFixed(Math.max(0, speedVal), 1)
    : "";
  const setVal = finiteNum(ownProp(rs, "setDeg"), 0);
  const driftVal = finiteNum(ownProp(rs, "driftKn"), 0);
  const setStr = hdgValid ? fmtNmeaDeg(setVal, 1) : "";
  const driftStr = hdgValid ? fmtNmeaFixed(Math.max(0, driftVal), 1) : "";

  return formatNmeaSentence("RAOSD", [
    hdgStr,
    hdgStatus,
    courseStr,
    speedRef,
    speedStr,
    speedRef,
    setStr,
    driftStr,
    "N",
  ]);
}

export function encodeFar2127Rarsd(params = {}) {
  const p = params && typeof params === "object" ? params : {};
  const rs = ownProp(p, "radarState") && typeof ownProp(p, "radarState") === "object" ? ownProp(p, "radarState") : {};
  const ebl1 = ownProp(rs, "ebl1");
  const ebl2 = ownProp(rs, "ebl2");
  const vrm1 = ownProp(rs, "vrm1");
  const vrm2 = ownProp(rs, "vrm2");
  const cursor = ownProp(rs, "cursor");

  const rawUnit = ownProp(rs, "rangeUnit");
  const unitCode = rangeUnitToNmeaCode(rawUnit);
  const unitScale = rangeUnitScale(rawUnit);

  const fmtRsdVrm = (rawNm) => {
    const scaled = Math.max(0, rawNm) * unitScale;
    const digits = scaled >= 99.995 ? 1 : 2;
    return fmtNmeaFixed(scaled, digits, 999.9);
  };
  const fmtRsdRangeScale = (rawNm) => {
    const scaled = Math.max(0, rawNm) * unitScale;
    const digits = scaled >= 99.9995 ? 1 : 3;
    return fmtNmeaFixed(scaled, digits, 999.9);
  };

  const orig1Rng = ebl1 && ownProp(ebl1, "offsetActive") === true
    ? fmtNmeaFixed(Math.max(0, finiteNum(ownProp(ebl1, "originRangeNm"), 0)) * unitScale, 1, 999.9)
    : "0.0";
  const orig1Brg = ebl1 && ownProp(ebl1, "offsetActive") === true
    ? fmtNmeaDeg(finiteNum(ownProp(ebl1, "originBearingDeg"), 0), 1)
    : "0.0";
  const vrm1Str = vrm1 && ownProp(vrm1, "active") === true
    ? fmtRsdVrm(finiteNum(ownProp(vrm1, "nm"), 0))
    : "";
  const ebl1Str = ebl1 && ownProp(ebl1, "active") === true
    ? fmtNmeaDeg(finiteNum(ownProp(ebl1, "deg"), 0), 1)
    : "";

  const orig2Rng = ebl2 && ownProp(ebl2, "offsetActive") === true
    ? fmtNmeaFixed(Math.max(0, finiteNum(ownProp(ebl2, "originRangeNm"), 0)) * unitScale, 1, 999.9)
    : "0.0";
  const orig2Brg = ebl2 && ownProp(ebl2, "offsetActive") === true
    ? fmtNmeaDeg(finiteNum(ownProp(ebl2, "originBearingDeg"), 0), 1)
    : "0.0";
  const vrm2Str = vrm2 && ownProp(vrm2, "active") === true
    ? fmtRsdVrm(finiteNum(ownProp(vrm2, "nm"), 0))
    : "";
  const ebl2Str = ebl2 && ownProp(ebl2, "active") === true
    ? fmtNmeaDeg(finiteNum(ownProp(ebl2, "deg"), 0), 1)
    : "";

  const curRng = cursor && finiteNum(ownProp(cursor, "rangeNm"), null) !== null
    ? fmtRsdVrm(finiteNum(ownProp(cursor, "rangeNm"), 0))
    : "";
  const curBrg = cursor && finiteNum(ownProp(cursor, "bearingDeg"), null) !== null
    ? fmtNmeaDeg(ownProp(cursor, "bearingDeg"), 1)
    : "";

  const rangeNm = clamp(finiteNum(ownProp(rs, "rangeNm"), FAR2127_RADAR_SPECS.defaultRangeNm), 0.125, 120);
  const rotCode = presentationToRsdCode(ownProp(rs, "presentationMode"));

  return formatNmeaSentence("RARSD", [
    orig1Rng,
    orig1Brg,
    vrm1Str,
    ebl1Str,
    orig2Rng,
    orig2Brg,
    vrm2Str,
    ebl2Str,
    curRng,
    curBrg,
    fmtRsdRangeScale(rangeNm),
    unitCode,
    rotCode,
  ]);
}

export function encodeFar2127Rattm(target, options = {}) {
  const t = target && typeof target === "object" ? target : {};
  const opts = options && typeof options === "object" ? options : {};
  const rs = ownProp(opts, "radarState") && typeof ownProp(opts, "radarState") === "object" ? ownProp(opts, "radarState") : {};
  const fixtures = resolveFixtures(ownProp(opts, "fixtures"), rs);
  const simTick = finiteNum(ownProp(opts, "simTick"), 0);
  const rawUnit = ownProp(rs, "rangeUnit");
  const unitCode = rangeUnitToNmeaCode(rawUnit);
  const unitScale = rangeUnitScale(rawUnit);

  const numRaw = finiteNum(ownProp(t, "targetNumber"), parseTargetNumberFromId(ownProp(t, "targetId")) ?? 1);
  const clampedNum = clamp(roundInt(numRaw), 1, 100);
  const num2 = clampedNum === 100 ? "00" : String(clampedNum).padStart(2, "0");

  const statusRaw = safeString(ownProp(t, "status"), "acquiring").toLowerCase();
  const statusCode = statusRaw === "lost" ? "L" : (statusRaw === "tracking" ? "T" : "Q");
  const refFlag = ownProp(t, "referenceTarget") === true ? "R" : "";
  const acqRaw = safeString(ownProp(t, "acquisitionType"), "M").toUpperCase();
  const acqType = acqRaw === "A" ? "A" : (acqRaw === "R" ? "R" : "M");
  const utc = formatNmeaUtc(simTick);

  const distVal = finiteNum(ownProp(t, "rangeNm"), null);
  const distStr = distVal !== null ? fmtNmeaFixed(Math.max(0, distVal) * unitScale, 2, 999.99) : "";

  const hdgFault = fixtures.headingSensorFault || ownProp(t, "bearingRef") === "R" || finiteNum(ownProp(t, "bearingDeg"), null) === null;
  const brgVal = hdgFault
    ? finiteNum(ownProp(t, "relBearingDeg"), null)
    : finiteNum(ownProp(t, "bearingDeg"), null);
  const brgStr = brgVal !== null ? fmtNmeaDeg(brgVal, 1) : "";
  const brgRef = hdgFault ? "R" : "T";

  const speedSource = parseSpeedSource(ownProp(rs, "speedSource"), "LOG");
  const spdFault =
    ownProp(rs, "ownSpeedValid") === false ||
    (fixtures.speedSensorFault && (speedSource === "LOG" || speedSource === "BT")) ||
    (fixtures.gpsSensorFault && speedSource === "GPS");
  const forceRelCourse = hdgFault || spdFault || ownProp(t, "courseRef") === "R" || finiteNum(ownProp(t, "sogKn"), null) === null;
  const spdVal = forceRelCourse ? finiteNum(ownProp(t, "relSpeedKn"), null) : finiteNum(ownProp(t, "sogKn"), null);
  const cseVal = forceRelCourse ? finiteNum(ownProp(t, "relCourseDeg"), null) : finiteNum(ownProp(t, "cogDeg"), null);
  const spdStr = spdVal !== null ? fmtNmeaFixed(Math.max(0, spdVal) * unitScale, 1, 999.9) : "";
  const cseStr = cseVal !== null ? fmtNmeaDeg(cseVal, 1) : "";
  const cseRef = forceRelCourse ? "R" : "T";

  const cpaVal = finiteNum(ownProp(t, "cpaNm"), null);
  const cpaStr = cpaVal !== null ? fmtNmeaFixed(Math.max(0, cpaVal) * unitScale, 2, 999.99) : "";
  const tcpaStr = fmtNmeaFixed(ownProp(t, "tcpaMin"), 1, 999.9);

  const fields = [
    num2,
    distStr,
    brgStr,
    brgRef,
    spdStr,
    cseStr,
    cseRef,
    cpaStr,
    tcpaStr,
    unitCode,
    "",
    statusCode,
    refFlag,
    utc,
    acqType,
  ];
  const baseLen = formatNmeaSentence("RATTM", fields).length;
  const maxNameLen = Math.min(20, Math.max(0, 82 - baseLen));
  fields[10] = sanitizeFar2127NmeaField(ownProp(t, "name") || ownProp(t, "targetId") || `T${num2}`, maxNameLen);

  return formatNmeaSentence("RATTM", fields);
}

function packTargetToTtd15Chars(t) {
  const numRaw = clamp(roundInt(finiteNum(ownProp(t, "targetNumber"), parseTargetNumberFromId(ownProp(t, "targetId")) ?? 1)), 1, 100);
  const brgScaled = (roundInt(normalizeDeg360(finiteNum(ownProp(t, "bearingDeg"), finiteNum(ownProp(t, "relBearingDeg"), 0))) * 10) % 3600) & 0xfff;
  const spdScaled = roundInt(clamp(finiteNum(ownProp(t, "sogKn"), finiteNum(ownProp(t, "relSpeedKn"), 0)), 0, 409.5) * 10) & 0xfff;
  const cseScaled = (roundInt(normalizeDeg360(finiteNum(ownProp(t, "cogDeg"), finiteNum(ownProp(t, "relCourseDeg"), 0))) * 10) % 3600) & 0xfff;

  const statusCode = ownProp(t, "status") === "lost" ? 2 : (ownProp(t, "status") === "tracking" ? 1 : 0);
  const flags =
    (statusCode & 0x3) |
    ((ownProp(t, "referenceTarget") === true ? 1 : 0) << 2) |
    ((ownProp(t, "acquisitionType") === "A" ? 1 : 0) << 3) |
    ((ownProp(t, "dangerous") === true ? 1 : 0) << 4) |
    ((ownProp(t, "fused") === true ? 1 : 0) << 5);

  const rngScaled = roundInt(clamp(finiteNum(ownProp(t, "rangeNm"), 0), 0, 163.83) * 100) & 0x3fff;
  const cpaScaled = roundInt(clamp(finiteNum(ownProp(t, "cpaNm"), 0), 0, 51.15) * 20) & 0x3ff;
  const tcpaScaled = roundInt(clamp(finiteNum(ownProp(t, "tcpaMin"), 0), -51.2, 51.1) * 10 + 512) & 0x3ff;

  // Pack 90 bits into 15 six-bit armored characters:
  // [10 num][12 brg][12 spd][12 cse][10 flags][14 rng][10 cpa][10 tcpa] = 90 bits
  const fields = [
    [numRaw & 0x3ff, 10],
    [brgScaled, 12],
    [spdScaled, 12],
    [cseScaled, 12],
    [flags & 0x3ff, 10],
    [rngScaled, 14],
    [cpaScaled, 10],
    [tcpaScaled, 10],
  ];

  let out = "";
  let bitBuf = 0;
  let bitLen = 0;
  for (let f = 0; f < fields.length; f++) {
    const val = fields[f][0];
    const width = fields[f][1];
    for (let b = width - 1; b >= 0; b--) {
      bitBuf = (bitBuf << 1) | ((val >>> b) & 1);
      bitLen += 1;
      if (bitLen === 6) {
        const chCode = bitBuf < 40 ? bitBuf + 48 : bitBuf + 56;
        out += String.fromCharCode(chCode);
        bitBuf = 0;
        bitLen = 0;
      }
    }
  }
  return out;
}

export function encodeFar2127Rattd(arpaTargets, options = {}) {
  const list = Array.isArray(arpaTargets) ? arpaTargets.filter((t) => t && typeof t === "object") : [];
  if (list.length === 0) return [];
  const opts = options && typeof options === "object" ? options : {};
  const simTick = truncInt(ownProp(opts, "simTick"), 0);
  const sorted = [...list].sort((a, b) => {
    const na = finiteNum(ownProp(a, "targetNumber"), parseTargetNumberFromId(ownProp(a, "targetId")) ?? 999);
    const nb = finiteNum(ownProp(b, "targetNumber"), parseTargetNumberFromId(ownProp(b, "targetId")) ?? 999);
    return na - nb;
  });

  const chunkSize = 3; // 3 * 15 = 45 payload chars -> sentence length <= 66 <= 82 chars
  // IEC 61162-1 TTD total-sentences & sentence-number fields are strictly 2 hex chars (01..FF, max 255 sentences = 765 targets)
  const maxTargets = 255 * chunkSize;
  const capped = sorted.length > maxTargets ? sorted.slice(0, maxTargets) : sorted;
  const totalChunks = Math.ceil(capped.length / chunkSize);
  const totalHex2 = totalChunks.toString(16).toUpperCase().padStart(2, "0");
  const seqDigit = String(Math.abs(simTick) % 10);
  const sentences = [];

  for (let c = 0; c < totalChunks; c++) {
    const start = c * chunkSize;
    const end = Math.min(capped.length, start + chunkSize);
    let payload = "";
    for (let i = start; i < end; i++) {
      payload += packTargetToTtd15Chars(capped[i]);
    }
    const sentHex2 = (c + 1).toString(16).toUpperCase().padStart(2, "0");
    sentences.push(formatNmeaSentence("RATTD", [totalHex2, sentHex2, seqDigit, payload, "0"]));
  }
  return sentences;
}

export function encodeFar2127Raalr(alarm, options = {}) {
  const a = alarm && typeof alarm === "object" ? alarm : {};
  const opts = options && typeof options === "object" ? options : {};
  const simTick = finiteNum(ownProp(opts, "simTick"), finiteNum(ownProp(a, "simTick"), 0));
  const utc = formatNmeaUtc(simTick);
  const alarmKey = safeString(ownProp(a, "id"), "");
  const catalogEntry = Object.hasOwn(ALARM_CATALOG, alarmKey) ? ALARM_CATALOG[alarmKey] : null;
  const rawAlrId = safeString(ownProp(a, "alrId"), catalogEntry ? catalogEntry.alrId : "099").replace(/\D/g, "");
  const alrId3 = (rawAlrId || "099").padStart(3, "0").slice(-3);
  const condState = ownProp(a, "active") === false ? "V" : "A";
  const ackState = ownProp(a, "acked") === true ? "A" : "V";
  const text32 = sanitizeFar2127NmeaField(
    ownProp(a, "text") || (catalogEntry ? catalogEntry.text : ownProp(a, "id")) || "ALARM",
    32
  );
  return formatNmeaSentence("RAALR", [utc, alrId3, condState, ackState, text32]);
}

export function encodeFar2127NmeaSentences(params = {}) {
  const p = params && typeof params === "object" ? params : {};
  const ownship = ownProp(p, "ownship");
  const radarState = ownProp(p, "radarState");
  const fixtures = ownProp(p, "fixtures");
  const simTick = truncInt(ownProp(p, "simTick"), 0);
  const arpaTargets = Array.isArray(ownProp(p, "arpaTargets")) ? ownProp(p, "arpaTargets") : [];

  const rawAlarms = ownProp(p, "alarms");
  const alarmList = Array.isArray(rawAlarms)
    ? rawAlarms
    : (rawAlarms && typeof rawAlarms === "object" && Array.isArray(ownProp(rawAlarms, "queue"))
      ? ownProp(rawAlarms, "queue")
      : []);

  const refSolution = ownProp(p, "refSolution");
  const out = [];
  out.push(encodeFar2127Raosd({ ownship, radarState, fixtures, refSolution }));
  out.push(encodeFar2127Rarsd({ radarState }));

  const sortedTargets = [...arpaTargets]
    .filter((t) => t && typeof t === "object")
    .sort((a, b) => {
      const na = finiteNum(ownProp(a, "targetNumber"), parseTargetNumberFromId(ownProp(a, "targetId")) ?? 999);
      const nb = finiteNum(ownProp(b, "targetNumber"), parseTargetNumberFromId(ownProp(b, "targetId")) ?? 999);
      return na - nb;
    });

  for (let i = 0; i < sortedTargets.length; i++) {
    out.push(encodeFar2127Rattm(sortedTargets[i], { radarState, fixtures, simTick }));
  }

  const ttdList = encodeFar2127Rattd(sortedTargets, { simTick });
  for (let i = 0; i < ttdList.length; i++) {
    out.push(ttdList[i]);
  }

  for (let i = 0; i < alarmList.length; i++) {
    if (alarmList[i] && typeof alarmList[i] === "object") {
      out.push(encodeFar2127Raalr(alarmList[i], { simTick }));
    }
  }

  return out;
}

export function verifyFar2127NmeaSentence(sentence) {
  if (typeof sentence !== "string") return false;
  if (!/^\$RA[A-Z]{3},[^$*\r\n]*\*[0-9A-F]{2}$/.test(sentence)) return false;
  const starIdx = sentence.lastIndexOf("*");
  const body = sentence.slice(1, starIdx);
  const cs = sentence.slice(starIdx + 1);
  return nmeaChecksum(body) === cs;
}

export function cycleFar2127VectorTimePreset(currentTimeMin, delta = 1) {
  const cur = parseVectorTimeMin(currentTimeMin, 6);
  const presets = [0, 0.5, ...FAR2127_VECTOR_TIME_PRESETS];
  let idx = presets.indexOf(cur);
  if (idx < 0) {
    idx = 0;
    for (let i = 0; i < presets.length; i++) {
      if (presets[i] <= cur) idx = i;
    }
  }
  const step = finiteNum(delta, 1) >= 0 ? 1 : -1;
  const nextIdx = (idx + step + presets.length) % presets.length;
  return presets[nextIdx];
}

/* ========================================================================== *
 * 10. Pure Supporting Ergonomic Helpers for M3 Reducer & UI
 * ========================================================================== */

export function acknowledgeFar2127Alarm(state, alarmIdOrMode = "TOP", options = {}) {
  const cur = normalizeState(state);
  const opts = options && typeof options === "object" ? options : {};
  const fixtures = resolveFixtures(ownProp(opts, "fixtures"), null);
  const modeStr = safeString(alarmIdOrMode, "TOP").trim();
  const modeUpper = modeStr.toUpperCase();

  if (cur.alarms.queue.length === 0) {
    return { state: cur, ok: false, acknowledgedIds: [] };
  }

  const targetIds = Object.create(null);
  if (modeUpper === "ALL") {
    for (let i = 0; i < cur.alarms.queue.length; i++) {
      const al = cur.alarms.queue[i];
      if (al && typeof al === "object" && typeof al.id === "string" && !RESERVED_KEYS.includes(al.id)) {
        targetIds[al.id] = true;
      }
    }
  } else if (modeUpper === "TOP" || modeStr === "") {
    if (cur.alarms.topUnackedAlarm && typeof cur.alarms.topUnackedAlarm.id === "string") {
      targetIds[cur.alarms.topUnackedAlarm.id] = true;
    } else if (cur.alarms.topAlarm && typeof cur.alarms.topAlarm.id === "string") {
      targetIds[cur.alarms.topAlarm.id] = true;
    }
  } else if (!RESERVED_KEYS.includes(modeStr)) {
    targetIds[modeStr] = true;
  }

  const acknowledgedIds = [];
  const nextAckedSigs = { ...cur.alarms.ackedSignatures };
  let nextTargets = cur.arpaTargets;
  let nextWatch = cur.watchAlarm;
  let nextAnchor = cur.anchorWatch;

  const nextQueue = [];
  for (let i = 0; i < cur.alarms.queue.length; i++) {
    const al = cur.alarms.queue[i];
    if (!al || typeof al !== "object" || typeof al.id !== "string" || RESERVED_KEYS.includes(al.id)) {
      continue;
    }
    if (targetIds[al.id]) {
      acknowledgedIds.push(al.id);
      if (al.id === "ttLost") {
        // Public-reference TT lost-target alarm behavior: mark currently lost TT targets as acknowledged so newly lost targets still trigger
        nextTargets = nextTargets.map((t) => (ownProp(t, "status") === "lost" ? { ...t, lostAcked: true } : t));
        delete nextAckedSigs.ttLost;
        continue;
      }
      if (al.id === "watchFreeze") {
        // E13: Acknowledging watchFreeze unfreezes display and resets Watch timer
        const fullSec = nextWatch.intervalMin > 0
          ? (fixtures.fastWatchTimer ? 10 : nextWatch.intervalMin * 60)
          : 0;
        nextWatch = {
          ...nextWatch,
          remainingSec: fullSec,
          expired: false,
          color: "normal",
          frozen: false,
          displayFrozen: false,
          acked: true,
        };
        delete nextAckedSigs.watchFreeze;
        continue;
      }
      if (al.id === "anchorWatch") {
        nextAnchor = { ...nextAnchor, acked: true };
      }
      nextAckedSigs[al.id] = safeString(al.signature, "ACTIVE");
      nextQueue.push({ ...al, acked: true });
    } else {
      nextQueue.push(al);
    }
  }

  let unackedCount = 0;
  let topUnackedAlarm = null;
  for (let i = 0; i < nextQueue.length; i++) {
    if (!nextQueue[i].acked) {
      unackedCount += 1;
      if (topUnackedAlarm === null) topUnackedAlarm = nextQueue[i];
    }
  }

  const nextState = {
    ...cur,
    arpaTargets: nextTargets,
    watchAlarm: nextWatch,
    anchorWatch: nextAnchor,
    alarms: {
      queue: nextQueue,
      activeCount: nextQueue.length,
      unackedCount,
      buzzerActive: unackedCount > 0,
      topAlarm: nextQueue.length > 0 ? nextQueue[0] : null,
      topUnackedAlarm,
      ackedSignatures: nextAckedSigs,
    },
  };

  return {
    state: nextState,
    ok: acknowledgedIds.length > 0,
    acknowledgedIds,
  };
}

export function configureFar2127WatchAlarm(state, params = {}) {
  const cur = normalizeState(state);
  const p = params && typeof params === "object" ? params : {};
  const fixtures = resolveFixtures(ownProp(p, "fixtures"), null);
  const intervalMin = parseWatchIntervalMin(ownProp(p, "intervalMin"), cur.watchAlarm.intervalMin);
  const enabled = intervalMin > 0;
  const fullSec = enabled ? (fixtures.fastWatchTimer ? 10 : intervalMin * 60) : 0;

  const nextState = {
    ...cur,
    watchAlarm: {
      intervalMin,
      enabled,
      remainingSec: fullSec,
      expired: false,
      color: "normal",
      frozen: false,
      displayFrozen: false,
      acked: false,
    },
  };
  const descriptors = buildActiveAlarmDescriptorsFromState(nextState, null, cur.alarms);
  nextState.alarms = buildPriorityAlarms(cur.alarms, descriptors, cur.lastSimTick);
  return nextState;
}

export function resetFar2127WatchAlarm(state, options = {}) {
  const cur = normalizeState(state);
  const opts = options && typeof options === "object" ? options : {};
  const fixtures = resolveFixtures(ownProp(opts, "fixtures"), null);
  const enabled = cur.watchAlarm.intervalMin > 0 && cur.watchAlarm.enabled;
  const fullSec = enabled ? (fixtures.fastWatchTimer ? 10 : cur.watchAlarm.intervalMin * 60) : 0;

  const nextState = {
    ...cur,
    watchAlarm: {
      ...cur.watchAlarm,
      enabled,
      remainingSec: fullSec,
      expired: false,
      color: "normal",
      frozen: false,
      displayFrozen: false,
      acked: false,
    },
  };
  const descriptors = buildActiveAlarmDescriptorsFromState(nextState, null, cur.alarms);
  nextState.alarms = buildPriorityAlarms(cur.alarms, descriptors, cur.lastSimTick);
  return nextState;
}

export function configureFar2127AnchorWatch(state, params = {}) {
  const cur = normalizeState(state);
  const p = params && typeof params === "object" ? params : {};
  const fixtures = resolveFixtures(
    ownProp(p, "fixtures") ?? (state && typeof state === "object" ? ownProp(state, "fixtures") : undefined),
    ownProp(p, "radarState")
  );
  const gpsFault = fixtures.gpsSensorFault === true;
  const enabled = ownProp(p, "enabled") !== undefined
    ? parseBoolOrOnOff(ownProp(p, "enabled"), cur.anchorWatch.enabled)
    : (ownProp(p, "mode") !== undefined
      ? parseBoolOrOnOff(ownProp(p, "mode"), cur.anchorWatch.enabled)
      : cur.anchorWatch.enabled);

  let radiusNm = cur.anchorWatch.radiusNm;
  if (ownProp(p, "radiusNm") !== undefined) {
    radiusNm = round4(clamp(finiteNum(ownProp(p, "radiusNm"), radiusNm), 0.01, 5.0));
  } else if (ownProp(p, "radiusM") !== undefined) {
    const rM = finiteNum(ownProp(p, "radiusM"), radiusNm * METERS_PER_NM);
    radiusNm = round4(clamp(rM / METERS_PER_NM, 0.01, 5.0));
  }

  const own = gpsFault ? null : (sanitizeOwnship(ownProp(p, "ownship")) || cur.lastOwnship);
  let dropLat = enabled ? cur.anchorWatch.dropLat : null;
  let dropLon = enabled ? cur.anchorWatch.dropLon : null;
  if (enabled && !gpsFault) {
    const explicitLat = finiteNum(ownProp(p, "dropLat"), null);
    const explicitLon = finiteNum(ownProp(p, "dropLon"), null);
    if (explicitLat !== null && explicitLon !== null) {
      dropLat = round6(clamp(explicitLat, -85, 85));
      dropLon = round6(wrapLon180(explicitLon));
    } else if ((dropLat === null || dropLon === null || ownProp(p, "relatch") === true) && own) {
      dropLat = own.lat;
      dropLon = own.lon;
    }
  }

  const prevAw = cur.anchorWatch;
  const dropUnchanged = Boolean(
    enabled &&
    !gpsFault &&
    prevAw.enabled &&
    ownProp(p, "relatch") !== true &&
    dropLat !== null &&
    dropLon !== null &&
    dropLat === prevAw.dropLat &&
    dropLon === prevAw.dropLon
  );
  let driftNm = 0;
  let driftM = 0;
  let driftBearingDeg = gpsFault ? null : 0;
  let dragging = false;
  let acked = false;
  if (dropUnchanged) {
    if (own) {
      const driftOff = tangentPlaneOffsetNm(dropLat, dropLon, own.lat, own.lon);
      driftNm = round4(driftOff.rangeNm);
      driftM = round2(driftNm * METERS_PER_NM);
      driftBearingDeg = driftNm > 1e-9 ? roundDeg360_3(driftOff.bearingDeg) : 0;
    } else {
      driftNm = prevAw.driftNm;
      driftM = prevAw.driftM;
      driftBearingDeg = prevAw.driftBearingDeg;
    }
    dragging = driftNm > radiusNm + 1e-9;
    acked = dragging ? prevAw.acked : false;
  }

  const nextState = {
    ...cur,
    anchorWatch: {
      enabled,
      dropLat,
      dropLon,
      radiusNm,
      radiusM: round2(radiusNm * METERS_PER_NM),
      driftNm,
      driftM,
      driftBearingDeg,
      dragging,
      acked,
    },
  };
  const descriptors = buildActiveAlarmDescriptorsFromState(nextState, null, cur.alarms);
  nextState.alarms = buildPriorityAlarms(cur.alarms, descriptors, cur.lastSimTick);
  return nextState;
}

export function updateFar2127ZoneConfig(state, zoneId, patch = {}) {
  const cur = normalizeState(state);
  const id = safeString(zoneId, "").trim().toLowerCase();
  const pt = patch && typeof patch === "object" ? patch : {};

  if (id === "az1" || id === "az2") {
    const prev = cur[id];
    const hasBrgPatch = ownProp(pt, "startBrgDeg") !== undefined || ownProp(pt, "endBrgDeg") !== undefined;
    const nextFullCircle = ownProp(pt, "fullCircle") !== undefined
      ? ownProp(pt, "fullCircle")
      : (hasBrgPatch ? undefined : prev.fullCircle);
    const nextZone = cloneZone({
      ...prev,
      enabled: ownProp(pt, "enabled") !== undefined
        ? ownProp(pt, "enabled")
        : (ownProp(pt, "active") !== undefined ? ownProp(pt, "active") : prev.enabled),
      innerNm: ownProp(pt, "innerNm") !== undefined ? ownProp(pt, "innerNm") : prev.innerNm,
      outerNm: ownProp(pt, "outerNm") !== undefined ? ownProp(pt, "outerNm") : prev.outerNm,
      startBrgDeg: ownProp(pt, "startBrgDeg") !== undefined ? ownProp(pt, "startBrgDeg") : prev.startBrgDeg,
      endBrgDeg: ownProp(pt, "endBrgDeg") !== undefined ? ownProp(pt, "endBrgDeg") : prev.endBrgDeg,
      bearingRef: ownProp(pt, "bearingRef") !== undefined ? ownProp(pt, "bearingRef") : prev.bearingRef,
      fullCircle: nextFullCircle,
    }, prev, true);
    return { ...cur, [id]: nextZone };
  }

  if (id === "guard1" || id === "guard2") {
    const prev = cur[id];
    const nextMode = ownProp(pt, "mode") !== undefined ? parseGuardMode(ownProp(pt, "mode"), prev.mode) : prev.mode;
    const modeChanged = nextMode !== prev.mode;
    const hasBrgPatch = ownProp(pt, "startBrgDeg") !== undefined || ownProp(pt, "endBrgDeg") !== undefined;
    const nextFullCircle = ownProp(pt, "fullCircle") !== undefined
      ? ownProp(pt, "fullCircle")
      : (hasBrgPatch ? undefined : prev.fullCircle);
    const nextZone = cloneZone({
      ...prev,
      mode: nextMode,
      innerNm: ownProp(pt, "innerNm") !== undefined ? ownProp(pt, "innerNm") : prev.innerNm,
      outerNm: ownProp(pt, "outerNm") !== undefined ? ownProp(pt, "outerNm") : prev.outerNm,
      startBrgDeg: ownProp(pt, "startBrgDeg") !== undefined ? ownProp(pt, "startBrgDeg") : prev.startBrgDeg,
      endBrgDeg: ownProp(pt, "endBrgDeg") !== undefined ? ownProp(pt, "endBrgDeg") : prev.endBrgDeg,
      bearingRef: ownProp(pt, "bearingRef") !== undefined ? ownProp(pt, "bearingRef") : prev.bearingRef,
      fullCircle: nextFullCircle,
      level: ownProp(pt, "level") !== undefined ? ownProp(pt, "level") : prev.level,
      armed: modeChanged ? false : prev.armed,
      triggered: modeChanged ? false : prev.triggered,
      insideIds: modeChanged ? [] : prev.insideIds,
      prevInsideIds: modeChanged ? [] : prev.prevInsideIds,
      capturedIds: modeChanged ? [] : prev.capturedIds,
      departedIds: modeChanged ? [] : prev.departedIds,
    }, prev, false);
    const nextState = { ...cur, [id]: nextZone };
    const descriptors = buildActiveAlarmDescriptorsFromState(nextState, null, cur.alarms);
    nextState.alarms = buildPriorityAlarms(cur.alarms, descriptors, cur.lastSimTick);
    return nextState;
  }

  return cur;
}

export function setFar2127AisTargetState(state, mmsi, action = "activate") {
  const cur = normalizeState(state);
  const act = safeString(action, "activate").trim().toLowerCase();
  const id = safeString(mmsi, "").trim();

  let activated = cur.ais.activatedMmsis.slice();
  let slept = cur.ais.sleptMmsis.slice();
  let selected = cur.ais.selectedMmsis.slice();

  if (act === "activateall") {
    const allMmsis = cur.ais.targets.map((t) => safeString(ownProp(t, "mmsi"), "")).filter((m) => m.length > 0);
    const seen = Object.create(null);
    const merged = [];
    for (let i = 0; i < activated.length; i++) {
      if (!seen[activated[i]]) { seen[activated[i]] = true; merged.push(activated[i]); }
    }
    for (let i = 0; i < allMmsis.length; i++) {
      if (!seen[allMmsis[i]]) { seen[allMmsis[i]] = true; merged.push(allMmsis[i]); }
    }
    activated = merged;
    slept = [];
  } else if (act === "sleepall") {
    activated = [];
    selected = [];
    slept = cur.ais.targets.map((t) => safeString(ownProp(t, "mmsi"), "")).filter((m) => m.length > 0);
  } else if (!id) {
    return cur;
  } else if (act === "activate") {
    if (!activated.includes(id)) activated.push(id);
    slept = slept.filter((x) => x !== id);
  } else if (act === "sleep") {
    activated = activated.filter((x) => x !== id);
    selected = selected.filter((x) => x !== id);
    if (!slept.includes(id)) slept.push(id);
  } else if (act === "select") {
    if (!selected.includes(id)) selected.push(id);
    if (!activated.includes(id)) activated.push(id);
    slept = slept.filter((x) => x !== id);
  } else if (act === "deselect") {
    selected = selected.filter((x) => x !== id);
  } else {
    return cur;
  }

  const actMap = Object.create(null);
  for (let i = 0; i < activated.length; i++) actMap[activated[i]] = true;
  const selMap = Object.create(null);
  for (let i = 0; i < selected.length; i++) selMap[selected[i]] = true;

  const pastIntervalSec = Object.hasOwn(PAST_POSN_INTERVAL_SECONDS, cur.pastPosnInterval)
    ? PAST_POSN_INTERVAL_SECONDS[cur.pastPosnInterval]
    : 0;
  const effectivePastPosnMode = (cur.pastPosnMode === "TRUE" && cur.hdgValid && cur.ownSpeedValid)
    ? "TRUE"
    : "REL";

  const mappedTargets = cur.ais.targets.map((t) => {
    const tmmsi = safeString(ownProp(t, "mmsi"), "");
    const isLost = ownProp(t, "lost") === true || safeString(ownProp(t, "aisState"), "") === "LOST";
    const ownDanger = isAisOwnDangerous(t);
    const fusedDanger = ownProp(t, "fused") === true && ownProp(t, "dangerous") === true;
    const isDanger = ownDanger || fusedDanger;
    const isSel = Boolean(tmmsi && selMap[tmmsi]);
    const isAct = Boolean(tmmsi && actMap[tmmsi]) || isSel || ownDanger;
    let aisState = "SLEEPING";
    if (isLost) aisState = "LOST";
    else if (isDanger) aisState = "DANGEROUS";
    else if (isSel) aisState = "SELECTED";
    else if (isAct) aisState = "ACTIVATED";
    const vector = computeAisTargetVectorForState(t, aisState, cur.effectiveVectorMode, cur.vectorTimeMin, cur.lastOwnship);
    const hasRange = finiteNum(ownProp(t, "rangeNm"), null) !== null;
    const rawPast = ownProp(t, "pastPositions");
    let pastPositions = Array.isArray(rawPast) ? rawPast : [];
    if (isLost || !(isAct || isSel || ownDanger) || !hasRange || pastIntervalSec <= 0) {
      pastPositions = [];
    } else if (ownProp(t, "pastPosHistory") !== undefined) {
      pastPositions = projectPastPositions(
        sanitizePastHistory(ownProp(t, "pastPosHistory")),
        cur.pastPosnPoints,
        effectivePastPosnMode,
        cur.lastOwnship,
        pastIntervalSec
      );
    }
    return { ...t, activated: isAct, selected: isSel, aisState, vector, pastPositions };
  });

  return applyAisModeFilterAndUnfuse(cur, mappedTargets, {
    aisPatch: {
      activatedMmsis: activated,
      sleptMmsis: slept,
      selectedMmsis: selected,
    },
    prevAlarms: cur.alarms,
  });
}

function scrubTargetDataSlotsForAis(targetDataSlots, keptMmsis) {
  return targetDataSlots.map((slot) => {
    if (typeof slot !== "string" || !slot) return slot;
    if (/^T\d{2,3}$/.test(slot)) return slot;
    return keptMmsis[slot] ? slot : null;
  });
}

function filterAisTargetsForFiltMode(ais, targets) {
  const classAllowedMap = Object.create(null);
  for (let i = 0; i < ais.filterClasses.length; i++) classAllowedMap[ais.filterClasses[i]] = true;
  const sec = ais.filterSector;
  const displayed = [];
  for (let i = 0; i < targets.length; i++) {
    const a = targets[i];
    if (!a || typeof a !== "object") continue;
    if (isAisOwnDangerous(a) || ownProp(a, "selected") === true) {
      displayed.push(a);
      continue;
    }
    const aisClass = safeString(ownProp(a, "aisClass"), "A");
    if (!classAllowedMap[aisClass]) continue;
    const rangeNm = finiteNum(ownProp(a, "rangeNm"), null);
    if (rangeNm !== null && rangeNm > ais.filterRangeNm + 1e-9) continue;
    if (sec.enabled && !sec.fullCircle && rangeNm !== null) {
      const brg = sec.bearingRef === "T"
        ? finiteNum(ownProp(a, "bearingDeg"), null)
        : (finiteNum(ownProp(a, "relBearingDeg"), null) !== null
          ? normalizeDeg360(finiteNum(ownProp(a, "relBearingDeg"), 0))
          : null);
      if (brg === null || !isFar2127BearingInSector(brg, sec.startBrgDeg, sec.endBrgDeg, false)) {
        continue;
      }
    }
    displayed.push(a);
  }
  return displayed;
}

function filterAisTargetsByDisplayMode(aisConfig, targets) {
  const list = Array.isArray(targets) ? targets : [];
  const mode = parseAisDisplayMode(ownProp(aisConfig, "displayMode"), "ALL");
  if (mode === "OFF" || ownProp(aisConfig, "feedActive") === false) {
    return [];
  }
  if (mode === "ALL") {
    return list.slice();
  }
  if (mode === "ACT_ONLY") {
    const displayed = [];
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (!a || typeof a !== "object") continue;
      if (ownProp(a, "activated") === true || ownProp(a, "selected") === true || isAisOwnDangerous(a)) {
        displayed.push(a);
      }
    }
    return displayed;
  }
  return filterAisTargetsForFiltMode(aisConfig, list);
}

function applyAisModeFilterAndUnfuse(state, candidateTargets = null, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const aisPatch = ownProp(opts, "aisPatch") && typeof ownProp(opts, "aisPatch") === "object"
    ? ownProp(opts, "aisPatch")
    : {};
  const prevAlarms = ownProp(opts, "prevAlarms") ?? state.alarms;
  const rawFixtures = ownProp(opts, "fixtures");
  const alarmFixtures = rawFixtures && typeof rawFixtures === "object" ? rawFixtures : null;
  const rebuildAlarms = ownProp(opts, "rebuildAlarms") !== false;
  const forceReassociateFusion = ownProp(opts, "forceReassociateFusion") === true;
  const explicitVectorCtx = ownProp(opts, "vectorCtx");

  const nextAisConfig = {
    ...state.ais,
    ...aisPatch,
  };
  const nextMode = parseAisDisplayMode(ownProp(nextAisConfig, "displayMode"), "ALL");
  const sourceTargets = Array.isArray(candidateTargets) ? candidateTargets : state.ais.targets;
  const filteredTargets = filterAisTargetsByDisplayMode(nextAisConfig, sourceTargets);

  const keptMmsis = Object.create(null);
  for (let i = 0; i < filteredTargets.length; i++) {
    const m = safeString(ownProp(filteredTargets[i], "mmsi"), "");
    if (m) keptMmsis[m] = true;
  }

  const droppedMmsis = Object.create(null);
  for (let i = 0; i < sourceTargets.length; i++) {
    const m = safeString(ownProp(sourceTargets[i], "mmsi"), "");
    if (m && !keptMmsis[m]) droppedMmsis[m] = true;
  }
  for (let i = 0; i < state.ais.targets.length; i++) {
    const m = safeString(ownProp(state.ais.targets[i], "mmsi"), "");
    if (m && !keptMmsis[m]) droppedMmsis[m] = true;
  }

  const faultFlags = inferFaultFlagsFromAlarms(prevAlarms, alarmFixtures);
  const fusionAllowedNow = Boolean(
    state.fusion.enabled &&
    state.hdgValid &&
    !faultFlags.headingSensorFault &&
    nextAisConfig.feedActive &&
    !faultFlags.aisFeedFault &&
    !faultFlags.gpsSensorFault &&
    nextMode !== "OFF"
  );

  const prevPairs = Array.isArray(state.fusion.pairs) ? state.fusion.pairs : [];
  const survivingPairs = prevPairs.filter((pair) => {
    const pm = safeString(ownProp(pair, "mmsi"), "");
    return Boolean(pm && keptMmsis[pm]);
  });

  let hadDroppedFusion = survivingPairs.length !== prevPairs.length;
  if (!hadDroppedFusion) {
    for (let i = 0; i < state.arpaTargets.length; i++) {
      const tt = state.arpaTargets[i];
      if (ownProp(tt, "fused") === true) {
        const fm = safeString(ownProp(tt, "fusedWithMmsi"), "");
        if (!fm || !keptMmsis[fm]) {
          hadDroppedFusion = true;
          break;
        }
      }
    }
  }
  const modeReenabledFusion = state.ais.displayMode === "OFF" && nextMode !== "OFF";

  const vectorCtx = explicitVectorCtx && typeof explicitVectorCtx === "object"
    ? explicitVectorCtx
    : {
      effectiveVectorMode: state.effectiveVectorMode,
      vectorTimeMin: state.vectorTimeMin,
      ownship: state.lastOwnship,
    };

  const buildUnfusedMembers = () => {
    const nextActMap = Object.create(null);
    const actList = Array.isArray(nextAisConfig.activatedMmsis) ? nextAisConfig.activatedMmsis : [];
    for (let i = 0; i < actList.length; i++) nextActMap[actList[i]] = true;
    const nextSleptMap = Object.create(null);
    const sleptList = Array.isArray(nextAisConfig.sleptMmsis) ? nextAisConfig.sleptMmsis : [];
    for (let i = 0; i < sleptList.length; i++) nextSleptMap[sleptList[i]] = true;
    const unfusedArpa = state.arpaTargets.map((tt) => (
      ownProp(tt, "fused") === true ? restoreUnfusedTtTarget(tt) : tt
    ));
    const unfusedAis = filteredTargets.map((a) => (
      ownProp(a, "fused") === true
        ? restoreUnfusedAisTarget(a, nextActMap, vectorCtx.vectorTimeMin, vectorCtx.effectiveVectorMode, vectorCtx.ownship, nextSleptMap)
        : a
    ));
    return { unfusedArpa, unfusedAis };
  };

  let nextArpaTargets = state.arpaTargets;
  let nextTargets = filteredTargets;
  let nextPairs = survivingPairs;

  if (!fusionAllowedNow) {
    const { unfusedArpa, unfusedAis } = buildUnfusedMembers();
    nextArpaTargets = unfusedArpa;
    nextTargets = unfusedAis;
    nextPairs = [];
  } else if (forceReassociateFusion || hadDroppedFusion || modeReenabledFusion) {
    const { unfusedArpa, unfusedAis } = buildUnfusedMembers();
    if (unfusedArpa.length > 0 && unfusedAis.length > 0) {
      const fused = associateFusionPairs(unfusedArpa, unfusedAis, state.fusion, vectorCtx);
      nextArpaTargets = fused.arpaTargets;
      nextTargets = fused.aisTargets;
      nextPairs = fused.fusionPairs;
    } else {
      nextArpaTargets = unfusedArpa;
      nextTargets = unfusedAis;
      nextPairs = [];
    }
  }

  const nextSlots = (nextMode === "OFF" || nextAisConfig.feedActive === false)
    ? scrubTargetDataSlotsForAis(state.targetDataSlots, keptMmsis)
    : state.targetDataSlots.map((slot) => {
      if (typeof slot !== "string" || !slot || /^T\d{2,3}$/.test(slot)) return slot;
      return droppedMmsis[slot] ? null : slot;
    });

  const cappedPool = Math.max(
    state.ais.targets.length + state.ais.filteredOutCount,
    Math.min(nextAisConfig.totalReceived, FAR2127_RADAR_SPECS.maxAisTargets)
  );
  const nextFilteredOutCount = nextAisConfig.feedActive
    ? Math.max(0, cappedPool - nextTargets.length)
    : 0;

  const nextState = {
    ...state,
    arpaTargets: nextArpaTargets,
    targetDataSlots: nextSlots,
    ais: {
      ...nextAisConfig,
      displayMode: nextMode,
      displayedCount: nextTargets.length,
      filteredOutCount: nextFilteredOutCount,
      targets: nextTargets,
    },
    fusion: {
      ...state.fusion,
      pairs: nextPairs,
    },
  };

  if (rebuildAlarms) {
    const descriptors = buildActiveAlarmDescriptorsFromState(nextState, alarmFixtures, prevAlarms);
    nextState.alarms = buildPriorityAlarms(prevAlarms, descriptors, state.lastSimTick);
  }
  return nextState;
}

export function syncFar2127AisScaledOutlines(state, nextRangeNm) {
  const cur = normalizeState(state);
  const rangeNm = clamp(finiteNum(nextRangeNm, cur.lastRadarRangeNm), 0.125, 120);
  const targets = cur.ais.targets;
  let anyChanged = false;
  const nextTargets = new Array(targets.length);
  for (let i = 0; i < targets.length; i++) {
    const a = targets[i];
    if (!a || typeof a !== "object") {
      nextTargets[i] = a;
      continue;
    }
    const nextScaled = computeAisScaledOutline(
      cur.ais.scaledSymbolOn,
      rangeNm,
      finiteNum(ownProp(a, "lengthM"), 0),
      finiteNum(ownProp(a, "beamM"), 0),
      finiteNum(ownProp(a, "rangeNm"), null)
    );
    if (ownProp(a, "scaledOutline") !== nextScaled) {
      anyChanged = true;
      nextTargets[i] = { ...a, scaledOutline: nextScaled };
    } else {
      nextTargets[i] = a;
    }
  }
  return {
    ...cur,
    lastRadarRangeNm: rangeNm,
    ais: anyChanged ? { ...cur.ais, targets: nextTargets } : cur.ais,
  };
}

export function setFar2127AisDisplayMode(state, displayMode) {
  const cur = normalizeState(state);
  const nextMode = parseAisDisplayMode(displayMode, cur.ais.displayMode);
  return applyAisModeFilterAndUnfuse(cur, cur.ais.targets, {
    aisPatch: { displayMode: nextMode },
    prevAlarms: cur.alarms,
  });
}

export function setFar2127AisFilterRange(state, filterRangeNm) {
  const cur = normalizeState(state);
  const nextRange = roundInt(clamp(finiteNum(filterRangeNm, cur.ais.filterRangeNm), 1, 96));
  return applyAisModeFilterAndUnfuse(cur, cur.ais.targets, {
    aisPatch: { filterRangeNm: nextRange },
    prevAlarms: cur.alarms,
  });
}

export function setFar2127FusionConfig(state, config = {}) {
  const cur = normalizeState(state);
  const cfg = config && typeof config === "object" ? config : {};
  const nextEnabled = ownProp(cfg, "enabled") !== undefined
    ? parseBoolOrOnOff(ownProp(cfg, "enabled"), cur.fusion.enabled)
    : cur.fusion.enabled;
  const nextPriority = ownProp(cfg, "priority") !== undefined
    ? parseFusionPriority(ownProp(cfg, "priority"), cur.fusion.priority)
    : cur.fusion.priority;
  const nextRangeGateNm = ownProp(cfg, "rangeGateNm") !== undefined
    ? round3(clamp(finiteNum(ownProp(cfg, "rangeGateNm"), cur.fusion.rangeGateNm), 0.02, 2.0))
    : cur.fusion.rangeGateNm;
  const nextBearingGateDeg = ownProp(cfg, "bearingGateDeg") !== undefined
    ? round3(clamp(finiteNum(ownProp(cfg, "bearingGateDeg"), cur.fusion.bearingGateDeg), 0.5, 15.0))
    : cur.fusion.bearingGateDeg;
  const nextSpeedGateKn = ownProp(cfg, "speedGateKn") !== undefined
    ? round3(clamp(finiteNum(ownProp(cfg, "speedGateKn"), cur.fusion.speedGateKn), 0.5, 15.0))
    : cur.fusion.speedGateKn;
  const nextCourseGateDeg = ownProp(cfg, "courseGateDeg") !== undefined
    ? round3(clamp(finiteNum(ownProp(cfg, "courseGateDeg"), cur.fusion.courseGateDeg), 2.0, 60.0))
    : cur.fusion.courseGateDeg;
  const gatesChanged = (
    nextRangeGateNm !== cur.fusion.rangeGateNm ||
    nextBearingGateDeg !== cur.fusion.bearingGateDeg ||
    nextSpeedGateKn !== cur.fusion.speedGateKn ||
    nextCourseGateDeg !== cur.fusion.courseGateDeg
  );
  const nextFusionCfg = {
    ...cur.fusion,
    enabled: nextEnabled,
    priority: nextPriority,
    rangeGateNm: nextRangeGateNm,
    bearingGateDeg: nextBearingGateDeg,
    speedGateKn: nextSpeedGateKn,
    courseGateDeg: nextCourseGateDeg,
  };
  const rawFixtures = ownProp(cfg, "fixtures");
  const alarmFixtures = rawFixtures && typeof rawFixtures === "object" ? rawFixtures : null;
  const faultFlags = inferFaultFlagsFromAlarms(cur.alarms, alarmFixtures);
  const canFuseNow = Boolean(
    nextEnabled &&
    cur.hdgValid &&
    !faultFlags.headingSensorFault &&
    cur.ais.feedActive &&
    !faultFlags.aisFeedFault &&
    !faultFlags.gpsSensorFault &&
    cur.ais.displayMode !== "OFF"
  );

  const actMap = Object.create(null);
  for (let i = 0; i < cur.ais.activatedMmsis.length; i++) actMap[cur.ais.activatedMmsis[i]] = true;
  const sleptMap = Object.create(null);
  for (let i = 0; i < cur.ais.sleptMmsis.length; i++) sleptMap[cur.ais.sleptMmsis[i]] = true;

  if (!canFuseNow) {
    const unfusedArpa = cur.arpaTargets.map((tt) => (
      ownProp(tt, "fused") === true ? restoreUnfusedTtTarget(tt) : tt
    ));
    const unfusedAis = cur.ais.targets.map((a) => (
      ownProp(a, "fused") === true
        ? restoreUnfusedAisTarget(a, actMap, cur.vectorTimeMin, cur.effectiveVectorMode, cur.lastOwnship, sleptMap)
        : a
    ));
    return applyAisModeFilterAndUnfuse(
      {
        ...cur,
        arpaTargets: unfusedArpa,
        fusion: {
          ...nextFusionCfg,
          pairs: [],
        },
      },
      unfusedAis,
      {
        prevAlarms: cur.alarms,
        fixtures: alarmFixtures,
      }
    );
  }

  if (!cur.fusion.enabled || gatesChanged) {
    const baseArpa = cur.fusion.enabled
      ? cur.arpaTargets.map((tt) => (ownProp(tt, "fused") === true ? restoreUnfusedTtTarget(tt) : tt))
      : cur.arpaTargets;
    const baseAis = cur.fusion.enabled
      ? cur.ais.targets.map((a) => (
        ownProp(a, "fused") === true
          ? restoreUnfusedAisTarget(a, actMap, cur.vectorTimeMin, cur.effectiveVectorMode, cur.lastOwnship, sleptMap)
          : a
      ))
      : cur.ais.targets;
    const vectorCtx = {
      effectiveVectorMode: cur.effectiveVectorMode,
      vectorTimeMin: cur.vectorTimeMin,
      ownship: cur.lastOwnship,
    };
    const fused = associateFusionPairs(baseArpa, baseAis, nextFusionCfg, vectorCtx);
    const nextState = {
      ...cur,
      arpaTargets: fused.arpaTargets,
      ais: { ...cur.ais, targets: fused.aisTargets },
      fusion: { ...nextFusionCfg, pairs: fused.fusionPairs },
    };
    const descriptors = buildActiveAlarmDescriptorsFromState(nextState, alarmFixtures, cur.alarms);
    nextState.alarms = buildPriorityAlarms(cur.alarms, descriptors, cur.lastSimTick);
    return nextState;
  }

  const ttById = Object.create(null);
  for (let i = 0; i < cur.arpaTargets.length; i++) {
    const tid = safeString(ownProp(cur.arpaTargets[i], "targetId"), "");
    if (tid) ttById[tid] = cur.arpaTargets[i];
  }
  const aisByMmsi = Object.create(null);
  for (let i = 0; i < cur.ais.targets.length; i++) {
    const m = safeString(ownProp(cur.ais.targets[i], "mmsi"), "");
    if (m) aisByMmsi[m] = cur.ais.targets[i];
  }
  const nextPairs = cur.fusion.pairs.map((pair) => {
    if (!pair || typeof pair !== "object") return pair;
    const tt = ttById[safeString(ownProp(pair, "targetId"), "")];
    const ais = aisByMmsi[safeString(ownProp(pair, "mmsi"), "")];
    if (!tt || !ais) return { ...pair, displaySource: nextPriority };
    return projectFusionPair(pair, tt, ais, nextPriority);
  });
  const nextState = {
    ...cur,
    fusion: {
      ...nextFusionCfg,
      pairs: nextPairs,
    },
  };
  const descriptors = buildActiveAlarmDescriptorsFromState(nextState, alarmFixtures, cur.alarms);
  nextState.alarms = buildPriorityAlarms(cur.alarms, descriptors, cur.lastSimTick);
  return nextState;
}

export function selectFar2127TargetDataSlot(state, slotIndex, targetRef) {
  const cur = normalizeState(state);
  let idx = slotIndex;
  let ref = targetRef;
  // Support 2-arg form selectFar2127TargetDataSlot(state, targetRef)
  if (typeof slotIndex === "string" && targetRef === undefined) {
    ref = slotIndex;
    idx = null;
  }

  if (idx !== null && idx !== undefined) {
    if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0 || idx >= FAR2127_RADAR_SPECS.maxTargetDataSlots) {
      return cur;
    }
  }

  const rawRefStr = safeString(ref, "").trim();
  if (!rawRefStr) return cur;
  const parsedNum = parseTargetNumberFromId(rawRefStr);
  const refStr = parsedNum !== null ? formatTargetId(parsedNum) : rawRefStr;

  const nextSlots = cur.targetDataSlots.slice();
  const existingIdx = nextSlots.indexOf(refStr);

  if (typeof idx === "number") {
    if (existingIdx >= 0 && existingIdx !== idx) {
      nextSlots[existingIdx] = null;
    }
    nextSlots[idx] = refStr;
  } else if (existingIdx < 0) {
    const emptyIdx = nextSlots.indexOf(null);
    if (emptyIdx >= 0) {
      nextSlots[emptyIdx] = refStr;
    } else {
      nextSlots[0] = nextSlots[1];
      nextSlots[1] = nextSlots[2];
      nextSlots[2] = refStr;
    }
  }

  return { ...cur, targetDataSlots: nextSlots };
}

export function clearFar2127TargetDataSlot(state, slotIndex) {
  const cur = normalizeState(state);
  if (slotIndex === "ALL" || slotIndex === "all") {
    return { ...cur, targetDataSlots: [null, null, null] };
  }
  if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= FAR2127_RADAR_SPECS.maxTargetDataSlots) {
    return cur;
  }
  const nextSlots = cur.targetDataSlots.slice();
  nextSlots[slotIndex] = null;
  return { ...cur, targetDataSlots: nextSlots };
}

export function clearFar2127RuntimeOnStandby(state) {
  const cur = normalizeState(state);
  const resetGuard = (g) => ({
    ...g,
    armed: false,
    triggered: false,
    insideIds: [],
    prevInsideIds: [],
    capturedIds: [],
    departedIds: [],
  });
  const nextState = {
    ...cur,
    guard1: resetGuard(cur.guard1),
    guard2: resetGuard(cur.guard2),
  };
  const descriptors = buildActiveAlarmDescriptorsFromState(nextState, null, cur.alarms);
  nextState.alarms = buildPriorityAlarms(cur.alarms, descriptors, cur.lastSimTick);
  return nextState;
}

export function summarizeFar2127ArpaAisState(state) {
  const cur = normalizeState(state);
  let trackingCount = 0;
  let acquiringCount = 0;
  let lostCount = 0;
  let dangerousTtCount = 0;
  for (let i = 0; i < cur.arpaTargets.length; i++) {
    const t = cur.arpaTargets[i];
    const st = ownProp(t, "status");
    if (st === "tracking") trackingCount += 1;
    else if (st === "acquiring") acquiringCount += 1;
    else if (st === "lost") lostCount += 1;
    if (ownProp(t, "dangerous") === true) dangerousTtCount += 1;
  }

  let dangerousAisCount = 0;
  let activatedAisCount = 0;
  for (let i = 0; i < cur.ais.targets.length; i++) {
    const a = cur.ais.targets[i];
    if (ownProp(a, "dangerous") === true) dangerousAisCount += 1;
    if (ownProp(a, "activated") === true) activatedAisCount += 1;
  }

  return {
    lastSimTick: cur.lastSimTick,
    vectorMode: cur.vectorMode,
    effectiveVectorMode: cur.effectiveVectorMode,
    vectorTimeMin: cur.vectorTimeMin,
    speedSource: cur.speedSource,
    stabilizationMode: cur.stabilizationMode,
    hdgValid: cur.hdgValid,
    ownSpeedValid: cur.ownSpeedValid,
    arpaCount: cur.arpaTargets.length,
    trackingCount,
    acquiringCount,
    lostCount,
    dangerousTtCount,
    refCount: cur.refTargetIds.length,
    refTargetIds: cur.refTargetIds.slice(),
    refValid: ownProp(cur.refSolution, "valid") === true,
    refMovingDistortion: ownProp(cur.refSolution, "movingDistortion") === true,
    targetFullMan: cur.targetFullMan,
    targetFullAuto: cur.targetFullAuto,
    capacityStatus: cur.capacityStatus,
    targetDataSlots: cur.targetDataSlots.slice(),
    aisDisplayMode: cur.ais.displayMode,
    aisFeedActive: cur.ais.feedActive,
    aisTotalReceived: cur.ais.totalReceived,
    aisDisplayedCount: cur.ais.displayedCount,
    aisActivatedCount: activatedAisCount,
    aisDangerousCount: dangerousAisCount,
    aisTargetFull: cur.ais.targetFull,
    noCpaTcpaWarning: cur.ais.noCpaTcpaWarning,
    cpaAlarmCue: cur.ais.cpaAlarmCue,
    fusionEnabled: cur.fusion.enabled,
    fusionPriority: cur.fusion.priority,
    fusionPairCount: cur.fusion.pairs.length,
    guard1Triggered: cur.guard1.triggered,
    guard2Triggered: cur.guard2.triggered,
    watchAlarmExpired: cur.watchAlarm.expired,
    watchDisplayFrozen: cur.watchAlarm.displayFrozen,
    watchRemainingSec: cur.watchAlarm.remainingSec,
    anchorWatchDragging: cur.anchorWatch.dragging,
    anchorDriftNm: cur.anchorWatch.driftNm,
    activeAlarmCount: cur.alarms.activeCount,
    unackedAlarmCount: cur.alarms.unackedCount,
    buzzerActive: cur.alarms.buzzerActive,
    topAlarmId: cur.alarms.topAlarm ? cur.alarms.topAlarm.id : null,
    targetListSort: cur.targetListSort,
  };
}
