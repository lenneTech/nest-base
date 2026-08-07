import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
  auditRlsCoverage,
  listTenantScopedModels,
  planMigrationDirs,
} from "../../src/core/permissions/rls-audit-planner.js";

const API_ROOT = resolve(import.meta.dirname, "..", "..");
const PRISMA_DIR = resolve(API_ROOT, "prisma");

/**
 * Story · RLS audit covers feature migrations.
 *
 * The audit compares the MERGED schema — `prepare:schema` concatenates
 * `schema.prisma` with every enabled `prisma/features/<f>/*.prisma` —
 * against the migrations on disk. Reading only `prisma/migrations/`
 * therefore judges feature-gated models against a migration set that
 * cannot contain their RLS statements.
 *
 * Observed: with the geo feature enabled, `check:rls` reported `Address`
 * and `Geofence` as missing RLS while
 * `prisma/features/geo/migrations/20260506200000_addresses_geofences_rls/`
 * sat right there. CI never noticed because the feature is off there, so
 * the models are absent from the merged schema entirely.
 *
 * A false RED is not a harmless gate. It teaches everyone to ignore the
 * one check that is supposed to stop a tenant-leaky table from shipping.
 */
describe("Story · RLS audit covers feature migrations", () => {
  describe("planMigrationDirs", () => {
    it("includes the base directory first", () => {
      const dirs = planMigrationDirs({ prismaDir: "/p", featureNames: [] });
      expect(dirs).toEqual(["/p/migrations"]);
    });

    it("adds one directory per feature, deterministically ordered", () => {
      const dirs = planMigrationDirs({ prismaDir: "/p", featureNames: ["powersync", "geo"] });
      expect(dirs).toEqual([
        "/p/migrations",
        "/p/features/geo/migrations",
        "/p/features/powersync/migrations",
      ]);
    });

    it("honours an injected join so the planner stays platform-agnostic", () => {
      const dirs = planMigrationDirs({
        prismaDir: "C:\\p",
        featureNames: ["geo"],
        join: (...parts) => parts.join("\\"),
      });
      expect(dirs).toEqual(["C:\\p\\migrations", "C:\\p\\features\\geo\\migrations"]);
    });
  });

  describe("against the real prisma tree", () => {
    // Mirrors what `scripts/check-rls.ts` does, so a divergence between
    // the runner and this test surfaces as a failure rather than drift.
    function collectMigrations(): { name: string; sql: string }[] {
      const featuresDir = resolve(PRISMA_DIR, "features");
      const featureNames = existsSync(featuresDir)
        ? readdirSync(featuresDir).filter((e) => statSync(resolve(featuresDir, e)).isDirectory())
        : [];
      const out: { name: string; sql: string }[] = [];
      for (const dir of planMigrationDirs({
        prismaDir: PRISMA_DIR,
        featureNames,
        join: resolve,
      })) {
        if (!existsSync(dir)) continue;
        for (const entry of readdirSync(dir)) {
          const migDir = resolve(dir, entry);
          if (!statSync(migDir).isDirectory()) continue;
          const sqlPath = resolve(migDir, "migration.sql");
          if (!existsSync(sqlPath)) continue;
          out.push({
            name: relative(PRISMA_DIR, migDir),
            sql: readFileSync(sqlPath, "utf8"),
          });
        }
      }
      return out;
    }

    it("picks up the feature migration directories that exist on disk", () => {
      const names = collectMigrations().map((m) => m.name);
      // Portable guards: assert the walk reached BOTH trees rather than a
      // consumer-specific count. A migration total is a project fact; that
      // both roots were visited is the contract.
      expect(names.length).toBeGreaterThan(0);
      expect(names.some((n) => !n.startsWith("features/"))).toBe(true);
      expect(names.some((n) => n.startsWith("features/"))).toBe(true);
    });

    it("reports no tenant-scoped model as uncovered once features are included", () => {
      const schemaPath = resolve(PRISMA_DIR, "schema.generated.prisma");
      const fallback = resolve(PRISMA_DIR, "schema.prisma");
      const schemaSource = readFileSync(existsSync(schemaPath) ? schemaPath : fallback, "utf8");

      const findings = auditRlsCoverage({ schemaSource, migrations: collectMigrations() });
      if (findings.length > 0) {
        const list = findings.map((f) => `  - ${f.model} (table: ${f.table})`).join("\n");
        expect.fail(
          `Tenant-scoped model(s) without an ENABLE ROW LEVEL SECURITY migration:\n${list}`,
        );
      }
      expect(findings).toEqual([]);
      // And the scan was not vacuous.
      expect(listTenantScopedModels(schemaSource).length).toBeGreaterThan(0);
    });
  });
});
