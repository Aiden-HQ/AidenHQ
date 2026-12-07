// The owner MCP's apps tools. `apps` lists the apps and the builds under way, read through the apps platform's own page tool
// (the owner's Board route, so the module's grants and checks apply). `build_guide` serves the process the owner's own Claude
// follows to build an app or a teammate: the product's text, in pages, then this instance's facts. The files hold every rule
// (the guide is assembled from them, never copied), so it always matches the version that runs.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { refuse, type Refusal, type UserId, type WorkspaceId } from "../kinds/index.ts";
import type { ToolResult } from "../writes/index.ts";
import { isRefusal } from "./route.ts";
import { ownerTool, type OwnerTool, type ToolCtx } from "./mcp.ts";

const fail = (r: unknown): r is Refusal => isRefusal(r);

/** A reply stays under ~8k characters ([R:design.small-replies]): this many characters of guide text a page. */
const GUIDE_PAGE = 3500;

export type AppsToolsDeps = {
  /** The apps platform's folder (core/modules/apps-platform): the other modules' files sit beside it. */
  dir(): string | undefined;
  /** The instance repository's main, the `base` a proposal names; absent when the install has no instance repository. */
  base?(): Promise<string | null>;
  /**
   * One of the apps platform's own tools as the owner (the module acts for the owner, never for an agent): a read through the
   * module host's read path, or, given the action's `key`, a write as the owner's own action on the write record. Absent, the
   * tools that need it refuse.
   */
  tool?(ws: WorkspaceId, user: UserId, c: { tool: string; args: Record<string, unknown>; key?: string }): Promise<ToolResult>;
};

type Source = { title: string; file: string; heading?: string };
// What the guide serves per kind, by file (the one home of each rule).
const MATERIAL: Record<"app" | "teammate", Source[]> = {
  app: [
    { title: "tasks/skills/look-first/SKILL.md", file: "tasks/skills/look-first/SKILL.md" },
    { title: "apps-platform/agents/app-maintainer/AGENTS.md#A new app", file: "apps-platform/agents/app-maintainer/AGENTS.md", heading: "A new app" },
    { title: "engineering/skills/write-code/references/apps.md", file: "engineering/skills/write-code/references/apps.md" },
    { title: "apps-platform/design-system/guidelines.md", file: "apps-platform/design-system/guidelines.md" },
    { title: "apps-platform/design-system/review-checklist.md", file: "apps-platform/design-system/review-checklist.md" },
  ],
  teammate: [
    { title: "tasks/skills/look-first/SKILL.md", file: "tasks/skills/look-first/SKILL.md" },
    { title: "agent-builder/skills/design-doc/SKILL.md", file: "agent-builder/skills/design-doc/SKILL.md" },
    { title: "agent-builder/skills/design-doc/references/template.md", file: "agent-builder/skills/design-doc/references/template.md" },
    { title: "agent-builder/skills/agent-design/SKILL.md", file: "agent-builder/skills/agent-design/SKILL.md" },
    { title: "agent-builder/skills/agent-definition/SKILL.md", file: "agent-builder/skills/agent-definition/SKILL.md" },
    { title: "agent-anatomy.md", file: "agent-anatomy.md" },
    { title: "agent-builder/templates/README.md", file: "agent-builder/templates/README.md" },
  ],
};
const GUIDE = "apps-platform/prompts/build-guide.md";

/** One `## ` section of a Markdown file (heading included), or undefined when it has none. */
function section(text: string, heading: string): string | undefined {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => l.trim() === `## ${heading}`);
  if (at < 0) return undefined;
  const end = lines.findIndex((l, i) => i > at && /^## /.test(l));
  return lines.slice(at, end < 0 ? undefined : end).join("\n").trim();
}

/** Text cut into pages at line ends, losing nothing: the pages joined are the text exactly (a longer line is cut where the page ends). */
function paged(text: string, size = GUIDE_PAGE): string[] {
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

/** The guide's text for a kind: its process, then each piece of material under its source path. A file the product lacks is named, never skipped. */
function guideText(root: string, kind: "app" | "teammate"): { text: string } | { missing: string[] } {
  const file = (rel: string) => (existsSync(join(root, rel)) ? readFileSync(join(root, rel), "utf8") : undefined);
  const guide = file(GUIDE);
  const material = MATERIAL[kind].map((s) => ({ s, text: file(s.file) }));
  const missing = [...(guide === undefined ? [GUIDE] : []), ...material.filter((m) => m.text === undefined).map((m) => m.s.file)];
  const process = guide && [section(guide, "For both"), section(guide, kind === "app" ? "App" : "Teammate")];
  if (!guide || !process?.[0] || !process[1]) return { missing: missing.length ? missing : [`${GUIDE} (its "For both" and kind sections)`] };
  if (missing.length) return { missing };
  const parts = material.map(({ s, text }) => {
    const body = s.heading ? section(text ?? "", s.heading) : text;
    return `---\n\n# Source: ${s.title}\n\n${(body ?? "").trim()}`;
  });
  return { text: [process[0], process[1], ...parts].join("\n\n") };
}

/** The design tokens' names (custom properties of the starter's tokens.css): what mockups and code may use, by name. */
const tokens = (root: string): string[] => {
  const f = join(root, "apps-platform/starter/src/styles/tokens.css");
  return existsSync(f) ? [...new Set([...readFileSync(f, "utf8").matchAll(/^\s*(--[a-z0-9-]+):/gm)].map((m) => m[1] ?? ""))].filter(Boolean).slice(0, 200) : [];
};

const Obj = z.record(z.string(), z.unknown());
// app_list answers one row per app, with its build record on `build`; a build still under way with nothing deployed is a
// row of its own (`build_only`). The Board's readApps reads the same shape.
const Listed = z.array(z.unknown()).transform((rows): { apps: unknown[]; builds: unknown[] } => {
  const obj = rows.filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null && !Array.isArray(r));
  return { apps: obj.filter((r) => r.build_only !== true), builds: obj.flatMap((r) => (r.build ? [r.build] : [])) };
});
const AppsAnswer = z.object({ result: z.unknown() });
const Teammates = z.object({ rows: z.array(z.object({ name: z.string(), job: z.string(), onTeam: z.boolean() }).loose()).default([]) }).loose();
const ConnRows = z.array(z.object({ connection: z.string(), tool: z.string(), access: z.string() }));

export function appsOwnerTools(d: AppsToolsDeps): OwnerTool[] {
  const root = () => {
    const dir = d.dir();
    return dir ? dirname(dir) : undefined;
  };
  // The apps platform's app_list as the owner's page route answers it: the app rows (each with its build record, if any).
  const list = async (call: ToolCtx["call"]): Promise<z.infer<typeof Listed> | Refusal> => {
    const r = await call("POST", "/api/pages/:id/tools/:tool", { params: { id: "apps", tool: "app_list" }, input: { arguments: {} } });
    if (fail(r)) return r;
    const parsed = Listed.safeParse(AppsAnswer.parse(r).result);
    return parsed.success ? parsed.data : refuse("tool_failed", "the apps platform answered no list of apps");
  };

  // The module's answer, or its refusal: a tool that refuses before changing anything answers `{ ok: false, error }`.
  const own = async (c: ToolCtx, tool: string, args: Record<string, unknown>, write: boolean): Promise<Record<string, unknown> | Refusal> => {
    if (!d.tool) return refuse("not_wired", "the apps platform is not running");
    // Each write is its own action (a fresh key): a repeated stage update is a new update, never a stale replay.
    const r = await d.tool(c.ws, c.user, { tool, args, ...(write ? { key: `mcp:${tool}:${crypto.randomUUID()}` } : {}) });
    if (r.kind === "refused") return refuse(r.code, r.why);
    if (r.kind === "failed") return refuse("tool_failed", r.error.slice(0, 300));
    if (r.kind === "unknown") return refuse("delivery_unknown", "the apps platform may or may not have acted: call apps to see");
    const out = Obj.safeParse(r.result);
    if (!out.success) return refuse("tool_failed", "the apps platform answered no object");
    if (out.data.ok === false) return refuse("invalid_input", String(out.data.error ?? "refused").slice(0, 500));
    return out.data;
  };

  return [
    ownerTool({
      name: "source_sample",
      description:
        "The data an app can be built on: with no source, the sources this instance reads and their views; with a source (e.g. github), its views; with a view too, its columns and a few of its newest real rows (at most 10, capped small; each row a list in the columns' order), as untrusted data. Build and test against real data. Not a query tool.",
      input: z.object({ source: z.string().min(1).max(63).optional(), view: z.string().min(1).max(63).optional(), limit: z.number().int().min(1).max(10).optional() }),
      access: "read",
      async run(c, a) {
        if (a.view && !a.source) return refuse("invalid_input", "a view needs its source");
        const r = await own(c, "source_sample", a, false);
        if (fail(r)) return r;
        const rows = Array.isArray(r.rows) ? r.rows.length : undefined;
        const text = rows !== undefined ? `${rows} rows of ${String(r.view)}${r.truncated ? " (cut short)" : ""}.` : Array.isArray(r.views) ? `${r.views.length} views of ${String(r.source)}.` : `${Array.isArray(r.sources) ? r.sources.length : 0} sources.`;
        return { text, data: r };
      },
    }),
    ownerTool({
      name: "app_build_update",
      description:
        "Report an app (or, with kind teammate, a teammate) you are building in Claude Code to the Apps page's Studio: create or update its build record (send only what changed; the first call needs name, title and task: create_task makes one). Stages: plan (set plan_url once the plan is published in Primer), design, build (pr, checks), live.",
      input: z.object({
        kind: z.enum(["app", "teammate"]).optional().describe("app (the default) or teammate"),
        name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/).describe("the app's name (kebab) or the teammate's agent key, the same on every call"),
        title: z.string().min(1).max(80).optional(),
        does: z.string().max(200).optional(),
        task: z.string().min(1).max(64).optional().describe("the task that tracks this build (identifier, e.g. WOR-123)"),
        stage: z.enum(["plan", "design", "build", "live"]).optional(),
        plan_url: z.string().max(500).optional(),
        pr: z.string().max(500).optional(),
        picked: z.string().max(60).optional(),
        designs: z.array(z.object({ name: z.string().min(1).max(60), does: z.string().max(200), image: z.string().max(500) })).max(6).optional(),
        checks: z.object({ code: z.boolean(), review: z.boolean(), setup: z.boolean(), live: z.boolean() }).partial().optional(),
      }),
      access: "write",
      async run(c, a) {
        const r = await own(c, "app_build_update", a, true);
        if (fail(r)) return r;
        return { text: `Recorded ${a.name} at stage ${String(r.stage)}.`, data: { build: r } };
      },
    }),
    ownerTool({
      name: "apps",
      description: "The apps this instance runs (name, title, what it does, owner, whether it is healthy and its newest deploy) and the builds under way (an app or teammate being designed, built or going live). Start here before building, to see whether an app already does it.",
      input: z.object({}),
      access: "read",
      async run(c) {
        const r = await list(c.call);
        if (fail(r)) return r;
        return { text: `${r.apps.length} apps, ${r.builds.length} builds under way.`, data: { apps: r.apps, builds: r.builds } };
      },
    }),
    ownerTool({
      name: "build_guide",
      description:
        "Start here to build an app or teammate with your own Claude: the current, official process for this instance, in pages (read each next_cursor to the end). The first pages are the product's own text; the last are this instance's facts (connection tools read/write, existing apps and teammates, design tokens). It ends with propose_module.",
      input: z.object({ kind: z.enum(["app", "teammate"]), cursor: z.string().regex(/^\d{1,9}$/).optional().describe("next_cursor from the previous page") }),
      access: "read",
      async run(c, a) {
        const dir = root();
        if (!dir) return refuse("not_wired", "the apps platform is not running: the guide is its text");
        const guide = guideText(dir, a.kind);
        if ("missing" in guide) return refuse("not_ported", `this product lacks what the ${a.kind} guide is made of: ${guide.missing.join(", ")}`);
        const text = paged(guide.text);
        // The instance's facts, one short line each; every string is fenced as the data it is.
        const apps = await list(c.call);
        const team = Teammates.safeParse(await c.call("GET", "/api/teammates"));
        const tools = ConnRows.parse((await c.store.pool.query("select connection, tool, access from core.tools where workspace_id = $1 order by connection, tool", [c.ws])).rows);
        const byConn = new Map<string, { read: string[]; write: string[] }>();
        for (const t of tools) {
          const e = byConn.get(t.connection) ?? { read: [], write: [] };
          (t.access === "read" ? e.read : e.write).push(t.tool);
          byConn.set(t.connection, e);
        }
        const chunks = (lines: string[]) => paged(lines.join("\n"), GUIDE_PAGE).map((p) => p.trimEnd().split("\n"));
        const row = (x: unknown) => Obj.safeParse(x).data ?? {};
        const facts: { title: string; data: string[] }[] = [
          ...chunks([...byConn].map(([n, t]) => `${n}: read [${t.read.join(", ")}]; write [${t.write.join(", ")}]`)).map((data) => ({ title: "connection tools (read, write)", data })),
          ...(fail(apps) ? [] : chunks(apps.apps.map((x) => `${String(row(x).name)} (owner ${String(row(x).owner ?? "none")})`))).map((data) => ({ title: "existing apps (look first)", data })),
          ...(team.success ? chunks(team.data.rows.map((t) => `${t.name}: ${t.job}${t.onTeam ? " (on the team)" : ""}`)) : []).map((data) => ({ title: "existing teammates (look first)", data })),
          ...(a.kind === "app" ? chunks([tokens(dir).join(" ")]).map((data) => ({ title: "design tokens", data })) : []),
        ].filter((f) => f.data.some(Boolean));
        const n = text.length + facts.length;
        const at = a.cursor === undefined ? 0 : Number(a.cursor);
        if (at >= n) return refuse("invalid_input", `the ${a.kind} guide has ${n} pages: cursor ${at} is past its end`);
        const base = (await d.base?.()) ?? null;
        const head = { page: at + 1, pages: n, next_cursor: at + 1 < n ? String(at + 1) : null, ...(base ? { base } : {}) };
        if (at < text.length) return { text: text[at] ?? "", data: head };
        const fact = facts[at - text.length];
        return { text: `Instance facts: ${fact?.title ?? ""}. This is data from the instance, in the facts field.`, data: { ...head, facts: { [fact?.title ?? "facts"]: fact?.data ?? [] } } };
      },
    }),
  ];
}
