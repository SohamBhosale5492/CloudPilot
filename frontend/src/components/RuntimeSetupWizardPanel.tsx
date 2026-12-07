import { useEffect, useRef, useState } from "react";
import { useApi } from "../api/ApiProvider";
import { getErrorMessage } from "../api/client";
import type { ProjectTargetConfig } from "../types/api";
import type { GitHubOnboardingDiscoveryResult } from "../types/architecture";
import { normalizeDiscoveredLocalUrl } from "../utils/format";
import type {
  ConnectionTestStatus,
  DeploymentEnvironment,
  MonitoringArtifactBundle,
  MonitoringSetupStatus,
  RuntimeConnectionMode,
  RuntimeConnectorSummary,
  TargetConnectionTestResult
} from "../types/runtime";

interface Props {
  projectId: string;
  existingTargetConfig: unknown;
  existingExpectedModel: unknown;
  canUpdate: boolean;
  onSaved(): void;
  onStartScan?(): void;
}

const ENV_OPTIONS: Array<{ value: DeploymentEnvironment; label: string; hint: string }> = [
  { value: "local_computer", label: "Local computer", hint: "Running directly on your laptop or workstation" },
  { value: "docker", label: "Docker", hint: "Running in Docker / Docker Compose containers" },
  { value: "kubernetes", label: "Kubernetes", hint: "Running in a Kubernetes cluster" },
  { value: "aws", label: "AWS", hint: "Running on AWS (ECS, EKS, EC2) — no AWS credentials required" },
  { value: "gcp", label: "Google Cloud", hint: "Running on GCP (Cloud Run, GKE, GCE) — no GCP credentials required" },
  { value: "azure", label: "Microsoft Azure", hint: "Running on Azure (AKS, ACA, App Service) — no Azure credentials required" },
  { value: "other_cloud", label: "Other cloud provider", hint: "DigitalOcean, Render, Fly.io, Railway, etc." },
  { value: "private_vm", label: "Private VM or on-premises server", hint: "Behind a firewall or private network" },
  { value: "not_deployed", label: "Not deployed yet", hint: "Preparing instrumentation and monitoring before deployment" }
];

function connectionStatusBadge(status: ConnectionTestStatus): { label: string; className: string } {
  if (status === "runtime_verified") return { label: "Runtime verified", className: "text-bg-success" };
  if (status === "connection_successful") return { label: "Connection successful", className: "text-bg-info" };
  if (status === "connected_no_recent_telemetry") return { label: "Connected · no recent telemetry", className: "text-bg-warning" };
  if (status === "authentication_required") return { label: "Authentication required", className: "text-bg-warning" };
  if (status === "network_policy_blocked") return { label: "Network policy blocked", className: "text-bg-danger" };
  if (status === "unreachable" || status === "unexpected_response") return { label: status === "unreachable" ? "Unreachable" : "Unexpected response", className: "text-bg-danger" };
  return { label: "Not configured", className: "text-bg-secondary" };
}

function asTargetConfig(value: unknown): ProjectTargetConfig {
  return value && typeof value === "object" && !Array.isArray(value) ? value as ProjectTargetConfig : {};
}

export function RuntimeSetupWizardPanel({ projectId, existingTargetConfig, existingExpectedModel, canUpdate, onSaved, onStartScan }: Props) {
  const api = useApi();
  const targetCfg = asTargetConfig(existingTargetConfig);
  const [environment, setEnvironment] = useState<DeploymentEnvironment>("local_computer");
  const [connectionMode, setConnectionMode] = useState<RuntimeConnectionMode>("direct");
  const [monitoringStatus, setMonitoringStatus] = useState<MonitoringSetupStatus>("needs_monitoring");
  const [connectionTests, setConnectionTests] = useState<Record<string, TargetConnectionTestResult>>({});
  const [connectors, setConnectors] = useState<RuntimeConnectorSummary[]>([]);
  const [discovery, setDiscovery] = useState<GitHubOnboardingDiscoveryResult | null>(null);

  const [prometheusUrl, setPrometheusUrl] = useState(targetCfg.prometheusBaseUrl ?? "");
  const [healthUrl, setHealthUrl] = useState(targetCfg.healthBaseUrl ?? "");
  const [serviceHealthUrls, setServiceHealthUrls] = useState<Record<string, string>>(targetCfg.serviceHealthUrls ?? {});
  const [traceUrl, setTraceUrl] = useState(targetCfg.traceBackendUrl ?? "");
  const [logUrl, setLogUrl] = useState(targetCfg.logBackendUrl ?? "");
  const [logLabel, setLogLabel] = useState(targetCfg.logServiceLabel ?? "service");
  const [alertUrl, setAlertUrl] = useState(targetCfg.alertBackendUrl ?? "");

  const [connectorName, setConnectorName] = useState("local-runtime-connector");
  const [approvedTargetsInput, setApprovedTargetsInput] = useState("http://127.0.0.1:9090");
  const [issuedSecret, setIssuedSecret] = useState<{ kind: "enrollment" | "credential"; value: string; expiresAt?: string } | null>(null);

  const [artifacts, setArtifacts] = useState<MonitoringArtifactBundle | null>(null);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const dirtyFieldsRef = useRef<Set<string>>(new Set());

  const discoveredSuggested = discovery?.suggestedTargetConfig;
  const discoveredServiceHealthMap: Record<string, string> = {};
  for (const [svcName, svcUrl] of Object.entries(discoveredSuggested?.serviceHealthUrls ?? {})) {
    const normalized = normalizeDiscoveredLocalUrl(svcUrl);
    if (normalized) discoveredServiceHealthMap[svcName] = normalized;
  }
  for (const svc of (discovery?.services ?? []).filter((s) => s.role === "application")) {
    if (discoveredServiceHealthMap[svc.name]) continue;
    const hostPort = svc.portBindings?.find((b) => typeof b.publishedPort === "number")?.publishedPort;
    if (hostPort) discoveredServiceHealthMap[svc.name] = `http://127.0.0.1:${hostPort}`;
  }
  const modelRequirements = existingExpectedModel && typeof existingExpectedModel === "object"
    && Array.isArray((existingExpectedModel as { requirements?: unknown[] }).requirements)
    ? (existingExpectedModel as { requirements: Array<{ signal?: string; serviceName?: string; endpoint?: string }> }).requirements
    : [];
  const selectedHealthService = (
    modelRequirements.find((r) => r.signal === "health" && r.endpoint === "/ready" && typeof r.serviceName === "string") ??
    modelRequirements.find((r) => r.signal === "health" && typeof r.serviceName === "string")
  )?.serviceName;
  const suggestedHealthUrl = (selectedHealthService ? discoveredServiceHealthMap[selectedHealthService] : undefined)
    || normalizeDiscoveredLocalUrl(discoveredSuggested?.healthBaseUrl);
  const suggestedPromUrl = normalizeDiscoveredLocalUrl(discoveredSuggested?.prometheusBaseUrl);
  const suggestedLokiUrl = normalizeDiscoveredLocalUrl(discoveredSuggested?.logBackendUrl);
  const suggestedTraceUrl = normalizeDiscoveredLocalUrl(discoveredSuggested?.traceBackendUrl);
  const suggestedAlertUrl = normalizeDiscoveredLocalUrl(discoveredSuggested?.alertBackendUrl) || suggestedPromUrl;

  useEffect(() => {
    setPrometheusUrl(targetCfg.prometheusBaseUrl ?? "");
    setHealthUrl(targetCfg.healthBaseUrl ?? "");
    setServiceHealthUrls(targetCfg.serviceHealthUrls ?? {});
    setTraceUrl(targetCfg.traceBackendUrl ?? "");
    setLogUrl(targetCfg.logBackendUrl ?? "");
    setLogLabel(targetCfg.logServiceLabel ?? "service");
    setAlertUrl(targetCfg.alertBackendUrl ?? "");
  }, [existingTargetConfig]);

  useEffect(() => {
    if (!discovery) return;
    const dirty = dirtyFieldsRef.current;
    if (!targetCfg.prometheusBaseUrl && !dirty.has("prometheus") && suggestedPromUrl) {
      setPrometheusUrl((prev) => prev.trim() ? prev : suggestedPromUrl);
    }
    if (!targetCfg.healthBaseUrl && !dirty.has("health") && suggestedHealthUrl) {
      setHealthUrl((prev) => prev.trim() ? prev : suggestedHealthUrl);
    }
    if (!targetCfg.traceBackendUrl && !dirty.has("trace") && suggestedTraceUrl) {
      setTraceUrl((prev) => prev.trim() ? prev : suggestedTraceUrl);
    }
    if (!targetCfg.logBackendUrl && !dirty.has("log") && suggestedLokiUrl) {
      setLogUrl((prev) => prev.trim() ? prev : suggestedLokiUrl);
    }
    if (!targetCfg.alertBackendUrl && !dirty.has("alert") && suggestedAlertUrl) {
      setAlertUrl((prev) => prev.trim() ? prev : suggestedAlertUrl);
    }
    if (!targetCfg.logServiceLabel && !dirty.has("logLabel") && discoveredSuggested?.logServiceLabel) {
      setLogLabel(discoveredSuggested.logServiceLabel);
    }
    if ((!targetCfg.serviceHealthUrls || Object.keys(targetCfg.serviceHealthUrls).length === 0) &&
        !dirty.has("serviceHealth") && Object.keys(discoveredServiceHealthMap).length > 0) {
      setServiceHealthUrls((prev) => Object.keys(prev).length > 0 ? prev : discoveredServiceHealthMap);
    }
  }, [discovery, existingTargetConfig]);

  useEffect(() => {
    if (typeof api.getProjectRuntimeSetup !== "function") return;
    let active = true;
    void api.getProjectRuntimeSetup(projectId)
      .then((res) => {
        if (!active) return;
        setEnvironment(res.setup.deploymentEnvironment);
        setConnectionMode(res.setup.connectionMode);
        setMonitoringStatus(res.setup.monitoringStatus);
        setConnectionTests(res.setup.lastConnectionTests ?? {});
        setConnectors(res.connectors ?? []);
      })
      .catch(() => { /* Non-fatal if runtime-setup API is mocked out in legacy unit tests */ });

    if (typeof api.getLatestProjectDiscovery === "function") {
      void api.getLatestProjectDiscovery(projectId)
        .then((res) => {
          if (active && res.snapshot) setDiscovery(res.snapshot);
        })
        .catch(() => {});
    }
    return () => { active = false; };
  }, [api, projectId]);

  async function saveWizardState() {
    if (typeof api.saveProjectRuntimeSetup !== "function") return;
    setBusy(true); setError(null); setMessage(null);
    try {
      await api.saveProjectRuntimeSetup(projectId, {
        deploymentEnvironment: environment,
        connectionMode,
        monitoringStatus
      });
      setMessage("Saved runtime deployment and connection preferences.");
    } catch (cause) {
      setError(getErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  async function saveTargetsAndTest() {
    if (typeof api.testProjectRuntimeConnections !== "function") return;
    setTesting(true); setError(null); setMessage(null);
    try {
      const cleanedServiceHealth: Record<string, string> = {};
      for (const [svcName, svcUrl] of Object.entries(serviceHealthUrls)) {
        const trimmed = svcUrl.trim();
        if (trimmed) cleanedServiceHealth[svcName] = trimmed;
      }
      const nextTarget: ProjectTargetConfig = {
        ...targetCfg,
        ...(prometheusUrl.trim() ? { prometheusBaseUrl: prometheusUrl.trim() } : {}),
        ...(healthUrl.trim() ? { healthBaseUrl: healthUrl.trim() } : {}),
        ...(Object.keys(cleanedServiceHealth).length > 0 ? { serviceHealthUrls: cleanedServiceHealth } : {}),
        ...(traceUrl.trim() ? { traceBackendUrl: traceUrl.trim() } : {}),
        ...(logUrl.trim() ? { logBackendUrl: logUrl.trim() } : {}),
        ...(logLabel.trim() ? { logServiceLabel: logLabel.trim() } : {}),
        ...(alertUrl.trim() ? { alertBackendUrl: alertUrl.trim() } : {})
      };
      if (Object.keys(cleanedServiceHealth).length === 0) {
        delete nextTarget.serviceHealthUrls;
      }
      if (canUpdate && (
        nextTarget.prometheusBaseUrl || nextTarget.healthBaseUrl || nextTarget.serviceHealthUrls ||
        nextTarget.traceBackendUrl || nextTarget.logBackendUrl || nextTarget.alertBackendUrl
      )) {
        await api.saveProjectTargetConfig(projectId, nextTarget);
        onSaved();
      }
      const res = await api.testProjectRuntimeConnections(projectId, nextTarget);
      setConnectionTests(res.results);
      setMessage("Completed telemetry connection tests. Note: HTTP connectivity does not replace a full runtime scan.");
    } catch (cause) {
      setError(getErrorMessage(cause));
    } finally {
      setTesting(false);
    }
  }

  async function enrollConnector() {
    if (typeof api.enrollProjectConnector !== "function") return;
    setBusy(true); setError(null); setMessage(null); setIssuedSecret(null);
    try {
      const targets = approvedTargetsInput.split(",").map((s) => s.trim()).filter(Boolean);
      const res = await api.enrollProjectConnector(projectId, {
        name: connectorName.trim() || "local-runtime-connector",
        environment,
        approvedTargets: targets
      });
      setConnectors((prev) => [res.connector, ...prev]);
      setIssuedSecret({ kind: "enrollment", value: res.enrollmentToken, expiresAt: res.expiresAt });
      setMessage("Connector enrolled. Copy the single-use enrollment token below — it will not be shown again.");
    } catch (cause) {
      setError(getErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  async function rotateConnector(connectorId: string) {
    if (typeof api.rotateProjectConnector !== "function") return;
    setBusy(true); setError(null); setMessage(null);
    try {
      const res = await api.rotateProjectConnector(projectId, connectorId);
      setConnectors((prev) => prev.map((c) => (c.id === connectorId ? res.connector : c)));
      setIssuedSecret({ kind: "credential", value: res.connectorToken });
      setMessage("Connector credential rotated. Update your running connector with the new token.");
    } catch (cause) {
      setError(getErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  async function revokeConnector(connectorId: string) {
    if (typeof api.revokeProjectConnector !== "function") return;
    setBusy(true); setError(null); setMessage(null);
    try {
      const res = await api.revokeProjectConnector(projectId, connectorId);
      setConnectors((prev) => prev.map((c) => (c.id === connectorId ? res.connector : c)));
      setMessage("Connector revoked and pending connector jobs expired.");
    } catch (cause) {
      setError(getErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  async function generateArtifacts() {
    if (typeof api.generateProjectMonitoringArtifacts !== "function") return;
    setGenerating(true); setError(null); setMessage(null);
    try {
      const bundle = await api.generateProjectMonitoringArtifacts(projectId);
      setArtifacts(bundle);
      setMessage(`Generated ${bundle.files.length} monitoring setup file(s) (${bundle.validatedYamlCount} validated YAML file(s)).`);
    } catch (cause) {
      setError(getErrorMessage(cause));
    } finally {
      setGenerating(false);
    }
  }

  const appServices = (discovery?.services ?? []).filter((s) => s.role === "application");
  const discoveredServicePorts = appServices
    .map((svc) => {
      const hostPort = svc.portBindings?.find((b) => typeof b.publishedPort === "number")?.publishedPort;
      return hostPort ? { name: svc.name, port: hostPort, url: `http://127.0.0.1:${hostPort}` } : null;
    })
    .filter((entry): entry is { name: string; port: number; url: string } => entry !== null);
  const singleDiscoveredHealthPlaceholder =
    discoveredServicePorts.length === 1 && discoveredServicePorts[0]
      ? discoveredServicePorts[0].url
      : "e.g. http://127.0.0.1:<port>";
  const hasExpectedModel = Boolean(
    existingExpectedModel &&
    typeof existingExpectedModel === "object" &&
    Array.isArray((existingExpectedModel as { requirements?: unknown[] }).requirements) &&
    ((existingExpectedModel as { requirements?: unknown[] }).requirements?.length ?? 0) > 0
  );

  return (
    <section className="surface-panel mb-4" aria-labelledby="runtime-setup-heading">
      <div className="section-heading d-flex justify-content-between align-items-start gap-2 flex-wrap">
        <div>
          <h2 id="runtime-setup-heading">Guided runtime connection &amp; observability setup</h2>
          <p>
            Connect your running application, test telemetry endpoints, or generate monitoring setup files. Private connectors are experimental and unavailable pending security acceptance.
          </p>
        </div>
        {hasExpectedModel && onStartScan && (
          <button type="button" className="btn btn-sm btn-outline-primary" onClick={onStartScan}>
            Run live scan
          </button>
        )}
      </div>

      {discovery?.status === "unsupported" && (
        <div className="alert alert-secondary" role="status">
          This repository does not currently declare supported application services. Add application manifests or Node.js/Express code before configuring runtime telemetry.
        </div>
      )}

      {error && <div className="alert alert-danger" role="alert">{error}</div>}
      {message && <div className="alert alert-info" role="status">{message}</div>}

      <div className="row g-3 mb-3">
        <div className="col-md-4">
          <div className="border rounded p-3 h-100 bg-light">
            <label className="form-label fw-semibold" htmlFor="runtime-env-select">Step A — Deployment environment</label>
            <select
              id="runtime-env-select"
              className="form-select form-select-sm mb-2"
              value={environment}
              disabled={!canUpdate || busy}
              onChange={(e) => setEnvironment(e.target.value as DeploymentEnvironment)}
            >
              {ENV_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
            <p className="small text-muted mb-0">
              {ENV_OPTIONS.find((o) => o.value === environment)?.hint}. CloudPilot authentication stays independent and never asks for cloud IAM keys.
            </p>
          </div>
        </div>

        <div className="col-md-4">
          <div className="border rounded p-3 h-100 bg-light">
            <label className="form-label fw-semibold" htmlFor="runtime-mode-select">Step B — Connection method</label>
            <select
              id="runtime-mode-select"
              className="form-select form-select-sm mb-2"
              value={connectionMode}
              disabled={!canUpdate || busy}
              onChange={(e) => setConnectionMode(e.target.value as RuntimeConnectionMode)}
            >
              <option value="direct">Direct policy-approved endpoints</option>
              <option value="connector" disabled>Private connector — experimental and unavailable</option>
            </select>
            <p className="small text-muted mb-0">
              Note: <code>localhost</code> refers to the host/container executing the check, not automatically your browser machine. Repository access never implies runtime access.
            </p>
          </div>
        </div>

        <div className="col-md-4">
          <div className="border rounded p-3 h-100 bg-light">
            <label className="form-label fw-semibold" htmlFor="runtime-monitoring-select">Step C — Monitoring infrastructure</label>
            <select
              id="runtime-monitoring-select"
              className="form-select form-select-sm mb-2"
              value={monitoringStatus}
              disabled={!canUpdate || busy}
              onChange={(e) => setMonitoringStatus(e.target.value as MonitoringSetupStatus)}
            >
              <option value="has_monitoring">Already have Prometheus / Loki / Jaeger</option>
              <option value="needs_monitoring">Need help setting up monitoring</option>
            </select>
            {canUpdate && (
              <button type="button" className="btn btn-sm btn-outline-primary" disabled={busy} onClick={() => void saveWizardState()}>
                {busy ? "Saving…" : "Save setup preferences"}
              </button>
            )}
          </div>
        </div>
      </div>

      {environment === "not_deployed" && (
        <div className="alert alert-warning mb-3" role="status">
          Your application is marked as <strong>Not deployed yet</strong>. Use the monitoring generator below to prepare configuration before deploying; live scans will report <code>unknown</code> until runtime targets are reachable.
        </div>
      )}

      {connectionMode === "direct" ? (
        <div className="draft-box mb-3">
          <h3 className="h6">Direct telemetry endpoints &amp; connection test</h3>
          {(() => {
            const renderSource = (savedVal: string | undefined, suggestedVal: string, testKey: string) => {
              const testStatus = connectionTests[testKey]?.status;
              if (savedVal && (testStatus === "runtime_verified" || testStatus === "connection_successful")) {
                return <span className="ms-1 text-success fw-normal">(Saved &amp; validated)</span>;
              }
              if (savedVal) return <span className="ms-1 text-muted fw-normal">(Saved)</span>;
              if (suggestedVal) return <span className="ms-1 text-primary fw-normal">(Discovered — unsaved)</span>;
              return null;
            };
            return (
              <div className="detail-grid mb-2">
                <div>
                  <label className="form-label small" htmlFor="wizard-health-url">Health base URL{renderSource(targetCfg.healthBaseUrl, suggestedHealthUrl, "health")}</label>
                  <input id="wizard-health-url" className="form-control form-control-sm" value={healthUrl} onChange={(e) => { dirtyFieldsRef.current.add("health"); setHealthUrl(e.target.value); }} placeholder={singleDiscoveredHealthPlaceholder} />
                </div>
                <div>
                  <label className="form-label small" htmlFor="wizard-prom-url">Prometheus base URL{renderSource(targetCfg.prometheusBaseUrl, suggestedPromUrl, "prometheus")}</label>
                  <input id="wizard-prom-url" className="form-control form-control-sm" value={prometheusUrl} onChange={(e) => { dirtyFieldsRef.current.add("prometheus"); setPrometheusUrl(e.target.value); }} placeholder="http://127.0.0.1:9090" />
                </div>
                <div>
                  <label className="form-label small" htmlFor="wizard-loki-url">Loki base URL{renderSource(targetCfg.logBackendUrl, suggestedLokiUrl, "loki")}</label>
                  <input id="wizard-loki-url" className="form-control form-control-sm" value={logUrl} onChange={(e) => { dirtyFieldsRef.current.add("loki"); setLogUrl(e.target.value); }} placeholder="http://127.0.0.1:3100" />
                </div>
                <div>
                  <label className="form-label small" htmlFor="wizard-log-label">Loki service label</label>
                  <input id="wizard-log-label" className="form-control form-control-sm" value={logLabel} onChange={(e) => { dirtyFieldsRef.current.add("logLabel"); setLogLabel(e.target.value); }} placeholder="service" />
                </div>
                <div>
                  <label className="form-label small" htmlFor="wizard-trace-url">Jaeger base URL{renderSource(targetCfg.traceBackendUrl, suggestedTraceUrl, "jaeger")}</label>
                  <input id="wizard-trace-url" className="form-control form-control-sm" value={traceUrl} onChange={(e) => { dirtyFieldsRef.current.add("trace"); setTraceUrl(e.target.value); }} placeholder="http://127.0.0.1:16686" />
                </div>
                <div>
                  <label className="form-label small" htmlFor="wizard-alert-url">Alert rules base URL (optional){renderSource(targetCfg.alertBackendUrl, suggestedAlertUrl, "alerts")}</label>
                  <input id="wizard-alert-url" className="form-control form-control-sm" value={alertUrl} onChange={(e) => { dirtyFieldsRef.current.add("alert"); setAlertUrl(e.target.value); }} placeholder="Defaults to Prometheus URL" />
                </div>
              </div>
            );
          })()}
          {environment === "local_computer" && discoveredServicePorts.length > 0 && (
            <div className="mb-2">
              <div className="small text-muted mb-1">
                {discoveredServicePorts.length === 1
                  ? "Discovered local application port (click to populate if Health base URL is blank):"
                  : "Multiple application ports discovered. Health base URL applies as a shared fallback; configure per-service health URLs below when services listen on separate ports."}
              </div>
              <div className="d-flex flex-wrap gap-1 mb-2">
                {discoveredServicePorts.map((entry) => (
                  <button
                    key={entry.name}
                    type="button"
                    className="btn btn-sm btn-outline-secondary"
                    disabled={!canUpdate}
                    onClick={() => {
                      if (discoveredServicePorts.length === 1) {
                        setHealthUrl((prev) => prev.trim() ? prev : entry.url);
                      } else {
                        setServiceHealthUrls((prev) => (prev[entry.name]?.trim() ? prev : { ...prev, [entry.name]: entry.url }));
                      }
                    }}
                  >
                    Use {entry.name} ({entry.url})
                  </button>
                ))}
              </div>
            </div>
          )}
          {appServices.length > 1 && (
            <details className="mb-2" open={Object.keys(serviceHealthUrls).length > 0}>
              <summary className="small fw-semibold">Per-service health URLs (optional — overrides shared Health base URL)</summary>
              <div className="detail-grid mt-2">
                {appServices.map((svc) => {
                  const portMatch = discoveredServicePorts.find((p) => p.name === svc.name);
                  const placeholder = environment === "local_computer" && portMatch ? portMatch.url : "Inherits Health base URL";
                  return (
                    <div key={svc.id}>
                      <label className="form-label small" htmlFor={`wizard-health-${svc.name}`}>{svc.name} health URL</label>
                      <input
                        id={`wizard-health-${svc.name}`}
                        className="form-control form-control-sm"
                        value={serviceHealthUrls[svc.name] ?? ""}
                        placeholder={placeholder}
                        disabled={!canUpdate}
                        onChange={(e) => setServiceHealthUrls((prev) => ({ ...prev, [svc.name]: e.target.value }))}
                      />
                    </div>
                  );
                })}
              </div>
            </details>
          )}
          {canUpdate && (
            <button type="button" className="btn btn-sm btn-primary" disabled={testing} onClick={() => void saveTargetsAndTest()}>
              {testing ? "Testing connections…" : "Save targets & test connections"}
            </button>
          )}
          {Object.keys(connectionTests).length > 0 && (
            <div className="mt-3 d-flex flex-column gap-1">
              <p className="small text-muted mb-1">
                Endpoint connectivity confirms CloudPilot can reach each configured target. Run a live scan to verify per-service metrics, logs, traces, health, and alerts.
              </p>
              {Object.values(connectionTests).map((item) => {
                const badge = connectionStatusBadge(item.status);
                return (
                  <div key={item.targetKey} className="small d-flex align-items-center justify-content-between border rounded px-2 py-1 bg-white">
                    <div>
                      <strong>{item.targetKey}</strong> ({item.signal}){item.url ? <> · <code>{item.url}</code></> : null}: {item.message}
                    </div>
                    <span className={`badge ${badge.className}`}>{badge.label}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="draft-box mb-3">
          <h3 className="h6">Private runtime connector management</h3>
          <p className="small text-muted">
            Enroll a project-scoped outbound polling connector with an explicit operator allowlist. Secrets are hashed server-side and shown only once upon issuance or rotation.
          </p>
          <div className="row g-2 mb-2">
            <div className="col-md-4">
              <label className="form-label small" htmlFor="conn-name">Connector name</label>
              <input id="conn-name" className="form-control form-control-sm" value={connectorName} onChange={(e) => setConnectorName(e.target.value)} />
            </div>
            <div className="col-md-8">
              <label className="form-label small" htmlFor="conn-allowlist">Approved target origins (comma-separated)</label>
              <input id="conn-allowlist" className="form-control form-control-sm" value={approvedTargetsInput} onChange={(e) => setApprovedTargetsInput(e.target.value)} />
            </div>
          </div>
          {canUpdate && (
            <button type="button" className="btn btn-sm btn-primary mb-2" disabled={busy} onClick={() => void enrollConnector()}>
              {busy ? "Enrolling…" : "Enroll private connector"}
            </button>
          )}
          {issuedSecret && (
            <div className="alert alert-warning small mt-2">
              <strong>{issuedSecret.kind === "enrollment" ? "Single-use enrollment token" : "New connector bearer token"} (copy now — shown once):</strong>
              <div className="mt-1"><code>{issuedSecret.value}</code></div>
              {issuedSecret.expiresAt && <div className="text-muted mt-1">Expires at: {new Date(issuedSecret.expiresAt).toLocaleString()}</div>}
            </div>
          )}
          {connectors.length > 0 && (
            <div className="mt-2 d-flex flex-column gap-2">
              {connectors.map((conn) => (
                <div key={conn.id} className="border rounded p-2 bg-white small d-flex justify-content-between align-items-center flex-wrap gap-2">
                  <div>
                    <strong>{conn.name}</strong> · <code>{conn.environment}</code>{" "}
                    <span className={`badge ${conn.status === "revoked" ? "text-bg-danger" : conn.online ? "text-bg-success" : "text-bg-secondary"}`}>
                      {conn.status === "revoked" ? "Revoked" : conn.status === "pending_enrollment" ? "Pending enrollment" : conn.online ? "Online" : "Offline"}
                    </span>
                    <div className="text-muted">
                      Approved targets: {conn.approvedTargets.join(", ") || "None"}
                      {conn.lastSeenAt ? ` · Last seen: ${new Date(conn.lastSeenAt).toLocaleString()}` : ""}
                      {conn.connectorVersion ? ` · v${conn.connectorVersion}` : ""}
                    </div>
                  </div>
                  {canUpdate && conn.status !== "revoked" && (
                    <div className="d-flex gap-1">
                      {conn.status === "active" && (
                        <button type="button" className="btn btn-sm btn-outline-secondary" disabled={busy} onClick={() => void rotateConnector(conn.id)}>
                          Rotate secret
                        </button>
                      )}
                      <button type="button" className="btn btn-sm btn-outline-danger" disabled={busy} onClick={() => void revokeConnector(conn.id)}>
                        Revoke
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {monitoringStatus === "needs_monitoring" && (
        <div className="draft-box mb-3">
          <div className="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-2">
            <div>
              <h3 className="h6 mb-0">Guided observability setup &amp; configuration bundle</h3>
              <p className="small text-muted mb-0">Generates standalone Prometheus, Blackbox, Loki, Jaeger, and OTel Collector files tailored to your discovered services without overwriting existing files.</p>
            </div>
            <button type="button" className="btn btn-sm btn-outline-primary" disabled={generating} onClick={() => void generateArtifacts()}>
              {generating ? "Generating…" : "Generate monitoring bundle"}
            </button>
          </div>
          {artifacts && (
            <div className="mt-2">
              {artifacts.portConflicts.length > 0 && (
                <div className="alert alert-warning small">
                  {artifacts.portConflicts.join(" ")}
                </div>
              )}
              {artifacts.files.map((file) => (
                <details key={file.path} className="mb-2 border rounded p-2 bg-white">
                  <summary className="small fw-semibold">
                    <code>{file.path}</code> — {file.description}
                  </summary>
                  <pre className="small bg-light border rounded p-2 mt-2 mb-0">{file.content}</pre>
                </details>
              ))}
            </div>
          )}
        </div>
      )}

    </section>
  );
}
