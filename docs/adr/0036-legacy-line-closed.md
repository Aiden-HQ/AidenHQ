# ADR 0036: The Paperclip-era line is closed

Status: accepted (2026-12-11)

## Context

Core replaced the Paperclip-era product (the `legacy` line). Keeping its import branches, ids and redirects beside core's own paths made two ways of doing each thing.

## Decision

- The legacy line is closed. Installs of about the last two days upgrade through the cutover checkpoint release; much older ones do not (no install census, no waiting window or soak). The distro's `--restore` and `--legacy-release` go; tagged recovery notes stay.
- Retired because most users will not use them (judged by other users, not one instance): legacy tool-name hints, old board origins and apps-node redirects, the argon2id hash bridge (after a rehash on sign-in), legacy-id links to imported writes and old `MOVED` rows, `security_report` and its table, the approval-carry `outcomes` table, the Maintainer's one-shot re-judge, the PNG provenance stamp and `task_attachment`. The recorded-task eval stays, pointed at core's own recordings.
- `exposure: cloudflare` is refused with a message pointing to tailscale or public; its code, setting value and docs go.
- `@aidenhq/sdk` is retired and `npm deprecate`d in favour of `@aidenhq/core-sdk`.
- The nested coding session is retired: the push tools go at the next major, `computer.yaml` support is dropped, `code_session` stays as an authority grant.
- Code comments carry no legacy provenance; history lives in decision logs ([R:code.comments]).

## Consequences

Old bookmarks, the hash bridge and legacy-id links stop working. Data conversion lives only in migrations and the required stops ([R:core.release-stops]).

## Supersedes

none
