// Agents › Modules and the Library: each module's on/off is its `module` setting, saved by the owner (which applies at
// once, with Undo); an install fetches the listed module at its pinned sha first. The module host starts or stops a
// module from the `module.changed` event, never from here.
import { z } from "zod";
import { errText, PIN_URL, refuse, type Refusal, type UserId, type WorkspaceId } from "../kinds/index.ts";
import { browse, bringsOf, consentOf, fetchListed, fetchPinned, KERNEL_DIGEST, listedAt, marketplacesOf, resolveRef, sameRepo, suggestions, type Access, type Facts, type FetchOpts, type Marketplace, type ModuleHost, type Registry } from "../modhost/index.ts";
import { moduleGraph, urlProblem, type Settings } from "../settings/index.ts";
import { within } from "../proc/index.ts";
import type { Store } from "../store/index.ts";
import { ModuleRow, SharePreview, ShareSave } from "./contract.ts";
import { on, type Route } from "./route.ts";

/** The module host as these routes read it, and the owner's marketplace list as their settings hold it (phase 3b's `marketplace` kind). */
type LibraryPort = {
  registry(ws: WorkspaceId): Registry | undefined;
  marketplaces(ws: WorkspaceId): Promise<unknown>;
  /** The official catalogue's manifests, for the suggestions. */
  catalogue(): Facts[];
  /** What a module's tree would hand out on this install: its install run and rolled back (the module host's `consent`). */
  consent?: ModuleHost["consent"];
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
const MarketSource = z.object({ marketplace: z.string(), url: z.string(), path: z.string(), sha: z.string(), consent: z.unknown().optional() });
const Row = z.object({ name: z.string(), tier: z.enum(["official", "local", "third-party"]), state: z.string(), why: z.string().nullable(), enabled: z.boolean(), source: z.unknown() });

export function moduleRoutes(d: ModulesDeps): Route[] {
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

  const samePin = (a: { url: string; path: string; sha: string }, b: { url: string; path: string; sha: string }) => a.url === b.url && a.path === b.path && a.sha === b.sha;
  // The listing the page showed, fetched at its pin: a listing that moved since (another repository, folder or commit) is read again, never fetched unseen.
  const fetchShownPin = async (ws: WorkspaceId, mkts: Marketplace[], marketplace: string, name: string, shown: { url: string; path: string; sha: string }, again: "update" | "install") => {
    const market = mkts.find((m) => m.name === marketplace);
    if (!market) return refuse("fetch_refused", `there is no saved source ${marketplace}`);
    const now = await listedAt(d.fetch, market, name);
    if ("refused" in now) return refuse("fetch_refused", now.refused);
    if (now.url !== shown.url || now.path !== shown.path || now.sha !== shown.sha) return refuse("moved", `${name} changed while you were reading: its source now lists another version. Read the ${again} again.`);
    const got = await fetchListed(d.store, ws, { root: d.root, fetch: d.fetch, marketplaces: mkts }, marketplace, name);
    return "refused" in got ? refuse("fetch_refused", got.refused) : got;
  };

  // The consent the install or update dialog shows: the listing at the pin the page showed, fetched and run as an install here,
  // then rolled back. Never part of a list or a page read.
  const shownConsent = async (ws: WorkspaceId, marketplace: string, name: string, shown: { url: string; path: string; sha: string }, again: "update" | "install", running?: Registry["modules"] extends Map<string, infer M> ? M : never, installed = false) => {
    if (!d.modules.consent) return refuse("not_wired", "no module host runs in this build");
    const mkts = await marketplaces(ws);
    if (typeof mkts === "string") return refuse("invalid", `sources: ${mkts}`);
    const market = mkts.find((m) => m.name === marketplace);
    if (!market) return refuse("fetch_refused", `there is no saved source ${marketplace}`);
    // The installed pin is reviewed as it is, whatever the marketplace lists now; any other pin must be the listed one.
    // (A pin in the marketplace's own repository keeps that repository's `owned`, as its listing gave it.)
    const now = installed ? { ...shown, ...(market.at.owned === true && sameRepo(shown.url, market.at.url) ? { owned: true } : {}) } : await listedAt(d.fetch, market, name);
    if ("refused" in now) return refuse("fetch_refused", now.refused);
    if (now.url !== shown.url || now.path !== shown.path || now.sha !== shown.sha) return refuse("moved", `${name} changed while you were reading: its source now lists another version. Read the ${again} again.`);
    const tree = await fetchPinned(d.fetch, d.root, name, now);
    if ("refused" in tree) return refuse("fetch_refused", tree.refused);
    // What goes on with it is published first in the same rolled-back run, so the access shown is the access that save gives.
    const before = again === "install" ? await d.store.tx((tx) => moduleGraph(tx, ws)) : undefined;
    const got = await d.modules.consent(tree.dir, "third-party", (requires) => before?.plan(name, requires).also.map((n) => n.name) ?? []);
    if ("refused" in got) return refuse("invalid", got.refused);
    if ("busy" in got) return refuse("busy", got.busy);
    // On an update, the lines new against what the running pin grants now (each agent's access before the update).
    const was = running ? consentOf(running.manifest, { agents: got.access.agents.map((a) => ({ ...a, after: a.before, proposed: a.before.map((t) => t.tool) })), consent: {} } satisfies Access) : undefined;
    const old = new Set(was?.lines.map((l) => l.text) ?? []);
    const shownNow = { consent: got.consent, effective: got.access.consent, added: was ? got.consent.lines.map((l) => l.text).filter((t) => !old.has(t)) : [] };
    if (again === "update") return shownNow;
    const graph = await d.store.tx((tx) => moduleGraph(tx, ws));
    return { ...shownNow, turnOn: graph.plan(name, got.manifest.requires ?? []) };
  };

  return [
    on("GET /api/modules", async (ctx) => {
      // `library=false` never reads a marketplace: no hints, no listings.
      const lean = ctx.input.library === "false";
      const { rows } = await d.store.pool.query("select name, tier, state, why, enabled, source from core.modules where workspace_id = $1 and digest <> $2 order by name", [ctx.ws, KERNEL_DIGEST]);
      // A module the release does not offer yet is listed only once someone has switched it on, so it can be switched off.
      const unlisted = new Set(d.modules.catalogue().filter((m) => m.unlisted).map((m) => m.name));
      const all = rows.map((r) => Row.parse(r));
      const mods = all.filter((m) => m.enabled || m.tier !== "official" || !unlisted.has(m.name));
      const revs = new Map((await d.settings.read(ctx.ws, mods.map((m) => subject(m.name)))).map((r) => [r.key, r.rev]));
      const reg = d.modules.registry(ctx.ws);
      const mkts = lean ? [] : await marketplaces(ctx.ws);
      const open = z.array(Advisory).catch([]).parse(await d.modules.advisories?.(ctx.ws).catch(() => []));
      const enabled = new Set(mods.filter((m) => m.enabled).map((m) => m.name));
      const graph = await d.store.tx((tx) => moduleGraph(tx, ctx.ws));
      const needs = (name: string) => graph.row(name)?.about?.requires ?? [];
      const giveUpAt = Date.now() + UPDATE_HINT_MS;
      const modules = await Promise.all(
        mods.map(async (m) => {
          const loaded = reg?.modules.get(m.name);
          // An off module isn't loaded: what the product ships names it and says whether it has a page.
          const shipped = loaded ? undefined : d.modules.catalogue().find((f) => f.name === m.name);
          const src = z.object({ marketplace: z.string(), url: z.string(), path: z.string(), sha: z.string() }).safeParse(m.source);
          const market = src.success && Array.isArray(mkts) ? mkts.find((k) => k.name === src.data.marketplace) : undefined;
          // Where its marketplace lists it now, at the marketplace's own pin (an index read from the warm cache).
          const listed = market && src.success ? await within(listedAt(d.fetch, market, m.name), giveUpAt - Date.now()) : undefined;
          return ModuleRow.parse({
            name: m.name,
            title: loaded?.manifest.title ?? shipped?.title ?? m.name,
            description: loaded?.manifest.description ?? shipped?.description ?? "",
            turnOnNote: loaded ? loaded.manifest.turn_on_note : shipped?.turnOnNote,
            brings: loaded ? bringsOf(loaded.manifest) : (graph.row(m.name)?.about?.brings ?? "system"),
            feature: loaded ? Object.keys(loaded.manifest.pages ?? {}).length > 0 : (shipped?.feature ?? false),
            tier: m.tier,
            on: m.enabled,
            running: loaded !== undefined,
            // A refused module's reason, or a running one's refused new pin (its update waits on the owner).
            why: m.state === "refused" ? m.why : null,
            source: m.source ?? null,
            rev: revs.get(`module:${m.name}`) ?? 0,
            ...(m.enabled ? {} : { turnOn: graph.plan(m.name) }),
            requires: needs(m.name),
            neededBy: [...enabled].filter((n) => n !== m.name && needs(n).includes(m.name)).sort(),
            advisories: open.filter((a) => a.module === m.name).map(({ id, severity, summary, url, fixed }) => ({ id, severity, summary, url, fixed })),
            newer: listed !== undefined && !("refused" in listed) && src.success && (listed.sha !== src.data.sha || listed.url !== src.data.url || listed.path !== src.data.path) ? { url: listed.url, path: listed.path, sha: listed.sha } : null,
          });
        }),
      );
      if (typeof mkts === "string") return { modules, library: [], problems: [`sources: ${mkts}`] };
      if (lean) return { modules, library: [], problems: [] };
      const { listings, problems } = await browse(d.fetch, mkts, new Set(all.map((m) => m.name)));
      return { modules, library: listings, problems };
    }),
    // Official modules only (the catalogue the product ships, not a marketplace): the off ones whose needs are all connected now.
    on("GET /api/library/suggestions", async (ctx) => {
      const q = (sql: string) => d.store.pool.query(sql, [ctx.ws]).then((r) => r.rows.map((x) => z.object({ name: z.string() }).parse(x).name));
      const off = new Set(await q("select name from core.modules where workspace_id = $1 and tier = 'official' and not enabled"));
      const connected = new Set(await q("select c.name from core.connections c join core.modules m on m.workspace_id = c.workspace_id and m.name = c.module where c.workspace_id = $1 and c.status = 'connected' and m.enabled and m.state = 'loaded'"));
      const fit = suggestions(d.modules.catalogue(), off, connected);
      // `rev` is the module setting's revision, so Turn on needs nothing from the marketplace-reading modules list.
      const revs = new Map((await d.settings.read(ctx.ws, fit.map((f) => subject(f.name)))).map((r) => [r.key, r.rev]));
      const graph = await d.store.tx((tx) => moduleGraph(tx, ctx.ws));
      return { suggestions: fit.map((f) => ({ ...f, rev: revs.get(`module:${f.name}`) ?? 0, turnOnNote: graph.row(f.name)?.about?.note, turnOn: graph.plan(f.name) })) };
    }),
    // A saved marketplace is pinned at a commit, never a ref: this turns the owner's branch or tag into that commit and
    // its date, the way a save checks the address.
    on("POST /api/marketplaces/resolve", async (ctx) => {
      const bad = urlProblem(ctx.input.url);
      if (bad || !PIN_URL.test(ctx.input.url)) return refuse("invalid", `url: ${bad ?? "an address starting https://"}`);
      const got = await resolveRef(d.fetch, ctx.input.url, ctx.input.ref);
      if ("refused" in got) return refuse("fetch_refused", got.refused);
      const named = ctx.input.name ? (await d.settings.read(ctx.ws, [{ kind: "marketplace" as const, name: ctx.input.name }]))[0] : undefined;
      // A name in use is moved, never added over: its owner reads a refusal, not the revision that would replace it.
      if (named && named.value !== null) return refuse("name_taken", `a source named ${ctx.input.name} is already saved`);
      return { ...got, rev: named?.rev ?? 0 };
    }),
    // Moves an installed module to where its marketplace lists it now, keeping it on or off: one `module` save, so Undo works.
    // The page names the pin it showed: a listing that moved since is refused (`moved`) before anything is fetched. A module already there answers `up_to_date`.
    on("POST /api/modules/:name/update", async (ctx) => {
      const name = ctx.params.name ?? "";
      const cur = await current(ctx.ws, name);
      if (!cur) return refuse("unknown_module", `there is no module ${name}`);
      const held = z.object({ on: z.boolean(), source: MarketSource.loose() }).safeParse(cur.value);
      if (!held.success) return refuse("not_updatable", `${name} is not installed from a source: it has no pin to move`);
      // The installed pin with a new consent (the owner reviewed access that changed since) saves it, so the module loads
      // again, wherever its marketplace lists it now.
      if (samePin(ctx.input.pin, held.data.source)) {
        if (JSON.stringify(ctx.input.consent) === JSON.stringify(held.data.source.consent ?? null)) return refuse("up_to_date", `${name} is already at its source's pin`);
        return save(ctx.ws, ctx.user, name, { on: held.data.on, source: { ...held.data.source, consent: ctx.input.consent } }, cur.rev, ctx.via);
      }
      const mkts = await marketplaces(ctx.ws);
      if (typeof mkts === "string") return refuse("invalid", `sources: ${mkts}`);
      const got = await fetchShownPin(ctx.ws, mkts, held.data.source.marketplace, name, ctx.input.pin, "update");
      if ("code" in got) return got;
      return save(ctx.ws, ctx.user, name, { on: held.data.on, source: { ...got, consent: ctx.input.consent } }, cur.rev, ctx.via);
    }),
    on("POST /api/modules/:name/consent", async (ctx) => {
      const name = ctx.params.name ?? "";
      const cur = await current(ctx.ws, name);
      const held = z.object({ source: MarketSource.loose() }).safeParse(cur?.value);
      if (!held.success) return refuse("not_updatable", `${name} is not installed from a source: it has no pin to move`);
      return shownConsent(ctx.ws, held.data.source.marketplace, name, ctx.input.pin, "update", d.modules.registry(ctx.ws)?.modules.get(name), samePin(ctx.input.pin, held.data.source));
    }),
    on("POST /api/library/consent", async (ctx) => shownConsent(ctx.ws, ctx.input.marketplace, ctx.input.name, ctx.input.pin, "install")),
    on("POST /api/library/install", async (ctx) => {
      const mkts = await marketplaces(ctx.ws);
      if (typeof mkts === "string") return refuse("invalid", `sources: ${mkts}`);
      const got = await fetchShownPin(ctx.ws, mkts, ctx.input.marketplace, ctx.input.name, ctx.input.pin, "install");
      if ("code" in got) return got;
      const cur = await current(ctx.ws, ctx.input.name);
      if (!cur) return refuse("unknown_module", `there is no module ${ctx.input.name}`);
      // One save with what the dialog listed beside it: all of them go on, or none (the module kind's check refuses one left out).
      const also = ctx.input.also.map((n) => subject(n.name));
      const held = new Map((await d.settings.read(ctx.ws, also)).map((r) => [r.key, r.value]));
      return d.settings.ownerSave(
        ctx.ws,
        ctx.user,
        [
          { subject: subject(ctx.input.name), value: { on: true, source: { ...got, consent: ctx.input.consent } }, base: cur.rev },
          ...ctx.input.also.map((n) => {
            const source = z.object({ source: z.unknown() }).safeParse(held.get(`module:${n.name}`)).data?.source;
            return { subject: subject(n.name), value: { on: true, ...(source ? { source } : {}) }, base: n.rev };
          }),
        ],
        ctx.via,
      );
    }),
    ...(d.share ? shareRoutes(d.share) : []),
  ];
}

function shareRoutes(share: SharePort): Route[] {
  return [
    // What would leave this instance and where it lands; nothing is sent.
    on("POST /api/library/share/preview", async (ctx) => {
      return share.preview(ctx.ws, ctx.input);
    }),
    on("POST /api/library/share", async (ctx) => {
      const done = await share.publish(ctx.ws, ctx.user, ctx.input);
      return "kind" in done ? done : { ok: true, commit: done.commit };
    }),
  ];
}
