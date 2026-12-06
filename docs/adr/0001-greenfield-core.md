# ADR 0001: Build a new core behind the module contract (approach B)

Status: accepted (2026-12-06)

## Context

Today's system spans about 20 containers and 25 host units, with a tool call crossing 3 to 4 hops and 3 token types. A month of fix commits clusters in lifecycle, deploy and config, state kept by two owners, plumbing between services, and the self-maintenance fleet.

## Decision

Approach B: a new core in the same repository. Write the kernel, engine, loop, module host and Board shell fresh; port modules to the protocol with codemods; prove parity offline on recorded runs and fixtures; one cutover per install.

## Consequences

- Strangling the current system (approach A) was rejected: it keeps today's seams alive for months and pays migration twice.
- While the new core is built, the old core takes only outage and security fixes; modules keep evolving and port with the codemods.
- Rules that hold only for today's core are marked legacy-only in the conventions until phase 9 deletes them.

## Supersedes

none
