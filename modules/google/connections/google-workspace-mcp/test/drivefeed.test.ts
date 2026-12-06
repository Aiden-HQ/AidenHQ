import { expect, it } from "bun:test";
import { GoogleApiError } from "../src/google.js";
import { DriveFeed } from "../src/drivefeed.js";
import type { FeedEvent } from "../src/mailfeed.js";
import { ReachState } from "../src/reach.js";
import type { DriveFile } from "../src/workspace.js";

const file = (id: string, name: string, extra: Partial<DriveFile> = {}): DriveFile => ({ id, name, mimeType: "application/vnd.google-apps.document", version: "7", modifiedTime: "2026-12-03T10:00:00Z", webViewLink: `https://docs.google.com/d/${id}`, ...extra });

/** A recording stub for the warehouse the feed writes to: `gap` and `pass` keep what the feed asked for, and `order` the interleaving with the rest of a poll. */
function warehouse(order: string[] = []) {
  const gaps: { source: string; account: string; why: string }[] = [], passes: { source: string; account: string; token?: string }[] = [];
  let token: (() => string | undefined) | undefined;
  const stub = {
    gaps, passes, order, watchToken: (f: () => string | undefined) => { token = f; },
    gap: async (source: string, account: string, why: string) => void (order.push(`gap:${source}`), gaps.push({ source, account, why })),
    pass: async (source: string, account: string) => void (order.push(`pass:${source}`), passes.push({ source, account, token: token?.() })),
  };
  return stub;
}

/** Two accounts' Changes feeds: `feeds[account]` maps a page token to its page. */
function setup(feeds: Record<string, Record<string, { changes: { fileId: string; file?: DriveFile }[]; nextPageToken?: string; newStartPageToken?: string }>>) {
  const state = new ReachState(), posted: FeedEvent[] = [], started: string[] = [], order: string[] = [];
  const sources = warehouse(order);
  const drive = {
    accounts: () => Object.keys(feeds),
    startPageToken: async (a?: string) => (started.push(a!), "t0"),
    changes: async (token: string, a?: string) => {
      const page = feeds[a!]![token];
      if (!page) throw new GoogleApiError("Google API 400: bad token", 400);
      return page;
    },
    modifiedSince: async () => ({ files: [] as DriveFile[] }),
  };
  const feed = new DriveFeed({ drive: () => drive as never, state, post: async (e) => void (order.push("post"), posted.push(...e)), gap: sources.gap, pass: sources.pass, log: { warn: () => {} } });
  return { feed, state, posted, gaps: sources.gaps, passes: sources.passes, started, order };
}

it("a first poll takes the feed's token and posts nothing; a later change is a drive_file event, folders and trashed files are not", async () => {
  const { feed, state, posted, started } = setup({ "me@x.com": { t0: { changes: [{ fileId: "a", file: file("a", "Weekly sync - Notes by Gemini", { lastModifyingUser: { emailAddress: "Ann@X.com", displayName: "Ann" } }) }, { fileId: "f", file: file("f", "Folder", { mimeType: "application/vnd.google-apps.folder" }) }, { fileId: "t", file: file("t", "Gone", { trashed: true }) }, { fileId: "r" }], newStartPageToken: "t1" } } });
  await feed.poll();
  expect(started).toEqual(["me@x.com"]);
  expect(posted).toEqual([]);
  expect(state.driveToken("me@x.com")).toBe("t0");
  await feed.poll();
  expect(posted).toEqual([{
    connection: "google_workspace", resource: "me@x.com", id: "drive:me@x.com:a:7", kind: "drive_file", object: "a", revision: "7", author: "ann@x.com", author_name: "Ann",
    text: "Weekly sync - Notes by Gemini", bot: false, url: "https://docs.google.com/d/a", thread: "a",
    data: { file_id: "a", account: "me@x.com", mime_type: "application/vnd.google-apps.document", modified_time: "2026-12-03T10:00:00Z" },
  }]);
  expect(state.driveToken("me@x.com")).toBe("t1");
});

it("a secondary account's change is posted under its own address, and a rejected token re-baselines with a gap", async () => {
  const { feed, state, posted, gaps } = setup({ "me@x.com": {}, "other@y.com": { t0: { changes: [{ fileId: "b", file: file("b", "Standup Transcript") }], newStartPageToken: "t1" } } });
  state.setDriveToken("me@x.com", "stale");
  state.setDriveToken("other@y.com", "t0");
  await feed.poll();
  expect(posted.map((e) => [e.resource, e.id, e.text])).toEqual([["other@y.com", "drive:other@y.com:b:7", "Standup Transcript"]]);
  expect(gaps).toHaveLength(1);
  expect(gaps[0]).toMatchObject({ source: "drive_feed", account: "me@x.com" });
  expect(gaps.some((g) => g.source === "gmail_feed")).toBe(false);
  expect(state.driveToken("me@x.com")).toBe("t0");
  expect(state.driveToken("other@y.com")).toBe("t1");
});

it("the primary's changes also reach the warehouse sink once, before the token is saved; a secondary account's do not", async () => {
  const { feed, state } = setup({ "me@x.com": { t0: { changes: [{ fileId: "a", file: file("a", "Doc") }, { fileId: "t", file: file("t", "Gone", { trashed: true }) }], newStartPageToken: "t1" } }, "other@y.com": { t0: { changes: [{ fileId: "b", file: file("b", "Other") }], newStartPageToken: "t1" } } });
  const sunk: [string[], boolean, string | undefined][] = [];
  (feed as unknown as { o: { docs: unknown } }).o.docs = (a: string) => (a === "me@x.com" ? { sync: async (f: DriveFile[], re: boolean) => void sunk.push([f.map((x) => x.id), re, state.driveToken(a)]), cursor: async () => null } : undefined);
  await feed.poll();
  expect(sunk).toEqual([[[], true, undefined]]); // the first poll baselines the warehouse before saving the token it took
  state.setDriveToken("me@x.com", "t0");
  state.setDriveToken("other@y.com", "t0");
  await feed.poll();
  expect(sunk[1]).toEqual([["a", "t"], false, "t0"]);
  expect(state.driveToken("me@x.com")).toBe("t1");
});

it("nothing is posted for an account the kernel's scope doesn't cover yet, and the same changes are read once it does", async () => {
  const { feed, state, posted } = setup({ "me@x.com": { t0: { changes: [{ fileId: "a", file: file("a", "Doc") }], newStartPageToken: "t1" } } });
  let covered = false;
  (feed as unknown as { o: { inScope: unknown } }).o.inScope = () => covered;
  state.setDriveToken("me@x.com", "t0");
  await feed.poll();
  expect([posted.length, state.driveToken("me@x.com")]).toEqual([0, "t0"]);
  covered = true;
  await feed.poll();
  expect([posted.length, state.driveToken("me@x.com")]).toEqual([1, "t1"]);
});

it("keeps the Drive token when the warehouse sink wrote nothing, so the same change is read again once it lands", async () => {
  const { feed, state, posted, passes } = setup({ "me@x.com": { t0: { changes: [{ fileId: "a", file: file("a", "Doc") }, { fileId: "t", file: file("t", "Gone", { trashed: true }) }], newStartPageToken: "t1" } } });
  const sunk: string[][] = [];
  let up = false;
  (feed as unknown as { o: { docs: unknown } }).o.docs = () => ({
    sync: async (f: DriveFile[]) => (sunk.push(f.map((x) => x.id)), up), // false while the warehouse is unreachable: nothing landed
    cursor: async () => null,
  });
  state.setDriveToken("me@x.com", "t0");
  await feed.poll();
  expect(sunk).toEqual([["a", "t"]]);
  expect(state.driveToken("me@x.com")).toBe("t0"); // the page is replayed, not skipped
  expect(passes).toEqual([]); // and no health pass row was written past it
  up = true;
  await feed.poll();
  expect(sunk).toHaveLength(2);
  expect(state.driveToken("me@x.com")).toBe("t1");
  expect(passes).toHaveLength(1);
  expect(posted.map((e) => e.id)).toEqual(["drive:me@x.com:a:7", "drive:me@x.com:a:7"]); // a replayed page is the same event ids
});

it("keeps the warehouse's saved legacy cursor when it cannot be read, instead of pinning the feed to Drive's current token", async () => {
  const { feed, state, started } = setup({ "me@x.com": { t0: { changes: [{ fileId: "a", file: file("a", "Doc") }], newStartPageToken: "t1" }, legacy: { changes: [{ fileId: "a", file: file("a", "Doc") }], newStartPageToken: "t1" } } });
  let reachable = false;
  (feed as unknown as { o: { docs: unknown } }).o.docs = () => ({
    sync: async () => reachable,
    cursor: async () => (reachable ? "legacy" : undefined), // undefined while the warehouse is unreachable
  });
  await feed.poll();
  expect(started).toEqual(["me@x.com"]); // the first position is held for the retry, not saved
  expect(state.driveToken("me@x.com")).toBeUndefined();
  await feed.poll();
  expect(started).toHaveLength(1); // held, not re-taken
  reachable = true;
  await feed.poll();
  expect(state.driveToken("me@x.com")).toBe("t1"); // the legacy page is read once the warehouse answers, then the position advances
});

it("holds the first Drive position across a failed baseline, reads and posts its events anyway, and saves it only once the baseline lands", async () => {
  const { feed, state, posted } = setup({ "me@x.com": { t0: { changes: [{ fileId: "a", file: file("a", "Meet transcript") }], newStartPageToken: "t1" }, t1: { changes: [], newStartPageToken: "t1" } } });
  let up = false, starts = 0;
  (feed as unknown as { o: { docs: unknown } }).o.docs = () => ({ sync: async () => up, cursor: async () => (up ? null : undefined) });
  const drive = (feed as unknown as { o: { drive: () => { startPageToken: (a?: string) => Promise<string> } } }).o.drive();
  const take = drive.startPageToken;
  drive.startPageToken = async (a?: string) => (starts++, take(a)); // Drive's position is taken once, and it is "t0"
  await feed.poll();
  await feed.poll();
  expect([state.driveToken("me@x.com"), starts]).toEqual([undefined, 1]); // held, never saved or re-taken
  expect(posted.map((e) => e.text)).toEqual(["Meet transcript"]); // a warehouse that is down does not stop primary events; the read position advances so the page is not re-posted every poll
  up = true;
  await feed.poll();
  expect(state.driveToken("me@x.com")).toBe("t0"); // the first position, saved only once the baseline landed
  await feed.poll();
  expect(state.driveToken("me@x.com")).toBe("t1");
});

it("writes no baseline and saves no position while the legacy cursor cannot be read, so the edit made in between stays a feed event", async () => {
  const { feed, state, posted } = setup({ "me@x.com": { legacy: { changes: [{ fileId: "a", file: file("a", "Meet transcript") }], newStartPageToken: "t1" }, t0: { changes: [{ fileId: "a", file: file("a", "Meet transcript") }], newStartPageToken: "t1" }, t1: { changes: [], newStartPageToken: "t1" } } });
  let cursorDown = true, syncUp = false;
  const baselines: boolean[] = [];
  (feed as unknown as { o: { docs: unknown } }).o.docs = () => ({
    sync: async (_f: DriveFile[], re: boolean) => (baselines.push(re), re ? syncUp : true),
    cursor: async () => (cursorDown ? undefined : "legacy"),
  });
  await feed.poll();
  syncUp = true; // the shared store recovers before the cursor read does: a baseline now would fold the edit into history
  await feed.poll();
  expect(baselines).toEqual([]); // no sync at all while the legacy position is unknown: nothing may be written before it
  expect(posted.map((e) => e.id)).toEqual(["drive:me@x.com:a:7"]); // the edit is read once from the held position, not re-posted on the next poll
  expect(state.driveToken("me@x.com")).toBeUndefined();
  cursorDown = false;
  await feed.poll();
  expect(baselines).toEqual([false]); // the legacy page is replayed as changes, never folded into a baseline
  expect(state.driveToken("me@x.com")).toBe("t1"); // the replayed page advances the position
});

it("advances an in-memory read position while the cursor stays unknown, so a long outage does not re-read the whole window", async () => {
  const { feed, state, posted } = setup({ "me@x.com": {
    t0: { changes: [{ fileId: "a", file: file("a", "Meet transcript") }], newStartPageToken: "t1" },
    t1: { changes: [{ fileId: "b", file: file("b", "Second transcript") }], newStartPageToken: "t2" },
  } });
  let starts = 0;
  (feed as unknown as { o: { docs: unknown } }).o.docs = () => ({ sync: async () => false, cursor: async () => undefined });
  const drive = (feed as unknown as { o: { drive: () => { startPageToken: (a?: string) => Promise<string> } } }).o.drive();
  const take = drive.startPageToken;
  drive.startPageToken = async (a?: string) => (starts++, take(a));
  await feed.poll();
  await feed.poll();
  expect(posted.map((e) => e.text)).toEqual(["Meet transcript", "Second transcript"]); // each poll reads from the last one's `next`
  expect([state.driveToken("me@x.com"), starts]).toEqual([undefined, 1]); // no position saved, and the first taken only once
});

it("keeps the first replacement Drive token across re-baseline retries, so a change made during the outage is still listed", async () => {
  const { feed, state } = setup({ "me@x.com": { t0: { changes: [{ fileId: "a", file: file("a", "Meet transcript") }], newStartPageToken: "t1" } } });
  let up = false, starts = 0;
  (feed as unknown as { o: { docs: unknown } }).o.docs = () => ({ sync: async () => up, cursor: async () => null });
  const drive = (feed as unknown as { o: { drive: () => { startPageToken: (a?: string) => Promise<string> } } }).o.drive();
  const take = drive.startPageToken;
  drive.startPageToken = async (a?: string) => (starts++, take(a));
  state.setDriveToken("me@x.com", "stale"); // Drive rejects it, and the replacement ("t0") cannot land yet
  await feed.poll();
  await feed.poll();
  expect([state.driveToken("me@x.com"), starts]).toEqual(["stale", 1]); // the replacement is held, not re-taken (a newer one would skip the transcript)
  up = true;
  await feed.poll(); // the re-baseline lands and the first replacement is saved
  expect(state.driveToken("me@x.com")).toBe("t0");
  await feed.poll();
  expect(state.driveToken("me@x.com")).toBe("t1");
});

it("saves no replacement token when Drive rejects one and the re-baseline could not land", async () => {
  const { feed, state } = setup({ "me@x.com": { t0: { changes: [], newStartPageToken: "t1" } } });
  let up = false;
  (feed as unknown as { o: { docs: unknown } }).o.docs = () => ({ sync: async () => up, cursor: async () => null });
  state.setDriveToken("me@x.com", "stale");
  await feed.poll();
  expect(state.driveToken("me@x.com")).toBe("stale"); // the rejected page is read again, its re-baseline still due
  up = true;
  await feed.poll();
  expect(state.driveToken("me@x.com")).toBe("t0");
});

it("a rejected token writes a drive_feed gap and no pass; the next successful poll writes the drive_feed clearing row after the post, the docs sync and the token save", async () => {
  const { feed, state, posted, gaps, passes, order } = setup({ "me@x.com": { t0: { changes: [{ fileId: "a", file: file("a", "Doc") }], newStartPageToken: "t1" } } });
  const sunk: string[] = [];
  const o = (feed as unknown as { o: { docs: unknown; pass: (s: string, a: string) => Promise<void> } }).o;
  o.docs = () => ({ sync: async () => { sunk.push("sync"); order.push("docs"); }, cursor: async () => null });
  o.pass = async (s: string, a: string) => { order.push(`pass:${s}`); passes.push({ source: s, account: a, token: state.driveToken(a) }); };
  state.setDriveToken("me@x.com", "stale");
  await feed.poll(); // the token is rejected: a drive_feed gap, a re-baseline, a fresh token
  expect(gaps.map((g) => g.source)).toEqual(["drive_feed"]);
  expect(passes).toEqual([]);
  expect(order).toEqual(["gap:drive_feed", "docs"]);
  await feed.poll(); // the first poll on the new token posts, syncs and saves it, then writes the clearing row
  expect(posted.map((e) => e.id)).toEqual(["drive:me@x.com:a:7"]);
  expect(sunk).toEqual(["sync", "sync"]);
  expect(passes).toEqual([{ source: "drive_feed", account: "me@x.com", token: "t1" }]);
  expect(order).toEqual(["gap:drive_feed", "docs", "post", "docs", "pass:drive_feed"]); // the clearing row after the post and the docs sync (token is t1 when it runs)
  expect(passes).toHaveLength(1);
  state.setDriveToken("me@x.com", "stale");
  await feed.poll(); // rejected again: a second gap, and a gap is never a clearing pass
  expect(gaps.map((g) => g.source)).toEqual(["drive_feed", "drive_feed"]);
  expect(passes).toHaveLength(1);
});
