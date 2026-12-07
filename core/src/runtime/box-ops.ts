import { createHash } from "node:crypto";
import { z } from "zod";
import type { AttemptRef, SandboxId } from "../kinds/index.ts";
import type { ModuleHost, Vault } from "../modhost/index.ts";
import { authorize, type LimitsOf } from "../policy/index.ts";
import type { JobPort } from "../sandbox/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { attach } from "../work/index.ts";
import type { BoxAppSessions } from "./app-sessions.ts";

// A module's box ops (legacy's job tools): a session's box asks its module for something bound to the work it runs, such as
// a signed-in session for a UI review pass. The module's `box:<op>` decides from the kernel's record of the attempt
// (`ctx.call.ref`; the markers of the asking task when this module's own subscriber filed it; the session's repo and whether
// it started at its default branch's head), never from what the box names, and answers one of:
//   refused                 given to the box as it is.
//   answer [+ grant]        given to the box once the attempt also holds `grant` (a tool of one of the module's connections;
//                           the module is told the attempt's grants on its connections, so it refuses before it acts).
//   signin                  one entry of one of its own `box: true` map secrets, which the kernel signs in with in a one-shot
//                           job of the computer image (its own sign-in program, `ui-review login job`, which reads the entry from
//                           its input file and writes the browser's storage state). The box gets only that state, cut to the
//                           login's own site; no field the owner's panel hides (a password, a key, a TOTP seed) ever reaches the
//                           box, a log or a row, and module code never holds the entry. The module is asked again before the
//                           state leaves.
//   attach + grant          files onto the asking attempt's own task (the module's bytes, never the model's), under `grant`.
//   app_session             a read-only member session at one of the apps for this box (app-sessions.ts), when the attempt's
//                           agent may look at apps with app_view: the box gets only the session's cookie, and the module is
//                           asked again every half minute while it is used.

const OP_MS = 20_000;
const MAP_KEY = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const SIGNIN_RESULT_MAX = 2 * 1024 * 1024;
// What one attach may put on a task (the Board's own upload limit).
const ATTACH_MAX = 25 * 1024 * 1024;
// The computer image's own sign-in program and the most it may take (Chrome's start and a two-step login).
const SIGNIN = { command: ["node", "/opt/aidenhq/ui-review/main.ts", "login", "job"], timeoutMs: 180_000 };
const Grant = z.strictObject({ connection: z.string().min(1).max(100), tool: z.string().min(1).max(100) });
const Answer = z.union([
  z.strictObject({ refused: z.string().min(1).max(500) }),
  z.strictObject({ answer: z.record(z.string(), z.unknown()), grant: Grant.optional() }),
  z.strictObject({ signin: z.strictObject({ secret: z.string().min(1).max(100), key: z.string().regex(MAP_KEY) }) }),
  z.strictObject({
    attach: z.array(z.strictObject({ name: z.string().min(1).max(200), mime: z.string().regex(/^[a-z]+\/[a-z0-9.+-]+$/), data: z.string().min(1) })).min(1).max(20),
    grant: Grant,
  }),
  z.strictObject({ app_session: z.strictObject({ app: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/) }) }),
]);
// What a sign-in job writes: Playwright's storage state and where the login page was, or a reason it gives itself.
const Cookie = z.looseObject({ name: z.string(), value: z.string(), domain: z.string(), path: z.string() });
const Signed = z.union([
  z.strictObject({
    state: z.strictObject({ cookies: z.array(Cookie), origins: z.array(z.looseObject({ origin: z.string(), localStorage: z.array(z.unknown()) })) }),
    login: z.strictObject({ loginPath: z.string().max(2000), loginTitle: z.string().max(500), origin: z.string().max(500) }),
  }),
  z.strictObject({ error: z.string().max(500) }),
]);
type Reply = { status: number; body: Record<string, unknown> };
/** The box the op is asked from: its record's repo, and whether it started at its repo's default-branch head. */
type BoxSession = { sandbox: SandboxId; gen: number; repo: string; defaultBase: boolean };
const no = (status: number, error: string): Reply => ({ status, body: { error } });
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// A box op acts under the grant that opened the box: authorized as the session's `code.code_session` call by the attempt that
// holds the task, in one transaction held while the module answers, so a revocation waits on the op (its grant row is read
// `for share`) and never lands between the check and a write the op makes. A sign-in's job runs outside it, and the grant is
// checked again before its state leaves.
const SESSION = { connection: "code", tool: "code_session" };
const APP_VIEW = { connection: "apps", tool: "app_view" };
type Loaded = NonNullable<ReturnType<ModuleHost["registry"]["modules"]["get"]>>;

type BoxOpDeps = { jobs?: JobPort; image?: string; appSessions?: BoxAppSessions };

export function bindBoxOps(host: ModuleHost, vault: Vault, store: Store, limits: LimitsOf, d: BoxOpDeps = {}) {
  host.registerOpNamespace("box", z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/));
  // One sign-in at a time per attempt and entry: a box asking again while one runs waits for that one.
  const running = new Map<string, Promise<Reply>>();
  const held = <T>(ref: AttemptRef, also: { connection: string; tool: string }[], then: (tx: Tx) => Promise<T | Reply>): Promise<T | Reply> =>
    store.tx(async (tx) => {
      await tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for no key update", [ref.ws, ref.task]);
      for (const grant of [SESSION, ...also]) {
        const az = await authorize(tx, ref, grant, await limits(tx, ref.ws));
        if (az.kind === "refused") return no(403, az.why);
      }
      return then(tx);
    });
  const isReply = (v: unknown): v is Reply => isMap(v) && typeof v.status === "number" && isMap(v.body);
  return async function boxOp(ref: AttemptRef, module: string, op: string, body: unknown, session: BoxSession): Promise<Reply> {
    // The module host serves one workspace: a session of another never reaches its modules, store or vault.
    if (ref.ws !== host.registry.ws) return no(404, `no module ${module}`);
    const m = host.registry.modules.get(module);
    if (!m) return no(404, `no module ${module}`);
    const decide = (tx: Tx) => ask(tx, ref, module, op, body, session);
    const a = await held(ref, [], decide);
    if (isReply(a)) return a;
    if ("refused" in a) return no(403, a.refused);
    if ("answer" in a) {
      if (!a.grant) return { status: 200, body: a.answer };
      const { grant } = a;
      if (!Object.hasOwn(m.manifest.connections ?? {}, grant.connection)) return no(502, `${module} named a grant outside its own connections`);
      const r = await held(ref, [grant], async () => ({ status: 200, body: a.answer }));
      return r;
    }
    if ("attach" in a) {
      // Onto the asking attempt's own task, under the module's grant: the box gets the attachment ids, never the bytes again.
      const { grant, attach: files } = a;
      if (!Object.hasOwn(m.manifest.connections ?? {}, grant.connection)) return no(502, `${module} named a grant outside its own connections`);
      const bytes = files.map((f) => Buffer.from(f.data, "base64"));
      if (bytes.some((b) => !b.length) || bytes.reduce((n, b) => n + b.length, 0) > ATTACH_MAX) return no(413, "attach 1 byte to 25 MB in one call");
      return held(ref, [grant], async (tx) => {
        const by = { kind: "agent" as const, agent: ref.agent, attempt: ref.attempt };
        const attached = [];
        for (const [i, f] of files.entries()) attached.push({ name: f.name, id: await attach({ tx, ws: ref.ws }, ref.task, { name: f.name, mime: f.mime, bytes: bytes[i] ?? Buffer.alloc(0), by }) });
        return { status: 200, body: { attached } };
      });
    }
    if ("app_session" in a) {
      const s = d.appSessions;
      if (!s) return no(503, "this install serves no app sessions to boxes");
      const app = a.app_session.app;
      // Asked again while the session is used: the same answer, for the same app, by the attempt that still holds the grants.
      const recheck = async () => {
        const again = await held(ref, [APP_VIEW], (tx) => ask(tx, ref, module, op, { app }, session));
        return !isReply(again) && "app_session" in again && again.app_session.app === app;
      };
      const minted = await held(ref, [APP_VIEW], (tx) => s.mint(tx.query.bind(tx), ref, session, app, recheck));
      if (isReply(minted)) return minted;
      return "refused" in minted ? no(403, minted.refused) : { status: 200, body: { app, cookie: minted.cookie } };
    }
    const { secret, key } = a.signin;
    const e = entryOf(m, module, secret, key);
    if (isReply(e)) return e;
    // One job per attempt and entry as it is now: an entry saved again meanwhile starts its own.
    const k = `${ref.attempt}\0${module}\0${secret}\0${key}\0${e.print}`;
    const inFlight = running.get(k);
    const job = inFlight ?? signin(e).finally(() => running.delete(k));
    if (!inFlight) running.set(k, job);
    const r = await job;
    // The pass may have been stopped, the grant revoked or the login changed while the browser signed in: asked again.
    const again = await held(ref, [], decide);
    if (isReply(again)) return again;
    if (!("signin" in again) || again.signin.secret !== secret || again.signin.key !== key) return no(403, "refused" in again ? again.refused : `${module} no longer signs this session in`);
    const now = entryOf(m, module, secret, key);
    return !isReply(now) && now.print === e.print ? r : no(409, `the ${secret} entry for ${key} changed while signing in: ask again`);
  };

  async function ask(tx: Tx, ref: AttemptRef, module: string, op: string, body: unknown, session: BoxSession): Promise<Reply | z.infer<typeof Answer>> {
    // An agent's task_create may set any marker, and so may another module's subscriber: a task speaks by its markers only when
    // the system filed it for this module's own subscriber (its first input names the module).
    const { rows } = await tx.query(
      `select m.marker from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id
       where m.workspace_id = $1 and m.task_id = $2 and t.created_by->>'kind' = 'system'
         and (select i.body->>'module' from core.inputs i where i.workspace_id = t.workspace_id and i.task_id = t.id and i.body->>'kind' = 'subscriber'
              order by i.revision limit 1) = $3
       order by m.marker`,
      [ref.ws, ref.task, module],
    );
    const task = { markers: rows.map((x) => String(x.marker)) };
    // The attempt's grants on this module's own connections, so an op that acts as one of its tools refuses before it acts.
    const mine = Object.keys(host.registry.modules.get(module)?.manifest.connections ?? {});
    // Each one authorized in full (scope, a disabled connection, spend), its rows share-locked until this transaction ends.
    const g = await tx.query("select connection, tool from core.grants where workspace_id = $1 and agent_id = $2 and connection = any($3::text[]) order by 1, 2", [ref.ws, ref.agent, mine]);
    const lim = await limits(tx, ref.ws);
    const granted: string[] = [];
    for (const r of g.rows) {
      const call = { connection: String(r.connection), tool: String(r.tool) };
      if ((await authorize(tx, ref, call, lim)).kind !== "refused") granted.push(`${call.connection}.${call.tool}`);
    }
    const r = await host.workers.invoke(module, `box:${op}`, { body: isMap(body) ? body : {}, task, session: { repo: session.repo, default_base: session.defaultBase }, granted }, OP_MS, { ref });
    if (!("ok" in r)) return r.error === "no_handler" ? no(404, `no job tool ${op}`) : no(502, `${module} could not answer: ${r.why.slice(0, 200)}`);
    const a = Answer.safeParse(r.value);
    return a.success ? a.data : no(502, `${module}'s answer is out of shape`);
  }

  type Entry = { given: Record<string, string>; hidden: string[]; print: string };
  /** The named entry's declared fields, which of them are hidden, and a fingerprint to notice it change. */
  function entryOf(m: Loaded, module: string, secret: string, key: string): Entry | Reply {
    const s = { secret, key };
    // Only a map secret the module itself declares for boxes, and only the shape's fields of the one entry it named.
    const declared = m.manifest.secrets?.[s.secret];
    const fields = declared?.box === true ? declared.shape?.fields?.map((f) => f.name) : undefined;
    if (!fields?.length) return no(502, `${module} named a secret it doesn't declare as a box map`);
    if (!d.jobs || !d.image) return no(503, "this install runs no sign-ins: it has no computer image");
    let map: unknown;
    try {
      map = JSON.parse(vault.get(`secrets/${module}/${s.secret}`) || "{}");
    } catch {
      return no(403, `${s.secret} isn't a JSON map: set it again`);
    }
    const entry = isMap(map) && Object.hasOwn(map, s.key) ? map[s.key] : undefined;
    if (!isMap(entry)) return no(403, `no ${s.secret} entry is set for ${s.key}`);
    const given = Object.fromEntries(fields.flatMap((f) => (typeof entry[f] === "string" && entry[f] ? [[f, entry[f]]] : [])));
    if (!Object.keys(given).length) return no(403, `the ${s.secret} entry for ${s.key} is empty`);
    // A field the owner's sign-in panel shows as plain text (a login URL, a user name) may show up in a session (an app keeps
    // the user's email); every other field is hidden, and an answer holding one is refused whole.
    const kinds = new Map(Object.values(m.manifest.pages ?? {}).flatMap((p) => (p.secret_maps ?? []).filter((x) => x.secret === s.secret).flatMap((x) => x.fields.map((f) => [f.name, f.kind] as const))));
    const hidden = Object.entries(given).flatMap(([k, v]) => (kinds.get(k) === "text" ? [] : [v]));
    return { given, hidden, print: createHash("sha256").update(JSON.stringify(given)).digest("hex") };
  }

  async function signin({ given, hidden }: Entry): Promise<Reply> {
    if (!d.jobs || !d.image) return no(503, "this install runs no sign-ins: it has no computer image");
    const values = Object.values(given);
    // Every spelling a page might keep a value in: as typed, JSON-escaped, URL- and form-encoded, Base64 (alone or as Basic
    // auth's user:password).
    const b64 = (v: string) => [Buffer.from(v).toString("base64"), Buffer.from(v).toString("base64url")].flatMap((x) => [x, x.replace(/=+$/, "")]);
    const user = typeof given.username === "string" ? given.username : "";
    const spellings = (v: string) => [v, JSON.stringify(v).slice(1, -1), JSON.stringify(JSON.stringify(v)).slice(2, -2), encodeURIComponent(v), new URLSearchParams({ v }).toString().slice(2), ...b64(v), ...b64(`${user}:${v}`)];
    // Inside longer text only a spelling of 4+ characters counts (a shorter one is everywhere); a value equal to one always does.
    const forms = (v: string) => spellings(v).filter((x) => x.length >= 4);
    const redact = (t: string) => values.flatMap(forms).sort((a, b) => b.length - a.length).reduce((x, v) => x.replaceAll(v, "***"), t);
    const exact = new Set(hidden.flatMap(spellings));
    const long = hidden.flatMap(forms);
    // A stored value as the page kept it, and what it wraps, a few layers down: URL-decoded, each Base64 part of a dotted token
    // that decodes to text, and every string inside one that parses as JSON. Each piece is compared whole (any length) and searched.
    const text = (b: string) => (b && !/[\x00-\x08\x0e-\x1f]/.test(b) ? [b] : []);
    const unwrap = (v: string, depth: number): string[] => {
      if (depth > 3) return [v];
      const inner = [
        ...(() => { try { const u = decodeURIComponent(v); return u === v ? [] : [u]; } catch { return []; } })(),
        ...v.split(".").filter((p) => /^[A-Za-z0-9+/_-]{2,}={0,2}$/.test(p)).flatMap((p) => text(Buffer.from(p, "base64").toString("utf8"))),
        ...(() => { try { return strings(JSON.parse(v)); } catch { return []; } })(),
      ].filter((x) => x !== v);
      return [v, ...inner.flatMap((x) => unwrap(x, depth + 1))];
    };
    const strings = (j: unknown): string[] => (typeof j === "string" ? [j] : Array.isArray(j) ? j.flatMap(strings) : isMap(j) ? Object.values(j).flatMap(strings) : []);
    const keeps = (v: string) => unwrap(v, 0).some((x) => exact.has(x) || long.some((f) => x.includes(f)));
    let out: Awaited<ReturnType<JobPort["run"]>>;
    try {
      out = await d.jobs.run({ image: d.image, command: SIGNIN.command, input: JSON.stringify(given), timeoutMs: SIGNIN.timeoutMs, network: "boxes", resultMax: SIGNIN_RESULT_MAX });
    } catch {
      return no(502, "the sign-in couldn't run: try again in a minute");
    }
    if (out.timedOut) return no(504, `the sign-in took longer than ${SIGNIN.timeoutMs / 1000} s`);
    let parsed: z.infer<typeof Signed> | undefined;
    try {
      parsed = Signed.parse(JSON.parse(out.output ?? ""));
    } catch {
      parsed = undefined;
    }
    if (!parsed) return no(502, "the sign-in gave no answer");
    if ("error" in parsed) return no(403, redact(parsed.error).slice(0, 300));
    // Only what belongs to the login's own site: its cookies (the host or a domain it lies in) and its origin's storage.
    let origin: URL;
    try {
      origin = new URL(parsed.login.origin);
    } catch {
      return no(502, "the sign-in gave no origin");
    }
    const host = origin.hostname;
    // A domain cookie (".example.com") is the site's when the login's host lies in it; a host-only one only for that host.
    const ours = (domain: string) => {
      const dm = domain.toLowerCase();
      return dm.startsWith(".") ? dm.length > 1 && (host === dm.slice(1) || host.endsWith(dm)) : host === dm;
    };
    const state = { cookies: parsed.state.cookies.filter((c) => ours(c.domain)), origins: parsed.state.origins.filter((o) => o.origin === origin.origin) };
    const answer = { state, login: { ...parsed.login, origin: origin.origin } };
    const stored = [...state.cookies.map((c) => c.value), ...state.origins.flatMap((o) => o.localStorage.flatMap((x) => (isMap(x) && typeof x.value === "string" ? [x.value] : [])))];
    if (stored.some(keeps) || keeps(JSON.stringify(answer))) return no(403, "the app keeps the login itself in the signed-in session: it is never handed to a box");
    return { status: 200, body: answer };
  }
}
