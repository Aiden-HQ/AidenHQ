import { CursorInvalid, NeedsAuthorization, RateLimited, readOwn, sourceGap, z, type FetchFrom, type HostApi, type Item, type Json, type Row, type ScopeDecl, type SourceDecl, type Page, type SourceEvent, type StartResult } from "@aidenhq/core-sdk";
import { createHash } from "node:crypto";
import { client, GoogleApiError, GOOGLE, GOOGLE_REQUEST_TIMEOUT_MS, gmailRoot, Profile, unlessGone, type Api, type Google } from "./client.ts";
import { drivePage, mailPage, touchedSince, wasSeeded } from "./cursor-compat.ts";
import { parseItip } from "./itip.ts";
import { b64url, GmailMessage, header } from "./mail.ts";
import { addressedTo, addressOrder, agentSend, automated, calendarPart, category, ccOnly, fromOwner, mailboxesIn, mayUse, ownWords, personOf, gmailLink, reachEvent, type Address, type GmailRef } from "./mail-map.ts";

// Google's two sources: Gmail, an event-only stream on the
// History API, and Drive, the Changes feed written to `src_docs`. Both read through the invoke's host `http.fetch` with
// the connection's credential, so the module holds none and issues only GETs. The kernel owns cursors, recovery, history
// and the one transaction; this file only maps vendor pages.

// `addresses`: the agent email addresses (the setting `google_agent_addresses`, read by the caller with `settings.read`).
// `labels`: the label names consumers act on (the points.read answer for this module's `labels` point); only those are tracked.
export type Deps = { now: () => Date; api?: Api; addresses?: (ctx: HostApi) => Promise<Address[]>; labels?: (ctx: HostApi) => Promise<string[]> };
// The agent addresses this mailbox may send as, and when each was first covered (mail from before is never handed to its agent).
type Reach = { mine: Address[]; starts: Record<string, number> };

const TEXT_MAX = 2000;
const LABELS_MAX = 10;
const FETCH_AT_ONCE = 8;
const LIST_PAGE = 100;
const HIDDEN = new Set(["DRAFT", "SPAM", "TRASH"]);
// The labels whose removal brings a message back into the mailbox (a draft that is sent is its own arrival).
const RESTORED = new Set(["SPAM", "TRASH"]);
const ICS_MAX = 200_000;
// A 403 reason that is about the one file: the account lost access to it.
const FILE_REFUSALS = new Set(["insufficientFilePermissions", "notFound", "forbiddenForNonOrganizer"]);
const FOLDER = "application/vnd.google-apps.folder";
const RELIST_EVERY_MS = 15 * 60_000;
const RELIST_WINDOW_MS = 2 * 3_600_000;
const RELIST_SEEN_MAX = 10_000;
const DRIVE_CALL_RESERVE_MS = 5_000;
const DRIVE_YIELD_MS = 60_000;

const Started = Profile.extend({ historyId: z.string() });
const Labels = z.looseObject({ labels: z.array(z.looseObject({ id: z.string(), name: z.string(), type: z.string().optional() })).optional() });
const SendAs = z.looseObject({ sendAs: z.array(z.looseObject({ sendAsEmail: z.string(), isPrimary: z.boolean().optional(), verificationStatus: z.string().optional() })).optional() });
const Ref = z.looseObject({ id: z.string(), threadId: z.string(), labelIds: z.array(z.string()).optional() });
const Moved = z.array(z.looseObject({ message: Ref, labelIds: z.array(z.string()).optional() })).optional();
const History = z.looseObject({
  history: z.array(z.looseObject({ id: z.string(), messagesAdded: z.array(z.looseObject({ message: Ref })).optional(), messagesDeleted: z.array(z.looseObject({ message: Ref })).optional(), labelsAdded: Moved, labelsRemoved: Moved })).optional(),
  nextPageToken: z.string().optional(),
  historyId: z.string().optional(),
});
const Listed = z.looseObject({ messages: z.array(z.looseObject({ id: z.string() })).optional(), nextPageToken: z.string().optional() });
const Threads = z.looseObject({ threads: z.array(z.looseObject({ id: z.string() })).optional(), nextPageToken: z.string().optional() });
const Thread = z.looseObject({ messages: z.array(z.looseObject({ id: z.string(), labelIds: z.array(z.string()).optional() })).optional() });
const Attachment = z.looseObject({ data: z.string().optional() });
const About = z.looseObject({ user: z.looseObject({ emailAddress: z.string() }) });
const StartToken = z.looseObject({ startPageToken: z.string() });
const DriveFile = z.looseObject({
  id: z.string(), name: z.string().optional(), mimeType: z.string().optional(), modifiedTime: z.string().optional(), createdTime: z.string().optional(), version: z.string().optional(), sharedWithMeTime: z.string().optional(), webViewLink: z.string().optional(),
  driveId: z.string().optional(), parents: z.array(z.string()).optional(), trashed: z.boolean().optional(),
  owners: z.array(z.looseObject({ displayName: z.string().optional(), emailAddress: z.string().optional() })).optional(), lastModifyingUser: z.looseObject({ displayName: z.string().optional(), emailAddress: z.string().optional() }).optional(),
});
type DriveFile = z.infer<typeof DriveFile>;
const Files = z.looseObject({ files: z.array(DriveFile).optional(), nextPageToken: z.string().optional(), incompleteSearch: z.boolean().optional() });
const Drives = z.looseObject({ drives: z.array(z.looseObject({ id: z.string() })).optional(), nextPageToken: z.string().optional() });
const DriveChange = z.looseObject({ fileId: z.string().optional(), removed: z.boolean().optional(), changeType: z.string().optional(), file: DriveFile.optional() });
type DriveChange = z.infer<typeof DriveChange>;
const Changes = z.looseObject({ changes: z.array(DriveChange).optional(), nextPageToken: z.string().optional(), newStartPageToken: z.string().optional() });
const DriveScanState = z.object({ page: z.string().optional(), ids: z.array(z.string()), listed: z.boolean().optional(), restarted: z.boolean().optional() });
type DriveScan = z.infer<typeof DriveScanState>;
const RelistState = z.object({ since: z.string(), page: z.string().optional(), drives: z.array(z.string()).optional(), scan: DriveScanState.optional(), seen: z.array(z.string()).optional() });
type Relist = z.infer<typeof RelistState>;
const HistoryDrivesState = z.object({ ids: z.array(z.string()), page: z.string().optional(), complete: z.boolean(), listed: z.boolean().optional(), restarted: z.boolean().optional() });
const ChangeDoneState = z.object({ page: z.string(), keys: z.array(z.string()) });
const driveScanJson = (s: DriveScan): Json => ({ ...(s.page === undefined ? {} : { page: s.page }), ids: s.ids, ...(s.listed === true ? { listed: true } : {}), ...(s.restarted === true ? { restarted: true } : {}) });
const relistJson = (r: Relist): Json => ({
  since: r.since,
  ...(r.page === undefined ? {} : { page: r.page }),
  ...(r.drives?.length ? { drives: r.drives } : {}),
  ...(r.scan === undefined ? {} : { scan: driveScanJson(r.scan) }),
  ...(r.seen?.length ? { seen: r.seen } : {}),
});
const historyDrivesJson = (r: z.infer<typeof HistoryDrivesState>): Json => ({ ids: r.ids, complete: r.complete, ...(r.page === undefined ? {} : { page: r.page }), ...(r.listed === true ? { listed: true } : {}), ...(r.restarted === true ? { restarted: true } : {}) });
const changeKey = (c: DriveChange) => [
  c.changeType ?? "", c.fileId ?? c.file?.id ?? "", c.removed === true ? "removed" : "",
  c.file?.version ?? "", c.file?.modifiedTime ?? "", c.file?.mimeType ?? "", c.file?.trashed === true ? "trashed" : "",
].join("|");

const gone = (err: unknown, status: number) => err instanceof GoogleApiError && err.status === status;
// Gmail answers 400 for a `pageToken` it does not recognise (its list calls take no other client-built input a token could be confused with).
const gmailPage = async <T>(token: string | undefined, read: () => Promise<T>): Promise<T> => {
  try {
    return await read();
  } catch (err) {
    if (token !== undefined && gone(err, 400)) throw new CursorInvalid("Gmail no longer knows the page token");
    throw err;
  }
};
const limited = (err: unknown) => err instanceof GoogleApiError && (err.status === 429 || (err.status === 403 && /rateLimitExceeded|quotaExceeded/i.test(err.message)));

// A vendor answer the kernel acts on: a rate limit (with the wait Google named), or a refusal only the owner can clear. A 401 is
// the client's own (`NeedsAuthorization` expired); a 403 that names the account's scopes or an API that is off is `forbidden`.
// Anything else throws and backs off, and only the one call that owns a cursor says it is dead.
const SIGN_IN_REASONS = new Set(["insufficientPermissions", "accessNotConfigured"]);
const forbidden = (err: unknown): err is GoogleApiError =>
  err instanceof GoogleApiError && err.status === 403 && !limited(err) && err.reasons.some((r) => SIGN_IN_REASONS.has(r)) && !err.reasons.some((r) => FILE_REFUSALS.has(r));

async function guard<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (limited(err)) throw new RateLimited("Google rate limited the read", err instanceof GoogleApiError ? err.retryAfterMs : undefined);
    if (forbidden(err)) throw new NeedsAuthorization({ cause: "forbidden", message: err.message.slice(0, 1000) });
    throw err;
  }
}

const iso = (ms: number) => new Date(ms).toISOString();
const isoSecond = (ms: number) => iso(ms).replace(/\.\d{3}Z$/, "Z");
const gmailScope: ScopeDecl = { scope: "mail", retire: "keep", requiredBy: ["intake", "aria"] };

const gmailDecl: SourceDecl = { name: "gmail", tables: [], cursor: "token", overlapMs: 120_000, historyDays: 7, everyMs: 20_000 };

// The mailbox is read every 20 seconds while it is moving and less often as it sits idle (Google offers push only through a public
// Pub/Sub endpoint, which a self-hosted install does not have). Idle is the time since a poll last found History records; the first
// mail after a long quiet waits at most the last step, and a poll that finds anything returns to 20 seconds.
const IDLE_STEPS: { afterMs: number; everyMs: number }[] = [{ afterMs: 2 * 3_600_000, everyMs: 120_000 }, { afterMs: 10 * 60_000, everyMs: 60_000 }];
export const idleEveryMs = (idleMs: number): number | undefined => IDLE_STEPS.find((s) => idleMs >= s.afterMs)?.everyMs;

type Label = { name: string; user: boolean };

// The label names the contributions to this module's `labels` point ask to be tracked.
export const labelNames = (entries: unknown): string[] =>
  z.array(z.object({ entry: z.object({ name: z.string() }) })).catch([]).parse(entries).map((e) => e.entry.name);

// The id every event names the mailbox by is its address (core account names cannot hold an `@`).
const emailOf = async (g: Google, GMAIL: string, state: Record<string, Json>) =>
  typeof state.email === "string" ? { email: state.email, learned: false } : { email: (await g.get(Profile, `${GMAIL}/profile`)).emailAddress.toLowerCase(), learned: true };

function gmailFns(g: Google, ctx: HostApi, { now, addresses, labels }: Deps) {
  const GMAIL = gmailRoot(g);

  async function labelsOf(): Promise<Map<string, Label>> {
    const r = await g.get(Labels, `${GMAIL}/labels`);
    return new Map((r.labels ?? []).map((l) => [l.id, { name: l.name, user: l.type === "user" }]));
  }
  const namesOf = (known: Map<string, Label>, ids: readonly string[] = []) => {
    const all = ids.map((id) => known.get(id) ?? { name: id, user: false });
    return [...all.filter((l) => l.user), ...all.filter((l) => !l.user)].map((l) => l.name.slice(0, 100)).slice(0, LABELS_MAX);
  };

  // The agent addresses the mailbox may send as (a lookup that fails fails the page, so mail to an address is never skipped
  // for an owner nobody could tell), each with the time it was first covered.
  async function reachOf(state: Record<string, Json>): Promise<{ reach: Reach | undefined; patch: Record<string, Json> }> {
    const list = addresses ? await addresses(ctx) : [];
    if (!list.length) return { reach: undefined, patch: {} };
    const r = await g.get(SendAs, `${GMAIL}/settings/sendAs`);
    const senders = (r.sendAs ?? []).map((a) => ({ email: a.sendAsEmail.toLowerCase(), primary: a.isPrimary === true, verified: a.isPrimary === true || a.verificationStatus === undefined || a.verificationStatus === "accepted" }));
    const mine = list.filter((a) => mayUse(senders, a.address));
    const saved = typeof state.starts === "object" && state.starts !== null && !Array.isArray(state.starts) ? state.starts : {};
    const starts: Record<string, number> = Object.fromEntries(Object.entries(saved).filter((e): e is [string, number] => typeof e[1] === "number"));
    const fresh = mine.filter((a) => starts[a.address] === undefined);
    for (const a of fresh) starts[a.address] = now().getTime();
    return { reach: { mine, starts }, patch: fresh.length ? { starts } : {} };
  }

  async function messages(ids: string[]): Promise<Map<string, GmailMessage>> {
    const out = new Map<string, GmailMessage>();
    for (let i = 0; i < ids.length; i += FETCH_AT_ONCE) {
      await Promise.all(
        ids.slice(i, i + FETCH_AT_ONCE).map(async (id) => {
          const m = await unlessGone(g.get(GmailMessage, `${GMAIL}/messages/${encodeURIComponent(id)}`, { format: "full" }));
          if (m) out.set(id, m);
        }),
      );
    }
    return out;
  }

  async function calendarReply(m: GmailMessage, sender: string): Promise<Record<string, string | boolean> | undefined> {
    const part = calendarPart(m.payload);
    if (!part || (part.body?.size ?? 0) > ICS_MAX) return undefined;
    let ics: string;
    try {
      ics = part.body?.data ? b64url(part.body.data) : b64url((await g.get(Attachment, `${GMAIL}/messages/${encodeURIComponent(m.id)}/attachments/${encodeURIComponent(part.body!.attachmentId!)}`)).data ?? "");
    } catch (err) {
      // A message deleted since it was read has no attachment: it is plain mail, and the history page stays valid.
      if (gone(err, 404)) return undefined;
      throw err;
    }
    const t = parseItip(ics.slice(0, ICS_MAX));
    if (!t || t.uid.length > 200) return undefined;
    return {
      method: t.method, uid: t.uid, ...(t.recurrence_id ? { recurrence_id: t.recurrence_id } : {}), attendee: t.attendee.slice(0, 200), ...(t.response ? { response: t.response } : {}),
      ...(t.start ? { proposed_start: t.start } : {}), ...(t.end ? { proposed_end: t.end } : {}), sender_is_attendee: sender === t.attendee,
      // A short, marker-safe key for this proposal on this occurrence (uids carry `@` and can be long): one task per proposal.
      key: createHash("sha256").update(`${t.uid}\0${t.recurrence_id ?? ""}\0${t.start ?? ""}`).digest("hex").slice(0, 24),
    };
  }

  // What one message becomes: a calendar reply or a message; nothing for a draft, spam, trash or an agent's own send.
  async function eventsFor(email: string, m: GmailMessage, known: Map<string, Label>, reach: Reach | undefined): Promise<Item[]> {
    const labels = m.labelIds ?? [];
    if (labels.some((l) => HIDDEN.has(l)) || agentSend(m)) return [];
    const ms = Number(m.internalDate ?? now().getTime());
    const at = iso(ms);
    const owner = fromOwner(m);
    // Mail to or cc an agent's address is that agent's event. Anyone else's mail to it is that event only; the owner's own sent
    // mail is also the mailbox's message (so `cc <teammate>` in it still summons), naming the agents the address already gave it to.
    // In the order the message names them (To, then Cc), so the first-named address owns the ask.
    const claimed = (reach?.mine ?? []).filter((a) => addressedTo(m, a.address) && ms >= (reach?.starts[a.address] ?? Number.POSITIVE_INFINITY)).sort((a, b) => addressOrder(m, a.address) - addressOrder(m, b.address));
    const toAgent: Item[] = claimed.flatMap((a) => {
      const e = reachEvent(m, email, a, gmailLink);
      return e ? [{ at, events: [e] }] : [];
    });
    if (claimed.length && !owner) return toAgent;
    const who = personOf(header(m, "From"));
    const subject = (header(m, "Subject") ?? "(no subject)").replace(/\s+/g, " ").slice(0, 190);
    // Every address the message names besides the sender (To, Cc, Bcc), lowercased: whom an owner's own mail asked.
    const parties = [...new Set(["To", "Cc", "Bcc"].flatMap((h) => mailboxesIn(header(m, h))))].slice(0, 200);
    const base = { resource: email, id: `${email}:${m.id}`, ...(parties.length ? { parties } : {}), author: who.address.slice(0, 200), ...(who.name ? { author_name: who.name.slice(0, 200) } : {}), bot: false, url: gmailLink(m.threadId, email), thread: m.threadId };
    if (!owner) {
      const reply = await calendarReply(m, who.address);
      if (reply) return [{ at, events: [{ ...base, kind: "calendar_reply", text: subject, data: reply }] }];
    }
    const why = automated((n) => header(m, n));
    const cat = category(labels);
    // The owner's event is their new words alone; anyone else's leads with its subject, then its own words (quoted history cut).
    const words = ownWords(m.payload);
    const text = owner ? words : `Subject: ${subject}\n\n${words}`;
    const e: SourceEvent = {
      ...base, kind: "message", text: text.slice(0, TEXT_MAX), ...(text.length > TEXT_MAX ? { truncated: true } : {}), labels: namesOf(known, labels), from_owner: owner,
      data: { cc_only: ccOnly(email, header(m, "To"), header(m, "Cc")), ...(toAgent.length ? { agent_address: claimed.map((a) => a.agent).slice(0, 20) } : {}), ...(why ? { automated: why } : {}), ...(cat ? { category: cat } : {}), ...(owner ? { from_owner: true, subject } : {}) },
    };
    return [...toAgent, { at, events: [e] }];
  }

  type Watched = { id: string; name: string };
  // The user labels consumers act on, by their ids: a name with no such label is tracked once the owner makes it.
  async function watchedOf(known: () => Promise<Map<string, Label>>): Promise<Watched[]> {
    const names = labels ? await labels(ctx) : [];
    if (!names.length) return [];
    const all = await known();
    return names.flatMap((n) => [...all].filter(([, l]) => l.user && l.name.toLowerCase() === n.toLowerCase()).map(([id, l]) => ({ id, name: l.name.slice(0, 200) })));
  }

  // The threads that hold each tracked label (a standing ask: a few threads), as the scope's state keeps them. A label with no
  // entry has never been read in full.
  const trackedOf = (state: Record<string, Json>): Map<string, Set<string>> => {
    const raw = typeof state.tracked === "object" && state.tracked !== null && !Array.isArray(state.tracked) ? state.tracked : {};
    return new Map(Object.entries(raw).flatMap(([id, v]) => (Array.isArray(v) ? [[id, new Set(v.filter((x): x is string => typeof x === "string"))] as const] : [])));
  };
  const trackedJson = (t: Map<string, Set<string>>): Json => Object.fromEntries([...t].map(([id, set]) => [id, [...set]]));

  // One thread crossing in or out of a tracked label: the event is the thread's, never a message's.
  function crossing(email: string, w: Watched, thread: string, add: boolean, rev: string): Item {
    return { at: iso(now().getTime()), events: [{ resource: email, id: `${email}:${thread}:label:${w.id}:${add ? "+" : "-"}:${rev}`, object: `${email}:${thread}`, kind: add ? "label_added" : "label_removed", labels: [w.name], bot: false, url: gmailLink(thread, email), thread, data: { label: w.name } }] };
  }

  // The labels a thread holds now: on some message that is not a draft, spam or trash. A deleted thread holds none.
  async function heldNow(thread: string): Promise<Set<string>> {
    try {
      const r = await g.get(Thread, `${GMAIL}/threads/${encodeURIComponent(thread)}`, { format: "minimal" });
      return new Set((r.messages ?? []).filter((m) => !(m.labelIds ?? []).some((l) => HIDDEN.has(l))).flatMap((m) => m.labelIds ?? []));
    } catch (err) {
      if (gone(err, 404)) return new Set();
      throw err;
    }
  }

  // One page of History from `token`; only this call's 404 means the history id is dead. A page token Gmail refuses is a dead
  // cursor too: the kernel owes the gap and recovers it by listing the window.
  async function historyPage(token: string, page: string | undefined): Promise<z.infer<typeof History>> {
    try {
      return await gmailPage(page, () => g.get(History, `${GMAIL}/history`, { startHistoryId: token, maxResults: 500, pageToken: page }));
    } catch (err) {
      if (gone(err, 404)) throw new CursorInvalid("Google no longer knows the history id");
      throw err;
    }
  }

  async function history(email: string, token: string, page: string | undefined, known: () => Promise<Map<string, Label>>, reach: Reach | undefined, watched: Watched[], tracked: Map<string, Set<string>>, synced: Set<string>): Promise<{ items: Item[]; next?: string; historyId?: string; changed: boolean; moved: boolean }> {
    const r = await historyPage(token, page);
    const live = watched.filter((w) => synced.has(w.id));
    const ids = new Set(live.map((w) => w.id));
    const held = (thread: string) => live.some((w) => tracked.get(w.id)?.has(thread));
    // The threads a record touched, each with the last such record's id: a tracked label changed, new mail that carries one, and
    // a hidden label (spam, trash) on a thread that holds one.
    const touched = new Map<string, string>();
    const arrivals: { ref: GmailRef; rec: string; restored: boolean }[] = [];
    for (const rec of r.history ?? []) {
      for (const x of rec.messagesAdded ?? []) arrivals.push({ ref: x.message, rec: rec.id, restored: false });
      for (const x of rec.messagesDeleted ?? []) if (held(x.message.threadId)) touched.set(x.message.threadId, rec.id);
      for (const [list, restored] of [[rec.labelsAdded, false], [rec.labelsRemoved, true]] as const) {
        for (const x of list ?? []) {
          const moved = x.labelIds ?? [];
          if (moved.some((l) => ids.has(l)) || (moved.some((l) => HIDDEN.has(l)) && held(x.message.threadId))) touched.set(x.message.threadId, rec.id);
          // Mail restored from spam or trash is new to the mailbox.
          if (restored && moved.some((l) => RESTORED.has(l)) && !arrivals.some((a) => a.ref.id === x.message.id && !a.restored)) arrivals.push({ ref: x.message, rec: rec.id, restored: true });
        }
      }
    }
    const got = await messages([...new Set(arrivals.map((a) => a.ref.id))]);
    const items: Item[] = [];
    for (const a of arrivals) {
      const m = got.get(a.ref.id);
      if (!m) continue;
      const mapped = await eventsFor(email, m, await known(), reach);
      // Mail restored from spam or trash is a new arrival: its own id and the time it came back.
      items.push(...(a.restored ? mapped.map((it) => ({ ...it, at: iso(now().getTime()), ...(it.events ? { events: it.events.map((e) => ({ ...e, id: `${e.id}:restored:${a.rec}` })) } : {}) })) : mapped));
      // The record's own labels can be absent: the fetched message says which tracked labels it arrived with.
      if ((m.labelIds ?? []).some((l) => ids.has(l))) touched.set(m.threadId, a.rec);
    }
    let changed = false;
    const threads = [...touched];
    for (let i = 0; i < threads.length; i += FETCH_AT_ONCE) {
      const reads = await Promise.all(threads.slice(i, i + FETCH_AT_ONCE).map(async ([t, rec]) => ({ t, rec, has: await heldNow(t) })));
      for (const { t, rec, has } of reads) {
        for (const w of live) {
          const set = tracked.get(w.id)!;
          if (has.has(w.id) === set.has(t)) continue;
          if (has.has(w.id)) set.add(t);
          else set.delete(t);
          items.push(crossing(email, w, t, has.has(w.id), rec));
          changed = true;
        }
      }
    }
    return { items, changed, moved: (r.history?.length ?? 0) > 0, ...(r.nextPageToken ? { next: r.nextPageToken } : {}), ...(r.historyId ? { historyId: r.historyId } : {}) };
  }

  // The label walk, one page of threads at a time: the threads that hold `w` at the checkpoint `rev`. With the last page in, the
  // stored set becomes what was listed and each difference is one crossing (none when `silent`: the live walk announced those
  // threads already).
  async function snapshot(email: string, w: Watched, tracked: Map<string, Set<string>>, seen: string[], token: string | undefined, rev: string, silent: false | (() => Promise<Set<string>>)): Promise<{ items: Item[]; seen: string[]; next?: string }> {
    const r = await gmailPage(token, () => g.get(Threads, `${GMAIL}/threads`, { labelIds: w.id, maxResults: 500, pageToken: token }));
    const all = [...new Set([...seen, ...(r.threads ?? []).map((t) => t.id)])];
    if (r.nextPageToken) return { items: [], seen: all, next: r.nextPageToken };
    const was = tracked.get(w.id) ?? new Set<string>();
    // A silent fill leaves out the threads History has touched since the checkpoint: the history read settles those itself.
    const pending = silent ? await silent() : new Set<string>();
    const now_ = new Set(silent ? all.filter((t) => !pending.has(t)) : all);
    const items = silent ? [] : [...now_].filter((t) => !was.has(t)).map((t) => crossing(email, w, t, true, rev)).concat([...was].filter((t) => !now_.has(t)).map((t) => crossing(email, w, t, false, rev)));
    tracked.set(w.id, now_);
    return { items, seen: all };
  }

  // One page of the mail in a history window, newest first; every page is read.
  async function listing(email: string, since: string, token: string | undefined, known: Map<string, Label>, reach: Reach | undefined, until?: string): Promise<{ items: Item[]; next?: string }> {
    const q = `after:${Math.max(0, Math.floor(Date.parse(since) / 1000))}${until === undefined ? "" : ` before:${Math.ceil(Date.parse(until) / 1000)}`} -in:drafts`;
    const r = await gmailPage(token, () => g.get(Listed, `${GMAIL}/messages`, { q, maxResults: LIST_PAGE, pageToken: token }));
    const ids = (r.messages ?? []).map((m) => m.id).reverse();
    const got = await messages(ids);
    const items: Item[] = [];
    for (const id of ids) {
      const m = got.get(id);
      if (m) items.push(...(await eventsFor(email, m, known, reach)));
    }
    return { items, ...(r.nextPageToken ? { next: r.nextPageToken } : {}) };
  }

  // The Gmail page token inside a recovery listing's cursor: `m|<token>`.
  const listToken = (page: string | undefined) => mailPage(page)?.replace(/^m\|/, "");

  // A cursor page inside a label walk: `snap|<label id>|<Gmail page token>`; the mail listing's is `m|<token>`.
  const snapRef = (page: string | undefined) => {
    if (!page?.startsWith("snap|")) return undefined;
    const [, label = "", ...rest] = page.split("|");
    return { label, token: rest.join("|") || undefined };
  };
  const SnapState = z.object({ seen: z.array(z.string()).default([]), done: z.array(z.string()).default([]) });

  return {
    async scopes() {
      return [gmailScope];
    },
    async start(_account: string, _scope: string, since: Date | "now"): Promise<StartResult> {
      return guard(async () => {
        const p = await g.get(Started, `${GMAIL}/profile`);
        // A cursor from now; what lies before it is read by the kernel's recovery walk (a history read of the owed window).
        void since;
        return { kind: "token", token: p.historyId } satisfies StartResult;
      });
    },
    async fetch(_account: string, _scope: string, from: FetchFrom, mode: "live" | "history", state: Record<string, Json>): Promise<Page> {
      return guard(async () => {
        const { email, learned } = await emailOf(g, GMAIL, state);
        const patch: Record<string, Json> = learned ? { email } : {};
        const del: string[] = [];
        const out = (page: Omit<Page, "state">): Page => ({ ...page, ...(Object.keys(patch).length || del.length ? { state: { ...(Object.keys(patch).length ? { set: patch } : {}), ...(del.length ? { del } : {}) } } : {}) });
        let names: Map<string, Label> | undefined;
        const known = async () => (names ??= await labelsOf());
        const watched = await watchedOf(known);
        const tracked = trackedOf(state);
        // The labels whose set is current. A label no longer declared leaves it (its set stays, to compare against); declared
        // again it is read in full.
        const synced = new Set(Array.isArray(state.synced) ? state.synced.filter((x): x is string => typeof x === "string") : []);
        // A deleted label's set can never be used again.
        const gone_ = names ? [...tracked.keys()].filter((id) => !names!.has(id)) : [];
        for (const id of gone_) tracked.delete(id);
        if (gone_.length) patch.tracked = trackedJson(tracked);
        const kept = [...synced].filter((id) => watched.some((w) => w.id === id));
        if (kept.length !== synced.size) {
          synced.clear();
          for (const id of kept) synced.add(id);
          patch.synced = [...synced];
        }
        const slot = "snap";
        const held = state[slot];
        const snapState = SnapState.parse(typeof held === "object" && held !== null ? held : {});
        const seeded = wasSeeded(state);
        async function walk(rev: string, w: Watched, token: string | undefined, seen: string[], done: string[], todo: Watched[]): Promise<{ next?: string; items: Item[] }> {
          const r = await snapshot(email, w, tracked, seen, token, rev, seeded && (() => touchedSince((page) => historyPage(rev, page), w.id)));
          if (r.next) {
            patch[slot] = { seen: r.seen, done };
            return { items: r.items, next: `snap|${w.id}|${r.next}` };
          }
          patch.tracked = trackedJson(tracked);
          synced.add(w.id);
          patch.synced = [...synced];
          const rest = todo.filter((x) => x.id !== w.id);
          if (rest[0]) {
            patch[slot] = { seen: [], done: [...done, w.id] };
            return { items: r.items, next: `snap|${rest[0].id}|` };
          }
          del.push(slot);
          if (seeded) del.push("seeded");
          return { items: r.items };
        }
        if (mode === "history") {
          // A recovery (or replay) of an owed window: the mail in it, every page, routed as the live walk routes it. Its end
          // leaves every watched label unsynced, so the live walk reads each label's set again before its next History read
          // (in its own order, so no live change is overwritten) and a crossing during the gap is found.
          if (!("until" in from)) throw new Error("a history read names a window");
          const { reach, patch: reachPatch } = await reachOf(state);
          Object.assign(patch, reachPatch);
          const r = await listing(email, from.since, listToken(from.page), await known(), reach, from.until);
          if (!r.next && synced.size) patch.synced = [];
          return out({ items: r.items, done: !r.next, ...(r.next ? { next: { kind: "token", token: "history", page: `m|${r.next}` } } : {}) });
        }
        if (!("token" in from)) throw new Error("the mail source reads token cursors in a live walk");
        const { reach, patch: reachPatch } = await reachOf(state);
        Object.assign(patch, reachPatch);
        const ref = snapRef(from.page);
        const first = ref ? watched.find((x) => x.id === ref.label) : from.page === undefined ? watched.find((w) => !synced.has(w.id)) : undefined;
        if (first) {
          const r = await walk(from.token, first, ref?.token, ref?.token ? snapState.seen : [], snapState.done, watched.filter((w) => !synced.has(w.id)));
          // The label walk is not the poll: the walk goes on into History from the same token, so a poll never ends having read none.
          return out({ items: r.items, next: { kind: "token", token: from.token, ...(r.next ? { page: r.next } : {}) }, done: false });
        }
        // A walk of a label no longer tracked ends here: the history read starts over from the committed token.
        const r = await history(email, from.token, ref ? undefined : from.page, known, reach, watched, tracked, synced);
        if (r.changed) patch.tracked = trackedJson(tracked);
        // Any page that found History records marks the mailbox active; where a poll ends, the time since then sets how long the scope waits
        // (the host takes the longer of this and its cadence).
        let idleEvery: number | undefined;
        if (r.moved) patch.activeAt = iso(now().getTime());
        else if (r.next === undefined) {
          const seenAt = typeof state.activeAt === "string" ? Date.parse(state.activeAt) : NaN;
          if (Number.isNaN(seenAt)) patch.activeAt = iso(now().getTime());
          else idleEvery = idleEveryMs(now().getTime() - seenAt);
        }
        return out({ ...(idleEvery === undefined ? {} : { yieldMs: idleEvery }), items: r.items, next: r.next === undefined ? { kind: "token", token: r.historyId ?? from.token } : { kind: "token", token: from.token, page: r.next }, done: r.next === undefined });
      });
    },
  };
}

// ---------------------------------------------------------------------------------------------------------- Drive

const FILE_FIELDS = "id,name,mimeType,modifiedTime,createdTime,version,webViewLink,driveId,parents,trashed,sharedWithMeTime,owners(displayName,emailAddress),lastModifyingUser(displayName,emailAddress)";

const DOC_COLS = {
  source: "text", account: "text", doc_id: "text", title: "text", mime_type: "text", url: "text", container: "text", owner_email: "text", owner_name: "text",
  last_modified_by: "text", created_at_src: "timestamptz", source_updated_at: "timestamptz", revision: "text", trashed: "boolean", listed_at: "timestamptz",
  summary: "text", summary_rev: "text", summary_model: "text", summary_prompt: "text", summarized_at: "timestamptz", summary_error: "text",
};
const COMMON = "baseline, first_seen_at, ingested_at, seq";
const SWEEP_PAGE = 100;
const INCOMPLETE_RETRY_MS = 30_000;

export const docsDecl: SourceDecl = {
  name: "docs",
  // A file's id is global: two accounts that see one revision announce it once, so events carry their own namespace.
  namespace: "event",
  tables: [{ name: "doc", key: ["source", "account", "doc_id"], cols: DOC_COLS, tracked: ["title", "revision", "trashed", "owner_email"], scope: "container", url: "url", search: ["title", "summary"], deleted: "trashed", edited: "source_updated_at", seen: "listed_at" }],
  // The rows no listing since the walk began has shown, after `$4` in id order: the walk asks Drive about each (access can end with no edit).
  reads: {
    unlisted: `SELECT doc_id FROM src_docs.doc WHERE workspace_id = $1 AND account = $2 AND trashed IS NOT TRUE AND doc_id > $4
      AND (listed_at IS NULL OR listed_at < $3::timestamptz) ORDER BY doc_id LIMIT ${SWEEP_PAGE}`,
  },
  views: [
    {
      name: "docs",
      select: `SELECT source, doc_id, title, mime_type, url, container, owner_email, owner_name, last_modified_by, created_at_src, source_updated_at, revision,
    trashed, summary, summary_rev, summary_model, summary_prompt, summarized_at, ${COMMON}, tsv, account
  FROM src_docs.doc`,
      comment:
        "Documents (source drive: the files each connected Google account can see; files modified in the last 30 days, then every change). One row per account and file: a file two accounts can see is two rows, and account says whose access the row records (trashed also means the account lost access). Metadata and the link; the summary columns are unused (the doc-summaries summaries are read with doc_summaries). Read the document live (drive_read_file / docs_read, or Glean) before quoting, claiming or acting on it. container = shared drive id, else parent folder id. baseline = from the first sync. Changes (title, revision = an edit, trashed, owner_email): src_docs.changes.",
    },
    {
      name: "changes",
      select: "SELECT seq, entity, entity_id, scope, field, old_value, new_value, url, observed_at, false AS baseline FROM src_docs.change",
      comment: "Document changes after the baseline: entity doc, entity_id source/account/doc_id, scope = container, with observed_at (Drive's own time is the doc's source_updated_at).",
    },
  ],
  cursor: "token",
  overlapMs: 0,
  historyDays: 30,
  everyMs: 60_000,
};

// One account's row for a file as Drive showed it at `seen`.
const docRow = (account: string, f: DriveFile, seen: string): Row => ({
  source: "drive", account, doc_id: f.id, title: f.name ?? null, mime_type: f.mimeType ?? null, url: f.webViewLink ?? `https://drive.google.com/open?id=${f.id}`,
  container: f.driveId ?? f.parents?.[0] ?? null, owner_email: f.owners?.[0]?.emailAddress?.toLowerCase() ?? null, owner_name: f.owners?.[0]?.displayName ?? null,
  last_modified_by: f.lastModifyingUser?.emailAddress?.toLowerCase() ?? f.lastModifyingUser?.displayName ?? null,
  created_at_src: f.createdTime ?? null, source_updated_at: f.modifiedTime ?? null, revision: f.version ?? f.modifiedTime ?? null, trashed: !!f.trashed, listed_at: seen,
});

// The event for one file revision as an account saw it. A file's id is global and the revision is the transition, so the same
// revision seen by two accounts, by the feed and by a recovery walk, is one announcement; `resource` is the first reader.
function driveEvent(email: string, f: DriveFile): SourceEvent {
  const rev = f.version ?? f.modifiedTime ?? "";
  const by = f.lastModifyingUser;
  return {
    ns: "drive", resource: email, id: f.id, kind: "drive_file", object: f.id, ...(rev ? { revision: rev } : {}),
    ...(by?.emailAddress ? { author: by.emailAddress.toLowerCase() } : {}), ...(by?.displayName ? { author_name: by.displayName } : {}),
    text: f.name ?? "", bot: false, url: f.webViewLink ?? `https://drive.google.com/open?id=${f.id}`, thread: f.id,
    data: { file_id: f.id, account: email, ...(f.mimeType ? { mime_type: f.mimeType } : {}), ...(f.modifiedTime ? { modified_time: f.modifiedTime } : {}) },
  };
}

// A listing's page cursor: `<corpus>|<Drive page token>` (corpus `user`, `shared` for what was shared with the account, or a
// shared drive's id), or `sweep|` once every corpus has been read.
const SWEEP = "sweep|";
// The corpora in the order they are read.
const USER = "user";
const SHARED = "shared";

function docsFns(g: Google, ctx: HostApi, { now }: Deps) {
  const DRIVE = `${g.api.www}/drive/v3`;
  const driveRoom = () => ctx.call.deadline() - Date.now() >= GOOGLE_REQUEST_TIMEOUT_MS + DRIVE_CALL_RESERVE_MS;
  const accountOf = async (state: Record<string, Json>) =>
    typeof state.email === "string" ? { email: state.email, learned: false } : { email: (await g.get(About, `${DRIVE}/about`, { fields: "user(emailAddress)" })).user.emailAddress.toLowerCase(), learned: true };

  // The shared drives the account belongs to, in a fixed order: the reader lists each as its own corpus, beside `user`.
  async function memberDrives(scan: DriveScan = { ids: [] }): Promise<{ ids: string[]; page?: string; complete: boolean; restarted?: boolean }> {
    let ids = [...scan.ids];
    let page = scan.page;
    let restarted = scan.restarted === true;
    for (;;) {
      if (!driveRoom()) return { ids, ...(page === undefined ? {} : { page }), complete: false, ...(restarted ? { restarted: true } : {}) };
      let r: z.infer<typeof Drives>;
      try {
        r = await g.get(Drives, `${DRIVE}/drives`, { pageSize: 100, pageToken: page, fields: "nextPageToken,drives(id)" });
      } catch (err) {
        // A page token Drive rejects (400) restarts the enumeration once per scan: ids collected under the dead token would duplicate on page one.
        if (page !== undefined && gone(err, 400) && !restarted) {
          restarted = true;
          ids = [];
          page = undefined;
          continue;
        }
        throw err;
      }
      ids.push(...(r.drives ?? []).map((d) => d.id));
      page = r.nextPageToken;
      if (page === undefined) return { ids: ids.sort(), complete: true };
    }
  }

  // What a file is as news: its row (stamped as seen now) and, unless trashed, its event. `at` is when it became news to the
  // account: its own modified time, or the time it was shared when that is later (a late share keeps an old modified time).
  const listed = (account: string, email: string, f: DriveFile, seen: string): Item => {
    const at = [f.modifiedTime, f.sharedWithMeTime].filter((t): t is string => t !== undefined).sort().pop() ?? seen;
    return { at, table: "doc", row: docRow(account, f, seen), present: true, ...(f.trashed ? {} : { events: [driveEvent(email, f)] }) };
  };

  // One page of the files in a window: the corpus `user` (modified at or after `since`, folders excluded), then `shared` (what
  // was shared with the account since then, newest first), then each member drive. `incomplete` is Drive saying the page may lack files.
  async function listFiles(
    account: string, email: string, since: string, page: string | undefined, seen: string,
    cachedDrives?: string[], scan?: DriveScan, skip?: ReadonlySet<string>,
  ): Promise<{ items: Item[]; next?: string; incomplete: boolean; drives?: string[]; scan?: DriveScan }> {
    if (!driveRoom()) throw new Error("the Drive call has too little time left to list another page");
    const at = drivePage(page);
    // A listed scan already finished both files pages: a resume with no page token starts at the shared drives.
    const [corpus = scan?.listed ? SHARED : USER, token = ""] = at === undefined ? [] : [at.slice(0, at.indexOf("|")), at.slice(at.indexOf("|") + 1)];
    let items: Item[] = [];
    let incomplete = false;
    // A checkpointed enumeration carries the completed files page with it: resume the shared drives without listing files again.
    if (!scan?.listed) {
      const modified = `modifiedTime >= '${new Date(since).toISOString()}' and mimeType != '${FOLDER}'`;
      let r: z.infer<typeof Files>;
      try {
        r = await g.get(Files, `${DRIVE}/files`, {
          q: corpus === SHARED ? `sharedWithMe = true and mimeType != '${FOLDER}'` : modified, pageSize: 100, pageToken: token || undefined, fields: `nextPageToken,incompleteSearch,files(${FILE_FIELDS})`,
          supportsAllDrives: true, includeItemsFromAllDrives: true, ...(corpus === SHARED ? { orderBy: "sharedWithMeTime desc" } : {}), ...(corpus === USER || corpus === SHARED ? { corpora: "user" } : { corpora: "drive", driveId: corpus }),
        });
      } catch (err) {
        // A page token Drive rejects (400) restarts that corpus's listing: a re-read of rows is harmless.
        if (token && gone(err, 400)) return listFiles(account, email, since, `${corpus}|`, seen, cachedDrives, scan, skip);
        // A shared drive the account has left: its files are no longer listed, and the walk goes on to the next corpus.
        if (corpus === USER || corpus === SHARED || !gone(err, 404)) throw err;
        r = { files: [] };
      }
      // Newest share first: the listing ends at the first file shared before the window.
      const inWindow = corpus === SHARED ? (r.files ?? []).filter((f) => f.sharedWithMeTime === undefined || f.sharedWithMeTime >= since) : (r.files ?? []);
      const ended = corpus === SHARED && inWindow.length < (r.files ?? []).length;
      items = inWindow.filter((f) => !skip?.has(f.id)).map((f) => listed(account, email, f, seen));
      incomplete = r.incompleteSearch === true;
      if (r.nextPageToken && !ended) return { items, next: `${corpus}|${r.nextPageToken}`, incomplete };
      if (corpus === USER) return { items, incomplete, next: `${SHARED}|` };
    }
    if (cachedDrives === undefined) {
      const found = await memberDrives(scan);
      if (!found.complete) return { items, incomplete, scan: { ids: found.ids, ...(found.page === undefined ? {} : { page: found.page }), ...(incomplete ? {} : { listed: true }), ...(found.restarted ? { restarted: true } : {}) } };
      const after = corpus === SHARED ? found.ids[0] : found.ids.find((d) => d > corpus);
      return { items, incomplete, drives: found.ids, ...(after === undefined ? {} : { next: `${after}|` }) };
    }
    const drives = cachedDrives;
    const after = corpus === SHARED ? drives[0] : drives.find((d) => d > corpus);
    return { items, incomplete, ...(after === undefined ? {} : { next: `${after}|` }) };
  }

  // A file the Changes feed or a sweep says may be gone: asked of Drive itself, since a removal also reports a move between
  // corpora. Gone for this account (not found, or no longer shared) is a tombstone; still readable is an ordinary change.
  async function removed(fileId: string): Promise<DriveFile | undefined> {
    try {
      return await g.get(DriveFile, `${DRIVE}/files/${encodeURIComponent(fileId)}`, { supportsAllDrives: true, fields: FILE_FIELDS });
    } catch (err) {
      // Only a refusal that names this file is a removal; an account-wide 403 (scope, API off) fails the page to retry.
      if (gone(err, 404) || (gone(err, 403) && !limited(err) && err instanceof GoogleApiError && err.reasons.some((r) => FILE_REFUSALS.has(r)))) return undefined;
      throw err;
    }
  }

  const tombstone = (account: string, fileId: string, at: string): Item => ({ at, table: "doc", row: { source: "drive", account, doc_id: fileId, trashed: true }, tombstone: true });

  // The removal sweep that ends a complete walk: every row no listing since the walk began showed, whatever its edit time (access
  // can end with no edit), is asked of Drive itself, in pages by file id (the cursor is the last id asked, so the sweep ends
  // whether or not an answer was written).
  async function sweep(account: string, email: string, until: string, after: string, seen: string): Promise<{ items: Item[]; last: string; more: boolean; yielded: boolean }> {
    const rows = z.array(z.object({ doc_id: z.string() })).parse(await readOwn(ctx, "unlisted", [account, until, after]));
    const items: Item[] = [];
    let last = after;
    for (const { doc_id } of rows) {
      if (!driveRoom()) return { items, last, more: true, yielded: true };
      const f = await removed(doc_id);
      items.push(f ? listed(account, email, f, seen) : tombstone(account, doc_id, seen));
      last = doc_id;
    }
    return { items, last, more: rows.length >= SWEEP_PAGE, yielded: false };
  }

  const stateOf = (set: Record<string, Json>, del: Set<string>) =>
    Object.keys(set).length || del.size ? { state: { ...(Object.keys(set).length ? { set } : {}), ...(del.size ? { del: [...del] } : {}) } } : {};

  return {
    async scopes(): Promise<ScopeDecl[]> {
      return [{ scope: "drive", retire: "keep", requiredBy: ["meetings"] }];
    },
    async start(_account: string, _scope: string, since: Date | "now"): Promise<StartResult> {
      return guard(async () => {
        const t = await g.get(StartToken, `${DRIVE}/changes/startPageToken`, { supportsAllDrives: true });
        // A cursor from now; what lies before it is read by the kernel's history walk (the files modified in the window).
        void since;
        return { kind: "token", token: t.startPageToken } satisfies StartResult;
      });
    },
    async fetch(account: string, scope: string, from: FetchFrom, mode: "live" | "history", state: Record<string, Json>): Promise<Page> {
      return guard(async () => {
        const { email, learned } = await accountOf(state);
        const patch: Record<string, Json> = learned ? { email } : {};
        const del = new Set<string>();
        const seen = iso(now().getTime());
        if (mode === "history") {
          if (!("since" in from)) throw new Error("a history read names a window");
          // A checkpoint belongs to the listing that wrote it: without a page cursor the walk is a new or restarted window.
          const savedDrives = from.page === undefined ? undefined : HistoryDrivesState.safeParse(state.historyDrives);
          const cachedDrives = savedDrives?.success && savedDrives.data.complete ? savedDrives.data.ids : undefined;
          const scan = savedDrives?.success && !savedDrives.data.complete
            ? { ids: savedDrives.data.ids, ...(savedDrives.data.page === undefined ? {} : { page: savedDrives.data.page }), ...(savedDrives.data.listed === true ? { listed: true } : {}), ...(savedDrives.data.restarted === true ? { restarted: true } : {}) }
            : undefined;
          // The window's frozen end is when the walk began: a row no listing has shown since then, once every corpus has been read, is asked of Drive.
          const until = "until" in from ? from.until : undefined;
          if (from.page?.startsWith(SWEEP)) {
            del.add("historyDrives");
            if (until === undefined) return { items: [], done: true, ...stateOf(patch, del) };
            const r = await sweep(account, email, until, from.page.slice(SWEEP.length), seen);
            const relist = RelistState.safeParse(state.relist);
            if (relist.success) {
              const sweptIds = r.items.flatMap((item) => typeof item.row?.doc_id === "string" ? [item.row.doc_id] : []);
              if (sweptIds.length) {
                const pendingSeen = new Set([...(relist.data.seen ?? []), ...sweptIds]);
                if (pendingSeen.size > RELIST_SEEN_MAX) {
                  delete patch.relist;
                  del.add("relist");
                  patch.relistSkippedAt = seen;
                  patch.relistRecoverSince = relist.data.since;
                } else {
                  patch.relist = relistJson({ ...relist.data, seen: [...pendingSeen] });
                }
              }
            }
            return { items: r.items, done: !r.more, ...(r.more ? { next: { kind: "token", token: "history", page: `${SWEEP}${r.last}` }, ...(r.yielded ? { yieldMs: DRIVE_YIELD_MS } : {}) } : {}), ...stateOf(patch, del) };
          }
          if (!driveRoom()) return { items: [], done: false, next: { kind: "token", token: "history", ...(from.page === undefined ? {} : { page: from.page }) }, unread: true, yieldMs: DRIVE_YIELD_MS, ...stateOf(patch, del) };
          if (from.page === undefined && state.historyDrives !== undefined) del.add("historyDrives");
          const r = await listFiles(account, email, from.since, from.page, seen, cachedDrives, scan);
          const resume = { kind: "token" as const, token: "history", ...(from.page === undefined ? {} : { page: from.page }) };
          if (r.scan) {
            patch.historyDrives = historyDrivesJson({ ...r.scan, complete: false });
            return { items: r.items, done: false, next: resume, ...(r.incomplete ? { yieldMs: INCOMPLETE_RETRY_MS } : {}), ...stateOf(patch, del) };
          }
          if (r.drives) patch.historyDrives = historyDrivesJson({ ids: r.drives, complete: true });
          // A page Drive says may lack files commits what it has and is read again: nothing is inferred from an incomplete listing.
          if (r.incomplete) return { items: r.items, done: false, next: { kind: "token", token: "history", page: drivePage(from.page) ?? `${USER}|` }, yieldMs: INCOMPLETE_RETRY_MS, ...stateOf(patch, del) };
          if (r.next) return { items: r.items, done: false, next: { kind: "token", token: "history", page: r.next }, ...stateOf(patch, del) };
          // Every corpus read, complete: the sweep follows (a window with no frozen end proves no removals).
          delete patch.historyDrives;
          del.add("historyDrives");
          if (until === undefined) return { items: r.items, done: true, ...stateOf(patch, del) };
          return { items: r.items, done: false, next: { kind: "token", token: "history", page: SWEEP }, ...stateOf(patch, del) };
        }
        if (!("token" in from)) throw new Error("the Drive source reads token cursors only");
        const changePage = from.page ?? from.token;
        const relist = RelistState.safeParse(state.relist);
        let pending: Relist | undefined = relist.success ? relist.data : undefined;
        const relistWaiting = typeof state.relistSkippedAt === "string" && now().getTime() - Date.parse(state.relistSkippedAt) < RELIST_EVERY_MS;
        const recoverSince = typeof state.relistRecoverSince === "string" ? state.relistRecoverSince : undefined;
        if (from.page === undefined && pending === undefined && !relistWaiting && now().getTime() - (typeof state.relistedAt === "string" ? Date.parse(state.relistedAt) : 0) >= RELIST_EVERY_MS) {
          const windowSince = iso(now().getTime() - RELIST_WINDOW_MS);
          pending = { since: recoverSince !== undefined && Date.parse(recoverSince) < Date.parse(windowSince) ? recoverSince : windowSince };
          patch.relist = relistJson(pending);
          if (recoverSince !== undefined) del.add("relistRecoverSince");
        }
        const items: Item[] = [];
        if (pending && driveRoom()) {
          const r = await listFiles(account, email, pending.since, pending.page, seen, pending.drives, pending.scan, new Set(pending.seen ?? []));
          const drives = r.drives ?? pending.drives;
          items.push(...r.items);
          // A listing Drive calls incomplete is owed: the recovery walk reads that window again, with backoff.
          if (r.incomplete) await sourceGap(ctx, { scopes: [scope], from: new Date(pending.since) });
          if (r.scan) {
            pending = { ...pending, scan: r.scan };
            patch.relist = relistJson(pending);
          } else if (r.next) {
            pending = { since: pending.since, page: r.next, ...(drives === undefined ? {} : { drives }), ...(pending.seen?.length ? { seen: pending.seen } : {}) };
            patch.relist = relistJson(pending);
          } else {
            pending = undefined;
            delete patch.relist;
            del.add("relist");
            patch.relistedAt = seen;
          }
        }
        if (!driveRoom()) {
          return {
            items, done: false, next: { kind: "token", token: from.token, ...(from.page === undefined ? {} : { page: from.page }) },
            ...(items.length === 0 ? { unread: true } : {}), yieldMs: DRIVE_YIELD_MS, ...stateOf(patch, del),
          };
        }
        let r: z.infer<typeof Changes>;
        try {
          r = await g.get(Changes, `${DRIVE}/changes`, {
            pageToken: changePage, pageSize: 100, includeRemoved: true, supportsAllDrives: true, includeItemsFromAllDrives: true, fields: `nextPageToken,newStartPageToken,changes(fileId,removed,changeType,file(${FILE_FIELDS}))`,
          });
        } catch (err) {
          // Only this call's 400/404 means the Changes token is dead.
          if (gone(err, 400) || gone(err, 404)) throw new CursorInvalid("Google no longer knows the changes token");
          throw err;
        }
        // A change is news when the feed delivers it, whatever the file's own modified time says (a file shared late).
        const at = seen;
        const changes = r.changes ?? [];
        // A deadline cut replays the same Changes page and skips only change identities already committed, never array positions.
        const savedDone = ChangeDoneState.safeParse(state.changeDone);
        const processed = new Set(savedDone.success && savedDone.data.page === changePage ? savedDone.data.keys : []);
        const pendingSeen = new Set(pending?.seen ?? []);
        let stopped = false;
        for (const c of changes) {
          const key = changeKey(c);
          if (processed.has(key)) continue;
          if (c.changeType === "drive") {
            processed.add(key);
            continue;
          }
          let f = c.file;
          if (!f && c.fileId !== undefined) {
            if (!driveRoom()) {
              stopped = true;
              break;
            }
            f = await removed(c.fileId);
          }
          if (!f) {
            if (c.fileId !== undefined) items.push(tombstone(account, c.fileId, at));
          } else if (f.mimeType !== FOLDER) {
            items.push({ at, table: "doc", row: docRow(account, f, seen), present: true });
            // The event is its own item: a revision the history scan or the relist stored first still announces.
            if (!f.trashed) items.push({ at, events: [driveEvent(email, f)] });
          }
          processed.add(key);
          const changedId = c.fileId ?? f?.id;
          // A later relist page must not revive or overwrite what this live change committed.
          if (pending && changedId !== undefined) pendingSeen.add(changedId);
        }
        if (pending && pendingSeen.size) {
          if (pendingSeen.size > RELIST_SEEN_MAX) {
            patch.relistRecoverSince = pending.since;
            pending = undefined;
            delete patch.relist;
            del.add("relist");
            patch.relistSkippedAt = seen;
          } else {
            pending = { ...pending, seen: [...pendingSeen] };
            patch.relist = relistJson(pending);
          }
        }
        const changesDone = !stopped && r.nextPageToken === undefined;
        const done = changesDone && pending === undefined;
        const next = stopped
          ? { kind: "token" as const, token: from.token, page: changePage }
          : changesDone
            ? { kind: "token" as const, token: r.newStartPageToken ?? from.token }
            : { kind: "token" as const, token: from.token, page: r.nextPageToken };
        if (stopped) patch.changeDone = { page: changePage, keys: [...processed] };
        else del.add("changeDone");
        return { items, next, done, ...(stopped ? { yieldMs: DRIVE_YIELD_MS } : {}), ...stateOf(patch, del) };
      });
    },
  };
}

// The sources as the runner's module ops call them: each call builds its Google client from the invocation's own context.
type Scoped = { account: string; scope: string };
export function gmailSource(deps: Deps) {
  const api = deps.api ?? GOOGLE;
  const fns = (ctx: HostApi) => gmailFns(client(ctx, api), ctx, deps);
  return {
    decl: gmailDecl,
    scopes: async (_account: string, ctx: HostApi) => fns(ctx).scopes(),
    start: (k: Scoped, since: Date | "now", ctx: HostApi) => fns(ctx).start(k.account, k.scope, since),
    fetch: (k: Scoped, from: FetchFrom, mode: "live" | "history", state: Record<string, Json>, ctx: HostApi) => fns(ctx).fetch(k.account, k.scope, from, mode, state),
  };
}
export function docsSource(deps: Deps) {
  const api = deps.api ?? GOOGLE;
  const fns = (ctx: HostApi) => docsFns(client(ctx, api), ctx, deps);
  return {
    decl: docsDecl,
    scopes: async (_account: string, ctx: HostApi) => fns(ctx).scopes(),
    start: (k: Scoped, since: Date | "now", ctx: HostApi) => fns(ctx).start(k.account, k.scope, since),
    fetch: (k: Scoped, from: FetchFrom, mode: "live" | "history", state: Record<string, Json>, ctx: HostApi) => fns(ctx).fetch(k.account, k.scope, from, mode, state),
  };
}
