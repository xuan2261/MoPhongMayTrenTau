/**
 * FURUNO FAR-2127 Opaque-Box E2E Suite — Tier 2, Suite 2
 * SXGA Console Geometry, Palettes/Brilliance, Ranges/Pulses, Presentation/Motion, Speed/Stab & Off-Center/Zoom Bounds (T2-051..T2-082)
 * Covers: F11(6), F12(5), F13(6), F14(5), F15(5), F16(5) = 32 tests; E04, E05, E11.
 *
 * STRICT OPAQUE-BOX: ZERO top-level imports of src/devices/far2127/* or web/far2127/*.
 * Every target module is loaded lazily inside async run() via helpers/module-loader.mjs.
 */
import assert from "node:assert/strict";
import {
  loadAdapter,
  loadModel,
  loadSpec,
} from "./helpers/module-loader.mjs";
import {
  asBool,
  assertDeepFrozen,
  createFarBridgeDriver,
  fingerprint,
  getAisInfo,
  getAlarmInfo,
  getDisplayInfo,
  getMenuInfo,
  getPowerMode,
  getPresentationInfo,
  getRangeInfo,
} from "./helpers/session-driver.mjs";
import {
  EXPECTED_FAR2127_ECHO_COLORS,
  EXPECTED_FAR2127_PALETTES,
  EXPECTED_FAR2127_SCREEN_BOX_IDS,
  EXPECTED_FAR2127_SCREEN_GEOMETRY,
} from "./helpers/signal-oracle.mjs";

export const TIER = 2;
export const SUITE = "tier2-display-ranges-modes-bounds";

// ============================================================================
// Self-Contained Anti-Fragile Opaque-Box Helpers
// ============================================================================

function bootToTx(drv) {
  drv.powerOnToTransmit({fastWarmup: true});
  assert.equal(getPowerMode(drv), "transmit", "Radar must reach transmit after fastWarmup + stby_tx");
}

function pickFinite(...vals) {
  for (const v of vals) {
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return null;
}

function normPresMode(val) {
  const s = String(val ?? "").trim().toUpperCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (/STERN/.test(s)) return "STERN_UP";
  if (/HU\s*STAB|HU\s*TB|HEAD.*STAB/.test(s)) return "HU_TB";
  if (/^(?:HU|H\s*UP|HEAD(?:ING)?\s*UP)(?:\s+(?:RM|TM))?$/.test(s)) return "HU";
  if (/^(?:CU|C\s*UP|COURSE\s*UP)(?:\s+(?:RM|TM))?$/.test(s)) return "CU";
  if (/^(?:NU|N\s*UP|NORTH\s*UP)(?:\s+(?:RM|TM))?$/.test(s)) return "NU";
  return s;
}

function readPalette(drv) {
  const p = drv.probe();
  return getDisplayInfo(p).palette ?? p.paletteId ?? p.colorPalette ?? null;
}

function readBrill(drv) {
  const p = drv.probe();
  return pickFinite(getDisplayInfo(p).brill, p.screenBrillPct, p.display?.screenBrillPct);
}

function readRingsOn(drv) {
  const p = drv.probe();
  const r = getRangeInfo(p);
  if (r.ringsVisible !== null) return r.ringsVisible;
  if (p.ringsOn !== undefined) return asBool(p.ringsOn);
  return null;
}

function readOffCenter(drv) {
  const p = drv.probe();
  const r = getRangeInfo(p);
  return {
    active: asBool(p.offCenterActive ?? r.offCenter?.enabled ?? r.offCenter, false),
    frac: pickFinite(p.offCenterFrac, r.offCenter?.normR, 0) ?? 0,
  };
}

function readZoom(drv) {
  const p = drv.probe();
  const r = getRangeInfo(p);
  return asBool(p.zoomActive ?? r.zoom?.enabled ?? r.zoom, false);
}

function readEffectivePres(drv) {
  const p = drv.probe();
  return normPresMode(p.effectivePresentationMode ?? getPresentationInfo(p).presentationMode);
}

function readEffectiveMotion(drv) {
  const p = drv.probe();
  return String(p.effectiveMotionMode ?? getPresentationInfo(p).motionMode ?? "").toUpperCase();
}

function readHdgValid(drv) {
  const p = drv.probe();
  const pr = getPresentationInfo(p);
  if (pr.headingValid !== null) return pr.headingValid;
  if (p.hdgValid !== undefined) return asBool(p.hdgValid);
  return null;
}

function readSpdValid(drv) {
  const p = drv.probe();
  const pr = getPresentationInfo(p);
  if (pr.speedValid !== null) return pr.speedValid;
  if (p.spdValid !== undefined) return asBool(p.spdValid);
  return null;
}

function readActiveSpeedValid(drv) {
  const p = drv.probe();
  const src = String(getPresentationInfo(p).speedSource ?? p.speedSource ?? "").toUpperCase();
  const effSrc = String(p.effectiveSpeedSource ?? src).toUpperCase();
  if (effSrc !== src) return false;
  if (src === "LOG" || src === "BT") return readSpdValid(drv) === true;
  if (src === "GPS") return p.gpsValid !== undefined ? asBool(p.gpsValid) : true;
  if (src === "REF") return p.refValid !== undefined ? asBool(p.refValid) : false;
  if (src === "MAN") return true;
  return readSpdValid(drv) === true;
}

function readTmOffsetFrac(drv) {
  const p = drv.probe();
  return pickFinite(p.tmOffsetFrac, p.tmOffset?.normR, p.presentation?.tmOffsetFrac, 0) ?? 0;
}

function readAlarmIds(drv) {
  const p = drv.probe();
  if (Array.isArray(p.activeAlarmIds)) return [...p.activeAlarmIds];
  return getAlarmInfo(p).active.map(a => (typeof a === "string" ? a : (a?.id ?? a?.code ?? a?.type ?? "")));
}

function readHours(drv) {
  const p = drv.probe();
  return {
    onTimeSec: pickFinite(p.onTimeSec, p.power?.onTimeSec, p.counters?.onTimeSec),
    txTimeSec: pickFinite(p.txTimeSec, p.power?.txTimeSec, p.counters?.txTimeSec),
  };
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
  return {payload: candidate, resolvedKeys};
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

function assertCodecRejectsBadSetting(drv, modelMod, keyCandidates, badValue, label) {
  const encoded = modelMod.encodeFar2127Settings(drv.state());
  const baseline = decodeWithAutoSign(modelMod, encoded, []);
  assert.ok(baseline.decoded && typeof baseline.decoded === "object", `${label}: baseline decode must succeed`);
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

function stepToRangeNm(drv, targetNm) {
  for (let i = 0; i < 30; i++) {
    const cur = getRangeInfo(drv).rangeNm;
    if (cur === targetNm) return;
    if (cur < targetNm) drv.press("range_plus");
    else drv.press("range_minus");
  }
  assert.equal(getRangeInfo(drv).rangeNm, targetNm, `Failed to step range to ${targetNm} NM`);
}

function closeMenuCompletely(drv) {
  for (let i = 0; i < 4 && getMenuInfo(drv).open; i++) {
    drv.press("menu");
  }
}

function toggleRangeSetViaMenu(drv) {
  drv.press("menu");
  drv.keypad("6");
  drv.keypad("7");
  drv.rotate("tb_wheel", 1);
  drv.press("enter_mark");
  closeMenuCompletely(drv);
}

function cycleBoxUntil(drv, boxId, boxes, readFn, targetVal, maxClicks = 10) {
  for (let i = 0; i < maxClicks; i++) {
    if (readFn(drv) === targetVal) return;
    drv.clickScreenBox(boxId, boxes);
  }
  assert.equal(readFn(drv), targetVal, `Failed to cycle ${boxId} to ${String(targetVal)} (got ${String(readFn(drv))})`);
}

// ============================================================================
// Suite 2: 32 Boundary & Error Tests (T2-051 .. T2-082)
// ============================================================================

export const TESTS = [
  // --------------------------------------------------------------------------
  // F11: 1280x1024 SXGA Landscape Console & Interactive Boxes (T2-051 .. T2-056)
  // --------------------------------------------------------------------------
  {
    id: "T2-051",
    name: "hitTestFar2127Screen Rejects Out-of-Bounds, Negative & Non-Finite Coordinates Cleanly",
    features: ["F11"],
    edgeCases: [],
    async run() {
      const {hitTestFar2127Screen} = await loadSpec();
      const badCoords = [
        [-1, -1],
        [1280, 1024], // Bezel corner outside PPI & all 51 boxes (max box edge 1274x1018)
        [1281, 1025], // Strictly beyond FAR2127_SCREEN_GEOMETRY 1280x1024 bounds
        [-1e6, 1e6],
        [1e15, 0],
        [Number.NaN, 0],
        [0, Number.NaN],
        [Number.POSITIVE_INFINITY, 500],
        [Number.NEGATIVE_INFINITY, 500],
        [null, undefined],
      ];
      for (const [x, y] of badCoords) {
        const hit = hitTestFar2127Screen(x, y);
        assert.equal(hit.region, "outside", `(${String(x)}, ${String(y)}) must hit region="outside", got ${hit.region}`);
        assert.equal(hit.boxId, null, `(${String(x)}, ${String(y)}) must have boxId=null`);
        assert.ok(Number.isFinite(hit.ppiDx), `ppiDx must be finite for (${String(x)}, ${String(y)})`);
        assert.ok(Number.isFinite(hit.ppiDy), `ppiDy must be finite for (${String(x)}, ${String(y)})`);
        assert.ok(Number.isFinite(hit.ppiNormR), `ppiNormR must be finite for (${String(x)}, ${String(y)})`);
        assert.ok(Number.isFinite(hit.ppiBearingDeg), `ppiBearingDeg must be finite for (${String(x)}, ${String(y)})`);
      }
    },
  },
  {
    id: "T2-052",
    name: "Exact SXGA PPI Circle Rim Boundary (r = 430 Inside vs r = 431 Outside Across All 4 Cardinals)",
    features: ["F11"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_GEOMETRY, hitTestFar2127Screen} = await loadSpec();
      assert.deepEqual(FAR2127_SCREEN_GEOMETRY, EXPECTED_FAR2127_SCREEN_GEOMETRY);
      const {ppiCenterX: cx, ppiCenterY: cy, ppiRadius: r} = FAR2127_SCREEN_GEOMETRY;

      const center = hitTestFar2127Screen(cx, cy);
      assert.equal(center.region, "ppi");
      assert.equal(center.boxId, null);
      assert.equal(center.ppiNormR, 0);

      const cardinals = [
        {x: cx, y: cy - r, brg: 0, outX: cx, outY: cy - r - 1},
        {x: cx + r, y: cy, brg: 90, outX: cx + r + 1, outY: cy},
        {x: cx, y: cy + r, brg: 180, outX: cx, outY: cy + r + 1},
        {x: cx - r, y: cy, brg: 270, outX: cx - r - 1, outY: cy},
      ];
      for (const c of cardinals) {
        const rim = hitTestFar2127Screen(c.x, c.y);
        assert.equal(rim.region, "ppi", `Exact rim (${c.x},${c.y}) must be inside PPI`);
        assert.ok(Math.abs(rim.ppiNormR - 1) < 1e-9, `Rim ppiNormR must be 1, got ${rim.ppiNormR}`);
        assert.ok(Math.abs(rim.ppiBearingDeg - c.brg) < 1e-6, `Cardinal bearing expected ${c.brg}°, got ${rim.ppiBearingDeg}°`);

        const out = hitTestFar2127Screen(c.outX, c.outY);
        assert.notEqual(out.region, "ppi", `1px outside rim (${c.outX},${c.outY}) must NOT be "ppi"`);
        assert.ok(out.ppiNormR > 1, `Outside rim ppiNormR must be > 1, got ${out.ppiNormR}`);
      }
    },
  },
  {
    id: "T2-053",
    name: "All 51 SXGA Screen Boxes Have Zero Pairwise Overlap, Zero PPI Interior Overlap & Exact Corner Hit-Test",
    features: ["F11"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_BOXES, FAR2127_SCREEN_GEOMETRY, hitTestFar2127Screen} = await loadSpec();
      const boxes = Array.isArray(FAR2127_SCREEN_BOXES) ? FAR2127_SCREEN_BOXES : Object.values(FAR2127_SCREEN_BOXES);
      assert.equal(boxes.length, 51, `Expected 51 SXGA screen boxes, got ${boxes.length}`);
      assert.deepEqual(
        boxes.map(b => b.id).sort(),
        [...EXPECTED_FAR2127_SCREEN_BOX_IDS].sort(),
        "SXGA box IDs must match EXPECTED_FAR2127_SCREEN_BOX_IDS",
      );

      const {width, height, ppiCenterX: cx, ppiCenterY: cy, ppiRadius: r} = FAR2127_SCREEN_GEOMETRY;
      for (let i = 0; i < boxes.length; i++) {
        const a = boxes[i];
        assert.ok(a.w > 0 && a.h > 0, `Box ${a.id} must have positive size`);
        assert.ok(a.x >= 0 && a.y >= 0 && a.x + a.w <= width && a.y + a.h <= height,
          `Box ${a.id} (${a.x},${a.y},${a.w},${a.h}) escapes 1280x1024 SXGA bounds`);

        // Zero interior overlap with PPI circle (r < 430)
        const nearestX = Math.max(a.x, Math.min(cx, a.x + a.w));
        const nearestY = Math.max(a.y, Math.min(cy, a.y + a.h));
        const dist = Math.hypot(nearestX - cx, nearestY - cy);
        assert.ok(dist >= r - 1e-6, `Box ${a.id} overlaps PPI circle interior (dist=${dist.toFixed(2)} < ${r})`);

        // Exact top-left and bottom-right corner hit-test
        const tl = hitTestFar2127Screen(a.x, a.y);
        const br = hitTestFar2127Screen(a.x + a.w - 1, a.y + a.h - 1);
        assert.equal(tl.region, "box", `Box ${a.id} top-left corner must hit "box"`);
        assert.equal(tl.boxId, a.id, `Box ${a.id} top-left corner boxId mismatch: ${tl.boxId}`);
        assert.equal(br.region, "box", `Box ${a.id} bottom-right corner must hit "box"`);
        assert.equal(br.boxId, a.id, `Box ${a.id} bottom-right corner boxId mismatch: ${br.boxId}`);

        // Exhaustive O(N^2) pairwise overlap check
        for (let j = i + 1; j < boxes.length; j++) {
          const b = boxes[j];
          const overlaps = a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
          assert.equal(overlaps, false, `Boxes "${a.id}" and "${b.id}" overlap!`);
        }
      }
    },
  },
  {
    id: "T2-054",
    name: "SXGA Geometry & Box Tables Are Deeply Frozen & Immune to Runtime Mutation",
    features: ["F11"],
    edgeCases: [],
    async run() {
      const spec = await loadSpec();
      assertDeepFrozen(spec.FAR2127_SCREEN_GEOMETRY, "FAR2127_SCREEN_GEOMETRY");
      assertDeepFrozen(spec.FAR2127_SCREEN_BOXES, "FAR2127_SCREEN_BOXES");
      if (spec.FAR2127_SCREEN_BOX_MAP) {
        assertDeepFrozen(spec.FAR2127_SCREEN_BOX_MAP, "FAR2127_SCREEN_BOX_MAP");
      }
      assert.throws(() => {
        spec.FAR2127_SCREEN_GEOMETRY.ppiRadius = 999;
      }, TypeError, "Mutating FAR2127_SCREEN_GEOMETRY must throw TypeError");
      assert.throws(() => {
        spec.FAR2127_SCREEN_BOXES[0].x = -100;
      }, TypeError, "Mutating FAR2127_SCREEN_BOXES entry must throw TypeError");
    },
  },
  {
    id: "T2-055",
    name: "Clicking Interactive SXGA Boxes While OFF & Clicking Guidance Box Never Corrupt State",
    features: ["F11"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCREEN_BOXES}] = await Promise.all([loadAdapter(), loadSpec()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      const sampleBoxes = ["range", "mode", "hdg", "cursor", "brill", "vrm1", "guidance"];

      for (const boxId of sampleBoxes) {
        drv.clickScreenBox(boxId, FAR2127_SCREEN_BOXES);
      }
      assert.equal(getPowerMode(drv), "off", "Clicking SXGA boxes while OFF must never power on or TX");
      assert.equal(readHours(drv).txTimeSec, 0);
      drv.assertCanonicalState();

      bootToTx(drv);
      drv.clickScreenBox("guidance", FAR2127_SCREEN_BOXES);
      drv.clickScreenBox("guidance", FAR2127_SCREEN_BOXES, {button: "right"});
      assert.equal(getPowerMode(drv), "transmit");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-056",
    name: "hitTestFar2127Screen Azimuth Wrap-Around Exactness Around 0°/360° With Zero -0 or >=360",
    features: ["F11"],
    edgeCases: [],
    async run() {
      const {FAR2127_SCREEN_GEOMETRY, hitTestFar2127Screen} = await loadSpec();
      const {ppiCenterX: cx, ppiCenterY: cy} = FAR2127_SCREEN_GEOMETRY;

      const westOfNorth = hitTestFar2127Screen(cx - 1, cy - 200);
      const dueNorth = hitTestFar2127Screen(cx, cy - 200);
      const eastOfNorth = hitTestFar2127Screen(cx + 1, cy - 200);
      assert.equal(westOfNorth.region, "ppi");
      assert.ok(westOfNorth.ppiBearingDeg > 359 && westOfNorth.ppiBearingDeg < 360,
        `West of north bearing must be in (359, 360), got ${westOfNorth.ppiBearingDeg}`);
      assert.equal(dueNorth.ppiBearingDeg, 0);
      assert.equal(Object.is(dueNorth.ppiBearingDeg, -0), false);
      assert.ok(eastOfNorth.ppiBearingDeg > 0 && eastOfNorth.ppiBearingDeg < 1,
        `East of north bearing must be in (0, 1), got ${eastOfNorth.ppiBearingDeg}`);

      // Sweep all 360 integer bearings at r=200
      for (let deg = 0; deg < 360; deg++) {
        const rad = (deg * Math.PI) / 180;
        const x = cx + Math.sin(rad) * 200;
        const y = cy - Math.cos(rad) * 200;
        const hit = hitTestFar2127Screen(x, y);
        assert.equal(hit.region, "ppi", `Deg ${deg} at r=200 must be inside PPI`);
        assert.ok(hit.ppiBearingDeg >= 0 && hit.ppiBearingDeg < 360,
          `Bearing at ${deg}° out of [0, 360): ${hit.ppiBearingDeg}`);
        assert.equal(Object.is(hit.ppiBearingDeg, -0), false, `Bearing at ${deg}° must never be -0`);
      }
    },
  },

  // --------------------------------------------------------------------------
  // F12: 6 Color Palettes, Echo Color & Brilliance (T2-057 .. T2-061)
  // --------------------------------------------------------------------------
  {
    id: "T2-057",
    name: "Color Palettes & Echo Color LUTs Deeply Frozen; resolveFar2127EchoColor Handles Extreme/Invalid Levels",
    features: ["F12"],
    edgeCases: [],
    async run() {
      const spec = await loadSpec();
      assertDeepFrozen(spec.FAR2127_COLOR_PALETTES, "FAR2127_COLOR_PALETTES");
      assertDeepFrozen(spec.FAR2127_ECHO_COLOR_LUTS, "FAR2127_ECHO_COLOR_LUTS");
      assert.deepEqual([...Object.keys(spec.FAR2127_COLOR_PALETTES)].sort(), [...EXPECTED_FAR2127_PALETTES].sort());
      assert.deepEqual([...Object.keys(spec.FAR2127_ECHO_COLOR_LUTS)].sort(), [...EXPECTED_FAR2127_ECHO_COLORS].sort());

      const resolve = spec.resolveFar2127EchoColor;
      assert.equal(typeof resolve, "function", "resolveFar2127EchoColor must be exported");
      for (const badLvl of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        assert.equal(resolve("YELLOW", badLvl), null, `Level ${String(badLvl)} must resolve to null`);
      }
      const top = resolve("YELLOW", 15, 15);
      assert.match(String(top), /^#[0-9a-fA-F]{6}$/);
      assert.equal(resolve("YELLOW", 999, 15), top, "Level > maxLevel must clamp to top LUT hex");

      const fallbackHex = resolve("PURPLE", 10, 15);
      assert.match(String(fallbackHex), /^#[0-9a-fA-F]{6}$/, "Unknown echoColor must fall back safely to valid #rrggbb hex");
    },
  },
  {
    id: "T2-058",
    name: "Settings Codec Fail-Closed Rejection of Invalid colorPalette & echoColor Values",
    features: ["F12"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod] = await Promise.all([loadAdapter(), loadModel()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});

      for (const pal of EXPECTED_FAR2127_PALETTES) {
        patchFarSettings(drv, modelMod, [[["colorPalette", "paletteId"], pal]]);
        assert.equal(readPalette(drv), pal);
      }
      for (const ec of EXPECTED_FAR2127_ECHO_COLORS) {
        patchFarSettings(drv, modelMod, [[["echoColor"], ec]]);
      }

      for (const badPal of ["SEPIA", "", null, 123, "DAY-RED"]) {
        assertCodecRejectsBadSetting(drv, modelMod, ["colorPalette", "paletteId"], badPal, `bad colorPalette=${String(badPal)}`);
      }
      for (const badEc of ["PURPLE", "RED", "", null, 42]) {
        assertCodecRejectsBadSetting(drv, modelMod, ["echoColor"], badEc, `bad echoColor=${String(badEc)}`);
      }
    },
  },
  {
    id: "T2-059",
    name: "Screen Brilliance Floor (>= 20%) & Ceiling (<= 100%) Enforced Across Codec & Live Controls",
    features: ["F12"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod] = await Promise.all([loadAdapter(), loadModel()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});

      // Codec checks while OFF (restore-settings precondition)
      patchFarSettings(drv, modelMod, [[["screenBrillPct", "brill"], 20]]);
      assert.equal(readBrill(drv), 20);
      patchFarSettings(drv, modelMod, [[["screenBrillPct", "brill"], 100]]);
      assert.equal(readBrill(drv), 100);

      for (const badBrill of [0, 19, -5, 101, 200, Number.NaN, null]) {
        assertCodecRejectsBadSetting(drv, modelMod, ["screenBrillPct", "brill"], badBrill, `bad screenBrillPct=${String(badBrill)}`);
      }

      // Live knob floor & ceiling checks while TX
      bootToTx(drv);
      drv.analog("brill", -500);
      drv.rotate("brill", -100);
      assert.ok(readBrill(drv) >= 20, `Live brill floor violated: ${readBrill(drv)}`);
      drv.analog("brill", 500);
      drv.rotate("brill", 100);
      assert.ok(readBrill(drv) <= 100, `Live brill ceiling violated: ${readBrill(drv)}`);
    },
  },
  {
    id: "T2-060",
    name: "Panel Dimmer Bounds [0, 100] & Isolation From Screen Brilliance Floor",
    features: ["F12"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod] = await Promise.all([loadAdapter(), loadModel()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});

      // Spec (TEST_INFRA.md §6.4): panel dimmer range is [0, 100], independent of screen brilliance >= 20%
      patchFarSettings(drv, modelMod, [[["screenBrillPct", "brill"], 80], [["panelDimmerPct", "panelDimmer"], 0]]);
      assert.equal(readBrill(drv), 80, "Setting panelDimmerPct=0 must not drop screenBrillPct");
      patchFarSettings(drv, modelMod, [[["panelDimmerPct", "panelDimmer"], 100]]);
      assert.equal(readBrill(drv), 80, "Setting panelDimmerPct=100 must not alter screenBrillPct");

      for (const badDim of [-1, 101, 500, Number.NaN, null]) {
        assertCodecRejectsBadSetting(drv, modelMod, ["panelDimmerPct", "panelDimmer"], badDim, `bad panelDimmerPct=${String(badDim)}`);
      }
      drv.assertCanonicalState();
    },
  },
  {
    id: "T2-061",
    name: "Sub-Brilliance Bounds (rings/hl/marks) & Continuous 6-Palette Wrap-Around Cycling",
    features: ["F12"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod] = await Promise.all([loadAdapter(), loadModel()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});

      for (const subKey of ["ringsBrillPct", "hlBrillPct", "marksBrillPct"]) {
        patchFarSettings(drv, modelMod, [[[subKey], 50]]);
        patchFarSettings(drv, modelMod, [[[subKey], 100]]);
        for (const badVal of [-1, 101, Number.NaN]) {
          assertCodecRejectsBadSetting(drv, modelMod, [subKey], badVal, `bad ${subKey}=${String(badVal)}`);
        }
      }

      bootToTx(drv);
      const startPal = readPalette(drv);
      assert.ok(EXPECTED_FAR2127_PALETTES.includes(startPal), `Initial palette invalid: ${startPal}`);
      const seen = new Set([startPal]);
      for (let i = 0; i < 12; i++) {
        drv.press("brill_cycle");
        const cur = readPalette(drv);
        assert.ok(EXPECTED_FAR2127_PALETTES.includes(cur), `Cycled palette must be in 6 valid palettes, got ${cur}`);
        seen.add(cur);
      }
      assert.equal(seen.size, 6, `2 full cycles (12 presses) must visit all 6 palettes, visited ${[...seen].join(",")}`);
      assert.equal(readPalette(drv), startPal, "12 presses (2×6) must wrap cleanly back to starting palette");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // --------------------------------------------------------------------------
  // F13: Range Scales, Rings & Pulse Lengths (T2-062 .. T2-067)
  // --------------------------------------------------------------------------
  {
    id: "T2-062",
    name: "Pulse Width Auto-Clamping on Range Step-Down (12 NM L → 0.25 NM S1) & Single-Pulse Extremes (E11)",
    features: ["F13"],
    edgeCases: ["E11"],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCREEN_BOXES}] = await Promise.all([loadAdapter(), loadSpec()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      bootToTx(drv);

      // Step to 12 NM and select Long pulse "L" live via pulse box
      stepToRangeNm(drv, 12);
      cycleBoxUntil(drv, "pulse", FAR2127_SCREEN_BOXES, d => getRangeInfo(d).pulse, "L");
      assert.equal(getRangeInfo(drv).rangeNm, 12);
      assert.equal(getRangeInfo(drv).pulse, "L", "12 NM must allow Long pulse L");

      // Step range_minus down to 0.25 NM -> MUST auto-clamp to S1
      stepToRangeNm(drv, 0.25);
      assert.equal(getRangeInfo(drv).pulse, "S1", "Stepping down from 12 NM L to 0.25 NM must auto-clamp pulse to S1");
      drv.clickScreenBox("pulse", FAR2127_SCREEN_BOXES);
      assert.equal(getRangeInfo(drv).pulse, "S1", "0.25 NM allows S1 only");

      // 0.125 NM allows S1 only
      drv.press("range_minus");
      assert.equal(getRangeInfo(drv).rangeNm, 0.125);
      assert.equal(getRangeInfo(drv).pulse, "S1");
      drv.clickScreenBox("pulse", FAR2127_SCREEN_BOXES);
      assert.equal(getRangeInfo(drv).pulse, "S1", "0.125 NM allows S1 only");

      // 48 & 96 NM allow L only
      for (const highNm of [48, 96]) {
        stepToRangeNm(drv, highNm);
        assert.equal(getRangeInfo(drv).pulse, "L", `${highNm} NM must auto-select L`);
        drv.clickScreenBox("pulse", FAR2127_SCREEN_BOXES);
        assert.equal(getRangeInfo(drv).pulse, "L", `${highNm} NM allows L only`);
      }

      // Non-IMO 120 NM allows L only (toggled live via Menu 6 item 7)
      toggleRangeSetViaMenu(drv);
      stepToRangeNm(drv, 120);
      assert.equal(getRangeInfo(drv).pulse, "L");
      drv.clickScreenBox("pulse", FAR2127_SCREEN_BOXES);
      assert.equal(getRangeInfo(drv).pulse, "L", "120 NM allows L only");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-063",
    name: "clampFar2127PulseForRange & cycleFar2127PulseForRange Boundary Matrix Across All 18 Ranges (E11)",
    features: ["F13"],
    edgeCases: ["E11"],
    async run() {
      const spec = await loadSpec();
      assert.equal(spec.FAR2127_RANGES_IMO.length, 11, "Must expose exactly 11 IMO ranges");
      assert.equal(spec.FAR2127_RANGES_NON_IMO.length, 18, "Must expose exactly 18 Non-IMO ranges");

      const {clampFar2127PulseForRange, cycleFar2127PulseForRange, getFar2127RangeEntry} = spec;
      // 0.125 & 0.25 NM -> S1 only
      for (const r of [0.125, 0.25]) {
        for (const p of ["S1", "S2", "M1", "M2", "M3", "L"]) {
          assert.equal(clampFar2127PulseForRange(r, p), "S1", `${r} NM must clamp ${p} -> S1`);
        }
        assert.equal(cycleFar2127PulseForRange(r, "S1"), "S1", `${r} NM cycle(S1) must stay S1`);
      }
      // 48, 96, 120 NM -> L only
      for (const r of [48, 96, 120]) {
        for (const p of ["S1", "S2", "M1", "M2", "M3", "L"]) {
          assert.equal(clampFar2127PulseForRange(r, p), "L", `${r} NM must clamp ${p} -> L`);
        }
        assert.equal(cycleFar2127PulseForRange(r, "L"), "L", `${r} NM cycle(L) must stay L`);
      }

      // Every one of the 18 ranges: invalid pulse falls back to defaultPulse, full cycle returns to start
      for (const entry of spec.FAR2127_RANGES_NON_IMO) {
        assert.ok(entry.allowedPulses.includes(entry.defaultPulse), `${entry.nm} NM defaultPulse must be allowed`);
        assert.equal(clampFar2127PulseForRange(entry.nm, "XL"), entry.defaultPulse);
        assert.equal(clampFar2127PulseForRange(entry.nm, null), entry.defaultPulse);
        assert.equal(clampFar2127PulseForRange(entry.nm, ""), entry.defaultPulse);
        let cur = entry.allowedPulses[0];
        for (let i = 0; i < entry.allowedPulses.length; i++) {
          cur = cycleFar2127PulseForRange(entry.nm, cur);
          assert.ok(entry.allowedPulses.includes(cur), `Cycled pulse ${cur} not allowed at ${entry.nm} NM`);
        }
        assert.equal(cur, entry.allowedPulses[0], `${entry.nm} NM cycle must wrap back to first allowed pulse`);
      }

      // Out-of-bounds range queries clamp cleanly without throwing
      assert.equal(clampFar2127PulseForRange(-5, "L"), "S1");
      assert.equal(clampFar2127PulseForRange(999, "S1"), "L");
      assert.equal(getFar2127RangeEntry(999).nm, 120);
      assert.equal(getFar2127RangeEntry(-5).nm, 0.125);
      assert.ok(getFar2127RangeEntry(Number.NaN).nm > 0);
    },
  },
  {
    id: "T2-064",
    name: "IMO (96 NM Max) vs Non-IMO (120 NM Max) Range Saturation & Mode-Switch Clamping",
    features: ["F13"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      bootToTx(drv);

      // IMO mode saturates at 96 NM
      for (let i = 0; i < 25; i++) drv.press("range_plus");
      assert.equal(getRangeInfo(drv).rangeNm, 96, "IMO mode must saturate at 96 NM");

      // Switch to NON_IMO live via Menu 6 item 7 and step to 120 NM
      toggleRangeSetViaMenu(drv);
      assert.equal(String(drv.probe().rangeSet).toUpperCase(), "NON_IMO");
      drv.press("range_plus");
      assert.equal(getRangeInfo(drv).rangeNm, 120, "NON_IMO mode must allow 120 NM");
      drv.press("range_plus");
      assert.equal(getRangeInfo(drv).rangeNm, 120, "NON_IMO mode must saturate at 120 NM");

      // Switching back to IMO while at 120 NM must clamp active rangeNm <= 96 NM with pulse "L"
      toggleRangeSetViaMenu(drv);
      assert.equal(String(drv.probe().rangeSet).toUpperCase(), "IMO");
      assert.ok(getRangeInfo(drv).rangeNm <= 96, `Switching back to IMO must clamp 120 NM <= 96 NM (got ${getRangeInfo(drv).rangeNm})`);
      assert.equal(getRangeInfo(drv).pulse, "L");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-065",
    name: "Range Unit Conversion & Formatting Boundaries (NM, km, sm, Zero, Extremes, NaN & Unknown Unit)",
    features: ["F13"],
    edgeCases: [],
    async run() {
      const {convertFar2127NmToUnit, convertFar2127UnitToNm, formatFar2127Range} = await loadSpec();
      for (const u of ["NM", "km", "sm"]) {
        for (const v of [0, 0.125, 6, 120]) {
          const converted = convertFar2127NmToUnit(v, u);
          assert.ok(Number.isFinite(converted), `convertFar2127NmToUnit(${v}, ${u}) must be finite`);
          const back = convertFar2127UnitToNm(converted, u);
          assert.ok(Math.abs(back - v) < 1e-6, `Round-trip mismatch for ${v} NM in ${u}: got ${back}`);
        }
      }
      assert.ok(Math.abs(convertFar2127NmToUnit(1, "km") - 1.852) < 1e-4, "1 NM must equal 1.852 km");
      assert.ok(Math.abs(convertFar2127NmToUnit(1, "sm") - 1.15078) < 1e-3, "1 NM must equal ~1.15078 sm");

      assert.equal(convertFar2127NmToUnit(Number.NaN, "NM"), null);
      assert.equal(convertFar2127NmToUnit(Number.POSITIVE_INFINITY, "km"), null);
      assert.equal(convertFar2127UnitToNm(Number.NaN, "sm"), null);
      assert.equal(formatFar2127Range(Number.NaN, "NM"), "--");
      assert.equal(convertFar2127NmToUnit(6, "ft"), 6, "Unknown unit must fall back to NM");
    },
  },
  {
    id: "T2-066",
    name: "Settings Codec Fail-Closed Rejection of Invalid Range Scale, Range Set, Range Unit & Pulse Code",
    features: ["F13"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod] = await Promise.all([loadAdapter(), loadModel()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});

      for (const badRange of [0, -6, 7.5, 500, Number.NaN, null]) {
        assertCodecRejectsBadSetting(drv, modelMod, ["rangeNm"], badRange, `bad rangeNm=${String(badRange)}`);
      }
      for (const badSet of ["CUSTOM", "", null, 11]) {
        assertCodecRejectsBadSetting(drv, modelMod, ["rangeSet"], badSet, `bad rangeSet=${String(badSet)}`);
      }
      for (const badUnit of ["ft", "m", "", null]) {
        assertCodecRejectsBadSetting(drv, modelMod, ["rangeUnit"], badUnit, `bad rangeUnit=${String(badUnit)}`);
      }
      for (const badPulse of ["S3", "XL", "", null, 1]) {
        assertCodecRejectsBadSetting(drv, modelMod, ["pulseLength", "pulse"], badPulse, `bad pulseLength=${String(badPulse)}`);
      }
    },
  },
  {
    id: "T2-067",
    name: "Range Extremes Preserve Fixed Rings Visibility, Valid Ring Geometry & Replay Determinism",
    features: ["F13"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCREEN_BOXES, getFar2127RangeEntry}] = await Promise.all([
        loadAdapter(),
        loadSpec(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      bootToTx(drv);

      const initialRings = readRingsOn(drv);
      drv.clickScreenBox("rings", FAR2127_SCREEN_BOXES);
      const toggledRings = readRingsOn(drv);
      assert.notEqual(toggledRings, initialRings, "Clicking rings box must toggle fixed range rings visibility");

      stepToRangeNm(drv, 0.125);
      drv.press("range_minus");
      assert.equal(getRangeInfo(drv).rangeNm, 0.125);
      assert.equal(readRingsOn(drv), toggledRings, "Rings visibility must persist at 0.125 NM extreme");
      const lowEntry = getFar2127RangeEntry(0.125);
      assert.ok(lowEntry.ringNm > 0 && lowEntry.rings >= 3);

      stepToRangeNm(drv, 96);
      drv.press("range_plus");
      assert.equal(getRangeInfo(drv).rangeNm, 96);
      assert.equal(readRingsOn(drv), toggledRings, "Rings visibility must persist at 96 NM extreme");
      const highEntry = getFar2127RangeEntry(96);
      assert.ok(highEntry.ringNm > 0 && highEntry.rings >= 3);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // --------------------------------------------------------------------------
  // F14: Presentation & Motion Modes (T2-068 .. T2-072)
  // --------------------------------------------------------------------------
  {
    id: "T2-068",
    name: "Gyro Heading Sensor Failure (headingSensorFault) Degrades NU TM / CU / HU STAB Fail-Closed to HU RM (E04)",
    features: ["F14"],
    edgeCases: ["E04"],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod] = await Promise.all([loadAdapter(), loadModel()]);

      const cases = [
        {pres: "NU", motion: "TM"},
        {pres: "CU", motion: "RM"},
        {pres: "HU_TB", motion: "RM"},
      ];
      for (const {pres, motion} of cases) {
        const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
        patchFarSettings(drv, modelMod, [[["presentationMode"], pres], [["motionMode"], motion]]);
        bootToTx(drv);
        assert.equal(readEffectivePres(drv), pres, `Precondition failed: expected ${pres}`);
        assert.equal(readEffectiveMotion(drv), motion, `Precondition failed: expected ${motion}`);

        drv.fixture("headingSensorFault", true);
        drv.tick(2);
        assert.equal(readHdgValid(drv), false, `${pres} ${motion}: headingSensorFault must invalidate heading`);
        const alarms = readAlarmIds(drv);
        assert.ok(
          alarms.some(id => /HDG|GYRO|HEADING/i.test(String(id))),
          `${pres} ${motion}: headingSensorFault must raise HDG/GYRO alarm (got ${JSON.stringify(alarms)})`,
        );
        assert.equal(readEffectivePres(drv), "HU", `${pres} ${motion}: headingSensorFault must degrade presentation to HU`);
        assert.equal(readEffectiveMotion(drv), "RM", `${pres} ${motion}: headingSensorFault must degrade motion to RM`);
        drv.assertCanonicalState();
      }
    },
  },
  {
    id: "T2-069",
    name: "Speed Sensor Failure (speedSensorFault) Degrades NU TM to RM Until Fallback Source Engaged (E05)",
    features: ["F14"],
    edgeCases: ["E05"],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod, {FAR2127_SCREEN_BOXES}] = await Promise.all([
        loadAdapter(),
        loadModel(),
        loadSpec(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      patchFarSettings(drv, modelMod, [
        [["presentationMode"], "NU"],
        [["motionMode"], "TM"],
        [["speedSource"], "LOG"],
        [["manualSpeedKn"], 12],
      ]);
      bootToTx(drv);
      assert.equal(readEffectiveMotion(drv), "TM");

      drv.fixture("speedSensorFault", true);
      drv.tick(2);
      assert.equal(readSpdValid(drv), false, "speedSensorFault must mark physical LOG sensor spdValid=false");
      assert.equal(readActiveSpeedValid(drv), false, "speedSensorFault with LOG must invalidate active speed source");
      const alarms = readAlarmIds(drv);
      assert.ok(
        alarms.some(id => /SPD|LOG|SPEED/i.test(String(id))),
        `speedSensorFault must raise SPD/LOG alarm (got ${JSON.stringify(alarms)})`,
      );
      assert.equal(readEffectiveMotion(drv), "RM", "speedSensorFault must degrade TM -> RM while on failed LOG");

      // Switching LIVE via spd box to GPS restores active speed validity & True Motion even while LOG remains faulted
      cycleBoxUntil(drv, "spd", FAR2127_SCREEN_BOXES, d => getPresentationInfo(d).speedSource, "GPS");
      drv.tick(1);
      const pGps = drv.probe();
      assert.equal(String(pGps.effectiveSpeedSource ?? "").toUpperCase(), "GPS", "effectiveSpeedSource must become GPS");
      assert.equal(asBool(pGps.gpsValid, false), true, "GPS sensor must be healthy (gpsValid=true)");
      assert.equal(readActiveSpeedValid(drv), true, "Switching to healthy GPS must provide valid active speed");
      assert.equal(readEffectiveMotion(drv), "TM", "Switching to GPS speed must restore TM");

      // Switching LIVE via spd box to MAN preserves active speed validity & True Motion
      cycleBoxUntil(drv, "spd", FAR2127_SCREEN_BOXES, d => getPresentationInfo(d).speedSource, "MAN");
      drv.tick(1);
      const pMan = drv.probe();
      assert.equal(String(pMan.effectiveSpeedSource ?? "").toUpperCase(), "MAN", "effectiveSpeedSource must become MAN");
      assert.equal(readActiveSpeedValid(drv), true, "Switching to MAN speed must provide valid active speed");
      assert.equal(readEffectiveMotion(drv), "TM", "Switching to MAN speed must keep TM active");

      // Clearing speedSensorFault restores hardware LOG sensor health & LOG-backed TM
      drv.fixture("speedSensorFault", false);
      cycleBoxUntil(drv, "spd", FAR2127_SCREEN_BOXES, d => getPresentationInfo(d).speedSource, "LOG");
      drv.tick(2);
      assert.equal(readSpdValid(drv), true, "Clearing speedSensorFault must restore hardware LOG spdValid=true");
      assert.equal(String(drv.probe().effectiveSpeedSource ?? "").toUpperCase(), "LOG");
      assert.equal(readActiveSpeedValid(drv), true, "Recovered LOG must provide valid active speed");
      assert.equal(readEffectiveMotion(drv), "TM", "Recovered LOG must preserve TM");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-070",
    name: "True Motion (TM) Forbidden in Unstabilized Head-Up (HU) Mode",
    features: ["F14"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod, {FAR2127_SCREEN_BOXES}] = await Promise.all([
        loadAdapter(),
        loadModel(),
        loadSpec(),
      ]);
      // Session A: clicking tm_rm while in HU must never enter illegal HU+TM
      const dA = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      patchFarSettings(dA, modelMod, [[["presentationMode"], "HU"], [["motionMode"], "RM"]]);
      bootToTx(dA);
      assert.equal(readEffectivePres(dA), "HU");
      assert.equal(readEffectiveMotion(dA), "RM");
      dA.clickScreenBox("tm_rm", FAR2127_SCREEN_BOXES);
      const afterClickIllegal = readEffectivePres(dA) === "HU" && readEffectiveMotion(dA) === "TM";
      assert.equal(afterClickIllegal, false, "Radar must NEVER enter unstabilized HU + TM simultaneously");
      dA.assertCanonicalState();

      // Session B: restoring HU + TM settings while OFF must force effective motion to RM
      const dB = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      patchFarSettings(dB, modelMod, [[["presentationMode"], "HU"], [["motionMode"], "TM"]]);
      bootToTx(dB);
      dB.tick(2);
      assert.equal(readEffectivePres(dB), "HU");
      assert.equal(readEffectiveMotion(dB), "RM", "Effective motion must remain RM in unstabilized HU");
      assert.equal(readTmOffsetFrac(dB), 0, "tmOffsetFrac must remain 0 in HU");
      dB.assertCanonicalState();
    },
  },
  {
    id: "T2-071",
    name: "True Motion 75% Radius Auto-Reset Never Overshoots Boundary & cu_tm_reset Safe in HU RM",
    features: ["F14"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCREEN_BOXES}] = await Promise.all([loadAdapter(), loadSpec()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      bootToTx(drv);
      assert.equal(readEffectivePres(drv), "HU");
      assert.equal(readEffectiveMotion(drv), "RM");
      drv.press("cu_tm_reset");
      assert.equal(readTmOffsetFrac(drv), 0, "cu_tm_reset in HU RM must be safe no-op with 0 offset");

      // Switch LIVE to NU TM on 0.125 NM so ownship moves quickly toward 75% rim and triggers auto-reset
      cycleBoxUntil(drv, "mode", FAR2127_SCREEN_BOXES, readEffectivePres, "NU");
      cycleBoxUntil(drv, "tm_rm", FAR2127_SCREEN_BOXES, readEffectiveMotion, "TM");
      stepToRangeNm(drv, 0.125);
      let maxObserved = 0;
      let sawReset = false;
      let prevFrac = readTmOffsetFrac(drv);
      for (let i = 0; i < 40; i++) {
        drv.tick(2);
        const curFrac = readTmOffsetFrac(drv);
        assert.ok(Number.isFinite(curFrac) && curFrac >= 0, `tmOffsetFrac must be finite >= 0, got ${curFrac}`);
        assert.ok(curFrac <= 0.76, `True Motion offset must auto-reset before exceeding 75% radius (got ${curFrac})`);
        if (curFrac > maxObserved) maxObserved = curFrac;
        if (prevFrac > 0.2 && curFrac < prevFrac) sawReset = true;
        prevFrac = curFrac;
      }
      assert.ok(maxObserved > 0.1, `Ownship in NU TM on 0.125 NM must advance across PPI (maxObserved=${maxObserved})`);
      assert.ok(sawReset, "True Motion must execute 75% radius auto-reset during 80 ticks at 0.125 NM");
      drv.assertCanonicalState();
    },
  },
  {
    id: "T2-072",
    name: "Invalid Presentation/Motion Codec Rejection & Clean Recovery After headingSensorFault Clears",
    features: ["F14"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod] = await Promise.all([loadAdapter(), loadModel()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});

      for (const badPres of ["WEST_UP", "EAST_UP", "", null, 1]) {
        assertCodecRejectsBadSetting(drv, modelMod, ["presentationMode"], badPres, `bad presentationMode=${String(badPres)}`);
      }
      for (const badMot of ["XM", "TRUE", "", null, 2]) {
        assertCodecRejectsBadSetting(drv, modelMod, ["motionMode"], badMot, `bad motionMode=${String(badMot)}`);
      }

      patchFarSettings(drv, modelMod, [[["presentationMode"], "NU"], [["motionMode"], "TM"]]);
      bootToTx(drv);
      drv.fixture("headingSensorFault", true);
      drv.tick(2);
      assert.equal(readHdgValid(drv), false);
      assert.equal(readEffectivePres(drv), "HU");
      assert.equal(readEffectiveMotion(drv), "RM");

      drv.fixture("headingSensorFault", false);
      drv.tick(2);
      assert.equal(readHdgValid(drv), true, "Clearing headingSensorFault must restore hdgValid=true");
      assert.equal(readEffectivePres(drv), "NU", "Clearing headingSensorFault must restore stabilized NU mode");
      assert.equal(readEffectiveMotion(drv), "TM", "Clearing headingSensorFault must restore TM mode");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  // --------------------------------------------------------------------------
  // F15: Speed & Stabilization (SEA STAB vs GND STAB) (T2-073 .. T2-077)
  // --------------------------------------------------------------------------
  {
    id: "T2-073",
    name: "headingSensorFault Blanks Heading, Forces REL Vectors & Raises AIS CPA/TCPA Warning (E04)",
    features: ["F15"],
    edgeCases: ["E04"],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod] = await Promise.all([loadAdapter(), loadModel()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      patchFarSettings(drv, modelMod, [
        [["presentationMode"], "NU"],
        [["vectorMode"], "TRUE"],
        [["aisDisplayMode"], "ALL"],
      ]);
      bootToTx(drv);
      drv.tick(1);

      drv.fixture("headingSensorFault", true);
      drv.tick(2);
      const p = drv.probe();
      assert.equal(readHdgValid(drv), false, "headingSensorFault must invalidate heading");
      const alarms = readAlarmIds(drv);
      assert.ok(alarms.some(id => /HDG|GYRO|HEADING/i.test(String(id))), `Expected HDG/GYRO alarm, got ${JSON.stringify(alarms)}`);
      const effVec = String(p.effectiveVectorMode ?? p.arpa?.effectiveVectorMode ?? "").toUpperCase();
      assert.equal(effVec, "REL", `headingSensorFault must force effectiveVectorMode="REL", got ${effVec}`);
      const noCpaWarn = asBool(p.noCpaTcpaWarning ?? getAisInfo(p).noCpaTcpaForAis, false);
      assert.equal(noCpaWarn, true, "headingSensorFault with AIS enabled must raise NO CPA/TCPA FOR AIS warning");
      drv.assertCanonicalState();
    },
  },
  {
    id: "T2-074",
    name: "speedSensorFault With LOG Blanks Speed Validity & Cleanly Switches to GPS (GND STAB) or MAN (SEA STAB) (E05)",
    features: ["F15"],
    edgeCases: ["E05"],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod, {FAR2127_SCREEN_BOXES}] = await Promise.all([
        loadAdapter(),
        loadModel(),
        loadSpec(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      patchFarSettings(drv, modelMod, [[["speedSource"], "LOG"], [["manualSpeedKn"], 10]]);
      bootToTx(drv);
      drv.fixture("speedSensorFault", true);
      drv.tick(2);

      assert.equal(readSpdValid(drv), false, "speedSensorFault must mark physical LOG sensor spdValid=false");
      assert.equal(readActiveSpeedValid(drv), false, "speedSensorFault with LOG must invalidate active speed");
      const alarms = readAlarmIds(drv);
      assert.ok(alarms.some(id => /SPD|LOG|SPEED/i.test(String(id))), `Expected SPD/LOG alarm, got ${JSON.stringify(alarms)}`);

      // Switch LIVE via spd box to GPS -> GND STAB & valid active speed
      cycleBoxUntil(drv, "spd", FAR2127_SCREEN_BOXES, d => getPresentationInfo(d).speedSource, "GPS");
      drv.tick(1);
      const pGps = drv.probe();
      assert.equal(String(pGps.effectiveSpeedSource ?? "").toUpperCase(), "GPS", "effectiveSpeedSource must switch to GPS");
      assert.equal(asBool(pGps.gpsValid, false), true, "GPS fallback must have gpsValid=true");
      assert.equal(readActiveSpeedValid(drv), true, "GPS fallback must restore valid active speed");
      assert.equal(getPresentationInfo(drv).stabilization, "GND STAB", "GPS speed source must indicate GND STAB");

      // Switch LIVE via spd box to MAN -> SEA STAB & valid active speed
      cycleBoxUntil(drv, "spd", FAR2127_SCREEN_BOXES, d => getPresentationInfo(d).speedSource, "MAN");
      drv.tick(1);
      const pMan = drv.probe();
      assert.equal(String(pMan.effectiveSpeedSource ?? "").toUpperCase(), "MAN", "effectiveSpeedSource must switch to MAN");
      assert.equal(readActiveSpeedValid(drv), true, "MAN speed source must provide valid active speed");
      assert.equal(getPresentationInfo(drv).stabilization, "SEA STAB", "MAN speed source must indicate SEA STAB");
      assert.equal(getPresentationInfo(drv).manualSpeedKn, 10);

      // Clearing speedSensorFault restores hardware LOG sensor health
      drv.fixture("speedSensorFault", false);
      cycleBoxUntil(drv, "spd", FAR2127_SCREEN_BOXES, d => getPresentationInfo(d).speedSource, "LOG");
      drv.tick(2);
      assert.equal(readSpdValid(drv), true, "Clearing speedSensorFault must restore hardware LOG spdValid=true");
      assert.equal(String(drv.probe().effectiveSpeedSource ?? "").toUpperCase(), "LOG");
      assert.equal(readActiveSpeedValid(drv), true, "Recovered LOG must be valid active speed source");
      assert.equal(getPresentationInfo(drv).stabilization, "SEA STAB", "Recovered LOG must indicate SEA STAB");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-075",
    name: "getFar2127StabilizationMode Mapping & gpsSensorFault Handling Under GPS Speed Source",
    features: ["F15"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod, {getFar2127StabilizationMode}] = await Promise.all([
        loadAdapter(),
        loadModel(),
        loadSpec(),
      ]);
      assert.equal(getFar2127StabilizationMode("LOG"), "SEA STAB");
      assert.equal(getFar2127StabilizationMode("MAN"), "SEA STAB");
      assert.equal(getFar2127StabilizationMode("BT"), "GND STAB");
      assert.equal(getFar2127StabilizationMode("GPS"), "GND STAB");
      assert.equal(getFar2127StabilizationMode("REF"), "GND STAB");
      assert.equal(getFar2127StabilizationMode("XYZ"), "SEA STAB");
      assert.equal(getFar2127StabilizationMode(null), "SEA STAB");

      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      patchFarSettings(drv, modelMod, [[["speedSource"], "GPS"]]);
      bootToTx(drv);
      drv.fixture("gpsSensorFault", true);
      drv.tick(2);
      const p = drv.probe();
      assert.equal(asBool(p.gpsValid, true), false, "gpsSensorFault must set gpsValid=false");
      const alarms = readAlarmIds(drv);
      assert.ok(alarms.some(id => /GPS|POSN|EPFS/i.test(String(id))), `gpsSensorFault must raise GPS/POSN alarm (got ${JSON.stringify(alarms)})`);
      drv.assertCanonicalState();
    },
  },
  {
    id: "T2-076",
    name: "Manual Speed (manualSpeedKn) Exact Boundary [0.0, 99.9] in Settings Codec",
    features: ["F15"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod] = await Promise.all([loadAdapter(), loadModel()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});

      patchFarSettings(drv, modelMod, [[["speedSource"], "MAN"], [["manualSpeedKn"], 0]]);
      assert.equal(getPresentationInfo(drv).manualSpeedKn, 0);
      patchFarSettings(drv, modelMod, [[["manualSpeedKn"], 99.9]]);
      assert.equal(getPresentationInfo(drv).manualSpeedKn, 99.9);

      for (const badSpd of [-0.1, -10, 100, 150, Number.NaN, "12", null]) {
        assertCodecRejectsBadSetting(drv, modelMod, ["manualSpeedKn"], badSpd, `bad manualSpeedKn=${String(badSpd)}`);
      }
      bootToTx(drv);
      assert.equal(getPresentationInfo(drv).manualSpeedKn, 99.9);
      drv.assertCanonicalState();
    },
  },
  {
    id: "T2-077",
    name: "Manual SET (0..359° Integer) & DRIFT (0.0..9.9 kn) Exact Boundaries in Settings Codec",
    features: ["F15"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, modelMod] = await Promise.all([loadAdapter(), loadModel()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});

      // Contract (finalized M1 spec.mjs:1315-1316 & T1-077): setDeg is 0..359 integer deg, driftKn is 0..9.9 kn
      patchFarSettings(drv, modelMod, [[["setDeg"], 0], [["driftKn"], 0]]);
      assert.equal(getPresentationInfo(drv).setDeg, 0);
      assert.equal(getPresentationInfo(drv).driftKn, 0);
      patchFarSettings(drv, modelMod, [[["setDeg"], 359], [["driftKn"], 9.9]]);
      assert.equal(getPresentationInfo(drv).setDeg, 359);
      assert.equal(getPresentationInfo(drv).driftKn, 9.9);

      for (const badSet of [-1, 360, 400, 359.9, Number.NaN, null]) {
        assertCodecRejectsBadSetting(drv, modelMod, ["setDeg"], badSet, `bad setDeg=${String(badSet)}`);
      }
      for (const badDrift of [-0.1, 10, 25, Number.NaN, null]) {
        assertCodecRejectsBadSetting(drv, modelMod, ["driftKn"], badDrift, `bad driftKn=${String(badDrift)}`);
      }
      bootToTx(drv);
      assert.equal(getPresentationInfo(drv).setDeg, 359);
      assert.equal(getPresentationInfo(drv).driftKn, 9.9);
      drv.assertCanonicalState();
    },
  },

  // --------------------------------------------------------------------------
  // F16: Off-Center (75% radius) & 2x ZOOM (T2-078 .. T2-082)
  // --------------------------------------------------------------------------
  {
    id: "T2-078",
    name: "OFF CENTER Clamps Strictly <= 0.75 PPI Radius Across All 4 Extreme Rim Quadrants",
    features: ["F16"],
    edgeCases: [],
    async run() {
      const {FAR2127_ADAPTER} = await loadAdapter();
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      bootToTx(drv);
      stepToRangeNm(drv, 6);
      const worldBefore = JSON.stringify(drv.world());

      // 4 extreme PPI rim points (each > 0.95*r from center (500, 512))
      const quadrants = [
        {name: "NE", x: 800, y: 210},
        {name: "SE", x: 800, y: 810},
        {name: "SW", x: 200, y: 810},
        {name: "NW", x: 200, y: 210},
      ];
      for (const q of quadrants) {
        drv.touch(q.x, q.y, "move");
        drv.press("off_center");
        const oc = readOffCenter(drv);
        assert.equal(oc.active, true, `${q.name}: OFF CENTER must engage in RM at 6 NM`);
        assert.ok(oc.frac > 0 && oc.frac <= 0.75 + 1e-6,
          `${q.name}: OFF CENTER radius fraction must clamp <= 0.75 (got ${oc.frac})`);
        // Toggle back off for next quadrant
        drv.press("off_center");
        assert.equal(readOffCenter(drv).active, false, `${q.name}: second press must cancel OFF CENTER`);
      }
      assert.equal(JSON.stringify(drv.world()), worldBefore, "OFF CENTER must never mutate worldState");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-079",
    name: "OFF CENTER Strictly Disabled in True Motion (TM) Mode & at Maximum Range (96 NM IMO / 120 NM Non-IMO)",
    features: ["F16"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCREEN_BOXES}] = await Promise.all([loadAdapter(), loadSpec()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      bootToTx(drv);

      // (a) Disabled in TM mode
      cycleBoxUntil(drv, "mode", FAR2127_SCREEN_BOXES, readEffectivePres, "NU");
      cycleBoxUntil(drv, "tm_rm", FAR2127_SCREEN_BOXES, readEffectiveMotion, "TM");
      drv.touch(700, 400, "move");
      drv.press("off_center");
      assert.equal(readOffCenter(drv).active, false, "OFF CENTER key must be disabled in TM mode");
      drv.clickScreenBox("off_center", FAR2127_SCREEN_BOXES);
      assert.equal(readOffCenter(drv).active, false, "OFF CENTER box must be disabled in TM mode");

      // (b) Disabled at 96 NM in IMO RM mode
      cycleBoxUntil(drv, "tm_rm", FAR2127_SCREEN_BOXES, readEffectiveMotion, "RM");
      stepToRangeNm(drv, 96);
      drv.touch(700, 400, "move");
      drv.press("off_center");
      assert.equal(readOffCenter(drv).active, false, "OFF CENTER must be disabled at 96 NM IMO max range");

      // (c) Disabled at 120 NM in NON_IMO RM mode
      toggleRangeSetViaMenu(drv);
      stepToRangeNm(drv, 120);
      drv.touch(700, 400, "move");
      drv.press("off_center");
      assert.equal(readOffCenter(drv).active, false, "OFF CENTER must be disabled at 120 NM Non-IMO max range");
      drv.assertCanonicalState();
    },
  },
  {
    id: "T2-080",
    name: "2x ZOOM Strictly Disabled at Minimum Range (0.125 NM) & in True Motion (TM) Mode",
    features: ["F16"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCREEN_BOXES}] = await Promise.all([loadAdapter(), loadSpec()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      bootToTx(drv);

      // (a) Disabled at 0.125 NM in RM
      stepToRangeNm(drv, 0.125);
      drv.touch(600, 400, "move");
      drv.clickScreenBox("zoom", FAR2127_SCREEN_BOXES);
      assert.equal(readZoom(drv), false, "2x ZOOM must be disabled at 0.125 NM");

      // (b) Disabled in TM mode at 6 NM
      stepToRangeNm(drv, 6);
      cycleBoxUntil(drv, "mode", FAR2127_SCREEN_BOXES, readEffectivePres, "NU");
      cycleBoxUntil(drv, "tm_rm", FAR2127_SCREEN_BOXES, readEffectiveMotion, "TM");
      drv.touch(600, 400, "move");
      drv.clickScreenBox("zoom", FAR2127_SCREEN_BOXES);
      assert.equal(readZoom(drv), false, "2x ZOOM must be disabled in TM mode");
      drv.assertCanonicalState();
    },
  },
  {
    id: "T2-081",
    name: "Range Boundary Transitions Auto-Cancel Active 2x ZOOM (at 0.125 NM) & OFF CENTER (at Max Range)",
    features: ["F16"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCREEN_BOXES}] = await Promise.all([loadAdapter(), loadSpec()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      bootToTx(drv);

      // (a) Engage 2x ZOOM at 0.5 NM, then step down to 0.125 NM -> auto-cancel
      stepToRangeNm(drv, 0.5);
      drv.touch(600, 400, "move");
      drv.clickScreenBox("zoom", FAR2127_SCREEN_BOXES);
      assert.equal(readZoom(drv), true, "2x ZOOM must activate at 0.5 NM RM");
      stepToRangeNm(drv, 0.125);
      assert.equal(readZoom(drv), false, "Stepping down to 0.125 NM must auto-cancel active 2x ZOOM");

      // (b) Engage OFF CENTER at 24 NM, then step up to 96 NM -> auto-cancel
      stepToRangeNm(drv, 24);
      drv.touch(680, 420, "move");
      drv.press("off_center");
      assert.equal(readOffCenter(drv).active, true, "OFF CENTER must activate at 24 NM RM");
      stepToRangeNm(drv, 96);
      assert.equal(readOffCenter(drv).active, false, "Stepping up to 96 NM max range must auto-cancel active OFF CENTER");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
  {
    id: "T2-082",
    name: "Mutual Exclusion Between OFF CENTER, 2x ZOOM & Switching Into True Motion (TM)",
    features: ["F16"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCREEN_BOXES}] = await Promise.all([loadAdapter(), loadSpec()]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER});
      bootToTx(drv);
      cycleBoxUntil(drv, "mode", FAR2127_SCREEN_BOXES, readEffectivePres, "NU");
      stepToRangeNm(drv, 6);

      // Engage OFF CENTER, then engage 2x ZOOM -> never both active simultaneously
      drv.touch(680, 420, "move");
      drv.press("off_center");
      assert.equal(readOffCenter(drv).active, true);
      drv.clickScreenBox("zoom", FAR2127_SCREEN_BOXES);
      assert.equal(readOffCenter(drv).active && readZoom(drv), false,
        "OFF CENTER and 2x ZOOM must be mutually exclusive");

      // Switch into TM -> both OFF CENTER and 2x ZOOM must be false
      drv.clickScreenBox("tm_rm", FAR2127_SCREEN_BOXES);
      assert.equal(readEffectiveMotion(drv), "TM");
      assert.equal(readOffCenter(drv).active, false, "Switching to TM must clear OFF CENTER");
      assert.equal(readZoom(drv), false, "Switching to TM must clear 2x ZOOM");
      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },
];
