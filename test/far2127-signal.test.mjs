import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

import {
  DEFAULT_BRIDGE_WORLD_SCENARIO,
  initialMaritimeWorldState,
  advanceMaritimeWorld,
  computeTargetEncounter,
  projectMaritimeSensorBus,
} from "../src/core/maritime-world.mjs";
import { observeTrainingStatus } from "../src/core/scenario.mjs";
import { fingerprint } from "../src/core/protocol.mjs";

import {
  deepFreeze,
  FAR2127_ID,
  FAR2127_PROFILE_REVISION,
  FAR2127_NOISE_STREAM,
  FAR2127_PROFILE,
  FAR2127_RADIATORS,
  FAR2127_HOLD_THRESHOLDS_MS,
  FAR2127_CONTROLS,
  FAR2127_GESTURES,
  FAR2127_FIXTURES,
  FAR2127_RADAR_SPECS,
  FAR2127_RANGE_SETS,
  FAR2127_RANGE_UNITS,
  FAR2127_PULSE_ORDER,
  FAR2127_PRESENTATION_MODES,
  FAR2127_PULSES,
  FAR2127_RANGES_IMO,
  FAR2127_RANGES_NON_IMO,
  getFar2127Ranges,
  getFar2127RangeEntry,
  clampFar2127PulseForRange,
  cycleFar2127PulseForRange,
  convertFar2127NmToUnit,
  convertFar2127UnitToNm,
  formatFar2127Range,
  getFar2127StabilizationMode,
  FAR2127_PALETTE_IDS,
  FAR2127_COLOR_PALETTES,
  FAR2127_ECHO_COLOR_IDS,
  FAR2127_ECHO_COLOR_LUTS,
  resolveFar2127EchoColor,
  FAR2127_SCREEN_GEOMETRY,
  FAR2127_SCREEN_BOXES,
  FAR2127_SCREEN_BOX_MAP,
  hitTestFar2127Screen,
  FAR2127_PICTURE_PRESETS,
  FAR2127_PICTURE_PRESET_MAP,
  getFar2127PicturePreset,
  FAR2127_FKEY_MACROS,
  FAR2127_DEFAULT_FKEY_ASSIGNMENTS,
  FAR2127_TRAIL_TIME_PRESETS,
  getFar2127TrailDurationSec,
  FAR2127_MAIN_MENU_TREE,
} from "../src/devices/far2127/spec.mjs";

import {
  FAR2127_COASTAL_FAIRWAY_SCENARIO,
  FAR2127_CLUTTER_HARBOR_SCENARIO,
  FAR2127_OPEN_SEA_TRIAL_SCENARIO,
  FAR2127_SAR_SART_FAULTS_SCENARIO,
  FAR2127_SCENARIOS,
  FAR2127_BRIDGE_SYNC_SCENARIO,
  FAR2127_ALL_SCENARIOS,
  FAR2127_STRESS_NOISE_STREAM,
  getFar2127ScenarioById,
  createCustomFar2127Scenario,
  generateFar2127StressTargets,
  applyFar2127StressFixture,
} from "../src/devices/far2127/scenarios.mjs";

import {
  FAR2127_DEFAULT_BEARING_BINS,
  FAR2127_DEFAULT_RANGE_BINS,
  FAR2127_ECHO_MAX_LEVEL,
  FAR2127_TRAIL_TIMES,
  evaluateFar2127PolarEchoGrid,
  stepFar2127Trails,
  isPointOccludedByFar2127Land,
  isBearingInFar2127BlindSector,
} from "../src/devices/far2127/radar-signal.mjs";

import {
  FAR2127_SUPPORTED_LANGUAGES,
  FAR2127_I18N_EN_KEYS,
  FAR2127_I18N_VI_KEYS,
  resolveFar2127Lang,
  isVietnameseFar2127,
  hasFar2127Key,
  tFar2127,
  localizeFar2127Box,
  localizeFar2127GuidanceAction,
  localizeFar2127MenuGroup,
  localizeFar2127MenuItem,
  localizeFar2127Choice,
  localizeFar2127PowerMode,
  localizeFar2127Alarm,
} from "../src/devices/far2127/i18n.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

function assertDeepFrozen(value, path = "root") {
  if (!value || typeof value !== "object") return;
  assert.equal(Object.isFrozen(value), true, `${path} must be frozen`);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertDeepFrozen(value[i], `${path}[${i}]`);
    }
  } else {
    for (const k of Object.keys(value)) {
      assertDeepFrozen(value[k], `${path}.${k}`);
    }
  }
}

function assertJsonCanonical(value, path = "root") {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    assert.equal(Number.isFinite(value), true, `${path} must be finite`);
    assert.equal(Object.is(value, -0), false, `${path} must not be -0`);
    return;
  }
  assert.equal(typeof value, "object", `${path} must be JSON-canonical`);
  assert.equal(value instanceof Map, false, `${path} must not be Map`);
  assert.equal(value instanceof Set, false, `${path} must not be Set`);
  assert.equal(ArrayBuffer.isView(value), false, `${path} must not be TypedArray`);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assert.equal(Object.hasOwn(value, String(i)), true, `${path}[${i}] must not be sparse`);
      assertJsonCanonical(value[i], `${path}[${i}]`);
    }
    return;
  }
  for (const k of Object.keys(value)) {
    assertJsonCanonical(value[k], `${path}.${k}`);
  }
}

function sumPatch(grid, bearingBins, rangeBins, azCenter, rBinCenter, azHalf = 2, rHalf = 2) {
  let sum = 0;
  let peak = 0;
  let lit = 0;
  for (let da = -azHalf; da <= azHalf; da++) {
    const az = (((azCenter + da) % bearingBins) + bearingBins) % bearingBins;
    const rowOff = az * rangeBins;
    for (let db = -rHalf; db <= rHalf; db++) {
      const b = rBinCenter + db;
      if (b < 0 || b >= rangeBins) continue;
      const v = grid[rowOff + b];
      sum += v;
      if (v > peak) peak = v;
      if (v > 0) lit++;
    }
  }
  return { sum, peak, lit };
}

function sumAllGrid(grid) {
  let sum = 0;
  let lit = 0;
  let peak = 0;
  for (let i = 0; i < grid.length; i++) {
    const v = grid[i];
    if (v > 0) {
      sum += v;
      lit++;
      if (v > peak) peak = v;
    }
  }
  return { sum, lit, peak };
}

function makeSimpleTargetScenario({ targets, landmasses = [], buoys = [], racons = [], weather = {} }) {
  return deepFreeze({
    id: "far2127-unit-synthetic",
    version: 1,
    seed: 212799,
    bottomDepthM: 50,
    bottomVariationM: 2,
    fish: [],
    syntheticOwnship: { lat: 10.0, lon: 107.0, speedKn: 0, courseDeg: 0, temperatureC: 27 },
    bottomClassification: { sourceClass: "SYNTHETIC_FIXTURE", classes: { Mud: 0.5, Sand: 0.5, Gravel: 0, Rock: 0 } },
    ownship: {
      mmsi: "574002127", name: "TEST OWN", callSign: "3WTO",
      lat: 10.0, lon: 107.0, sogKn: 0, stwKn: 0, cogDeg: 0, hdgDeg: 0,
      rotDegPerMin: 0, rudderDeg: 0, waterTempC: 27, draftM: 5,
    },
    traffic: targets,
    landmasses,
    buoys,
    racons,
    weather: { seaState: 0, rainRate: 0, windDirDeg: 0, windSpeedKn: 0, interferenceLevel: 0, rainSqualls: [], ...weather },
  });
}

function placeAt(originLat, originLon, brgDeg, rangeNm) {
  const rad = (brgDeg * Math.PI) / 180;
  const lat = Math.round((originLat + (rangeNm * Math.cos(rad)) / 60) * 1e6) / 1e6;
  const cosLat = Math.max(0.1, Math.cos(((originLat + lat) * 0.5 * Math.PI) / 180));
  const lon = Math.round((originLon + (rangeNm * Math.sin(rad)) / (60 * cosLat)) * 1e6) / 1e6;
  return { lat, lon };
}

/* ========================================================================== *
 * Group 1: Static Guardrails & Zero-Banned-API Audit (All 4 M1 Source Files)
 * ========================================================================== */

test("Group 1: Static audit — zero banned APIs, tokens, Node builtins, or cross-device imports in M1 modules", async () => {
  const files = [
    "src/devices/far2127/spec.mjs",
    "src/devices/far2127/scenarios.mjs",
    "src/devices/far2127/radar-signal.mjs",
    "src/devices/far2127/i18n.mjs",
  ];
  const forbiddenPatterns = [
    /import\.meta/,
    /\beval\s*\(/,
    /\bnew\s+Function\b/,
    /\bMath\.random\b/,
    /\bDate\.now\b/,
    /\bperformance\.now\b/,
    /["'`]node:/,
    /\bprocess\./,
    /https?:\/\//,
    /\bfcv588\b/i,
    /\bmdc2060\b/i,
    /\bnew\s+(?:Map|Set|WeakMap|WeakSet)\b/,
  ];
  const forbiddenExactTokens = [
    "innerHTML",
    "outerHTML",
    "insertAdjacentHTML",
    "write",
    "writeln",
    "XMLHttpRequest",
    "WebSocket",
    "EventSource",
    "fetch",
    "serial",
    "usb",
    "bluetooth",
  ];
  const identOrLiteralRe = new RegExp(
    `(?:\\b(?:${forbiddenExactTokens.join("|")})\\b|["'\`](?:${forbiddenExactTokens.join("|")})["'\`])`
  );

  for (const rel of files) {
    const src = await readFile(resolve(REPO_ROOT, rel), "utf8");
    for (const pat of forbiddenPatterns) {
      assert.equal(pat.test(src), false, `${rel} matched forbidden pattern ${pat}`);
    }
    const tokenMatch = src.match(identOrLiteralRe);
    assert.equal(tokenMatch, null, `${rel} contained forbidden token: ${tokenMatch?.[0]}`);
  }
});

/* ========================================================================== *
 * Group 2: spec.mjs — Identity, Controls, Ranges/Pulses, Palettes, SXGA & Menu
 * ========================================================================== */

test("Group 2A: spec.mjs identity, deep-freeze, JSON-canonical profile, 49 controls & 16 fixtures", () => {
  assert.equal(FAR2127_ID, "furuno.far2127.rcu014_015");
  assert.equal(FAR2127_PROFILE_REVISION, "public-reference-v1");
  assert.equal(FAR2127_NOISE_STREAM, "sensor:far2127:radar-v1");
  assert.equal(FAR2127_PROFILE.firmwareVersion, null);
  assert.equal(FAR2127_PROFILE.hardwareValidated, false);
  assert.equal(FAR2127_PROFILE.trainingOnly, true);

  for (const obj of [
    FAR2127_PROFILE,
    FAR2127_RADIATORS,
    FAR2127_HOLD_THRESHOLDS_MS,
    FAR2127_CONTROLS,
    FAR2127_GESTURES,
    FAR2127_FIXTURES,
    FAR2127_RADAR_SPECS,
    FAR2127_PULSES,
    FAR2127_RANGES_IMO,
    FAR2127_RANGES_NON_IMO,
    FAR2127_COLOR_PALETTES,
    FAR2127_ECHO_COLOR_LUTS,
    FAR2127_SCREEN_GEOMETRY,
    FAR2127_SCREEN_BOXES,
    FAR2127_SCREEN_BOX_MAP,
    FAR2127_PICTURE_PRESETS,
    FAR2127_FKEY_MACROS,
    FAR2127_TRAIL_TIME_PRESETS,
    FAR2127_MAIN_MENU_TREE,
  ]) {
    assertDeepFrozen(obj);
    assertJsonCanonical(obj);
    assert.match(fingerprint(obj), /^f0-fnv1a32-[0-9a-f]{8}$/);
  }

  assert.equal(FAR2127_CONTROLS.length, 49);
  assert.equal(new Set(FAR2127_CONTROLS).size, 49);
  assert.equal(Object.keys(FAR2127_GESTURES).length, 49);
  const idRe = /^[a-z][a-z0-9_-]{1,23}$/;
  const holdSet = new Set(Object.keys(FAR2127_HOLD_THRESHOLDS_MS));
  assert.deepEqual([...holdSet].sort(), ["cancel_trails", "hl_off", "index_line", "power", "target_cancel"]);

  for (const ctrl of FAR2127_CONTROLS) {
    assert.match(ctrl, idRe, `control id ${ctrl} invalid`);
    const gestures = FAR2127_GESTURES[ctrl];
    assert.ok(Array.isArray(gestures) && gestures.length > 0);
    if (holdSet.has(ctrl)) {
      assert.deepEqual(gestures, ["down", "up", "cancel"]);
      assert.equal(gestures.includes("press"), false);
    }
  }

  assert.equal(FAR2127_FIXTURES.length, 16);
  assert.equal(new Set(FAR2127_FIXTURES).size, 16);
  assert.equal(FAR2127_RADIATORS.XN12AF.horizontalBeamwidthDeg, 1.8);
  assert.equal(FAR2127_RADIATORS.XN20AF.horizontalBeamwidthDeg, 1.23);
  assert.equal(FAR2127_RADIATORS.XN24AF.horizontalBeamwidthDeg, 0.95);
  assert.deepEqual(FAR2127_RADAR_SPECS.rpmOptions, [24, 42]);

  // Regression: deepFreeze traverses nested unfrozen children inside shallowly frozen outer containers & handles cycles
  const nestedChild = { a: 1, list: [{ b: 2 }] };
  const shallowOuter = Object.freeze({ nestedChild });
  deepFreeze(shallowOuter);
  assert.equal(Object.isFrozen(nestedChild), true);
  assert.equal(Object.isFrozen(nestedChild.list), true);
  assert.equal(Object.isFrozen(nestedChild.list[0]), true);
  const cyclic = { tag: "cycle" };
  cyclic.self = cyclic;
  deepFreeze(cyclic);
  assert.equal(Object.isFrozen(cyclic), true);

  // Regression (iter3 fix 2): deepFreeze freezes non-enumerable & Symbol-keyed own children and skips getters
  const hiddenChild = { secret: { nested: 1 } };
  const symKey = Symbol("symChild");
  const symChild = { arr: [{ val: 2 }] };
  const complexObj = { [symKey]: symChild };
  Object.defineProperty(complexObj, "hidden", { value: hiddenChild, enumerable: false });
  Object.defineProperty(complexObj, "throwingGetter", {
    get() { throw new Error("getter must not be invoked by deepFreeze"); },
    enumerable: true,
  });
  deepFreeze(complexObj);
  assert.equal(Object.isFrozen(complexObj), true);
  assert.equal(Object.isFrozen(hiddenChild), true);
  assert.equal(Object.isFrozen(hiddenChild.secret), true);
  assert.equal(Object.isFrozen(symChild), true);
  assert.equal(Object.isFrozen(symChild.arr[0]), true);
});

test("Group 2B: spec.mjs 11 IMO / 18 Non-IMO ranges, pulse matrix clamping, units & stabilization", () => {
  assert.equal(FAR2127_RANGES_IMO.length, 11);
  assert.equal(FAR2127_RANGES_NON_IMO.length, 18);
  assert.equal(FAR2127_RANGES_IMO[0].nm, 0.125);
  assert.equal(FAR2127_RANGES_IMO.at(-1).nm, 96);
  assert.equal(FAR2127_RANGES_NON_IMO[0].nm, 0.125);
  assert.equal(FAR2127_RANGES_NON_IMO.at(-1).nm, 120);
  assert.equal(getFar2127Ranges("IMO"), FAR2127_RANGES_IMO);
  assert.equal(getFar2127Ranges("NON_IMO"), FAR2127_RANGES_NON_IMO);

  for (let i = 0; i < FAR2127_RANGES_NON_IMO.length; i++) {
    const r = FAR2127_RANGES_NON_IMO[i];
    if (i > 0) assert.ok(r.nm > FAR2127_RANGES_NON_IMO[i - 1].nm);
    assert.ok(Math.abs(r.rings * r.ringNm - r.nm) < 1e-9, `ring math mismatch at ${r.nm}`);
    assert.equal(r.allowedPulses.includes(r.defaultPulse), true);
    assert.equal(clampFar2127PulseForRange(r.nm, null), r.defaultPulse);
    assert.equal(clampFar2127PulseForRange(r.nm, "INVALID"), r.defaultPulse);
    for (const p of FAR2127_PULSE_ORDER) {
      const clamped = clampFar2127PulseForRange(r.nm, p);
      assert.equal(r.allowedPulses.includes(clamped), true);
    }
  }

  assert.equal(clampFar2127PulseForRange(0.25, "L"), "S1");
  assert.equal(clampFar2127PulseForRange(48, "S1"), "L");
  assert.equal(clampFar2127PulseForRange(6, "S1"), "M1");
  assert.equal(clampFar2127PulseForRange(6, "L"), "L");
  assert.equal(cycleFar2127PulseForRange(6, "M1", 1), "M2");
  assert.equal(cycleFar2127PulseForRange(6, "M3", 1), "L");
  assert.equal(cycleFar2127PulseForRange(6, "L", 1), "M1");
  assert.equal(cycleFar2127PulseForRange(6, "M1", -1), "L");
  // Verify all 8 TEST_INFRA §6.2 aligned rows (0.75, 1, 1.5, 3, 4, 6, 8, 32 NM)
  assert.deepEqual(getFar2127RangeEntry(0.75, "NON_IMO").allowedPulses, ["S1", "S2", "M1"]);
  assert.deepEqual(getFar2127RangeEntry(1, "NON_IMO").allowedPulses, ["S1", "S2", "M1"]);
  assert.deepEqual(getFar2127RangeEntry(1.5, "NON_IMO").allowedPulses, ["S1", "S2", "M1", "M2"]);
  assert.deepEqual(getFar2127RangeEntry(3, "NON_IMO").allowedPulses, ["S2", "M1", "M2", "M3"]);
  assert.deepEqual(getFar2127RangeEntry(4, "NON_IMO").allowedPulses, ["S2", "M1", "M2", "M3"]);
  assert.deepEqual(getFar2127RangeEntry(6, "NON_IMO").allowedPulses, ["M1", "M2", "M3", "L"]);
  assert.deepEqual(getFar2127RangeEntry(8, "NON_IMO").allowedPulses, ["M1", "M2", "M3", "L"]);
  assert.deepEqual(getFar2127RangeEntry(32, "NON_IMO").allowedPulses, ["M3", "L"]);
  assert.equal(getFar2127RangeEntry(5.8).nm, 6);
  assert.equal(getFar2127RangeEntry(NaN).nm, 6);

  // Regression (iter3 fix 1): IEEE-754 ULP boundary clamping on extreme finite ranges
  for (const extremeNm of [5e17, 1e20, 1e308]) {
    assert.equal(getFar2127RangeEntry(extremeNm, "NON_IMO").nm, 120);
    assert.equal(getFar2127RangeEntry(extremeNm, "IMO").nm, 96);
  }
  assert.equal(getFar2127RangeEntry(-1e308, "NON_IMO").nm, 0.125);
  assert.equal(clampFar2127PulseForRange(1e20, "L"), "L");
  assert.equal(clampFar2127PulseForRange(1e20, "S1"), "L");

  assert.equal(convertFar2127NmToUnit(10, "NM"), 10);
  assert.ok(Math.abs(convertFar2127NmToUnit(10, "km") - 18.52) < 1e-9);
  assert.ok(Math.abs(convertFar2127UnitToNm(18.52, "km") - 10) < 1e-9);
  assert.equal(convertFar2127NmToUnit(-1, "NM"), null);
  assert.equal(formatFar2127Range(0.125, "NM"), "0.125 NM");
  assert.equal(formatFar2127Range(1.5, "NM"), "1.5 NM");
  assert.equal(formatFar2127Range(120, "NM"), "120 NM");
  assert.equal(formatFar2127Range(-0, "NM", { includeUnit: false }), "0");
  assert.equal(formatFar2127Range(NaN, "NM"), "--");

  // Regression: non-string unit guards & finite overflow guards
  const nullProtoUnit = Object.create(null);
  let coercedCount = 0;
  const sneakyUnit = { toString() { coercedCount++; return "km"; } };
  assert.equal(convertFar2127NmToUnit(6, nullProtoUnit), 6);
  assert.equal(convertFar2127UnitToNm(6, nullProtoUnit), 6);
  assert.equal(formatFar2127Range(6, nullProtoUnit), "6 NM");
  assert.equal(formatFar2127Range(6, sneakyUnit), "6 NM");
  assert.equal(coercedCount, 0);
  assert.equal(convertFar2127NmToUnit(1e308, "km"), null);
  assert.equal(formatFar2127Range(1e308, "km"), "--");
  const bigRangeStr = formatFar2127Range(1e308, "NM");
  assert.equal(bigRangeStr.includes("Infinity"), false, `unexpected Infinity in ${bigRangeStr}`);

  assert.equal(getFar2127StabilizationMode("GPS"), "GND STAB");
  assert.equal(getFar2127StabilizationMode("BT"), "GND STAB");
  assert.equal(getFar2127StabilizationMode("REF"), "GND STAB");
  assert.equal(getFar2127StabilizationMode("LOG"), "SEA STAB");
  assert.equal(getFar2127StabilizationMode("MAN"), "SEA STAB");
  assert.equal(getFar2127StabilizationMode("UNKNOWN"), "SEA STAB");
});

test("Group 2C: spec.mjs 6 palettes, 4 echo LUTs, 51 non-overlapping SXGA boxes & menu tree (9 groups, 98 items)", () => {
  assert.equal(FAR2127_PALETTE_IDS.length, 6);
  for (const id of FAR2127_PALETTE_IDS) {
    const p = FAR2127_COLOR_PALETTES[id];
    assert.equal(p.sourceClass, "ORIGINAL_TRAINING_ARTWORK");
    assert.equal(p.isLightBackground, false);
    assert.equal(p.ppiFillRgb.length, 3);
  }
  assert.equal(FAR2127_ECHO_COLOR_IDS.length, 4);
  for (const id of FAR2127_ECHO_COLOR_IDS) {
    const lut = FAR2127_ECHO_COLOR_LUTS[id];
    assert.equal(lut.sourceClass, "ORIGINAL_TRAINING_ARTWORK");
    assert.equal(lut.levels, 16);
    assert.equal(lut.hex.length, 16);
    assert.equal(lut.rgb.length, 16);
    assert.equal(resolveFar2127EchoColor(id, 0), null);
    assert.equal(resolveFar2127EchoColor(id, 15, 15), lut.hex[15]);
    assert.equal(resolveFar2127EchoColor(id, 255, 255), lut.hex[15]);
  }

  // Exact SXGA 1280x1024 geometry & 51 boxes geometric proof
  const { width, height, ppiCenterX, ppiCenterY, ppiRadius } = FAR2127_SCREEN_GEOMETRY;
  assert.deepEqual(FAR2127_SCREEN_GEOMETRY, {
    width: 1280, height: 1024, ppiCenterX: 500, ppiCenterY: 512, ppiRadius: 430,
  });
  assert.equal(FAR2127_SCREEN_BOXES.length, 51);
  assert.equal(Object.keys(FAR2127_SCREEN_BOX_MAP).length, 51);

  let minRadialClearance = Infinity;
  let minPairGutter = Infinity;

  for (let i = 0; i < FAR2127_SCREEN_BOXES.length; i++) {
    const a = FAR2127_SCREEN_BOXES[i];
    assert.ok(a.x >= 0 && a.y >= 0 && a.x + a.w <= width && a.y + a.h <= height, `box ${a.id} out of canvas`);
    // Circle-to-AABB exact distance
    const cx = Math.max(a.x, Math.min(ppiCenterX, a.x + a.w));
    const cy = Math.max(a.y, Math.min(ppiCenterY, a.y + a.h));
    const clearance = Math.hypot(cx - ppiCenterX, cy - ppiCenterY) - ppiRadius;
    assert.ok(clearance >= 10 - 1e-6, `box ${a.id} clearance ${clearance.toFixed(2)}px < 10px`);
    if (clearance < minRadialClearance) minRadialClearance = clearance;

    for (let j = i + 1; j < FAR2127_SCREEN_BOXES.length; j++) {
      const b = FAR2127_SCREEN_BOXES[j];
      const dx = Math.max(0, Math.max(a.x - (b.x + b.w), b.x - (a.x + a.w)));
      const dy = Math.max(0, Math.max(a.y - (b.y + b.h), b.y - (a.y + a.h)));
      const sep = Math.max(dx, dy);
      assert.ok(sep >= 4, `boxes ${a.id} & ${b.id} overlap or gutter < 4px (${sep}px)`);
      if (sep < minPairGutter) minPairGutter = sep;
    }

    // Hit-test exact center of every box
    const hit = hitTestFar2127Screen(a.x + a.w / 2, a.y + a.h / 2);
    assert.equal(hit.region, "box", `center of ${a.id} did not hit box`);
    assert.equal(hit.boxId, a.id);
    assert.match(fingerprint(hit), /^f0-fnv1a32-[0-9a-f]{8}$/);
  }
  assert.ok(minRadialClearance >= 10);
  assert.ok(minPairGutter >= 4);

  // Hit-test PPI center & cardinal bearings + outside/NaN
  const cHit = hitTestFar2127Screen(500, 512);
  assert.deepEqual(cHit, { region: "ppi", boxId: null, ppiDx: 0, ppiDy: 0, ppiNormR: 0, ppiBearingDeg: 0 });
  assert.equal(hitTestFar2127Screen(500, 312).ppiBearingDeg, 0);
  assert.equal(hitTestFar2127Screen(700, 512).ppiBearingDeg, 90);
  assert.equal(hitTestFar2127Screen(500, 712).ppiBearingDeg, 180);
  assert.equal(hitTestFar2127Screen(300, 512).ppiBearingDeg, 270);
  assert.equal(hitTestFar2127Screen(-10, 50).region, "outside");
  assert.equal(hitTestFar2127Screen(NaN, 100).region, "outside");
  assert.equal(hitTestFar2127Screen(100, Infinity).boxId, null);

  // Regression: resolveFar2127EchoColor non-string guard & hitTestFar2127Screen extreme coordinate finite guard
  let echoCoerceCount = 0;
  assert.equal(resolveFar2127EchoColor(Object.create(null), 8), resolveFar2127EchoColor("YELLOW", 8));
  assert.equal(
    resolveFar2127EchoColor({ toString() { echoCoerceCount++; return "GREEN"; } }, 8),
    resolveFar2127EchoColor("YELLOW", 8)
  );
  assert.equal(echoCoerceCount, 0);
  for (const [ex, ey] of [[1e306, 0], [1e308, 1e308], [-1e308, 1e308], [1e13, 500]]) {
    const extHit = hitTestFar2127Screen(ex, ey);
    assert.equal(extHit.region, "outside");
    assert.equal(extHit.boxId, null);
    assert.equal(Number.isFinite(extHit.ppiDx), true);
    assert.equal(Number.isFinite(extHit.ppiDy), true);
    assert.equal(Number.isFinite(extHit.ppiNormR), true);
    assert.equal(Number.isFinite(extHit.ppiBearingDeg), true);
  }

  // Presets, F-keys, Trails, Main Menu (9 groups, 98 items)
  assert.equal(FAR2127_PICTURE_PRESETS.length, 13);
  assert.equal(getFar2127PicturePreset("ROUGH SEA"), FAR2127_PICTURE_PRESET_MAP["ROUGH SEA"]);
  assert.equal(getFar2127PicturePreset("__proto__"), null);
  assert.equal(FAR2127_FKEY_MACROS.length, 18);
  assert.equal(FAR2127_DEFAULT_FKEY_ASSIGNMENTS.f1, "EBL_OFFSET");
  assert.equal(FAR2127_TRAIL_TIME_PRESETS.length, 12);
  assert.equal(getFar2127TrailDurationSec("CONT"), null);
  assert.equal(getFar2127TrailDurationSec("48H"), 172800);
  assert.equal(getFar2127TrailDurationSec("OFF"), 0);

  assert.equal(FAR2127_MAIN_MENU_TREE.length, 9);
  const totalMenuItems = FAR2127_MAIN_MENU_TREE.reduce((acc, g) => acc + g.items.length, 0);
  assert.equal(totalMenuItems, 98);
});

/* ========================================================================== *
 * Group 3: scenarios.mjs — All 4 Scenarios, Bridge Sync, Custom & Stress
 * ========================================================================== */

test("Group 3A: All 4 scenarios + Bridge Sync pass core maritime-world, deep-freeze & fingerprint", () => {
  assert.equal(FAR2127_SCENARIOS.length, 4);
  assert.equal(FAR2127_BRIDGE_SYNC_SCENARIO, DEFAULT_BRIDGE_WORLD_SCENARIO);
  assert.equal(FAR2127_ALL_SCENARIOS.length, 5);

  for (const s of FAR2127_ALL_SCENARIOS) {
    assertDeepFrozen(s);
    assertJsonCanonical(s);
    assert.match(fingerprint(s), /^f0-fnv1a32-[0-9a-f]{8}$/);
    const w0 = initialMaritimeWorldState(s);
    const w1 = advanceMaritimeWorld(s, w0, 5);
    const bus = projectMaritimeSensorBus(s, w1);
    const obs = observeTrainingStatus(s, w1);
    assert.ok(bus.depthBelowTransducerM > 0);
    assert.ok(Array.isArray(bus.sentences) && bus.sentences.length >= 7);
    assert.equal(obs.bottomDepthM, w1.bottomDepthM);
    assert.equal(getFar2127ScenarioById(s.id), s);
  }

  assert.equal(getFar2127ScenarioById("far2127-bridge-sync"), DEFAULT_BRIDGE_WORLD_SCENARIO);
  assert.equal(getFar2127ScenarioById("unknown-id"), null);
  assert.equal(getFar2127ScenarioById(""), null);
  assert.equal(getFar2127ScenarioById(null), null);

  // Core Bridge Sync untouched verification
  const bWorld = initialMaritimeWorldState(FAR2127_BRIDGE_SYNC_SCENARIO);
  const bBus = projectMaritimeSensorBus(FAR2127_BRIDGE_SYNC_SCENARIO, bWorld);
  assert.equal(bBus.sentences.includes("$HEHDT,89.0,T*1E"), true);
  assert.deepEqual(bWorld.targets.map(t => t.name), ["PACIFIC STAR", "HAI AU 18"]);
});

test("Group 3B: Scenario 1-4 domain geometry invariants (headland, shadow, CPA/TCPA, SART, 2nd-trace)", () => {
  // Scenario 1: Coastal Fairway
  const s1 = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  const w1 = initialMaritimeWorldState(s1);
  const tip = s1.landmasses[0].headlandTip;
  const tipEnc = computeTargetEncounter(w1.ownship, { ...tip, sogKn: 0, cogDeg: 0 });
  assert.ok(Math.abs(tipEnc.rangeNm - 3.499) < 0.05);
  assert.ok(Math.abs(tipEnc.bearingDeg - 59.0) < 0.5);
  for (const t of w1.targets) {
    const enc = computeTargetEncounter(w1.ownship, t);
    assert.equal(isPointOccludedByFar2127Land(w1.ownship, enc.bearingDeg, enc.rangeNm, s1.landmasses), false);
  }
  const oriental = w1.targets.find(t => t.name === "ORIENTAL STAR");
  const oriEnc = computeTargetEncounter(w1.ownship, oriental);
  assert.ok(Math.abs(oriEnc.cpaNm - 0.35) < 0.02);
  assert.ok(Math.abs(oriEnc.tcpaMin - 13.0) < 0.2);

  // Scenario 2: Clutter Harbor (permanent shadow, dynamic shadow transition, squall coverage, Racon K)
  const s2 = FAR2127_CLUTTER_HARBOR_SCENARIO;
  const w2t0 = initialMaritimeWorldState(s2);
  const w2t120 = advanceMaritimeWorld(s2, w2t0, 120);
  const shadowCoaster0 = w2t0.targets.find(t => t.name === "SHADOW COASTER 07");
  const shadowEnc0 = computeTargetEncounter(w2t0.ownship, shadowCoaster0);
  assert.equal(isPointOccludedByFar2127Land(w2t0.ownship, shadowEnc0.bearingDeg, shadowEnc0.rangeNm, s2.landmasses), true);
  const shadowCoaster120 = w2t120.targets.find(t => t.name === "SHADOW COASTER 07");
  const shadowEnc120 = computeTargetEncounter(w2t120.ownship, shadowCoaster120);
  assert.equal(isPointOccludedByFar2127Land(w2t120.ownship, shadowEnc120.bearingDeg, shadowEnc120.rangeNm, s2.landmasses), true);

  const tug0 = w2t0.targets.find(t => t.name === "EMERGING TUG 03");
  const tugEnc0 = computeTargetEncounter(w2t0.ownship, tug0);
  assert.equal(isPointOccludedByFar2127Land(w2t0.ownship, tugEnc0.bearingDeg, tugEnc0.rangeNm, s2.landmasses), false);
  const tug120 = w2t120.targets.find(t => t.name === "EMERGING TUG 03");
  const tugEnc120 = computeTargetEncounter(w2t120.ownship, tug120);
  assert.equal(isPointOccludedByFar2127Land(w2t120.ownship, tugEnc120.bearingDeg, tugEnc120.rangeNm, s2.landmasses), true);
  assert.equal(s2.racons[0].morseChar, "K");
  assert.equal(s2.racons[0].morsePattern, "-.-");

  // Scenario 3: Open-Sea Multi-Ship Trial
  const s3 = FAR2127_OPEN_SEA_TRIAL_SCENARIO;
  const w3 = initialMaritimeWorldState(s3);
  const titanEnc = computeTargetEncounter(w3.ownship, w3.targets.find(t => t.name === "PACIFIC TITAN"));
  const meridianEnc = computeTargetEncounter(w3.ownship, w3.targets.find(t => t.name === "ASIA MERIDIAN"));
  assert.ok(titanEnc.cpaNm < 1.0 && titanEnc.tcpaMin >= 8 && titanEnc.tcpaMin <= 25);
  assert.ok(meridianEnc.cpaNm < 1.0 && meridianEnc.tcpaMin >= 8 && meridianEnc.tcpaMin <= 25);
  const refRig = s3.traffic.find(t => t.name === "BACH HO PLATFORM REF");
  assert.equal(refRig.sogKn, 0);
  assert.equal(refRig.isReferenceCandidate, true);
  const radarOnly = s3.traffic.find(t => t.name === "FISHING VESSEL 79");
  assert.equal(radarOnly.aisEnabled, false);
  assert.equal(radarOnly.radarVisible, true);
  const aisOnly = s3.traffic.find(t => t.name === "SY PHANTOM AIS");
  assert.equal(aisOnly.aisEnabled, true);
  assert.equal(aisOnly.radarVisible, false);
  assert.equal(aisOnly.rcsSqm, 0);

  // Scenario 4: SAR SART & Faults
  const s4 = FAR2127_SAR_SART_FAULTS_SCENARIO;
  const sartEnc = computeTargetEncounter(s4.ownship, { ...s4.sartBeacon, sogKn: 0, cogDeg: 0 });
  assert.ok(sartEnc.rangeNm >= 3 && sartEnc.rangeNm <= 8);
  assert.equal(s4.sartBeacon.dotCount, 12);
  assert.ok(sartEnc.rangeNm + 11 * s4.sartBeacon.dotSpacingNm < 12);
  assert.ok(s4.weather.seaState >= 5 && s4.weather.rainRate >= 5 && s4.weather.interferenceSource === true);
  assert.equal(s4.blindSectors[0].attenuation, 1.0);
  assert.equal(s4.secondTraceSources[0].trafficMmsi, "574041005");
});

test("Group 3C: createCustomFar2127Scenario fail-closed validation, immutability & stress generators", () => {
  // Idempotence on {}
  assert.equal(createCustomFar2127Scenario(FAR2127_COASTAL_FAIRWAY_SCENARIO, {}), FAR2127_COASTAL_FAIRWAY_SCENARIO);

  // Valid custom overrides
  const custom = createCustomFar2127Scenario(FAR2127_COASTAL_FAIRWAY_SCENARIO, {
    hdgDeg: 360,
    sogKn: 16.5,
    seaState: 5,
    rainRate: 4,
    interference: 2,
    blindSectors: [{ startRelDeg: 350, endRelDeg: 10 }],
    sartBeacon: { active: true },
  });
  assertDeepFrozen(custom);
  assertJsonCanonical(custom);
  assert.equal(custom.ownship.hdgDeg, 0);
  assert.equal(custom.ownship.cogDeg, 0);
  assert.equal(custom.ownship.sogKn, 16.5);
  assert.equal(custom.ownship.stwKn, 16.5);
  assert.equal(custom.syntheticOwnship.speedKn, 16.5);
  assert.equal(custom.weather.seaState, 5);
  assert.equal(custom.weather.interferenceLevel, 2);
  assert.equal(custom.blindSectors[0].attenuation, 1.0);
  assert.equal(custom.sartBeacon.dotCount, 12);

  // Bridge sync key-shape preservation
  const customBridge = createCustomFar2127Scenario(DEFAULT_BRIDGE_WORLD_SCENARIO, { sogKn: 10 });
  assert.equal(Object.hasOwn(customBridge, "weather"), false);
  assert.equal(Object.hasOwn(customBridge, "blindSectors"), false);
  assert.equal(customBridge.ownship.sogKn, 10);

  // Fail-closed rejections
  assert.throws(() => createCustomFar2127Scenario(FAR2127_COASTAL_FAIRWAY_SCENARIO, JSON.parse('{"__proto__":{"x":1}}')), TypeError);
  assert.throws(() => createCustomFar2127Scenario(FAR2127_COASTAL_FAIRWAY_SCENARIO, { constructor: {} }), TypeError);
  assert.throws(() => createCustomFar2127Scenario(FAR2127_COASTAL_FAIRWAY_SCENARIO, { unknownKey: 1 }), TypeError);
  assert.throws(() => createCustomFar2127Scenario(FAR2127_COASTAL_FAIRWAY_SCENARIO, { [Symbol("x")]: 1 }), TypeError);
  assert.throws(() => createCustomFar2127Scenario(FAR2127_COASTAL_FAIRWAY_SCENARIO, { lat: NaN }), RangeError);
  assert.throws(() => createCustomFar2127Scenario(FAR2127_COASTAL_FAIRWAY_SCENARIO, { seaState: 9 }), RangeError);
  assert.throws(() => createCustomFar2127Scenario(FAR2127_COASTAL_FAIRWAY_SCENARIO, {
    blindSectors: [{ startRelDeg: 0, endRelDeg: 140 }],
  }), RangeError);
  assert.throws(() => createCustomFar2127Scenario(FAR2127_COASTAL_FAIRWAY_SCENARIO, {
    blindSectors: [
      { startRelDeg: 0, endRelDeg: 20 },
      { startRelDeg: 40, endRelDeg: 60 },
      { startRelDeg: 80, endRelDeg: 100 },
    ],
  }), RangeError);

  // Stress generators determinism & bounds
  assert.equal(FAR2127_STRESS_NOISE_STREAM, "sensor:far2127:stress-targets-v1");
  const tA = generateFar2127StressTargets(105, { seed: 777 });
  const tB = generateFar2127StressTargets(105, { seed: 777 });
  assert.equal(fingerprint(tA), fingerprint(tB));
  assert.equal(tA.length, 105);

  const s105 = applyFar2127StressFixture(FAR2127_OPEN_SEA_TRIAL_SCENARIO, "stress105Targets");
  assertDeepFrozen(s105);
  const radarWithin30 = s105.traffic.filter(t =>
    t.radarVisible !== false && t.rcsSqm > 0 && computeTargetEncounter(s105.ownship, t).rangeNm <= 30
  );
  assert.ok(radarWithin30.length >= 105);
  assert.equal(new Set(s105.traffic.map(t => t.mmsi)).size, s105.traffic.length);

  const s1000 = applyFar2127StressFixture(FAR2127_OPEN_SEA_TRIAL_SCENARIO, "stress1000Ais");
  assertDeepFrozen(s1000);
  const aisValid = s1000.traffic.filter(t => t.aisEnabled !== false);
  assert.ok(aisValid.length >= 1020);
  assert.equal(new Set(s1000.traffic.map(t => t.mmsi)).size, s1000.traffic.length);

  assert.throws(() => generateFar2127StressTargets(-1), RangeError);
  assert.throws(() => generateFar2127StressTargets(2001), RangeError);
  assert.throws(() => applyFar2127StressFixture(FAR2127_OPEN_SEA_TRIAL_SCENARIO, "unknownFixture"), TypeError);

  // Regressions (scenarios.mjs fixes 4-10):
  // 4) Blind-sector attenuation rounding-to-0 bypass rejected (< 0.001)
  assert.throws(() => createCustomFar2127Scenario(FAR2127_COASTAL_FAIRWAY_SCENARIO, {
    blindSectors: [{ startRelDeg: 10, endRelDeg: 20, attenuation: 0.0001 }],
  }), RangeError);
  assert.throws(() => createCustomFar2127Scenario(FAR2127_COASTAL_FAIRWAY_SCENARIO, {
    blindSectors: [{ startRelDeg: 10, endRelDeg: 20, attenuation: 0.0004 }],
  }), RangeError);
  assert.equal(createCustomFar2127Scenario(FAR2127_COASTAL_FAIRWAY_SCENARIO, {
    blindSectors: [{ startRelDeg: 10, endRelDeg: 20, attenuation: 0.001 }],
  }).blindSectors[0].attenuation, 0.001);

  // 5) IEEE-754 exact 135.0 deg spans (e.g. 121.1 -> 256.1) accepted; > 135 rejected
  const exact135 = createCustomFar2127Scenario(FAR2127_COASTAL_FAIRWAY_SCENARIO, {
    blindSectors: [
      { startRelDeg: 121.1, endRelDeg: 256.1 },
      { startRelDeg: 300.1, endRelDeg: 75.1 },
    ],
  });
  assert.equal(exact135.blindSectors.length, 2);
  assert.throws(() => createCustomFar2127Scenario(FAR2127_COASTAL_FAIRWAY_SCENARIO, {
    blindSectors: [{ startRelDeg: 121.1, endRelDeg: 256.101 }],
  }), RangeError);

  // 6) -0 seed canonicalized to +0
  const seedNegZero = createCustomFar2127Scenario(FAR2127_COASTAL_FAIRWAY_SCENARIO, { seed: -0 });
  assert.equal(Object.is(seedNegZero.seed, 0), true);
  assert.equal(Object.is(seedNegZero.seed, -0), false);

  // 7) Non-enumerable allowlisted override rejected fail-closed
  const nonEnumOv = Object.defineProperty({}, "seaState", { value: 6, enumerable: false });
  assert.throws(() => createCustomFar2127Scenario(FAR2127_COASTAL_FAIRWAY_SCENARIO, nonEnumOv), TypeError);

  // 8) All 5 canonical frozen bases remain idempotent while malformed frozen bases (NaN / undefined) are sanitized
  for (const canon of FAR2127_ALL_SCENARIOS) {
    assert.equal(createCustomFar2127Scenario(canon, {}), canon);
  }
  const nanFrozenBase = deepFreeze({
    ...FAR2127_COASTAL_FAIRWAY_SCENARIO,
    ownship: { ...FAR2127_COASTAL_FAIRWAY_SCENARIO.ownship, lat: NaN },
  });
  const sanitizedNan = createCustomFar2127Scenario(nanFrozenBase, {});
  assert.notEqual(sanitizedNan, nanFrozenBase);
  assert.equal(Number.isFinite(sanitizedNan.ownship.lat), true);
  const undefFrozenBase = deepFreeze({
    ...FAR2127_COASTAL_FAIRWAY_SCENARIO,
    ownship: { ...FAR2127_COASTAL_FAIRWAY_SCENARIO.ownship, lat: undefined },
  });
  const sanitizedUndef = createCustomFar2127Scenario(undefFrozenBase, {});
  assert.notEqual(sanitizedUndef, undefFrozenBase);
  assert.equal(Number.isFinite(sanitizedUndef.ownship.lat), true);

  // 9) MAX_SAFE_INTEGER seed does not overflow in applyFar2127StressFixture
  const maxSeedBase = createCustomFar2127Scenario(FAR2127_OPEN_SEA_TRIAL_SCENARIO, { seed: Number.MAX_SAFE_INTEGER });
  const maxStress105 = applyFar2127StressFixture(maxSeedBase, "stress105Targets");
  assertDeepFrozen(maxStress105);
  assert.ok(maxStress105.traffic.length >= 105);
  const maxStress1000 = applyFar2127StressFixture(maxSeedBase, "stress1000Ais");
  assertDeepFrozen(maxStress1000);
  assert.ok(maxStress1000.traffic.length >= 1020);

  // 10) Caller-owned unfrozen base scenario is NEVER frozen in place
  const mutableBase = structuredClone(FAR2127_OPEN_SEA_TRIAL_SCENARIO);
  const derivedFromMut = createCustomFar2127Scenario(mutableBase, { seaState: 4 });
  assertDeepFrozen(derivedFromMut);
  assert.equal(Object.isFrozen(mutableBase), false);
  assert.equal(Object.isFrozen(mutableBase.traffic), false);
  assert.equal(Object.isFrozen(mutableBase.traffic[0]), false);
  assert.equal(Object.isFrozen(mutableBase.weather.rainSqualls), false);
  const stressedFromMut = applyFar2127StressFixture(mutableBase, "stress105Targets");
  assertDeepFrozen(stressedFromMut);
  assert.equal(Object.isFrozen(mutableBase), false);
  assert.equal(Object.isFrozen(mutableBase.traffic), false);
  assert.equal(Object.isFrozen(mutableBase.traffic[0]), false);

  // Regressions (iter3 fixes 3-7):
  // 3) JSON.parse own "__proto__" key (top-level, nested, frozen & unfrozen) rejected fail-closed
  const protoTopBase = JSON.parse(JSON.stringify(FAR2127_COASTAL_FAIRWAY_SCENARIO));
  Object.defineProperty(protoTopBase, "__proto__", {
    value: { polluted: 1 }, enumerable: true, configurable: true, writable: true,
  });
  assert.throws(() => createCustomFar2127Scenario(protoTopBase, { seaState: 3 }), TypeError);
  assert.throws(() => applyFar2127StressFixture(protoTopBase, "stress105Targets"), TypeError);

  const nestedProtoJson = JSON.stringify(FAR2127_COASTAL_FAIRWAY_SCENARIO)
    .replace('"traffic":[{', '"traffic":[{"__proto__":{"hijacked":true},');
  assert.throws(() => createCustomFar2127Scenario(JSON.parse(nestedProtoJson), { seaState: 3 }), TypeError);
  assert.throws(() => applyFar2127StressFixture(JSON.parse(nestedProtoJson), "stress105Targets"), TypeError);
  const frozenProtoBase = deepFreeze(JSON.parse(nestedProtoJson));
  assert.throws(() => createCustomFar2127Scenario(frozenProtoBase, {}), TypeError);
  assert.throws(() => applyFar2127StressFixture(frozenProtoBase, "stress105Targets"), TypeError);

  // 4) validateSartBeacon sanitizes malformed base.sartBeacon (missing/NaN coords, OOB fields, non-strings)
  const missingLonSartBase = deepFreeze({ ...FAR2127_COASTAL_FAIRWAY_SCENARIO, sartBeacon: { active: true } });
  const sartFixedLon = createCustomFar2127Scenario(missingLonSartBase, { sartBeacon: { lat: 10.5 } });
  assert.equal(sartFixedLon.sartBeacon.lat, 10.5);
  assert.equal(Number.isFinite(sartFixedLon.sartBeacon.lon), true);
  assert.ok(sartFixedLon.sartBeacon.lon >= -180 && sartFixedLon.sartBeacon.lon <= 180);

  const oobSartBase = deepFreeze({
    ...FAR2127_COASTAL_FAIRWAY_SCENARIO,
    sartBeacon: { lat: 999, lon: -999, dotCount: -5, dotSpacingNm: -10, frequencyGhz: 999, id: 123, name: null },
  });
  const sartSanitized = createCustomFar2127Scenario(oobSartBase, { sartBeacon: { active: true } });
  assertJsonCanonical(sartSanitized);
  assert.ok(sartSanitized.sartBeacon.lat >= -85 && sartSanitized.sartBeacon.lat <= 85);
  assert.ok(sartSanitized.sartBeacon.lon >= -180 && sartSanitized.sartBeacon.lon <= 180);
  assert.equal(sartSanitized.sartBeacon.dotCount, 12);
  assert.equal(sartSanitized.sartBeacon.dotSpacingNm, 0.64);
  assert.equal(sartSanitized.sartBeacon.frequencyGhz, 9.41);
  assert.equal(sartSanitized.sartBeacon.id, "sart-custom-01");
  assert.ok(typeof sartSanitized.sartBeacon.name === "string" && sartSanitized.sartBeacon.name.length > 0);

  // 5) applyFar2127StressFixture canonicalizes -0 seed, sanitizes NaN ownship & resists hostile fixtureName/mmsi
  const stressNegZero = applyFar2127StressFixture({ ...FAR2127_OPEN_SEA_TRIAL_SCENARIO, seed: -0 }, "stress105Targets");
  assert.equal(Object.is(stressNegZero.seed, 0), true);
  assert.equal(Object.is(stressNegZero.seed, -0), false);
  const stressNanOwn = applyFar2127StressFixture({
    ...FAR2127_OPEN_SEA_TRIAL_SCENARIO,
    ownship: { ...FAR2127_OPEN_SEA_TRIAL_SCENARIO.ownship, lat: NaN },
    traffic: [{ mmsi: Object.create(null), lat: 10.5, lon: 107.0, rcsSqm: 500 }],
  }, "stress105Targets");
  assert.equal(Number.isFinite(stressNanOwn.ownship.lat), true);
  assert.equal(stressNanOwn.syntheticOwnship.lat, stressNanOwn.ownship.lat);
  assert.throws(
    () => applyFar2127StressFixture(FAR2127_OPEN_SEA_TRIAL_SCENARIO, Object.create(null)),
    err => err instanceof TypeError && err.message.includes("unsupported stress fixture")
  );
  assert.throws(
    () => applyFar2127StressFixture(FAR2127_OPEN_SEA_TRIAL_SCENARIO, { [Symbol.toPrimitive]() { throw new Error("boom"); } }),
    err => err instanceof TypeError && err.message.includes("unsupported stress fixture")
  );

  // 6) Frozen-base -0 override bypass eliminated (weather & ownship)
  const negZeroWeatherBase = deepFreeze({
    ...FAR2127_COASTAL_FAIRWAY_SCENARIO,
    weather: { ...FAR2127_COASTAL_FAIRWAY_SCENARIO.weather, seaState: -0 },
  });
  const fixedNegZeroWeather = createCustomFar2127Scenario(negZeroWeatherBase, { seaState: 0 });
  assert.notEqual(fixedNegZeroWeather, negZeroWeatherBase);
  assert.equal(Object.is(fixedNegZeroWeather.weather.seaState, 0), true);
  const negZeroOwnBase = deepFreeze({
    ...FAR2127_COASTAL_FAIRWAY_SCENARIO,
    ownship: { ...FAR2127_COASTAL_FAIRWAY_SCENARIO.ownship, rotDegPerMin: -0 },
  });
  const fixedNegZeroOwn = createCustomFar2127Scenario(negZeroOwnBase, {});
  assert.notEqual(fixedNegZeroOwn, negZeroOwnBase);
  assert.equal(Object.is(fixedNegZeroOwn.ownship.rotDegPerMin, 0), true);

  // 7) Unsafe integer base.seed (1e20) rejected in both custom builder & stress fixture
  const unsafeSeedBase = { ...FAR2127_COASTAL_FAIRWAY_SCENARIO, seed: 1e20 };
  assert.throws(() => createCustomFar2127Scenario(unsafeSeedBase, { seaState: 3 }), TypeError);
  assert.throws(() => applyFar2127StressFixture(unsafeSeedBase, "stress105Targets"), TypeError);
});

/* ========================================================================== *
 * Group 4: i18n.mjs — 100% EN/VI Parity, Spec Coverage & Prototype Safety
 * ========================================================================== */

test("Group 4: i18n.mjs 100% symmetric EN/VI parity, spec coverage & prototype-pollution safety", () => {
  assert.deepEqual(FAR2127_SUPPORTED_LANGUAGES, ["en", "vi"]);
  assert.deepEqual(FAR2127_I18N_EN_KEYS, FAR2127_I18N_VI_KEYS);
  assert.ok(FAR2127_I18N_EN_KEYS.length >= 350);

  // Language resolution
  assert.equal(resolveFar2127Lang("vi"), "vi");
  assert.equal(resolveFar2127Lang("en"), "en");
  assert.equal(resolveFar2127Lang({ settings: { language: "vi" } }), "vi");
  assert.equal(resolveFar2127Lang("fr"), "en");
  assert.equal(isVietnameseFar2127("vi"), true);
  assert.equal(isVietnameseFar2127("en"), false);

  // Verify every box, action, menu group, menu item, choice, palette, echo color, picture preset, F-key, scenario, lesson in BOTH EN & VI
  for (const box of FAR2127_SCREEN_BOXES) {
    assert.equal(hasFar2127Key("en", box.labelKey), true, `missing EN ${box.labelKey}`);
    assert.equal(hasFar2127Key("vi", box.labelKey), true, `missing VI ${box.labelKey}`);
    assert.ok(localizeFar2127Box(box.id, "en").length > 0);
    assert.ok(localizeFar2127Box(box.id, "vi").length > 0);
    for (const act of [box.leftAction, box.wheelAction, box.rightAction]) {
      if (act) {
        assert.equal(hasFar2127Key("en", `guidance.action.${act}`), true, `missing EN action ${act}`);
        assert.equal(hasFar2127Key("vi", `guidance.action.${act}`), true, `missing VI action ${act}`);
      }
    }
  }
  assert.equal(localizeFar2127GuidanceAction(null, "en"), "---");

  for (const grp of FAR2127_MAIN_MENU_TREE) {
    assert.equal(hasFar2127Key("en", grp.labelKey), true, `missing EN ${grp.labelKey}`);
    assert.equal(hasFar2127Key("vi", grp.labelKey), true, `missing VI ${grp.labelKey}`);
    assert.ok(localizeFar2127MenuGroup(grp.id, "vi").length > 0);
    for (const item of grp.items) {
      assert.equal(hasFar2127Key("en", item.labelKey), true, `missing EN ${item.labelKey}`);
      assert.equal(hasFar2127Key("vi", item.labelKey), true, `missing VI ${item.labelKey}`);
      assert.ok(localizeFar2127MenuItem(item.key, "vi").length > 0);
      if (Array.isArray(item.choices)) {
        for (const ch of item.choices) {
          const foundEn = ["choice.", "mode.", "palette.", "echoColor.", "picture.", "fkey."].some(p => hasFar2127Key("en", p + ch));
          const foundVi = ["choice.", "mode.", "palette.", "echoColor.", "picture.", "fkey."].some(p => hasFar2127Key("vi", p + ch));
          assert.equal(foundEn, true, `missing EN choice key for ${ch}`);
          assert.equal(foundVi, true, `missing VI choice key for ${ch}`);
          assert.ok(localizeFar2127Choice(ch, "vi").length > 0);
        }
      }
    }
  }

  for (const s of FAR2127_ALL_SCENARIOS) {
    assert.equal(hasFar2127Key("en", `scenario.${s.id}.title`), true);
    assert.equal(hasFar2127Key("vi", `scenario.${s.id}.desc`), true);
  }
  for (let i = 1; i <= 8; i++) {
    const id = `FAR2127-LEARN-0${i}`;
    assert.equal(hasFar2127Key("en", `lesson.${id}.title`), true);
    assert.equal(hasFar2127Key("vi", `lesson.${id}.desc`), true);
  }

  // Interpolation & prototype-pollution safety
  assert.equal(tFar2127("en", "power.warmupCountdown", { sec: 120 }), "WARMUP 120s");
  assert.equal(tFar2127("vi", "power.warmupCountdown", { sec: 120 }), "SẤY ĐÈN 120s");
  assert.equal(localizeFar2127PowerMode("warmup", "vi"), "SẤY ĐÈN");
  assert.equal(localizeFar2127Alarm("cpaDanger", "vi"), "NGUY CƠ VA CHẠM CPA/TCPA");

  for (const bad of ["__proto__", "constructor", "prototype"]) {
    assert.equal(hasFar2127Key("en", bad), false);
    assert.equal(hasFar2127Key("vi", bad), false);
    assert.equal(tFar2127("en", bad), "");
    assert.equal(tFar2127("vi", bad), "");
  }
  assert.equal(hasFar2127Key("en", "toString"), false);
  assert.equal(tFar2127("en", "toString"), "toString");
  assert.equal(tFar2127("en", "power.warmupCountdown", Object.create({ sec: 999 })), "WARMUP {sec}s");

  // Regressions (i18n.mjs fixes 11-13): safe primitive coercion, uppercase reserved keys & own-property lang resolution
  const throwingPrimitive = { [Symbol.toPrimitive]() { throw new Error("boom"); } };
  assert.equal(tFar2127("en", "power.warmupCountdown", { sec: Object.create(null) }), "WARMUP {sec}s");
  assert.equal(tFar2127("en", "power.warmupCountdown", { sec: throwingPrimitive }), "WARMUP {sec}s");
  assert.equal(tFar2127("en", "power.warmupCountdown", { sec: Symbol("s") }), "WARMUP {sec}s");
  assert.equal(localizeFar2127Choice(Object.create(null), "en"), "");
  assert.equal(localizeFar2127Choice(throwingPrimitive, "en"), "");
  assert.equal(localizeFar2127Choice(Symbol("s"), "en"), "");
  assert.equal(localizeFar2127PowerMode("__PROTO__", "en"), "");
  assert.equal(localizeFar2127PowerMode("CONSTRUCTOR", "en"), "");
  assert.equal(localizeFar2127PowerMode("PROTOTYPE", "en"), "");
  assert.equal(resolveFar2127Lang(Object.create({ language: "vi" })), "en");
  assert.equal(resolveFar2127Lang(Object.create({ settings: { language: "vi" } })), "en");
  assert.equal(resolveFar2127Lang({ settings: Object.create({ language: "vi" }) }), "en");

  // Regression (iter3 fix 8): reject non-finite numbers (NaN / ±Infinity) in tFar2127 & localizeFar2127Choice
  for (const nonFinite of [NaN, Infinity, -Infinity]) {
    assert.equal(tFar2127("en", "power.warmupCountdown", { sec: nonFinite }), "WARMUP {sec}s");
    assert.equal(localizeFar2127Choice(nonFinite, "en"), "");
  }
});

/* ========================================================================== *
 * Group 5: Determinism, Purity, computeMs Guardrail & Exception Recovery
 * ========================================================================== */

test("Group 5: Determinism, non-mutation, computeMs contract, STBY/OFF & mid-call exception recovery", () => {
  const s = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  const w = initialMaritimeWorldState(s);
  const rState = deepFreeze({ rangeNm: 6, gain: 55, acSea: 15, acRain: 10 });
  const wHashBefore = fingerprint(w);
  const sHashBefore = fingerprint(s);
  const rHashBefore = fingerprint(rState);

  const res1 = evaluateFar2127PolarEchoGrid({ worldState: w, scenario: s, radarState: rState });
  const res2 = evaluateFar2127PolarEchoGrid({ worldState: w, scenario: s, radarState: rState });

  assert.equal(res1.bearingBins, FAR2127_DEFAULT_BEARING_BINS);
  assert.equal(res1.rangeBins, FAR2127_DEFAULT_RANGE_BINS);
  assert.equal(FAR2127_ECHO_MAX_LEVEL, 255);
  assert.notEqual(res1.grid, res2.grid);
  assert.deepEqual(res1.grid, res2.grid);
  assert.deepEqual(res1.visibleContacts, res2.visibleContacts);
  assert.equal(res1.computeMs, 0);
  assert.equal(fingerprint(w), wHashBefore);
  assert.equal(fingerprint(s), sHashBefore);
  assert.equal(fingerprint(rState), rHashBefore);

  // Injected pure clock callback
  let tickClock = 100;
  const resClock = evaluateFar2127PolarEchoGrid({
    worldState: w,
    scenario: s,
    radarState: rState,
    clock: () => (tickClock += 0.42),
  });
  assert.ok(Math.abs(resClock.computeMs - 0.42) < 1e-6);

  // Empty {} call & custom dimensions
  const emptyRes = evaluateFar2127PolarEchoGrid({});
  assert.equal(emptyRes.grid.length, 360 * 200);
  const customDim = evaluateFar2127PolarEchoGrid({ bearingBins: 180, rangeBins: 100 });
  assert.equal(customDim.grid.length, 180 * 100);

  // STBY / OFF / WARMUP return all-zero grid
  for (const st of [{ powerMode: "off" }, { powerMode: "warmup" }, { powerMode: "standby" }, { txMode: "STBY" }]) {
    const offRes = evaluateFar2127PolarEchoGrid({ worldState: w, scenario: s, radarState: st });
    assert.equal(sumAllGrid(offRes.grid).sum, 0);
    assert.equal(offRes.visibleContacts.length, 0);
  }

  // Exception recovery: throwing getter mid-pipeline must NOT leak ghost pixels to next call
  const badWorld = {
    simTick: 0,
    ownship: w.ownship,
    targets: [
      w.targets[0],
      {
        get lat() {
          throw new Error("boom mid-pipeline");
        },
      },
    ],
  };
  assert.throws(() => evaluateFar2127PolarEchoGrid({ worldState: badWorld, scenario: s, radarState: { rangeNm: 6 } }));
  const cleanAfterThrow = evaluateFar2127PolarEchoGrid({
    worldState: { simTick: 0, ownship: w.ownship, targets: [] },
    radarState: { rangeNm: 6, gain: 30 },
  });
  assert.equal(sumAllGrid(cleanAfterThrow.grid).sum, 0);

  // Regression (fix 15): ifBufDirty full clear across shrink-then-grow dimension sequence (360x200 throw -> 16x16 -> 360x200)
  const ghostWorld = {
    simTick: 0,
    ownship: { lat: 10.0, lon: 107.0, hdgDeg: 0, cogDeg: 0, sogKn: 0 },
    targets: [
      { mmsi: "99", name: "GHOST", ...placeAt(10.0, 107.0, 270, 2.5), rcsSqm: 5000, lengthM: 100, beamM: 20 },
      { get lat() { throw new Error("boom after ghost splat"); } },
    ],
  };
  assert.throws(() => evaluateFar2127PolarEchoGrid({ worldState: ghostWorld, radarState: { rangeNm: 6, gain: 55 } }));
  evaluateFar2127PolarEchoGrid({ bearingBins: 16, rangeBins: 16, radarState: { rangeNm: 6, gain: 30 } });
  const bracketWorld = {
    simTick: 0,
    ownship: { lat: 10.0, lon: 107.0, hdgDeg: 0, cogDeg: 0, sogKn: 0 },
    targets: [
      { mmsi: "1", name: "NEAR", ...placeAt(10.0, 107.0, 270, 0.6), rcsSqm: 500, lengthM: 30, beamM: 8 },
      { mmsi: "2", name: "FAR", ...placeAt(10.0, 107.0, 270, 4.8), rcsSqm: 500, lengthM: 30, beamM: 8 },
    ],
  };
  const postShrinkRes = evaluateFar2127PolarEchoGrid({ worldState: bracketWorld, radarState: { rangeNm: 6, gain: 55 } });
  let ghostBandPeak = 0;
  for (let b = 75; b <= 95; b++) ghostBandPeak = Math.max(ghostBandPeak, postShrinkRes.grid[270 * 200 + b]);
  assert.equal(ghostBandPeak, 0, `shrink-then-grow leaked ghost target peak ${ghostBandPeak}`);

  // Regression (fix 18): cold-vs-warm landCache determinism when ownship is inside a deeply frozen landmass + accessor getter not cached
  const cos10 = Math.cos((10 * Math.PI) / 180);
  const toLL = (xNm, yNm) => [10.0 + yNm / 60, 107.0 + xNm / (60 * cos10)];
  const insidePoly = deepFreeze([{
    id: "inside-wrap",
    polygon: [toLL(-2, -2), toLL(2, -2), toLL(2, 2), toLL(-2, 2)],
    reflectivity: 0.9,
  }]);
  const insideOwn = { simTick: 0, ownship: { lat: 10.0, lon: 107.0, hdgDeg: 0 }, targets: [] };
  const insideCold = evaluateFar2127PolarEchoGrid({ worldState: insideOwn, landmasses: insidePoly, radarState: { rangeNm: 6, gain: 55 } });
  const insideWarm = evaluateFar2127PolarEchoGrid({ worldState: insideOwn, landmasses: insidePoly, radarState: { rangeNm: 6, gain: 55 } });
  assert.deepEqual(insideCold.grid, insideWarm.grid, "cold vs warm landCache inside polygon must match bit-for-bit");

  let getterCount = 0;
  const getterLand = Object.freeze([Object.freeze({
    id: "getter-land",
    get polygon() {
      getterCount++;
      return getterCount === 1
        ? [toLL(2, -1), toLL(3, -1), toLL(3, 1), toLL(2, 1)]
        : [toLL(4, -1), toLL(5, -1), toLL(5, 1), toLL(4, 1)];
    },
    reflectivity: 0.9,
  })]);
  const gLand1 = evaluateFar2127PolarEchoGrid({ worldState: insideOwn, landmasses: getterLand, radarState: { rangeNm: 6, gain: 55 } });
  const gLand2 = evaluateFar2127PolarEchoGrid({ worldState: insideOwn, landmasses: getterLand, radarState: { rangeNm: 6, gain: 55 } });
  assert.notDeepEqual(gLand1.grid, gLand2.grid, "frozen accessor landmass must never be cached");

  // Regression (fix 19): parseBoolFlag(NaN) falls back safely instead of evaluating truthy
  const nanFlagRes = evaluateFar2127PolarEchoGrid({
    radarState: { rangeNm: 6, gain: 55, sart: NaN, pm31Mode: NaN, noiseRej: NaN, secondEchoRej: NaN, acSeaAuto: NaN, acRainAuto: NaN },
  });
  assert.equal(nanFlagRes.sartActive, false);
  assert.equal(nanFlagRes.stats.sartModeActive, false);
  assert.equal(nanFlagRes.pmArcLevel, 0);

  // Regression (iter3 fix 9): exact IEEE-754 landCache blindKey (zero yaw or attenuation hash collisions)
  const eastIsland = deepFreeze([{
    id: "east-island-key-test",
    polygon: [toLL(2, -1.5), toLL(4, -1.5), toLL(4, 1.5), toLL(2, 1.5)],
    reflectivity: 0.95,
  }]);
  evaluateFar2127PolarEchoGrid({ worldState: insideOwn, landmasses: [], radarState: { rangeNm: 6, gain: 55 } });
  const coldAtten946 = evaluateFar2127PolarEchoGrid({
    worldState: insideOwn, landmasses: eastIsland,
    radarState: { rangeNm: 6, gain: 55, blindSectors: [{ startDeg: 60, endDeg: 120, relative: false, attenuation: 0.946 }] },
  });
  evaluateFar2127PolarEchoGrid({
    worldState: insideOwn, landmasses: eastIsland,
    radarState: { rangeNm: 6, gain: 55, blindSectors: [{ startDeg: 60, endDeg: 120, relative: false, attenuation: 0.954 }] },
  });
  const warmAtten946 = evaluateFar2127PolarEchoGrid({
    worldState: insideOwn, landmasses: eastIsland,
    radarState: { rangeNm: 6, gain: 55, blindSectors: [{ startDeg: 60, endDeg: 120, relative: false, attenuation: 0.946 }] },
  });
  assert.deepEqual(warmAtten946.grid, coldAtten946.grid, "attenuation 0.954 -> 0.946 must not collide in landCache");
  assert.deepEqual(warmAtten946.shadowMinRangeByBearing, coldAtten946.shadowMinRangeByBearing);

  const yawOwn1 = { simTick: 0, ownship: { lat: 10.0, lon: 107.0, hdgDeg: 9.996 }, targets: [] };
  const yawOwn2 = { simTick: 0, ownship: { lat: 10.0, lon: 107.0, hdgDeg: 10.004 }, targets: [] };
  const relBlind = [{ startRelDeg: 80, endRelDeg: 100, attenuation: 1.0 }];
  evaluateFar2127PolarEchoGrid({ worldState: insideOwn, landmasses: [], radarState: { rangeNm: 6, gain: 55 } });
  const coldYaw2 = evaluateFar2127PolarEchoGrid({
    worldState: yawOwn2, landmasses: eastIsland, radarState: { rangeNm: 6, gain: 55, blindSectors: relBlind },
  });
  evaluateFar2127PolarEchoGrid({
    worldState: yawOwn1, landmasses: eastIsland, radarState: { rangeNm: 6, gain: 55, blindSectors: relBlind },
  });
  const warmYaw2 = evaluateFar2127PolarEchoGrid({
    worldState: yawOwn2, landmasses: eastIsland, radarState: { rangeNm: 6, gain: 55, blindSectors: relBlind },
  });
  assert.deepEqual(warmYaw2.grid, coldYaw2.grid, "heading yaw 9.996 -> 10.004 must not collide in landCache");
  assert.deepEqual(warmYaw2.shadowMinRangeByBearing, coldYaw2.shadowMinRangeByBearing);
});

/* ========================================================================== *
 * Group 6: Radar Equation, Antenna Beamwidth & Pulse Width
 * ========================================================================== */

test("Group 6: Radar equation (RCS & R^4), AIS-only invisibility, radiator beamwidth & pulse width", () => {
  const pEast = placeAt(10.0, 107.0, 90, 4.0);
  const pWest = placeAt(10.0, 107.0, 270, 4.0);
  const pNorthNear = placeAt(10.0, 107.0, 0, 2.0);
  const pSouthFar = placeAt(10.0, 107.0, 180, 10.0);

  const sc = makeSimpleTargetScenario({
    targets: [
      { mmsi: "1", name: "BIG", lat: pEast.lat, lon: pEast.lon, sogKn: 0, cogDeg: 0, hdgDeg: 0, lengthM: 80, beamM: 15, rcsSqm: 2500 },
      { mmsi: "2", name: "SMALL", lat: pWest.lat, lon: pWest.lon, sogKn: 0, cogDeg: 0, hdgDeg: 0, lengthM: 12, beamM: 4, rcsSqm: 10 },
      { mmsi: "3", name: "NEAR", lat: pNorthNear.lat, lon: pNorthNear.lon, sogKn: 0, cogDeg: 0, hdgDeg: 0, lengthM: 50, beamM: 10, rcsSqm: 400 },
      { mmsi: "4", name: "FAR", lat: pSouthFar.lat, lon: pSouthFar.lon, sogKn: 0, cogDeg: 0, hdgDeg: 0, lengthM: 50, beamM: 10, rcsSqm: 400 },
    ],
  });
  const w = initialMaritimeWorldState(sc);
  const res = evaluateFar2127PolarEchoGrid({ worldState: w, scenario: sc, radarState: { rangeNm: 12, gain: 55, pulse: "M2" } });
  const bigPatch = sumPatch(res.grid, 360, 200, 90, Math.round((4 / 12) * 200), 2, 2);
  const smallPatch = sumPatch(res.grid, 360, 200, 270, Math.round((4 / 12) * 200), 2, 2);
  const nearPatch = sumPatch(res.grid, 360, 200, 0, Math.round((2 / 12) * 200), 2, 2);
  const farPatch = sumPatch(res.grid, 360, 200, 180, Math.round((10 / 12) * 200), 2, 2);

  assert.ok(bigPatch.peak > smallPatch.peak, `BIG (${bigPatch.peak}) > SMALL (${smallPatch.peak})`);
  assert.ok(nearPatch.peak > farPatch.peak, `NEAR (${nearPatch.peak}) > FAR (${farPatch.peak})`);

  // AIS-only contrast target (SY PHANTOM AIS) MUST NOT paint on radar or appear in visibleContacts
  const w3 = initialMaritimeWorldState(FAR2127_OPEN_SEA_TRIAL_SCENARIO);
  const res3 = evaluateFar2127PolarEchoGrid({
    worldState: w3,
    scenario: FAR2127_OPEN_SEA_TRIAL_SCENARIO,
    radarState: { rangeNm: 12, gain: 55 },
  });
  assert.equal(res3.visibleContacts.some(c => c.mmsi === "574031006"), false);
  const aisEnc = computeTargetEncounter(w3.ownship, w3.targets.find(t => t.mmsi === "574031006"));
  const aisPatch = sumPatch(res3.grid, 360, 200, Math.round(aisEnc.bearingDeg) % 360, Math.round((aisEnc.rangeNm / 12) * 200), 1, 1);
  assert.equal(aisPatch.peak, 0);

  // Radiator beamwidth ordering: XN12AF (1.8°) > XN20AF (1.23°) > XN24AF (0.95°)
  const singlePos = placeAt(10.0, 107.0, 90, 5.0);
  const scBeam = makeSimpleTargetScenario({
    targets: [{ mmsi: "9", name: "MID", lat: singlePos.lat, lon: singlePos.lon, sogKn: 0, cogDeg: 0, hdgDeg: 0, lengthM: 25, beamM: 7, rcsSqm: 600 }],
  });
  const wBeam = initialMaritimeWorldState(scBeam);
  const azWidth = rad => {
    const out = evaluateFar2127PolarEchoGrid({
      worldState: wBeam, scenario: scBeam, radarState: { rangeNm: 12, gain: 45, radiator: rad, pulse: "M1" },
    });
    const b = Math.round((5 / 12) * 200);
    let sum = 0;
    for (let da = -6; da <= 6; da++) {
      if (da === 0) continue; // compare azimuthal shoulder width
      sum += out.grid[((90 + da) % 360) * 200 + b];
    }
    return sum;
  };
  const w12 = azWidth("XN12AF");
  const w20 = azWidth("XN20AF");
  const w24 = azWidth("XN24AF");
  assert.ok(w12 > w20 && w20 > w24, `expected XN12AF (${w12}) > XN20AF (${w20}) > XN24AF (${w24})`);

  // Pulse width ordering: L > M2 > S1 (radial span & distant SNR)
  const farPos = placeAt(10.0, 107.0, 45, 9.5);
  const scPulse = makeSimpleTargetScenario({
    targets: [{ mmsi: "10", name: "DIST", lat: farPos.lat, lon: farPos.lon, sogKn: 0, cogDeg: 0, hdgDeg: 0, lengthM: 60, beamM: 12, rcsSqm: 500 }],
  });
  const wPulse = initialMaritimeWorldState(scPulse);
  const measurePulse = pulse => {
    const out = evaluateFar2127PolarEchoGrid({
      worldState: wPulse, scenario: scPulse, radarState: { rangeNm: 12, gain: 50, pulse },
    });
    const b = Math.round((9.5 / 12) * 200);
    return sumPatch(out.grid, 360, 200, 45, b, 0, 8);
  };
  const pS1 = measurePulse("S1");
  const pM2 = measurePulse("M2");
  const pL = measurePulse("L");
  assert.ok(pL.sum > pM2.sum && pM2.sum > pS1.sum, `expected L (${pL.sum}) > M2 (${pM2.sum}) > S1 (${pS1.sum})`);
  assert.ok(pL.peak >= pM2.peak && pM2.peak >= pS1.peak);
});

/* ========================================================================== *
 * Group 7: Landmasses, LOS Shadows, 2 Blind Sectors, Buoys, Racons & 2nd-Trace
 * ========================================================================== */

test("Group 7: Landmarks, LOS shadows, 2 blind sectors (wrap & 135° cap), buoys, Racons & 2nd-trace", () => {
  // Land shoreline peak & LOS shadow on Clutter Harbor
  const s2 = FAR2127_CLUTTER_HARBOR_SCENARIO;
  const w2 = initialMaritimeWorldState(s2);
  const res2 = evaluateFar2127PolarEchoGrid({
    worldState: w2,
    scenario: s2,
    radarState: { rangeNm: 6, gain: 55, seaStateOverride: 0, rainRateOverride: 0 },
  });
  assert.equal(res2.shadowedTargetIds.includes("tgt-574021001"), true);
  assert.equal(res2.visibleContacts.some(c => c.id === "tgt-574021001"), false);
  assert.equal(res2.visibleContacts.some(c => c.id === "tgt-574021002"), true);
  // Leading shoreline of island-hon-da-bac around bearing 070 deg should hit strong peak >= 200
  let shorePeak = 0;
  for (let b = 45; b <= 95; b++) {
    const v = res2.grid[70 * 200 + b];
    if (v > shorePeak) shorePeak = v;
  }
  assert.ok(shorePeak >= 200, `expected shoreline peak >= 200, got ${shorePeak}`);

  // Racon K active at simTick = 0 vs paused during off-duty phase simTick = 16
  const raconOn = evaluateFar2127PolarEchoGrid({
    worldState: w2, scenario: s2, simTick: 0,
    radarState: { rangeNm: 6, gain: 55, seaStateOverride: 0, rainRateOverride: 0 },
  });
  const raconOff = evaluateFar2127PolarEchoGrid({
    worldState: w2, scenario: s2, simTick: 16,
    radarState: { rangeNm: 6, gain: 55, seaStateOverride: 0, rainRateOverride: 0 },
  });
  // Racon K extends radially outward from 3.20 NM along bearing 045 deg (bins 110..165)
  let onRaconSum = 0;
  let offRaconSum = 0;
  for (let b = 112; b <= 160; b++) {
    onRaconSum += raconOn.grid[45 * 200 + b];
    offRaconSum += raconOff.grid[45 * 200 + b];
  }
  assert.ok(onRaconSum > offRaconSum + 1000, `Racon K active (${onRaconSum}) must exceed off-duty (${offRaconSum})`);

  // 2 Blind Sectors: wrap-around 350° -> 10° AND >135° cap clamped strictly to 135°
  const blindTargets = [0, 355, 5, 100, 180, 260].map((brg, idx) => {
    const pos = placeAt(10.0, 107.0, brg, 3.0);
    return { mmsi: String(500 + idx), name: `T${brg}`, lat: pos.lat, lon: pos.lon, sogKn: 0, cogDeg: 0, hdgDeg: 0, lengthM: 80, beamM: 15, rcsSqm: 1500 };
  });
  const scBlind = makeSimpleTargetScenario({ targets: blindTargets });
  const wBlind = initialMaritimeWorldState(scBlind);
  const blindSectors = [
    { startDeg: 350, endDeg: 10, relative: false },      // 20 deg wrap-around
    { startDeg: 90, endDeg: 300, relative: false },      // 210 deg requested -> clamped to 135 deg (90..225)!
  ];
  assert.equal(isBearingInFar2127BlindSector(0, blindSectors, 0), true);
  assert.equal(isBearingInFar2127BlindSector(355, blindSectors, 0), true);
  assert.equal(isBearingInFar2127BlindSector(180, blindSectors, 0), true);
  assert.equal(isBearingInFar2127BlindSector(260, blindSectors, 0), false); // beyond 90 + 135 = 225!

  const resBlind = evaluateFar2127PolarEchoGrid({
    worldState: wBlind,
    scenario: scBlind,
    radarState: { rangeNm: 6, gain: 55, blindSectors },
  });
  const rBin3 = Math.round((3 / 6) * 200);
  assert.equal(sumPatch(resBlind.grid, 360, 200, 0, rBin3, 0, 2).sum, 0);
  assert.equal(sumPatch(resBlind.grid, 360, 200, 355, rBin3, 0, 2).sum, 0);
  assert.equal(sumPatch(resBlind.grid, 360, 200, 100, rBin3, 0, 2).sum, 0);
  assert.equal(sumPatch(resBlind.grid, 360, 200, 180, rBin3, 0, 2).sum, 0);
  // Bearing 260 is outside clamped 90..225 sector, so it MUST still render!
  assert.ok(sumPatch(resBlind.grid, 360, 200, 260, rBin3, 1, 2).peak > 100);
  assert.deepEqual(resBlind.visibleContacts.map(c => c.name), ["T260"]);

  // 2nd-Trace folding & 2ND ECHO REJ on SAR scenario
  const s4 = FAR2127_SAR_SART_FAULTS_SCENARIO;
  const w4 = initialMaritimeWorldState(s4);
  const stOff = evaluateFar2127PolarEchoGrid({
    worldState: w4, scenario: s4,
    radarState: { rangeNm: 12, pulse: "S2", gain: 55, secondEchoRej: false, seaStateOverride: 0, rainRateOverride: 0, interferenceLevelOverride: 0 },
  });
  const stOn = evaluateFar2127PolarEchoGrid({
    worldState: w4, scenario: s4,
    radarState: { rangeNm: 12, pulse: "S2", gain: 55, secondEchoRej: true, seaStateOverride: 0, rainRateOverride: 0, interferenceLevelOverride: 0 },
  });
  const apparentBin = Math.round((4.52 / 12) * 200);
  const stPatchOff = sumPatch(stOff.grid, 360, 200, 145, apparentBin, 2, 3);
  const stPatchOn = sumPatch(stOn.grid, 360, 200, 145, apparentBin, 2, 3);
  assert.equal(stOff.stats.secondTraceCount, 1);
  assert.equal(stOn.stats.secondTraceCount, 0);
  assert.ok(stPatchOff.peak > 40, `expected 2nd-trace folded echo at 145°/4.52NM, got ${stPatchOff.peak}`);
  assert.equal(stPatchOn.peak, 0, "2ND ECHO REJ must completely suppress 2nd-trace echo");
  // Verify aft-mast blind sector on SAR scenario (ownHdg=30, rel 172..188 -> true 202..218) is zeroed
  let aftSum = 0;
  for (let az = 203; az <= 217; az++) {
    for (let b = 0; b < 200; b++) aftSum += stOff.grid[az * 200 + b];
  }
  assert.equal(aftSum, 0);

  // Regression (fix 22): 2nd-trace visibleContacts must be empty at gain === 0
  const stGain0 = evaluateFar2127PolarEchoGrid({
    worldState: w4, scenario: s4,
    radarState: { rangeNm: 12, pulse: "S2", gain: 0, secondEchoRej: false, seaStateOverride: 0, rainRateOverride: 0, interferenceLevelOverride: 0 },
  });
  assert.equal(sumAllGrid(stGain0.grid).sum, 0);
  assert.equal(stGain0.visibleContacts.length, 0);

  // Scenario 4 2nd-trace on M1 (st-mountain-305: 60.5 NM -> 6.54 NM) and M2 (st-ridge-250: 87.8 NM -> 6.86 NM)
  const stM1 = evaluateFar2127PolarEchoGrid({
    worldState: w4, scenario: s4,
    radarState: { rangeNm: 12, pulse: "M1", gain: 55, secondEchoRej: false, seaStateOverride: 0, rainRateOverride: 0, interferenceLevelOverride: 0 },
  });
  const stM1Rej = evaluateFar2127PolarEchoGrid({
    worldState: w4, scenario: s4,
    radarState: { rangeNm: 12, pulse: "M1", gain: 55, secondEchoRej: true, seaStateOverride: 0, rainRateOverride: 0, interferenceLevelOverride: 0 },
  });
  assert.equal(stM1.stats.secondTraceCount, 1);
  assert.ok(sumPatch(stM1.grid, 360, 200, 305, Math.round((6.54 / 12) * 200), 3, 4).peak > 40);
  assert.equal(sumPatch(stM1Rej.grid, 360, 200, 305, Math.round((6.54 / 12) * 200), 3, 4).peak, 0);

  const stM2 = evaluateFar2127PolarEchoGrid({
    worldState: w4, scenario: s4,
    radarState: { rangeNm: 12, pulse: "M2", gain: 55, secondEchoRej: false, seaStateOverride: 0, rainRateOverride: 0, interferenceLevelOverride: 0 },
  });
  const stM2Rej = evaluateFar2127PolarEchoGrid({
    worldState: w4, scenario: s4,
    radarState: { rangeNm: 12, pulse: "M2", gain: 55, secondEchoRej: true, seaStateOverride: 0, rainRateOverride: 0, interferenceLevelOverride: 0 },
  });
  assert.equal(stM2.stats.secondTraceCount, 1);
  assert.ok(sumPatch(stM2.grid, 360, 200, 250, Math.round((6.86 / 12) * 200), 3, 4).peak > 40);
  assert.equal(sumPatch(stM2Rej.grid, 360, 200, 250, Math.round((6.86 / 12) * 200), 3, 4).peak, 0);

  // Regression (fix 14): Independent Blind Sector 1 & 2 slot gating (array and blindSector1/blindSector2 properties)
  const scToggle = makeSimpleTargetScenario({
    targets: [
      { mmsi: "601", name: "NORTH", ...placeAt(10.0, 107.0, 0, 3.0), sogKn: 0, cogDeg: 0, hdgDeg: 0, lengthM: 80, beamM: 15, rcsSqm: 1500 },
      { mmsi: "602", name: "SOUTH", ...placeAt(10.0, 107.0, 180, 3.0), sogKn: 0, cogDeg: 0, hdgDeg: 0, lengthM: 80, beamM: 15, rcsSqm: 1500 },
    ],
  });
  const wToggle = initialMaritimeWorldState(scToggle);
  const secNorth = { startDeg: 350, endDeg: 10, relative: false };
  const secSouth = { startDeg: 170, endDeg: 190, relative: false };
  const resOnlySec2 = evaluateFar2127PolarEchoGrid({
    worldState: wToggle, scenario: scToggle,
    radarState: { rangeNm: 6, gain: 55, blindSectors: [secNorth, secSouth], blindSector1On: false, blindSector2On: true },
  });
  assert.deepEqual(resOnlySec2.visibleContacts.map(c => c.name), ["NORTH"]);
  const resOnlySec1 = evaluateFar2127PolarEchoGrid({
    worldState: wToggle, scenario: scToggle,
    radarState: { rangeNm: 6, gain: 55, blindSectors: [secNorth, secSouth], blindSector1On: true, blindSector2On: false },
  });
  assert.deepEqual(resOnlySec1.visibleContacts.map(c => c.name), ["SOUTH"]);
  const resPropSec2On = evaluateFar2127PolarEchoGrid({
    worldState: wToggle, scenario: scToggle,
    radarState: { rangeNm: 6, gain: 55, blindSector1: null, blindSector2: secSouth, blindSector1On: false, blindSector2On: true },
  });
  assert.deepEqual(resPropSec2On.visibleContacts.map(c => c.name), ["NORTH"]);
  const resPropSec2Off = evaluateFar2127PolarEchoGrid({
    worldState: wToggle, scenario: scToggle,
    radarState: { rangeNm: 6, gain: 55, blindSector1: null, blindSector2: secSouth, blindSector1On: true, blindSector2On: false },
  });
  assert.deepEqual(resPropSec2Off.visibleContacts.map(c => c.name), ["NORTH", "SOUTH"]);

  // Regression (fix 21): Partial blind sector (0 < attenuation < 0.95) attenuates uniform rain across far bins (FTC off & on)
  for (const acRain of [0, 60]) {
    const partialRes = evaluateFar2127PolarEchoGrid({
      radarState: {
        rangeNm: 6, gain: 60, acRain, rainRateOverride: 5,
        blindSectors: [{ startDeg: 80, endDeg: 100, relative: false, attenuation: 0.7 }],
      },
    });
    let farBlindSum = 0;
    let farClearSum = 0;
    for (let b = 100; b < 190; b++) {
      farBlindSum += partialRes.grid[90 * 200 + b];
      farClearSum += partialRes.grid[270 * 200 + b];
    }
    assert.ok(farClearSum > 1000 && farBlindSum < farClearSum * 0.45, `acRain=${acRain}: blind ${farBlindSum} vs clear ${farClearSum}`);
  }

  // Regression (fix 16): rayPolygonHits half-open crossing avoids vertex double-hit fake open-water land & hollow diamonds
  const cos10 = Math.cos((10 * Math.PI) / 180);
  const toLL = (xNm, yNm) => [10.0 + yNm / 60, 107.0 + xNm / (60 * cos10)];
  const ownEmpty = { simTick: 0, ownship: { lat: 10.0, lon: 107.0, hdgDeg: 0 }, targets: [] };

  const triLand = deepFreeze([{ id: "tri-apex", polygon: [toLL(2.5, 0), toLL(4.0, -1.0), toLL(4.0, 1.0)], reflectivity: 0.95 }]);
  const triRes = evaluateFar2127PolarEchoGrid({ worldState: ownEmpty, landmasses: triLand, radarState: { rangeNm: 6, gain: 55 } });
  let triWaterSum = 0;
  for (let b = 0; b <= 74; b++) triWaterSum += triRes.grid[90 * 200 + b];
  assert.equal(triWaterSum, 0, `triangle apex produced open-water spike ${triWaterSum}`);
  assert.ok(triRes.grid[90 * 200 + 100] > 50, "triangle interior must be solid land");

  const diaLand = deepFreeze([{ id: "sym-diamond", polygon: [toLL(2.0, 0), toLL(3.0, -1.0), toLL(4.0, 0), toLL(3.0, 1.0)], reflectivity: 0.95 }]);
  const diaRes = evaluateFar2127PolarEchoGrid({ worldState: ownEmpty, landmasses: diaLand, radarState: { rangeNm: 6, gain: 55 } });
  let diaWaterSum = 0;
  for (let b = 0; b <= 55; b++) diaWaterSum += diaRes.grid[90 * 200 + b];
  assert.equal(diaWaterSum, 0);
  assert.ok(diaRes.grid[90 * 200 + 100] > 50, `symmetric diamond interior hollowed out (${diaRes.grid[90 * 200 + 100]})`);

  const grazeLand = deepFreeze([{ id: "graze", polygon: [toLL(3.0, 0), toLL(4.0, 1.0), toLL(2.0, 1.0)], reflectivity: 0.95 }]);
  const grazeRes = evaluateFar2127PolarEchoGrid({ worldState: ownEmpty, landmasses: grazeLand, radarState: { rangeNm: 6, gain: 55 } });
  let grazeSum = 0;
  for (let b = 0; b < 200; b++) grazeSum += grazeRes.grid[90 * 200 + b];
  assert.equal(grazeSum, 0);
  assert.equal(isPointOccludedByFar2127Land({ lat: 10.0, lon: 107.0 }, 90, 5.0, grazeLand), false);

  // Regression (iter3 fix 13): hitsTmp grows dynamically beyond 64 ray intersections (70-tooth concave comb)
  const combPts = [toLL(1.0, -1.0)];
  const combTeeth = 70;
  for (let i = 0; i < combTeeth; i++) {
    const x0 = 1.0 + i * 0.06;
    const x1 = x0 + 0.03;
    combPts.push(toLL(x0, 0.5), toLL(x1, 0.5), toLL(x1, -0.5));
  }
  combPts.push(toLL(1.0 + combTeeth * 0.06, -1.0));
  const combLand = deepFreeze([{ id: "comb-70", polygon: combPts, reflectivity: 0.95 }]);
  const combRes = evaluateFar2127PolarEchoGrid({ worldState: ownEmpty, landmasses: combLand, radarState: { rangeNm: 6, gain: 55 } });
  const bTooth70 = Math.floor((5.15 / 6) * 200);
  assert.ok(sumPatch(combRes.grid, 360, 200, 90, bTooth70, 0, 1).peak > 100, "70th comb tooth must not be truncated");
});

/* ========================================================================== *
 * Group 8: Clutter & Full DSP Chain (GAIN, A/C SEA, A/C RAIN, TUNE, IR, ES, EAV, NOISE, WIPER, PICTURE)
 * ========================================================================== */

test("Group 8A: GAIN, Sea Clutter + A/C SEA masking weak target, Rain + A/C RAIN FTC contrast & TUNE", () => {
  const s2 = FAR2127_CLUTTER_HARBOR_SCENARIO;
  const w2 = initialMaritimeWorldState(s2);

  // GAIN monotonic rise (10 < 55 < 90)
  const g10 = sumAllGrid(evaluateFar2127PolarEchoGrid({ worldState: w2, scenario: s2, radarState: { rangeNm: 6, gain: 10 } }).grid).sum;
  const g55 = sumAllGrid(evaluateFar2127PolarEchoGrid({ worldState: w2, scenario: s2, radarState: { rangeNm: 6, gain: 55 } }).grid).sum;
  const g90 = sumAllGrid(evaluateFar2127PolarEchoGrid({ worldState: w2, scenario: s2, radarState: { rangeNm: 6, gain: 90 } }).grid).sum;
  assert.ok(g10 < g55 && g55 < g90, `GAIN must be monotonic: ${g10} < ${g55} < ${g90}`);

  // Sea clutter upwind > downwind & A/C SEA reduction + weak near target masking
  const seaDry = evaluateFar2127PolarEchoGrid({
    worldState: { simTick: 0, ownship: w2.ownship, targets: [] },
    radarState: { rangeNm: 6, gain: 55, seaStateOverride: 5 },
    weather: { seaState: 5, windDirDeg: 60, rainRate: 0, rainSqualls: [] },
  });
  let upwindSum = 0;
  let downwindSum = 0;
  for (let b = 2; b < 60; b++) {
    upwindSum += seaDry.grid[60 * 200 + b];
    downwindSum += seaDry.grid[240 * 200 + b];
  }
  assert.ok(upwindSum > downwindSum, `upwind (${upwindSum}) > downwind (${downwindSum})`);

  // Weak near-range boat (SAMPAN WEAK 01, 035° / 1.35 NM, RCS 12) masked at acSea=90 while distant large ship survives
  const scMask = makeSimpleTargetScenario({
    targets: [
      { mmsi: "1", name: "WEAK NEAR", ...placeAt(10, 107, 35, 1.35), sogKn: 0, cogDeg: 0, hdgDeg: 0, lengthM: 11, beamM: 3.2, rcsSqm: 12 },
      { mmsi: "2", name: "BIG FAR", ...placeAt(10, 107, 180, 4.5), sogKn: 0, cogDeg: 0, hdgDeg: 0, lengthM: 180, beamM: 28, rcsSqm: 2200 },
    ],
    weather: { seaState: 4, windDirDeg: 35, rainRate: 0, rainSqualls: [] },
  });
  const wMask = initialMaritimeWorldState(scMask);
  const stc0 = evaluateFar2127PolarEchoGrid({ worldState: wMask, scenario: scMask, radarState: { rangeNm: 6, gain: 55, acSea: 0 } });
  const stc90 = evaluateFar2127PolarEchoGrid({ worldState: wMask, scenario: scMask, radarState: { rangeNm: 6, gain: 55, acSea: 90 } });
  const stcAuto = evaluateFar2127PolarEchoGrid({ worldState: wMask, scenario: scMask, radarState: { rangeNm: 6, gain: 55, acSea: 0, acSeaAuto: true } });

  const weakBin = Math.round((1.35 / 6) * 200);
  const farBin = Math.round((4.5 / 6) * 200);
  const weak0 = sumPatch(stc0.grid, 360, 200, 35, weakBin, 1, 1).peak;
  const weak90 = sumPatch(stc90.grid, 360, 200, 35, weakBin, 1, 1).peak;
  const far90 = sumPatch(stc90.grid, 360, 200, 180, farBin, 1, 1).peak;
  assert.ok(weak0 > 120 && weak90 < weak0 * 0.25, `excessive STC must mask weak boat (${weak0} -> ${weak90})`);
  assert.ok(far90 > 100, `distant big vessel must survive STC (${far90})`);
  assert.ok(sumAllGrid(stcAuto.grid).sum < sumAllGrid(stc0.grid).sum, "acSeaAuto must reduce sea clutter");

  // A/C RAIN (FTC) dissolves broad rain squall while preserving ship leading-edge contrast
  const ftc0 = evaluateFar2127PolarEchoGrid({
    worldState: w2, scenario: s2,
    radarState: { rangeNm: 6, gain: 55, acSea: 20, acRain: 0 },
  });
  const ftc80 = evaluateFar2127PolarEchoGrid({
    worldState: w2, scenario: s2,
    radarState: { rangeNm: 6, gain: 55, acSea: 20, acRain: 80 },
  });
  const ftcAuto = evaluateFar2127PolarEchoGrid({
    worldState: w2, scenario: s2,
    radarState: { rangeNm: 6, gain: 55, acSea: 20, acRain: 0, acRainAuto: true },
  });
  // HARBOR FEEDER 02 at 018° / 3.30 NM inside squall-hb-1; sample rain body at 010° / 3.30 NM
  const feederBin = Math.round((3.3 / 6) * 200);
  const rainBody0 = sumPatch(ftc0.grid, 360, 200, 10, feederBin, 2, 10).sum;
  const rainBody80 = sumPatch(ftc80.grid, 360, 200, 10, feederBin, 2, 10).sum;
  const feederPeak80 = sumPatch(ftc80.grid, 360, 200, 18, feederBin, 1, 3).peak;
  assert.ok(rainBody80 < rainBody0 * 0.5, `FTC must dissolve rain body (${rainBody0} -> ${rainBody80})`);
  assert.ok(feederPeak80 > 70, `ship leading edge inside squall must survive FTC (${feederPeak80})`);
  assert.ok(sumPatch(ftcAuto.grid, 360, 200, 10, feederBin, 2, 10).sum < rainBody0);

  // TUNE auto & manual Gaussian peak
  const scTune = makeSimpleTargetScenario({
    targets: [{ mmsi: "1", name: "T", ...placeAt(10, 107, 90, 4.0), sogKn: 0, cogDeg: 0, hdgDeg: 0, lengthM: 120, beamM: 20, rcsSqm: 1500 }],
  });
  const wTune = initialMaritimeWorldState(scTune);
  const tAuto = evaluateFar2127PolarEchoGrid({ worldState: wTune, scenario: scTune, radarState: { rangeNm: 6, tuneAuto: true } });
  const tPeak = evaluateFar2127PolarEchoGrid({ worldState: wTune, scenario: scTune, radarState: { rangeNm: 6, tuneAuto: false, tune: 50 } });
  const tDetune = evaluateFar2127PolarEchoGrid({ worldState: wTune, scenario: scTune, radarState: { rangeNm: 6, tuneAuto: false, tune: 10 } });
  assert.ok(tAuto.tunePeakRatio >= 0.95);
  assert.equal(tPeak.tunePeakRatio, 1);
  assert.ok(tDetune.tunePeakRatio < 0.25);
  const b4 = Math.round((4 / 6) * 200);
  assert.ok(sumPatch(tPeak.grid, 360, 200, 90, b4).peak > sumPatch(tDetune.grid, 360, 200, 90, b4).peak);
});

test("Group 8B: IR 1-3, ES 1-3, EAV 1-3 (temporal & stateless), NOISE REJ, WIPER 1-2 & PICTURE presets", () => {
  // IR 0 > 1 > 2 > 3 === 0 spiral interference suppression
  const irSums = [0, 1, 2, 3].map(ir => {
    const out = evaluateFar2127PolarEchoGrid({
      radarState: { rangeNm: 6, gain: 40, interferenceLevelOverride: 3, ir },
    });
    return sumAllGrid(out.grid).sum;
  });
  assert.ok(irSums[0] > irSums[1] && irSums[1] > irSums[2] && irSums[2] > irSums[3]);
  assert.equal(irSums[3], 0);

  // ES 0 < 1 < 2 < 3 footprint expansion
  const scTarget = makeSimpleTargetScenario({
    targets: [{ mmsi: "1", name: "T", ...placeAt(10, 107, 90, 4.0), sogKn: 0, cogDeg: 0, hdgDeg: 0, lengthM: 40, beamM: 10, rcsSqm: 500 }],
  });
  const wTarget = initialMaritimeWorldState(scTarget);
  const esSums = [0, 1, 2, 3].map(es => {
    const out = evaluateFar2127PolarEchoGrid({
      worldState: wTarget, scenario: scTarget, radarState: { rangeNm: 6, gain: 45, es },
    });
    return sumPatch(out.grid, 360, 200, 90, Math.round((4 / 6) * 200), 6, 8).sum;
  });
  assert.ok(esSums[0] < esSums[1] && esSums[1] < esSums[2] && esSums[2] < esSums[3]);

  // EAV 1-3 (temporal with prevGrid/eavHistory AND stateless) + NOISE REJ + WIPER 1-2
  const cleanZeroGrid = new Uint8Array(360 * 200);
  const noisyNoEav = evaluateFar2127PolarEchoGrid({
    worldState: wTarget, scenario: scTarget,
    radarState: { rangeNm: 6, gain: 82, interferenceLevelOverride: 2, ir: 0, eav: 0 },
  });
  const noisyEav2Temp = evaluateFar2127PolarEchoGrid({
    worldState: wTarget, scenario: scTarget,
    prevGrid: cleanZeroGrid,
    radarState: { rangeNm: 6, gain: 82, interferenceLevelOverride: 2, ir: 0, eav: 2 },
  });
  const noisyEav3Stateless = evaluateFar2127PolarEchoGrid({
    worldState: wTarget, scenario: scTarget,
    radarState: { rangeNm: 6, gain: 82, interferenceLevelOverride: 2, ir: 0, eav: 3 },
  });
  const noisyNr = evaluateFar2127PolarEchoGrid({
    worldState: wTarget, scenario: scTarget,
    radarState: { rangeNm: 6, gain: 82, noiseRej: true },
  });
  const noisyBaseThermal = evaluateFar2127PolarEchoGrid({
    worldState: wTarget, scenario: scTarget,
    radarState: { rangeNm: 6, gain: 82, noiseRej: false },
  });
  const wiper1 = evaluateFar2127PolarEchoGrid({
    worldState: wTarget, scenario: scTarget,
    prevGrid: cleanZeroGrid,
    radarState: { rangeNm: 6, gain: 82, wiper: 1 },
  });
  const wiper2 = evaluateFar2127PolarEchoGrid({
    worldState: wTarget, scenario: scTarget,
    prevGrid: cleanZeroGrid,
    radarState: { rangeNm: 6, gain: 82, wiper: 2 },
  });

  assert.ok(sumAllGrid(noisyEav2Temp.grid).sum < sumAllGrid(noisyNoEav.grid).sum);
  assert.ok(sumAllGrid(noisyEav3Stateless.grid).sum < sumAllGrid(noisyNoEav.grid).sum);
  assert.ok(sumAllGrid(noisyNr.grid).sum < sumAllGrid(noisyBaseThermal.grid).sum);
  assert.ok(sumAllGrid(wiper2.grid).sum < sumAllGrid(wiper1.grid).sum);
  assert.ok(sumAllGrid(wiper1.grid).sum < sumAllGrid(noisyBaseThermal.grid).sum);

  // Target still clearly preserved under NOISE REJ & stateless EAV
  const b4 = Math.round((4 / 6) * 200);
  assert.ok(sumPatch(noisyNr.grid, 360, 200, 90, b4).peak > 150);
  assert.ok(sumPatch(noisyEav3Stateless.grid, 360, 200, 90, b4).peak > 150);

  // 3-frame eavHistory multi-scan (applyTemporalEavWiperMulti) & stateless WIPER 1-2
  const histFrames = [1, 2, 3].map(tick =>
    evaluateFar2127PolarEchoGrid({
      worldState: wTarget, scenario: scTarget, simTick: tick,
      radarState: { rangeNm: 6, gain: 82, interferenceLevelOverride: 2, ir: 0 },
    }).grid
  );
  const histCopies = histFrames.map(g => new Uint8Array(g));
  const multiEav = evaluateFar2127PolarEchoGrid({
    worldState: wTarget, scenario: scTarget, simTick: 4,
    eavHistory: histFrames,
    radarState: { rangeNm: 6, gain: 82, interferenceLevelOverride: 2, ir: 0, eav: 3, wiper: 2 },
  });
  assert.ok(sumAllGrid(multiEav.grid).sum < sumAllGrid(noisyNoEav.grid).sum);
  assert.ok(sumPatch(multiEav.grid, 360, 200, 90, b4).peak > 120, "3-frame eavHistory must preserve persistent ship");
  for (let k = 0; k < histFrames.length; k++) {
    assert.deepEqual(histFrames[k], histCopies[k], "eavHistory input grids must not be mutated");
  }

  const statelessWiper1 = evaluateFar2127PolarEchoGrid({
    worldState: wTarget, scenario: scTarget,
    radarState: { rangeNm: 6, gain: 82, wiper: 1 },
  });
  const statelessWiper2 = evaluateFar2127PolarEchoGrid({
    worldState: wTarget, scenario: scTarget,
    radarState: { rangeNm: 6, gain: 82, wiper: 2 },
  });
  assert.ok(sumAllGrid(statelessWiper2.grid).sum < sumAllGrid(statelessWiper1.grid).sum);
  assert.ok(sumAllGrid(statelessWiper1.grid).sum < sumAllGrid(noisyBaseThermal.grid).sum);
  assert.ok(sumPatch(statelessWiper2.grid, 360, 200, 90, b4).peak > 150);

  // PICTURE presets deterministically modulate output
  const picFar = evaluateFar2127PolarEchoGrid({
    worldState: wTarget, scenario: scTarget, radarState: { rangeNm: 6, gain: 50, picturePreset: "FAR" },
  });
  const picHarbor = evaluateFar2127PolarEchoGrid({
    worldState: wTarget, scenario: scTarget, radarState: { rangeNm: 6, gain: 50, picturePreset: "HARBOR" },
  });
  assert.ok(sumPatch(picFar.grid, 360, 200, 90, b4, 6, 8).sum > sumPatch(picHarbor.grid, 360, 200, 90, b4, 6, 8).sum);

  // Regression (iter3 fix 11): stats.peakLevel matches exact max(grid) after Stage 6B (temporal, multi, blanked & stateless)
  const full255Grid = new Uint8Array(360 * 200).fill(255);
  const peakChecks = [
    evaluateFar2127PolarEchoGrid({
      weather: { seaState: 3, rainRate: 2, rainSqualls: [] },
      prevGrid: cleanZeroGrid,
      radarState: { rangeNm: 6, gain: 70, eav: 3, wiper: 2 },
    }),
    evaluateFar2127PolarEchoGrid({
      weather: { seaState: 3, rainRate: 2, rainSqualls: [] },
      eavHistory: [cleanZeroGrid, cleanZeroGrid, cleanZeroGrid],
      prevGrid: cleanZeroGrid,
      radarState: { rangeNm: 6, gain: 70, eav: 3, wiper: 2 },
    }),
    evaluateFar2127PolarEchoGrid({
      weather: { seaState: 3, rainRate: 2, rainSqualls: [] },
      eavHistory: [full255Grid, full255Grid, full255Grid],
      radarState: { rangeNm: 6, gain: 70, eav: 2, wiper: 1, blindSectors: [{ startDeg: 0, endDeg: 120, relative: false, attenuation: 1.0 }] },
    }),
    evaluateFar2127PolarEchoGrid({
      weather: { seaState: 3, rainRate: 2, rainSqualls: [] },
      radarState: { rangeNm: 6, gain: 68, eav: 3, wiper: 2 },
    }),
    evaluateFar2127PolarEchoGrid({
      weather: { seaState: 3, rainRate: 2, rainSqualls: [] },
      radarState: { rangeNm: 6, gain: 68, eav: 0, wiper: 2 },
    }),
  ];
  for (const r of peakChecks) {
    assert.equal(r.stats.peakLevel, sumAllGrid(r.grid).peak, "stats.peakLevel must match actual max(grid) after EAV/WIPER");
  }

  // Regression (iter4 fix 1): Stage 5 exact stats.peakLevel === max(grid) when eav=0, wiper=0
  for (const sc of [FAR2127_CLUTTER_HARBOR_SCENARIO, FAR2127_COASTAL_FAIRWAY_SCENARIO]) {
    for (const rangeNm of [0.25, 0.5, 1.5]) {
      const rBlank = evaluateFar2127PolarEchoGrid({
        scenario: sc,
        radarState: { rangeNm, pulse: rangeNm === 1.5 ? "S2" : "S1", gain: 60, acSea: 100, acRain: 0, eav: 0, wiper: 0 },
        simTick: 1,
      });
      const maxBlank = sumAllGrid(rBlank.grid).peak;
      assert.equal(maxBlank, 0, `${sc.id} @ ${rangeNm}NM expected blank grid`);
      assert.equal(rBlank.stats.peakLevel, maxBlank, `${sc.id} @ ${rangeNm}NM peakLevel leaked bgMaxLvl`);
      const rDef = evaluateFar2127PolarEchoGrid({
        scenario: sc,
        radarState: { rangeNm, gain: 60, acSea: 100, acRain: 0, eav: 0, wiper: 0 },
        simTick: 1,
      });
      assert.equal(rDef.stats.peakLevel, sumAllGrid(rDef.grid).peak, `${sc.id} @ ${rangeNm}NM default pulse peakLevel must equal max(grid)`);
    }
  }
  for (const acRain of [0, 80]) {
    const r = evaluateFar2127PolarEchoGrid({
      weather: { seaState: 4, rainRate: 5, rainSqualls: [] },
      radarState: { rangeNm: 0.25, gain: 60, acSea: 100, acRain, eav: 0, wiper: 0 },
      simTick: 1,
    });
    const maxG = sumAllGrid(r.grid).peak;
    assert.equal(maxG, 0, `synthetic rain acRain=${acRain} expected blank grid`);
    assert.equal(r.stats.peakLevel, 0, `synthetic rain acRain=${acRain} peakLevel must be 0`);
  }
  const smallPeakCases = [
    { bearingBins: 16, rangeBins: 16, radarState: { rangeNm: 6, gain: 85, eav: 0, wiper: 0 } },
    {
      bearingBins: 36, rangeBins: 32,
      weather: { rainRate: 4, rainSqualls: [] },
      radarState: { rangeNm: 0.125, gain: 88, acSea: 85, pmActive: true, eav: 0, wiper: 0 },
    },
    {
      bearingBins: 16, rangeBins: 32,
      weather: { rainRate: 4, rainSqualls: [] },
      radarState: { rangeNm: 1.5, gain: 72, acSea: 85, acRain: 30, eav: 0, wiper: 0 },
    },
    {
      bearingBins: 16, rangeBins: 32,
      weather: { rainRate: 4, rainSqualls: [] },
      radarState: { rangeNm: 0.125, gain: 60, acSea: 85, acRain: 30, eav: 0, wiper: 0 },
    },
    {
      bearingBins: 36, rangeBins: 32,
      worldState: wTarget, scenario: scTarget,
      radarState: { rangeNm: 6, gain: 75, acSea: 20, acRain: 0, eav: 0, wiper: 0, fixtures: { azimuthFault: true } },
    },
    {
      bearingBins: 36, rangeBins: 32,
      worldState: wTarget, scenario: scTarget,
      radarState: { rangeNm: 6, gain: 75, acSea: 20, acRain: 40, eav: 0, wiper: 0, fixtures: { headlineFault: true } },
    },
  ];
  for (const cfg of smallPeakCases) {
    const r = evaluateFar2127PolarEchoGrid({ simTick: 1, ...cfg });
    assert.equal(r.stats.peakLevel, sumAllGrid(r.grid).peak, "Stage 5 small/masked grid peakLevel must equal max(grid)");
  }

  // Regression (iter4 fix 2): Stage 6A co-channel interference positive modulo wrapping for negative simTick
  const irPos = evaluateFar2127PolarEchoGrid({
    ownship: { lat: 10.5, lon: 106.75, hdgDeg: 0 },
    weather: { interferenceLevel: 3 },
    radarState: { rangeNm: 6, gain: 55, ir: 0 },
    seed: 42,
    simTick: 9,
  });
  const irPosStats = sumAllGrid(irPos.grid);
  assert.ok(irPosStats.lit >= 300, `expected >= 300 positive-tick interference pixels, got ${irPosStats.lit}`);
  assert.equal(irPos.stats.peakLevel, irPosStats.peak);
  for (const negTick of [-9, -107, -Number.MAX_SAFE_INTEGER]) {
    const irNeg = evaluateFar2127PolarEchoGrid({
      ownship: { lat: 10.5, lon: 106.75, hdgDeg: 0 },
      weather: { interferenceLevel: 3 },
      radarState: { rangeNm: 6, gain: 55, ir: 0 },
      seed: 42,
      simTick: negTick,
    });
    const irNegStats = sumAllGrid(irNeg.grid);
    assert.ok(irNegStats.lit >= 300, `simTick=${negTick} dropped interference arms: lit=${irNegStats.lit} vs pos=${irPosStats.lit}`);
    assert.ok(Math.abs(irNegStats.lit - irPosStats.lit) <= 15, `simTick=${negTick} spike count diverged (${irNegStats.lit} vs ${irPosStats.lit})`);
    assert.equal(irNeg.stats.peakLevel, irNegStats.peak, `simTick=${negTick} peakLevel must equal max(grid)`);
  }
});

/* ========================================================================== *
 * Group 9: SART 12-Dot Beacon, PM-31 (-10 dB Degradation) & Hardware Faults
 * ========================================================================== */

test("Group 9: SART 12-dot beacon, PM-31 nominal vs -10 dB degraded & hardware faults", () => {
  const s4 = FAR2127_SAR_SART_FAULTS_SCENARIO;
  const w4 = initialMaritimeWorldState(s4);

  // SART ON vs OFF under heavy DSP (IR=3, EAV=3, acSea=80)
  const sartOn = evaluateFar2127PolarEchoGrid({
    worldState: w4, scenario: s4,
    radarState: { rangeNm: 12, gain: 55, ir: 3, eav: 3, acSea: 80, sart: true },
  });
  const sartOff = evaluateFar2127PolarEchoGrid({
    worldState: w4, scenario: s4,
    radarState: { rangeNm: 12, gain: 55, ir: 3, eav: 3, acSea: 80, sart: false },
  });
  assert.equal(sartOn.sartActive, true);
  assert.equal(sartOn.stats.sartDotsRendered, 12);
  assert.ok(sartOn.stats.sartEnergy > sartOff.stats.sartEnergy * 3, `SART ON (${sartOn.stats.sartEnergy}) >> SART OFF (${sartOff.stats.sartEnergy})`);

  // Verify 12 distinct radial dots along bearing 062 deg at 4.20 + k * 0.64 NM
  for (let k = 0; k < 12; k++) {
    const rk = 4.2 + k * 0.64;
    const bDot = Math.round((rk / 12) * 200);
    assert.ok(sartOn.grid[62 * 200 + bDot] >= 200, `SART dot ${k} at bin ${bDot} too weak`);
  }

  // Fixture sartBeaconActive synthesizes 12 dots even on dry scenario
  const sartSynth = evaluateFar2127PolarEchoGrid({
    radarState: { rangeNm: 12, gain: 55, sart: true, fixtures: { sartBeaconActive: true } },
  });
  assert.equal(sartSynth.sartActive, true);
  assert.equal(sartSynth.stats.sartDotsRendered, 12);

  // PM-31 nominal vs -10 dB degraded
  const pmNom = evaluateFar2127PolarEchoGrid({
    radarState: { rangeNm: 6, gain: 55, pmActive: true },
  });
  const pmDeg = evaluateFar2127PolarEchoGrid({
    radarState: { rangeNm: 6, gain: 55, pmActive: true, fixtures: { pmDegraded: true } },
  });
  assert.ok(pmNom.pmArcLevel >= 0.85 && pmNom.pmArcLevel <= 1.0);
  assert.ok(pmDeg.pmArcLevel >= 0.28 && pmDeg.pmArcLevel <= 0.35);
  assert.ok(Math.abs(pmDeg.pmArcLevel / pmNom.pmArcLevel - 0.316227766) < 0.002);
  assert.ok(sumAllGrid(pmNom.grid).sum > sumAllGrid(pmDeg.grid).sum * 2);

  // Hardware faults: triggerFault, videoFault, azimuthFault, headlineFault
  const scFault = makeSimpleTargetScenario({
    targets: [{ mmsi: "1", name: "T", ...placeAt(10, 107, 90, 3.0), sogKn: 0, cogDeg: 0, hdgDeg: 0, lengthM: 120, beamM: 20, rcsSqm: 2000 }],
  });
  const wFault = initialMaritimeWorldState(scFault);
  const fTrig = evaluateFar2127PolarEchoGrid({ worldState: wFault, scenario: scFault, radarState: { rangeNm: 6, fixtures: { triggerFault: true } } });
  const fVid = evaluateFar2127PolarEchoGrid({ worldState: wFault, scenario: scFault, radarState: { rangeNm: 6, fixtures: { videoFault: true } } });
  const fAz = evaluateFar2127PolarEchoGrid({ worldState: wFault, scenario: scFault, radarState: { rangeNm: 6, fixtures: { azimuthFault: true } } });
  const fHl = evaluateFar2127PolarEchoGrid({ worldState: wFault, scenario: scFault, radarState: { rangeNm: 6, fixtures: { headlineFault: true } } });

  assert.equal(sumAllGrid(fTrig.grid).sum, 0);
  assert.equal(fTrig.tunePeakRatio, 0);
  assert.equal(sumAllGrid(fVid.grid).sum, 0);
  assert.ok(fVid.tunePeakRatio > 0.9);
  assert.equal(fAz.stats.azimuthFault, true);
  assert.equal(fAz.visibleContacts.length, 0);
  const b3 = Math.round((3 / 6) * 200);
  assert.ok(fAz.grid[0 * 200 + b3] > 100, "azimuthFault must collapse echo onto az 0 spoke");
  assert.equal(fAz.grid[90 * 200 + b3], 0);
  assert.equal(fHl.stats.headlineFault, true);
  assert.ok(fHl.stats.headlineShiftDeg > 0);
  const shiftedAz = Math.round(90 + fHl.stats.headlineShiftDeg) % 360;
  assert.ok(sumPatch(fHl.grid, 360, 200, shiftedAz, b3, 1, 2).peak > 100);
  assert.equal(fHl.grid[90 * 200 + b3], 0);

  // Regression (fix 20): headlineFault never collapses to 0 deg shift on custom bearingBins across ticks
  for (const [bins, ticks] of [[16, [18, 82, 103, 124, 188, 251]], [180, [0, 188, 359]]]) {
    for (const tick of ticks) {
      const hlEdge = evaluateFar2127PolarEchoGrid({
        bearingBins: bins, rangeBins: 16, simTick: tick,
        radarState: { rangeNm: 6, fixtures: { headlineFault: true } },
      });
      assert.ok(hlEdge.stats.headlineShiftDeg > 0, `headlineShiftDeg collapsed to 0 at bins=${bins} tick=${tick}`);
    }
  }
});

/* ========================================================================== *
 * Group 10: Trails (stepFar2127Trails — All 12 Durations, REL/TRUE, NARROW, OS TRAIL)
 * ========================================================================== */

test("Group 10: stepFar2127Trails purity, all 12 durations, REL vs TRUE, NARROW 1-2, OS TRAIL 1-2 & resets", () => {
  assert.equal(FAR2127_TRAIL_TIMES.length, 12);
  const seedGrid = new Uint8Array(360 * 200);
  seedGrid[90 * 200 + 100] = 240;
  seedGrid[89 * 200 + 100] = 95;
  seedGrid[91 * 200 + 100] = 95;
  const seedCopy = new Uint8Array(seedGrid);

  const t1 = stepFar2127Trails({ currentGrid: seedGrid, trailTime: "1m", trailMode: "REL", simTick: 0 });
  assert.deepEqual(seedGrid, seedCopy, "currentGrid must not be mutated");
  assert.notEqual(t1, seedGrid);
  assert.equal(t1[90 * 200 + 100], 240);

  // Decay ordering: 15s decays faster than 1m, faster than 30m, faster than 12H, CONT has zero decay
  const after10s = trailTime => {
    let buf = new Uint8Array(t1);
    for (let tick = 0; tick < 10; tick++) {
      buf = stepFar2127Trails({ prevTrail: buf, trailTime, trailMode: "REL", dtSec: 1, simTick: tick });
    }
    return buf[90 * 200 + 100];
  };
  const vOff = after10s("OFF");
  const v15s = after10s("15s");
  const v30s = after10s("30s");
  const v1m = after10s("1m");
  const v30m = after10s("30m");
  const vCont = after10s("CONT");
  assert.equal(vOff, 0);
  assert.ok(v15s < v30s && v30s < v1m && v1m < v30m && v30m < vCont);
  assert.equal(vCont, 240);

  // Multi-hour 12H / 24H / 48H exact decay (stepping dtSec = 3600 = 1 hour)
  const v12h = stepFar2127Trails({ prevTrail: t1, trailTime: "12H", dtSec: 3600, simTick: 0 })[90 * 200 + 100];
  const v24h = stepFar2127Trails({ prevTrail: t1, trailTime: "24H", dtSec: 3600, simTick: 0 })[90 * 200 + 100];
  const v48h = stepFar2127Trails({ prevTrail: t1, trailTime: "48H", dtSec: 3600, simTick: 0 })[90 * 200 + 100];
  assert.ok(v12h < v24h && v24h < v48h && v48h < 240);

  // NARROW 1-2 monotonic thinning
  const n0 = sumAllGrid(stepFar2127Trails({ currentGrid: seedGrid, trailTime: "1m", narrow: 0 })).lit;
  const n1 = sumAllGrid(stepFar2127Trails({ currentGrid: seedGrid, trailTime: "1m", narrow: 1 })).lit;
  const n2 = sumAllGrid(stepFar2127Trails({ currentGrid: seedGrid, trailTime: "1m", narrow: 2 })).lit;
  assert.ok(n0 > n1 && n1 >= n2 && n2 >= 1);

  // REL vs TRUE advection when ownship moves North by 0.30 NM
  const prevOwn = { lat: 10.0, lon: 107.0, hdgDeg: 0, cogDeg: 0, sogKn: 18 };
  const nextOwn = { lat: 10.005, lon: 107.0, hdgDeg: 0, cogDeg: 0, sogKn: 18 }; // +0.30 NM North
  const relAdv = stepFar2127Trails({
    prevTrail: t1, trailTime: "CONT", trailMode: "REL", rangeNm: 6, prevOwnship: prevOwn, ownship: nextOwn,
  });
  const trueAdv = stepFar2127Trails({
    prevTrail: t1, trailTime: "CONT", trailMode: "TRUE", rangeNm: 6, prevOwnship: prevOwn, ownship: nextOwn,
  });
  // In REL mode, bin stays at (90°, bin 100). In TRUE mode, shifting ownship North moves prior echo South (~96°)!
  assert.equal(relAdv[90 * 200 + 100], 240);
  assert.equal(trueAdv[90 * 200 + 100], 0);
  assert.ok(sumPatch(trueAdv, 360, 200, 96, 100, 2, 2).peak === 240);

  // OS TRAIL 1-2 stamps astern wake
  const os1 = stepFar2127Trails({ trailTime: "3m", trailMode: "TRUE", osTrail: 1, rangeNm: 6, prevOwnship: prevOwn, ownship: nextOwn });
  const os2 = stepFar2127Trails({ trailTime: "3m", trailMode: "TRUE", osTrail: 2, rangeNm: 6, prevOwnship: prevOwn, ownship: nextOwn });
  assert.ok(sumAllGrid(os2).sum > sumAllGrid(os1).sum && sumAllGrid(os1).sum > 0);

  // Range-change reset & erase: true
  const resetByRange = stepFar2127Trails({ prevTrail: t1, trailTime: "CONT", rangeNm: 12, prevRangeNm: 6 });
  assert.equal(sumAllGrid(resetByRange).sum, 0);
  const erased = stepFar2127Trails({ prevTrail: t1, currentGrid: seedGrid, trailTime: "CONT", erase: true });
  assert.equal(sumAllGrid(erased).sum, 0);

  // Regression (fix 17): 1 Hz sub-bin TRUE trail & OS TRAIL phase-accumulated advection over 60 x 1s ticks at 12 kn East
  const singleSeed = new Uint8Array(360 * 200);
  singleSeed[90 * 200 + 100] = 240;
  const dLonPerSec = (12 / 3600) / (60 * Math.cos((10 * Math.PI) / 180));

  let buf1HzPos = new Uint8Array(singleSeed);
  let ownStep = { lat: 10.0, lon: 107.0, hdgDeg: 90, cogDeg: 90, sogKn: 12 };
  for (let k = 0; k < 60; k++) {
    const nextStep = { ...ownStep, lon: ownStep.lon + dLonPerSec };
    buf1HzPos = stepFar2127Trails({
      prevTrail: buf1HzPos, trailTime: "CONT", trailMode: "TRUE", rangeNm: 6,
      prevOwnship: ownStep, ownship: nextStep, dtSec: 1, simTick: k,
    });
    ownStep = nextStep;
  }
  let posBin = -1;
  for (let b = 0; b < 200; b++) if (buf1HzPos[90 * 200 + b] === 240) posBin = b;
  assert.ok(posBin === 93 || posBin === 94, `1Hz prevOwnship TRUE trail expected bin 93..94, got ${posBin}`);
  assert.equal(buf1HzPos[90 * 200 + 100], 0, "1Hz TRUE trail must not stay frozen at bin 100");

  let buf1HzFallback = new Uint8Array(singleSeed);
  for (let k = 0; k < 60; k++) {
    buf1HzFallback = stepFar2127Trails({
      prevTrail: buf1HzFallback, trailTime: "CONT", trailMode: "TRUE", rangeNm: 6,
      ownship: { lat: 10.0, lon: 107.0, hdgDeg: 90, cogDeg: 90, sogKn: 12 }, dtSec: 1, simTick: k,
    });
  }
  let fbBin = -1;
  for (let b = 0; b < 200; b++) if (buf1HzFallback[90 * 200 + b] === 240) fbBin = b;
  assert.ok(fbBin === 93 || fbBin === 94, `1Hz sogKn/simTick TRUE trail expected bin 93..94, got ${fbBin}`);

  let osWakeBuf = new Uint8Array(360 * 200);
  ownStep = { lat: 10.0, lon: 107.0, hdgDeg: 90, cogDeg: 90, sogKn: 12 };
  for (let k = 0; k < 60; k++) {
    const nextStep = { ...ownStep, lon: ownStep.lon + dLonPerSec };
    osWakeBuf = stepFar2127Trails({
      prevTrail: osWakeBuf, trailTime: "CONT", trailMode: "TRUE", rangeNm: 6, osTrail: 2,
      prevOwnship: ownStep, ownship: nextStep, dtSec: 1, simTick: k,
    });
    ownStep = nextStep;
  }
  let maxWakeBin = 0;
  for (let b = 0; b < 200; b++) if (osWakeBuf[270 * 200 + b] > 0) maxWakeBin = b;
  assert.ok(maxWakeBin >= 6, `1Hz OS TRAIL 2 must advect astern >= 6 bins, got ${maxWakeBin}`);

  // Regression (iter3 fix 10): Unified 2D Weyl-phase TRUE trail advection across all geometries
  const findTrailPeak = buf => {
    for (let az = 0; az < 360; az++) {
      for (let b = 0; b < 200; b++) {
        if (buf[az * 200 + b] === 240) return { az, b };
      }
    }
    return null;
  };

  // 10a) cogDeg=270, sogKn=0.1, rangeNm=96, dtSec=1, simTick=0: zero phantom jump
  const tinySeed = new Uint8Array(360 * 200);
  tinySeed[0 * 200 + 100] = 240;
  const tinyRes = stepFar2127Trails({
    prevTrail: tinySeed, trailTime: "CONT", trailMode: "TRUE", rangeNm: 96, dtSec: 1, simTick: 0,
    ownship: { lat: 10.0, lon: 107.0, cogDeg: 270, sogKn: 0.1 },
  });
  assert.deepEqual(findTrailPeak(tinyRes), { az: 0, b: 100 });

  // 10b) 60 x 1s 12 kn Due West (270°) fallback stays strictly on 270° at bin 93
  let westBuf = new Uint8Array(360 * 200);
  westBuf[270 * 200 + 100] = 240;
  for (let k = 0; k < 60; k++) {
    westBuf = stepFar2127Trails({
      prevTrail: westBuf, trailTime: "CONT", trailMode: "TRUE", rangeNm: 6, dtSec: 1, simTick: k,
      ownship: { lat: 10.0, lon: 107.0, cogDeg: 270, sogKn: 12 },
    });
  }
  assert.deepEqual(findTrailPeak(westBuf), { az: 270, b: 93 });

  // 10c) 60 x 1s & 300 x 1s 12 kn 45° NE (BOTH WITH & WITHOUT prevOwnship) agree without ±35% divergence
  const distNe = 12 / 3600;
  const dLatNe = (distNe * Math.SQRT1_2) / 60;
  let nePos = new Uint8Array(360 * 200); nePos[45 * 200 + 100] = 240;
  let neFb = new Uint8Array(360 * 200); neFb[45 * 200 + 100] = 240;
  let ownNe = { lat: 10.0, lon: 107.0, hdgDeg: 45, cogDeg: 45, sogKn: 12 };
  for (let k = 0; k < 300; k++) {
    const nextLat = ownNe.lat + dLatNe;
    const meanCos = Math.cos(((ownNe.lat + nextLat) * 0.5 * Math.PI) / 180);
    const nextNe = { ...ownNe, lat: nextLat, lon: ownNe.lon + (distNe * Math.SQRT1_2) / (60 * meanCos) };
    nePos = stepFar2127Trails({
      prevTrail: nePos, trailTime: "CONT", trailMode: "TRUE", rangeNm: 6, dtSec: 1, simTick: k,
      prevOwnship: ownNe, ownship: nextNe,
    });
    neFb = stepFar2127Trails({
      prevTrail: neFb, trailTime: "CONT", trailMode: "TRUE", rangeNm: 6, dtSec: 1, simTick: k,
      ownship: { lat: 10.0, lon: 107.0, cogDeg: 45, sogKn: 12 },
    });
    ownNe = nextNe;
    if (k === 59) {
      assert.deepEqual(findTrailPeak(nePos), { az: 45, b: 93 });
      assert.deepEqual(findTrailPeak(neFb), { az: 45, b: 93 });
    }
  }
  const nePos300 = findTrailPeak(nePos);
  const neFb300 = findTrailPeak(neFb);
  assert.equal(nePos300.az, 45);
  assert.ok(nePos300.b === 66 || nePos300.b === 67, `45° NE 300s prevOwnship expected 66..67, got ${nePos300.b}`);
  assert.deepEqual(neFb300, nePos300);

  // 10d) 600 x 1s 12 kn East abeam far-range (0°, bin 150) smoothly shifts astern to (336..337°, bin 164..165)
  let abeamBuf = new Uint8Array(360 * 200);
  abeamBuf[0 * 200 + 150] = 240;
  let ownAb = { lat: 10.0, lon: 107.0, hdgDeg: 90, cogDeg: 90, sogKn: 12 };
  for (let k = 0; k < 600; k++) {
    const nextAb = { ...ownAb, lon: ownAb.lon + dLonPerSec };
    abeamBuf = stepFar2127Trails({
      prevTrail: abeamBuf, trailTime: "CONT", trailMode: "TRUE", rangeNm: 6, dtSec: 1, simTick: k,
      prevOwnship: ownAb, ownship: nextAb,
    });
    ownAb = nextAb;
  }
  const abEnd = findTrailPeak(abeamBuf);
  assert.ok(abEnd.az >= 335 && abEnd.az <= 338, `abeam 600s az expected 335..338, got ${abEnd.az}`);
  assert.ok(abEnd.b >= 163 && abEnd.b <= 166, `abeam 600s bin expected 163..166, got ${abEnd.b}`);

  // 10e) 6 x 10s 15 kn East medium step (1.389 bins/step) shifts to bin 91..92 (no truncation drift)
  let medBuf = new Uint8Array(360 * 200);
  medBuf[90 * 200 + 100] = 240;
  for (let k = 0; k < 6; k++) {
    medBuf = stepFar2127Trails({
      prevTrail: medBuf, trailTime: "CONT", trailMode: "TRUE", rangeNm: 6, dtSec: 10, simTick: k,
      ownship: { lat: 10.0, lon: 107.0, cogDeg: 90, sogKn: 15 },
    });
  }
  const medEnd = findTrailPeak(medBuf);
  assert.equal(medEnd.az, 90);
  assert.ok(medEnd.b === 91 || medEnd.b === 92, `6x10s medium step expected bin 91..92, got ${medEnd.b}`);
});

/* ========================================================================== *
 * Group 11: Node 22 Performance Benchmarks (Strict < 1.5 ms / CI < 4.5 ms)
 * ========================================================================== */

test("Group 11: Node 22 performance benchmarks (median of 5x40 batches: < 1.5 ms FAR2127_BENCH=1 / < 4.5 ms default CI)", () => {
  const STRICT_BENCH = process.env.FAR2127_BENCH === "1";
  const BUDGET_MS = STRICT_BENCH ? 1.5 : 4.5;
  const WARMUP = 60;
  const BATCHES = 5;
  const BATCH_ITERS = 40;
  const TOTAL_ITERS = BATCHES * BATCH_ITERS;

  function bench(label, fn) {
    for (let i = 0; i < WARMUP; i++) fn(i);
    const batchMeans = [];
    for (let b = 0; b < BATCHES; b++) {
      const base = WARMUP + b * BATCH_ITERS;
      const t0 = performance.now();
      for (let i = 0; i < BATCH_ITERS; i++) fn(base + i);
      batchMeans.push((performance.now() - t0) / BATCH_ITERS);
    }
    batchMeans.sort((a, b) => a - b);
    const medianMs = batchMeans[Math.floor(BATCHES / 2)];
    console.log(
      `FAR2127_BENCH ${label}: ${medianMs.toFixed(4)} ms/frame ` +
      `(median of ${BATCHES}x${BATCH_ITERS} [${batchMeans.map(v => v.toFixed(3)).join(",")}], ` +
      `budget<${BUDGET_MS}ms${STRICT_BENCH ? " strict" : " ci-ceiling"})`
    );
    return medianMs;
  }

  // 1. Coastal Fairway (static & moving ownship)
  const w1Static = initialMaritimeWorldState(FAR2127_COASTAL_FAIRWAY_SCENARIO);
  const coastalStaticMs = bench("coastal_6nm_static", i =>
    evaluateFar2127PolarEchoGrid({
      worldState: w1Static,
      scenario: FAR2127_COASTAL_FAIRWAY_SCENARIO,
      radarState: { rangeNm: 6, gain: 55, acSea: 15, acRain: 10 },
      simTick: i,
    })
  );

  const movingWorlds = [];
  let wm = w1Static;
  for (let i = 0; i < WARMUP + TOTAL_ITERS; i++) {
    movingWorlds.push(wm);
    wm = advanceMaritimeWorld(FAR2127_COASTAL_FAIRWAY_SCENARIO, wm, 1);
  }
  const coastalMovingMs = bench("coastal_6nm_moving", i =>
    evaluateFar2127PolarEchoGrid({
      worldState: movingWorlds[i],
      scenario: FAR2127_COASTAL_FAIRWAY_SCENARIO,
      radarState: { rangeNm: 6, gain: 55, acSea: 15, acRain: 10 },
    })
  );

  // 2. Clutter Harbor (Sea 5 + Rain 5 + STC + FTC + IR + interference)
  const w2 = initialMaritimeWorldState(FAR2127_CLUTTER_HARBOR_SCENARIO);
  const clutterMs = bench("clutter_harbor_6nm", i =>
    evaluateFar2127PolarEchoGrid({
      worldState: w2,
      scenario: FAR2127_CLUTTER_HARBOR_SCENARIO,
      radarState: { rangeNm: 6, gain: 62, seaStateOverride: 5, rainRateOverride: 5, acSea: 45, acRain: 55, ir: 2, interferenceLevelOverride: 2 },
      simTick: i,
    })
  );

  // 3. Full Stress (Gain 80 thermal + FTC + EAV 2 + WIPER 1 + SART + PM-31 + moving)
  const s4 = FAR2127_SAR_SART_FAULTS_SCENARIO;
  const w4List = [];
  let w4 = initialMaritimeWorldState(s4);
  for (let i = 0; i < WARMUP + TOTAL_ITERS; i++) {
    w4List.push(w4);
    w4 = advanceMaritimeWorld(s4, w4, 1);
  }
  let lastGrid = evaluateFar2127PolarEchoGrid({ worldState: w4List[0], scenario: s4, radarState: { rangeNm: 12 } }).grid;
  const stressMs = bench("full_dsp_stress_12nm", i => {
    const out = evaluateFar2127PolarEchoGrid({
      worldState: w4List[i],
      scenario: s4,
      prevGrid: lastGrid,
      radarState: {
        rangeNm: 12, gain: 80, acSea: 50, acRain: 50, ir: 2, es: 1, eav: 2,
        wiper: 1, noiseRej: true, sart: true, pmActive: true,
      },
    });
    lastGrid = out.grid;
  });

  const eavHist3 = [0, 1, 2].map(k =>
    evaluateFar2127PolarEchoGrid({
      worldState: w4List[k],
      scenario: s4,
      radarState: { rangeNm: 12, gain: 80, acSea: 50, acRain: 50, ir: 2, es: 2, noiseRej: true, sart: true, pmActive: true },
    }).grid
  );
  const stressMultiPlusPrevMs = bench("full_dsp_stress_eavHistory3_plusPrev_12nm", i =>
    evaluateFar2127PolarEchoGrid({
      worldState: w4List[i],
      scenario: s4,
      prevGrid: eavHist3[0],
      eavHistory: eavHist3,
      radarState: {
        rangeNm: 12, gain: 80, acSea: 50, acRain: 50, ir: 2, es: 2, eav: 3,
        wiper: 2, noiseRej: true, sart: true, pmActive: true,
      },
    })
  );

  // 4. stepFar2127Trails (REL & TRUE)
  let trailRel = new Uint8Array(lastGrid);
  const trailRelMs = bench("trails_rel", i => {
    trailRel = stepFar2127Trails({
      prevTrail: trailRel, currentGrid: lastGrid, trailMode: "REL", trailTime: "3m", simTick: i,
    });
  });

  let trailTrue = new Uint8Array(lastGrid);
  const trailTrueMs = bench("trails_true", i => {
    const prevO = w4List[Math.max(0, i - 1)].ownship;
    const curO = w4List[i].ownship;
    trailTrue = stepFar2127Trails({
      prevTrail: trailTrue, currentGrid: lastGrid, trailMode: "TRUE", trailTime: "3m",
      rangeNm: 12, prevOwnship: prevO, ownship: curO, osTrail: 1, simTick: i,
    });
  });

  assert.ok(coastalStaticMs < BUDGET_MS, `coastal_6nm_static ${coastalStaticMs.toFixed(3)}ms >= ${BUDGET_MS}ms`);
  assert.ok(coastalMovingMs < BUDGET_MS, `coastal_6nm_moving ${coastalMovingMs.toFixed(3)}ms >= ${BUDGET_MS}ms`);
  assert.ok(clutterMs < BUDGET_MS, `clutter_harbor_6nm ${clutterMs.toFixed(3)}ms >= ${BUDGET_MS}ms`);
  assert.ok(stressMs < BUDGET_MS, `full_dsp_stress_12nm ${stressMs.toFixed(3)}ms >= ${BUDGET_MS}ms`);
  assert.ok(
    stressMultiPlusPrevMs < BUDGET_MS,
    `full_dsp_stress_eavHistory3_plusPrev_12nm ${stressMultiPlusPrevMs.toFixed(3)}ms >= ${BUDGET_MS}ms`
  );
  assert.ok(trailRelMs < BUDGET_MS, `trails_rel ${trailRelMs.toFixed(3)}ms >= ${BUDGET_MS}ms`);
  assert.ok(trailTrueMs < BUDGET_MS, `trails_true ${trailTrueMs.toFixed(3)}ms >= ${BUDGET_MS}ms`);
});

test("Group 12: M6-T1 Regressions — EAV/Wiper Int32Array LUT bit-identity, antennaType & instructorOverrides/instructor fallbacks", () => {
  const s4 = FAR2127_SAR_SART_FAULTS_SCENARIO;
  const w4 = initialMaritimeWorldState(s4);

  // 1. Verify Int32Array 4-byte-packed EAV/Wiper path is bit-identical to unaligned scalar fallback
  const baseCur = evaluateFar2127PolarEchoGrid({
    worldState: w4,
    scenario: s4,
    radarState: { rangeNm: 12, gain: 75, acSea: 20, acRain: 10, ir: 1, es: 1 },
    simTick: 10,
  }).grid;
  const hist3 = [7, 8, 9].map(tick =>
    evaluateFar2127PolarEchoGrid({
      worldState: w4,
      scenario: s4,
      radarState: { rangeNm: 12, gain: 75, acSea: 20, acRain: 10, ir: 1, es: 1 },
      simTick: tick,
    }).grid
  );
  // Create 1-byte-shifted subarrays (byteOffset & 3 !== 0) to force scalar fallback path on identical byte data!
  const unalign = arr => {
    const buf = new ArrayBuffer(arr.length + 1);
    const view = new Uint8Array(buf, 1, arr.length);
    view.set(arr);
    return view;
  };
  const uHist3 = hist3.map(unalign);
  const uPrev = unalign(hist3[0]);
  const uPrevAlt = unalign(hist3[2]);

  for (const eav of [1, 2, 3]) {
    for (const wiper of [1, 2]) {
      // Pair path (prevGrid only)
      const packedPair = evaluateFar2127PolarEchoGrid({
        worldState: w4, scenario: s4, prevGrid: hist3[0],
        radarState: { rangeNm: 12, gain: 75, acSea: 20, acRain: 10, ir: 1, es: 1, eav, wiper },
        simTick: 10,
      });
      const scalarPair = evaluateFar2127PolarEchoGrid({
        worldState: w4, scenario: s4, prevGrid: uPrev,
        radarState: { rangeNm: 12, gain: 75, acSea: 20, acRain: 10, ir: 1, es: 1, eav, wiper },
        simTick: 10,
      });
      assert.deepEqual(packedPair.grid, scalarPair.grid, `Pair EAV=${eav} WIPER=${wiper} must be bit-identical`);
      assert.equal(packedPair.stats.peakLevel, scalarPair.stats.peakLevel);

      // Multi-history 3-frame path (prevGrid === hist[0] AND prevGrid !== hist[0])
      for (const [pAligned, pUnaligned, tag] of [
        [hist3[0], uPrev, "prev===h0"],
        [hist3[2], uPrevAlt, "prev!==h0"],
      ]) {
        const packedMulti = evaluateFar2127PolarEchoGrid({
          worldState: w4, scenario: s4, prevGrid: pAligned, eavHistory: hist3,
          radarState: { rangeNm: 12, gain: 75, acSea: 20, acRain: 10, ir: 1, es: 1, eav, wiper },
          simTick: 10,
        });
        const scalarMulti = evaluateFar2127PolarEchoGrid({
          worldState: w4, scenario: s4, prevGrid: pUnaligned, eavHistory: uHist3,
          radarState: { rangeNm: 12, gain: 75, acSea: 20, acRain: 10, ir: 1, es: 1, eav, wiper },
          simTick: 10,
        });
        assert.deepEqual(packedMulti.grid, scalarMulti.grid, `Multi EAV=${eav} WIPER=${wiper} (${tag}) must be bit-identical`);
        assert.equal(packedMulti.stats.peakLevel, scalarMulti.stats.peakLevel);
      }
    }
  }
  assert.ok(baseCur.length === 360 * 200);

  // 2. antennaType fallback matches radiator/radiatorType bit-for-bit
  const rRad = evaluateFar2127PolarEchoGrid({
    worldState: w4, scenario: s4, radarState: { rangeNm: 6, gain: 65, radiator: "XN24AF" }, simTick: 2,
  });
  const rAnt = evaluateFar2127PolarEchoGrid({
    worldState: w4, scenario: s4, radarState: { rangeNm: 6, gain: 65, antennaType: "XN24AF" }, simTick: 2,
  });
  assert.deepEqual(rAnt.grid, rRad.grid, "antennaType fallback must produce identical grid to radiator");

  // 3. instructorOverrides & instructor fallbacks match direct seaStateOverride/rainRateOverride/interferenceLevelOverride
  const rDirect = evaluateFar2127PolarEchoGrid({
    worldState: w4, scenario: s4,
    radarState: { rangeNm: 6, gain: 65, seaStateOverride: 5, rainRateOverride: 4, interferenceLevelOverride: 2 },
    simTick: 3,
  });
  const rInstOver = evaluateFar2127PolarEchoGrid({
    worldState: w4, scenario: s4,
    radarState: { rangeNm: 6, gain: 65, instructorOverrides: { seaState: 5, rainRate: 4, interference: 2 } },
    simTick: 3,
  });
  const rInstShort = evaluateFar2127PolarEchoGrid({
    worldState: w4, scenario: s4,
    radarState: { rangeNm: 6, gain: 65, instructor: { seaState: 5, rainRate: 4, interference: 2 } },
    simTick: 3,
  });
  assert.deepEqual(rInstOver.grid, rDirect.grid, "instructorOverrides fallback must match direct overrides");
  assert.deepEqual(rInstShort.grid, rDirect.grid, "instructor fallback must match direct overrides");

  // 4. Direct-caller Object.prototype pollution immunity on radarState & weather overrides (full, minimal & omitted scenario)
  const rBase = evaluateFar2127PolarEchoGrid({
    worldState: w4, scenario: s4,
    radarState: { rangeNm: 6, gain: 60 },
    simTick: 4,
  });
  const minimalWeatherArgs = {
    scenario: { weather: { seaState: 1, rainRate: 0 } },
    radarState: { rangeNm: 6, gain: 60 },
    simTick: 4,
  };
  const noScenarioArgs = {
    worldState: { simTick: 1, ownship: { lat: 10, lon: 107, hdgDeg: 0, cogDeg: 0, sogKn: 10, stwKn: 10 }, targets: [], buoys: [] },
    radarState: { rangeNm: 6, pulseLength: "M2", gain: 70, acSea: 20, acRain: 10, ir: 0 },
    simTick: 1,
  };
  const rMinimalBase = evaluateFar2127PolarEchoGrid(minimalWeatherArgs);
  const rNoScenBase = evaluateFar2127PolarEchoGrid(noScenarioArgs);
  try {
    Object.prototype.weather = { seaState: 6, rainRate: 6, interferenceLevel: 3 };
    Object.prototype.seaStateOverride = 6;
    Object.prototype.rainRateOverride = 6;
    Object.prototype.interferenceLevelOverride = 3;
    Object.prototype.interferenceLevel = 3;
    Object.prototype.seaState = 6;
    Object.prototype.rainRate = 6;
    Object.prototype.interferenceSource = true;
    Object.prototype.windDirDeg = 180;
    Object.prototype.rainSqualls = [{ lat: 10.02, lon: 107.02, radiusNm: 2.0, intensity: 0.9 }];
    const rPolluted = evaluateFar2127PolarEchoGrid({
      worldState: w4, scenario: s4,
      radarState: { rangeNm: 6, gain: 60 },
      simTick: 4,
    });
    const rMinimalPolluted = evaluateFar2127PolarEchoGrid(minimalWeatherArgs);
    const rNoScenPolluted = evaluateFar2127PolarEchoGrid(noScenarioArgs);
    assert.equal(Buffer.compare(rPolluted.grid, rBase.grid), 0, "polluted Object.prototype overrides must not alter direct evaluateFar2127PolarEchoGrid output");
    assert.equal(Buffer.compare(rMinimalPolluted.grid, rMinimalBase.grid), 0, "polluted Object.prototype weather keys must not alter minimal-weather output");
    assert.equal(rMinimalPolluted.stats.peakLevel, rMinimalBase.stats.peakLevel);
    assert.equal(Buffer.compare(rNoScenPolluted.grid, rNoScenBase.grid), 0, "polluted Object.prototype weather keys must not alter omitted-scenario output");
    assert.equal(rNoScenPolluted.stats.peakLevel, rNoScenBase.stats.peakLevel);
  } finally {
    delete Object.prototype.weather;
    delete Object.prototype.seaStateOverride;
    delete Object.prototype.rainRateOverride;
    delete Object.prototype.interferenceLevelOverride;
    delete Object.prototype.interferenceLevel;
    delete Object.prototype.seaState;
    delete Object.prototype.rainRate;
    delete Object.prototype.interferenceSource;
    delete Object.prototype.windDirDeg;
    delete Object.prototype.rainSqualls;
  }
});


