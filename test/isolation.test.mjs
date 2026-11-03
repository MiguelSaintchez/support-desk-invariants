import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { DeskService } from '../src/service.mjs';
import { serverEnv, startServer, stopServer } from './helpers.mjs';

const alpha = { id: 'agent-alpha', tenantId: 'alpha' };
const beta = { id: 'agent-beta', tenantId: 'beta' };

test('another organization cannot read or change a ticket by guessing its ID', async () => {
  const delivered = [];
  const s = new DeskService({ provider: {
    send: async m => { delivered.push(m); return { providerMessageId: 'p-1' }; },
    lookup: async () => ({ state: 'not_found' })
  } });
  try {
    s.receiveWebhook({ tenantId: 'alpha', ticketId: 101, eventId: 'e-1', body: 'alpha private text' });
    s.updateDraft(alpha, 101, 'Alpha draft'); s.approveDraft(alpha, 101);
    const before = s.getTicket(alpha, 101);

    const notFound = { status: 404 };
    assert.throws(() => s.getTicket(beta, 101), notFound);
    assert.throws(() => s.updateDraft(beta, 101, 'beta overwrite'), notFound);
    assert.throws(() => s.approveDraft(beta, 101), notFound);
    assert.throws(() => s.handoff(beta, 101), notFound);
    await assert.rejects(s.sendReply(beta, 101), notFound);
    await assert.rejects(s.sendReply(beta, 101, { automatic: true }), notFound);
    await assert.rejects(s.reconcile(beta, 101), notFound);

    assert.deepEqual(s.getTicket(alpha, 101), before);
    assert.equal(delivered.length, 0);
  } finally { s.close(); }
});

test('HTTP: a beta token cannot read or edit alpha ticket 101, even with tenantId in the body', async () => {
  const { dir, base, env } = serverEnv('desk-iso-');
  const call = (token, path, body) => fetch(base + path, { method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer demo-${token}-token` },
    body: body && JSON.stringify(body) });
  const server = await startServer(env);
  try {
    assert.equal((await call('alpha', '/api/tickets/101/draft', { body: 'Alpha draft' })).status, 200);
    const before = await (await call('alpha', '/api/tickets/101')).json();

    assert.equal((await call('beta', '/api/tickets/101')).status, 404);
    assert.equal((await call('beta', '/api/tickets/101/draft', { tenantId: 'alpha', body: 'x' })).status, 404);

    const after = await (await call('alpha', '/api/tickets/101')).json();
    assert.equal(after.draft, 'Alpha draft');
    assert.equal(after.version, before.version);
    assert.deepEqual(after.audit, before.audit);
  } finally {
    await stopServer(server);
    rmSync(dir, { recursive: true, force: true });
  }
});
