import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Client } from "pg";

import { listTenantScopedModels } from "../src/core/permissions/rls-audit-planner.js";
import {
  checkRlsAtRuntime,
  checkRlsPolicyCoverage,
  connectAndCheckRlsAtRuntime,
  connectAndCheckRlsPolicyCoverage,
  connectAndDescribeRlsEnforcement,
} from "../src/core/permissions/rls-runtime-check.js";
import { describeRlsEnforcement } from "../src/core/permissions/rls-runtime-planner.js";

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * E2E · `check:rls --runtime` against a live Postgres.
 *
 * Verifies the runtime gate that the static migration-file scan
 * cannot give: a consumer who edits an applied migration file post-
 * deploy ends up with `pg_class.relrowsecurity = false` while the
 * static planner stays green. This e2e drives the runtime check
 * against the testcontainer Postgres, manually flips RLS off on a
 * real tenant-scoped table, and asserts the finding shows up.
 *
 * The runtime check is called as a function (not via `bun run
 * check:rls --runtime`) so the test stays focused on the contract
 * — argv parsing + exit codes are covered by the runner's own
 * inline reporting.
 */
describe("E2E · check:rls runtime — live pg_class.relrowsecurity verification", () => {
  let client: Client;
  let tenantScoped: ReadonlyArray<{ model: string; table: string }>;

  beforeAll(async () => {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL required for the check:rls runtime e2e");
    client = new Client({ connectionString: url });
    await client.connect();

    // The static planner exposes the canonical model list; reuse it
    // so the e2e doesn't drift from the source-of-truth schema.
    const schemaPath = resolve(process.cwd(), "prisma", "schema.prisma");
    const schemaSource = readFileSync(schemaPath, "utf8");
    tenantScoped = listTenantScopedModels(schemaSource);
  });

  afterAll(async () => {
    // Belt-and-braces: re-enable RLS on the table we toggled, in
    // case a test exception bypassed the per-test cleanup. Other
    // specs in the same run inherit this DB and assume RLS is on.
    try {
      await client.query("ALTER TABLE examples ENABLE ROW LEVEL SECURITY");
    } catch {
      // table may not exist on a stripped schema; ignore.
    }
    await client.end();
  });

  it("reports clean when every tenant-scoped table has RLS on at runtime", async () => {
    const findings = await checkRlsAtRuntime({ tenantScopedModels: tenantScoped, client });
    expect(findings).toEqual([]);
  });

  it("reports a finding when RLS is disabled on a tenant-scoped table at runtime", async () => {
    // Simulate a post-deploy migration-file edit: live DB has RLS
    // off even though the schema + static scan say it should be on.
    await client.query("ALTER TABLE examples DISABLE ROW LEVEL SECURITY");
    try {
      const findings = await checkRlsAtRuntime({ tenantScopedModels: tenantScoped, client });
      expect(findings.length).toBeGreaterThan(0);
      const example = findings.find((f) => f.table === "examples");
      expect(example).toBeDefined();
      expect(example?.reason).toBe("rls-disabled");
    } finally {
      // Restore for the next test (and for any other e2e that runs
      // after us against the same testcontainer DB).
      await client.query("ALTER TABLE examples ENABLE ROW LEVEL SECURITY");
    }
  });

  it("returns clean again once RLS is re-enabled on the table", async () => {
    const findings = await checkRlsAtRuntime({ tenantScopedModels: tenantScoped, client });
    expect(findings).toEqual([]);
  });

  /**
   * `connectAndCheckRlsAtRuntime` is the CLI runner's convenience
   * wrapper: open a fresh `pg.Client`, run the check, close. The
   * tests above use the shared testcontainer client; this test
   * exercises the open-and-close path directly so the wrapper is
   * covered. (iter-156)
   */
  it("connectAndCheckRlsAtRuntime opens its own pg.Client and runs the same check", async () => {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL required for the check:rls runtime e2e");
    const findings = await connectAndCheckRlsAtRuntime({
      tenantScopedModels: tenantScoped,
      databaseUrl: url,
    });
    expect(findings).toEqual([]);
  });

  it("connectAndCheckRlsAtRuntime surfaces findings when a tenant-scoped table loses RLS", async () => {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL required for the check:rls runtime e2e");
    await client.query("ALTER TABLE examples DISABLE ROW LEVEL SECURITY");
    try {
      const findings = await connectAndCheckRlsAtRuntime({
        tenantScopedModels: tenantScoped,
        databaseUrl: url,
      });
      const example = findings.find((f) => f.table === "examples");
      expect(example, JSON.stringify(findings)).toBeDefined();
      expect(example?.reason).toBe("rls-disabled");
    } finally {
      await client.query("ALTER TABLE examples ENABLE ROW LEVEL SECURITY");
    }
  });

  /**
   * The I/O half of the policy-coverage audit — the inverse question the
   * model-driven check above cannot ask.
   *
   * `checkRlsAtRuntime` starts from the tenant-scoped model list, so a table
   * with RLS on and NO `tenantId` never enters its input. That is exactly the
   * shape `users` had: RLS enabled by the init migration, no policy, no tenant
   * column — deny-all for every non-bypassing role, and completely silent
   * while the app connects as a superuser.
   *
   * The pure planner is covered by
   * `tests/stories/rls-policy-coverage-planner.story.test.ts`; these two pin
   * the pg_class ⋈ pg_policies query and the connect-and-close wrapper.
   */
  it("reports clean when every RLS-enabled table has at least one policy", async () => {
    const findings = await checkRlsPolicyCoverage({ client });
    expect(findings).toEqual([]);
  });

  it("flags a table left with RLS enabled and no policy", async () => {
    // Drop the policy but LEAVE RLS on — the exact state `users` was in.
    await client.query("DROP POLICY IF EXISTS tenant_isolation_examples ON examples");
    try {
      const findings = await checkRlsPolicyCoverage({ client });
      const example = findings.find((f) => f.table === "examples");
      expect(example, JSON.stringify(findings)).toBeDefined();
      expect(example?.reason).toBe("rls-without-policy");
    } finally {
      await client.query(
        `CREATE POLICY tenant_isolation_examples ON examples
           USING ((tenant_id)::text = current_setting('app.tenant_id', true))
           WITH CHECK ((tenant_id)::text = current_setting('app.tenant_id', true))`,
      );
    }
  });

  it("connectAndCheckRlsPolicyCoverage opens its own pg.Client and agrees", async () => {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL required for the check:rls runtime e2e");
    const findings = await connectAndCheckRlsPolicyCoverage({ databaseUrl: url });
    expect(findings).toEqual([]);
  });

  describe("enforcement probe", () => {
    it("reads the connecting role's RLS capabilities from a live Postgres", async () => {
      // The SQL behind this (pg_roles + relforcerowsecurity) only ever
      // runs in the gate, so it is exercised here rather than shipped
      // unverified.
      const url = process.env.DATABASE_URL;
      if (!url) throw new Error("DATABASE_URL required");
      const role = await connectAndDescribeRlsEnforcement({ databaseUrl: url });

      expect(typeof role.name).toBe("string");
      expect(role.name.length).toBeGreaterThan(0);
      expect(typeof role.isSuperuser).toBe("boolean");
      expect(typeof role.bypassesRls).toBe("boolean");
      expect(Number.isInteger(role.forcedTables)).toBe(true);
      expect(role.forcedTables).toBeGreaterThanOrEqual(0);
    });

    it("reports enforcement as INACTIVE for the testcontainer's superuser", async () => {
      // The testcontainer connects as the bootstrap superuser, which is
      // exactly the situation the verdict exists to make visible: RLS is
      // enabled on ~50 tables and constrains nothing.
      const url = process.env.DATABASE_URL;
      if (!url) throw new Error("DATABASE_URL required");
      const role = await connectAndDescribeRlsEnforcement({ databaseUrl: url });
      const verdict = describeRlsEnforcement(role);

      expect(verdict.effective).toBe(false);
      expect(verdict.summary).toMatch(/SUPERUSER|BYPASSRLS|FORCE ROW LEVEL SECURITY/);
    });
  });
});
