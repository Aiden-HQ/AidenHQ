# ADR 0043: Release metadata is Sigstore-signed; the updater verifies it offline

Status: accepted (2026-12-21).

## Context

The updater trusted TLS to raw.githubusercontent.com: whoever could write the distro's `main` (or the path to GitHub) chose
the release every host installs as root. The manifest pins binaries and images, so signing the manifest covers everything below it.

## Decision

- The distro's `sign-core.yml` (reusable, GitHub OIDC, `id-token: write`) signs `core/stable.json` and each
  `core/releases/<name>.json` with Sigstore keyless signing and commits `<file>.sigstore.json` beside the file (release-core's
  cut, graduate-core's promotion, and a re-runnable backfill). The bundle is a DSSE envelope over an in-toto statement: subject =
  the file's name and sha256, predicate = `{text}`, the file's exact text.
- The updater fetches only the bundle, verifies it with `@sigstore/verify` against an embedded `sigstore-trusted-root.json`
  (no TUF fetch at run time, no network), requires the Rekor entry, the issuer `https://token.actions.githubusercontent.com` and the
  SAN `.../aidenhq-distro/.github/workflows/sign-core.yml@refs/(heads/main|tags/core-*)`, checks the subject name and digest, and
  parses the file from the verified predicate. Verification sits in `github()`, the only production `ReleaseSource`, so no path
  reads distro metadata unverified (`installedUpdater` included). Missing bundle, bad signature or wrong identity is `Refused`;
  there is no unsigned fallback and no override. A network error stays a retry.
- `--build <sha>` dev manifests are made locally under the owner's authority and are unchanged; base-release reads verify.
- Only the verifier (`@sigstore/verify`, `@sigstore/bundle`, `@sigstore/protobuf-specs`) is a dependency of the updater; the
  workflow signs with `sigstore` pinned in `.github/core`.

## Consequences

- Accepted: signatures prove origin, not recency; an attacker who controls the path to GitHub can serve an old signed channel
  and hide a newer release (a freeze). Version comparison blocks downgrades, and the overdue and health telemetry shows a host
  that stops advancing.
- The embedded root goes stale if Sigstore rotates its Fulcio or Rekor keys: a release-time chore refreshes
  `sigstore-trusted-root.json` from the TUF `trusted_root.json`; the self-update path is itself verified with the old root, so
  refresh before a rotation takes effect.
- `core/install.sh` (POSIX sh) cannot verify: a first install keeps TLS plus the pins, and the installed updater verifies
  everything after. Old updaters ignore bundles; bundles are backfilled for every listed and retained release so restore-by-reinstall
  verifies.
- Out of scope: signing images or binaries separately, installer verification, SLSA attestations.
