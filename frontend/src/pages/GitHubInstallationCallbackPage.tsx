import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useApi } from "../api/ApiProvider";
import { getErrorMessage } from "../api/client";
import { useAuth } from "../auth/AuthProvider";
import { readGitHubInstallationReturn } from "../github/installation-flow";

type CallbackParameters =
  | { valid: true; installationId: string; state: string; setupAction: "install" | "update"; code?: string }
  | { valid: true; setupAction: "request"; state: string }
  | { valid: false; cancelled?: boolean };

function readCallbackParameters(search: string): CallbackParameters {
  const params = new URLSearchParams(search);
  const errorParam = params.get("error");
  if (errorParam === "access_denied") {
    return { valid: false, cancelled: true };
  }
  if ([...params.keys()].some((name) => !["installation_id", "state", "setup_action", "code"].includes(name))) {
    return { valid: false };
  }
  const installationIds = params.getAll("installation_id");
  const states = params.getAll("state");
  const actions = params.getAll("setup_action");
  const codes = params.getAll("code");
  const installationId = installationIds[0];
  const state = states[0];
  const setupAction = actions[0];
  const code = codes[0];
  if (states.length !== 1 || actions.length !== 1 || codes.length > 1 ||
      typeof state !== "string" || typeof setupAction !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(state)) {
    return { valid: false };
  }
  if (code !== undefined && (!code.trim() || code.length > 512)) {
    return { valid: false };
  }
  if (setupAction === "request") {
    if (installationIds.length !== 0 || code !== undefined) return { valid: false };
    return { valid: true, setupAction: "request", state };
  }
  if (installationIds.length !== 1 || typeof installationId !== "string" ||
      !/^[1-9]\d{0,18}$/.test(installationId) ||
      (setupAction !== "install" && setupAction !== "update")) {
    return { valid: false };
  }
  try {
    const parsedInstallationId = BigInt(installationId);
    if (parsedInstallationId > 9_223_372_036_854_775_807n) return { valid: false };
  } catch {
    return { valid: false };
  }
  return code !== undefined
    ? { valid: true, installationId, state, setupAction, code }
    : { valid: true, installationId, state, setupAction };
}

export function GitHubInstallationCallbackPage() {
  const api = useApi();
  const navigate = useNavigate();
  const { account, loading } = useAuth();
  const [callback] = useState<CallbackParameters>(() => readCallbackParameters(window.location.search));
  const [returnContext] = useState(() => readGitHubInstallationReturn());
  const [status, setStatus] = useState<"waiting" | "sending" | "connected" | "awaiting_approval" | "error" | "signed-out">("waiting");
  const [message, setMessage] = useState("");
  const [retryCount, setRetryCount] = useState(0);
  const clearedUrl = useRef(false);
  const attempted = useRef(false);
  const displayStatus = status === "waiting" && !loading && !callback.valid
    ? "error"
    : status === "waiting" && !loading && !account ? "signed-out"
      : status === "waiting" && !loading && account ? "sending" : status;
  const displayMessage = status === "waiting" && !loading && !callback.valid
    ? (callback.cancelled
        ? "GitHub App authorization was cancelled. Return to CloudPilot whenever you are ready to connect."
        : "GitHub returned invalid installation callback parameters. Restart the connection from CloudPilot.")
    : status === "waiting" && !loading && !account
      ? "A CloudPilot sign-in is required. Sign in, then restart the GitHub App connection from CloudPilot."
      : status === "waiting" && !loading && account
        ? (callback.valid && callback.setupAction === "request"
            ? "Recording organization administrator approval request with CloudPilot…"
            : "Verifying the GitHub App installation with CloudPilot…")
        : message;

  useEffect(() => {
    if (clearedUrl.current) return;
    clearedUrl.current = true;
    // The callback state is retained only in this component's memory for the
    // authenticated POST; remove query parameters from the visible URL/history.
    window.history.replaceState(window.history.state, "", window.location.pathname);
  }, []);

  useEffect(() => {
    if (loading || status === "connected" || status === "awaiting_approval" || attempted.current) return;
    if (!callback.valid) {
      attempted.current = true;
      return;
    }
    if (!account) {
      return;
    }

    attempted.current = true;
    const payload = callback.setupAction === "request"
      ? { state: callback.state, setupAction: "request" as const }
      : {
          installationId: callback.installationId,
          state: callback.state,
          setupAction: callback.setupAction,
          ...(callback.code !== undefined ? { code: callback.code } : {})
        };
    void api.completeGitHubInstallation(payload).then((result) => {
      if (result.status === "awaiting_github_approval") {
        setStatus("awaiting_approval");
        setMessage("GitHub installation approval has been requested from your GitHub organization administrator. Return to CloudPilot and click Refresh connections after they approve access.");
        return;
      }
      setStatus("connected");
      setMessage(result.alreadyConnected
        ? `GitHub App installation for ${result.accountLogin} is already connected.`
        : `GitHub App installation for ${result.accountLogin} was verified and connected.`);
    }).catch((error: unknown) => {
      setStatus("error");
      setMessage(getErrorMessage(error));
    });
  }, [account, api, callback, loading, retryCount, status]);

  function retry() {
    attempted.current = false;
    setStatus("waiting");
    setMessage("");
    setRetryCount((count) => count + 1);
  }

  function continueDestination(): string {
    if (returnContext?.mode === "import") {
      const base = `/projects?import=github&orgId=${encodeURIComponent(returnContext.organizationId)}`;
      return status === "awaiting_approval" ? `${base}&githubApproval=requested` : base;
    }
    return returnContext?.projectPath ?? "/projects";
  }

  return <main className="page-container"><section className="surface-panel" aria-labelledby="github-callback-heading">
    <h1 id="github-callback-heading">GitHub App installation</h1>
    {displayStatus === "sending" && <div className="spinner-border text-primary me-2" role="status"><span className="visually-hidden">Verifying installation</span></div>}
    {displayMessage && <div className={`alert ${displayStatus === "connected" ? "alert-success" : displayStatus === "error" || displayStatus === "signed-out" ? "alert-warning" : "alert-info"}`} role={displayStatus === "error" ? "alert" : "status"}>{displayMessage}</div>}
    {displayStatus === "error" && callback.valid && <button type="button" className="btn btn-outline-primary" onClick={retry}>Retry verification</button>}
    {displayStatus === "connected" && <p className="text-muted mb-0">CloudPilot confirmed the installation through GitHub and saved its organization association.</p>}
    {(displayStatus === "connected" || displayStatus === "awaiting_approval") && returnContext && <button type="button" className="btn btn-primary mt-3"
      onClick={() => navigate(continueDestination(), { replace: true })}>{returnContext.mode === "import" ? "Continue to repository import" : "Continue to repository binding"}</button>}
    {(displayStatus === "connected" || displayStatus === "awaiting_approval") && !returnContext && <button type="button" className="btn btn-primary mt-3"
      onClick={() => navigate(status === "awaiting_approval" ? "/projects?import=github&githubApproval=requested" : "/projects", { replace: true })}>Return to projects</button>}
    {displayStatus === "error" && returnContext && <button type="button" className="btn btn-outline-secondary mt-3 ms-2"
      onClick={() => navigate(continueDestination(), { replace: true })}>Return to CloudPilot</button>}
  </section></main>;
}
