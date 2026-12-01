import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type WorkerState = "idle" | "polling" | "executing" | "error" | "draining";
export interface WorkerHeartbeat { at: string; pid: number; state: WorkerState; lastPollAt: string | null }
export interface WorkerOperationalStatus {
  enabled: boolean;
  state: WorkerState | "disabled" | "stopped" | "unavailable";
  lastPollAt: string | null;
  observedAt: string | null;
}

export function workerStateDirectory(): string | null {
  return process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "CloudPilot", "remediation-worker") : null;
}

export function publishWorkerHeartbeat(directory: string, heartbeat: WorkerHeartbeat): void {
  writeFileSync(join(directory, "worker-status.json"), JSON.stringify(heartbeat), { encoding: "utf8", mode: 0o600 });
}

export function readWorkerOperationalStatus(directory = workerStateDirectory(), now = Date.now()): WorkerOperationalStatus {
  const unavailable: WorkerOperationalStatus = { enabled: false, state: "unavailable", lastPollAt: null, observedAt: null };
  if (!directory) return unavailable;
  const enabled = existsSync(join(directory, "execution.enabled"));
  if (!enabled || existsSync(join(directory, "stop.requested"))) return { ...unavailable, enabled: false, state: "disabled" };
  if (existsSync(join(directory, "stack.paused"))) return { ...unavailable, enabled: true, state: "stopped" };
  try {
    const value: unknown = JSON.parse(readFileSync(join(directory, "worker-status.json"), "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) return { ...unavailable, enabled: true };
    const item = value as Partial<WorkerHeartbeat>;
    const age = Date.parse(item.at ?? "");
    if (!Number.isFinite(age) || age > now + 5_000 || now - age > 10_000 ||
        !["idle", "polling", "executing", "error", "draining"].includes(item.state ?? "")) return { ...unavailable, enabled: true };
    return { enabled: true, state: item.state!, lastPollAt: typeof item.lastPollAt === "string" ? item.lastPollAt : null, observedAt: item.at! };
  } catch { return { ...unavailable, enabled: true }; }
}
