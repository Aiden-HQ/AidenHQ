# Back up and restore a core install

A backup of a core install is the backup folder, `/var/lib/aidenhq/dumps/backup`, and a key:

- `current` names the dump folder to use, `gen-<time>-<id>/`. That folder holds:
  - `db/`, the database dump (`pg_dump`'s directory format, one compressed file per table);
  - `roles.sql`;
  - `release.json`, the dump's record;
  - `codehost-local.tar` and `codehost-local.tar.for` (which ties the archive to its dump), when the install keeps
    repositories on this server.
- the master key, `/var/lib/aidenhq/master.key`.

The backup folder is the owner's own. An update's pre-upgrade dump, which a rollback and `restore-dump` use, is kept in
the same layout one level up (`/var/lib/aidenhq/dumps`), so an update never replaces or unpairs a backup.

The dump holds the database: tasks, settings and every secret (sealed). The roles file holds the database logins the dump's
grants name, with their passwords. The record names the release the dump belongs to, and the digests of the dump, the roles
file and the master key. The master key is the only way to read the secrets.

Each dump is written to a new `gen-` folder, checked in full and fsynced. Only then does `current` switch to it, and the
previous one is deleted. A dump that is cut short (a crash, a full disk) never replaces the good one. Its leftover folder
is removed by the next dump. A backup that fails partway keeps the last good one. A backup made by an updater before this layout (`pre-upgrade.dump`,
`pre-upgrade.roles.sql` and `pre-upgrade.dump.release` side by side) is still restored, by the same commands.

Keep the key in your password manager, not beside the dump. Without it, a restored database has no usable secrets, and
every connection, sign-in and pasted key must be made again.

## Make a backup

Every update with migrations makes its own pre-upgrade dump, and a rollback restores it with its roles. To make a backup:

```sh
sudo aidenhq-updater backup
```

Copy the whole backup folder (`sudo cp -a` or `rsync -a`, keeping `current` beside the folder it names) and the master key
off the server. `backup` refuses while a failed rollback awaits repair, and after an update whose release never started.

On an install that had the old encrypted vault folder, the first update that moves its secrets into the database makes a new
dump holding them before it deletes that folder, so `restore-dump` never returns to a database without its secrets.

## Restore onto a new server

1. Install the release the dump belongs to. Read `from` in the record (`<folder>/$(cat <folder>/current)/release.json`):
   - `from.release` is a core release (`core-…`): `aidenhq-updater install --release <release>`.
   - `from.release` is a dev build (`dev-<sha12>`, from `update --build`): it was never published, so install its base
     release instead, `aidenhq-updater install --release <from.base>`. The dev build itself is rebuilt in step 4. If the
     distro no longer publishes the base (only the stable channel's releases and required stops are kept), install the newest
     required stop the commit contains; `restore` names it in step 5.
2. Copy the backup folder and `master.key` into one folder on the new server. (An older backup's files, with
   `codehost-local.tar` and `codehost-local.tar.for` if it has them, go into one folder the same way.)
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
5. Restore: `sudo /usr/local/lib/aidenhq/aidenhq-updater restore <folder>`. On a server that does not run the dump's release,
   `restore` refuses before anything changes and prints the steps for a clean server as commands, in order.

The restore checks the dump and the roles file against their record, and the key against the fingerprint the record holds
(a key from another install is refused before anything changes). Then it stops every service except Postgres. It puts
the master key in place, applies the roles, restores the database, puts the local repositories back (each checked whole
before it replaces the server's own, so the kernel never starts over an empty instance repository), keeps a copy of the backup's dump as this server's own (for its next rollback), and starts the installed release again. Each container's secret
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
