import { z } from "zod";
import type { AttemptRef, SandboxId } from "../kinds/index.ts";
import type { ModuleHost, Vault } from "../modhost/index.ts";
import { authorize, type LimitsOf } from "../policy/index.ts";
import type { JobPort } from "../sandbox/index.ts";
import type { Store } from "../store/index.ts";
import type { BoxAppSessions } from "./app-sessions.ts";

// A module's box ops (legacy's job tools): a session's box asks its module for something bound to the work it runs, such as
// a signed-in session for a UI review pass. The module's `box:<op>` decides from the kernel's record of the attempt
// (`ctx.call.ref`; the markers of the asking task when this module's own subscriber filed it; the session's repo and whether
// it started at its default branch's head), never from what the box names, and answers one of:
//   refused | answer        given to the box as they are.
//   signin                  one entry of one of its own `box: true` map secrets, which the kernel signs in with in a one-shot
//                           job of the computer image (the module names the command, which reads the entry from its input file
//                           and writes the browser's storage state). The box gets only that state, cut to the login's own site;
//                           no field the owner typed as hidden (a password, a key, a TOTP seed) ever reaches the box, a log or
//                           a row, and module code never holds the entry.
//   app_session             a read-only member session at one of the apps for this box (app-sessions.ts), when the attempt's
//                           agent may look at apps with app_view: the box gets only the session's cookie.

const OP_MS = 20_000;
const MAP_KEY = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const SIGNIN_RESULT_MAX = 2 * 1024 * 1024;
const Answer = z.union([
  z.strictObject({ refused: z.string().min(1).max(500) }),
  z.strictObject({ answer: z.record(z.string(), z.unknown()) }),
  z.strictObject({
    signin: z.strictObject({
      secret: z.string().min(1).max(100),
      key: z.string().regex(MAP_KEY),
      command: z.array(z.string().min(1).max(500)).min(1).max(16),
      timeout_s: z.number().int().min(10).max(300),
    }),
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
  const held = (ref: AttemptRef, also: { connection: string; tool: string }[], then: () => Promise<Reply | undefined>): Promise<Reply | undefined> =>
    store.tx(async (tx) => {
      await tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for no key update", [ref.ws, ref.task]);
      for (const grant of [SESSION, ...also]) {
        const az = await authorize(tx, ref, grant, await limits(tx, ref.ws));
        if (az.kind === "refused") return no(403, az.why);
      }
      return then();
    });
  return async function boxOp(ref: AttemptRef, module: string, op: string, body: unknown, session: BoxSession): Promise<Reply> {
    // The module host serves one workspace: a session of another never reaches its modules, store or vault.
    if (ref.ws !== host.registry.ws) return no(404, `no module ${module}`);
    const m = host.registry.modules.get(module);
    if (!m) return no(404, `no module ${module}`);
    let decided: z.infer<typeof Answer> | undefined;
    const first = await held(ref, [], async () => {
      const r = await ask(ref, module, op, body, session);
      if ("status" in r) return r;
      decided = r;
      return undefined;
    });
    if (first || !decided) return first ?? no(502, `${module} could not answer`);
    const a = decided;
    if ("refused" in a) return no(403, a.refused);
    if ("answer" in a) return { status: 200, body: a.answer };
    if ("app_session" in a) {
      const s = d.appSessions;
      if (!s) return no(503, "this install serves no app sessions to boxes");
      let minted: Awaited<ReturnType<BoxAppSessions["mint"]>> | undefined;
      const refused = await held(ref, [APP_VIEW], async () => {
        minted = await s.mint(ref, session, a.app_session.app);
        return undefined;
      });
      if (refused || !minted) return refused ?? no(502, "no app session");
      return "refused" in minted ? no(403, minted.refused) : { status: 200, body: { app: a.app_session.app, cookie: minted.cookie } };
    }
    const r = await signin(m, module, a.signin);
    return (await held(ref, [], async () => undefined)) ?? r;
  };

  async function ask(ref: AttemptRef, module: string, op: string, body: unknown, session: BoxSession): Promise<Reply | z.infer<typeof Answer>> {
    // An agent's task_create may set any marker, and so may another module's subscriber: a task speaks by its markers only when
    // the system filed it for this module's own subscriber (its first input names the module).
    const { rows } = await store.pool.query(
      `select m.marker from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id
       where m.workspace_id = $1 and m.task_id = $2 and t.created_by->>'kind' = 'system'
         and (select i.body->>'module' from core.inputs i where i.workspace_id = t.workspace_id and i.task_id = t.id and i.body->>'kind' = 'subscriber'
              order by i.revision limit 1) = $3
       order by m.marker`,
      [ref.ws, ref.task, module],
    );
    const task = { markers: rows.map((x) => String(x.marker)) };
    const r = await host.workers.invoke(module, `box:${op}`, { body: isMap(body) ? body : {}, task, session: { repo: session.repo, default_base: session.defaultBase } }, OP_MS, { ref });
    if (!("ok" in r)) return r.error === "no_handler" ? no(404, `no job tool ${op}`) : no(502, `${module} could not answer: ${r.why.slice(0, 200)}`);
    const a = Answer.safeParse(r.value);
    return a.success ? a.data : no(502, `${module}'s answer is out of shape`);
  }

  async function signin(m: Loaded, module: string, s: { secret: string; key: string; command: string[]; timeout_s: number }): Promise<Reply> {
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
    const values = Object.values(given);
    const hidden = Object.entries(given).flatMap(([k, v]) => (kinds.get(k) === "text" ? [] : [v]));
    const forms = (v: string) => [v, JSON.stringify(v).slice(1, -1), encodeURIComponent(v)];
    const redact = (t: string) => values.flatMap(forms).sort((a, b) => b.length - a.length).reduce((x, v) => x.replaceAll(v, "***"), t);
    let out: Awaited<ReturnType<JobPort["run"]>>;
    try {
      out = await d.jobs.run({ image: d.image, command: s.command, input: JSON.stringify(given), timeoutMs: s.timeout_s * 1000, network: "boxes", resultMax: SIGNIN_RESULT_MAX });
    } catch {
      return no(502, "the sign-in couldn't run: try again in a minute");
    }
    if (out.timedOut) return no(504, `the sign-in took longer than ${s.timeout_s} s`);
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
    const ours = (domain: string) => {
      const dm = domain.replace(/^\./, "").toLowerCase();
      return dm.length > 0 && (host === dm || host.endsWith(`.${dm}`));
    };
    const state = { cookies: parsed.state.cookies.filter((c) => ours(c.domain)), origins: parsed.state.origins.filter((o) => o.origin === origin.origin) };
    const answer = { state, login: { ...parsed.login, origin: origin.origin } };
    const text = JSON.stringify(answer);
    if (hidden.flatMap(forms).some((v) => text.includes(v))) return no(403, "the app keeps the login itself in the signed-in session: it is never handed to a box");
    return { status: 200, body: answer };
  }
}
