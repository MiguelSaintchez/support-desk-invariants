import { randomUUID } from 'node:crypto';
import { openStore, record, ticketView, tx, DeskError } from './store.mjs';

// This inherited implementation is intentionally incomplete. See README acceptance criteria.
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
    if (!t || !event.eventId || typeof event.body !== 'string') throw new DeskError(400, 'Invalid event');
    this.db.prepare('INSERT INTO messages(ticket_id, event_id, body) VALUES (?, ?, ?)')
      .run(t.id, event.eventId, event.body);
    record(this.db, t.id, 'inbound', event.eventId);
    return { accepted: true };
  }
  updateDraft(actor, id, body) {
    this.row(actor, id);
    if (typeof body !== 'string' || !body.trim()) throw new DeskError(400, 'A reply is required');
    this.db.prepare("UPDATE tickets SET draft = ?, version = version + 1, send_state = 'DRAFT' WHERE id = ? AND tenant_id = ?")
      .run(body, id, actor.tenantId);
    record(this.db, id, 'draft_updated', actor.id);
    return this.getTicket(actor, id);
  }
  approveDraft(actor, id) {
    const t = this.row(actor, id);
    if (!t.draft) throw new DeskError(400, 'No draft');
    this.db.prepare('UPDATE tickets SET approved_version = version WHERE id = ? AND tenant_id = ?').run(id, actor.tenantId);
    record(this.db, id, 'approved', actor.id);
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
    const attempt = this.claimDispatch(actor, id, who);
    let result;
    for (let n = 0; n < 2; n++) {
      try {
        result = await this.provider.send({ clientRef: attempt.client_ref, ticketId: id, body: attempt.body });
        break;
      } catch (error) {
        if (n === 1) throw error;
      }
    }
    tx(this.db, () => {
      this.db.prepare("UPDATE attempts SET state = 'SENT', provider_id = ? WHERE id = ?").run(result.providerMessageId, attempt.id);
      this.db.prepare("UPDATE tickets SET send_state = 'SENT' WHERE id = ? AND version = ?").run(id, attempt.version);
      record(this.db, id, 'sent', `${who}: v${attempt.version} ${result.providerMessageId}`);
    });
    return this.getTicket(actor, id);
  }
  // Check and claim are one INSERT ... SELECT, done before any await, so the database decides which request wins.
  // UNIQUE(ticket_id, version) makes a second claim on the same approved version fail.
  claimDispatch(actor, id, who) {
    const clientRef = randomUUID();
    let claimed = 0;
    try {
      claimed = tx(this.db, () => {
        const n = this.db.prepare(`INSERT INTO attempts(ticket_id, version, client_ref, body, state)
          SELECT id, version, ?, draft, 'SENDING' FROM tickets
          WHERE id = ? AND tenant_id = ? AND approved_version = version`).run(clientRef, id, actor.tenantId).changes;
        if (n) {
          this.db.prepare("UPDATE tickets SET send_state = 'SENDING' WHERE id = ?").run(id);
          record(this.db, id, 'dispatch_started', `${who}: ${clientRef}`);
        }
        return n;
      });
    } catch (error) {
      if (!/UNIQUE constraint failed/.test(error.message)) throw error;
    }
    if (!claimed) throw this.refusal(actor, id);
    return this.db.prepare('SELECT * FROM attempts WHERE client_ref = ?').get(clientRef);
  }
  refusal(actor, id) {
    const t = this.row(actor, id);
    if (t.approved_version !== t.version) return new DeskError(409, 'Approve the current saved draft first');
    const prior = this.db.prepare('SELECT state FROM attempts WHERE ticket_id = ? AND version = ?').get(id, t.version);
    if (prior) return new DeskError(409, `This approved version was already dispatched (${prior.state})`);
    return new DeskError(409, 'Send refused');
  }
  async reconcile(actor, id) {
    this.row(actor, id);
    throw new DeskError(501, 'Reconciliation has not been implemented');
  }
}
