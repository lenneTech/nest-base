import "reflect-metadata";

import type { TestingModule } from "@nestjs/testing";
import { Test } from "@nestjs/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AdminCrudModule } from "../src/core/permissions/admin-crud.module.js";
import { PermissionService } from "../src/core/permissions/permission.service.js";
import { PrismaModule } from "../src/core/prisma/prisma.module.js";

/**
 * `AdminCrudModule` — PermissionService must actually resolve.
 *
 * The three admin controllers call `this.permissions?.invalidateAll()`
 * after every role / policy / permission write, so a freshly revoked
 * grant stops working immediately instead of lingering for the ability
 * cache's TTL (`DEFAULT_TTL_MS = 60_000`).
 *
 * That only holds if `PermissionService` is in the module's injector
 * scope. It is injected as `@Optional() @Inject(PermissionService)`, so
 * when the provider is absent Nest hands over `undefined` instead of
 * throwing — the optional-chaining call sites then no-op, silently, and
 * the ability cache is never flushed.
 *
 * `tests/stories/permission-cache-invalidation.story.test.ts` asserts
 * the SOURCE TEXT of those call sites. That assertion passes against a
 * permanently-`undefined` field, which is exactly how this regression
 * survived. These cases boot the module through DI instead, so they see
 * what the source grep cannot.
 */
describe("AdminCrudModule · PermissionService wiring", () => {
  let moduleRef: TestingModule;

  // The controllers are module-private, so pull them off the @Module()
  // metadata rather than exporting them just for the test.
  const controllers = (Reflect.getMetadata("controllers", AdminCrudModule) ?? []) as (abstract new (
    ...args: never[]
  ) => object)[];

  beforeAll(async () => {
    // `PrismaModule` is `@Global()`, so in the real app `AppModule`
    // importing it once makes `PrismaService` reachable from every
    // module — including this one, which never imports it. Mirrored here
    // so the boot matches production.
    //
    // `PermissionsModule` is deliberately NOT `@Global()`, which is the
    // whole trap: the two dependencies look equally "ambient" at the
    // injection site, but only one of them actually is.
    moduleRef = await Test.createTestingModule({
      imports: [PrismaModule, AdminCrudModule],
    }).compile();
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  it("registers the three admin controllers", () => {
    expect(controllers.map((c) => c.name).sort()).toEqual([
      "PermissionAdminController",
      "PolicyAdminController",
      "RoleAdminController",
    ]);
  });

  it("resolves PermissionService from the module's own injector scope", () => {
    expect(moduleRef.get(PermissionService, { strict: false })).toBeInstanceOf(PermissionService);
  });

  it.each(controllers.map((c) => [c.name, c] as const))(
    "%s receives a real PermissionService, not undefined",
    (_name, controller) => {
      const instance = moduleRef.get(controller, { strict: false }) as {
        permissions?: unknown;
      };
      // The defect this pins: `undefined` here makes all nine
      // `this.permissions?.invalidateAll()` call sites dead code, so a
      // revoked role keeps working until the cache TTL expires.
      expect(instance.permissions).toBeDefined();
      expect(instance.permissions).toBeInstanceOf(PermissionService);
    },
  );
});
