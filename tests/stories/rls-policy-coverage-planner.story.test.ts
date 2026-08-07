import { describe, expect, it } from "vitest";

import { auditRlsPolicyCoverage } from "../../src/core/permissions/rls-runtime-planner.js";

/**
 * Story · RLS policy-coverage planner.
 *
 * `auditRlsRuntime` asks "does every tenant-scoped model have RLS on?".
 * This planner asks the inverse, and it is a genuinely different
 * question: "does every table that has RLS on also have a policy?".
 *
 * A table with `relrowsecurity = true` and zero policies is DENY-ALL —
 * RLS defaults to deny, and each policy is a permission that grants
 * some of it back. Nothing in the existing gate can see this:
 * `auditRlsRuntime` only walks models that declare a `tenantId`, so a
 * table without one is never looked at.
 *
 * This is not hypothetical. `users` has carried
 * `ALTER TABLE "users" ENABLE ROW LEVEL SECURITY` since the init
 * migration while every one of the eleven tables around it in that same
 * block also got a `CREATE POLICY` — users did not, because it has no
 * `tenant_id` column to filter on (the legacy one was removed with the
 * Better-Auth Organization migration). The condition stays invisible
 * only because the app connects as a superuser that bypasses RLS
 * entirely. Harden that role — the correct security fix — and the auth
 * table goes dark.
 */
describe("Story · RLS policy-coverage planner — auditRlsPolicyCoverage", () => {
  it("returns no findings when every RLS-enabled table has at least one policy", () => {
    const findings = auditRlsPolicyCoverage([
      { table: "todos", rlsEnabled: true, policyCount: 1 },
      { table: "notes", rlsEnabled: true, policyCount: 3 },
    ]);
    expect(findings).toEqual([]);
  });

  it("flags a table with RLS enabled and zero policies", () => {
    const findings = auditRlsPolicyCoverage([
      { table: "todos", rlsEnabled: true, policyCount: 1 },
      { table: "users", rlsEnabled: true, policyCount: 0 },
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      table: "users",
      reason: "rls-without-policy",
    });
  });

  it("ignores tables with RLS off and no policies — that is the normal state", () => {
    const findings = auditRlsPolicyCoverage([
      { table: "badges", rlsEnabled: false, policyCount: 0 },
      { table: "dna_levels", rlsEnabled: false, policyCount: 0 },
    ]);
    expect(findings).toEqual([]);
  });

  it("reports every offending table, not just the first", () => {
    const findings = auditRlsPolicyCoverage([
      { table: "users", rlsEnabled: true, policyCount: 0 },
      { table: "todos", rlsEnabled: true, policyCount: 1 },
      { table: "orphans", rlsEnabled: true, policyCount: 0 },
    ]);
    expect(findings.map((f) => f.table)).toEqual(["users", "orphans"]);
  });

  it("short-circuits on an empty table list", () => {
    expect(auditRlsPolicyCoverage([])).toEqual([]);
  });
});
