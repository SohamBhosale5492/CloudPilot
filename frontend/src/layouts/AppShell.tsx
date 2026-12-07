import { NavLink, Outlet } from "react-router-dom";
import { useState, type ReactNode } from "react";
import {
  Activity, Boxes, ClipboardList, FileSearch, GitPullRequest, LayoutDashboard, LogOut, ScrollText
} from "lucide-react";
import { useAuth } from "../auth/AuthProvider";
import { hasPermission, type Permission } from "../auth/permissions";

const NAV_ITEMS = [
  { label: "Overview", path: "/overview", permission: "project:read" as Permission, icon: LayoutDashboard },
  { label: "Projects", path: "/projects", permission: "project:read" as Permission, icon: Boxes },
  { label: "Scans", path: "/scans", permission: "scan:read" as Permission, icon: Activity },
  { label: "Findings", path: "/findings", permission: "finding:read" as Permission, icon: FileSearch },
  { label: "Remediations", path: "/remediations", permission: "remediation:read" as Permission, icon: GitPullRequest },
  { label: "Audit events", path: "/audit-events", permission: "audit:read" as Permission, icon: ScrollText }
];

export function AppShell() {
  const { account, authProvider, roles, capabilities, organizations, error, interactionRequired, continueSignIn, signOut } = useAuth();
  const [authBusy, setAuthBusy] = useState<"signin" | "signout" | null>(null);
  const items = NAV_ITEMS.filter((item) => hasPermission(roles, item.permission, capabilities));
  const name = account?.name || account?.username || "Signed-in user";
  const primaryOrg = organizations && organizations.length > 0 ? organizations[0] : null;
  const roleSubtitle = primaryOrg && authProvider === "github"
    ? `${primaryOrg.displayName} (${primaryOrg.role})`
    : roles.length
      ? roles.join(" · ")
      : primaryOrg
        ? `${primaryOrg.displayName} (${primaryOrg.role})`
        : "Role not available";

  async function handleContinueSignIn() {
    if (authBusy) return;
    setAuthBusy("signin");
    try { await continueSignIn(); } finally { setAuthBusy(null); }
  }

  async function handleSignOut() {
    if (authBusy) return;
    setAuthBusy("signout");
    try { await signOut(); } finally { setAuthBusy(null); }
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand-lockup"><div className="brand-mark">CP</div><div><strong>CloudPilot</strong><small>Observability assurance</small></div></div>
        <div className="workspace-label">WORKSPACE</div>
        <nav className="side-nav" aria-label="Main navigation">
          {items.map(({ label, path, icon: Icon }) => (
            <NavLink key={path} to={path} className={({ isActive }) => `side-link${isActive ? " active" : ""}`}>
              <Icon size={17} strokeWidth={1.8} aria-hidden="true" /><span>{label}</span>
            </NavLink>
          ))}
        </nav>
        <div className="sidebar-footer"><span className="connection-dot" /> API session active</div>
      </aside>
      <div className="main-column">
        <header className="topbar">
          <div className="breadcrumb-label">CloudPilot <span>/</span> Workspace</div>
          <div className="user-context">
            <div className="user-copy"><strong>{name}</strong><span>{roleSubtitle}</span></div>
            {interactionRequired && <button className="btn btn-sm btn-outline-primary" type="button" disabled={authBusy !== null} onClick={() => void handleContinueSignIn()}>{authBusy === "signin" ? "Continuing…" : "Continue sign-in"}</button>}
            <button className="btn btn-sm btn-outline-secondary signout-button" type="button" disabled={authBusy !== null} onClick={() => void handleSignOut()} title="Sign out"><LogOut size={15} /> <span>{authBusy === "signout" ? "Signing out…" : "Sign out"}</span></button>
          </div>
        </header>
        {error && <div className="auth-alert" role="alert"><span>{error}</span>{interactionRequired && <button className="btn btn-sm btn-primary" type="button" disabled={authBusy !== null} onClick={() => void handleContinueSignIn()}>{authBusy === "signin" ? "Continuing…" : "Continue"}</button>}</div>}
        <main className="page-container"><Outlet /></main>
      </div>
    </div>
  );
}

export function PageHeading({ title, description, actions }: { title: string; description?: string; actions?: ReactNode }) {
  return <div className="page-heading"><div><h1>{title}</h1>{description && <p>{description}</p>}</div>{actions && <div className="heading-actions">{actions}</div>}</div>;
}

export function SectionHeading({ title, detail }: { title: string; detail?: string }) {
  return <div className="section-heading"><div><h2>{title}</h2>{detail && <p>{detail}</p>}</div></div>;
}

export function DataTable({ children, className }: { children: ReactNode; className?: string }) {
  return <div className="table-responsive"><table className={`table align-middle data-table${className ? ` ${className}` : ""}`}>{children}</table></div>;
}

export function EmptyPageIcon() {
  return <ClipboardList size={22} strokeWidth={1.7} aria-hidden="true" />;
}
