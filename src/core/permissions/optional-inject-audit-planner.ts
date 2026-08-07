import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

/**
 * Pure planner for the `@Optional()`-without-token audit (CI gate).
 *
 * Flags a constructor parameter that carries `@Optional()`, has NO
 * explicit `@Inject(...)` token, and is typed as a union with `null`
 * or `undefined`:
 *
 *   @Optional() private readonly dep: Dep | null = null,   // ← flagged
 *
 * Why that shape is a bug and not a style preference: a bare
 * `@Optional()` makes Nest resolve the dependency from the
 * `design:paramtypes` metadata, and a `Dep | null` union erases that
 * metadata to `Object` under **oxc** (vite / rolldown, i.e. the vitest
 * runtime). Nest finds no provider for `Object`, `@Optional()` converts
 * the miss into `null` rather than an error, and the field is silently
 * absent — no boot failure, no log line.
 *
 * Measured on the real classes, because the runtimes disagree:
 *
 *   Bun 1.3.x (dev + production) → ['Dep']
 *   vitest 4 / oxc              → ['Object']
 *
 * So the failure is runtime-dependent: code that works in production
 * is dead under test, or vice versa once a consumer switches runtimes.
 * Naming the token removes the ambiguity in both directions.
 *
 * NOT flagged, deliberately:
 *
 *   @Optional() private readonly dep?: Dep,                // optional
 *          marker, not a union — `design:paramtypes` keeps `Dep` in
 *          BOTH runtimes, so this is safe and stays the idiomatic form.
 *   @Optional() @Inject(TOKEN) private readonly dep: Dep | null,
 *          explicit token — resolution never consults the metadata.
 *   @Optional() private readonly opts: SomeInterface = {},
 *          an interface erases to `Object` everywhere and is a plain
 *          options bag, never a DI edge.
 *
 * Regex-driven on purpose, matching `route-audit-planner.ts`: the gate
 * runs on every PR, the decorator surface is tight, and the planner must
 * not require Nest's runtime (no Reflect-metadata, no decorator
 * evaluation).
 *
 * Lives beside the other audit planners (`route-audit-planner.ts`,
 * `rls-audit-planner.ts`) to keep the CI gates together — it audits the
 * WHOLE tree, not just `permissions/`.
 */

/** One `@Optional()` parameter that resolves through erasable metadata. */
export interface OptionalInjectFinding {
  /** Repo-relative path, POSIX separators. */
  file: string;
  /** 1-based line of the parameter declaration. */
  line: number;
  /** Enclosing class name (best-effort; `<unknown>` if unparsed). */
  className: string;
  /** Parameter name. */
  parameter: string;
  /** Declared type as written, e.g. `PermissionService | null`. */
  type: string;
}

const SKIP_DIRS = new Set(["node_modules", "dist", "coverage", ".git", "clients"]);

/** What the walk covered — lets the gate prove it actually ran. */
export interface OptionalInjectScanStats {
  files: number;
  constructors: number;
  /** `@Optional()` constructor parameters seen, flagged or not. */
  optionalParameters: number;
}

export interface OptionalInjectAudit {
  findings: OptionalInjectFinding[];
  scanned: OptionalInjectScanStats;
}

/**
 * Walk `src/` and audit every constructor. Thin runner around the planner.
 *
 * Returns the scan stats alongside the findings on purpose: a clean audit
 * and an audit that never ran both produce an empty `findings` array, and
 * only `scanned` tells them apart. The CI gate asserts both.
 */
export function auditOptionalInjectParameters(input: { root: string }): OptionalInjectAudit {
  const srcRoot = join(input.root, "src");
  const findings: OptionalInjectFinding[] = [];
  const scanned: OptionalInjectScanStats = { files: 0, constructors: 0, optionalParameters: 0 };

  for (const file of walkTypeScriptFiles(srcRoot)) {
    const source = readFileSync(file, "utf8");
    const relPath = relative(input.root, file).split(sep).join("/");
    const audit = planFileAudit({ file: relPath, source });
    findings.push(...audit.findings);
    scanned.files += 1;
    scanned.constructors += audit.scanned.constructors;
    scanned.optionalParameters += audit.scanned.optionalParameters;
  }
  return { findings, scanned };
}

/** Pure: audit a single TypeScript source string, with scan stats. */
export function planFileAudit(input: { file: string; source: string }): OptionalInjectAudit {
  const { file } = input;
  // Blank out comments FIRST. Constructor parameter lists in this
  // codebase routinely carry explanatory comments between parameters,
  // and those comments contain commas ("when no DATABASE_URL is set,
  // NestJS does not fail…"). Splitting the raw parameter list on commas
  // therefore tears parameters apart and silently loses findings — the
  // first version of this planner missed two of the three real hits for
  // exactly that reason. `blankComments` preserves offsets and newlines
  // so reported line numbers still point at the real source.
  const source = blankComments(input.source);
  const findings: OptionalInjectFinding[] = [];
  const scanned: OptionalInjectScanStats = { files: 1, constructors: 0, optionalParameters: 0 };

  for (const ctor of findConstructors(source)) {
    scanned.constructors += 1;
    // Track the offset of each chunk so the reported line points at the
    // parameter's own first token, not at some earlier coincidence.
    let cursor = 0;
    for (const param of splitTopLevel(ctor.params)) {
      const chunkOffset = cursor;
      cursor += param.length + 1; // +1 for the separator we split on
      const trimmed = param.trim();
      if (trimmed.length === 0) continue;
      if (!/@Optional\s*\(\s*\)/.test(trimmed)) continue;
      scanned.optionalParameters += 1;
      // An explicit token bypasses `design:paramtypes` entirely.
      if (/@Inject\s*\(/.test(trimmed)) continue;

      const declared = parseParameterDeclaration(trimmed);
      if (!declared) continue;
      // `dep?: Dep` is safe — the optional marker is not a union.
      if (declared.optionalMarker) continue;
      if (!isErasableUnion(declared.type)) continue;

      const leadingWhitespace = param.length - param.trimStart().length;
      findings.push({
        file,
        line: lineOf(source, ctor.paramsOffset + chunkOffset + leadingWhitespace),
        className: ctor.className,
        parameter: declared.name,
        type: declared.type,
      });
    }
  }
  return { findings, scanned };
}

/** Pure: findings only, for callers that do not need the stats. */
export function planOptionalInjectFindings(input: {
  file: string;
  source: string;
}): OptionalInjectFinding[] {
  return planFileAudit(input).findings;
}

/** A union that includes `null`/`undefined` erases to `Object` under oxc. */
function isErasableUnion(type: string): boolean {
  if (!type.includes("|")) return false;
  return splitTopLevel(type, "|").some((part) => {
    const t = part.trim();
    return t === "null" || t === "undefined";
  });
}

interface ParsedParameter {
  name: string;
  type: string;
  /** True for `name?: Type` — the optional marker, not a union. */
  optionalMarker: boolean;
}

/** Strip decorators + modifiers, then read `name(?): Type (= default)`. */
function parseParameterDeclaration(param: string): ParsedParameter | null {
  // Drop every decorator, including ones carrying arguments.
  let rest = param;
  for (;;) {
    const at = rest.indexOf("@");
    if (at < 0) break;
    const open = rest.indexOf("(", at);
    if (open < 0) {
      rest = rest.slice(0, at) + rest.slice(at + 1);
      continue;
    }
    const close = matchParen(rest, open);
    if (close < 0) return null;
    rest = rest.slice(0, at) + rest.slice(close + 1);
  }
  rest = rest.replace(/\b(private|public|protected|readonly)\b/g, "").trim();

  const colon = indexOfTopLevel(rest, ":");
  if (colon < 0) return null;
  const rawName = rest.slice(0, colon).trim();
  const optionalMarker = rawName.endsWith("?");
  const name = (optionalMarker ? rawName.slice(0, -1) : rawName).trim();
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) return null;

  let type = rest.slice(colon + 1);
  const eq = indexOfTopLevel(type, "=");
  if (eq >= 0) type = type.slice(0, eq);
  return { name, type: type.trim(), optionalMarker };
}

interface ConstructorMatch {
  className: string;
  params: string;
  paramsOffset: number;
}

/** Every `constructor(...)` with the class name that encloses it. */
function findConstructors(source: string): ConstructorMatch[] {
  const out: ConstructorMatch[] = [];
  const ctorRe = /\bconstructor\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = ctorRe.exec(source)) !== null) {
    const open = m.index + m[0].length - 1;
    const close = matchParen(source, open);
    if (close < 0) continue;
    out.push({
      className: enclosingClassName(source, m.index),
      params: source.slice(open + 1, close),
      paramsOffset: open + 1,
    });
    ctorRe.lastIndex = close;
  }
  return out;
}

/** Nearest preceding `class X` declaration. */
function enclosingClassName(source: string, offset: number): string {
  const before = source.slice(0, offset);
  const matches = [...before.matchAll(/\bclass\s+([A-Za-z_$][\w$]*)/g)];
  const last = matches[matches.length - 1];
  return last?.[1] ?? "<unknown>";
}

/** Index of the closing paren matching the one at `open`. */
function matchParen(source: string, open: number): number {
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Split on `separator` at nesting depth 0 (parens, brackets, braces, generics). */
function splitTopLevel(input: string, separator = ","): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (ch === "(" || ch === "[" || ch === "{" || ch === "<") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}" || ch === ">") depth -= 1;
    else if (ch === separator && depth === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

/** First index of `needle` at nesting depth 0. */
function indexOfTopLevel(input: string, needle: string): number {
  let depth = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (ch === "(" || ch === "[" || ch === "{" || ch === "<") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}" || ch === ">") depth -= 1;
    else if (ch === needle && depth === 0) return i;
  }
  return -1;
}

/**
 * Replace every comment with spaces, preserving length and newlines so
 * byte offsets and line numbers stay valid. String and template literals
 * are respected, so a `"http://x"` is not mistaken for a line comment.
 */
export function blankComments(source: string): string {
  const out = source.split("");
  type State = "code" | "line" | "block" | "single" | "double" | "template";
  let state: State = "code";

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    const next = source[i + 1];

    switch (state) {
      case "code":
        if (ch === "/" && next === "/") {
          state = "line";
          out[i] = " ";
          out[i + 1] = " ";
          i += 1;
        } else if (ch === "/" && next === "*") {
          state = "block";
          out[i] = " ";
          out[i + 1] = " ";
          i += 1;
        } else if (ch === "'") state = "single";
        else if (ch === '"') state = "double";
        else if (ch === "`") state = "template";
        break;

      case "line":
        if (ch === "\n") state = "code";
        else out[i] = " ";
        break;

      case "block":
        if (ch === "*" && next === "/") {
          out[i] = " ";
          out[i + 1] = " ";
          i += 1;
          state = "code";
        } else if (ch !== "\n") out[i] = " ";
        break;

      case "single":
      case "double":
      case "template": {
        if (ch === "\\") {
          i += 1;
          break;
        }
        const closer = state === "single" ? "'" : state === "double" ? '"' : "`";
        if (ch === closer) state = "code";
        break;
      }
    }
  }
  return out.join("");
}

function lineOf(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i += 1) {
    if (source[i] === "\n") line += 1;
  }
  return line;
}

function* walkTypeScriptFiles(dir: string): Generator<string> {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const stats = statSync(full);
    if (stats.isDirectory()) {
      yield* walkTypeScriptFiles(full);
    } else if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) {
      yield full;
    }
  }
}
