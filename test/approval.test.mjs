import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DeskService } from '../src/service.mjs';

const alpha = { id: 'agent-alpha', tenantId: 'alpha' };
const conflict = { status: 409 };

// Records every call; delayMs keeps the send in flight so overlapping requests really overlap.
function fakeProvider({ delayMs = 0 } = {}) {
  const delivered = [];
  return {
    delivered,
    send: async m => {
      delivered.push(m);
      if (delayMs) await new Promise(r => setTimeout(r, delayMs));
      return { providerMessageId: 'p-' + delivered.length };
    },
    lookup: async () => ({ state: 'not_found' })
  };
}

test('editing an approved draft invalidates the approval', async () => {
  const provider = fakeProvider();
  const s = new DeskService({ provider });
  try {
    s.updateDraft(alpha, 101, 'Approved text'); s.approveDraft(alpha, 101);
    s.updateDraft(alpha, 101, 'Edited after approval');
    await assert.rejects(s.sendReply(alpha, 101), conflict);
    assert.equal(provider.delivered.length, 0);
  } finally { s.close(); }
});

test('approving a version the agent no longer sees is refused', () => {
  const s = new DeskService({ provider: fakeProvider() });
  try {
    s.updateDraft(alpha, 101, 'Text the agent reviewed');      // v1, shown on screen
    s.updateDraft(alpha, 101, 'Text saved from another tab');  // v2, not reviewed
    assert.throws(() => s.approveDraft(alpha, 101, 1), conflict);
    assert.equal(s.getTicket(alpha, 101).approved_version, null);
    assert.equal(s.approveDraft(alpha, 101, 2).approved_version, 2);
    assert.equal(s.approveDraft(alpha, 101).approved_version, 2); // {} keeps working, per CONTRACT.md
  } finally { s.close(); }
});

test('overlapping send requests dispatch the approved version once', async () => {
  const provider = fakeProvider({ delayMs: 20 });
  const s = new DeskService({ provider });
  try {
    s.updateDraft(alpha, 101, 'Approved text'); s.approveDraft(alpha, 101);
    const results = await Promise.allSettled([s.sendReply(alpha, 101), s.sendReply(alpha, 101)]);
    assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(results.find(r => r.status === 'rejected').reason.status, 409);
    assert.equal(provider.delivered.length, 1);
  } finally { s.close(); }
});

test('a repeated click after a successful send does not send again', async () => {
  const provider = fakeProvider();
  const s = new DeskService({ provider });
  try {
    s.updateDraft(alpha, 101, 'Approved text'); s.approveDraft(alpha, 101);
    await s.sendReply(alpha, 101);
    await assert.rejects(s.sendReply(alpha, 101), conflict);
    assert.equal(provider.delivered.length, 1);
  } finally { s.close(); }
});

test('the provider receives the approved snapshot even if the draft changes mid-send', async () => {
  const provider = fakeProvider({ delayMs: 20 });
  const s = new DeskService({ provider });
  try {
    s.updateDraft(alpha, 101, 'Approved text'); s.approveDraft(alpha, 101);
    const sending = s.sendReply(alpha, 101);
    s.updateDraft(alpha, 101, 'Edited while sending');
    await sending;
    assert.equal(provider.delivered[0].body, 'Approved text');
    assert.equal(s.getTicket(alpha, 101).attempts[0].body, 'Approved text');
  } finally { s.close(); }
});
