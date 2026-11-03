import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export class DeskError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function openStore(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS tickets (
      id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, contact TEXT NOT NULL,
      subject TEXT NOT NULL, owner TEXT NOT NULL DEFAULT 'automation',
      draft TEXT NOT NULL DEFAULT '', version INTEGER NOT NULL DEFAULT 0,
      approved_version INTEGER, send_state TEXT NOT NULL DEFAULT 'DRAFT'
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY, ticket_id INTEGER NOT NULL, event_id TEXT NOT NULL,
      body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS inbound_events (
      tenant_id TEXT NOT NULL, event_id TEXT NOT NULL, ticket_id INTEGER NOT NULL,
      received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (tenant_id, event_id)
    );
    CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY, ticket_id INTEGER NOT NULL, action TEXT NOT NULL,
      detail TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS attempts (
      id INTEGER PRIMARY KEY, ticket_id INTEGER NOT NULL, version INTEGER NOT NULL,
      client_ref TEXT NOT NULL UNIQUE, body TEXT NOT NULL,
      state TEXT NOT NULL, provider_id TEXT,
      UNIQUE(ticket_id, version)
    );
    INSERT OR IGNORE INTO tickets(id, tenant_id, contact, subject) VALUES
      (101, 'alpha', 'Jordan Demo', 'Cannot resume my practice exam'),
      (202, 'beta', 'Casey Example', 'Course completion is missing');
  `);
  // Single-process app: an attempt still SENDING at startup belonged to a process that died mid-send.
  // The provider may or may not have it, so it becomes UNKNOWN and waits for Check delivery.
  tx(db, () => {
    for (const a of db.prepare("SELECT id, ticket_id, client_ref FROM attempts WHERE state = 'SENDING'").all()) {
      db.prepare("UPDATE attempts SET state = 'UNKNOWN' WHERE id = ?").run(a.id);
      db.prepare("UPDATE tickets SET send_state = 'UNKNOWN' WHERE id = ?").run(a.ticket_id);
      record(db, a.ticket_id, 'restart_recovery', `${a.client_ref} was in flight at restart; outcome unknown`);
    }
  });
  return db;
}

// All-or-nothing write. IMMEDIATE takes the write lock up front so a second process waits instead of interleaving.
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = fn(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}

export function record(db, id, action, detail) {
  db.prepare('INSERT INTO audit(ticket_id, action, detail) VALUES (?, ?, ?)')
    .run(id, action, detail);
}

export function ticketView(db, row) {
  return {
    ...row,
    messages: db.prepare('SELECT * FROM messages WHERE ticket_id = ? ORDER BY id').all(row.id),
    audit: db.prepare('SELECT * FROM audit WHERE ticket_id = ? ORDER BY id').all(row.id),
    attempts: db.prepare('SELECT * FROM attempts WHERE ticket_id = ? ORDER BY id').all(row.id)
  };
}

// Synthetic identities only. Treat server-side identity as authoritative.
export const actors = {
  'demo-alpha-token': { id: 'agent-alpha', tenantId: 'alpha' },
  'demo-beta-token': { id: 'agent-beta', tenantId: 'beta' }
};
