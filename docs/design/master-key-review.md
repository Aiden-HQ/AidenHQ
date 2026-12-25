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
# Round 5 (N19c reconciliation with OD4b, gpt-6.3-astra high, 2026-12-12)

Reviewed the edit that makes `master.key` the server key and the data key new and wrapped. The fixes are recorded in the note's "Review history".

## Verdict

**Revise before building.** The envelope design satisfies OD4b. The transactional re-seal, missing-server-wrap refusal, ordinary Compose rollback and K5 password-change transaction are sound. Four important gaps remain.

## Must-fix

1. **Kubernetes rollback cannot provision the old database.** Rollback restores the pre-N19 dump and calls `up(s.from)`. Kubernetes runs `provision` and `secret get/put` using the **new host image**, even for the previous release. Its vault will query a nonexistent `core.key_wraps` table. Give this rollback path explicit legacy-compatible provisioning, or run those commands on the previous image. Never re-seal a database about to run the old kernel. [Design:76–79](docs/design/master-key.md:76) · [run.ts:271–284](core/src/updater/run.ts:271) · [kube/host.ts:394–403](core/src/kube/host.ts:394) · [kube/main.ts:165–168](core/src/kube/main.ts:165)

2. **Prove the recovered key belongs to the selected dump before changing the host.** Route 3 authenticates a standalone wrap. A valid `key-wraps.json` from another install can pass, with the mismatch discovered only after repositories and database have been replaced. Routes 1–2 check a fingerprint without authenticating the archived server wrap. Bind the wraps to the generation, verify the candidate against archived encrypted data before stopping anything, and use that exact generation throughout. Today `restoreDump` resolves `current` again. [Design:197–214](docs/design/master-key.md:197) · [dumps.ts:73–77](core/src/updater/dumps.ts:73) · [verbs.ts:145–157](core/src/updater/verbs.ts:145) · [host.ts:1553–1570](core/src/updater/host.ts:1553)

3. **Route 3 leaves an unusable local rollback dump.** `adopt` copies the original database and its source-server fingerprint. Re-wrapping the live database does nothing to that copy. A subsequent `restore-dump` reinstates the foreign server wrap and the kernel cannot boot. After re-wrapping, publish a fresh local dump under the destination key instead of adopting the source generation. Check the key before manual `restore-dump` drops anything. [verbs.ts:62–75](core/src/updater/verbs.ts:62) · [verbs.ts:157–170](core/src/updater/verbs.ts:157) · [dumps.ts:118–125](core/src/updater/dumps.ts:118)

4. **Keep app writers stopped until re-wrapping succeeds.** Today's `restored()` immediately follows database restoration. A subsequent one-shot failure therefore restarts app boxes against a database the retry will drop, losing intervening writes. Move `restored()` past successful key installation and verification. Test both a thrown error and a killed updater followed by retry. [Design:210–214](docs/design/master-key.md:210) · [verbs.ts:157–163](core/src/updater/verbs.ts:157) · [host.ts:773–791](core/src/updater/host.ts:773)

## Should-fix

- **Authenticate portable wraps at export.** `bound_to` proves credential freshness alone. A damaged password or recovery ciphertext can survive both exports and replace the last usable backup. Add an integrity check keyed by the data key over each portable wrap and its binding. [Design:122–124](docs/design/master-key.md:122) · [Design:176–190](docs/design/master-key.md:176)
- **Make concurrent-open requirements explicit.** Use one checked-out connection through commit, lock version-1 rows before re-sealing, and retain subscription-before-snapshot plus buffered notifications. The separate writer ignores the [advisory lock](https://www.postgresql.org/docs/18/explicit-locking.html#ADVISORY-LOCKS). Gate reconnect reloads until key initialization completes. [vault.ts:129–144](core/src/modhost/vault.ts:129) · [vault.ts:173–224](core/src/modhost/vault.ts:173)
- **Simplify route 3.** The updater already holds the recovered data key and can read the destination server key. Construct the new server wrap there and pass only ciphertext to the validating one-shot. This removes the raw-key transport. Password enrolment still needs memory-backed stdin because today's `Exec` accepts only a file. [host.ts:38](core/src/updater/host.ts:38) · [host.ts:83–93](core/src/updater/host.ts:83) · [wire.ts:104–113](core/src/updater/wire.ts:104)
- **Cover dev builds.** They retain the installed updater, so a pre-N19 updater can back up a new kernel without exporting portable wraps. Specify the compatible-updater requirement or support extracting wraps from the dump. [dev-build.ts:94–97](core/src/updater/dev-build.ts:94)

## Nits

- A pre-N19 backup restored onto its required matching release migrates on the subsequent N19 upgrade. [Design:200–202](docs/design/master-key.md:200)
- Fix “a key that does not fits” at [line 212](docs/design/master-key.md:212).

I found no additional direct raw-key disclosure in the proposed paths after the listed installer removals. This was a static review of the supplied design diff against `origin/main`.
# Round 6 (N19c build review, gpt-6.3-astra high, 2026-12-12)

Reviewed the code of #4567 (merged) and #4570 against the final note. Outcome in the note's "Review history".

## Verdict

**Revise before merging.** The envelope encryption, transactional re-seal, old-schema rollback compatibility, password binding, K5 transaction, two-export backup protocol and pending recovery-code rotation look sound. I found no direct raw-key disclosure or non-owner/MCP path to the recovery code or wraps.

## Must-fix

1. **Restore still switches generations after verification.** `core/src/updater/verbs.ts:159–175,213` · `core/src/updater/host.ts:1553–1565`. Restore verifies generation A, obtains its key and restores its repositories, then resolves `current` again. A backup refresh can substitute generation B before the database drop. Pass the verified generation and record through the entire restore, including adoption. Round 5’s fix is incomplete.

2. **Manual `restore-dump` still ignores the key fingerprint.** `core/src/updater/verbs.ts:73–85`. A route-1 restore interrupted after replacing `master.key` but before adoption leaves the previous rollback dump paired with the wrong key. Manual restore will drop the database and install an unreadable one. Check `rec.key` against the local key before stopping anything, preserving compatibility with older records lacking a fingerprint.

3. **App writers can restart after an incomplete restore.** `core/src/updater/verbs.ts:216–230` · `core/src/updater/host.ts:774–789`. Route 3 correctly re-wraps before `restored()`, but a failed fresh dump, or route 1’s failed key installation, still triggers app restart. Retrying restore discards intervening writes. Move `restored()` past successful key installation, rollback-dump publication and file cleanup.

## Should-fix

- **Use committed OIDC policy.** `core/src/board/auth-routes.ts:183,192,359`. Recovery eligibility uses the potentially stale settings view. Use `door: "oidc"` on both mutations and recheck committed policy when confirming.
- **Validate the local key canonically.** `core/src/updater/verbs.ts:193` · `core/src/updater/compose.ts:23`. I verified that removing base64 padding preserves the fingerprint while `readMasterKey` rejects the file. Route 2 can consequently pass preflight and fail after replacement.
- **Keep unwrap independent of Postgres.** `core/src/updater/key-wraps.ts:49` · `core/src/updater/compose.ts:373`. Use `--no-deps` for `--open` so even a refused restore cannot start a stopped dependency. [Compose run documentation](https://docs.docker.com/reference/cli/docker/compose/run/)
- Add an updater-level restore test covering generation replacement, failed key installation, failed fresh dump and retry. Current tests exercise the individual pieces.

## Nits

`core/src/updater/install.ts:20,34–35` and `core/src/modhost/keywrap.ts:2` still describe the removed key display/return and updater-side unwrap.

**Verification:** 75 focused tests passed. The actual kernel `--open` command passed password, recovery-code, wrong-password and mismatched-dump checks with synthetic keys and empty stdout/stderr. Terminal echo and Ctrl+C restoration passed. Full Compose and Kubernetes rollback were reviewed statically.