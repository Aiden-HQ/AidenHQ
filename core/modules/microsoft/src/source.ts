import { CursorInvalid, RateLimited, z, type FetchFrom, type HostApi, type HttpRequest, type HttpResponse, type Item, type Json, type Page, type ScopeDecl, type SourceDecl, type SourceEvent, type StartResult } from "@aidenhq/core-sdk";
import { createHash } from "node:crypto";

// Microsoft 365 as a source (phase 4, ported from the legacy feed): Outlook mail (Inbox and Sent Items) and OneDrive
// as event-only streams on Graph's delta queries. The cursor is Graph's own: a delta link, or while a read is running
// the link it is on. The module reads through the invoke's host `http.fetch` with the connection's credential and
// issues only GETs; the kernel owns cursors, repair and the one transaction.

export type Http = (req: HttpRequest) => Promise<HttpResponse>;
export type Deps = { now: () => Date };
// What a source call uses of its invocation: the credentialed HTTP reads.
export type Ctx = Pick<HostApi, "http">;

const GRAPH = "https://graph.microsoft.com/v1.0";
const SELECT = "id,receivedDateTime,sentDateTime,conversationId,subject,from,sender,toRecipients,ccRecipients,bccRecipients,isDraft,inferenceClassification,internetMessageHeaders,uniqueBody,webLink";
// Immutable ids keep a message's id when a rule or the owner moves it, which the event ids depend on; text bodies.
const PREFER = 'IdType="ImmutableId", outlook.body-content-type="text", outlook.timezone="UTC", odata.maxpagesize=200';
export const SEND_HEADER = "X-AidenHQ-Token";
// The delta feeds' positions: a first connect reads from `latest`; a repair lists the whole drive from its start.
const DRIVE = "/me/drive/root/delta";
const FROM_LATEST = "/me/drive/root/delta?token=latest";
const TEXT_MAX = 2000;
const FOLDERS = ["inbox", "sentitems"] as const;
type Folder = (typeof FOLDERS)[number];

const microsoftDecl: SourceDecl = { name: "microsoft", tables: [], cursor: "token", overlapMs: 10 * 60_000, historyDays: 7, everyMs: 20_000 };

// Mail is read every 20 s and needed by Intake; OneDrive every minute and only by what an app or the bulk setting asks for.
const scopes: ScopeDecl[] = [
  ...FOLDERS.map((f): ScopeDecl => ({ scope: `mail:${f}`, retire: "keep", everyMs: 20_000, requiredBy: ["intake"] })),
  { scope: "drive", retire: "keep", historyDays: 0, everyMs: 60_000 },
];

// An HTTP date starts with a day name in all three forms RFC 9110 accepts; an ISO date or other text is not one.
const HTTP_DATE = /^[A-Za-z]{3,9},? /;
/** Graph's `Retry-After` (any header case): delay seconds or an HTTP date; undefined when it sends neither. */
export function retryAfterMs(headers: Record<string, string>, now: Date): number | undefined {
  const sent = Object.entries(headers).find(([k]) => k.toLowerCase() === "retry-after")?.[1]?.trim();
  if (!sent) return undefined;
  if (/^\d+$/.test(sent)) return Number(sent) * 1000;
  const at = HTTP_DATE.test(sent) ? Date.parse(sent) : NaN;
  return Number.isNaN(at) ? undefined : Math.max(0, at - now.getTime());
}

class GraphError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly retryAfterMs: number | undefined;
  constructor(status: number, message: string, code?: string, retryAfterMs?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}
// Graph refused a saved delta link: the folder (or drive) must be read again from a known point.
const lostDelta = (e: unknown) => e instanceof GraphError && (e.status === 410 || /syncStateNotFound|resyncRequired|syncStateInvalid/i.test(e.code ?? ""));

// Graph's answers, parsed where they enter: a delta page without its `value` list is a malformed answer, never an empty page.
const str = z.string().optional();
const Addr = z.looseObject({ emailAddress: z.looseObject({ address: str, name: str }).optional() });
const DriveItem = z.looseObject({
  id: z.string(), name: str, webUrl: str, cTag: str, eTag: str, lastModifiedDateTime: str, deleted: z.unknown().optional(), folder: z.unknown().optional(),
  file: z.looseObject({ mimeType: str }).optional(), lastModifiedBy: z.looseObject({ user: z.looseObject({ email: str, displayName: str }).optional() }).optional(),
});
type DriveItem = z.infer<typeof DriveItem>;
const Message = z.looseObject({
  id: z.string(), receivedDateTime: str, sentDateTime: str, conversationId: str, subject: str, from: Addr.optional(), sender: Addr.optional(), toRecipients: z.array(Addr).optional(), ccRecipients: z.array(Addr).optional(), bccRecipients: z.array(Addr).optional(),
  isDraft: z.boolean().optional(), inferenceClassification: str, internetMessageHeaders: z.array(z.looseObject({ name: str, value: str })).optional(), uniqueBody: z.looseObject({ content: str }).optional(), webLink: str,
});
const Links = { "@odata.nextLink": str, "@odata.deltaLink": str };
const MailDelta = z.looseObject({ value: z.array(z.looseObject({ id: z.string() })), ...Links });
const DriveDelta = z.looseObject({ value: z.array(DriveItem), ...Links });
const Me = z.looseObject({ mail: z.string().nullish(), userPrincipalName: z.string().nullish() });
const Latest = z.looseObject({ "@odata.deltaLink": z.string() });

const hash = (...parts: string[]) => createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 40);
const short = (s: string | undefined, max: number) => (s && s.length <= max ? s : undefined);
const addresses = (list: z.infer<typeof Addr>[] | undefined) => (list ?? []).map((r) => String(r.emailAddress?.address ?? "").toLowerCase()).filter(Boolean);

const NO_REPLY = /^(?:.*[-_.+])?(?:no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounces?|notifications?|notify|alerts?)(?:[-_.+].*)?$/i;
// Automated mail, from its headers and sender (the same classes Gmail's source uses); undefined for a person's mail.
function automated(h: (name: string) => string | undefined, from: string): "list" | "bulk" | "auto" | "no-reply" | undefined {
  if (h("List-Unsubscribe") || h("List-Id")) return "list";
  if (/^\s*(bulk|list|junk)\b/i.test(h("Precedence") ?? "")) return "bulk";
  const auto = h("Auto-Submitted");
  if (auto && !/^\s*no\b/i.test(auto)) return "auto";
  if (NO_REPLY.test(from.split("@")[0] ?? "")) return "no-reply";
  return undefined;
}

// Mail received from `iso` on: a delta read of the folder, ids only (each message is then read whole).
const mailSince = (folder: Folder, iso: string) => `/me/mailFolders/${folder}/messages/delta?$select=id&$filter=${encodeURIComponent(`receivedDateTime ge ${iso}`)}`;
const folderOf = (scope: string): Folder => {
  const f = FOLDERS.find((x) => scope === `mail:${x}`);
  if (!f) throw new Error(`no mail scope ${scope}`);
  return f;
};

function microsoftFns(http: Http, { now }: Deps) {
  async function get<S extends z.ZodType>(schema: S, path: string): Promise<z.infer<S>> {
    const url = path.startsWith("https://") ? path : `${GRAPH}${path}`;
    const res = await http({ url, headers: { accept: "application/json", prefer: PREFER }, credential: true });
    if (res.status >= 200 && res.status < 300) {
      const parsed = schema.safeParse(JSON.parse(res.body));
      if (!parsed.success) throw new Error(`Microsoft Graph answered in an unexpected shape: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ").slice(0, 300)}`);
      return parsed.data;
    }
    let body: { error?: { message?: string; code?: string } } = {};
    try {
      body = JSON.parse(res.body);
    } catch {
      // A body that is not JSON is reported as text below.
    }
    throw new GraphError(res.status, `Microsoft Graph ${res.status}: ${String(body.error?.message ?? res.body).slice(0, 300)}`, body.error?.code, retryAfterMs(res.headers, now()));
  }

  // The mailbox's address names every event, as legacy did.
  async function accountOf(state: Record<string, Json>) {
    if (typeof state.email === "string") return { email: state.email, learned: false };
    const me = await get(Me, "/me?$select=mail,userPrincipalName");
    const email = String(me.mail || me.userPrincipalName || "").toLowerCase();
    if (!email) throw new Error("Microsoft Graph answered no address for the signed-in account");
    return { email, learned: true };
  }

  // One message as its event; undefined for a draft, a message gone meanwhile, or an agent's own send.
  async function message(email: string, id: string, folder: Folder): Promise<Item | undefined> {
    let m: z.infer<typeof Message>;
    try {
      m = await get(Message, `/me/messages/${encodeURIComponent(id)}?$select=${SELECT}`);
    } catch (err) {
      // Gone meanwhile, or refused for good: skipped, so one message never blocks the folder. Anything else is retried.
      if (err instanceof GraphError && [400, 403, 404, 410].includes(err.status)) return undefined;
      throw err;
    }
    if (m.isDraft) return undefined;
    // The folder's own time decides news: arrival in the folder (sent time for Sent Items).
    const arrived = String((folder === "sentitems" ? m.sentDateTime : m.receivedDateTime) ?? "");
    const sentAt = String(m.sentDateTime ?? arrived);
    const headers = m.internetMessageHeaders ?? [];
    const h = (name: string) => headers.find((x) => x.name?.toLowerCase() === name.toLowerCase())?.value;
    const owner = folder === "sentitems";
    if (owner && h(SEND_HEADER)) return undefined;
    const from = String(m.from?.emailAddress?.address ?? "").toLowerCase();
    // Who actually sent it: a delegate sending on the mailbox's behalf is `sender`, while `from` still names the mailbox.
    const sender = String(m.sender?.emailAddress?.address ?? from).toLowerCase();
    const to = addresses(m.toRecipients);
    const cc = addresses(m.ccRecipients);
    // Everyone the message names besides the sender: whom an owner's own mail asked.
    const parties = [...new Set([...to, ...cc, ...addresses(m.bccRecipients)])].slice(0, 200);
    const auto = owner ? undefined : automated(h, from);
    const text = String(m.uniqueBody?.content ?? "").trim();
    const thread = short(m.conversationId, 200) ?? `conv:${hash(String(m.conversationId ?? m.id))}`;
    const e: SourceEvent = {
      resource: email, id: `msg:${hash(email, m.id)}`, kind: "message", bot: false,
      // The kernel attests this flag as the owner's own words: only a Sent Items message the mailbox itself sent (a delegate's
      // send shows in the folder too, from the mailbox but with the delegate as its sender).
      ...(owner && from === email && sender === email ? { from_owner: true } : {}),
      ...(from ? { author: from } : {}),
      ...(parties.length ? { parties } : {}),
      ...(m.from?.emailAddress?.name ? { author_name: String(m.from.emailAddress.name).slice(0, 200) } : {}),
      // A clipped text says so: the reader opens the whole message with outlook_read_thread.
      ...(text ? { text: text.slice(0, TEXT_MAX), ...(text.length > TEXT_MAX ? { truncated: true } : {}) } : {}),
      thread,
      ...(short(m.webLink, 500) ? { url: m.webLink } : {}),
      data: {
        from_owner: owner, sent_at: sentAt, subject: String(m.subject ?? "").slice(0, 200),
        ...(short(m.id, 200) ? { message_id: m.id } : {}),
        ...(auto ? { automated: auto } : {}),
        ...(!owner && cc.includes(email) && !to.includes(email) ? { cc_only: true } : {}),
        ...(!owner && m.inferenceClassification === "other" ? { category: "other" } : {}),
      },
    };
    return { at: new Date(Date.parse(arrived) || now().getTime()).toISOString(), events: [e] };
  }

  // The files one delta page lists as events (a file changed twice in a page is listed once: its last listing stands).
  // A history read (`until` set) keeps the files modified inside the window and stamps each with the vendor's modification time.
  function files(email: string, items: DriveItem[], since: number, until?: number): Item[] {
    const fetched = now().toISOString();
    return [...new Map(items.filter((i) => i.id).map((i) => [i.id, i])).values()]
      .filter((i) => {
        if (!i.file || i.deleted || i.folder) return false;
        const m = Date.parse(i.lastModifiedDateTime ?? "");
        return until === undefined ? !since || m >= since : m >= since && m < until;
      })
      .map((i) => ({
        at: until === undefined ? fetched : new Date(Date.parse(i.lastModifiedDateTime ?? "")).toISOString(),
        events: [
          {
            resource: email, id: `file:${hash(email, i.id, i.eTag ?? i.cTag ?? i.lastModifiedDateTime ?? "")}`, kind: "drive_file", bot: false,
            ...(i.name ? { text: i.name.slice(0, 500) } : {}),
            ...(short(i.webUrl, 500) ? { url: i.webUrl } : {}),
            ...(i.lastModifiedBy?.user?.email ? { author: i.lastModifiedBy.user.email.toLowerCase() } : {}),
            ...(i.lastModifiedBy?.user?.displayName ? { author_name: i.lastModifiedBy.user.displayName.slice(0, 200) } : {}),
            data: { ...(short(i.id, 200) ? { file_id: i.id } : {}), ...(i.file?.mimeType ? { mime_type: i.file.mimeType.slice(0, 200) } : {}), ...(i.lastModifiedDateTime ? { modified_time: i.lastModifiedDateTime } : {}) },
          },
        ],
      }));
  }

  return {
    // OneDrive alone is a valid connection: Outlook's scopes exist only while the token can read mail (Graph answers 403 without it).
    async scopes() {
      try {
        await get(z.looseObject({}), "/me/mailFolders/inbox?$select=id");
      } catch (err) {
        if (err instanceof GraphError && err.status === 403) return scopes.filter((s) => s.scope === "drive");
        // Any other trouble proves nothing about the grant: every scope stays, and a pass that fails backs off by itself.
      }
      return scopes;
    },
    async start(_account: string, scope: string, since: Date | "now", at?: Date): Promise<StartResult> {
      if (scope === "drive") {
        // `latest` is the feed's position now: a first connect posts no history, and a gap is read back by the kernel's
        // recovery walk (a history read of the owed window).
        const r = await get(Latest, FROM_LATEST);
        return { kind: "token", token: r["@odata.deltaLink"] };
      }
      // Mail asks for messages received from `since` on (now, on a first connect): reading that link ends on a delta link.
      const delta = mailSince(folderOf(scope), (since === "now" ? (at ?? now()) : since).toISOString());
      return { kind: "token", token: delta };
    },
    async fetch(_account: string, scope: string, from: FetchFrom, mode: "live" | "history", state: Record<string, Json>): Promise<Page> {
      try {
        const { email, learned } = await accountOf(state);
        const patch = learned ? { state: { set: { email } } } : {};
        if (mode === "history") {
          // The owner's resync of an uncovered range: what changed in it, read as a plain listing (a drive's delta listing,
          // filtered to the window); the kernel writes it silently and the walk's end ignores any delta link.
          if (!("until" in from)) throw new Error("a history read names a window");
          // Mail is enumerated and classified by the folder's own time: sent time in Sent Items, received time elsewhere.
          const field = scope === "mail:sentitems" ? "sentDateTime" : "receivedDateTime";
          const filter = encodeURIComponent(`${field} ge ${from.since} and ${field} lt ${from.until}`);
          const url = from.page ?? (scope === "drive" ? "/me/drive/root/delta" : `/me/mailFolders/${folderOf(scope)}/messages?$select=id&$filter=${filter}`);
          const items: Item[] = [];
          let next: string | undefined;
          if (scope === "drive") {
            const r = await get(DriveDelta, url);
            items.push(...files(email, r.value, Date.parse(from.since), Date.parse(from.until)));
            next = r["@odata.nextLink"];
          } else {
            const r = await get(MailDelta, url);
            next = r["@odata.nextLink"];
            for (const id of new Set(r.value.map((m) => m.id))) {
              const it = await message(email, id, folderOf(scope));
              // The listing is only a hint: a message whose own time lies outside the window is not part of it.
              if (it && it.at >= new Date(from.since).toISOString() && it.at < new Date(from.until).toISOString()) items.push(it);
            }
          }
          return { items, done: next === undefined, ...(next ? { next: { kind: "token" as const, token: "history", page: next } } : {}), ...patch };
        }
        if (!("token" in from)) throw new Error("the Microsoft source reads token cursors in a live walk");
        const url = from.page ?? from.token;
        const items: Item[] = [];
        let nextLink: string | undefined;
        let link: string | undefined;
        if (scope === "drive") {
          const r = await get(DriveDelta, url);
          items.push(...files(email, r.value, 0));
          nextLink = r["@odata.nextLink"];
          link = r["@odata.deltaLink"];
        } else {
          const r = await get(MailDelta, url);
          const folder = folderOf(scope);
          for (const id of new Set(r.value.filter((m) => !("@removed" in m)).map((m) => m.id))) {
            const it = await message(email, id, folder);
            if (it) items.push(it);
          }
          nextLink = r["@odata.nextLink"];
          link = r["@odata.deltaLink"];
        }
        if (nextLink) {
          const next = { kind: "token" as const, token: from.token, page: nextLink };
          return { items, next, done: false, ...patch };
        }
        if (!link) throw new Error("Graph's delta answer had neither a next nor a delta link");
        return { items, next: { kind: "token", token: link }, done: true, ...patch };
      } catch (err) {
        if (err instanceof GraphError && (err.status === 429 || err.status === 503)) throw new RateLimited("Graph throttled the read", err.retryAfterMs);
        if (lostDelta(err)) throw new CursorInvalid("Graph dropped the delta link");
        throw err;
      }
    },
  };
}

// The source as the runner's module ops call it: each call reads through its own invocation's credentialed HTTP.
export function microsoftSource(deps: Deps) {
  const fns = (ctx: Ctx) => microsoftFns((req) => ctx.http.fetch(req), deps);
  return {
    decl: microsoftDecl,
    scopes: async (_account: string, ctx: Ctx) => fns(ctx).scopes(),
    start: (k: { account: string; scope: string; now?: Date }, since: Date | "now", ctx: Ctx) => fns(ctx).start(k.account, k.scope, since, k.now),
    fetch: (k: { account: string; scope: string }, from: FetchFrom, mode: "live" | "history", state: Record<string, Json>, ctx: Ctx) => fns(ctx).fetch(k.account, k.scope, from, mode, state),
  };
}
