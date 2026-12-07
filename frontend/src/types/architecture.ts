export type ArchitectureDiscoveryStatus = "success" | "partial" | "unsupported" | "invalid";

export interface DiscoveredService {
  id: string;
  name: string;
  workloadType: "compose-service" | "kubernetes-workload";
  image?: string;
  buildContext?: string;
  ports: string[];
  dependencies: string[];
  source: { file: string; format: "docker-compose" | "kubernetes"; documentIndex?: number };
}

export interface DiscoveredResource {
  id: string;
  name: string;
  resourceType: "compose-volume" | "compose-network" | "kubernetes-resource";
  kind?: string;
  ports: string[];
  source: { file: string; format: "docker-compose" | "kubernetes"; documentIndex?: number };
}

export interface ArchitectureDiscoveryResult {
  status: ArchitectureDiscoveryStatus;
  model: { schemaVersion: "cloudpilot.architecture.v1"; services: DiscoveredService[]; resources: DiscoveredResource[] };
  diagnostics: Array<{ code: string; severity: "info" | "warning" | "error"; message: string; file?: string }>;
}

export interface ArchitectureServiceDraft {
  service: DiscoveredService;
  expectedModel: import("./api").ExpectedObservabilityModel;
}

export interface SourceObservabilityAnalysis {
  status: "success" | "partial" | "unsupported" | "invalid";
  sourceDigest: string;
  serviceName?: string;
  routes: Array<{ method: string; path: string; evidence: { path: string; line: number; claim: string } }>;
  expectedModel: import("./api").ExpectedObservabilityModel;
  metricConfigs: Record<string, { serviceName: string; route: string; method: string; minimumCount: number; maxEvidenceAgeMs: number }>;
  evidenceByRequirement: Record<string, Array<{ path: string; line: number; claim: string }>>;
  findings: Array<{ id: string; ruleId: string; severity: "low" | "medium" | "high"; status: "gap" | "incomplete"; title: string; expected: string; observed: string; risk: string; evidence: Array<{ path: string; line: number; claim: string }> }>;
  diagnostics: string[];
  saved?: boolean;
}

export interface OnboardingDiscoveredFact {
  id: string;
  category: "service" | "route" | "metric" | "health" | "log" | "trace" | "alert" | "telemetry_target";
  serviceName?: string;
  summary: string;
  evidence: Array<{ path: string; line: number; claim: string }>;
}

export type ServiceRole = "application" | "database" | "cache" | "broker" | "monitoring" | "infrastructure";

export interface ParsedPortMapping {
  raw: string;
  hostIp?: string;
  publishedPort?: number;
  targetPort?: number;
  protocol: "tcp" | "udp";
}

export type SignalAssessmentStatus =
  | "source_detected"
  | "instrumentation_declared"
  | "collector_configured"
  | "not_detected"
  | "setup_recommended"
  | "needs_confirmation"
  | "unsupported";

export interface SignalAssessment {
  status: SignalAssessmentStatus;
  summary: string;
  prerequisites: string[];
  evidence: Array<{ path: string; line: number; claim: string }>;
}

export interface DiscoveredEndpoint {
  method: string;
  path: string;
  kind: "health" | "readiness" | "liveness" | "metrics" | "api";
  evidence: { path: string; line: number; claim: string };
}

export interface ClassifiedDependency {
  target: string;
  relationship: "startup_dependency" | "data_store" | "cache_store" | "message_broker";
  evidence?: { path: string; line: number; claim: string };
}

export interface EnrichedDiscoveredService {
  id: string;
  name: string;
  role: ServiceRole;
  workloadType: "compose-service" | "kubernetes-workload" | "source-service";
  deploymentType: string;
  image?: string;
  buildContext?: string;
  languages: string[];
  runtimes: string[];
  frameworks: string[];
  ports: string[];
  portBindings: ParsedPortMapping[];
  dependencies: ClassifiedDependency[];
  endpoints: DiscoveredEndpoint[];
  observabilityAssessment: Record<"health" | "metrics" | "logs" | "traces" | "alerts", SignalAssessment>;
  source: { file: string; format: string };
}

export interface DetectedTechnologyProfile {
  languages: string[];
  runtimes: string[];
  frameworks: string[];
  packageManagers: string[];
  deploymentTypes: string[];
  entryPoints: string[];
  manifests: string[];
  fullSourceAnalysisSupported: boolean;
  unsupportedEcosystemNotes: string[];
  evidence: Array<{ path: string; line: number; claim: string }>;
}

export type DiscoveryFreshnessState =
  | "not_analyzed"
  | "up_to_date"
  | "outdated"
  | "refresh_failed"
  | "authorization_unavailable";

export interface DiscoveryFreshnessMetadata {
  state: DiscoveryFreshnessState;
  reason: string;
  latestCommitSha?: string;
}

export interface OnboardingRecommendation {
  id: string;
  signal: "metric" | "log" | "trace" | "health" | "alert";
  serviceName: string;
  title: string;
  rationale: string;
  confidence: "high" | "medium" | "needs_input";
  selectedByDefault: boolean;
  instrumentationRequired?: boolean;
  prerequisites?: string[];
  requirement: import("./api").ExpectedObservabilityModel["requirements"][number];
  metricConfig?: {
    serviceName: string;
    route: string;
    method: string;
    minimumCount: number;
    maxEvidenceAgeMs: number;
  };
  evidence: Array<{ path: string; line: number; claim: string }>;
  humanInputsNeeded: string[];
}

export interface OnboardingHumanInput {
  key: string;
  label: string;
  reason: string;
  suggestedValue?: string;
  requiredBeforeScan: boolean;
}

export interface GitHubOnboardingDiscoveryResult {
  engineVersion?: string;
  status: "success" | "partial" | "unsupported" | "invalid";
  sourceDigest: string;
  technologies?: DetectedTechnologyProfile;
  services?: EnrichedDiscoveredService[];
  repository: {
    owner: string;
    name: string;
    private?: boolean;
    branch?: string;
    defaultBranch: string;
    commitSha: string;
    githubRepositoryId: string;
  };
  architecture: ArchitectureDiscoveryResult;
  sourceAnalysis: SourceObservabilityAnalysis;
  facts: OnboardingDiscoveredFact[];
  recommendations: OnboardingRecommendation[];
  sourceEvidence?: Array<{ path: string; line: number; claim: string }>;
  suggestedTargetConfig: {
    prometheusBaseUrl?: string;
    healthBaseUrl?: string;
    serviceHealthUrls?: Record<string, string>;
    traceBackendUrl?: string;
    logBackendUrl?: string;
    logServiceLabel?: string;
    alertBackendUrl?: string;
    metricConfigs: Record<string, {
      serviceName: string;
      route: string;
      method: string;
      minimumCount: number;
      maxEvidenceAgeMs: number;
    }>;
  };
  humanInputs: OnboardingHumanInput[];
  diagnostics: string[];
  discoveredAt?: string;
  freshness?: DiscoveryFreshnessMetadata;
}

export interface PersistedDiscoveryResponse {
  snapshot: GitHubOnboardingDiscoveryResult | null;
  freshness: DiscoveryFreshnessMetadata;
  discoveredAt: string | null;
}
