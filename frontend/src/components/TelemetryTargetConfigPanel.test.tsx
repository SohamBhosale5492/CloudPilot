import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TelemetryTargetConfigPanel } from "./TelemetryTargetConfigPanel";

const { api } = vi.hoisted(() => ({ api: { saveProjectTargetConfig: vi.fn() } }));
vi.mock("../api/ApiProvider", () => ({ useApi: () => api }));

describe("TelemetryTargetConfigPanel", () => {
  afterEach(cleanup);
  beforeEach(() => api.saveProjectTargetConfig.mockResolvedValue(undefined));

  it("keeps current targets until explicit save and saves the edited supported configuration", async () => {
    const current = { prometheusBaseUrl: "http://127.0.0.1:9090" };
    const onSaved = vi.fn();
    render(<TelemetryTargetConfigPanel projectId="p1" current={current} expectedModel={{ requirements: [{ id: "requests", signal: "metric" }] }} canUpdate onSaved={onSaved} />);
    expect(screen.getByText("Prometheus: configured")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit telemetry targets" }));
    const editor = screen.getByLabelText("Target configuration JSON");
    expect(JSON.parse((editor as HTMLTextAreaElement).value)).toEqual(current);
    expect(api.saveProjectTargetConfig).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Load Phase 01 local lab example" }));
    const example = JSON.parse((editor as HTMLTextAreaElement).value);
    expect(example.prometheusBaseUrl).toBe("http://127.0.0.1:9090");
    expect(example.metricConfigs.requests.serviceName).toBe("demo-service");
    fireEvent.click(screen.getByRole("button", { name: "Save telemetry targets" }));
    await waitFor(() => expect(api.saveProjectTargetConfig).toHaveBeenCalledTimes(1));
    expect(api.saveProjectTargetConfig).toHaveBeenCalledWith("p1", example);
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(current.prometheusBaseUrl).toBe("http://127.0.0.1:9090");
  });

  it("allows configuring Loki URL, Loki service label, and Jaeger URL through structured UI controls while preserving existing targets", async () => {
    const current = {
      prometheusBaseUrl: "http://127.0.0.1:9090",
      healthBaseUrl: "http://127.0.0.1:4002",
    };
    const onSaved = vi.fn();
    render(<TelemetryTargetConfigPanel projectId="p1" current={current} expectedModel={null} canUpdate onSaved={onSaved} />);
    expect(screen.getByText(/service_name \(default\)/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit telemetry targets" }));
    fireEvent.change(screen.getByLabelText("Loki log backend URL"), { target: { value: "http://127.0.0.1:3100" } });
    fireEvent.change(screen.getByLabelText("Loki service label"), { target: { value: "service" } });
    fireEvent.change(screen.getByLabelText("Jaeger trace backend URL"), { target: { value: "http://127.0.0.1:16686" } });
    fireEvent.click(screen.getByRole("button", { name: "Save telemetry targets" }));
    await waitFor(() => expect(api.saveProjectTargetConfig).toHaveBeenCalledTimes(1));
    expect(api.saveProjectTargetConfig).toHaveBeenCalledWith("p1", {
      prometheusBaseUrl: "http://127.0.0.1:9090",
      healthBaseUrl: "http://127.0.0.1:4002",
      logBackendUrl: "http://127.0.0.1:3100",
      logServiceLabel: "service",
      traceBackendUrl: "http://127.0.0.1:16686",
    });
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("blocks unsupported telemetry targets and does not offer editing to viewers", () => {
    render(<TelemetryTargetConfigPanel projectId="p1" current={null} expectedModel={null} canUpdate={false} onSaved={() => undefined} />);
    expect(screen.queryByRole("button", { name: "Edit telemetry targets" })).not.toBeInTheDocument();
    expect(screen.getByText(/Logs and alerts remain unknown unless an inspector is configured/)).toBeInTheDocument();
    expect(screen.getByText("Your role cannot change project telemetry targets.")).toBeInTheDocument();
  });
});
