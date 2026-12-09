import { afterEach, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ADDED_CALLBACK } from "../../src/modhost/added.ts";
import { closeBoards, setup } from "../board-auth-world.ts";

afterEach(closeBoards);

// The addresses users register outside AidenHQ (docs/design/public-contract.md). A change here breaks every install that
// registered them: it needs a deprecation window and a migration note, never just an edit of this list.

const official = new URL("../../modules/", import.meta.url).pathname;
const Man = z.looseObject({
  signins: z.array(z.looseObject({ id: z.string(), connection: z.string(), callback_path: z.string().optional() })).optional(),
  connections: z.record(z.string(), z.looseObject({ transport: z.looseObject({ kind: z.string() }) })).optional(),
});

test("the vendor callback paths users register at Google, Slack, GitHub and the rest never change", () => {
  const paths = readdirSync(official)
    .filter((n) => !n.includes("."))
    .flatMap((n) => {
      const m = Man.parse(Bun.YAML.parse(readFileSync(join(official, n, "manifest.yaml"), "utf8")));
      // An adapter pairs by code and has no vendor redirect.
      return (m.signins ?? []).filter((s) => m.connections?.[s.connection]?.transport.kind !== "adapter").map((s) => s.callback_path ?? `/${s.id}/callback`);
    });
  expect([...new Set([ADDED_CALLBACK, ...paths])].sort()).toEqual([
    "/callback",
    "/clickhouse/callback",
    "/connection/callback",
    "/github/callback",
    "/google/callback",
    "/grafana/callback",
    "/hubspot/callback",
    "/jira/callback",
    "/lightdash/callback",
    "/linear/callback",
    "/microsoft/callback",
    "/notion/callback",
    "/primer/callback",
    "/slack/callback",
  ]);
});

test("the owner MCP resource is <origin>/mcp, its issuer is the board origin, and the metadata paths stay", async () => {
  const b = await setup();
  const challenge = (await b.at("/mcp", { method: "POST", body: "{}" })).headers.get("www-authenticate") ?? "";
  expect(/resource_metadata="([^"]+)"/.exec(challenge)?.[1]).toBe(`${b.base}/.well-known/oauth-protected-resource`);
  for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
    expect(await (await b.at(path)).json()).toEqual({ resource: `${b.base}/mcp`, authorization_servers: [b.base], bearer_methods_supported: ["header"] });
  }
  const as = await (await b.at("/.well-known/oauth-authorization-server")).json();
  expect(as).toMatchObject({
    issuer: b.base,
    authorization_endpoint: `${b.base}/oauth2/authorize`,
    token_endpoint: `${b.base}/oauth2/token`,
    registration_endpoint: `${b.base}/oauth2/register`,
    revocation_endpoint: `${b.base}/oauth2/revoke`,
  });
});
