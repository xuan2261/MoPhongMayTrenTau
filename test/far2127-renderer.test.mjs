import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  SXGA_WIDTH,
  SXGA_HEIGHT,
  getFar2127LayoutGeometry,
  resolveFar2127ScreenProjection,
  projectFar2127DxDyToScreen,
  projectFar2127BearingRangeToScreen,
  projectFar2127LatLonToScreen,
  buildFar2127PolarToCartesianLut,
  rasterizeFar2127PolarToRgba,
  createFar2127PpiRenderer,
} from "../web/far2127/ppi-renderer.mjs";
import {
  FAR2127_ID,
  FAR2127_SCREEN_GEOMETRY,
  FAR2127_SCREEN_BOXES,
  FAR2127_SCREEN_BOX_MAP,
  FAR2127_COLOR_PALETTES,
  FAR2127_PALETTE_IDS,
  FAR2127_ECHO_COLOR_IDS,
  FAR2127_ECHO_COLOR_LUTS,
  FAR2127_RANGES_NON_IMO,
  FAR2127_MAIN_MENU_TREE,
  hitTestFar2127Screen,
} from "../src/devices/far2127/spec.mjs";
import {
  FAR2127_SCENARIOS,
  FAR2127_COASTAL_FAIRWAY_SCENARIO,
  FAR2127_OPEN_SEA_TRIAL_SCENARIO,
  FAR2127_SAR_SART_FAULTS_SCENARIO,
} from "../src/devices/far2127/scenarios.mjs";
import {
  evaluateFar2127PolarEchoGrid,
  stepFar2127Trails,
} from "../src/devices/far2127/radar-signal.mjs";
import {
  initialFar2127State,
  buildFar2127RadarSignalState,
  probeFar2127,
} from "../src/devices/far2127/model.mjs";
import { FAR2127_ADAPTER } from "../src/devices/far2127/adapter.mjs";
import {
  createBridgeSession,
  dispatchBridgeInput,
} from "../src/core/device-runtime.mjs";
import { auditPublicRuntimeAssets } from "../tools/verify_public_runtime_assets.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ADAPTERS = [FAR2127_ADAPTER];

/* ========================================================================== *
 * 1. Deterministic Pixel-Capable Canvas 2D Framebuffer + Strict Finite Mock
 * ========================================================================== */

function parseCssColor(str) {
  if (typeof str !== "string") return [0, 0, 0, 1];
  const s = str.trim();
  if (s.startsWith("#")) {
    const hex = s.slice(1);
    if (hex.length === 3) {
      return [
        parseInt(hex[0] + hex[0], 16) || 0,
        parseInt(hex[1] + hex[1], 16) || 0,
        parseInt(hex[2] + hex[2], 16) || 0,
        1,
      ];
    }
    if (hex.length >= 6) {
      return [
        parseInt(hex.slice(0, 2), 16) || 0,
        parseInt(hex.slice(2, 4), 16) || 0,
        parseInt(hex.slice(4, 6), 16) || 0,
        1,
      ];
    }
  }
  const m = /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)$/i.exec(s);
  if (m) {
    return [
      Math.max(0, Math.min(255, Math.round(Number(m[1])))),
      Math.max(0, Math.min(255, Math.round(Number(m[2])))),
      Math.max(0, Math.min(255, Math.round(Number(m[3])))),
      m[4] !== undefined ? Math.max(0, Math.min(1, Number(m[4]))) : 1,
    ];
  }
  return [220, 220, 220, 1];
}

function createPixelCanvasMock(width = SXGA_WIDTH, height = SXGA_HEIGHT, opts = {}) {
  const withImageData = opts.withImageData !== false;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const tracker = {
    drawCalls: 0,
    invalidCalls: [],
    texts: [],
    fillRects: [],
    strokeRects: [],
    lines: [],
    arcs: [],
    drawImages: [],
    putImageDatas: [],
    dimRectAlphas: [],
  };

  let fillStyle = "#000000";
  let strokeStyle = "#ffffff";
  let lineWidth = 1;
  let globalAlpha = 1;
  let font = "12px monospace";
  let textAlign = "left";
  let textBaseline = "alphabetic";
  let tx = 0;
  let ty = 0;
  let rot = 0;
  let clipCircle = null;
  let pathOps = [];
  const stack = [];

  function checkFinite(fnName, vals) {
    for (let i = 0; i < vals.length; i++) {
      if (typeof vals[i] === "number" && !Number.isFinite(vals[i])) {
        tracker.invalidCalls.push(`${fnName}(arg${i}=${vals[i]})`);
        return false;
      }
    }
    return true;
  }

  function transformPt(x, y) {
    if (rot === 0) return [x + tx, y + ty];
    const c = Math.cos(rot);
    const s = Math.sin(rot);
    return [tx + x * c - y * s, ty + x * s + y * c];
  }

  function blendPixel(px, py, r, g, b, a) {
    const ix = px | 0;
    const iy = py | 0;
    if (ix < 0 || ix >= width || iy < 0 || iy >= height) return;
    if (clipCircle) {
      const dx = ix - clipCircle.cx;
      const dy = iy - clipCircle.cy;
      if (dx * dx + dy * dy > clipCircle.rSq) return;
    }
    const alpha = Math.max(0, Math.min(1, a));
    if (alpha <= 0) return;
    const off = (iy * width + ix) * 4;
    if (alpha >= 0.999) {
      rgba[off] = r;
      rgba[off + 1] = g;
      rgba[off + 2] = b;
      rgba[off + 3] = 255;
    } else {
      const inv = 1 - alpha;
      rgba[off] = (rgba[off] * inv + r * alpha + 0.5) | 0;
      rgba[off + 1] = (rgba[off + 1] * inv + g * alpha + 0.5) | 0;
      rgba[off + 2] = (rgba[off + 2] * inv + b * alpha + 0.5) | 0;
      rgba[off + 3] = 255;
    }
  }

  function drawLinePixels(x0, y0, x1, y1, r, g, b, a) {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const steps = Math.max(1, Math.min(2600, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)))));
    const stepX = dx / steps;
    const stepY = dy / steps;
    for (let i = 0; i <= steps; i++) {
      blendPixel(x0 + stepX * i, y0 + stepY * i, r, g, b, a);
    }
  }

  function drawArcPixels(cx, cy, radius, a0, a1, ccw, r, g, b, a) {
    if (radius <= 0) return;
    let span = ccw ? (a0 - a1) : (a1 - a0);
    while (span < 0) span += Math.PI * 2;
    if (span > Math.PI * 2) span = Math.PI * 2;
    const arcLen = Math.max(8, Math.min(3600, Math.ceil(radius * span)));
    const dir = ccw ? -1 : 1;
    for (let i = 0; i <= arcLen; i++) {
      const ang = a0 + dir * (span * (i / arcLen));
      blendPixel(cx + Math.cos(ang) * radius, cy + Math.sin(ang) * radius, r, g, b, a);
    }
  }

  function fillCircleOrWedge(cx, cy, rOuter, rInner, a0, a1, isFull, r, g, b, a) {
    let xMin = Math.max(0, Math.floor(cx - rOuter));
    let xMax = Math.min(width - 1, Math.ceil(cx + rOuter));
    let yMin = Math.max(0, Math.floor(cy - rOuter));
    let yMax = Math.min(height - 1, Math.ceil(cy + rOuter));
    const span = ((a1 - a0) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
    if (!isFull && span < Math.PI * 0.5) {
      const aMid = a0 + span * 0.5;
      const ptsX = [
        cx + Math.cos(a0) * rInner, cx + Math.cos(a0) * rOuter,
        cx + Math.cos(a1) * rInner, cx + Math.cos(a1) * rOuter,
        cx + Math.cos(aMid) * rInner, cx + Math.cos(aMid) * rOuter,
      ];
      const ptsY = [
        cy + Math.sin(a0) * rInner, cy + Math.sin(a0) * rOuter,
        cy + Math.sin(a1) * rInner, cy + Math.sin(a1) * rOuter,
        cy + Math.sin(aMid) * rInner, cy + Math.sin(aMid) * rOuter,
      ];
      xMin = Math.max(0, Math.floor(Math.min(...ptsX)) - 1);
      xMax = Math.min(width - 1, Math.ceil(Math.max(...ptsX)) + 1);
      yMin = Math.max(0, Math.floor(Math.min(...ptsY)) - 1);
      yMax = Math.min(height - 1, Math.ceil(Math.max(...ptsY)) + 1);
    }
    const rOuterSq = rOuter * rOuter;
    const rInnerSq = rInner * rInner;
    for (let py = yMin; py <= yMax; py++) {
      const dy = py - cy;
      const dySq = dy * dy;
      for (let px = xMin; px <= xMax; px++) {
        const dx = px - cx;
        const dSq = dx * dx + dySq;
        if (dSq > rOuterSq || dSq < rInnerSq) continue;
        if (!isFull) {
          let ang = Math.atan2(dy, dx) - a0;
          ang = ((ang % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
          if (ang > span) continue;
        }
        blendPixel(px, py, r, g, b, a);
      }
    }
  }

  const ctx = {
    get fillStyle() { return fillStyle; },
    set fillStyle(v) { fillStyle = v; },
    get strokeStyle() { return strokeStyle; },
    set strokeStyle(v) { strokeStyle = v; },
    get lineWidth() { return lineWidth; },
    set lineWidth(v) { lineWidth = v; },
    get globalAlpha() { return globalAlpha; },
    set globalAlpha(v) {
      if (typeof v === "number" && !Number.isFinite(v)) {
        tracker.invalidCalls.push(`globalAlpha=${v}`);
      } else {
        globalAlpha = v;
      }
    },
    get font() { return font; },
    set font(v) { font = v; },
    get textAlign() { return textAlign; },
    set textAlign(v) { textAlign = v; },
    get textBaseline() { return textBaseline; },
    set textBaseline(v) { textBaseline = v; },

    save() {
      stack.push({ fillStyle, strokeStyle, lineWidth, globalAlpha, font, textAlign, textBaseline, tx, ty, rot, clipCircle });
    },
    restore() {
      const prev = stack.pop();
      if (!prev) return;
      ({ fillStyle, strokeStyle, lineWidth, globalAlpha, font, textAlign, textBaseline, tx, ty, rot, clipCircle } = prev);
    },
    translate(x, y) {
      if (!checkFinite("translate", [x, y])) return;
      tx += x;
      ty += y;
    },
    rotate(rad) {
      if (!checkFinite("rotate", [rad])) return;
      rot += rad;
    },
    scale(sx, sy) {
      checkFinite("scale", [sx, sy]);
    },
    setLineDash(arr) {
      if (Array.isArray(arr)) checkFinite("setLineDash", arr);
    },
    beginPath() {
      pathOps = [];
    },
    closePath() {
      pathOps.push({ op: "close" });
    },
    moveTo(x, y) {
      if (!checkFinite("moveTo", [x, y])) return;
      const [px, py] = transformPt(x, y);
      pathOps.push({ op: "move", x: px, y: py });
    },
    lineTo(x, y) {
      if (!checkFinite("lineTo", [x, y])) return;
      const [px, py] = transformPt(x, y);
      pathOps.push({ op: "line", x: px, y: py });
    },
    arc(x, y, r, a0, a1, ccw = false) {
      if (!checkFinite("arc", [x, y, r, a0, a1])) return;
      if (r < 0) {
        tracker.invalidCalls.push(`arc(negative r=${r})`);
        return;
      }
      const [px, py] = transformPt(x, y);
      tracker.arcs.push({ x: px, y: py, r, a0, a1, ccw });
      pathOps.push({ op: "arc", x: px, y: py, r, a0, a1, ccw });
    },
    rect(x, y, w, h) {
      if (!checkFinite("rect", [x, y, w, h])) return;
      pathOps.push({ op: "rect", x: x + tx, y: y + ty, w, h });
    },
    clip() {
      for (let i = 0; i < pathOps.length; i++) {
        if (pathOps[i].op === "arc") {
          clipCircle = { cx: pathOps[i].x, cy: pathOps[i].y, rSq: pathOps[i].r * pathOps[i].r };
          break;
        }
      }
    },
    clearRect(x, y, w, h) {
      tracker.drawCalls += 1;
      if (!checkFinite("clearRect", [x, y, w, h])) return;
      const x0 = Math.max(0, Math.floor(x));
      const y0 = Math.max(0, Math.floor(y));
      const x1 = Math.min(width, Math.ceil(x + w));
      const y1 = Math.min(height, Math.ceil(y + h));
      for (let py = y0; py < y1; py++) {
        for (let px = x0; px < x1; px++) {
          const off = (py * width + px) * 4;
          rgba[off] = 0;
          rgba[off + 1] = 0;
          rgba[off + 2] = 0;
          rgba[off + 3] = 0;
        }
      }
    },
    fillRect(x, y, w, h) {
      tracker.drawCalls += 1;
      if (!checkFinite("fillRect", [x, y, w, h])) return;
      const [r, g, b, ca] = parseCssColor(fillStyle);
      const a = ca * globalAlpha;
      tracker.fillRects.push({ x, y, w, h, fillStyle, alpha: a });
      if (x === 0 && y === 0 && w === SXGA_WIDTH && h === SXGA_HEIGHT && r === 0 && g === 0 && b === 0 && ca < 1) {
        tracker.dimRectAlphas.push(a);
      }
      const x0 = Math.max(0, Math.floor(x + tx));
      const y0 = Math.max(0, Math.floor(y + ty));
      const x1 = Math.min(width, Math.ceil(x + tx + w));
      const y1 = Math.min(height, Math.ceil(y + ty + h));
      for (let py = y0; py < y1; py++) {
        for (let px = x0; px < x1; px++) {
          blendPixel(px, py, r, g, b, a);
        }
      }
    },
    strokeRect(x, y, w, h) {
      tracker.drawCalls += 1;
      if (!checkFinite("strokeRect", [x, y, w, h])) return;
      tracker.strokeRects.push({ x, y, w, h, strokeStyle });
      const [r, g, b, ca] = parseCssColor(strokeStyle);
      const a = ca * globalAlpha;
      const x0 = Math.floor(x + tx);
      const y0 = Math.floor(y + ty);
      const x1 = Math.floor(x + tx + w);
      const y1 = Math.floor(y + ty + h);
      for (let px = x0; px <= x1; px++) {
        blendPixel(px, y0, r, g, b, a);
        blendPixel(px, y1, r, g, b, a);
      }
      for (let py = y0; py <= y1; py++) {
        blendPixel(x0, py, r, g, b, a);
        blendPixel(x1, py, r, g, b, a);
      }
    },
    stroke() {
      tracker.drawCalls += 1;
      const [r, g, b, ca] = parseCssColor(strokeStyle);
      const a = ca * globalAlpha;
      let curX = null;
      let curY = null;
      let startX = null;
      let startY = null;
      for (let i = 0; i < pathOps.length; i++) {
        const op = pathOps[i];
        if (op.op === "move") {
          curX = op.x;
          curY = op.y;
          startX = op.x;
          startY = op.y;
        } else if (op.op === "line" && curX !== null) {
          tracker.lines.push({ x0: curX, y0: curY, x1: op.x, y1: op.y, strokeStyle });
          drawLinePixels(curX, curY, op.x, op.y, r, g, b, a);
          curX = op.x;
          curY = op.y;
        } else if (op.op === "arc") {
          drawArcPixels(op.x, op.y, op.r, op.a0, op.a1, op.ccw, r, g, b, a);
          curX = op.x + Math.cos(op.a1) * op.r;
          curY = op.y + Math.sin(op.a1) * op.r;
        } else if (op.op === "close" && curX !== null && startX !== null) {
          drawLinePixels(curX, curY, startX, startY, r, g, b, a);
          curX = startX;
          curY = startY;
        }
      }
    },
    fill() {
      tracker.drawCalls += 1;
      const [r, g, b, ca] = parseCssColor(fillStyle);
      const a = ca * globalAlpha;
      const arcs = pathOps.filter(op => op.op === "arc");
      if (arcs.length > 0) {
        const op = arcs[0];
        const rInner = arcs.length >= 2 ? Math.min(op.r, arcs[1].r) : 0;
        const span = Math.abs(op.a1 - op.a0);
        const isFull = span >= Math.PI * 1.999;
        fillCircleOrWedge(op.x, op.y, Math.min(op.r, width), rInner, op.a0, op.a1, isFull, r, g, b, a);
      }
    },
    fillText(text, x, y) {
      tracker.drawCalls += 1;
      if (!checkFinite("fillText", [x, y])) return;
      const str = String(text ?? "");
      tracker.texts.push({ text: str, x, y, fillStyle });
      const [r, g, b, ca] = parseCssColor(fillStyle);
      const a = ca * globalAlpha;
      const charW = 6;
      const totalW = str.length * charW;
      let startX = x + tx;
      if (textAlign === "center") startX -= totalW * 0.5;
      else if (textAlign === "right") startX -= totalW;
      let baseY = y + ty;
      if (textBaseline === "top") baseY += 4;
      else if (textBaseline === "bottom") baseY -= 6;
      else if (textBaseline === "middle") baseY -= 2;

      // Deterministic mini-glyph pixel stamp per character so text changes are visible to pixel oracles
      for (let ci = 0; ci < str.length; ci++) {
        const code = str.charCodeAt(ci);
        if (code <= 32) continue;
        const gx = Math.round(startX + ci * charW);
        const gy = Math.round(baseY);
        for (let row = 0; row < 5; row++) {
          const bits = ((code * 31 + row * 17) ^ (code >> 1)) & 15;
          for (let col = 0; col < 4; col++) {
            if ((bits >> col) & 1) {
              blendPixel(gx + col, gy + row, r, g, b, a);
            }
          }
        }
      }
    },
    measureText(text) {
      return { width: String(text ?? "").length * 6.2 };
    },
    drawImage(src, dx, dy) {
      tracker.drawCalls += 1;
      if (!checkFinite("drawImage", [dx, dy])) return;
      tracker.drawImages.push({ dx, dy, width: src?.width, height: src?.height });
      const srcBuf = src && src._rgba;
      if (!(srcBuf instanceof Uint8ClampedArray)) return;
      const sw = src.width;
      const sh = src.height;
      const ox = Math.round(dx);
      const oy = Math.round(dy);
      for (let py = 0; py < sh; py++) {
        const tyPx = oy + py;
        if (tyPx < 0 || tyPx >= height) continue;
        for (let px = 0; px < sw; px++) {
          const txPx = ox + px;
          if (txPx < 0 || txPx >= width) continue;
          const sOff = (py * sw + px) * 4;
          const sa = srcBuf[sOff + 3];
          if (sa === 0) continue;
          const dOff = (tyPx * width + txPx) * 4;
          if (sa === 255) {
            rgba[dOff] = srcBuf[sOff];
            rgba[dOff + 1] = srcBuf[sOff + 1];
            rgba[dOff + 2] = srcBuf[sOff + 2];
            rgba[dOff + 3] = 255;
          } else {
            blendPixel(txPx, tyPx, srcBuf[sOff], srcBuf[sOff + 1], srcBuf[sOff + 2], sa / 255);
          }
        }
      }
    },
  };

  if (withImageData) {
    ctx.createImageData = (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) });
    ctx.putImageData = (imgData, dx, dy) => {
      tracker.drawCalls += 1;
      if (!checkFinite("putImageData", [dx, dy])) return;
      tracker.putImageDatas.push({ dx, dy, width: imgData.width, height: imgData.height });
      const ox = Math.round(dx);
      const oy = Math.round(dy);
      const sw = imgData.width;
      const sh = imgData.height;
      for (let py = 0; py < sh; py++) {
        const tyPx = oy + py;
        if (tyPx < 0 || tyPx >= height) continue;
        for (let px = 0; px < sw; px++) {
          const txPx = ox + px;
          if (txPx < 0 || txPx >= width) continue;
          const sOff = (py * sw + px) * 4;
          const dOff = (tyPx * width + txPx) * 4;
          rgba[dOff] = imgData.data[sOff];
          rgba[dOff + 1] = imgData.data[sOff + 1];
          rgba[dOff + 2] = imgData.data[sOff + 2];
          rgba[dOff + 3] = imgData.data[sOff + 3];
        }
      }
    };
  }

  return {
    width,
    height,
    _rgba: rgba,
    tracker,
    resetTracker() {
      tracker.drawCalls = 0;
      tracker.invalidCalls.length = 0;
      tracker.texts.length = 0;
      tracker.fillRects.length = 0;
      tracker.strokeRects.length = 0;
      tracker.lines.length = 0;
      tracker.arcs.length = 0;
      tracker.drawImages.length = 0;
      tracker.putImageDatas.length = 0;
      tracker.dimRectAlphas.length = 0;
    },
    getContext(kind) {
      return kind === "2d" ? ctx : null;
    },
  };
}

/**
 * Exact Node replication of CANVAS_PIXEL_ORACLE_EXPR (test/e2e-far2127/helpers/cdp-browser.mjs).
 */
function inspectPixelCanvas(mockCanvas) {
  const { width, height, _rgba: data } = mockCanvas;
  const bgIdx = (4 * width + 4) * 4;
  const bgR = data[bgIdx];
  const bgG = data[bgIdx + 1];
  const bgB = data[bgIdx + 2];

  const cx = FAR2127_SCREEN_GEOMETRY.ppiCenterX;
  const cy = FAR2127_SCREEN_GEOMETRY.ppiCenterY;
  const r2 = FAR2127_SCREEN_GEOMETRY.ppiRadius * FAR2127_SCREEN_GEOMETRY.ppiRadius;
  const sidebarX = 940;

  let nonBlack = 0;
  let ppiCircleNonBg = 0;
  let sidebarNonBg = 0;
  const buckets = new Set();
  let hash = 2166136261 >>> 0;

  for (let y = 0; y < height; y += 2) {
    for (let x = 0; x < width; x += 2) {
      const idx = (y * width + x) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      if (r > 8 || g > 8 || b > 8) nonBlack += 1;
      buckets.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
      const dist = Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB);
      if (dist > 45) {
        const dx = x - cx;
        const dy = y - cy;
        if (dx * dx + dy * dy <= r2) ppiCircleNonBg += 1;
        if (x >= sidebarX) sidebarNonBg += 1;
      }
      if ((x & 15) === 0 && (y & 15) === 0) {
        hash = Math.imul(hash ^ (r ^ (g << 1) ^ (b << 2)), 16777619) >>> 0;
      }
    }
  }

  return {
    width,
    height,
    bgRgb: [bgR, bgG, bgB],
    nonBlack,
    uniqueColors: buckets.size,
    ppiCircleNonBg,
    sidebarNonBg,
    frameHash: hash >>> 0,
  };
}

/**
 * Exact Node replication of hashCanvasRect (test/e2e-far2127/tier4-chrome-browser-e2e.mjs).
 */
function hashCanvasRect(mockCanvas, box) {
  const { width, height, _rgba: data } = mockCanvas;
  const x0 = Math.max(0, Math.floor(box.x));
  const y0 = Math.max(0, Math.floor(box.y));
  const x1 = Math.min(width, Math.ceil(box.x + box.w));
  const y1 = Math.min(height, Math.ceil(box.y + box.h));
  let hash = 2166136261 >>> 0;
  let nonBlack = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = (y * width + x) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      if (r > 8 || g > 8 || b > 8) nonBlack += 1;
      hash = Math.imul(hash ^ (r ^ (g << 1) ^ (b << 2)), 16777619) >>> 0;
    }
  }
  return { hash: hash >>> 0, nonBlack };
}

function sendDev(bridge, input, scenario) {
  return dispatchBridgeInput(bridge, ADAPTERS, FAR2127_ID, input, scenario);
}

function sendTick(bridge, steps, scenario) {
  return dispatchBridgeInput(bridge, ADAPTERS, "bridge", { kind: "tick", steps }, scenario);
}

function devState(bridge) {
  return bridge.devices[FAR2127_ID].deviceState;
}

function bootBridgeToTx(scenario = FAR2127_COASTAL_FAIRWAY_SCENARIO, opts = {}) {
  let b = createBridgeSession(ADAPTERS, scenario);
  b = sendDev(b, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, scenario);
  if (opts.fastArpaAcq) {
    b = sendDev(b, { kind: "training-fixture", fixture: "fastArpaAcq", enabled: true }, scenario);
  }
  b = sendDev(b, { kind: "down", control: "power" }, scenario);
  b = sendDev(b, { kind: "up", control: "power", durationMs: 200 }, scenario);
  b = sendDev(b, { kind: "press", control: "stby_tx" }, scenario);
  if (opts.ticks !== 0) {
    b = sendTick(b, opts.ticks ?? 2, scenario);
  }
  return b;
}

function moveToBox(bridge, boxId, scenario) {
  const box = FAR2127_SCREEN_BOX_MAP[boxId];
  assert.ok(box, `unknown box ${boxId}`);
  return sendDev(
    bridge,
    {
      kind: "touch",
      control: "trackball",
      x: Math.round(box.x + box.w * 0.5),
      y: Math.round(box.y + box.h * 0.5),
      phase: "move",
    },
    scenario
  );
}

function makeRendererWithPixelMock(options = {}) {
  const mainCanvas = createPixelCanvasMock(SXGA_WIDTH, SXGA_HEIGHT, options);
  const renderer = createFar2127PpiRenderer(mainCanvas, {
    createOffscreenCanvas: (w, h) => createPixelCanvasMock(w, h, options),
    ...options,
  });
  return { mainCanvas, renderer };
}

/* ========================================================================== *
 * 2. Test Suite
 * ========================================================================== */

test("1. Canonical exports, SXGA layout geometry, 51-box hit-test parity & error guards", () => {
  assert.equal(SXGA_WIDTH, 1280);
  assert.equal(SXGA_HEIGHT, 1024);

  const geom = getFar2127LayoutGeometry();
  assert.equal(Object.isFrozen(geom), true);
  assert.equal(geom.width, FAR2127_SCREEN_GEOMETRY.width);
  assert.equal(geom.height, FAR2127_SCREEN_GEOMETRY.height);
  assert.equal(geom.ppiCenterX, FAR2127_SCREEN_GEOMETRY.ppiCenterX);
  assert.equal(geom.ppiCenterY, FAR2127_SCREEN_GEOMETRY.ppiCenterY);
  assert.equal(geom.ppiRadius, FAR2127_SCREEN_GEOMETRY.ppiRadius);
  assert.equal(geom.boxes.length, 51);
  assert.equal(geom.boxes, FAR2127_SCREEN_BOXES);
  assert.equal(geom.boxMap, FAR2127_SCREEN_BOX_MAP);

  // Invalid canvas guards
  assert.throws(() => createFar2127PpiRenderer(null), TypeError);
  assert.throws(() => createFar2127PpiRenderer({}), TypeError);
  assert.throws(() => createFar2127PpiRenderer({ getContext: () => null }), TypeError);

  const { mainCanvas, renderer } = makeRendererWithPixelMock();
  assert.equal(renderer.getLayoutGeometry(), geom);

  // Graceful no-op on null/empty frame
  renderer.render(null);
  renderer.render({});
  renderer.render({ state: null });
  assert.equal(mainCanvas.tracker.drawCalls, 0);

  // Render active TX frame and verify EVERY ONE of the 51 boxes is drawn at exact {x,y,w,h}
  const b = bootBridgeToTx(FAR2127_COASTAL_FAIRWAY_SCENARIO);
  renderer.render({
    state: devState(b),
    worldState: b.maritimeWorld,
    scenario: FAR2127_COASTAL_FAIRWAY_SCENARIO,
    nowMs: 1000,
  });
  assert.equal(mainCanvas.tracker.invalidCalls.length, 0);

  for (const box of FAR2127_SCREEN_BOXES) {
    const hit = hitTestFar2127Screen(box.x + box.w / 2, box.y + box.h / 2);
    assert.equal(hit.region, "box", `box ${box.id} center must hit box`);
    assert.equal(hit.boxId, box.id, `box ${box.id} center hitTest mismatch`);
    const foundFill = mainCanvas.tracker.fillRects.some(
      r => r.x === box.x && r.y === box.y && r.w === box.w && r.h === box.h
    );
    assert.equal(foundFill, true, `box ${box.id} must be rendered at exact (${box.x},${box.y},${box.w},${box.h})`);
  }

  // Pixel (4,4) stays pure dimmed background (no box or border drawn over (4,4))
  const oracle = inspectPixelCanvas(mainCanvas);
  const bg = FAR2127_COLOR_PALETTES["DAY-GRY"].backgroundRgb;
  const expectedFactor = 1 - (100 - 80) * 0.0065;
  assert.ok(Math.abs(oracle.bgRgb[0] - Math.round(bg[0] * expectedFactor)) <= 2);
  assert.ok(Math.abs(oracle.bgRgb[1] - Math.round(bg[1] * expectedFactor)) <= 2);
  assert.ok(Math.abs(oracle.bgRgb[2] - Math.round(bg[2] * expectedFactor)) <= 2);
});

test("2. Screen projection parity (HU/HU_TB/CU/NU/STERN_UP/RM/TM/Off-Center/2x-ZOOM/HDG-Fault) & pure LUT/RGBA rasterizer", () => {
  const baseState = {
    ...initialFar2127State(),
    powerState: "transmit",
    rangeNm: 6,
    ownshipSnapshot: { lat: 10.35, lon: 107.0, hdgDeg: 90, cogDeg: 90, sogKn: 12, stwKn: 12, depthM: 25, waterTempC: 27 },
    effectiveModes: {
      ...initialFar2127State().effectiveModes,
      presentationMode: "HU",
      motionMode: "RM",
      hdgValid: true,
      gpsValid: true,
      spdValid: true,
    },
  };

  // HU (hdg 90°): target dead ahead at true bearing 90°, 3 NM -> top vertical axis (500, 512 - 215 = 297)
  const projHu = resolveFar2127ScreenProjection(baseState);
  assert.equal(projHu.screenUpTrueDeg, 90);
  assert.equal(projHu.hlScreenDeg, 0);
  const pAhead = projectFar2127BearingRangeToScreen(90, 3.0, projHu);
  assert.ok(Math.abs(pAhead.xPx - 500) < 0.01);
  assert.ok(Math.abs(pAhead.yPx - (512 - 215)) < 0.01);

  // NU: target due East (90°, 3 NM) -> right horizontal axis (500 + 215 = 715, 512)
  const projNu = resolveFar2127ScreenProjection({
    ...baseState,
    effectiveModes: { ...baseState.effectiveModes, presentationMode: "NU" },
  });
  assert.equal(projNu.screenUpTrueDeg, 0);
  assert.equal(projNu.hlScreenDeg, 90);
  const pEastNu = projectFar2127DxDyToScreen(3.0, 0, projNu);
  assert.ok(Math.abs(pEastNu.xPx - 715) < 0.01);
  assert.ok(Math.abs(pEastNu.yPx - 512) < 0.01);

  // CU (locked 45°): HL is at 90 - 45 = 45° clockwise from top
  const projCu = resolveFar2127ScreenProjection({
    ...baseState,
    cuLockedHeadingDeg: 45,
    effectiveModes: { ...baseState.effectiveModes, presentationMode: "CU" },
  });
  assert.equal(projCu.screenUpTrueDeg, 45);
  assert.equal(projCu.hlScreenDeg, 45);

  // STERN_UP (hdg 90° -> screenUp 270° -> HL at 180° bottom)
  const projStern = resolveFar2127ScreenProjection({
    ...baseState,
    effectiveModes: { ...baseState.effectiveModes, presentationMode: "STERN_UP" },
  });
  assert.equal(projStern.screenUpTrueDeg, 270);
  assert.equal(projStern.hlScreenDeg, 180);

  // HDG fault: physical world heading 120° rotates physical echoes to HU, while compass rose stays 000°R!
  const projHdgFault = resolveFar2127ScreenProjection(
    {
      ...baseState,
      ownshipSnapshot: { ...baseState.ownshipSnapshot, hdgDeg: 0 },
      effectiveModes: { ...baseState.effectiveModes, hdgValid: false, presentationMode: "HU" },
    },
    { ownship: { lat: 10.35, lon: 107.0, hdgDeg: 120 } }
  );
  assert.equal(projHdgFault.hdgValid, false);
  assert.equal(projHdgFault.screenUpTrueDeg, 120);
  assert.equal(projHdgFault.displayUpDeg, 0);
  assert.equal(projHdgFault.hlScreenDeg, 0);

  // Off-Center & TM origin shifts + 2x ZOOM
  const projOff = resolveFar2127ScreenProjection({
    ...baseState,
    offCenter: { active: true, xFrac: -0.3, yFrac: 0.4 },
  });
  assert.ok(Math.abs(projOff.sweepOriginX - (500 - 0.3 * 430)) < 0.01);
  assert.ok(Math.abs(projOff.sweepOriginY - (512 + 0.4 * 430)) < 0.01);

  const projZoom = resolveFar2127ScreenProjection({
    ...baseState,
    zoom: { active: true, factor: 2, xFrac: 0.2, yFrac: -0.2 },
  });
  assert.equal(projZoom.zoomActive, true);
  assert.equal(projZoom.pxPerNm, (430 / 6) * 2);

  // Lat/Lon projection (1 NM North = +1/60 deg lat)
  const ptNorth = projectFar2127LatLonToScreen(10.35 + 3 / 60, 107.0, { lat: 10.35, lon: 107.0 }, projNu);
  assert.ok(ptNorth && Math.abs(ptNorth.xPx - 500) < 0.1 && Math.abs(ptNorth.yPx - (512 - 215)) < 0.1);
  assert.equal(projectFar2127LatLonToScreen(NaN, 107.0, { lat: 10.35, lon: 107.0 }, projNu), null);

  // Pure LUT builder & reuse
  const shared = new Int32Array(860 * 860);
  const lutObj = buildFar2127PolarToCartesianLut({ radius: 430, screenUpTrueDeg: 0, outLut: shared });
  assert.equal(lutObj.lut, shared, "outLut must be reused in place");
  assert.equal(lutObj.lut[0], -1, "corner (0,0) must be outside PPI disk (-1)");
  assert.equal(lutObj.lut[430 * 860 + 430], 0, "center (430,430) must map to range bin 0");
  // Pixel directly North at half radius (430, 215) -> az = 0, rangeBin = 100
  const northMidIdx = lutObj.lut[215 * 860 + 430];
  assert.equal(Math.floor(northMidIdx / 200), 0);
  assert.equal(northMidIdx % 200, 100);

  // Off-Center LUT marks out-of-range pixels inside disk as -2 (distinct from -1 outside disk)
  const lutOff = buildFar2127PolarToCartesianLut({ radius: 430, originXFrac: 0.6, originYFrac: 0 });
  assert.equal(lutOff.lut[430 * 860 + 30], -2, "inside disk beyond max range must be -2");

  // Pure RGBA rasterizer across all 4 Echo Color LUTs + trails + outside transparency
  const echoGrid = new Uint8Array(360 * 200);
  const trailGrid = new Uint8Array(360 * 200);
  echoGrid[0 * 200 + 100] = 255; // North half-radius -> level 15
  trailGrid[90 * 200 + 100] = 255; // East half-radius -> trail only

  const pal = FAR2127_COLOR_PALETTES["DAY-GRY"];
  const rgbaOut = new Uint8ClampedArray(860 * 860 * 4);
  for (const colorId of FAR2127_ECHO_COLOR_IDS) {
    rasterizeFar2127PolarToRgba({
      lut: lutObj,
      echoGrid,
      trailGrid,
      echoColor: colorId,
      palette: pal,
      outRgba: rgbaOut,
    });
    // Corner (0,0) strictly transparent
    assert.equal(rgbaOut[3], 0);
    // Echo pixel at (430, 215) matches exact LUT level 15 RGB
    const eOff = (215 * 860 + 430) * 4;
    const expectedRgb = FAR2127_ECHO_COLOR_LUTS[colorId].rgb[15];
    assert.deepEqual([rgbaOut[eOff], rgbaOut[eOff + 1], rgbaOut[eOff + 2], rgbaOut[eOff + 3]], [...expectedRgb, 255]);
    // Trail pixel at East half-radius (645, 430) matches exact palette.trailRgb
    const tOff = (430 * 860 + 645) * 4;
    assert.deepEqual([rgbaOut[tOff], rgbaOut[tOff + 1], rgbaOut[tOff + 2], rgbaOut[tOff + 3]], [...pal.trailRgb, 255]);
    // Empty disk pixel at South half-radius (430, 645) matches exact palette.ppiFillRgb
    const fOff = (645 * 860 + 430) * 4;
    assert.deepEqual([rgbaOut[fOff], rgbaOut[fOff + 1], rgbaOut[fOff + 2], rgbaOut[fOff + 3]], [...pal.ppiFillRgb, 255]);
  }
});

test("3. Power states (off/warmup/standby/transmit), power-hold banner & TX Pixel Oracle thresholds", () => {
  const { mainCanvas, renderer } = makeRendererWithPixelMock();

  // OFF
  let b = createBridgeSession(ADAPTERS, FAR2127_COASTAL_FAIRWAY_SCENARIO);
  renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: FAR2127_COASTAL_FAIRWAY_SCENARIO, nowMs: 0 });
  const offSnap = inspectPixelCanvas(mainCanvas);
  assert.equal(mainCanvas.tracker.invalidCalls.length, 0);

  // WARMUP (authentic 180s countdown with circular progress ring + WAIT mm:ss)
  b = sendDev(b, { kind: "down", control: "power" }, FAR2127_COASTAL_FAIRWAY_SCENARIO);
  b = sendDev(b, { kind: "up", control: "power", durationMs: 200 }, FAR2127_COASTAL_FAIRWAY_SCENARIO);
  b = sendTick(b, 5, FAR2127_COASTAL_FAIRWAY_SCENARIO);
  assert.equal(devState(b).powerState, "warmup");
  mainCanvas.resetTracker();
  renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: FAR2127_COASTAL_FAIRWAY_SCENARIO, nowMs: 5000 });
  const warmSnap = inspectPixelCanvas(mainCanvas);
  assert.notEqual(warmSnap.frameHash, offSnap.frameHash);
  assert.ok(mainCanvas.tracker.texts.some(t => /WAIT\s+02:55/.test(t.text)), "warmup must render WAIT mm:ss countdown");
  assert.ok(mainCanvas.tracker.arcs.some(a => a.r === 198), "warmup must draw circular progress ring");

  // STANDBY
  let bStby = createBridgeSession(ADAPTERS, FAR2127_COASTAL_FAIRWAY_SCENARIO);
  bStby = sendDev(bStby, { kind: "training-fixture", fixture: "skipWarmup", enabled: true }, FAR2127_COASTAL_FAIRWAY_SCENARIO);
  bStby = sendDev(bStby, { kind: "down", control: "power" }, FAR2127_COASTAL_FAIRWAY_SCENARIO);
  bStby = sendDev(bStby, { kind: "up", control: "power", durationMs: 200 }, FAR2127_COASTAL_FAIRWAY_SCENARIO);
  assert.equal(devState(bStby).powerState, "standby");
  mainCanvas.resetTracker();
  renderer.render({ state: devState(bStby), worldState: bStby.maritimeWorld, scenario: FAR2127_COASTAL_FAIRWAY_SCENARIO, nowMs: 1000 });
  const stbySnap = inspectPixelCanvas(mainCanvas);
  assert.notEqual(stbySnap.frameHash, warmSnap.frameHash);
  assert.ok(mainCanvas.tracker.texts.some(t => t.text === "ST-BY"));

  // TRANSMIT — Verify exact E2E Pixel Oracle thresholds on BOTH coastal-fairway AND open-sea-trial!
  for (const scen of [FAR2127_COASTAL_FAIRWAY_SCENARIO, FAR2127_OPEN_SEA_TRIAL_SCENARIO]) {
    const bTx = bootBridgeToTx(scen);
    mainCanvas.resetTracker();
    renderer.render({ state: devState(bTx), worldState: bTx.maritimeWorld, scenario: scen, visualAzimuthDeg: 45, nowMs: 2000 });
    const txSnap = inspectPixelCanvas(mainCanvas);
    assert.equal(mainCanvas.tracker.invalidCalls.length, 0);
    assert.notEqual(txSnap.frameHash, offSnap.frameHash, `${scen.id}: TX must differ from OFF`);
    assert.notEqual(txSnap.frameHash, stbySnap.frameHash, `${scen.id}: TX must differ from STBY`);
    assert.ok(txSnap.uniqueColors >= 6, `${scen.id}: uniqueColors=${txSnap.uniqueColors} < 6`);
    assert.ok(txSnap.ppiCircleNonBg >= 400, `${scen.id}: ppiCircleNonBg=${txSnap.ppiCircleNonBg} < 400`);
    assert.ok(txSnap.sidebarNonBg >= 200, `${scen.id}: sidebarNonBg=${txSnap.sidebarNonBg} < 200`);
  }

  // Power Hold-Off countdown overlay
  let bHold = bootBridgeToTx(FAR2127_COASTAL_FAIRWAY_SCENARIO);
  bHold = sendDev(bHold, { kind: "down", control: "power" }, FAR2127_COASTAL_FAIRWAY_SCENARIO);
  bHold = sendDev(bHold, { kind: "ui-tick", elapsedMs: 1200 }, FAR2127_COASTAL_FAIRWAY_SCENARIO);
  assert.equal(devState(bHold).heldControls.power, true);
  mainCanvas.resetTracker();
  renderer.render({ state: devState(bHold), worldState: bHold.maritimeWorld, scenario: FAR2127_COASTAL_FAIRWAY_SCENARIO, nowMs: 2000 });
  assert.ok(mainCanvas.tracker.texts.some(t => /POWER|HOLD|GIỮ/i.test(t.text)), "power hold banner must appear");
  assert.equal(mainCanvas.tracker.invalidCalls.length, 0);
});

test("4. Paused determinism, live sweep delta, 6 palettes, 4 echo colors, brilliance floor, RCU invariance & Guidance EN/VI", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let b = bootBridgeToTx(scen);
  const { mainCanvas, renderer } = makeRendererWithPixelMock();

  // Paused determinism: 5 identical renders produce bit-identical frameHash & zero redundant recompute
  renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 30, nowMs: 2000 });
  const frozenA = inspectPixelCanvas(mainCanvas);
  const mBefore = renderer.getMetrics();
  for (let i = 0; i < 4; i++) {
    renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 30, nowMs: 2000 });
  }
  const frozenB = inspectPixelCanvas(mainCanvas);
  const mAfter = renderer.getMetrics();
  assert.equal(frozenB.frameHash, frozenA.frameHash, "paused redraws must be 100% bit-identical");
  assert.equal(mAfter.echoEvaluations, mBefore.echoEvaluations, "paused redraw must not re-evaluate polar echo grid");
  assert.equal(mAfter.trailSteps, mBefore.trailSteps, "paused redraw must not decay trails");
  assert.equal(mAfter.rasterPasses, mBefore.rasterPasses, "paused redraw must reuse offscreen PPI buffer");

  // Live sweep delta (50 deg rotation at 24 RPM ~ 350 ms)
  renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 80, nowMs: 2350 });
  const swept = inspectPixelCanvas(mainCanvas);
  assert.notEqual(swept.frameHash, frozenA.frameHash, "advancing sweep must update frameHash");

  // T4-016: RCU-014 <-> RCU-015 switch must keep range box, ppiCircleNonBg & frameHash identical!
  renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 30, nowMs: 2000 });
  const preRcuFull = inspectPixelCanvas(mainCanvas);
  const preRcuRange = hashCanvasRect(mainCanvas, FAR2127_SCREEN_BOX_MAP.range);
  b = sendDev(b, { kind: "press", control: "rcu_switch" }, scen);
  assert.equal(devState(b).rcuVariant, "RCU-015");
  renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 30, nowMs: 2000 });
  const postRcuFull = inspectPixelCanvas(mainCanvas);
  const postRcuRange = hashCanvasRect(mainCanvas, FAR2127_SCREEN_BOX_MAP.range);
  assert.equal(postRcuRange.hash, preRcuRange.hash, "RCU switch must NOT alter range box pixels");
  assert.equal(postRcuFull.ppiCircleNonBg, preRcuFull.ppiCircleNonBg, "RCU switch must NOT alter PPI pixels");
  assert.equal(postRcuFull.frameHash, preRcuFull.frameHash, "RCU switch must NOT alter SXGA canvas");

  // T4-017: Dynamic Guidance Box on hover gain vs range vs menu in BOTH EN and VI
  const guidanceRect = FAR2127_SCREEN_BOX_MAP.guidance;
  const enHashes = new Set();
  const viHashes = new Set();
  for (const boxId of ["gain", "range", "menu"]) {
    b = moveToBox(b, boxId, scen);
    renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 30, nowMs: 2000, lcdLang: "en" });
    const gEn = hashCanvasRect(mainCanvas, guidanceRect);
    assert.ok(gEn.nonBlack > 50, `EN guidance at ${boxId} must render visible pixels`);
    enHashes.add(gEn.hash);

    renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 30, nowMs: 2000, lcdLang: "vi" });
    const gVi = hashCanvasRect(mainCanvas, guidanceRect);
    assert.ok(gVi.nonBlack > 50, `VI guidance at ${boxId} must render visible pixels`);
    assert.notEqual(gVi.hash, gEn.hash, `VI guidance at ${boxId} must differ from EN`);
    viHashes.add(gVi.hash);
  }
  assert.equal(enHashes.size, 3, "EN guidance box must produce 3 distinct hashes for gain/range/menu");
  assert.equal(viHashes.size, 3, "VI guidance box must produce 3 distinct hashes for gain/range/menu");

  // T4-018: All 6 Color Palettes produce 6 distinct frameHashes
  const paletteHashes = new Set();
  for (const palId of FAR2127_PALETTE_IDS) {
    const palState = { ...devState(b), paletteId: palId };
    renderer.render({ state: palState, worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 30, nowMs: 2000 });
    paletteHashes.add(inspectPixelCanvas(mainCanvas).frameHash);
  }
  assert.equal(paletteHashes.size, 6, "all 6 color palettes must produce 6 distinct frameHashes");

  // All 4 Echo Color LUTs produce 4 distinct frameHashes
  const echoHashes = new Set();
  for (const ecId of FAR2127_ECHO_COLOR_IDS) {
    const ecState = { ...devState(b), echoColor: ecId };
    renderer.render({ state: ecState, worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 30, nowMs: 2000 });
    echoHashes.add(inspectPixelCanvas(mainCanvas).frameHash);
  }
  assert.equal(echoHashes.size, 4, "all 4 echo color LUTs must produce 4 distinct frameHashes");

  // Brilliance floor (screenPct 20..100) + individual sub-brilliances (ringsPct/hlPct/marksPct)
  mainCanvas.resetTracker();
  renderer.render({ state: { ...devState(b), brill: { screenPct: 100, ringsPct: 100, hlPct: 100, marksPct: 100 } }, worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 30, nowMs: 2000 });
  const brill100 = inspectPixelCanvas(mainCanvas);
  assert.equal(mainCanvas.tracker.dimRectAlphas.length, 0, "100% brilliance skips dim overlay");

  mainCanvas.resetTracker();
  renderer.render({ state: { ...devState(b), brill: { screenPct: 20, ringsPct: 0, hlPct: 20, marksPct: 20 } }, worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 30, nowMs: 2000 });
  const brill20 = inspectPixelCanvas(mainCanvas);
  assert.equal(mainCanvas.tracker.dimRectAlphas.length, 1);
  assert.ok(mainCanvas.tracker.dimRectAlphas[0] <= 0.55 && mainCanvas.tracker.dimRectAlphas[0] >= 0.45, "20% brilliance floor keeps screen readable");
  assert.notEqual(brill20.frameHash, brill100.frameHash);

  // Rotary DSP changes (gain, ac_sea, ac_rain, tuning) & range change update both box rects and full frameHash
  const baseSt = devState(b);
  renderer.render({ state: baseSt, worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 30, nowMs: 2000 });
  const hBase = inspectPixelCanvas(mainCanvas).frameHash;
  const hGain0 = hashCanvasRect(mainCanvas, FAR2127_SCREEN_BOX_MAP.gain).hash;
  const hSea0 = hashCanvasRect(mainCanvas, FAR2127_SCREEN_BOX_MAP.ac_sea).hash;
  const hRain0 = hashCanvasRect(mainCanvas, FAR2127_SCREEN_BOX_MAP.ac_rain).hash;
  const hRange0 = hashCanvasRect(mainCanvas, FAR2127_SCREEN_BOX_MAP.range).hash;

  renderer.render({
    state: { ...baseSt, rangeNm: 12, dsp: { ...baseSt.dsp, gain: 85, acSea: 65, acRain: 55 } },
    worldState: b.maritimeWorld,
    scenario: scen,
    visualAzimuthDeg: 30,
    nowMs: 2000,
  });
  assert.notEqual(inspectPixelCanvas(mainCanvas).frameHash, hBase);
  assert.notEqual(hashCanvasRect(mainCanvas, FAR2127_SCREEN_BOX_MAP.gain).hash, hGain0);
  assert.notEqual(hashCanvasRect(mainCanvas, FAR2127_SCREEN_BOX_MAP.ac_sea).hash, hSea0);
  assert.notEqual(hashCanvasRect(mainCanvas, FAR2127_SCREEN_BOX_MAP.ac_rain).hash, hRain0);
  assert.notEqual(hashCanvasRect(mainCanvas, FAR2127_SCREEN_BOX_MAP.range).hash, hRange0);
});

test("5. Menu 1-9 exact close restoration, Target List, ARPA/Trial E08 HDG/COG-SOG invariance & Trial OFF restoration", () => {
  const scen = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  let b = bootBridgeToTx(scen, { fastArpaAcq: true, ticks: 2 });
  const { mainCanvas, renderer } = makeRendererWithPixelMock();

  // T4-017 Menu 1-9 open -> Group 1 ECHO -> right-click x2 exact pixel restoration
  b = moveToBox(b, "menu", scen);
  renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 45, nowMs: 2000 });
  const preMenuHash = inspectPixelCanvas(mainCanvas).frameHash;

  b = sendDev(b, { kind: "press", control: "tb_left" }, scen);
  assert.equal(devState(b).menu.open, true);
  assert.equal(devState(b).menu.level, "root");
  renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 45, nowMs: 2000 });
  const menuRootHash = inspectPixelCanvas(mainCanvas).frameHash;
  assert.notEqual(menuRootHash, preMenuHash, "opening Menu 1-9 must change frameHash");

  b = sendDev(b, { kind: "keypad", control: "keypad", key: "1" }, scen);
  assert.equal(devState(b).menu.level, "group");
  assert.equal(devState(b).menu.groupIndex, 0);
  renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 45, nowMs: 2000 });
  const menuGroup1Hash = inspectPixelCanvas(mainCanvas).frameHash;
  assert.notEqual(menuGroup1Hash, menuRootHash, "entering Group 1 ECHO must change frameHash");

  // Also test all 9 menu groups + editing draft highlight without any NaN calls
  for (let gi = 0; gi < FAR2127_MAIN_MENU_TREE.length; gi++) {
    const editState = {
      ...devState(b),
      menu: { open: true, level: "group", groupIndex: gi, itemIndex: 0, editing: true, draftValue: "TEST" },
    };
    renderer.render({ state: editState, worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 45, nowMs: 2000 });
  }
  assert.equal(mainCanvas.tracker.invalidCalls.length, 0);

  // Close menu with 2 right-clicks -> exact restoration!
  b = sendDev(b, { kind: "press", control: "tb_right" }, scen);
  b = sendDev(b, { kind: "press", control: "tb_right" }, scen);
  assert.equal(devState(b).menu.open, false);
  renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 45, nowMs: 2000 });
  assert.equal(inspectPixelCanvas(mainCanvas).frameHash, preMenuHash, "closing Menu must restore exact pre-menu pixels");

  // Acquire ARPA target, open Target Data, toggle Target List
  b = sendDev(b, { kind: "press", control: "acq" }, scen);
  b = sendTick(b, 5, scen);
  assert.ok(probeFar2127(devState(b)).arpaCount >= 1, "ARPA target must be acquired");
  b = sendDev(b, { kind: "press", control: "target_data" }, scen);

  renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 45, nowMs: 7000 });
  const preTlHash = inspectPixelCanvas(mainCanvas).frameHash;
  b = sendDev(b, { kind: "press", control: "target_list" }, scen);
  assert.equal(devState(b).targetListOpen, true);
  renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 45, nowMs: 7000 });
  assert.notEqual(inspectPixelCanvas(mainCanvas).frameHash, preTlHash, "Target List overlay must change frameHash");
  b = sendDev(b, { kind: "press", control: "target_list" }, scen);
  assert.equal(devState(b).targetListOpen, false);
  renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 45, nowMs: 7000 });
  assert.equal(inspectPixelCanvas(mainCanvas).frameHash, preTlHash, "closing Target List must restore exact pixels");

  // T4-019 + E08: Hover trial box, activate STATIC & DYNAMIC Trial, verify HDG & COG/SOG invariance + OFF restoration
  b = moveToBox(b, "trial", scen);
  renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 45, nowMs: 7000 });
  const preTrialFull = inspectPixelCanvas(mainCanvas).frameHash;
  const trialBefore = hashCanvasRect(mainCanvas, FAR2127_SCREEN_BOX_MAP.trial);
  const hdgBefore = hashCanvasRect(mainCanvas, FAR2127_SCREEN_BOX_MAP.hdg);
  const cogSogBefore = hashCanvasRect(mainCanvas, FAR2127_SCREEN_BOX_MAP.cog_sog);

  // Left-click -> STATIC Trial + adjust trial course via wheel
  b = sendDev(b, { kind: "press", control: "tb_left" }, scen);
  b = sendDev(b, { kind: "rotate", control: "tb_wheel", steps: 6 }, scen);
  assert.equal(devState(b).arpaAis.trial.mode, "STATIC");
  mainCanvas.resetTracker();
  renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 45, nowMs: 7000 });
  const trialDuringStatic = hashCanvasRect(mainCanvas, FAR2127_SCREEN_BOX_MAP.trial);
  assert.notEqual(inspectPixelCanvas(mainCanvas).frameHash, preTrialFull, "Trial STATIC must update canvas");
  assert.notEqual(trialDuringStatic.hash, trialBefore.hash, "Trial box must activate visually");
  assert.ok(mainCanvas.tracker.texts.some(t => t.text === "T"), "flashing T symbol must appear on PPI");
  // E08 non-mutation
  assert.equal(hashCanvasRect(mainCanvas, FAR2127_SCREEN_BOX_MAP.hdg).hash, hdgBefore.hash, "E08: HDG box must be bit-identical during Trial STATIC");
  assert.equal(hashCanvasRect(mainCanvas, FAR2127_SCREEN_BOX_MAP.cog_sog).hash, cogSogBefore.hash, "E08: COG/SOG box must be bit-identical during Trial STATIC");

  // Left-click again -> DYNAMIC Trial
  b = sendDev(b, { kind: "press", control: "tb_left" }, scen);
  assert.equal(devState(b).arpaAis.trial.mode, "DYNAMIC");
  renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 45, nowMs: 7000 });
  assert.equal(hashCanvasRect(mainCanvas, FAR2127_SCREEN_BOX_MAP.hdg).hash, hdgBefore.hash, "E08: HDG box must be bit-identical during Trial DYNAMIC");
  assert.equal(hashCanvasRect(mainCanvas, FAR2127_SCREEN_BOX_MAP.cog_sog).hash, cogSogBefore.hash, "E08: COG/SOG box must be bit-identical during Trial DYNAMIC");

  // Right-click -> OFF Trial: must restore exact pre-trial OFF pixels on trial box!
  b = sendDev(b, { kind: "press", control: "tb_right" }, scen);
  assert.equal(devState(b).arpaAis.trial.mode, "OFF");
  renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 45, nowMs: 7000 });
  const trialAfterOff = hashCanvasRect(mainCanvas, FAR2127_SCREEN_BOX_MAP.trial);
  assert.equal(trialAfterOff.hash, trialBefore.hash, "T4-019: right-click Trial OFF must restore exact pre-trial OFF box pixels");
});

test("6. Dual-buffer REL/TRUE target trails stepping, eraseEpoch clear & range-change reset", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let b = bootBridgeToTx(scen, { ticks: 1 });
  const { mainCanvas, renderer } = makeRendererWithPixelMock();

  // Step 4 ticks with trails enabled (default 1m REL)
  for (let t = 0; t < 4; t++) {
    b = sendTick(b, 1, scen);
    renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 90, nowMs: (t + 2) * 1000 });
  }
  const mAfterTicks = renderer.getMetrics();
  assert.ok(mAfterTicks.trailSteps >= 4, "trail buffer must step on simTick advance");
  const withTrailsHash = inspectPixelCanvas(mainCanvas).frameHash;

  // Erase trails via eraseEpoch increment
  const erasedState = {
    ...devState(b),
    trails: { ...devState(b).trails, eraseEpoch: devState(b).trails.eraseEpoch + 1 },
  };
  renderer.render({ state: erasedState, worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 90, nowMs: 6000 });
  assert.equal(renderer.getMetrics().trailSteps, mAfterTicks.trailSteps + 1);

  // Switch to TRUE trails in NU mode & step again
  const trueTrailState = {
    ...erasedState,
    simTick: erasedState.simTick + 1,
    presentationMode: "NU",
    effectiveModes: { ...erasedState.effectiveModes, presentationMode: "NU", trailMode: "TRUE" },
    trails: { ...erasedState.trails, mode: "TRUE", effectiveMode: "TRUE", narrow: "NARROW1", osTrail: "1" },
  };
  renderer.render({ state: trueTrailState, worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 90, nowMs: 7000 });
  assert.notEqual(inspectPixelCanvas(mainCanvas).frameHash, withTrailsHash);

  // Turning trails OFF clears cleanly
  renderer.render({
    state: { ...trueTrailState, trails: { ...trueTrailState.trails, time: "OFF" } },
    worldState: b.maritimeWorld,
    scenario: scen,
    visualAzimuthDeg: 90,
    nowMs: 7000,
  });
  assert.equal(mainCanvas.tracker.invalidCalls.length, 0);
});

test("7. Exhaustive feature matrix: EBL/VRM/PI, Marks/OwnShip/HL-OFF, 100-TT/1000-AIS/Fusion, Zones, PM-31, SART, Watch Freeze & Self/Panel/LCD Tests", () => {
  const scen = FAR2127_SAR_SART_FAULTS_SCENARIO;
  let b = bootBridgeToTx(scen, { fastArpaAcq: true, ticks: 2 });
  const { mainCanvas, renderer } = makeRendererWithPixelMock();

  // HL OFF suppression verification (both HL OFF box & PPI heading line pixels)
  const normalSt = { ...devState(b), sternMark: true, hlOffHeld: false };
  const hlStrip = { x: 498, y: 120, w: 5, h: 350 };
  renderer.render({ state: normalSt, worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 10, nowMs: 2000 });
  const hashWithHl = inspectPixelCanvas(mainCanvas).frameHash;
  const hlLineWithHl = hashCanvasRect(mainCanvas, hlStrip).hash;
  renderer.render({ state: { ...normalSt, hlOffHeld: true }, worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 10, nowMs: 2000 });
  assert.notEqual(inspectPixelCanvas(mainCanvas).frameHash, hashWithHl, "HL OFF must update SXGA frameHash");
  assert.notEqual(hashCanvasRect(mainCanvas, hlStrip).hash, hlLineWithHl, "HL OFF must hide heading line inside PPI");

  // PM-31 normal vs pmDegraded (-10 dB visibly shrinks PM-31 arc!)
  const pmNormalSt = {
    ...devState(b),
    pm31: { active: true, degraded: false, arcLevel: 0.9 },
    fixtures: { ...devState(b).fixtures, pmDegraded: false },
  };
  renderer.render({ state: pmNormalSt, worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 180, nowMs: 2000 });
  const pmNormalHash = inspectPixelCanvas(mainCanvas).frameHash;
  const pmDegSt = {
    ...pmNormalSt,
    pm31: { active: true, degraded: true, arcLevel: 0.3 },
    fixtures: { ...pmNormalSt.fixtures, pmDegraded: true },
  };
  renderer.render({ state: pmDegSt, worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 180, nowMs: 2000 });
  assert.notEqual(inspectPixelCanvas(mainCanvas).frameHash, pmNormalHash, "PM-31 degraded (-10 dB) must visibly alter PPI");

  // SART 12-dot mode
  const sartSt = {
    ...devState(b),
    dsp: { ...devState(b).dsp, sartMode: true },
    fixtures: { ...devState(b).fixtures, sartBeaconActive: true },
  };
  renderer.render({ state: sartSt, worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 120, nowMs: 2000 });
  assert.equal(mainCanvas.tracker.invalidCalls.length, 0);

  // Build high-density stress state: 100 ARPA TT + 1000 AIS + [FUSION] + AZ1/AZ2 + GUARD 1/2 (North wrap & 360°)
  // + EBL1/2 + EBL Offset + VRM1/2 + PI1 (6 lines) + all 5 Mark types + Own-Ship SCALED + Anchor Watch dragging + Watch 0:00 freeze
  const arpa100 = [];
  for (let i = 0; i < 100; i++) {
    const ang = (i * 3.6) * (Math.PI / 180);
    const rng = 0.5 + (i % 10) * 0.48;
    const dxNm = rng * Math.sin(ang);
    const dyNm = rng * Math.cos(ang);
    arpa100.push({
      targetNumber: i + 1,
      targetId: `T${String(i + 1).padStart(2, "0")}`,
      name: `VESSEL ${i + 1}`,
      status: i === 0 ? "acquiring" : (i === 1 ? "lost" : "tracking"),
      acquisitionType: i % 2 === 0 ? "M" : "A",
      azZoneId: i % 2 === 1 ? "AZ1" : null,
      referenceTarget: i === 2,
      dangerous: i === 3,
      fused: i === 4 || i === 5,
      fusedWithMmsi: i === 4 ? "574900004" : (i === 5 ? "574900005" : null),
      dxNm,
      dyNm,
      rangeNm: rng,
      bearingDeg: (i * 3.6) % 360,
      relBearingDeg: ((i * 3.6) % 360) - 180,
      cogDeg: (i * 11) % 360,
      sogKn: 10 + (i % 8),
      cpaNm: i === 3 ? 0.2 : 2.5,
      tcpaMin: i === 3 ? 4.5 : 15,
      bcrNm: 0.4,
      bctMin: 6.0,
      vector: {
        mode: i % 2 === 0 ? "REL" : "TRUE",
        timeMin: 6,
        visible: true,
        startDxNm: dxNm,
        startDyNm: dyNm,
        endDxNm: dxNm + 0.35 * Math.cos(ang),
        endDyNm: dyNm - 0.35 * Math.sin(ang),
      },
      pastPositions: [
        { simTick: 1, dxNm: dxNm - 0.08, dyNm: dyNm - 0.08 },
        { simTick: 2, dxNm: dxNm - 0.04, dyNm: dyNm - 0.04 },
      ],
    });
  }

  const ais1000 = [];
  for (let i = 0; i < 1000; i++) {
    const ang = (i * 1.37) * (Math.PI / 180);
    const rng = 0.25 + (i % 50) * 0.11;
    const dxNm = rng * Math.sin(ang);
    const dyNm = rng * Math.cos(ang);
    const stateName = i === 0 ? "DANGEROUS" : (i === 1 ? "SELECTED" : (i === 2 ? "LOST" : (i < 20 ? "ACTIVATED" : "SLEEPING")));
    ais1000.push({
      mmsi: `5749${String(i).padStart(5, "0")}`,
      name: `AIS SHIP ${i}`,
      callSign: `3W${i}`,
      destination: "VUNG TAU",
      lengthM: 185,
      beamM: 28,
      dxNm,
      dyNm,
      rangeNm: rng,
      bearingDeg: (i * 1.37) % 360,
      relBearingDeg: 0,
      sogKn: 12,
      cogDeg: (i * 7) % 360,
      hdgDeg: (i * 7) % 360,
      rotDegPerMin: i % 2 === 0 ? 8 : -8,
      cpaNm: i === 0 ? 0.3 : 3.0,
      tcpaMin: i === 0 ? 5.0 : 20,
      bcrNm: 0.5,
      bctMin: 7.0,
      aisState: stateName,
      activated: stateName !== "SLEEPING",
      selected: stateName === "SELECTED",
      dangerous: stateName === "DANGEROUS",
      lost: stateName === "LOST",
      scaledOutline: i < 5,
      fused: i === 4 || i === 5,
      fusedWithTargetId: i === 4 ? "T05" : (i === 5 ? "T06" : null),
      vector: {
        mode: "TRUE",
        timeMin: 6,
        visible: stateName !== "SLEEPING",
        startDxNm: dxNm,
        startDyNm: dyNm,
        endDxNm: dxNm + 0.2,
        endDyNm: dyNm + 0.2,
      },
      pastPositions: i === 1 ? [{ simTick: 1, dxNm: dxNm - 0.1, dyNm: dyNm - 0.1 }] : [],
    });
  }

  const stressBase = devState(b);
  const stressState = {
    ...stressBase,
    rangeNm: 1.5,
    ownShipMark: "SCALED",
    sternMark: true,
    cursor: { ...stressBase.cursor, xPx: 540, yPx: 420, region: "ppi", size: "LARGE" },
    ebl1: { ...stressBase.ebl1, active: true, deg: 35, ref: "T" },
    ebl2: { ...stressBase.ebl2, active: true, deg: 215, ref: "R" },
    eblOffset: {
      active: true,
      eblSlot: 1,
      ref: "SEA",
      originXFrac: 0.15,
      originYFrac: -0.15,
      originRangeNm: 0.4,
      originBearingDeg: 45,
      originLat: null,
      originLon: null,
      linkedVrmSlot: 1,
      measuredBearingDeg: 35,
      measuredRangeNm: 0.7,
    },
    vrm1: { active: true, nm: 0.7, unit: "NM" },
    vrm2: { active: true, nm: 1.1, unit: "km" },
    pi: {
      ...stressBase.pi,
      activeSet: "PI1",
      lineCount: 6,
      sets: {
        ...stressBase.pi.sets,
        PI1: { enabled: true, bearingDeg: 72, bearingRef: "T", intervalNm: 0.25, lengthNm: 1.2, truncate: true },
      },
    },
    marks: [
      { id: "M01", type: "cross", mode: "SEA", rangeNm: 0.4, bearingDeg: 20, xFrac: 0.1, yFrac: -0.2 },
      { id: "M02", type: "circle", mode: "GND", rangeNm: 0.6, bearingDeg: 110, lat: 10.355, lon: 107.01 },
      { id: "M03", type: "square", mode: "SEA", rangeNm: 0.8, bearingDeg: 200 },
      { id: "M04", type: "danger", mode: "SEA", rangeNm: 0.5, bearingDeg: 280 },
      { id: "M05", type: "anchorage", mode: "SEA", rangeNm: 0.9, bearingDeg: 330 },
    ],
    arpaAis: {
      ...stressBase.arpaAis,
      arpaTargets: arpa100,
      targetDataSlots: ["T04", "T05", "574900001"],
      az1: { id: "AZ1", enabled: true, innerNm: 0.4, outerNm: 0.9, startBrgDeg: 350, endBrgDeg: 10, bearingRef: "R", fullCircle: false },
      az2: { id: "AZ2", enabled: true, innerNm: 0.9, outerNm: 1.3, startBrgDeg: 0, endBrgDeg: 360, bearingRef: "T", fullCircle: true },
      guard1: { ...stressBase.arpaAis.guard1, mode: "IN", innerNm: 0.3, outerNm: 0.7, startBrgDeg: 350, endBrgDeg: 20, bearingRef: "R", fullCircle: false, triggered: true },
      guard2: { ...stressBase.arpaAis.guard2, mode: "OUT", innerNm: 0.8, outerNm: 1.2, startBrgDeg: 0, endBrgDeg: 360, bearingRef: "R", fullCircle: true, triggered: false },
      ais: { ...stressBase.arpaAis.ais, displayMode: "ALL", displayedCount: 1000, noCpaTcpaWarning: true, targets: ais1000 },
      fusion: { ...stressBase.arpaAis.fusion, enabled: true, priority: "TT" },
      watchAlarm: { intervalMin: 6, enabled: true, remainingSec: 0, expired: true, color: "red", frozen: true, displayFrozen: true, acked: false },
      anchorWatch: { enabled: true, dropLat: 10.35, dropLon: 107.0, radiusNm: 0.25, radiusM: 463, driftNm: 0.3, driftM: 555, driftBearingDeg: 90, dragging: true, acked: false },
    },
  };

  // Render TT-priority fusion + AIS-priority fusion + navData pages 0/1/2 + all 3 PI counts (2/3/6) + Own-Ship OFF/MIN/SCALED
  for (const priority of ["TT", "AIS"]) {
    for (const navPage of [0, 1, 2]) {
      mainCanvas.resetTracker();
      renderer.render({
        state: {
          ...stressState,
          navDataPage: navPage,
          pi: { ...stressState.pi, lineCount: navPage === 0 ? 2 : (navPage === 1 ? 3 : 6) },
          ownShipMark: navPage === 0 ? "OFF" : (navPage === 1 ? "MIN" : "SCALED"),
          arpaAis: { ...stressState.arpaAis, fusion: { ...stressState.arpaAis.fusion, priority } },
        },
        worldState: b.maritimeWorld,
        scenario: scen,
        visualAzimuthDeg: 110,
        nowMs: 1000,
      });
      assert.equal(mainCanvas.tracker.invalidCalls.length, 0, `stress render (fusion=${priority}, navPage=${navPage}) must have 0 invalid calls`);
      assert.ok(mainCanvas.tracker.texts.some(t => t.text === "WATCH 0:00"), "watch freeze must render red 0:00");
      assert.ok(mainCanvas.tracker.texts.some(t => t.text.includes("NO CPA/TCPA FOR AIS")), "AIS CPA warning must appear");
    }
  }

  // All 18 Non-IMO ranges render cleanly with 0 invalid calls
  for (const rEntry of FAR2127_RANGES_NON_IMO) {
    renderer.render({
      state: { ...devState(b), rangeSet: "NON_IMO", rangeNm: rEntry.nm, pulseLength: rEntry.defaultPulse },
      worldState: b.maritimeWorld,
      scenario: scen,
      visualAzimuthDeg: 60,
      nowMs: 2000,
    });
  }
  assert.equal(mainCanvas.tracker.invalidCalls.length, 0);

  // Diagnostic modes: self-test, panel-test, confirm-factory-reset (NO vs YES), and ALL 6 lcd-test patterns!
  for (const modeCfg of [
    { mode: "self-test", status: "PASS", cpuOk: true, romOk: true, ramOk: true, nmeaOk: true },
    { mode: "self-test", status: "FAULT", cpuOk: true, romOk: false, ramOk: true, nmeaOk: false },
    { mode: "panel-test", lastControl: "range_plus", pressCount: 7 },
    { mode: "confirm-factory-reset", confirmReset: false },
    { mode: "confirm-factory-reset", confirmReset: true },
  ]) {
    mainCanvas.resetTracker();
    renderer.render({
      state: { ...devState(b), selfTest: { ...devState(b).selfTest, ...modeCfg } },
      worldState: b.maritimeWorld,
      scenario: scen,
      nowMs: 2000,
    });
    assert.equal(mainCanvas.tracker.invalidCalls.length, 0);
    assert.ok(mainCanvas.tracker.drawCalls > 10);
  }

  const lcdHashes = new Set();
  for (let p = 0; p < 6; p++) {
    mainCanvas.resetTracker();
    renderer.render({
      state: { ...devState(b), selfTest: { ...devState(b).selfTest, mode: "lcd-test", lcdPatternIndex: p } },
      worldState: b.maritimeWorld,
      scenario: scen,
      nowMs: 2000,
    });
    assert.equal(mainCanvas.tracker.invalidCalls.length, 0);
    lcdHashes.add(inspectPixelCanvas(mainCanvas).frameHash);
  }
  assert.equal(lcdHashes.size, 6, "all 6 LCD test patterns (0..5) must render 6 distinct frames");
});

test("8. Adversarial/degenerate inputs, vector-spoke & headless null-offscreen fallbacks, and performance sanity", () => {
  const scen = FAR2127_SAR_SART_FAULTS_SCENARIO;
  const b = bootBridgeToTx(scen);

  // All 14 sensor/HW faults simultaneously + null worldState/scenario + NaN azimuth + Infinity nowMs + invalid rangeNm
  const { mainCanvas, renderer } = makeRendererWithPixelMock();
  const toxicState = {
    ...devState(b),
    rangeNm: 0,
    ownshipSnapshot: { lat: null, lon: null, hdgDeg: NaN, cogDeg: null, sogKn: null, stwKn: null, depthM: null, waterTempC: null },
    effectiveModes: {
      ...devState(b).effectiveModes,
      hdgValid: false,
      spdValid: false,
      gpsValid: false,
      presentationMode: "HU",
      motionMode: "RM",
    },
    fixtures: {
      ...devState(b).fixtures,
      headingSensorFault: true,
      speedSensorFault: true,
      gpsSensorFault: true,
      aisFeedFault: true,
      pmDegraded: true,
      triggerFault: true,
      videoFault: true,
      azimuthFault: true,
      headlineFault: true,
    },
  };
  renderer.render({ state: toxicState, worldState: null, scenario: null, visualAzimuthDeg: NaN, nowMs: Infinity });
  assert.equal(mainCanvas.tracker.invalidCalls.length, 0, "degenerate inputs must produce 0 invalid Canvas 2D calls");

  // Spoke fallback via forceSpokeFallback: true
  const spokeMock = makeRendererWithPixelMock({ forceSpokeFallback: true });
  spokeMock.renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 35, nowMs: 1000 });
  assert.equal(spokeMock.renderer.getMetrics().rasterMode, "spokes");
  assert.equal(spokeMock.mainCanvas.tracker.invalidCalls.length, 0);
  const spokeOracle = inspectPixelCanvas(spokeMock.mainCanvas);
  assert.ok(spokeOracle.ppiCircleNonBg >= 400, `spoke fallback ppiCircleNonBg=${spokeOracle.ppiCircleNonBg}`);
  assert.ok(spokeOracle.sidebarNonBg >= 200, `spoke fallback sidebarNonBg=${spokeOracle.sidebarNonBg}`);

  // Automatic fallback when createImageData/putImageData unavailable
  const noImgCanvas = createPixelCanvasMock(SXGA_WIDTH, SXGA_HEIGHT, { withImageData: false });
  const noImgRenderer = createFar2127PpiRenderer(noImgCanvas, {
    createOffscreenCanvas: (w, h) => createPixelCanvasMock(w, h, { withImageData: false }),
  });
  noImgRenderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 60, nowMs: 1000 });
  assert.equal(noImgRenderer.getMetrics().rasterMode, "spokes");
  assert.equal(noImgCanvas.tracker.invalidCalls.length, 0);

  // Automatic fallback when offscreen canvas returns null context AND no document/OffscreenCanvas in Node
  const nullOffCanvas = createPixelCanvasMock(SXGA_WIDTH, SXGA_HEIGHT);
  const nullOffRenderer = createFar2127PpiRenderer(nullOffCanvas, {
    createOffscreenCanvas: () => ({ getContext: () => null }),
  });
  nullOffRenderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 90, nowMs: 1000 });
  assert.equal(nullOffRenderer.getMetrics().rasterMode, "spokes");
  assert.equal(nullOffCanvas.tracker.invalidCalls.length, 0);
  assert.ok(nullOffCanvas.tracker.drawCalls > 100);

  // resetBuffers works cleanly
  renderer.resetBuffers();
  renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 15, nowMs: 2000 });
  assert.equal(mainCanvas.tracker.invalidCalls.length, 0);

  // Performance sanity: steady-state 860x860 RGBA rasterization with cached LUT
  const echo = evaluateFar2127PolarEchoGrid({
    worldState: b.maritimeWorld,
    scenario: scen,
    radarState: buildFar2127RadarSignalState(devState(b)),
    seed: scen.seed,
    simTick: 2,
  });
  const trail = stepFar2127Trails({ currentGrid: echo.grid, trailTime: "1m", simTick: 2, rangeNm: 6 });
  const lut = buildFar2127PolarToCartesianLut({ radius: 430, screenUpTrueDeg: 90 });
  const outRgba = new Uint8ClampedArray(860 * 860 * 4);
  const outBinColors = new Uint32Array(360 * 200);
  // Warm up JIT
  for (let i = 0; i < 3; i++) {
    rasterizeFar2127PolarToRgba({ lut, echoGrid: echo.grid, trailGrid: trail, sweepTrueDeg: i * 10, noiseFloor: 14, outRgba, outBinColors });
  }
  const t0 = performance.now();
  const runs = 15;
  for (let i = 0; i < runs; i++) {
    rasterizeFar2127PolarToRgba({ lut, echoGrid: echo.grid, trailGrid: trail, sweepTrueDeg: i * 24, noiseFloor: 14, outRgba, outBinColors });
  }
  const avgMs = (performance.now() - t0) / runs;
  assert.ok(avgMs < 25, `860x860 rasterize avg=${avgMs.toFixed(2)}ms exceeded 25ms sanity budget`);
});

test("9. Static security, device isolation, zero banned tokens (even in comments) & runtime asset policy", async () => {
  const rendererPath = path.join(REPO_ROOT, "web", "far2127", "ppi-renderer.mjs");
  const stat = fs.statSync(rendererPath);
  assert.equal(stat.isFile(), true);
  assert.ok(stat.size < 4_000_000, `file size ${stat.size} must be << 4 MB`);

  // Verify raw Node top-level import succeeded with no global document/window
  assert.equal(typeof globalThis.document, "undefined");
  assert.equal(typeof globalThis.window, "undefined");

  const src = fs.readFileSync(rendererPath, "utf8");

  // Strictly forbidden tokens ANYWHERE in source (code, strings, or comments!)
  const bannedPatterns = [
    /\bimport\.meta\b/,
    /\beval\b/,
    /\bFunction\b/,
    /\binnerHTML\b/,
    /\bouterHTML\b/,
    /\binsertAdjacentHTML\b/,
    /\bdocument\.write\b/,
    /\bfetch\b/,
    /\bXMLHttpRequest\b/,
    /\bWebSocket\b/,
    /\bEventSource\b/,
    /navigator\.(?:serial|usb|bluetooth)\b/,
    /https?:\/\//i,
    /\bnew\s+Worker\b/,
    /\bnode:/,
    /\bDate\.now\b/,
    /\bperformance\.now\b/,
    /\bMath\.random\b/,
    /\bfcv588\b/i,
    /\bmdc2060\b/i,
  ];
  for (const rx of bannedPatterns) {
    assert.doesNotMatch(src, rx, `web/far2127/ppi-renderer.mjs must NOT contain ${rx}`);
  }

  // Mandatory static integration patterns (T1-056 & T1-188)
  assert.match(src, /FAR2127_SCREEN_GEOMETRY/);
  assert.match(src, /FAR2127_SCREEN_BOXES/);
  assert.match(src, /radar-signal\.mjs/);
  assert.match(src, /evaluateFar2127PolarEchoGrid/);
  assert.match(src, /stepFar2127Trails/);
  assert.match(src, /createElement\s*\(\s*["']canvas["']\s*\)/);
  assert.match(src, /OffscreenCanvas/);

  // Public runtime asset audit
  const audit = await auditPublicRuntimeAssets(REPO_ROOT);
  assert.equal(audit.status, "PASS");
  assert.ok(Array.isArray(audit.paths));
  assert.ok(audit.paths.includes("web/far2127/ppi-renderer.mjs"), "ppi-renderer.mjs must pass auditPublicRuntimeAssets");
});

test("10. FIX-1 (headingSensorFault Marks & EBL Offset + xFrac/yFrac transform) & FIX-2 (LUT azimuth bin centering)", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let b = bootBridgeToTx(scen, { ticks: 1 });
  // Set physical ship heading 120 deg via instructor helm override, then inject headingSensorFault
  b = sendDev(b, { kind: "analog", control: "inst_helm", value: 120 }, scen);
  b = sendDev(b, { kind: "training-fixture", fixture: "headingSensorFault", enabled: true }, scen);
  b = sendTick(b, 1, scen);
  assert.equal(devState(b).effectiveModes.hdgValid, false);

  // Move cursor inside PPI to (640, 412) and drop a user mark
  const markX = 640;
  const markY = 412;
  b = sendDev(b, { kind: "touch", control: "trackball", x: markX, y: markY, phase: "move" }, scen);
  b = sendDev(b, { kind: "press", control: "enter_mark" }, scen);

  // Move cursor to (590, 370) and enable EBL Offset
  const ofsX = 590;
  const ofsY = 370;
  b = sendDev(b, { kind: "touch", control: "trackball", x: ofsX, y: ofsY, phase: "move" }, scen);
  b = sendDev(b, { kind: "press", control: "ebl_offset" }, scen);
  assert.equal(devState(b).eblOffset.active, true);

  const { mainCanvas, renderer } = makeRendererWithPixelMock();
  renderer.render({
    state: devState(b),
    worldState: b.maritimeWorld,
    scenario: scen,
    visualAzimuthDeg: 0,
    nowMs: 1000,
  });
  assert.equal(mainCanvas.tracker.invalidCalls.length, 0);

  // Mark M01 label is drawn at (pt.xPx + 10, pt.yPx) — must land right at cursor (NOT rotated -120 deg!)
  const m01Text = mainCanvas.tracker.texts.find(t => t.text === "M01");
  assert.ok(m01Text, "M01 user mark must be drawn under headingSensorFault");
  assert.ok(Math.abs((m01Text.x - 10) - markX) <= 2.5, `M01 x=${m01Text.x - 10} expected ~${markX}`);
  assert.ok(Math.abs(m01Text.y - markY) <= 2.5, `M01 y=${m01Text.y} expected ~${markY}`);

  // EBL offset reticle circle (r = 5.5) must land right at (ofsX, ofsY)
  const ofsArc = mainCanvas.tracker.arcs.find(a => Math.abs(a.r - 5.5) < 0.01);
  assert.ok(ofsArc, "EBL offset origin reticle arc must be drawn under headingSensorFault");
  assert.ok(Math.abs(ofsArc.x - ofsX) <= 2.5, `EBL offset x=${ofsArc.x} expected ~${ofsX}`);
  assert.ok(Math.abs(ofsArc.y - ofsY) <= 2.5, `EBL offset y=${ofsArc.y} expected ~${ofsY}`);

  // FIX-1b: (xFrac, yFrac) fallback must respect offCenter AND 2x ZOOM
  const baseTx = devState(b);
  const offFracState = {
    ...baseTx,
    offCenter: { active: true, xFrac: 0.3, yFrac: -0.2 },
    zoom: { active: false, factor: 1, xFrac: 0, yFrac: 0 },
    marks: [{ id: "MF1", type: "cross", mode: "SEA", xFrac: 0.1, yFrac: -0.1 }],
    eblOffset: { active: true, eblSlot: 1, linkedVrmSlot: 1, ref: "SEA", originXFrac: -0.1, originYFrac: 0.1 },
  };
  mainCanvas.resetTracker();
  renderer.render({ state: offFracState, worldState: b.maritimeWorld, scenario: scen, nowMs: 1000 });
  const mf1Off = mainCanvas.tracker.texts.find(t => t.text === "MF1");
  assert.ok(mf1Off);
  // Expected: sx = rx + originXFrac = 0.4 -> xPx = 500 + 0.4*430 = 672; sy = -0.3 -> yPx = 512 - 0.3*430 = 383
  assert.ok(Math.abs((mf1Off.x - 10) - (500 + 0.4 * 430)) <= 1.5, "xFrac fallback must apply offCenter X");
  assert.ok(Math.abs(mf1Off.y - (512 - 0.3 * 430)) <= 1.5, "yFrac fallback must apply offCenter Y");

  const zoomFracState = {
    ...offFracState,
    offCenter: { active: false, xFrac: 0, yFrac: 0 },
    zoom: { active: true, factor: 2, xFrac: 0.1, yFrac: -0.1 },
    marks: [{ id: "MF2", type: "cross", mode: "SEA", xFrac: 0.25, yFrac: -0.2 }],
  };
  mainCanvas.resetTracker();
  renderer.render({ state: zoomFracState, worldState: b.maritimeWorld, scenario: scen, nowMs: 1000 });
  const mf2Zoom = mainCanvas.tracker.texts.find(t => t.text === "MF2");
  assert.ok(mf2Zoom);
  // Expected: sx = (0.25 - 0.1)*2 = 0.3 -> xPx = 500 + 0.3*430 = 629; sy = (-0.2 - (-0.1))*2 = -0.2 -> yPx = 512 - 0.2*430 = 426
  assert.ok(Math.abs((mf2Zoom.x - 10) - (500 + 0.3 * 430)) <= 1.5, "xFrac fallback must apply 2x ZOOM X");
  assert.ok(Math.abs(mf2Zoom.y - (512 - 0.2 * 430)) <= 1.5, "yFrac fallback must apply 2x ZOOM Y");

  // FIX-2: LUT azimuth bin centering (+0.5 rounding with wrap to bin 0)
  const lut360 = buildFar2127PolarToCartesianLut({ radius: 430, bearingBins: 360, rangeBins: 200, screenUpTrueDeg: 0 });
  // (px = 429, py = 215): dx = -1, dy = -215 -> trueBrg = 359.73 deg -> MUST map to az = 0 (centered at 0 deg), NOT 359!
  const leftNorthBin = lut360.lut[215 * 860 + 429];
  const rightNorthBin = lut360.lut[215 * 860 + 431];
  assert.equal(Math.floor(leftNorthBin / 200), 0, "359.73 deg must map to centered azimuth bin 0");
  assert.equal(Math.floor(rightNorthBin / 200), 0, "0.27 deg must map to centered azimuth bin 0");

  // Coarse 36-bin LUT (10 deg/bin): 358 deg and 2 deg both lie within [-5 deg, +5 deg) of bin 0
  const lut36 = buildFar2127PolarToCartesianLut({ radius: 200, bearingBins: 36, rangeBins: 100, screenUpTrueDeg: 0 });
  const rMid = 100;
  for (const testDeg of [358, 0, 2]) {
    const rad = testDeg * (Math.PI / 180);
    const px = Math.round(200 + rMid * Math.sin(rad));
    const py = Math.round(200 - rMid * Math.cos(rad));
    const az = Math.floor(lut36.lut[py * 400 + px] / 100);
    assert.equal(az, 0, `36-bin LUT at ${testDeg} deg must center on az=0`);
  }
});

test("11. FIX-3 (E05 speedSensorFault & invalid REF), FIX-4 (fail-closed TT kinematics & astern BCR) & FIX-5 ([FUSION] danger preservation)", () => {
  const scen = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  let b = bootBridgeToTx(scen, { fastArpaAcq: true, ticks: 2 });
  const pal = FAR2127_COLOR_PALETTES["DAY-GRY"];
  const { mainCanvas, renderer } = makeRendererWithPixelMock();

  // FIX-3a: speedSensorFault with operator speedSource === "LOG" (even while effectiveModes.speedSource === "MAN")
  b = sendDev(b, { kind: "training-fixture", fixture: "speedSensorFault", enabled: true }, scen);
  b = sendTick(b, 1, scen);
  const spdFaultState = devState(b);
  assert.equal(spdFaultState.speedSource, "LOG");
  assert.equal(spdFaultState.effectiveModes.spdValid, false);

  mainCanvas.resetTracker();
  renderer.render({ state: spdFaultState, worldState: b.maritimeWorld, scenario: scen, nowMs: 1000 });
  const spdBox = FAR2127_SCREEN_BOX_MAP.spd;
  const spdTexts = mainCanvas.tracker.texts.filter(
    t => t.x >= spdBox.x && t.x <= spdBox.x + spdBox.w && t.y >= spdBox.y && t.y <= spdBox.y + spdBox.h
  );
  assert.ok(spdTexts.some(t => t.text === "SPD LOG" && t.fillStyle === pal.dangerColor), "E05: spd box must show SPD LOG in dangerColor");
  assert.ok(spdTexts.some(t => t.text === "---.-kn" && t.fillStyle === pal.dangerColor), "E05: spd box must show ---.-kn in dangerColor");
  assert.ok(
    mainCanvas.tracker.strokeRects.some(
      r => Math.abs(r.x - (spdBox.x + 0.5)) < 1 && Math.abs(r.y - (spdBox.y + 0.5)) < 1 && r.strokeStyle === pal.dangerColor
    ),
    "E05: spd box border must be red dangerColor"
  );

  // FIX-3b: Invalid REF speed source -> red fault + "---.-kn"
  mainCanvas.resetTracker();
  renderer.render({
    state: {
      ...spdFaultState,
      speedSource: "REF",
      effectiveModes: { ...spdFaultState.effectiveModes, spdValid: true },
      arpaAis: { ...spdFaultState.arpaAis, refSolution: { valid: false, sogKn: 0 } },
    },
    worldState: b.maritimeWorld,
    scenario: scen,
    nowMs: 1000,
  });
  const refSpdTexts = mainCanvas.tracker.texts.filter(
    t => t.x >= spdBox.x && t.x <= spdBox.x + spdBox.w && t.y >= spdBox.y && t.y <= spdBox.y + spdBox.h
  );
  assert.ok(refSpdTexts.some(t => t.text === "SPD REF" && t.fillStyle === pal.dangerColor));
  assert.ok(refSpdTexts.some(t => t.text === "---.-kn" && t.fillStyle === pal.dangerColor));

  // FIX-4: Target Data Slot fail-closed kinematics (acquiring, tracking under fault, lost) & negative astern BCR sign
  const kinState = {
    ...devState(b),
    effectiveModes: { ...devState(b).effectiveModes, hdgValid: false, spdValid: false },
    arpaAis: {
      ...devState(b).arpaAis,
      targetDataSlots: ["T01", "T02", "T03"],
      arpaTargets: [
        {
          targetNumber: 1,
          targetId: "T01",
          status: "acquiring",
          acquisitionType: "M",
          dxNm: 1,
          dyNm: 1,
          rangeNm: 1.4,
          bearingDeg: null,
          relBearingDeg: 45,
          courseRef: "R",
          cogDeg: null,
          sogKn: null,
          trueCogDeg: 210,
          trueSogKn: 14.5,
          relCourseDeg: 300,
          relSpeedKn: 9.0,
          cpaNm: null,
          tcpaMin: null,
          bcrNm: null,
          bctMin: null,
        },
        {
          targetNumber: 2,
          targetId: "T02",
          status: "tracking",
          acquisitionType: "M",
          dxNm: 2,
          dyNm: 1,
          rangeNm: 2.2,
          bearingDeg: null,
          relBearingDeg: 63,
          courseRef: "R",
          cogDeg: null,
          sogKn: null,
          trueCogDeg: 185,
          trueSogKn: 16.0,
          relCourseDeg: 312.4,
          relSpeedKn: 8.2,
          cpaNm: 0.4,
          tcpaMin: 7.5,
          bcrNm: -0.45,
          bctMin: 5.0,
        },
        {
          targetNumber: 3,
          targetId: "T03",
          status: "lost",
          acquisitionType: "M",
          dxNm: -1,
          dyNm: 2,
          rangeNm: 2.2,
          bearingDeg: null,
          relBearingDeg: -26,
          courseRef: "R",
          cogDeg: null,
          sogKn: null,
          trueCogDeg: 90,
          trueSogKn: 11.0,
          relCourseDeg: 120,
          relSpeedKn: 5.0,
          cpaNm: null,
          tcpaMin: null,
          bcrNm: null,
          bctMin: null,
        },
      ],
    },
  };
  mainCanvas.resetTracker();
  renderer.render({ state: kinState, worldState: b.maritimeWorld, scenario: scen, nowMs: 1000 });
  const getBoxTexts = id => {
    const bx = FAR2127_SCREEN_BOX_MAP[id];
    return mainCanvas.tracker.texts
      .filter(t => t.x >= bx.x && t.x <= bx.x + bx.w && t.y >= bx.y && t.y <= bx.y + bx.h)
      .map(t => t.text);
  };
  const slot1 = getBoxTexts("target_data_1");
  assert.ok(slot1.includes("---.-°") && slot1.includes("--.- kn"), `acquiring slot must hide kinematics: ${slot1}`);
  assert.ok(!slot1.some(s => s.includes("210") || s.includes("14.5")), `acquiring slot leaked trueCog/trueSog: ${slot1}`);

  const slot2 = getBoxTexts("target_data_2");
  assert.ok(slot2.includes("312.4°R") && slot2.includes("8.2 kn"), `faulted tracking slot must display relCourse/relSpeed: ${slot2}`);
  assert.ok(!slot2.some(s => s.includes("185") || s.includes("16.0")), `faulted tracking slot leaked trueCog/trueSog: ${slot2}`);
  assert.ok(slot2.some(s => s.startsWith("-0.45")), `astern negative BCR must retain minus sign: ${slot2}`);

  const slot3 = getBoxTexts("target_data_3");
  assert.ok(slot3.includes("---.-°") && slot3.includes("--.- kn"), `lost slot must hide kinematics: ${slot3}`);
  assert.ok(!slot3.some(s => s.includes("090") || s.includes("11.0")), `lost slot leaked trueCog/trueSog: ${slot3}`);

  // FIX-5: [FUSION] red danger preservation across BOTH partners & fusion.pairs (PPI + Target List + Target Data Slot)
  const makeFusionState = (priority, ttDanger, aisDanger, pairDanger) => ({
    ...devState(b),
    targetListOpen: true,
    arpaAis: {
      ...devState(b).arpaAis,
      targetDataSlots: [priority === "AIS" ? "574000111" : "T01", null, null],
      fusion: {
        enabled: true,
        priority,
        pairs: [{ targetId: "T01", mmsi: "574000111", dangerous: pairDanger }],
      },
      arpaTargets: [
        {
          targetNumber: 1,
          targetId: "T01",
          status: "tracking",
          dxNm: 1.5,
          dyNm: 1.5,
          rangeNm: 2.12,
          bearingDeg: 45,
          courseRef: "T",
          cogDeg: 225,
          sogKn: 14,
          cpaNm: 0.1,
          tcpaMin: 4,
          dangerous: ttDanger,
          fused: true,
          fusedWithMmsi: "574000111",
        },
      ],
      ais: {
        ...devState(b).arpaAis.ais,
        displayMode: "ALL",
        displayedCount: 1,
        targets: [
          {
            mmsi: "574000111",
            name: "DANGER PARTNER",
            dxNm: 1.5,
            dyNm: 1.5,
            rangeNm: 2.12,
            bearingDeg: 45,
            cogDeg: 225,
            sogKn: 14,
            hdgDeg: 225,
            cpaNm: 0.1,
            tcpaMin: 4,
            aisState: aisDanger ? "DANGEROUS" : "ACTIVATED",
            activated: true,
            dangerous: aisDanger,
            fused: true,
            fusedWithTargetId: "T01",
          },
        ],
      },
    },
  });

  for (const [label, st] of [
    ["AIS priority w/ TT dangerous", makeFusionState("AIS", true, false, false)],
    ["TT priority w/ AIS dangerous", makeFusionState("TT", false, true, false)],
    ["AIS priority w/ fusion.pairs dangerous only", makeFusionState("AIS", false, false, true)],
  ]) {
    mainCanvas.resetTracker();
    renderer.render({ state: st, worldState: b.maritimeWorld, scenario: scen, nowMs: 1000 });
    const fusionTag = mainCanvas.tracker.texts.find(t => t.text.includes("[FUSION]"));
    assert.ok(fusionTag, `${label}: [FUSION] tag must render on PPI`);
    assert.equal(fusionTag.fillStyle, pal.dangerColor, `${label}: PPI [FUSION] symbol/tag must preserve dangerColor`);
    const listRow = mainCanvas.tracker.texts.find(
      t => t.x >= 940 && t.y >= 470 && t.y <= 790 && (t.text.includes("T01*") || t.text.includes("A:00111*"))
    );
    assert.ok(listRow, `${label}: Target List row must render`);
    assert.equal(listRow.fillStyle, pal.dangerColor, `${label}: Target List fused row must preserve dangerColor`);

    // Also verify Target Data Slot (when targetListOpen === false) preserves dangerColor
    mainCanvas.resetTracker();
    renderer.render({ state: { ...st, targetListOpen: false }, worldState: b.maritimeWorld, scenario: scen, nowMs: 1000 });
    const slotDanger = mainCanvas.tracker.texts.find(
      t => t.x >= 940 && t.y >= 424 && t.y <= 550 && t.text.includes("DANGER")
    );
    assert.ok(slotDanger && slotDanger.fillStyle === pal.dangerColor, `${label}: Target Data Slot must show DANGER in dangerColor`);
  }
});

test("12. FIX-6 (helmDeg echo alignment, cache invalidation & custom-dim external echoResult), FIX-7 (paused trail zero-decay & reset) & FIX-8 (weak echo & trail layering)", () => {
  const scen = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  let b = bootBridgeToTx(scen, { ticks: 1 });
  const { mainCanvas, renderer } = makeRendererWithPixelMock();

  // FIX-6a: instructorOverrides.helmDeg rotates PM-31 arc (placed astern at ownHdg + 180) without mutating worldState!
  const world0 = {
    simTick: 5,
    ownship: { lat: 10.35, lon: 107.0, hdgDeg: 0, cogDeg: 0, sogKn: 10, stwKn: 10 },
    targets: [],
  };
  const pmBase = {
    ...devState(b),
    simTick: 5,
    presentationMode: "NU",
    effectiveModes: { ...devState(b).effectiveModes, presentationMode: "NU" },
    pm31: { active: true, degraded: false, arcLevel: 0.9 },
    trails: { ...devState(b).trails, time: "OFF" },
    instructorOverrides: { ...devState(b).instructorOverrides, helmDeg: -1, speedKn: -1, seaState: 0, rainRate: 0 },
  };
  renderer.render({ state: pmBase, worldState: world0, scenario: null, visualAzimuthDeg: 0, nowMs: 1000 });
  const southRect = { x: 470, y: 720, w: 60, h: 120 }; // astern of hdg 0 (South)
  const northRect = { x: 470, y: 180, w: 60, h: 120 }; // astern of hdg 180 (North)
  const hSouthBefore = hashCanvasRect(mainCanvas, southRect).hash;
  const hNorthBefore = hashCanvasRect(mainCanvas, northRect).hash;

  renderer.render({
    state: {
      ...pmBase,
      instructorOverrides: { ...pmBase.instructorOverrides, helmDeg: 180 },
    },
    worldState: world0,
    scenario: null,
    visualAzimuthDeg: 0,
    nowMs: 1000,
  });
  assert.equal(world0.ownship.hdgDeg, 0, "instructorOverrides.helmDeg must NEVER mutate caller worldState");
  assert.notEqual(hashCanvasRect(mainCanvas, southRect).hash, hSouthBefore, "PM-31 arc must leave South when helmDeg=180");
  assert.notEqual(hashCanvasRect(mainCanvas, northRect).hash, hNorthBefore, "PM-31 arc must appear North when helmDeg=180");

  // FIX-6b: Reference swap invalidation (same simTick, moved target) + complete echo cache key (seed, antennaRpm, stress105Targets)
  const worldA = {
    simTick: 10,
    ownship: { lat: 10.35, lon: 107.0, hdgDeg: 0, cogDeg: 0, sogKn: 0, stwKn: 0 },
    targets: [{ mmsi: "111", lat: 10.35 + 2 / 60, lon: 107.0, rcsSqm: 5000 }],
  };
  const worldB = {
    simTick: 10,
    ownship: { lat: 10.35, lon: 107.0, hdgDeg: 0, cogDeg: 0, sogKn: 0, stwKn: 0 },
    targets: [{ mmsi: "111", lat: 10.35, lon: 107.0 + 2 / 60, rcsSqm: 5000 }],
  };
  const cacheSt = { ...pmBase, simTick: 10, pm31: { active: false, degraded: false } };
  renderer.render({ state: cacheSt, worldState: worldA, scenario: null, visualAzimuthDeg: 0, nowMs: 1000 });
  const eval1 = renderer.getMetrics().echoEvaluations;
  const hashWorldA = inspectPixelCanvas(mainCanvas).frameHash;
  // Steady sweep with same worldA ref -> ZERO extra echo evaluations!
  renderer.render({ state: cacheSt, worldState: worldA, scenario: null, visualAzimuthDeg: 45, nowMs: 1300 });
  assert.equal(renderer.getMetrics().echoEvaluations, eval1, "steady sweep with same worldState ref must hit echo cache");
  // Swap to worldB at SAME simTick -> MUST recompute echo grid immediately!
  renderer.render({ state: cacheSt, worldState: worldB, scenario: null, visualAzimuthDeg: 0, nowMs: 1000 });
  assert.equal(renderer.getMetrics().echoEvaluations, eval1 + 1, "swapped worldState ref at same simTick must invalidate echo cache");
  assert.notEqual(inspectPixelCanvas(mainCanvas).frameHash, hashWorldA);
  // Changing antennaRpm invalidates echo cache
  const eval2 = renderer.getMetrics().echoEvaluations;
  renderer.render({ state: { ...cacheSt, antennaRpm: 42 }, worldState: worldB, scenario: null, visualAzimuthDeg: 0, nowMs: 1000 });
  assert.equal(renderer.getMetrics().echoEvaluations, eval2 + 1, "changing antennaRpm must invalidate echo cache");

  // FIX-6c: Custom-dimension external frame.echoResult (72x100 AND 720x300)
  for (const [bBins, rBins] of [[72, 100], [720, 300]]) {
    const extGrid = new Uint8Array(bBins * rBins);
    // Paint a bright target dead North (az = 0) at half range (r = rBins / 2)
    extGrid[0 * rBins + Math.floor(rBins / 2)] = 255;
    mainCanvas.resetTracker();
    renderer.render({
      state: { ...cacheSt, brill: { screenPct: 100, ringsPct: 0, hlPct: 20, marksPct: 20 }, ringsOn: false, hlOffHeld: true },
      worldState: worldB,
      scenario: null,
      echoResult: { grid: extGrid, bearingBins: bBins, rangeBins: rBins, tunePeakRatio: 0.99 },
      visualAzimuthDeg: 35,
      nowMs: 1000,
    });
    assert.equal(mainCanvas.tracker.invalidCalls.length, 0);
    // Pixel dead North at half radius (500, 512 - 215 = 297) must match phosphor-modulated level 15 yellow echo
    const off = (297 * SXGA_WIDTH + 500) * 4;
    const ppiBg = FAR2127_COLOR_PALETTES["DAY-GRY"].ppiFillRgb;
    const lut15 = FAR2127_ECHO_COLOR_LUTS.YELLOW.rgb[15];
    const ageFrac = (Math.round(35 * (bBins / 360)) % bBins) / bBins;
    const modF = 1 - ageFrac * 0.28;
    const expR = Math.round(ppiBg[0] + (lut15[0] - ppiBg[0]) * modF);
    const expG = Math.round(ppiBg[1] + (lut15[1] - ppiBg[1]) * modF);
    assert.ok(
      Math.abs(mainCanvas._rgba[off] - expR) <= 4 &&
      Math.abs(mainCanvas._rgba[off + 1] - expG) <= 4,
      `custom-dim external echoResult ${bBins}x${rBins} must render at exact North half-radius pixel (got [${mainCanvas._rgba[off]},${mainCanvas._rgba[off + 1]}], expected [${expR},${expG}])`
    );
  }

  // FIX-7: Paused trail toggle causes ZERO trail decay, and session reset / OFF / STBY clears cleanly
  const trailMock = makeRendererWithPixelMock();
  const baseTrailSt = {
    ...devState(b),
    simTick: 10,
    presentationMode: "NU",
    effectiveModes: { ...devState(b).effectiveModes, presentationMode: "NU" },
    ringsOn: false,
    hlOffHeld: true,
    brill: { screenPct: 100, ringsPct: 0, hlPct: 20, marksPct: 20 },
    trails: { mode: "REL", effectiveMode: "REL", time: "15s", narrow: "OFF", osTrail: "OFF", eraseEpoch: 0 },
  };
  // Step 2 ticks with a moving target so a genuine trail exists behind the target
  const gridT10 = new Uint8Array(360 * 200);
  gridT10[90 * 200 + 100] = 240;
  trailMock.renderer.render({
    state: { ...baseTrailSt, simTick: 10 },
    echoResult: { grid: gridT10, bearingBins: 360, rangeBins: 200 },
    visualAzimuthDeg: 270,
    nowMs: 1000,
  });
  const gridT11 = new Uint8Array(360 * 200);
  gridT11[90 * 200 + 108] = 240;
  trailMock.renderer.render({
    state: { ...baseTrailSt, simTick: 11 },
    echoResult: { grid: gridT11, bearingBins: 360, rangeBins: 200 },
    visualAzimuthDeg: 270,
    nowMs: 1000,
  });
  // Pixel at East bin 100 (x = 500 + 215 = 715, y = 512) now holds trail from tick 10!
  const trailPxOff = (512 * SXGA_WIDTH + 715) * 4;
  const trBefore = [trailMock.mainCanvas._rgba[trailPxOff], trailMock.mainCanvas._rgba[trailPxOff + 1], trailMock.mainCanvas._rgba[trailPxOff + 2]];
  const ppiFill = FAR2127_COLOR_PALETTES["DAY-GRY"].ppiFillRgb;
  assert.ok(
    Math.abs(trBefore[0] - ppiFill[0]) + Math.abs(trBefore[1] - ppiFill[1]) + Math.abs(trBefore[2] - ppiFill[2]) > 20,
    "trail pixel must be visibly lit at previous target position"
  );
  // Repeatedly toggle trailTime & trailMode while PAUSED (simTick stays 11!) -> MUST NOT decay trail!
  for (let k = 0; k < 10; k++) {
    trailMock.renderer.render({
      state: {
        ...baseTrailSt,
        simTick: 11,
        trails: {
          ...baseTrailSt.trails,
          time: k % 2 === 0 ? "30s" : "15s",
          mode: k % 3 === 0 ? "TRUE" : "REL",
          effectiveMode: k % 3 === 0 ? "TRUE" : "REL",
        },
      },
      echoResult: { grid: gridT11, bearingBins: 360, rangeBins: 200 },
      visualAzimuthDeg: 270,
      nowMs: 1000,
    });
  }
  const trAfterPausedToggles = [trailMock.mainCanvas._rgba[trailPxOff], trailMock.mainCanvas._rgba[trailPxOff + 1], trailMock.mainCanvas._rgba[trailPxOff + 2]];
  assert.deepEqual(trAfterPausedToggles, trBefore, "FIX-7: paused trail time/mode toggles must cause ZERO trail decay");

  // Backward simTick session reset MUST clear old trail cleanly (no stale carry-over!)
  const emptyGrid = new Uint8Array(360 * 200);
  trailMock.renderer.render({
    state: { ...baseTrailSt, simTick: 1 },
    echoResult: { grid: emptyGrid, bearingBins: 360, rangeBins: 200 },
    visualAzimuthDeg: 270,
    nowMs: 1000,
  });
  assert.deepEqual(
    [trailMock.mainCanvas._rgba[trailPxOff], trailMock.mainCanvas._rgba[trailPxOff + 1], trailMock.mainCanvas._rgba[trailPxOff + 2]],
    ppiFill,
    "FIX-7: backward simTick reset must flush previous session trails"
  );

  // FIX-8: Weak echo visibility (clear weather, PM-31, SART, explicit options.noiseFloor) & live echo ON TOP of trail in BOTH modes
  for (const forceSpokeFallback of [false, true]) {
    const m = makeRendererWithPixelMock({ forceSpokeFallback });
    const weakGrid = new Uint8Array(360 * 200);
    const strongTrail = new Uint8Array(360 * 200);
    // Weak buoy echo (val = 8) at East half-radius (az = 90, bin = 100)
    weakGrid[90 * 200 + 100] = 8;
    // Live weak echo (val = 23) over stronger trail (val = 60) at South half-radius (az = 180, bin = 100)
    weakGrid[180 * 200 + 100] = 23;
    strongTrail[180 * 200 + 100] = 60;

    m.renderer.render({
      state: {
        ...baseTrailSt,
        trails: { ...baseTrailSt.trails, time: "OFF" },
        instructorOverrides: { ...baseTrailSt.instructorOverrides, seaState: 0, rainRate: 0 },
      },
      scenario: null,
      echoResult: { grid: weakGrid, bearingBins: 360, rangeBins: 200 },
      trailGrid: strongTrail,
      visualAzimuthDeg: 315,
      nowMs: 1000,
    });
    const eastOff = (512 * SXGA_WIDTH + 715) * 4;
    const eastRgb = [m.mainCanvas._rgba[eastOff], m.mainCanvas._rgba[eastOff + 1], m.mainCanvas._rgba[eastOff + 2]];
    assert.notDeepEqual(eastRgb, ppiFill, `FIX-8 (spokes=${forceSpokeFallback}): weak echo val=8 in clear weather must NOT be erased`);

    // South half-radius (500, 727) must display live YELLOW echo (R > B), NOT cyan trail (B > R)!
    const southOff = (727 * SXGA_WIDTH + 500) * 4;
    const southRgb = [m.mainCanvas._rgba[southOff], m.mainCanvas._rgba[southOff + 1], m.mainCanvas._rgba[southOff + 2]];
    assert.ok(
      southRgb[0] > southRgb[2],
      `FIX-8 (spokes=${forceSpokeFallback}): live echo (23) must render ON TOP of trail (60), got rgb=${southRgb}`
    );
  }
});

test("13. FIX-9 (rounding carries), FIX-10 (5 partial-state crash sites), FIX-11 (3 non-finite leaks), FIX-12 (Object.prototype pollution), FIX-13 (T1-188 minimal stub) & FIX-14 (polish)", () => {
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  const b = bootBridgeToTx(scen, { ticks: 1 });
  const txBase = devState(b);
  const { mainCanvas, renderer } = makeRendererWithPixelMock();

  // FIX-9: Rounding carry bugs in formatSignedDeg1 & formatLatLonCoord
  for (const [relDeg, expectedStr] of [[10.96, "S011.0°R"], [45.96, "S046.0°R"], [-45.96, "P046.0°R"]]) {
    mainCanvas.resetTracker();
    renderer.render({
      state: {
        ...txBase,
        cursor: { ...txBase.cursor, ref: "R", relBearingDeg: relDeg },
        ownshipSnapshot: {
          ...txBase.ownshipSnapshot,
          lat: 10 + 12.9996 / 60,
          lon: 107 + 59.9999 / 60,
        },
      },
      worldState: b.maritimeWorld,
      scenario: scen,
      nowMs: 1000,
    });
    assert.ok(mainCanvas.tracker.texts.some(t => t.text.includes(expectedStr)), `FIX-9: expected ${expectedStr}`);
    assert.ok(mainCanvas.tracker.texts.some(t => t.text.includes("10°13.000'N")), "FIX-9: expected 10°13.000'N carry");
    assert.ok(mainCanvas.tracker.texts.some(t => t.text.includes("108°00.000'E")), "FIX-9: expected 108°00.000'E carry");
  }

  // FIX-10: All 5 partial/malformed state crash sites must render with 0 throws & 0 invalid calls
  const crashStates = [
    { state: { powerState: "transmit" }, scenario: null },
    { state: { ...txBase, dsp: null, effectiveModes: null, fixtures: null, pm31: null, instructorOverrides: null }, scenario: null },
    { state: { ...txBase, selfTest: {} }, scenario: scen },
    { state: { ...txBase, selfTest: { mode: null } }, scenario: scen },
    { state: { ...txBase, selfTest: { mode: 42 } }, scenario: scen },
    {
      state: { ...txBase, radarMap: { displayOn: true, navLinesOn: true, waypointsOn: true } },
      scenario: {
        ...scen,
        radarMap: {
          navLines: [null, { points: [null, { lat: 10.35, lon: 107.0 }] }],
          waypoints: [null, { lat: 10.36, lon: 107.01, name: 99 }],
          marks: [null, { lat: 10.37, lon: 107.02, name: 88 }],
        },
      },
    },
    {
      state: {
        ...txBase,
        trialResult: { active: true, ownshipPath: [null, { dxNm: 0, dyNm: 0 }, { dxNm: 1, dyNm: 1 }], targets: [null] },
      },
      scenario: scen,
    },
    {
      state: {
        ...txBase,
        arpaAis: {
          ...txBase.arpaAis,
          ais: {
            ...txBase.arpaAis.ais,
            displayMode: "ALL",
            targets: [{ mmsi: "574111", name: 12345, dxNm: 1, dyNm: 1, activated: true }],
          },
        },
      },
      scenario: scen,
    },
  ];
  for (const item of crashStates) {
    mainCanvas.resetTracker();
    assert.doesNotThrow(() => {
      renderer.render({ state: item.state, worldState: b.maritimeWorld, scenario: item.scenario, nowMs: 1000 });
    });
    assert.equal(mainCanvas.tracker.invalidCalls.length, 0);
  }

  // FIX-11: All 3 non-finite Canvas 2D & projection leaks eliminated
  mainCanvas.resetTracker();
  renderer.render({
    state: {
      ...txBase,
      rangeNm: undefined,
      pi: { activeSet: "PI1", lineCount: 2, sets: { PI1: { bearingDeg: 45, bearingRef: "T", intervalNm: 0.5, truncate: true, lengthNm: undefined } } },
      arpaAis: {
        ...txBase.arpaAis,
        ais: {
          ...txBase.arpaAis.ais,
          displayMode: "ALL",
          targets: [{ mmsi: "574222", dxNm: 0.5, dyNm: 0.5, scaledOutline: true, lengthM: 100, beamM: Infinity, activated: true }],
        },
      },
    },
    worldState: b.maritimeWorld,
    scenario: scen,
    nowMs: 1000,
  });
  assert.equal(mainCanvas.tracker.invalidCalls.length, 0, "FIX-11: PI undefined lengthNm and AIS beamM=Infinity must produce 0 invalid calls");

  const projNu = resolveFar2127ScreenProjection(txBase, b.maritimeWorld);
  for (const [dx, dy] of [[1e308, 1e308], [1e308, 0], [0, -1e308]]) {
    const pHuge = projectFar2127DxDyToScreen(dx, dy, projNu);
    assert.ok(Number.isFinite(pHuge.xPx) && Number.isFinite(pHuge.yPx) && Number.isFinite(pHuge.rangeNm), "FIX-11: extreme dx/dy must remain finite");
  }

  // FIX-12: Full Object.prototype pollution immunity (bit-identical full TX render + LUT + RGBA rasterizer)
  const cleanMock = makeRendererWithPixelMock();
  const cleanFrame = { state: txBase, worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 35, nowMs: 2000 };
  cleanMock.renderer.render(cleanFrame);
  const cleanHash = inspectPixelCanvas(cleanMock.mainCanvas).frameHash;
  const cleanLut = buildFar2127PolarToCartesianLut({ radius: 100 });

  const pollutions = {
    mode: "lcd-test",
    hover: true,
    hovered: true,
    danger: true,
    warning: true,
    lost: true,
    fused: true,
    dangerous: true,
    referenceTarget: true,
    active: true,
    open: true,
    enabled: true,
    unit: "POLLUTED",
    noiseFloor: 64,
    forceSpokeFallback: true,
    zoomActive: true,
    language: "vi",
    rangeNm: 0.125,
    screenPct: 20,
    leftAction: "POLLUTED",
  };
  const pollKeys = Object.keys(pollutions);
  try {
    for (const k of pollKeys) Object.prototype[k] = pollutions[k];
    const pollMock = makeRendererWithPixelMock();
    pollMock.renderer.render(cleanFrame);
    assert.equal(pollMock.mainCanvas.tracker.invalidCalls.length, 0);
    assert.equal(
      inspectPixelCanvas(pollMock.mainCanvas).frameHash,
      cleanHash,
      "FIX-12: Object.prototype pollution must NOT alter SXGA frameHash"
    );
    const pollLut = buildFar2127PolarToCartesianLut({ radius: 100 });
    assert.deepEqual(pollLut.lut, cleanLut.lut, "FIX-12: Object.prototype pollution must NOT alter LUT");
  } finally {
    for (const k of pollKeys) delete Object.prototype[k];
  }

  // FIX-13: Strict T1-188 minimal Canvas 2D stub (EXPLICITLY NO translate / rotate / scale!)
  const makeT188StubCanvas = (w = SXGA_WIDTH, h = SXGA_HEIGHT) => ({
    width: w,
    height: h,
    getContext: () => ({
      clearRect() {},
      fillRect() {},
      strokeRect() {},
      beginPath() {},
      arc() {},
      moveTo() {},
      lineTo() {},
      closePath() {},
      stroke() {},
      fill() {},
      fillText() {},
      save() {},
      restore() {},
      clip() {},
      drawImage() {},
      setLineDash() {},
      createImageData: (iw, ih) => ({ width: iw, height: ih, data: new Uint8ClampedArray(iw * ih * 4) }),
      putImageData() {},
      measureText: () => ({ width: 10 }),
    }),
  });
  const t188Renderer = createFar2127PpiRenderer(makeT188StubCanvas(), {
    createOffscreenCanvas: (w, h) => makeT188StubCanvas(w, h),
  });
  assert.doesNotThrow(() => {
    t188Renderer.render({
      state: {
        ...txBase,
        rangeNm: 1.5,
        ownShipMark: "SCALED",
        arpaAis: {
          ...txBase.arpaAis,
          ais: {
            ...txBase.arpaAis.ais,
            displayMode: "ALL",
            targets: [
              { mmsi: "574100", name: "SCALED SHIP", dxNm: 0.3, dyNm: 0.4, hdgDeg: 45, rotDegPerMin: 10, scaledOutline: true, lengthM: 180, beamM: 28, activated: true },
              { mmsi: "574101", name: "TRI SHIP", dxNm: -0.3, dyNm: 0.2, hdgDeg: 200, rotDegPerMin: -8, activated: true },
            ],
          },
        },
      },
      worldState: b.maritimeWorld,
      scenario: scen,
      visualAzimuthDeg: 45,
      nowMs: 1000,
    });
  }, "FIX-13: renderer must run cleanly on T1-188 minimal stub without ctx.translate/ctx.rotate");

  const rendererSrc = fs.readFileSync(path.join(REPO_ROOT, "web", "far2127", "ppi-renderer.mjs"), "utf8");
  assert.doesNotMatch(rendererSrc, /\bctx\.(?:translate|rotate)\b/, "FIX-13: zero ctx.translate/ctx.rotate calls allowed");

  // FIX-14: Visual parity & text sanitization checks
  // 14a: PI box sanitization + hdgValid=false °R switch + cursor GPS fault guard
  mainCanvas.resetTracker();
  renderer.render({
    state: {
      ...txBase,
      effectiveModes: { ...txBase.effectiveModes, hdgValid: false, gpsValid: false },
      pi: { activeSet: "PI1", sets: { PI1: { bearingDeg: 45, bearingRef: "T", intervalNm: 0.5 } } },
      cursor: { ...txBase.cursor, lat: 10.35, lon: 107.0 },
    },
    worldState: b.maritimeWorld,
    scenario: scen,
    nowMs: 1000,
  });
  const piBox = FAR2127_SCREEN_BOX_MAP.pi;
  const piTexts = mainCanvas.tracker.texts
    .filter(t => t.x >= piBox.x && t.x <= piBox.x + piBox.w && t.y >= piBox.y && t.y <= piBox.y + piBox.h)
    .map(t => t.text);
  assert.ok(!piTexts.some(s => s.includes("undefined") || s.includes("NaN")), `FIX-14: PI box must not contain undefined/NaN: ${piTexts}`);
  assert.ok(piTexts.some(s => s.includes("2L") && s.includes("°R")), `FIX-14: PI box must sanitize lineCount and show °R under HDG fault: ${piTexts}`);

  const curBox = FAR2127_SCREEN_BOX_MAP.cursor;
  const curTexts = mainCanvas.tracker.texts
    .filter(t => t.x >= curBox.x && t.x <= curBox.x + curBox.w && t.y >= curBox.y && t.y <= curBox.y + curBox.h)
    .map(t => t.text);
  assert.ok(curTexts.some(s => s.includes("--°--.---'-")), `FIX-14: cursor box must blank lat/lon on GPS fault: ${curTexts}`);

  // 14b: Empty Target List footer "TOTAL: 0" (never "1-0") + TT missing targetId -> "TT" + relBearing fallback
  mainCanvas.resetTracker();
  renderer.render({
    state: {
      ...txBase,
      targetListOpen: true,
      arpaAis: { ...txBase.arpaAis, arpaTargets: [], ais: { ...txBase.arpaAis.ais, targets: [] } },
    },
    worldState: b.maritimeWorld,
    scenario: scen,
    nowMs: 1000,
  });
  assert.ok(mainCanvas.tracker.texts.some(t => t.text === "TOTAL: 0"), "FIX-14: empty Target List footer must say 'TOTAL: 0'");
  assert.ok(!mainCanvas.tracker.texts.some(t => t.text.includes("(1-0)")), "FIX-14: empty Target List footer must NOT say (1-0)");

  mainCanvas.resetTracker();
  renderer.render({
    state: {
      ...txBase,
      targetListOpen: true,
      effectiveModes: { ...txBase.effectiveModes, hdgValid: false },
      arpaAis: {
        ...txBase.arpaAis,
        arpaTargets: [{ dxNm: 1, dyNm: 1, rangeNm: 1.4, bearingDeg: null, relBearingDeg: 45, status: "tracking" }],
        ais: { ...txBase.arpaAis.ais, targets: [] },
      },
    },
    worldState: b.maritimeWorld,
    scenario: scen,
    nowMs: 1000,
  });
  const tlTexts = mainCanvas.tracker.texts.filter(t => t.x >= 940 && t.y >= 470 && t.y <= 790).map(t => t.text);
  assert.ok(!tlTexts.some(s => s.includes("undefined")), `FIX-14: Target List must not contain 'undefined': ${tlTexts}`);
  assert.ok(tlTexts.includes("TT"), `FIX-14: missing targetId must fall back to 'TT': ${tlTexts}`);
  assert.ok(tlTexts.includes("045R"), `FIX-14: Target List under !hdgValid must show relBearingDeg with R: ${tlTexts}`);

  // 14c: Menu NaN sanitization + localized choice draftValue + draftValue NaN
  mainCanvas.resetTracker();
  renderer.render({
    state: {
      ...txBase,
      arpaAis: { ...txBase.arpaAis, cpaLimitNm: NaN },
      menu: { open: true, level: "group", groupIndex: 3, itemIndex: 0, editing: true, draftValue: "TRUE" },
    },
    worldState: b.maritimeWorld,
    scenario: scen,
    lcdLang: "vi",
    nowMs: 1000,
  });
  assert.ok(!mainCanvas.tracker.texts.some(t => t.text.includes("NaN")), "FIX-14: Menu must never display 'NaN'");
  const menuChoiceDraftTexts = mainCanvas.tracker.texts.filter(t => t.x >= 940 && t.y >= 460 && t.y <= 790).map(t => t.text);
  assert.ok(menuChoiceDraftTexts.some(s => s !== "TRUE" && /THẬT|TRUE/i.test(s)), `FIX-14: Menu choice draft must localize cleanly: ${menuChoiceDraftTexts}`);

  mainCanvas.resetTracker();
  renderer.render({
    state: {
      ...txBase,
      menu: { open: true, level: "group", groupIndex: 3, itemIndex: 3, editing: true, draftValue: NaN },
    },
    worldState: b.maritimeWorld,
    scenario: scen,
    nowMs: 1000,
  });
  assert.ok(!mainCanvas.tracker.texts.some(t => t.text.includes("NaN")), "FIX-14: Menu draftValue=NaN must render '--', never 'NaN'");

  // 14d: AIS LOST target suppresses vector, past positions, and heading/ROT line
  const makeAisLostState = lost => ({
    ...txBase,
    ringsOn: false,
    hlOffHeld: true,
    arpaAis: {
      ...txBase.arpaAis,
      arpaTargets: [],
      ais: {
        ...txBase.arpaAis.ais,
        displayMode: "ALL",
        targets: [
          {
            mmsi: "574999",
            name: "LOST TEST",
            dxNm: 1.5,
            dyNm: 1.5,
            hdgDeg: 90,
            rotDegPerMin: 15,
            aisState: lost ? "LOST" : "ACTIVATED",
            activated: true,
            lost,
            vector: { mode: "TRUE", visible: true, startDxNm: 1.5, startDyNm: 1.5, endDxNm: 2.5, endDyNm: 2.5 },
            pastPositions: [{ simTick: 1, dxNm: 1.2, dyNm: 1.2 }, { simTick: 2, dxNm: 1.35, dyNm: 1.35 }],
          },
        ],
      },
    },
  });
  mainCanvas.resetTracker();
  renderer.render({ state: makeAisLostState(false), worldState: b.maritimeWorld, scenario: scen, nowMs: 1000 });
  const activePastArcs = mainCanvas.tracker.arcs.filter(a => Math.abs(a.r - 2.0) < 0.01).length;
  mainCanvas.resetTracker();
  renderer.render({ state: makeAisLostState(true), worldState: b.maritimeWorld, scenario: scen, nowMs: 1000 });
  const lostPastArcs = mainCanvas.tracker.arcs.filter(a => Math.abs(a.r - 2.0) < 0.01).length;
  assert.ok(activePastArcs >= 2, "active AIS must draw past-position dots");
  assert.equal(lostPastArcs, 0, "FIX-14: LOST AIS target must suppress past-position dots & vectors");

  // 14e: Left DSP extra badges priority (SART + PM-31 -10dB + calibrated scale never evicted by 3 DSP filters!)
  mainCanvas.resetTracker();
  renderer.render({
    state: {
      ...txBase,
      dsp: { ...txBase.dsp, noiseRej: "ON", secondEchoRej: "ON", wiper: "2", sartMode: true },
      pm31: { active: true, degraded: false, arcLevel: 0.3 },
      fixtures: { ...txBase.fixtures, pmDegraded: true },
    },
    worldState: b.maritimeWorld,
    scenario: scen,
    nowMs: 1000,
  });
  const leftTexts = mainCanvas.tracker.texts.filter(t => t.x < 130 && t.y >= 180 && t.y <= 320).map(t => t.text);
  assert.ok(leftTexts.includes("SART MODE"), `FIX-14: SART MODE badge must never be evicted: ${leftTexts}`);
  assert.ok(leftTexts.includes("PM-31 -10dB"), `FIX-14: PM-31 -10dB badge must honor fixtures.pmDegraded & never be evicted: ${leftTexts}`);
  assert.ok(leftTexts.includes("-10") && leftTexts.includes("0dB"), `FIX-14: PM-31 calibrated RF scale must render: ${leftTexts}`);

  // 14f: 2x ZOOM max offset ray/ring span reaches across full PPI disk
  mainCanvas.resetTracker();
  renderer.render({
    state: {
      ...txBase,
      zoom: { active: true, factor: 2, xFrac: 0.75, yFrac: 0.75 },
      ringsOn: true,
    },
    worldState: b.maritimeWorld,
    scenario: scen,
    visualAzimuthDeg: 135,
    nowMs: 1000,
  });
  const maxArcR = Math.max(...mainCanvas.tracker.arcs.map(a => a.r));
  assert.ok(maxArcR >= 1340, `FIX-14: 2x ZOOM max-offset rays/rings must span >= 1340px (got ${maxArcR.toFixed(1)})`);
});

test("14. Iter-3/4 Surgical Fixes S1-S6 & M1-M4: EBL OFFSET reach, monotonic rain clearing, 360x600/same-product trails, projection/selfTest sanitization, complete trail flush & normalized inPpiDisk", () => {
  const scenCoastal = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  const scenOpenSea = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  const b = bootBridgeToTx(scenCoastal, { ticks: 1 });
  const txBase = devState(b);
  const pal = FAR2127_COLOR_PALETTES["DAY-GRY"];
  const ppiFill = pal.ppiFillRgb;

  // ---- S1: EBL OFFSET ray reach in normal RM and 2x ZOOM + offset-linked VRM maxRingR ----
  {
    const { mainCanvas, renderer } = makeRendererWithPixelMock();
    const rmOfsState = {
      ...txBase,
      presentationMode: "NU",
      effectiveModes: { ...txBase.effectiveModes, presentationMode: "NU", hdgValid: true },
      rangeNm: 6,
      ringsOn: false,
      hlOffHeld: true,
      brill: { screenPct: 100, ringsPct: 0, hlPct: 20, marksPct: 100 },
      ebl1: { active: true, deg: 90, ref: "T" },
      ebl2: { active: false, deg: 0, ref: "T" },
      vrm1: { active: true, nm: 10, unit: "NM" },
      eblOffset: {
        active: true,
        ref: "SEA",
        eblSlot: 1,
        linkedVrmSlot: 1,
        originXFrac: -425 / 430,
        originYFrac: 0,
      },
    };
    const blankGrid = new Uint8Array(360 * 200);
    mainCanvas.resetTracker();
    renderer.render({
      state: rmOfsState,
      echoResult: { grid: blankGrid, bearingBins: 360, rangeBins: 200 },
      visualAzimuthDeg: 270,
      nowMs: 1000,
    });
    const rmEblLine = mainCanvas.tracker.lines.find(
      l => l.strokeStyle === pal.ebl1Color && Math.abs(l.x0 - 75) < 1 && Math.abs(l.y0 - 512) < 1 && Math.abs(l.y1 - 512) < 1
    );
    assert.ok(rmEblLine, "S1 RM: EBL1 offset ray must originate at (75, 512)");
    assert.ok(rmEblLine.x1 >= 930, `S1 RM: EBL1 offset ray must reach past East rim x=930 (got x1=${rmEblLine.x1.toFixed(1)})`);
    const eastPxOff = (512 * SXGA_WIDTH + 850) * 4;
    const eastPx = [mainCanvas._rgba[eastPxOff], mainCanvas._rgba[eastPxOff + 1], mainCanvas._rgba[eastPxOff + 2]];
    assert.notDeepEqual(eastPx, ppiFill, "S1 RM: EBL1 offset ray must visibly illuminate East segment at x=850");

    // 2x ZOOM with zoomXFrac=+0.5, originXFrac=-425/430 -> ofsOrigin=(-780, 512)
    mainCanvas.resetTracker();
    renderer.render({
      state: {
        ...rmOfsState,
        zoom: { active: true, factor: 2, xFrac: 0.5, yFrac: 0 },
      },
      echoResult: { grid: blankGrid, bearingBins: 360, rangeBins: 200 },
      visualAzimuthDeg: 270,
      nowMs: 1000,
    });
    const zoomEblLine = mainCanvas.tracker.lines.find(
      l => l.strokeStyle === pal.ebl1Color && Math.abs(l.x0 - (-780)) < 1 && Math.abs(l.y0 - 512) < 1 && Math.abs(l.y1 - 512) < 1
    );
    assert.ok(zoomEblLine, "S1 2x ZOOM: EBL1 offset ray must originate at (-780, 512)");
    assert.ok(zoomEblLine.x1 >= 930, `S1 2x ZOOM: EBL1 offset ray must reach past East rim x=930 (got x1=${zoomEblLine.x1.toFixed(1)})`);
    const zoomVrmArc = mainCanvas.tracker.arcs.find(
      a => Math.abs(a.x - (-780)) < 1 && Math.abs(a.y - 512) < 1 && a.r > 1000
    );
    assert.ok(
      zoomVrmArc && zoomVrmArc.r >= 1430,
      `S1 2x ZOOM: offset-linked VRM1 must preserve full unclipped radius >= 1430px (got ${zoomVrmArc ? zoomVrmArc.r.toFixed(1) : "none"})`
    );
  }

  // ---- S2: effNoiseFloor precision (open-sea weak buoy, clean external echo on coastal-fairway, coastal drizzle suppression) ----
  {
    const buoyLat = 10.35;
    const meanCos = Math.cos(buoyLat * Math.PI / 180);
    const weakBuoyWorld = {
      simTick: 5,
      ownship: { lat: buoyLat, lon: 107.0, hdgDeg: 0, cogDeg: 0, sogKn: 0, stwKn: 0 },
      targets: [{ mmsi: "BUOY-W", lat: buoyLat, lon: 107.0 + 3.5 / (60 * meanCos), rcsSqm: 5 }],
    };
    const openSeaBuoyState = {
      ...txBase,
      simTick: 5,
      rangeNm: 6,
      pulseLength: "S1",
      presentationMode: "NU",
      effectiveModes: { ...txBase.effectiveModes, presentationMode: "NU", hdgValid: true },
      ringsOn: false,
      hlOffHeld: true,
      brill: { screenPct: 100, ringsPct: 0, hlPct: 20, marksPct: 20 },
      dsp: { ...txBase.dsp, gain: 7, acSea: 0, acRain: 0, seaAutoMode: "MAN", rainAutoMode: "MAN" },
      trails: { ...txBase.trails, time: "OFF" },
      instructorOverrides: { ...txBase.instructorOverrides, seaState: 2, rainRate: 0, interference: 0, helmDeg: -1, speedKn: -1 },
    };
    // Confirm the real signal engine produces weak peak 1..14 at 3.5 NM in seaState=2, rainRate=0
    const sigCheck = evaluateFar2127PolarEchoGrid({
      worldState: weakBuoyWorld,
      scenario: null,
      radarState: buildFar2127RadarSignalState(openSeaBuoyState),
      seed: 2127,
      simTick: 5,
    });
    let buoyPeak = 0;
    for (let bIdx = 112; bIdx <= 122; bIdx++) {
      buoyPeak = Math.max(buoyPeak, sigCheck.grid[90 * 200 + bIdx]);
    }
    assert.ok(buoyPeak >= 1 && buoyPeak <= 14, `S2 precondition: weak buoy peak should be 1..14 (got ${buoyPeak})`);

    for (const forceSpokeFallback of [false, true]) {
      const m = makeRendererWithPixelMock({ forceSpokeFallback });
      m.renderer.render({
        state: openSeaBuoyState,
        worldState: weakBuoyWorld,
        scenario: null,
        visualAzimuthDeg: 270,
        nowMs: 1000,
      });
      let litBuoyPx = 0;
      for (let x = 745; x <= 760; x++) {
        const off = (512 * SXGA_WIDTH + x) * 4;
        if (
          m.mainCanvas._rgba[off] !== ppiFill[0] ||
          m.mainCanvas._rgba[off + 1] !== ppiFill[1] ||
          m.mainCanvas._rgba[off + 2] !== ppiFill[2]
        ) {
          litBuoyPx += 1;
        }
      }
      assert.ok(litBuoyPx > 0, `S2 (spokes=${forceSpokeFallback}): weak buoy (pk=${buoyPeak}) in seaState=2, rainRate=0 must render visibly`);
    }

    // Clean external frame.echoResult (pk=8) on rainy coastal-fairway must NOT be erased by scenario weather
    const extMock = makeRendererWithPixelMock();
    const cleanExtGrid = new Uint8Array(360 * 200);
    for (let bIdx = 95; bIdx <= 105; bIdx++) cleanExtGrid[0 * 200 + bIdx] = 8;
    extMock.renderer.render({
      state: { ...openSeaBuoyState, instructorOverrides: { ...txBase.instructorOverrides } },
      worldState: b.maritimeWorld,
      scenario: scenCoastal,
      echoResult: { grid: cleanExtGrid, bearingBins: 360, rangeBins: 200 },
      visualAzimuthDeg: 270,
      nowMs: 1000,
    });
    const northExtOff = (297 * SXGA_WIDTH + 500) * 4;
    const northExtRgb = [extMock.mainCanvas._rgba[northExtOff], extMock.mainCanvas._rgba[northExtOff + 1], extMock.mainCanvas._rgba[northExtOff + 2]];
    assert.notDeepEqual(northExtRgb, ppiFill, "S2: clean external echoResult (pk=8) on coastal-fairway must render visibly");

    // Internal coastal-fairway default drizzle stays suppressed (effNoiseFloor=14)
    const coastMock = makeRendererWithPixelMock();
    coastMock.renderer.render({
      state: {
        ...txBase,
        ringsOn: false,
        hlOffHeld: true,
        brill: { screenPct: 100, ringsPct: 0, hlPct: 20, marksPct: 20 },
      },
      worldState: b.maritimeWorld,
      scenario: scenCoastal,
      visualAzimuthDeg: 270,
      nowMs: 1000,
    });
    let diskSampleTotal = 0;
    let diskSampleLit = 0;
    for (let py = 100; py <= 920; py += 8) {
      for (let px = 80; px <= 920; px += 8) {
        const dx = px - 500;
        const dy = py - 512;
        if (dx * dx + dy * dy > 410 * 410) continue;
        diskSampleTotal += 1;
        const off = (py * SXGA_WIDTH + px) * 4;
        if (
          coastMock.mainCanvas._rgba[off] !== ppiFill[0] ||
          coastMock.mainCanvas._rgba[off + 1] !== ppiFill[1] ||
          coastMock.mainCanvas._rgba[off + 2] !== ppiFill[2]
        ) {
          diskSampleLit += 1;
        }
      }
    }
    const coastCov = diskSampleLit / diskSampleTotal;
    assert.ok(coastCov < 0.50, `S2: coastal-fairway internal drizzle must stay crisp (<50% coverage, got ${(coastCov * 100).toFixed(1)}%)`);
  }

  // ---- S3: External 360x600 frame.echoResult with trails.time="1m" (visible trails + paused zero-recompute) ----
  {
    const base600State = {
      ...txBase,
      simTick: 1,
      presentationMode: "NU",
      effectiveModes: { ...txBase.effectiveModes, presentationMode: "NU", hdgValid: true },
      ringsOn: false,
      hlOffHeld: true,
      brill: { screenPct: 100, ringsPct: 0, hlPct: 20, marksPct: 20 },
      trails: { mode: "REL", effectiveMode: "REL", time: "1m", narrow: "OFF", osTrail: "OFF", eraseEpoch: 0 },
    };
    const gridEast600 = new Uint8Array(360 * 600);
    for (let bIdx = 296; bIdx <= 304; bIdx++) gridEast600[90 * 600 + bIdx] = 240;
    const gridSouth600 = new Uint8Array(360 * 600);
    for (let bIdx = 296; bIdx <= 304; bIdx++) gridSouth600[180 * 600 + bIdx] = 240;

    for (const forceSpokeFallback of [false, true]) {
      const m = makeRendererWithPixelMock({ forceSpokeFallback });
      m.renderer.render({
        state: { ...base600State, simTick: 1 },
        echoResult: { grid: gridEast600, bearingBins: 360, rangeBins: 600 },
        visualAzimuthDeg: 270,
        nowMs: 1000,
      });
      m.renderer.render({
        state: { ...base600State, simTick: 2 },
        echoResult: { grid: gridSouth600, bearingBins: 360, rangeBins: 600 },
        visualAzimuthDeg: 270,
        nowMs: 2000,
      });
      const eastTrailOff = (512 * SXGA_WIDTH + 715) * 4;
      const eastTrailRgb = [m.mainCanvas._rgba[eastTrailOff], m.mainCanvas._rgba[eastTrailOff + 1], m.mainCanvas._rgba[eastTrailOff + 2]];
      assert.notDeepEqual(eastTrailRgb, ppiFill, `S3 (spokes=${forceSpokeFallback}): 360x600 East trail must persist visibly after tick 2`);
    }

    // 10 paused frames on 360x600 external echoResult must keep trailSteps===1 and rasterPasses===1
    const pauseMock = makeRendererWithPixelMock();
    const extObj600 = { grid: gridEast600, bearingBins: 360, rangeBins: 600 };
    for (let f = 0; f < 10; f++) {
      pauseMock.renderer.render({
        state: base600State,
        echoResult: extObj600,
        visualAzimuthDeg: 270,
        nowMs: 1000,
      });
    }
    const pm = pauseMock.renderer.getMetrics();
    assert.equal(pm.trailSteps, 1, `S3: 10 paused 360x600 frames must have trailSteps===1 (got ${pm.trailSteps})`);
    assert.equal(pm.rasterPasses, 1, `S3: 10 paused 360x600 frames must have rasterPasses===1 (got ${pm.rasterPasses})`);
  }

  // ---- S4: safePrimitiveText & null-proto / plain-object safety across cache keys, targets, maps, marks, menu & slots ----
  {
    const { mainCanvas, renderer } = makeRendererWithPixelMock();
    const nullObj = Object.create(null);
    const hostileValues = [{}, nullObj, "NaN", "undefined"];

    for (const hv of hostileValues) {
      const hostileState = {
        ...txBase,
        antennaType: hv,
        antennaRpm: hv,
        pulseLength: hv,
        dsp: { ...txBase.dsp, ir: hv, es: hv, eav: hv, wiper: hv },
        radarMap: { displayOn: true, navLinesOn: true, waypointsOn: true },
        marks: [{ id: hv, mode: "SEA", rangeNm: 1.5, bearingDeg: 45, type: "cross" }],
        menu: { open: true, level: "group", groupIndex: 3, itemIndex: 0, editing: true, draftValue: hv },
        arpaAis: {
          ...txBase.arpaAis,
          cpaLimitNm: hv,
          watchAlarm: { ...txBase.arpaAis.watchAlarm, intervalMin: hv },
          targetDataSlots: [hv, "T01", null],
          fusion: {
            enabled: true,
            priority: "AIS",
            pairs: [{ targetId: "T01", mmsi: hv, dangerous: true }],
          },
          arpaTargets: [
            {
              targetNumber: 1,
              targetId: "T01",
              status: "tracking",
              dxNm: 1.0,
              dyNm: 1.0,
              rangeNm: 1.4,
              bearingDeg: 45,
              dangerous: true,
              fused: true,
              fusedWithMmsi: hv,
            },
          ],
          ais: {
            ...txBase.arpaAis.ais,
            displayMode: "ALL",
            displayedCount: 1,
            targets: [
              {
                mmsi: hv,
                name: hv,
                destination: hv,
                callSign: hv,
                dxNm: 0.8,
                dyNm: 0.8,
                rangeNm: 1.1,
                bearingDeg: 45,
                aisState: "ACTIVATED",
                activated: true,
              },
            ],
          },
        },
      };
      const hostileScenario = {
        ...scenCoastal,
        radarMap: {
          navLines: [],
          waypoints: [{ lat: 10.36, lon: 107.01, name: hv }],
          marks: [{ lat: 10.37, lon: 107.02, name: hv, symbol: "cross" }],
        },
      };

      // Render 1: Menu open (editing choice + reading cpaLimitNm / watchAlarmIntervalMin)
      mainCanvas.resetTracker();
      assert.doesNotThrow(() => {
        renderer.render({ state: hostileState, worldState: b.maritimeWorld, scenario: hostileScenario, nowMs: 1000 });
      });
      assert.equal(mainCanvas.tracker.invalidCalls.length, 0);
      const badMenuTexts = mainCanvas.tracker.texts.filter(
        t => t.text.includes("[object") || /\bNaN\b/.test(t.text) || /\bundefined\b/.test(t.text)
      );
      assert.deepEqual(badMenuTexts, [], `S4 menu open leaked bad text: ${JSON.stringify(badMenuTexts)}`);

      // Render 2: Menu closed -> Target Data Slots rendered
      mainCanvas.resetTracker();
      assert.doesNotThrow(() => {
        renderer.render({
          state: { ...hostileState, menu: { ...hostileState.menu, open: false }, targetListOpen: false },
          worldState: b.maritimeWorld,
          scenario: hostileScenario,
          nowMs: 1000,
        });
      });
      const badSlotTexts = mainCanvas.tracker.texts.filter(
        t => t.text.includes("[object") || /\bNaN\b/.test(t.text) || /\bundefined\b/.test(t.text)
      );
      assert.deepEqual(badSlotTexts, [], `S4 target slots leaked bad text: ${JSON.stringify(badSlotTexts)}`);

      // Render 3: Target List open
      mainCanvas.resetTracker();
      assert.doesNotThrow(() => {
        renderer.render({
          state: { ...hostileState, menu: { ...hostileState.menu, open: false }, targetListOpen: true },
          worldState: b.maritimeWorld,
          scenario: hostileScenario,
          nowMs: 1000,
        });
      });
      const badListTexts = mainCanvas.tracker.texts.filter(
        t => t.text.includes("[object") || /\bNaN\b/.test(t.text) || /\bundefined\b/.test(t.text)
      );
      assert.deepEqual(badListTexts, [], `S4 target list leaked bad text: ${JSON.stringify(badListTexts)}`);

      // Render 4: Group 2 (Alarm — watchAlarmIntervalMin) & Group 0 (Echo — ir, pulseLength)
      for (const grpIdx of [0, 2]) {
        mainCanvas.resetTracker();
        assert.doesNotThrow(() => {
          renderer.render({
            state: {
              ...hostileState,
              menu: { open: true, level: "group", groupIndex: grpIdx, itemIndex: 0, editing: true, draftValue: hv },
            },
            worldState: b.maritimeWorld,
            scenario: hostileScenario,
            nowMs: 1000,
          });
        });
        const badGrpTexts = mainCanvas.tracker.texts.filter(
          t => t.text.includes("[object") || /\bNaN\b/.test(t.text) || /\bundefined\b/.test(t.text)
        );
        assert.deepEqual(badGrpTexts, [], `S4 menu group ${grpIdx} leaked bad text: ${JSON.stringify(badGrpTexts)}`);
      }
    }
  }

  // ---- S5: Same-tick worldState swap & scenario.seed change trail flush ----
  {
    const swapMock = makeRendererWithPixelMock();
    const freshMock = makeRendererWithPixelMock();
    const trailSwapBase = {
      ...txBase,
      presentationMode: "NU",
      effectiveModes: { ...txBase.effectiveModes, presentationMode: "NU", hdgValid: true },
      ringsOn: false,
      hlOffHeld: true,
      brill: { screenPct: 100, ringsPct: 0, hlPct: 20, marksPct: 20 },
      trails: { mode: "REL", effectiveMode: "REL", time: "3m", narrow: "OFF", osTrail: "OFF", eraseEpoch: 0 },
      instructorOverrides: { ...txBase.instructorOverrides, seaState: 0, rainRate: 0, interference: 0, helmDeg: -1, speedKn: -1 },
    };
    const scenSeed1 = { ...scenOpenSea, seed: 2127 };
    const scenSeed2 = { ...scenOpenSea, seed: 9999 };
    const makeWorld = (tick, dyNm) => ({
      simTick: tick,
      ownship: { lat: 10.35, lon: 107.0, hdgDeg: 0, cogDeg: 0, sogKn: 0, stwKn: 0 },
      targets: [{ mmsi: "SW-1", lat: 10.35 + dyNm / 60, lon: 107.0, rcsSqm: 5000 }],
    });
    // Advance World A (target North) for ticks 1..5
    for (let tk = 1; tk <= 5; tk++) {
      swapMock.renderer.render({
        state: { ...trailSwapBase, simTick: tk },
        worldState: makeWorld(tk, 1.5 + tk * 0.2),
        scenario: scenSeed1,
        visualAzimuthDeg: 270,
        nowMs: tk * 1000,
      });
    }
    // Swap to World B (target South) at IDENTICAL simTick=5 & scenario
    const worldB = makeWorld(5, -2.5);
    swapMock.renderer.render({
      state: { ...trailSwapBase, simTick: 5 },
      worldState: worldB,
      scenario: scenSeed1,
      visualAzimuthDeg: 270,
      nowMs: 5000,
    });
    freshMock.renderer.render({
      state: { ...trailSwapBase, simTick: 5 },
      worldState: worldB,
      scenario: scenSeed1,
      visualAzimuthDeg: 270,
      nowMs: 5000,
    });
    assert.equal(
      inspectPixelCanvas(swapMock.mainCanvas).frameHash,
      inspectPixelCanvas(freshMock.mainCanvas).frameHash,
      "S5: same-tick worldState swap with trails ON must flush old trails and match fresh renderer bit-for-bit"
    );

    // Same-tick scenario.seed change must also flush trails and match fresh renderer
    const seedFreshMock = makeRendererWithPixelMock();
    const stepsBeforeSeed = swapMock.renderer.getMetrics().trailSteps;
    swapMock.renderer.render({
      state: { ...trailSwapBase, simTick: 5 },
      worldState: worldB,
      scenario: scenSeed2,
      visualAzimuthDeg: 270,
      nowMs: 5000,
    });
    seedFreshMock.renderer.render({
      state: { ...trailSwapBase, simTick: 5 },
      worldState: worldB,
      scenario: scenSeed2,
      visualAzimuthDeg: 270,
      nowMs: 5000,
    });
    assert.equal(swapMock.renderer.getMetrics().trailSteps, stepsBeforeSeed + 1, "S5: same-tick scenario.seed swap must re-step trails");
    assert.equal(
      inspectPixelCanvas(swapMock.mainCanvas).frameHash,
      inspectPixelCanvas(seedFreshMock.mainCanvas).frameHash,
      "S5: same-tick scenario.seed swap must match fresh renderer bit-for-bit"
    );
  }

  // ---- S6: Direct-API projectFar2127DxDyToScreen overflow & partial {} immunity + real-Chrome-safe safeMeasureWidth ----
  {
    const hugeProj = resolveFar2127ScreenProjection({ rangeNm: 1e305 });
    assert.ok(hugeProj.rangeNm <= 1e6, `S6: resolveFar2127ScreenProjection must clamp rangeNm <= 1e6 (got ${hugeProj.rangeNm})`);
    const pHuge = projectFar2127DxDyToScreen(1.5e308, 1.5e308, hugeProj);
    assert.ok(
      Number.isFinite(pHuge.rangeNm) && pHuge.rangeNm <= 1e12 && Number.isFinite(pHuge.xPx) && Number.isFinite(pHuge.yPx),
      `S6: extreme overflow must return finite rangeNm<=1e12 and finite coords (got ${JSON.stringify(pHuge)})`
    );
    assert.equal(pHuge.inPpiDisk, false, "S6: extreme overflow must NOT center-teleport into PPI disk");

    const pRatioOverflow = projectFar2127DxDyToScreen(1e306, 0, { rangeNm: 1e-6 });
    assert.equal(pRatioOverflow.inPpiDisk, false, "S6: finite huge dx / tiny rangeNm ratio overflow must NOT center-teleport");

    const cleanPartial = projectFar2127DxDyToScreen(1, 1, {});
    assert.ok(
      Number.isFinite(cleanPartial.xPx) && Number.isFinite(cleanPartial.yPx) && Number.isFinite(cleanPartial.screenBrgDeg),
      `S6: partial {} projection must return finite non-NaN output (got ${JSON.stringify(cleanPartial)})`
    );

    class FakeTextMetrics {
      constructor(w) { this._w = w; }
      get width() { return this._w; }
    }

    const protoPoll = {
      screenUpTrueDeg: 180,
      originXFrac: 0.5,
      originYFrac: -0.5,
      zoomActive: true,
      width: 999,
    };
    const pKeys = Object.keys(protoPoll);
    try {
      for (const k of pKeys) Object.prototype[k] = protoPoll[k];

      const pollPartial = projectFar2127DxDyToScreen(1, 1, {});
      assert.deepEqual(pollPartial, cleanPartial, "S6: partial {} projection must be 100% immune to Object.prototype pollution");

      // safeMeasureWidth test via rendered truncated AIS slot label:
      const slotTestState = {
        ...txBase,
        arpaAis: {
          ...txBase.arpaAis,
          targetDataSlots: ["574000555", null, null],
          ais: {
            ...txBase.arpaAis.ais,
            displayMode: "ALL",
            targets: [{ mmsi: "574000555", name: "PACIFIC VOYAGER", dxNm: 1, dyNm: 1, rangeNm: 1.4, bearingDeg: 45, activated: true }],
          },
        },
      };
      const runWithMeasure = (measureFn) => {
        const c = createPixelCanvasMock();
        const origGetCtx = c.getContext.bind(c);
        const wrappedCtx = origGetCtx("2d");
        wrappedCtx.measureText = measureFn;
        const r = createFar2127PpiRenderer(
          { width: SXGA_WIDTH, height: SXGA_HEIGHT, getContext: () => wrappedCtx },
          { forceSpokeFallback: true }
        );
        r.render({ state: slotTestState, worldState: b.maritimeWorld, scenario: scenCoastal, nowMs: 1000 });
        return c.tracker.texts.find(t => t.x >= 940 && t.y >= 424 && t.y <= 452 && t.text.startsWith("A"));
      };

      // (a) Empty {} return under Object.prototype.width = 999 must NOT truncate to 1 char!
      const emptyMeasureText = runWithMeasure(() => ({}));
      assert.ok(
        emptyMeasureText && emptyMeasureText.text.includes("AIS 574000555"),
        `S6: safeMeasureWidth must reject Object.prototype.width on {} (got ${emptyMeasureText?.text})`
      );

      // (b) Own { width: 10 } honors own width cleanly (no truncation)
      const ownMeasureText = runWithMeasure(() => ({ width: 10 }));
      assert.ok(
        ownMeasureText && ownMeasureText.text === "AIS 574000555 PACIFIC VOYAGER",
        `S6: safeMeasureWidth must honor own { width } (got ${ownMeasureText?.text})`
      );

      // (c) Custom-prototype Blink-style TextMetrics getter honors prototype width accurately!
      const customProtoWide = runWithMeasure((s) => new FakeTextMetrics(s.length * 40));
      const customProtoNarrow = runWithMeasure(() => new FakeTextMetrics(10));
      assert.ok(
        customProtoWide && customProtoWide.text.endsWith("..") && customProtoWide.text.length < 15,
        `S6: safeMeasureWidth must honor Blink-style TextMetrics.prototype getter (wide got ${customProtoWide?.text})`
      );
      assert.ok(
        customProtoNarrow && customProtoNarrow.text === "AIS 574000555 PACIFIC VOYAGER",
        `S6: safeMeasureWidth must honor Blink-style TextMetrics.prototype getter (narrow got ${customProtoNarrow?.text})`
      );
    } finally {
      for (const k of pKeys) delete Object.prototype[k];
    }
  }

  // ---- M1: Strictly monotonic rain clearing across A/C RAIN 0->79->80->100 & RAIN AUTO on all 3 rain scenarios ----
  {
    const samplePpiCoverage = (rgba) => {
      let total = 0;
      let lit = 0;
      for (let py = 100; py <= 920; py += 8) {
        for (let px = 80; px <= 920; px += 8) {
          const dx = px - 500;
          const dy = py - 512;
          if (dx * dx + dy * dy > 410 * 410) continue;
          total += 1;
          const off = (py * SXGA_WIDTH + px) * 4;
          if (rgba[off] !== ppiFill[0] || rgba[off + 1] !== ppiFill[1] || rgba[off + 2] !== ppiFill[2]) {
            lit += 1;
          }
        }
      }
      return total > 0 ? lit / total : 0;
    };

    const rainScenarioIds = [
      "far2127-coastal-fairway",
      "far2127-clutter-harbor",
      "far2127-sar-sart-faults",
    ];
    for (const scenId of rainScenarioIds) {
      const sc = FAR2127_SCENARIOS.find(item => item.id === scenId);
      assert.ok(sc, `M1: missing scenario ${scenId}`);
      const sb = bootBridgeToTx(sc, { ticks: 1 });
      const sBase = devState(sb);
      const measureCov = (acRain, rainAutoMode) => {
        const m = makeRendererWithPixelMock();
        m.renderer.render({
          state: {
            ...sBase,
            ringsOn: false,
            hlOffHeld: true,
            brill: { screenPct: 100, ringsPct: 0, hlPct: 20, marksPct: 20 },
            dsp: { ...sBase.dsp, acRain, rainAutoMode, sartMode: false },
            pm31: { ...sBase.pm31, active: false },
            trails: { ...sBase.trails, time: "OFF" },
          },
          worldState: sb.maritimeWorld,
          scenario: sc,
          visualAzimuthDeg: 270,
          nowMs: 1000,
        });
        return samplePpiCoverage(m.mainCanvas._rgba);
      };
      const c0 = measureCov(0, "MAN");
      const c79 = measureCov(79, "MAN");
      const c80 = measureCov(80, "MAN");
      const c100 = measureCov(100, "MAN");
      const cAuto = measureCov(50, "AUTO");
      assert.ok(
        c79 <= c0 + 1e-9 && c80 <= c79 + 1e-9 && c100 <= c80 + 1e-9,
        `M1 (${scenId}): A/C RAIN clearing must be strictly monotonic 0->79->80->100 (got ${(c0 * 100).toFixed(1)}% -> ${(c79 * 100).toFixed(1)}% -> ${(c80 * 100).toFixed(1)}% -> ${(c100 * 100).toFixed(1)}%)`
      );
      assert.ok(
        c100 < 0.30,
        `M1 (${scenId}): A/C RAIN=100 must clear rain wall (<30% coverage, got ${(c100 * 100).toFixed(1)}%)`
      );
      assert.ok(
        cAuto <= c0 + 1e-9 && cAuto < 0.85,
        `M1 (${scenId}): RAIN AUTO must clear without 95% flood cliff (got ${(cAuto * 100).toFixed(1)}% vs base ${(c0 * 100).toFixed(1)}%)`
      );
    }
  }

  // ---- M2: motionMode / presentationMode / selfTest.mode "NaN"/"undefined" emit zero bad text & keep mode box "HU" ----
  {
    const { mainCanvas, renderer } = makeRendererWithPixelMock();
    const modeBox = FAR2127_SCREEN_BOX_MAP.mode;
    const tmRmBox = FAR2127_SCREEN_BOX_MAP.tm_rm;
    for (const badToken of ["NaN", "undefined"]) {
      const badProj = resolveFar2127ScreenProjection({
        ...txBase,
        presentationMode: badToken,
        motionMode: badToken,
        effectiveModes: { ...txBase.effectiveModes, presentationMode: badToken, motionMode: badToken, hdgValid: true },
      });
      assert.equal(badProj.presentationMode, "HU", `M2: presentationMode="${badToken}" must fall back to "HU"`);
      assert.equal(badProj.motionMode, "RM", `M2: motionMode="${badToken}" must fall back to "RM"`);

      mainCanvas.resetTracker();
      renderer.render({
        state: {
          ...txBase,
          presentationMode: badToken,
          motionMode: badToken,
          effectiveModes: { ...txBase.effectiveModes, presentationMode: badToken, motionMode: badToken, hdgValid: true },
          selfTest: { mode: badToken },
        },
        worldState: b.maritimeWorld,
        scenario: scenCoastal,
        nowMs: 1000,
      });
      const leaked = mainCanvas.tracker.texts.filter(t => /\b(NaN|undefined)\b/i.test(t.text));
      assert.deepEqual(leaked, [], `M2: badToken="${badToken}" must emit zero NaN/undefined/NAN/UNDEFINED texts (got ${JSON.stringify(leaked)})`);

      const modeBoxTexts = mainCanvas.tracker.texts
        .filter(t => t.x >= modeBox.x && t.x <= modeBox.x + modeBox.w && t.y >= modeBox.y && t.y <= modeBox.y + modeBox.h)
        .map(t => t.text.trim())
        .filter(Boolean);
      assert.ok(modeBoxTexts.includes("HEAD UP"), `M2: mode box must stay non-empty ("HEAD UP" from HU fallback) for "${badToken}" (got ${JSON.stringify(modeBoxTexts)})`);

      const tmRmBoxTexts = mainCanvas.tracker.texts
        .filter(t => t.x >= tmRmBox.x && t.x <= tmRmBox.x + tmRmBox.w && t.y >= tmRmBox.y && t.y <= tmRmBox.y + tmRmBox.h)
        .map(t => t.text.trim())
        .filter(Boolean);
      assert.ok(tmRmBoxTexts.includes("RM"), `M2: tm_rm box must fall back to "RM" for "${badToken}" (got ${JSON.stringify(tmRmBoxTexts)})`);
    }
  }

  // ---- M3: Complete trail-flush transitions (4 transitions + same-product dimension switches) ----
  {
    const countRgbaDiff = (a, bArr) => {
      let diff = 0;
      for (let i = 0; i < a.length; i += 4) {
        if (a[i] !== bArr[i] || a[i + 1] !== bArr[i + 1] || a[i + 2] !== bArr[i + 2] || a[i + 3] !== bArr[i + 3]) {
          diff += 1;
        }
      }
      return diff;
    };

    const scenHarbor = FAR2127_SCENARIOS.find(item => item.id === "far2127-clutter-harbor");
    assert.ok(scenHarbor, "M3: clutter-harbor scenario required");
    const m3TrailBase = {
      ...txBase,
      presentationMode: "NU",
      effectiveModes: { ...txBase.effectiveModes, presentationMode: "NU", hdgValid: true },
      ringsOn: false,
      hlOffHeld: true,
      brill: { screenPct: 100, ringsPct: 0, hlPct: 20, marksPct: 20 },
      dsp: { ...txBase.dsp, gain: 55, ir: "OFF", acSea: 0, acRain: 0, seaAutoMode: "MAN", rainAutoMode: "MAN" },
      trails: { mode: "REL", effectiveMode: "REL", time: "3m", narrow: "OFF", osTrail: "OFF", eraseEpoch: 0 },
      instructorOverrides: { ...txBase.instructorOverrides, seaState: 4, rainRate: 2, interference: 2, helmDeg: -1, speedKn: -1 },
    };
    const hb = bootBridgeToTx(scenHarbor, { ticks: 1 });

    // (a) seed: undefined -> 99999 at same simTick=5
    {
      const scenNoSeed = { ...scenHarbor };
      delete scenNoSeed.seed;
      const scenSeed99999 = { ...scenHarbor, seed: 99999 };
      const dirty = makeRendererWithPixelMock();
      const fresh = makeRendererWithPixelMock();
      for (let tk = 1; tk <= 5; tk++) {
        dirty.renderer.render({
          state: { ...m3TrailBase, simTick: tk },
          worldState: hb.maritimeWorld,
          scenario: scenNoSeed,
          visualAzimuthDeg: 270,
          nowMs: tk * 1000,
        });
      }
      dirty.renderer.render({
        state: { ...m3TrailBase, simTick: 5 },
        worldState: hb.maritimeWorld,
        scenario: scenSeed99999,
        visualAzimuthDeg: 270,
        nowMs: 5000,
      });
      fresh.renderer.render({
        state: { ...m3TrailBase, simTick: 5 },
        worldState: hb.maritimeWorld,
        scenario: scenSeed99999,
        visualAzimuthDeg: 270,
        nowMs: 5000,
      });
      assert.equal(countRgbaDiff(dirty.mainCanvas._rgba, fresh.mainCanvas._rgba), 0, "M3a: seed undefined->99999 same-tick must leave 0 stale trail pixels");
    }

    // (b) seed: 11111 -> 99999 across next tick (simTick 5 -> 6)
    {
      const scen11111 = { ...scenHarbor, seed: 11111 };
      const scen99999 = { ...scenHarbor, seed: 99999 };
      const dirty = makeRendererWithPixelMock();
      const fresh = makeRendererWithPixelMock();
      for (let tk = 1; tk <= 5; tk++) {
        dirty.renderer.render({
          state: { ...m3TrailBase, simTick: tk },
          worldState: hb.maritimeWorld,
          scenario: scen11111,
          visualAzimuthDeg: 270,
          nowMs: tk * 1000,
        });
      }
      dirty.renderer.render({
        state: { ...m3TrailBase, simTick: 6 },
        worldState: hb.maritimeWorld,
        scenario: scen99999,
        visualAzimuthDeg: 270,
        nowMs: 6000,
      });
      fresh.renderer.render({
        state: { ...m3TrailBase, simTick: 6 },
        worldState: hb.maritimeWorld,
        scenario: scen99999,
        visualAzimuthDeg: 270,
        nowMs: 6000,
      });
      assert.equal(countRgbaDiff(dirty.mainCanvas._rgba, fresh.mainCanvas._rgba), 0, "M3b: seed 11111->99999 next-tick must leave 0 stale trail pixels");
    }

    // (c) worldA -> null at same simTick=5
    {
      const worldA = {
        simTick: 5,
        ownship: { lat: 10.35, lon: 107.0, hdgDeg: 0, cogDeg: 0, sogKn: 0, stwKn: 0 },
        targets: [{ mmsi: "WA-1", lat: 10.35 + 2.5 / 60, lon: 107.0, rcsSqm: 8000 }],
      };
      const cleanTrailState = {
        ...m3TrailBase,
        instructorOverrides: { ...txBase.instructorOverrides, seaState: 0, rainRate: 0, interference: 0, helmDeg: -1, speedKn: -1 },
      };
      const dirty = makeRendererWithPixelMock();
      const fresh = makeRendererWithPixelMock();
      for (let tk = 1; tk <= 5; tk++) {
        dirty.renderer.render({
          state: { ...cleanTrailState, simTick: tk },
          worldState: worldA,
          scenario: scenOpenSea,
          visualAzimuthDeg: 270,
          nowMs: tk * 1000,
        });
      }
      dirty.renderer.render({
        state: { ...cleanTrailState, simTick: 5 },
        worldState: null,
        scenario: scenOpenSea,
        visualAzimuthDeg: 270,
        nowMs: 5000,
      });
      fresh.renderer.render({
        state: { ...cleanTrailState, simTick: 5 },
        worldState: null,
        scenario: scenOpenSea,
        visualAzimuthDeg: 270,
        nowMs: 5000,
      });
      assert.equal(countRgbaDiff(dirty.mainCanvas._rgba, fresh.mainCanvas._rgba), 0, "M3c: worldA->null same-tick must leave 0 stale trail pixels");
    }

    // (d) external echoA -> echoB at same simTick=5
    {
      const gridA = new Uint8Array(360 * 200);
      const gridB = new Uint8Array(360 * 200);
      for (let az = 20; az <= 40; az++) {
        for (let r = 40; r <= 80; r++) gridA[az * 200 + r] = 240;
      }
      for (let az = 200; az <= 220; az++) {
        for (let r = 80; r <= 120; r++) gridB[az * 200 + r] = 240;
      }
      const echoA = { grid: gridA, bearingBins: 360, rangeBins: 200 };
      const echoB = { grid: gridB, bearingBins: 360, rangeBins: 200 };
      const dirty = makeRendererWithPixelMock();
      const fresh = makeRendererWithPixelMock();
      for (let tk = 1; tk <= 5; tk++) {
        dirty.renderer.render({
          state: { ...m3TrailBase, simTick: tk },
          echoResult: echoA,
          visualAzimuthDeg: 270,
          nowMs: tk * 1000,
        });
      }
      dirty.renderer.render({
        state: { ...m3TrailBase, simTick: 5 },
        echoResult: echoB,
        visualAzimuthDeg: 270,
        nowMs: 5000,
      });
      fresh.renderer.render({
        state: { ...m3TrailBase, simTick: 5 },
        echoResult: echoB,
        visualAzimuthDeg: 270,
        nowMs: 5000,
      });
      assert.equal(countRgbaDiff(dirty.mainCanvas._rgba, fresh.mainCanvas._rgba), 0, "M3d: external echoA->echoB same-tick must leave 0 stale trail pixels");
    }

    // (e) same-product dimension switch (360x512 -> 720x256, identical product 184,320) & upsample switch (360x1000 -> 450x800)
    {
      const g360x512 = new Uint8Array(360 * 512);
      for (let az = 85; az <= 95; az++) {
        for (let r = 200; r <= 280; r++) g360x512[az * 512 + r] = 240;
      }
      const g720x256 = new Uint8Array(720 * 256);
      for (let az = 350; az <= 370; az++) {
        for (let r = 100; r <= 140; r++) g720x256[az * 256 + r] = 240;
      }
      const dirty = makeRendererWithPixelMock();
      const fresh = makeRendererWithPixelMock();
      for (let tk = 1; tk <= 3; tk++) {
        dirty.renderer.render({
          state: { ...m3TrailBase, simTick: tk },
          echoResult: { grid: g360x512, bearingBins: 360, rangeBins: 512 },
          visualAzimuthDeg: 270,
          nowMs: tk * 1000,
        });
      }
      dirty.renderer.render({
        state: { ...m3TrailBase, simTick: 4 },
        echoResult: { grid: g720x256, bearingBins: 720, rangeBins: 256 },
        visualAzimuthDeg: 270,
        nowMs: 4000,
      });
      fresh.renderer.render({
        state: { ...m3TrailBase, simTick: 4 },
        echoResult: { grid: g720x256, bearingBins: 720, rangeBins: 256 },
        visualAzimuthDeg: 270,
        nowMs: 4000,
      });
      assert.equal(countRgbaDiff(dirty.mainCanvas._rgba, fresh.mainCanvas._rgba), 0, "M3e: 360x512 -> 720x256 same-product switch must flush trails cleanly");

      // High-res upsample same-product switch: 360x1000 -> 450x800 (both fullLen=360,000, rangeBins>512)
      const g360x1000 = new Uint8Array(360 * 1000);
      for (let az = 85; az <= 95; az++) {
        for (let r = 400; r <= 550; r++) g360x1000[az * 1000 + r] = 240;
      }
      const g450x800 = new Uint8Array(450 * 800);
      for (let az = 220; az <= 230; az++) {
        for (let r = 320; r <= 440; r++) g450x800[az * 800 + r] = 240;
      }
      const upDirty = makeRendererWithPixelMock();
      const upFresh = makeRendererWithPixelMock();
      for (let tk = 1; tk <= 3; tk++) {
        upDirty.renderer.render({
          state: { ...m3TrailBase, simTick: tk },
          echoResult: { grid: g360x1000, bearingBins: 360, rangeBins: 1000 },
          visualAzimuthDeg: 270,
          nowMs: tk * 1000,
        });
      }
      upDirty.renderer.render({
        state: { ...m3TrailBase, simTick: 4 },
        echoResult: { grid: g450x800, bearingBins: 450, rangeBins: 800 },
        visualAzimuthDeg: 270,
        nowMs: 4000,
      });
      upFresh.renderer.render({
        state: { ...m3TrailBase, simTick: 4 },
        echoResult: { grid: g450x800, bearingBins: 450, rangeBins: 800 },
        visualAzimuthDeg: 270,
        nowMs: 4000,
      });
      assert.equal(countRgbaDiff(upDirty.mainCanvas._rgba, upFresh.mainCanvas._rgba), 0, "M3e: 360x1000 -> 450x800 same-product upsample switch must match fresh renderer");
    }
  }

  // ---- M4: projectFar2127DxDyToScreen exact normalized inPpiDisk (zero float cancellation at ppiCenterX/Y=1e308) ----
  {
    const pOutside = projectFar2127DxDyToScreen(100, 100, {
      ppiCenterX: 1e308,
      ppiCenterY: 1e308,
      ppiRadius: 430,
      rangeNm: 6,
    });
    assert.equal(pOutside.inPpiDisk, false, `M4: target at (100,100) NM on 6 NM disk must be inPpiDisk===false even at ppiCenter=1e308 (got ${JSON.stringify(pOutside)})`);
    const pInside = projectFar2127DxDyToScreen(1, 1, {
      ppiCenterX: 1e308,
      ppiCenterY: 1e308,
      ppiRadius: 430,
      rangeNm: 6,
    });
    assert.equal(pInside.inPpiDisk, true, `M4: target at (1,1) NM on 6 NM disk must remain inPpiDisk===true at ppiCenter=1e308`);
  }
});

test("15. WCAG 2.1 AA >= 4.5:1 contrast across all 6 palettes & 3-deg phosphor rasterKey caching", () => {
  const relLum = hex => {
    const [r, g, b] = parseCssColor(hex);
    const chan = v => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b);
  };
  const contrastRatio = (fgHex, bgHex) => {
    const l1 = relLum(fgHex);
    const l2 = relLum(bgHex);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };

  for (const id of FAR2127_PALETTE_IDS) {
    const pal = FAR2127_COLOR_PALETTES[id];
    for (const token of ["textPrimary", "textSecondary", "textMuted", "dangerColor"]) {
      const vsPanel = contrastRatio(pal[token], pal.panelBg);
      const vsHover = contrastRatio(pal[token], pal.panelBgHover);
      assert.ok(
        vsPanel >= 4.5,
        `${id}.${token} (${pal[token]}) vs panelBg (${pal.panelBg}) contrast ${vsPanel.toFixed(2)}:1 < 4.5:1`
      );
      assert.ok(
        vsHover >= 4.5,
        `${id}.${token} (${pal[token]}) vs panelBgHover (${pal.panelBgHover}) contrast ${vsHover.toFixed(2)}:1 < 4.5:1`
      );
    }
  }

  // 3-degree phosphor rasterKey quantization: sub-step within same bucket reuses RGBA buffer while >= 3 deg re-rasterizes
  const scen = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  const b = bootBridgeToTx(scen, { ticks: 1 });
  const { mainCanvas, renderer } = makeRendererWithPixelMock();

  renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 30.0, nowMs: 1000 });
  const pass1 = renderer.getMetrics().rasterPasses;
  const frameAt30 = inspectPixelCanvas(mainCanvas).frameHash;

  // 30.0 / 3 = 10 and 31.0 / 3 = 10.33 -> Math.round = 10 (same phosphor bucket, zero redundant 860x860 RGBA pass)
  renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 31.0, nowMs: 1008 });
  assert.equal(renderer.getMetrics().rasterPasses, pass1, "sub-3-deg sweep step inside same bucket must reuse cached RGBA buffer");

  // 33.0 / 3 = 11 -> next phosphor bucket triggers fresh RGBA raster pass & distinct frameHash
  renderer.render({ state: devState(b), worldState: b.maritimeWorld, scenario: scen, visualAzimuthDeg: 33.0, nowMs: 1024 });
  assert.equal(renderer.getMetrics().rasterPasses, pass1 + 1, "3-deg sweep step into next bucket must trigger phosphor raster pass");
  assert.notEqual(inspectPixelCanvas(mainCanvas).frameHash, frameAt30, "3-deg sweep step must visibly update canvas frameHash");
});



