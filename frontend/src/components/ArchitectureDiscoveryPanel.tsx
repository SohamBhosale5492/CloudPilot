import { useState, type ChangeEvent } from "react";
import { useApi } from "../api/ApiProvider";
import { getErrorMessage } from "../api/client";
import {
  expectedModelDraftForService,
  mergeRecommendationsIntoModel,
  recommendationsForService,
  type ObservabilityRecommendation
} from "../architecture/expected-model-draft";
import type { ExpectedObservabilityModel, ProjectTargetConfig } from "../types/api";
import type {
  ArchitectureDiscoveryResult,
  DiscoveredService,
  GitHubOnboardingDiscoveryResult,
  OnboardingRecommendation
} from "../types/architecture";
import { formatJson } from "../utils/format";

interface Props {
  projectId: string;
  existingExpectedModel: unknown;
  existingTargetConfig?: unknown;
  canUpdate: boolean;
  onSaved: () => void;
}

interface SelectionEntry {
  selected: boolean;
  value: string;
  service: DiscoveredService;
  recommendation: ObservabilityRecommendation;
}

function asExpectedModel(value: unknown): ExpectedObservabilityModel | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (candidate.schemaVersion !== "cloudpilot.expected-observability.v1" || typeof candidate.serviceId !== "string" || !Array.isArray(candidate.requirements)) return null;
  return candidate as unknown as ExpectedObservabilityModel;
}

function asTargetConfig(value: unknown): ProjectTargetConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return { ...(value as ProjectTargetConfig) };
}

function defaultService(model: ArchitectureDiscoveryResult["model"]): DiscoveredService {
  return model.services[0] ?? {
    id: "discovered-service",
    name: "discovered-service",
    workloadType: "compose-service",
    ports: [],
    dependencies: [],
    source: { file: "compose.yaml", format: "docker-compose" }
  };
}

function normalizeModel(raw: string): ExpectedObservabilityModel {
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected observability model must be a JSON object.");
  const candidate = parsed as Record<string, unknown>;
  if (candidate.schemaVersion !== "cloudpilot.expected-observability.v1") throw new Error("schemaVersion must be cloudpilot.expected-observability.v1.");
  if (typeof candidate.serviceId !== "string" || !candidate.serviceId.trim()) throw new Error("serviceId must be a non-empty string.");
  if (!Array.isArray(candidate.requirements) || candidate.requirements.length === 0) throw new Error("Add at least one explicit requirement before saving.");
  return candidate as unknown as ExpectedObservabilityModel;
}

function confidenceLabel(confidence: OnboardingRecommendation["confidence"]): string {
  if (confidence === "high") return "High confidence (source/config evidence)";
  if (confidence === "medium") return "Medium confidence (configuration-gated)";
  return "Needs human confirmation";
}

export function ArchitectureDiscoveryPanel({ projectId, existingExpectedModel, existingTargetConfig, canUpdate, onSaved }: Props) {
  const api = useApi();
  const [discovering, setDiscovering] = useState(false);
  const [githubDiscovering, setGithubDiscovering] = useState(false);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<ArchitectureDiscoveryResult | null>(null);
  const [githubResult, setGithubResult] = useState<GitHubOnboardingDiscoveryResult | null>(null);
  const [selectedRecIds, setSelectedRecIds] = useState<Record<string, boolean>>({});
  const [minCountOverrides, setMinCountOverrides] = useState<Record<string, number>>({});
  const [logServiceLabelInput, setLogServiceLabelInput] = useState("");
  const [prometheusUrlInput, setPrometheusUrlInput] = useState("");
  const [healthUrlInput, setHealthUrlInput] = useState("");
  const [traceUrlInput, setTraceUrlInput] = useState("");
  const [logUrlInput, setLogUrlInput] = useState("");
  const [selections, setSelections] = useState<Record<string, SelectionEntry>>({});
  const [draftText, setDraftText] = useState("");
  const [draftBaseline, setDraftBaseline] = useState<ExpectedObservabilityModel | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const existingModel = asExpectedModel(existingExpectedModel);
  const existingTarget = asTargetConfig(existingTargetConfig);

  async function runGitHubDiscovery() {
    setError(null);
    setMessage(null);
    setGithubDiscovering(true);
    try {
      const onboarding = await api.discoverProjectFromGitHub(projectId);
      setGithubResult(onboarding);
      setResult(onboarding.architecture);
      const nextSelected: Record<string, boolean> = {};
      const nextMinCounts: Record<string, number> = {};
      for (const rec of onboarding.recommendations) {
        nextSelected[rec.id] = rec.selectedByDefault;
        if (rec.metricConfig) nextMinCounts[rec.id] = rec.metricConfig.minimumCount;
      }
      setSelectedRecIds(nextSelected);
      setMinCountOverrides(nextMinCounts);
      setLogServiceLabelInput(onboarding.suggestedTargetConfig.logServiceLabel ?? existingTarget.logServiceLabel ?? "");
      setPrometheusUrlInput(existingTarget.prometheusBaseUrl ?? onboarding.suggestedTargetConfig.prometheusBaseUrl ?? "");
      setHealthUrlInput(existingTarget.healthBaseUrl ?? onboarding.suggestedTargetConfig.healthBaseUrl ?? "");
      setTraceUrlInput(existingTarget.traceBackendUrl ?? onboarding.suggestedTargetConfig.traceBackendUrl ?? "");
      setLogUrlInput(existingTarget.logBackendUrl ?? onboarding.suggestedTargetConfig.logBackendUrl ?? "");
    } catch (cause) {
      setError(getErrorMessage(cause));
    } finally {
      setGithubDiscovering(false);
    }
  }

  async function onFiles(event: ChangeEvent<HTMLInputElement>) {
    const picked = Array.from(event.target.files ?? []);
    if (!picked.length) return;
    setError(null); setMessage(null); setDiscovering(true);
    try {
      const files = await Promise.all(picked.map(async (file) => ({ path: file.name, content: await file.text() })));
      const discovered = await api.discoverProjectArchitecture(projectId, files);
      setGithubResult(null);
      setResult(discovered); setSelections({}); setDraftText(""); setDraftBaseline(undefined);
    } catch (cause) { setError(getErrorMessage(cause)); }
    finally { setDiscovering(false); }
  }

  function currentDraftModel(): ExpectedObservabilityModel | null {
    if (!draftText.trim()) return existingModel;
    try { return normalizeModel(draftText); } catch {
      try {
        const parsed = JSON.parse(draftText) as unknown;
        return asExpectedModel(parsed);
      } catch { return null; }
    }
  }

  function startEmptyDraft() {
    if (!result) return;
    if (existingModel && !window.confirm("This starts an empty expected model draft and replaces the current requirements when saved. Continue?")) return;
    setError(null); setMessage(null);
    setDraftBaseline(null);
    setDraftText(formatJson(expectedModelDraftForService(defaultService(result.model))));
  }

  function addRecommendations() {
    if (!result) return;
    setError(null); setMessage(null);
    const chosen = Object.values(selections).filter((item) => item.selected && item.value.trim().length > 0);
    if (!chosen.length) {
      setError("Select at least one recommendation and provide its metric or endpoint value before adding it to the draft."); return;
    }
    const firstChosen = chosen[0];
    if (!firstChosen) {
      setError("Select at least one recommendation and provide its metric or endpoint value before adding it to the draft."); return;
    }
    const nextBase: unknown = draftBaseline === null ? currentDraftModel() : existingModel;
    const targetService = firstChosen.service;
    const merged = mergeRecommendationsIntoModel(
      nextBase,
      targetService,
      chosen.map((item) => ({ recommendation: item.recommendation, value: item.value.trim() }))
    );
    if (merged.error) {
      setError(merged.error); return;
    }
    if (draftBaseline !== null) setDraftBaseline(existingModel);
    setDraftText(formatJson(merged.model));
    setMessage("Added selected recommendations to the reviewed model draft without altering the saved configuration.");
  }

  async function confirmOnboardingRecommendations() {
    if (!githubResult) return;
    setError(null);
    setMessage(null);
    const chosen = githubResult.recommendations.filter((rec) => selectedRecIds[rec.id]);
    if (chosen.length === 0) {
      setError("Select at least one observability requirement to confirm.");
      return;
    }
    const baseModel = existingModel;
    const serviceId = baseModel?.serviceId ?? githubResult.sourceAnalysis.serviceName ?? defaultService(githubResult.architecture.model).name;
    const mergedRequirements = new Map((baseModel?.requirements ?? []).map((item) => [item.id, item]));
    for (const rec of chosen) {
      mergedRequirements.set(rec.requirement.id, rec.requirement);
    }
    const nextModel: ExpectedObservabilityModel = {
      schemaVersion: "cloudpilot.expected-observability.v1",
      serviceId,
      requirements: Array.from(mergedRequirements.values())
    };

    const nextTarget: ProjectTargetConfig = {
      ...existingTarget,
      ...(prometheusUrlInput.trim() ? { prometheusBaseUrl: prometheusUrlInput.trim() } : {}),
      ...(healthUrlInput.trim() ? { healthBaseUrl: healthUrlInput.trim() } : {}),
      ...(traceUrlInput.trim() ? { traceBackendUrl: traceUrlInput.trim() } : {}),
      ...(logUrlInput.trim() ? { logBackendUrl: logUrlInput.trim() } : {}),
      ...(logServiceLabelInput.trim() ? { logServiceLabel: logServiceLabelInput.trim() } : {})
    };
    const metricConfigs = { ...(existingTarget.metricConfigs ?? {}) };
    for (const rec of chosen) {
      if (rec.metricConfig) {
        const minCount = minCountOverrides[rec.id] ?? rec.metricConfig.minimumCount;
        metricConfigs[rec.requirement.id] = {
          ...rec.metricConfig,
          minimumCount: Number.isFinite(minCount) && minCount >= 0 ? Math.floor(minCount) : rec.metricConfig.minimumCount
        };
      }
    }
    if (Object.keys(metricConfigs).length > 0) {
      nextTarget.metricConfigs = metricConfigs;
    }

    setSaving(true);
    try {
      if (baseModel) {
        await api.mergeProjectExpectedModel(projectId, existingExpectedModel, nextModel);
      } else {
        await api.saveProjectExpectedModel(projectId, nextModel);
      }
      if (
        nextTarget.prometheusBaseUrl || nextTarget.healthBaseUrl || nextTarget.traceBackendUrl ||
        nextTarget.logBackendUrl || nextTarget.alertBackendUrl || nextTarget.logServiceLabel || nextTarget.metricConfigs
      ) {
        await api.saveProjectTargetConfig(projectId, nextTarget);
      }
      setMessage("Confirmed observability recommendations and telemetry configuration.");
      onSaved();
    } catch (cause) {
      setError(getErrorMessage(cause));
    } finally {
      setSaving(false);
    }
  }

  async function saveDraft() {
    setError(null); setMessage(null);
    let model: ExpectedObservabilityModel;
    try { model = normalizeModel(draftText); } catch (cause) { setError(getErrorMessage(cause)); return; }
    setSaving(true);
    try {
      if (draftBaseline !== undefined && draftBaseline !== null) {
        await api.mergeProjectExpectedModel(projectId, existingExpectedModel, model);
      } else {
        await api.saveProjectExpectedModel(projectId, model);
      }
      setMessage("Expected observability model saved explicitly."); onSaved();
    } catch (cause) { setError(getErrorMessage(cause)); }
    finally { setSaving(false); }
  }

  const parsedDraft = currentDraftModel();
  const canSave = Boolean(canUpdate && draftText.trim() && parsedDraft && parsedDraft.requirements.length > 0);
  return <section className="surface-panel">
    <div className="section-heading"><div><h2>Architecture &amp; observability discovery</h2>
      <p>Discover services automatically from the connected GitHub repository (read-only) or upload Docker Compose / Kubernetes YAML manifests. Discovery never overwrites saved configuration until you confirm.</p></div></div>
    {existingModel && <div className="alert alert-info">This project already has an expected model (<strong>{existingModel.requirements.length}</strong> requirement(s) for <code>{existingModel.serviceId}</code>). Confirmed recommendations merge without discarding existing requirements.</div>}

    <div className="d-flex flex-wrap gap-3 align-items-end mb-3">
      {canUpdate && <button type="button" className="btn btn-primary" disabled={githubDiscovering || discovering} onClick={() => void runGitHubDiscovery()}>
        {githubDiscovering ? "Inspecting connected GitHub repo…" : "Discover from connected GitHub repository"}
      </button>}
      <div>
        <label className="form-label" htmlFor="manifest-upload">YAML manifest files</label>
        <input id="manifest-upload" type="file" accept=".yaml,.yml" multiple className="form-control" disabled={!canUpdate || discovering || githubDiscovering} onChange={(e) => void onFiles(e)} />
      </div>
    </div>

    {(discovering || githubDiscovering) && <p className="text-muted">Running deterministic repository &amp; architecture discovery…</p>}
    {error && <div className="alert alert-danger" role="alert">{error}</div>}
    {message && <div className="alert alert-success" role="status">{message}</div>}

    {githubResult && <div className="mt-3">
      <div className="alert alert-secondary" role="status">
        <strong>Repository analyzed:</strong> <code>{githubResult.repository.owner}/{githubResult.repository.name}</code> ({githubResult.repository.branch ?? githubResult.repository.defaultBranch} @ <code>{githubResult.repository.commitSha.slice(0, 7)}</code>)
      </div>

      {githubResult.facts.length > 0 && <div className="mb-3">
        <h3>Discovered facts</h3>
        <ul>
          {githubResult.facts.map((fact) => <li key={fact.id}>
            <strong>[{fact.category}]</strong> {fact.summary}
            {fact.evidence[0] && <span className="small text-muted"> — {fact.evidence[0].path}{fact.evidence[0].line ? `:${fact.evidence[0].line}` : ""}</span>}
          </li>)}
        </ul>
      </div>}

      {githubResult.recommendations.length > 0 && <div className="mb-3">
        <h3>Recommended observability requirements</h3>
        <p className="small text-muted">Select requirements to confirm and adjust activity thresholds before saving. No JSON editing is required.</p>
        {githubResult.recommendations.map((rec) => <div key={rec.id} className="draft-box">
          <div className="d-flex justify-content-between align-items-start gap-2 flex-wrap">
            <label className="d-flex align-items-center gap-2">
              <input
                type="checkbox"
                checked={Boolean(selectedRecIds[rec.id])}
                onChange={(e) => setSelectedRecIds((prev) => ({ ...prev, [rec.id]: e.target.checked }))}
              />
              <strong>{rec.title}</strong>
            </label>
            <span className="small text-muted">[{rec.signal}] · {confidenceLabel(rec.confidence)}</span>
          </div>
          <p className="small mb-1">{rec.rationale}</p>
          {rec.evidence.length > 0 && <p className="small text-muted mb-1">Evidence: {rec.evidence.map((e) => `${e.path}:${e.line}`).join(", ")}</p>}
          {rec.humanInputsNeeded.length > 0 && <p className="small text-warning mb-1">Needs confirmation: {rec.humanInputsNeeded.join(" ")}</p>}
          {selectedRecIds[rec.id] && rec.metricConfig && <div className="mt-2" style={{ maxWidth: 260 }}>
            <label className="form-label small" htmlFor={`min-count-${rec.id}`}>Minimum scan-window activity (300s)</label>
            <input
              id={`min-count-${rec.id}`}
              type="number"
              min={0}
              className="form-control form-control-sm"
              value={minCountOverrides[rec.id] ?? rec.metricConfig.minimumCount}
              onChange={(e) => setMinCountOverrides((prev) => ({ ...prev, [rec.id]: Number(e.target.value) }))}
            />
          </div>}
        </div>)}
      </div>}

      <div className="draft-box mb-3">
        <h3>Inputs needing human confirmation</h3>
        <p className="small text-muted">Review detected telemetry targets and label settings before scanning.</p>
        <div className="detail-grid">
          <div>
            <label className="form-label small" htmlFor="onboarding-log-label">Loki service stream label</label>
            <input id="onboarding-log-label" className="form-control form-control-sm" placeholder="service_name or service"
              value={logServiceLabelInput} onChange={(e) => setLogServiceLabelInput(e.target.value)} />
          </div>
          <div>
            <label className="form-label small" htmlFor="onboarding-prom-url">Prometheus base URL</label>
            <input id="onboarding-prom-url" className="form-control form-control-sm" placeholder="http://localhost:9090"
              value={prometheusUrlInput} onChange={(e) => setPrometheusUrlInput(e.target.value)} />
          </div>
          <div>
            <label className="form-label small" htmlFor="onboarding-health-url">Health base URL</label>
            <input id="onboarding-health-url" className="form-control form-control-sm" placeholder="http://localhost:4000"
              value={healthUrlInput} onChange={(e) => setHealthUrlInput(e.target.value)} />
          </div>
          <div>
            <label className="form-label small" htmlFor="onboarding-trace-url">Trace backend URL (Jaeger)</label>
            <input id="onboarding-trace-url" className="form-control form-control-sm" placeholder="http://localhost:16686"
              value={traceUrlInput} onChange={(e) => setTraceUrlInput(e.target.value)} />
          </div>
          <div>
            <label className="form-label small" htmlFor="onboarding-log-url">Log backend URL (Loki)</label>
            <input id="onboarding-log-url" className="form-control form-control-sm" placeholder="http://localhost:3100"
              value={logUrlInput} onChange={(e) => setLogUrlInput(e.target.value)} />
          </div>
        </div>
        {githubResult.humanInputs.length > 0 && <ul className="small text-muted mt-2 mb-0">
          {githubResult.humanInputs.map((item) => <li key={item.key}><strong>{item.label}:</strong> {item.reason}</li>)}
        </ul>}
      </div>

      {canUpdate && <div className="d-flex flex-wrap gap-2 mb-3">
        <button type="button" className="btn btn-primary" disabled={saving} onClick={() => void confirmOnboardingRecommendations()}>
          {saving ? "Saving confirmed requirements…" : "Confirm selected requirements"}
        </button>
      </div>}
    </div>}

    {result && <div className="mt-3">
      <p><strong>Discovery status:</strong> <span>{result.status}</span> — File analysis does not prove a service is running or monitored.
        {result.diagnostics.length > 0 && ` (${result.diagnostics.length} diagnostic item(s))`}</p>
      {result.diagnostics.length > 0 && <ul>{result.diagnostics.map((item, i) => <li key={`${item.code}-${i}`}>
        <strong>{item.severity}:</strong> {item.message} {item.file ? `(${item.file})` : ""}</li>)}</ul>}
      <h3>Detected services</h3>
      {result.model.services.length === 0 ? <p>No supported services were discovered.</p> : <table className="table table-sm">
        <thead><tr><th>Service</th><th>Type</th><th>Ports</th><th>Dependencies</th><th>Source</th></tr></thead>
        <tbody>{result.model.services.map((service) => <tr key={service.id}><td>{service.name}</td><td>{service.workloadType}</td>
          <td>{service.ports.join(", ") || "—"}</td><td>{service.dependencies.join(", ") || "—"}</td><td>{service.source.file}</td></tr>)}</tbody>
      </table>}
      {result.model.services.length > 0 && !githubResult && <><h3>Manifest recommendation templates (requires exact metric/endpoint input)</h3>
        <p className="small text-muted">Low confidence assumptions — confirm metric names or endpoints from your service configuration before adding.</p>
        {result.model.services.flatMap((service) => recommendationsForService(service).map((rec) => {
          const key = `${service.id}:${rec.id}`;
          const item = selections[key] ?? { selected: false, value: "", service, recommendation: rec };
          return <div key={key} className="draft-box">
            <label><input type="checkbox" checked={item.selected}
              onChange={(e) => setSelections((prev) => ({ ...prev, [key]: { ...item, selected: e.target.checked } }))} /> <strong>{rec.title}</strong></label>
            <div className="small text-muted">{rec.rationale}</div>
            {item.selected && <div className="mt-2">
              <label className="form-label" htmlFor={`metric-${key}`}>Metric name from service configuration</label>
              <input id={`metric-${key}`} className="form-control" value={item.value}
                onChange={(e) => setSelections((prev) => ({ ...prev, [key]: { ...item, value: e.target.value } }))} />
            </div>}
          </div>;
        }))}
        <div className="d-flex flex-wrap gap-2 mt-2">
          <button type="button" className="btn btn-outline-primary" disabled={!canUpdate} onClick={addRecommendations}>Add selected recommendations to model draft</button>
          <button type="button" className="btn btn-outline-danger" disabled={!canUpdate} onClick={startEmptyDraft}>Start with empty model draft (destructive reset)</button>
        </div>
      </>}
    </div>}

    {draftText && <div className="mt-3">
      {parsedDraft && <div className="draft-box mb-2">
        <strong>Reviewed draft summary:</strong> <code>{parsedDraft.serviceId}</code> · <strong>{parsedDraft.requirements.length}</strong> requirement(s)
        {parsedDraft.requirements.length > 0 && <ul className="small mb-0 mt-1">
          {parsedDraft.requirements.map((req) => <li key={req.id}><code>{req.id}</code> ({req.signal})</li>)}
        </ul>}
      </div>}
      <details>
        <summary>Advanced: inspect or edit raw expected-model JSON</summary>
        <label className="form-label mt-2" htmlFor="expected-model-draft">Review and edit expected model JSON</label>
        <textarea id="expected-model-draft" className="form-control font-monospace" rows={10} value={draftText} onChange={(e) => setDraftText(e.target.value)} />
      </details>
      <div className="mt-2"><button type="button" className="btn btn-primary" disabled={!canSave || saving} onClick={() => void saveDraft()}>
        {saving ? "Saving…" : "Save reviewed expected model"}</button></div>
    </div>}
  </section>;
}
