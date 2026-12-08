// Agents › Modules and the Library: each module's on/off is its `module` setting, saved by the owner (which applies at
// once, with Undo); an install fetches the listed module at its pinned sha first. The module host starts or stops a
// module from the `module.changed` event, never from here.
import { z } from "zod";
import { errText, PIN_URL, refuse, type Refusal, type UserId, type WorkspaceId } from "../kinds/index.ts";
import { browse, fetchListed, KERNEL_DIGEST, listedAt, marketplacesOf, resolveRef, suggestions, type Facts, type FetchOpts, type Marketplace, type Registry } from "../modhost/index.ts";
import { urlProblem, type Settings } from "../settings/index.ts";
import type { Store } from "../store/index.ts";
import { LibraryInstall, LibrarySuggestions, MarketplaceResolve, MarketplaceResolved, ModuleRow, ModulesList, ModuleToggle, ModuleUpdate, SettingsSaved, SharePreview, SharePreviewInput, ShareSave, ShareSaved } from "./contract.ts";
import { NoInput, route, type Route } from "./route.ts";

/** The module host as these routes read it, and the owner's marketplace list as their settings hold it (phase 3b's `marketplace` kind). */
export type LibraryPort = {
  registry(ws: WorkspaceId): Registry | undefined;
  marketplaces(ws: WorkspaceId): Promise<unknown>;
  /** The official catalogue's manifests, for the suggestions. */
  catalogue(): Facts[];
  /** The open advisories against installed modules (the module library's last check); none when it isn't running. */
  advisories?(ws: WorkspaceId): Promise<unknown>;
};
/** A local module's Share (docs/design/sharing.md), wired by the runtime where the library and the code host are named. */
export type SharePort = {
  /** What would leave and where it lands, or why it can't be read. */
  preview(ws: WorkspaceId, a: { module: string; repo: string; ref: string }): Promise<z.infer<typeof SharePreview> | Refusal>;
  /** The owner's own save of that preview: the files are read again at `source` and a different digest is refused. */
  publish(ws: WorkspaceId, user: UserId, a: z.infer<typeof ShareSave>): Promise<{ commit: string | null } | Refusal>;
};
type ModulesDeps = {
  store: Store;
  settings: Pick<Settings, "ownerSave" | "read">;
  modules: LibraryPort;
  share?: SharePort;
  fetch: FetchOpts;
  // `data/modules`: fetched modules land in its `third-party/` and `local/`.
  root: string;
};

// The "newer version" hint reads each marketplace's index; one that can't be had in this long is no hint, so a slow remote never holds the page.
const UPDATE_HINT_MS = 8_000;
const Advisory = z.object({ id: z.string(), module: z.string(), severity: z.string(), summary: z.string(), url: z.string(), fixed: z.string() });
const MarketSource = z.object({ marketplace: z.string(), url: z.string(), path: z.string(), sha: z.string() });
const Row = z.object({ name: z.string(), tier: z.enum(["official", "local", "third-party"]), state: z.string(), why: z.string().nullable(), enabled: z.boolean(), source: z.unknown() });

export function moduleRoutes(d: ModulesDeps): Route[] {
  const noOwner = refuse("not_owner", "sign in as the owner");
  const subject = (module: string) => ({ kind: "module" as const, module });
  const marketplaces = async (ws: WorkspaceId): Promise<Marketplace[] | string> => {
    try {
      return marketplacesOf((await d.modules.marketplaces(ws)) ?? []);
    } catch (e) {
      return errText(e);
    }
  };
  const current = async (ws: WorkspaceId, module: string) => (await d.settings.read(ws, [subject(module)]))[0];
  const save = (ws: WorkspaceId, user: UserId, module: string, value: unknown, base: number, via: "board" | "mcp") =>
    d.settings.ownerSave(ws, user, [{ subject: subject(module), value, base }], via);

  return [
    route({
      method: "GET",
      path: "/api/modules",
      auth: "session",
      input: NoInput,
      output: ModulesList,
      async handle(ctx) {
        if (!ctx.user) return noOwner;
        const { rows } = await d.store.pool.query("select name, tier, state, why, enabled, source from core.modules where workspace_id = $1 and digest <> $2 order by name", [ctx.ws, KERNEL_DIGEST]);
        const mods = rows.map((r) => Row.parse(r));
        const revs = new Map((await d.settings.read(ctx.ws, mods.map((m) => subject(m.name)))).map((r) => [r.key, r.rev]));
        const reg = d.modules.registry(ctx.ws);
        const mkts = await marketplaces(ctx.ws);
        const open = z.array(Advisory).catch([]).parse(await d.modules.advisories?.(ctx.ws).catch(() => []));
        const enabled = new Set(mods.filter((m) => m.enabled).map((m) => m.name));
        const needs = (name: string) => reg?.modules.get(name)?.manifest.requires ?? [];
        const giveUp = new Promise<undefined>((resolve) => void setTimeout(resolve, UPDATE_HINT_MS, undefined).unref());
        const modules = await Promise.all(
          mods.map(async (m) => {
            const loaded = reg?.modules.get(m.name);
            const src = z.object({ marketplace: z.string(), url: z.string(), path: z.string(), sha: z.string() }).safeParse(m.source);
            const market = src.success && Array.isArray(mkts) ? mkts.find((k) => k.name === src.data.marketplace) : undefined;
            // Where its marketplace lists it now, at the marketplace's own pin (an index read from the warm cache).
            const listed = market && src.success ? await Promise.race([listedAt(d.fetch, market, m.name), giveUp]) : undefined;
            return ModuleRow.parse({
              name: m.name,
              title: loaded?.manifest.title ?? m.name,
              description: loaded?.manifest.description ?? "",
              tier: m.tier,
              on: m.enabled,
              running: loaded !== undefined,
              why: m.state === "refused" ? m.why : null,
              source: m.source ?? null,
              rev: revs.get(`module:${m.name}`) ?? 0,
              requires: needs(m.name),
              neededBy: [...enabled].filter((n) => n !== m.name && needs(n).includes(m.name)).sort(),
              advisories: open.filter((a) => a.module === m.name).map(({ id, severity, summary, url, fixed }) => ({ id, severity, summary, url, fixed })),
              newer: listed !== undefined && !("refused" in listed) && src.success && (listed.sha !== src.data.sha || listed.url !== src.data.url || listed.path !== src.data.path) ? { url: listed.url, path: listed.path, sha: listed.sha } : null,
            });
          }),
        );
        if (typeof mkts === "string") return { modules, library: [], problems: [`marketplaces: ${mkts}`] };
        const { listings, problems } = await browse(d.fetch, mkts, new Set(mods.map((m) => m.name)));
        return { modules, library: listings, problems };
      },
    }),
    route({
      method: "GET",
      path: "/api/library/suggestions",
      auth: "session",
      input: NoInput,
      output: LibrarySuggestions,
      // Official modules only (the catalogue the product ships, not a marketplace): the off ones whose needs are all connected now.
      async handle(ctx) {
        if (!ctx.user) return noOwner;
        const q = (sql: string) => d.store.pool.query(sql, [ctx.ws]).then((r) => r.rows.map((x) => z.object({ name: z.string() }).parse(x).name));
        const off = new Set(await q("select name from core.modules where workspace_id = $1 and tier = 'official' and not enabled"));
        const connected = new Set(await q("select c.name from core.connections c join core.modules m on m.workspace_id = c.workspace_id and m.name = c.module where c.workspace_id = $1 and c.status = 'connected' and m.enabled and m.state = 'loaded'"));
        const on = new Set(await q("select name from core.modules where workspace_id = $1 and enabled and state = 'loaded'"));
        const fit = suggestions(d.modules.catalogue(), off, on, connected);
        // `rev` is the module setting's revision, so Turn on needs nothing from the marketplace-reading modules list.
        const revs = new Map((await d.settings.read(ctx.ws, fit.map((f) => subject(f.name)))).map((r) => [r.key, r.rev]));
        return { suggestions: fit.map((f) => ({ ...f, rev: revs.get(`module:${f.name}`) ?? 0 })) };
      },
    }),
    route({
      method: "POST",
      path: "/api/modules/:name",
      auth: "session",
      input: ModuleToggle,
      output: SettingsSaved,
      async handle(ctx): Promise<unknown> {
        if (!ctx.user) return noOwner;
        const name = ctx.params.name ?? "";
        const cur = await current(ctx.ws, name);
        if (!cur) return refuse("unknown_module", `there is no module ${name}`);
        // The pinned source rides along, so turning a module off and on keeps the code it was approved at.
        const source = z.object({ source: z.unknown() }).safeParse(cur.value);
        const value = { on: ctx.input.on, ...(source.success && source.data.source !== undefined ? { source: source.data.source } : {}) };
        return save(ctx.ws, ctx.user, name, value, ctx.input.base ?? cur.rev, ctx.via);
      },
    }),
    route({
      method: "POST",
      path: "/api/marketplaces/resolve",
      auth: "session",
      input: MarketplaceResolve,
      output: MarketplaceResolved,
      // A saved marketplace is pinned at a commit, never a ref: this turns the owner's branch or tag into that commit and
      // its date, the way a save checks the address.
      async handle(ctx): Promise<unknown> {
        if (!ctx.user) return noOwner;
        const bad = urlProblem(ctx.input.url);
        if (bad || !PIN_URL.test(ctx.input.url)) return refuse("invalid", `url: ${bad ?? "an address starting https://"}`);
        const got = await resolveRef(d.fetch, ctx.input.url, ctx.input.ref);
        if ("refused" in got) return refuse("fetch_refused", got.refused);
        const named = ctx.input.name ? (await d.settings.read(ctx.ws, [{ kind: "marketplace" as const, name: ctx.input.name }]))[0] : undefined;
        // A name in use is moved, never added over: its owner reads a refusal, not the revision that would replace it.
        if (named && named.value !== null) return refuse("name_taken", `a marketplace named ${ctx.input.name} is already saved`);
        return { ...got, rev: named?.rev ?? 0 };
      },
    }),
    route({
      method: "POST",
      path: "/api/modules/:name/update",
      auth: "session",
      input: ModuleUpdate,
      output: SettingsSaved,
      // Moves an installed module to where its marketplace lists it now, keeping it on or off: one `module` save, so Undo works.
      // The page names the pin it showed: a listing that moved since is refused (`moved`) before anything is fetched. A module already there answers `up_to_date`.
      async handle(ctx): Promise<unknown> {
        if (!ctx.user) return noOwner;
        const name = ctx.params.name ?? "";
        const cur = await current(ctx.ws, name);
        if (!cur) return refuse("unknown_module", `there is no module ${name}`);
        const held = z.object({ on: z.boolean(), source: MarketSource.loose() }).safeParse(cur.value);
        if (!held.success) return refuse("not_updatable", `${name} is not installed from a marketplace: it has no pin to move`);
        const mkts = await marketplaces(ctx.ws);
        if (typeof mkts === "string") return refuse("invalid", `marketplaces: ${mkts}`);
        const market = mkts.find((m) => m.name === held.data.source.marketplace);
        if (!market) return refuse("fetch_refused", `there is no saved marketplace ${held.data.source.marketplace}`);
        const now = await listedAt(d.fetch, market, name);
        if ("refused" in now) return refuse("fetch_refused", now.refused);
        const shown = ctx.input.pin;
        if (now.url !== shown.url || now.path !== shown.path || now.sha !== shown.sha) return refuse("moved", `${name} changed while you were reading: its marketplace now lists another version. Read the update again.`);
        const got = await fetchListed(d.store, ctx.ws, { root: d.root, fetch: d.fetch, marketplaces: mkts }, held.data.source.marketplace, name);
        if ("refused" in got) return refuse("fetch_refused", got.refused);
        if (got.sha === held.data.source.sha && got.url === held.data.source.url && got.path === held.data.source.path) return refuse("up_to_date", `${name} is already at its marketplace's pin`);
        return save(ctx.ws, ctx.user, name, { on: held.data.on, source: got }, cur.rev, ctx.via);
      },
    }),
    route({
      method: "POST",
      path: "/api/library/install",
      auth: "session",
      input: LibraryInstall,
      output: SettingsSaved,
      async handle(ctx): Promise<unknown> {
        if (!ctx.user) return noOwner;
        const mkts = await marketplaces(ctx.ws);
        if (typeof mkts === "string") return refuse("invalid", `marketplaces: ${mkts}`);
        // The dialog showed one repository, folder and commit: a listing that moved since is read again, never installed unseen. Checked before the fetch records anything.
        const pin = ctx.input.pin;
        const market = mkts.find((m) => m.name === ctx.input.marketplace);
        if (!market) return refuse("fetch_refused", `there is no saved marketplace ${ctx.input.marketplace}`);
        const now = await listedAt(d.fetch, market, ctx.input.name);
        if ("refused" in now) return refuse("fetch_refused", now.refused);
        if (now.url !== pin.url || now.path !== pin.path || now.sha !== pin.sha) return refuse("moved", `${ctx.input.name} changed while you were reading: its marketplace now lists another version. Read the install again.`);
        const got = await fetchListed(d.store, ctx.ws, { root: d.root, fetch: d.fetch, marketplaces: mkts }, ctx.input.marketplace, ctx.input.name);
        if ("refused" in got) return refuse("fetch_refused", got.refused);
        const cur = await current(ctx.ws, ctx.input.name);
        if (!cur) return refuse("unknown_module", `there is no module ${ctx.input.name}`);
        return save(ctx.ws, ctx.user, ctx.input.name, { on: true, source: got }, cur.rev, ctx.via);
      },
    }),
    ...(d.share ? shareRoutes(d.share, noOwner) : []),
  ];
}

function shareRoutes(share: SharePort, noOwner: Refusal): Route[] {
  return [
    route({
      method: "POST",
      path: "/api/library/share/preview",
      auth: "session",
      input: SharePreviewInput,
      output: SharePreview,
      // What would leave this instance and where it lands; nothing is sent.
      async handle(ctx): Promise<unknown> {
        if (!ctx.user) return noOwner;
        return share.preview(ctx.ws, ctx.input);
      },
    }),
    route({
      method: "POST",
      path: "/api/library/share",
      auth: "session",
      input: ShareSave,
      output: ShareSaved,
      // The owner's own save, from the Board's session only: it publishes the instance's files to a public repository.
      async handle(ctx): Promise<unknown> {
        if (!ctx.user) return noOwner;
        if (ctx.via !== "board") return refuse("board_only", "a share is saved from the Board, where its preview is shown");
        const done = await share.publish(ctx.ws, ctx.user, ctx.input);
        return "kind" in done ? done : { ok: true, commit: done.commit };
      },
    }),
  ];
}
