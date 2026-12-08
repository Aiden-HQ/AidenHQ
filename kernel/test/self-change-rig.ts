import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { createApplyPlanner } from "../src/apply-tier.ts";
import { checkoutMain, checkoutTree, createSettingsChanges, applySides } from "../src/settings-change.ts";
import { localApply } from "../../modules/codehost-local/src/apply.ts";
import { kernel, moduleServer } from "./helpers.ts";
import { testGit as git } from "./git.ts";

process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
export const product = join(dirname(fileURLToPath(import.meta.url)), "../..");
const BUNDLE = JSON.parse(readFileSync(join(product, "modules/marketplace.json"), "utf8")).bundle;
export const REPO = "local/acme-instance";
export const [COS, RC, DAILY] = ["00000000-0000-4000-8000-0000000000c0", "00000000-0000-4000-8000-0000000000c1", "00000000-0000-4000-8000-0000000000c2"];
export const TASKS = { aiden: "00000000-0000-4000-8000-000000000a01", chaser: "00000000-0000-4000-8000-000000000a02", daily: "00000000-0000-4000-8000-000000000a03" };

/** The instance repo: the default bundle, one local module (review-chaser and daily), a library skill and a library routine of Aiden's. */
function instanceRepo() {
  const dir = mkdtempSync(join(tmpdir(), "self-change-"));
  const src = join(dir, "src");
  const write = (p: string, t: string) => (mkdirSync(dirname(join(src, p)), { recursive: true }), writeFileSync(join(src, p), t));
  write("instance.yaml", YAML.stringify({ product: "0".repeat(40), modules: BUNDLE, settings: { timezone: "UTC", owner_name: "Sam", owner_email: "o@example.com", product_repo: "acme/aidenhq" } }));
  const agent = (name: string) => ({ name, description: `${name} for acme.`, reports_to: "chief-of-staff", model: "~deepseek/deepseek-flash-latest", skills: ["tasks.delegate-work"] });
  write("modules/acme/module.yaml", YAML.stringify({
    name: "acme", description: "Acme's agents.",
    agents: { "review-chaser": agent("Review Chaser"), daily: agent("Daily") },
    routines: {
      // The seeded "Improve <name>" routine: a joined key with `_` lives in the agent's own module, not the library.
      "review-chaser-improve_acme": { title: "Polish Review Chaser", agent: "review-chaser", description: "Polish, then close this task.", schedules: [{ schedule: "0 9 * * 1", label: "Monday" }] },
      // A joined `_` key that names review-chaser but runs as daily: it is daily's, whatever its key says.
      "review-chaser-held_local": { title: "Daily's held routine", agent: "daily", description: "Read it, then close this task.", schedules: [{ schedule: "0 9 * * 1", label: "Monday" }] },
      // A dormant routine (`when` names a module the instance does not run): the compile leaves it out, the declaration stays.
      "review-chaser-dormant": { title: "Dormant routine", agent: "daily", when: { module: "primer" }, description: "Read it, then close this task.", schedules: [{ schedule: "0 9 * * 1", label: "Monday" }] },
    },
  }));
  write("modules/acme/agents/review-chaser/AGENTS.md", "# Review Chaser\n\nYou chase reviews.\n");
  write("modules/acme/agents/daily/AGENTS.md", "# Daily\n\nYou write the daily note.\n");
  write("modules/library/skills/brand/SKILL.md", "---\nname: brand\ndescription: Use when writing anything someone outside the company reads.\n---\n\nUse the acme brand voice.\n");
  write("modules/library/module.yaml", YAML.stringify({ name: "library", description: "The agents' own skills and routines.", routines: { "review-chaser-sweep": { title: "Aiden's sweep", agent: "chief-of-staff", description: "Sweep, then close this task.", schedules: [{ schedule: "0 9 * * *", label: "morning" }] }, "review-chaser-held_key": { title: "Aiden's held routine", agent: "chief-of-staff", description: "Read it, then close this task.", schedules: [{ schedule: "0 9 * * *", label: "morning" }] } } }));
  git(src, "init", "-q");
  git(src, "add", "-A");
  git(src, "commit", "-qm", "init");
  const bare = join(dir, "inst.git");
  git(dir, "clone", "-q", "--bare", src, bare);
  const checkout = join(dir, "checkout");
  git(dir, "clone", "-q", bare, checkout);
  return { dir, bare, checkout };
}

/** The kernel, the instance repo and the agent-side tool helpers every self-change test starts from. */
/** `listed`: the owner's board connections and their tools, as the apply planner reads them. */
export async function rig(t, listed: () => Record<string, string[]> = () => ({})) {
  const { dir, bare, checkout } = instanceRepo();
  const host = localApply({ bare, instanceRepo: REPO });
  // A main that moves between the kernel's fetch and its write: `moveNext` lands one commit on main right after the fetch.
  let moveNext = false;
  const fetchMain = checkoutMain(checkout);
  const main = async (paths: string[]) => {
    const r = await fetchMain(paths);
    if (moveNext) {
      moveNext = false;
      const w = join(dir, "mover");
      git(dir, "clone", "-q", bare, w);
      writeFileSync(join(w, "notes.md"), "owner notes\n");
      git(w, "add", "notes.md");
      git(w, "commit", "-qm", "owner edit");
      git(w, "push", "-q", "origin", "main");
    }
    return r;
  };
  const planner = createApplyPlanner({ instanceRepo: () => REPO, read: (s) => host.read(s), product: { onMain: async () => true, isAncestor: async () => true, log: async () => "" }, modules: () => ({ modules: {}, marketplaces: [] }), verifyRelease: async () => null, sides: applySides({ product, fetch: async () => {}, tree: checkoutTree(bare), listed }), ownerSettings: () => ["autonomy", "spend_day_usd"] });
  let k: any;
  // The live compiled config, which only the setting path reads (a self change reads the tree at its base).
  mkdirSync(join(dir, "config"));
  writeFileSync(join(dir, "config", "paperclip.yaml"), YAML.stringify({ agents: { "review-chaser": { module: "acme", tier: "local" } } }));
  writeFileSync(join(dir, "config", "modules.json"), "[]");
  const sc = createSettingsChanges({
    product, configDir: join(dir, "config"), instanceRepo: () => REPO, main, tree: checkoutTree(checkout),
    task: async (id) => ({ id, identifier: `WOR-${Object.values(TASKS).indexOf(id) + 1}` }), owner: async () => "owner-user", filed: () => false,
    write: (w) => host.write(w), file: (args, task, requester) => k.writes.fileKernel("kernel.apply", { args, task, requester }), credentialAccount: async () => undefined,
    supersede: (id, text) => k.records.close(id, "cancelled", text),
    open: (task, content) => {
      const r = k.records.openContent(task, "kernel.apply", content).find((x: any) => !(x.requester?.kind === "kernel" && x.requester?.name === "the owner's settings change"));
      return r ? { record: r.id, tier: r.tier, state: r.state, sha: String((r.args as any).sha ?? ""), base: String((r.targets as any).base ?? "") || undefined } : undefined;
    },
  });
  const tasks = await moduleServer(t, { key: "tasks-key", tools: ["self_change", "change_settings", "memory_note", "task_get"], answer: async (msg, req) => {
    const headers = { authorization: "Bearer tasks-key", "x-aidenhq-caller": String(req.headers["x-aidenhq-caller"]), "content-type": "application/json" };
    const a = msg.params.arguments;
    const path = msg.params.name === "memory_note" ? "/v1/memory/note" : "/v1/settings/agent";
    const r = await fetch(`${k.url}${path}`, { method: "POST", headers, body: JSON.stringify(a) });
    return { content: [{ type: "text", text: JSON.stringify({ status: r.status, body: await r.json() }) }] };
  } });
  const tools = { paperclip_tasks: ["self_change", "change_settings", "memory_note", "task_get"] };
  k = await kernel(t, {
    agents: { aiden: { id: COS, task: TASKS.aiden }, chaser: { id: RC, task: TASKS.chaser }, daily: { id: DAILY, task: TASKS.daily } },
    grants: { [COS]: { key: "chief-of-staff", roles: ["kernel.fleet-admin"], tools }, [RC]: { key: "review-chaser", roles: [], tools }, [DAILY]: { key: "daily", roles: [], tools } },
    modules: { modules: { tasks: { roles: ["kernel.settings", "kernel.memory"] } } },
    connections: { paperclip_tasks: { url: `${tasks.url}/mcp`, auth_secret: "tasks_service_key", module: "tasks", returns: "trusted", tools: { read: ["self_change", "change_settings", "memory_note", "task_get"], write: [], destructive: [] } } },
    secrets: { tasks_service_key: "tasks-key" },
    settingsChange: Object.assign(async () => { throw new Error("the owner's path isn't this test's"); }, { asAgent: sc.asAgent }),
    planners: { "kernel.apply": planner },
  });
  const call = async (who: string, name: string, args: object) => {
    const r = await (await k.call("paperclip_tasks", who, { method: "tools/call", params: { name, arguments: args } })).json();
    return JSON.parse(r.result.content[0].text);
  };
  const branches = () => git(bare, "for-each-ref", "--format=%(refname:short)", "refs/heads/settings/").split("\n").filter(Boolean);
  const applies = () => k.records.list(["review", "owner", "approved", "claimed", "done", "failed", "rejected"], 50, { kinds: ["kernel.apply"] });
  const self = (who: string, changes: object[]) => call(who, "self_change", { changes, why: "the owner's correction on WOR-9" });
  return { dir, bare, checkout, host, k, call, branches, applies, self, moveMain: () => { moveNext = true; } };
}
