/**
 * FURUNO FAR-2127 Marine Radar Web Console Controller.
 *
 * Manages:
 * - Deterministic core bridge session (single-device FAR-2127 or 3-device FCV-588 + MDC-2060 + FAR-2127)
 * - Quantized 250ms ui-tick / 1Hz bridge tick + smooth 60 FPS RAF sweep with exact Pause freeze
 * - MU-201CR 1280x1024 SXGA renderer integration + RCU-014 <-> RCU-015 switchable physical deck
 * - Independent 5-tab WAI-ARIA D15 instructor platform (Phiên / Trợ giúp / Tình huống / Bài học / Nguồn & QA)
 * - Fail-closed JSON settings export/import, Replay verification, 8 graded lessons, live $RA* NMEA monitor
 *
 * ZERO banned runtime APIs, ZERO external network requests, safe under HTTP and file:// offline standalone.
 */
import {
  createBridgeSession,
  dispatchBridgeInput,
  bridgeSessionHash,
  createBridgeReplay,
  replayBridgeSession,
} from "../../src/core/device-runtime.mjs";
import { FAR2127_ADAPTER } from "../../src/devices/far2127/adapter.mjs";
import {
  FAR2127_ID,
  FAR2127_FIXTURES,
  formatFar2127Range,
} from "../../src/devices/far2127/spec.mjs";
import {
  FAR2127_COASTAL_FAIRWAY_SCENARIO,
  FAR2127_BRIDGE_SYNC_SCENARIO,
  getFar2127ScenarioById,
  createCustomFar2127Scenario,
} from "../../src/devices/far2127/scenarios.mjs";
import {
  FAR2127_SETTINGS_STORAGE_KEY,
  encodeFar2127Settings,
  decodeFar2127Settings,
} from "../../src/devices/far2127/model.mjs";
import {
  tFar2127,
  localizeFar2127Alarm,
  localizeFar2127GuidanceAction,
  localizeFar2127Box,
} from "../../src/devices/far2127/i18n.mjs";
import {
  FAR2127_TRAINING_LESSONS,
  getFar2127LessonById,
  assessFar2127Lesson,
} from "../../src/devices/far2127/lessons.mjs";
import { FCV588_ADAPTER } from "../../src/devices/fcv588/adapter.mjs";
import { MDC2060_ADAPTER } from "../../src/devices/mdc2060/adapter.mjs";
import { createFar2127PpiRenderer } from "./ppi-renderer.mjs";
import {
  bindHoldControl,
  createFcvHardwareBuzzer,
  bindFar2127RotaryControl,
  bindFar2127RepeatPadControl,
  bindFar2127SxgaPointer,
  bindFar2127TrackballSurface,
  shouldRouteFar2127Shortcut,
  classifyFar2127HardwareSound,
  bindFar2127InstructorTabs,
} from "./input-controls.mjs";

const SETTINGS_TRANSFER_SCHEMA = "FAR2127_SETTINGS_TRANSFER_V1";
const SETTINGS_TRANSFER_MAX_BYTES = 18000;
const REPLAY_IMPORT_MAX_BYTES = 2 * 1024 * 1024;
const REPLAY_IMPORT_MAX_HISTORY_EVENTS = 10000;
const REPLAY_IMPORT_MAX_TOTAL_STEPS = 25000;
const HOLD_CONTROLS = Object.freeze([
  "power",
  "hl_off",
  "index_line",
  "cancel_trails",
  "target_cancel",
]);
const ROTARY_CONTROLS = Object.freeze([
  "gain",
  "ac_sea",
  "ac_rain",
  "ebl",
  "vrm",
  "brill",
  "tune",
]);

const ADAPTER_REGISTRY = Object.freeze({
  [FAR2127_ADAPTER.id]: FAR2127_ADAPTER,
  [FCV588_ADAPTER.id]: FCV588_ADAPTER,
  [MDC2060_ADAPTER.id]: MDC2060_ADAPTER,
});

function utf8ByteLength(text) {
  if (typeof TextEncoder === "function") {
    return new TextEncoder().encode(text).length;
  }
  return text.length * 2;
}

function safeStorageGet(key) {
  try {
    return window.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function safeStorageSet(key, value) {
  try {
    window.localStorage?.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function safeStorageRemove(key) {
  try {
    window.localStorage?.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

function triggerJsonDownload(filename, text) {
  try {
    const blob = new Blob([text], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  } catch {
    return false;
  }
}

function formatDeg3(val) {
  if (!Number.isFinite(val)) return "---";
  const norm = ((val % 360) + 360) % 360;
  return `${norm.toFixed(1).padStart(5, "0")}°`;
}

function formatKnobEbl(val) {
  if (!Number.isFinite(val)) return "000°";
  const norm = ((Math.round(val) % 360) + 360) % 360;
  return `${String(norm).padStart(3, "0")}°`;
}

function formatFKeyShort(macroId) {
  const map = {
    EBL_OFFSET: "EBL OFF",
    OFF_CENTER: "OFF CTR",
    TRAIL_CYCLE: "TRAILS",
    TRIAL_TOGGLE: "TRIAL",
    MODE_CYCLE: "MODE",
    TM_RM_TOGGLE: "TM/RM",
    CU_TM_RESET: "CU/TM",
    ZOOM_TOGGLE: "2x ZOOM",
    PICTURE_CYCLE: "PICTURE",
    IR_STEP: "IR",
    ES_STEP: "ES",
    EAV_STEP: "EAV",
    SART_TOGGLE: "SART",
    PI_TOGGLE: "PI LINE",
    AIS_CYCLE: "AIS",
    PALETTE_CYCLE: "PALETTE",
    PM31_TOGGLE: "PM-31",
    TARGET_LIST: "T.LIST",
  };
  return Object.hasOwn(map, macroId) ? map[macroId] : String(macroId || "---");
}

function fixtureLabelFor(lang, fixtureId) {
  if (fixtureId === "fastArpaAcq") {
    return lang === "vi"
      ? "Bắt mục tiêu nhanh (Fast ARPA Acq)"
      : "Fast ARPA Acq (Quick Track)";
  }
  const keyMap = {
    fastWarmup: "d15.fastWarmup",
    skipWarmup: "d15.skipWarmup",
    fastWatchTimer: "d15.fastWatchTimer",
    headingSensorFault: "d15.hdgFault",
    speedSensorFault: "d15.spdFault",
    gpsSensorFault: "d15.gpsFault",
    aisFeedFault: "d15.aisFault",
    pmDegraded: "d15.pmDegraded",
    sartBeaconActive: "d15.sartBeacon",
    triggerFault: "d15.triggerFault",
    videoFault: "d15.videoFault",
    azimuthFault: "d15.azimuthFault",
    headlineFault: "d15.headlineFault",
    stress1000Ais: "d15.stress1000Ais",
    stress105Targets: "d15.stress105Targets",
  };
  const key = Object.hasOwn(keyMap, fixtureId) ? keyMap[fixtureId] : null;
  return key ? tFar2127(lang, key) : fixtureId;
}

function initFar2127Console() {
  const canvas = document.getElementById("ppi-canvas");
  if (!canvas) return;

  const els = {
    workbench: document.getElementById("workbench"),
    trainingPanel: document.getElementById("training-panel"),
    lcd: document.getElementById("lcd"),
    canvas,
    offScreen: document.getElementById("off-screen"),
    offScreenState: document.getElementById("off-screen-state"),
    offScreenHint: document.getElementById("off-screen-hint"),
    rcuDeck: document.getElementById("rcu-deck"),
    rcu014Panel: document.getElementById("rcu014-only-panel"),
    rcuTitle: document.getElementById("rcu-title"),
    rcuModePill: document.getElementById("rcu-mode-pill"),
    txLed: document.getElementById("tx-led"),
    btnAlarmAck: document.getElementById("btn-alarm-ack"),
    fCues: {
      f1: document.getElementById("f1-cue"),
      f2: document.getElementById("f2-cue"),
      f3: document.getElementById("f3-cue"),
      f4: document.getElementById("f4-cue"),
    },
    knobs: {
      gain: document.getElementById("knob-gain"),
      ac_sea: document.getElementById("knob-ac-sea"),
      ac_rain: document.getElementById("knob-ac-rain"),
      ebl: document.getElementById("knob-ebl"),
      vrm: document.getElementById("knob-vrm"),
      brill: document.getElementById("knob-brill"),
      tune: document.getElementById("knob-tune"),
    },
    knobBadges: {
      gain: document.getElementById("badge-gain"),
      ac_sea: document.getElementById("badge-ac-sea"),
      ac_rain: document.getElementById("badge-ac-rain"),
      ebl: document.getElementById("badge-ebl"),
      vrm: document.getElementById("badge-vrm"),
      brill: document.getElementById("badge-brill"),
      tune: document.getElementById("badge-tune"),
    },
    trackballBall: document.getElementById("trackball-ball"),
    btnTbWheelPush: document.getElementById("btn-tb-wheel-push"),
    consoleStatusStrip: document.getElementById("console-status-strip"),
    stripPowerState: document.getElementById("strip-power-state"),
    stripTelemetry: document.getElementById("strip-telemetry"),
    // Toolbar
    workspaceToolbar: document.getElementById("workspace-toolbar"),
    btnFocusToggle: document.getElementById("device-focus-toggle"),
    btnRcuSwitch: document.getElementById("btn-rcu-switch"),
    btnAudioToggle: document.getElementById("btn-audio-toggle"),
    btnFullscreen: document.getElementById("btn-fullscreen"),
    btnLangToggle: document.getElementById("btn-lang-toggle"),
    // Live rail
    liveStatus: document.getElementById("d15-live-status"),
    alarmStatus: document.getElementById("d15-alarm-status"),
    // Tabs
    d15Tablist: document.getElementById("d15-tablist"),
    tabSession: document.getElementById("d15-tab-session"),
    tabHelp: document.getElementById("d15-tab-help"),
    tabScenarios: document.getElementById("d15-tab-scenarios"),
    tabLessons: document.getElementById("d15-tab-lessons"),
    tabSources: document.getElementById("d15-tab-sources"),
    // Tab 0: Session
    statPower: document.getElementById("stat-power"),
    statRange: document.getElementById("stat-range"),
    statHdg: document.getElementById("stat-hdg"),
    statSog: document.getElementById("stat-sog"),
    statRcu: document.getElementById("stat-rcu"),
    statTargets: document.getElementById("stat-targets"),
    statTick: document.getElementById("stat-tick"),
    statEvents: document.getElementById("stat-events"),
    btnPause: document.getElementById("btn-pause"),
    btnStep: document.getElementById("btn-step"),
    btnReset: document.getElementById("btn-reset"),
    btnSkipWarmup: document.getElementById("btn-skip-warmup"),
    chkFastWarmup: document.getElementById("chk-fast-warmup"),
    btnExportSettings: document.getElementById("btn-export-settings"),
    btnImportSettings: document.getElementById("btn-import-settings"),
    settingsJsonIo: document.getElementById("settings-json-io"),
    inputImportSettings: document.getElementById("input-import-settings"),
    settingsStatus: document.getElementById("settings-status"),
    btnVerifyReplay: document.getElementById("btn-verify-replay"),
    btnExportReplay: document.getElementById("btn-export-replay"),
    inputImportReplay: document.getElementById("input-import-replay"),
    btnImportReplay: document.getElementById("btn-import-replay"),
    replayStatus: document.getElementById("replay-status"),
    chkBridgeSync: document.getElementById("chk-bridge-sync"),
    bridgeSyncReadout: document.getElementById("bridge-sync-readout"),
    bridgeDeviceActions: document.getElementById("bridge-device-actions"),
    btnFcvPower: document.getElementById("btn-fcv-power"),
    btnMdcPower: document.getElementById("btn-mdc-power"),
    inputOwnHdg: document.getElementById("input-own-hdg"),
    inputOwnSog: document.getElementById("input-own-sog"),
    btnApplyOwnship: document.getElementById("btn-apply-ownship"),
    arpaCountSummary: document.getElementById("arpa-count-summary"),
    arpaTargetList: document.getElementById("arpa-target-list"),
    aisCountSummary: document.getElementById("ais-count-summary"),
    aisTargetList: document.getElementById("ais-target-list"),
    // Tab 1: Help
    helpCursorReadout: document.getElementById("help-cursor-readout"),
    helpGuidanceReadout: document.getElementById("help-guidance-readout"),
    // Tab 2: Scenarios & Fixtures
    scenarioSelect: document.getElementById("scenario-select"),
    scenarioDesc: document.getElementById("scenario-desc"),
    sliderSeaState: document.getElementById("slider-sea-state"),
    valSeaState: document.getElementById("val-sea-state"),
    btnSeaDefault: document.getElementById("btn-sea-default"),
    sliderRainRate: document.getElementById("slider-rain-rate"),
    valRainRate: document.getElementById("val-rain-rate"),
    btnRainDefault: document.getElementById("btn-rain-default"),
    sliderInterference: document.getElementById("slider-interference"),
    valInterference: document.getElementById("val-interference"),
    btnInterferenceDefault: document.getElementById("btn-interference-default"),
    sliderInstHelm: document.getElementById("slider-inst-helm"),
    valInstHelm: document.getElementById("val-inst-helm"),
    btnHelmDefault: document.getElementById("btn-helm-default"),
    sliderInstSpeed: document.getElementById("slider-inst-speed"),
    valInstSpeed: document.getElementById("val-inst-speed"),
    btnSpeedDefault: document.getElementById("btn-speed-default"),
    sensorFaultReadout: document.getElementById("sensor-fault-readout"),
    // Tab 3: Lessons
    lessonSelect: document.getElementById("lesson-select"),
    lessonMeta: document.getElementById("lesson-meta"),
    lessonInstruction: document.getElementById("lesson-instruction"),
    lessonCriteriaList: document.getElementById("lesson-criteria-list"),
    btnStartLesson: document.getElementById("btn-start-lesson"),
    btnGradeLesson: document.getElementById("btn-grade-lesson"),
    lessonResult: document.getElementById("lesson-result"),
    // Tab 4: Sources & QA
    nmeaMonitor: document.getElementById("nmea-monitor"),
    btnSaveLocal: document.getElementById("btn-save-local"),
    btnLoadLocal: document.getElementById("btn-load-local"),
    btnClearLocal: document.getElementById("btn-clear-local"),
    localStorageStatus: document.getElementById("local-storage-status"),
  };

  // Runtime state
  let uiLang = "vi";
  let audioEnabled = true;
  let focusMode = false;
  let paused = false;
  let bridgeSyncEnabled = false;
  let activeScenario = FAR2127_COASTAL_FAIRWAY_SCENARIO;
  let activeAdapters = [FAR2127_ADAPTER];
  let bridge = null;
  let lessonAttempt = null;
  let sessionBootBoundary = null;

  let visualAzimuthDeg = 0;
  let renderNowMs = 0;
  let lastRafMs = null;
  let lastBlinkPhase = 0;
  let worldAccumMs = 0;
  let lastObservedSimTick = 0;
  let hoveredBoxId = null;
  let needsRender = true;
  let lastAlarmSummary = "";
  let draggingKnobControl = null;
  let draggingInstSlider = null;
  let activeSettingsStatus = null;
  let activeReplayStatus = null;
  let activeLessonStatus = null;
  let activeLocalStorageStatus = null;

  const renderer = createFar2127PpiRenderer(canvas);
  const buzzer = createFcvHardwareBuzzer();
  const disposables = [];
  const cancelables = [];
  let sxgaBinding = null;

  // Initialize 5-tab WAI-ARIA D15 controller using shared nextInstructorTabIndex
  const tabController = bindFar2127InstructorTabs(els.trainingPanel);
  if (tabController) {
    disposables.push(tabController);
  }

  function getFarState() {
    return bridge.devices[FAR2127_ID].deviceState;
  }

  function announceLive(text) {
    if (els.liveStatus) {
      els.liveStatus.textContent = text;
    }
  }

  function formatSettingsStatusMessage(key, lang) {
    const isVi = lang === "vi";
    switch (key) {
      case "export_ok":
        return isVi ? "Đã xuất cấu hình JSON hợp lệ." : "Exported valid settings JSON.";
      case "export_err":
        return isVi ? "Lỗi xuất cấu hình JSON." : "Failed to export settings JSON.";
      case "invalid":
        return isVi
          ? "Lỗi / Từ chối: Cấu hình JSON không hợp lệ (Rejected invalid settings JSON)"
          : "Error / Rejected: Invalid settings JSON payload";
      case "power_on":
        return isVi
          ? "Từ chối: Chỉ nạp cấu hình khi radar đang TẮT NGUỒN (POWER OFF required)"
          : "Rejected: Radar must be POWER OFF to restore settings";
      case "dispatch_failed":
        return isVi
          ? "Lỗi / Từ chối: Không thể nạp cấu hình JSON"
          : "Error / Rejected: Unable to restore settings";
      case "restore_ok":
        return isVi
          ? "Đã nạp cấu hình thành công (Settings restored)"
          : "Settings restored successfully";
      case "file_too_large":
        return isVi
          ? "Lỗi / Từ chối: Tệp cấu hình vượt quá giới hạn dung lượng"
          : "Error / Rejected: Settings file exceeds maximum size";
      case "file_read_err":
        return isVi ? "Lỗi đọc tệp cấu hình JSON" : "Error reading settings file";
      default:
        return "";
    }
  }

  function formatReplayStatusMessage(key, lang, params = null) {
    const isVi = lang === "vi";
    switch (key) {
      case "verify_pass":
        return isVi
          ? "REPLAY PASS — Khớp 100% (VERIFIED)"
          : "REPLAY PASS — 100% Hash Match (VERIFIED)";
      case "verify_mismatch":
        return isVi ? "REPLAY FAIL — Không khớp trạng thái" : "REPLAY FAIL — Hash mismatch";
      case "verify_err":
        return isVi ? "REPLAY FAIL — Không khớp nhật ký" : "REPLAY FAIL — Verification mismatch";
      case "export_ok":
        return isVi ? "Đã xuất tệp Replay JSON thành công." : "Exported Replay JSON file.";
      case "export_err":
        return isVi ? "Lỗi xuất Replay JSON" : "Replay export error";
      case "no_file":
        return isVi ? "Chọn tệp Replay JSON trước khi xác minh." : "Select a Replay JSON file first.";
      case "file_too_large":
        return isVi ? "Từ chối: Tệp Replay vượt quá 2 MB." : "Rejected: Replay file exceeds 2 MB.";
      case "max_history_events":
        return isVi
          ? `REPLAY FAIL — Vượt quá giới hạn sự kiện nhật ký (${REPLAY_IMPORT_MAX_HISTORY_EVENTS})`
          : `REPLAY FAIL — Exceeds maximum replay history events (${REPLAY_IMPORT_MAX_HISTORY_EVENTS})`;
      case "max_total_steps":
        return isVi
          ? `REPLAY FAIL — Vượt quá giới hạn tổng bước mô phỏng (${REPLAY_IMPORT_MAX_TOTAL_STEPS})`
          : `REPLAY FAIL — Exceeds maximum total tick steps (${REPLAY_IMPORT_MAX_TOTAL_STEPS})`;
      case "file_pass": {
        const digestHex = params?.digestHex ?? "";
        return isVi
          ? `REPLAY PASS — Tệp hợp lệ (VERIFIED ${digestHex})`
          : `REPLAY PASS — File Verified (${digestHex})`;
      }
      case "file_invalid":
        return isVi
          ? "REPLAY FAIL — Tệp không hợp lệ hoặc bị sửa đổi"
          : "REPLAY FAIL — Invalid or tampered replay file";
      case "file_read_err":
        return isVi ? "REPLAY FAIL — Không đọc được tệp" : "REPLAY FAIL — Unable to read file";
      default:
        return "";
    }
  }

  function formatLocalStorageStatusMessage(key, lang) {
    const isVi = lang === "vi";
    switch (key) {
      case "save_ok":
        return isVi ? "Đã lưu cấu hình vào trình duyệt." : "Saved settings to browser storage.";
      case "unavailable":
        return isVi ? "Trình duyệt không cho phép localStorage." : "Browser storage unavailable.";
      case "save_err":
        return isVi ? "Không thể lưu cấu hình." : "Unable to save settings.";
      case "none":
        return isVi ? "Chưa có cấu hình đã lưu." : "No saved settings found.";
      case "load_ok":
        return isVi ? "Đã nạp cấu hình từ máy." : "Loaded settings from browser storage.";
      case "power_on":
        return isVi
          ? "Cần tắt nguồn (POWER OFF) để nạp cấu hình."
          : "Power OFF required to load saved settings.";
      case "corrupt":
        return isVi
          ? "Từ chối: Dữ liệu cấu hình đã lưu không hợp lệ hoặc bị hỏng."
          : "Rejected: Saved settings JSON is invalid or corrupted.";
      case "cleared":
        return isVi ? "Đã xóa cấu hình lưu cục bộ." : "Cleared browser storage settings.";
      default:
        return "";
    }
  }

  function setSettingsStatus(text, stateKind = "") {
    if (!els.settingsStatus) return;
    els.settingsStatus.textContent = text;
    els.settingsStatus.dataset.state = stateKind;
  }

  function setSettingsStatusKey(key, stateKind = "", { announce = true } = {}) {
    if (!key) {
      activeSettingsStatus = null;
      setSettingsStatus("", "");
      return;
    }
    activeSettingsStatus = { key, stateKind };
    const msg = formatSettingsStatusMessage(key, uiLang);
    setSettingsStatus(msg, stateKind);
    if (announce && msg) {
      announceLive(msg);
    }
  }

  function setReplayStatus(text, stateKind = "") {
    if (!els.replayStatus) return;
    els.replayStatus.textContent = text;
    els.replayStatus.dataset.state = stateKind;
  }

  function setReplayStatusKey(key, stateKind = "", params = null, { announce = true } = {}) {
    if (!key) {
      activeReplayStatus = null;
      setReplayStatus("", "");
      return;
    }
    activeReplayStatus = { key, stateKind, params };
    const msg = formatReplayStatusMessage(key, uiLang, params);
    setReplayStatus(msg, stateKind);
    if (announce && msg) {
      announceLive(msg);
    }
  }

  function setLocalStorageStatusKey(key, { announce = false } = {}) {
    if (!els.localStorageStatus) return;
    if (!key) {
      activeLocalStorageStatus = null;
      els.localStorageStatus.textContent = "";
      return;
    }
    activeLocalStorageStatus = { key };
    const msg = formatLocalStorageStatusMessage(key, uiLang);
    els.localStorageStatus.textContent = msg;
    if (announce && msg) {
      announceLive(msg);
    }
  }

  function renderActiveLessonResult({ announce = false } = {}) {
    if (!els.lessonResult) return;
    if (!activeLessonStatus) {
      els.lessonResult.dataset.state = "";
      els.lessonResult.textContent = "";
      return;
    }
    if (activeLessonStatus.kind === "active") {
      const lessonId = activeLessonStatus.lessonId;
      els.lessonResult.dataset.state = "";
      els.lessonResult.textContent = uiLang === "vi"
        ? `Đang thực hành ${lessonId}. Hoàn thành thao tác rồi nhấn "Chấm điểm bài học".`
        : `Active lesson ${lessonId}. Complete radar operations then press "Grade Lesson".`;
      if (announce) {
        announceLive(uiLang === "vi" ? `Bắt đầu ${lessonId}` : `Started ${lessonId}`);
      }
      return;
    }
    if (activeLessonStatus.kind === "graded" && activeLessonStatus.result) {
      const result = activeLessonStatus.result;
      els.lessonResult.dataset.state = result.passed ? "pass" : "fail";
      const statusText = result.passed
        ? tFar2127(uiLang, "d15.lessonGradePass")
        : tFar2127(uiLang, "d15.lessonGradePending");
      const replayTxt = result.replayVerified ? "REPLAY VERIFIED" : "UNVERIFIED";
      const reasonsTxt = result.reasons?.length ? `\n${result.reasons.join(", ")}` : "";
      els.lessonResult.textContent = `${result.lessonId}: ${statusText} (${replayTxt})${reasonsTxt}`;
      if (announce) {
        announceLive(`${result.lessonId}: ${statusText} (${replayTxt})`);
      }
    }
  }

  function refreshLocalizedStatuses() {
    if (activeSettingsStatus) {
      setSettingsStatus(
        formatSettingsStatusMessage(activeSettingsStatus.key, uiLang),
        activeSettingsStatus.stateKind,
      );
    }
    if (activeReplayStatus) {
      setReplayStatus(
        formatReplayStatusMessage(activeReplayStatus.key, uiLang, activeReplayStatus.params),
        activeReplayStatus.stateKind,
      );
    }
    if (activeLocalStorageStatus && els.localStorageStatus) {
      els.localStorageStatus.textContent = formatLocalStorageStatusMessage(
        activeLocalStorageStatus.key,
        uiLang,
      );
    }
    if (activeLessonStatus) {
      renderActiveLessonResult({ announce: false });
    }
  }

  const clearActiveSliderDrags = () => {
    draggingKnobControl = null;
    draggingInstSlider = null;
  };

  function cancelAllActiveHolds() {
    clearActiveSliderDrags();
    for (let i = 0; i < cancelables.length; i++) {
      try {
        cancelables[i].cancel?.();
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  function renderCurrentFrame() {
    if (!bridge) return;
    const st = getFarState();
    renderer.render({
      state: st,
      bridge,
      worldState: bridge.maritimeWorld,
      scenario: activeScenario,
      lcdLang: uiLang,
      visualAzimuthDeg,
      hoveredBoxId,
      nowMs: renderNowMs,
    });
  }

  function dispatchFar(input) {
    if (!bridge) return false;
    const prevState = getFarState();
    try {
      bridge = dispatchBridgeInput(bridge, activeAdapters, FAR2127_ID, input, activeScenario);
    } catch {
      return false;
    }
    if (sxgaBinding && (input?.kind === "pointer" || input?.kind === "pad")) {
      sxgaBinding.resetCursorCache();
    }
    const nextState = getFarState();
    if (nextState.simTick !== lastObservedSimTick) {
      lastObservedSimTick = nextState.simTick;
      visualAzimuthDeg = nextState.sweepAzimuthDeg;
    }
    const sound = classifyFar2127HardwareSound(prevState, nextState, input, {
      speakerEnabled: audioEnabled,
    });
    if (sound) {
      buzzer.play(sound);
    }
    if (prevState.rcuVariant === "RCU-014" && nextState.rcuVariant === "RCU-015") {
      cancelAllActiveHolds();
    }
    if (
      prevState.language !== nextState.language &&
      (nextState.language === "en" || nextState.language === "vi") &&
      nextState.language !== uiLang
    ) {
      uiLang = nextState.language;
      applyLocalization();
    }
    syncUi();
    needsRender = false;
    renderCurrentFrame();
    return true;
  }

  function dispatchBridgeTick(steps = 1) {
    if (!bridge) return false;
    const prevState = getFarState();
    try {
      bridge = dispatchBridgeInput(bridge, activeAdapters, "bridge", { kind: "tick", steps }, activeScenario);
    } catch {
      return false;
    }
    const nextState = getFarState();
    lastObservedSimTick = nextState.simTick;
    visualAzimuthDeg = nextState.sweepAzimuthDeg;
    const sound = classifyFar2127HardwareSound(prevState, nextState, { kind: "tick", steps }, {
      speakerEnabled: audioEnabled,
    });
    if (sound) {
      buzzer.play(sound);
    }
    syncUi();
    needsRender = false;
    renderCurrentFrame();
    return true;
  }

  function dispatchSecondaryDevicePower(adapterId) {
    if (!bridge || !Object.hasOwn(bridge.devices, adapterId)) return;
    const devState = bridge.devices[adapterId]?.deviceState;
    const isOn = Boolean(
      (typeof devState?.power === "string" && devState.power !== "off") ||
      (typeof devState?.powerMode === "string" && devState.powerMode !== "off"),
    );
    try {
      bridge = dispatchBridgeInput(bridge, activeAdapters, adapterId, { kind: "down", control: "power" }, activeScenario);
      bridge = dispatchBridgeInput(bridge, activeAdapters, adapterId, { kind: "up", control: "power", durationMs: isOn ? 3200 : 0 }, activeScenario);
      syncUi();
      renderCurrentFrame();
    } catch {
      // Ignore if secondary device power hold already active
    }
  }

  function syncUiLanguageFromRestored(restoredSettings) {
    if (!restoredSettings || !Object.hasOwn(restoredSettings, "language")) return false;
    const restoredLang = getFarState().language;
    if (restoredLang !== "en" && restoredLang !== "vi") return false;
    if (restoredLang === uiLang && document.documentElement.lang === uiLang) return false;
    uiLang = restoredLang;
    document.documentElement.lang = uiLang;
    applyLocalization();
    return true;
  }

  function isCleanPreStartBoundary(boundary) {
    if (!boundary || !bridge || !Array.isArray(bridge.history)) return false;
    if (boundary.startSeq > bridge.history.length) return false;
    for (let i = boundary.startSeq; i < bridge.history.length; i += 1) {
      const entry = bridge.history[i];
      const kind = entry?.input?.kind;
      if (entry?.targetId === "bridge" && (kind === "tick" || kind === "ui-tick")) {
        continue;
      }
      if (entry?.targetId === FAR2127_ID && kind === "ui-tick") {
        continue;
      }
      if (
        entry?.targetId === FAR2127_ID &&
        kind === "training-fixture" &&
        entry?.input?.fixture === "fastWarmup"
      ) {
        continue;
      }
      return false;
    }
    return true;
  }

  function hasPriorOperatorInput() {
    if (!bridge || !Array.isArray(bridge.history)) return false;
    for (let i = 0; i < bridge.history.length; i += 1) {
      const entry = bridge.history[i];
      const kind = entry?.input?.kind;
      if (entry?.targetId === "bridge" && (kind === "tick" || kind === "ui-tick")) {
        continue;
      }
      if (entry?.targetId === FAR2127_ID && (kind === "ui-tick" || kind === "restore-settings")) {
        continue;
      }
      if (
        entry?.targetId === FAR2127_ID &&
        kind === "training-fixture" &&
        entry?.input?.fixture === "fastWarmup"
      ) {
        continue;
      }
      return true;
    }
    return false;
  }

  function createFreshSession({
    scenario = activeScenario,
    adapters = activeAdapters,
    restoreSettings = null,
    keepFastWarmup = true,
  } = {}) {
    cancelAllActiveHolds();
    sxgaBinding?.resetCursorCache?.();
    renderer.resetBuffers();

    activeScenario = scenario;
    activeAdapters = adapters;
    bridge = createBridgeSession(activeAdapters, activeScenario);

    let restoredLanguageApplied = false;
    let restoredNonLanguageSettings = false;
    if (restoreSettings && typeof restoreSettings === "object") {
      try {
        bridge = dispatchBridgeInput(
          bridge,
          activeAdapters,
          FAR2127_ID,
          { kind: "restore-settings", settings: restoreSettings },
          activeScenario,
        );
        restoredNonLanguageSettings = Object.keys(restoreSettings).some((k) => k !== "language");
        if (Object.hasOwn(restoreSettings, "language")) {
          syncUiLanguageFromRestored(restoreSettings);
          restoredLanguageApplied = true;
        }
      } catch {
        // Ignore invalid restored settings cleanly
      }
    }

    if (
      !restoredLanguageApplied &&
      (uiLang === "en" || uiLang === "vi") &&
      getFarState().language !== uiLang
    ) {
      try {
        bridge = dispatchBridgeInput(
          bridge,
          activeAdapters,
          FAR2127_ID,
          { kind: "restore-settings", settings: { language: uiLang } },
          activeScenario,
        );
      } catch {
        // Ignore language alignment error cleanly
      }
    }

    if (keepFastWarmup) {
      try {
        bridge = dispatchBridgeInput(
          bridge,
          activeAdapters,
          FAR2127_ID,
          { kind: "training-fixture", fixture: "fastWarmup", enabled: true },
          activeScenario,
        );
      } catch {
        // Ignore
      }
    }

    sessionBootBoundary = restoredNonLanguageSettings
      ? null
      : {
          startSeq: bridge.history.length,
          startSessionHash: bridgeSessionHash(bridge),
        };

    const st = getFarState();
    visualAzimuthDeg = st.sweepAzimuthDeg || 0;
    lastObservedSimTick = st.simTick || 0;
    worldAccumMs = 0;
    hoveredBoxId = null;
    lastAlarmSummary = "";
    syncScenarioSelectUi();
    syncOwnshipInputsFromScenario();
    syncUi();
    needsRender = false;
    renderCurrentFrame();
  }

  function syncOwnshipInputsFromScenario() {
    const own = bridge?.maritimeWorld?.ownship;
    if (!own) return;
    if (els.inputOwnHdg && document.activeElement !== els.inputOwnHdg) {
      els.inputOwnHdg.value = String(Math.round(own.hdgDeg ?? own.cogDeg ?? 0));
    }
    if (els.inputOwnSog && document.activeElement !== els.inputOwnSog) {
      els.inputOwnSog.value = String(Number((own.sogKn ?? 0).toFixed(1)));
    }
  }

  function syncScenarioSelectUi() {
    if (!els.scenarioSelect) return;
    const baseId = String(activeScenario.id).replace(/-custom-.*$/, "").replace(/-fixture-.*$/, "");
    if ([...els.scenarioSelect.options].some(o => o.value === baseId)) {
      els.scenarioSelect.value = baseId;
    }
    if (els.scenarioDesc) {
      els.scenarioDesc.textContent = tFar2127(uiLang, `scenario.${baseId}.desc`, "");
    }
  }

  function populateLessonsSelect() {
    if (!els.lessonSelect) return;
    const prev = els.lessonSelect.value || FAR2127_TRAINING_LESSONS[0].id;
    const frag = document.createDocumentFragment();
    for (let i = 0; i < FAR2127_TRAINING_LESSONS.length; i++) {
      const lesson = FAR2127_TRAINING_LESSONS[i];
      const opt = document.createElement("option");
      opt.value = lesson.id;
      opt.textContent = uiLang === "vi" ? lesson.titleVi : lesson.titleEn;
      frag.appendChild(opt);
    }
    els.lessonSelect.replaceChildren(frag);
    els.lessonSelect.value = prev;
  }

  function syncSelectedLessonView(gradeResult = null) {
    if (!els.lessonSelect) return;
    const lesson = getFar2127LessonById(els.lessonSelect.value) || FAR2127_TRAINING_LESSONS[0];
    if (!lesson) return;
    if (els.lessonMeta) {
      const scenTitle = tFar2127(uiLang, `scenario.${lesson.recommendedScenarioId}.title`, lesson.recommendedScenarioId);
      els.lessonMeta.textContent = uiLang === "vi"
        ? `Mã: ${lesson.id} · Kịch bản đề xuất: ${scenTitle}`
        : `ID: ${lesson.id} · Recommended scenario: ${scenTitle}`;
    }
    if (els.lessonInstruction) {
      els.lessonInstruction.textContent = uiLang === "vi" ? lesson.instructionVi : lesson.instructionEn;
    }
    if (els.lessonCriteriaList) {
      const frag = document.createDocumentFragment();
      const gradedMap = Object.create(null);
      if (gradeResult && Array.isArray(gradeResult.criteria)) {
        for (let i = 0; i < gradeResult.criteria.length; i++) {
          const item = gradeResult.criteria[i];
          gradedMap[item.id] = Boolean(item.passed);
        }
      }
      for (let i = 0; i < lesson.criteria.length; i++) {
        const c = lesson.criteria[i];
        const li = document.createElement("li");
        const hasGrade = Object.hasOwn(gradedMap, c.id);
        const passed = hasGrade ? gradedMap[c.id] : false;
        li.dataset.passed = hasGrade ? String(passed) : "";
        const prefix = hasGrade ? (passed ? "[OK] " : "[..] ") : "• ";
        li.textContent = `${prefix}${uiLang === "vi" ? c.labelVi : c.labelEn}`;
        frag.appendChild(li);
      }
      els.lessonCriteriaList.replaceChildren(frag);
    }
  }

  function applyLocalization() {
    document.documentElement.lang = uiLang;
    const isVi = uiLang === "vi";

    // ARIA landmarks & controls (ensure zero leaked Vietnamese screen-reader strings in html[lang="en"])
    if (els.workspaceToolbar) {
      els.workspaceToolbar.setAttribute("aria-label", isVi ? "Công cụ không gian làm việc" : "Workspace toolbar");
    }
    if (els.consoleStatusStrip) {
      els.consoleStatusStrip.setAttribute("aria-label", isVi ? "Trạng thái nhanh của radar" : "Radar quick status");
    }
    if (els.trainingPanel) {
      els.trainingPanel.setAttribute("aria-label", isVi ? "Nền tảng giảng viên D15" : "D15 Instructor Platform");
    }
    if (els.d15Tablist) {
      els.d15Tablist.setAttribute("aria-label", isVi ? "Thẻ điều khiển giảng viên D15" : "D15 Instructor Platform tabs");
    }

    // Toolbar buttons (keep legal [role="note"] banner 100% verbatim untouched!)
    if (els.btnFocusToggle) {
      els.btnFocusToggle.textContent = isVi ? "Tập trung Radar" : "Focus Radar";
    }
    if (els.btnRcuSwitch) {
      els.btnRcuSwitch.textContent = "RCU-014 / RCU-015";
    }
    if (els.btnAudioToggle) {
      els.btnAudioToggle.textContent = isVi
        ? (audioEnabled ? "Loa máy (Buzzer): BẬT" : "Loa máy (Buzzer): TẮT")
        : (audioEnabled ? "Audio Buzzer: ON" : "Audio Buzzer: OFF");
    }
    if (els.btnFullscreen) {
      els.btnFullscreen.textContent = isVi ? "Toàn màn hình" : "Fullscreen";
    }
    if (els.btnLangToggle) {
      els.btnLangToggle.textContent = isVi ? "VI / EN" : "EN / VI";
      els.btnLangToggle.setAttribute("aria-pressed", String(!isVi));
    }

    // 5 D15 Tab Labels
    if (els.tabSession) els.tabSession.textContent = isVi ? "Phiên" : "Session";
    if (els.tabHelp) els.tabHelp.textContent = isVi ? "Trợ giúp" : "Help";
    if (els.tabScenarios) els.tabScenarios.textContent = isVi ? "Tình huống" : "Scenarios";
    if (els.tabLessons) els.tabLessons.textContent = isVi ? "Bài học" : "Lessons";
    if (els.tabSources) els.tabSources.textContent = isVi ? "Nguồn & QA" : "Sources & QA";

    // Off-screen hints
    if (els.offScreenState) {
      els.offScreenState.textContent = isVi ? "POWER OFF / ĐANG TẮT" : "POWER OFF";
    }
    if (els.offScreenHint) {
      els.offScreenHint.textContent = isVi
        ? "Nhấn nút POWER trên bàn điều khiển RCU-014/RCU-015 để khởi động radar."
        : "Press the POWER switch on the RCU-014/RCU-015 control unit to boot the radar.";
    }

    // Tab 0 Session buttons
    if (els.btnPause) {
      els.btnPause.textContent = paused
        ? (isVi ? "Tiếp tục" : "Resume")
        : (isVi ? "Tạm dừng" : "Pause");
    }
    if (els.btnStep) els.btnStep.textContent = "+1s";
    if (els.btnReset) els.btnReset.textContent = isVi ? "Đặt lại phiên" : "Reset Session";
    if (els.btnSkipWarmup) {
      els.btnSkipWarmup.textContent = isVi ? "Bỏ qua sấy (Skip Warm-Up)" : "Skip Warm-Up (0s)";
    }
    if (els.btnExportSettings) {
      els.btnExportSettings.textContent = isVi ? "Xuất cấu hình JSON" : "Export Settings JSON";
    }
    if (els.btnImportSettings) {
      els.btnImportSettings.textContent = isVi ? "Nạp cấu hình JSON" : "Import Settings JSON";
    }
    if (els.btnVerifyReplay) {
      els.btnVerifyReplay.textContent = isVi ? "Kiểm tra Replay" : "Verify Replay";
    }
    if (els.btnExportReplay) {
      els.btnExportReplay.textContent = isVi ? "Xuất Replay JSON" : "Export Replay JSON";
    }
    if (els.btnImportReplay) {
      els.btnImportReplay.textContent = isVi ? "Xác minh tệp Replay" : "Verify Replay File";
    }
    if (els.btnApplyOwnship) {
      els.btnApplyOwnship.textContent = isVi ? "Áp dụng" : "Apply";
    }

    // Card titles & small labels
    const textMap = {
      "lbl-telemetry-title": isVi ? "Thông số phiên mô phỏng" : "Session Telemetry",
      "lbl-stat-power": isVi ? "Nguồn" : "Power",
      "lbl-stat-range": isVi ? "Thang tầm" : "Range",
      "lbl-session-controls": isVi ? "Điều khiển phiên & Sấy đèn" : "Session & Warm-Up Controls",
      "lbl-fast-warmup-session": isVi ? "Sấy đèn nhanh (Fast Warm-Up 5s)" : "Fast Warm-Up (5s)",
      "lbl-settings-io-title": isVi ? "Cấu hình JSON (Settings Export / Import)" : "Settings JSON Export / Import",
      "lbl-settings-file": isVi ? "Tải tệp JSON cấu hình" : "Load settings JSON file",
      "lbl-replay-title": isVi ? "Xác minh nhật ký (Replay Verification)" : "Deterministic Replay Verification",
      "lbl-replay-file": isVi ? "Nhập tệp Replay JSON" : "Import Replay JSON file",
      "lbl-bridge-title": tFar2127(uiLang, "d15.bridgeSyncTitle"),
      "lbl-bridge-toggle": isVi ? "Bật đồng bộ 3 máy (Bridge Sync)" : "Enable 3-Device Bridge Sync",
      "lbl-ownship-title": isVi ? "Tàu ta & Danh sách mục tiêu nhanh" : "Own-Ship & Quick Target Summary",
      "lbl-help-cursor-title": isVi ? "Con trỏ & Hộp hướng dẫn bi lăn" : "Cursor & Trackball Guidance Box",
      "lbl-help-rcu-title": isVi ? "Bàn điều khiển RCU-014 và RCU-015" : "RCU-014 & RCU-015 Control Units",
      "lbl-help-sxga-title": isVi ? "Tương tác màn hình SXGA 1280×1024" : "MU-201CR SXGA Box Interaction",
      "lbl-help-keys-title": isVi ? "Phím tắt bàn phím PC" : "PC Keyboard Shortcuts",
      "lbl-key-col": isVi ? "Phím" : "Key",
      "lbl-act-col": isVi ? "Chức năng" : "Action",
      "lbl-scenario-title": isVi ? "Tình huống hàng hải (5 kịch bản)" : "Maritime Scenarios (5)",
      "lbl-scenario-select": isVi ? "Chọn kịch bản" : "Select scenario",
      "lbl-env-title": isVi ? "Môi trường & Tàu ta (Giảng viên)" : "Instructor Environment & Own-Ship",
      "lbl-inst-sea": tFar2127(uiLang, "d15.seaState"),
      "lbl-inst-rain": tFar2127(uiLang, "d15.rainRate"),
      "lbl-inst-inter": tFar2127(uiLang, "d15.interference"),
      "lbl-inst-helm": tFar2127(uiLang, "d15.ownshipHelm"),
      "lbl-inst-speed": tFar2127(uiLang, "d15.ownshipSpeed"),
      "lbl-fixtures-title": isVi ? "Biến cố & Tùy chọn huấn luyện (16 Fixtures)" : "Training Fixtures & Fault Injection (16)",
      "lbl-lessons-title": isVi ? "8 Bài học thực hành chấm điểm (FAR2127-LEARN-01..08)" : "8 Graded Training Lessons (FAR2127-LEARN-01..08)",
      "lbl-lesson-select": isVi ? "Chọn bài học" : "Select lesson",
      "btn-start-lesson": isVi ? "Bắt đầu bài học" : "Start Lesson",
      "btn-grade-lesson": isVi ? "Chấm điểm bài học" : "Grade Lesson",
      "lbl-nmea-title": isVi ? "Giám sát câu lệnh NMEA-0183 ($RA*)" : "Live NMEA-0183 Monitor ($RA*)",
      "lbl-storage-title": isVi ? "Lưu trữ cục bộ trình duyệt (localStorage)" : "Browser Local Storage Settings",
      "btn-save-local": isVi ? "Lưu cấu hình" : "Save Settings",
      "btn-load-local": isVi ? "Nạp từ máy" : "Load Saved",
      "btn-clear-local": isVi ? "Xóa cấu hình lưu" : "Clear Saved",
      "lbl-gov-title": isVi ? "Hồ sơ đăng ký thiết bị & Quản trị (HOLD)" : "Device Register & Governance (HOLD)",
      "mobile-training-note": isVi
        ? "Khuyến nghị màn hình ngang ≥1280px để thao tác MU-201CR SXGA và bàn phím RCU-014/015 đầy đủ."
        : "Landscape display ≥1280px recommended for full MU-201CR SXGA and RCU-014/015 console operation.",
      "footer-disclaimer": isVi
        ? "Mô phỏng radar hàng hải FURUNO FAR-2127 sử dụng dữ liệu tổng hợp (echo radar, ARPA, AIS, NMEA-0183) dựa trên tài liệu tham chiếu công khai. Chỉ phục vụ huấn luyện lớp học, tuyệt đối không dùng để dẫn tàu thực tế."
        : "FURUNO FAR-2127 marine radar simulator uses synthetic data (radar echoes, ARPA, AIS, NMEA-0183) derived from public reference documentation. For classroom training only; never use for real navigation.",
      "sc-digits": isVi
        ? "Chọn mục Menu 1–9 / 0 quay lại (hoặc phím tắt chức năng khi đóng menu)"
        : "Select Menu item 1–9 / 0 back (or direct radar shortcuts when menu is closed)",
      "sc-menu": isVi ? "Mở trình đơn / Quay lại (TB RIGHT)" : "Open Menu / Back (TB RIGHT)",
      "sc-enter": isVi ? "Xác nhận (ENTER / MARK)" : "Confirm (ENTER / MARK)",
      "sc-arrows": isVi ? "Di chuyển con trỏ / chọn mục trong menu" : "Move cursor / navigate menu items",
      "sc-range": isVi ? "Giảm / Tăng thang tầm (RANGE − / +)" : "Decrease / Increase range scale (RANGE − / +)",
      "sc-tx-ack": isVi
        ? "Chuyển STBY/TX · Xác nhận báo động (ALARM ACK)"
        : "Toggle STBY/TX · Acknowledge alarm (ALARM ACK)",
      "sc-fkeys": isVi ? "Phím chức năng lập trình F1–F4" : "Programmable function keys F1–F4",
      "sc-fs": isVi ? "Bật / Tắt toàn màn hình" : "Toggle fullscreen mode",
    };
    for (const id of Object.keys(textMap)) {
      const node = document.getElementById(id);
      if (node) node.textContent = textMap[id];
    }

    // Tab 1 Help bullet lists localized with safe DOM textContent/replaceChildren APIs
    const renderHelpList = (listId, items) => {
      const listEl = document.getElementById(listId);
      if (!listEl) return;
      const frag = document.createDocumentFragment();
      for (let i = 0; i < items.length; i++) {
        const li = document.createElement("li");
        const strong = document.createElement("strong");
        strong.textContent = items[i][0];
        li.appendChild(strong);
        li.appendChild(document.createTextNode(items[i][1]));
        frag.appendChild(li);
      }
      listEl.replaceChildren(frag);
    };
    renderHelpList("help-rcu-list", isVi
      ? [
          ["RCU-014:", " Bàn phím đầy đủ với 6 núm xoay chuyên dụng (GAIN, A/C SEA, A/C RAIN, EBL, VRM, BRILL + TUNE), phím mục tiêu ARPA, phím số 1–9/0 và bộ bi lăn."],
          ["RCU-015:", " Bộ bi lăn gọn (Trackball Module) giữ nguyên POWER, STBY TX, ALARM ACK, RANGE −/+, MENU, F1–F4 và thao tác toàn bộ 51 ô trên màn hình SXGA."],
        ]
      : [
          ["RCU-014:", " Full keyboard with 6 dedicated rotary knobs (GAIN, A/C SEA, A/C RAIN, EBL, VRM, BRILL + TUNE), ARPA target keys, numeric keys 1–9/0, and trackball module."],
          ["RCU-015:", " Compact Trackball Module keeping POWER, STBY TX, ALARM ACK, RANGE −/+, MENU, F1–F4, and full interaction across all 51 SXGA screen boxes."],
        ]);
    renderHelpList("help-sxga-list", isVi
      ? [
          ["Chuột trái (LEFT):", " Bắt / chọn mục tiêu trên PPI, hoặc kích hoạt chức năng chính của ô SXGA (TX/STBY, RANGE+, MODE, TRIAL, MENU...)."],
          ["Con lăn (WHEEL):", " Cuộn lên (+1) / xuống (−1) để tăng giảm thang tầm, giá trị DSP, EBL/VRM, hướng thử điều động, hoặc cuộn danh sách menu."],
          ["Chuột phải (RIGHT):", " Quay lại / đóng menu, hủy Trial về OFF, đổi đơn vị / bật REF (R) trên mục tiêu đang theo dõi."],
        ]
      : [
          ["Left click (LEFT):", " Acquire / select a target on the PPI, or invoke the primary action of any SXGA box (TX/STBY, RANGE+, MODE, TRIAL, MENU...)."],
          ["Scroll wheel (WHEEL):", " Roll up (+1) / down (−1) to step range scale, DSP levels, EBL/VRM, Trial Maneuver course, or scroll menu lists."],
          ["Right click (RIGHT):", " Step back / close menu, cancel Trial to OFF, toggle units, or designate REF (R) on a tracked target."],
        ]);

    // Default buttons on instructor sliders
    const defLabel = isVi ? "Mặc định" : "Default";
    for (const btn of [els.btnSeaDefault, els.btnRainDefault, els.btnInterferenceDefault, els.btnHelmDefault, els.btnSpeedDefault]) {
      if (btn) btn.textContent = defLabel;
    }

    // Localize scenario <option> titles
    if (els.scenarioSelect) {
      for (let i = 0; i < els.scenarioSelect.options.length; i++) {
        const opt = els.scenarioSelect.options[i];
        opt.textContent = tFar2127(uiLang, `scenario.${opt.value}.title`, opt.value);
      }
      syncScenarioSelectUi();
    }

    // Localize all 16 fixture labels (preserving Fast ARPA Acq dual match!)
    const fixtureLabels = document.querySelectorAll("[data-fixture-label]");
    for (let i = 0; i < fixtureLabels.length; i++) {
      const span = fixtureLabels[i];
      const fId = span.getAttribute("data-fixture-label");
      if (fId) {
        span.textContent = fixtureLabelFor(uiLang, fId);
      }
    }

    // Localize lessons dropdown, detail view & any active status message
    populateLessonsSelect();
    const activeGradeForSelection =
      activeLessonStatus?.kind === "graded" &&
      activeLessonStatus.result?.lessonId === els.lessonSelect?.value
        ? activeLessonStatus.result
        : null;
    syncSelectedLessonView(activeGradeForSelection);
    refreshLocalizedStatuses();
  }

  function syncUi() {
    if (!bridge) return;
    const st = getFarState();
    const isOff = st.powerState === "off";
    const isVi = uiLang === "vi";

    // Power & Menu attributes on #lcd
    if (els.lcd) {
      els.lcd.dataset.powerState = st.powerState;
      els.lcd.dataset.menuOpen = String(Boolean(st.menu?.open));
    }

    // Off-screen veil visibility
    if (els.offScreen) {
      els.offScreen.hidden = !isOff;
      els.offScreen.setAttribute("aria-hidden", String(!isOff));
    }

    // Panel dimmer CSS glow
    const glow = isOff ? 0 : Math.max(0.1, Math.min(1, (st.panelDimmer ?? 70) / 100));
    document.documentElement.style.setProperty("--panel-glow", String(glow));

    // RCU-014 <-> RCU-015 Deck Sync
    const variant = st.rcuVariant === "RCU-015" ? "RCU-015" : "RCU-014";
    if (els.rcuDeck) {
      els.rcuDeck.dataset.rcu = variant;
      els.rcuDeck.dataset.rcuVariant = variant;
    }
    if (els.rcu014Panel) {
      els.rcu014Panel.hidden = variant === "RCU-015";
    }
    if (els.btnRcuSwitch) {
      els.btnRcuSwitch.setAttribute("aria-pressed", String(variant === "RCU-015"));
    }
    if (els.rcuTitle) {
      els.rcuTitle.textContent = tFar2127(
        uiLang,
        variant === "RCU-015" ? "rcu.rcu015Title" : "rcu.rcu014Title",
      );
    }
    if (els.rcuModePill) {
      els.rcuModePill.textContent = variant;
    }

    // TX LED & Alarm ACK button
    if (els.txLed) {
      els.txLed.dataset.state = st.powerState;
    }
    const alarmActive = Boolean(st.arpaAis?.alarms?.unackedCount > 0 || st.arpaAis?.alarms?.buzzerActive);
    if (els.btnAlarmAck) {
      els.btnAlarmAck.dataset.alarm = String(alarmActive);
    }

    // F1-F4 dynamic cues
    for (const fk of ["f1", "f2", "f3", "f4"]) {
      if (els.fCues[fk]) {
        els.fCues[fk].textContent = formatFKeyShort(st.fKeyAssignments?.[fk]);
      }
    }

    // Rotary knobs & value badges (never fight active user input mid-drag)
    const activeEbl = st.eblActiveSlot === 2 ? st.ebl2 : st.ebl1;
    const activeVrm = st.vrmActiveSlot === 2 ? st.vrm2 : st.vrm1;
    const vrmPct = st.rangeNm > 0 ? Math.round(Math.max(0, Math.min(100, (activeVrm.nm / st.rangeNm) * 100))) : 0;

    const knobValues = {
      gain: Math.round(st.dsp.gain),
      ac_sea: Math.round(st.dsp.acSea),
      ac_rain: Math.round(st.dsp.acRain),
      ebl: Math.round(activeEbl.deg) % 360,
      vrm: vrmPct,
      brill: Math.round(st.brill.screenPct),
      tune: Math.round(st.dsp.tune),
    };
    for (const cid of ROTARY_CONTROLS) {
      const inp = els.knobs[cid];
      if (inp && draggingKnobControl !== cid) {
        inp.value = String(knobValues[cid]);
      }
    }
    if (els.knobBadges.gain) els.knobBadges.gain.textContent = String(knobValues.gain);
    if (els.knobBadges.ac_sea) els.knobBadges.ac_sea.textContent = `${knobValues.ac_sea} ${st.dsp.seaAutoMode}`;
    if (els.knobBadges.ac_rain) els.knobBadges.ac_rain.textContent = `${knobValues.ac_rain} ${st.dsp.rainAutoMode}`;
    if (els.knobBadges.ebl) els.knobBadges.ebl.textContent = `${st.eblActiveSlot}:${formatKnobEbl(activeEbl.deg)}`;
    if (els.knobBadges.vrm) els.knobBadges.vrm.textContent = `${st.vrmActiveSlot}:${activeVrm.nm.toFixed(2)}`;
    if (els.knobBadges.brill) els.knobBadges.brill.textContent = `${knobValues.brill}%`;
    if (els.knobBadges.tune) els.knobBadges.tune.textContent = st.dsp.tuneMode === "AUTO" ? "AUTO" : `${knobValues.tune}`;

    // Status Strip (NEVER leak MAIN MENU / 1 ECHO / 9 TEST when menu is closed!)
    const powerLabel = st.powerState === "off"
      ? (isVi ? "POWER OFF / ĐANG TẮT" : "POWER OFF")
      : st.powerState === "warmup"
        ? `WARM-UP ${st.warmupRemainingSec}s`
        : st.powerState === "standby"
          ? "STBY"
          : "TX";
    if (els.stripPowerState) {
      els.stripPowerState.dataset.powerState = st.powerState;
      els.stripPowerState.textContent = powerLabel;
    }
    const rangeStr = formatFar2127Range(st.rangeNm, st.rangeUnit);
    const effMode = st.effectiveModes?.presentationMode || st.presentationMode;
    const effMotion = st.effectiveModes?.motionMode || st.motionMode;
    const stripParts = [
      `${rangeStr} · ${st.pulseLength}`,
      `${effMode} ${effMotion}`,
      variant,
      st.paletteId,
    ];
    if (st.arpaAis?.trial?.mode && st.arpaAis.trial.mode !== "OFF") {
      stripParts.push(
        isVi
          ? `TRIAL ${st.arpaAis.trial.mode} / THỬ ĐIỀU ĐỘNG`
          : `TRIAL ${st.arpaAis.trial.mode}`,
      );
    }
    if (st.heldControls?.power && !isOff) {
      stripParts.push(`HOLD POWER ${(st.heldControls.powerRemainingMs / 1000).toFixed(1)}s`);
    }
    if (els.stripTelemetry) {
      els.stripTelemetry.textContent = stripParts.join(" · ");
    }

    // Tab 0 Telemetry
    const own = (st.ownshipSnapshot && st.ownshipSnapshot.lat !== null && st.ownshipSnapshot.lat !== undefined)
      ? st.ownshipSnapshot
      : (bridge.maritimeWorld?.ownship || {});
    const ttCount = st.arpaAis?.arpaTargets?.length ?? 0;
    const aisCount = st.arpaAis?.ais?.displayedCount ?? st.arpaAis?.ais?.targets?.length ?? 0;
    if (els.statPower) els.statPower.textContent = powerLabel;
    if (els.statRange) els.statRange.textContent = `${rangeStr} / ${st.pulseLength}`;
    if (els.statHdg) els.statHdg.textContent = formatDeg3(own.hdgDeg ?? own.cogDeg ?? 0);
    if (els.statSog) els.statSog.textContent = `${Number(own.sogKn ?? 0).toFixed(1)} kn`;
    if (els.statRcu) els.statRcu.textContent = variant;
    if (els.statTargets) els.statTargets.textContent = `${ttCount} TT / ${aisCount} AIS`;
    if (els.statTick) els.statTick.textContent = `${st.simTick} s`;
    if (els.statEvents) els.statEvents.textContent = String(bridge.history.length);

    if (els.chkFastWarmup) {
      els.chkFastWarmup.checked = Boolean(st.fixtures?.fastWarmup);
    }

    // Bridge Sync readout
    if (els.bridgeDeviceActions) {
      els.bridgeDeviceActions.hidden = !bridgeSyncEnabled;
    }
    if (els.bridgeSyncReadout) {
      if (bridgeSyncEnabled) {
        const fcvState = bridge.devices[FCV588_ADAPTER.id]?.deviceState;
        const mdcState = bridge.devices[MDC2060_ADAPTER.id]?.deviceState;
        const depthVal = bridge.sensorBus?.depthM ?? bridge.maritimeWorld?.ownship?.depthM;
        const depthTxt = Number.isFinite(depthVal) ? `${depthVal.toFixed(1)} m` : "---";
        const fcvPower = fcvState?.power ?? "off";
        const mdcPower = mdcState?.powerMode ?? "off";
        els.bridgeSyncReadout.textContent = isVi
          ? `Đồng bộ 3 máy · FCV-588: ${fcvPower} · MDC-2060: ${mdcPower} · Độ sâu: ${depthTxt}`
          : `3-Device Sync · FCV-588: ${fcvPower} · MDC-2060: ${mdcPower} · Depth: ${depthTxt}`;
      } else {
        els.bridgeSyncReadout.textContent = isVi
          ? "Chế độ đơn máy: FAR-2127"
          : "Single-device mode: FAR-2127";
      }
    }

    // ARPA & AIS Quick Lists (capped to 40 DOM rows for 60 FPS under stress1000Ais)
    if (els.arpaCountSummary) {
      els.arpaCountSummary.textContent = `ARPA TT: ${ttCount} / 100`;
    }
    if (els.arpaTargetList) {
      const frag = document.createDocumentFragment();
      const ttList = st.arpaAis?.arpaTargets || [];
      const limit = Math.min(ttList.length, 40);
      for (let i = 0; i < limit; i++) {
        const t = ttList[i];
        const li = document.createElement("li");
        const cpaTxt = Number.isFinite(t.cpaNm) ? t.cpaNm.toFixed(2) : "---";
        const tcpaTxt = Number.isFinite(t.tcpaMin) ? `${t.tcpaMin.toFixed(1)}m` : "---";
        const refTag = t.referenceTarget ? " [R]" : "";
        const rngTxt = Number.isFinite(t.rangeNm) ? `${t.rangeNm.toFixed(2)}NM` : "---";
        li.textContent = `${t.targetId}${refTag} · ${rngTxt} · ${formatDeg3(t.bearingDeg)} · CPA ${cpaTxt} / ${tcpaTxt}`;
        frag.appendChild(li);
      }
      els.arpaTargetList.replaceChildren(frag);
    }
    if (els.aisCountSummary) {
      els.aisCountSummary.textContent = `AIS: ${aisCount} / 1000`;
    }
    if (els.aisTargetList) {
      const frag = document.createDocumentFragment();
      const aisList = st.arpaAis?.ais?.targets || [];
      const limit = Math.min(aisList.length, 40);
      for (let i = 0; i < limit; i++) {
        const a = aisList[i];
        const li = document.createElement("li");
        const nm = a.name || a.mmsi;
        const rng = Number.isFinite(a.rangeNm) ? `${a.rangeNm.toFixed(2)}NM` : "---";
        li.textContent = `${nm} (${a.mmsi}) · ${rng}`;
        frag.appendChild(li);
      }
      els.aisTargetList.replaceChildren(frag);
    }

    // Tab 1 Help: Live Cursor & Guidance Box
    if (els.helpCursorReadout && st.cursor) {
      const boxLabel = st.cursor.hoverBoxId ? localizeFar2127Box(st.cursor.hoverBoxId, uiLang) : "PPI";
      els.helpCursorReadout.textContent = `CURSOR: (${st.cursor.xPx}, ${st.cursor.yPx}) · ${boxLabel} · ${formatDeg3(st.cursor.bearingDeg)} / ${(st.cursor.rangeNm ?? 0).toFixed(2)} NM`;
    }
    if (els.helpGuidanceReadout && st.guidance) {
      const lTxt = st.guidance.leftAction?.startsWith("guidance.")
        ? tFar2127(uiLang, st.guidance.leftAction)
        : localizeFar2127GuidanceAction(st.guidance.leftAction, uiLang);
      const wTxt = st.guidance.wheelAction?.startsWith("guidance.")
        ? tFar2127(uiLang, st.guidance.wheelAction)
        : localizeFar2127GuidanceAction(st.guidance.wheelAction, uiLang);
      const rTxt = st.guidance.rightAction?.startsWith("guidance.")
        ? tFar2127(uiLang, st.guidance.rightAction)
        : localizeFar2127GuidanceAction(st.guidance.rightAction, uiLang);
      els.helpGuidanceReadout.textContent = `LEFT: ${lTxt} | WHEEL: ${wTxt} | RIGHT: ${rTxt}`;
    }

    // Tab 2 Fixtures & Instructor Overrides
    const fixtureChecks = document.querySelectorAll("input[data-fixture]");
    for (let i = 0; i < fixtureChecks.length; i++) {
      const cb = fixtureChecks[i];
      const fId = cb.getAttribute("data-fixture");
      if (fId && st.fixtures && Object.hasOwn(st.fixtures, fId)) {
        cb.checked = Boolean(st.fixtures[fId]);
      }
    }
    const ov = st.instructorOverrides || {};
    if (els.valSeaState) els.valSeaState.textContent = ov.seaState >= 0 ? String(ov.seaState) : "AUTO";
    if (els.valRainRate) els.valRainRate.textContent = ov.rainRate >= 0 ? String(ov.rainRate) : "AUTO";
    if (els.valInterference) els.valInterference.textContent = ov.interference >= 0 ? String(ov.interference) : "AUTO";
    if (els.valInstHelm) els.valInstHelm.textContent = ov.helmDeg >= 0 ? `${ov.helmDeg}°` : "AUTO";
    if (els.valInstSpeed) els.valInstSpeed.textContent = ov.speedKn >= 0 ? `${ov.speedKn} kn` : "AUTO";

    const defSea = Math.max(0, Math.min(6, Math.round(activeScenario?.weather?.seaState ?? 2)));
    const defRain = Math.max(0, Math.min(6, Math.round(activeScenario?.weather?.rainRate ?? 0)));
    const defInterf = Math.max(
      0,
      Math.min(
        3,
        Math.round(
          activeScenario?.weather?.interferenceLevel ??
          (activeScenario?.weather?.interferenceSource ? 2 : 0),
        ),
      ),
    );
    const rawDefHelm = bridge?.maritimeWorld?.ownship?.hdgDeg ?? activeScenario?.ownship?.hdgDeg ?? 0;
    const defHelm = Math.round(((rawDefHelm % 360) + 360) % 360) % 360;
    const rawDefSpd = bridge?.maritimeWorld?.ownship?.sogKn ?? activeScenario?.ownship?.sogKn ?? 12;
    const defSpeed = Number(Math.max(0, Math.min(30, rawDefSpd)).toFixed(1));
    if (els.sliderSeaState && draggingInstSlider !== "inst_sea_state") {
      els.sliderSeaState.value = String(ov.seaState >= 0 ? ov.seaState : defSea);
    }
    if (els.sliderRainRate && draggingInstSlider !== "inst_rain_rate") {
      els.sliderRainRate.value = String(ov.rainRate >= 0 ? ov.rainRate : defRain);
    }
    if (els.sliderInterference && draggingInstSlider !== "inst_interference") {
      els.sliderInterference.value = String(ov.interference >= 0 ? ov.interference : defInterf);
    }
    if (els.sliderInstHelm && draggingInstSlider !== "inst_helm") {
      els.sliderInstHelm.value = String(ov.helmDeg >= 0 ? Math.round(ov.helmDeg) % 360 : defHelm);
    }
    if (els.sliderInstSpeed && draggingInstSlider !== "inst_speed") {
      els.sliderInstSpeed.value = String(ov.speedKn >= 0 ? Math.max(0, Math.min(30, ov.speedKn)) : defSpeed);
    }

    // Active alarm status (keep empty when OFF or 0 alarms so no stale alarm text remains in live rail)
    const activeAlarms = st.arpaAis?.alarms?.queue || [];
    const topAlarm = st.arpaAis?.alarms?.topAlarm || null;
    if (els.sensorFaultReadout) {
      if (!isOff && activeAlarms.length > 0 && topAlarm) {
        els.sensorFaultReadout.textContent = `${activeAlarms.length}: ${localizeFar2127Alarm(topAlarm.id, uiLang)}`;
      } else {
        els.sensorFaultReadout.textContent = isVi ? "Trạng thái bình thường (OK)" : "All sensors nominal (OK)";
      }
    }
    const nextAlarmSummary = (!isOff && activeAlarms.length > 0 && topAlarm)
      ? localizeFar2127Alarm(topAlarm.id, uiLang)
      : "";
    if (nextAlarmSummary !== lastAlarmSummary) {
      lastAlarmSummary = nextAlarmSummary;
      if (els.alarmStatus) {
        els.alarmStatus.textContent = nextAlarmSummary;
      }
    }

    // Tab 4 Live $RA* NMEA Monitor
    if (els.nmeaMonitor) {
      const outLines = Array.isArray(st.nmeaOut) ? st.nmeaOut : [];
      const busLines = Array.isArray(bridge.sensorBus?.sentences) ? bridge.sensorBus.sentences : [];
      const combined = [...outLines.slice(0, 12), ...busLines.slice(0, 6)];
      els.nmeaMonitor.textContent = combined.length > 0
        ? combined.join("\n")
        : (isOff ? "$RA* standby (POWER OFF)" : "$RAOSD / $RARSD / $RATTM / $RATTD / $RAALR");
    }
  }

  // =========================================================================
  // Wire SXGA Canvas Pointer, Wheel, Left/Right/Middle Click
  // =========================================================================
  sxgaBinding = bindFar2127SxgaPointer({
    canvas,
    emit: input => dispatchFar(input),
    onHoverBox(boxId) {
      if (boxId !== hoveredBoxId) {
        hoveredBoxId = boxId;
        needsRender = true;
        if (paused) {
          needsRender = false;
          renderCurrentFrame();
        }
      }
    },
  });
  disposables.push(sxgaBinding);

  // =========================================================================
  // Wire ALL 5 Hold Keys through unmodified shared web/hold-input.mjs
  // =========================================================================
  for (let i = 0; i < HOLD_CONTROLS.length; i++) {
    const cid = HOLD_CONTROLS[i];
    const btn = document.querySelector(`#rcu-deck button[data-control="${cid}"]`);
    if (!btn) continue;
    const handle = bindHoldControl({
      button: btn,
      control: cid,
      emit: input => dispatchFar(input),
    });
    disposables.push(handle);
    cancelables.push(handle);
  }

  // =========================================================================
  // Wire Momentary Press Buttons on RCU Deck & Toolbar rcu_switch
  // =========================================================================
  const momentaryButtons = document.querySelectorAll("button[data-control]");
  for (let i = 0; i < momentaryButtons.length; i++) {
    const btn = momentaryButtons[i];
    const cid = btn.getAttribute("data-control");
    if (!cid || HOLD_CONTROLS.includes(cid) || cid === "cursor_pad" || cid === "keypad" || cid === "trackball") {
      continue;
    }
    const onClick = () => {
      dispatchFar({ kind: "press", control: cid });
    };
    btn.addEventListener("click", onClick);
    disposables.push({ dispose: () => btn.removeEventListener("click", onClick) });
  }

  // Wire Trackball WHEEL button scroll support (in addition to its click -> tb_wheel_push)
  if (els.btnTbWheelPush) {
    const wheelBinding = bindFar2127RotaryControl({
      element: els.btnTbWheelPush,
      control: "tb_wheel",
      emit: input => dispatchFar(input),
    });
    disposables.push(wheelBinding);
  }

  // =========================================================================
  // Wire RCU-014 Numeric Keypad (0-9)
  // =========================================================================
  const keypadButtons = document.querySelectorAll('button[data-control="keypad"][data-key]');
  for (let i = 0; i < keypadButtons.length; i++) {
    const btn = keypadButtons[i];
    const key = btn.getAttribute("data-key");
    if (!key) continue;
    const onClick = () => {
      dispatchFar({ kind: "keypad", control: "keypad", key });
    };
    btn.addEventListener("click", onClick);
    disposables.push({ dispose: () => btn.removeEventListener("click", onClick) });
  }

  // =========================================================================
  // Wire 7 Dedicated Rotary Knobs + Step & Push Buttons
  // =========================================================================
  for (let i = 0; i < ROTARY_CONTROLS.length; i++) {
    const cid = ROTARY_CONTROLS[i];
    const inp = els.knobs[cid];
    if (!inp) continue;
    const handle = bindFar2127RotaryControl({
      element: inp,
      control: cid,
      emit: input => dispatchFar(input),
      getRangeNm: () => getFarState().rangeNm,
    });
    const onPointerDown = () => {
      draggingKnobControl = cid;
    };
    const onPointerEnd = () => {
      if (draggingKnobControl === cid) draggingKnobControl = null;
    };
    inp.addEventListener("pointerdown", onPointerDown);
    inp.addEventListener("pointerup", onPointerEnd);
    inp.addEventListener("pointercancel", onPointerEnd);
    inp.addEventListener("blur", onPointerEnd);
    disposables.push(handle, {
      dispose() {
        inp.removeEventListener("pointerdown", onPointerDown);
        inp.removeEventListener("pointerup", onPointerEnd);
        inp.removeEventListener("pointercancel", onPointerEnd);
        inp.removeEventListener("blur", onPointerEnd);
      },
    });
  }

  const stepButtons = document.querySelectorAll("button[data-step-control][data-step]");
  for (let i = 0; i < stepButtons.length; i++) {
    const btn = stepButtons[i];
    const cid = btn.getAttribute("data-step-control");
    const step = Number(btn.getAttribute("data-step"));
    if (!cid || !Number.isInteger(step) || step === 0) continue;
    const onClick = () => dispatchFar({ kind: "rotate", control: cid, steps: step });
    btn.addEventListener("click", onClick);
    disposables.push({ dispose: () => btn.removeEventListener("click", onClick) });
  }

  const pushButtons = document.querySelectorAll("button[data-push-control]");
  for (let i = 0; i < pushButtons.length; i++) {
    const btn = pushButtons[i];
    const cid = btn.getAttribute("data-push-control");
    if (!cid) continue;
    const onClick = () => dispatchFar({ kind: "push", control: cid });
    btn.addEventListener("click", onClick);
    disposables.push({ dispose: () => btn.removeEventListener("click", onClick) });
  }

  // =========================================================================
  // Wire Trackball 2D Drag Surface & 4-Way Repeat Cursor Pad
  // =========================================================================
  if (els.trackballBall) {
    const tbHandle = bindFar2127TrackballSurface({
      element: els.trackballBall,
      emit: input => dispatchFar(input),
    });
    disposables.push(tbHandle);
    cancelables.push(tbHandle);
  }

  const padButtons = document.querySelectorAll('button[data-control="cursor_pad"][data-direction]');
  for (let i = 0; i < padButtons.length; i++) {
    const btn = padButtons[i];
    const dir = btn.getAttribute("data-direction");
    if (!dir) continue;
    const padHandle = bindFar2127RepeatPadControl({
      button: btn,
      direction: dir,
      emit: input => dispatchFar(input),
    });
    disposables.push(padHandle);
    cancelables.push(padHandle);
  }

  // =========================================================================
  // Global Keyboard Shortcuts (Digits 0-9, Menu/Esc, Enter, Arrows, F1-F4, F11)
  // =========================================================================
  function toggleFullscreenSafe() {
    try {
      if (document.fullscreenElement) {
        const res = document.exitFullscreen?.();
        res?.catch?.(() => {});
      } else {
        const res = document.documentElement.requestFullscreen?.();
        res?.catch?.(() => {});
      }
    } catch {
      // Safe no-op in headless/restricted environments
    }
  }

  function onGlobalKeyDown(event) {
    if (!shouldRouteFar2127Shortcut(event)) return;
    const key = event.key;
    if (/^[0-9]$/.test(key)) {
      event.preventDefault();
      dispatchFar({ kind: "keypad", control: "keypad", key });
      return;
    }
    if (key === "Escape") {
      event.preventDefault();
      dispatchFar({ kind: "press", control: "tb_right" });
      return;
    }
    if (key === "Enter") {
      if (getFarState().menu?.open || getFarState().targetListOpen) {
        event.preventDefault();
        dispatchFar({ kind: "press", control: "enter_mark" });
      }
      return;
    }
    if (key === "ArrowUp") {
      event.preventDefault();
      dispatchFar({ kind: "pad", control: "cursor_pad", direction: "up" });
      return;
    }
    if (key === "ArrowDown") {
      event.preventDefault();
      dispatchFar({ kind: "pad", control: "cursor_pad", direction: "down" });
      return;
    }
    if (key === "ArrowLeft") {
      event.preventDefault();
      dispatchFar({ kind: "pad", control: "cursor_pad", direction: "left" });
      return;
    }
    if (key === "ArrowRight") {
      event.preventDefault();
      dispatchFar({ kind: "pad", control: "cursor_pad", direction: "right" });
      return;
    }
    if (key === "m" || key === "M") {
      event.preventDefault();
      dispatchFar({ kind: "press", control: "menu" });
      return;
    }
    if (key === "t" || key === "T") {
      event.preventDefault();
      dispatchFar({ kind: "press", control: "stby_tx" });
      return;
    }
    if (key === "a" || key === "A") {
      event.preventDefault();
      dispatchFar({ kind: "press", control: "alarm_ack" });
      return;
    }
    if (key === "-" || key === "_") {
      event.preventDefault();
      dispatchFar({ kind: "press", control: "range_minus" });
      return;
    }
    if (key === "=" || key === "+") {
      event.preventDefault();
      dispatchFar({ kind: "press", control: "range_plus" });
      return;
    }
    if (key === "F1" || key === "F2" || key === "F3" || key === "F4") {
      event.preventDefault();
      dispatchFar({ kind: "press", control: key.toLowerCase() });
      return;
    }
    if (key === "F11") {
      event.preventDefault();
      toggleFullscreenSafe();
    }
  }
  document.addEventListener("keydown", onGlobalKeyDown);
  disposables.push({ dispose: () => document.removeEventListener("keydown", onGlobalKeyDown) });

  // =========================================================================
  // Top Workspace Toolbar: Focus Mode, Audio Buzzer, Fullscreen, EN/VI Toggle
  // =========================================================================
  els.btnFocusToggle?.addEventListener("click", () => {
    focusMode = !focusMode;
    if (els.workbench) {
      els.workbench.classList.toggle("focus-mode", focusMode);
      els.workbench.dataset.focusMode = String(focusMode);
    }
    els.btnFocusToggle.setAttribute("aria-pressed", String(focusMode));
  });

  els.btnAudioToggle?.addEventListener("click", () => {
    audioEnabled = !audioEnabled;
    els.btnAudioToggle.setAttribute("aria-pressed", String(audioEnabled));
    applyLocalization();
    if (audioEnabled) {
      buzzer.play("tactile");
    }
  });

  els.btnFullscreen?.addEventListener("click", () => {
    toggleFullscreenSafe();
  });

  function onFullscreenChange() {
    if (els.btnFullscreen) {
      els.btnFullscreen.setAttribute("aria-pressed", String(Boolean(document.fullscreenElement)));
    }
  }
  document.addEventListener("fullscreenchange", onFullscreenChange);
  disposables.push({ dispose: () => document.removeEventListener("fullscreenchange", onFullscreenChange) });

  els.btnLangToggle?.addEventListener("click", () => {
    uiLang = uiLang === "vi" ? "en" : "vi";
    if (getFarState().powerState === "off") {
      if (lessonAttempt) {
        if (isCleanPreStartBoundary(lessonAttempt)) {
          const canAdvanceBoot = isCleanPreStartBoundary(sessionBootBoundary);
          try {
            bridge = dispatchBridgeInput(
              bridge,
              activeAdapters,
              FAR2127_ID,
              { kind: "restore-settings", settings: { language: uiLang } },
              activeScenario,
            );
            const nextBoundary = {
              startSeq: bridge.history.length,
              startSessionHash: bridgeSessionHash(bridge),
            };
            lessonAttempt = {
              ...lessonAttempt,
              startSeq: nextBoundary.startSeq,
              startSessionHash: nextBoundary.startSessionHash,
            };
            if (canAdvanceBoot) {
              sessionBootBoundary = nextBoundary;
            }
          } catch {
            // Ignore
          }
        }
      } else {
        const canAdvanceBoot = isCleanPreStartBoundary(sessionBootBoundary);
        if (canAdvanceBoot) {
          try {
            bridge = dispatchBridgeInput(
              bridge,
              activeAdapters,
              FAR2127_ID,
              { kind: "restore-settings", settings: { language: uiLang } },
              activeScenario,
            );
            sessionBootBoundary = {
              startSeq: bridge.history.length,
              startSessionHash: bridgeSessionHash(bridge),
            };
          } catch {
            // Ignore
          }
        } else if (!hasPriorOperatorInput()) {
          try {
            bridge = dispatchBridgeInput(
              bridge,
              activeAdapters,
              FAR2127_ID,
              { kind: "restore-settings", settings: { language: uiLang } },
              activeScenario,
            );
          } catch {
            // Ignore
          }
        }
      }
    }
    applyLocalization();
    syncUi();
    announceLive(uiLang === "vi" ? "Ngôn ngữ giao diện: Tiếng Việt." : "Interface language: English.");
    needsRender = false;
    renderCurrentFrame();
  });

  // =========================================================================
  // Tab 0: Session Controls, Settings JSON I/O, Replay Verify, Bridge Sync
  // =========================================================================
  els.btnPause?.addEventListener("click", () => {
    paused = !paused;
    if (paused) {
      lastRafMs = null;
    }
    applyLocalization();
    announceLive(paused
      ? (uiLang === "vi" ? "Đã tạm dừng phiên mô phỏng." : "Simulation paused.")
      : (uiLang === "vi" ? "Đã tiếp tục phiên mô phỏng." : "Simulation resumed."));
    needsRender = false;
    renderCurrentFrame();
  });

  els.btnStep?.addEventListener("click", () => {
    dispatchBridgeTick(1);
  });

  els.btnReset?.addEventListener("click", () => {
    lessonAttempt = null;
    activeLessonStatus = null;
    const scen = getFar2127ScenarioById(els.scenarioSelect?.value) || FAR2127_COASTAL_FAIRWAY_SCENARIO;
    createFreshSession({ scenario: scen, keepFastWarmup: Boolean(els.chkFastWarmup?.checked ?? true) });
    setSettingsStatusKey("", "", { announce: false });
    setReplayStatusKey("", "", null, { announce: false });
    renderActiveLessonResult({ announce: false });
    announceLive(uiLang === "vi" ? "Đã đặt lại phiên FAR-2127." : "FAR-2127 session reset.");
  });

  els.btnSkipWarmup?.addEventListener("click", () => {
    dispatchFar({ kind: "training-fixture", fixture: "skipWarmup", enabled: true });
    if (getFarState().powerState === "warmup") {
      dispatchBridgeTick(1);
    }
  });

  els.chkFastWarmup?.addEventListener("change", () => {
    dispatchFar({
      kind: "training-fixture",
      fixture: "fastWarmup",
      enabled: Boolean(els.chkFastWarmup.checked),
    });
  });

  // Settings JSON Export & Import (ALL in Tab 0)
  els.btnExportSettings?.addEventListener("click", () => {
    try {
      const encoded = encodeFar2127Settings({ ...getFarState(), language: uiLang });
      if (els.settingsJsonIo) {
        els.settingsJsonIo.value = encoded;
      }
      setSettingsStatusKey("export_ok", "ok");
    } catch {
      setSettingsStatusKey("export_err", "err");
    }
  });

  function importSettingsFromRawText(rawText) {
    const trimmed = String(rawText || "").trim();
    if (!trimmed || utf8ByteLength(trimmed) > SETTINGS_TRANSFER_MAX_BYTES) {
      setSettingsStatusKey("invalid", "err");
      return { ok: false, reason: "invalid" };
    }

    let payloadToDecode = trimmed;
    try {
      const maybeEnvelope = JSON.parse(trimmed);
      if (
        maybeEnvelope &&
        typeof maybeEnvelope === "object" &&
        !Array.isArray(maybeEnvelope) &&
        Object.hasOwn(maybeEnvelope, "schema") &&
        maybeEnvelope.schema === SETTINGS_TRANSFER_SCHEMA
      ) {
        const ownKeys = Object.getOwnPropertyNames(maybeEnvelope);
        const hasForbiddenKey = ownKeys.some(
          k => k === "__proto__" || k === "constructor" || k === "prototype",
        );
        const validTransferEnvelope =
          !hasForbiddenKey &&
          ownKeys.length === 2 &&
          Object.hasOwn(maybeEnvelope, "schema") &&
          Object.hasOwn(maybeEnvelope, "encodedSettings") &&
          typeof maybeEnvelope.encodedSettings === "string";
        if (!validTransferEnvelope) {
          setSettingsStatusKey("invalid", "err");
          return { ok: false, reason: "invalid" };
        }
        payloadToDecode = maybeEnvelope.encodedSettings;
      }
    } catch {
      // Malformed JSON — decodeFar2127Settings will cleanly return null
    }

    const decoded = decodeFar2127Settings(payloadToDecode);
    if (!decoded) {
      setSettingsStatusKey("invalid", "err");
      return { ok: false, reason: "invalid" };
    }

    if (getFarState().powerState !== "off") {
      setSettingsStatusKey("power_on", "err");
      return { ok: false, reason: "power_on" };
    }

    const ok = dispatchFar({ kind: "restore-settings", settings: decoded });
    if (!ok) {
      setSettingsStatusKey("dispatch_failed", "err");
      return { ok: false, reason: "dispatch_failed" };
    }

    if (syncUiLanguageFromRestored(decoded)) {
      syncUi();
      needsRender = false;
      renderCurrentFrame();
    }

    setSettingsStatusKey("restore_ok", "ok");
    return { ok: true, reason: "ok" };
  }

  els.btnImportSettings?.addEventListener("click", () => {
    importSettingsFromRawText(els.settingsJsonIo?.value || "");
  });

  els.inputImportSettings?.addEventListener("change", () => {
    const file = els.inputImportSettings.files?.[0];
    if (!file) return;
    els.inputImportSettings.value = "";
    if (file.size > SETTINGS_TRANSFER_MAX_BYTES) {
      setSettingsStatusKey("file_too_large", "err");
      return;
    }
    file.text().then(text => {
      if (els.settingsJsonIo) els.settingsJsonIo.value = text;
      importSettingsFromRawText(text);
    }).catch(() => {
      setSettingsStatusKey("file_read_err", "err");
    });
  });

  // Verify Replay & Replay Export / Import (Tab 0)
  els.btnVerifyReplay?.addEventListener("click", () => {
    try {
      const envelope = createBridgeReplay(bridge);
      const replayed = replayBridgeSession(activeAdapters, activeScenario, envelope);
      const expectedHash = bridgeSessionHash(bridge);
      const actualHash = bridgeSessionHash(replayed);
      if (actualHash === expectedHash) {
        setReplayStatusKey("verify_pass", "ok");
      } else {
        setReplayStatusKey("verify_mismatch", "err");
      }
    } catch {
      setReplayStatusKey("verify_err", "err");
    }
  });

  els.btnExportReplay?.addEventListener("click", () => {
    try {
      const envelope = createBridgeReplay(bridge);
      const serialized = JSON.stringify(envelope, null, 2);
      triggerJsonDownload("FAR2127-replay-training-only.json", serialized);
      setReplayStatusKey("export_ok", "ok");
    } catch {
      setReplayStatusKey("export_err", "err");
    }
  });

  els.btnImportReplay?.addEventListener("click", () => {
    const file = els.inputImportReplay?.files?.[0];
    if (!file) {
      setReplayStatusKey("no_file", "err");
      return;
    }
    if (file.size > REPLAY_IMPORT_MAX_BYTES) {
      setReplayStatusKey("file_too_large", "err");
      return;
    }
    file.text().then(text => {
      try {
        const envelope = JSON.parse(text);
        if (
          !envelope ||
          typeof envelope !== "object" ||
          !Array.isArray(envelope.deviceOrder) ||
          !envelope.deviceOrder.includes(FAR2127_ID) ||
          !Array.isArray(envelope.history)
        ) {
          throw new Error("invalid replay envelope or missing FAR-2127 device");
        }
        if (envelope.history.length > REPLAY_IMPORT_MAX_HISTORY_EVENTS) {
          setReplayStatusKey("max_history_events", "err");
          return;
        }
        let totalTickSteps = 0;
        for (let i = 0; i < envelope.history.length; i += 1) {
          const entryInput = envelope.history[i]?.input;
          if (entryInput && typeof entryInput === "object" && entryInput.kind === "tick") {
            const steps = entryInput.steps === undefined ? 1 : entryInput.steps;
            if (typeof steps !== "number" || !Number.isInteger(steps) || steps < 1) {
              throw new Error("invalid tick steps in replay history");
            }
            totalTickSteps += steps;
            if (totalTickSteps > REPLAY_IMPORT_MAX_TOTAL_STEPS) {
              setReplayStatusKey("max_total_steps", "err");
              return;
            }
          }
        }
        const adapters = [];
        for (let i = 0; i < envelope.deviceOrder.length; i++) {
          const id = envelope.deviceOrder[i];
          if (!Object.hasOwn(ADAPTER_REGISTRY, id)) {
            throw new Error(`unknown device adapter: ${String(id)}`);
          }
          adapters.push(ADAPTER_REGISTRY[id]);
        }
        const scen = getFar2127ScenarioById(envelope.scenarioId) || activeScenario;
        const replayed = replayBridgeSession(adapters, scen, envelope);
        const hash = bridgeSessionHash(replayed);
        const digestHex = hash.slice(-8);
        setReplayStatusKey("file_pass", "ok", { digestHex });
      } catch {
        setReplayStatusKey("file_invalid", "err");
      }
    }).catch(() => {
      setReplayStatusKey("file_read_err", "err");
    });
  });

  // 3-Device Bridge Sync
  els.chkBridgeSync?.addEventListener("change", () => {
    bridgeSyncEnabled = Boolean(els.chkBridgeSync.checked);
    lessonAttempt = null;
    const nextAdapters = bridgeSyncEnabled
      ? [FCV588_ADAPTER, MDC2060_ADAPTER, FAR2127_ADAPTER]
      : [FAR2127_ADAPTER];
    const nextScenario = bridgeSyncEnabled
      ? FAR2127_BRIDGE_SYNC_SCENARIO
      : (getFar2127ScenarioById(els.scenarioSelect?.value) || FAR2127_COASTAL_FAIRWAY_SCENARIO);
    createFreshSession({ scenario: nextScenario, adapters: nextAdapters });
    announceLive(bridgeSyncEnabled
      ? (uiLang === "vi" ? "Đã bật đồng bộ buồng lái 3 máy." : "3-Device Bridge Sync enabled.")
      : (uiLang === "vi" ? "Đã chuyển về chế độ đơn máy FAR-2127." : "Switched to single-device FAR-2127."));
  });

  els.btnFcvPower?.addEventListener("click", () => dispatchSecondaryDevicePower(FCV588_ADAPTER.id));
  els.btnMdcPower?.addEventListener("click", () => dispatchSecondaryDevicePower(MDC2060_ADAPTER.id));

  // Own-Ship Apply (creates deterministic custom scenario)
  els.btnApplyOwnship?.addEventListener("click", () => {
    const hdg = Number(els.inputOwnHdg?.value);
    const sog = Number(els.inputOwnSog?.value);
    if (!Number.isFinite(hdg) || !Number.isFinite(sog)) return;
    try {
      const custom = createCustomFar2127Scenario(activeScenario, {
        ownship: {
          hdgDeg: ((hdg % 360) + 360) % 360,
          sogKn: Math.max(0, Math.min(40, sog)),
        },
      });
      lessonAttempt = null;
      createFreshSession({ scenario: custom });
      announceLive(uiLang === "vi" ? "Đã áp dụng thông số tàu ta mới." : "Applied custom own-ship kinematics.");
    } catch {
      // Ignore out-of-range overrides
    }
  });

  // =========================================================================
  // Tab 2: Scenarios, Environment Sliders & All 16 Training Fixtures
  // =========================================================================
  els.scenarioSelect?.addEventListener("change", () => {
    const nextScen = getFar2127ScenarioById(els.scenarioSelect.value);
    if (!nextScen) return;
    lessonAttempt = null;
    createFreshSession({ scenario: nextScen });
    announceLive(tFar2127(uiLang, `scenario.${nextScen.id}.title`, nextScen.id));
  });

  function wireInstructorSlider(sliderEl, defaultBtnEl, controlId) {
    if (sliderEl) {
      let lastInputRaw = null;
      const emitSliderValue = source => {
        const raw = String(sliderEl.value ?? "");
        if (source === "change" && lastInputRaw !== null && lastInputRaw === raw) {
          lastInputRaw = null;
          return;
        }
        lastInputRaw = source === "input" ? raw : null;
        const val = Number(raw);
        if (!Number.isFinite(val)) return;
        dispatchFar({ kind: "analog", control: controlId, value: val });
      };
      const onInput = () => emitSliderValue("input");
      const onChange = () => emitSliderValue("change");
      const onPointerDown = () => {
        lastInputRaw = null;
        draggingInstSlider = controlId;
      };
      const onPointerEnd = () => {
        if (draggingInstSlider === controlId) draggingInstSlider = null;
      };
      const onFocus = () => {
        lastInputRaw = null;
      };
      sliderEl.addEventListener("input", onInput);
      sliderEl.addEventListener("change", onChange);
      sliderEl.addEventListener("pointerdown", onPointerDown);
      sliderEl.addEventListener("pointerup", onPointerEnd);
      sliderEl.addEventListener("pointercancel", onPointerEnd);
      sliderEl.addEventListener("blur", onPointerEnd);
      sliderEl.addEventListener("focus", onFocus);
      disposables.push({
        dispose() {
          sliderEl.removeEventListener("input", onInput);
          sliderEl.removeEventListener("change", onChange);
          sliderEl.removeEventListener("pointerdown", onPointerDown);
          sliderEl.removeEventListener("pointerup", onPointerEnd);
          sliderEl.removeEventListener("pointercancel", onPointerEnd);
          sliderEl.removeEventListener("blur", onPointerEnd);
          sliderEl.removeEventListener("focus", onFocus);
        },
      });
    }
    if (defaultBtnEl) {
      const onDef = () => dispatchFar({ kind: "analog", control: controlId, value: -1 });
      defaultBtnEl.addEventListener("click", onDef);
      disposables.push({ dispose: () => defaultBtnEl.removeEventListener("click", onDef) });
    }
  }

  wireInstructorSlider(els.sliderSeaState, els.btnSeaDefault, "inst_sea_state");
  wireInstructorSlider(els.sliderRainRate, els.btnRainDefault, "inst_rain_rate");
  wireInstructorSlider(els.sliderInterference, els.btnInterferenceDefault, "inst_interference");
  wireInstructorSlider(els.sliderInstHelm, els.btnHelmDefault, "inst_helm");
  wireInstructorSlider(els.sliderInstSpeed, els.btnSpeedDefault, "inst_speed");

  const allFixtureCheckboxes = document.querySelectorAll("input[data-fixture]");
  for (let i = 0; i < allFixtureCheckboxes.length; i++) {
    const cb = allFixtureCheckboxes[i];
    const fId = cb.getAttribute("data-fixture");
    if (!fId || !FAR2127_FIXTURES.includes(fId)) continue;
    const onChange = () => {
      dispatchFar({
        kind: "training-fixture",
        fixture: fId,
        enabled: Boolean(cb.checked),
      });
    };
    cb.addEventListener("change", onChange);
    disposables.push({ dispose: () => cb.removeEventListener("change", onChange) });
  }

  // =========================================================================
  // Tab 3: 8 Deterministic Replay-Verified Graded Lessons
  // =========================================================================
  els.lessonSelect?.addEventListener("change", () => {
    const activeGradeForSelection =
      activeLessonStatus?.kind === "graded" &&
      activeLessonStatus.result?.lessonId === els.lessonSelect.value
        ? activeLessonStatus.result
        : null;
    syncSelectedLessonView(activeGradeForSelection);
  });

  els.btnStartLesson?.addEventListener("click", () => {
    const lesson = getFar2127LessonById(els.lessonSelect?.value);
    if (!lesson) return;
    const needsMulti = lesson.id === "FAR2127-LEARN-08";
    bridgeSyncEnabled = needsMulti;
    if (els.chkBridgeSync) els.chkBridgeSync.checked = needsMulti;
    const nextAdapters = needsMulti
      ? [FCV588_ADAPTER, MDC2060_ADAPTER, FAR2127_ADAPTER]
      : [FAR2127_ADAPTER];
    const scen = getFar2127ScenarioById(lesson.recommendedScenarioId) || FAR2127_COASTAL_FAIRWAY_SCENARIO;
    createFreshSession({ scenario: scen, adapters: nextAdapters });
    lessonAttempt = {
      lessonId: lesson.id,
      startSeq: bridge.history.length,
      startSessionHash: bridgeSessionHash(bridge),
    };
    activeLessonStatus = { kind: "active", lessonId: lesson.id };
    syncSelectedLessonView();
    renderActiveLessonResult({ announce: true });
  });

  els.btnGradeLesson?.addEventListener("click", () => {
    const lessonId = els.lessonSelect?.value || lessonAttempt?.lessonId || FAR2127_TRAINING_LESSONS[0].id;
    const opts = {
      scenario: activeScenario,
      adapters: activeAdapters,
      requireMultiDevice: lessonId === "FAR2127-LEARN-08",
    };
    if (lessonAttempt && lessonAttempt.lessonId === lessonId) {
      opts.startSeq = lessonAttempt.startSeq;
      opts.startSessionHash = lessonAttempt.startSessionHash;
    } else if (sessionBootBoundary) {
      opts.startSeq = sessionBootBoundary.startSeq;
      opts.startSessionHash = sessionBootBoundary.startSessionHash;
    }
    const result = assessFar2127Lesson(lessonId, bridge, opts);
    activeLessonStatus = { kind: "graded", result };
    syncSelectedLessonView(result);
    renderActiveLessonResult({ announce: true });
  });

  // =========================================================================
  // Tab 4: Local Storage Settings Save / Load / Clear
  // =========================================================================
  els.btnSaveLocal?.addEventListener("click", () => {
    try {
      const encoded = encodeFar2127Settings({ ...getFarState(), language: uiLang });
      const ok = safeStorageSet(FAR2127_SETTINGS_STORAGE_KEY, encoded);
      setLocalStorageStatusKey(ok ? "save_ok" : "unavailable", { announce: !ok });
    } catch {
      setLocalStorageStatusKey("save_err", { announce: true });
    }
  });

  els.btnLoadLocal?.addEventListener("click", () => {
    const raw = safeStorageGet(FAR2127_SETTINGS_STORAGE_KEY);
    if (!raw) {
      setLocalStorageStatusKey("none", { announce: true });
      return;
    }
    const res = importSettingsFromRawText(raw);
    if (res.ok) {
      setLocalStorageStatusKey("load_ok", { announce: false });
    } else if (res.reason === "power_on") {
      setLocalStorageStatusKey("power_on", { announce: true });
    } else {
      setLocalStorageStatusKey("corrupt", { announce: true });
    }
  });

  els.btnClearLocal?.addEventListener("click", () => {
    safeStorageRemove(FAR2127_SETTINGS_STORAGE_KEY);
    setLocalStorageStatusKey("cleared", { announce: false });
  });

  // Cancel all active holds, repeat timers & slider drags cleanly on visibilitychange or window pointer release/blur (BUG-UI-05 / DEF-UI-02)
  const onVisibilityChange = () => {
    if (document.hidden) {
      cancelAllActiveHolds();
    }
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("pointerup", clearActiveSliderDrags);
  window.addEventListener("pointercancel", clearActiveSliderDrags);
  window.addEventListener("blur", clearActiveSliderDrags);
  disposables.push({
    dispose() {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pointerup", clearActiveSliderDrags);
      window.removeEventListener("pointercancel", clearActiveSliderDrags);
      window.removeEventListener("blur", clearActiveSliderDrags);
    },
  });

  // =========================================================================
  // Quantized 250ms Core Timer & Smooth 60 FPS RAF Sweep Loop
  // =========================================================================
  const coreTimerId = window.setInterval(() => {
    if (paused || !bridge) return;
    if (document.hidden) {
      cancelAllActiveHolds();
    }
    const st = getFarState();
    if (!document.hidden && st.heldControls?.power === true && st.powerState !== "off") {
      dispatchFar({ kind: "ui-tick", elapsedMs: 250 });
    }
    worldAccumMs += 250;
    if (worldAccumMs >= 1000) {
      worldAccumMs -= 1000;
      dispatchBridgeTick(1);
    }
  }, 250);

  let rafId = 0;
  function rafLoop(ts) {
    rafId = window.requestAnimationFrame(rafLoop);
    if (!bridge) return;
    if (!paused) {
      const dtSec = lastRafMs === null ? 0 : Math.min(0.1, Math.max(0, (ts - lastRafMs) / 1000));
      lastRafMs = ts;
      renderNowMs += dtSec * 1000;
      const st = getFarState();
      if (st.simTick !== lastObservedSimTick) {
        lastObservedSimTick = st.simTick;
        visualAzimuthDeg = st.sweepAzimuthDeg;
        needsRender = true;
      } else if (
        st.powerState === "transmit" &&
        !st.arpaAis?.watchAlarm?.displayFrozen &&
        !st.fixtures?.azimuthFault
      ) {
        const degPerSec = st.antennaRpm === 42 ? 252 : 144;
        visualAzimuthDeg = (visualAzimuthDeg + degPerSec * dtSec) % 360;
        needsRender = true;
      } else if (st.powerState !== "off") {
        const blinkPhase = Math.floor(renderNowMs / 500);
        if (blinkPhase !== lastBlinkPhase) {
          lastBlinkPhase = blinkPhase;
          needsRender = true;
        }
      }
    } else {
      lastRafMs = null;
    }

    if (needsRender) {
      needsRender = false;
      renderCurrentFrame();
    }
  }

  // Boot initial session cleanly (safe under HTTP and offline file://)
  const savedRaw = safeStorageGet(FAR2127_SETTINGS_STORAGE_KEY);
  const initialRestored = savedRaw ? decodeFar2127Settings(savedRaw) : null;
  applyLocalization();
  createFreshSession({
    scenario: FAR2127_COASTAL_FAIRWAY_SCENARIO,
    adapters: [FAR2127_ADAPTER],
    restoreSettings: initialRestored,
    keepFastWarmup: true,
  });

  rafId = window.requestAnimationFrame(rafLoop);

  window.addEventListener("pagehide", () => {
    window.clearInterval(coreTimerId);
    window.cancelAnimationFrame(rafId);
    for (let i = 0; i < disposables.length; i++) {
      try {
        disposables[i].dispose?.();
      } catch {
        // Ignore teardown errors
      }
    }
  });
}

initFar2127Console();
