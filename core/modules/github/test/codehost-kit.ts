import { test } from "bun:test";
import { z } from "zod";
import { TaskId, type AgentId } from "../../../src/kinds/index.ts";
import type { ToolResult } from "../../../src/writes/index.ts";
import type { Seen } from "../../../test/fakes/http-vendor.ts";
import { CONN, type GithubWorld } from "../../../test/github-world.ts";
import { until } from "../../../test/until.ts";

// Helpers the code host tests share (fake GitHub answers, the Code review and merger stub modules, the usual world options).

export const HEAD = "a".repeat(40);
export const SIGNATURE = "Sent by assistant from [AidenHQ](https://aidenhq.ai)";
export const path = (r: Seen) => r.path.split("?")[0] ?? "";
export const json = (r: Seen | undefined): Record<string, unknown> => JSON.parse(r?.body.toString("utf8") || "null") as Record<string, unknown>; // as: a fake vendor's request body, read back by the assertions
export const sent = (w: GithubWorld) => w.vendor.seen.filter((r) => r.method !== "GET" && !(path(r) === "/graphql" && String(json(r).query).startsWith("query")));
// The changed files a merge reads when it is filed (none a workflow, so the App may ask contents alone).
export const filesAnswer = (r: Seen) => (r.method === "GET" && /^\/repos\/acme\/api\/pulls\/\d+\/files$/.test(path(r)) ? { status: 200, body: [{ filename: "src/index.ts", status: "modified" }] } : undefined);

// A tool call from a fresh task of the agent, whose arguments may name the task's number (its branch namespace).
export async function callIn(w: GithubWorld, tool: string, args: (n: number) => unknown, o: { agent?: AgentId; parent?: TaskId } = {}): Promise<{ result: ToolResult; task: TaskId }> {
  const agent = o.agent ?? w.agent;
  let result: ToolResult | undefined;
  w.h.bodies.set(agent, async (a) => {
    const [t] = await w.h.q("select number from core.tasks where id = $1", [a.task]);
    result = await a.tool(tool, { connection: CONN, tool, args: args(Number(t?.number)) });
    return {};
  });
  const task = await w.h.task(agent, o.parent ? { parent: o.parent } : {});
  return { result: await until(`${tool} to answer`, async () => result, 20_000), task };
}

// GitHub's answer for a branch's tip and open PRs (graphql/branch_prs.graphql); `null` for no such branch.
export function branchPrs(r: Seen, prs: (branch: string) => { number: number; repo: string; body?: string }[] | null, tip = "e".repeat(40), closedAt = "e".repeat(40)) {
  const ref = z.object({ variables: z.object({ ref: z.string().startsWith("refs/heads/") }) }).parse(json(r)).variables.ref.slice("refs/heads/".length);
  const open = prs(ref);
  return { status: 200, body: { data: { repository: { id: "R_1", ref: open === null ? null : { target: { oid: tip }, closed: { nodes: [{ headRefOid: closedAt, baseRepository: { nameWithOwner: "acme/api" } }] }, associatedPullRequests: { nodes: open.map((p) => ({ number: p.number, url: `https://github.com/${p.repo}/pull/${p.number}`, body: p.body ?? "", baseRepository: { nameWithOwner: p.repo } })) } } } } } };
}
export const isBranchQuery = (r: Seen) => path(r) === "/graphql" && String(json(r).query).includes("associatedPullRequests");

// Code review as the merge rule reads it: PR 8 still has open findings, PR 13 passes on the review of an older head, the others on their own.
export const REVIEW = {
  manifest: "provides: [review_gate]\nworker: { entry: src/main.ts }",
  main: `export default { ops: { review: (rest, input) => input.number === 8 ? { verdict: "wait", reasons: [{ code: "open_findings", text: "2 open findings" }] } : input.number === 12 ? { verdict: "wait", reasons: [{ code: "findings", text: "2 important findings open" }], open_important: 2, tier: "sensitive" } : { verdict: "pass", reasons: [], reviewed_head: input.number === 13 ? "f".repeat(40) : input.head } } };`,
};

// A module that merges from its own code (Ship): the merge is the code host's gated write (`tools.gated`), so a module that
// lists it under its own `calls` makes it with no agent and no review, while the merge rule at the head it names holds.
const merger = (name: string, listed: boolean) => ({
  manifest: `settings:\n  ${name}_paused:\n    title: Paused\n    default: true\n    writers: [owner]\ncalls:\n  as: ${name}\n  paused_by: ${name}_paused\n${listed ? "  tools:\n    github: [pr_merge]\n" : ""}agents:\n  ${name}:\n    name: ${name}\n    connections:\n      github: [pr_merge]\nworker: { entry: src/main.ts }\nevents:\n  kinds: [${name}.go]\nsubscribes:\n  core:\n    handler: on_task\n    filter:\n      kind: [task.created]\n  ${name}:\n    handler: on_go\n    filter:\n      kind: [${name}.go]`,
  main: `export default { ops: { subscriber: (_rest, input) => input.events.map((e) => e.kind === "task.created" ? { position: e.position, kind: "emit", event: "${name}.go", body: {} } : ({ position: e.position, kind: "call", connection: "github", tool: "pr_merge", args: { repo: "acme/api", number: 7, head: ${JSON.stringify(HEAD)}, ask: "test:" + e.position } })) } };`,
  agent: name,
});


// Which of the module's GraphQL documents a request is, by a phrase only that document has.
export const doc = (r: Seen): string => {
  const q = String(json(r).query);
  return q.includes("mergeQueue") ? "merge_state" : q.includes("states: [OPEN, MERGED], first: 20") ? "pr_parent" : q.includes("reviewThreads(last") ? "member_comments" : q.includes("deleteBranchOnMerge") ? "branch_sweep" : "other";
};

// The one configuration most tests share: publish settings (the instance repo named), code review's verdict, a security module whose
// work is scoped, and a Ship that vouches for its own PR. Tests that need one of them absent, or another, name their own.
export const MAIN = {
  publish: { instanceRepo: "acme/instance" },
  stubs: {
    "code-review": REVIEW,
    security: {
        manifest: `connections:
  security:
    transport: { kind: worker }
    tools: { read: [], write: [finding_verdict] }
    sends: { finding_verdict: { none: "records a verdict" } }
publish_scope:
  holder_tool: security.finding_verdict
worker: { entry: src/main.ts }`,
        main: `export default { tools: { security: { finding_verdict: () => ({}) } } };`,
    },
    ship: { manifest: "provides: [publish_facts]\nworker: { entry: src/main.ts }", main: `export default { ops: { codehost: (rest, input) => input.branch === "agent/9/fix" ? { ship: { number: 7, generation: 1, expected: "e", current: 1, filedOn: [input.task] } } : input.branch === "adopted" ? { ship: { number: 4, generation: 2, expected: "e", current: 2, filedOn: ["t1"] } } : input.branch === "taskless" ? { ship: { number: 5, generation: 1, expected: "e", current: 1 } } : {} } };` },
    // Each merger is paused where the world boots; the test that uses one unpauses it.
    shipper: merger("shipper", true),
    loner: merger("loner", false),
    forks: {
      manifest: `connections:
  forks:
    transport: { kind: worker }
    tools: { read: [mark] }
provides: [publish_facts]
worker: { entry: src/main.ts }`,
      main: `export default { tools: { forks: { mark: (input, ctx) => ctx.host("sandbox.mark_untrusted", input) } }, ops: { codehost: () => ({}) } };`,
    },
  },
};
export const who = (login: string, association = "MEMBER") => ({ author: { __typename: "User", login }, authorAssociation: association });
export const SIGNED = "\n\nSent by engineer from [AidenHQ](https://aidenhq.ai)";
