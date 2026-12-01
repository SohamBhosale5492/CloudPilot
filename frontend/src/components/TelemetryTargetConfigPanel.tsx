import { useState } from "react";
import { useApi } from "../api/ApiProvider";
import { getErrorMessage } from "../api/client";
import type { ProjectTargetConfig } from "../types/api";
import { localPhase01TargetExample, validateTelemetryTargetConfig } from "../utils/target-config";

interface Props {
  projectId: string;
  current: unknown;
  expectedModel: unknown;
  canUpdate: boolean;
  onSaved(): void;
}

const PRESET_LOKI_LABELS = new Set(["", "service_name", "service"]);
const POLICY_ERROR_PATTERN = /SSRF|network(?:\s+security)?\s+policy|prohibited|loopback|localhost|private|connector/i;

export function TelemetryTargetConfigPanel({ projectId, current, expectedModel, canUpdate, onSaved }: Props) {
  const api = useApi();
  const [editing, setEditing] = useState(false);
  const [json, setJson] = useState("");
  const [customLokiLabelMode, setCustomLokiLabelMode] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const parsed: unknown = parse(json);
  const validation = editing && json ? validateTelemetryTargetConfig(parsed) : "";

  const parsedRecord = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : null;
  const currentEditedLogUrl = typeof parsedRecord?.logBackendUrl === "string" ? parsedRecord.logBackendUrl : "";
  const currentEditedTraceUrl = typeof parsedRecord?.traceBackendUrl === "string" ? parsedRecord.traceBackendUrl : "";
  const currentEditedLabel = typeof parsedRecord?.logServiceLabel === "string" ? parsedRecord.logServiceLabel : "";
  const isCustomLabel = customLokiLabelMode || (currentEditedLabel !== "" && !PRESET_LOKI_LABELS.has(currentEditedLabel));
  const selectValue = isCustomLabel ? "__custom__" : currentEditedLabel;

  function beginEdit() {
    const initial = current && typeof current === "object" && !Array.isArray(current) ? current as Record<string, unknown> : {};
    const existingLabel = typeof initial.logServiceLabel === "string" ? initial.logServiceLabel : "";
    setCustomLokiLabelMode(existingLabel !== "" && !PRESET_LOKI_LABELS.has(existingLabel));
    setJson(JSON.stringify(initial, null, 2));
    setError(null); setSaved(false); setEditing(true);
  }

  function updateTargetField(key: "logBackendUrl" | "traceBackendUrl" | "logServiceLabel", value: string) {
    const base: Record<string, unknown> = parsedRecord ? { ...parsedRecord } : {};
    if (value.trim() === "") {
      delete base[key];
    } else {
      base[key] = value.trim();
    }
    setJson(JSON.stringify(base, null, 2));
    setSaved(false);
  }

  function updateLokiServiceLabel(nextLabel: string) {
    updateTargetField("logServiceLabel", nextLabel);
  }

  function handleLokiSelectChange(value: string) {
    if (value === "__custom__") {
      setCustomLokiLabelMode(true);
      if (PRESET_LOKI_LABELS.has(currentEditedLabel)) {
        updateLokiServiceLabel("app");
      }
      return;
    }
    setCustomLokiLabelMode(false);
    updateLokiServiceLabel(value);
  }

  async function save() {
    if (validation || !parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    setBusy(true); setError(null);
    try {
      await api.saveProjectTargetConfig(projectId, parsed as ProjectTargetConfig);
      setSaved(true); setEditing(false); onSaved();
    } catch (cause) { setError(getErrorMessage(cause)); }
    finally { setBusy(false); }
  }

  const configuredLokiLabel = current && typeof current === "object" && typeof (current as Record<string, unknown>).logServiceLabel === "string"
    ? (current as Record<string, unknown>).logServiceLabel as string
    : "service_name (default)";

  return <section className="surface-panel mb-4" aria-labelledby="telemetry-target-title">
    <div className="section-heading"><div><h2 id="telemetry-target-title">Telemetry targets</h2>
      <p>Live scans can inspect Prometheus request metrics, HTTP health, Jaeger traces, Loki logs, and Prometheus alerts. Logs and alerts remain unknown unless an inspector is configured.</p></div>
      {canUpdate && !editing && <button className="btn btn-outline-primary" type="button" onClick={beginEdit}>Edit telemetry targets</button>}
    </div>
    <ul>
      <li>Prometheus: {configured(current, "prometheusBaseUrl") ? "configured" : "not configured"}</li>
      <li>HTTP health endpoint base: {configured(current, "healthBaseUrl") ? "configured" : "not configured"}</li>
      <li>Jaeger trace backend: {configured(current, "traceBackendUrl") ? "configured" : "not configured"}</li>
      <li>Loki log backend: {configured(current, "logBackendUrl") ? "configured" : "not configured"} (service label: <code>{configuredLokiLabel}</code>)</li>
      <li>Prometheus alert rules backend: {configured(current, "alertBackendUrl") ? "configured" : "not configured"}</li>
      <li>Per-requirement metric rules: {metricConfigCount(current)}</li>
    </ul>
    {!canUpdate && <p className="text-muted">Your role cannot change project telemetry targets.</p>}
    {editing && <>
      <p className="small text-muted">Use HTTP or HTTPS URLs permitted by the deployment network security policy. Embedded credentials are forbidden. In hosted SaaS mode, localhost and private destinations are blocked and require a secure runtime connector (planned for a future release). Metric config keys must match metric requirement IDs.</p>
      <div className="mb-3">
        <label className="form-label d-block" htmlFor="loki-backend-url">Loki log backend URL
          <input id="loki-backend-url" className="form-control mt-1" type="url" value={currentEditedLogUrl}
            disabled={busy || parsedRecord === null}
            onChange={(event) => updateTargetField("logBackendUrl", event.target.value)}
            placeholder="http://127.0.0.1:3100" />
        </label>
        <label className="form-label d-block mt-2" htmlFor="loki-service-label-select">Loki service label
          <select id="loki-service-label-select" className="form-select mt-1" value={selectValue}
            disabled={busy || parsedRecord === null}
            onChange={(event) => handleLokiSelectChange(event.target.value)}>
            <option value="">Default (service_name)</option>
            <option value="service">service</option>
            <option value="service_name">service_name</option>
            <option value="__custom__">Custom label…</option>
          </select>
        </label>
        {isCustomLabel && <label className="form-label d-block mt-2" htmlFor="loki-service-label-custom">Custom Loki service label
          <input id="loki-service-label-custom" className="form-control mt-1" type="text" value={currentEditedLabel}
            disabled={busy || parsedRecord === null}
            onChange={(event) => updateLokiServiceLabel(event.target.value)}
            placeholder="e.g. app or service" />
        </label>}
        <p className="small text-muted mb-2">Select the Loki stream label used to identify services (defaults to <code>service_name</code> for compatibility with existing projects; Demo Store emits <code>service</code>).</p>
        <label className="form-label d-block" htmlFor="jaeger-backend-url">Jaeger trace backend URL
          <input id="jaeger-backend-url" className="form-control mt-1" type="url" value={currentEditedTraceUrl}
            disabled={busy || parsedRecord === null}
            onChange={(event) => updateTargetField("traceBackendUrl", event.target.value)}
            placeholder="http://127.0.0.1:16686" />
        </label>
      </div>
      <p className="small">Local Phase 01 example: Prometheus at <code>http://127.0.0.1:9090</code>; demo service at <code>http://127.0.0.1:3000</code>. Confirm these addresses are reachable from the backend process.</p>
      <button className="btn btn-sm btn-outline-secondary mb-2" type="button" onClick={() => { setCustomLokiLabelMode(false); setJson(JSON.stringify(localPhase01TargetExample(expectedModel), null, 2)); }}>Load Phase 01 local lab example</button>
      <label className="form-label d-block" htmlFor="project-target-config">Target configuration JSON</label>
      <textarea id="project-target-config" className="form-control font-monospace" rows={12} value={json}
        onChange={(event) => { setJson(event.target.value); setSaved(false); }} spellCheck={false} />
      {validation && validation !== "" && <div className="text-danger mt-2" role="alert">{validation}</div>}
      {error && <div className="alert alert-danger mt-2" role="alert">
        <div>{error}</div>
        {POLICY_ERROR_PATTERN.test(error) && (
          <div className="small mt-1">
            This destination is prohibited or unreachable under the current deployment network policy. Inspecting localhost or private-network applications from hosted CloudPilot requires a secure runtime connector.
          </div>
        )}
      </div>}
      <div className="form-actions"><button className="btn btn-primary" type="button" disabled={Boolean(validation) || busy || !json} onClick={() => void save()}>{busy ? "Saving…" : "Save telemetry targets"}</button>
        <button className="btn btn-outline-secondary" type="button" disabled={busy} onClick={() => setEditing(false)}>Cancel</button></div>
    </>}
    {saved && <p className="text-success" role="status">Telemetry targets saved. New scans will use this configuration.</p>}
    {!editing && error && <div className="alert alert-danger" role="alert">{error}</div>}
  </section>;
}

function parse(value: string): unknown {
  if (!value.trim()) return null;
  try { return JSON.parse(value) as unknown; } catch { return undefined; }
}

function configured(value: unknown, key: "prometheusBaseUrl" | "healthBaseUrl" | "traceBackendUrl" | "logBackendUrl" | "alertBackendUrl"): boolean {
  return Boolean(value && typeof value === "object" && key in value && typeof (value as Record<string, unknown>)[key] === "string");
}

function metricConfigCount(value: unknown): string {
  const configs = value && typeof value === "object" ? (value as Record<string, unknown>).metricConfigs : null;
  return configs && typeof configs === "object" && !Array.isArray(configs) ? `${Object.keys(configs).length} configured` : "0 configured";
}
