# Master key: one data key, opened by the server and by the owner's password

Status: design, reviewed by Codex Astra (high) before the build (`master-key-review.md`, beside this note). Built by N19c.

## Goal

A backup restores on a clean machine with the owner's password alone. There is nothing to save at install time.

The owner's decision (OD4b, 2026-12-11) is fixed:

- A random data key stays on the server, so the host boots and opens the vault with nobody present.
- The same data key is also wrapped with a key derived from the owner's password (a standard KDF).
- A password change, and every OD4a revoke path that has the password, re-wraps it.
- An owner who signs in through an identity provider only gets a one-time recovery code, shown once, that also wraps the key.
- Envelope encryption (clarified the same day). The secrets are encrypted once, under the one data key. Only that 32-byte
  key is wrapped. A password change re-wraps only the key; no secret is re-encrypted and nothing is duplicated.

## What exists today

- **The vault seals secrets only.** It does not seal the database. Each secret is one row of `core.secrets`, sealed with
  AES-256-GCM under the 32-byte master key (`modhost/vault.ts`: `seal`, `unseal`, `openVault`). Every row is decrypted when
  the vault opens, so a wrong key stops the kernel's start.
- **The master key is the data key.** No layer sits above it: `master.key` holds the raw 32 bytes, base64 (`seedMasterKey`,
  `readMasterKey`).
  - Self-hosted: it lives at `/var/lib/aidenhq/master.key`, mode 0640 root:kernel. The kernel's container mounts it read-only
    (`compose.ts` `masterKeyFile`, `renderCompose`).
  - Hosted: the Secret `aidenhq-master-key`, projected by ESO from Secret Manager (`kube/names.ts` `MASTER_KEY_SECRET`) and
    kept outside the platform's backup.
- **The installer shows the key once** (`install.ts` `masterKeyLines`). An update or cutover that makes a key posts an alert
  saying where it is (`host.ts` `masterKeyNote`).
- **`aidenhq-updater backup` writes the dump only.** It writes `pre-upgrade.dump`, `pre-upgrade.roles.sql` and
  `pre-upgrade.dump.release` (the record). The record holds the release, both sha256s and `key`, a sha256 fingerprint of
  the master key. The owner copies `master.key` off the server by hand.
- **`restore <folder>` needs `master.key` in the folder.** It checks the key against the record's fingerprint and the running
  release against the dump's (`verbs.ts`). Then it restores and writes the key.
- **The updater holds no master key and no database login.** It reaches the vault through one-shot runs of the kernel image
  (`wire.ts`).
- **Where the owner's password is in plaintext:**
  - first run's `signUp`;
  - each password sign-in (`signInOnce`, which also rehashes a legacy argon2id hash);
  - `checkPassword`;
  - `changePassword`;
  - the setup-link completion, which signs in through `signIn` (`firstrun.ts`, the `finish` route).
- **Paths with no password:** `aidenhq reset` (`runReset`, `resetAuthenticator`) removes only the authenticator and keeps the
  password. The member reset (`acceptReset`) writes a member's password hash and never applies to the owner.
- **Identity-provider owners.** With the `login` setting's `oidc` on, password sign-in is refused (`oidc_only`). The owner is
  bound to an `oidc:<issuer>` account row (`oidcSession`).

## Design

### Keys

- **Data key.** The 32 bytes in `master.key` today, unchanged: nothing is migrated and no secret is re-sealed, so every
  `core.secrets` box stays byte-identical. The data key never changes.
- **Server copy.** The data key stays where it is: `master.key` on a self-hosted install, the platform Secret on a hosted one.
  This is OD4b's "random data key stays on the server for unattended boot". The plan calls it "wrapped by the server key".
  Here that wrap is the host's file protection (or the platform's Secret), as today, and no second key file is added. A
  separate server key-encryption key on the same disk would protect nothing more: whoever reads one file reads the other.
  Boot is unchanged.
- **Password wrap.** The data key encrypted with a key derived from the owner's password.
- **Recovery wrap.** The data key encrypted with a key derived from a recovery code.

### Wrap format

One small module, `core/src/modhost/keywrap.ts`, is used by the kernel (to wrap) and the updater (to unwrap at restore):

```
Wrap = { v: 1, kind: "password" | "recovery", kdf: { alg: "scrypt", N: 131072, r: 8, p: 1, salt: <16 bytes b64> },
         nonce: <12 bytes b64>, box: <AES-256-GCM(data key) + tag, b64> }
```

- **KDF.** scrypt from `node:crypto`, so no new dependency. N=2^17, r=8, p=1, 32-byte output, `maxmem` 256 MiB. That is
  OWASP's scrypt floor; it takes about 0.2 s under Bun 1.4. One derivation runs at a time per process. A new salt is drawn on
  every wrap.
- **AEAD.** AES-256-GCM. The AAD is `aidenhq-key-wrap\n1\n<kind>`, so a recovery wrap can never pass as a password wrap.
- **Unwrap check.** A wrap opens only if the GCM tag verifies, and the result's sha256 must equal the record's `key`
  fingerprint (`keyFingerprint`). A wrong password or code fails before anything else happens.
- **Recovery code.** 20 random bytes in base32, shown in groups of four. It goes through the same scrypt, so there is one code
  path.

### Where wraps live

A table `core.key_wraps`, one row per wrap:

| column | meaning |
| --- | --- |
| `user_id` | the owner, with `on delete cascade` |
| `kind` | `password` or `recovery` |
| `state` | `current` or `staged` |
| `wrap` | the Wrap JSON |
| `bound_to` | for `password`: sha256 of the `auth.account` credential hash the wrap was made for; null for `recovery` |
| `replaces` | for a `staged` row: sha256 of the credential hash it replaces |
| `made_at` | when the row was written |

- **One row per state.** Primary key `(kind, state)`: there is at most one current and one staged wrap of each kind. There is
  one data key and one owner per install, so no workspace column is needed.
- **Grants.** Only the kernel's own roles (`lifecycle` and `owner`) are granted the table. A module or app role gets nothing.
- **The binding.** A password wrap is valid when its `bound_to` equals the sha256 of the owner's current credential hash.
  This is checked from stored state only, with no password. Every stale state is visible this way:
  - a password changed with no wrap written after it;
  - a legacy argon2id hash replaced at sign-in;
  - an owner who never enrolled.

### Paths that write a wrap

Each path below holds the owner's plaintext password. Each calls one function,
`ensurePasswordWrap(user, password, credentialHash)`. If the current password wrap is valid, it does nothing. Otherwise it
derives a new wrap and replaces the current row, in one transaction.

| path | when it wraps |
| --- | --- |
| first run (`signUp`, owner role) | in `signUp`'s own transaction, with `bound_to` set to the hash it inserts |
| owner password sign-in (`signInOnce`, after the session is admitted) | `ensurePasswordWrap`, after any legacy rehash |
| setup-link completion (`firstrun.ts` `finish`, after `aidenhq reset` or a fresh link) | always re-wraps with a fresh salt |
| `changePassword` (owner) | stage, then settle (below) |
| `backup` on an owner with no valid password wrap | asks for the password (below) |

- `checkPassword` writes nothing. It never admits a session.
- The member reset (`acceptReset`) and member sign-ins never touch `core.key_wraps`. The function returns at once for any user
  whose role is not `owner`.
- `aidenhq reset` itself writes nothing, because it holds no password. Its devices and tokens are ended by K5. The setup-link
  completion that follows re-wraps (table above).
- **Why a re-wrap never needs the old password.** The kernel holds the data key in memory (the vault was opened with it), so
  it wraps from that copy. The data key never changes, so the result is always correct.

### Password change: crash order

`changePassword` keeps K5's order: the current password is checked, revocation commits, then Better Auth writes the new hash
in its own call. Around that:

1. **Check.** The current password is checked first, so a wrong one derives nothing.
2. **Stage.** Derive the new wrap. Insert it as `staged`, with `replaces` set to the sha256 of the credential hash read now.
3. **Commit.** Better Auth commits the new password hash.
4. **Settle.** One transaction locks the owner's `core.key_wraps` rows (`for update`) and reads the credential hash H:
   - If a staged row exists and `replaces` ≠ sha256(H), the change committed. The staged row becomes current, with
     `bound_to` = sha256(H), and the old current row is deleted.
   - If a staged row exists and `replaces` = sha256(H), the change did not commit. The staged row is deleted.
   - If no staged row survives and the current wrap is not bound to H (an export settled between steps 2 and 3), the
     password in hand makes a fresh current wrap. This is `ensurePasswordWrap`.

Settle reads stored state only, so it also runs where no password is in hand: at kernel start, and at the start of every
backup export.

- **A kill after step 3 and before step 4.** The restart settles and promotes the staged wrap. No sign-in is needed. The old
  password no longer unwraps the stored wrap.
- **A kill before step 3.** The password is unchanged. Settle drops the staged wrap and the old wrap stays current.
- **A kill between steps 1 and 2.** Nothing was written.

This replaces the plan's wording ("the wrap that opens with the committed password is kept"). That test needs the plaintext
password, which a restart does not have, so it cannot run there. The hash comparison reaches the same outcome from stored
state.

### Identity-provider owners and the recovery code

- **Who is one.** An owner who cannot type a password into the board. Either the `login` setting has `oidc` on (password
  sign-in refused), or the owner has no `credential` account row.
- **When the code is made.**
  - When the owner turns `oidc` on in Settings. The response shows the code once, and the wrap is written in the same
    transaction as the setting.
  - From Settings, "New recovery code". It derives a new wrap and replaces the current recovery row in one transaction, so
    the old code stops working at once. It needs an owner session, as every Settings write does.
  - At `backup`, for an identity-provider owner with no recovery wrap (below).
- **The code itself is never stored.** Only its wrap is kept. The board shows the code once and tells the owner to keep it
  with their password manager entries.
- **When the policy flips back to passwords.** The recovery wrap stays and still opens the key. The owner's password wrap
  becomes current again at their next password sign-in.

### Backup

The portable backup is the output of `aidenhq-updater backup`. Its record carries the wraps inline:

```
pre-upgrade.dump.release = { from, sha256, roles, key, wraps?: Wrap[] }
```

An update's automatic pre-upgrade dump writes a fresh record without `wraps`. It is meant for a rollback on the same host,
which opens with the host's own key, as today. A record with `wraps` was therefore always written by `backup` for the dump
beside it, and is never left over from an older one.

`backup` keeps today's checks (settled, not failed, `master.key` present, the vault opens), writes the dump, then:

1. **Export.** It runs the kernel image's new one-shot entry, `aidenhq key-wraps`. That entry settles, then exports every
   valid wrap: the current password wrap if its binding matches, and the current recovery wrap.
2. **Not enrolled.** The entry exits with `enrol_password` when the owner signs in with a password and has no valid password
   wrap. It exits with `enrol_recovery` when the owner signs in through a provider and has no recovery wrap.
   - **`enrol_password`.** The updater reads the password from the terminal with echo off, or from stdin with
     `--password-stdin`. It is never taken from argv. The updater passes it on the entry's stdin. The entry checks it
     against the owner's credential hash with Better Auth's own verifier, counted toward the account's lockout as a sign-in
     is. It writes the wrap and exports. A wrong password writes nothing and the backup fails. No backup is ever written
     that a clean host cannot unlock.
   - **`enrol_recovery`.** The entry mints a recovery code, writes its wrap and exports. The updater prints the code once on
     the terminal. Whoever runs this is root on the host and can already read `master.key`, so printing the code there
     exposes nothing new.
3. **Write the record.** The updater writes the record again, whole, with `wraps`. `master.key` is never copied into the
   dumps folder, and its value is never printed, logged or returned. The message names the three files and says the backup
   opens with the owner's password, or with the recovery code.

`backup` refuses while no owner exists (first run not finished). There is nothing to wrap for yet.

### Restore

`restore <folder>` finds the data key first, before anything changes on the host. It tries, in this order:

1. `master.key` in the folder. This covers pre-N19 backups, and anyone who kept the key. It is checked against the record's
   fingerprint, as today.
2. This host's own `master.key`, if its fingerprint equals the record's. This is the same install restoring its own backup,
   and it covers an owner who forgot the password but still has the host.
3. Otherwise `wraps` must be present. The updater asks for the password or the recovery code, on the terminal or with
   `--password-stdin`. It tries each wrap with it, using the shared module. It needs no database and no kernel. If no wrap
   opens to the fingerprinted key, it refuses with nothing written: no key, no dump and no roles.

The rest is today's restore, unchanged:

- the same-release rule (the running release must equal the dump's);
- stop the services, restore the roles and the dump, write the data key whole to `master.key` (0640 root:kernel), clear the
  container files, start.

The restored database brings its own `core.key_wraps`, which match the restored owner and the same data key.

**A forgotten password.**

- On the same host: route 2.
- On a new host: the recovery code, if the owner has one, or a kept `master.key` (route 1).
- With none of these, the secrets are lost. The rest of the database restores, and every connection is made again. The
  restore says so.

### Hosted installs

- **The server copy.** It is the Secret Manager secret (`aidenhq-u-<handle>-master-key`). The provisioner makes it, and it
  stays outside the platform's backup plan. Boot is unchanged.
- **Wraps.** They live in `core.key_wraps`, in Postgres, so the platform's backup of the `pg` claim carries them.
- **Platform restore.** It uses the Secret Manager key, as today.
- **No `backup` verb on hosted.** The owner verbs (`verbs.ts` `ownerVerb`) run on a self-hosted server only. If a hosted
  export is added later, it uses the same `aidenhq key-wraps` entry and the same record, so it restores on a self-hosted
  install with the password.

### What N19c removes or rewrites

N19c edits these files. This lane does not:

- **The installer's key display** (`install.ts` `masterKeyLines`). Install no longer shows or names the key.
- **The cutover alert** (`host.ts` `masterKeyNote`). It is dropped: there is nothing for the owner to save.
- **`backup`'s message and `restore`'s usage text** (`verbs.ts`).
- **The restore guide** (`docs/operations/restore.md`). The backup becomes three files; restore asks for the password.
- **ADR 0029.** Its "show the key once / the key is all there is to keep safe" consequence is superseded by a short new ADR.

No Home card, no `show-key` verb and no download button (OD4b drops P73's master-key part).

## Residual risks (accepted)

- **A stolen backup can be guessed offline.** The dump already holds the password hash. Now a correct guess also yields the
  data key, and with it every secret. scrypt at N=2^17 slows guessing. The password's minimum length is Better Auth's
  configured floor.
- **The data key never rotates.** An old backup, plus the password or recovery code that was current when it was made,
  still opens the live key. Rotating the key would mean re-sealing every row (the `key_version` column allows it later). It
  is out of scope.
- **A database read now carries the wraps.** Anyone who can read `core.key_wraps` can guess the owner's password offline
  against it. They can already do that against `auth.account`. Grants keep the table to the kernel's roles.
- **Lost password, lost host, no recovery code: the secrets are lost.** This is the owner's accepted trade ("nothing to
  save"). Root on a live host can still copy `master.key` by hand.
- **A password-only owner gets no recovery code.** The decision gives codes to identity-provider owners only.

## Pins for N19c

These are the plan's N19c pins, with this design's names:

1. The host reboots and opens the vault with no password.
2. A backup restores on a clean install with the password alone. An identity-provider owner's restores with the recovery
   code.
3. A wrong password or code is refused before anything changes on the host.
4. Every `core.secrets` box is byte-identical before and after a password change, and the old password opens no stored wrap.
5. The archive holds neither the key bytes nor `master.key` (search it for both).
6. Crash cases: a kill between Commit and Settle, then a restart with no sign-in, then a backup that restores with the new
   password; a kill before Commit keeps the old password and wrap.
7. Enrolment cases:
   - an unenrolled owner's first `backup` asks for the password, enrols, and restores on a clean host;
   - an existing install enrols at the owner's next sign-in;
   - the setup-link completion after `aidenhq reset` re-wraps;
   - a pre-N19 backup still restores with its `master.key`.
8. A member reset leaves `core.key_wraps` unchanged.

**Safety fact:** the raw data key never appears in a backup, a log or a response.
