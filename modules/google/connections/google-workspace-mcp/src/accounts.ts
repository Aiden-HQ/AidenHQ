import { readFileSync } from "node:fs";
import { needsOwner } from "./aidenhq-sdk/needs.js";
import { type AuthStatus, FREEBUSY, GoogleAuthError, GoogleClient, type StoredCredentials, WRITE_SCOPE } from "./google.js";
import { blocksOf, checkTimes, DEFAULT_HOURS, DEFAULT_STRETCH, DEFAULT_STRETCH_HOURS, HISTORY_DAYS, hhmm, inferHours, locationsOf, minutes, type AttendeeFreebusy, type AttendeeStatus, findTimes, type FindTimesArgs, type FoundTimes, LOOKBACK_MS, type LocationDay, type PersonInput, type PersonView, windowOf } from "./find-times.js";
import type { DocsOp, SheetsOp, SlidesOp } from "./docs-writes.js";
import { type DriveSearch, type EventInput, type MailInput, type NormalizedEvent, type SendUpdates, Workspace, type Attendee } from "./workspace.js";
import { apiNotEnabled, enableRedo, type Redo } from "./google-errors.js";
import { validZone } from "./zones.js";
import { mailKey, ReachState, SendLedger } from "./reach.js";
import { type Cursor, INBOX_BUDGET_MS, startOf } from "./inbox.js";

/**
 * Credentials file, multi-account:
 *   { client_id, client_secret, primary: "me@work.com",
 *     accounts: { "me@work.com": { refresh_token, scopes, client_id?, client_secret? }, … } }
 * The legacy single-account shape { client_id, client_secret, refresh_token } is accepted too.
 */
export interface CredentialsFile {
  client_id?: string;
  client_secret?: string;
  refresh_token?: string;
  primary?: string;
  accounts?: Record<string, Partial<StoredCredentials>>;
}

const fileText = (path: string | undefined) => {
  try {
    return path ? readFileSync(path, "utf8").trim() : "";
  } catch {
    return "";
  }
};

/**
 * The credentials file, with the client the owner pasted on the board (the google_client_id and google_client_secret
 * secrets) over the one in the file. With those empty, the file's own client stands: instances set up before the guided flow.
 * `forWrite` returns the file as stored, so the pasted secret is never copied into it.
 */
export function readCredentials(path: string, forWrite = false): CredentialsFile {
  let raw: CredentialsFile = {};
  try {
    raw = JSON.parse(readFileSync(path, "utf8")) as CredentialsFile;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const id = fileText(process.env.GOOGLE_CLIENT_ID_FILE);
  if (forWrite || !id) return raw;
  // A sign-in made now stamps its account with the client it used (Reconnect.finish), so a client pasted later leaves it alone.
  return { ...raw, client_id: id, client_secret: fileText(process.env.GOOGLE_CLIENT_SECRET_FILE) || undefined };
}

/** The scope that lets an account's inbox be read (gmail.modify, the current consent, covers it too). */
const GMAIL_READ = "gmail.readonly";

/** What each scope lets the owner's agents do, for the reconnect message. */
const SCOPE_WORDS: Record<string, string> = {
  [WRITE_SCOPE.gmail]: "Gmail drafts, sends and labels",
  [WRITE_SCOPE.files]: "creating Google Docs",
  [WRITE_SCOPE.calendar]: "calendar changes",
  [GMAIL_READ]: "reading Gmail",
  [WRITE_SCOPE.docs]: "writing Google Docs",
  [WRITE_SCOPE.sheets]: "writing Google Sheets",
  [WRITE_SCOPE.slides]: "writing Google Slides",
};

/** The account's sign-in lacks the scope a write (or the inbox feed's read) needs (connected before Google writes, or unticked at consent): a reconnect grants it. */
export class ScopeMissing extends Error {
  constructor(readonly scope: string, readonly account: string) {
    super(`Google (${account}) hasn't allowed ${SCOPE_WORDS[scope] ?? scope} yet: the owner reconnects Google once to grant it`);
  }
}

/** No account connected yet: Google isn't set up, which differs from a credentials file that won't load. */
export class NoGoogleAccounts extends GoogleAuthError {}

/**
 * The /healthz answer. Without an account, `state: "missing"` (not set up yet), which the apply's live agent check notes
 * rather than fails; any other load error is a plain failure.
 */
export function healthBody(ready: boolean, err?: unknown): { ok: boolean; state?: "missing"; detail?: string } {
  if (ready) return { ok: true };
  return { ok: false, ...(err instanceof NoGoogleAccounts ? { state: "missing" as const } : {}), detail: err instanceof Error ? err.message : undefined };
}

/**
 * A tool's failure as the agent's MCP client gets it: what only the owner can fix (no account, a sign-in Google refused) is the
 * needs_owner answer (needs.ts), which the kernel routes; anything else is a plain error. `loaded`: false when no accounts could be
 * loaded at all (`err` is why).
 */
export function toolFailure(err: unknown, loaded = true, account?: string): { isError: true; content: { type: "text"; text: string }[] } {
  const msg = err instanceof Error ? err.message.slice(0, 300) : "";
  const who = (err instanceof GoogleAuthError ? err.account : undefined) ?? account;
  if (!loaded || err instanceof NoGoogleAccounts) return needsOwner({ cause: "not_connected", detail: `Google isn't connected${msg ? `: ${msg}` : ""}`, ...(who ? { account: who } : {}) });
  if (err instanceof ScopeMissing) return needsOwner({ cause: "scope", scope: err.scope, detail: err.message, account: err.account });
  if (err instanceof GoogleAuthError && err.expired) return needsOwner({ cause: "expired", detail: `Google's sign-in stopped working: ${msg}`, ...(who ? { account: who } : {}) });
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: "google_api_error", detail: msg }) }] };
}

/**
 * The account a successful answer names (needs.ts SIGNED_IN): the result's own (a read that found its data in another
 * account), else the call's. A sweep: the `served` accounts on the rows (or on a wrapper's `messages`) decide —
 * undefined when every account of several answered (the whole connection is proved), the one that did, null for a mix or
 * none, so a failed account's sign-in never clears behind a working one's.
 */
export function servedBy(account: string | undefined, result: unknown, all?: number): string | null | undefined {
  const r = (result && typeof result === "object" ? result : {}) as { account?: unknown; served?: unknown; messages?: { served?: unknown } };
  if (all !== undefined) {
    const s = r.served ?? r.messages?.served;
    const served = Array.isArray(s) ? (s as string[]) : [];
    return served.length === all && all > 1 ? undefined : served.length === 1 ? served[0] : null;
  }
  // A single read is tagged by firstThat, a list's rows (or the list) by the account that made it.
  const own = Array.isArray(r) ? (r[0] as { account?: unknown } | undefined)?.account : r.account;
  return typeof own === "string" && own ? own : account;
}

export type Check = { ok: true; detail: string } | { ok: false; message: string; fix?: string; redo?: Redo };

/** What the connection check reads: the three products the board promises. */
interface Readable {
  listEvents(start: string, end: string, query?: string, max?: number): Promise<unknown>;
  gmailSearch(query: string, max?: number): Promise<unknown>;
  recentFiles(since: string, max?: number): Promise<unknown>;
}

/** The board's Test: one live read each of Calendar, Gmail and Drive on the primary account, answered in words, each reported. */
export async function checkGoogle(ws: Readable | undefined, err?: unknown, clientId?: string): Promise<Check> {
  if (!ws) return { ok: false, message: err instanceof NoGoogleAccounts ? "No Google account is connected." : "Google isn't available.", ...(err instanceof NoGoogleAccounts ? { fix: "Connect" } : {}) };
  const now = Date.now();
  const reads: Record<string, () => Promise<unknown>> = {
    Calendar: () => ws.listEvents(new Date(now).toISOString(), new Date(now + 3_600_000).toISOString(), undefined, 1), // timeMax must exceed timeMin
    Gmail: () => ws.gmailSearch("in:inbox", 1),
    Drive: () => ws.recentFiles(new Date(now - 86_400_000).toISOString(), 1),
  };
  const results = await Promise.all(Object.entries(reads).map(async ([name, read]) => read().then(() => ({ name }), (e: unknown) => ({ name, e }))));
  const failed = results.flatMap((r) => ("e" in r ? [{ name: r.name, e: r.e as Error }] : []));
  if (!failed.length) return { ok: true, detail: "Calendar, Gmail and Drive answered." };
  const said = failed.map((f) => `${f.name} didn't answer: ${f.e.message.slice(0, 160)}`).join(" ");
  const answered = results.filter((r) => !("e" in r)).map((r) => r.name);
  const message = `${answered.length ? `${answered.join(" and ")} answered. ` : ""}${said}`;
  // A disabled API answers 403, which the client wraps in a GoogleAuthError (google.ts): the API being off is read first, or the
  // owner is told to reconnect for a sign-in that is fine.
  if (failed.some((f) => apiNotEnabled(f.e.message))) return { ok: false, message, redo: enableRedo(clientId) };
  if (failed.some((f) => f.e instanceof GoogleAuthError)) return { ok: false, message: "Google no longer accepts the sign-in.", fix: "Reconnect" };
  return { ok: false, message };
}

export function loadAccounts(path: string): { primary: string; accounts: Map<string, StoredCredentials> } {
  const raw = readCredentials(path);
  const accounts = new Map<string, StoredCredentials>();
  for (const [email, a] of Object.entries(raw.accounts ?? {})) {
    const client_id = a.client_id ?? raw.client_id;
    if (!client_id || !a.refresh_token) continue;
    accounts.set(email, { client_id, client_secret: a.client_id ? a.client_secret : raw.client_secret, refresh_token: a.refresh_token, scopes: a.scopes });
  }
  if (!accounts.size && raw.client_id && raw.refresh_token) {
    accounts.set("default", { client_id: raw.client_id, client_secret: raw.client_secret, refresh_token: raw.refresh_token });
  }
  if (!accounts.size) throw new NoGoogleAccounts(`no Google accounts in ${path} (run scripts/google-auth.sh)`);
  const primary = raw.primary && accounts.has(raw.primary) ? raw.primary : [...accounts.keys()][0]!;
  return { primary, accounts };
}

/** Gmail web link that opens in the right account (`u/0` is whichever account signed in first). */
export function gmailLink(threadId: string, account: string): string {
  const user = account.includes("@") ? encodeURIComponent(account) : "0";
  return `https://mail.google.com/mail/u/${user}/#all/${encodeURIComponent(threadId)}`;
}

/** What drive_search_files takes, as the tool passes it (the schema in main.ts checks the parts). */
export interface DriveSearchArgs {
  query?: string;
  q?: string;
  modified_after?: string;
  parent_id?: string;
  max_results: number;
  page_token?: string;
  account?: string;
}

/**
 * drive_search_files' and drive_list_recent_files' page token: this tool's own, so it resumes the right account of a
 * sweep. `{ account, index, token?, skip?, pending? }`: `token` continues a page on that account, `skip` drops the rows
 * already returned from it (a reply cut by its size budget, mid-page), and `pending` means account `index` itself has
 * sent nothing yet — the cut came at the boundary before its first row, so the next call must start at it, not after it.
 * A token with none of the three resumes the account after `index`. `incomplete` carries Drive's own "this all-drives
 * search could not reach every shared drive" across a page boundary, and `failed` an account whose read errored, so no
 * later reply can call the sweep complete.
 */
function encodePageToken(t: { account?: string; index: number; token?: string; skip?: number; pending?: boolean; incomplete?: boolean; failed?: boolean }): string {
  return `v1.${Buffer.from(JSON.stringify(t), "utf8").toString("base64url")}`;
}

function decodePageToken(pageToken: string): { account?: string; index: number; token?: string; skip: number; pending: boolean; incomplete: boolean; failed: boolean } {
  const [version, body] = pageToken.split(".", 2);
  if (version !== "v1" || !body) throw new Error("page_token is not one this tool issued (pass back next_page_token unchanged)");
  try {
    const t = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { account?: unknown; index?: unknown; token?: unknown; skip?: unknown; pending?: unknown; incomplete?: unknown; failed?: unknown };
    const index = typeof t.index === "number" ? t.index : -1;
    if (typeof t.account !== "string" && index < 0) throw new Error("empty token");
    return {
      ...(typeof t.account === "string" ? { account: t.account } : {}),
      index,
      ...(typeof t.token === "string" ? { token: t.token } : {}),
      skip: typeof t.skip === "number" && t.skip >= 0 ? t.skip : 0,
      pending: t.pending === true,
      incomplete: t.incomplete === true,
      failed: t.failed === true,
    };
  } catch {
    throw new Error("page_token is not one this tool issued (pass back next_page_token unchanged)");
  }
}

/** The reply's own size limit (modules/AGENTS.md: under about 8,000 characters, paged by a cursor). */
const DRIVE_REPLY_BUDGET = 7600;

/** What an empty reply's own keys, a full-size token, its account list and the MCP envelope cost; the rows get the rest. */
function envelopeChars(accounts: number): number {
  const token = `v1.${"x".repeat(400)}`; // the schema's page_token cap is 2,048, far above any token this tool issues
  return JSON.stringify({ files: [], next_page_token: token, truncated: true, incomplete_search: true, served: Array.from({ length: accounts }, (_, i) => `someone-reasonably-long@example.com${i}`) }, null, 2).length;
}

/**
 * One row as the production MCP handler serializes the reply (`JSON.stringify(result, null, 2)` in main.ts): a row inside
 * the `files` array sits four spaces deep, so its nested lines gain four spaces over a standalone stringify, plus the
 * separator before the next element.
 */
function prettyRowChars(row: unknown): number {
  const pretty = JSON.stringify(row, null, 2);
  return pretty.length + 4 * pretty.split("\n").length + 2;
}

const notFound = (err: unknown) => /\b(404|403)\b|not found|notFound|insufficient/i.test(String(err));

/**
 * One facade over several Google accounts.
 * Calendar and meeting documents: the primary account (where meetings live) unless `account` is given.
 * Gmail and Drive search: all accounts, each result tagged with its account.
 * Reading a thread/file/doc: the given account, else each account in turn until one has it.
 */
export class MultiWorkspace {
  readonly primary: string;
  private readonly ws = new Map<string, Workspace>();
  private readonly clients = new Map<string, GoogleClient>();
  /** Each account's granted scopes, as stored at its sign-in. */
  private readonly scopes = new Map<string, string[]>();
  private readonly clientIds = new Map<string, string>();

  constructor(path: string, calendarId = "primary", fetchImpl: typeof fetch = fetch, private readonly reach: { claims: (account: string) => Promise<readonly { address: string; from: number }[]>; ledger: SendLedger } = { claims: async () => [], ledger: new SendLedger(new ReachState()) }) {
    const { primary, accounts } = loadAccounts(path);
    this.primary = primary;
    for (const [email, creds] of accounts) {
      const client = new GoogleClient(creds, fetchImpl);
      this.clients.set(email, client);
      this.scopes.set(email, creds.scopes ?? []);
      this.clientIds.set(email, creds.client_id);
      this.ws.set(email, new Workspace(client, calendarId, () => this.reach.claims(email)));
    }
  }

  /** Hours inferred from an attendee's past busy time (find-times.ts inferHours), kept 7 days in memory; null: use the defaults. */
  private readonly inferred = new Map<string, { at: number; hours: [string, string] | null }>();

  accounts(): string[] {
    return [...this.ws.keys()];
  }

  /**
   * Each account's sign-in, as of its last token refresh. `missing`: the scopes its sign-in lacks (connected before Google writes or
   * free/busy): reads work, and the board asks for one reconnect.
   */
  authStatus(): (AuthStatus & { email: string; primary: boolean; missing?: string[] })[] {
    return [...this.clients].map(([email, c]) => {
      const missing = [...Object.values(WRITE_SCOPE), FREEBUSY].filter((s) => !this.granted(email, s) && !(s === FREEBUSY && this.granted(email, "calendar.freebusy")));
      return { email, primary: email === this.primary, ...c.authStatus(), ...(missing.length ? { missing } : {}) };
    });
  }

  private granted(account: string, scope: string): boolean {
    return (this.scopes.get(account) ?? []).includes(`https://www.googleapis.com/auth/${scope}`);
  }

  /** Refreshes every account's token now (see GoogleClient.checkAuth). */
  async checkAuth() {
    await Promise.all([...this.clients.values()].map((c) => c.checkAuth()));
    return this.authStatus();
  }

  /** One account's workspace (its Gmail, for reach.ts); undefined when it isn't connected. */
  workspace(account: string): Workspace | undefined {
    return this.ws.get(account);
  }

  /** The primary account's own workspace and OAuth client, for the board's Test (the multi-account reads turn API failures into rows). */
  primaryProbe(): { ws: Workspace; clientId: string } {
    return { ws: this.one()[1], clientId: this.clientIds.get(this.primary)! };
  }

  private one(account?: string): [string, Workspace] {
    const name = account ?? this.primary;
    const w = this.ws.get(name);
    if (!w) throw new Error(`unknown account ${name} (known: ${this.accounts().join(", ")})`);
    return [name, w];
  }

  /** Runs one account's call, naming the account on a refused sign-in so the need knows whose it is. */
  private async in(name: string, fn: (w: Workspace) => Promise<unknown>): Promise<unknown> {
    try {
      return await fn(this.ws.get(name)!);
    } catch (err) {
      if (err instanceof GoogleAuthError && err.account === undefined) err.account = name;
      throw err;
    }
  }

  private order(account?: string): [string, Workspace][] {
    if (account) return [this.one(account)];
    return [this.one(), ...[...this.ws].filter(([n]) => n !== this.primary)];
  }

  private async firstThat<T>(account: string | undefined, fn: (w: Workspace) => Promise<T>): Promise<T & { account: string }> {
    let last: unknown;
    for (const [name, w] of this.order(account)) {
      try {
        return { ...((await this.in(name, fn)) as T), account: name };
      } catch (err) {
        if (!notFound(err)) throw err;
        last = err;
      }
    }
    throw last ?? new Error("not found in any account");
  }

  async listEvents(start: string, end: string, query?: string, max = 100, account?: string): Promise<(NormalizedEvent & { account: string })[]> {
    const [name, w] = this.one(account);
    return ((await this.in(name, (x) => x.listEvents(start, end, query, max))) as NormalizedEvent[]).map((e) => ({ ...e, account: name }));
  }

  async getEvent(id: string, account?: string) {
    return this.firstThat(account, (w) => w.getEvent(id));
  }

  /**
   * How each invited person can be read, for find_times, free_busy and check_times: their calendar's busy time over `win` (the
   * optional free/busy scope; the owner's own calendar is read from events instead), their zone and hours. A person whose
   * calendar we can't read (an external one, a missing scope, a failed call) is `not_visible`/`not_granted`, never an error.
   * Hours: given by the caller, else inferred from their last 28 days of busy time (zone known, calendar visible), else the
   * defaults; the stretch is core +/- stretch_hours, or default_stretch for the defaults.
   */
  private async personViews(name: string, emails: string[], localIn: FindTimesArgs["attendees_local"], win: [string, string], now: number, d: { default_hours?: [string, string]; default_stretch?: [string, string]; stretch_hours?: number }): Promise<PersonView[]> {
    const listed = [...new Map(emails.map((e) => [e.toLowerCase(), e])).values()];
    const isSelf = (e: string) => e.toLowerCase() === name.toLowerCase();
    const others = listed.filter((e) => !isSelf(e));
    const state = new Map<string, AttendeeFreebusy>(listed.map((e) => [e, "used"]));
    const busyBy = new Map<string, { start: string; end: string }[]>();
    if (others.length && !this.granted(name, FREEBUSY) && !this.granted(name, "calendar.freebusy")) for (const e of others) state.set(e, "not_granted");
    else if (others.length) {
      try {
        const r = (await this.in(name, (w) => w.freeBusy(others, win[0], win[1]))) as Awaited<ReturnType<Workspace["freeBusy"]>>;
        for (const e of others) if (r.byEmail[e]) busyBy.set(e, r.byEmail[e]!);
        for (const e of r.hidden) state.set(e, "not_visible");
      } catch {
        for (const e of others) state.set(e, "not_visible");
      }
    }
    const local = new Map(Object.entries(localIn ?? {}).map(([e, v]) => [e.toLowerCase(), v]));
    const zoneOf = (e: string) => (validZone(local.get(e.toLowerCase())?.timezone) ? local.get(e.toLowerCase())!.timezone! : undefined);
    // Hours of a visible attendee with a zone and none given: one history call for all of them. Any failure leaves the defaults.
    const key = (e: string) => `${name}|${e.toLowerCase()}|${zoneOf(e)}`;
    const fresh = (e: string) => (this.inferred.get(key(e))?.at ?? 0) >= now - 7 * 86_400_000;
    const needing = listed.filter((e) => !isSelf(e) && state.get(e) === "used" && zoneOf(e) && !local.get(e.toLowerCase())!.hours);
    const stale = [...new Set(needing.filter((e) => !fresh(e)).map((e) => e.toLowerCase()))];
    if (stale.length) {
      try {
        const r = (await this.in(name, (w) => w.freeBusy(stale, new Date(now - HISTORY_DAYS * 86_400_000).toISOString(), new Date(now).toISOString()))) as Awaited<ReturnType<Workspace["freeBusy"]>>;
        for (const e of stale) if (r.byEmail[e]) this.inferred.set(key(e), { at: now, hours: inferHours(r.byEmail[e]!, zoneOf(e)!) });
      } catch {
        // defaults
      }
    }
    const stretchMin = Math.round((d.stretch_hours ?? DEFAULT_STRETCH_HOURS) * 60);
    const around = (c: [string, string]): [string, string] => [hhmm(Math.max(0, minutes(c[0]) - stretchMin)), hhmm(Math.min(1440, minutes(c[1]) + stretchMin))];
    return listed.map((email) => {
      const zone = zoneOf(email);
      const view: PersonView = { email, freebusy: state.get(email)!, ...(busyBy.has(email) ? { busy: busyBy.get(email)! } : {}), ...(zone ? { timezone: zone } : {}) };
      if (!zone || isSelf(email)) return view;
      const given = local.get(email.toLowerCase())!.hours;
      const inferred = !given && state.get(email) === "used" && fresh(email) ? this.inferred.get(key(email))?.hours ?? undefined : undefined;
      const core = given ?? inferred ?? d.default_hours ?? DEFAULT_HOURS;
      return { ...view, hours: { core, stretch: given || inferred ? around(core) : d.default_stretch ?? DEFAULT_STRETCH, source: given ? "given" : inferred ? "inferred" : "default" } };
    });
  }

  /** The search's view of a person (find-times.ts PersonInput), the owner excluded: they are read from events. */
  private inputOf(v: PersonView, required: boolean, name: string): PersonInput[] {
    if (v.email.toLowerCase() === name.toLowerCase()) return [];
    return [{ email: v.email, required, ...(v.busy ? { busy: v.busy } : {}), ...(v.timezone ? { zone: v.timezone } : {}), ...(v.hours ? { core: [minutes(v.hours.core[0]), minutes(v.hours.core[1])], stretch: [minutes(v.hours.stretch[0]), minutes(v.hours.stretch[1])] } : {}) } as PersonInput];
  }

  private summary(views: PersonView[]): AttendeeFreebusy {
    const all = views.map((x) => x.freebusy);
    return all.every((x) => x === "used") ? "used" : all.includes("not_granted") ? "not_granted" : "not_visible";
  }

  /** Meeting times for the owner (calendar_find_times, find-times.ts). */
  async findTimes(args: FindTimesArgs, now = Date.now()): Promise<FoundTimes> {
    const [name] = this.one(args.account);
    const [from, to] = windowOf(args);
    const horizon = to + ((args.weeks ?? 1) - 1) * 7 * 86_400_000;
    const { events, timeZone } = (await this.in(name, (w) => w.rawEvents(new Date(from - LOOKBACK_MS).toISOString(), new Date(horizon + 86_400_000).toISOString()))) as Awaited<ReturnType<Workspace["rawEvents"]>>;
    const optional = (args.optional ?? []).filter((o) => !args.required.some((r) => r.toLowerCase() === o.toLowerCase()));
    const views = await this.personViews(name, [...args.required, ...optional], args.attendees_local, [args.window_start, new Date(horizon + 86_400_000).toISOString()], now, args);
    const isOptional = (v: PersonView) => optional.some((o) => o.toLowerCase() === v.email.toLowerCase());
    const people = views.flatMap((v) => this.inputOf(v, !isOptional(v), name));
    const attendees: AttendeeStatus[] = views.map((v) => ({ email: v.email, freebusy: v.freebusy, timezone_known: !!v.timezone, ...(v.hours ? { hours: { core: v.hours.core, source: v.hours.source } } : {}), ...(isOptional(v) ? { optional: true as const } : {}) }));
    return { slots: findTimes(args, events, people, now, timeZone), attendee_freebusy: this.summary(views), attendees };
  }

  /** Busy time, hours and (if cheap) working locations for people over a window (calendar_free_busy); the owner's own calendar when listed. */
  async freeBusyView(a: { people: string[]; window_start: string; window_end: string; people_local?: FindTimesArgs["attendees_local"]; account?: string }, now = Date.now()) {
    const [name] = this.one(a.account);
    windowOf(a);
    const views = await this.personViews(name, a.people, a.people_local, [a.window_start, a.window_end], now, {});
    const self = views.find((v) => v.email.toLowerCase() === name.toLowerCase());
    let own: { events: Awaited<ReturnType<Workspace["rawEvents"]>>["events"]; timeZone: string } | undefined;
    if (self) own = (await this.in(name, (w) => w.rawEvents(new Date(Date.parse(a.window_start) - 86_400_000).toISOString(), new Date(Date.parse(a.window_end) + 86_400_000).toISOString()))) as typeof own;
    let looked = 0;
    return {
      people: await Promise.all(
        views.map(async (v) => {
          const base = { email: v.email, freebusy: v.freebusy, ...(v.timezone ? { timezone: v.timezone } : {}), ...(v.hours ? { hours: v.hours } : {}) };
          if (v === self && own) {
            const [lo, hi] = [Date.parse(a.window_start), Date.parse(a.window_end)];
            const busy = blocksOf(own.events, own.timeZone).filter((b) => b.start < hi && b.end > lo).map((b) => ({ start: new Date(Math.max(b.start, lo)).toISOString(), end: new Date(Math.min(b.end, hi)).toISOString() }));
            return { ...base, timezone: base.timezone ?? own.timeZone, busy, working_location: locationsOf(own.events, own.timeZone) };
          }
          // A colleague's working-location entries, when their calendar shares them: best effort, a few people, never an error.
          let working_location: LocationDay[] | undefined;
          if (v.freebusy === "used" && looked < 10) {
            looked++;
            working_location = await this.in(name, (w) => w.workingLocations(v.email, a.window_start, a.window_end)).then((x) => x as LocationDay[]).catch(() => undefined);
          }
          return { ...base, busy: v.busy ?? [], ...(working_location?.length ? { working_location } : {}) };
        }),
      ),
    };
  }

  /** The verifier for candidate times the caller composed (calendar_check_times): the owner's conflicts and each person's status and hours-tier. */
  async checkTimes(a: { candidates: { start: string; end: string }[]; people: string[]; people_local?: FindTimesArgs["attendees_local"]; account?: string }, now = Date.now()) {
    const [name] = this.one(a.account);
    const spans = a.candidates.map((c) => windowOf({ window_start: c.start, window_end: c.end }));
    const [lo, hi] = [Math.min(...spans.map((x) => x[0])), Math.max(...spans.map((x) => x[1]))];
    if (hi - lo > 62 * 86_400_000) throw new Error("the candidates span more than 62 days: check them in groups");
    const { events, timeZone } = (await this.in(name, (w) => w.rawEvents(new Date(lo - 86_400_000).toISOString(), new Date(hi + 86_400_000).toISOString()))) as Awaited<ReturnType<Workspace["rawEvents"]>>;
    const views = await this.personViews(name, a.people, a.people_local, [new Date(lo).toISOString(), new Date(hi).toISOString()], now, {});
    return { candidates: checkTimes(a.candidates, events, views.flatMap((v) => this.inputOf(v, true, name)), timeZone), attendee_freebusy: this.summary(views) };
  }

  /**
   * Meeting documents (transcripts, Gemini notes) modified since a time, across accounts unless one is given, each walked
   * page by page so a document behind a full page of other Drive changes is still listed; see pagedSweep for the token.
   */
  meetingDocuments(since: string, hints: string[], max = 50, pageToken?: string, account?: string) {
    return this.pagedSweep(account, pageToken, max, (w, n, token) => w.meetingDocuments(since, hints, n, token));
  }

  /** Each account's rows; `served` lists the accounts that answered (an empty answer still proves its sign-in). */
  private async all<T>(account: string | undefined, fn: (w: Workspace) => Promise<T[]>): Promise<(T & { account: string })[] & { served: string[] }> {
    const out: (T & { account: string })[] = [], served: string[] = [];
    for (const [name, w] of account ? [this.one(account)] : [...this.ws]) {
      try {
        out.push(...((await this.in(name, fn)) as T[]).map((x) => ({ ...x, account: name })));
        served.push(name);
      } catch (err) {
        out.push({ account: name, error: String((err as Error).message).slice(0, 200) } as unknown as T & { account: string });
      }
    }
    return Object.assign(out, { served });
  }

  /** Recent files across accounts, `max` rows walked page by page; see pagedSweep for the token. */
  recentFilesPaged(since: string, max = 50, pageToken?: string, account?: string) {
    return this.pagedSweep(account, pageToken, max, (w, n, token) => w.recentFilesPaged(since, n, token));
  }

  /** Drive files matching a text query, a raw `q` and/or filters, across accounts; see pagedSweep for the token. */
  searchFiles(a: DriveSearchArgs) {
    // The parts go to the workspace as a DriveSearch (not a composed string): only then is the raw q left verbatim.
    const search: DriveSearch = { text: a.query, q: a.q, modifiedAfter: a.modified_after, parentId: a.parent_id };
    if (!a.query?.trim() && !a.q?.trim() && !a.modified_after?.trim() && !a.parent_id?.trim()) throw new Error("give a text query, a raw q, or a filter (modified_after or parent_id) to search for");
    return this.pagedSweep(a.account, a.page_token, a.max_results, (w, n, token) => w.searchFiles(search, n, token));
  }

  /**
   * `max` rows over the accounts in order, each walked page by page, and never more than a reply can carry: the token
   * names the account to resume at, its Google page token, and (for a reply cut mid-page) how many of that page's rows
   * already went out, so the caller's next call continues exactly where it stopped.
   */
  private async pagedSweep<T extends object>(
    account: string | undefined,
    pageToken: string | undefined,
    max: number,
    fetch: (w: Workspace, max: number, token?: string) => Promise<{ files: T[]; nextPageToken?: string; truncated: boolean }>,
  ): Promise<{ files: (T & { account: string })[]; next_page_token?: string; truncated: boolean; served: string[]; incomplete_search?: true }> {
    const names = account ? [this.one(account)[0]] : this.accounts();
    const out: (T & { account: string })[] = [], served: string[] = [];
    let start = 0, token: string | undefined, skip = 0, incomplete = false, failed = false;
    if (pageToken) {
      const from = decodePageToken(pageToken);
      incomplete = from.incomplete;
      failed = from.failed;
      const at = from.account ? names.indexOf(from.account) : -1;
      const index = at >= 0 ? at : from.index;
      if (index >= 0 && index < names.length) {
        // `pending` covers the cut that landed just before this account's first row: nothing of it went out yet.
        const samePage = from.token !== undefined || from.skip > 0 || from.pending;
        start = samePage ? index : index + 1;
        token = from.token;
        skip = from.skip;
      }
    }
    let chars = envelopeChars(names.length);
    for (let i = start; i < names.length; i++) {
      const name = names[i]!;
      const left = max - out.length;
      // Account i has sent nothing and the cap is already met: resume at i, not after it.
      if (left <= 0) return { files: out, next_page_token: encodePageToken({ account: name, index: i, pending: true, ...(incomplete ? { incomplete } : {}), ...(failed ? { failed } : {}) }), truncated: true, served, ...(incomplete ? { incomplete_search: true } : {}) };
      let page: { files: T[]; nextPageToken?: string; truncated: boolean; incompleteSearch?: boolean };
      // The rows already sent from this page still have to be fetched and dropped, so the fetch asks for `left` new rows
      // on top of the skip: asking for `left` alone would spend the whole allowance on rows the caller already has.
      try {
        page = await this.in(name, (w) => fetch(w, left + skip, token)) as typeof page;
        served.push(name);
      } catch (err) {
        // A refused sign-in only the owner can fix answers the call (toolFailure), like every other tool.
        if (err instanceof ScopeMissing || (err instanceof GoogleAuthError && err.expired)) throw err;
        // The account's error row is kept, and `failed` rides on every later token: a sweep missing an account is never
        // reported complete, so the scan cannot advance its cursor past documents that account never returned.
        out.push({ account: name, error: String((err as Error).message).slice(0, 200) } as unknown as T & { account: string });
        failed = true;
        token = undefined;
        skip = 0;
        continue;
      }
      incomplete ||= !!page.incompleteSearch;
      let taken = 0;
      for (const row of page.files.slice(skip)) {
        const tagged = { ...row, account: name } as T & { account: string };
        const size = prettyRowChars(tagged);
        // A reply that would outgrow its budget stops here; the token resumes at this same page, past the rows already sent.
        // `page.nextPageToken` is only for the rows of that page that didn't come back: the rows still buffered here would
        // be skipped by it, so the continuation keeps this page's own token (`token`) and the count of rows already sent.
        // With nothing of this account sent yet, `pending` makes the next call start at it rather than after it.
        // One row always goes out, so a single huge row can't leave a caller with an empty reply and the same token.
        if (out.length > 0 && chars + size > DRIVE_REPLY_BUDGET) {
          const sent = skip + taken;
          return {
            files: out,
            next_page_token: encodePageToken({ account: name, index: i, ...(token ? { token } : {}), ...(sent ? { skip: sent } : { pending: true }), ...(incomplete ? { incomplete } : {}), ...(failed ? { failed } : {}) }),
            truncated: true,
            served,
            ...(incomplete ? { incomplete_search: true } : {}),
          };
        }
        out.push(tagged);
        chars += size;
        taken++;
      }
      token = undefined;
      skip = 0;
      if (page.truncated) {
        // A token means Google had more of this account; without one, only an incomplete all-drives search can truncate,
        // and there is no page to resume — the flag rides on to the next reply instead of a token that yields nothing.
        if (page.nextPageToken) return { files: out, next_page_token: encodePageToken({ account: name, index: i, token: page.nextPageToken, ...(incomplete ? { incomplete } : {}), ...(failed ? { failed } : {}) }), truncated: true, served, ...(incomplete ? { incomplete_search: true } : {}) };
        incomplete = true;
      }
      if (out.length >= max && i + 1 < names.length) return { files: out, next_page_token: encodePageToken({ account: name, index: i, ...(incomplete ? { incomplete } : {}), ...(failed ? { failed } : {}) }), truncated: true, served, ...(incomplete ? { incomplete_search: true } : {}) };
    }
    // Drive itself said an all-drives search could not reach every shared drive, or an account's read errored: the list
    // may be short with no page to ask, so it is never reported complete (a cursor must not advance on it).
    const short = incomplete || failed;
    return { files: out, truncated: short, served, ...(incomplete ? { incomplete_search: true } : {}) };
  }

  /** src_docs' sync: one account's changed files (the primary unless given). */
  changedFiles(since: string, pageToken?: string, account?: string) {
    return this.one(account)[1].changedFiles(since, pageToken);
  }

  readFile(id: string, maxChars?: number, account?: string) {
    return this.firstThat(account, (w) => w.readFile(id, maxChars));
  }

  readSheet(input: string, range?: string, maxChars?: number, account?: string) {
    return this.firstThat(account, (w) => w.readSheet(input, range, maxChars));
  }

  readDoc(input: string, tabId?: string, maxChars?: number, account?: string) {
    return this.firstThat(account, (w) => w.readDoc(input, tabId, maxChars));
  }

  async gmailSearch(query: string, max = 20, account?: string) {
    const found = await this.all(account, (w) => w.gmailSearch(query, max));
    const results = found.map((m) => (typeof m.thread_id === "string" ? { ...m, link: gmailLink(m.thread_id, m.account) } : m));
    return Object.assign(results.sort((a, b) => String((b as Record<string, unknown>).date ?? "").localeCompare(String((a as Record<string, unknown>).date ?? ""))), { served: found.served });
  }

  /**
   * One write, on exactly one account (the primary unless given): refused before any call when that account's sign-in lacks
   * `scope` (ScopeMissing, the owner's reconnect).
   */
  private write<T>(account: string | undefined, scope: string, fn: (w: Workspace) => Promise<T>): Promise<T & { account: string }> {
    const [name] = this.one(account);
    if (!this.granted(name, scope)) return Promise.reject(new ScopeMissing(scope, name));
    return this.in(name, fn).then((r) => ({ ...(r as T), account: name }));
  }

  createEvent(e: EventInput & { attendees?: Attendee[]; meet?: boolean; request_key: string; allow_conflict?: boolean }, sendUpdates: SendUpdates, account?: string) {
    return this.write(account, WRITE_SCOPE.calendar, (w) => w.createEvent(e, sendUpdates));
  }

  updateEvent(id: string, e: EventInput & { add_attendees?: Attendee[]; remove_attendees?: string[]; etag?: string; allow_conflict?: boolean }, sendUpdates: SendUpdates, account?: string) {
    return this.write(account, WRITE_SCOPE.calendar, (w) => w.updateEvent(id, e, sendUpdates));
  }

  deleteEvent(id: string, sendUpdates: SendUpdates, account?: string) {
    return this.write(account, WRITE_SCOPE.calendar, (w) => w.deleteEvent(id, sendUpdates));
  }

  respondToEvent(id: string, response: "accepted" | "declined" | "tentative", account?: string) {
    return this.write(account, WRITE_SCOPE.calendar, (w) => w.respondToEvent(id, response));
  }

  docsWrite(op: DocsOp, account?: string) {
    return this.write(account, op.op === "create" ? WRITE_SCOPE.files : WRITE_SCOPE.docs, (w) => w.docsWrite(op));
  }

  sheetsWrite(op: SheetsOp, account?: string) {
    return this.write(account, WRITE_SCOPE.sheets, (w) => w.sheetsWrite(op));
  }

  slidesWrite(op: SlidesOp, account?: string) {
    return this.write(account, WRITE_SCOPE.slides, (w) => w.slidesWrite(op));
  }

  async gmailDraft(m: MailInput, account?: string) {
    const d = await this.write(account, WRITE_SCOPE.gmail, (w) => w.gmailDraft(m));
    return { ...d, link: gmailLink(d.thread_id, d.account) };
  }

  async gmailSend(m: MailInput, account?: string) {
    // Every send leaves durable provenance (reach.ts): a retry after an unclear failure is reconciled, and the poller can tell it from the owner's own words.
    const [name] = this.one(account);
    const s = await this.write(account, WRITE_SCOPE.gmail, (w) => this.reach.ledger.run(`send:${mailKey(name, m)}`, name, { send: (token) => w.gmailSend(m, token), find: (token, since) => w.findSent(token, since) }));
    return { ...s, link: gmailLink(s.thread_id, s.account) };
  }

  gmailLabel(threadId: string, add: string[], remove: string[], account?: string) {
    return this.write(account, WRITE_SCOPE.gmail, (w) => w.gmailLabel(threadId, add, remove));
  }

  /**
   * Every account's inbox since `cursor` (inbox.ts): threads tagged with their account and link, each account's drop counts,
   * and the cursor to ack. An account that fails keeps its place (absent from the cursor) and shows its error; an expired or
   * scope-less sign-in fails the call as the owner's to fix.
   */
  async gmailInbox(cursor: Cursor, limit: number) {
    const threads: Record<string, unknown>[] = [], accounts: Record<string, unknown>[] = [], next: Cursor = {}, served: string[] = [];
    const names = this.accounts();
    // One wall-clock budget for the whole call (the kernel's tool timeout is 300 s), split evenly across the accounts still to
    // serve, so a wide window on a first account cannot starve the others and no account runs the call into the timeout. Each
    // account that runs out answers `more: true` with its cursor, and the next call continues there.
    const until = Date.now() + INBOX_BUDGET_MS;
    for (const [i, name] of names.entries()) {
      try {
        // A sign-in that records its scopes and allows no Gmail read is the owner's reconnect, not a per-account error.
        if ((this.scopes.get(name) ?? []).length && !this.granted(name, WRITE_SCOPE.gmail) && !this.granted(name, GMAIL_READ)) throw new ScopeMissing(GMAIL_READ, name);
        const share = Date.now() + Math.max(0, until - Date.now()) / (names.length - i);
        const r = await this.in(name, (w) => w.gmailInbox(name, startOf(cursor[name]), limit, share)) as Awaited<ReturnType<Workspace["gmailInbox"]>>;
        threads.push(...r.threads.map((t) => ({ account: name, ...t, link: gmailLink(String(t.thread_id), name) })));
        accounts.push({ account: name, threads: r.threads.length, dropped: r.dropped, more: r.more });
        next[name] = r.cursor;
        served.push(name);
      } catch (err) {
        // A sign-in only the owner can fix answers the call as needs_owner (toolFailure, the account named), like every other
        // tool, so the kernel tells the owner; the other accounts keep their cursors and resume after the reconnect.
        if (err instanceof ScopeMissing || (err instanceof GoogleAuthError && err.expired)) throw err;
        accounts.push({ account: name, error: String((err as Error).message).slice(0, 200) });
      }
    }
    return { threads, accounts, cursor: next, served };
  }

  async gmailThread(id: string, maxChars?: number, account?: string) {
    const t = await this.firstThat(account, (w) => w.gmailThread(id, maxChars));
    return { ...t, link: gmailLink(String(t.id ?? id), t.account) };
  }
}
