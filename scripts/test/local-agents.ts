// A test instance of local modules over the product's role template (the agents*.test.ts files).
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { BUNDLE } from "./bundle.ts";

export const product = join(dirname(fileURLToPath(import.meta.url)), "../..");
const template = join(product, "modules/agent-builder/templates/pr-review-chaser");
export const owner = { timezone: "Europe/London", owner_name: "Sam", owner_email: "o@x", product_repo: "acme/aidenhq" }; // product_repo: source modules require the warehouse


/**
 * An instance with one local module per key, each holding that one agent: { key: { yaml (merged over the template's agent;
 * undefined drops a field), md, routines (replace the template's), manifest (merged over the module's top level) } }.
 */
export function withAgents(folders, modules = [], settings = {}) {
  const dir = mkdtempSync(join(tmpdir(), "inst-"));
  writeFileSync(join(dir, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: [...BUNDLE, ...modules], settings: { ...owner, ...settings } }));
  const tpl = YAML.parse(readFileSync(join(template, "module.yaml"), "utf8"));
  for (const [key, { yaml = {}, md, routines, manifest = {} } = {}] of Object.entries(folders)) {
    mkdirSync(join(dir, "modules", key, "agents", key), { recursive: true });
    const def = { ...tpl.agents["pr-review-chaser"], ...yaml };
    for (const [k, v] of Object.entries(yaml)) if (v === undefined) delete def[k];
    const rs = routines ?? Object.fromEntries(Object.entries(tpl.routines).map(([k, r]) => [k.replace("pr-review-chaser", key), { ...r, agent: key }]));
    writeFileSync(join(dir, "modules", key, "module.yaml"), YAML.stringify({ name: key, description: "A test agent.", agents: { [key]: def }, routines: rs, ...manifest }));
    writeFileSync(join(dir, "modules", key, "agents", key, "AGENTS.md"), md ?? readFileSync(join(template, "agents/pr-review-chaser/AGENTS.md"), "utf8"));
  }
  return dir;
}
export const writesOf = (r, a, conn) => a.enabled_tools[conn].filter((t) => r.paperclip.mcp_servers[conn].tools.write.includes(t));
