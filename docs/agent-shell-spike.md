# Agent shell spike: where it stopped (2026-12-08)

The owner approved a spike to give every agent a `shell` tool in the owned loop (ADR 0004), then chose "Codex for all agents
now" the same day. The shell, pi and loop-as-Engineer spikes are deferred. This branch keeps the work; there is no PR.

## Built (typechecks; not reviewed or merged)

- **Launcher kind `shell`** (`core/launcher/{protocol,kinds,api}.ts`):
  - The computer image idles under runsc on the boxes network (`computer-net.sh` blocks private ranges). Its files are its
    run's `in` folder, read-only at `/aidenhq-in`.
  - `POST /runs/:id/shell` runs `bash -lc` with the caller's timeout (`timeout -k 5`, `setsid`). Output is capped at 64 KB,
    keeping the head and tail. A `session` box gets the route too, in `/workspace/repo`.
- **Kernel** (`core/src/sandbox/shell.ts`, the reconciler, `decide.ts`, migration `202612081200_agent_shell.sql`):
  - A `core.sandboxes` row of kind `shell` per run. It doesn't count against `computers_max`, stops 15 min after its last
    command or when its run ends, and is purged after a day.
  - It carries the agent's skills, `memory.md` and the task's files. Its one credential is its sandbox token, which the gh
    wrapper's `/git-token` also accepts from a shell.
- **Loop** (`core/src/loop/{tools,context,body,core-kit,loop}.ts`): the core tool `shell(cmd, timeout_s ≤ 600)`, fenced and
  journaled as a step, plus the granted file tools `file_write` and `file_edit`.
  - The box boots beside the first model call when the context offers the tool, and stops in the body's `finally`.
  - Setting `agent_shell` (boolean, default off) in `core-settings.ts`.
- **Test:** `core/test/sandbox/shell.test.ts` covers the kernel, the real launcher and real Docker (runc). It passes on the
  Mac.
- **Replay:**
  - `core/evals/shell-tape.ts` answers a shell command with the legacy tape's recording of the same command, and
    `cat /aidenhq-in/...` from the agent's own files.
  - The `--shell on|off` hooks into `tool-map.ts`, `cases.ts`, `run.ts` and `tape.ts` are in `agent-shell-spike.replay.patch`.
    They were written on lane aidenfix4's eval branch (a1108cc3f) and not applied here.
  - Shell-on coverage, Fleet Steward 12-01..07: covered 95 → 181 of 550. Security Watch: 30 → 66 of 99. Maintainer: 186 → 432
    of 1818. App Maintainer: 26 → 45 of 107. Aiden: 98 → 127 of 310.
  - No paid replay ran: the pilot was stopped when the scope changed.
- **Coding eval:**
  - `evals/coding/build-set.ts --declared --out` keeps only bases that declare checks. It gave 28 candidates, and the private
    `coding-eval-set-declared.json` holds 21 test and 6 dev items.
  - Startup marks in the runner (`MARK` in `image/runner/harness.ts`) and `evals/coding/startup.ts` give the per-part breakdown.
  - `evals/coding/runtime-timing.ts` runs the Codex/pi runtime timing.
  - The `loop` arm (`evals/coding/loop/`): the hold harness plus a loop agent with the shell and file tools. It was never run.
- **pi adapter** (`image/runner/harness-pi.ts`, `@earendil-works/pi-coding-agent@1.7.0`): works against a fake server and
  was never run on a model.

## Measured (Ubuntu 24.04 on a Hetzner ccx43, Docker 29, runsc 20261102)

| Sandbox | Cold boot to first command, p50 / p90 | Per command | Note |
| --- | --- | --- | --- |
| runsc container (Docker) | 372 / 386 ms | 73 ms (`docker exec`) | the computers' network rule applies; picked |
| runc container | 437 / 448 ms | 108 ms | |
| bwrap, no network or the kernel's network | 10 / 12 ms | (a new sandbox per command) | no egress, or reaches the kernel's internal network |
| bwrap + pasta (own netns) | 153 / 161 ms | | outbound HTTPS failed in the test; no private-range filter |
| Firecracker | n/a | | no /dev/kvm on Hetzner cloud, Lima vz or GKE Sandbox |

A runsc box idles at 44 MB host PSS (debian slim), and at 55 MB after a find and grep pass.

A runsc computer-image box idles at 43 MB.

### Codex in gVisor as an agent's whole runtime (`evals/coding/runtime-timing.ts`)

10 runs per task, concurrency 4, timed from the `code_session` call. Pre-booted is derived by subtracting pickup, container
and repo sync; setup is not subtracted.

| Task | Condition | Box up | Harness ready | First model call | First tool call |
| --- | --- | --- | --- | --- | --- |
| trivial (tiny repo) | cold | 1.2 / 5.1 s | 2.1 / 5.7 s | 2.3 / 5.9 s | 4.7 / 8.9 s |
| trivial | pre-booted | 0 / 0.1 s | 0.6 / 0.6 s | 0.8 / 0.8 s | 3.5 / 3.8 s |
| recorded Fleet Steward job (product repo) | cold | 4.3 / 5.1 s | 19.4 / 20.6 s | 19.7 / 20.9 s | 21.6 / 23.6 s |
| Fleet Steward | pre-booted | 3.3 / 3.3 s | 10.9 / 11.8 s | 11.4 / 12.1 s | 13.3 / 15.7 s |

Parts, Steward medians:

- admit (the kernel's launch step) 3.3 s
- pickup 0.5 s
- runsc start 0.6 s
- repo bundle 7.0 s
- setup 7.2 s
- Codex boot 0.75 s
- pre-call 0.3 s

The trivial task's parts are 0.04, 0.8, 0.6, 0.16, 0.01, 0.5 and 0.2 s.

## Not done

- The shell-on/off replay eval, the shell default, a prompt line in `loop.md` and the ADR.
- The coding eval arms (Codex, pi, loop+shell).
- GKE (design only): a `shell` Pod under the gVisor runtime class in the instance's namespace, through the kube launcher's
  same routes (`pods/exec` for `/shell`), with a Cilium policy allowing `world` egress only.
