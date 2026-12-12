# knit-wit-68: no `syncing` from a cycle that stops at a gate (v0.4.7)

## Cause
`cloudSync.ts` `cycle()` emitted `state: "syncing"` before `runCycle` looked at anything. On Android every
foreground, background, 60 s poll and retry runs a cycle, also while sync is off, signed out (`signed_out` "1")
or never signed in (the account check returns `none`; no flag is set on a fresh install). Each one reported
`syncing` and then went back, so apps that draw `syncing` as signed in flashed the switch on and the sign-out rows
(Knit Wit, seen on return to the app and behind the share sheet).

## What changed (`src/cycle.ts`, `src/cloudSync.ts`; JS only)
- `runCycle` takes `onSyncing` and calls it after every gate: `gate` (off, needs update), `signed_out`, the
  account and `accountGate` (signedOut, unavailable, accountChanged). `cycle()` emits `syncing` from there.
- A cycle that stops at a gate now emits only its end state. A signed-in cycle still emits `syncing` then the
  result (it now comes after the account call, not before). iOS (`engineSync.ts`) is unchanged.

## Verified
- `bun run check`. New test in `cycle.test.ts` (never signed in across background/active, signed out, off; signed
  in still `["syncing", "idle"]`); it fails on v0.4.6.
- Knit Wit on the Android AVD `runner`: see knit-wit's `docs/handoff/2026-11-29-knit-wit-68.md`.

## Base
Branched from v0.4.6 (the open gym-notebook chain, PRs #2 to #5), so v0.4.7 includes those iOS changes.
