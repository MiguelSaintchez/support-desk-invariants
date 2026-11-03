import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DeskService } from '../src/service.mjs';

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
