// App access (docs/design/access.md), the apps platform's, run in the kernel's process (accounts.ts, signin.ts: the gate's
// access listener on 127.0.0.1:3129 calls it): per-app roles by email, each app's default,
// the change log, and the in-app intake (app_requests: ask, action, access, feedback), in the accounts DB (data/kernel/auth/auth.db; lean 3g: the kernel is its one opener). Keyed by app name: an app that leaves
// gate.json takes every row with it. The gate enforces only `blocked`; the app decides what other roles may do.
import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
/** The kernel's pino-style log (kernel/src/auth-rules.ts Log). */
type Log = { info: (o: object, m: string) => void; warn: (o: object, m: string) => void; error: (o: object, m: string) => void };

const CORE_ROLES = ["blocked", "member", "admin"] as const;
/** A custom role's name (the manifest's charset); core names are reserved. */
const ROLE_NAME = /^[a-z][a-z0-9-]{1,30}$/;
const EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const REQUEST_ID = /^req_[0-9a-f]{12}$/;

/** The app's manifest (aidenhq-app.yaml at its running commit, validated by apps-mcp): custom roles and a default. */
export interface Manifest {
  roles: { name: string; meaning: string }[];
  default_role?: string;
}
/** What the board needs from gate.json about each shared app. */
export interface SharedApp {
  host: string;
  defaultRole?: string;
  /** A module's own service shared through the gate: not an app of apps-mcp's, so it has no manifest. */
  service?: boolean;
}
/** A member's account, when there is one (in `access` mode there may be none). */
interface MemberAccount {
  role: "admin" | "user";
  disabled: boolean;
}
type RequestStatus = "open" | "done" | "declined" | "answered";
/** ask: free text and action: a declared action, both for the app's owning agent's fast lane; access: a role request (the App
 * builder); feedback: the app's own intake got something (its owning agent's routine, through the `app.feedback` event). */
type RequestKind = "ask" | "action" | "access" | "feedback";
/** An ask or action as the kernel hands it to the app's owning agent (posted on the app task as that viewer's line). */
export interface Asked {
  app: string;
  id: string;
  /** The viewer's thread on the app task (viewerOf). */
  viewer: string;
  email: string;
  role: string;
  kind: "ask" | "action";
  text: string;
  action?: { name: string; does: string; inputs: Record<string, string> };
}
/** One viewer's thread id on one app: a short hash, so a tag can carry it. */
const viewerOf = (app: string, email: string) => createHash("sha256").update(`${app}\n${email}`).digest("hex").slice(0, 10);
const clean = (s: string) => s.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim();

export interface AppAccessDeps {
  db: DatabaseSync;
  /** The shared apps by name (undefined: gate.json unreadable, so nothing is pruned), the door apps (an admin opens them
   * unshared) and whether login is password. */
  gate: () => { password: boolean; apps?: Record<string, SharedApp>; door?: { apps: string[] } } | undefined;
  /** The account with this (lowercase) email, if any. */
  account: (email: string) => MemberAccount | undefined;
  /**
   * Whether this email is the instance's test user (settings.edge.test_user) and this app one it names. The test account is
   * never in accounts.json, so its role is resolved here: a member of exactly those apps, never admin and never blocked.
   */
  testMember?: (app: string, email: string) => boolean;
  /**
   * Whether this email is any of the kernel's own test accounts, whatever the app. One is never an ordinary account: an app
   * the setting does not name resolves to blocked, never to that app's default or an assignment.
   */
  testAccount?: (email: string) => boolean;
  /** apps-mcp's manifest endpoint for one app; throws when it can't answer. */
  manifest?: (app: string) => Promise<Manifest>;
  /** Writes accounts.json and resolves once the gate's file has every change made before the call; throws if it can't. */
  exported: () => Promise<void>;
  /** Logs an access request's `app.request` event (the App builder's routine) or a feedback item's `app.feedback` (its owning agent's). */
  requested?: (app: string, id: string, kind: "access" | "feedback") => void;
  /** Whether the app has an owning agent with a fast lane and an app task to answer asks and actions. */
  askable?: (app: string) => boolean;
  /** The app's declared action by name (its registry `actions`), if it has one. */
  actionOf?: (app: string, name: string) => Promise<{ inputs: string[]; does: string } | undefined>;
  /** Hands an ask or action to the app's owning agent (main.ts posts it on the app task); throws when it couldn't. */
  asked?: (a: Asked) => Promise<void>;
  log: Log;
}

export class AccessError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const RATE = { perHour: 20, openCap: 50 };
const INPUT_MAX = 500;
/** An ask's thread history reaches a day back (chat-lane's lane): older unanswered asks are closed. */
const ASK_TTL_MS = 24 * 3600_000;

export function createAppAccess(d: AppAccessDeps) {
  const { db, log } = d;
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_roles (app TEXT NOT NULL, email TEXT NOT NULL, role TEXT NOT NULL, set_by TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (app, email));
    CREATE TABLE IF NOT EXISTS app_defaults (app TEXT PRIMARY KEY, role TEXT NOT NULL CHECK (role != 'admin'), set_by TEXT NOT NULL, at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS app_requests (id TEXT PRIMARY KEY, app TEXT NOT NULL, email TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, context TEXT, at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', reply TEXT, kind TEXT NOT NULL DEFAULT 'access');
    CREATE TABLE IF NOT EXISTS app_access_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, app TEXT NOT NULL, subject TEXT NOT NULL, before TEXT, after TEXT, by TEXT NOT NULL, asked_by TEXT, request_id TEXT);
    CREATE INDEX IF NOT EXISTS app_requests_app ON app_requests (app, status);
    DROP TABLE IF EXISTS app_access;`);
  // Rows from before kinds were all requests to the App builder: they stay access items, answered as before.
  if (!(db.prepare("PRAGMA table_info(app_requests)").all() as { name: string }[]).some((c) => c.name === "kind")) db.exec("ALTER TABLE app_requests ADD COLUMN kind TEXT NOT NULL DEFAULT 'access'");

  /** The last good manifest per app (a failed fetch keeps it; before the first, no custom role is known). */
  const manifests = new Map<string, Manifest>();
  const now = () => new Date().toISOString();
  const apps = () => d.gate()?.apps ?? {};
  /** A shared app, or a door app (fronted by the gate for AidenHQ admins only, so it has no host or default of its own). */
  const appOf = (app: string): SharedApp => {
    const a = Object.hasOwn(apps(), app) ? apps()[app] : (d.gate()?.door?.apps ?? []).includes(app) ? { host: "" } : undefined;
    if (!a) throw new AccessError(404, "no such app");
    return a;
  };
  const declared = (app: string) => new Set((manifests.get(app)?.roles ?? []).map((r) => r.name));
  /** A role this app knows now: core, or declared by its running manifest. */
  const known = (app: string, role: string) => (CORE_ROLES as readonly string[]).includes(role) || declared(app).has(role);
  const asEmail = (e: string) => {
    const email = String(e ?? "").trim().toLowerCase();
    if (!EMAIL.test(email) || email.length > 200) throw new AccessError(400, "not an email address");
    return email;
  };

  /** The app's default: its admins' choice, else the registry's, else the manifest's, else blocked; never admin. */
  function defaultOf(app: string): string {
    const row = db.prepare("SELECT role FROM app_defaults WHERE app = ?").get(app) as { role: string } | undefined;
    const r = row?.role ?? appOf(app).defaultRole ?? manifests.get(app)?.default_role ?? "blocked";
    return r !== "admin" && known(app, r) ? r : "blocked";
  }

  /**
   * The role someone has on an app now, by email only: not a member (a disabled account, or no account in
   * password mode) → blocked; an AidenHQ admin → admin; else their assignment, else the default. A role the running
   * manifest doesn't declare → blocked.
   */
  function effectiveRole(app: string, email: string): string {
    appOf(app);
    // The test user is a member of the apps the owner named, and nothing else: it is not in accounts.json, so a default of
    // blocked (or an assignment) never decides for it.
    if (d.testMember?.(app, email)) return "member";
    // A test account on an app the setting does not name is blocked outright: app defaults and stored rows never apply to it.
    if (d.testAccount?.(email)) return "blocked";
    const acct = d.account(email);
    if (acct?.disabled || (d.gate()?.password && !acct)) return "blocked";
    if (acct?.role === "admin") return "admin";
    const row = db.prepare("SELECT role FROM app_roles WHERE app = ? AND email = ?").get(app, email) as { role: string } | undefined;
    const r = row?.role ?? defaultOf(app);
    return known(app, r) ? r : "blocked";
  }

  function requireAdmin(by: string, app: string) {
    if (effectiveRole(app, asEmail(by)) !== "admin") throw new AccessError(403, "only this app's admins manage its access");
  }

  /** Every app's rows gone when it leaves gate.json (never while gate.json is unreadable). */
  function prune() {
    const g = d.gate();
    if (!g?.apps) return;
    const present: Record<string, unknown> = { ...Object.fromEntries((g.door?.apps ?? []).map((a) => [a, true])), ...g.apps };
    const known = new Set<string>();
    for (const t of ["app_roles", "app_defaults", "app_requests", "app_access_log"]) for (const r of db.prepare(`SELECT DISTINCT app FROM ${t}`).all() as { app: string }[]) known.add(r.app);
    for (const app of known) {
      if (Object.hasOwn(present, app)) continue;
      for (const t of ["app_roles", "app_defaults", "app_requests", "app_access_log"]) db.prepare(`DELETE FROM ${t} WHERE app = ?`).run(app);
      manifests.delete(app);
      log.info({ app }, "app gone: its access rows removed");
    }
  }

  /** One change to an assignment (null: remove it), logged, and on the gate before it returns. */
  /**
   * One change to an assignment (null: remove it), logged, in one transaction with `check` (which may refuse by throwing),
   * and on the gate before it returns. → the role before.
   */
  async function change(app: string, email: string, role: string | null, by: string, asked?: { by: string; request: string }, check?: () => void): Promise<string | null> {
    let before: string | null;
    db.exec("SAVEPOINT app_role_change");
    try {
      check?.();
      if (d.account(email)?.role === "admin") throw new AccessError(400, "that's an AidenHQ admin: they're an admin of every app");
      // The test user is a member of exactly the apps settings.edge.test_user names, resolved before any assignment (above),
      // so a row here could never take effect: refuse it rather than logging a block the listener does not honour. Revoking
      // its access is the owner's setting, not an app admin's row.
      if (d.testMember?.(app, email) || d.testAccount?.(email)) throw new AccessError(400, "the test user's access is settings.edge.test_user: change that setting, not this app's roles");
      if (role !== null && !known(app, role)) throw new AccessError(400, `${app} has no role ${role}`);
      before = (db.prepare("SELECT role FROM app_roles WHERE app = ? AND email = ?").get(app, email) as { role: string } | undefined)?.role ?? null;
      if (role === null) db.prepare("DELETE FROM app_roles WHERE app = ? AND email = ?").run(app, email);
      else db.prepare("INSERT INTO app_roles (app, email, role, set_by, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (app, email) DO UPDATE SET role = excluded.role, set_by = excluded.set_by, at = excluded.at").run(app, email, role, by, now());
      db.prepare("INSERT INTO app_access_log (at, app, subject, before, after, by, asked_by, request_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(now(), app, email, before, role, by, asked?.by ?? null, asked?.request ?? null);
      db.exec("RELEASE app_role_change");
    } catch (err) {
      db.exec("ROLLBACK TO app_role_change; RELEASE app_role_change");
      throw err;
    }
    log.info({ app, email, before, after: role, by, asked_by: asked?.by }, "app role changed");
    await saved();
    return before;
  }

  /** The gate has it, or the caller hears it hasn't (the change is saved; the minute sync retries). */
  async function saved() {
    try {
      await d.exported();
    } catch (err) {
      throw new AccessError(503, `saved, but the gate hasn't got it yet (${(err as Error).message}); it retries within a minute`);
    }
  }

  const insertRequest = (app: string, email: string, role: string, kind: RequestKind, text: string, context: string | null) => {
    const id = `req_${randomBytes(6).toString("hex")}`;
    db.prepare("INSERT INTO app_requests (id, app, email, role, text, context, at, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(id, app, email, role, text, context, now(), kind);
    return id;
  };
  const openCount = (app: string) => (db.prepare("SELECT count(*) AS n FROM app_requests WHERE app = ? AND status = 'open'").get(app) as { n: number }).n;

  /** An action's inputs exactly as the app declares them (names), each a short string. */
  async function actionInputs(app: string, name: string, inputs: unknown): Promise<{ does: string; inputs: Record<string, string> }> {
    const def = await d.actionOf?.(app, name);
    if (!def) throw new AccessError(400, `${app} has no action ${name}`);
    const got = inputs && typeof inputs === "object" && !Array.isArray(inputs) ? (inputs as Record<string, unknown>) : {};
    const extra = Object.keys(got).filter((k) => !def.inputs.includes(k));
    const missing = def.inputs.filter((k) => typeof got[k] !== "string");
    if (extra.length || missing.length) throw new AccessError(400, `${name} takes exactly ${def.inputs.join(", ") || "no inputs"}, each a string`);
    if (def.inputs.some((k) => String(got[k]).length > INPUT_MAX)) throw new AccessError(400, `each input is at most ${INPUT_MAX} characters`);
    return { does: def.does, inputs: Object.fromEntries(def.inputs.map((k) => [k, String(got[k])])) };
  }

  /** An app's roles with meanings, its default, its assignments and the last 50 changes (the Access page, app_roles). */
  function view(app: string) {
    const m = manifests.get(app);
    return {
      app,
      host: appOf(app).host,
      roles: [
        { name: "blocked", meaning: "Can't open the app; it's hidden from their apps list." },
        { name: "member", meaning: "Opens the app; the app decides what members may do." },
        { name: "admin", meaning: "Manages this page and whatever the app gives its admins." },
        ...(m?.roles ?? []),
      ],
      default: defaultOf(app),
      assignments: (db.prepare("SELECT email, role, set_by, at FROM app_roles WHERE app = ? ORDER BY email").all(app) as { email: string; role: string; set_by: string; at: string }[]).map((r) => ({ ...r, declared: known(app, r.role) })),
      log: db.prepare("SELECT at, subject, before, after, by, asked_by, request_id FROM app_access_log WHERE app = ? ORDER BY id DESC LIMIT 50").all(app) as Record<string, string | null>[],
    };
  }

  const recent = new Map<string, number[]>(); // `${app}|${email}` → request times (memory)

  return {
    effectiveRole,

    /** accounts.json `apps`: every shared app's default and assignments, resolved (undeclared roles → blocked). */
    exportApps(): Record<string, { default: string; roles: Record<string, string> }> {
      prune();
      const out: Record<string, { default: string; roles: Record<string, string> }> = {};
      for (const app of Object.keys(apps())) {
        const roles: Record<string, string> = {};
        for (const r of db.prepare("SELECT email, role FROM app_roles WHERE app = ? ORDER BY email").all(app) as { email: string; role: string }[]) roles[r.email] = known(app, r.role) ? r.role : "blocked";
        out[app] = { default: defaultOf(app), roles };
      }
      return out;
    },

    /** Every shared app's manifest, from apps-mcp; a failed fetch keeps the last good one. True when any changed. */
    async refreshManifests(): Promise<boolean> {
      if (!d.manifest) return false;
      let changed = false;
      for (const [app, a] of Object.entries(apps())) {
        if (a.service) continue;
        try {
          const m = await d.manifest(app);
          const next = { roles: (m.roles ?? []).filter((r) => ROLE_NAME.test(r.name) && !(CORE_ROLES as readonly string[]).includes(r.name)).map((r) => ({ name: r.name, meaning: String(r.meaning ?? "").slice(0, 120) })), ...(m.default_role ? { default_role: m.default_role } : {}) };
          if (JSON.stringify(next) !== JSON.stringify(manifests.get(app))) changed = true;
          manifests.set(app, next);
        } catch (err) {
          log.warn({ app, err: String((err as Error).message ?? err).slice(0, 200) }, "app manifest unavailable; keeping the last good one");
        }
      }
      return changed;
    },

    /** The Access page's data, for the app's admins. */
    page(by: string, app: string) {
      requireAdmin(by, app);
      return view(app);
    },
    view,

    /** An app admin (or an AidenHQ admin) sets an email's role on the app, or removes it (null). */
    async assign(by: string, app: string, email: string, role: string | null): Promise<{ ok: true }> {
      requireAdmin(by, app);
      await change(app, asEmail(email), role, asEmail(by));
      return { ok: true };
    },

    /** An app admin sets the app's default (never admin). */
    async setDefault(by: string, app: string, role: string): Promise<{ ok: true }> {
      requireAdmin(by, app);
      if (role === "admin" || !known(app, role)) throw new AccessError(400, role === "admin" ? "the default can't be admin" : `${app} has no role ${role}`);
      const before = defaultOf(app);
      db.prepare("INSERT INTO app_defaults (app, role, set_by, at) VALUES (?, ?, ?, ?) ON CONFLICT (app) DO UPDATE SET role = excluded.role, set_by = excluded.set_by, at = excluded.at").run(app, role, asEmail(by), now());
      db.prepare("INSERT INTO app_access_log (at, app, subject, before, after, by) VALUES (?, ?, '(default)', ?, ?, ?)").run(now(), app, before, role, asEmail(by));
      log.info({ app, before, after: role, by }, "app default changed");
      await saved();
      return { ok: true };
    },

    /**
     * The maintaining agent changes a role for a request. The one check: the request is this app's and its
     * gate-verified requester is an admin of the app now. Logged with who asked and the request.
     */
    async agentAssign(agent: string, app: string, requestId: string, email: string, role: string | null): Promise<{ ok: true; before: string | null; after: string | null }> {
      appOf(app);
      const target = asEmail(email);
      let requester = "";
      // Checked inside the change's transaction: the request is this app's, still open (a reply ends it, so a handled
      // request can't be reused), and its gate-verified requester is an admin of the app now.
      const check = () => {
        const req = REQUEST_ID.test(requestId) ? (db.prepare("SELECT app, email, status FROM app_requests WHERE id = ? AND kind = 'access'").get(requestId) as { app: string; email: string; status: string } | undefined) : undefined;
        if (!req || req.app !== app) throw new AccessError(403, `refused: ${requestId} is not an access request on ${app}`);
        if (req.status !== "open") throw new AccessError(403, `refused: ${requestId} is already ${req.status}; a new request is needed`);
        if (effectiveRole(app, req.email) !== "admin") throw new AccessError(403, `refused: ${req.email} is not an admin of ${app}; only an app admin's request changes roles`);
        requester = req.email;
      };
      const asked = { get by() { return requester; }, request: requestId };
      const before = await change(app, target, role, `agent:${agent}`, asked, check);
      return { ok: true, before, after: role };
    },

    /** The app's admins (assignments only; AidenHQ admins are admins of every app) and default, for the board. */
    adminsByApp() {
      return Object.entries(apps())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([app, a]) => ({ app, host: a.host, default: defaultOf(app), admins: (db.prepare("SELECT email FROM app_roles WHERE app = ? AND role = 'admin' ORDER BY email").all(app) as { email: string }[]).map((r) => r.email) }));
    },

    /**
     * One item into the app's intake from the gate (identity verified there; the role is re-resolved here). Feedback is
     * coalesced: one open item per app, its count bumped, so its owning agent wakes once per item it closes. An ask or action
     * goes to the app's owning agent before it is answered here; one it couldn't be handed to is closed as declined (never
 * deleted: its line may have reached the thread).
     */
    async request(app: string, email: string, r: { kind: RequestKind; text?: string; context?: string; action?: string; inputs?: unknown }): Promise<{ id: string; status: "open" }> {
      const who = asEmail(email);
      const role = effectiveRole(app, who);
      if (role === "blocked") throw new AccessError(403, "this app isn't shared with you");
      // Every new ask, action or access request counts against the sender's hourly rate and the app's open-item cap.
      const admit = () => {
        const key = `${app}|${who}`;
        const t = Date.now();
        const times = (recent.get(key) ?? []).filter((x) => t - x < 3_600_000);
        if (times.length >= RATE.perHour) throw new AccessError(429, "too many requests: try again later");
        if (openCount(app) >= RATE.openCap) throw new AccessError(429, "the app's agent has a backlog: try again later");
        recent.set(key, [...times, t]);
      };
      if (r.kind === "feedback") {
        log.info({ app, email: who }, "app feedback notice"); // who sent it, for abuse
        // An item its agent has already listed (context `read`) takes no more: what comes after its read opens a new one, with a new wake.
        const cur = db.prepare("SELECT id, text FROM app_requests WHERE app = ? AND kind = 'feedback' AND status = 'open' AND context IS NULL").get(app) as { id: string; text: string } | undefined;
        if (cur) {
          db.prepare("UPDATE app_requests SET text = ? WHERE id = ?").run(String(Math.min((Number(cur.text) || 1) + 1, 1000)), cur.id);
          d.requested?.(app, `${cur.id}:${crypto.randomUUID()}`, "feedback"); // each signal its own event: its routine wakes whether or not its agent lists the item
          return { id: cur.id, status: "open" };
        }
        // No rate or cap here: at most one unread item per app exists, and a refused signal would be a lost wake.
        const id = insertRequest(app, who, role, "feedback", "1", null);
        d.requested?.(app, `${id}:${crypto.randomUUID()}`, "feedback");
        return { id, status: "open" };
      }
      if ((r.kind === "ask" || r.kind === "action") && !d.askable?.(app)) throw new AccessError(409, "this app has no agent to answer in it");
      const act = r.kind === "action" ? await actionInputs(app, String(r.action ?? ""), r.inputs) : undefined;
      admit();
      const text = act ? String(r.action) : String(r.text ?? "");
      const id = insertRequest(app, who, role, r.kind, text, act ? JSON.stringify(act.inputs) : (r.context ?? null));
      if (r.kind === "access") d.requested?.(app, id, "access");
      else {
        try {
          await d.asked!({ app, id, viewer: viewerOf(app, who), email: who, role, kind: r.kind, text, ...(act ? { action: { name: text, ...act } } : {}) });
        } catch (err) {
          // Kept, closed: its line may have reached the thread anyway, and a later reply names it among the asks it read.
          db.prepare("UPDATE app_requests SET status = 'declined', reply = ? WHERE id = ? AND status = 'open'").run("The app's agent couldn't be reached: ask again.", id);
          log.warn({ app, err: String((err as Error).message ?? err).slice(0, 200) }, "an ask couldn't reach the app's agent");
          throw new AccessError(503, "the app's agent can't be reached right now: try again");
        }
      }
      return { id, status: "open" };
    },

    /** The owner's own words (checked by the caller) as a request on an app, for its agent. */
    ownerRequest(app: string, ownerEmail: string, text: string): { id: string; status: "open" } {
      appOf(app);
      const id = insertRequest(app, asEmail(ownerEmail), "admin", "access", text, "from the owner, through Aiden");
      d.requested?.(app, id, "access");
      return { id, status: "open" };
    },

    /** The visitor's own requests on an app, newest first. */
    mine(app: string, email: string) {
      appOf(app);
      return db.prepare("SELECT id, kind, text, at, status, reply FROM app_requests WHERE app = ? AND email = ? AND kind != 'feedback' ORDER BY at DESC, rowid DESC LIMIT 50").all(app, asEmail(email)) as { id: string; kind: RequestKind; text: string; at: string; status: RequestStatus; reply: string | null }[];
    },

    /** One of the visitor's own requests, by id (the app reads its viewer's reply here); anyone else's is no such request. */
    one(app: string, email: string, id: string) {
      appOf(app);
      const r = REQUEST_ID.test(id) ? db.prepare("SELECT id, kind, status, reply, at FROM app_requests WHERE id = ? AND app = ? AND email = ?").get(id, app, asEmail(email)) : undefined;
      if (!r) throw new AccessError(404, "no such request");
      return r as { id: string; kind: RequestKind; status: RequestStatus; reply: string | null; at: string };
    },

    /** The app's open access and feedback items, oldest first, for its maintaining agent (asks and actions are its lane's). */
    open(app: string, kinds: ("access" | "feedback")[] = ["access", "feedback"]) {
      appOf(app);
      const rows = db.prepare(`SELECT id, kind, email, role, text, context, at FROM app_requests WHERE app = ? AND status = 'open' AND kind IN (${kinds.map(() => "?").join(", ")}) ORDER BY at, rowid LIMIT 50`).all(app, ...kinds) as { id: string; kind: RequestKind; email: string; role: string; text: string; context: string | null; at: string }[];
      // The feedback items its agent now has in hand: a signal after this opens a new item (and wake) instead of joining them.
      for (const r of rows) if (r.kind === "feedback") db.prepare("UPDATE app_requests SET context = 'read' WHERE id = ?").run(r.id);
      return rows;
    },

    /** The agent's answer to an access or feedback item: a status and one line the requester sees. */
    reply(app: string, id: string, status: Exclude<RequestStatus, "open">, reply: string, kinds: ("access" | "feedback")[] = ["access", "feedback"]): { ok: true } {
      const line = clean(reply).slice(0, 300);
      if (!db.prepare(`UPDATE app_requests SET status = ?, reply = ? WHERE id = ? AND app = ? AND status = 'open' AND kind IN (${kinds.map(() => "?").join(", ")})`).run(status, line, id, app, ...kinds).changes) {
        const exists = db.prepare("SELECT 1 FROM app_requests WHERE id = ? AND app = ?").get(id, app);
        throw new AccessError(exists ? 409 : 404, exists ? `request ${id} is already answered, or isn't yours to answer (an ask is its agent's chat's, feedback its owning agent's)` : `no request ${id} on ${app}`);
      }
      return { ok: true };
    },

    /**
     * Every viewer thread with an open ask or action, with those asks' ids: what the owning agents' fast lanes answer. An ask a
     * day old with no answer is closed as unanswered (its thread's history no longer reaches it), so the viewer knows to ask again.
     */
    threads(): { app: string; viewer: string; open: string[] }[] {
      db.prepare("UPDATE app_requests SET status = 'declined', reply = 'No answer came in time: ask again.' WHERE status = 'open' AND kind IN ('ask', 'action') AND at < ?").run(new Date(Date.now() - ASK_TTL_MS).toISOString());
      const out = new Map<string, { app: string; viewer: string; open: string[] }>();
      for (const r of db.prepare("SELECT id, app, email FROM app_requests WHERE status = 'open' AND kind IN ('ask', 'action') ORDER BY rowid").all() as { id: string; app: string; email: string }[]) {
        const viewer = viewerOf(r.app, r.email);
        const t = out.get(`${r.app}|${viewer}`) ?? out.set(`${r.app}|${viewer}`, { app: r.app, viewer, open: [] }).get(`${r.app}|${viewer}`)!;
        t.open.push(r.id);
      }
      return [...out.values()];
    },

    /**
     * The owning agent's lane answered a viewer's thread: the asks its turn read are answered with this reply. Only requests
     * of that thread are accepted.
     */
    answer(app: string, viewer: string, requests: string[], reply: string): { answered: number } {
      let n = 0;
      for (const request of requests) {
        const r = REQUEST_ID.test(request) ? (db.prepare("SELECT email, kind FROM app_requests WHERE id = ? AND app = ?").get(request, app) as { email: string; kind: string } | undefined) : undefined;
        if (!r || (r.kind !== "ask" && r.kind !== "action") || viewerOf(app, r.email) !== viewer) throw new AccessError(404, `no ask ${request} in this thread`);
      }
      for (const request of requests) n += Number(db.prepare("UPDATE app_requests SET status = 'answered', reply = ? WHERE id = ? AND status = 'open'").run(reply.trim().slice(0, 8000), request).changes);
      return { answered: n };
    },
  };
}

/**
 * The owner's words relayed as a request (Aiden's app_request_from_owner) must name the app they're for, by its name or its
 * host, so his words about one app can't be filed against another. Throws with what to ask him.
 */
export function assertNamesApp(words: string, app: string, host: string): void {
  const named = (s: string) => new RegExp(`(^|[^a-z0-9.-])${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z0-9-])`, "i").test(words);
  // A door app has no host (""), so only its name counts.
  if (!named(app) && !(host && named(host))) throw new AccessError(403, `refused: the owner's words don't name ${app}; ask them to say which app (e.g. "${app}: make ann@example.com an editor")`);
}
