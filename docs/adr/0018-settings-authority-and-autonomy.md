# ADR 0018: Settings authority and autonomy ride the write record

Status: accepted (2026-12-06)

## Context

ADR 0005 makes settings live revisioned rows. Agents also change settings, and some of those changes widen authority or
remove a safeguard; the owner keeps `autonomy` (`off`, `tier0`, `full`) to gate more writes on top of spec 4.13.

## Decision

- Values stay in their home tables; `core.revisions` and `core.revision_changes` journal every save, and
  `core.subject_revs` holds one counter per subject that every save locks and checks before writing.
- Agents change settings through three core tools on the one write record: `change_settings` (write, plain changes),
  `change_authority` (destructive, AI-reviewed, open to any request so an agent asks rather than being refused; an
  owner-only rating turns the reviewer's approve into the owner's decision) and `record_decision` (the owner profile's
  writer tool, write with Undo: only the owner's own words in the run's input record a standing decision). The owner's own save applies
  at once.
- The rating comes from the effective change under the subjects' locks, is bound into the digested args at intent and
  recomputed at execute; any difference refuses. Local modules and settings declaring `authority: true` (the timezone)
  and grant additions rate `authority` (AI review, no owner tap; a third-party agent's grant ceiling stays the hard
  limit); `writers: [owner]` settings (autonomy, the spend caps), third-party code and safeguard removals rate
  `owner_only`, as does an agent turning back on a module another agent turned off (the same agent's undo and a seeded-off
  module stay `authority`; an owner's own off stays under the `owner_set` guard).
- The module loader writes manifest values through settings' `seedDefault` (a saved value is kept) and reads module
  settings and the install's timezone from the saved rows; a saved change to either reaches the running module host,
  and a timezone change re-resolves every routine that runs in it.
- `autonomy` routes each write at intent (run, review, or review then owner) and is read again in the claim's transaction
  for every write the owner did not approve, so lowering it holds writes already in flight.
- Host settings are pushed to the updater one revision at a time; a failed apply is undone only while it is current.

## Consequences

- Phase 3a binds `SettingsPorts` (the registry, `ceilingOf`, `hook:validate`) and moves `SettingDecl` into the SDK.
- Phase 7's updater client implements `UpdaterClient`; until then host revisions wait as `pending`.

## Supersedes

none (refines ADR 0005)
