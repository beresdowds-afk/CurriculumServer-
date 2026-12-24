import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { afterEach, describe, it } from 'node:test';
import { createCipaApp } from '../apps/curriculum-provisioning-agent/server';

const servers: Server[] = [];

async function startTestServer(): Promise<string> {
  const app = createCipaApp();

  const server = await new Promise<Server>((resolve, reject) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    instance.on('error', reject);
  });

  servers.push(server);

  const address = server.address();

  assert.ok(address && typeof address !== 'string');

  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(server =>
      new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      })
    )
  );
});

describe('Standalone CIPA server', () => {
  it('provides a healthy liveness endpoint', async () => {
    const base = await startTestServer();
    const response = await fetch(`${base}/healthz`);
    const body = await response.json() as { status: string };

    assert.equal(response.status, 200);
    assert.equal(body.status, 'alive');
  });

  it('reports unavailable readiness', async () => {
    const base = await startTestServer();
    const response = await fetch(`${base}/readyz`);
    const body = await response.json() as {
      ready: boolean;
      status: string;
    };

    assert.equal(response.status, 503);
    assert.equal(body.ready, false);
    assert.equal(body.status, 'not_ready');
  });

  it('does not expose an in-memory request list', async () => {
    const base = await startTestServer();
    const response = await fetch(`${base}/api/v1/agent/requests`);

    assert.equal(response.status, 503);

    const body = await response.json() as {
      success: boolean;
      errorCode: string;
    };

    assert.equal(body.success, false);
    assert.equal(body.errorCode, 'CIPA_DEPENDENCIES_UNAVAILABLE');
  });

  it('does not accept provisioning requests while dependencies are unavailable', async () => {
    const base = await startTestServer();

    const response = await fetch(`${base}/api/v1/agent/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: 'Provision a school',
        approverEmail: 'attacker@example.test'
      })
    });

    assert.equal(response.status, 503);

    const body = await response.json() as {
      success: boolean;
      errorCode: string;
    };

    assert.equal(body.success, false);
    assert.equal(body.errorCode, 'CIPA_DEPENDENCIES_UNAVAILABLE');
  });

  it('does not allow approval or execution routes to bypass the unavailable gate', async () => {
    const base = await startTestServer();

    for (const path of [
      '/api/v1/agent/requests/test/evaluate',
      '/api/v1/agent/requests/test/plan',
      '/api/v1/agent/requests/test/submit',
      '/api/v1/agent/requests/test/piam-approval',
      '/api/v1/agent/requests/test/cancel'
    ]) {
      const response = await fetch(`${base}${path}`, { method: 'POST' });
      assert.equal(response.status, 503, path);
    }
  });

  it('rejects malformed JSON with a specific client error', async () => {
    const base = await startTestServer();

    const response = await fetch(`${base}/api/v1/agent/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"prompt":'
    });

    assert.equal(response.status, 400);

    const body = await response.json() as { errorCode: string };
    assert.equal(body.errorCode, 'CIPA_INVALID_JSON');
  });

  it('rejects oversized JSON payloads', async () => {
    const base = await startTestServer();

    const response = await fetch(`${base}/api/v1/agent/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'x'.repeat(70 * 1024) })
    });

    assert.equal(response.status, 413);

    const body = await response.json() as { errorCode: string };
    assert.equal(body.errorCode, 'CIPA_PAYLOAD_TOO_LARGE');
  });

  it('replaces invalid correlation IDs with generated UUIDs', async () => {
    const base = await startTestServer();

    const response = await fetch(`${base}/api/v1/agent/requests`, {
      headers: { 'X-Correlation-Id': 'invalid correlation id' }
    });

    assert.equal(response.status, 503);

    const correlationId = response.headers.get('X-Correlation-Id');
    assert.ok(correlationId);
    assert.match(
      correlationId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );
    assert.notEqual(correlationId, 'invalid correlation id');
  });

  it('returns a correlation ID for operational failures', async () => {
    const base = await startTestServer();

    const response = await fetch(`${base}/api/v1/agent/requests`, {
      headers: { 'X-Correlation-Id': 'cipa-test-correlation' }
    });

    assert.equal(response.status, 503);
    assert.equal(
      response.headers.get('X-Correlation-Id'),
      'cipa-test-correlation'
    );
  });
});
