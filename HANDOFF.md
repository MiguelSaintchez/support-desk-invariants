# Handoff

## Summary

## Changes (per invariant)

**Isolation**
- `DeskService.row()` now loads a ticket by `id AND tenant_id` of the actor resolved from the bearer token. Every read and action (draft, approve, send, automation, handoff, reconcile) goes through it, so another organization gets 404.
- The `UPDATE` statements also carry `tenant_id`, so a future caller that skips `row()` still cannot write across tenants.
- A `tenantId` in a request body is ignored by every authenticated route.
- Test: `test/isolation.test.mjs` (red/green output in `docs/evidence/`). Its HTTP case runs the real server: a beta token gets 404 on ticket 101, also when the body says `tenantId: "alpha"`, and the ticket is unchanged. Against the starter it got 200.

**Exact approval and single dispatch**
- Sending used to need only "some version was approved", so an edit after approval went out unapproved. Now a send needs `approved_version = version`, and any draft save bumps `version`.
- The check and the claim are a single `INSERT ... SELECT` into `attempts`, run before the provider call. The existing `UNIQUE(ticket_id, version)` lets exactly one request per approved version win; the loser gets 409 with the reason.
- The provider receives the body snapshot stored on the attempt, not the live draft.
- `POST /approve` accepts an optional `{ "version": n }`; the UI sends the version on screen. If the saved draft moved on (another tab, another agent), approval is refused with 409. `{}` still works as in the contract.
- Test: `test/approval.test.mjs` (edit after approval, two overlapping sends, repeated click, snapshot).

**Honest delivery and recovery**
- The starter retried a failed send with a fresh `clientRef`, so a 504 after acceptance reached the customer twice. Now there is one provider call per claim, with the `clientRef` stored on the attempt before the call.
- Outcomes: success is `SENT` with `provider_id`; a 503 (`not_accepted`) is `FAILED` and may be sent again with the same attempt; anything else is `UNKNOWN`, audited, and answered with 502 "do not resend".
- While any attempt is `SENDING` or `UNKNOWN`, no version of that ticket can be sent (409). On startup, a leftover `SENDING` becomes `UNKNOWN` with a `restart_recovery` audit entry.
- `reconcile` looks up the stored `clientRef`: `delivered` resolves to `SENT` without resending; `not_found` or a failed lookup stays `UNKNOWN` (`reconcile_inconclusive`).
- Test: `test/delivery.test.mjs`, including a restart with an attempt left mid-send on a real SQLite file.

**Human takeover**
- The starter never looked at `owner`, so automation kept sending after a person took over. An automatic dispatch now has to match `owner = 'automation'` inside the same claim statement. Check and claim cannot be separated, so a takeover committed first always wins.
- A blocked automatic dispatch returns 409 and writes `automation_blocked` to the audit trail. The human can still send an approved reply.
- A message already dispatched before takeover is not recalled (allowed by the README).
- Test: `test/takeover.test.mjs`.

**Safe inbound delivery**
- Every replay used to add another customer message and audit entry. A new `inbound_events` table with `PRIMARY KEY (tenant_id, event_id)` records each event once; Alpha and Beta can both send `event-1`.
- The event row, the message and the audit entry share one transaction (`INSERT ... ON CONFLICT DO NOTHING`), so they succeed or fail together. A duplicate gets 200 with `duplicate: true`.
- Webhook authentication was already enforced (401); it is now covered by a test.
- Test: `test/inbound.test.mjs`, including a real HTTP server with 5 overlapping replays, a bad secret and a process restart.

**Usable handoff (UI)**
- The ticket view shows a "Next safe action" line built from delivery state, approval and owner (for example "Check delivery. Do not resend.").
- Delivery attempts (version, state, clientRef, provider id) and the audit trail (time, action, detail) are readable lines instead of raw JSON.
- Customer text is still set with `textContent`; the page has no `innerHTML`. `npm run mode <mode>` switches the mock provider.
- Verified manually in a browser, including an `<img onerror>` message shown as text (`docs/evidence/ui-check.txt`).

## Operator instructions (uncertain delivery)

- `UNKNOWN` means the provider may or may not have delivered the reply. The desk will not send anything else on that ticket until it is resolved.
- Next step: press Check delivery. If the provider finds the reference, the ticket becomes `SENT` and nothing is resent.
- If it still says `UNKNOWN`, do not retype and resend the reply. Wait and check again, or confirm with the customer through another channel and escalate.
- `FAILED` means the provider refused before accepting. Nothing was delivered, so sending the same approved reply again is safe.
- After a restart, a send that was in flight shows as `UNKNOWN`. Handle it the same way.

## Remaining risks / unfinished

## Verifying the real GHL integration before rollout

## How to run

## AI-use note

## Time spent
