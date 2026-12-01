import { useState } from "react";
import type { EnrichedDiscoveredService, ParsedPortMapping, SignalAssessmentStatus } from "../types/architecture";

function formatPort(p: ParsedPortMapping): string {
  if (p.publishedPort !== undefined && p.targetPort !== undefined) {
    const host = p.hostIp ? `${p.hostIp}:` : "";
    return `${host}${p.publishedPort} → ${p.targetPort}/${p.protocol}`;
  }
  if (p.targetPort !== undefined) {
    return `${p.targetPort}/${p.protocol}`;
  }
  return p.raw;
}

function signalBadgeClass(status: SignalAssessmentStatus): string {
  if (status === "instrumentation_declared" || status === "collector_configured") return "text-bg-success";
  if (status === "source_detected") return "text-bg-info";
  if (status === "setup_recommended" || status === "needs_confirmation") return "text-bg-warning";
  return "text-bg-secondary";
}

function signalStatusLabel(status: SignalAssessmentStatus): string {
  if (status === "source_detected") return "Source detected";
  if (status === "instrumentation_declared") return "Instrumented";
  if (status === "collector_configured") return "Configured";
  if (status === "setup_recommended") return "Setup recommended";
  if (status === "needs_confirmation") return "Needs input";
  if (status === "not_detected") return "Not detected";
  return "Unsupported";
}

export function ServiceDiscoveryCard({ service }: { service: EnrichedDiscoveredService }) {
  const [showAllEndpoints, setShowAllEndpoints] = useState(false);
  const stackBadges = [...service.frameworks, ...service.languages, ...service.runtimes];
  const visibleEndpoints = showAllEndpoints ? service.endpoints : service.endpoints.slice(0, 8);

  return (
    <div className="border rounded p-3 bg-white h-100">
      <div className="d-flex justify-content-between align-items-start gap-2 flex-wrap mb-2">
        <div>
          <h4 className="h6 mb-1">{service.name}</h4>
          <div className="small text-muted">
            {service.role} · {service.deploymentType} · <code>{service.source.file}</code>
          </div>
        </div>
        <div className="d-flex flex-wrap gap-1">
          {stackBadges.map((item) => (
            <span key={item} className="badge text-bg-light border">{item}</span>
          ))}
        </div>
      </div>

      {service.image && (
        <p className="small text-muted mb-2">
          <strong>Image:</strong> <code>{service.image}</code>
        </p>
      )}

      {service.portBindings.length > 0 && (
        <div className="mb-2">
          <div className="small fw-semibold">Ports</div>
          <div className="d-flex flex-wrap gap-1 mt-1">
            {service.portBindings.map((pb, idx) => (
              <span key={`${pb.raw}-${idx}`} className="badge text-bg-light border">
                {formatPort(pb)}
              </span>
            ))}
          </div>
        </div>
      )}

      {service.endpoints.length > 0 && (
        <div className="mb-2">
          <div className="small fw-semibold">Detected endpoints ({service.endpoints.length})</div>
          <ul className="small mb-0 ps-3 mt-1">
            {visibleEndpoints.map((ep, idx) => (
              <li key={`${ep.method}-${ep.path}-${idx}`}>
                <code>{ep.method} {ep.path}</code>{" "}
                <span className="text-muted">({ep.kind} · {ep.evidence.path}:{ep.evidence.line})</span>
              </li>
            ))}
          </ul>
          {service.endpoints.length > 8 && (
            <button
              type="button"
              className="btn btn-link btn-sm p-0 mt-1"
              onClick={() => setShowAllEndpoints((prev) => !prev)}
            >
              {showAllEndpoints ? "Show fewer endpoints" : `Show all ${service.endpoints.length} endpoints`}
            </button>
          )}
        </div>
      )}

      {service.dependencies.length > 0 && (
        <div className="mb-2">
          <div className="small fw-semibold">Declared dependencies</div>
          <div className="small text-muted">
            {service.dependencies.map((d) => `${d.target} (${d.relationship.replace(/_/g, " ")})`).join(", ")}
          </div>
        </div>
      )}

      <div>
        <div className="small fw-semibold mb-1">Observability assessment (source analysis)</div>
        <div className="d-flex flex-wrap gap-1">
          {(["health", "metrics", "logs", "traces", "alerts"] as const).map((sig) => {
            const assessment = service.observabilityAssessment[sig];
            return (
              <span key={sig} className={`badge ${signalBadgeClass(assessment.status)}`} title={assessment.summary}>
                {sig}: {signalStatusLabel(assessment.status)}
              </span>
            );
          })}
        </div>
      </div>
    </div>
  );
}
