import { useEffect, useState } from "react";
import { useApi } from "../api/ApiProvider";
import type { WorkerOperationalStatus } from "../types/api";

export function WorkerStatusBanner() {
  const api = useApi();
  const [status, setStatus] = useState<WorkerOperationalStatus | null>(null);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const refresh = () => { void api.getWorkerStatus(controller.signal)
      .then((value) => { if (active) setStatus(value); })
      .catch(() => { if (active) setStatus(null); }); };
    refresh();
    const timer = window.setInterval(refresh, 5_000);
    return () => { active = false; controller.abort(); window.clearInterval(timer); };
  }, [api]);
  const available = status?.enabled && ["idle", "polling", "executing"].includes(status.state);
  return <div className={available ? "alert alert-success" : "alert alert-warning"} role="status">
    <strong>Remediation execution:</strong> {status ? `${status.state}${available ? " — approved artifacts are picked up automatically" : " — automatic execution is unavailable"}` : "status unavailable"}.
    {status?.lastPollAt && <span> Last successful poll: {new Date(status.lastPollAt).toLocaleString()}.</span>}
  </div>;
}
