import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import type {
  AuthenticatedRouteContext,
  AuthenticatedRouteExtension,
  PublicRouteContext,
  PublicRouteExtension
} from "../../../phase-06/src/api/server.js";
import { hasRoutePermission } from "../../../phase-06/src/rbac/guard.js";
import type { TelemetryNetworkPolicy } from "../../../phase-01/demo-service/src/telemetry-network-policy.js";
import { validateTelemetryUrl, resolveTelemetryNetworkPolicyFromEnv } from "../../../phase-01/demo-service/src/telemetry-network-policy.js";
import type { EnrichedDiscoveredService } from "../../../phase-01/demo-service/src/onboarding-synthesis.js";
import { PrismaWorkspaceAuthorizationService, WorkspaceAuthorizationError } from "../organizations/workspace-authorization.js";
import { testDirectTelemetryConnections, type DirectConnectionTestOptions, type TargetConnectionTestResult } from "../runtime/connection-tester.js";
import { ConnectorServiceError, RuntimeConnectorService } from "../runtime/connector-service.js";
import { generateMonitoringArtifacts } from "../runtime/monitoring-artifacts.js";

const VALID_ENVS = new Set([
  "local_computer", "docker", "kubernetes", "aws", "gcp", "azure", "other_cloud", "private_vm", "not_deployed"
]);
const VALID_MODES = new Set(["direct", "connector"]);
const PRIVATE_CONNECTOR_UNAVAILABLE: boolean = Boolean(1);
const VALID_MONITORING = new Set(["has_monitoring", "needs_monitoring"]);

function projectSubRoute(pathname: string, suffix: string): string | null {
  const escaped = suffix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = pathname.match(new RegExp(`^/api/v1/projects/([^/]+)/${escaped}$`));
  return match ? decodeURIComponent(match[1]!) : null;
}

function connectorActionRoute(pathname: string): { projectId: string; connectorId: string; action: "rotate" | "revoke" } | null {
  const match = pathname.match(/^\/api\/v1\/projects\/([^/]+)\/connectors\/([^/]+)\/(rotate|revoke)$/);
  if (!match) return null;
  return {
    projectId: decodeURIComponent(match[1]!),
    connectorId: decodeURIComponent(match[2]!),
    action: match[3] as "rotate" | "revoke"
  };
}

function bearerFromHeader(headerValue: string | string[] | undefined): string {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!raw) return "";
  const match = raw.match(/^Bearer\s+(.+)$/i);
  return match ? match[1]!.trim() : "";
}

export class RuntimeSetupApiRoutes implements AuthenticatedRouteExtension {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly connectors: RuntimeConnectorService,
    private readonly workspaceAuth?: PrismaWorkspaceAuthorizationService,
    private readonly networkPolicy: TelemetryNetworkPolicy = resolveTelemetryNetworkPolicyFromEnv(),
    private readonly testConnectionOptions: DirectConnectionTestOptions = {}
  ) {}

  private async authorizeProject(
    context: AuthenticatedRouteContext,
    projectId: string,
    requiredPermission: "project:read" | "project:update"
  ): Promise<{ ok: true; organizationId: string; identityUserId: string; projectName: string; targetConfig: Record<string, unknown> } | { ok: false }> {
    const identity = context.identity;
    if (!identity) {
      context.sendJson(401, { error: "Unauthorized." });
      return { ok: false };
    }
    if (!hasRoutePermission(identity, requiredPermission, Boolean(this.workspaceAuth))) {
      context.sendJson(403, { error: "Forbidden: insufficient permissions." });
      return { ok: false };
    }

    const project = await this.prisma.project.findFirst({
      where: { id: projectId, tenantId: identity.tenantId },
      select: { id: true, name: true, organizationId: true, archivedAt: true, targetConfig: true }
    });
    if (!project) {
      context.sendJson(404, { error: "Project not found." });
      return { ok: false };
    }

    let organizationId = project.organizationId;
    let identityUserId = identity.userId;

    if (this.workspaceAuth) {
      try {
        const authRes = await this.workspaceAuth.authorizeProject(identity, projectId, requiredPermission);
        organizationId = authRes.organizationId;
        identityUserId = authRes.identityUserId;
      } catch (err) {
        if (err instanceof WorkspaceAuthorizationError) {
          context.sendJson(err.statusCode, { error: err.message });
          return { ok: false };
        }
        throw err;
      }
    } else if (!organizationId) {
      context.sendJson(409, { error: "Project must belong to an organization before configuring runtime setup." });
      return { ok: false };
    }

    if (requiredPermission === "project:update" && project.archivedAt) {
      context.sendJson(409, { error: "Archived projects are read-only." });
      return { ok: false };
    }

    if (!organizationId) {
      context.sendJson(404, { error: "Project not found." });
      return { ok: false };
    }

    return {
      ok: true,
      organizationId,
      identityUserId,
      projectName: project.name,
      targetConfig: (project.targetConfig ?? {}) as Record<string, unknown>
    };
  }

  async handle(context: AuthenticatedRouteContext): Promise<boolean> {
    const setupProjectId = projectSubRoute(context.pathname, "runtime-setup");
    if (setupProjectId && context.method === "GET") {
      const auth = await this.authorizeProject(context, setupProjectId, "project:read");
      if (!auth.ok) return true;
      const [setup, connectorList] = await Promise.all([
        this.prisma.projectRuntimeSetup.findFirst({
          where: { tenantId: context.identity!.tenantId, organizationId: auth.organizationId, projectId: setupProjectId }
        }),
        this.connectors.listConnectors(context.identity!.tenantId, auth.organizationId, setupProjectId)
      ]);
      context.sendJson(200, {
        setup: setup
          ? {
              deploymentEnvironment: setup.deploymentEnvironment,
              connectionMode: setup.connectionMode,
              monitoringStatus: setup.monitoringStatus,
              lastConnectionTests: ((setup.lastConnectionTestsJson ?? {}) as unknown) as Record<string, TargetConnectionTestResult>,
              updatedAt: setup.updatedAt.toISOString()
            }
          : {
              deploymentEnvironment: "local_computer",
              connectionMode: "direct",
              monitoringStatus: "needs_monitoring",
              lastConnectionTests: {},
              updatedAt: null
            },
        connectors: connectorList
      });
      return true;
    }

    if (setupProjectId && context.method === "PUT") {
      const auth = await this.authorizeProject(context, setupProjectId, "project:update");
      if (!auth.ok) return true;
      let body: unknown;
      try { body = await context.parseJsonBody(); } catch { context.sendJson(400, { error: "Invalid JSON request body." }); return true; }
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const deploymentEnvironment = typeof b.deploymentEnvironment === "string" ? b.deploymentEnvironment : "";
      const connectionMode = typeof b.connectionMode === "string" ? b.connectionMode : "";
      const monitoringStatus = typeof b.monitoringStatus === "string" ? b.monitoringStatus : "";
      if (PRIVATE_CONNECTOR_UNAVAILABLE && connectionMode === "connector") {
        context.sendJson(503, { error: "Private runtime connector is experimental and unavailable pending security acceptance." });
        return true;
      }
      if (!VALID_ENVS.has(deploymentEnvironment) || !VALID_MODES.has(connectionMode) || !VALID_MONITORING.has(monitoringStatus)) {
        context.sendJson(400, { error: "Valid deploymentEnvironment, connectionMode, and monitoringStatus are required." });
        return true;
      }

      const saved = await this.prisma.projectRuntimeSetup.upsert({
        where: {
          tenantId_organizationId_projectId: {
            tenantId: context.identity!.tenantId,
            organizationId: auth.organizationId,
            projectId: setupProjectId
          }
        },
        create: {
          id: randomUUID(),
          tenantId: context.identity!.tenantId,
          organizationId: auth.organizationId,
          projectId: setupProjectId,
          deploymentEnvironment,
          connectionMode,
          monitoringStatus,
          updatedByIdentityUserId: auth.identityUserId
        },
        update: {
          deploymentEnvironment,
          connectionMode,
          monitoringStatus,
          updatedByIdentityUserId: auth.identityUserId
        }
      });

      context.sendJson(200, {
        setup: {
          deploymentEnvironment: saved.deploymentEnvironment,
          connectionMode: saved.connectionMode,
          monitoringStatus: saved.monitoringStatus,
          lastConnectionTests: ((saved.lastConnectionTestsJson ?? {}) as unknown) as Record<string, TargetConnectionTestResult>,
          updatedAt: saved.updatedAt.toISOString()
        }
      });
      return true;
    }

    const testProjectId = projectSubRoute(context.pathname, "runtime-setup/test-connection");
    if (testProjectId && context.method === "POST") {
      const auth = await this.authorizeProject(context, testProjectId, "project:update");
      if (!auth.ok) return true;
      let body: unknown = {};
      try { body = await context.parseJsonBody(); } catch { /* empty body allowed */ }
      const overrides = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const cfg = {
        prometheusBaseUrl: typeof overrides.prometheusBaseUrl === "string" ? overrides.prometheusBaseUrl : (typeof auth.targetConfig.prometheusBaseUrl === "string" ? auth.targetConfig.prometheusBaseUrl : undefined),
        healthBaseUrl: typeof overrides.healthBaseUrl === "string" ? overrides.healthBaseUrl : (typeof auth.targetConfig.healthBaseUrl === "string" ? auth.targetConfig.healthBaseUrl : undefined),
        serviceHealthUrls: (overrides.serviceHealthUrls && typeof overrides.serviceHealthUrls === "object" ? overrides.serviceHealthUrls : auth.targetConfig.serviceHealthUrls) as Record<string, string> | undefined,
        traceBackendUrl: typeof overrides.traceBackendUrl === "string" ? overrides.traceBackendUrl : (typeof auth.targetConfig.traceBackendUrl === "string" ? auth.targetConfig.traceBackendUrl : undefined),
        logBackendUrl: typeof overrides.logBackendUrl === "string" ? overrides.logBackendUrl : (typeof auth.targetConfig.logBackendUrl === "string" ? auth.targetConfig.logBackendUrl : undefined),
        alertBackendUrl: typeof overrides.alertBackendUrl === "string" ? overrides.alertBackendUrl : (typeof auth.targetConfig.alertBackendUrl === "string" ? auth.targetConfig.alertBackendUrl : undefined)
      };

      const results = await testDirectTelemetryConnections(cfg, {
        policy: this.networkPolicy,
        ...this.testConnectionOptions
      });

      await this.prisma.projectRuntimeSetup.upsert({
        where: {
          tenantId_organizationId_projectId: {
            tenantId: context.identity!.tenantId,
            organizationId: auth.organizationId,
            projectId: testProjectId
          }
        },
        create: {
          id: randomUUID(),
          tenantId: context.identity!.tenantId,
          organizationId: auth.organizationId,
          projectId: testProjectId,
          deploymentEnvironment: "local_computer",
          connectionMode: "direct",
          monitoringStatus: "needs_monitoring",
          lastConnectionTestsJson: results as unknown as Prisma.InputJsonValue,
          updatedByIdentityUserId: auth.identityUserId
        },
        update: {
          lastConnectionTestsJson: results as unknown as Prisma.InputJsonValue,
          updatedByIdentityUserId: auth.identityUserId
        }
      });

      context.sendJson(200, { results });
      return true;
    }

    const artifactsProjectId = projectSubRoute(context.pathname, "runtime-setup/artifacts");
    if (artifactsProjectId && context.method === "POST") {
      const auth = await this.authorizeProject(context, artifactsProjectId, "project:read");
      if (!auth.ok) return true;
      const snapshot = await this.prisma.projectDiscoverySnapshot.findFirst({
        where: { tenantId: context.identity!.tenantId, organizationId: auth.organizationId, projectId: artifactsProjectId },
        select: { snapshotJson: true }
      });
      const snapObj = (snapshot?.snapshotJson ?? {}) as { services?: EnrichedDiscoveredService[] };
      const services = Array.isArray(snapObj.services) ? snapObj.services : [];
      const bundle = generateMonitoringArtifacts({
        projectName: auth.projectName,
        services
      });
      context.sendJson(200, bundle);
      return true;
    }

    const enrollProjectId = projectSubRoute(context.pathname, "connectors/enroll");
    if (enrollProjectId && context.method === "POST") {
      if (PRIVATE_CONNECTOR_UNAVAILABLE) {
        context.sendJson(503, { error: "Private runtime connector is experimental and unavailable pending security acceptance." });
        return true;
      }
      const auth = await this.authorizeProject(context, enrollProjectId, "project:update");
      if (!auth.ok) return true;
      let body: unknown;
      try { body = await context.parseJsonBody(); } catch { context.sendJson(400, { error: "Invalid JSON request body." }); return true; }
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const name = typeof b.name === "string" ? b.name : "";
      const environment = typeof b.environment === "string" && VALID_ENVS.has(b.environment) ? b.environment : "local_computer";
      const rawTargets = Array.isArray(b.approvedTargets) ? b.approvedTargets.filter((v): v is string => typeof v === "string") : [];
      const approvedTargets: string[] = [];
      for (const t of rawTargets) {
        const check = validateTelemetryUrl(t, this.networkPolicy, { rejectCredentials: true, rejectSensitiveQueryParams: true });
        if (!check.valid || !check.sanitizedUrl) {
          context.sendJson(400, { error: `Approved target rejected by network policy: ${check.reason ?? "invalid URL"}` });
          return true;
        }
        approvedTargets.push(new URL(check.sanitizedUrl).origin);
      }

      try {
        const enrolled = await this.connectors.enrollConnector({
          tenantId: context.identity!.tenantId,
          organizationId: auth.organizationId,
          projectId: enrollProjectId,
          actorUserId: auth.identityUserId,
          name,
          environment,
          approvedTargets
        });
        context.sendJson(201, enrolled);
      } catch (err) {
        if (err instanceof ConnectorServiceError) {
          context.sendJson(err.statusCode, { error: err.message });
          return true;
        }
        context.sendJson(500, { error: "Could not enroll private runtime connector." });
      }
      return true;
    }

    const connAction = connectorActionRoute(context.pathname);
    if (connAction && context.method === "POST") {
      if (PRIVATE_CONNECTOR_UNAVAILABLE && connAction.action === "rotate") {
        context.sendJson(503, { error: "Private runtime connector is experimental and unavailable pending security acceptance." });
        return true;
      }
      const auth = await this.authorizeProject(context, connAction.projectId, "project:update");
      if (!auth.ok) return true;
      try {
        if (connAction.action === "rotate") {
          const rotated = await this.connectors.rotateCredential({
            tenantId: context.identity!.tenantId,
            organizationId: auth.organizationId,
            projectId: connAction.projectId,
            connectorId: connAction.connectorId,
            actorUserId: auth.identityUserId
          });
          context.sendJson(200, rotated);
        } else {
          const revoked = await this.connectors.revokeConnector({
            tenantId: context.identity!.tenantId,
            organizationId: auth.organizationId,
            projectId: connAction.projectId,
            connectorId: connAction.connectorId,
            actorUserId: auth.identityUserId
          });
          context.sendJson(200, { connector: revoked });
        }
      } catch (err) {
        if (err instanceof ConnectorServiceError) {
          context.sendJson(err.statusCode, { error: err.message });
          return true;
        }
        context.sendJson(500, { error: "Could not update connector state." });
      }
      return true;
    }

    return false;
  }
}

export class PublicConnectorApiRoutes implements PublicRouteExtension {
  constructor(private readonly connectors: RuntimeConnectorService) {}

  async handle(context: PublicRouteContext): Promise<boolean> {
    if (context.pathname === "/api/v1/connectors/register" || context.pathname === "/api/v1/connectors/poll" ||
        /^\/api\/v1\/connectors\/jobs\/[^/]+\/result$/.test(context.pathname)) {
      context.sendJson(503, { error: "Private runtime connector is experimental and unavailable pending security acceptance." });
      return true;
    }
    if (context.pathname === "/api/v1/connectors/register" && context.method === "POST") {
      let body: unknown;
      try { body = await context.parseJsonBody(); } catch { context.sendJson(400, { error: "Invalid JSON request body." }); return true; }
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      try {
        const registered = await this.connectors.registerWithEnrollmentToken({
          enrollmentToken: typeof b.enrollmentToken === "string" ? b.enrollmentToken : "",
          connectorVersion: typeof b.version === "string" ? b.version : undefined
        });
        context.sendJson(200, registered);
      } catch (err) {
        if (err instanceof ConnectorServiceError) {
          context.sendJson(err.statusCode, { error: err.message });
          return true;
        }
        context.sendJson(500, { error: "Connector registration failed." });
      }
      return true;
    }

    if (context.pathname === "/api/v1/connectors/poll" && context.method === "POST") {
      const token = bearerFromHeader(context.req.headers.authorization);
      let body: unknown = {};
      try { body = await context.parseJsonBody(); } catch { /* empty body allowed */ }
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      try {
        const res = await this.connectors.pollNextJob({
          bearerToken: token,
          connectorVersion: typeof b.version === "string" ? b.version : undefined
        });
        context.sendJson(200, res);
      } catch (err) {
        if (err instanceof ConnectorServiceError) {
          context.sendJson(err.statusCode, { error: err.message });
          return true;
        }
        context.sendJson(500, { error: "Connector poll failed." });
      }
      return true;
    }

    const resultMatch = context.pathname.match(/^\/api\/v1\/connectors\/jobs\/([^/]+)\/result$/);
    if (resultMatch && context.method === "POST") {
      const token = bearerFromHeader(context.req.headers.authorization);
      let body: unknown;
      try { body = await context.parseJsonBody(); } catch { context.sendJson(400, { error: "Invalid JSON request body." }); return true; }
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const leaseToken = typeof b.leaseToken === "string" ? b.leaseToken : "";
      const resultStatus = b.resultStatus === "ok" || b.resultStatus === "error" || b.resultStatus === "policy_blocked"
        ? b.resultStatus
        : "error";
      try {
        const res = await this.connectors.submitJobResult({
          bearerToken: token,
          jobId: decodeURIComponent(resultMatch[1]!),
          leaseToken,
          resultStatus,
          resultPayload: b.resultPayload
        });
        context.sendJson(200, res);
      } catch (err) {
        if (err instanceof ConnectorServiceError) {
          context.sendJson(err.statusCode, { error: err.message });
          return true;
        }
        context.sendJson(500, { error: "Connector result submission failed." });
      }
      return true;
    }

    return false;
  }
}
