import { createHash } from "node:crypto";
import { z } from "zod";
import { refuse, type Refusal } from "../kinds/index.ts";
import { ownApp, type AppCode, type OwnerTickets } from "../sandbox/index.ts";
import type { ToolResult } from "../writes/index.ts";

// An app's code (propose_module's `app/` folder) to the app's own repository, as the owner's own writes: the repository is made
// when the app is new, then the change set goes as a pull request (`code.publish_app`). Every refusal comes before the first
// write, and the same content asked again is the same write (`ownerWriteOnce`): never sent twice.

export type OwnerWrite = (w: { connection: string; tool: string; args: unknown; key: string }) => Promise<ToolResult>;
type AppPublication = { repo: string; branch?: string | undefined; number?: number | undefined; url?: string | undefined; note?: string | undefined };
const Published = z.object({ branch: z.string().optional(), number: z.number().optional(), url: z.string().optional(), note: z.string().optional() });
const byPath = (m: Record<string, string>) => Object.entries(m).sort(([a], [b]) => (a < b ? -1 : 1));

export async function publishAppCode(
  d: { code: AppCode; tickets: OwnerTickets; write: OwnerWrite },
  prop: { name: string; base: string; files: Record<string, string>; plan: string },
  sent: { base: string; files: Record<string, string> },
): Promise<AppPublication | Refusal> {
  const app = ownApp(prop.files["manifest.yaml"]);
  if (!app) return refuse("bad_proposal", "app/: the module's apps entry names the repository its code goes to (own_repo: <org>/<name>)");
  const repo = app.repo;
  // Where the code may go is settled before anything is made there.
  const where = d.code.destination(repo, true);
  if (where) return where;
  const set = await d.code.changes(repo, sent.base, sent.files);
  if ("kind" in set) return set;
  const hash = createHash("sha256").update(JSON.stringify([prop.name, prop.base, prop.plan, byPath(prop.files), sent.base, byPath(sent.files)])).digest("hex");
  const args = {
    repo,
    // The branch the app deploys: its entry's, or for a new repository (whose default branch is the org's) the platform's `main`.
    ...(app.branch ? { deploy: app.branch } : set.seed ? { deploy: "main" } : {}),
    branch: `build/${hash.slice(0, 12)}`,
    title: `feat: ${prop.name} app`,
    body: `The app's code, proposed by the owner's own Claude (propose_module) with the module ${prop.name}.\n\n${prop.plan.slice(0, 6000)}`,
    files: set.files.map(([path, text]) => ({ path, text })),
    ...(set.delete.length ? { delete: set.delete } : {}),
    ...(set.seed ? { seed: set.seed } : { base: sent.base }),
  };
  // The publication's own checks come before anything is created: a refused file never leaves an unused repository behind.
  const invalid = d.code.validate(args);
  if (invalid) return invalid;
  // One owner action: a refusal or failure is the owner's Claude's to read and fix. `ticket`: the owner's own action, spent by the asking.
  const owned = async (w: Parameters<OwnerWrite>[0], ticket?: unknown): Promise<{ result: unknown } | Refusal> => {
    if (ticket) d.tickets.issue(ticket);
    const r = await d.write(w);
    // A write that answered from its row prepared nothing: its ticket goes unused, and never authorizes a later call.
    if (ticket) d.tickets.take(ticket);
    if (r.kind === "refused") return refuse(r.code, r.why);
    if (r.kind === "failed") return refuse("tool_failed", r.error.slice(0, 300));
    if (r.kind === "unknown") return refuse("delivery_unknown", `${w.connection} ${w.tool} may or may not have been done: look at ${repo} before proposing again`);
    return { result: r.result };
  };
  // A new app's repository: private, with a README, opted in to deleting merged branches (the fleet's own). One that exists is left as it is.
  if (set.seed && !(await d.code.head(repo))) {
    const made = await owned({ connection: "github", tool: "repo_create", args: { repo }, key: `mcp:repo_create:${hash}` });
    if ("kind" in made) return made;
    // ignore: the branch sweep's opt-in is best effort; the repository stands without it
    await owned({ connection: "github", tool: "repo_settings", args: { repo }, key: `mcp:repo_settings:${hash}` });
  }
  const done = await owned({ connection: "code", tool: "publish_app", args, key: `mcp:publish_app:${hash}` }, args);
  if ("kind" in done) return done;
  const out = Published.safeParse(done.result);
  return out.success ? { repo, ...out.data } : { repo };
}
