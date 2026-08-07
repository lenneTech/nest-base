/**
 * Story: the persisted `File.storageDriver` label names the BACKEND
 * PROTOCOL, and every storage adapter resolves to a member of the
 * persisted vocabulary.
 *
 * Regression (staging, 2026-08-05): every non-TUS upload was recorded
 * as `memory` on a stack whose adapter was RustFS. `FileService.upload`
 * resolved the label through a private `detectDriver()` that compared
 * `adapter.constructor.name` against exact strings ("S3StorageAdapter",
 * "LocalStorageAdapter", "PostgresStorageAdapter") and fell through to
 * `"memory"` for anything else. `RustFsStorageAdapter` EXTENDS
 * `S3StorageAdapter`, so its constructor name matches none of them —
 * the bytes went to RustFS while the row claimed volatile in-memory
 * storage. The TUS path had already been fixed to read `driverName`;
 * the two paths had drifted apart.
 *
 * Two invariants are pinned here:
 *   1. ONE resolver feeds both write paths (no constructor-name
 *      matching, which a minifier also mangles in production builds).
 *   2. Its output is always a member of the persisted vocabulary
 *      `STORAGE_DRIVERS` — `memory` is a test double, never a label
 *      that may reach the database.
 *
 * RustFS resolves to `s3`, not a distinct `rustfs` label: RustFS speaks
 * the S3 wire protocol and the adapter is a subclass that only tunes
 * defaults (path-style, endpoint source, TTL ceiling). Which S3-speaking
 * server is behind it is deployment config (`S3_ENDPOINT`), not a
 * per-file fact. `FEATURE_FILES_STORAGE_DEFAULT=rustfs` stays a valid
 * ADAPTER SELECTION value — that axis is unaffected.
 */

import { describe, expect, it, vi } from "vitest";

import { STORAGE_DRIVERS } from "../../src/core/files/file-metadata.js";
import {
  InMemoryStorageAdapter,
  resolveStorageDriverName,
} from "../../src/core/files/storage-adapter.js";

function s3Ops() {
  return {
    putObject: vi.fn(),
    getObject: vi.fn(),
    deleteObject: vi.fn(),
    headObject: vi.fn(),
    listObjects: vi.fn(),
    presignGet: vi.fn(),
  };
}

describe("storage driver label", () => {
  it("resolves RustFS to the s3 protocol label, never memory", async () => {
    const { RustFsStorageAdapter } = await import("../../src/core/files/rustfs-storage-adapter.js");

    expect(resolveStorageDriverName(new RustFsStorageAdapter(s3Ops()))).toBe("s3");
  });

  it("resolves every production adapter to a persisted-vocabulary member", async () => {
    const { S3StorageAdapter } = await import("../../src/core/files/s3-storage-adapter.js");
    const { RustFsStorageAdapter } = await import("../../src/core/files/rustfs-storage-adapter.js");
    const { LocalStorageAdapter } = await import("../../src/core/files/local-storage-adapter.js");
    const { PostgresStorageAdapter } =
      await import("../../src/core/files/postgres-storage-adapter.js");

    const adapters = [
      new S3StorageAdapter(s3Ops()),
      new RustFsStorageAdapter(s3Ops()),
      new LocalStorageAdapter({ root: "/tmp/x", baseUrl: "http://localhost" }),
      new PostgresStorageAdapter(
        {
          upsert: vi.fn(),
          findByKey: vi.fn(),
          deleteByKey: vi.fn(),
          existsByKey: vi.fn(),
          listKeys: vi.fn(),
        },
        { baseUrl: "http://localhost" },
      ),
    ];

    for (const adapter of adapters) {
      expect(STORAGE_DRIVERS).toContain(resolveStorageDriverName(adapter));
    }
  });

  it("does not depend on constructor.name (minifiers mangle it)", async () => {
    const { RustFsStorageAdapter } = await import("../../src/core/files/rustfs-storage-adapter.js");
    const adapter = new RustFsStorageAdapter(s3Ops());

    // Simulate a minified build: the class name is gone, the label must hold.
    Object.defineProperty(adapter.constructor, "name", { value: "e" });

    expect(resolveStorageDriverName(adapter)).toBe("s3");
  });

  it("keeps the in-memory test double out of the persisted vocabulary", () => {
    // The double still identifies itself, so a leak is greppable in a
    // dump — but `memory` must never be an accepted persisted value.
    expect(resolveStorageDriverName(new InMemoryStorageAdapter())).toBe("memory");
    expect(STORAGE_DRIVERS).not.toContain("memory");
  });
});
