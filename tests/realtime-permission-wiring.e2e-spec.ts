import type { TestingModule } from "@nestjs/testing";
import { Test } from "@nestjs/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ConfigModule } from "../src/core/config/config.module.js";
import { PermissionService } from "../src/core/permissions/permission.service.js";
import { PrismaModule } from "../src/core/prisma/prisma.module.js";
import { RealtimeGateway, RealtimeModule } from "../src/core/realtime/realtime.module.js";

/**
 * `RealtimeModule` — PermissionService must actually resolve.
 *
 * `handleConnection()` resolves a CASL ability once per socket and parks
 * it on `client.data.ability`, which the `subscribe` listener then
 * checks per channel. When `permissionService` is absent the ability
 * stays `null` and **every** permission-checked subscription is denied.
 *
 * That is fail-closed, so it is not a security hole — it is a silent
 * feature outage: the channel-permission layer is simply never
 * exercised. The gateway's own comment frames the null as the
 * "feature off / test bootstrap" case, but `RealtimeModule` never
 * imported `PermissionsModule`, so it was the permanent state.
 *
 * The existing realtime specs cannot see this: they either exercise the
 * pure `canSubscribeToChannel()` helper or construct the gateway by hand
 * (`new RealtimeGateway(bus, config)`). Neither goes through DI, which
 * is where the wiring lives.
 */
describe("RealtimeModule · PermissionService wiring", () => {
  let moduleRef: TestingModule;

  beforeAll(async () => {
    // `PrismaModule` is `@Global()` — mirrored here because `AppModule`
    // supplies it in production. `PermissionsModule` is NOT global and
    // therefore has to be imported by every module that injects from it;
    // that asymmetry is the defect this spec pins.
    moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot(), PrismaModule, RealtimeModule],
    }).compile();
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  it("resolves PermissionService from the module's own injector scope", () => {
    expect(moduleRef.get(PermissionService, { strict: false })).toBeInstanceOf(PermissionService);
  });

  it("RealtimeGateway receives a real PermissionService, not null", () => {
    const gateway = moduleRef.get(RealtimeGateway, { strict: false }) as {
      permissionService?: unknown;
    };
    // `null` here means `client.data.ability` is always null, so every
    // permission-checked subscribe is denied for the socket's lifetime.
    expect(gateway.permissionService).not.toBeNull();
    expect(gateway.permissionService).toBeInstanceOf(PermissionService);
  });
});
