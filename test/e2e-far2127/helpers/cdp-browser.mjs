/**
 * Zero-dependency Node 22 WebSocket Chrome DevTools Protocol (CDP) driver for FURUNO FAR-2127 E2E tests.
 * Includes:
 * - Linux AF_UNIX 108-byte SingletonSocket protection (short /tmp/f2127_cdp_XXXXXX + >60-byte UTF-8 TMPDIR sanitizer)
 * - Windows/Linux deterministic 1440x960 viewport override (pre + post navigation) & paint settle
 * - Parameterized SXGA 1280x1024 (ppiCenter 500,512 r=430 + right sidebar) Canvas 2D pixel entropy & frame-hash oracle
 * - Authentic mouse/wheel/keyboard/hold inputs, emulated media (prefers-reduced-motion, forced-colors), and 5-channel error checks
 */
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {existsSync, statSync} from "node:fs";
import {mkdtemp, rm, writeFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {pathToFileURL} from "node:url";
import {E2eTargetError, requireWorkspaceFile} from "./module-loader.mjs";

export const MAX_SAFE_TMPDIR_LEN = 60;

export const delay = ms => new Promise(resolve => {
  const t = setTimeout(resolve, ms);
  if (typeof t.unref === "function") t.unref();
});

/**
 * Returns a shallow clone of baseEnv with overly long TMPDIR/TMP/TEMP variables sanitized on non-Windows
 * platforms so Chromium's AF_UNIX SingletonSocket path never exceeds Linux's 108-byte sun_path limit
 * (protecting both /com.google.Chrome.XXXXXX/SingletonSocket = 41B and /com.chromium.Chromium.XXXXXX/SingletonSocket = 45B).
 * Never mutates baseEnv or process.env in place.
 */
export function sanitizeChromeEnv(baseEnv = process.env, platform = process.platform) {
  const env = {...baseEnv};
  if (platform !== "win32") {
    const hasShortTmp = existsSync("/tmp");
    for (const key of ["TMPDIR", "TMP", "TEMP"]) {
      if (typeof env[key] === "string" && Buffer.byteLength(env[key], "utf8") > MAX_SAFE_TMPDIR_LEN) {
        if (hasShortTmp) {
          env[key] = "/tmp";
        } else {
          delete env[key];
        }
      }
    }
  }
  return env;
}

/**
 * Resolves a short temp root for Chrome --user-data-dir.
 * On non-Windows platforms, always prefers "/tmp" so /tmp/f2127_cdp_XXXXXX/SingletonSocket stays ~37 bytes (<< 108).
 */
export function resolveShortCdpTempRoot(platform = process.platform) {
  if (platform !== "win32") {
    return existsSync("/tmp") ? "/tmp" : os.tmpdir();
  }
  return os.tmpdir();
}

export function findChromiumBinary() {
  const envBin = process.env.CHROME_BIN;
  if (envBin && existsSync(envBin)) return envBin;
  const candidates = process.platform === "win32"
    ? [
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      ]
    : [
        "/usr/bin/google-chrome",
        "/usr/bin/google-chrome-stable",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
      ];
  return candidates.find(candidate => existsSync(candidate)) ?? null;
}

/**
 * Parameterized anti-cheat Canvas 2D pixel entropy & frame-hash oracle executed inside Chrome.
 * Defaults to FAR-2127 SXGA 1280x1024 geometry (PPI center 500,512 radius 430, right sidebar x >= 940),
 * and falls back gracefully for FCV-588 / MDC-2060 non-regression canvases.
 */
export const CANVAS_PIXEL_ORACLE_EXPR = `((selector = 'canvas[width="1280"][height="1024"], canvas', geom = null) => {
  const canvas = document.querySelector(selector);
  if (!canvas) return null;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const { width, height } = canvas;
  if (!(width > 0 && height > 0)) return null;
  const { data } = ctx.getImageData(0, 0, width, height);
  const buckets = new Set();
  let nonBlack = 0;
  const bgX = Math.min(4, width - 1);
  const bgY = Math.min(4, height - 1);
  const bgIdx = (bgY * width + bgX) * 4;
  const bgR = data[bgIdx] ?? 0;
  const bgG = data[bgIdx + 1] ?? 0;
  const bgB = data[bgIdx + 2] ?? 0;
  const isSxga = width === 1280 && height === 1024;
  const cx = geom && Number.isFinite(geom.ppiCenterX)
    ? geom.ppiCenterX
    : (isSxga ? 500 : width * 0.5);
  const cy = geom && Number.isFinite(geom.ppiCenterY)
    ? geom.ppiCenterY
    : (isSxga ? 512 : height * 0.48);
  const r = geom && Number.isFinite(geom.ppiRadius)
    ? geom.ppiRadius
    : (isSxga ? 430 : Math.min(width, height) * 0.42);
  const r2 = r * r;
  const sidebarX = geom && Number.isFinite(geom.sidebarX)
    ? geom.sidebarX
    : (isSxga ? 940 : width);
  let ppiCircleNonBg = 0;
  let sidebarNonBg = 0;
  let hash = 2166136261 >>> 0;
  for (let y = 0; y < height; y += 2) {
    for (let x = 0; x < width; x += 2) {
      const i = (y * width + x) * 4;
      const rCh = data[i];
      const gCh = data[i + 1];
      const bCh = data[i + 2];
      if (rCh > 8 || gCh > 8 || bCh > 8) nonBlack++;
      buckets.add(((rCh >> 4) << 8) | ((gCh >> 4) << 4) | (bCh >> 4));
      const dist = Math.abs(rCh - bgR) + Math.abs(gCh - bgG) + Math.abs(bCh - bgB);
      if (dist > 45) {
        if (((x - cx) ** 2 + (y - cy) ** 2) <= r2) ppiCircleNonBg++;
        if (x >= sidebarX) sidebarNonBg++;
      }
      if ((x % 16 === 0) && (y % 16 === 0)) {
        hash = Math.imul(hash ^ (rCh ^ (gCh << 1) ^ (bCh << 2)), 16777619) >>> 0;
      }
    }
  }
  const rect = canvas.getBoundingClientRect();
  return {
    width,
    height,
    renderedWidth: Math.round(rect.width),
    renderedHeight: Math.round(rect.height),
    uniqueColors: buckets.size,
    nonBlack,
    ppiCircleNonBg,
    sidebarNonBg,
    frameHash: hash,
  };
})`;

function isAllowedRequestUrl(reqUrl, allowedOrigin) {
  if (!reqUrl || typeof reqUrl !== "string") return true;
  if (
    reqUrl.startsWith("file:") ||
    reqUrl.startsWith("data:") ||
    reqUrl.startsWith("about:") ||
    reqUrl.startsWith("blob:")
  ) {
    return true;
  }
  if (!allowedOrigin) return false;
  try {
    return new URL(reqUrl).origin === new URL(allowedOrigin).origin;
  } catch {
    return false;
  }
}

function buildElementLookupJs(selectorOrLocatorExpr) {
  if (selectorOrLocatorExpr && typeof selectorOrLocatorExpr === "object" && typeof selectorOrLocatorExpr.locatorExpr === "string") {
    return `(${selectorOrLocatorExpr.locatorExpr})`;
  }
  if (typeof selectorOrLocatorExpr === "string") {
    const trimmed = selectorOrLocatorExpr.trim();
    if (!trimmed) {
      throw new TypeError("Element selector or locator expression must be a non-empty string");
    }
    if (trimmed.startsWith("(")) {
      return trimmed;
    }
    return `document.querySelector(${JSON.stringify(trimmed)})`;
  }
  throw new TypeError("Element target must be a CSS selector string, parenthesized locator expression, or {locatorExpr}");
}

async function terminateChrome(child) {
  if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  const exited = await Promise.race([
    once(child, "exit").then(() => true),
    delay(1000).then(() => false),
  ]);
  if (!exited && child.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {
      return;
    }
    await Promise.race([once(child, "exit"), delay(1500)]);
  }
}

export async function launchCdpSession({
  browserBin = findChromiumBinary(),
  viewport = {width: 1440, height: 960, deviceScaleFactor: 1, mobile: false},
  startupTimeoutMs = 30000,
  commandTimeoutMs = 20000,
  allowedOrigin = null,
  env = process.env,
} = {}) {
  if (!browserBin) {
    throw new E2eTargetError(
      "E2E_BROWSER_MISSING",
      "No local Chrome/Chromium binary found for CDP verification",
      {},
    );
  }

  const tempRoot = resolveShortCdpTempRoot();
  const userDataDir = await mkdtemp(path.join(tempRoot, "f2127_cdp_"));
  if (process.platform !== "win32") {
    const socketPath = path.join(userDataDir, "SingletonSocket");
    const socketBytes = Buffer.byteLength(socketPath, "utf8");
    if (socketBytes >= 100) {
      await rm(userDataDir, {recursive: true, force: true}).catch(() => {});
      throw new Error(
        `Chrome SingletonSocket path too long for Linux AF_UNIX limit (${socketBytes} bytes >= 100): ${socketPath}`,
      );
    }
  }

  const chromeEnv = sanitizeChromeEnv(env);
  const args = [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-crash-reporter",
    "--no-first-run",
    "--no-default-browser-check",
    "--mute-audio",
    "--force-device-scale-factor=1",
    `--window-size=${viewport.width},${viewport.height}`,
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "about:blank",
  ];

  const chrome = spawn(browserBin, args, {
    env: chromeEnv,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  chrome.stdout?.resume();

  let ws = null;
  let closed = false;
  let startedOk = false;
  let chromeClosed = false;
  let resolveChromeClose = null;
  const chromeClosePromise = new Promise(resolve => {
    resolveChromeClose = resolve;
    chrome.once("close", () => {
      chromeClosed = true;
      resolve();
    });
  });
  let stderrLog = "";
  let spawnError = null;
  let startupReject = null;
  const pending = new Map();
  let nextCmdId = 1;
  const loadWaiters = new Set();

  const pageErrors = [];
  const consoleErrors = [];
  const httpErrors = [];
  const networkErrors = [];
  const externalNetworkRequests = [];

  function rejectAllPending(reason) {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(reason);
    }
    pending.clear();
    for (const waiter of loadWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(reason);
    }
    loadWaiters.clear();
  }

  chrome.once("error", err => {
    spawnError = err;
    chromeClosed = true;
    resolveChromeClose?.();
    const wrapped = new Error(`Failed to spawn Chrome binary (${browserBin}): ${err.message}`, {cause: err});
    if (startupReject) {
      startupReject(wrapped);
    } else {
      rejectAllPending(wrapped);
    }
  });

  async function cleanup() {
    if (closed) return;
    closed = true;
    rejectAllPending(new Error("CDP session closed"));
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      try {
        ws.close();
      } catch {
        // Ignore ws close errors during teardown
      }
    }
    await terminateChrome(chrome);
    chrome.stdout?.resume();
    chrome.stderr?.resume();
    if (!chromeClosed) {
      await Promise.race([chromeClosePromise, delay(750)]);
    }
    await rm(userDataDir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}).catch(() => {});
    if (!startedOk) {
      await new Promise(resolve => setTimeout(resolve, 120));
      if (existsSync(userDataDir)) {
        await rm(userDataDir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}).catch(() => {});
      }
    }
  }

  try {
    const devToolsWsUrl = await new Promise((resolve, reject) => {
      if (spawnError) {
        reject(new Error(`Failed to spawn Chrome binary (${browserBin}): ${spawnError.message}`, {cause: spawnError}));
        return;
      }
      let settled = false;
      const cleanupStartupListeners = () => {
        clearTimeout(timer);
        chrome.stderr.off("data", onData);
        chrome.off("exit", onEarlyExit);
        startupReject = null;
      };
      const finishResolve = value => {
        if (settled) return;
        settled = true;
        cleanupStartupListeners();
        resolve(value);
      };
      const finishReject = err => {
        if (settled) return;
        settled = true;
        cleanupStartupListeners();
        reject(err);
      };

      const timer = setTimeout(() => {
        finishReject(new Error(`Timed out waiting for Chrome DevTools endpoint (${startupTimeoutMs}ms). stderr=${stderrLog}`));
      }, startupTimeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      const onData = chunk => {
        stderrLog += String(chunk);
        const match = stderrLog.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match) {
          finishResolve(match[1]);
        }
      };
      const onEarlyExit = (code, signal) => {
        finishReject(new Error(`Chrome exited early during startup (code=${code}, signal=${signal}). stderr=${stderrLog}`));
      };

      startupReject = finishReject;
      chrome.stderr.on("data", onData);
      chrome.once("exit", onEarlyExit);
    });

    const debugPort = new URL(devToolsWsUrl).port;
    const listRes = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    if (!listRes.ok) {
      throw new Error(`Failed to fetch Chrome targets list: HTTP ${listRes.status}`);
    }
    const targets = await listRes.json();
    const pageTarget = targets.find(t => t.type === "page" && t.webSocketDebuggerUrl);
    if (!pageTarget) {
      throw new Error(`No page target found in Chrome DevTools list: ${JSON.stringify(targets)}`);
    }

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out connecting to Chrome CDP WebSocket")), startupTimeoutMs);
      if (typeof timer.unref === "function") timer.unref();
      const onOpen = () => {
        clearTimeout(timer);
        resolve();
      };
      const onError = evt => {
        clearTimeout(timer);
        reject(new Error(`Chrome CDP WebSocket connection failed: ${evt?.message ?? "error"}`));
      };
      ws.addEventListener("open", onOpen, {once: true});
      ws.addEventListener("error", onError, {once: true});
    });

    chrome.once("exit", (code, signal) => {
      rejectAllPending(new Error(`Chrome process exited unexpectedly (code=${code}, signal=${signal})`));
    });
    ws.addEventListener("close", () => {
      rejectAllPending(new Error("Chrome CDP WebSocket closed"));
    });
    ws.addEventListener("error", () => {
      rejectAllPending(new Error("Chrome CDP WebSocket error"));
    });
    ws.addEventListener("message", evt => {
      let msg;
      try {
        msg = JSON.parse(String(evt.data));
      } catch {
        return;
      }
      if (msg.id !== undefined) {
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(`CDP ${entry.method} failed: ${msg.error.message} (${msg.error.code})`));
        } else {
          entry.resolve(msg.result ?? {});
        }
        return;
      }
      if (msg.method === "Page.loadEventFired") {
        for (const waiter of Array.from(loadWaiters)) {
          loadWaiters.delete(waiter);
          clearTimeout(waiter.timer);
          waiter.resolve();
        }
      } else if (msg.method === "Runtime.exceptionThrown") {
        const det = msg.params?.exceptionDetails;
        pageErrors.push(det?.exception?.description ?? det?.text ?? JSON.stringify(det));
      } else if (msg.method === "Runtime.consoleAPICalled") {
        if (msg.params?.type === "error") {
          const text = (msg.params.args ?? []).map(a => a.description ?? a.value ?? "").join(" ");
          consoleErrors.push(text || "console.error");
        }
      } else if (msg.method === "Log.entryAdded") {
        if (msg.params?.entry?.level === "error") {
          consoleErrors.push(msg.params.entry.text ?? JSON.stringify(msg.params.entry));
        }
      } else if (msg.method === "Network.requestWillBeSent") {
        const reqUrl = msg.params?.request?.url;
        if (!isAllowedRequestUrl(reqUrl, allowedOrigin)) {
          externalNetworkRequests.push(reqUrl);
        }
      } else if (msg.method === "Network.responseReceived") {
        const resp = msg.params?.response;
        if (resp && Number(resp.status) >= 400) {
          httpErrors.push({url: resp.url, status: resp.status, statusText: resp.statusText});
        }
      } else if (msg.method === "Network.loadingFailed") {
        if (!msg.params?.canceled) {
          networkErrors.push({
            requestId: msg.params?.requestId,
            errorText: msg.params?.errorText,
            blockedReason: msg.params?.blockedReason ?? null,
          });
        }
      }
    });

    const send = (method, params = {}, timeoutMs = commandTimeoutMs) => {
      if (closed || !ws || ws.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error(`Cannot send CDP ${method}: session is not open`));
      }
      const id = nextCmdId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
        pending.set(id, {method, resolve, reject, timer});
        ws.send(JSON.stringify({id, method, params}));
      });
    };

    const deviceMetrics = {
      ...viewport,
      screenWidth: viewport.screenWidth ?? viewport.width,
      screenHeight: viewport.screenHeight ?? viewport.height,
    };
    await send("Page.enable");
    await send("Runtime.enable");
    await send("Log.enable");
    await send("Network.enable");
    await send("Page.bringToFront").catch(() => {});
    await send("Emulation.setDeviceMetricsOverride", deviceMetrics);

    const evaluate = async (expression, {awaitPromise = true, timeoutMs = commandTimeoutMs} = {}) => {
      const res = await send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise,
      }, timeoutMs);
      if (res.exceptionDetails) {
        const msg = res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "Evaluation exception";
        throw new Error(`Page evaluation error: ${msg}`);
      }
      return res.result?.value;
    };

    const waitForPaintSettle = async (frames = 2) => {
      const n = Math.max(1, Math.min(10, Math.floor(frames)));
      await evaluate(`new Promise(resolve => {
        let left = ${n};
        function step() {
          if (--left <= 0) resolve(true);
          else requestAnimationFrame(step);
        }
        requestAnimationFrame(step);
      })`);
    };

    const navigate = async (url, {timeoutMs = 15000, settleMs = 120} = {}) => {
      let waiter = null;
      const loadPromise = new Promise((resolve, reject) => {
        waiter = {
          resolve,
          reject,
          timer: setTimeout(() => {
            loadWaiters.delete(waiter);
            reject(new Error(`Navigation to ${url} timed out waiting for loadEventFired (${timeoutMs}ms)`));
          }, timeoutMs),
        };
        if (typeof waiter.timer.unref === "function") waiter.timer.unref();
        loadWaiters.add(waiter);
      });
      loadPromise.catch(() => {});

      const disarmWaiter = () => {
        if (!waiter) return;
        loadWaiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter = null;
      };

      let navRes;
      try {
        navRes = await send("Page.navigate", {url}, timeoutMs);
        if (navRes?.errorText) {
          throw new Error(`Navigation to ${url} failed: ${navRes.errorText}`);
        }
      } catch (err) {
        disarmWaiter();
        throw err;
      }

      try {
        await loadPromise;
      } finally {
        disarmWaiter();
      }
      await send("Emulation.setDeviceMetricsOverride", deviceMetrics);
      if (settleMs > 0) await delay(settleMs);
      return navRes;
    };

    const waitForCondition = async (predicateExpr, {timeoutMs = 5000, pollMs = 50, label = "condition"} = {}) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const ok = await evaluate(`Boolean(${predicateExpr})`);
        if (ok) return true;
        await delay(pollMs);
      }
      throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
    };

    const clickSelector = async selector => {
      const clicked = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.click();
        return true;
      })()`);
      if (!clicked) throw new Error(`clickSelector failed: no element matches ${selector}`);
      return true;
    };

    const dispatchKey = async (type, opts = {}) => send("Input.dispatchKeyEvent", {type, ...opts});

    const dispatchMouse = async (type, opts = {}) => send("Input.dispatchMouseEvent", {type, ...opts});

    const dispatchWheel = async (x, y, deltaX = 0, deltaY = 0) =>
      dispatchMouse("mouseWheel", {
        x,
        y,
        deltaX,
        deltaY,
        pointerType: "mouse",
      });

    const clickAt = async (x, y, {button = "left", clickCount = 1} = {}) => {
      const buttonsMask = button === "right" ? 2 : button === "middle" ? 4 : 1;
      await dispatchMouse("mouseMoved", {
        x,
        y,
        button: "none",
        buttons: 0,
        pointerType: "mouse",
      });
      await dispatchMouse("mousePressed", {
        x,
        y,
        button,
        buttons: buttonsMask,
        clickCount,
        pointerType: "mouse",
      });
      await dispatchMouse("mouseReleased", {
        x,
        y,
        button,
        buttons: 0,
        clickCount,
        pointerType: "mouse",
      });
      return {x, y, button, clickCount};
    };

    const holdElementMouse = async (selectorOrLocatorExpr, durationMs = 150) => {
      if (!Number.isFinite(durationMs) || durationMs < 0) {
        throw new RangeError(`holdElementMouse durationMs must be finite >= 0, got ${durationMs}`);
      }
      const lookupJs = buildElementLookupJs(selectorOrLocatorExpr);
      const targetInfo = await evaluate(`(() => {
        const el = ${lookupJs};
        if (!el) return {found: false, reason: "not_found"};
        el.scrollIntoView({block: "center", inline: "center", behavior: "instant"});
        const rect = el.getBoundingClientRect();
        if (!(rect.width > 0 && rect.height > 0)) {
          return {found: false, reason: "zero_size", width: rect.width, height: rect.height};
        }
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) {
          return {found: false, reason: "out_of_viewport", x, y};
        }
        const hit = document.elementFromPoint(x, y);
        const hitOk = Boolean(hit && (hit === el || el.contains(hit)));
        return {found: true, x, y, width: rect.width, height: rect.height, hitOk};
      })()`);
      if (!targetInfo?.found) {
        throw new Error(`holdElementMouse failed (${targetInfo?.reason ?? "unknown"}): ${JSON.stringify(targetInfo)}`);
      }
      if (!targetInfo.hitOk) {
        throw new Error(`holdElementMouse target occluded at (${targetInfo.x}, ${targetInfo.y})`);
      }

      await dispatchMouse("mouseMoved", {
        x: targetInfo.x,
        y: targetInfo.y,
        button: "none",
        buttons: 0,
      });
      await dispatchMouse("mousePressed", {
        x: targetInfo.x,
        y: targetInfo.y,
        button: "left",
        buttons: 1,
        clickCount: 1,
        pointerType: "mouse",
      });
      try {
        await new Promise(resolve => setTimeout(resolve, durationMs));
      } finally {
        await dispatchMouse("mouseReleased", {
          x: targetInfo.x,
          y: targetInfo.y,
          button: "left",
          buttons: 0,
          clickCount: 1,
          pointerType: "mouse",
        });
      }
      return targetInfo;
    };

    const holdElementKey = async (selectorOrLocatorExpr, key = "Enter", durationMs = 150) => {
      if (!Number.isFinite(durationMs) || durationMs < 0) {
        throw new RangeError(`holdElementKey durationMs must be finite >= 0, got ${durationMs}`);
      }
      const lookupJs = buildElementLookupJs(selectorOrLocatorExpr);
      const focused = await evaluate(`(() => {
        const el = ${lookupJs};
        if (!el || typeof el.focus !== "function") return false;
        el.scrollIntoView({block: "center", inline: "center", behavior: "instant"});
        el.focus();
        return document.activeElement === el;
      })()`);
      if (!focused) {
        throw new Error("holdElementKey failed: target element not found or could not receive focus");
      }
      const keyDescriptors = {
        Enter: {key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13},
        " ": {key: " ", code: "Space", windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32},
        Space: {key: " ", code: "Space", windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32},
      };
      const desc = keyDescriptors[key] ?? {key};
      await dispatchKey("rawKeyDown", desc);
      try {
        await new Promise(resolve => setTimeout(resolve, durationMs));
      } finally {
        await dispatchKey("keyUp", desc);
      }
      return true;
    };

    const setEmulatedMedia = async ({media = "", features = []} = {}) =>
      send("Emulation.setEmulatedMedia", {media, features});

    const captureScreenshot = async (outPath, {format = "png", fullPage = false} = {}) => {
      const res = await send("Page.captureScreenshot", {format, captureBeyondViewport: fullPage});
      const buf = Buffer.from(res.data, "base64");
      if (outPath) await writeFile(outPath, buf);
      return buf;
    };

    const inspectCanvas = async (
      selector = 'canvas[width="1280"][height="1024"], canvas',
      geom = null,
    ) => evaluate(`${CANVAS_PIXEL_ORACLE_EXPR}(${JSON.stringify(selector)}, ${JSON.stringify(geom)})`);

    const errors = () => ({
      pageErrors: [...pageErrors],
      consoleErrors: [...consoleErrors],
      httpErrors: [...httpErrors],
      networkErrors: [...networkErrors],
      externalNetworkRequests: [...externalNetworkRequests],
    });

    const clearErrors = () => {
      pageErrors.length = 0;
      consoleErrors.length = 0;
      httpErrors.length = 0;
      networkErrors.length = 0;
      externalNetworkRequests.length = 0;
    };

    const assertNoErrors = (contextLabel = "browser page") => {
      const snap = errors();
      assert.deepEqual(snap.pageErrors, [], `${contextLabel}: unexpected pageErrors`);
      assert.deepEqual(snap.consoleErrors, [], `${contextLabel}: unexpected consoleErrors`);
      assert.deepEqual(snap.httpErrors, [], `${contextLabel}: unexpected httpErrors`);
      assert.deepEqual(snap.networkErrors, [], `${contextLabel}: unexpected networkErrors`);
      assert.deepEqual(snap.externalNetworkRequests, [], `${contextLabel}: unexpected externalNetworkRequests`);
    };

    startedOk = true;
    return {
      userDataDir,
      send,
      navigate,
      evaluate,
      waitForCondition,
      waitForPaintSettle,
      clickSelector,
      clickAt,
      dispatchKey,
      dispatchMouse,
      dispatchWheel,
      holdElementMouse,
      holdElementKey,
      setEmulatedMedia,
      captureScreenshot,
      inspectCanvas,
      errors,
      clearErrors,
      assertNoErrors,
      delay,
      close: cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/**
 * Preflights HTTP 200 BEFORE spawning Chrome so missing routes fail fast with E2E_HTTP_STATUS.
 */
export async function withCdpHttpPage(url, fn, opts = {}) {
  const preflightRes = await fetch(url, {redirect: "manual"});
  const preflightText = await preflightRes.text();
  if (preflightRes.status !== 200) {
    throw new E2eTargetError(
      "E2E_HTTP_STATUS",
      `Preflight GET ${url} returned HTTP ${preflightRes.status} (expected 200)`,
      {url, status: preflightRes.status},
    );
  }
  const allowedOrigin = new URL(url).origin;
  const page = await launchCdpSession({...opts, allowedOrigin});
  try {
    await page.navigate(url);
    return await fn(page, {status: preflightRes.status, headers: preflightRes.headers, text: preflightText});
  } finally {
    await page.close();
  }
}

/**
 * Preflights file existence & non-empty BEFORE spawning Chrome so missing standalone HTML fails fast.
 */
export async function withCdpFilePage(relOrAbsPath, fn, opts = {}) {
  const fileInfo = path.isAbsolute(relOrAbsPath)
    ? (() => {
        if (!existsSync(relOrAbsPath)) {
          throw new E2eTargetError(
            "E2E_MISSING_FILE",
            `Required file for file:// Chrome test not found: ${relOrAbsPath}`,
            {absPath: relOrAbsPath},
          );
        }
        const info = statSync(relOrAbsPath);
        if (!info.isFile()) {
          throw new E2eTargetError(
            "E2E_MISSING_FILE",
            `Required path for file:// Chrome test is not a regular file: ${relOrAbsPath}`,
            {absPath: relOrAbsPath},
          );
        }
        if (info.size === 0) {
          throw new E2eTargetError(
            "E2E_MISSING_FILE",
            `Required file for file:// Chrome test is empty (0 bytes): ${relOrAbsPath}`,
            {absPath: relOrAbsPath, size: info.size},
          );
        }
        return {absPath: relOrAbsPath, size: info.size};
      })()
    : await requireWorkspaceFile(relOrAbsPath, {
        nonEmpty: true,
        hint: "Build via npm run build:standalone:far2127",
      });
  const fileUrl = pathToFileURL(fileInfo.absPath).href;
  const page = await launchCdpSession({...opts, allowedOrigin: null});
  try {
    await page.navigate(fileUrl);
    return await fn(page, fileInfo);
  } finally {
    await page.close();
  }
}
