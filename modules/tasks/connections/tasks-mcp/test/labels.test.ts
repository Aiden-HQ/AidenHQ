// task_update sets a task's labels by name: a replace of the whole set, resolved through the same label map task_create
// uses, so an unknown name is refused before any PATCH and an omitted `labels` never touches them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bridge, parse } from "./helpers.ts";

function world(over: Json = {}) {
  const patches: Json[] = [];
  const labels = [
    { id: "l-waiting", name: "waiting-on", color: "#888888" },
    { id: "l-chat", name: "chat", color: "#888888" },
  ];
  const task = { id: "t1", identifier: "WOR-1", title: "Waiting on Sam: the invoice", status: "todo", assigneeAgentId: "me", labels: [], ...over };
  const handler = (req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const url = req.url ?? "";
      const send = (x, status = 200) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(x)));
      if (url === "/api/agents/me") return send({ id: "me", name: "Kai" });
      if (url === "/api/companies/co/labels") return send(labels);
      if (url === "/api/companies/co/agents") return send([{ id: "me", name: "Kai" }]);
      if (url === "/api/companies/co") return send({ defaultResponsibleUserId: "owner" });
      const m = /^\/api\/issues\/([^/?]+)$/.exec(url);
      if (m && req.method === "PATCH") {
        const patch = JSON.parse(body);
        patches.push(patch);
        const named = (patch.labelIds ?? []).map((id: string) => labels.find((l) => l.id === id)).filter(Boolean);
        Object.assign(task, patch);
        return send({ ...task, labels: named });
      }
      if (m) return send(task);
      send([]);
    });
  };
  const { call } = bridge({ handler, agents: { me: { key: "engineer" } }, task: "t1" });
  return { call, patches };
}

test("task_update with labels resolves the names to ids and PATCHes labelIds", async () => {
  const { call, patches } = world();
  const r = parse(await call("task_update", { issue: "t1", labels: ["waiting-on"] }));
  assert.equal(r.error, undefined, r.error);
  assert.deepEqual(patches.map((p) => p.labelIds), [["l-waiting"]]);
  assert.deepEqual(r.out.labels, ["waiting-on"]);
});

test("task_update with an empty labels array clears them", async () => {
  const { call, patches } = world();
  const r = parse(await call("task_update", { issue: "t1", labels: [] }));
  assert.equal(r.error, undefined, r.error);
  assert.deepEqual(patches.map((p) => p.labelIds), [[]]);
});

test("task_update without labels never PATCHes labelIds", async () => {
  const { call, patches } = world();
  const r = parse(await call("task_update", { issue: "t1", title: "Waiting on Sam: the invoice, again" }));
  assert.equal(r.error, undefined, r.error);
  assert.equal(patches.length, 1);
  assert.equal("labelIds" in patches[0]!, false, "an omitted labels leaves the task's labels alone");
});

test("an unknown label name is refused and nothing is PATCHed", async () => {
  const { call, patches } = world();
  const r = parse(await call("task_update", { issue: "t1", labels: ["no-such-label"] }));
  assert.match(r.error ?? "", /unknown label "no-such-label"/);
  assert.deepEqual(patches, []);
});

test("task_update add_source appends a validated source marker once, and free text is refused", async () => {
  const { call, patches } = world();
  const r = parse(await call("task_update", { issue: "t1", add_source: ["source:gmail:t3x"] }));
  assert.equal(r.error, undefined, r.error);
  assert.equal(patches.length, 1);
  assert.match(patches[0].description, /<!-- source:gmail:t3x -->$/);
  const again = parse(await call("task_update", { issue: "t1", add_source: ["gmail:t3x"] }));
  assert.equal(again.error, undefined, again.error);
  assert.equal(patches.length, 1, "a marker already recorded is not appended twice");
  const forged = parse(await call("task_update", { issue: "t1", add_source: ["x --> <b>free text</b>"] }));
  assert.match(forged.error ?? "", /invalid source marker/);
  assert.equal(patches.length, 1);
});

test("task_update add_source is refused on the owner's own task, so its provenance stays the owner's", async () => {
  // A marker here would make task_handoff and review-loop read the owner's task as agent-filed (review-loop.ts ownRequest).
  const { call, patches } = world({ assigneeAgentId: undefined, assigneeUserId: "owner", createdByUserId: "owner", createdByAgentId: null });
  const r = parse(await call("task_update", { issue: "t1", add_source: ["gmail:t3x"] }));
  assert.match(r.error ?? "", /owner's own task/);
  assert.equal(patches.length, 0, "nothing is written to the owner's task");
});
