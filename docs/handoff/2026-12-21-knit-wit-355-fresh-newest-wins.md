# First download across device histories

An older Drive file read last overwrote newer rows while the install was fresh.
Track rows even without system fields. Only the first cloud copy overrides local
defaults. Further copies and edits between pages follow normal conflict rules.
Brain plans/cloud-sync.md rule 8 needs the same clarification.

Both regressions failed on 0.5.1. The Drive fixture includes the parent folder
in both files because the fixture enforces foreign keys per page.
No cursor reset. Already stale rows need another edit or a fresh download.
