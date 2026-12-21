# Back up and restore a core install

A backup of a core install is the backup folder, `/var/lib/aidenhq/dumps/backup`. It opens on any server with the owner's
password, or with the recovery code for an owner who signs in through an identity provider. There is nothing else to keep.

- `current` names the dump folder to use, `gen-<time>-<id>/`. That folder holds:
  - `db/`, the database dump (`pg_dump`'s directory format, one compressed file per table);
  - `roles.sql`;
  - `release.json`, the dump's record;
  - `key-wraps.json`, the vault's data key wrapped by the owner's password (and by the recovery code), tied to this dump;
  - `codehost-local.tar` and `codehost-local.tar.for` (which ties the archive to its dump), when the install keeps
    repositories on this server.

The backup folder is the owner's own. An update's pre-upgrade dump, which a rollback and `restore-dump` use, is kept in
the same layout one level up (`/var/lib/aidenhq/dumps`), so an update never replaces or unpairs a backup.

The dump holds the database: tasks, settings and every secret, sealed under the install's data key
([design](../design/master-key.md)). The data key is stored only wrapped: by this server's master key
(`/var/lib/aidenhq/master.key`, which stays on the server and is never in a backup), by the owner's password, and by the
recovery code. The roles file holds the database logins the dump's grants name, with their passwords. The record names the
release the dump belongs to, and the digests of the dump, the roles file and the master key.

Each dump is written to a new `gen-` folder, checked in full and fsynced. Only then does `current` switch to it. An update
keeps its last three pre-upgrade dumps (the file `generations` records their order; the owner's `backup` keeps one). Before a
dump is due, the update drops the generations beyond two to make room, and, if the disk is still short, all but the current
one; it refuses the update, with nothing stopped, only if the disk is short even then. The current generation is never
dropped. `restore-dump --list` shows the kept generations with the release each belongs to and when it was made;
`restore-dump --generation <name>` restores that one (its database, roles and release) instead of `current`. A rollback always
uses `current`. There is no scheduled or off-host backup: `backup` is the owner's own, manual one. A dump that is cut short (a
crash, a full disk) never replaces the good one. Its leftover folder is removed by the next dump. A backup that fails partway keeps the last good one. A backup made by an updater before this layout (`pre-upgrade.dump`,
`pre-upgrade.roles.sql` and `pre-upgrade.dump.release` side by side) is still restored, by the same commands.

Forgetting the password loses a backup only on a new server: on the same server, `restore` opens it with the server's own
master key. An owner who signs in through an identity provider keeps the recovery code the board showed once.

## Make a backup

Every update with migrations makes its own pre-upgrade dump, and a rollback restores it with its roles. To make a backup:

```sh
sudo aidenhq-updater backup
```

The first backup of an install whose owner has not signed in since this release asks for the owner's password once (typed,
or `--password-stdin`), to wrap the key; a wrong one writes nothing. An owner who signs in through an identity provider and
has no recovery code yet is sent to the board first. Copy the whole backup folder (`sudo cp -a` or `rsync -a`, keeping
`current` beside the folder it names) off the server. `backup` refuses while a failed rollback awaits repair, and after an update whose release never started.

## Restore onto a new server

1. Install the release the dump belongs to. Read `from` in the record (`<folder>/$(cat <folder>/current)/release.json`):
   - `from.release` is a core release (`core-…`): `aidenhq-updater install --release <release>`.
   - `from.release` is a dev build (`dev-<sha12>`, from `update --build`): it was never published, so install its base
     release instead, `aidenhq-updater install --release <from.base>`. The dev build itself is rebuilt in step 4. If the
     distro no longer publishes the base (only the stable channel's releases and required stops are kept), install the newest
     required stop the commit contains; `restore` names it in step 5.
2. Copy the backup folder onto the new server. (An older backup's files, with `master.key` and with `codehost-local.tar` and
   `codehost-local.tar.for` if it has them, go into one folder the same way.)
3. Install the newest updater. The install in step 1 leaves that release's own updater in place, and an updater older than
   the dump's layout cannot read it. The newest one stays installed, so later `backup` and `restore-dump` runs read the same
   layout (it runs any older release, as it does after a rollback):

   ```sh
   arch=linux-amd64   # linux-arm64 on an arm64 server
   main=https://raw.githubusercontent.com/Aiden-HQ/aidenhq-distro/main/core
   rel=$(curl -fsSL "$main/stable.json" | sed -n 's/.*"newest": *"\([^"]*\)".*/\1/p') &&
   curl -fsSLo /tmp/aidenhq-updater "https://github.com/Aiden-HQ/aidenhq-distro/releases/download/$rel/aidenhq-updater-$arch" &&
   curl -fsSL "$main/releases/$rel.json" | grep -q "\"$arch\": *\"sha256:$(sha256sum /tmp/aidenhq-updater | cut -d' ' -f1)\"" &&
   sudo install -m 0755 /tmp/aidenhq-updater /usr/local/lib/aidenhq/aidenhq-updater &&
   sudo systemctl restart aidenhq-updater.service
   ```

   The stable channel's newest release has the newest updater. The chain installs it only when its digest matches the
   release's manifest on the distro's `main` (the manifest the updater itself trusts); a failed download or a mismatch stops
   it.
4. For a dev build only: build its exact commit (`from.kernel`, the full sha) on top of the base release, as the old server
   did: `sudo /usr/local/lib/aidenhq/aidenhq-updater update --build <from.kernel>`. The server then runs `dev-<sha12>`, the
   dump's own release. The build needs what any dev build needs: the commit on product main with `ci-required` green, and
   Docker's containerd image store. A required stop cut after the commit does not block it. A commit it cannot build is
   refused before anything changes.
5. Restore: `sudo /usr/local/lib/aidenhq/aidenhq-updater restore <folder>`. It asks for the owner's password or recovery
   code (typed, or `--password-stdin`). On a server that does not run the dump's release, `restore` refuses before anything
   changes and prints the steps for a clean server as commands, in order.

The restore checks the dump and the roles file against their record. It opens the data key before anything changes: with
a `master.key` in the folder (an older backup's), with this server's own key when the backup was made here, or with the
owner's password or recovery code. A wrong one, or another install's wraps, is refused before anything changes. Then it
stops every service except Postgres, applies the roles, restores the database, wraps the data key under this server's
master key (the new server keeps its own), puts the local repositories back (each checked whole
before it replaces the server's own, so the kernel never starts over an empty instance repository), keeps the backup's dump as this server's own for its next rollback (or, opened by the password, dumps the restored database
again), and starts the installed release again. Each container's secret
file is written again from the restored vault. The board comes back with the old install's data, accounts and connections.
The app boxes that were running are stopped with the services and started again once the database is back; sessions, jobs
and runners stay stopped, so an app needs no redeploy after a restore.

## What a backup does not hold

- **The rest of the kernel's data folder** (`/var/lib/aidenhq/kernel`): the modules' cache. The local code host's repositories
  are in `codehost-local.tar`.
- **Docker volumes**: an adapter's session (`telegram-data`, `whatsapp-data`: sign in again), self-hosted Primer's
  database and documents, and each app's own data.
- **Caddy's certificates**: made again on the first start.

## Upgrading Postgres to a new major version

Postgres major-version upgrades are not built yet: see [issue #4384](https://github.com/Aiden-HQ/AidenHQ/issues/4384).
