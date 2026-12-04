// The owner MCP's build tools (docs/design/build-in-claude.md): build_guide serves the process the owner's own Claude follows to
// build an app or a teammate, assembled from text that already exists in the product's modules (the board mounts the pinned
// product's `modules/` read-only), so it always matches the instance's version. No rule is copied here: the files hold them.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";

export type Kind = "app" | "teammate";
/** A reply stays under ~8k characters (conventions): pages of this many characters of text, with a little structure beside. */
export const PAGE = 5000;

const modulesDir = () => process.env.BOARD_MODULES_DIR ?? "/handbooks/modules";
const read = (rel: string): string => {
  const f = join(modulesDir(), rel);
  if (!existsSync(f)) throw new Error(`the product's ${rel} isn't on this board (BOARD_MODULES_DIR): the guide can't be assembled`);
  return readFileSync(f, "utf8");
};

/** One `## ` section of a Markdown file (heading included), or the whole file with no `heading`. */
const section = (text: string, heading: string): string => {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => l.trim() === `## ${heading}`);
  if (at < 0) throw new Error(`no "## ${heading}" section`);
  const end = lines.findIndex((l, i) => i > at && /^## /.test(l));
  return lines.slice(at, end < 0 ? undefined : end).join("\n").trim();
};
/** The guide file's shared part and the kind's own. */
const guideFile = (kind: Kind) => {
  const text = read("apps-platform/prompts/build-guide.md");
  return `${section(text, "For both")}\n\n${section(text, kind === "app" ? "App" : "Teammate")}`;
};

/** The copied prompt's template (the board fills it): `{{kind}}`, `{{description}}`, `{{connect}}`. */
export const promptTemplate = (): string => read("apps-platform/prompts/build-in-claude.md").trim();

/** The existing material the guide serves for a kind, by file (never copied: the files are the one home of each rule). */
function material(kind: Kind): { title: string; text: string }[] {
  const doc = (rel: string, text = read(rel)) => ({ title: rel, text });
  const common = [doc("tasks/skills/look-first/SKILL.md")];
  if (kind === "app")
    return [
      ...common,
      doc("apps-platform/agents/app-maintainer/AGENTS.md#A new app", section(read("apps-platform/agents/app-maintainer/AGENTS.md"), "A new app")),
      doc("engineering/skills/write-code/references/apps.md"),
      doc("apps-platform/design-system/guidelines.md"),
      doc("apps-platform/design-system/review-checklist.md"),
    ];
  return [
    ...common,
    doc("agent-builder/skills/design-doc/SKILL.md"),
    doc("agent-builder/skills/design-doc/template.md"),
    doc("agent-builder/skills/agent-design/SKILL.md"),
    doc("agent-builder/skills/agent-definition/SKILL.md"),
    doc("agent-anatomy.md"),
    doc("agent-builder/templates/README.md"),
  ];
}

/** Text cut into pages at line ends, losing nothing: the pages joined are the text exactly (a line longer than a page is cut where the page ends). */
export function paged(text: string, size = PAGE): string[] {
  const out: string[] = [];
  let cur = "";
  for (let line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    while (line.length > size) {
      if (cur) (out.push(cur), (cur = ""));
      out.push(line.slice(0, size));
      line = line.slice(size);
    }
    if (cur.length + line.length > size) (out.push(cur), (cur = ""));
    cur += line;
  }
  if (cur) out.push(cur);
  return out;
}

/** The guide's own pages: the process, then each piece of material under its source path. */
export function guidePages(kind: Kind): string[] {
  return paged([guideFile(kind), ...material(kind).map((m) => `---\n\n# Source: ${m.title}\n\n${m.text.trim()}`)].join("\n\n"));
}

// ---------------------------------------------------------------- the kit

/**
 * A kit's own files: text only, never built output, version control or a file that may hold a secret (the mount is a checkout: an
 * ignored `.env` or `.npmrc` may sit there). The config dotfiles the starter builds, lints and tests with (`.oxlintrc.json`, ...)
 * and its `bun.lock` (its Dockerfile needs it) are served; a package-lock the starter doesn't use is not.
 */
export const SKIP = /(^|\/)(node_modules|dist|\.git|\.ssh)(\/|$)|(^|\/)(\.env[^/]*|[^/]*\.env|\.npmrc|\.netrc|\.git-credentials|[^/]*\.(pem|key|p12|pfx|jks)|id_(rsa|dsa|ecdsa|ed25519)|credentials[^/]*|[^/]*secrets?\.[^/]+)$|(^|\/)package-lock\.json$|\.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf|pdf|zip|gz)$/i;

function walk(root: string, rel = ""): string[] {
  return readdirSync(join(root, rel), { withFileTypes: true }).flatMap((e) => {
    const at = rel ? `${rel}/${e.name}` : e.name;
    return e.isSymbolicLink() || SKIP.test(at) ? [] : e.isDirectory() ? walk(root, at) : [at];
  });
}

/**
 * The kit's files by served path. An app: the `app` template (the module's shape) and the starter's tracked files; a teammate: every
 * other template. Templates are listed from the folder, so a new one appears here without a change.
 */
function kitEntries(kind: Kind, module?: string): { path: string; abs: string; bytes: number }[] {
  // Improving: the instance's own local module as it is now (the instance checkout, as the board reads handbooks from it).
  if (module) {
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(module)) throw new Error("module is a local module's name");
    const root = join(process.env.BOARD_INSTANCE_DIR ?? "/handbooks/instance", "modules", module);
    if (!existsSync(join(root, "module.yaml"))) throw new Error(`this instance has no local module ${module}`);
    return walk(root).map((f) => ({ path: `module/${f}`, abs: join(root, f), bytes: statSync(join(root, f)).size })).sort((a, b) => (a.path < b.path ? -1 : 1));
  }
  const templates = join(modulesDir(), "agent-builder/templates");
  const roots: [string, string][] =
    kind === "app"
      ? [["template/app", "agent-builder/templates/app"], ["starter", "apps-platform/starter"]]
      : existsSync(templates) ? readdirSync(templates, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith("app")).map((e): [string, string] => [`template/${e.name}`, `agent-builder/templates/${e.name}`]) : [];
  const out = roots.flatMap(([as, dir]) => {
    if (!existsSync(join(modulesDir(), dir))) return [];
    return walk(join(modulesDir(), dir)).map((f) => ({ path: `${as}/${f}`, abs: join(modulesDir(), dir, f), bytes: statSync(join(modulesDir(), dir, f)).size }));
  });
  if (!out.length) throw new Error(`this product has no ${kind} kit (agent-builder/templates)`);
  return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** One kit file's text, or the index (every path with its size) when no path is given: the kit's pages. */
export function kitPages(kind: Kind, path?: string, module?: string): string[] {
  const files = kitEntries(kind, module);
  const missing = kind === "app" && !files.some((f) => f.path.startsWith("template/app/")) ? "\n\nThis product version has no app template: write module.yaml from the guide's material.\n" : "";
  if (!path) return paged(`${files.length} files.${missing} Fetch one with its path (template/… is the module's shape, starter/… the app's code, module/… the existing module); sizes are characters, to budget the card with.\n\n${files.map((f) => `${f.path}  ${f.bytes}`).join("\n")}`);
  const f = files.find((x) => x.path === path) ?? (() => { throw new Error(`no kit file ${path.slice(0, 120)}: read the index first (no path)`); })();
  return paged(readFileSync(f.abs, "utf8"));
}

/** The repository an existing local module's app lives in (its `apps:` entry's `own_repo`), if it names one. */
export function moduleAppRepo(module: string): string | undefined {
  const f = join(process.env.BOARD_INSTANCE_DIR ?? "/handbooks/instance", "modules", module, "module.yaml");
  if (!existsSync(f)) return undefined;
  const apps = (YAML.parse(readFileSync(f, "utf8"))?.apps ?? []) as { own_repo?: unknown }[];
  return apps.map((a) => a?.own_repo).find((r): r is string => typeof r === "string");
}

/** The design tokens' names (custom properties of the starter's tokens.css): what mockups and code may use, by name. */
export function designTokens(): string[] {
  const css = read("apps-platform/starter/src/styles/tokens.css");
  return [...new Set([...css.matchAll(/^\s*(--[a-z0-9-]+):/gm)].map((m) => m[1]!))].slice(0, 200);
}

/** The agent holding `role` in the grants table, by its compiled name: how the board finds the App builder (never by key). */
export function agentWithRole(role: string, grants: { agents?: Record<string, { key?: string; roles?: string[] }> } | undefined, compiled: { agents?: Record<string, { name?: string }> } | undefined): { key: string; name: string } | null {
  const key = Object.values(grants?.agents ?? {}).find((g) => g.roles?.includes(role))?.key;
  return key ? { key, name: compiled?.agents?.[key]?.name ?? key } : null;
}
