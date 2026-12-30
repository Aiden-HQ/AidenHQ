# Supply chain

The rule is `[R:safety.supply-chain]`; the working detail:

Pin everything: lockfiles, images by digest (`name:tag@sha256:…`, the tag kept for reading), GitHub Actions by commit
SHA with the tag in a comment, apt packages from vendor repos as `name=version` (held), `npm i -g name@1.2.3`,
`pip install name==1.2.3`, downloads by checksum, never `curl … | sh`. Pick a version with
`node core/modules/ci/template/.github/supply-chain/best-version.ts <npm|pypi|docker|github-action|github-release|apt|apt-gvisor> <name>`: the
newest one 7+ days old (or the security fix, below), with the digest or SHA to pin.
Dependabot waits 7 days before proposing a version. CI (`core/modules/ci/template/.github/supply-chain/npm-age.ts` and `pins.ts`) fails anything
unpinned, and any lockfile entry, image, action, apt or global package a change adds or alters that is under 7 days old.
Images are dated by the registry's own record (Docker Hub's push time, ghcr.io's GitHub Packages publish time), never by
the image's `created` field, which its author sets; a pin no record dates (a Debian package, an image with no push record) is a printed warning, not a failure. A security
fix is the one exception: add `{ecosystem, package, version, advisory, reason}` to `.github/supply-chain-exceptions.yaml`
in the PR that needs it (CI reads it from the head); for npm, CI checks the advisory patches that version; code review is
the approval. An owner-approved entry (`owner: approved, expires: YYYY-MM-DD`, exact version, expiring within 14 days, no
advisory) is for when waiting would block a release of code already running elsewhere in the product, and a person approves it. CI also scans new commits for secrets (gitleaks); fake values in tests go in `.gitleaks.toml` by exact
value.

A fix that needs a **new registry, URL or git source** (a vendor's apt repository, say, because the distro's package is too
old) is the owner's call. A base image from Docker Hub's official-images repository (`library/<name>`) is the default
registry and not a new source, however that repository is named: as the bare `<name>`, as `docker.io/library/<name>` (or
another host under `docker.io`), or from the pull-through mirror `mirror.gcr.io/library/<name>` (Google's cache of that
same repository, served at the same digest). It needs no record in `.github/supply-chain-source-exceptions.yaml`, and it is a
pin only at a version and digest, as any image is. A record is for a package moved to some other vendor's registry, URL
or apt/git source: any other host is that other vendor's registry whatever it calls itself and whatever image it serves
under that name, and the same repository copied onto such a host is still a new source. When they approve one for one package and one source, record it in
`.github/supply-chain-source-exceptions.yaml`, in the same flow style, in a PR of its own:
`- { ecosystem: apt, package: gh, from: "Debian sid main", to: "https://cli.github.com/packages stable main", version: 2.104.0, approved_by: owner, reference: "where the owner said so", reason: "CVE-…" }`.
Who approves a change to the exception files is the merge rule's (`core/modules/github/src/merge-rule.ts`), decided from the
PR's head. A person (a non-bot writer) approves, on the current head, any change to
`.github/supply-chain-source-exceptions.yaml`, and an added or changed line of `.github/supply-chain-exceptions.yaml` that is
not an entry naming an advisory (a CVE, GHSA, GO or DSA id, with no `owner` or `source` key); the App's approval never stands
in. An advisory entry merges on green checks and a code review that covered it: the file, at the head the PR's newest posted
mandatory review covered (whole or in part), already had that line. A person approves an entry added or changed since (push
reviews used up, a tier reviewed only on opening), one on a PR no such review covered, and any entry when the file can't be
read. Removing entries needs no one. Where a person must
approve a fleet PR Ship holds, Ship tells the owner once per head, with a link, if it still waits after 15 minutes. A change to the source file must also go
alone: the merge rule refuses it bundled with any other path, so no PR can record or edit its own approval. CI's `pins.ts` reads the source file from the base commit: a new or changed apt
pin from a third-party repository must already have a matching record there (`ecosystem: apt`, the same `package`, `to` the
exact `<url> <suite> <component>`, and `approved_by: owner`), and a record added in the same PR does not count. The record
approves that one package and source, nothing else.

**Weekly report.** `node scripts/lint/deps-advisory.ts` (advisory, never fails) lists known vulnerabilities (OSV) in every
Bun lockfile and each pin whose newest release at least 7 days old differs, for Dockerfiles, shell scripts, PyPI `==` pins and
Go modules: the list a weekly Security Watch task works from. `bun run lint` fails when two files name different Bun versions
(`ops/lib/bun.sh` is the one source; the app CI template carries a synced copy), when a Bun lockfile has no Dependabot entry, or when
`setup-node`, `create-github-app-token` or `node-version` differ between workflows. A security exception that no other file
uses, or an expired owner approval, fails `core/modules/ci/template/test/supply-chain.test.ts`: delete it.
