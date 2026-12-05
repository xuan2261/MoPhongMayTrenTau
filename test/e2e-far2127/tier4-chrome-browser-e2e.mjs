/**
 * FURUNO FAR-2127 Opaque-Box E2E Suite — Tier 4B (Live Headless Chrome CDP Verification)
 * 10 Real Headless Chrome CDP Tests covering HTTP /far2127, Dual RCU-014/015 UI,
 * Trackball + SXGA Interactive Screen Boxes + Guidance Box, Rotary Controls + 6 Palettes,
 * ARPA/Target List/Trial Maneuver, 5-Tab WAI-ARIA D15 + EN/VI, Focus Mode + prefers-reduced-motion
 * + 0.00px CLS + >=44px Touch Targets + forced-colors, Settings/Replay + Audio,
 * Offline file:// Standalone Bundle, and Live / & /mdc2060 Non-Regression + Electron Isolation
 * (T4-015..T4-024, 10 tests).
 *
 * STRICT OPAQUE-BOX: ZERO top-level imports of src/devices/far2127/* or web/far2127/*.
 * Always uses ephemeral loopback ports (helpers/loopback-server.mjs) and short /tmp Chrome
 * profiles (helpers/cdp-browser.mjs).
 */
import assert from "node:assert/strict";
import {existsSync} from "node:fs";
import {readdir} from "node:fs/promises";
import path from "node:path";
import {withCdpFilePage, withCdpHttpPage} from "./helpers/cdp-browser.mjs";
import {withLoopbackServer} from "./helpers/loopback-server.mjs";
import {REPO_ROOT, loadScenarios, loadSpec, readWorkspaceText} from "./helpers/module-loader.mjs";
import {findScreenBoxCenter, initialMaritimeWorldState} from "./helpers/session-driver.mjs";
import {latLonToLocalNm, normalizeDeg360} from "./helpers/signal-oracle.mjs";

export const TIER = 4;
export const SUITE = "tier4-chrome-browser-e2e";

const SXGA_CANVAS_SELECTOR = 'canvas[width="1280"][height="1024"], canvas';
const MANDATORY_NOTICE = "PUBLIC REFERENCE / NOT HARDWARE VALIDATED / TRAINING ONLY";

const POWER_MATCHER = "^power$|\\bPOWER\\b";
const STBY_TX_MATCHER = "^stby_tx$|STBY.*TX|TX.*STBY";
const SKIP_WARMUP_MATCHER = "bỏ qua sấy|skip\\s*warm|skip\\s*preheat";
const STEP_1S_MATCHER = "\\+1\\s*s|\\+1\\s*giây|step\\s*1";
const PAUSE_MATCHER = "tạm\\s*dừng|\\bpause\\b";
const RESUME_MATCHER = "tiếp\\s*tục|\\bresume\\b|\\bplay\\b";
const MENU_MATCHER = "^menu$|\\bMENU\\b";
const RCU_SWITCH_MATCHER = "^rcu_switch$|rcu[- ]?01[45]|switch\\s*rcu|chuyển\\s*bàn";

const REPLAY_FAIL_RE = /\b(?:fail|failed|error|invalid|mismatch|rejected)\b|lỗi|không khớp|từ chối/i;
const REPLAY_PASS_RE = /replay.{0,60}(?:pass|khớp|trùng khớp|hợp lệ|verified|\bok\b)|(?:pass|khớp|trùng khớp|hợp lệ|verified).{0,60}replay|\bPASS\b|\bVERIFIED\b/i;
const SETTINGS_REJECT_RE = /lỗi|từ chối|thất bại|không thể|chưa thể|không hợp lệ|chưa hợp lệ|rejected|error|invalid|fail|cannot|unable/i;
const SETTINGS_RESTORE_RE = /khôi phục|đã nạp|nạp cấu hình|cấu hình.*hợp lệ|restored|imported|loaded|applied/i;

// ============================================================================
// Shared Semantic Browser Expressions & Anti-Sweep-Drift Helpers
// ============================================================================

const CLICK_DECK_CONTROL_EXPR = `((matcherSource) => {
  const re = new RegExp(matcherSource, "i");
  const aside = document.querySelector("aside");
  const candidates = Array.from(document.querySelectorAll("button, [role='button']"))
    .filter(el => (!aside || !aside.contains(el)) && !el.closest("[role='toolbar']") && !el.closest("[hidden]"));
  const hit = candidates.find(el =>
    re.test(el.dataset.control ?? "") ||
    re.test(el.getAttribute("aria-label") ?? "") ||
    re.test(el.textContent ?? "")
  );
  if (!hit) return false;
  hit.click();
  return true;
})`;

const CLICK_ANY_BUTTON_EXPR = `((matcherSource) => {
  const re = new RegExp(matcherSource, "i");
  const candidates = Array.from(document.querySelectorAll("button, [role='button']"))
    .filter(el => !el.closest("[hidden]") && getComputedStyle(el).display !== "none");
  const hit = candidates.find(el =>
    re.test(el.dataset.control ?? "") ||
    re.test(el.getAttribute("aria-label") ?? "") ||
    re.test(el.textContent ?? "")
  );
  if (!hit) return false;
  hit.click();
  return true;
})`;

const CLICK_ASIDE_BUTTON_EXPR = `((matcherSource) => {
  const re = new RegExp(matcherSource, "i");
  const aside = document.querySelector("aside");
  if (!aside) return false;
  const tabs = Array.from(aside.querySelectorAll("[role='tab']"));
  const findBtn = () => Array.from(aside.querySelectorAll("button")).find(b =>
    b.getAttribute("role") !== "tab" &&
    !b.closest("[hidden]") &&
    getComputedStyle(b).display !== "none" &&
    (re.test(b.getAttribute("aria-label") ?? "") || re.test(b.textContent ?? ""))
  );
  let btn = findBtn();
  if (!btn) {
    for (const tab of tabs) {
      tab.click();
      btn = findBtn();
      if (btn) break;
    }
  }
  if (!btn) return false;
  btn.click();
  return true;
})`;

const POWER_DECK_LOCATOR_EXPR = `(() => {
  const aside = document.querySelector("aside");
  return Array.from(document.querySelectorAll("button, [role='button']"))
    .filter(el => (!aside || !aside.contains(el)) && !el.closest("[role='toolbar']") && !el.closest("[hidden]"))
    .find(el => /^power$|\\bPOWER\\b/i.test(
      (el.dataset.control ?? "") + " " + (el.getAttribute("aria-label") ?? "") + " " + (el.textContent ?? "")
    )) ?? null;
})()`;

async function readVisibleUiSnapshot(page) {
  return page.evaluate(`(() => {
    const isVisible = el => Boolean(
      el &&
      !el.closest("[hidden]") &&
      getComputedStyle(el).display !== "none" &&
      getComputedStyle(el).visibility !== "hidden"
    );
    const liveNodes = Array.from(document.querySelectorAll(
      "[role='status'], [aria-live], .d15-live-rail, .guidance-box, [data-guidance], [data-telemetry], [data-rcu], .rcu-deck, .instructor-telemetry, .device-frame [data-status]"
    )).filter(isVisible);
    const text = liveNodes.map(el => (el.textContent ?? "").replace(/\\s+/g, " ").trim()).filter(Boolean).join(" | ");
    const rcuEl = document.querySelector("[data-rcu], [data-rcu-variant], .rcu-deck");
    const rcuAttr = rcuEl ? (rcuEl.getAttribute("data-rcu") ?? rcuEl.getAttribute("data-rcu-variant") ?? rcuEl.className ?? "") : "";
    const evMatch = text.match(/(?:sự\\s*kiện|events?|seq)\\s*[:#]?\\s*(\\d+)/i);
    const eventCount = evMatch ? Number(evMatch[1]) : null;
    const rngMatch = text.match(/(?:range|thang\\s*đo)\\s*[:=]?\\s*([0-9]+(?:\\.[0-9]+)?\\s*(?:NM|km|sm)?)/i);
    const rangeText = rngMatch ? rngMatch[1].trim() : "";
    const hdgMatch = text.match(/(?:HDG|hướng\\s*mũi)\\s*[:=]?\\s*([0-9]+(?:\\.[0-9]+)?)/i);
    const hdgText = hdgMatch ? hdgMatch[1] : "";
    const sogMatch = text.match(/(?:SOG|SPD|tốc\\s*độ)\\s*[:=]?\\s*([0-9]+(?:\\.[0-9]+)?)/i);
    const sogText = sogMatch ? sogMatch[1] : "";
    const menuVisible = Boolean(
      Array.from(document.querySelectorAll("[data-menu-open='true'], .menu-overlay, [role='menu']")).find(isVisible) ||
      /MAIN\\s*MENU|1\\s*ECHO|9\\s*TEST/i.test(text)
    );
    return {text, rcuAttr, eventCount, rangeText, hdgText, sogText, menuVisible};
  })()`);
}

async function sxgaBoxToViewportPoint(page, sxgaX, sxgaY) {
  const pt = await page.evaluate(`(() => {
    const canvas = document.querySelector(${JSON.stringify(SXGA_CANVAS_SELECTOR)});
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0 && canvas.width > 0 && canvas.height > 0)) return null;
    return {
      x: rect.left + (${sxgaX} / canvas.width) * rect.width,
      y: rect.top + (${sxgaY} / canvas.height) * rect.height,
      rect: {left: rect.left, top: rect.top, width: rect.width, height: rect.height},
    };
  })()`);
  assert.ok(pt, `Failed to map SXGA coordinate (${sxgaX}, ${sxgaY}) to viewport`);
  return pt;
}

function findScreenBoxRect(boxId, boxes) {
  const b = Array.isArray(boxes) ? boxes.find(it => it && it.id === boxId) : boxes?.[boxId];
  assert.ok(b && Number.isFinite(b.x) && Number.isFinite(b.y) && b.w > 0 && b.h > 0, `Screen box "${boxId}" missing valid rect`);
  return b;
}

const READ_RCU_DECK_STATE_EXPR = `(() => {
  const rcuRoot = document.querySelector("[data-rcu], [data-rcu-variant], .rcu-deck");
  const rcuAttr = (rcuRoot?.getAttribute("data-rcu") ?? rcuRoot?.getAttribute("data-rcu-variant") ?? "").trim();
  const isVis = el => !el.closest("[hidden]") && getComputedStyle(el).display !== "none" && getComputedStyle(el).visibility !== "hidden";
  const rcu014OnlyCount = Array.from(document.querySelectorAll("[data-control='keypad'], [data-rcu-only='RCU-014'], .rcu014-only"))
    .filter(isVis).length;
  const aside = document.querySelector("aside");
  const visibleDeckControls = Array.from(document.querySelectorAll("button, [role='button'], input[type='range'], [role='slider']"))
    .filter(el => (!aside || !aside.contains(el)) && !el.closest("[role='toolbar']") && isVis(el)).length;
  return {rcuAttr, rcu014OnlyCount, visibleDeckControls};
})()`;

async function hashCanvasRect(page, box, selector = SXGA_CANVAS_SELECTOR) {
  const res = await page.evaluate(`((sel, b) => {
    const canvas = document.querySelector(sel);
    if (!canvas) return null;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    const x0 = Math.max(0, Math.floor(b.x));
    const y0 = Math.max(0, Math.floor(b.y));
    const w = Math.max(1, Math.min(canvas.width - x0, Math.ceil(b.w)));
    const h = Math.max(1, Math.min(canvas.height - y0, Math.ceil(b.h)));
    const {data} = ctx.getImageData(x0, y0, w, h);
    let hash = 2166136261 >>> 0;
    let nonBlack = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i];
      const g = data[i + 1];
      const bl = data[i + 2];
      if (r > 8 || g > 8 || bl > 8) nonBlack++;
      hash = Math.imul(hash ^ (r ^ (g << 1) ^ (bl << 2)), 16777619) >>> 0;
    }
    return {hash, nonBlack, x0, y0, w, h};
  })(${JSON.stringify(selector)}, ${JSON.stringify({x: box.x, y: box.y, w: box.w, h: box.h})})`);
  assert.ok(res && Number.isFinite(res.hash), `Failed to hash SXGA box "${box.id ?? "rect"}"`);
  return res;
}

async function bootFar2127InBrowserToTx(page) {
  const offStats = await page.inspectCanvas(SXGA_CANVAS_SELECTOR);
  assert.ok(offStats, "SXGA 1280x1024 canvas must exist in DOM");
  assert.equal(offStats.width, 1280, `FAR-2127 canvas.width must be 1280, got ${offStats.width}`);
  assert.equal(offStats.height, 1024, `FAR-2127 canvas.height must be 1024, got ${offStats.height}`);

  // 1) Click physical POWER control on console deck
  const clickedPower = await page.evaluate(`${CLICK_DECK_CONTROL_EXPR}(${JSON.stringify(POWER_MATCHER)})`);
  assert.equal(clickedPower, true, "Must find and click POWER button on FAR-2127 deck");
  await page.delay(150);

  // 2) Skip warm-up via D15 button OR fast-warmup + +1s steps
  const skipped = await page.evaluate(`${CLICK_ASIDE_BUTTON_EXPR}(${JSON.stringify(SKIP_WARMUP_MATCHER)})`);
  if (!skipped) {
    // Try toggling fastWarmup checkbox if present, then step +1s x6
    await page.evaluate(`(() => {
      const aside = document.querySelector("aside");
      if (!aside) return false;
      const cb = Array.from(aside.querySelectorAll("input[type='checkbox']")).find(el => {
        const lbl = el.closest("label")?.textContent ?? el.getAttribute("aria-label") ?? el.id ?? "";
        return /fast.*warm|sấy\\s*nhanh|skip.*warm/i.test(lbl);
      });
      if (cb && !cb.checked) cb.click();
      return Boolean(cb);
    })()`);
    let stepped = 0;
    for (let i = 0; i < 6; i++) {
      const ok = await page.evaluate(`${CLICK_ASIDE_BUTTON_EXPR}(${JSON.stringify(STEP_1S_MATCHER)})`);
      if (ok) stepped++;
      await page.delay(50);
    }
    assert.ok(stepped >= 5, `Must skip warm-up or step +1s >= 5 times (stepped=${stepped})`);
  }
  await page.delay(180);

  // 3) Click STBY TX control to start transmitting
  const clickedTx = await page.evaluate(`${CLICK_DECK_CONTROL_EXPR}(${JSON.stringify(STBY_TX_MATCHER)})`);
  assert.equal(clickedTx, true, "Must find and click STBY TX button on FAR-2127 deck");
  await page.delay(300);

  // 4) Advance 2 ticks (asserting both clicks succeed) + wait for double-RAF paint settle
  const step1 = await page.evaluate(`${CLICK_ASIDE_BUTTON_EXPR}(${JSON.stringify(STEP_1S_MATCHER)})`);
  assert.equal(step1, true, "First +1s step button click after TX boot must succeed");
  await page.delay(100);
  const step2 = await page.evaluate(`${CLICK_ASIDE_BUTTON_EXPR}(${JSON.stringify(STEP_1S_MATCHER)})`);
  assert.equal(step2, true, "Second +1s step button click after TX boot must succeed");
  await page.delay(220);
  await page.waitForPaintSettle(2);

  const txStats = await page.inspectCanvas(SXGA_CANVAS_SELECTOR);
  assert.ok(txStats, "SXGA canvas must remain readable in TX");
  assert.equal(txStats.width, 1280);
  assert.equal(txStats.height, 1024);
  assert.ok(txStats.renderedWidth >= 480 && txStats.renderedHeight >= 360, `SXGA rendered size too small: ${txStats.renderedWidth}x${txStats.renderedHeight}`);
  assert.ok(txStats.uniqueColors >= 6, `TX SXGA canvas must render rich multi-color radar display (uniqueColors=${txStats.uniqueColors} < 6)`);
  assert.ok(txStats.ppiCircleNonBg >= 400, `TX SXGA canvas must draw real echoes/rings inside PPI circle (ppiCircleNonBg=${txStats.ppiCircleNonBg} < 400)`);
  assert.ok(txStats.sidebarNonBg >= 200, `TX SXGA canvas must render right-panel data boxes x>=940 (sidebarNonBg=${txStats.sidebarNonBg} < 200)`);
  assert.notEqual(txStats.frameHash, offStats.frameHash, "TX canvas frameHash must differ from powered-off state");

  const offVeil = await page.evaluate(`(() => {
    const veil = document.querySelector(".off-screen, [data-off-screen], [id*='off-screen']");
    if (!veil) return {exists: false, hidden: false};
    const cs = getComputedStyle(veil);
    const hidden = Boolean(
      veil.hidden ||
      veil.getAttribute("aria-hidden") === "true" ||
      cs.display === "none" ||
      cs.visibility === "hidden" ||
      Number(cs.opacity) === 0
    );
    return {exists: true, hidden};
  })()`);
  if (offVeil.exists) {
    assert.equal(offVeil.hidden, true, "Power-off veil must be hidden once FAR-2127 is transmitting");
  }

  return {offStats, txStats};
}

async function pauseSweepAndVerifyFrozen(page) {
  const paused = await page.evaluate(`${CLICK_ASIDE_BUTTON_EXPR}(${JSON.stringify(PAUSE_MATCHER)})`);
  await page.delay(140);
  await page.waitForPaintSettle(2);
  const frozenA = await page.inspectCanvas(SXGA_CANVAS_SELECTOR);
  await page.delay(200);
  const frozenB = await page.inspectCanvas(SXGA_CANVAS_SELECTOR);
  return {
    paused,
    sweepFrozen: Boolean(frozenA && frozenB && frozenA.frameHash === frozenB.frameHash),
    frozenA,
    frozenB,
  };
}

async function resumeSweepIfPaused(page) {
  await page.evaluate(`${CLICK_ASIDE_BUTTON_EXPR}(${JSON.stringify(RESUME_MATCHER)})`);
  await page.delay(100);
}

async function walkDirectoryRel(absDir, baseDir = absDir) {
  const out = [];
  if (!existsSync(absDir)) return out;
  const entries = await readdir(absDir, {withFileTypes: true});
  for (const e of entries) {
    const full = path.join(absDir, e.name);
    const rel = path.relative(baseDir, full);
    out.push(rel);
    if (e.isDirectory()) {
      out.push(...await walkDirectoryRel(full, baseDir));
    }
  }
  return out;
}

// ============================================================================
// Tier 4B Live Headless Chrome CDP Tests (T4-015..T4-024)
// ============================================================================

export const TESTS = [
  {
    id: "T4-015",
    name: "Live HTTP /far2127 boot, CSP connect-src 'none', PUBLIC REFERENCE note, SXGA 1280x1024 pixel entropy & live sweep",
    features: ["F01", "F03", "F11", "F38"],
    edgeCases: [],
    timeoutMs: 45000,
    async run() {
      await withLoopbackServer(async server => {
        await server.assertStrictSecurityHeaders("/far2127");
        await withCdpHttpPage(server.url("/far2127"), async page => {
          const structure = await page.evaluate(`(() => {
            const notes = Array.from(document.querySelectorAll("[role='note']")).map(el => el.textContent ?? "").join(" | ");
            const aside = document.querySelector("aside");
            const asideTabs = aside ? aside.querySelectorAll("[role='tab']").length : 0;
            const asidePanels = aside ? aside.querySelectorAll("[role='tabpanel']").length : 0;
            const bezelTabs = Array.from(document.querySelectorAll("[role='tablist'], [role='tab'], [role='tabpanel']"))
              .filter(el => !aside || !aside.contains(el)).length;
            const canvas = document.querySelector(${JSON.stringify(SXGA_CANVAS_SELECTOR)});
            return {
              notes,
              asideTabs,
              asidePanels,
              bezelTabs,
              canvasW: canvas?.width ?? 0,
              canvasH: canvas?.height ?? 0,
            };
          })()`);

          assert.ok(structure.notes.includes(MANDATORY_NOTICE), `Missing mandatory role="note" notice: ${structure.notes}`);
          assert.equal(structure.canvasW, 1280, "MU-201CR canvas width must be 1280");
          assert.equal(structure.canvasH, 1024, "MU-201CR canvas height must be 1024");
          assert.equal(structure.bezelTabs, 0, "Zero WAI-ARIA tabs allowed inside radar bezel");
          assert.equal(structure.asideTabs, 5, "D15 instructor aside must have exact 5 tabs");
          assert.equal(structure.asidePanels, 5, "D15 instructor aside must have exact 5 tabpanels");

          await bootFar2127InBrowserToTx(page);

          // Live 60 FPS sweep animation proof: unpaused frameHash advances over 350ms
          const snapA = await page.inspectCanvas(SXGA_CANVAS_SELECTOR);
          await page.delay(350);
          const snapB = await page.inspectCanvas(SXGA_CANVAS_SELECTOR);
          assert.notEqual(snapB.frameHash, snapA.frameHash, "Unpaused TX radar sweep must actively animate canvas frameHash");

          page.assertNoErrors("T4-015 /far2127");
        });
      });
    },
  },

  {
    id: "T4-016",
    name: "Live Chrome RCU-014 <-> RCU-015 console switching without mutating radar state",
    features: ["F05"],
    edgeCases: [],
    timeoutMs: 45000,
    async run() {
      const spec = await loadSpec();
      const rangeBoxRect = findScreenBoxRect("range", spec.FAR2127_SCREEN_BOXES);
      await withLoopbackServer(async server => {
        await withCdpHttpPage(server.url("/far2127"), async page => {
          await bootFar2127InBrowserToTx(page);

          // Step range once so state is non-default before switching RCU
          const rangeUpClicked = await page.evaluate(`${CLICK_DECK_CONTROL_EXPR}(${JSON.stringify("^range_plus$|range[^a-z0-9]*(?:\\+|plus|up|tăng)")})`);
          assert.equal(rangeUpClicked, true, "Must find and click range_plus button before RCU switch");
          await page.delay(150);

          // Pause sweep so canvas PPI & range box non-mutation can be proven unconditionally
          const frozen = await pauseSweepAndVerifyFrozen(page);
          assert.equal(frozen.sweepFrozen, true, "Pausing sweep must freeze canvas before RCU-014 <-> RCU-015 switch");

          const before = await readVisibleUiSnapshot(page);
          const beforeDeck = await page.evaluate(READ_RCU_DECK_STATE_EXPR);
          const beforeSnap = await page.inspectCanvas(SXGA_CANVAS_SELECTOR);
          const beforeRangeBox = await hashCanvasRect(page, rangeBoxRect);

          // Switch RCU-014 -> RCU-015
          const switched1 = await page.evaluate(`${CLICK_ANY_BUTTON_EXPR}(${JSON.stringify(RCU_SWITCH_MATCHER)})`);
          assert.equal(switched1, true, "Must find and click RCU-014 / RCU-015 switch button");
          await page.delay(180);
          await page.waitForPaintSettle(2);

          const mid = await readVisibleUiSnapshot(page);
          const midDeck = await page.evaluate(READ_RCU_DECK_STATE_EXPR);
          const midSnap = await page.inspectCanvas(SXGA_CANVAS_SELECTOR);
          const midRangeBox = await hashCanvasRect(page, rangeBoxRect);

          // Require genuine structural deck delta (NEVER static button-label regex!)
          const attrSwitched = beforeDeck.rcuAttr.length > 0
            && midDeck.rcuAttr.length > 0
            && midDeck.rcuAttr !== beforeDeck.rcuAttr;
          const controlsShrank = midDeck.rcu014OnlyCount < beforeDeck.rcu014OnlyCount
            || midDeck.visibleDeckControls < beforeDeck.visibleDeckControls;
          assert.ok(
            attrSwitched || controlsShrank,
            `Clicking RCU switch must genuinely mutate data-rcu attribute or hide RCU-014-only controls (before=${JSON.stringify(beforeDeck)}, mid=${JSON.stringify(midDeck)})`,
          );

          // Unconditional non-mutation of radar range box & PPI echoes while paused
          assert.equal(midRangeBox.hash, beforeRangeBox.hash, "Switching RCU-014 -> RCU-015 must NOT mutate SXGA range box");
          assert.equal(midSnap.ppiCircleNonBg, beforeSnap.ppiCircleNonBg, "Switching RCU-014 -> RCU-015 must NOT mutate PPI echoes");
          if (before.rangeText.length > 0) {
            assert.equal(mid.rangeText, before.rangeText, "D15 telemetry range must stay identical across RCU switch");
          }

          // Switch back RCU-015 -> RCU-014 and verify exact restoration
          const switched2 = await page.evaluate(`${CLICK_ANY_BUTTON_EXPR}(${JSON.stringify(RCU_SWITCH_MATCHER)})`);
          assert.equal(switched2, true, "Must click RCU switch a second time to restore RCU-014");
          await page.delay(180);
          await page.waitForPaintSettle(2);

          const after = await readVisibleUiSnapshot(page);
          const afterDeck = await page.evaluate(READ_RCU_DECK_STATE_EXPR);
          const afterRangeBox = await hashCanvasRect(page, rangeBoxRect);

          if (attrSwitched) {
            assert.equal(afterDeck.rcuAttr, beforeDeck.rcuAttr, "Second RCU switch must restore initial data-rcu attribute");
          }
          if (controlsShrank) {
            assert.equal(afterDeck.rcu014OnlyCount, beforeDeck.rcu014OnlyCount, "Second RCU switch must restore RCU-014 keypad controls");
            assert.equal(afterDeck.visibleDeckControls, beforeDeck.visibleDeckControls, "Second RCU switch must restore full deck control count");
          }
          assert.equal(afterRangeBox.hash, beforeRangeBox.hash, "Second RCU switch must preserve SXGA range box");
          if (before.rangeText.length > 0) {
            assert.equal(after.rangeText, before.rangeText, "D15 telemetry range must remain preserved after restoring RCU-014");
          }

          await resumeSweepIfPaused(page);
          page.assertNoErrors("T4-016 RCU-014/015 switch");
        });
      });
    },
  },

  {
    id: "T4-017",
    name: "Live Chrome Trackball pointer move + SXGA interactive screen box clicks/wheel + Guidance Box & Main Menu 1-9",
    features: ["F06", "F11", "F34"],
    edgeCases: [],
    timeoutMs: 45000,
    async run() {
      const spec = await loadSpec();
      const gainBox = findScreenBoxCenter("gain", spec.FAR2127_SCREEN_BOXES);
      const rangeBox = findScreenBoxCenter("range", spec.FAR2127_SCREEN_BOXES);
      const menuBox = findScreenBoxCenter("menu", spec.FAR2127_SCREEN_BOXES);
      const guidanceRect = findScreenBoxRect("guidance", spec.FAR2127_SCREEN_BOXES);
      const rangeRect = findScreenBoxRect("range", spec.FAR2127_SCREEN_BOXES);

      await withLoopbackServer(async server => {
        await withCdpHttpPage(server.url("/far2127"), async page => {
          await bootFar2127InBrowserToTx(page);

          // Anti-sweep-drift: MUST freeze sweep before any SXGA canvas delta assertion
          const frozen = await pauseSweepAndVerifyFrozen(page);
          assert.equal(frozen.sweepFrozen, true, "Pausing sweep must freeze canvas frameHash before SXGA box checks");

          // 1) Dynamic Guidance Box (LEFT / WHEEL / RIGHT) proof: hovering gain vs range MUST update SXGA guidance box
          const gainPt = await sxgaBoxToViewportPoint(page, gainBox.x, gainBox.y);
          await page.dispatchMouse("mouseMoved", {x: gainPt.x, y: gainPt.y, button: "none", buttons: 0, pointerType: "mouse"});
          await page.delay(120);
          await page.waitForPaintSettle(2);
          const guidanceAtGain = await hashCanvasRect(page, guidanceRect);
          assert.ok(guidanceAtGain.nonBlack > 50, `SXGA Guidance Box must render visible LEFT/WHEEL/RIGHT cues (nonBlack=${guidanceAtGain.nonBlack})`);

          const rangePt = await sxgaBoxToViewportPoint(page, rangeBox.x, rangeBox.y);
          await page.dispatchMouse("mouseMoved", {x: rangePt.x, y: rangePt.y, button: "none", buttons: 0, pointerType: "mouse"});
          await page.delay(120);
          await page.waitForPaintSettle(2);
          const guidanceAtRange = await hashCanvasRect(page, guidanceRect);
          assert.ok(guidanceAtRange.nonBlack > 50, "SXGA Guidance Box must render visible cues when hovering range box");
          assert.notEqual(
            guidanceAtRange.hash,
            guidanceAtGain.hash,
            "Guidance Box (LEFT/WHEEL/RIGHT) must dynamically update when trackball moves from gain box to range box",
          );

          // 2) Non-hover-drift SXGA range box wheel + click (snapshot AFTER hovering rangePt)
          const preRangeSnap = await page.inspectCanvas(SXGA_CANVAS_SELECTOR);
          const preRangeRectHash = await hashCanvasRect(page, rangeRect);
          await page.dispatchWheel(rangePt.x, rangePt.y, 0, -120);
          await page.delay(120);
          await page.clickAt(rangePt.x, rangePt.y, {button: "left"});
          await page.delay(160);
          await page.waitForPaintSettle(2);

          const afterRangeSnap = await page.inspectCanvas(SXGA_CANVAS_SELECTOR);
          const afterRangeRectHash = await hashCanvasRect(page, rangeRect);
          assert.notEqual(afterRangeSnap.frameHash, preRangeSnap.frameHash, "Wheel/left-click on SXGA range box must mutate paused canvas (zero hover drift)");
          assert.notEqual(afterRangeRectHash.hash, preRangeRectHash.hash, "SXGA range box readout must update after wheel/click");

          // 3) Hover menuPt FIRST (verify Guidance Box updates again), snapshot preMenuClickSnap, THEN click menuPt
          const menuPt = await sxgaBoxToViewportPoint(page, menuBox.x, menuBox.y);
          await page.dispatchMouse("mouseMoved", {x: menuPt.x, y: menuPt.y, button: "none", buttons: 0, pointerType: "mouse"});
          await page.delay(120);
          await page.waitForPaintSettle(2);
          const guidanceAtMenu = await hashCanvasRect(page, guidanceRect);
          assert.notEqual(guidanceAtMenu.hash, guidanceAtRange.hash, "Guidance Box must update when hovering menu box");

          const preMenuClickSnap = await page.inspectCanvas(SXGA_CANVAS_SELECTOR);
          await page.clickAt(menuPt.x, menuPt.y, {button: "left"});
          await page.delay(160);
          await page.waitForPaintSettle(2);
          const menuOpenSnap = await page.inspectCanvas(SXGA_CANVAS_SELECTOR);
          assert.notEqual(menuOpenSnap.frameHash, preMenuClickSnap.frameHash, "Clicking SXGA menu box must render Main Menu 1-9 overlay (zero hover drift)");

          // 4) Press keyboard digit '1' -> verify Menu 1 (ECHO) renders distinct frame
          await page.dispatchKey("keyDown", {key: "1", code: "Digit1", text: "1"});
          await page.dispatchKey("keyUp", {key: "1", code: "Digit1"});
          await page.delay(140);
          await page.waitForPaintSettle(2);
          const menu1Snap = await page.inspectCanvas(SXGA_CANVAS_SELECTOR);
          assert.notEqual(menu1Snap.frameHash, menuOpenSnap.frameHash, "Pressing digit '1' in Main Menu must enter Group 1 (ECHO)");

          // 5) Right-click menu box twice (group -> root -> closed) and verify Menu cleanly closes back to pre-menu state
          await page.clickAt(menuPt.x, menuPt.y, {button: "right"});
          await page.delay(120);
          await page.clickAt(menuPt.x, menuPt.y, {button: "right"});
          await page.delay(140);
          await page.waitForPaintSettle(2);
          const menuClosedSnap = await page.inspectCanvas(SXGA_CANVAS_SELECTOR);
          const uiMenuClosed = await readVisibleUiSnapshot(page);
          assert.notEqual(menuClosedSnap.frameHash, menu1Snap.frameHash, "Closing Menu must dismiss Group 1 overlay");
          assert.equal(menuClosedSnap.frameHash, preMenuClickSnap.frameHash, "Closing Menu while paused must restore exact pre-menu SXGA canvas");
          assert.equal(uiMenuClosed.menuVisible, false, "Menu overlay must report closed after exiting Main Menu");

          await resumeSweepIfPaused(page);
          page.assertNoErrors("T4-017 Trackball + SXGA boxes + Guidance Box + Menu 1-9");
        });
      });
    },
  },

  {
    id: "T4-018",
    name: "Live Chrome RCU-014 rotary controls (GAIN/SEA/RAIN/EBL/VRM/BRILL) + 6 Color Palettes pixel oracle",
    features: ["F07", "F12", "F18", "F21", "F22"],
    edgeCases: [],
    timeoutMs: 45000,
    async run() {
      await withLoopbackServer(async server => {
        await withCdpHttpPage(server.url("/far2127"), async page => {
          await bootFar2127InBrowserToTx(page);

          // Pause sweep for strict anti-sweep-drift pixel oracle
          const frozen = await pauseSweepAndVerifyFrozen(page);
          assert.equal(frozen.sweepFrozen, true, "Pausing sweep must freeze canvas frameHash before rotary/palette checks");

          // Exercise ALL 6 dedicated RCU-014 rotary controls (gain, ac_sea, ac_rain, ebl, vrm, brill)
          const expectedRotaries = ["gain", "ac_sea", "ac_rain", "ebl", "vrm", "brill"];
          const touchedRotaries = await page.evaluate(`((controls) => {
            const hits = [];
            for (const cid of controls) {
              const el = document.querySelector(\`[data-control="\${cid}"], [data-rotary="\${cid}"], input[name="\${cid}"]\`);
              if (!el) continue;
              if (el.tagName === "INPUT" && el.type === "range") {
                const curVal = Number(el.value || 50);
                const maxVal = Number(el.max || 100);
                const minVal = Number(el.min || 0);
                const nextVal = curVal + 10 <= maxVal ? curVal + 10 : Math.max(minVal, curVal - 10);
                el.value = String(nextVal);
                el.dispatchEvent(new Event("input", {bubbles: true}));
                el.dispatchEvent(new Event("change", {bubbles: true}));
              } else {
                for (let step = 0; step < 3; step++) {
                  el.dispatchEvent(new WheelEvent("wheel", {deltaY: -120, bubbles: true, cancelable: true}));
                }
                el.dispatchEvent(new KeyboardEvent("keydown", {key: "ArrowUp", code: "ArrowUp", bubbles: true, cancelable: true}));
              }
              hits.push(cid);
            }
            return hits;
          })(${JSON.stringify(expectedRotaries)})`);
          assert.deepEqual(
            touchedRotaries,
            expectedRotaries,
            `All 6 RCU-014 rotary controls must be interactive in DOM (found: [${touchedRotaries.join(", ")}])`,
          );
          await page.delay(180);
          await page.waitForPaintSettle(2);

          // Verify rotary adjustments genuinely mutated the paused SXGA canvas (not a no-op!)
          const postRotarySnap = await page.inspectCanvas(SXGA_CANVAS_SELECTOR);
          assert.notEqual(
            postRotarySnap.frameHash,
            frozen.frozenB.frameHash,
            "Adjusting the 6 RCU-014 rotary controls while paused must genuinely update SXGA canvas frameHash",
          );

          // Cycle across ALL 6 color palettes (DAY/DUSK/NIGHT x GRY/BLU) while paused -> 6 distinct frameHashes
          const paletteHashes = new Set([postRotarySnap.frameHash]);

          for (let step = 0; step < 5; step++) {
            const cycled = await page.evaluate(`(() => {
              const btn = document.querySelector("[data-control='brill_cycle']")
                ?? Array.from(document.querySelectorAll("button")).find(b => /brill|palette|bảng\\s*màu/i.test((b.dataset.control ?? "") + " " + (b.textContent ?? "")));
              if (btn) {
                btn.click();
                return true;
              }
              const sel = Array.from(document.querySelectorAll("select")).find(s => /palette|color|màu/i.test(s.id + " " + s.name + " " + (s.getAttribute("aria-label") ?? "")));
              if (sel && sel.options.length > 1) {
                sel.selectedIndex = (sel.selectedIndex + 1) % sel.options.length;
                sel.dispatchEvent(new Event("change", {bubbles: true}));
                return true;
              }
              return false;
            })()`);
            assert.equal(cycled, true, `Must find and cycle FAR-2127 color palette control (step ${step + 1}/5)`);
            await page.delay(150);
            await page.waitForPaintSettle(2);
            const snap = await page.inspectCanvas(SXGA_CANVAS_SELECTOR);
            paletteHashes.add(snap.frameHash);
          }

          assert.equal(
            paletteHashes.size,
            6,
            `Cycling across all 6 FAR-2127 color palettes (DAY/DUSK/NIGHT x GRY/BLU) while paused must produce 6 distinct canvas frameHashes (got ${paletteHashes.size})`,
          );

          await resumeSweepIfPaused(page);
          page.assertNoErrors("T4-018 Rotary controls & 6 Palettes");
        });
      });
    },
  },

  {
    id: "T4-019",
    name: "Live Chrome IMO ARPA acquisition, Target Data boxes, Target List & STATIC/DYNAMIC Trial Maneuver flashing T",
    features: ["F10", "F25", "F28", "F29"],
    edgeCases: ["E08"],
    timeoutMs: 45000,
    async run() {
      const [spec, scenarios] = await Promise.all([loadSpec(), loadScenarios()]);
      const trialBox = findScreenBoxCenter("trial", spec.FAR2127_SCREEN_BOXES);
      const trialRect = findScreenBoxRect("trial", spec.FAR2127_SCREEN_BOXES);
      const hdgRect = findScreenBoxRect("hdg", spec.FAR2127_SCREEN_BOXES);
      const cogSogRect = findScreenBoxRect("cog_sog", spec.FAR2127_SCREEN_BOXES);
      const geom = spec.FAR2127_SCREEN_GEOMETRY;

      // Compute exact SXGA 6 NM HU coordinate of the closest vessel in far2127-open-sea-trial (PACIFIC TITAN ~737,337)
      const openScen = scenarios.getFar2127ScenarioById("far2127-open-sea-trial");
      assert.ok(openScen, "far2127-open-sea-trial scenario must exist");
      const initW = initialMaritimeWorldState(openScen);
      const tgt0 = (initW.targets ?? initW.traffic ?? [])[0];
      assert.ok(tgt0, "far2127-open-sea-trial must define at least 1 traffic target");
      const loc0 = latLonToLocalNm(initW.ownship.lat, initW.ownship.lon, tgt0.lat, tgt0.lon);
      const rel0 = normalizeDeg360(loc0.bearingDeg - (initW.ownship.hdgDeg ?? 0));
      const frac0 = Math.min(0.92, loc0.rangeNm / 6.0);
      const targetSxgaX = Math.round(geom.ppiCenterX + frac0 * geom.ppiRadius * Math.sin((rel0 * Math.PI) / 180));
      const targetSxgaY = Math.round(geom.ppiCenterY - frac0 * geom.ppiRadius * Math.cos((rel0 * Math.PI) / 180));

      await withLoopbackServer(async server => {
        await withCdpHttpPage(server.url("/far2127"), async page => {
          // 1) Select open-sea-trial BEFORE boot (scenario switch creates fresh session)
          const scenarioSelected = await page.evaluate(`(() => {
            const aside = document.querySelector("aside");
            if (!aside) return false;
            const tabs = Array.from(aside.querySelectorAll("[role='tab']"));
            for (const tab of [null, ...tabs]) {
              if (tab) tab.click();
              const sel = Array.from(aside.querySelectorAll("select")).find(s =>
                !s.closest("[hidden]") && Array.from(s.options).some(o => /open-sea-trial/i.test(o.value + " " + o.textContent))
              );
              if (sel) {
                const opt = Array.from(sel.options).find(o => /open-sea-trial/i.test(o.value + " " + o.textContent));
                if (opt) {
                  sel.value = opt.value;
                  sel.dispatchEvent(new Event("change", {bubbles: true}));
                  return true;
                }
              }
            }
            return false;
          })()`);
          assert.equal(scenarioSelected, true, "Must find and select far2127-open-sea-trial scenario in D15");
          await page.delay(140);

          await bootFar2127InBrowserToTx(page);

          // 2) Enable fastArpaAcq fixture in D15 (assert control found)
          const fastArpaFound = await page.evaluate(`(() => {
            const aside = document.querySelector("aside");
            if (!aside) return false;
            const tabs = Array.from(aside.querySelectorAll("[role='tab']"));
            for (const tab of [null, ...tabs]) {
              if (tab) tab.click();
              const cb = Array.from(aside.querySelectorAll("input[type='checkbox']")).find(el =>
                !el.closest("[hidden]") && /fast.*arpa|bắt\\s*mục\\s*tiêu\\s*nhanh/i.test((el.closest("label")?.textContent ?? "") + " " + el.id)
              );
              if (cb) {
                if (!cb.checked) cb.click();
                return true;
              }
            }
            return false;
          })()`);
          assert.equal(fastArpaFound, true, "Must find and enable fastArpaAcq training fixture in D15");
          await page.delay(120);

          // 3) Move trackball directly onto open-sea-trial target, press ACQ, step 5 ticks (asserting every click)
          const ppiPt = await sxgaBoxToViewportPoint(page, targetSxgaX, targetSxgaY);
          await page.dispatchMouse("mouseMoved", {x: ppiPt.x, y: ppiPt.y, button: "none", buttons: 0, pointerType: "mouse"});
          await page.delay(100);
          const acqClicked = await page.evaluate(`${CLICK_DECK_CONTROL_EXPR}(${JSON.stringify("^acq$|\\bACQ\\b")})`);
          assert.equal(acqClicked, true, "Must find and click ACQ control");
          for (let i = 0; i < 5; i++) {
            const stepped = await page.evaluate(`${CLICK_ASIDE_BUTTON_EXPR}(${JSON.stringify(STEP_1S_MATCHER)})`);
            assert.equal(stepped, true, `Step +1s (${i + 1}/5) for ARPA stabilization must succeed`);
            await page.delay(60);
          }

          // 4) Freeze sweep strictly before verifying TARGET DATA, TARGET LIST, and Trial Maneuver
          const frozen = await pauseSweepAndVerifyFrozen(page);
          assert.equal(frozen.sweepFrozen, true, "Pausing sweep must freeze canvas before Target List & Trial checks");

          const tdClicked = await page.evaluate(`${CLICK_DECK_CONTROL_EXPR}(${JSON.stringify("^target_data$|TARGET\\s*DATA")})`);
          assert.equal(tdClicked, true, "Must find and click TARGET DATA control");
          await page.delay(120);
          await page.waitForPaintSettle(2);

          const preTlSnap = await page.inspectCanvas(SXGA_CANVAS_SELECTOR);
          const tlOpenClicked = await page.evaluate(`${CLICK_DECK_CONTROL_EXPR}(${JSON.stringify("^target_list$|TARGET\\s*LIST")})`);
          assert.equal(tlOpenClicked, true, "Must find and click TARGET LIST control to open");
          await page.delay(160);
          await page.waitForPaintSettle(2);
          const postTlSnap = await page.inspectCanvas(SXGA_CANVAS_SELECTOR);
          assert.notEqual(postTlSnap.frameHash, preTlSnap.frameHash, "Clicking TARGET LIST while paused must render Target List overlay");

          // Close Target List cleanly before Trial Maneuver check
          const tlCloseClicked = await page.evaluate(`${CLICK_DECK_CONTROL_EXPR}(${JSON.stringify("^target_list$|TARGET\\s*LIST")})`);
          assert.equal(tlCloseClicked, true, "Must click TARGET LIST control to close overlay");
          await page.delay(140);
          await page.waitForPaintSettle(2);

          // 5) E08: Hover trialPt FIRST (zero hover drift), snapshot Trial / HDG / COG-SOG boxes, then left-click Trial
          const trialPt = await sxgaBoxToViewportPoint(page, trialBox.x, trialBox.y);
          await page.dispatchMouse("mouseMoved", {x: trialPt.x, y: trialPt.y, button: "none", buttons: 0, pointerType: "mouse"});
          await page.delay(120);
          await page.waitForPaintSettle(2);

          const preTrialSnap = await page.inspectCanvas(SXGA_CANVAS_SELECTOR);
          const trialBoxBefore = await hashCanvasRect(page, trialRect);
          const hdgBoxBefore = await hashCanvasRect(page, hdgRect);
          const cogSogBoxBefore = await hashCanvasRect(page, cogSogRect);
          const uiBeforeTrial = await readVisibleUiSnapshot(page);

          await page.clickAt(trialPt.x, trialPt.y, {button: "left"});
          await page.delay(180);
          await page.waitForPaintSettle(2);

          const snapDuringTrial = await page.inspectCanvas(SXGA_CANVAS_SELECTOR);
          const trialBoxDuring = await hashCanvasRect(page, trialRect);
          const hdgBoxDuring = await hashCanvasRect(page, hdgRect);
          const cogSogBoxDuring = await hashCanvasRect(page, cogSogRect);
          const uiDuringTrial = await readVisibleUiSnapshot(page);

          assert.notEqual(snapDuringTrial.frameHash, preTrialSnap.frameHash, "Clicking SXGA Trial box while paused must update canvas (zero hover drift)");
          assert.notEqual(trialBoxDuring.hash, trialBoxBefore.hash, "SXGA Trial box must visually activate (STATIC/DYNAMIC / flashing T)");
          if (uiDuringTrial.text !== uiBeforeTrial.text) {
            assert.match(uiDuringTrial.text, /TRIAL|THỬ\s*ĐIỀU\s*ĐỘNG|STATIC|DYNAMIC/i, `Trial status text should reflect Trial Maneuver: ${uiDuringTrial.text}`);
          }

          // Unconditional E08 ownship non-mutation verified directly on SXGA HDG & COG/SOG boxes (+ DOM if exposed)
          assert.equal(hdgBoxDuring.hash, hdgBoxBefore.hash, "Trial Maneuver must NOT mutate live ownship HDG box on SXGA display (E08)");
          assert.equal(cogSogBoxDuring.hash, cogSogBoxBefore.hash, "Trial Maneuver must NOT mutate live ownship COG/SOG box on SXGA display (E08)");
          if (uiBeforeTrial.hdgText && uiDuringTrial.hdgText) {
            assert.equal(uiDuringTrial.hdgText, uiBeforeTrial.hdgText, "Trial Maneuver must NOT mutate live ownship DOM HDG (E08)");
          }
          if (uiBeforeTrial.sogText && uiDuringTrial.sogText) {
            assert.equal(uiDuringTrial.sogText, uiBeforeTrial.sogText, "Trial Maneuver must NOT mutate live ownship DOM SOG (E08)");
          }

          // 6) Right-click Trial box -> verify Trial cleanly deactivates back to pre-trial state
          await page.clickAt(trialPt.x, trialPt.y, {button: "right"});
          await page.delay(180);
          await page.waitForPaintSettle(2);
          const trialBoxAfterOff = await hashCanvasRect(page, trialRect);
          assert.notEqual(trialBoxAfterOff.hash, trialBoxDuring.hash, "Right-clicking SXGA Trial box must deactivate Trial Maneuver");
          assert.equal(trialBoxAfterOff.hash, trialBoxBefore.hash, "Right-clicking SXGA Trial box must restore OFF Trial box pixels");

          await resumeSweepIfPaused(page);
          page.assertNoErrors("T4-019 ARPA + Target List + Trial Maneuver");
        });
      });
    },
  },

  {
    id: "T4-020",
    name: "Live Chrome 5-Tab WAI-ARIA D15 Instructor Platform + Bilingual EN/VI live switch",
    features: ["F36", "F37"],
    edgeCases: [],
    timeoutMs: 45000,
    async run() {
      await withLoopbackServer(async server => {
        await withCdpHttpPage(server.url("/far2127"), async page => {
          // 1) Verify exact 5 tabs & 5 tabpanels strictly inside aside (0 inside bezel)
          const tabMeta = await page.evaluate(`(() => {
            const aside = document.querySelector("aside");
            const tabs = aside ? Array.from(aside.querySelectorAll("[role='tab']")) : [];
            const panels = aside ? Array.from(aside.querySelectorAll("[role='tabpanel']")) : [];
            const bezelTabs = Array.from(document.querySelectorAll("[role='tablist'], [role='tab'], [role='tabpanel']"))
              .filter(el => !aside || !aside.contains(el)).length;
            return {
              tabCount: tabs.length,
              panelCount: panels.length,
              bezelTabs,
              labels: tabs.map(t => (t.textContent ?? "").trim()),
            };
          })()`);
          assert.equal(tabMeta.bezelTabs, 0, "Zero WAI-ARIA tabs permitted inside radar display bezel");
          assert.equal(tabMeta.tabCount, 5, "D15 aside must contain exact 5 tabs");
          assert.equal(tabMeta.panelCount, 5, "D15 aside must contain exact 5 tabpanels");

          // Click each of the 5 tabs and assert aria-selected="true" and exact 1 visible panel
          for (let i = 0; i < 5; i++) {
            const st = await page.evaluate(`(() => {
              const aside = document.querySelector("aside");
              const tabs = Array.from(aside.querySelectorAll("[role='tab']"));
              tabs[${i}].click();
              const selectedIdx = tabs.findIndex(t => t.getAttribute("aria-selected") === "true");
              const visiblePanels = Array.from(aside.querySelectorAll("[role='tabpanel']:not([hidden])")).length;
              return {selectedIdx, visiblePanels};
            })()`);
            assert.equal(st.selectedIdx, i, `Tab ${i} must become aria-selected="true" on click`);
            assert.equal(st.visiblePanels, 1, `Exact 1 tabpanel must be visible when tab ${i} is active`);
          }

          // Keyboard WAI-ARIA navigation from tab 0: ArrowRight -> 1, End -> 4, Home -> 0, ArrowLeft -> 4
          await page.evaluate(`(() => {
            const tab0 = document.querySelector("aside [role='tab']");
            tab0.click();
            tab0.focus();
          })()`);
          const readSelectedIdx = () => page.evaluate(`(() =>
            Array.from(document.querySelectorAll("aside [role='tab']")).findIndex(t => t.getAttribute("aria-selected") === "true")
          )()`);

          for (const [key, code, expectedIdx] of [
            ["ArrowRight", "ArrowRight", 1],
            ["End", "End", 4],
            ["Home", "Home", 0],
            ["ArrowLeft", "ArrowLeft", 4],
          ]) {
            await page.dispatchKey("rawKeyDown", {key, code});
            await page.dispatchKey("keyUp", {key, code});
            await page.delay(60);
            assert.equal(await readSelectedIdx(), expectedIdx, `Keyboard ${key} must activate tab index ${expectedIdx}`);
          }

          // 2) Bilingual EN/VI live toggle round-trip
          await bootFar2127InBrowserToTx(page);
          const beforeLang = await page.evaluate(`(() => ({
            langAttr: document.documentElement.lang,
            tabsText: Array.from(document.querySelectorAll("aside [role='tab']")).map(t => (t.textContent ?? "").trim()).join(" | "),
          }))()`);

          const clickLangToggle = () => page.evaluate(`(() => {
            const btn = Array.from(document.querySelectorAll("button")).find(b => {
              const sig = ((b.id ?? "") + " " + (b.dataset.action ?? "") + " " + (b.getAttribute("aria-label") ?? "") + " " + (b.textContent ?? "")).trim();
              if (/audio|âm\\s*thanh|buzzer|fullscreen|toàn\\s*màn|focus|tập\\s*trung/i.test(sig)) return false;
              return /\\b(?:EN|VI|VN)\\b|ngôn\\s*ngữ|language|english|tiếng\\s*việt/i.test(sig);
            });
            if (!btn) return false;
            btn.click();
            return true;
          })()`);

          assert.equal(await clickLangToggle(), true, "Must find and click EN/VI language toggle button");
          await page.delay(150);
          const midLang = await page.evaluate(`(() => ({
            langAttr: document.documentElement.lang,
            tabsText: Array.from(document.querySelectorAll("aside [role='tab']")).map(t => (t.textContent ?? "").trim()).join(" | "),
          }))()`);
          assert.ok(
            midLang.tabsText !== beforeLang.tabsText || midLang.langAttr !== beforeLang.langAttr,
            `EN/VI switch must update visible UI localization (before="${beforeLang.tabsText}", after="${midLang.tabsText}")`,
          );

          assert.equal(await clickLangToggle(), true, "Second EN/VI toggle click must succeed");
          await page.delay(150);
          const afterLang = await page.evaluate(`(() => ({
            langAttr: document.documentElement.lang,
            tabsText: Array.from(document.querySelectorAll("aside [role='tab']")).map(t => (t.textContent ?? "").trim()).join(" | "),
          }))()`);
          assert.equal(afterLang.tabsText, beforeLang.tabsText, "Second EN/VI click must restore exact original tab labels");

          page.assertNoErrors("T4-020 5-Tab WAI-ARIA + EN/VI");
        });
      });
    },
  },

  {
    id: "T4-021",
    name: "Live Chrome Focus Mode + prefers-reduced-motion: reduce + 0.00px CLS + >=44px touch targets + forced-colors",
    features: ["F36"],
    edgeCases: ["E15"],
    timeoutMs: 45000,
    async run() {
      await withLoopbackServer(async server => {
        await withCdpHttpPage(server.url("/far2127"), async page => {
          // 1) Emulate prefers-reduced-motion: reduce (E15)
          await page.setEmulatedMedia({features: [{name: "prefers-reduced-motion", value: "reduce"}]});
          await page.waitForPaintSettle(2);

          const reducedCheck = await page.evaluate(`(() => {
            const matches = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
            const aside = document.querySelector("aside");
            const cs = aside ? getComputedStyle(aside) : null;
            let hasReducedRule = false;
            for (const sheet of Array.from(document.styleSheets)) {
              let rules;
              try { rules = sheet.cssRules; } catch { continue; }
              for (const rule of Array.from(rules ?? [])) {
                if (rule.conditionText && /prefers-reduced-motion\\s*:\\s*reduce/i.test(rule.conditionText)) {
                  const text = rule.cssText ?? "";
                  if (/transition\\s*:\\s*none/i.test(text)) hasReducedRule = true;
                }
              }
            }
            return {
              matches,
              hasReducedRule,
              transitionProperty: cs?.transitionProperty ?? "",
              transitionDuration: cs?.transitionDuration ?? "",
            };
          })()`);
          assert.equal(reducedCheck.matches, true, "Emulated prefers-reduced-motion: reduce must match (E15)");
          assert.equal(reducedCheck.hasReducedRule, true, "Active CSSOM must include @media (prefers-reduced-motion: reduce) transition: none rule (E15)");
          assert.ok(
            reducedCheck.transitionProperty === "none" || reducedCheck.transitionDuration === "0s",
            `Aside computed transition must disable smoothly under reduced motion (prop=${reducedCheck.transitionProperty}, dur=${reducedCheck.transitionDuration})`,
          );

          // 2) Install PerformanceObserver for layout-shift (CLS) & record canvas bounding rect before interactions
          const rectBefore = await page.evaluate(`(() => {
            window.__f2127Cls = 0;
            if (typeof PerformanceObserver === "function") {
              try {
                const obs = new PerformanceObserver(list => {
                  for (const entry of list.getEntries()) {
                    if (!entry.hadRecentInput) window.__f2127Cls += entry.value;
                  }
                });
                obs.observe({type: "layout-shift", buffered: true});
              } catch {}
            }
            const frame = document.querySelector(".device-frame, .display-housing") ?? document.querySelector(${JSON.stringify(SXGA_CANVAS_SELECTOR)});
            const r = frame.getBoundingClientRect();
            return {top: r.top, left: r.left, width: r.width, height: r.height};
          })()`);

          await bootFar2127InBrowserToTx(page);
          assert.equal(
            await page.evaluate(`${CLICK_DECK_CONTROL_EXPR}(${JSON.stringify(MENU_MATCHER)})`),
            true,
            "MENU open click must succeed in T4-021",
          );
          await page.delay(100);
          assert.equal(
            await page.evaluate(`${CLICK_DECK_CONTROL_EXPR}(${JSON.stringify(MENU_MATCHER)})`),
            true,
            "MENU close click must succeed in T4-021",
          );
          await page.delay(100);

          // 3) Measure >= 44x44px touch targets BEFORE Focus Mode so all 5 D15 tabs & toolbar buttons are visible
          const touchTargets = await page.evaluate(`(() =>
            Array.from(document.querySelectorAll("aside [role='tab'], [role='toolbar'] button, .workspace-toolbar button"))
              .filter(el => !el.closest("[hidden]") && getComputedStyle(el).display !== "none" && getComputedStyle(el).visibility !== "hidden")
              .map(el => {
                const br = el.getBoundingClientRect();
                return {
                  label: (el.textContent ?? el.getAttribute("aria-label") ?? "").trim().slice(0, 28),
                  w: Math.round(br.width),
                  h: Math.round(br.height),
                };
              })
          )()`);
          assert.ok(touchTargets.length >= 5, `Must inspect >= 5 visible D15 tab/toolbar touch targets before Focus Mode (got ${touchTargets.length})`);
          for (const tt of touchTargets) {
            assert.ok(
              tt.h >= 44 && tt.w >= 44,
              `Touch target "${tt.label}" (${tt.w}x${tt.h}px) violates >= 44x44px minimum target requirement`,
            );
          }

          // 4) Toggle Focus Mode -> settles immediately under reduced motion, dims/collapses aside, <= 1px horizontal overflow, 0.00px CLS
          const focusResult = await page.evaluate(`(() => {
            const toggle = document.querySelector("#device-focus-toggle, [data-focus-toggle]")
              ?? Array.from(document.querySelectorAll("input[type='checkbox'], button")).find(el => {
                const txt = (el.closest("label")?.textContent ?? "") + " " + (el.getAttribute("aria-label") ?? "") + " " + (el.textContent ?? "");
                return /tập\\s*trung|\\bfocus\\b/i.test(txt);
              });
            if (!toggle) return {found: false};
            toggle.click();
            return {found: true};
          })()`);
          assert.equal(focusResult.found, true, "Must find and toggle Focus Mode control");
          await page.waitForPaintSettle(2);

          const layoutCheck = await page.evaluate(`(() => {
            const aside = document.querySelector("aside");
            const asideCs = aside ? getComputedStyle(aside) : null;
            const asideRect = aside ? aside.getBoundingClientRect() : {width: 0};
            const frame = document.querySelector(".device-frame, .display-housing") ?? document.querySelector(${JSON.stringify(SXGA_CANVAS_SELECTOR)});
            const r = frame.getBoundingClientRect();
            const overflowX = document.documentElement.scrollWidth - window.innerWidth;
            return {
              asideOpacity: asideCs ? Number(asideCs.opacity) : 0,
              asideDisplay: asideCs?.display ?? "none",
              asideWidth: asideRect.width,
              rectAfter: {top: r.top, left: r.left},
              cls: Number(window.__f2127Cls ?? 0),
              overflowX,
            };
          })()`);

          assert.ok(
            layoutCheck.asideOpacity < 1 || layoutCheck.asideDisplay === "none" || layoutCheck.asideWidth === 0,
            `Focus Mode must immediately dim or collapse aside under reduced motion (opacity=${layoutCheck.asideOpacity}, display=${layoutCheck.asideDisplay})`,
          );
          assert.ok(layoutCheck.overflowX <= 1, `Horizontal overflow must be <= 1px (got ${layoutCheck.overflowX}px)`);
          assert.ok(
            Math.abs(layoutCheck.rectAfter.top - rectBefore.top) <= 0.5 && Math.abs(layoutCheck.rectAfter.left - rectBefore.left) <= 0.5,
            `0.00px CLS violated: frame shifted from (${rectBefore.left},${rectBefore.top}) to (${layoutCheck.rectAfter.left},${layoutCheck.rectAfter.top})`,
          );
          assert.ok(layoutCheck.cls <= 0.001, `Unexpected CLS layout-shift score: ${layoutCheck.cls}`);

          // 5) Emulate forced-colors: active -> assert matchMedia + active CSSOM @media (forced-colors: active) rule + zero errors
          await page.setEmulatedMedia({features: [{name: "forced-colors", value: "active"}]});
          await page.waitForPaintSettle(2);
          const forcedCheck = await page.evaluate(`(() => {
            const matches = window.matchMedia("(forced-colors: active)").matches;
            let hasForcedColorsRule = false;
            for (const sheet of Array.from(document.styleSheets)) {
              let rules;
              try { rules = sheet.cssRules; } catch { continue; }
              for (const rule of Array.from(rules ?? [])) {
                if (rule.conditionText && /forced-colors\\s*:\\s*active/i.test(rule.conditionText)) {
                  hasForcedColorsRule = true;
                }
              }
            }
            return {matches, hasForcedColorsRule};
          })()`);
          assert.equal(forcedCheck.matches, true, "Emulated forced-colors: active must match window.matchMedia");
          assert.equal(forcedCheck.hasForcedColorsRule, true, "Active CSSOM must include @media (forced-colors: active) rule");
          page.assertNoErrors("T4-021 Focus + reduced-motion + CLS + forced-colors");
        });
      });
    },
  },

  {
    id: "T4-022",
    name: "Live Chrome Settings JSON Export/Import & Replay round-trip + Web Audio buzzer toggle + zero external network",
    features: ["F36", "F37"],
    edgeCases: ["E16"],
    timeoutMs: 60000,
    async run() {
      await withLoopbackServer(async server => {
        await withCdpHttpPage(server.url("/far2127"), async page => {
          await bootFar2127InBrowserToTx(page);

          // 1) Toggle Web Audio buzzer button — unconditionally assert state flips & restores
          const audioFlip = await page.evaluate(`(() => {
            const btn = Array.from(document.querySelectorAll("button")).find(b =>
              /audio|âm\\s*thanh|buzzer|còi|loa/i.test((b.id ?? "") + " " + (b.getAttribute("aria-label") ?? "") + " " + (b.textContent ?? ""))
            );
            if (!btn) return {found: false};
            const snap = () => ({
              pressed: btn.getAttribute("aria-pressed"),
              text: (btn.textContent ?? "").trim(),
              cls: btn.className,
            });
            const before = snap();
            btn.click();
            const mid = snap();
            btn.click();
            const after = snap();
            return {found: true, before, mid, after};
          })()`);
          assert.equal(audioFlip.found, true, "Must locate Web Audio buzzer toggle button");
          const pressedFlipped = audioFlip.before.pressed !== null
            && audioFlip.mid.pressed !== audioFlip.before.pressed
            && audioFlip.after.pressed === audioFlip.before.pressed;
          const labelOrClassFlipped = (audioFlip.mid.text !== audioFlip.before.text && audioFlip.after.text === audioFlip.before.text)
            || (audioFlip.mid.cls !== audioFlip.before.cls && audioFlip.after.cls === audioFlip.before.cls);
          assert.ok(
            pressedFlipped || labelOrClassFlipped,
            `Web Audio buzzer toggle must flip aria-pressed or label/class and restore cleanly (${JSON.stringify(audioFlip)})`,
          );

          // 2) Mutate radar settings (range + EBL) asserting both clicks succeed & export Settings JSON from D15
          assert.equal(
            await page.evaluate(`${CLICK_DECK_CONTROL_EXPR}(${JSON.stringify("^range_plus$|range[^a-z0-9]*(?:\\+|plus|up|tăng)")})`),
            true,
            "range_plus click before Settings export must succeed",
          );
          assert.equal(
            await page.evaluate(`${CLICK_DECK_CONTROL_EXPR}(${JSON.stringify("^ebl_on$|EBL\\s*ON")})`),
            true,
            "ebl_on click before Settings export must succeed",
          );
          await page.delay(150);

          const exportedJson = await page.evaluate(`(() => {
            const aside = document.querySelector("aside");
            if (!aside) return null;
            const tabs = Array.from(aside.querySelectorAll("[role='tab']"));
            for (const tab of [null, ...tabs]) {
              if (tab) tab.click();
              const exportBtn = Array.from(aside.querySelectorAll("button")).find(b =>
                !b.closest("[hidden]") && /xuất\\s*(?:cấu\\s*hình|json)|export\\s*settings/i.test((b.getAttribute("aria-label") ?? "") + " " + (b.textContent ?? ""))
              );
              if (exportBtn) {
                exportBtn.click();
                const ta = aside.querySelector("textarea:not([hidden]), [role='tabpanel']:not([hidden]) textarea");
                return ta ? ta.value : null;
              }
            }
            return null;
          })()`);
          assert.ok(typeof exportedJson === "string" && exportedJson.trim().startsWith("{"), "Export Settings must populate valid JSON textarea");
          const parsedExport = JSON.parse(exportedJson);
          assert.ok(parsedExport && typeof parsedExport === "object", "Exported settings JSON must parse cleanly");

          // 3) E16: Import malicious __proto__ payload -> UI MUST reject fail-closed with error status
          const badImportStatus = await page.evaluate(`(() => {
            const aside = document.querySelector("aside");
            const ta = aside.querySelector("[role='tabpanel']:not([hidden]) textarea");
            const importBtn = Array.from(aside.querySelectorAll("button")).find(b =>
              !b.closest("[hidden]") && /nạp\\s*(?:cấu\\s*hình|json)|import\\s*settings|restore/i.test((b.getAttribute("aria-label") ?? "") + " " + (b.textContent ?? ""))
            );
            if (!ta || !importBtn) return null;
            ta.value = '{"__proto__":{"polluted":true}}';
            ta.dispatchEvent(new Event("input", {bubbles: true}));
            importBtn.click();
            const statuses = Array.from(aside.querySelectorAll("[role='status'], [role='alert'], [aria-live], output, .settings-status, .validation-status"))
              .filter(el => !el.closest("[hidden]"))
              .map(el => (el.textContent ?? "").trim()).join(" | ");
            return statuses;
          })()`);
          assert.ok(badImportStatus !== null, "Must locate Settings Import textarea & button");
          assert.match(badImportStatus, SETTINGS_REJECT_RE, `Malicious settings JSON must be rejected with clear error status (E16): ${badImportStatus}`);

          // 4) Hold POWER 3200ms via real CDP holdElementMouse -> verify radar actually powered OFF
          await page.holdElementMouse(POWER_DECK_LOCATOR_EXPR, 3200);
          await page.delay(220);
          await page.waitForPaintSettle(2);
          const offConfirm = await page.evaluate(`(() => {
            const veil = document.querySelector(".off-screen, [data-off-screen], [id*='off-screen']");
            const veilVisible = Boolean(
              veil &&
              !veil.hidden &&
              veil.getAttribute("aria-hidden") !== "true" &&
              getComputedStyle(veil).display !== "none" &&
              getComputedStyle(veil).visibility !== "hidden" &&
              Number(getComputedStyle(veil).opacity) > 0
            );
            const uiTxt = Array.from(document.querySelectorAll("[role='status'], [aria-live], .instructor-telemetry, .console-status-strip, [data-power-state]"))
              .map(el => (el.getAttribute("data-power-state") ?? "") + " " + (el.textContent ?? "")).join(" ");
            return {veilVisible, saysOff: /\\b(?:POWER\\s*OFF|OFF)\\b|ĐANG\\s*TẮT/i.test(uiTxt)};
          })()`);
          assert.ok(
            offConfirm.veilVisible || offConfirm.saysOff,
            `Holding POWER 3200ms must power FAR-2127 OFF before settings import (${JSON.stringify(offConfirm)})`,
          );

          // 5) Restore valid exported JSON -> confirm restore -> power back ON -> Replay Verify PASS
          const goodImportStatus = await page.evaluate(`((jsonStr) => {
            const aside = document.querySelector("aside");
            const ta = aside.querySelector("[role='tabpanel']:not([hidden]) textarea");
            const importBtn = Array.from(aside.querySelectorAll("button")).find(b =>
              !b.closest("[hidden]") && /nạp\\s*(?:cấu\\s*hình|json)|import\\s*settings|restore/i.test((b.getAttribute("aria-label") ?? "") + " " + (b.textContent ?? ""))
            );
            if (!ta || !importBtn) return null;
            ta.value = jsonStr;
            ta.dispatchEvent(new Event("input", {bubbles: true}));
            importBtn.click();
            return Array.from(aside.querySelectorAll("[role='status'], [role='alert'], [aria-live], output, .settings-status, .validation-status"))
              .filter(el => !el.closest("[hidden]"))
              .map(el => (el.textContent ?? "").trim()).join(" | ");
          })(${JSON.stringify(exportedJson)})`);
          assert.match(goodImportStatus ?? "", SETTINGS_RESTORE_RE, `Valid settings restore must confirm success: ${goodImportStatus}`);

          await bootFar2127InBrowserToTx(page);
          const replayClicked = await page.evaluate(`${CLICK_ASIDE_BUTTON_EXPR}(${JSON.stringify("kiểm\\s*tra\\s*replay|verify\\s*replay|replay\\s*check")})`);
          assert.equal(replayClicked, true, "Must find and click Replay verification button in D15");
          await page.delay(200);

          const replayText = await page.evaluate(`(() =>
            Array.from(document.querySelectorAll("aside [role='status'], aside [aria-live], aside output, aside .validation-status, aside .replay-status, .d15-live-rail"))
              .filter(el => !el.closest("[hidden]"))
              .map(el => (el.textContent ?? "").trim())
              .filter(Boolean).join(" | ")
          )()`);
          assert.doesNotMatch(replayText, REPLAY_FAIL_RE, `Replay check reported failure: ${replayText}`);
          assert.match(replayText, REPLAY_PASS_RE, `Replay check must show explicit PASS/VERIFIED status (got: ${replayText})`);

          page.assertNoErrors("T4-022 Settings/Replay + Audio + Zero External Network");
        });
      });
    },
  },

  {
    id: "T4-023",
    name: "Live Chrome Offline Standalone file:///.../dist/FAR-2127-Standalone.html CSP connect-src 'none' & SXGA pixel entropy",
    features: ["F11", "F38"],
    edgeCases: [],
    timeoutMs: 45000,
    async run() {
      await withCdpFilePage("dist/FAR-2127-Standalone.html", async page => {
        const metaInfo = await page.evaluate(`(() => {
          const csp = document.querySelector("meta[http-equiv='Content-Security-Policy']")?.getAttribute("content") ?? "";
          const note = Array.from(document.querySelectorAll("[role='note']")).map(el => el.textContent ?? "").join(" | ");
          const importMap = document.querySelector("script[type='importmap']")?.textContent ?? "";
          return {csp, note, hasFar2127ImportMap: importMap.includes("far2127://")};
        })()`);

        assert.ok(metaInfo.csp.includes("connect-src 'none'"), `Standalone HTML must enforce CSP connect-src 'none', got "${metaInfo.csp}"`);
        assert.ok(metaInfo.note.includes(MANDATORY_NOTICE), `Standalone HTML missing mandatory PUBLIC REFERENCE notice: ${metaInfo.note}`);
        assert.equal(metaInfo.hasFar2127ImportMap, true, "Standalone HTML must embed far2127:// importmap");

        await bootFar2127InBrowserToTx(page);

        // Interact with Range and Menu offline — every control click MUST succeed
        assert.equal(
          await page.evaluate(`${CLICK_DECK_CONTROL_EXPR}(${JSON.stringify("^range_plus$|range[^a-z0-9]*(?:\\+|plus|up|tăng)")})`),
          true,
          "Offline standalone range_plus click must succeed",
        );
        await page.delay(120);
        assert.equal(
          await page.evaluate(`${CLICK_DECK_CONTROL_EXPR}(${JSON.stringify(MENU_MATCHER)})`),
          true,
          "Offline standalone MENU open click must succeed",
        );
        await page.delay(120);
        assert.equal(
          await page.evaluate(`${CLICK_DECK_CONTROL_EXPR}(${JSON.stringify(MENU_MATCHER)})`),
          true,
          "Offline standalone MENU close click must succeed",
        );
        await page.delay(120);

        // Unconditionally verify Replay inside offline file:// bundle
        const replayClicked = await page.evaluate(`${CLICK_ASIDE_BUTTON_EXPR}(${JSON.stringify("kiểm\\s*tra\\s*replay|verify\\s*replay|replay\\s*check")})`);
        assert.equal(replayClicked, true, "Offline standalone D15 must expose and execute Replay verification button");
        await page.delay(200);
        const replayText = await page.evaluate(`(() =>
          Array.from(document.querySelectorAll("aside [role='status'], aside [aria-live], aside output, aside .validation-status, aside .replay-status, .d15-live-rail"))
            .filter(el => !el.closest("[hidden]"))
            .map(el => (el.textContent ?? "").trim())
            .filter(Boolean).join(" | ")
        )()`);
        assert.doesNotMatch(replayText, REPLAY_FAIL_RE, `Offline standalone Replay reported failure: ${replayText}`);
        assert.match(replayText, REPLAY_PASS_RE, `Offline standalone Replay must show explicit PASS/VERIFIED status (got: ${replayText})`);

        // allowedOrigin: null guarantees ZERO external http/https requests on file://
        page.assertNoErrors("T4-023 file:// FAR-2127-Standalone.html");
      });
    },
  },

  {
    id: "T4-024",
    name: "Live Chrome Non-Regression smoke on HTTP / (FCV-588) & HTTP /mdc2060 (MDC-2060) + Electron Isolation",
    features: ["F38"],
    edgeCases: ["E17"],
    timeoutMs: 60000,
    async run() {
      await withLoopbackServer(async server => {
        // 1) Live Chrome non-regression on HTTP / (FURUNO FCV-588)
        await server.assertStrictSecurityHeaders("/");
        await withCdpHttpPage(server.url("/"), async page => {
          const domInfo = await page.evaluate(`(() => {
            const notes = Array.from(document.querySelectorAll("[role='note']")).map(el => el.textContent ?? "").join(" | ");
            const aside = document.querySelector("aside");
            return {
              title: document.title,
              h1: document.querySelector("h1")?.textContent ?? "",
              notes,
              asideTabs: aside ? aside.querySelectorAll("[role='tab']").length : 0,
              asidePanels: aside ? aside.querySelectorAll("[role='tabpanel']").length : 0,
              outerHtml: document.documentElement.outerHTML,
            };
          })()`);

          assert.match(domInfo.title + " " + domInfo.h1, /FCV-588/i, "Root / must serve FCV-588 console");
          assert.ok(domInfo.notes.includes(MANDATORY_NOTICE), "FCV-588 must display mandatory PUBLIC REFERENCE notice");
          assert.equal(domInfo.asideTabs, 5, "FCV-588 D15 aside must keep exact 5 tabs");
          assert.equal(domInfo.asidePanels, 5, "FCV-588 D15 aside must keep exact 5 tabpanels");
          assert.doesNotMatch(
            domInfo.outerHtml,
            /FAR-2127|RCU-014|RCU-015|MU-201CR|MDC-2060|KODEN J2000/i,
            "FCV-588 root / DOM must have zero cross-device contamination",
          );

          const offStats = await page.inspectCanvas("#echo-canvas");
          assert.ok(offStats, "FCV-588 #echo-canvas must exist");
          assert.equal(offStats.width, 480);
          assert.equal(offStats.height, 640);

          await page.clickSelector("#btn-quick-power");
          await page.delay(320);
          await page.waitForPaintSettle(2);

          const onStats = await page.inspectCanvas("#echo-canvas");
          assert.ok(onStats.uniqueColors >= 10, `FCV-588 #echo-canvas uniqueColors=${onStats.uniqueColors} < 10`);
          assert.ok(onStats.nonBlack > 1000, `FCV-588 #echo-canvas nonBlack=${onStats.nonBlack} <= 1000`);
          assert.ok(onStats.renderedWidth > 100 && onStats.renderedHeight > 100, "FCV-588 #echo-canvas rendered size too small");
          assert.notEqual(onStats.frameHash, offStats.frameHash, "FCV-588 #echo-canvas must render after power-on");

          const offHidden = await page.evaluate(`(() => {
            const v = document.querySelector("#off-screen, .off-screen");
            if (!v) return true;
            const cs = getComputedStyle(v);
            return Boolean(v.hidden || v.getAttribute("aria-hidden") === "true" || cs.display === "none" || Number(cs.opacity) === 0);
          })()`);
          assert.equal(offHidden, true, "FCV-588 #off-screen veil must hide after power-on");
          page.assertNoErrors("T4-024 / (FCV-588)");
        });

        // 2) Live Chrome non-regression on HTTP /mdc2060 (KODEN MDC-2060)
        await server.assertStrictSecurityHeaders("/mdc2060");
        await withCdpHttpPage(server.url("/mdc2060"), async page => {
          const domInfo = await page.evaluate(`(() => {
            const notes = Array.from(document.querySelectorAll("[role='note']")).map(el => el.textContent ?? "").join(" | ");
            return {
              title: document.title,
              h1: document.querySelector("h1")?.textContent ?? "",
              notes,
              outerHtml: document.documentElement.outerHTML,
            };
          })()`);

          assert.match(domInfo.title + " " + domInfo.h1, /MDC-2060/i, "/mdc2060 must serve KODEN MDC-2060 console");
          assert.ok(domInfo.notes.includes(MANDATORY_NOTICE), "MDC-2060 must display mandatory PUBLIC REFERENCE notice");
          assert.doesNotMatch(
            domInfo.outerHtml,
            /FAR-2127|RCU-014|RCU-015|MU-201CR|KODEN J2000/i,
            "MDC-2060 /mdc2060 DOM must have zero FAR-2127 contamination",
          );

          const offStats = await page.inspectCanvas("#ppi-canvas");
          assert.ok(offStats, "MDC-2060 #ppi-canvas must exist");
          assert.equal(offStats.width, 480);
          assert.equal(offStats.height, 640);

          await page.clickSelector("#btn-power");
          await page.delay(150);
          await page.clickSelector("#btn-skip-preheat");
          await page.delay(150);
          await page.clickSelector("#btn-stby-tx");
          await page.delay(250);
          await page.clickSelector("#btn-step");
          await page.delay(180);
          await page.waitForPaintSettle(2);

          const txStats = await page.inspectCanvas("#ppi-canvas");
          assert.ok(txStats.uniqueColors >= 10, `MDC-2060 #ppi-canvas uniqueColors=${txStats.uniqueColors} < 10`);
          assert.ok(txStats.ppiCircleNonBg >= 400, `MDC-2060 #ppi-canvas ppiCircleNonBg=${txStats.ppiCircleNonBg} < 400`);
          assert.ok(txStats.renderedWidth >= 200 && txStats.renderedHeight >= 260, "MDC-2060 #ppi-canvas rendered size too small");
          assert.notEqual(txStats.frameHash, offStats.frameHash, "MDC-2060 #ppi-canvas must render echoes after boot-to-TX");

          const offHidden = await page.evaluate(`(() => {
            const v = document.querySelector("#off-screen, .off-screen");
            if (!v) return true;
            const cs = getComputedStyle(v);
            return Boolean(v.hidden || v.getAttribute("aria-hidden") === "true" || cs.display === "none" || Number(cs.opacity) === 0);
          })()`);
          assert.equal(offHidden, true, "MDC-2060 #off-screen veil must hide in TX");
          page.assertNoErrors("T4-024 /mdc2060 (MDC-2060)");
        });
      });

      // 3) E17: FCV-588 Electron packaging isolation (0 FAR-2127 files or sync references)
      const electronDir = path.join(REPO_ROOT, "apps", "fcv588-electron-p30");
      assert.equal(existsSync(electronDir), true, "apps/fcv588-electron-p30/ directory must exist");
      const electronFiles = await walkDirectoryRel(electronDir);
      const farLeaks = electronFiles.filter(f => /far2127/i.test(f));
      assert.deepEqual(farLeaks, [], `apps/fcv588-electron-p30/ must contain 0 FAR-2127 files (E17): ${farLeaks.join(", ")}`);

      const syncScript = await readWorkspaceText("tools/sync_fcv588_electron.mjs");
      assert.doesNotMatch(syncScript, /far2127/i, "tools/sync_fcv588_electron.mjs must contain 0 far2127 references (E17)");
    },
  },
];
