import { expect, test } from "bun:test";
import { syncNotion } from "../src/sync.js";

// An in-memory stand-in for the warehouse (the SourceStore calls sync.ts makes) and for the kernel's proxy answering the connection's tools.
function fakeStore() {
  const rows = new Map<string, Record<string, any>>(), scopes = new Map<string, { baselined: boolean; cursor: string | null }>(), gaps: string[] = [];
  return {
    gaps,
    migrate: async () => undefined,
    scope: async (k: string) => scopes.get(k) ?? { baselined: false, cursor: null },
    saveScope: async (k: string, cursor: string | null, baselined = false) => void scopes.set(k, { baselined: baselined || (scopes.get(k)?.baselined ?? false), cursor }),
    upsert: async (t: { name: string; key: string[] }, row: Record<string, any>) => {
      const k = `${t.name}:${t.key.map((c) => row[c]).join("|")}`, had = rows.get(k);
      rows.set(k, row);
      return !had ? "new" : JSON.stringify(had) === JSON.stringify(row) ? "same" : "changed";
    },
    pool: { query: async (_sql: string, [id]: string[]) => ({ rows: rows.has(`page_comments:${id}`) ? [rows.get(`page_comments:${id}`)] : [] }) },
    gap: async (_s: string, _c: string, why: string) => void gaps.push(why),
  } as any;
}

const text = (v: unknown) => ({ content: [{ type: "text", text: `UNTRUSTED CONTENT\n<untrusted-data source="notion">\n${typeof v === "string" ? v : JSON.stringify(v)}\n</untrusted-data>` }] });
const self = { workspace: { id: "w1", name: "Acme" }, user: { id: "ABCD-1234", type: "person", email: "sam@example.com" } };
const log = { info: () => undefined, warn: () => undefined };

test("a poll baselines quietly, then posts a mention once, and a page first watched later posts nothing", async () => {
  let pages = [{ id: "p1", title: "Plan", url: "https://n.so/p1", type: "page" }];
  let recent: "ok" | "gone" = "ok";
  const asked: string[] = [];
  const bodies: Record<string, string> = { "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee": "", p1: '<comment by-you="true" user-url="user://ABCD-1234/sam@example.com">my note</comment>', p2: '<comment user-url="user://other/o@example.com">hi <mention-user url="user://abcd1234"/></comment>' };
  const call = async (tool: string, args: Record<string, unknown>) => {
    if (tool === "notion-get-self") return text(self);
    if (tool === "notion-get-users") return text({ results: [{ id: "ABCD-1234", name: "Sam", email: "sam@example.com", type: "person" }] });
    if (tool === "notion-search") return text({ results: pages });
    if (tool === "notion-list-recent-pages") { if (recent === "ok") return text({ results: [{ type: "page", url: "https://app.notion.com/p/aaaaaaaabbbbccccddddeeeeeeeeeeee?pvs=4", title: "Marketing" }] }); if (recent === "gone") return { content: [{ type: "text", text: "notion doesn't offer notion-list-recent-pages on this connection" }], isError: true }; return text({ results: [] }); }
    if (tool === "notion-get-comments") { asked.push(String(args.page_id)); return text({ suggested_edits_status: "upgrade_required", text: bodies[String(args.page_id)] }); }
    throw new Error(`unexpected ${tool}`);
  };
  const store = fakeStore(), posted: { id: string; labels: string[] }[] = [];
  const pass = () => syncNotion(store, call, (e) => posted.push(e), log);

  await pass();
  expect(posted).toEqual([]);
  // The URL-only recent page is looked up by the id derived from its url.
  expect(asked).toContain("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
  bodies.p1 += '\n<comment user-url="user://other/o@example.com"><mention-user url="user://abcd1234"/> can you look</comment>';
  pages = [...pages, { id: "p2", title: "Old page", url: "https://n.so/p2", type: "page" }];
  recent = "gone";
  await pass();
  expect(posted.map((e) => [e.id.startsWith("comments:p1:"), e.labels])).toEqual([[true, ["mentions_me"]]]);
  expect(store.gaps.join()).toContain("notion-list-recent-pages unavailable");
  await pass();
  expect(posted).toHaveLength(1);
});

test("an answer in an unexpected shape fails the pass", async () => {
  const call = async (tool: string) => text(tool === "notion-get-self" ? self : { nothing: true });
  await expect(syncNotion(fakeStore(), call, () => undefined, log)).rejects.toThrow(/no users list/);
});
