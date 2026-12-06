import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildRequirementChange, RequirementEditor } from "./RequirementEditor";
import type { ExpectedObservabilityModel } from "../types/api";

const { api } = vi.hoisted(() => ({ api: { getProject: vi.fn(), saveProjectTargetConfig: vi.fn(), saveProjectExpectedModel: vi.fn() } }));
vi.mock("../api/ApiProvider", () => ({ useApi: () => api }));

const model: ExpectedObservabilityModel = {
  schemaVersion: "cloudpilot.expected-observability.v1", serviceId: "demo-store",
  requirements: [{ id: "existing-health", signal: "health", kind: "http", endpoint: "/ready" }],
};
const draft = {
  id: "orders-placed", signal: "metric" as const, metricName: "store_orders_placed_total",
  dimensions: "service, route, method", serviceName: "order-service", route: "/orders", method: "POST",
  minimumCount: "1", maxEvidenceAgeMs: "300000", fields: "", endpoint: "", associatedSignal: "metric", condition: "", severity: "warning",
};

describe("structured requirement changes", () => {
  afterEach(() => { cleanup(); vi.clearAllMocks(); });
  it("adds a business metric and matching evaluation config without replacing existing requirements", () => {
    const result = buildRequirementChange(model, { prometheusBaseUrl: "http://127.0.0.1:9090" }, draft);
    expect(result.model.serviceId).toBe("demo-store");
    expect(result.model.requirements).toEqual([
      model.requirements[0],
      { id: "orders-placed", signal: "metric", metricName: "store_orders_placed_total", dimensions: ["service", "route", "method"] },
    ]);
    expect(result.target.metricConfigs?.["orders-placed"]).toEqual({
      serviceName: "order-service", route: "/orders", method: "POST", minimumCount: 1, maxEvidenceAgeMs: 300000,
    });
  });
  it("rejects duplicate IDs, semantic duplicates, and invalid selectors", () => {
    expect(() => buildRequirementChange(model, {}, { ...draft, id: "existing-health" })).toThrow("already exists");
    expect(() => buildRequirementChange(model, {}, { ...draft, id: "dup-health", signal: "health", serviceName: "", endpoint: "/ready" })).toThrow("equivalent requirement");
    expect(() => buildRequirementChange(model, {}, { ...draft, route: "orders" })).toThrow();
    expect(() => buildRequirementChange(model, {}, { ...draft, method: "WRONG" })).toThrow();
  });
  it("edits and removes stale metric config when changing signal", () => {
    const initial = buildRequirementChange(model, {}, draft);
    const changed = buildRequirementChange(initial.model, initial.target, { ...draft, signal: "health", endpoint: "/ready" }, draft.id);
    expect(changed.model.requirements).toHaveLength(2);
    expect(changed.target.metricConfigs?.[draft.id]).toBeUndefined();
  });
  it("persists a confirmed metric through authenticated project APIs and refreshes the project", async () => {
    const target = { prometheusBaseUrl: "http://127.0.0.1:9090" };
    api.getProject.mockResolvedValue({ expectedModel: model, targetConfig: target });
    api.saveProjectTargetConfig.mockResolvedValue(undefined);
    api.saveProjectExpectedModel.mockResolvedValue(undefined);
    const saved = vi.fn();
    render(<RequirementEditor projectId="project-1" model={model} targetConfig={target} canUpdate onSaved={saved} />);
    expect(screen.queryByLabelText("Requirement ID")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Add custom requirement" }));
    fireEvent.change(screen.getByLabelText("Requirement ID"), { target: { value: draft.id } });
    fireEvent.change(screen.getByLabelText("Prometheus metric name"), { target: { value: draft.metricName } });
    fireEvent.change(screen.getByLabelText("Service label value"), { target: { value: draft.serviceName } });
    fireEvent.change(screen.getByLabelText("Route selector"), { target: { value: draft.route } });
    fireEvent.click(screen.getByRole("button", { name: "Add requirement" }));
    await waitFor(() => expect(saved).toHaveBeenCalledOnce());
    expect(api.saveProjectTargetConfig).toHaveBeenCalledWith("project-1", expect.objectContaining({ metricConfigs: expect.objectContaining({ "orders-placed": expect.objectContaining({ serviceName: "order-service" }) }) }));
    expect(api.saveProjectExpectedModel).toHaveBeenCalledWith("project-1", expect.objectContaining({ requirements: expect.arrayContaining([expect.objectContaining({ id: "orders-placed", metricName: "store_orders_placed_total" })]) }));
    expect(api.saveProjectTargetConfig.mock.invocationCallOrder[0]!).toBeLessThan(api.saveProjectExpectedModel.mock.invocationCallOrder[0]!);
  });
  it("adds and edits structured log and trace requirements with service identification", () => {
    const logResult = buildRequirementChange(model, {}, {
      ...draft,
      id: "order_service_structured_logs",
      signal: "log",
      serviceName: "order-service",
      fields: "timestamp, level, service, message, correlation_id",
    });
    expect(logResult.targetChanged).toBe(false);
    expect(logResult.model.requirements).toContainEqual({
      id: "order_service_structured_logs",
      signal: "log",
      serviceName: "order-service",
      fields: ["timestamp", "level", "service", "message", "correlation_id"],
    });

    const legacyLog = buildRequirementChange(model, {}, {
      ...draft,
      id: "legacy_logs",
      signal: "log",
      serviceName: "",
      fields: "level, message",
    });
    expect(legacyLog.model.requirements).toContainEqual({
      id: "legacy_logs",
      signal: "log",
      fields: ["level", "message"],
    });

    const traceResult = buildRequirementChange(logResult.model, {}, {
      ...draft,
      id: "order_service_distributed_tracing",
      signal: "trace",
      serviceName: "order-service",
    });
    expect(traceResult.targetChanged).toBe(false);
    expect(traceResult.model.requirements).toContainEqual({
      id: "order_service_distributed_tracing",
      signal: "trace",
      serviceName: "order-service",
    });
    expect(() => buildRequirementChange(model, {}, { ...draft, id: "bad-trace", signal: "trace", serviceName: "" })).toThrow("Trace service is required");
    expect(() => buildRequirementChange(model, {}, { ...draft, id: "bad-log", signal: "log", fields: "" })).toThrow("At least one log field is required");
  });
  it("does not save for read-only users", () => {
    render(<RequirementEditor projectId="project-1" model={model} targetConfig={{}} canUpdate={false} onSaved={() => undefined} />);
    expect(screen.queryByRole("button", { name: "Add requirement" })).not.toBeInTheDocument();
    expect(api.saveProjectExpectedModel).not.toHaveBeenCalled();
  });
});
