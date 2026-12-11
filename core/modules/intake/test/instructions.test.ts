// The judgment run decides through `intake_decide` and holds no `task_create`: nothing it is told to read may tell it to file.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const here = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(here, p), "utf8");

test("the inbox agent's instructions, skills and routine text never tell it to file a task itself", () => {
  const triage = join("skills", "triage");
  const files = ["agents/inbox-agent/AGENTS.md", `${triage}/SKILL.md`, ...readdirSync(join(here, triage, "references")).map((f) => `${triage}/references/${f}`)];
  for (const f of files) expect({ f, mentions: /task_create|task_assign/.test(read(f)) }).toEqual({ f, mentions: false });
  const manifest = read("manifest.yaml");
  const skills = /inbox-agent:[\s\S]*?\n {4}skills: \[([^\]]*)\]/.exec(manifest)?.[1] ?? "";
  // Skills the agent loads for every run: the triage skill carries the closing rule, and the shared filing skills stay out.
  expect(skills).not.toMatch(/owner-triage|delegate-work/);
});
