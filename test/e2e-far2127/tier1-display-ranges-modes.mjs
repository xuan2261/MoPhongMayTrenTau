/**
 * FURUNO FAR-2127 Opaque-Box E2E Suite — Tier 1, Suite 2
 * SXGA 1280x1024 Console & 51 Boxes, 6 Color Palettes & Brilliance,
 * 11 IMO / 18 Non-IMO Range Scales & Pulses, Presentation/Motion Modes,
 * Speed & Stabilization (SEA/GND STAB), Off-Center (75%) & 2x ZOOM (T1-051..T1-082)
 * Covers: F11(6), F12(5), F13(6), F14(5), F15(5), F16(5) = 32 tests.
 *
 * STRICT OPAQUE-BOX: ZERO top-level imports of src/devices/far2127/* or web/far2127/*.
 * Every target module is loaded lazily inside async run() via helpers/module-loader.mjs.
 */
import assert from "node:assert/strict";
import {
  loadAdapter,
  loadModel,
  loadPpiRenderer,
  loadScenarios,
  loadSignal,
  loadSpec,
  readWorkspaceText,
} from "./helpers/module-loader.mjs";
import {
  asBool,
  assertDeepFrozen,
  createFarBridgeDriver,
  findScreenBoxCenter,
  getDisplayInfo,
  getDspInfo,
  getMeasurementInfo,
  getMenuInfo,
  getPowerMode,
  getPresentationInfo,
  getRangeInfo,
} from "./helpers/session-driver.mjs";
import {
  EXPECTED_FAR2127_ECHO_COLORS,
  EXPECTED_FAR2127_IMO_RANGES,
  EXPECTED_FAR2127_NON_IMO_RANGES,
  EXPECTED_FAR2127_PALETTES,
  EXPECTED_FAR2127_PULSES,
  EXPECTED_FAR2127_SCREEN_BOX_IDS,
  EXPECTED_FAR2127_SCREEN_GEOMETRY,
  binForRange,
  buildSyntheticFarScenario,
  computePulseRadialFootprintM,
  computeRadarSnrDb,
  evalFar2127GridStrict,
  radialSpanAtAzimuth,
  sectorEnergy,
} from "./helpers/signal-oracle.mjs";
import {assertNoBannedApis} from "./tier1-ui-trainer-packaging.mjs";

export const TIER = 1;
export const SUITE = "tier1-display-ranges-modes";

// ============================================================================
// Self-Contained Anti-Fragile Opaque-Box Helpers (AF-01..AF-12)
// ============================================================================

function bootToTx(drv) {
  drv.powerOnToTransmit({fastWarmup: true});
  assert.equal(getPowerMode(drv), "transmit", "Radar must reach transmit after fastWarmup + stby_tx");
}

function normPalette(val) {
  return String(val ?? "").trim().toUpperCase().replace(/[\s_]+/g, "-");
}

function normPresMode(val) {
  const s = String(val ?? "").trim().toUpperCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (/STERN/.test(s)) return "STERN UP";
  if (/HU\s*STAB|HU\s*TB|HEAD.*STAB/.test(s)) return "HU STAB";
  if (/^(?:HU|H\s*UP|HEAD(?:ING)?\s*UP)(?:\s+(?:RM|TM))?$/.test(s)) return "HU";
  if (/^(?:CU|C\s*UP|COURSE\s*UP)(?:\s+(?:RM|TM))?$/.test(s)) return "CU";
  if (/^(?:NU|N\s*UP|NORTH\s*UP)(?:\s+(?:RM|TM))?$/.test(s)) return "NU";
  return s;
}

function normMotion(val) {
  const s = String(val ?? "").trim().toUpperCase();
  if (/^TM$|TRUE/.test(s)) return "TM";
  if (/^RM$|REL/.test(s)) return "RM";
  return s;
}

function shortestAngleDiff(a, b) {
  return Math.abs((((a - b) % 360) + 540) % 360 - 180);
}

function pickFinite(...vals) {
  for (const v of vals) {
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return null;
}

function readEnabled(raw) {
  if (typeof raw === "boolean") return raw;
  if (raw && typeof raw === "object") return asBool(raw.enabled ?? raw.on ?? raw.active ?? raw.visible, false);
  return asBool(raw, false);
}

function readOffCenter(drv) {
  const p = drv.probe();
  const raw = getRangeInfo(p).offCenter ?? p.offCenter ?? p.display?.offCenter;
  if (typeof raw === "boolean") {
    const x = pickFinite(p.offCenterX, p.offCenterXFrac, 0) ?? 0;
    const y = pickFinite(p.offCenterY, p.offCenterYFrac, 0) ?? 0;
    return {enabled: raw, x, y, normR: Math.hypot(x, y)};
  }
  if (raw && typeof raw === "object") {
    const enabled = asBool(raw.enabled ?? raw.active ?? raw.on, false);
    const x = pickFinite(raw.xFrac, raw.normX, raw.dxFrac, raw.x, raw.dx, 0) ?? 0;
    const y = pickFinite(raw.yFrac, raw.normY, raw.dyFrac, raw.y, raw.dy, 0) ?? 0;
    const rawNorm = pickFinite(raw.normR, raw.radiusFrac, raw.rFrac);
    // If x/y are expressed in pixels (> 1.5), normalize by ppiRadius (430)
    const computedNorm = Math.hypot(x, y) > 1.5 ? Math.hypot(x, y) / 430 : Math.hypot(x, y);
    return {enabled, x, y, normR: rawNorm ?? computedNorm};
  }
  return {enabled: false, x: 0, y: 0, normR: 0};
}

function readZoom(drv) {
  const p = drv.probe();
  const raw = getRangeInfo(p).zoom ?? p.zoom ?? p.display?.zoom;
  if (typeof raw === "boolean") {
    return {enabled: raw, factor: raw ? 2 : 1};
  }
  if (typeof raw === "number") {
    return {enabled: raw > 1, factor: raw};
  }
  if (raw && typeof raw === "object") {
    const enabled = asBool(raw.enabled ?? raw.active ?? raw.on, false);
    const factor = pickFinite(raw.factor, raw.scale, raw.magnification, enabled ? 2 : 1);
    return {enabled, factor};
  }
  return {enabled: false, factor: 1};
}

function readTmOffset(drv, {forcePx = false} = {}) {
  const p = drv.probe();
  const s = drv.state();
  const tm =
    (p.tmOffset && typeof p.tmOffset === "object" ? p.tmOffset : null) ??
    (p.trueMotion && typeof p.trueMotion === "object" ? p.trueMotion : null) ??
    (p.presentation?.tmOffset && typeof p.presentation.tmOffset === "object" ? p.presentation.tmOffset : null) ??
    (s?.tmOffset && typeof s.tmOffset === "object" ? s.tmOffset : null) ??
    (s?.trueMotion && typeof s.trueMotion === "object" ? s.trueMotion : null) ??
    {};
  const explicitNormR = pickFinite(tm.normR, tm.radiusFrac, p.tmOffsetNormR);
  const fracX = pickFinite(tm.xFrac, tm.normX);
  const fracY = pickFinite(tm.yFrac, tm.normY);
  const pxX = pickFinite(tm.xPx, tm.dxPx);
  const pxY = pickFinite(tm.yPx, tm.dyPx);
  const genX = pickFinite(tm.x, p.tmOffsetX, s?.tmOffsetX);
  const genY = pickFinite(tm.y, p.tmOffsetY, s?.tmOffsetY);
  const nmX = pickFinite(tm.dxNm, tm.xNm);
  const nmY = pickFinite(tm.dyNm, tm.yNm);

  let rawX = 0;
  let rawY = 0;
  let unitKind = "norm";
  if (fracX !== null || fracY !== null) {
    rawX = fracX ?? 0;
    rawY = fracY ?? 0;
    unitKind = "norm";
  } else if (pxX !== null || pxY !== null) {
    rawX = pxX ?? 0;
    rawY = pxY ?? 0;
    unitKind = "px";
  } else if (genX !== null || genY !== null) {
    rawX = genX ?? 0;
    rawY = genY ?? 0;
    unitKind = "generic";
  } else if (nmX !== null || nmY !== null) {
    rawX = nmX ?? 0;
    rawY = nmY ?? 0;
    unitKind = "nm";
  }

  const rangeNm = getRangeInfo(p).rangeNm ?? 1;
  const mag = Math.hypot(rawX, rawY);
  let x = rawX;
  let y = rawY;
  let normR = explicitNormR;
  const isGenericPx = explicitNormR === null && unitKind === "generic" && (forcePx || mag > 1.5);

  if (explicitNormR !== null) {
    if (mag > 1e-9) {
      const scale = explicitNormR / mag;
      x = rawX * scale;
      y = rawY * scale;
    } else {
      x = 0;
      y = 0;
    }
  } else if (unitKind === "nm") {
    const div = Math.max(0.01, rangeNm);
    x = rawX / div;
    y = rawY / div;
    normR = mag / div;
  } else if (unitKind === "px" || isGenericPx) {
    x = rawX / 430;
    y = rawY / 430;
    normR = mag / 430;
  } else {
    normR = mag;
  }

  const resetCount = pickFinite(
    tm.resetCount,
    tm.autoResetCount,
    p.tmResetCount,
    s?.tmResetCount,
    0,
  ) ?? 0;
  return {x, y, normR, resetCount, isGenericPx};
}

function findSpecExport(specMod, predicate, label) {
  for (const [name, val] of Object.entries(specMod)) {
    if (val && typeof val === "object" && predicate(val, name)) {
      return {name, value: val};
    }
  }
  assert.fail(`Required spec export for ${label} not found in src/devices/far2127/spec.mjs (exports: ${Object.keys(specMod).join(", ")})`);
}

function findSettingSlot(bag, patterns) {
  const topKeys = Object.keys(bag);
  for (const pat of patterns) {
    const key = topKeys.find(k => (pat instanceof RegExp ? pat.test(k) : k === pat));
    if (key !== undefined) return {container: bag, key, path: key};
  }
  for (const groupKey of topKeys) {
    const sub = bag[groupKey];
    if (!sub || typeof sub !== "object" || Array.isArray(sub)) continue;
    const subKeys = Object.keys(sub);
    for (const pat of patterns) {
      const key = subKeys.find(k => (pat instanceof RegExp ? pat.test(k) : k === pat));
      if (key !== undefined) return {container: sub, key, path: `${groupKey}.${key}`};
    }
  }
  return null;
}

function listDiscoverableKeys(bag) {
  const keys = [];
  for (const k of Object.keys(bag)) {
    keys.push(k);
    const sub = bag[k];
    if (sub && typeof sub === "object" && !Array.isArray(sub)) {
      for (const sk of Object.keys(sub)) {
        keys.push(`${k}.${sk}`);
      }
    }
  }
  return keys;
}

function patchFarSettings(drv, modelMod, patterns, valueOrFn, label) {
  const encoded = modelMod.encodeFar2127Settings(drv.state());
  const asString = typeof encoded === "string";
  const root = asString ? JSON.parse(encoded) : structuredClone(encoded);
  assert.ok(root && typeof root === "object", "encodeFar2127Settings must return an object or JSON string");
  const hasEnvelopeSettings =
    !Array.isArray(root) && root.settings && typeof root.settings === "object" && !Array.isArray(root.settings);
  const bag = hasEnvelopeSettings ? root.settings : root;
  const slot = findSettingSlot(bag, patterns);
  assert.ok(
    slot !== null,
    `Required FAR-2127 setting key for ${label} not found in encoded settings keys: [${listDiscoverableKeys(bag).join(", ")}]`,
  );
  const prevVal = slot.container[slot.key];
  const desired = typeof valueOrFn === "function" ? valueOrFn(prevVal) : valueOrFn;
  const candidates = [desired];
  if (typeof desired === "string") {
    if (desired.includes("-")) candidates.push(desired.replace(/-/g, "_"));
    if (desired.includes("_")) candidates.push(desired.replace(/_/g, "-"));
    if (desired !== desired.toLowerCase()) candidates.push(desired.toLowerCase());
    if (desired !== desired.toUpperCase()) candidates.push(desired.toUpperCase());
  } else if (typeof desired === "boolean" && typeof prevVal === "string") {
    candidates.push(desired ? "IMO" : "NON_IMO", desired ? "IMO" : "NON-IMO");
  }

  let lastErr = null;
  for (const cand of candidates) {
    slot.container[slot.key] = cand;
    const payloads = asString
      ? (hasEnvelopeSettings ? [JSON.stringify(root), root, bag, JSON.stringify(bag)] : [JSON.stringify(root), root])
      : (hasEnvelopeSettings ? [root, bag] : [root]);
    for (const payload of payloads) {
      try {
        const decoded = modelMod.decodeFar2127Settings(payload);
        drv.restoreSettings(decoded);
        return {key: slot.path, appliedValue: cand};
      } catch (err) {
        lastErr = err;
      }
    }
  }
  throw lastErr ?? new Error(`Failed to patch setting ${label} (${slot.path})`);
}

function stepToRangeNm(drv, targetNm) {
  for (let i = 0; i < 24; i++) {
    const cur = getRangeInfo(drv).rangeNm;
    if (cur !== null && Math.abs(cur - targetNm) < 1e-6) return cur;
    if (cur === null || cur < targetNm) {
      drv.press("range_plus");
    } else {
      drv.press("range_minus");
    }
  }
  const finalNm = getRangeInfo(drv).rangeNm;
  assert.ok(
    finalNm !== null && Math.abs(finalNm - targetNm) < 1e-6,
    `Failed to step range to ${targetNm} NM (landed on ${finalNm})`,
  );
  return finalNm;
}

function setKnobLevel(drv, ctrl, readFn, targetPct) {
  drv.analog(ctrl, targetPct);
  let cur = readFn(drv);
  if (cur !== null && Math.abs(cur - targetPct) <= 6) return cur;
  if (targetPct > 0 && cur !== null && cur < targetPct * 0.3) {
    drv.analog(ctrl, Math.min(1000, targetPct * 10));
    cur = readFn(drv);
    if (cur !== null && Math.abs(cur - targetPct) <= 6) return cur;
  }
  for (let i = 0; i < 40 && cur !== null && Math.abs(cur - targetPct) > 4; i++) {
    drv.rotate(ctrl, cur < targetPct ? 2 : -2);
    const next = readFn(drv);
    if (next === cur) break;
    cur = next;
  }
  return readFn(drv);
}

function cycleToPresMode(drv, targetMode) {
  for (let i = 0; i < 10; i++) {
    if (normPresMode(getPresentationInfo(drv).presentationMode) === targetMode) return;
    drv.press("mode");
  }
  assert.equal(
    normPresMode(getPresentationInfo(drv).presentationMode),
    targetMode,
    `Failed to cycle presentation mode to ${targetMode}`,
  );
}

function ensureMotionMode(drv, targetMotion, screenBoxes) {
  if (normMotion(getPresentationInfo(drv).motionMode) === targetMotion) return;
  drv.clickScreenBox("tm_rm", screenBoxes, {button: "left"});
  assert.equal(
    normMotion(getPresentationInfo(drv).motionMode),
    targetMotion,
    `Failed to switch motion mode to ${targetMotion}`,
  );
}

function buildRadarStateForGrid(drv, modelMod, flatOverrides = {}) {
  const st = drv.state();
  let encodedObj = {};
  if (modelMod && typeof modelMod.encodeFar2127Settings === "function") {
    const raw = modelMod.encodeFar2127Settings(st);
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    encodedObj = parsed?.settings && typeof parsed.settings === "object" ? parsed.settings : (parsed ?? {});
  }
  const pr = drv.probe();
  const rng = getRangeInfo(pr);
  const dsp = getDspInfo(pr);
  return {
    ...encodedObj,
    ...(st && typeof st === "object" ? st : {}),
    rangeNm: rng.rangeNm ?? st?.rangeNm ?? 6,
    pulse: rng.pulse ?? st?.pulse ?? "M2",
    gain: dsp.gain ?? st?.gain ?? 60,
    acSea: dsp.acSea ?? st?.acSea ?? 0,
    acSeaAuto: dsp.acSeaAuto,
    acRain: dsp.acRain ?? st?.acRain ?? 0,
    acRainAuto: dsp.acRainAuto,
    tune: dsp.tune ?? st?.tune ?? 50,
    tuneAuto: dsp.tuneAuto,
    ...flatOverrides,
  };
}

// ============================================================================
// TIER 1 SUITE 2 TESTS (T1-051..T1-082: F11–F16)
// ============================================================================

export const TESTS = [
  // --------------------------------------------------------------------------
  // F11: 1280x1024 SXGA Landscape Console & 51 Interactive Boxes (T1-051..T1-056)
  // --------------------------------------------------------------------------
  {
    id: "T1-051",
    name: "FAR2127_SCREEN_GEOMETRY Exact SXGA 1280x1024 Dimensions & PPI Circle Constants",
    features: ["F11"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_GEOMETRY} = await loadSpec();
      assertDeepFrozen(FAR2127_SCREEN_GEOMETRY, "FAR2127_SCREEN_GEOMETRY");
      assert.deepEqual(FAR2127_SCREEN_GEOMETRY, EXPECTED_FAR2127_SCREEN_GEOMETRY);

      const {width, height, ppiCenterX, ppiCenterY, ppiRadius} = FAR2127_SCREEN_GEOMETRY;
      assert.ok(ppiCenterX - ppiRadius >= 0 && ppiCenterY - ppiRadius >= 0, "PPI circle must fit inside top/left canvas bounds");
      assert.ok(ppiCenterY + ppiRadius <= height, "PPI circle must fit inside vertical 1024px height");
      assert.ok(width - (ppiCenterX + ppiRadius) >= 300, "Landscape SXGA layout must reserve >= 300px right data panel");
    },
  },

  {
    id: "T1-052",
    name: "All 51 Canonical FAR2127_SCREEN_BOXES Exist, Are Deeply Frozen & Strictly In-Bounds",
    features: ["F11"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      assertDeepFrozen(FAR2127_SCREEN_BOXES, "FAR2127_SCREEN_BOXES");
      assert.equal(EXPECTED_FAR2127_SCREEN_BOX_IDS.length, 51);

      for (const boxId of EXPECTED_FAR2127_SCREEN_BOX_IDS) {
        const c = findScreenBoxCenter(boxId, FAR2127_SCREEN_BOXES);
        assert.ok(c.rect.w > 0 && c.rect.h > 0, `Box "${boxId}" has non-positive dimensions`);
        assert.ok(c.rect.x >= 0 && c.rect.y >= 0, `Box "${boxId}" has negative origin`);
        assert.ok(
          c.rect.x + c.rect.w <= 1280 && c.rect.y + c.rect.h <= 1024,
          `Box "${boxId}" overflows 1280x1024 SXGA frame: ${JSON.stringify(c.rect)}`,
        );
      }
    },
  },

  {
    id: "T1-053",
    name: "hitTestFar2127Screen(x, y) Maps All 51 Box Centers Unambiguously with Zero Collisions",
    features: ["F11"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES, hitTestFar2127Screen} = await loadSpec();

      for (const boxId of EXPECTED_FAR2127_SCREEN_BOX_IDS) {
        const c = findScreenBoxCenter(boxId, FAR2127_SCREEN_BOXES);
        const hit = hitTestFar2127Screen(c.x, c.y);
        assert.equal(hit.region, "box", `hitTest(${c.x},${c.y}) for "${boxId}" must return region "box", got "${hit.region}"`);
        assert.equal(hit.boxId, boxId, `hitTest(${c.x},${c.y}) collided: expected "${boxId}", got "${hit.boxId}"`);
        for (const k of ["ppiDx", "ppiDy", "ppiNormR", "ppiBearingDeg"]) {
          assert.ok(Object.hasOwn(hit, k) && Number.isFinite(hit[k]), `hitTest missing finite field "${k}" for "${boxId}"`);
        }
      }
    },
  },

  {
    id: "T1-054",
    name: "hitTestFar2127Screen(x, y) Accurate PPI Polar Projection (Center, Cardinals, Rim) & Outside",
    features: ["F11"],
    edgeCases: [],
    async run() {
      const {hitTestFar2127Screen} = await loadSpec();

      const center = hitTestFar2127Screen(500, 512);
      assert.equal(center.region, "ppi");
      assert.equal(center.boxId, null);
      assert.equal(center.ppiDx, 0);
      assert.equal(center.ppiDy, 0);
      assert.equal(center.ppiNormR, 0);

      const cardinals = [
        {x: 500, y: 297, brg: 0},
        {x: 715, y: 512, brg: 90},
        {x: 500, y: 727, brg: 180},
        {x: 285, y: 512, brg: 270},
      ];
      for (const pt of cardinals) {
        const h = hitTestFar2127Screen(pt.x, pt.y);
        assert.equal(h.region, "ppi", `Cardinal (${pt.x},${pt.y}) must hit PPI`);
        assert.equal(h.boxId, null);
        assert.ok(Math.abs(h.ppiNormR - 0.5) < 0.02, `Expected ppiNormR ~0.5 at (${pt.x},${pt.y}), got ${h.ppiNormR}`);
        assert.ok(shortestAngleDiff(h.ppiBearingDeg, pt.brg) < 1.0, `Expected ${pt.brg}° at (${pt.x},${pt.y}), got ${h.ppiBearingDeg}°`);
      }

      const rim = hitTestFar2127Screen(500, 92);
      assert.equal(rim.region, "ppi");
      assert.ok(rim.ppiNormR > 0.95 && rim.ppiNormR <= 1.0, `Near-rim normR expected ~0.977, got ${rim.ppiNormR}`);

      for (const [ox, oy] of [[-10, -10], [1300, 1050]]) {
        const out = hitTestFar2127Screen(ox, oy);
        assert.equal(out.region, "outside", `Out-of-bounds (${ox},${oy}) must return region "outside"`);
        assert.equal(out.boxId, null);
      }
    },
  },

  {
    id: "T1-055",
    name: "Interactive SXGA Screen Box Clicks Drive Controls Across All 5 Screen Regions",
    features: ["F11"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);

      // Top-Left region: range & ir
      const r0 = getRangeInfo(drv).rangeNm;
      drv.clickScreenBox("range", FAR2127_SCREEN_BOXES, {button: "left"});
      if (getRangeInfo(drv).rangeNm === r0) drv.rotate("tb_wheel", 1);
      assert.notEqual(getRangeInfo(drv).rangeNm, r0, "Top-Left range box must change rangeNm");

      const ir0 = getDspInfo(drv).ir;
      drv.clickScreenBox("ir", FAR2127_SCREEN_BOXES, {button: "left"});
      assert.notEqual(getDspInfo(drv).ir, ir0, "Top-Left ir box must change IR level");

      // Bottom-Left region: ebl1
      const ebl0 = readEnabled(getMeasurementInfo(drv).ebl1);
      drv.clickScreenBox("ebl1", FAR2127_SCREEN_BOXES, {button: "left"});
      assert.notEqual(readEnabled(getMeasurementInfo(drv).ebl1), ebl0, "Bottom-Left ebl1 box must toggle EBL1");

      // Bottom-Right region: vrm1
      const vrm0 = readEnabled(getMeasurementInfo(drv).vrm1);
      drv.clickScreenBox("vrm1", FAR2127_SCREEN_BOXES, {button: "left"});
      assert.notEqual(readEnabled(getMeasurementInfo(drv).vrm1), vrm0, "Bottom-Right vrm1 box must toggle VRM1");

      // Right Panel region: menu
      assert.equal(getMenuInfo(drv).open, false);
      drv.clickScreenBox("menu", FAR2127_SCREEN_BOXES, {button: "left"});
      assert.equal(getMenuInfo(drv).open, true, "Right Panel menu box must open Main Menu");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-056",
    name: "Static Web SXGA Canvas (1280x1024) & ppi-renderer.mjs Module Export Contract",
    features: ["F11"],
    edgeCases: [],
    async run() {
      const html = await readWorkspaceText("web/far2127/index.html");
      const rendererSrc = await readWorkspaceText("web/far2127/ppi-renderer.mjs");
      const rendererMod = await loadPpiRenderer();

      assert.match(
        html,
        /<canvas\b[^>]*\bwidth=["']1280["'][^>]*\bheight=["']1024["']|<canvas\b[^>]*\bheight=["']1024["'][^>]*\bwidth=["']1280["']/i,
        "web/far2127/index.html must declare a 1280x1024 SXGA <canvas>",
      );

      const exportedFns = Object.entries(rendererMod).filter(([, v]) => typeof v === "function");
      assert.ok(exportedFns.length >= 1, "web/far2127/ppi-renderer.mjs must export at least one renderer function");

      assert.match(
        rendererSrc,
        /FAR2127_SCREEN_GEOMETRY|FAR2127_SCREEN_BOXES/,
        "ppi-renderer.mjs must consume FAR2127_SCREEN_GEOMETRY or FAR2127_SCREEN_BOXES",
      );

      assertNoBannedApis(rendererSrc, "web/far2127/ppi-renderer.mjs", {pureEsm: false});
    },
  },

  // --------------------------------------------------------------------------
  // F12: 6 Color Palettes, Echo Color & Brilliance (T1-057..T1-061)
  // --------------------------------------------------------------------------
  {
    id: "T1-057",
    name: "All 6 Color Palettes (DAY/DUSK/NIGHT x GRY/BLU) Defined & Frozen with Distinct Backgrounds",
    features: ["F12"],
    edgeCases: [],
    async run() {
      const specMod = await loadSpec();
      const cssColorRe = /#[0-9a-f]{3,8}\b|rgba?\([^)]+\)|hsla?\([^)]+\)/i;
      const palExport = findSpecExport(
        specMod,
        val => {
          const raw = JSON.stringify(val);
          if (!cssColorRe.test(raw)) return false;
          const norm = raw.toUpperCase().replace(/_/g, "-");
          return EXPECTED_FAR2127_PALETTES.every(p => norm.includes(p));
        },
        "6 color palettes (DAY/DUSK/NIGHT x GRY/BLU) with CSS color tokens",
      );
      assertDeepFrozen(palExport.value, `spec.${palExport.name}`);

      const entries = Array.isArray(palExport.value)
        ? palExport.value
        : Object.entries(palExport.value).map(([k, v]) => (v && typeof v === "object" && !Array.isArray(v) ? {_key: k, ...v} : {_key: k, value: v}));

      const colorSignatures = new Set();
      for (const pal of EXPECTED_FAR2127_PALETTES) {
        const entry = entries.find(e => {
          if (!e) return false;
          const tags = typeof e === "object" ? [e._key, e.id, e.code, e.name, e.key] : [e];
          return tags.some(t => t !== undefined && t !== null && normPalette(t) === pal);
        });
        assert.ok(entry, `Palette spec missing entry for ${pal}`);
        const entryJson = JSON.stringify(entry);
        const matches = entryJson.match(new RegExp(cssColorRe.source, "gi")) ?? [];
        assert.ok(matches.length >= 1, `Palette ${pal} must define valid CSS color tokens`);
        colorSignatures.add(matches[0].toLowerCase());
      }
      assert.ok(
        colorSignatures.size >= 4,
        `Palettes must expose distinct DAY/DUSK/NIGHT x GRY/BLU backgrounds (unique colors: ${colorSignatures.size})`,
      );
    },
  },

  {
    id: "T1-058",
    name: "Live Selection & Cycling Across All 6 Color Palettes Updates probeFar2127",
    features: ["F12"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      const beforeKey = {palette: getDisplayInfo(drv).palette, brill: getDisplayInfo(drv).brill};
      drv.press("brill_cycle");
      const afterKey = {palette: getDisplayInfo(drv).palette, brill: getDisplayInfo(drv).brill};
      if (afterKey.palette === beforeKey.palette && afterKey.brill === beforeKey.brill) {
        drv.clickScreenBox("brill", FAR2127_SCREEN_BOXES, {button: "left"});
      }
      assert.ok(
        getDisplayInfo(drv).palette !== beforeKey.palette || getDisplayInfo(drv).brill !== beforeKey.brill,
        "brill_cycle or SXGA brill box must update palette or brilliance",
      );

      for (const pal of EXPECTED_FAR2127_PALETTES) {
        patchFarSettings(drv, modelMod, [/^(?:color)?palette$/i, /theme/i], pal, `palette ${pal}`);
        assert.equal(
          normPalette(getDisplayInfo(drv).palette),
          pal,
          `probeFar2127 must reflect selected palette ${pal}`,
        );
      }

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-059",
    name: "All 4 Echo Colors (YELLOW, GREEN, WHITE, MULTI) Selectable & Reflected in Probe",
    features: ["F12"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      for (const color of EXPECTED_FAR2127_ECHO_COLORS) {
        patchFarSettings(drv, modelMod, [/echoColor/i], color, `echoColor ${color}`);
        const actual = String(getDisplayInfo(drv).echoColor ?? "").trim().toUpperCase();
        assert.ok(
          actual === color || actual.includes(color),
          `probeFar2127 must report echoColor "${color}", got "${actual}"`,
        );
      }

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-060",
    name: "Screen Brilliance Scales Smoothly Across [20, 100] & Enforces >= 20% Safety Floor",
    features: ["F12"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      for (let i = 0; i < 6; i++) drv.rotate("brill", -20);
      const minBrill = getDisplayInfo(drv).brill;
      assert.ok(minBrill !== null && minBrill >= 20, `Minimum brilliance must be >= 20%, got ${minBrill}`);
      drv.rotate("brill", -20);
      assert.equal(getDisplayInfo(drv).brill, minBrill, "Brilliance must clamp cleanly at lower floor");

      for (let i = 0; i < 6; i++) drv.rotate("brill", 20);
      const maxBrill = getDisplayInfo(drv).brill;
      assert.equal(maxBrill, 100, `Maximum brilliance must clamp at 100%, got ${maxBrill}`);

      drv.rotate("brill", -6);
      const midBrill = getDisplayInfo(drv).brill;
      assert.ok(midBrill > minBrill && midBrill < maxBrill, `Intermediate brilliance must be in (${minBrill}, ${maxBrill}), got ${midBrill}`);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-061",
    name: "Panel Illumination Dimmer Adjusts Independently (0..100) Without Affecting Screen Brilliance",
    features: ["F12"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      const brillBefore = getDisplayInfo(drv).brill;
      assert.ok(brillBefore !== null && brillBefore >= 20);

      for (const dimVal of [0, 45, 90]) {
        patchFarSettings(drv, modelMod, [/panelDimmer/i, /panelIllum/i, /dimmer/i], dimVal, `panelDimmer=${dimVal}`);
        assert.equal(
          getDisplayInfo(drv).panelDimmer,
          dimVal,
          `panelDimmer must read back ${dimVal}`,
        );
        assert.equal(
          getDisplayInfo(drv).brill,
          brillBefore,
          `Changing panelDimmer to ${dimVal} must not mutate screen brilliance (${brillBefore})`,
        );
      }

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // --------------------------------------------------------------------------
  // F13: Range Scales, Rings & Pulse Lengths (IMO 11 / Non-IMO 18) (T1-062..T1-067)
  // --------------------------------------------------------------------------
  {
    id: "T1-062",
    name: "Exact 11 IMO & 18 Non-IMO Range Ladder & Pulse Matrix (S1..L) Spec Parity",
    features: ["F13"],
    edgeCases: [],
    async run() {
      const specMod = await loadSpec();
      const rangeExport = findSpecExport(
        specMod,
        val => {
          const list = Array.isArray(val) ? val : Object.values(val);
          if (list.length < 18) return false;
          const nms = list.map(r => pickFinite(r?.nm, r?.rangeNm, r?.scaleNm)).filter(x => x !== null);
          return nms.includes(0.125) && nms.includes(96) && nms.includes(120);
        },
        "18 Non-IMO / 11 IMO range ladder",
      );
      assertDeepFrozen(rangeExport.value, `spec.${rangeExport.name}`);

      const rawRanges = Array.isArray(rangeExport.value) ? rangeExport.value : Object.values(rangeExport.value);
      assert.equal(rawRanges.length, 18, `Expected exactly 18 Non-IMO range scales, got ${rawRanges.length}`);

      let imoCount = 0;
      for (const exp of EXPECTED_FAR2127_NON_IMO_RANGES) {
        const row = rawRanges.find(r => {
          const nm = pickFinite(r?.nm, r?.rangeNm, r?.scaleNm);
          return nm !== null && Math.abs(nm - exp.nm) < 1e-6;
        });
        assert.ok(row, `Range table missing scale ${exp.nm} NM`);
        const ringInt = pickFinite(row.ringIntervalNm, row.ringNm, row.ringInterval);
        const ringCnt = pickFinite(row.ringCount, row.rings);
        assert.ok(ringInt !== null && Math.abs(ringInt - exp.ringIntervalNm) < 1e-6, `${exp.nm} NM ringInterval mismatch: ${ringInt}`);
        assert.equal(ringCnt, exp.ringCount, `${exp.nm} NM ringCount mismatch`);
        assert.ok(Math.abs(ringInt * ringCnt - exp.nm) < 1e-5, `${exp.nm} NM ringInterval * ringCount must equal scale`);

        const allowed = row.allowedPulses ?? row.pulses;
        assert.ok(Array.isArray(allowed), `${exp.nm} NM must list allowedPulses`);
        assert.deepEqual([...allowed], exp.allowedPulses, `${exp.nm} NM allowedPulses mismatch`);
        if (row.defaultPulse !== undefined) {
          assert.equal(row.defaultPulse, exp.defaultPulse, `${exp.nm} NM defaultPulse mismatch`);
        }
        if (row.imo === true || row.isImo === true) imoCount++;
      }
      assert.equal(imoCount, 11, `Expected exactly 11 IMO range scales, got ${imoCount}`);

      const extractPulseList = val =>
        Array.isArray(val)
          ? val
          : Object.entries(val).map(([k, v]) => (v && typeof v === "object" && !Array.isArray(v) ? {_key: k, ...v} : {_key: k, value: v}));
      const findPulseEntry = (list, code) =>
        list.find(item => item && typeof item === "object" && [item._key, item.code, item.id, item.name].some(t => t === code));

      const pulseExport = findSpecExport(
        specMod,
        val => {
          const list = extractPulseList(val);
          return Object.keys(EXPECTED_FAR2127_PULSES).every(code => {
            const p = findPulseEntry(list, code);
            return p !== undefined && pickFinite(p.widthUs, p.pulseUs, p.lengthUs, p.durationUs) !== null;
          });
        },
        "6 structured pulse width specifications (S1..L) with numeric widthUs",
      );
      assertDeepFrozen(pulseExport.value, `spec.${pulseExport.name}`);
      const pulseList = extractPulseList(pulseExport.value);
      for (const [code, expPulse] of Object.entries(EXPECTED_FAR2127_PULSES)) {
        const p = findPulseEntry(pulseList, code);
        assert.ok(p, `Pulse spec missing ${code}`);
        const widthUs = pickFinite(p.widthUs, p.pulseUs, p.lengthUs, p.durationUs);
        assert.ok(
          widthUs !== null && Math.abs(widthUs - expPulse.widthUs) < 1e-5,
          `Pulse ${code} widthUs expected ${expPulse.widthUs}, got ${widthUs}`,
        );
      }
    },
  },

  {
    id: "T1-063",
    name: "Full Bidirectional Traversal of All 11 IMO Range Scales (0.125 NM <-> 96 NM)",
    features: ["F13"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      if (getRangeInfo(drv).imoMode === false) {
        patchFarSettings(drv, modelMod, [/imoMode/i, /imoRanges?/i, /rangeMode/i], true, "imoMode=true");
      }

      for (let i = 0; i < 20; i++) drv.press("range_minus");
      const visitedUp = [];
      for (let idx = 0; idx < EXPECTED_FAR2127_IMO_RANGES.length; idx++) {
        const info = getRangeInfo(drv);
        const exp = EXPECTED_FAR2127_IMO_RANGES[idx];
        assert.ok(Math.abs(info.rangeNm - exp.nm) < 1e-6, `IMO step ${idx}: expected ${exp.nm} NM, got ${info.rangeNm}`);
        assert.ok(Math.abs(info.ringIntervalNm - exp.ringIntervalNm) < 1e-6, `IMO ${exp.nm} NM ringInterval mismatch`);
        assert.equal(info.ringCount, exp.ringCount, `IMO ${exp.nm} NM ringCount mismatch`);
        assert.ok(exp.allowedPulses.includes(info.pulse), `IMO ${exp.nm} NM pulse "${info.pulse}" not in ${exp.allowedPulses.join(",")}`);
        visitedUp.push(info.rangeNm);
        if (idx < EXPECTED_FAR2127_IMO_RANGES.length - 1) drv.press("range_plus");
      }
      assert.deepEqual(visitedUp, EXPECTED_FAR2127_IMO_RANGES.map(r => r.nm));

      // Traverse back down all 11 scales
      const visitedDown = [];
      for (let idx = EXPECTED_FAR2127_IMO_RANGES.length - 1; idx >= 0; idx--) {
        visitedDown.push(getRangeInfo(drv).rangeNm);
        if (idx > 0) drv.press("range_minus");
      }
      assert.deepEqual(visitedDown, [...EXPECTED_FAR2127_IMO_RANGES.map(r => r.nm)].reverse());

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-064",
    name: "Full Traversal of All 18 Non-IMO Range Scales (0.125 NM <-> 120 NM)",
    features: ["F13"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      patchFarSettings(drv, modelMod, [/imoMode/i, /imoRanges?/i, /rangeMode/i], false, "imoMode=false (Non-IMO)");
      if (getRangeInfo(drv).imoMode !== null) {
        assert.equal(getRangeInfo(drv).imoMode, false, "imoMode must be false for Non-IMO 18-scale ladder");
      }

      for (let i = 0; i < 24; i++) drv.press("range_minus");
      const visited = [];
      for (let idx = 0; idx < EXPECTED_FAR2127_NON_IMO_RANGES.length; idx++) {
        const info = getRangeInfo(drv);
        const exp = EXPECTED_FAR2127_NON_IMO_RANGES[idx];
        assert.ok(Math.abs(info.rangeNm - exp.nm) < 1e-6, `Non-IMO step ${idx}: expected ${exp.nm} NM, got ${info.rangeNm}`);
        assert.ok(Math.abs(info.ringIntervalNm - exp.ringIntervalNm) < 1e-6, `Non-IMO ${exp.nm} NM ringInterval mismatch`);
        assert.equal(info.ringCount, exp.ringCount, `Non-IMO ${exp.nm} NM ringCount mismatch`);
        assert.ok(exp.allowedPulses.includes(info.pulse), `Non-IMO ${exp.nm} NM pulse "${info.pulse}" not allowed`);
        visited.push(info.rangeNm);
        if (idx < EXPECTED_FAR2127_NON_IMO_RANGES.length - 1) drv.press("range_plus");
      }
      assert.deepEqual(visited, EXPECTED_FAR2127_NON_IMO_RANGES.map(r => r.nm));
      assert.equal(getRangeInfo(drv).rangeNm, 120);
      assert.equal(getRangeInfo(drv).ringIntervalNm, 20);
      assert.equal(getRangeInfo(drv).ringCount, 6);
      assert.equal(getRangeInfo(drv).pulse, "L");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-065",
    name: "Per-Range Pulse Cycling (S1/S2/M1/M2/M3/L) Respects Allowed Matrix via pulse Box",
    features: ["F13"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);

      const cases = [
        {nm: 1.5, allowed: ["S1", "S2", "M1", "M2"], minDistinct: 2},
        {nm: 6, allowed: ["M1", "M2", "M3", "L"], minDistinct: 2},
        {nm: 48, allowed: ["L"], minDistinct: 1},
      ];
      for (const c of cases) {
        stepToRangeNm(drv, c.nm);
        const seen = new Set([getRangeInfo(drv).pulse]);
        for (let i = 0; i < 5; i++) {
          drv.clickScreenBox("pulse", FAR2127_SCREEN_BOXES, {button: "left"});
          const p = getRangeInfo(drv).pulse;
          assert.ok(c.allowed.includes(p), `At ${c.nm} NM, pulse "${p}" is outside allowed [${c.allowed.join(",")}]`);
          seen.add(p);
        }
        assert.ok(
          seen.size >= c.minDistinct,
          `At ${c.nm} NM, pulse cycling must visit >= ${c.minDistinct} distinct allowed pulse(s), saw [${[...seen].join(",")}]`,
        );
      }

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-066",
    name: "Fixed Range Rings Toggle (rings Box) Preserves Active Range & Ring Geometry",
    features: ["F13"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      const before = getRangeInfo(drv);
      assert.equal(typeof before.ringsVisible, "boolean", "probeFar2127 must report boolean ringsVisible");

      drv.clickScreenBox("rings", FAR2127_SCREEN_BOXES, {button: "left"});
      const toggled = getRangeInfo(drv);
      assert.equal(toggled.ringsVisible, !before.ringsVisible, "Clicking rings box must flip ringsVisible");
      assert.equal(toggled.rangeNm, before.rangeNm);
      assert.equal(toggled.ringIntervalNm, before.ringIntervalNm);
      assert.equal(toggled.ringCount, before.ringCount);
      assert.equal(toggled.pulse, before.pulse);

      drv.clickScreenBox("rings", FAR2127_SCREEN_BOXES, {button: "left"});
      assert.equal(getRangeInfo(drv).ringsVisible, before.ringsVisible, "Second click must restore ringsVisible");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-067",
    name: "Range Distance Units (NM, km, sm) Switch Cleanly & Long Pulse Enhances Distant Target SNR",
    features: ["F13"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {evaluateFar2127PolarEchoGrid} = await loadSignal();
      const scenario = buildSyntheticFarScenario({
        id: "far2127-t1-067-units-pulse",
        seed: 212767,
        ownshipHdgDeg: 0,
        ownshipSogKn: 0,
        seaState: 0,
        targets: [{mmsi: "574913067", name: "DISTANT VESSEL", azDeg: 90, rangeNm: 4.5, sogKn: 0, cogDeg: 0, rcsSqm: 150}],
      });
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});

      bootToTx(drv);
      stepToRangeNm(drv, 6);

      // Verify NM / km / sm unit switching
      for (const unit of ["NM", "km", "sm"]) {
        patchFarSettings(drv, modelMod, [/rangeUnit/i, /distanceUnit/i], unit, `rangeUnit=${unit}`);
        const actualUnit = String(getRangeInfo(drv).rangeUnit ?? "").trim();
        assert.equal(actualUnit.toLowerCase(), unit.toLowerCase(), `rangeUnit must reflect "${unit}", got "${actualUnit}"`);
        assert.equal(getRangeInfo(drv).rangeNm, 6, "Changing display unit must preserve underlying 6 NM scale");
      }
      patchFarSettings(drv, modelMod, [/rangeUnit/i, /distanceUnit/i], "NM", "rangeUnit=NM");

      // Verify pulse physics: L (1.2 us) vs M1 (0.3 us) on 6 NM range
      const snrM1 = computeRadarSnrDb({rangeNm: 4.5, rcsSqm: 150, pulseUs: 0.30});
      const snrL = computeRadarSnrDb({rangeNm: 4.5, rcsSqm: 150, pulseUs: 1.20});
      assert.ok(snrL - snrM1 > 5.5, "Oracle: L pulse (1.2us) must yield ~+6 dB higher SNR than M1 (0.3us)");
      assert.ok(computePulseRadialFootprintM(1.20) > computePulseRadialFootprintM(0.30));

      if (getDspInfo(drv).acSeaAuto) drv.push("ac_sea");
      if (getDspInfo(drv).acRainAuto) drv.push("ac_rain");
      setKnobLevel(drv, "ac_sea", d => getDspInfo(d).acSea, 0);
      setKnobLevel(drv, "ac_rain", d => getDspInfo(d).acRain, 0);
      setKnobLevel(drv, "gain", d => getDspInfo(d).gain, 65);

      const selectPulse = targetCode => {
        for (let i = 0; i < 6 && getRangeInfo(drv).pulse !== targetCode; i++) {
          drv.clickScreenBox("pulse", FAR2127_SCREEN_BOXES, {button: "left"});
        }
        assert.equal(getRangeInfo(drv).pulse, targetCode, `Failed to select pulse ${targetCode} at 6 NM`);
      };

      selectPulse("M1");
      const resM1 = evalFar2127GridStrict(
        evaluateFar2127PolarEchoGrid,
        {worldState: drv.world(), scenario, radarState: buildRadarStateForGrid(drv, modelMod, {pulse: "M1"}), seed: scenario.seed},
        {requireNonZero: true},
      );
      selectPulse("L");
      const resL = evalFar2127GridStrict(
        evaluateFar2127PolarEchoGrid,
        {worldState: drv.world(), scenario, radarState: buildRadarStateForGrid(drv, modelMod, {pulse: "L"}), seed: scenario.seed},
        {requireNonZero: true},
      );

      const rBin = binForRange(4.5, 6, resL.rangeBins);
      const b0 = Math.max(0, rBin - 6);
      const b1 = Math.min(resL.rangeBins - 1, rBin + 6);
      const eM1 = sectorEnergy(resM1.grid, 86, 94, b0, b1, resM1.rangeBins);
      const eL = sectorEnergy(resL.grid, 86, 94, b0, b1, resL.rangeBins);
      const spanM1 = radialSpanAtAzimuth(resM1.grid, 90, b0, b1, 1, resM1.rangeBins);
      const spanL = radialSpanAtAzimuth(resL.grid, 90, b0, b1, 1, resL.rangeBins);

      assert.ok(
        eL.sum > eM1.sum || spanL.span > spanM1.span,
        `Long pulse L must increase distant target return energy or radial footprint vs M1 (sum ${eL.sum} vs ${eM1.sum}, span ${spanL.span} vs ${spanM1.span})`,
      );

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // --------------------------------------------------------------------------
  // F14: Presentation & Motion Modes (T1-068..T1-072)
  // --------------------------------------------------------------------------
  {
    id: "T1-068",
    name: "All 5 Presentation Modes (HU, HU STAB, CU, NU, STERN UP) Reachable via mode Key & Box",
    features: ["F14"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      const seen = new Set([normPresMode(getPresentationInfo(drv).presentationMode)]);
      for (let i = 0; i < 10; i++) {
        drv.press("mode");
        seen.add(normPresMode(getPresentationInfo(drv).presentationMode));
      }
      for (const expectedMode of ["HU", "HU STAB", "CU", "NU", "STERN UP"]) {
        assert.ok(seen.has(expectedMode), `mode key cycling must reach "${expectedMode}" (visited: ${[...seen].join(", ")})`);
      }

      const beforeBox = normPresMode(getPresentationInfo(drv).presentationMode);
      drv.clickScreenBox("mode", FAR2127_SCREEN_BOXES, {button: "left"});
      assert.notEqual(
        normPresMode(getPresentationInfo(drv).presentationMode),
        beforeBox,
        "Clicking SXGA mode box must advance presentation mode",
      );

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-069",
    name: "Relative Motion (RM) vs True Motion (TM) Toggle via tm_rm Box & Ownship Advance",
    features: ["F14"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      stepToRangeNm(drv, 3);
      cycleToPresMode(drv, "NU");
      ensureMotionMode(drv, "RM", FAR2127_SCREEN_BOXES);
      assert.ok(readTmOffset(drv).normR <= 1e-6, "In RM mode, TM ownship offset must be centered at 0");

      drv.clickScreenBox("tm_rm", FAR2127_SCREEN_BOXES, {button: "left"});
      assert.equal(normMotion(getPresentationInfo(drv).motionMode), "TM", "tm_rm box must enable True Motion in NU");

      let tm0 = readTmOffset(drv);
      let forcePx = tm0.isGenericPx;
      drv.tick(20);
      const tm1 = readTmOffset(drv, {forcePx});
      if (!forcePx && tm1.isGenericPx) {
        forcePx = true;
        tm0 = {...tm0, x: tm0.x / 430, y: tm0.y / 430, normR: tm0.normR / 430, isGenericPx: true};
      }
      const moved = Math.hypot(tm1.x - tm0.x, tm1.y - tm0.y);
      assert.ok(
        moved > 1e-4 || tm1.normR !== tm0.normR,
        `In NU TM, 20 ticks must advance ownship display origin (before=${JSON.stringify(tm0)}, after=${JSON.stringify(tm1)})`,
      );

      drv.clickScreenBox("tm_rm", FAR2127_SCREEN_BOXES, {button: "left"});
      assert.equal(normMotion(getPresentationInfo(drv).motionMode), "RM", "Second tm_rm click must return to RM");
      assert.ok(readTmOffset(drv).normR <= 1e-6, "Returning to RM must re-center display origin");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-070",
    name: "True Motion (TM) Automatically Resets Ownship Origin at 75% PPI Radius Boundary",
    features: ["F14"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const scenario = buildSyntheticFarScenario({
        id: "far2127-t1-070-tm-autoreset",
        ownshipHdgDeg: 0,
        ownshipSogKn: 18,
      });
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});

      bootToTx(drv);
      stepToRangeNm(drv, 0.5);
      cycleToPresMode(drv, "NU");
      ensureMotionMode(drv, "TM", FAR2127_SCREEN_BOXES);

      let prev = readTmOffset(drv);
      let forcePx = prev.isGenericPx;
      let maxNormR = prev.normR;
      let totalTravel = 0;
      let jumpResetObserved = false;
      let preResetNormR = 0;

      for (let chunk = 0; chunk < 44; chunk++) {
        drv.tick(5);
        const cur = readTmOffset(drv, {forcePx});
        if (!forcePx && cur.isGenericPx) {
          forcePx = true;
          prev = {...prev, x: prev.x / 430, y: prev.y / 430, normR: prev.normR / 430, isGenericPx: true};
          maxNormR = maxNormR / 430;
          totalTravel = totalTravel / 430;
        }
        if (cur.normR > maxNormR) maxNormR = cur.normR;
        const stepDist = Math.hypot(cur.x - prev.x, cur.y - prev.y);
        const isJumpReset = cur.normR < prev.normR - 0.15 || stepDist > 0.25;
        if (isJumpReset) {
          jumpResetObserved = true;
          preResetNormR = prev.normR;
        } else {
          totalTravel += stepDist;
        }
        assert.ok(
          cur.normR <= 0.82,
          `TM ownship radius must stay bounded near 75% auto-reset limit, got normR=${cur.normR.toFixed(3)} at chunk ${chunk}`,
        );
        prev = cur;
        if (jumpResetObserved) break;
      }

      assert.ok(
        maxNormR >= 0.55 && totalTravel >= 0.55 && preResetNormR >= 0.55,
        `TM ownship must traverse outward to near 75% boundary before auto-reset (maxNormR=${maxNormR.toFixed(3)}, totalTravel=${totalTravel.toFixed(3)}, preResetNormR=${preResetNormR.toFixed(3)})`,
      );
      assert.ok(
        jumpResetObserved,
        `TM ownship must perform a spatial auto-reset upon reaching ~75% PPI radius (maxNormR=${maxNormR.toFixed(3)}, preResetNormR=${preResetNormR.toFixed(3)})`,
      );

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-071",
    name: "CU/TM RESET Dedicated Key & Screen Box Immediately Re-Originates TM & CU Reference",
    features: ["F14"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const scenario = buildSyntheticFarScenario({
        id: "far2127-t1-071-cutm-reset",
        ownshipHdgDeg: 0,
        ownshipSogKn: 16,
      });
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});

      bootToTx(drv);
      stepToRangeNm(drv, 1.5);
      cycleToPresMode(drv, "NU");
      ensureMotionMode(drv, "TM", FAR2127_SCREEN_BOXES);

      // (a) TM reset via dedicated key
      drv.tick(25);
      let tmBeforeKey = readTmOffset(drv);
      let forcePx = tmBeforeKey.isGenericPx;
      const fpBeforeKey = drv.assertCanonicalState();
      drv.press("cu_tm_reset");
      const tmAfterKey = readTmOffset(drv, {forcePx});
      if (!forcePx && tmAfterKey.isGenericPx) {
        forcePx = true;
        tmBeforeKey = {
          ...tmBeforeKey,
          x: tmBeforeKey.x / 430,
          y: tmBeforeKey.y / 430,
          normR: tmBeforeKey.normR / 430,
          isGenericPx: true,
        };
      }
      assert.notEqual(drv.assertCanonicalState(), fpBeforeKey, "cu_tm_reset key must re-originate TM display");
      assert.ok(
        Math.hypot(tmAfterKey.x - tmBeforeKey.x, tmAfterKey.y - tmBeforeKey.y) > 1e-4
        || tmAfterKey.resetCount > tmBeforeKey.resetCount,
        "cu_tm_reset key must shift TM offset back to reset origin",
      );

      // (b) TM reset via SXGA cu_tm_reset box
      drv.tick(25);
      const fpBeforeBox = drv.assertCanonicalState();
      drv.clickScreenBox("cu_tm_reset", FAR2127_SCREEN_BOXES, {button: "left"});
      assert.notEqual(drv.assertCanonicalState(), fpBeforeBox, "SXGA cu_tm_reset box must re-originate TM display");

      // (c) CU reference heading reset after vessel turn
      ensureMotionMode(drv, "RM", FAR2127_SCREEN_BOXES);
      cycleToPresMode(drv, "CU");
      drv.analog("inst_helm", 18);
      drv.tick(10);
      const fpCuBefore = drv.assertCanonicalState();
      drv.press("cu_tm_reset");
      assert.notEqual(drv.assertCanonicalState(), fpCuBefore, "cu_tm_reset in CU must re-align course-up reference heading");

      drv.verifyReplay();
    },
  },

  {
    id: "T1-072",
    name: "STERN UP Presentation Rotates Display Orientation 180 deg Without Altering True World Heading",
    features: ["F14"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const scenario = buildSyntheticFarScenario({
        id: "far2127-t1-072-stern-up",
        ownshipHdgDeg: 45,
        ownshipSogKn: 10,
      });
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario});

      bootToTx(drv);
      const hdgBefore = drv.world().ownship.hdgDeg;
      cycleToPresMode(drv, "STERN UP");
      assert.equal(normPresMode(getPresentationInfo(drv).presentationMode), "STERN UP");

      drv.tick(5);
      assert.equal(normPresMode(getPresentationInfo(drv).presentationMode), "STERN UP");
      assert.ok(
        shortestAngleDiff(drv.world().ownship.hdgDeg, hdgBefore) < 0.5,
        `STERN UP must not rotate true world ownship heading (before=${hdgBefore}°, after=${drv.world().ownship.hdgDeg}°)`,
      );

      // Verify 12-o'clock PPI probe (500, 300) reflects ~180° opposite ownship heading when cursor exposes bearing
      drv.touch(500, 300, "move");
      const cur = getMeasurementInfo(drv).cursor;
      if (cur && typeof cur === "object") {
        const expectedTrueStern = ((drv.world().ownship.hdgDeg + 180) % 360 + 360) % 360;
        const trueBrg = pickFinite(cur.trueBearingDeg);
        const anyBrg = pickFinite(cur.trueBearingDeg, cur.bearingDeg, cur.brgDeg, cur.bearing, cur.brg);
        if (trueBrg !== null) {
          assert.ok(
            shortestAngleDiff(trueBrg, expectedTrueStern) <= 6,
            `STERN UP 12-o'clock cursor trueBearingDeg must reflect hdg+180° (~${expectedTrueStern.toFixed(1)}°), got ${trueBrg}°`,
          );
        } else if (anyBrg !== null) {
          assert.ok(
            shortestAngleDiff(anyBrg, expectedTrueStern) <= 6 || shortestAngleDiff(anyBrg, 180) <= 6,
            `STERN UP 12-o'clock cursor bearing must reflect ~180° opposite ownship heading (~${expectedTrueStern.toFixed(1)}° T or ~180° R), got ${anyBrg}°`,
          );
        }
      }

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // --------------------------------------------------------------------------
  // F15: Speed & Stabilization (SEA STAB vs GND STAB) (T1-073..T1-077)
  // --------------------------------------------------------------------------
  {
    id: "T1-073",
    name: "Cycling All 5 Speed Sources (LOG, BT, GPS, REF, MAN) Updates probeFar2127",
    features: ["F15"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      const initialSrc = String(getPresentationInfo(drv).speedSource ?? "");
      drv.clickScreenBox("spd", FAR2127_SCREEN_BOXES, {button: "left"});
      assert.notEqual(
        String(getPresentationInfo(drv).speedSource ?? ""),
        initialSrc,
        "Clicking SXGA spd box must cycle speedSource",
      );

      for (const src of ["LOG", "BT", "GPS", "REF", "MAN"]) {
        patchFarSettings(drv, modelMod, [/speedSource/i, /spdSource/i], src, `speedSource=${src}`);
        const reported = String(getPresentationInfo(drv).speedSource ?? "").trim().toUpperCase();
        assert.ok(
          reported === src || reported.includes(src),
          `probeFar2127 must report speedSource "${src}", got "${reported}"`,
        );
      }

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-074",
    name: "LOG & MAN Speed Sources Indicate Water-Stabilized SEA STAB Mode",
    features: ["F15"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      patchFarSettings(drv, modelMod, [/speedSource/i, /spdSource/i], "GPS", "speedSource=GPS");
      const gndBase = getPresentationInfo(drv);
      assert.ok(
        String(gndBase.speedSource ?? "").trim().toUpperCase().includes("GPS"),
        `Baseline speedSource must switch to GPS, got "${gndBase.speedSource}"`,
      );
      assert.match(
        String(gndBase.stabilization ?? ""),
        /GND|GROUND/i,
        `Baseline GPS source must indicate GND STAB before testing SEA STAB, got "${gndBase.stabilization}"`,
      );

      for (const src of ["LOG", "MAN"]) {
        patchFarSettings(drv, modelMod, [/speedSource/i, /spdSource/i], src, `speedSource=${src}`);
        const pres = getPresentationInfo(drv);
        const reportedSrc = String(pres.speedSource ?? "").trim().toUpperCase();
        assert.ok(
          reportedSrc.includes(src),
          `probeFar2127 must report active speedSource "${src}", got "${reportedSrc}"`,
        );
        assert.match(
          String(pres.stabilization ?? ""),
          /SEA|WATER/i,
          `Speed source "${src}" must indicate SEA STAB, got "${pres.stabilization}"`,
        );
        assert.notEqual(pres.speedValid, false, `Speed must be valid under healthy "${src}" source`);
      }

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-075",
    name: "GPS & BT (Bottom Track) Speed Sources Indicate Ground-Stabilized GND STAB Mode",
    features: ["F15"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      patchFarSettings(drv, modelMod, [/speedSource/i, /spdSource/i], "LOG", "speedSource=LOG");
      const logPres = getPresentationInfo(drv);
      assert.ok(
        String(logPres.speedSource ?? "").trim().toUpperCase().includes("LOG"),
        `Baseline speedSource must switch to LOG, got "${logPres.speedSource}"`,
      );
      const seaStab = String(logPres.stabilization ?? "");
      assert.match(seaStab, /SEA|WATER/i);

      for (const src of ["GPS", "BT"]) {
        patchFarSettings(drv, modelMod, [/speedSource/i, /spdSource/i], src, `speedSource=${src}`);
        const pres = getPresentationInfo(drv);
        const reportedSrc = String(pres.speedSource ?? "").trim().toUpperCase();
        assert.ok(
          reportedSrc.includes(src),
          `probeFar2127 must report active speedSource "${src}", got "${reportedSrc}"`,
        );
        const gndStab = String(pres.stabilization ?? "");
        assert.match(
          gndStab,
          /GND|GROUND/i,
          `Speed source "${src}" must indicate GND STAB, got "${gndStab}"`,
        );
        assert.notEqual(gndStab.toUpperCase(), seaStab.toUpperCase(), "GND STAB must be distinct from SEA STAB");
      }

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-076",
    name: "Manual Speed (MAN, 0.0-99.9 kn) Persists & Feeds Ownship Speed Computation",
    features: ["F15"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      patchFarSettings(drv, modelMod, [/speedSource/i, /spdSource/i], "MAN", "speedSource=MAN");
      patchFarSettings(drv, modelMod, [/manualSpeed/i, /manSpeed/i], 14.5, "manualSpeedKn=14.5");

      const p1 = getPresentationInfo(drv);
      assert.match(String(p1.speedSource ?? ""), /MAN/i);
      assert.match(String(p1.stabilization ?? ""), /SEA|WATER/i);
      assert.ok(
        p1.manualSpeedKn !== null && Math.abs(p1.manualSpeedKn - 14.5) <= 0.05,
        `manualSpeedKn expected 14.5 ± 0.05, got ${p1.manualSpeedKn}`,
      );

      patchFarSettings(drv, modelMod, [/manualSpeed/i, /manSpeed/i], 0.0, "manualSpeedKn=0.0");
      const p2 = getPresentationInfo(drv);
      assert.ok(
        p2.manualSpeedKn !== null && Math.abs(p2.manualSpeedKn - 0.0) <= 0.05,
        `manualSpeedKn expected 0.0 ± 0.05, got ${p2.manualSpeedKn}`,
      );

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-077",
    name: "Manual Tidal Current SET (0-359 deg) & DRIFT (0-9.9 kn) Compensation Persists Cleanly",
    features: ["F15"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const modelMod = await loadModel();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      patchFarSettings(drv, modelMod, [/^setDeg$/i, /tidalSet/i, /currentSet/i, /driftSet/i], 135, "setDeg=135");
      patchFarSettings(drv, modelMod, [/^driftKn$/i, /tidalDrift/i, /currentDrift/i, /driftSpeed/i], 2.4, "driftKn=2.4");

      const pres = getPresentationInfo(drv);
      assert.ok(pres.setDeg !== null && Math.abs(pres.setDeg - 135) <= 0.1, `setDeg expected 135 ± 0.1, got ${pres.setDeg}`);
      assert.ok(pres.driftKn !== null && Math.abs(pres.driftKn - 2.4) <= 0.05, `driftKn expected 2.4 ± 0.05, got ${pres.driftKn}`);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // --------------------------------------------------------------------------
  // F16: Off-Center (75% radius) & 2x ZOOM (T1-078..T1-082)
  // --------------------------------------------------------------------------
  {
    id: "T1-078",
    name: "OFF CENTER Key Shifts Sweep Origin Toward Cursor Within 75% Radius & Toggles Back",
    features: ["F16"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      stepToRangeNm(drv, 6);
      ensureMotionMode(drv, "RM", FAR2127_SCREEN_BOXES);

      drv.touch(500, 512, "move");
      drv.pointer(100, -120);
      drv.press("off_center");
      const oc1 = readOffCenter(drv);
      assert.equal(oc1.enabled, true, "First off_center press must enable Off-Center in RM");
      assert.ok(
        oc1.normR > 0 && oc1.normR <= 0.75 + 1e-6,
        `Off-Center radius must be in (0, 0.75], got ${oc1.normR}`,
      );

      drv.press("off_center");
      const oc2 = readOffCenter(drv);
      assert.equal(oc2.enabled, false, "Second off_center press must cancel Off-Center");
      assert.ok(oc2.normR <= 1e-6, `Canceling Off-Center must re-center origin to 0, got ${oc2.normR}`);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-079",
    name: "Interactive off_center Screen Box Matches Key Parity & Clamps Rim Offset to <= 75%",
    features: ["F16"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      stepToRangeNm(drv, 6);
      ensureMotionMode(drv, "RM", FAR2127_SCREEN_BOXES);

      // Rim cursor at (900, 512) => dx=+400px, normR ≈ 0.930 > 0.75
      drv.touch(900, 512, "move");
      drv.press("off_center");
      const ocKey = readOffCenter(drv);
      assert.equal(ocKey.enabled, true);
      assert.ok(
        ocKey.normR > 0.5 && ocKey.normR <= 0.75 + 1e-6,
        `Extreme rim cursor (~93% radius) must clamp Off-Center strictly to <= 75%, got ${(ocKey.normR * 100).toFixed(1)}%`,
      );

      // Re-center then verify SXGA off_center box toggles cleanly within 75% bound
      drv.press("off_center");
      assert.equal(readOffCenter(drv).enabled, false);
      drv.touch(880, 512, "move");
      drv.clickScreenBox("off_center", FAR2127_SCREEN_BOXES, {button: "left"});
      const ocBox = readOffCenter(drv);
      assert.equal(ocBox.enabled, true, "Clicking SXGA off_center box must enable Off-Center");
      assert.ok(
        ocBox.normR > 0 && ocBox.normR <= 0.75 + 1e-6,
        `SXGA off_center box radius must stay within (0, 0.75], got ${ocBox.normR}`,
      );

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-080",
    name: "2x ZOOM Screen Box Activates Cursor-Centered 2x Magnification & Toggles Off Cleanly",
    features: ["F16"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      stepToRangeNm(drv, 6);
      ensureMotionMode(drv, "RM", FAR2127_SCREEN_BOXES);

      drv.touch(620, 400, "move");
      drv.clickScreenBox("zoom", FAR2127_SCREEN_BOXES, {button: "left"});
      const z1 = readZoom(drv);
      assert.equal(z1.enabled, true, "Clicking SXGA zoom box on 6 NM RM must activate 2x ZOOM");
      if (z1.factor !== null) {
        assert.equal(z1.factor, 2, `Active zoom factor must be 2, got ${z1.factor}`);
      }

      drv.clickScreenBox("zoom", FAR2127_SCREEN_BOXES, {button: "left"});
      const z2 = readZoom(drv);
      assert.equal(z2.enabled, false, "Second click on zoom box must deactivate 2x ZOOM");

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-081",
    name: "OFF CENTER Shifts Display Origin Without Mutating World Coordinates or Target Ranges",
    features: ["F16"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      stepToRangeNm(drv, 6);
      ensureMotionMode(drv, "RM", FAR2127_SCREEN_BOXES);

      const worldBefore = structuredClone(drv.world());
      const contactsBefore = structuredClone(drv.bus().radarContacts);
      const rangeBefore = getRangeInfo(drv).rangeNm;

      drv.touch(590, 432, "move");
      drv.press("off_center");
      assert.equal(readOffCenter(drv).enabled, true);

      assert.deepEqual(drv.world(), worldBefore, "OFF CENTER must never mutate maritimeWorld");
      assert.deepEqual(drv.bus().radarContacts, contactsBefore, "OFF CENTER must never mutate radarContacts");
      assert.equal(getRangeInfo(drv).rangeNm, rangeBefore, "OFF CENTER must preserve active range scale");
    },
  },

  {
    id: "T1-082",
    name: "2x ZOOM Preserves Underlying Range Scale Metadata & Recovers Cleanly on Range Change",
    features: ["F16"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES} = await loadSpec();
      const {FAR2127_ADAPTER} = await loadAdapter();
      const {getFar2127ScenarioById} = await loadScenarios();
      const drv = createFarBridgeDriver({
        adapter: FAR2127_ADAPTER,
        scenario: getFar2127ScenarioById("far2127-coastal-fairway"),
      });

      bootToTx(drv);
      stepToRangeNm(drv, 6);
      ensureMotionMode(drv, "RM", FAR2127_SCREEN_BOXES);

      drv.touch(600, 420, "move");
      drv.clickScreenBox("zoom", FAR2127_SCREEN_BOXES, {button: "left"});
      assert.equal(readZoom(drv).enabled, true);
      assert.equal(getRangeInfo(drv).rangeNm, 6, "2x ZOOM must preserve underlying 6 NM range metadata");

      drv.press("range_minus");
      const newRange = getRangeInfo(drv).rangeNm;
      assert.ok(newRange !== null && newRange < 6, `range_minus from 6 NM during zoom must step down cleanly, got ${newRange}`);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
];
