# Plan: FURUNO FCV-588 Realistic Synthetic Marine Data & Scenario Engine (`v1.2.0-fcv588`)

## 1. Current State Assessment
- `TRAINING_SCENARIO` (`fcv588-demo-depth-001`) previously generated only **one** fixed synthetic waveform:
  - Depth fixed around `49.6 m ± 5 m` sine wave;
  - 3 identical circular fish blobs repeating every 60 s;
  - Static `Rock` (`0.6`) bottom classification that never changes along the track;
  - Static ownship speed (`7.0 kn`), course (`90°`), and cold temperature (`18.0 °C`), with `navigation` & `virtualMounting` OFF at boot.
- Missing: realistic multi-environment seabed profiles, fish arches, second-bottom echoes, thermoclines, sea-state clutter, dynamic bottom geology along track, live environmental parameter controls, and multi-scenario replay support.

## 2. Target Architecture (Zero-Regression)
1. **Opt-In Physics-Inspired Acoustic & Environment Extensions (`src/core/scenario.mjs`)**
   - Keep `TRAINING_SCENARIO` byte-for-byte immutable so all 670 existing tests and historical replay hashes remain 100% intact.
   - Add opt-in `terrainProfile` support in `bottomDepthAt()` (shoaling slopes, coral/rock pinnacles, continental shelf drop-off, wave heave).
   - Add opt-in `dynamicBottomZones` + `bottomClassificationAt(scenario, step)` so seabed composition (`Mud`, `Sand`, `Gravel`, `Rock`) evolves authentically along track and drives the 16-column scrolling `Bottom Discrimination` strip.
   - Add opt-in `acousticProfile` in `rawEchoLevel()` (bottom hardness tail thickness, 2nd-bottom multiple echo, 50/200 kHz beam-width fish arches & baitballs, thermocline layer, sea-state surface aeration/clutter, and interference spikes).
   - Add opt-in `dynamicOwnship` in `observeTrainingStatus()` (realistic speed/course drift & thermal front variation for `NAV1`/`NAV2`/`Temp Graph`).
2. **6 Vietnamese Maritime Scenarios + Live Custom Generator (`src/devices/fcv588/scenarios.mjs`)**
   - `fcv588-demo-depth-001`: Default classroom baseline (`TRAINING_SCENARIO`).
   - `fcv588-vungtau-harbor-shoal`: Luồng cảng Vũng Tàu (shoaling `28 m → 7.5 m`, Mud/Sand, 2nd echo, shallow alarm training).
   - `fcv588-truongsa-coral-reef`: Rạn san hô / đá ngầm (`65 m → 14 m → 90 m`, Sand→Gravel→Rock, large reef fish `35–85 cm`).
   - `fcv588-coastal-fishing-grounds`: Ngư trường ven bờ (`32–48 m`, curved fish arches, dense baitballs, `22 m` thermocline, dynamic sea temp `27.4 °C`).
   - `fcv588-deep-continental-shelf`: Thềm lục địa biển sâu (`90 → 230 m`, Gravel→Mud, deep midwater targets, LF vs HF penetration).
   - `fcv588-rough-sea-clutter`: Sóng gió cấp 5–6 (`seaState: 4`, heavy surface aeration clutter + interference, `Clutter`/`TVG`/`IR` practice).
   - `createCustomFcv588Scenario(base, overrides)`: Live deterministic tuning of depth, variation, bottom type, fish density, sea state, vessel speed, and water temperature.
3. **D15 Instructor Scenario & Live Environment Console + Archive Replay**
   - Add `#scenario-generator-panel` inside D15 Fixtures tab (`web/index.html`, `web/app.mjs`, `web/styles.css`) — zero changes inside `.device-frame`.
   - Switching to realistic scenarios 2..6 automatically enables `navigation` + `virtualMounting` fixtures (and offers 1-click "Bật đủ dữ liệu tàu & đầu dò thực tế") while keeping initial boot on `TRAINING_SCENARIO` unchanged.
   - Resolve multi-scenario IDs inside `web/fcv588-archive-import.mjs`, `web/fcv588-archive-bz-viewer.mjs`, and `web/fcv588-archive-timeline.mjs`.
4. **Verification, Packaging & Release (`v1.2.0-fcv588`)**
   - Add comprehensive unit & deterministic replay tests (`test/fcv588-v1-2-0-realistic-scenarios.test.mjs`).
   - Sync Electron, rebuild Standalone HTML, run full Node/Python/Electron/Audit suite + live Chrome CDP visual check across multiple scenarios, update 3 competition `.docx` files, merge PR via green Ubuntu+Windows CI, and publish permanent GitHub Release `v1.2.0-fcv588`.
