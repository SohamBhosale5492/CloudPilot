import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { FindingsPage } from "./FindingsPage";

const { api } = vi.hoisted(() => ({
  api: { listScans: vi.fn(), listFindings: vi.fn(), createRemediation: vi.fn(), createRemediationProposal: vi.fn() }
}));

vi.mock("../api/ApiProvider", () => ({ useApi: () => api }));
vi.mock("../components/ProjectPicker", () => ({
  ProjectPicker: ({ onChange }: { onChange: (id: string) => void }) =>
    <button onClick={() => onChange("project-1")}>Choose test project</button>
}));

describe("FindingsPage approved-artifact proposal action", () => {
  afterEach(cleanup);

  beforeEach(() => {
    api.listScans.mockResolvedValue({ items: [{
      id: "scan-1", tenantId: "tenant-1", projectId: "project-1", status: "completed",
      createdAt: "2026-01-01T00:00:00Z", startedAt: null, completedAt: "2026-01-01T00:00:01Z",
      error: null, attemptCount: 1
    }], hasMore: false });
    api.listFindings.mockResolvedValue({ items: [{
      id: "finding-1", tenantId: "tenant-1", projectId: "project-1", scanId: "scan-1",
      ruleId: "request-metric", ruleVersion: "1", requirementId: "requests", signal: "metric",
      outcome: "gap", expected: "present", observed: "missing", reason: "Metric missing",
      evidenceJson: { source: "unit-test" }, createdAt: "2026-01-01T00:00:02Z"
    }], hasMore: false });
    api.createRemediation.mockReset();
    api.createRemediationProposal.mockReset();
  });

  it("creates a proposal through the approved proposal API for a persisted gap finding", async () => {
    api.createRemediationProposal.mockResolvedValue({ proposal: { id: "proposal-1" }, replayed: false });
    render(<MemoryRouter><FindingsPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { name: "Choose test project" }));
    fireEvent.change(await screen.findByLabelText("Scan"), { target: { value: "scan-1" } });

    expect(await screen.findByText("Metric missing")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Create proposal" }));
    expect(api.createRemediationProposal).toHaveBeenCalledWith("project-1", "finding-1");
    expect(api.createRemediation).not.toHaveBeenCalled();
  });

  it("distinguishes telemetry runs from adopted copies and keeps original scan findings accessible", async () => {
    api.listScans.mockResolvedValue({ items: [
      { id: "scan-original", tenantId: "tenant-1", projectId: "project-1", recordOrigin: "execution", sourceScanId: null,
        status: "completed", createdAt: "2026-01-01T00:00:00Z", startedAt: null, completedAt: null, error: null, attemptCount: 1 },
      { id: "scan-adopted", tenantId: "tenant-1", projectId: "project-1", recordOrigin: "organization_adoption", sourceScanId: "scan-original",
        status: "completed", createdAt: "2026-01-01T00:00:00Z", startedAt: null, completedAt: null, error: null, attemptCount: 1 },
      { id: "scan-legacy", tenantId: "tenant-1", projectId: "project-1", recordOrigin: null, sourceScanId: null,
        status: "completed", createdAt: "2025-01-01T00:00:00Z", startedAt: null, completedAt: null, error: null, attemptCount: 1 }
    ], hasMore: false });
    api.listFindings.mockImplementation(async (_projectId: string, scanId: string) => ({
      items: (scanId === "scan-original" ? Array.from({ length: 5 }, (_, index) => index + 1) : [6]).map((index) => ({
        id: `finding-${index}`, tenantId: "tenant-1", projectId: "project-1", scanId,
        ruleId: `rule-${index}`, ruleVersion: "1", requirementId: `requirement-${index}`, signal: "metric",
        outcome: "gap", expected: "present", observed: "missing", reason: `Finding ${index}`,
        evidenceJson: {}, createdAt: "2026-01-01T00:00:02Z"
      })), hasMore: false
    }));
    render(<MemoryRouter><FindingsPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { name: "Choose test project" }));
    const picker = await screen.findByLabelText("Scan");
    expect(screen.getByRole("option", { name: /Telemetry run · completed/ })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /Adopted finding record \(not a telemetry run\).*scan-original/ })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /Legacy record · origin unverified/ })).toBeInTheDocument();

    fireEvent.change(picker, { target: { value: "scan-original" } });
    expect(await screen.findByText("Finding 1")).toBeInTheDocument();
    expect(await screen.findByText("Finding 5")).toBeInTheDocument();

    fireEvent.change(picker, { target: { value: "scan-adopted" } });
    expect(await screen.findByText("Finding 6")).toBeInTheDocument();
    expect(screen.queryByText("Finding 1")).not.toBeInTheDocument();
  });

  it("omits proposal creation for inconclusive metrics and links existing proposals on 409 conflicts", async () => {
    api.listFindings.mockResolvedValue({ items: [
      {
        id: "finding-idle", tenantId: "tenant-1", projectId: "project-1", scanId: "scan-1",
        ruleId: "request-metric", ruleVersion: "1", requirementId: "order-metric", signal: "metric",
        outcome: "inconclusive", expected: ">= 1", observed: "Existing metric detected (1 distinct matching series), activity 0",
        reason: "Insufficient recent activity", evidenceJson: {}, createdAt: "2026-01-01T00:00:02Z"
      },
      {
        id: "finding-gap", tenantId: "tenant-1", projectId: "project-1", scanId: "scan-1",
        ruleId: "log-rule", ruleVersion: "1", requirementId: "order-logs", signal: "log",
        outcome: "gap", expected: "present", observed: "missing", reason: "Missing correlation_id",
        evidenceJson: {}, createdAt: "2026-01-01T00:00:02Z"
      }
    ], hasMore: false });
    api.createRemediationProposal.mockRejectedValue(new ApiError(
      "Another remediation already owns this repository change or still requires review.",
      409,
      { existingProposalId: "existing-prop-1", pullRequestUrl: "https://github.com/octo/demo/pull/9" }
    ));

    render(<MemoryRouter><FindingsPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { name: "Choose test project" }));
    fireEvent.change(await screen.findByLabelText("Scan"), { target: { value: "scan-1" } });

    expect(await screen.findByText(/Existing metric — awaiting activity/)).toBeInTheDocument();
    const createButtons = screen.getAllByRole("button", { name: "Create proposal" });
    expect(createButtons).toHaveLength(1);
    fireEvent.click(createButtons[0]!);

    const existingLink = await screen.findByRole("link", { name: "Open existing proposal" });
    expect(existingLink).toHaveAttribute("href", "/proposals/existing-prop-1");
    expect(screen.getByRole("link", { name: "Open existing pull request" })).toHaveAttribute("href", "https://github.com/octo/demo/pull/9");
  });

  it("blocks proposal creation and displays warm-up guidance for insufficient-sample and startup inconclusive metrics", async () => {
    api.listFindings.mockResolvedValue({ items: [
      {
        id: "finding-samples", tenantId: "tenant-1", projectId: "project-1", scanId: "scan-1",
        ruleId: "request-metric", ruleVersion: "1", requirementId: "gateway-request-metric", signal: "metric",
        outcome: "inconclusive", expected: ">= 1",
        observed: "Matching metric series exists (1 series in Prometheus), but the scan window has insufficient samples (< 2 scrapes) to evaluate increase().",
        reason: "Wait for additional scrapes", evidenceJson: {}, createdAt: "2026-01-01T00:00:02Z"
      },
      {
        id: "finding-warmup", tenantId: "tenant-1", projectId: "project-1", scanId: "scan-1",
        ruleId: "request-metric", ruleVersion: "1", requirementId: "order-service-request-metric", signal: "metric",
        outcome: "inconclusive", expected: ">= 1",
        observed: "No matching samples emitted during target startup warm-up or idle post-restart window (zero service request activity observed).",
        reason: "Generate application traffic and re-scan", evidenceJson: {}, createdAt: "2026-01-01T00:00:02Z"
      }
    ], hasMore: false });

    render(<MemoryRouter><FindingsPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { name: "Choose test project" }));
    fireEvent.change(await screen.findByLabelText("Scan"), { target: { value: "scan-1" } });

    expect(await screen.findByText(/Metric warming up — awaiting additional scrapes/)).toBeInTheDocument();
    expect(screen.getByText(/Warming up after restart — awaiting traffic/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create proposal" })).not.toBeInTheDocument();
  });

  it("displays network-policy explanation and omits proposal creation when telemetry targets are blocked by policy", async () => {
    api.listFindings.mockResolvedValue({ items: [
      {
        id: "finding-ssrf", tenantId: "tenant-1", projectId: "project-1", scanId: "scan-1",
        ruleId: "CP-RULE-OBS-GAP-HEALTH-PROBE", ruleVersion: "1.0.0", requirementId: "health-req", signal: "health",
        outcome: "unknown", expected: "HTTP /ready responds 2xx",
        observed: "Telemetry target was blocked by deployment network security policy.",
        reason: "Non-public destination (loopback) is prohibited in hosted SaaS mode. Blocked or unreachable telemetry does not indicate missing instrumentation.",
        evidenceJson: { code: "SSRF_BLOCKED" }, createdAt: "2026-01-01T00:00:02Z"
      }
    ], hasMore: false });

    render(<MemoryRouter><FindingsPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { name: "Choose test project" }));
    fireEvent.change(await screen.findByLabelText("Scan"), { target: { value: "scan-1" } });

    expect(await screen.findByText(/Blocked by deployment network policy/)).toBeInTheDocument();
    expect(screen.getByText(/secure runtime connector/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create proposal" })).not.toBeInTheDocument();
  });

  it("hides pagination when all findings fit on one page, removes legacy notice, and paginates multi-page results cleanly", async () => {
    render(<MemoryRouter><FindingsPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { name: "Choose test project" }));
    fireEvent.change(await screen.findByLabelText("Scan"), { target: { value: "scan-1" } });

    expect(await screen.findByText("Metric missing")).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Results pages" })).not.toBeInTheDocument();
    expect(screen.queryByText(/legacy remediation endpoint/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Cursor-paginated results/i)).not.toBeInTheDocument();

    cleanup();
    api.listFindings.mockImplementation(async (_projectId: string, _scanId: string, opts?: { cursor?: string }) => {
      if (!opts?.cursor) {
        return {
          items: [{
            id: "finding-1", tenantId: "tenant-1", projectId: "project-1", scanId: "scan-1",
            ruleId: "request-metric", ruleVersion: "1", requirementId: "requests", signal: "metric",
            outcome: "pass", expected: ">= 1", observed: "2", reason: "Page 1 item",
            evidenceJson: {}, createdAt: "2026-01-01T00:00:02Z"
          }],
          hasMore: true,
          nextCursor: "cursor-2"
        };
      }
      return {
        items: [{
          id: "finding-2", tenantId: "tenant-1", projectId: "project-1", scanId: "scan-1",
          ruleId: "log-rule", ruleVersion: "1", requirementId: "logs", signal: "log",
          outcome: "pass", expected: "present", observed: "present", reason: "Page 2 item",
          evidenceJson: {}, createdAt: "2026-01-01T00:00:03Z"
        }],
        hasMore: false
      };
    });

    render(<MemoryRouter><FindingsPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { name: "Choose test project" }));
    fireEvent.change(await screen.findByLabelText("Scan"), { target: { value: "scan-1" } });

    expect(await screen.findByText("Page 1 item")).toBeInTheDocument();
    expect(screen.getByText("Showing 1 findings")).toBeInTheDocument();
    expect(screen.queryByText(/Cursor-paginated results/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Page 2 item")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Previous" })).toBeEnabled();
  });
});
