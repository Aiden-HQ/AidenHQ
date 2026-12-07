// task_team: its list is how a delegator picks an agent by its routing text (kernel/src/backplane.ts DIRECTORY). A runner
// Engineer is listed in `engineers`, and carries its description there too: an instance may override that text.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bridge, parse } from "./helpers.ts";

test("task_team lists a runner Engineer with its description, as the reports carry theirs", async () => {
  const agents = [
    { id: "me", name: "Mina", reportsTo: null },
    { id: "eng", name: "Kenji", reportsTo: "me", metadata: { runnerEngine: true, engine: "codex" } },
    { id: "cos", name: "Aiden", reportsTo: "me" },
  ];
  const handler = async (req, res) => {
    const send = (status, x) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(x));
    if (req.url === "/api/agents/me") return send(200, { id: "me", name: "Mina", companyId: "co" });
    if ((req.url ?? "").startsWith("/api/companies/") && req.url!.endsWith("/agents")) return send(200, agents);
    send(200, []);
  };
  const { call } = bridge({
    handler,
    agents: { me: { key: "assistant" }, eng: { key: "engineer", description: "Fixes this instance's fork of the product." }, cos: { key: "chief-of-staff", description: "Runs the fleet." } },
    agent: "me",
    task: "cur",
  });
  const { out } = parse(await call("task_team", {}));
  const eng = out.engineers.find((e) => e.name === "Kenji");
  assert.deepEqual([eng.name, eng.description], ["Kenji", "Fixes this instance's fork of the product."]);
  assert.equal(out.reports.find((r) => r.name === "Aiden").description, "Runs the fleet.");
});
