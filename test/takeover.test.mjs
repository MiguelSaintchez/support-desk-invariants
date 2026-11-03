import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DeskService } from '../src/service.mjs';

const alpha = { id: 'agent-alpha', tenantId: 'alpha' };

function fakeProvider() {
  const delivered = [];
  return {
    delivered,
    send: async m => { delivered.push(m); return { providerMessageId: 'p-' + delivered.length }; },
    lookup: async () => ({ state: 'not_found' })
  };
}

test('after takeover the server refuses an automation dispatch and audits it', async () => {
  const provider = fakeProvider();
  const s = new DeskService({ provider });
  try {
    s.updateDraft(alpha, 101, 'Approved text'); s.approveDraft(alpha, 101);
    s.handoff(alpha, 101);
    const err = await s.sendReply(alpha, 101, { automatic: true }).then(() => null, e => e);
    assert.equal(provider.delivered.length, 0);
    assert.equal(err?.status, 409);
    assert.match(err.message, /took over/);
    const t = s.getTicket(alpha, 101);
    assert.ok(t.audit.some(a => a.action === 'automation_blocked'));
    assert.equal(t.attempts.length, 0);
  } finally { s.close(); }
});

test('after takeover the human can still send an approved reply', async () => {
  const provider = fakeProvider();
  const s = new DeskService({ provider });
  try {
    s.handoff(alpha, 101);
    s.updateDraft(alpha, 101, 'Human reply'); s.approveDraft(alpha, 101);
    const t = await s.sendReply(alpha, 101);
    assert.equal(t.send_state, 'SENT');
    assert.equal(provider.delivered.length, 1);
  } finally { s.close(); }
});

test('before takeover, automation still needs approval', async () => {
  const provider = fakeProvider();
  const s = new DeskService({ provider });
  try {
    s.updateDraft(alpha, 101, 'Suggested text');
    await assert.rejects(s.sendReply(alpha, 101, { automatic: true }), { status: 409 });
    s.approveDraft(alpha, 101);
    await s.sendReply(alpha, 101, { automatic: true });
    assert.equal(provider.delivered.length, 1);
  } finally { s.close(); }
});
