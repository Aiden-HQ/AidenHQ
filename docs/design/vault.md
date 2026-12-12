# The vault

How secrets are sealed, provisioned and read. Paths are relative to `core/` unless they start with `core/`, `docs/` or `scripts/`. The index is `core/AGENTS.md`.
- The vault (`src/modhost/vault.ts`, ADR 0029): every secret is a `core.secrets` row sealed with AES-256-GCM under the install's
  master key (`/var/lib/aidenhq/master.key`, made and shown once by the installer, mounted read-only into the kernel), each row's
  workspace, name and key version bound in. Every row decrypts at open (a wrong key stops the open, never reads as unset); reads
  come from memory and a write is committed in order, with a notification another process's vault reloads the name from. The
  files folder (`/var/lib/aidenhq/secrets`) holds only what containers mount: `aidenhq provision` writes each from the vault before
  every `up` and, with `--prune`, removes the folder's other files the vault holds; a file with no row is taken in at open, after
  every row has decrypted (the installer's `auth_secret` and model key); a link is never followed out of the folder. The updater holds no key: it reads and writes a secret through
  `aidenhq secret get|put` (`compose run` of the kernel's own definition). An install that had the gocryptfs vault is moved once,
  after its first good update (`tidySecrets`), which first dumps the database with the imported rows. Until that move succeeds, the
  updater refuses every onward update (`secretsUnmoved` in `runUpgrade`) and tries the move again at every start. Backup and restore: `docs/operations/restore.md`.
