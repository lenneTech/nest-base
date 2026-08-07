/**
 * Pure planner for the runtime half of the RLS-coverage audit.
 *
 * Why this exists alongside `rls-audit-planner.ts`: the static planner
 * only sees the migration files on disk, so a consumer who edits a
 * migration file *after* it has been applied will get a green static
 * scan even though `pg_class.relrowsecurity` on the live table is
 * `false`. RLS is the load-bearing tenant-isolation guarantee — every
 * `runWithRlsTenant` call assumes the policy actually fires — so we
 * also need a check that asks the database the truth.
 *
 * The runner half (`scripts/check-rls.ts`) connects to Postgres,
 * queries `pg_class` for `relrowsecurity` per table, and feeds the
 * `{ table -> bool }` map into this planner. Two failure modes are
 * reported as distinct `reason` values so the runner can render a
 * useful message:
 *   - `rls-disabled`  — row exists in `pg_class`, `relrowsecurity = false`.
 *   - `table-missing` — no row at all (migration never ran, or the
 *                       table lives in a non-public schema the runner
 *                       didn't query).
 *
 * The planner stays a pure function — no Prisma, no DB connection —
 * so it's trivially unit-testable with synthetic `dbState` snapshots.
 */

export interface RlsRuntimeModel {
  /** PascalCase Prisma model name (for the finding label). */
  model: string;
  /** Resolved Postgres table name (the `pg_class.relname` to look up). */
  table: string;
}

export interface RlsRuntimePlannerInput {
  /** All tenant-scoped models, resolved by the static planner first. */
  tenantScopedModels: ReadonlyArray<RlsRuntimeModel>;
  /**
   * Snapshot of `pg_class.relrowsecurity` keyed by `relname`. A missing
   * key means the row was not found (treated as `table-missing`).
   */
  dbState: Readonly<Record<string, boolean>>;
}

export type RlsRuntimeFindingReason = "rls-disabled" | "table-missing";

export interface RlsRuntimeFinding {
  model: string;
  table: string;
  reason: RlsRuntimeFindingReason;
}

/**
 * For each tenant-scoped model, look up its table in `dbState`. Emit
 * a finding when `relrowsecurity` is `false` (rls-disabled) or the
 * row is absent (table-missing). Empty `tenantScopedModels` short-
 * circuits to no findings — there's nothing to protect.
 */
export function auditRlsRuntime(input: RlsRuntimePlannerInput): RlsRuntimeFinding[] {
  const findings: RlsRuntimeFinding[] = [];
  for (const m of input.tenantScopedModels) {
    const has = Object.prototype.hasOwnProperty.call(input.dbState, m.table);
    if (!has) {
      findings.push({ model: m.model, table: m.table, reason: "table-missing" });
      continue;
    }
    if (input.dbState[m.table] !== true) {
      findings.push({ model: m.model, table: m.table, reason: "rls-disabled" });
    }
  }
  return findings;
}

// ─── Policy coverage (the inverse audit) ─────────────────────────────
//
// Upstream candidate (src/core/permissions/rls-runtime-planner.ts:74) —
// ledger: docs/upstream-drafts/README.md, "RLS policy-coverage audit".

/** One table's runtime RLS state, as read from `pg_class` + `pg_policies`. */
export interface RlsTableState {
  table: string;
  /** `pg_class.relrowsecurity`. */
  rlsEnabled: boolean;
  /** Number of rows in `pg_policies` for this table. */
  policyCount: number;
}

export interface RlsPolicyFinding {
  table: string;
  reason: "rls-without-policy";
}

/**
 * Report every table that has RLS enabled but not a single policy.
 *
 * This is the inverse of `auditRlsRuntime`, and the two cover disjoint
 * failure modes. `auditRlsRuntime` starts from the Prisma models that
 * declare a `tenantId` and asks whether RLS is on — it therefore cannot
 * see a table that has RLS on but no `tenantId`, because such a table
 * never enters its input list.
 *
 * That gap is not theoretical. RLS defaults to DENY: enabling it without
 * a policy makes the table invisible to every role that does not bypass
 * RLS (superuser, `BYPASSRLS`, or the owner without `FORCE`). While the
 * application connects as such a role the condition is completely
 * silent — no failing test, no empty result set. It surfaces at exactly
 * the wrong moment: when someone hardens the connection role, which is
 * the correct security fix, and the table goes dark instead.
 *
 * Pure function — the runner supplies the `pg_class` / `pg_policies`
 * snapshot, so this stays trivially unit-testable.
 */
export function auditRlsPolicyCoverage(tables: ReadonlyArray<RlsTableState>): RlsPolicyFinding[] {
  return tables
    .filter((t) => t.rlsEnabled && t.policyCount === 0)
    .map((t) => ({ table: t.table, reason: "rls-without-policy" as const }));
}

// ─── Enforcement reality (does any of this actually apply?) ───────────
//
// Upstream candidate (src/core/permissions/rls-runtime-planner.ts) —
// ledger: docs/upstream-drafts/README.md, "check:rls verspricht mehr,
// als es prüft".

/** The connecting role's RLS-relevant capabilities, from `pg_roles`. */
export interface RlsConnectionRole {
  name: string;
  /** `pg_roles.rolsuper` — implies BYPASSRLS. */
  isSuperuser: boolean;
  /** `pg_roles.rolbypassrls`. */
  bypassesRls: boolean;
  /** Tables carrying `pg_class.relforcerowsecurity`. */
  forcedTables: number;
}

export interface RlsEnforcementVerdict {
  /** True when policies actually constrain THIS connection's queries. */
  effective: boolean;
  /** One-line, human-readable reason. */
  summary: string;
}

/**
 * Decide whether the policies this gate verifies actually apply to the
 * connecting role — and say so out loud.
 *
 * `relrowsecurity = true` on 50 tables reads like "tenant isolation is
 * enforced in the database". It is not, on its own: a superuser, a role
 * with `BYPASSRLS`, or the table owner without `FORCE ROW LEVEL
 * SECURITY` skips every policy. A gate that reports those 50 tables as
 * "clean" without mentioning the bypass invites exactly the wrong
 * conclusion — and this repo's own security review drew it.
 *
 * Deliberately a REPORT, not a failure: whether the runtime role may
 * bypass RLS is a deployment decision, and this template's reference
 * deployment keeps `BYPASSRLS` on purpose (a role subject to RLS would
 * see zero rows until `runWithRlsTenant` wraps every query path). The
 * gate's job here is to stop over-claiming, not to veto that choice.
 */
export function describeRlsEnforcement(role: RlsConnectionRole): RlsEnforcementVerdict {
  if (role.isSuperuser) {
    return {
      effective: false,
      summary:
        `connected as SUPERUSER "${role.name}" — every RLS policy is bypassed, ` +
        `so the enabled-RLS findings above prove schema state, NOT enforcement`,
    };
  }
  if (role.bypassesRls) {
    return {
      effective: false,
      summary:
        `role "${role.name}" has BYPASSRLS — policies do not constrain this ` +
        `connection; the findings above prove schema state, NOT enforcement`,
    };
  }
  if (role.forcedTables === 0) {
    return {
      effective: false,
      summary:
        `role "${role.name}" is subject to RLS, but no table sets FORCE ROW ` +
        `LEVEL SECURITY — policies are skipped on any table this role owns`,
    };
  }
  return {
    effective: true,
    summary: `role "${role.name}" is subject to RLS on ${role.forcedTables} forced table(s)`,
  };
}
