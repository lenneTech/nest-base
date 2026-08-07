/**
 * Runtime RLS check — thin glue between Postgres + the runtime planner.
 *
 * Why this lives in `src/core/` rather than next to `scripts/`: the
 * e2e test (`tests/check-rls-runtime.e2e-spec.ts`) needs to drive
 * the same code path the CLI uses, against a live testcontainer DB.
 * Shelling out to `bun run check:rls --runtime` from a test would
 * couple the test to the script's argv parsing and exit-code
 * conventions; calling the function directly keeps the test focused
 * on the actual contract: "given a connected pg client, does the
 * planner see the right state?".
 *
 * The planner is pure (`rls-runtime-planner.ts`); this module is the
 * I/O boundary. Anything that reads from Postgres or constructs a
 * client lives here.
 */
import { Client } from "pg";

import {
  type RlsPolicyFinding,
  type RlsRuntimeFinding,
  type RlsRuntimeModel,
  auditRlsPolicyCoverage,
  type RlsConnectionRole,
  auditRlsRuntime,
} from "./rls-runtime-planner.js";

/**
 * Minimal pg-client interface we need. Decouples the function from
 * `pg.Client` for fake-injection in tests and lets callers pass a
 * pooled client when one already exists.
 */
export interface PgQueryClient {
  query<T = unknown>(text: string, values?: unknown[]): Promise<{ rows: T[] }>;
}

export interface RuntimeCheckOptions {
  /** Tenant-scoped models, typically from `listTenantScopedModels`. */
  tenantScopedModels: ReadonlyArray<RlsRuntimeModel>;
  /** Already-connected pg client / pool. */
  client: PgQueryClient;
  /** Schema to query — defaults to `public` (the only schema we use). */
  schema?: string;
}

/**
 * Query `pg_class.relrowsecurity` for every regular table in the
 * given schema and feed the result into the pure runtime planner.
 *
 * We deliberately fetch ALL tables in the schema in one round-trip
 * rather than `WHERE relname = ANY($1)` over the model list — the
 * superset is cheap (low dozens of rows in this template), and the
 * "table-missing" finding requires us to know which tables were
 * looked up but absent.
 */
export async function checkRlsAtRuntime(
  options: RuntimeCheckOptions,
): Promise<RlsRuntimeFinding[]> {
  const schema = options.schema ?? "public";
  const result = await options.client.query<{ relname: string; relrowsecurity: boolean }>(
    `SELECT relname, relrowsecurity
       FROM pg_class
       JOIN pg_namespace ON pg_namespace.oid = pg_class.relnamespace
      WHERE pg_class.relkind = 'r'
        AND pg_namespace.nspname = $1`,
    [schema],
  );
  const dbState: Record<string, boolean> = {};
  for (const row of result.rows) {
    dbState[row.relname] = row.relrowsecurity === true;
  }
  return auditRlsRuntime({
    tenantScopedModels: options.tenantScopedModels,
    dbState,
  });
}

/**
 * Query `pg_class.relrowsecurity` + the `pg_policies` count for every
 * regular table in the schema and feed it into the policy-coverage
 * planner.
 *
 * Deliberately independent of the model list: the failure mode this
 * catches (RLS on, zero policies = deny-all) lives on tables that have
 * no `tenantId` and therefore never appear in `tenantScopedModels`.
 * Scanning the whole schema is the point, not an optimisation choice.
 *
 * Upstream candidate (src/core/permissions/rls-runtime-check.ts:87) —
 * ledger: docs/upstream-drafts/README.md, "RLS policy-coverage audit".
 */
export async function checkRlsPolicyCoverage(options: {
  client: PgQueryClient;
  schema?: string;
}): Promise<RlsPolicyFinding[]> {
  const schema = options.schema ?? "public";
  const result = await options.client.query<{
    relname: string;
    relrowsecurity: boolean;
    policy_count: string;
  }>(
    `SELECT c.relname,
            c.relrowsecurity,
            (SELECT count(*) FROM pg_policies p
              WHERE p.schemaname = $1 AND p.tablename = c.relname) AS policy_count
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'r'
        AND n.nspname = $1
      ORDER BY c.relname`,
    [schema],
  );
  return auditRlsPolicyCoverage(
    result.rows.map((row) => ({
      table: row.relname,
      rlsEnabled: row.relrowsecurity === true,
      // `count(*)` comes back as a string over the wire (pg bigint).
      policyCount: Number(row.policy_count),
    })),
  );
}

export interface ConnectAndCheckOptions {
  tenantScopedModels: ReadonlyArray<RlsRuntimeModel>;
  /** Postgres connection string (typically `process.env.DATABASE_URL`). */
  databaseUrl: string;
  schema?: string;
}

/**
 * Convenience wrapper for the CLI runner: open a fresh `pg.Client`,
 * run the check, close. The e2e test uses `checkRlsAtRuntime`
 * directly with the existing client to share the testcontainer
 * connection.
 */
export async function connectAndCheckRlsAtRuntime(
  options: ConnectAndCheckOptions,
): Promise<RlsRuntimeFinding[]> {
  const client = new Client({ connectionString: options.databaseUrl });
  await client.connect();
  try {
    return await checkRlsAtRuntime({
      tenantScopedModels: options.tenantScopedModels,
      client,
      schema: options.schema,
    });
  } finally {
    await client.end();
  }
}

/**
 * Connect-and-run wrapper for the policy-coverage audit.
 *
 * Kept separate from `connectAndCheckRlsAtRuntime` rather than folded
 * into it: that function's array return type is asserted directly by
 * `tests/check-rls-runtime.e2e-spec.ts`, and widening it to an object
 * would churn a passing test for no gain. A second short-lived
 * connection during a CI gate costs nothing.
 */
export async function connectAndCheckRlsPolicyCoverage(options: {
  databaseUrl: string;
  schema?: string;
}): Promise<RlsPolicyFinding[]> {
  const client = new Client({ connectionString: options.databaseUrl });
  await client.connect();
  try {
    return await checkRlsPolicyCoverage({ client, schema: options.schema });
  } finally {
    await client.end();
  }
}

/**
 * Read the connecting role's RLS-relevant capabilities plus the number
 * of FORCE-RLS tables, so the gate can state whether the policies it
 * just verified actually apply to this connection.
 *
 * Thin runner — the judgement lives in `describeRlsEnforcement`.
 */
export async function connectAndDescribeRlsEnforcement(options: {
  databaseUrl: string;
  schema?: string;
}): Promise<RlsConnectionRole> {
  const client = new Client({ connectionString: options.databaseUrl });
  await client.connect();
  try {
    const role = await client.query<{
      name: string;
      is_superuser: boolean;
      bypasses_rls: boolean;
    }>(
      `SELECT rolname AS name, rolsuper AS is_superuser, rolbypassrls AS bypasses_rls
         FROM pg_roles
        WHERE rolname = current_user`,
    );
    const forced = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind = 'r'
          AND n.nspname = $1
          AND c.relforcerowsecurity`,
      [options.schema ?? "public"],
    );
    const row = role.rows[0];
    return {
      name: row?.name ?? "unknown",
      isSuperuser: row?.is_superuser ?? false,
      bypassesRls: row?.bypasses_rls ?? false,
      forcedTables: Number(forced.rows[0]?.count ?? "0"),
    };
  } finally {
    await client.end();
  }
}
