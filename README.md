# Support desk invariants

A small support inbox whose job is to never lie to the agent about what the customer actually received.

Node 24, built-in SQLite, no npm dependencies. A mock CRM provider runs next to it and misbehaves on demand: it accepts a message and then times out, rejects before accepting, or answers ten seconds late. The desk has to stay honest through all of that, including a restart in the middle of a send.

## Where it came from

This was a timed take-home for a remote full-stack role: three hours to make one support workflow safe under replayed webhooks, overlapping requests and restarts. I used about 2 h 45 min. The starter supplied the mock provider, the fixture identities, the HTTP routes and a deliberately incomplete service layer with two smoke tests. The fixes, the 21 new tests, the red/green evidence and the handoff are mine.

The commit history is the real record. One commit per fix, and each fix came with a test that failed first.

## What it guarantees

| Invariant | How | Tests |
|---|---|---|
| A replayed webhook changes nothing | `inbound_events` is keyed by `(tenant_id, event_id)`. The event row, the message and the audit entry commit in one transaction. A replay hits the key and gets `200 {duplicate: true}`, so the sender stops retrying | `test/inbound.test.mjs` |
| One organization never touches another's tickets | Every query is scoped to the organization resolved from the bearer token. A `tenantId` in the request body is ignored and foreign tickets return 404 | `test/isolation.test.mjs` |
| Only the exact approved text goes out, and only once | Saving a draft bumps its version, which voids the approval. The claim is a single `INSERT ... SELECT` that checks `approved_version = version` before any await, and `UNIQUE(ticket_id, version)` makes the second of two overlapping clicks lose | `test/approval.test.mjs` |
| An uncertain send is never resent | The `clientRef` is stored before the provider call. A 503 becomes `FAILED`. A timeout or a dropped connection becomes `UNKNOWN` and blocks every send on that ticket until someone checks delivery | `test/delivery.test.mjs` |
| A restart mid-send doesn't send twice | At startup, any attempt still marked `SENDING` becomes `UNKNOWN` | `test/delivery.test.mjs` |
| Automation stops when a human takes over | An automatic dispatch requires `owner = 'automation'` inside the same claim, so a committed takeover always wins. The human can still send an approved reply | `test/takeover.test.mjs` |

Customer text is rendered with `textContent`, so a message body can't inject HTML into the inbox.

## Delivery states

- `SENDING`: claimed and handed to the provider.
- `SENT`: the provider returned an id, or Check delivery found the `clientRef`.
- `FAILED`: rejected before acceptance (503). Sending the same approved reply again is safe.
- `UNKNOWN`: the provider may have it. Nothing else sends on this ticket. Check delivery looks up the `clientRef`, and `delivered` resolves it to `SENT` without resending. `not_found` proves nothing, so the attempt stays `UNKNOWN`.

## Run it

Node.js 24 or newer. No install step.

```sh
npm test                          # 23 tests
npm run provider                  # terminal A: mock provider on 127.0.0.1:4301
npm start                         # terminal B: inbox on http://127.0.0.1:4300
npm run event                     # inbound webhook; run it twice to replay it
npm run mode accept_then_timeout  # switch the provider's behavior
```

Provider modes:

- `normal`
- `accept_then_timeout`: stores the delivery, then answers 504.
- `reject_before_accept`: answers 503 and stores nothing.
- `accept_then_delay`: stores the delivery and answers 10 s later. Kill the app inside that window to test restart recovery.

`GET http://127.0.0.1:4301/deliveries` shows what the customer really received. The delivery tests count accepted calls on a fake provider ledger the same way, so an attempt marked sent that never arrived, or a reply that arrived twice, fails them.

State lives in `data/`. For a clean run, stop both processes and delete `data/`.

Fixture identities, fake and hard-coded on purpose:

- `Authorization: Bearer demo-alpha-token`: organization `alpha`, ticket 101
- `Authorization: Bearer demo-beta-token`: organization `beta`, ticket 202
- `X-Demo-Webhook-Secret: fictional-webhook-secret`: webhook ingress

| Route | |
|---|---|
| `GET /api/tickets` | tickets for the caller's organization |
| `GET /api/tickets/:id` | one ticket with its messages, attempts and audit trail |
| `POST /api/tickets/:id/draft` `{body}` | save the draft as a new version |
| `POST /api/tickets/:id/approve` `{version?}` | approve the current version; with `version`, only if that is still the saved one |
| `POST /api/tickets/:id/send` | send the approved version |
| `POST /api/tickets/:id/automation` | test trigger for an automatic send |
| `POST /api/tickets/:id/handoff` | assign the ticket to a human |
| `POST /api/tickets/:id/reconcile` | check delivery of the open attempt |
| `POST /webhooks/ghl` `{tenantId, ticketId, eventId, body}` | inbound customer message |

A refused approval or send returns 409 with a reason the inbox shows to the agent; an invalid draft or event returns 400.

## Evidence

`docs/evidence/red-*.txt` is each new test run against the code before its fix, and `green-*.txt` is the same test after it. `ui-check.txt` records the manual browser checks. [`HANDOFF.md`](HANDOFF.md) is the handoff I submitted: what changed, what I ran, operator instructions, the production plan and how I used AI.

## Known limits

- Startup recovery assumes a single process. A second instance would mark the first one's in-flight send `UNKNOWN`; production needs a lease per attempt.
- An `UNKNOWN` attempt the provider can't find has no exit yet. There's no action that records an operator's decision to mark it failed.
- Approval binds to a version number, not a hash of the message, so a direct database edit wouldn't void it.
- Fixture tokens, one SQLite file, no rate limiting.

## License

None. Part of the code came from the exercise starter, so I can't grant a license for it. Read it freely; don't reuse it.
