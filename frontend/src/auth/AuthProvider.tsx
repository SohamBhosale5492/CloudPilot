import {
  InteractionRequiredAuthError,
  type AccountInfo,
  type AuthenticationResult
} from "@azure/msal-browser";
import { useMsal } from "@azure/msal-react";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { AuthProviderDiscoveryResponse, AuthSessionResponse } from "../api/client";
import type { EntraFrontendConfig, FrontendConfig } from "./config";
import { deriveUiRolesFromCapabilities, type CloudPilotRole } from "./permissions";
import { readDisplayClaims } from "./token-claims";

export interface AuthAccountSummary {
  homeAccountId?: string;
  name?: string;
  username?: string;
}

export interface AuthOrganizationSummary {
  id: string;
  displayName: string;
  role: string;
}

export interface AuthValue {
  account: AccountInfo | AuthAccountSummary | null;
  authProvider?: "github" | "microsoft" | null;
  roles: CloudPilotRole[];
  capabilities?: string[];
  organizations?: AuthOrganizationSummary[];
  providers?: AuthProviderDiscoveryResponse["providers"] | null;
  loading: boolean;
  error: string | null;
  interactionRequired: boolean;
  getAccessToken: () => Promise<string | null>;
  signIn: () => Promise<void>;
  signInWithGitHub?: (returnTo?: string) => void;
  continueSignIn: () => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthValue | null>(null);

type LegacyOrModernAuthConfig =
  | FrontendConfig
  | (EntraFrontendConfig & { apiBaseUrl: string; microsoft?: undefined });

function normalizeAuthConfig(input: LegacyOrModernAuthConfig): FrontendConfig {
  if ("microsoft" in input && input.microsoft !== undefined) {
    return input;
  }
  const legacy = input as EntraFrontendConfig & { apiBaseUrl: string };
  return {
    microsoft: {
      tenantId: legacy.tenantId,
      clientId: legacy.clientId,
      apiClientId: legacy.apiClientId,
      apiScope: legacy.apiScope,
      redirectUri: legacy.redirectUri
    },
    apiBaseUrl: legacy.apiBaseUrl,
    redirectUri: legacy.redirectUri
  };
}

function buildApiUrl(apiBaseUrl: string, path: string): string {
  if (!apiBaseUrl || apiBaseUrl === "/") return path;
  return `${apiBaseUrl.replace(/\/+$/, "")}${path}`;
}

function readBrowserCookie(name: string): string | null {
  if (typeof document === "undefined" || !document.cookie) return null;
  for (const part of document.cookie.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) {
      const val = part.slice(eq + 1).trim();
      try { return decodeURIComponent(val); }
      catch { return val; }
    }
  }
  return null;
}

async function fetchJsonSafe<T>(url: string, signal?: AbortSignal): Promise<T | null> {
  if (typeof fetch !== "function") return null;
  try {
    const res = await fetch(url, { credentials: "include", signal });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

function useBackendSessionAndProviders(apiBaseUrl: string, skipSessionLookup: boolean) {
  const [providers, setProviders] = useState<AuthProviderDiscoveryResponse["providers"] | null>(null);
  const [sessionState, setSessionState] = useState<AuthSessionResponse | null>(null);
  const [sessionLoading, setSessionLoading] = useState(!skipSessionLookup);
  const [providersLoading, setProvidersLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    void fetchJsonSafe<AuthProviderDiscoveryResponse>(buildApiUrl(apiBaseUrl, "/api/v1/auth/providers"), controller.signal)
      .then((data) => {
        if (!controller.signal.aborted && data?.providers) {
          setProviders(data.providers);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setProvidersLoading(false);
      });
    return () => controller.abort();
  }, [apiBaseUrl]);

  useEffect(() => {
    if (skipSessionLookup) {
      setSessionLoading(false);
      return;
    }
    setSessionLoading(true);
    const controller = new AbortController();
    void fetchJsonSafe<AuthSessionResponse>(buildApiUrl(apiBaseUrl, "/api/v1/auth/session"), controller.signal)
      .then((data) => {
        if (!controller.signal.aborted && data) {
          setSessionState(data);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setSessionLoading(false);
      });
    return () => controller.abort();
  }, [apiBaseUrl, skipSessionLookup]);

  const clearSessionState = useCallback(() => {
    setSessionState({ authenticated: false, authProvider: null, user: null, organizations: [], capabilities: [] });
  }, []);

  return { providers, providersLoading, sessionState, sessionLoading, clearSessionState };
}

function SessionOnlyAuthProvider({ config, children }: { config: FrontendConfig; children: ReactNode }) {
  const { providers, sessionState, sessionLoading, clearSessionState } = useBackendSessionAndProviders(config.apiBaseUrl, false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const handleUnauthorized = () => {
      clearSessionState();
      setError("Your CloudPilot session expired or was rejected. Please sign in again.");
    };
    window.addEventListener("cloudpilot:unauthorized", handleUnauthorized);
    return () => window.removeEventListener("cloudpilot:unauthorized", handleUnauthorized);
  }, [clearSessionState]);

  const account = useMemo<AuthAccountSummary | null>(() => {
    if (!sessionState?.authenticated || !sessionState.user) return null;
    return {
      homeAccountId: sessionState.user.id,
      name: sessionState.user.displayName ?? `GitHub user #${sessionState.user.subject}`,
      username: `github:${sessionState.user.subject}`
    };
  }, [sessionState]);

  const capabilities = useMemo(
    () => (sessionState?.authenticated ? sessionState.capabilities : []),
    [sessionState]
  );

  const roles = useMemo(
    () => deriveUiRolesFromCapabilities(capabilities),
    [capabilities]
  );

  const organizations = useMemo(
    () => (sessionState?.authenticated ? sessionState.organizations : []),
    [sessionState]
  );

  const getAccessToken = useCallback(async () => null, []);

  const signInWithGitHub = useCallback((returnTo = "/overview") => {
    setError(null);
    const url = buildApiUrl(config.apiBaseUrl, `/api/v1/auth/github/start?returnTo=${encodeURIComponent(returnTo)}`);
    window.location.assign(url);
  }, [config.apiBaseUrl]);

  const signIn = useCallback(async () => {
    if (providers?.github.enabled) {
      signInWithGitHub("/overview");
      return;
    }
    setError("No interactive sign-in provider is configured.");
  }, [providers?.github.enabled, signInWithGitHub]);

  const continueSignIn = useCallback(async () => signIn(), [signIn]);

  const signOut = useCallback(async () => {
    setError(null);
    const csrf = readBrowserCookie("cloudpilot_csrf");
    try {
      await fetch(buildApiUrl(config.apiBaseUrl, "/api/v1/auth/logout"), {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          ...(csrf ? { "X-CloudPilot-CSRF": csrf } : {})
        },
        body: "{}"
      });
    } finally {
      clearSessionState();
    }
  }, [clearSessionState, config.apiBaseUrl]);

  const value = useMemo<AuthValue>(() => ({
    account,
    authProvider: sessionState?.authenticated ? "github" : null,
    roles,
    capabilities,
    organizations,
    providers,
    loading: sessionLoading,
    error,
    interactionRequired: false,
    getAccessToken,
    signIn,
    signInWithGitHub,
    continueSignIn,
    signOut
  }), [
    account,
    capabilities,
    continueSignIn,
    error,
    getAccessToken,
    organizations,
    providers,
    roles,
    sessionLoading,
    sessionState?.authenticated,
    signIn,
    signInWithGitHub,
    signOut
  ]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

function MsalBackedAuthProvider({
  config,
  msConfig,
  children
}: {
  config: FrontendConfig;
  msConfig: EntraFrontendConfig;
  children: ReactNode;
}) {
  const { instance, accounts, inProgress } = useMsal();
  const msalAccount = instance.getActiveAccount() ?? accounts[0] ?? null;
  const [roleSnapshot, setRoleSnapshot] = useState<{ accountId: string; roles: CloudPilotRole[] } | null>(null);
  const msalRoles = useMemo(
    () => (roleSnapshot && msalAccount && roleSnapshot.accountId === msalAccount.homeAccountId ? roleSnapshot.roles : []),
    [msalAccount, roleSnapshot]
  );
  const [settledAccountId, setSettledAccountId] = useState<string | null>(null);
  const msalLoading = Boolean(msalAccount && settledAccountId !== msalAccount.homeAccountId);
  const [error, setError] = useState<string | null>(null);
  const [interactionRequired, setInteractionRequired] = useState(false);
  const accountId = msalAccount?.homeAccountId;

  const { providers, sessionState, sessionLoading, clearSessionState } = useBackendSessionAndProviders(
    config.apiBaseUrl,
    Boolean(msalAccount)
  );

  const updateFromResult = useCallback((result: AuthenticationResult) => {
    if (result.account) {
      instance.setActiveAccount(result.account);
      const nextRoles = readDisplayClaims(result.accessToken).roles;
      setRoleSnapshot((current) => current?.accountId === result.account!.homeAccountId &&
        current.roles.length === nextRoles.length && current.roles.every((role) => nextRoles.includes(role))
        ? current
        : { accountId: result.account!.homeAccountId, roles: nextRoles });
    }
    setInteractionRequired(false);
    setError(null);
  }, [instance]);

  const getAccessToken = useCallback(async (): Promise<string | null> => {
    const activeAccount = instance.getActiveAccount() ??
      (accountId ? instance.getAllAccounts().find((candidate) => candidate.homeAccountId === accountId) : undefined) ??
      instance.getAllAccounts()[0];
    if (!activeAccount) {
      if (sessionState?.authenticated) return null;
      throw new Error("Sign in to access CloudPilot.");
    }
    try {
      const result = await instance.acquireTokenSilent({ account: activeAccount, scopes: [msConfig.apiScope] });
      updateFromResult(result);
      return result.accessToken;
    } catch (reason) {
      if (reason instanceof InteractionRequiredAuthError) setInteractionRequired(true);
      throw reason;
    }
  }, [accountId, instance, msConfig.apiScope, sessionState?.authenticated, updateFromResult]);

  useEffect(() => {
    if (msalAccount && !instance.getActiveAccount()) instance.setActiveAccount(msalAccount);
  }, [msalAccount, instance]);

  useEffect(() => {
    if (!msalAccount || inProgress !== "none") return;
    let alive = true;
    void instance.acquireTokenSilent({ account: msalAccount, scopes: [msConfig.apiScope] })
      .then((result) => { if (alive) updateFromResult(result); })
      .catch((reason: unknown) => {
        if (!alive) return;
        if (reason instanceof InteractionRequiredAuthError) setInteractionRequired(true);
        else setError("CloudPilot could not obtain an API access token. Check the Entra client and API scope configuration.");
      })
      .finally(() => { if (alive) setSettledAccountId(msalAccount.homeAccountId); });
    return () => { alive = false; };
  }, [inProgress, instance, msConfig.apiScope, msalAccount, updateFromResult]);

  useEffect(() => {
    const handleUnauthorized = () => {
      if (!msalAccount) clearSessionState();
      setError("Your session or access token was rejected. Please sign in again.");
    };
    window.addEventListener("cloudpilot:unauthorized", handleUnauthorized);
    return () => window.removeEventListener("cloudpilot:unauthorized", handleUnauthorized);
  }, [clearSessionState, msalAccount]);

  const signIn = useCallback(async () => {
    setError(null);
    await instance.loginRedirect({ scopes: [msConfig.apiScope] });
  }, [instance, msConfig.apiScope]);

  const signInWithGitHub = useCallback((returnTo = "/overview") => {
    setError(null);
    const url = buildApiUrl(config.apiBaseUrl, `/api/v1/auth/github/start?returnTo=${encodeURIComponent(returnTo)}`);
    window.location.assign(url);
  }, [config.apiBaseUrl]);

  const continueSignIn = useCallback(async () => {
    if (!msalAccount) return signIn();
    setError(null);
    try {
      const result = await instance.acquireTokenSilent({ account: msalAccount, scopes: [msConfig.apiScope] });
      updateFromResult(result);
    } catch (reason) {
      if (reason instanceof InteractionRequiredAuthError) {
        await instance.acquireTokenRedirect({ account: msalAccount, scopes: [msConfig.apiScope] });
        return;
      }
      setError("CloudPilot could not acquire the configured API access token.");
    }
  }, [instance, msConfig.apiScope, msalAccount, signIn, updateFromResult]);

  const signOut = useCallback(async () => {
    const activeAccount = instance.getActiveAccount() ?? msalAccount;
    if (activeAccount) {
      setRoleSnapshot(null);
      await instance.logoutRedirect({ account: activeAccount, postLogoutRedirectUri: msConfig.redirectUri });
      return;
    }
    const csrf = readBrowserCookie("cloudpilot_csrf");
    try {
      await fetch(buildApiUrl(config.apiBaseUrl, "/api/v1/auth/logout"), {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          ...(csrf ? { "X-CloudPilot-CSRF": csrf } : {})
        },
        body: "{}"
      });
    } finally {
      clearSessionState();
    }
  }, [clearSessionState, config.apiBaseUrl, instance, msConfig.redirectUri, msalAccount]);

  const cookieAccount = useMemo<AuthAccountSummary | null>(() => {
    if (msalAccount || !sessionState?.authenticated || !sessionState.user) return null;
    return {
      homeAccountId: sessionState.user.id,
      name: sessionState.user.displayName ?? `GitHub user #${sessionState.user.subject}`,
      username: `github:${sessionState.user.subject}`
    };
  }, [msalAccount, sessionState]);

  const effectiveAccount = msalAccount ?? cookieAccount;
  const sessionCapabilities = useMemo(
    () => (!msalAccount && sessionState?.authenticated ? sessionState.capabilities : []),
    [msalAccount, sessionState]
  );
  const effectiveRoles = useMemo(
    () => (msalAccount ? msalRoles : deriveUiRolesFromCapabilities(sessionCapabilities)),
    [msalAccount, msalRoles, sessionCapabilities]
  );
  const effectiveOrganizations = useMemo(
    () => (!msalAccount && sessionState?.authenticated ? sessionState.organizations : []),
    [msalAccount, sessionState]
  );

  const value = useMemo<AuthValue>(() => ({
    account: effectiveAccount,
    authProvider: msalAccount ? "microsoft" : (sessionState?.authenticated ? "github" : null),
    roles: effectiveRoles,
    capabilities: sessionCapabilities,
    organizations: effectiveOrganizations,
    providers: providers ?? { github: { enabled: false }, microsoft: { enabled: true } },
    loading: msalAccount ? msalLoading : sessionLoading,
    error,
    interactionRequired: Boolean(msalAccount && interactionRequired),
    getAccessToken,
    signIn,
    signInWithGitHub,
    continueSignIn,
    signOut
  }), [
    continueSignIn,
    effectiveAccount,
    effectiveOrganizations,
    effectiveRoles,
    error,
    getAccessToken,
    interactionRequired,
    msalAccount,
    msalLoading,
    providers,
    sessionCapabilities,
    sessionLoading,
    sessionState?.authenticated,
    signIn,
    signInWithGitHub,
    signOut
  ]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function AuthProvider({ config, children }: { config: LegacyOrModernAuthConfig; children: ReactNode }) {
  const normalized = useMemo(() => normalizeAuthConfig(config), [config]);
  if (normalized.microsoft) {
    return (
      <MsalBackedAuthProvider config={normalized} msConfig={normalized.microsoft}>
        {children}
      </MsalBackedAuthProvider>
    );
  }
  return <SessionOnlyAuthProvider config={normalized}>{children}</SessionOnlyAuthProvider>;
}

export function useOptionalAuth(): AuthValue | null {
  return useContext(AuthContext);
}

export function useAuth(): AuthValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error("useAuth must be used inside AuthProvider.");
  return value;
}
