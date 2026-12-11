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

## A failed update and rollback

A failed update records its phase and reason, which `status` shows. Then:

1. Read the reason and the log above.
2. Run `sudo aidenhq-updater restore-dump` only when the database needs the pre-upgrade dump. It stops the services and
   prints the exact command to start the earlier release (`install --release` or `update <release> --force`).
3. Run that command. Redeploy any app box it reports as not started.

`backup` refuses while a failed rollback awaits repair, because the dump on disk is then the good one.

Keep a copy of the dumps folder and the master key off the server (see [restore](restore.md)).
