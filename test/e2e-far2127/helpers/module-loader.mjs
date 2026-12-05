/**
 * Strictly opaque-box lazy module & file loader for FURUNO FAR-2127 E2E tests.
 * Zero top-level imports of src/devices/far2127/*, web/far2127/*, or tools/build_far2127_standalone.mjs.
 * Never returns null or silently skips missing files/modules/exports; always throws E2eTargetError.
 */
import {existsSync, realpathSync, statSync} from "node:fs";
import {readFile} from "node:fs/promises";
import path from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export const REAL_REPO_ROOT = realpathSync(REPO_ROOT);

export class E2eTargetError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "E2eTargetError";
    this.code = code;
    this.details = details;
  }
}

export function isInsideRoot(rootDir, candidatePath) {
  const rel = path.relative(rootDir, candidatePath);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function resolveWorkspacePath(relPath) {
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.includes("\0")) {
    throw new E2eTargetError(
      "E2E_MISSING_FILE",
      `Invalid workspace path: ${String(relPath)}`,
      {relPath},
    );
  }
  const absPath = path.resolve(REPO_ROOT, relPath);
  if (!isInsideRoot(REPO_ROOT, absPath)) {
    throw new E2eTargetError(
      "E2E_MISSING_FILE",
      `Workspace path escapes repository root: ${relPath}`,
      {relPath, absPath},
    );
  }
  if (existsSync(absPath)) {
    let realTarget;
    try {
      realTarget = realpathSync(absPath);
    } catch (err) {
      throw new E2eTargetError(
        "E2E_MISSING_FILE",
        `Workspace path cannot be resolved safely: ${relPath}`,
        {relPath, absPath, cause: err},
      );
    }
    if (!isInsideRoot(REAL_REPO_ROOT, realTarget)) {
      throw new E2eTargetError(
        "E2E_MISSING_FILE",
        `Workspace path escapes repository root via symlink: ${relPath}`,
        {relPath, absPath, realTarget},
      );
    }
  }
  return absPath;
}

/**
 * Dynamically imports a workspace ES module relative to REPO_ROOT and verifies required exports.
 * NEVER returns null or silently passes on missing files/exports.
 */
export async function loadFarModule(relPath, requiredExports = []) {
  const absPath = resolveWorkspacePath(relPath);
  if (!existsSync(absPath)) {
    throw new E2eTargetError(
      "E2E_MISSING_MODULE",
      `Target module not yet implemented: ${relPath} (expected exports: ${requiredExports.join(", ") || "<any>"})`,
      {relPath, absPath, requiredExports},
    );
  }
  let mod;
  try {
    mod = await import(pathToFileURL(absPath).href);
  } catch (err) {
    throw new E2eTargetError(
      "E2E_MODULE_LOAD_ERROR",
      `Failed to import ${relPath}: ${err instanceof Error ? err.message : String(err)}`,
      {relPath, absPath, cause: err},
    );
  }
  const missing = requiredExports.filter(name => !Object.hasOwn(mod, name) || mod[name] === undefined);
  if (missing.length > 0) {
    const available = Object.keys(mod).sort();
    throw new E2eTargetError(
      "E2E_MISSING_EXPORT",
      `Module ${relPath} missing export(s): ${missing.join(", ")} (available: ${available.join(", ")})`,
      {relPath, missing, available},
    );
  }
  return mod;
}

/**
 * Verifies a workspace file exists (and optionally non-empty) and returns { absPath, relPath, size }.
 * Throws E2eTargetError("E2E_MISSING_FILE", ...) if absent, non-file, or empty.
 */
export async function requireWorkspaceFile(relPath, {nonEmpty = true, hint = ""} = {}) {
  const absPath = resolveWorkspacePath(relPath);
  if (!existsSync(absPath)) {
    throw new E2eTargetError(
      "E2E_MISSING_FILE",
      `Required workspace file not found: ${relPath}${hint ? ` (${hint})` : ""}`,
      {relPath, absPath},
    );
  }
  const info = statSync(absPath);
  if (!info.isFile()) {
    throw new E2eTargetError(
      "E2E_MISSING_FILE",
      `Required workspace path is not a regular file: ${relPath}`,
      {relPath, absPath},
    );
  }
  if (nonEmpty && info.size === 0) {
    throw new E2eTargetError(
      "E2E_MISSING_FILE",
      `Required workspace file is empty (0 bytes): ${relPath}`,
      {relPath, absPath, size: info.size},
    );
  }
  return {absPath, relPath, size: info.size};
}

/**
 * Reads a required UTF-8 workspace file, throwing E2eTargetError("E2E_MISSING_FILE") if absent.
 */
export async function readWorkspaceText(relPath, opts = {}) {
  const {absPath} = await requireWorkspaceFile(relPath, opts);
  return readFile(absPath, "utf8");
}

export async function readWorkspaceJson(relPath, opts = {}) {
  const text = await readWorkspaceText(relPath, opts);
  return JSON.parse(text);
}

// Contracted FAR-2127 export lists grounded in PROJECT.md § Interface Contracts
export const FAR2127_SPEC_EXPORTS = Object.freeze([
  "FAR2127_ID",
  "FAR2127_PROFILE_REVISION",
  "FAR2127_SCREEN_GEOMETRY",
  "FAR2127_SCREEN_BOXES",
  "hitTestFar2127Screen",
]);

export const FAR2127_SCENARIOS_EXPORTS = Object.freeze([
  "FAR2127_SCENARIOS",
  "FAR2127_BRIDGE_SYNC_SCENARIO",
  "getFar2127ScenarioById",
  "createCustomFar2127Scenario",
]);

export const FAR2127_SIGNAL_EXPORTS = Object.freeze([
  "evaluateFar2127PolarEchoGrid",
  "stepFar2127Trails",
]);

export const FAR2127_I18N_EXPORTS = Object.freeze([]);

export const FAR2127_ARPA_AIS_EXPORTS = Object.freeze([
  "initialFar2127ArpaAisState",
  "acquireFar2127ArpaTarget",
  "cancelFar2127ArpaTarget",
  "toggleFar2127RefTarget",
  "stepFar2127ArpaAis",
  "computeFar2127TrialManeuver",
  "sortFar2127TargetList",
  "encodeFar2127NmeaSentences",
]);

export const FAR2127_MODEL_EXPORTS = Object.freeze([
  "encodeFar2127Settings",
  "decodeFar2127Settings",
  "probeFar2127",
]);

export const FAR2127_ADAPTER_EXPORTS = Object.freeze([
  "FAR2127_ADAPTER",
]);

export const FAR2127_LESSONS_EXPORTS = Object.freeze([
  "FAR2127_TRAINING_LESSONS",
  "assessFar2127Lesson",
]);

export const FAR2127_PPI_RENDERER_EXPORTS = Object.freeze([]);

export const FAR2127_BUNDLER_EXPORTS = Object.freeze([]);

// Shared core & peer-device export contracts
export const CORE_PROTOCOL_EXPORTS = Object.freeze([
  "CORE_CONTRACT_VERSION",
  "EVENT_SCHEMA_VERSION",
  "REPLAY_ENVELOPE_VERSION",
  "TICK_DURATION_MS",
  "classifyHoldDurationMs",
  "fingerprint",
  "stableSerialize",
  "validateInput",
]);

export const CORE_SESSION_EXPORTS = Object.freeze([
  "createSession",
  "dispatch",
  "replay",
  "reset",
  "createReplayEnvelope",
  "sessionHash",
]);

export const CORE_SCENARIO_EXPORTS = Object.freeze([
  "TRAINING_SCENARIO",
  "streamSeed",
  "noise01",
  "observeTrainingStatus",
]);

export const CORE_MARITIME_WORLD_EXPORTS = Object.freeze([
  "DEFAULT_BRIDGE_WORLD_SCENARIO",
  "MARITIME_WORLD_VERSION",
  "NMEA_BUS_CONTRACT_VERSION",
  "initialMaritimeWorldState",
  "advanceMaritimeWorld",
  "computeTargetEncounter",
  "projectMaritimeSensorBus",
  "formatNmeaSentence",
  "nmeaChecksum",
]);

export const CORE_DEVICE_RUNTIME_EXPORTS = Object.freeze([
  "BRIDGE_RUNTIME_VERSION",
  "createBridgeSession",
  "dispatchBridgeInput",
  "bridgeSessionHash",
  "createBridgeReplay",
  "replayBridgeSession",
]);

// Lazy FAR-2127 target loaders
export const loadSpec = () => loadFarModule("src/devices/far2127/spec.mjs", FAR2127_SPEC_EXPORTS);
export const loadScenarios = () => loadFarModule("src/devices/far2127/scenarios.mjs", FAR2127_SCENARIOS_EXPORTS);
export const loadSignal = () => loadFarModule("src/devices/far2127/radar-signal.mjs", FAR2127_SIGNAL_EXPORTS);
export const loadArpaAis = () => loadFarModule("src/devices/far2127/arpa-ais.mjs", FAR2127_ARPA_AIS_EXPORTS);
export const loadModel = () => loadFarModule("src/devices/far2127/model.mjs", FAR2127_MODEL_EXPORTS);
export const loadAdapter = () => loadFarModule("src/devices/far2127/adapter.mjs", FAR2127_ADAPTER_EXPORTS);
export const loadLessons = () => loadFarModule("src/devices/far2127/lessons.mjs", FAR2127_LESSONS_EXPORTS);
export const loadPpiRenderer = (requiredExports = FAR2127_PPI_RENDERER_EXPORTS) =>
  loadFarModule("web/far2127/ppi-renderer.mjs", requiredExports);
export const loadBundler = (requiredExports = FAR2127_BUNDLER_EXPORTS) =>
  loadFarModule("tools/build_far2127_standalone.mjs", requiredExports);

export async function loadI18n(requiredExports = FAR2127_I18N_EXPORTS) {
  const mod = await loadFarModule("src/devices/far2127/i18n.mjs", requiredExports);
  const definedKeys = Object.keys(mod).filter(k => mod[k] !== undefined);
  if (definedKeys.length === 0) {
    throw new E2eTargetError(
      "E2E_MISSING_EXPORT",
      "Module src/devices/far2127/i18n.mjs exported zero defined symbols",
      {relPath: "src/devices/far2127/i18n.mjs", available: []},
    );
  }
  return mod;
}

/**
 * Resolves FAR2127_NOISE_STREAM ("sensor:far2127:radar-v1") checking spec.mjs first,
 * then radar-signal.mjs, throwing E2E_MISSING_EXPORT if neither exports a non-empty string.
 */
export async function loadFarNoiseStream() {
  const candidates = [
    "src/devices/far2127/spec.mjs",
    "src/devices/far2127/radar-signal.mjs",
  ];
  let lastMissingModuleErr = null;
  for (const relPath of candidates) {
    try {
      const mod = await loadFarModule(relPath, []);
      if (typeof mod.FAR2127_NOISE_STREAM === "string" && mod.FAR2127_NOISE_STREAM.trim().length > 0) {
        return {noiseStream: mod.FAR2127_NOISE_STREAM, source: relPath};
      }
    } catch (err) {
      if (err instanceof E2eTargetError && err.code === "E2E_MISSING_MODULE") {
        lastMissingModuleErr = err;
        continue;
      }
      throw err;
    }
  }
  if (lastMissingModuleErr) {
    throw lastMissingModuleErr;
  }
  throw new E2eTargetError(
    "E2E_MISSING_EXPORT",
    "Neither src/devices/far2127/spec.mjs nor src/devices/far2127/radar-signal.mjs exports non-empty FAR2127_NOISE_STREAM",
    {candidates, exportName: "FAR2127_NOISE_STREAM"},
  );
}

// Lazy shared-core & peer-device loaders
export const loadCoreProtocol = () => loadFarModule("src/core/protocol.mjs", CORE_PROTOCOL_EXPORTS);
export const loadCoreSession = () => loadFarModule("src/core/session.mjs", CORE_SESSION_EXPORTS);
export const loadCoreScenario = () => loadFarModule("src/core/scenario.mjs", CORE_SCENARIO_EXPORTS);
export const loadCoreMaritimeWorld = () => loadFarModule("src/core/maritime-world.mjs", CORE_MARITIME_WORLD_EXPORTS);
export const loadCoreDeviceRuntime = () => loadFarModule("src/core/device-runtime.mjs", CORE_DEVICE_RUNTIME_EXPORTS);
export const loadFcv588Adapter = () => loadFarModule("src/devices/fcv588/adapter.mjs", ["FCV588_ADAPTER"]);
export const loadMdc2060Adapter = () => loadFarModule("src/devices/mdc2060/adapter.mjs", ["MDC2060_ADAPTER"]);
