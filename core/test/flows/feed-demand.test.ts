import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fedEntries, required } from "../../src/sources/index.ts";
import { decl as telegramDecl } from "../../modules/telegram/src/source.ts";
import { decl as whatsappDecl } from "../../modules/whatsapp/src/source.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

// Consumer-declared feed demand: a module's `feeds` turns a source's stream on with bulk ingest off, only where the module could
// read that connection; removing the module turns it off again.

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
}, 30_000);

const SOURCE = `import { defineModule } from "@aidenhq/core-sdk";
const decl = {
  name: "fed",
  tables: [{ name: "message", key: ["id"], cols: { id: "text" }, requiredBy: ["feeds"] }, { name: "users", key: ["user_id"], cols: { user_id: "text" }, open: true, requiredBy: ["feeds"] }],
  cursor: "time",
  historyDays: 0,
  everyMs: 3_600_000,
};
export default defineModule({
  ops: {
    source: (rest: string) => {
      const op = rest.slice(rest.indexOf(".") + 1);
      if (op === "decl") return { decl, listen: false };
      if (op === "scopes") return [{ scope: "feed:o/r", retire: "keep", historyDays: 0, everyMs: 3_600_000, requiredBy: ["feeds"] }];
      throw new Error("no op " + op);
    },
  },
});
`;
const manifest = (name: string, extra: string) => `protocol: 2\nversion: 1.0.0\ncore: ^3.13.0\nname: ${name}\ntitle: ${name}\ndescription: A test module.\n${extra}`;

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "ahq-feeds-"));
  const put = (name: string, body: string, files: Record<string, string> = {}) => {
    mkdirSync(join(root, name, "src"), { recursive: true });
    mkdirSync(join(root, name, "agents", "reader"), { recursive: true });
    writeFileSync(join(root, name, "agents", "reader", "AGENTS.md"), "Read the feed.\n");
    writeFileSync(join(root, name, "manifest.yaml"), manifest(name, body));
    for (const [f, text] of Object.entries(files)) writeFileSync(join(root, name, f), text);
  };
  put("feedsrc", "worker: { entry: src/main.ts }\nconnections:\n  feedsrc:\n    transport: { kind: worker }\n    tools: { read: [look] }\nsources:\n  fed: { connection: feedsrc }\n", { "src/main.ts": SOURCE });
  // Declares the feed and its agent reads the connection.
  put("granted", "feeds: [feedsrc.feed]\nagents:\n  reader:\n    name: Reader\n    description: Reads the feed.\n    connections:\n      feedsrc: read\n");
  // Declares the feed and reads nothing.
  put("bare", "feeds: [feedsrc.feed]\n");
  put("plain", "");
  h = await hostWorld({ dirs: { official: root }, livenessMs: 30_000 });
  const w = h;
  const scopes = async () => (await w.q("select scope from core.source_scopes where source = 'fed' and state <> 'retired' order by scope")).map((r) => String(r.scope));
  const reconcile = async () => {
    const accounts = await w.q("select account from core.source_accounts where source = 'fed'");
    for (const a of accounts) await w.core.sources?.reconcile(w.ws, "fed", String(a.account));
  };
  await until("the source's account connects", async () => (await w.q("select 1 from core.source_accounts where source = 'fed'")).length > 0, 30_000);
  return { w, scopes, reconcile };
}

const off = async (w: HostWorld, module: string) => {
  const subject = { kind: "module" as const, module };
  const cur = (await w.core.settings.read(w.ws, [subject]))[0];
  const r = await w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject, value: { on: false }, base: cur?.rev ?? 0 }], "board");
  if ("code" in r) throw new Error(`${r.code}: ${r.why}`);
};

test("a module that declares a feed it can read turns the stream on with bulk ingest off, and removing it turns it off", async () => {
  const { w, scopes, reconcile } = await setup();
  await reconcile();
  expect(await scopes()).toEqual(["feed:o/r"]);
  await off(w, "granted");
  await until("the module is off", async () => !w.host.registry.modules.has("granted"));
  await reconcile();
  expect(await scopes()).toEqual([]);
}, 60_000);

test("a feed declared by a module that cannot read the connection turns on nothing, and a module with no declaration none", async () => {
  const { w, scopes, reconcile } = await setup();
  await off(w, "granted");
  await until("the module is off", async () => !w.host.registry.modules.has("granted"));
  expect(w.host.registry.modules.has("bare")).toBe(true);
  await reconcile();
  expect(await scopes()).toEqual([]);
}, 60_000);

test("a feed counts through a subscription on the connection, and an open table of the source needs no read", async () => {
  const { w } = await setup();
  const ws = w.ws;
  const isOpen = (c: string, s: string) => c === "feedsrc" && s === "users";
  const entries = (demands: Parameters<typeof fedEntries>[2]) => w.core.store.tx((tx) => fedEntries(tx, ws, demands, isOpen));
  expect(await entries([{ module: "bare", feeds: ["feedsrc.feed"], subscribes: [] }])).toEqual([]);
  expect(await entries([{ module: "bare", feeds: ["feedsrc.feed"], subscribes: ["feedsrc"] }])).toEqual(["feedsrc.feed"]);
  expect(await entries([{ module: "bare", feeds: ["feedsrc.feed"], subscribes: ["*"] }])).toEqual(["feedsrc.feed"]);
  expect(await entries([{ module: "bare", feeds: ["feedsrc.feed"], subscribes: ["other"] }])).toEqual([]);
  expect(await entries([{ module: "bare", feeds: ["feedsrc.users", "feedsrc.feed"], subscribes: [] }])).toEqual(["feedsrc.users"]);
  // A module whose agent holds a read grant on the connection counts.
  expect(await entries([{ module: "granted", feeds: ["feedsrc.feed"], subscribes: [] }])).toEqual(["feedsrc.feed"]);
}, 60_000);

test("required(): `feeds` follows the declared streams of the source, `feeds:<stream>` a named one, other names keep working", () => {
  const base = { bulk: false, features: new Set<string>(), appSource: false };
  const fed = new Set(["feed", "users"]);
  expect(required(["feeds"], { ...base, fed }, "feed")).toBe(true);
  expect(required(["feeds"], { ...base, fed }, "message")).toBe(false);
  expect(required(["feeds"], { ...base, fed: new Set() }, "feed")).toBe(false);
  expect(required(["feeds"], base, "feed")).toBe(false);
  expect(required(["feeds"], { ...base, fed })).toBe(false);
  expect(required(["feeds:users", "feeds:message"], { ...base, fed }, "chats")).toBe(true);
  expect(required(["feeds:message"], { ...base, fed }, "chats")).toBe(false);
  expect(required(["intake", "feeds"], { ...base, features: new Set(["intake"]) }, "feed")).toBe(true);
  expect(required(["intake", "feeds"], { ...base, fed }, "feed")).toBe(true);
  expect(required(["feeds"], { ...base, bulk: true }, "feed")).toBe(true);
  expect(required(["feeds"], { ...base, appSource: true }, "feed")).toBe(true);
  expect(required([], { ...base, fed }, "feed")).toBe(false);
  expect(required(undefined, { ...base, fed }, "feed")).toBe(false);
});

test("only people tables are open: a module with no read of the connection, whatever else it may read, turns on no message or chat storage", async () => {
  const { w } = await setup();
  const open = (connection: string, stream: string) => [["telegram_account", telegramDecl], ["whatsapp_account", whatsappDecl]].some(([c, d]) => c === connection && (d as typeof telegramDecl).tables.some((t) => t.name === stream && t.open === true));
  for (const [c, d] of [["telegram_account", telegramDecl], ["whatsapp_account", whatsappDecl]] as const) expect(d.tables.filter((t) => t.open === true).map((t) => t.name)).toEqual(["users"]);
  // `bare` holds no subscription or agent grant on the connection (warehouse.read reaches only open tables).
  const feeds = ["telegram_account.message", "telegram_account.chat", "whatsapp_account.message", "whatsapp_account.chat", "telegram_account.users"];
  expect(await w.core.store.tx((tx) => fedEntries(tx, w.ws, [{ module: "bare", feeds, subscribes: [] }], open))).toEqual(["telegram_account.users"]);
}, 60_000);
