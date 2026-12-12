# ADR 0035: The vault's data key is wrapped, and a backup opens with the owner's password

Status: accepted (OD4b, owner, 2026-12-11). Supersedes ADR 0029's "the key is all there is to keep safe".

## Decision

- Every secret in `core.secrets` is sealed once under one random data key. The data key is stored only wrapped, in
  `core.key_wraps`: by the server key (`/var/lib/aidenhq/master.key`, or the hosted Secret Manager secret) for unattended
  boot, by a key derived from the owner's password (scrypt), and by a one-time recovery code for an owner who signs in
  through an identity provider.
- A password change re-wraps only the data key; no secret is re-sealed or copied. An install from before this moves onto a
  data key once, at its first vault open, in one transaction.
- A backup carries the password and recovery wraps (`key-wraps.json`), never a key. It restores on a clean server with the
  password or the code alone. The installer no longer shows the master key and no alert asks the owner to save it.

Design: `docs/design/master-key.md`.

## Consequences

- There is nothing to save at install. Lost password, lost server and no recovery code: the backup cannot be opened.
- A stolen backup can be guessed offline against the password; scrypt slows that, as the stored password hash already allows.
- The data key never rotates; rotating it would re-seal every row under a new key version.
