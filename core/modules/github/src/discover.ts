// Zero-config discovery for Ship's conflict repair (legacy ship `discover.ts`): which paths are generated and which command
// regenerates them, read from the target branch's own files (never the PR's). Pure: the caller hands it the files.
//   globs:     `.gitattributes` `linguist-generated` and the known lockfiles only (the repo declared those); anything wider is the owner's `generated` setting.
//   commands:  per package dir, the first of: a CI job checking generated code is up to date, a command AGENTS.md names, a Makefile `generate` target, a package.json `generate` script, `go:generate` directives.
//   ambiguous: what discovery couldn't settle (the Engineer proposes the command with ship_configure; the setting then wins)
const LOCKFILES = ["bun.lock", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "go.sum", "Cargo.lock", "poetry.lock", "uv.lock"];

// The repair's plan limits (pr_apply_repair's `globs`, the check's `plan`).
const MAX_GLOBS = 200, MAX_GLOB_LEN = 300, MAX_COMMANDS = 20, MAX_DIR_LEN = 300, MAX_CMD_LEN = 500;

export type Discovered = { globs: string[]; commands: { dir: string; cmd: string }[]; ambiguous: string[] };

const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ".");
const base = (p: string) => p.slice(p.lastIndexOf("/") + 1);
// A CI job that checks generated code (its id or name): "generated code up to date", "check-generated", "codegen", …
const GEN_JOB = /generat|codegen/i;
const WHOLE = /^(make (generate|gen|codegen)|(npm|pnpm|yarn) (run )?(generate|gen|codegen)|go generate( \.\/\.\.\.)?|buf generate)$/;
const GEN_RUN = /\b(make\s+(generate|gen|codegen)\b|(npm|pnpm|yarn)\s+(run\s+)?(generate|gen|codegen)\b|go\s+generate\b|buf\s+generate\b)/;

export function discover(files: Record<string, string>): Discovered {
  // The lockfiles first: they stay when the list is capped below.
  const globs = new Set<string>(LOCKFILES.map((l) => `**/${l}`));
  const ambiguous: string[] = [];
  for (const [path, text] of Object.entries(files)) {
    if (base(path) === ".gitattributes") {
      const at = dirOf(path);
      for (const line of text.split("\n")) {
        const [pattern, ...attrs] = line.trim().split(/\s+/);
        if (!pattern || pattern.startsWith("#")) continue;
        const on = attrs.some((a) => a === "linguist-generated" || a === "linguist-generated=true");
        // An unset (`-linguist-generated`, `=false`, `!`) exempts a hand-kept file inside a generated folder: it becomes an
        // exclusion (`!<glob>`), which wins wherever both match.
        const off = attrs.some((a) => a === "-linguist-generated" || a === "!linguist-generated" || a === "linguist-generated=false");
        if (!on && !off) continue;
        const p = pattern.replace(/^\//, "");
        // A pattern with no slash matches at any depth under its .gitattributes (git's rule), a nested one's too.
        const rel = pattern.startsWith("/") || p.includes("/") ? p : `**/${p}`;
        globs.add(`${off ? "!" : ""}${at === "." ? rel : `${at}/${rel}`}`);
      }
    }
  }

  const byDir = new Map<string, string>();
  const put = (dir: string, cmd: string) => {
    if (dir.length > MAX_DIR_LEN || cmd.length > MAX_CMD_LEN) { ambiguous.push(`${dir}: \`${cmd.slice(0, 60)}…\` is too long for the repair request`); return; }
    if (!byDir.has(dir)) byDir.set(dir, cmd);
  };
  for (const [path, text] of Object.entries(files)) {
    if (!/^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)) continue;
    for (const job of jobsOf(text)) {
      if (!GEN_JOB.test(job.id) && !GEN_JOB.test(job.name)) continue;
      const runs = job.runs.filter((r) => GEN_RUN.test(r.cmd));
      // The command with its own arguments, up to the next shell operator (`go generate ./...`, not `go generate`), in its own
      // step's folder. Quoting or expansion in it is beyond this reading: the Engineer proposes the command instead.
      const cmd = runs.length === 1 ? /[^;&|]*/.exec(runs[0]!.cmd.slice(runs[0]!.cmd.search(GEN_RUN)))![0].trim() : "";
      if (cmd && !/["'`$\\]/.test(cmd)) put(runs[0]!.dir, cmd);
      else if (runs.length) ambiguous.push(`${path}: job ${job.id} ${runs.length > 1 ? `runs ${runs.length} generate commands` : "runs a generate command this can't read plainly"}`);
      else if (runs.length > 1) ambiguous.push(`${path}: job ${job.id} runs ${runs.length} generate commands`);
    }
  }
  for (const [path, text] of Object.entries(files)) {
    if (base(path) !== "AGENTS.md") continue;
    const m = /`([^`\n]*)`/g;
    for (let x = m.exec(text); x; x = m.exec(text)) if (WHOLE.test(x[1]!.trim())) { put(dirOf(path), x[1]!.trim()); break; }
  }
  for (const [path, text] of Object.entries(files)) {
    const dir = dirOf(path);
    if (/^(GNU)?[Mm]akefile$/.test(base(path)) && /^generate\s*:/m.test(text)) put(dir, "make generate");
    // ignore: a body that isn't JSON reads as none
    if (base(path) === "package.json") { try { if (JSON.parse(text)?.scripts?.generate) put(dir, "npm run generate"); } catch {} }
  }
  for (const [path, text] of Object.entries(files)) {
    if (!path.endsWith(".go") || !/^\/\/go:generate /m.test(text)) continue;
    let dir = dirOf(path);
    while (dir !== "." && !(`${dir}/go.mod` in files)) dir = dirOf(dir);
    put(dir, "go generate ./...");
  }
  // The repair request takes at most MAX_GLOBS paths, MAX_COMMANDS commands: the rest is left out and said loudly (the owner or Engineer sets `generated` with wider globs), never a request that fails every pass.
  const fit = [...globs].filter((g) => g.length <= MAX_GLOB_LEN);
  const kept = fit.slice(0, MAX_GLOBS);
  if (kept.length < globs.size) ambiguous.push(`${globs.size - kept.length} generated path(s) are left out of the repair (its request holds ${MAX_GLOBS} paths of up to ${MAX_GLOB_LEN} characters): set \`generated.globs\` with wider globs`);
  const commands = [...byDir].map(([dir, cmd]) => ({ dir, cmd }));
  if (commands.length > MAX_COMMANDS) ambiguous.push(`${commands.length - MAX_COMMANDS} generate command(s) are left out of the repair (its request holds ${MAX_COMMANDS}): set \`generated.command\``);
  return { globs: kept, commands: commands.slice(0, MAX_COMMANDS), ambiguous };
}

/** A workflow's jobs, read just enough: each job's id, name and `run:` lines with their working directory. */
function jobsOf(yaml: string) {
  type Step = { dir?: string; runs: string[] };
  const jobs: { id: string; name: string; dir: string; steps: Step[]; runs: { cmd: string; dir: string }[] }[] = [];
  let inJobs = false, jobIndent = -1, cur: (typeof jobs)[number] | undefined, step: Step | undefined, stepIndent = -1, inSteps = false, block: { indent: number } | undefined;
  const clean = (d: string) => d.replace(/^\.\//, "").replace(/\/$/, "") || ".";
  for (const raw of yaml.split("\n")) {
    const indent = raw.length - raw.trimStart().length;
    const line = raw.trim();
    if (block) {
      if (line && indent > block.indent) { step?.runs.push(line); continue; }
      if (!line) continue;
      block = undefined;
    }
    if (/^jobs:\s*$/.test(raw)) { inJobs = true; continue; }
    if (!inJobs || !line || line.startsWith("#")) continue;
    if (indent === 0) { inJobs = false; continue; }
    if (jobIndent < 0 || indent === jobIndent) {
      const m = /^([\w-]+):\s*$/.exec(line);
      if (m) { jobIndent = indent; cur = { id: m[1]!, name: "", dir: ".", steps: [], runs: [] }; jobs.push(cur); step = undefined; stepIndent = -1; inSteps = false; continue; }
    }
    if (!cur) continue;
    // The job's own keys: `steps:` opens its steps; any other key at that indent (needs, defaults, …) closes them.
    if (indent === jobIndent + 2 && !line.startsWith("- ")) { inSteps = /^steps:\s*$/.test(line); step = undefined; stepIndent = -1; }
    if (inSteps && line.startsWith("- ") && (stepIndent < 0 || indent <= stepIndent) && indent > jobIndent + 2) { stepIndent = indent; step = { runs: [] }; cur.steps.push(step); }
    const name = /^name:\s*["']?(.+?)["']?\s*$/.exec(line);
    if (name && !cur.name && indent === jobIndent + 2) cur.name = name[1]!;
    const wd = /^(?:-\s+)?working-directory:\s*["']?(.+?)["']?\s*$/.exec(line);
    if (wd) { if (step && indent >= stepIndent) step.dir = clean(wd[1]!); else cur.dir = clean(wd[1]!); }
    const run = /^(?:-\s+)?run:\s*(.*)$/.exec(line);
    if (run && step) {
      if (/^[|>][-+]?$/.test(run[1]!.trim())) block = { indent: indent + (line.startsWith("- ") ? line.length - line.replace(/^-\s+/, "").length : 0) }; // the `run` key's own column: a sibling key ends the block
      else step.runs.push(run[1]!.trim().replace(/^(["'])(.*)\1$/, "$2"));
    }
  }
  for (const j of jobs) j.runs = j.steps.flatMap((st) => st.runs.map((cmd) => ({ cmd, dir: st.dir ?? j.dir })));
  return jobs;
}

/** The files discovery reads, at most two folders deep (and every workflow), never vendored code. */
export const discoveryFile = (p: string): boolean => {
  const depth = p.split("/").length - 1;
  const name = p.slice(p.lastIndexOf("/") + 1);
  if (p.includes("node_modules/") || p.includes("vendor/")) return false;
  if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(p)) return true;
  return depth <= 2 && (name === ".gitattributes" || /^(GNU)?[Mm]akefile$/.test(name) || name === "package.json" || (name === "AGENTS.md" && depth === 0));
};
/** The most files discovery reads. */
export const DISCOVERY_FILES = 80;
