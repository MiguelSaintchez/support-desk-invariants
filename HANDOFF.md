# Handoff

## Changes and ownership

One commit per fix; I reviewed every diff. Mock provider, fixtures and dependencies unchanged.

- **Isolation** (`33e6096`). Ticket reads and writes are scoped to the bearer token's organization, never a body `tenantId`; others get 404.
- **Exact approval** (`68a521c`, `ff0e7ea`). A send needs `approved_version = version`; saving bumps the version. Check and claim are one `INSERT ... SELECT` before the provider call; `UNIQUE(ticket_id, version)` makes overlapping clicks send the approved snapshot once. `POST /approve` optionally accepts `{version}` (sent by the UI); `{}` still approves the current version per the contract.
- **Honest delivery** (`7a1c72b`). One provider call per claim, `clientRef` stored first. A 503 becomes `FAILED`; anything else `UNKNOWN`, never retried. An open `SENDING` or `UNKNOWN` attempt blocks every send; at startup a leftover `SENDING` becomes `UNKNOWN`. Reconcile looks up the `clientRef`; only `delivered` resolves to `SENT`.
- **Takeover** (`d85e66e`). Automatic dispatch must match `owner = 'automation'` in the same claim, so a committed takeover wins. Refusals return 409 and are audited.
- **Inbound duplicates** (`cd6c82a`). `inbound_events` keyed by `(tenant_id, event_id)`; event, message and audit commit together. Replays get 200, `duplicate: true`.
- **Inbox view** (`72e0c9a`). "Next safe action", readable attempts and audit. Customer text stays `textContent`.

## Verification

`npm test`: 23 pass, 0 fail (starter: 2 of 2). Each new test failed on the code before its fix (`docs/evidence/red-*.txt`):

- Isolation: beta read ticket 101; over HTTP, 200 instead of 404.
- Approval: edited text was sent; two overlapping sends both delivered.
- Delivery: a timeout produced 2 deliveries; a restart left `SENDING`.
- Takeover: automation delivered after takeover.
- Inbound: a replay stored 2 messages; 5 overlapping HTTP replays stored 5.

HTTP tests run the real server, including a restart. Manual-only checks: below and `docs/evidence/ui-check.txt`.

Manual run (Windows 11, PowerShell 5.1, fresh `data/`), all 8 passed: webhook replay; XSS body shown as text; `accept_then_timeout`; `accept_then_delay` with Ctrl+C and restart; `reject_before_accept` resent with the same `clientRef`; takeover; unsaved edit not sent; Beta sees only 202. The provider ledger never showed a second delivery for one attempt.

## Operator instructions

- `UNKNOWN`: the reply may have been delivered. The ticket cannot send until resolved.
- Press Check delivery. If the provider finds the reference, it becomes `SENT`; nothing is resent.
- Do not retype and resend or edit the database. If it stays `UNKNOWN`, confirm with the customer another way and escalate.
- `FAILED`: refused before acceptance, so sending the same approved reply again is safe.
- After a restart, an in-flight send shows as `UNKNOWN`.

## Remaining risks and production plan

- Startup recovery assumes one process; a second would mark the first's in-flight send `UNKNOWN`. Production needs a lease per attempt.
- `not_found` leaves `UNKNOWN` with no exit; no "mark failed" action records the operator's decision.
- Approval binds to a version number, not a hash of `{to, channel, body}`, so a direct database edit would not invalidate it.
- PowerShell 5.1: `npm.ps1` may be blocked (use `npm.cmd`), piped JSON gets a BOM the server rejects, and quoted JSON with spaces breaks.
- UI: no automated test; error notices sit at the top, easy to miss when scrolled; `/favicon.ico` returns 401. Fixture tokens, one SQLite file, no rate limits.

GHL pilot: confirm idempotency keys and lookup by our reference; without them, `UNKNOWN` goes to a human queue. Test signatures and redelivery in a sandbox, then one internal ticket. Alert on stale `UNKNOWN`; watch `FAILED`, blocked automation and duplicate webhooks. Rollback: automation off, manual sends only; the schema change is one additive table.

## How to run

Node.js 24 or newer, no install step.

```
npm test
npm run provider       # terminal A
npm start              # terminal B, http://127.0.0.1:4300
npm run event          # webhook replay
npm run mode accept_then_timeout
```

Other modes: `normal`, `reject_before_accept`, `accept_then_delay`. Fresh fixture: stop both, delete only `data/`.

## AI use and time

Claude Code wrote the code and tests; I reviewed each diff before committing. Claude chat helped me prioritize and review. Changed suggestion: Claude Code's plan blocked repeat sends per version only. Reviewing it, I required any open UNKNOWN attempt to block every version, since an edited and re-approved reply could otherwise resend without evidence. A test failed first (v2 sent while v1 was UNKNOWN), then passed. Claude Code also reordered early red-run asserts so they failed on deliveries, not status codes; I accepted that after checking the new red output.

Time: one continuous session, 9:00 to ~11:45 AM CST (about 2 h 45 min).
