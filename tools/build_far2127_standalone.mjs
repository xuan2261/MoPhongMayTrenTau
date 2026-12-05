/**
 * Zero-dependency ESM static bundler for FURUNO FAR-2127 standalone HTML.
 * Compiles web/far2127/index.html, web/far2127/styles.css, web/favicon.svg,
 * and all reachable ES modules in web/** and src/** into a single offline
 * file:// HTML document using native <script type="importmap"> + Base64 data:
 * module URLs.
 */
import {createHash} from "node:crypto";
import {realpathSync} from "node:fs";
import {lstat, mkdir, readdir, readFile, writeFile} from "node:fs/promises";
import path from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_OUT_REL = "dist/FAR-2127-Standalone.html";
const SPECIFIER_PREFIX = "far2127://";
const MAX_ASSET_BYTES = 4_000_000;
const INDEX_REL = "web/far2127/index.html";
const MIN_BUNDLED_MODULES = 15;

const ALLOWED_RUNTIME_EXT = Object.freeze({
  web: new Set([".html", ".mjs", ".js", ".css", ".svg"]),
  src: new Set([".mjs", ".js"]),
});

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return", "throw", "case", "default", "typeof", "void", "delete",
  "in", "instanceof", "new", "yield", "await", "else", "do",
  "debugger", "break", "continue",
]);

const CONTROL_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);
const BLOCK_PAREN_KEYWORDS = new Set(["switch", "catch"]);
const EXPR_PRECEDING_PUNCT = new Set([
  "=", "(", "[", ",", "?", "+", "-", "*", "/", "%", "&", "|", "^", "!", "~", "<", ">", "${", "...",
]);
const EXPR_PRECEDING_KEYWORDS = new Set([
  "return", "throw", "case", "typeof", "void", "delete",
  "in", "instanceof", "new", "yield", "await", "extends",
]);
const LINE_BREAK_EXPR_KEYWORDS = new Set(["return", "throw", "yield"]);
const METHOD_MODIFIER_KEYWORDS = new Set(["static", "async", "get", "set"]);
const CLASS_MEMBER_PRECEDING_PUNCT = new Set(["{", ";", "}", "]", ")", "++", "--"]);
const BINARY_CONT_SINGLE_PUNCT = new Set([
  ",", "(", "[", "?", ":", "*", "/", "%", "&", "|", "^", "<", ">", "=", "`",
]);
const LINE_TERMINATOR_RE = /[\n\r\u2028\u2029]/;

const ID_START_RE = /^[$_\p{ID_Start}]$/u;
const ID_CONTINUE_RE = /^[$_\u200C\u200D\p{ID_Continue}]$/u;

// Private lexical metadata WeakSets preserving the clean public `{type, value, start, end}` token shape.
const METHOD_IMPORT_TOKENS = new WeakSet();
const TOP_LEVEL_MODULE_TOKENS = new WeakSet();
const EXPR_BRACE_CLOSE_TOKENS = new WeakSet();

function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

function toPosix(p) {
  return p.replaceAll("\\", "/");
}

async function verifyRuntimeTree(rootDir) {
  for (const [tree, allowedExts] of Object.entries(ALLOWED_RUNTIME_EXT)) {
    const baseDir = path.join(rootDir, tree);
    const baseStat = await lstat(baseDir);
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
      throw new Error(`Forbidden hidden or symlink asset: ${tree}`);
    }
    async function walk(dir) {
      const entries = await readdir(dir, {withFileTypes: true});
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        const rel = toPosix(path.relative(rootDir, full));
        if (entry.name.startsWith(".") || entry.isSymbolicLink()) {
          throw new Error(`Forbidden hidden or symlink asset: ${rel}`);
        }
        if (entry.isDirectory()) {
          await walk(full);
          continue;
        }
        const ext = path.extname(entry.name).toLowerCase();
        if (!entry.isFile() || !allowedExts.has(ext)) {
          throw new Error(`Forbidden runtime asset type: ${rel}`);
        }
        const st = await lstat(full);
        if (st.isSymbolicLink() || st.size > MAX_ASSET_BYTES) {
          throw new Error(`Oversize or symlink runtime asset: ${rel}`);
        }
      }
    }
    await walk(baseDir);
  }
}

function isMemberOrPrivateAccess(token) {
  return token?.type === "punct" && (token.value === "." || token.value === "#");
}

function hasLineTerminatorBetween(source, startIdx, endIdx) {
  return LINE_TERMINATOR_RE.test(source.slice(startIdx, endIdx));
}

function isStatementBlockFrame(frame) {
  return frame.kind === "root" ||
    (frame.kind === "brace" && frame.braceKind === "block" && !frame.isModuleClause);
}

function isValueEndingToken(prev, prevPrev) {
  if (!prev) return false;
  if (
    prev.type === "number" ||
    prev.type === "string" ||
    prev.type === "template" ||
    prev.type === "regex"
  ) {
    return true;
  }
  if (prev.type === "punct") {
    return prev.value === ")" || prev.value === "]" || prev.value === "}" ||
      prev.value === "++" || prev.value === "--";
  }
  if (prev.type === "ident") {
    return isMemberOrPrivateAccess(prevPrev) || !EXPR_PRECEDING_KEYWORDS.has(prev.value);
  }
  return false;
}

function isBinaryContinuationAt(source, idx) {
  const ch = source[idx];
  if (BINARY_CONT_SINGLE_PUNCT.has(ch)) return true;
  if (ch === ".") return !(source[idx + 1] === "." && source[idx + 2] === ".");
  if (ch === "+") return source[idx + 1] !== "+";
  if (ch === "-") return source[idx + 1] !== "-";
  if (ch === "!") return source[idx + 1] === "=";
  return false;
}

function canStartRegex(prevToken, prevPrevToken, prevCanStartRegex) {
  if (!prevToken) return true;
  if (prevCanStartRegex) return true;
  if (prevToken.type === "punct") {
    if (prevToken.value === ")" || prevToken.value === "}") {
      return false;
    }
    return prevToken.value !== "]" &&
      prevToken.value !== "++" &&
      prevToken.value !== "--";
  }
  if (prevToken.type === "ident") {
    if (isMemberOrPrivateAccess(prevPrevToken)) {
      return false;
    }
    return REGEX_PRECEDING_KEYWORDS.has(prevToken.value);
  }
  return false;
}

function readIdentEscape(source, index) {
  if (source[index] !== "\\" || source[index + 1] !== "u") return null;
  if (source[index + 2] === "{") {
    const close = source.indexOf("}", index + 3);
    if (close === -1 || close === index + 3) {
      throw new SyntaxError("Invalid Unicode escape sequence in identifier");
    }
    const hex = source.slice(index + 3, close);
    if (!/^[0-9a-fA-F]+$/.test(hex)) {
      throw new SyntaxError("Invalid Unicode escape sequence in identifier");
    }
    const cp = Number.parseInt(hex, 16);
    if (cp > 0x10ffff) {
      throw new SyntaxError("Invalid Unicode escape sequence in identifier");
    }
    return {char: String.fromCodePoint(cp), end: close + 1};
  }
  const hex = source.slice(index + 2, index + 6);
  if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
    throw new SyntaxError("Invalid Unicode escape sequence in identifier");
  }
  const cp = Number.parseInt(hex, 16);
  return {char: String.fromCodePoint(cp), end: index + 6};
}

function isMemberHeaderPosition(source, tokens, endIndex, currentFrame, targetStart) {
  const prev = tokens[endIndex - 1];
  if (isMemberOrPrivateAccess(prev)) return true;
  if (currentFrame.braceKind !== "object" && currentFrame.braceKind !== "class") {
    return false;
  }
  let p = endIndex - 1;
  let headerStart = targetStart;
  let hasStar = false;
  let hasModifier = false;

  if (p >= 0 && tokens[p].type === "punct" && tokens[p].value === "*") {
    hasStar = true;
    headerStart = tokens[p].start;
    p -= 1;
  }
  while (
    p >= 0 &&
    tokens[p].type === "ident" &&
    METHOD_MODIFIER_KEYWORDS.has(tokens[p].value) &&
    !isMemberOrPrivateAccess(tokens[p - 1])
  ) {
    const mod = tokens[p].value;
    if (hasStar && !hasModifier && (mod === "get" || mod === "set")) {
      break;
    }
    if (mod === "async" && hasLineTerminatorBetween(source, tokens[p].end, headerStart)) {
      break;
    }
    if (
      currentFrame.braceKind === "class" &&
      tokens[p - 1]?.type === "punct" &&
      !CLASS_MEMBER_PRECEDING_PUNCT.has(tokens[p - 1].value)
    ) {
      break;
    }
    hasModifier = true;
    headerStart = tokens[p].start;
    p -= 1;
  }
  if (p < 0) return false;
  const anchor = tokens[p];
  if (currentFrame.braceKind === "object") {
    return anchor.type === "punct" && (anchor.value === "{" || anchor.value === ",");
  }
  const hadNewlineBeforeHeader = hasLineTerminatorBetween(source, anchor.end, headerStart);
  // Class body: bare generator `*` cannot follow a field initializer via ASI
  if (hasStar && !hasModifier) {
    if (currentFrame.inClassFieldInit) return false;
    if (anchor.type === "punct") {
      if (anchor.value === "{" || anchor.value === ";") return true;
      if (anchor.value === "}") return !EXPR_BRACE_CLOSE_TOKENS.has(anchor);
      return anchor.value === "]" && hadNewlineBeforeHeader;
    }
    if (anchor.type === "ident") {
      return hadNewlineBeforeHeader &&
        (!EXPR_PRECEDING_KEYWORDS.has(anchor.value) || isMemberOrPrivateAccess(tokens[p - 1]));
    }
    return hadNewlineBeforeHeader;
  }
  if (anchor.type === "punct") {
    if (anchor.value === "{" || anchor.value === ";") return true;
    if (anchor.value === "}") return !EXPR_BRACE_CLOSE_TOKENS.has(anchor) || hadNewlineBeforeHeader;
    if (
      anchor.value === "]" ||
      anchor.value === ")" ||
      anchor.value === "++" ||
      anchor.value === "--"
    ) {
      return hadNewlineBeforeHeader;
    }
    return false;
  }
  if (anchor.type === "ident") {
    return hadNewlineBeforeHeader &&
      (!EXPR_PRECEDING_KEYWORDS.has(anchor.value) || isMemberOrPrivateAccess(tokens[p - 1]));
  }
  return hadNewlineBeforeHeader;
}

function isExprPosition(prev, prevPrev, hadLineTerminator, prevColonIsExpr, prevIsForOf, forBrace) {
  if (!prev) return false;
  if (prevIsForOf) return true;
  if (prev.type === "punct") {
    if (prev.value === ":") return prevColonIsExpr;
    if (prev.value === ">" && prevPrev?.type === "punct" && prevPrev.value === "=") {
      return !forBrace;
    }
    return EXPR_PRECEDING_PUNCT.has(prev.value);
  }
  if (prev.type === "ident") {
    if (isMemberOrPrivateAccess(prevPrev)) return false;
    if (forBrace && prev.value === "default" && prevPrev?.type === "ident" && prevPrev.value === "export") {
      return true;
    }
    if (EXPR_PRECEDING_KEYWORDS.has(prev.value)) {
      if (hadLineTerminator && LINE_BREAK_EXPR_KEYWORDS.has(prev.value)) {
        return false;
      }
      return true;
    }
    return false;
  }
  return false;
}

function scanTemplateSegment(source, startIndex) {
  let i = startIndex;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      return {end: i + 1, hasExpr: false};
    }
    if (ch === "$" && source[i + 1] === "{") {
      return {end: i + 2, hasExpr: true};
    }
    i += 1;
  }
  throw new SyntaxError("Unterminated template literal");
}

/**
 * Lexical scanner for ES module source code.
 * Accurately skips comments, regex literals, strings, and nested template literals
 * so import/export specifiers are extracted with exact character offsets.
 */
export function tokenizeModule(source) {
  const tokens = [];
  const makeFrame = ({
    kind,
    braceKind,
    isExpr = false,
    isControlHeader = false,
    isForHeader = false,
    braceAfterParen = null,
    isModuleClause = false,
  }) => ({
    kind,
    braceKind,
    isExpr,
    isControlHeader,
    isForHeader,
    forHeaderInvalidForOf: false,
    forHeaderSeenOf: false,
    braceAfterParen,
    isModuleClause,
    pendingFn: null,
    pendingClasses: [],
    ternaryDepth: 0,
    varDeclState: "none",
    inClassFieldInit: false,
    moduleDeclState: "none",
  });

  const rootFrame = makeFrame({kind: "root", braceKind: "block"});
  const delimiterStack = [rootFrame];
  let i = 0;
  const len = source.length;
  let hadLineTerminator = false;
  let prevCanStartRegex = true;
  let prevColonIsExpr = false;
  let prevIsForOf = false;
  let prevClosedParen = null;
  let lastAsyncCtx = null;

  const currentFrame = () => delimiterStack[delimiterStack.length - 1];
  const pushToken = (
    tok,
    {canStartRegexAfter = false, colonIsExpr = false, isForOf = false, closedParen = null} = {},
  ) => {
    tokens.push(tok);
    hadLineTerminator = false;
    prevCanStartRegex = canStartRegexAfter;
    prevColonIsExpr = colonIsExpr;
    prevIsForOf = isForOf;
    prevClosedParen = closedParen;
  };

  const resetAsiInitIfNeeded = (frame, isContinuation) => {
    if (!hadLineTerminator || isContinuation) return;
    const prev = tokens[tokens.length - 1];
    const prevPrev = tokens[tokens.length - 2];
    if (!isValueEndingToken(prev, prevPrev)) return;
    if (isStatementBlockFrame(frame) && frame.varDeclState === "inInit") {
      frame.varDeclState = "none";
    }
    if (frame.braceKind === "class" && frame.inClassFieldInit) {
      frame.inClassFieldInit = false;
    }
  };

  const resetAfterBindingIfNeeded = frame => {
    if (isStatementBlockFrame(frame) && frame.varDeclState === "afterBinding") {
      frame.varDeclState = "none";
    }
  };

  // ECMAScript §12.5 HashbangComment (valid strictly at index 0)
  if (len >= 2 && source[0] === "#" && source[1] === "!") {
    i = 2;
    while (
      i < len &&
      source[i] !== "\n" &&
      source[i] !== "\r" &&
      source[i] !== "\u2028" &&
      source[i] !== "\u2029"
    ) {
      i += 1;
    }
  }

  while (i < len) {
    const ch = source[i];

    // Whitespace (full ECMAScript WhiteSpace + LineTerminator set)
    if (/\s/.test(ch) || ch === "\uFEFF") {
      if (ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029") {
        hadLineTerminator = true;
      }
      i += 1;
      continue;
    }

    // Line comment (stops at LF, CR, LS U+2028, PS U+2029)
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (
        i < len &&
        source[i] !== "\n" &&
        source[i] !== "\r" &&
        source[i] !== "\u2028" &&
        source[i] !== "\u2029"
      ) {
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === "/" && source[i + 1] === "*") {
      const endComment = source.indexOf("*/", i + 2);
      if (endComment === -1) throw new SyntaxError("Unterminated block comment");
      if (LINE_TERMINATOR_RE.test(source.slice(i + 2, endComment))) {
        hadLineTerminator = true;
      }
      i = endComment + 2;
      continue;
    }

    // String literal (rejects unescaped LF/CR per ECMAScript; allows ES2019 U+2028/U+2029 & escaped line continuations)
    if (ch === "\"" || ch === "'") {
      const frame = currentFrame();
      resetAsiInitIfNeeded(frame, false);
      resetAfterBindingIfNeeded(frame);
      const quote = ch;
      const start = i;
      i += 1;
      let rawContent = "";
      while (i < len && source[i] !== quote) {
        const sc = source[i];
        if (sc === "\n" || sc === "\r") {
          throw new SyntaxError("Unterminated string literal");
        }
        if (sc === "\\") {
          const esc = source[i + 1];
          if (esc === undefined) throw new SyntaxError("Unterminated string escape");
          if (esc === "\r" && source[i + 2] === "\n") {
            i += 3;
            continue;
          }
          if (esc === "\n" || esc === "\r" || esc === "\u2028" || esc === "\u2029") {
            i += 2;
            continue;
          }
          if (esc === "n") {
            rawContent += "\n";
            i += 2;
            continue;
          }
          if (esc === "r") {
            rawContent += "\r";
            i += 2;
            continue;
          }
          if (esc === "t") {
            rawContent += "\t";
            i += 2;
            continue;
          }
          if (esc === "b") {
            rawContent += "\b";
            i += 2;
            continue;
          }
          if (esc === "f") {
            rawContent += "\f";
            i += 2;
            continue;
          }
          if (esc === "v") {
            rawContent += "\v";
            i += 2;
            continue;
          }
          if (esc === "0" && !(source[i + 2] >= "0" && source[i + 2] <= "9")) {
            rawContent += "\0";
            i += 2;
            continue;
          }
          if (esc === "x") {
            const hex2 = source.slice(i + 2, i + 4);
            if (!/^[0-9a-fA-F]{2}$/.test(hex2)) {
              throw new SyntaxError("Invalid hex escape sequence in string literal");
            }
            rawContent += String.fromCharCode(Number.parseInt(hex2, 16));
            i += 4;
            continue;
          }
          if (esc === "u") {
            if (source[i + 2] === "{") {
              const closeBrace = source.indexOf("}", i + 3);
              if (closeBrace === -1) {
                throw new SyntaxError("Unterminated Unicode code point escape");
              }
              const hexCp = source.slice(i + 3, closeBrace);
              if (!/^[0-9a-fA-F]+$/.test(hexCp)) {
                throw new SyntaxError("Invalid Unicode code point escape");
              }
              const cp = Number.parseInt(hexCp, 16);
              if (cp < 0 || cp > 0x10ffff) {
                throw new SyntaxError("Unicode code point escape out of range");
              }
              rawContent += String.fromCodePoint(cp);
              i = closeBrace + 1;
              continue;
            }
            const hex4 = source.slice(i + 2, i + 6);
            if (!/^[0-9a-fA-F]{4}$/.test(hex4)) {
              throw new SyntaxError("Invalid Unicode escape sequence in string literal");
            }
            rawContent += String.fromCharCode(Number.parseInt(hex4, 16));
            i += 6;
            continue;
          }
          rawContent += esc;
          i += 2;
          continue;
        }
        rawContent += sc;
        i += 1;
      }
      if (i >= len) throw new SyntaxError("Unterminated string literal");
      i += 1;

      let canStartRegexAfter = false;
      if (frame.kind === "root") {
        if (
          frame.moduleDeclState === "import-start" ||
          frame.moduleDeclState === "import-from" ||
          frame.moduleDeclState === "export-from"
        ) {
          canStartRegexAfter = true;
          frame.moduleDeclState = "none";
        } else if (frame.moduleDeclState === "export-star-as") {
          frame.moduleDeclState = "export-after-clause";
        } else {
          frame.moduleDeclState = "none";
        }
      }
      pushToken({type: "string", value: rawContent, start, end: i}, {canStartRegexAfter});
      continue;
    }

    // Template literal head
    if (ch === "`") {
      const frame = currentFrame();
      resetAfterBindingIfNeeded(frame);
      if (frame.kind === "root") frame.moduleDeclState = "none";
      const seg = scanTemplateSegment(source, i + 1);
      i = seg.end;
      if (seg.hasExpr) {
        delimiterStack.push(makeFrame({kind: "template", braceKind: "expr", isExpr: true}));
        pushToken({type: "punct", value: "${", start: seg.end - 2, end: seg.end});
      } else {
        pushToken({type: "template", value: "``", start: i - 1, end: i});
      }
      continue;
    }

    // Parentheses (tracks control-flow headers, for headers, & function/switch/catch headers)
    if (ch === "(") {
      const frame = currentFrame();
      resetAfterBindingIfNeeded(frame);
      if (frame.kind === "root") frame.moduleDeclState = "none";
      const prev = tokens[tokens.length - 1];
      const prevPrev = tokens[tokens.length - 2];
      const prevPrevPrev = tokens[tokens.length - 3];
      let isControlHeader = false;
      let isForHeader = false;
      let braceAfterParen = null;

      if (frame.pendingFn) {
        braceAfterParen = {braceKind: "block", isExpr: frame.pendingFn.isExpr, isFnBody: true};
        frame.pendingFn = null;
      } else {
        const isPrevMethodHeader =
          prev?.type === "ident" &&
          isMemberHeaderPosition(source, tokens, tokens.length - 1, frame, prev.start);
        if (isPrevMethodHeader) {
          braceAfterParen = {braceKind: "block", isExpr: false};
        } else if (prev?.type === "ident" && CONTROL_PAREN_KEYWORDS.has(prev.value)) {
          isControlHeader = true;
          isForHeader = prev.value === "for";
          braceAfterParen = {braceKind: "block", isExpr: false};
        } else if (
          prev?.type === "ident" &&
          prev.value === "await" &&
          prevPrev?.type === "ident" &&
          prevPrev.value === "for" &&
          !isMemberOrPrivateAccess(prevPrevPrev)
        ) {
          isControlHeader = true;
          isForHeader = true;
          braceAfterParen = {braceKind: "block", isExpr: false};
        } else if (prev?.type === "ident" && BLOCK_PAREN_KEYWORDS.has(prev.value)) {
          braceAfterParen = {braceKind: "block", isExpr: false};
        }
      }

      delimiterStack.push(makeFrame({
        kind: "paren",
        braceKind: "expr",
        isExpr: false,
        isControlHeader,
        isForHeader,
        braceAfterParen,
      }));
      pushToken({type: "punct", value: "(", start: i, end: i + 1});
      i += 1;
      continue;
    }
    if (ch === ")") {
      let popped = null;
      if (delimiterStack.length > 1 && currentFrame().kind === "paren") {
        popped = delimiterStack.pop();
      }
      if (currentFrame().kind === "root") currentFrame().moduleDeclState = "none";
      pushToken(
        {type: "punct", value: ")", start: i, end: i + 1},
        {canStartRegexAfter: Boolean(popped?.isControlHeader), closedParen: popped},
      );
      i += 1;
      continue;
    }

    // Brackets
    if (ch === "[") {
      const frame = currentFrame();
      if (isStatementBlockFrame(frame)) {
        if (frame.varDeclState === "expectBinding") {
          frame.varDeclState = "inInit";
        } else if (frame.varDeclState === "afterBinding") {
          frame.varDeclState = "none";
        }
      }
      if (frame.kind === "root") frame.moduleDeclState = "none";
      delimiterStack.push(makeFrame({kind: "bracket", braceKind: "expr", isExpr: false}));
      pushToken({type: "punct", value: "[", start: i, end: i + 1});
      i += 1;
      continue;
    }
    if (ch === "]") {
      if (delimiterStack.length > 1 && currentFrame().kind === "bracket") {
        delimiterStack.pop();
      }
      if (currentFrame().kind === "root") currentFrame().moduleDeclState = "none";
      pushToken({type: "punct", value: "]", start: i, end: i + 1});
      i += 1;
      continue;
    }

    // Braces (including template expression resume and block vs expression tracking)
    if (ch === "{") {
      const frame = currentFrame();
      resetAsiInitIfNeeded(frame, false);
      if (isStatementBlockFrame(frame)) {
        if (frame.varDeclState === "expectBinding") {
          frame.varDeclState = "inInit";
        } else if (frame.varDeclState === "afterBinding") {
          frame.varDeclState = "none";
        }
      }
      const prev = tokens[tokens.length - 1];
      const prevPrev = tokens[tokens.length - 2];
      let braceKind = "block";
      let isExpr = false;
      let isModuleClause = false;

      if (frame.kind === "root") {
        if (frame.moduleDeclState === "import-start" || frame.moduleDeclState === "import-clause") {
          frame.moduleDeclState = "import-clause";
          isModuleClause = true;
        } else if (frame.moduleDeclState === "export-start") {
          frame.moduleDeclState = "export-after-clause";
          isModuleClause = true;
        } else {
          frame.moduleDeclState = "none";
        }
      }

      const topPendingClass = frame.pendingClasses[frame.pendingClasses.length - 1];
      const isClassBodyBrace = Boolean(topPendingClass) && (
        !topPendingClass.inExtends || (
          !(prev?.type === "punct" && prev.value === ")" && prevClosedParen?.braceAfterParen?.isFnBody) &&
          !isExprPosition(prev, prevPrev, hadLineTerminator, prevColonIsExpr, prevIsForOf, true)
        )
      );
      if (isClassBodyBrace) {
        frame.pendingClasses.pop();
        braceKind = "class";
        isExpr = topPendingClass.isExpr;
      } else if (prev?.type === "punct" && prev.value === ")" && prevClosedParen?.braceAfterParen) {
        braceKind = prevClosedParen.braceAfterParen.braceKind;
        isExpr = prevClosedParen.braceAfterParen.isExpr;
      } else if (prev?.type === "punct" && prev.value === ")") {
        braceKind = "block";
        isExpr = false;
      } else if (isExprPosition(prev, prevPrev, hadLineTerminator, prevColonIsExpr, prevIsForOf, true)) {
        braceKind = "object";
        isExpr = true;
      }

      frame.pendingFn = null;
      delimiterStack.push(makeFrame({kind: "brace", braceKind, isExpr, isModuleClause}));
      pushToken({type: "punct", value: "{", start: i, end: i + 1});
      i += 1;
      continue;
    }
    if (ch === "}") {
      const top = currentFrame();
      if (top.kind === "template") {
        delimiterStack.pop();
        const seg = scanTemplateSegment(source, i + 1);
        i = seg.end;
        if (seg.hasExpr) {
          delimiterStack.push(makeFrame({kind: "template", braceKind: "expr", isExpr: true}));
          pushToken({type: "punct", value: "${", start: seg.end - 2, end: seg.end});
        } else {
          pushToken({type: "template", value: "``", start: i - 1, end: i});
        }
        continue;
      }
      let popped = null;
      if (delimiterStack.length > 1 && top.kind === "brace") {
        popped = delimiterStack.pop();
      }
      const parent = currentFrame();
      if (parent.kind === "root" && !popped?.isModuleClause) {
        parent.moduleDeclState = "none";
      }
      if (parent.braceKind === "class" && popped && !popped.isExpr) {
        parent.inClassFieldInit = false;
      }
      const closeTok = {type: "punct", value: "}", start: i, end: i + 1};
      if (popped?.isExpr) {
        EXPR_BRACE_CLOSE_TOKENS.add(closeTok);
      }
      pushToken(closeTok, {canStartRegexAfter: popped ? !popped.isExpr : false});
      i += 1;
      continue;
    }

    // Regex literal vs division operator
    if (ch === "/") {
      const frame = currentFrame();
      const prev = tokens[tokens.length - 1];
      const prevPrev = tokens[tokens.length - 2];
      const isAfterUninitVarDecl =
        isStatementBlockFrame(frame) &&
        frame.varDeclState === "afterBinding" &&
        hadLineTerminator;
      if (isAfterUninitVarDecl || canStartRegex(prev, prevPrev, prevCanStartRegex)) {
        if (isAfterUninitVarDecl) {
          frame.varDeclState = "none";
        }
        if (frame.kind === "root") frame.moduleDeclState = "none";
        const start = i;
        i += 1;
        let inClass = false;
        let closed = false;
        while (i < len) {
          const rc = source[i];
          if (rc === "\n" || rc === "\r" || rc === "\u2028" || rc === "\u2029") {
            throw new SyntaxError("Unterminated regex literal");
          }
          if (rc === "\\") {
            const nextRc = source[i + 1];
            if (
              nextRc === undefined ||
              nextRc === "\n" ||
              nextRc === "\r" ||
              nextRc === "\u2028" ||
              nextRc === "\u2029"
            ) {
              throw new SyntaxError("Unterminated regex literal");
            }
            i += 2;
            continue;
          }
          if (rc === "[") inClass = true;
          else if (rc === "]") inClass = false;
          else if (rc === "/" && !inClass) {
            i += 1;
            while (i < len && /[a-z]/i.test(source[i])) i += 1;
            closed = true;
            break;
          }
          i += 1;
        }
        if (!closed) {
          throw new SyntaxError("Unterminated regex literal");
        }
        pushToken({type: "regex", value: source.slice(start, i), start, end: i});
        continue;
      }
    }

    // Identifiers & keywords (ASCII, Unicode ID_Start/ID_Continue incl. astral, and \uXXXX / \u{...} escapes)
    const startEsc = ch === "\\" ? readIdentEscape(source, i) : null;
    const startSym = startEsc ? startEsc.char : String.fromCodePoint(source.codePointAt(i));
    if (ID_START_RE.test(startSym)) {
      const start = i;
      i = startEsc ? startEsc.end : i + startSym.length;
      while (i < len) {
        const contEsc = source[i] === "\\" ? readIdentEscape(source, i) : null;
        if (contEsc) {
          if (!ID_CONTINUE_RE.test(contEsc.char)) break;
          i = contEsc.end;
          continue;
        }
        const contSym = String.fromCodePoint(source.codePointAt(i));
        if (!ID_CONTINUE_RE.test(contSym)) break;
        i += contSym.length;
      }
      const value = source.slice(start, i);
      const tok = {type: "ident", value, start, end: i};
      const frame = currentFrame();
      const prev = tokens[tokens.length - 1];
      const prevPrev = tokens[tokens.length - 2];

      resetAsiInitIfNeeded(frame, value === "in" || value === "instanceof");

      if (frame.kind === "root" && (value === "import" || value === "export") && !isMemberOrPrivateAccess(prev)) {
        TOP_LEVEL_MODULE_TOKENS.add(tok);
      }

      if (
        value === "in" &&
        frame.kind === "paren" &&
        frame.isForHeader &&
        !isMemberOrPrivateAccess(prev)
      ) {
        frame.forHeaderInvalidForOf = true;
      }

      // Contextual `of` keyword is strictly gated to `for (...)` / `for await (...)` headers
      const isForOfKeyword =
        value === "of" &&
        frame.kind === "paren" &&
        frame.isForHeader &&
        !frame.forHeaderInvalidForOf &&
        !frame.forHeaderSeenOf &&
        !isMemberOrPrivateAccess(prev) &&
        prev != null &&
        (
          (prev.type === "punct" && (prev.value === "]" || prev.value === "}" || prev.value === ")")) ||
          (
            prev.type === "ident" &&
            (
              isMemberOrPrivateAccess(prevPrev) ||
              (
                prev.value !== "const" &&
                prev.value !== "let" &&
                prev.value !== "var" &&
                !EXPR_PRECEDING_KEYWORDS.has(prev.value)
              )
            )
          )
        );
      if (isForOfKeyword) {
        frame.forHeaderSeenOf = true;
      }

      // Label identifier immediately following `break` / `continue` on the same line ends the statement
      const isBreakOrContinueLabel =
        !hadLineTerminator &&
        prev?.type === "ident" &&
        (prev.value === "break" || prev.value === "continue") &&
        !isMemberOrPrivateAccess(prevPrev);

      if (value === "import" && isMemberHeaderPosition(source, tokens, tokens.length, frame, start)) {
        METHOD_IMPORT_TOKENS.add(tok);
      } else if (value === "async") {
        lastAsyncCtx = {hadLineTerminator, prevColonIsExpr, prevIsForOf};
      } else if (value === "function" && !isMemberHeaderPosition(source, tokens, tokens.length, frame, start)) {
        let isExpr;
        if (
          prev?.type === "ident" &&
          prev.value === "async" &&
          !hadLineTerminator &&
          !isMemberOrPrivateAccess(prevPrev)
        ) {
          isExpr = isExprPosition(
            prevPrev,
            tokens[tokens.length - 3],
            Boolean(lastAsyncCtx?.hadLineTerminator),
            Boolean(lastAsyncCtx?.prevColonIsExpr),
            Boolean(lastAsyncCtx?.prevIsForOf),
            false,
          );
        } else {
          isExpr = isExprPosition(prev, prevPrev, hadLineTerminator, prevColonIsExpr, prevIsForOf, false);
        }
        frame.pendingFn = {isExpr};
      } else if (value === "class" && !isMemberHeaderPosition(source, tokens, tokens.length, frame, start)) {
        frame.pendingClasses.push({
          isExpr: isExprPosition(prev, prevPrev, hadLineTerminator, prevColonIsExpr, prevIsForOf, false),
          inExtends: false,
        });
      } else if (
        value === "extends" &&
        frame.pendingClasses.length > 0 &&
        !isMemberOrPrivateAccess(prev)
      ) {
        frame.pendingClasses[frame.pendingClasses.length - 1].inExtends = true;
      }

      // Track top-level import/export declaration state so module-specifier strings get canStartRegexAfter
      if (frame.kind === "root") {
        const mState = frame.moduleDeclState;
        if (mState === "import-start") {
          frame.moduleDeclState = "import-clause";
        } else if (mState === "import-as") {
          frame.moduleDeclState = "import-clause";
        } else if (mState === "import-clause") {
          if (value === "from") frame.moduleDeclState = "import-from";
          else if (value === "as") frame.moduleDeclState = "import-as";
          else if (value === "import" && !isMemberOrPrivateAccess(prev)) frame.moduleDeclState = "import-start";
          else if (value === "export" && !isMemberOrPrivateAccess(prev)) frame.moduleDeclState = "export-start";
        } else if (mState === "export-star") {
          if (value === "as") frame.moduleDeclState = "export-star-as";
          else if (value === "from") frame.moduleDeclState = "export-from";
          else if (value === "import" && !isMemberOrPrivateAccess(prev)) frame.moduleDeclState = "import-start";
          else if (value === "export" && !isMemberOrPrivateAccess(prev)) frame.moduleDeclState = "export-start";
          else frame.moduleDeclState = "none";
        } else if (mState === "export-star-as") {
          frame.moduleDeclState = "export-after-clause";
        } else if (mState === "export-after-clause") {
          if (value === "from") frame.moduleDeclState = "export-from";
          else if (value === "import" && !isMemberOrPrivateAccess(prev)) frame.moduleDeclState = "import-start";
          else if (value === "export" && !isMemberOrPrivateAccess(prev)) frame.moduleDeclState = "export-start";
          else frame.moduleDeclState = "none";
        } else if (value === "import" && !isMemberOrPrivateAccess(prev)) {
          frame.moduleDeclState = "import-start";
        } else if (value === "export" && !isMemberOrPrivateAccess(prev)) {
          frame.moduleDeclState = "export-start";
        } else {
          frame.moduleDeclState = "none";
        }
      }

      // Track uninitialized `var` / `let` declarators in statement blocks for ASI before `/`
      if (isStatementBlockFrame(frame)) {
        if (frame.varDeclState === "afterBinding") {
          frame.varDeclState = "none";
        }
        if (frame.varDeclState === "expectBinding") {
          if (value !== "var" && value !== "let") {
            frame.varDeclState = "afterBinding";
          }
        } else if ((value === "var" || value === "let") && !isMemberOrPrivateAccess(prev)) {
          frame.varDeclState = "expectBinding";
        }
      }

      pushToken(tok, {
        canStartRegexAfter: isForOfKeyword || isBreakOrContinueLabel,
        isForOf: isForOfKeyword,
      });
      continue;
    }

    // Numbers (ECMAScript NumericLiteral: 0x/0b/0o radix, decimal/float/exponent, BigInt `n`, leading `.5`)
    if (/[0-9]/.test(ch) || (ch === "." && i + 1 < len && /[0-9]/.test(source[i + 1]))) {
      const frame = currentFrame();
      resetAsiInitIfNeeded(frame, false);
      resetAfterBindingIfNeeded(frame);
      if (frame.kind === "root") frame.moduleDeclState = "none";
      const start = i;
      if (ch === ".") {
        i += 1;
        while (i < len && /[0-9_]/.test(source[i])) i += 1;
        if (i < len && (source[i] === "e" || source[i] === "E")) {
          let expPos = i + 1;
          if (expPos < len && (source[expPos] === "+" || source[expPos] === "-")) expPos += 1;
          if (expPos < len && /[0-9]/.test(source[expPos])) {
            i = expPos + 1;
            while (i < len && /[0-9_]/.test(source[i])) i += 1;
          }
        }
      } else if (ch === "0" && (source[i + 1] === "x" || source[i + 1] === "X")) {
        i += 2;
        while (i < len && /[0-9a-fA-F_]/.test(source[i])) i += 1;
        if (i < len && source[i] === "n") i += 1;
      } else if (ch === "0" && (source[i + 1] === "b" || source[i + 1] === "B")) {
        i += 2;
        while (i < len && /[01_]/.test(source[i])) i += 1;
        if (i < len && source[i] === "n") i += 1;
      } else if (ch === "0" && (source[i + 1] === "o" || source[i + 1] === "O")) {
        i += 2;
        while (i < len && /[0-7_]/.test(source[i])) i += 1;
        if (i < len && source[i] === "n") i += 1;
      } else {
        i += 1;
        while (i < len && /[0-9_]/.test(source[i])) i += 1;
        if (i < len && source[i] === "n") {
          i += 1;
        } else {
          if (i < len && source[i] === ".") {
            i += 1;
            while (i < len && /[0-9_]/.test(source[i])) i += 1;
          }
          if (i < len && (source[i] === "e" || source[i] === "E")) {
            let expPos = i + 1;
            if (expPos < len && (source[expPos] === "+" || source[expPos] === "-")) expPos += 1;
            if (expPos < len && /[0-9]/.test(source[expPos])) {
              i = expPos + 1;
              while (i < len && /[0-9_]/.test(source[i])) i += 1;
            }
          }
        }
      }
      pushToken({type: "number", value: source.slice(start, i), start, end: i});
      continue;
    }

    // Spread/rest punctuator so ...import is never misclassified as member access .import
    if (ch === "." && source[i + 1] === "." && source[i + 2] === ".") {
      const frame = currentFrame();
      resetAsiInitIfNeeded(frame, false);
      resetAfterBindingIfNeeded(frame);
      if (frame.kind === "root") frame.moduleDeclState = "none";
      pushToken({type: "punct", value: "...", start: i, end: i + 3});
      i += 3;
      continue;
    }

    // Multi-char ++ / -- punctuators for regex disambiguation
    if ((ch === "+" && source[i + 1] === "+") || (ch === "-" && source[i + 1] === "-")) {
      const frame = currentFrame();
      resetAsiInitIfNeeded(frame, false);
      resetAfterBindingIfNeeded(frame);
      if (frame.kind === "root") frame.moduleDeclState = "none";
      pushToken({type: "punct", value: source.slice(i, i + 2), start: i, end: i + 2});
      i += 2;
      continue;
    }

    const frame = currentFrame();
    resetAsiInitIfNeeded(frame, isBinaryContinuationAt(source, i));

    if (frame.kind === "root") {
      if (ch === "*") {
        if (frame.moduleDeclState === "import-start" || frame.moduleDeclState === "import-clause") {
          frame.moduleDeclState = "import-clause";
        } else if (frame.moduleDeclState === "export-start") {
          frame.moduleDeclState = "export-star";
        } else {
          frame.moduleDeclState = "none";
        }
      } else if (ch === ",") {
        if (frame.moduleDeclState !== "import-clause") {
          frame.moduleDeclState = "none";
        }
      } else {
        frame.moduleDeclState = "none";
      }
    }

    if (ch === "?") {
      resetAfterBindingIfNeeded(frame);
      const prev = tokens[tokens.length - 1];
      const nextCh = source[i + 1];
      const isOptionalChain = nextCh === "." && !/[0-9]/.test(source[i + 2] ?? "");
      const isNullish = nextCh === "?" || (prev?.type === "punct" && prev.value === "?" && prev.end === i);
      if (!isOptionalChain && !isNullish) {
        frame.ternaryDepth += 1;
      }
      pushToken({type: "punct", value: ch, start: i, end: i + 1});
      i += 1;
      continue;
    }

    if (ch === ":") {
      resetAfterBindingIfNeeded(frame);
      let colonIsExpr = false;
      if (frame.ternaryDepth > 0) {
        frame.ternaryDepth -= 1;
        colonIsExpr = true;
      } else if (frame.braceKind === "object") {
        colonIsExpr = true;
        frame.pendingClasses.length = 0;
      }
      frame.pendingFn = null;
      pushToken({type: "punct", value: ch, start: i, end: i + 1}, {colonIsExpr});
      i += 1;
      continue;
    }

    if (ch === ";") {
      frame.ternaryDepth = 0;
      frame.pendingFn = null;
      frame.pendingClasses.length = 0;
      frame.varDeclState = "none";
      frame.inClassFieldInit = false;
      if (frame.isForHeader) frame.forHeaderInvalidForOf = true;
    } else if (ch === ",") {
      frame.pendingFn = null;
      frame.pendingClasses.length = 0;
      if (frame.isForHeader) frame.forHeaderInvalidForOf = true;
      if (isStatementBlockFrame(frame) && (frame.varDeclState === "afterBinding" || frame.varDeclState === "inInit")) {
        frame.varDeclState = "expectBinding";
      }
    } else if (ch === "=") {
      frame.pendingFn = null;
      frame.pendingClasses.length = 0;
      if (frame.isForHeader) frame.forHeaderInvalidForOf = true;
      if (isStatementBlockFrame(frame) && frame.varDeclState === "afterBinding") {
        frame.varDeclState = "inInit";
      }
      if (frame.braceKind === "class") {
        frame.inClassFieldInit = true;
      }
    } else {
      resetAfterBindingIfNeeded(frame);
    }

    pushToken({type: "punct", value: ch, start: i, end: i + 1});
    i += 1;
  }

  if (delimiterStack.some(frame => frame.kind === "template")) {
    throw new SyntaxError("Unterminated template literal");
  }

  return tokens;
}

function findModuleSpecifiersFromTokens(tokens) {
  const specifiers = [];
  // Precompute matching delimiter indices in a single O(N) pass (eliminates O(N^2) nested import() scanning)
  const matchingClose = new Int32Array(tokens.length).fill(-1);
  const parenStack = [];
  const braceStack = [];
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const t = tokens[idx];
    if (t.type !== "punct") continue;
    if (t.value === "(") parenStack.push(idx);
    else if (t.value === ")" && parenStack.length > 0) matchingClose[parenStack.pop()] = idx;
    else if (t.value === "{") braceStack.push(idx);
    else if (t.value === "}" && braceStack.length > 0) matchingClose[braceStack.pop()] = idx;
  }

  const skipBraceBlock = openIndex => {
    const closeIdx = matchingClose[openIndex];
    if (closeIdx === -1) {
      throw new SyntaxError("Unbalanced '{' in import/export clause");
    }
    return closeIdx;
  };
  const skipParenBlock = openIndex => {
    const closeIdx = matchingClose[openIndex];
    if (closeIdx === -1) {
      throw new SyntaxError("Unbalanced '(' in import() call");
    }
    return closeIdx;
  };

  const isFromSpec = idx =>
    tokens[idx]?.type === "ident" &&
    tokens[idx].value === "from" &&
    tokens[idx + 1]?.type === "string";

  for (let k = 0; k < tokens.length; k += 1) {
    const tok = tokens[k];
    const prev = tokens[k - 1];
    if (tok.type !== "ident" || isMemberOrPrivateAccess(prev)) continue;

    if (tok.value === "import") {
      const next = tokens[k + 1];
      if (!next) continue;
      // import.meta
      if (next.type === "punct" && next.value === ".") continue;
      // Dynamic import("...") — fail closed on any non-static specifier expression
      if (next.type === "punct" && next.value === "(") {
        const closeIdx = skipParenBlock(k + 1);
        const afterParen = tokens[closeIdx + 1];
        if (
          afterParen?.type === "punct" &&
          afterParen.value === "{" &&
          METHOD_IMPORT_TOKENS.has(tok)
        ) {
          continue;
        }
        const arg = tokens[k + 2];
        const afterArg = tokens[k + 3];
        if (
          arg?.type === "string" &&
          (k + 3 === closeIdx || (afterArg?.type === "punct" && afterArg.value === ","))
        ) {
          specifiers.push(arg);
          continue;
        }
        throw new Error("Unsupported non-static dynamic import() specifier");
      }

      // Static import declarations are strictly top-level and never member headers
      if (METHOD_IMPORT_TOKENS.has(tok) || !TOP_LEVEL_MODULE_TOKENS.has(tok)) continue;

      // Side-effect import "..."
      if (next.type === "string") {
        specifiers.push(next);
        k += 1;
        continue;
      }

      // Exact ECMAScript ImportClause FromClause forms (zero greedy scanning):
      // Form A: import * as <ident> from "<spec>"
      if (
        next.type === "punct" &&
        next.value === "*" &&
        tokens[k + 2]?.type === "ident" &&
        tokens[k + 2].value === "as" &&
        tokens[k + 3]?.type === "ident" &&
        isFromSpec(k + 4)
      ) {
        specifiers.push(tokens[k + 5]);
        k += 5;
        continue;
      }

      // Form B: import { ... } from "<spec>"
      if (next.type === "punct" && next.value === "{") {
        const closeIdx = skipBraceBlock(k + 1);
        if (isFromSpec(closeIdx + 1)) {
          specifiers.push(tokens[closeIdx + 2]);
          k = closeIdx + 2;
        }
        continue;
      }

      if (next.type === "ident") {
        // Form C: import <ident> from "<spec>"
        if (isFromSpec(k + 2)) {
          specifiers.push(tokens[k + 3]);
          k += 3;
          continue;
        }
        if (tokens[k + 2]?.type === "punct" && tokens[k + 2].value === ",") {
          const afterComma = tokens[k + 3];
          // Form D: import <ident>, * as <ident> from "<spec>"
          if (
            afterComma?.type === "punct" &&
            afterComma.value === "*" &&
            tokens[k + 4]?.type === "ident" &&
            tokens[k + 4].value === "as" &&
            tokens[k + 5]?.type === "ident" &&
            isFromSpec(k + 6)
          ) {
            specifiers.push(tokens[k + 7]);
            k += 7;
            continue;
          }
          // Form E: import <ident>, { ... } from "<spec>"
          if (afterComma?.type === "punct" && afterComma.value === "{") {
            const closeIdx = skipBraceBlock(k + 3);
            if (isFromSpec(closeIdx + 1)) {
              specifiers.push(tokens[closeIdx + 2]);
              k = closeIdx + 2;
            }
          }
        }
      }
      continue;
    }

    if (tok.value === "export") {
      if (!TOP_LEVEL_MODULE_TOKENS.has(tok)) continue;
      const next = tokens[k + 1];
      if (!next || next.type !== "punct") continue;
      // export * [as <ident|string>] from "..."
      if (next.value === "*") {
        let m = k + 2;
        if (
          tokens[m]?.type === "ident" &&
          tokens[m].value === "as" &&
          (tokens[m + 1]?.type === "ident" || tokens[m + 1]?.type === "string")
        ) {
          m += 2;
        }
        if (isFromSpec(m)) {
          specifiers.push(tokens[m + 1]);
          k = m + 1;
        }
        continue;
      }
      // export { ... } [from "..."]
      if (next.value === "{") {
        const closeIdx = skipBraceBlock(k + 1);
        if (isFromSpec(closeIdx + 1)) {
          specifiers.push(tokens[closeIdx + 2]);
          k = closeIdx + 2;
        } else {
          k = closeIdx;
        }
      }
    }
  }

  return specifiers;
}

/**
 * Extracts all ES module specifier string tokens from a tokenized module.
 */
export function findModuleSpecifiers(source) {
  return findModuleSpecifiersFromTokens(tokenizeModule(source));
}

function resolveAssetPath(rootDir, fromRelPath, rawSpec) {
  if (
    rawSpec.startsWith("//") ||
    rawSpec.startsWith("\\\\") ||
    rawSpec.startsWith("/\\") ||
    rawSpec.includes("\0")
  ) {
    throw new Error(`Unsupported bare/external specifier "${rawSpec}" in ${fromRelPath}`);
  }
  let targetFull;
  if (rawSpec.startsWith("/")) {
    targetFull = path.resolve(rootDir, "." + rawSpec);
  } else if (rawSpec.startsWith("./") || rawSpec.startsWith("../")) {
    const fromDir = path.dirname(path.join(rootDir, fromRelPath));
    targetFull = path.resolve(fromDir, rawSpec);
  } else {
    throw new Error(`Unsupported bare/external specifier "${rawSpec}" in ${fromRelPath}`);
  }
  const rel = toPosix(path.relative(rootDir, targetFull));
  if (rel.startsWith("../") || path.isAbsolute(rel) || (!rel.startsWith("src/") && !rel.startsWith("web/"))) {
    throw new Error(`Resolved path "${rel}" escapes src/ and web/ from ${fromRelPath}`);
  }
  return {targetFull, rel};
}

const OFFLINE_CSP_VALUE =
  "default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; worker-src 'none'";
const OFFLINE_CSP_META = `  <meta http-equiv="Content-Security-Policy" content="${OFFLINE_CSP_VALUE}">`;

const RCDATA_RAWTEXT_TAGS = new Set([
  "title", "textarea", "style", "xmp", "iframe", "noembed", "noframes", "noscript", "script",
]);
const HEAD_ALLOWED_TAGS = new Set([
  "html", "head", "title", "base", "basefont", "bgsound", "link", "meta",
  "style", "script", "noscript", "noframes", "template",
]);
const HEAD_CLOSING_END_TAGS = new Set(["head", "body", "html", "br"]);
const HTML_VOID_TAGS = new Set([
  "area", "base", "basefont", "bgsound", "br", "col", "embed", "hr", "img",
  "input", "keygen", "link", "meta", "param", "source", "track", "wbr",
]);
const SVG_HTML_INTEGRATION_TAGS = new Set(["foreignobject", "desc", "title"]);
// NOTE: annotation-xml is NOT a MathML text integration point; it is conditionally an HTML integration point
// only when its encoding attribute is ASCII case-insensitively "text/html" or "application/xhtml+xml".
const MATH_TEXT_INTEGRATION_TAGS = new Set(["mi", "mo", "mn", "ms", "mtext"]);
const FOREIGN_BREAKOUT_TAGS = new Set([
  "b", "big", "blockquote", "body", "br", "center", "code", "dd", "div", "dl", "dt",
  "em", "embed", "h1", "h2", "h3", "h4", "h5", "h6", "head", "hr", "i", "img", "li",
  "listing", "menu", "meta", "nobr", "ol", "p", "pre", "ruby", "s", "small", "span",
  "strong", "strike", "sub", "sup", "table", "tt", "u", "ul", "var",
]);

// Layer 2 Fail-Closed HTML Policy sets (web/far2127/index.html uses ZERO of these)
const FORBIDDEN_BASE_TAGS = new Set([
  "svg", "math", "base", "iframe", "object", "embed", "applet",
  "frameset", "frame", "portal", "xmp", "plaintext",
  "noframes", "noembed", "noscript",
]);
const FORBIDDEN_SOURCE_TAGS = new Set([...FORBIDDEN_BASE_TAGS, "style"]);
const FORBIDDEN_FINAL_TAGS = FORBIDDEN_BASE_TAGS;

const URL_ATTRIBUTES = new Set([
  "href", "src", "action", "formaction", "poster", "data",
  "background", "cite", "codebase", "archive", "xlink:href",
]);
const SRCSET_ATTRIBUTES = new Set(["srcset", "imagesrcset"]);
const EXTERNAL_OR_DANGEROUS_URL_RE =
  /^(?:https?:|ftp:|ws:|wss:|file:|javascript:|vbscript:|blob:|[\/\\]{2})/i;
const DANGEROUS_DATA_URL_RE =
  /^data:[\u0000-\u0020]*(?:text\/html|application\/xhtml\+xml|image\/svg\+xml)/i;
const UNINLINED_LOCAL_URL_RE = /^(?:\/(?:web|src)\/|\.\.?\/)/i;
const DISALLOWED_CSS_AT_RULES = Object.freeze(new Set([
  "import",
  "font-face",
  "namespace",
]));
const DISALLOWED_CSS_FUNCTIONS = Object.freeze(new Set([
  "image-set",
  "-webkit-image-set",
  "src",
  "image",
  "cross-fade",
  "-webkit-cross-fade",
  "-moz-image-rect",
  "expression",
]));

const HTML_WINDOWS_1252_MAP = Object.freeze(Object.assign(Object.create(null), {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026,
  0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02c6, 0x89: 0x2030, 0x8a: 0x0160,
  0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019,
  0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014,
  0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a, 0x9c: 0x0153,
  0x9e: 0x017e, 0x9f: 0x0178,
}));

const HTML_NAMED_ENTITIES = Object.freeze(Object.assign(Object.create(null), {
  amp: "&", AMP: "&",
  lt: "<", LT: "<",
  gt: ">", GT: ">",
  quot: "\"", QUOT: "\"",
  apos: "'",
  nbsp: "\u00a0", NonBreakingSpace: "\u00a0",
  Tab: "\t",
  NewLine: "\n",
  excl: "!",
  num: "#",
  dollar: "$",
  percnt: "%",
  lpar: "(",
  rpar: ")",
  ast: "*", midast: "*",
  plus: "+",
  comma: ",",
  period: ".",
  sol: "/",
  colon: ":",
  semi: ";",
  equals: "=",
  quest: "?",
  commat: "@",
  lsqb: "[", lbrack: "[",
  bsol: "\\",
  rsqb: "]", rbrack: "]",
  Hat: "^",
  lowbar: "_", UnderBar: "_",
  grave: "`", DiacriticalGrave: "`",
  lcub: "{", lbrace: "{",
  verbar: "|", vert: "|", VerticalLine: "|",
  rcub: "}", rbrace: "}",
  hyphen: "\u2010", dash: "\u2010",
  ndash: "\u2013", mdash: "\u2014",
}));

function isHtmlWhitespace(ch) {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

function isAsciiAlpha(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function toAsciiLower(str) {
  let out = "";
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    out += (code >= 0x41 && code <= 0x5a) ? String.fromCharCode(code + 32) : str[i];
  }
  return out;
}

function trimHtmlWhitespace(str) {
  let start = 0;
  let end = str.length;
  while (start < end && isHtmlWhitespace(str[start])) start += 1;
  while (end > start && isHtmlWhitespace(str[end - 1])) end -= 1;
  return str.slice(start, end);
}

function normalizeHtmlUrl(raw) {
  return String(raw ?? "")
    .replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "")
    .replace(/[\t\r\n]+/g, "");
}

function isHtmlAnnotationXmlEncoding(enc) {
  if (!enc) return false;
  const lower = toAsciiLower(enc);
  return lower === "text/html" || lower === "application/xhtml+xml";
}

function isEventHandlerAttr(attrName) {
  return /^on[a-z]/.test(attrName);
}

function hasDisallowedUrlValue(raw, {allowSvgDataUrl = false, rejectLocal = false} = {}) {
  const val = normalizeHtmlUrl(raw);
  if (!val) return false;
  if (EXTERNAL_OR_DANGEROUS_URL_RE.test(val)) return true;
  if (DANGEROUS_DATA_URL_RE.test(val)) {
    if (allowSvgDataUrl && /^data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+$/i.test(val)) {
      return false;
    }
    return true;
  }
  if (rejectLocal && UNINLINED_LOCAL_URL_RE.test(val)) return true;
  return false;
}

/**
 * Strictly O(L) WHATWG §4.8.4.2.1 srcset / imagesrcset candidate extractor.
 * Preserves legitimate data:...;base64,//... payloads while catching per-candidate
 * C0-control-prefixed external URLs.
 */
function parseSrcsetCandidates(raw) {
  const candidates = [];
  const s = String(raw ?? "");
  const len = s.length;
  let i = 0;
  while (i < len) {
    while (i < len && (isHtmlWhitespace(s[i]) || s[i] === ",")) i += 1;
    if (i >= len) break;
    const urlStart = i;
    while (i < len && !isHtmlWhitespace(s[i])) i += 1;
    let url = s.slice(urlStart, i);
    if (url.endsWith(",")) {
      let end = url.length;
      while (end > 0 && url[end - 1] === ",") end -= 1;
      url = url.slice(0, end);
    } else {
      let inParens = false;
      while (i < len) {
        const c = s[i];
        if (c === "(") inParens = true;
        else if (c === ")") inParens = false;
        else if (c === "," && !inParens) {
          i += 1;
          break;
        }
        i += 1;
      }
    }
    const norm = normalizeHtmlUrl(url);
    if (norm) candidates.push(norm);
  }
  return candidates;
}

function hasDisallowedSrcsetUrl(raw, {rejectLocal = false} = {}) {
  if (!raw) return false;
  for (const candidate of parseSrcsetCandidates(raw)) {
    if (hasDisallowedUrlValue(candidate, {rejectLocal})) return true;
  }
  return false;
}

/**
 * Single-pass WHATWG HTML5 character reference decoder for attribute values.
 * Handles decimal/hex numeric references (with or without trailing semicolon,
 * safe Unicode range clamping, Windows-1252 C1 remapping) and named entities.
 */
export function decodeHtmlEntities(raw) {
  if (!raw || !raw.includes("&")) return raw;
  return raw.replace(
    /&(?:#(?:[xX]([0-9a-fA-F]+)|([0-9]+));?|([A-Za-z][A-Za-z0-9]*);|(amp|AMP|lt|LT|gt|GT|quot|QUOT|nbsp)(?![A-Za-z0-9=]))/g,
    (match, hex, dec, named, legacy) => {
      if (hex !== undefined || dec !== undefined) {
        const cp = hex !== undefined
          ? Number.parseInt(hex, 16)
          : Number.parseInt(dec, 10);
        if (!Number.isFinite(cp) || cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
          return "\uFFFD";
        }
        if (Object.hasOwn(HTML_WINDOWS_1252_MAP, cp)) {
          return String.fromCodePoint(HTML_WINDOWS_1252_MAP[cp]);
        }
        return String.fromCodePoint(cp);
      }
      const key = named ?? legacy;
      if (key && Object.hasOwn(HTML_NAMED_ENTITIES, key)) {
        return HTML_NAMED_ENTITIES[key];
      }
      return match;
    },
  );
}

function isEndTagBoundary(ch) {
  return ch !== undefined && (isHtmlWhitespace(ch) || ch === "/" || ch === ">");
}

function scanHtmlTagTail(html, startIndex, collectAttrs) {
  const len = html.length;
  const attrs = collectAttrs ? new Map() : null;
  let j = startIndex;
  let selfClosing = false;
  let closed = false;

  while (j < len) {
    while (j < len && isHtmlWhitespace(html[j])) j += 1;
    if (j >= len) break;

    const ch = html[j];
    if (ch === ">") {
      j += 1;
      closed = true;
      break;
    }
    if (ch === "/") {
      // Self-closing start tag state (WHATWG §13.2.5.40):
      // Only `/>` closes the tag; any other char after `/` reconsumes in Before attribute name state.
      if (j + 1 < len && html[j + 1] === ">") {
        selfClosing = true;
        j += 2;
        closed = true;
        break;
      }
      j += 1;
      continue;
    }

    // Attribute name state (WHATWG §13.2.5.32–33)
    const nameStart = j;
    if (ch === "=") j += 1;
    while (
      j < len &&
      !isHtmlWhitespace(html[j]) &&
      html[j] !== "/" &&
      html[j] !== ">" &&
      html[j] !== "="
    ) {
      j += 1;
    }
    const attrName = collectAttrs ? toAsciiLower(html.slice(nameStart, j)) : "";

    // After attribute name state (WHATWG §13.2.5.34)
    while (j < len && isHtmlWhitespace(html[j])) j += 1;

    let attrVal = "";
    if (j < len && html[j] === "=") {
      // Before attribute value state (WHATWG §13.2.5.35)
      j += 1;
      while (j < len && isHtmlWhitespace(html[j])) j += 1;
      if (j >= len) {
        break;
      }
      const valCh = html[j];
      if (valCh === "\"" || valCh === "'") {
        // Quoted attribute value state (WHATWG §13.2.5.36–37)
        j += 1;
        const valStart = j;
        const closeQuote = html.indexOf(valCh, j);
        if (closeQuote === -1) {
          j = len;
          break;
        }
        if (collectAttrs && attrName && !attrs.has(attrName)) {
          attrVal = decodeHtmlEntities(html.slice(valStart, closeQuote));
        }
        j = closeQuote + 1;
      } else if (valCh === ">") {
        // Missing attribute value -> empty string and close tag (§13.2.5.35)
        if (collectAttrs && attrName && !attrs.has(attrName)) {
          attrs.set(attrName, "");
        }
        j += 1;
        closed = true;
        break;
      } else {
        // Unquoted attribute value state (WHATWG §13.2.5.38):
        // Consumes all characters including `"` and `'` up to HTML whitespace or `>`.
        const valStart = j;
        while (j < len && !isHtmlWhitespace(html[j]) && html[j] !== ">") {
          j += 1;
        }
        if (j >= len) {
          break;
        }
        if (collectAttrs && attrName && !attrs.has(attrName)) {
          attrVal = decodeHtmlEntities(html.slice(valStart, j));
        }
      }
    }

    // First-attribute-wins (WHATWG §13.2.5.33)
    if (collectAttrs && attrName && !attrs.has(attrName)) {
      attrs.set(attrName, attrVal);
    }
  }

  return {end: j, closed, selfClosing, attrs};
}

function scanRawTextEnd(html, startIndex, tagNameLower) {
  const len = html.length;
  const nameLen = tagNameLower.length;
  let k = startIndex;
  while (k < len) {
    const closeIdx = html.indexOf("</", k);
    if (closeIdx === -1) {
      return {bodyEnd: len, fullEnd: len, hasEndTag: false};
    }
    const candidateEnd = closeIdx + 2 + nameLen;
    if (
      candidateEnd < len &&
      toAsciiLower(html.slice(closeIdx + 2, candidateEnd)) === tagNameLower &&
      isEndTagBoundary(html[candidateEnd])
    ) {
      const tail = scanHtmlTagTail(html, candidateEnd, false);
      if (tail.closed) {
        return {bodyEnd: closeIdx, fullEnd: tail.end, hasEndTag: true};
      }
      return {bodyEnd: closeIdx, fullEnd: len, hasEndTag: false};
    }
    k = closeIdx + 2;
  }
  return {bodyEnd: len, fullEnd: len, hasEndTag: false};
}

function scanScriptDataEnd(html, startIndex) {
  const len = html.length;
  // WHATWG §13.2.5.15–31 script data / escaped / double-escaped state machine
  // 0=data, 1=escaped, 2=escapedDash, 3=escapedDashDash,
  // 4=doubleEscaped, 5=doubleEscapedDash, 6=doubleEscapedDashDash
  let state = 0;
  let k = startIndex;

  while (k < len) {
    const ch = html[k];
    if (state === 0) {
      const lt = html.indexOf("<", k);
      if (lt === -1) return {bodyEnd: len, fullEnd: len, hasEndTag: false};
      k = lt;
      if (html[k + 1] === "/") {
        const endName = k + 8;
        if (
          endName < len &&
          toAsciiLower(html.slice(k + 2, endName)) === "script" &&
          isEndTagBoundary(html[endName])
        ) {
          const tail = scanHtmlTagTail(html, endName, false);
          if (tail.closed) {
            return {bodyEnd: k, fullEnd: tail.end, hasEndTag: true};
          }
          return {bodyEnd: k, fullEnd: len, hasEndTag: false};
        }
        k += 2;
        continue;
      }
      if (html[k + 1] === "!" && html[k + 2] === "-" && html[k + 3] === "-") {
        k += 4;
        state = 3;
        continue;
      }
      k += 1;
      continue;
    }

    if (state === 1 || state === 2 || state === 3) {
      if (ch === "-") {
        state = state === 1 ? 2 : 3;
        k += 1;
        continue;
      }
      if (ch === ">" && state === 3) {
        state = 0;
        k += 1;
        continue;
      }
      if (ch === "<") {
        if (html[k + 1] === "/") {
          const endName = k + 8;
          if (
            endName < len &&
            toAsciiLower(html.slice(k + 2, endName)) === "script" &&
            isEndTagBoundary(html[endName])
          ) {
            const tail = scanHtmlTagTail(html, endName, false);
            if (tail.closed) {
              return {bodyEnd: k, fullEnd: tail.end, hasEndTag: true};
            }
            return {bodyEnd: k, fullEnd: len, hasEndTag: false};
          }
          state = 1;
          k += 2;
          continue;
        }
        const openName = k + 7;
        if (
          openName < len &&
          toAsciiLower(html.slice(k + 1, openName)) === "script" &&
          isEndTagBoundary(html[openName])
        ) {
          state = 4;
          k = openName + 1;
          continue;
        }
        state = 1;
        k += 1;
        continue;
      }
      state = 1;
      k += 1;
      continue;
    }

    // Double-escaped states (4, 5, 6)
    if (ch === "-") {
      state = state === 4 ? 5 : 6;
      k += 1;
      continue;
    }
    if (ch === ">" && state === 6) {
      state = 0;
      k += 1;
      continue;
    }
    if (ch === "<") {
      if (html[k + 1] === "/") {
        const endName = k + 8;
        if (
          endName < len &&
          toAsciiLower(html.slice(k + 2, endName)) === "script" &&
          isEndTagBoundary(html[endName])
        ) {
          state = 1;
          k = endName + 1;
          continue;
        }
        state = 4;
        k += 2;
        continue;
      }
      state = 4;
      k += 1;
      continue;
    }
    state = 4;
    k += 1;
  }

  return {bodyEnd: len, fullEnd: len, hasEndTag: false};
}

/**
 * Strictly O(L) single-pass WHATWG HTML5 lexical & tree-context scanner.
 * Context-aware across Data, Comments (`<!-->`, `<!--->`, `-->`, `--!>`, bogus)
 * with monotonic delimiter cursors, DOCTYPE, Start/End tags & attributes
 * (first-attribute-wins, unquoted quotes, HTML character reference decoding),
 * RCDATA/RAWTEXT/Script Data/Plaintext, isolated `<template>` frames, and exact
 * WHATWG §13.2.6 `<svg>`/`<math>` foreign content & integration point rules.
 */
export function tokenizeHtml(html) {
  const tokens = [];
  const len = html.length;
  let i = 0;
  let headClosed = false;
  let nextCommentArrow = -2;
  let nextCommentBang = -2;

  const createFrame = isTemplate => ({
    isTemplate,
    elements: [],
    htmlCounts: new Map(),
    foreignRunStack: [],
  });
  const scopeStack = [createFrame(false)];

  const activeFrame = () => scopeStack[scopeStack.length - 1];
  const currentNode = () => {
    const els = activeFrame().elements;
    return els.length > 0 ? els[els.length - 1] : null;
  };
  // WHATWG §13.2.5.42: CDATA allowed iff adjusted current node exists and is not in HTML namespace
  const isCdataAllowed = () => {
    const cur = currentNode();
    return cur !== null && cur.ns !== "html";
  };
  // WHATWG §13.2.6 Tree construction dispatcher for start tags
  const usesHtmlRulesForStartTag = tagName => {
    const cur = currentNode();
    if (!cur || cur.ns === "html") return true;
    if (cur.htmlIntegration) return true;
    if (cur.mathTextIntegration && tagName !== "mglyph" && tagName !== "malignmark") return true;
    if (cur.ns === "math" && cur.tag === "annotation-xml" && tagName === "svg") return true;
    return false;
  };

  const pushEl = (frame, el) => {
    const prev = frame.elements.length > 0 ? frame.elements[frame.elements.length - 1] : null;
    frame.elements.push(el);
    if (el.ns === "html") {
      frame.htmlCounts.set(el.tag, (frame.htmlCounts.get(el.tag) ?? 0) + 1);
    } else {
      if (!prev || prev.ns === "html") {
        frame.foreignRunStack.push(new Map());
      }
      const run = frame.foreignRunStack[frame.foreignRunStack.length - 1];
      run.set(el.tag, (run.get(el.tag) ?? 0) + 1);
    }
  };

  const popEl = frame => {
    const el = frame.elements.pop();
    if (!el) return null;
    if (el.ns === "html") {
      const next = (frame.htmlCounts.get(el.tag) ?? 1) - 1;
      if (next <= 0) frame.htmlCounts.delete(el.tag);
      else frame.htmlCounts.set(el.tag, next);
    } else {
      const run = frame.foreignRunStack[frame.foreignRunStack.length - 1];
      const next = (run.get(el.tag) ?? 1) - 1;
      if (next <= 0) run.delete(el.tag);
      else run.set(el.tag, next);
      if (run.size === 0) frame.foreignRunStack.pop();
    }
    return el;
  };

  const processHtmlEndTag = tagName => {
    if (tagName === "template" && scopeStack.length > 1) {
      scopeStack.pop();
      return;
    }
    const frame = activeFrame();
    if (
      scopeStack.length === 1 &&
      frame.foreignRunStack.length === 0 &&
      HEAD_CLOSING_END_TAGS.has(tagName)
    ) {
      headClosed = true;
    }
    // WHATWG §13.2.6.4.7: </body> and </html> do NOT pop elements from the stack of open elements
    if (tagName === "body" || tagName === "html") {
      return;
    }
    if ((frame.htmlCounts.get(tagName) ?? 0) > 0) {
      while (frame.elements.length > 0) {
        const popped = popEl(frame);
        if (popped.ns === "html" && popped.tag === tagName) break;
      }
    }
  };

  const pushText = (start, end) => {
    if (end <= start) return;
    if (!headClosed && scopeStack.length === 1 && activeFrame().foreignRunStack.length === 0) {
      for (let p = start; p < end; p += 1) {
        if (!isHtmlWhitespace(html[p])) {
          headClosed = true;
          break;
        }
      }
    }
    tokens.push({type: "text", start, end});
  };

  while (i < len) {
    const ch = html[i];
    if (ch !== "<") {
      const nextLt = html.indexOf("<", i + 1);
      const textEnd = nextLt === -1 ? len : nextLt;
      pushText(i, textEnd);
      i = textEnd;
      continue;
    }

    if (i + 1 >= len) {
      pushText(i, len);
      break;
    }

    const next = html[i + 1];

    // Markup declaration open state (WHATWG §13.2.5.42)
    if (next === "!") {
      if (html.startsWith("<!--", i)) {
        // Comment states (WHATWG §13.2.5.43–50) with monotonic O(L) delimiter cursors
        let end;
        if (html[i + 4] === ">") {
          end = i + 5;
        } else if (html[i + 4] === "-" && html[i + 5] === ">") {
          end = i + 6;
        } else {
          const searchFrom = i + 4;
          if (nextCommentArrow === -2 || (nextCommentArrow !== -1 && nextCommentArrow < searchFrom)) {
            nextCommentArrow = html.indexOf("-->", searchFrom);
          }
          if (nextCommentBang === -2 || (nextCommentBang !== -1 && nextCommentBang < searchFrom)) {
            nextCommentBang = html.indexOf("--!>", searchFrom);
          }
          if (nextCommentArrow !== -1 && (nextCommentBang === -1 || nextCommentArrow < nextCommentBang)) {
            end = nextCommentArrow + 3;
          } else if (nextCommentBang !== -1) {
            end = nextCommentBang + 4;
          } else {
            end = len;
          }
        }
        tokens.push({type: "comment", start: i, end});
        i = end;
        continue;
      }

      if (toAsciiLower(html.slice(i + 2, i + 9)) === "doctype") {
        // DOCTYPE states (WHATWG §13.2.5.52–67): always closes on first `>` or EOF
        const gt = html.indexOf(">", i + 2);
        const end = gt === -1 ? len : gt + 1;
        tokens.push({type: "doctype", start: i, end, raw: html.slice(i, end)});
        i = end;
        continue;
      }

      if (isCdataAllowed() && html.startsWith("<![CDATA[", i)) {
        const cdataEnd = html.indexOf("]]>", i + 9);
        const end = cdataEnd === -1 ? len : cdataEnd + 3;
        tokens.push({type: "cdata", start: i, end});
        i = end;
        continue;
      }

      // Bogus comment state (WHATWG §13.2.5.41)
      const gt = html.indexOf(">", i + 2);
      const end = gt === -1 ? len : gt + 1;
      tokens.push({type: "comment", bogus: true, start: i, end});
      i = end;
      continue;
    }

    // Processing instruction -> Bogus comment state (WHATWG §13.2.5.6 -> §13.2.5.41)
    if (next === "?") {
      const gt = html.indexOf(">", i + 2);
      const end = gt === -1 ? len : gt + 1;
      tokens.push({type: "comment", bogus: true, start: i, end});
      i = end;
      continue;
    }

    // End tag open state (WHATWG §13.2.5.7)
    if (next === "/") {
      if (i + 2 >= len) {
        pushText(i, len);
        break;
      }
      const afterSlash = html[i + 2];
      if (afterSlash === ">") {
        // Empty end tag `</>` is ignored
        i += 3;
        continue;
      }
      if (isAsciiAlpha(afterSlash)) {
        let nameEnd = i + 2;
        while (
          nameEnd < len &&
          !isHtmlWhitespace(html[nameEnd]) &&
          html[nameEnd] !== "/" &&
          html[nameEnd] !== ">"
        ) {
          nameEnd += 1;
        }
        const tagName = toAsciiLower(html.slice(i + 2, nameEnd));
        const tail = scanHtmlTagTail(html, nameEnd, false);
        if (!tail.closed) {
          i = len;
          break;
        }
        tokens.push({type: "endTag", tagName, start: i, end: tail.end});

        const cur = currentNode();
        if (!cur || cur.ns === "html") {
          processHtmlEndTag(tagName);
        } else if (tagName === "p" || tagName === "br") {
          // WHATWG §13.2.6.5 special foreign breakout end tags </p> and </br>
          const frame = activeFrame();
          while (frame.elements.length > 0) {
            const top = frame.elements[frame.elements.length - 1];
            if (top.ns === "html" || top.htmlIntegration || top.mathTextIntegration) break;
            popEl(frame);
          }
          processHtmlEndTag(tagName);
        } else {
          // WHATWG §13.2.6.5 "Any other end tag": match within current contiguous foreign run,
          // otherwise delegate to HTML rules (which unwinds HTML ancestors & </template>).
          const frame = activeFrame();
          const topRun = frame.foreignRunStack[frame.foreignRunStack.length - 1];
          if (topRun && (topRun.get(tagName) ?? 0) > 0) {
            while (frame.elements.length > 0) {
              const popped = popEl(frame);
              if (popped.ns !== "html" && popped.tag === tagName) break;
            }
          } else {
            processHtmlEndTag(tagName);
          }
        }
        i = tail.end;
        continue;
      }
      // Non-ASCII-alpha after `</` -> Bogus comment state (§13.2.5.7 -> §13.2.5.41)
      const gt = html.indexOf(">", i + 2);
      const end = gt === -1 ? len : gt + 1;
      tokens.push({type: "comment", bogus: true, start: i, end});
      i = end;
      continue;
    }

    // Start tag (WHATWG §13.2.5.8 -> §13.2.5.32–40)
    if (isAsciiAlpha(next)) {
      let nameEnd = i + 1;
      while (
        nameEnd < len &&
        !isHtmlWhitespace(html[nameEnd]) &&
        html[nameEnd] !== "/" &&
        html[nameEnd] !== ">"
      ) {
        nameEnd += 1;
      }
      const tagName = toAsciiLower(html.slice(i + 1, nameEnd));
      const tail = scanHtmlTagTail(html, nameEnd, true);
      if (!tail.closed) {
        i = len;
        break;
      }

      let inHtmlRules = usesHtmlRulesForStartTag(tagName);
      if (
        !inHtmlRules &&
        (
          FOREIGN_BREAKOUT_TAGS.has(tagName) ||
          (tagName === "font" && (tail.attrs.has("color") || tail.attrs.has("face") || tail.attrs.has("size")))
        )
      ) {
        const frame = activeFrame();
        while (frame.elements.length > 0) {
          const top = frame.elements[frame.elements.length - 1];
          if (top.ns === "html" || top.htmlIntegration || top.mathTextIntegration) break;
          popEl(frame);
        }
        inHtmlRules = true;
      }

      const inTemplateNow = scopeStack.length > 1;
      const curAfterBreakout = currentNode();
      const hasOpenForeign = activeFrame().foreignRunStack.length > 0;
      const inForeignNow = !inHtmlRules;
      if (!headClosed && !inTemplateNow && !hasOpenForeign && !HEAD_ALLOWED_TAGS.has(tagName)) {
        headClosed = true;
      }
      const inHeadNow = !headClosed && !inTemplateNow && !hasOpenForeign;

      const token = {
        type: "startTag",
        tagName,
        attrs: tail.attrs,
        selfClosing: tail.selfClosing,
        start: i,
        end: tail.end,
        fullEnd: tail.end,
        bodyStart: null,
        bodyEnd: null,
        hasEndTag: false,
        inHead: inHeadNow,
        inTemplate: inTemplateNow,
        inForeign: inForeignNow,
      };
      tokens.push(token);
      i = tail.end;

      const frame = activeFrame();
      if (inHtmlRules) {
        if (tagName === "svg" || tagName === "math") {
          if (!tail.selfClosing) {
            pushEl(frame, {
              ns: tagName,
              tag: tagName,
              htmlIntegration: false,
              mathTextIntegration: false,
            });
          }
          continue;
        }
        if (tagName === "template") {
          scopeStack.push(createFrame(true));
          continue;
        }
        if (tagName === "plaintext") {
          token.bodyStart = i;
          token.bodyEnd = len;
          token.fullEnd = len;
          i = len;
          continue;
        }
        if (RCDATA_RAWTEXT_TAGS.has(tagName)) {
          const span = tagName === "script"
            ? scanScriptDataEnd(html, i)
            : scanRawTextEnd(html, i, tagName);
          token.bodyStart = i;
          token.bodyEnd = span.bodyEnd;
          token.fullEnd = span.fullEnd;
          token.hasEndTag = span.hasEndTag;
          i = span.fullEnd;
          continue;
        }
        if (!HTML_VOID_TAGS.has(tagName)) {
          pushEl(frame, {
            ns: "html",
            tag: tagName,
            htmlIntegration: false,
            mathTextIntegration: false,
          });
        }
      } else if (!tail.selfClosing) {
        const parentNs = curAfterBreakout.ns;
        const isSvgHtmlInt = parentNs === "svg" && SVG_HTML_INTEGRATION_TAGS.has(tagName);
        const isMathHtmlInt =
          parentNs === "math" &&
          tagName === "annotation-xml" &&
          isHtmlAnnotationXmlEncoding(tail.attrs.get("encoding"));
        const isMathTextInt = parentNs === "math" && MATH_TEXT_INTEGRATION_TAGS.has(tagName);
        pushEl(frame, {
          ns: parentNs,
          tag: tagName,
          htmlIntegration: isSvgHtmlInt || isMathHtmlInt,
          mathTextIntegration: isMathTextInt,
        });
      }
      continue;
    }

    // Literal `<` in Data state: advance by 1 so `<<script>` still parses `<script>`
    pushText(i, i + 1);
    i += 1;
  }

  return tokens;
}

// ============================================================================
// W3C CSS Syntax Level 3 (§3.3 Preprocessing + §4.3 Tokenization) & Policy
// Strictly O(L), zero-dependency, shared uniformly by external CSS & inline style
// ============================================================================

function isCssDigit(cp) {
  return cp >= 0x30 && cp <= 0x39;
}

function isCssHexDigit(cp) {
  return (
    (cp >= 0x30 && cp <= 0x39) ||
    (cp >= 0x41 && cp <= 0x46) ||
    (cp >= 0x61 && cp <= 0x66)
  );
}

function cssHexDigitValue(cp) {
  if (cp <= 0x39) return cp - 0x30;
  if (cp <= 0x46) return cp - 0x41 + 10;
  return cp - 0x61 + 10;
}

function isCssWhitespace(cp) {
  // §3.3 already folded \r\n, \r, and \f into 0x0a
  return cp === 0x0a || cp === 0x09 || cp === 0x20;
}

function isCssNonPrintable(cp) {
  return (
    (cp >= 0x00 && cp <= 0x08) ||
    cp === 0x0b ||
    (cp >= 0x0e && cp <= 0x1f) ||
    cp === 0x7f
  );
}

function isCssNonAsciiIdentCodePoint(cp) {
  // Exact W3C CSS Syntax Level 3 §4.2 non-ASCII ident code point ranges
  return (
    cp === 0x00b7 ||
    (cp >= 0x00c0 && cp <= 0x00d6) ||
    (cp >= 0x00d8 && cp <= 0x00f6) ||
    (cp >= 0x00f8 && cp <= 0x037d) ||
    (cp >= 0x037f && cp <= 0x1fff) ||
    cp === 0x200c ||
    cp === 0x200d ||
    cp === 0x203f ||
    cp === 0x2040 ||
    (cp >= 0x2070 && cp <= 0x218f) ||
    (cp >= 0x2c00 && cp <= 0x2fef) ||
    (cp >= 0x3001 && cp <= 0xd7ff) ||
    (cp >= 0xf900 && cp <= 0xfdcf) ||
    (cp >= 0xfdf0 && cp <= 0xfffd) ||
    cp >= 0x10000
  );
}

function isCssIdentStart(cp) {
  return (
    (cp >= 0x41 && cp <= 0x5a) ||
    (cp >= 0x61 && cp <= 0x7a) ||
    cp === 0x5f ||
    isCssNonAsciiIdentCodePoint(cp)
  );
}

function isCssIdentCodePoint(cp) {
  return isCssIdentStart(cp) || isCssDigit(cp) || cp === 0x2d;
}

function isCssValidEscape(cp1, cp2) {
  // §4.3.8: '\' followed by anything other than newline (EOF -1 is valid)
  return cp1 === 0x5c && cp2 !== 0x0a;
}

function wouldStartCssIdentSequence(cp1, cp2, cp3) {
  // §4.3.9
  if (cp1 === 0x2d) {
    return isCssIdentStart(cp2) || cp2 === 0x2d || isCssValidEscape(cp2, cp3);
  }
  if (isCssIdentStart(cp1)) return true;
  if (cp1 === 0x5c) return isCssValidEscape(cp1, cp2);
  return false;
}

function wouldStartCssNumber(cp1, cp2, cp3) {
  // §4.3.10
  if (cp1 === 0x2b || cp1 === 0x2d) {
    if (isCssDigit(cp2)) return true;
    if (cp2 === 0x2e && isCssDigit(cp3)) return true;
    return false;
  }
  if (cp1 === 0x2e) return isCssDigit(cp2);
  return isCssDigit(cp1);
}

function trimCssWhitespace(str) {
  let start = 0;
  let end = str.length;
  while (start < end && isHtmlWhitespace(str[start])) start += 1;
  while (end > start && isHtmlWhitespace(str[end - 1])) end -= 1;
  return str.slice(start, end);
}

/**
 * W3C CSS Syntax Level 3 §3.3 Input Stream Preprocessing with exact UTF-16 offset map.
 * Folds \r\n, \r, \f -> U+000A; replaces U+0000 and unpaired surrogates with U+FFFD;
 * combines valid surrogate pairs into scalar code points U+10000..U+10FFFF.
 */
function preprocessCssInput(css) {
  const str = String(css ?? "");
  const rawLen = str.length;
  const codePoints = new Int32Array(rawLen);
  const origOffsets = new Int32Array(rawLen + 1);
  let i = 0;
  let n = 0;

  while (i < rawLen) {
    const cu = str.charCodeAt(i);
    origOffsets[n] = i;
    if (cu === 0x0d) {
      codePoints[n] = 0x0a;
      n += 1;
      i += (i + 1 < rawLen && str.charCodeAt(i + 1) === 0x0a) ? 2 : 1;
      continue;
    }
    if (cu === 0x0c) {
      codePoints[n] = 0x0a;
      n += 1;
      i += 1;
      continue;
    }
    if (cu === 0x00) {
      codePoints[n] = 0xfffd;
      n += 1;
      i += 1;
      continue;
    }
    if (cu >= 0xd800 && cu <= 0xdbff) {
      const cu2 = i + 1 < rawLen ? str.charCodeAt(i + 1) : 0;
      if (cu2 >= 0xdc00 && cu2 <= 0xdfff) {
        codePoints[n] = ((cu - 0xd800) << 10) + (cu2 - 0xdc00) + 0x10000;
        n += 1;
        i += 2;
      } else {
        codePoints[n] = 0xfffd;
        n += 1;
        i += 1;
      }
      continue;
    }
    if (cu >= 0xdc00 && cu <= 0xdfff) {
      codePoints[n] = 0xfffd;
      n += 1;
      i += 1;
      continue;
    }
    codePoints[n] = cu;
    n += 1;
    i += 1;
  }

  origOffsets[n] = rawLen;
  return {codePoints, origOffsets, length: n, rawLen};
}

/**
 * Strictly O(L) spec-complete W3C CSS Syntax Level 3 §4.3 tokenizer covering all 25 token types.
 * Every token preserves exact raw UTF-16 [start, end) offsets into the original CSS string.
 */
export function tokenizeCss(css) {
  const {codePoints, origOffsets, length: n, rawLen} = preprocessCssInput(css);
  const tokens = [];
  let pos = 0;

  function cpAt(idx) {
    return idx < n ? codePoints[idx] : -1;
  }

  function consumeComments() {
    // §4.3.2: Comments are non-whitespace token boundaries and emit no synthetic spaces
    while (pos + 1 < n && codePoints[pos] === 0x2f && codePoints[pos + 1] === 0x2a) {
      pos += 2;
      while (pos < n) {
        if (codePoints[pos] === 0x2a && pos + 1 < n && codePoints[pos + 1] === 0x2f) {
          pos += 2;
          break;
        }
        pos += 1;
      }
    }
  }

  function consumeEscapedCodePoint() {
    // §4.3.7: Assumes leading '\' was already consumed
    if (pos >= n) return "\uFFFD";
    const cp = codePoints[pos];
    pos += 1;
    if (isCssHexDigit(cp)) {
      let val = cssHexDigitValue(cp);
      let count = 1;
      while (count < 6 && pos < n && isCssHexDigit(codePoints[pos])) {
        val = (val << 4) | cssHexDigitValue(codePoints[pos]);
        pos += 1;
        count += 1;
      }
      if (pos < n && isCssWhitespace(codePoints[pos])) {
        pos += 1;
      }
      if (val === 0 || (val >= 0xd800 && val <= 0xdfff) || val > 0x10ffff) {
        return "\uFFFD";
      }
      return String.fromCodePoint(val);
    }
    return String.fromCodePoint(cp);
  }

  function consumeIdentSequence() {
    // §4.3.11
    let value = "";
    let escaped = false;
    while (pos < n) {
      const cp = codePoints[pos];
      if (isCssIdentCodePoint(cp)) {
        value += String.fromCodePoint(cp);
        pos += 1;
      } else if (isCssValidEscape(cp, cpAt(pos + 1))) {
        pos += 1;
        escaped = true;
        value += consumeEscapedCodePoint();
      } else {
        break;
      }
    }
    return {value, escaped};
  }

  function consumeNumber() {
    // §4.3.12
    let numType = "integer";
    let repr = "";
    if (pos < n && (codePoints[pos] === 0x2b || codePoints[pos] === 0x2d)) {
      repr += String.fromCharCode(codePoints[pos]);
      pos += 1;
    }
    while (pos < n && isCssDigit(codePoints[pos])) {
      repr += String.fromCharCode(codePoints[pos]);
      pos += 1;
    }
    if (pos + 1 < n && codePoints[pos] === 0x2e && isCssDigit(codePoints[pos + 1])) {
      numType = "number";
      repr += ".";
      pos += 1;
      while (pos < n && isCssDigit(codePoints[pos])) {
        repr += String.fromCharCode(codePoints[pos]);
        pos += 1;
      }
    }
    if (pos < n && (codePoints[pos] === 0x45 || codePoints[pos] === 0x65)) {
      const next1 = cpAt(pos + 1);
      const next2 = cpAt(pos + 2);
      const hasSignedExp = (next1 === 0x2b || next1 === 0x2d) && isCssDigit(next2);
      const hasPlainExp = isCssDigit(next1);
      if (hasSignedExp || hasPlainExp) {
        numType = "number";
        repr += String.fromCharCode(codePoints[pos]);
        pos += 1;
        if (hasSignedExp) {
          repr += String.fromCharCode(codePoints[pos]);
          pos += 1;
        }
        while (pos < n && isCssDigit(codePoints[pos])) {
          repr += String.fromCharCode(codePoints[pos]);
          pos += 1;
        }
      }
    }
    return {value: repr, numericValue: Number(repr), numType};
  }

  function consumeNumericToken(startIdx) {
    // §4.3.3
    const num = consumeNumber();
    if (wouldStartCssIdentSequence(cpAt(pos), cpAt(pos + 1), cpAt(pos + 2))) {
      const unitIdent = consumeIdentSequence();
      return {
        type: "dimension",
        value: num.value,
        numericValue: num.numericValue,
        numType: num.numType,
        unit: unitIdent.value,
        escaped: unitIdent.escaped,
        start: origOffsets[startIdx],
        end: origOffsets[pos],
      };
    }
    if (pos < n && codePoints[pos] === 0x25) {
      pos += 1;
      return {
        type: "percentage",
        value: num.value,
        numericValue: num.numericValue,
        start: origOffsets[startIdx],
        end: origOffsets[pos],
      };
    }
    return {
      type: "number",
      value: num.value,
      numericValue: num.numericValue,
      numType: num.numType,
      start: origOffsets[startIdx],
      end: origOffsets[pos],
    };
  }

  function consumeStringToken(startIdx, endingCp) {
    // §4.3.4: Assumes opening quote was already consumed
    let value = "";
    while (pos < n) {
      const cp = codePoints[pos];
      if (cp === endingCp) {
        pos += 1;
        return {
          type: "string",
          value,
          unterminated: false,
          start: origOffsets[startIdx],
          end: origOffsets[pos],
        };
      }
      if (cp === 0x0a) {
        // Do NOT consume newline: reconsumed as next <whitespace-token>
        return {
          type: "bad-string",
          value,
          start: origOffsets[startIdx],
          end: origOffsets[pos],
        };
      }
      if (cp === 0x5c) {
        pos += 1;
        if (pos >= n) {
          // §4.3.4: '\' at EOF inside string emits unterminated string with NO U+FFFD
          return {
            type: "string",
            value,
            unterminated: true,
            start: origOffsets[startIdx],
            end: origOffsets[pos],
          };
        }
        if (codePoints[pos] === 0x0a) {
          // Line continuation: elide backslash + newline
          pos += 1;
        } else {
          value += consumeEscapedCodePoint();
        }
        continue;
      }
      value += String.fromCodePoint(cp);
      pos += 1;
    }
    return {
      type: "string",
      value,
      unterminated: true,
      start: origOffsets[startIdx],
      end: origOffsets[pos],
    };
  }

  function consumeBadUrlRemnants() {
    // §4.3.14
    while (pos < n) {
      const cp = codePoints[pos];
      if (cp === 0x29) {
        pos += 1;
        return;
      }
      if (isCssValidEscape(cp, cpAt(pos + 1))) {
        pos += 1;
        consumeEscapedCodePoint();
      } else {
        pos += 1;
      }
    }
  }

  function consumeUrlToken(startIdx, firstNonWsIdx, escaped) {
    // §4.3.6
    pos = firstNonWsIdx;
    let value = "";
    while (pos < n) {
      const cp = codePoints[pos];
      if (cp === 0x29) {
        pos += 1;
        return {
          type: "url",
          value,
          escaped,
          unterminated: false,
          start: origOffsets[startIdx],
          end: origOffsets[pos],
        };
      }
      if (isCssWhitespace(cp)) {
        while (pos < n && isCssWhitespace(codePoints[pos])) pos += 1;
        if (pos >= n) {
          return {
            type: "url",
            value,
            escaped,
            unterminated: true,
            start: origOffsets[startIdx],
            end: origOffsets[pos],
          };
        }
        if (codePoints[pos] === 0x29) {
          pos += 1;
          return {
            type: "url",
            value,
            escaped,
            unterminated: false,
            start: origOffsets[startIdx],
            end: origOffsets[pos],
          };
        }
        consumeBadUrlRemnants();
        return {
          type: "bad-url",
          value,
          escaped,
          start: origOffsets[startIdx],
          end: origOffsets[pos],
        };
      }
      if (cp === 0x22 || cp === 0x27 || cp === 0x28 || isCssNonPrintable(cp)) {
        pos += 1;
        consumeBadUrlRemnants();
        return {
          type: "bad-url",
          value,
          escaped,
          start: origOffsets[startIdx],
          end: origOffsets[pos],
        };
      }
      if (cp === 0x5c) {
        if (isCssValidEscape(cp, cpAt(pos + 1))) {
          pos += 1;
          value += consumeEscapedCodePoint();
          continue;
        }
        pos += 1;
        consumeBadUrlRemnants();
        return {
          type: "bad-url",
          value,
          escaped,
          start: origOffsets[startIdx],
          end: origOffsets[pos],
        };
      }
      value += String.fromCodePoint(cp);
      pos += 1;
    }
    return {
      type: "url",
      value,
      escaped,
      unterminated: true,
      start: origOffsets[startIdx],
      end: origOffsets[pos],
    };
  }

  function consumeIdentLikeToken(startIdx) {
    // §4.3.6
    const ident = consumeIdentSequence();
    if (toAsciiLower(ident.value) === "url" && pos < n && codePoints[pos] === 0x28) {
      pos += 1;
      let peek = pos;
      while (peek < n && isCssWhitespace(codePoints[peek])) peek += 1;
      const nextCp = cpAt(peek);
      if (nextCp === 0x22 || nextCp === 0x27) {
        return {
          type: "function",
          value: ident.value,
          escaped: ident.escaped,
          start: origOffsets[startIdx],
          end: origOffsets[pos],
        };
      }
      return consumeUrlToken(startIdx, peek, ident.escaped);
    }
    if (pos < n && codePoints[pos] === 0x28) {
      pos += 1;
      return {
        type: "function",
        value: ident.value,
        escaped: ident.escaped,
        start: origOffsets[startIdx],
        end: origOffsets[pos],
      };
    }
    return {
      type: "ident",
      value: ident.value,
      escaped: ident.escaped,
      start: origOffsets[startIdx],
      end: origOffsets[pos],
    };
  }

  while (pos < n) {
    consumeComments();
    if (pos >= n) break;

    const startIdx = pos;
    const cp = codePoints[pos];

    if (isCssWhitespace(cp)) {
      let value = "";
      while (pos < n && isCssWhitespace(codePoints[pos])) {
        value += String.fromCharCode(codePoints[pos]);
        pos += 1;
      }
      tokens.push({
        type: "whitespace",
        value,
        start: origOffsets[startIdx],
        end: origOffsets[pos],
      });
      continue;
    }

    if (cp === 0x22 || cp === 0x27) {
      pos += 1;
      tokens.push(consumeStringToken(startIdx, cp));
      continue;
    }

    if (cp === 0x23) {
      pos += 1;
      if (
        (pos < n && isCssIdentCodePoint(codePoints[pos])) ||
        isCssValidEscape(cpAt(pos), cpAt(pos + 1))
      ) {
        const flag = wouldStartCssIdentSequence(cpAt(pos), cpAt(pos + 1), cpAt(pos + 2))
          ? "id"
          : "unrestricted";
        const ident = consumeIdentSequence();
        tokens.push({
          type: "hash",
          value: ident.value,
          flag,
          escaped: ident.escaped,
          start: origOffsets[startIdx],
          end: origOffsets[pos],
        });
      } else {
        tokens.push({
          type: "delim",
          value: "#",
          start: origOffsets[startIdx],
          end: origOffsets[pos],
        });
      }
      continue;
    }

    if (cp === 0x28) {
      pos += 1;
      tokens.push({type: "(", value: "(", start: origOffsets[startIdx], end: origOffsets[pos]});
      continue;
    }
    if (cp === 0x29) {
      pos += 1;
      tokens.push({type: ")", value: ")", start: origOffsets[startIdx], end: origOffsets[pos]});
      continue;
    }
    if (cp === 0x2b) {
      if (wouldStartCssNumber(cp, cpAt(pos + 1), cpAt(pos + 2))) {
        tokens.push(consumeNumericToken(startIdx));
      } else {
        pos += 1;
        tokens.push({type: "delim", value: "+", start: origOffsets[startIdx], end: origOffsets[pos]});
      }
      continue;
    }
    if (cp === 0x2c) {
      pos += 1;
      tokens.push({type: "comma", value: ",", start: origOffsets[startIdx], end: origOffsets[pos]});
      continue;
    }
    if (cp === 0x2d) {
      if (wouldStartCssNumber(cp, cpAt(pos + 1), cpAt(pos + 2))) {
        tokens.push(consumeNumericToken(startIdx));
      } else if (cpAt(pos + 1) === 0x2d && cpAt(pos + 2) === 0x3e) {
        pos += 3;
        tokens.push({type: "CDC", value: "-->", start: origOffsets[startIdx], end: origOffsets[pos]});
      } else if (wouldStartCssIdentSequence(cp, cpAt(pos + 1), cpAt(pos + 2))) {
        tokens.push(consumeIdentLikeToken(startIdx));
      } else {
        pos += 1;
        tokens.push({type: "delim", value: "-", start: origOffsets[startIdx], end: origOffsets[pos]});
      }
      continue;
    }
    if (cp === 0x2e) {
      if (wouldStartCssNumber(cp, cpAt(pos + 1), cpAt(pos + 2))) {
        tokens.push(consumeNumericToken(startIdx));
      } else {
        pos += 1;
        tokens.push({type: "delim", value: ".", start: origOffsets[startIdx], end: origOffsets[pos]});
      }
      continue;
    }
    if (cp === 0x3a) {
      pos += 1;
      tokens.push({type: "colon", value: ":", start: origOffsets[startIdx], end: origOffsets[pos]});
      continue;
    }
    if (cp === 0x3b) {
      pos += 1;
      tokens.push({type: "semicolon", value: ";", start: origOffsets[startIdx], end: origOffsets[pos]});
      continue;
    }
    if (cp === 0x3c) {
      if (cpAt(pos + 1) === 0x21 && cpAt(pos + 2) === 0x2d && cpAt(pos + 3) === 0x2d) {
        pos += 4;
        tokens.push({type: "CDO", value: "<!--", start: origOffsets[startIdx], end: origOffsets[pos]});
      } else {
        pos += 1;
        tokens.push({type: "delim", value: "<", start: origOffsets[startIdx], end: origOffsets[pos]});
      }
      continue;
    }
    if (cp === 0x40) {
      pos += 1;
      if (wouldStartCssIdentSequence(cpAt(pos), cpAt(pos + 1), cpAt(pos + 2))) {
        const ident = consumeIdentSequence();
        tokens.push({
          type: "at-keyword",
          value: ident.value,
          escaped: ident.escaped,
          start: origOffsets[startIdx],
          end: origOffsets[pos],
        });
      } else {
        tokens.push({type: "delim", value: "@", start: origOffsets[startIdx], end: origOffsets[pos]});
      }
      continue;
    }
    if (cp === 0x5b) {
      pos += 1;
      tokens.push({type: "[", value: "[", start: origOffsets[startIdx], end: origOffsets[pos]});
      continue;
    }
    if (cp === 0x5c) {
      if (isCssValidEscape(cp, cpAt(pos + 1))) {
        tokens.push(consumeIdentLikeToken(startIdx));
      } else {
        pos += 1;
        tokens.push({type: "delim", value: "\\", start: origOffsets[startIdx], end: origOffsets[pos]});
      }
      continue;
    }
    if (cp === 0x5d) {
      pos += 1;
      tokens.push({type: "]", value: "]", start: origOffsets[startIdx], end: origOffsets[pos]});
      continue;
    }
    if (cp === 0x7b) {
      pos += 1;
      tokens.push({type: "{", value: "{", start: origOffsets[startIdx], end: origOffsets[pos]});
      continue;
    }
    if (cp === 0x7d) {
      pos += 1;
      tokens.push({type: "}", value: "}", start: origOffsets[startIdx], end: origOffsets[pos]});
      continue;
    }
    if (isCssDigit(cp)) {
      tokens.push(consumeNumericToken(startIdx));
      continue;
    }
    if (isCssIdentStart(cp)) {
      tokens.push(consumeIdentLikeToken(startIdx));
      continue;
    }

    pos += 1;
    tokens.push({
      type: "delim",
      value: String.fromCodePoint(cp),
      start: origOffsets[startIdx],
      end: origOffsets[pos],
    });
  }

  tokens.push({type: "eof", value: "", start: rawLen, end: rawLen});
  return tokens;
}

/**
 * Single unified fail-closed CSS token-stream security policy validator
 * shared identically by external stylesheets (allowSafeUrls: true) and
 * inline HTML style="..." attributes (allowSafeUrls: false).
 */
function inspectCssTokens(tokens, {contextLabel, allowSafeUrls}) {
  const urlRefs = [];

  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx];

    if (tok.type === "at-keyword") {
      const lower = toAsciiLower(tok.value);
      if (DISALLOWED_CSS_AT_RULES.has(lower)) {
        throw new Error(`Unsupported CSS @${lower} in ${contextLabel}`);
      }
      continue;
    }

    if (tok.type === "delim" && tok.value === "@") {
      let j = idx + 1;
      while (j < tokens.length && tokens[j].type === "whitespace") j += 1;
      const nextTok = tokens[j];
      if (nextTok && (nextTok.type === "ident" || nextTok.type === "function")) {
        const lower = toAsciiLower(nextTok.value);
        if (DISALLOWED_CSS_AT_RULES.has(lower)) {
          throw new Error(`Unsupported CSS @${lower} in ${contextLabel}`);
        }
      }
      continue;
    }

    if (tok.type === "bad-string") {
      throw new Error(`Malformed CSS string in ${contextLabel}`);
    }

    if (tok.type === "string") {
      if (tok.unterminated) {
        throw new Error(`Unterminated CSS string in ${contextLabel}`);
      }
      continue;
    }

    if (tok.type === "bad-url") {
      if (!allowSafeUrls) {
        throw new Error(`Unsupported CSS url() in ${contextLabel}`);
      }
      if (tok.escaped) {
        throw new Error(`Unsupported escaped CSS url() in ${contextLabel}`);
      }
      throw new Error(`Malformed unquoted CSS url() in ${contextLabel}`);
    }

    if (tok.type === "url") {
      if (!allowSafeUrls) {
        throw new Error(`Unsupported CSS url() in ${contextLabel}`);
      }
      if (tok.escaped) {
        throw new Error(`Unsupported escaped CSS url() in ${contextLabel}`);
      }
      if (tok.unterminated) {
        throw new Error(`Unterminated CSS url() in ${contextLabel}`);
      }
      urlRefs.push({value: tok.value, start: tok.start, end: tok.end});
      continue;
    }

    if (tok.type === "function") {
      const lower = toAsciiLower(tok.value);
      if (lower === "url") {
        if (!allowSafeUrls) {
          throw new Error(`Unsupported CSS url() in ${contextLabel}`);
        }
        if (tok.escaped) {
          throw new Error(`Unsupported escaped CSS url() in ${contextLabel}`);
        }
        let j = idx + 1;
        while (j < tokens.length && tokens[j].type === "whitespace") j += 1;
        const arg = tokens[j];
        if (!arg || arg.type === "eof") {
          throw new Error(`Unterminated CSS url() in ${contextLabel}`);
        }
        if (arg.type === "bad-string" || (arg.type === "string" && arg.unterminated)) {
          throw new Error(`Unterminated string in CSS url() in ${contextLabel}`);
        }
        if (arg.type !== "string") {
          throw new Error(`Unsupported or unterminated CSS url() in ${contextLabel}`);
        }
        j += 1;
        while (j < tokens.length && tokens[j].type === "whitespace") j += 1;
        const close = tokens[j];
        if (!close || close.type !== ")") {
          throw new Error(`Unsupported or unterminated CSS url() in ${contextLabel}`);
        }
        urlRefs.push({value: arg.value, start: tok.start, end: close.end});
        idx = j;
        continue;
      }
      if (DISALLOWED_CSS_FUNCTIONS.has(lower)) {
        throw new Error(`Unsupported CSS ${lower}() in ${contextLabel}`);
      }
    }
  }

  return urlRefs;
}

/**
 * Strictly O(L) inline style="..." CSS loader check powered by W3C CSS Syntax Level 3 tokenization.
 */
function hasDisallowedInlineCss(styleValue) {
  if (!styleValue) return false;
  try {
    inspectCssTokens(tokenizeCss(styleValue), {
      contextLabel: "inline style",
      allowSafeUrls: false,
    });
    return false;
  } catch {
    return true;
  }
}

async function inlineCssSvgUrls(rootDir, cssRelPath, cssSource) {
  const urlRefs = inspectCssTokens(tokenizeCss(cssSource), {
    contextLabel: cssRelPath,
    allowSafeUrls: true,
  });
  if (urlRefs.length === 0) {
    return cssSource;
  }

  let result = "";
  let cursor = 0;

  for (const ref of urlRefs) {
    const trimmedWs = trimCssWhitespace(ref.value);
    if (!trimmedWs) {
      continue;
    }
    if (trimmedWs.startsWith("#") && !/[\u0000-\u001f\u007f]/.test(trimmedWs)) {
      continue;
    }
    const normalizedUrl = normalizeHtmlUrl(ref.value);
    if (/^data:/i.test(normalizedUrl) || /^data:/i.test(trimmedWs)) {
      if (hasDisallowedUrlValue(ref.value, {allowSvgDataUrl: true})) {
        throw new Error(`Disallowed CSS data URL "${ref.value}" in ${cssRelPath}`);
      }
      continue;
    }

    const {targetFull, rel} = resolveAssetPath(rootDir, cssRelPath, normalizedUrl);
    if (path.extname(rel).toLowerCase() !== ".svg") {
      throw new Error(`Unsupported CSS asset URL "${normalizedUrl}" in ${cssRelPath}`);
    }
    const svgBytes = await readFile(targetFull);
    const dataUrl = `data:image/svg+xml;base64,${svgBytes.toString("base64")}`;
    result += cssSource.slice(cursor, ref.start) + `url("${dataUrl}")`;
    cursor = ref.end;
  }

  if (cursor === 0) {
    return cssSource;
  }
  return result + cssSource.slice(cursor);
}

/**
 * Builds the standalone single-file FURUNO FAR-2127 HTML bundle in memory
 * and optionally writes it to disk.
 */
export async function buildStandaloneHtml({
  rootDir = DEFAULT_ROOT,
  outFile,
  outPath,
  write = true,
} = {}) {
  const resolvedOutFile = outFile ?? outPath ?? path.join(rootDir, DEFAULT_OUT_REL);

  await verifyRuntimeTree(rootDir);

  const indexHtml = await readFile(path.join(rootDir, INDEX_REL), "utf8");

  // Layer 2: Two-pass fail-closed HTML5 validation of source web/far2127/index.html
  const sourceTokens = tokenizeHtml(indexHtml);
  const entryModules = [];

  // Pass 1: Validate <meta>, <script>, <link> first (preserves exact existing error messages)
  for (const tok of sourceTokens) {
    if (tok.type !== "startTag") continue;

    if (tok.tagName === "meta") {
      const httpEquiv = toAsciiLower(trimHtmlWhitespace(tok.attrs.get("http-equiv") ?? ""));
      if (httpEquiv === "content-security-policy") {
        throw new Error(`Source ${INDEX_REL} must not declare a static Content-Security-Policy meta tag`);
      }
      if (httpEquiv) {
        throw new Error(`Unsupported <meta http-equiv="${httpEquiv}"> is not permitted in ${INDEX_REL}`);
      }
      continue;
    }

    if (tok.tagName === "script") {
      const srcAttr = normalizeHtmlUrl(tok.attrs.get("src") ?? "");
      if (!srcAttr) {
        throw new Error(`Inline <script> without src is not permitted in ${INDEX_REL}`);
      }
      const typeAttr = toAsciiLower(trimHtmlWhitespace(tok.attrs.get("type") ?? ""));
      if (typeAttr !== "module") {
        throw new Error(`Non-module <script> tag is not permitted in ${INDEX_REL}`);
      }
      if (tok.inTemplate || tok.inForeign) {
        throw new Error(`Unexpected <script> inside template or foreign content in ${INDEX_REL}`);
      }
      if (!tok.hasEndTag) {
        throw new Error(`Unterminated <script> tag in ${INDEX_REL}`);
      }
      const {rel} = resolveAssetPath(rootDir, INDEX_REL, srcAttr);
      if (!entryModules.includes(rel)) entryModules.push(rel);
      continue;
    }

    if (tok.tagName === "link") {
      const hrefAttr = normalizeHtmlUrl(tok.attrs.get("href") ?? "");
      if (hrefAttr && hasDisallowedUrlValue(hrefAttr)) {
        throw new Error(`External <link href="${hrefAttr}"> is not permitted in ${INDEX_REL}`);
      }
      const imageSrcset = tok.attrs.get("imagesrcset") ?? "";
      if (imageSrcset && hasDisallowedSrcsetUrl(imageSrcset)) {
        throw new Error(`External <link imagesrcset="${normalizeHtmlUrl(imageSrcset)}"> is not permitted in ${INDEX_REL}`);
      }
    }
  }

  // Pass 2: Strict fail-closed policy eliminating foreign-content, frameset, RCDATA/RAWTEXT
  // differentials, inline event handlers, srcdoc, unsafe URLs, and inline CSS loaders
  for (const tok of sourceTokens) {
    if (tok.type === "cdata") {
      throw new Error(`CDATA section is not permitted in ${INDEX_REL}`);
    }
    if (tok.type !== "startTag") continue;

    if (FORBIDDEN_SOURCE_TAGS.has(tok.tagName)) {
      throw new Error(`Forbidden or unsupported HTML element <${tok.tagName}> is not permitted in ${INDEX_REL}`);
    }
    if (tok.tagName === "title") {
      if (!tok.inHead || tok.inTemplate || tok.inForeign) {
        throw new Error(`<title> outside active <head> is not permitted in ${INDEX_REL}`);
      }
      if (!tok.hasEndTag) {
        throw new Error(`Unterminated <title> tag in ${INDEX_REL}`);
      }
    }
    if (tok.tagName === "textarea" && !tok.hasEndTag) {
      throw new Error(`Unterminated <textarea> tag in ${INDEX_REL}`);
    }

    for (const [attrName, attrVal] of tok.attrs) {
      if (isEventHandlerAttr(attrName)) {
        throw new Error(`Inline event handler attribute "${attrName}" on <${tok.tagName}> is not permitted in ${INDEX_REL}`);
      }
      if (attrName === "srcdoc") {
        throw new Error(`Attribute "srcdoc" on <${tok.tagName}> is not permitted in ${INDEX_REL}`);
      }
      if (attrName === "style" && hasDisallowedInlineCss(attrVal)) {
        throw new Error(`Unsafe inline style attribute on <${tok.tagName}> is not permitted in ${INDEX_REL}`);
      }
      if (attrName === "ping") {
        for (const pingUrl of String(attrVal).split(/[\t\n\f\r ]+/)) {
          if (pingUrl && hasDisallowedUrlValue(pingUrl)) {
            throw new Error(`Disallowed URL in <${tok.tagName} ping="${normalizeHtmlUrl(pingUrl)}"> in ${INDEX_REL}`);
          }
        }
        continue;
      }
      if (URL_ATTRIBUTES.has(attrName) && hasDisallowedUrlValue(attrVal)) {
        throw new Error(`Disallowed URL in <${tok.tagName} ${attrName}="${normalizeHtmlUrl(attrVal)}"> in ${INDEX_REL}`);
      }
      if (SRCSET_ATTRIBUTES.has(attrName) && hasDisallowedSrcsetUrl(attrVal)) {
        throw new Error(`Disallowed URL in <${tok.tagName} ${attrName}="${normalizeHtmlUrl(attrVal)}"> in ${INDEX_REL}`);
      }
    }
  }

  if (entryModules.length === 0) {
    throw new Error(`No <script type="module" src="..."> entry points found in ${INDEX_REL}`);
  }

  // Recursively walk & topologically sort reachable ES modules (dependency-first)
  const visited = new Set();
  const ordered = [];
  const rewrittenModules = new Map();

  async function visitModule(modRel) {
    if (visited.has(modRel)) return;
    visited.add(modRel);

    const fullPath = path.join(rootDir, modRel);
    const source = await readFile(fullPath, "utf8");
    const toks = tokenizeModule(source);
    for (let idx = 0; idx < toks.length - 2; idx += 1) {
      if (
        toks[idx].type === "ident" && toks[idx].value === "import" &&
        toks[idx + 1].type === "punct" && toks[idx + 1].value === "." &&
        toks[idx + 2].type === "ident" && toks[idx + 2].value === "meta" &&
        !isMemberOrPrivateAccess(toks[idx - 1])
      ) {
        throw new Error(`Unsupported runtime import.meta in ${modRel}`);
      }
    }

    const specTokens = findModuleSpecifiersFromTokens(toks);
    const replacements = [];
    const deps = [];

    for (const specTok of specTokens) {
      const {targetFull, rel: depRel} = resolveAssetPath(rootDir, modRel, specTok.value);
      const st = await lstat(targetFull);
      if (!st.isFile() || st.isSymbolicLink()) {
        throw new Error(`Missing or invalid imported module "${depRel}" from ${modRel}`);
      }
      deps.push(depRel);
      replacements.push({
        start: specTok.start,
        end: specTok.end,
        replacement: JSON.stringify(SPECIFIER_PREFIX + depRel),
      });
    }

    for (const depRel of deps) {
      await visitModule(depRel);
    }

    let outCode = "";
    let lastIdx = 0;
    for (const rep of replacements) {
      outCode += source.slice(lastIdx, rep.start) + rep.replacement;
      lastIdx = rep.end;
    }
    outCode += source.slice(lastIdx);

    rewrittenModules.set(modRel, outCode);
    ordered.push(modRel);
  }

  for (const entryRel of entryModules) {
    await visitModule(entryRel);
  }

  // Verify zero unresolved relative specifiers remain in any bundled module (single cached pass)
  const importMap = {imports: {}};
  const verifiedSpecs = new Map();
  for (const modRel of ordered) {
    const code = rewrittenModules.get(modRel);
    const checkSpecs = findModuleSpecifiers(code);
    for (const specTok of checkSpecs) {
      if (!specTok.value.startsWith(SPECIFIER_PREFIX)) {
        throw new Error(`Unresolved module specifier "${specTok.value}" remaining in ${modRel}`);
      }
    }
    verifiedSpecs.set(modRel, checkSpecs);
    importMap.imports[SPECIFIER_PREFIX + modRel] =
      `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  }

  for (const modRel of ordered) {
    for (const specTok of verifiedSpecs.get(modRel)) {
      if (!Object.hasOwn(importMap.imports, specTok.value)) {
        throw new Error(`Dangling bare specifier "${specTok.value}" in ${modRel}`);
      }
    }
  }

  // Transform web/far2127/index.html using single-pass HTML5 tokenization:
  // inject offline CSP after active <head> <meta charset="utf-8">, replace module entrypoints, and inline favicon(s)/stylesheet(s)
  let bundledHtml = indexHtml;
  const charsetMeta = sourceTokens.find(
    tok =>
      tok.type === "startTag" &&
      tok.tagName === "meta" &&
      tok.inHead &&
      !tok.inTemplate &&
      !tok.inForeign &&
      toAsciiLower(trimHtmlWhitespace(tok.attrs.get("charset") ?? "")) === "utf-8",
  );
  if (!charsetMeta) {
    throw new Error(`Failed to inject offline Content-Security-Policy meta tag into ${INDEX_REL}: missing non-comment <meta charset="utf-8">`);
  }
  bundledHtml =
    bundledHtml.slice(0, charsetMeta.end) +
    `\n${OFFLINE_CSP_META}` +
    bundledHtml.slice(charsetMeta.end);

  // 1. Replace <script type="module" src="...">...</script> tags and prepend <script type="importmap">
  const importMapJson = JSON.stringify(importMap).replace(/</g, "\\u003c");
  const importMapTag = `<script type="importmap">${importMapJson}</script>`;
  const bundledScriptTags = tokenizeHtml(bundledHtml).filter(
    tok => tok.type === "startTag" && tok.tagName === "script",
  );
  let firstModuleReplaced = false;
  let rebuiltHtml = "";
  let htmlCursor = 0;

  for (const scriptTok of bundledScriptTags) {
    if (scriptTok.start < htmlCursor) continue;
    const srcAttr = normalizeHtmlUrl(scriptTok.attrs.get("src") ?? "");
    const typeAttr = toAsciiLower(trimHtmlWhitespace(scriptTok.attrs.get("type") ?? ""));
    if (typeAttr !== "module" || !srcAttr) {
      throw new Error(`Unexpected <script> tag during standalone bundling of ${INDEX_REL}`);
    }
    if (!scriptTok.hasEndTag) {
      throw new Error(`Unterminated <script> tag in ${INDEX_REL}`);
    }

    const {rel} = resolveAssetPath(rootDir, INDEX_REL, srcAttr);
    const escapedEntrySpec = JSON.stringify(SPECIFIER_PREFIX + rel).replace(/</g, "\\u003c");
    const inlineModuleTag = `<script type="module">import ${escapedEntrySpec};</script>`;
    const replacement = firstModuleReplaced
      ? inlineModuleTag
      : `${importMapTag}\n  ${inlineModuleTag}`;
    firstModuleReplaced = true;

    rebuiltHtml += bundledHtml.slice(htmlCursor, scriptTok.start) + replacement;
    htmlCursor = scriptTok.fullEnd;
  }
  if (!firstModuleReplaced) {
    throw new Error(`Failed to replace module entrypoint <script> tags in ${INDEX_REL}`);
  }
  rebuiltHtml += bundledHtml.slice(htmlCursor);
  bundledHtml = rebuiltHtml;

  // 2. Inline <link ...> tags (icon & stylesheet) in a single O(L) forward pass
  const linkTags = tokenizeHtml(bundledHtml).filter(
    tok => tok.type === "startTag" && tok.tagName === "link",
  );
  let linkRebuiltHtml = "";
  let linkCursor = 0;
  for (const linkTok of linkTags) {
    if (linkTok.start < linkCursor) continue;
    const relAttr = toAsciiLower(linkTok.attrs.get("rel") ?? "");
    const hrefAttr = normalizeHtmlUrl(linkTok.attrs.get("href") ?? "");
    if (!hrefAttr) continue;

    const relTokens = relAttr.split(/[\t\n\f\r ]+/);
    let replacement = null;
    if (relTokens.includes("icon")) {
      const {targetFull, rel} = resolveAssetPath(rootDir, INDEX_REL, hrefAttr);
      if (path.extname(rel).toLowerCase() !== ".svg") {
        throw new Error(`Expected SVG icon, got ${rel}`);
      }
      const svgBase64 = (await readFile(targetFull)).toString("base64");
      replacement = `<link rel="icon" type="image/svg+xml" href="data:image/svg+xml;base64,${svgBase64}">`;
    } else if (relTokens.includes("stylesheet")) {
      const {targetFull, rel} = resolveAssetPath(rootDir, INDEX_REL, hrefAttr);
      const rawCss = await readFile(targetFull, "utf8");
      const inlinedCss = (await inlineCssSvgUrls(rootDir, rel, rawCss))
        .replace(/<\/style/gi, "<\\/style");
      replacement = `<style>\n${inlinedCss}\n</style>`;
    }

    if (replacement !== null) {
      linkRebuiltHtml += bundledHtml.slice(linkCursor, linkTok.start) + replacement;
      linkCursor = linkTok.end;
    }
  }
  if (linkCursor > 0) {
    linkRebuiltHtml += bundledHtml.slice(linkCursor);
    bundledHtml = linkRebuiltHtml;
  }

  // Final token-based self-contained integrity assertions over HTML5 lexical tokens
  const finalTokens = tokenizeHtml(bundledHtml);
  if (ordered.length < MIN_BUNDLED_MODULES) {
    throw new Error(`Expected at least ${MIN_BUNDLED_MODULES} bundled modules, got ${ordered.length}`);
  }

  const firstSigToken = finalTokens.find(
    tok =>
      tok.type !== "comment" &&
      !(tok.type === "text" && trimHtmlWhitespace(bundledHtml.slice(tok.start, tok.end)) === ""),
  );
  if (
    !firstSigToken ||
    firstSigToken.type !== "doctype" ||
    !/^<!doctype[\t\n\f\r ]+html(?:[\t\n\f\r ]*>|>)/i.test(firstSigToken.raw)
  ) {
    throw new Error("Bundled HTML missing <!doctype html> declaration");
  }

  const httpEquivMetaTokens = finalTokens.filter(
    tok =>
      tok.type === "startTag" &&
      tok.tagName === "meta" &&
      toAsciiLower(trimHtmlWhitespace(tok.attrs.get("http-equiv") ?? "")) !== "",
  );
  if (httpEquivMetaTokens.length !== 1) {
    throw new Error(
      `Expected exactly 1 http-equiv Content-Security-Policy <meta> tag in standalone HTML, found ${httpEquivMetaTokens.length}`,
    );
  }
  const activeCspMeta = httpEquivMetaTokens[0];
  if (toAsciiLower(trimHtmlWhitespace(activeCspMeta.attrs.get("http-equiv") ?? "")) !== "content-security-policy") {
    throw new Error("Unexpected non-CSP <meta http-equiv> tag remaining in standalone HTML");
  }
  if (!activeCspMeta.inHead || activeCspMeta.inTemplate || activeCspMeta.inForeign) {
    throw new Error(`Offline Content-Security-Policy <meta> tag is not active inside <head> of ${INDEX_REL}`);
  }
  if (activeCspMeta.attrs.get("content") !== OFFLINE_CSP_VALUE) {
    throw new Error(`Offline Content-Security-Policy <meta> content mismatch in ${INDEX_REL}`);
  }

  const finalScriptTokens = finalTokens.filter(
    tok => tok.type === "startTag" && tok.tagName === "script",
  );
  let importMapIdx = -1;
  let firstModuleIdx = -1;
  for (let idx = 0; idx < finalScriptTokens.length; idx += 1) {
    const scriptTok = finalScriptTokens[idx];
    if (scriptTok.inTemplate || scriptTok.inForeign) {
      throw new Error("Unexpected <script> inside template or foreign content remaining in standalone HTML");
    }
    if (!scriptTok.hasEndTag) {
      throw new Error("Unterminated <script> tag remaining in standalone HTML");
    }
    if (scriptTok.attrs.has("src")) {
      throw new Error(`Unexpected <script src="${scriptTok.attrs.get("src")}"> remaining in standalone HTML`);
    }
    const typeAttr = toAsciiLower(trimHtmlWhitespace(scriptTok.attrs.get("type") ?? ""));
    if (typeAttr === "importmap") {
      if (importMapIdx !== -1) {
        throw new Error("Duplicate <script type=\"importmap\"> tag in standalone HTML");
      }
      importMapIdx = idx;
    } else if (typeAttr === "module") {
      if (firstModuleIdx === -1) firstModuleIdx = idx;
    } else {
      throw new Error(`Unexpected <script type="${typeAttr}"> remaining in standalone HTML`);
    }
  }
  if (importMapIdx === -1 || firstModuleIdx === -1 || importMapIdx > firstModuleIdx) {
    throw new Error("<script type=\"importmap\"> must precede all <script type=\"module\"> tags");
  }
  if (activeCspMeta.start >= finalScriptTokens[0].start) {
    throw new Error(`Offline Content-Security-Policy <meta> tag must precede all <script> tags in ${INDEX_REL}`);
  }

  for (const tok of finalTokens) {
    if (tok.type === "cdata") {
      throw new Error("Unexpected CDATA section remaining in standalone HTML");
    }
    if (tok.type !== "startTag") continue;
    if (FORBIDDEN_FINAL_TAGS.has(tok.tagName)) {
      throw new Error(`Forbidden HTML element <${tok.tagName}> remaining in standalone HTML`);
    }
    if (tok.tagName === "style" && !tok.hasEndTag) {
      throw new Error("Unterminated <style> tag remaining in standalone HTML");
    }
    if (tok.tagName === "title" && (!tok.inHead || tok.inTemplate || tok.inForeign || !tok.hasEndTag)) {
      throw new Error("Invalid <title> tag remaining in standalone HTML");
    }
    if (tok.tagName === "textarea" && !tok.hasEndTag) {
      throw new Error("Unterminated <textarea> tag remaining in standalone HTML");
    }

    for (const [attrName, attrVal] of tok.attrs) {
      if (isEventHandlerAttr(attrName) || attrName === "srcdoc") {
        throw new Error(`Forbidden attribute "${attrName}" on <${tok.tagName}> remaining in standalone HTML`);
      }
      if (attrName === "style" && hasDisallowedInlineCss(attrVal)) {
        throw new Error(`Unsafe inline style attribute on <${tok.tagName}> remaining in standalone HTML`);
      }
      if (SRCSET_ATTRIBUTES.has(attrName) && hasDisallowedSrcsetUrl(attrVal, {rejectLocal: true})) {
        throw new Error(
          `External or uninlined <${tok.tagName} ${attrName}="${normalizeHtmlUrl(attrVal)}"> remaining in standalone HTML`,
        );
      }
      if (attrName === "ping") {
        for (const pingUrl of String(attrVal).split(/[\t\n\f\r ]+/)) {
          if (pingUrl && hasDisallowedUrlValue(pingUrl, {rejectLocal: true})) {
            throw new Error(
              `External or uninlined <${tok.tagName} ping="${normalizeHtmlUrl(pingUrl)}"> remaining in standalone HTML`,
            );
          }
        }
        continue;
      }
      if (URL_ATTRIBUTES.has(attrName)) {
        const allowSvgDataUrl = tok.tagName === "link" && attrName === "href";
        const val = normalizeHtmlUrl(attrVal);
        if (!val) continue;
        if (hasDisallowedUrlValue(val, {allowSvgDataUrl, rejectLocal: true})) {
          throw new Error(
            `External or uninlined <${tok.tagName} ${attrName}="${val}"> remaining in standalone HTML`,
          );
        }
        if (tok.tagName === "link" && attrName === "href" && !/^data:/i.test(val)) {
          throw new Error(`Uninlined <link href="${val}"> remaining in standalone HTML`);
        }
      }
    }
  }

  const htmlBytes = Buffer.from(bundledHtml, "utf8");
  const digest = sha256Hex(htmlBytes);

  if (write) {
    await mkdir(path.dirname(resolvedOutFile), {recursive: true});
    try {
      const outStat = await lstat(resolvedOutFile);
      if (outStat.isSymbolicLink() || !outStat.isFile()) {
        throw new Error(`Refusing to write standalone output through symlink or non-file: ${resolvedOutFile}`);
      }
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    await writeFile(resolvedOutFile, htmlBytes);
  }

  return {
    status: write ? "STANDALONE_HTML_BUILT" : "STANDALONE_HTML_CHECK_PASS",
    output: toPosix(path.relative(rootDir, resolvedOutFile)),
    modulesBundled: ordered.length,
    moduleOrder: ordered,
    bytes: htmlBytes.length,
    sha256: digest,
    html: bundledHtml,
  };
}

function parseCliArgs(argv) {
  let isCheck = false;
  let outFile;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      isCheck = true;
      continue;
    }
    if (arg === "--out") {
      const next = argv[i + 1];
      if (!next || next.trim() === "" || next.startsWith("-")) {
        throw new Error("Missing output file path after --out");
      }
      outFile = path.resolve(process.cwd(), next);
      i += 1;
      continue;
    }
    if (arg.startsWith("--out=")) {
      const rawOut = arg.slice("--out=".length);
      if (rawOut.trim() === "") {
        throw new Error("Missing output file path after --out=");
      }
      outFile = path.resolve(process.cwd(), rawOut);
      continue;
    }
    throw new Error(`Unknown CLI argument: ${arg}`);
  }

  return {isCheck, outFile};
}

function isCliEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(path.resolve(process.argv[1]));
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isCliEntrypoint()) {
  try {
    const {isCheck, outFile} = parseCliArgs(process.argv.slice(2));
    const result = await buildStandaloneHtml({
      outFile,
      write: !isCheck,
    });
    const summary = isCheck
      ? {
          status: result.status,
          modulesBundled: result.modulesBundled,
          bytes: result.bytes,
          sha256: result.sha256,
        }
      : {
          status: result.status,
          output: result.output,
          modulesBundled: result.modulesBundled,
          bytes: result.bytes,
          sha256: result.sha256,
        };
    console.log(JSON.stringify(summary));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
