// Module pages (Decision 8): each `pages` view is an MCP Apps resource its module serves, framed on this origin under its
// own sandbox CSP, so the module's HTML reaches nothing but the web's postMessage bridge. The page calls only the tools
// it declares, through the route below; a settings change it proposes is inert until the owner's Save.
import { readFileSync } from "node:fs";
import type { InvokeResult, LoadedModule } from "../modhost/index.ts";
import { NATIVE_APPS_PAGE, PAGE_ID } from "@aidenhq/core-sdk";
import { z } from "zod";
import { errText, isMap, type Refusal, refuse, type WorkspaceId } from "../kinds/index.ts";
import { CORE_CONNECTION, moduleScope, type Catalog, type ModuleFacts, type Settings, type SettingsPorts } from "../settings/index.ts";
import type { Store } from "../store/index.ts";
import type { ToolResult, Writes } from "../writes/index.ts";
import { Ok, PagesList, PageToolAnswer, PageToolInput, SecretMapInput, SecretMaps } from "./contract.ts";
import type { McpPagesPort } from "./mcp.ts";
import { isRaw, isRefusal, NoInput, route, type AnyRoute, type RawRoute } from "./route.ts";

const VIEW_MIME = "text/html;profile=mcp-app";
// Copied byte for byte from services/board/src/module-views.ts: an opaque origin with no network, cookies or navigation.
const FRAME_CSP =
  "sandbox allow-scripts allow-forms; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
const FRAME_TYPE = `${VIEW_MIME};charset=utf-8`;
// A key a secret map may hold.
const MAP_KEY = /^[a-z0-9][a-z0-9_-]{0,62}$/;

type SecretMapDecl = { secret: string; keys_from: string; fields: z.infer<typeof SecretMaps>["maps"][number]["fields"] };
/** One declared page, from its module's validated manifest; `connection` is one of that module's own connections. */
export type PageDecl = { id: string; title: string; icon: string; order: number; module: string; connection: string; view: string; tools: string[]; settings?: string[]; secret_maps?: SecretMapDecl[]; static?: boolean };

/**
 * The pages the given modules declare (the manifest schema already holds each entry to its shape and its module's own
 * connection); a page whose id another module's page already took is left out, loudly. Sorted by `order`, then id.
 */
export function declaredPages(modules: Iterable<Pick<LoadedModule, "name" | "manifest">>): PageDecl[] {
  const out: PageDecl[] = [];
  // In name order, so of two modules declaring one page id the same one keeps it on every read.
  for (const m of [...modules].sort((a, b) => a.name.localeCompare(b.name))) {
    for (const [id, { view, settings, secret_maps, static: fixed, ...rest }] of Object.entries(m.manifest.pages ?? {})) {
      // The Board draws `apps` itself on the apps platform's tools: no other module serves that id.
      if (id === NATIVE_APPS_PAGE && m.name !== "apps-platform") {
        console.error(`board: module ${m.name}'s page ${id} is left out: the Apps page is the apps platform's`);
        continue;
      }
      if (out.some((p) => p.id === id)) {
        console.error(`board: module ${m.name}'s page ${id} is left out: module ${out.find((p) => p.id === id)?.module ?? "?"} already has a page by that id`);
        continue;
      }
      out.push({ id, module: m.name, view: view ?? `ui://${m.name}/page`, ...rest, ...(settings ? { settings } : {}), ...(secret_maps ? { secret_maps } : {}), ...(fixed ? { static: true } : {}) });
    }
  }
  return out.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}

/** Phase 3a's module host as pages use it: the pages of enabled modules, `Workers.invoke` for a page's view, the host's
 * read path for its read tools (`readOwner`) and `registerOpNamespace`. */
export type PagesPort = {
  pages(ws: WorkspaceId): PageDecl[];
  /** The loaded module's build digest: a static page's kept frame is for that build. */
  digestOf?(module: string): string | undefined;
  invoke(module: string, op: string, input: unknown, deadlineMs: number): Promise<InvokeResult>;
  read(connection: string, tool: string, args: unknown): Promise<ToolResult>;
  registerOpNamespace?(prefix: string, schema: z.ZodType): void;
};
/** Phase 3a's credential store for a module's JSON-map secret, one key at a time; values are never read back. */
export type SecretsPort = {
  keys(ws: WorkspaceId, module: string, secret: string): Promise<string[]>;
  // null clears the key.
  put(ws: WorkspaceId, module: string, secret: string, key: string, entry: Record<string, string> | null): Promise<{ ok: true } | Refusal>;
};

export type PagesDeps = {
  store: Store;
  pages: PagesPort;
  settings: Pick<Settings, "catalog" | "checkSecret" | "read">;
  modules: SettingsPorts["modules"];
  writes: Pick<Writes, "ownerWrite">;
  secrets: SecretsPort;
  // How long a page's view may take; a read tool keeps its connection's own timeout.
  frameMs?: number;
};

/** The keys a page may propose: its module's own, plus the page's `settings:` list within its module and those it requires. */
export function allowedKeysOf(page: PageDecl, catalog: Catalog, modules: ModuleFacts[]): string[] {
  const own = catalog.all().flatMap(([key, d]) => (d.module === page.module ? [key] : []));
  const inScope = moduleScope(page.module, modules, catalog);
  return [...new Set([...own, ...(page.settings ?? []).filter(inScope)])];
}


/** The keys `keys_from` (`<setting>[.<path>][].<field>`) names in the setting's value: valid keys only, in order, once each. */
function mapKeys(keysFrom: string, settingValue: unknown): string[] {
  const [path = "", field = ""] = keysFrom.split("[].");
  let v = settingValue;
  for (const k of path.split(".").slice(1)) v = isMap(v) && Object.hasOwn(v, k) ? v[k] : undefined;
  const keys = (Array.isArray(v) ? v : []).flatMap((e) => {
    // An entry is `{ <field>: key }` or the bare key, as the setting accepts either.
    const k = typeof e === "string" ? e : isMap(e) ? e[field] : undefined;
    return typeof k === "string" && MAP_KEY.test(k) ? [k] : [];
  });
  return [...new Set(keys)];
}

// The host's answer to `page:<id>`: the MCP resources/read result holding the page's view.
const PageResource = z.object({ contents: z.array(z.object({ uri: z.string(), mimeType: z.string().optional(), text: z.string().optional(), blob: z.string().optional() })) });
// What a module tool answers with, as the host reads it: a proposal is its `_aidenhq.settings_change`.
const Proposed = z.object({ _aidenhq: z.object({ settings_change: z.array(z.unknown()) }) });

// The shared page kit (the bridge, helpers and common styles), inlined into a view at its `/*kit:css*/` and `/*kit:js*/` markers:
// a module serves its own parts only, and the frame gives every page the one kit.
const KIT_CSS = readFileSync(new URL("./page-kit.css", import.meta.url), "utf8");
const KIT_JS = readFileSync(new URL("./page-kit.js", import.meta.url), "utf8");
const withKit = (html: string) => html.replace("/*kit:css*/", () => KIT_CSS).replace("/*kit:js*/", () => KIT_JS);

function viewHtml(page: PageDecl, value: unknown): string | undefined {
  const r = PageResource.safeParse(value);
  const c = r.success ? r.data.contents.find((x) => x.uri === page.view) : undefined;
  if (!c || (c.mimeType ?? "").replace(/\s/g, "") !== VIEW_MIME) return undefined;
  if (c.text !== undefined) return withKit(c.text);
  return c.blob !== undefined ? withKit(Buffer.from(c.blob, "base64").toString("utf8")) : undefined;
}

const answer = (value: unknown) => {
  const p = Proposed.safeParse(value);
  return { result: value, ...(p.success ? { proposal: p.data._aidenhq.settings_change } : {}) };
};

/** The page routes: the frame, the page's tool calls and its secret maps, all from the owner's session. */
export function pageRoutes(d: PagesDeps): AnyRoute[] {
  d.pages.registerOpNamespace?.("page", z.string().regex(PAGE_ID));
  const frameMs = d.frameMs ?? 10_000;
  // The frames of static pages by module build (bounded: a build that moved on is never asked for again).
  const frames = new Map<string, string>();
  const pageOf = (ws: WorkspaceId, id: string) => d.pages.pages(ws).find((p) => p.id === id);

  // The host returns a timeout at the deadline; this one holds even if it doesn't, so a hung module never holds a request.
  async function invoke(module: string, op: string, input: unknown, ms: number): Promise<InvokeResult> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<InvokeResult>((res) => {
      timer = setTimeout(() => res({ error: "timeout", why: `${module} didn't answer within ${ms / 1000} s` }), ms);
    });
    const call = d.pages.invoke(module, op, input, ms).catch((err: unknown): InvokeResult => ({ error: "failed", why: errText(err) }));
    try {
      return await Promise.race([call, late]);
    } finally {
      clearTimeout(timer);
    }
  }
  const failed = (r: Exclude<InvokeResult, { ok: true }>) => refuse(r.error === "timeout" ? "page_timeout" : "page_failed", r.why.slice(0, 300));

  const frame: RawRoute = {
    method: "GET",
    path: "/api/pages/:id/frame",
    auth: "session",
    async raw(_req, ctx) {
      const err = (status: number, r: Refusal) => Response.json({ code: r.code, why: r.why }, { status, headers: { "cache-control": "no-store" } });
      const page = pageOf(ctx.ws, ctx.params.id ?? "");
      if (!page) return err(404, refuse("not_found", "no such page"));
      // A page that declares itself static is asked of its module once per build of the module (its data arrives through its tools).
      const digest = page.static ? d.pages.digestOf?.(page.module) : undefined;
      const key = digest === undefined ? undefined : `${page.module}\0${digest}\0${page.id}\0${page.view}`;
      let html = key === undefined ? undefined : frames.get(key);
      if (html === undefined) {
        const r = await invoke(page.module, `page:${page.id}`, {}, frameMs);
        if (!("ok" in r)) return err(r.error === "timeout" ? 504 : 502, failed(r));
        html = viewHtml(page, r.value);
        if (html === undefined) return err(502, refuse("page_failed", `${page.module} didn't serve ${page.view} as ${VIEW_MIME}`));
        if (key !== undefined) {
          frames.set(key, html);
          for (const k of frames.keys()) if (frames.size > 64) frames.delete(k);
        }
      }
      return new Response(html, {
        headers: { "content-security-policy": FRAME_CSP, "x-frame-options": "SAMEORIGIN", "cache-control": "private, no-store", "content-type": FRAME_TYPE },
      });
    },
  };

  const tool = route({
    method: "POST",
    path: "/api/pages/:id/tools/:tool",
    auth: "session",
    input: PageToolInput,
    output: PageToolAnswer,
    async handle(ctx) {
      const page = pageOf(ctx.ws, ctx.params.id ?? "");
      if (!page) return refuse("not_found", "no such page");
      const name = ctx.params.tool ?? "";
      // The `core` connection changes settings and authority: a page proposes those through the Save bar, never a tool.
      if (!page.tools.includes(name) || page.connection === CORE_CONNECTION) return refuse("not_declared", `the page ${page.id} doesn't declare ${name}`);
      const { rows } = await d.store.pool.query("select access from core.tools where workspace_id = $1 and connection = $2 and tool = $3", [ctx.ws, page.connection, name]);
      const access = z.enum(["read", "write", "destructive"]).safeParse(rows[0]?.access);
      if (!access.success) return refuse("not_declared", `${page.connection} serves no tool ${name}`);
      // A read runs through the module host's read path (argument checks, hooks, account binding, MCP transport).
      if (access.data === "read") return toolAnswer(await d.pages.read(page.connection, name, ctx.input.arguments));
      // The executor dispatches by connection, so a write must be the page module's own: never another module's tool.
      const own = d.modules(ctx.ws).find((m) => m.name === page.module && m.writeTools.includes(`${page.connection}.${name}`));
      if (!own) return refuse("not_declared", `${name} isn't a write tool of ${page.module}`);
      // A frame's script can call a tool without a press: only an official module's own page code is trusted with a destructive one.
      if (access.data === "destructive" && own.tier !== "official") return refuse("destructive", `${name} is destructive: only an official module's page calls it`);
      // A write, a destructive one too, is the owner's own press: the owner's action on the write record (no review), keyed by the press, so a retry applies once and has a receipt.
      if (!ctx.input.request) return refuse("needs_request", "a page's write carries the request id of its press");
      if (!ctx.user) return refuse("not_owner", "only the owner's own session calls a page's write");
      const out = await d.writes.ownerWrite(ctx.ws, { connection: page.connection, tool: name, args: ctx.input.arguments, user: ctx.user, key: `page:${page.id}:${name}:${ctx.input.request}` });
      return out.kind === "refused" && out.code === "conflict" ? refuse("duplicate", "this request id already sent different arguments") : toolAnswer(out);
    },
  });

  function toolAnswer(out: ToolResult) {
    switch (out.kind) {
      case "ok":
        return answer(out.result);
      case "refused":
        return refuse(out.code, out.why);
      case "failed":
        return refuse("tool_failed", out.error.slice(0, 300));
      case "unknown":
        return refuse("delivery_unknown", "the module may or may not have acted: the owner's task view shows the write");
      default: {
        const never: never = out;
        return never;
      }
    }
  }

  const secretValue = async (ws: WorkspaceId, keysFrom: string) => {
    const key = keysFrom.split(/[.[]/)[0] ?? "";
    return (await d.settings.read(ws, [{ kind: "setting", key }]))[0]?.value;
  };

  const listMaps = route({
    method: "GET",
    path: "/api/pages/:id/secret-maps",
    auth: "session",
    input: NoInput,
    output: SecretMaps,
    async handle(ctx) {
      const page = pageOf(ctx.ws, ctx.params.id ?? "");
      if (!page) return refuse("not_found", "no such page");
      const maps = [];
      for (const sm of page.secret_maps ?? []) {
        const stored = await d.secrets.keys(ctx.ws, page.module, sm.secret);
        const wanted = mapKeys(sm.keys_from, await secretValue(ctx.ws, sm.keys_from));
        // Every key the setting names, then any stored key it no longer names: that one can only be cleared.
        const keys = [...wanted.map((key) => ({ key, set: stored.includes(key), listed: true })), ...stored.filter((k) => !wanted.includes(k)).map((key) => ({ key, set: true, listed: false }))];
        maps.push({ secret: sm.secret, fields: sm.fields, keys });
      }
      return { maps };
    },
  });

  const putMap = route({
    method: "POST",
    path: "/api/pages/:id/secret-maps",
    auth: "session",
    input: SecretMapInput,
    output: Ok,
    async handle(ctx) {
      const page = pageOf(ctx.ws, ctx.params.id ?? "");
      if (!page) return refuse("not_found", "no such page");
      const { secret, key, values } = ctx.input;
      const sm = (page.secret_maps ?? []).find((x) => x.secret === secret);
      if (!sm) return refuse("not_found", "this page keeps no such sign-ins");
      let entry: Record<string, string> | null = null;
      if (values) {
        const unknown = Object.keys(values).find((k) => !sm.fields.some((f) => f.name === k));
        if (unknown !== undefined) return refuse("invalid", "not one of this page's fields");
        // A password and a key keep their whitespace exactly as typed (a key's trailing newline is part of it); the rest is trimmed.
        entry = {};
        for (const f of sm.fields) {
          const v = f.kind === "password" || f.kind === "key" ? values[f.name] : values[f.name]?.trim();
          if (!v) {
            if (f.kind !== "totp") return refuse("invalid", `fill in ${f.label} (a TOTP seed is optional)`);
            continue;
          }
          if (v.length > (f.maxLength ?? 300)) return refuse("invalid", `${f.label} is longer than ${f.maxLength ?? 300} characters`);
          entry[f.name] = v;
        }
        // A new entry only for a key the setting names; a clear works for any stored key.
        if (!mapKeys(sm.keys_from, await secretValue(ctx.ws, sm.keys_from)).includes(key)) return refuse("invalid", "that isn't one of the keys this page lists");
      }
      // The declared shape and the module's own check, before anything is stored. A shape with fields describes one entry;
      // a pattern describes the whole map's text, so the entry is checked as a map holding just this key.
      const fields = d.modules(ctx.ws).find((m) => m.name === page.module)?.secrets[sm.secret]?.shape?.fields;
      const value = entry && (fields ? entry : JSON.stringify({ [key]: entry }));
      const bad = await d.settings.checkSecret(ctx.ws, { module: page.module, name: sm.secret, key, op: entry ? "set" : "clear", ...(value ? { value } : {}) });
      if (bad) return bad;
      return d.secrets.put(ctx.ws, page.module, sm.secret, key, entry);
    },
  });

  const list = route({
    method: "GET",
    path: "/api/pages",
    auth: "session",
    input: NoInput,
    output: PagesList,
    handle: async (ctx) => {
      if (!ctx.user) return refuse("not_owner", "sign in as the owner");
      return { pages: d.pages.pages(ctx.ws).map((p) => ({ id: p.id, title: p.title, icon: p.icon, order: p.order, module: p.module })) };
    },
  });

  return [list, frame, tool, listMaps, putMap];
}

const Envelope = z.object({
  content: z.array(z.union([z.object({ type: z.literal("text"), text: z.string() }), z.object({ type: z.literal("image"), data: z.string(), mimeType: z.string() })])),
  structuredContent: z.record(z.string(), z.unknown()).optional(),
  isError: z.boolean().optional(),
});

/**
 * The owner MCP's module pages: the registry, frame and checked tool route the web uses, called in process as the owner. A page's
 * write is the owner's press (a fresh request id per call); a refusal is the route's own.
 */
export function mcpPagesPort(routes: AnyRoute[], pages: PagesPort, origin: () => string): McpPagesPort {
  const find = (method: string, path: string) => routes.find((r) => r.method === method && r.path === path);
  return {
    // The Board draws `apps` itself (its tools are the owner MCP's `apps`): the platform serves no MCP view for it.
    pages: (ws) => pages.pages(ws).filter((p) => p.id !== NATIVE_APPS_PAGE).map((p) => ({ id: p.id, module: p.module, title: p.title, view: p.view, tools: p.tools })),
    async html(ws, id) {
      const frame = find("GET", "/api/pages/:id/frame");
      if (!frame || !isRaw(frame)) throw new Error("the page frame route is missing");
      const req = new Request(`${origin()}/api/pages/${encodeURIComponent(id)}/frame`);
      const res = await frame.raw(req, { ws, via: "mcp", params: { id }, req });
      if (!res.ok) throw new Error(`the page view answered ${res.status}`);
      return res.text();
    },
    async call(ws, user, page, tool, args) {
      const t = find("POST", "/api/pages/:id/tools/:tool");
      if (!t || isRaw(t)) throw new Error("the page tool route is missing");
      const out = await t.handle({ ws, user, via: "mcp", params: { id: page, tool }, input: { arguments: args, request: crypto.randomUUID() }, req: new Request(`${origin()}/api/pages/${encodeURIComponent(page)}/tools/${encodeURIComponent(tool)}`) });
      if (isRefusal(out)) return out;
      const done = PageToolAnswer.parse(JSON.parse(JSON.stringify(out)));
      // A tool that answered an MCP result keeps its envelope; any other answer is wrapped. A settings proposal stays inert: it is saved on the Board.
      const env = Envelope.safeParse(done.result);
      if (env.success) return { content: env.data.content, ...(env.data.structuredContent ? { structuredContent: env.data.structuredContent } : {}), ...(env.data.isError ? { isError: true } : {}) };
      const note = done.proposal ? ` This proposes a settings change that is not applied: the owner makes it on the Board, ${origin()}/#/agents/m/${page}.` : "";
      return { content: [{ type: "text", text: `${JSON.stringify(done.result ?? null)}${note}` }], structuredContent: isMap(done.result) ? done.result : { result: done.result ?? null } };
    },
  };
}
