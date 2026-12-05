/**
 * FURUNO FAR-2127 Marine Radar — 8 Deterministic Replay-Verified Graded Lessons
 * (FAR2127-LEARN-01 .. FAR2127-LEARN-08) aligned 1:1 with locked i18n.mjs.
 *
 * PUBLIC REFERENCE / NOT HARDWARE VALIDATED / TRAINING ONLY.
 * Strict device isolation: ZERO imports from ../fcv588/ or ../mdc2060/.
 */
import {
  createSession,
  dispatch,
  sessionHash,
} from "../../core/session.mjs";
import {
  BRIDGE_RUNTIME_VERSION,
  createBridgeSession,
  dispatchBridgeInput,
  bridgeSessionHash,
} from "../../core/device-runtime.mjs";
import {
  FAR2127_ID,
  FAR2127_RADAR_SPECS,
  FAR2127_PICTURE_PRESETS,
  FAR2127_TRAIL_TIME_PRESETS,
  getFar2127RangeEntry,
  deepFreeze,
} from "./spec.mjs";
import {
  FAR2127_COASTAL_FAIRWAY_SCENARIO,
  FAR2127_CLUTTER_HARBOR_SCENARIO,
  FAR2127_OPEN_SEA_TRIAL_SCENARIO,
  FAR2127_SAR_SART_FAULTS_SCENARIO,
  FAR2127_BRIDGE_SYNC_SCENARIO,
  getFar2127ScenarioById,
} from "./scenarios.mjs";
import { tFar2127 } from "./i18n.mjs";
import { probeFar2127 } from "./model.mjs";
import { FAR2127_ADAPTER } from "./adapter.mjs";

/* ========================================================================== *
 * 1. Canonical 8-Lesson Catalog (1:1 Parity with LOCKED M1 i18n.mjs)
 * ========================================================================== */

function buildLessonDef({
  id,
  recommendedScenarioId,
  requiresBridge,
  gradesStartup,
  criteria,
}) {
  const titleKey = `lesson.${id}.title`;
  const descKey = `lesson.${id}.desc`;
  return {
    id,
    titleKey,
    descKey,
    titleEn: tFar2127("en", titleKey),
    titleVi: tFar2127("vi", titleKey),
    instructionEn: tFar2127("en", descKey),
    instructionVi: tFar2127("vi", descKey),
    profileId: FAR2127_ID,
    recommendedScenarioId,
    requiresBridge: Boolean(requiresBridge),
    gradesStartup: Boolean(gradesStartup),
    hardwareValidated: false,
    releaseApproved: false,
    criteria,
  };
}

export const FAR2127_TRAINING_LESSONS = deepFreeze([
  buildLessonDef({
    id: "FAR2127-LEARN-01",
    recommendedScenarioId: FAR2127_COASTAL_FAIRWAY_SCENARIO.id,
    requiresBridge: false,
    gradesStartup: true,
    criteria: [
      { id: "txActive", labelEn: "Complete warm-up and enter TX", labelVi: "Hoàn tất sấy đèn và chuyển sang TX" },
      { id: "noPrematureTx", labelEn: "Do not command TX during OFF/WARMUP", labelVi: "Không bấm phát TX khi đang TẮT/SẤY ĐÈN" },
      { id: "rangeAdjusted", labelEn: "Set range scale to 3 NM", labelVi: "Đặt thang tầm 3 NM" },
      { id: "pulseVerified", labelEn: "Verify/cycle pulse length for 3 NM", labelVi: "Kiểm tra/chuyển độ rộng xung cho 3 NM" },
      { id: "modeVerified", labelEn: "Switch presentation mode to NU or CU", labelVi: "Chuyển chế độ hiển thị sang NU hoặc CU" },
      { id: "menuClosed", labelEn: "Close main menu for normal watch", labelVi: "Đóng menu chính để trực ca" },
    ],
  }),
  buildLessonDef({
    id: "FAR2127-LEARN-02",
    recommendedScenarioId: FAR2127_CLUTTER_HARBOR_SCENARIO.id,
    requiresBridge: false,
    gradesStartup: false,
    criteria: [
      { id: "txActive", labelEn: "Radar transmitting (TX)", labelVi: "Radar đang phát (TX)" },
      { id: "gainBalanced", labelEn: "Balance GAIN (35–85) for weak targets", labelVi: "Cân chỉnh GAIN (35–85) giữ mục tiêu yếu" },
      { id: "seaClutterBalanced", labelEn: "Set A/C SEA (15–80 or AUTO) without over-suppression", labelVi: "Chỉnh A/C SEA (15–80 hoặc AUTO) không triệt mất mục tiêu" },
      { id: "rainClutterSet", labelEn: "Set A/C RAIN (>=15 or AUTO) for rain squalls", labelVi: "Chỉnh A/C RAIN (>=15 hoặc AUTO) lọc nhiễu mưa" },
      { id: "dspOptimized", labelEn: "Enable IR and PICTURE/ES/EAV DSP optimization", labelVi: "Bật IR và tối ưu PICTURE/ES/EAV" },
    ],
  }),
  buildLessonDef({
    id: "FAR2127-LEARN-03",
    recommendedScenarioId: FAR2127_COASTAL_FAIRWAY_SCENARIO.id,
    requiresBridge: false,
    gradesStartup: false,
    criteria: [
      { id: "txActive", labelEn: "Radar transmitting (TX)", labelVi: "Radar đang phát (TX)" },
      { id: "eblVrmActive", labelEn: "Activate EBL1 and VRM1", labelVi: "Bật EBL1 và VRM1" },
      { id: "eblOffsetActive", labelEn: "Engage EBL Offset for target-to-target measurement", labelVi: "Bật EBL Offset đo giữa hai mục tiêu" },
      { id: "piActive", labelEn: "Enable Parallel Index line set (PI1–PI4)", labelVi: "Bật đường chỉ số song song (PI1–PI4)" },
      { id: "offCenterOrZoom", labelEn: "Engage Off-Center or 2x Zoom", labelVi: "Bật Lệch tâm hoặc Phóng 2x" },
    ],
  }),
  buildLessonDef({
    id: "FAR2127-LEARN-04",
    recommendedScenarioId: FAR2127_OPEN_SEA_TRIAL_SCENARIO.id,
    requiresBridge: true,
    gradesStartup: false,
    criteria: [
      { id: "txActive", labelEn: "Radar transmitting (TX)", labelVi: "Radar đang phát (TX)" },
      { id: "manualAndAutoArpa", labelEn: "Track >=2 stabilized TT (>=1 manual + >=1 AZ auto)", labelVi: "Bám >=2 mục tiêu TT ổn định (>=1 thủ công + >=1 tự động AZ)" },
      { id: "azEnabled", labelEn: "Enable AZ1 or AZ2 auto-acquisition zone", labelVi: "Bật vùng bắt tự động AZ1 hoặc AZ2" },
      { id: "refTargetLocked", labelEn: "Designate stationary Reference Target (R)", labelVi: "Gán mục tiêu chuẩn cố định (R)" },
      { id: "gndStabRef", labelEn: "Select SPD: REF (GND STAB)", labelVi: "Chọn nguồn tốc độ REF (GND STAB)" },
      { id: "targetDataPopulated", labelEn: "Display tracked target in Target Data slot", labelVi: "Hiển thị mục tiêu trong ô Dữ liệu mục tiêu" },
    ],
  }),
  buildLessonDef({
    id: "FAR2127-LEARN-05",
    recommendedScenarioId: FAR2127_OPEN_SEA_TRIAL_SCENARIO.id,
    requiresBridge: true,
    gradesStartup: false,
    criteria: [
      { id: "txActive", labelEn: "Radar transmitting (TX)", labelVi: "Radar đang phát (TX)" },
      { id: "trackingTarget", labelEn: "Track at least one stabilized ARPA target", labelVi: "Bám ít nhất một mục tiêu ARPA ổn định" },
      { id: "trialDynamicActive", labelEn: "Engage DYNAMIC Trial Maneuver", labelVi: "Bật Thử điều động DYNAMIC" },
      { id: "trialSafeSolution", labelEn: "Find collision-free trial maneuver (0 dangerous targets)", labelVi: "Tìm phương án tránh va an toàn (0 mục tiêu nguy hiểm)" },
      { id: "ownshipUnmutated", labelEn: "Verify Trial Maneuver does not mutate ownship course", labelVi: "Xác nhận Thử điều động không làm thay đổi hướng tàu mình" },
    ],
  }),
  buildLessonDef({
    id: "FAR2127-LEARN-06",
    recommendedScenarioId: FAR2127_COASTAL_FAIRWAY_SCENARIO.id,
    requiresBridge: true,
    gradesStartup: false,
    criteria: [
      { id: "txActive", labelEn: "Radar transmitting (TX)", labelVi: "Radar đang phát (TX)" },
      { id: "aisActivated", labelEn: "Display AIS and activate >=1 AIS target", labelVi: "Hiển thị AIS và kích hoạt >=1 mục tiêu AIS" },
      { id: "fusionActive", labelEn: "Enable TT/AIS [FUSION] with >=1 associated pair", labelVi: "Bật [FUSION] TT/AIS với >=1 cặp ghép đôi" },
      { id: "targetListSortedCpa", labelEn: "Open Target List sorted by CPA", labelVi: "Mở Danh sách mục tiêu sắp xếp theo CPA" },
      { id: "guard1Triggered", labelEn: "Arm Guard Zone 1 (IN) and detect intrusion", labelVi: "Bật Vùng bảo vệ 1 (IN) và phát hiện xâm nhập" },
      { id: "alarmAcknowledged", labelEn: "Acknowledge active alarm buzzer via ALARM ACK", labelVi: "Tắt còi báo động bằng ALARM ACK" },
    ],
  }),
  buildLessonDef({
    id: "FAR2127-LEARN-07",
    recommendedScenarioId: FAR2127_SAR_SART_FAULTS_SCENARIO.id,
    requiresBridge: true,
    gradesStartup: false,
    criteria: [
      { id: "txActive", labelEn: "Radar transmitting (TX)", labelVi: "Radar đang phát (TX)" },
      { id: "sartVerified", labelEn: "Activate SART mode and detect 9 GHz SART beacon", labelVi: "Bật chế độ SART và phát hiện phao SART 9 GHz" },
      { id: "pm31Verified", labelEn: "Activate PM-31 Performance Monitor with visible RF arc", labelVi: "Bật PM-31 kiểm tra hiệu năng với cung RF" },
      { id: "alarmsHandled", labelEn: "Acknowledge any active sensor/PM/CPA alarm buzzer", labelVi: "Xác nhận tắt còi các báo động cảm biến/PM/CPA" },
    ],
  }),
  buildLessonDef({
    id: "FAR2127-LEARN-08",
    recommendedScenarioId: FAR2127_BRIDGE_SYNC_SCENARIO.id,
    requiresBridge: true,
    gradesStartup: false,
    criteria: [
      { id: "txActive", labelEn: "Radar transmitting (TX)", labelVi: "Radar đang phát (TX)" },
      { id: "watchActiveUnfrozen", labelEn: "Enable Watch Alarm and keep display unfrozen", labelVi: "Bật Báo động trực ca và giữ màn hình không đóng băng" },
      { id: "anchorWatchActive", labelEn: "Enable Anchor Watch monitoring", labelVi: "Bật Cảnh báo rê neo" },
      { id: "trueTrailsActive", labelEn: "Enable TRUE target trails with active decay time", labelVi: "Bật Vệt mục tiêu THẬT với thời gian lưu" },
      { id: "rcu015Active", labelEn: "Switch control deck to compact RCU-015", labelVi: "Chuyển sang bàn điều khiển gọn RCU-015" },
      { id: "bridgeAdvanced", labelEn: "Advance synchronized bridge clock (>0 ticks)", labelVi: "Chạy đồng bộ đồng hồ cầu lái (>0 nhịp)" },
    ],
  }),
]);

export const FAR2127_LESSONS = FAR2127_TRAINING_LESSONS;

const LESSON_MAP = Object.freeze(
  Object.fromEntries(FAR2127_TRAINING_LESSONS.map(l => [l.id, l]))
);

export function getFar2127LessonById(lessonId) {
  try {
    if (typeof lessonId !== "string" || lessonId.length === 0) return null;
    return Object.hasOwn(LESSON_MAP, lessonId) ? LESSON_MAP[lessonId] : null;
  } catch {
    return null;
  }
}

export const getFar2127Lesson = getFar2127LessonById;

/* ========================================================================== *
 * 2. Safe Mode Detection, Scenario Resolution & Replay Tracking
 * ========================================================================== */

const VALID_POWER_STATES = Object.freeze(["off", "warmup", "standby", "transmit"]);
const MIN_RANGE_NM = 0.125;
const MAX_RANGE_NM = 120;
const MAX_ACTIVE_ALARMS = 21;
const MAX_SART_DOTS = 12;

const VALID_3NM_PULSES = Object.freeze(getFar2127RangeEntry(3, "IMO").allowedPulses.slice());
const VALID_ACTIVE_IR = Object.freeze(["1", "2", "3"]);
const VALID_ACTIVE_ES_EAV = Object.freeze(["1", "2", "3"]);
const VALID_NON_DEFAULT_PICTURES = Object.freeze(
  FAR2127_PICTURE_PRESETS.map(p => p.id).filter(id => id !== "PICTURE 1")
);
const VALID_ACTIVE_PI_SETS = Object.freeze(["PI1", "PI2", "PI3", "PI4"]);
const VALID_ACTIVE_AIS_MODES = Object.freeze(["ALL", "FILT", "ACT_ONLY"]);
const VALID_ACTIVE_TRAIL_TIMES = Object.freeze(
  FAR2127_TRAIL_TIME_PRESETS.map(p => p.id).filter(id => id !== "OFF")
);

function ownProp(obj, key) {
  return obj != null && Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function isFiniteNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}

function isNumInRange(v, min, max) {
  return typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
}

function isIntInRange(v, min, max) {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
}

function angularDiffDeg(a, b) {
  return Math.abs((((a - b) % 360) + 540) % 360 - 180);
}

function cleanZero(v) {
  return Object.is(v, -0) ? 0 : v;
}

function isPlainObjectSafe(value) {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function stripEnvelopeFields(event) {
  const copy = { ...event };
  delete copy.schemaVersion;
  delete copy.seq;
  delete copy.tick;
  return copy;
}

function makeAssessmentResult({
  passed,
  reasons,
  criteria = [],
  lessonId,
  startSeq = 0,
  replayVerified = false,
  probeOnly = false,
}) {
  return {
    passed: Boolean(passed),
    reasons: Array.isArray(reasons) ? reasons : [],
    criteria: Array.isArray(criteria) ? criteria : [],
    lessonId: typeof lessonId === "string" ? lessonId : "",
    startSeq: cleanZero(Number.isSafeInteger(startSeq) ? startSeq : 0),
    sourceClass: "INSTRUCTOR_PLATFORM",
    hardwareApproved: false,
    firmwareInstalled: null,
    antiCheatAuthenticated: false,
    replayVerified: Boolean(replayVerified),
    probeOnly: Boolean(probeOnly),
    publicReleaseEligible: false,
    score: passed ? 1 : 0,
    note: "TRAINING FEEDBACK ONLY - NOT AN OEM CERTIFICATE",
  };
}

function detectInputMode(target) {
  try {
    if (!target || typeof target !== "object" || Array.isArray(target)) return null;
    const bridgeVersion = ownProp(target, "bridgeVersion");
    const history = ownProp(target, "history");
    const deviceOrder = ownProp(target, "deviceOrder");
    const devices = ownProp(target, "devices");
    if (
      bridgeVersion === BRIDGE_RUNTIME_VERSION &&
      Array.isArray(history) &&
      Array.isArray(deviceOrder) &&
      devices &&
      typeof devices === "object" &&
      Object.hasOwn(devices, FAR2127_ID)
    ) {
      return "bridge";
    }
    const events = ownProp(target, "events");
    const deviceState = ownProp(target, "deviceState");
    const deviceId = ownProp(target, "deviceId");
    if (
      bridgeVersion === undefined &&
      Array.isArray(events) &&
      deviceState &&
      typeof deviceState === "object" &&
      deviceId === FAR2127_ID
    ) {
      return "standalone";
    }
    const powerState = ownProp(target, "powerState");
    const rangeNm = ownProp(target, "rangeNm");
    const simTick = ownProp(target, "simTick");
    if (
      isPlainObjectSafe(target) &&
      bridgeVersion === undefined &&
      events === undefined &&
      history === undefined &&
      deviceState === undefined &&
      typeof powerState === "string" &&
      VALID_POWER_STATES.includes(powerState) &&
      isNumInRange(rangeNm, MIN_RANGE_NM, MAX_RANGE_NM) &&
      isIntInRange(simTick, 0, Number.MAX_SAFE_INTEGER)
    ) {
      return "probe";
    }
    return null;
  } catch {
    return null;
  }
}

function resolveScenarioForAssessment(sessionScenarioId, lesson, optionScenario) {
  if (optionScenario && typeof optionScenario === "object") {
    return optionScenario;
  }
  if (typeof sessionScenarioId === "string" && sessionScenarioId.length > 0) {
    const exact = getFar2127ScenarioById(sessionScenarioId);
    if (exact) return exact;
  }
  return getFar2127ScenarioById(lesson.recommendedScenarioId) || FAR2127_COASTAL_FAIRWAY_SCENARIO;
}

function resolveBridgeAdaptersForOrder(deviceOrder, optionAdapters) {
  try {
    if (!Array.isArray(deviceOrder) || deviceOrder.length === 0) {
      return { ok: false, reason: "INVALID_SESSION", adapters: null };
    }
    if (!deviceOrder.includes(FAR2127_ID)) {
      return { ok: false, reason: "INVALID_SESSION", adapters: null };
    }

    // Strict device isolation: 1-device FAR-2127 bridge defaults to [FAR2127_ADAPTER];
    // 2-device / 3-device bridge MUST supply options.adapters (ZERO imports of fcv588/mdc2060 here!).
    if (optionAdapters === undefined) {
      if (deviceOrder.length === 1 && deviceOrder[0] === FAR2127_ID) {
        return { ok: true, reason: null, adapters: [FAR2127_ADAPTER] };
      }
      return { ok: false, reason: "MISSING_BRIDGE_ADAPTERS", adapters: null };
    }

    if (!Array.isArray(optionAdapters) || optionAdapters.length === 0) {
      return { ok: false, reason: "MISSING_BRIDGE_ADAPTERS", adapters: null };
    }

    const byId = Object.create(null);
    for (let i = 0; i < optionAdapters.length; i++) {
      const ad = optionAdapters[i];
      const adId = ad && typeof ad === "object" ? ownProp(ad, "id") : undefined;
      if (typeof adId !== "string" || adId.length === 0) {
        return { ok: false, reason: "MISSING_BRIDGE_ADAPTERS", adapters: null };
      }
      byId[adId] = ad;
    }

    const ordered = [];
    for (let i = 0; i < deviceOrder.length; i++) {
      const id = deviceOrder[i];
      if (typeof id !== "string" || !Object.hasOwn(byId, id)) {
        return { ok: false, reason: "MISSING_BRIDGE_ADAPTERS", adapters: null };
      }
      ordered.push(byId[id]);
    }
    return { ok: true, reason: null, adapters: ordered };
  } catch {
    return { ok: false, reason: "MISSING_BRIDGE_ADAPTERS", adapters: null };
  }
}

function createAttemptTracker() {
  return {
    sawRestoreCheat: false,
    sawPrematureTxAttempt: false,
    sawBootToTx: false,
    sawRangeChange: false,
    sawPulseChange: false,
    sawModeChange: false,
    sawDspChange: false,
    sawEblOffsetChange: false,
    sawPiChange: false,
    sawOffCenterOrZoomChange: false,
    sawArpaOrAzOrRefChange: false,
    sawTrialStatic: false,
    sawTrialDynamic: false,
    sawTrialManeuverAlteration: false,
    sawFusionOrGuardOrAckChange: false,
    sawAlarmAck: false,
    sawSartActivated: false,
    sawSartBeaconDetected: false,
    sawSartRestored: false,
    sawPm31Activated: false,
    sawL08Action: false,
    sawInstructorOwnshipOverride: false,
    gradedActionCount: 0,
  };
}

function updateTrackerFromStep(tracker, prevProbe, nextProbe, rawInput) {
  if (!rawInput || typeof rawInput !== "object") return;
  const evKind = ownProp(rawInput, "kind");
  const evControl = ownProp(rawInput, "control");
  if (evKind === "restore-settings") {
    tracker.sawRestoreCheat = true;
    return;
  }

  const isInstructorControl =
    typeof evControl === "string" && evControl.startsWith("inst_");
  if (evKind === "analog" && (evControl === "inst_helm" || evControl === "inst_speed")) {
    tracker.sawInstructorOwnshipOverride = true;
  }
  const isUserAction =
    evKind !== "tick" &&
    evKind !== "ui-tick" &&
    evKind !== "training-fixture" &&
    !isInstructorControl;

  if (isUserAction) {
    tracker.gradedActionCount += 1;
  }

  if (prevProbe.powerState === "off" || prevProbe.powerState === "warmup") {
    if (evKind === "press" && evControl === "stby_tx") {
      tracker.sawPrematureTxAttempt = true;
    } else if (
      prevProbe.cursorRegion === "box" &&
      prevProbe.cursorHoverBoxId === "tx_stby" &&
      ((evKind === "press" && (evControl === "tb_left" || evControl === "tb_right" || evControl === "tb_wheel_push")) ||
        (evKind === "push" && evControl === "tb_wheel"))
    ) {
      tracker.sawPrematureTxAttempt = true;
    }
  }

  if (isUserAction && prevProbe.powerState !== "transmit" && nextProbe.powerState === "transmit") {
    tracker.sawBootToTx = true;
  }
  if (isUserAction && prevProbe.rangeNm !== nextProbe.rangeNm) tracker.sawRangeChange = true;
  if (
    isUserAction &&
    prevProbe.selfTestMode === "none" &&
    prevProbe.rangeNm === nextProbe.rangeNm &&
    prevProbe.sartMode === nextProbe.sartMode &&
    prevProbe.pulseLength !== nextProbe.pulseLength
  ) {
    tracker.sawPulseChange = true;
  }
  if (isUserAction && prevProbe.presentationMode !== nextProbe.presentationMode) tracker.sawModeChange = true;

  if (
    isUserAction &&
    prevProbe.sartMode === nextProbe.sartMode &&
    (
      prevProbe.gain !== nextProbe.gain ||
      prevProbe.acSea !== nextProbe.acSea ||
      prevProbe.seaAutoMode !== nextProbe.seaAutoMode ||
      prevProbe.acRain !== nextProbe.acRain ||
      prevProbe.rainAutoMode !== nextProbe.rainAutoMode ||
      prevProbe.picturePreset !== nextProbe.picturePreset ||
      prevProbe.ir !== nextProbe.ir ||
      prevProbe.es !== nextProbe.es ||
      prevProbe.eav !== nextProbe.eav
    )
  ) {
    tracker.sawDspChange = true;
  }

  if (isUserAction && !prevProbe.eblOffsetActive && nextProbe.eblOffsetActive) tracker.sawEblOffsetChange = true;
  if (isUserAction && (prevProbe.piActiveSet !== nextProbe.piActiveSet || prevProbe.piLineCount !== nextProbe.piLineCount)) {
    tracker.sawPiChange = true;
  }
  if (isUserAction && ((!prevProbe.offCenterActive && nextProbe.offCenterActive) || (!prevProbe.zoomActive && nextProbe.zoomActive))) {
    tracker.sawOffCenterOrZoomChange = true;
  }

  if (
    isUserAction &&
    (
      nextProbe.arpaManualCount > prevProbe.arpaManualCount ||
      (!prevProbe.az1Active && nextProbe.az1Active) ||
      (!prevProbe.az2Active && nextProbe.az2Active) ||
      nextProbe.refTargetCount > prevProbe.refTargetCount ||
      prevProbe.speedSource !== nextProbe.speedSource
    )
  ) {
    tracker.sawArpaOrAzOrRefChange = true;
  }

  // L05 anti-cheat: require genuine operator state transitions & trial course/speed edits in-attempt!
  if (isUserAction && prevProbe.trialMode !== "STATIC" && nextProbe.trialMode === "STATIC") {
    tracker.sawTrialStatic = true;
  }
  if (
    isUserAction &&
    (
      (prevProbe.trialMode !== "DYNAMIC" && nextProbe.trialMode === "DYNAMIC") ||
      (prevProbe.trialMode === "DYNAMIC" && nextProbe.trialMode === "DYNAMIC" && (
        prevProbe.trialCourseDeg !== nextProbe.trialCourseDeg ||
        prevProbe.trialSpeedKn !== nextProbe.trialSpeedKn ||
        prevProbe.trialDelayMin !== nextProbe.trialDelayMin
      ))
    )
  ) {
    tracker.sawTrialDynamic = true;
  }
  if (
    isUserAction &&
    prevProbe.trialMode !== "OFF" &&
    nextProbe.trialMode !== "OFF" &&
    (prevProbe.trialCourseDeg !== nextProbe.trialCourseDeg || prevProbe.trialSpeedKn !== nextProbe.trialSpeedKn)
  ) {
    tracker.sawTrialManeuverAlteration = true;
  }

  // L06 anti-cheat: require genuine operator AIS/Fusion/Guard/TargetList interaction (never passive tick or no-op alarm_ack)
  if (
    isUserAction &&
    (
      (!prevProbe.fusionEnabled && nextProbe.fusionEnabled) ||
      (prevProbe.guard1Mode !== "IN" && nextProbe.guard1Mode === "IN") ||
      (!prevProbe.targetListOpen && nextProbe.targetListOpen) ||
      (prevProbe.targetListSort !== nextProbe.targetListSort) ||
      (prevProbe.powerState === nextProbe.powerState && nextProbe.aisActivatedCount > prevProbe.aisActivatedCount)
    )
  ) {
    tracker.sawFusionOrGuardOrAckChange = true;
  }

  // L06 anti-cheat: alarm_ack counts ONLY on authentic ALARM ACK / alarm-box ack input
  // AND ONLY when an active buzzer / unacked alarm was actually acknowledged!
  const isAlarmAckInput =
    (evKind === "press" && evControl === "alarm_ack") ||
    (prevProbe.menuOpen === false &&
      prevProbe.selfTestMode === "none" &&
      prevProbe.cursorRegion === "box" &&
      prevProbe.cursorHoverBoxId === "alarm" &&
      ((evKind === "press" && (evControl === "tb_left" || evControl === "tb_wheel_push")) ||
        (evKind === "push" && evControl === "tb_wheel")));
  if (
    isAlarmAckInput &&
    (
      (prevProbe.buzzerActive === true && nextProbe.buzzerActive === false) ||
      (isFiniteNum(prevProbe.unackedAlarmCount) &&
        isFiniteNum(nextProbe.unackedAlarmCount) &&
        nextProbe.unackedAlarmCount < prevProbe.unackedAlarmCount)
    )
  ) {
    tracker.sawAlarmAck = true;
  }

  if (isUserAction && !prevProbe.sartMode && nextProbe.sartMode) tracker.sawSartActivated = true;
  // Beacon detection is rendered on subsequent tick after operator activates SART mode
  if (
    evKind === "tick" &&
    tracker.sawSartActivated &&
    nextProbe.sartMode === true &&
    isIntInRange(nextProbe.sartDotsRendered, 1, MAX_SART_DOTS)
  ) {
    tracker.sawSartBeaconDetected = true;
  }
  if (
    isUserAction &&
    prevProbe.selfTestMode === "none" &&
    prevProbe.sartMode &&
    !nextProbe.sartMode &&
    tracker.sawSartActivated &&
    nextProbe.powerState !== "off"
  ) {
    tracker.sawSartRestored = true;
  }
  if (isUserAction && !prevProbe.pm31Active && nextProbe.pm31Active) tracker.sawPm31Activated = true;

  if (
    isUserAction &&
    (
      (!prevProbe.watchAlarmEnabled && nextProbe.watchAlarmEnabled) ||
      (!prevProbe.anchorWatchEnabled && nextProbe.anchorWatchEnabled) ||
      (prevProbe.trailMode !== "TRUE" && nextProbe.trailMode === "TRUE") ||
      (prevProbe.rcuVariant !== "RCU-015" && nextProbe.rcuVariant === "RCU-015")
    )
  ) {
    tracker.sawL08Action = true;
  }
}

/* ========================================================================== *
 * 3. Per-Lesson Deterministic Grading Evaluators
 * ========================================================================== */

function evaluateLessonCriteria(lesson, probe, ctx) {
  const { isProbeOnly, startSeq, tracker, ownshipWorldUnchanged } = ctx;
  const checkCarryover = !isProbeOnly && startSeq > 0;
  const reasons = [];
  const criterionPass = Object.create(null);

  switch (lesson.id) {
    case "FAR2127-LEARN-01": {
      criterionPass.txActive = probe.powerState === "transmit";
      if (!criterionPass.txActive) reasons.push("NOT_TRANSMITTING");

      // Honor gradesStartup: true even when startSeq > 0!
      criterionPass.noPrematureTx = isProbeOnly
        ? true
        : (!tracker.sawPrematureTxAttempt && tracker.sawBootToTx);
      if (!criterionPass.noPrematureTx) {
        reasons.push(tracker.sawPrematureTxAttempt ? "ACTION_WHILE_POWERED_OFF" : "MISSING_STARTUP_TRANSITION");
      }

      criterionPass.rangeAdjusted =
        isFiniteNum(probe.rangeNm) &&
        Math.abs(probe.rangeNm - 3) <= 1e-6 &&
        (!checkCarryover || tracker.sawRangeChange);
      if (!criterionPass.rangeAdjusted) reasons.push("RANGE_NOT_3NM");

      const pulseValid3Nm = typeof probe.pulseLength === "string" && VALID_3NM_PULSES.includes(probe.pulseLength);
      criterionPass.pulseVerified = isProbeOnly
        ? pulseValid3Nm
        : (pulseValid3Nm && tracker.sawPulseChange);
      if (!criterionPass.pulseVerified) reasons.push("PULSE_NOT_VERIFIED");

      criterionPass.modeVerified =
        (probe.effectivePresentationMode === "NU" || probe.effectivePresentationMode === "CU") &&
        (!checkCarryover || tracker.sawModeChange);
      if (!criterionPass.modeVerified) reasons.push("MODE_NOT_NU_OR_CU");

      criterionPass.menuClosed = probe.menuOpen === false;
      if (!criterionPass.menuClosed) reasons.push("MENU_STILL_OPEN");
      break;
    }

    case "FAR2127-LEARN-02": {
      criterionPass.txActive = probe.powerState === "transmit";
      if (!criterionPass.txActive) reasons.push("NOT_TRANSMITTING");

      criterionPass.gainBalanced = isNumInRange(probe.gain, 35, 85);
      if (!criterionPass.gainBalanced) reasons.push("GAIN_OUT_OF_BALANCE");

      const seaOk =
        (probe.seaAutoMode === "AUTO" && (probe.acSea === undefined || isNumInRange(probe.acSea, 0, 100))) ||
        ((probe.seaAutoMode === undefined || probe.seaAutoMode === "MAN") && isNumInRange(probe.acSea, 15, 80));
      criterionPass.seaClutterBalanced = seaOk;
      if (!seaOk) {
        reasons.push(isFiniteNum(probe.acSea) && probe.acSea > 80 ? "SEA_CLUTTER_OVER_SUPPRESSED" : "SEA_CLUTTER_TOO_LOW");
      }

      const rainOk =
        (probe.rainAutoMode === "AUTO" && (probe.acRain === undefined || isNumInRange(probe.acRain, 0, 100))) ||
        ((probe.rainAutoMode === undefined || probe.rainAutoMode === "MAN") && isNumInRange(probe.acRain, 15, 100));
      criterionPass.rainClutterSet = rainOk;
      if (!rainOk) {
        reasons.push(isFiniteNum(probe.acRain) && probe.acRain > 100 ? "RAIN_CLUTTER_OUT_OF_RANGE" : "RAIN_CLUTTER_TOO_LOW");
      }

      const irActive = typeof probe.ir === "string" && VALID_ACTIVE_IR.includes(probe.ir);
      const picNonDefault = typeof probe.picturePreset === "string" && VALID_NON_DEFAULT_PICTURES.includes(probe.picturePreset);
      const esActive = typeof probe.es === "string" && VALID_ACTIVE_ES_EAV.includes(probe.es);
      const eavActive = typeof probe.eav === "string" && VALID_ACTIVE_ES_EAV.includes(probe.eav);
      const dspOk =
        irActive &&
        (picNonDefault || esActive || eavActive) &&
        (!checkCarryover || tracker.sawDspChange);
      criterionPass.dspOptimized = dspOk;
      if (!dspOk) {
        reasons.push(checkCarryover && !tracker.sawDspChange ? "NO_IN_ATTEMPT_DSP_CHANGE" : "DSP_NOT_OPTIMIZED");
      }
      break;
    }

    case "FAR2127-LEARN-03": {
      criterionPass.txActive = probe.powerState === "transmit";
      if (!criterionPass.txActive) reasons.push("NOT_TRANSMITTING");

      criterionPass.eblVrmActive = probe.ebl1Active === true && probe.vrm1Active === true;
      if (!criterionPass.eblVrmActive) reasons.push("EBL1_OR_VRM1_OFF");

      criterionPass.eblOffsetActive = probe.eblOffsetActive === true && (!checkCarryover || tracker.sawEblOffsetChange);
      if (!criterionPass.eblOffsetActive) reasons.push("EBL_OFFSET_INACTIVE");

      criterionPass.piActive =
        typeof probe.piActiveSet === "string" &&
        VALID_ACTIVE_PI_SETS.includes(probe.piActiveSet) &&
        (!checkCarryover || tracker.sawPiChange);
      if (!criterionPass.piActive) reasons.push("PI_LINES_INACTIVE");

      criterionPass.offCenterOrZoom =
        (probe.offCenterActive === true || probe.zoomActive === true) &&
        !(probe.offCenterActive === true && probe.zoomActive === true) &&
        (!checkCarryover || tracker.sawOffCenterOrZoomChange);
      if (!criterionPass.offCenterOrZoom) reasons.push("OFF_CENTER_AND_ZOOM_OFF");
      break;
    }

    case "FAR2127-LEARN-04": {
      criterionPass.txActive = probe.powerState === "transmit";
      if (!criterionPass.txActive) reasons.push("NOT_TRANSMITTING");

      const tracksOk =
        isIntInRange(probe.arpaCount, 2, FAR2127_RADAR_SPECS.maxArpaTargets) &&
        isIntInRange(probe.arpaTrackingCount, 2, FAR2127_RADAR_SPECS.maxArpaTargets) &&
        probe.arpaTrackingCount <= probe.arpaCount &&
        isIntInRange(probe.arpaManualCount, 1, FAR2127_RADAR_SPECS.maxArpaTargets) &&
        isIntInRange(probe.arpaAutoCount, 1, FAR2127_RADAR_SPECS.maxArpaTargets) &&
        (probe.arpaManualCount + probe.arpaAutoCount === probe.arpaCount) &&
        (!checkCarryover || tracker.sawArpaOrAzOrRefChange);
      criterionPass.manualAndAutoArpa = tracksOk;
      if (!tracksOk) reasons.push("INSUFFICIENT_MANUAL_AND_AUTO_ARPA");

      criterionPass.azEnabled = probe.az1Active === true || probe.az2Active === true;
      if (!criterionPass.azEnabled) reasons.push("AZ_ZONE_INACTIVE");

      criterionPass.refTargetLocked =
        isIntInRange(probe.refTargetCount, 1, FAR2127_RADAR_SPECS.maxRefTargets) &&
        isIntInRange(probe.arpaCount, 1, FAR2127_RADAR_SPECS.maxArpaTargets) &&
        probe.refTargetCount <= probe.arpaCount &&
        probe.refValid === true;
      if (!criterionPass.refTargetLocked) reasons.push("REF_TARGET_NOT_LOCKED");

      criterionPass.gndStabRef = probe.speedSource === "REF" && probe.stabilizationMode === "GND STAB";
      if (!criterionPass.gndStabRef) reasons.push("SPEED_SOURCE_NOT_REF_GND_STAB");

      criterionPass.targetDataPopulated = isIntInRange(probe.targetDataFilledCount, 1, FAR2127_RADAR_SPECS.maxTargetDataSlots);
      if (!criterionPass.targetDataPopulated) reasons.push("TARGET_DATA_SLOT_EMPTY");
      break;
    }

    case "FAR2127-LEARN-05": {
      criterionPass.txActive = probe.powerState === "transmit";
      if (!criterionPass.txActive) reasons.push("NOT_TRANSMITTING");

      criterionPass.trackingTarget = isIntInRange(probe.arpaTrackingCount, 1, FAR2127_RADAR_SPECS.maxArpaTargets);
      if (!criterionPass.trackingTarget) reasons.push("NO_STABILIZED_ARPA_TARGET");

      criterionPass.trialDynamicActive =
        probe.trialMode === "DYNAMIC" &&
        probe.trialActive === true &&
        (isProbeOnly ? true : (tracker.sawTrialStatic && tracker.sawTrialDynamic));
      if (!criterionPass.trialDynamicActive) reasons.push("TRIAL_DYNAMIC_NOT_ACTIVE");

      const trialParamsValid =
        isNumInRange(probe.trialCourseDeg, 0, 360) &&
        isNumInRange(probe.ownshipCogDeg, 0, 360) &&
        isNumInRange(probe.trialSpeedKn, 0, 40) &&
        isNumInRange(probe.ownshipSogKn, 0, 100);
      const maneuverAltered =
        trialParamsValid &&
        (angularDiffDeg(probe.trialCourseDeg, probe.ownshipCogDeg) >= 5 ||
          Math.abs(probe.trialSpeedKn - probe.ownshipSogKn) >= 1);
      const trialSafeBase =
        probe.trialActive === true &&
        probe.trialAllSafe === true &&
        isFiniteNum(probe.trialDangerousCount) &&
        probe.trialDangerousCount === 0;
      criterionPass.trialSafeSolution =
        trialSafeBase &&
        maneuverAltered &&
        (isProbeOnly || tracker.sawTrialManeuverAlteration);
      if (!criterionPass.trialSafeSolution) {
        reasons.push(!trialSafeBase ? "TRIAL_MANEUVER_STILL_DANGEROUS" : "TRIAL_MANEUVER_NOT_ALTERED");
      }

      criterionPass.ownshipUnmutated = ownshipWorldUnchanged !== false;
      if (!criterionPass.ownshipUnmutated) reasons.push("OWNSHIP_MUTATED_DURING_TRIAL");
      break;
    }

    case "FAR2127-LEARN-06": {
      criterionPass.txActive = probe.powerState === "transmit";
      if (!criterionPass.txActive) reasons.push("NOT_TRANSMITTING");

      criterionPass.aisActivated =
        typeof probe.aisDisplayMode === "string" &&
        VALID_ACTIVE_AIS_MODES.includes(probe.aisDisplayMode) &&
        isIntInRange(probe.aisActivatedCount, 1, FAR2127_RADAR_SPECS.maxAisTargets);
      if (!criterionPass.aisActivated) reasons.push("AIS_TARGET_NOT_ACTIVATED");

      criterionPass.fusionActive =
        probe.fusionEnabled === true &&
        isIntInRange(probe.fusionPairCount, 1, FAR2127_RADAR_SPECS.maxArpaTargets) &&
        (!checkCarryover || tracker.sawFusionOrGuardOrAckChange);
      if (!criterionPass.fusionActive) reasons.push("FUSION_NOT_ASSOCIATED");

      criterionPass.targetListSortedCpa = probe.targetListOpen === true && probe.targetListSort === "CPA";
      if (!criterionPass.targetListSortedCpa) reasons.push("TARGET_LIST_NOT_OPEN_CPA");

      criterionPass.guard1Triggered = probe.guard1Mode === "IN" && probe.guard1Triggered === true;
      if (!criterionPass.guard1Triggered) reasons.push("GUARD1_NOT_TRIGGERED");

      criterionPass.alarmAcknowledged =
        isIntInRange(probe.activeAlarmCount, 1, MAX_ACTIVE_ALARMS) &&
        probe.buzzerActive === false &&
        (probe.unackedAlarmCount === undefined || probe.unackedAlarmCount === 0) &&
        (isProbeOnly || tracker.sawAlarmAck);
      if (!criterionPass.alarmAcknowledged) reasons.push("ALARM_NOT_ACKNOWLEDGED");
      break;
    }

    case "FAR2127-LEARN-07": {
      criterionPass.txActive = probe.powerState === "transmit";
      if (!criterionPass.txActive) reasons.push("NOT_TRANSMITTING");

      const sartDotsPresent = isIntInRange(probe.sartDotsRendered, 1, MAX_SART_DOTS);
      const sartOk = isProbeOnly
        ? (probe.sartActive === true && probe.sartMode === true && sartDotsPresent)
        : (
          tracker.sawSartActivated &&
          tracker.sawSartBeaconDetected &&
          (
            (probe.sartActive === true && probe.sartMode === true && sartDotsPresent) ||
            tracker.sawSartRestored
          )
        );
      criterionPass.sartVerified = sartOk;
      if (!sartOk) reasons.push("SART_NOT_VERIFIED");

      const pmOk =
        probe.pm31Active === true &&
        isFiniteNum(probe.pm31ArcLevel) &&
        probe.pm31ArcLevel > 0 &&
        probe.pm31ArcLevel <= 1 &&
        (isProbeOnly || tracker.sawPm31Activated);
      criterionPass.pm31Verified = pmOk;
      if (!pmOk) reasons.push("PM31_NOT_VERIFIED");

      criterionPass.alarmsHandled =
        probe.buzzerActive === false &&
        (probe.unackedAlarmCount === undefined || probe.unackedAlarmCount === 0);
      if (!criterionPass.alarmsHandled) reasons.push("ALARM_BUZZER_UNACKED");
      break;
    }

    case "FAR2127-LEARN-08": {
      criterionPass.txActive = probe.powerState === "transmit";
      if (!criterionPass.txActive) reasons.push("NOT_TRANSMITTING");

      criterionPass.watchActiveUnfrozen =
        probe.watchAlarmEnabled === true && probe.watchDisplayFrozen === false;
      if (!criterionPass.watchActiveUnfrozen) {
        reasons.push(probe.watchDisplayFrozen === true ? "WATCH_DISPLAY_FROZEN" : "WATCH_ALARM_INACTIVE");
      }

      criterionPass.anchorWatchActive = probe.anchorWatchEnabled === true;
      if (!criterionPass.anchorWatchActive) reasons.push("ANCHOR_WATCH_INACTIVE");

      criterionPass.trueTrailsActive =
        probe.trailMode === "TRUE" &&
        typeof probe.trailTime === "string" &&
        VALID_ACTIVE_TRAIL_TIMES.includes(probe.trailTime);
      if (!criterionPass.trueTrailsActive) reasons.push("TRUE_TRAILS_INACTIVE");

      criterionPass.rcu015Active =
        probe.rcuVariant === "RCU-015" && (!checkCarryover || tracker.sawL08Action);
      if (!criterionPass.rcu015Active) {
        reasons.push(probe.rcuVariant !== "RCU-015" ? "RCU_NOT_015" : "NO_IN_ATTEMPT_ACTION");
      }

      criterionPass.bridgeAdvanced = isIntInRange(probe.simTick, 1, Number.MAX_SAFE_INTEGER);
      if (!criterionPass.bridgeAdvanced) reasons.push("BRIDGE_CLOCK_NOT_ADVANCED");
      break;
    }

    default:
      reasons.push("UNKNOWN_LESSON");
  }

  const criteriaResults = lesson.criteria.map(c => ({
    id: c.id,
    labelEn: c.labelEn,
    labelVi: c.labelVi,
    passed: Boolean(criterionPass[c.id]),
  }));

  return {
    passed: reasons.length === 0,
    reasons,
    criteria: criteriaResults,
  };
}

/* ========================================================================== *
 * 4. Public Polymorphic Fail-Closed Grader (`assessFar2127Lesson`)
 * ========================================================================== */

export function assessFar2127Lesson(arg1, arg2, rawOptions) {
  // Support BOTH (lessonId, sessionOrProbe, options) AND (sessionOrProbe, lessonId, options)
  let lessonId = "";
  let sessionOrProbe = null;
  try {
    if (typeof arg1 === "string") {
      lessonId = arg1;
      sessionOrProbe = arg2;
    } else if (typeof arg2 === "string") {
      sessionOrProbe = arg1;
      lessonId = arg2;
    }
  } catch {
    return makeAssessmentResult({
      passed: false,
      reasons: ["INVALID_SESSION"],
      lessonId: "",
      startSeq: 0,
      replayVerified: false,
    });
  }

  const lesson = getFar2127LessonById(lessonId);
  if (!lesson) {
    return makeAssessmentResult({
      passed: false,
      reasons: ["UNKNOWN_LESSON"],
      lessonId: typeof lessonId === "string" ? lessonId : "",
      startSeq: 0,
      replayVerified: false,
    });
  }

  // Safely parse options (hostile/revoked Proxies fail closed without throwing)
  let startSeq = 0;
  let startSessionHash;
  let optionScenario;
  let optionAdapters;
  let requireMultiDevice = false;

  if (rawOptions !== undefined) {
    let optsOk = false;
    try {
      if (rawOptions && typeof rawOptions === "object" && !Array.isArray(rawOptions)) {
        const proto = Object.getPrototypeOf(rawOptions);
        if (proto === Object.prototype || proto === null) {
          const rawStartSeq = ownProp(rawOptions, "startSeq");
          if (rawStartSeq !== undefined) startSeq = rawStartSeq;
          startSessionHash = ownProp(rawOptions, "startSessionHash");
          optionScenario = ownProp(rawOptions, "scenario");
          optionAdapters = ownProp(rawOptions, "adapters");
          requireMultiDevice = ownProp(rawOptions, "requireMultiDevice") === true;
          optsOk = true;
        }
      }
    } catch {
      optsOk = false;
    }
    if (!optsOk) {
      return makeAssessmentResult({
        passed: false,
        reasons: ["INVALID_LESSON_BOUNDARY"],
        lessonId: lesson.id,
        startSeq: 0,
        replayVerified: false,
      });
    }
  }

  if (!Number.isSafeInteger(startSeq) || startSeq < 0) {
    return makeAssessmentResult({
      passed: false,
      reasons: ["INVALID_LESSON_BOUNDARY"],
      lessonId: lesson.id,
      startSeq: 0,
      replayVerified: false,
    });
  }
  startSeq = cleanZero(startSeq);

  const mode = detectInputMode(sessionOrProbe);
  if (!mode) {
    return makeAssessmentResult({
      passed: false,
      reasons: ["INVALID_SESSION"],
      lessonId: lesson.id,
      startSeq: 0,
      replayVerified: false,
    });
  }

  // Mode 1: Plain probeFar2127 object (probe-only evaluation, null-proto copy blocks prototype pollution!)
  if (mode === "probe") {
    if (startSeq > 0) {
      return makeAssessmentResult({
        passed: false,
        reasons: ["INVALID_LESSON_BOUNDARY"],
        lessonId: lesson.id,
        startSeq: 0,
        replayVerified: false,
        probeOnly: true,
      });
    }
    try {
      const probeCopy = Object.assign(Object.create(null), sessionOrProbe);
      const evalRes = evaluateLessonCriteria(lesson, probeCopy, {
        isProbeOnly: true,
        startSeq: 0,
        tracker: createAttemptTracker(),
        ownshipWorldUnchanged: true,
      });
      return makeAssessmentResult({
        passed: evalRes.passed,
        reasons: evalRes.reasons,
        criteria: evalRes.criteria,
        lessonId: lesson.id,
        startSeq: 0,
        replayVerified: false,
        probeOnly: true,
      });
    } catch {
      return makeAssessmentResult({
        passed: false,
        reasons: ["INVALID_SESSION"],
        lessonId: lesson.id,
        startSeq: 0,
        replayVerified: false,
        probeOnly: true,
      });
    }
  }

  // Validate startSeq & startSessionHash boundary
  let logLength = 0;
  let sessionScenarioId = null;
  try {
    const rawLog = mode === "bridge" ? ownProp(sessionOrProbe, "history") : ownProp(sessionOrProbe, "events");
    logLength = rawLog.length;
    sessionScenarioId = ownProp(sessionOrProbe, "scenarioId") ?? null;
  } catch {
    return makeAssessmentResult({
      passed: false,
      reasons: ["INVALID_SESSION"],
      lessonId: lesson.id,
      startSeq: 0,
      replayVerified: false,
    });
  }

  if (!Number.isSafeInteger(startSeq) || startSeq < 0 || startSeq > logLength) {
    return makeAssessmentResult({
      passed: false,
      reasons: ["INVALID_LESSON_BOUNDARY"],
      lessonId: lesson.id,
      startSeq: 0,
      replayVerified: false,
    });
  }
  startSeq = cleanZero(startSeq);
  if (startSeq > 0 && (typeof startSessionHash !== "string" || startSessionHash.length === 0)) {
    return makeAssessmentResult({
      passed: false,
      reasons: ["INVALID_LESSON_BOUNDARY"],
      lessonId: lesson.id,
      startSeq,
      replayVerified: false,
    });
  }

  // Mode 2: Standalone Session
  if (mode === "standalone") {
    if (lesson.requiresBridge) {
      return makeAssessmentResult({
        passed: false,
        reasons: ["REQUIRES_BRIDGE_SESSION"],
        lessonId: lesson.id,
        startSeq,
        replayVerified: false,
      });
    }
    try {
      const scenario = resolveScenarioForAssessment(sessionScenarioId, lesson, optionScenario);
      let replayed = createSession(FAR2127_ADAPTER, scenario);
      const tracker = createAttemptTracker();
      const events = ownProp(sessionOrProbe, "events");
      let attemptStartInstHelm = replayed.deviceState.instructorOverrides?.helmDeg ?? -1;
      let attemptStartInstSpeed = replayed.deviceState.instructorOverrides?.speedKn ?? -1;

      if (startSeq === 0 && startSessionHash !== undefined) {
        if (typeof startSessionHash !== "string" || sessionHash(replayed) !== startSessionHash) {
          return makeAssessmentResult({
            passed: false,
            reasons: ["LESSON_BOUNDARY_MISMATCH"],
            lessonId: lesson.id,
            startSeq,
            replayVerified: false,
          });
        }
      }

      for (let i = 0; i < events.length; i++) {
        const ev = events[i];
        const prevProbe = probeFar2127(replayed.deviceState);
        const input = stripEnvelopeFields(ev);
        replayed = dispatch(replayed, FAR2127_ADAPTER, input, scenario);
        const nextProbe = probeFar2127(replayed.deviceState);

        if (i + 1 === startSeq) {
          if (sessionHash(replayed) !== startSessionHash) {
            return makeAssessmentResult({
              passed: false,
              reasons: ["LESSON_BOUNDARY_MISMATCH"],
              lessonId: lesson.id,
              startSeq,
              replayVerified: false,
            });
          }
          attemptStartInstHelm = replayed.deviceState.instructorOverrides?.helmDeg ?? -1;
          attemptStartInstSpeed = replayed.deviceState.instructorOverrides?.speedKn ?? -1;
        }
        if (i >= startSeq) {
          updateTrackerFromStep(tracker, prevProbe, nextProbe, input);
        }
      }

      if (sessionHash(replayed) !== sessionHash(sessionOrProbe)) {
        return makeAssessmentResult({
          passed: false,
          reasons: ["REPLAY_STATE_MISMATCH"],
          lessonId: lesson.id,
          startSeq,
          replayVerified: false,
        });
      }

      const finalProbe = probeFar2127(replayed.deviceState);
      const finalInstHelm = replayed.deviceState.instructorOverrides?.helmDeg ?? -1;
      const finalInstSpeed = replayed.deviceState.instructorOverrides?.speedKn ?? -1;
      const ownshipWorldUnchanged =
        !tracker.sawInstructorOwnshipOverride &&
        finalInstHelm === attemptStartInstHelm &&
        finalInstSpeed === attemptStartInstSpeed;
      const evalRes = evaluateLessonCriteria(lesson, finalProbe, {
        isProbeOnly: false,
        startSeq,
        tracker,
        ownshipWorldUnchanged,
      });
      if (tracker.sawRestoreCheat) {
        return makeAssessmentResult({
          passed: false,
          reasons: [
            "WRONG_TRAINING_CONTEXT",
            ...evalRes.reasons.filter(r => r !== "WRONG_TRAINING_CONTEXT"),
          ],
          criteria: evalRes.criteria,
          lessonId: lesson.id,
          startSeq,
          replayVerified: true,
          probeOnly: false,
        });
      }
      return makeAssessmentResult({
        passed: evalRes.passed,
        reasons: evalRes.reasons,
        criteria: evalRes.criteria,
        lessonId: lesson.id,
        startSeq,
        replayVerified: true,
        probeOnly: false,
      });
    } catch {
      return makeAssessmentResult({
        passed: false,
        reasons: ["REPLAY_STATE_MISMATCH"],
        lessonId: lesson.id,
        startSeq,
        replayVerified: false,
      });
    }
  }

  // Mode 3: Bridge Session (1-device, 2-device, or 3-device Bridge Sync)
  let deviceOrder;
  try {
    deviceOrder = ownProp(sessionOrProbe, "deviceOrder").slice();
  } catch {
    return makeAssessmentResult({
      passed: false,
      reasons: ["INVALID_SESSION"],
      lessonId: lesson.id,
      startSeq,
      replayVerified: false,
    });
  }

  if (requireMultiDevice && deviceOrder.length < 2) {
    return makeAssessmentResult({
      passed: false,
      reasons: ["REQUIRES_MULTI_DEVICE_BRIDGE"],
      lessonId: lesson.id,
      startSeq,
      replayVerified: false,
    });
  }

  const adapterRes = resolveBridgeAdaptersForOrder(deviceOrder, optionAdapters);
  if (!adapterRes.ok) {
    return makeAssessmentResult({
      passed: false,
      reasons: [adapterRes.reason],
      lessonId: lesson.id,
      startSeq,
      replayVerified: false,
    });
  }

  try {
    const adapters = adapterRes.adapters;
    const scenario = resolveScenarioForAssessment(sessionScenarioId, lesson, optionScenario);
    let replayed = createBridgeSession(adapters, scenario);
    const tracker = createAttemptTracker();
    const history = ownProp(sessionOrProbe, "history");

    let attemptStartWorldCog = replayed.maritimeWorld.ownship.cogDeg;
    let attemptStartWorldSog = replayed.maritimeWorld.ownship.sogKn;
    let attemptStartInstHelm = replayed.devices[FAR2127_ID].deviceState.instructorOverrides?.helmDeg ?? -1;
    let attemptStartInstSpeed = replayed.devices[FAR2127_ID].deviceState.instructorOverrides?.speedKn ?? -1;

    if (startSeq === 0 && startSessionHash !== undefined) {
      if (typeof startSessionHash !== "string" || bridgeSessionHash(replayed) !== startSessionHash) {
        return makeAssessmentResult({
          passed: false,
          reasons: ["LESSON_BOUNDARY_MISMATCH"],
          lessonId: lesson.id,
          startSeq,
          replayVerified: false,
        });
      }
    }

    for (let i = 0; i < history.length; i++) {
      const entry = history[i];
      const entryTargetId = ownProp(entry, "targetId");
      const entryInput = ownProp(entry, "input");
      const prevProbe = probeFar2127(replayed.devices[FAR2127_ID].deviceState);
      const cleanInput = stripEnvelopeFields(entryInput);
      replayed = dispatchBridgeInput(replayed, adapters, entryTargetId, cleanInput, scenario);
      const nextProbe = probeFar2127(replayed.devices[FAR2127_ID].deviceState);

      if (i + 1 === startSeq) {
        if (bridgeSessionHash(replayed) !== startSessionHash) {
          return makeAssessmentResult({
            passed: false,
            reasons: ["LESSON_BOUNDARY_MISMATCH"],
            lessonId: lesson.id,
            startSeq,
            replayVerified: false,
          });
        }
        attemptStartWorldCog = replayed.maritimeWorld.ownship.cogDeg;
        attemptStartWorldSog = replayed.maritimeWorld.ownship.sogKn;
        attemptStartInstHelm = replayed.devices[FAR2127_ID].deviceState.instructorOverrides?.helmDeg ?? -1;
        attemptStartInstSpeed = replayed.devices[FAR2127_ID].deviceState.instructorOverrides?.speedKn ?? -1;
      }

      if (i >= startSeq) {
        // Ignore foreign device inputs (FCV-588 / MDC-2060) cleanly!
        if (entryTargetId === "bridge" || entryTargetId === FAR2127_ID) {
          updateTrackerFromStep(tracker, prevProbe, nextProbe, cleanInput);
        }
      }
    }

    if (bridgeSessionHash(replayed) !== bridgeSessionHash(sessionOrProbe)) {
      return makeAssessmentResult({
        passed: false,
        reasons: ["REPLAY_STATE_MISMATCH"],
        lessonId: lesson.id,
        startSeq,
        replayVerified: false,
      });
    }

    const finalDevState = replayed.devices[FAR2127_ID].deviceState;
    const finalProbe = probeFar2127(finalDevState);
    const finalInstHelm = finalDevState.instructorOverrides?.helmDeg ?? -1;
    const finalInstSpeed = finalDevState.instructorOverrides?.speedKn ?? -1;
    const ownshipWorldUnchanged =
      Math.abs(replayed.maritimeWorld.ownship.cogDeg - attemptStartWorldCog) <= 1e-6 &&
      Math.abs(replayed.maritimeWorld.ownship.sogKn - attemptStartWorldSog) <= 1e-6 &&
      !tracker.sawInstructorOwnshipOverride &&
      finalInstHelm === attemptStartInstHelm &&
      finalInstSpeed === attemptStartInstSpeed;

    const evalRes = evaluateLessonCriteria(lesson, finalProbe, {
      isProbeOnly: false,
      startSeq,
      tracker,
      ownshipWorldUnchanged,
    });
    if (tracker.sawRestoreCheat) {
      return makeAssessmentResult({
        passed: false,
        reasons: [
          "WRONG_TRAINING_CONTEXT",
          ...evalRes.reasons.filter(r => r !== "WRONG_TRAINING_CONTEXT"),
        ],
        criteria: evalRes.criteria,
        lessonId: lesson.id,
        startSeq,
        replayVerified: true,
        probeOnly: false,
      });
    }
    return makeAssessmentResult({
      passed: evalRes.passed,
      reasons: evalRes.reasons,
      criteria: evalRes.criteria,
      lessonId: lesson.id,
      startSeq,
      replayVerified: true,
      probeOnly: false,
    });
  } catch {
    return makeAssessmentResult({
      passed: false,
      reasons: ["REPLAY_STATE_MISMATCH"],
      lessonId: lesson.id,
      startSeq,
      replayVerified: false,
    });
  }
}
