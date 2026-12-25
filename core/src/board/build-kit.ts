// The owner MCP's build tools that move files: `build_kit` (the module's starting files, and where to send the built folder)
// and `propose_module` (the folder sent, filed as the owner's own proposal onto the instance repository; an app's `app/` folder,
// its code, goes to the app's own repository as a pull request). The folders move as
// .tar.gz over one-time addresses on the board's own origin (`/mcp/files/<token>`, beside `/mcp`, so every exposure mode
// reaches them as it reaches the MCP), never through the model's context. Each address is a 32-byte token bound to the owner
// who asked, redeemed only while they still are the owner; an upload is held, under an id only that owner can name, for
// `propose_module` to read. Everything is in memory: a restart asks for a new address.
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { refuse, type Refusal, type UserId, type WorkspaceId } from "../kinds/index.ts";
import { currentManifest } from "../modhost/index.ts";
import { proposalRefusal, type AppCode, type OwnerTickets } from "../sandbox/index.ts";
import type { Store } from "../store/index.ts";
import type { Writes } from "../writes/index.ts";
import { publishAppCode } from "./app-publish.ts";
import { ownerTool, type OwnerTool, type ToolCtx } from "./mcp.ts";
import { refusalOf, type RawRoute } from "./route.ts";
import { pack, TarRefused, unpack, type Entry } from "./tarball.ts";

const DOWNLOAD_MS = 15 * 60_000;
const UPLOAD_MS = 2 * 60 * 60_000;
/** An upload stays for a retried proposal; a few per owner at most. */
const HELD_MS = 24 * 60 * 60_000;
const HELD_PER_OWNER = 5;
/** The archive bounds (the proposal holds each file to its own limits). */
const UPLOAD_LIMITS = { gz: 16 * 1024 * 1024, bytes: 24 * 1024 * 1024, files: 1_500 };

/**
 * What a download never carries: built output, version control, and a file that may hold a secret (a module's folder is a
 * checkout: an ignored `.env` or `.npmrc` may sit there). Config dotfiles (`.oxlintrc.json`, ...) are carried.
 */
export const SKIP = /(^|\/)(node_modules|dist|\.git|\.ssh)(\/|$)|(^|\/)(\.env[^/]*|[^/]*\.env|\.npmrc|\.netrc|\.git-credentials|[^/]*\.(pem|key|p12|pfx|jks)|id_(rsa|dsa|ecdsa|ed25519)|credentials[^/]*|[^/]*secrets?\.[^/]+)$/i;
// The plan is written beside a proposal's files by the proposal itself: never part of a download.
const PLAN_FILE = "PLAN.md";

/** What a download named for its `app/` folder, held with the upload that answers it: the proposal must name the same commit and, for an existing app, the same repository. */
type AppMeta = { base: string; repo: string | undefined };
type Ticket = { user: UserId; expires: number; still: () => Promise<boolean> } & ({ kind: "get"; archive: Buffer } | { kind: "put"; app?: AppMeta });
type Held = { user: UserId; expires: number; files: Entry[]; app?: AppMeta };

function createTransfers(now: () => number = Date.now) {
  const tickets = new Map<string, Ticket>();
  const held = new Map<string, Held>();
  const sweep = () => {
    for (const [k, t] of tickets) if (t.expires <= now()) tickets.delete(k);
    for (const [k, h] of held) if (h.expires <= now()) held.delete(k);
  };
  const token = () => randomBytes(32).toString("base64url");
  return {
    /** A one-time download of these files and a one-time upload address, for `user` while `still` answers they are the owner. */
    mint(user: UserId, files: Entry[], still: () => Promise<boolean>, app?: AppMeta) {
      sweep();
      const get = token();
      const put = token();
      tickets.set(get, { user, expires: now() + DOWNLOAD_MS, still, kind: "get", archive: pack(files) });
      tickets.set(put, { user, expires: now() + UPLOAD_MS, still, kind: "put", ...(app ? { app } : {}) });
      return { download: get, upload: put };
    },
    /** Whether an address is live and its owner still the owner: asked before it is redeemed. */
    async live(t: string): Promise<boolean> {
      sweep();
      const x = tickets.get(t);
      return !!x && (await x.still().catch(() => false));
    },
    /** The download's archive, once. */
    take(t: string): Buffer | undefined {
      sweep();
      const x = tickets.get(t);
      if (x?.kind !== "get") return undefined;
      tickets.delete(t);
      return x.archive;
    },
    /** A live upload address: checked before its body is read, so nothing without one buffers anything. */
    canPut(t: string): boolean {
      sweep();
      return tickets.get(t)?.kind === "put";
    },
    /** An upload, once: the archive unpacked and held; its id for `propose_module`. Undefined: no such address (used, expired or never made). */
    put(t: string, gz: Buffer): { upload: string; files: number } | undefined {
      sweep();
      const x = tickets.get(t);
      if (x?.kind !== "put") return undefined;
      tickets.delete(t);
      const files = unpack(gz, UPLOAD_LIMITS);
      const stray = files.find((f) => !f.path.startsWith("module/") && !f.path.startsWith("app/"));
      if (stray) throw new TarRefused(`${stray.path.slice(0, 120)}: the folder holds module/ and app/ only`);
      const mine = [...held].filter(([, h]) => h.user === x.user).sort(([, a], [, b]) => a.expires - b.expires);
      for (const [k] of mine.slice(0, Math.max(0, mine.length - HELD_PER_OWNER + 1))) held.delete(k);
      const upload = token();
      held.set(upload, { user: x.user, expires: now() + HELD_MS, files, ...(x.app ? { app: x.app } : {}) });
      return { upload, files: files.length };
    },
    /** A held upload, for the owner that sent it. */
    upload(id: string, user: UserId): Held | undefined {
      sweep();
      const h = held.get(id);
      return h && h.user === user ? h : undefined;
    },
  };
}

/** An existing module's files as `module/<path>` entries: its plan left out; a file a folder never carries, or past the bounds, refuses the download. */
function downloadable(files: { path: string; mode?: string; data?: Buffer }[], bounds: ModuleBounds): Entry[] | Refusal {
  let bytes = 0;
  const out: Entry[] = [];
  for (const f of [...files].sort((x, y) => (x.path < y.path ? -1 : 1))) {
    if (f.path === PLAN_FILE) continue;
    // Only regular files move in a build folder; the proposal replaces the whole folder, so a symlink or submodule the download would leave out would be deleted by it.
    if (f.mode !== undefined && f.mode !== "100644" && f.mode !== "100755") return refuse("not_movable", `${f.path.slice(0, 120)} is a symbolic link or submodule a build folder never carries: change this module in the instance repository`);
    // The proposal replaces the whole folder, so a file this download would leave out would be deleted by it: refuse instead.
    if (SKIP.test(f.path)) return refuse("not_movable", `${f.path.slice(0, 120)} is a file a build folder never carries (secrets, build output): change this module in the instance repository`);
    // A file the instance repository's listing did not read (too large) is no part of a folder that moves whole.
    if (!f.data) return refuse("too_large", `${f.path.slice(0, 120)} is more than a build folder moves`);
    // What the proposal would refuse on the way back: a download that cannot be proposed again would strand the owner.
    const text = f.data.toString("utf8");
    if (Buffer.byteLength(text) !== f.data.length || text.includes("\uFFFD") || !bounds.isText(text)) return refuse("not_movable", `${f.path.slice(0, 120)} is not a text file: a proposal carries text only, so change this module in the instance repository`);
    bytes += text.length;
    if (out.length >= bounds.files || text.length > bounds.file || bytes > bounds.total) return refuse("too_large", `this module is larger than a proposal carries (${bounds.files} files, ${bounds.total} characters): change it in the instance repository`);
    // A manifest made for an older module API comes down rewritten by the codemod, so the build starts on the current shapes.
    out.push({ path: `module/${f.path}`, data: f.path === "manifest.yaml" ? Buffer.from(currentManifest(text)) : f.data });
  }
  return out;
}

/** What a module proposal may hold (the sandbox's proposal checks): a download past it could not be proposed again. */
type ModuleBounds = { files: number; file: number; total: number; isText(s: string): boolean };
type BuildKitDeps = {
  bounds: ModuleBounds;
  /** The archetypes' kits (the library hub's `kits/<kind>/`), the starting files of a new module named `name`, or why there is none. */
  kit(kind: string, name: string): { files: { path: string; text: string }[] } | { refused: string };
  /** An app's code (`app/`), absent where the apps platform is: `start` gives the folder and the commit it comes from (`app_base`), the repository at its head or for a new app the starter; `ownRepo` the repository a manifest names; `bounds` what a proposal carries. */
  app?: { start(repo?: string): Promise<{ base: string; files: { path: string; text: string }[] } | Refusal>; ownRepo(manifest: string | undefined): string | undefined; bounds: { files: number; total: number } };
  kinds: readonly [string, ...string[]];
  /** A local module's files as the instance repository's main holds them, and that commit (the `base` its proposal names), or why not. */
  existing(name: string): Promise<{ base: string; files: { path: string; mode?: string; data?: Buffer }[] } | Refusal>;
  /** The owner's own proposal of a module onto the instance repository (`code.propose_module`), then the module put at that commit; `notActivated` says why it was not. */
  propose(ws: WorkspaceId, user: UserId, p: { name: string; base: string; files: Record<string, string>; plan: string; app?: { base: string; files: Record<string, string> } }): Promise<{ commit: string; notActivated?: string; app?: { repo: string; branch?: string | undefined; number?: number | undefined; url?: string | undefined; note?: string | undefined } } | Refusal>;
  /** Whether `user` is the owner, asked again when an address is redeemed. */
  stillOwner(ws: WorkspaceId, user: UserId): Promise<boolean>;
  now?: () => number;
};

const NAME = /^[a-z][a-z0-9-]{0,40}$/;
const SHA = /^[0-9a-f]{40}$/;
const TOO_BIG = `over ${UPLOAD_LIMITS.gz >> 20} MB: leave out node_modules, dist and .git`;
const PATH_PREFIX = "/mcp/files/";

/** The build handover: the two owner tools and the one-time addresses' routes. */
export function buildKit(d: BuildKitDeps): { tools: OwnerTool[]; routes: RawRoute[] } {
  const transfers = createTransfers(d.now);
  const at = (c: ToolCtx, t: string) => `${c.origin}${PATH_PREFIX}${t}`;
  const tools = [
    ownerTool({
      name: "build_kit",
      description: `The build's starting files and where to send the built folder: \`download\`, a one-time address of a .tar.gz holding \`module/\` (a new module of \`kind\` (${d.kinds.join(", ")}) named \`name\`, or with \`module\` an existing local module's current files), and \`upload\`, a one-time address for the folder you propose. Fetch and send them with curl; call again for fresh addresses.`,
      input: z.object({ kind: z.enum(d.kinds).optional(), name: z.string().regex(NAME).optional().describe("A new module's name (lowercase letters, digits, hyphens)"), module: z.string().max(63).optional().describe("To improve an existing local module: its current files") }),
      access: "read",
      async run(c, a) {
        let files: Entry[] = [];
        let base: string | undefined;
        let appBase: string | undefined;
        let appRepo: string | undefined;
        let skipped: string | undefined;
        // A module's app: its own repository named by its manifest, or for a new app the starter.
        const withApp = async (repo: string | undefined) => {
          if (!d.app) return refuse("no_app_code", "this instance cannot hand down an app's code (the apps platform is off)");
          const app = await d.app.start(repo);
          if ("kind" in app) return app;
          const { bounds } = d.app;
          if (app.files.length > bounds.files || app.files.reduce((n, f) => n + f.text.length, 0) > bounds.total) return refuse("too_large", `the app's code is larger than a proposal carries (${bounds.files} files, ${bounds.total} characters): change it in its repository`);
          files.push(...app.files.map((f) => ({ path: `app/${f.path}`, data: Buffer.from(f.text) })));
          appBase = app.base;
          appRepo = repo;
          return undefined;
        };
        if (a.module) {
          const had = await d.existing(a.module);
          if ("kind" in had) return had;
          const got = downloadable(had.files, d.bounds);
          if ("kind" in got) return got;
          files = got;
          base = had.base;
          const manifest = had.files.find((f) => f.path === "manifest.yaml")?.data?.toString("utf8");
          const repo = d.app?.ownRepo(manifest);
          if (repo) {
            const bad = await withApp(repo);
            // An app whose repository is outside the agents org is changed in its own repository: the module comes down without it.
            if (bad && bad.code === "app_out_of_scope") skipped = bad.why;
            else if (bad) return bad;
          }
        } else {
          if (!a.kind || !a.name) return refuse("invalid_input", "pass `kind` and `name` for a new module, or `module` for an existing one");
          const k = d.kit(a.kind, a.name);
          if ("refused" in k) return refuse("no_kit", k.refused);
          files = k.files.map((f) => ({ path: `module/${f.path}`, data: Buffer.from(f.text) }));
          if (a.kind === "app") {
            const bad = await withApp(undefined);
            if (bad) return bad;
          }
        }
        // The upload is redeemed only while the owner who asked still is the owner.
        const r = transfers.mint(c.user, files, () => d.stillOwner(c.ws, c.user), appBase ? { base: appBase, repo: appRepo } : undefined);
        const text = [
          `${files.length} files. Download them once, within 15 minutes: mkdir -p <folder> && curl -fsS ${at(c, r.download)} | tar -xzf - -C <folder>`,
          // The archive is built whole first: a tar that cannot read a file must stop the send, or the folder proposed would lose that file.
          `Send the built folder once, within 2 hours: f=$(mktemp) && COPYFILE_DISABLE=1 tar -czf "$f" -C <folder> --exclude node_modules --exclude dist --exclude .git --exclude .aidenhq --exclude test-results ${appBase ? "module app" : "module"} && curl -fsS -T "$f" ${at(c, r.upload)} && rm -f "$f"`,
          "It answers the `upload` id propose_module takes.",
          base ? `Propose with base ${base}: the instance's commit these files are from.` : "",
          appBase ? `Send app_base ${appBase} with it: the commit app/ came from.` : "",
          skipped ? `The app's code is not carried (${skipped}): change it in its own repository.` : "",
        ].filter(Boolean).join(" ");
        return { text, data: { download: at(c, r.download), upload: at(c, r.upload), files: files.length, ...(base ? { base } : {}), ...(appBase ? { app_base: appBase } : {}) } };
      },
    }),
    ownerTool({
      name: "propose_module",
      description:
        "Propose the module you built as a local module of this instance: `upload` is the id the folder's upload answered (its `module/` is every file of the module: a file left out is removed; an app's `app/` is its repository's whole tree), `base` the commit build_guide returned (for an existing module, the `base` build_kit returned), `app_base` the commit build_kit named for app/, `plan` the one-page plan. It checks the proposal, sends an app's code to the app's own repository as a pull request, writes the module's folder as one commit onto the instance repository at `base` and puts the module at it, and answers at once. The same content is the same proposal; a refusal names why: fix it, send the folder again and propose again.",
      input: z.object({ name: z.string().regex(NAME), base: z.string().regex(SHA), upload: z.string().min(1).max(100), app_base: z.string().regex(SHA).optional().describe("With an app/ folder: the commit build_kit named for it"), plan: z.string().min(1).max(8000) }),
      access: "write",
      async run(c, a) {
        const kept = transfers.upload(a.upload, c.user);
        if (!kept) return refuse("no_upload", "no folder by that id from you (it lasts 24 hours, and a restart drops it): send the folder again to a fresh build_kit address");
        const held = kept.files;
        const files: Record<string, string> = {};
        const appFiles: Record<string, string> = {};
        for (const e of held) {
          const [into, root] = e.path.startsWith("app/") ? [appFiles, "app/"] : [files, "module/"];
          try {
            into[e.path.slice(root.length)] = new TextDecoder("utf-8", { fatal: true }).decode(e.data);
          } catch {
            return refuse("bad_proposal", `${e.path.slice(0, 120)}: text only (a binary file can't be proposed)`);
          }
        }
        const hasApp = held.some((e) => e.path.startsWith("app/"));
        if (hasApp && !a.app_base) return refuse("bad_proposal", "app_base: the commit build_kit named for the app/ folder it downloaded");
        if (!hasApp && a.app_base) return refuse("bad_proposal", "app_base: the upload holds no app/ folder");
        // The code is measured against what its own download held: a folder edited from an older download, or named for another repository, is refused for a fresh one.
        const named = kept.app;
        const sameCode = named !== undefined && a.app_base === named.base && (named.repo === undefined || named.repo === d.app?.ownRepo(files["manifest.yaml"]));
        if (hasApp && !sameCode) return refuse("bad_proposal", "app_base: not the commit (or the repository) this folder's download named: download again with build_kit and edit that folder");
        const r = await d.propose(c.ws, c.user, { name: a.name, base: a.base, files, plan: a.plan, ...(hasApp ? { app: { base: String(a.app_base), files: appFiles } } : {}) });
        if ("kind" in r) return r;
        const app = r.app ? ` The app's code went to ${r.app.repo}${r.app.url ? `: ${r.app.url}` : r.app.note ? ` (${r.app.note})` : ""}.` : "";
        const text = (r.notActivated ? `Landed ${a.name} on the instance repository, but it is not running yet (the reason is in not_activated).` : `Proposed ${a.name}: it is on the instance repository and pinned there; it loads on the instance's next pass.`) + app;
        return { text, data: { name: a.name, files: held.length, commit: r.commit, ...(r.notActivated ? { not_activated: r.notActivated } : {}), ...(r.app ? { app: r.app } : {}) } };
      },
    }),
  ];

  // The address is the credential: no cookie and no bearer. A browser page carries an Origin; curl carries none, so only a
  // client outside the browser moves a folder here.
  const gone = () => Response.json({ code: "gone", why: "this address was used, has expired or never existed: call build_kit for a new one" }, { status: 404 });
  const tokenOf = (req: Request) => new URL(req.url).pathname.slice(PATH_PREFIX.length);
  const guard = (req: Request): Response | undefined => (req.headers.get("origin") ? Response.json({ code: "cross_origin", why: "a folder moves from outside a browser page" }, { status: 403 }) : undefined);
  const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
  const routes: RawRoute[] = [
    {
      method: "GET",
      path: `${PATH_PREFIX}:token`,
      auth: "none",
      async raw(req) {
        const t = tokenOf(req);
        const bad = guard(req);
        if (bad) return bad;
        if (!(await transfers.live(t))) return gone();
        const archive = transfers.take(t);
        return archive ? new Response(new Uint8Array(archive), { headers: { ...headers, "content-type": "application/gzip" } }) : gone();
      },
    },
    {
      method: "PUT",
      path: `${PATH_PREFIX}:token`,
      auth: "none",
      maxBody: UPLOAD_LIMITS.gz,
      async raw(req) {
        const t = tokenOf(req);
        const bad = guard(req);
        if (bad) return bad;
        if (!(await transfers.live(t)) || !transfers.canPut(t)) return gone();
        if (Number(req.headers.get("content-length") ?? 0) > UPLOAD_LIMITS.gz) return Response.json({ code: "too_large", why: TOO_BIG }, { status: 413 });
        const body = Buffer.from(await req.arrayBuffer());
        if (body.length > UPLOAD_LIMITS.gz) return Response.json({ code: "too_large", why: TOO_BIG }, { status: 413 });
        try {
          const r = transfers.put(t, body);
          return r ? Response.json(r, { headers }) : gone();
        } catch (e) {
          if (e instanceof TarRefused) return Response.json({ code: "bad_archive", why: e.message }, { status: 422 });
          throw e;
        }
      },
    },
  ];
  return { tools, routes };
}


const Landed = z.object({ commit: z.string().regex(/^[0-9a-f]{40}$/) });
type Proposal = Parameters<BuildKitDeps["propose"]>[2];

/**
 * The owner's proposal of a module (and, with it, an app's code) as `buildKit`'s `propose`: the module's own `code.propose_module`
 * write, then the module pinned at the commit that landed. `instanceBase` is the instance repository's main and `instanceModule` a
 * local module's files at it; either is absent without an instance repository.
 */
export function proposeModule(d: {
  store: Store;
  writes: Pick<Writes, "ownerWriteOnce">;
  instanceBase?: (() => Promise<string | null>) | undefined;
  instanceModule?: ((name: string) => Promise<{ base: string; files: { path: string; mode?: string; data?: Buffer }[] } | Refusal>) | undefined;
  pin?: ((name: string, sha: string) => Promise<string | undefined>) | undefined;
  appCode?: AppCode | undefined;
  appTickets?: OwnerTickets | undefined;
}): BuildKitDeps["propose"] {
  // A retry of a proposal whose module commit already landed (the answer was lost before the pin): the instance's main holds exactly
  // these files. The main commit read, when it does.
  const landedAt = async (a: { name: string; files: Record<string, string>; plan: string }): Promise<string | undefined> => {
    const had = await d.instanceModule?.(a.name).catch(() => undefined);
    if (!had || "kind" in had) return undefined;
    const held = new Map(had.files.map((f) => [f.path, f.data?.toString("utf8")]));
    // The plan is written beside the files (propose.ts): the same proposal is the same files and the same plan.
    const wanted = new Map(Object.entries({ ...a.files, "PLAN.md": a.plan }));
    return held.size === wanted.size && [...wanted].every(([path, text]) => held.get(path) === text) ? had.base : undefined;
  };
  return async (ws: WorkspaceId, user: UserId, whole: Proposal) => {
    const { app: appCodeSent, ...a } = whole;
    // The module is checked, and its base still the instance's main, before the app's code is sent anywhere.
    const bad = proposalRefusal(a);
    if (bad) return bad;
    // A name an official or marketplace module holds is refused before anything is written (the module's own write says so too, but later).
    const taken = appCodeSent ? (await d.store.pool.query("select tier from core.modules where workspace_id = $1 and name = $2 and tier <> 'local'", [ws, a.name])).rows[0] : undefined;
    if (taken) return refuse("name_taken", `${a.name} is already a module here: name the proposal something else`);
    if (appCodeSent && (await d.instanceBase?.().catch(() => null)) !== a.base && !(await landedAt(a))) return refuse("base_moved", `the instance's main is not ${a.base.slice(0, 12)}: download the kit again and propose on the new base`);
    // The app's code first: its repository exists and holds its pull request before the module that names it is pinned.
    const app = appCodeSent
      ? d.appCode && d.appTickets
        ? await publishAppCode({ code: d.appCode, tickets: d.appTickets, write: (w) => d.writes.ownerWriteOnce(ws, { ...w, user }) }, whole, appCodeSent)
        : refuse("no_app_code", "app code can't be proposed on this instance (no GitHub code host)")
      : undefined;
    if (app && "kind" in app) return app;
    const key = createHash("sha256").update(JSON.stringify([a.name, a.base, a.files, a.plan])).digest("hex");
    // The same proposal is the same write: never sent twice.
    const r = await d.writes.ownerWriteOnce(ws, { connection: "code", tool: "propose_module", args: a, user, key: `mcp:propose_module:${key}` });
    if (r.kind !== "ok") return refusalOf(r, "the instance repository may or may not hold the proposal: look at its main before proposing again");
    const tip = await d.instanceBase?.().catch(() => null);
    const landed = Landed.safeParse(r.result);
    // A delivery the owner or a proof settled names no commit: the instance's main holding exactly this proposal is where it landed.
    const commit = landed.success ? landed.data.commit : await landedAt(a);
    if (!commit) return refuse("tool_failed", "the proposal landed but the write named no commit, and the instance's main does not hold it");
    // The module runs once pinned at the commit that landed (the owner's own save of the module's source), and only while the
    // instance's main still holds this module as proposed (another module's commit after it changes nothing here): a retry of an older proposal must not put the module back.
    const notActivated = !d.pin
      ? "this install pins no local modules"
      : tip !== commit && !(await landedAt(a))
        ? "the instance repository's main no longer holds this proposal's module (it moved on, or could not be read): propose again on its new base"
        : await d.pin(a.name, commit).catch((e: unknown) => (e instanceof Error ? e.message.slice(0, 300) : "the pin failed"));
    return { commit, ...(notActivated ? { notActivated } : {}), ...(app ? { app } : {}) };
  };
}
