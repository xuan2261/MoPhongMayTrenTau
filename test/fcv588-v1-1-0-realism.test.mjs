import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {FCV588_ADAPTER as adapter} from "../src/devices/fcv588/adapter.mjs";
import {createSession,dispatch} from "../src/core/session.mjs";
import {TRAINING_SCENARIO} from "../src/core/scenario.mjs";
import {advanceFcvPictureHistory} from "../src/devices/fcv588/echo-projection.mjs";
import {
  classifyFcvHardwareSound,
  createFcvHardwareBuzzer,
  SOUND_PATTERNS,
} from "../web/key-feedback.mjs";

const send=(s,input)=>dispatch(s,adapter,input,TRAINING_SCENARIO);
const rotate=(s,control,steps)=>send(s,{kind:"rotate",control,steps});
const pad=(s,direction)=>send(s,{kind:"pad",control:"trackpad",direction});

function boot(){
  let s=createSession(adapter,TRAINING_SCENARIO);
  for(const input of [
    {kind:"down",control:"power"},
    {kind:"up",control:"power",durationMs:100},
    {kind:"tick",steps:4},
  ])s=send(s,input);
  return s;
}

function soundingAlarm(alarm1Sound="Sound1"){
  let s=createSession(adapter,TRAINING_SCENARIO);
  s=send(s,{kind:"restore-settings",settings:{
    ...s.deviceState.settings,
    alarm1:"On",
    alarm1Sound,
    transducer:"525STID-PWD",
    draft:"1",
    bottomDiscrimination:"Graphic",
  }});
  for(const input of [
    {kind:"down",control:"power"},
    {kind:"up",control:"power",durationMs:100},
    {kind:"tick",steps:4},
    {kind:"training-fixture",fixture:"virtualMounting",enabled:true},
    {kind:"tick",steps:1},
  ])s=send(s,input);
  assert.deepEqual(s.deviceState.alarms.activeIds,["ALARM1"]);
  assert.equal(s.deviceState.alarms.audible,true);
  return s;
}

test("v1.1.0: advanceFcvPictureHistory shifts columnBottoms in lockstep with pixels across Pic. Advance and TX Rate",()=>{
  const mkBottom=d=>({present:true,depthM:d});
  const frame=(val,bottom)=>({
    columns:4,rows:2,frequencyKhz:50,projectionKey:"k1",
    pixels:new Uint8Array([val,val,val,val,val,val,val,val]),
    columnBottoms:[mkBottom(bottom-3),mkBottom(bottom-2),mkBottom(bottom-1),mkBottom(bottom)],
  });
  let h=advanceFcvPictureHistory(null,frame(10,40),{settings:{pictureAdvance:"1x",txRate:"10"}},1);
  assert.deepEqual(h.columnBottoms.map(b=>b.depthM),[37,38,39,40]);

  // Stop freezes both echo pixels and columnBottoms
  const stopped=advanceFcvPictureHistory(h,frame(99,88),{settings:{pictureAdvance:"Stop",txRate:"10"}},2);
  assert.deepEqual(stopped.columnBottoms.map(b=>b.depthM),[37,38,39,40]);
  assert.equal(stopped.pixels[3],10);

  // 4x shifts 4 columns left and fills from newest frame columnBottoms
  const fast=advanceFcvPictureHistory(h,frame(50,60),{settings:{pictureAdvance:"4x",txRate:"10"}},2);
  assert.deepEqual(fast.columnBottoms.map(b=>b.depthM),[57,58,59,60]);
  assert.equal(fast.pixels[0],50);

  // 1/2 skips odd steps and advances 1 column on even steps, keeping columnBottoms aligned
  let slow=advanceFcvPictureHistory(h,frame(22,55),{settings:{pictureAdvance:"1/2",txRate:"10"}},2);
  assert.deepEqual(slow.columnBottoms.map(b=>b.depthM),[37,38,39,40]);
  slow=advanceFcvPictureHistory(slow,frame(22,55),{settings:{pictureAdvance:"1/2",txRate:"10"}},3);
  assert.deepEqual(slow.columnBottoms.map(b=>b.depthM),[38,39,40,55]);
  assert.equal(slow.pixels[3],22);

  // TX Rate S (0.5 factor) advances 1 column after 2 ticks, keeping columnBottoms aligned
  let halfTx=advanceFcvPictureHistory(h,frame(77,90),{settings:{pictureAdvance:"1x",txRate:"S"}},2);
  assert.deepEqual(halfTx.columnBottoms.map(b=>b.depthM),[37,38,39,40]);
  halfTx=advanceFcvPictureHistory(halfTx,frame(77,90),{settings:{pictureAdvance:"1x",txRate:"S"}},3);
  assert.deepEqual(halfTx.columnBottoms.map(b=>b.depthM),[38,39,40,90]);
});

test("v1.1.0: distinct Sound1, Sound2, Sound3 hardware alarm buzzer patterns",()=>{
  assert.ok(Array.isArray(SOUND_PATTERNS.alarm) && SOUND_PATTERNS.alarm.length>=2);
  assert.ok(Array.isArray(SOUND_PATTERNS.alarm2) && SOUND_PATTERNS.alarm2.length===3);
  assert.ok(Array.isArray(SOUND_PATTERNS.alarm3) && SOUND_PATTERNS.alarm3.length>=2);

  for(const [setting,expected] of [
    ["Sound1","alarm"],
    ["Sound2","alarm2"],
    ["Sound3","alarm3"],
  ]){
    const s=soundingAlarm(setting);
    const kind=classifyFcvHardwareSound(
      s.deviceState,
      s.deviceState,
      {kind:"tick",steps:1},
      {audible:true,activeIds:["ALARM1"]},
      {speakerEnabled:true},
    );
    assert.equal(kind,expected,`alarm1Sound=${setting} must map to ${expected}`);
  }

  // Headless buzzer plays all 3 alarm patterns cleanly without throwing
  const played=[];
  class FakeAudioContext{
    constructor(){this.state="running";this.currentTime=0;this.destination={};}
    createOscillator(){
      const osc={
        type:"square",
        frequency:{value:0},
        connect(){},
        start(t){played.push({f:osc.frequency.value,t,type:osc.type});},
        stop(){},
      };
      return osc;
    }
    createGain(){
      return {
        gain:{setValueAtTime(){},exponentialRampToValueAtTime(){}},
        connect(){},
      };
    }
  }
  const buzzer=createFcvHardwareBuzzer({createAudioContext:()=>new FakeAudioContext()});
  for(const kind of ["alarm","alarm2","alarm3"]){
    assert.equal(buzzer.play(kind),true);
  }
  assert.equal(played.length,7);
});

test("v1.1.0: rotating GAIN or MODE knob silences active audible alarm per Manual §1.18",()=>{
  let sGain=soundingAlarm();
  const prevOffset=sGain.deviceState.autoGainOffset;
  sGain=rotate(sGain,"gain",1);
  assert.equal(sGain.deviceState.alarms.audible,false,"rotating GAIN must silence audible alarm");
  assert.equal(sGain.deviceState.alarms.visualActive,true,"visual alarm remains active");
  assert.equal(sGain.deviceState.autoGainOffset,prevOffset+1,"GAIN rotation still takes effect");

  let sMode=soundingAlarm();
  sMode=rotate(sMode,"mode",1);
  assert.equal(sMode.deviceState.alarms.audible,false,"rotating MODE must silence audible alarm");
  assert.equal(sMode.deviceState.overlay?.kind,"mode","MODE overlay still opens");
});

test("v1.1.0: TrackPad left hides active VRM on base sonar screen without affecting inactive VRM",()=>{
  let s=boot();
  assert.equal(s.deviceState.vrmVisible,false);
  const before=s.deviceState;
  s=pad(s,"left");
  assert.equal(s.deviceState.vrmVisible,false);
  assert.equal(s.deviceState.vrmDepthM,before.vrmDepthM);

  s=pad(s,"down");
  assert.equal(s.deviceState.vrmVisible,true);
  s=pad(s,"left");
  assert.equal(s.deviceState.vrmVisible,false,"TrackPad left hides active VRM");
});

test("v1.1.0: hardware-realism UI contract in web/app.mjs and web/styles.css",async()=>{
  const [app,css]=await Promise.all([
    readFile(new URL("../web/app.mjs",import.meta.url),"utf8"),
    readFile(new URL("../web/styles.css",import.meta.url),"utf8"),
  ]);
  // A-Scope palette-colored bars & depth tick shift
  assert.match(app,/const labelX=tickEdgeX-48/);
  assert.match(app,/getFcvDisplayPalette\(settings\)/);
  // Scrolling 16-column Bottom Discrimination strip + D04 Vietnamese labels
  assert.match(app,/const cols=16,colW=stripW\/cols;/);
  assert.match(app,/LOAI DAY/);
  // zoom2.jpg authentic blue fish silhouette + crimson size text
  assert.match(app,/fillStyle = lightPalette \? "#c81818" : "#ff6b6b"/);
  assert.match(app,/FISH SIZE/);
  // Split-pane aware VRM + transient Gain HUD bar
  assert.match(app,/const vrmStartX = state\.mode\.includes\("ZOOM"\)/);
  assert.match(app,/gainHudUntil = Date\.now\(\) \+ 2500/);
  // On-LCD power-hold countdown & §3.7 Diagnostics self-test (no invented firmware)
  assert.match(app,/HOLD POWER TO SHUT OFF/);
  assert.match(app,/const fwText = overlay\.firmwareInstalled \?\? "--";/);
  // Power-hold dual-clock race guard & keypad BRILL backlight sync
  assert.match(app,/for \(const binding of holdBindings\) binding\.cancel\(\);/);
  assert.match(app,/--fcv-key-backlight/);
  assert.match(css,/--fcv-key-backlight/);
  // Pause-independent cold/reboot tick progression
  assert.match(app,/!paused \|\| session\.deviceState\.power === "booting"/);
});
