import type { ClassifiedDependency, EnrichedDiscoveredService, ParsedPortMapping } from "../types/architecture";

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

function relationLabel(dep: ClassifiedDependency): string {
  if (dep.relationship === "data_store") return "data store";
  if (dep.relationship === "cache_store") return "cache";
  if (dep.relationship === "message_broker") return "broker";
  return "depends_on (startup)";
}

export function ArchitectureDiagram({ services }: { services: EnrichedDiscoveredService[] }) {
  if (services.length === 0) return null;

  const appServices = services.filter((s) => s.role === "application");
  const dataAndInfra = services.filter((s) => s.role === "database" || s.role === "cache" || s.role === "broker" || s.role === "infrastructure");
  const monitoringServices = services.filter((s) => s.role === "monitoring");
  const infraServices = [...dataAndInfra, ...monitoringServices];
  const edges = services.flatMap((svc) =>
    svc.dependencies.map((dep) => ({ from: svc.name, dep }))
  );

  return (
    <div className="draft-box mb-3" aria-labelledby="architecture-diagram-heading">
      <div className="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-2">
        <h3 id="architecture-diagram-heading" className="h6 mb-0">Architecture diagram</h3>
        <span className="small text-muted">
          Derived strictly from declared manifests &amp; source bindings (does not imply runtime traffic)
        </span>
      </div>

      <div className="row g-3 align-items-stretch">
        <div className={infraServices.length > 0 ? "col-md-6" : "col-12"}>
          <div className="border rounded p-2 h-100 bg-light">
            <div className="small fw-semibold text-uppercase text-muted mb-2">Application services</div>
            <div className="d-flex flex-column gap-2">
              {appServices.map((svc) => (
                <div key={svc.id} className="border rounded p-2 bg-white">
                  <div className="d-flex justify-content-between align-items-center gap-2 flex-wrap">
                    <strong>{svc.name}</strong>
                    <span className="badge text-bg-primary">
                      {[...svc.frameworks, ...svc.languages].slice(0, 2).join(" · ") || svc.deploymentType}
                    </span>
                  </div>
                  {svc.portBindings.length > 0 && (
                    <div className="small text-muted mt-1">
                      Ports: {svc.portBindings.map(formatPort).join(", ")}
                    </div>
                  )}
                  {svc.dependencies.length > 0 && (
                    <div className="small text-muted mt-1">
                      Links → {svc.dependencies.map((d) => `${d.target} [${relationLabel(d)}]`).join(", ")}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>

        {infraServices.length > 0 && (
          <div className="col-md-6">
            <div className="border rounded p-2 h-100 bg-light">
              <div className="small fw-semibold text-uppercase text-muted mb-2">Supporting infrastructure &amp; telemetry</div>
              {dataAndInfra.length > 0 && (
                <div className="mb-2">
                  <div className="small text-muted fw-semibold mb-1">Data, cache, broker &amp; init</div>
                  <div className="d-flex flex-column gap-2">
                    {dataAndInfra.map((svc) => (
                      <div key={svc.id} className="border rounded p-2 bg-white">
                        <div className="d-flex justify-content-between align-items-center gap-2 flex-wrap">
                          <strong>{svc.name}</strong>
                          <span className="badge text-bg-secondary">{svc.role}</span>
                        </div>
                        {svc.image && <div className="small text-muted mt-1">{svc.image}</div>}
                        {svc.portBindings.length > 0 && (
                          <div className="small text-muted mt-1">
                            Ports: {svc.portBindings.map(formatPort).join(", ")}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {monitoringServices.length > 0 && (
                <div>
                  <div className="small text-muted fw-semibold mb-1">Telemetry &amp; observability stack</div>
                  <div className="d-flex flex-column gap-2">
                    {monitoringServices.map((svc) => (
                      <div key={svc.id} className="border rounded p-2 bg-white">
                        <div className="d-flex justify-content-between align-items-center gap-2 flex-wrap">
                          <strong>{svc.name}</strong>
                          <span className="badge text-bg-secondary">{svc.role}</span>
                        </div>
                        {svc.image && <div className="small text-muted mt-1">{svc.image}</div>}
                        {svc.portBindings.length > 0 && (
                          <div className="small text-muted mt-1">
                            Ports: {svc.portBindings.map(formatPort).join(", ")}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {edges.length > 0 && (
        <div className="mt-2 small text-muted">
          <strong>Dependency links:</strong>{" "}
          {edges.map((e) => `${e.from} → ${e.dep.target} (${relationLabel(e.dep)})`).join(" · ")}
        </div>
      )}

      <details className="mt-2">
        <summary className="small text-muted">Accessible architecture text summary</summary>
        <ul className="small mt-2 mb-0" aria-label="Architecture text summary">
          {services.map((svc) => (
            <li key={svc.id}>
              <strong>{svc.name}</strong> ({svc.role}, {svc.deploymentType})
              {svc.portBindings.length > 0 ? ` exposes ${svc.portBindings.map(formatPort).join(", ")}` : ""}
              {svc.dependencies.length > 0
                ? `; declared dependencies: ${svc.dependencies.map((d) => `${d.target} (${relationLabel(d)})`).join(", ")}`
                : ""}
            </li>
          ))}
          {edges.length === 0 && infraServices.length === 0 && (
            <li>Single-service deployment with no declared inter-service dependencies.</li>
          )}
        </ul>
      </details>
    </div>
  );
}
