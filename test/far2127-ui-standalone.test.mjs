import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {spawn, spawnSync} from "node:child_process";
import {once} from "node:events";
import {existsSync} from "node:fs";
import {mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile} from "node:fs/promises";
import http from "node:http";
import {createServer} from "node:net";
import os from "node:os";
import path from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";
import {
  buildStandaloneHtml,
  decodeHtmlEntities,
  findModuleSpecifiers,
  tokenizeHtml,
  tokenizeModule,
} from "../tools/build_far2127_standalone.mjs";
import {auditPublicRuntimeAssets} from "../tools/verify_public_runtime_assets.mjs";
import {FAR2127_SCREEN_BOXES} from "../src/devices/far2127/spec.mjs";
import {encodeFar2127Settings, FAR2127_SETTINGS_STORAGE_KEY} from "../src/devices/far2127/model.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAX_SAFE_TMPDIR_LEN = 60;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const BOX_BY_ID = Object.fromEntries(FAR2127_SCREEN_BOXES.map(b => [b.id, b]));

function freeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

/**
 * Clamps >60 UTF-8 byte TMPDIR/TMP/TEMP to "/tmp" on non-Windows platforms so
 * Chromium's AF_UNIX SingletonSocket path never exceeds Linux's 108-byte limit.
 */
function sanitizeChromeEnv(baseEnv = process.env, platform = process.platform) {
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

function resolveShortCdpTempRoot(platform = process.platform) {
  if (platform !== "win32") {
    return existsSync("/tmp") ? "/tmp" : os.tmpdir();
  }
  return os.tmpdir();
}

function findChromiumBinary() {
  const envBin = process.env.CHROME_BIN;
  if (envBin && existsSync(envBin)) return envBin;
  const candidates = process.platform === "win32"
    ? [
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      ]
    : [
        "/usr/bin/google-chrome",
        "/usr/bin/google-chrome-stable",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
      ];
  return candidates.find(bin => existsSync(bin)) ?? null;
}

function requireChromiumOrSkip(t, contextLabel) {
  const browserBin = findChromiumBinary();
  if (browserBin) return browserBin;
  if (process.env.CI === "true") {
    assert.fail(`No Chrome/Edge binary found in CI for ${contextLabel}`);
  }
  t.skip(`No local Chrome/Edge binary found for ${contextLabel}`);
  return null;
}

const delayUnref = ms => new Promise(resolve => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

async function waitForChildExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return true;
  return Promise.race([
    once(child, "exit").then(() => true).catch(() => true),
    delayUnref(timeoutMs).then(() => child.exitCode !== null || child.signalCode !== null),
  ]);
}

async function closeChromeAndCleanProfile(chrome, ws, userDataDir) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify({id: 999999, method: "Browser.close", params: {}}));
      await waitForChildExit(chrome, 1500);
    } catch {
      // fall through to signal shutdown
    }
  }
  try {
    ws?.close();
  } catch {
    // ignore close errors
  }
  if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
    try {
      chrome.kill("SIGTERM");
    } catch {
      // ignore signal errors
    }
    await waitForChildExit(chrome, 1500);
  }
  if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
    if (process.platform === "win32" && chrome.pid) {
      try {
        spawnSync("taskkill", ["/PID", String(chrome.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
      } catch {
        // ignore taskkill errors
      }
    }
    try {
      chrome.kill("SIGKILL");
    } catch {
      // ignore kill errors
    }
    await waitForChildExit(chrome, 1500);
  }
  await rm(userDataDir, {recursive: true, force: true, maxRetries: 10, retryDelay: 150});
}

async function startLocalServer() {
  const port = await freeLoopbackPort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["tools/server.mjs"], {
    cwd: ROOT,
    env: {...process.env, PORT: String(port)},
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let exited = false;
  let stderr = "";
  child.once("exit", () => {
    exited = true;
  });
  child.stderr.on("data", bytes => {
    stderr += String(bytes);
  });

  try {
    let ready = false;
    for (let i = 0; i < 40; i += 1) {
      if (exited) {
        throw new Error(`server exited before readiness: ${stderr}`);
      }
      try {
        const res = await fetch(`${origin}/far2127`);
        ready = res.status === 200;
        if (ready) break;
      } catch {
        // retry until listening
      }
      await sleep(50);
    }
    assert.ok(ready, `local server failed to become ready on ${origin}: ${stderr}`);
  } catch (err) {
    if (!exited) {
      child.kill();
      await once(child, "exit").catch(() => {});
    }
    throw err;
  }

  return {
    port,
    origin,
    async close() {
      if (!exited) {
        child.kill();
        await once(child, "exit").catch(() => {});
      }
    },
  };
}

async function createMinimalBundleFixture(rootDir, {
  appSource = "export const ok = true;\n",
  stylesCss = "body { background: #000; }\n",
  extraFiles = [],
  includeCharset = true,
  extraHeadLines = [],
  extraBodyLines = [],
  minModules = 1,
} = {}) {
  await mkdir(path.join(rootDir, "web", "far2127"), {recursive: true});
  await mkdir(path.join(rootDir, "src"), {recursive: true});
  await writeFile(
    path.join(rootDir, "web", "favicon.svg"),
    "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 16 16\"></svg>\n",
    "utf8",
  );
  await writeFile(
    path.join(rootDir, "web", "far2127", "styles.css"),
    stylesCss,
    "utf8",
  );
  await writeFile(
    path.join(rootDir, "web", "far2127", "index.html"),
    [
      "<!doctype html>",
      "<html lang=\"vi\">",
      "<head>",
      ...extraHeadLines,
      ...(includeCharset ? ["  <meta charset=\"utf-8\">"] : []),
      "  <link rel=\"icon\" type=\"image/svg+xml\" href=\"/web/favicon.svg\">",
      "  <link rel=\"stylesheet\" href=\"/web/far2127/styles.css\">",
      "  <script type=\"module\" src=\"/web/far2127/app.mjs\"></script>",
      "</head>",
      "<body>",
      ...extraBodyLines,
      "</body>",
      "</html>",
    ].join("\n"),
    "utf8",
  );

  let finalAppSource = appSource;
  if (minModules > 1) {
    const depImports = [];
    for (let idx = 1; idx < minModules; idx += 1) {
      const depName = `_dep_${idx}.mjs`;
      await writeFile(
        path.join(rootDir, "web", "far2127", depName),
        `export const depValue${idx} = ${idx};\n`,
        "utf8",
      );
      depImports.push(`import {depValue${idx}} from "./${depName}";`);
    }
    finalAppSource = `${depImports.join("\n")}\n${appSource}`;
  }

  await writeFile(path.join(rootDir, "web", "far2127", "app.mjs"), finalAppSource, "utf8");
  for (const file of extraFiles) {
    const abs = path.join(rootDir, file.rel);
    await mkdir(path.dirname(abs), {recursive: true});
    await writeFile(abs, file.content, "utf8");
  }
}

function parseBatchCompoundBlocks(batSource) {
  const rawLines = batSource.split(/\r?\n/);
  const stack = [];
  const allBlocks = [];
  const lineMeta = [];

  for (let i = 0; i < rawLines.length; i += 1) {
    const lineNo = i + 1;
    const text = rawLines[i];
    const trimmed = text.trim();
    const isComment = /^rem(?:\s|$)/i.test(trimmed) || trimmed.startsWith("::");
    const leadingClose = !isComment && trimmed.startsWith(")");
    const enclosingBefore = leadingClose ? stack.slice(0, -1) : stack.slice();

    lineMeta.push({
      lineNo,
      text,
      trimmed,
      depth: enclosingBefore.length,
      enclosingBlocks: enclosingBefore,
    });

    if (isComment) {
      for (const blk of stack) blk.lines.push({lineNo, text, trimmed});
      continue;
    }

    for (const blk of enclosingBefore) {
      blk.lines.push({lineNo, text, trimmed});
    }

    let inQuotes = false;
    for (let c = 0; c < text.length; c += 1) {
      const ch = text[c];
      if (ch === "^" && !inQuotes && c + 1 < text.length) {
        c += 1;
        continue;
      }
      if (ch === "\"") {
        inQuotes = !inQuotes;
        continue;
      }
      if (!inQuotes) {
        if (ch === "(") {
          const blk = {startLine: lineNo, endLine: null, header: trimmed, lines: [{lineNo, text, trimmed}]};
          stack.push(blk);
          allBlocks.push(blk);
        } else if (ch === ")") {
          const closed = stack.pop();
          if (!closed) {
            throw new Error(`Unbalanced ')' on line ${lineNo}: ${text}`);
          }
          closed.endLine = lineNo;
        }
      }
    }
  }

  return {finalDepth: stack.length, blocks: allBlocks, lines: lineMeta};
}

async function runHeadlessFar2127Scenario(targetUrl, browserBin, {checkNetwork = false, allowedOrigin = null} = {}) {
  const userDataDir = await mkdtemp(path.join(resolveShortCdpTempRoot(), "far2127-cdp-"));
  const chrome = spawn(
    browserBin,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-extensions",
      "--disable-background-networking",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    {
      env: sanitizeChromeEnv(process.env),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );

  let ws = null;
  let pageLoadedTimer = null;
  let onChromeExit = null;
  try {
    const wsBrowserUrl = await new Promise((resolve, reject) => {
      let stderr = "";
      const timer = setTimeout(() => {
        chrome.stderr.off("data", onData);
        chrome.off("exit", onEarlyExit);
        reject(new Error(`Timed out waiting for DevTools WebSocket:\n${stderr}`));
      }, 30000);
      const onData = chunk => {
        stderr += chunk.toString();
        const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match) {
          clearTimeout(timer);
          chrome.stderr.off("data", onData);
          chrome.off("exit", onEarlyExit);
          resolve(match[1]);
        }
      };
      const onEarlyExit = code => {
        clearTimeout(timer);
        chrome.stderr.off("data", onData);
        reject(new Error(`Browser exited early (${code}):\n${stderr}`));
      };
      chrome.stderr.on("data", onData);
      chrome.once("exit", onEarlyExit);
    });

    const debugPort = new URL(wsBrowserUrl).port;
    const targets = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then(r => r.json());
    const pageTarget = targets.find(t => t.type === "page");
    assert.ok(pageTarget?.webSocketDebuggerUrl, "Expected CDP page target");

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const onOpen = () => {
        ws.removeEventListener("error", onErr);
        resolve();
      };
      const onErr = err => {
        ws.removeEventListener("open", onOpen);
        reject(err instanceof Error ? err : new Error("CDP WebSocket failed to connect"));
      };
      ws.addEventListener("open", onOpen, {once: true});
      ws.addEventListener("error", onErr, {once: true});
    });

    let nextId = 1;
    const pending = new Map();
    const consoleErrors = [];
    const pageErrors = [];
    const logErrors = [];
    const networkErrors = [];
    const externalNetworkRequests = [];
    let markLoaded = null;
    let rejectPageLoaded = null;
    let pageLoadSettled = false;

    const clearPageLoadedTimer = () => {
      if (pageLoadedTimer !== null) {
        clearTimeout(pageLoadedTimer);
        pageLoadedTimer = null;
      }
    };

    const failInFlight = reason => {
      const err = reason instanceof Error ? reason : new Error(String(reason));
      if (!pageLoadSettled) {
        pageLoadSettled = true;
        clearPageLoadedTimer();
        rejectPageLoaded?.(err);
      }
      for (const [, entry] of pending) {
        entry.reject(err);
      }
      pending.clear();
    };

    const pageLoaded = new Promise((resolve, reject) => {
      rejectPageLoaded = reject;
      pageLoadedTimer = setTimeout(() => {
        if (pageLoadSettled) return;
        pageLoadSettled = true;
        pageLoadedTimer = null;
        reject(new Error(`Timed out waiting for loadEventFired on ${targetUrl}`));
      }, 15000);
      markLoaded = () => {
        if (pageLoadSettled) return;
        pageLoadSettled = true;
        clearPageLoadedTimer();
        resolve();
      };
    });
    pageLoaded.catch(() => {});

    onChromeExit = (code, signal) => {
      failInFlight(`Headless browser exited unexpectedly (code=${code}, signal=${signal})`);
    };
    chrome.once("exit", onChromeExit);
    ws.addEventListener("close", () => {
      failInFlight("CDP WebSocket closed while commands were in flight");
    });
    ws.addEventListener("error", () => {
      failInFlight("CDP WebSocket error while commands were in flight");
    });

    ws.onmessage = event => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(JSON.stringify(msg.error)));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params?.exceptionDetails;
        pageErrors.push(d?.exception?.description || d?.text || JSON.stringify(d));
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        consoleErrors.push(
          (msg.params.args ?? []).map(a => a.value ?? a.description ?? "").join(" "),
        );
      } else if (msg.method === "Log.entryAdded" && msg.params?.entry?.level === "error") {
        const entry = msg.params.entry;
        logErrors.push(`${entry.source}: ${entry.text}`);
      } else if (checkNetwork && msg.method === "Network.requestWillBeSent") {
        const reqUrl = String(msg.params?.request?.url ?? "");
        const allowed =
          reqUrl.startsWith("data:") ||
          reqUrl.startsWith("blob:") ||
          reqUrl.startsWith("about:") ||
          (allowedOrigin ? reqUrl.startsWith(allowedOrigin) : reqUrl.startsWith("file:"));
        if (!allowed) {
          externalNetworkRequests.push(reqUrl);
        }
      } else if (checkNetwork && msg.method === "Network.loadingFailed" && !msg.params?.canceled) {
        networkErrors.push(`loadingFailed: ${msg.params?.errorText ?? "unknown"} (${msg.params?.type ?? ""})`);
      } else if (checkNetwork && msg.method === "Network.responseReceived" && (msg.params?.response?.status ?? 0) >= 400) {
        networkErrors.push(`HTTP ${msg.params.response.status}: ${msg.params.response.url}`);
      } else if (msg.method === "Page.loadEventFired") {
        markLoaded?.();
      }
    };

    const send = (method, params = {}) => {
      if (ws.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error(`Cannot send CDP ${method}: WebSocket is not open`));
      }
      const id = nextId++;
      ws.send(JSON.stringify({id, method, params}));
      return new Promise((resolve, reject) => pending.set(id, {resolve, reject}));
    };

    const evalJs = async expression => {
      const res = await send("Runtime.evaluate", {
        returnByValue: true,
        awaitPromise: true,
        expression,
      });
      if (res.exceptionDetails) {
        throw new Error(`CDP evaluation threw: ${JSON.stringify(res.exceptionDetails)}`);
      }
      return res.result?.value;
    };

    const canvasPointForBox = async boxId => {
      const box = BOX_BY_ID[boxId];
      assert.ok(box, `Unknown SXGA box: ${boxId}`);
      const sx = box.x + box.w / 2;
      const sy = box.y + box.h / 2;
      return evalJs(`(() => {
        const rect = document.getElementById("ppi-canvas").getBoundingClientRect();
        return {
          x: rect.left + (${sx} / 1280) * rect.width,
          y: rect.top + (${sy} / 1024) * rect.height,
        };
      })()`);
    };

    const cdpClickAt = async (x, y, button = "left") => {
      const btnMask = button === "right" ? 2 : 1;
      await send("Input.dispatchMouseEvent", {type: "mouseMoved", x, y});
      await send("Input.dispatchMouseEvent", {
        type: "mousePressed", x, y, button, buttons: btnMask, clickCount: 1,
      });
      await send("Input.dispatchMouseEvent", {
        type: "mouseReleased", x, y, button, buttons: 0, clickCount: 1,
      });
    };

    const cdpWheelAt = async (x, y, deltaY) => {
      await send("Input.dispatchMouseEvent", {type: "mouseMoved", x, y});
      await send("Input.dispatchMouseEvent", {
        type: "mouseWheel", x, y, deltaX: 0, deltaY,
      });
    };

    await send("Page.enable");
    await send("Runtime.enable");
    await send("Log.enable");
    if (checkNetwork) {
      await send("Network.enable");
    }
    await send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 960,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await send("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        window.__far2127CspViolations = [];
        window.addEventListener("securitypolicyviolation", (event) => {
          window.__far2127CspViolations.push(
            (event.violatedDirective || event.effectiveDirective || "csp") + ":" + (event.blockedURI || "")
          );
        });
      `,
    });

    await send("Page.navigate", {url: targetUrl});
    await pageLoaded;
    await send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 960,
      deviceScaleFactor: 1,
      mobile: false,
    });

    // Step 0 & Step 1: Boot OFF -> WARMUP -> Skip Warmup -> STBY -> TX + SXGA pixels & live sweep
    const bootSummary = await evalJs(`(async () => {
      const nextFrames = (n = 2) => new Promise(resolve => {
        const step = rem => (rem <= 0 ? resolve() : requestAnimationFrame(() => step(rem - 1)));
        step(n);
      });
      const byId = id => {
        const el = document.getElementById(id);
        if (!el) throw new Error("Missing element #" + id);
        return el;
      };
      const sampleCanvas = () => {
        const canvas = byId("ppi-canvas");
        const ctx = canvas.getContext("2d", {willReadFrequently: true});
        const img = ctx.getImageData(0, 0, 1280, 1024).data;
        const bgIdx = (4 * 1280 + 4) * 4;
        const bgR = img[bgIdx], bgG = img[bgIdx + 1], bgB = img[bgIdx + 2];
        let ppiNonBg = 0, sidebarNonBg = 0;
        let hash = 2166136261 >>> 0;
        for (let y = 0; y < 1024; y += 2) {
          for (let x = 0; x < 1280; x += 2) {
            const idx = (y * 1280 + x) * 4;
            const r = img[idx], g = img[idx + 1], b = img[idx + 2];
            const dist = Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB);
            if (dist > 45) {
              const dx = x - 500, dy = y - 512;
              if (dx * dx + dy * dy <= 430 * 430) ppiNonBg += 1;
              if (x >= 940) sidebarNonBg += 1;
            }
            if ((x & 15) === 0 && (y & 15) === 0) {
              hash ^= r; hash = Math.imul(hash, 16777619) >>> 0;
              hash ^= g; hash = Math.imul(hash, 16777619) >>> 0;
              hash ^= b; hash = Math.imul(hash, 16777619) >>> 0;
            }
          }
        }
        const rect = canvas.getBoundingClientRect();
        return {
          width: canvas.width,
          height: canvas.height,
          renderedWidth: Math.round(rect.width),
          renderedHeight: Math.round(rect.height),
          ppiNonBg,
          sidebarNonBg,
          frameHash: hash.toString(16).padStart(8, "0"),
        };
      };

      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (document.querySelector(".training-panel")?.dataset.d15TabsReady === "true") break;
        await new Promise(r => setTimeout(r, 25));
      }
      if (document.querySelector(".training-panel")?.dataset.d15TabsReady !== "true") {
        throw new Error("FAR-2127 app did not finish booting (data-d15-tabs-ready !== true)");
      }
      await nextFrames(2);

      const offBaseline = {
        protocol: location.protocol,
        bannerText: document.querySelector('.public-reference-banner[role="note"]')?.textContent?.trim() ?? "",
        offHidden: byId("off-screen").hidden,
        powerState: byId("lcd").dataset.powerState,
        viTabLabels: [...document.querySelectorAll('#training-panel [role="tab"]')].map(t => t.textContent?.trim() ?? ""),
        subtitleText: byId("app-subtitle").textContent?.trim() ?? "",
        footerText: byId("footer-disclaimer").textContent?.trim() ?? "",
      };

      // Boot: POWER ON -> WARMUP -> Skip Warm-Up -> STBY -> TX
      byId("btn-power").click();
      await nextFrames(1);
      const warmupState = {
        offHidden: byId("off-screen").hidden,
        powerState: byId("lcd").dataset.powerState,
      };
      byId("btn-skip-warmup").click();
      await nextFrames(1);
      const standbyState = {
        powerState: byId("lcd").dataset.powerState,
      };
      byId("btn-stby-tx").click();
      await nextFrames(2);
      const txSnap1 = sampleCanvas();
      const txRangeInitial = byId("stat-range").textContent?.trim() ?? "";
      await new Promise(r => setTimeout(r, 250));
      await nextFrames(3);
      const txSnap2 = sampleCanvas();

      // Pause sweep and verify frozen frameHash
      byId("btn-pause").click();
      await nextFrames(2);
      const frozenA = sampleCanvas();
      await new Promise(r => setTimeout(r, 180));
      await nextFrames(2);
      const frozenB = sampleCanvas();

      return {
        offBaseline,
        warmupState,
        standbyState,
        txRangeInitial,
        txSnap1,
        txSnap2,
        sweepMoved: txSnap1.frameHash !== txSnap2.frameHash,
        pauseFrozen: frozenA.frameHash === frozenB.frameHash,
      };
    })()`);

    // Step 1b: Regression (DEFECT-CHAL1-1) — Fresh-boot Menu 7 Item 6 (LANGUAGE) immediate Toggle 1 & Toggle 2 sync
    const menuLangFreshBoot = await evalJs(`(async () => {
      const byId = id => {
        const el = document.getElementById(id);
        if (!el) throw new Error("Missing element #" + id);
        return el;
      };
      const keypadBtn = digit => {
        const el = document.querySelector('button[data-control="keypad"][data-key="' + digit + '"]');
        if (!el) throw new Error("Missing keypad button " + digit);
        return el;
      };
      const nextFrames = (n = 2) => new Promise(resolve => {
        const step = rem => (rem <= 0 ? resolve() : requestAnimationFrame(() => step(rem - 1)));
        step(n);
      });
      const hashFullCanvas = () => {
        const canvas = byId("ppi-canvas");
        const ctx = canvas.getContext("2d", {willReadFrequently: true});
        const img = ctx.getImageData(0, 0, 1280, 1024).data;
        let h = 2166136261 >>> 0;
        for (let y = 0; y < 1024; y += 2) {
          for (let x = 0; x < 1280; x += 2) {
            const idx = (y * 1280 + x) * 4;
            h ^= img[idx]; h = Math.imul(h, 16777619) >>> 0;
            h ^= img[idx + 1]; h = Math.imul(h, 16777619) >>> 0;
            h ^= img[idx + 2]; h = Math.imul(h, 16777619) >>> 0;
          }
        }
        return h.toString(16).padStart(8, "0");
      };
      const readState = () => ({
        lang: document.documentElement.lang,
        sessionTab: byId("d15-tab-session").textContent?.trim() ?? "",
        langBtn: byId("btn-lang-toggle").textContent?.trim() ?? "",
        menuOpen: byId("lcd").dataset.menuOpen ?? "",
        canvasHash: hashFullCanvas(),
      });

      const beforeMenu = readState();
      byId("btn-menu").click();
      keypadBtn("7").click();
      await nextFrames(2);
      const menu7Initial = readState();

      // Toggle 1: Keypad 6 (LANGUAGE) -> #pad-down -> #btn-enter-mark (MUST immediately flip vi -> en)
      keypadBtn("6").click();
      byId("pad-down").click();
      byId("btn-enter-mark").click();
      await nextFrames(2);
      const afterToggle1 = readState();

      // Toggle 2: Keypad 6 (LANGUAGE) -> #pad-down -> #btn-enter-mark (MUST immediately flip en -> vi)
      keypadBtn("6").click();
      byId("pad-down").click();
      byId("btn-enter-mark").click();
      await nextFrames(2);
      const afterToggle2 = readState();

      // Back to root (keypad 0) & re-enter Menu 7 to verify initial Menu 7 Item 6 already rendered "vi" (exact pixel parity)
      keypadBtn("0").click();
      keypadBtn("7").click();
      await nextFrames(2);
      const menu7Reopened = readState();

      // Close Menu cleanly in 1 press (physical MENU toggle-close) before Step 2
      byId("btn-menu").click();
      await nextFrames(2);
      const afterClose = readState();

      return {beforeMenu, menu7Initial, afterToggle1, afterToggle2, menu7Reopened, afterClose};
    })()`);

    // Step 2: RCU-014 <-> RCU-015 switch (preserves radar range & hides RCU-014-only panel)
    const rcuSummary = await evalJs(`(async () => {
      const byId = id => document.getElementById(id);
      const rangeBefore = byId("stat-range").textContent?.trim();
      const deckBefore = byId("rcu-deck").dataset.rcu;
      const panelHiddenBefore = byId("rcu014-only-panel").hidden;

      byId("btn-rcu-switch").click();
      const deckMid = byId("rcu-deck").dataset.rcu;
      const panelHiddenMid = byId("rcu014-only-panel").hidden;
      const rangeMid = byId("stat-range").textContent?.trim();

      byId("btn-rcu-switch").click();
      const deckAfter = byId("rcu-deck").dataset.rcu;
      const panelHiddenAfter = byId("rcu014-only-panel").hidden;
      return {rangeBefore, deckBefore, panelHiddenBefore, deckMid, panelHiddenMid, rangeMid, deckAfter, panelHiddenAfter};
    })()`);

    // Step 2b: Regression — focused #btn-tb-wheel-push pressing ArrowRight once increments stat-events by strictly +1
    const tbWheelBefore = await evalJs(`(() => {
      const btn = document.getElementById("btn-tb-wheel-push");
      btn.focus();
      return Number(document.getElementById("stat-events").textContent.trim());
    })()`);
    await send("Input.dispatchKeyEvent", {type: "keyDown", key: "ArrowRight", code: "ArrowRight"});
    await send("Input.dispatchKeyEvent", {type: "keyUp", key: "ArrowRight", code: "ArrowRight"});
    await sleep(40);
    const tbWheelAfter = await evalJs(`Number(document.getElementById("stat-events").textContent.trim())`);
    const tbWheelArrowDelta = tbWheelAfter - tbWheelBefore;

    // Step 3: Real CDP mouse click & wheel on SXGA Range box, Trial Maneuver box, and Menu 1-9
    const rangePt = await canvasPointForBox("range");
    await cdpWheelAt(rangePt.x, rangePt.y, -120);
    await sleep(40);
    const rangeAfterWheel = await evalJs(`document.getElementById("stat-range").textContent.trim()`);
    await cdpClickAt(rangePt.x, rangePt.y, "left");
    await sleep(40);
    const rangeAfterLeftClick = await evalJs(`document.getElementById("stat-range").textContent.trim()`);

    const trialPt = await canvasPointForBox("trial");
    await cdpClickAt(trialPt.x, trialPt.y, "left");
    await sleep(40);
    const stripAfterTrialOn = await evalJs(`document.getElementById("strip-telemetry").textContent.trim()`);
    await cdpClickAt(trialPt.x, trialPt.y, "right");
    await sleep(40);
    const stripAfterTrialOff = await evalJs(`document.getElementById("strip-telemetry").textContent.trim()`);

    const menuPt = await canvasPointForBox("menu");
    await cdpClickAt(menuPt.x, menuPt.y, "left");
    await sleep(40);
    const menuOpenAfterClick = await evalJs(`document.getElementById("lcd").dataset.menuOpen`);
    await send("Input.dispatchKeyEvent", {type: "keyDown", key: "1", text: "1", code: "Digit1"});
    await send("Input.dispatchKeyEvent", {type: "keyUp", key: "1", code: "Digit1"});
    await sleep(40);
    await cdpClickAt(menuPt.x, menuPt.y, "right");
    await sleep(30);
    await cdpClickAt(menuPt.x, menuPt.y, "right");
    await sleep(40);
    const menuOpenAfterClose = await evalJs(`document.getElementById("lcd").dataset.menuOpen`);

    // Step 4: Focus Mode Zero-CLS & prefers-reduced-motion: reduce
    const focusSummary = await evalJs(`(async () => {
      const frame = document.querySelector(".device-frame");
      const aside = document.querySelector("aside");
      const beforeRect = frame.getBoundingClientRect();
      const overflowBefore = document.documentElement.scrollWidth - window.innerWidth;

      document.getElementById("device-focus-toggle").click();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const afterRect = frame.getBoundingClientRect();
      const asideOpacity = Number.parseFloat(getComputedStyle(aside).opacity);
      const overflowAfter = document.documentElement.scrollWidth - window.innerWidth;
      const focusAttr = document.getElementById("workbench").dataset.focusMode;

      document.getElementById("device-focus-toggle").click();
      return {
        dLeft: Math.abs(afterRect.left - beforeRect.left),
        dTop: Math.abs(afterRect.top - beforeRect.top),
        asideOpacity,
        focusAttr,
        overflowBefore,
        overflowAfter,
      };
    })()`);

    await send("Emulation.setEmulatedMedia", {
      features: [{name: "prefers-reduced-motion", value: "reduce"}],
    });
    const reducedMotionTransition = await evalJs(`(() => {
      const aside = document.querySelector("aside");
      return getComputedStyle(aside).transitionDuration;
    })()`);
    await send("Emulation.setEmulatedMedia", {features: []});

    // Step 5: Bilingual EN <-> VI toggle, D15 5 WAI-ARIA tabs (click + ArrowRight/End/Home), Replay Verify
    const langTabsReplay = await evalJs(`(async () => {
      const byId = id => document.getElementById(id);
      const tabs = [...document.querySelectorAll('#training-panel .d15-tablist [role="tab"]')];
      const panels = [...document.querySelectorAll('#training-panel .d15-panels > [role="tabpanel"]')];

      const viLabels = tabs.map(t => t.textContent?.trim() ?? "");
      byId("btn-lang-toggle").click();
      const enLabels = tabs.map(t => t.textContent?.trim() ?? "");
      const enLangAttr = document.documentElement.lang;
      const enBanner = document.querySelector('.public-reference-banner[role="note"]')?.textContent?.trim() ?? "";

      byId("btn-lang-toggle").click();
      const viLabelsRestored = tabs.map(t => t.textContent?.trim() ?? "");
      const viLangAttr = document.documentElement.lang;

      const tabClickResults = [];
      for (let i = 0; i < tabs.length; i += 1) {
        tabs[i].click();
        tabClickResults.push({
          index: i,
          allSelectedOk: tabs.every((t, j) => t.getAttribute("aria-selected") === String(j === i)),
          allTabIndexOk: tabs.every((t, j) => t.tabIndex === (j === i ? 0 : -1)),
          allPanelsOk: panels.every((p, j) => p.hidden === (j !== i)),
        });
      }

      tabs[0].click();
      tabs[0].focus();
      tabs[0].dispatchEvent(new KeyboardEvent("keydown", {key: "ArrowRight", bubbles: true, cancelable: true}));
      const keyArrowRightOk =
        tabs[1].getAttribute("aria-selected") === "true" &&
        panels[1].hidden === false &&
        document.activeElement === tabs[1];

      tabs[1].dispatchEvent(new KeyboardEvent("keydown", {key: "End", bubbles: true, cancelable: true}));
      const keyEndOk =
        tabs[4].getAttribute("aria-selected") === "true" &&
        panels[4].hidden === false &&
        document.activeElement === tabs[4];

      tabs[4].dispatchEvent(new KeyboardEvent("keydown", {key: "Home", bubbles: true, cancelable: true}));
      const keyHomeOk =
        tabs[0].getAttribute("aria-selected") === "true" &&
        panels[0].hidden === false &&
        document.activeElement === tabs[0];

      byId("btn-verify-replay").click();
      const replayState = {
        datasetState: byId("replay-status").dataset.state ?? "",
        text: byId("replay-status").textContent?.trim() ?? "",
        eventCount: Number(byId("stat-events").textContent?.trim() ?? "0"),
      };

      return {
        viLabels,
        enLabels,
        enLangAttr,
        enBanner,
        viLabelsRestored,
        viLangAttr,
        tabCount: tabs.length,
        panelCount: panels.length,
        tabClickResults,
        keyArrowRightOk,
        keyEndOk,
        keyHomeOk,
        replayState,
        cspViolations: window.__far2127CspViolations ?? [],
      };
    })()`);

    // Step 6: Regression — Mobile 390x844 touch targets (>= 44px height for all .key-group .hardware-key & visible buttons)
    await send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    const mobileTouchSummary = await evalJs(`(async () => {
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const isVisible = el => {
        if (el.closest("[hidden]")) return false;
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden") return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const keyGroupBtns = [...document.querySelectorAll(".key-group .hardware-key")].filter(isVisible);
      const smallKeyGroupBtns = keyGroupBtns
        .map(el => ({id: el.id || el.textContent.trim(), h: Math.round(el.getBoundingClientRect().height)}))
        .filter(item => item.h < 44);
      const allVisibleBtns = [...document.querySelectorAll("button")].filter(isVisible);
      const smallVisibleBtns = allVisibleBtns
        .map(el => ({
          id: el.id || el.textContent.trim(),
          w: Math.round(el.getBoundingClientRect().width),
          h: Math.round(el.getBoundingClientRect().height),
        }))
        .filter(item => item.h < 44);
      return {
        keyGroupCount: keyGroupBtns.length,
        smallKeyGroupBtns,
        visibleBtnCount: allVisibleBtns.length,
        smallVisibleBtns,
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
      };
    })()`);
    await send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 960,
      deviceScaleFactor: 1,
      mobile: false,
    });

    // Step 7: Regression — 3-Device Bridge Sync live readout (MDC-2060 powerMode + finite depthM) & clean ON <-> OFF toggle
    const bridgeSyncSummary = await evalJs(`(async () => {
      const byId = id => document.getElementById(id);
      const nextFrames = (n = 2) => new Promise(resolve => {
        const step = rem => (rem <= 0 ? resolve() : requestAnimationFrame(() => step(rem - 1)));
        step(n);
      });
      byId("d15-tab-session").click();
      byId("chk-bridge-sync").click();
      await nextFrames(2);
      const readoutInit = byId("bridge-sync-readout").textContent?.trim() ?? "";

      byId("btn-fcv-power").click();
      byId("btn-mdc-power").click();
      byId("btn-step").click();
      await nextFrames(2);
      const readoutOn = byId("bridge-sync-readout").textContent?.trim() ?? "";

      byId("btn-fcv-power").click();
      byId("btn-mdc-power").click();
      await nextFrames(2);
      const readoutOff = byId("bridge-sync-readout").textContent?.trim() ?? "";

      byId("btn-verify-replay").click();
      const bridgeReplayState = {
        datasetState: byId("replay-status").dataset.state ?? "",
        text: byId("replay-status").textContent?.trim() ?? "",
      };

      return {readoutInit, readoutOn, readoutOff, bridgeReplayState};
    })()`);

    // Step 8: Regression (DEFECT-CHAL1-1) — After #btn-reset, fresh session STILL aligns state.language to uiLang
    const menuLangAfterReset = await evalJs(`(async () => {
      const byId = id => {
        const el = document.getElementById(id);
        if (!el) throw new Error("Missing element #" + id);
        return el;
      };
      const keypadBtn = digit => {
        const el = document.querySelector('button[data-control="keypad"][data-key="' + digit + '"]');
        if (!el) throw new Error("Missing keypad button " + digit);
        return el;
      };
      const nextFrames = (n = 2) => new Promise(resolve => {
        const step = rem => (rem <= 0 ? resolve() : requestAnimationFrame(() => step(rem - 1)));
        step(n);
      });
      const hashFullCanvas = () => {
        const canvas = byId("ppi-canvas");
        const ctx = canvas.getContext("2d", {willReadFrequently: true});
        const img = ctx.getImageData(0, 0, 1280, 1024).data;
        let h = 2166136261 >>> 0;
        for (let y = 0; y < 1024; y += 2) {
          for (let x = 0; x < 1280; x += 2) {
            const idx = (y * 1280 + x) * 4;
            h ^= img[idx]; h = Math.imul(h, 16777619) >>> 0;
            h ^= img[idx + 1]; h = Math.imul(h, 16777619) >>> 0;
            h ^= img[idx + 2]; h = Math.imul(h, 16777619) >>> 0;
          }
        }
        return h.toString(16).padStart(8, "0");
      };
      const readState = () => ({
        lang: document.documentElement.lang,
        sessionTab: byId("d15-tab-session").textContent?.trim() ?? "",
        langBtn: byId("btn-lang-toggle").textContent?.trim() ?? "",
        powerState: byId("lcd").dataset.powerState ?? "",
        menuOpen: byId("lcd").dataset.menuOpen ?? "",
        canvasHash: hashFullCanvas(),
      });

      // Return to single-device mode & reset session while uiLang === "vi"
      if (byId("chk-bridge-sync").checked) {
        byId("chk-bridge-sync").click();
      }
      byId("btn-reset").click();
      await nextFrames(2);
      const postResetOff = readState();

      // Power ON -> Skip Warm-Up -> STBY TX (session remains paused for deterministic pixel hashes)
      byId("btn-power").click();
      await nextFrames(1);
      byId("btn-skip-warmup").click();
      await nextFrames(1);
      byId("btn-stby-tx").click();
      await nextFrames(2);

      // Open Menu 7 -> Item 6 (LANGUAGE) -> Toggle 1 MUST immediately switch to English
      byId("btn-menu").click();
      keypadBtn("7").click();
      await nextFrames(2);
      const menu7Initial = readState();

      keypadBtn("6").click();
      byId("pad-down").click();
      byId("btn-enter-mark").click();
      await nextFrames(2);
      const afterToggle1 = readState();

      keypadBtn("6").click();
      byId("pad-down").click();
      byId("btn-enter-mark").click();
      await nextFrames(2);
      const afterToggle2 = readState();

      keypadBtn("0").click();
      keypadBtn("7").click();
      await nextFrames(2);
      const menu7Reopened = readState();

      byId("btn-menu").click();
      await nextFrames(1);

      byId("btn-verify-replay").click();
      const replayState = {
        datasetState: byId("replay-status").dataset.state ?? "",
        text: byId("replay-status").textContent?.trim() ?? "",
      };

      return {postResetOff, menu7Initial, afterToggle1, afterToggle2, menu7Reopened, replayState};
    })()`);

    return {
      bootSummary,
      menuLangFreshBoot,
      rcuSummary,
      tbWheelArrowDelta,
      sxgaBoxes: {
        rangeAfterWheel,
        rangeAfterLeftClick,
        stripAfterTrialOn,
        stripAfterTrialOff,
        menuOpenAfterClick,
        menuOpenAfterClose,
      },
      focusSummary,
      reducedMotionTransition,
      langTabsReplay,
      mobileTouchSummary,
      bridgeSyncSummary,
      menuLangAfterReset,
      consoleErrors,
      pageErrors,
      logErrors,
      networkErrors,
      externalNetworkRequests,
    };
  } finally {
    if (pageLoadedTimer !== null) {
      clearTimeout(pageLoadedTimer);
      pageLoadedTimer = null;
    }
    if (onChromeExit) {
      chrome.off("exit", onChromeExit);
      onChromeExit = null;
    }
    await closeChromeAndCleanProfile(chrome, ws, userDataDir);
  }
}

function assertChromeFar2127Run(run, expectedProtocol, label) {
  assert.deepEqual(run.pageErrors, [], `${label}: unexpected page errors: ${run.pageErrors.join("; ")}`);
  assert.deepEqual(run.consoleErrors, [], `${label}: unexpected console errors: ${run.consoleErrors.join("; ")}`);
  assert.deepEqual(run.logErrors, [], `${label}: unexpected log/CSP errors: ${run.logErrors.join("; ")}`);
  assert.deepEqual(
    run.langTabsReplay.cspViolations,
    [],
    `${label}: unexpected CSP violations: ${run.langTabsReplay.cspViolations.join("; ")}`,
  );
  assert.deepEqual(run.networkErrors, [], `${label}: unexpected network errors: ${run.networkErrors.join("; ")}`);
  assert.deepEqual(
    run.externalNetworkRequests,
    [],
    `${label}: unexpected external requests: ${run.externalNetworkRequests.join("; ")}`,
  );

  // Step 0 & 1: OFF -> WARMUP -> STBY -> TX, SXGA pixels & UTF-8 Vietnamese integrity
  const {offBaseline, warmupState, standbyState, txRangeInitial, txSnap1, sweepMoved, pauseFrozen} = run.bootSummary;
  assert.equal(offBaseline.protocol, expectedProtocol);
  assert.equal(offBaseline.bannerText, "PUBLIC REFERENCE / NOT HARDWARE VALIDATED / TRAINING ONLY");
  assert.equal(offBaseline.offHidden, false);
  assert.equal(offBaseline.powerState, "off");

  // UTF-8 Vietnamese diacritics cleanly decoded (zero UTF-8/Latin-1 mojibake under data:text/javascript;base64,)
  assert.deepEqual(offBaseline.viTabLabels, ["Phiên", "Trợ giúp", "Tình huống", "Bài học", "Nguồn & QA"]);
  for (const text of [offBaseline.viTabLabels.join(" "), offBaseline.footerText]) {
    assert.doesNotMatch(text, /Ã|á»|Ä‘/, `${label}: detected UTF-8 mojibake in "${text}"`);
  }

  assert.equal(warmupState.offHidden, true);
  assert.equal(warmupState.powerState, "warmup");
  assert.equal(standbyState.powerState, "standby");
  assert.equal(txSnap1.width, 1280);
  assert.equal(txSnap1.height, 1024);
  assert.ok(txSnap1.renderedWidth >= 480 && txSnap1.renderedHeight >= 360);
  assert.ok(txSnap1.ppiNonBg >= 400, `${label}: expected >= 400 PPI non-bg pixels, got ${txSnap1.ppiNonBg}`);
  assert.ok(txSnap1.sidebarNonBg >= 200, `${label}: expected >= 200 sidebar non-bg pixels, got ${txSnap1.sidebarNonBg}`);
  assert.equal(sweepMoved, true, `${label}: expected live sweep animation while unpaused`);
  assert.equal(pauseFrozen, true, `${label}: expected frozen frameHash while paused`);

  // Step 1b: Regression (DEFECT-CHAL1-1) — Fresh-boot Menu 7 Item 6 (LANGUAGE) Toggle 1 & Toggle 2
  const freshLang = run.menuLangFreshBoot;
  assert.equal(freshLang.beforeMenu.lang, "vi", `${label}: fresh boot must start in Vietnamese`);
  assert.equal(freshLang.beforeMenu.sessionTab, "Phiên");
  assert.equal(freshLang.menu7Initial.menuOpen, "true", `${label}: Menu Group 7 must open`);
  assert.equal(freshLang.menu7Initial.lang, "vi");
  assert.equal(
    freshLang.afterToggle1.lang,
    "en",
    `${label}: fresh-boot Menu 7 Item 6 Toggle 1 must immediately switch html[lang] to "en"`,
  );
  assert.equal(
    freshLang.afterToggle1.sessionTab,
    "Session",
    `${label}: fresh-boot Menu 7 Item 6 Toggle 1 must immediately switch #d15-tab-session to "Session"`,
  );
  assert.match(
    freshLang.afterToggle1.langBtn,
    /^EN\b/,
    `${label}: fresh-boot Menu 7 Item 6 Toggle 1 must immediately switch #btn-lang-toggle to EN (${freshLang.afterToggle1.langBtn})`,
  );
  assert.notEqual(
    freshLang.afterToggle1.canvasHash,
    freshLang.menu7Initial.canvasHash,
    `${label}: fresh-boot Menu 7 Item 6 Toggle 1 must immediately re-render MU-201CR canvas in English`,
  );
  assert.equal(
    freshLang.afterToggle2.lang,
    "vi",
    `${label}: fresh-boot Menu 7 Item 6 Toggle 2 must immediately switch html[lang] back to "vi"`,
  );
  assert.equal(freshLang.afterToggle2.sessionTab, "Phiên");
  assert.match(freshLang.afterToggle2.langBtn, /^VI\b/);
  assert.notEqual(
    freshLang.afterToggle2.canvasHash,
    freshLang.afterToggle1.canvasHash,
    `${label}: fresh-boot Menu 7 Item 6 Toggle 2 must re-render MU-201CR canvas back to Vietnamese`,
  );
  assert.equal(
    freshLang.menu7Reopened.canvasHash,
    freshLang.menu7Initial.canvasHash,
    `${label}: reopening Menu 7 after Toggle 1+2 must restore pixel-identical Vietnamese Menu 7 frame (proving initial item 6 displayed "vi")`,
  );
  assert.equal(freshLang.afterClose.menuOpen, "false", `${label}: Menu 7 must close cleanly before Step 2`);

  // Step 2: RCU-014 <-> RCU-015 switch
  assert.equal(run.rcuSummary.deckBefore, "RCU-014");
  assert.equal(run.rcuSummary.panelHiddenBefore, false);
  assert.equal(run.rcuSummary.deckMid, "RCU-015");
  assert.equal(run.rcuSummary.panelHiddenMid, true);
  assert.equal(run.rcuSummary.rangeMid, run.rcuSummary.rangeBefore);
  assert.equal(run.rcuSummary.deckAfter, "RCU-014");
  assert.equal(run.rcuSummary.panelHiddenAfter, false);

  // Step 3: SXGA boxes (Range wheel+click, Trial on/off, Menu 1-9 open/close)
  assert.notEqual(run.sxgaBoxes.rangeAfterWheel, txRangeInitial, `${label}: wheel on Range box must step range`);
  assert.notEqual(
    run.sxgaBoxes.rangeAfterLeftClick,
    run.sxgaBoxes.rangeAfterWheel,
    `${label}: left-click on Range box must step range further`,
  );
  assert.match(run.sxgaBoxes.stripAfterTrialOn, /TRIAL/i);
  assert.doesNotMatch(run.sxgaBoxes.stripAfterTrialOff, /TRIAL/i);
  assert.equal(run.sxgaBoxes.menuOpenAfterClick, "true");
  assert.equal(run.sxgaBoxes.menuOpenAfterClose, "false");

  // Step 4: Focus Mode Zero-CLS & Reduced Motion
  assert.equal(run.focusSummary.focusAttr, "true");
  assert.ok(run.focusSummary.dLeft <= 0.5 && run.focusSummary.dTop <= 0.5, `${label}: Focus Mode shifted .device-frame`);
  assert.ok(run.focusSummary.asideOpacity < 1, `${label}: Focus Mode must dim <aside>`);
  assert.ok(run.focusSummary.overflowBefore <= 1 && run.focusSummary.overflowAfter <= 1, `${label}: horizontal overflow detected`);
  assert.equal(run.reducedMotionTransition, "0s", `${label}: prefers-reduced-motion: reduce must zero transitions`);

  // Step 5: EN <-> VI, 5 D15 ARIA tabs & Replay PASS
  const {viLabels, enLabels, enLangAttr, enBanner, viLabelsRestored, viLangAttr, tabCount, panelCount, tabClickResults, keyArrowRightOk, keyEndOk, keyHomeOk, replayState} = run.langTabsReplay;
  assert.deepEqual(viLabels, ["Phiên", "Trợ giúp", "Tình huống", "Bài học", "Nguồn & QA"]);
  assert.deepEqual(enLabels, ["Session", "Help", "Scenarios", "Lessons", "Sources & QA"]);
  assert.equal(enLangAttr, "en");
  assert.equal(enBanner, "PUBLIC REFERENCE / NOT HARDWARE VALIDATED / TRAINING ONLY");
  assert.deepEqual(viLabelsRestored, viLabels);
  assert.equal(viLangAttr, "vi");
  assert.equal(tabCount, 5);
  assert.equal(panelCount, 5);
  for (const row of tabClickResults) {
    assert.equal(row.allSelectedOk, true);
    assert.equal(row.allTabIndexOk, true);
    assert.equal(row.allPanelsOk, true);
  }
  assert.equal(keyArrowRightOk, true);
  assert.equal(keyEndOk, true);
  assert.equal(keyHomeOk, true);

  assert.equal(replayState.datasetState, "ok");
  assert.match(replayState.text, /REPLAY PASS/i);
  assert.doesNotMatch(replayState.text, /\b(?:fail|failed|error|invalid|mismatch|rejected)\b|lỗi|không khớp|từ chối/i);
  assert.ok(replayState.eventCount >= 8);

  // Step 2b: Regression — #btn-tb-wheel-push ArrowRight single-event dispatch (no double cursor_pad)
  assert.equal(
    run.tbWheelArrowDelta,
    1,
    `${label}: focused #btn-tb-wheel-push ArrowRight must increment stat-events by strictly +1, got +${run.tbWheelArrowDelta}`,
  );

  // Step 6: Regression — Mobile 390x844 touch targets >= 44px height (including all 19 .key-group .hardware-key)
  assert.equal(run.mobileTouchSummary.keyGroupCount, 19, `${label}: expected 19 visible .key-group .hardware-key buttons on mobile`);
  assert.deepEqual(
    run.mobileTouchSummary.smallKeyGroupBtns,
    [],
    `${label}: .key-group .hardware-key buttons below 44px on 390x844: ${JSON.stringify(run.mobileTouchSummary.smallKeyGroupBtns)}`,
  );
  assert.deepEqual(
    run.mobileTouchSummary.smallVisibleBtns,
    [],
    `${label}: visible buttons below 44px on 390x844: ${JSON.stringify(run.mobileTouchSummary.smallVisibleBtns)}`,
  );
  assert.ok(
    run.mobileTouchSummary.overflowX <= 1,
    `${label}: horizontal overflow on 390x844 mobile viewport: ${run.mobileTouchSummary.overflowX}px`,
  );

  // Step 7: Regression — 3-Device Bridge Sync live readout & ON <-> OFF power toggle
  assert.match(run.bridgeSyncSummary.readoutInit, /FCV-588:\s*off/i);
  assert.match(run.bridgeSyncSummary.readoutInit, /MDC-2060:\s*off/i);
  assert.match(run.bridgeSyncSummary.readoutInit, /\d+\.\d\s*m/);
  assert.match(
    run.bridgeSyncSummary.readoutOn,
    /FCV-588:\s*(?:booting|on)/i,
    `${label}: 1st click must power FCV-588 ON (${run.bridgeSyncSummary.readoutOn})`,
  );
  assert.match(
    run.bridgeSyncSummary.readoutOn,
    /MDC-2060:\s*(?:preheat|standby|transmit)/i,
    `${label}: 1st click must power MDC-2060 ON and readout must use powerMode (${run.bridgeSyncSummary.readoutOn})`,
  );
  assert.match(
    run.bridgeSyncSummary.readoutOn,
    /\d+\.\d\s*m/,
    `${label}: Bridge Sync readout must display live finite depth (${run.bridgeSyncSummary.readoutOn})`,
  );
  assert.match(
    run.bridgeSyncSummary.readoutOff,
    /FCV-588:\s*off/i,
    `${label}: 2nd click must toggle FCV-588 cleanly OFF (${run.bridgeSyncSummary.readoutOff})`,
  );
  assert.match(
    run.bridgeSyncSummary.readoutOff,
    /MDC-2060:\s*off/i,
    `${label}: 2nd click must toggle MDC-2060 cleanly OFF (${run.bridgeSyncSummary.readoutOff})`,
  );
  assert.equal(run.bridgeSyncSummary.bridgeReplayState.datasetState, "ok");
  assert.match(run.bridgeSyncSummary.bridgeReplayState.text, /REPLAY PASS/i);

  // Step 8: Regression (DEFECT-CHAL1-1) — Post-#btn-reset Menu 7 Item 6 (LANGUAGE) Toggle 1 & Replay PASS
  const resetLang = run.menuLangAfterReset;
  assert.equal(resetLang.postResetOff.powerState, "off", `${label}: #btn-reset must power radar OFF`);
  assert.equal(resetLang.postResetOff.lang, "vi", `${label}: #btn-reset must preserve uiLang="vi"`);
  assert.equal(resetLang.postResetOff.sessionTab, "Phiên");
  assert.equal(resetLang.menu7Initial.menuOpen, "true");
  assert.equal(
    resetLang.afterToggle1.lang,
    "en",
    `${label}: post-#btn-reset Menu 7 Item 6 Toggle 1 must immediately switch html[lang] to "en"`,
  );
  assert.equal(resetLang.afterToggle1.sessionTab, "Session");
  assert.match(resetLang.afterToggle1.langBtn, /^EN\b/);
  assert.notEqual(
    resetLang.afterToggle1.canvasHash,
    resetLang.menu7Initial.canvasHash,
    `${label}: post-#btn-reset Menu 7 Item 6 Toggle 1 must immediately update MU-201CR canvas to English`,
  );
  assert.equal(resetLang.afterToggle2.lang, "vi");
  assert.equal(resetLang.afterToggle2.sessionTab, "Phiên");
  assert.notEqual(
    resetLang.afterToggle2.canvasHash,
    resetLang.afterToggle1.canvasHash,
    `${label}: post-#btn-reset Menu 7 Item 6 Toggle 2 must re-render MU-201CR canvas back to Vietnamese`,
  );
  assert.equal(
    resetLang.menu7Reopened.canvasHash,
    resetLang.menu7Initial.canvasHash,
    `${label}: post-#btn-reset reopening Menu 7 after Toggle 1+2 must restore pixel-identical Vietnamese Menu 7 frame`,
  );
  assert.equal(resetLang.replayState.datasetState, "ok");
  assert.match(resetLang.replayState.text, /REPLAY PASS/i);
}

test("web/far2127 DOM, ARIA, SXGA 1280x1024, RCU-014/015, CSS guards, shared-utility reuse, security & cross-device isolation hold", async () => {
  const html = await readFile(path.join(ROOT, "web/far2127/index.html"), "utf8");
  const css = await readFile(path.join(ROOT, "web/far2127/styles.css"), "utf8");
  const inputJs = await readFile(path.join(ROOT, "web/far2127/input-controls.mjs"), "utf8");
  const appJs = await readFile(path.join(ROOT, "web/far2127/app.mjs"), "utf8");

  assert.match(html, /^<!doctype html>/i);
  assert.match(html, /<html\s+lang="vi">/i);
  assert.match(html, /<meta\s+charset="utf-8">/i);
  assert.doesNotMatch(html, /http-equiv=["']Content-Security-Policy["']/i);
  assert.match(html, /<link\s+rel="icon"\s+type="image\/svg\+xml"\s+href="\/web\/favicon\.svg">/);
  assert.match(html, /<link\s+rel="stylesheet"\s+href="\/web\/far2127\/styles\.css">/);
  assert.match(html, /<script\s+type="module"\s+src="\/web\/far2127\/app\.mjs"><\/script>/);
  assert.match(
    html,
    /<div\s+class="public-reference-banner"\s+role="note"\s+lang="en">PUBLIC REFERENCE \/ NOT HARDWARE VALIDATED \/ TRAINING ONLY<\/div>/,
  );

  // SXGA 1280x1024 canvas (NO aria-live) & off-screen veil
  const canvasTag = html.match(/<canvas\b[^>]*id="ppi-canvas"[^>]*>/);
  assert.ok(canvasTag, "Missing #ppi-canvas tag");
  assert.match(canvasTag[0], /\bwidth="1280"/);
  assert.match(canvasTag[0], /\bheight="1024"/);
  assert.match(canvasTag[0], /\brole="img"/);
  assert.doesNotMatch(canvasTag[0], /\baria-live=/i);
  assert.match(html, /id="off-screen"/);

  // Top toolbar controls & dual RCU-014/015 markers
  for (const marker of [
    'id="device-focus-toggle"',
    'id="btn-rcu-switch"',
    'data-control="rcu_switch"',
    'id="btn-audio-toggle"',
    'id="btn-fullscreen"',
    'id="btn-lang-toggle"',
    'data-rcu="RCU-014"',
    'data-rcu-only="RCU-014"',
    'data-control="power"',
    'data-control="stby_tx"',
    'data-control="alarm_ack"',
    'data-control="range_minus"',
    'data-control="range_plus"',
    'data-control="menu"',
    'data-control="gain"',
    'data-control="ac_sea"',
    'data-control="ac_rain"',
    'data-control="ebl"',
    'data-control="vrm"',
    'data-control="brill"',
    'data-control="target_list"',
    'data-control="brill_cycle"',
  ]) {
    assert.ok(html.includes(marker), `Missing FAR-2127 DOM marker: ${marker}`);
  }

  // Exact 5 D15 ARIA tabs strictly inside <aside>
  const asideIdx = html.indexOf("<aside");
  assert.ok(asideIdx > 0, "Missing <aside> D15 instructor platform");
  assert.doesNotMatch(html.slice(0, asideIdx), /role="(?:tablist|tab|tabpanel)"/);
  const tabPairs = [
    ["d15-tab-session", "d15-panel-session"],
    ["d15-tab-help", "d15-panel-help"],
    ["d15-tab-scenarios", "d15-panel-scenarios"],
    ["d15-tab-lessons", "d15-panel-lessons"],
    ["d15-tab-sources", "d15-panel-sources"],
  ];
  for (const [tabId, panelId] of tabPairs) {
    assert.match(html, new RegExp(`id="${tabId}"[^>]*role="tab"[^>]*aria-controls="${panelId}"`));
    assert.match(html, new RegExp(`id="${panelId}"[^>]*role="tabpanel"[^>]*aria-labelledby="${tabId}"`));
  }

  // CSS accessibility & layout invariants
  assert.match(css, /:focus-visible/);
  assert.match(css, /\[hidden\]\s*\{[^}]*display\s*:\s*none\s*!important/i);
  assert.match(css, /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/i);
  assert.match(css, /transition\s*:\s*none\s*!important/i);
  assert.match(css, /animation\s*:\s*none\s*!important/i);
  assert.match(css, /@media\s*\(\s*forced-colors\s*:\s*active\s*\)/i);
  assert.match(css, /min-height\s*:\s*44px/i);
  assert.match(css, /focus-mode/i);

  // Direct reuse of unmodified shared utilities
  const combinedJs = `${inputJs}\n${appJs}`;
  assert.match(combinedJs, /from\s+["']\.\.\/hold-input\.mjs["']/);
  assert.match(combinedJs, /from\s+["']\.\.\/key-feedback\.mjs["']/);
  assert.match(combinedJs, /from\s+["']\.\.\/instructor-tabs\.mjs["']/);

  // Regression guards for web/far2127/app.mjs runtime UI-sync correctness
  assert.match(appJs, /\bt\.referenceTarget\b/, "app.mjs ARPA list must read t.referenceTarget (not t.isRef)");
  assert.doesNotMatch(appJs, /\bt\.isRef\b/, "app.mjs must not reference nonexistent t.isRef field");
  assert.match(appJs, /Number\.isFinite\(t\.rangeNm\)/, "app.mjs ARPA list must guard non-finite t.rangeNm");
  assert.match(
    appJs,
    /prevState\.language\s*!==\s*nextState\.language[\s\S]*?uiLang\s*=\s*nextState\.language;\s*applyLocalization\(\);/,
    "app.mjs dispatchFar() must sync Menu 7 Item 6 (LANGUAGE) state.language transitions into uiLang and applyLocalization()",
  );
  assert.match(
    appJs,
    /sxgaBinding\.resetCursorCache\(\)/,
    "app.mjs dispatchFar() must reset SXGA cursor cache on pointer/pad inputs",
  );
  assert.match(
    appJs,
    /requireMultiDevice\s*:\s*lessonId\s*===\s*["']FAR2127-LEARN-08["']\s*(?:,|\r?\n|\})/,
    "app.mjs B4: FAR2127-LEARN-08 must enforce requireMultiDevice without gating on bridgeSyncEnabled",
  );
  assert.doesNotMatch(
    appJs,
    /requireMultiDevice\s*:[^\n]*&&\s*bridgeSyncEnabled/,
    "app.mjs B4: requireMultiDevice must not be bypassed by && bridgeSyncEnabled",
  );
  assert.match(
    appJs,
    /\bconst\s+REPLAY_IMPORT_MAX_HISTORY_EVENTS\s*=/,
    "app.mjs must declare REPLAY_IMPORT_MAX_HISTORY_EVENTS DoS bound",
  );
  assert.match(
    appJs,
    /REPLAY_IMPORT_MAX_HISTORY_EVENTS[\s\S]*REPLAY_IMPORT_MAX_HISTORY_EVENTS/,
    "app.mjs must enforce REPLAY_IMPORT_MAX_HISTORY_EVENTS during replay import",
  );

  // Zero banned browser/runtime/network/hardware APIs across all 5 web/far2127/* files
  const forbiddenPatterns = [
    [/\binnerHTML\s*=/, "innerHTML assignment"],
    [/\bouterHTML\s*=/, "outerHTML assignment"],
    [/\binsertAdjacentHTML\b/, "insertAdjacentHTML"],
    [/\bdocument\.write\b/, "document.write"],
    [/\beval\s*\(/, "eval()"],
    [/\bnew\s+Function\b/, "new Function"],
    [/\bimport\.meta\b/, "import.meta"],
    [/\bfetch\s*\(/, "fetch()"],
    [/\bWebSocket\b/, "WebSocket"],
    [/\bXMLHttpRequest\b/, "XMLHttpRequest"],
    [/\bEventSource\b/, "EventSource"],
    [/\bnavigator\.serial\b/, "navigator.serial"],
    [/\bnavigator\.usb\b/, "navigator.usb"],
    [/\bnavigator\.bluetooth\b/, "navigator.bluetooth"],
    [/https?:\/\//i, "external http(s) URL"],
  ];
  for (const rel of [
    "web/far2127/index.html",
    "web/far2127/styles.css",
    "web/far2127/ppi-renderer.mjs",
    "web/far2127/input-controls.mjs",
    "web/far2127/app.mjs",
  ]) {
    const src = await readFile(path.join(ROOT, rel), "utf8");
    for (const [rx, desc] of forbiddenPatterns) {
      assert.doesNotMatch(src, rx, `${rel} must not contain ${desc}`);
    }
  }

  // Cross-device non-regression isolation
  const [fcvHtml, mdcHtml] = await Promise.all([
    readFile(path.join(ROOT, "web/index.html"), "utf8"),
    readFile(path.join(ROOT, "web/mdc2060/index.html"), "utf8"),
  ]);
  assert.doesNotMatch(fcvHtml, /FAR-2127|RCU-014|RCU-015|MU-201CR/i);
  assert.doesNotMatch(mdcHtml, /FAR-2127|RCU-014|RCU-015|MU-201CR/i);
});

test("Chay-FAR2127.bat enforces CWD hijack hardening, space/%/#-safe DelayedExpansion URI encoding, flat cmd.exe safety, and /far2127 fallback", async () => {
  const batPath = path.join(ROOT, "Chay-FAR2127.bat");
  const st = await stat(batPath);
  assert.ok(st.isFile() && st.size > 100, "Chay-FAR2127.bat must exist and be non-empty");
  const bat = await readFile(batPath, "utf8");

  assert.match(bat, /^@echo off\r?\n/);
  assert.match(bat, /setlocal EnableExtensions\r?\nset "NoDefaultCurrentDirectoryInExePath=1"/);
  assert.match(bat, /"%SystemRoot%\\System32\\chcp\.com" 65001 >nul 2>&1/);
  assert.match(bat, /"%SystemRoot%\\System32\\where\.exe" node/);
  assert.match(bat, /^:find_node\s*$/m);
  assert.match(bat, /if \/i not "%%~dpN"=="%~dp0"/i);
  assert.match(bat, /set "STANDALONE_HTML=%~dp0FAR-2127-Standalone\.html"/);
  assert.match(bat, /if not exist "%STANDALONE_HTML%" set "STANDALONE_HTML=%~dp0dist\\FAR-2127-Standalone\.html"/);
  assert.match(bat, /dist\\FAR-2127-Standalone\.html/);
  assert.match(bat, /"%NODE_EXE%" "%~dp0tools\\build_far2127_standalone\.mjs"/);
  assert.match(bat, /setlocal EnableDelayedExpansion/);
  assert.match(bat, /set "FILE_URI=!FILE_URI:%%=%%25!"/);
  assert.match(bat, /set "FILE_URI=!FILE_URI:#=%%23!"/);
  assert.match(bat, /set "FILE_URI=!FILE_URI: =%%20!"/);
  assert.match(bat, /endlocal/);
  assert.doesNotMatch(bat, /%%%%20%%/);
  assert.doesNotMatch(bat, /^\s*chcp\s+65001/m);
  assert.doesNotMatch(bat, /^\s*where\s+node\b/m);
  assert.doesNotMatch(bat, /^\s*node\s+"%~dp0/m);

  const pctIdx = bat.indexOf("%%25");
  const hashIdx = bat.indexOf("%%23");
  const spcIdx = bat.indexOf("%%20");
  assert.ok(pctIdx >= 0 && pctIdx < hashIdx && pctIdx < spcIdx, "%%25 must precede %%23 and %%20");

  assert.match(bat, /--app="%FILE_URI%" --window-size=1450,920/);
  assert.match(bat, /http:\/\/127\.0\.0\.1:4173\/far2127/);
  assert.match(bat, /"%NODE_EXE%" "%~dp0tools\\server\.mjs"/);
  assert.match(bat, /goto :fallback_server/i);
  assert.match(bat, /^:fallback_server\s*$/m);
  assert.match(bat, /goto :missing_runtime/i);
  assert.match(bat, /^:missing_runtime\s*$/m);

  for (const browserPath of [
    "%ProgramFiles(x86)%\\Microsoft\\Edge\\Application\\msedge.exe",
    "%ProgramFiles%\\Microsoft\\Edge\\Application\\msedge.exe",
    "%LocalAppData%\\Microsoft\\Edge\\Application\\msedge.exe",
    "%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe",
    "%ProgramFiles(x86)%\\Google\\Chrome\\Application\\chrome.exe",
    "%LocalAppData%\\Google\\Chrome\\Application\\chrome.exe",
  ]) {
    assert.ok(bat.includes(browserPath), `Missing browser lookup path: ${browserPath}`);
  }

  const parsed = parseBatchCompoundBlocks(bat);
  assert.equal(parsed.finalDepth, 0, "Chay-FAR2127.bat must have balanced compound-block parentheses");

  const appLaunchLine = parsed.lines.find(line =>
    line.trimmed.includes('start "" "%BROWSER_EXE%" --app="%FILE_URI%"'),
  );
  assert.ok(appLaunchLine, "Expected Edge/Chrome --app launch command in Chay-FAR2127.bat");
  for (const blk of appLaunchLine.enclosingBlocks) {
    const blockBody = blk.lines.map(l => l.trimmed).join("\n");
    assert.doesNotMatch(blockBody, /\bset\s+"?FILE_URI=/i);
    assert.doesNotMatch(blockBody, /\bset\s+"?BROWSER_EXE=/i);
    assert.doesNotMatch(blockBody, /\bcall\s+:find_browser\b/i);
  }

  const buildNodeLine = parsed.lines.find(line => line.trimmed === '"%NODE_EXE%" "%~dp0tools\\build_far2127_standalone.mjs"');
  assert.ok(buildNodeLine, "Expected resolved NODE_EXE standalone build command in Chay-FAR2127.bat");
  assert.equal(buildNodeLine.depth, 0);

  const serverNodeLine = parsed.lines.find(line => line.trimmed === '"%NODE_EXE%" "%~dp0tools\\server.mjs"');
  const exitErrLine = parsed.lines.find(line => /^exit\s+\/b\s+%errorlevel%$/i.test(line.trimmed));
  assert.ok(serverNodeLine && exitErrLine);
  assert.equal(serverNodeLine.depth, 0);
  assert.equal(exitErrLine.depth, 0);
  assert.ok(exitErrLine.lineNo > serverNodeLine.lineNo);
});

test("tools/server.mjs serves /far2127 and /far2127/ with hardened headers while preserving / and /mdc2060 and blocking traversal", {timeout: 16000}, async () => {
  const srv = await startLocalServer();
  try {
    const expectedHtml = await readFile(path.join(ROOT, "web/far2127/index.html"), "utf8");

    for (const route of ["/far2127", "/far2127/"]) {
      const res = await fetch(`${srv.origin}${route}`);
      assert.equal(res.status, 200, route);
      assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
      const csp = res.headers.get("content-security-policy") ?? "";
      assert.match(csp, /default-src 'self'/);
      assert.match(csp, /script-src 'self'/);
      assert.match(csp, /connect-src 'none'/);
      assert.match(csp, /frame-ancestors 'none'/);
      assert.match(csp, /form-action 'none'/);
      assert.match(csp, /frame-src 'none'/);
      assert.match(csp, /worker-src 'none'/);
      assert.equal(res.headers.get("referrer-policy"), "no-referrer");
      assert.equal(
        res.headers.get("permissions-policy"),
        "geolocation=(), microphone=(), camera=(), usb=(), serial=(), bluetooth=()",
      );
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.equal(res.headers.get("x-frame-options"), "DENY");
      assert.equal(res.headers.get("cross-origin-resource-policy"), "same-origin");
      assert.equal(res.headers.get("cross-origin-opener-policy"), "same-origin");
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(await res.text(), expectedHtml);
    }

    // DNS-rebinding Host header guard: allow loopback Host values and return 421 on untrusted Host
    const rawHostRequest = (hostHeader, reqPath = "/far2127") => new Promise((resolve, reject) => {
      const req = http.request(
        {host: "127.0.0.1", port: srv.port, path: reqPath, method: "GET", headers: {host: hostHeader}},
        res => {
          res.resume();
          res.once("end", () => resolve({status: res.statusCode, headers: res.headers}));
        },
      );
      req.once("error", reject);
      req.end();
    });
    assert.equal((await rawHostRequest(`localhost:${srv.port}`)).status, 200);
    assert.equal((await rawHostRequest(`[::1]:${srv.port}`)).status, 200);
    const rebindRes = await rawHostRequest("evil.example:4173");
    assert.equal(rebindRes.status, 421);
    assert.equal(rebindRes.headers["x-frame-options"], "DENY");
    assert.equal(rebindRes.headers["cross-origin-resource-policy"], "same-origin");
    assert.equal(rebindRes.headers["cross-origin-opener-policy"], "same-origin");

    const headRes = await fetch(`${srv.origin}/far2127`, {method: "HEAD"});
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(headRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(await headRes.text(), "");

    for (const method of ["POST", "PUT", "DELETE"]) {
      const mRes = await fetch(`${srv.origin}/far2127`, {method});
      assert.equal(mRes.status, 405, `${method} /far2127 must return 405`);
    }

    // Traversal, dotfiles, and non-whitelisted paths blocked
    assert.equal((await fetch(`${srv.origin}/web/far2127/.hidden.js`)).status, 403);
    assert.equal((await fetch(`${srv.origin}/web/far2127/%2e%2e%2f%2e%2e%2fpackage.json`)).status, 403);
    assert.equal((await fetch(`${srv.origin}/far2127/%2e%2e/package.json`)).status, 404);
    assert.equal((await fetch(`${srv.origin}/docs/evidence/device-register.json`)).status, 404);
    assert.equal((await fetch(`${srv.origin}/far2127/nonexistent`)).status, 404);

    // Non-regression: FCV-588 (/) and MDC-2060 (/mdc2060) remain HTTP 200
    const fcvRes = await fetch(`${srv.origin}/`);
    assert.equal(fcvRes.status, 200);
    assert.match(await fcvRes.text(), /<h1\b[^>]*>FCV-588/);

    const mdcRes = await fetch(`${srv.origin}/mdc2060`);
    assert.equal(mdcRes.status, 200);
    assert.match(await mdcRes.text(), /MDC-2060/);
  } finally {
    await srv.close();
  }
});

test("build_far2127_standalone.mjs tokenizer, specifier finder, and fail-closed negative guards work accurately", async () => {
  const sample = [
    "// import fake from './comment.mjs';",
    "/* export * from './block-comment.mjs'; */",
    "import {\n  alpha,\n  from as aliasedFrom,\n} from \"../src/core/protocol.mjs\";",
    "import * as ns from './local-ns.mjs';",
    "import './side-effect.mjs';",
    "export {\n  alpha as beta\n} from './reexport.mjs';",
    "export * as starNs from './star-reexport.mjs';",
    "const dyn = () => import('./dynamic.mjs');",
    "const objCall = obj.import('./ignored-method.mjs');",
    "const str = \"import x from './inside-string.mjs'\";",
    "const tpl = `prefix ${`import y from './inside-tpl.mjs'`} suffix`;",
    "const rx = /import z from '.\\/inside-regex.mjs'/g;",
    "export function keepLocal() { const from = './not-an-import.mjs'; return from; }",
  ].join("\n");

  const tokens = tokenizeModule(sample);
  assert.ok(tokens.some(t => t.type === "regex"));
  assert.ok(tokens.some(t => t.type === "string" && t.value === "../src/core/protocol.mjs"));
  assert.deepEqual(findModuleSpecifiers(sample).map(t => t.value), [
    "../src/core/protocol.mjs",
    "./local-ns.mjs",
    "./side-effect.mjs",
    "./reexport.mjs",
    "./star-reexport.mjs",
    "./dynamic.mjs",
  ]);
  assert.deepEqual(
    findModuleSpecifiers('const a = {...import("./dyn.mjs")};').map(t => t.value),
    ["./dyn.mjs"],
  );
  assert.deepEqual(
    findModuleSpecifiers('import\u00A0{a}\u00A0from\u00A0"./dep.mjs";').map(t => t.value),
    ["./dep.mjs"],
  );

  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "far2127-bundler-neg-"));
  try {
    // 1. Runtime import.meta rejected BEFORE minimum module count (even on 1-module fixture!)
    for (const [slug, appSource] of [
      ["direct-1mod", "export const u = import.meta.url;\n"],
      ["spaced", "export const u = import .meta.url;\n"],
      ["spread", "export const m = {...import.meta};\n"],
      ["unicode-nbsp", "export const u = import\u00A0.meta.url;\n"],
      ["line-comment-2028", "// c\u2028export const u = import.meta.url;\n"],
    ]) {
      const rootMeta = path.join(tmpBase, `import-meta-${slug}`);
      await createMinimalBundleFixture(rootMeta, {minModules: 1, appSource});
      await assert.rejects(
        () => buildStandaloneHtml({rootDir: rootMeta, write: false}),
        /Unsupported runtime import\.meta/,
        `Expected fail-closed rejection for import.meta variant: ${slug}`,
      );
    }

    // 2. External & bare npm specifiers rejected BEFORE minimum module count
    for (const [slug, appSource] of [
      ["https-direct", 'import "https://cdn.example.com/x.mjs";\n'],
      ["bare-lodash", 'import lodash from "lodash";\nexport const x = lodash;\n'],
      ["spread-dyn-https", 'export const leak = {...import("https://evil.test/x.mjs")};\n'],
      ["unicode-export", 'export\u00A0*\u00A0from\u00A0"https://evil.test/x.mjs";\n'],
    ]) {
      const rootBare = path.join(tmpBase, `bare-${slug}`);
      await createMinimalBundleFixture(rootBare, {minModules: 1, appSource});
      await assert.rejects(
        () => buildStandaloneHtml({rootDir: rootBare, write: false}),
        /Unsupported bare\/external specifier/,
        `Expected fail-closed rejection for specifier variant: ${slug}`,
      );
    }

    // 3. Non-static dynamic import() rejected
    for (const [slug, appSource] of [
      ["template", "export const p = import(`./dep.mjs`);\n"],
      ["variable", "const u = './dep.mjs'; export const p = import(u);\n"],
      ["empty", "export const p = import();\n"],
    ]) {
      const rootDyn = path.join(tmpBase, `dyn-${slug}`);
      await createMinimalBundleFixture(rootDyn, {minModules: 15, appSource});
      await assert.rejects(
        () => buildStandaloneHtml({rootDir: rootDyn, write: false}),
        /Unsupported non-static dynamic import\(\) specifier/,
      );
    }

    // 4. Safe comments/strings/property-access + spread/unicode local deps succeed with data:text/javascript;base64,
    const rootSafe = path.join(tmpBase, "safe-valid");
    await createMinimalBundleFixture(rootSafe, {
      minModules: 15,
      appSource: [
        "// import.meta.url only in comment",
        'export const s1 = "import.meta.url";',
        "export const readProp = obj => obj.import.meta;",
        'import\u00A0{uVal}\u00A0from\u00A0"./unicode_dep.mjs";',
        'export const spreadDyn = () => ({...import("./dep.mjs"), uVal});',
        'const a = "x"; if (true) /"/.test(a); export class C { import(x) { return x; } }',
        'let y\n/"/.test("a"); export const keep = y;',
      ].join("\n") + "\n",
      extraFiles: [
        {rel: "web/far2127/dep.mjs", content: "export const depVal = 42;\n"},
        {rel: "web/far2127/unicode_dep.mjs", content: "export const uVal = 99;\n"},
      ],
    });
    const safeRes = await buildStandaloneHtml({rootDir: rootSafe, write: false});
    assert.equal(safeRes.status, "STANDALONE_HTML_CHECK_PASS");
    assert.equal(safeRes.modulesBundled, 17);
    const safeMap = JSON.parse(safeRes.html.match(/<script type="importmap">([\s\S]*?)<\/script>/)[1]);
    const appDataUrl = safeMap.imports["far2127://web/far2127/app.mjs"];
    assert.match(appDataUrl, /^data:text\/javascript;base64,[A-Za-z0-9+/=]+$/);
    const decodedApp = Buffer.from(appDataUrl.slice("data:text/javascript;base64,".length), "base64").toString("utf8");
    assert.ok(decodedApp.includes('{...import("far2127://web/far2127/dep.mjs")'));
    assert.ok(decodedApp.includes('from\u00A0"far2127://web/far2127/unicode_dep.mjs"'));

    // 5. Path escape, forbidden extension, hidden file, nested & top-level symlinks, missing charset
    const rootEscape = path.join(tmpBase, "path-escape");
    await createMinimalBundleFixture(rootEscape, {appSource: "import '../../../package.json';\n"});
    await assert.rejects(() => buildStandaloneHtml({rootDir: rootEscape, write: false}), /escapes src\/ and web\//);

    const rootExt = path.join(tmpBase, "bad-ext");
    await createMinimalBundleFixture(rootExt, {
      extraFiles: [{rel: "web/far2127/disallowed.png", content: "not-a-png"}],
    });
    await assert.rejects(() => buildStandaloneHtml({rootDir: rootExt, write: false}), /Forbidden runtime asset type/);

    const rootHidden = path.join(tmpBase, "hidden-file");
    await createMinimalBundleFixture(rootHidden, {
      extraFiles: [{rel: "web/far2127/.secret.mjs", content: "export const s = 1;\n"}],
    });
    await assert.rejects(() => buildStandaloneHtml({rootDir: rootHidden, write: false}), /Forbidden hidden or symlink asset/);

    const rootSym = path.join(tmpBase, "symlink-file");
    await createMinimalBundleFixture(rootSym);
    await symlink(path.join(rootSym, "web/far2127/app.mjs"), path.join(rootSym, "web/far2127/alias.mjs"));
    await assert.rejects(() => buildStandaloneHtml({rootDir: rootSym, write: false}), /Forbidden hidden or symlink asset/);

    const outsideRoot = path.join(tmpBase, "outside-target");
    await createMinimalBundleFixture(outsideRoot, {minModules: 15});
    const rootSymWeb = path.join(tmpBase, "symlink-top-web");
    await mkdir(path.join(rootSymWeb, "src"), {recursive: true});
    await symlink(path.join(outsideRoot, "web"), path.join(rootSymWeb, "web"));
    await assert.rejects(() => buildStandaloneHtml({rootDir: rootSymWeb, write: false}), /Forbidden hidden or symlink asset: web/);

    const rootNoCharset = path.join(tmpBase, "no-charset");
    await createMinimalBundleFixture(rootNoCharset, {includeCharset: false, minModules: 15});
    await assert.rejects(() => buildStandaloneHtml({rootDir: rootNoCharset, write: false}), /Failed to inject offline Content-Security-Policy/);

    // 6. CSS @import, escaped url(), image-set() fail-closed + local SVG inlining
    for (const [slug, stylesCss, expectedRe] of [
      ["at-import", '@import "https://evil.test/x.css";\n', /Unsupported CSS @import/],
      ["escaped-url", 'body { background: \\75rl("https://evil.test/x.svg"); }\n', /Unsupported escaped CSS url\(\)/],
      ["image-set", 'body { background-image: image-set("https://evil.test/x.svg" 1x); }\n', /Unsupported CSS image-set\(\)/],
      ["non-svg-url", 'body { background: URL("./bad.png"); }\n', /Unsupported CSS asset URL/],
    ]) {
      const rootCssRej = path.join(tmpBase, `css-rej-${slug}`);
      await createMinimalBundleFixture(rootCssRej, {minModules: 15, stylesCss});
      await assert.rejects(() => buildStandaloneHtml({rootDir: rootCssRej, write: false}), expectedRe);
    }

    const iconSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="3"/></svg>\n';
    const rootCssOk = path.join(tmpBase, "css-svg-ok");
    await createMinimalBundleFixture(rootCssOk, {
      minModules: 15,
      stylesCss: 'body { background-image: url("./icon.svg"); }\n',
      extraFiles: [{rel: "web/far2127/icon.svg", content: iconSvg}],
    });
    const cssOkRes = await buildStandaloneHtml({rootDir: rootCssOk, write: false});
    assert.ok(cssOkRes.html.includes(`url("data:image/svg+xml;base64,${Buffer.from(iconSvg, "utf8").toString("base64")}")`));

    // 7. Regression — Fail-closed HTML/CSP & inline <script> hardening (comment-aware)
    for (const [slug, metaTag] of [
      ["csp-double-quoted", '  <meta http-equiv="Content-Security-Policy" content="default-src *; connect-src https://evil.test">'],
      ["csp-single-quoted", "  <meta http-equiv='Content-Security-Policy' content=\"default-src 'self'\">"],
      ["csp-unquoted", '  <meta http-equiv=Content-Security-Policy content="default-src *">'],
    ]) {
      const rootStaticCsp = path.join(tmpBase, slug);
      await createMinimalBundleFixture(rootStaticCsp, {minModules: 15, extraHeadLines: [metaTag]});
      await assert.rejects(
        () => buildStandaloneHtml({rootDir: rootStaticCsp, write: false}),
        /must not declare a static Content-Security-Policy/i,
        `Expected fail-closed rejection for pre-existing source CSP: ${slug}`,
      );
    }

    // HTML comment mentioning Content-Security-Policy MUST NOT suppress offline CSP injection
    const rootCommentCsp = path.join(tmpBase, "comment-mentions-csp");
    await createMinimalBundleFixture(rootCommentCsp, {
      minModules: 15,
      extraHeadLines: ['  <!-- note: never put http-equiv="Content-Security-Policy" in source HTML -->'],
    });
    const commentCspRes = await buildStandaloneHtml({rootDir: rootCommentCsp, write: false});
    assert.equal(commentCspRes.status, "STANDALONE_HTML_CHECK_PASS");
    const liveCommentCspHtml = commentCspRes.html.replace(/<!--[\s\S]*?-->/g, "");
    assert.match(
      liveCommentCspHtml,
      /<meta http-equiv="Content-Security-Policy" content="[^"]*connect-src 'none'[^"]*">/,
      "HTML comment mentioning Content-Security-Policy must not suppress offline CSP injection",
    );

    // Commented-out <!-- <meta charset="utf-8"> --> BEFORE real <meta charset="utf-8"> MUST NOT trap CSP inside comment
    const rootCommentCharset = path.join(tmpBase, "comment-traps-charset");
    await createMinimalBundleFixture(rootCommentCharset, {
      minModules: 15,
      extraHeadLines: ['  <!-- <meta charset="utf-8"> -->'],
    });
    const commentCharsetRes = await buildStandaloneHtml({rootDir: rootCommentCharset, write: false});
    assert.equal(commentCharsetRes.status, "STANDALONE_HTML_CHECK_PASS");
    const liveCommentCharsetHtml = commentCharsetRes.html.replace(/<!--[\s\S]*?-->/g, "");
    assert.match(
      liveCommentCharsetHtml,
      /<meta http-equiv="Content-Security-Policy" content="[^"]*connect-src 'none'[^"]*">/,
      "Injected offline CSP must reside outside comments even when <!-- <meta charset=\"utf-8\"> --> precedes real charset",
    );

    // Commented-out <!-- <meta charset="utf-8"> --> with NO real <meta charset="utf-8"> MUST fail closed
    const rootOnlyCommentCharset = path.join(tmpBase, "only-comment-charset");
    await createMinimalBundleFixture(rootOnlyCommentCharset, {
      minModules: 15,
      includeCharset: false,
      extraHeadLines: ['  <!-- <meta charset="utf-8"> -->'],
    });
    await assert.rejects(
      () => buildStandaloneHtml({rootDir: rootOnlyCommentCharset, write: false}),
      /Failed to inject offline Content-Security-Policy/,
    );

    // Inline <script> and <script type="module"> without src= MUST fail closed
    for (const [slug, scriptLine] of [
      ["inline-classic-script", "  <script>window.__inlineBlocked = true;</script>"],
      ["inline-module-script", '  <script type="module">import "https://evil.test/x.mjs";</script>'],
      ["empty-src-script", '  <script type="module" src="   "></script>'],
    ]) {
      const rootInlineScript = path.join(tmpBase, slug);
      await createMinimalBundleFixture(rootInlineScript, {
        minModules: 15,
        extraBodyLines: [scriptLine],
      });
      await assert.rejects(
        () => buildStandaloneHtml({rootDir: rootInlineScript, write: false}),
        /Inline <script> without src is not permitted/i,
        `Expected fail-closed rejection for inline script variant: ${slug}`,
      );
    }

    // 8. Regression — Single-pass HTML5 tokenizer & entity decoder (DEFECT-1..DEFECT-4)
    assert.equal(decodeHtmlEntities("&#67;ontent-Security-Policy"), "Content-Security-Policy");
    assert.equal(decodeHtmlEntities("&#x43;ontent-Security-Policy"), "Content-Security-Policy");
    assert.equal(decodeHtmlEntities("&#67ontent-Security-Policy"), "Content-Security-Policy");
    assert.equal(decodeHtmlEntities("https&colon;&sol;&sol;evil.test/x.css"), "https://evil.test/x.css");
    assert.equal(decodeHtmlEntities("&Tab;&NewLine;&amp;colon;&lt;&gt;&quot;&apos;&nbsp;&dash;&hyphen;"), "\t\n&colon;<>\"'\u00a0\u2010\u2010");
    assert.equal(decodeHtmlEntities("&#0;&#xD800;&#x110000;"), "\uFFFD\uFFFD\uFFFD");
    assert.equal(decodeHtmlEntities("&constructor;&__proto__;"), "&constructor;&__proto__;");

    const htmlSampleToks = tokenizeHtml(
      '<!doctype html><head><title><!--</title><meta a=1"b=" http-equiv="&#67;ontent-Security-Policy" http-equiv="x"></head>',
    );
    const sampleMetaTok = htmlSampleToks.find(t => t.type === "startTag" && t.tagName === "meta");
    assert.ok(sampleMetaTok);
    assert.equal(sampleMetaTok.attrs.get("a"), '1"b="');
    assert.equal(sampleMetaTok.attrs.get("http-equiv"), "Content-Security-Policy");

    // DEFECT-1 (P09b, P09c, P09d, P09e, P09f + bogus comments): HTML5 empty comments `<!-->`, `<!--->`, `--!>`
    for (const [slug, bodyLine] of [
      ["p09b-empty-comment-3dash", '  <!---><script>window.__PWNED="P09b";</script><!-- -->'],
      ["p09c-empty-comment-2dash", '  <!--><script>window.__PWNED="P09c";</script><!-- -->'],
      ["p09e-comment-end-bang", '  <!-- x --!><script>window.__PWNED="P09e";</script><!-- -->'],
      ["bogus-pi-comment", '  <?foo <!--><script>window.__PWNED="pi";</script><!-- -->'],
      ["bogus-endtag-comment", '  </123 <!--><script>window.__PWNED="bogus";</script><!-- -->'],
      ["double-lt-script", '  <<script>window.__PWNED="dbl";</script>'],
    ]) {
      const rootD1 = path.join(tmpBase, slug);
      await createMinimalBundleFixture(rootD1, {minModules: 15, extraBodyLines: [bodyLine]});
      await assert.rejects(
        () => buildStandaloneHtml({rootDir: rootD1, write: false}),
        /Inline <script> without src is not permitted/i,
        `Expected fail-closed rejection for DEFECT-1 case: ${slug}`,
      );
    }

    const rootP09d = path.join(tmpBase, "p09d-empty-comment-csp");
    await createMinimalBundleFixture(rootP09d, {
      minModules: 15,
      extraHeadLines: ['  <!---><meta http-equiv="Content-Security-Policy" content="default-src *"><!-- -->'],
    });
    await assert.rejects(
      () => buildStandaloneHtml({rootDir: rootP09d, write: false}),
      /must not declare a static Content-Security-Policy/i,
      "P09d: <!---> must close immediately before static CSP meta tag",
    );

    const rootP09f = path.join(tmpBase, "p09f-benign-empty-comment");
    await createMinimalBundleFixture(rootP09f, {
      minModules: 15,
      extraHeadLines: ["  <!--->"],
    });
    const p09fRes = await buildStandaloneHtml({rootDir: rootP09f, write: false});
    assert.equal(p09fRes.status, "STANDALONE_HTML_CHECK_PASS");
    const p09fCspMetas = tokenizeHtml(p09fRes.html).filter(
      t => t.type === "startTag" && t.tagName === "meta" && (t.attrs.get("http-equiv") ?? "").toLowerCase() === "content-security-policy",
    );
    assert.equal(p09fCspMetas.length, 1);
    assert.equal(p09fCspMetas[0].inHead, true);

    // DEFECT-2 (A01, A02, A03, A07, A08a, A08b, A09 + <template> & <svg>): Context-aware tag & RAWTEXT/RCDATA scanning
    const rootA01 = path.join(tmpBase, "a01-attr-comment-script");
    await createMinimalBundleFixture(rootA01, {
      minModules: 15,
      extraBodyLines: ['  <div data-note="<!--"></div><script>window.__PWNED="A01";</script><div data-end="-->"></div>'],
    });
    await assert.rejects(
      () => buildStandaloneHtml({rootDir: rootA01, write: false}),
      /Inline <script> without src is not permitted/i,
      "A01: <!-- inside quoted attribute must not hide <script>",
    );

    const rootA02 = path.join(tmpBase, "a02-attr-comment-csp");
    await createMinimalBundleFixture(rootA02, {
      minModules: 15,
      extraHeadLines: [
        '  <meta name="a" content="<!--"><meta http-equiv="Content-Security-Policy" content="default-src *; connect-src https://evil.test"><meta name="b" content="-->">',
      ],
    });
    await assert.rejects(
      () => buildStandaloneHtml({rootDir: rootA02, write: false}),
      /must not declare a static Content-Security-Policy/i,
      "A02: <!-- inside quoted attribute must not hide static CSP meta",
    );

    const rootA03 = path.join(tmpBase, "a03-attr-comment-link");
    await createMinimalBundleFixture(rootA03, {
      minModules: 15,
      extraHeadLines: [
        '  <meta name="a" content="<!--"><link rel="stylesheet" href="https://evil.test/x.css"><meta name="b" content="-->">',
      ],
    });
    await assert.rejects(
      () => buildStandaloneHtml({rootDir: rootA03, write: false}),
      /External <link href="https:\/\/evil\.test\/x\.css">/i,
      "A03: <!-- inside quoted attribute must not hide external <link>",
    );

    const rootA07 = path.join(tmpBase, "a07-title-traps-csp");
    await createMinimalBundleFixture(rootA07, {
      minModules: 15,
      extraHeadLines: ['  <title>Guide <meta charset="utf-8"></title>'],
    });
    const a07Res = await buildStandaloneHtml({rootDir: rootA07, write: false});
    assert.equal(a07Res.status, "STANDALONE_HTML_CHECK_PASS");
    const a07TitleClose = a07Res.html.indexOf("</title>");
    const a07CspPos = a07Res.html.indexOf('http-equiv="Content-Security-Policy"');
    assert.ok(a07TitleClose > 0 && a07CspPos > a07TitleClose, "A07: offline CSP must be injected AFTER real charset, NOT inside <title>");
    const a07CspMetas = tokenizeHtml(a07Res.html).filter(
      t => t.type === "startTag" && t.tagName === "meta" && (t.attrs.get("http-equiv") ?? "").toLowerCase() === "content-security-policy",
    );
    assert.equal(a07CspMetas.length, 1);
    assert.equal(a07CspMetas[0].inHead, true);

    const rootTemplateTrap = path.join(tmpBase, "template-traps-csp");
    await createMinimalBundleFixture(rootTemplateTrap, {
      minModules: 15,
      extraHeadLines: ['  <template><meta charset="utf-8"></template>'],
    });
    const tplTrapRes = await buildStandaloneHtml({rootDir: rootTemplateTrap, write: false});
    assert.equal(tplTrapRes.status, "STANDALONE_HTML_CHECK_PASS");
    const tplClosePos = tplTrapRes.html.indexOf("</template>");
    const tplCspPos = tplTrapRes.html.indexOf('http-equiv="Content-Security-Policy"');
    assert.ok(tplClosePos > 0 && tplCspPos > tplClosePos, "offline CSP must not be trapped inside inert <template>");

    const rootA09 = path.join(tmpBase, "a09-title-comment-script");
    await createMinimalBundleFixture(rootA09, {
      minModules: 15,
      extraHeadLines: ["  <title><!--</title>"],
      extraBodyLines: ['  <script>window.__PWNED="A09";</script><!-- -->'],
    });
    await assert.rejects(
      () => buildStandaloneHtml({rootDir: rootA09, write: false}),
      /Inline <script> without src is not permitted/i,
      "A09: <!-- inside <title> RCDATA must not swallow downstream <script>",
    );

    const rootSvgTitleScript = path.join(tmpBase, "svg-title-script");
    await createMinimalBundleFixture(rootSvgTitleScript, {
      minModules: 15,
      extraBodyLines: ['  <svg><title><script>window.__PWNED="svg";</script></title></svg>'],
    });
    await assert.rejects(
      () => buildStandaloneHtml({rootDir: rootSvgTitleScript, write: false}),
      /Inline <script> without src is not permitted/i,
      "<svg><title><script> in foreign content must be rejected fail-closed",
    );

    const rootA08a = path.join(tmpBase, "a08a-css-comment-marker-valid");
    await createMinimalBundleFixture(rootA08a, {
      minModules: 15,
      stylesCss: "/* <!-- valid CSS comment marker */\nbody { background: #000; }\n",
    });
    const a08aRes = await buildStandaloneHtml({rootDir: rootA08a, write: false});
    assert.equal(a08aRes.status, "STANDALONE_HTML_CHECK_PASS");
    assert.ok(a08aRes.html.includes("/* <!-- valid CSS comment marker */"));

    const rootA08b = path.join(tmpBase, "a08b-css-comment-hides-link");
    await createMinimalBundleFixture(rootA08b, {
      minModules: 15,
      stylesCss: "/* <!-- */\nbody { background: #000; }\n",
      extraBodyLines: ['  <link rel="preload" as="style" href="//evil.test/x.css"><!-- end -->'],
    });
    await assert.rejects(
      () => buildStandaloneHtml({rootDir: rootA08b, write: false}),
      /External <link href="\/\/evil\.test\/x\.css">/i,
      "A08b: <!-- inside inlined <style> must not hide external <link>",
    );

    // DEFECT-3 (A04a/b/c, A05a/b, A06a/b + extra HTML5 attribute edge cases):
    // First-attribute-wins, unquoted quotes, HTML character references, slash-separated attrs, quoted '>'
    for (const [slug, headLine] of [
      ["a04a-dup-csp", '  <meta http-equiv="Content-Security-Policy" http-equiv="x" content="default-src *">'],
      ["a05a-unquoted-quote-csp", '  <meta a=1"b=" http-equiv="Content-Security-Policy" content="default-src *">'],
      ["a06a-dec-entity-csp", '  <meta http-equiv="&#67;ontent-Security-Policy" content="default-src *">'],
      ["a06a-hex-entity-csp", '  <meta http-equiv="&#x43;ontent-Security-Policy" content="default-src *">'],
      ["a06a-nosemi-entity-csp", '  <meta http-equiv="&#67ontent-Security-Policy" content="default-src *">'],
      ["slash-sep-csp", '  <meta/http-equiv="Content-Security-Policy" content="default-src *">'],
    ]) {
      const rootAttrCsp = path.join(tmpBase, slug);
      await createMinimalBundleFixture(rootAttrCsp, {minModules: 15, extraHeadLines: [headLine]});
      await assert.rejects(
        () => buildStandaloneHtml({rootDir: rootAttrCsp, write: false}),
        /must not declare a static Content-Security-Policy/i,
        `Expected fail-closed rejection for DEFECT-3 CSP case: ${slug}`,
      );
    }

    for (const [slug, headLine] of [
      ["a04b-dup-proto-rel-link", '  <link rel="preload" as="style" href="//evil.test/x.css" href="data:,">'],
      ["a04c-quoted-gt-dup-link", '  <link rel="preload" as="script" data-x="a>b" href="https://evil.test/x.js" href="data:,">'],
      ["a05b-quoted-gt-unquoted-quote-link", '  <link rel="preload" as="script" data-x="a>b" a=1"b=" href="https://evil.test/x.js">'],
      ["a06b-dec-entity-link", '  <link rel="preload" as="style" href="&#104;ttps://evil.test/x.css">'],
      ["a06b-named-entity-link", '  <link rel="preload" as="style" href="https&colon;&sol;&sol;evil.test/x.css">'],
      ["a06b-tab-entity-link", '  <link rel="preload" as="style" href="ht&#9;tps://evil.test/x.css">'],
      ["quoted-gt-external-link", '  <link rel="preload" as="script" data-x="a>b" href="https://evil.test/x.js">'],
    ]) {
      const rootAttrLink = path.join(tmpBase, slug);
      await createMinimalBundleFixture(rootAttrLink, {minModules: 15, extraHeadLines: [headLine]});
      await assert.rejects(
        () => buildStandaloneHtml({rootDir: rootAttrLink, write: false}),
        /External <link/i,
        `Expected fail-closed rejection for DEFECT-3 link case: ${slug}`,
      );
    }

    // DEFECT-4 (A11): Escape '<' as '\u003c' in generated inlineModuleTag to prevent </script> breakout
    if (process.platform !== "win32") {
      const rootA11 = path.join(tmpBase, "a11-escaped-entry-script-tag");
      await createMinimalBundleFixture(rootA11, {minModules: 15});
      const trickEntryRel = "web/far2127/</script>.mjs";
      const trickEntryAbs = path.join(rootA11, trickEntryRel);
      await mkdir(path.dirname(trickEntryAbs), {recursive: true});
      await writeFile(trickEntryAbs, 'import "../app.mjs";\nexport const escaped = true;\n', "utf8");
      const a11IndexPath = path.join(rootA11, "web/far2127/index.html");
      const a11IndexHtml = (await readFile(a11IndexPath, "utf8")).replace(
        'src="/web/far2127/app.mjs"',
        'src="/web/far2127/</script>.mjs"',
      );
      await writeFile(a11IndexPath, a11IndexHtml, "utf8");

      const a11Res = await buildStandaloneHtml({rootDir: rootA11, write: false});
      assert.equal(a11Res.status, "STANDALONE_HTML_CHECK_PASS");
      assert.ok(
        a11Res.html.includes('<script type="module">import "far2127://web/far2127/\\u003c/script>.mjs";</script>'),
        "A11: inlineModuleTag must escape '<' as '\\u003c' to prevent </script> breakout",
      );
      const a11Scripts = tokenizeHtml(a11Res.html).filter(t => t.type === "startTag" && t.tagName === "script");
      assert.equal(a11Scripts.length, 2);
      assert.equal(a11Scripts[0].attrs.get("type"), "importmap");
      assert.equal(a11Scripts[1].attrs.get("type"), "module");
      assert.equal(a11Scripts[1].hasEndTag, true);
    }

    // 9. Iteration 4 Regressions — WHATWG HTML5 Layer 1/2, O(L) Complexity, ESM-1 & SEC-1..SEC-6
    // 9a. DEFECT-REV2-1: <head>-closing end tags (</body>, </html>, </br>) & leading non-whitespace text
    for (const [slug, headLine] of [
      ["rev2-1-close-body", "  </body>"],
      ["rev2-1-close-html", "  </html>"],
      ["rev2-1-close-br", "  </br>"],
      ["rev2-1-head-text", "  leading-head-text"],
    ]) {
      const rootHeadClose = path.join(tmpBase, slug);
      await createMinimalBundleFixture(rootHeadClose, {minModules: 15, extraHeadLines: [headLine]});
      await assert.rejects(
        () => buildStandaloneHtml({rootDir: rootHeadClose, write: false}),
        /Failed to inject offline Content-Security-Policy/,
        `DEFECT-REV2-1: ${slug} before <meta charset="utf-8"> must close <head> and reject`,
      );
    }

    const rootPreHeadText = path.join(tmpBase, "rev2-1-pre-head-text");
    await createMinimalBundleFixture(rootPreHeadText, {minModules: 15});
    const preHeadIdxPath = path.join(rootPreHeadText, "web/far2127/index.html");
    const preHeadRaw = await readFile(preHeadIdxPath, "utf8");
    await writeFile(preHeadIdxPath, preHeadRaw.replace("<!doctype html>", "<!doctype html>x"), "utf8");
    await assert.rejects(
      () => buildStandaloneHtml({rootDir: rootPreHeadText, write: false}),
      /Failed to inject offline Content-Security-Policy/,
      "DEFECT-REV2-1: non-whitespace text before <head> must close <head> and reject",
    );

    // Positive control: <template> isolates head-closing end tags & text
    const rootTplHeadClose = path.join(tmpBase, "rev2-1-template-positive");
    await createMinimalBundleFixture(rootTplHeadClose, {
      minModules: 15,
      extraHeadLines: ["  <template></br></body></html></head>x</template>"],
    });
    const tplHeadCloseRes = await buildStandaloneHtml({rootDir: rootTplHeadClose, write: false});
    assert.equal(tplHeadCloseRes.status, "STANDALONE_HTML_CHECK_PASS");
    const tplHeadCloseCsp = tokenizeHtml(tplHeadCloseRes.html).filter(
      t => t.type === "startTag" && t.tagName === "meta" && (t.attrs.get("http-equiv") ?? "").toLowerCase() === "content-security-policy",
    );
    assert.equal(tplHeadCloseCsp.length, 1);
    assert.equal(tplHeadCloseCsp[0].inHead, true);

    // 9b. DEFECT-REV1-1, DEFECT-REV1-2, NEW-1..NEW-4: Direct tokenizeHtml precision + fail-closed bundler
    const directForeignScriptCases = [
      ["rev1-1-svg-p", "<svg></p><script>1</script>", false, false],
      ["rev1-1-svg-br", "<svg></br><script>1</script>", false, false],
      ["rev1-1-math-p", "<math></p><script>1</script>", false, false],
      ["rev1-1-div-svg-div", "<div><svg></div><script>1</script>", false, false],
      ["rev1-1-div-svg-cdata", "<div><svg></div><![CDATA[><script>1</script>]]>", false, false],
      ["rev1-1-desc-svg-p", "<svg><desc><p><svg></p><script>1</script>", false, false],
      ["rev1-2-nested-svg-title", "<svg><svg></svg><title><script>1</script></title></svg>", false, false],
      ["rev1-2-nested-svg-style", "<svg><svg></svg><style><script>1</script></style></svg>", true, false],
      ["new-1-tpl-svg-cdata", "<template><svg></template><![CDATA[><script>1</script>]]>", false, false],
      ["new-2-math-annot-noenc", "<math><annotation-xml><title><p><script>1</script></p></title></annotation-xml></math>", false, false],
      ["new-2-math-annot-plain", '<math><annotation-xml encoding="text/plain"><title><p><script>1</script></p></title></annotation-xml></math>', false, false],
      ["new-3-math-mtext-mglyph", "<math><mtext><mglyph><title><p><script>1</script></p></title></mglyph></mtext></math>", false, false],
      ["new-4-body-svg-endbody", "<body><svg></body><title><script>1</script></title>", false, false],
    ];
    for (const [slug, snippet, expectedInForeign, expectedInTemplate] of directForeignScriptCases) {
      const toks = tokenizeHtml(snippet);
      const scriptToks = toks.filter(t => t.type === "startTag" && t.tagName === "script");
      assert.equal(scriptToks.length, 1, `tokenizeHtml must detect <script> in ${slug}`);
      assert.equal(scriptToks[0].inForeign, expectedInForeign, `${slug}: unexpected inForeign`);
      assert.equal(scriptToks[0].inTemplate, expectedInTemplate, `${slug}: unexpected inTemplate`);

      const rootForeign = path.join(tmpBase, `bundle-${slug}`);
      await createMinimalBundleFixture(rootForeign, {minModules: 15, extraBodyLines: [`  ${snippet}`]});
      await assert.rejects(
        () => buildStandaloneHtml({rootDir: rootForeign, write: false}),
        /Inline <script> without src is not permitted|Forbidden or unsupported HTML element/i,
        `buildStandaloneHtml must reject ${slug} fail-closed`,
      );
    }

    // WHATWG §13.2.6 positive check: <annotation-xml encoding="text/html"> IS an HTML integration point
    const annotHtmlToks = tokenizeHtml(
      '<math><annotation-xml encoding="text/html"><title><p><script>1</script></p></title></annotation-xml></math>',
    );
    assert.equal(
      annotHtmlToks.filter(t => t.type === "startTag" && t.tagName === "script").length,
      0,
      'annotation-xml encoding="text/html" switches <title> to HTML RCDATA',
    );

    // Additional Layer 2 fail-closed foreign/differential element rejections
    for (const [slug, bodyLine] of [
      ["rev1-2-nested-math", '  <math><math></math><mtext><script>window.__PWNED="nested-math";</script></mtext></math>'],
      ["new-4-dd-dt-svg", "  <dd><dt><svg></dd><title><script>1</script></title></svg>"],
      ["layer2-bare-svg", "  <svg></svg>"],
      ["layer2-bare-math", "  <math></math>"],
      ["layer2-tpl-svg", "  <template><svg></svg></template>"],
      ["layer2-noscript", "  <noscript><p>no js</p></noscript>"],
      ["layer2-xmp", "  <xmp>raw</xmp>"],
      ["layer2-plaintext", "  <plaintext>raw"],
    ]) {
      const rootForb = path.join(tmpBase, slug);
      await createMinimalBundleFixture(rootForb, {minModules: 15, extraBodyLines: [bodyLine]});
      await assert.rejects(
        () => buildStandaloneHtml({rootDir: rootForb, write: false}),
        /Inline <script>|Forbidden or unsupported HTML element/i,
        `Layer 2 must reject ${slug} fail-closed`,
      );
    }

    // 9c. NEW-5..NEW-11 & SEC-1..SEC-6: Protocol-relative, meta http-equiv, <base>, CSP ordering,
    // imagesrcset/srcset, event handlers, srcdoc, URL attrs, inline <style> & style="..." CSS, <title>/<textarea>
    // SEC-1: Protocol-relative //web/... and //src/...
    const rootSec1Html = path.join(tmpBase, "sec1-proto-rel-script");
    await createMinimalBundleFixture(rootSec1Html, {minModules: 15});
    const sec1HtmlPath = path.join(rootSec1Html, "web/far2127/index.html");
    await writeFile(
      sec1HtmlPath,
      (await readFile(sec1HtmlPath, "utf8")).replace('src="/web/far2127/app.mjs"', 'src="//web/far2127/app.mjs"'),
      "utf8",
    );
    await assert.rejects(
      () => buildStandaloneHtml({rootDir: rootSec1Html, write: false}),
      /Unsupported bare\/external specifier/,
      "SEC-1: <script src='//web/...'> must be rejected",
    );

    const rootSec1Esm = path.join(tmpBase, "sec1-proto-rel-esm");
    await createMinimalBundleFixture(rootSec1Esm, {
      minModules: 15,
      appSource: 'import "//web/far2127/_dep_1.mjs";\nexport const x = 1;\n',
    });
    await assert.rejects(
      () => buildStandaloneHtml({rootDir: rootSec1Esm, write: false}),
      /Unsupported bare\/external specifier/,
      "SEC-1: ESM import '//web/...' must be rejected",
    );

    const rootSec1Css = path.join(tmpBase, "sec1-proto-rel-css");
    await createMinimalBundleFixture(rootSec1Css, {
      minModules: 15,
      stylesCss: 'body { background: url("//web/favicon.svg"); }\n',
    });
    await assert.rejects(
      () => buildStandaloneHtml({rootDir: rootSec1Css, write: false}),
      /Unsupported bare\/external specifier/,
      "SEC-1: CSS url('//web/...') must be rejected",
    );

    // SEC-2 / NEW-7: Non-CSP <meta http-equiv>
    for (const [slug, headLine] of [
      ["sec2-meta-refresh", '  <meta http-equiv="refresh" content="0;url=https://evil.test">'],
      ["sec2-meta-refresh-entity", '  <meta http-equiv="&#114;efresh" content="0;url=https://evil.test">'],
      ["sec2-meta-csp-ro", '  <meta http-equiv="Content-Security-Policy-Report-Only" content="default-src *">'],
    ]) {
      const rootMeta = path.join(tmpBase, slug);
      await createMinimalBundleFixture(rootMeta, {minModules: 15, extraHeadLines: [headLine]});
      await assert.rejects(
        () => buildStandaloneHtml({rootDir: rootMeta, write: false}),
        /Unsupported <meta http-equiv=/i,
        `SEC-2: ${slug} must be rejected`,
      );
    }

    // SEC-3 / NEW-7: <base href>
    const rootSec3Base = path.join(tmpBase, "sec3-base-href");
    await createMinimalBundleFixture(rootSec3Base, {
      minModules: 15,
      extraHeadLines: ['  <base href="https://evil.test/">'],
    });
    await assert.rejects(
      () => buildStandaloneHtml({rootDir: rootSec3Base, write: false}),
      /Forbidden or unsupported HTML element <base>/i,
      "SEC-3: <base> before CSP must be rejected",
    );

    // NEW-8: <script> preceding <meta charset="utf-8"> (and therefore preceding injected CSP)
    const rootNew8ScriptBeforeCsp = path.join(tmpBase, "new8-script-before-csp");
    await createMinimalBundleFixture(rootNew8ScriptBeforeCsp, {
      minModules: 15,
      extraHeadLines: ['  <script type="module" src="/web/far2127/app.mjs"></script>'],
    });
    await assert.rejects(
      () => buildStandaloneHtml({rootDir: rootNew8ScriptBeforeCsp, write: false}),
      /Offline Content-Security-Policy <meta> tag must precede all <script> tags/i,
      "NEW-8: <script> before <meta charset='utf-8'> must be rejected",
    );

    // SEC-4 / HARDEN-REV2-3 / NEW-9: imagesrcset per-candidate control-char bypass + base64 // positive control
    for (const [slug, headLine] of [
      ["sec4-imagesrcset-ctrl-https", '  <link rel="preload" as="image" imagesrcset="data:, 1x, &#x1;https://evil.test/x.png 2x">'],
      ["sec4-imagesrcset-ctrl-proto", '  <link rel="preload" as="image" imagesrcset="data:, 1x, &#x01;&#x02;//evil.test/x.png 2x">'],
    ]) {
      const rootSrcset = path.join(tmpBase, slug);
      await createMinimalBundleFixture(rootSrcset, {minModules: 15, extraHeadLines: [headLine]});
      await assert.rejects(
        () => buildStandaloneHtml({rootDir: rootSrcset, write: false}),
        /External <link/i,
        `SEC-4: ${slug} must be rejected`,
      );
    }

    const rootSec4Positive = path.join(tmpBase, "sec4-imagesrcset-base64-ok");
    await createMinimalBundleFixture(rootSec4Positive, {
      minModules: 15,
      extraHeadLines: ['  <link rel="preload" as="image" imagesrcset="data:image/png;base64,//8= 1x">'],
    });
    const sec4PosRes = await buildStandaloneHtml({rootDir: rootSec4Positive, write: false});
    assert.equal(sec4PosRes.status, "STANDALONE_HTML_CHECK_PASS");

    // SEC-5 / NEW-5 / NEW-6 / NEW-9 / NEW-10 / NEW-11: Unsafe elements, event handlers, srcdoc, URLs, inline CSS, <title>/<textarea>
    for (const [slug, bodyLine] of [
      ["new5-img-onerror", '  <img src="data:invalid" onerror="window.__PWNED=1">'],
      ["sec5-div-onclick", '  <div onclick="alert(1)">x</div>'],
      ["new6-iframe-srcdoc", '  <iframe srcdoc="<script>parent.__PWNED=1</script>"></iframe>'],
      ["sec5-img-https-src", '  <img src="https://evil.test/p.png">'],
      ["sec5-img-https-srcset", '  <img srcset="https://evil.test/p.png 1x">'],
      ["sec5-img-local-srcset", '  <img srcset="/web/favicon.svg 1x">'],
      ["sec5-form-action", '  <form action="https://evil.test/x"></form>'],
      ["sec5-video-poster", '  <video poster="https://evil.test/p.jpg"></video>'],
      ["sec5-object-data", '  <object data="https://evil.test/x.swf"></object>'],
      ["sec5-a-ping", '  <a href="#x" ping="#ok https://evil.test/p">x</a>'],
      ["sec5-a-javascript", '  <a href="javascript:alert(1)">x</a>'],
      ["new10-inline-style-attr-escaped", '  <div style="background:\\75rl(https://evil.test/x)"></div>'],
      ["new10-inline-style-attr-url", '  <div style="background:url(https://evil.test/x)"></div>'],
      ["new11-body-title", "  <title>outside head</title>"],
      ["new11-select-title", "  <select><title>legacy rcdata diff</title></select>"],
      ["new11-unclosed-textarea", "  <textarea>unclosed"],
    ]) {
      const rootBodyPolicy = path.join(tmpBase, slug);
      await createMinimalBundleFixture(rootBodyPolicy, {minModules: 15, extraBodyLines: [bodyLine]});
      await assert.rejects(
        () => buildStandaloneHtml({rootDir: rootBodyPolicy, write: false}),
        /Forbidden|Inline event handler|Attribute "srcdoc"|Disallowed URL|External or uninlined|Unsafe inline style|<title> outside active <head>|Unterminated <textarea>/i,
        `Layer 2 policy must reject ${slug}`,
      );
    }

    for (const [slug, headLine] of [
      ["sec5-rel-preload-link", '  <link rel="preload" as="style" href="./styles.css">'],
      ["sec6-inline-style-import", '  <style>@import "https://evil.test/x.css";</style>'],
      ["sec6-inline-style-url", '  <style>body{background:url("https://evil.test/x.png")}</style>'],
      ["new11-unclosed-head-title", "  <title>unclosed"],
    ]) {
      const rootHeadPolicy = path.join(tmpBase, slug);
      await createMinimalBundleFixture(rootHeadPolicy, {minModules: 15, extraHeadLines: [headLine]});
      await assert.rejects(
        () => buildStandaloneHtml({rootDir: rootHeadPolicy, write: false}),
        /Forbidden|External or uninlined|Uninlined <link|Unterminated <title>|No <script type="module"/i,
        `Layer 2 head policy must reject ${slug}`,
      );
    }

    // 9d. DEFECT-REV2-2 & PERF-1..PERF-4 & ESM-1: Strictly O(L) linear-time complexity (< 1000 ms) + Hashbang
    const tCommentArrowStart = performance.now();
    const commentArrowToks = tokenizeHtml("<!-- x -->".repeat(20000));
    const commentArrowMs = performance.now() - tCommentArrowStart;
    assert.equal(commentArrowToks.length, 20000);
    assert.ok(commentArrowMs < 1000, `DEFECT-REV2-2: 20k '-->' comments took ${commentArrowMs.toFixed(1)}ms (expected < 1000ms)`);

    const tCommentBangStart = performance.now();
    const commentBangToks = tokenizeHtml("<!-- x --!>".repeat(20000));
    const commentBangMs = performance.now() - tCommentBangStart;
    assert.equal(commentBangToks.length, 20000);
    assert.ok(commentBangMs < 1000, `DEFECT-REV2-2: 20k '--!>' comments took ${commentBangMs.toFixed(1)}ms (expected < 1000ms)`);

    // PERF-1: O(L) CSS scanner (no polynomial ReDoS on escaped CSS ident runs in stylesheet or inline style attr)
    const rootPerf1 = path.join(tmpBase, "perf1-css-linear");
    await createMinimalBundleFixture(rootPerf1, {
      minModules: 15,
      stylesCss: "body { color: #fff; }\n/* ok */\n" + "\\61 ".repeat(10000) + " { display: block; }\n",
      extraBodyLines: [`  <div style="color: #fff; --x: ${"\\61 ".repeat(10000)};"></div>`],
    });
    const tPerf1Start = performance.now();
    const perf1Res = await buildStandaloneHtml({rootDir: rootPerf1, write: false});
    const perf1Ms = performance.now() - tPerf1Start;
    assert.equal(perf1Res.status, "STANDALONE_HTML_CHECK_PASS");
    assert.ok(perf1Ms < 1000, `PERF-1: CSS linear scan took ${perf1Ms.toFixed(1)}ms (expected < 1000ms)`);

    // PERF-2: O(L) stack unwind on adversarial deep HTML & foreign nesting
    for (const [slug, payload] of [
      ["perf2-svg-title-div", "<svg><title>".repeat(8000) + "</div>".repeat(8000)],
      ["perf2-deep-div-span", "<div>".repeat(20000) + "</span>".repeat(20000)],
      ["perf2-deep-svg-g-x", "<svg><x><div><svg>" + "<g>".repeat(20000) + "</x>".repeat(20000)],
    ]) {
      const tStart = performance.now();
      const toks = tokenizeHtml(payload);
      const elapsedMs = performance.now() - tStart;
      assert.ok(toks.length > 0);
      assert.ok(elapsedMs < 1000, `PERF-2 (${slug}): took ${elapsedMs.toFixed(1)}ms (expected < 1000ms)`);
    }

    // PERF-3: O(L) nested dynamic import() matchingClose precomputation
    const nestedDynSrc = 'import("./a.mjs", '.repeat(4000) + "0" + ")".repeat(4000) + ";";
    const tPerf3Start = performance.now();
    const nestedDynSpecs = findModuleSpecifiers(nestedDynSrc);
    const perf3Ms = performance.now() - tPerf3Start;
    assert.equal(nestedDynSpecs.length, 4000);
    assert.ok(perf3Ms < 1000, `PERF-3: 4k nested dynamic import() took ${perf3Ms.toFixed(1)}ms (expected < 1000ms)`);

    // PERF-4: O(L) single-pass forward <link> replacement cursor
    const rootPerf4 = path.join(tmpBase, "perf4-many-links");
    await createMinimalBundleFixture(rootPerf4, {
      minModules: 15,
      extraHeadLines: Array.from(
        {length: 300},
        () => '  <link rel="icon" type="image/svg+xml" href="/web/favicon.svg">',
      ),
    });
    const tPerf4Start = performance.now();
    const perf4Res = await buildStandaloneHtml({rootDir: rootPerf4, write: false});
    const perf4Ms = performance.now() - tPerf4Start;
    assert.equal(perf4Res.status, "STANDALONE_HTML_CHECK_PASS");
    assert.ok(perf4Ms < 1000, `PERF-4: 300 <link> inlining took ${perf4Ms.toFixed(1)}ms (expected < 1000ms)`);

    // ESM-1: ECMAScript §12.5 HashbangComment
    assert.deepEqual(
      findModuleSpecifiers("#!/sh\nimport './a.mjs';\n").map(t => t.value),
      ["./a.mjs"],
      "ESM-1: hashbang with slash must not enter regex state",
    );
    assert.deepEqual(
      findModuleSpecifiers('#!/usr/bin/env "node\nimport "./b.mjs";\n').map(t => t.value),
      ["./b.mjs"],
      "ESM-1: hashbang with quote must not enter string state",
    );

    // Verify strict public {type, value, start, end} token shape
    for (const tok of tokenizeModule('import "./dep.mjs"\nfor (const x of /a/.exec("a")) { class C { import(y) { return y; } } }\n')) {
      assert.deepEqual(Object.keys(tok), ["type", "value", "start", "end"]);
    }
  } finally {
    await rm(tmpBase, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
  }
});

test("build_far2127_standalone.mjs CLI (--check zero writes, --out, dist/FAR-2127-Standalone.html) & repo governance contracts pass", async () => {
  const tmpOutDir = await mkdtemp(path.join(os.tmpdir(), "far2127-cli-out-"));
  try {
    // --check with --out must perform ZERO disk writes & return deterministic SHA-256
    const neverCreated = path.join(tmpOutDir, "should-not-exist.html");
    const checkRun1 = spawnSync(
      process.execPath,
      ["tools/build_far2127_standalone.mjs", "--check", "--out", neverCreated],
      {cwd: ROOT, encoding: "utf8", windowsHide: true},
    );
    assert.equal(checkRun1.status, 0, checkRun1.stderr || checkRun1.stdout);
    assert.equal(existsSync(neverCreated), false, "--check must not create the output file");
    const checkJson1 = JSON.parse(checkRun1.stdout.trim());
    assert.equal(checkJson1.status, "STANDALONE_HTML_CHECK_PASS");
    assert.ok(checkJson1.modulesBundled >= 15, `expected >= 15 modules, got ${checkJson1.modulesBundled}`);

    const checkRun2 = spawnSync(
      process.execPath,
      ["tools/build_far2127_standalone.mjs", "--check"],
      {cwd: ROOT, encoding: "utf8", windowsHide: true},
    );
    assert.equal(checkRun2.status, 0, checkRun2.stderr || checkRun2.stdout);
    const checkJson2 = JSON.parse(checkRun2.stdout.trim());
    assert.equal(checkJson2.sha256, checkJson1.sha256);
    assert.equal(checkJson2.bytes, checkJson1.bytes);
    assert.equal(checkJson2.modulesBundled, checkJson1.modulesBundled);

    // Custom --out <path> and --out=<path>
    const customOut1 = path.join(tmpOutDir, "custom-1.html");
    const customRun1 = spawnSync(
      process.execPath,
      ["tools/build_far2127_standalone.mjs", "--out", customOut1],
      {cwd: ROOT, encoding: "utf8", windowsHide: true},
    );
    assert.equal(customRun1.status, 0, customRun1.stderr || customRun1.stdout);
    assert.equal(createHash("sha256").update(await readFile(customOut1)).digest("hex"), checkJson1.sha256);

    const customOut2 = path.join(tmpOutDir, "custom-2.html");
    const customRun2 = spawnSync(
      process.execPath,
      ["tools/build_far2127_standalone.mjs", `--out=${customOut2}`],
      {cwd: ROOT, encoding: "utf8", windowsHide: true},
    );
    assert.equal(customRun2.status, 0, customRun2.stderr || customRun2.stdout);
    assert.equal(createHash("sha256").update(await readFile(customOut2)).digest("hex"), checkJson1.sha256);

    // Unknown flag & missing --out value fail non-zero
    for (const badArgs of [["--invalid-flag"], ["--out"], ["--out="]]) {
      const badRun = spawnSync(
        process.execPath,
        ["tools/build_far2127_standalone.mjs", ...badArgs],
        {cwd: ROOT, encoding: "utf8", windowsHide: true},
      );
      assert.notEqual(badRun.status, 0, `expected non-zero exit for args: ${badArgs.join(" ")}`);
      assert.ok(badRun.stderr.trim().length > 0);
    }

    // SEC-7: CLI --out refuses to overwrite through an existing symlink
    const symTarget = path.join(tmpOutDir, "sentinel-target.txt");
    const symOut = path.join(tmpOutDir, "symlink-out.html");
    await writeFile(symTarget, "ORIGINAL_SENTINEL_CONTENT", "utf8");
    await symlink(symTarget, symOut);
    const symRun = spawnSync(
      process.execPath,
      ["tools/build_far2127_standalone.mjs", "--out", symOut],
      {cwd: ROOT, encoding: "utf8", windowsHide: true},
    );
    assert.notEqual(symRun.status, 0, "SEC-7: --out symlink target must fail non-zero");
    assert.match(symRun.stderr, /symlink or non-file/i);
    assert.equal(
      await readFile(symTarget, "utf8"),
      "ORIGINAL_SENTINEL_CONTENT",
      "SEC-7: symlink target file content must remain completely untouched",
    );

    // Inspect isolated CLI build output without writing/overwriting dist/FAR-2127-Standalone.html
    const buildJson = JSON.parse(customRun1.stdout.trim());
    assert.equal(buildJson.status, "STANDALONE_HTML_BUILT");
    assert.equal(buildJson.sha256, checkJson1.sha256);

    const htmlBytes = await readFile(customOut1);
    assert.equal(htmlBytes.length, buildJson.bytes);
    assert.equal(createHash("sha256").update(htmlBytes).digest("hex"), buildJson.sha256);

    const html = htmlBytes.toString("utf8");
    assert.match(html, /^<!doctype html>/i);
    assert.match(html, /<meta http-equiv="Content-Security-Policy" content="[^"]*connect-src 'none'[^"]*">/);
    assert.match(html, /<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml;base64,/);
    assert.match(html, /<style>[\s\S]*<\/style>/);
    assert.doesNotMatch(html, /(?:href|src)\s*=\s*["']\/(?:web|src)\//i);
    assert.doesNotMatch(html, /<(?:script|link)\b[^>]*(?:src|href)\s*=\s*["']https?:\/\//i);

    const importMapPos = html.indexOf("<script type=\"importmap\">");
    const firstModPos = html.indexOf("<script type=\"module\">");
    assert.ok(importMapPos !== -1 && firstModPos !== -1 && importMapPos < firstModPos);

    const importMapMatch = html.match(/<script type="importmap">([\s\S]*?)<\/script>/);
    assert.ok(importMapMatch, "Standalone HTML must include <script type=\"importmap\">");
    const importMap = JSON.parse(importMapMatch[1]);
    const entries = Object.entries(importMap.imports);
    assert.equal(entries.length, buildJson.modulesBundled);
    assert.ok(entries.length >= 15);

    for (const [spec, dataUrl] of entries) {
      assert.ok(spec.startsWith("far2127://"), `unexpected specifier key: ${spec}`);
      assert.match(
        dataUrl,
        /^data:text\/javascript;base64,[A-Za-z0-9+/=]+$/,
        `expected strict base64 JS data URL without charset param for ${spec}`,
      );
      const decoded = Buffer.from(dataUrl.slice("data:text/javascript;base64,".length), "base64").toString("utf8");
      for (const innerSpec of findModuleSpecifiers(decoded)) {
        assert.ok(
          innerSpec.value.startsWith("far2127://") && Object.hasOwn(importMap.imports, innerSpec.value),
          `unresolved specifier ${innerSpec.value} inside bundled ${spec}`,
        );
      }
    }

    // Programmatic API parity & default output path verification (zero writes to dist/)
    const defaultMemRes = await buildStandaloneHtml({
      rootDir: ROOT,
      write: false,
    });
    assert.equal(defaultMemRes.status, "STANDALONE_HTML_CHECK_PASS");
    assert.equal(defaultMemRes.output, "dist/FAR-2127-Standalone.html");
    assert.equal(defaultMemRes.sha256, buildJson.sha256);

    const memRes = await buildStandaloneHtml({
      rootDir: ROOT,
      outPath: path.join(tmpOutDir, "unused.html"),
      write: false,
    });
    assert.equal(memRes.status, "STANDALONE_HTML_CHECK_PASS");
    assert.equal(memRes.sha256, buildJson.sha256);
    assert.equal(existsSync(path.join(tmpOutDir, "unused.html")), false);

    // Repo governance, package.json, CI, README & public runtime asset audit
    const [pkg, ciYaml, readme, audit] = await Promise.all([
      readFile(path.join(ROOT, "package.json"), "utf8").then(JSON.parse),
      readFile(path.join(ROOT, ".github/workflows/ci.yml"), "utf8"),
      readFile(path.join(ROOT, "README.md"), "utf8"),
      auditPublicRuntimeAssets(ROOT),
    ]);
    assert.equal(Object.keys(pkg.dependencies ?? {}).length, 0);
    assert.equal(pkg.scripts["build:standalone:far2127"], "node tools/build_far2127_standalone.mjs");
    assert.equal(pkg.scripts["test:e2e:far2127"], "node tools/run_far2127_e2e.mjs --tier=all");
    assert.match(ciYaml, /build_far2127_standalone\.mjs\s+--check/);
    assert.match(ciYaml, /build_far2127_standalone\.mjs(?!\s+--check)/);
    assert.match(ciYaml, /test:e2e:far2127/);
    assert.match(readme, /FURUNO FAR-2127/i);
    assert.match(readme, /Chay-FAR2127\.bat/);
    assert.match(readme, /build:standalone:far2127/);
    assert.match(readme, /\/far2127\b/);
    assert.equal(audit.status, "PASS");
  } finally {
    await rm(tmpOutDir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
  }
});

test("Real Headless Chrome loads file:///.../dist/FAR-2127-Standalone.html offline with zero errors and passes full SXGA, RCU-014/015, Focus/RM, EN/VI, D15 & Replay flow", {timeout: 60000}, async t => {
  const browserBin = requireChromiumOrSkip(t, "headless file:// CDP verification");
  if (!browserBin) return;

  const distPath = path.join(ROOT, "dist", "FAR-2127-Standalone.html");
  let tmpBuildDir = null;
  let targetHtmlPath = distPath;
  try {
    if (!existsSync(distPath)) {
      tmpBuildDir = await mkdtemp(path.join(os.tmpdir(), "far2127-standalone-file-"));
      targetHtmlPath = path.join(tmpBuildDir, "FAR-2127-Standalone.html");
      await buildStandaloneHtml({rootDir: ROOT, outPath: targetHtmlPath, write: true});
    }

    const fileUrl = pathToFileURL(targetHtmlPath).href;
    const run = await runHeadlessFar2127Scenario(fileUrl, browserBin, {checkNetwork: true, allowedOrigin: null});
    assertChromeFar2127Run(run, "file:", "file:// FAR-2127 standalone");
  } finally {
    if (tmpBuildDir) {
      await rm(tmpBuildDir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
    }
  }
});

test("Real Headless Chrome loads live http://127.0.0.1:<ephemeral>/far2127 with zero HTTP/network/console errors and passes full radar UI & Replay flow", {timeout: 60000}, async t => {
  const browserBin = requireChromiumOrSkip(t, "headless /far2127 CDP verification");
  if (!browserBin) return;

  const srv = await startLocalServer();
  try {
    const run = await runHeadlessFar2127Scenario(`${srv.origin}/far2127`, browserBin, {
      checkNetwork: true,
      allowedOrigin: srv.origin,
    });
    assertChromeFar2127Run(run, "http:", "http://localhost/far2127");
  } finally {
    await srv.close();
  }
});

async function runHeadlessBoundaryRegressions(origin, browserBin) {
  const userDataDir = await mkdtemp(path.join(resolveShortCdpTempRoot(), "far2127-breg-"));
  const chrome = spawn(
    browserBin,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-extensions",
      "--disable-background-networking",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    {
      env: sanitizeChromeEnv(process.env),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );

  let ws = null;
  let activeLoadTimer = null;
  let onChromeExit = null;
  try {
    const wsBrowserUrl = await new Promise((resolve, reject) => {
      let stderr = "";
      const timer = setTimeout(() => {
        chrome.stderr.off("data", onData);
        chrome.off("exit", onEarlyExit);
        reject(new Error(`Timed out waiting for DevTools WebSocket:\n${stderr}`));
      }, 15000);
      const onData = chunk => {
        stderr += chunk.toString();
        const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match) {
          clearTimeout(timer);
          chrome.stderr.off("data", onData);
          chrome.off("exit", onEarlyExit);
          resolve(match[1]);
        }
      };
      const onEarlyExit = code => {
        clearTimeout(timer);
        chrome.stderr.off("data", onData);
        reject(new Error(`Browser exited early (${code}):\n${stderr}`));
      };
      chrome.stderr.on("data", onData);
      chrome.once("exit", onEarlyExit);
    });

    const debugPort = new URL(wsBrowserUrl).port;
    const targets = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then(r => r.json());
    const pageTarget = targets.find(t => t.type === "page");
    assert.ok(pageTarget?.webSocketDebuggerUrl, "Expected CDP page target");

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const onOpen = () => {
        ws.removeEventListener("error", onErr);
        resolve();
      };
      const onErr = err => {
        ws.removeEventListener("open", onOpen);
        reject(err instanceof Error ? err : new Error("CDP WebSocket failed to connect"));
      };
      ws.addEventListener("open", onOpen, {once: true});
      ws.addEventListener("error", onErr, {once: true});
    });

    let nextId = 1;
    const pending = new Map();
    const consoleErrors = [];
    const pageErrors = [];
    const logErrors = [];
    const networkErrors = [];
    const externalNetworkRequests = [];
    let onNextLoadFired = null;
    let rejectActiveLoad = null;

    const clearLoadTimer = () => {
      if (activeLoadTimer !== null) {
        clearTimeout(activeLoadTimer);
        activeLoadTimer = null;
      }
    };

    const failInFlight = reason => {
      const err = reason instanceof Error ? reason : new Error(String(reason));
      clearLoadTimer();
      const rej = rejectActiveLoad;
      rejectActiveLoad = null;
      onNextLoadFired = null;
      rej?.(err);
      for (const [, entry] of pending) {
        entry.reject(err);
      }
      pending.clear();
    };

    onChromeExit = (code, signal) => {
      failInFlight(`Headless browser exited unexpectedly (code=${code}, signal=${signal})`);
    };
    chrome.once("exit", onChromeExit);
    ws.addEventListener("close", () => failInFlight("CDP WebSocket closed while commands were in flight"));
    ws.addEventListener("error", () => failInFlight("CDP WebSocket error while commands were in flight"));

    ws.onmessage = event => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(JSON.stringify(msg.error)));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params?.exceptionDetails;
        pageErrors.push(d?.exception?.description || d?.text || JSON.stringify(d));
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        consoleErrors.push((msg.params.args ?? []).map(a => a.value ?? a.description ?? "").join(" "));
      } else if (msg.method === "Log.entryAdded" && msg.params?.entry?.level === "error") {
        logErrors.push(`${msg.params.entry.source}: ${msg.params.entry.text}`);
      } else if (msg.method === "Network.requestWillBeSent") {
        const reqUrl = String(msg.params?.request?.url ?? "");
        const allowed =
          reqUrl.startsWith("data:") ||
          reqUrl.startsWith("blob:") ||
          reqUrl.startsWith("about:") ||
          reqUrl.startsWith(origin);
        if (!allowed) externalNetworkRequests.push(reqUrl);
      } else if (msg.method === "Network.loadingFailed" && !msg.params?.canceled) {
        networkErrors.push(`loadingFailed: ${msg.params?.errorText ?? "unknown"} (${msg.params?.type ?? ""})`);
      } else if (msg.method === "Network.responseReceived" && (msg.params?.response?.status ?? 0) >= 400) {
        networkErrors.push(`HTTP ${msg.params.response.status}: ${msg.params.response.url}`);
      } else if (msg.method === "Page.loadEventFired") {
        const cb = onNextLoadFired;
        onNextLoadFired = null;
        rejectActiveLoad = null;
        clearLoadTimer();
        cb?.();
      }
    };

    const send = (method, params = {}) => {
      if (ws.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error(`Cannot send CDP ${method}: WebSocket is not open`));
      }
      const id = nextId++;
      ws.send(JSON.stringify({id, method, params}));
      return new Promise((resolve, reject) => pending.set(id, {resolve, reject}));
    };

    const evalJs = async expression => {
      const res = await send("Runtime.evaluate", {
        returnByValue: true,
        awaitPromise: true,
        expression,
      });
      if (res.exceptionDetails) {
        throw new Error(`CDP evaluation threw: ${JSON.stringify(res.exceptionDetails)}`);
      }
      return res.result?.value;
    };

    const loadAppPage = async () => {
      const loaded = new Promise((resolve, reject) => {
        onNextLoadFired = resolve;
        rejectActiveLoad = reject;
        activeLoadTimer = setTimeout(() => {
          onNextLoadFired = null;
          rejectActiveLoad = null;
          activeLoadTimer = null;
          reject(new Error(`Timed out waiting for loadEventFired on ${origin}/far2127`));
        }, 15000);
      });
      await send("Page.navigate", {url: `${origin}/far2127`});
      await loaded;
      await evalJs(`(async () => {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          if (document.querySelector(".training-panel")?.dataset.d15TabsReady === "true") break;
          await new Promise(r => setTimeout(r, 25));
        }
        if (document.querySelector(".training-panel")?.dataset.d15TabsReady !== "true") {
          throw new Error("FAR-2127 app did not finish booting");
        }
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      })()`);
    };

    await send("Page.enable");
    await send("Runtime.enable");
    await send("Log.enable");
    await send("Network.enable");
    await send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 960,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const cheatPayload = encodeFar2127Settings({
      gain: 65,
      acSea: 45,
      acRain: 30,
      picturePreset: "PICTURE 2",
      ir: "2",
      language: "vi",
    });
    const langOnlyPayload = encodeFar2127Settings({language: "en"});

    // Scenario 1 (DEFECT-REV2-1): Pre-seeded localStorage operational settings MUST fail closed with WRONG_TRAINING_CONTEXT
    await loadAppPage();
    await evalJs(`(() => {
      window.localStorage.setItem(${JSON.stringify(FAR2127_SETTINGS_STORAGE_KEY)}, ${JSON.stringify(cheatPayload)});
    })()`);
    await loadAppPage();
    const rev2_1 = await evalJs(`(async () => {
      const byId = id => document.getElementById(id);
      const nextFrames = (n = 2) => new Promise(r => {
        const step = rem => (rem <= 0 ? r() : requestAnimationFrame(() => step(rem - 1)));
        step(n);
      });
      const powerInit = byId("lcd").dataset.powerState;
      byId("btn-power").click();
      byId("btn-skip-warmup").click();
      byId("btn-stby-tx").click();
      document.querySelector('button[data-step-control="gain"][data-step="1"]').click();
      byId("d15-tab-lessons").click();
      const sel = byId("lesson-select");
      sel.value = "FAR2127-LEARN-02";
      sel.dispatchEvent(new Event("change", {bubbles: true}));
      byId("btn-grade-lesson").click();
      await nextFrames(1);
      return {
        powerInit,
        state: byId("lesson-result").dataset.state ?? "",
        text: byId("lesson-result").textContent?.trim() ?? "",
      };
    })()`);

    // Scenario 1b: Reload with same operational localStorage + OFF-state #btn-lang-toggle MUST STILL fail closed with WRONG_TRAINING_CONTEXT
    await loadAppPage();
    const rev2_1_withOffLangToggle = await evalJs(`(async () => {
      const byId = id => document.getElementById(id);
      byId("btn-lang-toggle").click();
      const langAfterOffToggle = document.documentElement.lang;
      byId("btn-power").click();
      byId("btn-skip-warmup").click();
      byId("btn-stby-tx").click();
      document.querySelector('button[data-step-control="gain"][data-step="1"]').click();
      byId("d15-tab-lessons").click();
      const sel = byId("lesson-select");
      sel.value = "FAR2127-LEARN-02";
      sel.dispatchEvent(new Event("change", {bubbles: true}));
      byId("btn-grade-lesson").click();
      return {
        langAfterOffToggle,
        state: byId("lesson-result").dataset.state ?? "",
        text: byId("lesson-result").textContent?.trim() ?? "",
      };
    })()`);

    // Scenario 1c: Language-only localStorage ({ language: "en" }) MUST preserve clean sessionBootBoundary
    await evalJs(`(() => {
      window.localStorage.setItem(${JSON.stringify(FAR2127_SETTINGS_STORAGE_KEY)}, ${JSON.stringify(langOnlyPayload)});
    })()`);
    await loadAppPage();
    const rev2_1_langOnly = await evalJs(`(async () => {
      const byId = id => document.getElementById(id);
      const keypadBtn = d => document.querySelector('button[data-control="keypad"][data-key="' + d + '"]');
      const bootLang = document.documentElement.lang;
      byId("btn-power").click();
      byId("btn-skip-warmup").click();
      byId("btn-stby-tx").click();
      byId("btn-range-minus").click();
      byId("btn-menu").click();
      keypadBtn("1").click();
      keypadBtn("9").click();
      byId("pad-down").click();
      byId("btn-enter-mark").click();
      byId("btn-menu").click();
      keypadBtn("2").click();
      keypadBtn("2").click();
      byId("d15-tab-lessons").click();
      byId("lesson-select").value = "FAR2127-LEARN-01";
      byId("lesson-select").dispatchEvent(new Event("change", {bubbles: true}));
      byId("btn-grade-lesson").click();
      window.localStorage.removeItem(${JSON.stringify(FAR2127_SETTINGS_STORAGE_KEY)});
      return {
        bootLang,
        state: byId("lesson-result").dataset.state ?? "",
        text: byId("lesson-result").textContent?.trim() ?? "",
      };
    })()`);

    // Scenario 2 (DEFECT-REV2-2 / DEFECT-CHAL1-2): Fresh clean load, idle 1300ms while OFF + toggle #chk-fast-warmup + OFF-state #btn-lang-toggle -> authentic LEARN-01 PASS
    await loadAppPage();
    const rev2_2 = await evalJs(`(async () => {
      const byId = id => document.getElementById(id);
      const keypadBtn = d => document.querySelector('button[data-control="keypad"][data-key="' + d + '"]');
      await new Promise(r => setTimeout(r, 1300));
      const eventsAfterIdle = Number(byId("stat-events").textContent?.trim() ?? "0");
      const powerBeforeToggle = byId("lcd").dataset.powerState ?? "";
      byId("chk-fast-warmup").click();
      byId("chk-fast-warmup").click();
      byId("btn-lang-toggle").click();
      const langAfterToggle = document.documentElement.lang;

      byId("btn-power").click();
      byId("btn-skip-warmup").click();
      byId("btn-stby-tx").click();
      byId("btn-range-minus").click();
      byId("btn-menu").click();
      keypadBtn("1").click();
      keypadBtn("9").click();
      byId("pad-down").click();
      byId("btn-enter-mark").click();
      byId("btn-menu").click();
      keypadBtn("2").click();
      keypadBtn("2").click();

      byId("d15-tab-lessons").click();
      byId("lesson-select").value = "FAR2127-LEARN-01";
      byId("lesson-select").dispatchEvent(new Event("change", {bubbles: true}));
      byId("btn-grade-lesson").click();
      const gradeState = byId("lesson-result").dataset.state ?? "";
      const gradeText = byId("lesson-result").textContent?.trim() ?? "";

      byId("d15-tab-session").click();
      byId("btn-verify-replay").click();
      return {
        eventsAfterIdle,
        powerBeforeToggle,
        langAfterToggle,
        gradeState,
        gradeText,
        replayState: byId("replay-status").dataset.state ?? "",
        replayText: byId("replay-status").textContent?.trim() ?? "",
      };
    })()`);

    // Scenario 3 (DEFECT-CHAL1-3): Fresh clean load (vi) -> #btn-start-lesson -> wait 1100ms -> OFF-state #btn-lang-toggle -> boot -> Menu 7 Item 6 Toggle 1 + LEARN-01 PASS
    await loadAppPage();
    const chal1_3 = await evalJs(`(async () => {
      const byId = id => document.getElementById(id);
      const keypadBtn = d => document.querySelector('button[data-control="keypad"][data-key="' + d + '"]');
      const nextFrames = (n = 2) => new Promise(r => {
        const step = rem => (rem <= 0 ? r() : requestAnimationFrame(() => step(rem - 1)));
        step(n);
      });
      const hashFullCanvas = () => {
        const canvas = byId("ppi-canvas");
        const ctx = canvas.getContext("2d", {willReadFrequently: true});
        const img = ctx.getImageData(0, 0, 1280, 1024).data;
        let h = 2166136261 >>> 0;
        for (let y = 0; y < 1024; y += 2) {
          for (let x = 0; x < 1280; x += 2) {
            const idx = (y * 1280 + x) * 4;
            h ^= img[idx]; h = Math.imul(h, 16777619) >>> 0;
            h ^= img[idx + 1]; h = Math.imul(h, 16777619) >>> 0;
            h ^= img[idx + 2]; h = Math.imul(h, 16777619) >>> 0;
          }
        }
        return h.toString(16).padStart(8, "0");
      };

      byId("d15-tab-lessons").click();
      byId("lesson-select").value = "FAR2127-LEARN-01";
      byId("lesson-select").dispatchEvent(new Event("change", {bubbles: true}));
      byId("btn-start-lesson").click();
      await new Promise(r => setTimeout(r, 1100));
      const eventsBeforeToggle = Number(byId("stat-events").textContent?.trim() ?? "0");
      byId("btn-lang-toggle").click();
      const langAfterOffToggle = document.documentElement.lang;
      const tabAfterOffToggle = byId("d15-tab-session").textContent?.trim() ?? "";

      byId("btn-power").click();
      byId("btn-skip-warmup").click();
      byId("btn-stby-tx").click();
      byId("d15-tab-session").click();
      byId("btn-pause").click();
      await nextFrames(2);

      byId("btn-menu").click();
      keypadBtn("7").click();
      await nextFrames(2);
      const menu7Initial = {
        lang: document.documentElement.lang,
        sessionTab: byId("d15-tab-session").textContent?.trim() ?? "",
        menuOpen: byId("lcd").dataset.menuOpen ?? "",
        canvasHash: hashFullCanvas(),
      };

      keypadBtn("6").click();
      byId("pad-down").click();
      byId("btn-enter-mark").click();
      await nextFrames(2);
      const afterToggle1 = {
        lang: document.documentElement.lang,
        sessionTab: byId("d15-tab-session").textContent?.trim() ?? "",
        canvasHash: hashFullCanvas(),
      };

      // Close Menu 7 and complete FAR2127-LEARN-01 authentically to confirm lessonAttempt stayed clean
      byId("btn-menu").click();
      byId("btn-range-minus").click();
      byId("btn-menu").click();
      keypadBtn("1").click();
      keypadBtn("9").click();
      byId("pad-down").click();
      byId("btn-enter-mark").click();
      byId("btn-menu").click();
      keypadBtn("2").click();
      keypadBtn("2").click();
      byId("d15-tab-lessons").click();
      byId("btn-grade-lesson").click();
      return {
        eventsBeforeToggle,
        langAfterOffToggle,
        tabAfterOffToggle,
        menu7Initial,
        afterToggle1,
        gradeState: byId("lesson-result").dataset.state ?? "",
        gradeText: byId("lesson-result").textContent?.trim() ?? "",
      };
    })()`);

    // Scenario 4: Clean boot -> #btn-import-settings cheat while OFF -> #btn-lang-toggle while OFF -> MUST still catch WRONG_TRAINING_CONTEXT
    await loadAppPage();
    const importLaunderCheck = await evalJs(`(async () => {
      const byId = id => document.getElementById(id);
      byId("settings-json-io").value = ${JSON.stringify(cheatPayload)};
      byId("btn-import-settings").click();
      const importStatus = byId("settings-status").dataset.state ?? "";
      byId("btn-lang-toggle").click();
      byId("btn-power").click();
      byId("btn-skip-warmup").click();
      byId("btn-stby-tx").click();
      document.querySelector('button[data-step-control="gain"][data-step="1"]').click();
      byId("d15-tab-lessons").click();
      byId("lesson-select").value = "FAR2127-LEARN-02";
      byId("lesson-select").dispatchEvent(new Event("change", {bubbles: true}));
      byId("btn-grade-lesson").click();
      return {
        importStatus,
        state: byId("lesson-result").dataset.state ?? "",
        text: byId("lesson-result").textContent?.trim() ?? "",
      };
    })()`);

    // Scenario 5: Power ON -> Power OFF (3s hold) -> #btn-lang-toggle while OFF -> Power ON -> complete LEARN-01 -> NO false WRONG_TRAINING_CONTEXT
    await loadAppPage();
    const powerBtnCenter = await evalJs(`(() => {
      document.getElementById("btn-power").click();
      document.getElementById("btn-skip-warmup").click();
      const powerEl = document.getElementById("btn-power");
      powerEl.scrollIntoView({block: "center"});
      const rect = powerEl.getBoundingClientRect();
      return {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2};
    })()`);
    await send("Input.dispatchMouseEvent", {type: "mouseMoved", x: powerBtnCenter.x, y: powerBtnCenter.y});
    await send("Input.dispatchMouseEvent", {
      type: "mousePressed", x: powerBtnCenter.x, y: powerBtnCenter.y, button: "left", buttons: 1, clickCount: 1,
    });
    await sleep(3350);
    await send("Input.dispatchMouseEvent", {
      type: "mouseReleased", x: powerBtnCenter.x, y: powerBtnCenter.y, button: "left", buttons: 0, clickCount: 1,
    });
    const powerCycleCheck = await evalJs(`(async () => {
      const byId = id => document.getElementById(id);
      const keypadBtn = d => document.querySelector('button[data-control="keypad"][data-key="' + d + '"]');
      const powerAfterHold = byId("lcd").dataset.powerState ?? "";
      byId("btn-lang-toggle").click();
      byId("btn-power").click();
      byId("btn-skip-warmup").click();
      byId("btn-stby-tx").click();
      byId("btn-range-minus").click();
      byId("btn-menu").click();
      keypadBtn("1").click();
      keypadBtn("9").click();
      byId("pad-down").click();
      byId("btn-enter-mark").click();
      byId("btn-menu").click();
      keypadBtn("2").click();
      keypadBtn("2").click();
      byId("d15-tab-lessons").click();
      byId("lesson-select").value = "FAR2127-LEARN-01";
      byId("lesson-select").dispatchEvent(new Event("change", {bubbles: true}));
      byId("btn-grade-lesson").click();
      return {
        powerAfterHold,
        state: byId("lesson-result").dataset.state ?? "",
        text: byId("lesson-result").textContent?.trim() ?? "",
      };
    })()`);

    return {
      rev2_1,
      rev2_1_withOffLangToggle,
      rev2_1_langOnly,
      rev2_2,
      chal1_3,
      importLaunderCheck,
      powerCycleCheck,
      consoleErrors,
      pageErrors,
      logErrors,
      networkErrors,
      externalNetworkRequests,
    };
  } finally {
    if (activeLoadTimer !== null) {
      clearTimeout(activeLoadTimer);
      activeLoadTimer = null;
    }
    if (onChromeExit) {
      chrome.off("exit", onChromeExit);
      onChromeExit = null;
    }
    await closeChromeAndCleanProfile(chrome, ws, userDataDir);
  }
}

test("Real Headless Chrome verifies Iter 6 boundary regressions (localStorage boot-restore anti-cheat, idle+fastWarmup OFF-state lang toggle, post-start-lesson Menu 7 Toggle 1)", {timeout: 60000}, async t => {
  const browserBin = requireChromiumOrSkip(t, "headless Iter 6 boundary CDP verification");
  if (!browserBin) return;

  const srv = await startLocalServer();
  try {
    const res = await runHeadlessBoundaryRegressions(srv.origin, browserBin);

    assert.deepEqual(res.pageErrors, [], `unexpected page errors: ${res.pageErrors.join("; ")}`);
    assert.deepEqual(res.consoleErrors, [], `unexpected console errors: ${res.consoleErrors.join("; ")}`);
    assert.deepEqual(res.logErrors, [], `unexpected log errors: ${res.logErrors.join("; ")}`);
    assert.deepEqual(res.networkErrors, [], `unexpected network errors: ${res.networkErrors.join("; ")}`);
    assert.deepEqual(res.externalNetworkRequests, [], `unexpected external requests: ${res.externalNetworkRequests.join("; ")}`);

    // 1. DEFECT-REV2-1: localStorage boot-restore operational settings MUST fail closed with WRONG_TRAINING_CONTEXT
    assert.equal(res.rev2_1.powerInit, "off");
    assert.equal(res.rev2_1.state, "fail", `DEFECT-REV2-1: expected fail, got ${JSON.stringify(res.rev2_1)}`);
    assert.match(res.rev2_1.text, /WRONG_TRAINING_CONTEXT/, `DEFECT-REV2-1: expected WRONG_TRAINING_CONTEXT, got ${res.rev2_1.text}`);

    assert.equal(res.rev2_1_withOffLangToggle.langAfterOffToggle, "en");
    assert.equal(res.rev2_1_withOffLangToggle.state, "fail");
    assert.match(res.rev2_1_withOffLangToggle.text, /WRONG_TRAINING_CONTEXT/);

    assert.equal(res.rev2_1_langOnly.bootLang, "en");
    assert.equal(res.rev2_1_langOnly.state, "pass", `language-only localStorage restore must stay clean: ${res.rev2_1_langOnly.text}`);
    assert.match(res.rev2_1_langOnly.text, /PASSED \(REPLAY VERIFIED\)/);

    // 2. DEFECT-REV2-2 / DEFECT-CHAL1-2: Idle >1.2s + #chk-fast-warmup + OFF-state #btn-lang-toggle -> authentic LEARN-01 PASS
    assert.ok(res.rev2_2.eventsAfterIdle >= 3, `Expected >= 3 events after 1300ms idle tick, got ${res.rev2_2.eventsAfterIdle}`);
    assert.equal(res.rev2_2.powerBeforeToggle, "off");
    assert.equal(res.rev2_2.langAfterToggle, "en");
    assert.equal(res.rev2_2.gradeState, "pass", `DEFECT-REV2-2: expected pass, got ${res.rev2_2.gradeText}`);
    assert.match(res.rev2_2.gradeText, /PASSED \(REPLAY VERIFIED\)/);
    assert.doesNotMatch(res.rev2_2.gradeText, /WRONG_TRAINING_CONTEXT/);
    assert.equal(res.rev2_2.replayState, "ok");
    assert.match(res.rev2_2.replayText, /REPLAY PASS/i);

    // 3. DEFECT-CHAL1-3: #btn-start-lesson -> wait 1100ms -> OFF-state #btn-lang-toggle -> Menu 7 Item 6 Toggle 1 + LEARN-01 PASS
    assert.ok(res.chal1_3.eventsBeforeToggle >= 3, `Expected >= 3 events after 1100ms idle post-start-lesson, got ${res.chal1_3.eventsBeforeToggle}`);
    assert.equal(res.chal1_3.langAfterOffToggle, "en");
    assert.equal(res.chal1_3.tabAfterOffToggle, "Session");
    assert.equal(res.chal1_3.menu7Initial.menuOpen, "true");
    assert.equal(res.chal1_3.menu7Initial.lang, "en");
    assert.equal(
      res.chal1_3.afterToggle1.lang,
      "vi",
      `DEFECT-CHAL1-3: Menu 7 Item 6 Toggle 1 after #btn-start-lesson + OFF #btn-lang-toggle must immediately flip back to "vi"`,
    );
    assert.equal(res.chal1_3.afterToggle1.sessionTab, "Phiên");
    assert.notEqual(
      res.chal1_3.afterToggle1.canvasHash,
      res.chal1_3.menu7Initial.canvasHash,
      "DEFECT-CHAL1-3: Menu 7 Item 6 Toggle 1 must immediately update MU-201CR canvas hash",
    );
    assert.equal(res.chal1_3.gradeState, "pass", `DEFECT-CHAL1-3: honest completion must pass, got ${res.chal1_3.gradeText}`);
    assert.match(res.chal1_3.gradeText, /REPLAY VERIFIED/);
    assert.doesNotMatch(res.chal1_3.gradeText, /WRONG_TRAINING_CONTEXT/);

    // 4. Clean boot -> #btn-import-settings cheat while OFF -> #btn-lang-toggle while OFF -> STILL caught
    assert.equal(res.importLaunderCheck.importStatus, "ok");
    assert.equal(res.importLaunderCheck.state, "fail");
    assert.match(res.importLaunderCheck.text, /WRONG_TRAINING_CONTEXT/);

    // 5. Power ON -> Power OFF (3s hold) -> #btn-lang-toggle while OFF -> Power ON -> LEARN-01 -> NO false WRONG_TRAINING_CONTEXT
    assert.equal(res.powerCycleCheck.powerAfterHold, "off");
    assert.equal(res.powerCycleCheck.state, "pass", `Power-cycle OFF #btn-lang-toggle must not trigger false WRONG_TRAINING_CONTEXT: ${res.powerCycleCheck.text}`);
    assert.match(res.powerCycleCheck.text, /PASSED \(REPLAY VERIFIED\)/);
    assert.doesNotMatch(res.powerCycleCheck.text, /WRONG_TRAINING_CONTEXT/);
  } finally {
    await srv.close();
  }
});
