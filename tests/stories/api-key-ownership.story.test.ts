import { describe, expect, it } from "vitest";

import {
  ApiKeyForbiddenError,
  ApiKeyNotFoundError,
  ApiKeyService,
  type ApiKeyActor,
  type ApiKeyRecord,
  type ApiKeyStorage,
} from "../../src/core/auth/api-keys/api-key.service.js";

/**
 * Story · API-Key ownership enforcement
 *
 * Every `/api-keys` route is gated by `@Can(action, "ApiKey")` only.
 * `CanGuard` resolves that through `ability.can(action, "ApiKey")` — a
 * subject-TYPE check, which CASL evaluates WITHOUT rule conditions. The
 * synthesized member rule
 *
 *   { resource: "ApiKey", action: "MANAGE",
 *     itemFilter: { userId: { _eq: "$CURRENT_USER" } } }
 *
 * therefore never scopes anything, and the service used to take the
 * caller-supplied id verbatim. Any member could read, rotate or revoke
 * another member's keys, and mint keys under a foreign `userId`.
 *
 * The service is the enforcement point — the layer the controller's own
 * doc-comment always claimed did this. It takes an explicit actor and
 * refuses to touch a row that does not belong to it, unless the actor
 * was resolved as a system admin (`manage all`).
 *
 * A caller may never assemble `mayManageOthers` from request data; it is
 * derived from the request's CASL ability.
 */
describe("Story · API-Key ownership enforcement", () => {
  const OWNER = "user-owner";
  const ATTACKER = "user-attacker";

  const member = (userId: string): ApiKeyActor => ({ userId });
  const admin = (userId: string): ApiKeyActor => ({ userId, mayManageOthers: true });

  function makeStorage(initial: ApiKeyRecord[] = []): ApiKeyStorage & { records: ApiKeyRecord[] } {
    const records: ApiKeyRecord[] = [...initial];
    return {
      get records() {
        return records;
      },
      async insert(record) {
        records.push(record);
        return record;
      },
      async findById(id) {
        return records.find((r) => r.id === id) ?? null;
      },
      async findByLookupId(lookupId) {
        return records.find((r) => r.lookupId === lookupId) ?? null;
      },
      async listByUser(userId) {
        return records.filter((r) => r.userId === userId);
      },
      async delete(id) {
        const idx = records.findIndex((r) => r.id === id);
        if (idx < 0) return false;
        records.splice(idx, 1);
        return true;
      },
      async updateLastUsed(id, at) {
        const idx = records.findIndex((r) => r.id === id);
        if (idx < 0) return false;
        records[idx] = { ...records[idx]!, lastUsedAt: at };
        return true;
      },
      async rotate(id, lookupId, hash) {
        const idx = records.findIndex((r) => r.id === id);
        if (idx < 0) return null;
        const updated = { ...records[idx]!, lookupId, hash };
        records[idx] = updated;
        return updated;
      },
    };
  }

  function ownerKey(overrides: Partial<ApiKeyRecord> = {}): ApiKeyRecord {
    return {
      id: "key-owner-1",
      lookupId: "11111111-1111-7111-8111-111111111111",
      hash: "argon2-hash-owner",
      name: "owner integration",
      scopes: ["read:users"],
      userId: OWNER,
      ...overrides,
    };
  }

  describe("listByUser()", () => {
    it("returns the actor's own keys", async () => {
      const svc = new ApiKeyService(makeStorage([ownerKey()]));
      const rows = await svc.listByUser(OWNER, member(OWNER));
      expect(rows).toHaveLength(1);
    });

    it("refuses to list another user's keys", async () => {
      const svc = new ApiKeyService(makeStorage([ownerKey()]));
      await expect(svc.listByUser(OWNER, member(ATTACKER))).rejects.toBeInstanceOf(
        ApiKeyForbiddenError,
      );
    });

    it("lets a system admin list another user's keys", async () => {
      const svc = new ApiKeyService(makeStorage([ownerKey()]));
      const rows = await svc.listByUser(OWNER, admin("user-admin"));
      expect(rows).toHaveLength(1);
    });
  });

  describe("createKey()", () => {
    it("mints a key for the actor itself", async () => {
      const svc = new ApiKeyService(makeStorage());
      const { record } = await svc.createKey(
        { userId: OWNER, name: "own", scopes: ["read:users"] },
        member(OWNER),
      );
      expect(record.userId).toBe(OWNER);
    });

    it("refuses to mint a key under a foreign userId", async () => {
      const storage = makeStorage();
      const svc = new ApiKeyService(storage);
      await expect(
        svc.createKey(
          { userId: OWNER, name: "escalation", scopes: ["write:users"] },
          member(ATTACKER),
        ),
      ).rejects.toBeInstanceOf(ApiKeyForbiddenError);
      // The row must not exist even though the plaintext is never returned.
      expect(storage.records).toHaveLength(0);
    });

    it("lets a system admin mint a key on behalf of another user", async () => {
      const svc = new ApiKeyService(makeStorage());
      const { record } = await svc.createKey(
        { userId: OWNER, name: "issued by admin", scopes: ["read:users"] },
        admin("user-admin"),
      );
      expect(record.userId).toBe(OWNER);
    });
  });

  describe("rotateKey()", () => {
    it("rotates the actor's own key", async () => {
      const storage = makeStorage([ownerKey()]);
      const svc = new ApiKeyService(storage);
      const { record } = await svc.rotateKey("key-owner-1", member(OWNER));
      expect(record.hash).not.toBe("argon2-hash-owner");
    });

    it("refuses to rotate another user's key and leaves the row untouched", async () => {
      const storage = makeStorage([ownerKey()]);
      const svc = new ApiKeyService(storage);
      await expect(svc.rotateKey("key-owner-1", member(ATTACKER))).rejects.toBeInstanceOf(
        ApiKeyForbiddenError,
      );
      // No plaintext was minted AND the victim's key still verifies.
      expect(storage.records[0]!.hash).toBe("argon2-hash-owner");
      expect(storage.records[0]!.lookupId).toBe("11111111-1111-7111-8111-111111111111");
    });

    it("still reports an unknown id as not-found rather than forbidden", async () => {
      const svc = new ApiKeyService(makeStorage([ownerKey()]));
      await expect(svc.rotateKey("key-does-not-exist", member(OWNER))).rejects.toBeInstanceOf(
        ApiKeyNotFoundError,
      );
    });
  });

  describe("revoke()", () => {
    it("revokes the actor's own key", async () => {
      const storage = makeStorage([ownerKey()]);
      const svc = new ApiKeyService(storage);
      await svc.revoke("key-owner-1", member(OWNER));
      expect(storage.records).toHaveLength(0);
    });

    it("refuses to revoke another user's key and leaves the row in place", async () => {
      const storage = makeStorage([ownerKey()]);
      const svc = new ApiKeyService(storage);
      await expect(svc.revoke("key-owner-1", member(ATTACKER))).rejects.toBeInstanceOf(
        ApiKeyForbiddenError,
      );
      expect(storage.records).toHaveLength(1);
    });

    it("lets a system admin revoke another user's key", async () => {
      const storage = makeStorage([ownerKey()]);
      const svc = new ApiKeyService(storage);
      await svc.revoke("key-owner-1", admin("user-admin"));
      expect(storage.records).toHaveLength(0);
    });
  });

  describe("ownership check ordering", () => {
    it("rejects a foreign rotate before minting any secret material", async () => {
      const storage = makeStorage([ownerKey()]);
      let rotateCalls = 0;
      const spy: ApiKeyStorage = {
        ...storage,
        async rotate(id, lookupId, hash) {
          rotateCalls += 1;
          return storage.rotate(id, lookupId, hash);
        },
      };
      const svc = new ApiKeyService(spy);
      await expect(svc.rotateKey("key-owner-1", member(ATTACKER))).rejects.toBeInstanceOf(
        ApiKeyForbiddenError,
      );
      expect(rotateCalls).toBe(0);
    });
  });
});
