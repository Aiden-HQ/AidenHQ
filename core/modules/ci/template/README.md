# App CI template

Every app repo's CI comes from `.github/` here: the workflow on the self-hosted runners (tests, secret scan, image scan) and
the supply-chain checks (canonical here, in `.github/supply-chain/`; the product's own CI runs these copies).

**Runner rule.** Every job in an app repo runs on `[self-hosted, aidenhq]`; never add a GitHub-hosted runner (`ubuntu-latest`) to a private
app repo, which is on the free-minute limit. A job that seems to need Docker is rewritten to run without it (the template's
`image-scan` no-build scan is the model) rather than moved to a hosted runner.

An `apt install pkg=version` needs a line above it saying where the pin is dated from: `# apt-source: debian bookworm` (the
distro's own pockets) or `# apt-source: https://repo.example/apt stable main` (a repository: url, suite, component); `pins.ts` fails
without one and prints the line to add.

Apps start from the apps platform's starter (`modules/apps-platform/starter/`).

## Updating an app repo from the old template

The template no longer runs a `code-review` job: the code review module reviews the fleet org's repos (and any repo
`settings.code_review` lists) and writes the `aidenhq/review` status the merge gate reads. An app repo that required the old
Actions check blocks on a check that will never report once it takes this template, so change its ruleset in the same pass:
remove the required `code-review` check and, if the module reviews the repo, add `aidenhq/review` in its place. A repo outside
the fleet org that isn't in `settings.code_review` gets no module review: list it there (or keep its own review job) before you
remove the required check, or its merges lose the review they had.

## Updating image-scan.ts in an app repo

`image-scan.ts` refuses a waiver without an expiry: every entry in `.github/image-scan-accepted.yaml` needs `expires: <YYYY-MM-DD>` at most 30 days out, and `.github/image-scan-exceptions.yaml` holds path rows only (a `vulnerability:` row is refused). In the same change that updates the scanner, date or drop each undated accepted entry, and move each `vulnerability:` row into the accepted file as a digest-scoped, dated entry.
