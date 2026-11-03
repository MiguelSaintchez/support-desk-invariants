import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeskService } from '../src/service.mjs';

const alpha = { id: 'agent-alpha', tenantId: 'alpha' };

// Fake provider with a ledger like the mock's: every accepted call is a delivery, clientRef is not deduplicated.
// mode: 'normal' | 'accept_then_unknown' (accepts, then the caller sees an uncertain error) | 'reject' (503-style)
// | 'hang' (accepts, never answers: the process dies mid-send). lookup can be forced to 'not_found' or to throw.
function fakeProvider({ mode = 'normal', lookup = 'ledger' } = {}) {
  const p = {
    mode, deliveries: [], sendCalls: 0,
    async send(m) {
      p.sendCalls++;
      if (p.mode === 'reject') throw Object.assign(new Error('not accepted'), { kind: 'not_accepted' });
      p.deliveries.push(m);
      if (p.mode === 'accept_then_unknown') throw Object.assign(new Error('timeout'), { kind: 'unknown' });
      if (p.mode === 'hang') return new Promise(() => {});
      return { providerMessageId: 'p-' + p.deliveries.length };
    },
    async lookup(clientRef) {
      if (lookup === 'throw') throw new Error('Lookup unavailable');
      const hits = p.deliveries.filter(d => d.clientRef === clientRef);
      if (lookup === 'not_found' || !hits.length) return { state: 'not_found' };
      return { state: 'delivered', providerMessageId: 'p-found', count: hits.length };
    }
  };
  return p;
}
const approve = (s, body = 'Approved text') => { s.updateDraft(alpha, 101, body); s.approveDraft(alpha, 101); };
// Returns the rejection so behavior is asserted before the status code.
const failure = p => p.then(() => assert.fail('expected the send to fail'), e => e);

test('an accepted-then-timeout send is recorded as UNKNOWN and never retried', async () => {
  const provider = fakeProvider({ mode: 'accept_then_unknown' });
  const s = new DeskService({ provider });
  try {
    approve(s);
    const err = await failure(s.sendReply(alpha, 101));
    assert.equal(provider.deliveries.length, 1);
    assert.equal(err.status, 502);
    const t = s.getTicket(alpha, 101);
    assert.equal(t.send_state, 'UNKNOWN');
    assert.equal(t.attempts.length, 1);
    assert.equal(t.attempts[0].state, 'UNKNOWN');
    assert.equal(t.attempts[0].client_ref, provider.deliveries[0].clientRef);
    assert.ok(t.audit.some(a => a.action === 'delivery_unknown'));
    await assert.rejects(s.sendReply(alpha, 101), { status: 409 });
    assert.equal(provider.sendCalls, 1);
  } finally { s.close(); }
});

test('an unresolved delivery blocks sending any other version', async () => {
  const provider = fakeProvider({ mode: 'accept_then_unknown' });
  const s = new DeskService({ provider });
  try {
    approve(s, 'Version one');
    await failure(s.sendReply(alpha, 101));
    provider.mode = 'normal';
    approve(s, 'Version two');
    await assert.rejects(s.sendReply(alpha, 101), { status: 409, message: /Unresolved delivery/ });
    assert.equal(provider.deliveries.length, 1);
    assert.equal(s.getTicket(alpha, 101).send_state, 'UNKNOWN');
  } finally { s.close(); }
});

test('a restart during a send leaves UNKNOWN and does not send a second time', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'desk-restart-'));
  const databasePath = join(dir, 'desk.sqlite');
  try {
    const before = fakeProvider({ mode: 'hang' });
    const s1 = new DeskService({ databasePath, provider: before });
    approve(s1);
    s1.sendReply(alpha, 101); // never settles: the process "dies" with the attempt in SENDING
    assert.equal(s1.getTicket(alpha, 101).attempts[0].state, 'SENDING');
    s1.close();

    const after = fakeProvider();
    const s2 = new DeskService({ databasePath, provider: after });
    try {
      const t = s2.getTicket(alpha, 101);
      assert.equal(t.attempts[0].state, 'UNKNOWN');
      assert.equal(t.send_state, 'UNKNOWN');
      assert.ok(t.audit.some(a => a.action === 'restart_recovery'));
      await assert.rejects(s2.sendReply(alpha, 101), { status: 409 });
      assert.equal(after.sendCalls, 0);
    } finally { s2.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('reconcile resolves UNKNOWN to SENT from provider evidence without resending', async () => {
  const provider = fakeProvider({ mode: 'accept_then_unknown' });
  const s = new DeskService({ provider });
  try {
    approve(s);
    await failure(s.sendReply(alpha, 101));
    assert.equal(provider.sendCalls, 1);
    const t = await s.reconcile(alpha, 101);
    assert.equal(t.send_state, 'SENT');
    assert.equal(t.attempts[0].state, 'SENT');
    assert.equal(t.attempts[0].provider_id, 'p-found');
    assert.equal(provider.sendCalls, 1);
  } finally { s.close(); }
});

for (const lookup of ['not_found', 'throw']) {
  test(`reconcile with ${lookup} stays UNKNOWN and does not resend`, async () => {
    const provider = fakeProvider({ mode: 'accept_then_unknown', lookup });
    const s = new DeskService({ provider });
    try {
      approve(s);
      await failure(s.sendReply(alpha, 101));
      assert.equal(provider.sendCalls, 1);
      const t = await s.reconcile(alpha, 101);
      assert.equal(t.send_state, 'UNKNOWN');
      assert.equal(t.attempts[0].state, 'UNKNOWN');
      assert.ok(t.audit.some(a => a.action === 'reconcile_inconclusive'));
      assert.equal(provider.sendCalls, 1);
    } finally { s.close(); }
  });
}

test('an explicit rejection before acceptance is a safe FAILED that can be sent again', async () => {
  const provider = fakeProvider({ mode: 'reject' });
  const s = new DeskService({ provider });
  try {
    approve(s);
    const err = await failure(s.sendReply(alpha, 101));
    assert.equal(provider.sendCalls, 1);
    let t = s.getTicket(alpha, 101);
    assert.equal(t.send_state, 'FAILED');
    assert.equal(t.attempts[0].state, 'FAILED');
    assert.equal(err.status, 502);
    provider.mode = 'normal';
    t = await s.sendReply(alpha, 101);
    assert.equal(t.send_state, 'SENT');
    assert.equal(provider.deliveries.length, 1);
  } finally { s.close(); }
});
