import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { z } from "zod";

// Every loaded module's skills, whatever its tier: `<root>/skills/<name>/SKILL.md`, id `<module>.<name>`. Its
// frontmatter `description` is the one-line summary the context lists; the body and `references/<ref>.md` are read on
// demand (`skill_read`). The module loader passes the roots and builds a fresh index when a module changes.
export type Skill = { summary: string; file: string; refs: string[] };
export type SkillIndex = ReadonlyMap<string, Skill>;
export type SkillRoot = { module: string; dir: string };

const NAME = /^[a-z0-9][a-z0-9-]*$/;
const Front = z.looseObject({ name: z.string().optional(), description: z.string().trim().min(1).refine((d) => !d.includes("\n"), "one line") });

export function loadSkills(roots: readonly SkillRoot[]): SkillIndex {
  const index = new Map<string, Skill>();
  for (const root of roots) {
    // A skill is its module's own files: a link out of the module's folder is refused, never followed.
    const base = realpathSync(root.dir) + sep;
    const inside = (path: string, what: string) => {
      if (!realpathSync(path).startsWith(base) || (what === "file" && !statSync(path).isFile())) throw new Error(`module ${root.module}: ${path} must be a ${what} inside the module`);
    };
    const dir = join(root.dir, "skills");
    if (!existsSync(dir)) continue;
    inside(dir, "folder");
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, d.name, "SKILL.md");
      if (!d.isDirectory() || !existsSync(file)) continue;
      const id = `${root.module}.${d.name}`;
      if (index.has(id)) throw new Error(`skill ${id}: two roots for module ${root.module}`);
      if (!NAME.test(d.name)) throw new Error(`skill ${id}: a skill's folder name is a-z, 0-9 and -`);
      inside(file, "file");
      const meta = Front.safeParse(frontmatter(readFileSync(file, "utf8")));
      if (!meta.success) throw new Error(`skill ${id}: SKILL.md needs a one-line description in its frontmatter (${file})`);
      if (meta.data.name !== undefined && meta.data.name !== d.name) throw new Error(`skill ${id}: its SKILL.md name must be its folder name`);
      const refsDir = join(dir, d.name, "references");
      if (existsSync(refsDir)) inside(refsDir, "folder");
      const refs = existsSync(refsDir) ? readdirSync(refsDir).filter((f) => f.endsWith(".md")).map((f) => (inside(join(refsDir, f), "file"), f.slice(0, -3))).sort() : [];
      index.set(id, { summary: meta.data.description, file, refs });
    }
  }
  return index;
}

function frontmatter(text: string): unknown {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  return m ? Bun.YAML.parse(m[1] ?? "") : {};
}
