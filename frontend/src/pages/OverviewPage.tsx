import { useEffect, useState, type ReactNode } from "react";
import { ArrowRight, FolderPlus, HeartPulse, Server } from "lucide-react";
import { Link } from "react-router-dom";
import { useApi } from "../api/ApiProvider";
import { useOptionalAuth } from "../auth/AuthProvider";
import type { HealthResponse } from "../types/api";
import { Loading } from "../components/Feedback";
import { PageHeading, SectionHeading } from "../layouts/AppShell";

export function OverviewPage() {
  const api = useApi();
  const auth = useOptionalAuth();
  const [health, setHealth] = useState<{ live?: HealthResponse; ready?: HealthResponse; error?: string }>({});
  const [loading, setLoading] = useState(true);
  const [hasProjects, setHasProjects] = useState<boolean | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const listProjectsPromise = typeof api.listProjects === "function"
      ? api.listProjects({ signal: controller.signal })
      : Promise.resolve(null);
    void Promise.allSettled([api.liveness(controller.signal), api.readiness(controller.signal), listProjectsPromise])
      .then(([live, ready, projects]) => {
        if (controller.signal.aborted) return;
        setHealth({
          ...(live.status === "fulfilled" ? { live: live.value } : { error: "Liveness check unavailable." }),
          ...(ready.status === "fulfilled" ? { ready: ready.value } : { error: "Readiness check unavailable." })
        });
        if (projects.status === "fulfilled" && projects.value) {
          setHasProjects(projects.value.items.length > 0);
        }
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [api]);

  const workspaceOrg = auth?.organizations?.[0] ?? null;
  const userName = auth?.account?.name || auth?.account?.username;

  return <>
    <PageHeading title="Overview" description="A live view of the CloudPilot API and workspace entry points." />
    {workspaceOrg && (
      <div className="overview-note mb-3">
        <div>
          <span className="eyebrow">ACTIVE WORKSPACE</span>
          <h2>{workspaceOrg.displayName}</h2>
          <p className="mb-0">
            {userName ? `Signed in as ${userName} · ` : ""}
            Role: <strong>{workspaceOrg.role}</strong>
            {auth?.authProvider === "github" ? " · GitHub personal workspace" : ""}
          </p>
        </div>
        {hasProjects === false && (
          <Link className="btn btn-primary" to="/projects"><FolderPlus size={15} /> Create a project</Link>
        )}
      </div>
    )}
    <div className="overview-status-panel">
      <SectionHeading title="Service health" detail="Reported by the configured CloudPilot API." />
      {loading ? <Loading label="Checking service health" /> : <div className="health-grid">
        <HealthLine icon={<HeartPulse size={17} />} label="Liveness" status={health.live?.status ?? "unavailable"} />
        <HealthLine icon={<Server size={17} />} label="Readiness" status={health.ready?.status ?? "unavailable"} />
      </div>}
      {health.error && <p className="small text-muted mt-3 mb-0">{health.error}</p>}
    </div>
    <div className="overview-note">
      <div>
        <span className="eyebrow">WORKSPACE</span>
        <h2>{hasProjects === false ? "Create your first project" : "Start with a project"}</h2>
        <p>{hasProjects === false
          ? "Create a project in your personal workspace, then connect your GitHub repository to run observability scans and remediations."
          : "Open a project to review its scan history, findings, and available remediation records."}</p>
      </div>
      <Link className="btn btn-outline-primary" to="/projects">
        {hasProjects === false ? "Create project" : "Browse projects"} <ArrowRight size={15} />
      </Link>
    </div>
    <p className="data-provenance-note">No aggregate counts are shown because the API does not provide an aggregate dashboard endpoint.</p>
  </>;
}

function HealthLine({ icon, label, status }: { icon: ReactNode; label: string; status: string }) {
  const ok = status === "ok" || status === "ready";
  return <div className="health-line"><div className="health-icon">{icon}</div><div><span>{label}</span><strong className={ok ? "text-success" : "text-secondary"}>{status}</strong></div><span className={`health-indicator ${ok ? "up" : "down"}`} /></div>;
}
