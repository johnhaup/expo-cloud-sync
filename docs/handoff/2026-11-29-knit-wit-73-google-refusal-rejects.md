# knit-wit-73: a refused Google authorization rejects instead of looking like a cancel (v0.4.8)

## Cause
`CloudSyncModule.kt` `authorizeAsync` returned null for any consent result that was not `RESULT_OK`. Play services
finishes the consent activity with `RESULT_CANCELED` on errors too (for example `UNREGISTERED_ON_API_CONSOLE` on a
build with no Android OAuth client), with the error status in `data`. So `driveTransport.signIn()` returned false,
`cloudSync.signIn()` resolved `false`, and apps showed nothing, the same as a user cancel.

## What changed (Android native only)
- When `data` is present, `authorizeAsync` always calls `getAuthorizationResultFromIntent(data)`. Its
  `ApiException` rejects the promise, so `signIn()` rejects and the app shows its sign-in error.
- It still resolves null for a real cancel: no `data`, or a non-OK result whose status is
  `CommonStatusCodes.CANCELED`.

## Verified
- `bun run check`. Knit Wit on the Android AVD `runner`: see knit-wit's `docs/handoff/2026-11-29-knit-wit-73.md`.
