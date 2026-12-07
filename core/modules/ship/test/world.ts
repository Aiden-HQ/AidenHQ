// Loads the real ship module beside stand-ins for the modules it names. The github stand-in answers `pr_state` from a
// row the test rewrites and records every `pr_merge`; `github_official` lists one member and one outsider.
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import type { Facts } from "../src/codehost.ts";

const here = new URL("..", import.meta.url).pathname;

const stubs = (): Record<string, { manifest: string; main?: string; agent?: string }> => ({
  github: {
    manifest: `connections:
  github:
    transport: { kind: worker }
    tools:
      read: [pr_state, github_issue_read, pr_repair_plan]
      write: []
      destructive: [pr_merge, pr_close, github_issue_comment, pr_apply_repair]
      # The real pr_merge and pr_apply_repair are gated by their own checks (an http tool's recheck); this worker stand-in only records the ask.
      review: { pr_merge: none, pr_close: none, github_issue_comment: none, pr_apply_repair: none }
    sends:
      pr_merge: { none: "merges a reviewed PR" }
      pr_apply_repair: { none: "writes a repair's merge commit" }
      github_issue_comment: { none: "posts a comment on a PR" }
      pr_close: { none: "closes a PR" }
migrations: true
worker: { entry: src/main.ts }`,
    main: `export default { tools: { github: {
  // The test writes the reduced facts; the stand-in answers in the code host's pr_state shape.
  // GitHub may leave merge_state unknown: the code host answers null, as here for every PR that is not DIRTY.
  pr_state: async (_a, ctx) => {
    const f = (await ctx.db.query("select f from facts")).rows[0].f;
    const status = f.checks.state === "red" ? "failure" : f.checks.state === "pending" ? "in_progress" : "success";
    return { state: f.state.toUpperCase(), head: f.head, head_ref: f.headRef ?? "agent/1/x", draft: f.draft, fork: f.fork, labels: f.labels, merge_state: f.dirty ? "DIRTY" : null, task: f.task ?? null, member_comments: f.member_comments, checks: [{ name: "ci", status }], merge: { do: f.review.passed && f.checks.state === "green" ? "merge" : "wait" } };
  },
  github_issue_read: () => ({}),
  pr_repair_plan: () => ({}),
  pr_apply_repair: () => ({}),
  pr_merge: async (a, ctx) => { await ctx.db.query("insert into merges (args) values ($1)", [JSON.stringify(a)]); return { merged: true }; },
  github_issue_comment: () => ({}), pr_close: () => ({}),
} } };`,
  },
  github_official: {
    manifest: `connections:
  github_official:
    transport: { kind: worker }
    tools: { read: [list_repository_collaborators], write: [], destructive: [] }
worker: { entry: src/main.ts }`,
    main: `export default { tools: { github_official: { list_repository_collaborators: () => [{ login: "maya", permissions: { push: true } }, { login: "rando", permissions: { pull: true } }] } } };`,
  },
  // Code review's gate answers the tier the test sets (none: a repo it doesn't watch).
  "code-review": {
    manifest: `connections:
  code_review:
    transport: { kind: worker }
    tools: { read: [code_review_gate], write: [] }
migrations: true
worker: { entry: src/main.ts }`,
    main: `export default { tools: { code_review: { code_review_gate: async (_a, ctx) => { const t = (await ctx.db.query("select tier from tier")).rows[0]?.tier; return t ? { verdict: "pass", tier: t } : { verdict: "pass" }; } } } };`,
  },
  engineering: { manifest: `agents:\n  engineer: { name: Engineer }`, agent: "engineer" },
  board: { manifest: "" },
  apps: { manifest: `connections:\n  apps:\n    transport: { kind: worker }\n    tools: { read: [app_view, web_view] }\nworker: { entry: src/main.ts }`, main: "export default { tools: { apps: { app_view: () => ({}), web_view: () => ({}) } } };" },
  "chief-of-staff": { manifest: `agents:\n  chief-of-staff: { name: Aiden }`, agent: "chief-of-staff" },
});

// `ready` is the stand-in's own answer: green checks and a passed review.
const FACTS_OK: Omit<Facts, "ready"> = { task: null, headRef: "agent/1/x", state: "open", head: "h1", draft: false, fork: false, labels: [], dirty: false, checks: { state: "green", failing: 0 }, tier: "standard", review: { passed: true, open_findings: 0 }, member_comments: 0 };

export type ShipWorld = HostWorld & { facts(f: Partial<Omit<Facts, "ready">>): Promise<void>; merges(): Promise<Record<string, unknown>[]>; setting(key: string, value: unknown): Promise<void> };

export async function shipWorld(): Promise<ShipWorld> {
  const dir = mkdtempSync(join(tmpdir(), "ahq-ship-"));
  cpSync(here, join(dir, "ship"), { recursive: true, filter: (p) => !p.includes("/test") });
  for (const [name, s] of Object.entries(stubs())) {
    mkdirSync(join(dir, name, "src"), { recursive: true });
    writeFileSync(join(dir, name, "manifest.yaml"), `protocol: 2\nname: ${name}\ntitle: ${name}\ndescription: A stand-in for the ${name} module.\n${s.manifest}\n`);
    writeFileSync(join(dir, name, "src", "main.ts"), s.main ?? "export default { tools: {} };\n");
    if (s.agent) {
      mkdirSync(join(dir, name, "agents", s.agent), { recursive: true });
      writeFileSync(join(dir, name, "agents", s.agent, "AGENTS.md"), "A stand-in agent.\n");
    }
  }
  // The stand-in's own state is in its schema (a worker may be sandboxed away from the host's files): the facts the test sets and the merges it was asked for.
  mkdirSync(join(dir, "github", "migrations"), { recursive: true });
  writeFileSync(join(dir, "github", "migrations", "0001_stub.sql"), "create table facts (f jsonb not null);\ncreate table merges (args jsonb not null, at timestamptz not null default now());\n");
  mkdirSync(join(dir, "code-review", "migrations"), { recursive: true });
  writeFileSync(join(dir, "code-review", "migrations", "0001_stub.sql"), "create table tier (tier text);\n");
  mkdirSync(join(dir, "engineering", "skills", "ship"), { recursive: true });
  const h = await hostWorld({ dirs: { official: dir }, livenessMs: 5_000 });
  const refused = h.host.registry.refused.get("ship");
  if (refused || h.host.registry.refused.size || !h.host.registry.modules.has("ship")) throw new Error(`ship did not load: ${refused ?? "absent"}; ${JSON.stringify([...h.host.registry.refused])}`);
  const setFacts = async (f: Partial<Omit<Facts, "ready">>) => {
    await h.db.owner.pool.query("delete from mod_github.facts");
    await h.db.owner.pool.query("insert into mod_github.facts (f) values ($1)", [JSON.stringify({ ...FACTS_OK, ...f })]);
    await h.db.owner.pool.query(`delete from "mod_code-review".tier`);
    await h.db.owner.pool.query(`insert into "mod_code-review".tier (tier) values ($1)`, [{ ...FACTS_OK, ...f }.tier]);
  };
  await setFacts({});
  return Object.assign(h, {
    facts: setFacts,
    merges: async () => (await h.db.owner.pool.query("select args from mod_github.merges order by at")).rows.map((r): Record<string, unknown> => r.args),
    async setting(key: string, value: unknown) {
      const subject = { kind: "setting" as const, key };
      const rev = (await h.core.settings.read(h.ws, [subject]))[0]?.rev ?? 0;
      const r = await h.core.settings.ownerSave(h.ws, h.ownerId, [{ subject, value, base: rev }], "board");
      if ("kind" in r && r.kind === "refused") throw new Error(`setting ${key}: ${JSON.stringify(r)}`);
    },
  });
}
