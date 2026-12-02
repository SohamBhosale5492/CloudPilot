import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { ExpectedObservabilityModel } from "../../../phase-01/demo-service/src/expected-observability.js";
import type { InspectorConfiguration, InspectorEvidence } from "../../../phase-01/demo-service/src/inspectors.js";
import type { ConnectorTelemetryBridge } from "../../../phase-06/src/jobs/scan-runner.js";

const ENROLLMENT_TTL_MS = 15 * 60_000;
const JOB_LEASE_TTL_MS = 30_000;
const JOB_EXPIRY_MS = 60_000;
const MAX_RESULT_BYTES = 256 * 1024;
const ONLINE_WINDOW_MS = 90_000;
const PRIVATE_CONNECTOR_UNAVAILABLE = true;

export type ConnectorOperationType =
  | "health_check"
  | "prometheus_query"
  | "prometheus_rules"
  | "loki_query"
  | "jaeger_query";

export class ConnectorServiceError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
    this.name = "ConnectorServiceError";
  }
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function generateSecretToken(prefix: string): { token: string; hash: string; displayPrefix: string } {
  const raw = `${prefix}_${randomBytes(24).toString("base64url")}`;
  return {
    token: raw,
    hash: sha256Hex(raw),
    displayPrefix: raw.slice(0, 12)
  };
}

export interface ConnectorSummary {
  id: string;
  projectId: string;
  name: string;
  environment: string;
  status: "pending_enrollment" | "active" | "revoked";
  online: boolean;
  credentialPrefix: string | null;
  approvedTargets: string[];
  lastSeenAt: string | null;
  connectorVersion: string | null;
  enrollmentExpiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

function toSummary(row: {
  id: string;
  projectId: string;
  name: string;
  environment: string;
  status: string;
  credentialPrefix: string | null;
  approvedTargetsJson: unknown;
  lastSeenAt: Date | null;
  connectorVersion: string | null;
  enrollmentExpiresAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}): ConnectorSummary {
  const online = Boolean(
    row.status === "active" &&
    row.lastSeenAt &&
    Date.now() - row.lastSeenAt.getTime() <= ONLINE_WINDOW_MS
  );
  return {
    id: row.id,
    projectId: row.projectId,
    name: row.name,
    environment: row.environment,
    status: row.status as ConnectorSummary["status"],
    online,
    credentialPrefix: row.credentialPrefix,
    approvedTargets: Array.isArray(row.approvedTargetsJson)
      ? row.approvedTargetsJson.filter((v): v is string => typeof v === "string")
      : [],
    lastSeenAt: row.lastSeenAt ? row.lastSeenAt.toISOString() : null,
    connectorVersion: row.connectorVersion,
    enrollmentExpiresAt: row.enrollmentExpiresAt ? row.enrollmentExpiresAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString()
  };
}

export class RuntimeConnectorService {
  constructor(private readonly prisma: PrismaClient) {}

  async listConnectors(tenantId: string, organizationId: string, projectId: string): Promise<ConnectorSummary[]> {
    const rows = await this.prisma.runtimeConnector.findMany({
      where: { tenantId, organizationId, projectId },
      orderBy: { createdAt: "desc" }
    });
    return rows.map(toSummary);
  }

  async enrollConnector(input: {
    tenantId: string;
    organizationId: string;
    projectId: string;
    actorUserId: string;
    name: string;
    environment: string;
    approvedTargets: string[];
  }): Promise<{ connector: ConnectorSummary; enrollmentToken: string; expiresAt: string }> {
    const cleanName = input.name.trim();
    if (!cleanName || cleanName.length > 100) {
      throw new ConnectorServiceError(400, "Connector name must be between 1 and 100 characters.");
    }
    const { token, hash } = generateSecretToken("cp_enroll");
    const expiresAt = new Date(Date.now() + ENROLLMENT_TTL_MS);

    const created = await this.prisma.$transaction(async (tx) => {
      const row = await tx.runtimeConnector.create({
        data: {
          id: randomUUID(),
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          projectId: input.projectId,
          name: cleanName,
          environment: input.environment,
          status: "pending_enrollment",
          enrollmentTokenHash: hash,
          enrollmentExpiresAt: expiresAt,
          approvedTargetsJson: input.approvedTargets as Prisma.InputJsonValue,
          createdByIdentityUserId: input.actorUserId
        }
      });
      await tx.organizationAuditEvent.create({
        data: {
          organizationId: input.organizationId,
          tenantId: input.tenantId,
          projectId: input.projectId,
          actorType: "user",
          actorUserId: input.actorUserId,
          action: "RUNTIME_CONNECTOR_ENROLLED",
          targetType: "runtime_connector",
          targetId: row.id,
          metadata: { name: cleanName, environment: input.environment } as Prisma.InputJsonValue
        },
        select: { id: true }
      });
      return row;
    });

    return {
      connector: toSummary(created),
      enrollmentToken: token,
      expiresAt: expiresAt.toISOString()
    };
  }

  async registerWithEnrollmentToken(input: {
    enrollmentToken: string;
    connectorVersion?: string;
  }): Promise<{ connectorId: string; projectId: string; connectorToken: string; approvedTargets: string[] }> {
    const raw = input.enrollmentToken.trim();
    if (!raw) throw new ConnectorServiceError(401, "Enrollment token is required.");
    const tokenHash = sha256Hex(raw);
    const { token: connectorToken, hash: credHash, displayPrefix } = generateSecretToken("cp_conn");
    const now = new Date();

    const updated = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.runtimeConnector.findFirst({
        where: { enrollmentTokenHash: tokenHash }
      });
      if (!existing || existing.status !== "pending_enrollment") {
        throw new ConnectorServiceError(401, "Invalid or already used enrollment token.");
      }
      if (!existing.enrollmentExpiresAt || existing.enrollmentExpiresAt.getTime() <= now.getTime()) {
        throw new ConnectorServiceError(401, "Enrollment token has expired.");
      }
      const res = await tx.runtimeConnector.updateMany({
        where: {
          id: existing.id,
          status: "pending_enrollment",
          enrollmentTokenHash: tokenHash
        },
        data: {
          status: "active",
          credentialHash: credHash,
          credentialPrefix: displayPrefix,
          enrollmentTokenHash: null,
          enrollmentExpiresAt: null,
          lastSeenAt: now,
          ...(input.connectorVersion ? { connectorVersion: input.connectorVersion.slice(0, 64) } : {})
        }
      });
      if (res.count !== 1) {
        throw new ConnectorServiceError(409, "Enrollment token was already consumed.");
      }
      await tx.organizationAuditEvent.create({
        data: {
          organizationId: existing.organizationId,
          tenantId: existing.tenantId,
          projectId: existing.projectId,
          actorType: "system",
          systemActorId: `connector:${existing.id}`,
          action: "RUNTIME_CONNECTOR_REGISTERED",
          targetType: "runtime_connector",
          targetId: existing.id,
          metadata: { credentialPrefix: displayPrefix } as Prisma.InputJsonValue
        },
        select: { id: true }
      });
      return existing;
    });

    return {
      connectorId: updated.id,
      projectId: updated.projectId,
      connectorToken,
      approvedTargets: Array.isArray(updated.approvedTargetsJson)
        ? updated.approvedTargetsJson.filter((v): v is string => typeof v === "string")
        : []
    };
  }

  async rotateCredential(input: {
    tenantId: string;
    organizationId: string;
    projectId: string;
    connectorId: string;
    actorUserId: string;
  }): Promise<{ connector: ConnectorSummary; connectorToken: string }> {
    const { token, hash, displayPrefix } = generateSecretToken("cp_conn");
    const row = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.runtimeConnector.findFirst({
        where: {
          id: input.connectorId,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          projectId: input.projectId
        }
      });
      if (!existing) throw new ConnectorServiceError(404, "Connector not found.");
      if (existing.status !== "active") {
        throw new ConnectorServiceError(409, "Only active connectors can rotate credentials.");
      }
      const updated = await tx.runtimeConnector.update({
        where: { id: existing.id },
        data: { credentialHash: hash, credentialPrefix: displayPrefix }
      });
      await tx.organizationAuditEvent.create({
        data: {
          organizationId: input.organizationId,
          tenantId: input.tenantId,
          projectId: input.projectId,
          actorType: "user",
          actorUserId: input.actorUserId,
          action: "RUNTIME_CONNECTOR_CREDENTIAL_ROTATED",
          targetType: "runtime_connector",
          targetId: existing.id,
          metadata: { credentialPrefix: displayPrefix } as Prisma.InputJsonValue
        },
        select: { id: true }
      });
      return updated;
    });
    return { connector: toSummary(row), connectorToken: token };
  }

  async revokeConnector(input: {
    tenantId: string;
    organizationId: string;
    projectId: string;
    connectorId: string;
    actorUserId: string;
  }): Promise<ConnectorSummary> {
    const now = new Date();
    const row = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.runtimeConnector.findFirst({
        where: {
          id: input.connectorId,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          projectId: input.projectId
        }
      });
      if (!existing) throw new ConnectorServiceError(404, "Connector not found.");
      const updated = await tx.runtimeConnector.update({
        where: { id: existing.id },
        data: {
          status: "revoked",
          revokedAt: now,
          credentialHash: null,
          enrollmentTokenHash: null
        }
      });
      await tx.runtimeConnectorJob.updateMany({
        where: {
          connectorId: existing.id,
          status: { in: ["pending", "leased"] }
        },
        data: { status: "expired" }
      });
      await tx.organizationAuditEvent.create({
        data: {
          organizationId: input.organizationId,
          tenantId: input.tenantId,
          projectId: input.projectId,
          actorType: "user",
          actorUserId: input.actorUserId,
          action: "RUNTIME_CONNECTOR_REVOKED",
          targetType: "runtime_connector",
          targetId: existing.id,
          metadata: {} as Prisma.InputJsonValue
        },
        select: { id: true }
      });
      return updated;
    });
    return toSummary(row);
  }

  async authenticateConnector(bearerToken: string): Promise<{
    id: string;
    tenantId: string;
    organizationId: string;
    projectId: string;
    approvedTargets: string[];
  }> {
    const raw = bearerToken.trim();
    if (!raw) throw new ConnectorServiceError(401, "Missing connector credentials.");
    const credHash = sha256Hex(raw);
    const connector = await this.prisma.runtimeConnector.findFirst({
      where: { credentialHash: credHash, status: "active", revokedAt: null }
    });
    if (!connector) {
      throw new ConnectorServiceError(401, "Invalid or revoked connector credentials.");
    }
    return {
      id: connector.id,
      tenantId: connector.tenantId,
      organizationId: connector.organizationId,
      projectId: connector.projectId,
      approvedTargets: Array.isArray(connector.approvedTargetsJson)
        ? connector.approvedTargetsJson.filter((v): v is string => typeof v === "string")
        : []
    };
  }

  async pollNextJob(input: {
    bearerToken: string;
    connectorVersion?: string;
  }): Promise<{
    job: {
      id: string;
      projectId: string;
      operationType: ConnectorOperationType;
      requestPayload: Record<string, unknown>;
      leaseToken: string;
      leaseExpiresAt: string;
    } | null;
  }> {
    const connector = await this.authenticateConnector(input.bearerToken);
    const now = new Date();

    const leased = await this.prisma.$transaction(async (tx) => {
      await tx.runtimeConnector.update({
        where: { id: connector.id },
        data: {
          lastSeenAt: now,
          ...(input.connectorVersion ? { connectorVersion: input.connectorVersion.slice(0, 64) } : {})
        }
      });

      await tx.runtimeConnectorJob.updateMany({
        where: {
          connectorId: connector.id,
          status: "pending",
          expiresAt: { lte: now }
        },
        data: { status: "expired" }
      });

      const candidate = await tx.runtimeConnectorJob.findFirst({
        where: {
          connectorId: connector.id,
          projectId: connector.projectId,
          status: "pending",
          expiresAt: { gt: now }
        },
        orderBy: { createdAt: "asc" }
      });
      if (!candidate) return null;

      const leaseToken = randomUUID();
      const leaseExpiresAt = new Date(now.getTime() + JOB_LEASE_TTL_MS);
      const claim = await tx.runtimeConnectorJob.updateMany({
        where: {
          id: candidate.id,
          connectorId: connector.id,
          status: "pending"
        },
        data: {
          status: "leased",
          leaseToken,
          leaseExpiresAt,
          attemptCount: candidate.attemptCount + 1
        }
      });
      if (claim.count !== 1) return null;

      return {
        id: candidate.id,
        projectId: candidate.projectId,
        operationType: candidate.operationType as ConnectorOperationType,
        requestPayload: candidate.requestPayloadJson as Record<string, unknown>,
        leaseToken,
        leaseExpiresAt: leaseExpiresAt.toISOString()
      };
    });

    return { job: leased };
  }

  async submitJobResult(input: {
    bearerToken: string;
    jobId: string;
    leaseToken: string;
    resultStatus: "ok" | "error" | "policy_blocked";
    resultPayload: unknown;
  }): Promise<{ accepted: boolean; duplicate?: boolean }> {
    const connector = await this.authenticateConnector(input.bearerToken);
    const serialized = JSON.stringify(input.resultPayload ?? null);
    if (Buffer.byteLength(serialized, "utf8") > MAX_RESULT_BYTES) {
      throw new ConnectorServiceError(413, "Connector result payload exceeds maximum allowed size.");
    }
    const now = new Date();

    return this.prisma.$transaction(async (tx) => {
      const job = await tx.runtimeConnectorJob.findFirst({
        where: {
          id: input.jobId,
          connectorId: connector.id,
          projectId: connector.projectId
        }
      });
      if (!job) {
        throw new ConnectorServiceError(404, "Connector job not found for this connector.");
      }
      if (job.status === "completed" && job.leaseToken === input.leaseToken) {
        return { accepted: true, duplicate: true };
      }
      if (job.status !== "leased" || job.leaseToken !== input.leaseToken) {
        throw new ConnectorServiceError(409, "Connector job lease is invalid or already closed.");
      }
      if (!job.leaseExpiresAt || job.leaseExpiresAt.getTime() <= now.getTime()) {
        await tx.runtimeConnectorJob.update({
          where: { id: job.id },
          data: { status: "expired" }
        });
        throw new ConnectorServiceError(409, "Connector job lease has expired.");
      }

      await tx.runtimeConnectorJob.update({
        where: { id: job.id },
        data: {
          status: input.resultStatus === "ok" ? "completed" : "failed",
          resultStatus: input.resultStatus,
          resultPayloadJson: (input.resultPayload ?? {}) as Prisma.InputJsonValue,
          submittedAt: now
        }
      });

      await tx.organizationAuditEvent.create({
        data: {
          organizationId: connector.organizationId,
          tenantId: connector.tenantId,
          projectId: connector.projectId,
          actorType: "system",
          systemActorId: `connector:${connector.id}`,
          action: "RUNTIME_CONNECTOR_JOB_SUBMITTED",
          targetType: "runtime_connector_job",
          targetId: job.id,
          metadata: { resultStatus: input.resultStatus, operationType: job.operationType } as Prisma.InputJsonValue
        },
        select: { id: true }
      });

      return { accepted: true };
    });
  }

  async enqueueAndAwaitJob(input: {
    tenantId: string;
    organizationId: string;
    projectId: string;
    connectorId: string;
    scanId?: string;
    operationType: ConnectorOperationType;
    requestPayload: Record<string, unknown>;
    waitTimeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<{ status: "completed" | "failed" | "timeout"; resultStatus?: string; resultPayload?: unknown }> {
    const now = new Date();
    const job = await this.prisma.runtimeConnectorJob.create({
      data: {
        id: randomUUID(),
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        projectId: input.projectId,
        connectorId: input.connectorId,
        ...(input.scanId ? { scanId: input.scanId } : {}),
        operationType: input.operationType,
        requestPayloadJson: input.requestPayload as Prisma.InputJsonValue,
        status: "pending",
        expiresAt: new Date(now.getTime() + JOB_EXPIRY_MS)
      }
    });

    const deadline = Date.now() + (input.waitTimeoutMs ?? 12_000);
    while (Date.now() < deadline) {
      if (input.signal?.aborted) {
        return { status: "timeout" };
      }
      const current = await this.prisma.runtimeConnectorJob.findUnique({
        where: { id: job.id },
        select: { status: true, resultStatus: true, resultPayloadJson: true }
      });
      if (!current) return { status: "failed" };
      if (current.status === "completed") {
        return { status: "completed", resultStatus: current.resultStatus ?? "ok", resultPayload: current.resultPayloadJson };
      }
      if (current.status === "failed" || current.status === "expired") {
        return { status: "failed", resultStatus: current.resultStatus ?? "error", resultPayload: current.resultPayloadJson };
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return { status: "timeout" };
  }
}

function mapSignalToOperation(signal: ExpectedObservabilityModel["requirements"][number]["signal"]): ConnectorOperationType {
  if (signal === "health") return "health_check";
  if (signal === "log") return "loki_query";
  if (signal === "trace") return "jaeger_query";
  if (signal === "alert") return "prometheus_rules";
  return "prometheus_query";
}

export class PrismaConnectorTelemetryBridge implements ConnectorTelemetryBridge {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly connectorService: RuntimeConnectorService,
    private readonly jobWaitTimeoutMs = 12_000
  ) {}

  async hasConnectorMode(tenantId: string, projectId: string): Promise<boolean> {
    const setup = await this.prisma.projectRuntimeSetup.findFirst({
      where: { tenantId, projectId },
      select: { connectionMode: true }
    });
    return setup?.connectionMode === "connector";
  }

  async inspectViaConnector(input: {
    tenantId: string;
    projectId: string;
    scanId: string;
    requirement: ExpectedObservabilityModel["requirements"][number];
    inspectorConfig: InspectorConfiguration;
    signal: AbortSignal;
  }): Promise<InspectorEvidence> {
    if (PRIVATE_CONNECTOR_UNAVAILABLE) return {
      signal: input.requirement.signal,
      requirementId: input.requirement.id,
      collectedAt: new Date().toISOString(),
      available: false,
      complete: false,
      provenance: { adapter: "connector-bridge", target: "connector" },
      diagnostics: [{ code: "STATUS_ERROR", severity: "warning", message: "Private runtime connector is unavailable pending security acceptance." }]
    };
    const setup = await this.prisma.projectRuntimeSetup.findFirst({
      where: { tenantId: input.tenantId, projectId: input.projectId },
      select: { organizationId: true }
    });
    const activeConnector = setup
      ? await this.prisma.runtimeConnector.findFirst({
          where: {
            tenantId: input.tenantId,
            organizationId: setup.organizationId,
            projectId: input.projectId,
            status: "active",
            revokedAt: null
          },
          orderBy: { lastSeenAt: "desc" }
        })
      : null;

    if (!setup || !activeConnector) {
      return {
        signal: input.requirement.signal,
        requirementId: input.requirement.id,
        collectedAt: new Date().toISOString(),
        available: false,
        complete: false,
        provenance: { adapter: "connector-bridge", target: "connector" },
        diagnostics: [{ code: "STATUS_ERROR", severity: "warning", message: "No active private runtime connector is enrolled for this project." }]
      };
    }

    const opType = mapSignalToOperation(input.requirement.signal);
    const outcome = await this.connectorService.enqueueAndAwaitJob({
      tenantId: input.tenantId,
      organizationId: setup.organizationId,
      projectId: input.projectId,
      connectorId: activeConnector.id,
      scanId: input.scanId,
      operationType: opType,
      requestPayload: {
        requirement: input.requirement,
        config: {
          prometheusBaseUrl: input.inspectorConfig.prometheusBaseUrl,
          healthBaseUrl: input.inspectorConfig.healthBaseUrl,
          traceBackendUrl: input.inspectorConfig.traceBackendUrl,
          logBackendUrl: input.inspectorConfig.logBackendUrl,
          logServiceLabel: input.inspectorConfig.logServiceLabel,
          logServiceName: input.inspectorConfig.logServiceName,
          alertBackendUrl: input.inspectorConfig.alertBackendUrl,
          collectionWindowSeconds: input.inspectorConfig.collectionWindowSeconds ?? 300,
          metricConfigs: input.inspectorConfig.metricConfigs
        }
      },
      waitTimeoutMs: this.jobWaitTimeoutMs,
      signal: input.signal
    });

    if (outcome.status === "completed" && outcome.resultPayload && typeof outcome.resultPayload === "object") {
      const ev = outcome.resultPayload as Partial<InspectorEvidence>;
      if (ev.requirementId === input.requirement.id && ev.signal === input.requirement.signal) {
        return {
          ...(ev as InspectorEvidence),
          provenance: {
            target: ev.provenance?.target ?? "connector-target",
            ...(ev.provenance?.source ? { source: ev.provenance.source } : {}),
            adapter: `connector:${activeConnector.id}`
          }
        };
      }
    }

    return {
      signal: input.requirement.signal,
      requirementId: input.requirement.id,
      collectedAt: new Date().toISOString(),
      available: false,
      complete: false,
      provenance: { adapter: `connector:${activeConnector.id}`, target: "connector-target" },
      diagnostics: [{
        code: outcome.resultStatus === "policy_blocked" ? "TARGET_INVALID" : "STATUS_ERROR",
        severity: "warning",
        message: outcome.status === "timeout"
          ? "Connector did not complete the inspection job within the bounded wait window."
          : "Connector inspection could not collect complete telemetry evidence."
      }]
    };
  }
}
