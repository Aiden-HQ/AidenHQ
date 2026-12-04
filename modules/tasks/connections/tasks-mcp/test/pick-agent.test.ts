// Assignee lookup: task_create and task_delegate suggest only agents the kernel's delegation rule accepts, so a suggested
// or re-typed key never passes lookup and is then refused by the write (kernel/src/outcomes.ts delegateIds).
import { test } from "node:test";
import assert from "node:assert/strict";
import { bridge, parse } from "./helpers.ts";

function world() {
  const created = [];
  const handler = (req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const url = req.url ?? "";
      const send = (x, code = 200) => ((res.statusCode = code), res.setHeader("content-type", "application/json"), res.end(JSON.stringify(x)));
      if (url === "/api/agents/me") return send({ id: "me", name: "Iris" });
      if (url.endsWith("/agents")) return send([
        { id: "me", name: "Iris", metadata: { setupKey: "aidenhq:devops-engineer" }, status: "idle" },
        { id: "eng", name: "Kai", metadata: { setupKey: "aidenhq:engineer-openrouter" }, status: "idle" },
        { id: "app", name: "Vela", metadata: { setupKey: "aidenhq:app-owner" }, status: "idle" },
        { id: "steward", name: "Fleet Steward", metadata: { setupKey: "aidenhq:fleet-steward" }, status: "idle" },
        // A hidden local agent whose display name is the allowed agent's key: the key must still resolve to the allowed agent.
        { id: "decoy", name: "app-owner", metadata: { setupKey: "aidenhq:local-decoy" }, status: "idle" },
      ]);
      if (req.method === "POST" && url.endsWith("/issues")) return (created.push(JSON.parse(body)), send({ id: "new", identifier: "WOR-9", title: "t", status: "todo" }));
      if (url.startsWith("/api/issues/")) return send({ id: "cur", identifier: "WOR-5", title: "t", status: "in_progress", assigneeAgentId: "me", parentId: null });
      send([]);
    });
  };
  // The DevOps Engineer may hand work to the app's owner and the Engineer; the Fleet Steward is outside its set.
  const agents = {
    me: { key: "devops-engineer", delegates: ["me", "app", "eng"] },
    eng: { key: "engineer-openrouter", graded: true },
    app: { key: "app-owner" },
    steward: { key: "fleet-steward" },
  };
  return { created, call: bridge({ handler, agents, agent: "me", task: "cur" }).call };
}

test("task_create's miss offers only agents the write accepts, and names an existing one outside that set", async () => {
  const { created, call } = world();
  const miss = parse(await call("task_create", { title: "t", description: "d", marker: "miss-one", assignee: "devops" }));
  assert.match(miss.error, /not an agent here/);
  assert.match(miss.error, /app-owner/);
  assert.match(miss.error, /engineer-openrouter/);
  assert.doesNotMatch(miss.error, /fleet-steward/, "a key outside the set is never suggested");
  assert.equal(created.length, 0);
  // A real agent that is not one this agent may assign to is told that, instead of the write refusing it later.
  const outside = parse(await call("task_create", { title: "t", description: "d", marker: "miss-two", assignee: "Fleet Steward" }));
  assert.match(outside.error, /not one you can assign work to/);
  assert.match(outside.error, /app-owner/);
  assert.equal(created.length, 0);
  // An exact key among the allowed agents wins over a hidden agent's display name, so a suggested key always resolves.
  const hidden = parse(await call("task_create", { title: "t", description: "d", marker: "miss-hidden", assignee: "app-owner" }));
  assert.equal(hidden.error, undefined, hidden.error);
  assert.equal(created.at(-1).assigneeAgentId, "app");
  // A key outside the set is refused even when an eligible agent carries it as a display name: the work never goes there.
  const shaped = parse(await call("task_create", { title: "t", description: "d", marker: "miss-shaped", assignee: "local-decoy" }));
  assert.match(shaped.error, /not one you can assign work to/);
  // `fleet-steward` is a real agent's key outside the set, and a decoy's name too: refused, not handed to the decoy.
  const steal = parse(await call("task_create", { title: "t", description: "d", marker: "miss-steal", assignee: "fleet-steward" }));
  assert.match(steal.error, /not one you can assign work to/);
  assert.equal(created.length, 1, "only the one allowed write created a task");
  // A suggested key works.
  const ok = parse(await call("task_create", { title: "t", description: "d", marker: "miss-three", assignee: "app-owner" }));
  assert.equal(ok.error, undefined, ok.error);
  assert.equal(created.at(-1).assigneeAgentId, "app");
});

test("task_delegate's miss offers only agents the write accepts, and names an existing one outside that set", async () => {
  const { created, call } = world();
  const miss = parse(await call("task_delegate", { agent: "kaia", title: "t", description: "d", deliverable: { kind: "pr", ref: "acme/app" }, rubric: ["a", "b", "c"] }));
  assert.match(miss.error, /not an agent here/);
  assert.match(miss.error, /app-owner/);
  assert.doesNotMatch(miss.error, /fleet-steward/);
  assert.equal(created.length, 0);
  const outside = parse(await call("task_delegate", { agent: "Fleet Steward", title: "t", description: "d", deliverable: { kind: "pr", ref: "acme/app" }, rubric: ["a", "b", "c"] }));
  assert.match(outside.error, /not one you can assign work to/);
  assert.equal(created.length, 0);
  const ok = parse(await call("task_delegate", { agent: "app-owner", title: "t", description: "d", deliverable: { kind: "pr", ref: "acme/app" }, rubric: ["a", "b", "c"] }));
  assert.equal(ok.error, undefined, ok.error);
  assert.equal(created.at(-1).assigneeAgentId, "app");
});
