import { useEffect, useState } from "react";
import { useApi } from "../api/ApiProvider";
import { getErrorMessage } from "../api/client";
import type { ExpectedObservabilityModel, ProjectTargetConfig } from "../types/api";
import { validateTelemetryTargetConfig } from "../utils/target-config";

type Requirement = ExpectedObservabilityModel["requirements"][number];
type Signal = Requirement["signal"];
interface Props { projectId: string; model: unknown; targetConfig: unknown; canUpdate: boolean; onSaved(): void }
interface Draft { id: string; signal: Signal; metricName: string; dimensions: string; serviceName: string; route: string; method: string; minimumCount: string; maxEvidenceAgeMs: string; fields: string; endpoint: string; associatedSignal: string; condition: string; severity: string }
const blank = (): Draft => ({ id: "", signal: "metric", metricName: "", dimensions: "service, route, method", serviceName: "", route: "", method: "POST", minimumCount: "1", maxEvidenceAgeMs: "300000", fields: "", endpoint: "", associatedSignal: "metric", condition: "", severity: "warning" });
const metricNamePattern = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;

function asModel(value: unknown): ExpectedObservabilityModel | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const model = value as Partial<ExpectedObservabilityModel>;
  return model.schemaVersion === "cloudpilot.expected-observability.v1" && typeof model.serviceId === "string" && Array.isArray(model.requirements) ? model as ExpectedObservabilityModel : null;
}
function asTarget(value: unknown): ProjectTargetConfig {
  return value && typeof value === "object" && !Array.isArray(value) ? value as ProjectTargetConfig : {};
}
function split(value: string): string[] { return [...new Set(value.split(",").map((part) => part.trim()).filter(Boolean))]; }

export function buildRequirementChange(model: ExpectedObservabilityModel, target: ProjectTargetConfig, draft: Draft, originalId?: string): { model: ExpectedObservabilityModel; target: ProjectTargetConfig; targetChanged: boolean } {
  const id = draft.id.trim();
  if (!id || !/^[a-zA-Z0-9._-]+$/.test(id)) throw new Error("Requirement ID must contain letters, numbers, dots, underscores or hyphens.");
  if (model.requirements.some((item) => item.id === id && item.id !== originalId)) throw new Error("Requirement ID already exists.");
  let requirement: Requirement;
  let metricConfig: NonNullable<ProjectTargetConfig["metricConfigs"]>[string] | undefined;
  switch (draft.signal) {
    case "metric": {
      if (!metricNamePattern.test(draft.metricName)) throw new Error("Enter a valid Prometheus metric name.");
      const dimensions = split(draft.dimensions);
      if (!dimensions.every((name) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name))) throw new Error("Metric dimensions must be valid label names.");
      if (!draft.serviceName.trim() || !draft.route.startsWith("/")) throw new Error("Metric service and route are required.");
      const minimumCount = Number(draft.minimumCount), maxEvidenceAgeMs = Number(draft.maxEvidenceAgeMs);
      if (!Number.isFinite(minimumCount) || minimumCount < 0 || !Number.isFinite(maxEvidenceAgeMs) || maxEvidenceAgeMs <= 0) throw new Error("Enter a valid minimum sample value and evidence age in milliseconds.");
      requirement = { id, signal: "metric", metricName: draft.metricName, dimensions };
      metricConfig = { serviceName: draft.serviceName.trim(), route: draft.route.trim(), ...(draft.method ? { method: draft.method } : {}), minimumCount, maxEvidenceAgeMs };
      break;
    }
    case "health":
      if (!draft.endpoint.startsWith("/")) throw new Error("Health endpoint must start with /.");
      requirement = { id, signal: "health", kind: "http", endpoint: draft.endpoint.trim(), ...(draft.serviceName.trim() ? { serviceName: draft.serviceName.trim() } : {}) };
      break;
    case "trace":
      if (!draft.serviceName.trim()) throw new Error("Trace service is required.");
      requirement = { id, signal: "trace", serviceName: draft.serviceName.trim() };
      break;
    case "log":
      if (!split(draft.fields).length) throw new Error("At least one log field is required.");
      if (draft.serviceName.trim() && (draft.serviceName.trim().length > 200 || !/^[a-zA-Z0-9._\-]+$/.test(draft.serviceName.trim()))) {
        throw new Error("Log service name must contain only letters, numbers, dots, underscores or hyphens.");
      }
      requirement = { id, signal: "log", fields: split(draft.fields), ...(draft.serviceName.trim() ? { serviceName: draft.serviceName.trim() } : {}) };
      break;
    case "alert":
      if (!draft.condition.trim()) throw new Error("Alert condition is required.");
      requirement = { id, signal: "alert", associatedSignal: draft.associatedSignal, condition: draft.condition.trim(), severity: draft.severity };
      break;
  }
  const previous = model.requirements.find((item) => item.id === originalId);
  const metricConfigs = { ...target.metricConfigs };
  if (previous?.signal === "metric" && originalId) delete metricConfigs[originalId];
  if (metricConfig) metricConfigs[id] = metricConfig;
  const nextTarget = { ...target, metricConfigs };
  const targetChanged = Boolean(metricConfig || previous?.signal === "metric");
  if (targetChanged) {
    const error = validateTelemetryTargetConfig(nextTarget);
    if (error) throw new Error(error);
  }
  return { model: { ...model, requirements: [...model.requirements.filter((item) => item.id !== originalId), requirement] }, target: nextTarget, targetChanged };
}

export function RequirementEditor({ projectId, model: rawModel, targetConfig, canUpdate, onSaved }: Props) {
  const api = useApi();
  const model = asModel(rawModel);
  const target = asTarget(targetConfig);
  const [draft, setDraft] = useState<Draft>(blank);
  const [originalId, setOriginalId] = useState<string | undefined>();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  useEffect(() => { setOriginalId(undefined); setDraft(blank()); }, [projectId]);
  const update = (field: keyof Draft, value: string) => setDraft((current) => ({ ...current, [field]: value }));

  function edit(item: Requirement) {
    const config = target.metricConfigs?.[item.id];
    setOriginalId(item.id); setError(null); setSaved(false);
    setDraft({ ...blank(), ...item, signal: item.signal,
      dimensions: Array.isArray(item.dimensions) ? item.dimensions.join(", ") : "",
      fields: Array.isArray(item.fields) ? item.fields.join(", ") : "",
      serviceName: String(config?.serviceName ?? item.serviceName ?? ""), route: String(config?.route ?? ""),
      method: String(config?.method ?? ""), minimumCount: String(config?.minimumCount ?? 1),
      maxEvidenceAgeMs: String(config?.maxEvidenceAgeMs ?? 300000),
      metricName: String(item.metricName ?? ""), endpoint: String(item.endpoint ?? ""),
      associatedSignal: String(item.associatedSignal ?? "metric"), condition: String(item.condition ?? ""), severity: String(item.severity ?? "warning") });
  }
  async function persist(nextModel: ExpectedObservabilityModel, nextTarget?: ProjectTargetConfig) {
    setBusy(true); setError(null); setSaved(false);
    try {
      const fresh = await api.getProject(projectId);
      if (JSON.stringify(fresh.expectedModel) !== JSON.stringify(rawModel) || (nextTarget && JSON.stringify(fresh.targetConfig) !== JSON.stringify(targetConfig))) throw new Error("Project configuration changed. Refresh before saving.");
      // Save the evaluation configuration first so a new metric can never be scanned without its selectors.
      if (nextTarget) await api.saveProjectTargetConfig(projectId, nextTarget);
      await api.saveProjectExpectedModel(projectId, nextModel);
      setOriginalId(undefined); setDraft(blank()); setSaved(true); onSaved();
    } catch (cause) { setError(getErrorMessage(cause)); }
    finally { setBusy(false); }
  }
  function submit() {
    if (!model) return;
    try { const change = buildRequirementChange(model, target, draft, originalId); void persist(change.model, change.targetChanged ? change.target : undefined); }
    catch (cause) { setError(getErrorMessage(cause)); }
  }
  function remove(item: Requirement) {
    if (!model) return;
    if (model.requirements.length === 1) { setError("The expected model must keep at least one requirement."); return; }
    if (!window.confirm(`Remove requirement ${item.id}? Existing findings remain historical.`)) return;
    const metricConfigs = { ...target.metricConfigs }; delete metricConfigs[item.id];
    void persist({ ...model, requirements: model.requirements.filter((entry) => entry.id !== item.id) }, item.signal === "metric" ? { ...target, metricConfigs } : undefined);
  }
  const field = (label: string, key: keyof Draft, type = "text") => <label className="form-label d-block" key={key}>{label}<input className="form-control" type={type} value={draft[key]} onChange={(event) => update(key, event.target.value)} disabled={!canUpdate || busy} /></label>;
  return <section className="surface-panel mb-4" aria-labelledby="requirements-title">
    <div className="section-heading"><div><h2 id="requirements-title">Observability requirements</h2><p>Review and maintain the expected model. New requirements are user confirmed, not inferred from absent telemetry.</p></div></div>
    {!model ? <p>Create or discover an expected model first.</p> : <>
      <p>Service model: <code>{model.serviceId}</code></p>
      <ul>{model.requirements.map((item) => <li key={item.id}><code>{item.id}</code> — {item.signal} {canUpdate && <><button type="button" className="btn btn-sm btn-link" onClick={() => edit(item)} disabled={busy}>Edit</button><button type="button" className="btn btn-sm btn-link text-danger" onClick={() => remove(item)} disabled={busy}>Remove</button></>}</li>)}</ul>
      {canUpdate && <div aria-label="Requirement form">
        <h3>{originalId ? "Edit requirement" : "Add requirement"}</h3>
        {field("Requirement ID", "id")}
        <label className="form-label d-block">Signal<select className="form-select" value={draft.signal} disabled={busy} onChange={(event) => update("signal", event.target.value)}>{["metric", "log", "trace", "health", "alert"].map((signal) => <option key={signal}>{signal}</option>)}</select></label>
        {draft.signal === "metric" && <>{field("Prometheus metric name", "metricName")}{field("Metric label dimensions (comma separated)", "dimensions")}{field("Service label value", "serviceName")}{field("Route selector", "route")}{field("HTTP method selector (optional)", "method")}{field("Minimum activity in scan window (increase over window, e.g. 5m)", "minimumCount", "number")}{field("Maximum evidence age (milliseconds)", "maxEvidenceAgeMs", "number")}<p className="small text-muted">Evaluates Prometheus increase() over the scan collection window (300s) against complete scrape coverage. Existing idle metrics report inconclusive until sufficient recent activity is observed; missing series report gap.</p></>}
        {draft.signal === "health" && <>{field("Service (optional)", "serviceName")}{field("HTTP endpoint", "endpoint")}</>}
        {draft.signal === "trace" && field("Service", "serviceName")}
        {draft.signal === "log" && <>{field("Service (optional)", "serviceName")}{field("Required log fields (comma separated)", "fields")}</>}
        {draft.signal === "alert" && <>{field("Alert condition", "condition")}<label className="form-label d-block">Associated signal<select className="form-select" value={draft.associatedSignal} onChange={(event) => update("associatedSignal", event.target.value)}>{["metric", "log", "trace", "health"].map((signal) => <option key={signal}>{signal}</option>)}</select></label><label className="form-label d-block">Severity<select className="form-select" value={draft.severity} onChange={(event) => update("severity", event.target.value)}><option>warning</option><option>critical</option></select></label></>}
        {error && <div className="alert alert-danger" role="alert">{error}</div>}
        <button className="btn btn-primary" type="button" onClick={submit} disabled={busy}>{busy ? "Saving…" : originalId ? "Save requirement" : "Add requirement"}</button>
        {originalId && <button className="btn btn-outline-secondary ms-2" type="button" onClick={() => { setOriginalId(undefined); setDraft(blank()); }}>Cancel edit</button>}
        {saved && <p className="text-success" role="status">Requirement saved. The next scan will use this model.</p>}
      </div>}
    </>}
  </section>;
}
