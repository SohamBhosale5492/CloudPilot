import assert from 'node:assert/strict';
import test from 'node:test';
import { PublicConnectorApiRoutes } from '../../src/api/runtime-setup-api.js';
import { PrismaConnectorTelemetryBridge } from '../../src/runtime/connector-service.js';

test('experimental public connector routes reject operations before accessing the service', async () => {
  const routes = new PublicConnectorApiRoutes({} as never);
  for (const pathname of ['/api/v1/connectors/register', '/api/v1/connectors/poll', '/api/v1/connectors/jobs/example/result']) {
    let status = 0;
    const handled = await routes.handle({ pathname, method: 'POST', sendJson: (code: number) => { status = code; } } as never);
    assert.equal(handled, true);
    assert.equal(status, 503);
  }
});

test('existing connector mode yields incomplete evidence without querying or enqueueing', async () => {
  const bridge = new PrismaConnectorTelemetryBridge({} as never, {} as never);
  const result = await bridge.inspectViaConnector({ tenantId: 't', projectId: 'p', scanId: 's',
    requirement: { id: 'health', signal: 'health', kind: 'http', endpoint: '/health' },
    inspectorConfig: {}, signal: new AbortController().signal });
  assert.equal(result.available, false);
  assert.equal(result.complete, false);
});
