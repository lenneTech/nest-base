import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Module,
  NotFoundException,
  Param,
  Post,
  Req,
} from "@nestjs/common";

import { ConfigService } from "../../config/config.service.js";
import { EmailModule } from "../../email/email.module.js";
import { EmailService } from "../../email/email.service.js";
import { loadFeatures } from "../../features/features.js";
import { canManageSubject } from "../../permissions/ability-subject-access.js";
import type { Ability } from "../../permissions/casl-ability.js";
import { AbilityParam, Can } from "../../permissions/can.guard.js";
import { PrismaService } from "../../prisma/prisma.service.js";
import type { AuthenticatedRequest } from "../session-middleware.js";
import { buildDefaultApiKeyExpiryRunnerInput } from "./api-key-expiry.factory.js";
import { ApiKeyExpiryRunner } from "./api-key-expiry.runner.js";
import { PrismaApiKeyStorage } from "./api-key-storage.prisma.js";
import {
  type ApiKeyActor,
  type ApiKeyRecord,
  type ApiKeyStorage,
  type CreateKeyInput,
  type CreateKeyResult,
  ApiKeyForbiddenError,
  ApiKeyNotFoundError,
  ApiKeyService,
} from "./api-key.service.js";
import { ApiKeySessionMiddleware } from "./api-key-session.middleware.js";
import { ApiKeyScopeError } from "./api-key-scope-planner.js";

const API_KEY_STORAGE = Symbol.for("lt:ApiKeyStorage");

class InMemoryApiKeyStorage implements ApiKeyStorage {
  private readonly map = new Map<string, ApiKeyRecord>();

  async insert(r: ApiKeyRecord): Promise<ApiKeyRecord> {
    this.map.set(r.id, r);
    return r;
  }
  async findById(id: string): Promise<ApiKeyRecord | null> {
    return this.map.get(id) ?? null;
  }
  async findByLookupId(lookupId: string): Promise<ApiKeyRecord | null> {
    for (const r of this.map.values()) {
      if (r.lookupId === lookupId) return r;
    }
    return null;
  }
  async listByUser(userId: string): Promise<ApiKeyRecord[]> {
    return [...this.map.values()].filter((r) => r.userId === userId);
  }
  async delete(id: string): Promise<boolean> {
    return this.map.delete(id);
  }
  async updateLastUsed(id: string, at: Date): Promise<boolean> {
    const r = this.map.get(id);
    if (!r) return false;
    this.map.set(id, { ...r, lastUsedAt: at });
    return true;
  }
  async rotate(id: string, lookupId: string, hash: string): Promise<ApiKeyRecord | null> {
    const r = this.map.get(id);
    if (!r) return null;
    const updated = { ...r, lookupId, hash };
    this.map.set(id, updated);
    return updated;
  }
}

@Controller("api-keys")
class ApiKeyController {
  constructor(private readonly service: ApiKeyService) {}

  // SECURITY — `@Can()` does NOT scope these routes to the caller's own
  // keys, so every handler resolves an explicit actor and the service
  // enforces ownership. Do not drop the `actorFrom(...)` argument.
  //
  // Why the decorator is not enough: `@Can(action, "ApiKey")` is a
  // subject-TYPE check — CanGuard calls `ability.can(action, "ApiKey")`
  // with no subject instance, and CASL skips rule conditions for
  // type-level checks. The synthesized member rule
  // `itemFilter: { userId: { _eq: "$CURRENT_USER" } }`
  // (member-role-rules.ts:118-125) therefore never scopes anything.
  // Nothing downstream compensates either: PermissionInterceptor only
  // attaches the ability, OutputPipeline explicitly does no record-level
  // filtering (output-pipeline.ts:44-52), and neither `plaintext` nor
  // `hash` is in SECRET_FIELD_NAMES.
  //
  // Without the service-side check any member could read, rotate (→ a
  // working plaintext key bound to the victim) and revoke another user's
  // keys, and mint keys under a foreign `userId`.
  //
  // Tests: tests/stories/api-key-ownership.story.test.ts

  @Can("read", "ApiKey")
  @Get(":userId")
  async list(
    @Param("userId") userId: string,
    @Req() req: AuthenticatedRequest,
    @AbilityParam() ability: Ability | undefined,
  ): Promise<ApiKeyRecord[]> {
    try {
      return await this.service.listByUser(userId, actorFrom(req, ability));
    } catch (err) {
      // Collection route addressed by userId — 403 is honest here, the
      // caller already knows the id it asked for.
      if (err instanceof ApiKeyForbiddenError) {
        throw new ForbiddenException("forbidden");
      }
      throw err;
    }
  }

  @Can("create", "ApiKey")
  @Post()
  async create(
    @Body() body: CreateKeyInput,
    @Req() req: AuthenticatedRequest,
    @AbilityParam() ability: Ability | undefined,
  ): Promise<CreateKeyResult> {
    if (!body?.userId || !body?.name || !Array.isArray(body?.scopes)) {
      throw new BadRequestException("userId, name, scopes[] are required");
    }
    try {
      return await this.service.createKey(body, actorFrom(req, ability));
    } catch (err) {
      if (err instanceof ApiKeyForbiddenError) {
        throw new ForbiddenException("forbidden");
      }
      if (err instanceof ApiKeyScopeError) {
        throw new BadRequestException(err.message);
      }
      throw err;
    }
  }

  @Can("update", "ApiKey")
  @Post(":id/rotate")
  async rotate(
    @Param("id") id: string,
    @Req() req: AuthenticatedRequest,
    @AbilityParam() ability: Ability | undefined,
  ): Promise<CreateKeyResult> {
    try {
      return await this.service.rotateKey(id, actorFrom(req, ability));
    } catch (err) {
      throw mapKeyAccessError(err, id);
    }
  }

  @Can("delete", "ApiKey")
  @Delete(":id")
  async remove(
    @Param("id") id: string,
    @Req() req: AuthenticatedRequest,
    @AbilityParam() ability: Ability | undefined,
  ): Promise<{ removed: boolean }> {
    try {
      await this.service.revoke(id, actorFrom(req, ability));
      return { removed: true };
    } catch (err) {
      throw mapKeyAccessError(err, id);
    }
  }
}

/**
 * Resolve the acting user for an ownership-sensitive call.
 *
 * `mayManageOthers` comes from the request's CASL ability via the
 * established system-admin idiom (`canManageSubject(ability, "all")`, the
 * same bypass `abilityAllows()` honours) — never from request data.
 */
function actorFrom(req: AuthenticatedRequest, ability: Ability | undefined): ApiKeyActor {
  const userId = req.user?.id;
  // CanGuard already denies anonymous callers; this keeps the service
  // fail-closed if a consumer mounts the controller without the guard.
  if (!userId) throw new ForbiddenException("forbidden");
  return {
    userId,
    mayManageOthers: ability ? canManageSubject(ability, "all") : false,
  };
}

/**
 * Id-addressed routes answer **404** for a foreign key, identically to an
 * unknown id — otherwise the status code turns a key id into an existence
 * oracle for any authenticated member.
 */
function mapKeyAccessError(err: unknown, id: string): unknown {
  if (err instanceof ApiKeyForbiddenError) {
    return new NotFoundException(new ApiKeyNotFoundError(id).message);
  }
  if (err instanceof ApiKeyNotFoundError) {
    return new NotFoundException(err.message);
  }
  return err;
}

/**
 * ApiKeyModule — `/api-keys` CRUD + `:id/rotate`. argon2id-hashed
 * secrets, plaintext only returned on `create`/`rotate` (Stripe-style).
 *
 * Storage selection (iter-171, closes CF.STORAGE.01 line item (a)):
 *   - `features.apiKeys.enabled=true` (the default): production wires
 *     `PrismaApiKeyStorage`. Restart-safe; multi-replica safe.
 *   - `features.apiKeys.enabled=false`: the in-memory adapter still
 *     boots so projects that turned the feature off don't fail at
 *     module instantiation.
 *
 * The flag selects STORAGE ONLY. `ApiKeyModule` is imported
 * unconditionally (`app.module.ts`), so the routes are mounted either
 * way — turning the feature off makes keys non-durable, not
 * unreachable. (A previous version of this comment claimed the
 * controller was unmounted in that case; it never was.)
 */
@Module({
  imports: [EmailModule],
  controllers: [ApiKeyController],
  providers: [
    ApiKeySessionMiddleware,
    {
      provide: API_KEY_STORAGE,
      useFactory: (prisma: PrismaService) => {
        const features = loadFeatures(process.env);
        return features.authMethods.apiKeys
          ? new PrismaApiKeyStorage(prisma)
          : new InMemoryApiKeyStorage();
      },
      inject: [PrismaService],
    },
    {
      provide: ApiKeyService,
      useFactory: (storage: ApiKeyStorage) => new ApiKeyService(storage),
      inject: [API_KEY_STORAGE],
    },
    {
      // ApiKeyExpiryRunner is a NestJS provider so the @ScheduledJob
      // decorator on `tick()` surfaces in DiscoveryScheduledJobRegistry,
      // which ScheduledJobBullMQAdapter uses at OnApplicationBootstrap to
      // wire the cron tick to BullMQ. The default factory reads expiring
      // keys from Prisma, dispatches via EmailService through the outbox,
      // and persists the `lastNotifiedAt` watermark — so `runner.tick()`
      // is fully functional out-of-the-box. Projects override the
      // provider when they want a different reader / template / adapter.
      provide: ApiKeyExpiryRunner,
      useFactory: (prisma: PrismaService, email: EmailService, config: ConfigService) =>
        new ApiKeyExpiryRunner(buildDefaultApiKeyExpiryRunnerInput({ prisma, email, config })),
      inject: [PrismaService, EmailService, ConfigService],
    },
  ],
  exports: [ApiKeyService, API_KEY_STORAGE, ApiKeyExpiryRunner, ApiKeySessionMiddleware],
})
export class ApiKeyModule {}
