export const GITHUB_INSTALLATION_RETURN_KEY = "cloudpilot:github-installation:return";

export interface GitHubInstallationReturnContext {
  projectPath: string;
  organizationId: string;
  mode?: "binding" | "import";
}

const APP_SLUG_PATH = /^\/apps\/[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?\/installations\/new$/;
const ORGANIZATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function validateGitHubInstallationUrl(value: string, expectedState: string): string | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(expectedState)) return null;
  try {
    const url = new URL(value);
    if (url.origin !== "https://github.com" || url.protocol !== "https:" || url.username || url.password || url.hash ||
        !APP_SLUG_PATH.test(url.pathname) || [...url.searchParams.keys()].length !== 1 ||
        url.searchParams.getAll("state").length !== 1 || url.searchParams.get("state") !== expectedState) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

export function redirectToGitHubInstallation(
  value: string,
  state: string,
  assign: (url: string) => void = (url) => window.location.assign(url)
): void {
  const url = validateGitHubInstallationUrl(value, state);
  if (!url) throw new Error("CloudPilot received an invalid GitHub installation URL. Restart the connection request.");
  assign(url);
}

export function storeGitHubInstallationReturn(context: GitHubInstallationReturnContext): boolean {
  const path = safeReturnPath(context.projectPath, context.mode);
  if (!path || !ORGANIZATION_ID.test(context.organizationId)) {
    throw new Error("The GitHub installation return context is invalid.");
  }
  const payload: GitHubInstallationReturnContext = context.mode
    ? { projectPath: path, organizationId: context.organizationId, mode: context.mode }
    : { projectPath: path, organizationId: context.organizationId };
  try {
    window.sessionStorage.setItem(GITHUB_INSTALLATION_RETURN_KEY, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

export function readGitHubInstallationReturn(consume = false): GitHubInstallationReturnContext | null {
  let raw: string | null;
  try {
    raw = window.sessionStorage.getItem(GITHUB_INSTALLATION_RETURN_KEY);
    if (consume && raw !== null) window.sessionStorage.removeItem(GITHUB_INSTALLATION_RETURN_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const mode = record.mode === "import" ? "import" : record.mode === "binding" ? "binding" : undefined;
    const projectPath = typeof record.projectPath === "string" ? safeReturnPath(record.projectPath, mode) : null;
    const organizationId = record.organizationId;
    if (!projectPath || typeof organizationId !== "string" || !ORGANIZATION_ID.test(organizationId)) return null;
    return mode ? { projectPath, organizationId, mode } : { projectPath, organizationId };
  } catch {
    return null;
  }
}

function safeReturnPath(value: string, mode?: "binding" | "import"): string | null {
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  try {
    const url = new URL(value, window.location.origin);
    if (url.origin !== window.location.origin || url.search || url.hash) return null;
    if (/^\/projects\/[^/]+$/.test(url.pathname)) return url.pathname;
    if (mode === "import" && url.pathname === "/projects") return url.pathname;
    return null;
  } catch {
    return null;
  }
}
