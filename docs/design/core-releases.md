# Core releases: the channel, the trust root and the release contract

How a new-core install finds, trusts and takes a release. The updater code is `core/src/updater/manifest.ts` (discovery,
verification and `releaseChoice`: `choose`, `newest`) and `core/src/updater/wire.ts` (`check`). Cutting, graduating and promoting live in the distro
(`Aiden-HQ/aidenhq-distro` README, "New-core releases").

## The contract

Every installed updater reads these before it can update itself, so they never change except through a required stop
(below) whose updater already reads the new form:

- **The channel:** `core/stable.json` on the distro's `main`, read from
  `https://raw.githubusercontent.com/Aiden-HQ/aidenhq-distro/main/core/stable.json`. The file is
  `{ "newest": <name> | null, "stops": [<name>, …] }`. The updater ignores unknown keys, so the file may grow. A missing
  file, or `newest: null`, means nothing is promoted yet.
- **The manifest:** `core/releases/<name>.json` on the distro's `main`, read from the same host. Its format is
  `CoreManifest` (`core/src/updater/decide.ts`). `format` above the updater's own makes it self-update first. Every format
  keeps `kernel` and `updater` (exactly `linux-amd64` and `linux-arm64`).
- **The release assets** at `https://github.com/Aiden-HQ/aidenhq-distro/releases/download/<name>/`:
  - `aidenhq-updater-linux-<arch>`, checked against the manifest's sha256;
  - `<name>.json`, whose presence marks the release as published. A cut whose publishing failed leaves its manifest on main
    and has no public assets.
- **The images:** `ghcr.io/aiden-hq/*` or each key's pinned upstream repository, always by digest.
- **The name:** `core-<YYYY.M.D[.N]>`, ordered part by part (`compareCore`). Legacy updaters match only `v?<digits>` names,
  so they never see a core release.

## Trust

The trust root is the distro's `sign-core` workflow identity (Sigstore keyless; [ADR 0043](../adr/0043-signed-release-metadata.md)).
The updater fetches only the Sigstore bundles of `stable.json` and each `releases/<name>.json` from the distro's `main`, takes the
file from the verified bundle, and refuses an unsigned or wrongly signed one. Plain files beside the bundles are for humans, old
updaters and the distro's scripts. HTTPS from GitHub only delivers the files. The manifest pins every binary
by sha256 and every image by digest, so a changed release asset or registry tag installs nothing.

The checks run before anything is pulled:

- the name is a core name, the manifest names itself, and the release is published;
- a kernel-filed update carries the review of these exact bytes;
- the release is not older than the running one (the same one again is a repair);
- the images come from the official namespace or their pinned upstream.

The release workflow checks the rest before it cuts: the kernel is on the product's main with `ci-required` green, the
images exist for both architectures, and the product's release tiers pass. Promotion refuses a release whose kernel does not
descend from the channel's newest, so the version order the updater checks is also the kernel order on every automatic
path. An owner who names a release takes it on their own authority. If its kernel is older, the upgrade still rolls back
before reopening when a migration is missing. Signed manifests are a follow-up.

## Discovery and promotion

The updater checks hourly, and as soon as an update settles (the kernel it started checks first); the kernel files the update at
night or on Update now. The updater judges the night (`/status.night`, `night` in `core/src/updater/decide.ts`): 02:00 to 05:00 in
the timezone last pushed, with `auto_update` on, and a release that failed here before anything was switched only once its
retry is due and under the cap. A host that was asleep or off for a whole window (`night.json`, `core/src/updater/night.ts`: the
updater was not awake for 90 minutes of it in a row) takes the waiting release at the first hourly check that finds nothing
running (the idle reboot's test), once per missed night, under the same rules. A host several releases behind reaches the newest in one night or one Update now: each release
is its own update (its own review of its manifest digest, pre-upgrade dump and rollback). The night's filing or Update now opens
a chain (`chain.json`; a Retry names one release and opens none), and while its last hop settled good within two hours, the next
waiting release continues it whatever the hour (`chainOf`; the files survive the restarts each hop causes, an updater
self-replacement included). A night chain still stops when `auto_update` is turned off; an Update now chain does not. A failed
hop, a hop the review refused (nothing is filed, so the two hours pass) or a check that finds nothing waiting ends it, so a
release promoted later waits for its own night. The kernel keeps the review and its refusals. The review refuses explicit malice only; a release's own data changes
are product work. A refused release is one incident for the Fleet Steward (`updateRefusals` in `core/src/lifecycle/updates.ts`), not
a page: it closes once the newest refused release, or a later one, is installed and healthy, and only the owner can Retry it.

The updater picks the release:

1. It reads the channel.
2. It verifies each listed release newer than the one it runs (`newest` and `stops`).
3. It takes the newest that its running release can reach (`min_from`, `chooseRelease`). A host before a stop takes the
   stop first, then the next. Every listed stop between the running release and a candidate is taken first, whatever the
   candidate's own `min_from` says. An installer rerun with nothing newer repairs the running release, even one the owner
   named outside the channel.

A release in a newer format than the running updater reads is offered for review with only the fields every format keeps
(`kernel`, `updater`) and its raw manifest. The reviewed `/update` replaces the updater, and the restarted updater resumes
that request from `self-update.json`.

Before the night takes a release, the kernel checks the install's local modules against the module API the release's manifest
names (`module_api`, written by the cut from the product's `MODULE_API`). Each whose `core:` range misses its new major is an
incident for the fleet with the fix (`core/src/lifecycle/module-compat.ts`), as is a local module refused at load now; the
update is not held for it. The incident closes only on positive evidence: the module's range now covers that module API, or
the recorded waiting release is confirmed running, whether or not a newer release or the module list is available. A
missing waiting-release answer or module list alone leaves it open.

A release the channel does not list is taken only when the owner names it (`aidenhq-updater update <name>` as root, or
Update now with a release). It passes the same checks.

Promotion (`graduate-core`, then `promote.ts`) is the only writer of the channel, and it writes nothing else:

- The promoted release becomes `newest`, and its `min_from` joins `stops`.
- Once the channel has a release, a `min_from` it does not list is refused, because a host could never reach the release.
  The first promotion may need the legacy checkpoint, which no install that follows the channel is below.
- GitHub's pre-release flag and "latest" are never touched. Core releases stay pre-releases on GitHub, so updaters from
  before the channel never take one by themselves.

**Installs from before the channel** (core-2026.12.8.12 to core-2026.12.9.14) take only non-pre-release `core-*` releases,
so they never move by themselves. Their owner runs one command as root, which moves them to the first stop. That
release's updater follows the channel from there:

```sh
sudo /usr/local/lib/aidenhq/aidenhq-updater update core-2026.12.10.1
```

Rehearsed on 2026-12-10 from core-2026.12.8.12 and core-2026.12.9.14, through core-2026.12.10.1, to the channel's newest.
No release is flipped to make them move by themselves: such an updater reads only GitHub's newest 30 releases, so a
flipped stop would fall out of its view within about a day.

## Stops and retention

Stops follow [R:core.release-stops]. The legacy cutover checkpoint is the first. Stops are rare, and the release notes
announce each one.

## Migrations

[R:core.migration-order] covers names and order, and [R:core.migrations-forward] covers forward-only changes, expand then
contract, and squashing. A dump is taken before any upgrade that packages a new migration (`schema`). A squash replaces the
files a stop packaged with the next `NNNN_baseline.sql` (`core/scripts/squash-migrations.ts <stop>`, ADR 0042) and lands only in
a stop release whose `min_from` is that stop.

Stored state that only an older kernel wrote is put in today's shape when a kernel starts, before it reports prepared
(`settleCheckpoint` in `core/src/lifecycle/kernel.ts`, `settleUnsplitCaches` in `core/src/modhost/fetch.ts`). Once a stop contains
that settle, the next release deletes the code that read the old shape, keeping what the settle could not reach (a token of a
module that was off then) ([R:delivery.checkpoints]).

## The update's downtime

An update stops the running kernel, migrates, starts the new release held, and opens it. The board is dark from the stop to
the new release's first `/ready`. To keep that short, the kernel's drain runs before the stop, while the board still serves
(`draining`, after the pull):

- The updater persists one deadline, the phase's start plus the kernel's `DRAIN_MS` (20 s). It asks the kernel to stop
  starting work (`POST /v1/drain`), and polls `GET /v1/busy` until it reads 0 or the deadline passes. A resumed updater keeps
  the deadline, asks again (the pause is idempotent) and always goes on to the stop. A rollback starts a fresh kernel, which
  is not paused.
- A kernel without the probe, or one whose answer is lost, never fails the update. A kernel that did not take the drain is
  stopped at once, and its SIGTERM drain gets the whole grace, as before.
- A kernel that took the drain spends only what is left of `DRAIN_MS` on SIGTERM.
- Only the kernel's own work counts. The idle reboot also counts CI runner jobs, but an update does not stop those.
- A fresh install has no kernel to drain, so it skips the phase.

An update that takes the pre-upgrade dump first quiesces every database writer. The quiesce stops the kernel, the launcher,
the app boxes and every module service, and leaves the release's front services running: Caddy and the front
door. They are reserved services with no database login, so the dump still reads a database nothing writes. A browser that
reaches Caddy during the window gets Caddy's own 502 (the reconnecting page) instead of a refused connection. A rollback's
quiesce (before the dump is restored) stops them too, as the manual restore does. The updater's readiness and wait polls
run every 250 ms.

The dump is `pg_dump -Fd -j <min(8, cores)>` (a folder, one zstd-compressed file per table), run in a one-off container of the
Postgres container's own image, in its network namespace, with the dumps folder mounted. Each dump is a new generation
(`gen-<time>-<id>/`: the dump, its roles and its record). It is decoded in full, with its table of contents split over the
same number of `pg_restore` processes. Its digest, its roles' digest and the master key's fingerprint go in the record,
and every file and folder is fsynced. Only then is the `current` pointer renamed into place, and the previous generation
deleted. A crash at any point leaves `current` naming a whole dump. Every reader resolves the dump through `current`:
rollback, `restore-dump`, `restore` and the secrets cutover's re-dump. The owner's `backup` is a generation in a folder of its
own (`dumps/backup`), with the local repositories' archive inside it, so an update's dump never replaces or unpairs it. Each checks the dump and its roles against
the record before it drops the database. `pg_restore -j` restores either format, so a host's older single-file `-Fc` dump
(read when no pointer exists) stays restorable until the first new dump replaces it. Rollback is otherwise unchanged: it
restores the dump taken with every writer stopped. A messaging adapter that gets SIGTERM closes its vendor session and exits the moment that ends, never past
`SHUTDOWN_MS` (8 s); it logs a close slower than 1 s, so a slow one is named in `docker logs`.
