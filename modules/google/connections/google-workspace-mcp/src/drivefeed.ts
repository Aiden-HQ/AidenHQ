// Drive as an event source: every connected account's Changes feed, every minute, one `drive_file` event per new or changed file (spec
//. Like the mail feed, the events go into the module's durable outbox (`post`, main.ts) before the account's
// page token is saved, so a poll that fails anywhere starts again from the same token and a change is never lost; the Changes feed is not the
// eventually consistent files listing, so no timestamp cursor can skip a late-listed file. The first poll of an account (no saved token) only
// takes the feed's current token and posts nothing; a token Drive rejects (400/404) does the same and records a gap.
// The one reader of every account's Changes feed: for the primary account the same changes also go to the src_docs warehouse rows (`docs`, sources.ts docsSink), before the token is saved.
import { GoogleApiError } from "./google.js";
import type { FeedEvent } from "./mailfeed.js";
import type { ReachState } from "./reach.js";
import type { MultiWorkspace } from "./accounts.js";
import type { DriveFile } from "./workspace.js";

const FOLDER = "application/vnd.google-apps.folder";
type Log = { warn: (o: object, msg: string) => void };
type Drive = Pick<MultiWorkspace, "accounts" | "startPageToken" | "changes" | "modifiedSince">;

/** The event for one file as an account saw it. The id carries the revision: each edit is its own event. */
function driveEvent(account: string, f: DriveFile): FeedEvent {
  const rev = f.version ?? f.modifiedTime ?? "";
  const by = f.lastModifyingUser;
  return {
    connection: "google_workspace", resource: account, id: `drive:${account}:${f.id}:${rev}`, kind: "drive_file", object: f.id, ...(rev ? { revision: rev } : {}),
    ...(by?.emailAddress ? { author: by.emailAddress.toLowerCase() } : {}), ...(by?.displayName ? { author_name: by.displayName } : {}),
    text: f.name, bot: false, url: f.webViewLink ?? `https://drive.google.com/open?id=${f.id}`, thread: f.id,
    data: { file_id: f.id, account, ...(f.mimeType ? { mime_type: f.mimeType } : {}), ...(f.modifiedTime ? { modified_time: f.modifiedTime } : {}) },
  };
}

const wanted = (f: DriveFile | undefined): f is DriveFile => !!f && f.mimeType !== FOLDER && !f.trashed;

export class DriveFeed {
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  /** An account's first Drive position, taken while its baseline has not landed: the retry saves this one, not a later token. */
  private readonly pendingToken = new Map<string, string>();
  /** An account's in-memory read position on the cursor-unknown path: it advances per poll so a warehouse that stays unreachable
   * does not re-read (and re-post) the whole changes window every minute. Discarded once the warehouse answers; the held baseline
   * start (`pendingToken`) stays put, so nothing is lost: Drive's changes before the next read reach a later baseline. */
  private readonly readToken = new Map<string, string>();
  constructor(private readonly o: { drive: () => Drive | undefined; state: ReachState; post: (events: FeedEvent[]) => Promise<void>; gap: (source: string, account: string, why: string) => Promise<void>; pass: (source: string, account: string) => Promise<void>; log: Log;
    /** The warehouse writer for an account that feeds it (the primary), else undefined: the files a poll's changes carry (trashed and folders included), and whether the account was just (re)baselined. */
    /** Whether the kernel's accepted scope covers the account (the mail feed states it): a reader scans past an event outside it for good, so nothing is posted before. */
    inScope?: (account: string) => boolean;
    /** `sync` resolves `false` only when the warehouse was unreachable and nothing landed: the caller then keeps its token. `cursor` is `undefined` while that store is unreachable, not a confirmed empty cursor. */
    docs?: (account: string) => { sync(files: DriveFile[], rebaseline: boolean): Promise<boolean | number | void>; cursor(): Promise<string | null | undefined> } | undefined }) {}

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

  /** Reads every Changes page from `from`: the files it carries (trashed and folders included) and the events. A token Drive rejects (400/404) is reported, not thrown: the caller re-baselines. */
  private async changes(ws: Drive, account: string, from: string): Promise<{ files: DriveFile[]; events: FeedEvent[]; next?: string } | { rejected: number }> {
    const events: FeedEvent[] = [], files: DriveFile[] = [];
    let page: string | undefined = from, next: string | undefined;
    try {
      do {
        const r = await ws.changes(page, account);
        for (const c of r.changes) if (c.file) { files.push(c.file); if (wanted(c.file)) events.push(driveEvent(account, c.file)); }
        next = r.newStartPageToken;
        page = r.nextPageToken;
      } while (page);
    } catch (err) {
      if (!(err instanceof GoogleApiError) || ![400, 404].includes(err.status)) throw err;
      return { rejected: err.status };
    }
    return { files, events, next };
  }

  /** Re-baselines after Drive rejected a token, then saves the first replacement position: a re-baseline that did not land keeps that position for the retry, so the changes it covers are still listed. */
  private async rebaseline(ws: Drive, account: string, docs: { sync(files: DriveFile[], rebaseline: boolean): Promise<boolean | number | void> } | undefined, status: number): Promise<void> {
    await this.o.gap("drive_feed", account, `Drive rejected ${account}'s changes page token (${status}); files changed since are not events`);
    const start = this.pendingToken.get(account) ?? (await ws.startPageToken(account));
    this.pendingToken.set(account, start);
    // The re-baseline must land before its token is saved, or the changes it covers are never listed again.
    if ((await docs?.sync([], true)) === false) return;
    this.pendingToken.delete(account);
    this.o.state.setDriveToken(account, start);
  }

  private async account(ws: Drive, account: string): Promise<void> {
    const docs = this.o.docs?.(account);
    // The warehouse's cursor is only the fallback: with a local token the poll never asks it, so an outage cannot stop events.
    let saved = this.o.state.driveToken(account);
    // Whether the warehouse may still hold a legacy position this reader has not replayed: unknown while it cannot answer. A
    // baseline or a saved token written before that answer would hide the changes between it and Drive's current position.
    let cursorUnknown = false;
    if (!saved && docs) {
      const stored = await docs.cursor();
      if (stored === undefined) cursorUnknown = true; // not a confirmed empty cursor
      else saved = stored ?? undefined;
    }
    if (!saved) {
      // Take Drive's position once and hold it across retries: a token saved before its baseline landed would fold the changes in between into the baseline.
      const start = this.pendingToken.get(account) ?? (await ws.startPageToken(account));
      this.pendingToken.set(account, start);
      if (cursorUnknown) {
        // Primary Drive events do not wait for the warehouse: read and post from an in-memory position that advances per poll, so
        // a long outage does not re-read the whole window each minute (the kernel dedupes replays, but the API load grows), and
        // write neither the saved token nor a baseline, so a legacy cursor still wins once the warehouse answers. A position Drive
        // rejects is taken anew: the baseline that follows covers whatever it skipped.
        const from = this.readToken.get(account) ?? start;
        const got = await this.changes(ws, account, from);
        if ("rejected" in got) { this.readToken.delete(account); this.pendingToken.delete(account); return; }
        if (got.events.length && !(this.o.inScope && !this.o.inScope(account))) await this.o.post(got.events);
        if (got.next) this.readToken.set(account, got.next);
        return;
      }
      if ((await docs?.sync([], true)) === false) return;
      this.pendingToken.delete(account);
      return this.o.state.setDriveToken(account, start);
    }
    const got = await this.changes(ws, account, saved);
    if ("rejected" in got) return this.rebaseline(ws, account, docs, got.rejected);
    const { events, files, next } = got;
    if (events.length && this.o.inScope && !this.o.inScope(account)) return void (await docs?.sync(files, false)); // the token stays: the same changes are read again once the scope has the account
    if (events.length) await this.o.post(events);
    // The warehouse sink reports `false` when it wrote nothing (it is unreachable): the page is not lost, so its token stays and
    // the next poll reads the same page again (the events are the same ids, which the outbox and the kernel deduplicate).
    if ((await docs?.sync(files, false)) === false) return;
    if (next) this.o.state.setDriveToken(account, next);
    // A page that landed needs no held position; the warehouse answers now, so the cursor-unknown read position is spent too.
    this.pendingToken.delete(account);
    this.readToken.delete(account);
    // A normal pass row per successful poll (after the events, the warehouse and the token all landed): the source's health stays
    // fresh, and any gap marker (a rejected token) is cleared by the first pass after it.
    await this.o.pass("drive_feed", account);
  }
}
