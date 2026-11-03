# Handoff

## Summary

## Changes (per invariant)

**Isolation**
- `DeskService.row()` now loads a ticket by `id AND tenant_id` of the actor resolved from the bearer token. Every read and action (draft, approve, send, automation, handoff, reconcile) goes through it, so another organization gets 404.
- The `UPDATE` statements also carry `tenant_id`, so a future caller that skips `row()` still cannot write across tenants.
- A `tenantId` in a request body is ignored by every authenticated route.
- Test: `test/isolation.test.mjs` (red/green output in `docs/evidence/`).

## Operator instructions (uncertain delivery)

## Remaining risks / unfinished

## Verifying the real GHL integration before rollout

## How to run

## AI-use note

## Time spent
