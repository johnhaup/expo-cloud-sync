# knit-wit-120: an account that cannot be read is unavailable, not a sync error (v0.4.9)

## Cause
`engineSync` `boot()` awaited `engine.account()` bare. When it rejects (CKContainer `accountStatus` failing, or a
build without the CloudKit entitlement or `CloudSyncContainer`), the rejection fell through to `syncNow`'s catch as
`error`: apps showed the switch on, Try again, the delete-cloud-copy row and "Couldn't sync", on every boot.
Knit Wit carried this fix as a `bun patch` (knit-wit-115); this upstreams it.

## What changed (iOS path, TypeScript only)
- `boot()` maps a rejected account check to `unavailable`. That is a stopped state, so the next boot (foreground,
  account change, `syncNow`) checks again and starts the engine once the account can be read.
- Test in `src/__tests__/engineSync.test.ts` (fails on v0.4.8 with `error`).

## Verified
- `bun run check`. Knit Wit on Runner 1: see knit-wit's `docs/handoff/2026-11-30-knit-wit-120.md`.

## Follow-ups
- Apron and Gym Notebook run the module and show `error` in this case until they move to v0.4.9.
