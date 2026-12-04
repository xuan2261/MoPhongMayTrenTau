/**
 * Training-only world/sensor fixture. Numerical profiles are illustrative,
 * not a sonar physics or hydrographic model and not fit for navigation.
 */
import {fingerprint} from "./protocol.mjs";

export const TRAINING_SCENARIO = Object.freeze({
  id: "fcv588-demo-depth-001",
  version: 7,
  label: "Đáy biển và đàn cá minh họa",
  seed: 588,
  // Explicitly artificial classroom position, NEVER a receiver observation.
  syntheticOwnship: Object.freeze({
    lat: 10.5, lon: 106.75, speedKn: 7, courseDeg: 90, temperatureC: 18,
  }),
  // Explicit artificial training-only categorical fixture, not a sonar
  // bottom-discrimination measurement or real seabed composition.
  bottomClassification:Object.freeze({
    sourceClass:"SYNTHETIC_FIXTURE",
    classes:Object.freeze({Mud:0.1,Sand:0.1,Gravel:0.2,Rock:0.6}),
  }),
  bottomDepthM: 49.6,
  bottomVariationM: 5,
  fish: Object.freeze([
    Object.freeze({time: 8, depthM: 17, strength: 0.75,sizeCm:24,
      syntheticCategory:"Fish School"}),
    Object.freeze({time: 24, depthM: 29, strength: 0.9,sizeCm:43,
      syntheticCategory:"Fish School"}),
    Object.freeze({time: 42, depthM: 34, strength: 0.65,sizeCm:31,
      syntheticCategory:"Bottom Fish"}),
  ]),
});

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

export function bottomDepthAt(scenario, step) {
  if (!Number.isFinite(step)) throw new TypeError("step must be finite");
  const profile = scenario?.terrainProfile;
  if (!profile) {
    return scenario.bottomDepthM +
      scenario.bottomVariationM * Math.sin(step * 0.075) +
      scenario.bottomVariationM * 0.24 * Math.sin(step * 0.21);
  }
  const cycleSec = Number.isFinite(profile.cycleSec) && profile.cycleSec > 0 ? profile.cycleSec : 180;
  const phase = ((step % cycleSec) + cycleSec) % cycleSec;
  let depth = scenario.bottomDepthM +
    scenario.bottomVariationM * Math.sin(step * (profile.waveFreq ?? 0.065)) +
    scenario.bottomVariationM * 0.26 * Math.sin(step * 0.19);
  if (Number.isFinite(profile.slopeDeltaM) && profile.slopeDeltaM !== 0) {
    // Smooth periodic ramp (0 -> 1 -> 0 across cycleSec) for shoaling or continental drop-off
    const u = phase / cycleSec;
    const ramp = u < 0.72 ? (u / 0.72) : Math.max(0, 1 - (u - 0.72) / 0.28);
    depth += profile.slopeDeltaM * ramp;
  }
  if (Array.isArray(profile.features)) {
    for (const feat of profile.features) {
      const dist = phase - feat.centerSec;
      const w = Math.max(2, feat.widthSec ?? 12);
      depth += feat.deltaM * Math.exp(-0.5 * (dist / w) * (dist / w));
    }
  }
  if (Number.isFinite(profile.heaveM) && profile.heaveM > 0) {
    depth += profile.heaveM * Math.sin(step * 0.85);
  }
  return clamp(depth, 3.0, 295.0);
}

export function bottomClassificationAt(scenario, step = 0) {
  const zones = scenario?.dynamicBottomZones;
  if (!Array.isArray(zones) || zones.length === 0) {
    return scenario?.bottomClassification ?? null;
  }
  const cycleSec = Number.isFinite(scenario?.terrainProfile?.cycleSec) && scenario.terrainProfile.cycleSec > 0
    ? scenario.terrainProfile.cycleSec
    : 180;
  const phase = ((step % cycleSec) + cycleSec) % cycleSec;
  const u = phase / cycleSec;
  let active = zones[0];
  for (const zone of zones) {
    if (u >= (zone.startFrac ?? 0)) active = zone;
  }
  return active?.classification ?? scenario?.bottomClassification ?? null;
}

export function noise01(seed, x, y) {
  // 32-bit integer mix: identical inputs always produce identical results.
  let h = (seed | 0) ^ Math.imul(x | 0, 0x45d9f3b) ^ Math.imul(y | 0, 0x119de1f3);
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

export const FISHFINDER_NOISE_STREAM = "sensor:fcv588:sonar-v1";

export function streamSeed(seed, name) {
  if (!Number.isInteger(seed) || typeof name !== "string" || !name) {
    throw new TypeError("seed and named stream required");
  }
  return parseInt(fingerprint({seed, name}).slice(-8), 16) | 0;
}

/** Return a 0..1 synthetic echo level at the supplied training coordinates. */
export function rawEchoLevel(scenario, {time, depthM, frequencyKhz, noiseSeed}) {
  const bottom = bottomDepthAt(scenario, time);
  const offset = depthM - bottom;
  const acoustic = scenario.acousticProfile ?? null;
  const effectiveSeed = noiseSeed ?? streamSeed(scenario.seed, FISHFINDER_NOISE_STREAM);
  if (!acoustic) {
    // Legacy TRAINING_SCENARIO fast path — preserves exact historical echo bytes.
    let strength = scenario.syntheticBottomReturnPresent===false
      ?0:offset >= 0 && offset < 2.3 ? 0.85 - offset * 0.17 : 0;
    const spread = frequencyKhz === 50 ? 5.2 : 2.6;
    const fishTime = time >= 60 ? (time % 60) : time;
    for (const fish of scenario.fish) {
      const dx = (fishTime - fish.time) / spread;
      const dy = (depthM - fish.depthM) / 2.3;
      strength += fish.strength * Math.exp(-0.5 * (dx * dx + dy * dy));
    }
    const randomLike = noise01(effectiveSeed, Math.round(time * 4), Math.round(depthM * 5));
    strength += randomLike > 0.975 ? 0.20 : randomLike * 0.014;
    return clamp(strength, 0, 1);
  }

  // Enhanced realistic acoustic echo model (opt-in per scenario)
  const bottomClass = dominantBottomType(bottomClassificationAt(scenario, time));
  const tailThickness = bottomClass === "Rock" ? 4.4
    : bottomClass === "Gravel" ? 3.5
    : bottomClass === "Sand" ? 2.8
    : 2.3;
  const bottomPeak = bottomClass === "Rock" ? 0.96
    : bottomClass === "Gravel" ? 0.89
    : bottomClass === "Sand" ? 0.82
    : 0.68;
  // HF 200 kHz attenuates faster in deep water (>120m) than LF 50 kHz
  const depthAtten = frequencyKhz === 200
    ? clamp(1 - Math.max(0, depthM - 105) / 260, 0.42, 1)
    : clamp(1 - Math.max(0, depthM - 220) / 420, 0.72, 1);
  let strength = 0;
  if (scenario.syntheticBottomReturnPresent !== false) {
    if (offset >= 0 && offset < tailThickness) {
      const decay = 1 - (offset / tailThickness) * 0.68;
      strength = bottomPeak * decay * depthAtten;
    }
    // Authentic 2nd-bottom multiple echo in shallow/hard-seabed waters
    const secondEchoGain = acoustic.secondEchoGain ?? 0;
    if (secondEchoGain > 0 && bottom < 55) {
      const off2 = depthM - bottom * 2;
      if (off2 >= 0 && off2 < tailThickness * 1.15) {
        const decay2 = 1 - (off2 / (tailThickness * 1.15)) * 0.75;
        strength = Math.max(strength, bottomPeak * secondEchoGain * decay2 * depthAtten);
      }
    }
  }

  // Fish arches (curved banana return wider at 50 kHz) and baitball clusters
  const cycleSec = Number.isFinite(scenario.fishCycleSec) && scenario.fishCycleSec > 0 ? scenario.fishCycleSec : 60;
  const fishTime = ((time % cycleSec) + cycleSec) % cycleSec;
  const baseSpread = frequencyKhz === 50 ? 4.8 : 2.3;
  for (const fish of scenario.fish) {
    const spread = (fish.radiusTime ?? 1) * baseSpread;
    const rawDt = fishTime - fish.time;
    const dt = rawDt > cycleSec / 2 ? rawDt - cycleSec : rawDt < -cycleSec / 2 ? rawDt + cycleSec : rawDt;
    const dx = dt / spread;
    if (Math.abs(dx) > 3.2) continue;
    const archCurvature = fish.arch ? (frequencyKhz === 50 ? 1.55 : 0.75) : 0;
    const targetDepth = fish.bottomRelative ? Math.max(4, bottom - (fish.heightAboveBottomM ?? 3.5)) : fish.depthM;
    const effectiveDepth = targetDepth + archCurvature * dx * dx;
    const dy = (depthM - effectiveDepth) / (fish.radiusDepth ?? 1.9);
    const fishEcho = fish.strength * Math.exp(-0.5 * (dx * dx + dy * dy)) * depthAtten;
    strength += fishEcho;
  }

  // Optional thermocline weak scattering band (15–35 m)
  if (Number.isFinite(acoustic.thermoclineDepthM) && (acoustic.thermoclineStrength ?? 0) > 0) {
    const thermoY = acoustic.thermoclineDepthM + 1.1 * Math.sin(time * 0.11);
    const dThermo = Math.abs(depthM - thermoY);
    if (dThermo < 2.4) {
      const speckle = noise01(effectiveSeed ^ 0x51a7, Math.round(time * 3), Math.round(depthM * 4));
      strength += acoustic.thermoclineStrength * (1 - dThermo / 2.4) * (0.45 + 0.55 * speckle);
    }
  }

  // Sea-state surface aeration & wave clutter (0..4)
  const seaState = clamp(Number(acoustic.seaState ?? 0), 0, 4);
  if (seaState > 0) {
    const clutterDepth = 2.5 + seaState * 3.1;
    if (depthM < clutterDepth) {
      const surfNoise = noise01(effectiveSeed ^ 0x9e37, Math.round(time * 4), Math.round(depthM * 5));
      const fade = 1 - depthM / clutterDepth;
      strength += fade * (0.10 + seaState * 0.11) * (surfNoise > 0.35 ? surfNoise : 0.15);
    }
  }

  // Background ambient speckle + optional adjacent-vessel interference pulses
  const randomLike = noise01(effectiveSeed, Math.round(time * 4), Math.round(depthM * 5));
  const noiseBoost = seaState * 0.015;
  strength += randomLike > (0.975 - seaState * 0.008) ? (0.18 + seaState * 0.04) : randomLike * (0.014 + noiseBoost);
  const irLevel = clamp(Number(acoustic.interferenceLevel ?? 0), 0, 1);
  if (irLevel > 0) {
    const irPulse = noise01(effectiveSeed ^ 0x3c6e, Math.round(time * 2), Math.round(depthM * 1.5));
    if (irPulse > 0.992 - irLevel * 0.014) {
      strength += 0.35 + irLevel * 0.35;
    }
  }
  return clamp(strength, 0, 1);
}

export const DEFAULT_RANGES_M = Object.freeze([5, 10, 20, 40, 80, 150, 200, 300]);
export const SENSOR_MODEL_VERSION = "fcv588-sonar-illustrative-v1";
export const SYNTHETIC_SEABED_PROVENANCE_SOURCE =
  "SYNTHETIC_SCENARIO_BOTTOM_PROVENANCE_V1";
export const SYNTHETIC_SOUNDER_SOURCE_IDENTITY =
  "SYNTHETIC_SOUNDER_SOURCE_IDENTITY_V1";
export const SOUNDER_COLUMN_SECONDS=0.46;

const sounderColumnTime=(simTick,columns,x,columnSeconds=SOUNDER_COLUMN_SECONDS)=>
  simTick-(columns-x)*columnSeconds;

function assertSyntheticSounderWorld(scenario,worldState,columns){
  if(!scenario?.id || !Number.isInteger(scenario.version) ||
      !Number.isInteger(scenario.seed) || !Number.isFinite(scenario.bottomDepthM) ||
      !Number.isFinite(scenario.bottomVariationM) ||
      !Number.isInteger(worldState?.simTick) || !Number.isFinite(worldState.bottomDepthM) ||
      !Number.isInteger(columns) || columns<1 || columns>500){
    throw new TypeError("invalid synthetic sounder source identity input");
  }
  const expectedBottom=bottomDepthAt(scenario,worldState.simTick);
  if(Math.abs(worldState.bottomDepthM-expectedBottom)>1e-9){
    throw new TypeError("world bottom inconsistent with authored scenario at simTick");
  }
}

/** Authoritative, non-serialized binding for display companions. */
export function projectSyntheticSounderSourceIdentity(scenario,worldState,{columns=120}={}){
  assertSyntheticSounderWorld(scenario,worldState,columns);
  return Object.freeze({
    sourceClass:SYNTHETIC_SOUNDER_SOURCE_IDENTITY,
    scenarioId:scenario.id,scenarioVersion:scenario.version,
    scenarioFingerprint:fingerprint(scenario),
    sensorModelVersion:SENSOR_MODEL_VERSION,
    simTick:worldState.simTick,worldBottomDepthM:worldState.bottomDepthM,columns,
  });
}

/**
 * Display-only companion metadata from the authored synthetic scenario.
 * This is deliberately separate from observeSounder(): replay/session/sensor
 * schema bytes remain unchanged while Bottom Lock can distinguish an authored
 * seabed from a near-bottom fish return without scanning pixel intensity.
 */
export function projectSyntheticSeabedProvenance(scenario,worldState,{
  columns=120,columnSeconds=SOUNDER_COLUMN_SECONDS,
}={}){
  const identity=projectSyntheticSounderSourceIdentity(scenario,worldState,{columns});
  const present=scenario.syntheticBottomReturnPresent!==false;
  const columnBottoms=Array.from({length:columns},(_,x)=>{
    const sampleTime=sounderColumnTime(worldState.simTick,columns,x,columnSeconds);
    return Object.freeze({present,depthM:bottomDepthAt(scenario,sampleTime),sampleTime});
  });
  return Object.freeze({
    sourceClass:SYNTHETIC_SEABED_PROVENANCE_SOURCE,
    scenarioId:identity.scenarioId,scenarioVersion:identity.scenarioVersion,
    scenarioFingerprint:identity.scenarioFingerprint,
    sensorModelVersion:identity.sensorModelVersion,
    simTick:identity.simTick,columns:identity.columns,
    latestWorldBottomDepthM:worldState.bottomDepthM,
    columnBottoms:Object.freeze(columnBottoms),
  });
}

/** Exact raw-row sampler shared by makeEchoFrame and Bottom Lock provenance mapping. */
export function sounderSourceRowForDepth(observation,depthM){
  if(!Number.isInteger(observation?.rows) || observation.rows<2 ||
      !Number.isFinite(observation.maxDepthM) || observation.maxDepthM<=0 ||
      !Number.isFinite(depthM))throw new TypeError("invalid sounder source-row input");
  return Math.max(0,Math.min(observation.rows-1,
    Math.round(depthM/observation.maxDepthM*(observation.rows-1))));
}

export function initialWorldState(scenario) {
  return {simTick: 0, bottomDepthM: bottomDepthAt(scenario, 0)};
}

export function advanceWorld(scenario, worldState, steps) {
  const simTick = worldState.simTick + steps;
  return {simTick, bottomDepthM: bottomDepthAt(scenario, simTick)};
}

function dominantBottomType(classification) {
  const classes = classification?.classes;
  if (!classes || typeof classes !== "object") return "Rock";
  let bestType = null;
  let bestWeight = -Infinity;
  for (const type of ["Rock", "Gravel", "Sand", "Mud"]) {
    const weight = classes[type];
    if (Number.isFinite(weight) && weight > bestWeight) {
      bestWeight = weight;
      bestType = type;
    }
  }
  return bestType ?? "Rock";
}

/** Cheap typed world observation for offline alarms and navigation only. */
export function observeTrainingStatus(scenario, worldState) {
  const source = scenario.syntheticOwnship ?? null;
  const dyn = scenario.dynamicOwnship ?? null;
  const liveSpeedKn = source
    ? (dyn
      ? Math.max(0, Number((source.speedKn + (dyn.speedDriftKn ?? 0) * Math.sin(worldState.simTick * 0.045)).toFixed(2)))
      : source.speedKn)
    : null;
  const liveCourseDeg = source
    ? (dyn
      ? ((((source.courseDeg + (dyn.courseSwayDeg ?? 0) * Math.sin(worldState.simTick * 0.03)) % 360) + 360) % 360)
      : source.courseDeg)
    : null;
  const liveTempC = source
    ? (dyn
      ? Number((source.temperatureC + (dyn.tempSwingC ?? 0) * Math.sin(worldState.simTick * 0.055)).toFixed(2))
      : source.temperatureC)
    : null;
  // Deliberately authored motion for waypoint lessons; this is neither GPS
  // reception nor vessel dead reckoning suitable for actual navigation.
  const courseRad=(source?.courseDeg??0)*Math.PI/180;
  const distanceNm=(source?.speedKn??0)*worldState.simTick/3600;
  const currentLat=source ? source.lat+distanceNm*Math.cos(courseRad)/60:null;
  const rawLon=source ? source.lon+
    distanceNm*Math.sin(courseRad)/(60*Math.max(0.1,
      Math.cos(source.lat*Math.PI/180))):null;
  const currentLon=rawLon===null?null:
    rawLon>=-180 && rawLon<=180?rawLon:
      ((((rawLon+180)%360)+360)%360)-180;
  const cycleSec = Number.isFinite(scenario.fishCycleSec) && scenario.fishCycleSec > 0 ? scenario.fishCycleSec : 60;
  const fishTick=worldState.simTick>=cycleSec?(worldState.simTick%cycleSec):worldState.simTick;
  const visibleFish=scenario.fish.filter(f=>
    Math.abs(fishTick-f.time)<=4);
  const strongestFish=visibleFish.length
    ?visibleFish.reduce((strongest,f)=>f.strength>strongest.strength?f:strongest)
    :null;
  const activeBottomClass = bottomClassificationAt(scenario, worldState.simTick);
  return {
    sourceClass: "SYNTHETIC_FIXTURE",
    bottomDepthM: worldState.bottomDepthM,
    bottomType: dominantBottomType(activeBottomClass),
    bottomClassification:activeBottomClass,
    fishPresent: visibleFish.length>0,
    fishStrength: strongestFish?.strength??null,
    fishCategory:strongestFish?.syntheticCategory??null,
    speedKn: liveSpeedKn,
    temperatureC: liveTempC,
    navigation: source ? {
      observedAtTick: worldState.simTick,
      position: {lat:currentLat,lon:currentLon,source:"SYNTHETIC_FIXTURE"},
      speedKn: liveSpeedKn,
      courseDeg: liveCourseDeg,
      temperatureC: liveTempC,
      depthM: worldState.bottomDepthM,
    } : null,
  };
}

export function effectiveRangeM(observation, state) {
  if (state.rangeMode === "manual"){
    const index=state.rangeIndex;
    const stored=state.settings?.["rangePreset"+(index+1)];
    const configured=Number(stored);
    return typeof stored==="string" && DEFAULT_RANGES_M.includes(configured)
      ?configured:DEFAULT_RANGES_M[index]??80;
  }
  // Manual §2.2: Auto Range cannot see deeper than the largest configured
  // manual preset. This limits the display projection, never raw water depth.
  const bank=DEFAULT_RANGES_M.map((fallback,i)=>{
    const stored=state.settings?.["rangePreset"+(i+1)];
    const value=Number(stored);
    return typeof stored==="string" && DEFAULT_RANGES_M.includes(value)
      ?value:fallback;
  });
  return Math.min(observation.recommendedAutoRangeM,Math.max(...bank));
}

export function effectiveGain(state) {
  if (state.gainMode === "off") return state.manualGain;
  const base = state.gainMode === "fishing" ? 6.5 : 3.8;
  const offset = clamp(Number(state.autoGainOffset ?? 0) || 0, -5, 5);
  return clamp(base + offset * 0.5, 0, 10);
}

function projectPeriodicSyntheticTargets(scenario, simTick, columns, columnSeconds = SOUNDER_COLUMN_SECONDS) {
  const cycleSec = Number.isFinite(scenario.fishCycleSec) && scenario.fishCycleSec > 0 ? scenario.fishCycleSec : 60;
  const resolveDepth = (f, t) =>
    f.bottomRelative
      ? Math.max(4, Number((bottomDepthAt(scenario, t) - (f.heightAboveBottomM ?? 3.5)).toFixed(1)))
      : f.depthM;
  if (simTick < cycleSec) {
    return scenario.fish.map(f => ({
      sourceClass: "SYNTHETIC_FIXTURE", time: f.time, depthM: resolveDepth(f, f.time), sizeCm: f.sizeCm,
    }));
  }
  const windowStart = simTick - columns * columnSeconds;
  const minCycle = Math.max(0, Math.floor(windowStart / cycleSec));
  const maxCycle = Math.floor(simTick / cycleSec);
  const targets = [];
  for (let cycle = minCycle; cycle <= maxCycle; cycle++) {
    const baseTime = cycle * cycleSec;
    for (const f of scenario.fish) {
      const t = baseTime + f.time;
      targets.push({
        sourceClass: "SYNTHETIC_FIXTURE",
        time: t,
        depthM: resolveDepth(f, t),
        sizeCm: f.sizeCm,
      });
    }
  }
  return targets;
}

/**
 * Sensor observation is independent of device power, menu, Gain and Range.
 * The static water-column extent is an F0 shortcut, not a calibrated sonar.
 */
export function observeSounder(scenario, worldState, {
  columns = 120, rows = 301, columnSeconds = SOUNDER_COLUMN_SECONDS,
} = {}) {
  if (!Number.isInteger(columns) || columns < 1 || columns > 500) throw new RangeError("invalid columns");
  if (!Number.isInteger(rows) || rows < 2 || rows > 500) throw new RangeError("invalid rows");
  if (!Number.isFinite(columnSeconds) || columnSeconds <= 0 || columnSeconds > 10) {
    throw new RangeError("invalid columnSeconds");
  }
  const maxDepthM = 300;
  const noiseSeed = streamSeed(scenario.seed, FISHFINDER_NOISE_STREAM);
  const channels = {};
  for (const frequencyKhz of [50, 200]) {
    const raw = new Uint8Array(columns * rows);
    for (let x = 0; x < columns; x++) {
      const time = sounderColumnTime(worldState.simTick, columns, x, columnSeconds);
      for (let y = 0; y < rows; y++) {
        const depthM = y / (rows - 1) * maxDepthM;
        raw[y * columns + x] = Math.round(rawEchoLevel(scenario, {
          time, depthM, frequencyKhz, noiseSeed,
        }) * 255);
      }
    }
    channels[frequencyKhz] = raw;
  }
  const desiredRange = worldState.bottomDepthM + 8;
  return {
    modelVersion: SENSOR_MODEL_VERSION,
    simTick: worldState.simTick,
    bottomDepthM: worldState.bottomDepthM,
    recommendedAutoRangeM: DEFAULT_RANGES_M.find(range => range >= desiredRange) ?? 300,
    maxDepthM,
    syntheticTargets: projectPeriodicSyntheticTargets(scenario, worldState.simTick, columns, columnSeconds),
    columns,
    rows,
    channels,
    ...(columnSeconds !== SOUNDER_COLUMN_SECONDS ? {columnSeconds} : {}),
  };
}

/** Device-only display processing. Never changes the observation or world. */
export function makeEchoFrame(observation, deviceState, {rows = 120, frequencyKhz = 50} = {}) {
  if (!Number.isInteger(rows) || rows < 2 || rows > 400) throw new RangeError("invalid display rows");
  if (![50, 200].includes(frequencyKhz)) throw new RangeError("unsupported frequency");
  const rangeM = effectiveRangeM(observation, deviceState);
  const gain = effectiveGain(deviceState);
  // Manual §1.9 Shift moves only the displayed depth slice, not observations.
  // It is not effective under Auto Range; menu guards prevent editing there.
  const candidateShift=Number(deviceState.settings?.shift ?? 0);
  const startDepthM=deviceState.rangeMode==="manual" && Number.isFinite(candidateShift)
    ? clamp(candidateShift,0,observation.maxDepthM):0;
  const columns = observation.columns;
  const pixels = new Uint8Array(columns * rows);
  const src = observation.channels[frequencyKhz];
  for (let y = 0; y < rows; y++) {
    const depthM = startDepthM + y / (rows - 1) * rangeM;
    const srcY = sounderSourceRowForDepth(observation,depthM);
    for (let x = 0; x < columns; x++) {
      pixels[y * columns + x] = Math.round(clamp(
        (src[srcY * columns + x] / 255) * (0.2 + 0.16 * gain), 0, 1,
      ) * 255);
    }
  }
  return {columns, rows, frequencyKhz, rangeM, startDepthM, gain, pixels};
}
