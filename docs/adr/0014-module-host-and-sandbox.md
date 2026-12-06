# ADR 0014: The module host, its workers as kernel children, and the bwrap sandbox

Status: accepted (2026-12-06)

## Context

Today each connection is its own container (about 15, 1.3-1.6 GB idle), reached through 3-4 hops and 3 token types per
tool call, and module services hold vendor credentials. The core rebuild (spec 4.13, 11.7) keeps every module power for
official, local and third-party modules, with limits only where they matter: credentials stay in the kernel, third-party
code is sandboxed, and destructive or external writes are reviewed.

## Decision

- `core/src/modhost` loads every protocol-2 manifest (`core/modules/<m>/manifest.yaml`, validated by `@aidenhq/core-sdk`,
  MIT) and publishes each module's module, connection and tool rows in one transaction. One module's failure is its
  own `refused` row and never stops the others.
- Module code runs in workers: one `official` worker for every official and local module, and one `tp:<module>` worker
  per third-party module. Each is a child process of the kernel under `core/src/proc`'s supervisor, so a hung worker is
  killed (its whole process group) and replaced without the Docker API. This supersedes spec 11.7's "compose: kernel +
  module worker".
- Every worker, official or third-party, starts inside the same `bwrap` sandbox: every namespace unshared (no network),
  a cleared environment, its bundles read-only, one socket directory, a fresh `/tmp` and its own `/proc`, with process,
  file and memory limits set inside the new user namespace. The vault, the kernel's data directory and the kernel's
  `/proc` are not in its view. Where `bwrap` cannot start on Linux, every module with code is refused; there is no
  unsandboxed fallback. macOS is a development host only: the official worker runs there with a cleared environment
  and third-party code is refused.
- Workers hold no credentials. They reach the database (a schema-confined login per module), events, HTTP, secrets,
  notices and other connections' tools only through host calls, each checked against the worker's current capability
  token and a live, unexpired, uncancelled invoke, acting as that invoke's module, attempt and bound connection.
- A request carrying a connection credential may only read; mutations are planned and sent by the kernel's executor.
- Module code is bundled at load: official and local code in the kernel, third-party code inside its own sandbox. A
  module with npm dependencies waits for the `Bundler` port (phase 6).

## Consequences

- Phase 6 may replace the `bwrap` implementation behind the `Sandbox` port. Phase 7 runs the kernel where `bwrap`
  starts.
- Later phases add op namespaces and host functions through `registerOpNamespace` and `registerHostFn`, which pass
  the same capability check, never a protocol change.

## Supersedes

Spec 11.7's compose service for the module worker.
