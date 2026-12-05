/**
 * Tier 2 Opaque-Box E2E Suite 7: Security, Codec/Replay Tampering, Isolation,
 * Accessibility, Server, Standalone Bundler, Device Register & Asset Policy Bounds.
 * Covers T2-183..T2-200 (18 tests: F36:6, F37:6, F38:6;
 *   E15: T2-183; E16: T2-189,190,191,192; E17: T2-195; E18: T2-196).
 * STRICT OPAQUE-BOX: ZERO top-level imports of src/devices/far2127/*, web/far2127/*,
 * tools/build_far2127_standalone.mjs, or tools/verify_public_runtime_assets.mjs.
 * ZERO custom JS/ESM lexers, tokenizers, regex-vs-division parsers, or V8-oracles!
 */
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {existsSync, lstatSync} from "node:fs";
import {mkdir, mkdtemp, readdir, readFile, rm, writeFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {withLoopbackServer} from "./helpers/loopback-server.mjs";
import {
  REPO_ROOT,
  loadAdapter,
  loadBundler,
  loadFarModule,
  loadI18n,
  loadLessons,
  loadModel,
  loadScenarios,
  readWorkspaceJson,
  readWorkspaceText,
  requireWorkspaceFile,
} from "./helpers/module-loader.mjs";
import {
  BRIDGE_RUNTIME_VERSION,
  CORE_CONTRACT_VERSION,
  DEFAULT_BRIDGE_WORLD_SCENARIO,
  EVENT_SCHEMA_VERSION,
  FCV588_ADAPTER,
  MARITIME_WORLD_VERSION,
  MDC2060_ADAPTER,
  NMEA_BUS_CONTRACT_VERSION,
  REPLAY_ENVELOPE_VERSION,
  TICK_DURATION_MS,
  assertCanonicalJsonValue,
  assertDeepFrozen,
  assertValidNmeaSentence,
  createBridgeReplay,
  createFarBridgeDriver,
  createFarSingleDriver,
  createReplayEnvelope,
  fingerprint,
  getPowerMode,
  initialMaritimeWorldState,
  projectMaritimeSensorBus,
  replay,
  replayBridgeSession,
  validateInput,
} from "./helpers/session-driver.mjs";
import {
  EXPECTED_FAR2127_CONTROL_IDS,
  EXPECTED_FAR2127_LESSON_IDS,
} from "./helpers/signal-oracle.mjs";

export const TIER = 2;
export const SUITE = "tier2-security-isolation-policy-bounds";

async function walkTreeEntries(relDir) {
  const absRoot = path.join(REPO_ROOT, relDir);
  const out = [];
  const walk = async dir => {
    const entries = await readdir(dir, {withFileTypes: true});
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      const rel = path.relative(REPO_ROOT, abs).replaceAll("\\", "/");
      const lst = lstatSync(abs);
      out.push({name: e.name, rel, abs, stat: lst, isDir: e.isDirectory()});
      if (e.isDirectory() && !lst.isSymbolicLink()) await walk(abs);
    }
  };
  await walk(absRoot);
  return out;
}

function unwrapSettingsObject(decoded) {
  if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
    if (decoded.settings && typeof decoded.settings === "object" && !Array.isArray(decoded.settings)) {
      return decoded.settings;
    }
    return decoded;
  }
  assert.fail(`decodeFar2127Settings must return a plain settings object, got ${typeof decoded}`);
}

/**
 * Accepts EITHER fail-closed return (null, undefined, false, { ok: false })
 * OR thrown Error (excluding ReferenceError/SyntaxError) and verifies zero prototype pollution.
 */
function assertCodecRejected(decodeFn, payload, label) {
  let threw = false;
  let result;
  try {
    result = decodeFn(payload);
  } catch (err) {
    assert.equal(
      err instanceof ReferenceError || err instanceof SyntaxError,
      false,
      `${label}: unexpected code error ${err?.name}: ${err?.message}`,
    );
    threw = true;
  }
  assert.equal(({}).polluted, undefined, `${label}: Object.prototype must NEVER be polluted`);
  if (!threw) {
    const rejected = result === null
      || result === undefined
      || result === false
      || (typeof result === "object" && result.ok === false);
    assert.equal(
      rejected,
      true,
      `${label}: expected decodeFar2127Settings to reject payload, but returned ${JSON.stringify(result)}`,
    );
  }
}

function makeMutatedEncodedPayload(encoded, mutator) {
  const isStr = typeof encoded === "string";
  const parsed = isStr ? JSON.parse(encoded) : structuredClone(encoded);
  mutator(parsed);
  return isStr ? JSON.stringify(parsed) : parsed;
}

function buildSignedSettingsPayload(encoded, mutator, strategy) {
  const isStr = typeof encoded === "string";
  const root = isStr ? JSON.parse(encoded) : structuredClone(encoded);
  const hasInner = root && typeof root === "object" && root.settings && typeof root.settings === "object" && !Array.isArray(root.settings);
  const target = hasInner ? root.settings : root;
  mutator(target, root);

  let envelopeObj;
  if (strategy === "signedWhole") {
    const {contentFingerprint: _unused, ...rawBody} = root;
    const body = isStr ? JSON.parse(JSON.stringify(rawBody)) : rawBody;
    envelopeObj = {...body, contentFingerprint: fingerprint(body)};
  } else if (strategy === "signedInner" && hasInner) {
    const {contentFingerprint: _unused, ...rawBody} = root;
    const body = isStr ? JSON.parse(JSON.stringify(rawBody)) : rawBody;
    envelopeObj = {...body, contentFingerprint: fingerprint(body.settings)};
  } else if (strategy === "rawInner" && hasInner) {
    envelopeObj = isStr ? JSON.parse(JSON.stringify(root.settings)) : root.settings;
  } else {
    envelopeObj = isStr ? JSON.parse(JSON.stringify(root)) : root;
  }
  return isStr ? JSON.stringify(envelopeObj) : envelopeObj;
}

function detectSignedSettingsStrategy(model, encoded, positiveMutator, verifyPositiveFn, label) {
  let lastErr = null;
  for (const strategy of ["signedWhole", "signedInner", "rawRoot", "rawInner"]) {
    try {
      const payload = buildSignedSettingsPayload(encoded, positiveMutator, strategy);
      const decoded = model.decodeFar2127Settings(payload);
      if (decoded && typeof decoded === "object" && !Array.isArray(decoded) && decoded.ok !== false) {
        const unwrapped = unwrapSettingsObject(decoded);
        if (typeof verifyPositiveFn === "function") verifyPositiveFn(unwrapped);
        return {strategy, decoded: unwrapped};
      }
    } catch (err) {
      assert.equal(
        err instanceof ReferenceError || err instanceof SyntaxError,
        false,
        `${label}: unexpected code error probing signing strategy ${strategy}: ${err}`,
      );
      lastErr = err;
    }
  }
  assert.fail(
    `${label}: signed positive control failed across all signing strategies${lastErr ? ` (${lastErr.message})` : ""}`,
  );
}

async function withTempBundlerFixture(prefix, appSource, fn) {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    await mkdir(path.join(tmpRoot, "src"), {recursive: true});
    await mkdir(path.join(tmpRoot, "web", "far2127"), {recursive: true});
    await writeFile(path.join(tmpRoot, "src", "noop.mjs"), "export const noop = 1;\n", "utf8");
    await writeFile(
      path.join(tmpRoot, "web", "favicon.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"></svg>\n',
      "utf8",
    );
    await writeFile(path.join(tmpRoot, "web", "far2127", "styles.css"), "body { margin: 0; }\n", "utf8");
    await writeFile(
      path.join(tmpRoot, "web", "far2127", "index.html"),
      '<!doctype html><html lang="vi"><head><meta charset="utf-8"><link rel="icon" href="/web/favicon.svg"><link rel="stylesheet" href="/web/far2127/styles.css"></head><body><script type="module" src="/web/far2127/app.mjs"></script></body></html>\n',
      "utf8",
    );
    await writeFile(path.join(tmpRoot, "web", "far2127", "app.mjs"), appSource, "utf8");
    return await fn(tmpRoot);
  } finally {
    await rm(tmpRoot, {recursive: true, force: true});
  }
}

export const TESTS = [
  // =========================================================================
  // Feature F36: Accessibility, i18n Safety, HTML Hygiene & Runtime Security
  // =========================================================================
  {
    id: "T2-183",
    name: "web/far2127/styles.css Enforces @media (prefers-reduced-motion: reduce) transition: none !important, forced-colors & >=44px Touch Targets",
    features: ["F36"],
    edgeCases: ["E15"],
    async run() {
      const css = await readWorkspaceText("web/far2127/styles.css");
      const rmIdx = css.search(/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/i);
      assert.ok(rmIdx >= 0, "web/far2127/styles.css must declare @media (prefers-reduced-motion: reduce)");
      const rmSlice = css.slice(rmIdx, rmIdx + 1200);
      assert.match(
        rmSlice,
        /transition\s*:\s*none\s*!important/i,
        "@media (prefers-reduced-motion: reduce) must enforce transition: none !important (Windows Headless Chrome guard)",
      );
      assert.match(
        rmSlice,
        /animation(?:-duration)?\s*:\s*(?:none|0\.0*1m?s|0s)\s*!important/i,
        "@media (prefers-reduced-motion: reduce) must also disable CSS animations",
      );
      assert.match(
        css,
        /@media\s*\(\s*forced-colors\s*:\s*active\s*\)/i,
        "web/far2127/styles.css must include @media (forced-colors: active) high-contrast support",
      );
      assert.match(
        css,
        /min-height\s*:\s*44px|min-width\s*:\s*44px/i,
        "web/far2127/styles.css must define >= 44px ergonomic touch target floor rules",
      );
    },
  },

  {
    id: "T2-184",
    name: "i18n.mjs Blocks Prototype-Chain Keys (__proto__, constructor, prototype, toString, valueOf), Unknown Locales & Unsafe Interpolation Params",
    features: ["F36"],
    edgeCases: [],
    async run() {
      const i18n = await loadI18n([
        "FAR2127_SUPPORTED_LANGUAGES",
        "resolveFar2127Lang",
        "hasFar2127Key",
        "tFar2127",
      ]);
      const protoKeys = ["__proto__", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty"];
      for (const lang of ["en", "vi"]) {
        for (const k of protoKeys) {
          assert.equal(i18n.hasFar2127Key(lang, k), false, `hasFar2127Key(${lang}, "${k}") must return false`);
        }
        for (const reserved of ["__proto__", "constructor", "prototype"]) {
          assert.equal(i18n.tFar2127(lang, reserved), "", `tFar2127(${lang}, "${reserved}") must return ""`);
        }
        assert.equal(i18n.tFar2127(lang, "toString", "SAFE_FB"), "SAFE_FB", "tFar2127 must return fallback for Object.prototype key toString");
        assert.equal(i18n.tFar2127(lang, "valueOf", "SAFE_FB"), "SAFE_FB", "tFar2127 must return fallback for Object.prototype key valueOf");
      }

      // Unknown / invalid locales fall back cleanly to "en"
      assert.equal(i18n.resolveFar2127Lang("fr"), "en");
      assert.equal(i18n.resolveFar2127Lang("zh-CN"), "en");
      assert.equal(i18n.resolveFar2127Lang(null), "en");
      assert.equal(i18n.resolveFar2127Lang(undefined), "en");
      assert.equal(i18n.resolveFar2127Lang(123), "en");

      // Unsafe interpolation parameters must never pollute prototype or leak [object Object] / NaN
      const pollutedParams = JSON.parse('{"__proto__":{"polluted":true},"badObj":{}}');
      const interpolated = i18n.tFar2127("en", "nonexistent_key", {
        ...pollutedParams,
        num: Number.NaN,
      });
      assert.equal(typeof interpolated, "string");
      assert.doesNotMatch(interpolated, /\[object Object\]/);
      assert.equal(({}).polluted, undefined, "i18n interpolation must never pollute Object.prototype");
    },
  },

  {
    id: "T2-185",
    name: "i18n.mjs EN/VI Frozen Key Parity, Zero Empty Values & Zero Raw HTML Tags in Dictionaries",
    features: ["F36"],
    edgeCases: [],
    async run() {
      const i18n = await loadI18n([
        "FAR2127_SUPPORTED_LANGUAGES",
        "FAR2127_I18N_EN_KEYS",
        "FAR2127_I18N_VI_KEYS",
        "tFar2127",
      ]);
      assert.equal(Object.isFrozen(i18n.FAR2127_SUPPORTED_LANGUAGES), true);
      assert.deepEqual([...i18n.FAR2127_SUPPORTED_LANGUAGES], ["en", "vi"]);
      assertDeepFrozen(i18n.FAR2127_I18N_EN_KEYS, "FAR2127_I18N_EN_KEYS");
      assertDeepFrozen(i18n.FAR2127_I18N_VI_KEYS, "FAR2127_I18N_VI_KEYS");

      assert.ok(i18n.FAR2127_I18N_EN_KEYS.length >= 100, `Expected >= 100 i18n keys, got ${i18n.FAR2127_I18N_EN_KEYS.length}`);
      assert.deepEqual(
        [...i18n.FAR2127_I18N_EN_KEYS].sort(),
        [...i18n.FAR2127_I18N_VI_KEYS].sort(),
        "EN and VI dictionaries must have exact 1-to-1 key parity",
      );

      for (const key of i18n.FAR2127_I18N_EN_KEYS) {
        for (const lang of ["en", "vi"]) {
          const val = i18n.tFar2127(lang, key);
          assert.ok(typeof val === "string" && val.trim().length > 0, `i18n[${lang}]["${key}"] must be non-empty string`);
          assert.doesNotMatch(
            val,
            /<script\b|javascript\s*:|on[a-z]+\s*=/i,
            `i18n[${lang}]["${key}"] must contain zero raw script/HTML event patterns`,
          );
        }
      }
    },
  },

  {
    id: "T2-186",
    name: "web/far2127/index.html Enforces Public-Reference Training-Only Notice, Zero Inline Meta CSP, Zero Inline Scripts/Handlers & Zero External URLs",
    features: ["F36"],
    edgeCases: [],
    async run() {
      const html = await readWorkspaceText("web/far2127/index.html");
      assert.match(html, /role=["']note["']/i, "web/far2127/index.html must contain mandatory role=\"note\" legal/training notice");
      assert.match(html, /PUBLIC REFERENCE/i, "web/far2127/index.html must display PUBLIC REFERENCE notice");
      assert.match(html, /TRAINING ONLY|HUẤN LUYỆN/i, "web/far2127/index.html must display TRAINING ONLY notice");
      assert.doesNotMatch(
        html,
        /<meta[^>]+http-equiv=["']Content-Security-Policy["']/i,
        "Source web/far2127/index.html must NOT embed inline meta CSP (CSP comes from server.mjs and standalone bundler)",
      );
      // Zero inline <script> tags without src=
      const scriptTags = html.match(/<script\b[^>]*>/gi) ?? [];
      assert.ok(scriptTags.length >= 1, "web/far2127/index.html must load at least one module script");
      for (const tag of scriptTags) {
        assert.match(tag, /\bsrc=["'][^"']+["']/i, `Inline <script> without src= is forbidden: ${tag}`);
      }
      // Zero inline event handler attributes
      assert.doesNotMatch(html, /\son(?:click|load|error|mouseover|focus|blur|keydown|keyup|change|input|submit)\s*=/i, "Inline HTML event handlers are forbidden");
      // Zero external http(s):// asset URLs
      assert.doesNotMatch(html, /(?:src|href)=["']https?:\/\//i, "External http(s):// asset URLs are forbidden in offline runtime HTML");
    },
  },

  {
    id: "T2-187",
    name: "Zero Dangerous Dynamic Code & DOM Sink Patterns (eval, new Function, document.write, innerHTML/outerHTML/insertAdjacentHTML) Across FAR-2127 Runtime",
    features: ["F36"],
    edgeCases: [],
    async run() {
      await requireWorkspaceFile("src/devices/far2127/spec.mjs");
      await requireWorkspaceFile("web/far2127/app.mjs");
      await requireWorkspaceFile("tools/build_far2127_standalone.mjs");

      const files = [
        ...(await walkTreeEntries("src/devices/far2127")).filter(e => !e.isDir && /\.(?:mjs|js)$/.test(e.name)).map(e => e.rel),
        ...(await walkTreeEntries("web/far2127")).filter(e => !e.isDir && /\.(?:mjs|js)$/.test(e.name)).map(e => e.rel),
        "tools/build_far2127_standalone.mjs",
      ];
      assert.ok(files.length >= 9, `Expected >= 9 FAR-2127 runtime/bundler JS files, got ${files.length}`);

      const bannedSinkRe = /\beval\s*\(|new\s+Function\s*\(|document\.write\s*\(|\.innerHTML\s*=|\.outerHTML\s*=|\.insertAdjacentHTML\s*\(/;
      for (const rel of files) {
        const src = await readWorkspaceText(rel);
        assert.doesNotMatch(src, bannedSinkRe, `Forbidden dynamic code or DOM sink pattern found in ${rel}`);
      }
    },
  },

  {
    id: "T2-188",
    name: "Zero Network/Hardware-I/O & import.meta Across FAR-2127 Runtime, Zero Non-Determinism/Node-Builtins in src/devices/far2127/ & Shared Web Utilities Intact",
    features: ["F36"],
    edgeCases: [],
    async run() {
      await requireWorkspaceFile("src/devices/far2127/spec.mjs");
      await requireWorkspaceFile("web/far2127/app.mjs");

      const srcFiles = (await walkTreeEntries("src/devices/far2127")).filter(e => !e.isDir && /\.(?:mjs|js)$/.test(e.name)).map(e => e.rel);
      const webFiles = (await walkTreeEntries("web/far2127")).filter(e => !e.isDir && /\.(?:mjs|js)$/.test(e.name)).map(e => e.rel);

      const bannedIoRe = /\bimport\.meta\b|\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b|navigator\.(?:serial|usb|bluetooth)\b/;
      for (const rel of [...srcFiles, ...webFiles]) {
        const src = await readWorkspaceText(rel);
        assert.doesNotMatch(src, bannedIoRe, `Forbidden network/hardware-I/O or import.meta found in ${rel}`);
      }

      // Pure deterministic src/devices/far2127/ ONLY: zero non-determinism, node: builtins, or peer cross-imports
      const bannedSrcOnlyRe = /\bMath\.random\s*\(|\bDate\.now\s*\(|\bperformance\.now\s*\(|["']node:|from\s+["']\.\.\/(?:fcv588|mdc2060)\b/;
      for (const rel of srcFiles) {
        const src = await readWorkspaceText(rel);
        assert.doesNotMatch(src, bannedSrcOnlyRe, `Forbidden non-determinism/node-builtin/cross-device import in ${rel}`);
      }

      // Shared browser utilities must remain untouched (zero far2127 edits)
      for (const sharedRel of ["web/hold-input.mjs", "web/key-feedback.mjs", "web/instructor-tabs.mjs"]) {
        const sharedSrc = await readWorkspaceText(sharedRel);
        assert.doesNotMatch(sharedSrc, /far2127|FAR-2127/i, `Shared utility ${sharedRel} must remain unmodified with zero far2127 edits`);
      }
    },
  },

  // =========================================================================
  // Feature F37: Settings Codec, Replay Tampering, Scenarios & Lessons Bounds
  // =========================================================================
  {
    id: "T2-189",
    name: "decodeFar2127Settings Rejects Prototype Pollution (__proto__, constructor, prototype), Non-Plain Objects, Malformed JSON & Oversized Payloads",
    features: ["F37"],
    edgeCases: ["E16"],
    async run() {
      const [model, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadModel(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      const validEncoded = model.encodeFar2127Settings(drv.state());
      const validDecoded = model.decodeFar2127Settings(validEncoded);
      assert.ok(
        validDecoded && typeof validDecoded === "object" && !Array.isArray(validDecoded) && validDecoded.ok !== false,
        "Positive control: freshly encoded settings must decode cleanly",
      );

      // Prototype-pollution JSON strings (root and nested inside settings)
      const protoJsonPayloads = [
        '{"__proto__":{"polluted":true},"gain":50}',
        '{"constructor":{"prototype":{"polluted":true}},"gain":50}',
        '{"prototype":{"polluted":true},"gain":50}',
        '{"schemaVersion":1,"settings":{"__proto__":{"polluted":true}}}',
        '{"schemaVersion":1,"settings":{"constructor":{"polluted":true}}}',
      ];
      for (const raw of protoJsonPayloads) {
        assertCodecRejected(model.decodeFar2127Settings, raw, `proto-json(${raw.slice(0, 32)})`);
        assertCodecRejected(model.decodeFar2127Settings, JSON.parse(raw), `proto-obj(${raw.slice(0, 32)})`);
      }

      // Non-plain objects, primitives & malformed JSON
      const badTypes = [new Map(), new Date(), [], null, undefined, 123, true, "", "{malformed json", "[]"];
      for (const bad of badTypes) {
        assertCodecRejected(model.decodeFar2127Settings, bad, `non-plain(${String(bad)})`);
      }

      // Oversized > 65536-byte payload
      const huge = JSON.stringify({settings: {pad: "x".repeat(70000)}});
      assertCodecRejected(model.decodeFar2127Settings, huge, "oversized-payload(>65536B)");
      assert.equal(({}).polluted, undefined);
    },
  },

  {
    id: "T2-190",
    name: "decodeFar2127Settings & restore-settings Reject > 256 Keys, Unknown Allowlist Keys, Smuggled Training Fixtures & Out-of-Range Values",
    features: ["F37"],
    edgeCases: ["E16"],
    async run() {
      const [model, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadModel(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      const validEncoded = model.encodeFar2127Settings(drv.state());
      const validDecoded = model.decodeFar2127Settings(validEncoded);
      assert.ok(validDecoded && typeof validDecoded === "object" && validDecoded.ok !== false, "Positive control must pass");
      const validSettings = unwrapSettingsObject(validDecoded);
      const keyNames = Object.keys(validSettings);

      // (1) Core restore-settings with 257 keys throws TypeError
      const over256 = {};
      for (let i = 0; i < 257; i++) over256[`k${i}`] = i;
      assert.throws(
        () => drv.restoreSettings(over256),
        TypeError,
        "Core restore-settings with > 256 keys must throw TypeError",
      );

      // (2) Establish signed valid positive control proving re-signed valid mutations decode cleanly
      const findKey = re => keyNames.find(k => re.test(k));
      const gainKey = findKey(/^gain$/i) ?? "gain";
      const brillKey = findKey(/^screenBrill|^brill$/i) ?? "screenBrillPct";
      const altGain = validSettings[gainKey] === 56 ? 57 : 56;
      const {strategy: signingStrategy} = detectSignedSettingsStrategy(
        model,
        validEncoded,
        target => {
          target[gainKey] = altGain;
        },
        decoded => {
          assert.equal(decoded[gainKey], altGain, `Signed positive control ${gainKey}=${altGain} must decode cleanly`);
        },
        "T2-190 signed positive control",
      );

      const injectSignedPayload = patchObj => buildSignedSettingsPayload(
        validEncoded,
        target => {
          Object.assign(target, patchObj);
        },
        signingStrategy,
      );

      // Unknown allowlist keys & smuggled training fixtures rejected even inside validly signed envelopes
      assertCodecRejected(model.decodeFar2127Settings, injectSignedPayload({adminBypass: true}), "signed-unknown-key(adminBypass)");
      assertCodecRejected(model.decodeFar2127Settings, injectSignedPayload({fastWarmup: true}), "signed-smuggled-fixture(fastWarmup)");
      assertCodecRejected(model.decodeFar2127Settings, injectSignedPayload({skipWarmup: true}), "signed-smuggled-fixture(skipWarmup)");
      assertCodecRejected(model.decodeFar2127Settings, injectSignedPayload({stress1000Ais: true}), "signed-smuggled-fixture(stress1000Ais)");

      // Out-of-range values on discovered real allowlist keys (signed JSON envelope + direct OFF-state restoreSettings)
      const rangeTests = [
        [gainKey, 999, "gain=999"],
        [gainKey, -5, "gain=-5"],
        [gainKey, Number.NaN, "gain=NaN"],
        [brillKey, 5, "screenBrillPct=5(<20 floor)"],
        [findKey(/cpaLimit/i) ?? "cpaLimitNm", 999, "cpaLimitNm=999"],
        [findKey(/palette/i) ?? "colorPalette", "NEON_INVALID", "palette=NEON_INVALID"],
        [findKey(/^rangeNm$/i) ?? "rangeNm", 999, "rangeNm=999"],
      ];
      for (const [k, badVal, label] of rangeTests) {
        assertCodecRejected(model.decodeFar2127Settings, injectSignedPayload({[k]: badVal}), `signed-envelope-${label}`);
        assert.throws(
          () => drv.restoreSettings({...validSettings, [k]: badVal}),
          err => err instanceof TypeError || err instanceof RangeError,
          `restoreSettings must reject out-of-range ${label} (${k})`,
        );
      }

      // (3) Direct restore-settings with smuggled fixtures must fail closed & never grant fastWarmup / skipWarmup
      let smuggleRejected = false;
      try {
        drv.restoreSettings({fastWarmup: true, skipWarmup: true});
      } catch (err) {
        assert.ok(
          err instanceof TypeError || err instanceof RangeError,
          `restore-settings with smuggled fixtures must throw TypeError/RangeError, got ${err?.name}: ${err?.message}`,
        );
        smuggleRejected = true;
      }
      assert.equal(smuggleRejected, true, "restore-settings must reject smuggled training fixtures fail-closed");
      const pAfter = drv.probe();
      const activeFixtures = pAfter?.fixtures ?? drv.state()?.fixtures ?? {};
      assert.notEqual(activeFixtures.fastWarmup, true, "restore-settings must never smuggle fastWarmup=true");
      assert.notEqual(activeFixtures.skipWarmup, true, "restore-settings must never smuggle skipWarmup=true");
    },
  },

  {
    id: "T2-191",
    name: "decodeFar2127Settings Rejects Corrupt contentFingerprint / Wrong Schema & Rejected restore-settings Preserves Session Hash",
    features: ["F37"],
    edgeCases: ["E16"],
    async run() {
      const [model, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadModel(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      drv.powerOnToTransmit({fastWarmup: true});
      const validEncoded = model.encodeFar2127Settings(drv.state());
      const validDecoded = model.decodeFar2127Settings(validEncoded);
      assert.ok(validDecoded && typeof validDecoded === "object" && validDecoded.ok !== false, "Positive control must decode cleanly");

      const docObj = typeof validEncoded === "string" ? JSON.parse(validEncoded) : structuredClone(validEncoded);
      // Unconditionally verify non-empty contentFingerprint and stale/flipped tamper rejection
      assert.ok(
        typeof docObj.contentFingerprint === "string" && docObj.contentFingerprint.length > 0,
        `Encoded settings envelope must expose non-empty string contentFingerprint, got ${JSON.stringify(docObj.contentFingerprint)}`,
      );
      const flipped = makeMutatedEncodedPayload(validEncoded, d => {
        d.contentFingerprint = d.contentFingerprint.slice(0, -1) + (d.contentFingerprint.endsWith("0") ? "1" : "0");
      });
      assertCodecRejected(model.decodeFar2127Settings, flipped, "flipped-contentFingerprint");

      // Mutate a valid setting without updating contentFingerprint (intentional stale-hash tamper check)
      const mutatedNoRehash = makeMutatedEncodedPayload(validEncoded, d => {
        const target = d.settings && typeof d.settings === "object" ? d.settings : d;
        const numKey = Object.keys(target).find(k => typeof target[k] === "number" && k !== "schemaVersion");
        assert.ok(numKey, "Encoded settings must contain at least one numeric field for stale-hash tamper check");
        target[numKey] = target[numKey] === 50 ? 51 : 50;
      });
      assertCodecRejected(model.decodeFar2127Settings, mutatedNoRehash, "mutated-without-fingerprint-rehash");

      // Alter schemaVersion / profileRevision / profileClass / deviceId
      for (const [field, badVal] of [
        ["schemaVersion", 999],
        ["profileRevision", "tampered-rev-v9"],
        ["profileClass", "MALICIOUS_CLASS"],
        ["deviceId", "furuno.fcv588.cv588e"],
      ]) {
        if (Object.hasOwn(docObj, field)) {
          const badSchema = makeMutatedEncodedPayload(validEncoded, d => {
            d[field] = badVal;
          });
          assertCodecRejected(model.decodeFar2127Settings, badSchema, `tampered-${field}`);
        }
      }

      // Rejected invalid restore-settings must preserve exact session hash & history length
      const hashBefore = drv.hash();
      const histBefore = drv.bridge.history.length;
      assert.throws(() => {
        drv.restoreSettings(null);
      }, TypeError, "Invalid restore-settings(null) must throw TypeError");
      assert.equal(drv.hash(), hashBefore, "Rejected restore-settings must preserve exact bridgeSessionHash");
      assert.equal(drv.bridge.history.length, histBefore, "Rejected restore-settings must not append history entry");
    },
  },

  {
    id: "T2-192",
    name: "replay() & replayBridgeSession() Reject Tampered contentFingerprint, Final Hash, Noncontiguous seq, Clock/Tick Drift & Wrong Scenario",
    features: ["F37"],
    edgeCases: ["E16"],
    async run() {
      const [{FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([loadAdapter(), loadScenarios()]);

      // (A) Single-device replay() tamper checks
      const single = createFarSingleDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      single.powerOnToTransmit({fastWarmup: true});
      single.press("range_plus");
      single.rotate("gain", 3);
      single.tick(3);
      const envSingle = createReplayEnvelope(single.session);
      // Positive control
      assert.ok(replay(FAR2127_ADAPTER, FAR2127_SCENARIOS[0], envSingle), "Valid single-device replay must succeed");

      // (a) Flipped contentFingerprint
      if (typeof envSingle.contentFingerprint === "string") {
        const badFp = structuredClone(envSingle);
        badFp.contentFingerprint = badFp.contentFingerprint.slice(0, -1) + (badFp.contentFingerprint.endsWith("a") ? "b" : "a");
        assert.throws(() => replay(FAR2127_ADAPTER, FAR2127_SCENARIOS[0], badFp), "Tampered contentFingerprint must throw");
      }
      // (b) Tampered finalSessionHash
      const badFinal = structuredClone(envSingle);
      badFinal.finalSessionHash = badFinal.finalSessionHash.slice(0, -1) + (badFinal.finalSessionHash.endsWith("0") ? "1" : "0");
      assert.throws(() => replay(FAR2127_ADAPTER, FAR2127_SCENARIOS[0], badFinal), "Tampered finalSessionHash must throw");

      // (c) Noncontiguous seq
      const badSeq = structuredClone(envSingle);
      const seqList = Array.isArray(badSeq.events) ? badSeq.events : badSeq.history;
      assert.ok(Array.isArray(seqList) && seqList.length > 0, "Replay envelope must contain non-empty events list");
      seqList[0].seq = 99;
      assert.throws(() => replay(FAR2127_ADAPTER, FAR2127_SCENARIOS[0], badSeq), "Noncontiguous seq must throw");

      // (d) Clock/tick drift
      const badTick = structuredClone(envSingle);
      const tickList = Array.isArray(badTick.events) ? badTick.events : badTick.history;
      tickList[0].tick = 999;
      assert.throws(() => replay(FAR2127_ADAPTER, FAR2127_SCENARIOS[0], badTick), "Tampered event tick must throw");

      // (e) Extra unknown field on replay envelope
      const extraField = structuredClone(envSingle);
      extraField.injectedField = "evil";
      assert.throws(() => replay(FAR2127_ADAPTER, FAR2127_SCENARIOS[0], extraField), "Extra envelope field must throw");

      // (f) Wrong scenario
      assert.throws(
        () => replay(FAR2127_ADAPTER, FAR2127_SCENARIOS[1], envSingle),
        "Replaying envelope against wrong scenario must throw",
      );

      // (B) Bridge replayBridgeSession() tamper checks
      const bridgeDrv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bridgeDrv.powerOnToTransmit({fastWarmup: true});
      bridgeDrv.tick(2);
      const envBridge = createBridgeReplay(bridgeDrv.bridge);
      assert.ok(replayBridgeSession([FAR2127_ADAPTER], FAR2127_SCENARIOS[0], envBridge));

      const badBridgeHash = structuredClone(envBridge);
      badBridgeHash.finalBridgeHash = badBridgeHash.finalBridgeHash.slice(0, -1) + (badBridgeHash.finalBridgeHash.endsWith("0") ? "1" : "0");
      assert.throws(
        () => replayBridgeSession([FAR2127_ADAPTER], FAR2127_SCENARIOS[0], badBridgeHash),
        "Tampered finalBridgeHash must throw",
      );
      assert.throws(
        () => replayBridgeSession([FAR2127_ADAPTER], FAR2127_SCENARIOS[1], envBridge),
        "Bridge replay against wrong scenario must throw",
      );
    },
  },

  {
    id: "T2-193",
    name: "scenarios.mjs Fail-Closed Bounds: Unknown ID Returns null; createCustomFar2127Scenario Rejects Pollution, Unknown Keys & Invalid Seed",
    features: ["F37"],
    edgeCases: [],
    async run() {
      const scenMod = await loadScenarios();
      assert.equal(scenMod.getFar2127ScenarioById("nonexistent-scenario"), null);
      assert.equal(scenMod.getFar2127ScenarioById(""), null);
      assert.equal(scenMod.getFar2127ScenarioById(null), null);
      assert.equal(scenMod.getFar2127ScenarioById(undefined), null);
      assert.equal(scenMod.getFar2127ScenarioById(123), null);

      const base = scenMod.FAR2127_SCENARIOS[0];
      const baseFp = fingerprint(base);

      // Prototype pollution, unknown keys, invalid seed, non-plain arrays, invalid base -> all MUST throw
      const badOverrides = [
        JSON.parse('{"__proto__":{"polluted":true}}'),
        {constructor: {}},
        {prototype: {}},
        {unknownHack: 1},
        {seed: 1.5},
        {seed: Number.NaN},
        {seed: Number.POSITIVE_INFINITY},
        {seed: "bad-seed"},
        [],
      ];
      for (const bad of badOverrides) {
        assert.throws(
          () => scenMod.createCustomFar2127Scenario(base, bad),
          `createCustomFar2127Scenario must reject invalid override: ${JSON.stringify(bad)}`,
        );
      }
      for (const badBase of ["bad-id", 123, {}]) {
        assert.throws(
          () => scenMod.createCustomFar2127Scenario(badBase, {seed: 42}),
          TypeError,
          `Invalid base scenario ${JSON.stringify(badBase)} must throw TypeError`,
        );
      }
      assert.equal(({}).polluted, undefined, "createCustomFar2127Scenario must never pollute Object.prototype");

      // Valid custom override produces deeply frozen scenario and leaves base untouched
      const custom = scenMod.createCustomFar2127Scenario(base, {seed: 424242});
      assertDeepFrozen(custom, "customFar2127Scenario");
      assert.equal(custom.seed, 424242);
      assert.equal(fingerprint(base), baseFp, "Base scenario must remain byte-identical");
    },
  },

  {
    id: "T2-194",
    name: "assessFar2127Lesson Fail-Closed Bounds: Unknown ID, Null Session, Incomplete Standby & Training-Only Governance Flags",
    features: ["F37"],
    edgeCases: [],
    async run() {
      const [{FAR2127_TRAINING_LESSONS, assessFar2127Lesson}, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadLessons(),
        loadAdapter(),
        loadScenarios(),
      ]);
      assert.equal(FAR2127_TRAINING_LESSONS.length, 8, "Must expose exactly 8 FAR-2127 training lessons");

      // Unknown lesson ID & null session fail closed (throw non-code-error OR return passed === false)
      const assertLessonFailClosed = (fn, label) => {
        let threw = false;
        let res;
        try {
          res = fn();
        } catch (err) {
          assert.equal(err instanceof ReferenceError || err instanceof SyntaxError, false, `${label}: unexpected code error ${err}`);
          threw = true;
        }
        if (!threw) {
          assert.equal(res?.passed, false, `${label}: must return passed=false if not throwing`);
        }
      };

      const stbyDrv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      stbyDrv.powerOnToStandby({fastWarmup: true});
      assert.equal(getPowerMode(stbyDrv), "standby");

      assertLessonFailClosed(() => assessFar2127Lesson("FAR2127-LEARN-99", stbyDrv.probe()), "unknown lesson ID");
      assertLessonFailClosed(() => assessFar2127Lesson("FAR2127-LEARN-01", null), "null session");

      // Every single one of the 8 lessons must fail when operator stopped at STBY and uphold governance flags
      for (const lessonId of EXPECTED_FAR2127_LESSON_IDS) {
        const res = assessFar2127Lesson(lessonId, stbyDrv.probe());
        assert.ok(res && typeof res === "object", `${lessonId} assessment must return an object`);
        assert.equal(res.passed, false, `${lessonId} must NOT pass when radar is stopped at STBY`);
        assert.equal(res.hardwareApproved, false, `${lessonId} must unconditionally keep hardwareApproved=false`);
        assert.equal(res.publicReleaseEligible, false, `${lessonId} must unconditionally keep publicReleaseEligible=false`);
        assert.equal(res.firmwareInstalled, null, `${lessonId} must unconditionally keep firmwareInstalled=null`);
        assertCanonicalJsonValue(res, `lessonResult(${lessonId})`);
      }
    },
  },

  // =========================================================================
  // Feature F38: Isolation, Core Protocol, Server, Bundler, Register, CI
  // =========================================================================
  {
    id: "T2-195",
    name: "FCV-588 Electron & Cross-Device Packaging Isolation: Zero /far2127/ Files in apps/fcv588-electron-p30/ & Zero Peer Cross-Imports",
    features: ["F38"],
    edgeCases: ["E17"],
    async run() {
      // (1) Walk apps/fcv588-electron-p30/ recursively -> ZERO paths contain far2127
      const electronEntries = await walkTreeEntries("apps/fcv588-electron-p30");
      assert.ok(electronEntries.length > 0, "apps/fcv588-electron-p30/ must exist");
      const leakedPaths = electronEntries.filter(e => /far2127/i.test(e.rel));
      assert.deepEqual(leakedPaths.map(e => e.rel), [], "apps/fcv588-electron-p30/ must contain ZERO /far2127/ files");

      // (2) If gitignored bundle/runtime-manifest.json exists on disk, verify it has 0 far2127 entries & 0 OEM leaks
      const manifestRel = "apps/fcv588-electron-p30/bundle/runtime-manifest.json";
      if (existsSync(path.join(REPO_ROOT, manifestRel))) {
        const manifest = await readWorkspaceJson(manifestRel);
        const manifestFiles = Object.keys(manifest.files ?? {});
        assert.equal(
          manifestFiles.some(k => /far2127/i.test(k)),
          false,
          "Electron runtime-manifest.json must contain ZERO far2127 files",
        );
        if (Object.hasOwn(manifest, "forbiddenOEMFilesPacked")) {
          assert.equal(manifest.forbiddenOEMFilesPacked, 0, "Electron manifest forbiddenOEMFilesPacked must be 0");
        }
      }

      // (3) Inspect tools/sync_fcv588_electron.mjs allowlist -> only core + devices/fcv588, never far2127
      const syncSrc = await readWorkspaceText("tools/sync_fcv588_electron.mjs");
      assert.match(syncSrc, /devices\/fcv588/, "sync_fcv588_electron.mjs must explicitly allowlist devices/fcv588");
      assert.doesNotMatch(syncSrc, /far2127/i, "sync_fcv588_electron.mjs must NEVER include far2127");

      // (4) web/index.html (FCV-588) must contain ZERO FAR-2127 references
      const fcvHtml = await readWorkspaceText("web/index.html");
      assert.doesNotMatch(fcvHtml, /FAR-2127|far2127/i, "web/index.html must remain strictly isolated from FAR-2127");

      // (5) Peer devices src/devices/fcv588/ and src/devices/mdc2060/ must contain ZERO imports referencing far2127
      for (const peerDir of ["src/devices/fcv588", "src/devices/mdc2060"]) {
        const peerFiles = (await walkTreeEntries(peerDir)).filter(e => !e.isDir && /\.(?:mjs|js)$/.test(e.name));
        assert.ok(peerFiles.length > 0, `${peerDir} must contain source files`);
        for (const f of peerFiles) {
          const src = await readWorkspaceText(f.rel);
          assert.doesNotMatch(src, /far2127/i, `Peer device file ${f.rel} must have ZERO references to far2127`);
        }
      }
    },
  },

  {
    id: "T2-196",
    name: "Unmodified Core protocol.mjs Constants, All 49 FAR-2127 Control IDs & Strict Payload Bounds Enforcement",
    features: ["F38"],
    edgeCases: ["E18"],
    async run() {
      // Verify unmodified shared core constants & peer adapters
      assert.equal(CORE_CONTRACT_VERSION, "f1-core-7");
      assert.equal(EVENT_SCHEMA_VERSION, 5);
      assert.equal(REPLAY_ENVELOPE_VERSION, 7);
      assert.equal(BRIDGE_RUNTIME_VERSION, 1);
      assert.equal(TICK_DURATION_MS, 1000);
      assert.equal(MARITIME_WORLD_VERSION, "maritime-2d-world-v1");
      assert.equal(NMEA_BUS_CONTRACT_VERSION, "nmea0183-bridge-bus-v1");
      assert.equal(DEFAULT_BRIDGE_WORLD_SCENARIO.id, "bridge-coastal-traffic-001");
      assert.equal(DEFAULT_BRIDGE_WORLD_SCENARIO.traffic.length, 2);
      const bus = projectMaritimeSensorBus(
        DEFAULT_BRIDGE_WORLD_SCENARIO,
        initialMaritimeWorldState(DEFAULT_BRIDGE_WORLD_SCENARIO),
      );
      assert.ok(bus.sentences.includes("$HEHDT,89.0,T*1E"), "Core bridge bus must preserve exact $HEHDT,89.0,T*1E");
      for (const s of bus.sentences) assertValidNmeaSentence(s);
      assert.equal(Object.isFrozen(FCV588_ADAPTER), true);
      assert.equal(Object.isFrozen(MDC2060_ADAPTER), true);

      // Verify deeply frozen FAR2127_ADAPTER & all 49 canonical control IDs
      const {FAR2127_ADAPTER} = await loadAdapter();
      assertDeepFrozen(FAR2127_ADAPTER, "FAR2127_ADAPTER");

      const ctrlIdRe = /^[a-z][a-z0-9_-]{1,23}$/;
      const adapterControls = FAR2127_ADAPTER.controls;
      const adapterControlIds = Array.isArray(adapterControls)
        ? adapterControls.map(c => (typeof c === "string" ? c : c.id))
        : Object.keys(adapterControls ?? {});
      assert.equal(EXPECTED_FAR2127_CONTROL_IDS.length, 49);
      for (const id of EXPECTED_FAR2127_CONTROL_IDS) {
        assert.match(id, ctrlIdRe, `Expected control ID "${id}" must match protocol regex`);
        assert.ok(adapterControlIds.includes(id), `FAR2127_ADAPTER.controls missing required control ID "${id}"`);
      }
      for (const id of adapterControlIds) {
        assert.match(id, ctrlIdRe, `Adapter control ID "${id}" violates /^[a-z][a-z0-9_-]{1,23}$/`);
      }

      // Strict validateInput bounds rejection checks
      const over256 = {};
      for (let i = 0; i < 257; i++) over256[`k${i}`] = 1;

      const invalidInputs = [
        // Direct press forbidden on all 5 hold keys
        {kind: "press", control: "power"},
        {kind: "press", control: "hl_off"},
        {kind: "press", control: "index_line"},
        {kind: "press", control: "cancel_trails"},
        {kind: "press", control: "target_cancel"},
        // Pointer bounds
        {kind: "pointer", control: "trackball", dx: 501, dy: 0},
        {kind: "pointer", control: "trackball", dx: 0, dy: 0},
        {kind: "pointer", control: "trackball", dx: Number.NaN, dy: 1},
        // Touch bounds
        {kind: "touch", control: "trackball", x: -1, y: 10, phase: "down"},
        {kind: "touch", control: "trackball", x: 4097, y: 10, phase: "move"},
        {kind: "touch", control: "trackball", x: 100, y: 100, phase: "hover"},
        // Analog bounds
        {kind: "analog", control: "gain", value: -1001},
        {kind: "analog", control: "gain", value: 1001},
        {kind: "analog", control: "gain", value: Number.NaN},
        // Keypad bounds
        {kind: "keypad", control: "keypad", key: "123456789"},
        {kind: "keypad", control: "keypad", key: "<>"},
        // Tick / ui-tick / rotate bounds
        {kind: "tick", steps: 0},
        {kind: "tick", steps: 21},
        {kind: "ui-tick", elapsedMs: 0},
        {kind: "ui-tick", elapsedMs: 60001},
        {kind: "rotate", control: "gain", steps: 0},
        {kind: "rotate", control: "gain", steps: 21},
        // Extra unknown field, malformed control IDs (regex violations), unknown fixture, >256 settings keys
        {kind: "press", control: "stby_tx", extra: 1},
        {kind: "press", control: "INVALID_UPPER"},
        {kind: "press", control: "1starts_digit"},
        {kind: "press", control: "x"},
        {kind: "press", control: "a".repeat(25)},
        {kind: "training-fixture", fixture: "bogusFixture", enabled: true},
        {kind: "restore-settings", settings: over256},
      ];
      for (const bad of invalidInputs) {
        assert.throws(
          () => validateInput(bad, FAR2127_ADAPTER),
          `validateInput must reject invalid input: ${JSON.stringify(bad)}`,
        );
      }
    },
  },

  {
    id: "T2-197",
    name: "Live Loopback Server Security Bounds on /far2127: Traversal, Dotfiles, Disallowed Extensions, 405 Methods, HEAD & Strict CSP / 4 MiB Guard",
    features: ["F38"],
    edgeCases: [],
    timeoutMs: 25000,
    async run() {
      const serverSrc = await readWorkspaceText("tools/server.mjs");
      assert.match(serverSrc, /MAX_SERVED_FILE_BYTES\s*=\s*4\s*\*\s*1024\s*\*\s*1024/, "tools/server.mjs must enforce 4 MiB guard");
      assert.doesNotMatch(serverSrc, /"\.json"\s*:/, "tools/server.mjs must not expose .json MIME serving");

      await withLoopbackServer(async server => {
        // Strict security headers on both /far2127 and /far2127/
        for (const route of ["/far2127", "/far2127/"]) {
          const res = await server.assertStrictSecurityHeaders(route);
          const csp = res.headers.get("content-security-policy") ?? "";
          for (const token of ["default-src 'self'", "script-src 'self'", "connect-src 'none'", "frame-ancestors 'none'", "worker-src 'none'"]) {
            assert.ok(csp.includes(token), `${route}: CSP missing "${token}"`);
          }
          assert.match(res.headers.get("permissions-policy") ?? "", /usb=\(\)/, `${route}: Permissions-Policy must block usb=()`);
          assert.equal((res.headers.get("cache-control") ?? "").toLowerCase(), "no-store", `${route}: Cache-Control must be no-store`);
        }

        // Traversal, dotfiles, disallowed extensions & restricted trees -> 403/404 with zero leak
        const blockedProbes = [
          "/far2127/../docs/evidence/device-register.json",
          "/web/far2127/../../package.json",
          "/web/far2127/%2e%2e/%2e%2e/package.json",
          "/src/devices/far2127/%2e%2e/%2e%2e/%2e%2e/package.json",
          "/web/far2127/.env",
          "/src/devices/far2127/.hidden",
          "/src/devices/far2127/spec.json",
          "/web/far2127/icon.png",
          "/web/far2127/font.woff2",
          "/docs/evidence/device-register.json",
          "/sources/manuals/MANIFEST.json",
        ];
        for (const p of blockedProbes) {
          const res = await server.fetchPath(p);
          const body = await res.text();
          assert.ok(res.status === 403 || res.status === 404, `Blocked probe ${p} returned unexpected HTTP ${res.status}`);
          assert.doesNotMatch(body, /"schemaVersion"|"scripts"|"devDependencies"/, `Blocked probe ${p} leaked workspace content`);
        }

        // HTTP Method enforcement: 405 on POST/PUT/DELETE, 200 empty body on HEAD
        for (const method of ["POST", "PUT", "DELETE"]) {
          const res = await server.fetchPath("/far2127", {method});
          await res.arrayBuffer();
          assert.equal(res.status, 405, `${method} /far2127 must return 405`);
        }
        const headRes = await server.fetchPath("/far2127", {method: "HEAD"});
        const headBody = await headRes.text();
        assert.equal(headRes.status, 200, "HEAD /far2127 must return 200");
        assert.equal(headRes.headers.get("content-type"), "text/html; charset=utf-8");
        assert.equal(headBody.length, 0, "HEAD /far2127 must return empty body");
      });
    },
  },

  {
    id: "T2-198",
    name: "Standalone Bundler Security & Determinism Bounds (--check Zero Side-Effects, Offline CSP, Zero External Refs & Specifier Rejection)",
    features: ["F38"],
    edgeCases: [],
    timeoutMs: 25000,
    async run() {
      await requireWorkspaceFile("tools/build_far2127_standalone.mjs");

      // (1) --check must produce zero disk side effects on dist/FAR-2127-Standalone.html
      const distFile = path.join(REPO_ROOT, "dist", "FAR-2127-Standalone.html");
      const existedBefore = existsSync(distFile);
      const mtimeBefore = existedBefore ? lstatSync(distFile).mtimeMs : null;
      execFileSync(process.execPath, ["tools/build_far2127_standalone.mjs", "--check"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      });
      const existedAfter = existsSync(distFile);
      const mtimeAfter = existedAfter ? lstatSync(distFile).mtimeMs : null;
      assert.equal(existedAfter, existedBefore, "--check must not create or delete dist/FAR-2127-Standalone.html");
      assert.equal(mtimeAfter, mtimeBefore, "--check must not overwrite dist/FAR-2127-Standalone.html");

      // (2) Build twice to two temp --out paths -> byte-identical HTML, strict offline CSP, far2127:// importmap, zero external refs
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "far2127-e2e-t2198-"));
      try {
        const out1 = path.join(tmpDir, "out1.html");
        const out2 = path.join(tmpDir, "out2.html");
        execFileSync(process.execPath, ["tools/build_far2127_standalone.mjs", "--out", out1], {cwd: REPO_ROOT, encoding: "utf8"});
        execFileSync(process.execPath, ["tools/build_far2127_standalone.mjs", "--out", out2], {cwd: REPO_ROOT, encoding: "utf8"});

        const html1 = await readFile(out1, "utf8");
        const html2 = await readFile(out2, "utf8");
        assert.ok(html1.length > 5000, "Standalone HTML output must be non-empty");
        assert.equal(html1, html2, "Standalone bundler output must be 100% deterministic byte-for-byte");

        assert.match(html1, /<meta[^>]+http-equiv=["']Content-Security-Policy["'][^>]*connect-src 'none'/i, "Standalone HTML must inject offline CSP connect-src 'none'");
        const imIdx = html1.search(/<script\s+type=["']importmap["']>/i);
        const modIdx = html1.search(/<script\s+type=["']module["']>/i);
        assert.ok(imIdx > 0 && modIdx > imIdx, "<script type=\"importmap\"> must appear before <script type=\"module\">");

        const mapMatch = html1.match(/<script\s+type=["']importmap["']>([\s\S]*?)<\/script>/i);
        assert.ok(mapMatch, "Importmap block must be parseable JSON");
        const importMap = JSON.parse(mapMatch[1]);
        const entries = Object.entries(importMap.imports ?? {});
        assert.ok(entries.length >= 10, `Expected >= 10 bundled far2127:// modules, got ${entries.length}`);
        for (const [spec, dataUrl] of entries) {
          assert.ok(spec.startsWith("far2127://"), `Importmap key must use far2127:// scheme, got "${spec}"`);
          assert.match(String(dataUrl), /^data:text\/javascript;base64,[A-Za-z0-9+/=]+$/, `Importmap entry for ${spec} must be base64 JS data URL`);
        }

        assert.doesNotMatch(html1, /(?:href|src)=["']\/(?:web|src)\//i, "Standalone HTML must have zero /web/ or /src/ external refs");
        assert.doesNotMatch(html1, /<(?:script|link)[^>]+(?:src|href)=["']https?:\/\//i, "Standalone HTML must have zero https:// external refs");
      } finally {
        await rm(tmpDir, {recursive: true, force: true});
      }

      // (3) If buildStandaloneHtml is exported, test temp-fixture rejection of import.meta, https://, and bare npm specifiers
      const bundler = await loadBundler();
      if (typeof bundler.buildStandaloneHtml === "function") {
        await withTempBundlerFixture(
          "far2127-e2e-imeta-",
          "export const leaked = import.meta.url;\n",
          async tmpRoot => {
            await assert.rejects(
              () => bundler.buildStandaloneHtml({rootDir: tmpRoot, write: false}),
              err => err instanceof Error && /import\.meta/i.test(err.message) && !/ENOENT/i.test(err.message),
              "buildStandaloneHtml must reject import.meta",
            );
          },
        );
        await withTempBundlerFixture(
          "far2127-e2e-https-",
          'import "https://cdn.example.com/x.js";\n',
          async tmpRoot => {
            await assert.rejects(
              () => bundler.buildStandaloneHtml({rootDir: tmpRoot, write: false}),
              err => err instanceof Error && /specifier|external|https|unsupported|invalid|remote/i.test(err.message) && !/ENOENT/i.test(err.message),
              "buildStandaloneHtml must reject external https:// specifiers",
            );
          },
        );
        await withTempBundlerFixture(
          "far2127-e2e-bare-",
          'import lodash from "lodash";\nexport const x = lodash;\n',
          async tmpRoot => {
            await assert.rejects(
              () => bundler.buildStandaloneHtml({rootDir: tmpRoot, write: false}),
              err => err instanceof Error && /specifier|bare|external|lodash|unsupported|invalid/i.test(err.message) && !/ENOENT/i.test(err.message),
              "buildStandaloneHtml must reject bare npm specifiers",
            );
          },
        );
      }
    },
  },

  {
    id: "T2-199",
    name: "device-register.json Index 2 Governance Lockstep (HOLD / null / false) & Repo-Wide Public Runtime Asset Policy (<= 4 MB, Zero Dotfiles/Symlinks)",
    features: ["F38"],
    edgeCases: [],
    async run() {
      const reg = await readWorkspaceJson("docs/evidence/device-register.json");
      assert.equal(reg.devices.length, 6, "device-register.json must keep exact length 6");

      const ids = new Set();
      for (const d of reg.devices) {
        assert.equal(d.releaseApproval, "HOLD", `${d.profileId} must keep releaseApproval: HOLD`);
        assert.equal(d.assetLicenseClearance, false, `${d.profileId} must keep assetLicenseClearance: false`);
        assert.equal(d.firmwareVersion, null, `${d.profileId} must keep firmwareVersion: null`);
        assert.equal(ids.has(d.profileId), false, `Duplicate device profileId: ${d.profileId}`);
        ids.add(d.profileId);
      }

      // Index 2 lockstep for FURUNO FAR-2127
      const far = reg.devices[2];
      assert.equal(far.profileId, "furuno.far2127.rcu014_015");
      assert.equal(far.profileRevision, "public-reference-v1");
      assert.equal(far.controllerVariant, "RCU-014/RCU-015");
      assert.equal(far.implementationStatus, "F1_PUBLIC_REFERENCE_PARTIAL");
      assert.equal(far.evidenceStatus, "public-reference-hardware-unverified");

      // Remaining 3 unstarted devices stay NOT_STARTED and KODEN J2000 stays identity-HOLD
      const activeIds = new Set(["furuno.fcv588.cv588e", "koden.mdc2060.mrd104", "furuno.far2127.rcu014_015"]);
      const unstarted = reg.devices.filter(d => !activeIds.has(d.profileId));
      assert.equal(unstarted.length, 3, "Exactly 3 devices must remain NOT_STARTED");
      for (const d of unstarted) {
        assert.equal(d.implementationStatus, "NOT_STARTED", `${d.profileId} must stay NOT_STARTED`);
      }
      const j2000 = unstarted.find(d => d.profileId.includes("j2000"));
      assert.ok(j2000, "koden.j2000.identity-hold must remain in device-register.json");
      assert.equal(j2000.evidenceStatus, "identity-HOLD");

      // Repo-wide public runtime asset audit + direct FAR-2127 src/ & web/ tree checks
      const {auditPublicRuntimeAssets} = await loadFarModule("tools/verify_public_runtime_assets.mjs", ["auditPublicRuntimeAssets"]);
      const audit = await auditPublicRuntimeAssets();
      assert.equal(audit.status, "PASS", "auditPublicRuntimeAssets() must PASS repo-wide");

      await requireWorkspaceFile("src/devices/far2127/spec.mjs");
      await requireWorkspaceFile("web/far2127/index.html");
      const allowedSrc = new Set([".mjs", ".js"]);
      const allowedWeb = new Set([".html", ".mjs", ".js", ".css", ".svg"]);

      for (const [dir, allowed] of [["src/devices/far2127", allowedSrc], ["web/far2127", allowedWeb]]) {
        const entries = await walkTreeEntries(dir);
        assert.ok(entries.some(e => !e.isDir), `${dir} must contain files`);
        for (const e of entries) {
          assert.equal(e.stat.isSymbolicLink(), false, `Symlink forbidden: ${e.rel}`);
          assert.equal(e.name.startsWith("."), false, `Dotfile forbidden: ${e.rel}`);
          if (!e.isDir) {
            assert.ok(allowed.has(path.extname(e.name).toLowerCase()), `Disallowed extension in ${dir}: ${e.rel}`);
            assert.ok(e.stat.size <= 4_000_000, `File exceeds 4 MB limit: ${e.rel} (${e.stat.size} bytes)`);
          }
        }
      }
    },
  },

  {
    id: "T2-200",
    name: "Chay-FAR2127.bat Space/%/#-Safe URI Guard, package.json Zero Runtime Dependencies & CI Workflow FAR-2127 Verification",
    features: ["F38"],
    edgeCases: [],
    async run() {
      // (1) Windows 1-click offline launcher guard
      const bat = await readWorkspaceText("Chay-FAR2127.bat");
      assert.match(bat, /setlocal\s+EnableDelayedExpansion/i, "Chay-FAR2127.bat must enable DelayedExpansion");
      assert.match(bat, /%%25/, "Chay-FAR2127.bat must escape percent signs as %%25");
      assert.match(bat, /%%23/, "Chay-FAR2127.bat must escape hash signs as %%23");
      assert.match(bat, /%%20/, "Chay-FAR2127.bat must escape spaces as %%20");
      const pctIdx = bat.indexOf("%%25");
      const hashIdx = bat.indexOf("%%23");
      const spcIdx = bat.indexOf("%%20");
      assert.ok(
        pctIdx >= 0 && pctIdx < hashIdx && pctIdx < spcIdx,
        "Chay-FAR2127.bat must escape %%25 before %%23 and %%20 to prevent double-encoding",
      );
      assert.match(bat, /endlocal/i, "Chay-FAR2127.bat must close with endlocal");
      assert.doesNotMatch(bat, /%%%%20%%/, "Chay-FAR2127.bat must not contain broken quadruple-percent URI encoding");
      assert.match(bat, /FAR-2127-Standalone\.html/, "Chay-FAR2127.bat must target FAR-2127-Standalone.html");

      // (2) package.json zero runtime dependencies & FAR-2127 scripts
      const pkg = await readWorkspaceJson("package.json");
      assert.equal(pkg.type, "module", "package.json must enforce native ESM (\"type\": \"module\")");
      const depCount = pkg.dependencies ? Object.keys(pkg.dependencies).length : 0;
      assert.equal(depCount, 0, `Zero third-party runtime dependencies allowed, found ${depCount}`);
      assert.ok(typeof pkg.scripts?.["build:standalone:far2127"] === "string", "package.json missing script build:standalone:far2127");
      assert.ok(typeof pkg.scripts?.["test:e2e:far2127"] === "string", "package.json missing script test:e2e:far2127");

      // (3) CI workflow includes FAR-2127 standalone --check and test:e2e:far2127
      const ci = await readWorkspaceText(".github/workflows/ci.yml");
      assert.match(
        ci,
        /build_far2127_standalone\.mjs\s+--check|build:standalone:far2127/,
        ".github/workflows/ci.yml must verify FAR-2127 standalone bundler",
      );
      assert.match(
        ci,
        /test:e2e:far2127|run_far2127_e2e\.mjs/,
        ".github/workflows/ci.yml must run FAR-2127 E2E verification",
      );
    },
  },
];
