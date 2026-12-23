# The data

- `src_security.findings`: one row per (target, package, version, vuln_id). `target` is `host`, `image:<ref>`,
  `repo:product`, `repo:instance` or `app:<name>`; `tool` is `grype` or `app-auditor` (AppSec's App Auditor audit of an app
  repo). Also `severity`, `fixed_version`, `fix_state`, `finding_id` (stable), `present = false` (the latest scan no longer
  finds it), `out_of_scope_reason` (non-null = the target left the scan batch and is **not** resolved: the image may still be
  on disk), `kev` (CISA lists it as exploited), `epss`, `finding_seq` (the row's evidence version: it moves when the finding
  changes; pass it as `seq` to `finding_verdict`), `seq` (the view's cursor; pass it to `source_ack` only when
  `source_new` or `source_export` served it), and `verdict*` from
  `finding_verdict` (null: not reviewed, or the finding changed since), with `at_kev`/`at_kev_added` naming the KEV listing that verdict judged. `present = false` with `out_of_scope_reason` null is resolved; with it set the target is out of
  scope, never resolved (a later clean scan of that same target clears it to resolved).
- `src_security.changes`: one row per changed field (`severity`, `fixed_version`, `fix_state`, `present`,
  `out_of_scope_reason`) of a finding seen before: `seq`, `entity_id` (`<target>/<package>/<version>/<vuln_id>`), `scope`
  (the target), `field`, `old_value`, `new_value`. It has no `target` column: filter by `scope` or `entity_id`.
- `scan_status`: the last recorded pass; its `notes` say why a target could not be scanned (a stale or missing inventory, a target absent from the batch whose findings stay unverified, a retirement).
- `src_security.zerowire`: daily Zero Wire briefings (from Cloudflare Radar): `guid`, `title`, `cves`, `exploitation`,
  `published`, `ingested_at`, and `zerowire_seq` (the briefing's evidence version; pass the highest matching one you read for
  each finding as its `zerowire_seq` to `finding_verdict`).
