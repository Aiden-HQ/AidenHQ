# Release updates: installs from a release update themselves

This is the legacy line. The new core's releases: [core-releases.md](core-releases.md).

An install from the public installer (get.aidenhq.ai) runs a release: `instance.yaml` pins `release: { name, source, sha }`
from the distro repo (`Aiden-HQ/aidenhq-distro`), `product:` is that release's kernel (the official modules are its
`modules/`, the default set its `modules/marketplace.json` bundle), and apply pulls the release's prebuilt images by digest.
The owner can also move the install to a verified commit on main now (below, "A main commit") and stay on releases.
Owners of these installs get each graduated release without doing anything and stay in charge: auto-updates on by default, off
in Settings, and "Update now" for the impatient. The kernel finds and files a release; `kernel.apply` does the rest. The code
is `kernel/src/updates.ts`.

## How it works

- **Who updates.** Only an instance whose `instance.yaml` has `release:` sourced from `github: Aiden-HQ/aidenhq-distro`. An
  instance that pins `product:` by hand follows the release train instead.
- **The setting.** `settings.auto_update` (kernel setting, `on` / `off`, unset = on). `ops/setup.sh` writes `on` for release
  installs. Turning it back on is the owner's tap (`auto-update` in `kernel/src/apply-tier.ts`).
- **Graduated releases only.** The distro publishes each cut as a GitHub pre-release; it graduates (published, not a
  pre-release) after a fresh test instance installed the last graduated release, upgraded with this updater and passed its smoke
  checks (the distro's `graduate.yml`). Discovery reads the distro's Releases API (unauthenticated, every page) and considers
  only graduated tags; `verify` checks again (`releases/tags/<name>`), so a pre-release is never offered or told to the owner.
  An API error is the network's: retried, never a refusal.
- **The candidate exception** (graduation's test instance). `AIDENHQ_UPDATE_CANDIDATE=<release> node kernel/src/updates.ts check
  <release> <by>`, run from the host's own shell, adds that one tag to the graduated ones and may prepare it while it is still a
  pre-release (or the hop it needs first, below); every other check stays. The prepared release carries a `candidate` mark (its distro commit) in `data/updates/state.json`, and
  `verify` accepts the pre-release only while the state's ready or filed release is that name and commit. The variable is read
  by that CLI run alone (the kernel's hourly check strips it) and is no `instance.yaml` setting; no agent's container or
  computer mounts `data/updates`. Every read-modify-write of `state.json` holds `data/updates/state.lock` (a dead holder's lock
  is taken over).
- **The check** (`node kernel/src/updates.ts check`, a child process the kernel runs hourly and at once on Update now) lists the
  distro's release tags (`git ls-remote` over https) newer than the one followed that are graduated and takes the newest that
  passes verification. A refused one is told to the owner once and the next older is tried; a network error waits for the next
  check, silently. The result goes to `data/updates/state.json` and a display copy at `~/.local/state/aidenhq/board/updates.json`
  (the board's read-only mount).
- **Checkpoints.** A kernel's `kernel/checkpoint.json` names the oldest release it upgrades from (`{}`: none). `verify` reads it
  first, git only: when the product this host runs (its newest good generation) doesn't descend from the checkpoint's kernel, the
  release is skipped quietly and the check takes the next older one, so it lands on the newest release this host can reach (any
  release from the checkpoint on still converts the data it needs). The next check goes on from there: the same night while the
  window lasts. An Update now (or graduation's candidate run) for a release that needs a hop prepares the hop; with auto-updates
  off the owner presses Update now again for the next one. A main commit past this host's checkpoint is refused. A failed hop
  blocks every newer release, so the night retries it once per newest release that needs it, only after a failure on record
  (never after the owner's rollback): the hop when it never landed, else a re-apply of its landed pin. Compile refuses to run
  when the host's newest good generation or the data's `applied-product` (a restored backup brings its own back) is older
  than the checkpoint; the planner's preflight sees the same, and the installer's pin move refuses first, so no path starts
  code on data it no longer reads. A hosted kernel image has no git history, so compile can't answer there: the hosted
  platform rolls releases out in order. The rule for moving the checkpoint
  is `[R:delivery.checkpoints]`.
- **The move to the new core.** The check first looks for a graduated core release (`core/releases/<name>.json` on the distro's
  main, graduated when the distro's `core/stable.json` names it as `newest` or one of its `stops`) whose manifest's `legacy` is the product this host runs (`data/applied-product`, which the importer reads too). While one
  exists no legacy release is taken: it is the release on offer, announced once, and it goes at night with auto-updates on or on
  Update now, by writing `~/.config/aidenhq-cutover.request`. Root's `aidenhq-cutover.path` (installed by `ops/vm/setup.sh`, so the
  host-setup trigger installs it on the first good apply that carries it) runs `ops/vm/cutover-run.sh`: it reads only the release
  name from the request, fetches that release's updater binary, checks its sha256 against the manifest and its selftest, then
  runs `aidenhq-updater cutover`, which verifies the release, freezes, imports, verifies and reopens on the new core, or rolls back
  to legacy. The outcome goes to `/var/lib/aidenhq-cutover/result.json`; a stop is told to the owner once and the night won't ask
  again (Update now does). A good move removes the trigger. A host without the host-setup trigger (installed before 2026-12-03 and
  never set up again) is told the one root command that installs it. `AIDENHQ_CUTOVER_CANDIDATE=<core release>` on the host's own
  check takes that pre-release (a rehearsal); the state marks it for the kernel's later checks.
- **Release names** are the cut date, `2026.11.18`; a second cut that day is `2026.11.18.1`. The bridge keeps its plain name: it
  is the first graduated release whose kernel reads both formats, and only once it is GitHub's latest does the distro name
  releases with a `v` (`v2026.12.20`), a tag no updater before the bridge lists. Those installs stop at the newest plain
  release, the bridge or a plain cut after it, whose updater carries on to the `v` releases. Every `v` name orders after
  every plain one; within a format they compare part by part as numbers (`compareRelease`, `scripts/compiler/release.ts`).
- **When it is filed.** The owner asked (Update now), or auto-updates are on and it is 02:00-05:00 in `settings.timezone`
  (`NIGHT`) and nothing failed here — except that a release refused only at the image pull, with nothing stopped or switched,
  is re-filed at night after an 18-hour backoff, up to `NIGHT_RETRIES` (3) nights after the first failure. Any other failure,
  and one past the cap, waits for Update now. The updater enforces the same backoff and cap on the start request, so a kernel
  from before this rule cannot re-file it hourly; Update now is never gated.
- **Preparing it.** The kernel commit is put on the product checkout's `origin/main`, where the planner reads the product move;
  one commit moving `product:` and `release.{name,sha}` is made on the instance repo's branch `release/<name>`, built on its main.
- **Filing it.** The kernel files a task of its own for the platform engineer, quiet (the backlog: no agent works on it, and its
  assignment wakes nobody), and a `kernel.apply` of it (`writes.fileKernel` with UPDATER: requester kind `kernel`, which no
  token yields). The planner tiers it like any apply. Only the updater's own filing, while auto-updates are on, whose head is
  exactly the pin its own verification writes for
  this base (`verify`: tag on the distro's main, newer than the current release, the tested stamp, the kernel descending), is the
  AI reviewer's (Tier 1: the owner's standing authority). Every other release move is an ordinary apply: Tier 1, the owner's
  below full autonomy (the autonomy cap) and the AI reviewer's at full autonomy. The autonomy cap limits what agents do, so they don't hold a write the kernel itself requests: with
  `auto_update` on, a verified release installs on the reviewer's yes with no owner approval (owner, 2026-11-18). The code host
  that owns the instance repo lands it and the kernel's apply executor runs `ops/apply-config.sh` once.
- **The outcome.** The kernel follows the record: done is installed; anything else (a rejected card, a failed apply) is failed
  with its reason, and the night never files that release again — except one that failed only at the image pull, which is retried
  as above (Update now does, while it is still newer). A failed apply leaves
  its pin landed, as any apply does: apply's own health check has put the host back on the last good generation. The page
  reports the release this host is **running**, read from the newest `good` apply generation (its product commit), apart from
  the pin the instance checkout follows; when they differ — a failed apply or a rollback — it shows both.
- **Telling the owner.** Each event (available, installed, failed, refused, an Update now that couldn't start) is a line in the
  state file; the kernel sends each once through the owner channels' line (kernel.db `update_notices`).
- **Update now.** Settings > Updates links to the kernel's `/updates` page (admin listener, signed-in admin, CSRF); its button
  files the release now. When the pin on main is not what this host runs, the page offers **Re-apply**: the updater files the
  pin as a `kernel.apply` again (an empty commit on the instance's main, since the pin itself is already there) and apply
  reinstalls that generation instead of short-circuiting as already applied. `--force` stays the owner's shell-only path.
- **A main commit** (the owner MCP's `update { to: "main" | <sha> }`, for an owner waiting on a fix that just merged). The
  board posts it to the kernel's `/v1/owner/update` with the MCP bearer (beside `/v1/owner/decide`; who is the bearer's
  account). The kernel checks it at once in a child (`node kernel/src/updates.ts main <to>`, `verifyMain`) and answers with
  the reason when it refuses: `main` is the kernel repo's head (`git ls-remote`); the commit is on the kernel repo's main,
  descends from the running `product:` and isn't it — or is the pin already on main while this host is not running it, which
  re-applies that pin; its `ci-required` check run (GitHub Actions', the newest by start)
  completed with success on exactly that commit, as the distro's release.yml requires of a release's kernel (still running,
  failed and missing each say so; `ciRefusal` in release.ts is the one judge); and the pinned instance resolves (release.ts). Then it is asked for as Update now asks for
  a release: the check verifies it again on the instance's main, puts it on the product checkout's origin main, commits
  `product: <sha>` with `release:` unchanged on `update/main-<sha12>`, and the kernel files, follows and reports it with the
  same notices. It is reviewed as any forward product move (Tier 1, with the module authority diff on the card):
  `release:` doesn't move. With `product:` after the release's kernel, release.ts resolves the release only while that
  commit's CI is green (checked again on every apply) and with no images, so
  apply builds every image from the checkout. The install still follows its release: a newer release whose kernel is behind
  the running product is skipped without a notice, and the next one whose kernel descends from it installs as usual.
  Leaving releases for good is the hand-pinned mode: [docs/operations/hand-pinned.md](../operations/hand-pinned.md).
- **Upgrading by hand.** Run the installer again (`curl -fsSL https://get.aidenhq.ai | sh`). It verifies the new release, refuses
  an older one, and the new kernel's `ops/setup.sh` moves the pin (`node kernel/src/updates.ts pin`) before its apply. That is
  setup's bootstrap and the recovery when the updater is broken, not a runtime path.

## Security model

Hard gates, from day one (no observe mode):

- **Fixed source.** The distro and kernel repositories are constants (`Aiden-HQ/...` on github.com, https only). The release file
  can't redirect them: a `kernel_repo` other than the official one, or an image outside `ghcr.io/aiden-hq/`, is refused.
- **Verified before anything runs.** The tag's commit is on the distro's `main`; the release file resolves against the instance
  it would pin (`scripts/compiler/release.ts`: 40-char shas, image digests, `product:` = kernel, or after it on the official
  kernel repository's main with `ci-required` green on that commit, then with no prebuilt images); the kernel commit is on the
  repository's `main` (GitHub serves fork and PR commits through the upstream URL, so a sha alone proves nothing). Apply reads
  the file again at the pinned distro sha and checks out exactly those shas; images are pulled by digest.
- **Graduated.** Published and not a pre-release, in discovery and in `verify`, except the host's candidate.
- **No downgrade.** The release name must be newer than the one followed, and the kernel commit must descend from the running
  one. The installer's rerun refuses an older release too.
- **The tested stamp.** The published asset `<release>.json` must equal the file at the tag except for `tested`, and
  `tested.ci_run` must be a successful `release.yml` run of exactly the tag's commit, on the tag itself (a push of the tag, or a
  `workflow_dispatch` on the tag ref), never a run on a branch. A run still in progress is checked again next time. A tag pushed
  without the release workflow passing, or a hand-edited asset, is refused and the owner told once.
- **A main commit** has the same fixed repository, main ancestry and no-downgrade checks, and product CI's own `ci-required`
  result on that commit in place of the release's tested stamp. It is an admin's request through the owner MCP, verified
  before anything is prepared and again by the planner (forward along product main). **CI green always** (owner,
  2026-11-20): release.ts, which every apply, the planner's module diff and compile run, resolves a `product:` after the
  release's kernel only when it is on the official kernel repository's main, descends from the kernel, and its newest GitHub
  Actions `ci-required` run on exactly that commit completed with success (`ciRefusal`, the one judge the updater uses too).
  A red, missing or running check refuses the apply, and so does a CI status that can't be read (GitHub's API down): nothing
  runs unverified. So another filer's forward pin on a release install (an agent's `kernel.apply`) gets the same checks.
  A green result never changes, so it is remembered per commit (`~/.cache/aidenhq/sources/ci-green/<sha>`): one GitHub read
  per commit, well under the API's unauthenticated 60 an hour. Red, missing, running and unreadable are never remembered.
- **Authority.** Auto-updates on is the owner's standing authority, so the updater's verified move is the AI reviewer's; any other
  release move, and every release with it off, is the owner's tap below full autonomy, the AI panel's at full
  (docs/design/approvals.md, Autonomy). Update now is an admin's tap on the kernel's page. No agent can file a release. New
  module authority a release brings follows the normal authority diff: only a non-official module's new authority is the
  owner's. A pin moving forward along the product's main (a release move only as the updater's verified one) whose module
  changes are all official modules' is an official update (`apply-tier.ts` authorityArgs): none of its lines is the owner's, and the reviewer reads code's `Official update` (or the updater's `Release update`)
  fact and rejects it only for very explicit malice (plain exfiltration, a hardcoded credential or backdoor, code fetched
  and run from elsewhere, destruction nobody asked for); a changed, relaxed or removed gate in it is product work and approves (owner, 2026-12-03; policy
  `01-what-malice-is.md`, "An official update").

**Residual risk.** With push access to the distro's `main` and its release workflow, an attacker can publish a release that
passes every check above. The kernel commit must still be on the official repository's `main`, but the prebuilt images are not
independent: the distro's own `release.yml` builds and pushes them to `ghcr.io/aiden-hq`, so distro access alone can ship
arbitrary image code by digest. This is the same trust a fresh install places in the distro repo. Mitigations in place: fixed
repos, main ancestry for every sha, the stamp bound to a workflow run on the tag commit, no downgrades, and the owner told of
every release that fails a check. Not done: signed releases, or rebuilding images from the verified kernel.

## Not covered

- Channels other than graduated releases (betas), following main continuously, pinning to a release line, or delaying a
  release: no knob beyond on/off. One main commit at a time is the `update` tool; following main is the hand-pinned mode.
- Host-level setup a release might need (new packages, units outside apply): an update runs apply only. A release that needs
  `ops/setup.sh` again says so in its notes, and the owner reruns the installer.
- Retrying a failed release on its own, beyond the pull-only rule above: every other failure waits for Update now, and so does a
  pull-only release past its three nightly tries after the first failure. An install success clears the record. A check that stops before anything was filed is retried at the next run. An
  apply the instance's main moved past before it landed is prepared again on the new main; a candidate is prepared again as that
  same pre-release, keeping its candidate mark.
