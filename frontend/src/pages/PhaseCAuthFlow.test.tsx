import axios, { AxiosHeaders, type AxiosAdapter, type InternalAxiosRequestConfig } from "axios";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudPilotApi, createApiClient } from "../api/client";
import { ApiProvider } from "../api/ApiProvider";
import { App } from "../app/App";
import { AuthProvider } from "../auth/AuthProvider";
import { LoginPage } from "../pages/LoginPage";
import { OverviewPage } from "../pages/OverviewPage";
import { ProjectsPage } from "../pages/ProjectsPage";

function buildFetchMock(routes: Record<string, (init?: RequestInit) => Response | Promise<Response>>) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const pathname = new URL(url, "http://localhost:5173").pathname;
    const handler = routes[pathname];
    if (!handler) {
      return new Response(JSON.stringify({ error: `Unhandled route ${pathname}` }), {
        status: 404,
        headers: { "Content-Type": "application/json" }
      });
    }
    return handler(init);
  });
}

function buildAxiosAdapter(
  routes: Record<string, (config: InternalAxiosRequestConfig) => { status: number; data: unknown }>
): AxiosAdapter {
  return async (config) => {
    const url = config.url ?? "/";
    const pathname = new URL(url, "http://localhost:5173").pathname;
    const handler = routes[pathname];
    const result = handler ? handler(config) : { status: 404, data: { error: `Unhandled route ${pathname}` } };
    return {
      data: result.data,
      status: result.status,
      statusText: result.status === 200 ? "OK" : "Created",
      headers: new AxiosHeaders(),
      config
    };
  };
}

describe("Phase C Frontend Provider-Neutral Authentication & GitHub Session Flow", () => {
  const originalAdapter = axios.defaults.adapter;

  beforeEach(() => {
    document.cookie = "cloudpilot_csrf=; Path=/; Max-Age=0";
  });

  afterEach(() => {
    axios.defaults.adapter = originalAdapter;
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("discovers GitHub + Microsoft providers dynamically on LoginPage and renders authError notices", async () => {
    const fetchMock = buildFetchMock({
      "/api/v1/auth/providers": () =>
        new Response(JSON.stringify({
          providers: { github: { enabled: true }, microsoft: { enabled: false } },
          provisioning: { githubSelfServiceEnabled: true }
        }), { status: 200, headers: { "Content-Type": "application/json" } }),
      "/api/v1/auth/session": () =>
        new Response(JSON.stringify({
          authenticated: false,
          authProvider: null,
          user: null,
          organizations: [],
          capabilities: []
        }), { status: 200, headers: { "Content-Type": "application/json" } })
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <MemoryRouter initialEntries={["/login?authError=cancelled"]}>
        <AuthProvider config={{ microsoft: null, apiBaseUrl: "/", redirectUri: "http://localhost:5173" }}>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>
    );

    expect(await screen.findByRole("button", { name: /Continue with GitHub/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Continue with Microsoft/i })).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("GitHub sign-in was cancelled");
  });

  it("restores authenticated GitHub session without Entra config, renders empty personal workspace onboarding, and attaches CSRF header on project creation", async () => {
    document.cookie = "cloudpilot_csrf=csrf-token-value-123; Path=/";
    const projectsStore: Array<{
      id: string;
      tenantId: string;
      organizationId: string;
      name: string;
      repositoryUrl: string | null;
      expectedModel: unknown;
      targetConfig: unknown;
      archivedAt: string | null;
      createdAt: string;
      updatedAt: string;
    }> = [];
    let observedCsrfHeader: string | null = null;
    let logoutCalled = false;

    const fetchMock = buildFetchMock({
      "/api/v1/auth/providers": () =>
        new Response(JSON.stringify({
          providers: { github: { enabled: true }, microsoft: { enabled: true } },
          provisioning: { githubSelfServiceEnabled: true }
        }), { status: 200, headers: { "Content-Type": "application/json" } }),
      "/api/v1/auth/session": () =>
        new Response(JSON.stringify({
          authenticated: true,
          authProvider: "github",
          user: { id: "usr-1", subject: "998877", displayName: "GitHub Builder", email: null, status: "active" },
          organizations: [{ id: "org-gh-1", displayName: "GitHub Builder Workspace", status: "active", role: "owner" }],
          capabilities: ["project:read", "project:create", "project:update", "project:delete", "scan:read", "scan:create", "finding:read", "remediation:read", "audit:read", "organization:read"]
        }), { status: 200, headers: { "Content-Type": "application/json" } }),
      "/api/v1/auth/logout": (init) => {
        const headers = new Headers(init?.headers);
        expect(headers.get("X-CloudPilot-CSRF")).toBe("csrf-token-value-123");
        logoutCalled = true;
        return new Response(null, { status: 204 });
      }
    });
    vi.stubGlobal("fetch", fetchMock);

    axios.defaults.adapter = buildAxiosAdapter({
      "/health/liveness": () => ({ status: 200, data: { status: "ok" } }),
      "/health/readiness": () => ({ status: 200, data: { status: "ready" } }),
      "/api/v1/worker/status": () => ({ status: 200, data: { enabled: false, state: "disabled", lastPollAt: null, observedAt: "2026-12-01T10:00:00.000Z" } }),
      "/api/v1/organizations": () => ({
        status: 200,
        data: {
          items: [{ id: "org-gh-1", displayName: "GitHub Builder Workspace", status: "active", role: "owner", createdAt: "2026-12-01T10:00:00.000Z" }],
          hasMore: false,
          nextCursor: null
        }
      }),
      "/api/v1/projects": () => ({ status: 200, data: { items: projectsStore, hasMore: false, nextCursor: null } }),
      "/api/v1/organizations/org-gh-1/projects": (config) => {
        observedCsrfHeader = String(config.headers.get("X-CloudPilot-CSRF") ?? "");
        expect(config.withCredentials).toBe(true);
        expect(config.headers.get("Authorization")).toBeUndefined();
        const body = typeof config.data === "string" ? JSON.parse(config.data) : (config.data as { name: string });
        const created = {
          id: "proj-gh-1",
          tenantId: "gh:tenant-1",
          organizationId: "org-gh-1",
          name: body.name,
          repositoryUrl: null,
          expectedModel: null,
          targetConfig: null,
          archivedAt: null,
          createdAt: "2026-12-01T10:01:00.000Z",
          updatedAt: "2026-12-01T10:01:00.000Z"
        };
        projectsStore.push(created);
        return { status: 201, data: { project: created } };
      }
    });

    render(
      <MemoryRouter initialEntries={["/overview"]}>
        <AuthProvider config={{ microsoft: null, apiBaseUrl: "/", redirectUri: "http://localhost:5173" }}>
          <ApiProvider config={{ apiBaseUrl: "/" }}>
            <App />
          </ApiProvider>
        </AuthProvider>
      </MemoryRouter>
    );

    // Overview shows personal workspace & empty project creation CTA
    expect((await screen.findAllByText("GitHub Builder Workspace")).length).toBeGreaterThan(0);
    expect(await screen.findByRole("link", { name: /Create a project/i })).toBeTruthy();

    // Navigate to Projects page and verify empty guidance + project creation with CSRF header
    fireEvent.click(screen.getByRole("link", { name: /Create a project/i }));
    expect(await screen.findByText("No projects yet")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Create your first project/i }));

    fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "My Service" } });
    fireEvent.click(screen.getByRole("button", { name: "Create project" }));

    await waitFor(() => {
      expect(observedCsrfHeader).toBe("csrf-token-value-123");
      expect(screen.getByText("My Service")).toBeTruthy();
    });

    // Sign out calls backend POST /api/v1/auth/logout
    fireEvent.click(screen.getByRole("button", { name: /Sign out/i }));
    await waitFor(() => {
      expect(logoutCalled).toBe(true);
    });
  });

  it("configures CloudPilotApi axios client with withCredentials=true, CSRF header, and optional Bearer token", async () => {
    document.cookie = "cloudpilot_csrf=csrf-client-check; Path=/";
    let calls = 0;
    const adapter = buildAxiosAdapter({
      "/api/v1/organizations/org-1/projects": (config) => {
        calls += 1;
        expect(config.withCredentials).toBe(true);
        expect(config.headers.get("Authorization")).toBeUndefined();
        expect(config.headers.get("X-CloudPilot-CSRF")).toBe("csrf-client-check");
        return { status: 201, data: { project: { id: "p1" } } };
      }
    });

    const axiosInstance = createApiClient("/", async () => null, adapter);
    const api = new CloudPilotApi(axiosInstance);
    await api.createProject({ organizationId: "org-1", name: "Proj" });
    expect(calls).toBe(1);
    expect(OverviewPage).toBeDefined();
    expect(ProjectsPage).toBeDefined();
  });
});
