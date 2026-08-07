import { Injectable } from "@nestjs/common";

import { loadFeatures } from "../features/features.js";
import { PrismaService } from "../prisma/prisma.service.js";
import type {
  SessionRevokeAuditSink,
  SessionRevokedAuditEvent,
} from "./sessions-admin.controller.js";

/**
 * Default `SessionRevokeAuditSink` implementation that writes
 * session-revocation events to the `audit_log` table
 * (CF.AUTH.SESSIONS, parallel to iter-86's impersonation sink).
 *
 * Per-revoked-session emission shape:
 *   - `action = 'REVOKE'` (iter-90 enum extension)
 *   - `target_model = 'Session'`
 *   - `target_id = <revoked session id>`
 *   - `metadata = {kind: 'SESSION_REVOKED', strategy, ipAddress?}`
 *
 * Feature gating: `features.audit.enabled === false` → emit silently
 * skips so projects that intentionally disable audit don't crash the
 * revoke flow. Same pattern + `$executeRaw` choice as the
 * impersonation sink (avoids the Prisma model-delegate accessor
 * issue documented in iter-84).
 *
 * Upstream candidate (src/core/auth/session-revoke.audit-sink.ts:~42) —
 * the INSERT omits `id` so the schema default `uuid_generate_v7()`
 * applies. It used to pass `gen_random_uuid()`, seeding the audit table
 * with random v4 ids that broke every id-keyed chronological read.
 */
@Injectable()
export class DefaultSessionRevokeAuditSink implements SessionRevokeAuditSink {
  constructor(private readonly prisma: PrismaService) {}

  async emit(event: SessionRevokedAuditEvent): Promise<void> {
    const features = loadFeatures(process.env as Record<string, string | undefined>);
    if (!features.audit.enabled) return;

    const metadataPayload: Record<string, unknown> = {
      ...event.metadata,
    };
    const metadataJson = JSON.stringify(metadataPayload);
    const occurredAtIso = new Date(event.occurredAt).toISOString();

    await this.prisma.$executeRaw`
      INSERT INTO audit_log
        (tenant_id, actor_user_id, target_model, target_id, action, diff, metadata, created_at)
      VALUES
        (${event.tenantId}::uuid,
         ${event.actorUserId}::uuid,
         ${event.resource},
         ${event.resourceId},
         ${event.action}::audit_action,
         '{}'::jsonb,
         ${metadataJson}::jsonb,
         ${occurredAtIso}::timestamp)
    `;
  }
}
