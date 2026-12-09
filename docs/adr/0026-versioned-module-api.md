# ADR 0026: The module API is versioned, with one deprecation window per breaking change

Status: accepted (2026-12-09)

## Context

Local and third-party modules live in repos we don't control, so a core release that renames a manifest key or an SDK
export breaks them on upgrade. Nothing versioned that contract: `protocol: 2` was a coarse major, the SDK private 0.1.0.
VS Code, Grafana and Home Assistant version it.

## Decision

- `@aidenhq/core-sdk` carries the module API's SemVer (`MODULE_API`, 1.0.0 at the public release): the manifest schema,
  `HostApi`, the helpers and the zod major it re-exports.
- Every manifest names its own `version` (SemVer) and `core`, caret ranges of the module API it works with. The loader
  refuses a module whose range misses the running API, saying so.
- The manifest's JSON Schema (`core/sdk/manifest.schema.json`) is generated from the zod definition and published.
- Official names are reserved: a local or third-party module using one refuses that name until it is renamed.
- Stability policy: [R:design.module-api] (docs/conventions-design.md), the one exception to [R:design.one-way].

## Consequences

- A breaking change waits for a major, keeps the old form one deprecation window, and ships a codemod.
- Module schema and role names write `-` as `_` (`mod_code_review`); module names hold no `_`.

## Supersedes

none
