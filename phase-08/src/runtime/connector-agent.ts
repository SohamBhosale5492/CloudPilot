import {
  inspectExpectedObservabilityRequirement,
  type InspectorConfiguration,
  type InspectorEvidence
} from "../../../phase-01/demo-service/src/inspectors.js";
import type { ExpectedRequirement } from "../../../phase-01/demo-service/src/expected-observability.js";
import {
  createGuardedTelemetryFetch,
  resolveTelemetryNetworkPolicyFromEnv,
  validateTelemetryUrl,
  type TelemetryNetworkPolicy
} from "../../../phase-01/demo-service/src/telemetry-network-policy.js";
import type { ConnectorOperationType } from "./connector-service.js";

const BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata",
  "100.100.100.200",
  "fd00:ec2::254"
]);

export interface ConnectorAgentConfig {
  serverBaseUrl: string;
  connectorToken: string;
  approvedOrigins: string[];
  allowLocalPrivateTargets?: boolean;
  version?: string;
  fetchImpl?: typeof fetch;
  controlFetchImpl?: typeof fetch;
}

export function isOriginAllowlisted(rawUrl: string | undefined, approvedOrigins: readonly string[]): boolean {
  if (!rawUrl || !rawUrl.trim()) return true;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (BLOCKED_METADATA_HOSTS.has(host)) return false;
  if (parsed.username || parsed.password) return false;
  return approvedOrigins.some((origin) => {
    try {
      const o = new URL(origin);
      return o.origin.toLowerCase() === parsed.origin.toLowerCase();
    } catch {
      return false;
    }
  });
}

export async function executeConnectorOperation(input: {
  operationType: ConnectorOperationType;
  requestPayload: Record<string, unknown>;
  approvedOrigins: readonly string[];
  allowLocalPrivateTargets?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<{ resultStatus: "ok" | "error" | "policy_blocked"; resultPayload: InspectorEvidence | { error: string } }> {
  const req = input.requestPayload.requirement as ExpectedRequirement | undefined;
  const cfg = input.requestPayload.config as Record<string, unknown> | undefined;
  if (!req || !cfg) {
    return { resultStatus: "error", resultPayload: { error: "Malformed connector job payload." } };
  }

  const candidateUrls = [
    cfg.prometheusBaseUrl,
    cfg.healthBaseUrl,
    cfg.traceBackendUrl,
    cfg.logBackendUrl,
    cfg.alertBackendUrl
  ].filter((u): u is string => typeof u === "string" && u.length > 0);

  const policy: TelemetryNetworkPolicy = input.allowLocalPrivateTargets
    ? resolveTelemetryNetworkPolicyFromEnv({
        CLOUDPILOT_TELEMETRY_NETWORK_MODE: "trusted_local_development",
        CLOUDPILOT_TELEMETRY_ALLOWED_LOCAL_TARGETS: input.approvedOrigins.join(",")
      })
    : {
        mode: "hosted_saas",
        allowedLocalOrigins: new Set(),
        allowedPrivateOrigins: new Set(),
        allowedPrivateCidrs: [],
        allowedPublicPorts: new Set([443])
      };

  for (const url of candidateUrls) {
    if (!isOriginAllowlisted(url, input.approvedOrigins)) {
      return {
        resultStatus: "policy_blocked",
        resultPayload: {
          signal: req.signal,
          requirementId: req.id,
          collectedAt: new Date().toISOString(),
          available: false,
          complete: false,
          provenance: { adapter: "connector-agent", target: "<rejected-target>" },
          diagnostics: [{ code: "TARGET_INVALID", severity: "warning", message: "Target origin is not in connector local operator allowlist." }]
        }
      };
    }
    const check = validateTelemetryUrl(url, policy, { rejectCredentials: true, rejectSensitiveQueryParams: true });
    if (!check.valid) {
      return {
        resultStatus: "policy_blocked",
        resultPayload: {
          signal: req.signal,
          requirementId: req.id,
          collectedAt: new Date().toISOString(),
          available: false,
          complete: false,
          provenance: { adapter: "connector-agent", target: "<rejected-target>" },
          diagnostics: [{ code: "TARGET_INVALID", severity: "warning", message: check.reason ?? "Target rejected by connector network policy." }]
        }
      };
    }
  }

  const guardedFetch = input.fetchImpl ?? createGuardedTelemetryFetch(policy, { timeoutMs: 6000 });
  const inspectorConfig: InspectorConfiguration = {
    prometheusBaseUrl: typeof cfg.prometheusBaseUrl === "string" ? cfg.prometheusBaseUrl : undefined,
    healthBaseUrl: typeof cfg.healthBaseUrl === "string" ? cfg.healthBaseUrl : undefined,
    traceBackendUrl: typeof cfg.traceBackendUrl === "string" ? cfg.traceBackendUrl : undefined,
    logBackendUrl: typeof cfg.logBackendUrl === "string" ? cfg.logBackendUrl : undefined,
    logServiceLabel: typeof cfg.logServiceLabel === "string" ? cfg.logServiceLabel : undefined,
    logServiceName: typeof cfg.logServiceName === "string" ? cfg.logServiceName : undefined,
    alertBackendUrl: typeof cfg.alertBackendUrl === "string" ? cfg.alertBackendUrl : undefined,
    collectionWindowSeconds: typeof cfg.collectionWindowSeconds === "number" ? cfg.collectionWindowSeconds : 300,
    metricConfigs: (cfg.metricConfigs ?? {}) as InspectorConfiguration["metricConfigs"],
    fetchImpl: guardedFetch,
    telemetryNetworkPolicy: policy
  };

  try {
    const evidence = await inspectExpectedObservabilityRequirement(req, inspectorConfig);
    return { resultStatus: "ok", resultPayload: evidence };
  } catch {
    return {
      resultStatus: "error",
      resultPayload: {
        signal: req.signal,
        requirementId: req.id,
        collectedAt: new Date().toISOString(),
        available: false,
        complete: false,
        provenance: { adapter: "connector-agent", target: "<inspection-target>" },
        diagnostics: [{ code: "STATUS_ERROR", severity: "warning", message: "Connector target inspection failed." }]
      }
    };
  }
}

export async function runConnectorPollOnce(config: ConnectorAgentConfig): Promise<{ processedJobId: string | null }> {
  const fetcher = config.controlFetchImpl ?? config.fetchImpl ?? fetch;
  const base = config.serverBaseUrl.replace(/\/+$/, "");
  const pollRes = await fetcher(`${base}/api/v1/connectors/poll`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.connectorToken}`
    },
    body: JSON.stringify({ version: config.version ?? "cloudpilot-connector/1.0.0" })
  });
  if (!pollRes.ok) {
    throw new Error(`Connector poll failed with HTTP ${pollRes.status}`);
  }
  const body = await pollRes.json() as {
    job: {
      id: string;
      operationType: ConnectorOperationType;
      requestPayload: Record<string, unknown>;
      leaseToken: string;
    } | null;
  };
  if (!body.job) return { processedJobId: null };

  const execResult = await executeConnectorOperation({
    operationType: body.job.operationType,
    requestPayload: body.job.requestPayload,
    approvedOrigins: config.approvedOrigins,
    allowLocalPrivateTargets: config.allowLocalPrivateTargets,
    fetchImpl: config.fetchImpl
  });

  const submitRes = await fetcher(`${base}/api/v1/connectors/jobs/${encodeURIComponent(body.job.id)}/result`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.connectorToken}`
    },
    body: JSON.stringify({
      leaseToken: body.job.leaseToken,
      resultStatus: execResult.resultStatus,
      resultPayload: execResult.resultPayload
    })
  });
  if (!submitRes.ok) {
    throw new Error(`Connector result submission failed with HTTP ${submitRes.status}`);
  }
  return { processedJobId: body.job.id };
}
