// Gmail as an event source: one reader per connected mailbox, on Gmail's History API, every 20 s (spec 2026-11-30-intake-events-design §2).
// Each poll reads `history.list` from the mailbox's saved History id, every page, and turns what it finds into events for the kernel's
// log (`post` puts them in the module's durable outbox, main.ts); only then is the terminal History id saved, so a poll that fails
// anywhere starts again from the same place and an event is never lost (an id seen before is skipped, never posted twice).
//
// One consumer per message, decided here in code:
//   - mail to or cc an agent's own address: that agent's reach event (reach.ts toEvent), only; the owner's own sent mail is the
//     exception: it is also the mailbox's `message` (whose `data.agent_address` names that agent, so the kernel files one task), so a
//     `cc <teammate>` in it still summons;
//   - an iTIP REPLY or COUNTER (parsed from the message's calendar part, before any automated-mail check): `calendar_reply`;
//   - anything else: `message`, with Gmail's labels and category, the automated-mail flags and cc_only as data.
// A change to one of the mailbox's own labels is a `label_change` (a message's changes within one History record are one event).
// Every plain `message` carries the kernel's `from_owner` (and `data.from_owner` for readers): true only for the mailbox's own sent mail
// (SENT label, never a From header), whose text is then the owner's new words alone, so `cc <teammate>` in them summons (kernel
// summon.ts) and quoted history or someone else's subject never does; false for the rest, so a summoned thread's replies reach its
// task. An agent's own send is never an event.
//
// Gmail may no longer hold the saved History id (404, a long outage): the feed reads the mailbox's current History id first, re-lists
// the mail since it last saved, posts what the listing finds, records the gap, and only then adopts the new id.
import { createHash } from "node:crypto";
import { GoogleAuthError } from "./google.js";
import { agentQuery, automated, category, ccOnly } from "./inbox.js";
import { parseItip } from "./itip.js";
import { type Address, agentSend, fromOwner, type Identities, mailboxesIn, type Mailboxes, ownWords, personOf, type ReachState, toEvent } from "./reach.js";
import { b64url, header, type GmailMessage, type GmailPart, type GmailRef, type Workspace } from "./workspace.js";

/** What the kernel's event log takes from this connection (kernel/src/events.ts SourceEvent). */
export type FeedEvent = {
  connection: "google_workspace"; resource: string; id: string; kind: string; object?: string; revision?: string; replay?: string; author?: string; author_name?: string; text?: string;
  labels?: string[]; bot: false; url: string; thread: string; from_owner?: boolean; to_agent?: string; entry?: string; truncated?: true; data?: Record<string, string | boolean | string[]>;
};

const TEXT_MAX = 2000, LABELS_MAX = 10, LIST_MAX = 5000, FETCH_AT_ONCE = 8, OVERLAP_MS = 120_000, SEED_MAX = 1000;
const FALLBACK_LOOKBACK_MS = 7 * 86_400_000;
const RECONCILE_BUDGET_MS = 120_000, RECONCILE_MAX = 2000;
const HIDDEN = new Set(["DRAFT", "SPAM", "TRASH"]);
const ICS_MAX = 200_000;

type Log = { warn: (o: object, msg: string) => void; info: (o: object, msg: string) => void };
type Deps = {
  mail: () => Mailboxes | undefined;
  /** The agent addresses (google_agent_addresses). */
  addresses: Address[];
  state: ReachState;
  identities: Identities;
  /** Puts the events in the module's durable outbox: they are the kernel's once it has answered for them (main.ts). */
  post: (events: FeedEvent[]) => Promise<void>;
  /** States the resources the feed covers (every connected account, and each agent address it reads as `<account>:<address>`). */
  scope?: (resources: string[]) => Promise<boolean>;
  /** Where the retired inbox feed (gmail_inbox_new) had read this mailbox to, when it had: the first poll lists from there, so
   *  mail between its last read and the first History poll still reaches Intake. */
  legacyInbox?: (account: string) => number | undefined;
  /** Records a gap: mail the feed may have missed (a src_meta.ingest_run `gap` row named gmail_feed). */
  gap: (source: string, account: string, why: string) => Promise<void>;
  /** Records a normal pass (a src_meta.ingest_run row with status null): a clean poll is gmail_feed's recovery. */
  pass: (source: string, account: string) => Promise<void>;
  link: (thread: string, account: string) => string;
  log: Log;
  now?: () => number;
};

/** The replay run a mailbox's first-poll backlog is posted under. */
const FIRST_POLL = "first-poll";
const isoAt = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** Whether an address header names `address` (To, Cc or Delivered-To: a group or alias delivery). */
const addressedTo = (m: GmailMessage, address: string) => ["To", "Cc", "Delivered-To"].some((h) => mailboxesIn(header(m, h)).includes(address));

/** The calendar file of a message: its `text/calendar` part, inline or an attachment (invite.ics). */
function calendarPart(p: GmailPart | undefined): GmailPart | undefined {
  if (!p) return undefined;
  if (/^(text\/calendar|application\/ics)\b/i.test(p.mimeType ?? "") || /\.ics$/i.test(p.filename ?? "")) if (p.body?.data || p.body?.attachmentId) return p;
  for (const c of p.parts ?? []) {
    const hit = calendarPart(c);
    if (hit) return hit;
  }
  return undefined;
}

export class MailFeed {
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  /** Each account's own labels by id, read when a poll needs them. */
  private labels = new Map<string, Map<string, { name: string; user: boolean }>>();
  /** The resources each account covers, from the last identity lookup that answered (a failed lookup never shrinks the scope). */
  private readonly covered = new Map<string, string[]>();
  private readonly now: () => number;
  /** The accounts in the last scope the kernel accepted: another feed posts an account's events only once it is here. */
  private scoped = new Set<string>();
  inScope(account: string): boolean { return !this.o.scope || this.scoped.has(account); }
  constructor(private readonly o: Deps) { this.now = o.now ?? Date.now; }

  start(everyMs = 20_000) {
    const run = () => void this.poll().catch((err) => this.o.log.warn({ err: String((err as Error).message).slice(0, 200) }, "mail feed poll failed; retried next poll"));
    this.timer = setInterval(run, everyMs);
    this.timer.unref();
    run();
  }
  stop() { if (this.timer) clearInterval(this.timer); }

  private accounts(): { mail: Mailboxes; names: string[] } | undefined {
    const mail = this.o.mail();
    return mail ? { mail, names: [mail.primary, ...mail.accounts().filter((x) => x !== mail.primary)] } : undefined;
  }

  /** The agent addresses each account is the mailbox of; an address whose owner can't be told yet is `unknown` (a message to it waits). */
  private async ownership(names: string[]): Promise<{ mine: Map<string, Address[]>; unknown: Set<string> }> {
    const mine = new Map<string, Address[]>(), unknown = new Set<string>();
    for (const a of this.o.addresses) {
      try {
        const own = await this.o.identities.owner(names, a.address);
        if (own) mine.set(own.account, [...(mine.get(own.account) ?? []), a]);
        else this.o.log.warn({ address: a.address }, "no connected Google account can send as this agent address (not a verified send-as alias); skipped");
      } catch (err) {
        unknown.add(a.address);
        this.o.log.warn({ address: a.address, err: String((err as Error).message).slice(0, 200) }, "agent address ownership unknown; mail to it waits");
      }
    }
    return { mine, unknown };
  }

  async poll(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const all = this.accounts();
      if (!all) return;
      const now = this.now();
      const { mine, unknown } = await this.ownership(all.names);
      for (const [account, list] of mine) {
        this.covered.set(account, list.map((a) => `${account}:${a.address}`));
        for (const a of list) if (this.o.state.start(a.address) === undefined) this.o.state.setStart(a.address, now); // a new address starts now: old mail is never replayed to its agent
      }
      // The scope is every connected mailbox and the agent addresses read: stated from what is connected, never from which polls
      // worked, and before any of their items is posted (a reader scans past a row outside its scope for good).
      if (all.names.length && this.o.scope && !(await this.o.scope([...all.names, ...all.names.flatMap((n) => this.covered.get(n) ?? [])]))) {
        this.o.log.warn({}, "the kernel didn't take the mail feed's scope; polled next time");
        return;
      }
      this.scoped = new Set(all.names);
      for (const account of all.names) {
        const ws = all.mail.workspace(account);
        if (!ws) continue;
        this.labels.delete(account);
        try { await this.pollAccount(account, ws, mine.get(account) ?? [], unknown, now); } catch (err) {
          this.o.log.warn({ account, err: String((err as Error).message).slice(0, 200), ...(err instanceof GoogleAuthError ? { auth: true } : {}) }, "mail feed poll failed; retried next poll");
        }
      }
    } finally { this.running = false; }
  }

  // ------------------------------------------------------------------------------------------------ one mailbox

  private async pollAccount(account: string, ws: Workspace, mine: Address[], unknown: Set<string>, now: number): Promise<void> {
    const saved = this.o.state.history(account);
    if (!saved) return this.first(account, ws, mine, unknown, now);

    // Every page of History after the saved id: nothing is saved until the last one has been read and posted.
    type Item = { at: "message"; ref: GmailRef } | { at: "labels"; record: string; ref: GmailRef; added: Set<string>; removed: Set<string> };
    const items: Item[] = [];
    let page: string | undefined, terminal: string | undefined;
    do {
      const r = await ws.gmailHistory(saved.id, page);
      if (r === "expired") return this.expired(account, ws, mine, unknown, saved.at, now);
      for (const rec of r.history ?? []) {
        for (const x of rec.messagesAdded ?? []) items.push({ at: "message", ref: x.message });
        // One message's label changes in one record are one change.
        const byMessage = new Map<string, Extract<Item, { at: "labels" }>>();
        for (const [list, key] of [[rec.labelsAdded, "added"], [rec.labelsRemoved, "removed"]] as const)
          for (const x of list ?? []) {
            const c = byMessage.get(x.message.id) ?? { at: "labels" as const, record: rec.id, ref: x.message, added: new Set<string>(), removed: new Set<string>() };
            for (const l of x.labelIds ?? []) c[key].add(l);
            byMessage.set(x.message.id, c);
          }
        items.push(...byMessage.values());
      }
      if (r.historyId) terminal = r.historyId;
      page = r.nextPageToken;
    } while (page);
    terminal ??= saved.id;

    const messages = await this.fetch(ws, [...new Set(items.filter((i) => i.at === "message").map((i) => i.ref.id))]);
    const events: FeedEvent[] = [];
    for (const i of items) {
      if (i.at === "message") {
        const m = messages.get(i.ref.id);
        if (m) events.push(...(await this.eventsFor(account, ws, m, { agents: true, mine, unknown })));
        // Delivered already labelled `Aiden` (a Gmail filter): the label is a change too, so Intake files it as it does a label added later.
        const known = await this.labelsOf(account, ws);
        const aiden = new Set((m?.labelIds ?? []).filter((l) => known.get(l)?.user && known.get(l)!.name.toLowerCase() === "aiden"));
        if (m && aiden.size) { const e = await this.labelChange(account, ws, "new", { id: m.id, threadId: m.threadId, labelIds: m.labelIds }, aiden, new Set()); if (e) events.push(e); }
      } else {
        const e = await this.labelChange(account, ws, i.record, i.ref, i.added, i.removed);
        if (e) events.push(e);
      }
    }
    await this.commit(account, events, terminal, now);
  }

  /** The first poll of a mailbox: where it starts (its current History id), the threads already labelled Aiden, and any agent-address mail the old poller had not reached. */
  private async first(account: string, ws: Workspace, mine: Address[], unknown: Set<string>, now: number): Promise<void> {
    const profile = await ws.gmailProfile();
    const events: FeedEvent[] = [];
    const labels = await this.labelsOf(account, ws);
    const aiden = [...labels].find(([, l]) => l.user && l.name.toLowerCase() === "aiden");
    if (aiden) {
      for (const t of (await ws.gmailLabelledThreads(aiden[0])).slice(0, SEED_MAX))
        events.push({ connection: "google_workspace", resource: account, id: `${account}:${t}:label:seed`, object: `${account}:${t}`, kind: "label_change", labels: [aiden[1].name], bot: false, url: this.o.link(t, account), thread: t, data: { added: [aiden[1].name], removed: [] } });
    }
    // Up to the profile read only (whole seconds, Gmail's grain): later mail is the History poll's, live, and a listed copy
    // would shadow it as seen.
    const before = ` before:${Math.floor(this.now() / 1000)}`;
    const gaps: string[] = [];
    // Agent-address mail the old poller had not reached: live, as that poller would have delivered it (its summons included).
    const since = mine.map((a) => this.o.state.legacyCursor(a.address)).filter((x): x is number => x !== undefined);
    if (since.length && mine.length) {
      const r = await this.listed(account, ws, Math.min(...since) - OVERLAP_MS, { agents: true, mine, unknown }, ` ${agentQuery(mine.map((a) => a.address))}${before}`);
      events.push(...r.events);
      if (!r.complete) gaps.push(`agent-address mail since ${isoAt(Math.min(...since) - OVERLAP_MS)}`);
    }
    // The rest of the mailbox since the retired inbox feed's last read: history, posted as a replay (run `first-poll`), so it never
    // summons and no live routine acts on it, while Intake's reader still settles each item through its rules.
    const inbox = this.o.legacyInbox?.(account);
    if (inbox !== undefined) {
      const r = await this.listed(account, ws, inbox - OVERLAP_MS, { agents: false, mine: [], unknown: new Set() }, `${mine.length ? ` -${agentQuery(mine.map((a) => a.address))}` : ""}${before}`);
      events.push(...r.events.map((e) => ({ ...e, replay: FIRST_POLL })));
      if (!r.complete) gaps.push(`the mailbox since ${isoAt(inbox - OVERLAP_MS)}`);
    }
    await this.commit(account, events, profile.historyId, now, gaps.length ? () => this.o.gap("gmail_feed", account, `The first Gmail poll of ${account} listed ${gaps.join(" and ")} only in part: older mail in that window was not read`) : undefined);
  }

  /** Gmail no longer holds the saved History id: current id first, then the listing, then the gap, then the new id. */
  private async expired(account: string, ws: Workspace, mine: Address[], unknown: Set<string>, savedAt: number | undefined, now: number): Promise<void> {
    const profile = await ws.gmailProfile();
    const from = (savedAt ?? now - FALLBACK_LOOKBACK_MS) - OVERLAP_MS;
    const r = await this.listed(account, ws, from, { agents: true, mine, unknown });
    await this.commit(account, r.events, profile.historyId, now, () => this.o.gap("gmail_feed", account, `Gmail History expired for ${account}: re-listed the mail since ${isoAt(from)} (${r.complete ? "complete" : "incomplete: older mail in that window was not read"}); label changes in the gap are lost`));
  }

  /** Posts the events not posted before, then (after `between`) marks them seen and saves the History id, in one write. A pass with no `between` recorded no gap, so once the events are posted and the id saved it is gmail_feed's recovery: a normal pass row. */
  private async commit(account: string, events: FeedEvent[], historyId: string, now: number, between?: () => Promise<void>): Promise<void> {
    const fresh = this.fresh(events);
    await this.o.post(fresh);
    await between?.();
    this.o.state.batch(() => {
      for (const e of fresh) this.o.state.markSeen(e.id, now);
      this.o.state.setHistory(account, historyId, now);
    });
    if (!between) await this.o.pass("gmail_feed", account);
  }
  private fresh(events: FeedEvent[]): FeedEvent[] {
    const ids = new Set<string>();
    return events.filter((e) => !this.o.state.seen(e.id) && !ids.has(e.id) && ids.add(e.id));
  }

  // ------------------------------------------------------------------------------------------------ reconcile

  /**
   * Replays the mail since `since` (an ISO instant or ms) as events of the run `run`: their original ids, so a consumer settles each
   * object once. Mail to an agent's address is left to the live path (a replay never summons). `complete` is false when a mailbox's
   * listing was cut (too much mail, the time budget) or could not be read: that is a recorded gap.
   */
  async reconcile(since: string | number, run: string): Promise<{ posted: number; complete: boolean }> {
    const from = typeof since === "number" ? since : Date.parse(since);
    if (!Number.isFinite(from)) throw new Error("since is not a time");
    const all = this.accounts();
    if (!all) throw new Error("no Google account is connected");
    const exclude = this.o.addresses.length ? ` -${agentQuery(this.o.addresses.map((a) => a.address))}` : "";
    const until = this.now() + RECONCILE_BUDGET_MS;
    let posted = 0, complete = true;
    for (const account of all.names) {
      const ws = all.mail.workspace(account);
      if (!ws) continue;
      this.labels.delete(account);
      try {
        const r = await this.listed(account, ws, from, { agents: false, mine: [], unknown: new Set(), replay: run }, exclude, until);
        await this.o.post(r.events);
        posted += r.events.length;
        if (!r.complete) { complete = false; await this.o.gap("gmail_feed", account, `reconcile ${run} for ${account} read only part of the mail since ${isoAt(from)}`); }
      } catch (err) {
        complete = false;
        await this.o.gap("gmail_feed", account, `reconcile ${run} for ${account} failed: ${String((err as Error).message).slice(0, 200)}`);
      }
    }
    return { posted, complete };
  }

  // ------------------------------------------------------------------------------------------------ messages as events

  /** The mail since `from` (ms), oldest first, as events; `complete` false when the listing or the time ran out before all of it was read. */
  private async listed(account: string, ws: Workspace, from: number, o: Classify, extra = "", until = Number.POSITIVE_INFINITY): Promise<{ events: FeedEvent[]; complete: boolean }> {
    const q = `after:${Math.max(0, Math.floor(from / 1000))} -in:drafts${extra}`;
    const listing = await ws.gmailIds(q, o.replay ? RECONCILE_MAX : LIST_MAX, (o.replay ? RECONCILE_MAX : LIST_MAX) / 100, 100);
    let complete = listing.complete;
    const ids = listing.ids.reverse();
    const events: FeedEvent[] = [];
    for (let i = 0; i < ids.length; i += FETCH_AT_ONCE) {
      if (this.now() >= until) { complete = false; break; }
      const got = await this.fetch(ws, ids.slice(i, i + FETCH_AT_ONCE));
      for (const id of ids.slice(i, i + FETCH_AT_ONCE)) {
        const m = got.get(id);
        if (m) events.push(...(await this.eventsFor(account, ws, m, o)));
      }
    }
    return { events, complete };
  }

  /** Messages by id (full), up to FETCH_AT_ONCE reads in flight; one that is gone is left out. */
  private async fetch(ws: Workspace, ids: string[]): Promise<Map<string, GmailMessage>> {
    const out = new Map<string, GmailMessage>();
    for (let i = 0; i < ids.length; i += FETCH_AT_ONCE)
      await Promise.all(ids.slice(i, i + FETCH_AT_ONCE).map(async (id) => { const m = await ws.gmailMessage(id, "full"); if (m) out.set(id, m); }));
    return out;
  }

  private async labelsOf(account: string, ws: Workspace) {
    let l = this.labels.get(account);
    if (!l) this.labels.set(account, (l = new Map((await ws.gmailLabels()).map((x) => [x.id, { name: x.name, user: x.type === "user" }]))));
    return l;
  }
  /** A message's labels as names: its own labels first, then Gmail's, at most LABELS_MAX. */
  private async namesOf(account: string, ws: Workspace, ids: readonly string[] = []): Promise<string[]> {
    const known = await this.labelsOf(account, ws);
    const all = ids.map((id) => known.get(id) ?? { name: id, user: false });
    return [...all.filter((l) => l.user), ...all.filter((l) => !l.user)].map((l) => l.name.slice(0, 100)).slice(0, LABELS_MAX);
  }

  /** One change to a mailbox's own labels, or nothing when it touched only Gmail's. */
  private async labelChange(account: string, ws: Workspace, record: string, ref: GmailRef, added: Set<string>, removed: Set<string>): Promise<FeedEvent | undefined> {
    if ((ref.labelIds ?? []).some((l) => HIDDEN.has(l))) return undefined;
    const known = await this.labelsOf(account, ws);
    const names = (ids: Set<string>) => [...ids].filter((id) => !added.has(id) || !removed.has(id)).flatMap((id) => (known.get(id)?.user ? [known.get(id)!.name.slice(0, 200)] : [])).slice(0, 20);
    const a = names(added), r = names(removed);
    if (!a.length && !r.length) return undefined;
    return { connection: "google_workspace", resource: account, id: `${account}:${ref.id}:label:${record}`, object: `${account}:${ref.threadId}`, kind: "label_change", labels: await this.namesOf(account, ws, ref.labelIds), bot: false, url: this.o.link(ref.threadId, account), thread: ref.threadId, data: { added: a, removed: r } };
  }

  /** What one message becomes (see the header): its reach events, a calendar reply, or a message; nothing for a draft, spam, trash or our own send. */
  private async eventsFor(account: string, ws: Workspace, m: GmailMessage, o: Classify): Promise<FeedEvent[]> {
    const labels = m.labelIds ?? [];
    if (labels.some((l) => HIDDEN.has(l))) return [];
    const token = header(m, "X-AidenHQ-Token");
    if (agentSend(m) || (token && this.o.state.ours(token))) return [];
    const at = Number(m.internalDate ?? this.now());
    const owner = fromOwner(m), toAgent: FeedEvent[] = [], addressed: string[] = [];
    if (o.agents) {
      for (const a of this.o.addresses) if (o.unknown.has(a.address) && addressedTo(m, a.address)) throw new Error(`mail to ${a.address} while its mailbox is unknown`);
      const claimed = o.mine.filter((a) => addressedTo(m, a.address) && at >= (this.o.state.start(a.address) ?? Number.POSITIVE_INFINITY));
      for (const a of claimed) {
        const e = toEvent(m, account, a, this.o.link, (t) => this.o.state.ours(t));
        if (typeof e === "object") { toAgent.push(e as FeedEvent); addressed.push(a.agent); }
      }
      // An agent's address is the one consumer of mail to it: anyone else's mail is that agent's event, and nothing else. The owner's
      // own sent mail is also their mailbox's `message` (so `cc <teammate>` in it still summons); `data.agent_address` names the
      // agents the address already gave the ask to, so the kernel files each one task.
      if (claimed.length && !owner) return toAgent;
    }
    const who = personOf(header(m, "From"));
    const subject = (header(m, "Subject") ?? "(no subject)").replace(/\s+/g, " ").slice(0, 190);
    const base = { connection: "google_workspace" as const, resource: account, id: `${account}:${m.id}`, author: who.address.slice(0, 200), ...(who.name ? { author_name: who.name.slice(0, 200) } : {}), bot: false as const, url: this.o.link(m.threadId, account), thread: m.threadId, ...(o.replay ? { replay: o.replay } : {}) };
    if (!owner) {
      const reply = await this.calendarReply(m, ws, who.address);
      if (reply) return [{ ...base, kind: "calendar_reply", text: subject, data: reply }];
    }
    const why = automated((n) => header(m, n)), cat = category(labels);
    // The owner's event is their new words alone; anyone else's leads with its subject, then its own words (quoted history cut), so a
    // reply in a summoned thread reaches the task as what was written, not Gmail's truncated snippet.
    const words = ownWords(m.payload), text = owner ? words : `Subject: ${subject}\n\n${words}`;
    return [...toAgent, { ...base, kind: "message", text: text.slice(0, TEXT_MAX), ...(text.length > TEXT_MAX ? { truncated: true as const } : {}), labels: await this.namesOf(account, ws, labels), from_owner: owner,
      data: { cc_only: ccOnly(account, header(m, "To"), header(m, "Cc")), ...(addressed.length ? { agent_address: addressed.slice(0, 20) } : {}), ...(why ? { automated: why } : {}), ...(cat ? { category: cat } : {}), ...(owner ? { from_owner: true, subject } : {}) } }];
  }

  /** The `data` of a calendar_reply when the message carries an iTIP REPLY or COUNTER, else undefined. */
  private async calendarReply(m: GmailMessage, ws: Workspace, sender: string): Promise<Record<string, string | boolean> | undefined> {
    const part = calendarPart(m.payload);
    if (!part || (part.body?.size ?? 0) > ICS_MAX) return undefined;
    const ics = part.body?.data ? b64url(part.body.data) : await ws.gmailAttachment(m.id, part.body!.attachmentId!);
    const t = parseItip(ics.slice(0, ICS_MAX));
    if (!t || t.uid.length > 200) return undefined;
    return { method: t.method, uid: t.uid, ...(t.recurrence_id ? { recurrence_id: t.recurrence_id } : {}), attendee: t.attendee.slice(0, 200), ...(t.response ? { response: t.response } : {}),
      ...(t.start ? { proposed_start: t.start } : {}), ...(t.end ? { proposed_end: t.end } : {}), sender_is_attendee: sender === t.attendee,
      // A short, marker-safe key for this proposal on this occurrence (uids carry `@` and can be long): one task per proposal.
      key: createHash("sha256").update(`${t.uid}\0${t.recurrence_id ?? ""}\0${t.start ?? ""}`).digest("hex").slice(0, 24) };
  }
}

/** How a message is classified: with the agent addresses (the live path) or without (a replay), and the run that replays it. */
type Classify = { agents: boolean; mine: Address[]; unknown: Set<string>; replay?: string };

