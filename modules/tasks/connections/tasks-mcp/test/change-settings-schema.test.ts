// change_settings' declared schema, as `tools/list` serves it: a client that validates against it must keep a connection_tools
// change's fields (name, tools_on, tools_off, all_read, base), never strip them, and must let the kind through.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bridge, parse, rpc } from "./helpers.ts";

const issues = { "WOR-1": { id: "c-1", identifier: "WOR-1", title: "t", status: "todo", description: "d" } };

function fakePaperclip() {
  return (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
    const ref = req.url?.startsWith("/api/issues/") ? decodeURIComponent(req.url.slice("/api/issues/".length).split("/")[0]) : "";
    const send = (x: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(x));
    if (req.url === "/api/agents/me") return send({ id: "me", name: "Aiden", companyId: "co" });
    if (req.method === "GET" && issues[ref]) return send(issues[ref]);
    send([]);
  };
}

/** A client that validates against the declared schema and forwards only its properties (as task tools' own callTool does). */
function prune(value, schema) {
  if (Array.isArray(value)) return value.map((v) => prune(v, schema?.items ?? {}));
  if (value && typeof value === "object") {
    const props = schema?.properties ?? {};
    return Object.fromEntries(Object.entries(value).filter(([k]) => k in props).map(([k, v]) => [k, prune(v, props[k])]));
  }
  return value;
}

async function changeSchema() {
  const tools = (await rpc({ method: "tools/list" })).json.result.tools;
  const tool = tools.find((t) => t.name === "change_settings");
  assert.ok(tool, "change_settings is listed");
  const changes = tool.inputSchema.properties.changes;
  assert.equal(changes.type, "array");
  return changes.items;
}

test("change_settings admits connection_tools and declares its fields, so a schema-validating client keeps them", async () => {
  const change = await changeSchema();
  assert.ok(change.properties.kind.enum.includes("connection_tools"), "the kind is in the enum a client validates against");
  for (const f of ["kind", "name", "tools_on", "tools_off", "all_read", "base"]) assert.ok(change.properties[f], `connection_tools' ${f} is declared`);
  assert.equal(change.properties.name.type, "string");
  assert.equal(change.properties.tools_on.type, "array");
  assert.equal(change.properties.tools_on.items.type, "string");
  assert.equal(change.properties.tools_off.type, "array");
  assert.equal(change.properties.tools_off.items.type, "string");
  assert.equal(change.properties.all_read.type, "boolean");
  assert.equal(change.properties.base.type, "integer");
  assert.equal(change.properties.base.minimum, 0);
  assert.equal(change.additionalProperties, false);
});

test("a connection_tools change survives the declared schema", async () => {
  const change = await changeSchema();
  for (const sent of [
    { kind: "connection_tools", name: "acme", tools_on: ["search"], tools_off: ["create"], base: 3 },
    { kind: "connection_tools", name: "acme", all_read: true },
    { kind: "connection_tools", name: "acme", tools_off: ["wipe"] },
  ]) assert.deepEqual(prune(sent, change), sent, "no connection_tools field is stripped");
  // The tool keeps every change it already served.
  for (const kind of ["setting", "agent", "module", "routine", "rules", "handbook", "unfork", "pin", "marketplace", "grants", "all_skills"]) assert.ok(change.properties.kind.enum.includes(kind), kind);
});

test("change_settings' own call refuses a field connection_tools doesn't declare, as the kernel would", async () => {
  // The call never reaches the kernel: callTool's schema check refuses it first, naming the field.
  const { call } = bridge({ handler: fakePaperclip(), agents: { me: { key: "me", roles: ["kernel.fleet-admin"] } }, task: "task-a", run: "run-a" });
  const bad = parse(await call("change_settings", { changes: [{ kind: "connection_tools", name: "acme", all_reads: true }], why: "the owner asked" }));
  assert.match(String(bad.error), /unexpected key `all_reads`/);
  assert.match(String(parse(await call("change_settings", { changes: [{ kind: "connection_tools", name: "acme", tools_on: "search" }], why: "the owner asked" })).error), /expected array/);
  const ok = parse(await call("change_settings", { changes: [{ kind: "connection_tools", name: "acme", all_read: true }], why: "the owner asked" }));
  assert.doesNotMatch(String(ok.error), /unexpected key|expected (array|integer|string|boolean)/, "a well-formed connection_tools call is not refused by the schema");
});
