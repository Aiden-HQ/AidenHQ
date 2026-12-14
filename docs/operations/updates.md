# Updates

Updates run on the server through `aidenhq-updater`, as root. Each update checks the release, makes a dump of the database
when it has migrations, moves to the new release and records each phase.

## Commands

| Command | Does |
|---|---|
| `sudo aidenhq-updater status` | Running release (and `dev`: the commit, on a dev build), update phase, the last run (`last_run`: phase timings, what a person saw, each container's stop), exposure, unacknowledged alerts (JSON). |
| `sudo aidenhq-updater update <release>` | Update to a release. Does nothing when it already runs; `--force` re-runs it (after a restore). |
| `sudo aidenhq-updater update --build <sha>` | Build a product main commit (full sha, `ci-required` green) on this server and update to it as the release `dev-<sha12>`. |
| `sudo aidenhq-updater restore-dump` | Restore the one pre-upgrade dump, and stop the services. Then start the release it names. |
| `sudo aidenhq-updater backup` | Dump the database now, with its roles, release record and local repositories, into `/var/lib/aidenhq/dumps/backup` (an update's dump never replaces it). |
| `sudo aidenhq-updater selftest` | Check the state file parses and print the manifest format this binary reads. |

An update runs in its own systemd unit (`aidenhq-update-<time>`), so it carries on if the SSH session drops; the command
follows its log and exits with its result (`--detach` returns at once). A second update queues behind a running one. The end
of each run prints its phase timings. `draining` (up to 20 s) lets the kernel finish its work in flight while the board still
serves; `board dark` runs from `stopped` to the first `/ready`. The `interruption` line is what a person saw, read from outside
while the run went on, in seconds from the board's last answer from the old release: to the new release's first answer
(`board`), to the new kernel's first claimed work (`work`) and to the stopped apps answering again (`apps`). One not seen by the
end of the run is left out. `stops` gives each container's seconds from its stop to its exit; `(killed)` means it ran out its
grace.

On an update that takes the pre-upgrade dump, Caddy and the front door stay up while every database writer
stops, so a browser sees the reconnecting page, not a refused connection. A restore's quiesce stops them as well. The dump
and its restore run in parallel, one job per core up to 8 (`pg_dump -Fd -j`, `pg_restore -j`); the dump is published only
once it is whole (see [restore](restore.md)).

A dev build ([design](../design/dev-deploy.md)) needs Docker's containerd image store and a host on a release with this
command. Only an update forward along product main is taken. While a dev build runs, nothing automatic updates the server:
the next `update <release>` (a manual release: `install --release <release>`), for a release cut at or after that commit,
returns it to the release line. A commit that changes the updater's own source brings its own updater: the build compiles it
from the commit (in the pinned Bun image, with Docker) and the update installs it before anything else, so any green main
commit can be built.

## A stuck update

An update that stays in one phase for too long raises an alert, which names the phase. Read the log first:

```sh
journalctl -u aidenhq-updater
```

The kernel container's log survives an update's recreate:

```sh
journalctl CONTAINER_NAME=aidenhq-kernel-1
```

An unfinished update resumes by itself. Do not run `restore-dump` while it is still in progress: the command refuses, and
says so.

## A failed update

`status` shows the update's phase and the reason. Two phases need a decision:

- `failed_forward`: the new release stays and is fixed forward. It is terminal: nothing retries it. Read the log and fix the
  cause, then:
  - A release that is not installed by hand: `sudo aidenhq-updater update <release> --force` re-runs its steps, whether or
    not it answers now.
  - A release installed by hand: `sudo aidenhq-updater install --release <release>` re-runs its steps, whether or not it
    answers now, and ends `good` when they pass.
- `failed_hard`: the rollback itself did not finish. Updates stay pending until the rollback is repaired. The operator repairs it by running the installer again on the server (`SETUP.md`); the installer repairs a failed rollback before anything else.

The board and its alerts never tell the owner to run a root command: they name the condition and that the update stays pending. The commands above are the operator's.

Before any restore, read the dump's record:
`sudo sh -c 'cat /var/lib/aidenhq/dumps/$(cat /var/lib/aidenhq/dumps/current)/release.json'` (on a server whose last dump
predates the generation layout, `/var/lib/aidenhq/dumps/pre-upgrade.dump.release`). Its `from.release` is the release the
dump belongs to, and the file has its own date. An update without migrations can leave an older dump in
place, so a restore may go back further than the failed update. Restore only when every write since that dump can be lost.

`sudo aidenhq-updater restore-dump` replaces the database and discards every write made since the dump. It prints the
command that starts the earlier release (`install --release` or `update <release> --force`); run that command, then
redeploy any app box it reports as not started. `backup` writes its own folder and leaves the pre-upgrade dump alone.

Keep a copy of the backup folder off the server; it opens with the owner's password (see [restore](restore.md)).
