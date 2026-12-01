import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type http from "node:http";
import type { PublicRouteContext, PublicRouteExtension } from "../../../phase-06/src/api/server.js";
import type { GitHubAppCredentialProvider } from "../github/credential-provider.js";
import { extractJsonIntegerToken, parsePositiveGitHubId } from "../github/exact-json-integer.js";
import type { GitHubInstallationLifecycleStore } from "../github/installation-lifecycle.js";

const MAX_WEBHOOK_BYTES = 256 * 1024;

export interface GitHubWebhookApiOptions {
  readonly rateLimiter?: WebhookRateLimiter;
}

class WebhookRateLimiter {
  private readonly windows = new Map<string, { startedAt: number; count: number }>();
  constructor(private readonly maxRequests = 120, private readonly windowMs = 60_000, private readonly maxKeys = 5_000) {}

  allow(clientKey: string, now = Date.now()): boolean {
    for (const [key, entry] of this.windows) {
      if (now - entry.startedAt >= this.windowMs) this.windows.delete(key);
    }
    let bucket = this.windows.get(clientKey);
    if (!bucket) {
      if (this.windows.size >= this.maxKeys) return false;
      bucket = { startedAt: now, count: 0 };
      this.windows.set(clientKey, bucket);
    }
    if (now - bucket.startedAt >= this.windowMs) {
      bucket.startedAt = now;
      bucket.count = 0;
    }
    if (bucket.count >= this.maxRequests) return false;
    bucket.count += 1;
    return true;
  }
}

function singleHeader(req: http.IncomingMessage, name: string): string | null {
  const value = req.headers[name];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function verifyGitHubSignature256(secret: string, rawBody: Buffer, signatureHeader: string | null): boolean {
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) return false;
  const hex = signatureHeader.slice("sha256=".length);
  if (!/^[0-9a-f]{64}$/i.test(hex)) return false;
  const provided = Buffer.from(hex, "hex");
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

class PayloadTooLargeError extends Error {}

async function readBoundedRawBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  const contentLength = req.headers["content-length"];
  if (typeof contentLength === "string") {
    const parsed = Number.parseInt(contentLength, 10);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      throw new PayloadTooLargeError("Webhook payload exceeds allowed size.");
    }
  }
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        req.destroy();
        finishReject(new PayloadTooLargeError("Webhook payload exceeds allowed size."));
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", (err) => finishReject(err instanceof Error ? err : new Error("Request read error")));
  });
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * Verifies signed GitHub App webhooks (`X-Hub-Signature-256`), deduplicates deliveries on
 * `X-GitHub-Delivery`, and synchronizes installation suspension/revocation & repository removal.
 */
export class GitHubWebhookApiRoutes implements PublicRouteExtension {
  private readonly rateLimiter: WebhookRateLimiter;

  constructor(
    private readonly credentials: GitHubAppCredentialProvider,
    private readonly lifecycle: GitHubInstallationLifecycleStore,
    options: GitHubWebhookApiOptions = {}
  ) {
    this.rateLimiter = options.rateLimiter ?? new WebhookRateLimiter();
  }

  async handle(context: PublicRouteContext): Promise<boolean> {
    if (context.pathname !== "/api/v1/github/webhooks") return false;
    if (context.method !== "POST") {
      context.sendJson(405, { error: "Method not allowed." });
      return true;
    }

    const clientIp = context.req.socket?.remoteAddress ?? "unknown";
    if (!this.rateLimiter.allow(clientIp)) {
      context.sendJson(429, { error: "Webhook rate limit exceeded." });
      return true;
    }

    let webhookSecret: string;
    try {
      webhookSecret = await this.credentials.getWebhookVerificationSecret();
    } catch {
      context.sendJson(503, { error: "GitHub webhooks are not configured." });
      return true;
    }

    const contentType = singleHeader(context.req, "content-type")?.toLowerCase() ?? "";
    if (!contentType.startsWith("application/json")) {
      context.sendJson(415, { error: "Content-Type must be application/json." });
      return true;
    }

    const eventName = singleHeader(context.req, "x-github-event");
    const deliveryId = singleHeader(context.req, "x-github-delivery");
    const signatureHeader = singleHeader(context.req, "x-hub-signature-256");
    if (!eventName || !/^[A-Za-z0-9_.:-]{1,100}$/.test(eventName) || !deliveryId || deliveryId.length > 128) {
      context.sendJson(400, { error: "Missing or invalid GitHub webhook headers." });
      return true;
    }

    let rawBody: Buffer;
    try {
      rawBody = await readBoundedRawBody(context.req, MAX_WEBHOOK_BYTES);
    } catch (error) {
      context.sendJson(error instanceof PayloadTooLargeError ? 413 : 400, {
        error: error instanceof PayloadTooLargeError ? "Webhook payload too large." : "Could not read webhook body."
      });
      return true;
    }

    if (!verifyGitHubSignature256(webhookSecret, rawBody, signatureHeader)) {
      context.sendJson(401, { error: "Invalid GitHub webhook signature." });
      return true;
    }

    const rawText = rawBody.toString("utf8");
    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawText) as unknown;
      const obj = asObject(parsed);
      if (!obj) {
        context.sendJson(400, { error: "Webhook body must be a JSON object." });
        return true;
      }
      payload = obj;
    } catch {
      context.sendJson(400, { error: "Webhook body must be valid JSON." });
      return true;
    }

    const payloadHash = createHash("sha256").update(rawBody).digest("hex");
    const action = typeof payload.action === "string" && payload.action.trim().length > 0 && payload.action.length <= 100
      ? payload.action.trim()
      : null;
    const installationObj = asObject(payload.installation);
    const repositoryObj = asObject(payload.repository);
    const installationId = parsePositiveGitHubId(extractJsonIntegerToken(rawText, ["installation", "id"]) ?? installationObj?.id);
    const repositoryId = parsePositiveGitHubId(extractJsonIntegerToken(rawText, ["repository", "id"]) ?? repositoryObj?.id);

    const recordOutcome = await this.lifecycle.recordWebhookDelivery({
      deliveryId,
      eventName,
      action,
      installationId,
      repositoryId,
      payloadHash
    });

    if (recordOutcome === "duplicate") {
      context.sendJson(200, { received: true, duplicate: true, status: "processed" });
      return true;
    }
    if (recordOutcome === "conflict") {
      context.sendJson(409, { error: "Webhook delivery identifier conflicts with an earlier payload." });
      return true;
    }

    try {
      const result = await this.applyEvent({ eventName, action, installationId, deliveryId, rawText, payload });
      await this.lifecycle.finalizeWebhookDelivery(deliveryId, result.status, result.safeErrorCode);
      context.sendJson(200, {
        received: true,
        duplicate: false,
        status: result.status,
        ...(result.affectedCount !== undefined ? { affectedCount: result.affectedCount } : {})
      });
      return true;
    } catch {
      try {
        await this.lifecycle.finalizeWebhookDelivery(deliveryId, "failed", "processing_failed");
      } catch {
        // Keep the delivery failure recoverable without leaking internals.
      }
      context.sendJson(500, { error: "Webhook delivery processing failed." });
      return true;
    }
  }

  private async applyEvent(input: {
    eventName: string;
    action: string | null;
    installationId: string | null;
    deliveryId: string;
    rawText: string;
    payload: Record<string, unknown>;
  }): Promise<{ status: "processed" | "ignored"; safeErrorCode: string | null; affectedCount?: number }> {
    if (input.eventName === "ping") {
      return { status: "processed", safeErrorCode: null };
    }

    if (!input.installationId) {
      return { status: "ignored", safeErrorCode: "missing_installation_id" };
    }

    if (input.eventName === "installation") {
      if (input.action === "deleted") {
        const affected = await this.lifecycle.syncInstallationStatus({
          githubInstallationId: input.installationId,
          status: "revoked",
          auditAction: "GITHUB_INSTALLATION_REVOKED",
          actorSystemId: "github-webhook",
          metadata: { deliveryId: input.deliveryId, event: input.eventName, action: input.action }
        });
        return {
          status: affected > 0 ? "processed" : "ignored",
          safeErrorCode: affected > 0 ? null : "unclaimed_installation",
          affectedCount: affected
        };
      }
      if (input.action === "suspend") {
        const affected = await this.lifecycle.syncInstallationStatus({
          githubInstallationId: input.installationId,
          status: "suspended",
          auditAction: "GITHUB_INSTALLATION_SUSPENDED",
          actorSystemId: "github-webhook",
          metadata: { deliveryId: input.deliveryId, event: input.eventName, action: input.action }
        });
        return {
          status: affected > 0 ? "processed" : "ignored",
          safeErrorCode: affected > 0 ? null : "unclaimed_installation",
          affectedCount: affected
        };
      }
      if (input.action === "unsuspend") {
        const affected = await this.lifecycle.syncInstallationStatus({
          githubInstallationId: input.installationId,
          status: "active",
          auditAction: "GITHUB_INSTALLATION_RESUMED",
          actorSystemId: "github-webhook",
          metadata: { deliveryId: input.deliveryId, event: input.eventName, action: input.action }
        });
        return {
          status: affected > 0 ? "processed" : "ignored",
          safeErrorCode: affected > 0 ? null : "unclaimed_installation",
          affectedCount: affected
        };
      }
      return { status: "ignored", safeErrorCode: "unhandled_action" };
    }

    if (input.eventName === "installation_repositories") {
      if (input.action === "removed") {
        const removedRaw = Array.isArray(input.payload.repositories_removed)
          ? input.payload.repositories_removed
          : [];
        const removedIds = removedRaw
          .map((item, index) => {
            const obj = asObject(item);
            return parsePositiveGitHubId(extractJsonIntegerToken(input.rawText, ["repositories_removed", index, "id"]) ?? obj?.id);
          })
          .filter((id): id is string => id !== null);
        if (removedIds.length === 0) {
          return { status: "ignored", safeErrorCode: "no_repositories_removed", affectedCount: 0 };
        }
        const revoked = await this.lifecycle.revokeInstallationRepositories({
          githubInstallationId: input.installationId,
          repositoryIds: removedIds,
          actorSystemId: "github-webhook",
          metadata: { deliveryId: input.deliveryId, event: input.eventName, action: input.action }
        });
        return { status: "processed", safeErrorCode: null, affectedCount: revoked };
      }
      if (input.action === "added") {
        return { status: "processed", safeErrorCode: null };
      }
      return { status: "ignored", safeErrorCode: "unhandled_action" };
    }

    return { status: "ignored", safeErrorCode: "unhandled_event" };
  }
}
