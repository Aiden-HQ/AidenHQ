import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it } from "bun:test";
import { buildServer } from "../src/mcp.js";
import { ownerReader } from "../src/signin.js";
import { kv, openDb } from "@aidenhq/sdk/sqlite";

it("slack_owner returns the sign-in's user id (from slack-mcp) without a bot, the paired account once paired, null before either", async () => {
  let signedIn = false;
  const seen: string[] = [];
  const fakeMcp = (async (url: string, init: RequestInit) => {
    seen.push(`${url} ${(init.headers as Record<string, string>).authorization}`);
    return signedIn ? new Response(JSON.stringify({ user_id: "U1", team_id: "T1" })) : new Response("{}", { status: 409 });
  }) as typeof fetch;
  const [a, b] = InMemoryTransport.createLinkedPair();
  const cfg = { botToken: "", ownerId: "" };
  await buildServer(kv(openDb(":memory:")), cfg, ownerReader("http://slack-mcp:8082", "k", fakeMcp)).connect(a);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(b);
  const owner = async () => JSON.parse(((await client.callTool({ name: "slack_owner", arguments: {} })).content as { text: string }[])[0]!.text);
  expect(await owner()).toEqual({ user_id: null, workspaces: [] });
  signedIn = true;
  expect(await owner()).toEqual({ user_id: "U1", workspaces: [] });
  expect(seen[0]).toBe("http://slack-mcp:8082/internal/owner Bearer k");
  cfg.ownerId = "U2"; // paired: the bot's owner decides (/aiden, a bound thread's "forget")
  expect(await owner()).toEqual({ user_id: "U2", workspaces: [] });
});

it("slack_owner names the owner's id and the event id prefix in each workspace", async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const none = (async () => new Response("{}", { status: 409 })) as unknown as typeof fetch;
  await buildServer(kv(openDb(":memory:")), { botToken: "", ownerId: "U1" }, ownerReader("http://slack-mcp:8082", "k", none), undefined, async () => [{ team_id: "T1", user_id: "U9", home: true }, { team_id: "T2", user_id: "W2", home: false }]).connect(a);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(b);
  const r = JSON.parse(((await client.callTool({ name: "slack_owner", arguments: {} })).content as { text: string }[])[0]!.text);
  expect(r.workspaces).toEqual([{ team_id: "T1", user_id: "U1", prefix: "" }, { team_id: "T2", user_id: "W2", prefix: "T2:" }]);
});
