# Handoff

## Summary

## Changes (per invariant)

**Isolation**
- `DeskService.row()` now loads a ticket by `id AND tenant_id` of the actor resolved from the bearer token. Every read and action (draft, approve, send, automation, handoff, reconcile) goes through it, so another organization gets 404.
- The `UPDATE` statements also carry `tenant_id`, so a future caller that skips `row()` still cannot write across tenants.
- A `tenantId` in a request body is ignored by every authenticated route.
- Test: `test/isolation.test.mjs` (red/green output in `docs/evidence/`).

**Exact approval and single dispatch**
- Sending used to need only "some version was approved", so an edit after approval went out unapproved. Now a send needs `approved_version = version`, and any draft save bumps `version`.
- The check and the claim are a single `INSERT ... SELECT` into `attempts`, run before the provider call. The existing `UNIQUE(ticket_id, version)` lets exactly one request per approved version win; the loser gets 409 with the reason.
- The provider receives the body snapshot stored on the attempt, not the live draft.
- Test: `test/approval.test.mjs` (edit after approval, two overlapping sends, repeated click, snapshot).

## Operator instructions (uncertain delivery)

## Remaining risks / unfinished

## Verifying the real GHL integration before rollout

## How to run

## AI-use note

## Time spent
