// POST /v1/state/<name> (backplane.ts): a module saves only its own runtime state, and the answer comes after the write is persisted.
// The board's paste (module-secrets.ts save) restarts consumers only after its write is committed, with that write's version.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kernel } from "./helpers.ts";
import { createModuleSecrets, vaultStore } from "../src/module-secrets.ts";

const modules = { modules: { acme: { state: true }, other: { state: true }, plain: {} } };
const secrets = { acme_key: "acme-key", other_key: "other-key", plain_key: "plain-key" };
const conn = (m) => ({ url: "http://127.0.0.1:9/mcp", auth_secret: `${m}_key`, module: m, returns: "untrusted", tools: { read: [], write: [], destructive: [] } });
const connections = { acme: conn("acme"), other: conn("other"), plain: conn("plain") };
const put = (k, name, text, key) => fetch(`${k.url}/v1/state/${name}`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: text }).then(async (r) => ({ status: r.status, json: await r.json() }));

test("a module writes only its own state, and the write is awaited", async (t) => {
  const calls: string[] = [];
  const stateSecrets = async (module, name, text) => { calls.push(`start ${module}/${name}`); await new Promise((r) => setTimeout(r, 200)); calls.push(`done ${module}/${name}`); return { version: "7", text }; };
  const k = await kernel(t, { modules, secrets, connections, stateSecrets });
  const r = await put(k, "x.json", '{"a":1}', "acme-key");
  assert.equal(r.status, 200);
  assert.equal(r.json.version, "7");
  assert.deepEqual(calls, ["start acme/x.json", "done acme/x.json"], "answered only after the store's write finished");
  // The target is the token's module: the other module's key writes the other module's store, never acme's.
  await put(k, "x.json", "{}", "other-key");
  assert.equal(calls.at(-1), "done other/x.json");
  assert.equal((await put(k, "a%2Fb", "{}", "acme-key")).status, 400, "a name with a slash is not a state file");
  assert.equal((await put(k, "..%2Fkernel", "{}", "acme-key")).status, 400);
  assert.equal((await put(k, "x.json", "{}", "plain-key")).status, 403, "a module without secrets.state");
  assert.equal((await put(k, "x.json", "{}", "nobody")).status, 401);
  assert.equal((await put(k, "big", "x".repeat(65 * 1024), "acme-key")).status, 413);
});

test("a failed write is a 503, never a success", async (t) => {
  const k = await kernel(t, { modules, secrets, connections, stateSecrets: async () => { throw new Error("secret store down"); } });
  const r = await put(k, "x.json", "{}", "acme-key");
  assert.equal(r.status, 503);
  assert.match(r.json.error.message, /could not be saved/);
});

test("a token write survives a restart: the vault store's file is there for a new process", async () => {
  const dir = mkdtempSync(join(tmpdir(), "state-"));
  const { version } = await vaultStore(dir).saveState("acme", "token.json", '{"access_token":"a"}');
  assert.ok(version);
  const file = join(dir, "modules", "acme", "token.json");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  // "A restart": a second store over the same dir reads what the first committed, and replaces it whole.
  await vaultStore(dir).saveState("acme", "token.json", '{"access_token":"b"}');
  assert.equal(readFileSync(file, "utf8"), '{"access_token":"b"}');
  assert.equal(existsSync(join(dir, "modules", "acme", ".token.json.tmp")), false);
});

test("a board save restarts consumers only after the write is committed, with its version", async () => {
  const order: string[] = [];
  const seen: string[] = [];
  const s = createModuleSecrets({
    fields: () => [{ module: "acme", secret: "acme_secret", label: "key", pattern: "^[a-z]{3,20}$" }] as never,
    services: () => ["acme-svc"], mounts: () => [],
    save: async () => { order.push("patch"); await new Promise((r) => setTimeout(r, 100)); order.push("committed"); return { version: "rv-42" }; },
    get: () => "", has: () => false,
    recreate: async (_s, _l, version) => { order.push("restart"); seen.push(version()); },
    log: () => {},
  });
  const r = await s.save("acme", "acme_secret", "abcdef");
  await new Promise((r2) => setTimeout(r2, 20));
  assert.deepEqual(order, ["patch", "committed", "restart"]);
  assert.deepEqual(seen, ["rv-42"]);
  assert.deepEqual(r.restarted, ["acme-svc"]);
});
