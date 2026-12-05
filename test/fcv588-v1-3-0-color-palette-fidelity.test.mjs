import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createSession, dispatch, replay, createReplayEnvelope, sessionHash} from "../src/core/session.mjs";
import {FCV588_ADAPTER as adapter} from "../src/devices/fcv588/adapter.mjs";
import {TRAINING_SCENARIO, observeSounder} from "../src/core/scenario.mjs";
import {getFcv588ScenarioById} from "../src/devices/fcv588/scenarios.mjs";
import {getFcvDisplayPalette, getFcvLcdContrastTheme} from "../src/devices/fcv588/display-palette.mjs";
import {projectFcvEcho} from "../src/devices/fcv588/echo-projection.mjs";
import {rasterizeFcvEcho} from "../web/fcv588-echo-rasterizer.mjs";
import {projectFcvEchoLegend} from "../web/lcd-presentation.mjs";

const send = (s, e, sc = TRAINING_SCENARIO) => dispatch(s, adapter, e, sc);

function boot(sc = TRAINING_SCENARIO) {
  let s = createSession(adapter, sc);
  for (const e of [
    {kind: "down", control: "power"},
    {kind: "up", control: "power", durationMs: 120},
    {kind: "tick", steps: 4},
  ]) s = send(s, e, sc);
  return s;
}

test("v1.3.0: 64-color palette generates 64 valid RGB steps across all 5 backgrounds with crisp White/Gray bottom marker", () => {
  for (const palette of ["Blue", "White", "Black", "Mono", "Night"]) {
    const pal64 = getFcvDisplayPalette({palette, colors: "64", whiteMarker: "Off"});
    const pal8 = getFcvDisplayPalette({palette, colors: "8", whiteMarker: "Off"});
    assert.equal(pal64.length, 64, `${palette} 64-color length`);
    assert.deepEqual(pal64[0], pal8[0], `${palette} background color preserved`);
    assert.deepEqual(pal64[63], pal8[7], `${palette} strongest stop preserved`);
    assert.ok(pal64.every(c => c.length === 3 && c.every(v => Number.isInteger(v) && v >= 0 && v <= 255)));

    const palWhite = getFcvDisplayPalette({palette, colors: "64", whiteMarker: "White"});
    assert.equal(palWhite.length, 64);
    assert.deepEqual(palWhite[0], pal8[0]);
    assert.deepEqual(palWhite[63], [246, 248, 246], `${palette} White Marker top band is crisp White`);
    // Top 5 marker bands are pure white, while index 58 stays vivid red (no muddy pink ramp)
    assert.deepEqual(palWhite[59], [246, 248, 246]);
    if (palette === "Blue" || palette === "White" || palette === "Black") {
      assert.ok(palWhite[58][0] > 200 && palWhite[58][1] < 80,
        `index 58 below White Marker should remain vivid red, got ${JSON.stringify(palWhite[58])}`);
    }

    const palGray = getFcvDisplayPalette({palette, colors: "64", whiteMarker: "Gray"});
    assert.deepEqual(palGray[63], [151, 160, 166]);
  }
});

test("v1.3.0: 64-color Blue + White Marker raster actually renders crisp white seabed crest pixels at default Auto Gain", () => {
  const sc = getFcv588ScenarioById("fcv588-coastal-fishing-grounds");
  let s = boot(sc);
  s = send(s, {kind: "tick", steps: 12}, sc);
  const obs = observeSounder(sc, s.worldState, {columns: 120, rows: 301, columnSeconds: 1});
  const frame = {
    ...projectFcvEcho(obs, s.deviceState, {frequencyKhz: 50}),
    bottomDepthM: obs.bottomDepthM,
  };

  for (const colors of ["8", "16", "64"]) {
    const pal = getFcvDisplayPalette({palette: "Blue", colors, whiteMarker: "White"});
    const out = rasterizeFcvEcho(frame, pal, {clutterPct: 0, colorErasePct: 0, zeroLineRejector: false});
    let whiteCount = 0;
    let redOrangeCount = 0;
    for (let i = 0; i < out.data.length; i += 4) {
      const r = out.data[i], g = out.data[i + 1], b = out.data[i + 2];
      if (r === 246 && g === 248 && b === 246) whiteCount++;
      else if (r >= 200 && g <= 170 && b <= 60) redOrangeCount++;
    }
    assert.ok(whiteCount >= frame.columns * 2,
      `colors=${colors}: expected crisp White Bottom seabed pixels on Blue background, got ${whiteCount}`);
    assert.ok(redOrangeCount >= frame.columns * 2,
      `colors=${colors}: expected red/orange sub-bottom & fish echoes contrasting with white bottom, got ${redOrangeCount}`);
  }
});

test("v1.3.0: Color Bar projects 64 strong-to-weak bands matching White -> Red -> Orange -> Yellow -> Green -> Blue order", () => {
  const base = boot().deviceState;
  const state = {
    ...base,
    settings: {...base.settings, palette: "Blue", whiteMarker: "White", colorBar: "On"},
  };
  const legend = projectFcvEchoLegend(state, {width: 480, height: 640, colorDepth: "64"});
  assert.ok(legend);
  assert.equal(legend.order, "strong-to-weak");
  assert.equal(legend.bands.length, 64);
  // Top band = White Marker [246, 248, 246]
  assert.deepEqual(legend.bands[0].rgb, [246, 248, 246]);
  // Right below top 5 white bands = Red
  assert.ok(legend.bands[5].rgb[0] > 200 && legend.bands[5].rgb[1] < 80);
  // Bottom band = Blue background [5, 25, 68]
  assert.deepEqual(legend.bands[63].rgb, [5, 25, 68]);
  // Verify exact top-to-bottom span 64..224
  assert.equal(legend.bands[0].y, 64);
  assert.ok(Math.abs(legend.bands.at(-1).y + legend.bands.at(-1).height - 224) < 1e-6);
});

test("v1.3.0: All 5 background palettes maintain high contrast foreground theme", () => {
  for (const palette of ["Blue", "White", "Black", "Mono", "Night"]) {
    const theme = getFcvLcdContrastTheme({palette, colors: "64"});
    const lum = rgb => rgb.reduce((sum, c, idx) => {
      const v = c / 255;
      const lin = v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      return sum + [0.2126, 0.7152, 0.0722][idx] * lin;
    }, 0);
    const lBg = lum(theme.background);
    const lFg = lum(theme.foreground);
    const ratio = (Math.max(lBg, lFg) + 0.05) / (Math.min(lBg, lFg) + 0.05);
    assert.ok(ratio >= 7.0, `${palette} foreground contrast ratio ${ratio.toFixed(2)} must exceed 7:1`);
  }
});

test("v1.3.0: D15 display color preset controls remain strictly outside OEM device face with zero innerHTML", async () => {
  const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
  const app = await readFile(new URL("../web/app.mjs", import.meta.url), "utf8");
  const deviceFace = html.slice(html.indexOf('<div class="device-frame"'), html.indexOf('<aside class="training-panel">'));
  const instructor = html.slice(html.indexOf('<aside class="training-panel">'));

  for (const id of [
    "display-color-presets-panel",
    "btn-preset-smithy",
    "btn-preset-ship2016",
    "btn-preset-night",
    "fcv-quick-white-marker",
    "fcv-quick-color-depth",
    "btn-quick-color-bar",
    "color-preset-status",
  ]) {
    assert.doesNotMatch(deviceFace, new RegExp(`id="${id}"`), `${id} must never enter .device-frame`);
    assert.match(instructor, new RegExp(`id="${id}"`), `${id} must exist in D15 panel`);
  }
  assert.doesNotMatch(app, /\.innerHTML\s*=/);
  assert.match(app, /colorDepth:\s*colorDepthOverride/);
  assert.match(app, /applyLiveMenuDisplayChanges/);
  // Verify replay determinism still passes cleanly after menu palette + whiteMarker + colorBar changes
  let s = boot();
  s = send(s, {kind: "press", control: "menu"});
  s = send(s, {kind: "pad", control: "trackpad", direction: "right"});
  const hashBefore = sessionHash(s);
  const re = replay(adapter, TRAINING_SCENARIO, createReplayEnvelope(s));
  assert.equal(sessionHash(re), hashBefore);
});
