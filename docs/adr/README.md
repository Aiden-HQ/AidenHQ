# Architecture decision records

Decisions as they were made, one file each, numbered in order. The live docs under `docs/` describe how things work now; an
ADR is not updated when the code changes, and a later ADR supersedes an earlier one by saying so.

Format: `# ADR NNNN: <decision>`, then `Status: accepted (<date>)`, `Context` (2 to 4 lines), `Decision`, `Consequences` and
`Supersedes` (earlier decisions, or "none"). Keep each short, under about 60 lines: an ADR is history, not guidance. An ADR records a decision and carries no
architecture guidance; rules live in `docs/conventions-*.md` (`[R:design.rules-once]`).

- [0001](0001-greenfield-core.md) Build a new core behind the module contract (approach B)
- [0002](0002-paperclip-removed.md) Paperclip is removed; tasks, schedules and approvals live in the core
- [0003](0003-one-postgres.md) One Postgres, no SQLite
- [0004](0004-owned-agent-loop.md) One owned agent loop; the coding harness is a tool (superseded by 0024)
- [0005](0005-settings-live-rows.md) Settings are live revisioned rows, not compiled from the instance repo
- [0006](0006-one-module-protocol.md) One module protocol: a bundled worker and a sandboxed third-party worker
- [0007](0007-board-only-console.md) The Board is the only console
- [0008](0008-flow-tests-on-postgres.md) Flow tests on real Postgres gate merges
- [0009](0009-checks-first-standards.md) Standards are checks first; prose is the thin layer
- [0010](0010-journal-and-leases.md) Unsticking by journal and leases replaces the Steward's role
- [0011](0011-core-store-and-identity.md) The core's store, its non-bypass role and identity on Better Auth
- [0012](0012-durable-engine.md) Absurd 0.5.1 is the durable engine, behind one step contract
- [0013](0013-policy-and-write-record.md) One policy check and the ported write record
- [0014](0014-module-host-and-sandbox.md) The module host, its workers as kernel children, and the bwrap sandbox
- [0015](0015-model-providers-and-context.md) Model providers behind one interface, and a context persisted per work item
- [0016](0016-agent-loop.md) One owned loop for agents and owner chat (superseded by 0024)
- [0017](0017-sources-runner.md) One kernel-owned source runner, one transaction per page
- [0018](0018-settings-authority-and-autonomy.md) Settings authority and autonomy ride the write record
- [0019](0019-signed-write-executor.md) One signed write executor, the kernel's MCP client and the tool catalog
- [0020](0020-workload-models.md) Models per workload are chosen by evals on recorded tasks
- [0021](0021-board-on-the-kernel.md) The Board on the kernel: one origin, one session class, one live stream
- [0022](0022-sandbox-launcher-and-coding-tool.md) The sandbox launcher and the coding tool
- [0023](0023-app-images-on-host-buildkit.md) App images build from source on the host daemon's BuildKit, through the launcher
- [0024](0024-codex-runtime.md) Every agent runs as Codex in its computer
- [0025](0025-engine-contained.md) The durable engine stays contained, so a swap is a drain
- [0026](0026-one-install-per-workspace.md) The hosted team version is one install per workspace
- [0027](0027-versioned-module-api.md) The module API is versioned, with one deprecation window per breaking change
- [0028](0028-core-release-channel.md) Core releases follow one channel file on the distro's main
- [0029](0029-secrets-in-postgres.md) Secrets live in Postgres, sealed under one master key (its key-keeping superseded by 0035)
- [0030](0030-advisor-is-ergo.md) The OpenRouter advisor is Ergo 1.0 at medium effort
- [0031](0031-core-migrations-baseline.md) The core migrations squash into one baseline before public installs
- [0032](0032-spend-limits-in-process-total.md) The spend limits read an in-process running total
- [0033](0033-hosted-on-core.md) Hosted installs run core through the updater's own engine
- [0034](0034-vision-is-kimi.md) The OpenRouter vision role is Kimi Pro at high effort
- [0035](0035-master-key-wraps.md) The vault's data key is wrapped, and a backup opens with the owner's password
- [0036](0036-legacy-line-closed.md) The Paperclip-era line is closed
- [0037](0037-recovery-revokes-app-trust.md) Recovery revokes sessions; apps are images behind one door
- [0038](0038-module-api-3.md) Module API 3 breaks once, for every user's modules
- [0039](0039-native-code-review-engines.md) Code review runs each vendor's own reviewer
- [0040](0040-merge-holds-and-authorship.md) Merge holds follow the base branch's checks; authorship needs proof
- [0041](0041-hosts-ci-and-image-scan.md) Supported hosts, CI target and the release scan
- [0042](0042-squash-as-data.md) A migration squash is data: its baseline names the ledger it replaces
- [0043](0043-signed-release-metadata.md) Release metadata is Sigstore-signed; the updater verifies it offline
