# ADR 0029: Secrets live in Postgres, sealed under one master key

Status: accepted (2026-12-09)

## Context

The vault was a gocryptfs folder whose password systemd-creds sealed to the host. A backup then needed two stores restored
together, and the sealed password tied them to one machine. Owner, 2026-12-09: the standard approach, as n8n and GitLab do.

## Decision

- Every secret is a row of `core.secrets`, AES-256-GCM under one 32-byte master key (`/var/lib/aidenhq/master.key`), with
  the workspace, name and key version bound in. The installer makes the key and shows it once on a terminal (a piped install prints only its path), to be saved in a password manager.
- The `Vault` interface is the only way to a secret. The updater reaches it through the kernel image (`aidenhq secret`).
- The files folder keeps only what containers mount, written from the vault. A file with no row is taken in when the vault
  opens: the installer's and a cutover's, and on an install that had the old vault, all of its files once. Every row is
  decrypted first, so a wrong key changes nothing. The old vault is deleted only after a dump holding the imported rows.
- A backup is the pre-upgrade dump, the cluster's roles beside it, and the master key (`docs/operations/restore.md`). The
  dump's record holds a fingerprint of the key, so a restore refuses a key that does not belong to it.

## Consequences

- gocryptfs, FUSE and systemd-creds are gone from the host. Losing the key loses every secret, so the key is all there is to keep safe
  (superseded by [ADR 0035](0035-master-key-wraps.md): the key wraps a data key, and a backup opens with the owner's password).
- A container's mounted secret sits in plaintext on the host's disk, as the master key does.
- A key version on each row lets a later key re-seal rows one at a time.

## Supersedes

ADR 0003's "The vault stays file-based for secrets".
