# Agent toolbox: gh, installs and a shell-tools list in job boxes

Status: approved by the owner (2026-11-29), pre-launch.

## Why

Agents in job boxes (Engineers and the rest, on the Codex engine) lose calls to missing tools. A traced Ship fix round
(PR #2148) spent about six calls hunting for PR comments with `gh` (absent in job boxes since #717, a cleanup from when jobs
had no token), `aidenhq-browse` and `curl`, ran the full local CI twice and re-ran tests only to grep their output. Session
boxes already have `gh` through a wrapper and a repo-narrowed one-hour GitHub App token.

## Owner decisions (fixed)

1. **Full `gh` in job boxes, exactly as in session boxes:** the same wrapper and repo-limited App token, reads and writes.
   `gh` writes skip the kernel's per-agent grants and approval records (own agents are trusted). The token stays one hour
   (GitHub's cap), renewed per call.
2. **Installs on demand inside the box** for npm, pnpm, bun, uv/pip and Go, user-level under the agent's HOME (no root, no
   sudo, no apt at run time). Package-age defaults by config files only: npm `min-release-age=7`; pnpm
   `minimum-release-age=10080` (a repo's workspace YAML `minimumReleaseAge` overrides); `~/.bunfig.toml`
   `[install] minimumReleaseAge = 604800`; `/etc/uv/uv.toml` `exclude-newer = "P7D"`; `/etc/pip.conf`
   `[install] uploaded-prior-to = P7D` (pip 26.1+ in a fresh venv). Go modules have no age gate (the checksum database).
   System packages come only from a generous preinstalled set in the image.
3. **Discovery before launch:** a short curated shell-tools list per image, an OCI label verified at build (each advertised
   command exists), returned by the launcher's image inspect and put by the kernel at the head of both the resumed and the full
   job prompt. It names `gh`, the `aidenhq` commands, `aidenhq-browse`, the scanners, and how to install the rest. Handbooks
   (AGENTS.md) don't change. Code Mode for jobs later reuses this list.
4. **Ship fix rounds:** `code_review_findings` first and one explicit `gh -R <org/repo>` example for comment reads;
   `github_job_log` stays for private Actions logs and the signed reply tools for replies Ship counts (a plain `gh pr comment`
   leaves the wake open); `aidenhq clone` replaces `git fetch origin`; tests are chosen from the fix's diff against the wake
   head, each suite run once into a file that is then read, never the full `ci-local`. The pre-push self-review stays.

## Approaches

The in-box Code Mode index (the job's tools as code it lists itself) was the alternative for discovery; it is kept for after
launch and will reuse the label's list.

## Design

- **One copy of gh.** The pinned `gh` binary, the `gh` wrapper, `git-credential-aidenhq` and the system `gitconfig` move
  from the session image to `agent-base`, so every computer image has them. The wrapper resolves an `aidenhq clone`'s
  `aidenhq://org/repo` origin to a slug and passes it as `GH_REPO` (an explicit `-R`, a GitHub URL or an `api repos/<org>/<repo>`
  path wins), reads the helper's answer before parsing it so its refusal shows, disables prompts (`GH_PROMPT_DISABLED`), and
  runs a call that names no repo (`gh --version`, help) without a token.
- **The token route** (`kernel/src/jobtools.ts` `gitToken`) serves every live agent job, keeping the repository reach (the
  merge rules' repos, never the instance repo) and the autonomy-off refusal; a check job (credential-free) and a scoped
  recipe run (only its recipe's tools) are refused. The helper already sends `AIDENHQ_RUN_TOKEN` through the launcher's gateway.
- **Installs.** `agent-base` keeps uv (checksummed) on PATH and the uv and pip age defaults in `/etc`. npm, pnpm and bun read
  theirs from HOME, which is the job's own folder, so the image keeps them in `/etc/aidenhq/home` and the box's exec wrapper
  copies each missing one into HOME before the engine starts (an edited copy stays). npm's global prefix is `~/.local`;
  `~/.local/bin`, `~/.bun/bin` and `~/go/bin` are on the job's PATH and the login shell's.
- **The list.** Each image's Dockerfile sets `ARG AIDENHQ_TOOLS`, labels the image `aidenhq.tools` with it, and fails the build
  if the first word of any backticked command isn't on PATH. The launcher's existing `docker image inspect` reads the label with
  the image ID (`builtImage`) and returns it as `shellTools` with the box; `kernel/src/boxes.ts` leads every prompt with it.

## New installs

A fresh install builds the images with the label and the install defaults, so every agent job sees its list and can install
packages from its first run. With GitHub not connected, or the App not installed on a repo, only that `gh` or https `git`
call fails, with the setup hint (`/setup/github-app`); job start, `aidenhq clone`, `aidenhq publish` and `gh --version`
work. With autonomy off, no job gets a token. Agents can now push and write through `gh` outside approval records in every
repo the code host reaches, by the owner's decision.
