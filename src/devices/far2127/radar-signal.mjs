/**
 * FURUNO FAR-2127 Marine Radar — Pure Deterministic 360x200 Polar Signal
 * Engine, Full RTR-079 / RPU-013 DSP Pipeline, SART 12-Dot Beacon, PM-31
 * Performance Monitor, Hardware Fault Injection & REL/TRUE Trail Buffer.
 *
 * Pure deterministic ESM module: zero DOM, zero Node builtins, zero wall-clock
 * timers, zero nondeterministic entropy, zero mutation of inputs.
 * PUBLIC REFERENCE / NOT HARDWARE VALIDATED / TRAINING ONLY.
 */
import { streamSeed, noise01 } from "../../core/scenario.mjs";
import {
  FAR2127_NOISE_STREAM,
  FAR2127_RADIATORS,
  FAR2127_PULSES,
  FAR2127_PICTURE_PRESET_MAP,
  getFar2127PicturePreset,
  clampFar2127PulseForRange,
  FAR2127_TRAIL_TIME_PRESETS,
  getFar2127TrailDurationSec,
} from "./spec.mjs";

export { FAR2127_NOISE_STREAM };

export const FAR2127_DEFAULT_BEARING_BINS = 360;
export const FAR2127_DEFAULT_RANGE_BINS = 200;
export const FAR2127_ECHO_MAX_LEVEL = 255;
export const FAR2127_TRAIL_TIMES = Object.freeze(
  FAR2127_TRAIL_TIME_PRESETS.map(p => p.id)
);

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const UNAMBIGUOUS_NUMERATOR = 80937.48866; // c / (2 * 1852 m/NM)
const PM_DEGRADED_LINEAR = 0.316227766; // 10^(-10/20) = -10.0 dB
const NOISE_TABLE_SIZE = 4096;
const NOISE_TABLE_PAD = 512;
const NOISE_CACHE_SLOTS = 8;

const MORSE_TABLE = Object.freeze({
  A: ".-",   B: "-...", C: "-.-.", D: "-..",  E: ".",    F: "..-.",
  G: "--.",  H: "....", I: "..",   J: ".---", K: "-.-",  L: ".-..",
  M: "--",   N: "-.",   O: "---",  P: ".--.", Q: "--.-", R: ".-.",
  S: "...",  T: "-",    U: "..-",  V: "...-", W: ".--",  X: "-..-",
  Y: "-.--", Z: "--..",
  0: "-----", 1: ".----", 2: "..---", 3: "...--", 4: "....-",
  5: ".....", 6: "-....", 7: "--...", 8: "---..", 9: "----.",
});

const ES_PARAMS = Object.freeze([
  Object.freeze({ azMult: 1.0,  rMult: 1.0,  gainMult: 1.0 }),
  Object.freeze({ azMult: 1.25, rMult: 1.35, gainMult: 1.08 }),
  Object.freeze({ azMult: 1.55, rMult: 1.75, gainMult: 1.15 }),
  Object.freeze({ azMult: 1.9,  rMult: 2.2,  gainMult: 1.22 }),
]);

const EAV_CUR_WEIGHT_256 = Object.freeze([256, 179, 128, 90]);
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const DIV3_HISTW_LUTS = Object.freeze(
  EAV_CUR_WEIGHT_256.map(curW => {
    const histW = 256 - curW;
    const tbl = new Uint16Array(766);
    for (let s = 0; s <= 765; s++) {
      tbl[s] = (((s + 1) * 21846) >>> 16) * histW + 128;
    }
    return tbl;
  })
);
const SART_IR_ATTEN = Object.freeze([1.0, 0.78, 0.5, 0.22]);
const SART_EAV_ATTEN = Object.freeze([1.0, 0.75, 0.52, 0.3]);

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const cleanZero = v => (Object.is(v, -0) ? 0 : v);
const round3 = v => cleanZero(Math.round(v * 1e3) / 1e3);
const round4 = v => cleanZero(Math.round(v * 1e4) / 1e4);

function finiteOr(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function normalizeDeg360(deg) {
  const mod = deg % 360;
  const norm = mod < 0 ? mod + 360 : mod;
  return cleanZero(norm >= 360 ? 0 : norm);
}

function normalizeDeg360Round3(deg) {
  const r = round3(normalizeDeg360(deg));
  return r >= 360 ? 0 : cleanZero(r);
}

function wrapLon180(lon) {
  if (lon >= -180 && lon <= 180) return lon;
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

function parseLevel(val, maxLevel) {
  if (typeof val === "number" && Number.isFinite(val)) {
    return clamp(Math.round(val), 0, maxLevel);
  }
  if (typeof val === "string") {
    const up = val.trim().toUpperCase();
    if (up === "OFF" || up === "0" || up === "") return 0;
    if (up === "ON") return 1;
    const m = up.match(/(\d+)/);
    if (m) return clamp(Number.parseInt(m[1], 10), 0, maxLevel);
  }
  if (val === true) return 1;
  return 0;
}

function parseBoolFlag(val, fallback = false) {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const up = val.trim().toUpperCase();
    if (up === "ON" || up === "TRUE" || up === "1") return true;
    if (up === "OFF" || up === "FALSE" || up === "0") return false;
  }
  if (typeof val === "number") return Number.isFinite(val) ? val !== 0 : fallback;
  return fallback;
}

/* ========================================================================== *
 * Precomputed LUTs, Reusable Scratch Buffers & Deterministic Noise Cache
 * ========================================================================== */

const RAIN_LUT_SIZE = 256;
const RAIN_LUT = new Float64Array(RAIN_LUT_SIZE + 1);
for (let i = 0; i <= RAIN_LUT_SIZE; i++) {
  const d2 = i / RAIN_LUT_SIZE;
  RAIN_LUT[i] = Math.exp(-1.8 * Math.pow(d2, 1.2));
}

const SIN_AZ_360 = new Float64Array(360);
const COS_AZ_360 = new Float64Array(360);
for (let i = 0; i < 360; i++) {
  const rad = i * DEG_TO_RAD;
  SIN_AZ_360[i] = Math.sin(rad);
  COS_AZ_360[i] = Math.cos(rad);
}

const trigCache = [];
function getTrigTables(bearingBins) {
  if (bearingBins === 360) {
    return { sin: SIN_AZ_360, cos: COS_AZ_360 };
  }
  for (let i = 0; i < trigCache.length; i++) {
    if (trigCache[i].n === bearingBins) return trigCache[i];
  }
  const sin = new Float64Array(bearingBins);
  const cos = new Float64Array(bearingBins);
  const step = (2 * Math.PI) / bearingBins;
  for (let i = 0; i < bearingBins; i++) {
    sin[i] = Math.sin(i * step);
    cos[i] = Math.cos(i * step);
  }
  const entry = { n: bearingBins, sin, cos };
  if (trigCache.length >= 4) trigCache.shift();
  trigCache.push(entry);
  return entry;
}

const seedCache = [];
function getBaseSeed(rawSeed) {
  for (let i = 0; i < seedCache.length; i++) {
    if (seedCache[i].raw === rawSeed) return seedCache[i].base;
  }
  const base = streamSeed(rawSeed, FAR2127_NOISE_STREAM);
  if (seedCache.length >= NOISE_CACHE_SLOTS) seedCache.shift();
  seedCache.push({ raw: rawSeed, base });
  return base;
}

const noiseCache = [];
function getNoiseTables(baseSeed) {
  for (let i = 0; i < noiseCache.length; i++) {
    if (noiseCache[i].seed === baseSeed) return noiseCache[i];
  }
  const total = NOISE_TABLE_SIZE + NOISE_TABLE_PAD;
  const seaCoh = new Float64Array(total);
  const thermal = new Float64Array(total);
  const rain = new Float64Array(total);
  const rawU = new Float64Array(NOISE_TABLE_SIZE + 2);
  for (let i = 0; i < NOISE_TABLE_SIZE; i++) {
    rawU[i] = noise01(baseSeed, i, 17);
    const ut = noise01(baseSeed, i, 53);
    thermal[i] = ut * ut * 1.45;
  }
  rawU[NOISE_TABLE_SIZE] = rawU[0];
  rawU[NOISE_TABLE_SIZE + 1] = rawU[1];
  for (let i = 0; i < NOISE_TABLE_SIZE; i++) {
    const u0 = rawU[i];
    const u1 = rawU[i + 1];
    const u2 = rawU[i + 2];
    seaCoh[i] = 0.45 + 0.55 * (0.55 * u0 + 0.45 * u1);
    rain[i] = 0.78 + 0.22 * (0.5 * u0 + 0.35 * u1 + 0.15 * u2);
  }
  seaCoh.copyWithin(NOISE_TABLE_SIZE, 0, NOISE_TABLE_PAD);
  thermal.copyWithin(NOISE_TABLE_SIZE, 0, NOISE_TABLE_PAD);
  rain.copyWithin(NOISE_TABLE_SIZE, 0, NOISE_TABLE_PAD);
  const entry = { seed: baseSeed, seaCoh, thermal, rain };
  if (noiseCache.length >= NOISE_CACHE_SLOTS) noiseCache.shift();
  noiseCache.push(entry);
  return entry;
}

// Reusable scratch workspace (Float64Array avoids Float32->Float64 conversions in V8)
let scratchTotal = FAR2127_DEFAULT_BEARING_BINS * FAR2127_DEFAULT_RANGE_BINS;
let scratchBearings = FAR2127_DEFAULT_BEARING_BINS;
let scratchRanges = FAR2127_DEFAULT_RANGE_BINS;

let ifBuf = new Float32Array(scratchTotal);
let ifBufDirty = false;
let procScratch = new Uint8Array(scratchTotal);
let rowMinBin = new Uint16Array(scratchBearings);
let rowMaxBin = new Uint16Array(scratchBearings);
let rowMaxGridBin = new Uint16Array(scratchBearings);
let firstLandBin = new Uint16Array(scratchBearings);
let landExitBin = new Uint16Array(scratchBearings);
let rowSeaEndBin = new Uint16Array(scratchBearings);
let blindAzMask = new Uint8Array(scratchBearings);
let blindAzFactor = new Float64Array(scratchBearings);
let rowSeaAmp = new Float64Array(scratchBearings);

let rangeLut = new Float64Array(scratchRanges);
let stcEffLut = new Float64Array(scratchRanges); // already includes 0.92 factor
let seaDecayLut = new Float64Array(scratchRanges);
let landDecayLut = new Float64Array(scratchRanges);
let targetWRLut = new Float64Array(64);
let hitsTmp = new Float64Array(64);

function ensureHitsTmp(minLen) {
  if (minLen > hitsTmp.length) {
    hitsTmp = new Float64Array(Math.max(minLen, hitsTmp.length * 2));
  }
  return hitsTmp;
}

// Compact scalar config passed into quantizers without stack-argument spilling
const qCfg = new Float64Array(10);

// L1-resident (~1.8 KB total) branchless wiper bucket & attenuation tables
const WIPER1_BUCKET = new Uint16Array(256);
const WIPER2_BUCKET = new Uint16Array(256);
for (let p = 0; p < 256; p++) {
  WIPER1_BUCKET[p] = p < 24 ? 0 : 256;
  WIPER2_BUCKET[p] = p < 24 ? 0 : (p < 52 ? 256 : 512);
}
const WIPER1_TABLE = new Uint8Array(512);
const WIPER2_TABLE = new Uint8Array(768);
for (let v = 0; v < 256; v++) {
  const w1l = (v * 133 + 128) >> 8;
  WIPER1_TABLE[v] = w1l < 8 ? 0 : w1l;
  WIPER1_TABLE[256 + v] = v < 8 ? 0 : v;
  const w2l = (v * 61 + 128) >> 8;
  WIPER2_TABLE[v] = w2l < 14 ? 0 : w2l;
  const w2m = v < 110 ? ((v * 115 + 128) >> 8) : v;
  WIPER2_TABLE[256 + v] = w2m < 14 ? 0 : w2m;
  WIPER2_TABLE[512 + v] = v < 14 ? 0 : v;
}

// Pre-baked quantized background row buffer (uniform rain + thermal) for SIMD-speed row memcpy
const bgLvlBuf = new Uint8Array(NOISE_TABLE_SIZE + NOISE_TABLE_PAD);
const bgLvlRows = new Array(NOISE_TABLE_SIZE >>> 3);
let bgRowsRangeBins = 0;
let bgCacheSeed = NaN;
let bgCacheTherm = NaN;
let bgCacheURain = NaN;
let bgCacheFtcKeep = NaN;
let bgCacheFloor = NaN;
let bgCacheNrSub = NaN;
let bgCachePostScale = NaN;
let bgCacheMaxLvl = 0;

function prepareBackgroundRows(
  rangeBins,
  baseSeed,
  thermalTable,
  rainTable,
  thermalAmp,
  uniformRainAmp,
  ftcKeep,
  noiseRejFloor,
  nrSub,
  postScale
) {
  if (bgRowsRangeBins !== rangeBins) {
    bgRowsRangeBins = rangeBins;
    for (let k = 0; k < bgLvlRows.length; k++) {
      bgLvlRows[k] = bgLvlBuf.subarray(k << 3, (k << 3) + rangeBins);
    }
  }
  if (
    bgCacheSeed === baseSeed &&
    bgCacheTherm === thermalAmp &&
    bgCacheURain === uniformRainAmp &&
    bgCacheFtcKeep === ftcKeep &&
    bgCacheFloor === noiseRejFloor &&
    bgCacheNrSub === nrSub &&
    bgCachePostScale === postScale
  ) {
    return bgCacheMaxLvl;
  }
  bgCacheSeed = baseSeed;
  bgCacheTherm = thermalAmp;
  bgCacheURain = uniformRainAmp;
  bgCacheFtcKeep = ftcKeep;
  bgCacheFloor = noiseRejFloor;
  bgCacheNrSub = nrSub;
  bgCachePostScale = postScale;

  const uRainPostFtc = uniformRainAmp * ftcKeep;
  let maxL = 0;
  for (let i = 0; i < NOISE_TABLE_SIZE; i++) {
    const sig = uRainPostFtc * rainTable[i] + thermalAmp * thermalTable[i];
    if (sig <= noiseRejFloor) {
      bgLvlBuf[i] = 0;
    } else {
      const scaled = (sig - nrSub) * postScale;
      if (scaled < 1) {
        bgLvlBuf[i] = 0;
      } else {
        const lvl = scaled >= 255 ? 255 : (scaled + 0.5) | 0;
        bgLvlBuf[i] = lvl;
        if (lvl > maxL) maxL = lvl;
      }
    }
  }
  bgLvlBuf.copyWithin(NOISE_TABLE_SIZE, 0, NOISE_TABLE_PAD);
  bgCacheMaxLvl = maxL;
  return maxL;
}

const uRainScaledBuf = new Float64Array(NOISE_TABLE_SIZE + NOISE_TABLE_PAD);
let uRainCacheSeed = NaN;
let uRainCacheAmp = NaN;

function getScaledRainTable(baseSeed, rainTable, uniformRainAmp) {
  if (uRainCacheSeed === baseSeed && uRainCacheAmp === uniformRainAmp) {
    return uRainScaledBuf;
  }
  uRainCacheSeed = baseSeed;
  uRainCacheAmp = uniformRainAmp;
  for (let i = 0; i < NOISE_TABLE_SIZE; i++) {
    uRainScaledBuf[i] = uniformRainAmp * rainTable[i];
  }
  uRainScaledBuf.copyWithin(NOISE_TABLE_SIZE, 0, NOISE_TABLE_PAD);
  return uRainScaledBuf;
}

let radialLutRangeBins = 0;
let radialLutRangeNm = NaN;
let radialLutEffAcSea = NaN;
let radialLutSeaState = NaN;
let cachedMaxSeaBin = 0;
let cachedStcEndBin = 0;

let landCache = {
  ref: null,
  lat: NaN,
  lon: NaN,
  rangeNm: NaN,
  bearingBins: 0,
  rangeBins: 0,
  blindKey: "",
  shadowMin: null,
  firstBin: null,
  exitBin: null,
  projectedPolys: null,
  runs: null,
};

let trafficMetaCache = {
  ref: null,
  meta: null,
};

function ensureScratch(bearingBins, rangeBins) {
  const total = bearingBins * rangeBins;
  if (total > scratchTotal) {
    scratchTotal = total;
    ifBuf = new Float32Array(total);
    ifBufDirty = false;
    procScratch = new Uint8Array(total);
  }
  if (bearingBins > scratchBearings) {
    scratchBearings = bearingBins;
    rowMinBin = new Uint16Array(bearingBins);
    rowMaxBin = new Uint16Array(bearingBins);
    rowMaxGridBin = new Uint16Array(bearingBins);
    firstLandBin = new Uint16Array(bearingBins);
    landExitBin = new Uint16Array(bearingBins);
    rowSeaEndBin = new Uint16Array(bearingBins);
    blindAzMask = new Uint8Array(bearingBins);
    blindAzFactor = new Float64Array(bearingBins);
    rowSeaAmp = new Float64Array(bearingBins);
  }
  if (rangeBins > scratchRanges) {
    scratchRanges = rangeBins;
    rangeLut = new Float64Array(rangeBins);
    stcEffLut = new Float64Array(rangeBins);
    seaDecayLut = new Float64Array(rangeBins);
    landDecayLut = new Float64Array(rangeBins);
    radialLutRangeBins = 0;
  }
}

function updateRadialLuts(rangeBins, rangeNm, effAcSea, seaState, seaBaseAmp) {
  if (
    radialLutRangeBins === rangeBins &&
    radialLutRangeNm === rangeNm &&
    radialLutEffAcSea === effAcSea &&
    radialLutSeaState === seaState
  ) {
    return;
  }
  radialLutRangeBins = rangeBins;
  radialLutRangeNm = rangeNm;
  radialLutEffAcSea = effAcSea;
  radialLutSeaState = seaState;

  // Grazing-angle sea clutter falloff & near-range STC envelope
  const rSea = 0.35 + 0.25 * seaState;
  const rStc = Math.max(0.55, 0.58 + 0.23 * Math.max(seaState, 2.0));
  const binW = rangeNm / rangeBins;
  const invRSea = 1 / rSea;
  const invRStc = 1 / rStc;
  const stcEffAmp = (effAcSea / 100) * 1.78 * 0.92;
  let maxSea = 0;
  let maxStc = 0;
  for (let b = 0; b < rangeBins; b++) {
    const r = (b + 0.5) * binW;
    rangeLut[b] = r;
    const sd = seaBaseAmp > 0 ? Math.exp(-Math.pow(r * invRSea, 1.35)) : 0;
    const sv = stcEffAmp > 0 ? stcEffAmp * Math.exp(-r * invRStc) : 0;
    seaDecayLut[b] = sd;
    stcEffLut[b] = sv;
    landDecayLut[b] = Math.exp(-b * 0.14);
    if (seaBaseAmp > 0 && seaBaseAmp * 1.35 * sd > sv + 0.018) {
      maxSea = b + 1;
    }
    if (sv > 0.055) {
      maxStc = b + 1;
    }
  }
  cachedMaxSeaBin = maxSea;
  cachedStcEndBin = maxStc;
}

/* ========================================================================== *
 * Blind Sector Normalization & Membership Helper
 * ========================================================================== */

function normalizeBlindSectors(rawList, ownHdgDeg, sec1On, sec2On) {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const out = [];
  const limit = Math.min(rawList.length, 2);
  for (let i = 0; i < limit; i++) {
    if (i === 0 && sec1On === false) continue;
    if (i === 1 && sec2On === false) continue;
    const entry = rawList[i];
    if (!entry || typeof entry !== "object") continue;
    if (entry.enabled === false) continue;

    let effStart;
    let span;
    if (
      typeof entry.startRelDeg === "number" &&
      Number.isFinite(entry.startRelDeg) &&
      typeof entry.endRelDeg === "number" &&
      Number.isFinite(entry.endRelDeg)
    ) {
      effStart = normalizeDeg360(ownHdgDeg + entry.startRelDeg);
      span = Math.min(135, normalizeDeg360(entry.endRelDeg - entry.startRelDeg));
    } else if (
      typeof entry.startDeg === "number" &&
      Number.isFinite(entry.startDeg)
    ) {
      const isRel = entry.relative === true;
      effStart = normalizeDeg360(isRel ? ownHdgDeg + entry.startDeg : entry.startDeg);
      if (typeof entry.widthDeg === "number" && Number.isFinite(entry.widthDeg)) {
        span = clamp(entry.widthDeg, 0, 135);
      } else if (typeof entry.endDeg === "number" && Number.isFinite(entry.endDeg)) {
        span = Math.min(135, normalizeDeg360(entry.endDeg - entry.startDeg));
      } else {
        continue;
      }
    } else {
      continue;
    }

    if (span <= 0) continue;
    const attenuation =
      typeof entry.attenuation === "number" && Number.isFinite(entry.attenuation)
        ? clamp(entry.attenuation, 0, 1)
        : 1.0;
    out.push({ startDeg: effStart, spanDeg: span, attenuation });
  }
  return out;
}

export function isBearingInFar2127BlindSector(bearingDeg, blindSectors, ownHdgDeg = 0) {
  if (!Number.isFinite(bearingDeg) || !Array.isArray(blindSectors) || blindSectors.length === 0) {
    return false;
  }
  const safeHdg = finiteOr(ownHdgDeg, 0);
  const sectors = normalizeBlindSectors(blindSectors, safeHdg, true, true);
  if (sectors.length === 0) return false;
  const brg = normalizeDeg360(bearingDeg);
  for (let i = 0; i < sectors.length; i++) {
    const s = sectors[i];
    if (normalizeDeg360(brg - s.startDeg) <= s.spanDeg + 1e-9) {
      return true;
    }
  }
  return false;
}

/* ========================================================================== *
 * Tangent-Plane Projection, Landmass Ray-Casting & LOS Occlusion
 * ========================================================================== */

function extractPolygonPoints(lm) {
  if (!lm || typeof lm !== "object") return null;
  const poly = lm.polygon;
  if (Array.isArray(poly)) return poly;
  const pts = lm.points;
  if (Array.isArray(pts)) return pts;
  const verts = lm.vertices;
  if (Array.isArray(verts)) return verts;
  return null;
}

function projectLandmasses(ownLat, ownLon, landmasses) {
  if (!Array.isArray(landmasses) || landmasses.length === 0) return [];
  const out = [];
  for (let p = 0; p < landmasses.length; p++) {
    const lm = landmasses[p];
    const pts = extractPolygonPoints(lm);
    if (!pts || pts.length < 3) continue;
    const n = pts.length;
    const xs = new Float64Array(n);
    const ys = new Float64Array(n);
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let valid = true;
    for (let i = 0; i < n; i++) {
      const pt = pts[i];
      let plat;
      let plon;
      if (Array.isArray(pt)) {
        plat = Number(pt[0]);
        plon = Number(pt[1]);
      } else if (pt && typeof pt === "object") {
        plat = Number(pt.lat);
        plon = Number(pt.lon);
      } else {
        valid = false;
        break;
      }
      if (!Number.isFinite(plat) || !Number.isFinite(plon)) {
        valid = false;
        break;
      }
      const meanCos = Math.max(0.1, Math.cos(((ownLat + plat) * 0.5) * DEG_TO_RAD));
      const x = wrapLon180(plon - ownLon) * 60 * meanCos;
      const y = (plat - ownLat) * 60;
      xs[i] = x;
      ys[i] = y;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    if (!valid) continue;
    const cx = minX > 0 ? minX : (maxX < 0 ? maxX : 0);
    const cy = minY > 0 ? minY : (maxY < 0 ? maxY : 0);
    const minDist = Math.hypot(cx, cy);
    const refl = clamp(finiteOr(lm.reflectivity, 0.95), 0.25, 1.0);
    out.push({ xs, ys, n, refl, minDist });
  }
  return out;
}

function rayPolygonHits(dx, dy, poly, hitsOut) {
  const { xs, ys, n } = poly;
  let count = 0;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const ax = xs[j];
    const ay = ys[j];
    const bx = xs[i];
    const by = ys[i];
    const pA = ax * dy - ay * dx;
    const pB = bx * dy - by * dx;
    if ((pA >= 0) === (pB >= 0)) continue;
    const u = pA / (pA - pB);
    const t = (ax + u * (bx - ax)) * dx + (ay + u * (by - ay)) * dy;
    if (t > 1e-7) {
      if (count < hitsOut.length) hitsOut[count++] = t;
    }
  }
  for (let i = 1; i < count; i++) {
    const key = hitsOut[i];
    let k = i - 1;
    while (k >= 0 && hitsOut[k] > key) {
      hitsOut[k + 1] = hitsOut[k];
      k--;
    }
    hitsOut[k + 1] = key;
  }
  return count;
}

function isOccludedPreprojected(dx, dy, targetRangeNm, polys) {
  if (!polys || polys.length === 0 || targetRangeNm <= 1e-6) return false;
  for (let p = 0; p < polys.length; p++) {
    const poly = polys[p];
    const hits = ensureHitsTmp(poly.n);
    const count = rayPolygonHits(dx, dy, poly, hits);
    if (count === 0) continue;
    let pairStart = 0;
    if ((count & 1) === 1) {
      if (hits[0] < targetRangeNm - 0.015) return true;
      pairStart = 1;
    }
    for (let h = pairStart; h + 1 < count; h += 2) {
      const rEnter = hits[h];
      const rExit = hits[h + 1];
      if (rExit - rEnter <= 1e-6) continue;
      if (rEnter < targetRangeNm - 0.015) return true;
      break;
    }
  }
  return false;
}

export function isPointOccludedByFar2127Land(ownship, targetAzDeg, targetRangeNm, landmasses) {
  if (
    !ownship ||
    !Number.isFinite(ownship.lat) ||
    !Number.isFinite(ownship.lon) ||
    !Number.isFinite(targetAzDeg) ||
    !Number.isFinite(targetRangeNm) ||
    targetRangeNm <= 0 ||
    !Array.isArray(landmasses) ||
    landmasses.length === 0
  ) {
    return false;
  }
  const polys = projectLandmasses(ownship.lat, ownship.lon, landmasses);
  if (polys.length === 0) return false;
  const rad = normalizeDeg360(targetAzDeg) * DEG_TO_RAD;
  return isOccludedPreprojected(Math.sin(rad), Math.cos(rad), targetRangeNm, polys);
}

function isFrozenDataObject(obj) {
  if (!obj || typeof obj !== "object" || !Object.isFrozen(obj)) return false;
  const proto = Object.getPrototypeOf(obj);
  if (!Array.isArray(obj) && proto !== Object.prototype && proto !== null) return false;
  const keys = Reflect.ownKeys(obj);
  for (let i = 0; i < keys.length; i++) {
    const desc = Object.getOwnPropertyDescriptor(obj, keys[i]);
    if (!desc || !Object.hasOwn(desc, "value")) return false;
  }
  return true;
}

function isDeeplyFrozenLandmasses(arr) {
  if (!Array.isArray(arr) || !isFrozenDataObject(arr)) return false;
  for (let i = 0; i < arr.length; i++) {
    const lm = arr[i];
    if (!isFrozenDataObject(lm)) return false;
    const pts = extractPolygonPoints(lm);
    if (!Array.isArray(pts) || !isFrozenDataObject(pts)) return false;
    for (let k = 0; k < pts.length; k++) {
      const pt = pts[k];
      if (!isFrozenDataObject(pt)) return false;
    }
  }
  return true;
}

function isDeeplyFrozenTraffic(arr) {
  if (!Array.isArray(arr) || !isFrozenDataObject(arr)) return false;
  for (let i = 0; i < arr.length; i++) {
    if (!isFrozenDataObject(arr[i])) return false;
  }
  return true;
}

/* ========================================================================== *
 * Specialized Branchless Hot-Loop Kernels (V8 TurboFan Friendly)
 * ========================================================================== */

function paintLandFromRuns(runs, buf, rMin, rMax, lDecay, lNoise, rangeBins, baseSeed) {
  const mask = NOISE_TABLE_SIZE - 1;
  for (let i = 0; i < runs.length; i += 4) {
    const az = runs[i];
    const b0 = runs[i + 1];
    const b1 = runs[i + 2];
    const rawRefl = runs[i + 3];
    const rowOff = az * rangeBins;
    if (rawRefl < 0) {
      const refl = -rawRefl;
      for (let b = b0; b < b1; b++) {
        const v = (0.34 + 0.56 * lDecay[b]) * refl;
        if (v > buf[rowOff + b]) buf[rowOff + b] = v;
      }
    } else {
      const nOff = ((Math.imul(az + 31, 0x45d9f3b) ^ baseSeed) >>> 20) & mask;
      for (let b = b0; b < b1; b++) {
        const depth = b - b0;
        const v = (depth <= 1 ? (0.92 + 0.08 * lNoise[nOff + b]) : (0.34 + 0.56 * lDecay[depth])) * rawRefl;
        if (v > buf[rowOff + b]) buf[rowOff + b] = v;
      }
    }
    if (b0 < rMin[az]) rMin[az] = b0;
    if (b1 > rMax[az]) rMax[az] = b1;
  }
}

function paintLandRayCast(
  projectedPolys,
  bearingBins,
  rangeBins,
  rangeNm,
  invBinWidth,
  sinT,
  cosT,
  bMask,
  bFactorArr,
  buf,
  rMin,
  rMax,
  fLand,
  eLand,
  shadowMin,
  lDecay,
  lNoise,
  baseSeed
) {
  const activePolys = [];
  for (let p = 0; p < projectedPolys.length; p++) {
    if (projectedPolys[p].minDist <= rangeNm + 0.05) activePolys.push(projectedPolys[p]);
  }
  const runs = [];
  if (activePolys.length === 0) return runs;
  const mask = NOISE_TABLE_SIZE - 1;
  for (let az = 0; az < bearingBins; az++) {
    if (bMask[az] === 1) continue;
    const dx = sinT[az];
    const dy = cosT[az];
    const bFactor = bFactorArr[az];
    let nearest = Infinity;
    let maxExit = 0;
    const rowOff = az * rangeBins;
    const nOff = ((Math.imul(az + 31, 0x45d9f3b) ^ baseSeed) >>> 20) & mask;

    for (let p = 0; p < activePolys.length; p++) {
      const poly = activePolys[p];
      const hits = ensureHitsTmp(poly.n);
      const count = rayPolygonHits(dx, dy, poly, hits);
      if (count === 0) continue;
      let pairStart = 0;
      if ((count & 1) === 1) {
        if (hits[0] < nearest) nearest = hits[0];
        const exitB = Math.min(rangeBins, Math.ceil(hits[0] * invBinWidth));
        if (exitB > 0) {
          const refl = poly.refl * bFactor;
          runs.push(az, 0, exitB, -refl);
          for (let b = 0; b < exitB; b++) {
            const v = (0.34 + 0.56 * lDecay[b]) * refl;
            if (v > buf[rowOff + b]) buf[rowOff + b] = v;
          }
          if (0 < rMin[az]) rMin[az] = 0;
          if (exitB > rMax[az]) rMax[az] = exitB;
          if (exitB > maxExit) maxExit = exitB;
        }
        pairStart = 1;
      }
      for (let h = pairStart; h + 1 < count; h += 2) {
        const rEnter = hits[h];
        const rExit = hits[h + 1];
        if (rExit - rEnter <= 1e-6) continue;
        if (rEnter < nearest) nearest = rEnter;
        if (rEnter >= rangeNm) break;
        const b0 = clamp(Math.floor(rEnter * invBinWidth), 0, rangeBins - 1);
        const b1 = clamp(Math.max(b0 + 2, Math.ceil(Math.min(rExit, rangeNm) * invBinWidth)), b0 + 1, rangeBins);
        const refl = poly.refl * bFactor;
        runs.push(az, b0, b1, refl);
        for (let b = b0; b < b1; b++) {
          const depth = b - b0;
          const v = (depth <= 1 ? (0.92 + 0.08 * lNoise[nOff + b]) : (0.34 + 0.56 * lDecay[depth])) * refl;
          if (v > buf[rowOff + b]) buf[rowOff + b] = v;
        }
        if (b0 < rMin[az]) rMin[az] = b0;
        if (b1 > rMax[az]) rMax[az] = b1;
        if (b1 > maxExit) maxExit = b1;
      }
    }
    shadowMin[az] = nearest;
    if (nearest < rangeNm) {
      fLand[az] = clamp(Math.floor(nearest * invBinWidth), 0, rangeBins - 1);
      eLand[az] = maxExit;
    }
  }
  return runs;
}

function paintRainSqualls(
  activeSqualls,
  bearingBins,
  rangeBins,
  rangeNm,
  invBinWidth,
  sinT,
  cosT,
  bMask,
  bFactorArr,
  rLut,
  buf,
  rMin,
  rMax,
  rainNoise,
  tickHash
) {
  const mask = NOISE_TABLE_SIZE - 1;
  for (let s = 0; s < activeSqualls.length; s++) {
    const sq = activeSqualls[s];
    const cx = sq.cx;
    const cy = sq.cy;
    const r2 = sq.r2;
    const invR2 = 1 / r2;
    const c2 = cx * cx + cy * cy;
    const ampScale = sq.intensity * 0.58;
    for (let az = 0; az < bearingBins; az++) {
      if (bMask[az] === 1) continue;
      const dx = sinT[az];
      const dy = cosT[az];
      const bDot = dx * cx + dy * cy;
      const disc = bDot * bDot - (c2 - r2);
      if (disc <= 0) continue;
      const sqrtD = Math.sqrt(disc);
      const rLo = Math.max(0, bDot - sqrtD);
      const rHi = Math.min(rangeNm, bDot + sqrtD);
      if (rLo >= rHi) continue;
      const bStart = clamp(Math.floor(rLo * invBinWidth), 0, rangeBins - 1);
      const bEnd = clamp(Math.ceil(rHi * invBinWidth), bStart + 1, rangeBins);
      const rowOff = az * rangeBins;
      const nOff = ((Math.imul(az + 11 + s * 7, 0x45d9f3b) ^ tickHash) >>> 20) & mask;
      const scale = ampScale * bFactorArr[az];
      for (let b = bStart; b < bEnd; b++) {
        const r = rLut[b];
        const px = dx * r - cx;
        const py = dy * r - cy;
        const d2 = (px * px + py * py) * invR2;
        if (d2 >= 1) continue;
        const val = scale * RAIN_LUT[(d2 * RAIN_LUT_SIZE) | 0] * rainNoise[nOff + b];
        if (val > buf[rowOff + b]) buf[rowOff + b] = val;
      }
      if (bStart < rMin[az]) rMin[az] = bStart;
      if (bEnd > rMax[az]) rMax[az] = bEnd;
    }
  }
}

/**
 * Branchless sparse quantizer without FTC.
 * Pre-fills background (uniform rain + thermal) via TypedArray.set() (~0.06 ms),
 * then executes branchless arithmetic ONLY over [bStart..bEnd).
 */
function quantizeNoFtcFast(grid, bearingBins, rangeBins, noiseTables, tickHash) {
  const mask = NOISE_TABLE_SIZE - 1;
  const buf = ifBuf;
  const bMask = blindAzMask;
  const bFac = blindAzFactor;
  const rMin = rowMinBin;
  const rMax = rowMaxBin;
  const rMaxG = rowMaxGridBin;
  const sAmpArr = rowSeaAmp;
  const sEndArr = rowSeaEndBin;
  const sDec = seaDecayLut;
  const stc = stcEffLut;
  const seaCoh = noiseTables.seaCoh;
  const therm = noiseTables.thermal;
  const rNoise = noiseTables.rain;

  const hasBg = qCfg[0] > 0;
  const bgMaxLvl = qCfg[1] | 0;
  let peakLevel = 0;
  const thermalAmp = qCfg[2];
  const uniformRainAmp = qCfg[3];
  const noiseRejFloor = qCfg[4];
  const nrSub = qCfg[5];
  const postScale = qCfg[6];
  const uRainStcEnd = uniformRainAmp > 0 ? (qCfg[7] | 0) : 0;
  const hasTherm = thermalAmp > 0;
  const hasURain = uniformRainAmp > 0;

  for (let az = 0; az < bearingBins; az++) {
    const rowOff = az * rangeBins;
    const minIf = rMin[az];
    const maxIf = rMax[az];
    if (bMask[az] === 1) {
      if (minIf < maxIf) buf.fill(0, rowOff + minIf, rowOff + maxIf);
      continue;
    }
    const seaEnd = sEndArr[az];
    const partialBlindRain = hasURain && bFac[az] < 0.9999;
    const nearEnd = partialBlindRain ? rangeBins : (seaEnd > uRainStcEnd ? seaEnd : uRainStcEnd);
    const bEnd = maxIf > nearEnd ? maxIf : nearEnd;
    const tOff = ((Math.imul(az + 97, 0x119de1f3) ^ (tickHash + 13)) >>> 20) & 4088;
    if (hasBg && !partialBlindRain) {
      grid.set(bgLvlRows[tOff >>> 3], rowOff);
      rMaxG[az] = rangeBins;
    }
    if (bEnd === 0) {
      if (hasBg && !partialBlindRain && peakLevel < bgMaxLvl) {
        for (let b = 0; b < rangeBins; b++) {
          const v = grid[rowOff + b];
          if (v > peakLevel) {
            peakLevel = v;
            if (peakLevel >= bgMaxLvl) break;
          }
        }
      }
      continue;
    }
    if (!hasBg || partialBlindRain) rMaxG[az] = bEnd;

    const seaAmp = sAmpArr[az];
    const uRainRow = hasURain ? uniformRainAmp * bFac[az] : 0;
    const sOff = ((Math.imul(az + 19, 0x45d9f3b) ^ tickHash) >>> 20) & mask;

    const preIfSea = maxIf === 0 ? seaEnd : (minIf < seaEnd ? minIf : seaEnd);
    for (let b = 0; b < preIfSea; b++) {
      let sig = seaAmp * sDec[b] * seaCoh[sOff + b];
      if (hasURain) {
        const rv = uRainRow * rNoise[tOff + b];
        if (rv > sig) sig = rv;
      }
      const s0 = sig - stc[b];
      sig = 0.5 * (s0 + Math.abs(s0));
      if (hasTherm) sig += thermalAmp * therm[tOff + b];
      if (sig > noiseRejFloor) {
        const sc = (sig - nrSub) * postScale;
        const lvl = sc >= 255 ? 255 : ((sc + 0.5) | 0);
        grid[rowOff + b] = lvl;
        if (lvl > peakLevel) peakLevel = lvl;
      } else if (hasBg) {
        grid[rowOff + b] = 0;
      }
    }
    for (let b = preIfSea; b < seaEnd; b++) {
      const idx = rowOff + b;
      let sig = b < maxIf ? buf[idx] : 0;
      if (sig !== 0) buf[idx] = 0;
      const sv = seaAmp * sDec[b] * seaCoh[sOff + b];
      if (sv > sig) sig = sv;
      if (hasURain) {
        const rv = uRainRow * rNoise[tOff + b];
        if (rv > sig) sig = rv;
      }
      const s0 = sig - stc[b];
      sig = 0.5 * (s0 + Math.abs(s0));
      if (hasTherm) sig += thermalAmp * therm[tOff + b];
      if (sig > noiseRejFloor) {
        const sc = (sig - nrSub) * postScale;
        const lvl = sc >= 255 ? 255 : ((sc + 0.5) | 0);
        grid[idx] = lvl;
        if (lvl > peakLevel) peakLevel = lvl;
      } else if (hasBg) {
        grid[idx] = 0;
      }
    }
    for (let b = seaEnd; b < nearEnd; b++) {
      const idx = rowOff + b;
      let sig = (b >= minIf && b < maxIf) ? buf[idx] : 0;
      if (sig !== 0) buf[idx] = 0;
      if (hasURain) {
        const rv = uRainRow * rNoise[tOff + b];
        if (rv > sig) sig = rv;
      }
      const s0 = sig - stc[b];
      sig = 0.5 * (s0 + Math.abs(s0));
      if (hasTherm) sig += thermalAmp * therm[tOff + b];
      if (sig > noiseRejFloor) {
        const sc = (sig - nrSub) * postScale;
        const lvl = sc >= 255 ? 255 : ((sc + 0.5) | 0);
        grid[idx] = lvl;
        if (lvl > peakLevel) peakLevel = lvl;
      } else if (hasBg) {
        grid[idx] = 0;
      }
    }
    if (maxIf > nearEnd) {
      const tailStart = minIf > nearEnd ? minIf : nearEnd;
      for (let b = tailStart; b < maxIf; b++) {
        const idx = rowOff + b;
        let sig = buf[idx];
        if (sig !== 0) buf[idx] = 0;
        if (hasURain) {
          const rv = uRainRow * rNoise[tOff + b];
          if (rv > sig) sig = rv;
        }
        const s0 = sig - stc[b];
        sig = 0.5 * (s0 + Math.abs(s0));
        if (hasTherm) sig += thermalAmp * therm[tOff + b];
        if (sig > noiseRejFloor) {
          const sc = (sig - nrSub) * postScale;
          const lvl = sc >= 255 ? 255 : ((sc + 0.5) | 0);
          grid[idx] = lvl;
          if (lvl > peakLevel) peakLevel = lvl;
        } else if (hasBg) {
          grid[idx] = 0;
        }
      }
    }
    if (hasBg && !partialBlindRain && peakLevel < bgMaxLvl) {
      if (maxIf > nearEnd && minIf > nearEnd) {
        for (let b = nearEnd; b < minIf; b++) {
          const v = grid[rowOff + b];
          if (v > peakLevel) {
            peakLevel = v;
            if (peakLevel >= bgMaxLvl) break;
          }
        }
      }
      if (bEnd < rangeBins && peakLevel < bgMaxLvl) {
        for (let b = bEnd; b < rangeBins; b++) {
          const v = grid[rowOff + b];
          if (v > peakLevel) {
            peakLevel = v;
            if (peakLevel >= bgMaxLvl) break;
          }
        }
      }
    }
  }
  return peakLevel;
}

function quantizeFtcFast(grid, bearingBins, rangeBins, noiseTables, tickHash) {
  const mask = NOISE_TABLE_SIZE - 1;
  const buf = ifBuf;
  const bMask = blindAzMask;
  const bFac = blindAzFactor;
  const rMin = rowMinBin;
  const rMax = rowMaxBin;
  const rMaxG = rowMaxGridBin;
  const sAmpArr = rowSeaAmp;
  const sEndArr = rowSeaEndBin;
  const sDec = seaDecayLut;
  const stc = stcEffLut;
  const seaCoh = noiseTables.seaCoh;
  const therm = noiseTables.thermal;
  const rNoise = noiseTables.rain;

  const hasBg = qCfg[0] > 0;
  const bgMaxLvl = qCfg[1] | 0;
  let peakLevel = 0;
  const thermalAmp = qCfg[2];
  const uniformRainAmp = qCfg[3];
  const noiseRejFloor = qCfg[4];
  const nrSub = qCfg[5];
  const postScale = qCfg[6];
  const uRainStcEnd = uniformRainAmp > 0 ? (qCfg[7] | 0) : 0;
  const ftcKeep = qCfg[8];
  const ftcAlpha = qCfg[9];
  const ftcMixPosHalf = 0.575 * (1 - ftcKeep);
  const hasTherm = thermalAmp > 0;
  const hasURain = uniformRainAmp > 0;

  for (let az = 0; az < bearingBins; az++) {
    const rowOff = az * rangeBins;
    const minIf = rMin[az];
    const maxIf = rMax[az];
    if (bMask[az] === 1) {
      if (minIf < maxIf) buf.fill(0, rowOff + minIf, rowOff + maxIf);
      continue;
    }
    const seaEnd = sEndArr[az];
    const partialBlindRain = hasURain && bFac[az] < 0.9999;
    const nearEnd = partialBlindRain ? rangeBins : (seaEnd > uRainStcEnd ? seaEnd : uRainStcEnd);
    const bEnd = maxIf > nearEnd ? maxIf : nearEnd;
    const tOff = ((Math.imul(az + 97, 0x119de1f3) ^ (tickHash + 13)) >>> 20) & 4088;
    if (hasBg && !partialBlindRain) {
      grid.set(bgLvlRows[tOff >>> 3], rowOff);
      rMaxG[az] = rangeBins;
    }
    if (bEnd === 0) {
      if (hasBg && !partialBlindRain && peakLevel < bgMaxLvl) {
        for (let b = 0; b < rangeBins; b++) {
          const v = grid[rowOff + b];
          if (v > peakLevel) {
            peakLevel = v;
            if (peakLevel >= bgMaxLvl) break;
          }
        }
      }
      continue;
    }
    if (!hasBg || partialBlindRain) rMaxG[az] = bEnd;

    const seaAmp = sAmpArr[az];
    const uRainRow = hasURain ? uniformRainAmp * bFac[az] : 0;
    const sOff = ((Math.imul(az + 19, 0x45d9f3b) ^ tickHash) >>> 20) & mask;
    let lp = 0;

    const preIfSea = maxIf === 0 ? seaEnd : (minIf < seaEnd ? minIf : seaEnd);
    for (let b = 0; b < preIfSea; b++) {
      let sig = seaAmp * sDec[b] * seaCoh[sOff + b];
      if (hasURain) {
        const rv = uRainRow * rNoise[tOff + b];
        if (rv > sig) sig = rv;
      }
      const s0 = sig - stc[b];
      sig = 0.5 * (s0 + Math.abs(s0));
      const d = sig - lp;
      let out = sig * ftcKeep + (d + Math.abs(d)) * ftcMixPosHalf;
      lp += (sig - lp) * ftcAlpha;
      if (hasTherm) out += thermalAmp * therm[tOff + b];
      if (out > noiseRejFloor) {
        const sc = (out - nrSub) * postScale;
        const lvl = sc >= 255 ? 255 : ((sc + 0.5) | 0);
        grid[rowOff + b] = lvl;
        if (lvl > peakLevel) peakLevel = lvl;
      } else if (hasBg) {
        grid[rowOff + b] = 0;
      }
    }
    for (let b = preIfSea; b < seaEnd; b++) {
      const idx = rowOff + b;
      let sig = b < maxIf ? buf[idx] : 0;
      if (sig !== 0) buf[idx] = 0;
      const sv = seaAmp * sDec[b] * seaCoh[sOff + b];
      if (sv > sig) sig = sv;
      if (hasURain) {
        const rv = uRainRow * rNoise[tOff + b];
        if (rv > sig) sig = rv;
      }
      const s0 = sig - stc[b];
      sig = 0.5 * (s0 + Math.abs(s0));
      const d = sig - lp;
      let out = sig * ftcKeep + (d + Math.abs(d)) * ftcMixPosHalf;
      lp += (sig - lp) * ftcAlpha;
      if (hasTherm) out += thermalAmp * therm[tOff + b];
      if (out > noiseRejFloor) {
        const sc = (out - nrSub) * postScale;
        const lvl = sc >= 255 ? 255 : ((sc + 0.5) | 0);
        grid[idx] = lvl;
        if (lvl > peakLevel) peakLevel = lvl;
      } else if (hasBg) {
        grid[idx] = 0;
      }
    }
    for (let b = seaEnd; b < nearEnd; b++) {
      const idx = rowOff + b;
      let sig = (b >= minIf && b < maxIf) ? buf[idx] : 0;
      if (sig !== 0) buf[idx] = 0;
      if (hasURain) {
        const rv = uRainRow * rNoise[tOff + b];
        if (rv > sig) sig = rv;
      }
      const s0 = sig - stc[b];
      sig = 0.5 * (s0 + Math.abs(s0));
      const d = sig - lp;
      let out = sig * ftcKeep + (d + Math.abs(d)) * ftcMixPosHalf;
      lp += (sig - lp) * ftcAlpha;
      if (hasTherm) out += thermalAmp * therm[tOff + b];
      if (out > noiseRejFloor) {
        const sc = (out - nrSub) * postScale;
        const lvl = sc >= 255 ? 255 : ((sc + 0.5) | 0);
        grid[idx] = lvl;
        if (lvl > peakLevel) peakLevel = lvl;
      } else if (hasBg) {
        grid[idx] = 0;
      }
    }
    if (maxIf > nearEnd) {
      let tailStart;
      if (minIf > nearEnd) {
        tailStart = minIf;
        lp = hasURain ? uRainRow * 0.9 : 0;
      } else {
        tailStart = nearEnd;
      }
      for (let b = tailStart; b < maxIf; b++) {
        const idx = rowOff + b;
        let sig = buf[idx];
        if (sig !== 0) buf[idx] = 0;
        if (hasURain) {
          const rv = uRainRow * rNoise[tOff + b];
          if (rv > sig) sig = rv;
        }
        const s0 = sig - stc[b];
        sig = 0.5 * (s0 + Math.abs(s0));
        const d = sig - lp;
        let out = sig * ftcKeep + (d + Math.abs(d)) * ftcMixPosHalf;
        lp += (sig - lp) * ftcAlpha;
        if (hasTherm) out += thermalAmp * therm[tOff + b];
        if (out > noiseRejFloor) {
          const sc = (out - nrSub) * postScale;
          const lvl = sc >= 255 ? 255 : ((sc + 0.5) | 0);
          grid[idx] = lvl;
          if (lvl > peakLevel) peakLevel = lvl;
        } else if (hasBg) {
          grid[idx] = 0;
        }
      }
    }
    if (hasBg && !partialBlindRain && peakLevel < bgMaxLvl) {
      if (maxIf > nearEnd && minIf > nearEnd) {
        for (let b = nearEnd; b < minIf; b++) {
          const v = grid[rowOff + b];
          if (v > peakLevel) {
            peakLevel = v;
            if (peakLevel >= bgMaxLvl) break;
          }
        }
      }
      if (bEnd < rangeBins && peakLevel < bgMaxLvl) {
        for (let b = bEnd; b < rangeBins; b++) {
          const v = grid[rowOff + b];
          if (v > peakLevel) {
            peakLevel = v;
            if (peakLevel >= bgMaxLvl) break;
          }
        }
      }
    }
  }
  return peakLevel;
}

/**
 * Bit-exact 2-row interleaved FTC quantizer for uniform rain without thermal
 * noise, noise-rejection subtraction, or blind-sector attenuation. Interleaving
 * two bearings breaks the sequential `lp` low-pass dependency chain on x86-64.
 */
function quantizeFtcRainOnly2Row(grid, bearingBins, rangeBins, noiseTables, uRain, tickHash) {
  const mask = NOISE_TABLE_SIZE - 1;
  const buf = ifBuf;
  const rMin = rowMinBin;
  const rMax = rowMaxBin;
  const rMaxG = rowMaxGridBin;
  const sAmpArr = rowSeaAmp;
  const sDec = seaDecayLut;
  const stc = stcEffLut;
  const seaCoh = noiseTables.seaCoh;

  const hasBg = qCfg[0] > 0;
  const bgMaxLvl = qCfg[1] | 0;
  let peakLevel = 0;
  const uniformRainAmp = qCfg[3];
  const noiseRejFloor = qCfg[4];
  const postScale = qCfg[6];
  const uRainStcEnd = qCfg[7] | 0;
  const ftcKeep = qCfg[8];
  const ftcAlpha = qCfg[9];
  const ftcMixPosHalf = 0.575 * (1 - ftcKeep);
  const seaEnd = rowSeaEndBin[0];
  const nearEnd = seaEnd > uRainStcEnd ? seaEnd : uRainStcEnd;
  const tailInitLp = uniformRainAmp * 0.9;

  for (let az = 0; az < bearingBins; az += 2) {
    const row0 = az * rangeBins;
    const row1 = row0 + rangeBins;
    const min0 = rMin[az];
    const max0 = rMax[az];
    const min1 = rMin[az + 1];
    const max1 = rMax[az + 1];
    const bEnd0 = max0 > nearEnd ? max0 : nearEnd;
    const bEnd1 = max1 > nearEnd ? max1 : nearEnd;
    const tOff0 = ((Math.imul(az + 97, 0x119de1f3) ^ (tickHash + 13)) >>> 20) & 4088;
    const tOff1 = ((Math.imul(az + 98, 0x119de1f3) ^ (tickHash + 13)) >>> 20) & 4088;
    if (hasBg) {
      grid.set(bgLvlRows[tOff0 >>> 3], row0);
      grid.set(bgLvlRows[tOff1 >>> 3], row1);
      rMaxG[az] = rangeBins;
      rMaxG[az + 1] = rangeBins;
    } else {
      rMaxG[az] = bEnd0;
      rMaxG[az + 1] = bEnd1;
    }

    const seaAmp0 = sAmpArr[az];
    const seaAmp1 = sAmpArr[az + 1];
    const sOff0 = ((Math.imul(az + 19, 0x45d9f3b) ^ tickHash) >>> 20) & mask;
    const sOff1 = ((Math.imul(az + 20, 0x45d9f3b) ^ tickHash) >>> 20) & mask;
    let lp0 = 0;
    let lp1 = 0;

    for (let b = 0; b < seaEnd; b++) {
      const sd = sDec[b];
      const st = stc[b];
      let sig0 = seaAmp0 * sd * seaCoh[sOff0 + b];
      let sig1 = seaAmp1 * sd * seaCoh[sOff1 + b];
      const bi0 = buf[row0 + b];
      const bi1 = buf[row1 + b];
      if (bi0 > sig0) sig0 = bi0;
      if (bi1 > sig1) sig1 = bi1;
      const rv0 = uRain[tOff0 + b];
      const rv1 = uRain[tOff1 + b];
      if (rv0 > sig0) sig0 = rv0;
      if (rv1 > sig1) sig1 = rv1;
      const s00 = sig0 - st;
      sig0 = 0.5 * (s00 + Math.abs(s00));
      const s01 = sig1 - st;
      sig1 = 0.5 * (s01 + Math.abs(s01));
      const d0 = sig0 - lp0;
      const d1 = sig1 - lp1;
      const out0 = sig0 * ftcKeep + (d0 + Math.abs(d0)) * ftcMixPosHalf;
      const out1 = sig1 * ftcKeep + (d1 + Math.abs(d1)) * ftcMixPosHalf;
      lp0 += d0 * ftcAlpha;
      lp1 += d1 * ftcAlpha;
      let lvl0 = 0;
      if (out0 > noiseRejFloor) {
        const sc0 = out0 * postScale;
        lvl0 = sc0 >= 255 ? 255 : ((sc0 + 0.5) | 0);
        if (lvl0 > peakLevel) peakLevel = lvl0;
      }
      let lvl1 = 0;
      if (out1 > noiseRejFloor) {
        const sc1 = out1 * postScale;
        lvl1 = sc1 >= 255 ? 255 : ((sc1 + 0.5) | 0);
        if (lvl1 > peakLevel) peakLevel = lvl1;
      }
      grid[row0 + b] = lvl0;
      grid[row1 + b] = lvl1;
    }

    for (let b = seaEnd; b < nearEnd; b++) {
      const st = stc[b];
      let sig0 = buf[row0 + b];
      let sig1 = buf[row1 + b];
      const rv0 = uRain[tOff0 + b];
      const rv1 = uRain[tOff1 + b];
      if (rv0 > sig0) sig0 = rv0;
      if (rv1 > sig1) sig1 = rv1;
      const s00 = sig0 - st;
      sig0 = 0.5 * (s00 + Math.abs(s00));
      const s01 = sig1 - st;
      sig1 = 0.5 * (s01 + Math.abs(s01));
      const d0 = sig0 - lp0;
      const d1 = sig1 - lp1;
      const out0 = sig0 * ftcKeep + (d0 + Math.abs(d0)) * ftcMixPosHalf;
      const out1 = sig1 * ftcKeep + (d1 + Math.abs(d1)) * ftcMixPosHalf;
      lp0 += d0 * ftcAlpha;
      lp1 += d1 * ftcAlpha;
      let lvl0 = 0;
      if (out0 > noiseRejFloor) {
        const sc0 = out0 * postScale;
        lvl0 = sc0 >= 255 ? 255 : ((sc0 + 0.5) | 0);
        if (lvl0 > peakLevel) peakLevel = lvl0;
      }
      let lvl1 = 0;
      if (out1 > noiseRejFloor) {
        const sc1 = out1 * postScale;
        lvl1 = sc1 >= 255 ? 255 : ((sc1 + 0.5) | 0);
        if (lvl1 > peakLevel) peakLevel = lvl1;
      }
      grid[row0 + b] = lvl0;
      grid[row1 + b] = lvl1;
    }

    if (max0 > nearEnd) {
      let tailStart0;
      if (min0 > nearEnd) {
        tailStart0 = min0;
        lp0 = tailInitLp;
      } else {
        tailStart0 = nearEnd;
      }
      for (let b = tailStart0; b < max0; b++) {
        let sig0 = buf[row0 + b];
        const rv0 = uRain[tOff0 + b];
        if (rv0 > sig0) sig0 = rv0;
        const s00 = sig0 - stc[b];
        sig0 = 0.5 * (s00 + Math.abs(s00));
        const d0 = sig0 - lp0;
        const out0 = sig0 * ftcKeep + (d0 + Math.abs(d0)) * ftcMixPosHalf;
        lp0 += d0 * ftcAlpha;
        let lvl0 = 0;
        if (out0 > noiseRejFloor) {
          const sc0 = out0 * postScale;
          lvl0 = sc0 >= 255 ? 255 : ((sc0 + 0.5) | 0);
          if (lvl0 > peakLevel) peakLevel = lvl0;
        }
        grid[row0 + b] = lvl0;
      }
    }

    if (max1 > nearEnd) {
      let tailStart1;
      if (min1 > nearEnd) {
        tailStart1 = min1;
        lp1 = tailInitLp;
      } else {
        tailStart1 = nearEnd;
      }
      for (let b = tailStart1; b < max1; b++) {
        let sig1 = buf[row1 + b];
        const rv1 = uRain[tOff1 + b];
        if (rv1 > sig1) sig1 = rv1;
        const s01 = sig1 - stc[b];
        sig1 = 0.5 * (s01 + Math.abs(s01));
        const d1 = sig1 - lp1;
        const out1 = sig1 * ftcKeep + (d1 + Math.abs(d1)) * ftcMixPosHalf;
        lp1 += d1 * ftcAlpha;
        let lvl1 = 0;
        if (out1 > noiseRejFloor) {
          const sc1 = out1 * postScale;
          lvl1 = sc1 >= 255 ? 255 : ((sc1 + 0.5) | 0);
          if (lvl1 > peakLevel) peakLevel = lvl1;
        }
        grid[row1 + b] = lvl1;
      }
    }

    if (min0 < max0) buf.fill(0, row0 + min0, row0 + max0);
    if (min1 < max1) buf.fill(0, row1 + min1, row1 + max1);

    if (hasBg && peakLevel < bgMaxLvl) {
      if (bEnd0 === 0) {
        for (let b = 0; b < rangeBins; b++) {
          const v = grid[row0 + b];
          if (v > peakLevel) { peakLevel = v; if (peakLevel >= bgMaxLvl) break; }
        }
      } else {
        if (max0 > nearEnd && min0 > nearEnd) {
          for (let b = nearEnd; b < min0; b++) {
            const v = grid[row0 + b];
            if (v > peakLevel) { peakLevel = v; if (peakLevel >= bgMaxLvl) break; }
          }
        }
        if (bEnd0 < rangeBins && peakLevel < bgMaxLvl) {
          for (let b = bEnd0; b < rangeBins; b++) {
            const v = grid[row0 + b];
            if (v > peakLevel) { peakLevel = v; if (peakLevel >= bgMaxLvl) break; }
          }
        }
      }
      if (peakLevel < bgMaxLvl) {
        if (bEnd1 === 0) {
          for (let b = 0; b < rangeBins; b++) {
            const v = grid[row1 + b];
            if (v > peakLevel) { peakLevel = v; if (peakLevel >= bgMaxLvl) break; }
          }
        } else {
          if (max1 > nearEnd && min1 > nearEnd) {
            for (let b = nearEnd; b < min1; b++) {
              const v = grid[row1 + b];
              if (v > peakLevel) { peakLevel = v; if (peakLevel >= bgMaxLvl) break; }
            }
          }
          if (bEnd1 < rangeBins && peakLevel < bgMaxLvl) {
            for (let b = bEnd1; b < rangeBins; b++) {
              const v = grid[row1 + b];
              if (v > peakLevel) { peakLevel = v; if (peakLevel >= bgMaxLvl) break; }
            }
          }
        }
      }
    }
  }
  return peakLevel;
}

function applyTemporalEavWiperPair(grid, prevGrid, bearingBins, rangeBins, bMask, hasBlanked, eav, wiper) {
  const totalBins = bearingBins * rangeBins;
  const curW = EAV_CUR_WEIGHT_256[eav];
  const histW = 256 - curW;
  const hasWiper = wiper > 0;
  const pBucket = wiper === 2 ? WIPER2_BUCKET : WIPER1_BUCKET;
  const wTable = wiper === 2 ? WIPER2_TABLE : WIPER1_TABLE;
  const canWordSkip =
    (grid.byteOffset & 3) === 0 &&
    (prevGrid.byteOffset & 3) === 0 &&
    (rangeBins & 3) === 0 &&
    totalBins >= 4;
  const g32 = canWordSkip ? new Int32Array(grid.buffer, grid.byteOffset, totalBins >>> 2) : null;
  const p32 = canWordSkip ? new Int32Array(prevGrid.buffer, prevGrid.byteOffset, totalBins >>> 2) : null;
  const rowWords = rangeBins >>> 2;
  let maxOut = 0;

  if (hasWiper) {
    if (canWordSkip && IS_LITTLE_ENDIAN) {
      for (let az = 0; az < bearingBins; az++) {
        const rowOff = az * rangeBins;
        if (hasBlanked && bMask[az] === 1) {
          grid.fill(0, rowOff, rowOff + rangeBins);
          continue;
        }
        const wOff = az * rowWords;
        for (let rw = 0; rw < rowWords; rw++) {
          const w = wOff + rw;
          const gw = g32[w];
          const pw = p32[w];
          if ((gw | pw) === 0) continue;
          const p0 = pw & 255;
          const v0 = wTable[pBucket[p0] | (((gw & 255) * curW + p0 * histW + 128) >> 8)];
          const p1 = (pw >>> 8) & 255;
          const v1 = wTable[pBucket[p1] | ((((gw >>> 8) & 255) * curW + p1 * histW + 128) >> 8)];
          const p2 = (pw >>> 16) & 255;
          const v2 = wTable[pBucket[p2] | ((((gw >>> 16) & 255) * curW + p2 * histW + 128) >> 8)];
          const p3 = pw >>> 24;
          const v3 = wTable[pBucket[p3] | (((gw >>> 24) * curW + p3 * histW + 128) >> 8)];
          g32[w] = v0 | (v1 << 8) | (v2 << 16) | (v3 << 24);
          if (v0 > maxOut) maxOut = v0;
          if (v1 > maxOut) maxOut = v1;
          if (v2 > maxOut) maxOut = v2;
          if (v3 > maxOut) maxOut = v3;
        }
      }
      return maxOut;
    }
    if (canWordSkip) {
      for (let az = 0; az < bearingBins; az++) {
        const rowOff = az * rangeBins;
        if (hasBlanked && bMask[az] === 1) {
          grid.fill(0, rowOff, rowOff + rangeBins);
          continue;
        }
        const wOff = az * rowWords;
        for (let rw = 0; rw < rowWords; rw++) {
          const w = wOff + rw;
          if ((g32[w] | p32[w]) === 0) continue;
          const i = w << 2;
          const p0 = prevGrid[i];
          const v0 = wTable[pBucket[p0] | ((grid[i] * curW + p0 * histW + 128) >> 8)];
          grid[i] = v0;
          if (v0 > maxOut) maxOut = v0;
          const i1 = i + 1;
          const p1 = prevGrid[i1];
          const v1 = wTable[pBucket[p1] | ((grid[i1] * curW + p1 * histW + 128) >> 8)];
          grid[i1] = v1;
          if (v1 > maxOut) maxOut = v1;
          const i2 = i + 2;
          const p2 = prevGrid[i2];
          const v2 = wTable[pBucket[p2] | ((grid[i2] * curW + p2 * histW + 128) >> 8)];
          grid[i2] = v2;
          if (v2 > maxOut) maxOut = v2;
          const i3 = i + 3;
          const p3 = prevGrid[i3];
          const v3 = wTable[pBucket[p3] | ((grid[i3] * curW + p3 * histW + 128) >> 8)];
          grid[i3] = v3;
          if (v3 > maxOut) maxOut = v3;
        }
      }
      return maxOut;
    }
    for (let az = 0; az < bearingBins; az++) {
      const rowOff = az * rangeBins;
      if (hasBlanked && bMask[az] === 1) {
        grid.fill(0, rowOff, rowOff + rangeBins);
        continue;
      }
      const end = rowOff + rangeBins;
      for (let i = rowOff; i < end; i++) {
        const pv = prevGrid[i];
        const v = wTable[pBucket[pv] | ((grid[i] * curW + pv * histW + 128) >> 8)];
        grid[i] = v;
        if (v > maxOut) maxOut = v;
      }
    }
    return maxOut;
  }

  // EAV only (wiper === 0)
  if (canWordSkip) {
    for (let az = 0; az < bearingBins; az++) {
      const rowOff = az * rangeBins;
      if (hasBlanked && bMask[az] === 1) {
        grid.fill(0, rowOff, rowOff + rangeBins);
        continue;
      }
      const wOff = az * rowWords;
      for (let rw = 0; rw < rowWords; rw++) {
        const w = wOff + rw;
        if ((g32[w] | p32[w]) === 0) continue;
        const i = w << 2;
        const v0 = (grid[i] * curW + prevGrid[i] * histW + 128) >> 8;
        grid[i] = v0;
        if (v0 > maxOut) maxOut = v0;
        const i1 = i + 1;
        const v1 = (grid[i1] * curW + prevGrid[i1] * histW + 128) >> 8;
        grid[i1] = v1;
        if (v1 > maxOut) maxOut = v1;
        const i2 = i + 2;
        const v2 = (grid[i2] * curW + prevGrid[i2] * histW + 128) >> 8;
        grid[i2] = v2;
        if (v2 > maxOut) maxOut = v2;
        const i3 = i + 3;
        const v3 = (grid[i3] * curW + prevGrid[i3] * histW + 128) >> 8;
        grid[i3] = v3;
        if (v3 > maxOut) maxOut = v3;
      }
    }
    return maxOut;
  }
  for (let az = 0; az < bearingBins; az++) {
    const rowOff = az * rangeBins;
    if (hasBlanked && bMask[az] === 1) {
      grid.fill(0, rowOff, rowOff + rangeBins);
      continue;
    }
    const end = rowOff + rangeBins;
    for (let i = rowOff; i < end; i++) {
      const v = (grid[i] * curW + prevGrid[i] * histW + 128) >> 8;
      grid[i] = v;
      if (v > maxOut) maxOut = v;
    }
  }
  return maxOut;
}

function applyTemporalEavWiperMulti(grid, prevGrid, eavHistory, bearingBins, rangeBins, bMask, hasBlanked, eav, wiper) {
  const nHist = eavHistory.length;
  const h0 = eavHistory[0];
  if (eav === 0 && prevGrid !== null) {
    return applyTemporalEavWiperPair(grid, prevGrid, bearingBins, rangeBins, bMask, hasBlanked, 0, wiper);
  }
  if (nHist === 1 && (prevGrid === null || prevGrid === h0 || wiper === 0)) {
    return applyTemporalEavWiperPair(grid, h0, bearingBins, rangeBins, bMask, hasBlanked, eav, wiper);
  }

  const totalBins = bearingBins * rangeBins;
  const h1 = nHist > 1 ? eavHistory[1] : null;
  const h2 = nHist > 2 ? eavHistory[2] : null;
  const curW = EAV_CUR_WEIGHT_256[eav];
  const histW = 256 - curW;
  const hasWiper = wiper > 0;
  const hasPrev = prevGrid !== null;
  const pBucket = wiper === 2 ? WIPER2_BUCKET : WIPER1_BUCKET;
  const wTable = wiper === 2 ? WIPER2_TABLE : WIPER1_TABLE;
  const rowWords = rangeBins >>> 2;
  const words = totalBins >>> 2;
  const alignedGrid = (grid.byteOffset & 3) === 0 && (rangeBins & 3) === 0 && words > 0;
  let maxOut = 0;

  if (nHist === 3) {
    const canWordSkip = alignedGrid && (h0.byteOffset & 3) === 0 && (h1.byteOffset & 3) === 0 && (h2.byteOffset & 3) === 0;
    if (hasWiper && hasPrev) {
      if (canWordSkip && IS_LITTLE_ENDIAN && (prevGrid.byteOffset & 3) === 0) {
        const g32 = new Int32Array(grid.buffer, grid.byteOffset, words);
        const h0_32 = new Int32Array(h0.buffer, h0.byteOffset, words);
        const h1_32 = new Int32Array(h1.buffer, h1.byteOffset, words);
        const h2_32 = new Int32Array(h2.buffer, h2.byteOffset, words);
        const prevIsH0 = prevGrid === h0;
        const p32 = prevIsH0 ? h0_32 : new Int32Array(prevGrid.buffer, prevGrid.byteOffset, words);
        const div3Lut = DIV3_HISTW_LUTS[eav];
        for (let az = 0; az < bearingBins; az++) {
          const rowOff = az * rangeBins;
          if (hasBlanked && bMask[az] === 1) {
            grid.fill(0, rowOff, rowOff + rangeBins);
            continue;
          }
          const wOff = az * rowWords;
          for (let rw = 0; rw < rowWords; rw++) {
            const w = wOff + rw;
            const gw = g32[w];
            const h0w = h0_32[w];
            const h1w = h1_32[w];
            const h2w = h2_32[w];
            if ((gw | h0w | h1w | h2w) === 0) continue;
            const pw = prevIsH0 ? h0w : p32[w];
            const v0 = wTable[pBucket[pw & 255] | (((gw & 255) * curW + div3Lut[(h0w & 255) + (h1w & 255) + (h2w & 255)]) >> 8)];
            const v1 = wTable[pBucket[(pw >>> 8) & 255] | ((((gw >>> 8) & 255) * curW + div3Lut[((h0w >>> 8) & 255) + ((h1w >>> 8) & 255) + ((h2w >>> 8) & 255)]) >> 8)];
            const v2 = wTable[pBucket[(pw >>> 16) & 255] | ((((gw >>> 16) & 255) * curW + div3Lut[((h0w >>> 16) & 255) + ((h1w >>> 16) & 255) + ((h2w >>> 16) & 255)]) >> 8)];
            const v3 = wTable[pBucket[pw >>> 24] | (((gw >>> 24) * curW + div3Lut[(h0w >>> 24) + (h1w >>> 24) + (h2w >>> 24)]) >> 8)];
            g32[w] = v0 | (v1 << 8) | (v2 << 16) | (v3 << 24);
            if (v0 > maxOut) maxOut = v0;
            if (v1 > maxOut) maxOut = v1;
            if (v2 > maxOut) maxOut = v2;
            if (v3 > maxOut) maxOut = v3;
          }
        }
        return maxOut;
      }
      if (canWordSkip) {
        const g32 = new Uint32Array(grid.buffer, grid.byteOffset, words);
        const h0_32 = new Uint32Array(h0.buffer, h0.byteOffset, words);
        const h1_32 = new Uint32Array(h1.buffer, h1.byteOffset, words);
        const h2_32 = new Uint32Array(h2.buffer, h2.byteOffset, words);
        for (let az = 0; az < bearingBins; az++) {
          const rowOff = az * rangeBins;
          if (hasBlanked && bMask[az] === 1) {
            grid.fill(0, rowOff, rowOff + rangeBins);
            continue;
          }
          const wOff = az * rowWords;
          for (let rw = 0; rw < rowWords; rw++) {
            const w = wOff + rw;
            if ((g32[w] | h0_32[w] | h1_32[w] | h2_32[w]) === 0) continue;
            const i = w << 2;
            const v0 = wTable[pBucket[prevGrid[i]] | ((grid[i] * curW + (((h0[i] + h1[i] + h2[i] + 1) * 21846) >>> 16) * histW + 128) >> 8)];
            grid[i] = v0; if (v0 > maxOut) maxOut = v0;
            const i1 = i + 1;
            const v1 = wTable[pBucket[prevGrid[i1]] | ((grid[i1] * curW + (((h0[i1] + h1[i1] + h2[i1] + 1) * 21846) >>> 16) * histW + 128) >> 8)];
            grid[i1] = v1; if (v1 > maxOut) maxOut = v1;
            const i2 = i + 2;
            const v2 = wTable[pBucket[prevGrid[i2]] | ((grid[i2] * curW + (((h0[i2] + h1[i2] + h2[i2] + 1) * 21846) >>> 16) * histW + 128) >> 8)];
            grid[i2] = v2; if (v2 > maxOut) maxOut = v2;
            const i3 = i + 3;
            const v3 = wTable[pBucket[prevGrid[i3]] | ((grid[i3] * curW + (((h0[i3] + h1[i3] + h2[i3] + 1) * 21846) >>> 16) * histW + 128) >> 8)];
            grid[i3] = v3; if (v3 > maxOut) maxOut = v3;
          }
        }
        return maxOut;
      }
      for (let az = 0; az < bearingBins; az++) {
        const rowOff = az * rangeBins;
        if (hasBlanked && bMask[az] === 1) {
          grid.fill(0, rowOff, rowOff + rangeBins);
          continue;
        }
        const end = rowOff + rangeBins;
        for (let i = rowOff; i < end; i++) {
          const v = wTable[pBucket[prevGrid[i]] | ((grid[i] * curW + (((h0[i] + h1[i] + h2[i] + 1) * 21846) >>> 16) * histW + 128) >> 8)];
          grid[i] = v;
          if (v > maxOut) maxOut = v;
        }
      }
      return maxOut;
    }
    if (hasWiper) {
      if (canWordSkip) {
        const g32 = new Uint32Array(grid.buffer, grid.byteOffset, words);
        const h0_32 = new Uint32Array(h0.buffer, h0.byteOffset, words);
        const h1_32 = new Uint32Array(h1.buffer, h1.byteOffset, words);
        const h2_32 = new Uint32Array(h2.buffer, h2.byteOffset, words);
        for (let az = 0; az < bearingBins; az++) {
          const rowOff = az * rangeBins;
          if (hasBlanked && bMask[az] === 1) {
            grid.fill(0, rowOff, rowOff + rangeBins);
            continue;
          }
          const wOff = az * rowWords;
          for (let rw = 0; rw < rowWords; rw++) {
            const w = wOff + rw;
            if ((g32[w] | h0_32[w] | h1_32[w] | h2_32[w]) === 0) continue;
            const i = w << 2;
            const a0 = ((h0[i] + h1[i] + h2[i] + 1) * 21846) >>> 16;
            const v0 = wTable[pBucket[a0] | ((grid[i] * curW + a0 * histW + 128) >> 8)];
            grid[i] = v0; if (v0 > maxOut) maxOut = v0;
            const i1 = i + 1;
            const a1 = ((h0[i1] + h1[i1] + h2[i1] + 1) * 21846) >>> 16;
            const v1 = wTable[pBucket[a1] | ((grid[i1] * curW + a1 * histW + 128) >> 8)];
            grid[i1] = v1; if (v1 > maxOut) maxOut = v1;
            const i2 = i + 2;
            const a2 = ((h0[i2] + h1[i2] + h2[i2] + 1) * 21846) >>> 16;
            const v2 = wTable[pBucket[a2] | ((grid[i2] * curW + a2 * histW + 128) >> 8)];
            grid[i2] = v2; if (v2 > maxOut) maxOut = v2;
            const i3 = i + 3;
            const a3 = ((h0[i3] + h1[i3] + h2[i3] + 1) * 21846) >>> 16;
            const v3 = wTable[pBucket[a3] | ((grid[i3] * curW + a3 * histW + 128) >> 8)];
            grid[i3] = v3; if (v3 > maxOut) maxOut = v3;
          }
        }
        return maxOut;
      }
      for (let az = 0; az < bearingBins; az++) {
        const rowOff = az * rangeBins;
        if (hasBlanked && bMask[az] === 1) {
          grid.fill(0, rowOff, rowOff + rangeBins);
          continue;
        }
        const end = rowOff + rangeBins;
        for (let i = rowOff; i < end; i++) {
          const avg = ((h0[i] + h1[i] + h2[i] + 1) * 21846) >>> 16;
          const v = wTable[pBucket[avg] | ((grid[i] * curW + avg * histW + 128) >> 8)];
          grid[i] = v;
          if (v > maxOut) maxOut = v;
        }
      }
      return maxOut;
    }
    // nHist === 3, wiper === 0
    if (canWordSkip) {
      const g32 = new Uint32Array(grid.buffer, grid.byteOffset, words);
      const h0_32 = new Uint32Array(h0.buffer, h0.byteOffset, words);
      const h1_32 = new Uint32Array(h1.buffer, h1.byteOffset, words);
      const h2_32 = new Uint32Array(h2.buffer, h2.byteOffset, words);
      for (let az = 0; az < bearingBins; az++) {
        const rowOff = az * rangeBins;
        if (hasBlanked && bMask[az] === 1) {
          grid.fill(0, rowOff, rowOff + rangeBins);
          continue;
        }
        const wOff = az * rowWords;
        for (let rw = 0; rw < rowWords; rw++) {
          const w = wOff + rw;
          if ((g32[w] | h0_32[w] | h1_32[w] | h2_32[w]) === 0) continue;
          const i = w << 2;
          const v0 = (grid[i] * curW + (((h0[i] + h1[i] + h2[i] + 1) * 21846) >>> 16) * histW + 128) >> 8;
          grid[i] = v0; if (v0 > maxOut) maxOut = v0;
          const i1 = i + 1;
          const v1 = (grid[i1] * curW + (((h0[i1] + h1[i1] + h2[i1] + 1) * 21846) >>> 16) * histW + 128) >> 8;
          grid[i1] = v1; if (v1 > maxOut) maxOut = v1;
          const i2 = i + 2;
          const v2 = (grid[i2] * curW + (((h0[i2] + h1[i2] + h2[i2] + 1) * 21846) >>> 16) * histW + 128) >> 8;
          grid[i2] = v2; if (v2 > maxOut) maxOut = v2;
          const i3 = i + 3;
          const v3 = (grid[i3] * curW + (((h0[i3] + h1[i3] + h2[i3] + 1) * 21846) >>> 16) * histW + 128) >> 8;
          grid[i3] = v3; if (v3 > maxOut) maxOut = v3;
        }
      }
      return maxOut;
    }
    for (let az = 0; az < bearingBins; az++) {
      const rowOff = az * rangeBins;
      if (hasBlanked && bMask[az] === 1) {
        grid.fill(0, rowOff, rowOff + rangeBins);
        continue;
      }
      const end = rowOff + rangeBins;
      for (let i = rowOff; i < end; i++) {
        const v = (grid[i] * curW + (((h0[i] + h1[i] + h2[i] + 1) * 21846) >>> 16) * histW + 128) >> 8;
        grid[i] = v;
        if (v > maxOut) maxOut = v;
      }
    }
    return maxOut;
  }

  if (nHist === 2) {
    const canWordSkip = alignedGrid && (h0.byteOffset & 3) === 0 && (h1.byteOffset & 3) === 0;
    if (canWordSkip) {
      const g32 = new Uint32Array(grid.buffer, grid.byteOffset, words);
      const h0_32 = new Uint32Array(h0.buffer, h0.byteOffset, words);
      const h1_32 = new Uint32Array(h1.buffer, h1.byteOffset, words);
      for (let az = 0; az < bearingBins; az++) {
        const rowOff = az * rangeBins;
        if (hasBlanked && bMask[az] === 1) {
          grid.fill(0, rowOff, rowOff + rangeBins);
          continue;
        }
        const wOff = az * rowWords;
        for (let rw = 0; rw < rowWords; rw++) {
          const w = wOff + rw;
          if ((g32[w] | h0_32[w] | h1_32[w]) === 0) continue;
          const i = w << 2;
          for (let lane = 0; lane < 4; lane++) {
            const idx = i + lane;
            const avg = (h0[idx] + h1[idx] + 1) >>> 1;
            const ev = (grid[idx] * curW + avg * histW + 128) >> 8;
            const v = hasWiper ? wTable[pBucket[hasPrev ? prevGrid[idx] : avg] | ev] : ev;
            grid[idx] = v;
            if (v > maxOut) maxOut = v;
          }
        }
      }
      return maxOut;
    }
    for (let az = 0; az < bearingBins; az++) {
      const rowOff = az * rangeBins;
      if (hasBlanked && bMask[az] === 1) {
        grid.fill(0, rowOff, rowOff + rangeBins);
        continue;
      }
      const end = rowOff + rangeBins;
      for (let i = rowOff; i < end; i++) {
        const avg = (h0[i] + h1[i] + 1) >>> 1;
        const ev = (grid[i] * curW + avg * histW + 128) >> 8;
        const v = hasWiper ? wTable[pBucket[hasPrev ? prevGrid[i] : avg] | ev] : ev;
        grid[i] = v;
        if (v > maxOut) maxOut = v;
      }
    }
    return maxOut;
  }

  // nHist === 1 with distinct prevGrid and wiper > 0
  const canWordSkip = alignedGrid && (h0.byteOffset & 3) === 0;
  if (canWordSkip) {
    const g32 = new Uint32Array(grid.buffer, grid.byteOffset, words);
    const h0_32 = new Uint32Array(h0.buffer, h0.byteOffset, words);
    for (let az = 0; az < bearingBins; az++) {
      const rowOff = az * rangeBins;
      if (hasBlanked && bMask[az] === 1) {
        grid.fill(0, rowOff, rowOff + rangeBins);
        continue;
      }
      const wOff = az * rowWords;
      for (let rw = 0; rw < rowWords; rw++) {
        const w = wOff + rw;
        if ((g32[w] | h0_32[w]) === 0) continue;
        const i = w << 2;
        for (let lane = 0; lane < 4; lane++) {
          const idx = i + lane;
          const ev = (grid[idx] * curW + h0[idx] * histW + 128) >> 8;
          const v = wTable[pBucket[prevGrid[idx]] | ev];
          grid[idx] = v;
          if (v > maxOut) maxOut = v;
        }
      }
    }
    return maxOut;
  }
  for (let az = 0; az < bearingBins; az++) {
    const rowOff = az * rangeBins;
    if (hasBlanked && bMask[az] === 1) {
      grid.fill(0, rowOff, rowOff + rangeBins);
      continue;
    }
    const end = rowOff + rangeBins;
    for (let i = rowOff; i < end; i++) {
      const ev = (grid[i] * curW + h0[i] * histW + 128) >> 8;
      const v = wTable[pBucket[prevGrid[i]] | ev];
      grid[i] = v;
      if (v > maxOut) maxOut = v;
    }
  }
  return maxOut;
}

function applyStatelessEavWiper(grid, scratch, bearingBins, rangeBins, bMask, rMaxGrid, eav, wiper) {
  const totalBins = bearingBins * rangeBins;
  scratch.set(grid.subarray(0, totalBins));
  const hasEav = eav > 0;
  const hasWiper = wiper > 0;
  const isoAtten = eav === 1 ? 184 : eav === 2 ? 123 : eav === 3 ? 72 : 256;
  const blend256 = eav === 1 ? 64 : eav === 2 ? 102 : 133;
  const keep256 = 256 - blend256;
  const wiperThresh = wiper === 2 ? 125 : wiper === 1 ? 75 : 0;
  const wiperScale256 = wiper === 2 ? 56 : 123;
  const wiperMinCut = wiper === 2 ? 16 : 10;
  const wiperNbrMul = wiper === 2 ? 13 : 9;
  const lastRangeBin = rangeBins - 1;
  let maxOut = 0;

  if (hasEav && hasWiper) {
    for (let az = 0; az < bearingBins; az++) {
      const limit = rMaxGrid[az];
      if (limit === 0 || bMask[az] === 1) continue;
      const azPrev = (az === 0 ? bearingBins - 1 : az - 1) * rangeBins;
      const azNext = (az === bearingBins - 1 ? 0 : az + 1) * rangeBins;
      const rowOff = az * rangeBins;
      const innerEnd = limit < lastRangeBin ? limit : lastRangeBin;
      // b = 0
      {
        const cur = scratch[rowOff];
        if (cur !== 0) {
          const left = scratch[azPrev];
          const right = scratch[azNext];
          let out = (left > right ? left : right) * 20 < cur * 7
            ? (cur * isoAtten + 128) >> 8
            : (cur * keep256 + ((left + (cur << 1) + right) >> 2) * blend256 + 128) >> 8;
          if (out > 0 && out < wiperThresh) {
            const bNext = lastRangeBin > 0 ? scratch[rowOff + 1] : 0;
            if ((left + right + bNext) * 5 < out * wiperNbrMul) {
              out = (out * wiperScale256 + 128) >> 8;
              if (out < wiperMinCut) out = 0;
            }
          }
          grid[rowOff] = out;
          if (out > maxOut) maxOut = out;
        }
      }
      // interior b = 1 .. innerEnd - 1 (zero boundary branches)
      for (let b = 1, idx = rowOff + 1, pIdx = azPrev + 1, nIdx = azNext + 1; b < innerEnd; b++, idx++, pIdx++, nIdx++) {
        const cur = scratch[idx];
        if (cur === 0) continue;
        const left = scratch[pIdx];
        const right = scratch[nIdx];
        let out = (left > right ? left : right) * 20 < cur * 7
          ? (cur * isoAtten + 128) >> 8
          : (cur * keep256 + ((left + (cur << 1) + right) >> 2) * blend256 + 128) >> 8;
        if (out > 0 && out < wiperThresh) {
          if ((left + right + scratch[idx - 1] + scratch[idx + 1]) * 5 < out * wiperNbrMul) {
            out = (out * wiperScale256 + 128) >> 8;
            if (out < wiperMinCut) out = 0;
          }
        }
        grid[idx] = out;
        if (out > maxOut) maxOut = out;
      }
      // b = lastRangeBin (if limit === rangeBins && lastRangeBin > 0)
      if (limit > lastRangeBin && lastRangeBin > 0) {
        const idx = rowOff + lastRangeBin;
        const cur = scratch[idx];
        if (cur !== 0) {
          const left = scratch[azPrev + lastRangeBin];
          const right = scratch[azNext + lastRangeBin];
          let out = (left > right ? left : right) * 20 < cur * 7
            ? (cur * isoAtten + 128) >> 8
            : (cur * keep256 + ((left + (cur << 1) + right) >> 2) * blend256 + 128) >> 8;
          if (out > 0 && out < wiperThresh) {
            if ((left + right + scratch[idx - 1]) * 5 < out * wiperNbrMul) {
              out = (out * wiperScale256 + 128) >> 8;
              if (out < wiperMinCut) out = 0;
            }
          }
          grid[idx] = out;
          if (out > maxOut) maxOut = out;
        }
      }
    }
  } else if (hasEav) {
    for (let az = 0; az < bearingBins; az++) {
      const limit = rMaxGrid[az];
      if (limit === 0 || bMask[az] === 1) continue;
      const azPrev = (az === 0 ? bearingBins - 1 : az - 1) * rangeBins;
      const azNext = (az === bearingBins - 1 ? 0 : az + 1) * rangeBins;
      const rowOff = az * rangeBins;
      for (let b = 0, idx = rowOff, pIdx = azPrev, nIdx = azNext; b < limit; b++, idx++, pIdx++, nIdx++) {
        const cur = scratch[idx];
        if (cur === 0) continue;
        const left = scratch[pIdx];
        const right = scratch[nIdx];
        const out = (left > right ? left : right) * 20 < cur * 7
          ? (cur * isoAtten + 128) >> 8
          : (cur * keep256 + ((left + (cur << 1) + right) >> 2) * blend256 + 128) >> 8;
        grid[idx] = out;
        if (out > maxOut) maxOut = out;
      }
    }
  } else {
    for (let az = 0; az < bearingBins; az++) {
      const limit = rMaxGrid[az];
      if (limit === 0 || bMask[az] === 1) continue;
      const azPrev = (az === 0 ? bearingBins - 1 : az - 1) * rangeBins;
      const azNext = (az === bearingBins - 1 ? 0 : az + 1) * rangeBins;
      const rowOff = az * rangeBins;
      for (let b = 0, idx = rowOff, pIdx = azPrev, nIdx = azNext; b < limit; b++, idx++, pIdx++, nIdx++) {
        const cur = scratch[idx];
        if (cur === 0) continue;
        if (cur >= wiperThresh) {
          if (cur > maxOut) maxOut = cur;
          continue;
        }
        const left = scratch[pIdx];
        const right = scratch[nIdx];
        const bPrev = b > 0 ? scratch[idx - 1] : 0;
        const bNext = b < lastRangeBin ? scratch[idx + 1] : 0;
        if ((left + right + bPrev + bNext) * 5 < cur * wiperNbrMul) {
          let out = (cur * wiperScale256 + 128) >> 8;
          if (out < wiperMinCut) out = 0;
          grid[idx] = out;
          if (out > maxOut) maxOut = out;
        } else if (cur > maxOut) {
          maxOut = cur;
        }
      }
    }
  }
  return maxOut;
}

/* ========================================================================== *
 * Sparse IF Buffer Painting Helpers
 * ========================================================================== */

function paintIfMax(az, b, val, rangeBins) {
  const idx = az * rangeBins + b;
  if (val > ifBuf[idx]) {
    ifBuf[idx] = val;
    if (b < rowMinBin[az]) rowMinBin[az] = b;
    if (b + 1 > rowMaxBin[az]) rowMaxBin[az] = b + 1;
  }
}

function splatTargetBlip(
  azCenter,
  rBinCenter,
  peakIf,
  sigmaAzBins,
  sigmaLeadBins,
  sigmaTrailBins,
  bearingBins,
  rangeBins,
  ignoreBlind
) {
  if (peakIf <= 0.004) return;
  const rLeadHalf = Math.min(rangeBins - 1, Math.max(1, Math.ceil(sigmaLeadBins * 3.0)));
  const rTrailHalf = Math.min(rangeBins - 1, Math.max(1, Math.ceil(sigmaTrailBins * 3.2)));
  const bStart = Math.max(0, Math.floor(rBinCenter - rLeadHalf));
  const bEnd = Math.min(rangeBins - 1, Math.ceil(rBinCenter + rTrailHalf));
  if (bStart > bEnd) return;

  const rLen = bEnd - bStart + 1;
  if (rLen > targetWRLut.length) {
    targetWRLut = new Float64Array(rLen + 16);
  }
  const invLead2 = 1 / (2 * sigmaLeadBins * sigmaLeadBins);
  const invTrail2 = 1 / (2 * sigmaTrailBins * sigmaTrailBins);
  for (let i = 0; i < rLen; i++) {
    const db = (bStart + i) - rBinCenter;
    targetWRLut[i] = Math.exp(-db * db * (db < 0 ? invLead2 : invTrail2));
  }

  const azHalf = Math.min(Math.floor(bearingBins * 0.5), Math.max(1, Math.ceil(sigmaAzBins * 3.2)));
  const azBase = Math.round(azCenter);
  const invAz2 = 1 / (2 * sigmaAzBins * sigmaAzBins);
  const buf = ifBuf;
  const rMin = rowMinBin;
  const rMax = rowMaxBin;
  const bMask = blindAzMask;
  const bFac = blindAzFactor;
  const wr = targetWRLut;

  for (let da = -azHalf; da <= azHalf; da++) {
    const az = (((azBase + da) % bearingBins) + bearingBins) % bearingBins;
    if (!ignoreBlind && bMask[az] === 1) continue;
    const bFactor = ignoreBlind ? 1.0 : bFac[az];
    let diffAz = (azBase + da) - azCenter;
    if (diffAz > bearingBins * 0.5) diffAz -= bearingBins;
    else if (diffAz < -bearingBins * 0.5) diffAz += bearingBins;
    const wAz = peakIf * bFactor * Math.exp(-diffAz * diffAz * invAz2);
    if (wAz <= 0.004) continue;
    const rowOff = az * rangeBins;
    let minB = rMin[az];
    let maxB = rMax[az];
    for (let i = 0; i < rLen; i++) {
      const v = wAz * wr[i];
      if (v <= 0.004) continue;
      const b = bStart + i;
      const idx = rowOff + b;
      if (v > buf[idx]) {
        buf[idx] = v;
        if (b < minB) minB = b;
        if (b + 1 > maxB) maxB = b + 1;
      }
    }
    rMin[az] = minB;
    rMax[az] = maxB;
  }
}

/* ========================================================================== *
 * Main Polar Echo Grid Evaluator
 * ========================================================================== */

function resolvePicturePresetForSignal(radarState) {
  const raw = radarState?.picturePreset ?? radarState?.picture ?? null;
  if (typeof raw !== "string" || raw.length === 0) return null;
  const trimmed = raw.trim().toUpperCase();
  if (trimmed === "OFF" || trimmed === "NORMAL") return null;
  if (trimmed === "BUOY") return FAR2127_PICTURE_PRESET_MAP["NEAR BUOY"];
  return getFar2127PicturePreset(trimmed);
}

function buildEmptyResult(bearingBins, rangeBins, rangeNm, tunePeakRatio, t0, clock) {
  const computeMs =
    typeof clock === "function"
      ? (() => {
        const t1 = clock();
        return typeof t0 === "number" && typeof t1 === "number" && Number.isFinite(t1 - t0) && t1 >= t0
          ? t1 - t0
          : 0;
      })()
      : 0;
  const shadowMinRangeByBearing = new Float32Array(bearingBins);
  shadowMinRangeByBearing.fill(Infinity);
  return {
    bearingBins,
    rangeBins,
    rangeNm,
    grid: new Uint8Array(bearingBins * rangeBins),
    visibleContacts: [],
    shadowedTargetIds: [],
    sartActive: false,
    pmArcLevel: 0,
    tunePeakRatio,
    computeMs,
    shadowMinRangeByBearing,
    stats: {
      peakLevel: 0,
      sartModeActive: false,
      sartDotsRendered: 0,
      sartPeakLevel: 0,
      sartEnergy: 0,
      secondTraceCount: 0,
      azimuthFault: false,
      headlineFault: false,
      headlineShiftDeg: 0,
    },
  };
}

export function evaluateFar2127PolarEchoGrid(params = {}) {
  const safeParams = params && typeof params === "object" ? params : {};
  const clock = typeof safeParams.clock === "function" ? safeParams.clock : null;
  const t0 = clock ? clock() : 0;

  const bearingBins = clamp(
    Math.round(finiteOr(safeParams.bearingBins, FAR2127_DEFAULT_BEARING_BINS)),
    16,
    720
  );
  const rangeBins = clamp(
    Math.round(finiteOr(safeParams.rangeBins, FAR2127_DEFAULT_RANGE_BINS)),
    16,
    512
  );

  const worldState = safeParams.worldState && typeof safeParams.worldState === "object" ? safeParams.worldState : null;
  const scenario = safeParams.scenario && typeof safeParams.scenario === "object" ? safeParams.scenario : null;
  const radarState = safeParams.radarState && typeof safeParams.radarState === "object" ? safeParams.radarState : {};
  const fixtures = radarState.fixtures && typeof radarState.fixtures === "object" ? radarState.fixtures : {};

  const rangeNm = Math.max(0.125, finiteOr(radarState.rangeNm, 6));

  const powerMode = typeof radarState.powerMode === "string" ? radarState.powerMode.toLowerCase() : null;
  const txMode = typeof radarState.txMode === "string" ? radarState.txMode.toUpperCase() : null;
  if (
    powerMode === "off" ||
    powerMode === "warmup" ||
    powerMode === "standby" ||
    powerMode === "stby" ||
    txMode === "STBY" ||
    txMode === "OFF" ||
    radarState.transmitting === false
  ) {
    return buildEmptyResult(bearingBins, rangeBins, rangeNm, 0, t0, clock);
  }

  const triggerFault = Boolean(fixtures.triggerFault || radarState.triggerFault);
  const videoFault = Boolean(fixtures.videoFault || radarState.videoFault);
  const azimuthFault = Boolean(fixtures.azimuthFault || radarState.azimuthFault);
  const headlineFault = Boolean(fixtures.headlineFault || radarState.headlineFault);

  const tuneAuto = radarState.tuneAuto !== undefined
    ? parseBoolFlag(radarState.tuneAuto, true)
    : (typeof radarState.tuneMode === "string" ? radarState.tuneMode.toUpperCase() !== "MAN" : true);
  const tuneVal = clamp(finiteOr(radarState.tune, 50), 0, 100);
  const tuneCenter = clamp(finiteOr(radarState.tuneCenter, 50), 0, 100);
  const tunePeakRatio = triggerFault
    ? 0
    : tuneAuto
      ? 0.98
      : round4(Math.exp(-0.5 * Math.pow((tuneVal - tuneCenter) / 22, 2)));

  if (triggerFault) {
    return buildEmptyResult(bearingBins, rangeBins, rangeNm, 0, t0, clock);
  }
  if (videoFault) {
    return buildEmptyResult(bearingBins, rangeBins, rangeNm, tunePeakRatio, t0, clock);
  }

  ensureScratch(bearingBins, rangeBins);
  const totalBins = bearingBins * rangeBins;
  if (ifBufDirty) {
    ifBuf.fill(0);
    ifBufDirty = false;
  }

  const simTick = Number.isInteger(safeParams.simTick)
    ? safeParams.simTick
    : Number.isInteger(worldState?.simTick)
      ? worldState.simTick
      : Number.isInteger(radarState.simTick)
        ? radarState.simTick
        : 0;

  const rawSeed = Number.isInteger(safeParams.seed)
    ? safeParams.seed
    : Number.isInteger(scenario?.seed)
      ? scenario.seed
      : 2127;
  const baseSeed = getBaseSeed(rawSeed);
  const noiseTables = getNoiseTables(baseSeed);
  const trig = getTrigTables(bearingBins);
  const degPerBin = 360 / bearingBins;
  const binsPerDeg = bearingBins / 360;
  const binWidthNm = rangeNm / rangeBins;
  const invBinWidth = rangeBins / rangeNm;

  const own =
    (safeParams.ownship && typeof safeParams.ownship === "object" ? safeParams.ownship : null) ??
    (worldState?.ownship && typeof worldState.ownship === "object" ? worldState.ownship : null) ??
    (scenario?.ownship && typeof scenario.ownship === "object" ? scenario.ownship : null) ??
    { lat: 10.5, lon: 106.75, hdgDeg: 0, cogDeg: 0, sogKn: 0 };
  const ownLat = finiteOr(own.lat, 10.5);
  const ownLon = finiteOr(own.lon, 106.75);
  const ownHdgDeg = normalizeDeg360(finiteOr(own.hdgDeg, finiteOr(own.cogDeg, 0)));

  const radId = String(
    (Object.hasOwn(radarState, "radiator") ? radarState.radiator : undefined) ??
    (Object.hasOwn(radarState, "radiatorType") ? radarState.radiatorType : undefined) ??
    (Object.hasOwn(radarState, "antennaType") ? radarState.antennaType : undefined) ??
    (Object.hasOwn(radarState, "antenna") ? radarState.antenna : undefined) ??
    "XN20AF"
  ).toUpperCase();
  const radSpec = Object.hasOwn(FAR2127_RADIATORS, radId)
    ? FAR2127_RADIATORS[radId]
    : FAR2127_RADIATORS.XN20AF;
  const beamwidthDeg = clamp(finiteOr(radarState.beamwidthDeg, radSpec.horizontalBeamwidthDeg), 0.5, 4.0);
  const antGain = radSpec.antGainFactor;

  const rawPulse = radarState.pulse ?? radarState.pulseLength ?? "AUTO";
  const resolvedPulseId = rawPulse === "AUTO" || !Object.hasOwn(FAR2127_PULSES, rawPulse)
    ? clampFar2127PulseForRange(rangeNm, null)
    : rawPulse;
  const pwSpec = FAR2127_PULSES[resolvedPulseId] ?? FAR2127_PULSES.M2;

  let unambRangeNm;
  if (typeof radarState.prfHz === "number" && Number.isFinite(radarState.prfHz) && radarState.prfHz > 0) {
    unambRangeNm = UNAMBIGUOUS_NUMERATOR / radarState.prfHz;
  } else if (pwSpec.id === "L" && rangeNm >= 96 && Number.isFinite(pwSpec.longRangeUnambiguousNm)) {
    unambRangeNm = pwSpec.longRangeUnambiguousNm;
  } else {
    unambRangeNm = pwSpec.unambiguousNm;
  }

  const picPreset = resolvePicturePresetForSignal(radarState);
  const ir = radarState.ir !== undefined
    ? parseLevel(radarState.ir, 3)
    : (picPreset ? parseLevel(picPreset.ir, 3) : 0);
  const es = radarState.es !== undefined
    ? parseLevel(radarState.es, 3)
    : (picPreset ? parseLevel(picPreset.es, 3) : 0);
  const eav = radarState.eav !== undefined
    ? parseLevel(radarState.eav, 3)
    : (picPreset ? parseLevel(picPreset.eav, 3) : 0);
  const noiseRej = radarState.noiseRej !== undefined
    ? parseBoolFlag(radarState.noiseRej, false)
    : (picPreset ? parseBoolFlag(picPreset.noiseRej, false) : false);
  const wiper = radarState.wiper !== undefined
    ? parseLevel(radarState.wiper, 2)
    : (picPreset ? parseLevel(picPreset.wiper, 2) : 0);
  const secondEchoRej = parseBoolFlag(radarState.secondEchoRej ?? radarState.secondTraceRej, false);
  const sartMode = parseBoolFlag(radarState.sart ?? radarState.sartMode, false);

  const esParams = ES_PARAMS[es];
  const rawGain = clamp(finiteOr(radarState.gain, 55), 0, 100);
  const effGain = clamp(rawGain + (picPreset ? picPreset.gainBias : 0), 0, 100);
  const gainScale = effGain > 0 ? Math.pow(effGain / 55, 1.15) : 0;

  const weather =
    (Object.hasOwn(safeParams, "weather") && safeParams.weather && typeof safeParams.weather === "object"
      ? safeParams.weather
      : null) ??
    (scenario && typeof scenario === "object" && Object.hasOwn(scenario, "weather") && scenario.weather && typeof scenario.weather === "object"
      ? scenario.weather
      : null) ??
    Object.create(null);
  const rawInst =
    Object.hasOwn(radarState, "instructorOverrides") &&
    radarState.instructorOverrides &&
    typeof radarState.instructorOverrides === "object"
      ? radarState.instructorOverrides
      : (Object.hasOwn(radarState, "instructor") &&
        radarState.instructor &&
        typeof radarState.instructor === "object"
        ? radarState.instructor
        : null);
  const instSeaRaw = rawInst && Object.hasOwn(rawInst, "seaState") ? rawInst.seaState : null;
  const instRainRaw = rawInst && Object.hasOwn(rawInst, "rainRate") ? rawInst.rainRate : null;
  const instIntfRaw = rawInst && Object.hasOwn(rawInst, "interference") ? rawInst.interference : null;
  const instSea = typeof instSeaRaw === "number" && Number.isFinite(instSeaRaw) && instSeaRaw >= 0 ? instSeaRaw : null;
  const instRain = typeof instRainRaw === "number" && Number.isFinite(instRainRaw) && instRainRaw >= 0 ? instRainRaw : null;
  const instIntf = typeof instIntfRaw === "number" && Number.isFinite(instIntfRaw) && instIntfRaw >= 0 ? instIntfRaw : null;

  const rsSeaOverride = Object.hasOwn(radarState, "seaStateOverride") ? radarState.seaStateOverride : null;
  const rsRainOverride = Object.hasOwn(radarState, "rainRateOverride") ? radarState.rainRateOverride : null;
  const rsIntfOverride = Object.hasOwn(radarState, "interferenceLevelOverride") ? radarState.interferenceLevelOverride : null;
  const rsIntfLevel = Object.hasOwn(radarState, "interferenceLevel") ? radarState.interferenceLevel : null;
  const weatherSeaState = Object.hasOwn(weather, "seaState") ? weather.seaState : null;
  const weatherRainRate = Object.hasOwn(weather, "rainRate") ? weather.rainRate : null;
  const weatherWindDirDeg = Object.hasOwn(weather, "windDirDeg") ? weather.windDirDeg : null;
  const weatherIntfLevel = Object.hasOwn(weather, "interferenceLevel") ? weather.interferenceLevel : null;
  const weatherIntfSource = Object.hasOwn(weather, "interferenceSource") ? weather.interferenceSource : false;
  const seaState = clamp(finiteOr(rsSeaOverride, finiteOr(instSea, finiteOr(weatherSeaState, 0))), 0, 6);
  const rainRate = clamp(finiteOr(rsRainOverride, finiteOr(instRain, finiteOr(weatherRainRate, 0))), 0, 6);
  const windDirDeg = normalizeDeg360(finiteOr(weatherWindDirDeg, 0));
  const windDirRad = windDirDeg * DEG_TO_RAD;
  const interferenceLevel = clamp(
    finiteOr(
      rsIntfOverride,
      finiteOr(
        rsIntfLevel,
        finiteOr(instIntf, finiteOr(weatherIntfLevel, weatherIntfSource ? 2 : 0))
      )
    ),
    0,
    3
  );

  // Rain squalls
  const rawSqualls = Object.hasOwn(weather, "rainSqualls") && Array.isArray(weather.rainSqualls)
    ? weather.rainSqualls
    : [];
  const activeSqualls = [];
  let maxSquallIntensity = 0;
  for (let i = 0; i < rawSqualls.length; i++) {
    const sq = rawSqualls[i];
    if (!sq || typeof sq !== "object") continue;
    const sLat = finiteOr(sq.lat, NaN);
    const sLon = finiteOr(sq.lon, NaN);
    const radiusNm = finiteOr(sq.radiusNm, 0);
    const intensity = clamp(finiteOr(sq.intensity, 0), 0, 1);
    if (!Number.isFinite(sLat) || !Number.isFinite(sLon) || radiusNm <= 0.05 || intensity <= 0) continue;
    const driftKn = finiteOr(sq.driftKn, 0);
    const driftRad = normalizeDeg360(finiteOr(sq.driftDirDeg, 0)) * DEG_TO_RAD;
    const driftNm = driftKn * (simTick / 3600);
    const meanCos = Math.max(0.1, Math.cos(((ownLat + sLat) * 0.5) * DEG_TO_RAD));
    const cx = wrapLon180(sLon - ownLon) * 60 * meanCos + driftNm * Math.sin(driftRad);
    const cy = (sLat - ownLat) * 60 + driftNm * Math.cos(driftRad);
    if (Math.hypot(cx, cy) - radiusNm > rangeNm + 0.5) continue;
    if (intensity > maxSquallIntensity) maxSquallIntensity = intensity;
    activeSqualls.push({ cx, cy, r: radiusNm, r2: radiusNm * radiusNm, intensity });
  }
  if (rainRate > 0 && activeSqualls.length === 0) {
    const sqR = Math.min(rangeNm * 0.28, 0.8 + rainRate * 0.16);
    const sqDist = Math.min(rangeNm * 0.48, 2.5);
    const inten = clamp(0.22 + rainRate * 0.11, 0, 0.9);
    maxSquallIntensity = inten;
    activeSqualls.push({
      cx: sqDist * Math.sin(windDirRad),
      cy: sqDist * Math.cos(windDirRad),
      r: sqR,
      r2: sqR * sqR,
      intensity: inten,
    });
  }

  const acSeaRaw = clamp(finiteOr(radarState.acSea, 0), 0, 100);
  const acSeaAuto = radarState.acSeaAuto !== undefined
    ? parseBoolFlag(radarState.acSeaAuto, false)
    : (typeof radarState.seaAutoMode === "string" ? radarState.seaAutoMode.toUpperCase() === "AUTO" : false);
  const effAcSea = clamp(
    (acSeaAuto ? seaState * 11 + acSeaRaw * 0.35 : acSeaRaw) + (picPreset ? picPreset.seaAutoBias : 0),
    0,
    100
  );

  const acRainRaw = clamp(finiteOr(radarState.acRain, 0), 0, 100);
  const acRainAuto = radarState.acRainAuto !== undefined
    ? parseBoolFlag(radarState.acRainAuto, false)
    : (typeof radarState.rainAutoMode === "string" ? radarState.rainAutoMode.toUpperCase() === "AUTO" : false);
  const effAcRain = clamp(
    (acRainAuto ? Math.max(rainRate * 13, maxSquallIntensity * 75) + acRainRaw * 0.35 : acRainRaw) + (picPreset ? picPreset.rainAutoBias : 0),
    0,
    100
  );

  const pmActive =
    radarState.pmActive === true ||
    parseBoolFlag(radarState.pm31Mode, false) ||
    ["ON", "MON", "TX", "RX"].includes(String(radarState.pmMode ?? "").toUpperCase());
  const pmDegraded = Boolean(fixtures.pmDegraded || radarState.pmDegraded);
  const pmNominal = 0.95 * (0.25 + 0.75 * tunePeakRatio);
  const pmArcLevel = pmActive ? round4(pmNominal * (pmDegraded ? PM_DEGRADED_LINEAR : 1.0)) : 0;
  const effTxKw = Math.max(0.1, finiteOr(radarState.txPowerKw, 25)) * (pmDegraded ? 0.1 : 1.0);
  const tuneGainFactor = 0.12 + 0.88 * tunePeakRatio;

  // Blind sectors
  let rawBlindSectors = null;
  if (Array.isArray(radarState.blindSectors)) {
    rawBlindSectors = radarState.blindSectors;
  } else if (radarState.blindSector1 || radarState.blindSector2) {
    rawBlindSectors = [radarState.blindSector1 ?? null, radarState.blindSector2 ?? null];
  } else if (Array.isArray(scenario?.blindSectors)) {
    rawBlindSectors = scenario.blindSectors;
  }
  const sec1On = radarState.blindSector1On !== undefined ? parseBoolFlag(radarState.blindSector1On, true) : true;
  const sec2On = radarState.blindSector2On !== undefined ? parseBoolFlag(radarState.blindSector2On, true) : true;
  const blindSectors = normalizeBlindSectors(rawBlindSectors, ownHdgDeg, sec1On, sec2On);

  let blindKey = "";
  for (let i = 0; i < blindSectors.length; i++) {
    blindKey += `${blindSectors[i].startDeg}:${blindSectors[i].spanDeg}:${blindSectors[i].attenuation};`;
  }

  rowMinBin.fill(rangeBins, 0, bearingBins);
  rowMaxBin.fill(0, 0, bearingBins);
  rowMaxGridBin.fill(0, 0, bearingBins);
  firstLandBin.fill(rangeBins, 0, bearingBins);
  landExitBin.fill(0, 0, bearingBins);
  blindAzMask.fill(0, 0, bearingBins);
  blindAzFactor.fill(1.0, 0, bearingBins);

  let hasBlankedBearings = false;
  if (blindSectors.length > 0) {
    for (let az = 0; az < bearingBins; az++) {
      const brg = az * degPerBin;
      for (let s = 0; s < blindSectors.length; s++) {
        const sec = blindSectors[s];
        if (normalizeDeg360(brg - sec.startDeg) <= sec.spanDeg + 1e-9) {
          if (sec.attenuation >= 0.95) {
            blindAzMask[az] = 1;
            blindAzFactor[az] = 0;
            hasBlankedBearings = true;
            break;
          } else {
            blindAzFactor[az] *= (1 - sec.attenuation);
          }
        }
      }
    }
  }

  const seaBaseAmp = seaState > 0 ? Math.min(0.95, 0.11 * seaState + 0.015 * seaState * seaState) : 0;
  updateRadialLuts(rangeBins, rangeNm, effAcSea, seaState, seaBaseAmp);
  ifBufDirty = true;

  // Stage 1: Landmasses
  const rawLandmasses = Array.isArray(safeParams.landmasses)
    ? safeParams.landmasses
    : Array.isArray(scenario?.landmasses)
      ? scenario.landmasses
      : [];
  const shadowMinRangeByBearing = new Float32Array(bearingBins);
  shadowMinRangeByBearing.fill(Infinity);

  let projectedPolys = null;
  if (rawLandmasses.length > 0) {
    const canCache =
      landCache.ref === rawLandmasses &&
      landCache.lat === ownLat &&
      landCache.lon === ownLon &&
      landCache.rangeNm === rangeNm &&
      landCache.bearingBins === bearingBins &&
      landCache.rangeBins === rangeBins &&
      landCache.blindKey === blindKey;

    if (canCache) {
      projectedPolys = landCache.projectedPolys;
      shadowMinRangeByBearing.set(landCache.shadowMin);
      firstLandBin.set(landCache.firstBin);
      landExitBin.set(landCache.exitBin);
      paintLandFromRuns(
        landCache.runs, ifBuf, rowMinBin, rowMaxBin, landDecayLut, noiseTables.rain, rangeBins, baseSeed
      );
    } else {
      projectedPolys = projectLandmasses(ownLat, ownLon, rawLandmasses);
      const runs = paintLandRayCast(
        projectedPolys, bearingBins, rangeBins, rangeNm, invBinWidth,
        trig.sin, trig.cos, blindAzMask, blindAzFactor,
        ifBuf, rowMinBin, rowMaxBin, firstLandBin, landExitBin,
        shadowMinRangeByBearing, landDecayLut, noiseTables.rain, baseSeed
      );
      if (isDeeplyFrozenLandmasses(rawLandmasses)) {
        landCache = {
          ref: rawLandmasses,
          lat: ownLat,
          lon: ownLon,
          rangeNm,
          bearingBins,
          rangeBins,
          blindKey,
          shadowMin: new Float32Array(shadowMinRangeByBearing),
          firstBin: new Uint16Array(firstLandBin.subarray(0, bearingBins)),
          exitBin: new Uint16Array(landExitBin.subarray(0, bearingBins)),
          projectedPolys,
          runs,
        };
      }
    }
  }

  // Stage 2: Localized Rain Squalls
  const tickHash = Math.imul(simTick + 7, 0x9e3779b1) | 0;
  if (activeSqualls.length > 0) {
    paintRainSqualls(
      activeSqualls, bearingBins, rangeBins, rangeNm, invBinWidth,
      trig.sin, trig.cos, blindAzMask, blindAzFactor,
      rangeLut, ifBuf, rowMinBin, rowMaxBin, noiseTables.rain, tickHash
    );
  }

  // Stage 3: Ships, Buoys, Racons, 2nd-Trace & Unprotected SART
  const rawTargets = Array.isArray(worldState?.targets)
    ? worldState.targets
    : Array.isArray(scenario?.traffic)
      ? scenario.traffic
      : [];

  let trafficMeta = null;
  if (Array.isArray(scenario?.traffic) && rawTargets !== scenario.traffic) {
    if (trafficMetaCache.ref === scenario.traffic) {
      trafficMeta = trafficMetaCache.meta;
    } else {
      const built = Object.create(null);
      for (let i = 0; i < scenario.traffic.length; i++) {
        const tr = scenario.traffic[i];
        if (tr && typeof tr === "object" && tr.mmsi !== undefined) {
          built[String(tr.mmsi)] = tr;
        }
      }
      trafficMeta = built;
      if (isDeeplyFrozenTraffic(scenario.traffic)) {
        trafficMetaCache = { ref: scenario.traffic, meta: built };
      }
    }
  }

  const visibleContacts = [];
  const shadowedTargetIds = [];
  const processedSecondTraceMmsi = Object.create(null);
  let secondTraceCount = 0;

  for (let i = 0; i < rawTargets.length; i++) {
    const tgt = rawTargets[i];
    if (!tgt || typeof tgt !== "object") continue;
    const tLat = Number(tgt.lat);
    const tLon = Number(tgt.lon);
    if (!Number.isFinite(tLat) || !Number.isFinite(tLon)) continue;

    const mmsiStr = tgt.mmsi !== undefined && tgt.mmsi !== null ? String(tgt.mmsi) : `idx-${i}`;
    const meta = trafficMeta !== null && Object.hasOwn(trafficMeta, mmsiStr) ? trafficMeta[mmsiStr] : null;
    if (meta?.radarVisible === false || tgt.radarVisible === false) continue;

    const rcsSqm = Number(tgt.rcsSqm ?? meta?.rcsSqm ?? 0);
    if (!Number.isFinite(rcsSqm) || rcsSqm <= 0) continue;

    const meanCos = Math.max(0.1, Math.cos(((ownLat + tLat) * 0.5) * DEG_TO_RAD));
    const dyNm = (tLat - ownLat) * 60;
    const dxNm = wrapLon180(tLon - ownLon) * 60 * meanCos;
    const rNm = Math.sqrt(dxNm * dxNm + dyNm * dyNm);
    if (!Number.isFinite(rNm) || rNm < 1e-6) continue;

    if (rNm > rangeNm && rNm <= unambRangeNm) continue;

    if (rNm > unambRangeNm) {
      processedSecondTraceMmsi[mmsiStr] = true;
      if (!secondEchoRej && rNm <= 2 * unambRangeNm) {
        const rApparent = rNm - unambRangeNm;
        if (rApparent > 0.05 && rApparent <= rangeNm) {
          const brgDeg = normalizeDeg360(Math.atan2(dxNm, dyNm) * RAD_TO_DEG);
          const azCenter = brgDeg * binsPerDeg;
          const azBin = Math.round(azCenter) % bearingBins;
          if (blindAzMask[azBin] !== 1) {
            const ductSnr = (effTxKw / 25) * (antGain * antGain) * pwSpec.gainBoost * Math.max(10, rcsSqm) / Math.pow(Math.max(rNm * 0.25, 1.0), 2.5);
            const shimmer = 0.88 + 0.24 * noise01(baseSeed, i + 701, simTick);
            const peakIf = clamp((Math.log10(1 + ductSnr * 1500) / 5.5) * 0.56 * shimmer * esParams.gainMult, 0.28, 0.74);
            const sigmaAzBins = clamp(beamwidthDeg * 0.65 * esParams.azMult * binsPerDeg, 0.5, 16);
            const sigmaTrail = clamp(Math.max(pwSpec.minBins, 0.65 * pwSpec.pulseNm * invBinWidth) * esParams.rMult, 0.55, 10);
            const rAppBin = rApparent * invBinWidth;
            splatTargetBlip(azCenter, rAppBin, peakIf, sigmaAzBins, 0.35, sigmaTrail, bearingBins, rangeBins, false);
            secondTraceCount++;
            const bIdx = clamp(Math.round(rAppBin), 0, rangeBins - 1);
            const afterStc = Math.max(0, peakIf * blindAzFactor[azBin] - stcEffLut[bIdx]);
            const estLevel = clamp(Math.round(afterStc * tuneGainFactor * gainScale * 255), 0, 255);
            if (estLevel > 0) {
              visibleContacts.push({
                id: `tgt-${mmsiStr}`,
                mmsi: mmsiStr,
                name: String(tgt.name ?? meta?.name ?? "UNKNOWN"),
                rangeNm: round3(rApparent),
                bearingDeg: normalizeDeg360Round3(brgDeg),
                rcsSqm: round3(rcsSqm),
                peakLevel: estLevel,
                secondTrace: true,
              });
            }
          }
        }
      }
      continue;
    }

    const brgDeg = normalizeDeg360(Math.atan2(dxNm, dyNm) * RAD_TO_DEG);
    const azCenter = brgDeg * binsPerDeg;
    const azBin = Math.round(azCenter) % bearingBins;
    if (blindAzMask[azBin] === 1) continue;

    let occluded = false;
    if (projectedPolys && projectedPolys.length > 0) {
      const rad = brgDeg * DEG_TO_RAD;
      occluded = isOccludedPreprojected(Math.sin(rad), Math.cos(rad), rNm, projectedPolys);
    }

    const contactId = `tgt-${mmsiStr}`;
    if (occluded) shadowedTargetIds.push(contactId);

    const snrLin =
      (effTxKw / 25) * (antGain * antGain) * pwSpec.gainBoost * Math.max(0.5, rcsSqm) /
      Math.pow(Math.max(rNm, 0.08), 4);
    let peakIf = clamp((Math.log10(1 + snrLin * 1500) / 5.5) * esParams.gainMult, 0, 1.15);
    if (occluded) peakIf *= 0.1;

    const lengthM = Math.max(3, finiteOr(tgt.lengthM, 30));
    const beamM = Math.max(2, finiteOr(tgt.beamM, 8));
    const aspectRad = normalizeDeg360(finiteOr(tgt.hdgDeg, finiteOr(tgt.cogDeg, 0))) * DEG_TO_RAD - brgDeg * DEG_TO_RAD;
    const absSin = Math.abs(Math.sin(aspectRad));
    const absCos = Math.abs(Math.cos(aspectRad));
    const wPerp = lengthM * absSin + beamM * absCos;
    const dPar = lengthM * absCos + beamM * absSin;
    const thetaShipDeg = ((wPerp / 1852) / Math.max(rNm, 0.03)) * RAD_TO_DEG;

    const sigmaAzBins = clamp(Math.hypot(beamwidthDeg * 0.65, 0.42 * thetaShipDeg) * esParams.azMult, 0.45, 22) * binsPerDeg;
    const sigmaTrailBins = clamp(
      Math.max(pwSpec.minBins, (0.55 * pwSpec.pulseNm + 0.35 * (dPar / 1852)) * invBinWidth) * esParams.rMult,
      0.48,
      12
    );
    const rBinCenter = rNm * invBinWidth;
    splatTargetBlip(azCenter, rBinCenter, peakIf, sigmaAzBins, 0.28, sigmaTrailBins, bearingBins, rangeBins, false);

    if (!occluded) {
      const bIdx = clamp(Math.round(rBinCenter), 0, rangeBins - 1);
      const afterStc = Math.max(0, peakIf * blindAzFactor[azBin] - stcEffLut[bIdx]);
      const estLevel = clamp(Math.round(afterStc * tuneGainFactor * gainScale * 255), 0, 255);
      if (estLevel > 0) {
        visibleContacts.push({
          id: contactId,
          mmsi: mmsiStr,
          name: String(tgt.name ?? meta?.name ?? "UNKNOWN"),
          rangeNm: round3(rNm),
          bearingDeg: normalizeDeg360Round3(brgDeg),
          rcsSqm: round3(rcsSqm),
          peakLevel: estLevel,
          secondTrace: false,
        });
      }
    }
  }

  // Scenario 2nd-Trace Sources (deduplicated against worldState.targets)
  if (!secondEchoRej) {
    const stLists = [scenario?.secondTraceSources, scenario?.secondTraceTargets];
    for (let li = 0; li < stLists.length; li++) {
      const list = stLists[li];
      if (!Array.isArray(list)) continue;
      for (let i = 0; i < list.length; i++) {
        const src = list[i];
        if (!src || typeof src !== "object") continue;
        if (src.trafficMmsi && Object.hasOwn(processedSecondTraceMmsi, String(src.trafficMmsi))) continue;
        let brgDeg;
        let trueRangeNm;
        if (Number.isFinite(src.lat) && Number.isFinite(src.lon)) {
          const meanCos = Math.max(0.1, Math.cos(((ownLat + src.lat) * 0.5) * DEG_TO_RAD));
          const dyNm = (src.lat - ownLat) * 60;
          const dxNm = wrapLon180(src.lon - ownLon) * 60 * meanCos;
          trueRangeNm = Math.hypot(dxNm, dyNm);
          brgDeg = normalizeDeg360(Math.atan2(dxNm, dyNm) * RAD_TO_DEG);
        } else {
          trueRangeNm = finiteOr(src.trueRangeNm, 0);
          brgDeg = normalizeDeg360(finiteOr(src.bearingDeg, 0));
        }
        if (trueRangeNm <= unambRangeNm || trueRangeNm > 2 * unambRangeNm) continue;
        const rApparent = trueRangeNm - unambRangeNm;
        if (rApparent <= 0.05 || rApparent > rangeNm) continue;
        const azCenter = brgDeg * binsPerDeg;
        const azBin = Math.round(azCenter) % bearingBins;
        if (blindAzMask[azBin] === 1) continue;

        const rcs = Math.max(100, finiteOr(src.rcsSqm, 10000));
        const ductSnr = (effTxKw / 25) * (antGain * antGain) * pwSpec.gainBoost * rcs / Math.pow(Math.max(trueRangeNm * 0.25, 1.0), 2.5);
        const shimmer = 0.88 + 0.24 * noise01(baseSeed, i + 911, simTick);
        const peakIf = clamp((Math.log10(1 + ductSnr * 1500) / 5.5) * 0.56 * shimmer * esParams.gainMult, 0.28, 0.74);
        const spanDeg = clamp(finiteOr(src.angularSpanDeg, 2.0), 0.8, 30);
        const radialDepth = clamp(finiteOr(src.radialDepthNm, 0.25), 0.08, 4.0);
        const sigmaAzBins = clamp(Math.max(beamwidthDeg * 0.65, spanDeg * 0.35) * esParams.azMult * binsPerDeg, 0.55, 18);
        const sigmaTrail = clamp(Math.max(pwSpec.minBins, radialDepth * 0.5 * invBinWidth) * esParams.rMult, 0.6, 12);
        splatTargetBlip(azCenter, rApparent * invBinWidth, peakIf, sigmaAzBins, 0.35, sigmaTrail, bearingBins, rangeBins, false);
        secondTraceCount++;
      }
    }
  }

  // Buoys & Racons
  const rawBuoys = Array.isArray(safeParams.buoys)
    ? safeParams.buoys
    : Array.isArray(scenario?.buoys)
      ? scenario.buoys
      : [];
  const raconQueue = [];
  if (Array.isArray(safeParams.racons)) {
    for (let i = 0; i < safeParams.racons.length; i++) raconQueue.push(safeParams.racons[i]);
  } else if (Array.isArray(scenario?.racons)) {
    for (let i = 0; i < scenario.racons.length; i++) raconQueue.push(scenario.racons[i]);
  }

  for (let i = 0; i < rawBuoys.length; i++) {
    const buoy = rawBuoys[i];
    if (!buoy || typeof buoy !== "object") continue;
    const bLat = Number(buoy.lat);
    const bLon = Number(buoy.lon);
    if (!Number.isFinite(bLat) || !Number.isFinite(bLon)) continue;
    const meanCos = Math.max(0.1, Math.cos(((ownLat + bLat) * 0.5) * DEG_TO_RAD));
    const dyNm = (bLat - ownLat) * 60;
    const dxNm = wrapLon180(bLon - ownLon) * 60 * meanCos;
    const rNm = Math.hypot(dxNm, dyNm);
    if (rNm < 1e-6 || rNm > rangeNm) continue;
    const brgDeg = normalizeDeg360(Math.atan2(dxNm, dyNm) * RAD_TO_DEG);
    const azCenter = brgDeg * binsPerDeg;
    const azBin = Math.round(azCenter) % bearingBins;
    if (blindAzMask[azBin] === 1) continue;

    let occluded = false;
    if (projectedPolys && projectedPolys.length > 0) {
      const rad = brgDeg * DEG_TO_RAD;
      occluded = isOccludedPreprojected(Math.sin(rad), Math.cos(rad), rNm, projectedPolys);
    }

    if (occluded) {
      const buoyId = typeof buoy.id === "string" && buoy.id.trim()
        ? buoy.id.trim()
        : (typeof buoy.id === "number" && Number.isFinite(buoy.id) ? String(buoy.id) : `buoy-${i}`);
      shadowedTargetIds.push(buoyId);
    }

    const rcs = Math.max(1, finiteOr(buoy.rcsSqm, 15));
    const snrLin = (effTxKw / 25) * (antGain * antGain) * pwSpec.gainBoost * rcs / Math.pow(Math.max(rNm, 0.08), 4);
    let peakIf = clamp((Math.log10(1 + snrLin * 1500) / 5.5) * esParams.gainMult, 0, 1.0);
    if (occluded) peakIf *= 0.1;

    const sigmaAzBins = clamp(beamwidthDeg * 0.55 * esParams.azMult * binsPerDeg, 0.45, 12);
    const sigmaTrail = clamp(Math.max(pwSpec.minBins * 0.9, pwSpec.pulseNm * 0.6 * invBinWidth) * esParams.rMult, 0.48, 8);
    splatTargetBlip(azCenter, rNm * invBinWidth, peakIf, sigmaAzBins, 0.26, sigmaTrail, bearingBins, rangeBins, false);

    if (buoy.racon) {
      const rSpec = typeof buoy.racon === "string"
        ? { lat: bLat, lon: bLon, morseChar: buoy.racon }
        : { lat: bLat, lon: bLon, ...buoy.racon };
      raconQueue.push(rSpec);
    }
  }

  for (let i = 0; i < raconQueue.length; i++) {
    const rc = raconQueue[i];
    if (!rc || typeof rc !== "object" || rc.active === false) continue;
    const duty = finiteOr(rc.dutyCycleSec, 0);
    const actSec = finiteOr(rc.activeSec, duty);
    if (duty > 0 && actSec > 0 && (((simTick % duty) + duty) % duty) >= actSec) continue;
    const rLat = Number(rc.lat);
    const rLon = Number(rc.lon);
    if (!Number.isFinite(rLat) || !Number.isFinite(rLon)) continue;
    const meanCos = Math.max(0.1, Math.cos(((ownLat + rLat) * 0.5) * DEG_TO_RAD));
    const dyNm = (rLat - ownLat) * 60;
    const dxNm = wrapLon180(rLon - ownLon) * 60 * meanCos;
    const rNm = Math.hypot(dxNm, dyNm);
    if (rNm < 1e-6 || rNm >= rangeNm) continue;
    const brgDeg = normalizeDeg360(Math.atan2(dxNm, dyNm) * RAD_TO_DEG);
    const azBin = Math.round(brgDeg * binsPerDeg) % bearingBins;
    if (blindAzMask[azBin] === 1) continue;
    if (projectedPolys && projectedPolys.length > 0) {
      const rad = brgDeg * DEG_TO_RAD;
      if (isOccludedPreprojected(Math.sin(rad), Math.cos(rad), rNm, projectedPolys)) continue;
    }

    const charKey = String(rc.morseChar ?? rc.code ?? "M").trim().toUpperCase();
    const pattern = typeof rc.morsePattern === "string" && /^[.-]+$/.test(rc.morsePattern)
      ? rc.morsePattern
      : (Object.hasOwn(MORSE_TABLE, charKey) ? MORSE_TABLE[charKey] : "--");

    let unitCount = 0;
    for (let k = 0; k < pattern.length; k++) {
      unitCount += pattern[k] === "-" ? 3 : 1;
      if (k + 1 < pattern.length) unitCount += 1;
    }
    const targetLen = finiteOr(rc.radialLengthNm, 0);
    const minDotNm = Math.max(0.1, 2.0 * binWidthNm);
    const dotNm = targetLen > 0
      ? Math.max(minDotNm, targetLen / Math.max(1, unitCount))
      : Math.max(0.14, 2.2 * binWidthNm);
    const dashNm = 3 * dotNm;
    const raconAmp = 0.88 * blindAzFactor[azBin];

    let cursorR = rNm + 0.08;
    for (let k = 0; k < pattern.length && cursorR < rangeNm; k++) {
      const segLen = pattern[k] === "-" ? dashNm : dotNm;
      const b0 = clamp(Math.floor(cursorR * invBinWidth), 0, rangeBins - 1);
      const b1 = clamp(Math.ceil(Math.min(rangeNm, cursorR + segLen) * invBinWidth), b0 + 1, rangeBins);
      for (let da = -1; da <= 1; da++) {
        const az = (((azBin + da) % bearingBins) + bearingBins) % bearingBins;
        if (blindAzMask[az] === 1) continue;
        const w = da === 0 ? raconAmp : raconAmp * 0.52;
        for (let b = b0; b < b1; b++) paintIfMax(az, b, w, rangeBins);
      }
      cursorR += segLen + dotNm;
    }
  }

  // SART Beacons (supports both sartBeacon and sartBeacons)
  const sartList = [];
  const pushSart = item => {
    if (item && typeof item === "object" && item.active !== false) sartList.push(item);
  };
  if (Array.isArray(safeParams.sartBeacons)) {
    for (let i = 0; i < safeParams.sartBeacons.length; i++) pushSart(safeParams.sartBeacons[i]);
  }
  if (safeParams.sartBeacon) pushSart(safeParams.sartBeacon);
  if (sartList.length === 0) {
    if (Array.isArray(scenario?.sartBeacons)) {
      for (let i = 0; i < scenario.sartBeacons.length; i++) pushSart(scenario.sartBeacons[i]);
    }
    if (scenario?.sartBeacon) pushSart(scenario.sartBeacon);
  }
  if (sartList.length === 0 && Boolean(fixtures.sartBeaconActive || radarState.sartBeaconActive)) {
    sartList.push({
      id: "sart-fixture-synth",
      active: true,
      rangeNm: clamp(rangeNm * 0.32, 1.2, 3.5),
      bearingDeg: normalizeDeg360(ownHdgDeg + 35),
      dotCount: 12,
      dotSpacingNm: 0.64,
    });
  }

  const resolvedSarts = [];
  for (let i = 0; i < sartList.length; i++) {
    const sb = sartList[i];
    let rNm;
    let brgDeg;
    if (Number.isFinite(sb.lat) && Number.isFinite(sb.lon)) {
      const meanCos = Math.max(0.1, Math.cos(((ownLat + sb.lat) * 0.5) * DEG_TO_RAD));
      const dyNm = (sb.lat - ownLat) * 60;
      const dxNm = wrapLon180(sb.lon - ownLon) * 60 * meanCos;
      rNm = Math.hypot(dxNm, dyNm);
      brgDeg = normalizeDeg360(Math.atan2(dxNm, dyNm) * RAD_TO_DEG);
    } else if (Number.isFinite(sb.rangeNm) && Number.isFinite(sb.bearingDeg)) {
      rNm = sb.rangeNm;
      brgDeg = normalizeDeg360(sb.bearingDeg);
    } else {
      continue;
    }
    if (projectedPolys && projectedPolys.length > 0 && rNm > 1e-6) {
      const rad = brgDeg * DEG_TO_RAD;
      if (isOccludedPreprojected(Math.sin(rad), Math.cos(rad), rNm, projectedPolys)) continue;
    }
    resolvedSarts.push({
      rNm,
      brgDeg,
      dotCount: clamp(Math.round(finiteOr(sb.dotCount, 12)), 1, 12),
      dotSpacingNm: clamp(finiteOr(sb.dotSpacingNm, 0.64), 0.1, 2.0),
    });
  }

  let sartDotsRendered = 0;
  let sartPeakLevel = 0;
  let sartEnergy = 0;

  if (!sartMode && resolvedSarts.length > 0) {
    const preAmp = 0.76 * SART_IR_ATTEN[ir] * SART_EAV_ATTEN[eav];
    for (let s = 0; s < resolvedSarts.length; s++) {
      const sb = resolvedSarts[s];
      const azCenter = sb.brgDeg * binsPerDeg;
      const azBin = Math.round(azCenter) % bearingBins;
      if (blindAzMask[azBin] === 1) continue;
      for (let k = 0; k < sb.dotCount; k++) {
        const rk = sb.rNm + k * sb.dotSpacingNm;
        if (rk <= 0 || rk > rangeNm) continue;
        splatTargetBlip(azCenter, rk * invBinWidth, preAmp, 0.65 * binsPerDeg, 0.45, 0.65, bearingBins, rangeBins, false);
      }
    }
  }

  // Stage 4: Sea Clutter Row Amplitudes (tightly bounded by cachedMaxSeaBin)
  if (seaBaseAmp > 0 && cachedMaxSeaBin > 0) {
    const sinT = trig.sin;
    const cosT = trig.cos;
    const windSin = Math.sin(windDirRad);
    const windCos = Math.cos(windDirRad);
    for (let az = 0; az < bearingBins; az++) {
      if (blindAzMask[az] !== 1) {
        rowSeaAmp[az] = seaBaseAmp * (1 + 0.35 * (sinT[az] * windSin + cosT[az] * windCos)) * blindAzFactor[az];
        rowSeaEndBin[az] = cachedMaxSeaBin;
      } else {
        rowSeaAmp[az] = 0;
        rowSeaEndBin[az] = 0;
      }
    }
  } else {
    rowSeaAmp.fill(0, 0, bearingBins);
    rowSeaEndBin.fill(0, 0, bearingBins);
  }

  // Stage 5: Specialized Branchless Quantizer + Pre-Baked Background Row Memcpy
  const rawNoiseAmp = effGain > 60 ? 0.48 * Math.pow((effGain - 60) / 40, 1.55) : 0;
  const rawThermalAmp = noiseRej ? rawNoiseAmp * 0.22 : rawNoiseAmp;
  const thermalAmp = rawThermalAmp > 0.008 ? rawThermalAmp : 0;
  const uniformRainAmp = rainRate > 0 ? Math.min(0.42, 0.055 * rainRate) : 0;

  const ftcActive = effAcRain > 0.5;
  const ftcMix = ftcActive ? (effAcRain / 100) * 0.92 : 0;
  const ftcKeep = 1 - ftcMix;
  const ftcAlpha = 0.22 + (effAcRain / 100) * 0.22;
  const noiseRejFloor = noiseRej ? 0.14 : 0.012;
  const nrSub = noiseRej ? 0.05 : 0;
  const postScale = tuneGainFactor * gainScale * 255;

  const wantBg = (thermalAmp > 0.008 || uniformRainAmp > 0.004) && effGain > 0;
  const bgMaxLvl = wantBg
    ? prepareBackgroundRows(
      rangeBins, baseSeed, noiseTables.thermal, noiseTables.rain,
      thermalAmp, uniformRainAmp, ftcKeep, noiseRejFloor, nrSub, postScale
    )
    : 0;
  const hasBg = wantBg && bgMaxLvl > 0;

  const grid = new Uint8Array(totalBins);
  qCfg[0] = hasBg ? 1 : 0;
  qCfg[1] = hasBg ? bgMaxLvl : 0;
  qCfg[2] = thermalAmp;
  qCfg[3] = uniformRainAmp;
  qCfg[4] = noiseRejFloor;
  qCfg[5] = nrSub;
  qCfg[6] = postScale;
  qCfg[7] = cachedStcEndBin;
  qCfg[8] = ftcKeep;
  qCfg[9] = ftcAlpha;
  let peakLevel = ftcActive
    ? (blindSectors.length === 0 && uniformRainAmp > 0 && thermalAmp === 0 && nrSub === 0 && (bearingBins & 1) === 0
      ? quantizeFtcRainOnly2Row(
        grid, bearingBins, rangeBins, noiseTables,
        getScaledRainTable(baseSeed, noiseTables.rain, uniformRainAmp),
        tickHash
      )
      : quantizeFtcFast(grid, bearingBins, rangeBins, noiseTables, tickHash))
    : quantizeNoFtcFast(grid, bearingBins, rangeBins, noiseTables, tickHash);
  ifBufDirty = false;

  // Stage 6A: Co-Channel Spiral Interference
  if (interferenceLevel > 0 && ir < 3 && effGain > 0) {
    const irKeepProb = ir === 0 ? 1.0 : ir === 1 ? 0.45 : 0.15;
    const irAmpScale = ir === 0 ? 1.0 : ir === 1 ? 0.72 : 0.42;
    const spikeLevel = clamp(
      Math.round((135 + interferenceLevel * 38) * irAmpScale * tuneGainFactor * Math.min(1.2, gainScale)),
      24,
      255
    );
    const armCount = 6;
    const dotsPerArm = Math.round(28 + interferenceLevel * 14);
    const irSeed = (baseSeed ^ 0x5f3759df) | 0;
    const phase = ((((simTick % bearingBins) + bearingBins) % bearingBins) * 37) % bearingBins;

    for (let arm = 0; arm < armCount; arm++) {
      const baseAz = Math.floor((arm * bearingBins) / armCount + phase) % bearingBins;
      for (let d = 0; d < dotsPerArm; d++) {
        if (irKeepProb < 1.0 && noise01(irSeed, arm * 128 + d, simTick + 5) > irKeepProb) continue;
        const frac = (d + 0.35 + 0.3 * noise01(irSeed, d, arm + simTick)) / dotsPerArm;
        const b = clamp(Math.floor(frac * (rangeBins - 4)) + 2, 1, rangeBins - 1);
        const az = (baseAz + Math.round(frac * bearingBins * 0.42)) % bearingBins;
        if (blindAzMask[az] === 1) continue;
        const idx = az * rangeBins + b;
        if (spikeLevel > grid[idx]) {
          grid[idx] = spikeLevel;
          if (b + 1 > rowMaxGridBin[az]) rowMaxGridBin[az] = b + 1;
          if (spikeLevel > peakLevel) peakLevel = spikeLevel;
        }
      }
    }
  }

  // Stage 6B: EAV (1-3) & WIPER (1-2)
  const prevGrid =
    safeParams.prevGrid instanceof Uint8Array && safeParams.prevGrid.length === totalBins
      ? safeParams.prevGrid
      : null;
  const eavHistory = Array.isArray(safeParams.eavHistory)
    ? safeParams.eavHistory.filter(g => g instanceof Uint8Array && g.length === totalBins).slice(0, 3)
    : [];

  if (eav > 0 || wiper > 0) {
    if (eavHistory.length > 0) {
      peakLevel = applyTemporalEavWiperMulti(grid, prevGrid, eavHistory, bearingBins, rangeBins, blindAzMask, hasBlankedBearings, eav, wiper);
    } else if (prevGrid !== null) {
      peakLevel = applyTemporalEavWiperPair(grid, prevGrid, bearingBins, rangeBins, blindAzMask, hasBlankedBearings, eav, wiper);
    } else {
      peakLevel = applyStatelessEavWiper(grid, procScratch, bearingBins, rangeBins, blindAzMask, rowMaxGridBin, eav, wiper);
    }
  }

  // Stage 6C: Protected SART 12-Dot Overlay
  if (sartMode && resolvedSarts.length > 0) {
    const sartCoreLvl = clamp(Math.round(246 * Math.max(0.85, Math.min(1.05, gainScale))), 215, 255);
    const sartShoulderLvl = Math.round(sartCoreLvl * 0.68);
    const sartTrailLvl = Math.round(sartCoreLvl * 0.58);
    for (let s = 0; s < resolvedSarts.length; s++) {
      const sb = resolvedSarts[s];
      const azBin = Math.round(sb.brgDeg * binsPerDeg) % bearingBins;
      if (blindAzMask[azBin] === 1) continue;
      for (let k = 0; k < sb.dotCount; k++) {
        const rk = sb.rNm + k * sb.dotSpacingNm;
        if (rk <= 0 || rk > rangeNm) continue;
        const bCenter = clamp(Math.round(rk * invBinWidth), 0, rangeBins - 1);
        for (let da = -1; da <= 1; da++) {
          const az = (((azBin + da) % bearingBins) + bearingBins) % bearingBins;
          if (blindAzMask[az] === 1) continue;
          const rowOff = az * rangeBins;
          const lvl = da === 0 ? sartCoreLvl : sartShoulderLvl;
          if (lvl > grid[rowOff + bCenter]) grid[rowOff + bCenter] = lvl;
          if (da === 0 && bCenter + 1 < rangeBins && sartTrailLvl > grid[rowOff + bCenter + 1]) {
            grid[rowOff + bCenter + 1] = sartTrailLvl;
          }
        }
        sartDotsRendered++;
        if (sartCoreLvl > sartPeakLevel) sartPeakLevel = sartCoreLvl;
        if (sartCoreLvl > peakLevel) peakLevel = sartCoreLvl;
        sartEnergy += sartCoreLvl;
      }
    }
  } else if (!sartMode && resolvedSarts.length > 0) {
    for (let s = 0; s < resolvedSarts.length; s++) {
      const sb = resolvedSarts[s];
      const azBin = Math.round(sb.brgDeg * binsPerDeg) % bearingBins;
      if (blindAzMask[azBin] === 1) continue;
      const rowOff = azBin * rangeBins;
      for (let k = 0; k < sb.dotCount; k++) {
        const rk = sb.rNm + k * sb.dotSpacingNm;
        if (rk <= 0 || rk > rangeNm) continue;
        const lvl = grid[rowOff + clamp(Math.round(rk * invBinWidth), 0, rangeBins - 1)];
        if (lvl > 0) {
          sartDotsRendered++;
          if (lvl > sartPeakLevel) sartPeakLevel = lvl;
          sartEnergy += lvl;
        }
      }
    }
  }

  // Stage 6D: Built-in PM-31 Calibrated Dual-Arc Pattern
  if (pmActive && pmArcLevel > 0) {
    const pmCenterAz = normalizeDeg360(ownHdgDeg + 180);
    const halfArcDeg = pmDegraded ? 16 : 24;
    const pmPixelLvl = clamp(Math.round(pmArcLevel * 255), 12, 255);
    const outerLvl = Math.max(8, Math.round(pmPixelLvl * 0.88));
    const innerStart = Math.floor(rangeBins * (pmDegraded ? 0.44 : 0.52));
    const innerEnd = Math.min(rangeBins - 1, Math.ceil(rangeBins * (pmDegraded ? 0.49 : 0.58)));
    const outerStart = Math.floor(rangeBins * (pmDegraded ? 0.64 : 0.74));
    const outerEnd = Math.min(rangeBins - 1, Math.ceil(rangeBins * (pmDegraded ? 0.69 : 0.8)));

    const steps = Math.max(1, Math.ceil(halfArcDeg * binsPerDeg));
    const centerBin = Math.round(pmCenterAz * binsPerDeg) % bearingBins;
    for (let da = -steps; da <= steps; da++) {
      const az = (((centerBin + da) % bearingBins) + bearingBins) % bearingBins;
      const rowOff = az * rangeBins;
      for (let b = innerStart; b <= innerEnd; b++) {
        if (pmPixelLvl > grid[rowOff + b]) grid[rowOff + b] = pmPixelLvl;
      }
      for (let b = outerStart; b <= outerEnd; b++) {
        if (outerLvl > grid[rowOff + b]) grid[rowOff + b] = outerLvl;
      }
    }
    if (pmPixelLvl > peakLevel) peakLevel = pmPixelLvl;
  }

  // Stage 6E: Hardware Azimuth / Headline Fault Injection
  let headlineShiftDeg = 0;
  if (azimuthFault) {
    const spoke = new Uint8Array(rangeBins);
    for (let az = 0; az < bearingBins; az++) {
      const rowOff = az * rangeBins;
      for (let b = 0; b < rangeBins; b++) {
        const v = grid[rowOff + b];
        if (v > spoke[b]) spoke[b] = v;
      }
    }
    grid.fill(0);
    for (let b = 0; b < rangeBins; b++) {
      const v = spoke[b];
      if (v > 0) {
        grid[b] = v;
        if (bearingBins > 2) {
          const shoulder = Math.round(v * 0.45);
          grid[rangeBins + b] = shoulder;
          grid[(bearingBins - 1) * rangeBins + b] = shoulder;
        }
      }
    }
    visibleContacts.length = 0;
  } else if (headlineFault) {
    const rawShiftDeg = ((((simTick % 360) + 360) % 360) * 17 + 43) % 360 || 43;
    const rawBins = Math.round(rawShiftDeg * binsPerDeg) % bearingBins;
    const shiftBins = rawBins === 0 ? 1 : rawBins;
    headlineShiftDeg = round3(shiftBins * degPerBin);
    procScratch.set(grid.subarray(0, totalBins));
    for (let az = 0; az < bearingBins; az++) {
      const dstAz = (az + shiftBins) % bearingBins;
      grid.set(procScratch.subarray(az * rangeBins, (az + 1) * rangeBins), dstAz * rangeBins);
    }
  }

  const computeMs = clock
    ? (() => {
      const t1 = clock();
      return typeof t0 === "number" && typeof t1 === "number" && Number.isFinite(t1 - t0) && t1 >= t0
        ? t1 - t0
        : 0;
    })()
    : 0;

  return {
    bearingBins,
    rangeBins,
    rangeNm,
    grid,
    visibleContacts,
    shadowedTargetIds,
    sartActive: Boolean(sartMode || sartDotsRendered > 0),
    pmArcLevel,
    tunePeakRatio,
    computeMs,
    shadowMinRangeByBearing,
    stats: {
      peakLevel,
      sartModeActive: sartMode,
      sartDotsRendered,
      sartPeakLevel,
      sartEnergy,
      secondTraceCount,
      azimuthFault,
      headlineFault,
      headlineShiftDeg,
    },
  };
}

/* ========================================================================== *
 * Pure Deterministic Trail Buffer Helper (REL / TRUE, 12 Durations,
 * NARROW 1-2, OS TRAIL 1-2, Range-Change Reset & Erase)
 * ========================================================================== */

export function stepFar2127Trails(params = {}) {
  const safe = params && typeof params === "object" ? params : {};
  const bearingBins = clamp(
    Math.round(finiteOr(safe.bearingBins, FAR2127_DEFAULT_BEARING_BINS)),
    16,
    720
  );
  const rangeBins = clamp(
    Math.round(finiteOr(safe.rangeBins, FAR2127_DEFAULT_RANGE_BINS)),
    16,
    512
  );
  const totalBins = bearingBins * rangeBins;
  const out = new Uint8Array(totalBins);

  const trailTime = typeof safe.trailTime === "string" ? safe.trailTime : "1m";
  const erase = safe.erase === true;
  if (erase || trailTime === "OFF") {
    return out;
  }

  const durationSec = getFar2127TrailDurationSec(trailTime);
  const isContinuous = trailTime === "CONT" || durationSec === null;
  if (!isContinuous && !(durationSec > 0)) {
    return out;
  }

  const dtSec = Math.max(0, finiteOr(safe.dtSec, 1));
  const simTick = Number.isInteger(safe.simTick) ? safe.simTick : 0;
  const rangeNm = Math.max(0.125, finiteOr(safe.rangeNm, 6));
  const prevRangeNm = safe.prevRangeNm;
  const rangeChanged =
    typeof prevRangeNm === "number" &&
    Number.isFinite(prevRangeNm) &&
    Math.abs(prevRangeNm - rangeNm) > 1e-9;

  let stepDrop = 0;
  if (!isContinuous && dtSec > 0) {
    const exactDrop = (255 * dtSec) / durationSec;
    stepDrop = Math.floor((simTick + 1) * exactDrop) - Math.floor(simTick * exactDrop);
    if (stepDrop < 0) stepDrop = 0;
  }

  const modeRaw = typeof safe.trailMode === "string" ? safe.trailMode.trim().toUpperCase() : "REL";
  const isTrueTrail = modeRaw === "TRUE" || modeRaw === "T";

  const prevOwn = safe.prevOwnship && typeof safe.prevOwnship === "object" ? safe.prevOwnship : null;
  const own = safe.ownship && typeof safe.ownship === "object" ? safe.ownship : null;
  const hasPosPair = Boolean(
    prevOwn &&
    own &&
    Number.isFinite(prevOwn.lat) &&
    Number.isFinite(prevOwn.lon) &&
    Number.isFinite(own.lat) &&
    Number.isFinite(own.lon)
  );
  let dEastNm = 0;
  let dNorthNm = 0;
  let deltaLon = 0;
  if (hasPosPair) {
    const meanCos = Math.max(0.1, Math.cos(((prevOwn.lat + own.lat) * 0.5) * DEG_TO_RAD));
    dNorthNm = (own.lat - prevOwn.lat) * 60;
    deltaLon = wrapLon180(own.lon - prevOwn.lon);
    dEastNm = deltaLon * 60 * meanCos;
  } else if (own && Number.isFinite(own.sogKn) && own.sogKn > 0 && dtSec > 0) {
    const dist = own.sogKn * (dtSec / 3600);
    const cogRad = normalizeDeg360(finiteOr(own.cogDeg, finiteOr(own.hdgDeg, 0))) * DEG_TO_RAD;
    dEastNm = dist * Math.sin(cogRad);
    dNorthNm = dist * Math.cos(cogRad);
  }

  const binWidthNm = rangeNm / rangeBins;
  const invBinWidth = rangeBins / rangeNm;
  const dispNm = Math.hypot(dEastNm, dNorthNm);

  const prevTrail =
    !rangeChanged &&
    safe.prevTrail instanceof Uint8Array &&
    safe.prevTrail.length === totalBins
      ? safe.prevTrail
      : null;

  if (prevTrail) {
    if (!isTrueTrail || dispNm <= 1e-9) {
      if (stepDrop === 0) {
        out.set(prevTrail);
      } else {
        const words = totalBins >>> 2;
        if ((prevTrail.byteOffset & 3) === 0 && words > 0) {
          const p32 = new Uint32Array(prevTrail.buffer, prevTrail.byteOffset, words);
          for (let w = 0; w < words; w++) {
            if (p32[w] === 0) continue;
            const i = w << 2;
            const v0 = prevTrail[i]; if (v0 > stepDrop) out[i] = v0 - stepDrop;
            const v1 = prevTrail[i + 1]; if (v1 > stepDrop) out[i + 1] = v1 - stepDrop;
            const v2 = prevTrail[i + 2]; if (v2 > stepDrop) out[i + 2] = v2 - stepDrop;
            const v3 = prevTrail[i + 3]; if (v3 > stepDrop) out[i + 3] = v3 - stepDrop;
          }
          for (let i = words << 2; i < totalBins; i++) {
            const v = prevTrail[i];
            if (v > stepDrop) out[i] = v - stepDrop;
          }
        } else {
          for (let i = 0; i < totalBins; i++) {
            const v = prevTrail[i];
            if (v > stepDrop) out[i] = v - stepDrop;
          }
        }
      }
    } else {
      const TWO_PI = 2 * Math.PI;
      const trig = getTrigTables(bearingBins);
      const sinT = trig.sin;
      const cosT = trig.cos;
      const binsPerRad = bearingBins / TWO_PI;
      const halfBearingBins = bearingBins * 0.5;
      let stepPhase = 0;
      if (Number.isInteger(safe.simTick)) {
        stepPhase = simTick;
      } else if (hasPosPair) {
        const cosRef = Math.max(0.1, Math.cos(Math.round(own.lat) * DEG_TO_RAD));
        const invDisp = 1 / dispNm;
        const alongNm = (own.lon * 60 * cosRef) * (dEastNm * invDisp) + (own.lat * 60) * (dNorthNm * invDisp);
        stepPhase = Math.round(alongNm / Math.max(dispNm, 1e-4));
      }
      let phiR = (((stepPhase * 0.6180339887498949 + 0.5) % 1) + 1) % 1;
      if (phiR === 0) phiR = 0.5;
      let phiAz = (((stepPhase * 0.7548776662466927 + 0.5) % 1) + 1) % 1;
      if (phiAz === 0) phiAz = 0.5;

      const canWordSkip = (prevTrail.byteOffset & 3) === 0 && (rangeBins & 3) === 0;
      const p32 = canWordSkip ? new Uint32Array(prevTrail.buffer, prevTrail.byteOffset, totalBins >>> 2) : null;
      const rowWords = rangeBins >>> 2;

      for (let az = 0; az < bearingBins; az++) {
        const rowOff = az * rangeBins;
        const sAz = sinT[az];
        const cAz = cosT[az];
        if (canWordSkip) {
          const rowWOff = az * rowWords;
          for (let rw = 0; rw < rowWords; rw++) {
            if (p32[rowWOff + rw] === 0) continue;
            const bBase = rw << 2;
            for (let lane = 0; lane < 4; lane++) {
              const b = bBase + lane;
              const v = prevTrail[rowOff + b];
              if (v <= stepDrop) continue;
              const nextV = v - stepDrop;
              const r = (b + 0.5) * binWidthNm;
              const xNew = r * sAz - dEastNm;
              const yNew = r * cAz - dNorthNm;
              const rNew = Math.sqrt(xNew * xNew + yNew * yNew);
              if (!(rNew < rangeNm)) continue;
              let deltaB = (rNew - r) * invBinWidth;
              if (Math.abs(deltaB) < 1e-12) deltaB = 0;
              let radNew = Math.atan2(xNew, yNew);
              if (radNew < 0) radNew += TWO_PI;
              let deltaAz = radNew * binsPerRad - az;
              if (deltaAz > halfBearingBins) deltaAz -= bearingBins;
              else if (deltaAz < -halfBearingBins) deltaAz += bearingBins;
              if (Math.abs(deltaAz) < 1e-12) deltaAz = 0;
              const bNew = Math.floor(b + phiR + deltaB);
              if (bNew < 0 || bNew >= rangeBins) continue;
              let azNew = Math.floor(az + phiAz + deltaAz);
              if (azNew < 0) azNew += bearingBins;
              else if (azNew >= bearingBins) azNew -= bearingBins;
              const dstIdx = azNew * rangeBins + bNew;
              if (nextV > out[dstIdx]) out[dstIdx] = nextV;
            }
          }
        } else {
          for (let b = 0; b < rangeBins; b++) {
            const v = prevTrail[rowOff + b];
            if (v <= stepDrop) continue;
            const nextV = v - stepDrop;
            const r = (b + 0.5) * binWidthNm;
            const xNew = r * sAz - dEastNm;
            const yNew = r * cAz - dNorthNm;
            const rNew = Math.sqrt(xNew * xNew + yNew * yNew);
            if (!(rNew < rangeNm)) continue;
            let deltaB = (rNew - r) * invBinWidth;
            if (Math.abs(deltaB) < 1e-12) deltaB = 0;
            let radNew = Math.atan2(xNew, yNew);
            if (radNew < 0) radNew += TWO_PI;
            let deltaAz = radNew * binsPerRad - az;
            if (deltaAz > halfBearingBins) deltaAz -= bearingBins;
            else if (deltaAz < -halfBearingBins) deltaAz += bearingBins;
            if (Math.abs(deltaAz) < 1e-12) deltaAz = 0;
            const bNew = Math.floor(b + phiR + deltaB);
            if (bNew < 0 || bNew >= rangeBins) continue;
            let azNew = Math.floor(az + phiAz + deltaAz);
            if (azNew < 0) azNew += bearingBins;
            else if (azNew >= bearingBins) azNew -= bearingBins;
            const dstIdx = azNew * rangeBins + bNew;
            if (nextV > out[dstIdx]) out[dstIdx] = nextV;
          }
        }
      }
    }
  }

  const currentGrid =
    safe.currentGrid instanceof Uint8Array && safe.currentGrid.length === totalBins
      ? safe.currentGrid
      : null;
  const threshold = clamp(Math.round(finiteOr(safe.threshold, 42)), 1, 250);
  const narrow = parseLevel(safe.narrow, 2);

  if (currentGrid) {
    const effThresh = narrow === 2 ? Math.min(250, threshold + 110) : narrow === 1 ? Math.min(250, threshold + 60) : threshold;
    if (narrow < 2) {
      const words = totalBins >>> 2;
      if ((currentGrid.byteOffset & 3) === 0 && words > 0) {
        const c32 = new Uint32Array(currentGrid.buffer, currentGrid.byteOffset, words);
        for (let w = 0; w < words; w++) {
          if (c32[w] === 0) continue;
          const i = w << 2;
          const c0 = currentGrid[i]; if (c0 >= effThresh && c0 > out[i]) out[i] = c0;
          const c1 = currentGrid[i + 1]; if (c1 >= effThresh && c1 > out[i + 1]) out[i + 1] = c1;
          const c2 = currentGrid[i + 2]; if (c2 >= effThresh && c2 > out[i + 2]) out[i + 2] = c2;
          const c3 = currentGrid[i + 3]; if (c3 >= effThresh && c3 > out[i + 3]) out[i + 3] = c3;
        }
        for (let i = words << 2; i < totalBins; i++) {
          const cur = currentGrid[i];
          if (cur >= effThresh && cur > out[i]) out[i] = cur;
        }
      } else {
        for (let i = 0; i < totalBins; i++) {
          const cur = currentGrid[i];
          if (cur >= effThresh && cur > out[i]) out[i] = cur;
        }
      }
    } else {
      for (let az = 0; az < bearingBins; az++) {
        const rowOff = az * rangeBins;
        const prevOff = (az === 0 ? bearingBins - 1 : az - 1) * rangeBins;
        const nextOff = (az === bearingBins - 1 ? 0 : az + 1) * rangeBins;
        for (let b = 0; b < rangeBins; b++) {
          const cur = currentGrid[rowOff + b];
          if (cur < effThresh) continue;
          if (cur + 12 >= currentGrid[prevOff + b] && cur + 12 >= currentGrid[nextOff + b]) {
            if (cur > out[rowOff + b]) out[rowOff + b] = cur;
          }
        }
      }
    }
  }

  const osTrail = parseLevel(safe.osTrail, 2);
  if (osTrail >= 1 && own) {
    const osLevel = osTrail === 2 ? 220 : 165;
    const binsPerDeg = bearingBins / 360;
    let wakeAzBin;
    let wakeRBin;
    if (dispNm > 1e-6) {
      const wakeBrg = normalizeDeg360(Math.atan2(-dEastNm, -dNorthNm) * RAD_TO_DEG);
      wakeAzBin = Math.round(wakeBrg * binsPerDeg) % bearingBins;
      wakeRBin = clamp(Math.max(1, Math.round(dispNm * invBinWidth)), 0, rangeBins - 1);
    } else {
      const sternBrg = normalizeDeg360(finiteOr(own.cogDeg, finiteOr(own.hdgDeg, 0)) + 180);
      wakeAzBin = Math.round(sternBrg * binsPerDeg) % bearingBins;
      wakeRBin = Math.min(1, rangeBins - 1);
    }
    const idx0 = wakeAzBin * rangeBins + wakeRBin;
    if (osLevel > out[idx0]) out[idx0] = osLevel;
    if (osTrail === 2 && wakeRBin + 1 < rangeBins) {
      const idx1 = wakeAzBin * rangeBins + (wakeRBin + 1);
      const lvl2 = Math.round(osLevel * 0.85);
      if (lvl2 > out[idx1]) out[idx1] = lvl2;
    }
  }

  return out;
}
