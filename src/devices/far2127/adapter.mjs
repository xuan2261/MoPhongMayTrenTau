/**
 * FURUNO FAR-2127 Marine Radar — Deeply Frozen Core Device Adapter.
 *
 * PUBLIC REFERENCE / NOT HARDWARE VALIDATED / TRAINING ONLY.
 * Conforms 100% to src/core/{protocol,session,device-runtime}.mjs.
 */
import {
  FAR2127_ID,
  FAR2127_PROFILE_REVISION,
  FAR2127_PROFILE,
  FAR2127_CONTROLS,
  FAR2127_HOLD_THRESHOLDS_MS,
  FAR2127_FIXTURES,
  FAR2127_GESTURES,
  deepFreeze,
} from "./spec.mjs";
import {
  initialFar2127State,
  reduceFar2127,
  probeFar2127,
} from "./model.mjs";

export const FAR2127_ADAPTER = deepFreeze({
  id: FAR2127_ID,
  revision: FAR2127_PROFILE_REVISION,
  profile: FAR2127_PROFILE,
  controls: FAR2127_CONTROLS,
  holdThresholdMs: FAR2127_HOLD_THRESHOLDS_MS,
  fixtures: FAR2127_FIXTURES,
  gestures: FAR2127_GESTURES,
  initial: initialFar2127State,
  reduce: reduceFar2127,
  probe: probeFar2127,
});
