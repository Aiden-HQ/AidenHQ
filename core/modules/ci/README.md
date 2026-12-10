# ci

## What it does

Self-hosted GitHub Actions runners (labels `self-hosted`, `aidenhq`): each job runs in one fresh container on this server.
The fleet org's runners take any of its repos' jobs; any runner also takes the jobs of the repos `ci_runner_repos` lists.

## Connect

Needs the `github` module connected as an owner of each org the runners register in, with `admin:org`: while this module is
on, GitHub's Connect asks for it (the `ci` scope group). A sign-in without it shows on the GitHub card as a line per org.

## Settings

- `ci_runners`: runners kept ready per org, space-separated `org:count` (e.g. `my-org:2 other-org:1`). Empty runs none. An org
  must be the fleet org (`github_fleet_org`), a synced organization (`github_orgs`) or the product repo's org.
- `ci_runner_repos`: repos outside the fleet org whose jobs the runners take (`owner/name ...`).
- `ci_org_runner_group`: the runner group another org's runners join. Create it in that org, limited to the repos above. Only
  the fleet org's runners join a Default group: another org's wait until this is set.

## New installs

Not in the default bundle. Nothing runs until the module is on and `ci_runners` names an org.

## App CI template

`template/` is what every app repo's CI starts from: the workflow on these runners (`tests`, `secrets`, `image-changes`, `image-scan`) and the supply-chain checks (`.github/supply-chain/`: the 7-day rule, pin checks, the version picker `best-version.ts`). The image carries the `.github/supply-chain` folder for a local change's check (as legacy mounted it); the workflow reaches an Engineer as files of the product repo. Its files are copies kept in step by `scripts/sync-shared.ts`.

## How it runs

- **Plan.** This module provides `ci_runners`: the op `runners:plan` answers the settings above. The kernel's runner reconciler
  (`core/src/sandbox/runners.ts`, held until the core reopens) adds the fleet org and checks each org against what the owner's
  sign-in may serve.
- **Token.** For each container it starts, the kernel mints the org's one-hour registration token as the owner
  (`POST /orgs/{org}/actions/runners/registration-token`). A refused mint waits 1 s, doubling to a minute, and starts again at a
  second after 15 quiet minutes. A missing permission is a GitHub card line at once (the owner's to fix). Then, or after ten minutes of any other refusal, the kernel
  raises the fleet's incident for the org (`core:runners`, one per outage), closed once every slot of the org has stayed up: legacy's
  CiRunnersDown and CiRunnerBackoff, which watched systemd units no longer there.
- **Container.** The launcher's `runner` kind (`core/launcher/runner.ts`) runs the release's `ci-runner` image
  (`runner/Dockerfile`, built by the core release). The container is legacy's:
  - runc, `--init`, removed when it exits;
  - no capability, no new privileges, no mount, no Docker socket, none of the install's secrets;
  - public DNS; 8 GB, 4 CPUs, 2048 pids.
- **Registration.** The token is copied in as a file before the container starts. `runner/start.sh` deletes it, registers
  ephemerally (`--ephemeral --disableupdate --labels aidenhq`, plus `--runnergroup` for another org), and runs one job.
- **Job filter.** The job-started hook (`runner/job-started.*`) refuses a job from a repo that isn't served, a fork's PR, or an
  event other than a push or dispatch on the default branch, a schedule, or a same-repo PR.
- **Network.** The CI network is `aidenhq-ci`, which the updater makes with its firewall rule (`core/launcher/computer-net.sh`
  with legacy's values). It reaches the public Internet only: nothing on the host, the LAN, the tailnet or another container.
  A firewall rule that can't be loaded stops the launcher and every runner.
- **Plan changes.** An idle runner started under an older plan or image is replaced; a busy one keeps its job.
- **Cutover.** The cutover carries legacy's enabled `aidenhq-ci-runner@` units as `ci_runners` (per org) and drains busy
  runners before it stops them. The new runners start only after the core reopens.
