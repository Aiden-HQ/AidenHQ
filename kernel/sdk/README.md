# @aidenhq/sdk

The code AidenHQ modules share, one copy on npm. MIT. Entry points: `types`, `engine-io`, `kit`, `progress` (engines),
`caller` and `fence` (every module server: the kernel's caller assertion and the untrusted-text fence), `executor` (write
kinds), `reviewer` (reviewer@1), `judge` (the judges' model call), `responses` and `provider` (the one streaming Responses reader, the roles a caller names and the error kinds), `paperclip` (the Paperclip HTTP client), `source-store` (source writers; `pg` is a peer
dependency) and `vendor/proxy`, `vendor/oauth`, `vendor/needs` (vendor connections; the MCP SDK, zod and pino are peer dependencies).
Also exported (0.5.0, with `executor` above): `kernel-client` (the module-to-kernel client), `tools-client` (the box's MCP client), `tiers` (risk tiers), `checks`
(how check results are read), `repeat` (a repeat read's "unchanged" answer and size-bounded pages), `owner-day`, `attribution`,
`maintained-repos`, `instance-paths`, `instance-details`, `pass-rule`, `box-bundle`, `pin-owner`, `churn`, `closed-event`, `for-others`,
`model-text`, `quality`, `task-state-types` and `agent-paused`. From 0.5.5: `module-mcp` (a module service's MCP endpoint and Fleet page; its page kit ships in `assets/`), `schedule`, `url-setting`, `number-setting`, `teammate-name`, `face-kit`, `reason-codes`, `card-words` (the board's and compile's shared rules) and `requested-parent`. From 0.5.24, a service's plumbing: `sqlite` (`openDb` in WAL with a 5 s busy timeout, nesting `tx`, `kv`) on `node:sqlite`, `outbox` (a SQLite queue drained by `event-send`'s `drainLoop`), `channel-client` (an owner channel's kernel routes, with its retry policy), `owner-chat` (a card's words), `send-guard` (a send-as-the-owner executor's once-only guard and rate cap), `service-kit` (logger, settings, JSON replies; pino is a peer dependency), `json-file`, `follow-log` (the event-log reader), `live-mode`, `vendor/signin-host` and `vendor/probe`; `module-mcp` adds `serveModuleMcp`, `fileSettingsChange`, `isModuleToken` and a tool's `write` annotation, and `checks` adds `rollupOf`, `isRedNode`, `FAILING_CONCLUSIONS` and `ROLLUP_FIELDS`.

Every module imports it, the official ones in this repo included: a service depends on an exact version
(`"@aidenhq/sdk": "X.Y.Z"`), its `bun.lock` pins the integrity, and its `bunfig.toml` names `minimumReleaseAgeExcludes =
["@aidenhq/sdk"]` (our own scope is exempt from the 7-day rule, so a pin may be the day it is published). Not everything here
is on that path: the AI reviewer's service (its eval runs from a bare snapshot), the check recipes and the computer image (no install step) and
the engines' `sdk/` folders (each runs from its module folder alone) and two files the kernel loads from the checkout (code review's `config.ts`, the merge gate) still hold copies (`scripts/sync-shared.ts`). The kernel and compile import the SDK's source by path.

## Releasing

Bump `version` in `package.json`: merging the change publishes that version. `.github/workflows/sdk-publish.yml` runs on every
push to `main` that touches this folder, skips a version already on npm, and otherwise publishes with npm trusted publishing
(provenance, no token). Pull requests that touch this folder dry-run the same publish, and fail when `src/`, `bin/` or `assets/` changed
without a version bump (services import the published package, so an unpublished change reaches nobody). The pack step
(`scripts/sdk-pack.ts`) compiles with this folder's own TypeScript: `bun install --frozen-lockfile --ignore-scripts` here first.

A change to the SDK lands in two steps: the PR that changes it and bumps the version; then, once it is published, the PRs that
move each consumer's pin (`bun add --exact @aidenhq/sdk@X.Y.Z` in its folder). A consumer's PR never depends on an SDK change that
is not yet on npm.

Test the consumers before opening the SDK PR, so one release carries everything they need: `bun pm pack` here, then
`bun add ../../kernel/sdk/aidenhq-sdk-X.Y.Z.tgz` (the relative path to the tarball) in each consumer you change, run its tests, and
revert that dependency change and delete the tarball before committing (the copies `scripts/sync-shared.ts` writes still land with the SDK change).
