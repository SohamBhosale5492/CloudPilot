const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { parseEnv } = require("node:util");

if (process.argv[2] === "--spawn-detached") {
  const [roleArg, markerArg, outLog, errLog, pidFile] = process.argv.slice(3);
  if (!["api", "frontend"].includes(roleArg) || !path.isAbsolute(markerArg || "") || !outLog || !errLog) {
    process.stderr.write("Invalid detached spawn arguments.\n");
    process.exit(1);
  }
  const childArgs = roleArg === "api"
    ? ["--env-file=.env", __filename, roleArg, markerArg]
    : [__filename, roleArg, markerArg];
  const outFd = fs.openSync(outLog, "w");
  const errFd = fs.openSync(errLog, "w");
  const child = spawn(process.execPath, childArgs, {
    cwd: process.cwd(),
    detached: true,
    windowsHide: true,
    stdio: ["ignore", outFd, errFd],
  });
  child.unref();
  fs.closeSync(outFd);
  fs.closeSync(errFd);
  if (!child.pid) {
    process.stderr.write(`Failed to launch detached ${roleArg} process.\n`);
    process.exit(1);
  }
  if (pidFile) {
    fs.writeFileSync(pidFile, String(child.pid), "utf8");
  } else {
    process.stdout.write(String(child.pid));
  }
  process.exit(0);
}

const [role, marker, mode] = process.argv.slice(2);
const preflight = mode === "check";
const root = path.resolve(__dirname, "..");
process.on("SIGHUP", () => {});

function watchStop(close) {
  let closing = false;
  const stop = async () => {
    if (closing) return;
    closing = true;
    clearInterval(timer);
    try { await close(); }
    catch { process.stderr.write("CloudPilot local shutdown failed.\n"); process.exitCode = 1; }
  };
  const timer = setInterval(() => { if (fs.existsSync(marker)) void stop(); }, 250);
  timer.unref();
  return stop;
}

async function run() {
  if (!["api", "frontend"].includes(role) || (!preflight && !path.isAbsolute(marker || ""))) throw new Error("Invalid local process arguments.");
  if (!preflight && fs.existsSync(marker)) throw new Error("Stop was requested before launch.");
  if (role === "api") {
    const phase = path.join(root, "phase-08");
    if (process.cwd().toLowerCase() !== phase.toLowerCase()) throw new Error("Run the API from phase-08.");
    // WMI-created detached processes can inherit a stale user-level environment.
    // The local API's operator-approved telemetry policy is the one in its .env.
    let localSettings;
    try { localSettings = parseEnv(fs.readFileSync(path.join(phase, ".env"), "utf8")); }
    catch { throw new Error("Could not read the local API telemetry policy from phase-08/.env."); }
    for (const key of [
      "CLOUDPILOT_TELEMETRY_NETWORK_MODE",
      "CLOUDPILOT_TELEMETRY_ALLOWED_LOCAL_TARGETS",
      "CLOUDPILOT_TELEMETRY_ALLOWED_PRIVATE_TARGETS",
      "CLOUDPILOT_TELEMETRY_ALLOWED_PUBLIC_PORTS"
    ]) {
      if (Object.prototype.hasOwnProperty.call(localSettings, key)) process.env[key] = localSettings[key];
      else delete process.env[key];
    }
    const missing = ["DATABASE_URL", "OIDC_ISSUER", "OIDC_AUDIENCE", "OIDC_TENANT_ID", "OIDC_ALLOWED_CLIENT_IDS"]
      .filter((key) => !process.env[key]?.trim());
    if (missing.length) throw new Error(`Missing API configuration: ${missing.join(", ")}.`);
    let url;
    try { url = new URL(process.env.DATABASE_URL); } catch { throw new Error("DATABASE_URL is invalid."); }
    if (!["postgres:", "postgresql:"].includes(url.protocol) || !["localhost", "127.0.0.1"].includes(url.hostname) ||
        (url.port || "5432") !== "5432" || url.pathname !== "/cloudpilot_test" || url.username !== "cloudpilot_runtime")
      throw new Error("DATABASE_URL must target the existing local cloudpilot_test database as cloudpilot_runtime.");
    if (process.env.HOST && process.env.HOST !== "127.0.0.1" || process.env.PORT && process.env.PORT !== "3000")
      throw new Error("The local stack expects the API at 127.0.0.1:3000.");
    process.env.CLOUDPILOT_ENABLE_REMEDIATION_WORKER = "false";
    delete process.env.MIGRATION_DATABASE_URL;
    const entry = path.join(phase, "dist", "phase-08", "src", "main.js");
    if (!fs.existsSync(entry)) throw new Error("Build Phase 08 with npm run build before starting.");
    const { createProductionJwtConfig, main } = require(entry);
    createProductionJwtConfig(process.env);
    if (preflight) return;
    const startup = main();
    watchStop(async () => { process.emit("SIGTERM"); });
    await startup;
    return;
  }

  const frontend = path.join(root, "frontend");
  if (process.cwd().toLowerCase() !== frontend.toLowerCase()) throw new Error("Run Vite from frontend.");
  const vitePath = path.join(frontend, "node_modules", "vite", "dist", "node", "index.js");
  if (!fs.existsSync(vitePath)) throw new Error("Install the frontend dependencies with npm ci before starting.");
  const { createServer, loadEnv } = await import(pathToFileURL(vitePath));
  const settings = loadEnv("development", frontend, "VITE_");
  const missing = ["VITE_ENTRA_TENANT_ID", "VITE_ENTRA_CLIENT_ID", "VITE_ENTRA_API_CLIENT_ID", "VITE_ENTRA_API_SCOPE"]
    .filter((key) => !settings[key]?.trim());
  if (missing.length) throw new Error(`Missing frontend configuration: ${missing.join(", ")}.`);
  if (preflight) return;
  const server = await createServer({ root: frontend, server: { host: "127.0.0.1", port: 5173, strictPort: true } });
  const stop = watchStop(() => server.close());
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await server.listen();
}

run().catch((error) => {
  // Only locally constructed errors are safe to show. Dependency errors may contain config values.
  const message = /^(Invalid local|Stop was|Run the API|Run Vite|Missing API|Missing frontend|DATABASE_URL|The local stack|Build Phase|Install the frontend)/.test(error.message)
    ? error.message : `CloudPilot ${role} startup failed. Check its local configuration and port.`;
  process.stderr.write(message + "\n");
  process.exitCode = 1;
});
