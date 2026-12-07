// The official modules the dev loop's module host loads: a copy of core/modules plus two dev-only stand-ins, `apps-platform`
// and `ship`. core/modules is a partial port of the legacy modules/ tree: the chief of staff, Intake, Engineering and others
// list skills from them (and the `apps` connection), which have no protocol 2 manifest yet, so the host refuses them (and,
// through `requires` and `reports_to`, every module that needs them) and the Agents and Hire screens would be empty. Each
// stand-in carries only the legacy skills those agents name (apps-platform also declares the `apps` connection, never
// reached), copied from modules/. Delete this file when both modules are ported into core/modules.
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));
const APPS_TOOLS = ["app_api", "app_build_update", "app_check", "app_list", "app_logs", "app_page_canary", "app_status", "app_view", "source_ack", "source_new", "warehouse_query", "web_view"];
const APPS = `connections:\n  apps:\n    transport: { kind: mcp, url: "https://apps.invalid/mcp", auth: { oauth: { register: dynamic, scopes: { always: [mcp:access] } } } }\n    tools:\n      read: [${APPS_TOOLS.join(", ")}]\n`;
const STAND_INS: [name: string, title: string, skills: string[], extra?: string][] = [
  ["apps-platform", "Apps platform", ["design-system"], APPS],
  ["ship", "Ship", ["ship"]],
];

/** A fresh directory with every core/modules module and the stand-ins; the caller leaves it to the OS temp cleanup. */
export function devModulesDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-dev-modules-"));
  cpSync(here("../modules/"), dir, { recursive: true, dereference: true });
  for (const [name, title, skills, extra = ""] of STAND_INS) {
    mkdirSync(join(dir, name, "skills"), { recursive: true });
    writeFileSync(join(dir, name, "manifest.yaml"), `protocol: 2\nname: ${name}\ntitle: ${title}\ndescription: "Dev loop stand-in: the skills ${name} gives agents."\n${extra}`);
    for (const s of skills) cpSync(here(`../../modules/${name}/skills/${s}`), join(dir, name, "skills", s), { recursive: true });
  }
  return dir;
}
