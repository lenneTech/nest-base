import { describe, expect, it, vi } from "vitest";

import {
  buildTusFinishHook,
  type TusFinishHookUpload,
  type TusHookRequest,
} from "../../src/core/files/tus-finish-hook.js";

/**
 * Story · TUS upload attribution comes from the session, not the metadata.
 *
 * `tus-tenant-validation.story.test.ts` pins the sibling rule: the
 * Upload-Metadata `tenantId` is validated against the resolved session
 * (CRIT-1 / CRIT-2), because TUS runs outside the NestJS middleware stack
 * and the hook is the only enforcement point.
 *
 * `uploaderId` sat one line further down in the same handler and was taken
 * from that same untrusted metadata verbatim — so a caller with a valid
 * session could file an upload under any other user's name. The foreign key
 * added in `20260807080000_editor_foreign_keys` does not close this: the
 * forged id is a real user.
 *
 * The session is already resolved in this hook for the tenant check, so the
 * correct uploader is available at zero extra cost.
 */

function fakeRequest(sessionUserId: string, sessionTenantId: string): TusHookRequest {
  const headers = new Headers({ cookie: "session=fake" });
  return {
    headers,
    _sessionUserId: sessionUserId,
    _sessionTenantId: sessionTenantId,
  } as unknown as TusHookRequest;
}

function fakeAuth(req: TusHookRequest) {
  const r = req as unknown as { _sessionUserId: string; _sessionTenantId: string };
  return {
    api: {
      getSession: async () => ({
        user: { id: r._sessionUserId },
        session: { activeOrganizationId: r._sessionTenantId },
      }),
    },
  };
}

function fakeFileService() {
  return {
    storageAdapter: {
      driverName: "memory",
      put: vi.fn().mockResolvedValue(undefined),
      get: vi.fn().mockResolvedValue(new Uint8Array(0)),
    },
    insertRecord: vi.fn().mockResolvedValue(undefined),
  };
}

function fakeDataStore() {
  return {
    readBody: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3])),
    remove: vi.fn().mockResolvedValue(undefined),
  };
}

function upload(tenantId: string, claimedUploaderId: string): TusFinishHookUpload {
  return {
    id: "upload-attr-1",
    metadata: {
      tenantId,
      filename: "test.txt",
      filetype: "text/plain",
      uploaderId: claimedUploaderId,
      folderId: null,
    },
  };
}

describe("Story · TUS upload attribution", () => {
  const TENANT = "11111111-1111-1111-1111-111111111111";
  const SESSION_USER = "aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa";
  const VICTIM_USER = "bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb";

  it("stores the session user as uploader, ignoring a forged metadata uploaderId", async () => {
    const req = fakeRequest(SESSION_USER, TENANT);
    const fileService = fakeFileService();
    const hook = buildTusFinishHook({
      fileService: fileService as never,
      dataStore: fakeDataStore() as never,
      auth: fakeAuth(req) as never,
    });

    const result = await hook(req, upload(TENANT, VICTIM_USER));

    expect(result).not.toHaveProperty("status_code");
    expect(fileService.insertRecord).toHaveBeenCalledTimes(1);
    const record = fileService.insertRecord.mock.calls[0]![0] as { uploaderId: string };
    expect(record.uploaderId).toBe(SESSION_USER);
    expect(record.uploaderId).not.toBe(VICTIM_USER);
  });

  it("stores the session user even when the metadata carries no uploaderId at all", async () => {
    const req = fakeRequest(SESSION_USER, TENANT);
    const fileService = fakeFileService();
    const hook = buildTusFinishHook({
      fileService: fileService as never,
      dataStore: fakeDataStore() as never,
      auth: fakeAuth(req) as never,
    });

    const bare = upload(TENANT, "");
    delete (bare.metadata as Record<string, unknown>)["uploaderId"];

    const result = await hook(req, bare);

    expect(result).not.toHaveProperty("status_code");
    const record = fileService.insertRecord.mock.calls[0]![0] as { uploaderId: string };
    expect(record.uploaderId).toBe(SESSION_USER);
  });
});
