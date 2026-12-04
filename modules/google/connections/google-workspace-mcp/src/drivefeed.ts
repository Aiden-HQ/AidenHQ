// Drive as an event source: every connected account's Changes feed, every minute, one `drive_file` event per new or changed file (spec
// 2026-11-30-intake-events-design §2). Like the mail feed, the events go into the module's durable outbox (`post`, main.ts) before the account's
// page token is saved, so a poll that fails anywhere starts again from the same token and a change is never lost; the Changes feed is not the
// eventually consistent files listing, so no timestamp cursor can skip a late-listed file. The first poll of an account (no saved token) only
// takes the feed's current token and posts nothing; a token Drive rejects (400/404) does the same and records a gap.
// The one reader of every account's Changes feed: for the primary account the same changes also go to the src_docs warehouse rows (`docs`, sources.ts docsSink), before the token is saved.
import { GoogleApiError } from "./google.js";
import type { FeedEvent } from "./mailfeed.js";
import type { ReachState } from "./reach.js";
import type { MultiWorkspace } from "./accounts.js";
import type { DriveFile } from "./workspace.js";

const RECONCILE_MAX = 2000;
const FOLDER = "application/vnd.google-apps.folder";
type Log = { warn: (o: object, msg: string) => void };
type Drive = Pick<MultiWorkspace, "accounts" | "startPageToken" | "changes" | "modifiedSince">;

/** The event for one file as an account saw it. The id carries the revision: each edit is its own event, a replay of it the same id. */
export function driveEvent(account: string, f: DriveFile, replay?: string): FeedEvent {
  const rev = f.version ?? f.modifiedTime ?? "";
  const by = f.lastModifyingUser;
  return {
    connection: "google_workspace", resource: account, id: `drive:${account}:${f.id}:${rev}`, kind: "drive_file", object: f.id, ...(rev ? { revision: rev } : {}), ...(replay ? { replay } : {}),
    ...(by?.emailAddress ? { author: by.emailAddress.toLowerCase() } : {}), ...(by?.displayName ? { author_name: by.displayName } : {}),
    text: f.name, bot: false, url: f.webViewLink ?? `https://drive.google.com/open?id=${f.id}`, thread: f.id,
    data: { file_id: f.id, account, ...(f.mimeType ? { mime_type: f.mimeType } : {}), ...(f.modifiedTime ? { modified_time: f.modifiedTime } : {}) },
  };
}

const wanted = (f: DriveFile | undefined): f is DriveFile => !!f && f.mimeType !== FOLDER && !f.trashed;

export class DriveFeed {
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  constructor(private readonly o: { drive: () => Drive | undefined; state: ReachState; post: (events: FeedEvent[]) => Promise<void>; gap: (source: string, account: string, why: string) => Promise<void>; pass: (source: string, account: string) => Promise<void>; log: Log;
    /** The warehouse writer for an account that feeds it (the primary), else undefined: the files a poll's changes carry (trashed and folders included), and whether the account was just (re)baselined. */
    /** Whether the kernel's accepted scope covers the account (the mail feed states it): a reader scans past an event outside it for good, so nothing is posted before. */
    inScope?: (account: string) => boolean;
    docs?: (account: string) => { sync(files: DriveFile[], rebaseline: boolean): Promise<unknown>; cursor(): Promise<string | null> } | undefined }) {}

  start(everyMs = 60_000) {
    const run = () => void this.poll().catch((err) => this.o.log.warn({ err: String((err as Error).message).slice(0, 200) }, "drive feed poll failed; retried next poll"));
    this.timer = setInterval(run, everyMs);
    this.timer.unref();
    run();
  }
  stop() { if (this.timer) clearInterval(this.timer); }

  async poll(): Promise<void> {
    const ws = this.o.drive();
    if (!ws || this.running) return;
    this.running = true;
    try {
      for (const account of ws.accounts()) {
        try { await this.account(ws, account); } catch (err) { this.o.log.warn({ account, err: String((err as Error).message).slice(0, 200) }, "drive feed poll failed for an account; retried next poll"); }
      }
    } finally { this.running = false; }
  }

  private async account(ws: Drive, account: string): Promise<void> {
    const docs = this.o.docs?.(account);
    const saved = this.o.state.driveToken(account) ?? (await docs?.cursor()) ?? undefined;
    if (!saved) {
      const start = await ws.startPageToken(account);
      await docs?.sync([], true);
      return this.o.state.setDriveToken(account, start);
    }
    const events: FeedEvent[] = [], files: DriveFile[] = [];
    let page: string | undefined = saved, next: string | undefined;
    try {
      do {
        const r = await ws.changes(page, account);
        for (const c of r.changes) if (c.file) { files.push(c.file); if (wanted(c.file)) events.push(driveEvent(account, c.file)); }
        next = r.newStartPageToken;
        page = r.nextPageToken;
      } while (page);
    } catch (err) {
      if (!(err instanceof GoogleApiError) || ![400, 404].includes(err.status)) throw err;
      await this.o.gap("drive_feed", account, `Drive rejected ${account}'s changes page token (${err.status}); files changed since are not events`);
      const start = await ws.startPageToken(account);
      await docs?.sync([], true);
      return this.o.state.setDriveToken(account, start);
    }
    if (events.length && this.o.inScope && !this.o.inScope(account)) return void (await docs?.sync(files, false)); // the token stays: the same changes are read again once the scope has the account
    if (events.length) await this.o.post(events);
    await docs?.sync(files, false);
    if (next) this.o.state.setDriveToken(account, next);
    // A normal pass row per successful poll (after the events, the warehouse and the token all landed): the source's health stays
    // fresh, and any gap marker (a rejected token, an incomplete or failed reconcile) is cleared by the first pass after it.
    await this.o.pass("drive_feed", account);
  }

  /** Replays the files modified since `since` (ms) as events of the run `run`, under their live ids; `complete` is false when an account's listing was cut or failed (a recorded gap). */
  async reconcile(since: number, run: string): Promise<{ posted: number; complete: boolean }> {
    const ws = this.o.drive();
    if (!ws) throw new Error("no Google account is connected");
    let posted = 0, complete = true;
    for (const account of ws.accounts()) {
      try {
        const events: FeedEvent[] = [];
        let page: string | undefined, incomplete = false;
        do {
          const r = await ws.modifiedSince(new Date(since).toISOString(), page, account);
          incomplete ||= !!r.incompleteSearch;
          for (const f of r.files) if (wanted(f)) events.push(driveEvent(account, f, run));
          page = r.nextPageToken;
        } while (page && events.length < RECONCILE_MAX);
        if (page || incomplete) { complete = false; await this.o.gap("drive_feed", account, `reconcile ${run} for ${account} read only part of the Drive files since ${new Date(since).toISOString()}`); }
        await this.o.post(events);
        posted += events.length;
      } catch (err) {
        complete = false;
        await this.o.gap("drive_feed", account, `reconcile ${run} for ${account} failed: ${String((err as Error).message).slice(0, 200)}`);
      }
    }
    return { posted, complete };
  }
}
