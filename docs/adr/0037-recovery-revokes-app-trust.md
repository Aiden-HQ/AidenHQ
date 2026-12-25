# ADR 0037: Recovery revokes sessions; apps are images behind one door

Status: accepted (2026-12-11)

## Context

Account recovery left paired devices and tokens alive, and apps reached the kernel by several routes.

## Decision

- Password reset, authenticator reset and an ordinary password change each revoke paired devices and MCP/OAuth tokens. The UI says so; the owner re-pairs and re-grants. The vault's key handling is ADR 0035.
- Third-party apps deploy digest-pinned images only (ADR 0023). Every non-browser app call goes through the apps gate's one pass door. The gate holds the apps-only signing key (`identity/apps.pem`, iss `aidenhq-apps`); agent and kernel tokens use the separate `agent_token_key`, which the gate never receives. Apps are not critical, so the design stays simple.

## Consequences

A recovery costs the owner a re-pair. The gate cannot mint agent or kernel tokens.

## Supersedes

none
