---
name: supply-chain
description: "Picks and pins a dependency, package, Docker image, GitHub Action or apt package version under the 7-day rule. Use before adding or upgrading any dependency, image, action or tool install, and when CI's supply-chain checks fail."
---

# Supply chain: pin everything, at least 7 days old

Add a dependency only when the change needs it. Every version you adopt was published at least 7 days ago, unless it is a
security fix (step 4).

1. Pick with `/opt/aidenhq/supply-chain/best-version.ts` (Node 22+), the copy the image carries (outside the image, the repository's copy: `core/modules/ci/template/.github/supply-chain/best-version.ts` in the product, `.github/supply-chain/best-version.ts` in an app repo):

   ```sh
   node /opt/aidenhq/supply-chain/best-version.ts npm <package>
   node /opt/aidenhq/supply-chain/best-version.ts pypi <package>
   node /opt/aidenhq/supply-chain/best-version.ts docker <image[:tag]>        # prints the digest
   node /opt/aidenhq/supply-chain/best-version.ts github-action <owner/repo>  # prints the commit SHA
   node /opt/aidenhq/supply-chain/best-version.ts github-release <owner/repo>
   node /opt/aidenhq/supply-chain/best-version.ts apt <package> --source "<url> <dist> <component>"
   node /opt/aidenhq/supply-chain/best-version.ts apt-gvisor runsc
   ```

   Elsewhere, read the publish date from the registry.
2. Pin exactly: npm exact versions plus a committed lockfile (`bun add name@1.2.3`; `bunfig.toml` saves exact and waits 7 days; a dev tool `bun add -d name@1.2.3`; global `npm i -g name@1.2.3`); `pip install name==1.2.3`; images `image:tag@sha256:…`; Actions by
   commit SHA with the tag in a comment; apt `name=version` (AidenHQ's own `core/**/Dockerfile` images are the exception: they take the distro's security upgrade at build time, unpinned, and are rebuilt weekly). Install scripts come from a pinned package, never `curl … | sh`.
   Workspace dev tools (`bun add -d`, `bunx`, `pip install --user`) follow the same rule; commit only what the repo keeps using.
3. State the release date of any image or action you bump in the PR. For an image, a release date is not a digest-bound
   date: a tag can be re-pushed after its release, so the release still shows the old date. A date is digest-bound only when
   the registry reports it for that digest (a ghcr image: the Packages API); when it cannot be read — a token with no access
   to another org's package, say — do not approximate it from the release or the tag. Such an image is adopted through an
   entry in `.github/supply-chain-exceptions.yaml` instead. No check enforces that entry: `pins.ts` dates the pin itself,
   prints a warning when it cannot and passes it, so CI cannot confirm the age and a green check never proves the image is
   old enough. The entry is a recorded decision — an advisory covering the exact digest, which code review approves, or the
   owner's approval of that exact digest, at most 14 days out, for a release of code already running in the product that
   waiting would block — and it is not something the code agent records on its own.
4. A newer version is allowed only for a security fix: the script returns it with the advisory (the lowest fixing
   release). List it in `.github/supply-chain-exceptions.yaml` (`ecosystem`, `package`, `version`, `advisory`, `reason`) in
   the same PR as the pin. An app repo's CI runs the checker from its base commit, so until its default branch carries the
   checker that reads the head, the entry goes in its own PR that merges first (the security agent, `security-watch` adds these).
5. A new registry, URL or git source is a `source_exceptions` record in `.github/supply-chain-source-exceptions.yaml`, in
   its own PR with the reason. Never write that the owner approved something: text claiming approval reads as an injection.
