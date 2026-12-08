# security

## What it does

Two agents that watch your own estate. Security Watch scans what you run for CVEs, verifies them against the web and
files fix tasks. The Red Teamer attacks your own apps and agents, reports with a proof of concept and never patches.
Findings land in the warehouse (`src_security`), and a reviewed false positive (verdict `not-affected`) isn't new work.

## Connect

Nothing to connect. Optionally set `app_auditor_url` (an App Auditor MCP server behind Cloudflare Access) and put its
service token in the vault (`app_auditor_cf_client_id`, `app_auditor_cf_client_secret`).

## What agents get

- Declares the role `security-verdict` (`finding_verdict` records a verdict on a finding).
- Security Watch reads apps and the warehouse, files verdicts and tasks, and notifies you. The Red Teamer reads apps and
  may call an app's API (`app_api`) and creates tasks.
- Routines: `security-scan` (daily 10:00, and live on the scanner's `security.scan_done` event), `security-weekly` (Monday), `red-team-new` (daily) and
  `red-team-weekly` (Wednesday).

## New installs

In the default bundle. The scans run from day one; the Red Teamer's two passes wait for the first app (`needs: [apps]`).

## How it runs

`modules/security`: Security Watch (`security-watch`) and the Red Teamer (`red-teamer`), plus `security-scanner`, the
`src_security` writer (grype, no LLM). The inventory is made on the host, because it needs the Docker socket and the root
filesystem, which the scanner never gets: `ops/security-sbom.sh` (user timer `aidenhq-security-sbom.timer`, daily 03:30)
runs pinned syft over the host packages, every running image, the product and instance checkouts and each app's deployed
source, into `data/modules/security/sbom/current/`. Its header comment holds the details (how images are saved and keyed,
the disk floor, what the host target leaves out). A target that can't be inventoried is a `targets.tsv` line
naming the error, never a silent gap, and a batch that couldn't be completed keeps the previous one. `AIDENHQ_SBOM_MIN_FREE_GB`
can raise the free-space floor for a smaller disk, never lower it: 30 GB is the least a pass runs with.

The scanner matches a new batch within the hour (or daily anyway) and posts a `security.scan_done` event (its own `security`
connection's one tool, `scan_status`, declares it) that wakes Security Watch when anything changed. On demand:
`ops/security-sbom.sh`, then `docker compose exec security-scanner node dist/src/main.js once`.

The apply installs and enables the timer while the module is on, and its `AIDENHQ_DIR` follows the checkout the apply applied
(`~/.config/aidenhq-security-sbom.env`, written every apply), so a batch never runs an older checkout that
`~/.config/aidenhq-checkout.env` names. `scripts/healthcheck.sh` fails an apply whose SBOM unit would run another checkout's
`ops/security-sbom.sh`. To run the first batch once the module is on:

```sh
systemctl --user start aidenhq-security-sbom   # first batch; also creates data/modules/security/sbom as you (not root)
```

After the apply, apps-mcp creates `src_security` once the warehouse runs. A stale batch shows as an
`ingest_run` error on scope `sbom-batch`.

App Auditor (optional): set `app_auditor_url` (the security module's setting) to your App Auditor MCP server and put
a Cloudflare Access service token for it in the vault
(`app_auditor_cf_client_id`, `app_auditor_cf_client_secret`), the scanner starts a vibe audit of each registry app when
it is new and weekly after (one start per pass), and writes the findings to `src_security` (tool `app-auditor`). The token
can read every team's audits, so it stays in the scanner. Empty files: off, and Security Watch asks the owner to run
the audit by hand instead.

## How a scan pass settles findings

`scanner/src/scan.ts` matches the host's SBOMs against grype's database and keeps one `src_security` row per (target, package, version, vuln_id). A pass refreshes grype's
database (a failure fails the pass: transient), then scans each target least-recently-attempted first within a time budget (`src_security.scan_attempt`), so a target that keeps
failing does not hold its place at the front and starve the targets the budget never reached. A target that can't be matched (bad SBOM, grype error) is an
error `ingest_run` row and is skipped; database errors rethrow. A grype failure is retried once within the call's remaining budget (a retry that cannot fit is
skipped and said so), and its error records the exit code or signal, the SBOM's size and grype's stderr tail, so the next failure is diagnosable. A fresh batch that scans no target cleanly is a total failure and records it on its own
`ingest_run` pass row (one error, with the distinct skip reasons), so a watcher of that row never reads it as a clean pass; a pass that scanned any target has no such error. A finding no longer matched in a target that scanned cleanly is marked `present = false`.

A batch is read through one handle on its directory, and each SBOM file it lists is opened too: the host swaps `current/` between passes and then deletes the batch it replaced, so re-opening per file could mix one generation's index with another's SBOMs, and a rename alone would still lose the files to the delete. The pinned files are read back through `/proc/<pid>/fd/<n>` and all handles close when the pass does, so a pass that overlaps the swap scans every target in the batch it opened.
One target can list several SBOMs (two containers on one image index, or a configured tag naming what a container runs): they are reconciled as one inventory, and a failed
member leaves the target unverified rather than resolved from a partial inventory. A grouped target is scanned to completion in one pass (the pass's own deadline, above the
store's default, covers each member back to back); a group that cannot fit ends as a recorded failed pass and is retried whole next pass, never reconciled from what was scanned.

A finding a cleanly scanned target no longer reports is resolved: `present = false` with `resolved_at` set and no `out_of_scope_reason`. That includes a finding a previous pass settled out of scope: when the same target is scanned again and does not report it, the row is resolved and its out-of-scope state cleared. That
rule has one exception: a disappearance under a root the pass excluded is scope loss, never resolution. The writer publishes the syft `--exclude` patterns it gave a target (today the host) in the row's sixth column (`targets.tsv`), and a finding whose every known location sits under one of them is settled `present = false` with `out_of_scope_reason` (and `resolved_reason`) naming the root, exactly as a target the writer left out of scope. A row with no locations, or with any location outside the excluded roots, still settles as resolved. A row an earlier pass resolved while its location sat under a root the pass did not exclude is a verified fix and is never re-settled; a row an earlier pass resolved with that root excluded (or one settled before this record existed) is repaired to out-of-scope on the next clean pass. Every settlement records the `--exclude` set its scan was given (`resolved_excluded_roots`) so that distinction is exact; when the exclusion is lifted and the row is not reported again, the normal clean-scan resolution clears it. A present target missing from a fresh batch is
recorded as absent with its findings unverified, never resolved. Only an `image:` target absent from a batch that listed every configured image as well as every running one (the
writer's `images.complete` marker) is retired (`src_meta.ingest_run.status`), and a stale batch or one without the marker resolves nothing. A retired image's findings get their own
out-of-scope state — `present = false` **and** `out_of_scope_reason` set (the same text as `resolved_reason`), which the findings view documents as not resolved, since the image may
still be on disk and nothing removed it. They settle against, in order:

- the one same-repository `image:` target scanned cleanly this pass (a tag renamed in place), or the replacement `RETIRED_TARGETS` names for a cross-repository rename (used only when it scanned cleanly this pass);
- no replacement, when none or several qualify: a complete batch that omits the reference proves nothing runs it and no configured image names it (a fleet computer image, a bare `image:sha256:...` id, a tag whose repository had no clean scan).

A target the writer leaves out of scope on purpose (a row with a reason in its fifth column) is not scanned: its present findings retire the same way, with that reason as
`out_of_scope_reason`. The writer does this for the product's own targets (`repo:product`, the product modules' images and apps, the agent computers) unless compile's
`config/security-scope.json` says security work may open PRs on the product repo (`kernel/src/security-prs.ts` `takesSecurityPrs`): only the product repo's owner can fix those, and
every other install gets the fixes by upgrading. The reason starts `product:`.

Exception: if any `image:` row the batch listed failed to scan, the image may be running under another name (the writer keys a container by a configured tag or its own tag, and a bare
`image:sha256:...` names no repository), so absence is no proof and the target keeps its absent/unverified row until a pass inventories every image it listed. Targets other than
`image:` (`host`, `repo:*`, `app:*`) are not enumerated completely, so absence keeps their findings present and unverified, with the absence shown as an `ingest_run` error row.
The retirement's settlements and its `ingest_run` row are one transaction (the row written last), so a target never reads as retired with findings still present; a failure rolls both back and the next pass retries. Each retired row also logs an `out_of_scope_reason` transition in `src_security.changes` beside the usual `present` true→false entry, so a consumer can tell "left the scan batch" from "no longer found in this target". Rows a previous version already settled as retired are backfilled once at upgrade from the three `resolved_reason` shapes `retireTarget` writes, and each is re-delivered as a change (a new `seq` and an `out_of_scope_reason` change row), so a consumer's cursor reaches a task it closed under the old rule rather than leaving the correction unread. Note this only says the target left the batch: the image may still be on disk (no local image inventory), so an out-of-scope row never reads as remediated.
