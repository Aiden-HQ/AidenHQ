import { afterAll, beforeAll, expect, test } from "bun:test";
import { SandboxId, WorkspaceId, type AgentId, type Principal } from "../../src/kinds/index.ts";
import { reportStatus } from "../../src/modhost/index.ts";
import { recordPolicy, type NewPolicy } from "../../src/policy/index.ts";
import { itemOwner } from "../../src/work/index.ts";
import type { ReviewHook } from "../../src/writes/index.ts";
import { loopWorld, type LoopWorld } from "../loop-world.ts";
import { until } from "../until.ts";

// Every execution path applies the request step: an agent box's kernel tools (`runCore`), its `ask`
// (`askLater`), web and connection tools; a write is rechecked at claim from what was stored with it; work for someone other
// than the owner never opens an owner decision; and revocation runs where an agent, a connection or a grant goes. Lane 0's
// rules are stubs (a bound run is offered only its reply, background work keeps today's rules), so the seams show here.

let l: LoopWorld;
let review: ReviewHook = async () => ({ decision: "approve", reason: "fine" });
beforeAll(async () => {
  l = await loopWorld({ manualBoxes: true, executor: { execute: async () => ({ outcome: "delivered", result: "ok" }) }, review: (r) => review(r) });
}, 60_000);
afterAll(async () => {
  await l?.close();
}, 30_000);

const asker: Principal = { subject: { issuer: "slack:T1", id: "U9" }, represents: null, org: null, email: null, team: false, verifiedAt: null, delegation: null };
const policy = (agent: AgentId, kind: NewPolicy["kind"], uses: NewPolicy["uses"] = []) =>
  l.tx((w) =>
    recordPolicy(w.tx, w.ws, { kind, provenance: kind === "background" ? "filing" : "claim", principal: asker, agent, offer: kind === "background" ? null : { name: "help", version: 1 }, uses, gate: "none", context: "conversation", conversation: `c:${crypto.randomUUID()}`, budget: { sender: "slack:T1:U9", conversation: null } }),
  );

// An agent whose attempt on a task waits on its agent box, and the caller its MCP calls come from.
async function onBox(key: string) {
  const agent = await l.agent(key);
  await l.tool(agent, "gh", "pr_read");
  await l.tool(agent, "gh", "pr_comment", { access: "write", fenced: false, schema: { type: "object", properties: { body: { type: "string" } } } });
  await l.tool(agent, "gh", "pr_close", { access: "destructive", fenced: false });
  await l.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'web', 'search') on conflict do nothing", [l.ws, agent]);
  const task = await l.task(agent, { title: "Look into it" });
  const row = await until("the run waits on its box", async () => (await l.q("select s.id, s.work_item from core.sandboxes s join core.attempts a on a.task_id = s.task_id and a.waiting->>'name' = s.wait where s.task_id = $1 and s.spec->>'mode' = 'agent'", [task]))[0]);
  const item = String(row.work_item);
  const owner = await l.core.store.tx((tx) => itemOwner(tx, WorkspaceId.parse(l.ws), item));
  const ac = l.core.agentCalls;
  const ref = owner.ref;
  if (!ref || !ac) throw new Error("no attempt or no agent calls");
  const caller = { ws: WorkspaceId.parse(l.ws), sandbox: SandboxId.parse(row.id), gen: 1, kind: "session" as const, ref, item, untrusted: false, envelope: null };
  // The attempt's own policy, as admission (L8) or a background filing (L1) will set it.
  const bind = (p: string | null, ask: string | null = null) => l.q("update core.attempts set policy_id = $2, ask_id = $3 where id = $1", [ref.attempt, p, ask]);
  return { agent, task, call: (tool: string, args: Record<string, unknown>) => ac.call(caller, tool, args), bind };
}

test("runCore, askLater and web reach the request step", async () => {
  const b = await onBox("paths");
  const p = await policy(b.agent, "service");
  await b.bind(p.id);
  for (const [tool, args] of [["core__task_list", {}], ["core__ask", { question: "Which venue?" }], ["web__search", { query: "venues" }], ["gh__pr_read", { q: "x" }]] as const) {
    expect({ tool, text: (await b.call(tool, args)).text }).toEqual({ tool, text: expect.stringContaining("not_offered") });
  }
  // The refused `ask` asked no one.
  expect(await l.q("select 1 from core.tasks where parent_id = $1", [b.task])).toEqual([]);
  // Unbound again, the same calls run as today.
  await b.bind(null);
  expect((await b.call("core__task_list", {})).text).not.toContain("error:");
  expect((await b.call("gh__pr_read", { q: "x" })).text).toContain("read gh.pr_read");
}, 60_000);

test("under a policy an escalation or hold refuses and opens no decision", async () => {
  const b = await onBox("nocard");
  await b.bind((await policy(b.agent, "background")).id);
  review = async () => ({ decision: "escalate", reason: "the owner should look" });
  try {
    const out = await b.call("gh__pr_close", { q: "1" });
    expect(out.text).toContain("review_refused");
  } finally {
    review = async () => ({ decision: "approve", reason: "fine" });
  }
  expect(await l.q("select 1 from core.decisions where task_id = $1", [b.task])).toEqual([]);
  expect(await l.q("select state from core.writes where task_id = $1", [b.task])).toEqual([{ state: "refused" }]);
}, 60_000);

test("a write stores its policy, ask and capability version and is re-authorized from them at claim", async () => {
  const b = await onBox("stored");
  const bg = await policy(b.agent, "background");
  const ask = (await l.q("insert into core.asks (workspace_id, key, first_position, policy_id, principal, conversation, message, at) values ($1, 'slack|T1:C1:9.0', 1, $2, $3, 'c', 'm', now()) returning id", [l.ws, bg.id, JSON.stringify(asker)]))[0]?.id;
  await b.bind(bg.id, ask);
  await l.q("update core.tools set outside = $2 where workspace_id = $1 and connection = 'gh' and tool = 'pr_close'", [l.ws, JSON.stringify({ version: 3, max: "team", credential: "owner", release: "conversation", consequential: false, transitions: [], args: {}, releases: "x", result: {} })]);
  // Between intent and claim the stored write is moved under a bound policy that is then revoked: the claim decides on the stored row.
  const bound = await policy(b.agent, "service");
  await l.q("update core.request_policies set revoked_at = now() where id = $1", [bound.id]);
  review = async (r) => (await l.q("update core.writes set policy_id = $2 where id = $1", [r.write.id, bound.id]), { decision: "approve", reason: "fine" });
  try {
    expect((await b.call("gh__pr_close", { q: "2" })).text).toContain("request_revoked");
  } finally {
    review = async () => ({ decision: "approve", reason: "fine" });
  }
  expect(await l.q("select policy_id, ask_id, capability_version from core.writes where task_id = $1", [b.task])).toEqual([{ policy_id: bound.id, ask_id: ask, capability_version: 3 }]);
  // A background write that keeps its policy goes out under today's rules.
  expect((await b.call("gh__pr_comment", { body: "looked" })).text).not.toContain("error:");
  expect(await l.q("select policy_id from core.writes where task_id = $1 and tool = 'pr_comment'", [b.task])).toEqual([{ policy_id: bg.id }]);
}, 60_000);

test("revokePolicies runs on agent disable, connection disable and grant removal", async () => {
  const agent = await l.agent("revoked");
  const cal = "cal";
  await l.db.owner.pool.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'cal', 'official', 'd', 'loaded') on conflict do nothing", [l.ws]);
  await l.db.owner.pool.query(`insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'cal', 'cal', '{"kind":"mcp"}', 'connected') on conflict do nothing`, [l.ws]);
  await l.tool(agent, cal, "slots");
  await l.tool(agent, cal, "book", { access: "write" });
  const uses = (name: string) => [{ name, version: 1, tier: "anyone" as const, release: "conversation" as const, consequential: false, transitions: [] }];
  const live = async (id: string) => (await l.q("select revoked_at is null as live from core.request_policies where id = $1", [id]))[0]?.live;
  const save = async (subject: Record<string, unknown>, value: unknown) => {
    const [cur] = await l.core.settings.read(l.ws, [subject as never]);
    return l.core.settings.save(l.ws, { changes: [{ subject: subject as never, value, base: cur?.rev ?? 0 }], by: { kind: "user", user: l.ownerId }, authority: "owner", via: "board" });
  };
  // A grant removed revokes the policies using that tool only.
  const [book, slots] = [await policy(agent, "service", uses(`${cal}.book`)), await policy(agent, "service", uses(`${cal}.slots`))];
  await save({ kind: "grant", agent, connection: cal }, ["slots"]);
  expect([await live(book.id), await live(slots.id)]).toEqual([false, true]);
  // The owner's off switch on the connection revokes every policy using it.
  expect(await l.core.store.tx((tx) => reportStatus(tx, WorkspaceId.parse(l.ws), cal, { status: "disabled" }))).toEqual({ changed: true });
  expect(await live(slots.id)).toBe(false);
  // An agent turned off revokes all of its policies; background work is never revoked.
  const [svc, bg] = [await policy(agent, "service"), await policy(agent, "background")];
  await save({ kind: "agent", agent, field: "enabled" }, false);
  expect([await live(svc.id), await live(bg.id)]).toEqual([false, true]);
}, 60_000);

