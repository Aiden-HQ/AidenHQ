import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { NetPolicy } from "../../../src/modhost/index.ts";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { fakeGithub } from "./fake-github.ts";

// The module as the host loads it: its manifest through the registry (graphql documents checked read-only), its worker entry
// answering the source ops, and its requests leaving through the host's http.fetch with the connection's credential.
let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

// The module as the host loads it, over a fake GitHub that serves `repos` (no settings yet).
async function loaded(repos: string[]) {
  const official = mkdtempSync(join(tmpdir(), "ahq-github-"));
  cpSync(new URL("..", import.meta.url).pathname, join(official, "github"), { recursive: true, filter: (from) => !from.includes("/github/test") });
  const gh = fakeGithub();
  for (const r of repos) gh.quietRepo(r);
  const net: NetPolicy = {
    allowHttp: false,
    resolve: async () => [],
    websocket: () => {
      throw new Error("no websockets in this test");
    },
    request: async (url, o) => {
      const r = await gh.http({ url: url.href, method: o.method, headers: o.headers });
      return { status: r.status, headers: r.headers, body: Buffer.from(r.body) };
    },
  };
  return hostWorld({ dirs: { official }, net, credentials: { "github/acct": { authorization: "Bearer vendor-token" } } });
}

test("the worker's scopes come from the module's settings, read through the host's settings.read", async () => {
  h = await loaded(["acme/widgets"]);
  const scopes = async () => {
    const r = await h?.host.workers.invoke("github", "source:github.scopes", { account: "acct" }, 15_000, { bound: { connection: "github", account: "acct" } });
    if (!r || !("ok" in r)) throw new Error(`scopes: ${JSON.stringify(r)}`);
    return z.array(z.object({ scope: z.string() })).parse(r.value).map((x) => x.scope).sort();
  };
  // Nothing set: the declared defaults, so nothing to cover.
  expect(await scopes()).toEqual([]);
  const save = async (key: string, value: string[]) => {
    const rev = (await h?.core.settings.read(h.ws, [{ kind: "setting", key }]))?.[0]?.rev ?? 0;
    const r = await h?.core.settings.ownerSave(h.ws, h.ownerId, [{ subject: { kind: "setting", key }, value, base: rev }], "board");
    if (r && "code" in r) throw new Error(`${key}: ${JSON.stringify(r)}`);
  };
  await save("github_repos", ["Acme/Widgets"]);
  await save("github_orgs", ["acme"]);
  await save("github_warehouse_coverage", ["acme/widgets"]);
  expect(await scopes()).toEqual(["feed:acme/widgets", "org:acme", "velocity:acme/widgets"]);
});

test("the github module loads, declares its source and fetches through the host", async () => {
  const official = mkdtempSync(join(tmpdir(), "ahq-github-"));
  // A copy without its tests: the host loads a plain folder.
  cpSync(new URL("..", import.meta.url).pathname, join(official, "github"), { recursive: true, filter: (from) => !from.includes("/github/test") });
  const gh = fakeGithub();
  gh.quietRepo("o/r");
  gh.head("o/r", "a".repeat(40), 0);
  const seen: Record<string, string>[] = [];
  const net: NetPolicy = {
    allowHttp: false,
    resolve: async () => [],
    websocket: () => {
      throw new Error("no websockets in this test");
    },
    request: async (url, o) => {
      seen.push(o.headers);
      // The merge queue's read: this repo has none.
      if (url.pathname === "/graphql") return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ data: { repository: { mergeQueue: null } } })) };
      const r = await gh.http({ url: url.href, method: o.method, headers: o.headers });
      return { status: r.status, headers: r.headers, body: Buffer.from(r.body) };
    },
  };
  h = await hostWorld({ dirs: { official }, net, credentials: { "github/acct": { authorization: "Bearer vendor-token" } } });
  expect((await h.q("select state, why from core.modules where name = 'github'"))[0]).toMatchObject({ state: "loaded" });
  const decl = await h.host.workers.invoke("github", "source:github.decl", {}, 15_000);
  expect(decl).toMatchObject({ ok: true, value: { decl: { name: "github", cursor: "time" }, listen: false } });
  // The schema the host applied from that declaration: every declared table and the host's `change` table (cursors live
  // in core.source_scopes).
  expect((await h.db.owner.pool.query("select count(*)::int as n from information_schema.tables where table_schema = 'src_github' and table_type = 'BASE TABLE'")).rows[0]?.n).toBe(18);
  expect((await h.db.owner.pool.query("select count(*)::int as n from information_schema.views where table_schema = 'src_github'")).rows[0]?.n).toBe(17);
  const page = await h.host.workers.invoke("github", "source:github.fetch", { account: "acct", scope: "feed:o/r", from: { token: "" }, mode: "live", state: {} }, 15_000, { bound: { connection: "github", account: "acct" } });
  expect(page).toMatchObject({ ok: true, value: { page: { done: true, items: [{ events: [{ kind: "github.resync", resource: "o/r" }] }] } } });
  // The credential was the connection's, added by the host.
  expect(seen[0]?.["authorization"]).toBe("Bearer vendor-token");
});
