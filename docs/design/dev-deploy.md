# Dev builds and the update command

An owner can run an unreleased product commit on their own server before a release is cut, through the same update path a
release takes. Operator steps: [updates](../operations/updates.md).

## The command

`sudo aidenhq-updater update <release> | --build <sha> [--force] [--detach]` (`core/src/updater/update-cli.ts`)

- The command checks its arguments, then starts a transient systemd unit (`aidenhq-update-<time>`) that runs the same
  command as the worker. The run belongs to systemd, so it survives the SSH session dropping. The command follows the unit's
  log and exits with its result; `--detach` returns once it has started.
- **Queueing.** The worker waits for the updater lock and for any unfinished update to settle, then runs. A second request
  waits its turn; it is not refused and never runs beside the first.
- **No-op when current.** A host settled `good` on that release, or running that commit, does nothing. `--force` re-runs the
  running one. A release's own commit is re-run as that release (`update <release> --force`).
- **Timings.** Every run ends with its phase timings, then the result line; `status` shows them as `last_run`.
- After a self-update the updater's service carries the run on, and the worker waits for its end.

## `--build <sha>` (`core/src/updater/dev-build.ts`)

1. **Checks.** A full sha on Aiden-HQ/AidenHQ `main` with `ci-required` green: the release cut's own check (`kernelOk` in
   the distro's `.github/core/cut.ts`), over GitHub's public API. It must contain the running kernel (below), and the host
   must have reached every required stop of the release line that the commit contains (a dev build never jumps one; a stop
   cut after the commit is not jumped by it). A host on a dev build has reached its base and every stop its running commit
   contains (`reached`): that commit packages the stop's migrations and settles and ran them as it started.
2. **Updater.** The target's updater sources (`core/bin/updater.ts`, `core/src/updater/**` except `release-images.json`,
   `core/src/kinds/**`, `core/launcher/computer-net.sh` which the binary embeds, and the dependencies `core/package.json` and
   `core/bun.lock` pin) are compared with the commit the installed
   updater binary was built from. That source is resolved from the binary's digest: a release's kernel, a dev manifest's
   `updater_kernel`, or the last failed run's target recorded in state (a rollback whose updater was installed still resolves when
   the channel no longer lists it). When they match, or the target is older than that commit (the restore path renders an older
   commit with the newer updater), the build runs the installed updater. When they differ and the target is newer, or no manifest
   names the binary's digest (an updater installed by hand), the build compiles the target's own updater from its unpacked source
   as release-core does (`bun build --compile core/bin/updater.ts`), for this host's architecture only, inside the pinned
   `oven/bun` image the commit's own `core/Dockerfile` builds from (a host has Docker, not Bun). It compiles after the images
   (its `bun install` would otherwise land in their build contexts). The file stays the worker's own until it binds its run under
   the lock, which moves it to `dev-builds/dev-<sha12>-aidenhq-updater-<arch>`; the self-update removes it once installed.
3. **Source.** The commit's tarball from GitHub, unpacked under `/var/lib/aidenhq/dev-builds/` and removed after.
4. **Images.** Every image release-core builds (Caddy's front-door image included), from the same Dockerfiles and contexts, for this host's architecture only
   (`core/src/updater/release-images.json` at the commit, the file release-core.yml builds from). Each is tagged in its official repository (`<repo>:dev-<sha12>`) and named
   in the manifest as `<repo>@<image id>`. On Docker's containerd image store a local build's id is its manifest digest, so
   the name resolves, compose starts it and the pull step finds it here, with no registry. The prune keeps it as a release
   image like any other. A store that cannot resolve it (the classic one) is refused with the reason. The build first checks
   the room on Docker's own filesystem.
5. **Manifest.** The release format: `release: dev-<sha12>`, `kernel: <sha>`, images = `core/release-pins.json` at the sha
   plus the built ones (release-core's merge rule), `foreign` from the same file, `schema` from the built image, `min_from:
   null`, `base` (the last core release the host ran, which stands for the dev build in a later release's `min_from`, as
   does a newer stop the commit contains),
   `updater_kernel` (the product commit the updater it runs was built from; a dev manifest written before that field falls back
   to its base release's kernel), and that updater's digest in this host's `updater` slot. For the installed updater both are
   bound again under the lock, and on a re-run; a compiled one names its own digest and the target sha. The run's self-update
   (`verified`) installs a compiled updater as it installs a release's: the digest checked, its selftest run, the old binary
   kept as `.prev`, then the updater's service carries the run on. A re-run (`--force`, an installer rerun) unpacks no source,
   so it compiles nothing: it refuses when the installed updater lacks the build's updater source. A worker whose installed
   binary another update replaced while it built refuses before the run is bound, naming the command to re-run. A module
   image the commit neither builds nor pins fails the build. The manifest is checked with the release
   schema and image rule, written to `dev-builds/dev-<sha12>.json`, and run with `runUpgrade` like any release: preflight,
   dump, migrations, held start, reopen, rollback and failed-forward handling are the release's own.

## Forward only

The host only moves forward along product main: a dev build must contain the running kernel, and a release taken from a dev
build must contain the dev commit (GitHub's compare). So every migration the database has is in the target, and no release
or dev build is ever started again after a later one opened (its reopen record would skip the held start). A release that
does not contain the dev commit is refused; restore the pre-upgrade dump first (`restore-dump`, which then names the command
that starts the release the dump belongs to). A required stop the dev commit contains is not taken again: the host moves on
to any later release that contains the dev commit, and takes each later stop the same way.

## A host on a dev build

- `status` shows `running: dev-<sha12>` and `dev: <sha>`.
- Nothing automatic moves it: the update check offers nothing, the kernel's update requests (the night's and Update now)
  are refused with the reason, and no retry is recorded for a dev build. An installer rerun repairs or re-runs the dev build it
  runs; `install --release <r>` leaves it like `update <r>` (forward only), which is also how a manual release is taken.
- The root `update <release>` returns it to the release line; nightly updates then go on as before.
- Graduation is not involved: it tests published releases on its own machine, and a dev manifest never leaves the host.
