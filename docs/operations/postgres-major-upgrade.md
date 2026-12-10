# Postgres major-version upgrades

Core runs one Postgres (18 today, pinned by digest in each release). A release that moves to a new major version (19, for
example) is a required stop: its manifest sets `min_from` so every install passes through it, and it upgrades by dump and
restore, not in place.

The steps that release takes:

1. Make the pre-upgrade dump and its roles file (`aidenhq-updater backup` does the same today).
2. Stop the services and start the new major's Postgres on a new, empty data folder.
3. Apply the roles, restore the dump, and run the release's migrations.
4. Keep the old data folder until the release has run cleanly, so a failed upgrade can go back to it.

None of this is built yet. Nothing about the master key changes: the secrets move with the dump, still sealed.
