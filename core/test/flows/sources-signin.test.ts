import { afterEach, expect, test } from "bun:test";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIdentity } from "../../src/identity/index.ts";
import { netPolicy } from "../../src/modhost/index.ts";
import { oauthServer } from "../fakes/oauth-server.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

let h: HostWorld | undefined;
let vendor: ReturnType<typeof oauthServer> | undefined;
afterEach(async () => {
  await h?.close();
  await vendor?.stop();
  h = undefined;
  vendor = undefined;
});

// A module whose source reads a connection the owner signs in to (the fake vendor), written at test start because the
// manifest carries the vendor's port. Its fetch lists one item, so a first pass leaves a row.
function sourceModule(base: string): string {
  const root = mkdtempSync(join(tmpdir(), "ahq-srcsignin-"));
  const dir = join(root, "signedsrc");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "manifest.yaml"),
    `protocol: 2
name: signedsrc
title: Signed source
description: A source on a connection the owner signs in to.
worker: { entry: src/main.ts }
connections:
  signed: { transport: { kind: mcp, url: "${base}/mcp", auth: { oauth: { register: dynamic, scopes: { always: [read] } } } }, accounts: many, tools: { read: [ping] } }
signins:
  - { id: signed, label: Signed, connection: signed, route: {}, missing: not connected, stopped: stopped }
sources:
  polled: { connection: signed }
`,
  );
  writeFileSync(
    join(dir, "src", "main.ts"),
    `import { defineModule } from "@aidenhq/core-sdk";
const decl = { name: "polled", tables: [{ name: "item", key: ["id"], cols: { id: "text" }, requiredBy: ["signedsrc"] }], cursor: "time", overlapMs: 0, historyDays: 0, everyMs: 60_000 };
export default defineModule({
  ops: {
    source: (rest, input, ctx) => {
      const op = rest.slice(rest.indexOf(".") + 1);
      if (op === "decl") return { decl };
      if (op === "scopes") return [{ scope: "all", retire: "keep", requiredBy: ["signedsrc"] }];
      if (op === "start") return { kind: "time", high: new Date().toISOString() };
      if (op === "fetch") return { page: { items: [{ at: new Date().toISOString(), table: "item", row: { id: ctx.call.bound?.account ?? "?" } }], done: true, next: { kind: "time", high: new Date().toISOString() } } };
      throw new Error("no op " + op);
    },
  },
});
`,
  );
  return root;
}

test("a completed sign-in starts its account's source, and a disconnect stops it", async () => {
  vendor = oauthServer({});
  const v = vendor;
  h = await hostWorld({
    dirs: { official: sourceModule(v.base) },
    http: true,
    net: netPolicy({ allow: [`127.0.0.1:${v.port}`], allowHttp: true, lookup: async () => [{ address: "127.0.0.1", family: 4 }] }),
  });
  const w = h;
  const http = w.core.http;
  if (!http) throw new Error("no http listener");
  // The owner signs in to the kernel for real (password and TOTP), then signs the connection in through the vendor.
  const id = createIdentity(w.core.store, () => "test-secret-0123456789-0123456789-0123456789");
  await w.db.owner.tx((tx) => tx.query("delete from core.users where id = $1", [w.ownerId]));
  const owner = { email: "owner@example.com", name: "Owner", password: "correct horse battery" };
  const user = await id.signUp(w.ws, owner);
  if (typeof user !== "string") throw new Error(user.why);
  const enrolled = await id.enrollTotp(owner);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const signedIn = await id.signIn({ ...owner, totp: await createOTP(base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "")).totp() });
  if (!("cookie" in signedIn)) throw new Error(signedIn.why);
  const post = (path: string, body: unknown) => fetch(`${http.url}${path}`, { method: "POST", headers: { cookie: signedIn.cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
  const accounts = () => w.q("select account, disconnected_at is null as on from core.source_accounts where workspace_id = $1 and source = 'polled' order by account", [w.ws]);

  // Before any sign-in no source account exists, however many passes run.
  await w.core.pass();
  expect(await accounts()).toEqual([]);

  const started: unknown = await (await post("/c/signed/auth/start", {})).json();
  if (typeof started !== "object" || started === null || !("url" in started) || typeof started.url !== "string") throw new Error(`start failed: ${JSON.stringify(started)}`);
  const back = new URL((await fetch(started.url, { redirect: "manual" })).headers.get("location") ?? "");
  expect((await fetch(`${http.url}${back.pathname}${back.search}`, { redirect: "manual" })).status).toBe(200);

  // The sign-in's account is connected and its scope's first pass runs, writing through the source's own fetch.
  await until(
    "the signed-in account's first pass committed",
    async () => {
      await w.core.pass();
      const rows = await w.q("select id from src_polled.item where workspace_id = $1", [w.ws]);
      return rows.length > 0 ? rows : undefined;
    },
    20_000,
  );
  expect(await accounts()).toEqual([{ account: "default", on: true }]);
  expect((await w.q("select state from core.source_scopes where workspace_id = $1 and source = 'polled'", [w.ws]))[0]?.state).toBe("live");

  // The owner disconnects the account: its source stops.
  expect(await (await post("/c/signed/auth/disconnect", { account: "default" })).json()).toMatchObject({ ok: true });
  await until("the account is disconnected", async () => {
    await w.core.pass();
    const a = await accounts();
    return a[0]?.on === false ? a : undefined;
  });
});
