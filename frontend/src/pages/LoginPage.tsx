import { useState } from "react";
import { useInRouterContext, useSearchParams } from "react-router-dom";
import { GitBranch, ShieldCheck } from "lucide-react";
import { useAuth } from "../auth/AuthProvider";

const AUTH_ERROR_MESSAGES: Record<string, string> = {
  cancelled: "GitHub sign-in was cancelled. You can choose a provider below to try again.",
  state_invalid: "Your sign-in session expired or could not be verified. Please start sign-in again.",
  invalid_code: "GitHub could not verify the authorization code. Please sign in again.",
  registration_disabled: "Self-service GitHub registration is currently disabled for this deployment.",
  account_suspended: "This CloudPilot account is suspended. Contact your workspace administrator.",
  provider_error: "GitHub authentication failed. Please try again in a moment."
};

export function LoginPage() {
  const inRouter = useInRouterContext();
  return inRouter ? <RouterLoginPage /> : <LoginPageView authErrorCode={readWindowAuthError()} />;
}

function readWindowAuthError(): string | null {
  if (typeof window === "undefined") return null;
  return new URLSearchParams(window.location.search).get("authError");
}

function RouterLoginPage() {
  const [searchParams] = useSearchParams();
  return <LoginPageView authErrorCode={searchParams.get("authError")} />;
}

function LoginPageView({ authErrorCode }: { authErrorCode: string | null }) {
  const { signIn, signInWithGitHub, providers, error } = useAuth();
  const [signingInProvider, setSigningInProvider] = useState<"github" | "microsoft" | null>(null);

  const authErrorMessage = authErrorCode ? (AUTH_ERROR_MESSAGES[authErrorCode] ?? AUTH_ERROR_MESSAGES.provider_error) : null;
  const displayError = error ?? authErrorMessage;

  const githubEnabled = providers ? providers.github.enabled : false;
  const microsoftEnabled = providers ? providers.microsoft.enabled : true;

  async function handleMicrosoftSignIn() {
    if (signingInProvider) return;
    setSigningInProvider("microsoft");
    try {
      await signIn();
    } finally {
      setSigningInProvider(null);
    }
  }

  function handleGitHubSignIn() {
    if (signingInProvider || !signInWithGitHub) return;
    setSigningInProvider("github");
    signInWithGitHub("/overview");
  }

  return (
    <main className="login-screen">
      <section className="login-panel">
        <div className="brand-lockup login-brand"><div className="brand-mark">CP</div><div><strong>CloudPilot</strong><small>Observability assurance</small></div></div>
        <div className="login-rule" />
        <div className="login-copy">
          <span className="eyebrow">ENGINEERING WORKSPACE</span>
          <h1>Observe with confidence.</h1>
          <p>Review observability coverage, scan results, and human-reviewed remediation activity across your projects.</p>
        </div>
        {displayError && <div className="alert alert-danger" role="alert">{displayError}</div>}
        <div className="d-grid gap-2 mt-3">
          {githubEnabled && (
            <button
              className="btn btn-primary github-signin microsoft-signin mt-0"
              type="button"
              disabled={signingInProvider !== null}
              onClick={handleGitHubSignIn}
            >
              <GitBranch size={17} /> {signingInProvider === "github" ? "Redirecting to GitHub…" : "Continue with GitHub"}
            </button>
          )}
          {microsoftEnabled && (
            <button
              className={`btn ${githubEnabled ? "btn-outline-secondary" : "btn-primary"} microsoft-signin mt-0`}
              type="button"
              disabled={signingInProvider !== null}
              onClick={() => void handleMicrosoftSignIn()}
            >
              <ShieldCheck size={17} /> {signingInProvider === "microsoft" ? "Redirecting…" : "Continue with Microsoft"}
            </button>
          )}
          {!githubEnabled && !microsoftEnabled && (
            <div className="alert alert-warning mb-0" role="alert">
              No sign-in providers are currently configured for this CloudPilot instance.
            </div>
          )}
        </div>
        <p className="login-footnote">Access is controlled by your organization and CloudPilot role.</p>
      </section>
    </main>
  );
}
