import { useEffect, useState, type ChangeEvent } from "react";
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
  DiscoveryFreshnessMetadata,
  GitHubOnboardingDiscoveryResult,
  OnboardingRecommendation
} from "../types/architecture";
import { formatDate, formatJson, normalizeDiscoveredLocalUrl } from "../utils/format";
import { ArchitectureDiagram } from "./ArchitectureDiagram";
import { ServiceDiscoveryCard } from "./ServiceDiscoveryCard";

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

function freshnessBadge(state: DiscoveryFreshnessMetadata["state"]): { label: string; className: string } {
  if (state === "up_to_date") return { label: "Up to date", className: "text-bg-success" };
  if (state === "outdated") return { label: "Outdated", className: "text-bg-warning" };
  if (state === "refresh_failed") return { label: "Refresh failed", className: "text-bg-danger" };
  if (state === "authorization_unavailable") return { label: "Authorization unavailable", className: "text-bg-danger" };
  return { label: "Not analyzed", className: "text-bg-secondary" };
}

export function ArchitectureDiscoveryPanel({ projectId, existingExpectedModel, existingTargetConfig, canUpdate, onSaved }: Props) {
  const api = useApi();
  const [loadingLatest, setLoadingLatest] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [githubDiscovering, setGithubDiscovering] = useState(false);
  const [checkingFreshness, setCheckingFreshness] = useState(false);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<ArchitectureDiscoveryResult | null>(null);
  const [githubResult, setGithubResult] = useState<GitHubOnboardingDiscoveryResult | null>(null);
  const [freshness, setFreshness] = useState<DiscoveryFreshnessMetadata | null>(null);
  const [selectedRecIds, setSelectedRecIds] = useState<Record<string, boolean>>({});
  const [minCountOverrides, setMinCountOverrides] = useState<Record<string, number>>({});
  const [maxAgeOverrides, setMaxAgeOverrides] = useState<Record<string, number>>({});
  const [routeOverrides, setRouteOverrides] = useState<Record<string, string>>({});
  const [methodOverrides, setMethodOverrides] = useState<Record<string, string>>({});
  const [logServiceLabelInput, setLogServiceLabelInput] = useState("");
  const [prometheusUrlInput, setPrometheusUrlInput] = useState("");
  const [healthUrlInput, setHealthUrlInput] = useState("");
  const [traceUrlInput, setTraceUrlInput] = useState("");
  const [logUrlInput, setLogUrlInput] = useState("");
  const [alertUrlInput, setAlertUrlInput] = useState("");
  const [selections, setSelections] = useState<Record<string, SelectionEntry>>({});
  const [draftText, setDraftText] = useState("");
  const [draftBaseline, setDraftBaseline] = useState<ExpectedObservabilityModel | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const existingModel = asExpectedModel(existingExpectedModel);
  const existingTarget = asTargetConfig(existingTargetConfig);

  function sameStringSet(a: unknown, b: unknown): boolean {
    const arrA = Array.isArray(a) ? a.filter((s): s is string => typeof s === "string").map((s) => s.trim()).filter(Boolean) : [];
    const arrB = Array.isArray(b) ? b.filter((s): s is string => typeof s === "string").map((s) => s.trim()).filter(Boolean) : [];
    const setA = new Set(arrA);
    const setB = new Set(arrB);
    if (setA.size !== setB.size) return false;
    for (const item of setA) {
      if (!setB.has(item)) return false;
    }
    return true;
  }

  function serviceMatches(existingServiceName: unknown, recServiceName: string): boolean {
    if (typeof existingServiceName === "string" && existingServiceName.length > 0) {
      return existingServiceName === recServiceName;
    }
    return existingModel?.serviceId === recServiceName;
  }

  function findSemanticExistingMatch(rec: GitHubOnboardingDiscoveryResult["recommendations"][number]): string | null {
    if (!existingModel) return null;
    for (const req of existingModel.requirements) {
      if (req.id === rec.requirement.id) return req.id;
      if (req.signal !== rec.requirement.signal) continue;
      if (req.signal === "metric" && rec.requirement.signal === "metric") {
        if (req.metricName !== rec.requirement.metricName) continue;
        if (!sameStringSet(req.dimensions, rec.requirement.dimensions)) continue;
        const existingCfg = existingTarget.metricConfigs?.[req.id];
        const recCfg = rec.metricConfig;
        if (existingCfg && recCfg) {
          if (
            existingCfg.serviceName === recCfg.serviceName &&
            existingCfg.route === recCfg.route &&
            (existingCfg.method ?? "").toUpperCase() === recCfg.method.toUpperCase()
          ) {
            return req.id;
          }
        } else if (!existingCfg && !recCfg && serviceMatches(undefined, rec.serviceName)) {
          return req.id;
        }
      } else if (req.signal === "health" && rec.requirement.signal === "health") {
        if (
          req.endpoint === rec.requirement.endpoint &&
          req.kind === rec.requirement.kind &&
          serviceMatches(req.serviceName, rec.serviceName)
        ) {
          return req.id;
        }
      } else if (req.signal === "log" && rec.requirement.signal === "log") {
        if (serviceMatches(req.serviceName, rec.serviceName) && sameStringSet(req.fields, rec.requirement.fields)) {
          return req.id;
        }
      } else if (req.signal === "trace" && rec.requirement.signal === "trace") {
        if (serviceMatches(req.serviceName, rec.serviceName)) {
          return req.id;
        }
      } else if (req.signal === "alert" && rec.requirement.signal === "alert") {
        if (
          req.condition === rec.requirement.condition &&
          req.severity === rec.requirement.severity &&
          req.associatedSignal === rec.requirement.associatedSignal
        ) {
          return req.id;
        }
      }
    }
    return null;
  }

  function isMissingMetricConfig(rec: GitHubOnboardingDiscoveryResult["recommendations"][number], existingMatchId: string | null): boolean {
    if (!existingMatchId || rec.requirement.signal !== "metric") return false;
    const cfg = existingTarget.metricConfigs?.[existingMatchId];
    return !cfg || !cfg.serviceName || !cfg.route || typeof cfg.minimumCount !== "number" || typeof cfg.maxEvidenceAgeMs !== "number";
  }

  function hydrateGitHubDiscovery(onboarding: GitHubOnboardingDiscoveryResult) {
    setGithubResult(onboarding);
    setResult(onboarding.architecture);
    if (onboarding.freshness) setFreshness(onboarding.freshness);
    const nextSelected: Record<string, boolean> = {};
    const nextMinCounts: Record<string, number> = {};
    const nextMaxAges: Record<string, number> = {};
    const nextRoutes: Record<string, string> = {};
    const nextMethods: Record<string, string> = {};
    for (const rec of onboarding.recommendations) {
      const existingMatchId = findSemanticExistingMatch(rec);
      const needsMetricReconcile = isMissingMetricConfig(rec, existingMatchId);
      nextSelected[rec.id] = existingMatchId !== null ? needsMetricReconcile : rec.selectedByDefault;
      if (rec.metricConfig) {
        nextMinCounts[rec.id] = rec.metricConfig.minimumCount;
        nextMaxAges[rec.id] = rec.metricConfig.maxEvidenceAgeMs;
        nextRoutes[rec.id] = rec.metricConfig.route;
        nextMethods[rec.id] = rec.metricConfig.method;
      }
    }
    setSelectedRecIds(nextSelected);
    setMinCountOverrides(nextMinCounts);
    setMaxAgeOverrides(nextMaxAges);
    setRouteOverrides(nextRoutes);
    setMethodOverrides(nextMethods);
    setLogServiceLabelInput(existingTarget.logServiceLabel ?? onboarding.suggestedTargetConfig.logServiceLabel ?? "");
    setPrometheusUrlInput(existingTarget.prometheusBaseUrl ?? (normalizeDiscoveredLocalUrl(onboarding.suggestedTargetConfig.prometheusBaseUrl) || ""));
    setHealthUrlInput(existingTarget.healthBaseUrl ?? (normalizeDiscoveredLocalUrl(onboarding.suggestedTargetConfig.healthBaseUrl) || ""));
    setTraceUrlInput(existingTarget.traceBackendUrl ?? (normalizeDiscoveredLocalUrl(onboarding.suggestedTargetConfig.traceBackendUrl) || ""));
    setLogUrlInput(existingTarget.logBackendUrl ?? (normalizeDiscoveredLocalUrl(onboarding.suggestedTargetConfig.logBackendUrl) || ""));
    setAlertUrlInput(existingTarget.alertBackendUrl ?? (normalizeDiscoveredLocalUrl(onboarding.suggestedTargetConfig.alertBackendUrl) || normalizeDiscoveredLocalUrl(onboarding.suggestedTargetConfig.prometheusBaseUrl) || ""));
  }

  useEffect(() => {
    if (typeof api.getLatestProjectDiscovery !== "function") return;
    let active = true;
    setLoadingLatest(true);
    void api.getLatestProjectDiscovery(projectId)
      .then((res) => {
        if (!active) return;
        setFreshness(res.freshness);
        if (res.snapshot) {
          hydrateGitHubDiscovery(res.snapshot);
        } else {
          setGithubResult(null);
        }
      })
      .catch(() => {
        // Initial load failures do not block manual discovery.
      })
      .finally(() => {
        if (active) setLoadingLatest(false);
      });
    return () => { active = false; };
  }, [api, projectId]);

  async function runGitHubDiscovery() {
    if (githubDiscovering || discovering) return;
    setError(null);
    setMessage(null);
    setGithubDiscovering(true);
    const previousDiscoveredAt = githubResult?.discoveredAt ?? null;
    try {
      const onboarding = await api.discoverProjectFromGitHub(projectId);
      hydrateGitHubDiscovery(onboarding);
      if (!onboarding.freshness) {
        setFreshness({ state: "up_to_date", reason: "Repository discovery completed and persisted." });
      }
    } catch (cause) {
      let recovered = false;
      if (typeof api.getLatestProjectDiscovery === "function") {
        try {
          const latest = await api.getLatestProjectDiscovery(projectId);
          if (latest.snapshot && (!previousDiscoveredAt || latest.snapshot.discoveredAt !== previousDiscoveredAt)) {
            setFreshness(latest.freshness);
            hydrateGitHubDiscovery(latest.snapshot);
            setMessage("Repository discovery completed and loaded from the saved snapshot.");
            recovered = true;
          }
        } catch {
          // Ignore follow-up lookup errors and surface original failure.
        }
      }
      if (!recovered) {
        const msg = getErrorMessage(cause);
        setError(msg);
        if (githubResult) {
          setFreshness({ state: "refresh_failed", reason: msg });
        }
      }
    } finally {
      setGithubDiscovering(false);
    }
  }

  async function checkFreshness() {
    if (typeof api.getLatestProjectDiscovery !== "function") return;
    setCheckingFreshness(true);
    setError(null);
    try {
      const res = await api.getLatestProjectDiscovery(projectId, { checkFreshness: true });
      setFreshness(res.freshness);
      if (res.snapshot) {
        hydrateGitHubDiscovery(res.snapshot);
      } else {
        setGithubResult(null);
        setResult(null);
      }
    } catch (cause) {
      setError(getErrorMessage(cause));
    } finally {
      setCheckingFreshness(false);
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

  function buildCandidateModel(): ExpectedObservabilityModel | null {
    if (!githubResult) return null;
    const chosen = githubResult.recommendations.filter((rec) => selectedRecIds[rec.id]);
    if (chosen.length === 0) return null;
    const discoveredAppCount = (githubResult.services ?? []).filter((s) => s.role === "application").length;
    const defaultServiceId = discoveredAppCount > 1
      ? githubResult.repository.name
      : (githubResult.sourceAnalysis.serviceName ?? defaultService(githubResult.architecture.model).name);
    const serviceId = existingModel?.serviceId ?? defaultServiceId;
    const mergedRequirements = new Map((existingModel?.requirements ?? []).map((item) => [item.id, item]));
    for (const rec of chosen) {
      if (findSemanticExistingMatch(rec) !== null) continue;
      if (!mergedRequirements.has(rec.requirement.id)) {
        mergedRequirements.set(rec.requirement.id, rec.requirement);
      }
    }
    return {
      schemaVersion: "cloudpilot.expected-observability.v1",
      serviceId,
      requirements: Array.from(mergedRequirements.values())
    };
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
    const nextModel = buildCandidateModel();
    if (!nextModel) return;

    const suggestedServiceHealth: Record<string, string> = {};
    for (const [svcName, svcUrl] of Object.entries(githubResult.suggestedTargetConfig.serviceHealthUrls ?? {})) {
      const normalized = normalizeDiscoveredLocalUrl(svcUrl);
      if (normalized) suggestedServiceHealth[svcName] = normalized;
    }
    for (const svc of githubResult.services ?? []) {
      if (svc.role !== "application" || suggestedServiceHealth[svc.name]) continue;
      const hostPort = svc.portBindings?.find((b) => typeof b.publishedPort === "number")?.publishedPort;
      if (hostPort) suggestedServiceHealth[svc.name] = `http://127.0.0.1:${hostPort}`;
    }
    const mergedServiceHealth = { ...suggestedServiceHealth, ...(existingTarget.serviceHealthUrls ?? {}) };
    const selectedHealthRec =
      chosen.find((rec) => rec.requirement.signal === "health" && rec.requirement.endpoint === "/ready") ??
      chosen.find((rec) => rec.requirement.signal === "health");
    const defaultSuggestedHealth = normalizeDiscoveredLocalUrl(githubResult.suggestedTargetConfig.healthBaseUrl);
    const matchedHealthUrl = selectedHealthRec ? mergedServiceHealth[selectedHealthRec.serviceName] : undefined;
    const effectiveHealthUrl = existingTarget.healthBaseUrl
      ?? (healthUrlInput.trim() && healthUrlInput.trim() !== defaultSuggestedHealth ? healthUrlInput.trim() : (matchedHealthUrl ?? healthUrlInput.trim()));

    const nextTarget: ProjectTargetConfig = {
      ...existingTarget,
      ...(prometheusUrlInput.trim() ? { prometheusBaseUrl: prometheusUrlInput.trim() } : {}),
      ...(effectiveHealthUrl ? { healthBaseUrl: effectiveHealthUrl } : {}),
      ...(Object.keys(mergedServiceHealth).length > 0 ? { serviceHealthUrls: mergedServiceHealth } : {}),
      ...(traceUrlInput.trim() ? { traceBackendUrl: traceUrlInput.trim() } : {}),
      ...(logUrlInput.trim() ? { logBackendUrl: logUrlInput.trim() } : {}),
      ...(alertUrlInput.trim() ? { alertBackendUrl: alertUrlInput.trim() } : {}),
      ...(logServiceLabelInput.trim() ? { logServiceLabel: logServiceLabelInput.trim() } : {})
    };
    const metricConfigs = { ...(existingTarget.metricConfigs ?? {}) };
    for (const rec of chosen) {
      const existingMatchId = findSemanticExistingMatch(rec);
      const targetReqId = existingMatchId ?? rec.requirement.id;
      if (rec.requirement.signal === "metric") {
        const baseCfg = rec.metricConfig;
        const serviceName = baseCfg?.serviceName ?? rec.serviceName;
        const route = (routeOverrides[rec.id] ?? baseCfg?.route ?? "").trim();
        const method = (methodOverrides[rec.id] ?? baseCfg?.method ?? "GET").trim().toUpperCase();
        const minCount = minCountOverrides[rec.id] ?? baseCfg?.minimumCount ?? 1;
        const maxAge = maxAgeOverrides[rec.id] ?? baseCfg?.maxEvidenceAgeMs ?? 60_000;
        if (!serviceName || !route.startsWith("/") || !Number.isFinite(minCount) || minCount < 0 || !Number.isFinite(maxAge) || maxAge <= 0) {
          setError(`Metric "${rec.requirement.id}" requires a valid service, route starting with /, minimum count, and max evidence age before confirming.`);
          return;
        }
        metricConfigs[targetReqId] = {
          serviceName,
          route,
          method,
          minimumCount: Math.floor(minCount),
          maxEvidenceAgeMs: Math.floor(maxAge)
        };
      }
    }
    if (Object.keys(metricConfigs).length > 0) {
      nextTarget.metricConfigs = metricConfigs;
    }

    const addsNewRequirements = !baseModel || nextModel.requirements.length > baseModel.requirements.length;
    setSaving(true);
    try {
      // Save metric evaluation configurations before saving/merging expectedModel so metric requirements never lack selectors.
      // If a suggested telemetry URL fails network policy validation, fall back to saving metricConfigs with existingTarget.
      let urlFallbackNotice = "";
      if (
        nextTarget.prometheusBaseUrl || nextTarget.healthBaseUrl || nextTarget.serviceHealthUrls ||
        nextTarget.traceBackendUrl || nextTarget.logBackendUrl || nextTarget.alertBackendUrl ||
        nextTarget.logServiceLabel || nextTarget.metricConfigs
      ) {
        try {
          await api.saveProjectTargetConfig(projectId, nextTarget);
        } catch (targetErr) {
          if (Object.keys(metricConfigs).length > 0) {
            const safeTarget: ProjectTargetConfig = {
              ...existingTarget,
              ...(nextTarget.logServiceLabel ? { logServiceLabel: nextTarget.logServiceLabel } : {}),
              metricConfigs
            };
            await api.saveProjectTargetConfig(projectId, safeTarget);
            urlFallbackNotice = ` Metric evaluation configurations were saved, but suggested telemetry URLs were skipped (${getErrorMessage(targetErr)}). Configure telemetry endpoints below.`;
          } else {
            throw targetErr;
          }
        }
      }
      if (addsNewRequirements) {
        if (baseModel) {
          await api.mergeProjectExpectedModel(projectId, existingExpectedModel, nextModel);
        } else {
          await api.saveProjectExpectedModel(projectId, nextModel);
        }
      }
      setMessage((addsNewRequirements
        ? "Confirmed observability recommendations and metric evaluation configurations."
        : "Reconciled metric evaluation configurations for existing saved requirements.") + urlFallbackNotice);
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
  const enrichedServices = githubResult?.services ?? [];
  const appServices = enrichedServices.filter((s) => s.role === "application");
  const candidatePreviewModel = buildCandidateModel();
  const badge = freshness ? freshnessBadge(freshness.state) : null;

  return <section className="surface-panel" aria-labelledby="arch-discovery-heading">
    <div className="section-heading d-flex flex-wrap justify-content-between align-items-start gap-2">
      <div>
        <h2 id="arch-discovery-heading">Architecture &amp; observability discovery</h2>
        <p>Inspect your connected repository read-only to detect services, frameworks, endpoints, and five-signal observability recommendations without editing JSON.</p>
      </div>
      {badge && <span className={`badge ${badge.className}`}>{badge.label}</span>}
    </div>

    {existingModel && (
      <div className="alert alert-info">
        This project already has an expected model (<strong>{existingModel.requirements.length}</strong> requirement(s) for <code>{existingModel.serviceId}</code>). Confirmed recommendations merge without discarding existing requirements.
      </div>
    )}

    <div className="d-flex flex-wrap gap-2 align-items-center mb-3">
      {canUpdate && (
        <button type="button" className="btn btn-primary" disabled={githubDiscovering || discovering} onClick={() => void runGitHubDiscovery()}>
          {githubDiscovering ? "Inspecting connected GitHub repo…" : githubResult ? "Re-discover architecture" : "Discover from connected GitHub repository"}
        </button>
      )}
      {githubResult && typeof api.getLatestProjectDiscovery === "function" && (
        <button type="button" className="btn btn-outline-secondary" disabled={checkingFreshness || githubDiscovering} onClick={() => void checkFreshness()}>
          {checkingFreshness ? "Checking…" : "Check updates"}
        </button>
      )}
    </div>

    {(loadingLatest || discovering || githubDiscovering) && (
      <p className="text-muted">
        {githubDiscovering
          ? "Analyzing repository files, architecture manifests, and observability instrumentation (multi-service repositories may take a few seconds)…"
          : "Running deterministic repository & architecture discovery…"}
      </p>
    )}
    {freshness && freshness.state !== "up_to_date" && freshness.state !== "not_analyzed" && (
      <div className={`alert ${freshness.state === "outdated" ? "alert-warning" : "alert-danger"}`} role="status">
        {freshness.reason}
      </div>
    )}
    {error && <div className="alert alert-danger" role="alert">{error}</div>}
    {message && <div className="alert alert-success" role="status">{message}</div>}

    {githubResult && <div className="mt-3">
      <div className="border rounded p-3 bg-light mb-3" role="status">
        <div className="d-flex flex-wrap justify-content-between align-items-center gap-2">
          <div>
            <strong>{githubResult.repository.owner}/{githubResult.repository.name}</strong>
            {githubResult.repository.private !== undefined && (
              <span className="badge text-bg-secondary ms-2">{githubResult.repository.private ? "Private" : "Public"}</span>
            )}
          </div>
          <div className="small text-muted">
            Branch: <code>{githubResult.repository.branch ?? githubResult.repository.defaultBranch}</code>
            {" · "}Commit: <code>{githubResult.repository.commitSha.slice(0, 7)}</code>
            {githubResult.discoveredAt ? ` · Analyzed ${formatDate(githubResult.discoveredAt)}` : ""}
          </div>
        </div>
      </div>

      {githubResult.technologies && (
        <div className="row g-2 mb-3">
          <div className="col-6 col-md-3">
            <div className="border rounded p-2 bg-white h-100">
              <div className="small text-muted">Application services</div>
              <div className="fs-5 fw-semibold">{appServices.length || githubResult.architecture.model.services.length}</div>
            </div>
          </div>
          <div className="col-6 col-md-3">
            <div className="border rounded p-2 bg-white h-100">
              <div className="small text-muted">Languages</div>
              <div className="fw-semibold">{githubResult.technologies.languages.join(", ") || "Unknown"}</div>
            </div>
          </div>
          <div className="col-6 col-md-3">
            <div className="border rounded p-2 bg-white h-100">
              <div className="small text-muted">Frameworks</div>
              <div className="fw-semibold">{githubResult.technologies.frameworks.join(", ") || "None detected"}</div>
            </div>
          </div>
          <div className="col-6 col-md-3">
            <div className="border rounded p-2 bg-white h-100">
              <div className="small text-muted">Deployment</div>
              <div className="fw-semibold">{githubResult.technologies.deploymentTypes.join(", ") || "Source repository"}</div>
            </div>
          </div>
        </div>
      )}

      {enrichedServices.length > 0 ? (
        <>
          <ArchitectureDiagram services={enrichedServices} />
          {appServices.length > 0 && (
            <div className="mb-3">
              <h3 className="h6">Application services ({appServices.length})</h3>
              <div className="row g-3">
                {appServices.map((svc) => (
                  <div key={svc.id} className={appServices.length === 1 ? "col-12" : "col-lg-6"}>
                    <ServiceDiscoveryCard service={svc} />
                  </div>
                ))}
              </div>
            </div>
          )}
          {enrichedServices.some((s) => s.role !== "application") && (
            <details className="mb-3" open={appServices.length === 0}>
              <summary className="small fw-semibold">
                Supporting infrastructure &amp; telemetry components ({enrichedServices.filter((s) => s.role !== "application").length})
              </summary>
              <div className="row g-3 mt-1">
                {enrichedServices.filter((s) => s.role !== "application").map((svc) => (
                  <div key={svc.id} className="col-lg-6">
                    <ServiceDiscoveryCard service={svc} />
                  </div>
                ))}
              </div>
            </details>
          )}
        </>
      ) : result && result.model.services.length === 0 ? (
        <div className="alert alert-secondary mb-3" role="status">
          <strong>Repository analyzed — no supported application services detected.</strong>
          <p className="mb-1 mt-1 small">
            CloudPilot inspected <code>{githubResult.repository.owner}/{githubResult.repository.name}</code> (branch{" "}
            <code>{githubResult.repository.branch ?? githubResult.repository.defaultBranch}</code>, commit{" "}
            <code>{githubResult.repository.commitSha.slice(0, 7)}</code>) and saved the discovery result, but found no supported application manifests (Docker Compose, Kubernetes, Dockerfile) or Node.js/Express source files.
          </p>
          {(githubResult.technologies?.unsupportedEcosystemNotes?.length ?? 0) > 0 && (
            <ul className="small mb-1 ps-3">
              {githubResult.technologies?.unsupportedEcosystemNotes.map((note, idx) => (
                <li key={idx}>{note}</li>
              ))}
            </ul>
          )}
          <p className="mb-0 small text-muted">
            Add a Dockerfile, docker-compose.yml, or Node.js/Express application files and re-run discovery when ready.
          </p>
        </div>
      ) : null}

      {githubResult.recommendations.length > 0 && (() => {
        const grouped = new Map<string, typeof githubResult.recommendations>();
        for (const rec of githubResult.recommendations) {
          const key = rec.serviceName || "general";
          const bucket = grouped.get(key);
          if (bucket) bucket.push(rec);
          else grouped.set(key, [rec]);
        }
        const selectedTotal = githubResult.recommendations.filter((rec) => selectedRecIds[rec.id]).length;
        return (
          <div className="mb-3">
            <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-1">
              <h3 className="h6 mb-0">
                Suggested observability requirements ({githubResult.recommendations.length}) ·{" "}
                <span className="text-primary">{selectedTotal} selected</span>
              </h3>
              <div className="d-flex gap-2">
                <button
                  type="button"
                  className="btn btn-sm btn-outline-secondary"
                  onClick={() => {
                    const all: Record<string, boolean> = {};
                    for (const rec of githubResult.recommendations) all[rec.id] = findSemanticExistingMatch(rec) === null;
                    setSelectedRecIds(all);
                  }}
                >
                  Select all unsaved
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-outline-secondary"
                  onClick={() => setSelectedRecIds({})}
                >
                  Clear selection
                </button>
              </div>
            </div>
            <p className="small text-muted">
              These are automatically discovered suggestions, not yet saved unless marked <strong>Already saved</strong>. Selecting checkboxes adds new requirements; unchecking does not remove previously saved requirements (use the Observability requirements section to edit or remove saved items).
            </p>
            {Array.from(grouped.entries()).map(([groupName, recs]) => (
              <div key={groupName} className="mb-3">
                <div className="small fw-semibold text-uppercase text-muted mb-2">{groupName} ({recs.length})</div>
                {recs.map((rec) => {
                  const existingMatchId = findSemanticExistingMatch(rec);
                  const missingCfg = isMissingMetricConfig(rec, existingMatchId);
                  return (
                    <div key={rec.id} className="draft-box">
                      <div className="d-flex justify-content-between align-items-start gap-2 flex-wrap">
                        <label className="d-flex align-items-center gap-2">
                          <input
                            type="checkbox"
                            checked={Boolean(selectedRecIds[rec.id])}
                            onChange={(e) => setSelectedRecIds((prev) => ({ ...prev, [rec.id]: e.target.checked }))}
                          />
                          <strong>{rec.title}</strong>
                        </label>
                        <div className="d-flex gap-1 align-items-center flex-wrap">
                          {missingCfg
                            ? <span className="badge text-bg-warning">Missing evaluation config ({existingMatchId})</span>
                            : existingMatchId
                              ? <span className="badge text-bg-info">Already covered ({existingMatchId})</span>
                              : <span className="badge text-bg-light border">Suggested</span>}
                          {rec.instrumentationRequired && <span className="badge text-bg-warning">Setup required</span>}
                          <span className="small text-muted">[{rec.signal}] · {confidenceLabel(rec.confidence)}</span>
                        </div>
                      </div>
                      <p className="small mb-1">{rec.rationale}</p>
                      {rec.prerequisites && rec.prerequisites.length > 0 && (
                        <p className="small text-muted mb-1"><strong>Prerequisites:</strong> {rec.prerequisites.join(" · ")}</p>
                      )}
                      {rec.evidence.length > 0 && <p className="small text-muted mb-1">Evidence: {rec.evidence.map((e) => `${e.path}:${e.line}`).join(", ")}</p>}
                      {rec.humanInputsNeeded.length > 0 && <p className="small text-warning mb-1">Needs confirmation: {rec.humanInputsNeeded.join(" ")}</p>}
                      {selectedRecIds[rec.id] && rec.requirement.signal === "metric" && <div className="row g-2 mt-1">
                        <div className="col-sm-3">
                          <label className="form-label small" htmlFor={`route-${rec.id}`}>Route selector</label>
                          <input
                            id={`route-${rec.id}`}
                            type="text"
                            className="form-control form-control-sm"
                            value={routeOverrides[rec.id] ?? rec.metricConfig?.route ?? ""}
                            onChange={(e) => setRouteOverrides((prev) => ({ ...prev, [rec.id]: e.target.value }))}
                          />
                        </div>
                        <div className="col-sm-2">
                          <label className="form-label small" htmlFor={`method-${rec.id}`}>HTTP method</label>
                          <select
                            id={`method-${rec.id}`}
                            className="form-select form-select-sm"
                            value={methodOverrides[rec.id] ?? rec.metricConfig?.method ?? "GET"}
                            onChange={(e) => setMethodOverrides((prev) => ({ ...prev, [rec.id]: e.target.value }))}
                          >
                            {["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => <option key={m} value={m}>{m}</option>)}
                          </select>
                        </div>
                        <div className="col-sm-3">
                          <label className="form-label small" htmlFor={`min-count-${rec.id}`}>Minimum scan-window activity (300s)</label>
                          <input
                            id={`min-count-${rec.id}`}
                            type="number"
                            min={0}
                            className="form-control form-control-sm"
                            value={minCountOverrides[rec.id] ?? rec.metricConfig?.minimumCount ?? 1}
                            onChange={(e) => setMinCountOverrides((prev) => ({ ...prev, [rec.id]: Number(e.target.value) }))}
                          />
                        </div>
                        <div className="col-sm-4">
                          <label className="form-label small" htmlFor={`max-age-${rec.id}`}>Max evidence age (ms)</label>
                          <input
                            id={`max-age-${rec.id}`}
                            type="number"
                            min={1000}
                            className="form-control form-control-sm"
                            value={maxAgeOverrides[rec.id] ?? rec.metricConfig?.maxEvidenceAgeMs ?? 60000}
                            onChange={(e) => setMaxAgeOverrides((prev) => ({ ...prev, [rec.id]: Number(e.target.value) }))}
                          />
                        </div>
                      </div>}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        );
      })()}

      {candidatePreviewModel && (() => {
        const selectedNewCount = githubResult.recommendations.filter((rec) => selectedRecIds[rec.id] && findSemanticExistingMatch(rec) === null).length;
        return (
          <details className="mb-3">
            <summary className="small fw-semibold">
              Preview expected observability model (adding {selectedNewCount} new · {candidatePreviewModel.requirements.length} total after merge)
            </summary>
            <pre className="small bg-light border rounded p-2 mt-2 mb-0">{formatJson(candidatePreviewModel)}</pre>
          </details>
        );
      })()}

      {canUpdate && githubResult.recommendations.length > 0 && <div className="d-flex flex-wrap gap-2 mb-3">
        <button type="button" className="btn btn-primary" disabled={saving} onClick={() => void confirmOnboardingRecommendations()}>
          {saving ? "Saving confirmed requirements…" : "Confirm selected requirements"}
        </button>
      </div>}

      <details className="mb-3">
        <summary className="small fw-semibold">Source evidence &amp; diagnostics ({(githubResult.sourceEvidence?.length ?? githubResult.facts.length)} items)</summary>
        <div className="mt-2">
          {githubResult.facts.length > 0 && (
            <ul className="small mb-2">
              {githubResult.facts.map((fact) => <li key={fact.id}>
                <strong>[{fact.category}]</strong> {fact.summary}
                {fact.evidence[0] && <span className="text-muted"> — {fact.evidence[0].path}{fact.evidence[0].line ? `:${fact.evidence[0].line}` : ""}</span>}
              </li>)}
            </ul>
          )}
          {githubResult.diagnostics.length > 0 && (
            <ul className="small text-muted mb-0">
              {githubResult.diagnostics.map((d, idx) => <li key={idx}>{d}</li>)}
            </ul>
          )}
        </div>
      </details>

      <details className="draft-box mb-3">
        <summary className="small fw-semibold">Advanced telemetry &amp; target settings</summary>
        <p className="small text-muted mt-2">Configure telemetry endpoints and Loki stream labels that cannot be inferred automatically.</p>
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
            <input id="onboarding-log-url" className="form-control form-control-sm" placeholder="http://127.0.0.1:3100"
              value={logUrlInput} onChange={(e) => setLogUrlInput(e.target.value)} />
          </div>
          <div>
            <label className="form-label small" htmlFor="onboarding-alert-url">Alert rules base URL</label>
            <input id="onboarding-alert-url" className="form-control form-control-sm" placeholder="Defaults to Prometheus URL"
              value={alertUrlInput} onChange={(e) => setAlertUrlInput(e.target.value)} />
          </div>
        </div>
        {githubResult.humanInputs.length > 0 && <ul className="small text-muted mt-2 mb-0">
          {githubResult.humanInputs.map((item) => <li key={item.key}><strong>{item.label}:</strong> {item.reason}</li>)}
        </ul>}
      </details>
    </div>}

    <details className="mt-3">
      <summary className="small fw-semibold">Advanced: Upload local Compose or Kubernetes YAML manifests</summary>
      <div className="mt-2">
        <label className="form-label" htmlFor="manifest-upload">YAML manifest files</label>
        <input id="manifest-upload" type="file" accept=".yaml,.yml" multiple className="form-control" disabled={!canUpdate || discovering || githubDiscovering} onChange={(e) => void onFiles(e)} />
      </div>

      {result && !githubResult && <div className="mt-3">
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
        {result.model.services.length > 0 && <><h3>Manifest recommendation templates (requires exact metric/endpoint input)</h3>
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
          </div></>}
        {draftText && <div className="mt-3">
          <label className="form-label" htmlFor="expected-model-draft">Expected model draft (explicit confirmation required)</label>
          <textarea id="expected-model-draft" className="form-control font-monospace" rows={10} value={draftText}
            onChange={(e) => setDraftText(e.target.value)} disabled={!canUpdate} />
          <div className="form-actions">
            <button type="button" className="btn btn-primary" disabled={!canSave || saving} onClick={() => void saveDraft()}>{saving ? "Saving…" : "Confirm and save expected model"}</button>
          </div>
        </div>}
      </div>}
    </details>
  </section>;
}
