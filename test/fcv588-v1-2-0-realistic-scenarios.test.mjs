import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {
  TRAINING_SCENARIO,
  bottomDepthAt,
  bottomClassificationAt,
  rawEchoLevel,
  observeTrainingStatus,
  observeSounder,
  initialWorldState,
  advanceWorld,
} from "../src/core/scenario.mjs";
import {fingerprint} from "../src/core/protocol.mjs";
import {createSession, dispatch, replay, createReplayEnvelope, sessionHash} from "../src/core/session.mjs";
import {FCV588_ADAPTER as adapter} from "../src/devices/fcv588/adapter.mjs";
import {
  FCV588_SCENARIOS,
  FCV588_VUNGTAU_SHOAL_SCENARIO,
  FCV588_CORAL_REEF_SCENARIO,
  FCV588_FISHING_GROUNDS_SCENARIO,
  FCV588_DEEP_SHELF_SCENARIO,
  FCV588_ROUGH_SEA_SCENARIO,
  getFcv588ScenarioById,
  resolveFcv588ScenarioForEnvelope,
  createCustomFcv588Scenario,
} from "../src/devices/fcv588/scenarios.mjs";
import {buildFcv588ReplayExportFiles} from "../web/fcv588-settings-transfer.mjs";
import {decodeFcv588ArchivePair} from "../web/fcv588-archive-import.mjs";
import {createFcv588ArchiveTimeline} from "../web/fcv588-archive-timeline.mjs";

test("v1.2.0: TRAINING_SCENARIO remains bit-for-bit identical (zero regression)", () => {
  assert.equal(FCV588_SCENARIOS[0], TRAINING_SCENARIO);
  assert.equal(TRAINING_SCENARIO.id, "fcv588-demo-depth-001");
  assert.equal(TRAINING_SCENARIO.version, 7);
  assert.equal(bottomDepthAt(TRAINING_SCENARIO, 0), 49.6);
  const st0 = observeTrainingStatus(TRAINING_SCENARIO, initialWorldState(TRAINING_SCENARIO));
  assert.equal(st0.speedKn, 7);
  assert.equal(st0.temperatureC, 18);
  assert.equal(st0.bottomType, "Rock");
  assert.equal(bottomClassificationAt(TRAINING_SCENARIO, 42), TRAINING_SCENARIO.bottomClassification);
});

test("v1.2.0: all 6 FCV-588 scenarios stay bounded, realistic, and deterministically distinct", () => {
  assert.equal(FCV588_SCENARIOS.length, 6);
  const ids = new Set(FCV588_SCENARIOS.map(s => s.id));
  assert.equal(ids.size, 6, "all scenario IDs must be unique");

  for (const scen of FCV588_SCENARIOS) {
    assert.equal(getFcv588ScenarioById(scen.id), scen);
    assert.equal(resolveFcv588ScenarioForEnvelope(scen.id), scen);
    let minD = Infinity, maxD = -Infinity;
    for (let t = 0; t <= 160; t += 2) {
      const d = bottomDepthAt(scen, t);
      assert.ok(Number.isFinite(d) && d >= 3 && d <= 295, `${scen.id} depth out of bounds at t=${t}: ${d}`);
      if (d < minD) minD = d;
      if (d > maxD) maxD = d;
    }
    assert.ok(maxD > minD, `${scen.id} must have varying bathymetry`);
  }

  // Vung Tau shoals below 12m (shallow alarm territory)
  const vtDepths = Array.from({length: 120}, (_, t) => bottomDepthAt(FCV588_VUNGTAU_SHOAL_SCENARIO, t));
  assert.ok(Math.min(...vtDepths) < 12, "Vung Tau shoal must reach shallow water <12m");
  assert.ok(Math.max(...vtDepths) > 22, "Vung Tau shoal must start deeper >22m");

  // Coral reef pinnacle rises abruptly above 25m from >55m
  const reefDepths = Array.from({length: 120}, (_, t) => bottomDepthAt(FCV588_CORAL_REEF_SCENARIO, t));
  assert.ok(Math.min(...reefDepths) < 25 && Math.max(...reefDepths) > 55);

  // Deep shelf descends below 190m
  const shelfDepths = Array.from({length: 140}, (_, t) => bottomDepthAt(FCV588_DEEP_SHELF_SCENARIO, t));
  assert.ok(Math.max(...shelfDepths) > 190, "Deep shelf must descend >190m");

  // Dynamic bottom geology transitions along vessel track
  const reefClasses = new Set();
  for (let t = 0; t < 120; t += 10) {
    const st = observeTrainingStatus(FCV588_CORAL_REEF_SCENARIO, {simTick: t, bottomDepthM: bottomDepthAt(FCV588_CORAL_REEF_SCENARIO, t)});
    reefClasses.add(st.bottomType);
  }
  assert.ok(reefClasses.size >= 3, "Coral reef scenario must transition across >=3 bottom geology types");

  // Dynamic ownship temperature varies smoothly for Temp Graph
  const fishTemps = new Set(
    [0, 15, 30, 45].map(t =>
      observeTrainingStatus(FCV588_FISHING_GROUNDS_SCENARIO, {simTick: t, bottomDepthM: bottomDepthAt(FCV588_FISHING_GROUNDS_SCENARIO, t)}).temperatureC,
    ),
  );
  assert.ok(fishTemps.size >= 3, "Fishing grounds scenario must vary water temperature along track");
});

test("v1.2.0: realistic acoustic physics (2nd echo, fish arch beam width, rough-sea clutter)", () => {
  // 2nd-bottom multiple echo at 2*bottomDepthM in shallow Vung Tau shoal
  const t = 80;
  const bDepth = bottomDepthAt(FCV588_VUNGTAU_SHOAL_SCENARIO, t);
  const echoAt2x = rawEchoLevel(FCV588_VUNGTAU_SHOAL_SCENARIO, {time: t, depthM: bDepth * 2 + 0.4, frequencyKhz: 50});
  assert.ok(echoAt2x > 0.25, `Expected 2nd-bottom echo at 2x depth (${(bDepth * 2).toFixed(1)}m), got ${echoAt2x}`);

  // Rough sea state 4 injects markedly higher upper surface clutter (0..10m) than calm baseline
  let calmSum = 0, roughSum = 0;
  for (let x = 0; x < 20; x++) {
    for (let d = 1; d <= 9; d++) {
      calmSum += rawEchoLevel(TRAINING_SCENARIO, {time: x, depthM: d, frequencyKhz: 50});
      roughSum += rawEchoLevel(FCV588_ROUGH_SEA_SCENARIO, {time: x, depthM: d, frequencyKhz: 50});
    }
  }
  assert.ok(roughSum > calmSum * 3, `Expected rough sea surface clutter > 3x calm (${roughSum.toFixed(2)} vs ${calmSum.toFixed(2)})`);

  // Fish arch at 50 kHz bends deeper off-center and stays wider than 200 kHz
  const archFish = FCV588_FISHING_GROUNDS_SCENARIO.fish[1]; // time: 16, depthM: 26, arch: true
  const edge50 = rawEchoLevel(FCV588_FISHING_GROUNDS_SCENARIO, {time: archFish.time + 6, depthM: archFish.depthM + 2.4, frequencyKhz: 50});
  const edge200 = rawEchoLevel(FCV588_FISHING_GROUNDS_SCENARIO, {time: archFish.time + 6, depthM: archFish.depthM + 2.4, frequencyKhz: 200});
  assert.ok(edge50 > edge200, "50 kHz wide-beam fish arch skirt must be stronger off-axis than 200 kHz narrow beam");
});

test("v1.2.0: createCustomFcv588Scenario is deterministic, clamped, and never mutates presets", () => {
  const beforeFp = fingerprint(TRAINING_SCENARIO);
  const customA = createCustomFcv588Scenario(FCV588_CORAL_REEF_SCENARIO, {
    bottomDepthM: 120,
    bottomVariationM: 18,
    fishDensity: 3,
    seaState: 3,
    bottomType: "Mud",
    speedKn: 11.5,
    temperatureC: 29.0,
  });
  const customB = createCustomFcv588Scenario(FCV588_CORAL_REEF_SCENARIO, {
    bottomDepthM: 120,
    bottomVariationM: 18,
    fishDensity: 3,
    seaState: 3,
    bottomType: "Mud",
    speedKn: 11.5,
    temperatureC: 29.0,
  });
  assert.equal(fingerprint(TRAINING_SCENARIO), beforeFp, "TRAINING_SCENARIO must never mutate");
  assert.equal(fingerprint(customA), fingerprint(customB), "Identical overrides must yield identical scenario fingerprint");
  assert.equal(customA.bottomDepthM, 120);
  assert.equal(customA.fish.length, 6);
  assert.equal(customA.acousticProfile.seaState, 3);
  assert.equal(observeTrainingStatus(customA, initialWorldState(customA)).bottomType, "Mud");

  // Clamping out-of-range inputs
  const clamped = createCustomFcv588Scenario(TRAINING_SCENARIO, {
    bottomDepthM: 9999,
    bottomVariationM: -50,
    fishDensity: 99,
    seaState: -5,
    speedKn: 500,
    temperatureC: -10,
  });
  assert.equal(clamped.bottomDepthM, 260);
  assert.equal(clamped.bottomVariationM, 0);
  assert.equal(clamped.fish.length, 6);
  assert.equal(clamped.acousticProfile.seaState, 0);
  assert.equal(clamped.syntheticOwnship.speedKn, 25);
  assert.equal(clamped.syntheticOwnship.temperatureC, 5);
});

test("v1.2.0: multi-scenario session and archive replay pass hash verification end-to-end", () => {
  for (const scen of [FCV588_VUNGTAU_SHOAL_SCENARIO, FCV588_FISHING_GROUNDS_SCENARIO]) {
    let s = createSession(adapter, scen);
    for (const ev of [
      {kind: "down", control: "power"},
      {kind: "up", control: "power", durationMs: 100},
      {kind: "tick", steps: 4},
      {kind: "training-fixture", fixture: "navigation", enabled: true},
      {kind: "training-fixture", fixture: "virtualMounting", enabled: true},
      {kind: "tick", steps: 12},
      {kind: "press", control: "mark"},
    ]) {
      s = dispatch(s, adapter, ev, scen);
    }
    const env = createReplayEnvelope(s);
    assert.equal(env.scenarioId, scen.id);
    assert.equal(sessionHash(replay(adapter, scen, env)), sessionHash(s));

    // Exported pair decodes and scrubs cleanly via web archive importer & timeline
    const exported = buildFcv588ReplayExportFiles(s, "P23_LOWER_BOTTOM");
    const decoded = decodeFcv588ArchivePair(exported.envelopeText, exported.sidecarText);
    assert.equal(decoded.sessionHash, sessionHash(s));
    const timeline = createFcv588ArchiveTimeline(exported.envelopeText, exported.sidecarText);
    const finalStep = timeline.select(timeline.eventCount);
    assert.equal(finalStep.prefixSessionHash, sessionHash(s));

    // Sounder observation succeeds cleanly
    const obs = observeSounder(scen, advanceWorld(scen, s.worldState, 2), {columns: 40, rows: 80});
    assert.equal(obs.channels[50].length, 40 * 80);
    assert.equal(obs.channels[200].length, 40 * 80);
  }
});

test("v1.2.0: D15 realistic scenario generator UI stays strictly outside OEM device face", async () => {
  const [html, app, css] = await Promise.all([
    readFile(new URL("../web/index.html", import.meta.url), "utf8"),
    readFile(new URL("../web/app.mjs", import.meta.url), "utf8"),
    readFile(new URL("../web/styles.css", import.meta.url), "utf8"),
  ]);
  const split = html.split('<aside class="training-panel">');
  assert.equal(split.length, 2);
  assert.doesNotMatch(split[0], /fcv-scenario-select|scenario-generator-panel|btn-apply-custom-scenario/);
  assert.match(split[1], /id="fcv-scenario-select"/);
  assert.match(split[1], /id="btn-apply-realistic-bundle"/);
  assert.match(split[1], /id="btn-apply-custom-scenario"/);
  assert.match(split[1], /id="sim-depth-input"/);
  assert.match(split[1], /id="sim-sea-state"/);
  assert.match(app, /FCV588_SCENARIOS/);
  assert.match(app, /createCustomFcv588Scenario/);
  assert.match(app, /bottomClassificationAt/);
  assert.doesNotMatch(app, /innerHTML\s*=/);
  assert.match(css, /\.scenario-generator-panel/);
});
