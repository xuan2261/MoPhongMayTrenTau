#!/usr/bin/env node
/**
 * Tiered Opaque-Box E2E Test Runner for FURUNO FAR-2127 Marine Radar Simulator.
 * Zero third-party dependencies; supports --tier=1|2|3|4|all, --list, --filter, --json, --self-test, --help.
 */
import assert from "node:assert/strict";
import {existsSync, realpathSync} from "node:fs";
import {readdir} from "node:fs/promises";
import path from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_SUITE_DIR = path.join(REPO_ROOT, "test", "e2e-far2127");
const SUITE_FILE_RE = /^tier([1-4])-[a-z0-9-]+\.mjs$/;
const TEST_ID_RE = /^T([1-4])-\d{3,}$/;
const VALID_TIERS = new Set(["1", "2", "3", "4", "all"]);

export const ALL_FEATURE_IDS = Object.freeze(
  Array.from({length: 38}, (_, i) => `F${String(i + 1).padStart(2, "0")}`),
);
export const ALL_EDGE_CASE_IDS = Object.freeze(
  Array.from({length: 18}, (_, i) => `E${String(i + 1).padStart(2, "0")}`),
);

const FEATURE_SET = new Set(ALL_FEATURE_IDS);
const EDGE_CASE_SET = new Set(ALL_EDGE_CASE_IDS);

const USAGE = `Usage: node tools/run_far2127_e2e.mjs [options]

Options:
  --tier=1|2|3|4|all   Select tier to run or list (default: all)
  --list               List discovered E2E tests and F01-F38 / E01-E18 coverage without executing
  --filter=<substring> Case-insensitive match on id, suite, name, file, features, or edgeCases
  --json               Emit a single JSON document to stdout
  --self-test          Run 12-check E2E helper self-verification (independent of FAR-2127 code)
  -h, --help           Show this help message and exit 0
`;

export function parseArgs(argv = []) {
  const opts = {
    tier: "all",
    list: false,
    json: false,
    selfTest: false,
    filter: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--list") {
      opts.list = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--self-test") {
      opts.selfTest = true;
    } else if (arg.startsWith("--tier=")) {
      const val = arg.slice("--tier=".length);
      if (!VALID_TIERS.has(val)) {
        throw new Error(`Invalid --tier value: "${val}" (expected 1|2|3|4|all)`);
      }
      opts.tier = val;
    } else if (arg === "--tier") {
      const val = argv[++i];
      if (!val || !VALID_TIERS.has(val)) {
        throw new Error(`Invalid --tier value: "${val ?? ""}" (expected 1|2|3|4|all)`);
      }
      opts.tier = val;
    } else if (arg.startsWith("--filter=")) {
      const val = arg.slice("--filter=".length);
      if (!val.trim()) {
        throw new Error("Empty --filter value is not allowed");
      }
      opts.filter = val;
    } else if (arg === "--filter") {
      const val = argv[++i];
      if (!val || !val.trim()) {
        throw new Error("Empty --filter value is not allowed");
      }
      if (val.startsWith("-")) {
        throw new Error(`Missing value for --filter before flag "${val}" (use --filter=<value> for values starting with "-")`);
      }
      opts.filter = val;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
  }

  if (opts.selfTest && opts.list) {
    throw new Error("--self-test cannot be combined with --list");
  }
  return opts;
}

function normalizeValidatedTags(rawTags, allowedSet, kindLabel, file, testId) {
  if (rawTags === undefined) return [];
  if (!Array.isArray(rawTags)) {
    throw new Error(`Suite ${file} test ${testId} field "${kindLabel}" must be an array`);
  }
  const seen = new Set();
  const normalized = [];
  for (const raw of rawTags) {
    if (typeof raw !== "string" || !allowedSet.has(raw)) {
      throw new Error(`Suite ${file} test ${testId} contains invalid ${kindLabel} tag: "${String(raw)}"`);
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      normalized.push(raw);
    }
  }
  return normalized;
}

export async function discoverTests({suiteDir = DEFAULT_SUITE_DIR} = {}) {
  let entries;
  try {
    entries = await readdir(suiteDir, {withFileTypes: true});
  } catch (err) {
    if (err && typeof err === "object" && err.code === "ENOENT") {
      return [];
    }
    throw err;
  }

  const suiteFiles = entries
    .filter(e => e.isFile() && SUITE_FILE_RE.test(e.name))
    .map(e => {
      const match = e.name.match(SUITE_FILE_RE);
      return {
        file: e.name,
        absPath: path.join(suiteDir, e.name),
        filenameTier: Number(match[1]),
      };
    })
    .sort((a, b) => {
      if (a.filenameTier !== b.filenameTier) return a.filenameTier - b.filenameTier;
      return a.file < b.file ? -1 : a.file > b.file ? 1 : 0;
    });

  const allTests = [];
  const seenIds = new Set();

  for (const item of suiteFiles) {
    const mod = await import(pathToFileURL(item.absPath).href);
    if (mod.TIER !== item.filenameTier) {
      throw new Error(
        `Suite ${item.file} exports TIER=${String(mod.TIER)}, expected ${item.filenameTier}`,
      );
    }
    if (typeof mod.SUITE !== "string" || !mod.SUITE.trim()) {
      throw new Error(`Suite ${item.file} must export a non-empty string SUITE`);
    }
    if (!Array.isArray(mod.TESTS) || mod.TESTS.length === 0) {
      throw new Error(`Suite ${item.file} must export a non-empty array TESTS`);
    }

    for (let idx = 0; idx < mod.TESTS.length; idx++) {
      const t = mod.TESTS[idx];
      if (!t || typeof t !== "object") {
        throw new Error(`Suite ${item.file} TESTS[${idx}] must be an object`);
      }
      if (typeof t.id !== "string" || !t.id.trim()) {
        throw new Error(`Suite ${item.file} TESTS[${idx}] missing valid string id`);
      }
      const idMatch = t.id.match(TEST_ID_RE);
      if (!idMatch || Number(idMatch[1]) !== mod.TIER) {
        throw new Error(
          `Suite ${item.file} test id "${t.id}" must match ^T${mod.TIER}-\\d{3,}$`,
        );
      }
      if (seenIds.has(t.id)) {
        throw new Error(`Duplicate E2E test id "${t.id}" found in ${item.file}`);
      }
      seenIds.add(t.id);
      if (typeof t.name !== "string" || !t.name.trim()) {
        throw new Error(`Suite ${item.file} test ${t.id} missing valid string name`);
      }
      if (typeof t.run !== "function") {
        throw new Error(`Suite ${item.file} test ${t.id} missing function run(ctx)`);
      }
      const features = normalizeValidatedTags(t.features, FEATURE_SET, "features", item.file, t.id);
      const edgeCases = normalizeValidatedTags(t.edgeCases, EDGE_CASE_SET, "edgeCases", item.file, t.id);
      allTests.push({
        id: t.id,
        tier: mod.TIER,
        suite: mod.SUITE,
        file: item.file,
        name: t.name,
        features,
        edgeCases,
        timeoutMs: Number.isInteger(t.timeoutMs) && t.timeoutMs > 0 ? t.timeoutMs : (mod.TIER <= 2 ? 15000 : 45000),
        run: t.run,
      });
    }
  }

  return allTests;
}

function filterTests(tests, {tier = "all", filter = null} = {}) {
  let out = tests;
  if (tier !== "all") {
    const numTier = Number(tier);
    out = out.filter(t => t.tier === numTier);
  }
  if (filter) {
    const needle = filter.toLowerCase();
    out = out.filter(t =>
      t.id.toLowerCase().includes(needle)
      || t.suite.toLowerCase().includes(needle)
      || t.name.toLowerCase().includes(needle)
      || t.file.toLowerCase().includes(needle)
      || t.features.join(" ").toLowerCase().includes(needle)
      || t.edgeCases.join(" ").toLowerCase().includes(needle),
    );
  }
  return out;
}

function makeZeroMap(keys) {
  const out = {};
  for (const k of keys) out[k] = 0;
  return out;
}

function computeCoverageSummary(tests) {
  const tierCounts = {"1": 0, "2": 0, "3": 0, "4": 0};
  const featureCounts = makeZeroMap(ALL_FEATURE_IDS);
  const featureCountsByTier = {
    "1": makeZeroMap(ALL_FEATURE_IDS),
    "2": makeZeroMap(ALL_FEATURE_IDS),
    "3": makeZeroMap(ALL_FEATURE_IDS),
    "4": makeZeroMap(ALL_FEATURE_IDS),
  };
  const edgeCaseCounts = makeZeroMap(ALL_EDGE_CASE_IDS);

  for (const t of tests) {
    const tierKey = String(t.tier);
    tierCounts[tierKey] = (tierCounts[tierKey] ?? 0) + 1;
    for (const f of t.features) {
      featureCounts[f] = (featureCounts[f] ?? 0) + 1;
      if (featureCountsByTier[tierKey]) {
        featureCountsByTier[tierKey][f] = (featureCountsByTier[tierKey][f] ?? 0) + 1;
      }
    }
    for (const e of t.edgeCases) {
      edgeCaseCounts[e] = (edgeCaseCounts[e] ?? 0) + 1;
    }
  }

  const missingFeatures = ALL_FEATURE_IDS.filter(f => featureCounts[f] === 0);
  const missingEdgeCases = ALL_EDGE_CASE_IDS.filter(e => edgeCaseCounts[e] === 0);

  return {
    tierCounts,
    featureCounts,
    featureCountsByTier,
    edgeCaseCounts,
    missingFeatures,
    missingEdgeCases,
  };
}

async function runWithTimeout(fn, ctx, timeoutMs) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`Test ${ctx.id} timed out after ${timeoutMs}ms`);
      err.code = "E2E_TIMEOUT";
      reject(err);
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
  });
  try {
    return await Promise.race([Promise.resolve().then(() => fn(ctx)), timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

export async function runE2eSuite({
  suiteDir = DEFAULT_SUITE_DIR,
  tier = "all",
  filter = null,
  discoveredTests = null,
} = {}) {
  const discovered = Array.isArray(discoveredTests) ? discoveredTests : await discoverTests({suiteDir});
  const selected = filterTests(discovered, {tier, filter});
  const coverage = computeCoverageSummary(selected);
  const tiersSummary = {
    "1": {total: 0, passed: 0, failed: 0, durationMs: 0},
    "2": {total: 0, passed: 0, failed: 0, durationMs: 0},
    "3": {total: 0, passed: 0, failed: 0, durationMs: 0},
    "4": {total: 0, passed: 0, failed: 0, durationMs: 0},
  };
  const results = [];
  const suiteStart = Date.now();

  for (const testCase of selected) {
    const t0 = Date.now();
    const ctx = Object.freeze({
      id: testCase.id,
      tier: testCase.tier,
      suite: testCase.suite,
      file: testCase.file,
      repoRoot: REPO_ROOT,
    });
    let status = "PASS";
    let errorCode = null;
    let errorMessage = null;
    try {
      await runWithTimeout(testCase.run, ctx, testCase.timeoutMs);
    } catch (err) {
      status = "FAIL";
      errorCode = err && typeof err === "object" && "code" in err && err.code ? String(err.code) : "E2E_ASSERTION_FAILED";
      errorMessage = err instanceof Error ? err.message : String(err);
    }
    const durationMs = Date.now() - t0;
    const tierBucket = tiersSummary[String(testCase.tier)];
    tierBucket.total += 1;
    tierBucket.durationMs += durationMs;
    if (status === "PASS") tierBucket.passed += 1;
    else tierBucket.failed += 1;

    results.push({
      id: testCase.id,
      tier: testCase.tier,
      suite: testCase.suite,
      file: testCase.file,
      name: testCase.name,
      features: testCase.features,
      edgeCases: testCase.edgeCases,
      status,
      durationMs,
      errorCode,
      error: errorMessage,
    });
  }

  const total = results.length;
  const passed = results.filter(r => r.status === "PASS").length;
  const failed = total - passed;
  const durationMs = Date.now() - suiteStart;

  return {
    mode: "run",
    device: "FURUNO FAR-2127",
    tier,
    filter,
    total,
    passed,
    failed,
    durationMs,
    tierCounts: coverage.tierCounts,
    tiers: tiersSummary,
    featureCounts: coverage.featureCounts,
    edgeCaseCounts: coverage.edgeCaseCounts,
    results,
  };
}

/**
 * 12-check E2E infrastructure self-verification suite (ST-01..ST-12).
 * Exercises all 5 helpers, live ephemeral loopback server, live Headless Chrome CDP
 * with simulated 107-char TMPDIR, and all 12 independent analytical oracle ground-truth cases.
 */
export async function runSelfTest() {
  const [
    loaderMod,
    driverMod,
    serverMod,
    cdpMod,
    oracleMod,
  ] = await Promise.all([
    import("../test/e2e-far2127/helpers/module-loader.mjs"),
    import("../test/e2e-far2127/helpers/session-driver.mjs"),
    import("../test/e2e-far2127/helpers/loopback-server.mjs"),
    import("../test/e2e-far2127/helpers/cdp-browser.mjs"),
    import("../test/e2e-far2127/helpers/signal-oracle.mjs"),
  ]);

  const checkDefs = [
    {
      id: "ST-01",
      helper: "module-loader",
      name: "resolveWorkspacePath rejects path traversal and null bytes with E2E_MISSING_FILE",
      timeoutMs: 10000,
      async run() {
        assert.throws(
          () => loaderMod.resolveWorkspacePath("../outside.mjs"),
          err => err instanceof loaderMod.E2eTargetError && err.code === "E2E_MISSING_FILE",
        );
        assert.throws(
          () => loaderMod.resolveWorkspacePath("src/core/protocol.mjs\0evil"),
          err => err instanceof loaderMod.E2eTargetError && err.code === "E2E_MISSING_FILE",
        );
        assert.throws(
          () => loaderMod.resolveWorkspacePath(""),
          err => err instanceof loaderMod.E2eTargetError && err.code === "E2E_MISSING_FILE",
        );
        const valid = loaderMod.resolveWorkspacePath("src/core/protocol.mjs");
        assert.equal(loaderMod.isInsideRoot(loaderMod.REPO_ROOT, valid), true);
      },
    },
    {
      id: "ST-02",
      helper: "module-loader",
      name: "loadFarModule fails closed with E2E_MISSING_MODULE and E2E_MISSING_EXPORT",
      timeoutMs: 10000,
      async run() {
        await assert.rejects(
          () => loaderMod.loadFarModule("src/devices/far2127/__nonexistent_e2e_selftest__.mjs", ["FOO"]),
          err => err instanceof loaderMod.E2eTargetError && err.code === "E2E_MISSING_MODULE",
        );
        await assert.rejects(
          () => loaderMod.loadFarModule("src/core/protocol.mjs", ["NONEXISTENT_EXPORT_XYZ"]),
          err => err instanceof loaderMod.E2eTargetError && err.code === "E2E_MISSING_EXPORT",
        );
      },
    },
    {
      id: "ST-03",
      helper: "module-loader",
      name: "All 7 core and peer-device lazy loaders resolve with expected contract versions and IDs",
      timeoutMs: 10000,
      async run() {
        const proto = await loaderMod.loadCoreProtocol();
        const sess = await loaderMod.loadCoreSession();
        const scen = await loaderMod.loadCoreScenario();
        const world = await loaderMod.loadCoreMaritimeWorld();
        const rt = await loaderMod.loadCoreDeviceRuntime();
        const fcv = await loaderMod.loadFcv588Adapter();
        const mdc = await loaderMod.loadMdc2060Adapter();

        assert.equal(proto.CORE_CONTRACT_VERSION, "f1-core-7");
        assert.equal(proto.EVENT_SCHEMA_VERSION, 5);
        assert.equal(proto.REPLAY_ENVELOPE_VERSION, 7);
        assert.equal(typeof sess.createSession, "function");
        assert.equal(typeof scen.streamSeed, "function");
        assert.equal(world.MARITIME_WORLD_VERSION, "maritime-2d-world-v1");
        assert.equal(world.NMEA_BUS_CONTRACT_VERSION, "nmea0183-bridge-bus-v1");
        assert.equal(rt.BRIDGE_RUNTIME_VERSION, 1);
        assert.equal(fcv.FCV588_ADAPTER.id, "furuno.fcv588.cv588e");
        assert.equal(mdc.MDC2060_ADAPTER.id, "koden.mdc2060.mrd104");
      },
    },
    {
      id: "ST-04",
      helper: "session-driver",
      name: "assertCanonicalJsonValue rejects non-JSON/non-canonical values (including -0) and assertDeepFrozen verifies deepCloneFreeze",
      timeoutMs: 10000,
      async run() {
        driverMod.assertCanonicalJsonValue({
          ok: true,
          count: 42,
          zero: 0,
          label: "FAR-2127",
          nested: [null, 1.5, {a: "b"}],
        });

        const cyclic = {name: "cycle"};
        cyclic.self = cyclic;

        const invalidSamples = [
          {v: NaN},
          {v: Infinity},
          {v: -Infinity},
          {v: -0},
          {v: undefined},
          {v: new Map()},
          {v: new Set()},
          {v: new Uint8Array(4)},
          {v: new Date()},
          cyclic,
        ];
        for (const bad of invalidSamples) {
          assert.throws(() => driverMod.assertCanonicalJsonValue(bad));
        }

        const frozen = driverMod.deepCloneFreeze({radar: {rangeNm: 6, tags: ["S1", "M2"]}});
        driverMod.assertDeepFrozen(frozen, "frozenSample");
      },
    },
    {
      id: "ST-05",
      helper: "session-driver",
      name: "Live bridge & single drivers round-trip FCV-588 + MDC-2060 with bit-identical replay and screen-box center lookup",
      timeoutMs: 15000,
      async run() {
        const bridgeDriver = driverMod.createFarBridgeDriver({
          adapters: [driverMod.FCV588_ADAPTER, driverMod.MDC2060_ADAPTER],
          scenario: driverMod.DEFAULT_BRIDGE_WORLD_SCENARIO,
          targetId: driverMod.MDC2060_ADAPTER.id,
        });
        bridgeDriver.tick(25);
        bridgeDriver.uiTick(1000, driverMod.MDC2060_ADAPTER.id);
        bridgeDriver.assertCanonicalState(driverMod.FCV588_ADAPTER.id);
        bridgeDriver.assertCanonicalState(driverMod.MDC2060_ADAPTER.id);
        const bridgeReplay = bridgeDriver.verifyReplay();
        assert.equal(bridgeReplay.hash, bridgeDriver.hash());
        assert.equal(bridgeDriver.world().simTick, 25);

        const singleDriver = driverMod.createFarSingleDriver({
          adapter: driverMod.FCV588_ADAPTER,
          scenario: driverMod.DEFAULT_BRIDGE_WORLD_SCENARIO,
        });
        singleDriver.tick(5);
        singleDriver.assertCanonicalState();
        const singleReplay = singleDriver.verifyReplay();
        assert.equal(singleReplay.hash, singleDriver.hash());

        // Test findScreenBoxCenter on both Array and Object map schemas
        const boxArray = [{id: "tx_stby", x: 10, y: 20, w: 100, h: 40}];
        const boxMap = {tx_stby: {x: 10, y: 20, width: 100, height: 40}};
        const cArr = driverMod.findScreenBoxCenter("tx_stby", boxArray);
        const cMap = driverMod.findScreenBoxCenter("tx_stby", boxMap);
        assert.equal(cArr.x, 60);
        assert.equal(cArr.y, 40);
        assert.deepEqual(cArr, cMap);
      },
    },
    {
      id: "ST-06",
      helper: "loopback-server",
      name: "findFreeLoopbackPort allocates valid ephemeral ports in 1024..65535 avoiding hardcoded 4173/4197",
      timeoutMs: 10000,
      async run() {
        const ports = [
          await serverMod.findFreeLoopbackPort(),
          await serverMod.findFreeLoopbackPort(),
          await serverMod.findFreeLoopbackPort(),
        ];
        for (const p of ports) {
          assert.ok(Number.isInteger(p) && p >= 1024 && p <= 65535, `Invalid ephemeral port: ${p}`);
          assert.notEqual(p, 4173, "Must not bind hardcoded default port 4173");
          assert.notEqual(p, 4197, "Must not bind legacy collision port 4197");
        }
      },
    },
    {
      id: "ST-07",
      helper: "loopback-server",
      name: "Live withLoopbackServer serves / with HTTP 200, strict CSP, nosniff, 404 on unknown route, and closes socket on exit",
      timeoutMs: 15000,
      async run() {
        let closedOrigin = null;
        await serverMod.withLoopbackServer(async srv => {
          closedOrigin = srv.origin;
          const ok = await srv.assertStrictSecurityHeaders("/");
          assert.equal(ok.status, 200);
          assert.ok(ok.text.length > 0);
          const missing = await srv.fetchPath("/__nonexistent_far2127_selftest_route__");
          assert.equal(missing.status, 404);
          await missing.arrayBuffer();
        });
        assert.ok(closedOrigin);
        await assert.rejects(() => fetch(`${closedOrigin}/`, {signal: AbortSignal.timeout(1500)}));
      },
    },
    {
      id: "ST-08",
      helper: "cdp-browser",
      name: "sanitizeChromeEnv overrides >60-byte UTF-8 TMPDIR (incl. Vietnamese multi-byte paths) on Linux while preserving short TMPDIR",
      timeoutMs: 10000,
      async run() {
        assert.equal(cdpMod.MAX_SAFE_TMPDIR_LEN, 60, "MAX_SAFE_TMPDIR_LEN must be 60 UTF-8 bytes");
        const longTmp = "/tmp/" + "a".repeat(90); // 95 UTF-8 bytes > 60
        assert.ok(Buffer.byteLength(longTmp, "utf8") > cdpMod.MAX_SAFE_TMPDIR_LEN);
        const inputEnv = {TMPDIR: longTmp, TMP: longTmp, TEMP: "/tmp/ok", KEEP: "1"};
        const sanitized = cdpMod.sanitizeChromeEnv(inputEnv, "linux");
        assert.equal(inputEnv.TMPDIR, longTmp, "sanitizeChromeEnv must not mutate input env");
        assert.ok(
          sanitized.TMPDIR === undefined || Buffer.byteLength(sanitized.TMPDIR, "utf8") <= cdpMod.MAX_SAFE_TMPDIR_LEN,
          `TMPDIR must be shortened or removed, got ${sanitized.TMPDIR}`,
        );
        assert.equal(sanitized.TEMP, "/tmp/ok", "Short TEMP must be preserved");
        assert.equal(sanitized.KEEP, "1");

        // Regression: Vietnamese multi-byte UTF-8 path (44 chars <= 60, but 78 UTF-8 bytes > 60)
        const expectedSafeTmp = existsSync("/tmp") ? "/tmp" : undefined;
        const vnTmp = "/tmp/teamwork_probe.ED9kT7/" + "ế".repeat(17);
        assert.equal(vnTmp.length, 44);
        assert.equal(Buffer.byteLength(vnTmp, "utf8"), 78);
        const vnSanitized = cdpMod.sanitizeChromeEnv({TMPDIR: vnTmp}, "linux");
        assert.equal(
          vnSanitized.TMPDIR,
          expectedSafeTmp,
          `Multi-byte UTF-8 TMPDIR > 60 bytes must be sanitized to ${String(expectedSafeTmp)}`,
        );

        // Exact 60-byte vs 61-byte boundary
        const exact60 = "/tmp/" + "b".repeat(55);
        const over61 = "/tmp/" + "b".repeat(56);
        assert.equal(Buffer.byteLength(exact60, "utf8"), 60);
        assert.equal(Buffer.byteLength(over61, "utf8"), 61);
        assert.equal(cdpMod.sanitizeChromeEnv({TMPDIR: exact60}, "linux").TMPDIR, exact60);
        assert.equal(cdpMod.sanitizeChromeEnv({TMPDIR: over61}, "linux").TMPDIR, expectedSafeTmp);

        const shortInput = {TMPDIR: "/tmp/short"};
        const shortSanitized = cdpMod.sanitizeChromeEnv(shortInput, "linux");
        assert.equal(shortSanitized.TMPDIR, "/tmp/short");

        const tempRoot = cdpMod.resolveShortCdpTempRoot("linux");
        if (existsSync("/tmp")) {
          const sampleSocket = path.posix.join(tempRoot, "f2127_cdp_AbCdEf", "SingletonSocket");
          assert.ok(
            Buffer.byteLength(sampleSocket, "utf8") < 60,
            `Sample SingletonSocket path too long (${Buffer.byteLength(sampleSocket, "utf8")} bytes): ${sampleSocket}`,
          );
        } else {
          assert.ok(typeof tempRoot === "string" && tempRoot.length > 0 && existsSync(tempRoot));
        }
      },
    },
    {
      id: "ST-09",
      helper: "cdp-browser",
      name: "Live Headless Chrome CDP launches cleanly with simulated 107-char TMPDIR and passes SXGA 1280x1024 Canvas pixel oracle",
      timeoutMs: 45000,
      async run() {
        const simulatedLongTmp = "/tmp/" + "x".repeat(102); // 107 chars > 65
        assert.equal(simulatedLongTmp.length, 107);
        await serverMod.withLoopbackServer(async srv => {
          await cdpMod.withCdpHttpPage(
            srv.url("/"),
            async page => {
              const dims = await page.evaluate("({ w: window.innerWidth, h: window.innerHeight })");
              assert.equal(dims.w, 1440, `Expected viewport width 1440, got ${dims.w}`);
              assert.equal(dims.h, 960, `Expected viewport height 960, got ${dims.h}`);
              await page.setEmulatedMedia({
                features: [{name: "prefers-reduced-motion", value: "reduce"}],
              });
              await page.waitForPaintSettle(2);
              page.assertNoErrors("ST-09 live loopback /");

              // Inject a synthetic 1280x1024 SXGA canvas to verify CANVAS_PIXEL_ORACLE_EXPR end-to-end in live Chrome
              await page.evaluate(`(() => {
                const c = document.createElement("canvas");
                c.id = "__far2127_selftest_canvas";
                c.width = 1280;
                c.height = 1024;
                const ctx = c.getContext("2d");
                ctx.fillStyle = "#08121e";
                ctx.fillRect(0, 0, 1280, 1024);
                ctx.strokeStyle = "#f2d64b";
                ctx.lineWidth = 4;
                ctx.beginPath();
                ctx.arc(500, 512, 320, 0, Math.PI * 2);
                ctx.stroke();
                ctx.fillStyle = "#2ee66b";
                ctx.fillRect(460, 480, 80, 64);
                ctx.fillStyle = "#52c4ff";
                ctx.fillRect(960, 40, 280, 120);
                document.body.appendChild(c);
                return true;
              })()`);

              const snap1 = await page.inspectCanvas("#__far2127_selftest_canvas");
              assert.ok(snap1, "inspectCanvas must return pixel oracle object");
              assert.equal(snap1.width, 1280);
              assert.equal(snap1.height, 1024);
              assert.ok(snap1.uniqueColors >= 3, `Expected >= 3 uniqueColors, got ${snap1.uniqueColors}`);
              assert.ok(snap1.ppiCircleNonBg > 100, `Expected ppiCircleNonBg > 100, got ${snap1.ppiCircleNonBg}`);
              assert.ok(snap1.sidebarNonBg > 100, `Expected sidebarNonBg > 100, got ${snap1.sidebarNonBg}`);

              const snap2 = await page.inspectCanvas("#__far2127_selftest_canvas");
              assert.equal(snap2.frameHash, snap1.frameHash, "Unchanged canvas must yield deterministic frameHash");

              // Paint a new target echo covering multiple 16x16 hash lattice points inside the PPI circle
              await page.evaluate(`(() => {
                const c = document.getElementById("__far2127_selftest_canvas");
                const ctx = c.getContext("2d");
                ctx.fillStyle = "#ff4433";
                ctx.fillRect(480, 288, 64, 64);
                return true;
              })()`);
              const snap3 = await page.inspectCanvas("#__far2127_selftest_canvas");
              assert.notEqual(snap3.frameHash, snap1.frameHash, "Drawing new target echo must change frameHash");
              page.assertNoErrors("ST-09 post-canvas");
            },
            {env: {...process.env, TMPDIR: simulatedLongTmp}},
          );
        });
      },
    },
    {
      id: "ST-10",
      helper: "signal-oracle",
      name: "Independent signal-oracle passes all 12 ground-truth cases plus North wrap sectorEnergy, multi-landmass 4/3-Earth shadow, and GeoJSON [lon,lat]",
      timeoutMs: 15000,
      async run() {
        const res = oracleMod.runSignalOracleSelfTest();
        assert.equal(res.total, 12);
        assert.equal(res.passed, 12);
        assert.equal(res.failed, 0);

        // Verify antenna gain ordering XN24AF > XN20AF > XN12AF explicitly
        const snr12 = oracleMod.computeRadarSnrDb({rangeNm: 3, rcsSqm: 100, pulseUs: 0.3, antennaType: "XN12AF"});
        const snr20 = oracleMod.computeRadarSnrDb({rangeNm: 3, rcsSqm: 100, pulseUs: 0.3, antennaType: "XN20AF"});
        const snr24 = oracleMod.computeRadarSnrDb({rangeNm: 3, rcsSqm: 100, pulseUs: 0.3, antennaType: "XN24AF"});
        assert.ok(snr24 > snr20 && snr20 > snr12, `Expected XN24AF (${snr24}) > XN20AF (${snr20}) > XN12AF (${snr12})`);

        // Regression: sectorEnergy North wrap-around (350..10 and 359.5..0.5)
        const wrapGrid = new Uint8Array(360 * 200);
        for (const az of [355, 359, 0, 5]) {
          for (let b = 50; b <= 54; b++) wrapGrid[az * 200 + b] = 200;
        }
        const seWrap = oracleMod.sectorEnergy(wrapGrid, 350, 10, 50, 54, 200);
        const seSigned = oracleMod.sectorEnergy(wrapGrid, -10, 10, 50, 54, 200);
        assert.deepEqual(seWrap, seSigned, "sectorEnergy(350..10) must equal sectorEnergy(-10..10)");
        assert.equal(seWrap.cells, 21 * 5);
        assert.equal(seWrap.sum, 4000);
        assert.equal(seWrap.peak, 200);
        const seFrac = oracleMod.sectorEnergy(wrapGrid, 359.5, 0.5, 50, 54, 200);
        assert.equal(seFrac.cells, 2 * 5);
        assert.equal(seFrac.sum, 2000);
        const seNegMulti = oracleMod.sectorEnergy(wrapGrid, -370, 10, 50, 54, 200);
        assert.deepEqual(seNegMulti, seWrap, "sectorEnergy(-370..10) must equal sectorEnergy(350..10) without double-counting");
        assert.equal(seNegMulti.cells, 105);
        assert.equal(seNegMulti.sum, 4000);
        const seOver360 = oracleMod.sectorEnergy(wrapGrid, 0, 360, 50, 54, 200);
        assert.ok(seOver360.cells <= 1800, `sectorEnergy(0..360) must not double-count bin 0, got cells=${seOver360.cells}`);
        assert.equal(seOver360.cells, 5);
        assert.equal(seOver360.sum, 1000);
        assert.deepEqual(
          oracleMod.sectorEnergy(wrapGrid, 0, 370, 50, 54, 200),
          oracleMod.sectorEnergy(wrapGrid, 0, 10, 50, 54, 200),
          "sectorEnergy(0..370) must equal sectorEnergy(0..10) without double-counting",
        );
        assert.throws(() => oracleMod.sectorEnergy(wrapGrid, 0, Infinity, 50, 54, 200), RangeError);
        assert.throws(() => oracleMod.sectorEnergy(wrapGrid, -Infinity, 10, 50, 54, 200), RangeError);
        assert.throws(() => oracleMod.sectorEnergy(wrapGrid, NaN, 10, 50, 54, 200), RangeError);
        assert.throws(() => oracleMod.sectorEnergy(wrapGrid, 0, 10, 0, Infinity, 200), RangeError);
        assert.throws(() => oracleMod.sectorEnergy(wrapGrid, 0, 10, NaN, 54, 200), RangeError);

        // Regression: multi-landmass 4/3-Earth elevation shadowing (low sandbar in front of tall mountain)
        const lowSandbar = {
          id: "low-sandbar",
          elevationM: 2,
          polygon: [{xNm: -1, yNm: 1.0}, {xNm: 1, yNm: 1.0}, {xNm: 1, yNm: 1.2}, {xNm: -1, yNm: 1.2}],
        };
        const tallMountain = {
          id: "tall-mountain",
          elevationM: 500,
          polygon: [{xNm: -1, yNm: 2.0}, {xNm: 1, yNm: 2.0}, {xNm: 1, yNm: 2.5}, {xNm: -1, yNm: 2.5}],
        };
        const multiElev = oracleMod.isPointTerrainShadowed({
          ownship: {lat: 10.5, lon: 106.75},
          target: {dxNm: 0, dyNm: 4.0},
          landmasses: [lowSandbar, tallMountain],
          antennaHeightM: 15,
          targetHeightM: 15,
          useElevationCheck: true,
        });
        assert.equal(multiElev.shadowed, true, "Tall mountain behind low sandbar must shadow target under 4/3-Earth check");
        assert.ok(Math.abs(multiElev.blockRangeNm - 2.0) < 1e-6, `Expected blockRangeNm=2.0, got ${multiElev.blockRangeNm}`);

        // Regression: GeoJSON [lon, lat] adapted landmass parity with isPointTerrainShadowed
        const geoJsonTemplate = {
          elevationM: 45,
          coordinates: [[106.78, 10.52], [106.80, 10.52], [106.80, 10.54], [106.78, 10.54]],
        };
        const adaptedGeo = oracleMod.buildAdaptedIslandLandmass(geoJsonTemplate, 10.5, 106.75);
        assert.equal(adaptedGeo.vertexOrder, "lonlat");
        const geoShadow = oracleMod.isPointTerrainShadowed({
          ownship: {lat: 10.5, lon: 106.75},
          target: {bearingDeg: 45, rangeNm: 3.0},
          landmasses: [adaptedGeo],
        });
        assert.equal(geoShadow.shadowed, true, "GeoJSON [lon, lat] adapted landmass must shadow bearing 45°");
      },
    },
    {
      id: "ST-11",
      helper: "signal-oracle",
      name: "computeEncounterKinematics agrees with core computeTargetEncounter and Trial Maneuver raises collision CPA > 1.5 NM",
      timeoutMs: 10000,
      async run() {
        const world = driverMod.initialMaritimeWorldState(driverMod.DEFAULT_BRIDGE_WORLD_SCENARIO);
        for (const tgt of world.targets) {
          const coreEnc = driverMod.computeTargetEncounter(world.ownship, tgt);
          const oracleEnc = oracleMod.computeOracleEncounter(world.ownship, tgt);
          assert.ok(
            Math.abs(oracleEnc.cpaNm - coreEnc.cpaNm) < 0.005,
            `CPA mismatch for ${tgt.name}: oracle=${oracleEnc.cpaNm}, core=${coreEnc.cpaNm}`,
          );
          assert.ok(
            Math.abs(oracleEnc.tcpaMin - coreEnc.tcpaMin) < 0.02,
            `TCPA mismatch for ${tgt.name}: oracle=${oracleEnc.tcpaMin}, core=${coreEnc.tcpaMin}`,
          );
        }

        // Exact analytic crossing check: bctMin = 12.0, bcrNm = 2.0
        // Own heading North 10 kn; target at (2, 4) heading West 10 kn -> crosses heading line at t=2/10 hr = 12 min,
        // at which time ownship is at (0, 2) and target is at (0, 4) -> bcrNm = 2.0 NM ahead!
        const cross = oracleMod.computeEncounterKinematics(
          {cogDeg: 0, hdgDeg: 0, sogKn: 10},
          {dxNm: 2, dyNm: 4, cogDeg: 270, sogKn: 10},
        );
        assert.ok(Math.abs(cross.bctMin - 12.0) < 1e-6, `Expected bctMin=12.0, got ${cross.bctMin}`);
        assert.ok(Math.abs(cross.bcrNm - 2.0) < 1e-6, `Expected bcrNm=2.0, got ${cross.bcrNm}`);

        // Trial maneuver raises head-on 0.0 NM collision CPA to > 1.5 NM; dynamic converges to static
        const own = {cogDeg: 0, hdgDeg: 0, sogKn: 12};
        const tgt = {dxNm: 0, dyNm: 6, cogDeg: 180, sogKn: 12};
        assert.equal(oracleMod.computeEncounterKinematics(own, tgt).cpaNm, 0);
        const st = oracleMod.predictStaticTrialManeuver(own, tgt, {trialCourseDeg: 45, trialSpeedKn: 12, delayMin: 3});
        const dynSlow = oracleMod.predictDynamicTrialManeuver(own, tgt, {
          trialCourseDeg: 45,
          trialSpeedKn: 12,
          delayMin: 3,
          turnRateDegPerSec: 1.0,
        });
        const dynFast = oracleMod.predictDynamicTrialManeuver(own, tgt, {
          trialCourseDeg: 45,
          trialSpeedKn: 12,
          delayMin: 3,
          turnRateDegPerSec: 100,
        });
        assert.ok(st.trialCpaNm > 1.5, `Static trial CPA should be > 1.5 NM, got ${st.trialCpaNm}`);
        assert.ok(dynSlow.trialCpaNm > 1.5, `Dynamic trial CPA should be > 1.5 NM, got ${dynSlow.trialCpaNm}`);
        assert.ok(
          Math.abs(dynFast.trialCpaNm - st.trialCpaNm) < Math.abs(dynSlow.trialCpaNm - st.trialCpaNm),
          "Faster dynamic turn rate must converge toward Static Trial CPA",
        );
      },
    },
    {
      id: "ST-12",
      helper: "signal-oracle+runner",
      name: "NMEA validator rejects whitespace/hex/RARSD-garbage/embedded-$, fractional pointer chunks stay <=500, and parseArgs rejects invalid CLI inputs",
      timeoutMs: 10000,
      async run() {
        const coreSentences = [
          driverMod.formatNmeaSentence("RATTM", ["02", "3.45", "112.5", "T", "11.0", "290.0", "T", "0.42", "14.5", "N", "VESSEL02", "T", "", "120000.00", "A"]),
          driverMod.formatNmeaSentence("RAOSD", ["089.0", "A", "090.0", "P", "7.0", "P", "0.0", "0.0", "N"]),
          driverMod.formatNmeaSentence("RARSD", ["0.00", "0.0", "1.50", "045.0", "0.00", "0.0", "3.00", "090.0", "2.50", "060.0", "12.0", "N", "N"]),
          driverMod.formatNmeaSentence("RAALR", ["120001.00", "002", "A", "V", "GUARD ZONE 1"]),
        ];
        for (const s of coreSentences) {
          const v = oracleMod.parseAndValidateFar2127Nmea(s);
          assert.equal(v.valid, true, `Valid $RA* sentence rejected: ${s} (${v.reason})`);
          driverMod.assertValidNmeaSentence(s);
          // Tamper 1 char inside payload
          const tampered = s.replace(",0", ",9");
          if (tampered !== s) {
            assert.equal(oracleMod.validateNmeaChecksum(tampered).valid, false, "1-char tampered NMEA must fail");
          }
        }

        // Regression: NMEA whitespace "   ", hex "0x01", RARSD garbage, and embedded "$" rejection
        const wsTtm = driverMod.formatNmeaSentence("RATTM", ["   ", "   ", "   ", "T", "   ", "   ", "T", "   ", "   ", "N", "TARGET01", "T", "", "000000.00", "M"]);
        assert.equal(oracleMod.parseAndValidateFar2127Nmea(wsTtm).valid, false, "Whitespace numeric fields must be rejected");
        const hexTtm = driverMod.formatNmeaSentence("RATTM", ["0x01", "0x05", "053.1", "T", "10.0", "270.0", "T", "0.71", "27.0", "N", "TARGET01", "T", "", "000000.00", "M"]);
        assert.equal(oracleMod.parseAndValidateFar2127Nmea(hexTtm).valid, false, "Hex numeric fields must be rejected");
        const badRsd = driverMod.formatNmeaSentence("RARSD", ["GARBAGE", "NOTNUM", "BAD", "DATA", "X", "Y", "Z", "Q", "W", "E", "6.0", "N", "H"]);
        assert.equal(oracleMod.parseAndValidateFar2127Nmea(badRsd).valid, false, "RARSD garbage fields f[0..9] must be rejected");
        const injectedOsd = driverMod.formatNmeaSentence("RAOSD", ["090.0$INJECT", "A", "090.0", "W", "12.0", "W", "0.0", "0.0", "N"]);
        assert.throws(() => driverMod.assertValidNmeaSentence(injectedOsd), "Embedded $ in NMEA body must be rejected");
        const wsAlr = driverMod.formatNmeaSentence("RAALR", ["   ", "   ", "A", "V", "TEST"]);
        assert.equal(oracleMod.parseAndValidateFar2127Nmea(wsAlr).valid, false, "Whitespace-only RAALR f[0]/f[1] must be rejected");
        const wsAlrIdOnly = driverMod.formatNmeaSentence("RAALR", ["120001.00", "   ", "A", "V", "TEST"]);
        assert.equal(oracleMod.parseAndValidateFar2127Nmea(wsAlrIdOnly).valid, false, "Whitespace-only RAALR alarm ID f[1] must be rejected");
        const wsAlrTsOnly = driverMod.formatNmeaSentence("RAALR", ["   ", "002", "A", "V", "TEST"]);
        assert.equal(oracleMod.parseAndValidateFar2127Nmea(wsAlrTsOnly).valid, false, "Whitespace-only RAALR timestamp f[0] must be rejected");

        // Regression: fractional pointer(999.5, 0) chunk safety & fail-closed driver args + getTrailInfo fallback
        const ptrDriver = driverMod.createFarSingleDriver({
          adapter: driverMod.MDC2060_ADAPTER,
          scenario: driverMod.DEFAULT_BRIDGE_WORLD_SCENARIO,
        });
        ptrDriver.pointer(999.5, 0, "ppi_cursor");
        ptrDriver.pointer(1499.9, -999.5, "ppi_cursor");
        ptrDriver.tick(0);
        ptrDriver.uiTick(0);
        assert.throws(() => ptrDriver.tick(-1), RangeError);
        assert.throws(() => ptrDriver.tick(NaN), RangeError);
        assert.throws(() => ptrDriver.tick(1.5), RangeError);
        assert.throws(() => ptrDriver.uiTick(-100), RangeError);
        assert.throws(() => ptrDriver.uiTick(NaN), RangeError);
        assert.throws(() => ptrDriver.rotate("gain", 0), RangeError);
        assert.throws(() => ptrDriver.rotate("gain", NaN), RangeError);
        assert.equal(driverMod.getTrailInfo({trailTime: "6m"}).active, true);
        assert.equal(driverMod.getTrailInfo({trailTime: "OFF"}).active, false);

        // CLI argument validation checks
        assert.throws(() => parseArgs(["--tier=5"]));
        assert.throws(() => parseArgs(["--filter="]));
        assert.throws(() => parseArgs(["--filter", "--json"]));
        assert.throws(() => parseArgs(["--unknown-flag"]));
        assert.throws(() => parseArgs(["--list", "--self-test"]));
        const parsed = parseArgs(["--tier=2", "--filter=F29", "--json"]);
        assert.deepEqual(parsed, {
          tier: "2",
          list: false,
          json: true,
          selfTest: false,
          filter: "F29",
          help: false,
        });
      },
    },
  ];

  const checks = [];
  const startAll = Date.now();

  for (const def of checkDefs) {
    const t0 = Date.now();
    let status = "PASS";
    let errorCode = null;
    let errorMessage = null;
    try {
      await runWithTimeout(def.run, {id: def.id}, def.timeoutMs);
    } catch (err) {
      status = "FAIL";
      errorCode = err && typeof err === "object" && "code" in err && err.code ? String(err.code) : "E2E_SELFTEST_FAILED";
      errorMessage = err instanceof Error ? err.message : String(err);
    }
    checks.push({
      id: def.id,
      helper: def.helper,
      name: def.name,
      status,
      durationMs: Date.now() - t0,
      errorCode,
      error: errorMessage,
    });
  }

  const total = checks.length;
  const passed = checks.filter(c => c.status === "PASS").length;
  const failed = total - passed;

  return {
    mode: "self-test",
    device: "FURUNO FAR-2127",
    total,
    passed,
    failed,
    durationMs: Date.now() - startAll,
    checks,
  };
}

export async function runCli(argv = process.argv.slice(2), {
  suiteDir = DEFAULT_SUITE_DIR,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`);
    return 1;
  }

  if (opts.help) {
    stdout.write(USAGE);
    return 0;
  }

  if (opts.selfTest) {
    const report = await runSelfTest();
    if (opts.json) {
      stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      stdout.write(`FURUNO FAR-2127 E2E Infrastructure Self-Test (${report.total} checks)\n`);
      for (const c of report.checks) {
        const suffix = c.status === "FAIL" ? ` [${c.errorCode}] ${c.error}` : "";
        stdout.write(`  [${c.status}] ${c.id} (${c.helper}, ${c.durationMs}ms) ${c.name}${suffix}\n`);
      }
      stdout.write(`Self-Test Overall: ${report.passed}/${report.total} passed, ${report.failed} failed (${report.durationMs}ms)\n`);
    }
    return report.total > 0 && report.failed === 0 ? 0 : 1;
  }

  let discovered;
  try {
    discovered = await discoverTests({suiteDir});
  } catch (err) {
    stderr.write(`Suite discovery failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (opts.list) {
    const selected = filterTests(discovered, {tier: opts.tier, filter: opts.filter});
    const coverage = computeCoverageSummary(selected);
    const payload = {
      mode: "list",
      device: "FURUNO FAR-2127",
      tier: opts.tier,
      filter: opts.filter,
      total: selected.length,
      tierCounts: coverage.tierCounts,
      featureCounts: coverage.featureCounts,
      featureCountsByTier: coverage.featureCountsByTier,
      edgeCaseCounts: coverage.edgeCaseCounts,
      missingFeatures: coverage.missingFeatures,
      missingEdgeCases: coverage.missingEdgeCases,
      tests: selected.map(t => ({
        id: t.id,
        tier: t.tier,
        suite: t.suite,
        file: t.file,
        name: t.name,
        features: t.features,
        edgeCases: t.edgeCases,
      })),
    };
    if (opts.json) {
      stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      const tc = coverage.tierCounts;
      stdout.write(
        `FURUNO FAR-2127 Opaque-Box E2E Tests (${payload.total} total; T1=${tc["1"]}, T2=${tc["2"]}, T3=${tc["3"]}, T4=${tc["4"]})\n`,
      );
      stdout.write(
        `  Features covered: ${ALL_FEATURE_IDS.length - coverage.missingFeatures.length}/${ALL_FEATURE_IDS.length}; `
        + `Edge cases covered: ${ALL_EDGE_CASE_IDS.length - coverage.missingEdgeCases.length}/${ALL_EDGE_CASE_IDS.length}\n`,
      );
      for (const t of payload.tests) {
        stdout.write(`  [T${t.tier}] ${t.id} (${t.file}) — ${t.name}\n`);
      }
    }
    return 0;
  }

  const report = await runE2eSuite({
    suiteDir,
    tier: opts.tier,
    filter: opts.filter,
    discoveredTests: discovered,
  });
  if (opts.json) {
    stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    stdout.write(`FURUNO FAR-2127 Opaque-Box E2E Run (tier=${opts.tier}${opts.filter ? `, filter=${opts.filter}` : ""})\n`);
    if (report.total === 0) {
      stdout.write(
        "  No FURUNO FAR-2127 E2E tests matched (test suites not yet authored or --filter matched nothing).\n",
      );
    }
    for (const r of report.results) {
      const tag = r.status === "PASS" ? "PASS" : "FAIL";
      const suffix = r.status === "FAIL" ? ` [${r.errorCode}] ${r.error}` : "";
      stdout.write(`  [${tag}] ${r.id} (${r.durationMs}ms) ${r.name}${suffix}\n`);
    }
    stdout.write("\nSummary by Tier:\n");
    for (const tierKey of ["1", "2", "3", "4"]) {
      const s = report.tiers[tierKey];
      if (s.total > 0) {
        stdout.write(`  Tier ${tierKey}: ${s.passed}/${s.total} passed, ${s.failed} failed (${s.durationMs}ms)\n`);
      }
    }
    stdout.write(`Overall: ${report.passed}/${report.total} passed, ${report.failed} failed (${report.durationMs}ms)\n`);
  }

  return report.total > 0 && report.failed === 0 ? 0 : 1;
}

function isDirectCliExecution() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(path.resolve(process.argv[1]));
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isDirectCliExecution()) {
  process.stdout.on("error", err => {
    if (err && err.code === "EPIPE") process.exit(0);
    throw err;
  });
  process.exitCode = await runCli(process.argv.slice(2));
}
