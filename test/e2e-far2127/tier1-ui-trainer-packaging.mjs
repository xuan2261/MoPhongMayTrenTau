/**
 * Tier 1 Opaque-Box E2E Suite 7: Bilingual i18n, Shared UI Controls, SXGA HTML/CSS/Renderer,
 * 5-Tab D15 Instructor Platform, 4 Scenarios, 8 Graded Lessons, Settings/Replay Codec,
 * Ephemeral Loopback HTTP /far2127, Standalone Offline Bundler, Launcher, Register & CI.
 * Covers T1-183..T1-200 (18 tests: F36:6, F37:6, F38:6).
 * STRICT OPAQUE-BOX: ZERO top-level imports of src/devices/far2127/*, web/far2127/*,
 * tools/build_far2127_standalone.mjs, or tools/verify_public_runtime_assets.mjs.
 */
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {builtinModules} from "node:module";
import os from "node:os";
import path from "node:path";
import {withLoopbackServer} from "./helpers/loopback-server.mjs";
import {
  REPO_ROOT,
  loadAdapter,
  loadBundler,
  loadFarModule,
  loadI18n,
  loadLessons,
  loadModel,
  loadPpiRenderer,
  loadScenarios,
  loadSpec,
  readWorkspaceJson,
  readWorkspaceText,
  requireWorkspaceFile,
} from "./helpers/module-loader.mjs";
import {
  DEFAULT_BRIDGE_WORLD_SCENARIO,
  advanceMaritimeWorld,
  assertCanonicalJsonValue,
  assertDeepFrozen,
  createFarBridgeDriver,
  createFarSingleDriver,
  fingerprint,
  getAisInfo,
  getLanguage,
  getPowerMode,
  getPresentationInfo,
  getRangeInfo,
  initialMaritimeWorldState,
  projectMaritimeSensorBus,
  stableSerialize,
} from "./helpers/session-driver.mjs";
import {
  EXPECTED_FAR2127_LESSON_IDS,
  EXPECTED_FAR2127_SCENARIO_IDS,
  computeEncounterKinematics,
  normalizeDeg360,
} from "./helpers/signal-oracle.mjs";

export const TIER = 1;
export const SUITE = "tier1-ui-trainer-packaging";

function bootToTx(drv, {useSkipWarmup = false} = {}) {
  if (useSkipWarmup) {
    drv.fixture("skipWarmup", true);
    drv.holdPress("power", 150);
    if (getPowerMode(drv) === "warmup") {
      drv.tick(1);
    }
    if (getPowerMode(drv) !== "transmit") {
      drv.press("stby_tx");
    }
  } else {
    drv.powerOnToTransmit({fastWarmup: true});
  }
  assert.equal(getPowerMode(drv), "transmit", "FAR-2127 must reach transmit mode");
}

function unwrapSettingsObject(decoded) {
  if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
    if (decoded.settings && typeof decoded.settings === "object" && !Array.isArray(decoded.settings)) {
      return decoded.settings;
    }
    return decoded;
  }
  assert.fail(`decodeFar2127Settings must return a plain settings object, got ${typeof decoded}`);
}

function patchSettingsSafe(drv, model, mutator, id = drv.targetId) {
  const encoded = model.encodeFar2127Settings(drv.state(id));
  const decoded = model.decodeFar2127Settings(encoded);
  const isEnvelope = typeof encoded === "string"
    || (encoded && typeof encoded === "object" && (Object.hasOwn(encoded, "contentFingerprint") || Object.hasOwn(encoded, "schemaVersion")));
  const draft = structuredClone(decoded);
  const target = unwrapSettingsObject(draft);
  const keys = Object.keys(target).sort();
  mutator(target, keys, draft);
  let restoredPayload;
  if (isEnvelope) {
    let directOk = false;
    try {
      restoredPayload = model.decodeFar2127Settings(draft);
      directOk = true;
    } catch {
      // Envelope codecs with integrity fingerprints require re-encoding from a state proxy
    }
    if (!directOk) {
      const stateProxy = structuredClone(drv.state(id));
      if (stateProxy && typeof stateProxy.settings === "object" && stateProxy.settings !== null && !Array.isArray(stateProxy.settings)) {
        Object.assign(stateProxy.settings, target);
      } else {
        Object.assign(stateProxy, target);
      }
      const reEncoded = model.encodeFar2127Settings(stateProxy);
      restoredPayload = model.decodeFar2127Settings(reEncoded);
    }
  } else {
    restoredPayload = model.decodeFar2127Settings(draft);
  }
  return drv.restoreSettings(unwrapSettingsObject(restoredPayload), id);
}

function findMatchingKey(obj, patterns) {
  if (!obj || typeof obj !== "object") return null;
  const keys = Object.keys(obj);
  for (const pat of patterns) {
    const hit = keys.find(k => (pat instanceof RegExp ? pat.test(k) : k === pat));
    if (hit) return hit;
  }
  return null;
}

function setSettingByCandidates(target, flatPatterns, nestedPaths, value, label) {
  const flatKey = findMatchingKey(target, flatPatterns);
  if (flatKey) {
    target[flatKey] = typeof value === "function" ? value(target[flatKey], flatKey, target) : value;
    return flatKey;
  }
  for (const [parentPats, childPats] of nestedPaths) {
    const pKey = findMatchingKey(target, parentPats);
    if (pKey && target[pKey] && typeof target[pKey] === "object" && !Array.isArray(target[pKey])) {
      const cKey = findMatchingKey(target[pKey], childPats);
      if (cKey) {
        target[pKey][cKey] = typeof value === "function" ? value(target[pKey][cKey], `${pKey}.${cKey}`, target[pKey]) : value;
        return `${pKey}.${cKey}`;
      }
    }
  }
  assert.fail(`Required setting key for ${label} not found in encoded settings keys: [${Object.keys(target).sort().join(", ")}]`);
}

function trySetSettingByCandidates(target, flatPatterns, nestedPaths, value) {
  const flatKey = findMatchingKey(target, flatPatterns);
  if (flatKey) {
    target[flatKey] = typeof value === "function" ? value(target[flatKey], flatKey, target) : value;
    return true;
  }
  for (const [parentPats, childPats] of nestedPaths) {
    const pKey = findMatchingKey(target, parentPats);
    if (pKey && target[pKey] && typeof target[pKey] === "object" && !Array.isArray(target[pKey])) {
      const cKey = findMatchingKey(target[pKey], childPats);
      if (cKey) {
        target[pKey][cKey] = typeof value === "function" ? value(target[pKey][cKey], `${pKey}.${cKey}`, target[pKey]) : value;
        return true;
      }
    }
  }
  return false;
}

const STICKY_IDENT_RE =
  /(?:[A-Za-z_$\u0080-\uffff]|\\u(?:\{[0-9a-fA-F]+\}|[0-9a-fA-F]{4}))(?:[A-Za-z0-9_$\u0080-\uffff]|\\u(?:\{[0-9a-fA-F]+\}|[0-9a-fA-F]{4}))*/y;
const GLOBAL_IDENT_RE =
  /(?:[A-Za-z_$\u0080-\uffff]|\\u(?:\{[0-9a-fA-F]+\}|[0-9a-fA-F]{4}))(?:[A-Za-z0-9_$\u0080-\uffff]|\\u(?:\{[0-9a-fA-F]+\}|[0-9a-fA-F]{4}))*/g;

const NODE_BUILTIN_SET = new Set(builtinModules.map(m => m.replace(/^node:/, "")));

const ALWAYS_BANNED_IDENTS = new Map([
  ["innerHTML", "innerHTML/outerHTML/insertAdjacentHTML"],
  ["outerHTML", "innerHTML/outerHTML/insertAdjacentHTML"],
  ["insertAdjacentHTML", "innerHTML/outerHTML/insertAdjacentHTML"],
  ["fetch", "network I/O API"],
  ["XMLHttpRequest", "network I/O API"],
  ["WebSocket", "network I/O API"],
  ["EventSource", "network I/O API"],
  ["eval", "eval("],
  ["Function", "new Function"],
]);

const BANNED_DOM_SINK_STRINGS = new Set(["innerHTML", "outerHTML", "insertAdjacentHTML"]);

const ALWAYS_BANNED_BRACKET_STRINGS = new Map([
  ["innerHTML", "innerHTML/outerHTML/insertAdjacentHTML"],
  ["outerHTML", "innerHTML/outerHTML/insertAdjacentHTML"],
  ["insertAdjacentHTML", "innerHTML/outerHTML/insertAdjacentHTML"],
  ["fetch", "network I/O API"],
  ["XMLHttpRequest", "network I/O API"],
  ["WebSocket", "network I/O API"],
  ["EventSource", "network I/O API"],
  ["Function", "new Function"],
  ["eval", "eval("],
]);

const TRIGGER_IDENTS = new Set([
  ...ALWAYS_BANNED_IDENTS.keys(),
  "import", "new", "document", "defaultView", "navigator",
  "Math", "Date", "performance", "window", "globalThis", "self", "top", "parent", "frames",
  "from", "require", "random", "write", "writeln", "serial", "usb", "bluetooth",
]);

const RESERVED_WORD_MASKS = new Map([
  ["document", "enum"],
  ["window", "package"],
  ["Date", "interface"],
  ["performance", "implements"],
  ["import", "private"],
  ["top", "protected"],
  ["parent", "public"],
  ["frames", "implements"],
  ["globalThis", "protected"],
  ["self", "public"],
]);

function isAsciiIdentStart(cc) {
  return (cc >= 65 && cc <= 90) || (cc >= 97 && cc <= 122) || cc === 95 || cc === 36;
}

function isAsciiIdentPart(cc) {
  return (cc >= 65 && cc <= 90) || (cc >= 97 && cc <= 122) || (cc >= 48 && cc <= 57) || cc === 95 || cc === 36;
}

function lowerBound(arr, target) {
  let lo = 0;
  let hi = arr.length;
  for (; lo < hi;) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function lowerBoundByPos(arr, target, startLo = 0) {
  let lo = startLo;
  let hi = arr.length;
  for (; lo < hi;) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid].pos < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function hexDigitValue(cc) {
  if (cc >= 48 && cc <= 57) return cc - 48;
  if (cc >= 65 && cc <= 70) return cc - 55;
  if (cc >= 97 && cc <= 102) return cc - 87;
  return -1;
}

function decodeUnicodeIdent(raw) {
  return raw.replace(/\\u(?:\{([0-9a-fA-F]+)\}|([0-9a-fA-F]{4}))/g, (_, braced, four) => {
    const cp = parseInt(braced ?? four, 16);
    return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
  });
}

function decodeBoundedStringLiteral(src, quotePos, maxDecodedLen, {allowNodePrefixEarlyExit = false} = {}) {
  const n = src.length;
  const q = src[quotePos];
  if (q !== "\"" && q !== "'" && q !== "`") return null;
  let out = "";
  let decodedLen = 0;
  for (let k = quotePos + 1; k < n; k += 1) {
    const ch = src[k];
    if (ch === q) {
      return {value: out, closeIdx: k};
    }
    if (q !== "`" && (ch === "\n" || ch === "\r")) return null;
    if (q === "`" && ch === "$" && src[k + 1] === "{") return null;
    if (ch === "\\") {
      if (k + 1 >= n) return null;
      const next = src[k + 1];
      if (next === "\r" && src[k + 2] === "\n") {
        k += 2;
        continue;
      }
      if (next === "\n" || next === "\r" || next === "\u2028" || next === "\u2029") {
        k += 1;
        continue;
      }
      if (decodedLen >= maxDecodedLen) return null;
      if (next === "x") {
        if (k + 3 >= n) return null;
        const h1 = hexDigitValue(src.charCodeAt(k + 2));
        const h2 = hexDigitValue(src.charCodeAt(k + 3));
        if (h1 < 0 || h2 < 0) return null;
        out += String.fromCharCode((h1 << 4) | h2);
        decodedLen += 1;
        k += 3;
      } else if (next === "u" && src[k + 2] === "{") {
        let j = k + 3;
        let val = 0;
        let digits = 0;
        for (; j < n && src[j] !== "}"; j += 1) {
          const d = hexDigitValue(src.charCodeAt(j));
          if (d < 0) return null;
          digits += 1;
          if (val <= 0x10ffff) val = (val << 4) | d;
        }
        if (j >= n || src[j] !== "}" || digits === 0 || val > 0x10ffff) return null;
        const cpStr = String.fromCodePoint(val);
        out += cpStr;
        decodedLen += cpStr.length;
        k = j;
      } else if (next === "u") {
        if (k + 5 >= n) return null;
        const h1 = hexDigitValue(src.charCodeAt(k + 2));
        const h2 = hexDigitValue(src.charCodeAt(k + 3));
        const h3 = hexDigitValue(src.charCodeAt(k + 4));
        const h4 = hexDigitValue(src.charCodeAt(k + 5));
        if (h1 < 0 || h2 < 0 || h3 < 0 || h4 < 0) return null;
        out += String.fromCharCode((h1 << 12) | (h2 << 8) | (h3 << 4) | h4);
        decodedLen += 1;
        k += 5;
      } else {
        if (next === "n") out += "\n";
        else if (next === "r") out += "\r";
        else if (next === "t") out += "\t";
        else if (next === "b") out += "\b";
        else if (next === "f") out += "\f";
        else if (next === "v") out += "\v";
        else if (next === "0") out += "\0";
        else out += next;
        decodedLen += 1;
        k += 1;
      }
    } else {
      if (decodedLen >= maxDecodedLen) return null;
      out += ch;
      decodedLen += 1;
    }
    if (allowNodePrefixEarlyExit && decodedLen === 5 && out === "node:") {
      return {value: out, closeIdx: -1};
    }
  }
  return null;
}

function readIdentAt(src, pos) {
  STICKY_IDENT_RE.lastIndex = pos;
  const m = STICKY_IDENT_RE.exec(src);
  if (!m) return null;
  const raw = m[0];
  return {raw, name: raw.includes("\\u") ? decodeUnicodeIdent(raw) : raw, start: pos, end: pos + raw.length};
}

function isNodeBuiltinStringLiteral(src, quotePos, decodeStr64Node) {
  const q = src[quotePos];
  if (q !== "\"" && q !== "'" && q !== "`") return false;
  if (src.startsWith("node:", quotePos + 1)) return true;
  const decoded = decodeStr64Node(quotePos);
  if (!decoded) return false;
  return decoded.value.startsWith("node:") || NODE_BUILTIN_SET.has(decoded.value);
}

function readBracketedStringLiteral(src, bracketIdx, skipOpenParens, skipCloseParens, decodeStr32) {
  if (src[bracketIdx] !== "[") return null;
  const p = skipOpenParens(bracketIdx + 1);
  const q = src[p];
  if (q !== "'" && q !== "\"" && q !== "`") return null;
  const decoded = decodeStr32(p);
  if (!decoded) return null;
  const closeBracketIdx = skipCloseParens(decoded.closeIdx + 1);
  if (src[closeBracketIdx] !== "]") return null;
  return {value: decoded.value, closeBracketIdx};
}

function getBannedBracketLabel(key, pureEsm, allowPerfNowTelemetry) {
  const direct = ALWAYS_BANNED_BRACKET_STRINGS.get(key);
  if (direct) return direct;
  if (pureEsm) {
    if (key === "document" || key === "window") return "DOM global";
    if (key === "Date") return "Date.now";
    if (!allowPerfNowTelemetry && key === "performance") return "performance.now";
  }
  return null;
}

function readMemberNameOrBracket(src, pos, skip, skipOpenParens, skipCloseParens, readIdent, decodeStr32) {
  if (src[pos] === ".") {
    const id = readIdent(skip(pos + 1));
    return id ? {name: id.name, nextPos: id.end} : null;
  }
  if (src[pos] === "?" && src[pos + 1] === ".") {
    const afterOpt = skip(pos + 2);
    if (src[afterOpt] === "[") {
      const br = readBracketedStringLiteral(src, afterOpt, skipOpenParens, skipCloseParens, decodeStr32);
      return br ? {name: br.value, nextPos: br.closeBracketIdx + 1} : null;
    }
    const id = readIdent(afterOpt);
    return id ? {name: id.name, nextPos: id.end} : null;
  }
  if (src[pos] === "[") {
    const br = readBracketedStringLiteral(src, pos, skipOpenParens, skipCloseParens, decodeStr32);
    return br ? {name: br.value, nextPos: br.closeBracketIdx + 1} : null;
  }
  return null;
}

function createLinearWsCommentSkippers(src) {
  const n = src.length;
  let blockCloses = null;
  let lineEnds = null;
  const skipMemo = new Map();
  const parenMemo = new Map();
  const openParenMemo = new Map();

  const findBlockClose = fromIdx => {
    if (blockCloses === null) {
      blockCloses = [];
      for (let pos = src.indexOf("*/", 0); pos !== -1; pos = src.indexOf("*/", pos + 2)) {
        blockCloses.push(pos);
      }
    }
    const idx = lowerBound(blockCloses, fromIdx);
    return idx < blockCloses.length ? blockCloses[idx] : -1;
  };

  const findLineEnd = fromIdx => {
    if (lineEnds === null) {
      lineEnds = [];
      for (let k = 0; k < n; k += 1) {
        const c = src[k];
        if (c === "\n" || c === "\r" || c === "\u2028" || c === "\u2029") {
          lineEnds.push(k);
        }
      }
    }
    const idx = lowerBound(lineEnds, fromIdx);
    return idx < lineEnds.length ? lineEnds[idx] + 1 : n;
  };

  const isWsChar = c => (
    c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "\v"
    || c === "\u00A0" || c === "\uFEFF" || c === "\u2028" || c === "\u2029"
    || (c.charCodeAt(0) > 127 && /\s/.test(c))
  );

  const isWsOrCommentAt = idx => {
    if (idx >= n) return false;
    const c = src[idx];
    if (c === "/" && idx + 1 < n) {
      const nx = src[idx + 1];
      return nx === "/" || nx === "*";
    }
    return isWsChar(c);
  };

  const skip = start => {
    if (!isWsOrCommentAt(start)) return start;
    const hit = skipMemo.get(start);
    if (hit !== undefined) return hit;
    const visited = [];
    let i = start;
    for (; i < n;) {
      const memo = skipMemo.get(i);
      if (memo !== undefined) {
        i = memo;
        break;
      }
      const ch = src[i];
      if (isWsChar(ch)) {
        visited.push(i);
        i += 1;
        continue;
      }
      if (ch === "/" && i + 1 < n) {
        const next = src[i + 1];
        if (next === "/") {
          visited.push(i);
          i = findLineEnd(i + 2);
          continue;
        }
        if (next === "*") {
          visited.push(i);
          const closeIdx = findBlockClose(i + 2);
          if (closeIdx === -1) {
            i = n;
            break;
          }
          i = closeIdx + 2;
          continue;
        }
      }
      break;
    }
    if (visited.length > 2 || i - start > 4) {
      for (const v of visited) skipMemo.set(v, i);
      skipMemo.set(start, i);
    }
    return i;
  };

  const skipCloseParens = start => {
    let p = skip(start);
    if (p >= n || src[p] !== ")") return p;
    const hit = parenMemo.get(p);
    if (hit !== undefined) return hit;
    const visited = [];
    for (; p < n && src[p] === ")";) {
      const memo = parenMemo.get(p);
      if (memo !== undefined) {
        p = memo;
        break;
      }
      visited.push(p);
      p = skip(p + 1);
    }
    for (const v of visited) parenMemo.set(v, p);
    return p;
  };

  const skipOpenParens = start => {
    let p = skip(start);
    if (p >= n || src[p] !== "(") return p;
    const hit = openParenMemo.get(p);
    if (hit !== undefined) return hit;
    const visited = [];
    for (; p < n && src[p] === "(";) {
      const memo = openParenMemo.get(p);
      if (memo !== undefined) {
        p = memo;
        break;
      }
      visited.push(p);
      p = skip(p + 1);
    }
    for (const v of visited) openParenMemo.set(v, p);
    return p;
  };

  return {skip, skipCloseParens, skipOpenParens, findBlockClose, findLineEnd};
}

function scanTemplateTextLinear(src, startIdx) {
  const n = src.length;
  for (let j = startIdx; j < n; j += 1) {
    const c = src.charCodeAt(j);
    if (c === 92) {
      if (j + 1 < n && src.charCodeAt(j + 1) === 13 && src.charCodeAt(j + 2) === 10) j += 2;
      else if (j + 1 < n) j += 1;
      continue;
    }
    if (c === 96) return j;
    if (c === 36 && src.charCodeAt(j + 1) === 123) return -(j + 2);
  }
  return n;
}

function lineHasRegexHazard(src, slashPos, lineEnd) {
  let seenHazard = false;
  let classDepth = 0;
  for (let j = slashPos + 1; j < lineEnd; j += 1) {
    const c = src.charCodeAt(j);
    if (c === 92) {
      if (j + 1 < lineEnd) j += 1;
      continue;
    }
    if (c === 91) {
      classDepth += 1;
      continue;
    }
    if (c === 93 && classDepth > 0) {
      classDepth -= 1;
      continue;
    }
    if (c === 47) {
      if (classDepth === 0 && j + 1 < lineEnd && src.charCodeAt(j + 1) === 47) {
        return false;
      }
      if (seenHazard) return true;
      if (j + 1 < lineEnd) {
        const c2 = src.charCodeAt(j + 1);
        if (c2 === 42 || c2 === 47) {
          seenHazard = true;
          j += 1;
        }
      }
    } else if (c === 123) {
      let q = j + 1;
      let hasDigit = false;
      for (; q < lineEnd; q += 1) {
        const dc = src.charCodeAt(q);
        if (dc >= 48 && dc <= 57) hasDigit = true;
        else break;
      }
      if (hasDigit && q < lineEnd && src.charCodeAt(q) === 44) {
        for (q += 1; q < lineEnd; q += 1) {
          const dc = src.charCodeAt(q);
          if (dc < 48 || dc > 57) break;
        }
      }
      if (hasDigit && q < lineEnd && src.charCodeAt(q) === 125) {
        j = q;
      } else {
        seenHazard = true;
      }
    } else if (c === 125 || c === 39 || c === 34 || c === 96) {
      seenHazard = true;
    }
  }
  return false;
}

function isTopDeclNextChar(src, idx, kw) {
  if (idx >= src.length) return false;
  const c = src.charCodeAt(idx);
  if (c === 32 || c === 9 || c === 10 || c === 13) return true;
  if (kw === "function") return c === 42 || c === 40;
  if (kw === "class") return c === 123;
  return c === 123 || c === 91;
}

function buildDestructIndex(
  src,
  {
    pureEsm,
    allowPerfNowTelemetry,
    skip,
    skipOpenParens,
    skipCloseParens,
    findBlockClose,
    findLineEnd,
    decodeStr32,
    readIdent,
    defaultViewPositions,
  },
) {
  const braceMatch = new Map();
  const topSafeBounds = [];
  const hazardLines = [];
  const crossLineHazards = [];
  const keyRandomCandidates = [];
  const keyDomGlobalCandidates = [];
  const keyPerfCandidates = [];
  const keyDateCandidates = [];
  const keyWriteCandidates = [];
  const keyHwCandidates = [];
  const keyEvalStrCandidates = [];
  const keyFuncStrCandidates = [];
  const keyNetStrCandidates = [];

  const n = src.length;
  const stackPos = [];
  const stackRoot = [];
  const stackDefault = [];
  const stackParen = [];
  const stackBracket = [];
  const tplStack = [];

  let slashLineEnd = -1;
  let activeHazardStart = -1;
  let activeHazardEnd = -1;
  let activeHazardRootOpen = -1;
  let firstCrossLineHazardPos = -1;
  let lineStartStackDepth = 0;
  let lineMinStackDepth = 0;
  let lineStartTplDepth = 0;
  let underflowed = false;
  let atLineStart = true;
  // prevTok: 0=other, 1='{', 2=',', 3=':', 4='[', 5='.'
  let prevTok = 0;
  let defaultViewDirty = false;

  const keyIdentBuckets = new Map([
    ["write", keyWriteCandidates], ["writeln", keyWriteCandidates],
    ["serial", keyHwCandidates], ["usb", keyHwCandidates], ["bluetooth", keyHwCandidates],
  ]);
  const keyStrBuckets = new Map([
    ["write", keyWriteCandidates], ["writeln", keyWriteCandidates],
    ["serial", keyHwCandidates], ["usb", keyHwCandidates], ["bluetooth", keyHwCandidates],
    ["eval", keyEvalStrCandidates], ["Function", keyFuncStrCandidates],
    ["fetch", keyNetStrCandidates], ["XMLHttpRequest", keyNetStrCandidates],
    ["WebSocket", keyNetStrCandidates], ["EventSource", keyNetStrCandidates],
  ]);
  if (pureEsm) {
    keyIdentBuckets.set("random", keyRandomCandidates);
    keyIdentBuckets.set("document", keyDomGlobalCandidates);
    keyIdentBuckets.set("window", keyDomGlobalCandidates);
    keyIdentBuckets.set("Date", keyDateCandidates);
    keyStrBuckets.set("random", keyRandomCandidates);
    keyStrBuckets.set("document", keyDomGlobalCandidates);
    keyStrBuckets.set("window", keyDomGlobalCandidates);
    keyStrBuckets.set("Date", keyDateCandidates);
    if (!allowPerfNowTelemetry) {
      keyIdentBuckets.set("performance", keyPerfCandidates);
      keyStrBuckets.set("performance", keyPerfCandidates);
    }
  }

  const resetLineTracking = () => {
    lineStartStackDepth = stackPos.length;
    lineMinStackDepth = stackPos.length;
    lineStartTplDepth = tplStack.length;
  };

  const finishHazardLine = crossedEol => {
    if (activeHazardStart === -1) return;
    hazardLines.push({start: activeHazardStart, end: activeHazardEnd, rootOpen: activeHazardRootOpen});
    if (
      crossedEol
      || stackPos.length !== lineStartStackDepth
      || lineMinStackDepth < lineStartStackDepth
      || tplStack.length !== lineStartTplDepth
    ) {
      crossLineHazards.push(activeHazardStart);
      if (firstCrossLineHazardPos === -1) firstCrossLineHazardPos = activeHazardStart;
    }
    activeHazardStart = -1;
  };

  const recordExactStrKey = (quotePos, patternRoot, inBracket) => {
    const decoded = decodeStr32(quotePos);
    if (!decoded) return;
    const afterStr = inBracket ? skipCloseParens(decoded.closeIdx + 1) : skip(decoded.closeIdx + 1);
    let colonPos = -1;
    if (!inBracket && src.charCodeAt(afterStr) === 58) {
      colonPos = afterStr;
    } else if (inBracket && src.charCodeAt(afterStr) === 93) {
      const afterBracket = skip(afterStr + 1);
      if (src.charCodeAt(afterBracket) === 58) colonPos = afterBracket;
    }
    if (colonPos === -1) return;
    if (!pureEsm && decoded.value === "defaultView") {
      defaultViewPositions.push(quotePos);
      defaultViewDirty = true;
      return;
    }
    const bucket = keyStrBuckets.get(decoded.value);
    if (bucket) bucket.push({pos: quotePos, colonPos, patternRoot});
  };

  const startOffset = src.charCodeAt(0) === 35 && src.charCodeAt(1) === 33 ? findLineEnd(2) : 0;
  for (let k = startOffset; k < n; k += 1) {
    const cc = src.charCodeAt(k);
    if (cc === 10 || cc === 13 || cc === 0x2028 || cc === 0x2029) {
      if (activeHazardStart !== -1 && k >= activeHazardEnd - 1) finishHazardLine(false);
      resetLineTracking();
      atLineStart = true;
      continue;
    }
    if (cc === 32 || cc === 9 || cc === 12 || cc === 11 || cc === 0x00A0 || cc === 0xFEFF) continue;

    if (isAsciiIdentStart(cc) || cc >= 128 || (cc === 92 && src.charCodeAt(k + 1) === 117)) {
      let idEnd = k;
      let idName = null;
      if (isAsciiIdentStart(cc)) {
        let end = k + 1;
        for (; end < n && isAsciiIdentPart(src.charCodeAt(end)); end += 1) {
          // ASCII identifier scan
        }
        if (end < n && (src.charCodeAt(end) === 92 || src.charCodeAt(end) >= 128)) {
          const id = readIdent(k);
          if (id) {
            idEnd = id.end;
            idName = id.name;
          }
        } else {
          idEnd = end;
          const len = end - k;
          const depth = stackPos.length;
          if (
            (atLineStart && depth === 0 && tplStack.length === 0 && activeHazardStart === -1 && len >= 3 && len <= 8)
            || (
              depth > 0
              && (prevTok === 1 || prevTok === 2)
              && stackDefault[depth - 1] === 0
              && stackParen[depth - 1] === 0
              && stackBracket[depth - 1] === 0
              && len >= 3
              && len <= 11
            )
          ) {
            idName = src.slice(k, end);
          }
        }
      } else {
        const id = readIdent(k);
        if (id) {
          idEnd = id.end;
          idName = id.name;
        }
      }

      if (idEnd > k) {
        if (idName !== null) {
          const depth = stackPos.length;
          if (atLineStart && depth === 0 && tplStack.length === 0 && activeHazardStart === -1) {
            if (
              (idName === "export" || idName === "default" || idName === "async")
              && (src.charCodeAt(idEnd) === 32 || src.charCodeAt(idEnd) === 9)
            ) {
              k = idEnd - 1;
              prevTok = 0;
              continue;
            }
            if (
              (idName === "const" || idName === "let" || idName === "var" || idName === "function" || idName === "class")
              && isTopDeclNextChar(src, idEnd, idName)
            ) {
              topSafeBounds.push(k);
            }
          } else if (
            depth > 0
            && (prevTok === 1 || prevTok === 2)
            && stackDefault[depth - 1] === 0
            && stackParen[depth - 1] === 0
            && stackBracket[depth - 1] === 0
          ) {
            const bucket = keyIdentBuckets.get(idName);
            if (bucket) bucket.push({pos: k, start: k, end: idEnd, patternRoot: stackRoot[depth - 1]});
          }
        }
        k = idEnd - 1;
        atLineStart = false;
        prevTok = 0;
        continue;
      }
    }

    if (cc === 47 && k + 1 < n) {
      const nx = src.charCodeAt(k + 1);
      if (nx === 47) {
        k = findLineEnd(k + 2) - 1;
        if (activeHazardStart !== -1 && k >= activeHazardEnd - 1) finishHazardLine(false);
        resetLineTracking();
        atLineStart = true;
        continue;
      }
      if (nx === 42) {
        const startK = k;
        const closeIdx = findBlockClose(k + 2);
        k = closeIdx === -1 ? n : closeIdx + 1;
        const crossedLine = findLineEnd(startK + 2) <= k;
        if (activeHazardStart !== -1 && k >= activeHazardEnd && activeHazardEnd < n) finishHazardLine(true);
        if (crossedLine) resetLineTracking();
        atLineStart = false;
        continue;
      }
      if (k >= slashLineEnd) {
        slashLineEnd = findLineEnd(k + 1);
        if (lineHasRegexHazard(src, k, slashLineEnd)) {
          activeHazardStart = k;
          activeHazardEnd = slashLineEnd;
          activeHazardRootOpen = stackPos.length > 0 ? stackPos[0] : -1;
        }
      }
      atLineStart = false;
      prevTok = 0;
      continue;
    }
    if (cc === 34 || cc === 39) {
      const depth = stackPos.length;
      if (
        depth > 0
        && (prevTok === 1 || prevTok === 2)
        && stackDefault[depth - 1] === 0
        && stackParen[depth - 1] === 0
        && stackBracket[depth - 1] === 0
      ) {
        recordExactStrKey(k, stackRoot[depth - 1], false);
      }
      let hitEol = false;
      for (k += 1; k < n; k += 1) {
        const c = src.charCodeAt(k);
        if (c === 92) {
          if (k + 1 < n && src.charCodeAt(k + 1) === 13 && src.charCodeAt(k + 2) === 10) k += 2;
          else if (k + 1 < n) k += 1;
          continue;
        }
        if (c === cc) break;
        if (c === 10 || c === 13) {
          hitEol = true;
          break;
        }
      }
      if (activeHazardStart !== -1) {
        if (k >= activeHazardEnd && activeHazardEnd < n) finishHazardLine(true);
        else if (hitEol) finishHazardLine(false);
      }
      if (hitEol) resetLineTracking();
      atLineStart = hitEol;
      prevTok = 0;
      continue;
    }
    if (cc === 96) {
      const startK = k;
      const t = scanTemplateTextLinear(src, k + 1);
      if (t < 0) {
        tplStack.push(stackPos.length);
        k = -t - 1;
      } else {
        k = t;
      }
      const crossedLine = findLineEnd(startK + 1) <= k;
      if (activeHazardStart !== -1 && k >= activeHazardEnd && activeHazardEnd < n) finishHazardLine(true);
      if (crossedLine) resetLineTracking();
      atLineStart = false;
      prevTok = 0;
      continue;
    }
    if (cc === 92) {
      if (k + 1 < n) {
        const esc = src.charCodeAt(k + 1);
        if (esc !== 10 && esc !== 13 && esc !== 0x2028 && esc !== 0x2029) k += 1;
      }
      atLineStart = false;
      prevTok = 0;
      continue;
    }
    if (cc === 123) {
      const depth = stackPos.length;
      const isNestedPattern =
        depth > 0
        && stackDefault[depth - 1] === 0
        && stackParen[depth - 1] === 0
        && (prevTok === 3 || (stackBracket[depth - 1] > 0 && (prevTok === 4 || prevTok === 2 || prevTok === 5)));
      stackPos.push(k);
      stackRoot.push(isNestedPattern ? stackRoot[depth - 1] : k);
      stackDefault.push(0);
      stackParen.push(0);
      stackBracket.push(0);
      atLineStart = false;
      prevTok = 1;
      continue;
    }
    if (cc === 125) {
      if (tplStack.length > 0 && stackPos.length === tplStack[tplStack.length - 1]) {
        tplStack.pop();
        const startK = k;
        const t = scanTemplateTextLinear(src, k + 1);
        if (t < 0) {
          tplStack.push(stackPos.length);
          k = -t - 1;
        } else {
          k = t;
        }
        const crossedLine = findLineEnd(startK + 1) <= k;
        if (activeHazardStart !== -1 && k >= activeHazardEnd && activeHazardEnd < n) finishHazardLine(true);
        if (crossedLine) resetLineTracking();
      } else if (stackPos.length > 0) {
        const openPos = stackPos.pop();
        stackRoot.pop();
        stackDefault.pop();
        stackParen.pop();
        stackBracket.pop();
        braceMatch.set(k, openPos);
        if (stackPos.length < lineMinStackDepth) lineMinStackDepth = stackPos.length;
        if (stackPos.length === 0 && tplStack.length === 0 && activeHazardStart === -1) topSafeBounds.push(k + 1);
      } else {
        underflowed = true;
        lineMinStackDepth = -1;
      }
      atLineStart = false;
      prevTok = 0;
      continue;
    }
    if (cc === 40) {
      if (stackPos.length > 0) stackParen[stackPos.length - 1] += 1;
      atLineStart = false;
      prevTok = 0;
      continue;
    }
    if (cc === 41) {
      const topIdx = stackPos.length - 1;
      if (topIdx >= 0 && stackParen[topIdx] > 0) stackParen[topIdx] -= 1;
      atLineStart = false;
      prevTok = 0;
      continue;
    }
    if (cc === 91) {
      const topIdx = stackPos.length - 1;
      if (topIdx >= 0) {
        if (stackDefault[topIdx] === 0 && stackParen[topIdx] === 0 && stackBracket[topIdx] === 0) {
          const p = skipOpenParens(k + 1);
          const q = src.charCodeAt(p);
          if (q === 39 || q === 34 || q === 96) recordExactStrKey(p, stackRoot[topIdx], true);
        }
        stackBracket[topIdx] += 1;
      }
      atLineStart = false;
      prevTok = 4;
      continue;
    }
    if (cc === 93) {
      const topIdx = stackPos.length - 1;
      if (topIdx >= 0 && stackBracket[topIdx] > 0) stackBracket[topIdx] -= 1;
      atLineStart = false;
      prevTok = 0;
      continue;
    }
    if (cc === 61) {
      const nx = src.charCodeAt(k + 1);
      if (nx === 61) {
        k += src.charCodeAt(k + 2) === 61 ? 2 : 1;
      } else if (nx === 62) {
        k += 1;
      } else {
        const topIdx = stackPos.length - 1;
        if (topIdx >= 0 && stackParen[topIdx] === 0 && stackBracket[topIdx] === 0) stackDefault[topIdx] = 1;
      }
      atLineStart = false;
      prevTok = 0;
      continue;
    }
    if (cc === 44) {
      const topIdx = stackPos.length - 1;
      if (topIdx >= 0) {
        if (stackParen[topIdx] === 0 && stackBracket[topIdx] === 0) {
          stackDefault[topIdx] = 0;
        } else if (stackDefault[topIdx] === 0 && stackBracket[topIdx] === 1) {
          const p = skipOpenParens(k + 1);
          const q = src.charCodeAt(p);
          if (q === 39 || q === 34 || q === 96) recordExactStrKey(p, stackRoot[topIdx], true);
        }
      }
      atLineStart = false;
      prevTok = 2;
      continue;
    }
    if (cc === 59) {
      if (activeHazardStart === -1 && stackPos.length === 0 && tplStack.length === 0) topSafeBounds.push(k);
      atLineStart = false;
      prevTok = 0;
      continue;
    }
    atLineStart = false;
    prevTok = cc === 58 ? 3 : (cc === 46 ? 5 : 0);
  }

  finishHazardLine(false);
  const unbalanced = underflowed || stackPos.length > 0 || tplStack.length > 0;
  let preCrossLineHazardBound = 0;
  if (firstCrossLineHazardPos !== -1) {
    const hi = lowerBound(topSafeBounds, firstCrossLineHazardPos);
    preCrossLineHazardBound = hi > 0 ? topSafeBounds[hi - 1] : 0;
  }
  if (defaultViewDirty) defaultViewPositions.sort((a, b) => a - b);
  return {
    braceMatch,
    topSafeBounds,
    hazardLines,
    crossLineHazards,
    unbalanced,
    preCrossLineHazardBound,
    keyRandomCandidates,
    keyDomGlobalCandidates,
    keyPerfCandidates,
    keyDateCandidates,
    keyWriteCandidates,
    keyHwCandidates,
    keyEvalStrCandidates,
    keyFuncStrCandidates,
    keyNetStrCandidates,
  };
}

export function collectBannedApiCandidates(src, {pureEsm = false, allowPerfNowTelemetry = false} = {}) {
  const {skip, skipCloseParens, skipOpenParens, findBlockClose, findLineEnd} = createLinearWsCommentSkippers(src);
  const strMemo32 = new Map();
  const strMemo64Node = new Map();
  const identMemo = new Map();

  const decodeStr32 = quotePos => {
    let hit = strMemo32.get(quotePos);
    if (hit !== undefined) return hit;
    hit = decodeBoundedStringLiteral(src, quotePos, 32);
    strMemo32.set(quotePos, hit);
    return hit;
  };

  const decodeStr64Node = quotePos => {
    let hit = strMemo64Node.get(quotePos);
    if (hit !== undefined) return hit;
    hit = decodeBoundedStringLiteral(src, quotePos, 64, {allowNodePrefixEarlyExit: true});
    strMemo64Node.set(quotePos, hit);
    return hit;
  };

  const readIdent = pos => {
    let hit = identMemo.get(pos);
    if (hit !== undefined) return hit;
    hit = readIdentAt(src, pos);
    identMemo.set(pos, hit);
    return hit;
  };

  const readMember = pos => readMemberNameOrBracket(src, pos, skip, skipOpenParens, skipCloseParens, readIdent, decodeStr32);
  const isSelfAlias = idName =>
    idName === "globalThis"
    || idName === "self"
    || (!pureEsm && (idName === "window" || idName === "top" || idName === "parent" || idName === "frames"));
  const selfPeelMemo = new Map();
  const resolveNonSelfMember = startPos => {
    const p0 = skipCloseParens(startPos);
    const cached = selfPeelMemo.get(p0);
    if (cached !== undefined) return cached;
    const visited = [];
    let cur = p0;
    let res = null;
    for (; cur < src.length;) {
      const hit = selfPeelMemo.get(cur);
      if (hit !== undefined) {
        res = hit;
        break;
      }
      const mem = readMember(cur);
      if (!mem) {
        res = null;
        break;
      }
      if (isSelfAlias(mem.name)) {
        visited.push(cur);
        cur = skipCloseParens(mem.nextPos);
        continue;
      }
      if (!pureEsm && mem.name === "document") {
        const dv = readMember(skipCloseParens(mem.nextPos));
        if (dv && dv.name === "defaultView") {
          visited.push(cur);
          cur = skipCloseParens(dv.nextPos);
          continue;
        }
      }
      res = mem;
      break;
    }
    if (visited.length > 0) {
      for (const v of visited) selfPeelMemo.set(v, res);
    }
    selfPeelMemo.set(p0, res);
    return res;
  };

  const hits = [];
  const checkGlobalMemberAccess = (start, end, first, mask) => {
    if (!first) return false;
    const emit = label => {
      hits.push(mask ? {start, end, label, mask} : {start, end, label});
      return true;
    };
    const directFromGlobal = ALWAYS_BANNED_IDENTS.get(first.name);
    if (directFromGlobal) return emit(directFromGlobal);
    if (first.name === "document") {
      if (pureEsm) return emit("DOM global");
      const second = readMember(skipCloseParens(first.nextPos));
      if (second && (second.name === "write" || second.name === "writeln")) return emit("document.write");
    } else if (first.name === "navigator") {
      const second = readMember(skipCloseParens(first.nextPos));
      if (second && (second.name === "serial" || second.name === "usb" || second.name === "bluetooth")) {
        return emit("hardware WebSerial/USB/Bluetooth API");
      }
    } else if (pureEsm && first.name === "window") {
      return emit("DOM global");
    } else if (pureEsm && first.name === "Date") {
      const second = readMember(skipCloseParens(first.nextPos));
      return emit(second?.name === "now" ? "Date.now" : "new Date(");
    } else if (pureEsm && first.name === "Math") {
      const second = readMember(skipCloseParens(first.nextPos));
      if (second && second.name === "random") return emit("Math.random");
    } else if (pureEsm && !allowPerfNowTelemetry && first.name === "performance") {
      return emit("performance.now");
    }
    return false;
  };

  const randomCandidates = [];
  const domGlobalCandidates = [];
  const perfCandidates = [];
  const dateCandidates = [];
  const writeCandidates = [];
  const hwCandidates = [];
  const evalStrCandidates = [];
  const funcStrCandidates = [];
  const netStrCandidates = [];
  const defaultViewPositions = [];
  let sawPass4RhsIdent = false;
  GLOBAL_IDENT_RE.lastIndex = 0;

  for (let m = GLOBAL_IDENT_RE.exec(src); m !== null; m = GLOBAL_IDENT_RE.exec(src)) {
    const raw = m[0];
    const name = raw.includes("\\u") ? decodeUnicodeIdent(raw) : raw;
    if (!TRIGGER_IDENTS.has(name)) continue;
    const start = m.index;
    const end = start + raw.length;

    const directLabel = ALWAYS_BANNED_IDENTS.get(name);
    if (directLabel) {
      hits.push({start, end, label: directLabel});
      continue;
    }

    if (name === "defaultView") {
      if (!pureEsm) defaultViewPositions.push(start);
      continue;
    }

    if (name === "random") {
      if (pureEsm) randomCandidates.push({pos: start, start, end});
      continue;
    }

    if (name === "write" || name === "writeln") {
      writeCandidates.push({pos: start, start, end});
      continue;
    }

    if (name === "serial" || name === "usb" || name === "bluetooth") {
      hwCandidates.push({pos: start, start, end});
      continue;
    }

    if (start > 0 && src[start - 1] === "#") continue;

    if (name === "import") {
      const p = skip(end);
      if (src[p] === ".") {
        const nextId = readIdent(skip(p + 1));
        if (nextId && nextId.name === "meta") {
          hits.push({start, end, label: "import.meta", mask: RESERVED_WORD_MASKS.get("import")});
        }
      } else if (pureEsm) {
        if ((src[p] === "\"" || src[p] === "'") && isNodeBuiltinStringLiteral(src, p, decodeStr64Node)) {
          hits.push({start, end, label: "node: builtin import"});
        } else if (src[p] === "(") {
          const p2 = skipOpenParens(p + 1);
          if (isNodeBuiltinStringLiteral(src, p2, decodeStr64Node)) {
            hits.push({start, end, label: "node: builtin import"});
          }
        }
      }
      continue;
    }

    if (name === "new") {
      const nextId = readIdent(skipOpenParens(end));
      if (nextId && nextId.name === "Function") {
        hits.push({start, end, label: "new Function"});
      } else if (pureEsm && nextId && nextId.name === "Date") {
        hits.push({start, end, label: "new Date("});
      }
      continue;
    }

    if (name === "document") {
      sawPass4RhsIdent = true;
      if (pureEsm) {
        domGlobalCandidates.push({pos: start, start, end});
        hits.push({start, end, label: "DOM global", mask: RESERVED_WORD_MASKS.get("document")});
      } else {
        const p = skipCloseParens(end);
        const member = readMember(p);
        if (member && (member.name === "write" || member.name === "writeln")) {
          hits.push({start, end, label: "document.write"});
        } else if (member && member.name === "defaultView") {
          checkGlobalMemberAccess(start, end, resolveNonSelfMember(member.nextPos));
        }
      }
      continue;
    }

    if (name === "navigator") {
      sawPass4RhsIdent = true;
      const member = readMember(skipCloseParens(end));
      if (member && (member.name === "serial" || member.name === "usb" || member.name === "bluetooth")) {
        hits.push({start, end, label: "hardware WebSerial/USB/Bluetooth API"});
      }
      continue;
    }

    if (pureEsm && name === "Math") {
      sawPass4RhsIdent = true;
      const member = readMember(skipCloseParens(end));
      if (member && member.name === "random") hits.push({start, end, label: "Math.random"});
      continue;
    }

    if (pureEsm && name === "Date") {
      dateCandidates.push({pos: start, start, end});
      const member = readMember(skipCloseParens(end));
      hits.push({
        start,
        end,
        label: member?.name === "now" ? "Date.now" : "new Date(",
        mask: RESERVED_WORD_MASKS.get("Date"),
      });
      continue;
    }

    if (pureEsm && !allowPerfNowTelemetry && name === "performance") {
      perfCandidates.push({pos: start, start, end});
      hits.push({start, end, label: "performance.now", mask: RESERVED_WORD_MASKS.get("performance")});
      continue;
    }

    if (
      name === "window"
      || name === "globalThis"
      || name === "self"
      || (!pureEsm && (name === "top" || name === "parent" || name === "frames"))
    ) {
      sawPass4RhsIdent = true;
      if (pureEsm && name === "window") {
        domGlobalCandidates.push({pos: start, start, end});
      }
      const globalMask = pureEsm || name === "top" || name === "parent" || name === "frames"
        ? RESERVED_WORD_MASKS.get(name)
        : undefined;
      if (checkGlobalMemberAccess(start, end, resolveNonSelfMember(end), globalMask)) {
        continue;
      }
      if (pureEsm && name === "window") {
        hits.push({start, end, label: "DOM global", mask: RESERVED_WORD_MASKS.get("window")});
      }
      continue;
    }

    if (pureEsm && name === "from") {
      const p = skip(end);
      if ((src[p] === "\"" || src[p] === "'") && isNodeBuiltinStringLiteral(src, p, decodeStr64Node)) {
        hits.push({start, end, label: "node: builtin import"});
      }
      continue;
    }

    if (pureEsm && name === "require") {
      const p = skipCloseParens(end);
      const openParen = src[p] === "("
        ? p
        : (src[p] === "?" && src[p + 1] === "." && src[skip(p + 2)] === "(" ? skip(p + 2) : -1);
      if (openParen !== -1) {
        const p2 = skipOpenParens(openParen + 1);
        if (isNodeBuiltinStringLiteral(src, p2, decodeStr64Node)) {
          hits.push({start, end, label: "node: builtin import"});
        }
      }
      continue;
    }
  }

  // Pass 2: Bracketed string-indexed sinks & globals (emit two separate 1-char spans for `[` and `]` so `/["innerHTML"]/u` & `/v` stay valid)
  if (src.includes("]") && (src.includes("'") || src.includes("\"") || src.includes("`"))) {
    for (let bracketIdx = src.indexOf("["); bracketIdx !== -1; bracketIdx = src.indexOf("[", bracketIdx + 1)) {
      const br = readBracketedStringLiteral(src, bracketIdx, skipOpenParens, skipCloseParens, decodeStr32);
      if (br !== null) {
        const label = getBannedBracketLabel(br.value, pureEsm, allowPerfNowTelemetry);
        if (label !== null) {
          hits.push({start: bracketIdx, end: bracketIdx + 1, label});
          hits.push({start: br.closeBracketIdx, end: br.closeBracketIdx + 1, label});
        }
      }
    }
  }

  // Pass 3: Object-literal string keys for DOM sinks (e.g. Object.assign(el, { "innerHTML": ... }))
  if (src.includes(":") && (src.includes("'") || src.includes("\""))) {
    for (const opener of ["{", ","]) {
      for (let idx = src.indexOf(opener); idx !== -1; idx = src.indexOf(opener, idx + 1)) {
        const p = skip(idx + 1);
        const q = src[p];
        if (q !== "'" && q !== "\"") continue;
        const decoded = decodeStr32(p);
        if (!decoded || !BANNED_DOM_SINK_STRINGS.has(decoded.value)) continue;
        const colonPos = skip(decoded.closeIdx + 1);
        if (src[colonPos] === ":") {
          hits.push({start: colonPos, end: colonPos + 1, label: "innerHTML/outerHTML/insertAdjacentHTML"});
        }
      }
    }
  }

  // Pass 4: Destructuring from Math, globalThis/window/self/top/parent/frames, document, or navigator
  // Zero regex-vs-division guessing: pure comment/string/template brace + destructuring-key scanner
  // with separated same-line vs cross-line hazard tracking, exact laminar pattern matching & fail-closed fallback
  if (sawPass4RhsIdent && src.includes("}") && src.includes("=")) {
    let idxData = null;
    let rawStrBucketsBuilt = false;

    const ensureDestructIndex = () => {
      if (idxData !== null) return idxData;
      idxData = buildDestructIndex(src, {
        pureEsm,
        allowPerfNowTelemetry,
        skip,
        skipOpenParens,
        skipCloseParens,
        findBlockClose,
        findLineEnd,
        decodeStr32,
        readIdent,
        defaultViewPositions,
      });
      return idxData;
    };

    const ensureRawStrBuckets = () => {
      if (rawStrBucketsBuilt) return;
      rawStrBucketsBuilt = true;
      if (!src.includes("'") && !src.includes("\"") && !src.includes("`")) return;
      const strBuckets = new Map([
        ["write", writeCandidates], ["writeln", writeCandidates],
        ["serial", hwCandidates], ["usb", hwCandidates], ["bluetooth", hwCandidates],
        ["eval", evalStrCandidates], ["Function", funcStrCandidates],
        ["fetch", netStrCandidates], ["XMLHttpRequest", netStrCandidates],
        ["WebSocket", netStrCandidates], ["EventSource", netStrCandidates],
      ]);
      if (pureEsm) {
        strBuckets.set("random", randomCandidates);
        strBuckets.set("document", domGlobalCandidates);
        strBuckets.set("window", domGlobalCandidates);
        strBuckets.set("Date", dateCandidates);
        if (!allowPerfNowTelemetry) strBuckets.set("performance", perfCandidates);
      }
      const dirtyBuckets = new Set();
      let dvDirty = false;
      for (const opener of ["{", ",", "["]) {
        for (let idx = src.indexOf(opener); idx !== -1; idx = src.indexOf(opener, idx + 1)) {
          const p = skipOpenParens(idx + 1);
          const q = src[p];
          if (q !== "'" && q !== "\"" && q !== "`") continue;
          const decoded = decodeStr32(p);
          if (!decoded) continue;
          const afterStr = skipCloseParens(decoded.closeIdx + 1);
          let colonPos = -1;
          if (src[afterStr] === ":") {
            colonPos = afterStr;
          } else if (src[afterStr] === "]") {
            const afterBracket = skip(afterStr + 1);
            if (src[afterBracket] === ":") colonPos = afterBracket;
          }
          if (colonPos === -1) continue;
          if (!pureEsm && decoded.value === "defaultView") {
            defaultViewPositions.push(p);
            dvDirty = true;
            continue;
          }
          const bucket = strBuckets.get(decoded.value);
          if (!bucket) continue;
          bucket.push({pos: p, colonPos});
          dirtyBuckets.add(bucket);
        }
      }
      for (const bucket of dirtyBuckets) bucket.sort((a, b) => a.pos - b.pos);
      if (dvDirty) defaultViewPositions.sort((a, b) => a - b);
    };

    const hasPosInRange = (arr, lo, hi) => {
      const idx = lowerBound(arr, lo);
      return idx < arr.length && arr[idx] < hi;
    };

    const findFirstOverlappingHazardLine = (hazardLines, lo, hi) => {
      let l = 0;
      let r = hazardLines.length;
      for (; l < r;) {
        const mid = (l + r) >>> 1;
        if (hazardLines[mid].end <= lo) l = mid + 1;
        else r = mid;
      }
      return l < hazardLines.length && hazardLines[l].start < hi ? hazardLines[l] : null;
    };

    const exactMathRanges = [];
    const exactDocRanges = [];
    const exactNavRanges = [];
    const exactGlobalRanges = [];
    const fallbackMathRanges = [];
    const fallbackDocRanges = [];
    const fallbackNavRanges = [];
    const fallbackGlobalRanges = [];

    for (let closeBrace = src.indexOf("}"); closeBrace !== -1; closeBrace = src.indexOf("}", closeBrace + 1)) {
      const eqPos = skip(closeBrace + 1);
      if (src[eqPos] !== "=" || src[eqPos + 1] === "=" || src[eqPos + 1] === ">") continue;
      const rhsPos = skipOpenParens(eqPos + 1);
      const rhsId = readIdent(rhsPos);
      if (!rhsId) continue;
      let rhsKind = null;
      const rhsIsGlobalName =
        rhsId.name === "globalThis"
        || rhsId.name === "window"
        || rhsId.name === "self"
        || (!pureEsm && (rhsId.name === "top" || rhsId.name === "parent" || rhsId.name === "frames"));
      if (rhsIsGlobalName) {
        const member = resolveNonSelfMember(rhsId.end);
        if (member === null) {
          rhsKind = "global";
        } else if (
          (member.name === "Math" || member.name === "document" || member.name === "navigator")
          && readMember(skipCloseParens(member.nextPos)) === null
        ) {
          rhsKind = member.name;
        }
      } else if (rhsId.name === "document") {
        const m1 = readMember(skipCloseParens(rhsId.end));
        if (m1 === null) {
          rhsKind = "document";
        } else if (!pureEsm && m1.name === "defaultView") {
          const member = resolveNonSelfMember(m1.nextPos);
          if (member === null) {
            rhsKind = "global";
          } else if (
            (member.name === "document" || member.name === "navigator")
            && readMember(skipCloseParens(member.nextPos)) === null
          ) {
            rhsKind = member.name;
          }
        }
      } else if (
        (rhsId.name === "Math" || rhsId.name === "navigator")
        && readMember(skipCloseParens(rhsId.end)) === null
      ) {
        rhsKind = rhsId.name;
      }
      if (rhsKind === null) continue;
      if (rhsKind === "Math" && !pureEsm) continue;

      const idx = ensureDestructIndex();
      let openBrace = idx.braceMatch.get(closeBrace) ?? -1;
      let isFallback = false;
      if (
        openBrace === -1
        || idx.unbalanced
        || hasPosInRange(idx.crossLineHazards, 0, closeBrace)
      ) {
        const si = lowerBound(idx.topSafeBounds, closeBrace);
        const topBoundStart = si > 0 ? idx.topSafeBounds[si - 1] : 0;
        openBrace = openBrace === -1
          ? Math.min(topBoundStart, idx.preCrossLineHazardBound)
          : Math.min(openBrace, topBoundStart, idx.preCrossLineHazardBound);
        isFallback = true;
      } else {
        const ov = findFirstOverlappingHazardLine(idx.hazardLines, openBrace, closeBrace);
        if (ov !== null) {
          openBrace = ov.rootOpen !== -1
            ? Math.min(openBrace, ov.rootOpen)
            : Math.min(openBrace, ov.start);
          isFallback = true;
        }
      }

      if (isFallback) {
        ensureRawStrBuckets();
        if (rhsKind === "Math") fallbackMathRanges.push([openBrace, closeBrace]);
        else if (rhsKind === "document") {
          fallbackDocRanges.push([openBrace, closeBrace]);
          if (!pureEsm && hasPosInRange(defaultViewPositions, openBrace, closeBrace)) {
            fallbackGlobalRanges.push([openBrace, closeBrace]);
          }
        } else if (rhsKind === "navigator") fallbackNavRanges.push([openBrace, closeBrace]);
        else if (rhsKind === "global") fallbackGlobalRanges.push([openBrace, closeBrace]);
      } else {
        if (rhsKind === "Math") exactMathRanges.push([openBrace, closeBrace]);
        else if (rhsKind === "document") {
          exactDocRanges.push([openBrace, closeBrace]);
          if (!pureEsm && hasPosInRange(defaultViewPositions, openBrace, closeBrace)) {
            exactGlobalRanges.push([openBrace, closeBrace]);
          }
        } else if (rhsKind === "navigator") exactNavRanges.push([openBrace, closeBrace]);
        else if (rhsKind === "global") exactGlobalRanges.push([openBrace, closeBrace]);
      }
    }

    const emitCandidateHit = (cand, label) => {
      if (cand.colonPos !== undefined) {
        hits.push({start: cand.colonPos, end: cand.colonPos + 1, label});
      } else {
        const afterKey = skip(cand.end);
        const nextCh = src[afterKey];
        if (nextCh === ":") {
          hits.push({start: afterKey, end: afterKey + 1, label});
        } else if (
          nextCh === ","
          || nextCh === "}"
          || (nextCh === "=" && src[afterKey + 1] !== "=" && src[afterKey + 1] !== ">")
        ) {
          hits.push({start: cand.start, end: cand.end, label});
        }
      }
    };

    const emitExactCandidatesInRanges = (candidates, ranges, label) => {
      if (candidates.length === 0 || ranges.length === 0) return;
      const sorted = ranges.slice().sort((a, b) => a[0] - b[0] || b[1] - a[1]);
      const activeStack = [];
      let ri = 0;
      let ci = lowerBoundByPos(candidates, sorted[0][0], 0);
      for (; ci < candidates.length;) {
        const cand = candidates[ci];
        for (; activeStack.length > 0 && activeStack[activeStack.length - 1][1] <= cand.pos;) {
          activeStack.pop();
        }
        for (; ri < sorted.length && sorted[ri][0] <= cand.pos; ri += 1) {
          if (sorted[ri][1] > cand.pos) {
            activeStack.push(sorted[ri]);
          }
        }
        if (activeStack.length === 0) {
          if (ri >= sorted.length) break;
          ci = lowerBoundByPos(candidates, sorted[ri][0], ci);
          continue;
        }
        if (cand.patternRoot <= activeStack[activeStack.length - 1][0]) {
          emitCandidateHit(cand, label);
        }
        ci += 1;
      }
    };

    const emitRawCandidatesInRanges = (candidates, ranges, label) => {
      if (candidates.length === 0 || ranges.length === 0) return;
      const sorted = ranges.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      const merged = [sorted[0].slice()];
      for (let i = 1; i < sorted.length; i += 1) {
        const prev = merged[merged.length - 1];
        const cur = sorted[i];
        if (cur[0] <= prev[1]) {
          if (cur[1] > prev[1]) prev[1] = cur[1];
        } else {
          merged.push(cur.slice());
        }
      }
      let ci = 0;
      for (const [lo, hi] of merged) {
        if (ci < candidates.length && candidates[ci].pos < lo) {
          ci = lowerBoundByPos(candidates, lo, ci);
        }
        for (; ci < candidates.length && candidates[ci].pos < hi; ci += 1) {
          const cand = candidates[ci];
          if (cand.colonPos === undefined && cand.start > 0 && src[cand.start - 1] === ".") continue;
          emitCandidateHit(cand, label);
        }
      }
    };

    if (idxData !== null) {
      if (pureEsm) {
        emitExactCandidatesInRanges(idxData.keyRandomCandidates, exactMathRanges.concat(exactGlobalRanges), "Math.random");
        emitExactCandidatesInRanges(idxData.keyDomGlobalCandidates, exactGlobalRanges, "DOM global");
        if (!allowPerfNowTelemetry) emitExactCandidatesInRanges(idxData.keyPerfCandidates, exactGlobalRanges, "performance.now");
        emitExactCandidatesInRanges(idxData.keyDateCandidates, exactGlobalRanges, "Date.now");

        emitRawCandidatesInRanges(randomCandidates, fallbackMathRanges.concat(fallbackGlobalRanges), "Math.random");
        emitRawCandidatesInRanges(domGlobalCandidates, fallbackGlobalRanges, "DOM global");
        if (!allowPerfNowTelemetry) emitRawCandidatesInRanges(perfCandidates, fallbackGlobalRanges, "performance.now");
        emitRawCandidatesInRanges(dateCandidates, fallbackGlobalRanges, "Date.now");
      }
      emitExactCandidatesInRanges(idxData.keyWriteCandidates, exactDocRanges.concat(exactGlobalRanges), "document.write");
      emitExactCandidatesInRanges(idxData.keyHwCandidates, exactNavRanges.concat(exactGlobalRanges), "hardware WebSerial/USB/Bluetooth API");
      emitExactCandidatesInRanges(idxData.keyEvalStrCandidates, exactGlobalRanges, "eval(");
      emitExactCandidatesInRanges(idxData.keyFuncStrCandidates, exactGlobalRanges, "new Function");
      emitExactCandidatesInRanges(idxData.keyNetStrCandidates, exactGlobalRanges, "network I/O API");

      emitRawCandidatesInRanges(writeCandidates, fallbackDocRanges.concat(fallbackGlobalRanges), "document.write");
      emitRawCandidatesInRanges(hwCandidates, fallbackNavRanges.concat(fallbackGlobalRanges), "hardware WebSerial/USB/Bluetooth API");
      emitRawCandidatesInRanges(evalStrCandidates, fallbackGlobalRanges, "eval(");
      emitRawCandidatesInRanges(funcStrCandidates, fallbackGlobalRanges, "new Function");
      emitRawCandidatesInRanges(netStrCandidates, fallbackGlobalRanges, "network I/O API");
    }
  }

  if (hits.length > 1) {
    hits.sort((a, b) => a.start - b.start || a.end - b.end || (a.mask ? 1 : 0) - (b.mask ? 1 : 0));
  }
  return hits;
}

function isValidV8Esm(code) {
  try {
    execFileSync(process.execPath, ["--input-type=module", "--check"], {
      input: code,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 20000,
    });
    return true;
  } catch {
    return false;
  }
}

function maskCandidateSpansWithIllegalToken(src, spans) {
  const chunks = [];
  let cursor = 0;
  for (const h of spans) {
    if (h.start < cursor) continue;
    chunks.push(src.slice(cursor, h.start));
    chunks.push(h.mask ?? "@".repeat(Math.max(2, h.end - h.start)));
    cursor = h.end;
  }
  chunks.push(src.slice(cursor));
  return chunks.join("");
}

/**
 * Fail-closed, strict-O(N), zero-`while` static security audit using V8's real ES Module parser.
 * Replaces candidate banned-API tokens simultaneously with "@@" or distinct strict-mode ECMAScript
 * FutureReservedWords (enum/package/interface/implements/private/protected/public — illegal in live
 * expression positions, valid as property keys/member names/export aliases/regex group names, and
 * inert in comments, strings, template static text, and ordinary regex literals including `/u`/`/v`).
 * If V8 accepts the mutated module, every detected candidate is proven non-executable.
 */
export function assertNoBannedApis(sourceText, relPath, {pureEsm = false, allowPerfNowTelemetry = false} = {}) {
  const hits = collectBannedApiCandidates(sourceText, {pureEsm, allowPerfNowTelemetry});
  if (hits.length === 0) return;

  const mutatedAll = maskCandidateSpansWithIllegalToken(sourceText, hits);
  if (isValidV8Esm(mutatedAll)) return;

  // Fail closed: diagnose exact offending label (or invalid ESM syntax)
  if (!isValidV8Esm(sourceText)) {
    assert.fail(
      `${relPath} failed V8 ESM syntax validation while auditing banned APIs (first candidate: ${hits[0].label})`,
    );
  }
  const byLabel = new Map();
  for (const h of hits) {
    if (!byLabel.has(h.label)) byLabel.set(h.label, []);
    byLabel.get(h.label).push(h);
  }
  for (const [label, labelHits] of byLabel.entries()) {
    if (!isValidV8Esm(maskCandidateSpansWithIllegalToken(sourceText, labelHits))) {
      assert.fail(`${relPath} must NOT use banned runtime API: ${label}`);
    }
  }
  assert.fail(`${relPath} must NOT use banned runtime API: ${hits[0].label}`);
}

function discoverI18nSurface(i18nMod) {
  let enDict = null;
  let viDict = null;
  let enKeyList = null;
  let viKeyList = null;
  const helperFns = [];

  for (const [name, val] of Object.entries(i18nMod)) {
    if (typeof val === "function") {
      helperFns.push({name, fn: val});
      continue;
    }
    if (!val || typeof val !== "object") continue;
    if (Array.isArray(val) && val.length >= 10 && val.every(item => typeof item === "string")) {
      if (/EN/i.test(name) && /KEY/i.test(name)) enKeyList = val;
      else if (/VI/i.test(name) && /KEY/i.test(name)) viKeyList = val;
      continue;
    }
    if (Array.isArray(val)) continue;
    if (val.en && typeof val.en === "object" && val.vi && typeof val.vi === "object") {
      enDict = val.en;
      viDict = val.vi;
    } else if (/^en/i.test(name) && Object.keys(val).length >= 10) {
      enDict = val;
    } else if (/^vi/i.test(name) && Object.keys(val).length >= 10) {
      viDict = val;
    }
  }

  // If dictionaries are encapsulated behind key arrays + translator function, materialize via public translator
  if ((!enDict || !viDict) && Array.isArray(enKeyList) && Array.isArray(viKeyList)) {
    const probeKey = enKeyList[0];
    let resolvedFn = null;
    let langFirst = true;
    for (const {name, fn} of helperFns) {
      if (!/^(?:t|translate|getText|lookup)/i.test(name)) continue;
      try {
        const a = fn("en", probeKey);
        if (typeof a === "string" && a.trim().length > 0 && a !== probeKey) {
          resolvedFn = fn;
          langFirst = true;
          break;
        }
      } catch {
        // try alternate argument order
      }
      try {
        const b = fn(probeKey, "en");
        if (typeof b === "string" && b.trim().length > 0 && b !== probeKey) {
          resolvedFn = fn;
          langFirst = false;
          break;
        }
      } catch {
        // try next function
      }
    }
    if (resolvedFn) {
      enDict = Object.create(null);
      viDict = Object.create(null);
      for (const k of enKeyList) {
        enDict[k] = langFirst ? resolvedFn("en", k) : resolvedFn(k, "en");
      }
      for (const k of viKeyList) {
        viDict[k] = langFirst ? resolvedFn("vi", k) : resolvedFn(k, "vi");
      }
    }
  }

  assert.ok(enDict && viDict, `i18n.mjs must expose EN and VI dictionaries or key lists + translator (exports: ${Object.keys(i18nMod).sort().join(", ")})`);
  return {enDict, viDict, helperFns};
}

function readAssessmentMetrics(res, label = "lessonAssessment") {
  assert.ok(res && typeof res === "object", `${label} must return an object`);
  assertCanonicalJsonValue(res, label);
  assert.equal(typeof res.passed, "boolean", `${label} must expose boolean passed`);
  assert.notEqual(res.hardwareApproved, true, `${label} must never claim hardwareApproved=true`);
  assert.notEqual(res.hardwareValidated, true, `${label} must never claim hardwareValidated=true`);
  assert.notEqual(res.publicReleaseEligible, true, `${label} must never claim publicReleaseEligible=true`);
  assert.notEqual(res.releaseApproved, true, `${label} must never claim releaseApproved=true`);
  const checks = Array.isArray(res.checks) ? res.checks : (Array.isArray(res.criteria) ? res.criteria : []);
  const passedChecks = typeof res.passedChecks === "number"
    ? res.passedChecks
    : checks.filter(c => c && (c.passed === true || c.ok === true || c.met === true)).length;
  const score = typeof res.score === "number"
    ? res.score
    : (typeof res.scorePct === "number" ? res.scorePct : passedChecks);
  return {passed: res.passed, score, passedChecks, totalChecks: checks.length};
}

function targetToPpiPixel(geom, ownship, target, scaleNm, presentationMode = "HU") {
  const enc = computeEncounterKinematics(ownship, target);
  const modeStr = String(presentationMode ?? "HU").toUpperCase();
  const isHeadUp = modeStr.startsWith("HU") || modeStr.startsWith("H-UP") || modeStr.startsWith("H_UP");
  const angleDeg = isHeadUp
    ? normalizeDeg360(enc.bearingDeg - (ownship.hdgDeg ?? ownship.cogDeg ?? 0))
    : enc.bearingDeg;
  const rFrac = Math.min(0.95, Math.max(0.05, enc.rangeNm / scaleNm));
  const rad = (angleDeg * Math.PI) / 180;
  return {
    x: Math.round(geom.ppiCenterX + rFrac * geom.ppiRadius * Math.sin(rad)),
    y: Math.round(geom.ppiCenterY - rFrac * geom.ppiRadius * Math.cos(rad)),
  };
}

export const TESTS = [
  // =========================================================================
  // Feature F36: Web Audio Buzzer, Bilingual EN/VI, Focus Mode, Fullscreen & Zero-CLS
  // =========================================================================
  {
    id: "T1-183",
    name: "i18n.mjs Exports Prototype-Safe Bilingual EN/VI Dictionaries with Full Key Parity",
    features: ["F36"],
    edgeCases: [],
    async run() {
      const i18nMod = await loadI18n();
      const {enDict, viDict, helperFns} = discoverI18nSurface(i18nMod);

      const enKeys = Object.keys(enDict);
      const viKeys = Object.keys(viDict);
      assert.ok(enKeys.length >= 20, `EN dictionary must contain >= 20 keys, got ${enKeys.length}`);
      assert.ok(viKeys.length >= 20, `VI dictionary must contain >= 20 keys, got ${viKeys.length}`);

      const viSet = new Set(viKeys);
      const enSet = new Set(enKeys);
      const missingInVi = enKeys.filter(k => !viSet.has(k));
      const missingInEn = viKeys.filter(k => !enSet.has(k));
      assert.deepEqual(missingInVi, [], `VI dictionary missing EN keys: [${missingInVi.slice(0, 10).join(", ")}]`);
      assert.deepEqual(missingInEn, [], `EN dictionary missing VI keys: [${missingInEn.slice(0, 10).join(", ")}]`);

      let distinctCount = 0;
      for (const key of enKeys) {
        assert.equal(typeof enDict[key], "string", `enDict.${key} must be a string`);
        assert.equal(typeof viDict[key], "string", `viDict.${key} must be a string`);
        assert.ok(enDict[key].trim().length > 0, `enDict.${key} must be non-empty`);
        assert.ok(viDict[key].trim().length > 0, `viDict.${key} must be non-empty`);
        if (enDict[key].trim() !== viDict[key].trim()) {
          distinctCount += 1;
        }
      }
      assert.ok(distinctCount >= 10, `EN and VI dictionaries must contain >= 10 genuinely distinct translations, got ${distinctCount}`);

      // Verify prototype-safe translation lookup (never returns Object.prototype functions!)
      const sampleKey = enKeys[0];
      let translator = null;
      let langFirst = true;
      for (const h of helperFns) {
        try {
          if (h.fn("en", sampleKey) === enDict[sampleKey]) {
            translator = h;
            langFirst = true;
            break;
          }
        } catch {
          // try alternate (key, lang) signature
        }
        try {
          if (h.fn(sampleKey, "en") === enDict[sampleKey]) {
            translator = h;
            langFirst = false;
            break;
          }
        } catch {
          // try next exported helper function
        }
      }
      assert.ok(translator, `i18n.mjs must export a callable translation helper function (found: [${helperFns.map(h => h.name).join(", ")}])`);
      const invokeT = (lang, key, fb) => (langFirst ? translator.fn(lang, key, fb) : translator.fn(key, lang, fb));

      assert.equal(invokeT("vi", sampleKey), viDict[sampleKey], "Translator must return VI string for 'vi'");
      for (const badKey of ["__proto__", "constructor", "toString", "valueOf", "__nonexistent_far2127_key__"]) {
        const res = invokeT("en", badKey, "SAFE_FALLBACK");
        assert.equal(typeof res, "string", `Prototype/missing key "${badKey}" must return a string, got ${typeof res}`);
        assert.doesNotMatch(res, /\[native code\]/, `Prototype key "${badKey}" leaked native function string`);
      }
    },
  },

  {
    id: "T1-184",
    name: "Runtime Language Switching (EN <-> VI) on FAR2127_ADAPTER Preserves Radar State & Replay",
    features: ["F36"],
    edgeCases: [],
    async run() {
      const [model, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadModel(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: FAR2127_SCENARIOS[0]});
      bootToTx(drv);

      const initialLang = String(getLanguage(drv) ?? "").toLowerCase();
      assert.ok(initialLang === "en" || initialLang === "vi", `Initial adapter language must be "en" or "vi", got "${initialLang}"`);
      const otherLang = initialLang === "vi" ? "en" : "vi";

      patchSettingsSafe(drv, model, target => {
        setSettingByCandidates(
          target,
          [/^language$/i, /^lang$/i, /^locale$/i],
          [[[/^ui$/i, /^display$/i], [/^language$/i, /^lang$/i, /^locale$/i]]],
          otherLang,
          `language=${otherLang}`,
        );
      });
      assert.equal(String(getLanguage(drv) ?? "").toLowerCase(), otherLang, `Language must switch to "${otherLang}"`);
      assert.equal(getPowerMode(drv), "transmit", "Switching language must preserve transmit mode");

      patchSettingsSafe(drv, model, target => {
        setSettingByCandidates(
          target,
          [/^language$/i, /^lang$/i, /^locale$/i],
          [[[/^ui$/i, /^display$/i], [/^language$/i, /^lang$/i, /^locale$/i]]],
          initialLang,
          `language=${initialLang}`,
        );
      });
      assert.equal(String(getLanguage(drv) ?? "").toLowerCase(), initialLang, `Language must switch back to "${initialLang}"`);

      drv.assertCanonicalState();
      drv.verifyReplay();
    },
  },

  {
    id: "T1-185",
    name: "Web Console Directly Reuses Unmodified Shared web/{hold-input,key-feedback,instructor-tabs}.mjs Utilities",
    features: ["F36"],
    edgeCases: [],
    async run() {
      const [appSrc, controlsSrc, holdSrc, feedbackSrc, tabsSrc] = await Promise.all([
        readWorkspaceText("web/far2127/app.mjs"),
        readWorkspaceText("web/far2127/input-controls.mjs"),
        readWorkspaceText("web/hold-input.mjs"),
        readWorkspaceText("web/key-feedback.mjs"),
        readWorkspaceText("web/instructor-tabs.mjs"),
      ]);

      const combinedWeb = `${appSrc}\n${controlsSrc}`;
      assert.match(combinedWeb, /from\s*["']\.\.\/hold-input\.mjs["']/, "web/far2127 must import shared ../hold-input.mjs");
      assert.match(combinedWeb, /from\s*["']\.\.\/key-feedback\.mjs["']/, "web/far2127 must import shared ../key-feedback.mjs");
      assert.match(combinedWeb, /from\s*["']\.\.\/instructor-tabs\.mjs["']/, "web/far2127 must import shared ../instructor-tabs.mjs");

      for (const [sharedPath, sharedText] of [
        ["web/hold-input.mjs", holdSrc],
        ["web/key-feedback.mjs", feedbackSrc],
        ["web/instructor-tabs.mjs", tabsSrc],
      ]) {
        assert.doesNotMatch(sharedText, /far-?2127/i, `Shared utility ${sharedPath} must remain unmodified and device-agnostic`);
      }

      // Zero banned DOM/I/O APIs across web/far2127/{app,input-controls}.mjs and pure ESM src/devices/far2127/*.mjs
      assertNoBannedApis(appSrc, "web/far2127/app.mjs", {pureEsm: false});
      assertNoBannedApis(controlsSrc, "web/far2127/input-controls.mjs", {pureEsm: false});

      const pureModules = [
        "src/devices/far2127/spec.mjs",
        "src/devices/far2127/scenarios.mjs",
        "src/devices/far2127/radar-signal.mjs",
        "src/devices/far2127/i18n.mjs",
        "src/devices/far2127/arpa-ais.mjs",
        "src/devices/far2127/model.mjs",
        "src/devices/far2127/adapter.mjs",
        "src/devices/far2127/lessons.mjs",
      ];
      for (const rel of pureModules) {
        const src = await readWorkspaceText(rel);
        assertNoBannedApis(src, rel, {
          pureEsm: true,
          allowPerfNowTelemetry: rel.endsWith("/radar-signal.mjs"),
        });
      }
    },
  },

  {
    id: "T1-186",
    name: "web/far2127/index.html Declares Mandatory Public-Reference Banner, 1280x1024 SXGA Canvas & Dual RCU-014/015 Deck",
    features: ["F36"],
    edgeCases: [],
    async run() {
      const html = await readWorkspaceText("web/far2127/index.html");

      assert.match(html, /<html[^>]+lang=["']vi["']/i, 'web/far2127/index.html must declare <html lang="vi">');
      assert.match(
        html,
        /<[^>]+role=["']note["'][^>]*>[\s\S]*?PUBLIC REFERENCE \/ NOT HARDWARE VALIDATED \/ TRAINING ONLY/i,
        'web/far2127/index.html must include mandatory "PUBLIC REFERENCE / NOT HARDWARE VALIDATED / TRAINING ONLY" inside role="note"',
      );
      assert.doesNotMatch(
        html,
        /<meta[^>]+http-equiv=["']Content-Security-Policy["']/i,
        "Source web/far2127/index.html must NOT embed a <meta http-equiv=\"Content-Security-Policy\"> tag (CSP injected by server / standalone bundler)",
      );

      const canvasMatch = html.match(/<canvas\b[^>]*>/i);
      assert.ok(canvasMatch, "web/far2127/index.html must declare a <canvas> for MU-201CR SXGA display");
      assert.match(canvasMatch[0], /\bwidth=["']1280["']/i, "MU-201CR <canvas> must declare width=\"1280\"");
      assert.match(canvasMatch[0], /\bheight=["']1024["']/i, "MU-201CR <canvas> must declare height=\"1024\"");
      assert.doesNotMatch(canvasMatch[0], /\baria-live=/i, "<canvas> must NOT carry aria-live attribute");

      assert.match(html, /aria-live=["']polite["']/i, "Console must provide an aria-live=\"polite\" status region");
      assert.match(html, /RCU-014/i, "HTML console must include RCU-014 control deck support");
      assert.match(html, /RCU-015/i, "HTML console must include RCU-015 compact trackball variant switch");
      assert.match(html, /(?:\/web\/far2127\/|\.\/)styles\.css/i, "HTML must link web/far2127/styles.css");
      assert.match(html, /(?:\/web\/far2127\/|\.\/)app\.mjs/i, "HTML must load web/far2127/app.mjs as module");
    },
  },

  {
    id: "T1-187",
    name: "web/far2127/styles.css Enforces Focus Mode, Fullscreen, >=44px Touch Targets, Reduced-Motion & Forced-Colors",
    features: ["F36"],
    edgeCases: [],
    async run() {
      const css = await readWorkspaceText("web/far2127/styles.css");

      assert.match(css, /:focus-visible\b/, "styles.css must define :focus-visible keyboard focus styling");
      assert.match(
        css,
        /min-(?:height|width)\s*:\s*(?:4[4-9]|[5-9]\d|\d{3,})px|min-(?:height|width)\s*:\s*(?:2\.75|2\.[89]|[3-9](?:\.\d+)?)rem/i,
        "styles.css must enforce >= 44px (2.75rem) touch target dimensions",
      );

      // Exact Windows Headless Chrome reduced-motion guardrail (PROJECT.md §194)
      const reducedMatch = css.match(/@media\s*\([^)]*prefers-reduced-motion\s*:\s*reduce[^)]*\)\s*\{[\s\S]*?\n\}/i)
        ?? css.match(/@media\s*\([^)]*prefers-reduced-motion\s*:\s*reduce[^)]*\)\s*\{[\s\S]*?transition\s*:\s*none\s*!important/i);
      assert.ok(reducedMatch, "styles.css must define @media (prefers-reduced-motion: reduce)");
      assert.match(
        reducedMatch[0],
        /transition\s*:\s*none\s*!important/i,
        "@media (prefers-reduced-motion: reduce) MUST enforce transition: none !important",
      );

      assert.match(css, /@media\s*\([^)]*forced-colors\s*:\s*active[^)]*\)/i, "styles.css must include @media (forced-colors: active)");
      assert.match(css, /\[hidden\]/, "styles.css must include [hidden] visibility rule");
      assert.match(css, /focus-mode|is-focus|data-focus/i, "styles.css must include Focus Mode layout styling");
    },
  },

  {
    id: "T1-188",
    name: "web/far2127/ppi-renderer.mjs Exports Callable SXGA 1280x1024 Dual-Buffer Renderer with Zero Banned APIs",
    features: ["F36"],
    edgeCases: [],
    async run() {
      const src = await readWorkspaceText("web/far2127/ppi-renderer.mjs");
      assertNoBannedApis(src, "web/far2127/ppi-renderer.mjs", {pureEsm: false});

      assert.match(src, /radar-signal\.mjs|evaluateFar2127PolarEchoGrid/, "ppi-renderer.mjs must integrate polar radar signal engine");
      assert.match(src, /FAR2127_SCREEN_GEOMETRY|1280/, "ppi-renderer.mjs must reference SXGA 1280x1024 geometry");
      assert.match(src, /createElement\s*\(\s*["']canvas["']\s*\)|OffscreenCanvas/, "ppi-renderer.mjs must use offscreen canvas dual-buffering");
      assert.match(src, /trail/i, "ppi-renderer.mjs must support target trail rendering");

      // Dynamically import module under safe optional document stub if Node lacks global document
      const hadDocument = Object.hasOwn(globalThis, "document");
      const prevDocument = globalThis.document;
      if (!hadDocument) {
        globalThis.document = {
          createElement: () => ({
            width: 1280,
            height: 1024,
            getContext: () => ({
              clearRect() {},
              fillRect() {},
              strokeRect() {},
              beginPath() {},
              arc() {},
              moveTo() {},
              lineTo() {},
              closePath() {},
              stroke() {},
              fill() {},
              fillText() {},
              save() {},
              restore() {},
              clip() {},
              drawImage() {},
              setLineDash() {},
              createImageData: (w, h) => ({width: w, height: h, data: new Uint8ClampedArray(w * h * 4)}),
              putImageData() {},
              measureText: () => ({width: 10}),
            }),
          }),
        };
      }
      try {
        const mod = await loadPpiRenderer();
        const fnExports = Object.entries(mod).filter(([, v]) => typeof v === "function");
        assert.ok(fnExports.length >= 1, "web/far2127/ppi-renderer.mjs must export at least one callable renderer function");
      } finally {
        if (hadDocument) {
          globalThis.document = prevDocument;
        } else {
          delete globalThis.document;
        }
      }
    },
  },

  // =========================================================================
  // Feature F37: 5-Tab D15 Instructor Platform, 4 Scenarios, 8 Lessons & Replay
  // =========================================================================
  {
    id: "T1-189",
    name: "Independent 5-Tab WAI-ARIA D15 Instructor Platform Strictly Outside MU-201CR Bezel",
    features: ["F37"],
    edgeCases: [],
    async run() {
      const html = await readWorkspaceText("web/far2127/index.html");
      const asideMatch = html.match(/<aside\b[^>]*>[\s\S]*?<\/aside>/i);
      assert.ok(asideMatch, "web/far2127/index.html must contain an <aside> for the D15 Instructor Platform");

      const asideIdx = html.indexOf(asideMatch[0]);
      const beforeAside = html.slice(0, asideIdx);
      assert.doesNotMatch(beforeAside, /role=["'](?:tablist|tab|tabpanel)["']/i, "MU-201CR hardware bezel must NOT contain instructor WAI-ARIA tabs");

      const asideHtml = asideMatch[0];
      assert.match(asideHtml, /role=["']tablist["']/i, "D15 <aside> must declare role=\"tablist\"");
      const tabMatches = asideHtml.match(/role=["']tab["']/gi) ?? [];
      const panelMatches = asideHtml.match(/role=["']tabpanel["']/gi) ?? [];
      assert.equal(tabMatches.length, 5, `D15 Instructor Platform must declare exact 5 role="tab" elements, got ${tabMatches.length}`);
      assert.equal(panelMatches.length, 5, `D15 Instructor Platform must declare exact 5 role="tabpanel" elements, got ${panelMatches.length}`);

      for (const tabLabel of [/Phiên/i, /Trợ giúp/i, /Tình huống/i, /Bài học/i, /Nguồn/i]) {
        assert.match(asideHtml, tabLabel, `D15 5-tab platform missing Vietnamese tab label ${tabLabel}`);
      }
      assert.match(html, /replay|xuất|export|nhập|import/i, "Instructor platform must include JSON settings/replay export-import controls");
    },
  },

  {
    id: "T1-190",
    name: "scenarios.mjs Exports All 4 Frozen Core Scenarios, Bridge Sync Scenario & Non-Mutating Custom Builder",
    features: ["F37"],
    edgeCases: [],
    async run() {
      const {
        FAR2127_SCENARIOS,
        FAR2127_BRIDGE_SYNC_SCENARIO,
        getFar2127ScenarioById,
        createCustomFar2127Scenario,
      } = await loadScenarios();

      assert.equal(FAR2127_SCENARIOS.length, 4, `Expected 4 core FAR-2127 scenarios, got ${FAR2127_SCENARIOS.length}`);
      assertDeepFrozen(FAR2127_SCENARIOS, "FAR2127_SCENARIOS");
      assert.deepEqual(
        FAR2127_SCENARIOS.map(s => s.id),
        [...EXPECTED_FAR2127_SCENARIO_IDS],
        "FAR2127_SCENARIOS IDs must match PROJECT.md exactly",
      );

      for (const id of EXPECTED_FAR2127_SCENARIO_IDS) {
        const resolved = getFar2127ScenarioById(id);
        assert.ok(resolved && resolved.id === id, `getFar2127ScenarioById("${id}") must resolve matching scenario`);
      }

      assert.equal(
        FAR2127_BRIDGE_SYNC_SCENARIO.id,
        DEFAULT_BRIDGE_WORLD_SCENARIO.id,
        "FAR2127_BRIDGE_SYNC_SCENARIO must wrap DEFAULT_BRIDGE_WORLD_SCENARIO",
      );

      // Verify all 5 scenarios execute cleanly through unmodified maritime-world.mjs
      for (const sc of [...FAR2127_SCENARIOS, FAR2127_BRIDGE_SYNC_SCENARIO]) {
        const ws0 = initialMaritimeWorldState(sc);
        const ws5 = advanceMaritimeWorld(sc, ws0, 5);
        const bus = projectMaritimeSensorBus(sc, ws5);
        assert.equal(ws5.simTick, 5);
        assert.equal(bus.sentences.length, 7, `Scenario ${sc.id} must produce 7 core NMEA bus sentences`);
      }

      // Non-mutating deeply frozen custom builder
      const base = FAR2127_SCENARIOS[0];
      const baseFp = fingerprint(base);
      const custom = createCustomFar2127Scenario(base, {
        hdgDeg: 135,
        sogKn: 14,
        ownship: {hdgDeg: 135, cogDeg: 135, sogKn: 14},
      });
      assert.equal(fingerprint(base), baseFp, "createCustomFar2127Scenario must never mutate base scenario");
      assertDeepFrozen(custom, "customScenario");
      const customWs = initialMaritimeWorldState(custom);
      assert.equal(customWs.ownship.hdgDeg, 135, "Custom scenario must apply ownship heading override");
      assert.equal(customWs.ownship.sogKn, 14, "Custom scenario must apply ownship speed override");
    },
  },

  {
    id: "T1-191",
    name: "lessons.mjs Exports Exact 8 Frozen Training Lessons (FAR2127-LEARN-01..08) Under Training-Only Hold",
    features: ["F37"],
    edgeCases: [],
    async run() {
      const {FAR2127_TRAINING_LESSONS, assessFar2127Lesson} = await loadLessons();
      assert.equal(typeof assessFar2127Lesson, "function", "assessFar2127Lesson must be exported as a function");
      assert.equal(FAR2127_TRAINING_LESSONS.length, 8, `Expected exact 8 graded lessons, got ${FAR2127_TRAINING_LESSONS.length}`);
      assertDeepFrozen(FAR2127_TRAINING_LESSONS, "FAR2127_TRAINING_LESSONS");
      assert.deepEqual(
        FAR2127_TRAINING_LESSONS.map(l => l.id),
        [...EXPECTED_FAR2127_LESSON_IDS],
        "Lesson IDs must match FAR2127-LEARN-01..08 exactly",
      );

      for (const lesson of FAR2127_TRAINING_LESSONS) {
        const title = lesson.title ?? lesson.titleVi ?? lesson.name;
        assert.ok(typeof title === "string" && title.trim().length > 0, `Lesson ${lesson.id} missing non-empty title`);
        assert.notEqual(lesson.hardwareValidated, true, `Lesson ${lesson.id} must not claim hardwareValidated=true`);
        assert.notEqual(lesson.releaseApproved, true, `Lesson ${lesson.id} must not claim releaseApproved=true`);
      }
    },
  },

  {
    id: "T1-192",
    name: "Graded Lessons FAR2127-LEARN-01..04 Deterministic Probe & Session Assessment (Baseline Fail vs Workflow Progress)",
    features: ["F37"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_BOXES}, model, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}, {FAR2127_TRAINING_LESSONS, assessFar2127Lesson}] = await Promise.all([
        loadSpec(),
        loadModel(),
        loadAdapter(),
        loadScenarios(),
        loadLessons(),
      ]);

      const workflows = {
        "FAR2127-LEARN-01": drv => {
          bootToTx(drv);
          drv.press("range_plus");
          drv.rotate("gain", 6);
          drv.rotate("ac_sea", 4);
          drv.rotate("ac_rain", 4);
          drv.tick(3);
        },
        "FAR2127-LEARN-02": drv => {
          bootToTx(drv);
          drv.press("mode");
          drv.clickScreenBox("tm_rm", FAR2127_SCREEN_BOXES);
          drv.clickScreenBox("tm_rm", FAR2127_SCREEN_BOXES);
          drv.press("off_center");
          drv.clickScreenBox("trail_time", FAR2127_SCREEN_BOXES);
          drv.clickScreenBox("trail_mode", FAR2127_SCREEN_BOXES);
          drv.tick(4);
        },
        "FAR2127-LEARN-03": drv => {
          bootToTx(drv);
          drv.press("ebl_on");
          drv.rotate("ebl", 12);
          drv.press("vrm_on");
          drv.rotate("vrm", 10);
          drv.touch(620, 400, "move");
          drv.press("ebl_offset");
          drv.clickScreenBox("ebl2", FAR2127_SCREEN_BOXES);
          drv.clickScreenBox("vrm2", FAR2127_SCREEN_BOXES);
          drv.tick(2);
        },
        "FAR2127-LEARN-04": drv => {
          bootToTx(drv);
          drv.holdPress("index_line", 200);
          drv.touch(590, 430, "move");
          drv.press("enter_mark");
          patchSettingsSafe(drv, model, target => {
            trySetSettingByCandidates(
              target,
              [/^radarMapEnabled$/i, /^radarMap$/i, /^mapEnabled$/i],
              [[[/^radarMap$/i, /^map$/i, /^plotter$/i], [/^enabled$/i, /^visible$/i]]],
              cur => (typeof cur === "object" && cur !== null ? {...cur, enabled: true} : true),
            );
          });
          drv.tick(2);
        },
      };

      for (const lessonId of ["FAR2127-LEARN-01", "FAR2127-LEARN-02", "FAR2127-LEARN-03", "FAR2127-LEARN-04"]) {
        const meta = FAR2127_TRAINING_LESSONS.find(l => l.id === lessonId);
        const scen = FAR2127_SCENARIOS.find(s => s.id === meta?.scenarioId) ?? FAR2127_SCENARIOS[0];
        const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: scen});

        // 1. Powered-off baseline must NEVER rubber-stamp pass
        const baseRes = assessFar2127Lesson(lessonId, drv.bridge, {scenario: scen});
        const m0 = readAssessmentMetrics(baseRes, `${lessonId}:baseline`);
        assert.equal(m0.passed, false, `${lessonId} MUST fail on fresh powered-off baseline (anti-rubber-stamp)`);

        // 2. Execute domain workflow, verify replay, and confirm strict measurable progress
        workflows[lessonId](drv);
        drv.verifyReplay();

        const res1 = assessFar2127Lesson(lessonId, drv.bridge, {scenario: scen});
        const res2 = assessFar2127Lesson(lessonId, drv.bridge, {scenario: scen});
        assert.deepEqual(res1, res2, `${lessonId} assessment must be strictly deterministic across repeated calls`);
        const m1 = readAssessmentMetrics(res1, `${lessonId}:workflow`);
        assert.ok(
          m1.passed === true || m1.score > m0.score || m1.passedChecks > m0.passedChecks,
          `${lessonId} workflow must show genuine grading progress over OFF baseline (before=${JSON.stringify(m0)}, after=${JSON.stringify(m1)})`,
        );

        // 3. Direct probeFar2127 call must also produce valid canonical assessment
        const probeRes = assessFar2127Lesson(lessonId, model.probeFar2127(drv.state()), {scenario: scen});
        readAssessmentMetrics(probeRes, `${lessonId}:probeDirect`);
      }
    },
  },

  {
    id: "T1-193",
    name: "Graded Lessons FAR2127-LEARN-05..08 Deterministic Probe & Session Assessment (ARPA/Trial/AIS/Alarms)",
    features: ["F37"],
    edgeCases: [],
    async run() {
      const [{FAR2127_SCREEN_BOXES, FAR2127_SCREEN_GEOMETRY}, model, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}, {FAR2127_TRAINING_LESSONS, assessFar2127Lesson}] = await Promise.all([
        loadSpec(),
        loadModel(),
        loadAdapter(),
        loadScenarios(),
        loadLessons(),
      ]);

      const acquireClosest = drv => {
        drv.fixture("fastArpaAcq", true);
        const w = drv.world();
        const scaleNm = getRangeInfo(drv).rangeNm;
        const tgt = w.targets.find(t => computeEncounterKinematics(w.ownship, t).rangeNm < scaleNm * 0.85) ?? w.targets[0];
        if (tgt) {
          const px = targetToPpiPixel(FAR2127_SCREEN_GEOMETRY, w.ownship, tgt, scaleNm, getPresentationInfo(drv).presentationMode);
          drv.touch(px.x, px.y, "move");
          drv.press("acq");
        }
      };

      const workflows = {
        "FAR2127-LEARN-05": drv => {
          bootToTx(drv, {useSkipWarmup: true});
          acquireClosest(drv);
          drv.tick(5);
          drv.press("vector_mode");
          drv.press("vector_time");
          drv.clickScreenBox("past_posn", FAR2127_SCREEN_BOXES);
        },
        "FAR2127-LEARN-06": drv => {
          bootToTx(drv, {useSkipWarmup: true});
          acquireClosest(drv);
          drv.tick(5);
          drv.press("target_data");
          drv.clickScreenBox("trial", FAR2127_SCREEN_BOXES);
          drv.tick(2);
        },
        "FAR2127-LEARN-07": drv => {
          bootToTx(drv, {useSkipWarmup: true});
          if (!getAisInfo(drv).enabled) drv.clickScreenBox("ais", FAR2127_SCREEN_BOXES);
          acquireClosest(drv);
          patchSettingsSafe(drv, model, target => {
            trySetSettingByCandidates(
              target,
              [/^fusionEnabled$/i, /^targetFusion$/i, /^aisFusion$/i],
              [[[/^fusion$/i, /^ais$/i], [/^enabled$/i, /^fusionEnabled$/i]]],
              true,
            );
          });
          drv.press("target_list");
          drv.tick(4);
        },
        "FAR2127-LEARN-08": drv => {
          bootToTx(drv, {useSkipWarmup: true});
          drv.fixture("sartBeaconActive", true);
          drv.fixture("fastWatchTimer", true);
          drv.clickScreenBox("guard1", FAR2127_SCREEN_BOXES);
          drv.clickScreenBox("watch", FAR2127_SCREEN_BOXES);
          patchSettingsSafe(drv, model, target => {
            trySetSettingByCandidates(target, [/^sart$/i, /^sartMode$/i], [[[/^dsp$/i], [/^sart$/i]]], true);
            trySetSettingByCandidates(target, [/^pm31$/i, /^pmEnabled$/i, /^performanceMonitor$/i], [[[/^pm31$/i, /^test$/i], [/^enabled$/i, /^active$/i]]], true);
          });
          drv.tick(5);
          drv.press("alarm_ack");
        },
      };

      for (const lessonId of ["FAR2127-LEARN-05", "FAR2127-LEARN-06", "FAR2127-LEARN-07", "FAR2127-LEARN-08"]) {
        const meta = FAR2127_TRAINING_LESSONS.find(l => l.id === lessonId);
        const fallbackIdx = lessonId === "FAR2127-LEARN-08" ? 3 : 2;
        const scen = FAR2127_SCENARIOS.find(s => s.id === meta?.scenarioId) ?? FAR2127_SCENARIOS[fallbackIdx];
        const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: scen});

        const baseRes = assessFar2127Lesson(lessonId, drv.bridge, {scenario: scen});
        const m0 = readAssessmentMetrics(baseRes, `${lessonId}:baseline`);
        assert.equal(m0.passed, false, `${lessonId} MUST fail on fresh powered-off baseline`);

        workflows[lessonId](drv);
        drv.verifyReplay();

        const res1 = assessFar2127Lesson(lessonId, drv.bridge, {scenario: scen});
        const res2 = assessFar2127Lesson(lessonId, drv.bridge, {scenario: scen});
        assert.deepEqual(res1, res2, `${lessonId} assessment must be strictly deterministic`);
        const m1 = readAssessmentMetrics(res1, `${lessonId}:workflow`);
        assert.ok(
          m1.passed === true || m1.score > m0.score || m1.passedChecks > m0.passedChecks,
          `${lessonId} workflow must show genuine grading progress over OFF baseline (before=${JSON.stringify(m0)}, after=${JSON.stringify(m1)})`,
        );

        const probeRes = assessFar2127Lesson(lessonId, model.probeFar2127(drv.state()), {scenario: scen});
        readAssessmentMetrics(probeRes, `${lessonId}:probeDirect`);
      }
    },
  },

  {
    id: "T1-194",
    name: "Settings Codec Round-Trip, Single & Bridge Session Replay Determinism & probeFar2127 Parity",
    features: ["F37"],
    edgeCases: [],
    async run() {
      const [{FAR2127_ID}, model, {FAR2127_ADAPTER}, {FAR2127_SCENARIOS}] = await Promise.all([
        loadSpec(),
        loadModel(),
        loadAdapter(),
        loadScenarios(),
      ]);
      const scen = FAR2127_SCENARIOS[0];

      // 1. probeFar2127 === adapter.probe parity across OFF -> WARMUP -> STBY -> TX
      const drv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: scen});
      drv.assertProbeParity(model.probeFar2127);
      stableSerialize(model.probeFar2127(drv.state()));

      drv.fixture("fastWarmup", true);
      drv.holdPress("power", 150);
      assert.equal(getPowerMode(drv), "warmup");
      drv.assertProbeParity(model.probeFar2127);

      drv.tick(5);
      assert.equal(getPowerMode(drv), "standby");
      drv.assertProbeParity(model.probeFar2127);

      drv.press("stby_tx");
      assert.equal(getPowerMode(drv), "transmit");
      drv.assertProbeParity(model.probeFar2127);

      // 2. Settings codec encode -> decode -> restore-settings round-trip onto fresh session
      drv.press("range_plus");
      drv.rotate("gain", 6);
      drv.press("ebl_on");
      const expectedRange = getRangeInfo(drv).rangeNm;
      const encoded = model.encodeFar2127Settings(drv.state());
      const decoded = model.decodeFar2127Settings(encoded);
      const settingsObj = unwrapSettingsObject(decoded);

      const freshDrv = createFarBridgeDriver({adapter: FAR2127_ADAPTER, scenario: scen});
      freshDrv.restoreSettings(settingsObj);
      bootToTx(freshDrv, {useSkipWarmup: true});
      assert.equal(getRangeInfo(freshDrv).rangeNm, expectedRange, "Restored settings must preserve configured rangeNm");
      freshDrv.assertCanonicalState();
      freshDrv.verifyReplay();

      // 3. Single-device session createReplayEnvelope -> replay determinism
      const single = createFarSingleDriver({adapter: FAR2127_ADAPTER, scenario: scen});
      single.powerOnToTransmit({fastWarmup: true});
      single.press("range_minus");
      single.rotate("gain", -4);
      single.press("vrm_on");
      single.rotate("vrm", 8);
      single.tick(4);
      single.assertCanonicalState();
      single.assertProbeParity(model.probeFar2127);
      const {envelope} = single.verifyReplay();
      assert.equal(envelope.envelopeVersion, 7, "Single replay envelope must conform to REPLAY_ENVELOPE_VERSION=7");
      assert.equal(envelope.deviceId, FAR2127_ID, `Single replay envelope deviceId must equal ${FAR2127_ID}`);
    },
  },

  // =========================================================================
  // Feature F38: Server Route, Standalone Offline Bundle, Launcher, Register, Isolation & CI
  // =========================================================================
  {
    id: "T1-195",
    name: "Live Loopback Server Serves /far2127 & /far2127/ with HTTP 200, Exact HTML & Strict Offline CSP",
    features: ["F38"],
    edgeCases: [],
    timeoutMs: 25000,
    async run() {
      const sourceHtml = await readWorkspaceText("web/far2127/index.html");
      await withLoopbackServer(async srv => {
        for (const route of ["/far2127", "/far2127/"]) {
          const res = await srv.assertStrictSecurityHeaders(route);
          assert.equal(res.status, 200);
          assert.equal(res.text, sourceHtml, `${route} response body must strictly match web/far2127/index.html`);
          assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
          assert.match(res.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
          assert.equal(res.headers.get("cache-control"), "no-store");
        }
        // Non-regression: FCV-588 (/) and MDC-2060 (/mdc2060) remain HTTP 200
        await srv.assertHttpOk("/");
        await srv.assertHttpOk("/mdc2060");
      });
    },
  },

  {
    id: "T1-196",
    name: "tools/build_far2127_standalone.mjs --check Dry-Run Passes & Imports Cleanly",
    features: ["F38"],
    edgeCases: [],
    timeoutMs: 25000,
    async run() {
      await requireWorkspaceFile("tools/build_far2127_standalone.mjs");
      const bundlerMod = await loadBundler();
      assert.ok(bundlerMod && typeof bundlerMod === "object", "tools/build_far2127_standalone.mjs must import cleanly as ESM");

      const checkOut = execFileSync(
        process.execPath,
        ["tools/build_far2127_standalone.mjs", "--check"],
        {cwd: REPO_ROOT, encoding: "utf8", timeout: 20000},
      );
      assert.ok(checkOut.trim().length > 0, "--check CLI must produce non-empty verification output");

      // If stdout is JSON (non-frozen per AF-12), verify reported metrics cleanly
      let parsed = null;
      try {
        parsed = JSON.parse(checkOut.trim());
      } catch {
        // Plain-text output is equally valid per AF-12
      }
      if (parsed && typeof parsed === "object") {
        if (typeof parsed.status === "string") {
          assert.match(parsed.status, /PASS|OK/i, `Unexpected --check status: ${parsed.status}`);
        }
        if (typeof parsed.bytes === "number") {
          assert.ok(parsed.bytes > 50000, `Standalone bundle bytes too small: ${parsed.bytes}`);
        }
        if (typeof parsed.sha256 === "string") {
          assert.match(parsed.sha256, /^[0-9a-f]{64}$/i, `Invalid SHA-256 digest: ${parsed.sha256}`);
        }
      }
    },
  },

  {
    id: "T1-197",
    name: "tools/build_far2127_standalone.mjs Builds Deterministic Self-Contained Offline HTML with far2127:// Import Map & Strict CSP",
    features: ["F38"],
    edgeCases: [],
    timeoutMs: 25000,
    async run() {
      await requireWorkspaceFile("tools/build_far2127_standalone.mjs");
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "far2127-e2e-t1-"));
      try {
        const out1 = path.join(tmpDir, "run1.html");
        const out2 = path.join(tmpDir, "run2.html");
        execFileSync(process.execPath, ["tools/build_far2127_standalone.mjs", "--out", out1], {cwd: REPO_ROOT, encoding: "utf8", timeout: 20000});
        execFileSync(process.execPath, ["tools/build_far2127_standalone.mjs", "--out", out2], {cwd: REPO_ROOT, encoding: "utf8", timeout: 20000});

        const html1 = await readFile(out1, "utf8");
        const html2 = await readFile(out2, "utf8");
        assert.equal(html1, html2, "Standalone bundler output must be byte-for-byte deterministic across runs");
        assert.ok(html1.length > 50000, `Standalone HTML unexpectedly small (${html1.length} bytes)`);
        assert.match(html1, /^<!doctype html>/i, "Standalone HTML must start with <!doctype html>");
        assert.match(
          html1,
          /<meta[^>]+http-equiv=["']Content-Security-Policy["'][^>]*connect-src 'none'/i,
          "Standalone HTML must inject offline CSP meta tag with connect-src 'none'",
        );

        const mapIdx = html1.search(/<script\s+type=["']importmap["']>/i);
        const modIdx = html1.search(/<script\s+type=["']module["']>/i);
        assert.ok(mapIdx > 0 && modIdx > mapIdx, '<script type="importmap"> must precede <script type="module">');
        assert.match(html1, /far2127:\/\//, "Standalone importmap must use far2127:// module specifiers");
        assert.match(html1, /data:text\/javascript;base64,/i, "Standalone importmap must inline Base64 data:text/javascript modules");
        assert.match(html1, /<style[\s>]/i, "Standalone HTML must inline <style> CSS");
        assert.match(
          html1,
          /PUBLIC REFERENCE \/ NOT HARDWARE VALIDATED \/ TRAINING ONLY/i,
          "Standalone HTML must preserve mandatory legal/training-only notice",
        );
        assert.doesNotMatch(
          html1,
          /<(?:script|link)\b[^>]*(?:src|href)=["'](?:\/web\/|\/src\/|https?:\/\/)/i,
          "Standalone HTML must contain ZERO external /web/, /src/, or http(s):// script/link tags",
        );
      } finally {
        await rm(tmpDir, {recursive: true, force: true});
      }
    },
  },

  {
    id: "T1-198",
    name: "Chay-FAR2127.bat Windows 1-Click Launcher & package.json FAR-2127 Scripts Contract",
    features: ["F38"],
    edgeCases: [],
    async run() {
      const [pkg, bat] = await Promise.all([
        readWorkspaceJson("package.json"),
        readWorkspaceText("Chay-FAR2127.bat"),
      ]);

      assert.equal(Object.keys(pkg.dependencies ?? {}).length, 0, "package.json must maintain zero (0) third-party runtime dependencies");
      assert.match(
        String(pkg.scripts?.["build:standalone:far2127"] ?? ""),
        /tools\/build_far2127_standalone\.mjs/,
        'package.json scripts["build:standalone:far2127"] must invoke tools/build_far2127_standalone.mjs',
      );
      assert.match(
        String(pkg.scripts?.["test:e2e:far2127"] ?? ""),
        /tools\/run_far2127_e2e\.mjs/,
        'package.json scripts["test:e2e:far2127"] must invoke tools/run_far2127_e2e.mjs',
      );

      assert.match(bat, /EnableDelayedExpansion/i, "Chay-FAR2127.bat must enable DelayedExpansion");
      assert.match(bat, /%25/, "Chay-FAR2127.bat must escape % as %25 in file URI");
      assert.match(bat, /%23/, "Chay-FAR2127.bat must escape # as %23 in file URI");
      assert.match(bat, /%20/, "Chay-FAR2127.bat must escape spaces as %20 in file URI");
      assert.match(bat, /dist\\FAR-2127-Standalone\.html/i, "Chay-FAR2127.bat must target dist\\FAR-2127-Standalone.html");
      assert.match(bat, /tools\\build_far2127_standalone\.mjs/i, "Chay-FAR2127.bat must invoke tools\\build_far2127_standalone.mjs when needed");
      assert.match(bat, /--app=/i, "Chay-FAR2127.bat must launch Chrome/Edge with --app=");
      assert.match(bat, /http:\/\/127\.0\.0\.1:4173\/far2127/i, "Chay-FAR2127.bat must provide local server fallback to /far2127");
    },
  },

  {
    id: "T1-199",
    name: "docs/evidence/device-register.json Index 2 Lockstep Registration Under HOLD Matching FAR2127_ADAPTER",
    features: ["F38"],
    edgeCases: [],
    async run() {
      const [reg, {FAR2127_ADAPTER}] = await Promise.all([
        readWorkspaceJson("docs/evidence/device-register.json"),
        loadAdapter(),
      ]);

      assert.equal(reg.schemaVersion, 1, "device-register.json schemaVersion must remain 1");
      assert.equal(reg.devices.length, 6, "device-register.json must preserve exact 6 device slots");
      assert.equal(reg.devices[0].profileId, "furuno.fcv588.cv588e", "Index 0 must remain FCV-588");
      assert.equal(reg.devices[1].profileId, "koden.mdc2060.mrd104", "Index 1 must remain MDC-2060");

      const far = reg.devices[2];
      assert.equal(far.profileId, "furuno.far2127.rcu014_015");
      assert.equal(far.profileId, FAR2127_ADAPTER.id, "Register index 2 profileId must match FAR2127_ADAPTER.id");
      assert.equal(far.manufacturer, "FURUNO");
      assert.equal(far.model, "FAR-2127");
      assert.equal(far.deviceClass, "radar");
      assert.equal(far.profileRevision, "public-reference-v1");
      assert.equal(far.profileRevision, FAR2127_ADAPTER.revision, "Register index 2 profileRevision must match FAR2127_ADAPTER.revision");
      assert.equal(far.controllerVariant, "RCU-014/RCU-015");
      assert.equal(far.firmwareVersion, null);
      assert.equal(far.evidenceStatus, "public-reference-hardware-unverified");
      assert.equal(far.releaseApproval, "HOLD");
      assert.equal(far.implementationStatus, "F1_PUBLIC_REFERENCE_PARTIAL");
      assert.equal(far.assetLicenseClearance, false);
    },
  },

  {
    id: "T1-200",
    name: "CI Workflow, README.md Documentation & tools/verify_public_runtime_assets.mjs Repo-Wide Asset Policy Pass",
    features: ["F38"],
    edgeCases: [],
    timeoutMs: 25000,
    async run() {
      const [ciYaml, readme] = await Promise.all([
        readWorkspaceText(".github/workflows/ci.yml"),
        readWorkspaceText("README.md"),
      ]);

      assert.match(ciYaml, /build_far2127_standalone\.mjs\s+--check/, "ci.yml must run build_far2127_standalone.mjs --check");
      assert.match(
        ciYaml,
        /build:standalone:far2127|build_far2127_standalone\.mjs(?!\s+--check)/,
        "ci.yml must build FAR-2127 standalone HTML (not only --check)",
      );
      assert.match(ciYaml, /test:e2e:far2127|run_far2127_e2e\.mjs/, "ci.yml must execute FAR-2127 E2E suite");

      assert.match(readme, /FURUNO FAR-2127/i, "README.md must document FURUNO FAR-2127");
      assert.match(readme, /Chay-FAR2127\.bat/, "README.md must document Chay-FAR2127.bat launcher");
      assert.match(readme, /build:standalone:far2127/, "README.md must document build:standalone:far2127 script");
      assert.match(readme, /\/far2127\b/, "README.md must document /far2127 route");
      assert.match(readme, /TRAINING ONLY|HOLD/i, "README.md must preserve TRAINING ONLY / HOLD compliance notice");

      const stdout = execFileSync(
        process.execPath,
        ["tools/verify_public_runtime_assets.mjs"],
        {cwd: REPO_ROOT, encoding: "utf8", timeout: 20000},
      );
      assert.match(stdout, /PUBLIC_RUNTIME_ASSET_POLICY_PASS/, "verify_public_runtime_assets.mjs CLI must pass");

      // Prove all 13 FAR-2127 runtime files are actually present & audited (prevents pre-M1 false pass!)
      const {auditPublicRuntimeAssets} = await loadFarModule("tools/verify_public_runtime_assets.mjs", ["auditPublicRuntimeAssets"]);
      const receipt = await auditPublicRuntimeAssets(REPO_ROOT);
      assert.equal(receipt.status, "PASS", `auditPublicRuntimeAssets must return PASS, got ${receipt.status}`);
      for (const reqPath of [
        "src/devices/far2127/spec.mjs",
        "src/devices/far2127/scenarios.mjs",
        "src/devices/far2127/radar-signal.mjs",
        "src/devices/far2127/i18n.mjs",
        "src/devices/far2127/arpa-ais.mjs",
        "src/devices/far2127/model.mjs",
        "src/devices/far2127/adapter.mjs",
        "src/devices/far2127/lessons.mjs",
        "web/far2127/index.html",
        "web/far2127/styles.css",
        "web/far2127/ppi-renderer.mjs",
        "web/far2127/input-controls.mjs",
        "web/far2127/app.mjs",
      ]) {
        assert.ok(receipt.paths.includes(reqPath), `auditPublicRuntimeAssets receipt must include ${reqPath}`);
      }
    },
  },
];
