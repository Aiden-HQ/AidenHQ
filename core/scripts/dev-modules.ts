// The official modules the dev loop's module host loads: a copy of core/modules plus a dev-only stand-in, `ship`. core/modules is a partial port of the legacy modules/ tree: the chief of staff, Intake, Engineering and others
// list skills from it, which has no protocol 2 manifest yet, so the host refuses it (and, through `requires` and `reports_to`,
// every module that needs it) and the Agents and Hire screens would be empty. The stand-in carries only the legacy skills those
// agents name, copied from modules/. Delete this file when ship is ported into core/modules.
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));
const STAND_INS: [name: string, title: string, skills: string[], extra?: string][] = [
  ["ship", "Ship", ["ship"]],
];

/** A fresh directory with every core/modules module and the stand-in; the caller leaves it to the OS temp cleanup. */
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
