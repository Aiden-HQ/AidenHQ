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
- **Server copy.** The data key stays where it is, file-protected on a self-hosted install (`master.key`, 0640
  root:kernel) and Secret Manager-protected on a hosted one. This is OD4b's "random data key stays on the server for
  unattended boot", and boot is unchanged. The plan calls it "wrapped by the server key". No separate key-encryption key is
  added: on the same disk, with the same readers, it would protect nothing more.
- **Password wrap.** The data key sealed with a key derived from the owner's password.
- **Recovery wrap.** The data key sealed with a key derived from a recovery code.

"Wrap" below always means that AEAD ciphertext.

### Wrap format

One small module, `core/src/modhost/keywrap.ts`, is used by the kernel (to wrap) and by the updater (to unwrap at restore):

```
Wrap = { v: 1, kind: "password" | "recovery", kdf: { alg: "scrypt", N: 131072, r: 8, p: 1, salt: <16 bytes b64> },
         nonce: <12 bytes b64>, box: <48 bytes b64: AES-256-GCM(data key) with its 16-byte tag> }
```

- **KDF.** scrypt from `node:crypto`, so no new dependency. N=2^17, r=8, p=1, 32-byte output, `maxmem` 256 MiB. That is
  OWASP's scrypt floor; it takes about 0.2 s under Bun 1.4. Each wrap draws a new salt and nonce. One derivation runs at a
  time per process.
- **KDF input.**
  - A password is NFKC-normalised and UTF-8 encoded, exactly as Better Auth's verifier normalises it, so any spelling the
    sign-in accepts also restores. Whitespace is kept.
  - A recovery code is 20 random bytes in RFC 4648 base32, shown in groups of four. It decodes with case ignored and
    spaces and hyphens removed. It goes through the same scrypt, so there is one code path.
- **AEAD.** AES-256-GCM, with the AAD `aidenhq-key-wrap\n1\n<kind>`, so a recovery wrap never passes as a password wrap.
- **Parser.** It runs before any derivation.
  - It refuses a record over 64 KiB.
  - It accepts at most one wrap of each kind, with exactly the v1 parameters above.
  - Base64 must be canonical, the salt 16 bytes, the nonce 12 bytes and the box 48 bytes.
- **Unwrap check.** A wrap opens only if the GCM tag verifies, and the sha256 of the result must equal the record's `key`
  fingerprint (`keyFingerprint`).

### Where wraps live

A table `core.key_wraps`. Its primary key is `(kind, state)`. There is one data key and one owner per install, so it has no
workspace column.

| column | meaning |
| --- | --- |
| `user_id` | the owner, with `on delete cascade` (a first-run owner that `issueSetupLink` removes takes its wraps along) |
| `kind` | `password` or `recovery` |
| `state` | `current`; or `pending`, for a recovery code shown but not yet confirmed |
| `wrap` | the Wrap JSON; null on a `pending` row, which never holds a working wrap |
| `pending_digest` | on a `pending` row only: sha256 of the shown code's 20 decoded bytes (160 random bits, so a digest is safe to keep; decoding first makes confirmation accept the same case and grouping as restore) |
| `bound_to` | for a password wrap: sha256 of the `auth.account` credential hash it was made for; null for recovery |
| `made_at` | when the row was written |

- **Grants.** `select`, `insert`, `update` and `delete` go to the kernel's runtime role `aidenhq_app`, which the board's
  identity runs as. The database owner keeps access for maintenance. No module or hosted-app login is granted anything.
- **The binding.** A password wrap is valid when its `bound_to` equals the sha256 of the owner's current credential hash.
  This is checked from stored state, with no password. A password write that bypassed this design, or an owner who never
  enrolled, therefore shows up as no valid wrap. It is never mistaken for a good one.

### Writing a password wrap: one rule

A password wrap is written only in the same transaction that holds the credential row it is bound to. That transaction
either writes the hash or locks the row (`select password from auth.account ... for update`) and checks that it is still
the hash just verified. Nothing is staged. No restart repair is needed. Two writers of different moments cannot leave a
wrap that claims a binding it lacks.

The kernel holds the data key in memory (the vault was opened with it), so it wraps from that copy. The data key never
changes, so a re-wrap never needs the old password.

| path | what commits together |
| --- | --- |
| first run (`signUp`, owner role) | the user, the credential hash and the password wrap, in `signUp`'s one transaction |
| owner password sign-in (`signInOnce`, after admission) | the legacy argon2id rehash, when the hash is still argon2id, and a new wrap bound to the new hash, in one transaction; otherwise a new wrap only if the current one is not valid; otherwise nothing |
| setup-link completion (`firstrun.ts` `finish`, which includes the completion after `aidenhq reset`) | always a fresh wrap against the hash `signIn` verified, in the transaction that consumes the token |
| `changePassword` (owner) | the new hash, K5's revocation and the new wrap, in one transaction (below) |
| `backup` on an owner with no valid wrap | the wrap against the hash just verified (see Backup) |

- **`changePassword`.** For the owner, it stops calling Better Auth's `changePassword` endpoint. It writes the hash itself,
  as `signUp` and `acceptReset` already do: Better Auth's own hasher, through `(await auth.$context).password`.
  1. The current password is checked with Better Auth's verifier. A wrong one changes and derives nothing.
  2. The new wrap is derived before the transaction opens.
  3. One transaction then locks the owner's user and credential rows and rechecks that the credential hash is still the
     one verified and the calling session still exists. If either changed (a reset committed in between), it writes
     nothing and refuses. Otherwise it does K5's revocation (every session of the owner, devices, pairing codes and MCP
     tokens), writes the new hash and replaces the password wrap.
     The same transaction also inserts the caller's replacement `auth.session` row (a new random token, the columns
     Better Auth's internal adapter writes). A reset that commits later deletes it with every other session, and one that
     committed earlier made step 3 refuse.
  4. After the commit, the replacement session's cookie is signed and set with Better Auth's own cookie helper
     (`setSessionCookie`, as the `oidcSession` endpoint in `auth.ts` uses it), through a server-only endpoint that takes the
     session already in the database and makes none. The cookie is returned, which keeps K5's contract. No session is
     created outside the transaction, so none outlives a reset.

  A kill before the commit keeps the old password, old wrap and everything unrevoked. A kill after it leaves the new
  password and new wrap with everything revoked, and the owner signs in again.
- **Not wrapped.**
  - `checkPassword` never admits a session.
  - The member reset (`acceptReset`) and member sign-ins return at once, as they do for any user whose role is not `owner`.
  - `aidenhq reset` holds no password: K5 ends its devices and tokens, and the setup-link completion after it re-wraps.

### Identity-provider owners and the recovery code

- **Who is one.** The owner of an install whose committed `login` setting has `oidc` on, which refuses password sign-in.
- **An owner who cannot sign in.** If `login` is accounts and the owner has no `credential` account row, the owner can sign
  in neither way. `backup` refuses and says so: the repair is the install's sign-in setting (turn `oidc` back on), not
  `aidenhq reset`, whose setup link asks for the existing password. It is not treated as an identity-provider owner.
- **Making a code.** A new code is made in three places:
  - At the first admitted OIDC session of an owner with no current recovery wrap. This covers installs that start with
    `oidc` on, hosted ones included, and existing owners who never change the setting.
  - When the owner turns `oidc` on in Settings.
  - From Settings, "New recovery code". It needs an owner session, as every Settings write does.
- **Confirming a code.** Each of the three runs the same flow:
  1. The board shows the code once and writes a `pending` row holding only the code's digest, no wrap.
  2. The owner types the code back.
  3. The submitted code is derived into a wrap. One transaction then locks the recovery rows and checks that the
     submitted code's digest equals the pending row's. If it does, it upserts `(recovery, current)` with the new wrap
     (replacing the old one in place) and deletes only `(recovery, pending)`. If it does not (a wrong code, or another tab's candidate), it changes nothing.

  Until the owner confirms, the old code still works and no working wrap exists for the new one, so neither a dump nor a
  backup ever carries an unconfirmed code. A lost or closed page loses nothing: the next session offers a new candidate,
  which replaces the pending row.
- **The code itself is never stored.** Only its digest while pending, and its wrap once confirmed.
- **Old backups keep their code.** A new code changes what future backups carry. An older backup still opens with the code
  that was current when it was made.
- **When the policy flips back to passwords.** The recovery wrap stays and still opens the key. The password wrap is
  checked, and re-made if stale, at the owner's next password sign-in.

### Backup

The portable backup is the output of `aidenhq-updater backup`. Its record carries the wraps inline, written once with the
rest of the record:

```
pre-upgrade.dump.release = { from, sha256, roles, key, wraps?: Wrap[] }
```

`backup` writes its own folder, `dumps/backup-<UTC time>/`, holding the three files under today's names. It builds it as
`backup-<UTC time>.partial/` and renames the folder into place only once all three files are written and verified; a
folder rename is atomic. Older `backup-*` folders are deleted only after that rename. A failure, a cancel or a crash
therefore leaves the previous backup whole, and the update's own pre-upgrade dump (`dumps/pre-upgrade.*`, the rollback
set, which never carries `wraps`) is never touched by `backup`. `restore` takes any such folder, as today.

`backup` runs in this order:

1. **Today's checks.** The release is settled and not failed, `master.key` is present, and the vault opens.
2. **Export or enrol, before anything on disk changes.** The updater runs a new one-shot entry of the kernel image,
   `aidenhq key-wraps --out <file>`. It uses the private channel that `aidenhq secret get` already uses (`wire.ts`): the
   answer goes to a root-only file on a folder the kernel mounts, never to stdout, because every container logs to the
   journal, and never in argv. The entry exports every valid wrap: the password wrap if its binding matches, and the
   current recovery wrap. With them it exports a change stamp: the `login` setting's revision, the credential row's
   `updatedAt` and each wrap row's `made_at`. Each export reads the policy, the owner's readiness, the credential and
   the wraps in one `repeatable read` transaction, so its values come from one snapshot. If the owner has none of the kind it needs, the entry asks for enrolment.
   - **A password owner with no valid password wrap.** The updater needs a controlling terminal. It reads the password
     with echo off, or with `--password-stdin` reads stdin raw to EOF, removing nothing, so a password holding any
     character the board accepts (a newline included) round-trips. Input is read as at most 4 bytes per character of Better Auth's maximum
     password length, decoded as UTF-8, then checked against that maximum in characters exactly as the board checks it. It pipes the password from memory into the one-shot entry's stdin, which is never logged; no file holds it.
     The entry checks the password against the
     owner's credential hash with Better Auth's verifier. It writes the wrap under the one rule above and exports. One
     attempt per run: a wrong password writes nothing, and `backup` stops with no dump made. A one-shot process cannot
     reach the running board's lockout counter, and the verb is root-only, so one attempt per run is the limit.
   - **An identity-provider owner with no recovery wrap.** `backup` stops before dumping and tells the owner to sign in
     to the board, which offers the recovery code through the confirmation flow above. The CLI never mints a code, so no
     code becomes current that the owner has not typed back.
3. **Dump.** The dump and roles are written into the partial folder.
4. **Export again.** The entry runs once more. If its wraps or its change stamp differ from step 2's (a password change,
   a code confirmation or a `login` switch landed while the dump ran, even one switched back), the partial folder is deleted and `backup` fails, saying to run it again.
   Nothing is published. So the wraps in the record are those of the dumped database: the backup opens with the
   credential the restored install also signs in with.
5. **Record and publish.** The record is written with the wraps in one whole write, then the folder is renamed into place and the parent `dumps/` folder is synced
   (`fsync`) before the older `backup-*` folders are deleted.

`master.key` is never copied into the dumps folder, and its value is never printed, logged or returned. The message names
the three files and says the backup opens with the owner's password, or with the recovery code. `backup` refuses until
first run has finished: the owner exists and is live (an enrolled authenticator or an admitted OIDC link, `userRow`'s
`live`), and no setup token is open. A backup taken earlier would restore an owner who still cannot sign in.

### Restore

`restore <folder>` must hold the data key before it stops a service or writes anything: the restored kernel needs it to open
the vault. It looks for the key in this order:

1. `master.key` in the folder. This covers pre-N19 backups, and anyone who kept the key. It is checked against the record's
   fingerprint, as today.
2. This host's own `master.key`, if its fingerprint equals the record's. This is the same install restoring its own backup,
   and it covers an owner who forgot the password but still has the host.
3. Otherwise the record's `wraps`, parsed as above. The updater asks once for the password or the recovery code, on the
   terminal or with `--password-stdin` (read raw to EOF, as in Backup). It tries each wrap with the shared module, and needs no database and no kernel.

If none of the three yields the fingerprinted key, `restore` refuses and changes nothing: no service is stopped, and no key,
roles, dump or files are written.

From there it is today's restore, unchanged:

- the same-release rule (the running release must equal the dump's);
- stop the services, restore the roles and the dump, write the data key whole to `master.key` (0640 root:kernel), clear the
  container files, start.

The restored database brings its own `core.key_wraps`, which match the restored owner and the same data key.

**A forgotten password.**

- On the same host: route 2.
- On a new host: the recovery code, if the owner has one, or a kept `master.key` (route 1).
- With none of these, the backup cannot be restored.

### Hosted installs

- **The server copy.** It is the Secret Manager secret (`aidenhq-u-<handle>-master-key`). The provisioner makes it, and it
  stays outside the platform's backup plan. Boot is unchanged.
- **Wraps.** They live in `core.key_wraps`, in Postgres, so the platform's backup of the `pg` claim carries them.
- **Platform restore.** It uses the Secret Manager key, as today.
- **Recovery code.** Hosted installs typically start with `oidc` on, so the owner is offered the code at the first OIDC
  session (above).
- **No `backup` verb on hosted.** The owner verbs (`verbs.ts` `ownerVerb`) run on a self-hosted server only. If a hosted
  export is added later, it uses the same `aidenhq key-wraps` entry and the same record, so it restores on a self-hosted
  install with the password.

### What N19c removes or rewrites

N19c edits these files. This lane does not:

- **The raw key the seed step returns.** It goes from `seedMasterKey`, `seedFiles` and the installer's dependency
  (`wire.ts`), and from the installer's display (`install.ts` `masterKeyLines`). Install no longer shows or names the key.
- **The key alert.** `host.ts` `masterKeyNote` and both of its call sites (`host.ts`, and `cutover.ts` `seedFiles`) are
  dropped: there is nothing for the owner to save.
- **`backup`'s message and `restore`'s usage text** (`verbs.ts`).
- **The restore guide** (`docs/operations/restore.md`). The backup becomes three files; restore asks for the password.
- **ADR 0029.** Its "show the key once / the key is all there is to keep safe" consequence is superseded by a short new ADR.

No Home card, no `show-key` verb and no download button (OD4b drops P73's master-key part). The recovery code's one-time
display is a step of the OIDC sign-in, not a Home card.

## Residual risks (accepted)

- **A stolen backup can be guessed offline.** The dump already holds the password hash. Now a correct guess also yields the
  data key, and with it every secret. scrypt at N=2^17 slows guessing. The password's minimum length is Better Auth's
  configured floor.
- **The data key never rotates.** An old backup, plus the password or recovery code that was current when it was made,
  still opens the live key. Rotating the key would mean re-sealing every row (the `key_version` column allows it later). It
  is out of scope.
- **A database read now carries the wraps.** Anyone who can read `core.key_wraps` can guess the owner's password offline
  against it. They can already do that against `auth.account`. Grants keep the table to the kernel's roles.
- **Lost password, lost host, no recovery code: the backup cannot be restored.** This is the owner's accepted trade
  ("nothing to save"). Root on a live host can still copy `master.key` by hand.
- **A password-only owner gets no recovery code.** The decision gives codes to identity-provider owners only.

## Pins for N19c

These are the plan's N19c pins, with this design's names:

1. The host reboots and opens the vault with no password.
2. A backup restores on a clean install with the password alone. An identity-provider owner's restores with the recovery
   code.
3. A wrong password or code is refused before anything changes on the host. Test this on a clean host whose own key has a
   different fingerprint.
4. Every `core.secrets` box is byte-identical before and after a password change, and the old password opens no stored wrap.
5. Neither the key bytes nor their base64 appear in the decoded dump contents, the record, captured logs (journal included)
   or any response. Search the decoded dump, not the compressed archive, for both forms and for `master.key`.
6. Crash cases:
   - a kill before `changePassword`'s commit keeps the old password and old wrap;
   - a kill after it leaves the new password and the new wrap, and a backup made then restores with the new password;
   - a password change, or a recovery-code confirmation, during `backup` makes it fail with nothing published and the
     previous backup folder intact;
   - a kill during `backup` leaves the previous backup folder intact;
   - a reset that commits while `changePassword` runs leaves no session of the owner alive, also for an owner who used
     OIDC before and switched back to passwords (a kept OIDC link keeps the account live after the reset).
7. Enrolment cases:
   - an unenrolled owner's first `backup` asks for the password, enrols, and restores on a clean host;
   - an identity-provider owner with no recovery wrap: `backup` stops and points to the board;
   - an unconfirmed recovery code opens nothing, and the old code keeps working until confirmation;
   - after a second confirmed code, exactly one current recovery wrap remains and it opens with the second code;
   - a wrong password there leaves the previous dump untouched;
   - an existing install enrols at the owner's next sign-in;
   - the setup-link completion after `aidenhq reset` re-wraps;
   - an existing OIDC owner is offered a code at the next OIDC session;
   - a pre-N19 backup still restores with its `master.key`.
8. A member reset leaves `core.key_wraps` unchanged.

**Safety fact:** the raw data key never appears in a backup, a log or a response.

## Review outcome

Codex Astra (high) reviewed this note in four rounds (`master-key-review.md`). The final round found no open important item.
What the review changed:

- **Password change.** The first draft staged the new wrap and settled it later by comparing hashes. That could lose the
  wrap for a committed password, and it misread a legacy rehash as a password change. It now commits in one transaction:
  the hash, the wrap, K5's revocation and the replacement session together. Nothing is staged.
- **Backup.** Enrolment runs before the dump. The wraps are exported again after the dump, and any change aborts the
  backup. Each backup is published as its own folder with an atomic rename, so a failed run keeps the previous backup.
- **Recovery code.** The board offers it at the first OIDC session. A shown code is kept only as a digest until the owner
  types it back, and the old code works until then. The CLI never mints one.
- **Exact formats.** The KDF input is NFKC like Better Auth's verifier, the code's decoding is fixed, and the record parser
  is bounded.
- **Restore.** A restore with no usable key refuses before any change. The draft's "partial restore without secrets" is
  gone.
- **Grants.** `aidenhq_app` holds the table.
- **N19c's removals.** They include the raw key the seed step returns, and both call sites of the key alert.

The review agreed that `master.key` stays the server copy and that a separate key-encryption key on the same disk would
protect nothing more. It challenged no owner decision.

After the final Astra round, the local Codex Sol review of the branch added the following. Each tightens a step above and
changes no decision.

- The enrolment password reaches the one-shot entry on stdin, never through a file.
- `--password-stdin` reads raw to EOF, so a password with a newline round-trips.
- Each export carries a change stamp read in one snapshot, so a `login` switch during the dump aborts the backup.
- `backup` waits for first run to finish.
