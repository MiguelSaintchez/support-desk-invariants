import { randomUUID } from 'node:crypto';
import { openStore, record, ticketView, tx, DeskError } from './store.mjs';

// Started from a deliberately incomplete starter. README.md lists the invariants this now enforces.
export class DeskService {
  constructor({ databasePath = ':memory:', provider }) {
    this.db = openStore(databasePath);
    this.provider = provider;
  }
  close() { this.db.close(); }
  listTickets(actor) {
    return this.db.prepare('SELECT * FROM tickets WHERE tenant_id = ? ORDER BY id').all(actor.tenantId);
  }
  // Every ticket access goes through here, scoped to the server-resolved actor (never a client-supplied tenant).
  row(actor, id) {
    const row = this.db.prepare('SELECT * FROM tickets WHERE id = ? AND tenant_id = ?').get(id, actor.tenantId);
    if (!row) throw new DeskError(404, 'Ticket not found');
    return row;
  }
  getTicket(actor, id) { return ticketView(this.db, this.row(actor, id)); }
  receiveWebhook(event) {
    const t = this.db.prepare('SELECT * FROM tickets WHERE id = ? AND tenant_id = ?')
      .get(event.ticketId, event.tenantId);
    if (!t || typeof event.eventId !== 'string' || !event.eventId || typeof event.body !== 'string')
      throw new DeskError(400, 'Invalid event');
    // Event identity is (organization, eventId). The event row, the message and the audit entry commit together;
    // a replay hits the primary key, changes nothing and still gets 200 so the sender stops retrying.
    return tx(this.db, () => {
      const fresh = this.db.prepare(`INSERT INTO inbound_events(tenant_id, event_id, ticket_id) VALUES (?, ?, ?)
        ON CONFLICT DO NOTHING`).run(t.tenant_id, event.eventId, t.id).changes;
      if (!fresh) return { accepted: true, duplicate: true };
      this.db.prepare('INSERT INTO messages(ticket_id, event_id, body) VALUES (?, ?, ?)')
        .run(t.id, event.eventId, event.body);
      record(this.db, t.id, 'inbound', event.eventId);
      return { accepted: true };
    });
  }
  updateDraft(actor, id, body) {
    this.row(actor, id);
    if (typeof body !== 'string' || !body.trim()) throw new DeskError(400, 'A reply is required');
    // An open delivery stays visible on the ticket while the agent edits the next reply.
    this.db.prepare(`UPDATE tickets SET draft = ?, version = version + 1,
      send_state = CASE WHEN send_state IN ('SENDING', 'UNKNOWN') THEN send_state ELSE 'DRAFT' END
      WHERE id = ? AND tenant_id = ?`).run(body, id, actor.tenantId);
    record(this.db, id, 'draft_updated', actor.id);
    return this.getTicket(actor, id);
  }
  // With a version, approval only lands if that is still the saved draft (the one the agent was looking at).
  approveDraft(actor, id, version) {
    const t = this.row(actor, id);
    if (!t.draft) throw new DeskError(400, 'No draft');
    const expected = version === undefined ? null : Number(version);
    const n = this.db.prepare(`UPDATE tickets SET approved_version = version
      WHERE id = ? AND tenant_id = ? AND (? IS NULL OR version = ?)`).run(id, actor.tenantId, expected, expected).changes;
    if (!n) throw new DeskError(409, `The draft changed (now v${t.version}); review it before approving`);
    record(this.db, id, 'approved', `${actor.id}: v${expected ?? t.version}`);
    return this.getTicket(actor, id);
  }
  handoff(actor, id) {
    this.row(actor, id);
    this.db.prepare("UPDATE tickets SET owner = 'human' WHERE id = ? AND tenant_id = ?").run(id, actor.tenantId);
    record(this.db, id, 'human_handoff', actor.id);
    return this.getTicket(actor, id);
  }
  async sendReply(actor, id, { automatic = false } = {}) {
    this.row(actor, id);
    const who = automatic ? 'automation' : actor.id;
    const attempt = this.claimDispatch(actor, id, who, automatic);
    let result;
    try {
      // One call per claim. The provider does not deduplicate clientRef, so a blind retry can deliver twice.
      result = await this.provider.send({ clientRef: attempt.client_ref, ticketId: id, body: attempt.body });
    } catch (error) {
      const rejected = error.kind === 'not_accepted';
      this.settle(attempt, rejected ? 'FAILED' : 'UNKNOWN', null, rejected ? 'send_rejected' : 'delivery_unknown',
        `${who}: v${attempt.version} ${attempt.client_ref}`);
      throw new DeskError(502, rejected
        ? 'The provider rejected the message before accepting it. Nothing was delivered; it is safe to send again.'
        : 'Delivery is uncertain. Do not resend: use Check delivery.');
    }
    this.settle(attempt, 'SENT', result.providerMessageId, 'sent', `${who}: v${attempt.version} ${result.providerMessageId}`);
    return this.getTicket(actor, id);
  }
  // Moves an open attempt to an outcome. Only SENDING/UNKNOWN attempts move, so a late answer cannot undo a resolution.
  settle(attempt, state, providerId, action, detail) {
    tx(this.db, () => {
      const n = this.db.prepare(`UPDATE attempts SET state = ?, provider_id = COALESCE(?, provider_id)
        WHERE id = ? AND state IN ('SENDING', 'UNKNOWN')`).run(state, providerId, attempt.id).changes;
      if (!n) return;
      this.db.prepare("UPDATE tickets SET send_state = ? WHERE id = ? AND send_state IN ('SENDING', 'UNKNOWN')")
        .run(state, attempt.ticket_id);
      record(this.db, attempt.ticket_id, action, detail);
    });
  }
  // Check and claim are one INSERT ... SELECT, done before any await, so the database decides which request wins.
  // UNIQUE(ticket_id, version) makes a second claim on the same approved version fail. While any attempt on the
  // ticket is SENDING or UNKNOWN, nothing else is dispatched until a person checks delivery. An automatic dispatch
  // also needs owner = 'automation' in the same statement, so a takeover committed first always wins.
  claimDispatch(actor, id, who, automatic) {
    const ready = `id = ? AND tenant_id = ? AND (? = 0 OR owner = 'automation') AND approved_version = version
      AND NOT EXISTS (SELECT 1 FROM attempts u WHERE u.ticket_id = tickets.id AND u.state IN ('SENDING', 'UNKNOWN'))`;
    const params = [id, actor.tenantId, automatic ? 1 : 0];
    let attempt;
    try {
      attempt = tx(this.db, () => {
        // An explicit rejection (503) means never accepted, so that attempt may be claimed again with the same clientRef.
        const retried = this.db.prepare(`UPDATE attempts SET state = 'SENDING' WHERE state = 'FAILED'
          AND (ticket_id, version) IN (SELECT id, version FROM tickets WHERE ${ready})`).run(...params).changes;
        const clientRef = randomUUID();
        const inserted = retried ? 0 : this.db.prepare(`INSERT INTO attempts(ticket_id, version, client_ref, body, state)
          SELECT id, version, ?, draft, 'SENDING' FROM tickets WHERE ${ready}`).run(clientRef, ...params).changes;
        if (!retried && !inserted) return null;
        const claimed = this.db.prepare(`SELECT * FROM attempts WHERE ticket_id = ? AND state = 'SENDING'`).get(id);
        this.db.prepare("UPDATE tickets SET send_state = 'SENDING' WHERE id = ?").run(id);
        record(this.db, id, 'dispatch_started', `${who}: v${claimed.version} ${claimed.client_ref}`);
        return claimed;
      });
    } catch (error) {
      if (!/UNIQUE constraint failed/.test(error.message)) throw error;
    }
    if (!attempt) throw this.refusal(actor, id, automatic);
    return attempt;
  }
  // Explains a claim that inserted nothing. The checks mirror the claim's WHERE clause, most important first.
  refusal(actor, id, automatic) {
    const t = this.row(actor, id);
    if (automatic && t.owner !== 'automation') {
      tx(this.db, () => record(this.db, id, 'automation_blocked', `owner is ${t.owner}; automatic dispatch refused`));
      return new DeskError(409, 'A human took over this ticket; automation cannot send');
    }
    const open = this.db.prepare("SELECT state FROM attempts WHERE ticket_id = ? AND state IN ('SENDING', 'UNKNOWN')").get(id);
    if (open) return new DeskError(409, `Unresolved delivery (${open.state}): check delivery first`);
    if (t.approved_version !== t.version) return new DeskError(409, 'Approve the current saved draft first');
    const prior = this.db.prepare('SELECT state FROM attempts WHERE ticket_id = ? AND version = ?').get(id, t.version);
    if (prior) return new DeskError(409, `This approved version was already dispatched (${prior.state})`);
    return new DeskError(409, 'Send refused');
  }
  async reconcile(actor, id) {
    this.row(actor, id);
    const attempt = this.db.prepare(`SELECT * FROM attempts WHERE ticket_id = ? AND state IN ('SENDING', 'UNKNOWN')
      ORDER BY id DESC LIMIT 1`).get(id);
    if (!attempt) throw new DeskError(409, 'No uncertain delivery to check');
    let evidence;
    try { evidence = await this.provider.lookup(attempt.client_ref); }
    catch { evidence = { state: 'lookup_failed' }; }
    if (evidence.state === 'delivered') {
      const extra = evidence.count > 1 ? ` (provider reports ${evidence.count} deliveries)` : '';
      this.settle(attempt, 'SENT', evidence.providerMessageId, 'reconciled_delivered',
        `${actor.id}: ${attempt.client_ref} ${evidence.providerMessageId}${extra}`);
    } else {
      // not_found does not prove non-delivery: stay UNKNOWN and never resend from here.
      this.settle(attempt, 'UNKNOWN', null, 'reconcile_inconclusive',
        `${actor.id}: ${attempt.client_ref} ${evidence.state}, not resent`);
    }
    return this.getTicket(actor, id);
  }
}
