# Back up and restore a core install

A backup of a core install is three files, the local code host's repositories when there are any, and a key:

- `pre-upgrade.dump`, `pre-upgrade.roles.sql` and `pre-upgrade.dump.release` in `/var/lib/aidenhq/dumps`;
- `codehost-local.tar` and `codehost-local.tar.for` (which ties the archive to its dump) in the same folder, when the install keeps repositories on this server;
- the master key, `/var/lib/aidenhq/master.key`.

The dump holds the database: tasks, settings and every secret (sealed). The roles file holds the database logins the dump's
grants name, with their passwords. The release record names the release the dump belongs to. The master key is the only
way to read the secrets.

Keep the key in your password manager, not beside the dump. Without it, a restored database has no usable secrets, and
every connection, sign-in and pasted key must be made again.

## Make a backup

Every update with migrations makes one, and a rollback restores it with its roles. To make one now:

```sh
sudo aidenhq-updater backup
```

Copy the files and the master key off the server. `backup` refuses while a failed rollback awaits repair: the dump on
disk is then the good one.

On an install that had the old encrypted vault folder, the first update that moves its secrets into the database makes a new
dump holding them before it deletes that folder, so `restore-dump` never returns to a database without its secrets.

## Restore onto a new server

1. Install the release the dump belongs to (`release` in `pre-upgrade.dump.release`):
   `aidenhq-updater install --release <release>`.
2. Copy the files (`codehost-local.tar` and `codehost-local.tar.for` too, if the backup has them) and `master.key` into one folder on the new server.
3. Run `sudo aidenhq-updater restore <folder>`.

The restore checks the dump and the roles file against their record, and the key against the fingerprint the record holds
(a key from another install is refused before anything changes). Then it stops every service except Postgres. It puts
the master key in place, applies the roles, restores the database, puts the local repositories back (each checked whole
before it replaces the server's own, so the kernel never starts over an empty instance repository), and starts the release again. Each container's secret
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
