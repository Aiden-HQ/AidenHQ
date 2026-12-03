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
runs pinned syft over the host packages, every running image variant, every image `config/computers.json` names (a job box is
ephemeral, so only the config says the fleet's computer image is in scope), the product and instance checkouts and each app's
deployed source, into `data/modules/security/sbom/current/`. `targets.tsv` has one line per target (target, file, error,
commit): a target that fails or is skipped is a line with its reason, never a gap, and the scanner copies the commit (the
checkout's git HEAD for `repo:product` and `repo:instance`, `container:<id>` for a container-root scan) to each target's
`src_meta.ingest_run` row.

Images are scanned by their immutable id, with the platform the container runs:

- **Variants and names.** Two containers on one multi-platform index (an amd64 service and an emulated arm64 one) are two
  targets. The key is a function of the variant alone: the daemon's own platform keeps the plain key (a configured tag, else
  the container's tag while it still names what runs, else the image id) and any other platform is suffixed `@<platform>`, so a
  target's name does not move when a variant comes or goes and its findings are not filed under another's. The container's
  `ImageManifestDescriptor` is the authority on what runs (a tag counts only while it names that manifest); a daemon that
  reports none is read on the server platform, and the pass says how many on stderr.
- **How an image is read.** `docker image save --platform <os/arch>` of the image id into a private archive, scanned by syft
  as a docker archive: a local read, so syft never gets the Docker socket and cannot pull an image that vanished (a save of
  a missing image is an error row). The id is the container's own image id, else the platform manifest it runs when the
  index record is gone but a tag holds that manifest (then it is the tag's image id), else the id of a tagged index that
  holds the manifest. A daemon older than API 1.48 saves without `--platform` (its ids name one platform). What syft read
  is checked against the platform afterwards: another platform is a line, never a scan of another variant under the target.
- **A pruned image.** A running container whose image the daemon no longer holds at all (the daemon's own "No such image" or
  "invalid reference format") is inventoried from the container itself: `docker export` into
  `data/modules/security/sbom-exports` (mode 700, outside the `sbom` directory the scanner mounts, because a raw export can
  hold runtime data), extracted, scanned as a directory under the same `image:<key>` target with `container:<id>` as
  provenance (the container's filesystem, not proof about the missing image), and removed as soon as the scan ends. Each
  replica of the gone image is its own SBOM under the one target. An inspect that timed out or was refused stays an error line, so the next pass retries.
- **Space.** The archive and the layers syft unpacks from it are written under `data/modules/security/sbom-exports` and
  `.work`, both emptied after every target. A target starts only with 30 GB free (`AIDENHQ_SBOM_MIN_FREE_GB` can raise that
  floor, never lower it); the save is capped at half the room above the floor, and the image's own size must fit again
  above the floor before it is unpacked. Below that the target is a skipped line, and a container export must fit twice
  over above the floor.
- **Locking.** The container list and every image id are read under the host's apply lock (`data/apply.lock`), each Docker
  call with its own timeout and the survey with an overall one, so an apply neither runs against a half-applied snapshot nor
  waits on an unresponsive daemon. The lock is released before any scan: ids are immutable, so a tag rebuilt meanwhile cannot
  change what is read, and an image an apply removed mid-pass is an error line the next pass retries. A pass that cannot
  enumerate (a failing `ps`, an inspect that fails for a still-running container) or has no readable `config/computers.json`
  keeps the previous batch instead of publishing a short one. A second pass started while one holds `.lock` skips.

The host target scans `/` without the homes (`./home/**`, `./root/**`), procfs, the container stores and this instance's own
checkouts: a clone, task worktree or tool cache there belongs to another project's dependency tree, and no apt upgrade or
`ops/vm/pins.json` clears it, so it would be permanent noise beside the packages the operator can fix; `/usr`, `/opt`, `/etc`
and `/var/lib/dpkg` stay in it. The scanner matches a new batch within the hour (or daily anyway) and posts a
`security.scan_done` event (its own `security` connection's one tool, `scan_status`, declares it) that wakes Security Watch when
anything changed. On demand: `ops/security-sbom.sh`, then `docker compose exec security-scanner node dist/src/main.js once`.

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
database (a failure fails the pass: transient), then scans each target oldest-scanned first within a time budget. A target that can't be matched (bad SBOM, grype error) is an
error `ingest_run` row and is skipped; database errors rethrow. A finding no longer matched in a target that scanned cleanly is marked `present = false`.

A batch is read through one handle on its directory: the host swaps `current/` between passes, so re-opening it per file could mix one generation's index with another's SBOMs.
One target can list several SBOMs (two containers on one image index, or a configured tag naming what a container runs): they are reconciled as one inventory, and a failed
member leaves the target unverified rather than resolved from a partial inventory.

A present target missing from a fresh batch is recorded as absent with its findings unverified, never resolved. Only an `image:` target absent from a batch that listed every
configured image as well as every running one (the writer's `images.complete` marker) is retired (`src_meta.ingest_run.status`), and a stale batch or one without the marker resolves
nothing. A retired image's findings settle against, in order:

- the one same-repository `image:` target scanned cleanly this pass (a tag renamed in place), or the replacement `RETIRED_TARGETS` names for a cross-repository rename (used only when it scanned cleanly this pass);
- no replacement, when none or several qualify: a complete batch that omits the reference proves nothing runs it and no configured image names it (a fleet computer image, a bare `image:sha256:...` id, a tag whose repository had no clean scan).

Exception: if any `image:` row the batch listed failed to scan, the image may be running under another name (the writer keys a container by a configured tag or its own tag, and a bare
`image:sha256:...` names no repository), so absence is no proof and the target keeps its absent/unverified row until a pass inventories every image it listed. Targets other than
`image:` (`host`, `repo:*`, `app:*`) are not enumerated completely, so absence keeps their findings present and unverified, with the absence shown as an `ingest_run` error row.
The retirement's settlements and its `ingest_run` row are one transaction (the row written last), so a target never reads as retired with findings still present; a failure rolls both back and the next pass retries.
