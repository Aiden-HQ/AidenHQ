// Outlook mail and OneDrive as event sources for the kernel's log, read with Graph's delta queries (Graph's own change cursor, not a
// time cursor). Each pass reads every page of a folder's delta, puts the new items' events in the durable outbox (`post`), and only
// then saves the new delta link and the posted ids, so a crash re-reads the same changes and an id seen before is never posted twice.
// A first connect posts no history: mail asks for messages received from now on, the drive starts at `token=latest`.
import { createHash } from "node:crypto";
import type { Auth } from "@aidenhq/sdk/vendor/oauth";
import { GraphError, type GraphCall } from "./graph.js";
import type { State } from "./state.js";

export const SEND_HEADER = "X-AidenHQ-Token";
const FOLDERS = ["inbox", "sentitems"] as const;
const SELECT = "id,receivedDateTime,sentDateTime,conversationId,subject,from,toRecipients,ccRecipients,isDraft,inferenceClassification,internetMessageHeaders,uniqueBody,webLink";
const TEXT_MAX = 2000, OVERLAP_MS = 10 * 60_000, PAGES_MAX = 500;

export type FeedEvent = {
  connection: "microsoft_365"; resource: string; id: string; kind: "message" | "drive_file"; author?: string; author_name?: string;
  text?: string; truncated?: true; thread?: string; url?: string; bot: false; data: Record<string, string | boolean>;
};
interface DriveItem {
  id: string; name?: string; webUrl?: string; cTag?: string; eTag?: string; lastModifiedDateTime?: string; deleted?: unknown; folder?: unknown;
  file?: { mimeType?: string }; lastModifiedBy?: { user?: { email?: string; displayName?: string } };
}
type Log = { info: (o: object, msg: string) => void; warn: (o: object, msg: string) => void };

const NO_REPLY = /^(?:.*[-_.+])?(?:no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounces?|notifications?|notify|alerts?)(?:[-_.+].*)?$/i;
/** Automated mail, from its headers and sender (the same classes Gmail's feed uses); undefined for a person's mail. */
export function automated(h: (name: string) => string | undefined, from: string): "list" | "bulk" | "auto" | "no-reply" | undefined {
  if (h("List-Unsubscribe") || h("List-Id")) return "list";
  if (/^\s*(bulk|list|junk)\b/i.test(h("Precedence") ?? "")) return "bulk";
  const auto = h("Auto-Submitted");
  if (auto && !/^\s*no\b/i.test(auto)) return "auto";
  if (NO_REPLY.test(from.split("@")[0] ?? "")) return "no-reply";
  return undefined;
}

const hash = (...parts: string[]) => createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 40);
const short = (s: string | undefined, max: number) => (s && s.length <= max ? s : undefined);
const addresses = (list: unknown) => (Array.isArray(list) ? list : []).map((r: any) => String(r?.emailAddress?.address ?? "").toLowerCase()).filter(Boolean);
/** Graph refused a saved delta link: the folder (or drive) must be read again from a known point. */
const lostDelta = (e: unknown) => e instanceof GraphError && (e.status === 410 || /syncStateNotFound|resyncRequired|syncStateInvalid/i.test(e.code ?? ""));

export class Feeds {
  private readonly now: () => number;
  private busy = new Set<string>();
  constructor(private readonly o: {
    call: GraphCall; auth: Auth; state: State;
    /** Puts events in the durable outbox: they are the kernel's once it answered for them (main.ts). */
    post: (events: FeedEvent[]) => Promise<void>;
    /** States the resources the feed covers (the mailbox's address); nothing is posted until the kernel holds it. */
    scope: (resources: string[]) => Promise<boolean>;
    /** Records a gap: changes the feed may have missed (a src_meta.ingest_run gap row). */
    gap: (scope: string, why: string) => Promise<void>;
    log: Log;
    now?: () => number;
  }) { this.now = o.now ?? Date.now; }

  start(mailMs = 20_000, driveMs = 60_000) {
    const every = (name: string, ms: number, pass: () => Promise<void>) => {
      const run = () => void this.once(name, pass).catch((err) => this.o.log.warn({ err: String((err as Error).message).slice(0, 200) }, `${name} feed poll failed; retried next poll`));
      setInterval(run, ms).unref();
      run();
    };
    every("mail", mailMs, () => this.pollMail());
    every("drive", driveMs, () => this.pollDrive());
  }

  private async once(name: string, pass: () => Promise<void>) {
    if (this.busy.has(name)) return;
    this.busy.add(name);
    try { await pass(); } finally { this.busy.delete(name); }
  }

  /** The sign-in (Auth.signInCount) whose account this process has checked against /me; -1: none yet. Process-local: the count restarts at 0. */
  private checked = -1;

  /** The signed-in mailbox's address, checked once per process and after each new sign-in; a different mailbox starts the feeds over. */
  private async account(): Promise<string | undefined> {
    if (!this.o.auth.signedIn()) return undefined;
    const s = this.o.state, n = this.signIn();
    if (s.data.account && this.checked === n) return s.data.account;
    const me = await this.o.call("/me?$select=mail,userPrincipalName");
    const address = String(me?.mail || me?.userPrincipalName || "").toLowerCase();
    if (!address) throw new Error("Microsoft Graph answered no address for the signed-in account");
    if (this.signIn() !== n) return undefined; // signed in again meanwhile: the next poll checks the new one
    if (address !== s.data.account) s.reset(address);
    this.checked = n;
    return address;
  }
  private signIn = () => this.o.auth.signInCount?.() ?? 0;

  /** The account and the sign-in a pass runs for; a pass whose sign-in changed before it saves writes nothing (`same`). */
  private async ready(): Promise<{ account: string; same: () => boolean } | undefined> {
    const n = this.signIn();
    const account = await this.account();
    const same = () => this.signIn() === n && this.o.state.data.account === account;
    if (!account || !same() || !(await this.o.scope([account])) || !same()) return undefined;
    return { account, same };
  }

  /** Every page from `link` to its delta link: the items, and the link to save. */
  private async drain<T>(link: string): Promise<{ items: T[]; delta: string }> {
    const items: T[] = [];
    for (let page = 0; page < PAGES_MAX; page++) {
      const r = await this.o.call(link);
      items.push(...((r?.value ?? []) as T[]));
      if (r?.["@odata.deltaLink"]) return { items, delta: r["@odata.deltaLink"] };
      if (!r?.["@odata.nextLink"]) throw new Error("Graph's delta answer had neither a next nor a delta link");
      link = r["@odata.nextLink"];
    }
    throw new Error(`Graph's delta did not end within ${PAGES_MAX} pages`);
  }

  async pollMail(): Promise<void> {
    const run = await this.ready();
    if (!run) return;
    // Each folder on its own: a failing Inbox never holds back Sent Items.
    const failed: unknown[] = [];
    for (const folder of FOLDERS) await this.folder(run, folder).catch((err) => void failed.push(err));
    if (failed.length) throw failed[0];
    if (!run.same()) return;
    this.o.state.data.lastPoll = this.now();
    this.o.state.save();
  }

  private async folder(run: { account: string; same: () => boolean }, folder: (typeof FOLDERS)[number]) {
    const s = this.o.state.data;
    // Mail from before the folder's cutoff (its first connect) is history, never news: Graph's delta can list an old message again when its read state changes.
    const cutoff = (s.cutoff[folder] ??= new Date(this.now()).toISOString());
    const since = (iso: string) => `/me/mailFolders/${folder}/messages/delta?$select=id&$filter=${encodeURIComponent(`receivedDateTime ge ${iso}`)}`;
    let pages: { items: { id: string; "@removed"?: unknown }[]; delta: string };
    try {
      pages = await this.drain(s.delta[folder] ?? since(cutoff));
    } catch (err) {
      if (!lostDelta(err)) throw err;
      const from = new Date(Math.max(Date.parse(cutoff), (s.lastPoll ?? this.now()) - OVERLAP_MS)).toISOString();
      await this.o.gap(`mail:${folder}`, `Graph dropped the ${folder} delta link; re-read from ${from}`);
      pages = await this.drain(since(from));
    }
    const seen = new Set(s.seen);
    const fresh = [...new Set(pages.items.filter((m) => !m["@removed"] && m.id && !seen.has(m.id)).map((m) => m.id))];
    const events: FeedEvent[] = [];
    for (const id of fresh) {
      const ev = await this.message(run.account, id, folder, cutoff);
      if (ev) events.push(ev);
    }
    if (!run.same()) return;
    if (events.length) await this.o.post(events);
    s.seen.push(...fresh);
    s.delta[folder] = pages.delta;
    this.o.state.save();
  }

  /** One message as its event; undefined for a draft, a message gone meanwhile, or an agent's own send. */
  private async message(account: string, id: string, folder: (typeof FOLDERS)[number], cutoff: string): Promise<FeedEvent | undefined> {
    let m: any;
    try {
      m = await this.o.call(`/me/messages/${encodeURIComponent(id)}?$select=${SELECT}`);
    } catch (err) {
      // Gone meanwhile, or refused for good: skipped, so one message never blocks the folder. Anything else is retried next poll.
      if (err instanceof GraphError && [400, 403, 404, 410].includes(err.status)) {
        if (err.status !== 404) this.o.log.warn({ status: err.status }, "an Outlook message could not be read; skipped");
        return undefined;
      }
      throw err;
    }
    // The cutoff is by arrival in the folder; Intake orders asks and replies by when each was sent.
    const arrived = String((folder === "sentitems" ? m?.sentDateTime : m?.receivedDateTime) ?? "");
    if (m?.isDraft || !(Date.parse(arrived) >= Date.parse(cutoff))) return undefined;
    const at = String(m?.sentDateTime ?? arrived);
    const headers = (Array.isArray(m.internetMessageHeaders) ? m.internetMessageHeaders : []) as { name?: string; value?: string }[];
    const h = (name: string) => headers.find((x) => x.name?.toLowerCase() === name.toLowerCase())?.value;
    const token = h(SEND_HEADER);
    if (token && this.o.state.data.tokens.includes(token)) return undefined;
    const owner = folder === "sentitems";
    const from = String(m.from?.emailAddress?.address ?? "").toLowerCase();
    const to = addresses(m.toRecipients), cc = addresses(m.ccRecipients);
    const auto = owner ? undefined : automated(h, from);
    const text = String(m.uniqueBody?.content ?? "").trim();
    return {
      connection: "microsoft_365", resource: account, id: `msg:${hash(account, m.id)}`, kind: "message", bot: false,
      ...(from ? { author: from } : {}),
      ...(m.from?.emailAddress?.name ? { author_name: String(m.from.emailAddress.name).slice(0, 200) } : {}),
      // A clipped text says so: the reader opens the whole message with outlook_read_thread.
      ...(text ? { text: text.slice(0, TEXT_MAX), ...(text.length > TEXT_MAX ? { truncated: true as const } : {}) } : {}),
      thread: short(m.conversationId, 200) ?? `conv:${hash(String(m.conversationId ?? m.id))}`,
      ...(short(m.webLink, 500) ? { url: m.webLink } : {}),
      data: {
        from_owner: owner,
        sent_at: at,
        subject: String(m.subject ?? "").slice(0, 200),
        ...(short(m.id, 200) ? { message_id: m.id } : {}),
        ...(auto ? { automated: auto } : {}),
        ...(!owner && cc.includes(account) && !to.includes(account) ? { cc_only: true } : {}),
        ...(!owner && m.inferenceClassification === "other" ? { category: "other" } : {}),
      },
    };
  }

  async pollDrive(): Promise<void> {
    const run = await this.ready();
    if (!run) return;
    const { account } = run;
    const s = this.o.state.data;
    if (!s.delta.drive) {
      const r = await this.o.call("/me/drive/root/delta?token=latest");
      if (!run.same()) return;
      s.delta.drive = String(r?.["@odata.deltaLink"] ?? "");
      return this.o.state.save();
    }
    let pages: { items: DriveItem[]; delta: string };
    let since = 0;
    try {
      pages = await this.drain<DriveItem>(s.delta.drive);
    } catch (err) {
      if (!lostDelta(err)) throw err;
      // Graph dropped the delta link: list the whole drive again and post the files changed since shortly before the last good poll.
      since = (s.lastDrivePoll ?? this.now()) - OVERLAP_MS;
      await this.o.gap("drive", `Graph dropped the OneDrive delta link; re-listed the drive for changes since ${new Date(since).toISOString()}`);
      pages = await this.drain<DriveItem>("/me/drive/root/delta");
    }
    if (!run.same()) return;
    // An item changed twice in one round is listed twice: its last listing stands.
    const files = [...new Map(pages.items.filter((i) => i.id).map((i) => [i.id, i])).values()]
      .filter((i) => i.file && !i.deleted && !i.folder && (!since || Date.parse(i.lastModifiedDateTime ?? "") >= since));
    if (files.length) {
      await this.o.post(files.map((i) => ({
        connection: "microsoft_365", resource: account, id: `file:${hash(account, i.id, i.eTag ?? i.cTag ?? i.lastModifiedDateTime ?? "")}`, kind: "drive_file", bot: false,
        ...(i.name ? { text: i.name.slice(0, 500) } : {}),
        ...(short(i.webUrl, 500) ? { url: i.webUrl } : {}),
        ...(i.lastModifiedBy?.user?.email ? { author: i.lastModifiedBy.user.email.toLowerCase() } : {}),
        ...(i.lastModifiedBy?.user?.displayName ? { author_name: i.lastModifiedBy.user.displayName.slice(0, 200) } : {}),
        data: { ...(short(i.id, 200) ? { file_id: i.id } : {}), ...(i.file?.mimeType ? { mime_type: i.file.mimeType.slice(0, 200) } : {}), ...(i.lastModifiedDateTime ? { modified_time: i.lastModifiedDateTime } : {}) },
      })));
    }
    s.delta.drive = pages.delta;
    s.lastDrivePoll = this.now();
    this.o.state.save();
  }
}
