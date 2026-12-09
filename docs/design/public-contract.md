# Public contract: what users register outside AidenHQ

These addresses are typed into other people's systems (a Google or Slack app, an identity provider, a Claude or Codex
client). Changing one means every install's owner re-registers it by hand, so they are frozen. `core/test/flows/public-contract.test.ts`
fails when the vendor callback paths or the owner MCP addresses change. A change needs a deprecation window (the old
address keeps working beside the new one for a release) and a migration note, never only an edit of the test.

Contract version: 1 (2026-12-09).

## Vendor sign-in callbacks

The vendor returns the browser to `<board origin><callback path>`. The path is a sign-in's `callback_path` or, by default,
`/<sign-in id>/callback`; a connection the owner adds themselves uses `/connection/callback`. Today: `/slack/callback`,
`/google/callback`, `/github/callback`, `/microsoft/callback`, `/hubspot/callback`, `/notion/callback`, `/linear/callback`,
`/jira/callback`, `/primer/callback`, `/grafana/callback`, `/clickhouse/callback`, `/lightdash/callback`, `/callback`
(Glean) and `/connection/callback`. A module's sign-in id is part of its public API (modules.md); renaming one is a breaking
change. Slack and HubSpot refuse an IP host, so on a public install they return to the `0-signin.<ip>.sslip.io` name with the same path
([app-doors](app-doors.md#the-sign-in-name)).

## Owner MCP (Claude Code, Codex and other clients)

- Resource: `<board origin>/mcp`. Tokens are bound to it.
- Issuer: the board origin itself. Metadata: `/.well-known/oauth-protected-resource` (also `/mcp`) and
  `/.well-known/oauth-authorization-server`.
- Endpoints: `/oauth2/authorize`, `/oauth2/token`, `/oauth2/register`, `/oauth2/revoke`.
- Clients register by client ID metadata document or open dynamic registration.

## Owner sign-in through an identity provider

`oidc_redirect_uri` is `<board origin>/auth/oidc/callback` unless a shared relay is set ([access](access.md#oidc-sign-in)).

## When the install's origin changes

The origin is the install's address: `http://localhost` (local), a tailnet name, or the owner's own domain. It changes when
the owner moves between those. Nothing is lost on the AidenHQ side, but each registration above names the old origin:

| Registered at | What happens | What the owner does |
| --- | --- | --- |
| Vendor connections with dynamic registration (Notion, Linear, Jira, Primer, Grafana, ...) | The next Connect registers a new client for the new callback by itself. Existing tokens keep refreshing; a refresh uses no redirect. | Nothing. |
| Vendor apps the owner made (Google, Slack, GitHub, Microsoft, HubSpot) | Existing tokens keep refreshing. A new Connect from the new address is routed over the loopback address (paste-back) while the app lists only the old callback, and the sign-in's status names the address the app lists and the one it lacks. | Add `<new origin>/<id>/callback` under the app's redirect URIs at the vendor. The connection's setup steps show the exact address for the address they are opened on. |
| Claude Code, Codex and other MCP clients | Their token is bound to the old resource and issuer, so it stops working. | Add the server again at `<new origin>/mcp` and sign in. |
| Identity provider (owner OIDC login) | A sign-in from the new origin is refused by the provider. | Register the new `/auth/oidc/callback` and update `oidc_redirect_uri`. |
