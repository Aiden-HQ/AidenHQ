# Conventions: core, sandbox and code

The core's rules for boxes, their credentials and the code sessions that run in them. Read it with [conventions-code.md](conventions-code.md) (rule ids and how to
cite them) for any change under `core/` that touches them; the other areas are `conventions-core-*.md`.

- **[R:core.sandbox-one-record]** A sandbox's state lives only in `core.sandboxes`. The launcher keeps none: container
  names and labels (sandbox id and generation) are its only memory, and its run folders hold runner output, an app's
  secrets, a check's image SBOMs and a build's base only. After any restart a sandbox is found by its id, never by a remembered process. The committed row is the
  launch intent: only the reconciler starts, stops and removes boxes. A self-hosted CI runner is no sandbox: its plan is the
  `ci_runners` settings and its live set the launcher's `ci-` containers, which only the runner reconciler (`core/src/sandbox/runners.ts`) starts and removes. Enforced by: `core/test/flows/sandbox-decide.test.ts`,
  `core/test/sandbox/code-session.test.ts`, `.dependency-cruiser.mjs` (`launcher-standalone`, `sandbox-launcher-protocol-only`).
- **[R:core.box-token]** A box's one credential is its sandbox token, bound to its sandbox id and generation and
  verified against the `core.sandboxes` row on every call: valid only while the row is at that generation and launching
  or running, and, for a session, while its work item is live. It never names an attempt, so it survives lease
  reclaims, retries and contract successors and dies with a relaunch. No vendor credential ever enters a box. A token that
  does not verify is a 401. A verified token whose session is over (an old generation, a stopped box, a record the box would
  refuse) is a terminal 410 `sandbox_ended`; one whose work item has no live run now is a 503 (the reconciler decides). A record the box would refuse also stops the current generation as a `fault`,
  fenced by the token's id and generation. Enforced by: `core/test/flows/identity.test.ts`, `core/test/flows/sandbox-gateway.test.ts`,
  `core/test/flows/codex-steer.test.ts`.
- **[R:core.box-no-credentials]** No vendor credential ever enters a box: repos arrive as kernel-made bundles, reads go
  through granted read tools, and writes go through write tools (`code.push`; `code.publish` for a branch an agent run
  uploaded as a bundle), where the kernel pushes what the session left. The exceptions. A box's `gh` (legacy parity): per call it is handed the code
  host's token narrowed to one repo in the legacy scope (never the instance repo) and to contents and pull requests
  read, one hour at most, only into the real gh process's environment and only while the session is trusted
  (`/sandbox/git-token`); it is never a write token. An untrusted session (its task's code came from outside the
  repository) gets no read tools and is never pushed.
  A login the owner supplied for a site never enters a box: a module's box op (`/v1/jobtools/module/<m>/<op>`,
  `core/src/runtime/box-ops.ts`) may name one entry of its own `box: true` map secret, and the kernel signs in with it in a
  one-shot job of the computer image and hands the trusted session on the app's own repo only the signed-in browser state,
  cut to the login's site (refused whole if it holds a hidden field). An AidenHQ app's session is a cookie the kernel's relay checks per request
  (`core/src/code/app-sessions.ts`: GET/HEAD only, the read-only member identity added kernel-side). Both are decided by
  the module from the kernel's record of the attempt, its task (filed by that module's subscriber) and its session (repo,
  default-branch base), each op authorized as that attempt's `code.code_session` call (Design's pass sign-in, owner
  2026-12-07); no login is logged, stored or a tool result.
  The owner's Claude plan login lives in the launcher's tool-less claude box; a Claude-harness session on OpenRouter calls
  the gateway with its sandbox token. The last exception (owner, 2026-12-07; legacy engine-claude parity): a session on the
  owner's Claude plan, opt-in by choosing Claude as the model provider, gets that login folder mounted read-write at
  `/claude-login`, so the unmodified CLI calls Anthropic and refreshes the login itself; so does an agent's run on the plan
  (Claude Code in its computer, legacy engine-claude). Its shell can read the login. AidenHQ code never reads, relays or
  refreshes it; no other box mounts it, nor a session or agent run whose task holds code from outside the repository.
  A CI runner (the launcher's `runner` kind) is handed one org's one-hour runner registration token, minted by the kernel as the
  owner, as a file copied into the fresh container before it starts and deleted by its entrypoint before it registers: never in
  argv, env, a label or a mount, and never to a box (legacy ci-runner parity).
  Enforced by: `core/test/flows/sandbox-gateway.test.ts`, `core/test/flows/code-push.test.ts`, `core/test/sandbox/runner.test.ts`, `core/test/sandbox/launcher-runner.test.ts`,
  `core/test/flows/claude-argv.test.ts`, `core/test/flows/plan-session.test.ts`, `core/test/sandbox/launcher.test.ts`,
  `core/image/claude-check.ts`, `core/modules/design/test/design.test.ts`. See ADR 0022.
- **[R:core.repo-declares-computer]** A repo's coding environment and evidence are declared in its own
  `.aidenhq/computer.yaml`, read at launch from the default-branch head; the core assumes no repo, toolchain or host.
  Enforced by: `core/test/flows/sandbox-decide.test.ts`, `core/test/sandbox/code-session.test.ts`.
- **[R:core.evidence-bound]** A coding session is `done` only when every check its repo declares ran at the final head
  on a clean tree and passed; missing evidence never passes, and the caller cannot narrow the declared set. Enforced by:
  `core/test/flows/sandbox-decide.test.ts`.
