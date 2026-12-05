/**
 * Opaque-box core session & multi-device bridge driver for FURUNO FAR-2127 E2E tests.
 * Re-exports unmodified src/core/* APIs and peer device adapters (FCV-588, MDC-2060).
 * ZERO imports of src/devices/far2127/*.
 */
import assert from "node:assert/strict";
import {
  BRIDGE_RUNTIME_VERSION,
  bridgeSessionHash,
  createBridgeReplay,
  createBridgeSession,
  dispatchBridgeInput,
  replayBridgeSession,
} from "../../../src/core/device-runtime.mjs";
import {
  DEFAULT_BRIDGE_WORLD_SCENARIO,
  MARITIME_WORLD_VERSION,
  NMEA_BUS_CONTRACT_VERSION,
  advanceMaritimeWorld,
  computeTargetEncounter,
  formatNmeaSentence,
  initialMaritimeWorldState,
  nmeaChecksum,
  projectMaritimeSensorBus,
} from "../../../src/core/maritime-world.mjs";
import {
  CORE_CONTRACT_VERSION,
  EVENT_SCHEMA_VERSION,
  REPLAY_ENVELOPE_VERSION,
  TICK_DURATION_MS,
  classifyHoldDurationMs,
  fingerprint,
  stableSerialize,
  validateInput,
} from "../../../src/core/protocol.mjs";
import {
  TRAINING_SCENARIO,
  noise01,
  observeTrainingStatus,
  streamSeed,
} from "../../../src/core/scenario.mjs";
import {
  createReplayEnvelope,
  createSession,
  dispatch,
  replay,
  reset,
  sessionHash,
} from "../../../src/core/session.mjs";
import {FCV588_ADAPTER} from "../../../src/devices/fcv588/adapter.mjs";
import {MDC2060_ADAPTER} from "../../../src/devices/mdc2060/adapter.mjs";

export {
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
  TRAINING_SCENARIO,
  advanceMaritimeWorld,
  bridgeSessionHash,
  classifyHoldDurationMs,
  computeTargetEncounter,
  createBridgeReplay,
  createBridgeSession,
  createReplayEnvelope,
  createSession,
  dispatch,
  dispatchBridgeInput,
  fingerprint,
  formatNmeaSentence,
  initialMaritimeWorldState,
  nmeaChecksum,
  noise01,
  observeTrainingStatus,
  projectMaritimeSensorBus,
  replay,
  replayBridgeSession,
  reset,
  sessionHash,
  stableSerialize,
  streamSeed,
  validateInput,
};

export function assertDeepFrozen(value, label = "object", seen = new WeakSet()) {
  if (!value || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, `${label} must be Object.freeze()d`);
  for (const key of Object.keys(value)) {
    assertDeepFrozen(value[key], `${label}.${key}`, seen);
  }
}

/**
 * Strictly validates that a deviceState/probe tree is pure canonical JSON data per PROJECT.md:
 * rejects -0, NaN, +/-Infinity, undefined, functions, symbols, bigint, ArrayBuffer/TypedArrays,
 * Map/Set/WeakMap/WeakSet, Date/RegExp/Error, non-plain prototypes, symbol keys,
 * non-enumerable/accessor descriptors, sparse or extra-property arrays, and cyclic references.
 */
export function assertCanonicalJsonValue(value, label = "deviceState") {
  const activeAncestors = new WeakSet();

  function walk(node, pathLabel) {
    if (node === null) return;
    const t = typeof node;
    if (t === "boolean" || t === "string") return;
    if (t === "number") {
      if (!Number.isFinite(node)) {
        assert.fail(`${pathLabel} contains non-finite number (${String(node)})`);
      }
      if (Object.is(node, -0)) {
        assert.fail(`${pathLabel} contains negative zero (-0)`);
      }
      return;
    }
    if (t === "undefined" || t === "function" || t === "symbol" || t === "bigint") {
      assert.fail(`${pathLabel} contains non-JSON primitive type "${t}"`);
    }
    if (activeAncestors.has(node)) {
      assert.fail(`${pathLabel} contains a cyclic object reference`);
    }
    if (ArrayBuffer.isView(node) || node instanceof ArrayBuffer) {
      assert.fail(`${pathLabel} contains binary buffer/typed array (${node.constructor?.name ?? "ArrayBufferView"})`);
    }
    if (node instanceof Map || node instanceof Set || node instanceof WeakMap || node instanceof WeakSet) {
      assert.fail(`${pathLabel} contains disallowed collection (${node.constructor?.name ?? "Collection"})`);
    }
    if (node instanceof Date || node instanceof RegExp || node instanceof Error) {
      assert.fail(`${pathLabel} contains non-plain object (${node.constructor?.name ?? "Object"})`);
    }

    activeAncestors.add(node);
    try {
      if (Array.isArray(node)) {
        if (Object.getPrototypeOf(node) !== Array.prototype) {
          assert.fail(`${pathLabel} is a non-plain Array subclass`);
        }
        const ownKeys = Reflect.ownKeys(node);
        if (ownKeys.length !== node.length + 1) {
          assert.fail(`${pathLabel} array has sparse slots, symbol keys, or extra own properties`);
        }
        for (let i = 0; i < node.length; i++) {
          const desc = Object.getOwnPropertyDescriptor(node, String(i));
          if (!desc || !desc.enumerable || !Object.hasOwn(desc, "value")) {
            assert.fail(`${pathLabel}[${i}] is sparse, non-enumerable, or an accessor`);
          }
          walk(desc.value, `${pathLabel}[${i}]`);
        }
        return;
      }

      const proto = Object.getPrototypeOf(node);
      if (proto !== Object.prototype && proto !== null) {
        assert.fail(`${pathLabel} has non-plain prototype (${node.constructor?.name ?? "unknown"})`);
      }
      if (Object.getOwnPropertySymbols(node).length > 0) {
        assert.fail(`${pathLabel} contains symbol keys`);
      }
      for (const key of Object.getOwnPropertyNames(node)) {
        const desc = Object.getOwnPropertyDescriptor(node, key);
        if (!desc || !desc.enumerable || !Object.hasOwn(desc, "value")) {
          assert.fail(`${pathLabel}.${key} is non-enumerable or an accessor getter/setter`);
        }
        walk(desc.value, `${pathLabel}.${key}`);
      }
    } finally {
      activeAncestors.delete(node);
    }
  }

  walk(value, label);
}

export function deepCloneFreeze(value) {
  const cloned = structuredClone(value);
  const freezeRec = node => {
    if (!node || typeof node !== "object" || Object.isFrozen(node)) return node;
    for (const k of Object.keys(node)) freezeRec(node[k]);
    return Object.freeze(node);
  };
  return freezeRec(cloned);
}

export function assertValidNmeaSentence(sentence, expectedHeader = null) {
  assert.equal(typeof sentence, "string", "NMEA sentence must be a string");
  assert.match(
    sentence,
    /^\$[A-Z]{5},[\x20-\x23\x25-\x29\x2B-\x7E]*\*[0-9A-F]{2}$/,
    `Malformed NMEA-0183 sentence: ${sentence}`,
  );
  const starIdx = sentence.lastIndexOf("*");
  const body = sentence.slice(1, starIdx);
  const checksumHex = sentence.slice(starIdx + 1);
  assert.equal(
    checksumHex,
    nmeaChecksum(body),
    `NMEA checksum mismatch for ${sentence}: expected ${nmeaChecksum(body)}, got ${checksumHex}`,
  );
  if (expectedHeader) {
    assert.ok(
      sentence.startsWith(`$${expectedHeader},`),
      `Expected NMEA header $${expectedHeader}, got ${sentence}`,
    );
  }
}

/**
 * Locates the center of an interactive SXGA screen box from FAR2127_SCREEN_BOXES
 * regardless of whether the target exposes an Array of box objects or a keyed Object map.
 */
export function findScreenBoxCenter(boxId, screenBoxes) {
  if (typeof boxId !== "string" || !boxId.trim()) {
    throw new TypeError(`findScreenBoxCenter requires non-empty string boxId, got ${String(boxId)}`);
  }
  if (!screenBoxes || typeof screenBoxes !== "object") {
    throw new TypeError("findScreenBoxCenter requires FAR2127_SCREEN_BOXES array or map");
  }
  let raw = null;
  if (Array.isArray(screenBoxes)) {
    raw = screenBoxes.find(b => b && (b.id === boxId || b.boxId === boxId || b.key === boxId)) ?? null;
  } else if (screenBoxes instanceof Map) {
    raw = screenBoxes.get(boxId) ?? null;
  } else if (Object.hasOwn(screenBoxes, boxId)) {
    raw = screenBoxes[boxId];
  }
  if (!raw || typeof raw !== "object") {
    throw new Error(`Screen box "${boxId}" not found in FAR2127_SCREEN_BOXES`);
  }
  const rectObj = raw.rect && typeof raw.rect === "object" ? raw.rect : raw;
  const x = rectObj.x ?? rectObj.left;
  const y = rectObj.y ?? rectObj.top;
  const w = rectObj.w ?? rectObj.width ?? (Number.isFinite(rectObj.right) && Number.isFinite(x) ? rectObj.right - x : undefined);
  const h = rectObj.h ?? rectObj.height ?? (Number.isFinite(rectObj.bottom) && Number.isFinite(y) ? rectObj.bottom - y : undefined);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    throw new Error(`Screen box "${boxId}" has invalid geometry: ${JSON.stringify(raw)}`);
  }
  return {
    boxId,
    x: Math.round(x + w / 2),
    y: Math.round(y + h / 2),
    rect: {x, y, w, h},
  };
}

function splitPointerChunks(dx, dy) {
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
    throw new RangeError(`pointer deltas must be finite, got (${dx}, ${dy})`);
  }
  if (dx === 0 && dy === 0) return [];
  const normZero = v => (Object.is(v, -0) ? 0 : v);
  const maxMag = Math.max(Math.abs(dx), Math.abs(dy));
  const isIntPair = Number.isInteger(dx) && Number.isInteger(dy);
  let count = Math.max(1, Math.ceil(maxMag / 500));
  if (count === 1) {
    return [{dx: normZero(dx), dy: normZero(dy)}];
  }
  if (!isIntPair && maxMag / count > 499.999999) {
    count += 1;
  }
  const chunks = [];
  let accX = 0;
  let accY = 0;
  for (let i = 1; i <= count; i++) {
    const targetX = i === count ? dx : (isIntPair ? Math.trunc((dx * i) / count) : (dx * i) / count);
    const targetY = i === count ? dy : (isIntPair ? Math.trunc((dy * i) / count) : (dy * i) / count);
    const stepX = normZero(targetX - accX);
    const stepY = normZero(targetY - accY);
    accX = targetX;
    accY = targetY;
    if (stepX !== 0 || stepY !== 0) {
      chunks.push({dx: stepX, dy: stepY});
    }
  }
  return chunks;
}

/**
 * Round-trips a settings patch through encodeFar2127Settings -> patcher -> decodeFar2127Settings -> restoreSettings.
 */
export function applySettingsViaCodecRestore(driver, modelMod, patcher, id = driver?.targetId) {
  if (!driver || typeof driver.state !== "function" || typeof driver.restoreSettings !== "function") {
    throw new TypeError("applySettingsViaCodecRestore requires a FAR-2127 session/bridge driver");
  }
  if (!modelMod || typeof modelMod.encodeFar2127Settings !== "function" || typeof modelMod.decodeFar2127Settings !== "function") {
    throw new TypeError("applySettingsViaCodecRestore requires modelMod with encodeFar2127Settings and decodeFar2127Settings");
  }
  if (typeof patcher !== "function") {
    throw new TypeError("applySettingsViaCodecRestore requires a patcher(draft) function");
  }
  const encoded = modelMod.encodeFar2127Settings(driver.state(id));
  const draft = structuredClone(encoded);
  const patched = patcher(draft);
  const payload = patched !== undefined ? patched : draft;
  const decoded = modelMod.decodeFar2127Settings(payload);
  return driver.restoreSettings(decoded, id);
}

/**
 * Multi-device bridge driver supporting 1-device FAR-2127 or 3-device FCV-588 + MDC-2060 + FAR-2127 Bridge Sync.
 * Synchronized ticks ALWAYS target "bridge" and auto-chunk to <= 20 steps per f1-core-7 bounds.
 */
export function createFarBridgeDriver({
  adapter,
  extraAdapters = [],
  adapters = null,
  scenario = DEFAULT_BRIDGE_WORLD_SCENARIO,
  targetId = adapter?.id,
}) {
  const orderedAdapters = adapters ? [...adapters] : (adapter ? [adapter, ...extraAdapters] : []);
  if (orderedAdapters.length === 0) {
    throw new TypeError("createFarBridgeDriver requires adapter or non-empty adapters");
  }
  if (!scenario) {
    throw new TypeError("createFarBridgeDriver requires explicit scenario");
  }
  const resolvedTargetId = targetId ?? orderedAdapters[0].id;
  let bridge = createBridgeSession(orderedAdapters, scenario);

  const driver = {
    get bridge() {
      return bridge;
    },
    get adapter() {
      return orderedAdapters.find(a => a.id === resolvedTargetId) ?? orderedAdapters[0];
    },
    get adapters() {
      return orderedAdapters;
    },
    get scenario() {
      return scenario;
    },
    get targetId() {
      return resolvedTargetId;
    },
    state(id = resolvedTargetId) {
      return bridge.devices[id].deviceState;
    },
    probe(id = resolvedTargetId) {
      const targetAdapter = orderedAdapters.find(a => a.id === id) ?? driver.adapter;
      return targetAdapter.probe(bridge.devices[id].deviceState);
    },
    bus() {
      return bridge.sensorBus;
    },
    world() {
      return bridge.maritimeWorld;
    },
    hash() {
      return bridgeSessionHash(bridge);
    },
    dispatch(input, id = resolvedTargetId) {
      bridge = dispatchBridgeInput(bridge, orderedAdapters, id, input, scenario);
      return bridge;
    },
    tick(totalSteps = 1) {
      if (!Number.isInteger(totalSteps) || totalSteps < 0) {
        throw new RangeError(`tick totalSteps must be a non-negative integer, got ${totalSteps}`);
      }
      let remaining = totalSteps;
      while (remaining > 0) {
        const chunk = Math.min(20, remaining);
        bridge = dispatchBridgeInput(bridge, orderedAdapters, "bridge", {kind: "tick", steps: chunk}, scenario);
        remaining -= chunk;
      }
      return bridge;
    },
    uiTick(elapsedMs, id = resolvedTargetId) {
      if (!Number.isInteger(elapsedMs) || elapsedMs < 0) {
        throw new RangeError(`uiTick elapsedMs must be a non-negative integer, got ${elapsedMs}`);
      }
      let remaining = elapsedMs;
      while (remaining > 0) {
        const chunk = Math.min(60000, remaining);
        driver.dispatch({kind: "ui-tick", elapsedMs: chunk}, id);
        remaining -= chunk;
      }
      return bridge;
    },
    press(control, id = resolvedTargetId) {
      return driver.dispatch({kind: "press", control}, id);
    },
    push(control, id = resolvedTargetId) {
      return driver.dispatch({kind: "push", control}, id);
    },
    down(control, id = resolvedTargetId) {
      return driver.dispatch({kind: "down", control}, id);
    },
    up(control, durationMs = 150, id = resolvedTargetId) {
      return driver.dispatch({kind: "up", control, durationMs}, id);
    },
    cancel(control, id = resolvedTargetId) {
      return driver.dispatch({kind: "cancel", control}, id);
    },
    holdPress(control, durationMs = 150, id = resolvedTargetId) {
      driver.down(control, id);
      return driver.up(control, durationMs, id);
    },
    holdCancel(control, id = resolvedTargetId) {
      driver.down(control, id);
      return driver.cancel(control, id);
    },
    rotate(control, steps, id = resolvedTargetId) {
      if (!Number.isInteger(steps) || steps === 0) {
        throw new RangeError(`rotate steps must be a non-zero integer, got ${steps}`);
      }
      const sign = steps > 0 ? 1 : -1;
      let remaining = Math.abs(steps);
      while (remaining > 0) {
        const chunk = Math.min(20, remaining) * sign;
        driver.dispatch({kind: "rotate", control, steps: chunk}, id);
        remaining -= Math.abs(chunk);
      }
      return bridge;
    },
    analog(control, value, id = resolvedTargetId) {
      return driver.dispatch({kind: "analog", control, value}, id);
    },
    pad(direction, control = "cursor_pad", id = resolvedTargetId) {
      return driver.dispatch({kind: "pad", control, direction}, id);
    },
    pointer(dx, dy, control = "trackball", id = resolvedTargetId) {
      for (const chunk of splitPointerChunks(dx, dy)) {
        driver.dispatch({kind: "pointer", control, dx: chunk.dx, dy: chunk.dy}, id);
      }
      return bridge;
    },
    touch(x, y, phase, control = "trackball", id = resolvedTargetId) {
      return driver.dispatch({kind: "touch", control, x, y, phase}, id);
    },
    keypad(key, control = "keypad", id = resolvedTargetId) {
      return driver.dispatch({kind: "keypad", control, key: String(key)}, id);
    },
    fixture(fixtureName, enabled, id = resolvedTargetId) {
      return driver.dispatch({kind: "training-fixture", fixture: fixtureName, enabled}, id);
    },
    restoreSettings(settings, id = resolvedTargetId) {
      return driver.dispatch({kind: "restore-settings", settings}, id);
    },
    powerOnToStandby({fastWarmup = false, skipWarmup = false, id = resolvedTargetId} = {}) {
      if (fastWarmup) driver.fixture("fastWarmup", true, id);
      driver.holdPress("power", 150, id);
      if (skipWarmup) {
        driver.fixture("skipWarmup", true, id);
      } else {
        driver.tick(fastWarmup ? 5 : 180);
      }
      return bridge;
    },
    powerOnToTransmit(opts = {}) {
      const id = opts.id ?? resolvedTargetId;
      driver.powerOnToStandby(opts);
      return driver.press("stby_tx", id);
    },
    powerOff(id = resolvedTargetId) {
      return driver.holdPress("power", 3200, id);
    },
    switchRcu(id = resolvedTargetId) {
      return driver.press("rcu_switch", id);
    },
    tapScreen(x, y, control = "trackball", id = resolvedTargetId) {
      driver.touch(x, y, "down", control, id);
      return driver.touch(x, y, "up", control, id);
    },
    clickScreenBox(boxId, screenBoxes, {button = "left", control = "trackball", id = resolvedTargetId} = {}) {
      const center = findScreenBoxCenter(boxId, screenBoxes);
      if (button === "tap" || button === "touch") {
        driver.tapScreen(center.x, center.y, control, id);
      } else {
        driver.touch(center.x, center.y, "move", control, id);
        if (button === "right") {
          driver.press("tb_right", id);
        } else if (button === "wheel") {
          driver.press("tb_wheel_push", id);
        } else {
          driver.press("tb_left", id);
        }
      }
      return center;
    },
    applySettingsViaCodecRestore(modelMod, patcher, id = resolvedTargetId) {
      return applySettingsViaCodecRestore(driver, modelMod, patcher, id);
    },
    verifyReplay() {
      const envelope = createBridgeReplay(bridge);
      const restored = replayBridgeSession(orderedAdapters, scenario, envelope);
      const expectedHash = bridgeSessionHash(bridge);
      const restoredHash = bridgeSessionHash(restored);
      assert.equal(restoredHash, expectedHash, "replayBridgeSession hash must match live bridgeSessionHash");
      return {envelope, restored, hash: expectedHash};
    },
    assertCanonicalState(id = resolvedTargetId) {
      const st = driver.state(id);
      assertCanonicalJsonValue(st, `deviceState(${id})`);
      stableSerialize(st);
      return fingerprint(st);
    },
    assertProbeParity(probeFn, id = resolvedTargetId) {
      const st = driver.state(id);
      const targetAdapter = orderedAdapters.find(a => a.id === id) ?? driver.adapter;
      assert.deepEqual(targetAdapter.probe(st), probeFn(st), "adapter.probe(state) must equal probeFar2127(state)");
    },
  };

  return driver;
}

/**
 * Single-device deterministic session driver wrapping src/core/session.mjs.
 */
export function createFarSingleDriver({adapter, scenario = DEFAULT_BRIDGE_WORLD_SCENARIO}) {
  if (!adapter) throw new TypeError("createFarSingleDriver requires adapter");
  if (!scenario) throw new TypeError("createFarSingleDriver requires scenario");
  let session = createSession(adapter, scenario);

  const driver = {
    get session() {
      return session;
    },
    get adapter() {
      return adapter;
    },
    get targetId() {
      return adapter.id;
    },
    get scenario() {
      return scenario;
    },
    state() {
      return session.deviceState;
    },
    probe() {
      return adapter.probe(session.deviceState);
    },
    hash() {
      return sessionHash(session);
    },
    dispatch(input) {
      session = dispatch(session, adapter, input, scenario);
      return session;
    },
    tick(totalSteps = 1) {
      if (!Number.isInteger(totalSteps) || totalSteps < 0) {
        throw new RangeError(`tick totalSteps must be a non-negative integer, got ${totalSteps}`);
      }
      let remaining = totalSteps;
      while (remaining > 0) {
        const chunk = Math.min(20, remaining);
        session = dispatch(session, adapter, {kind: "tick", steps: chunk}, scenario);
        remaining -= chunk;
      }
      return session;
    },
    uiTick(elapsedMs) {
      if (!Number.isInteger(elapsedMs) || elapsedMs < 0) {
        throw new RangeError(`uiTick elapsedMs must be a non-negative integer, got ${elapsedMs}`);
      }
      let remaining = elapsedMs;
      while (remaining > 0) {
        const chunk = Math.min(60000, remaining);
        driver.dispatch({kind: "ui-tick", elapsedMs: chunk});
        remaining -= chunk;
      }
      return session;
    },
    press(control) {
      return driver.dispatch({kind: "press", control});
    },
    push(control) {
      return driver.dispatch({kind: "push", control});
    },
    down(control) {
      return driver.dispatch({kind: "down", control});
    },
    up(control, durationMs = 150) {
      return driver.dispatch({kind: "up", control, durationMs});
    },
    cancel(control) {
      return driver.dispatch({kind: "cancel", control});
    },
    holdPress(control, durationMs = 150) {
      driver.down(control);
      return driver.up(control, durationMs);
    },
    holdCancel(control) {
      driver.down(control);
      return driver.cancel(control);
    },
    rotate(control, steps) {
      if (!Number.isInteger(steps) || steps === 0) {
        throw new RangeError(`rotate steps must be a non-zero integer, got ${steps}`);
      }
      const sign = steps > 0 ? 1 : -1;
      let remaining = Math.abs(steps);
      while (remaining > 0) {
        const chunk = Math.min(20, remaining) * sign;
        driver.dispatch({kind: "rotate", control, steps: chunk});
        remaining -= Math.abs(chunk);
      }
      return session;
    },
    analog(control, value) {
      return driver.dispatch({kind: "analog", control, value});
    },
    pad(direction, control = "cursor_pad") {
      return driver.dispatch({kind: "pad", control, direction});
    },
    pointer(dx, dy, control = "trackball") {
      for (const chunk of splitPointerChunks(dx, dy)) {
        driver.dispatch({kind: "pointer", control, dx: chunk.dx, dy: chunk.dy});
      }
      return session;
    },
    touch(x, y, phase, control = "trackball") {
      return driver.dispatch({kind: "touch", control, x, y, phase});
    },
    keypad(key, control = "keypad") {
      return driver.dispatch({kind: "keypad", control, key: String(key)});
    },
    fixture(fixtureName, enabled) {
      return driver.dispatch({kind: "training-fixture", fixture: fixtureName, enabled});
    },
    restoreSettings(settings) {
      return driver.dispatch({kind: "restore-settings", settings});
    },
    powerOnToStandby({fastWarmup = false, skipWarmup = false} = {}) {
      if (fastWarmup) driver.fixture("fastWarmup", true);
      driver.holdPress("power", 150);
      if (skipWarmup) {
        driver.fixture("skipWarmup", true);
      } else {
        driver.tick(fastWarmup ? 5 : 180);
      }
      return session;
    },
    powerOnToTransmit(opts = {}) {
      driver.powerOnToStandby(opts);
      return driver.press("stby_tx");
    },
    powerOff() {
      return driver.holdPress("power", 3200);
    },
    switchRcu() {
      return driver.press("rcu_switch");
    },
    tapScreen(x, y, control = "trackball") {
      driver.touch(x, y, "down", control);
      return driver.touch(x, y, "up", control);
    },
    clickScreenBox(boxId, screenBoxes, {button = "left", control = "trackball"} = {}) {
      const center = findScreenBoxCenter(boxId, screenBoxes);
      if (button === "tap" || button === "touch") {
        driver.tapScreen(center.x, center.y, control);
      } else {
        driver.touch(center.x, center.y, "move", control);
        if (button === "right") {
          driver.press("tb_right");
        } else if (button === "wheel") {
          driver.press("tb_wheel_push");
        } else {
          driver.press("tb_left");
        }
      }
      return center;
    },
    applySettingsViaCodecRestore(modelMod, patcher) {
      return applySettingsViaCodecRestore(driver, modelMod, patcher);
    },
    verifyReplay() {
      const envelope = createReplayEnvelope(session);
      const restored = replay(adapter, scenario, envelope);
      const expectedHash = sessionHash(session);
      const restoredHash = sessionHash(restored);
      assert.equal(restoredHash, expectedHash, "replay() hash must match live sessionHash");
      return {envelope, restored, hash: expectedHash};
    },
    assertCanonicalState() {
      const st = driver.state();
      assertCanonicalJsonValue(st, `deviceState(${adapter.id})`);
      stableSerialize(st);
      return fingerprint(st);
    },
    assertProbeParity(probeFn) {
      const st = driver.state();
      assert.deepEqual(adapter.probe(st), probeFn(st), "adapter.probe(state) must equal probeFar2127(state)");
    },
  };

  return driver;
}

// ============================================================================
// Opaque-Box Probe-First Semantic Readers (probeFar2127 surface per PROJECT.md)
// ============================================================================

function unwrapProbe(source, id) {
  if (!source || typeof source !== "object") return {};
  if (typeof source.probe === "function") {
    return source.probe(id) ?? {};
  }
  return source;
}

function firstDefined(...values) {
  for (const v of values) {
    if (v !== undefined && v !== null) return v;
  }
  return null;
}

function firstFinite(...values) {
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return null;
}

export function asBool(value, fallback = false) {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const norm = value.trim().toLowerCase();
    if (["true", "on", "yes", "1", "active", "enabled"].includes(norm)) return true;
    if (["false", "off", "no", "0", "inactive", "disabled", ""].includes(norm)) return false;
  }
  return fallback;
}

export function getPowerMode(source, id) {
  const p = unwrapProbe(source, id);
  const raw = firstDefined(
    p.powerMode,
    p.powerState,
    p.power?.mode,
    p.power?.state,
    typeof p.power === "string" ? p.power : null,
    p.txState,
  );
  if (typeof raw === "string") {
    const norm = raw.trim().toLowerCase().replace(/[\s_-]+/g, "");
    if (norm === "off" || norm === "poweroff") return "off";
    if (norm === "warmup" || norm === "preheat" || norm === "warming") return "warmup";
    if (norm === "stby" || norm === "standby") return "standby";
    if (norm === "tx" || norm === "transmit" || norm === "transmitting") return "transmit";
    return norm;
  }
  if (p.power === false || p.powered === false) return "off";
  if (asBool(p.transmitting ?? p.tx)) return "transmit";
  if (asBool(p.warmingUp ?? p.warmupActive)) return "warmup";
  if (p.power === true || p.powered === true) return "standby";
  return "unknown";
}

export function getWarmupRemaining(source, id) {
  const p = unwrapProbe(source, id);
  return firstFinite(
    p.warmupRemainingSec,
    p.warmupSec,
    p.warmupRemaining,
    p.warmup?.remainingSec,
    p.warmup?.remaining,
    p.power?.warmupRemainingSec,
    p.power?.warmupSec,
  );
}

export function getRcuVariant(source, id) {
  const p = unwrapProbe(source, id);
  const raw = firstDefined(
    p.rcuVariant,
    p.rcu,
    p.controlUnit,
    p.controllerVariant,
    p.hardware?.rcuVariant,
    p.hardware?.rcu,
  );
  return typeof raw === "string" ? raw : null;
}

export function getRangeInfo(source, id) {
  const p = unwrapProbe(source, id);
  const r = p.range && typeof p.range === "object" ? p.range : {};
  return {
    rangeNm: firstFinite(p.rangeNm, r.rangeNm, r.nm, r.scaleNm, typeof p.range === "number" ? p.range : null),
    rangeUnit: firstDefined(p.rangeUnit, r.unit, r.rangeUnit),
    pulse: firstDefined(p.pulse, p.pulseLength, p.pulseWidth, r.pulse, r.pulseLength),
    ringIntervalNm: firstFinite(p.ringIntervalNm, r.ringIntervalNm, r.ringNm),
    ringCount: firstFinite(p.ringCount, r.ringCount, r.rings),
    imoMode: p.imoMode !== undefined ? asBool(p.imoMode) : (r.imoMode !== undefined ? asBool(r.imoMode) : null),
    ringsVisible: p.ringsVisible !== undefined ? asBool(p.ringsVisible) : (r.ringsVisible !== undefined ? asBool(r.ringsVisible) : null),
    offCenter: firstDefined(p.offCenter, r.offCenter),
    zoom: firstDefined(p.zoom, r.zoom),
  };
}

export function getPresentationInfo(source, id) {
  const p = unwrapProbe(source, id);
  const pres = p.presentation && typeof p.presentation === "object" ? p.presentation : {};
  const stab = p.stabilization && typeof p.stabilization === "object" ? p.stabilization : {};
  return {
    presentationMode: firstDefined(p.presentationMode, pres.mode, typeof p.presentation === "string" ? p.presentation : null, p.mode),
    motionMode: firstDefined(p.motionMode, pres.motionMode, pres.motion, p.motion),
    stabilization: firstDefined(
      typeof p.stabilization === "string" ? p.stabilization : null,
      p.stabilizationMode,
      stab.mode,
      pres.stabilization,
    ),
    speedSource: firstDefined(p.speedSource, stab.speedSource, pres.speedSource, p.spdSource),
    manualSpeedKn: firstFinite(p.manualSpeedKn, stab.manualSpeedKn, pres.manualSpeedKn),
    setDeg: firstFinite(p.setDeg, stab.setDeg, pres.setDeg),
    driftKn: firstFinite(p.driftKn, stab.driftKn, pres.driftKn),
    headingValid: p.headingValid !== undefined ? asBool(p.headingValid) : (pres.headingValid !== undefined ? asBool(pres.headingValid) : null),
    speedValid: p.speedValid !== undefined ? asBool(p.speedValid) : (pres.speedValid !== undefined ? asBool(pres.speedValid) : null),
  };
}

export function getDspInfo(source, id) {
  const p = unwrapProbe(source, id);
  const d = p.dsp && typeof p.dsp === "object" ? p.dsp : {};
  return {
    gain: firstFinite(p.gain, d.gain),
    acSea: firstFinite(p.acSea, p.sea, d.acSea, d.sea),
    acSeaAuto: asBool(firstDefined(p.acSeaAuto, d.acSeaAuto, d.seaAuto), false),
    acRain: firstFinite(p.acRain, p.rain, d.acRain, d.rain),
    acRainAuto: asBool(firstDefined(p.acRainAuto, d.acRainAuto, d.rainAuto), false),
    tune: firstFinite(p.tune, d.tune, d.tuning),
    tuneAuto: asBool(firstDefined(p.tuneAuto, d.tuneAuto, d.tuningAuto), false),
    ir: firstDefined(p.ir, d.ir),
    es: firstDefined(p.es, d.es),
    eav: firstDefined(p.eav, d.eav),
    noiseRej: asBool(firstDefined(p.noiseRej, p.noiseReject, d.noiseRej, d.noiseReject), false),
    secondEchoRej: asBool(firstDefined(p.secondEchoRej, p.secondTraceRej, d.secondEchoRej, d.secondTraceRej), false),
    wiper: firstDefined(p.wiper, d.wiper),
    sart: asBool(firstDefined(p.sart, p.sartMode, d.sart, d.sartMode), false),
    picture: firstDefined(p.picture, p.picturePreset, d.picture, d.picturePreset),
  };
}

export function getTrailInfo(source, id) {
  const p = unwrapProbe(source, id);
  const tr = p.trails && typeof p.trails === "object" ? p.trails : (p.trail && typeof p.trail === "object" ? p.trail : {});
  const time = firstDefined(p.trailTime, tr.time, tr.length, tr.duration);
  return {
    mode: firstDefined(p.trailMode, tr.mode),
    time,
    narrow: firstDefined(p.trailNarrow, tr.narrow),
    ownShipTrail: firstDefined(p.osTrail, p.ownShipTrail, tr.osTrail, tr.ownShipTrail),
    active: asBool(firstDefined(tr.active, p.trailsActive, Boolean(time) && String(time).toUpperCase() !== "OFF"), false),
  };
}

export function getDisplayInfo(source, id) {
  const p = unwrapProbe(source, id);
  const d = p.display && typeof p.display === "object" ? p.display : {};
  return {
    palette: firstDefined(p.palette, p.colorPalette, d.palette, d.colorPalette),
    echoColor: firstDefined(p.echoColor, d.echoColor),
    brill: firstFinite(p.brill, p.brilliance, d.brill, d.brilliance),
    panelDimmer: firstFinite(p.panelDimmer, d.panelDimmer, d.dimmer),
    hlOff: asBool(firstDefined(p.hlOff, p.headingLineOff, d.hlOff, d.headingLineOff), false),
    ownShipMark: firstDefined(p.ownShipMark, d.ownShipMark),
    sternMark: asBool(firstDefined(p.sternMark, d.sternMark), false),
    cursorSize: firstDefined(p.cursorSize, d.cursorSize, p.cursor?.size),
    guidance: firstDefined(p.guidance, d.guidance),
  };
}

export function getMeasurementInfo(source, id) {
  const p = unwrapProbe(source, id);
  const m = p.measurement && typeof p.measurement === "object" ? p.measurement : {};
  return {
    ebl1: firstDefined(p.ebl1, m.ebl1, p.ebl?.[0]),
    ebl2: firstDefined(p.ebl2, m.ebl2, p.ebl?.[1]),
    eblOffset: firstDefined(p.eblOffset, m.eblOffset),
    vrm1: firstDefined(p.vrm1, m.vrm1, p.vrm?.[0]),
    vrm2: firstDefined(p.vrm2, m.vrm2, p.vrm?.[1]),
    pi: firstDefined(p.pi, p.parallelIndex, m.pi, m.parallelIndex),
    cursor: firstDefined(p.cursor, m.cursor),
    marks: firstDefined(p.marks, p.radarMap, m.marks),
  };
}

export function getArpaInfo(source, id) {
  const p = unwrapProbe(source, id);
  const a = p.arpa && typeof p.arpa === "object" ? p.arpa : (p.tt && typeof p.tt === "object" ? p.tt : {});
  const targets = Array.isArray(a.targets) ? a.targets : (Array.isArray(p.arpaTargets) ? p.arpaTargets : []);
  return {
    targets,
    count: firstFinite(a.count, a.targetCount, p.arpaCount, targets.length) ?? 0,
    maxTargets: firstFinite(a.maxTargets, a.capacity, 100),
    az1: firstDefined(a.az1, p.az1),
    az2: firstDefined(a.az2, p.az2),
    vectorMode: firstDefined(a.vectorMode, p.vectorMode),
    vectorTimeMin: firstFinite(a.vectorTimeMin, p.vectorTimeMin),
    pastPosn: firstDefined(a.pastPosn, p.pastPosn),
    pastPosnCount: firstFinite(a.pastPosnCount, p.pastPosnCount),
    refTargets: Array.isArray(a.refTargets) ? a.refTargets : (Array.isArray(p.refTargets) ? p.refTargets : []),
    targetDataSlots: Array.isArray(a.targetDataSlots) ? a.targetDataSlots : (Array.isArray(p.targetDataSlots) ? p.targetDataSlots : []),
    targetList: firstDefined(a.targetList, p.targetList),
    lostCount: firstFinite(a.lostCount, p.lostTargetCount, targets.filter(t => String(t?.status ?? "").toUpperCase() === "LOST").length) ?? 0,
    fullAlarm: asBool(firstDefined(a.fullAlarm, a.targetFull, p.arpaFullAlarm), false),
  };
}

export function getTrialInfo(source, id) {
  const p = unwrapProbe(source, id);
  const tr = p.trial && typeof p.trial === "object" ? p.trial : (p.trialManeuver && typeof p.trialManeuver === "object" ? p.trialManeuver : {});
  const mode = firstDefined(tr.mode, p.trialMode, "OFF");
  return {
    mode,
    active: asBool(firstDefined(tr.active, p.trialActive, String(mode).toUpperCase() !== "OFF"), false),
    courseDeg: firstFinite(tr.courseDeg, tr.trialCourseDeg, p.trialCourseDeg),
    speedKn: firstFinite(tr.speedKn, tr.trialSpeedKn, p.trialSpeedKn),
    delayMin: firstFinite(tr.delayMin, tr.delay, p.trialDelayMin),
    turnRate: firstFinite(tr.turnRateDegPerSec, tr.turnRate, p.trialTurnRate),
    accel: firstFinite(tr.accelKnPerSec, tr.accel, p.trialAccel),
    targets: Array.isArray(tr.targets) ? tr.targets : (Array.isArray(tr.predictions) ? tr.predictions : []),
  };
}

export function getAisInfo(source, id) {
  const p = unwrapProbe(source, id);
  const a = p.ais && typeof p.ais === "object" ? p.ais : {};
  const targets = Array.isArray(a.targets) ? a.targets : (Array.isArray(p.aisTargets) ? p.aisTargets : []);
  return {
    enabled: asBool(firstDefined(a.enabled, a.display, p.aisEnabled), false),
    targets,
    count: firstFinite(a.count, a.targetCount, p.aisCount, targets.length) ?? 0,
    maxTargets: firstFinite(a.maxTargets, a.capacity, 1000),
    fusionEnabled: asBool(firstDefined(a.fusionEnabled, a.fusion?.enabled, p.fusionEnabled, p.fusion?.enabled), false),
    fusionPriority: firstDefined(a.fusionPriority, a.fusion?.priority, p.fusion?.priority),
    filters: firstDefined(a.filters, p.aisFilters),
    noCpaTcpaForAis: asBool(firstDefined(a.noCpaTcpaForAis, p.noCpaTcpaForAis), false),
    fullAlarm: asBool(firstDefined(a.fullAlarm, a.targetFull, p.aisFullAlarm), false),
  };
}

export function getAlarmInfo(source, id) {
  const p = unwrapProbe(source, id);
  const al = p.alarms && typeof p.alarms === "object" && !Array.isArray(p.alarms) ? p.alarms : {};
  const queue = Array.isArray(al.queue)
    ? al.queue
    : Array.isArray(al.active)
      ? al.active
      : Array.isArray(p.alarms)
        ? p.alarms
        : Array.isArray(p.activeAlarms)
          ? p.activeAlarms
          : [];
  const unacked = Array.isArray(al.unacked)
    ? al.unacked
    : queue.filter(item => item && item.acked === false);
  return {
    active: queue,
    unacked,
    queue,
    guard1: firstDefined(al.guard1, p.guard1),
    guard2: firstDefined(al.guard2, p.guard2),
    cpaLimitNm: firstFinite(al.cpaLimitNm, p.cpaLimitNm),
    tcpaLimitMin: firstFinite(al.tcpaLimitMin, p.tcpaLimitMin),
    watch: firstDefined(al.watch, p.watch, p.watchAlarm),
    anchorWatch: firstDefined(al.anchorWatch, p.anchorWatch),
    sensorFaults: firstDefined(al.sensorFaults, p.sensorFaults),
    hardwareFaults: firstDefined(al.hardwareFaults, p.hardwareFaults),
    buzzerActive: asBool(firstDefined(al.buzzerActive, p.buzzerActive, unacked.length > 0), false),
  };
}

export function getMenuInfo(source, id) {
  const p = unwrapProbe(source, id);
  const m = p.menu && typeof p.menu === "object" ? p.menu : {};
  return {
    open: asBool(firstDefined(m.open, p.menuOpen), false),
    path: Array.isArray(m.path) ? m.path : [],
    activeCategory: firstDefined(m.activeCategory, m.category, p.menuCategory),
    selfTest: firstDefined(p.selfTest, m.selfTest),
    panelTest: firstDefined(p.panelTest, m.panelTest),
    lcdTest: firstDefined(p.lcdTest, m.lcdTest),
    pm31: firstDefined(p.pm31, p.performanceMonitor, m.pm31),
  };
}

export function getNmeaOut(source, id) {
  const p = unwrapProbe(source, id);
  const raw = firstDefined(p.nmeaOut, p.nmeaSentences, p.nmea?.sentences, p.nmea?.out);
  return Array.isArray(raw) ? [...raw] : [];
}

export function getLanguage(source, id) {
  const p = unwrapProbe(source, id);
  const lang = firstDefined(p.language, p.lang, p.locale);
  return typeof lang === "string" ? lang : null;
}

export function discoverSettingsKeys(driver, modelMod = null, id = driver?.targetId) {
  if (!driver || typeof driver.state !== "function") {
    throw new TypeError("discoverSettingsKeys requires a driver with state()");
  }
  const st = driver.state(id);
  if (modelMod && typeof modelMod.encodeFar2127Settings === "function") {
    const encoded = modelMod.encodeFar2127Settings(st);
    if (encoded && typeof encoded === "object") {
      return Object.keys(encoded).sort();
    }
  }
  if (st && typeof st.settings === "object" && st.settings !== null) {
    return Object.keys(st.settings).sort();
  }
  return Object.keys(st ?? {}).sort();
}
