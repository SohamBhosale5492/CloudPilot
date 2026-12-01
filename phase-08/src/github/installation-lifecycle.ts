import { Prisma, type PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";

export type WebhookDeliveryRecordOutcome = "inserted" | "retry" | "duplicate" | "conflict";

export interface WebhookDeliveryRecordInput {
  readonly deliveryId: string;
  readonly eventName: string;
  readonly action: string | null;
  readonly installationId: string | null;
  readonly repositoryId: string | null;
  readonly payloadHash: string;
}

export interface GitHubTokenCacheInvalidator {
  invalidate(installationId: string): void;
}

export interface GitHubInstallationLifecycleStore {
  recordWebhookDelivery(input: WebhookDeliveryRecordInput): Promise<WebhookDeliveryRecordOutcome>;
  finalizeWebhookDelivery(deliveryId: string, status: "processed" | "ignored" | "failed", safeErrorCode: string | null): Promise<void>;
  syncInstallationStatus(input: {
    githubInstallationId: string;
    status: "active" | "suspended" | "revoked";
    auditAction: string;
    actorSystemId: string;
    metadata?: Record<string, unknown>;
  }): Promise<number>;
  revokeInstallationRepositories(input: {
    githubInstallationId: string;
    repositoryIds: readonly string[];
    actorSystemId: string;
    metadata?: Record<string, unknown>;
  }): Promise<number>;
}

function parsePositiveBigInt(value: string): bigint {
  if (!/^[1-9]\d{0,18}$/.test(value)) {
    throw new Error("Invalid positive 64-bit integer identifier.");
  }
  const parsed = BigInt(value);
  if (parsed <= 0n || parsed > 9_223_372_036_854_775_807n) {
    throw new Error("Identifier exceeds signed 64-bit integer bounds.");
  }
  return parsed;
}

export class PrismaGitHubInstallationLifecycleStore implements GitHubInstallationLifecycleStore {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly tokenInvalidators: readonly GitHubTokenCacheInvalidator[] = []
  ) {}

  private invalidateCaches(installationId: string): void {
    for (const invalidator of this.tokenInvalidators) {
      try {
        invalidator.invalidate(installationId);
      } catch {
        // Cache invalidation is best-effort alongside authoritative database state.
      }
    }
  }

  async recordWebhookDelivery(input: WebhookDeliveryRecordInput): Promise<WebhookDeliveryRecordOutcome> {
    const id = randomUUID();
    const installationBigInt = input.installationId ? parsePositiveBigInt(input.installationId) : null;
    const repositoryBigInt = input.repositoryId ? parsePositiveBigInt(input.repositoryId) : null;
    const rows = await this.prisma.$queryRaw<Array<{ outcome: string }>>`
      SELECT public.cloudpilot_github_record_webhook_delivery(
        ${id}::uuid,
        ${input.deliveryId}::text,
        ${input.eventName}::text,
        ${input.action}::text,
        ${installationBigInt}::bigint,
        ${repositoryBigInt}::bigint,
        ${input.payloadHash}::text
      ) AS outcome
    `;
    const outcome = rows[0]?.outcome;
    if (outcome === "inserted" || outcome === "retry" || outcome === "duplicate" || outcome === "conflict") {
      return outcome;
    }
    throw new Error("Unexpected webhook delivery outcome.");
  }

  async finalizeWebhookDelivery(
    deliveryId: string,
    status: "processed" | "ignored" | "failed",
    safeErrorCode: string | null
  ): Promise<void> {
    await this.prisma.$executeRaw`
      SELECT public.cloudpilot_github_finalize_webhook_delivery(
        ${deliveryId}::text,
        ${status}::text,
        ${safeErrorCode}::text
      )
    `;
  }

  async syncInstallationStatus(input: {
    githubInstallationId: string;
    status: "active" | "suspended" | "revoked";
    auditAction: string;
    actorSystemId: string;
    metadata?: Record<string, unknown>;
  }): Promise<number> {
    const installationBigInt = parsePositiveBigInt(input.githubInstallationId);
    const metadataJson = JSON.stringify(input.metadata ?? {});
    const rows = await this.prisma.$queryRaw<Array<{ updated: number }>>`
      SELECT public.cloudpilot_github_sync_installation_status(
        ${installationBigInt}::bigint,
        ${input.status}::text,
        ${input.auditAction}::text,
        ${input.actorSystemId}::text,
        ${metadataJson}::jsonb
      ) AS updated
    `;
    const updated = Number(rows[0]?.updated ?? 0);
    if (updated > 0 || input.status !== "active") {
      this.invalidateCaches(input.githubInstallationId);
    }
    return updated;
  }

  async revokeInstallationRepositories(input: {
    githubInstallationId: string;
    repositoryIds: readonly string[];
    actorSystemId: string;
    metadata?: Record<string, unknown>;
  }): Promise<number> {
    if (input.repositoryIds.length === 0) return 0;
    const installationBigInt = parsePositiveBigInt(input.githubInstallationId);
    const repoBigInts = input.repositoryIds.map(parsePositiveBigInt);
    const metadataJson = JSON.stringify(input.metadata ?? {});
    const rows = await this.prisma.$queryRaw<Array<{ revoked: number }>>`
      SELECT public.cloudpilot_github_revoke_installation_repositories(
        ${installationBigInt}::bigint,
        ${Prisma.sql`ARRAY[${Prisma.join(repoBigInts.map((id) => Prisma.sql`${id}::bigint`))}]::bigint[]`},
        ${input.actorSystemId}::text,
        ${metadataJson}::jsonb
      ) AS revoked
    `;
    const revoked = Number(rows[0]?.revoked ?? 0);
    if (revoked > 0) {
      this.invalidateCaches(input.githubInstallationId);
    }
    return revoked;
  }
}
