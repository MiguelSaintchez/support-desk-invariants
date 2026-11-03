import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeskService } from '../src/service.mjs';
import { serverEnv, startServer, stopServer } from './helpers.mjs';

const alpha = { id: 'agent-alpha', tenantId: 'alpha' };
const beta = { id: 'agent-beta', tenantId: 'beta' };
const event = { tenantId: 'alpha', ticketId: 101, eventId: 'event-1', body: 'Please help' };
const inbound = (s, actor, id) => s.getTicket(actor, id).audit.filter(a => a.action === 'inbound');

test('a replayed webhook event creates one message and one audit entry', () => {
  const s = new DeskService({ provider: {} });
  try {
    const first = s.receiveWebhook(event);
    const replay = s.receiveWebhook(event);
    assert.equal(s.getTicket(alpha, 101).messages.length, 1);
    assert.equal(inbound(s, alpha, 101).length, 1);
    assert.deepEqual(first, { accepted: true });
    assert.deepEqual(replay, { accepted: true, duplicate: true });
  } finally { s.close(); }
});

test('event identity is scoped to the organization', () => {
  const s = new DeskService({ provider: {} });
  try {
    s.receiveWebhook(event);
    assert.deepEqual(s.receiveWebhook({ ...event, tenantId: 'beta', ticketId: 202, body: 'Beta text' }), { accepted: true });
    assert.equal(s.getTicket(alpha, 101).messages.length, 1);
    assert.equal(s.getTicket(beta, 202).messages.length, 1);
  } finally { s.close(); }
});

test('a replay after restart is still a duplicate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'desk-inbound-'));
  const databasePath = join(dir, 'desk.sqlite');
  try {
    const s1 = new DeskService({ databasePath, provider: {} });
    s1.receiveWebhook(event); s1.close();
    const s2 = new DeskService({ databasePath, provider: {} });
    try {
      const replay = s2.receiveWebhook(event);
      assert.equal(s2.getTicket(alpha, 101).messages.length, 1);
      assert.equal(replay.duplicate, true);
    } finally { s2.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// End to end through the real HTTP server: auth, overlapping replays, and a process restart.
test('HTTP webhook: bad secret is rejected; overlapping and post-restart replays store one message', async () => {
  const { dir, base, env } = serverEnv('desk-http-');
  const post = secret => fetch(base + '/webhooks/ghl', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Demo-Webhook-Secret': secret }, body: JSON.stringify(event) });
  const messages = async () => (await (await fetch(base + '/api/tickets/101',
    { headers: { Authorization: 'Bearer demo-alpha-token' } })).json()).messages.length;
  let server = await startServer(env);
  try {
    assert.equal((await post('wrong-secret')).status, 401);
    assert.equal(await messages(), 0);
    const replies = await Promise.all(Array.from({ length: 5 }, () => post('fictional-webhook-secret')));
    assert.deepEqual(replies.map(r => r.status), [200, 200, 200, 200, 200]);
    assert.equal(await messages(), 1);
    await stopServer(server);
    server = await startServer(env);
    assert.equal((await post('fictional-webhook-secret')).status, 200);
    assert.equal(await messages(), 1);
  } finally {
    await stopServer(server);
    rmSync(dir, { recursive: true, force: true });
  }
});
