# Master key: one data key, wrapped by the server key and by the owner's password

Status: built by N19c (#4567, #4570). Reviewed by Codex Astra (high) before the build (`master-key-review.md`, beside this
note), reconciled with OD4b's server wrap and reviewed again (round 5), and the build reviewed against it (round 6).

## Goal

A backup restores on a clean machine with the owner's password alone. There is nothing to save at install time.

The owner's decision (OD4b, 2026-12-11) is fixed:

- A random data key stays on the server, so the host boots and opens the vault with nobody present.
- The same data key is also wrapped with a key derived from the owner's password (a standard KDF).
- A password change, and every OD4a revoke path that has the password, re-wraps it.
- An owner who signs in through an identity provider only gets a one-time recovery code, shown once, that also wraps the key.
- Envelope encryption (clarified the same day). The secrets are encrypted once, under the one data key. Only that 32-byte
  key is wrapped: once by the server key, once by the password-derived key (plus the recovery code). A password change
  re-wraps only the key; no secret is re-encrypted and nothing is duplicated. Only the credentials are encrypted, never the
  database.

## What exists today

- **The vault seals secrets only.** Each secret is one row of `core.secrets`, sealed with AES-256-GCM under the 32-byte
  master key (`modhost/vault.ts`: `seal`, `unseal`, `openVault`), with `key_version` 1. Every row is decrypted when the vault
  opens, so a wrong key stops the kernel's start.
- **`master.key` holds the raw 32 bytes**, base64.
  - Self-hosted: `/var/lib/aidenhq/master.key`, mode 0640 root:kernel, mounted read-only into the kernel's containers.
  - Hosted: the Secret `aidenhq-master-key`, projected by ESO from Secret Manager and kept outside the platform's backup.
- **The installer shows the key once** (`install.ts` `masterKeyLines`); an update or cutover that makes one posts an alert
  saying where it is (`host.ts` `masterKeyNote`).
- **`aidenhq-updater backup`** (since fast-D, #4542) dumps into a dumps folder of its own, `dumps/backup`: a generation
  folder named by a `current` pointer, published only once whole. `add(gen, sha256)` writes more files into the generation
  before it is published (the local repositories). An update's dump never touches it, and a failed backup publishes nothing.
  The generation's record holds the release, the digests and `key`, a sha256 fingerprint of the master key file. The owner
  copies `master.key` off the server by hand.
- **`restore <folder>` needs `master.key` in the folder**, checked against the record's fingerprint.
- **The updater holds no master key and no database login.** It reaches the vault through one-shot runs of the kernel image
  (`wire.ts`).
- **Where the owner's password is in plaintext:** first run's `signUp`; each password sign-in (`signInOnce`, which also
  rehashes a legacy argon2id hash); `checkPassword`; `changePassword`; the setup-link completion, which signs in through
  `signIn` (`firstrun.ts` `finish`).
- **Paths with no password:** `aidenhq reset` removes only the authenticator and keeps the password. The member reset
  (`acceptReset`) never applies to the owner.
- **Identity-provider owners.** With the `login` setting's `oidc` on, password sign-in is refused (`oidc_only`).

## Design

### Keys

- **Server key.** The bytes in `master.key` (hosted: the Secret Manager secret), unchanged: same file, same mounts, same
  boot. It is no longer the key the secrets are sealed under; it wraps the data key.
- **Data key.** 32 random bytes the kernel makes once. It is stored only wrapped, never raw on disk or in the database:
  - the **server wrap**, under the server key, which boot opens with nobody present;
  - the **password wrap**, under a key derived from the owner's password;
  - the **recovery wrap**, under a key derived from a recovery code (identity-provider owners).
- **Secrets.** Every `core.secrets` row is sealed under the data key, `key_version` 2. Version 1 keeps its meaning: sealed
  directly under the server key.

### Moving an install onto the data key

At every vault open, in one transaction holding `pg_advisory_xact_lock` on a fixed key:

1. Read the server wrap.
2. **None, and no version-2 row and no other wrap:** an install from before N19 (or a fresh one). Make the data key, insert
   the server wrap, and re-seal every version-1 row as version 2 in place (an `update`: the row is replaced, never copied).
3. **None, but a version-2 row or another wrap exists:** refuse loudly. The database was sealed under a data key this server
   cannot open (the server wrap is missing); nothing is made.
4. **Present:** unwrap it with the server key. A tag that does not verify refuses the open, as a wrong master key does today
   ("is this the key this install was made with?").
5. Re-seal any version-1 row as version 2 in place. Only an older process overlapping an update writes one; the notify reload
   reads version 1 with the server key too, so it is read until then.

The re-seal is one-time per row and happens in the same transaction as the wrap it needs. A crash before the commit leaves
the install exactly as it was. A password change never re-seals.

**Old kernels.** A version-1 kernel cannot read version 2. The first release with N19 adds the `core.key_wraps` migration,
so its update takes a dump before migrating; its rollback restores that dump (version-1 rows, no wraps), which the old
kernel reads with the unchanged server key. A manual `restore-dump` of an older dump restores version-1 rows too.

**A new vault on an old schema.** A vault opened on a database with no `core.key_wraps` table (the migration has not run
there) seals and reads version 1 under the server key, as before N19, and wraps nothing. This is the case where the new
image provisions a database an older kernel will run: Kubernetes' rollback runs the host's own (new) `aidenhq provision`
after restoring the pre-N19 dump. So no database is ever moved onto a data key before its migration has run.

### Wrap format

One small module, `core/src/modhost/keywrap.ts`. Only the kernel image runs it: the updater is a standalone binary that holds no
key, so restore's unwrap is a one-shot of the kernel image too.

```
Wrap = { v: 1, kind: "server" | "password" | "recovery",
         kdf?: { alg: "scrypt", N: 131072, r: 8, p: 1, salt: <16 bytes b64> },   (password and recovery only)
         nonce: <12 bytes b64>, box: <48 bytes b64: AES-256-GCM(data key) with its 16-byte tag> }
```

- **Server wrap.** The server key is the AES key; no KDF.
- **KDF.** scrypt from `node:crypto`, N=2^17, r=8, p=1, 32-byte output, `maxmem` 256 MiB (OWASP's floor; about 0.2 s).
  Each wrap draws a new salt and nonce.
- **KDF input.**
  - A password is NFKC-normalised and UTF-8 encoded, exactly as Better Auth's verifier normalises it. Whitespace is kept.
  - A recovery code is 20 random bytes in RFC 4648 base32, shown in groups of four. It decodes with case ignored and spaces
    and hyphens removed, and the 20 decoded bytes go through the same scrypt.
- **AEAD.** AES-256-GCM with the AAD `aidenhq-key-wrap\n1\n<kind>`, so no wrap passes as another kind.
- **Parser.** It runs before any derivation. It refuses input over 64 KiB, accepts at most one wrap of each kind with exactly
  the v1 parameters, canonical base64, a 16-byte salt, a 12-byte nonce and a 48-byte box.
- **Unwrap check.** A wrap opens only if the GCM tag verifies. The record's `key` stays the server key's fingerprint; it
  serves restore's routes 1 and 2 as today, and plays no part in route 3.
- **A backup's file.** `key-wraps.json` is `{ v: 1, dump: <the generation's sha256>, check: <b64>, wraps: Wrap[] }`.
  `check` is an AES-256-GCM tag under the data key over no plaintext, with the AAD `aidenhq-key-check\n1\n<dump>` and a
  nonce beside it. A data key opened from a wrap counts only if it verifies `check` for the generation being restored, so
  a wraps file from another install or another dump is refused before anything changes.

### Where wraps live

A table `core.key_wraps`, primary key `(workspace_id, kind, state)`: one data key and one owner per workspace (an install
is one workspace), scoped as every core table is ([R:core.workspace-scoped]).

| column | meaning |
| --- | --- |
| `kind` | `server`, `password` or `recovery` |
| `state` | `current`; or `pending`, for a recovery code shown but not yet confirmed |
| `user_id` | the owner (with `workspace_id`, a foreign key to `core.users`), `on delete cascade`; null for `server`, and only for `server` (a check constraint), so removing a first-run owner never takes the server wrap |
| `wrap` | the Wrap JSON; null on a `pending` row |
| `pending_digest` | on a `pending` row only: sha256 of the shown code's 20 decoded bytes |
| `bound_to` | for a password wrap: sha256 of the `auth.account` credential hash it was made for; null otherwise |
| `made_at` | when the row was written |

- **Grants.** `select`, `insert`, `update`, `delete` to `aidenhq_app`, which the board's identity and the vault run as. No
  module or hosted-app login is granted anything.
- **The binding.** A password wrap is valid when `bound_to` equals the sha256 of the owner's current credential hash,
  checked from stored state with no password. A password write that bypassed this design, or an owner who never enrolled,
  shows up as no valid wrap.

### Writing a password wrap: one rule

A password wrap is written only in the transaction that holds the credential row it is bound to: the one that writes the
hash, or one that locks the row (`for update`) and checks it is still the hash just verified. Nothing is staged.

The kernel holds the data key in memory (the vault opened it) and wraps from that copy; the derivation runs before the
transaction opens. The data key never changes, so a re-wrap never needs the old password.

| path | what commits together |
| --- | --- |
| first run (`signUp`, owner role) | the user, the credential hash and the password wrap, in `signUp`'s transaction |
| owner password sign-in (`signInOnce`, after admission; this includes the setup-link completion, also after `aidenhq reset`) | the legacy argon2id rehash when the hash is still argon2id, with a wrap bound to the new hash; otherwise a wrap only if the current one is not valid, against the hash locked and verified; otherwise nothing |
| `changePassword` (owner) | the new hash, K5's revocation and the new wrap, in K5's one transaction |
| `backup` enrolment of an owner with no valid wrap | the wrap against the hash just verified (see Backup) |

- **`changePassword`.** K5 (#4361) already writes the hash itself in one `revoking` transaction that locks the account,
  rechecks the calling session and the verified hash, ends every other session, devices and MCP grants. The replacement
  session is made before and deleted unless the change commits; a reset after the commit deletes it with the rest, and a
  reset before it makes the session check fail. The wrap is derived before the transaction and written inside it. A kill
  before the commit keeps the old password and wrap; after it, the new ones.
- **The setup-link completion.** `aidenhq reset` keeps the password, so the wrap bound to it stays valid and the completion's
  sign-in has nothing to re-wrap. When it is not valid (an owner who never enrolled), the sign-in writes it.
- **Not wrapped.** `checkPassword` never admits a session. The member reset and member sign-ins write nothing (role is not
  `owner`).

### Identity-provider owners and the recovery code

- **Who is one.** The owner of an install whose committed `login` setting has `oidc` on.
- **An owner who cannot sign in.** `login` is accounts and the owner has no `credential` row: `backup` refuses and says the
  repair is the sign-in setting.
- **Making a code.** The board shows a step before anything else while the `login` setting has `oidc` on and the owner
  has no current recovery wrap: the first OIDC session, a hosted install, or right after the owner turns `oidc` on. Settings
  › Accounts offers "New recovery code" at any time, with an owner session.
- **Confirming a code.**
  1. The board shows the code once and writes a `pending` row holding only its digest.
  2. The owner types the code back.
  3. The submitted code is derived into a wrap. One transaction locks the recovery rows and checks the submitted code's
     digest equals the pending row's. If it does, it upserts `(recovery, current)` and deletes `(recovery, pending)`;
     otherwise it changes nothing.

  Until then the old code works and no wrap exists for the new one. A lost page loses nothing: the next session offers a new
  candidate, which replaces the pending row.
- **The code itself is never stored.** Old backups keep opening with the code current when they were made.

### Backup

`backup` writes the wraps into its own generation, as a file `key-wraps.json` beside the record, through fast-D's `add` hook,
so a failure there publishes nothing and keeps the last good backup:

1. **Today's checks** (release settled and not failed, `master.key` present, the vault opens), and first run has finished:
   the owner exists and is live and no setup token is open.
2. **Export or enrol, before the dump.** The updater runs a one-shot of the kernel image, `aidenhq key-wraps --out <file>`,
   through the private channel `secret get` uses (a root-only file the kernel writes, never stdout or argv). It exports
   every valid password and recovery wrap (never the server wrap, which only this server's key opens) and a change stamp
   (the `login` setting's value and revision, the owner row's `updated_at`, which an authenticator reset and its
   re-enrolment move, the credential's `updatedAt`, each wrap's `made_at`), read in one `repeatable read` transaction.
   - **A password owner with no valid wrap.** The updater reads the password with echo off on its terminal, or with
     `--password-stdin` reads stdin raw to EOF (bounded at 4 bytes per character of Better Auth's maximum, decoded as UTF-8,
     then checked against that maximum in characters). It pipes the password from memory into the one-shot's stdin, never a
     file. The one-shot checks it with Better Auth's verifier and writes the wrap under the one rule. One attempt per run: a
     wrong password writes nothing and `backup` stops with no dump made.
   - **An identity-provider owner with no recovery wrap.** `backup` stops before dumping and points to the board.
3. **Dump** into a new generation of `dumps/backup`.
4. **In `add`:** export again, now given the generation's sha256, so the kernel writes `check` for it. Wraps or stamp
   different from step 2's: throw, so nothing is published. Otherwise write `key-wraps.json` and the local repositories
   into the generation.
5. **Publish** (fast-D's pointer write).

A release whose kernel has no `aidenhq key-wraps` (one from before N19, which the newest updater runs after a rollback) is
backed up as before, without `key-wraps.json`; the message says to keep this server's `master.key` with it (restore route 1).

`master.key` is never copied into the dumps folder, and its value is never printed, logged or returned. The message says the
backup opens with the owner's password, or with the recovery code.

### Restore

`restore <folder>` must hold the data key, or a server key that opens the backup's server wrap, before it stops a service or
writes anything. In order:

1. **`master.key` in the folder**, whose fingerprint equals the record's `key`: a pre-N19 backup, or an owner who kept the
   old server's key. It is written to this host's `master.key`, as today. A pre-N19 database then moves onto a data key at
   the first open.
2. **This host's own `master.key`**, if its fingerprint equals the record's: the same install restoring its own backup, and
   an owner who forgot the password but still has the host. Nothing is asked and the key file is not rewritten.
3. **Otherwise `key-wraps.json`**, whose `dump` must equal the record's sha256. The updater asks once for the password or
   the recovery code (terminal, or `--password-stdin`) and pipes it into a one-shot of the running release's kernel image,
   `aidenhq key-wraps --open <copy of key-wraps.json> --dump <sha256> --out <file>`, which needs no database. It parses the
   file, opens the data key, verifies `check`, and answers only a server wrap of that data key under this host's
   `master.key` (its own mount), or a refusal. Neither key leaves the one-shot.

If none of them works, `restore` refuses and changes nothing: no service stops, and no key, roles, dump or files are written.

Then today's restore: the same-release rule, stop the services, restore the roles and the dump. **Route 3 only:**

- Before anything else writes to the restored database (the app boxes stay stopped: `restored()` moves after this step),
  the updater runs the one-shot `aidenhq key-wraps --server` with that server wrap on stdin. It opens the wrap with its own
  mount of the server key, opens every version-2 row with the result (a key that does not fit refuses), and replaces the
  restored server wrap. This host's `master.key` is kept.
- The backup's generation is not adopted as this server's rollback dump (its server wrap is the old server's). A fresh dump
  of the re-wrapped database is taken instead, before the services start.
- A crash before the re-wrap leaves a kernel that refuses to start; running `restore` again repeats every step.

### Hosted installs

- **The server key** is the Secret Manager secret; the provisioner makes it and it stays outside the platform's backup.
  The first boot on N19 moves the install onto a data key as above.
- **Rollback** provisions with the host's new image on the restored pre-N19 dump: the vault sees no `core.key_wraps` and
  stays on version 1 (above).
- **Wraps** live in `core.key_wraps`, so the platform's backup of the `pg` claim carries them; platform restore uses the same
  Secret Manager key, which opens the server wrap.
- **Recovery code** at the first OIDC session, as above. **No `backup` verb on hosted**; a later hosted export would use the
  same entry and file.

### What N19c removes or rewrites

- The raw key the seed step returns (`seedMasterKey`, `seedFiles`, the installer's dependency) and the installer's display
  (`install.ts` `masterKeyLines`). Install no longer shows or names the key.
- The key alert, `host.ts` `masterKeyNote`, and both call sites.
- `backup`'s message and `restore`'s usage text, and `docs/operations/restore.md`.
- ADR 0029's "show the key once / the key is all there is to keep safe" consequence, superseded by a short new ADR.

No Home card, no `show-key` verb and no download button (OD4b drops P73's master-key part).

## Residual risks (accepted)

- **A stolen backup can be guessed offline.** The dump already holds the password hash; a correct guess now also yields the
  data key. scrypt at N=2^17 slows guessing.
- **The data key never rotates.** An old backup plus the password or code current when it was made still opens the live key.
  Rotating means re-sealing every row (a later `key_version`); out of scope.
- **A database read now carries the wraps.** Anyone who can read `core.key_wraps` can guess the owner's password offline,
  as they can against `auth.account`. The server wrap needs the server key, which is outside the database.
- **Lost password, lost host, no recovery code: the backup cannot be restored.** The owner's accepted trade.
- **A password-only owner gets no recovery code.**

## Pins for N19c

1. The host reboots and opens the vault with no password (the server wrap).
2. A backup restores on a clean install with the password alone; an identity-provider owner's with the recovery code; the
   clean host keeps its own `master.key` and boots again.
3. A wrong password or code is refused before anything changes, on a clean host whose own key has a different fingerprint.
4. Every `core.secrets` box is byte-identical before and after a password change, and the old password opens no stored wrap.
5. A `key-wraps.json` from another dump, or another install's, is refused before anything changes.
6. Neither the data key nor the server key, raw or base64, appears in the decoded dump contents, the record, `key-wraps.json`,
   captured logs or any response; `master.key` is not in the backup.
7. The move onto the data key: a pre-N19 database opens, every row becomes version 2 with the same plaintext, and the
   server wrap opens with the unchanged `master.key`; a crash before its commit leaves version-1 rows that open as before;
   version-2 rows with no server wrap refuse; a vault on a database without `core.key_wraps` stays on version 1.
8. Crash cases: a kill before `changePassword`'s commit keeps the old password and wrap; after it, the new ones, and a backup
   then restores with the new password; a password change or code confirmation during `backup` publishes nothing and keeps
   the previous backup; a reset during `changePassword` leaves no session of the owner.
9. Enrolment: an unenrolled owner's first `backup` asks for the password, enrols, and restores on a clean host; an
   identity-provider owner with no recovery wrap is stopped and pointed to the board; an unconfirmed code opens nothing and
   the old code keeps working; after a second confirmed code exactly one current recovery wrap remains; an existing install
   enrols at the owner's next sign-in; a pre-N19 backup still restores with its `master.key`.
10. A member reset leaves `core.key_wraps` unchanged.

**Safety fact:** neither key, raw or base64, ever appears in a backup, a log or a response.

## Review history

Codex Astra (high) reviewed the first note in four rounds (`master-key-review.md`); the final round found no open important
item. That note kept `master.key` as the data key itself, with no server wrap.

**Reconciliation with OD4b (N19c, 2026-12-12).** An independent review (Astra 6.3) found that the note left the data key
unwrapped on the server, where OD4b and its clarification require a server wrap. The owner's decision wins:

- `master.key` becomes the server key, unchanged on disk, so boot, rollback and the hosted secret stay as they are; the data
  key is new and exists only wrapped. This costs a one-time in-place re-seal per install (above), never a copy.
- Backup follows fast-D's layout (`dumps/backup`, the `add` hook) instead of the first note's `backup-<time>` folders.
- `changePassword` keeps K5's transaction and replacement-session shape, which already meets the reset race; the first note's
  in-transaction session insert and cookie endpoint are not built.
- The setup-link completion re-wraps through the sign-in's own rule (valid wrap kept, missing one written), not a forced
  re-wrap: the password is unchanged after `aidenhq reset`, so the bound wrap is still the right one.
- Restore's route 3 re-wraps the data key under the clean host's server key before the kernel starts.

Round 5 in `master-key-review.md` is Astra's review of this reconciliation. Its four must-fixes are applied above: a vault on
an old schema stays on version 1 (Kubernetes rollback); `key-wraps.json` is bound to its dump by a data-key `check`; route 3
takes a fresh rollback dump instead of adopting the backup's, and keeps the app boxes stopped until the re-wrap. Of its
should-fixes, route 3 now passes only a wrap, never the raw key, and the unwrap itself runs in the kernel image, so the
updater never holds either key. Not taken: an integrity tag on each stored wrap (a damaged
row is caught by the GCM tag at restore; database corruption is out of scope); a backup needs an updater from N19 on to carry
`key-wraps.json` (a dev build at or after N19 installs one), and one without it restores with `master.key` (routes 1-2).

**Round 6 (the build).** Astra reviewed the code of #4567 and #4570 against this note. Fixed in #4570: `restore-dump` refuses a
dump whose record names another master key, before anything stops; `restored()` (which lets the app boxes start) moves past the
key write, the rollback dump and the file cleanup; the recovery-code routes read the committed sign-in policy; restore's route 2
requires a canonical key file; the unwrap one-shot runs with `--no-deps`. Answered: a concurrent `backup` replacing the backup
folder's `current` between restore's checks and its drop is outside normal use (one owner runs both verbs) and predates N19.
