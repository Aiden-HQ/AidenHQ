import { CursorInvalid, RateLimited, z, type FetchFrom, type HostApi, type Item, type Json, type Row, type ScopeDecl, type SourceDecl, type Page, type SourceEvent, type StartResult } from "@aidenhq/core-sdk";
import { createHash } from "node:crypto";
import { client, GoogleApiError, GOOGLE, type Api, type Google } from "./client.ts";
import { parseItip } from "./itip.ts";
import { b64url, GmailMessage, header } from "./mail.ts";
import { addressedTo, agentSend, automated, calendarPart, category, ccOnly, fromOwner, mayUse, ownWords, personOf, reachEvent, type Address, type GmailRef } from "./mail-map.ts";

// Google's two sources (phase 4, ported from the legacy mail and Drive feeds): Gmail, an event-only stream on the
// History API, and Drive, the Changes feed written to `src_docs`. Both read through the invoke's host `http.fetch` with
// the connection's credential, so the module holds none and issues only GETs. The kernel owns cursors, repair, history
// and the one transaction; this file only maps vendor pages.

// `addresses`: the agent email addresses (the setting `google_agent_addresses`, read by the caller with `settings.read`).
export type Deps = { now: () => Date; api?: Api; listPages?: number; addresses?: (ctx: HostApi) => Promise<Address[]> };
// The agent addresses this mailbox may send as, and when each was first covered (mail from before is never handed to its agent).
type Reach = { mine: Address[]; starts: Record<string, number> };

const TEXT_MAX = 2000;
const LABELS_MAX = 10;
const FETCH_AT_ONCE = 8;
const LIST_PAGE = 100;
// The most pages one repair listing reads (legacy LIST_MAX 5000 messages): older mail in the window is reported `lost`.
const LIST_PAGES = 50;
const SEED_MAX = 1000;
const HIDDEN = new Set(["DRAFT", "SPAM", "TRASH"]);
const ICS_MAX = 200_000;
const DAY = 86_400_000;
const FOLDER = "application/vnd.google-apps.folder";
const RELIST_EVERY_MS = 15 * 60_000;
const RELIST_WINDOW_MS = 2 * 3_600_000;

const Profile = z.looseObject({ emailAddress: z.string(), historyId: z.string() });
const Labels = z.looseObject({ labels: z.array(z.looseObject({ id: z.string(), name: z.string(), type: z.string().optional() })).optional() });
const SendAs = z.looseObject({ sendAs: z.array(z.looseObject({ sendAsEmail: z.string(), isPrimary: z.boolean().optional(), verificationStatus: z.string().optional() })).optional() });
const Ref = z.looseObject({ id: z.string(), threadId: z.string(), labelIds: z.array(z.string()).optional() });
const Moved = z.array(z.looseObject({ message: Ref, labelIds: z.array(z.string()).optional() })).optional();
const History = z.looseObject({
  history: z.array(z.looseObject({ id: z.string(), messagesAdded: z.array(z.looseObject({ message: Ref })).optional(), labelsAdded: Moved, labelsRemoved: Moved })).optional(),
  nextPageToken: z.string().optional(),
  historyId: z.string().optional(),
});
const Listed = z.looseObject({ messages: z.array(z.looseObject({ id: z.string() })).optional(), nextPageToken: z.string().optional() });
const Threads = z.looseObject({ threads: z.array(z.looseObject({ id: z.string() })).optional(), nextPageToken: z.string().optional() });
const Attachment = z.looseObject({ data: z.string().optional() });
const About = z.looseObject({ user: z.looseObject({ emailAddress: z.string() }) });
const StartToken = z.looseObject({ startPageToken: z.string() });
const DriveFile = z.looseObject({
  id: z.string(), name: z.string().optional(), mimeType: z.string().optional(), modifiedTime: z.string().optional(), createdTime: z.string().optional(), version: z.string().optional(), webViewLink: z.string().optional(),
  driveId: z.string().optional(), parents: z.array(z.string()).optional(), trashed: z.boolean().optional(),
  owners: z.array(z.looseObject({ displayName: z.string().optional(), emailAddress: z.string().optional() })).optional(), lastModifyingUser: z.looseObject({ displayName: z.string().optional(), emailAddress: z.string().optional() }).optional(),
});
type DriveFile = z.infer<typeof DriveFile>;
const Files = z.looseObject({ files: z.array(DriveFile).optional(), nextPageToken: z.string().optional() });
const Changes = z.looseObject({ changes: z.array(z.looseObject({ file: DriveFile.optional() })).optional(), nextPageToken: z.string().optional(), newStartPageToken: z.string().optional() });

const gone = (err: unknown, status: number) => err instanceof GoogleApiError && err.status === status;
const limited = (err: unknown) => err instanceof GoogleApiError && (err.status === 429 || (err.status === 403 && /rateLimitExceeded|quotaExceeded/i.test(err.message)));

// A vendor answer the kernel acts on: a dead cursor, a rate limit; any other failure throws and backs off.
async function answer(run: () => Promise<Page>, dead: number[]): Promise<Page> {
  try {
    return await run();
  } catch (err) {
    if (limited(err)) throw new RateLimited("Google rate limited the read");
    if (err instanceof GoogleApiError && dead.includes(err.status)) throw new CursorInvalid("Google no longer knows the cursor");
    throw err;
  }
}

const iso = (ms: number) => new Date(ms).toISOString();
const isoSecond = (ms: number) => iso(ms).replace(/\.\d{3}Z$/, "Z");
const gmailLink = (thread: string, account: string) => `https://mail.google.com/mail/?authuser=${encodeURIComponent(account)}#all/${encodeURIComponent(thread)}`;
const gmailScope: ScopeDecl = { scope: "mail", retire: "keep", requiredBy: ["intake", "aria"] };

const gmailDecl: SourceDecl = { name: "gmail", tables: [], cursor: "token", overlapMs: 120_000, historyDays: 0, everyMs: 20_000 };

type Label = { name: string; user: boolean };

// The id every event names the mailbox by is its address, as legacy did (core account names cannot hold an `@`).
const emailOf = async (g: Google, GMAIL: string, state: Record<string, Json>) =>
  typeof state.email === "string" ? { email: state.email, learned: false } : { email: (await g.get(Profile, `${GMAIL}/profile`)).emailAddress.toLowerCase(), learned: true };

function gmailFns(g: Google, ctx: HostApi, { now, listPages = LIST_PAGES, addresses }: Deps) {
  const GMAIL = `${g.api.gmail}/gmail/v1/users/me`;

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
          try {
            out.set(id, await g.get(GmailMessage, `${GMAIL}/messages/${encodeURIComponent(id)}`, { format: "full" }));
          } catch (err) {
            if (!gone(err, 404)) throw err;
          }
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
    const claimed = (reach?.mine ?? []).filter((a) => addressedTo(m, a.address) && ms >= (reach?.starts[a.address] ?? Number.POSITIVE_INFINITY));
    const toAgent: Item[] = claimed.flatMap((a) => {
      const e = reachEvent(m, email, a, gmailLink);
      return e ? [{ at, events: [e] }] : [];
    });
    if (claimed.length && !owner) return toAgent;
    const who = personOf(header(m, "From"));
    const subject = (header(m, "Subject") ?? "(no subject)").replace(/\s+/g, " ").slice(0, 190);
    const base = { resource: email, id: `${email}:${m.id}`, author: who.address.slice(0, 200), ...(who.name ? { author_name: who.name.slice(0, 200) } : {}), bot: false, url: gmailLink(m.threadId, email), thread: m.threadId };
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

  // One change to a mailbox's own labels, or nothing when it touched only Gmail's.
  function labelChange(email: string, known: Map<string, Label>, record: string, ref: GmailRef, added: Set<string>, removed: Set<string>): Item | undefined {
    if ((ref.labelIds ?? []).some((l) => HIDDEN.has(l))) return undefined;
    const names = (ids: Set<string>) => [...ids].filter((id) => !added.has(id) || !removed.has(id)).flatMap((id) => (known.get(id)?.user ? [known.get(id)!.name.slice(0, 200)] : [])).slice(0, 20);
    const a = names(added);
    const r = names(removed);
    if (!a.length && !r.length) return undefined;
    return { at: iso(now().getTime()), events: [{ resource: email, id: `${email}:${ref.id}:label:${record}`, object: `${email}:${ref.threadId}`, kind: "label_change", labels: namesOf(known, ref.labelIds), bot: false, url: gmailLink(ref.threadId, email), thread: ref.threadId, data: { added: a, removed: r } }] };
  }

  async function history(email: string, token: string, page: string | undefined, known: () => Promise<Map<string, Label>>, reach: Reach | undefined): Promise<{ items: Item[]; next?: string; historyId?: string }> {
    const r = await g.get(History, `${GMAIL}/history`, { startHistoryId: token, maxResults: 500, pageToken: page });
    type Pending = { kind: "message"; ref: GmailRef } | { kind: "labels"; record: string; ref: GmailRef; added: Set<string>; removed: Set<string> };
    const pending: Pending[] = [];
    for (const rec of r.history ?? []) {
      for (const x of rec.messagesAdded ?? []) pending.push({ kind: "message", ref: x.message });
      // One message's label changes in one record are one change.
      const byMessage = new Map<string, Extract<Pending, { kind: "labels" }>>();
      for (const [list, key] of [[rec.labelsAdded, "added"], [rec.labelsRemoved, "removed"]] as const) {
        for (const x of list ?? []) {
          const c = byMessage.get(x.message.id) ?? { kind: "labels" as const, record: rec.id, ref: x.message, added: new Set<string>(), removed: new Set<string>() };
          for (const l of x.labelIds ?? []) c[key].add(l);
          byMessage.set(x.message.id, c);
        }
      }
      pending.push(...byMessage.values());
    }
    const got = await messages([...new Set(pending.flatMap((p) => (p.kind === "message" ? [p.ref.id] : [])))]);
    const items: Item[] = [];
    for (const p of pending) {
      if (p.kind === "labels") {
        const it = labelChange(email, await known(), p.record, p.ref, p.added, p.removed);
        if (it) items.push(it);
        continue;
      }
      const m = got.get(p.ref.id);
      if (!m) continue;
      const labels = await known();
      items.push(...(await eventsFor(email, m, labels, reach)));
      // Delivered already labelled `Aiden` (a Gmail filter): the label is a change too, as one added later is.
      const aiden = new Set((m.labelIds ?? []).filter((l) => labels.get(l)?.user && labels.get(l)!.name.toLowerCase() === "aiden"));
      if (aiden.size) {
        const it = labelChange(email, labels, "new", { id: m.id, threadId: m.threadId, labelIds: m.labelIds ?? [] }, aiden, new Set());
        if (it) items.push(it);
      }
    }
    return { items, ...(r.nextPageToken ? { next: r.nextPageToken } : {}), ...(r.historyId ? { historyId: r.historyId } : {}) };
  }

  // The threads already labelled Aiden when a mailbox is first read: one label_change each, so Intake files them.
  async function seed(email: string, known: Map<string, Label>): Promise<Item[]> {
    const aiden = [...known].find(([, l]) => l.user && l.name.toLowerCase() === "aiden");
    if (!aiden) return [];
    const ids: string[] = [];
    let pageToken: string | undefined;
    do {
      const r = await g.get(Threads, `${GMAIL}/threads`, { labelIds: aiden[0], maxResults: 500, pageToken });
      ids.push(...(r.threads ?? []).map((t) => t.id));
      pageToken = r.nextPageToken;
    } while (pageToken);
    const at = iso(now().getTime());
    return ids.slice(0, SEED_MAX).map((t) => ({ at, events: [{ resource: email, id: `${email}:${t}:label:seed`, object: `${email}:${t}`, kind: "label_change", labels: [aiden[1].name], bot: false, url: gmailLink(t, email), thread: t, data: { added: [aiden[1].name], removed: [] } }] }));
  }

  // One page of the mail since `since` (a repair listing), newest first; page = "<n>|<Gmail page token>".
  async function listing(email: string, since: string, page: string | undefined, known: Map<string, Label>, reach: Reach | undefined, until?: string, cap = listPages): Promise<{ items: Item[]; next?: string; lost?: { from: string; to: string } }> {
    const [n, token] = page === undefined ? [0, undefined] : [Number(page.split("|")[0]), page.split("|")[1] || undefined];
    const q = `after:${Math.max(0, Math.floor(Date.parse(since) / 1000))}${until === undefined ? "" : ` before:${Math.ceil(Date.parse(until) / 1000)}`} -in:drafts`;
    const r = await g.get(Listed, `${GMAIL}/messages`, { q, maxResults: LIST_PAGE, pageToken: token });
    const ids = (r.messages ?? []).map((m) => m.id).reverse();
    const got = await messages(ids);
    const items: Item[] = [];
    for (const id of ids) {
      const m = got.get(id);
      if (m) items.push(...(await eventsFor(email, m, known, reach)));
    }
    const cut = r.nextPageToken !== undefined && n + 1 >= cap;
    if (r.nextPageToken === undefined || cut) {
      // A listing cut short names only the stretch it did not read: from the window's start to the oldest mail it did.
      const oldest = Math.min(...[...got.values()].map((m) => Number(m.internalDate)).filter(Number.isFinite));
      return { items, ...(cut ? { lost: { from: isoSecond(Date.parse(since)), to: isoSecond(Number.isFinite(oldest) ? oldest : now().getTime()) } } : {}) };
    }
    return { items, next: `${n + 1}|${r.nextPageToken}` };
  }

  return {
    async scopes() {
      return [gmailScope];
    },
    async start(_account: string, _scope: string, since: Date | "now"): Promise<StartResult> {
      const p = await g.get(Profile, `${GMAIL}/profile`);
      return since === "now" ? { kind: "token", token: p.historyId } : { kind: "token", token: p.historyId, repair: { since: since.toISOString() } };
    },
    async fetch(_account: string, _scope: string, from: FetchFrom, mode: "live" | "history", state: Record<string, Json>): Promise<Page> {
      return answer(async () => {
        const { email, learned } = await emailOf(g, GMAIL, state);
        if (mode === "history") {
          // The owner's resync of an uncovered range: the mail in it, listed; the kernel writes it silently.
          if (!("until" in from)) throw new Error("a history read names a window");
          // An owner's resync reads its whole window: only a live repair stops at the page cap.
          const r = await listing(email, from.since, from.page, await labelsOf(), undefined, from.until, Number.POSITIVE_INFINITY);
          return { items: r.items, done: r.next === undefined, ...(r.next ? { next: { kind: "token", token: "history", page: r.next } } : {}), ...(learned ? { state: { set: { email } } } : {}) };
        }
        if (!("token" in from)) throw new Error("the mail source reads token cursors in a live walk");
        const patch: Record<string, Json> = learned ? { email } : {};
        let labels: Map<string, Label> | undefined;
        const known = async () => (labels ??= await labelsOf());
        if ("repair" in from) {
          const { reach, patch: reachPatch } = await reachOf(state);
          Object.assign(patch, reachPatch);
          const r = await listing(email, from.repair.since, from.repair.page, await known(), reach);
          const next = r.next === undefined ? { kind: "token" as const, token: from.token } : { kind: "token" as const, token: from.token, repair: { since: from.repair.since, page: r.next } };
          return { items: r.items, next, done: r.next === undefined, ...(r.lost ? { lost: r.lost } : {}), ...(Object.keys(patch).length ? { state: { set: patch } } : {}) };
        }
        const first = state.seeded !== true;
        const items: Item[] = first ? await seed(email, await known()) : [];
        if (first) patch.seeded = true;
        const { reach, patch: reachPatch } = await reachOf(state);
        Object.assign(patch, reachPatch);
        const r = await history(email, from.token, from.page, known, reach);
        items.push(...r.items);
        const next = r.next === undefined ? { kind: "token" as const, token: r.historyId ?? from.token } : { kind: "token" as const, token: from.token, page: r.next };
        return { items, next, done: r.next === undefined, ...(Object.keys(patch).length ? { state: { set: patch } } : {}) };
      }, [404]);
    },
  };
}

// ---------------------------------------------------------------------------------------------------------- Drive

const FILE_FIELDS = "id,name,mimeType,modifiedTime,createdTime,version,webViewLink,driveId,parents,trashed,owners(displayName,emailAddress),lastModifyingUser(displayName,emailAddress)";

const DOC_COLS = {
  source: "text", doc_id: "text", title: "text", mime_type: "text", url: "text", container: "text", owner_email: "text", owner_name: "text",
  last_modified_by: "text", created_at_src: "timestamptz", source_updated_at: "timestamptz", revision: "text", trashed: "boolean",
  summary: "text", summary_rev: "text", summary_model: "text", summary_prompt: "text", summarized_at: "timestamptz", summary_error: "text",
};
const COMMON = "baseline, first_seen_at, ingested_at, seq";

export const docsDecl: SourceDecl = {
  name: "docs",
  tables: [{ name: "doc", key: ["source", "doc_id"], cols: DOC_COLS, tracked: ["title", "revision", "trashed", "owner_email"], scope: "container", url: "url", search: ["title", "summary"], deleted: "trashed", edited: "source_updated_at" }],
  views: [
    {
      name: "docs",
      select: `SELECT source, doc_id, title, mime_type, url, container, owner_email, owner_name, last_modified_by, created_at_src, source_updated_at, revision,
    trashed, summary, summary_rev, summary_model, summary_prompt, summarized_at, ${COMMON}, tsv
  FROM src_docs.doc`,
      comment:
        "Documents (source drive: the owner's Google Drive, primary account; files modified in the last 30 days, then every change). Metadata, the link, and a short summary by a cheap model (summary_model, summary_prompt) of revision summary_rev, made once the doc was quiet 3 hours: a pointer for finding documents, never evidence. Read the document live (drive_read_file / docs_read, or Glean) before quoting, claiming or acting on it. container = shared drive id, else parent folder id. baseline = from the first sync. Changes (title, revision = an edit, trashed, owner_email): src_docs.changes.",
    },
    {
      name: "changes",
      select: "SELECT seq, entity, entity_id, scope, field, old_value, new_value, url, observed_at, false AS baseline FROM src_docs.change",
      comment: "Document changes after the baseline: entity doc, entity_id source/doc_id, scope = container, with observed_at (Drive's own time is the doc's source_updated_at).",
    },
  ],
  cursor: "token",
  overlapMs: 0,
  historyDays: 30,
  everyMs: 60_000,
};

const docRow = (f: DriveFile): Row => ({
  source: "drive", doc_id: f.id, title: f.name ?? null, mime_type: f.mimeType ?? null, url: f.webViewLink ?? `https://drive.google.com/open?id=${f.id}`,
  container: f.driveId ?? f.parents?.[0] ?? null, owner_email: f.owners?.[0]?.emailAddress?.toLowerCase() ?? null, owner_name: f.owners?.[0]?.displayName ?? null,
  last_modified_by: f.lastModifyingUser?.emailAddress?.toLowerCase() ?? f.lastModifyingUser?.displayName ?? null,
  created_at_src: f.createdTime ?? null, source_updated_at: f.modifiedTime ?? null, revision: f.version ?? f.modifiedTime ?? null, trashed: !!f.trashed,
});

// The event for one file as an account saw it. The id carries the revision: each edit is its own event.
function driveEvent(account: string, f: DriveFile): SourceEvent {
  const rev = f.version ?? f.modifiedTime ?? "";
  const by = f.lastModifyingUser;
  return {
    resource: account, id: `drive:${account}:${f.id}:${rev}`, kind: "drive_file", object: f.id, ...(rev ? { revision: rev } : {}),
    ...(by?.emailAddress ? { author: by.emailAddress.toLowerCase() } : {}), ...(by?.displayName ? { author_name: by.displayName } : {}),
    text: f.name ?? "", bot: false, url: f.webViewLink ?? `https://drive.google.com/open?id=${f.id}`, thread: f.id,
    data: { file_id: f.id, account, ...(f.mimeType ? { mime_type: f.mimeType } : {}), ...(f.modifiedTime ? { modified_time: f.modifiedTime } : {}) },
  };
}

function docsFns(g: Google, { now }: Deps) {
  const DRIVE = `${g.api.www}/drive/v3`;
  const accountOf = async (state: Record<string, Json>) =>
    typeof state.email === "string" ? { email: state.email, learned: false } : { email: (await g.get(About, `${DRIVE}/about`, { fields: "user(emailAddress)" })).user.emailAddress.toLowerCase(), learned: true };

  // One page of files modified at or after `since` (folders excluded), as rows at their own modified time.
  async function modifiedSince(since: string, page: string | undefined): Promise<{ items: Item[]; next?: string }> {
    const r = await g.get(Files, `${DRIVE}/files`, {
      q: `modifiedTime >= '${new Date(since).toISOString()}' and mimeType != '${FOLDER}'`, pageSize: 100, pageToken: page, fields: `nextPageToken,incompleteSearch,files(${FILE_FIELDS})`,
      supportsAllDrives: true, includeItemsFromAllDrives: true, corpora: "allDrives",
    });
    return { items: (r.files ?? []).map((f) => ({ at: f.modifiedTime ?? iso(now().getTime()), table: "doc", row: docRow(f) })), ...(r.nextPageToken ? { next: r.nextPageToken } : {}) };
  }

  async function everyModifiedSince(since: string): Promise<Item[]> {
    const items: Item[] = [];
    let page: string | undefined;
    do {
      const r = await modifiedSince(since, page);
      items.push(...r.items);
      page = r.next;
    } while (page);
    return items;
  }

  return {
    async scopes(): Promise<ScopeDecl[]> {
      return [{ scope: "drive", retire: "keep", requiredBy: ["meetings"] }];
    },
    async start(_account: string, _scope: string, since: Date | "now"): Promise<StartResult> {
      const t = await g.get(StartToken, `${DRIVE}/changes/startPageToken`, { supportsAllDrives: true });
      return since === "now" ? { kind: "token", token: t.startPageToken } : { kind: "token", token: t.startPageToken, repair: { since: since.toISOString() } };
    },
    async fetch(_account: string, _scope: string, from: FetchFrom, mode: "live" | "history", state: Record<string, Json>): Promise<Page> {
      return answer(async () => {
        if (mode === "history") {
          if (!("since" in from)) throw new Error("a history read names a window");
          const r = await modifiedSince(from.since, from.page);
          return { items: r.items, done: r.next === undefined, ...(r.next ? { next: { kind: "token", token: "history", page: r.next } } : {}) };
        }
        if (!("token" in from)) throw new Error("the Drive source reads token cursors only");
        const { email, learned } = await accountOf(state);
        const patch: Record<string, Json> = learned ? { email } : {};
        if ("repair" in from) {
          // The Changes token was refused: the last 30 days of files are re-listed as rows with no events (the feed's
          // events for the gap cannot be recovered), and the first page says so.
          const page = from.repair.page;
          // The window is fixed by the repair's start, so every page of one listing carries the same query.
          const r = await modifiedSince(iso(Date.parse(from.repair.since) - 30 * DAY), page);
          const next = r.next === undefined ? { kind: "token" as const, token: from.token } : { kind: "token" as const, token: from.token, repair: { since: from.repair.since, page: r.next } };
          return { items: r.items, next, done: r.next === undefined, ...(page === undefined ? { lost: { from: from.repair.since, to: iso(now().getTime()) } } : {}), ...(learned ? { state: { set: patch } } : {}) };
        }
        const r = await g.get(Changes, `${DRIVE}/changes`, {
          pageToken: from.page ?? from.token, pageSize: 100, includeRemoved: true, supportsAllDrives: true, includeItemsFromAllDrives: true, fields: `nextPageToken,newStartPageToken,changes(fileId,removed,file(${FILE_FIELDS}))`,
        });
        // A change is news when the feed delivers it, whatever the file's own modified time says (a file shared late).
        const at = iso(now().getTime());
        const items: Item[] = [];
        for (const c of r.changes ?? []) {
          const f = c.file;
          if (!f) continue;
          const wanted = f.mimeType !== FOLDER && !f.trashed;
          if (f.mimeType === FOLDER) continue;
          items.push({ at, table: "doc", row: docRow(f) });
          // The event is its own item: a revision the history scan or the relist stored first still announces.
          if (wanted) items.push({ at, events: [driveEvent(email, f)] });
        }
        const done = r.nextPageToken === undefined;
        // files.list lags behind Drive, so a late file can predate the feed's token: the last two hours are re-listed now
        // and then; unchanged rows are no-ops.
        if (done && now().getTime() - (typeof state.relistedAt === "string" ? Date.parse(state.relistedAt) : 0) >= RELIST_EVERY_MS) {
          // A lagging listing never overrides what this page's changes just said about a file.
          const changed = new Set((r.changes ?? []).flatMap((c) => (c.file ? [c.file.id] : [])));
          items.push(...(await everyModifiedSince(iso(now().getTime() - RELIST_WINDOW_MS))).filter((i) => !changed.has(String(i.row?.doc_id))));
          patch.relistedAt = iso(now().getTime());
        }
        const next = done ? { kind: "token" as const, token: r.newStartPageToken ?? from.token } : { kind: "token" as const, token: from.token, page: r.nextPageToken };
        return { items, next, done, ...(Object.keys(patch).length ? { state: { set: patch } } : {}) };
      }, [400, 404]);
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
  const fns = (ctx: HostApi) => docsFns(client(ctx, api), deps);
  return {
    decl: docsDecl,
    scopes: async (_account: string, ctx: HostApi) => fns(ctx).scopes(),
    start: (k: Scoped, since: Date | "now", ctx: HostApi) => fns(ctx).start(k.account, k.scope, since),
    fetch: (k: Scoped, from: FetchFrom, mode: "live" | "history", state: Record<string, Json>, ctx: HostApi) => fns(ctx).fetch(k.account, k.scope, from, mode, state),
  };
}
