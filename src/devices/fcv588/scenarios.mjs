/**
 * FURUNO FCV-588 Deterministic Realistic Marine Training Scenarios & Generator.
 * Training-only synthetic bathymetry, seabed geology, fish arches, thermocline,
 * sea-state clutter, and vessel tracks — never real sonar or GPS navigation data.
 */
import {TRAINING_SCENARIO} from "../../core/scenario.mjs";

function deepFreeze(obj) {
  if (!obj || typeof obj !== "object" || Object.isFrozen(obj)) return obj;
  Object.freeze(obj);
  for (const key of Object.keys(obj)) deepFreeze(obj[key]);
  return obj;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const cls = (Mud, Sand, Gravel, Rock) => Object.freeze({
  sourceClass: "SYNTHETIC_FIXTURE",
  classes: Object.freeze({Mud, Sand, Gravel, Rock}),
});

export const BOTTOM_TYPE_PRESETS = Object.freeze({
  Mud: cls(0.72, 0.18, 0.06, 0.04),
  Sand: cls(0.14, 0.68, 0.12, 0.06),
  Gravel: cls(0.06, 0.18, 0.62, 0.14),
  Rock: cls(0.05, 0.08, 0.19, 0.68),
});

export const FCV588_VUNGTAU_SHOAL_SCENARIO = deepFreeze({
  id: "fcv588-vungtau-harbor-shoal",
  version: 1,
  seed: 5881,
  label: "Luồng cảng Vũng Tàu — Nước cạn dần (28 → 7.5 m)",
  descriptionVi: "Tàu hành trình vào luồng cảng ven bờ: độ sâu giảm dần từ 28 m xuống bãi cạn 7.5 m (đáy cát pha bùn), có phản xạ đáy bậc 2. Phù hợp luyện báo động cạn ALARM1, thang đo 20–40 m và White Line: Edge.",
  autoEnableRealisticFixtures: true,
  syntheticOwnship: {
    lat: 10.318, lon: 107.048, speedKn: 8.5, courseDeg: 325, temperatureC: 28.2,
  },
  dynamicOwnship: {speedDriftKn: 0.6, courseSwayDeg: 4, tempSwingC: 0.7},
  bottomClassification: BOTTOM_TYPE_PRESETS.Sand,
  dynamicBottomZones: [
    {startFrac: 0.0, classification: BOTTOM_TYPE_PRESETS.Sand},
    {startFrac: 0.38, classification: cls(0.55, 0.35, 0.06, 0.04)},
    {startFrac: 0.68, classification: BOTTOM_TYPE_PRESETS.Mud},
    {startFrac: 0.88, classification: BOTTOM_TYPE_PRESETS.Sand},
  ],
  bottomDepthM: 26.5,
  bottomVariationM: 1.8,
  terrainProfile: {
    cycleSec: 120,
    waveFreq: 0.06,
    slopeDeltaM: -18.5,
    heaveM: 0.35,
    features: [
      {centerSec: 48, widthSec: 9, deltaM: -3.8},
      {centerSec: 82, widthSec: 12, deltaM: -2.2},
    ],
  },
  acousticProfile: {
    secondEchoGain: 0.42,
    seaState: 1,
    thermoclineDepthM: null,
    thermoclineStrength: 0,
    interferenceLevel: 0.05,
  },
  fishCycleSec: 60,
  fish: [
    {time: 10, depthM: 9.5, strength: 0.68, sizeCm: 19, arch: true, syntheticCategory: "Fish School"},
    {time: 26, depthM: 13.0, strength: 0.78, sizeCm: 28, arch: true, radiusTime: 1.2, syntheticCategory: "Fish School"},
    {time: 44, depthM: 10.0, heightAboveBottomM: 2.8, bottomRelative: true, strength: 0.72, sizeCm: 32, arch: true, syntheticCategory: "Bottom Fish"},
  ],
});

export const FCV588_CORAL_REEF_SCENARIO = deepFreeze({
  id: "fcv588-truongsa-coral-reef",
  version: 1,
  seed: 5882,
  label: "Rạn đá san hô — Đáy gồ ghề mạnh (65 ↔ 14 m)",
  descriptionVi: "Địa hình dốc đá và đỉnh rạn nhô đột ngột từ 65 m lên 14 m, chuyển vùng đáy Cát → Sỏi → Đá kèm cá lớn tầng đáy (35–85 cm). Phù hợp luyện Bottom Lock, Bottom Discrimination và ACCU-FISH.",
  autoEnableRealisticFixtures: true,
  syntheticOwnship: {
    lat: 10.725, lon: 114.342, speedKn: 6.2, courseDeg: 45, temperatureC: 27.6,
  },
  dynamicOwnship: {speedDriftKn: 0.45, courseSwayDeg: 5, tempSwingC: 0.5},
  bottomClassification: BOTTOM_TYPE_PRESETS.Rock,
  dynamicBottomZones: [
    {startFrac: 0.0, classification: BOTTOM_TYPE_PRESETS.Sand},
    {startFrac: 0.22, classification: BOTTOM_TYPE_PRESETS.Gravel},
    {startFrac: 0.40, classification: BOTTOM_TYPE_PRESETS.Rock},
    {startFrac: 0.74, classification: BOTTOM_TYPE_PRESETS.Gravel},
  ],
  bottomDepthM: 58.0,
  bottomVariationM: 7.5,
  terrainProfile: {
    cycleSec: 120,
    waveFreq: 0.085,
    slopeDeltaM: 12.0,
    heaveM: 0.45,
    features: [
      {centerSec: 36, widthSec: 8, deltaM: -34.0},
      {centerSec: 66, widthSec: 11, deltaM: -44.0},
      {centerSec: 94, widthSec: 7, deltaM: -24.0},
    ],
  },
  acousticProfile: {
    secondEchoGain: 0.28,
    seaState: 1,
    thermoclineDepthM: 28,
    thermoclineStrength: 0.14,
    interferenceLevel: 0.0,
  },
  fishCycleSec: 60,
  fish: [
    {time: 9, depthM: 24, strength: 0.84, sizeCm: 48, arch: true, syntheticCategory: "Fish School"},
    {time: 21, depthM: 32, heightAboveBottomM: 4.0, bottomRelative: true, strength: 0.92, sizeCm: 76, arch: true, radiusTime: 1.1, syntheticCategory: "Bottom Fish"},
    {time: 35, depthM: 19, strength: 0.88, sizeCm: 62, arch: true, syntheticCategory: "Fish School"},
    {time: 49, depthM: 42, heightAboveBottomM: 3.2, bottomRelative: true, strength: 0.86, sizeCm: 84, arch: true, syntheticCategory: "Bottom Fish"},
  ],
});

export const FCV588_FISHING_GROUNDS_SCENARIO = deepFreeze({
  id: "fcv588-coastal-fishing-grounds",
  version: 1,
  seed: 5883,
  label: "Ngư trường ven bờ — Vòm cá dày & Tầng nhảy nhiệt",
  descriptionVi: "Vùng nước 34–48 m đáy cát/bùn, nhiều vòm cá (fish arch), cụm cá cơm tầng giữa, cá tầng đáy và lớp tầng nhảy nhiệt rõ ở 22 m kèm biến thiên nhiệt độ nước. Phù hợp luyện DUAL 50/200 kHz, A-Scope, ACCU-FISH và Temp Graph.",
  autoEnableRealisticFixtures: true,
  syntheticOwnship: {
    lat: 11.150, lon: 108.820, speedKn: 5.4, courseDeg: 115, temperatureC: 27.1,
  },
  dynamicOwnship: {speedDriftKn: 0.5, courseSwayDeg: 6, tempSwingC: 1.4},
  bottomClassification: BOTTOM_TYPE_PRESETS.Sand,
  dynamicBottomZones: [
    {startFrac: 0.0, classification: BOTTOM_TYPE_PRESETS.Sand},
    {startFrac: 0.35, classification: cls(0.45, 0.42, 0.09, 0.04)},
    {startFrac: 0.65, classification: BOTTOM_TYPE_PRESETS.Gravel},
    {startFrac: 0.85, classification: BOTTOM_TYPE_PRESETS.Sand},
  ],
  bottomDepthM: 41.0,
  bottomVariationM: 4.5,
  terrainProfile: {
    cycleSec: 120,
    waveFreq: 0.06,
    slopeDeltaM: 3.5,
    heaveM: 0.3,
    features: [
      {centerSec: 54, widthSec: 14, deltaM: -7.5},
    ],
  },
  acousticProfile: {
    secondEchoGain: 0.18,
    seaState: 1,
    thermoclineDepthM: 22.0,
    thermoclineStrength: 0.24,
    interferenceLevel: 0.0,
  },
  fishCycleSec: 60,
  fish: [
    {time: 6, depthM: 12.5, strength: 0.82, sizeCm: 18, arch: true, radiusTime: 1.5, radiusDepth: 2.8, syntheticCategory: "Fish School"},
    {time: 16, depthM: 26.0, strength: 0.90, sizeCm: 44, arch: true, syntheticCategory: "Fish School"},
    {time: 27, depthM: 18.0, strength: 0.86, sizeCm: 29, arch: true, radiusTime: 1.6, radiusDepth: 3.1, syntheticCategory: "Fish School"},
    {time: 37, depthM: 33.0, heightAboveBottomM: 3.5, bottomRelative: true, strength: 0.92, sizeCm: 58, arch: true, syntheticCategory: "Bottom Fish"},
    {time: 48, depthM: 29.0, strength: 0.80, sizeCm: 36, arch: true, syntheticCategory: "Fish School"},
    {time: 55, depthM: 15.0, strength: 0.76, sizeCm: 22, arch: true, syntheticCategory: "Fish School"},
  ],
});

export const FCV588_DEEP_SHELF_SCENARIO = deepFreeze({
  id: "fcv588-deep-continental-shelf",
  version: 1,
  seed: 5884,
  label: "Sườn thềm lục địa biển sâu (95 → 225 m)",
  descriptionVi: "Tàu hành trình tốc độ cao qua sườn thềm lục địa tụt sâu từ 95 m xuống 225 m (đáy Sỏi → Bùn sâu). Phù hợp luyện chuyển thang đo sâu 150–300 m, Shift thủ công và so sánh khả năng xuyên sâu 50 kHz vs 200 kHz.",
  autoEnableRealisticFixtures: true,
  syntheticOwnship: {
    lat: 12.420, lon: 109.780, speedKn: 12.5, courseDeg: 85, temperatureC: 25.8,
  },
  dynamicOwnship: {speedDriftKn: 0.7, courseSwayDeg: 3, tempSwingC: 0.9},
  bottomClassification: BOTTOM_TYPE_PRESETS.Mud,
  dynamicBottomZones: [
    {startFrac: 0.0, classification: BOTTOM_TYPE_PRESETS.Gravel},
    {startFrac: 0.30, classification: BOTTOM_TYPE_PRESETS.Sand},
    {startFrac: 0.55, classification: BOTTOM_TYPE_PRESETS.Mud},
  ],
  bottomDepthM: 105.0,
  bottomVariationM: 9.0,
  terrainProfile: {
    cycleSec: 140,
    waveFreq: 0.045,
    slopeDeltaM: 118.0,
    heaveM: 0.6,
    features: [
      {centerSec: 70, widthSec: 16, deltaM: 16.0},
    ],
  },
  acousticProfile: {
    secondEchoGain: 0.0,
    seaState: 2,
    thermoclineDepthM: 38.0,
    thermoclineStrength: 0.16,
    interferenceLevel: 0.05,
  },
  fishCycleSec: 60,
  fish: [
    {time: 14, depthM: 64, strength: 0.82, sizeCm: 68, arch: true, radiusTime: 1.3, radiusDepth: 3.2, syntheticCategory: "Fish School"},
    {time: 34, depthM: 88, strength: 0.88, sizeCm: 92, arch: true, radiusTime: 1.4, radiusDepth: 3.6, syntheticCategory: "Fish School"},
    {time: 50, depthM: 115, heightAboveBottomM: 8.0, bottomRelative: true, strength: 0.78, sizeCm: 74, arch: true, syntheticCategory: "Bottom Fish"},
  ],
});

export const FCV588_ROUGH_SEA_SCENARIO = deepFreeze({
  id: "fcv588-rough-sea-clutter",
  version: 1,
  seed: 5885,
  label: "Sóng to gió lớn cấp 5–6 — Nhiễu mặt biển & Xung",
  descriptionVi: "Tình huống biển động mạnh: lớp nhiễu bọt khí dày 0–15 m, nhiễu xung thủy âm tàu lân cận và đáy dao động theo sóng nhồi. Phù hợp luyện khử nhiễu Clutter, TVG, Interference, Color Erase và Auto Cruising.",
  autoEnableRealisticFixtures: true,
  syntheticOwnship: {
    lat: 11.680, lon: 109.410, speedKn: 9.8, courseDeg: 195, temperatureC: 26.3,
  },
  dynamicOwnship: {speedDriftKn: 1.2, courseSwayDeg: 9, tempSwingC: 0.6},
  bottomClassification: BOTTOM_TYPE_PRESETS.Gravel,
  dynamicBottomZones: [
    {startFrac: 0.0, classification: BOTTOM_TYPE_PRESETS.Gravel},
    {startFrac: 0.45, classification: BOTTOM_TYPE_PRESETS.Rock},
    {startFrac: 0.78, classification: BOTTOM_TYPE_PRESETS.Sand},
  ],
  bottomDepthM: 48.0,
  bottomVariationM: 5.5,
  terrainProfile: {
    cycleSec: 120,
    waveFreq: 0.075,
    slopeDeltaM: 6.0,
    heaveM: 1.65,
    features: [
      {centerSec: 58, widthSec: 10, deltaM: -9.5},
    ],
  },
  acousticProfile: {
    secondEchoGain: 0.14,
    seaState: 4,
    thermoclineDepthM: null,
    thermoclineStrength: 0,
    interferenceLevel: 0.72,
  },
  fishCycleSec: 60,
  fish: [
    {time: 18, depthM: 28, strength: 0.80, sizeCm: 39, arch: true, syntheticCategory: "Fish School"},
    {time: 40, depthM: 36, heightAboveBottomM: 4.5, bottomRelative: true, strength: 0.84, sizeCm: 51, arch: true, syntheticCategory: "Bottom Fish"},
  ],
});

export const FCV588_SCENARIOS = Object.freeze([
  TRAINING_SCENARIO,
  FCV588_VUNGTAU_SHOAL_SCENARIO,
  FCV588_CORAL_REEF_SCENARIO,
  FCV588_FISHING_GROUNDS_SCENARIO,
  FCV588_DEEP_SHELF_SCENARIO,
  FCV588_ROUGH_SEA_SCENARIO,
]);

export function getFcv588ScenarioById(id) {
  return FCV588_SCENARIOS.find(s => s.id === id) ?? TRAINING_SCENARIO;
}

export function resolveFcv588ScenarioForEnvelope(scenarioId) {
  return FCV588_SCENARIOS.find(s => s.id === scenarioId) ?? null;
}

function generateFishPool(density, baseDepthM) {
  const level = clamp(Math.round(Number(density) || 0), 0, 3);
  if (level === 0) return [];
  const safeMid = Math.max(8, Math.min(baseDepthM * 0.55, 110));
  const pool = [
    {time: 8, depthM: Number((safeMid * 0.65).toFixed(1)), strength: 0.78, sizeCm: 26, arch: true, syntheticCategory: "Fish School"},
    {time: 26, depthM: Number(safeMid.toFixed(1)), strength: 0.88, sizeCm: 44, arch: true, syntheticCategory: "Fish School"},
    {time: 44, depthM: Number(Math.max(6, baseDepthM - 4).toFixed(1)), heightAboveBottomM: 3.5, bottomRelative: true, strength: 0.82, sizeCm: 38, arch: true, syntheticCategory: "Bottom Fish"},
    {time: 16, depthM: Number((safeMid * 0.45).toFixed(1)), strength: 0.76, sizeCm: 21, arch: true, radiusTime: 1.4, radiusDepth: 2.5, syntheticCategory: "Fish School"},
    {time: 35, depthM: Number((safeMid * 0.85).toFixed(1)), strength: 0.90, sizeCm: 56, arch: true, syntheticCategory: "Fish School"},
    {time: 53, depthM: Number(Math.max(6, baseDepthM - 3).toFixed(1)), heightAboveBottomM: 2.8, bottomRelative: true, strength: 0.85, sizeCm: 64, arch: true, syntheticCategory: "Bottom Fish"},
  ];
  const count = level === 1 ? 2 : level === 2 ? 4 : 6;
  return pool.slice(0, count);
}

/**
 * Pure deterministic custom scenario builder for D15 live instructor tuning.
 * Never mutates TRAINING_SCENARIO or any preset scenario.
 */
export function createCustomFcv588Scenario(baseScenario = TRAINING_SCENARIO, overrides = {}) {
  const base = baseScenario ?? TRAINING_SCENARIO;
  const bottomDepthM = clamp(Number(overrides.bottomDepthM ?? base.bottomDepthM), 5, 260);
  const bottomVariationM = clamp(Number(overrides.bottomVariationM ?? base.bottomVariationM), 0, 35);
  const seaState = clamp(Math.round(Number(overrides.seaState ?? base.acousticProfile?.seaState ?? 0)), 0, 4);
  const fishDensity = overrides.fishDensity !== undefined
    ? clamp(Math.round(Number(overrides.fishDensity)), 0, 3)
    : null;
  const speedKn = clamp(Number(overrides.speedKn ?? base.syntheticOwnship?.speedKn ?? 7), 0, 25);
  const temperatureC = clamp(Number(overrides.temperatureC ?? base.syntheticOwnship?.temperatureC ?? 27), 5, 36);
  const bottomType = overrides.bottomType && BOTTOM_TYPE_PRESETS[overrides.bottomType]
    ? overrides.bottomType
    : "Auto";
  const fixedBottomClass = bottomType !== "Auto" ? BOTTOM_TYPE_PRESETS[bottomType] : (base.bottomClassification ?? BOTTOM_TYPE_PRESETS.Rock);
  const dynamicBottomZones = bottomType === "Auto" && Array.isArray(base.dynamicBottomZones)
    ? base.dynamicBottomZones
    : null;
  const fish = fishDensity === null ? base.fish : generateFishPool(fishDensity, bottomDepthM);
  return deepFreeze({
    id: `fcv588-custom-${Math.round(bottomDepthM)}m-s${seaState}-f${fish.length}-${bottomType.toLowerCase()}`,
    version: 1,
    seed: (base.seed ?? 588) + Math.round(bottomDepthM) * 7 + seaState * 31 + fish.length * 13,
    label: `Tùy chỉnh (${bottomDepthM.toFixed(0)} m · Sóng cấp ${seaState} · ${bottomType === "Auto" ? "Đáy hỗn hợp" : bottomType})`,
    descriptionVi: `Kịch bản giảng viên tùy chỉnh từ "${base.label}": đáy ${bottomDepthM.toFixed(0)} m ± ${bottomVariationM.toFixed(0)} m, mật độ ${fish.length} đàn cá, sóng cấp ${seaState}, tốc độ ${speedKn.toFixed(1)} kn, nhiệt độ nước ${temperatureC.toFixed(1)} °C.`,
    autoEnableRealisticFixtures: true,
    syntheticOwnship: {
      lat: base.syntheticOwnship?.lat ?? 10.5,
      lon: base.syntheticOwnship?.lon ?? 106.75,
      speedKn,
      courseDeg: base.syntheticOwnship?.courseDeg ?? 90,
      temperatureC,
    },
    dynamicOwnship: {speedDriftKn: seaState >= 3 ? 0.9 : 0.4, courseSwayDeg: 3 + seaState * 1.5, tempSwingC: 0.7},
    bottomClassification: fixedBottomClass,
    ...(dynamicBottomZones ? {dynamicBottomZones} : {}),
    bottomDepthM,
    bottomVariationM,
    terrainProfile: base.terrainProfile
      ? {...base.terrainProfile, heaveM: Math.max(base.terrainProfile.heaveM ?? 0, seaState * 0.35)}
      : {cycleSec: 120, waveFreq: 0.075, slopeDeltaM: 0, heaveM: seaState * 0.35, features: []},
    acousticProfile: {
      secondEchoGain: bottomDepthM < 38 ? 0.32 : (base.acousticProfile?.secondEchoGain ?? 0.1),
      seaState,
      thermoclineDepthM: base.acousticProfile?.thermoclineDepthM ?? (bottomDepthM >= 30 ? 20 : null),
      thermoclineStrength: base.acousticProfile?.thermoclineStrength ?? (bottomDepthM >= 30 ? 0.14 : 0),
      interferenceLevel: seaState >= 3 ? 0.45 : (base.acousticProfile?.interferenceLevel ?? 0),
    },
    fishCycleSec: base.fishCycleSec ?? 60,
    fish,
  });
}
