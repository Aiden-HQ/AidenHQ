import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applies, PromptApplies } from "../../src/loop/index.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";

// The product's real core/modules on a fresh database. A module's optional grant on a connection another module
// provides must not depend on which of them publishes first, so chief-of-staff loads on the very first start.

const real = new URL("../../modules/", import.meta.url).pathname;

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

test("chief-of-staff loads on the first start, after google's tools are published", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-real-modules-"));
  cpSync(real, dir, { recursive: true, filter: (p) => !p.includes("node_modules") });
  h = await hostWorld({ dirs: { official: dir } });
  const rows = await h.q("select name, state, why from core.modules where name = any($1) order by name", [["aria", "chief-of-staff", "google", "meetings", "tasks"]]);
  expect(rows.map((r) => `${String(r.name)} ${String(r.state)} ${String(r.why ?? "")}`.trim())).toEqual(["aria loaded", "chief-of-staff loaded", "google loaded", "meetings loaded", "tasks loaded"]);
  const nora = await h.q("select skills from core.agents where key = 'meetings'");
  expect(nora[0]?.skills).toContain("tasks.owner-triage");
}, 120_000);

test("every module in core/modules loads in a full registry boot", async () => {
  // A module whose peer is not ported yet (apps-platform, ship) holds its grant optional (`apps?`), so it loads without it.
  h = await hostWorld({ dirs: { official: real } });
  const folders = readdirSync(real, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  // The kernel's own rows (connections, models) have no folder.
  const rows = await h.q("select name, state, why from core.modules where name = any($1) order by name", [folders]);
  const notLoaded = rows.filter((r) => r.state !== "loaded").map((r) => `${String(r.name)}: ${String(r.why ?? r.state)}`);
  expect(notLoaded).toEqual([]);
  expect(rows.map((r) => String(r.name)).sort()).toEqual(folders);
  // An agent's `heartbeat` is its routine: Aiden's checks its open work every 4 hours.
  const beat = await h.q("select s.cron, s.task_template->>'title' as title, a.key from core.schedules s join core.agents a on a.id = s.agent_id where s.key = 'chief-of-staff.chief-of-staff-heartbeat'");
  expect(beat).toEqual([{ cron: expect.stringMatching(/^\d+ \*\/4 \* \* \*$/), title: "Heartbeat: Aiden", key: "chief-of-staff" }]);
}, 120_000);

test("the default bundle boots on its own", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-bundle-"));
  const parsed: unknown = JSON.parse(readFileSync(join(real, "defaults.json"), "utf8"));
  const bundle = typeof parsed === "object" && parsed !== null && "bundle" in parsed && Array.isArray(parsed.bundle) ? parsed.bundle.map(String) : [];
  for (const m of bundle) cpSync(join(real, m), join(dir, m), { recursive: true, filter: (p) => !p.includes("node_modules") });
  h = await hostWorld({ dirs: { official: dir } });
  const rows = await h.q("select name, state, why from core.modules where name = any($1) order by name", [bundle]);
  expect(rows.filter((r) => r.state !== "loaded").map((r) => `${String(r.name)}: ${String(r.why ?? r.state)}`)).toEqual([]);
  expect(rows.length).toBe(bundle.length);
  // The Fleet Steward's `provides: [fleet_ops]` makes its agent the one settler.
  expect(await h.q("select key from core.agents where settler and enabled")).toEqual([{ key: "fleet-steward" }]);
}, 120_000);

test("the secret-links prompt reaches an agent that can comment, and no other", async () => {
  h = await hostWorld({ dirs: { official: real } });
  const row = (await h.q("select text, applies from core.module_prompts where module = 'tasks' and id = 'secret-links'"))[0];
  expect(String(row?.text)).toContain("[secret masked]");
  const rule = PromptApplies.parse(row?.applies);
  const view = (tools: string[]) => ({ tools: new Set(tools), modules: ["tasks"], fields: {} });
  expect(applies(rule, view(["core.task_comment"]))).toBe(true);
  expect(applies(rule, view(["slack.slack_send_message"]))).toBe(true);
  expect(applies(rule, view(["core.task_get"]))).toBe(false);
}, 120_000);
