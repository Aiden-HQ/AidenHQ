# Codex Astra (high) review of the master-key design note (N19b)

Four rounds on `master-key.md`, model gpt-6.2-astra at high effort. Each round's text is as Codex wrote it; local paths are trimmed to repo paths.

# Round 1

### Verdict

Keep `master.key` as the server copy. Its 32 random bytes satisfy OD4b, and a second key with the same readers and storage boundary adds no protection against host or disk compromise. The envelope design, inline wraps and database-free restore are sound in principle. **Revise before building.** The password-change protocol can lose the only wrap for a committed password, and the backup sequence can publish credentials and wraps from different moments.

### Must-fix

1. **Commit the password hash and its wrap together.** Export can delete the staged row while the old hash is still current. If Better Auth then commits and the kernel dies, restart has nothing to promote. Conversely, a legacy sign-in rehash changes the hash without changing the password, so `replaces ≠ current` cannot identify which operation committed. Replace Stage/Settle with one rule: after K5 revocation commits, have Better Auth’s credential update persist the new wrap in the same database transaction, for example as a private field on the same credential row in the same `UPDATE`. Make legacy rehash and wrap replacement atomic too. For sign-in, setup and backup enrolment, write only against the exact hash verified. The existing per-email queue is process-local. [Password change](core/src/identity/index.ts:436) · [Legacy rehash](core/src/identity/index.ts:190)

2. **Publish one complete backup from one snapshot.** Today `host.dump()` replaces the previous files. Under the proposed order, a failed prompt can destroy the last portable backup. Even a successful first enrolment occurs too late for its wrap to be in the dump. Move owner checks and enrolment before dumping, obtain the record’s wraps from the same database snapshot as the dump, and publish all three verified files as one generation. Preserve the previous generation on cancellation, error or crash. Test a password change and a recovery-code rotation during backup. [Dump publication](core/src/updater/host.ts:1005) · [Record writer](core/src/updater/wire.ts:140)

3. **Enrol OIDC owners through an authenticated owner interaction.** Hosted installs can start with `login=oidc`, and existing owners may never toggle Settings. Add a first-admitted-OIDC-session path that directs an unenrolled owner to one-time code issuance. Use the committed login policy for OIDC eligibility. With `login=accounts` and no usable credential, report an account requiring repair because the OIDC callback is closed. Make code delivery retryable: show the candidate once, confirm possession before activating it, and keep any previous code active until confirmation. For CLI issuance, require a controlling terminal before minting and use a private channel between updater and kernel. Container stdout and stderr can reach journald. [OIDC admission](core/src/board/auth-routes.ts:118) · [Callback gate](core/src/board/auth-routes.ts:528) · [Existing private output path](core/src/updater/wire.ts:90)

4. **Specify the exact KDF inputs and restore parser.** The pinned Better Auth verifier normalizes passwords with NFKC. Use the same UTF-8 normalization for password wraps so an equivalent spelling accepted at login also restores. Preserve password whitespace, define stdin framing, and specify how grouped recovery codes decode. Before deriving anything, bound the record size and accept at most one wrap per kind with the exact v1 scrypt parameters, canonical base64, a 16-byte salt, a fresh 12-byte nonce and a 48-byte box including a full 16-byte GCM tag. The proposed scrypt cost is reasonable. [Pinned password implementation](bun cache: @better-auth/utils@0.5.1@@@1/dist/password.node.mjs:11) · [OWASP scrypt parameters](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#scrypt)

5. **Delete the promise of a keyless partial restore.** Specify that exhausting the key sources ends the command before services stop or roles, database or files change. The current kernel needs the key to open the restored vault. Test wrong-password refusal on a clean host whose local key has a different fingerprint. [Restore preflight](core/src/updater/verbs.ts:137) · [Vault decryption](core/src/modhost/vault.ts:76)

### Should-fix

- Correct the backup prompt’s lockout claim. The running board keeps failures in an in-memory map. A new one-shot process cannot charge that counter. For this root-only verb, specify one locally verified attempt per invocation and fail before publishing. [Attempt accounting](core/src/identity/index.ts:105)
- Give setup-link `finish` an explicit forced re-wrap that commits with token consumption. The proposed `ensurePasswordWrap` skips a valid wrap, which is the ordinary case after an authenticator reset. Keep the owner check and cascading deletion for abandoned first-run owners. [Setup-link replacement](core/src/board/firstrun.ts:30) · [Finish](core/src/board/firstrun.ts:198)
- Remove the raw-key return from `seedMasterKey`, `seedFiles` and the installer dependency. Include the separate cutover alert call site. Test for both raw bytes and canonical base64 in **decoded** dump contents, captured logs and responses. Searching the compressed archive alone misses leaks. [Seed return](core/src/updater/seed.ts:70) · [Installer wiring](core/src/updater/wire.ts:672) · [Cutover alert](core/src/updater/cutover.ts:454)

### Nits

Call the server copy *file-protected* or *Secret Manager-protected*. Reserve *wrapped* for the AEAD ciphertext. Describe the recovery code as *shown once and reusable for restore*. Rotation changes future backups, while an older backup still opens with its original code.
# Round 2

### Verdict

Revise before building. The hash and wrap now commit together, and restore requires a verified key before changing the host. Backup can still lose the last usable generation, and CLI enrolment can activate a recovery code the owner never received.

### Round-1 must-fix status

1. **Resolved.** The credential hash and password wrap commit together, including during legacy rehash. This closes the original crash window. [Password-wrap rule](docs/design/master-key.md:108)
2. **Open.** Enrolment now precedes the dump, but a rotation between export and `pg_dump` can leave the record requiring the old credential while the database contains the new one. Read both from one snapshot, stage and verify all three files, then atomically publish the generation while retaining the previous one. Change pin 6 to test the credential in the dumped snapshot. [Backup design](docs/design/master-key.md:196) · [File publication](core/src/updater/host.ts:1036)
3. **Open.** Board enrolment confirms possession, but the CLI marks the code current before printing it. A disconnect leaves future backups using an unseen code. The simplest fix is for `backup` to direct the owner to the existing Board confirmation flow and stop before dumping. [CLI enrolment](docs/design/master-key.md:193)
4. **Resolved.** The note specifies password normalization, whitespace, recovery-code decoding, fixed KDF parameters, and bounded wrap parsing. [Wrap format](docs/design/master-key.md:69)
5. **Resolved.** Exhausting all key sources stops restore before any service, database, or file change. Pin 3 covers a clean host with a different key. [Restore preflight](docs/design/master-key.md:205)

### New must-fix

- **Keep replacement-session creation inside the password-change transaction.** A reset can commit after the password change and before `auth.api.oidcSession` runs. That helper issues a session from the user ID alone, so the earlier request can recreate a session after revocation. Amend steps 1–4 to lock and recheck the verified credential hash and live calling session, revoke all sessions and K5 credentials, and create the replacement session in that transaction. Return its cookie after commit. [Proposed sequence](docs/design/master-key.md:126) · [Session issuer](core/src/identity/auth.ts:16)
- **Store only a digest of an unconfirmed recovery code.** A `pending` wrap is already a working ciphertext, and `pg_dump` includes it even when the release record omits it. At confirmation, match the exact pending digest under lock, derive the wrap from the submitted code, and replace the current wrap atomically. This also prevents one tab from confirming another tab’s candidate. [Confirmation flow](docs/design/master-key.md:153)

### Should-fix / nits

- Correct the repair instruction for `login=accounts` with no credential. `aidenhq reset` resets the authenticator, and its setup link asks for the existing password. Direct the operator to restore the OIDC configuration or use a supported credential-provisioning path. [Reset](core/src/lifecycle/links.ts:52) · [Setup-link password check](core/src/board/firstrun.ts:151)
- Run legacy rehash even when backup enrolment has already created a valid wrap. The sign-in rule’s “otherwise nothing” would leave that owner on Argon2id indefinitely. [Sign-in rule](docs/design/master-key.md:121)
# Round 3

### Verdict

Revise before building. Six of seven prior must-fixes are resolved. K5 session revocation remains open. Two further corrections affect ordinary password enrolment and recovery-code rotation.

### Must-fix status

- **R1.1 — Resolved.** The verified credential hash and its password wrap now commit together, including during legacy rehash.
- **R1.2 — Resolved.** Enrolment precedes the dump, a changed wrap aborts publication, and the previous complete backup survives a failed run.
- **R1.3 — Resolved.** The Board confirms possession before activating a code. An unenrolled OIDC owner running `backup` is directed there before dumping.
- **R1.4 — Resolved.** The note specifies credential encoding, fixed KDF parameters, bounded parsing and fingerprint verification.
- **R1.5 — Resolved.** Restore must obtain the fingerprinted key before stopping services or changing host state.
- **R2.1 — Open.** Authenticator reset preserves the password hash, and a retained OIDC link can keep the owner `live` after reset. Step 4 can therefore return a valid replacement cookie after K5 revoked the owner’s sessions. Amend steps 3–4 to create the replacement session in the same transaction as revocation, the new hash and the wrap. Return its cookie after commit. Pin this with an owner who previously used OIDC and switched back to passwords. [Design step 4](docs/design/master-key.md:135) · [Reset](core/src/identity/index.ts:262) · [Account liveness](core/src/identity/index.ts:58)
- **R2.2 — Resolved.** A pending row contains only a digest. Confirmation checks the submitted candidate against that digest under lock before activating its wrap.

### New must-fix

- **Grant the Board identity transaction access to `core.key_wraps`.** The note names `lifecycle` and `owner`, but Board identity runs as `aidenhq_app`. Following the grants literally would fail the first owner signup when it writes the wrap. Replace the grants sentence with “Grant `SELECT`, `INSERT`, `UPDATE` and `DELETE` on `core.key_wraps` to the kernel runtime role `aidenhq_app`. Retain database-owner access for maintenance. Grant no access to module or hosted-app logins.” [Proposed grants](docs/design/master-key.md:104) · [Board identity store](core/src/runtime/index.ts:210) · [Runtime SQL role](core/src/store/index.ts:79)
- **Replace the current recovery wrap in place.** Confirmation says to write the new current row and then delete the old current row. Both have the same primary key. A plain insert fails on every rotation, and deleting by that key after an upsert removes the replacement. Change step 3 to “After the digest matches under lock, upsert `(recovery, current)` with the new wrap and delete only `(recovery, pending)` in the same transaction.” Pin a second confirmed code and verify that exactly one current recovery wrap remains and opens with the second code. [Table key](docs/design/master-key.md:91) · [Confirmation step](docs/design/master-key.md:162)

### Should-fix / nits

- Hash the decoded 20 recovery-code bytes for `pending_digest` so confirmation accepts the same case and grouping as restore.
- Specify `fsync` on the parent `dumps/` directory after the publication rename and before pruning the previous generation.
- Add the missing table-cell separator after “after admission” in the password sign-in row. [Sign-in row](docs/design/master-key.md:122)
# Round 4

### Verdict

Ready to implement.

### Status

- **R2.1 — Resolved.** The password-change transaction creates the replacement session alongside K5 revocation. After commit, the server only signs and returns its cookie. [Password-change steps](docs/design/master-key.md:132)
- **Grants — Resolved.** `aidenhq_app` receives `SELECT`, `INSERT`, `UPDATE` and `DELETE` on `core.key_wraps`. [Grants](docs/design/master-key.md:104)
- **Recovery upsert — Resolved.** Confirmation upserts the current wrap and deletes only the pending row in the same transaction. [Confirmation step](docs/design/master-key.md:165)

### New must-fix

None found in the diff.

### Nits

None.