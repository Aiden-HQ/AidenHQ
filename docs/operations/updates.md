# Updates

Updates run on the server through `aidenhq-updater`, as root. Each update checks the release, makes a dump of the database
when it has migrations, moves to the new release and records each phase.

## Commands

| Command | Does |
|---|---|
| `sudo aidenhq-updater status` | Running release, update phase, exposure, unacknowledged alerts (JSON). |
| `sudo aidenhq-updater update <release>` | Update to a release. `--force` re-runs the running release (after a restore). |
| `sudo aidenhq-updater restore-dump` | Restore the one pre-upgrade dump, and stop the services. Then start the release it names. |
| `sudo aidenhq-updater backup` | Dump the database now, with its roles and release record. |
| `sudo aidenhq-updater selftest` | Check the state file parses and print the manifest format this binary reads. |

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
  - A release installed by hand: `sudo aidenhq-updater install --release <release>` re-runs its steps only while it does not
    answer. Once it answers again, the installer only re-verifies it and the phase stays `failed_forward`. Then do not restore
    the dump; tell the owner, because no runbook step moves this state on.
- `failed_hard`: the rollback itself did not finish. Follow the alert's text.

Before any restore, read the dump's record: `sudo cat /var/lib/aidenhq/dumps/pre-upgrade.dump.release`. Its `from.release`
is the release the dump belongs to, and the file has its own date. An update without migrations can leave an older dump in
place, so a restore may go back further than the failed update. Restore only when every write since that dump can be lost.

`sudo aidenhq-updater restore-dump` replaces the database and discards every write made since the dump. It prints the
command that starts the earlier release (`install --release` or `update <release> --force`); run that command, then
redeploy any app box it reports as not started. `backup` writes the dumps folder again, so do not run it while you decide.

Keep a copy of the dumps folder and the master key off the server (see [restore](restore.md)).
