/**
 * FURUNO FAR-2127 Browser Input Controls — Direct Reuse of Shared Web Utilities.
 *
 * Pure browser-view input wiring:
 * - Reuses unmodified web/hold-input.mjs, web/key-feedback.mjs, web/instructor-tabs.mjs
 * - Maps MU-201CR 1280x1024 SXGA canvas pointer/click/wheel/contextmenu events
 * - Wires RCU-014 rotary knobs, RCU-014/015 shared trackball surface & cursor pad
 * - Wires 5-tab WAI-ARIA D15 instructor platform keyboard/click navigation
 *
 * ZERO banned APIs, ZERO network APIs, ZERO core/model mutations.
 */
import { bindHoldControl } from "../hold-input.mjs";
import { createFcvHardwareBuzzer } from "../key-feedback.mjs";
import { nextInstructorTabIndex } from "../instructor-tabs.mjs";
import {
  FAR2127_SCREEN_GEOMETRY,
  hitTestFar2127Screen,
} from "../../src/devices/far2127/spec.mjs";

export { bindHoldControl, createFcvHardwareBuzzer };

const ROTARY_CONTROLS = Object.freeze([
  "gain",
  "ac_sea",
  "ac_rain",
  "tune",
  "brill",
  "ebl",
  "vrm",
  "tb_wheel",
]);

const PAD_DIRECTIONS = Object.freeze(["up", "down", "left", "right"]);

function cleanZero(val) {
  return val === 0 ? 0 : val;
}

function clampNumber(val, min, max) {
  return cleanZero(Math.max(min, Math.min(max, val)));
}

function normalizeDeg(deg) {
  const m = deg % 360;
  const r = m < 0 ? m + 360 : m;
  return cleanZero(r >= 360 ? 0 : r);
}

function round3(val) {
  return cleanZero(Math.round(val * 1000) / 1000);
}

/**
 * Convert an HTML range slider value to the exact domain-valid analog value
 * expected by src/devices/far2127/model.mjs.
 */
export function mapFar2127AnalogValue(control, rawValue, rangeNm = 6) {
  if (rawValue === null || rawValue === undefined || typeof rawValue === "boolean") return null;
  if (typeof rawValue === "string" && rawValue.trim() === "") return null;
  const num = Number(rawValue);
  if (!Number.isFinite(num)) return null;
  switch (control) {
    case "gain":
    case "ac_sea":
    case "ac_rain":
    case "tune":
      return clampNumber(Math.round(num), 0, 100);
    case "brill":
      return clampNumber(Math.round(num), 20, 100);
    case "ebl":
      return normalizeDeg(Math.round(num));
    case "vrm": {
      const safeRange = Number.isFinite(rangeNm) && rangeNm > 0 ? rangeNm : 6;
      const pct = clampNumber(num, 0, 100);
      return clampNumber(round3((pct / 100) * safeRange), 0, safeRange);
    }
    default:
      return null;
  }
}

/**
 * Bind an RCU-014 rotary range input (or wheel-capable control) for:
 * - input / change -> { kind: "analog", control, value }
 * - wheel (deltaY < 0 -> +1) -> { kind: "rotate", control, steps }
 * - Arrow keys -> { kind: "rotate", control, steps }
 */
export function bindFar2127RotaryControl({
  element,
  control,
  emit,
  getRangeNm = () => 6,
}) {
  if (!element || typeof emit !== "function") {
    throw new TypeError("element and emit required");
  }
  if (!ROTARY_CONTROLS.includes(control)) {
    throw new TypeError(`unsupported rotary control: ${String(control)}`);
  }

  let lastInputRaw = null;

  function emitAnalogFromElement(source) {
    if (control === "tb_wheel") return;
    const raw = String(element.value ?? "");
    if (source === "change" && lastInputRaw !== null && lastInputRaw === raw) {
      lastInputRaw = null;
      return;
    }
    if (source === "input") {
      lastInputRaw = raw;
    } else {
      lastInputRaw = null;
    }
    const rangeNm = typeof getRangeNm === "function" ? getRangeNm() : 6;
    const mapped = mapFar2127AnalogValue(control, raw, rangeNm);
    if (mapped === null) return;
    emit({ kind: "analog", control, value: mapped });
  }

  function onInput() {
    emitAnalogFromElement("input");
  }

  function onChange() {
    emitAnalogFromElement("change");
  }

  function onWheel(event) {
    event.preventDefault();
    const rawDelta = event.deltaY !== 0 ? event.deltaY : event.deltaX;
    if (!Number.isFinite(rawDelta) || rawDelta === 0) return;
    const steps = rawDelta < 0 ? 1 : -1;
    emit({ kind: "rotate", control, steps });
  }

  function onKeyDown(event) {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === "ArrowUp" || event.key === "ArrowRight") {
      event.preventDefault();
      event.stopPropagation();
      emit({ kind: "rotate", control, steps: 1 });
    } else if (event.key === "ArrowDown" || event.key === "ArrowLeft") {
      event.preventDefault();
      event.stopPropagation();
      emit({ kind: "rotate", control, steps: -1 });
    }
  }

  function onResetDedupe() {
    lastInputRaw = null;
  }

  element.addEventListener("input", onInput);
  element.addEventListener("change", onChange);
  element.addEventListener("wheel", onWheel, { passive: false });
  element.addEventListener("keydown", onKeyDown);
  element.addEventListener("pointerdown", onResetDedupe);
  element.addEventListener("focus", onResetDedupe);

  return {
    dispose() {
      element.removeEventListener("input", onInput);
      element.removeEventListener("change", onChange);
      element.removeEventListener("wheel", onWheel);
      element.removeEventListener("keydown", onKeyDown);
      element.removeEventListener("pointerdown", onResetDedupe);
      element.removeEventListener("focus", onResetDedupe);
    },
  };
}

/**
 * Bind a 4-way cursor/menu directional pad button with clean auto-repeat cancellation.
 */
export function bindFar2127RepeatPadControl({
  button,
  direction,
  emit,
  documentTarget = document,
  windowTarget = window,
  schedule = (fn, ms) => windowTarget.setTimeout(fn, ms),
  cancelTimer = id => windowTarget.clearTimeout(id),
  initialDelayMs = 450,
  repeatDelayMs = 150,
}) {
  if (!button || typeof emit !== "function") {
    throw new TypeError("button and emit required");
  }
  if (!PAD_DIRECTIONS.includes(direction)) {
    throw new TypeError(`unsupported pad direction: ${String(direction)}`);
  }

  let active = null; // { kind: "pointer", id } | { kind: "keyboard", key }
  let timerId = null;
  let suppressSyntheticClick = false;

  function fireStep() {
    emit({ kind: "pad", control: "cursor_pad", direction });
  }

  function clearRepeatTimer() {
    if (timerId !== null) {
      cancelTimer(timerId);
      timerId = null;
    }
  }

  function scheduleRepeat(delayMs) {
    clearRepeatTimer();
    timerId = schedule(() => {
      timerId = null;
      if (!active) return;
      fireStep();
      scheduleRepeat(repeatDelayMs);
    }, delayMs);
  }

  function stop() {
    if (!active) {
      clearRepeatTimer();
      return false;
    }
    active = null;
    clearRepeatTimer();
    button.classList.remove("pressing");
    suppressSyntheticClick = true;
    queueMicrotask(() => {
      suppressSyntheticClick = false;
    });
    return true;
  }

  function onPointerDown(event) {
    if (event.button !== 0 || !event.isPrimary || active) return;
    try {
      button.setPointerCapture?.(event.pointerId);
    } catch {
      return;
    }
    active = { kind: "pointer", id: event.pointerId };
    button.classList.add("pressing");
    fireStep();
    scheduleRepeat(initialDelayMs);
    event.preventDefault();
  }

  function onPointerEnd(event) {
    if (active?.kind !== "pointer" || event.pointerId !== active.id) return;
    stop();
  }

  function onKeyDown(event) {
    if (![" ", "Enter"].includes(event.key) || event.repeat || active) return;
    active = { kind: "keyboard", key: event.key };
    button.classList.add("pressing");
    fireStep();
    scheduleRepeat(initialDelayMs);
    event.preventDefault();
  }

  function onDocumentKeyUp(event) {
    if (active?.kind !== "keyboard" || event.key !== active.key) return;
    stop();
    event.preventDefault();
  }

  function onBlur() {
    if (active?.kind === "keyboard") stop();
  }

  function onWindowBlur() {
    stop();
  }

  function onVisibilityChange() {
    if (documentTarget?.hidden) stop();
  }

  function onClick(event) {
    if (event.detail !== 0 || active || suppressSyntheticClick) return;
    fireStep();
  }

  button.addEventListener("pointerdown", onPointerDown);
  button.addEventListener("pointerup", onPointerEnd);
  button.addEventListener("pointercancel", onPointerEnd);
  button.addEventListener("lostpointercapture", onPointerEnd);
  button.addEventListener("keydown", onKeyDown);
  button.addEventListener("blur", onBlur);
  button.addEventListener("click", onClick);
  documentTarget.addEventListener("keyup", onDocumentKeyUp, true);
  documentTarget.addEventListener("visibilitychange", onVisibilityChange);
  windowTarget.addEventListener("blur", onWindowBlur);

  return {
    cancel: stop,
    dispose() {
      stop();
      button.removeEventListener("pointerdown", onPointerDown);
      button.removeEventListener("pointerup", onPointerEnd);
      button.removeEventListener("pointercancel", onPointerEnd);
      button.removeEventListener("lostpointercapture", onPointerEnd);
      button.removeEventListener("keydown", onKeyDown);
      button.removeEventListener("blur", onBlur);
      button.removeEventListener("click", onClick);
      documentTarget.removeEventListener("keyup", onDocumentKeyUp, true);
      documentTarget.removeEventListener("visibilitychange", onVisibilityChange);
      windowTarget.removeEventListener("blur", onWindowBlur);
    },
  };
}

/**
 * Bind MU-201CR 1280x1024 SXGA canvas pointer, click, right-click, middle-click, and wheel.
 * - Deduplicates identical integer (x, y) touch moves
 * - NEVER resets cursor on mouseleave/pointerleave (preserves PPI target cursor for RCU ACQ)
 * - Emits tb_right ONCE on button===2 pointerdown; contextmenu ONLY prevents default
 * - Maps wheel deltaY < 0 -> steps: +1
 */
export function bindFar2127SxgaPointer({
  canvas,
  emit,
  onHoverBox = null,
}) {
  if (!canvas || typeof emit !== "function") {
    throw new TypeError("canvas and emit required");
  }

  let lastSentX = null;
  let lastSentY = null;

  function mapClientPoint(event) {
    const rect = canvas.getBoundingClientRect();
    if (
      !rect ||
      !Number.isFinite(rect.left) ||
      !Number.isFinite(rect.top) ||
      !Number.isFinite(rect.width) ||
      !Number.isFinite(rect.height) ||
      rect.width <= 0 ||
      rect.height <= 0
    ) {
      return null;
    }
    if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return null;
    const rawX = ((event.clientX - rect.left) / rect.width) * FAR2127_SCREEN_GEOMETRY.width;
    const rawY = ((event.clientY - rect.top) / rect.height) * FAR2127_SCREEN_GEOMETRY.height;
    if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) return null;
    const x = clampNumber(Math.round(rawX), 0, FAR2127_SCREEN_GEOMETRY.width);
    const y = clampNumber(Math.round(rawY), 0, FAR2127_SCREEN_GEOMETRY.height);
    return { x, y };
  }

  function syncCursorAt(pt) {
    if (!pt) return null;
    const hit = hitTestFar2127Screen(pt.x, pt.y);
    if (typeof onHoverBox === "function") {
      onHoverBox(hit.boxId, pt, hit);
    }
    if (pt.x !== lastSentX || pt.y !== lastSentY) {
      lastSentX = pt.x;
      lastSentY = pt.y;
      emit({
        kind: "touch",
        control: "trackball",
        x: pt.x,
        y: pt.y,
        phase: "move",
      });
    }
    return hit;
  }

  let sawPointerMove = false;

  function onPointerMove(event) {
    if (event.isPrimary === false) return;
    sawPointerMove = true;
    syncCursorAt(mapClientPoint(event));
  }

  function onMouseMove(event) {
    if (sawPointerMove) return;
    syncCursorAt(mapClientPoint(event));
  }

  function onPointerDown(event) {
    if (event.isPrimary === false) return;
    const pt = mapClientPoint(event);
    if (!pt) return;
    syncCursorAt(pt);
    if (event.button === 0) {
      event.preventDefault();
      emit({ kind: "press", control: "tb_left" });
    } else if (event.button === 2) {
      event.preventDefault();
      emit({ kind: "press", control: "tb_right" });
    } else if (event.button === 1) {
      event.preventDefault();
      emit({ kind: "press", control: "tb_wheel_push" });
    }
  }

  function onContextMenu(event) {
    event.preventDefault();
  }

  function onAuxClick(event) {
    if (event.button === 1) {
      event.preventDefault();
    }
  }

  function onWheel(event) {
    const pt = mapClientPoint(event);
    if (!pt) return;
    event.preventDefault();
    const rawDelta = event.deltaY !== 0 ? event.deltaY : event.deltaX;
    if (!Number.isFinite(rawDelta) || rawDelta === 0) return;
    syncCursorAt(pt);
    const steps = rawDelta < 0 ? 1 : -1;
    emit({ kind: "rotate", control: "tb_wheel", steps });
  }

  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("mousemove", onMouseMove);
  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("contextmenu", onContextMenu);
  canvas.addEventListener("auxclick", onAuxClick);
  canvas.addEventListener("wheel", onWheel, { passive: false });

  return {
    resetCursorCache() {
      lastSentX = null;
      lastSentY = null;
    },
    dispose() {
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("mousemove", onMouseMove);
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("contextmenu", onContextMenu);
      canvas.removeEventListener("auxclick", onAuxClick);
      canvas.removeEventListener("wheel", onWheel);
    },
  };
}

/**
 * Bind physical RCU-014/015 Trackball 2D drag surface -> { kind: "pointer", control: "trackball", dx, dy }.
 */
export function bindFar2127TrackballSurface({
  element,
  emit,
  sensitivity = 2,
  documentTarget = typeof document !== "undefined" ? document : null,
  windowTarget = window,
}) {
  if (!element || typeof emit !== "function") {
    throw new TypeError("element and emit required");
  }

  let drag = null; // { id, lastX, lastY }

  function stopDrag() {
    drag = null;
    element.classList.remove("pressing");
  }

  function onVisibilityChange() {
    if (documentTarget?.hidden) stopDrag();
  }

  function onPointerDown(event) {
    if (event.button !== 0 || !event.isPrimary) return;
    if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return;
    try {
      element.setPointerCapture?.(event.pointerId);
    } catch {
      return;
    }
    drag = { id: event.pointerId, lastX: event.clientX, lastY: event.clientY };
    element.classList.add("pressing");
    event.preventDefault();
  }

  function onPointerMove(event) {
    if (!drag || event.pointerId !== drag.id) return;
    if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return;
    const rawDx = event.clientX - drag.lastX;
    const rawDy = event.clientY - drag.lastY;
    const dx = cleanZero(clampNumber(Math.round(rawDx * sensitivity), -500, 500));
    const dy = cleanZero(clampNumber(Math.round(rawDy * sensitivity), -500, 500));
    if (dx === 0 && dy === 0) return;
    drag.lastX = event.clientX;
    drag.lastY = event.clientY;
    emit({ kind: "pointer", control: "trackball", dx, dy });
  }

  function onPointerEnd(event) {
    if (!drag || event.pointerId !== drag.id) return;
    stopDrag();
  }

  function onKeyDown(event) {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    let dx = 0;
    let dy = 0;
    if (event.key === "ArrowRight") dx = 16;
    else if (event.key === "ArrowLeft") dx = -16;
    else if (event.key === "ArrowDown") dy = 16;
    else if (event.key === "ArrowUp") dy = -16;
    else return;
    event.preventDefault();
    event.stopPropagation();
    emit({ kind: "pointer", control: "trackball", dx, dy });
  }

  element.addEventListener("pointerdown", onPointerDown);
  element.addEventListener("pointermove", onPointerMove);
  element.addEventListener("pointerup", onPointerEnd);
  element.addEventListener("pointercancel", onPointerEnd);
  element.addEventListener("lostpointercapture", onPointerEnd);
  element.addEventListener("keydown", onKeyDown);
  documentTarget?.addEventListener?.("visibilitychange", onVisibilityChange);
  windowTarget.addEventListener("blur", stopDrag);

  return {
    cancel: stopDrag,
    dispose() {
      stopDrag();
      element.removeEventListener("pointerdown", onPointerDown);
      element.removeEventListener("pointermove", onPointerMove);
      element.removeEventListener("pointerup", onPointerEnd);
      element.removeEventListener("pointercancel", onPointerEnd);
      element.removeEventListener("lostpointercapture", onPointerEnd);
      element.removeEventListener("keydown", onKeyDown);
      documentTarget?.removeEventListener?.("visibilitychange", onVisibilityChange);
      windowTarget.removeEventListener("blur", stopDrag);
    },
  };
}

/**
 * Guard global keyboard shortcuts so form fields, textareas, selects, and tabs
 * retain unmodified native keyboard interaction.
 */
export function shouldRouteFar2127Shortcut(event) {
  if (!event || event.defaultPrevented || event.repeat || event.ctrlKey || event.metaKey || event.altKey) {
    return false;
  }
  const target = event.target;
  if (!target || typeof target !== "object") return true;
  const tag = String(target.tagName || "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return false;
  }
  if (target.isContentEditable || target.getAttribute?.("contenteditable") === "true") {
    return false;
  }
  if (target.closest?.('[role="tab"]')) {
    return false;
  }
  if (target.closest?.(".training-panel, aside")) {
    return false;
  }
  if (tag === "BUTTON" && (event.key === "Enter" || event.key === " ")) {
    return false;
  }
  if (
    (target.id === "trackball-ball" || target.id === "btn-tb-wheel-push") &&
    typeof event.key === "string" &&
    event.key.startsWith("Arrow")
  ) {
    return false;
  }
  return true;
}

/**
 * Map FAR-2127 state transitions and physical inputs to view-layer Web Audio
 * buzzer patterns from web/key-feedback.mjs (never touches core/replay state).
 */
export function classifyFar2127HardwareSound(
  prevState,
  nextState,
  input,
  { speakerEnabled = true, keySoundOverride = true } = {},
) {
  if (!speakerEnabled || !nextState || !input) return null;
  if (prevState?.powerState === "off" && nextState.powerState !== "off") {
    return "power-on";
  }
  if (prevState?.powerState && prevState.powerState !== "off" && nextState.powerState === "off") {
    return "power-off";
  }
  if (input.kind === "tick") {
    const buzzerOn =
      nextState.powerState !== "off" &&
      nextState.alarmAudioLevel !== "OFF" &&
      nextState.arpaAis?.alarms?.buzzerActive === true;
    return buzzerOn ? "alarm" : null;
  }
  if (
    input.kind === "pointer" ||
    input.kind === "touch" ||
    input.kind === "ui-tick" ||
    input.kind === "restore-settings" ||
    input.kind === "training-fixture" ||
    input.kind === "down" ||
    input.kind === "cancel"
  ) {
    return null;
  }
  if (nextState.powerState === "off" && input.control !== "rcu_switch") {
    return null;
  }
  if (input.kind === "rotate" || input.kind === "analog") {
    return "detent";
  }
  if (
    input.kind === "press" ||
    input.kind === "push" ||
    input.kind === "pad" ||
    input.kind === "keypad" ||
    input.kind === "up"
  ) {
    if (nextState.alarmAudioLevel !== "OFF") return "key";
    if (keySoundOverride) return "tactile";
  }
  return null;
}

/**
 * Progressive-enhancement 5-tab WAI-ARIA D15 tablist controller using
 * nextInstructorTabIndex from shared web/instructor-tabs.mjs.
 */
export function bindFar2127InstructorTabs(root) {
  if (!root || root.dataset.d15TabsReady === "true") return null;
  const tablist = root.querySelector(".d15-tablist");
  const liveRail = root.querySelector(".d15-live-rail");
  const tabs = [...(tablist?.querySelectorAll('[role="tab"]') ?? [])];
  if (!tablist || !liveRail || tabs.length !== 5) return null;

  const allPanels = [...root.querySelectorAll('[role="tabpanel"]')];
  const panels = [];
  for (let i = 0; i < tabs.length; i++) {
    const panelId = tabs[i].getAttribute("aria-controls");
    if (!panelId) return null;
    const panel = allPanels.find(p => p.id === panelId) || null;
    if (!panel || panel.getAttribute("role") !== "tabpanel") return null;
    panels.push(panel);
  }

  let activeIndex = 0;

  function activate(index, focus = false) {
    if (!Number.isInteger(index) || index < 0 || index >= tabs.length) return;
    activeIndex = index;
    for (let i = 0; i < tabs.length; i++) {
      const selected = i === index;
      tabs[i].setAttribute("aria-selected", String(selected));
      tabs[i].tabIndex = selected ? 0 : -1;
      panels[i].hidden = !selected;
    }
    if (focus) {
      tabs[index].focus();
    }
  }

  function onClick(event) {
    const tab = event.target.closest?.('[role="tab"]');
    const idx = tabs.indexOf(tab);
    if (idx >= 0) activate(idx, false);
  }

  function onKeyDown(event) {
    const tab = event.target.closest?.('[role="tab"]');
    const idx = tabs.indexOf(tab);
    if (idx < 0) return;
    const next = nextInstructorTabIndex(idx, tabs.length, event.key);
    if (next === null) return;
    event.preventDefault();
    activate(next, true);
  }

  tablist.addEventListener("click", onClick);
  tablist.addEventListener("keydown", onKeyDown);
  activate(0, false);
  root.classList.add("d15-enhanced");
  root.dataset.d15TabsReady = "true";
  tablist.hidden = false;

  return {
    activate,
    getActiveIndex() {
      return activeIndex;
    },
    dispose() {
      tablist.removeEventListener("click", onClick);
      tablist.removeEventListener("keydown", onKeyDown);
      delete root.dataset.d15TabsReady;
      root.classList.remove("d15-enhanced");
    },
  };
}
