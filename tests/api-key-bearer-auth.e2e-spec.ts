import { randomUUID } from "node:crypto";

import { Controller, Get, Req } from "@nestjs/common";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ApiKeyService } from "../src/core/auth/api-keys/api-key.service.js";
import type { AuthenticatedRequest } from "../src/core/auth/session-middleware.js";
import { PrismaService } from "../src/core/prisma/prisma.service.js";

/**
 * Probe surface. Deliberately carries no `@Can()`: the property under
 * test is *authentication* (did an identity get resolved?), not
 * authorization. Echoing `req.user` is what makes the difference
 * between "the key was accepted" and "the request merely wasn't
 * rejected" observable.
 */
@Controller("api-key-bearer-probe")
class BearerProbeController {
  @Get("me")
  me(@Req() req: AuthenticatedRequest): { id: string | null; scopes: string[] | null } {
    return { id: req.user?.id ?? null, scopes: req.user?.scopes ?? null };
  }
}

/**
 * API-key bearer authentication over HTTP.
 *
 * `ApiKeySessionMiddleware` turns `Authorization: Bearer nst_pk_…`
 * into `req.user`, but it only gets the chance when it runs BEFORE
 * `BetterAuthSessionMiddleware` (`app.module.ts` `configure()`): the
 * session middleware throws `UnauthorizedException` on every
 * cookie-less request to a protected path, so with the reverse order
 * the key middleware is unreachable and `nst_pk_…` keys authenticate
 * nowhere. Nothing tested that end-to-end before this spec.
 *
 * Pinned here:
 *   1. valid key on a protected route → identity resolved (never 401),
 *   2. well-formed-but-unknown / malformed / garbage bearer → 401,
 *   3. no credentials at all → 401.
 *
 * (2) and (3) are what keep (1) from being satisfiable by a middleware
 * that simply stops guarding the route.
 */
describe("API keys · bearer authentication over HTTP", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let userId: string;
  let plaintextKey: string;

  // Suite-scoped identity — the e2e suite runs ~10 workers in parallel,
  // so every row this spec writes carries the tag and is deleted by it.
  const SUITE_TAG = `api-key-bearer-${randomUUID()}`;
  const email = `${SUITE_TAG}@example.com`;
  const SCOPES = ["read:profile"];
  const PROBE = "/api/api-key-bearer-probe/me";

  const savedEnv: Record<string, string | undefined> = {};

  function pinEnv(key: string, value: string): void {
    savedEnv[key] = process.env[key];
    process.env[key] = value;
  }

  beforeAll(async () => {
    // Without a Better-Auth instance the session middleware never 401s
    // (it `next()`s when auth is unconfigured), which would make the
    // negative cases below pass vacuously.
    pinEnv(
      "BETTER_AUTH_SECRET",
      "test-better-auth-secret-for-testing-purposes-only-1234567890abcd",
    );
    pinEnv("APP_BASE_URL", "http://localhost:3000");
    // The known false-green trap: BYND runs single-tenant. Pin BEFORE the
    // AppModule import so feature gates resolve the production contract —
    // with multi-tenancy on, `TenantInterceptor` answers 400 for a
    // bearer-key caller (it has no `activeOrganizationId`) and the
    // 200 assertions below would test the wrong wall.
    pinEnv("FEATURE_MULTI_TENANCY_ENABLED", "false");

    const { AppModule } = await import("../src/core/app/app.module.js");
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
      controllers: [BearerProbeController],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    // Mirror bootstrap.ts so the probe registers under /api/… and
    // `isPathProtected` classifies it the way it does in production.
    app.setGlobalPrefix("api", {
      exclude: ["/", "health", "health/(.*)"],
    });
    await app.init();

    prisma = app.get(PrismaService);
    const user = await prisma.user.create({
      data: { email, name: "API Key Bearer Probe" },
    });
    userId = user.id;

    // `ApiKey.userId` is a FK to `users`, hence the real row above.
    const minted = await app
      .get(ApiKeyService)
      .createKey({ userId, name: `${SUITE_TAG}-key`, scopes: SCOPES }, { userId });
    plaintextKey = minted.plaintext;
  }, 120_000);

  afterAll(async () => {
    try {
      await prisma.apiKey.deleteMany({ where: { userId } });
      await prisma.user.deleteMany({ where: { email } });
    } catch {
      // best-effort cleanup
    }
    await app.close();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("mints a plaintext key in the documented `nst_pk_<lookupId>_<secret>` shape", () => {
    expect(plaintextKey).toMatch(/^nst_pk_[0-9a-f-]{36}_[0-9a-f]{64}$/);
  });

  it("a valid bearer key on a protected route is NOT rejected with 401", async () => {
    const res = await request(app.getHttpServer())
      .get(PROBE)
      .set("Authorization", `Bearer ${plaintextKey}`);

    // The contract under test: an identity was resolved. A 403 from a
    // downstream authorization gate — or a 400 from a tenant wall —
    // would be an equally good pass; 401 is the one failure mode that
    // says the key never authenticated at all. Asserting only that
    // keeps this case independent of the feature-flag configuration.
    expect(res.status, JSON.stringify(res.body)).not.toBe(401);
  });

  it("resolves the key's owner and scopes onto req.user", async () => {
    // The only case that demands a 200 — it needs the response body to
    // read `req.user` back. Reachable because the multi-tenancy flag is
    // pinned off in `beforeAll`; with it on, the tenant wall answers 400
    // before the handler runs (a bearer key carries no
    // `activeOrganizationId`).
    const res = await request(app.getHttpServer())
      .get(PROBE)
      .set("Authorization", `Bearer ${plaintextKey}`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.id).toBe(userId);
    expect(res.body.scopes).toEqual(SCOPES);
  });

  it("stamps last_used_at on the key row — the key was really verified", async () => {
    await request(app.getHttpServer()).get(PROBE).set("Authorization", `Bearer ${plaintextKey}`);

    const rows = await prisma.apiKey.findMany({ where: { userId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.lastUsedAt).toBeInstanceOf(Date);
  });

  it("reaches a real @Can()-gated route with the key (403 allowed, 401 is not)", async () => {
    // `/api/api-keys/:userId` is production surface, not a test probe.
    // Whatever the CASL outcome, it must not be "unauthenticated".
    const res = await request(app.getHttpServer())
      .get(`/api/api-keys/${userId}`)
      .set("Authorization", `Bearer ${plaintextKey}`);

    expect(res.status, JSON.stringify(res.body)).not.toBe(401);
  });

  it("a well-formed but unknown bearer key is still rejected with 401", async () => {
    // Matches the plaintext grammar (36-char lookup id + 64 hex secret)
    // but no row exists for it.
    const unknown = `nst_pk_00000000-0000-7000-8000-0000deadbeef_${"de".repeat(32)}`;
    const res = await request(app.getHttpServer())
      .get(PROBE)
      .set("Authorization", `Bearer ${unknown}`);

    expect(res.status, JSON.stringify(res.body)).toBe(401);
  });

  it("a malformed `nst_pk_` bearer token is still rejected with 401", async () => {
    const res = await request(app.getHttpServer())
      .get(PROBE)
      .set("Authorization", "Bearer nst_pk_deadbeef");

    expect(res.status, JSON.stringify(res.body)).toBe(401);
  });

  it("a non-`nst_pk_` bearer token is still rejected with 401", async () => {
    const res = await request(app.getHttpServer())
      .get(PROBE)
      .set("Authorization", "Bearer garbage");

    expect(res.status, JSON.stringify(res.body)).toBe(401);
  });

  it("a request with no credentials at all is rejected with 401", async () => {
    const res = await request(app.getHttpServer()).get(PROBE);

    expect(res.status, JSON.stringify(res.body)).toBe(401);
  });
});
