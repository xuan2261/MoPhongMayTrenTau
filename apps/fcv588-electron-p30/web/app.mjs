import {TRAINING_SCENARIO, observeSounder, effectiveRangeM, bottomClassificationAt,
  projectSyntheticSeabedProvenance,projectSyntheticSounderSourceIdentity} from
  "../src/core/scenario.mjs";
import {FCV588_SCENARIOS, getFcv588ScenarioById, createCustomFcv588Scenario} from
  "../src/devices/fcv588/scenarios.mjs";
import {createSession, dispatch, replay, createReplayEnvelope, reset, sessionHash} from "../src/core/session.mjs";
import {FCV588_ADAPTER} from "../src/devices/fcv588/adapter.mjs";
import {DISPLAY_MODES} from "../src/devices/fcv588/model.mjs";
import {FCV_MENU_CATEGORIES, FCV_RANGE_BANK_FIELDS, getFcvMenuItems} from "../src/devices/fcv588/menu-atlas.mjs";
if (FCV_RANGE_BANK_FIELDS.length !== 8) throw new Error("unexpected FCV range bank size");
import {projectFcvEcho, projectFcvZoom, projectFcvAScope, projectFcvBottomDiscrimination, projectFcvBottomZone, advanceFcvPictureHistory, depthFractionOnFcvFrame, shouldRenderFcvSonar} from "../src/devices/fcv588/echo-projection.mjs";
import {projectFcvManualNavBoxes,
  projectFcvTravelValues} from "../src/devices/fcv588/navigation.mjs";
import {planFcvScreenLayout,planFcvDepthReadout,planFcvNavRows} from
  "../src/devices/fcv588/display-layout.mjs";
import {projectFcvDisplayWidgets,projectFcvZoomWindowMarker} from
  "../src/devices/fcv588/display-widgets.mjs";
import {projectFcvCalibratedReadings} from
  "../src/devices/fcv588/calibration.mjs";
import {projectFcvTrainingReceiver} from
  "../src/devices/fcv588/receiver-status.mjs";
import {projectFcvTankenmaruTrainingStatus} from
  "../src/devices/fcv588/tankenmaru-status.mjs";
import {projectFcvTrainingFaults} from "../src/devices/fcv588/training-faults.mjs";
import {FCV588_TRAINING_LESSONS, assessFcvLesson} from "../src/core/lessons.mjs";
import * as fcvSettings from "../src/devices/fcv588/settings.mjs";
import {convertFcvDepth,formatFcvDepth,formatFcvSpeed,
  formatFcvTemperature,formatFcvFishSize,formatFcvDistance} from
  "../src/devices/fcv588/units.mjs";
import {getFcvDisplayPalette,getFcvLcdContrastTheme} from
  "../src/devices/fcv588/display-palette.mjs";
import {rasterizeFcvEcho} from "./fcv588-echo-rasterizer.mjs";
import {bindHoldControl} from "./hold-input.mjs";
import {bindRepeatPadControl} from "./pad-repeat.mjs";
import {bindRotaryDragControl} from "./rotary-input.mjs";
import {classifyFcvHardwareSound,createFcvHardwareBuzzer} from "./key-feedback.mjs";
import {shouldRouteFcvShortcut} from "./keyboard-shortcuts.mjs";
import {bindInstructorTabs} from "./instructor-tabs.mjs";
import {decodeFcv588ArchivePair,ARCHIVE_ENVELOPE_MAX_BYTES,ARCHIVE_SIDECAR_MAX_BYTES} from "./fcv588-archive-import.mjs";
import {projectFcv588ArchiveBZViewer,renderFcv588ArchiveBZViewer} from "./fcv588-archive-bz-viewer.mjs";
import {createFcv588ArchiveTimeline} from "./fcv588-archive-timeline.mjs";
import {projectFcvLcdPresentation,projectFcvMainMenu,projectFcvFuncSetting,
  projectFcvEchoLegend,projectFcvAlarmPresentation,
  projectFcvPhotoStatusHeader,projectFcvAuthenticHeader,
  projectFcvDepthTicks,formatFcvNavBoxForLcd,
  canonicalNavBoxLabel,shouldShowFcvGlobalDepth,isVietnameseFcv,
  localizeFcvNavLabel,localizeFcvChoiceValue} from "./lcd-presentation.mjs";
import {projectFcvConfiguration} from "./lcd-config-presentation.mjs";
import {projectFcvControl} from "./lcd-control-presentation.mjs";
import {displayOnlySyntheticValue,projectFcvInstructorMeta,projectFcvSourceCue,
  projectFcvSelectionAnnouncement,
  explainFcvSourceReason} from
  "./lcd-instructor-meta.mjs";
import {projectFcvInstructorSourceMatrix,projectFcvInstructorSourceTransition} from
  "./fcv588-training-source-matrix.mjs";
import {FCV588_SETTINGS_FILE_NAME,FCV588_SETTINGS_TRANSFER_MAX_BYTES,
  exportFcv588SettingsText,importFcv588SettingsText,
  buildFcv588ReplayExportFiles} from "./fcv588-settings-transfer.mjs";

const {FCV_SETTINGS_STORAGE_KEY, decodeFcvSettings, decodeFcvProfile19Settings,
  decodeFcvProfile21Settings, encodeFcvSettings} = fcvSettings;
const adapter = FCV588_ADAPTER;
const hardwareBuzzer = createFcvHardwareBuzzer();
let speakerEnabled = true;
const $ = id => document.getElementById(id);
let scenario = TRAINING_SCENARIO;
let session = createSession(adapter, scenario);
let paused = false;
let cachedTick = -1;
let cachedObservation;
let cachedSeabedProvenance;
let cachedSeabedSourceIdentity;
let lastSettingsRef = session.deviceState.settings;
let lastObservedSettings = encodeFcvSettings(lastSettingsRef);
const frozenFrames = new Map();
const holdBindings = [];
let gainHudUntil = 0;
let colorDepthOverride = null;
const canvas = $("echo-canvas");
const ctx = canvas.getContext("2d", {alpha: false});
const displayCanvas = document.createElement("canvas");
const displayCtx = displayCanvas.getContext("2d", {alpha: false});

// Local configuration is not a replay or live-device session. Only menu
// settings are persisted, never world time, active alarms, waypoints or inputs.
// A schema/profile mismatch is rejected by the codec before entering the
// canonical event log. Storage can be unavailable in privacy-restricted tabs.
function restoreSettingsOnReload() {
  let raw;
  try {
    raw = localStorage.getItem(FCV_SETTINGS_STORAGE_KEY);
  } catch {
    return "Local storage không khả dụng; chạy với cấu hình mặc định.";
  }
  if (raw === null) return "";
  const currentSettings=decodeFcvSettings(raw);
  const oldProfile23Settings=currentSettings?null:
    fcvSettings.decodeFcvProfile23Settings?.(raw)??null;
  const oldProfile22Settings=currentSettings||oldProfile23Settings?null:
    fcvSettings.decodeFcvProfile22Settings?.(raw)??null;
  const oldProfile21Settings=currentSettings||oldProfile23Settings||oldProfile22Settings?null:
    decodeFcvProfile21Settings(raw);
  const oldProfile20Settings=currentSettings||oldProfile23Settings||oldProfile22Settings||oldProfile21Settings?null:
    fcvSettings.decodeFcvProfile20Settings?.(raw)??null;
  const settings=currentSettings??oldProfile23Settings??oldProfile22Settings??
    oldProfile21Settings??oldProfile20Settings??decodeFcvProfile19Settings(raw);
  if (!settings) {
    return "Cấu hình lưu không hợp lệ/khác phiên bản; đã bỏ qua, không dùng cấu hình cũ.";
  }
  try {
    session = dispatch(session, adapter, {kind: "restore-settings", settings}, scenario);
    lastSettingsRef = session.deviceState.settings;
    lastObservedSettings = encodeFcvSettings(lastSettingsRef);
    // Do not rewrite the original stored bytes during startup. Only a later
    // committed setting change may persist a new profile envelope.
    const legacyRev=oldProfile23Settings?"23":oldProfile22Settings?"22":
      oldProfile21Settings?"21":oldProfile20Settings?"20":"19";
    if(!currentSettings)return "Đã nhập cấu hình LOCAL profile"+legacyRev+
      " sang "+adapter.revision+" qua sự kiện khôi phục; giữ nguyên bản lưu cũ tới lần thay đổi cấu hình. Không chuyển replay hoặc quyền tùy chọn.";
    return "Đã khôi phục cấu hình LOCAL qua sự kiện replay; thiết bị vẫn tắt.";
  } catch {
    return "Không thể khôi phục cấu hình LOCAL; đã giữ cấu hình mặc định.";
  }
}

function persistSettingsAfterChange() {
  if (session.deviceState.settings === lastSettingsRef) return;
  lastSettingsRef = session.deviceState.settings;
  const encoded = encodeFcvSettings(lastSettingsRef);
  if (encoded === lastObservedSettings) return;
  // Avoid writing on every UI/world tick, including when storage is blocked.
  lastObservedSettings = encoded;
  try {
    localStorage.setItem(FCV_SETTINGS_STORAGE_KEY, encoded);
  } catch {
    $("validation-status").textContent =
      "Không thể lưu cấu hình trong trình duyệt; trạng thái hiện tại vẫn hoạt động.";
  }
}

function currentObservation() {
  if (cachedTick !== session.worldState.simTick) {
    cachedTick = session.worldState.simTick;
    cachedObservation = observeSounder(scenario, session.worldState, {columns: 160, rows: 301, columnSeconds: 1});
    cachedSeabedProvenance=projectSyntheticSeabedProvenance(
      scenario,session.worldState,{columns:cachedObservation.columns,columnSeconds:1});
    cachedSeabedSourceIdentity=projectSyntheticSounderSourceIdentity(
      scenario,session.worldState,{columns:cachedObservation.columns});
  }
  return cachedObservation;
}

function send(input) {
  try {
    const prevState = session.deviceState;
    const priorSonar=shouldRenderFcvSonar(prevState);
    session = dispatch(session, adapter, input, scenario);
    const soundKind = classifyFcvHardwareSound(
      prevState,
      session.deviceState,
      input,
      input?.kind === "tick" ? projectFcvAlarmPresentation(session.deviceState) : null,
      {speakerEnabled},
    );
    if (soundKind) hardwareBuzzer.play(soundKind);
    if (prevState.power === "on" && session.deviceState.power === "off") {
      // Cancel any held POWER pointer/key immediately so releasing after 3s shutdown never triggers a reboot.
      gainHudUntil = 0;
      for (const binding of holdBindings) binding.cancel();
    } else if (
      input?.kind === "rotate" &&
      input.control === "gain" &&
      session.deviceState.power === "on" &&
      !session.deviceState.overlay
    ) {
      gainHudUntil = Date.now() + 2500;
    }
    if (prevState.settings?.colors !== session.deviceState.settings?.colors) {
      colorDepthOverride = null;
    }
    if(priorSonar!==shouldRenderFcvSonar(session.deviceState)){
      frozenFrames.clear();
      drawChannel._paneCache?.clear();
    }
    persistSettingsAfterChange();
    render();
  } catch (err) {
    $("validation-status").textContent = "Lỗi input đã chặn: " + err.message;
  }
}

const lcdRgb=components=>"rgb("+components.join(",")+")";
function drawChannel(frame, x0, y0, w, h,{axis="absolute",colorDepth=null}={}) {
  const settings=session.deviceState.settings;
  const effectiveSettings=colorDepth?{...settings,colors:colorDepth}:settings;
  const palette=getFcvDisplayPalette(effectiveSettings);
  const contrast=getFcvLcdContrastTheme(settings);
  const sonarTop=y0+62;
  const sonarH=Math.max(1,h-74);
  ctx.fillStyle = lcdRgb(contrast.background);
  ctx.fillRect(x0, y0, w, h);
  const paneCache=drawChannel._paneCache??(drawChannel._paneCache=new Map());
  if(paneCache.size>8)paneCache.clear();
  const paneSlot=x0+":"+y0+":"+w+":"+h;
  let slotEntry=paneCache.get(paneSlot);
  if(!slotEntry){
    const usePrimary=x0===0 || typeof document==="undefined";
    const surface=usePrimary?displayCanvas:document.createElement("canvas");
    const surfaceCtx=usePrimary?displayCtx:surface.getContext("2d",{alpha:false});
    slotEntry={key:null,surface,surfaceCtx};
    paneCache.set(paneSlot,slotEntry);
  }
  const cacheKey=frame.projectionKey!==undefined?[
    frame.rasterEpoch??frame.sourceTick??session.worldState?.simTick??-1,
    frame.projectionKey,frame.frequencyKhz,frame.zoomMode??"",
    frame.startDepthM??0,frame.rangeM,session.deviceState.mode??"",
    settings.palette??"Blue",effectiveSettings.colors??"8",
    settings.whiteMarker??"Off",settings.clutter??"0",
    settings.colorErase??"0",settings.zeroLineRejector??"Off",w,h,
  ].join("|"):null;
  // View-only painter: extra subpixel texture uses ONLY synthetic frame bytes.
  // No acoustic observation/event/replay data is changed or read from hardware.
  if(cacheKey===null || slotEntry.key!==cacheKey){
    const raster=rasterizeFcvEcho(frame,palette,{
      clutterPct:Number(settings.clutter??0),
      colorErasePct:Number(settings.colorErase??0),
      zeroLineRejector:settings.zeroLineRejector==="On",
    });
    if(slotEntry.surface===displayCanvas){
      displayCanvas.width = raster.width;
      displayCanvas.height = raster.height;
      const pixels = displayCtx.createImageData(raster.width, raster.height);
      pixels.data.set(raster.data);
      displayCtx.putImageData(pixels, 0, 0);
    }else{
      slotEntry.surface.width = raster.width;
      slotEntry.surface.height = raster.height;
      const pixels = slotEntry.surfaceCtx.createImageData(raster.width, raster.height);
      pixels.data.set(raster.data);
      slotEntry.surfaceCtx.putImageData(pixels, 0, 0);
    }
    slotEntry.key=cacheKey;
  }
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(slotEntry.surface, x0, sonarTop, w, sonarH);
  ctx.fillStyle = lcdRgb(contrast.foreground);
  ctx.font = "bold 12px Consolas, monospace";
  // Photo LF/HF/DUAL/BL cases identify channels in the status/mode context.
  // Do not invent a separate "50 kHz / 200 kHz" label inside every sonar
  // pane. The axis stays below the top status strip, with 4 minor sub-ticks
  // (4px) evenly dividing each major interval as seen in dual.jpg & zoom.jpg.
  const aScopeBand = frame.overlays?.aScope ? Math.min(38, Math.floor(w / 5)) : 0;
  const tickEdgeX = x0 + w - (aScopeBand ? aScopeBand + 2 : 0);
  const ticks=projectFcvDepthTicks(frame,{height:h,
    top:62,bottom:12,units:settings.units,axis});
  for(let i=0;i<ticks.length-1;i++){
    const yA=ticks[i].y,yB=ticks[i+1].y;
    for(let s=1;s<=4;s++){
      const subY=y0+Math.round(yA+(yB-yA)*(s/5));
      ctx.fillStyle=lcdRgb(contrast.background);
      ctx.fillRect(tickEdgeX-5,subY-1,5,3);
      ctx.fillStyle=lcdRgb(contrast.foreground);
      ctx.fillRect(tickEdgeX-4,subY,4,1);
    }
  }
  for(const tick of ticks){
    const labelX=tickEdgeX-48,labelY=y0+tick.y+3;
    ctx.fillStyle=lcdRgb(contrast.background);
    ctx.fillRect(tickEdgeX-9,y0+tick.y-1,9,3);
    if(typeof ctx.strokeText==="function"){
      ctx.lineWidth=3;
      ctx.lineJoin="round";
      ctx.strokeStyle=lcdRgb(contrast.background);
      ctx.strokeText(tick.label,labelX,labelY);
    }
    ctx.fillStyle=lcdRgb(contrast.foreground);
    ctx.fillText(tick.label,labelX,labelY);
    ctx.fillRect(tickEdgeX-8,y0+tick.y,8,1.5);
  }
}

function sounderFrame(observation, state, frequencyKhz, zoom = false) {
  const key = frequencyKhz + (zoom ? "-zoom" : "-regular");
  const previous=frozenFrames.get(key);
  if(previous && previous.sourceTick===observation.simTick &&
     previous._stateSettingsRef===state.settings &&
     previous._rangeMode===state.rangeMode &&
     previous._rangeIndex===state.rangeIndex &&
     previous._gainMode===state.gainMode &&
     previous._manualGain===state.manualGain &&
     previous._autoGainOffset===state.autoGainOffset &&
     previous._vrmDepthM===state.vrmDepthM &&
     previous._mode===state.mode){
    return previous;
  }
  const seabedProvenance=cachedSeabedProvenance?.simTick===observation.simTick &&
    cachedSeabedProvenance?.columns===observation.columns
    ?cachedSeabedProvenance:null;
  const seabedSourceIdentity=cachedSeabedSourceIdentity?.simTick===observation.simTick &&
    cachedSeabedSourceIdentity?.columns===observation.columns
    ?cachedSeabedSourceIdentity:null;
  const projected = zoom
    ? projectFcvZoom(observation, state,
      {frequencyKhz,seabedProvenance,seabedSourceIdentity,
        displayContract:"P23_LOWER_BOTTOM"})
    : projectFcvEcho(observation, state, {frequencyKhz});
  const candidate={...projected,bottomDepthM:observation.bottomDepthM,
    columnBottoms:seabedProvenance?.columnBottoms??null};
  const frame = advanceFcvPictureHistory(previous, candidate,
    state, observation.simTick);
  // Stop freezes the display provenance as well as its source pixels; the
  // world/observation is free to continue without moving the stopped image.
  if(previous && state.settings.pictureAdvance==="Stop" &&
    previous.projectionKey===frame.projectionKey &&
    previous.frequencyKhz===frame.frequencyKhz &&
    previous.rangeM===frame.rangeM){
    frame.bottomDepthM=previous.bottomDepthM;
    frame.columnBottoms=previous.columnBottoms??null;
    frame.rasterEpoch=previous.rasterEpoch??previous.sourceTick;
  }else{
    frame.rasterEpoch=observation.simTick;
  }
  frame._stateSettingsRef=state.settings;
  frame._rangeMode=state.rangeMode;
  frame._rangeIndex=state.rangeIndex;
  frame._gainMode=state.gainMode;
  frame._manualGain=state.manualGain;
  frame._autoGainOffset=state.autoGainOffset;
  frame._vrmDepthM=state.vrmDepthM;
  frame._mode=state.mode;
  frozenFrames.set(key, frame);
  return frame;
}

function drawWhiteLineOverlay(frame, x0, sonarTop, w, sonarH, bottomDepthM, whiteLineMode = "On") {
  const isEdge = whiteLineMode === "Edge";
  const clampLineY = fraction => Math.min(sonarTop + sonarH - 3,
    Math.max(sonarTop, Math.round(sonarTop + fraction * sonarH) - 1));
  if (frame.zoomMode === "Bottom Lock") {
    const flatY = Math.max(sonarTop, sonarTop + sonarH - 6);
    if (isEdge) {
      ctx.fillStyle = "#3a0b0d";
      ctx.fillRect(x0, flatY - 1, w, 1.5);
    }
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(x0, flatY + (isEdge ? 1 : 0), w, 2.5);
    return;
  }
  const liveProvenance = cachedSeabedProvenance?.simTick === frame.sourceTick &&
    cachedSeabedProvenance?.columns === frame.columns &&
    frame.pictureAdvance !== "Stop"
    ? cachedSeabedProvenance.columnBottoms
    : null;
  const columnBottoms = Array.isArray(frame.columnBottoms) &&
    frame.columnBottoms.length === frame.columns
    ? frame.columnBottoms
    : liveProvenance;
  if (columnBottoms) {
    const cols = frame.columns;
    const points = [];
    for (let col = 0; col < cols; col++) {
      const sample = columnBottoms[col];
      if (sample?.present !== true || !Number.isFinite(sample.depthM)) continue;
      const fraction = depthFractionOnFcvFrame(frame, sample.depthM);
      if (fraction < 0 || fraction > 1) continue;
      const cx0 = x0 + Math.floor(col * w / cols);
      const cx1 = x0 + Math.floor((col + 1) * w / cols);
      const yLine = clampLineY(fraction);
      points.push({x: (cx0 + cx1) * 0.5, y: yLine});
      if (isEdge) {
        ctx.fillStyle = "#3a0b0d";
        ctx.fillRect(cx0, yLine - 1, Math.max(1, cx1 - cx0), 1.5);
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(cx0, yLine + 1, Math.max(1, cx1 - cx0), 2.5);
      } else {
        ctx.fillStyle = "#f7ffff";
        ctx.fillRect(cx0, yLine, Math.max(1, cx1 - cx0), 3);
      }
    }
    if (points.length >= 2 && typeof ctx.beginPath === "function") {
      ctx.save?.();
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      if (isEdge) {
        ctx.strokeStyle = "#3a0b0d";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        points.forEach((p, idx) => idx === 0 ? ctx.moveTo(p.x, p.y - 0.5) : ctx.lineTo(p.x, p.y - 0.5));
        ctx.stroke();
      }
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      points.forEach((p, idx) => idx === 0
        ? ctx.moveTo(p.x, p.y + (isEdge ? 1.5 : 0.5))
        : ctx.lineTo(p.x, p.y + (isEdge ? 1.5 : 0.5)));
      ctx.stroke();
      ctx.restore?.();
    }
    return;
  }
  const fraction = depthFractionOnFcvFrame(frame, bottomDepthM);
  if (fraction >= 0 && fraction <= 1) {
    const yLine = clampLineY(fraction);
    if (isEdge) {
      ctx.fillStyle = "#3a0b0d";
      ctx.fillRect(x0, yLine - 1, w, 1.5);
    }
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(x0, yLine + (isEdge ? 1 : 0), w, isEdge ? 2.5 : 3);
  }
}

function drawShiftIndicator(frame, x0, sonarTop, w) {
  const state = session.deviceState;
  if (!state || state.rangeMode !== "manual" || frame?.zoomMode ||
      ["NAV1", "NAV2"].includes(state.mode) ||
      (state.mode === "DUAL" && x0 === 0)) return;
  const rawShift = Number(state.settings?.shift ?? 0);
  if (!Number.isFinite(rawShift) || rawShift === 0) return;
  const converted = convertFcvDepth(rawShift, state.settings?.units ?? "Metric");
  if (!Number.isFinite(converted.value)) return;
  const shiftText = converted.value.toFixed(1);
  const contrast = getFcvLcdContrastTheme(state.settings);
  const posX = x0 + Math.round(w * (w < 300 ? 0.24 : 0.58));
  const posY = sonarTop + 14;
  ctx.font = "bold 13px Consolas, monospace";
  if (typeof ctx.strokeText === "function") {
    ctx.lineWidth = 3;
    ctx.lineJoin = "round";
    ctx.strokeStyle = lcdRgb(contrast.background);
    ctx.strokeText(shiftText, posX, posY);
  }
  ctx.fillStyle = lcdRgb(contrast.foreground);
  ctx.fillText(shiftText, posX, posY);
}

function drawZoomWindowMarker(marker, paneX, width, sonarTop, sonarH, strokeColor) {
  if(!marker)return;
  ctx.strokeStyle=strokeColor;
  ctx.lineWidth=2;
  ctx.setLineDash([4,4]);
  for(const fraction of [marker.topFraction,marker.bottomFraction]){
    const y=Math.round(sonarTop+fraction*sonarH);
    ctx.beginPath();ctx.moveTo(paneX+6,y);
    ctx.lineTo(width-6,y);ctx.stroke();
  }
  ctx.setLineDash([]);
}

function drawSourceGradedOverlays(frame, x0, y0, w, h, bottomDepthM) {
  const settings = session.deviceState?.settings ?? {};
  const vi = settings.language === "Tieng Viet";
  const contrast = getFcvLcdContrastTheme(settings);
  const palette = typeof getFcvDisplayPalette === "function" ? getFcvDisplayPalette(settings) : null;
  const lightPalette = settings.palette === "White" || settings.palette === "Light Blue";
  const sonarTop=y0+62;
  const sonarH=Math.max(1,h-74);
  const zone=projectFcvBottomZone(frame,bottomDepthM,
    frame.overlays?.bottomZone??"Standard");
  if(zone){
    const zoneTop=sonarTop+zone.topFraction*sonarH;
    const zoneHeight=(zone.bottomFraction-zone.topFraction)*sonarH;
    ctx.fillStyle="#7adab522";
    ctx.fillRect(x0,zoneTop,w,zoneHeight);
    ctx.strokeStyle="#8dd4ac77";
    ctx.strokeRect(x0+0.5,zoneTop,w-1,Math.max(1,zoneHeight));
  }
  const whiteLineMode=frame.overlays?.whiteLineMode??
    settings.whiteLine??"Off";
  if (frame.overlays?.whiteLine || whiteLineMode==="On" || whiteLineMode==="Edge") {
    drawWhiteLineOverlay(frame,x0,sonarTop,w,sonarH,bottomDepthM,
      whiteLineMode==="Edge"?"Edge":"On");
  }
  drawShiftIndicator(frame,x0,sonarTop,w);
  if (frame.overlays?.aScope) {
    const scope=projectFcvAScope(frame);
    const band = Math.min(38, Math.floor(w / 5));
    const sx = x0 + w - band;
    ctx.fillStyle = lightPalette ? "rgba(232, 239, 248, 0.92)" : "rgba(5, 22, 46, 0.92)";
    ctx.fillRect(sx, sonarTop, band, sonarH);
    ctx.strokeStyle = lightPalette ? "#2a4c78" : "#62a3d9";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(sx + 0.5, sonarTop);
    ctx.lineTo(sx + 0.5, sonarTop + sonarH);
    ctx.stroke();
    const midX = sx + band * 0.5;
    for (let y = 0; y < frame.rows; y += 2) {
      const raw = scope[y];
      if (raw < 12) continue;
      const strength = raw / 255;
      const halfW = Math.max(1, strength * (band * 0.45));
      const py = sonarTop + (y / Math.max(1, frame.rows - 1)) * sonarH;
      ctx.fillStyle = palette
        ? lcdRgb(palette[Math.min(palette.length - 1, Math.max(1, Math.round(strength * (palette.length - 1))))])
        : "#f3be72";
      ctx.fillRect(midX - halfW, py, halfW * 2, 2);
      if (frame.overlays.aScopeMode === "Peak") {
        ctx.fillStyle = lightPalette ? "#b81d1d" : "#ffe08a";
        ctx.fillRect(midX - halfW - 1, py, 1.5, 2);
        ctx.fillRect(midX + halfW, py, 1.5, 2);
      }
    }
  }
  if (frame.overlays?.bottomDiscrimination) {
    const bottom=projectFcvBottomDiscrimination(frame);
    const panelW=Math.max(85,w-14);
    const panelX=x0+7;
    const panelTop=y0+h-109;
    const bdLabelsVi={Mud:"Bun",Sand:"Cat",Gravel:"Soi",Rock:"Da"};
    const modeVi=bottom?.mode==="Probability"?"Xac suat":bottom?.mode==="Graphic"?"Do hoa":(bottom?.mode??"");
    ctx.fillStyle="#06192fe6";
    ctx.fillRect(panelX,panelTop,panelW,96);
    ctx.strokeStyle="#4d79a8";
    ctx.lineWidth=1;
    ctx.strokeRect(panelX+0.5,panelTop+0.5,panelW-1,95);
    ctx.fillStyle="#e9f2bb";
    ctx.font="bold 11px Consolas, monospace";
    ctx.fillText((vi?"LOAI DAY ":"BOTTOM TYPE ")+(vi?modeVi:(bottom?.mode??"")),
      panelX+7,panelTop+15,panelW-14);
    if(bottom?.status==="SYNTHETIC_ONLY"){
      const tones=["#6d7e79","#d9c582","#90948e","#c87a4e"];
      if(bottom.mode==="Probability"){
        const labelW=50,pctW=30;
        const barX=panelX+labelW+6;
        const barWidth=Math.max(20,panelW-labelW-pctW-18);
        bottom.values.forEach((entry,i)=>{
          const yy=panelTop+30+i*15;
          const lbl=vi?(bdLabelsVi[entry.label]??entry.label):entry.label;
          ctx.fillStyle="#e8edf3";
          ctx.font="10px Consolas, monospace";
          ctx.fillText(lbl,panelX+7,yy+3,labelW);
          ctx.fillStyle="#122b45";
          ctx.fillRect(barX,yy-7,barWidth,9);
          ctx.fillStyle=tones[i];
          ctx.fillRect(barX,yy-7,Math.max(2,barWidth*entry.weight),9);
          ctx.fillStyle="#e8edf3";
          ctx.textAlign="right";
          ctx.fillText((entry.weight*100).toFixed(0)+"%",panelX+panelW-6,yy+2);
          ctx.textAlign="left";
        });
      }else{
        // Scrolling 16-column historical seabed strip advancing with simTick from real scenario geology
        const stripX=panelX+8,stripY=panelTop+24,stripW=panelW-16,stripH=34;
        const cols=16,colW=stripW/cols;
        const tickOffset=session.worldState?.simTick??0;
        const typeIndex={Mud:0,Sand:1,Gravel:2,Rock:3};
        const hasDynamicGeology=typeof bottomClassificationAt==="function" &&
          typeof scenario==="object" && scenario!==null;
        for(let c=0;c<cols;c++){
          let idx;
          if(hasDynamicGeology && Array.isArray(scenario.dynamicBottomZones)){
            const sampleTime=tickOffset-(cols-1-c)*4;
            const clsObj=bottomClassificationAt(scenario,sampleTime)?.classes;
            let best="Rock",bestW=-1;
            if(clsObj){
              for(const k of ["Mud","Sand","Gravel","Rock"]){
                if(Number.isFinite(clsObj[k]) && clsObj[k]>bestW){bestW=clsObj[k];best=k;}
              }
            }
            idx=typeIndex[best]??3;
          }else if(hasDynamicGeology && bottom.dominantType && typeIndex[bottom.dominantType]!==undefined){
            idx=typeIndex[bottom.dominantType];
          }else{
            const phase=(c+tickOffset)%12;
            idx=phase<7?3:phase<10?2:phase<11?1:0;
          }
          const cx=stripX+c*colW;
          ctx.fillStyle=tones[idx];
          ctx.fillRect(cx,stripY,Math.ceil(colW),stripH);
          ctx.fillStyle="rgba(6,25,47,0.28)";
          ctx.fillRect(cx,stripY,1,stripH);
          if(idx===3){
            ctx.fillStyle="rgba(255,244,218,0.45)";
            ctx.fillRect(cx+2,stripY+6+((c*7)%16),3,3);
          }
        }
        ctx.strokeStyle="#9cb9d4";
        ctx.strokeRect(stripX+0.5,stripY+0.5,stripW-1,stripH-1);
        const domLbl=vi?(bdLabelsVi[bottom.dominantType]??bottom.dominantType):bottom.dominantType;
        ctx.fillStyle="#e9f2bb";
        ctx.font="bold 10px Consolas, monospace";
        ctx.fillText((vi?"DAY: ":"CLASS: ")+domLbl,panelX+8,panelTop+76,panelW-16);
      }
    }else{
      ctx.fillStyle="#d9e2e9";
      ctx.font="11px Consolas, monospace";
      ctx.fillText(vi?"CHUA CO DU LIEU DAY":"NO CLASSIFICATION DATA",panelX+8,panelTop+49,panelW-16);
    }
  }
  if (frame.overlays?.accuFish) {
    // Place badge cleanly near top-left below header, never colliding with bottom depth digits
    const badgeX = x0 + (settings.colorBar === "On" ? 18 : 9);
    const badgeY = y0 + (frame.overlays?.rezBoost ? 78 : 64);
    ctx.font = "bold 11px Consolas, monospace";
    const badgeText = vi ? "CO CA" : "FISH SIZE";
    if (typeof ctx.strokeText === "function") {
      ctx.lineWidth = 3;
      ctx.strokeStyle = lcdRgb(contrast.background);
      ctx.strokeText(badgeText, badgeX, badgeY);
    }
    ctx.fillStyle = lightPalette ? "#0d36a8" : "#d4f1a8";
    ctx.fillText(badgeText, badgeX, badgeY);
    if(frame.overlays.fishSymbol!=="Off"){
      const large=frame.overlays.fishSize==="Large";
      for(const fish of frame.syntheticFish??[]){
        const xx=Math.max(x0+18,Math.min(x0+w-22,x0+fish.xFraction*w));
        const yy=Math.max(sonarTop+22,Math.min(sonarTop+sonarH-18,sonarTop+fish.yFraction*sonarH));
        const sz=large?8:6;
        if(frame.overlays.fishSymbol==="Circle"){
          ctx.beginPath();
          ctx.arc(xx,yy,sz,0,Math.PI*2);
          ctx.fillStyle="#54b4ff";
          ctx.fill();
          ctx.lineWidth=1.6;
          ctx.strokeStyle="#071e3d";
          ctx.stroke();
        }else{
          // Authentic zoom2.jpg-inspired stylized blue fish silhouette with dark outline
          ctx.save?.();
          ctx.beginPath();
          ctx.ellipse(xx,yy,sz*1.45,sz*0.85,0,0,Math.PI*2);
          ctx.fillStyle="#54b4ff";
          ctx.fill();
          ctx.lineWidth=1.6;
          ctx.strokeStyle="#071e3d";
          ctx.stroke();
          // Forked tail fin to the right
          ctx.beginPath();
          ctx.moveTo(xx+sz*1.2,yy);
          ctx.lineTo(xx+sz*2.15,yy-sz*0.8);
          ctx.lineTo(xx+sz*2.15,yy+sz*0.8);
          ctx.closePath();
          ctx.fillStyle="#54b4ff";
          ctx.fill();
          ctx.stroke();
          // Crisp eye dot
          ctx.fillStyle="#071e3d";
          ctx.fillRect(xx-sz*0.7,yy-sz*0.25,2,2);
          ctx.restore?.();
        }
        // High-contrast crimson-red fish size number above fish icon (matches zoom2.jpg on White & Blue)
        const sizeLabel = formatFcvFishSize(fish.sizeCm, settings.fishSizeUnit);
        ctx.font="bold 11px Consolas, monospace";
        const tx = Math.max(x0+6, Math.min(x0+w-52, xx - sz));
        const ty = Math.max(sonarTop+13, yy - sz - 3);
        if (typeof ctx.strokeText === "function") {
          ctx.lineWidth = 3;
          ctx.lineJoin = "round";
          ctx.strokeStyle = lightPalette ? "#ffffff" : "#040c18";
          ctx.strokeText(sizeLabel, tx, ty);
        }
        ctx.fillStyle = lightPalette ? "#c81818" : "#ff6b6b";
        ctx.fillText(sizeLabel, tx, ty);
      }
    }
  }
  if (frame.overlays?.rezBoost) {
    const rbX = x0 + (settings.colorBar === "On" ? 18 : 9);
    ctx.font = "bold 11px Consolas, monospace";
    if (typeof ctx.strokeText === "function") {
      ctx.lineWidth = 3;
      ctx.strokeStyle = lcdRgb(contrast.background);
      ctx.strokeText("REZBOOST", rbX, y0 + 62);
    }
    ctx.fillStyle = lightPalette ? "#9a4b00" : "#f8d290";
    ctx.fillText("REZBOOST", rbX, y0 + 62);
  }
  return Boolean(frame.overlays?.bottomDiscrimination);
}

function drawSupplementaryDisplay(state,simTick,width,height){
  // All values are typed instructor/synthetic projections, never live feeds.
  const vi=isVietnameseFcv(state);
  const {tempGraph,navData}=projectFcvDisplayWidgets(state,
    state.navigationObservation,simTick);
  if(navData){
    const x=width-217,y=145;
    ctx.fillStyle="#071b32e0";
    ctx.fillRect(x,y,208,navData.boxes.length*28+22);
    ctx.fillStyle="#fed996";
    ctx.font="bold 11px Consolas, monospace";
    ctx.fillText(vi?"DU LIEU H.HAI":"NAV DATA",x+7,y+15);
    ctx.font="11px Consolas, monospace";
    for(const [i,box] of navData.boxes.entries()){
      const label=vi?localizeFcvNavLabel(box.label,state.settings):box.label;
      ctx.fillStyle="#b2d5e4";
      ctx.fillText(label+": "+displayOnlySyntheticValue(box.value),
        x+7,y+35+i*28,194);
    }
  }
  if(tempGraph){
    // Place clearly below top status/alarm band and well above bottom depth digits & BD strip.
    const x=state.settings.colorBar==="On"?18:12;
    const y=Math.min(Math.max(114,Math.round(height*0.18)),height-220);
    const w=176,h=84;
    ctx.fillStyle="#06182cdc";
    ctx.fillRect(x,y,w,h);
    ctx.fillStyle="#c6ebf0";
    ctx.font="11px Consolas, monospace";
    if(tempGraph.status!=="SYNTHETIC_DATA"){
      ctx.fillText(vi?"DO THI NHIET · --":"TEMP GRAPH · NO DATA",x+8,y+20);
    }else{
      ctx.fillText((vi?"NHIET DO ":"TEMP ")+formatFcvTemperature(tempGraph.currentC,
        state.settings.tempUnit),x+8,y+17);
      ctx.strokeStyle="#ffda89";
      ctx.lineWidth=2;
      ctx.beginPath();
      tempGraph.samples.forEach((sample,i)=>{
        const xx=x+8+i/(tempGraph.samples.length-1)*(w-17);
        const yy=y+51-(sample-tempGraph.currentC)/
          tempGraph.scaleSpanC*44;
        if(i===0)ctx.moveTo(xx,yy);else ctx.lineTo(xx,yy);
      });
      ctx.stroke();
    }
  }
  // Instructor-triggered battery fault has no verified FCV display oracle;
  // the external D15 fault panel retains the cue instead.
}

function renderScreen() {
  const state = session.deviceState;
  const alarmPresentation=projectFcvAlarmPresentation(state);
  const {width, height} = canvas;
  const sonarTop=62;
  const sonarH=Math.max(1,height-74);
  // Only a panel actually painted from a capability-eligible frame may lift
  // the depth label. A saved BDS preference alone is not an active panel.
  let bottomDiscPainted=false;
  const drawOverlays=(...args)=>{
    bottomDiscPainted=drawSourceGradedOverlays(...args)||bottomDiscPainted;
  };
  const depthIndicator=$("depth-display").parentElement;
  depthIndicator.dataset.view=state.mode;
  depthIndicator.style.setProperty("--depth-bottom","10px");
  depthIndicator.style.removeProperty("--dual-depth-anchor");
  const sonarAvailable=shouldRenderFcvSonar(state);
  const contrast=getFcvLcdContrastTheme(state.settings);
  const lightPalette=contrast.background[0]>200 && contrast.background[1]>200;
  // Original presentation approximation: brightness changes LCD pixels and
  // overlays only, never the synthetic sonar observation or replay inputs.
  const presentation=projectFcvLcdPresentation(state);
  const {luminance,testPattern}=presentation;
  $("lcd").style.filter = "brightness("+luminance+")";
  const keyBacklight = state.power === "off"
    ? 0.78
    : Math.max(0.45, Math.min(1.05, 0.35 + luminance * 0.68));
  $("lcd").closest?.(".device-frame")?.style?.setProperty("--fcv-key-backlight", keyBacklight.toFixed(2));
  $("lcd").style.setProperty("--fcv-lcd-foreground",lcdRgb(contrast.foreground));
  $("lcd").style.setProperty("--fcv-lcd-shadow",lcdRgb(contrast.shadow));
  $("lcd").style.setProperty("--fcv-depth-halo",lightPalette?"#ffffff":"#040c18");
  $("lcd").style.setProperty("--fcv-lcd-header-bg",
    "linear-gradient(180deg, #0d36a8 0%, #164bd1 55%, #09257a 100%)");
  $("lcd").style.setProperty("--fcv-lcd-header-border","#d8e6ff");
  ctx.fillStyle = lcdRgb(contrast.background);
  ctx.fillRect(0, 0, width, height);
  $("off-screen").hidden = state.power !== "off";
  const screenTopEl=$("screen-top");
  delete screenTopEl.dataset.scope;
  screenTopEl.hidden=Boolean(testPattern);
  // Reset the independently painted DEMO element BEFORE the LCD Test early
  // return, otherwise its previous frame could cover the solid test pixels.
  $("demo-indicator").hidden=state.power!=="on" || !state.demoOn ||
    Boolean(testPattern);
  $("depth-display").parentElement.hidden = state.power !== "on" || Boolean(testPattern);
  $("depth-display").parentElement.dataset.size=state.settings.depthSize??"Medium";
  const testStatus=$("lcd-test-status");
  testStatus.hidden=!testPattern;
  const testMessage=testPattern?"LCD TEST · SIMULATED · "+testPattern.name+
    ". TrackPad đổi màu; MENU/ESC trở lại. Mẫu màu lớp học, không phải phép kiểm tra phần cứng.":"";
  if(testStatus.textContent!==testMessage)testStatus.textContent=testMessage;
  canvas.setAttribute("aria-label",testPattern?"LCD TEST · SIMULATED · "+testPattern.name:
    "Ảnh hồi âm minh họa theo dữ liệu mô phỏng");
  if(testPattern){
    // Use our declared diagnostic sequence, not the live sonar background.
    // Keep instructions outside the LCD so every test pixel is unobstructed.
    ctx.fillStyle=lcdRgb(testPattern.rgb);
    ctx.fillRect(0,0,width,height);
    $("vrm-indicator").hidden=true;
    screenTopEl.textContent="LCD TEST · SIMULATED · "+testPattern.name;
    renderDialog();
    return;
  }
  const vrmEligible=state.power==="on" && sonarAvailable && state.vrmVisible &&
    !["NAV1","NAV2"].includes(state.mode);
  let vrmFraction=null;
  if(vrmEligible){
    const range=effectiveRangeM(currentObservation(),state);
    const start=state.rangeMode==="manual"?Number(state.settings.shift??0):0;
    vrmFraction=depthFractionOnFcvFrame({rangeM:range,startDepthM:start},
      state.vrmDepthM);
  }
  const vrmShown=vrmEligible && vrmFraction>=0 && vrmFraction<=1;
  $("vrm-indicator").hidden = !vrmShown;
  if (vrmShown) {
    $("vrm-indicator").textContent = "VRM " +
      formatFcvDepth(state.vrmDepthM,state.settings.units);
    const vrmPct=((sonarTop+vrmFraction*sonarH)/height)*100;
    $("vrm-indicator").style.top = Math.max(8,Math.min(96,vrmPct)) + "%";
  }
  const viScreen = isVietnameseFcv(state);
  const noSonarText = viScreen ? "KHONG CO TIN HIEU DO SAU" : "NO SONAR DATA";
  if (state.power === "booting") {
    // Classic FURUNO dark-navy startup splash stays crisp on every palette (including White).
    ctx.fillStyle = "#051633";
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = "#ffffff";
    ctx.textAlign = "center";
    ctx.font = "bold 20px Consolas, monospace";
    ctx.fillText("FURUNO", width / 2, height / 2 - 58);
    ctx.font = "bold 36px Consolas, monospace";
    ctx.fillText("FCV-588", width / 2, height / 2 - 16);
    ctx.fillStyle = "#b8d5e8";
    ctx.font = "18px Consolas, monospace";
    const step = Math.max(0, Math.min(4, Number(state.bootElapsed) || 0));
    ctx.fillText((viScreen ? "DANG KHOI DONG ... " : "INITIALIZING ... ") + step + "/4", width / 2, height / 2 + 26);
    const barW = 200, barH = 10, barX = (width - barW) / 2, barY = height / 2 + 46;
    ctx.strokeStyle = "#4d86c6";
    ctx.lineWidth = 1.5;
    ctx.strokeRect(barX, barY, barW, barH);
    ctx.fillStyle = "#3ca4f2";
    ctx.fillRect(barX + 2, barY + 2, Math.round((barW - 4) * (step / 4)), barH - 4);
    ctx.textAlign = "left";
  }
  if (state.power === "on") {
    const o = currentObservation();
    const layout=planFcvScreenLayout(state,{width,height});
    const depthReadout=planFcvDepthReadout(state,layout,{width,height});
    const splitDividerX=depthReadout.kind==="dual-divider"
      ?depthReadout.anchorX
      :state.mode?.includes("ZOOM")
        ?layout.panes?.normal?.x
        :null;
    if(Number.isFinite(splitDividerX) && splitDividerX>0 && splitDividerX<width)
      depthIndicator.style.setProperty("--dual-depth-anchor",
        (splitDividerX/width*100)+"%");
    if (["NAV1", "NAV2"].includes(state.mode)) {
      const rawInput = state.trainingFixture.navigation === true
        ? state.navigationObservation : null;
      const calibratedNav=projectFcvCalibratedReadings(state.settings,{
        ...(rawInput??{}),sourceClass:"SYNTHETIC_FIXTURE",
        bottomDepthM:sonarAvailable?o.bottomDepthM:null,
      });
      const input=rawInput?{
        ...rawInput,
        speedKn:Number.isFinite(rawInput.speedKn)&&rawInput.speedKn>=0
          ?calibratedNav.speedKn:rawInput.speedKn,
        temperatureC:Number.isFinite(rawInput.temperatureC)
          ?calibratedNav.temperatureC:rawInput.temperatureC,
      }:null;
      const nav = projectFcvManualNavBoxes({
        mode:state.mode,sample:input,navState:state.navigation,
        settings:{...state.settings,draft:"0",tempAdjust:"0",speedAdjust:"0"},
        sonarDepthM:sonarAvailable?calibratedNav.depthM:null,
        simTick:session.worldState.simTick,staleAfterTicks:10,
        units:state.settings.units,
        tempUnit:state.settings.tempUnit,speedUnit:state.settings.speedUnit,
        distanceUnit:state.settings.distanceUnit,
      });
      const navPane=layout.panes.nav;
      const sounderPane=layout.panes.sonar;
      // NAV left pane is owned only by the configured selectable boxes.
      // Never invent a global DEPTH fallback when DEPTH was not selected.
      depthIndicator.hidden=!shouldShowFcvGlobalDepth(state.mode,nav.boxes);
      if(sonarAvailable){
        const navFreqKhz=state.mode==="NAV2"?200:50;
        const normal=sounderFrame(o,state,navFreqKhz);
        drawChannel(normal,sounderPane.x,0,sounderPane.width,height,{colorDepth:colorDepthOverride});
        drawOverlays(normal,sounderPane.x,0,
          sounderPane.width,height,normal.bottomDepthM);
      }else{
        ctx.fillStyle=lcdRgb(contrast.background);
        ctx.fillRect(sounderPane.x,0,sounderPane.width,height);
        ctx.fillStyle=lcdRgb(contrast.foreground);
        ctx.font="12px Consolas, monospace";
        ctx.fillText(noSonarText,sounderPane.x+6,height/2,
          sounderPane.width-12);
      }
      ctx.fillStyle=lcdRgb(contrast.navPanel);
      ctx.fillRect(navPane.x,0,navPane.width,height);
      const navRows=planFcvNavRows(nav.boxes.map(box=>({
        ...box,
        label:canonicalNavBoxLabel(box.label),
        value:formatFcvNavBoxForLcd(box,state.settings),
      })),navPane).map((r,idx)=>({
        ...r,
        label:localizeFcvNavLabel(nav.boxes[idx]?.label??r.label,state.settings),
      }));
      for(const row of navRows){
        ctx.fillStyle=lcdRgb(contrast.secondary);
        ctx.font="bold "+row.labelFontPx+"px Consolas, monospace";
        ctx.fillText(row.label,row.labelX,row.labelY,row.width-32);
        ctx.fillStyle=lcdRgb(contrast.navValue);
        const fontPx=row.kind==="depth"
          ?Math.min(Math.round(row.height*0.56),92)
          :row.kind==="numeric"
            ?Math.min(Math.round(row.height*0.44),62)
            :Math.max(row.valueFontPx,22);
        ctx.font="900 "+fontPx+"px \"Arial Narrow\", Consolas, monospace";
        if(row.kind==="position"){
          const startY=row.y+Math.max(54,Math.round(row.height*0.44));
          const lineStep=Math.max(row.valueLineHeight,Math.round(fontPx*1.45));
          row.valueLines.forEach((line,index)=>ctx.fillText(line,row.valueX+8,
            startY+index*lineStep,row.width-28));
        }else{
          const baselineY=row.y+Math.min(row.height-14,
            Math.max(row.valueY,Math.round(row.height*0.82)));
          const line=row.valueLines[0]??"";
          const unitMatch=/^(.+?)\s+(m|ft|fm|kn|kt|km\/h|mph|°C|°F|nm|km|sm|hPa)$/i.exec(line);
          if(unitMatch && typeof ctx.measureText==="function"){
            const numPart=unitMatch[1],unitPart=unitMatch[2];
            const valX=row.kind==="depth"?row.valueX+24:row.valueX+34;
            ctx.fillText(numPart,valX,baselineY,row.width-64);
            const numW=ctx.measureText(numPart).width;
            ctx.font="bold "+Math.max(15,Math.round(fontPx*0.32))+"px Consolas, monospace";
            ctx.fillText(unitPart,Math.min(row.x+row.width-36,valX+numW+5),baselineY);
          }else{
            ctx.fillText(line,row.valueX+16,baselineY,row.width-32);
          }
        }
        if(row.separatorY!==null){
          ctx.fillStyle=lcdRgb(contrast.secondary);
          ctx.fillRect(row.x+4,row.separatorY-1,row.width-8,1.5);
        }
      }
      // Source freshness and synthetic provenance are described outside LCD.
      ctx.fillStyle=lcdRgb(contrast.foreground);
      ctx.fillRect(navPane.width-1,0,2,height);
    } else if (!sonarAvailable) {
      ctx.fillStyle=lcdRgb(contrast.background);
      ctx.fillRect(0,0,width,height);
      ctx.fillStyle=lcdRgb(contrast.foreground);
      ctx.textAlign="center";
      ctx.font="bold 24px Consolas, monospace";
      ctx.fillText(noSonarText,width/2,height/2-18);
      ctx.textAlign="left";
    } else if (state.mode === "DUAL") {
      const lf = sounderFrame(o,state,50);
      const hf = sounderFrame(o,state,200);
      const leftWidth=layout.panes.lf.width;
      drawChannel(lf,0,0,leftWidth,height,{colorDepth:colorDepthOverride});
      drawChannel(hf,leftWidth,0,width-leftWidth,height,{colorDepth:colorDepthOverride});
      drawOverlays(lf,0,0,leftWidth,height,lf.bottomDepthM);
      drawOverlays(hf,leftWidth,0,width-leftWidth,height,hf.bottomDepthM);
      ctx.fillStyle = lcdRgb(contrast.foreground);
      ctx.fillRect(leftWidth-1,0,2,height);
    } else {
      const frequencyKhz = state.mode.includes("HF") ? 200 : 50;
      const normal = sounderFrame(o,state,frequencyKhz);
      if (state.mode.includes("ZOOM")) {
        const zoom = sounderFrame(o,state,frequencyKhz,true);
        const leftWidth=layout.panes.zoom.width;
        // OME-23890-E §1.4.3: zoom LEFT, normal single-frequency RIGHT.
        drawChannel(zoom,layout.panes.zoom.x,0,leftWidth,height,{
          axis:zoom.zoomMode==="Bottom Lock"?"bottom-lock":"absolute",
          colorDepth:colorDepthOverride,
        });
        drawChannel(normal,layout.panes.normal.x,0,
          layout.panes.normal.width,height,{colorDepth:colorDepthOverride});
        drawOverlays(zoom,layout.panes.zoom.x,0,leftWidth,height,
          zoom.bottomDepthM);
        drawOverlays(normal,layout.panes.normal.x,0,
          layout.panes.normal.width,height,normal.bottomDepthM);
        const marker=projectFcvZoomWindowMarker(state,normal,zoom);
        drawZoomWindowMarker(marker,layout.panes.normal.x,width,sonarTop,
          sonarH,lcdRgb(contrast.navHeading));
        ctx.fillStyle=lcdRgb(contrast.foreground);
        ctx.fillRect(leftWidth-1,0,2,height);
      } else {
        drawChannel(normal,0,0,width,height,{colorDepth:colorDepthOverride});
        drawOverlays(normal,0,0,width,height,normal.bottomDepthM);
      }
    }
    if(!["NAV1","NAV2"].includes(state.mode))
      drawSupplementaryDisplay(state,session.worldState.simTick,width,height);
    const legend=projectFcvEchoLegend(state,{width,height,
      xOffset:layout.panes.sonar?.x??0,colorDepth:colorDepthOverride});
    if(legend && legend.bands.length){
      const firstBand=legend.bands[0];
      const lastBand=legend.bands[legend.bands.length-1];
      const barY=firstBand.y;
      const barH=(lastBand.y+lastBand.height)-barY;
      for(const band of legend.bands){
        ctx.fillStyle=lcdRgb(band.rgb);
        ctx.fillRect(band.x,band.y,band.width,Math.ceil(band.height));
      }
      ctx.strokeStyle=lightPalette?"#1e334a":"rgba(215, 236, 255, 0.78)";
      ctx.lineWidth=1;
      ctx.strokeRect(Math.floor(firstBand.x)-0.5,Math.floor(barY)-0.5,
        Math.ceil(firstBand.width)+1,Math.ceil(barH)+1);
    }
    depthIndicator.style.setProperty("--depth-bottom",bottomDiscPainted?"19%":"10px");
    if (vrmShown) {
      const y = Math.round(sonarTop + vrmFraction * sonarH);
      const vrmStartX = state.mode.includes("ZOOM") ? (layout.panes.normal?.x ?? 0) : 0;
      ctx.strokeStyle = lcdRgb(contrast.navHeading);
      ctx.lineWidth = 2;
      ctx.setLineDash([8, 6]);
      ctx.beginPath();
      ctx.moveTo(vrmStartX, y);
      ctx.lineTo(width, y);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (Date.now() < gainHudUntil && !state.overlay) {
      // Transient view-only on-LCD Gain/Auto-Offset indicator (never alters state or replay).
      const isAutoGain = state.gainMode !== "off";
      const valRatio = isAutoGain
        ? Math.max(0, Math.min(1, (Number(state.autoGainOffset ?? 0) + 5) / 10))
        : Math.max(0, Math.min(1, Number(state.manualGain ?? 5) / 10));
      const hudText = isAutoGain
        ? (viScreen ? "LOI TU DONG " : "AUTO GAIN ") + (state.autoGainOffset >= 0 ? "+" : "") + String(state.autoGainOffset ?? 0)
        : (viScreen ? "LOI THU CONG " : "MAN GAIN ") + Number(state.manualGain ?? 5).toFixed(1);
      const hudW = 196, hudH = 38;
      const hudX = Math.round((width - hudW) / 2);
      const hudY = Math.max(sonarTop + 36, Math.round(height * 0.56));
      ctx.fillStyle = lightPalette ? "rgba(246, 250, 255, 0.94)" : "rgba(6, 20, 42, 0.92)";
      ctx.fillRect(hudX, hudY, hudW, hudH);
      ctx.strokeStyle = lightPalette ? "#164bd1" : "#5da8ff";
      ctx.lineWidth = 1.5;
      ctx.strokeRect(hudX + 0.5, hudY + 0.5, hudW - 1, hudH - 1);
      ctx.fillStyle = lightPalette ? "#0a2048" : "#f2f8ff";
      ctx.font = "bold 11px Consolas, monospace";
      ctx.fillText(hudText, hudX + 9, hudY + 15, hudW - 18);
      const segCount = 10;
      const segGap = 3;
      const barInnerW = hudW - 18;
      const segW = Math.floor((barInnerW - segGap * (segCount - 1)) / segCount);
      const filledSegs = Math.round(valRatio * segCount);
      for (let i = 0; i < segCount; i++) {
        ctx.fillStyle = i < filledSegs
          ? (lightPalette ? "#1557c0" : "#52c4ff")
          : (lightPalette ? "#cbd7e6" : "#1c3654");
        ctx.fillRect(hudX + 9 + i * (segW + segGap), hudY + 22, segW, 9);
      }
    }
    const displayCalibrated=projectFcvCalibratedReadings(state.settings,
      sonarAvailable?{sourceClass:"SYNTHETIC_FIXTURE",
        bottomDepthM:o.bottomDepthM}:null);
    const depth=convertFcvDepth(displayCalibrated.depthM??null,state.settings.units);
    $("depth-display").textContent=sonarAvailable && depth.value!==null
      ? depth.value.toFixed(1):"--.-";
    $("depth-unit").textContent=depth.unit;
    if(alarmPresentation.activeIds.length){
      ctx.fillStyle="#921d28";
      ctx.fillRect(8,Math.min(height-60,80),width-16,26);
      ctx.fillStyle="#ffffff";
      ctx.font="bold 16px Consolas, monospace";
      const alarmLabels=viScreen
        ?alarmPresentation.activeIds.map(id=>
          id==="ARRIVAL"?"DEN DICH":id.replace(/^ALARM(\d+)$/,"BAO DONG $1"))
        :alarmPresentation.activeIds;
      const alarmSuffix=viScreen
        ?(alarmPresentation.audible?" DANG BAO":" DA TAT COI")
        :(alarmPresentation.audible?" ACTIVE":" ACK");
      ctx.fillText(alarmLabels.join(" / ")+alarmSuffix,15,Math.min(height-60,80)+19);
    }
    // Faults injected by the instructor have no verified OEM alarm-pixel
    // counterpart. Keep them in the D15 panel, not the device LCD.
  }
  const legacyHeaderText=projectFcvPhotoStatusHeader(state).text;
  const headerWidgets=state.power==="on"
    ?projectFcvDisplayWidgets(state,state.navigationObservation,session.worldState.simTick)
    :null;
  const headerBar=projectFcvAuthenticHeader(state,headerWidgets);
  if(!headerBar.visible){
    screenTopEl.replaceChildren();
    screenTopEl.hidden=true;
  }else{
    screenTopEl.hidden=false;
    if(headerBar.scope==="nav-sonar")screenTopEl.dataset.scope="nav-sonar";
    const leftSpan=document.createElement("span");
    leftSpan.className="screen-top-left";
    const rawLeftText = headerBar.leftText || legacyHeaderText;
    leftSpan.textContent = (viScreen && state.power === "booting" && rawLeftText === "STARTUP")
      ? "KHOI DONG"
      : rawLeftText;
    if(headerBar.rightText){
      const rightSpan=document.createElement("span");
      rightSpan.className="screen-top-right";
      rightSpan.textContent="   "+headerBar.rightText;
      screenTopEl.replaceChildren(leftSpan,rightSpan);
    }else{
      screenTopEl.replaceChildren(leftSpan);
    }
  }
  renderDialog();
}

function keepMenuSelectionVisible(content,selected){
  if(!selected)return;
  const itemRect=selected.getBoundingClientRect();
  const portRect=content.getBoundingClientRect();
  if(itemRect.bottom>portRect.bottom-6){
    content.scrollTop+=itemRect.bottom-portRect.bottom+9;
  }else if(itemRect.top<portRect.top+6){
    content.scrollTop-=portRect.top-itemRect.top+9;
  }
}

let previousGuidanceAnnouncementTitle=null;
function publishInstructorGuidance({title,summary="",help="",source=""}){
  // Only semantic D15 guidance titles may reach the assistive live region.
  // The visible current/help fields include countdowns updated on UI ticks.
  // Initial render stays silent; subsequent title changes announce once.
  const announcementTitle=title||"Hỗ trợ thao tác (bên ngoài máy)";
  const live=$("operator-guidance-announcement");
  if(previousGuidanceAnnouncementTitle===null){
    previousGuidanceAnnouncementTitle=announcementTitle;
  }else if(previousGuidanceAnnouncementTitle!==announcementTitle){
    previousGuidanceAnnouncementTitle=announcementTitle;
    if(live.textContent!==announcementTitle)live.textContent=announcementTitle;
  }
  const values={
    "operator-guidance-title":title||"Hỗ trợ thao tác (bên ngoài máy)",
    "operator-guidance-current":summary,
    "operator-guidance-help":help,
    "operator-guidance-source":source ||
      "PUBLIC_REFERENCE: toàn bộ dữ liệu tàu, sonar và nguồn nhận đều được giả lập."
  };
  // Avoid repeated live-region announcements on each simulated frame.
  for(const [id,value] of Object.entries(values)){
    const el=$(id);
    if(el.textContent!==value)el.textContent=value;
  }
  const active=session.deviceState.power==="on" &&
    Boolean(session.deviceState.overlay);
  const quickSurfaces=[
    ["operator-quick-guide","operator-quick-title","operator-quick-status"],
    ["operator-quick-guide-bottom","operator-quick-title-bottom",
      "operator-quick-status-bottom"]
  ];
  for(const [surface] of quickSurfaces)$(surface).hidden=!active;
  if(active){
    const brief=summary.replace(/\n/g," · ");
    const remaining=help.match(/Còn [\d.]+ s[^\n]*/)?.[0]??"";
    const compact=[brief,remaining].filter(Boolean).join(" · ");
    for(const [,titleId,statusId] of quickSurfaces){
      const titleText=title||"Hỗ trợ thao tác bên ngoài mặt máy";
      const statusText=compact||"Chi tiết thao tác ở bảng giảng viên.";
      if($(titleId).textContent!==titleText)$(titleId).textContent=titleText;
      if($(statusId).textContent!==statusText)$(statusId).textContent=statusText;
    }
  }
}

function publishSourceCue(state,simTick){
  const cue=projectFcvSourceCue(state,simTick);
  const element=$("source-cue");
  element.hidden=!cue.visible;
  element.dataset.sourceState=cue.status;
  // Keep the non-live status cue stable through world ticks, avoiding repeated
  // screen-reader announcements. Instructor guidance owns live descriptions.
  for(const [id,value] of [["source-cue-title",cue.title],
    ["source-cue-detail",cue.detail]]){
    if($(id).textContent!==value)$(id).textContent=value;
  }
}

let previousInstructorSourceRows=null;
function publishInstructorSourceMatrix(state,simTick){
  const projection=projectFcvInstructorSourceMatrix(state,simTick);
  // A read-only D15 explanation, never another device input or timer.
  // The first render is silent; meaningful changes get one off-device status
  // announcement, not continuous full-LCD or tick-dependent announcements.
  const transition=projectFcvInstructorSourceTransition(
    previousInstructorSourceRows,projection.rows);
  for(const entry of projection.rows){
    const id=entry.id.toLowerCase();
    const block=document.querySelector('[data-matrix-id="'+entry.id+'"]');
    if(block?.dataset.sourceState!==entry.status)
      block.dataset.sourceState=entry.status;
    for(const [suffix,value] of Object.entries({
      state:entry.statusText,summary:entry.summary,details:entry.details
    })){
      const label=$("source-matrix-"+id+"-"+suffix);
      if(label.textContent!==value)label.textContent=value;
    }
  }
  previousInstructorSourceRows=projection.rows;
  if(transition){
    // One DOM update per semantic change, even when the same status wording
    // recurs after a different intermediate state. No timers or focus moves.
    $("source-matrix-announcement").textContent=transition.text;
  }
}

let lastA11ySelectionKey=null;
function publishOperatorSelection(){
  const lcdOverlay=$("lcd-overlay");
  const selected=$("dialog-content").querySelector('[aria-current="true"]');
  const choice=$("lcd-menu-options").hidden?null:
    $("lcd-menu-options").querySelector('[aria-current="true"]');
  const cue=projectFcvSelectionAnnouncement({
    visible:!lcdOverlay.hidden,
    layout:lcdOverlay.dataset.layout,
    title:$("dialog-title").textContent,
    rowText:selected?.textContent??"",
    choiceText:choice?.textContent??"",
    disabled:selected?.getAttribute("aria-disabled")==="true"
  });
  if(!cue){
    if(lastA11ySelectionKey!==null){
      lastA11ySelectionKey=null;
      $("operator-selection-status").textContent="";
    }
    return;
  }
  if(lastA11ySelectionKey!==cue.key){
    lastA11ySelectionKey=cue.key;
    $("operator-selection-status").textContent=cue.text;
  }
}

function renderMainMenuChrome(projected,title,content){
  title.textContent=projected.category;
  const menuHeader=$("lcd-menu-header");
  if(menuHeader){
    menuHeader.textContent=projected.menuHeader??"Menu";
    menuHeader.hidden=false;
  }
  const categories=$("lcd-menu-categories");
  categories.replaceChildren(...projected.categories.map(item=>{
    const label=document.createElement("div");
    label.textContent=item.label;
    label.dataset.category=item.label;
    label.dataset.categoryKey=item.key??item.label;
    label.setAttribute("role","listitem");
    if(item.selected)label.setAttribute("aria-current","true");
    return label;
  }));
  const rows=projected.rows.map(item=>{
    const row=document.createElement("div");
    row.className="lcd-menu-row";
    const label=document.createElement("span");
    label.className="lcd-menu-label";
    label.textContent=(item.selected?"▶ ":"")+displayOnlySyntheticValue(item.label);
    const value=document.createElement("span");
    value.className="lcd-menu-value";
    value.textContent=item.valueText?": "+displayOnlySyntheticValue(item.valueText):"";
    row.replaceChildren(label,value);
    row.setAttribute("aria-label",displayOnlySyntheticValue(item.text));
    row.dataset.entryId=item.id;
    row.dataset.sourceGrade=item.sourceStatus||"UNKNOWN";
    if(item.sourceStatus==="SYNTHETIC_TRAINING_MENU_PATH_UNVERIFIED"){
      row.dataset.trainingPath="unverified";
    }
    row.setAttribute("role","listitem");
    if(item.selected)row.setAttribute("aria-current","true");
    if(item.disabled)row.setAttribute("aria-disabled","true");
    return row;
  });
  content.setAttribute("role","list");
  content.setAttribute("aria-label",projected.category);
  content.replaceChildren(...rows);
  const active=projected.rows.find(row=>row.selected);
  const sourceUnverified=active?.sourceStatus==="SYNTHETIC_TRAINING_MENU_PATH_UNVERIFIED";
  publishInstructorGuidance({
    title:projected.title,
    help:projected.help,
    source:sourceUnverified
      ? "SOURCE_GAP: mục thao tác được thêm cho giáo trình, chưa chứng minh là đường dẫn menu FCV-588 trên firmware thật."
      :projected.reason
      ? "Mục này chưa được phép dùng: "+explainFcvSourceReason(projected.reason)
      : "Menu được dựng độc lập theo các mục có nguồn; độ chính xác firmware chưa xác nhận."
  });
  const options=$("lcd-menu-options");
  options.replaceChildren();
  if(projected.editor){
    const heading=document.createElement("div");
    heading.className="lcd-options-title";
    heading.textContent=displayOnlySyntheticValue(projected.editor.title)+" · "+
      (projected.editor.index+1)+"/"+projected.editor.total;
    options.appendChild(heading);
    for(const item of projected.editor.choices){
      const choice=document.createElement("div");
      choice.textContent=item.label??item.value;
      choice.dataset.choiceValue=item.value;
      choice.setAttribute("role","listitem");
      if(item.selected)choice.setAttribute("aria-current","true");
      options.appendChild(choice);
    }
    keepMenuSelectionVisible(options,options.querySelector('[aria-current="true"]'));
  }
  const footer=$("dialog-footer");
  footer.textContent=Array.isArray(projected.legendLines) && projected.legendLines.length
    ?projected.legendLines.join("\n")
    :projected.footerKeys.join("   ");
  footer.hidden=false;
  keepMenuSelectionVisible(content,rows[projected.rows.findIndex(row=>row.selected)]);
}

function renderConfigurationChrome(projected,title,content){
  title.textContent=projected.title;
  content.setAttribute("role","list");
  content.setAttribute("aria-label",projected.path);
  const rows=projected.rows.map(item=>{
    const row=document.createElement("div");
    row.className="lcd-menu-row";
    row.textContent=item.text;
    row.dataset.fieldKey=item.fieldKey;
    row.setAttribute("role","listitem");
    if(item.selected)row.setAttribute("aria-current","true");
    if(item.disabled)row.setAttribute("aria-disabled","true");
    return row;
  });
  content.replaceChildren(...rows);
  const transaction=$("lcd-config-transaction");
  if(projected.transaction){
    const value=projected.transaction;
    transaction.dataset.fieldKey=value.fieldKey;
    transaction.dataset.committedValue=value.committedValue??"";
    transaction.dataset.draftValue=value.draftValue;
    // Keep invisible metadata for focus/testing; LCD only shows operator rows.
    transaction.hidden=true;
  }
  const options=$("lcd-menu-options");
  options.replaceChildren();
  if(projected.editor){
    const editor=projected.editor;
    const heading=document.createElement("div");
    heading.className="lcd-options-title";
    heading.textContent=editor.title+" · "+(editor.index+1)+"/"+editor.total;
    options.appendChild(heading);
    for(const item of editor.choices){
      const row=document.createElement("div");
      row.textContent=item.text;
      row.dataset.choiceValue=item.value;
      row.setAttribute("role","listitem");
      if(item.selected)row.setAttribute("aria-current","true");
      options.appendChild(row);
    }
    keepMenuSelectionVisible(options,options.querySelector('[aria-current="true"]'));
  }
  publishInstructorGuidance({
    title:projected.path,
    summary:projected.transaction
      ?"Đã lưu: "+projected.transaction.committedText+
        "\nĐang chọn: "+projected.transaction.draftText:"",
    help:projected.help,
    source:explainFcvSourceReason(projected.note)
  });
  keepMenuSelectionVisible(content,content.querySelector('[aria-current="true"]'));
}

function renderControlChrome(projected,title,content){
  title.textContent=projected.title;
  content.setAttribute("role","list");
  content.setAttribute("aria-label",projected.title);
  content.replaceChildren(...projected.rows.map(item=>{
    const row=document.createElement("div");
    row.className="lcd-menu-row";
    row.textContent=(item.selected?"▶ ":"  ")+item.text;
    row.dataset.controlValue=item.value;
    row.setAttribute("role","listitem");
    if(item.selected)row.setAttribute("aria-current","true");
    return row;
  }));
  const summary=$("lcd-control-summary");
  summary.hidden=true;
  summary.dataset.controlKind=projected.kind;
  summary.dataset.currentValue=projected.currentValue;
  summary.dataset.draftValue=projected.draftValue;
  const footer=$("dialog-footer");
  const baseFooter=Array.isArray(projected.legendLines) && projected.legendLines.length
    ?projected.legendLines.join("\n")
    :"◀/▶  ▲/▼  [ENTER]  [MENU]";
  footer.textContent=Number.isFinite(projected.remainingMs)
    ?baseFooter+"  ("+(projected.remainingMs/1000).toFixed(1)+"s)"
    :baseFooter;
  footer.hidden=false;
  const countdown=Number.isFinite(projected.remainingMs)
    ?"\nCòn "+(projected.remainingMs/1000).toFixed(1)+" s (đồng hồ mô phỏng)":"";
  publishInstructorGuidance({
    title:projected.title+" — thao tác giảng viên",
    summary:"Hiện tại: "+projected.currentText+"\nĐang chọn: "+projected.draftText,
    help:projected.help+countdown,
    source:projected.note
  });
  keepMenuSelectionVisible(content,content.querySelector('[aria-current="true"]'));
}

function renderDialog() {
  const overlay = session.deviceState.overlay;
  const vi = isVietnameseFcv(session.deviceState);
  const mainMenu=projectFcvMainMenu(session.deviceState);
  const funcSetting=projectFcvFuncSetting(session.deviceState);
  const configuration=projectFcvConfiguration(session.deviceState);
  const control=projectFcvControl(session.deviceState);
  const overlayEl=$("lcd-overlay");
  overlayEl.lang=vi?"vi":"en";
  overlayEl.hidden = !overlay || session.deviceState.power !== "on" || overlay.kind==="lcd-test";
  overlayEl.dataset.layout=mainMenu?"main-menu":funcSetting?"func-setting":
    configuration?"configuration":control?"control":"dialog";
  const menuHeader=$("lcd-menu-header");
  if(menuHeader)menuHeader.hidden=!mainMenu;
  $("lcd-menu-categories").hidden=!mainMenu;
  $("lcd-menu-options").hidden=!(mainMenu?.editor || configuration?.editor);
  const transaction=$("lcd-config-transaction");
  transaction.hidden=true;
  transaction.replaceChildren();
  for(const key of ["fieldKey","committedValue","draftValue"])delete transaction.dataset[key];
  const controlSummary=$("lcd-control-summary");
  controlSummary.hidden=true;
  controlSummary.replaceChildren();
  for(const key of ["controlKind","currentValue","draftValue"])delete controlSummary.dataset[key];
  $("dialog-footer").textContent="";
  $("dialog-footer").hidden=true;
  $("dialog-content").removeAttribute("role");
  $("dialog-content").removeAttribute("aria-label");
  if (!overlay || session.deviceState.power !== "on"){
    $("dialog-title").textContent="";
    $("dialog-content").replaceChildren();
    publishInstructorGuidance(projectFcvInstructorMeta(session.deviceState,null,
      session.worldState.simTick));
    return;
  }
  const title = $("dialog-title");
  const content = $("dialog-content");
  if(mainMenu){
    renderMainMenuChrome(mainMenu,title,content);
    return;
  }
  if(funcSetting){
    title.textContent=displayOnlySyntheticValue(funcSetting.title);
    content.setAttribute("role","list");
    content.setAttribute("aria-label",funcSetting.title);
    const rows=funcSetting.choices.map(choice=>{
      const row=document.createElement("div");
      row.className="lcd-menu-row";
      row.textContent=(choice.selected?"▶ ":"  ")+(choice.label??choice.value);
      row.dataset.choiceValue=choice.value;
      row.setAttribute("role","listitem");
      if(choice.selected)row.setAttribute("aria-current","true");
      return row;
    });
    content.replaceChildren(...rows);
    publishInstructorGuidance({
      title:funcSetting.title,
      summary:"Mục "+(funcSetting.index+1)+"/"+funcSetting.total,
      help:funcSetting.help,
      source:"Gán FUNC là thao tác mô phỏng, chưa có đối chứng chính xác bố cục firmware."
    });
    keepMenuSelectionVisible(content,content.querySelector('[aria-current="true"]'));
    return;
  }
  if(configuration){
    renderConfigurationChrome(configuration,title,content);
    return;
  }
  if(control){
    renderControlChrome(control,title,content);
    return;
  }
  if (overlay.kind === "range") {
    title.textContent = vi ? "Thang do" : "Range";
    content.textContent = "NO DATA";
  } else if(overlay.kind==="window-size"){
    title.textContent = vi ? "CO CUA SO" : "WINDOW SIZE";
    content.textContent=(vi?"Ti le cua so: ":"Split pane: ")+overlay.draftRatio+"% / "+
      String(100-Number(overlay.draftRatio))+"%";
  } else if(overlay.kind==="receiver-status"){
    title.textContent = vi ? "TT DAU THU" : "RECEIVER STATUS";
    // A training observation must not be mistaken for real NMEA reception.
    // Display current typed Own fixture state, fail closed when stale/missing;
    // the source/provenance remains conspicuous in the external instructor UI.
    const projected=projectFcvTrainingReceiver(session.deviceState,
      session.worldState.simTick);
    const fresh=projected.status==="SYNTHETIC_TRAINING_OBSERVATION";
    const calibratedSpeed=fresh && Number.isFinite(projected.speedKn)
      ?projectFcvCalibratedReadings(session.deviceState.settings,{
        sourceClass:"SYNTHETIC_FIXTURE",
        speedKn:session.deviceState.navigationObservation?.speedKn,
      }).speedKn:null;
    const speedUnit=session.deviceState.settings.speedUnit??"kn";
    const noData=vi?"KHONG DU LIEU":"NO DATA";
    const posText=fresh?displayOnlySyntheticValue(projected.positionText):noData;
    const spdText=Number.isFinite(calibratedSpeed)
      ?formatFcvSpeed(calibratedSpeed,speedUnit):noData;
    content.textContent=vi
      ?"NMEA: TAT\nVI TRI: "+posText+"\nTOC DO: "+spdText
      :"NMEA: OFF\nOWN POSITION: "+posText+"\nOWN SPEED: "+spdText;
  } else if(overlay.kind==="tankenmaru-details"){
    title.textContent=vi?"TT TANKENMARU":"TANKENMARU";
    const virtual=projectFcvTankenmaruTrainingStatus(session.deviceState);
    content.textContent=virtual.values
      ?(vi
        ?"Ngo ra: "+localizeFcvChoiceValue("tankenmaruOutput",virtual.values.output,session.deviceState.settings)+"\n"+
          "Dong bo Hinh: "+localizeFcvChoiceValue("tankenmaruPicSync",virtual.values.pictureSync,session.deviceState.settings)+"\n"+
          "Khu nhieu phu: "+localizeFcvChoiceValue("tankenmaruSubClutter",virtual.values.subClutter,session.deviceState.settings)
        :"Output: "+virtual.values.output+"\n"+
          "Pic. Sync: "+virtual.values.pictureSync+"\n"+
          "Sub Clutter: "+virtual.values.subClutter)
      :(vi?"KHONG DU LIEU":"NO DATA");
  } else if (["gain","brill","mode"].includes(overlay.kind)) {
    title.textContent = "CONTROL";
    content.textContent = "NO DATA";
  } else if (overlay.kind === "func-setting") {
    title.textContent = overlay.label + " / FUNC";
    // Invalid presentation input cannot manufacture an editable value.
    content.textContent = "NO DATA";
  } else if (overlay.kind === "power-hold") {
    title.textContent = "POWER";
    // Shutdown has not committed: the user may still release the key.
    const remSec = Math.max(1, Math.ceil((overlay.remainingMs ?? 3000) / 1000));
    content.textContent = vi
      ? "GIU NUT NGUON DE TAT\nTAT SAU: " + remSec + " s"
      : "HOLD POWER TO SHUT OFF\nPOWER OFF IN: " + remSec + " s";
  } else if(overlay.kind === "diagnostics"){
    title.textContent = vi ? "TU KIEM TRA" : "DIAGNOSTICS";
    // §3.7 synthetic self-test panel: never invents an installed OEM firmware revision.
    const st = session.deviceState;
    const batteryFault = st.faults?.batteryLow === true;
    const txFault = st.faults?.transducerDisconnect === true;
    const fwText = overlay.firmwareInstalled ?? "--";
    const xdrName = st.settings.transducer ?? "525STID-PWD";
    const voltText = batteryFault ? "10.8 V LOW" : "13.6 V OK";
    const nmeaText = vi ? "TAT" : "OFF";
    const faultText = (batteryFault || txFault)
      ? (vi ? "CO LOI" : "FAULT")
      : "OK";
    content.textContent = vi
      ? "ROM / RAM:  OK / OK\n" +
        "CHUONG TRINH: " + fwText + "\n" +
        "DAU DO:     " + xdrName + "\n" +
        "NGUON DIEN: " + voltText + "\n" +
        "CONG NMEA:  " + nmeaText + "\n" +
        "HE THONG:   " + faultText
      : "ROM / RAM:  OK / OK\n" +
        "PROGRAM:    " + fwText + "\n" +
        "TRANSDUCER: " + xdrName + "\n" +
        "VOLTAGE:    " + voltText + "\n" +
        "NMEA PORT:  " + nmeaText + "\n" +
        "SYSTEM:     " + faultText;
  } else if(overlay.kind === "lcd-test"){
    title.textContent="LCD TEST";
    content.textContent="";
  } else if(overlay.kind === "confirm-restore"){
    title.textContent = vi ? "MAC DINH" : "RESTORE";
    content.textContent = vi
      ? (overlay.confirm?"▶ CO    KHONG":"  CO  ▶ KHONG")
      : (overlay.confirm?"▶ YES    NO":"  YES  ▶ NO");
  } else if(overlay.kind === "trip-status"){
    title.textContent = vi ? "HANH TRINH" : "TRIP / ODOMETER";
    const nav=session.deviceState.navigation;
    const travel=projectFcvTravelValues(nav,session.deviceState.settings);
    const noData=vi?"KHONG DU LIEU":"NO DATA";
    const tripText=travel.tripNm===null?noData:
      formatFcvDistance(travel.tripNm,
        session.deviceState.settings.distanceUnit);
    const odometerText=travel.odometerNm===null?noData:
      formatFcvDistance(travel.odometerNm,
        session.deviceState.settings.distanceUnit);
    const srcText=vi
      ?localizeFcvChoiceValue("tripSource",session.deviceState.settings.tripSource,session.deviceState.settings)
      :session.deviceState.settings.tripSource;
    content.textContent=vi
      ?"HANH TRINH  "+tripText+"\n"+
        "TONG H.TRINH  "+odometerText+"\n"+
        "NGUON: "+srcText
      :"TRIP  "+tripText+"\n"+
        "ODOMETER  "+odometerText+"\n"+
        "TRIP SOURCE: "+session.deviceState.settings.tripSource;
  } else if(overlay.kind === "confirm-trip-reset"){
    title.textContent = vi ? "XOA HANH TRINH" : "RESET TRIP";
    content.textContent = vi
      ? (overlay.confirm?"▶ CO    KHONG":"  CO  ▶ KHONG")
      : (overlay.confirm?"▶ YES    NO":"  YES  ▶ NO");
  } else if(overlay.kind === "waypoints"){
    title.textContent=overlay.purpose==="destination"
      ?(vi?"DI TOI WPT":"GO TO WPT")
      :(vi?"DANH SACH WPT":"WPT LIST");
    const list=session.deviceState.navigation?.waypoints??[];
    const offset=overlay.purpose==="destination"?1:0;
    content.textContent=(offset?
      (overlay.itemIndex===0?"▶ ":"  ")+(vi?"TAT\n":"OFF\n"):"")+
      list.map((w,i)=>
        (i+offset===overlay.itemIndex?"▶ ":"  ")+w.id+" "+w.name).join("\n")+
      (list.length?"":(vi?"\nKHONG CO WPT":"\nNO DATA"));
  } else if(overlay.kind==="waypoint-detail"){
    const waypoint=session.deviceState.navigation.waypoints[overlay.itemIndex];
    title.textContent = vi ? "DANH SACH WPT" : "WPT LIST";
    content.textContent=waypoint?
      waypoint.id+" · "+waypoint.name+"\n"+
      (overlay.fieldIndex===0?"▶ ":"  ")+(vi?"Ten\n":"Name\n")+
      (overlay.fieldIndex===1?"▶ ":"  ")+(vi?"Xoa?":"Erase?"):(vi?"KHONG TIM THAY WPT":"WPT NOT FOUND");
  } else if(overlay.kind==="waypoint-name"){
    title.textContent = vi ? "TEN WPT" : "WPT NAME";
    const draft=overlay.draftName;
    const cursor=overlay.charIndex;
    content.textContent=overlay.waypointId+"\n"+
      draft.slice(0,cursor)+"["+draft[cursor]+"]"+draft.slice(cursor+1);
  } else if(overlay.kind==="confirm-waypoint-delete" ||
      overlay.kind==="confirm-delete-all-waypoints"){
    title.textContent = vi ? "XOA WPT?" : "ERASE WPT?";
    content.textContent=(overlay.kind==="confirm-waypoint-delete"?
      overlay.waypointId:(vi?"XOA TAT CA WPT":"DELETE ALL WPT"))+
      "\n"+(vi
        ?(overlay.confirm?"▶ CO   KHONG":"  CO ▶ KHONG")
        :(overlay.confirm?"▶ YES   NO":"  YES ▶ NO"));
  } else {
    title.textContent = "MENU / ESC";
    content.textContent = "NO DATA";
  }
  publishInstructorGuidance(projectFcvInstructorMeta(session.deviceState,overlay,
    session.worldState.simTick));
  // The remaining legacy waypoint list retains its current behavior. All
  // configuration lists above use actual semantic fields, not text splitting.
  if(overlay.kind==="waypoints" &&
      Number.isInteger(overlay.itemIndex)){
    const lines=content.textContent.split("\n");
    const rows=lines.map((line,index)=>{
      const row=document.createElement("div");
      row.className="lcd-menu-row";
      row.textContent=line;
      if(index===overlay.itemIndex)row.setAttribute("aria-current","true");
      return row;
    });
    content.replaceChildren(...rows);
    keepMenuSelectionVisible(content,rows[overlay.itemIndex]);
  }
}

function renderPhysicalDialState(state) {
  // Read-only view of canonical state, not another rotary counter or timer.
  // Angles are original training illustration, NOT measured OEM detents.
  const pending=state.overlay?.kind==="mode";
  const selected=pending?state.overlay.candidate:state.mode;
  const index=DISPLAY_MODES.indexOf(selected);
  const mode=$("mode-knob");
  mode.style.setProperty("--dial-angle",((index-3)*45)+"deg");
  mode.dataset.selection=selected;
  mode.dataset.pending=String(pending);
  mode.setAttribute("aria-label","MODE: "+selected+
    (pending?" đang chọn; chế độ đang chạy "+state.mode:" đang chọn")+
    ". Kéo dọc, cuộn chuột hoặc dùng phím mũi tên để xoay.");
  for(const label of document.querySelectorAll(".mode-scale [data-mode]")){
    label.dataset.selected=String(label.dataset.mode===selected);
  }
  const manual=state.gainMode==="off";
  const value=manual?state.manualGain:state.autoGainOffset;
  const description=manual?"Manual "+value.toFixed(1):
    "Auto "+state.gainMode+" · Offset "+(value>0?"+":"")+value;
  const gain=$("gain-knob");
  gain.style.setProperty("--dial-angle",((manual?value-5:value)*27)+"deg");
  gain.dataset.selection=description;
  gain.setAttribute("aria-label","GAIN: "+description+
    ". Nhấn để chọn chế độ; kéo dọc, cuộn chuột hoặc dùng phím mũi tên để xoay.");
  const readout="MODE "+selected+(pending?" (đang chọn; hiện tại "+state.mode+")":"")+
    " · GAIN "+description;
  // Do not make assistive technology announce the same value on every tick.
  if($("dial-readout").textContent!==readout)$("dial-readout").textContent=readout;
}

function render() {
  const s = session.deviceState;
  const injectedFaults=projectFcvTrainingFaults(s);
  $("btn-nav-fixture").setAttribute("aria-pressed",String(s.trainingFixture.navigation));
  $("btn-nav-fixture").textContent =
    "Vị trí tổng hợp: " + (s.trainingFixture.navigation ? "BẬT" : "TẮT");
  $("btn-mount-fixture").setAttribute("aria-pressed",String(s.trainingFixture.virtualMounting));
  $("btn-mount-fixture").textContent =
    "Gá đầu dò 525STID-PWD ảo: " + (s.trainingFixture.virtualMounting ? "BẬT" : "TẮT");
  $("btn-tankenmaru-fixture").setAttribute("aria-pressed",String(s.trainingFixture.tankenmaruOption));
  $("btn-tankenmaru-fixture").textContent =
    "Tùy chọn Tankenmaru ảo: " + (s.trainingFixture.tankenmaruOption ? "BẬT" : "TẮT");
  $("btn-battery-fixture").setAttribute("aria-pressed",String(s.trainingFixture.lowBattery));
  $("btn-battery-fixture").textContent =
    "Pin yếu giả lập: " + (s.trainingFixture.lowBattery ? "BẬT" : "TẮT");
  $("btn-error-fixture").setAttribute("aria-pressed",String(s.trainingFixture.systemError));
  $("btn-error-fixture").textContent =
    "Lỗi hệ thống giả lập: " + (s.trainingFixture.systemError ? "BẬT" : "TẮT");
  $("training-fault-status").textContent=injectedFaults.length
    ?"INJECTED TRAINING FAULT · "+injectedFaults.map(f=>f.code).join(" / ")+
      " · Không phải cảnh báo từ phần cứng."
    :"Không có cảnh báo lỗi giả lập.";
  $("tick-count").textContent = String(session.worldState.simTick).padStart(4, "0");
  $("event-count").textContent = String(session.events.length).padStart(3, "0");
  $("mode-state").textContent = s.mode;
  $("clock-line").textContent = "T + " + String(session.worldState.simTick).padStart(4, "0") + " s";
  $("status-line").textContent = s.power==="on" && injectedFaults.length
    ?"SIMULATED FAULT · "+injectedFaults.map(f=>f.code).join(" / "):
    s.notice || (s.power === "on" ? "RUN · DEMO DATA" :
      s.power === "booting" ? "BOOTING" : "POWER OFF");
  $("btn-pause").textContent = paused ? "Tiếp tục thời gian" : "Tạm dừng thời gian";
  const quickPowerBtn = $("btn-quick-power");
  if (quickPowerBtn) quickPowerBtn.setAttribute("aria-pressed", String(s.power === "on"));
  renderPhysicalDialState(s);
  renderScreen();
  publishSourceCue(s,session.worldState.simTick);
  publishInstructorSourceMatrix(s,session.worldState.simTick);
  publishOperatorSelection();
  updateScenarioSummary();
  syncDisplayColorControls(s);
}

const press = control => send({kind: "press", control});
const pad = direction => send({kind: "pad", control: "trackpad", direction});
const rotate = (control, steps) => send({kind: "rotate", control, steps});

// D15 realistic marine scenario & live synthetic data generator (outside OEM face).
const scenarioSelect = $("fcv-scenario-select");
function syncScenarioControlsFrom(active) {
  const depthInput = $("sim-depth-input");
  const varInput = $("sim-var-input");
  const fishSel = $("sim-fish-density");
  const seaSel = $("sim-sea-state");
  const bottomSel = $("sim-bottom-type");
  const speedInput = $("sim-speed-input");
  const tempInput = $("sim-temp-input");
  if (depthInput) {
    depthInput.value = String(Math.round(active.bottomDepthM ?? 50));
    if ($("sim-depth-val")) $("sim-depth-val").textContent = depthInput.value + " m";
  }
  if (varInput) {
    varInput.value = String(Math.round(active.bottomVariationM ?? 5));
    if ($("sim-var-val")) $("sim-var-val").textContent = varInput.value + " m";
  }
  if (fishSel) {
    const n = active.fish?.length ?? 0;
    fishSel.value = n === 0 ? "0" : n <= 2 ? "1" : n <= 4 ? "2" : "3";
  }
  if (seaSel) {
    seaSel.value = String(active.acousticProfile?.seaState ?? 0);
  }
  if (bottomSel) {
    bottomSel.value = Array.isArray(active.dynamicBottomZones) ? "Auto" : "Auto";
  }
  if (speedInput) {
    const spd = Number(active.syntheticOwnship?.speedKn ?? 7);
    speedInput.value = String(spd);
    if ($("sim-speed-val")) $("sim-speed-val").textContent = spd.toFixed(1) + " kn";
  }
  if (tempInput) {
    const tmp = Number(active.syntheticOwnship?.temperatureC ?? 18);
    tempInput.value = String(tmp);
    if ($("sim-temp-val")) $("sim-temp-val").textContent = tmp.toFixed(1) + " °C";
  }
  if ($("fcv-scenario-desc")) {
    $("fcv-scenario-desc").textContent =
      active.descriptionVi ?? "Kịch bản chuẩn mặc định (49.6 m ± 5 m, 3 đàn cá, tương thích trọn bộ 07 bài học chấm điểm LEARN-01..07).";
  }
}
function updateScenarioSummary() {
  const summaryEl = $("sim-env-summary");
  if (!summaryEl) return;
  const curDepth = session.worldState?.bottomDepthM ?? scenario.bottomDepthM;
  const obsClass = bottomClassificationAt(scenario, session.worldState?.simTick ?? 0)?.classes;
  let domType = "Rock";
  if (obsClass) {
    let best = -1;
    for (const k of ["Mud", "Sand", "Gravel", "Rock"]) {
      if (Number.isFinite(obsClass[k]) && obsClass[k] > best) { best = obsClass[k]; domType = k; }
    }
  }
  const typeVi = {Mud: "Bùn", Sand: "Cát", Gravel: "Sỏi", Rock: "Đá"}[domType] ?? domType;
  const spd = session.deviceState.navigationObservation?.speedKn ?? scenario.syntheticOwnship?.speedKn ?? 7;
  const tmp = session.deviceState.navigationObservation?.temperatureC ?? scenario.syntheticOwnship?.temperatureC ?? 18;
  const sea = scenario.acousticProfile?.seaState ?? 0;
  summaryEl.textContent =
    "Đang tạo giả: " + scenario.label +
    " · Đáy " + curDepth.toFixed(1) + " m (" + typeVi + ")" +
    " · " + (scenario.fish?.length ?? 0) + " đàn cá" +
    " · Sóng cấp " + sea +
    " · Tàu " + Number(spd).toFixed(1) + " kn · Nước " + Number(tmp).toFixed(1) + " °C.";
}
function applyActiveScenario(nextScenario, {enableRealisticBundle = false, powerOnIfOff = false} = {}) {
  for (const binding of holdBindings) binding.cancel();
  const prevState = session.deviceState;
  const wasPowered = prevState.power !== "off" || powerOnIfOff;
  const retainedSettings = {...prevState.settings};
  if (enableRealisticBundle) {
    if (!retainedSettings.transducer || retainedSettings.transducer === "GENERIC_600W") {
      retainedSettings.transducer = "525STID-PWD";
    }
    if (!retainedSettings.draft || retainedSettings.draft === "0") {
      retainedSettings.draft = "1";
    }
  }
  const prevNav = prevState.trainingFixture.navigation;
  const prevMount = prevState.trainingFixture.virtualMounting;
  scenario = nextScenario;
  let next = reset(adapter, scenario);
  next = dispatch(next, adapter, {kind: "restore-settings", settings: retainedSettings}, scenario);
  if (wasPowered) {
    next = dispatch(next, adapter, {kind: "down", control: "power"}, scenario);
    next = dispatch(next, adapter, {kind: "up", control: "power", durationMs: 120}, scenario);
    next = dispatch(next, adapter, {kind: "tick", steps: 4}, scenario);
  }
  const wantNav = enableRealisticBundle || prevNav;
  const wantMount = enableRealisticBundle || prevMount;
  if (wantNav) {
    next = dispatch(next, adapter, {kind: "training-fixture", fixture: "navigation", enabled: true}, scenario);
  }
  if (wantMount) {
    next = dispatch(next, adapter, {kind: "training-fixture", fixture: "virtualMounting", enabled: true}, scenario);
  }
  if (wasPowered) {
    next = dispatch(next, adapter, {kind: "tick", steps: 1}, scenario);
  }
  session = next;
  lessonAttempt = null;
  cachedTick = -1;
  frozenFrames.clear();
  drawChannel._paneCache?.clear();
  syncScenarioControlsFrom(scenario);
  updateScenarioSummary();
  render();
  $("validation-status").textContent =
    "Đã nạp dữ liệu tạo giả: " + scenario.label + " (SYNTHETIC · sẵn sàng huấn luyện).";
}
if (scenarioSelect) {
  for (const item of FCV588_SCENARIOS) {
    const opt = document.createElement("option");
    opt.value = item.id;
    opt.textContent = item.label;
    scenarioSelect.appendChild(opt);
  }
  scenarioSelect.value = scenario.id;
  syncScenarioControlsFrom(scenario);
  updateScenarioSummary();
  scenarioSelect.addEventListener("change", () => {
    const chosen = getFcv588ScenarioById(scenarioSelect.value);
    applyActiveScenario(chosen, {enableRealisticBundle: Boolean(chosen.autoEnableRealisticFixtures)});
  });
}
for (const [inputId, valId, suffix, decimals] of [
  ["sim-depth-input", "sim-depth-val", " m", 0],
  ["sim-var-input", "sim-var-val", " m", 0],
  ["sim-speed-input", "sim-speed-val", " kn", 1],
  ["sim-temp-input", "sim-temp-val", " °C", 1],
]) {
  $(inputId)?.addEventListener("input", () => {
    const el = $(valId);
    if (el) el.textContent = Number($(inputId).value).toFixed(decimals) + suffix;
  });
}
$("btn-apply-realistic-bundle")?.addEventListener("click", () => {
  const target = scenario.id === TRAINING_SCENARIO.id
    ? getFcv588ScenarioById("fcv588-coastal-fishing-grounds")
    : scenario;
  if (scenarioSelect && FCV588_SCENARIOS.some(s => s.id === target.id)) {
    scenarioSelect.value = target.id;
  }
  applyActiveScenario(target, {enableRealisticBundle: true, powerOnIfOff: true});
});
$("btn-apply-custom-scenario")?.addEventListener("click", () => {
  const base = scenarioSelect ? getFcv588ScenarioById(scenarioSelect.value) : scenario;
  const custom = createCustomFcv588Scenario(base, {
    bottomDepthM: Number($("sim-depth-input")?.value ?? base.bottomDepthM),
    bottomVariationM: Number($("sim-var-input")?.value ?? base.bottomVariationM),
    fishDensity: Number($("sim-fish-density")?.value ?? 2),
    seaState: Number($("sim-sea-state")?.value ?? 0),
    bottomType: $("sim-bottom-type")?.value ?? "Auto",
    speedKn: Number($("sim-speed-input")?.value ?? 7),
    temperatureC: Number($("sim-temp-input")?.value ?? 27),
  });
  applyActiveScenario(custom, {enableRealisticBundle: true, powerOnIfOff: session.deviceState.power === "off"});
});
$("btn-reset-default-scenario")?.addEventListener("click", () => {
  if (scenarioSelect) scenarioSelect.value = TRAINING_SCENARIO.id;
  applyActiveScenario(TRAINING_SCENARIO, {enableRealisticBundle: false});
});

function syncDisplayColorControls(state) {
  const settings = state?.settings ?? {};
  const activePalette = settings.palette ?? "Blue";
  const activeMarker = settings.whiteMarker ?? "Off";
  const activeBar = settings.colorBar === "On";
  const effectiveDepth = colorDepthOverride ?? (settings.colors === "16" ? "16" : "8");
  for (const chip of document.querySelectorAll("#display-color-presets-panel .color-chip[data-palette]")) {
    chip.setAttribute("aria-pressed", String(chip.dataset.palette === activePalette));
  }
  const markerSel = $("fcv-quick-white-marker");
  if (markerSel && markerSel.value !== activeMarker) markerSel.value = activeMarker;
  const depthSel = $("fcv-quick-color-depth");
  if (depthSel && depthSel.value !== effectiveDepth) depthSel.value = effectiveDepth;
  const barBtn = $("btn-quick-color-bar");
  if (barBtn) {
    barBtn.setAttribute("aria-pressed", String(activeBar));
    barBtn.textContent = "Thanh màu (Color Bar): " + (activeBar ? "BẬT" : "TẮT");
  }
  const statusEl = $("color-preset-status");
  if (statusEl) {
    const palLabels = {Blue: "Xanh (Blue)", White: "Trắng (White)", Black: "Đen (Black)", Mono: "Đơn sắc", Night: "Đêm (Night)"};
    const topBand = activeMarker === "White" ? "Trắng (Đáy trắng)" : activeMarker === "Gray" ? "Xám (Đáy xám)" : "Đỏ đậm (Đáy chuẩn)";
    const text = "Đang dùng: Nền " + (palLabels[activePalette] ?? activePalette) +
      " · " + effectiveDepth + " màu · Đáy: " + topBand +
      " · Thanh màu: " + (activeBar ? "BẬT" : "TẮT") +
      " | Mật độ (mạnh → yếu): " + (activeMarker === "White" ? "Trắng" : activeMarker === "Gray" ? "Xám" : "Đỏ đậm") +
      " → Đỏ → Cam → Vàng → Xanh lá → Xanh dương.";
    if (statusEl.textContent !== text) statusEl.textContent = text;
  }
}

function applyLiveMenuDisplayChanges(changes, {powerOnIfOff = true, colorDepth = undefined, statusText = ""} = {}) {
  for (const binding of holdBindings) binding.cancel();
  let next = session;
  const run = ev => { next = dispatch(next, adapter, ev, scenario); };
  const wasOff = next.deviceState.power === "off";
  if (wasOff) {
    if (powerOnIfOff) {
      run({kind: "down", control: "power"});
      run({kind: "up", control: "power", durationMs: 120});
      run({kind: "tick", steps: 4});
    } else {
      const merged = {...next.deviceState.settings};
      for (const item of changes) merged[item.settingKey] = item.value;
      run({kind: "restore-settings", settings: merged});
      session = next;
      if (colorDepth !== undefined) colorDepthOverride = colorDepth;
      drawChannel._paneCache?.clear();
      persistSettingsAfterChange();
      render();
      if (statusText) $("validation-status").textContent = statusText;
      return;
    }
  } else if (next.deviceState.power === "booting") {
    const remaining = Math.max(1, 4 - (next.deviceState.bootElapsed || 0));
    run({kind: "tick", steps: remaining});
  }
  for (let guard = 0; guard < 5 && next.deviceState.overlay; guard++) {
    run({kind: "press", control: "menu"});
  }
  const needed = changes.filter(item => next.deviceState.settings[item.settingKey] !== item.value);
  if (needed.length > 0 && !next.deviceState.overlay) {
    run({kind: "press", control: "menu"});
    for (const item of needed) {
      const targetCatIdx = FCV_MENU_CATEGORIES.indexOf(item.category);
      if (targetCatIdx < 0) continue;
      for (let g = 0; g < FCV_MENU_CATEGORIES.length && next.deviceState.overlay?.categoryIndex !== targetCatIdx; g++) {
        run({kind: "pad", control: "trackpad", direction: "right"});
      }
      const entries = getFcvMenuItems(item.category, next.deviceState);
      const targetItemIdx = entries.findIndex(e => e.id === item.entryId);
      if (targetItemIdx < 0 || entries[targetItemIdx].disabled) continue;
      const curIdx = next.deviceState.overlay?.itemIndex ?? 0;
      const stepsDown = (targetItemIdx - curIdx + entries.length) % entries.length;
      for (let g = 0; g < stepsDown; g++) {
        run({kind: "pad", control: "trackpad", direction: "down"});
      }
      run({kind: "press", control: "enter"});
      if (next.deviceState.overlay?.editing) {
        const choices = entries[targetItemIdx].choices ?? [];
        for (let g = 0; g < choices.length && next.deviceState.overlay?.draftValue !== item.value; g++) {
          run({kind: "pad", control: "trackpad", direction: "right"});
        }
        run({kind: "press", control: "enter"});
      }
    }
    if (next.deviceState.overlay) run({kind: "press", control: "menu"});
  }
  session = next;
  if (colorDepth !== undefined) colorDepthOverride = colorDepth;
  drawChannel._paneCache?.clear();
  persistSettingsAfterChange();
  render();
  if (wasOff && speakerEnabled) hardwareBuzzer.play("power-on");
  if (statusText) $("validation-status").textContent = statusText;
}

$("btn-preset-smithy")?.addEventListener("click", () => {
  applyLiveMenuDisplayChanges([
    {category: "Display", entryId: "display.palette", settingKey: "palette", value: "Blue"},
    {category: "Display", entryId: "display.colorBar", settingKey: "colorBar", value: "On"},
    {category: "Display", entryId: "display.colors", settingKey: "colors", value: "16"},
    {category: "Sounder", entryId: "sounder.whiteMarker", settingKey: "whiteMarker", value: "White"},
    {category: "Sounder", entryId: "sounder.whiteLine", settingKey: "whiteLine", value: "Off"},
  ], {
    powerOnIfOff: true,
    colorDepth: "64",
    statusText: "Đã áp dụng cấu hình chuẩn Smithy: Nền Xanh (Blue) · Đáy trắng (White Marker) · 64 màu · Thanh màu BẬT.",
  });
});

$("btn-preset-ship2016")?.addEventListener("click", () => {
  applyLiveMenuDisplayChanges([
    {category: "Display", entryId: "display.palette", settingKey: "palette", value: "White"},
    {category: "Display", entryId: "display.colorBar", settingKey: "colorBar", value: "On"},
    {category: "Display", entryId: "display.colors", settingKey: "colors", value: "16"},
    {category: "Sounder", entryId: "sounder.whiteMarker", settingKey: "whiteMarker", value: "Off"},
    {category: "Sounder", entryId: "sounder.whiteLine", settingKey: "whiteLine", value: "Edge"},
  ], {
    powerOnIfOff: true,
    colorDepth: "64",
    statusText: "Đã áp dụng cấu hình chuẩn Tàu 2016: Nền Trắng (White) · Viền Đáy Trắng (Edge) · 64 màu · Thanh màu BẬT.",
  });
});

$("btn-preset-night")?.addEventListener("click", () => {
  applyLiveMenuDisplayChanges([
    {category: "Display", entryId: "display.palette", settingKey: "palette", value: "Black"},
    {category: "Display", entryId: "display.colorBar", settingKey: "colorBar", value: "On"},
    {category: "Display", entryId: "display.colors", settingKey: "colors", value: "16"},
    {category: "Sounder", entryId: "sounder.whiteMarker", settingKey: "whiteMarker", value: "White"},
    {category: "Sounder", entryId: "sounder.whiteLine", settingKey: "whiteLine", value: "Off"},
  ], {
    powerOnIfOff: true,
    colorDepth: "64",
    statusText: "Đã áp dụng cấu hình Ca Đêm: Nền Đen (Black) · Đáy trắng (White Marker) · 64 màu · Thanh màu BẬT.",
  });
});

for (const chip of document.querySelectorAll("#display-color-presets-panel .color-chip[data-palette]")) {
  chip.addEventListener("click", () => {
    const target = chip.dataset.palette;
    applyLiveMenuDisplayChanges([
      {category: "Display", entryId: "display.palette", settingKey: "palette", value: target},
    ], {
      powerOnIfOff: true,
      statusText: "Đã chuyển bảng màu nền sang: " + target + ".",
    });
  });
}

$("fcv-quick-white-marker")?.addEventListener("change", () => {
  const value = $("fcv-quick-white-marker")?.value ?? "Off";
  const changes = [
    {category: "Sounder", entryId: "sounder.whiteMarker", settingKey: "whiteMarker", value},
  ];
  if (value !== "Off") {
    changes.push({category: "Sounder", entryId: "sounder.whiteLine", settingKey: "whiteLine", value: "Off"});
  }
  applyLiveMenuDisplayChanges(changes, {
    powerOnIfOff: true,
    statusText: "Đã cập nhật Hiển thị đáy (White Marker): " + value + ".",
  });
});

$("fcv-quick-color-depth")?.addEventListener("change", () => {
  const chosen = $("fcv-quick-color-depth")?.value ?? "16";
  const canonicalColors = chosen === "8" ? "8" : "16";
  applyLiveMenuDisplayChanges([
    {category: "Display", entryId: "display.colors", settingKey: "colors", value: canonicalColors},
  ], {
    powerOnIfOff: true,
    colorDepth: chosen === "64" ? "64" : null,
    statusText: "Đã chuyển độ phân giải màu sang " + chosen + " màu.",
  });
});

$("btn-quick-color-bar")?.addEventListener("click", () => {
  const nextVal = session.deviceState.settings.colorBar === "On" ? "Off" : "On";
  applyLiveMenuDisplayChanges([
    {category: "Display", entryId: "display.colorBar", settingKey: "colorBar", value: nextVal},
  ], {
    powerOnIfOff: true,
    statusText: "Thanh màu (Color Bar): " + (nextVal === "On" ? "BẬT" : "TẮT") + ".",
  });
});

// D15 fixtures are separate from FCV hardware and are never stored as
// persistent device settings. They remain deterministic session events.
$("btn-nav-fixture").addEventListener("click",()=>send({
  kind:"training-fixture",fixture:"navigation",
  enabled:!session.deviceState.trainingFixture.navigation,
}));
$("btn-mount-fixture").addEventListener("click",()=>send({
  kind:"training-fixture",fixture:"virtualMounting",
  enabled:!session.deviceState.trainingFixture.virtualMounting,
}));
$("btn-tankenmaru-fixture").addEventListener("click",()=>send({
  kind:"training-fixture",fixture:"tankenmaruOption",
  enabled:!session.deviceState.trainingFixture.tankenmaruOption,
}));
$("btn-battery-fixture").addEventListener("click",()=>send({
  kind:"training-fixture",fixture:"lowBattery",
  enabled:!session.deviceState.trainingFixture.lowBattery,
}));
$("btn-error-fixture").addEventListener("click",()=>send({
  kind:"training-fixture",fixture:"systemError",
  enabled:!session.deviceState.trainingFixture.systemError,
}));

const lessonPicker = $("lesson-picker");
let lessonAttempt = null;
for (const lesson of FCV588_TRAINING_LESSONS) {
  const option = document.createElement("option");
  option.value = lesson.id;
  option.textContent = lesson.titleVi;
  lessonPicker.appendChild(option);
}
function renderLessonInstruction() {
  const lesson = FCV588_TRAINING_LESSONS.find(item => item.id === lessonPicker.value);
  $("lesson-instruction").textContent = lesson
    ? lesson.instructionVi + " · Nguồn " + lesson.manualSection +
      ". Dữ liệu không dùng cho tàu thực."
    : "Không tìm thấy bài học.";
}
lessonPicker.addEventListener("change", () => {
  lessonAttempt = null;
  renderLessonInstruction();
  $("lesson-result").textContent =
    "Đã chọn bài khác. Nhấn Bắt đầu lượt thực hành mới để chấm thao tác từ đây.";
});
$("btn-start-lesson").addEventListener("click", () => {
  lessonAttempt = {lessonId:lessonPicker.value,
    startSeq:session.events.length,
    startSessionHash:sessionHash(session),
    baselineWaypointCount:session.deviceState.navigation.waypoints.length};
  $("lesson-result").textContent =
    "Đang ghi lượt thực hành từ sự kiện " +
    String(lessonAttempt.startSeq + 1) +
    ". Chỉ tính thao tác mới kể từ khi bắt đầu lượt này.";
});
$("btn-score").addEventListener("click", () => {
  if (!lessonAttempt || lessonAttempt.lessonId !== lessonPicker.value) {
    $("lesson-result").textContent =
      "CHƯA BẮT ĐẦU LƯỢT HỌC — nhấn Bắt đầu lượt thực hành mới trước khi thao tác.";
    return;
  }
  const result = assessFcvLesson(session, lessonPicker.value,
    {startSeq:lessonAttempt.startSeq,
      startSessionHash:lessonAttempt.startSessionHash,
      baselineWaypointCount:lessonAttempt.baselineWaypointCount});
  $("lesson-result").textContent = result.passed
    ? "ĐẠT chuỗi thao tác mô phỏng — không phải FURUNO/HARDWARE PASS."
    : "CHƯA ĐẠT: " + result.reasons.join(", ") +
      " · Kiểm tra bài học và thiết lập khởi đầu.";
});
renderLessonInstruction();

$("key-menu").addEventListener("click", () => press("menu"));
$("key-range").addEventListener("click", () => press("range"));
$("key-mark").addEventListener("click", () => press("mark"));
$("key-enter").addEventListener("click", () => press("enter"));
for (const d of ["up", "down", "left", "right"]) {
  holdBindings.push(bindRepeatPadControl({
    button:$("pad-"+d),direction:d,emit:input=>send(input),
  }));
}
const gainDrag=bindRotaryDragControl({button:$("gain-knob"),control:"gain",
  emit:input=>send(input)});
const modeDrag=bindRotaryDragControl({button:$("mode-knob"),control:"mode",
  emit:input=>send(input)});
holdBindings.push(gainDrag,modeDrag);
$("gain-knob").addEventListener("click", event => {
  if(!gainDrag.suppressClick(event))send({kind:"push",control:"gain"});
});
for (const control of ["gain", "mode"]) {
  $(control + "-minus").addEventListener("click", () => rotate(control, -1));
  $(control + "-plus").addEventListener("click", () => rotate(control, 1));
  $(control + "-knob").addEventListener("wheel", ev => {
    ev.preventDefault();
    rotate(control, ev.deltaY > 0 ? -1 : 1);
  }, {passive: false});
  $(control + "-knob").addEventListener("keydown", ev => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(ev.key) || ev.repeat) return;
    ev.preventDefault();
    rotate(control, ["ArrowRight", "ArrowUp"].includes(ev.key) ? 1 : -1);
  });
}
for (const control of ["power", "func"]) {
  holdBindings.push(bindHoldControl({
    button: $("key-" + control), control,
    emit: input => send(input),
  }));
}
document.querySelector(".mode-scale")?.addEventListener("click", ev => {
  const mark = ev.target?.closest?.("[data-mode]");
  if (!mark) return;
  const targetIdx = DISPLAY_MODES.indexOf(mark.dataset.mode);
  if (targetIdx < 0) return;
  const currentMode = session.deviceState.overlay?.kind === "mode"
    ? session.deviceState.overlay.candidate
    : session.deviceState.mode;
  const currentIdx = DISPLAY_MODES.indexOf(currentMode);
  const delta = targetIdx - currentIdx;
  if (delta !== 0) rotate("mode", delta);
});
document.querySelector(".mode-scale")?.addEventListener("dblclick", ev => {
  const mark = ev.target?.closest?.("[data-mode]");
  if (!mark || session.deviceState.power !== "on") return;
  const targetIdx = DISPLAY_MODES.indexOf(mark.dataset.mode);
  if (targetIdx < 0) return;
  const currentMode = session.deviceState.overlay?.kind === "mode"
    ? session.deviceState.overlay.candidate
    : session.deviceState.mode;
  const currentIdx = DISPLAY_MODES.indexOf(currentMode);
  const delta = targetIdx - currentIdx;
  if (delta !== 0) rotate("mode", delta);
  if (session.deviceState.overlay?.kind === "mode") {
    send({kind: "ui-tick", elapsedMs: 6000});
  }
});
$("mode-knob")?.addEventListener("dblclick", () => {
  if (session.deviceState.power === "on" && session.deviceState.overlay?.kind === "mode") {
    send({kind: "ui-tick", elapsedMs: 6000});
  }
});
document.querySelector(".gain-scale-minus")?.addEventListener("click", () => rotate("gain", -1));
document.querySelector(".gain-scale-plus")?.addEventListener("click", () => rotate("gain", 1));

const fullscreenBtn = $("btn-fullscreen");
function syncFullscreenButton() {
  if (!fullscreenBtn) return;
  const active = Boolean(document.fullscreenElement);
  fullscreenBtn.setAttribute("aria-pressed", String(active));
  fullscreenBtn.textContent = active ? "Thoát toàn màn hình" : "Toàn màn hình";
}
fullscreenBtn?.addEventListener("click", () => {
  const toggle = document.fullscreenElement
    ? document.exitFullscreen?.()
    : document.documentElement.requestFullscreen?.();
  Promise.resolve(toggle).catch(() => {}).finally(syncFullscreenButton);
});
document.addEventListener("fullscreenchange", syncFullscreenButton);

const audioToggleBtn = $("btn-audio-toggle");
$("btn-audio-toggle")?.addEventListener("click", () => {
  speakerEnabled = !speakerEnabled;
  if (audioToggleBtn) {
    audioToggleBtn.setAttribute("aria-pressed", String(speakerEnabled));
    audioToggleBtn.textContent = speakerEnabled ? "Loa máy: BẬT" : "Loa máy: TẮT";
  }
  if (speakerEnabled) hardwareBuzzer.play("key");
});

$("btn-quick-power")?.addEventListener("click", () => {
  for (const binding of holdBindings) binding.cancel();
  if (session.deviceState.power === "off") {
    send({kind: "down", control: "power"});
    send({kind: "up", control: "power", durationMs: 120});
    send({kind: "tick", steps: 4});
  } else if (session.deviceState.power === "booting") {
    const remaining = Math.max(1, 4 - (session.deviceState.bootElapsed || 0));
    send({kind: "tick", steps: remaining});
  } else {
    send({kind: "down", control: "power"});
    send({kind: "up", control: "power", durationMs: 3200});
  }
});

function downloadJsonFile(fileName, text) {
  const blob = new Blob([text], {type: "application/json;charset=utf-8"});
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function setSettingsTransferStatus(state, message) {
  const status = $("settings-transfer-status");
  if (!status) return;
  if (state) status.dataset.state = state;
  else delete status.dataset.state;
  status.textContent = message;
}

$("btn-export-settings")?.addEventListener("click", () => {
  try {
    const text = exportFcv588SettingsText(session.deviceState.settings);
    downloadJsonFile(FCV588_SETTINGS_FILE_NAME, text);
    setSettingsTransferStatus("pass", "Đã lưu cấu hình máy ra tệp " + FCV588_SETTINGS_FILE_NAME + ".");
  } catch (err) {
    setSettingsTransferStatus("rejected", "Không thể xuất cấu hình: " + (err?.message ?? "lỗi dữ liệu"));
  }
});

$("import-settings-file")?.addEventListener("change", () => {
  const file = $("import-settings-file")?.files?.[0];
  if (file) {
    setSettingsTransferStatus("", "Đã chọn tệp " + file.name + " — nhấn Nạp cấu hình máy để áp dụng.");
  }
});

$("btn-import-settings")?.addEventListener("click", async () => {
  const importBtn = $("btn-import-settings");
  if (importBtn) importBtn.disabled = true;
  try {
    const file = $("import-settings-file")?.files?.[0];
    if (!file) throw new TypeError("Cần chọn tệp JSON cấu hình trước khi nạp");
    if (file.size === 0 || file.size > FCV588_SETTINGS_TRANSFER_MAX_BYTES) {
      throw new RangeError("Tệp JSON rỗng hoặc vượt giới hạn 18 KB");
    }
    const text = await file.text();
    const imported = importFcv588SettingsText(text);
    for (const binding of holdBindings) binding.cancel();
    const wasPowered = session.deviceState.power !== "off";
    let next = wasPowered ? reset(adapter, scenario) : session;
    next = dispatch(next, adapter, {kind: "restore-settings", settings: imported.settings}, scenario);
    if (wasPowered) {
      next = dispatch(next, adapter, {kind: "down", control: "power"}, scenario);
      next = dispatch(next, adapter, {kind: "up", control: "power", durationMs: 120}, scenario);
      next = dispatch(next, adapter, {kind: "tick", steps: 4}, scenario);
    }
    session = next;
    lessonAttempt = null;
    cachedTick = -1;
    frozenFrames.clear();
    drawChannel._paneCache?.clear();
    const canonicalEncoded = encodeFcvSettings(session.deviceState.settings);
    lastSettingsRef = session.deviceState.settings;
    lastObservedSettings = canonicalEncoded;
    let savedToBrowser = true;
    try {
      localStorage.setItem(FCV_SETTINGS_STORAGE_KEY, canonicalEncoded);
    } catch {
      savedToBrowser = false;
    }
    render();
    if (wasPowered && speakerEnabled) hardwareBuzzer.play("power-on");
    setSettingsTransferStatus(
      "pass",
      "Đã nạp cấu hình máy thành công" +
        (imported.legacyRevision ? " (profile " + imported.legacyRevision + " → " + adapter.revision + ")" : "") +
        (wasPowered ? " và khởi động lại áp dụng ngay" : "") +
        (savedToBrowser ? " (đã lưu trình duyệt)." : " (phiên hiện tại đã áp dụng; lưu trình duyệt bị chặn)."),
    );
  } catch (err) {
    setSettingsTransferStatus("rejected", "Từ chối tệp cấu hình: " + (err?.message ?? "không hợp lệ"));
  } finally {
    if (importBtn) importBtn.disabled = false;
  }
});

$("btn-export-replay-pair")?.addEventListener("click", () => {
  try {
    const pair = buildFcv588ReplayExportFiles(session, "P23_LOWER_BOTTOM");
    downloadJsonFile(pair.envelopeFileName, pair.envelopeText);
    setTimeout(() => downloadJsonFile(pair.sidecarFileName, pair.sidecarText), 250);
    setSettingsTransferStatus(
      "pass",
      "Đã xuất cặp Replay (" + pair.envelopeFileName + " + " + pair.sidecarFileName +
        " · " + session.events.length + " sự kiện).",
    );
  } catch (err) {
    setSettingsTransferStatus("rejected", "Không thể xuất cặp replay: " + (err?.message ?? "lỗi phiên"));
  }
});

$("btn-pause").addEventListener("click", () => {
  paused = !paused;
  render();
});
$("btn-step").addEventListener("click", () => send({kind: "tick", steps: 1}));
$("btn-reset").addEventListener("click", () => {
  for (const binding of holdBindings) binding.cancel();
  lessonAttempt = null;
  $("lesson-result").textContent =
    "Đã đặt lại phiên. Cần bắt đầu lượt thực hành mới trước khi đánh giá.";
  const retainedSettings = {...session.deviceState.settings};
  session = reset(adapter, scenario);
  // Teacher reset starts a new world/log but must not erase device preferences.
  session = dispatch(session, adapter,
    {kind: "restore-settings", settings: retainedSettings}, scenario);
  // Reset removes volatile option grants, not stored preferences. Match the
  // startup baseline so a later non-setting key cannot silently rewrite them.
  lastSettingsRef = session.deviceState.settings;
  lastObservedSettings=encodeFcvSettings(lastSettingsRef);
  cachedTick = -1;
  frozenFrames.clear();
  drawChannel._paneCache?.clear();
  $("validation-status").textContent =
    "Đã đặt lại thế giới, cảm biến và phiên học; giữ cấu hình máy, ghi sự kiện khôi phục mới.";
  render();
});
$("btn-replay").addEventListener("click", () => {
  try {
    const re = replay(adapter, scenario, createReplayEnvelope(session));
    const equal = sessionHash(re) === sessionHash(session);
    $("validation-status").textContent = equal
      ? "REPLAY PASS — trạng thái và sự kiện trùng khớp (" + session.events.length + " bước)."
      : "REPLAY FAIL — cần kiểm tra tính xác định.";
  } catch (err) {
    $("validation-status").textContent = "REPLAY REJECTED — " + err.message;
  }
});

// P27 separate D15 event preview, distinct from P26 final preview and LCD.
let archiveTimeline=null;
const timelinePanel=$("archive-timeline-panel");
const timelineCanvas=$("archive-timeline-canvas");
const timelineRange=$("archive-timeline-range");
const timelinePrev=$("archive-timeline-prev");
const timelineNext=$("archive-timeline-next");
const timelineStatus=$("archive-timeline-status");
function resetArchiveTimeline(){
  archiveTimeline=null;
  timelinePanel.hidden=true;
  timelineCanvas.hidden=true;
  timelineCanvas.width=432; // resets backing pixels and stale metadata.
  timelineCanvas.height=256;
  const context=timelineCanvas.getContext("2d",{alpha:false});
  if(context){
    context.fillStyle="#06182b";
    context.fillRect(0,0,timelineCanvas.width,timelineCanvas.height);
  }
  for(const key of ["projectionContract","bottomFraction","sourceClass",
    "step","prefixHash"])delete timelineCanvas.dataset[key];
  timelineRange.min="0";timelineRange.max="0";timelineRange.value="0";
  timelineRange.disabled=true;timelinePrev.disabled=true;timelineNext.disabled=true;
  timelineStatus.textContent="Chưa có timeline.";
}
function renderArchiveTimelineStep(timeline,index){
  const frame=timeline.select(index);
  // Browser text antialiasing can differ on the first draw to display:none.
  // Reveal only genuinely renderable synthetic canvas before painting.
  timelineCanvas.hidden=!frame.visual.renderable;
  timelineCanvas.width=432;
  timelineCanvas.height=256;
  for(const key of ["projectionContract","bottomFraction","sourceClass",
    "step","prefixHash"])delete timelineCanvas.dataset[key];
  if(frame.visual.renderable){
    // D15 status/legend supplies labels; keep per-step canvas raster
    // independent of browser-native font antialiasing on the first paint.
    renderFcv588ArchiveBZViewer(timelineCanvas,frame.visual,{showTextLabels:false});
  }
  timelineCanvas.dataset.step=String(frame.index);
  timelineCanvas.dataset.prefixHash=frame.prefixSessionHash;
  timelineRange.value=String(frame.index);
  timelinePrev.disabled=frame.index===0;
  timelineNext.disabled=frame.index===frame.total;
  const label=frame.eventControl
    ? frame.eventKind+" / "+frame.eventControl : frame.eventKind;
  timelineStatus.textContent="Bước "+frame.index+"/"+frame.total+
    " · "+label+" · tick "+frame.worldTick+" · mode "+frame.activeMode+
    " · POWER "+frame.power+" · prefix "+frame.prefixSessionHash+
    (frame.visual.renderable ? " · BZ tổng hợp "+
      frame.presentationContract+" (không phải LCD OEM)." :
      " · không dựng BZ khi màn hình chưa ở Bottom Zoom đang hoạt động.");
}
function moveArchiveTimeline(index){
  if(!archiveTimeline)return;
  try{
    renderArchiveTimelineStep(archiveTimeline,index);
  }catch(err){
    resetArchiveTimeline();
    const status=$("archive-replay-status");
    for(const key of ["contract","profileRevision","sessionHash","eventCount",
      "simTick","bottomFraction"])delete status.dataset[key];
    status.dataset.state="rejected";
    status.textContent="TIMELINE REJECTED — "+(err?.message??"Không thể dựng bước");
    $("archive-replay-details").hidden=true;
    $("archive-bz-viewer").hidden=true;
    $("archive-zoom-track").hidden=true;
    const viewer=$("archive-bz-canvas");
    viewer.width=432;viewer.height=256;
    for(const key of ["projectionContract","bottomFraction","sourceClass"])
      delete viewer.dataset[key];
  }
}
timelinePrev.addEventListener("click",()=>{
  if(archiveTimeline)moveArchiveTimeline(Number(timelineRange.value)-1);
});
timelineNext.addEventListener("click",()=>{
  if(archiveTimeline)moveArchiveTimeline(Number(timelineRange.value)+1);
});
timelineRange.addEventListener("change",()=>{
  if(archiveTimeline)moveArchiveTimeline(Number(timelineRange.value));
});

// P25 D15 file-only archive validator. No assignment to live session,
// localStorage, active LCD displayContract, timer or event log.
const archiveButton=$("archive-replay-button");
archiveButton.addEventListener("click",async()=>{
  resetArchiveTimeline(); // Fail closed for a new pair, including invalid files.
  const status=$("archive-replay-status");
  const details=$("archive-replay-details");
  const zoomTrack=$("archive-zoom-track");
  details.hidden=true;
  zoomTrack.hidden=true;
  const bzViewer=$("archive-bz-viewer"),bzCanvas=$("archive-bz-canvas");
  bzViewer.hidden=true;
  for(const name of ["projectionContract","bottomFraction","sourceClass"])
    delete bzCanvas.dataset[name];
  const bzCtx=bzCanvas.getContext("2d",{alpha:false});
  if(bzCtx)bzCtx.clearRect(0,0,bzCanvas.width,bzCanvas.height);
  for(const name of ["contract","profileRevision","sessionHash","eventCount",
    "simTick","bottomFraction"])delete status.dataset[name];
  status.dataset.state="pending";
  status.textContent="Đang kiểm tra archive cục bộ...";
  archiveButton.disabled=true;
  try{
    const envelope=$("archive-envelope-file").files?.[0];
    const sidecar=$("archive-sidecar-file").files?.[0];
    if(!envelope || !sidecar)throw new TypeError("Cần chọn đủ hai file JSON");
    if(envelope.size===0 || envelope.size>ARCHIVE_ENVELOPE_MAX_BYTES ||
       sidecar.size===0 || sidecar.size>ARCHIVE_SIDECAR_MAX_BYTES)
      throw new RangeError("File JSON rỗng hoặc vượt giới hạn dung lượng");
    const [envelopeText,sidecarText]=await Promise.all([
      envelope.text(),sidecar.text(),
    ]);
    const result=decodeFcv588ArchivePair(envelopeText,sidecarText);
    status.dataset.state="pass";
    status.dataset.contract=result.presentationContract;
    status.dataset.profileRevision=result.profileRevision;
    status.dataset.sessionHash=result.sessionHash;
    status.dataset.eventCount=String(result.eventCount);
    status.dataset.simTick=String(result.simTick);
    status.textContent="ARCHIVE REPLAY PASS — đã kiểm tra envelope + sidecar; không xác thực nguồn gốc.";
    $("archive-replay-contract").textContent="Phiên bản trình chiếu: "+
      result.presentationContract+" · profile "+result.profileRevision;
    $("archive-replay-summary").textContent="Session hash: "+result.sessionHash+
      " · "+result.eventCount+" sự kiện · tick "+result.simTick+
      " (phiên đang chạy không thay đổi).";
    if(result.zoomPreview){
      // P26 model validates the same bounded pair again and paints only
      // its D15-owned canvas. The live session/LCD is never reassigned.
      const bzModel=projectFcv588ArchiveBZViewer(envelopeText,sidecarText);
      if(bzModel.summary.sessionHash!==result.sessionHash ||
         bzModel.summary.presentationContract!==result.presentationContract)
        throw new Error("P26 archive replay identity/contract drift");
      if(bzModel.renderable){
        renderFcv588ArchiveBZViewer(bzCanvas,bzModel);
        $("archive-bz-view-status").textContent=
          "Đã dựng dữ liệu tổng hợp "+result.presentationContract+
          " (BZ bên trái, hình thường bên phải). Không phải ảnh LCD OEM hoặc ghi hình lịch sử.";
        bzViewer.hidden=false;
        const z=result.zoomPreview;
        status.dataset.bottomFraction=String(z.bottomFraction);
        $("archive-zoom-bottom").style.top=(z.bottomFraction*100)+"%";
        zoomTrack.setAttribute("aria-label","Sơ đồ Bottom Zoom tổng hợp: đáy tại "+
          Math.round(z.bottomFraction*100)+"% chiều cao, không phải ảnh OEM");
        zoomTrack.hidden=false;
        $("archive-replay-zoom-summary").textContent=
          "BZ nguồn synthetic: đáy "+z.bottomDepthM.toFixed(2)+" m · cửa sổ bắt đầu "+
          z.startDepthM.toFixed(2)+" m · tỉ lệ đáy "+Math.round(z.bottomFraction*100)+
          "%. Chỉ là sơ đồ D15, không phải LCD OEM.";
      }else{
        $("archive-replay-zoom-summary").textContent=
          "Archive có cấu hình Bottom Zoom nhưng máy chưa POWER ON hoặc mode chưa ở LF-ZOOM/HF-ZOOM. Không dựng ảnh BZ lịch sử.";
      }
    }else{
      $("archive-replay-zoom-summary").textContent=
        "Archive không chọn Bottom Zoom; không tạo hình học BZ giả.";
    }
    // Only publish validated timeline after the P24/P25/P26 readback passed.
    const candidate=createFcv588ArchiveTimeline(envelopeText,sidecarText);
    timelineRange.max=String(candidate.eventCount);
    details.hidden=false;
    timelinePanel.hidden=false;
    renderArchiveTimelineStep(candidate,candidate.eventCount);
    archiveTimeline=candidate;
    timelineRange.disabled=candidate.eventCount===0;
  }catch(err){
    resetArchiveTimeline();
    bzViewer.hidden=true;
    // Defense in depth: an invalid redraw must not retain old raster bytes.
    let clearWarning="";
    try{
      bzCanvas.getContext("2d",{alpha:false})
        ?.clearRect(0,0,bzCanvas.width,bzCanvas.height);
    }catch(clearErr){
      clearWarning=" (không thể xóa canvas BZ: "+(clearErr?.message??"lỗi đồ họa")+")";
    }
    $("archive-bz-view-status").textContent=
      "Không có bản dựng BZ hợp lệ cho lần nhập này."+clearWarning;
    for(const name of ["projectionContract","bottomFraction","sourceClass"])
      delete bzCanvas.dataset[name];
    details.hidden=true;
    zoomTrack.hidden=true;
    for(const name of ["contract","profileRevision","sessionHash","eventCount",
      "simTick","bottomFraction"])delete status.dataset[name];
    status.dataset.state="rejected";
    status.textContent="ARCHIVE REPLAY REJECTED — "+(err?.message??"Không thể đọc archive");
  }finally{archiveButton.disabled=false;}
});

const shortHoldPress = control => {
  if (Object.hasOwn(session.heldControls, control)) return;
  send({kind: "down", control});
  send({kind: "up", control, durationMs: 120});
};
const shortcuts = {
  ArrowUp: () => pad("up"), ArrowDown: () => pad("down"),
  ArrowLeft: () => pad("left"), ArrowRight: () => pad("right"),
  Escape: () => press("menu"), Enter: () => press("enter"),
  r: () => press("range"), R: () => press("range"),
  g: () => send({kind: "push", control: "gain"}), G: () => send({kind: "push", control: "gain"}),
  m: () => press("mark"), M: () => press("mark"),
  f: () => shortHoldPress("func"), F: () => shortHoldPress("func"),
  b: () => shortHoldPress("power"), B: () => shortHoldPress("power"),
  "[": () => rotate("mode", -1), "]": () => rotate("mode", 1),
  "-": () => rotate("gain", -1), "=": () => rotate("gain", 1),
};
document.addEventListener("keydown", ev => {
  if (!shouldRouteFcvShortcut(ev)) return;
  const action = shortcuts[ev.key];
  if (!action) return;
  ev.preventDefault();
  action();
});
// One quantized runtime timer: display modal time is logged independently from
// a teacher-paused synthetic world. No Date.now-driven reducer mutation.
let worldIntervalMs = 0;
setInterval(() => {
  if (["mode", "brill", "power-hold"].includes(session.deviceState.overlay?.kind)) {
    send({kind: "ui-tick", elapsedMs: 250});
  }
  if (gainHudUntil > 0 && Date.now() >= gainHudUntil) {
    gainHudUntil = 0;
    render();
  }
  if (!paused || session.deviceState.power === "booting") {
    worldIntervalMs += 250;
    if (worldIntervalMs >= 1000) {
      worldIntervalMs = 0;
      send({kind: "tick", steps: 1});
    }
  }
}, 250);
const storageStatus = restoreSettingsOnReload();
if (storageStatus) $("validation-status").textContent = storageStatus;
// D15 is a separate instructor UI. Moving its existing DOM nodes once never
// enters session events/replay and never alters the OEM-lookalike face.
bindInstructorTabs(document.querySelector(".training-panel"));
render();
