import { runConnectorPollOnce } from './connector-agent.js';

/** Credentials are supplied in the process environment and kept in memory. */
export async function runConnector(env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal): Promise<void> {
  const base = new URL(env.CLOUDPILOT_CONNECTOR_SERVER_URL ?? '');
  if (base.username || base.password || base.search || base.hash ||
      (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)))) {
    throw new Error('Connector server must use HTTPS or loopback HTTP.');
  }
  const origins = (env.CLOUDPILOT_CONNECTOR_APPROVED_ORIGINS ?? '').split(',').map(v => v.trim()).filter(Boolean);
  if (!origins.length) throw new Error('At least one approved target origin is required.');
  const fetchBounded: typeof fetch = (input, init) => fetch(input, { ...init, redirect: 'error', signal: AbortSignal.timeout(15000) });
  let token = env.CLOUDPILOT_CONNECTOR_TOKEN;
  if (!token) {
    const enrollmentToken = env.CLOUDPILOT_CONNECTOR_ENROLLMENT_TOKEN;
    if (!enrollmentToken) throw new Error('Connector credential or enrollment token is required.');
    const response = await fetchBounded(new URL('/api/v1/connectors/register', base), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enrollmentToken })
    });
    if (!response.ok) throw new Error(`Connector registration failed with HTTP ${response.status}.`);
    const body = await response.json() as { connectorToken?: unknown };
    if (typeof body.connectorToken !== 'string' || !body.connectorToken) throw new Error('Invalid registration response.');
    token = body.connectorToken;
  }
  while (!signal?.aborted) {
    await runConnectorPollOnce({ serverBaseUrl: base.origin, connectorToken: token, approvedOrigins: origins,
      allowLocalPrivateTargets: env.CLOUDPILOT_CONNECTOR_ALLOW_LOCAL === 'true', controlFetchImpl: fetchBounded });
    await new Promise<void>(resolve => {
      if (signal?.aborted) return resolve();
      const timer = setTimeout(done, 2000);
      function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); }
      signal?.addEventListener('abort', done, { once: true });
    });
  }
}

if (require.main === module) {
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  process.once('SIGTERM', () => controller.abort());
  void runConnector(process.env, controller.signal).catch(() => {
    process.stderr.write('Connector stopped: registration, authentication or polling failed.\n');
    process.exitCode = 1;
  });
}
