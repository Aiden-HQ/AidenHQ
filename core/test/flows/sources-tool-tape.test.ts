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
