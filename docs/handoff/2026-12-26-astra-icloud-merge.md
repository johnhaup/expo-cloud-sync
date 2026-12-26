# iCloud recovery and schema holds

- A failed SQLite merge could leave a later state update free to skip the missing page. Stop the engine inside the event queue so a retry uses the last good cursor. Ignore events queued by the previous session and count only the current session's outstanding native calls.
- Check every conflict's server schema before settling a sent batch. A newer schema holds sync just as it does on fetch. Keep dirty rows for the updated app.
- Four regressions failed before the fix. The fake engine and real SQLite now cover rollback and replay, retry ahead of queued events, an outstanding cancelled call and a conflict in a mixed batch.
- Typecheck, lint, 135 Bun tests and the package build passed. Two builds matched byte for byte. Run `bun run check:build` after committing since it flags any uncommitted output.
- Before release, verify a native CloudKit retry and conflict on a signed-in test device. No native code, Android behavior, public API or record schema changed.
