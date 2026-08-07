import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
  auditOptionalInjectParameters,
  planOptionalInjectFindings,
} from "../../src/core/permissions/optional-inject-audit-planner.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");

/**
 * Story · `@Optional()`-without-token audit (CI gate).
 *
 * A bare `@Optional()` resolves its dependency from `design:paramtypes`,
 * and a `Dep | null` union erases that metadata to `Object` under oxc
 * (the vitest runtime). Nest then finds no provider, `@Optional()` turns
 * the miss into `null` instead of an error, and the field is silently
 * absent — no boot failure, no log line, and the two runtimes disagree.
 *
 * This shape has already produced three defects in this repo:
 * `ApiKeySessionMiddleware` (#195, the API-key middleware was a no-op
 * under test), and the `PermissionService` parameters in
 * `AdminCrudModule` (#196) / `RealtimeGateway` (#197).
 *
 * There is deliberately **no allowlist**. An audit with exceptions is an
 * audit that reports clean without checking — the exact failure mode the
 * source-text assertion in `permission-cache-invalidation.story.test.ts`
 * demonstrated. If a parameter genuinely needs the union, name its token.
 */
describe("Story · @Optional() injection audit (CI gate)", () => {
  describe("planner", () => {
    it("flags a bare @Optional() on a `T | null` parameter", () => {
      const findings = planOptionalInjectFindings({
        file: "src/example.ts",
        source: `
          class Widget {
            constructor(
              @Optional() private readonly dep: Dep | null = null,
            ) {}
          }
        `,
      });
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        className: "Widget",
        parameter: "dep",
        type: "Dep | null",
      });
    });

    it("flags `T | undefined` too", () => {
      const findings = planOptionalInjectFindings({
        file: "src/example.ts",
        source: `class Widget { constructor(@Optional() private readonly dep: Dep | undefined) {} }`,
      });
      expect(findings.map((f) => f.parameter)).toEqual(["dep"]);
    });

    it("does NOT flag an explicit @Inject token", () => {
      const findings = planOptionalInjectFindings({
        file: "src/example.ts",
        source: `
          class Widget {
            constructor(
              @Optional() @Inject(DEP_TOKEN) private readonly dep: Dep | null = null,
            ) {}
          }
        `,
      });
      expect(findings).toEqual([]);
    });

    it("does NOT flag the optional marker `dep?: Dep` — safe in both runtimes", () => {
      const findings = planOptionalInjectFindings({
        file: "src/example.ts",
        source: `class Widget { constructor(@Optional() private readonly dep?: Dep) {} }`,
      });
      expect(findings).toEqual([]);
    });

    it("does NOT flag a plain injectable class type", () => {
      const findings = planOptionalInjectFindings({
        file: "src/example.ts",
        source: `class Widget { constructor(@Optional() private readonly dep: Dep) {} }`,
      });
      expect(findings).toEqual([]);
    });

    it("does NOT flag an options bag with an object default", () => {
      const findings = planOptionalInjectFindings({
        file: "src/example.ts",
        source: `class Widget { constructor(@Optional() private readonly opts: Options = {}) {} }`,
      });
      expect(findings).toEqual([]);
    });

    it("ignores parameters without @Optional()", () => {
      const findings = planOptionalInjectFindings({
        file: "src/example.ts",
        source: `class Widget { constructor(private readonly dep: Dep | null = null) {} }`,
      });
      expect(findings).toEqual([]);
    });

    it("handles several parameters in one constructor", () => {
      const findings = planOptionalInjectFindings({
        file: "src/example.ts",
        source: `
          class Widget {
            constructor(
              private readonly required: Required,
              @Optional() @Inject(TOKEN) private readonly tokened: Tokened | null = null,
              @Optional() private readonly bare: Bare | null = null,
              @Optional() private readonly marked?: Marked,
            ) {}
          }
        `,
      });
      expect(findings.map((f) => f.parameter)).toEqual(["bare"]);
    });

    it("sees through comments between parameters, commas and all", () => {
      // Regression: the first version of this planner split the raw
      // parameter list on commas, so an explanatory comment containing
      // one ("when X is set, Y does not fail") tore the parameter apart
      // and the finding vanished. It missed two of the three real hits
      // in this repo — both of which carry exactly such a comment.
      const findings = planOptionalInjectFindings({
        file: "src/example.ts",
        source: `
          class Widget {
            constructor(
              private readonly required: Required,
              // Optional so that when no DATABASE_URL is set, Nest does
              // not fail to resolve it; the null guard makes calls safe.
              @Optional() private readonly store: Store | null,
            ) {}
          }
        `,
      });
      expect(findings.map((f) => f.parameter)).toEqual(["store"]);
    });

    it("does not mistake a URL inside a string for a line comment", () => {
      const findings = planOptionalInjectFindings({
        file: "src/example.ts",
        source: `
          const base = "https://example.test/path";
          class Widget {
            constructor(@Optional() private readonly dep: Dep | null = null) {}
          }
        `,
      });
      expect(findings.map((f) => f.parameter)).toEqual(["dep"]);
    });

    it("does not confuse a generic type's comma for a parameter separator", () => {
      const findings = planOptionalInjectFindings({
        file: "src/example.ts",
        source: `class Widget { constructor(@Optional() private readonly dep: Map<string, number> | null = null) {} }`,
      });
      expect(findings.map((f) => f.type)).toEqual(["Map<string, number> | null"]);
    });
  });

  describe("CI gate", () => {
    it("no @Optional() parameter in src/ resolves through erasable metadata", () => {
      const { findings } = auditOptionalInjectParameters({ root: REPO_ROOT });
      if (findings.length > 0) {
        const list = findings
          .map((f) => `  - ${f.file}:${f.line}  ${f.className}.${f.parameter}: ${f.type}`)
          .join("\n");
        expect.fail(
          `Found ${findings.length} bare @Optional() parameter(s) typed as an erasable union:\n${list}\n\n` +
            `Fix by naming the token — @Optional() @Inject(TheProvider) — or, when the dependency ` +
            `is genuinely optional and the type allows it, by using the marker form (dep?: Dep), ` +
            `which keeps design:paramtypes intact in both runtimes.`,
        );
      }
      expect(findings).toEqual([]);
    });

    it("the walk actually covered the tree (guards a silently-empty gate)", () => {
      // A clean audit and an audit that never ran both yield an empty
      // `findings` array — only the scan stats tell them apart. Without
      // this assertion a broken walker would keep the gate above green
      // forever, which is precisely the false-green shape this audit
      // exists to prevent.
      const { scanned } = auditOptionalInjectParameters({ root: REPO_ROOT });
      expect(scanned.files).toBeGreaterThan(100);
      expect(scanned.constructors).toBeGreaterThan(50);
      expect(scanned.optionalParameters).toBeGreaterThan(10);
    });
  });
});
