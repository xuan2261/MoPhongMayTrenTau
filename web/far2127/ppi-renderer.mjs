/**
 * FURUNO FAR-2127 Marine Radar (MU-201CR 20.1" SXGA 1280x1024)
 * Dual-Buffer 60 FPS Canvas 2D PPI & Interactive Box Renderer.
 *
 * Zero-dependency browser ESM module with strict Node 22 import safety
 * (no top-level DOM/canvas access, zero wall-clock timers, zero random entropy).
 * PUBLIC REFERENCE / NOT HARDWARE VALIDATED / TRAINING ONLY.
 */
import {
  FAR2127_SCREEN_GEOMETRY,
  FAR2127_SCREEN_BOXES,
  FAR2127_SCREEN_BOX_MAP,
  FAR2127_COLOR_PALETTES,
  FAR2127_ECHO_COLOR_LUTS,
  FAR2127_MAIN_MENU_TREE,
  hitTestFar2127Screen,
  getFar2127RangeEntry,
  formatFar2127Range,
  resolveFar2127EchoColor,
} from "../../src/devices/far2127/spec.mjs";
import {
  FAR2127_DEFAULT_BEARING_BINS,
  FAR2127_DEFAULT_RANGE_BINS,
  evaluateFar2127PolarEchoGrid,
  stepFar2127Trails,
} from "../../src/devices/far2127/radar-signal.mjs";
import { sortFar2127TargetList } from "../../src/devices/far2127/arpa-ais.mjs";
import { buildFar2127RadarSignalState } from "../../src/devices/far2127/model.mjs";
import { applyFar2127StressFixture } from "../../src/devices/far2127/scenarios.mjs";
import {
  resolveFar2127Lang,
  hasFar2127Key,
  tFar2127,
  localizeFar2127Box,
  localizeFar2127GuidanceAction,
  localizeFar2127MenuGroup,
  localizeFar2127MenuItem,
  localizeFar2127Choice,
  localizeFar2127PowerMode,
  localizeFar2127Alarm,
} from "../../src/devices/far2127/i18n.mjs";

/* ========================================================================== *
 * 1. Constants, Layout Geometry & Pure Math Helpers
 * ========================================================================== */

export const SXGA_WIDTH = FAR2127_SCREEN_GEOMETRY.width;
export const SXGA_HEIGHT = FAR2127_SCREEN_GEOMETRY.height;

const PPI_CENTER_X = FAR2127_SCREEN_GEOMETRY.ppiCenterX;
const PPI_CENTER_Y = FAR2127_SCREEN_GEOMETRY.ppiCenterY;
const PPI_RADIUS = FAR2127_SCREEN_GEOMETRY.ppiRadius;
const PPI_DIAMETER = PPI_RADIUS * 2;
const PPI_LEFT = PPI_CENTER_X - PPI_RADIUS;
const PPI_TOP = PPI_CENTER_Y - PPI_RADIUS;

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const TAU = Math.PI * 2;
const LUT_OUTSIDE_DISK = -1;
const LUT_OUT_OF_RANGE = -2;

const LAYOUT_GEOMETRY = Object.freeze({
  width: SXGA_WIDTH,
  height: SXGA_HEIGHT,
  ppiCenterX: PPI_CENTER_X,
  ppiCenterY: PPI_CENTER_Y,
  ppiRadius: PPI_RADIUS,
  ppiDiameter: PPI_DIAMETER,
  ppiLeft: PPI_LEFT,
  ppiTop: PPI_TOP,
  geometry: FAR2127_SCREEN_GEOMETRY,
  boxes: FAR2127_SCREEN_BOXES,
  boxMap: FAR2127_SCREEN_BOX_MAP,
});

const WATCH_MIN_LABELS = Object.freeze({
  0: "OFF",
  6: "6m",
  10: "10m",
  12: "12m",
  15: "15m",
  20: "20m",
});

const ECHO_LEVEL_BY_BYTE = (() => {
  const lut = new Uint8Array(256);
  for (let v = 1; v < 256; v++) {
    const idx = Math.ceil((v / 255) * 15);
    lut[v] = idx < 1 ? 1 : (idx > 15 ? 15 : idx);
  }
  return lut;
})();

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;

function packRgba32(r, g, b, a) {
  return IS_LITTLE_ENDIAN
    ? (((a & 255) << 24) | ((b & 255) << 16) | ((g & 255) << 8) | (r & 255)) >>> 0
    : (((r & 255) << 24) | ((g & 255) << 16) | ((b & 255) << 8) | (a & 255)) >>> 0;
}

const FONT_SANS = "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif";
const FONT_MONO = "ui-monospace, 'Cascadia Mono', 'SFMono-Regular', Consolas, 'Liberation Mono', monospace";

export function getFar2127LayoutGeometry() {
  return LAYOUT_GEOMETRY;
}

function finiteOr(v, fallback) {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function clamp(v, lo, hi) {
  const n = finiteOr(v, lo);
  if (n < lo) return lo;
  if (n > hi) return hi;
  return n;
}

function normalizeDeg360(deg) {
  const n = finiteOr(deg, 0);
  const mod = n % 360;
  const res = mod < 0 ? mod + 360 : mod;
  return res >= 360 ? 0 : (Object.is(res, -0) ? 0 : res);
}

function normalizeSignedDeg180(deg) {
  const n = normalizeDeg360(deg);
  return n > 180 ? n - 360 : n;
}

function wrapLon180(lon) {
  const n = finiteOr(lon, 0);
  if (n >= -180 && n <= 180) return n;
  return ((((n + 180) % 360) + 360) % 360) - 180;
}

function ownProp(obj, key) {
  if (!obj || typeof obj !== "object") return undefined;
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function ownObj(obj, key) {
  const v = ownProp(obj, key);
  return v && typeof v === "object" ? v : null;
}

function ownStr(obj, key, fallback = "") {
  const v = ownProp(obj, key);
  return typeof v === "string" && v !== "NaN" && v !== "undefined" ? v : fallback;
}

function safePrimitiveText(v, fallback = "") {
  if (typeof v === "string") return (v === "NaN" || v === "undefined") ? fallback : v;
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : fallback;
  if (typeof v === "boolean") return v ? "true" : "false";
  return fallback;
}

function computeMaxPpiRaySpan(proj) {
  const ox = finiteOr(proj.sweepOriginX, proj.ppiCenterX);
  const oy = finiteOr(proj.sweepOriginY, proj.ppiCenterY);
  return Math.hypot(ox - proj.ppiCenterX, oy - proj.ppiCenterY) + proj.ppiRadius + 32;
}

function mapRadarFracToScreen(rxFrac, ryFrac, proj) {
  const rx = clamp(finiteOr(rxFrac, 0), -1e6, 1e6);
  const ry = clamp(finiteOr(ryFrac, 0), -1e6, 1e6);
  const sx = proj.zoomActive
    ? (rx - proj.zoomXFrac) * proj.zoomFactor
    : (rx + proj.originXFrac);
  const sy = proj.zoomActive
    ? (ry - proj.zoomYFrac) * proj.zoomFactor
    : (ry + proj.originYFrac);
  return {
    xPx: proj.ppiCenterX + sx * proj.ppiRadius,
    yPx: proj.ppiCenterY + sy * proj.ppiRadius,
  };
}

function resolvePalette(paletteOrId) {
  if (
    paletteOrId &&
    typeof paletteOrId === "object" &&
    Array.isArray(ownProp(paletteOrId, "ppiFillRgb")) &&
    typeof ownProp(paletteOrId, "background") === "string"
  ) {
    return paletteOrId;
  }
  if (typeof paletteOrId === "string" && Object.hasOwn(FAR2127_COLOR_PALETTES, paletteOrId)) {
    return FAR2127_COLOR_PALETTES[paletteOrId];
  }
  return FAR2127_COLOR_PALETTES["DAY-GRY"];
}

function resolveEchoLut(echoColorId) {
  if (typeof echoColorId === "string" && Object.hasOwn(FAR2127_ECHO_COLOR_LUTS, echoColorId)) {
    return FAR2127_ECHO_COLOR_LUTS[echoColorId];
  }
  return FAR2127_ECHO_COLOR_LUTS.YELLOW;
}

function rgbaStr(rgb, alpha) {
  const r = Array.isArray(rgb) ? clamp(Math.round(rgb[0]), 0, 255) : 0;
  const g = Array.isArray(rgb) ? clamp(Math.round(rgb[1]), 0, 255) : 0;
  const b = Array.isArray(rgb) ? clamp(Math.round(rgb[2]), 0, 255) : 0;
  const a = clamp(alpha, 0, 1);
  return `rgba(${r},${g},${b},${a.toFixed(3)})`;
}

function safeSetLineDash(ctx, pattern) {
  if (typeof ctx.setLineDash === "function") {
    ctx.setLineDash(pattern);
  }
}

function safeMeasureWidth(ctx, text) {
  const str = safePrimitiveText(text, "");
  if (typeof ctx.measureText === "function") {
    const m = ctx.measureText(str);
    let w;
    if (m && typeof m === "object") {
      let cur = m;
      while (cur && cur !== Object.prototype) {
        if (Object.hasOwn(cur, "width")) {
          w = m.width;
          break;
        }
        cur = Object.getPrototypeOf(cur);
      }
    }
    if (typeof w === "number" && Number.isFinite(w)) {
      return w;
    }
  }
  return str.length * 6.5;
}

function truncateText(ctx, text, maxWidth) {
  const str = safePrimitiveText(text, "");
  if (!(maxWidth > 6) || str.length === 0) return "";
  if (safeMeasureWidth(ctx, str) <= maxWidth) return str;
  let end = str.length - 1;
  while (end > 1 && safeMeasureWidth(ctx, str.slice(0, end) + "..") > maxWidth) {
    end -= 1;
  }
  return end <= 1 ? str.slice(0, 1) : str.slice(0, end) + "..";
}

function pad2(n) {
  const v = Math.max(0, Math.floor(finiteOr(n, 0)));
  return v < 10 ? `0${v}` : String(v);
}

function pad3(n) {
  const v = Math.max(0, Math.floor(finiteOr(n, 0)));
  if (v < 10) return `00${v}`;
  if (v < 100) return `0${v}`;
  return String(v);
}

function formatDeg1(deg) {
  if (!Number.isFinite(deg)) return "---.-";
  const norm = normalizeDeg360(deg);
  const rounded = Math.round(norm * 10) / 10;
  const d = rounded >= 360 ? 0 : rounded;
  const whole = Math.floor(d);
  const frac = Math.round((d - whole) * 10);
  return `${pad3(whole)}.${frac}`;
}

function formatDeg0(deg) {
  if (!Number.isFinite(deg)) return "---";
  const rounded = Math.round(normalizeDeg360(deg)) % 360;
  return pad3(rounded);
}

function formatSignedDeg1(deg) {
  if (!Number.isFinite(deg)) return "---.-";
  const s = normalizeSignedDeg180(deg);
  const rounded = Math.round(Math.abs(s) * 10) / 10;
  const whole = Math.floor(rounded);
  const frac = Math.round((rounded - whole) * 10);
  const prefix = rounded < 0.05 ? " " : (s < 0 ? "P" : "S");
  return `${prefix}${pad3(whole)}.${frac}`;
}

function formatLatLonCoord(deg, isLat) {
  if (!Number.isFinite(deg)) {
    return isLat ? "--°--.---'-" : "---°--.---'-";
  }
  const hemi = isLat ? (deg >= 0 ? "N" : "S") : (deg >= 0 ? "E" : "W");
  const abs = Math.abs(deg);
  let d = Math.floor(abs);
  let totalMilliMin = Math.round((abs - d) * 60 * 1000);
  if (totalMilliMin >= 60000) {
    d += 1;
    totalMilliMin -= 60000;
  }
  const dStr = isLat ? pad2(d) : pad3(d);
  const mWhole = Math.floor(totalMilliMin / 1000);
  const mFrac = totalMilliMin % 1000;
  const mStr = `${pad2(mWhole)}.${pad3(mFrac)}`;
  return `${dStr}°${mStr}'${hemi}`;
}

function formatMmSs(sec) {
  const s = Math.max(0, Math.ceil(finiteOr(sec, 0)));
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${pad2(mins)}:${pad2(rem)}`;
}

function formatUtcFromTick(simTick) {
  const totalSec = Math.max(0, Math.floor(finiteOr(simTick, 0)));
  const hh = Math.floor(totalSec / 3600) % 24;
  const mm = Math.floor((totalSec % 3600) / 60);
  const ss = totalSec % 60;
  return `${pad2(hh)}:${pad2(mm)}:${pad2(ss)} UTC`;
}

function resolveGuidanceActionLabel(raw, lang) {
  if (typeof raw !== "string" || raw.length === 0) {
    return tFar2127(lang, "guidance.action.none");
  }
  if (hasFar2127Key(lang, raw)) {
    return tFar2127(lang, raw);
  }
  return localizeFar2127GuidanceAction(raw, lang);
}

function resolveCueText(raw, lang) {
  if (typeof raw !== "string" || raw.length === 0 || raw === "NaN" || raw === "undefined") return "";
  return hasFar2127Key(lang, raw) ? tFar2127(lang, raw) : raw;
}

/* ========================================================================== *
 * 2. Screen Projection & Polar-to-Cartesian LUT / RGBA Rasterizer (Zero DOM)
 * ========================================================================== */

export function resolveFar2127ScreenProjection(deviceState, worldState = null) {
  const s = deviceState && typeof deviceState === "object" ? deviceState : {};
  const eff = ownObj(s, "effectiveModes") || {};
  const hdgValid = ownProp(eff, "hdgValid") !== false;
  const spdValid = ownProp(eff, "spdValid") !== false;
  const gpsValid = ownProp(eff, "gpsValid") !== false;
  const presentationMode = hdgValid
    ? (ownStr(eff, "presentationMode", "") || ownStr(s, "presentationMode", "HU") || "HU")
    : "HU";
  const motionMode =
    ownStr(eff, "motionMode", "") || ownStr(s, "motionMode", "RM") || "RM";

  const instObj = ownObj(s, "instructorOverrides");
  const instHelmRaw = instObj ? ownProp(instObj, "helmDeg") : undefined;
  const instHelm = typeof instHelmRaw === "number" ? instHelmRaw : -1;
  const wOwn = worldState ? ownObj(worldState, "ownship") : null;
  const worldHdg = wOwn ? ownProp(wOwn, "hdgDeg") : null;
  const arpaObj = ownObj(s, "arpaAis");
  const arpaLastOwn = arpaObj ? ownObj(arpaObj, "lastOwnship") : null;
  const arpaHdg = arpaLastOwn ? ownProp(arpaLastOwn, "hdgDeg") : null;
  const snapObj = ownObj(s, "ownshipSnapshot");
  const snapHdg = snapObj ? ownProp(snapObj, "hdgDeg") : null;

  let physHdgDeg = 0;
  if (Number.isFinite(instHelm) && instHelm >= 0) {
    physHdgDeg = normalizeDeg360(instHelm);
  } else if (Number.isFinite(worldHdg)) {
    physHdgDeg = normalizeDeg360(worldHdg);
  } else if (Number.isFinite(arpaHdg)) {
    physHdgDeg = normalizeDeg360(arpaHdg);
  } else if (Number.isFinite(snapHdg)) {
    physHdgDeg = normalizeDeg360(snapHdg);
  }

  const cuLockedHeadingDeg = normalizeDeg360(finiteOr(ownProp(s, "cuLockedHeadingDeg"), 0));

  let screenUpTrueDeg;
  if (!hdgValid) {
    screenUpTrueDeg = physHdgDeg;
  } else if (presentationMode === "NU") {
    screenUpTrueDeg = 0;
  } else if (presentationMode === "CU") {
    screenUpTrueDeg = cuLockedHeadingDeg;
  } else if (presentationMode === "STERN_UP") {
    screenUpTrueDeg = normalizeDeg360(physHdgDeg + 180);
  } else {
    screenUpTrueDeg = physHdgDeg;
  }

  const displayUpDeg = hdgValid ? screenUpTrueDeg : 0;
  const hlScreenDeg = hdgValid ? normalizeDeg360(physHdgDeg - screenUpTrueDeg) : 0;

  const rawRangeNm = finiteOr(ownProp(s, "rangeNm"), 6);
  const rangeNm = rawRangeNm > 0 ? clamp(rawRangeNm, 1e-6, 1e6) : 6;

  let originXFrac = 0;
  let originYFrac = 0;
  const tmOrig = ownObj(s, "tmOriginNm");
  const offCtr = ownObj(s, "offCenter");
  if (motionMode === "TM" && tmOrig) {
    originXFrac = clamp(finiteOr(ownProp(tmOrig, "xFrac"), 0), -0.85, 0.85);
    originYFrac = clamp(finiteOr(ownProp(tmOrig, "yFrac"), 0), -0.85, 0.85);
  } else if (offCtr && ownProp(offCtr, "active") === true) {
    originXFrac = clamp(finiteOr(ownProp(offCtr, "xFrac"), 0), -0.75, 0.75);
    originYFrac = clamp(finiteOr(ownProp(offCtr, "yFrac"), 0), -0.75, 0.75);
  }

  const zoomObj = ownObj(s, "zoom");
  const zoomActive = Boolean(zoomObj && ownProp(zoomObj, "active") === true);
  const zoomFactor = zoomActive ? clamp(finiteOr(ownProp(zoomObj, "factor"), 2), 1, 4) : 1;
  const zoomXFrac = zoomActive ? clamp(finiteOr(ownProp(zoomObj, "xFrac"), 0), -1.0, 1.0) : 0;
  const zoomYFrac = zoomActive ? clamp(finiteOr(ownProp(zoomObj, "yFrac"), 0), -1.0, 1.0) : 0;

  const sweepOriginX = zoomActive
    ? PPI_CENTER_X + (0 - zoomXFrac) * zoomFactor * PPI_RADIUS
    : PPI_CENTER_X + originXFrac * PPI_RADIUS;
  const sweepOriginY = zoomActive
    ? PPI_CENTER_Y + (0 - zoomYFrac) * zoomFactor * PPI_RADIUS
    : PPI_CENTER_Y + originYFrac * PPI_RADIUS;

  const pxPerNm = (PPI_RADIUS / rangeNm) * zoomFactor;

  return {
    width: SXGA_WIDTH,
    height: SXGA_HEIGHT,
    ppiCenterX: PPI_CENTER_X,
    ppiCenterY: PPI_CENTER_Y,
    ppiRadius: PPI_RADIUS,
    rangeNm,
    presentationMode,
    motionMode,
    hdgValid,
    spdValid,
    gpsValid,
    physHdgDeg,
    cuLockedHeadingDeg,
    screenUpTrueDeg,
    displayUpDeg,
    hlScreenDeg,
    originXFrac,
    originYFrac,
    zoomActive,
    zoomFactor,
    zoomXFrac,
    zoomYFrac,
    sweepOriginX,
    sweepOriginY,
    pxPerNm,
  };
}

export function projectFar2127DxDyToScreen(dxNm, dyNm, projection) {
  const proj = projection && typeof projection === "object"
    ? projection
    : resolveFar2127ScreenProjection(null, null);
  const ppiCenterX = finiteOr(ownProp(proj, "ppiCenterX"), PPI_CENTER_X);
  const ppiCenterY = finiteOr(ownProp(proj, "ppiCenterY"), PPI_CENTER_Y);
  const rawRadius = finiteOr(ownProp(proj, "ppiRadius"), PPI_RADIUS);
  const ppiRadius = rawRadius > 0 ? clamp(rawRadius, 1, 1e6) : PPI_RADIUS;
  const rawProjRange = finiteOr(ownProp(proj, "rangeNm"), 6);
  const safeRangeNm = rawProjRange > 0 ? clamp(rawProjRange, 1e-6, 1e6) : 6;
  const screenUpTrueDeg = normalizeDeg360(finiteOr(ownProp(proj, "screenUpTrueDeg"), 0));
  const originXFrac = clamp(finiteOr(ownProp(proj, "originXFrac"), 0), -1e6, 1e6);
  const originYFrac = clamp(finiteOr(ownProp(proj, "originYFrac"), 0), -1e6, 1e6);
  const zoomActive = ownProp(proj, "zoomActive") === true;
  const zoomFactor = zoomActive ? clamp(finiteOr(ownProp(proj, "zoomFactor"), 2), 1, 4) : 1;
  const zoomXFrac = zoomActive ? clamp(finiteOr(ownProp(proj, "zoomXFrac"), 0), -1e6, 1e6) : 0;
  const zoomYFrac = zoomActive ? clamp(finiteOr(ownProp(proj, "zoomYFrac"), 0), -1e6, 1e6) : 0;

  const dx = finiteOr(dxNm, 0);
  const dy = finiteOr(dyNm, 0);
  const rawRangeNm = Math.hypot(dx, dy);
  let rangeNm;
  let distFrac;
  if (Number.isFinite(rawRangeNm)) {
    rangeNm = rawRangeNm;
    const ratio = rawRangeNm / safeRangeNm;
    distFrac = Number.isFinite(ratio) ? clamp(ratio, 0, 1e6) : 1e6;
  } else {
    distFrac = 1e6;
    rangeNm = 1e6 * safeRangeNm;
  }
  const trueBrgDeg = (Math.abs(dx) > 1e-12 || Math.abs(dy) > 1e-12)
    ? normalizeDeg360(Math.atan2(dx, dy) * RAD_TO_DEG)
    : 0;
  const screenBrgDeg = normalizeDeg360(trueBrgDeg - screenUpTrueDeg);
  const screenRad = screenBrgDeg * DEG_TO_RAD;
  const rx = distFrac * Math.sin(screenRad);
  const ry = -distFrac * Math.cos(screenRad);
  const sx = zoomActive
    ? (rx - zoomXFrac) * zoomFactor
    : (rx + originXFrac);
  const sy = zoomActive
    ? (ry - zoomYFrac) * zoomFactor
    : (ry + originYFrac);
  const xPx = ppiCenterX + sx * ppiRadius;
  const yPx = ppiCenterY + sy * ppiRadius;
  const inPpiDisk = (sx * sx + sy * sy) <= (1 + 1e-12);

  return {
    x: xPx,
    y: yPx,
    xPx,
    yPx,
    sx,
    sy,
    rx,
    ry,
    rangeNm,
    trueBrgDeg,
    screenBrgDeg,
    inPpiDisk,
  };
}

export function projectFar2127BearingRangeToScreen(trueBearingDeg, rangeNm, projection) {
  const brg = normalizeDeg360(finiteOr(trueBearingDeg, 0));
  const rng = Math.max(0, finiteOr(rangeNm, 0));
  const rad = brg * DEG_TO_RAD;
  return projectFar2127DxDyToScreen(rng * Math.sin(rad), rng * Math.cos(rad), projection);
}

export function projectFar2127LatLonToScreen(lat, lon, ownship, projection) {
  const ownLat = ownProp(ownship, "lat");
  const ownLon = ownProp(ownship, "lon");
  if (
    !ownship ||
    typeof ownship !== "object" ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    !Number.isFinite(ownLat) ||
    !Number.isFinite(ownLon)
  ) {
    return null;
  }
  const dyNm = (lat - ownLat) * 60;
  const meanCos = Math.max(0.1, Math.cos(((ownLat + lat) * 0.5) * DEG_TO_RAD));
  const dLon = wrapLon180(lon - ownLon);
  const dxNm = dLon * 60 * meanCos;
  return projectFar2127DxDyToScreen(dxNm, dyNm, projection);
}

export function buildFar2127PolarToCartesianLut(params = {}) {
  const safe = params && typeof params === "object" ? params : {};
  const radius = Math.max(16, Math.round(finiteOr(ownProp(safe, "radius"), PPI_RADIUS)));
  const diameter = radius * 2;
  const totalPixels = diameter * diameter;
  const bearingBins = clamp(
    Math.round(finiteOr(ownProp(safe, "bearingBins"), FAR2127_DEFAULT_BEARING_BINS)),
    16,
    720
  );
  const rangeBins = clamp(
    Math.round(finiteOr(ownProp(safe, "rangeBins"), FAR2127_DEFAULT_RANGE_BINS)),
    16,
    1024
  );
  const screenUpDeg = normalizeDeg360(
    finiteOr(ownProp(safe, "screenUpTrueDeg"), finiteOr(ownProp(safe, "topRefDeg"), 0))
  );
  const originXFrac = clamp(finiteOr(ownProp(safe, "originXFrac"), 0), -0.9, 0.9);
  const originYFrac = clamp(finiteOr(ownProp(safe, "originYFrac"), 0), -0.9, 0.9);
  const zoomActive = ownProp(safe, "zoomActive") === true;
  const zoomFactor = zoomActive ? clamp(finiteOr(ownProp(safe, "zoomFactor"), 2), 1, 4) : 1;
  const zoomXFrac = zoomActive ? clamp(finiteOr(ownProp(safe, "zoomXFrac"), 0), -1.0, 1.0) : 0;
  const zoomYFrac = zoomActive ? clamp(finiteOr(ownProp(safe, "zoomYFrac"), 0), -1.0, 1.0) : 0;

  const rawOutLut = ownProp(safe, "outLut");
  const lut =
    rawOutLut instanceof Int32Array && rawOutLut.length === totalPixels
      ? rawOutLut
      : new Int32Array(totalPixels);

  const rSq = radius * radius;
  const invR = 1 / radius;
  const invZoom = 1 / zoomFactor;
  const binsPerDeg = bearingBins / 360;

  let idx = 0;
  for (let py = 0; py < diameter; py++) {
    const dy = py - radius;
    const dySq = dy * dy;
    const sy = dy * invR;
    const ry = zoomActive ? (zoomYFrac + sy * invZoom) : (sy - originYFrac);
    const rySq = ry * ry;
    const negRy = -ry;

    for (let px = 0; px < diameter; px++, idx++) {
      const dx = px - radius;
      if (dx * dx + dySq > rSq) {
        lut[idx] = LUT_OUTSIDE_DISK;
        continue;
      }
      const sx = dx * invR;
      const rx = zoomActive ? (zoomXFrac + sx * invZoom) : (sx - originXFrac);
      const distSq = rx * rx + rySq;
      if (distSq >= 1.0) {
        lut[idx] = LUT_OUT_OF_RANGE;
        continue;
      }
      const distFrac = Math.sqrt(distSq);
      let b = (distFrac * rangeBins) | 0;
      if (b >= rangeBins) b = rangeBins - 1;

      let screenBrgDeg = 0;
      if (distFrac > 1e-7) {
        screenBrgDeg = Math.atan2(rx, negRy) * RAD_TO_DEG;
        if (screenBrgDeg < 0) screenBrgDeg += 360;
      }
      let trueBrgDeg = screenBrgDeg + screenUpDeg;
      if (trueBrgDeg >= 360) trueBrgDeg -= 360;
      let az = (trueBrgDeg * binsPerDeg + 0.5) | 0;
      if (az >= bearingBins) az = 0;
      if (az < 0) az = 0;

      lut[idx] = az * rangeBins + b;
    }
  }

  return {
    width: diameter,
    height: diameter,
    radius,
    bearingBins,
    rangeBins,
    screenUpTrueDeg: screenUpDeg,
    lut,
  };
}

export function rasterizeFar2127PolarToRgba(params = {}) {
  const safe = params && typeof params === "object" ? params : {};
  const rawLut = ownProp(safe, "lut");
  const lutObj = rawLut && ownProp(rawLut, "lut") instanceof Int32Array ? rawLut : null;
  const lut = lutObj ? ownProp(lutObj, "lut") : (rawLut instanceof Int32Array ? rawLut : null);
  if (!lut) {
    throw new TypeError("rasterizeFar2127PolarToRgba requires an Int32Array lut");
  }
  const pixelCount = lut.length;
  const byteLen = pixelCount * 4;
  const rawOutRgba = ownProp(safe, "outRgba") ?? ownProp(safe, "rgbaOut");
  const rgba =
    rawOutRgba instanceof Uint8ClampedArray && rawOutRgba.length === byteLen
      ? rawOutRgba
      : new Uint8ClampedArray(byteLen);

  const bearingBins = clamp(
    Math.round(finiteOr(ownProp(safe, "bearingBins"), lutObj ? ownProp(lutObj, "bearingBins") : FAR2127_DEFAULT_BEARING_BINS)),
    16,
    720
  );
  const rangeBins = clamp(
    Math.round(finiteOr(ownProp(safe, "rangeBins"), lutObj ? ownProp(lutObj, "rangeBins") : FAR2127_DEFAULT_RANGE_BINS)),
    16,
    1024
  );
  const totalBins = bearingBins * rangeBins;

  const rawEchoGrid = ownProp(safe, "echoGrid");
  const echoGrid =
    rawEchoGrid instanceof Uint8Array && rawEchoGrid.length >= totalBins
      ? rawEchoGrid
      : null;
  const rawTrailGrid = ownProp(safe, "trailGrid");
  const trailGrid =
    rawTrailGrid instanceof Uint8Array && rawTrailGrid.length >= totalBins
      ? rawTrailGrid
      : null;

  const palette = resolvePalette(ownProp(safe, "palette") ?? ownProp(safe, "paletteId"));
  const echoLut = resolveEchoLut(ownProp(safe, "echoColor"));
  const ppiR = palette.ppiFillRgb[0];
  const ppiG = palette.ppiFillRgb[1];
  const ppiB = palette.ppiFillRgb[2];
  const trR = palette.trailRgb[0];
  const trG = palette.trailRgb[1];
  const trB = palette.trailRgb[2];

  const lutR = new Uint8Array(16);
  const lutG = new Uint8Array(16);
  const lutB = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    const rgb = echoLut.rgb[i] || [0, 0, 0];
    lutR[i] = rgb[0];
    lutG[i] = rgb[1];
    lutB[i] = rgb[2];
  }

  const rawSweepDeg = ownProp(safe, "sweepTrueDeg") ?? ownProp(safe, "sweepAzDeg");
  const hasSweep = typeof rawSweepDeg === "number" && Number.isFinite(rawSweepDeg);
  const phosphorDecay = clamp(finiteOr(ownProp(safe, "phosphorDecay"), 0.30), 0, 0.75);
  const noiseFloor = clamp(Math.floor(finiteOr(ownProp(safe, "noiseFloor"), 0)), 0, 64);
  const rawTrailOverride = ownProp(safe, "trailOverrideFloor");
  const trailOverrideFloor = Math.max(
    noiseFloor + 1,
    clamp(Math.floor(finiteOr(rawTrailOverride, noiseFloor + 1)), 1, 96)
  );

  let azScale = null;
  if (hasSweep && phosphorDecay > 0) {
    azScale = new Float32Array(bearingBins);
    const sweepBin = Math.round(normalizeDeg360(rawSweepDeg) * (bearingBins / 360)) % bearingBins;
    const invBins = 1 / bearingBins;
    for (let az = 0; az < bearingBins; az++) {
      let age = sweepBin - az;
      if (age < 0) age += bearingBins;
      azScale[az] = 1 - age * invBins * phosphorDecay;
    }
  }

  const packedPpiFill = packRgba32(ppiR, ppiG, ppiB, 255);
  const rawBinColors = ownProp(safe, "outBinColors") ?? ownProp(safe, "sharedBinColors");
  const binColors =
    rawBinColors instanceof Uint32Array && rawBinColors.length === totalBins
      ? rawBinColors
      : new Uint32Array(totalBins);

  // Pre-shade polar bins once (72k iterations vs 739.6k pixels -> ~10x faster at 60 FPS!)
  for (let az = 0; az < bearingBins; az++) {
    const rowOff = az * rangeBins;
    const f = azScale !== null ? azScale[az] : 1;
    const modulate = azScale !== null && f < 0.999;

    for (let b = 0; b < rangeBins; b++) {
      const binIdx = rowOff + b;
      const echoVal = echoGrid ? echoGrid[binIdx] : 0;
      const trailVal = trailGrid ? trailGrid[binIdx] : 0;
      const drawEcho =
        echoVal > noiseFloor &&
        (trailVal <= 0 || echoVal >= trailOverrideFloor || echoVal >= trailVal);

      if (drawEcho) {
        const lvl = ECHO_LEVEL_BY_BYTE[echoVal];
        const er = lutR[lvl];
        const eg = lutG[lvl];
        const eb = lutB[lvl];
        if (modulate) {
          const r = (ppiR + (er - ppiR) * f + 0.5) | 0;
          const g = (ppiG + (eg - ppiG) * f + 0.5) | 0;
          const bl = (ppiB + (eb - ppiB) * f + 0.5) | 0;
          binColors[binIdx] = packRgba32(r, g, bl, 255);
        } else {
          binColors[binIdx] = packRgba32(er, eg, eb, 255);
        }
      } else if (trailVal > 0) {
        const t = 0.24 + (trailVal / 255) * 0.76;
        const r = (ppiR + (trR - ppiR) * t + 0.5) | 0;
        const g = (ppiG + (trG - ppiG) * t + 0.5) | 0;
        const bl = (ppiB + (trB - ppiB) * t + 0.5) | 0;
        binColors[binIdx] = packRgba32(r, g, bl, 255);
      } else {
        binColors[binIdx] = packedPpiFill;
      }
    }
  }

  // Tight 32-bit gather into RGBA ImageData buffer
  if ((rgba.byteOffset & 3) === 0) {
    const out32 = new Uint32Array(rgba.buffer, rgba.byteOffset, pixelCount);
    for (let i = 0; i < pixelCount; i++) {
      const binIdx = lut[i];
      out32[i] = (binIdx >= 0 && binIdx < totalBins)
        ? binColors[binIdx]
        : (binIdx === LUT_OUTSIDE_DISK ? 0 : packedPpiFill);
    }
  } else {
    for (let i = 0, j = 0; i < pixelCount; i++, j += 4) {
      const binIdx = lut[i];
      const c = (binIdx >= 0 && binIdx < totalBins)
        ? binColors[binIdx]
        : (binIdx === LUT_OUTSIDE_DISK ? 0 : packedPpiFill);
      if (IS_LITTLE_ENDIAN) {
        rgba[j] = c & 255;
        rgba[j + 1] = (c >>> 8) & 255;
        rgba[j + 2] = (c >>> 16) & 255;
        rgba[j + 3] = (c >>> 24) & 255;
      } else {
        rgba[j] = (c >>> 24) & 255;
        rgba[j + 1] = (c >>> 16) & 255;
        rgba[j + 2] = (c >>> 8) & 255;
        rgba[j + 3] = c & 255;
      }
    }
  }

  return rgba;
}

/* ========================================================================== *
 * 3. Lazy Offscreen Canvas Allocation & Spoke Fallback Rasterizer
 * ========================================================================== */

function createOffscreenCanvasSafe(width, height, customFactory) {
  try {
    if (typeof customFactory === "function") {
      const c = customFactory(width, height);
      if (c && typeof c.getContext === "function") return c;
    }
    if (typeof document !== "undefined" && document && typeof document.createElement === "function") {
      const c = document.createElement("canvas");
      if (c) {
        c.width = width;
        c.height = height;
        if (typeof c.getContext === "function") return c;
      }
    }
    if (typeof OffscreenCanvas === "function") {
      return new OffscreenCanvas(width, height);
    }
  } catch {
    return null;
  }
  return null;
}

function paintPolarSpokesFallback(ctx, params) {
  const safe = params && typeof params === "object" ? params : {};
  const echoGrid = ownProp(safe, "echoGrid");
  const trailGrid = ownProp(safe, "trailGrid");
  const bearingBins = clamp(Math.round(finiteOr(ownProp(safe, "bearingBins"), FAR2127_DEFAULT_BEARING_BINS)), 16, 720);
  const rangeBins = clamp(Math.round(finiteOr(ownProp(safe, "rangeBins"), FAR2127_DEFAULT_RANGE_BINS)), 16, 1024);
  const proj = ownProp(safe, "proj");
  const palette = ownProp(safe, "palette");
  const echoColor = ownProp(safe, "echoColor");
  const sweepTrueDeg = ownProp(safe, "sweepTrueDeg");

  const ox = proj.sweepOriginX;
  const oy = proj.sweepOriginY;
  const maxR = proj.rangeNm * proj.pxPerNm;
  const stepDeg = 360 / bearingBins;
  const halfStepRad = (stepDeg * 0.52) * DEG_TO_RAD;
  const hasSweep = typeof sweepTrueDeg === "number" && Number.isFinite(sweepTrueDeg);
  const sweepBin = hasSweep
    ? Math.round(normalizeDeg360(sweepTrueDeg) * (bearingBins / 360)) % bearingBins
    : 0;
  const totalBins = bearingBins * rangeBins;
  const hasEcho = echoGrid instanceof Uint8Array && echoGrid.length >= totalBins;
  const hasTrail = trailGrid instanceof Uint8Array && trailGrid.length >= totalBins;
  const noiseFloor = clamp(Math.floor(finiteOr(ownProp(safe, "noiseFloor"), 0)), 0, 64);
  const trailOverrideFloor = Math.max(
    noiseFloor + 1,
    clamp(Math.floor(finiteOr(ownProp(safe, "trailOverrideFloor"), noiseFloor + 1)), 1, 96)
  );

  ctx.save();
  ctx.beginPath();
  ctx.arc(proj.ppiCenterX, proj.ppiCenterY, proj.ppiRadius, 0, TAU);
  ctx.clip();

  ctx.fillStyle = palette.ppiFill;
  ctx.fillRect(PPI_LEFT, PPI_TOP, PPI_DIAMETER, PPI_DIAMETER);

  // First pass: trails under live echoes
  if (hasTrail) {
    for (let az = 0; az < bearingBins; az++) {
      const rowOffset = az * rangeBins;
      const screenDeg = normalizeDeg360(az * stepDeg - proj.screenUpTrueDeg);
      const centerRad = (screenDeg - 90) * DEG_TO_RAD;
      const a0 = centerRad - halfStepRad;
      const a1 = centerRad + halfStepRad;
      let b = 0;
      while (b < rangeBins) {
        const tv = trailGrid[rowOffset + b];
        if (tv <= 0) {
          b += 1;
          continue;
        }
        const bucket = tv > 170 ? 3 : (tv > 85 ? 2 : 1);
        const startB = b;
        b += 1;
        while (b < rangeBins) {
          const nextV = trailGrid[rowOffset + b];
          const nextBucket = nextV <= 0 ? 0 : (nextV > 170 ? 3 : (nextV > 85 ? 2 : 1));
          if (nextBucket !== bucket) break;
          b += 1;
        }
        const rInner = Math.max(0, (startB / rangeBins) * maxR);
        const rOuter = Math.max(rInner + 0.5, (b / rangeBins) * maxR);
        ctx.fillStyle = rgbaStr(palette.trailRgb, bucket === 3 ? 0.85 : (bucket === 2 ? 0.55 : 0.30));
        ctx.beginPath();
        ctx.arc(ox, oy, rOuter, a0, a1);
        ctx.arc(ox, oy, rInner, a1, a0, true);
        ctx.closePath();
        ctx.fill();
      }
    }
  }

  // Second pass: live echoes using exact same noiseFloor & trailOverrideFloor rule as RGBA rasterizer
  if (hasEcho) {
    for (let az = 0; az < bearingBins; az++) {
      const rowOffset = az * rangeBins;
      const screenDeg = normalizeDeg360(az * stepDeg - proj.screenUpTrueDeg);
      const centerRad = (screenDeg - 90) * DEG_TO_RAD;
      const a0 = centerRad - halfStepRad;
      const a1 = centerRad + halfStepRad;
      let ageAlpha = 1;
      if (hasSweep) {
        let age = sweepBin - az;
        if (age < 0) age += bearingBins;
        ageAlpha = 1 - (age / bearingBins) * 0.30;
      }
      ctx.globalAlpha = ageAlpha;

      let b = 0;
      while (b < rangeBins) {
        const ev = echoGrid[rowOffset + b];
        const tv = hasTrail ? trailGrid[rowOffset + b] : 0;
        const drawHere = ev > noiseFloor && (tv <= 0 || ev >= trailOverrideFloor || ev >= tv);
        if (!drawHere) {
          b += 1;
          continue;
        }
        const lvl = ECHO_LEVEL_BY_BYTE[ev];
        const startB = b;
        b += 1;
        while (b < rangeBins) {
          const nev = echoGrid[rowOffset + b];
          const ntv = hasTrail ? trailGrid[rowOffset + b] : 0;
          if (!(nev > noiseFloor && (ntv <= 0 || nev >= trailOverrideFloor || nev >= ntv))) break;
          if (ECHO_LEVEL_BY_BYTE[nev] !== lvl) break;
          b += 1;
        }
        const fillHex = resolveFar2127EchoColor(echoColor, lvl, 15);
        if (!fillHex) continue;
        const rInner = Math.max(0, (startB / rangeBins) * maxR);
        const rOuter = Math.max(rInner + 0.8, (b / rangeBins) * maxR);
        ctx.fillStyle = fillHex;
        ctx.beginPath();
        ctx.arc(ox, oy, rOuter, a0, a1);
        ctx.arc(ox, oy, rInner, a1, a0, true);
        ctx.closePath();
        ctx.fill();
      }
    }
  }

  ctx.restore();
}

/* ========================================================================== *
 * 4. PPI Vector Layers (Sweep, Rings, Map, Zones, PI, EBL/VRM, ARPA/AIS/Trial)
 * ========================================================================== */

function drawSweepBeam(ctx, proj, palette, sweepScreenDeg) {
  const ox = proj.sweepOriginX;
  const oy = proj.sweepOriginY;
  const beamLen = computeMaxPpiRaySpan(proj);
  const headRad = (sweepScreenDeg - 90) * DEG_TO_RAD;
  const trailSpanRad = 26 * DEG_TO_RAD;

  ctx.save();
  // Trailing afterglow wedge (two layered wedges for universal mock safety)
  const layers = [
    { span: trailSpanRad, alpha: 0.085 },
    { span: trailSpanRad * 0.42, alpha: 0.13 },
  ];
  for (let i = 0; i < layers.length; i++) {
    const l = layers[i];
    ctx.beginPath();
    ctx.moveTo(ox, oy);
    ctx.arc(ox, oy, beamLen, headRad - l.span, headRad);
    ctx.closePath();
    ctx.fillStyle = palette.sweepBeamColor;
    ctx.globalAlpha = l.alpha;
    ctx.fill();
  }

  // Crisp bright leading sweep beam
  ctx.globalAlpha = 0.92;
  ctx.strokeStyle = palette.sweepBeamColor;
  ctx.lineWidth = 1.6;
  safeSetLineDash(ctx, []);
  ctx.beginPath();
  ctx.moveTo(ox, oy);
  ctx.lineTo(ox + Math.cos(headRad) * beamLen, oy + Math.sin(headRad) * beamLen);
  ctx.stroke();
  ctx.restore();
}

function drawRangeRings(ctx, state, proj, palette) {
  if (ownProp(state, "ringsOn") !== true) return;
  const brillObj = ownObj(state, "brill");
  const ringsPct = clamp(finiteOr(brillObj ? ownProp(brillObj, "ringsPct") : 60, 60), 0, 100);
  if (ringsPct <= 0) return;

  const rangeSet = ownStr(state, "rangeSet", "IMO") || "IMO";
  const entry = getFar2127RangeEntry(proj.rangeNm, rangeSet);
  const ringStepPx = entry.ringNm * proj.pxPerNm;
  if (!(ringStepPx > 1) || !Number.isFinite(ringStepPx)) return;

  const maxDiag = computeMaxPpiRaySpan(proj);
  const maxRings = Math.min(32, Math.max(entry.rings, Math.ceil(maxDiag / ringStepPx)));

  ctx.save();
  ctx.globalAlpha = ringsPct / 100;
  ctx.strokeStyle = palette.ringColor;
  ctx.lineWidth = 1;
  safeSetLineDash(ctx, []);

  for (let k = 1; k <= maxRings; k++) {
    const rPx = k * ringStepPx;
    if (!(rPx > 0.5) || !Number.isFinite(rPx)) continue;
    ctx.beginPath();
    ctx.arc(proj.sweepOriginX, proj.sweepOriginY, rPx, 0, TAU);
    ctx.stroke();
  }
  ctx.restore();
}

function drawBlindSectorGuides(ctx, state, scenario, proj, palette) {
  const stateSectors = ownProp(state, "blindSectors");
  const scenSectors = scenario ? ownProp(scenario, "blindSectors") : null;
  const sectors = Array.isArray(stateSectors) && stateSectors.length > 0
    ? stateSectors
    : (Array.isArray(scenSectors) ? scenSectors : null);
  if (!sectors || sectors.length === 0) return;
  const active = [];
  if (sectors[0] && ownProp(state, "blindSector1On") !== false && ownProp(sectors[0], "enabled") !== false) {
    active.push(sectors[0]);
  }
  if (sectors[1] && ownProp(state, "blindSector2On") !== false && ownProp(sectors[1], "enabled") !== false) {
    active.push(sectors[1]);
  }
  if (active.length === 0) return;

  const len = computeMaxPpiRaySpan(proj);
  ctx.save();
  ctx.strokeStyle = palette.warningColor;
  ctx.globalAlpha = 0.28;
  ctx.lineWidth = 1;
  safeSetLineDash(ctx, [4, 6]);
  for (let i = 0; i < active.length; i++) {
    const sec = active[i];
    if (!sec || typeof sec !== "object") continue;
    const sRel = ownProp(sec, "startRelDeg");
    const eRel = ownProp(sec, "endRelDeg");
    let angles = null;
    if (Number.isFinite(sRel) && Number.isFinite(eRel)) {
      const span = Math.min(135, normalizeDeg360(eRel - sRel));
      if (span <= 0) continue;
      angles = [
        normalizeDeg360(proj.hlScreenDeg + sRel),
        normalizeDeg360(proj.hlScreenDeg + sRel + span),
      ];
    } else {
      const sDeg = ownProp(sec, "startDeg");
      const eDeg = ownProp(sec, "endDeg");
      const wDeg = ownProp(sec, "widthDeg");
      if (!Number.isFinite(sDeg)) continue;
      const span = Number.isFinite(wDeg)
        ? clamp(wDeg, 0, 135)
        : (Number.isFinite(eDeg) ? Math.min(135, normalizeDeg360(eDeg - sDeg)) : 0);
      if (span <= 0) continue;
      const isRel = ownProp(sec, "relative") === true;
      angles = isRel
        ? [normalizeDeg360(proj.hlScreenDeg + sDeg), normalizeDeg360(proj.hlScreenDeg + sDeg + span)]
        : [normalizeDeg360(sDeg - proj.screenUpTrueDeg), normalizeDeg360(sDeg + span - proj.screenUpTrueDeg)];
    }
    for (let a = 0; a < 2; a++) {
      const rad = (angles[a] - 90) * DEG_TO_RAD;
      ctx.beginPath();
      ctx.moveTo(proj.sweepOriginX, proj.sweepOriginY);
      ctx.lineTo(proj.sweepOriginX + Math.cos(rad) * len, proj.sweepOriginY + Math.sin(rad) * len);
      ctx.stroke();
    }
  }
  ctx.restore();
}

function drawHeadingAndSternLines(ctx, state, proj, palette) {
  if (ownProp(state, "hlOffHeld") === true) return;
  const brillObj = ownObj(state, "brill");
  const hlAlpha = clamp(finiteOr(brillObj ? ownProp(brillObj, "hlPct") : 80, 80), 20, 100) / 100;
  const len = computeMaxPpiRaySpan(proj);
  const hlRad = (proj.hlScreenDeg - 90) * DEG_TO_RAD;

  ctx.save();
  ctx.globalAlpha = hlAlpha;
  ctx.strokeStyle = palette.headingLineColor;
  ctx.lineWidth = 1.5;
  safeSetLineDash(ctx, []);
  ctx.beginPath();
  ctx.moveTo(proj.sweepOriginX, proj.sweepOriginY);
  ctx.lineTo(proj.sweepOriginX + Math.cos(hlRad) * len, proj.sweepOriginY + Math.sin(hlRad) * len);
  ctx.stroke();

  if (ownProp(state, "sternMark") === true) {
    const sternRad = (normalizeDeg360(proj.hlScreenDeg + 180) - 90) * DEG_TO_RAD;
    ctx.strokeStyle = palette.sternLineColor;
    ctx.lineWidth = 1.2;
    safeSetLineDash(ctx, [6, 6]);
    ctx.beginPath();
    ctx.moveTo(proj.sweepOriginX, proj.sweepOriginY);
    ctx.lineTo(
      proj.sweepOriginX + Math.cos(sternRad) * len,
      proj.sweepOriginY + Math.sin(sternRad) * len
    );
    ctx.stroke();
  }
  ctx.restore();
}

function drawOwnShipMark(ctx, state, proj, palette) {
  const mode = ownStr(state, "ownShipMark", "MIN") || "MIN";
  if (mode === "OFF") return;
  const ox = proj.sweepOriginX;
  const oy = proj.sweepOriginY;
  const brillObj = ownObj(state, "brill");
  const hlAlpha = clamp(finiteOr(brillObj ? ownProp(brillObj, "hlPct") : 80, 80), 20, 100) / 100;

  ctx.save();
  ctx.globalAlpha = hlAlpha;
  ctx.strokeStyle = palette.headingLineColor;
  ctx.lineWidth = 1.4;
  safeSetLineDash(ctx, []);

  if (mode === "SCALED") {
    const lengthPx = Math.max(18, Math.min(90, (180 / 1852) * proj.pxPerNm));
    const beamPx = Math.max(7, Math.min(26, (28 / 1852) * proj.pxPerNm));
    const halfL = lengthPx * 0.5;
    const halfB = beamPx * 0.5;
    const ang = proj.hlScreenDeg * DEG_TO_RAD;
    const c = Math.cos(ang);
    const s = Math.sin(ang);
    const rx = (lx, ly) => ox + lx * c - ly * s;
    const ry = (lx, ly) => oy + lx * s + ly * c;

    ctx.beginPath();
    ctx.moveTo(rx(0, -halfL), ry(0, -halfL));
    ctx.lineTo(rx(halfB, -halfL * 0.45), ry(halfB, -halfL * 0.45));
    ctx.lineTo(rx(halfB, halfL * 0.85), ry(halfB, halfL * 0.85));
    ctx.lineTo(rx(halfB * 0.65, halfL), ry(halfB * 0.65, halfL));
    ctx.lineTo(rx(-halfB * 0.65, halfL), ry(-halfB * 0.65, halfL));
    ctx.lineTo(rx(-halfB, halfL * 0.85), ry(-halfB, halfL * 0.85));
    ctx.lineTo(rx(-halfB, -halfL * 0.45), ry(-halfB, -halfL * 0.45));
    ctx.closePath();
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(ox, oy, 2.2, 0, TAU);
    ctx.fillStyle = palette.headingLineColor;
    ctx.fill();
  } else {
    // MIN: double concentric circle + fine cross
    ctx.beginPath();
    ctx.arc(ox, oy, 7.5, 0, TAU);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(ox, oy, 3.5, 0, TAU);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(ox - 10, oy);
    ctx.lineTo(ox + 10, oy);
    ctx.moveTo(ox, oy - 10);
    ctx.lineTo(ox, oy + 10);
    ctx.stroke();
  }
  ctx.restore();
}

function drawMarkSymbol(ctx, x, y, symbolType, color, label) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 1.3;
  safeSetLineDash(ctx, []);
  const r = 6;

  if (symbolType === "circle") {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TAU);
    ctx.stroke();
  } else if (symbolType === "square") {
    ctx.strokeRect(x - r, y - r, r * 2, r * 2);
  } else if (symbolType === "diamond" || symbolType === "racon") {
    ctx.beginPath();
    ctx.moveTo(x, y - r - 1);
    ctx.lineTo(x + r + 1, y);
    ctx.lineTo(x, y + r + 1);
    ctx.lineTo(x - r - 1, y);
    ctx.closePath();
    ctx.stroke();
  } else if (symbolType === "danger") {
    ctx.beginPath();
    ctx.moveTo(x, y - r - 2);
    ctx.lineTo(x + r + 1, y + r);
    ctx.lineTo(x - r - 1, y + r);
    ctx.closePath();
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x, y - 2);
    ctx.lineTo(x, y + 3);
    ctx.stroke();
  } else if (symbolType === "anchorage") {
    ctx.beginPath();
    ctx.moveTo(x, y - r);
    ctx.lineTo(x, y + r);
    ctx.moveTo(x - 4, y - 2);
    ctx.lineTo(x + 4, y - 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(x, y + 1, 5, 0.2 * Math.PI, 0.8 * Math.PI);
    ctx.stroke();
  } else {
    // cross
    ctx.beginPath();
    ctx.moveTo(x - r, y);
    ctx.lineTo(x + r, y);
    ctx.moveTo(x, y - r);
    ctx.lineTo(x, y + r);
    ctx.stroke();
  }

  const lblStr = safePrimitiveText(label, "");
  if (lblStr.length > 0) {
    ctx.font = `10px ${FONT_MONO}`;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(lblStr, x + r + 4, y);
  }
  ctx.restore();
}

function drawScenarioRadarMap(ctx, state, scenario, ownship, proj, palette, marksAlpha) {
  const radarMapState = ownObj(state, "radarMap");
  if (!radarMapState || ownProp(radarMapState, "displayOn") !== true) return;
  if (
    !proj.gpsValid ||
    !proj.hdgValid ||
    !ownship ||
    !Number.isFinite(ownProp(ownship, "lat")) ||
    !Number.isFinite(ownProp(ownship, "lon"))
  ) {
    return;
  }
  const map = scenario ? ownObj(scenario, "radarMap") : null;
  if (!map) return;

  ctx.save();
  ctx.globalAlpha = marksAlpha * 0.85;
  ctx.strokeStyle = palette.mapColor;
  ctx.fillStyle = palette.mapColor;

  const navLines = ownProp(map, "navLines");
  if (ownProp(radarMapState, "navLinesOn") === true && Array.isArray(navLines)) {
    for (let i = 0; i < navLines.length; i++) {
      const line = navLines[i];
      if (!line || typeof line !== "object") continue;
      const linePts = ownProp(line, "points");
      if (!Array.isArray(linePts) || linePts.length < 2) continue;
      ctx.lineWidth = ownProp(line, "kind") === "tss" ? 1.4 : 1.0;
      const style = ownProp(line, "lineStyle");
      if (style === "dashed") safeSetLineDash(ctx, [8, 5]);
      else if (style === "dotted") safeSetLineDash(ctx, [2, 4]);
      else safeSetLineDash(ctx, []);

      ctx.beginPath();
      let started = false;
      for (let p = 0; p < linePts.length; p++) {
        const node = linePts[p];
        if (!node || typeof node !== "object") continue;
        const pt = projectFar2127LatLonToScreen(ownProp(node, "lat"), ownProp(node, "lon"), ownship, proj);
        if (!pt) continue;
        if (!started) {
          ctx.moveTo(pt.xPx, pt.yPx);
          started = true;
        } else {
          ctx.lineTo(pt.xPx, pt.yPx);
        }
      }
      if (started) ctx.stroke();
    }
  }

  const waypoints = ownProp(map, "waypoints");
  if (ownProp(radarMapState, "waypointsOn") === true && Array.isArray(waypoints) && waypoints.length > 0) {
    safeSetLineDash(ctx, [5, 5]);
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    let started = false;
    const pts = [];
    for (let i = 0; i < waypoints.length; i++) {
      const wp = waypoints[i];
      if (!wp || typeof wp !== "object") continue;
      const pt = projectFar2127LatLonToScreen(ownProp(wp, "lat"), ownProp(wp, "lon"), ownship, proj);
      if (!pt) continue;
      pts.push({ wp, pt });
      if (!started) {
        ctx.moveTo(pt.xPx, pt.yPx);
        started = true;
      } else {
        ctx.lineTo(pt.xPx, pt.yPx);
      }
    }
    if (started && pts.length > 1) ctx.stroke();

    safeSetLineDash(ctx, []);
    ctx.font = `10px ${FONT_MONO}`;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    for (let i = 0; i < pts.length; i++) {
      const { wp, pt } = pts[i];
      ctx.beginPath();
      ctx.arc(pt.xPx, pt.yPx, 4.5, 0, TAU);
      ctx.stroke();
      const nameStr = safePrimitiveText(ownProp(wp, "name"), "");
      if (nameStr.length > 0) {
        ctx.fillText(nameStr, pt.xPx + 7, pt.yPx - 5);
      }
    }
  }

  const mapMarks = ownProp(map, "marks");
  if (Array.isArray(mapMarks)) {
    for (let i = 0; i < mapMarks.length; i++) {
      const mk = mapMarks[i];
      if (!mk || typeof mk !== "object") continue;
      const pt = projectFar2127LatLonToScreen(ownProp(mk, "lat"), ownProp(mk, "lon"), ownship, proj);
      if (!pt) continue;
      const sym = ownStr(mk, "symbol", "cross") || "cross";
      const nameStr = safePrimitiveText(ownProp(mk, "name"), "");
      drawMarkSymbol(ctx, pt.xPx, pt.yPx, sym, palette.mapColor, nameStr);
    }
  }

  ctx.restore();
}

function drawUserMarks(ctx, state, ownship, proj, palette, marksAlpha) {
  const marks = ownProp(state, "marks");
  if (!Array.isArray(marks) || marks.length === 0) return;
  ctx.save();
  ctx.globalAlpha = marksAlpha;
  for (let i = 0; i < marks.length; i++) {
    const mk = marks[i];
    if (!mk || typeof mk !== "object") continue;
    let pt = null;
    const mkMode = ownProp(mk, "mode");
    const mkLat = ownProp(mk, "lat");
    const mkLon = ownProp(mk, "lon");
    const mkRange = ownProp(mk, "rangeNm");
    const mkBrg = ownProp(mk, "bearingDeg");
    const mkXFrac = ownProp(mk, "xFrac");
    const mkYFrac = ownProp(mk, "yFrac");

    if (
      mkMode === "GND" &&
      proj.gpsValid &&
      proj.hdgValid &&
      Number.isFinite(mkLat) &&
      Number.isFinite(mkLon) &&
      ownship
    ) {
      pt = projectFar2127LatLonToScreen(mkLat, mkLon, ownship, proj);
    }
    if (!pt && Number.isFinite(mkRange) && Number.isFinite(mkBrg)) {
      const trueBrg = proj.hdgValid ? mkBrg : normalizeDeg360(mkBrg + proj.screenUpTrueDeg);
      pt = projectFar2127BearingRangeToScreen(trueBrg, mkRange, proj);
    }
    if (!pt && Number.isFinite(mkXFrac) && Number.isFinite(mkYFrac)) {
      pt = mapRadarFracToScreen(mkXFrac, mkYFrac, proj);
    }
    if (!pt) continue;
    const mkType = ownStr(mk, "type", "cross") || "cross";
    const mkId = safePrimitiveText(ownProp(mk, "id"), "");
    const col = mkType === "danger" ? palette.dangerColor : palette.mapColor;
    drawMarkSymbol(ctx, pt.xPx, pt.yPx, mkType, col, mkId);
  }
  ctx.restore();
}

function drawAnchorWatchCircle(ctx, state, ownship, proj, palette, marksAlpha) {
  const aa = ownObj(state, "arpaAis");
  const aw = aa ? ownObj(aa, "anchorWatch") : null;
  if (!aw || ownProp(aw, "enabled") !== true) return;
  const maxSpan = computeMaxPpiRaySpan(proj);
  const rPx = clamp(finiteOr(ownProp(aw, "radiusNm"), 0.2) * proj.pxPerNm, 4, maxSpan * 4);
  let center = { xPx: proj.sweepOriginX, yPx: proj.sweepOriginY };
  const dropLat = ownProp(aw, "dropLat");
  const dropLon = ownProp(aw, "dropLon");
  if (
    proj.gpsValid &&
    proj.hdgValid &&
    Number.isFinite(dropLat) &&
    Number.isFinite(dropLon) &&
    ownship
  ) {
    const projected = projectFar2127LatLonToScreen(dropLat, dropLon, ownship, proj);
    if (projected) center = projected;
  }

  const dragging = ownProp(aw, "dragging") === true;
  const col = dragging ? palette.dangerColor : palette.okColor;
  ctx.save();
  ctx.globalAlpha = marksAlpha;
  ctx.strokeStyle = col;
  ctx.fillStyle = col;
  ctx.lineWidth = dragging ? 2.0 : 1.4;
  safeSetLineDash(ctx, [6, 4]);
  ctx.beginPath();
  ctx.arc(center.xPx, center.yPx, rPx, 0, TAU);
  ctx.stroke();
  safeSetLineDash(ctx, []);
  drawMarkSymbol(ctx, center.xPx, center.yPx, "anchorage", col, dragging ? "ANCHOR DRAG!" : "ANCHOR");
  ctx.restore();
}

function drawAnnularSector(ctx, proj, zone, strokeColor, fillAlpha, label, dashed, lineWidth) {
  if (!zone || typeof zone !== "object") return;
  const maxSpan = computeMaxPpiRaySpan(proj) * 4;
  const innerNm = Math.max(0, finiteOr(ownProp(zone, "innerNm"), 0));
  const outerNm = Math.max(innerNm + 0.05, finiteOr(ownProp(zone, "outerNm"), innerNm + 1));
  const rInner = clamp(innerNm * proj.pxPerNm, 0, maxSpan);
  const rOuter = clamp(Math.max(rInner + 1, outerNm * proj.pxPerNm), 1, maxSpan + 1);
  const ox = proj.sweepOriginX;
  const oy = proj.sweepOriginY;

  ctx.save();
  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = lineWidth;
  safeSetLineDash(ctx, dashed ? [7, 4] : []);

  if (ownProp(zone, "fullCircle") === true) {
    ctx.beginPath();
    ctx.arc(ox, oy, rOuter, 0, TAU);
    ctx.stroke();
    if (rInner > 0.5) {
      ctx.beginPath();
      ctx.arc(ox, oy, rInner, 0, TAU);
      ctx.stroke();
    }
    if (label) {
      ctx.fillStyle = strokeColor;
      ctx.font = `bold 10px ${FONT_MONO}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      ctx.fillText(label, ox, oy - Math.min(rOuter, proj.ppiRadius - 30) - 3);
    }
    ctx.restore();
    return;
  }

  const bearingRef = ownProp(zone, "bearingRef");
  if (bearingRef === "T" && !proj.hdgValid) {
    ctx.restore();
    return;
  }

  const rawStart = normalizeDeg360(finiteOr(ownProp(zone, "startBrgDeg"), 0));
  const rawEnd = normalizeDeg360(finiteOr(ownProp(zone, "endBrgDeg"), 90));
  const startScreen = bearingRef === "T"
    ? normalizeDeg360(rawStart - proj.screenUpTrueDeg)
    : normalizeDeg360(proj.hlScreenDeg + rawStart);
  let spanDeg = normalizeDeg360(rawEnd - rawStart);
  if (spanDeg < 0.1) spanDeg = 360;

  const aStart = (startScreen - 90) * DEG_TO_RAD;
  const aEnd = aStart + spanDeg * DEG_TO_RAD;

  ctx.beginPath();
  ctx.arc(ox, oy, rOuter, aStart, aEnd, false);
  ctx.arc(ox, oy, rInner, aEnd, aStart, true);
  ctx.closePath();

  if (fillAlpha > 0) {
    ctx.save();
    ctx.fillStyle = strokeColor;
    ctx.globalAlpha = fillAlpha;
    ctx.fill();
    ctx.restore();
  }
  ctx.stroke();

  if (label) {
    const midRad = aStart + (spanDeg * 0.5) * DEG_TO_RAD;
    const lblR = Math.min((rInner + rOuter) * 0.5, proj.ppiRadius - 34);
    ctx.fillStyle = strokeColor;
    ctx.font = `bold 10px ${FONT_MONO}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, ox + Math.cos(midRad) * lblR, oy + Math.sin(midRad) * lblR);
  }
  ctx.restore();
}

function drawAzAndGuardZones(ctx, state, proj, palette, marksAlpha, blinkOn) {
  const aa = ownObj(state, "arpaAis");
  if (!aa) return;

  ctx.save();
  ctx.globalAlpha = marksAlpha;

  const az1 = ownObj(aa, "az1");
  if (az1 && ownProp(az1, "enabled") === true) {
    drawAnnularSector(ctx, proj, az1, palette.azZoneColor, 0.06, "AZ1", true, 1.3);
  }
  const az2 = ownObj(aa, "az2");
  if (az2 && ownProp(az2, "enabled") === true) {
    drawAnnularSector(ctx, proj, az2, palette.azZoneColor, 0.05, "AZ2", true, 1.3);
  }
  const guard1 = ownObj(aa, "guard1");
  const g1Mode = guard1 ? ownStr(guard1, "mode", "OFF") : "OFF";
  if (guard1 && g1Mode && g1Mode !== "OFF") {
    const triggered = ownProp(guard1, "triggered") === true;
    const col = triggered ? palette.guardZoneAlarmColor : palette.guardZoneColor;
    const fillA = triggered ? (blinkOn ? 0.18 : 0.08) : 0.06;
    drawAnnularSector(
      ctx,
      proj,
      guard1,
      col,
      fillA,
      `G1 ${g1Mode}`,
      false,
      triggered ? 2.1 : 1.4
    );
  }
  const guard2 = ownObj(aa, "guard2");
  const g2Mode = guard2 ? ownStr(guard2, "mode", "OFF") : "OFF";
  if (guard2 && g2Mode && g2Mode !== "OFF") {
    const triggered = ownProp(guard2, "triggered") === true;
    const col = triggered ? palette.guardZoneAlarmColor : palette.guardZoneColor;
    const fillA = triggered ? (blinkOn ? 0.18 : 0.08) : 0.06;
    drawAnnularSector(
      ctx,
      proj,
      guard2,
      col,
      fillA,
      `G2 ${g2Mode}`,
      false,
      triggered ? 2.1 : 1.4
    );
  }
  ctx.restore();
}

function drawParallelIndexLines(ctx, state, proj, palette, marksAlpha) {
  const pi = ownObj(state, "pi");
  const activeSetKey = pi ? ownStr(pi, "activeSet", "OFF") : "OFF";
  if (!pi || !activeSetKey || activeSetKey === "OFF") return;
  const setsObj = ownObj(pi, "sets");
  const set = setsObj ? ownObj(setsObj, activeSetKey) : null;
  if (!set) return;

  const rawLineCount = ownProp(pi, "lineCount");
  const lineCount = rawLineCount === 6 ? 6 : (rawLineCount === 3 ? 3 : 2);
  const offsets = lineCount === 6
    ? [-3, -2, -1, 1, 2, 3]
    : (lineCount === 3 ? [-1, 0, 1] : [-1, 1]);

  const rawBrg = normalizeDeg360(finiteOr(ownProp(set, "bearingDeg"), 0));
  const screenDeg = ownProp(set, "bearingRef") === "R" || !proj.hdgValid
    ? normalizeDeg360(proj.hlScreenDeg + rawBrg)
    : normalizeDeg360(rawBrg - proj.screenUpTrueDeg);
  const rad = screenDeg * DEG_TO_RAD;
  const ux = Math.sin(rad);
  const uy = -Math.cos(rad);
  const nx = Math.cos(rad);
  const ny = Math.sin(rad);

  const maxSpan = computeMaxPpiRaySpan(proj);
  const spacingPx = clamp(finiteOr(ownProp(set, "intervalNm"), 0.5) * proj.pxPerNm, 4, maxSpan);
  const halfLen = ownProp(set, "truncate") === true
    ? clamp((finiteOr(ownProp(set, "lengthNm"), proj.rangeNm) * 0.5) * proj.pxPerNm, 16, maxSpan)
    : maxSpan;

  ctx.save();
  ctx.globalAlpha = marksAlpha;
  ctx.strokeStyle = palette.piLineColor;
  ctx.fillStyle = palette.piLineColor;
  ctx.lineWidth = 1.2;
  safeSetLineDash(ctx, [10, 5]);

  for (let i = 0; i < offsets.length; i++) {
    const dist = offsets[i] * spacingPx;
    const cx = proj.sweepOriginX + nx * dist;
    const cy = proj.sweepOriginY + ny * dist;
    ctx.beginPath();
    ctx.moveTo(cx - ux * halfLen, cy - uy * halfLen);
    ctx.lineTo(cx + ux * halfLen, cy + uy * halfLen);
    ctx.stroke();
  }
  ctx.restore();
}

function resolveEblOffsetOrigin(state, ownship, proj) {
  const ofs = ownObj(state, "eblOffset");
  if (!ofs || ownProp(ofs, "active") !== true) {
    return { xPx: proj.sweepOriginX, yPx: proj.sweepOriginY, isOffset: false };
  }
  const ofsRef = ownProp(ofs, "ref");
  const ofsLat = ownProp(ofs, "originLat");
  const ofsLon = ownProp(ofs, "originLon");
  if (
    ofsRef === "GND" &&
    proj.gpsValid &&
    proj.hdgValid &&
    Number.isFinite(ofsLat) &&
    Number.isFinite(ofsLon) &&
    ownship
  ) {
    const p = projectFar2127LatLonToScreen(ofsLat, ofsLon, ownship, proj);
    if (p) return { xPx: p.xPx, yPx: p.yPx, isOffset: true };
  }
  const ofsRange = ownProp(ofs, "originRangeNm");
  const ofsBrg = ownProp(ofs, "originBearingDeg");
  if (Number.isFinite(ofsRange) && Number.isFinite(ofsBrg)) {
    const trueBrg = proj.hdgValid ? ofsBrg : normalizeDeg360(ofsBrg + proj.screenUpTrueDeg);
    const p = projectFar2127BearingRangeToScreen(trueBrg, ofsRange, proj);
    return { xPx: p.xPx, yPx: p.yPx, isOffset: true };
  }
  const p = mapRadarFracToScreen(ownProp(ofs, "originXFrac"), ownProp(ofs, "originYFrac"), proj);
  return {
    xPx: p.xPx,
    yPx: p.yPx,
    isOffset: true,
  };
}

function drawEblAndVrm(ctx, state, ownship, proj, palette, marksAlpha) {
  const ofsOrigin = resolveEblOffsetOrigin(state, ownship, proj);
  const ofsObj = ownObj(state, "eblOffset");

  ctx.save();
  ctx.globalAlpha = marksAlpha;

  if (ofsOrigin.isOffset) {
    ctx.strokeStyle = palette.ebl1Color;
    ctx.lineWidth = 1.5;
    safeSetLineDash(ctx, []);
    ctx.beginPath();
    ctx.arc(ofsOrigin.xPx, ofsOrigin.yPx, 5.5, 0, TAU);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(ofsOrigin.xPx - 7, ofsOrigin.yPx);
    ctx.lineTo(ofsOrigin.xPx + 7, ofsOrigin.yPx);
    ctx.moveTo(ofsOrigin.xPx, ofsOrigin.yPx - 7);
    ctx.lineTo(ofsOrigin.xPx, ofsOrigin.yPx + 7);
    ctx.stroke();
  }

  const eblSpecs = [
    { slot: 1, obj: ownObj(state, "ebl1"), color: palette.ebl1Color, dash: [8, 5] },
    { slot: 2, obj: ownObj(state, "ebl2"), color: palette.ebl2Color, dash: [10, 4, 2, 4] },
  ];
  for (let i = 0; i < eblSpecs.length; i++) {
    const { slot, obj, color, dash } = eblSpecs[i];
    if (!obj || ownProp(obj, "active") !== true) continue;
    const useOffset = ofsOrigin.isOffset && ofsObj && ownProp(ofsObj, "eblSlot") === slot;
    const ox = useOffset ? ofsOrigin.xPx : proj.sweepOriginX;
    const oy = useOffset ? ofsOrigin.yPx : proj.sweepOriginY;
    const rayLen = Math.hypot(ox - proj.ppiCenterX, oy - proj.ppiCenterY) + proj.ppiRadius + 32;
    const eblDeg = finiteOr(ownProp(obj, "deg"), 0);
    const screenDeg = (ownProp(obj, "ref") === "R" || !proj.hdgValid)
      ? normalizeDeg360(proj.hlScreenDeg + eblDeg)
      : normalizeDeg360(eblDeg - proj.screenUpTrueDeg);
    const rad = (screenDeg - 90) * DEG_TO_RAD;

    ctx.strokeStyle = color;
    ctx.lineWidth = 1.4;
    safeSetLineDash(ctx, dash);
    ctx.beginPath();
    ctx.moveTo(ox, oy);
    ctx.lineTo(ox + Math.cos(rad) * rayLen, oy + Math.sin(rad) * rayLen);
    ctx.stroke();
  }

  const vrmSpecs = [
    { slot: 1, obj: ownObj(state, "vrm1"), color: palette.vrm1Color, dash: [6, 4] },
    { slot: 2, obj: ownObj(state, "vrm2"), color: palette.vrm2Color, dash: [10, 4, 2, 4] },
  ];
  for (let i = 0; i < vrmSpecs.length; i++) {
    const { slot, obj, color, dash } = vrmSpecs[i];
    if (!obj || ownProp(obj, "active") !== true) continue;
    const useOffset = ofsOrigin.isOffset && ofsObj && ownProp(ofsObj, "linkedVrmSlot") === slot;
    const ox = useOffset ? ofsOrigin.xPx : proj.sweepOriginX;
    const oy = useOffset ? ofsOrigin.yPx : proj.sweepOriginY;
    const maxRingR = Math.hypot(ox - proj.ppiCenterX, oy - proj.ppiCenterY) + proj.ppiRadius + 32;
    const rPx = clamp(finiteOr(ownProp(obj, "nm"), 0) * proj.pxPerNm, 0, maxRingR);
    if (!(rPx > 0.5)) continue;

    ctx.strokeStyle = color;
    ctx.lineWidth = 1.4;
    safeSetLineDash(ctx, dash);
    ctx.beginPath();
    ctx.arc(ox, oy, rPx, 0, TAU);
    ctx.stroke();
  }

  ctx.restore();
}

function drawTargetVector(ctx, vectorObj, proj, color, lineWidth = 1.4) {
  if (!vectorObj || ownProp(vectorObj, "visible") !== true) return;
  const p0 = projectFar2127DxDyToScreen(ownProp(vectorObj, "startDxNm"), ownProp(vectorObj, "startDyNm"), proj);
  const p1 = projectFar2127DxDyToScreen(ownProp(vectorObj, "endDxNm"), ownProp(vectorObj, "endDyNm"), proj);
  if (Math.hypot(p1.xPx - p0.xPx, p1.yPx - p0.yPx) < 0.5) return;

  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  safeSetLineDash(ctx, ownProp(vectorObj, "mode") === "REL" ? [5, 3] : []);
  ctx.beginPath();
  ctx.moveTo(p0.xPx, p0.yPx);
  ctx.lineTo(p1.xPx, p1.yPx);
  ctx.stroke();
  ctx.restore();
}

function drawPastPositions(ctx, dots, proj, color) {
  if (!Array.isArray(dots) || dots.length === 0) return;
  ctx.save();
  ctx.fillStyle = color;
  const n = dots.length;
  for (let i = 0; i < n; i++) {
    const d = dots[i];
    if (!d || typeof d !== "object") continue;
    const dx = ownProp(d, "dxNm");
    const dy = ownProp(d, "dyNm");
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) continue;
    const pt = projectFar2127DxDyToScreen(dx, dy, proj);
    if (!pt.inPpiDisk) continue;
    ctx.globalAlpha = 0.35 + ((i + 1) / n) * 0.55;
    ctx.beginPath();
    ctx.arc(pt.xPx, pt.yPx, 2.0, 0, TAU);
    ctx.fill();
  }
  ctx.restore();
}

function drawSelectionBrackets(ctx, x, y, halfSize, color) {
  const b = halfSize;
  const arm = 4;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.3;
  safeSetLineDash(ctx, []);
  ctx.beginPath();
  ctx.moveTo(x - b, y - b + arm);
  ctx.lineTo(x - b, y - b);
  ctx.lineTo(x - b + arm, y - b);
  ctx.moveTo(x + b - arm, y - b);
  ctx.lineTo(x + b, y - b);
  ctx.lineTo(x + b, y - b + arm);
  ctx.moveTo(x + b, y + b - arm);
  ctx.lineTo(x + b, y + b);
  ctx.lineTo(x + b - arm, y + b);
  ctx.moveTo(x - b + arm, y + b);
  ctx.lineTo(x - b, y + b);
  ctx.lineTo(x - b, y + b - arm);
  ctx.stroke();
  ctx.restore();
}

function buildFusionDangerMaps(aa) {
  const byTtId = Object.create(null);
  const byMmsi = Object.create(null);
  if (!aa || typeof aa !== "object") return { byTtId, byMmsi };

  const arpaTargets = ownProp(aa, "arpaTargets");
  if (Array.isArray(arpaTargets)) {
    for (let i = 0; i < arpaTargets.length; i++) {
      const t = arpaTargets[i];
      if (!t || typeof t !== "object") continue;
      const danger =
        ownProp(t, "dangerous") === true ||
        ownProp(t, "ttOrigDangerous") === true ||
        ownProp(t, "aisOrigDangerous") === true;
      if (!danger) continue;
      const tid = safePrimitiveText(ownProp(t, "targetId"), "");
      if (tid.length > 0) byTtId[tid] = true;
      const fm = safePrimitiveText(ownProp(t, "fusedWithMmsi"), "");
      if (fm.length > 0) byMmsi[fm] = true;
    }
  }

  const aisObj = ownObj(aa, "ais");
  const aisTargets = aisObj ? ownProp(aisObj, "targets") : null;
  if (Array.isArray(aisTargets)) {
    for (let i = 0; i < aisTargets.length; i++) {
      const a = aisTargets[i];
      if (!a || typeof a !== "object") continue;
      const danger =
        ownProp(a, "dangerous") === true ||
        ownProp(a, "aisState") === "DANGEROUS" ||
        ownProp(a, "aisOrigDangerous") === true;
      if (!danger) continue;
      const mmsi = safePrimitiveText(ownProp(a, "mmsi"), "");
      if (mmsi.length > 0) byMmsi[mmsi] = true;
      const ft = safePrimitiveText(ownProp(a, "fusedWithTargetId"), "");
      if (ft.length > 0) byTtId[ft] = true;
    }
  }

  const fusionObj = ownObj(aa, "fusion");
  const pairs = fusionObj ? ownProp(fusionObj, "pairs") : null;
  if (Array.isArray(pairs)) {
    for (let i = 0; i < pairs.length; i++) {
      const pair = pairs[i];
      if (!pair || typeof pair !== "object") continue;
      const danger = Boolean(
        ownProp(pair, "dangerous") === true ||
        ownProp(pair, "ttDangerous") === true ||
        ownProp(pair, "aisDangerous") === true ||
        ownProp(pair, "ttOrigDangerous") === true ||
        ownProp(pair, "aisOrigDangerous") === true
      );
      if (!danger) continue;
      const tid = safePrimitiveText(ownProp(pair, "targetId"), "");
      const mmsi = safePrimitiveText(ownProp(pair, "mmsi"), "");
      if (tid.length > 0) byTtId[tid] = true;
      if (mmsi.length > 0) byMmsi[mmsi] = true;
    }
  }

  return { byTtId, byMmsi };
}

function drawAisAndArpaTargets(ctx, state, proj, palette, blinkOn) {
  const aa = ownObj(state, "arpaAis");
  if (!aa) return;

  const fusionObj = ownObj(aa, "fusion");
  const fusionOn = Boolean(fusionObj && ownProp(fusionObj, "enabled") === true);
  const fusionPriority = fusionObj && ownProp(fusionObj, "priority") === "AIS" ? "AIS" : "TT";
  const rawSlots = ownProp(aa, "targetDataSlots");
  const selectedSlots = Array.isArray(rawSlots) ? rawSlots : [];
  const cullBound = proj.ppiRadius + 32;
  const fusedDanger = fusionOn ? buildFusionDangerMaps(aa) : null;

  // 1) AIS targets (up to 1000)
  const aisObj = ownObj(aa, "ais");
  const aisList = aisObj ? ownProp(aisObj, "targets") : null;
  if (aisObj && ownProp(aisObj, "displayMode") !== "OFF" && Array.isArray(aisList)) {
    const denseMode = aisList.length > 80;
    const scaledSymOn = ownProp(aisObj, "scaledSymbolOn") !== false;
    for (let i = 0; i < aisList.length; i++) {
      const a = aisList[i];
      if (!a || typeof a !== "object") continue;
      const dxNm = ownProp(a, "dxNm");
      const dyNm = ownProp(a, "dyNm");
      if (!Number.isFinite(dxNm) || !Number.isFinite(dyNm)) continue;
      const isFused = ownProp(a, "fused") === true;
      if (fusionOn && isFused && fusionPriority === "TT") continue;

      const pt = projectFar2127DxDyToScreen(dxNm, dyNm, proj);
      if (
        Math.abs(pt.xPx - proj.ppiCenterX) > cullBound ||
        Math.abs(pt.yPx - proj.ppiCenterY) > cullBound
      ) {
        continue;
      }

      const rawMmsi = ownProp(a, "mmsi");
      const mmsiStr = safePrimitiveText(rawMmsi, "");
      const fusedTid = safePrimitiveText(ownProp(a, "fusedWithTargetId"), "");
      const aisState = ownProp(a, "aisState");
      const partnerDanger = Boolean(
        fusedDanger &&
        isFused &&
        ((mmsiStr.length > 0 && fusedDanger.byMmsi[mmsiStr]) ||
          (fusedTid.length > 0 && fusedDanger.byTtId[fusedTid]))
      );
      const isDangerous = ownProp(a, "dangerous") === true || aisState === "DANGEROUS" || partnerDanger;
      const isLost = ownProp(a, "lost") === true || aisState === "LOST";
      const isSelected =
        ownProp(a, "selected") === true ||
        aisState === "SELECTED" ||
        (rawMmsi !== undefined && selectedSlots.includes(rawMmsi));
      const isActivated =
        ownProp(a, "activated") === true ||
        aisState === "ACTIVATED" ||
        isSelected ||
        isDangerous;
      const col = isDangerous ? palette.dangerColor : (isLost ? palette.warningColor : palette.aisColor);

      const pastPos = ownProp(a, "pastPositions");
      if (!isLost && isActivated && Array.isArray(pastPos) && pastPos.length > 0) {
        drawPastPositions(ctx, pastPos, proj, col);
      }
      const vecObj = ownObj(a, "vector");
      if (!isLost && isActivated && vecObj && ownProp(vecObj, "visible") === true) {
        drawTargetVector(ctx, vecObj, proj, col, isDangerous ? 1.8 : 1.2);
      }

      const rawHdg = ownProp(a, "hdgDeg");
      const hdgTrue = Number.isFinite(rawHdg) ? rawHdg : finiteOr(ownProp(a, "cogDeg"), 0);
      const rotRad = normalizeDeg360(hdgTrue - proj.screenUpTrueDeg) * DEG_TO_RAD;
      const cosR = Math.cos(rotRad);
      const sinR = Math.sin(rotRad);
      const ax = pt.xPx;
      const ay = pt.yPx;

      ctx.save();
      ctx.strokeStyle = col;
      ctx.lineWidth = isDangerous ? 2.0 : 1.3;
      safeSetLineDash(ctx, []);

      // Scaled ship outline at <= 1.5 NM when large enough (direct cos/sin transform — zero translate/rotate!)
      let drewScaled = false;
      const lenM = ownProp(a, "lengthM");
      const beamM = ownProp(a, "beamM");
      if (
        ownProp(a, "scaledOutline") === true &&
        scaledSymOn &&
        typeof lenM === "number" && Number.isFinite(lenM) && lenM > 0 &&
        typeof beamM === "number" && Number.isFinite(beamM) && beamM > 0
      ) {
        const lenPx = (lenM / 1852) * proj.pxPerNm;
        const beamPx = (beamM / 1852) * proj.pxPerNm;
        if (
          Number.isFinite(lenPx) && Number.isFinite(beamPx) &&
          lenPx >= 10 && lenPx <= 160 &&
          beamPx >= 4 && beamPx <= 80
        ) {
          const hl = lenPx * 0.5;
          const hb = beamPx * 0.5;
          const sh = hl * 0.45;
          ctx.beginPath();
          ctx.moveTo(ax + hl * sinR, ay - hl * cosR);
          ctx.lineTo(ax + hb * cosR + sh * sinR, ay + hb * sinR - sh * cosR);
          ctx.lineTo(ax + hb * cosR - hl * sinR, ay + hb * sinR + hl * cosR);
          ctx.lineTo(ax - hb * cosR - hl * sinR, ay - hb * sinR + hl * cosR);
          ctx.lineTo(ax - hb * cosR + sh * sinR, ay - hb * sinR - sh * cosR);
          ctx.closePath();
          ctx.stroke();
          drewScaled = true;
        }
      }

      if (!drewScaled) {
        const triH = isActivated ? 10 : 7;
        const triW = isActivated ? 5.5 : 3.8;
        const baseY = triH * 0.72;
        ctx.beginPath();
        ctx.moveTo(ax + triH * sinR, ay - triH * cosR);
        ctx.lineTo(ax + triW * cosR - baseY * sinR, ay + triW * sinR + baseY * cosR);
        ctx.lineTo(ax - triW * cosR - baseY * sinR, ay - triW * sinR + baseY * cosR);
        ctx.closePath();
        ctx.stroke();
      }

      if (!isLost && isActivated) {
        ctx.beginPath();
        ctx.moveTo(ax + 10 * sinR, ay - 10 * cosR);
        ctx.lineTo(ax + 18 * sinR, ay - 18 * cosR);
        const rotRate = ownProp(a, "rotDegPerMin");
        if (Number.isFinite(rotRate) && Math.abs(rotRate) > 2) {
          const tick = rotRate > 0 ? 5 : -5;
          ctx.lineTo(ax + tick * cosR + 18 * sinR, ay + tick * sinR - 18 * cosR);
        }
        ctx.stroke();
      }
      ctx.restore();

      if (isLost) {
        ctx.save();
        ctx.strokeStyle = palette.warningColor;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(ax - 7, ay - 7);
        ctx.lineTo(ax + 7, ay + 7);
        ctx.moveTo(ax + 7, ay - 7);
        ctx.lineTo(ax - 7, ay + 7);
        ctx.stroke();
        ctx.restore();
      }

      // Merged [FUSION] AIS-priority outer TT circle ring
      if (fusionOn && isFused && fusionPriority === "AIS") {
        ctx.save();
        ctx.strokeStyle = isDangerous ? palette.dangerColor : palette.ttColor;
        ctx.lineWidth = 1.4;
        safeSetLineDash(ctx, []);
        ctx.beginPath();
        ctx.arc(ax, ay, 11, 0, TAU);
        ctx.stroke();
        ctx.restore();
      }

      if (isDangerous && blinkOn) {
        ctx.save();
        ctx.strokeStyle = palette.dangerColor;
        ctx.lineWidth = 1.6;
        safeSetLineDash(ctx, [3, 3]);
        ctx.beginPath();
        ctx.arc(ax, ay, 14, 0, TAU);
        ctx.stroke();
        ctx.restore();
      }

      if (isSelected) {
        drawSelectionBrackets(ctx, ax, ay, 13, palette.cursorColor);
      }

      if (!denseMode || isSelected || isDangerous || isFused) {
        if (isActivated || isFused) {
          ctx.save();
          ctx.fillStyle = col;
          ctx.font = `10px ${FONT_MONO}`;
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          const nameStr = safePrimitiveText(ownProp(a, "name"), "");
          const tag = fusionOn && isFused
            ? `${fusedTid || "AIS"} [FUSION]`
            : (nameStr.length > 0 ? nameStr.slice(0, 12) : mmsiStr);
          if (tag.length > 0) {
            ctx.fillText(tag, ax + 12, ay - 4);
          }
          ctx.restore();
        }
      }
    }
  }

  // 2) ARPA TT targets (up to 100)
  const ttList = ownProp(aa, "arpaTargets");
  if (Array.isArray(ttList)) {
    for (let i = 0; i < ttList.length; i++) {
      const t = ttList[i];
      if (!t || typeof t !== "object") continue;
      const dxNm = ownProp(t, "dxNm");
      const dyNm = ownProp(t, "dyNm");
      if (!Number.isFinite(dxNm) || !Number.isFinite(dyNm)) continue;
      const isFused = ownProp(t, "fused") === true;
      if (fusionOn && isFused && fusionPriority === "AIS") continue;

      const pt = projectFar2127DxDyToScreen(dxNm, dyNm, proj);
      if (
        Math.abs(pt.xPx - proj.ppiCenterX) > cullBound ||
        Math.abs(pt.yPx - proj.ppiCenterY) > cullBound
      ) {
        continue;
      }

      const tId = safePrimitiveText(ownProp(t, "targetId"), "");
      const fusedMmsiStr = safePrimitiveText(ownProp(t, "fusedWithMmsi"), "");
      const ttStatus = ownProp(t, "status");
      const isLost = ttStatus === "lost";
      const isAcq = ttStatus === "acquiring";
      const partnerDanger = Boolean(
        fusedDanger &&
        isFused &&
        ((tId.length > 0 && fusedDanger.byTtId[tId]) ||
          (fusedMmsiStr.length > 0 && fusedDanger.byMmsi[fusedMmsiStr]))
      );
      const isDangerous = ownProp(t, "dangerous") === true || partnerDanger;
      const isRef = ownProp(t, "referenceTarget") === true;
      const isSelected = tId.length > 0 && selectedSlots.includes(tId);
      const col = isDangerous
        ? palette.dangerColor
        : (isLost ? palette.warningColor : (isRef ? palette.refTargetColor : palette.ttColor));

      const pastPos = ownProp(t, "pastPositions");
      if (!isLost && Array.isArray(pastPos) && pastPos.length > 0) {
        drawPastPositions(ctx, pastPos, proj, col);
      }
      const vecObj = ownObj(t, "vector");
      if (!isLost && vecObj && ownProp(vecObj, "visible") === true) {
        drawTargetVector(ctx, vecObj, proj, col, isDangerous ? 2.0 : 1.5);
      }

      ctx.save();
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      ctx.lineWidth = isDangerous ? 2.1 : 1.5;

      if (isLost) {
        safeSetLineDash(ctx, []);
        ctx.beginPath();
        ctx.moveTo(pt.xPx - 7, pt.yPx - 7);
        ctx.lineTo(pt.xPx + 7, pt.yPx + 7);
        ctx.moveTo(pt.xPx + 7, pt.yPx - 7);
        ctx.lineTo(pt.xPx - 7, pt.yPx + 7);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(pt.xPx, pt.yPx, 8, 0, TAU);
        ctx.stroke();
      } else if (isAcq) {
        safeSetLineDash(ctx, [3, 3]);
        ctx.beginPath();
        ctx.arc(pt.xPx, pt.yPx, 8.5, 0, TAU);
        ctx.stroke();
        safeSetLineDash(ctx, []);
        ctx.beginPath();
        ctx.arc(pt.xPx, pt.yPx, 1.8, 0, TAU);
        ctx.fill();
      } else {
        safeSetLineDash(ctx, []);
        ctx.beginPath();
        ctx.arc(pt.xPx, pt.yPx, 8, 0, TAU);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(pt.xPx, pt.yPx, 2, 0, TAU);
        ctx.fill();
      }

      // Merged [FUSION] TT-priority inner AIS triangle cue
      if (fusionOn && isFused && fusionPriority === "TT") {
        ctx.strokeStyle = isDangerous ? palette.dangerColor : palette.aisColor;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(pt.xPx, pt.yPx - 5.5);
        ctx.lineTo(pt.xPx + 4.5, pt.yPx + 4);
        ctx.lineTo(pt.xPx - 4.5, pt.yPx + 4);
        ctx.closePath();
        ctx.stroke();
      }

      if (isDangerous && blinkOn) {
        ctx.strokeStyle = palette.dangerColor;
        ctx.lineWidth = 1.6;
        safeSetLineDash(ctx, [4, 3]);
        ctx.beginPath();
        ctx.arc(pt.xPx, pt.yPx, 13.5, 0, TAU);
        ctx.stroke();
      }

      if (isRef) {
        safeSetLineDash(ctx, []);
        ctx.strokeStyle = palette.refTargetColor;
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        ctx.moveTo(pt.xPx, pt.yPx - 12);
        ctx.lineTo(pt.xPx + 12, pt.yPx);
        ctx.lineTo(pt.xPx, pt.yPx + 12);
        ctx.lineTo(pt.xPx - 12, pt.yPx);
        ctx.closePath();
        ctx.stroke();
      }
      ctx.restore();

      if (isSelected) {
        drawSelectionBrackets(ctx, pt.xPx, pt.yPx, 13, palette.cursorColor);
      }

      // Label
      ctx.save();
      ctx.fillStyle = col;
      ctx.font = `bold 10px ${FONT_MONO}`;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      let tag = tId || `T${pad2(finiteOr(ownProp(t, "targetNumber"), i + 1))}`;
      if (isRef) tag += " R";
      if (isLost) tag += " LOST";
      if (fusionOn && isFused) tag += " [FUSION]";
      ctx.fillText(tag, pt.xPx + 12, pt.yPx + 2);
      ctx.restore();
    }
  }
}

function drawTrialManeuverOverlay(ctx, state, proj, palette, blinkOn) {
  const tr = ownObj(state, "trialResult");
  const aa = ownObj(state, "arpaAis");
  const trialCfg = aa ? ownObj(aa, "trial") : null;
  const trialMode = trialCfg ? ownStr(trialCfg, "mode", "OFF") : "OFF";
  const trActive = Boolean(tr && ownProp(tr, "active") === true);
  if (!trActive && (!trialMode || trialMode === "OFF")) return;

  ctx.save();
  // Predicted ownship path
  const ownPath = tr ? ownProp(tr, "ownshipPath") : null;
  if (Array.isArray(ownPath) && ownPath.length >= 2) {
    ctx.strokeStyle = palette.trialColor;
    ctx.lineWidth = 2.0;
    safeSetLineDash(ctx, [7, 4]);
    ctx.beginPath();
    let started = false;
    for (let i = 0; i < ownPath.length; i++) {
      const node = ownPath[i];
      if (!node || typeof node !== "object") continue;
      const dx = ownProp(node, "dxNm");
      const dy = ownProp(node, "dyNm");
      if (!Number.isFinite(dx) || !Number.isFinite(dy)) continue;
      const p = projectFar2127DxDyToScreen(dx, dy, proj);
      if (!started) {
        ctx.moveTo(p.xPx, p.yPx);
        started = true;
      } else {
        ctx.lineTo(p.xPx, p.yPx);
      }
    }
    if (started) ctx.stroke();
  }

  // Predicted target trial vectors
  const trTargets = tr ? ownProp(tr, "targets") : null;
  if (Array.isArray(trTargets)) {
    for (let i = 0; i < trTargets.length; i++) {
      const item = trTargets[i];
      if (!item || typeof item !== "object") continue;
      const vec = ownObj(item, "vector");
      if (!vec || ownProp(vec, "visible") !== true) continue;
      const p0 = projectFar2127DxDyToScreen(ownProp(vec, "startDxNm"), ownProp(vec, "startDyNm"), proj);
      const p1 = projectFar2127DxDyToScreen(ownProp(vec, "endDxNm"), ownProp(vec, "endDyNm"), proj);
      const tDanger = ownProp(item, "trialDangerous") === true;
      ctx.strokeStyle = tDanger ? palette.dangerColor : palette.trialColor;
      ctx.lineWidth = tDanger ? 2.0 : 1.5;
      safeSetLineDash(ctx, [4, 4]);
      ctx.beginPath();
      ctx.moveTo(p0.xPx, p0.yPx);
      ctx.lineTo(p1.xPx, p1.yPx);
      ctx.stroke();
    }
  }

  // Prominent flashing "T" symbol at bottom of PPI (spans multiple 16x16 lattice points!)
  const badgeW = 148;
  const badgeH = 38;
  const bx = proj.ppiCenterX - badgeW * 0.5;
  const by = proj.ppiCenterY + proj.ppiRadius - 72;
  safeSetLineDash(ctx, []);
  ctx.fillStyle = blinkOn ? palette.trialColor : palette.panelBgActive;
  ctx.fillRect(bx, by, badgeW, badgeH);
  ctx.strokeStyle = palette.trialColor;
  ctx.lineWidth = 2;
  ctx.strokeRect(bx, by, badgeW, badgeH);

  ctx.fillStyle = blinkOn ? palette.ppiFill : palette.trialColor;
  ctx.font = `bold 20px ${FONT_MONO}`;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText("T", bx + 12, by + badgeH * 0.5);

  const rawCue = tr ? ownStr(tr, "statusCue", "") : "";
  const label = rawCue.length > 0 ? rawCue : `TRIAL ${trialMode}`;
  ctx.font = `bold 11px ${FONT_MONO}`;
  ctx.fillText(label, bx + 34, by + 13);
  if (trialCfg) {
    const tc = formatDeg0(ownProp(trialCfg, "trialCourseDeg"));
    const ts = finiteOr(ownProp(trialCfg, "trialSpeedKn"), 0).toFixed(1);
    ctx.font = `10px ${FONT_MONO}`;
    ctx.fillText(`C:${tc}° S:${ts}kn`, bx + 34, by + 27);
  }
  ctx.restore();
}

function drawCrosshairCursor(ctx, state, proj, palette) {
  const cur = ownObj(state, "cursor");
  if (!cur || ownProp(cur, "region") !== "ppi") return;
  const cx = finiteOr(ownProp(cur, "xPx"), proj.ppiCenterX);
  const cy = finiteOr(ownProp(cur, "yPx"), proj.ppiCenterY);
  const isLarge = ownProp(cur, "size") === "LARGE";

  ctx.save();
  ctx.strokeStyle = palette.cursorColor;
  ctx.lineWidth = 1.2;
  safeSetLineDash(ctx, []);
  const gap = isLarge ? 6 : 4;
  const arm = isLarge ? proj.ppiRadius * 2.5 : 14;

  ctx.beginPath();
  ctx.moveTo(cx - arm, cy);
  ctx.lineTo(cx - gap, cy);
  ctx.moveTo(cx + gap, cy);
  ctx.lineTo(cx + arm, cy);
  ctx.moveTo(cx, cy - arm);
  ctx.lineTo(cx, cy - gap);
  ctx.moveTo(cx, cy + gap);
  ctx.lineTo(cx, cy + arm);
  ctx.stroke();
  ctx.restore();
}

function drawInPpiBadges(ctx, state, proj, palette, lang) {
  const badges = [];
  const zoomObj = ownObj(state, "zoom");
  const offCtr = ownObj(state, "offCenter");
  const pm31Obj = ownObj(state, "pm31");
  const dspObj = ownObj(state, "dsp");
  const sigSum = ownObj(state, "lastSignalSummary");
  const fixObj = ownObj(state, "fixtures");

  // Priority 1: Critical hardware & sensor faults (NEVER evicted behind informational mode badges)
  if (fixObj) {
    if (ownProp(fixObj, "triggerFault") === true) badges.push({ text: "TRIG FAULT", color: palette.dangerColor });
    if (ownProp(fixObj, "videoFault") === true) badges.push({ text: "VIDEO FAULT", color: palette.dangerColor });
    if (ownProp(fixObj, "azimuthFault") === true) badges.push({ text: "AZIMUTH FAULT", color: palette.dangerColor });
    if (ownProp(fixObj, "headlineFault") === true) badges.push({ text: "HEADLINE FAULT", color: palette.dangerColor });
  }
  if (!proj.hdgValid) {
    badges.push({ text: "HDG LOST (HU)", color: palette.dangerColor });
  }
  // Priority 2: Safety & RF performance alerts
  if (
    (dspObj && ownProp(dspObj, "sartMode") === true) ||
    (sigSum && ownProp(sigSum, "sartActive") === true)
  ) {
    badges.push({ text: tFar2127(lang, "status.sartActive"), color: palette.dangerColor });
  }
  if (pm31Obj && ownProp(pm31Obj, "active") === true) {
    const pmDeg = Boolean(
      ownProp(pm31Obj, "degraded") === true ||
      (fixObj && ownProp(fixObj, "pmDegraded") === true)
    );
    badges.push({
      text: pmDeg ? tFar2127(lang, "status.pm31Degraded") : tFar2127(lang, "status.pm31Active"),
      color: pmDeg ? palette.dangerColor : palette.pmArcColor,
    });
  }
  // Priority 3: Informational display modes
  if (zoomObj && ownProp(zoomObj, "active") === true) {
    badges.push({ text: "2x ZOOM", color: palette.textAccent });
  }
  if (offCtr && ownProp(offCtr, "active") === true) {
    badges.push({ text: "OFF CTR", color: palette.textAccent });
  }

  if (badges.length === 0) return;

  ctx.save();
  ctx.font = `bold 11px ${FONT_MONO}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  let y = proj.ppiCenterY - proj.ppiRadius + 46;
  const maxBadges = Math.min(badges.length, 6);
  for (let i = 0; i < maxBadges; i++) {
    const b = badges[i];
    const w = Math.max(92, safeMeasureWidth(ctx, b.text) + 18);
    const x = proj.ppiCenterX - w * 0.5;
    ctx.fillStyle = rgbaStr(palette.panelBgRgb, 0.85);
    ctx.fillRect(x, y, w, 19);
    ctx.strokeStyle = b.color;
    ctx.lineWidth = 1.2;
    ctx.strokeRect(x, y, w, 19);
    ctx.fillStyle = b.color;
    ctx.fillText(b.text, proj.ppiCenterX, y + 10);
    y += 22;
  }
  ctx.restore();
}

function drawCompassRose(ctx, proj, palette, watchFrozen) {
  const cx = proj.ppiCenterX;
  const cy = proj.ppiCenterY;
  const rOuter = proj.ppiRadius;

  ctx.save();
  // Outer rim strictly at R = 430 (zero pixels outside R = 430 for 10px box clearance)
  ctx.strokeStyle = watchFrozen ? palette.dangerColor : palette.compassColor;
  ctx.lineWidth = watchFrozen ? 2.5 : 1.5;
  safeSetLineDash(ctx, []);
  ctx.beginPath();
  ctx.arc(cx, cy, rOuter, 0, TAU);
  ctx.stroke();

  // Inward ticks only: 430 -> 426 / 421 / 416
  for (let d = 0; d < 360; d++) {
    const isMajor = d % 10 === 0;
    const isMid = !isMajor && d % 5 === 0;
    const screenDeg = normalizeDeg360(d - proj.displayUpDeg);
    const rad = (screenDeg - 90) * DEG_TO_RAD;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const rIn = isMajor ? rOuter - 14 : (isMid ? rOuter - 9 : rOuter - 4.5);

    ctx.strokeStyle = palette.compassColor;
    ctx.globalAlpha = isMajor ? 0.95 : (isMid ? 0.72 : 0.40);
    ctx.lineWidth = isMajor ? 1.5 : 1.0;
    ctx.beginPath();
    ctx.moveTo(cx + cos * rOuter, cy + sin * rOuter);
    ctx.lineTo(cx + cos * rIn, cy + sin * rIn);
    ctx.stroke();
  }

  // Degree labels strictly inside at R = 402
  ctx.globalAlpha = 0.95;
  ctx.fillStyle = palette.compassColor;
  ctx.font = `bold 11px ${FONT_MONO}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const rLbl = rOuter - 28;
  for (let d = 0; d < 360; d += 30) {
    const screenDeg = normalizeDeg360(d - proj.displayUpDeg);
    const rad = (screenDeg - 90) * DEG_TO_RAD;
    const lx = cx + Math.cos(rad) * rLbl;
    const ly = cy + Math.sin(rad) * rLbl;
    const txt = proj.hdgValid ? pad3(d) : `${pad3(d)}R`;
    ctx.fillText(txt, lx, ly);
  }
  ctx.restore();
}

/* ========================================================================== *
 * 5. All 51 Interactive SXGA Boxes, Menu 1-9, Target List & Diagnostic Cards
 * ========================================================================== */

function readSelfTestMode(state) {
  const st = ownObj(state, "selfTest");
  const mode = st ? ownStr(st, "mode", "none") : "none";
  return (mode === "self-test" || mode === "panel-test" || mode === "confirm-factory-reset" || mode === "lcd-test")
    ? mode
    : "none";
}

function drawBoxFrame(ctx, box, palette, opts = {}) {
  const safeOpts = opts && typeof opts === "object" ? opts : {};
  const hovered = ownProp(safeOpts, "hovered") === true || ownProp(safeOpts, "hover") === true;
  const active = ownProp(safeOpts, "active") === true;
  const danger = ownProp(safeOpts, "danger") === true;
  const warning = ownProp(safeOpts, "warning") === true;
  const rawBg = ownProp(safeOpts, "customBg");
  const customBg = typeof rawBg === "string" && rawBg.length > 0 ? rawBg : null;
  const rawBorder = ownProp(safeOpts, "customBorder");
  const customBorder = typeof rawBorder === "string" && rawBorder.length > 0 ? rawBorder : null;
  const rawAccent = ownProp(safeOpts, "accentBarColor");
  const accentBarColor = typeof rawAccent === "string" && rawAccent.length > 0 ? rawAccent : null;

  let bg = customBg || palette.panelBg;
  let border = customBorder || palette.panelBorder;
  let borderW = 1;

  if (active) {
    bg = customBg || palette.panelBgActive;
    border = customBorder || palette.panelBorderActive;
    borderW = 1.4;
  }
  if (danger) {
    bg = customBg || palette.panelBgActive;
    border = palette.dangerColor;
    borderW = 1.6;
  } else if (warning) {
    border = palette.warningColor;
    borderW = 1.4;
  }
  if (hovered) {
    bg = customBg || palette.panelBgHover;
    border = palette.panelBorderActive;
    borderW = 1.6;
  }

  ctx.save();
  safeSetLineDash(ctx, []);
  ctx.fillStyle = bg;
  ctx.fillRect(box.x, box.y, box.w, box.h);

  if (accentBarColor) {
    ctx.fillStyle = accentBarColor;
    ctx.fillRect(box.x + 1, box.y + 1, 4, Math.max(0, box.h - 2));
  }

  ctx.strokeStyle = border;
  ctx.lineWidth = borderW;
  ctx.strokeRect(box.x + 0.5, box.y + 0.5, box.w - 1, box.h - 1);
  ctx.restore();
}

function drawDspBarBox(ctx, box, palette, hovered, title, valueText, fillFrac, barColor, active = false) {
  drawBoxFrame(ctx, box, palette, { hovered, active });
  ctx.save();
  ctx.font = `bold 10px ${FONT_SANS}`;
  ctx.fillStyle = palette.textSecondary;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillText(title, box.x + 6, box.y + 3);

  ctx.font = `bold 11px ${FONT_MONO}`;
  ctx.fillStyle = palette.textPrimary;
  ctx.textAlign = "right";
  ctx.fillText(valueText, box.x + box.w - 6, box.y + 2);

  // Solid horizontal gauge spanning y = box.y + 18 .. box.y + 27 (crosses y = 64 lattice!)
  const gx = box.x + 6;
  const gy = box.y + 18;
  const gw = Math.max(8, box.w - 12);
  const gh = Math.max(4, box.h - 21);
  ctx.fillStyle = palette.barTrack;
  ctx.fillRect(gx, gy, gw, gh);

  const fw = Math.round(gw * clamp(fillFrac, 0, 1));
  if (fw > 0) {
    ctx.fillStyle = barColor;
    ctx.fillRect(gx, gy, fw, gh);
  }
  ctx.restore();
}

function drawLeftDspExtraBadges(ctx, state, palette, activeEchoResult = null) {
  const dspObj = ownObj(state, "dsp");
  const pm31Obj = ownObj(state, "pm31");
  const fixObj = ownObj(state, "fixtures");
  const items = [];

  // Safety & diagnostic pills prioritized FIRST so DSP filters never evict SART or PM-31
  if (dspObj && ownProp(dspObj, "sartMode") === true) {
    items.push({ lbl: "SART MODE", col: palette.dangerColor, isPm31: false });
  }
  if (pm31Obj && ownProp(pm31Obj, "active") === true) {
    const pmDeg = Boolean(
      ownProp(pm31Obj, "degraded") === true ||
      (fixObj && ownProp(fixObj, "pmDegraded") === true)
    );
    const echoPmLvl = activeEchoResult ? ownProp(activeEchoResult, "pmArcLevel") : undefined;
    const statePmLvl = ownProp(pm31Obj, "arcLevel");
    const pmLevelFrac = clamp(
      Number.isFinite(echoPmLvl) ? echoPmLvl : finiteOr(statePmLvl, pmDeg ? 0.3 : 0.9),
      0,
      1
    );
    items.push({
      lbl: pmDeg ? "PM-31 -10dB" : "PM-31 ON",
      col: pmDeg ? palette.dangerColor : palette.pmArcColor,
      isPm31: true,
      pmLevelFrac,
    });
  }
  if (dspObj && ownProp(dspObj, "noiseRej") === "ON") {
    items.push({ lbl: "NOISE REJ", col: palette.textAccent, isPm31: false });
  }
  if (dspObj && ownProp(dspObj, "secondEchoRej") === "ON") {
    items.push({ lbl: "2ND REJ", col: palette.textAccent, isPm31: false });
  }
  const wiperVal = dspObj ? ownStr(dspObj, "wiper", "OFF") : "OFF";
  if (wiperVal.length > 0 && wiperVal !== "OFF") {
    items.push({ lbl: `WIPER ${wiperVal}`, col: palette.textAccent, isPm31: false });
  }
  if (items.length === 0) return;

  // All 5 pills stay within x = 8..122, y = 182..300 (strictly outside r = 430 PPI disk!)
  ctx.save();
  let y = 182;
  for (let i = 0; i < Math.min(items.length, 5); i++) {
    const it = items[i];
    if (it.isPm31) {
      const h = 33;
      ctx.fillStyle = palette.panelBg;
      ctx.fillRect(8, y, 114, h);
      ctx.strokeStyle = it.col;
      ctx.lineWidth = 1;
      ctx.strokeRect(8.5, y + 0.5, 113, h - 1);

      ctx.font = `bold 10px ${FONT_MONO}`;
      ctx.fillStyle = it.col;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(it.lbl, 65, y + 9);

      // Compact calibrated PM-31 RF level scale bar (-10 dB .. 0 dB)
      const gx = 14;
      const gy = y + 17;
      const gw = 102;
      const gh = 5;
      ctx.fillStyle = palette.barTrack;
      ctx.fillRect(gx, gy, gw, gh);
      const fw = Math.round(gw * it.pmLevelFrac);
      if (fw > 0) {
        ctx.fillStyle = it.col;
        ctx.fillRect(gx, gy, fw, gh);
      }
      ctx.font = `8px ${FONT_MONO}`;
      ctx.fillStyle = palette.textSecondary;
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillText("-10", gx, gy + 6);
      ctx.textAlign = "right";
      ctx.fillText("0dB", gx + gw, gy + 6);
      y += h + 3;
    } else {
      const h = 18;
      ctx.fillStyle = palette.panelBg;
      ctx.fillRect(8, y, 114, h);
      ctx.strokeStyle = it.col;
      ctx.lineWidth = 1;
      ctx.strokeRect(8.5, y + 0.5, 113, h - 1);
      ctx.font = `bold 10px ${FONT_MONO}`;
      ctx.fillStyle = it.col;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(it.lbl, 65, y + 9);
      y += h + 3;
    }
  }
  ctx.restore();
}

function resolveTargetSlotEntity(arpaAis, ref) {
  if (!arpaAis || typeof arpaAis !== "object" || ref === null || ref === undefined || ref === "") return null;
  const arpaTargets = ownProp(arpaAis, "arpaTargets");
  if (Array.isArray(arpaTargets)) {
    for (let i = 0; i < arpaTargets.length; i++) {
      const t = arpaTargets[i];
      if (t && typeof t === "object" && ownProp(t, "targetId") === ref) {
        return { kind: "TT", data: t };
      }
    }
  }
  const aisObj = ownObj(arpaAis, "ais");
  const aisTargets = aisObj ? ownProp(aisObj, "targets") : null;
  if (Array.isArray(aisTargets)) {
    for (let i = 0; i < aisTargets.length; i++) {
      const a = aisTargets[i];
      if (a && typeof a === "object" && ownProp(a, "mmsi") === ref) {
        return { kind: "AIS", data: a };
      }
    }
  }
  return null;
}

function drawTargetDataSlotBox(ctx, box, slotIdx, state, palette, hovered, lang) {
  const aa = ownObj(state, "arpaAis");
  const slots = aa ? ownProp(aa, "targetDataSlots") : null;
  const ref = Array.isArray(slots) ? slots[slotIdx] : null;
  const resolved = resolveTargetSlotEntity(aa, ref);

  let isDanger = false;
  if (resolved && resolved.data) {
    const d0 = resolved.data;
    const isTt0 = resolved.kind === "TT";
    const fusionObj = aa ? ownObj(aa, "fusion") : null;
    const fusionOn = Boolean(fusionObj && ownProp(fusionObj, "enabled") === true);
    const isFused0 = ownProp(d0, "fused") === true;
    let partnerDanger = false;
    if (fusionOn && isFused0) {
      const fMap = buildFusionDangerMaps(aa);
      if (isTt0) {
        const tid0 = safePrimitiveText(ownProp(d0, "targetId"), "");
        const fm0Str = safePrimitiveText(ownProp(d0, "fusedWithMmsi"), "");
        partnerDanger = Boolean(
          (tid0.length > 0 && fMap.byTtId[tid0]) ||
          (fm0Str.length > 0 && fMap.byMmsi[fm0Str])
        );
      } else {
        const m0Str = safePrimitiveText(ownProp(d0, "mmsi"), "");
        const ft0 = safePrimitiveText(ownProp(d0, "fusedWithTargetId"), "");
        partnerDanger = Boolean(
          (m0Str.length > 0 && fMap.byMmsi[m0Str]) ||
          (ft0.length > 0 && fMap.byTtId[ft0])
        );
      }
    }
    isDanger = Boolean(
      ownProp(d0, "dangerous") === true ||
      (!isTt0 && ownProp(d0, "aisState") === "DANGEROUS") ||
      partnerDanger
    );
  }

  drawBoxFrame(ctx, box, palette, {
    hovered,
    active: Boolean(resolved),
    danger: isDanger,
  });

  ctx.save();
  // Header band
  ctx.fillStyle = isDanger ? rgbaStr([180, 30, 30], 0.35) : palette.menuHeaderBg;
  ctx.fillRect(box.x + 1, box.y + 1, box.w - 2, 22);

  const slotTitle = `${localizeFar2127Box(box.id, lang)}`;
  ctx.font = `bold 11px ${FONT_MONO}`;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";

  if (!resolved) {
    ctx.fillStyle = palette.textSecondary;
    ctx.fillText(slotTitle, box.x + 8, box.y + 12);
    ctx.fillStyle = palette.textMuted;
    ctx.font = `12px ${FONT_MONO}`;
    ctx.textAlign = "center";
    ctx.fillText(tFar2127(lang, "status.noData"), box.x + box.w * 0.5, box.y + 74);
    ctx.restore();
    return;
  }

  const d = resolved.data;
  const isTt = resolved.kind === "TT";
  const rawId = isTt ? ownProp(d, "targetId") : ownProp(d, "mmsi");
  const safeId = safePrimitiveText(rawId, "");
  const idLabel = isTt
    ? (safeId.length > 0 ? safeId : "TT")
    : (safeId.length > 0 ? `AIS ${safeId}` : "AIS");
  const nameStr = safePrimitiveText(ownProp(d, "name"), "");
  const nameText = nameStr.length > 0 ? ` ${nameStr}` : "";
  ctx.fillStyle = isDanger ? palette.dangerColor : palette.textAccent;
  ctx.fillText(truncateText(ctx, `${idLabel}${nameText}`, box.w - 110), box.x + 8, box.y + 12);

  const ttStatus = isTt ? ownStr(d, "status", "") : "";
  const isAcq = isTt && ttStatus === "acquiring";
  const isLost = isTt
    ? ttStatus === "lost"
    : (ownProp(d, "lost") === true || ownProp(d, "aisState") === "LOST");
  const isFused = ownProp(d, "fused") === true;
  const isRef = isTt && ownProp(d, "referenceTarget") === true;

  const badges = [];
  if (isFused) badges.push("[FUSION]");
  if (isRef) badges.push("R");
  if (isLost) badges.push("LOST");
  if (isDanger) badges.push("DANGER");
  if (badges.length > 0) {
    ctx.textAlign = "right";
    ctx.fillStyle = isDanger ? palette.dangerColor : palette.warningColor;
    ctx.fillText(badges.join(" "), box.x + box.w - 8, box.y + 12);
  }

  const unit = ownStr(state, "rangeUnit", "NM") || "NM";
  const effModes = ownObj(state, "effectiveModes");
  const hdgValid = effModes ? ownProp(effModes, "hdgValid") !== false : true;
  const rawBrg = ownProp(d, "bearingDeg");
  const rawRelBrg = ownProp(d, "relBearingDeg");
  const brgVal = hdgValid && Number.isFinite(rawBrg)
    ? `${formatDeg1(rawBrg)}°T`
    : (Number.isFinite(rawRelBrg) ? `${formatDeg1(rawRelBrg)}°R` : "---.-°");
  const rawRange = ownProp(d, "rangeNm");
  const rngVal = Number.isFinite(rawRange) ? formatFar2127Range(rawRange, unit) : "--";

  // Fail-closed kinematics: NEVER leak internal truth trueCogDeg / trueSogKn!
  let cseVal = "---.-°";
  let spdVal = "--.- kn";
  if (isTt) {
    if (!isAcq && !isLost) {
      const courseRef = ownProp(d, "courseRef");
      const cog = ownProp(d, "cogDeg");
      const sog = ownProp(d, "sogKn");
      const relCse = ownProp(d, "relCourseDeg");
      const relSpd = ownProp(d, "relSpeedKn");
      if (courseRef === "T" && Number.isFinite(cog) && Number.isFinite(sog)) {
        cseVal = `${formatDeg1(cog)}°T`;
        spdVal = `${sog.toFixed(1)} kn`;
      } else if (Number.isFinite(relCse) && Number.isFinite(relSpd)) {
        cseVal = `${formatDeg1(relCse)}°R`;
        spdVal = `${relSpd.toFixed(1)} kn`;
      }
    }
  } else if (!isLost) {
    const cog = ownProp(d, "cogDeg");
    const sog = ownProp(d, "sogKn");
    if (Number.isFinite(cog)) cseVal = `${formatDeg1(cog)}°T`;
    if (Number.isFinite(sog)) spdVal = `${sog.toFixed(1)} kn`;
  }

  const rawCpa = ownProp(d, "cpaNm");
  const rawTcpa = ownProp(d, "tcpaMin");
  const rawBcr = ownProp(d, "bcrNm");
  const rawBct = ownProp(d, "bctMin");
  const cpaVal = Number.isFinite(rawCpa) ? formatFar2127Range(rawCpa, unit) : "--";
  const tcpaVal = Number.isFinite(rawTcpa) ? `${rawTcpa.toFixed(1)} m` : "--";
  const bcrVal = Number.isFinite(rawBcr)
    ? `${rawBcr < 0 ? "-" : ""}${formatFar2127Range(Math.abs(rawBcr), unit)}`
    : "--";
  const bctVal = Number.isFinite(rawBct) ? `${rawBct.toFixed(1)} m` : "--";

  const rows = [
    ["BRG", brgVal, "RNG", rngVal],
    ["CSE", cseVal, "SPD", spdVal],
    ["CPA", cpaVal, "TCPA", tcpaVal],
    ["BCR", bcrVal, "BCT", bctVal],
  ];
  const col1X = box.x + 8;
  const col1ValX = box.x + 158;
  const col2X = box.x + 170;
  const col2ValX = box.x + box.w - 8;

  for (let r = 0; r < rows.length; r++) {
    const ry = box.y + 34 + r * 19;
    ctx.font = `10px ${FONT_SANS}`;
    ctx.fillStyle = palette.textSecondary;
    ctx.textAlign = "left";
    ctx.fillText(rows[r][0], col1X, ry);
    ctx.fillText(rows[r][2], col2X, ry);

    ctx.font = `bold 11px ${FONT_MONO}`;
    ctx.textAlign = "right";
    ctx.fillStyle = (r === 2 && isDanger) ? palette.dangerColor : palette.textPrimary;
    ctx.fillText(rows[r][1], col1ValX, ry);
    ctx.fillText(rows[r][3], col2ValX, ry);
  }

  // Footer details
  ctx.font = `10px ${FONT_MONO}`;
  ctx.textAlign = "left";
  ctx.fillStyle = palette.textMuted;
  const acqType = ownProp(d, "acquisitionType");
  const azZoneId = safePrimitiveText(ownProp(d, "azZoneId"), "");
  const fusedMmsiText = safePrimitiveText(ownProp(d, "fusedWithMmsi"), "");
  const dest = safePrimitiveText(ownProp(d, "destination"), "");
  const callSign = safePrimitiveText(ownProp(d, "callSign"), "");
  const footer = isTt
    ? `${acqType === "A" ? (azZoneId || "AUTO") : "MAN"}  ${ttStatus.toUpperCase()}${fusedMmsiText.length > 0 ? `  MMSI:${fusedMmsiText}` : ""}`
    : `MMSI:${safeId.length > 0 ? safeId : "--"}  ${dest || callSign}`;
  ctx.fillText(truncateText(ctx, footer, box.w - 16), box.x + 8, box.y + 112);
  ctx.restore();
}

function drawAlarmBox(ctx, box, state, palette, hovered, lang, blinkOn) {
  const aa = ownObj(state, "arpaAis");
  const alarms = aa ? ownObj(aa, "alarms") : null;
  const topUnacked = alarms ? ownObj(alarms, "topUnackedAlarm") : null;
  const top = topUnacked || (alarms ? ownObj(alarms, "topAlarm") : null);
  const unacked = Boolean(top && ownProp(top, "acked") !== true);
  const activeCount = alarms ? finiteOr(ownProp(alarms, "activeCount"), 0) : 0;
  const aisObj = aa ? ownObj(aa, "ais") : null;
  const noCpaWarn = Boolean(aisObj && ownProp(aisObj, "noCpaTcpaWarning") === true);

  const customBg = unacked && blinkOn ? rgbaStr([190, 26, 26], 0.55) : null;
  drawBoxFrame(ctx, box, palette, {
    hovered,
    danger: Boolean(top),
    warning: !top && noCpaWarn,
    customBg,
  });

  ctx.save();
  ctx.font = `bold 10px ${FONT_SANS}`;
  ctx.fillStyle = top ? palette.dangerColor : palette.textSecondary;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillText(localizeFar2127Box("alarm", lang), box.x + 8, box.y + 5);

  if (activeCount > 0) {
    ctx.textAlign = "right";
    ctx.font = `bold 10px ${FONT_MONO}`;
    ctx.fillStyle = unacked ? palette.dangerColor : palette.warningColor;
    ctx.fillText(tFar2127(lang, "alarm.alarmCount", { count: activeCount }), box.x + box.w - 8, box.y + 5);
  }

  ctx.textAlign = "left";
  ctx.font = `bold 12px ${FONT_MONO}`;
  if (top) {
    ctx.fillStyle = unacked && blinkOn ? "#ffffff" : palette.dangerColor;
    const topId = ownStr(top, "id", "");
    const topText = ownStr(top, "text", "");
    const msg = (topId ? localizeFar2127Alarm(topId, lang) : "") || topText || topId || "ALARM";
    ctx.fillText(truncateText(ctx, msg, box.w - 16), box.x + 8, box.y + 22);
  } else {
    ctx.fillStyle = palette.okColor;
    ctx.fillText(tFar2127(lang, "alarm.noActiveAlarm"), box.x + 8, box.y + 22);
  }

  // Bottom line: AIS CPA warning, ack hint, or statusCue
  ctx.font = `10px ${FONT_MONO}`;
  let subText = "";
  let subColor = palette.textSecondary;
  const statusCue = ownStr(state, "statusCue", "");
  if (noCpaWarn) {
    subText = "NO CPA/TCPA FOR AIS";
    subColor = palette.warningColor;
  } else if (unacked) {
    subText = tFar2127(lang, "alarm.ackHint");
    subColor = palette.warningColor;
  } else if (statusCue) {
    subText = resolveCueText(statusCue, lang);
    subColor = palette.textAccent;
  }
  if (subText) {
    ctx.fillStyle = subColor;
    ctx.fillText(truncateText(ctx, subText, box.w - 16), box.x + 8, box.y + 44);
  }
  ctx.restore();
}

function drawGuidanceBox(ctx, box, state, palette, hoveredBoxId, lang) {
  const g = ownObj(state, "guidance") || {};
  let contextLabel = "PPI";
  let leftRaw = ownStr(g, "leftAction", "guidance.ppiLeft") || "guidance.ppiLeft";
  let wheelRaw = ownStr(g, "wheelAction", "guidance.ppiWheel") || "guidance.ppiWheel";
  let rightRaw = ownStr(g, "rightAction", "guidance.ppiRight") || "guidance.ppiRight";

  const gBoxId = ownStr(g, "boxId", "");
  const activeBoxId = hoveredBoxId || (gBoxId || null);
  const stMode = readSelfTestMode(state);
  const menuObj = ownObj(state, "menu");
  if (stMode !== "none") {
    contextLabel = stMode.toUpperCase();
  } else if (menuObj && ownProp(menuObj, "open") === true) {
    contextLabel = tFar2127(lang, "menu.title");
  } else if (ownProp(state, "targetListOpen") === true) {
    contextLabel = localizeFar2127Box("target_list", lang);
  } else if (activeBoxId && Object.hasOwn(FAR2127_SCREEN_BOX_MAP, activeBoxId)) {
    const targetBox = FAR2127_SCREEN_BOX_MAP[activeBoxId];
    contextLabel = localizeFar2127Box(targetBox.id, lang);
    leftRaw = ownStr(targetBox, "leftAction", "guidance.action.none") || "guidance.action.none";
    wheelRaw = ownStr(targetBox, "wheelAction", "guidance.action.none") || "guidance.action.none";
    rightRaw = ownStr(targetBox, "rightAction", "guidance.action.none") || "guidance.action.none";
  }

  drawBoxFrame(ctx, box, palette, {
    hovered: hoveredBoxId === "guidance",
    customBg: palette.guidanceBg,
    customBorder: palette.guidanceBorder,
  });

  ctx.save();
  // Header strip
  ctx.fillStyle = palette.menuHeaderBg;
  ctx.fillRect(box.x + 1, box.y + 1, box.w - 2, 24);

  ctx.font = `bold 11px ${FONT_SANS}`;
  ctx.fillStyle = palette.textAccent;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(tFar2127(lang, "guidance.title"), box.x + 8, box.y + 13);

  ctx.textAlign = "right";
  ctx.font = `bold 11px ${FONT_MONO}`;
  ctx.fillStyle = palette.guidanceText;
  ctx.fillText(truncateText(ctx, contextLabel, 175), box.x + box.w - 8, box.y + 13);

  const rows = [
    { key: "L", lbl: tFar2127(lang, "guidance.left"), val: resolveGuidanceActionLabel(leftRaw, lang) },
    { key: "W", lbl: tFar2127(lang, "guidance.wheel"), val: resolveGuidanceActionLabel(wheelRaw, lang) },
    { key: "R", lbl: tFar2127(lang, "guidance.right"), val: resolveGuidanceActionLabel(rightRaw, lang) },
  ];

  for (let i = 0; i < 3; i++) {
    const ry = box.y + 34 + i * 26;
    // Key pill
    ctx.fillStyle = palette.panelBgActive;
    ctx.fillRect(box.x + 8, ry, 58, 20);
    ctx.strokeStyle = palette.guidanceBorder;
    ctx.lineWidth = 1;
    ctx.strokeRect(box.x + 8.5, ry + 0.5, 57, 19);

    ctx.font = `bold 10px ${FONT_MONO}`;
    ctx.fillStyle = palette.textAccent;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(truncateText(ctx, rows[i].lbl, 52), box.x + 37, ry + 10);

    ctx.font = `11px ${FONT_SANS}`;
    ctx.fillStyle = palette.guidanceText;
    ctx.textAlign = "left";
    ctx.fillText(truncateText(ctx, rows[i].val, box.w - 82), box.x + 74, ry + 10);
  }

  // Footer strip
  const aa = ownObj(state, "arpaAis");
  const arpaList = aa ? ownProp(aa, "arpaTargets") : null;
  const aisObj = aa ? ownObj(aa, "ais") : null;
  const effObj = ownObj(state, "effectiveModes");
  const ttCount = Array.isArray(arpaList) ? arpaList.length : 0;
  const aisCount = aisObj ? finiteOr(ownProp(aisObj, "displayedCount"), 0) : 0;
  const stab = (effObj && ownStr(effObj, "stabilizationMode", "")) || "SEA STAB";
  ctx.font = `10px ${FONT_MONO}`;
  ctx.fillStyle = palette.textSecondary;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  const foot = ownProp(g, "helpExpanded") === true
    ? `HELP: L=ACT  W=STEP  R=MENU/CANCEL  ${stab}`
    : `${stab}   TT:${ttCount}/100   AIS:${aisCount}`;
  ctx.fillText(truncateText(ctx, foot, box.w - 16), box.x + 8, box.y + 121);
  ctx.restore();
}

function readMenuItemDisplayValue(state, item, lang) {
  const aa = ownObj(state, "arpaAis") || {};
  const pi = ownObj(state, "pi") || {};
  const piActive = ownStr(pi, "activeSet", "OFF") || "OFF";
  const piLast = ownStr(pi, "lastActiveSet", "PI1") || "PI1";
  const activePiKey = piActive !== "OFF" ? piActive : piLast;
  const piSets = ownObj(pi, "sets");
  const activePi = (piSets && (ownObj(piSets, activePiKey) || ownObj(piSets, "PI1"))) || {};
  const dsp = ownObj(state, "dsp") || {};
  const tr = ownObj(state, "trails") || {};
  const br = ownObj(state, "brill") || {};
  const cur = ownObj(state, "cursor") || {};
  const eblOfs = ownObj(state, "eblOffset") || {};
  const g1 = ownObj(aa, "guard1");
  const g2 = ownObj(aa, "guard2");
  const wa = ownObj(aa, "watchAlarm");
  const aw = ownObj(aa, "anchorWatch");
  const az1 = ownObj(aa, "az1");
  const az2 = ownObj(aa, "az2");
  const trial = ownObj(aa, "trial");
  const ais = ownObj(aa, "ais");
  const fusion = ownObj(aa, "fusion");
  const rmap = ownObj(state, "radarMap");
  const fKeys = ownObj(state, "fKeyAssignments");
  const pm31 = ownObj(state, "pm31");
  let raw = null;

  switch (item.key) {
    case "picturePreset": raw = ownProp(dsp, "picturePreset"); break;
    case "ir": raw = ownProp(dsp, "ir"); break;
    case "es": raw = ownProp(dsp, "es"); break;
    case "eav": raw = ownProp(dsp, "eav"); break;
    case "noiseRej": raw = ownProp(dsp, "noiseRej"); break;
    case "secondEchoRej": raw = ownProp(dsp, "secondEchoRej"); break;
    case "wiper": raw = ownProp(dsp, "wiper"); break;
    case "sartMode": raw = ownProp(dsp, "sartMode") === true ? "ON" : "OFF"; break;
    case "pulseLength": raw = ownProp(state, "pulseLength"); break;
    case "tuneMode": raw = ownProp(dsp, "tuneMode"); break;
    case "seaAutoMode": raw = ownProp(dsp, "seaAutoMode"); break;
    case "rainAutoMode": raw = ownProp(dsp, "rainAutoMode"); break;
    case "piActiveSet": raw = piActive; break;
    case "piLineCount": {
      const lc = ownProp(pi, "lineCount");
      raw = String(lc === 6 ? 6 : (lc === 3 ? 3 : 2));
      break;
    }
    case "piBearingRef": raw = ownProp(activePi, "bearingRef") === "R" ? "R" : "T"; break;
    case "piIntervalNm": raw = ownProp(activePi, "intervalNm"); break;
    case "piBearingDeg": raw = ownProp(activePi, "bearingDeg"); break;
    case "cursorSize": raw = ownStr(cur, "size", "SMALL") || "SMALL"; break;
    case "ownShipMark": raw = ownProp(state, "ownShipMark"); break;
    case "sternMark": raw = ownProp(state, "sternMark") === true ? "ON" : "OFF"; break;
    case "eblOffsetRef": raw = ownStr(eblOfs, "ref", "GND") || "GND"; break;
    case "originMarkMode": raw = ownProp(state, "originMarkMode"); break;
    case "guard1Mode": raw = g1 ? (ownStr(g1, "mode", "OFF") || "OFF") : "OFF"; break;
    case "guard1InnerNm": raw = g1 ? ownProp(g1, "innerNm") : 1.5; break;
    case "guard1OuterNm": raw = g1 ? ownProp(g1, "outerNm") : 3.0; break;
    case "guard1StartBrg": {
      const sb = g1 ? ownProp(g1, "startBrgDeg") : 0;
      raw = Number.isFinite(sb) ? Math.round(normalizeDeg360(sb)) : null;
      break;
    }
    case "guard1EndBrg": {
      const eb = g1 ? ownProp(g1, "endBrgDeg") : 45;
      raw = Number.isFinite(eb) ? Math.round(normalizeDeg360(eb)) : null;
      break;
    }
    case "guard1Level": {
      const lvl = g1 ? finiteOr(ownProp(g1, "level"), 2) : 2;
      raw = String(clamp(Math.round(lvl), 1, 4));
      break;
    }
    case "guard2Mode": raw = g2 ? (ownStr(g2, "mode", "OFF") || "OFF") : "OFF"; break;
    case "guard2InnerNm": raw = g2 ? ownProp(g2, "innerNm") : 3.0; break;
    case "guard2OuterNm": raw = g2 ? ownProp(g2, "outerNm") : 6.0; break;
    case "guard2Level": {
      const lvl = g2 ? finiteOr(ownProp(g2, "level"), 2) : 2;
      raw = String(clamp(Math.round(lvl), 1, 4));
      break;
    }
    case "watchAlarmIntervalMin": {
      const iv = wa ? ownProp(wa, "intervalMin") : 0;
      raw = (typeof iv === "number" || typeof iv === "string") && Object.hasOwn(WATCH_MIN_LABELS, iv)
        ? WATCH_MIN_LABELS[iv]
        : "OFF";
      break;
    }
    case "anchorWatchMode": raw = aw && ownProp(aw, "enabled") === true ? "ON" : "OFF"; break;
    case "anchorWatchRadiusNm": raw = aw ? ownProp(aw, "radiusNm") : 0.2; break;
    case "alarmAudioLevel": raw = ownProp(state, "alarmAudioLevel"); break;
    case "vectorMode": raw = ownProp(aa, "vectorMode"); break;
    case "vectorTimeMin": raw = ownProp(aa, "vectorTimeMin"); break;
    case "cpaAlarmOn": raw = ownProp(aa, "cpaAlarmOn") === true ? "ON" : "OFF"; break;
    case "cpaLimitNm": raw = ownProp(aa, "cpaLimitNm"); break;
    case "tcpaLimitMin": raw = ownProp(aa, "tcpaLimitMin"); break;
    case "pastPosnInterval": raw = ownProp(aa, "pastPosnInterval"); break;
    case "pastPosnPoints": {
      const pts = ownProp(aa, "pastPosnPoints");
      raw = String(pts === 10 ? 10 : 5);
      break;
    }
    case "az1Active": raw = az1 && ownProp(az1, "enabled") === true ? "ON" : "OFF"; break;
    case "az2Active": raw = az2 && ownProp(az2, "enabled") === true ? "ON" : "OFF"; break;
    case "trialMode": raw = trial ? (ownStr(trial, "mode", "OFF") || "OFF") : "OFF"; break;
    case "trialCourseDeg": {
      const tc = trial ? ownProp(trial, "trialCourseDeg") : 0;
      raw = Number.isFinite(tc) ? Math.round(normalizeDeg360(tc)) : null;
      break;
    }
    case "trialSpeedKn": raw = trial ? ownProp(trial, "trialSpeedKn") : 0; break;
    case "trialDelayMin": raw = trial ? ownProp(trial, "delayMin") : 0; break;
    case "aisDisplayMode": raw = ais ? (ownStr(ais, "displayMode", "ALL") || "ALL") : "ALL"; break;
    case "aisFilterRangeNm": raw = ais ? ownProp(ais, "filterRangeNm") : 24; break;
    case "aisCpaAlarmOn": raw = ais && ownProp(ais, "cpaAlarmOn") === true ? "ON" : "OFF"; break;
    case "fusionEnabled": raw = fusion && ownProp(fusion, "enabled") === true ? "ON" : "OFF"; break;
    case "fusionPriority": raw = fusion ? (ownStr(fusion, "priority", "TT") || "TT") : "TT"; break;
    case "targetListSort": raw = ownProp(aa, "targetListSort"); break;
    case "trailMode": raw = ownProp(tr, "mode"); break;
    case "trailTime": raw = ownProp(tr, "time"); break;
    case "trailNarrow": raw = ownProp(tr, "narrow"); break;
    case "osTrail": raw = ownProp(tr, "osTrail"); break;
    case "radarMapDisplay": raw = rmap && ownProp(rmap, "displayOn") === true ? "ON" : "OFF"; break;
    case "navLinesDisplay": raw = rmap && ownProp(rmap, "navLinesOn") === true ? "ON" : "OFF"; break;
    case "waypointsDisplay": raw = rmap && ownProp(rmap, "waypointsOn") === true ? "ON" : "OFF"; break;
    case "presentationMode": raw = ownProp(state, "presentationMode"); break;
    case "motionMode": raw = ownProp(state, "motionMode"); break;
    case "speedSource": raw = ownProp(state, "speedSource"); break;
    case "manualSpeedKn": raw = ownProp(state, "manualSpeedKn"); break;
    case "setDeg": raw = ownProp(state, "setDeg"); break;
    case "driftKn": raw = ownProp(state, "driftKn"); break;
    case "rangeSet": raw = ownProp(state, "rangeSet"); break;
    case "rangeUnit": raw = ownProp(state, "rangeUnit"); break;
    case "ringsOn": raw = ownProp(state, "ringsOn") === true ? "ON" : "OFF"; break;
    case "f1Macro": raw = fKeys ? ownStr(fKeys, "f1", "") : ""; break;
    case "f2Macro": raw = fKeys ? ownStr(fKeys, "f2", "") : ""; break;
    case "f3Macro": raw = fKeys ? ownStr(fKeys, "f3", "") : ""; break;
    case "f4Macro": raw = fKeys ? ownStr(fKeys, "f4", "") : ""; break;
    case "rcuVariant": raw = ownProp(state, "rcuVariant"); break;
    case "language": raw = ownProp(state, "language"); break;
    case "radiatorType": raw = ownProp(state, "antennaType"); break;
    case "antennaRpm": {
      const rpm = ownProp(state, "antennaRpm");
      raw = String(rpm === 42 ? 42 : 24);
      break;
    }
    case "blindSector1On": raw = ownProp(state, "blindSector1On") === true ? "ON" : "OFF"; break;
    case "blindSector2On": raw = ownProp(state, "blindSector2On") === true ? "ON" : "OFF"; break;
    case "colorPalette": raw = ownProp(state, "paletteId"); break;
    case "echoColor": raw = ownProp(state, "echoColor"); break;
    case "screenBrillPct": raw = ownProp(br, "screenPct"); break;
    case "panelDimmerPct": raw = ownProp(state, "panelDimmer"); break;
    case "ringsBrillPct": raw = ownProp(br, "ringsPct"); break;
    case "hlBrillPct": raw = ownProp(br, "hlPct"); break;
    case "marksBrillPct": raw = ownProp(br, "marksPct"); break;
    case "pm31Mode": raw = pm31 && ownProp(pm31, "active") === true ? "ON" : "OFF"; break;
    case "onTimeHours": raw = (finiteOr(ownProp(state, "onTimeSec"), 0) / 3600).toFixed(2); break;
    case "txTimeHours": raw = (finiteOr(ownProp(state, "txTimeSec"), 0) / 3600).toFixed(2); break;
    default: raw = item.type === "action" ? "[EXEC]" : "";
  }

  if (item.type === "action") return "[EXEC]";
  const primStr = safePrimitiveText(raw, "");
  if (primStr.length === 0) return "--";
  if (item.type === "number" || item.type === "readonly") {
    const itemUnit = safePrimitiveText(ownProp(item, "unit"), "");
    const unit = itemUnit ? ` ${itemUnit}` : "";
    return `${primStr}${unit}`;
  }
  const choiceStr = localizeFar2127Choice(primStr, lang);
  if (typeof choiceStr === "string" && choiceStr.length > 0) return choiceStr;
  return primStr;
}

function drawMainMenuOverlay(ctx, state, palette, lang) {
  const menu = ownObj(state, "menu");
  if (!menu || ownProp(menu, "open") !== true) return;

  // Occupies right target-data area (940, 424, 334, 386): 504 (16k,16m) lattice points!
  const x = 940;
  const y = 424;
  const w = 334;
  const h = 386;

  ctx.save();
  safeSetLineDash(ctx, []);
  ctx.fillStyle = palette.menuBg;
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = palette.menuBorder;
  ctx.lineWidth = 2;
  ctx.strokeRect(x + 1, y + 1, w - 2, h - 2);

  const isGroup = ownProp(menu, "level") === "group";
  const groupIdx = clamp(Math.floor(finiteOr(ownProp(menu, "groupIndex"), 0)), 0, FAR2127_MAIN_MENU_TREE.length - 1);
  const group = FAR2127_MAIN_MENU_TREE[groupIdx];

  // Distinct header fill between Root and Group submenu
  ctx.fillStyle = isGroup ? palette.panelBorderActive : palette.menuHeaderBg;
  ctx.fillRect(x + 2, y + 2, w - 4, 30);

  ctx.font = `bold 13px ${FONT_MONO}`;
  ctx.fillStyle = isGroup ? palette.menuBg : palette.textAccent;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  const headerTitle = isGroup
    ? localizeFar2127MenuGroup(group.id, lang)
    : `${tFar2127(lang, "menu.title")} (1-9)`;
  ctx.fillText(truncateText(ctx, headerTitle, w - 20), x + 10, y + 17);

  if (!isGroup) {
    // Root: 9 numbered groups
    const rowH = 34;
    for (let i = 0; i < FAR2127_MAIN_MENU_TREE.length; i++) {
      const grp = FAR2127_MAIN_MENU_TREE[i];
      const ry = y + 38 + i * rowH;
      const selected = i === groupIdx;
      ctx.fillStyle = selected ? palette.menuHighlight : (i % 2 === 0 ? palette.panelBg : palette.menuBg);
      ctx.fillRect(x + 6, ry, w - 12, rowH - 3);
      if (selected) {
        ctx.strokeStyle = palette.panelBorderActive;
        ctx.lineWidth = 1.3;
        ctx.strokeRect(x + 6.5, ry + 0.5, w - 13, rowH - 4);
      }

      ctx.font = `bold 12px ${FONT_MONO}`;
      ctx.fillStyle = selected ? palette.textAccent : palette.textPrimary;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      const label = localizeFar2127MenuGroup(grp.id, lang);
      ctx.fillText(truncateText(ctx, label, w - 46), x + 14, ry + (rowH - 3) * 0.5);

      ctx.textAlign = "right";
      ctx.fillStyle = palette.textSecondary;
      ctx.fillText(">", x + w - 14, ry + (rowH - 3) * 0.5);
    }
  } else {
    // Group submenu items (scrollable window of 11 visible rows)
    const items = group.items || [];
    const itemIdx = clamp(Math.floor(finiteOr(ownProp(menu, "itemIndex"), 0)), 0, Math.max(0, items.length - 1));
    const maxVisible = 11;
    const startIdx = Math.max(0, Math.min(items.length - maxVisible, itemIdx - 5));
    const rowH = 28;
    const isMenuEditing = ownProp(menu, "editing") === true;
    const draftVal = ownProp(menu, "draftValue");

    for (let vis = 0; vis < Math.min(maxVisible, items.length); vis++) {
      const idx = startIdx + vis;
      const item = items[idx];
      const ry = y + 38 + vis * rowH;
      const selected = idx === itemIdx;
      const editing = selected && isMenuEditing;

      ctx.fillStyle = editing
        ? palette.panelBgHover
        : (selected ? palette.menuHighlight : (vis % 2 === 0 ? palette.panelBg : palette.menuBg));
      ctx.fillRect(x + 6, ry, w - 12, rowH - 2);

      if (selected) {
        ctx.strokeStyle = editing ? palette.trialColor : palette.panelBorderActive;
        ctx.lineWidth = 1.3;
        ctx.strokeRect(x + 6.5, ry + 0.5, w - 13, rowH - 3);
      }

      ctx.font = `11px ${FONT_SANS}`;
      ctx.fillStyle = selected ? palette.textPrimary : palette.textSecondary;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      const lbl = `${item.index}. ${localizeFar2127MenuItem(item.key, lang)}`;
      ctx.fillText(truncateText(ctx, lbl, 198), x + 12, ry + (rowH - 2) * 0.5);

      // Value pill on right
      let valText;
      if (editing && draftVal !== null && draftVal !== undefined) {
        const dStr = safePrimitiveText(draftVal, "");
        if (dStr.length === 0) {
          valText = "--";
        } else if (item.type === "choice") {
          valText = localizeFar2127Choice(dStr, lang) || dStr;
        } else if (item.type === "number" || item.type === "readonly") {
          const itemUnit = safePrimitiveText(ownProp(item, "unit"), "");
          valText = `${dStr}${itemUnit ? " " + itemUnit : ""}`;
        } else {
          valText = dStr;
        }
      } else {
        valText = readMenuItemDisplayValue(state, item, lang);
      }
      ctx.fillStyle = editing ? palette.trialColor : palette.panelBgActive;
      ctx.fillRect(x + w - 114, ry + 3, 102, rowH - 8);
      ctx.font = `bold 11px ${FONT_MONO}`;
      ctx.fillStyle = editing ? palette.menuBg : palette.textAccent;
      ctx.textAlign = "right";
      ctx.fillText(truncateText(ctx, valText, 94), x + w - 16, ry + (rowH - 2) * 0.5);
    }
  }

  // Footer hint
  ctx.fillStyle = palette.menuHeaderBg;
  ctx.fillRect(x + 2, y + h - 26, w - 4, 24);
  ctx.font = `10px ${FONT_MONO}`;
  ctx.fillStyle = palette.textSecondary;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(
    truncateText(ctx, `${tFar2127(lang, "menu.selectHint")} | ${tFar2127(lang, "menu.backHint")}`, w - 16),
    x + 8,
    y + h - 14
  );
  ctx.restore();
}

function drawTargetListOverlay(ctx, state, palette, lang) {
  if (ownProp(state, "targetListOpen") !== true) return;
  const aa = ownObj(state, "arpaAis") || {};
  const effObj = ownObj(state, "effectiveModes");
  const hdgValid = effObj ? ownProp(effObj, "hdgValid") !== false : true;
  const x = 940;
  const y = 424;
  const w = 334;
  const h = 386;

  ctx.save();
  safeSetLineDash(ctx, []);
  ctx.fillStyle = palette.menuBg;
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = palette.panelBorderActive;
  ctx.lineWidth = 2;
  ctx.strokeRect(x + 1, y + 1, w - 2, h - 2);

  // Header
  ctx.fillStyle = palette.panelBorderActive;
  ctx.fillRect(x + 2, y + 2, w - 4, 26);
  ctx.font = `bold 12px ${FONT_MONO}`;
  ctx.fillStyle = palette.menuBg;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  const sortBy = ownStr(aa, "targetListSort", "CPA") || "CPA";
  ctx.fillText(`${localizeFar2127Box("target_list", lang)}`, x + 8, y + 15);
  ctx.textAlign = "right";
  ctx.fillText(`SORT: ${sortBy}`, x + w - 8, y + 15);

  // Column header bar
  ctx.fillStyle = palette.menuHeaderBg;
  ctx.fillRect(x + 2, y + 30, w - 4, 20);
  ctx.font = `bold 10px ${FONT_MONO}`;
  ctx.fillStyle = palette.textAccent;
  ctx.textAlign = "left";
  ctx.fillText("ID", x + 8, y + 40);
  ctx.textAlign = "right";
  ctx.fillText("BRG", x + 136, y + 40);
  ctx.fillText("RNG", x + 198, y + 40);
  ctx.fillText("CPA", x + 262, y + 40);
  ctx.fillText("TCPA", x + w - 8, y + 40);

  // Combine ARPA + non-duplicate AIS (preserving fused partner red danger!)
  const combined = [];
  const fusionObj = ownObj(aa, "fusion");
  const fusionOn = Boolean(fusionObj && ownProp(fusionObj, "enabled") === true);
  const fusionPriority = fusionObj && ownProp(fusionObj, "priority") === "AIS" ? "AIS" : "TT";
  const fusedDanger = fusionOn ? buildFusionDangerMaps(aa) : null;

  const arpaTargets = ownProp(aa, "arpaTargets");
  if (Array.isArray(arpaTargets)) {
    for (let i = 0; i < arpaTargets.length; i++) {
      const t = arpaTargets[i];
      if (!t || typeof t !== "object") continue;
      const isFused = ownProp(t, "fused") === true;
      if (fusionOn && isFused && fusionPriority === "AIS") continue;
      const tid = safePrimitiveText(ownProp(t, "targetId"), "");
      const fmStr = safePrimitiveText(ownProp(t, "fusedWithMmsi"), "");
      const partnerDanger = Boolean(
        fusedDanger &&
        isFused &&
        ((tid.length > 0 && fusedDanger.byTtId[tid]) ||
          (fmStr.length > 0 && fusedDanger.byMmsi[fmStr]))
      );
      combined.push({ ...t, _kind: "TT", _fusedDanger: ownProp(t, "dangerous") === true || partnerDanger });
    }
  }
  const aisObj = ownObj(aa, "ais");
  const aisTargets = aisObj ? ownProp(aisObj, "targets") : null;
  if (aisObj && ownProp(aisObj, "displayMode") !== "OFF" && Array.isArray(aisTargets)) {
    for (let i = 0; i < aisTargets.length; i++) {
      const a = aisTargets[i];
      if (!a || typeof a !== "object") continue;
      const isFused = ownProp(a, "fused") === true;
      if (fusionOn && isFused && fusionPriority === "TT") continue;
      const mmsiStr = safePrimitiveText(ownProp(a, "mmsi"), "");
      const ft = safePrimitiveText(ownProp(a, "fusedWithTargetId"), "");
      const partnerDanger = Boolean(
        fusedDanger &&
        isFused &&
        ((mmsiStr.length > 0 && fusedDanger.byMmsi[mmsiStr]) ||
          (ft.length > 0 && fusedDanger.byTtId[ft]))
      );
      combined.push({
        ...a,
        _kind: "AIS",
        _fusedDanger: ownProp(a, "dangerous") === true || ownProp(a, "aisState") === "DANGEROUS" || partnerDanger,
      });
    }
  }

  const sorted = sortFar2127TargetList(combined, sortBy);
  const maxRows = 11;
  const scroll = clamp(
    Math.floor(finiteOr(ownProp(state, "targetListScroll"), 0)),
    0,
    Math.max(0, sorted.length - maxRows)
  );
  const rowH = 28;

  if (sorted.length === 0) {
    ctx.fillStyle = palette.textMuted;
    ctx.font = `12px ${FONT_MONO}`;
    ctx.textAlign = "center";
    ctx.fillText(tFar2127(lang, "status.noData"), x + w * 0.5, y + 180);
  } else {
    for (let r = 0; r < Math.min(maxRows, sorted.length - scroll); r++) {
      const item = sorted[scroll + r];
      const ry = y + 52 + r * rowH;
      const isDanger = ownProp(item, "_fusedDanger") === true || ownProp(item, "dangerous") === true;
      ctx.fillStyle = isDanger
        ? rgbaStr([180, 26, 26], 0.35)
        : (r % 2 === 0 ? palette.panelBg : palette.menuBg);
      ctx.fillRect(x + 4, ry, w - 8, rowH - 2);

      const isFused = ownProp(item, "fused") === true;
      const tidStr = safePrimitiveText(ownProp(item, "targetId"), "TT") || "TT";
      const mmsiStr = safePrimitiveText(ownProp(item, "mmsi"), "");
      const idTxt = item._kind === "TT"
        ? `${tidStr}${isFused ? "*" : ""}`
        : `A:${mmsiStr.length > 0 ? mmsiStr.slice(-5) : "--"}${isFused ? "*" : ""}`;

      const rawBrg = ownProp(item, "bearingDeg");
      const rawRelBrg = ownProp(item, "relBearingDeg");
      const brgTxt = (hdgValid && Number.isFinite(rawBrg))
        ? `${formatDeg0(rawBrg)}°`
        : (Number.isFinite(rawRelBrg) ? `${formatDeg0(rawRelBrg)}R` : "---");
      const rawRng = ownProp(item, "rangeNm");
      const rawCpa = ownProp(item, "cpaNm");
      const rawTcpa = ownProp(item, "tcpaMin");
      const rngTxt = Number.isFinite(rawRng) ? rawRng.toFixed(1) : "--";
      const cpaTxt = Number.isFinite(rawCpa) ? rawCpa.toFixed(2) : "--";
      const tcpaTxt = Number.isFinite(rawTcpa) ? `${rawTcpa.toFixed(1)}m` : "--";

      ctx.font = `bold 11px ${FONT_MONO}`;
      ctx.fillStyle = isDanger ? palette.dangerColor : (item._kind === "TT" ? palette.ttColor : palette.aisColor);
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(truncateText(ctx, idTxt, 82), x + 8, ry + (rowH - 2) * 0.5);

      ctx.fillStyle = isDanger ? palette.dangerColor : palette.textPrimary;
      ctx.textAlign = "right";
      ctx.fillText(brgTxt, x + 136, ry + (rowH - 2) * 0.5);
      ctx.fillText(rngTxt, x + 198, ry + (rowH - 2) * 0.5);
      ctx.fillText(cpaTxt, x + 262, ry + (rowH - 2) * 0.5);
      ctx.fillText(tcpaTxt, x + w - 8, ry + (rowH - 2) * 0.5);
    }
  }

  // Footer
  ctx.fillStyle = palette.menuHeaderBg;
  ctx.fillRect(x + 2, y + h - 24, w - 4, 22);
  ctx.font = `10px ${FONT_MONO}`;
  ctx.fillStyle = palette.textSecondary;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  const footerStr = sorted.length === 0
    ? "TOTAL: 0"
    : `TOTAL: ${sorted.length}  (${scroll + 1}-${Math.min(sorted.length, scroll + maxRows)})`;
  ctx.fillText(footerStr, x + 8, y + h - 13);
  ctx.restore();
}

function drawAllScreenBoxes(ctx, state, proj, palette, hoveredBoxId, lang, blinkOn, tunePeakRatio) {
  const eff = ownObj(state, "effectiveModes") || {};
  const dsp = ownObj(state, "dsp") || {};
  const aa = ownObj(state, "arpaAis") || {};
  const own = ownObj(state, "ownshipSnapshot") || {};
  const unit = ownStr(state, "rangeUnit", "NM") || "NM";
  const rangeSet = ownStr(state, "rangeSet", "IMO") || "IMO";
  const rangeEntry = getFar2127RangeEntry(proj.rangeNm, rangeSet);
  const menuObj = ownObj(state, "menu");
  const hideTargetSlots = Boolean((menuObj && ownProp(menuObj, "open") === true) || ownProp(state, "targetListOpen") === true);

  for (let i = 0; i < FAR2127_SCREEN_BOXES.length; i++) {
    const box = FAR2127_SCREEN_BOXES[i];
    const hovered = hoveredBoxId === box.id;

    if (
      hideTargetSlots &&
      (box.id === "target_data_1" || box.id === "target_data_2" || box.id === "target_data_3")
    ) {
      continue;
    }

    switch (box.id) {
      case "tx_stby": {
        const pState = ownProp(state, "powerState");
        const isTx = pState === "transmit";
        const isWarm = pState === "warmup";
        drawBoxFrame(ctx, box, palette, {
          hovered,
          active: isTx,
          warning: isWarm,
          accentBarColor: isTx ? palette.okColor : (isWarm ? palette.warningColor : palette.textMuted),
        });
        ctx.save();
        ctx.font = `bold 13px ${FONT_MONO}`;
        ctx.fillStyle = isTx ? palette.okColor : (isWarm ? palette.warningColor : palette.textPrimary);
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const txt = isTx ? "TX" : (isWarm ? "WAIT" : "ST-BY");
        ctx.fillText(txt, box.x + box.w * 0.5 + 2, box.y + box.h * 0.5);
        ctx.restore();
        break;
      }
      case "range": {
        // NOTE: Strictly independent of state.rcuVariant (T4-016)
        drawBoxFrame(ctx, box, palette, { hovered, active: true });
        ctx.save();
        const rText = formatFar2127Range(proj.rangeNm, unit);
        // Subtle proportional scale bar along bottom so range changes always alter (16k,16m) pixels
        const logRatio = clamp((Math.log2(Math.max(0.125, proj.rangeNm)) + 3) / 10, 0.08, 1);
        ctx.fillStyle = palette.barTrack;
        ctx.fillRect(box.x + 6, box.y + box.h - 6, box.w - 12, 3);
        ctx.fillStyle = palette.textAccent;
        ctx.fillRect(box.x + 6, box.y + box.h - 6, Math.round((box.w - 12) * logRatio), 3);

        ctx.font = `bold 13px ${FONT_MONO}`;
        ctx.fillStyle = palette.textPrimary;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(rText, box.x + box.w * 0.5, box.y + 12);
        ctx.restore();
        break;
      }
      case "rings": {
        const ringsOn = ownProp(state, "ringsOn") === true;
        drawBoxFrame(ctx, box, palette, { hovered, active: ringsOn });
        ctx.save();
        ctx.font = `10px ${FONT_SANS}`;
        ctx.fillStyle = palette.textSecondary;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText("RNG", box.x + 6, box.y + 3);
        ctx.font = `bold 11px ${FONT_MONO}`;
        ctx.fillStyle = ringsOn ? palette.textPrimary : palette.textMuted;
        ctx.textAlign = "right";
        ctx.textBaseline = "bottom";
        const ringStr = ringsOn ? formatFar2127Range(rangeEntry.ringNm, unit) : "OFF";
        ctx.fillText(ringStr, box.x + box.w - 6, box.y + box.h - 4);
        ctx.restore();
        break;
      }
      case "pulse": {
        drawBoxFrame(ctx, box, palette, { hovered });
        ctx.save();
        ctx.font = `9px ${FONT_SANS}`;
        ctx.fillStyle = palette.textSecondary;
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        ctx.fillText("PULSE", box.x + box.w * 0.5, box.y + 2);
        ctx.font = `bold 12px ${FONT_MONO}`;
        ctx.fillStyle = palette.textAccent;
        ctx.textBaseline = "bottom";
        ctx.fillText(ownStr(state, "pulseLength", "M2") || "M2", box.x + box.w * 0.5, box.y + box.h - 3);
        ctx.restore();
        break;
      }
      case "mode": {
        const modeTxt = localizeFar2127Choice(proj.presentationMode, lang) || proj.presentationMode;
        drawBoxFrame(ctx, box, palette, {
          hovered,
          active: proj.hdgValid,
          warning: !proj.hdgValid,
        });
        ctx.save();
        ctx.font = `bold 12px ${FONT_MONO}`;
        ctx.fillStyle = proj.hdgValid ? palette.textPrimary : palette.warningColor;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(truncateText(ctx, modeTxt, box.w - 10), box.x + box.w * 0.5, box.y + box.h * 0.5);
        ctx.restore();
        break;
      }
      case "tm_rm": {
        const isTm = proj.motionMode === "TM";
        drawBoxFrame(ctx, box, palette, { hovered, active: isTm });
        ctx.save();
        ctx.font = `bold 13px ${FONT_MONO}`;
        ctx.fillStyle = isTm ? palette.textAccent : palette.textPrimary;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(proj.motionMode, box.x + box.w * 0.5, box.y + box.h * 0.5);
        ctx.restore();
        break;
      }
      case "off_center": {
        const offCtr = ownObj(state, "offCenter");
        const isOn = Boolean(offCtr && ownProp(offCtr, "active") === true);
        drawBoxFrame(ctx, box, palette, { hovered, active: isOn });
        ctx.save();
        ctx.font = `bold 11px ${FONT_MONO}`;
        ctx.fillStyle = isOn ? palette.textAccent : palette.textSecondary;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(isOn ? "OFF CTR ON" : "OFF CTR", box.x + box.w * 0.5, box.y + box.h * 0.5);
        ctx.restore();
        break;
      }
      case "zoom": {
        const zoomObj = ownObj(state, "zoom");
        const isOn = Boolean(zoomObj && ownProp(zoomObj, "active") === true);
        drawBoxFrame(ctx, box, palette, { hovered, active: isOn });
        ctx.save();
        ctx.font = `bold 11px ${FONT_MONO}`;
        ctx.fillStyle = isOn ? palette.textAccent : palette.textSecondary;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(isOn ? "2x ZOOM" : "ZOOM", box.x + box.w * 0.5, box.y + box.h * 0.5);
        ctx.restore();
        break;
      }
      case "cu_tm_reset": {
        drawBoxFrame(ctx, box, palette, { hovered });
        ctx.save();
        ctx.font = `bold 11px ${FONT_MONO}`;
        ctx.fillStyle = palette.textPrimary;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("CU/TM RESET", box.x + box.w * 0.5, box.y + box.h * 0.5);
        ctx.restore();
        break;
      }
      case "tuning": {
        const isAuto = ownProp(dsp, "tuneMode") === "AUTO";
        const tuneLabel = isAuto ? "AUTO" : `M:${Math.round(finiteOr(ownProp(dsp, "tune"), 50))}`;
        drawDspBarBox(
          ctx,
          box,
          palette,
          hovered,
          "TUNE",
          tuneLabel,
          finiteOr(tunePeakRatio, 0.98),
          palette.barFillTune,
          isAuto
        );
        break;
      }
      case "gain": {
        const gVal = clamp(finiteOr(ownProp(dsp, "gain"), 55), 0, 100);
        drawDspBarBox(ctx, box, palette, hovered, "GAIN", String(Math.round(gVal)), gVal / 100, palette.barFillGain);
        break;
      }
      case "ac_sea": {
        const sVal = clamp(finiteOr(ownProp(dsp, "acSea"), 0), 0, 100);
        const isAuto = ownProp(dsp, "seaAutoMode") === "AUTO";
        const sLbl = `${isAuto ? "A " : ""}${Math.round(sVal)}`;
        drawDspBarBox(
          ctx,
          box,
          palette,
          hovered,
          "A/C SEA",
          sLbl,
          sVal / 100,
          palette.barFillSea,
          isAuto
        );
        break;
      }
      case "ac_rain": {
        const rVal = clamp(finiteOr(ownProp(dsp, "acRain"), 0), 0, 100);
        const isAuto = ownProp(dsp, "rainAutoMode") === "AUTO";
        const rLbl = `${isAuto ? "A " : ""}${Math.round(rVal)}`;
        drawDspBarBox(
          ctx,
          box,
          palette,
          hovered,
          "A/C RAIN",
          rLbl,
          rVal / 100,
          palette.barFillRain,
          isAuto
        );
        break;
      }
      case "picture": {
        const isSart = ownProp(dsp, "sartMode") === true;
        drawBoxFrame(ctx, box, palette, { hovered, active: true, danger: isSart });
        ctx.save();
        ctx.font = `bold 11px ${FONT_MONO}`;
        ctx.fillStyle = isSart ? palette.dangerColor : palette.textAccent;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const picTxt = isSart ? "SART 9GHz" : (ownStr(dsp, "picturePreset", "PICTURE 1") || "PICTURE 1");
        ctx.fillText(truncateText(ctx, picTxt, box.w - 10), box.x + box.w * 0.5, box.y + box.h * 0.5);
        ctx.restore();
        break;
      }
      case "hl_off": {
        const held = ownProp(state, "hlOffHeld") === true;
        drawBoxFrame(ctx, box, palette, { hovered, active: held, warning: held });
        ctx.save();
        ctx.font = `bold 11px ${FONT_MONO}`;
        ctx.fillStyle = held ? palette.warningColor : palette.textPrimary;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(held ? "HL HIDDEN" : "HL OFF", box.x + box.w * 0.5, box.y + box.h * 0.5);
        ctx.restore();
        break;
      }
      case "ir":
      case "es":
      case "eav": {
        const val = ownStr(dsp, box.id, "OFF") || "OFF";
        const on = val !== "OFF";
        drawBoxFrame(ctx, box, palette, { hovered, active: on });
        ctx.save();
        ctx.font = `bold 11px ${FONT_MONO}`;
        ctx.fillStyle = palette.textSecondary;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(box.id.toUpperCase(), box.x + 8, box.y + box.h * 0.5);
        ctx.textAlign = "right";
        ctx.fillStyle = on ? palette.textAccent : palette.textMuted;
        ctx.fillText(val, box.x + box.w - 8, box.y + box.h * 0.5);
        ctx.restore();
        break;
      }
      case "ebl1":
      case "ebl2": {
        const slot = box.id === "ebl1" ? 1 : 2;
        const ebl = ownObj(state, slot === 1 ? "ebl1" : "ebl2");
        const active = Boolean(ebl && ownProp(ebl, "active") === true);
        const col = slot === 1 ? palette.ebl1Color : palette.ebl2Color;
        const ofsObj = ownObj(state, "eblOffset");
        const isOfs = Boolean(ofsObj && ownProp(ofsObj, "active") === true && ownProp(ofsObj, "eblSlot") === slot);
        drawBoxFrame(ctx, box, palette, {
          hovered,
          active,
          accentBarColor: active ? col : null,
        });
        ctx.save();
        ctx.font = `bold 11px ${FONT_MONO}`;
        ctx.fillStyle = active ? col : palette.textSecondary;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(`EBL${slot}${isOfs ? " O" : ""}`, box.x + 10, box.y + box.h * 0.5);
        ctx.textAlign = "right";
        ctx.fillStyle = active ? palette.textPrimary : palette.textMuted;
        const refCh = proj.hdgValid && ebl && ownProp(ebl, "ref") === "T" ? "T" : "R";
        const valStr = active ? `${formatDeg1(ownProp(ebl, "deg"))}°${refCh}` : "OFF";
        ctx.fillText(valStr, box.x + box.w - 8, box.y + box.h * 0.5);
        ctx.restore();
        break;
      }
      case "vrm1":
      case "vrm2": {
        const slot = box.id === "vrm1" ? 1 : 2;
        const vrm = ownObj(state, slot === 1 ? "vrm1" : "vrm2");
        const active = Boolean(vrm && ownProp(vrm, "active") === true);
        const col = slot === 1 ? palette.vrm1Color : palette.vrm2Color;
        drawBoxFrame(ctx, box, palette, {
          hovered,
          active,
          accentBarColor: active ? col : null,
        });
        ctx.save();
        ctx.font = `bold 11px ${FONT_MONO}`;
        ctx.fillStyle = active ? col : palette.textSecondary;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(`VRM${slot}`, box.x + 10, box.y + box.h * 0.5);
        ctx.textAlign = "right";
        ctx.fillStyle = active ? palette.textPrimary : palette.textMuted;
        const vrmUnit = vrm ? (ownStr(vrm, "unit", "") || unit) : unit;
        const valStr = active ? formatFar2127Range(finiteOr(ownProp(vrm, "nm"), 0), vrmUnit) : "OFF";
        ctx.fillText(valStr, box.x + box.w - 8, box.y + box.h * 0.5);
        ctx.restore();
        break;
      }
      case "mark": {
        const marksArr = ownProp(state, "marks");
        const mkCount = Array.isArray(marksArr) ? marksArr.length : 0;
        const ofsObj = ownObj(state, "eblOffset");
        const ofsOn = Boolean(ofsObj && ownProp(ofsObj, "active") === true);
        drawBoxFrame(ctx, box, palette, { hovered, active: ofsOn || mkCount > 0 });
        ctx.save();
        ctx.font = `bold 11px ${FONT_SANS}`;
        ctx.fillStyle = palette.textAccent;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText(truncateText(ctx, localizeFar2127Box("mark", lang), box.w - 16), box.x + 8, box.y + 6);
        ctx.font = `10px ${FONT_MONO}`;
        ctx.fillStyle = palette.textPrimary;
        const mkType = ownStr(state, "activeMarkType", "cross") || "cross";
        ctx.fillText(`${mkType.toUpperCase()} (${mkCount})`, box.x + 8, box.y + 24);
        ctx.fillStyle = ofsOn ? palette.ebl1Color : palette.textSecondary;
        const origMode = ownStr(state, "originMarkMode", "GND") || "GND";
        ctx.fillText(ofsOn ? "EBL OFFSET ON" : `REF: ${origMode}`, box.x + 8, box.y + 40);
        ctx.restore();
        break;
      }
      case "pi": {
        const piObj = ownObj(state, "pi");
        const rawActiveSet = piObj ? ownStr(piObj, "activeSet", "OFF") : "OFF";
        const activeKey = rawActiveSet && rawActiveSet !== "OFF" ? rawActiveSet : "OFF";
        const piOn = activeKey !== "OFF";
        const piSets = piObj ? ownObj(piObj, "sets") : null;
        const activeSet = piOn && piSets ? ownObj(piSets, activeKey) : null;
        const rawLc = piObj ? ownProp(piObj, "lineCount") : 2;
        const lineCount = rawLc === 6 ? 6 : (rawLc === 3 ? 3 : 2);
        drawBoxFrame(ctx, box, palette, { hovered, active: piOn });
        ctx.save();
        ctx.font = `bold 11px ${FONT_SANS}`;
        ctx.fillStyle = piOn ? palette.piLineColor : palette.textSecondary;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText(`PI ${piOn ? activeKey : "OFF"}`, box.x + 8, box.y + 6);
        ctx.font = `10px ${FONT_MONO}`;
        ctx.fillStyle = palette.textPrimary;
        if (piOn && activeSet) {
          const brgRef = (ownProp(activeSet, "bearingRef") === "R" || !proj.hdgValid) ? "R" : "T";
          const intNm = finiteOr(ownProp(activeSet, "intervalNm"), 0.5);
          ctx.fillText(`${lineCount}L  ${formatDeg0(ownProp(activeSet, "bearingDeg"))}°${brgRef}`, box.x + 8, box.y + 24);
          ctx.fillStyle = palette.textSecondary;
          ctx.fillText(`INT ${formatFar2127Range(intNm, unit)}`, box.x + 8, box.y + 40);
        } else {
          ctx.fillStyle = palette.textMuted;
          ctx.fillText(`${lineCount} LINES`, box.x + 8, box.y + 28);
        }
        ctx.restore();
        break;
      }
      case "trail_mode": {
        const tr = ownObj(state, "trails") || {};
        const trTime = ownStr(tr, "time", "OFF") || "OFF";
        const trActive = trTime !== "OFF";
        drawBoxFrame(ctx, box, palette, { hovered, active: trActive });
        ctx.save();
        ctx.font = `bold 10px ${FONT_SANS}`;
        ctx.fillStyle = palette.textSecondary;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText("TRAIL MODE", box.x + 8, box.y + 6);
        ctx.font = `bold 14px ${FONT_MONO}`;
        ctx.fillStyle = trActive ? palette.trailColor : palette.textMuted;
        const modeTxt = ownStr(tr, "effectiveMode", "") || ownStr(tr, "mode", "REL") || "REL";
        ctx.fillText(modeTxt, box.x + 8, box.y + 22);
        ctx.font = `10px ${FONT_MONO}`;
        ctx.fillStyle = palette.textSecondary;
        const extras = [];
        const nar = ownStr(tr, "narrow", "OFF");
        const osTr = ownStr(tr, "osTrail", "OFF");
        if (nar && nar !== "OFF") extras.push(nar);
        if (osTr && osTr !== "OFF") extras.push(`OS${osTr}`);
        ctx.fillText(extras.join(" ") || "STD", box.x + 8, box.y + 41);
        ctx.restore();
        break;
      }
      case "trail_time": {
        const tr = ownObj(state, "trails") || {};
        const trTime = ownStr(tr, "time", "OFF") || "OFF";
        const trActive = trTime !== "OFF";
        drawBoxFrame(ctx, box, palette, { hovered, active: trActive });
        ctx.save();
        ctx.font = `bold 10px ${FONT_SANS}`;
        ctx.fillStyle = palette.textSecondary;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText("TRAIL TIME", box.x + 8, box.y + 6);
        ctx.font = `bold 15px ${FONT_MONO}`;
        ctx.fillStyle = trActive ? palette.textAccent : palette.textMuted;
        ctx.fillText(trTime, box.x + 8, box.y + 24);
        ctx.restore();
        break;
      }
      case "brill": {
        const brObj = ownObj(state, "brill");
        const palLabel = ownStr(state, "paletteId", "DAY-GRY") || "DAY-GRY";
        const echoLabel = ownStr(state, "echoColor", "YELLOW") || "YELLOW";
        drawBoxFrame(ctx, box, palette, { hovered });
        ctx.save();
        ctx.font = `bold 10px ${FONT_MONO}`;
        ctx.fillStyle = palette.textAccent;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText(palLabel, box.x + 8, box.y + 6);
        ctx.font = `11px ${FONT_MONO}`;
        ctx.fillStyle = palette.textPrimary;
        ctx.fillText(`BRILL ${Math.round(finiteOr(brObj ? ownProp(brObj, "screenPct") : 80, 80))}%`, box.x + 8, box.y + 22);
        const echoHex = resolveFar2127EchoColor(echoLabel, 14, 15) || "#f7dc2e";
        ctx.fillStyle = echoHex;
        ctx.fillRect(box.x + 8, box.y + 40, 14, 9);
        ctx.fillStyle = palette.textSecondary;
        ctx.font = `10px ${FONT_MONO}`;
        ctx.fillText(echoLabel, box.x + 26, box.y + 39);
        ctx.restore();
        break;
      }
      case "menu": {
        const open = Boolean(menuObj && ownProp(menuObj, "open") === true);
        drawBoxFrame(ctx, box, palette, { hovered, active: open });
        ctx.save();
        ctx.font = `bold 14px ${FONT_MONO}`;
        ctx.fillStyle = open ? palette.textAccent : palette.textPrimary;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(localizeFar2127Box("menu", lang), box.x + box.w * 0.5, box.y + 22);
        ctx.font = `10px ${FONT_MONO}`;
        ctx.fillStyle = palette.textSecondary;
        ctx.fillText(open ? "OPEN (1-9)" : "MAIN 1-9", box.x + box.w * 0.5, box.y + 42);
        ctx.restore();
        break;
      }
      case "hdg": {
        // CRITICAL E08: STRICTLY live ownship HDG — NEVER display Trial Course!
        const valid = proj.hdgValid;
        drawBoxFrame(ctx, box, palette, { hovered, danger: !valid });
        ctx.save();
        ctx.font = `bold 10px ${FONT_SANS}`;
        ctx.fillStyle = palette.textSecondary;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText("HDG", box.x + 8, box.y + 4);
        ctx.font = `bold 15px ${FONT_MONO}`;
        ctx.fillStyle = valid ? palette.textPrimary : palette.dangerColor;
        ctx.textAlign = "right";
        ctx.textBaseline = "bottom";
        ctx.fillText(valid ? `${formatDeg1(ownProp(own, "hdgDeg"))}°T` : "---.-°", box.x + box.w - 8, box.y + box.h - 4);
        ctx.restore();
        break;
      }
      case "spd": {
        const reqSrc = ownStr(state, "speedSource", "") || ownStr(eff, "speedSource", "LOG") || "LOG";
        const stab = ownStr(eff, "stabilizationMode", "SEA STAB") || "SEA STAB";
        let spdVal = null;
        let fault = false;
        if (reqSrc === "MAN") {
          spdVal = finiteOr(ownProp(state, "manualSpeedKn"), 0);
          fault = false;
        } else if (reqSrc === "GPS") {
          fault = !proj.gpsValid;
          const sog = ownProp(own, "sogKn");
          spdVal = proj.gpsValid && Number.isFinite(sog) ? sog : null;
        } else if (reqSrc === "REF") {
          const refSol = ownObj(aa, "refSolution");
          const refOk = Boolean(refSol && ownProp(refSol, "valid") === true);
          fault = !refOk;
          spdVal = refOk ? finiteOr(ownProp(refSol, "sogKn"), 0) : null;
        } else {
          // LOG / BT: strictly fail-closed on !proj.spdValid — NEVER fall back to own.sogKn
          fault = !proj.spdValid;
          const stw = ownProp(own, "stwKn");
          spdVal = proj.spdValid && Number.isFinite(stw) ? stw : null;
        }

        drawBoxFrame(ctx, box, palette, { hovered, danger: fault });
        ctx.save();
        ctx.font = `bold 10px ${FONT_MONO}`;
        ctx.fillStyle = fault ? palette.dangerColor : palette.textSecondary;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText(`SPD ${reqSrc}`, box.x + 8, box.y + 3);
        ctx.font = `9px ${FONT_MONO}`;
        ctx.fillStyle = stab === "GND STAB" ? palette.okColor : palette.textAccent;
        ctx.fillText(stab, box.x + 8, box.y + 21);

        ctx.font = `bold 14px ${FONT_MONO}`;
        ctx.fillStyle = spdVal !== null ? palette.textPrimary : palette.dangerColor;
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        ctx.fillText(spdVal !== null ? `${spdVal.toFixed(1)}kn` : "---.-kn", box.x + box.w - 8, box.y + box.h * 0.5);
        ctx.restore();
        break;
      }
      case "cog_sog": {
        // CRITICAL E08: STRICTLY live ownship COG/SOG — NEVER display Trial values!
        const ownCog = ownProp(own, "cogDeg");
        const ownSog = ownProp(own, "sogKn");
        const ok = proj.gpsValid && Number.isFinite(ownCog) && Number.isFinite(ownSog);
        drawBoxFrame(ctx, box, palette, { hovered, warning: !proj.gpsValid });
        ctx.save();
        ctx.font = `bold 10px ${FONT_SANS}`;
        ctx.fillStyle = palette.textSecondary;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText("COG", box.x + 8, box.y + box.h * 0.5);
        ctx.fillText("SOG", box.x + 178, box.y + box.h * 0.5);

        ctx.font = `bold 13px ${FONT_MONO}`;
        ctx.fillStyle = ok ? palette.textPrimary : palette.warningColor;
        ctx.textAlign = "right";
        ctx.fillText(ok ? `${formatDeg1(ownCog)}°T` : "---.-°", box.x + 162, box.y + box.h * 0.5);
        ctx.fillText(ok ? `${ownSog.toFixed(1)} kn` : "--.- kn", box.x + box.w - 8, box.y + box.h * 0.5);
        ctx.restore();
        break;
      }
      case "posn": {
        const ownLat = ownProp(own, "lat");
        const ownLon = ownProp(own, "lon");
        const hasFix = proj.gpsValid && Number.isFinite(ownLat) && Number.isFinite(ownLon);
        drawBoxFrame(ctx, box, palette, { hovered, warning: !hasFix });
        ctx.save();
        ctx.font = `bold 10px ${FONT_SANS}`;
        ctx.fillStyle = palette.textSecondary;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText("POSN", box.x + 8, box.y + box.h * 0.5);
        ctx.font = `bold 11px ${FONT_MONO}`;
        ctx.fillStyle = hasFix ? palette.textPrimary : palette.warningColor;
        ctx.textAlign = "right";
        const posTxt = hasFix
          ? `${formatLatLonCoord(ownLat, true)}  ${formatLatLonCoord(ownLon, false)}`
          : "NO GPS FIX";
        ctx.fillText(posTxt, box.x + box.w - 8, box.y + box.h * 0.5);
        ctx.restore();
        break;
      }
      case "utc": {
        drawBoxFrame(ctx, box, palette, { hovered });
        ctx.save();
        ctx.font = `bold 11px ${FONT_MONO}`;
        ctx.fillStyle = palette.textPrimary;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(formatUtcFromTick(ownProp(state, "simTick")), box.x + box.w * 0.5, box.y + box.h * 0.5);
        ctx.restore();
        break;
      }
      case "watch": {
        const wa = ownObj(aa, "watchAlarm") || {};
        const frozen = ownProp(wa, "displayFrozen") === true || ownProp(wa, "color") === "red";
        const enabled = ownProp(wa, "enabled") === true;
        drawBoxFrame(ctx, box, palette, {
          hovered,
          active: enabled,
          danger: frozen,
          customBg: frozen ? palette.dangerColor : null,
        });
        ctx.save();
        ctx.font = `bold 11px ${FONT_MONO}`;
        ctx.fillStyle = frozen ? "#ffffff" : (enabled ? palette.textAccent : palette.textMuted);
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const wTxt = frozen
          ? "WATCH 0:00"
          : (enabled ? `WATCH ${formatMmSs(ownProp(wa, "remainingSec"))}` : "WATCH OFF");
        ctx.fillText(wTxt, box.x + box.w * 0.5, box.y + box.h * 0.5);
        ctx.restore();
        break;
      }
      case "nav_data": {
        drawBoxFrame(ctx, box, palette, { hovered });
        const page = Math.abs(Math.floor(finiteOr(ownProp(state, "navDataPage"), 0))) % 3;
        ctx.save();
        ctx.font = `10px ${FONT_MONO}`;
        ctx.fillStyle = palette.textAccent;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText(`NAV P${page + 1}`, box.x + 8, box.y + 4);
        ctx.font = `11px ${FONT_MONO}`;
        ctx.fillStyle = palette.textPrimary;
        ctx.textBaseline = "bottom";
        let line = "";
        if (page === 0) {
          const depthM = ownProp(own, "depthM");
          const waterTempC = ownProp(own, "waterTempC");
          const dStr = Number.isFinite(depthM) ? `${depthM.toFixed(1)}m` : "---";
          const tStr = Number.isFinite(waterTempC) ? `${waterTempC.toFixed(1)}°C` : "---";
          line = `DEPTH ${dStr}   TEMP ${tStr}`;
        } else if (page === 1) {
          const stab = ownStr(eff, "stabilizationMode", "SEA STAB") || "SEA STAB";
          line = `SET ${formatDeg0(ownProp(state, "setDeg"))}°  DRIFT ${finiteOr(ownProp(state, "driftKn"), 0).toFixed(1)}kn  ${stab}`;
        } else {
          const ant = ownStr(state, "antennaType", "XN20AF") || "XN20AF";
          const rpm = ownProp(state, "antennaRpm") === 42 ? 42 : 24;
          line = `${ant} ${rpm}RPM  ON:${(finiteOr(ownProp(state, "onTimeSec"), 0) / 3600).toFixed(1)}h TX:${(finiteOr(ownProp(state, "txTimeSec"), 0) / 3600).toFixed(1)}h`;
        }
        ctx.fillText(truncateText(ctx, line, box.w - 16), box.x + 8, box.y + box.h - 4);
        ctx.restore();
        break;
      }
      case "cursor": {
        const cur = ownObj(state, "cursor") || {};
        const useRel = !proj.hdgValid || ownProp(cur, "ref") === "R";
        const brgStr = useRel
          ? `${formatSignedDeg1(ownProp(cur, "relBearingDeg"))}°R`
          : `${formatDeg1(ownProp(cur, "bearingDeg"))}°T`;
        const curUnit = ownStr(cur, "unit", "") || unit;
        const rngStr = formatFar2127Range(finiteOr(ownProp(cur, "rangeNm"), 0), curUnit);
        drawBoxFrame(ctx, box, palette, { hovered });
        ctx.save();
        ctx.font = `bold 10px ${FONT_SANS}`;
        ctx.fillStyle = palette.textSecondary;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText(`CURSOR (${ownProp(cur, "size") === "LARGE" ? "L" : "S"})`, box.x + 8, box.y + 5);

        ctx.font = `bold 12px ${FONT_MONO}`;
        ctx.fillStyle = palette.textPrimary;
        ctx.textAlign = "right";
        ctx.fillText(`${brgStr}   ${rngStr}`, box.x + box.w - 8, box.y + 4);

        ctx.font = `11px ${FONT_MONO}`;
        ctx.fillStyle = palette.textSecondary;
        ctx.textAlign = "left";
        ctx.textBaseline = "bottom";
        const curLat = ownProp(cur, "lat");
        const curLon = ownProp(cur, "lon");
        const latLonStr =
          proj.gpsValid && proj.hdgValid && Number.isFinite(curLat) && Number.isFinite(curLon)
            ? `${formatLatLonCoord(curLat, true)}  ${formatLatLonCoord(curLon, false)}`
            : "--°--.---'-   ---°--.---'-";
        ctx.fillText(latLonStr, box.x + 8, box.y + box.h - 5);
        ctx.restore();
        break;
      }
      case "tt_vector": {
        const vm = ownStr(aa, "effectiveVectorMode", "") || ownStr(aa, "vectorMode", "REL") || "REL";
        const vt = finiteOr(ownProp(aa, "vectorTimeMin"), 6);
        const vtStr = vt <= 0 ? "OFF" : (vt < 1 ? "30s" : `${Math.round(vt)}m`);
        drawBoxFrame(ctx, box, palette, { hovered, active: vt > 0 });
        ctx.save();
        ctx.font = `bold 10px ${FONT_SANS}`;
        ctx.fillStyle = palette.textSecondary;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText("VECTOR", box.x + 8, box.y + 4);
        ctx.font = `bold 12px ${FONT_MONO}`;
        ctx.fillStyle = palette.textAccent;
        ctx.textAlign = "right";
        ctx.textBaseline = "bottom";
        ctx.fillText(`${vm} ${vtStr}`, box.x + box.w - 8, box.y + box.h - 4);
        ctx.restore();
        break;
      }
      case "cpa_limit": {
        const on = ownProp(aa, "cpaAlarmOn") !== false;
        drawBoxFrame(ctx, box, palette, { hovered, active: on });
        ctx.save();
        ctx.font = `10px ${FONT_MONO}`;
        ctx.fillStyle = on ? palette.textPrimary : palette.textMuted;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText(`CPA ${finiteOr(ownProp(aa, "cpaLimitNm"), 2.0).toFixed(1)} NM`, box.x + 8, box.y + 4);
        ctx.textBaseline = "bottom";
        ctx.fillText(`TCPA ${Math.round(finiteOr(ownProp(aa, "tcpaLimitMin"), 12))} min`, box.x + 8, box.y + box.h - 4);
        ctx.restore();
        break;
      }
      case "past_posn": {
        const iv = ownStr(aa, "pastPosnInterval", "OFF") || "OFF";
        const on = iv !== "OFF";
        const pts = ownProp(aa, "pastPosnPoints") === 10 ? 10 : 5;
        drawBoxFrame(ctx, box, palette, { hovered, active: on });
        ctx.save();
        ctx.font = `bold 10px ${FONT_SANS}`;
        ctx.fillStyle = palette.textSecondary;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText("PAST POSN", box.x + 8, box.y + 4);
        ctx.font = `bold 11px ${FONT_MONO}`;
        ctx.fillStyle = on ? palette.textAccent : palette.textMuted;
        ctx.textAlign = "right";
        ctx.textBaseline = "bottom";
        ctx.fillText(on ? `${iv} (${pts})` : "OFF", box.x + box.w - 8, box.y + box.h - 4);
        ctx.restore();
        break;
      }
      case "trial": {
        // CRITICAL T4-019: When mode === "OFF", render ONLY "TRIAL / OFF"
        // (never stored trialCourseDeg/trialSpeedKn) so OFF restoration is bit-identical!
        const trial = ownObj(aa, "trial") || {};
        const trialMode = ownStr(trial, "mode", "OFF") || "OFF";
        const isActive = trialMode !== "OFF";
        drawBoxFrame(ctx, box, palette, {
          hovered,
          active: isActive,
          customBg: isActive ? palette.panelBgActive : null,
          customBorder: isActive ? palette.trialColor : null,
          accentBarColor: isActive ? palette.trialColor : null,
        });
        ctx.save();
        if (isActive) {
          // Strong trial indicator bar across y = 288..304 lattice points
          ctx.fillStyle = rgbaStr([245, 190, 40], 0.24);
          ctx.fillRect(box.x + 5, box.y + 2, box.w - 7, box.h - 4);
          ctx.font = `bold 11px ${FONT_MONO}`;
          ctx.fillStyle = palette.trialColor;
          ctx.textAlign = "left";
          ctx.textBaseline = "top";
          ctx.fillText(`T ${trialMode}`, box.x + 10, box.y + 4);
          ctx.font = `bold 10px ${FONT_MONO}`;
          ctx.fillStyle = palette.textPrimary;
          ctx.textBaseline = "bottom";
          ctx.fillText(
            `C:${formatDeg0(ownProp(trial, "trialCourseDeg"))}° S:${finiteOr(ownProp(trial, "trialSpeedKn"), 0).toFixed(1)}`,
            box.x + 10,
            box.y + box.h - 4
          );
        } else {
          ctx.font = `bold 10px ${FONT_SANS}`;
          ctx.fillStyle = palette.textSecondary;
          ctx.textAlign = "left";
          ctx.textBaseline = "top";
          ctx.fillText("TRIAL", box.x + 8, box.y + 4);
          ctx.font = `bold 11px ${FONT_MONO}`;
          ctx.fillStyle = palette.textMuted;
          ctx.textAlign = "right";
          ctx.textBaseline = "bottom";
          ctx.fillText("OFF", box.x + box.w - 8, box.y + box.h - 4);
        }
        ctx.restore();
        break;
      }
      case "az1":
      case "az2": {
        const az = ownObj(aa, box.id);
        const on = Boolean(az && ownProp(az, "enabled") === true);
        drawBoxFrame(ctx, box, palette, { hovered, active: on, accentBarColor: on ? palette.azZoneColor : null });
        ctx.save();
        ctx.font = `bold 11px ${FONT_MONO}`;
        ctx.fillStyle = on ? palette.azZoneColor : palette.textSecondary;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(box.id.toUpperCase(), box.x + 10, box.y + box.h * 0.5);
        ctx.textAlign = "right";
        ctx.fillStyle = on ? palette.textPrimary : palette.textMuted;
        const val = on ? `${finiteOr(ownProp(az, "innerNm"), 0).toFixed(1)}-${finiteOr(ownProp(az, "outerNm"), 0).toFixed(1)}` : "OFF";
        ctx.fillText(val, box.x + box.w - 8, box.y + box.h * 0.5);
        ctx.restore();
        break;
      }
      case "guard1":
      case "guard2": {
        const gz = ownObj(aa, box.id);
        const mode = gz ? (ownStr(gz, "mode", "OFF") || "OFF") : "OFF";
        const on = mode !== "OFF";
        const trig = Boolean(gz && ownProp(gz, "triggered") === true);
        const col = trig ? palette.guardZoneAlarmColor : palette.guardZoneColor;
        drawBoxFrame(ctx, box, palette, {
          hovered,
          active: on,
          danger: trig,
          accentBarColor: on ? col : null,
        });
        ctx.save();
        ctx.font = `bold 11px ${FONT_MONO}`;
        ctx.fillStyle = on ? col : palette.textSecondary;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(box.id === "guard1" ? "GUARD 1" : "GUARD 2", box.x + 10, box.y + box.h * 0.5);
        ctx.textAlign = "right";
        ctx.fillStyle = trig ? palette.dangerColor : (on ? palette.textPrimary : palette.textMuted);
        ctx.fillText(trig ? `ALM ${mode}` : mode, box.x + box.w - 8, box.y + box.h * 0.5);
        ctx.restore();
        break;
      }
      case "ais": {
        const ais = ownObj(aa, "ais") || {};
        const mode = ownStr(ais, "displayMode", "ALL") || "ALL";
        const on = mode !== "OFF";
        const fusObj = ownObj(aa, "fusion");
        const fusOn = Boolean(fusObj && ownProp(fusObj, "enabled") === true);
        drawBoxFrame(ctx, box, palette, { hovered, active: on, accentBarColor: on ? palette.aisColor : null });
        ctx.save();
        ctx.font = `bold 10px ${FONT_MONO}`;
        ctx.fillStyle = on ? palette.aisColor : palette.textSecondary;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText(`AIS ${mode}`, box.x + 10, box.y + 4);
        ctx.font = `10px ${FONT_MONO}`;
        ctx.fillStyle = palette.textPrimary;
        ctx.textBaseline = "bottom";
        ctx.fillText(`N:${finiteOr(ownProp(ais, "displayedCount"), 0)}${fusOn ? " [FUS]" : ""}`, box.x + 10, box.y + box.h - 4);
        ctx.restore();
        break;
      }
      case "target_list": {
        const open = ownProp(state, "targetListOpen") === true;
        drawBoxFrame(ctx, box, palette, { hovered, active: open });
        ctx.save();
        ctx.font = `bold 10px ${FONT_SANS}`;
        ctx.fillStyle = open ? palette.textAccent : palette.textPrimary;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText("TARGET LIST", box.x + 8, box.y + 4);
        ctx.font = `10px ${FONT_MONO}`;
        ctx.fillStyle = palette.textSecondary;
        ctx.textBaseline = "bottom";
        ctx.fillText(`SORT: ${ownStr(aa, "targetListSort", "CPA") || "CPA"}`, box.x + 8, box.y + box.h - 4);
        ctx.restore();
        break;
      }
      case "target_data_1":
        drawTargetDataSlotBox(ctx, box, 0, state, palette, hovered, lang);
        break;
      case "target_data_2":
        drawTargetDataSlotBox(ctx, box, 1, state, palette, hovered, lang);
        break;
      case "target_data_3":
        drawTargetDataSlotBox(ctx, box, 2, state, palette, hovered, lang);
        break;
      case "alarm":
        drawAlarmBox(ctx, box, state, palette, hovered, lang, blinkOn);
        break;
      case "guidance":
        drawGuidanceBox(ctx, box, state, palette, hoveredBoxId, lang);
        break;
      default: {
        drawBoxFrame(ctx, box, palette, { hovered });
        ctx.save();
        ctx.font = `11px ${FONT_MONO}`;
        ctx.fillStyle = palette.textPrimary;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(localizeFar2127Box(box.id, lang), box.x + box.w * 0.5, box.y + box.h * 0.5);
        ctx.restore();
        break;
      }
    }
  }
}

/* ========================================================================== *
 * 6. Operational State Cards, Self-Test / Panel-Test / LCD-Test & Hold Banners
 * ========================================================================== */

function drawWarmupOrStandbyCard(ctx, state, palette, lang) {
  const pState = ownProp(state, "powerState");
  const isWarm = pState === "warmup";
  const isStby = pState === "standby";
  if (!isWarm && !isStby) return;

  const cw = 320;
  const ch = isWarm ? 190 : 126;
  const cx = PPI_CENTER_X;
  const cy = PPI_CENTER_Y;
  const x = cx - cw * 0.5;
  const y = cy - ch * 0.5;

  ctx.save();
  safeSetLineDash(ctx, []);
  ctx.fillStyle = rgbaStr(palette.panelBgRgb, 0.94);
  ctx.fillRect(x, y, cw, ch);
  ctx.strokeStyle = isWarm ? palette.warningColor : palette.panelBorderActive;
  ctx.lineWidth = 2;
  ctx.strokeRect(x + 1, y + 1, cw - 2, ch - 2);

  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  if (isWarm) {
    const rawWarm = ownProp(state, "warmupRemainingSec");
    const remSec = Math.max(0, Math.ceil(finiteOr(rawWarm, 0)));
    const frac = clamp((180 - finiteOr(rawWarm, 180)) / 180, 0, 1);

    // Circular progress ring framing the warm-up card inside PPI
    ctx.strokeStyle = palette.barTrack;
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.arc(cx, cy, 198, 0, TAU);
    ctx.stroke();
    if (frac > 0.002) {
      ctx.strokeStyle = palette.warningColor;
      ctx.lineWidth = 6;
      ctx.beginPath();
      ctx.arc(cx, cy, 198, -Math.PI * 0.5, -Math.PI * 0.5 + frac * TAU);
      ctx.stroke();
    }

    ctx.font = `bold 16px ${FONT_MONO}`;
    ctx.fillStyle = palette.warningColor;
    ctx.fillText(localizeFar2127PowerMode("warmup", lang), cx, y + 28);

    ctx.font = `bold 28px ${FONT_MONO}`;
    ctx.fillStyle = palette.textPrimary;
    ctx.fillText(`WAIT ${formatMmSs(remSec)}`, cx, y + 72);

    ctx.font = `11px ${FONT_SANS}`;
    ctx.fillStyle = palette.textSecondary;
    ctx.fillText(tFar2127(lang, "power.warmupCountdown", { sec: remSec }), cx, y + 104);

    // Progress bar
    const bx = x + 30;
    const by = y + 124;
    const bw = cw - 60;
    ctx.fillStyle = palette.barTrack;
    ctx.fillRect(bx, by, bw, 12);
    ctx.fillStyle = palette.warningColor;
    ctx.fillRect(bx, by, Math.round(bw * frac), 12);
    ctx.strokeStyle = palette.panelBorder;
    ctx.lineWidth = 1;
    ctx.strokeRect(bx, by, bw, 12);

    ctx.font = `11px ${FONT_MONO}`;
    ctx.fillStyle = palette.textSecondary;
    const onH = (finiteOr(ownProp(state, "onTimeSec"), 0) / 3600).toFixed(2);
    const txH = (finiteOr(ownProp(state, "txTimeSec"), 0) / 3600).toFixed(2);
    ctx.fillText(
      `${tFar2127(lang, "status.onTime", { hours: onH })}   ${tFar2127(lang, "status.txTime", { hours: txH })}`,
      cx,
      y + 162
    );
  } else {
    ctx.font = `bold 26px ${FONT_MONO}`;
    ctx.fillStyle = palette.textAccent;
    ctx.fillText("ST-BY", cx, y + 38);

    ctx.font = `12px ${FONT_SANS}`;
    ctx.fillStyle = palette.textPrimary;
    ctx.fillText(localizeFar2127PowerMode("standby", lang), cx, y + 70);

    ctx.font = `11px ${FONT_MONO}`;
    ctx.fillStyle = palette.textSecondary;
    const onH = (finiteOr(ownProp(state, "onTimeSec"), 0) / 3600).toFixed(2);
    const txH = (finiteOr(ownProp(state, "txTimeSec"), 0) / 3600).toFixed(2);
    ctx.fillText(
      `${tFar2127(lang, "status.onTime", { hours: onH })}   ${tFar2127(lang, "status.txTime", { hours: txH })}`,
      cx,
      y + 102
    );
  }
  ctx.restore();
}

function drawSelfTestOverlay(ctx, state, palette, lang) {
  const stMode = readSelfTestMode(state);
  if (stMode === "none" || stMode === "lcd-test") return;
  const st = ownObj(state, "selfTest") || {};

  const cw = 390;
  const ch = 250;
  const x = PPI_CENTER_X - cw * 0.5;
  const y = PPI_CENTER_Y - ch * 0.5;

  ctx.save();
  safeSetLineDash(ctx, []);
  ctx.fillStyle = palette.menuBg;
  ctx.fillRect(x, y, cw, ch);
  ctx.strokeStyle = palette.panelBorderActive;
  ctx.lineWidth = 2;
  ctx.strokeRect(x + 1, y + 1, cw - 2, ch - 2);

  ctx.fillStyle = palette.menuHeaderBg;
  ctx.fillRect(x + 2, y + 2, cw - 4, 30);
  ctx.font = `bold 13px ${FONT_MONO}`;
  ctx.fillStyle = palette.textAccent;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  if (stMode === "self-test") {
    ctx.fillText("FAR-2127 SYSTEM SELF-TEST", PPI_CENTER_X, y + 17);
    const rows = [
      ["CPU / RPU-013", ownProp(st, "cpuOk") !== false],
      ["ROM CHECKSUM", ownProp(st, "romOk") !== false],
      ["RAM MEMORY", ownProp(st, "ramOk") !== false],
      ["NMEA-0183 BUS", ownProp(st, "nmeaOk") !== false],
    ];
    for (let i = 0; i < rows.length; i++) {
      const ry = y + 54 + i * 28;
      ctx.font = `12px ${FONT_MONO}`;
      ctx.fillStyle = palette.textPrimary;
      ctx.textAlign = "left";
      ctx.fillText(rows[i][0], x + 26, ry);
      ctx.textAlign = "right";
      ctx.fillStyle = rows[i][1] ? palette.okColor : palette.dangerColor;
      ctx.fillText(rows[i][1] ? "OK" : "FAULT", x + cw - 26, ry);
    }
    const statusTxt = ownStr(st, "status", "PASS") || "PASS";
    ctx.textAlign = "center";
    ctx.font = `bold 14px ${FONT_MONO}`;
    ctx.fillStyle = statusTxt === "FAULT" ? palette.dangerColor : palette.okColor;
    ctx.fillText(`STATUS: ${statusTxt}`, PPI_CENTER_X, y + 178);
    ctx.font = `11px ${FONT_MONO}`;
    ctx.fillStyle = palette.textSecondary;
    ctx.fillText(
      `ON ${(finiteOr(ownProp(state, "onTimeSec"), 0) / 3600).toFixed(2)}h   TX ${(finiteOr(ownProp(state, "txTimeSec"), 0) / 3600).toFixed(2)}h`,
      PPI_CENTER_X,
      y + 206
    );
  } else if (stMode === "panel-test") {
    const rcuVar = ownStr(state, "rcuVariant", "RCU-014") || "RCU-014";
    const lastCtrl = ownStr(st, "lastControl", "---") || "---";
    ctx.fillText(`PANEL KEY TEST (${rcuVar})`, PPI_CENTER_X, y + 17);
    ctx.font = `12px ${FONT_MONO}`;
    ctx.fillStyle = palette.textSecondary;
    ctx.fillText("PRESS ANY RCU KEY OR ROTARY CONTROL", PPI_CENTER_X, y + 70);
    ctx.font = `bold 18px ${FONT_MONO}`;
    ctx.fillStyle = palette.textAccent;
    ctx.fillText(`LAST: ${lastCtrl}`, PPI_CENTER_X, y + 120);
    ctx.font = `bold 14px ${FONT_MONO}`;
    ctx.fillStyle = palette.okColor;
    ctx.fillText(`COUNT: ${finiteOr(ownProp(st, "pressCount"), 0)}`, PPI_CENTER_X, y + 160);
  } else if (stMode === "confirm-factory-reset") {
    ctx.fillText("FACTORY DEFAULT RESET", PPI_CENTER_X, y + 17);
    ctx.font = `13px ${FONT_SANS}`;
    ctx.fillStyle = palette.warningColor;
    ctx.fillText("RESTORE ALL SETTINGS TO FACTORY DEFAULTS?", PPI_CENTER_X, y + 84);

    const yes = ownProp(st, "confirmReset") === true;
    const btnW = 110;
    const btnH = 38;
    const noX = PPI_CENTER_X - btnW - 18;
    const yesX = PPI_CENTER_X + 18;
    const btnY = y + 128;

    ctx.fillStyle = !yes ? palette.panelBorderActive : palette.panelBg;
    ctx.fillRect(noX, btnY, btnW, btnH);
    ctx.strokeStyle = palette.panelBorderActive;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(noX, btnY, btnW, btnH);
    ctx.font = `bold 14px ${FONT_MONO}`;
    ctx.fillStyle = !yes ? palette.menuBg : palette.textPrimary;
    ctx.fillText("NO", noX + btnW * 0.5, btnY + btnH * 0.5);

    ctx.fillStyle = yes ? palette.dangerColor : palette.panelBg;
    ctx.fillRect(yesX, btnY, btnW, btnH);
    ctx.strokeStyle = palette.dangerColor;
    ctx.strokeRect(yesX, btnY, btnW, btnH);
    ctx.fillStyle = yes ? "#ffffff" : palette.dangerColor;
    ctx.fillText("YES", yesX + btnW * 0.5, btnY + btnH * 0.5);
  }

  ctx.font = `10px ${FONT_MONO}`;
  ctx.fillStyle = palette.textMuted;
  ctx.textAlign = "center";
  ctx.fillText(tFar2127(lang, "menu.backHint"), PPI_CENTER_X, y + ch - 16);
  ctx.restore();
}

function drawLcdTestPattern(ctx, patternIdx) {
  const idx = ((Math.floor(finiteOr(patternIdx, 0)) % 6) + 6) % 6;
  ctx.save();
  safeSetLineDash(ctx, []);

  if (idx === 0) {
    // 8-color SMPTE-style calibration bars + lower grayscale bar
    const colors = ["#e8e8e8", "#e8e820", "#20d8e8", "#20d838", "#d820d8", "#e82828", "#2840e8", "#101010"];
    const bw = SXGA_WIDTH / colors.length;
    for (let i = 0; i < colors.length; i++) {
      ctx.fillStyle = colors[i];
      ctx.fillRect(i * bw, 0, bw + 1, SXGA_HEIGHT * 0.75);
    }
    for (let g = 0; g < 16; g++) {
      const v = Math.round((g / 15) * 255);
      ctx.fillStyle = `rgb(${v},${v},${v})`;
      ctx.fillRect((g * SXGA_WIDTH) / 16, SXGA_HEIGHT * 0.75, SXGA_WIDTH / 16 + 1, SXGA_HEIGHT * 0.25);
    }
  } else if (idx === 1) {
    ctx.fillStyle = "#d92626";
    ctx.fillRect(0, 0, SXGA_WIDTH, SXGA_HEIGHT);
  } else if (idx === 2) {
    ctx.fillStyle = "#1fb848";
    ctx.fillRect(0, 0, SXGA_WIDTH, SXGA_HEIGHT);
  } else if (idx === 3) {
    ctx.fillStyle = "#2466e0";
    ctx.fillRect(0, 0, SXGA_WIDTH, SXGA_HEIGHT);
  } else if (idx === 4) {
    for (let s = 0; s < 16; s++) {
      const v = Math.round((s / 15) * 255);
      ctx.fillStyle = `rgb(${v},${v},${v})`;
      ctx.fillRect((s * SXGA_WIDTH) / 16, 0, SXGA_WIDTH / 16 + 1, SXGA_HEIGHT);
    }
  } else {
    // Crosshatch alignment grid + SXGA PPI geometry check circle
    ctx.fillStyle = "#0a0e14";
    ctx.fillRect(0, 0, SXGA_WIDTH, SXGA_HEIGHT);
    ctx.strokeStyle = "#d8e6f5";
    ctx.lineWidth = 1;
    for (let x = 0; x <= SXGA_WIDTH; x += 64) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, SXGA_HEIGHT);
      ctx.stroke();
    }
    for (let y = 0; y <= SXGA_HEIGHT; y += 64) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(SXGA_WIDTH, y);
      ctx.stroke();
    }
    ctx.strokeStyle = "#32e678";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(PPI_CENTER_X, PPI_CENTER_Y, PPI_RADIUS, 0, TAU);
    ctx.stroke();
  }

  // Corner caption strictly outside (4,4)
  ctx.fillStyle = "rgba(0,0,0,0.72)";
  ctx.fillRect(24, 20, 260, 32);
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = 1;
  ctx.strokeRect(24.5, 20.5, 259, 31);
  ctx.fillStyle = "#ffffff";
  ctx.font = `bold 13px ${FONT_MONO}`;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(`LCD TEST ${idx + 1}/6  (MENU EXIT)`, 34, 36);
  ctx.restore();
}

function drawWatchFreezeAndPowerHoldBanners(ctx, state, palette, lang) {
  const aa = ownObj(state, "arpaAis");
  const wa = aa ? ownObj(aa, "watchAlarm") : null;
  if (wa && (ownProp(wa, "displayFrozen") === true || ownProp(wa, "color") === "red")) {
    const bw = 390;
    const bh = 48;
    const bx = PPI_CENTER_X - bw * 0.5;
    const by = PPI_TOP + 22;
    ctx.save();
    ctx.fillStyle = palette.dangerColor;
    ctx.fillRect(bx, by, bw, bh);
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 2;
    ctx.strokeRect(bx + 1, by + 1, bw - 2, bh - 2);
    ctx.fillStyle = "#ffffff";
    ctx.font = `bold 14px ${FONT_MONO}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(tFar2127(lang, "alarm.watchFreeze"), PPI_CENTER_X, by + 17);
    ctx.font = `11px ${FONT_MONO}`;
    ctx.fillText(tFar2127(lang, "alarm.ackHint"), PPI_CENTER_X, by + 35);
    ctx.restore();
  }

  const held = ownObj(state, "heldControls");
  if (held && ownProp(held, "power") === true && ownProp(state, "powerState") !== "off") {
    const remMs = clamp(finiteOr(ownProp(held, "powerRemainingMs"), 3000), 0, 3000);
    const elapsedMs = clamp(finiteOr(ownProp(held, "powerElapsedMs"), 3000 - remMs), 0, 3000);
    const sec = Math.max(0, Math.ceil(remMs / 1000));
    const bw = 340;
    const bh = 66;
    const bx = PPI_CENTER_X - bw * 0.5;
    const by = PPI_CENTER_Y - bh * 0.5;

    ctx.save();
    ctx.fillStyle = rgbaStr([20, 12, 12], 0.94);
    ctx.fillRect(bx, by, bw, bh);
    ctx.strokeStyle = palette.dangerColor;
    ctx.lineWidth = 2;
    ctx.strokeRect(bx + 1, by + 1, bw - 2, bh - 2);
    ctx.fillStyle = "#ffffff";
    ctx.font = `bold 13px ${FONT_MONO}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(tFar2127(lang, "power.holdPowerOff", { sec }), PPI_CENTER_X, by + 24);
    ctx.fillStyle = palette.barTrack;
    ctx.fillRect(bx + 20, by + 42, bw - 40, 12);
    ctx.fillStyle = palette.dangerColor;
    ctx.fillRect(bx + 20, by + 42, Math.round((bw - 40) * (elapsedMs / 3000)), 12);
    ctx.restore();
  }
}

/* ========================================================================== *
 * 7. Main Dual-Buffer SXGA 1280x1024 Renderer Factory
 * ========================================================================== */

function sanitizeStateBlindSectors(state) {
  const raw = ownProp(state, "blindSectors");
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out = [];
  const limit = Math.min(raw.length, 2);
  for (let i = 0; i < limit; i++) {
    const sec = raw[i];
    if (!sec || typeof sec !== "object") continue;
    const entry = {
      enabled: ownProp(sec, "enabled") !== false,
    };
    const sRel = ownProp(sec, "startRelDeg");
    const eRel = ownProp(sec, "endRelDeg");
    const sDeg = ownProp(sec, "startDeg");
    const eDeg = ownProp(sec, "endDeg");
    const wDeg = ownProp(sec, "widthDeg");
    if (Number.isFinite(sRel) && Number.isFinite(eRel)) {
      entry.startRelDeg = sRel;
      entry.endRelDeg = eRel;
    } else if (Number.isFinite(sDeg)) {
      entry.startDeg = sDeg;
      if (Number.isFinite(eDeg)) entry.endDeg = eDeg;
      if (Number.isFinite(wDeg)) entry.widthDeg = wDeg;
      if (ownProp(sec, "relative") !== undefined) {
        entry.relative = ownProp(sec, "relative") === true;
      }
    } else {
      continue;
    }
    const atten = ownProp(sec, "attenuation");
    if (Number.isFinite(atten)) {
      entry.attenuation = clamp(atten, 0, 1);
    }
    out.push(entry);
  }
  return out;
}

function serializeBlindSectorsKey(sectors) {
  if (!Array.isArray(sectors) || sectors.length === 0) return "";
  const parts = [];
  for (let i = 0; i < sectors.length; i++) {
    const s = sectors[i];
    if (!s || typeof s !== "object") continue;
    parts.push([
      ownProp(s, "enabled") !== false ? 1 : 0,
      safePrimitiveText(ownProp(s, "startRelDeg"), ""),
      safePrimitiveText(ownProp(s, "endRelDeg"), ""),
      safePrimitiveText(ownProp(s, "startDeg"), ""),
      safePrimitiveText(ownProp(s, "endDeg"), ""),
      safePrimitiveText(ownProp(s, "widthDeg"), ""),
      ownProp(s, "relative") === true ? 1 : 0,
      safePrimitiveText(ownProp(s, "attenuation"), ""),
    ].join(":"));
  }
  return parts.join(",");
}

function propagateStressTargetLinear(t, simTick) {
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
  const lengthRaw = ownProp(t, "lengthM");
  const beamRaw = ownProp(t, "beamM");
  const safeCog = Number.isFinite(cogRaw) ? normalizeDeg360(cogRaw) : 0;
  const safeHdg = Number.isFinite(hdgRaw) ? normalizeDeg360(hdgRaw) : safeCog;
  const safeSog = Number.isFinite(sogRaw) && sogRaw > 0 ? sogRaw : 0;
  const dtHr = Math.max(0, finiteOr(simTick, 0)) / 3600;
  let nextLat = lat;
  let nextLon = lon;
  if (dtHr > 0 && safeSog > 0) {
    const cogRad = safeCog * DEG_TO_RAD;
    const distNm = safeSog * dtHr;
    nextLat = clamp(lat + (distNm * Math.cos(cogRad)) / 60, -85, 85);
    const meanCos = Math.max(0.1, Math.cos(((lat + nextLat) * 0.5) * DEG_TO_RAD));
    nextLon = wrapLon180(lon + (distNm * Math.sin(cogRad)) / (60 * meanCos));
  }
  return {
    mmsi: String(mmsi),
    name: String(name || mmsi),
    lat: nextLat,
    lon: nextLon,
    sogKn: safeSog,
    cogDeg: safeCog,
    hdgDeg: safeHdg,
    rcsSqm: Number.isFinite(rcsRaw) ? rcsRaw : 120,
    radarVisible: radarVisRaw !== false,
    lengthM: Number.isFinite(lengthRaw) ? lengthRaw : 80,
    beamM: Number.isFinite(beamRaw) ? beamRaw : 14,
  };
}

function buildSafeStateForRadarSignal(state, proj) {
  const rawDsp = ownObj(state, "dsp") || {};
  const rawFix = ownObj(state, "fixtures") || {};
  const rawPm = ownObj(state, "pm31") || {};
  const rawInst = ownObj(state, "instructorOverrides") || {};
  const blindSectors = sanitizeStateBlindSectors(state);

  const safePmActive = ownProp(rawPm, "active") === true;
  const safePmDegraded = Boolean(
    ownProp(rawFix, "pmDegraded") === true ||
    ownProp(rawPm, "degraded") === true
  );

  return {
    powerState: ownStr(state, "powerState", "transmit") || "transmit",
    rangeNm: proj.rangeNm,
    rangeUnit: ownStr(state, "rangeUnit", "NM") || "NM",
    antennaType: ownStr(state, "antennaType", "XN20AF") || "XN20AF",
    pulseLength: ownStr(state, "pulseLength", "M2") || "M2",
    blindSectors,
    blindSector1On: ownProp(state, "blindSector1On") !== false,
    blindSector2On: ownProp(state, "blindSector2On") !== false,
    simTick: finiteOr(ownProp(state, "simTick"), 0),
    effectiveModes: {
      presentationMode: proj.presentationMode,
    },
    dsp: {
      gain: finiteOr(ownProp(rawDsp, "gain"), 55),
      acSea: finiteOr(ownProp(rawDsp, "acSea"), 0),
      seaAutoMode: ownStr(rawDsp, "seaAutoMode", "MAN") || "MAN",
      acRain: finiteOr(ownProp(rawDsp, "acRain"), 0),
      rainAutoMode: ownStr(rawDsp, "rainAutoMode", "MAN") || "MAN",
      tune: finiteOr(ownProp(rawDsp, "tune"), 50),
      tuneMode: ownStr(rawDsp, "tuneMode", "AUTO") || "AUTO",
      picturePreset: ownStr(rawDsp, "picturePreset", "PICTURE 1") || "PICTURE 1",
      ir: (typeof ownProp(rawDsp, "ir") === "string" || typeof ownProp(rawDsp, "ir") === "number" || typeof ownProp(rawDsp, "ir") === "boolean") ? ownProp(rawDsp, "ir") : "OFF",
      es: (typeof ownProp(rawDsp, "es") === "string" || typeof ownProp(rawDsp, "es") === "number" || typeof ownProp(rawDsp, "es") === "boolean") ? ownProp(rawDsp, "es") : "OFF",
      eav: (typeof ownProp(rawDsp, "eav") === "string" || typeof ownProp(rawDsp, "eav") === "number" || typeof ownProp(rawDsp, "eav") === "boolean") ? ownProp(rawDsp, "eav") : "OFF",
      noiseRej: (typeof ownProp(rawDsp, "noiseRej") === "string" || typeof ownProp(rawDsp, "noiseRej") === "number" || typeof ownProp(rawDsp, "noiseRej") === "boolean") ? ownProp(rawDsp, "noiseRej") : "OFF",
      secondEchoRej: (typeof ownProp(rawDsp, "secondEchoRej") === "string" || typeof ownProp(rawDsp, "secondEchoRej") === "number" || typeof ownProp(rawDsp, "secondEchoRej") === "boolean") ? ownProp(rawDsp, "secondEchoRej") : "OFF",
      wiper: (typeof ownProp(rawDsp, "wiper") === "string" || typeof ownProp(rawDsp, "wiper") === "number" || typeof ownProp(rawDsp, "wiper") === "boolean") ? ownProp(rawDsp, "wiper") : "OFF",
      sartMode: ownProp(rawDsp, "sartMode") === true,
    },
    pm31: {
      active: safePmActive,
      degraded: safePmDegraded,
    },
    fixtures: {
      ...rawFix,
      pmDegraded: safePmDegraded,
      sartBeaconActive: ownProp(rawFix, "sartBeaconActive") === true,
      triggerFault: ownProp(rawFix, "triggerFault") === true,
      videoFault: ownProp(rawFix, "videoFault") === true,
      azimuthFault: ownProp(rawFix, "azimuthFault") === true,
      headlineFault: ownProp(rawFix, "headlineFault") === true,
    },
    instructorOverrides: {
      seaState: finiteOr(ownProp(rawInst, "seaState"), -1),
      rainRate: finiteOr(ownProp(rawInst, "rainRate"), -1),
      interference: finiteOr(ownProp(rawInst, "interference"), -1),
      helmDeg: finiteOr(ownProp(rawInst, "helmDeg"), -1),
      speedKn: finiteOr(ownProp(rawInst, "speedKn"), -1),
    },
  };
}

function buildEffectiveWorldForEcho(state, worldState, proj, stressScenario = null, curSimTick = 0) {
  const inst = ownObj(state, "instructorOverrides") || {};
  const helmOvr = ownProp(inst, "helmDeg");
  const speedOvr = ownProp(inst, "speedKn");
  const hasHelmOvr = typeof helmOvr === "number" && Number.isFinite(helmOvr) && helmOvr >= 0;
  const hasSpeedOvr = typeof speedOvr === "number" && Number.isFinite(speedOvr) && speedOvr >= 0;

  let baseWorld;
  if (worldState && typeof worldState === "object") {
    if (!hasHelmOvr && !hasSpeedOvr) {
      baseWorld = worldState;
    } else {
      const baseOwn = ownObj(worldState, "ownship") || {};
      const nextOwn = { ...baseOwn };
      if (hasHelmOvr) {
        const h = normalizeDeg360(helmOvr);
        nextOwn.hdgDeg = h;
        nextOwn.cogDeg = h;
      }
      if (hasSpeedOvr) {
        const sp = clamp(speedOvr, 0, 99.9);
        nextOwn.sogKn = sp;
        nextOwn.stwKn = sp;
      }
      baseWorld = { ...worldState, ownship: nextOwn };
    }
  } else {
    const snap = ownObj(state, "ownshipSnapshot") || {};
    const baseSpd = hasSpeedOvr ? clamp(speedOvr, 0, 99.9) : finiteOr(ownProp(snap, "sogKn"), 0);
    const baseCog = hasHelmOvr
      ? normalizeDeg360(helmOvr)
      : finiteOr(ownProp(snap, "cogDeg"), proj.physHdgDeg);
    baseWorld = {
      simTick: finiteOr(ownProp(state, "simTick"), 0),
      ownship: {
        lat: Number.isFinite(ownProp(snap, "lat")) ? ownProp(snap, "lat") : 10.35,
        lon: Number.isFinite(ownProp(snap, "lon")) ? ownProp(snap, "lon") : 107.0,
        hdgDeg: proj.physHdgDeg,
        cogDeg: baseCog,
        sogKn: baseSpd,
        stwKn: baseSpd,
      },
      targets: [],
    };
  }

  // Ephemerally append missing stress105Targets without mutating worldState or scenario (BUG-UI-02)
  const stressTraffic = stressScenario ? ownProp(stressScenario, "traffic") : null;
  if (Array.isArray(stressTraffic) && stressTraffic.length > 0) {
    const existing = Array.isArray(ownProp(baseWorld, "targets")) ? ownProp(baseWorld, "targets") : [];
    const seen = Object.create(null);
    for (let i = 0; i < existing.length; i++) {
      const m = existing[i] && typeof existing[i] === "object" ? ownProp(existing[i], "mmsi") : undefined;
      if (m !== undefined && m !== null) seen[String(m)] = true;
    }
    const extra = [];
    for (let i = 0; i < stressTraffic.length; i++) {
      const tr = stressTraffic[i];
      if (!tr || typeof tr !== "object") continue;
      const m = ownProp(tr, "mmsi");
      if (m === undefined || m === null) continue;
      const mKey = String(m);
      if (seen[mKey]) continue;
      seen[mKey] = true;
      extra.push(propagateStressTargetLinear(tr, curSimTick));
    }
    if (extra.length > 0) {
      return { ...baseWorld, targets: [...existing, ...extra] };
    }
  }
  return baseWorld;
}

function buildEchoCacheKey(state, worldState, scenario, proj, bearingBins, rangeBins) {
  const dsp = ownObj(state, "dsp") || {};
  const fix = ownObj(state, "fixtures") || {};
  const pm = ownObj(state, "pm31") || {};
  const inst = ownObj(state, "instructorOverrides") || {};
  const wOwn = worldState ? ownObj(worldState, "ownship") : null;
  const own = wOwn || ownObj(state, "ownshipSnapshot");
  const ownLat = own ? ownProp(own, "lat") : undefined;
  const ownLon = own ? ownProp(own, "lon") : undefined;
  const ownHdg = own ? ownProp(own, "hdgDeg") : undefined;
  const latStr = Number.isFinite(ownLat) ? ownLat.toFixed(5) : "n";
  const lonStr = Number.isFinite(ownLon) ? ownLon.toFixed(5) : "n";
  const hdgStr = Number.isFinite(ownHdg) ? ownHdg.toFixed(2) : "n";
  const wTargets = worldState ? ownProp(worldState, "targets") : null;
  const tgtCount = Array.isArray(wTargets) ? wTargets.length : 0;
  const wTick = worldState ? ownProp(worldState, "simTick") : undefined;
  const sTick = ownProp(state, "simTick");
  const scenId = scenario ? ownStr(scenario, "id", "") : "";
  const scenSeed = scenario ? ownProp(scenario, "seed") : undefined;
  const customBlindKey = serializeBlindSectorsKey(sanitizeStateBlindSectors(state));

  return [
    safePrimitiveText(scenId, ""),
    Number.isFinite(scenSeed) ? scenSeed : "ns",
    Number.isFinite(wTick) ? wTick : "nw",
    Number.isFinite(sTick) ? sTick : "ns",
    latStr,
    lonStr,
    hdgStr,
    tgtCount,
    safePrimitiveText(ownProp(state, "powerState"), ""),
    proj.rangeNm,
    safePrimitiveText(ownProp(state, "pulseLength"), ""),
    safePrimitiveText(ownProp(state, "antennaType"), ""),
    safePrimitiveText(ownProp(state, "antennaRpm"), ""),
    ownProp(state, "blindSector1On") !== false ? 1 : 0,
    ownProp(state, "blindSector2On") !== false ? 1 : 0,
    customBlindKey,
    safePrimitiveText(ownProp(dsp, "gain"), ""),
    safePrimitiveText(ownProp(dsp, "acSea"), ""),
    safePrimitiveText(ownProp(dsp, "seaAutoMode"), ""),
    safePrimitiveText(ownProp(dsp, "acRain"), ""),
    safePrimitiveText(ownProp(dsp, "rainAutoMode"), ""),
    safePrimitiveText(ownProp(dsp, "tune"), ""),
    safePrimitiveText(ownProp(dsp, "tuneMode"), ""),
    safePrimitiveText(ownProp(dsp, "picturePreset"), ""),
    safePrimitiveText(ownProp(dsp, "ir"), ""),
    safePrimitiveText(ownProp(dsp, "es"), ""),
    safePrimitiveText(ownProp(dsp, "eav"), ""),
    safePrimitiveText(ownProp(dsp, "noiseRej"), ""),
    safePrimitiveText(ownProp(dsp, "secondEchoRej"), ""),
    safePrimitiveText(ownProp(dsp, "wiper"), ""),
    ownProp(dsp, "sartMode") === true ? 1 : 0,
    ownProp(pm, "active") === true ? 1 : 0,
    (ownProp(fix, "pmDegraded") === true || ownProp(pm, "degraded") === true) ? 1 : 0,
    ownProp(fix, "sartBeaconActive") === true ? 1 : 0,
    ownProp(fix, "triggerFault") === true ? 1 : 0,
    ownProp(fix, "videoFault") === true ? 1 : 0,
    ownProp(fix, "azimuthFault") === true ? 1 : 0,
    ownProp(fix, "headlineFault") === true ? 1 : 0,
    ownProp(fix, "stress105Targets") === true ? 1 : 0,
    safePrimitiveText(ownProp(inst, "seaState"), ""),
    safePrimitiveText(ownProp(inst, "rainRate"), ""),
    safePrimitiveText(ownProp(inst, "interference"), ""),
    safePrimitiveText(ownProp(inst, "helmDeg"), ""),
    safePrimitiveText(ownProp(inst, "speedKn"), ""),
    bearingBins,
    rangeBins,
  ].join("|");
}

function buildEffectiveOwnshipForTrails(state, worldState, proj) {
  const wOwn = worldState ? ownObj(worldState, "ownship") : null;
  const snap = ownObj(state, "ownshipSnapshot") || {};
  const inst = ownObj(state, "instructorOverrides") || {};
  const helmOvr = ownProp(inst, "helmDeg");
  const speedOvr = ownProp(inst, "speedKn");
  const hasHelmOvr = typeof helmOvr === "number" && Number.isFinite(helmOvr) && helmOvr >= 0;
  const hasSpeedOvr = typeof speedOvr === "number" && Number.isFinite(speedOvr) && speedOvr >= 0;
  const wLat = wOwn ? ownProp(wOwn, "lat") : undefined;
  const wLon = wOwn ? ownProp(wOwn, "lon") : undefined;
  const wSog = wOwn ? ownProp(wOwn, "sogKn") : undefined;
  const wCog = wOwn ? ownProp(wOwn, "cogDeg") : undefined;

  return {
    lat: Number.isFinite(wLat) ? wLat : ownProp(snap, "lat"),
    lon: Number.isFinite(wLon) ? wLon : ownProp(snap, "lon"),
    sogKn: hasSpeedOvr ? clamp(speedOvr, 0, 99.9) : (Number.isFinite(wSog) ? wSog : finiteOr(ownProp(snap, "sogKn"), 0)),
    cogDeg: hasHelmOvr ? normalizeDeg360(helmOvr) : (Number.isFinite(wCog) ? wCog : finiteOr(ownProp(snap, "cogDeg"), 0)),
    hdgDeg: proj.physHdgDeg,
  };
}

export function createFar2127PpiRenderer(canvas, options = {}) {
  if (!canvas || typeof canvas.getContext !== "function") {
    throw new TypeError("createFar2127PpiRenderer requires a canvas with getContext()");
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new TypeError("createFar2127PpiRenderer failed to acquire 2D rendering context");
  }

  const safeOpts = options && typeof options === "object" ? options : {};
  const bearingBins = clamp(
    Math.round(finiteOr(ownProp(safeOpts, "bearingBins"), FAR2127_DEFAULT_BEARING_BINS)),
    16,
    720
  );
  const rangeBins = clamp(
    Math.round(finiteOr(ownProp(safeOpts, "rangeBins"), FAR2127_DEFAULT_RANGE_BINS)),
    16,
    1024
  );
  const forceSpokeFallback = ownProp(safeOpts, "forceSpokeFallback") === true;
  const rawFactory = ownProp(safeOpts, "createOffscreenCanvas");
  const customOffscreenFactory = typeof rawFactory === "function" ? rawFactory : null;
  const rawOptNoiseFloor = ownProp(safeOpts, "noiseFloor");
  const explicitNoiseFloor =
    typeof rawOptNoiseFloor === "number" && Number.isFinite(rawOptNoiseFloor) && rawOptNoiseFloor >= 0
      ? clamp(Math.floor(rawOptNoiseFloor), 0, 64)
      : null;

  // Lazy offscreen 860x860 PPI disk buffer
  let ppiBufCanvas = null;
  let ppiBufCtx = null;
  let ppiImgData = null;
  let offscreenInitialized = false;
  let canUseImageData = false;

  // Reusable LUT, polar bin shade table & caches
  const sharedLut = new Int32Array(PPI_DIAMETER * PPI_DIAMETER);
  let sharedBinColors = new Uint32Array(bearingBins * rangeBins);
  let lastLutKey = "";
  let cachedLutObj = null;

  let lastEchoKey = "";
  let lastWorldRef = null;
  let lastScenarioRef = null;
  let cachedStressBaseRef = null;
  let cachedStressScenario = null;
  let cachedEchoResult = null;
  let echoVersion = 0;

  let trailBuffer = null;
  let trailDownsampleBuf = null;
  let trailUpsampleBuf = null;
  let lastUpsampledTrailVersion = -1;
  let lastUpsampledBearingBins = 0;
  let lastUpsampledRangeBins = 0;
  let trailVersion = 0;
  let lastTrailSimTick = null;
  let lastTrailRangeNm = null;
  let lastTrailScenarioId = null;
  let lastTrailScenarioSeed = null;
  let lastTrailWorldRef = null;
  let lastTrailExtEchoRef = null;
  let lastTrailBearingBins = null;
  let lastTrailRangeBins = null;
  let lastEraseEpoch = null;
  let lastTrailMode = null;
  let lastTrailTime = null;
  let lastTrailNarrow = null;
  let lastOsTrail = null;
  let lastTrailOwnship = null;

  let lastRasterKey = "";
  let wasPoweredOn = false;

  const metrics = {
    framesRendered: 0,
    echoEvaluations: 0,
    trailSteps: 0,
    lutRebuilds: 0,
    rasterPasses: 0,
    rasterMode: "imagedata",
    lastEchoComputeMs: 0,
  };

  function ensureOffscreenBuffer() {
    if (offscreenInitialized) return;
    offscreenInitialized = true;
    if (forceSpokeFallback) {
      canUseImageData = false;
      metrics.rasterMode = "spokes";
      return;
    }
    ppiBufCanvas = createOffscreenCanvasSafe(PPI_DIAMETER, PPI_DIAMETER, customOffscreenFactory);
    if (ppiBufCanvas && typeof ppiBufCanvas.getContext === "function") {
      try {
        ppiBufCtx = ppiBufCanvas.getContext("2d");
      } catch {
        ppiBufCtx = null;
      }
    }
    if (
      ppiBufCtx &&
      typeof ppiBufCtx.createImageData === "function" &&
      typeof ppiBufCtx.putImageData === "function" &&
      typeof ctx.drawImage === "function"
    ) {
      try {
        ppiImgData = ppiBufCtx.createImageData(PPI_DIAMETER, PPI_DIAMETER);
        if (ppiImgData && ppiImgData.data instanceof Uint8ClampedArray) {
          canUseImageData = true;
          metrics.rasterMode = "imagedata";
          return;
        }
      } catch {
        ppiImgData = null;
      }
    }
    canUseImageData = false;
    metrics.rasterMode = "spokes";
  }

  function clearTrailTracking() {
    if (trailBuffer !== null) {
      trailBuffer = null;
      trailVersion += 1;
    }
    lastUpsampledTrailVersion = -1;
    lastUpsampledBearingBins = 0;
    lastUpsampledRangeBins = 0;
    lastTrailSimTick = null;
    lastTrailRangeNm = null;
    lastTrailScenarioId = null;
    lastTrailScenarioSeed = null;
    lastTrailWorldRef = null;
    lastTrailExtEchoRef = null;
    lastTrailBearingBins = null;
    lastTrailRangeBins = null;
    lastEraseEpoch = null;
    lastTrailMode = null;
    lastTrailTime = null;
    lastTrailNarrow = null;
    lastOsTrail = null;
    lastTrailOwnship = null;
  }

  function resetBuffers() {
    lastLutKey = "";
    cachedLutObj = null;
    lastEchoKey = "";
    lastWorldRef = null;
    lastScenarioRef = null;
    cachedStressBaseRef = null;
    cachedStressScenario = null;
    cachedEchoResult = null;
    echoVersion += 1;

    clearTrailTracking();
    trailVersion += 1;

    lastRasterKey = "";
    if (ppiBufCtx && typeof ppiBufCtx.clearRect === "function") {
      ppiBufCtx.clearRect(0, 0, PPI_DIAMETER, PPI_DIAMETER);
    }
  }

  function render(frame) {
    if (!frame || typeof frame !== "object") {
      return;
    }
    const state = ownObj(frame, "state");
    if (!state) {
      return;
    }
    const bridgeObj = ownObj(frame, "bridge");
    const worldState = ownObj(frame, "worldState") || (bridgeObj ? ownObj(bridgeObj, "maritimeWorld") : null) || null;
    const scenario = ownObj(frame, "scenario") || null;
    const rawLang = ownProp(frame, "lcdLang") ?? ownProp(frame, "language") ?? ownProp(state, "language") ?? "en";
    const lang = resolveFar2127Lang(rawLang);
    const paletteId = ownStr(state, "paletteId", "DAY-GRY") || "DAY-GRY";
    const echoColor = ownStr(state, "echoColor", "YELLOW") || "YELLOW";
    const palette = resolvePalette(paletteId);
    const proj = resolveFar2127ScreenProjection(state, worldState);

    metrics.framesRendered += 1;

    const powerState = ownProp(state, "powerState");

    // 1) Power OFF
    if (powerState === "off") {
      if (wasPoweredOn) {
        resetBuffers();
        wasPoweredOn = false;
      }
      ctx.save();
      safeSetLineDash(ctx, []);
      ctx.fillStyle = "#040609";
      ctx.fillRect(0, 0, SXGA_WIDTH, SXGA_HEIGHT);
      ctx.fillStyle = "#1e2630";
      ctx.font = `bold 16px ${FONT_MONO}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(localizeFar2127PowerMode("off", lang), SXGA_WIDTH * 0.5, SXGA_HEIGHT * 0.5);
      ctx.restore();
      return;
    }
    wasPoweredOn = true;

    // 2) Full-screen LCD Color Pattern Diagnostic Test (overrides display cleanly)
    const stMode = readSelfTestMode(state);
    if (stMode === "lcd-test") {
      const stObj = ownObj(state, "selfTest");
      drawLcdTestPattern(ctx, stObj ? ownProp(stObj, "lcdPatternIndex") : 0);
      return;
    }

    // 3) Deterministic blink timing derived strictly from simulation frame inputs
    const curSimTick = finiteOr(ownProp(state, "simTick"), 0);
    const rawNowMs = ownProp(frame, "nowMs");
    const rawFlashPhase = ownProp(frame, "flashPhase");
    const detTimeMs = Number.isFinite(rawNowMs)
      ? rawNowMs
      : (curSimTick * 1000 + finiteOr(ownProp(state, "uiTickMs"), 0));
    const blinkOn = typeof rawFlashPhase === "boolean"
      ? rawFlashPhase
      : (Number.isFinite(rawFlashPhase)
        ? (Math.floor(Math.max(0, rawFlashPhase)) % 2) === 0
        : (Math.floor(Math.max(0, detTimeMs) / 500) % 2) === 0);

    // 4) Resolve hovered box ID via explicit override or state.cursor.hoverBoxId / hitTest
    let hoveredBoxId = null;
    const frameHovered = ownProp(frame, "hoveredBoxId");
    const frameActive = ownProp(frame, "activeBoxId");
    const cursorObj = ownObj(state, "cursor");
    const cursorHover = cursorObj ? ownProp(cursorObj, "hoverBoxId") : undefined;
    if (typeof frameHovered === "string" && Object.hasOwn(FAR2127_SCREEN_BOX_MAP, frameHovered)) {
      hoveredBoxId = frameHovered;
    } else if (typeof frameActive === "string" && Object.hasOwn(FAR2127_SCREEN_BOX_MAP, frameActive)) {
      hoveredBoxId = frameActive;
    } else if (typeof cursorHover === "string" && Object.hasOwn(FAR2127_SCREEN_BOX_MAP, cursorHover)) {
      hoveredBoxId = cursorHover;
    } else if (cursorObj) {
      const cxPx = ownProp(cursorObj, "xPx");
      const cyPx = ownProp(cursorObj, "yPx");
      if (Number.isFinite(cxPx) && Number.isFinite(cyPx)) {
        const hit = hitTestFar2127Screen(cxPx, cyPx);
        hoveredBoxId = hit.boxId;
      }
    }

    // 5) Fill SXGA canvas background cleanly (keeps (4,4) pure palette.background!)
    ctx.save();
    safeSetLineDash(ctx, []);
    ctx.fillStyle = palette.background;
    ctx.fillRect(0, 0, SXGA_WIDTH, SXGA_HEIGHT);
    ctx.restore();

    const isTx = powerState === "transmit";
    const aaObj = ownObj(state, "arpaAis");
    const waObj = aaObj ? ownObj(aaObj, "watchAlarm") : null;
    const watchFrozen = Boolean(
      waObj && (ownProp(waObj, "displayFrozen") === true || ownProp(waObj, "color") === "red")
    );
    const fixObj = ownObj(state, "fixtures");
    const azimuthFault = Boolean(fixObj && ownProp(fixObj, "azimuthFault") === true);

    // Determine sweep angle (strictly frozen when watchFrozen or paused caller passes constant angle)
    const frameVisAz = ownProp(frame, "visualAzimuthDeg");
    const frameSweepAz = ownProp(frame, "sweepAngleDeg");
    const stateSweepAz = finiteOr(ownProp(state, "sweepAzimuthDeg"), 0);
    const rawSweepInput = Number.isFinite(frameVisAz)
      ? frameVisAz
      : (Number.isFinite(frameSweepAz) ? frameSweepAz : stateSweepAz);
    const effectiveSweepInput = watchFrozen ? stateSweepAz : rawSweepInput;
    const sweepScreenDeg = azimuthFault
      ? proj.hlScreenDeg
      : normalizeDeg360(effectiveSweepInput - proj.screenUpTrueDeg);
    const sweepTrueDeg = azimuthFault
      ? proj.physHdgDeg
      : normalizeDeg360(effectiveSweepInput);

    // 6) Echo Grid Evaluation & Dual-Buffer Trail Stepping (strictly paused-deterministic!)
    let activeEchoResult = null;
    let activeTrailGrid = null;
    const sigSumObj = ownObj(state, "lastSignalSummary");
    let tunePeakRatio = sigSumObj ? finiteOr(ownProp(sigSumObj, "tunePeakRatio"), 0.98) : 0.98;
    let effBearingBins = bearingBins;
    let effRangeBins = rangeBins;

    const frameEchoResult = ownObj(frame, "echoResult");
    const hasExternalEcho = Boolean(frameEchoResult && ownProp(frameEchoResult, "grid") instanceof Uint8Array);
    const frameTrailGrid = ownProp(frame, "trailGrid");
    const hasExtTrailGrid = frameTrailGrid instanceof Uint8Array;

    if (isTx) {
      if (hasExternalEcho) {
        activeEchoResult = frameEchoResult;
        if (activeEchoResult !== cachedEchoResult) {
          cachedEchoResult = activeEchoResult;
          lastEchoKey = "__external__";
          lastWorldRef = null;
          lastScenarioRef = null;
          echoVersion += 1;
        }
      } else {
        const echoKey = buildEchoCacheKey(state, worldState, scenario, proj, bearingBins, rangeBins);
        const refChanged = (worldState !== lastWorldRef) || (scenario !== lastScenarioRef);
        if (refChanged || echoKey !== lastEchoKey || !cachedEchoResult) {
          const safeSignalState = buildSafeStateForRadarSignal(state, proj);
          const radarState = buildFar2127RadarSignalState(safeSignalState);
          let effScenario = scenario;
          let stressScenario = null;
          if (scenario && ownProp(fixObj, "stress105Targets") === true) {
            if (cachedStressBaseRef === scenario && cachedStressScenario) {
              stressScenario = cachedStressScenario;
            } else {
              try {
                stressScenario = applyFar2127StressFixture(scenario, "stress105Targets");
                cachedStressBaseRef = scenario;
                cachedStressScenario = stressScenario;
              } catch {
                stressScenario = null;
              }
            }
            if (stressScenario) effScenario = stressScenario;
          }
          const effWorld = buildEffectiveWorldForEcho(state, worldState, proj, stressScenario, curSimTick);
          const scenSeed = effScenario ? ownProp(effScenario, "seed") : undefined;
          cachedEchoResult = evaluateFar2127PolarEchoGrid({
            worldState: effWorld,
            scenario: effScenario,
            radarState,
            seed: Number.isInteger(scenSeed) ? scenSeed : 2127,
            simTick: curSimTick,
            bearingBins,
            rangeBins,
          });
          lastEchoKey = echoKey;
          lastWorldRef = worldState;
          lastScenarioRef = scenario;
          echoVersion += 1;
          metrics.echoEvaluations += 1;
          metrics.lastEchoComputeMs = finiteOr(ownProp(cachedEchoResult, "computeMs"), 0);
        }
        activeEchoResult = cachedEchoResult;
      }

      if (activeEchoResult) {
        effBearingBins = clamp(
          Math.round(finiteOr(ownProp(activeEchoResult, "bearingBins"), bearingBins)),
          16,
          720
        );
        effRangeBins = clamp(
          Math.round(finiteOr(ownProp(activeEchoResult, "rangeBins"), rangeBins)),
          16,
          1024
        );
        const rawTunePeak = ownProp(activeEchoResult, "tunePeakRatio");
        if (Number.isFinite(rawTunePeak)) {
          tunePeakRatio = rawTunePeak;
        }
      }

      if (hasExtTrailGrid) {
        activeTrailGrid = frameTrailGrid;
      } else {
        const tr = ownObj(state, "trails") || {};
        const trailMode = ownStr(tr, "effectiveMode", "") || ownStr(tr, "mode", "REL") || "REL";
        const trailTime = ownStr(tr, "time", "OFF") || "OFF";
        const narrow = ownStr(tr, "narrow", "OFF") || "OFF";
        const osTrail = ownStr(tr, "osTrail", "OFF") || "OFF";
        const eraseEpoch = finiteOr(ownProp(tr, "eraseEpoch"), 0);
        const curScenId = scenario ? (ownStr(scenario, "id", "") || null) : null;
        const rawScenSeed = scenario ? ownProp(scenario, "seed") : undefined;
        const curScenSeed = scenario ? (Number.isInteger(rawScenSeed) ? rawScenSeed : 2127) : null;
        const curWorldRef = worldState || null;
        const curExtEchoRef = hasExternalEcho ? ownProp(frameEchoResult, "grid") : null;

        if (trailTime === "OFF") {
          clearTrailTracking();
          lastEraseEpoch = eraseEpoch;
          lastTrailMode = trailMode;
          lastTrailTime = trailTime;
          lastTrailNarrow = narrow;
          lastOsTrail = osTrail;
        } else {
          const trailRangeBins = Math.min(effRangeBins, 512);
          const totalTrailStateBins = effBearingBins * trailRangeBins;
          const sameTickRefSwap =
            lastTrailSimTick !== null &&
            curSimTick === lastTrailSimTick &&
            (curWorldRef !== lastTrailWorldRef || curExtEchoRef !== lastTrailExtEchoRef);
          const trailDimChanged =
            lastTrailBearingBins !== null &&
            (lastTrailBearingBins !== effBearingBins || lastTrailRangeBins !== trailRangeBins);
          const sessionReset =
            (lastTrailSimTick !== null && curSimTick < lastTrailSimTick) ||
            (lastTrailSimTick !== null && curScenId !== lastTrailScenarioId) ||
            (lastTrailSimTick !== null && curScenSeed !== lastTrailScenarioSeed) ||
            sameTickRefSwap ||
            trailDimChanged ||
            (trailBuffer !== null && trailBuffer.length !== totalTrailStateBins);
          const eraseTriggered = lastEraseEpoch !== null && eraseEpoch !== lastEraseEpoch;
          const rangeChanged = lastTrailRangeNm !== null && Math.abs(lastTrailRangeNm - proj.rangeNm) > 1e-9;
          const tickAdvanced = lastTrailSimTick !== null ? curSimTick !== lastTrailSimTick : true;
          const modeChanged =
            lastTrailMode !== trailMode ||
            lastTrailTime !== trailTime ||
            lastTrailNarrow !== narrow ||
            lastOsTrail !== osTrail;

          if (trailBuffer === null || sessionReset || tickAdvanced || rangeChanged || eraseTriggered || modeChanged) {
            const ownNow = buildEffectiveOwnshipForTrails(state, worldState, proj);
            const resetPrev = eraseTriggered || sessionReset;
            const dtSec =
              !resetPrev && lastTrailSimTick !== null && curSimTick > lastTrailSimTick
                ? (curSimTick - lastTrailSimTick)
                : 0;
            const rawGrid = activeEchoResult ? ownProp(activeEchoResult, "grid") : null;
            let gridForTrailStep = rawGrid;
            if (effRangeBins > trailRangeBins) {
              if (rawGrid instanceof Uint8Array && rawGrid.length >= effBearingBins * effRangeBins) {
                if (!trailDownsampleBuf || trailDownsampleBuf.length !== totalTrailStateBins) {
                  trailDownsampleBuf = new Uint8Array(totalTrailStateBins);
                } else {
                  trailDownsampleBuf.fill(0);
                }
                for (let az = 0; az < effBearingBins; az++) {
                  const srcRow = az * effRangeBins;
                  const dstRow = az * trailRangeBins;
                  for (let b = 0; b < effRangeBins; b++) {
                    const tb = ((b * trailRangeBins) / effRangeBins) | 0;
                    const v = rawGrid[srcRow + b];
                    if (v > trailDownsampleBuf[dstRow + tb]) {
                      trailDownsampleBuf[dstRow + tb] = v;
                    }
                  }
                }
                gridForTrailStep = trailDownsampleBuf;
              } else {
                gridForTrailStep = null;
              }
            }
            trailBuffer = stepFar2127Trails({
              prevTrail: resetPrev ? null : trailBuffer,
              currentGrid: gridForTrailStep,
              bearingBins: effBearingBins,
              rangeBins: trailRangeBins,
              trailMode,
              trailTime,
              narrow,
              osTrail,
              dtSec,
              simTick: curSimTick,
              rangeNm: proj.rangeNm,
              prevRangeNm: resetPrev ? null : lastTrailRangeNm,
              ownship: ownNow,
              prevOwnship: resetPrev ? null : lastTrailOwnship,
              erase: eraseTriggered,
              threshold: 42,
            });
            trailVersion += 1;
            metrics.trailSteps += 1;
            lastTrailSimTick = curSimTick;
            lastTrailRangeNm = proj.rangeNm;
            lastTrailScenarioId = curScenId;
            lastTrailScenarioSeed = curScenSeed;
            lastTrailWorldRef = curWorldRef;
            lastTrailExtEchoRef = curExtEchoRef;
            lastTrailBearingBins = effBearingBins;
            lastTrailRangeBins = trailRangeBins;
            lastEraseEpoch = eraseEpoch;
            lastTrailMode = trailMode;
            lastTrailTime = trailTime;
            lastTrailNarrow = narrow;
            lastOsTrail = osTrail;
            lastTrailOwnship = ownNow;
          }

          if (effRangeBins === trailRangeBins) {
            activeTrailGrid = trailBuffer;
          } else if (trailBuffer instanceof Uint8Array && trailBuffer.length >= totalTrailStateBins) {
            const fullLen = effBearingBins * effRangeBins;
            if (
              lastUpsampledTrailVersion !== trailVersion ||
              lastUpsampledBearingBins !== effBearingBins ||
              lastUpsampledRangeBins !== effRangeBins
            ) {
              if (!trailUpsampleBuf || trailUpsampleBuf.length !== fullLen) {
                trailUpsampleBuf = new Uint8Array(fullLen);
              }
              for (let az = 0; az < effBearingBins; az++) {
                const srcRow = az * trailRangeBins;
                const dstRow = az * effRangeBins;
                for (let b = 0; b < effRangeBins; b++) {
                  const tb = ((b * trailRangeBins) / effRangeBins) | 0;
                  trailUpsampleBuf[dstRow + b] = trailBuffer[srcRow + tb];
                }
              }
              lastUpsampledTrailVersion = trailVersion;
              lastUpsampledBearingBins = effBearingBins;
              lastUpsampledRangeBins = effRangeBins;
            }
            activeTrailGrid = trailUpsampleBuf;
          } else {
            activeTrailGrid = null;
          }
        }
      }
    } else if (
      trailBuffer !== null ||
      lastTrailOwnship !== null ||
      lastTrailSimTick !== null ||
      lastTrailRangeNm !== null ||
      lastTrailScenarioId !== null ||
      lastTrailScenarioSeed !== null ||
      lastTrailWorldRef !== null ||
      lastTrailExtEchoRef !== null ||
      lastTrailBearingBins !== null ||
      lastTrailRangeBins !== null
    ) {
      clearTrailTracking();
    }

    // 7) PPI Disk Raster Layer (Dual-Buffer ImageData OR Vector-Spoke Fallback)
    ensureOffscreenBuffer();
    const activeEchoGrid = activeEchoResult ? ownProp(activeEchoResult, "grid") : null;
    if (isTx && activeEchoGrid instanceof Uint8Array) {
      // Determine effective noiseFloor & trailOverrideFloor cleanly
      let effNoiseFloor;
      if (explicitNoiseFloor !== null) {
        effNoiseFloor = explicitNoiseFloor;
      } else if (hasExternalEcho) {
        effNoiseFloor = 0;
      } else {
        const instObj = ownObj(state, "instructorOverrides");
        const weatherObj = scenario ? ownObj(scenario, "weather") : null;
        const instRain = instObj ? ownProp(instObj, "rainRate") : undefined;
        const effRainRate = clamp(
          typeof instRain === "number" && Number.isFinite(instRain) && instRain >= 0
            ? instRain
            : finiteOr(weatherObj ? ownProp(weatherObj, "rainRate") : 0, 0),
          0,
          6
        );
        const pm31Obj = ownObj(state, "pm31");
        const dspObj = ownObj(state, "dsp");
        const pm31Active = Boolean(pm31Obj && ownProp(pm31Obj, "active") === true);
        const sartMode = Boolean(dspObj && ownProp(dspObj, "sartMode") === true);
        effNoiseFloor = (effRainRate > 0 && !pm31Active && !sartMode) ? 14 : 0;
      }
      const effTrailOverrideFloor = effNoiseFloor + 1;

      if (canUseImageData && ppiBufCanvas && ppiBufCtx && ppiImgData) {
        const totalBins = effBearingBins * effRangeBins;
        if (totalBins > sharedBinColors.length) {
          sharedBinColors = new Uint32Array(totalBins);
        }
        const binColorView =
          sharedBinColors.length === totalBins
            ? sharedBinColors
            : sharedBinColors.subarray(0, totalBins);

        const lutKey = [
          proj.screenUpTrueDeg.toFixed(2),
          proj.originXFrac.toFixed(4),
          proj.originYFrac.toFixed(4),
          proj.zoomActive ? 1 : 0,
          proj.zoomFactor.toFixed(2),
          proj.zoomXFrac.toFixed(4),
          proj.zoomYFrac.toFixed(4),
          effBearingBins,
          effRangeBins,
        ].join("|");

        if (lutKey !== lastLutKey || !cachedLutObj) {
          cachedLutObj = buildFar2127PolarToCartesianLut({
            radius: PPI_RADIUS,
            bearingBins: effBearingBins,
            rangeBins: effRangeBins,
            screenUpTrueDeg: proj.screenUpTrueDeg,
            originXFrac: proj.originXFrac,
            originYFrac: proj.originYFrac,
            zoomActive: proj.zoomActive,
            zoomFactor: proj.zoomFactor,
            zoomXFrac: proj.zoomXFrac,
            zoomYFrac: proj.zoomYFrac,
            outLut: sharedLut,
          });
          lastLutKey = lutKey;
          metrics.lutRebuilds += 1;
        }

        const rasterKey = [
          lutKey,
          echoVersion,
          hasExtTrailGrid ? "extTrail" : trailVersion,
          paletteId,
          echoColor,
          effNoiseFloor,
          effTrailOverrideFloor,
          Math.round(sweepTrueDeg / 3),
        ].join("|");

        if (rasterKey !== lastRasterKey || hasExtTrailGrid) {
          rasterizeFar2127PolarToRgba({
            lut: cachedLutObj,
            echoGrid: activeEchoGrid,
            trailGrid: activeTrailGrid,
            echoColor,
            palette,
            sweepTrueDeg,
            bearingBins: effBearingBins,
            rangeBins: effRangeBins,
            phosphorDecay: 0.28,
            noiseFloor: effNoiseFloor,
            trailOverrideFloor: effTrailOverrideFloor,
            outRgba: ppiImgData.data,
            outBinColors: binColorView,
          });
          ppiBufCtx.putImageData(ppiImgData, 0, 0);
          lastRasterKey = rasterKey;
          metrics.rasterPasses += 1;
        }
        ctx.drawImage(ppiBufCanvas, PPI_LEFT, PPI_TOP);
      } else {
        paintPolarSpokesFallback(ctx, {
          echoGrid: activeEchoGrid,
          trailGrid: activeTrailGrid,
          bearingBins: effBearingBins,
          rangeBins: effRangeBins,
          proj,
          palette,
          echoColor,
          sweepTrueDeg,
          noiseFloor: effNoiseFloor,
          trailOverrideFloor: effTrailOverrideFloor,
        });
        metrics.rasterPasses += 1;
      }
    } else {
      // Clean idle PPI disk fill during warmup / standby
      ctx.save();
      ctx.beginPath();
      ctx.arc(PPI_CENTER_X, PPI_CENTER_Y, PPI_RADIUS, 0, TAU);
      ctx.fillStyle = palette.ppiFill;
      ctx.fill();
      ctx.restore();
    }

    // 8) Clipped PPI Vector Overlays
    const brillObj = ownObj(state, "brill");
    const marksAlpha = clamp(finiteOr(brillObj ? ownProp(brillObj, "marksPct") : 80, 80), 20, 100) / 100;
    const wOwnMap = worldState ? ownObj(worldState, "ownship") : null;
    const ownForMap = (wOwnMap && Number.isFinite(ownProp(wOwnMap, "lat")))
      ? wOwnMap
      : ownObj(state, "ownshipSnapshot");

    ctx.save();
    ctx.beginPath();
    ctx.arc(PPI_CENTER_X, PPI_CENTER_Y, PPI_RADIUS, 0, TAU);
    ctx.clip();

    if (isTx) {
      drawSweepBeam(ctx, proj, palette, sweepScreenDeg);
    }
    drawBlindSectorGuides(ctx, state, scenario, proj, palette);
    drawRangeRings(ctx, state, proj, palette);
    drawScenarioRadarMap(ctx, state, scenario, ownForMap, proj, palette, marksAlpha);
    drawAnchorWatchCircle(ctx, state, ownForMap, proj, palette, marksAlpha);
    drawAzAndGuardZones(ctx, state, proj, palette, marksAlpha, blinkOn);
    drawParallelIndexLines(ctx, state, proj, palette, marksAlpha);
    drawHeadingAndSternLines(ctx, state, proj, palette);
    drawOwnShipMark(ctx, state, proj, palette);
    drawEblAndVrm(ctx, state, ownForMap, proj, palette, marksAlpha);
    drawUserMarks(ctx, state, ownForMap, proj, palette, marksAlpha);
    drawAisAndArpaTargets(ctx, state, proj, palette, blinkOn);
    if (isTx) {
      drawTrialManeuverOverlay(ctx, state, proj, palette, blinkOn);
    }
    drawCrosshairCursor(ctx, state, proj, palette);
    drawInPpiBadges(ctx, state, proj, palette, lang);

    ctx.restore();

    // 9) Inward Compass Rose strictly inside R = 430
    drawCompassRose(ctx, proj, palette, watchFrozen);

    // 10) All 51 Interactive SXGA Boxes + Left DSP extra status pills
    drawAllScreenBoxes(ctx, state, proj, palette, hoveredBoxId, lang, blinkOn, tunePeakRatio);
    drawLeftDspExtraBadges(ctx, state, palette, activeEchoResult);

    // 11) Modal / Operational State Overlays
    if (powerState === "warmup" || powerState === "standby") {
      drawWarmupOrStandbyCard(ctx, state, palette, lang);
    }
    const menuObj = ownObj(state, "menu");
    if (menuObj && ownProp(menuObj, "open") === true) {
      drawMainMenuOverlay(ctx, state, palette, lang);
    } else if (ownProp(state, "targetListOpen") === true) {
      drawTargetListOverlay(ctx, state, palette, lang);
    }
    drawSelfTestOverlay(ctx, state, palette, lang);
    drawWatchFreezeAndPowerHoldBanners(ctx, state, palette, lang);

    // 12) Global Screen Brilliance Dimmer (>= 20% brightness floor; preserves dist > 45 contrast at 80%)
    const screenPct = clamp(finiteOr(brillObj ? ownProp(brillObj, "screenPct") : 80, 80), 20, 100);
    const dimAlpha = Math.max(0, Math.min(0.55, (100 - screenPct) * 0.0065));
    if (dimAlpha > 0.001) {
      ctx.save();
      ctx.fillStyle = `rgba(0,0,0,${dimAlpha.toFixed(4)})`;
      ctx.fillRect(0, 0, SXGA_WIDTH, SXGA_HEIGHT);
      ctx.restore();
    }
  }

  return {
    render,
    resetBuffers,
    getMetrics() {
      return { ...metrics };
    },
    getLayoutGeometry() {
      return LAYOUT_GEOMETRY;
    },
  };
}
