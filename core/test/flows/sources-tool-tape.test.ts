import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openTape, withToolTape } from "../../src/sources/index.ts";

// An MCP-backed source reads its vendor through its own connection's tools, not the kernel's HTTP request: the tool
// read is taped beside it, in the same format and with the same masking.

const TOKEN = "cursor-0123456789abcdef";
const SECRET = "key-0123456789abcdef-secret";

// A vendor that pages by a cursor token it hands out and answers a page's records in order.
function vendor() {
  const seen: string[] = [];
  const read = async (_connection: string, tool: string, args: unknown) => {
    seen.push(`${tool} ${JSON.stringify(args)}`);
    const cursor = typeof args === "object" && args !== null && "cursor" in args ? String(args.cursor) : undefined;
    return cursor === TOKEN ? { kind: "ok", result: { issues: [{ id: "b" }] } } : { kind: "ok", result: { issues: [{ id: "a" }], endCursor: TOKEN } };
  };
  return { seen, read };
}

const walk = async (read: (c: string, t: string, a: unknown) => Promise<unknown>) => {
  const first = await read("linear", "list_issues", { limit: 50, api_key: SECRET });
  const next = typeof first === "object" && first !== null && "result" in first && typeof first.result === "object" && first.result !== null && "endCursor" in first.result ? first.result.endCursor : undefined;
  return [first, await read("linear", "list_issues", { limit: 50, api_key: SECRET, cursor: next })];
};

test("a tool read records without its credentials and replays with no vendor", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "ahq-tooltape-")), "t.ndjson");
  const live = vendor();
  const rec = openTape({ record: path });
  const recorded = await walk(withToolTape(live.read, rec));
  rec.close();
  expect(readFileSync(path, "utf8")).not.toContain(SECRET);
  const replay = openTape({ replay: path });
  const none = vendor();
  const replayed = await walk(withToolTape(none.read, replay));
  expect(none.seen).toEqual([]);
  expect(JSON.stringify(replayed[1])).toBe(JSON.stringify(recorded[1]));
  expect(replay.unused()).toEqual([]);
});

test("an unrecorded read fails, naming it", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "ahq-tooltape-")), "t.ndjson");
  const rec = openTape({ record: path });
  await withToolTape(vendor().read, rec)("linear", "list_issues", { limit: 50 });
  rec.close();
  await expect(withToolTape(vendor().read, openTape({ replay: path }))("linear", "list_projects", {})).rejects.toThrow(/tool linear\.list_projects/);
});

test("a credential a vendor echoes is masked in the recorded answer", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "ahq-tooltape-")), "t.ndjson");
  const rec = openTape({ record: path });
  const echo = async (_c: string, _t: string, args: unknown) => ({ kind: "failed", error: `bad request ${JSON.stringify(args)}` });
  await withToolTape(echo, rec)("linear", "list_issues", { limit: 1, api_key: SECRET });
  rec.close();
  expect(readFileSync(path, "utf8")).not.toContain(SECRET);
});

// Two scopes read concurrently; the recording had `issues` finish before `changelog` read what it stored. A replay answers at once,
// so `changelog` can ask first: replayed in order it waits for its turn, and gets the answer recorded for it, not `issues`'.
test("an in-order replay holds a call until the calls recorded before it were asked", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "ahq-tape-")), "jira.tools.ndjson");
  const rec = openTape({ record: path });
  const live = withToolTape(async (_c, tool, args) => ({ tool, args }), rec);
  for (const [tool, n] of [["search", 1], ["search", 2], ["changelog", 1]] as const) await live("jira", tool, { n });
  rec.close();

  const order: string[] = [];
  const play = withToolTape(async () => {
    throw new Error("no live read");
  }, openTape({ replay: path, inOrder: true }));
  const ask = async (tool: string, n: number) => void order.push(`${tool}${n}:${JSON.stringify(await play("jira", tool, { n }))}`);
  // The later-recorded read is asked first.
  await Promise.all([ask("changelog", 1), ask("search", 1).then(() => ask("search", 2))]);
  expect(order.map((o) => o.split(":")[0])).toEqual(["search1", "search2", "changelog1"]);

  // Without the order, the same race answers the later read first.
  const loose = withToolTape(async () => {
    throw new Error("no live read");
  }, openTape({ replay: path }));
  const got: string[] = [];
  await Promise.all([loose("jira", "changelog", { n: 1 }).then(() => got.push("changelog")), loose("jira", "search", { n: 1 }).then(() => got.push("search"))]);
  expect(got).toEqual(["changelog", "search"]);
});

test("an in-order replay that is never asked for an earlier line fails naming it", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "ahq-tape-")), "jira.tools.ndjson");
  const rec = openTape({ record: path });
  const live = withToolTape(async () => ({}), rec);
  await live("jira", "search", {});
  await live("jira", "changelog", {});
  rec.close();
  const play = withToolTape(async () => ({}), openTape({ replay: path, inOrder: true, waitMs: 50 }));
  await expect(play("jira", "changelog", {})).rejects.toThrow(/waited 50 ms for tool jira\.search/);
});
