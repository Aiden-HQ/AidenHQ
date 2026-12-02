// Security work pushes and opens PRs only where the owner allowed security PRs (security-prs.ts): a code host PR filed on a
// task under the security agent's is refused on a repo set off, goes through on one set on, and other work is untouched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { serveExecutor } from "../sdk/src/executor.ts";
import { parseRepos } from "../sdk/src/maintained-repos.ts";
import { createSecurityPrs, SECURITY_ROLE } from "../src/security-prs.ts";
import { kernel, serve } from "./helpers.ts";

// TASK-ENG (the Engineer's, made by the Steward) sits under TASK-SEC (made by the security agent); TASK-OTHER under the owner's.
const issues: Record<string, { id: string; parentId?: string; description?: string; createdByAgentId?: string; assigneeAgentId?: string }> = {
  "TASK-SEC": { id: "TASK-SEC", createdByAgentId: "ag-vik", assigneeAgentId: "ag-steward" },
  "TASK-ENG": { id: "TASK-ENG", parentId: "TASK-SEC", createdByAgentId: "ag-steward", assigneeAgentId: "ag-eng" },
  "TASK-OTHER": { id: "TASK-OTHER", createdByAgentId: "ag-steward", assigneeAgentId: "ag-eng" },
  // Placed at the top level by the control plane, but asked to be under TASK-SEC (requested-parent.ts): still security work.
  "TASK-PLACED": { id: "TASK-PLACED", description: "<!-- aidenhq:requested-parent:TASK-SEC -->\n\nbrief", createdByAgentId: "ag-steward", assigneeAgentId: "ag-eng" },
};
const agents = { "ag-vik": { key: "vik", roles: [SECURITY_ROLE] }, "ag-steward": { key: "steward", roles: [] }, "ag-eng": { key: "eng", roles: [] } };
// The Maintainer's list as compile hands it to the kernel: each entry's security_prs (default off).
const listed = Object.fromEntries(parseRepos(JSON.stringify(["acme-co/off", { repo: "acme-co/on", security_prs: true }, { repo: "acme-agents/held", security_prs: false }])).map((r) => [r.repo, r.security_prs]));

test("security_prs defaults off and parses as a boolean", () => {
  assert.deepEqual(listed, { "acme-co/off": false, "acme-co/on": true, "acme-agents/held": false });
  assert.throws(() => parseRepos(JSON.stringify([{ repo: "a/b", security_prs: "yes" }])), /security_prs must be true or false/);
});

test("the chain decides: security work reaches only allowed repos; an explicit entry beats the fleet org; other work is untouched", async () => {
  const gate = createSecurityPrs({ issue: async (id) => issues[id], agents: () => agents, listed: () => listed, agentsOrgs: () => ["acme-agents"] });
  assert.match(String(await gate.refusal("TASK-ENG", ["acme-co/off"])), /Security fix PRs are off for acme-co\/off/);
  assert.match(String(await gate.refusal("TASK-ENG", ["acme-co/unlisted"])), /Security fix PRs are off for acme-co\/unlisted/);
  assert.equal(await gate.refusal("TASK-ENG", ["Acme-Co/On"]), undefined);
  assert.equal(await gate.refusal("TASK-ENG", ["acme-agents/app"]), undefined, "the fleet's own repos take them");
  assert.match(String(await gate.refusal("TASK-ENG", ["acme-agents/held"])), /acme-agents\/held/, "the Maintainer entry wins over the org");
  // A task naming an allowed repo beside a refused one is told only the refused one is off, so the allowed fix still goes ahead.
  const mixed = String(await gate.refusal("TASK-ENG", ["acme-co/on", "acme-co/off"]));
  assert.match(mixed, /Security fix PRs are off for acme-co\/off \(/);
  assert.doesNotMatch(mixed, /acme-co\/on/);
  assert.match(mixed, /work in any other repository named by the task goes ahead as usual$/);
  assert.equal(await gate.refusal("TASK-OTHER", ["acme-co/off"]), undefined);
  assert.match(String(await gate.refusal("TASK-PLACED", ["acme-co/off"])), /Security fix PRs are off for acme-co\/off/);
  // An unreadable task never lets security work through: the filing is refused retryably.
  const down = createSecurityPrs({ issue: async () => { throw new Error("502"); }, agents: () => agents, listed: () => listed, agentsOrgs: () => [] });
  await assert.rejects(down.refusal("TASK-ENG", ["acme-co/off"]), { status: 503 });
});

test("a github.pr filing under the security agent's task is refused on an off repo, filed on an on repo", async (t) => {
  let repo = "acme-co/off";
  const gate = createSecurityPrs({ issue: async (id) => issues[id], agents: () => agents, listed: () => listed, agentsOrgs: () => ["acme-agents"] });
  let handler: (req: unknown, res: unknown) => Promise<boolean> = async () => false;
  const ex = (await serve(async (req: any, res: any) => { if (!(await handler(req, res))) res.writeHead(404).end(); })) as { url: string; s: { close(): void; closeAllConnections?(): void } };
  t.after(() => { ex.s.closeAllConnections?.(); ex.s.close(); });
  const executor = { url: `${ex.url}/aidenhq/v1/executor`, auth_secret: "github_service_key" };
  const k = await kernel(t, { secrets: { github_service_key: "gh-key" }, writes: { "github.pr": { module: "github", floor: 1, tools: [], executor } }, securityPrs: gate.refusal } as never);
  handler = serveExecutor({ plan: async () => ({ args: {}, targets: { [`${repo} fix`]: { repo, ref: "fix", commit: null } } }), execute: async () => ({ ok: true, text: "opened" }) }, { key: "gh-key", kernelUrl: k.url }) as never;
  const who = (task: string) => ({ kind: "run", job: "jw:github.pr", agent: "ag-eng", task, roles: [], tools: {}, writes: ["github.pr"], key: "eng" }) as never;
  await assert.rejects(k.writes.request(who("TASK-ENG"), { kind: "github.pr", args: {} }), { status: 422, code: "security_prs_off" });
  assert.equal((await k.writes.request(who("TASK-OTHER"), { kind: "github.pr", args: {} })).kind, "github.pr", "other work files as before");
  repo = "acme-co/on";
  assert.equal((await k.writes.request(who("TASK-ENG"), { kind: "github.pr", args: {} })).kind, "github.pr");
});
