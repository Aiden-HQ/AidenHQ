import { expect, it } from "bun:test";
import { GoogleApiError } from "../src/google.js";
import { DriveFeed } from "../src/drivefeed.js";
import type { FeedEvent } from "../src/mailfeed.js";
import { ReachState } from "../src/reach.js";
import type { DriveFile } from "../src/workspace.js";

const file = (id: string, name: string, extra: Partial<DriveFile> = {}): DriveFile => ({ id, name, mimeType: "application/vnd.google-apps.document", version: "7", modifiedTime: "2026-12-03T10:00:00Z", webViewLink: `https://docs.google.com/d/${id}`, ...extra });

/** Two accounts' Changes feeds: `feeds[account]` maps a page token to its page. */
function setup(feeds: Record<string, Record<string, { changes: { fileId: string; file?: DriveFile }[]; nextPageToken?: string; newStartPageToken?: string }>>) {
  const state = new ReachState(), posted: FeedEvent[] = [], gaps: string[] = [], started: string[] = [];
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
  const feed = new DriveFeed({ drive: () => drive as never, state, post: async (e) => void posted.push(...e), gap: async (_a, why) => void gaps.push(why), log: { warn: () => {} } });
  return { feed, state, posted, gaps, started };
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
