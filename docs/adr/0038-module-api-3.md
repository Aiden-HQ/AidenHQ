# ADR 0038: Module API 3 breaks once, for every user's modules

Status: accepted (2026-12-12)

## Context

ADR 0027 gives each breaking change one deprecation window. Users also run local and third-party modules the core team never sees.

## Decision

- The break list is approved, each item with a codemod. Per-tool `sends` declarations stay explicit and fail closed (one rule, no inheritance, no `sends_default`).
- The core translates an old manifest or code shape at load where that is mechanical; otherwise it refuses the module visibly with the named fix.
- The codemod is self-serve and the release notes name every break ([R:design.module-api]).
- Event deliveries are database work only from module API 3.0.0 (#4213): a call from an event delivery fails that delivery, and the module's incident names the handler. Calls come from the module's work pass on its own `<module>.due`.
- The breaks, each translated at load or refused with its fix:
  - translated: connection `auth` as a union on `kind`; `calls` as `{ as, paused_by, tools }`; recipe keys under a `recipe:` block; `setup_flows` steps as a union on `kind`; dead keys dropped (a routine's `wake`, `when`, `webhook`; a setting's `editable`; a sign-in route's `https_only: false`); `tools.named` implies read;
  - refused: a bad settings declaration (key shape, a secret-looking key, `apply: host`, `writers` outside the module's own write tools); an official-only rule in a non-official module (`services.*.share`, owner or `door_url` settings in a service env, `closes_labelled` on a third-party module); a sign-in route's `https_only: true`; a `core:` range older than module API 2;
  - removed without translation: `code.push` and `code.push_reviewed` (grants naming them are dropped), the `-check-in` routine-key rule, the `health` hook, the SDK's reading of vendor error text; the host function `notify` is `notify.send`.
- The translate-at-load window: a manifest whose `core:` range admits only module API 2 is read through `fromApi2` (`core/sdk/src/api2.ts`) until module API 4; a local manifest that names no range reads as `^2.0.0`. The SDK exports API 3 moved or dropped stay exported, deprecated, for the same window. The translation applies the codemod's own rules.
- The codemod: `bun core/scripts/codemod-api3.ts <module dir | modules dir>` rewrites manifests in place, keeping comments; it is idempotent, `--check` writes nothing, and `build_kit` hands a local module down already moved. `docs/design/module-api-3.md` is the migration guide.

## Consequences

An outdated local module either loads unchanged or says exactly what to run. Official modules change only with the kernel.

## Supersedes

ADR 0027's deprecation window for the 3.0 break.
