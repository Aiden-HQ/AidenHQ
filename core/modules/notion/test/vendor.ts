// A synthetic Notion workspace, hand-built from the documented tool shapes and the legacy module's own test fixtures.
export const T0 = new Date("2026-12-06T12:00:00Z");
type Obj = Record<string, unknown>;

const SELF = { workspace: { id: "w1", name: "Acme" }, user: { id: "ABCD-1234", type: "person", email: "sam@example.com" } };

export function notionVendor() {
  let pages: Obj[] = [{ id: "p1", title: "Plan", url: "https://n.so/p1", type: "page" }];
  let recent: "ok" | "gone" = "ok";
  let paged = false;
  const bodies: Record<string, string> = {
    "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee": "",
    p1: '<comment by-you="true" user-url="user://ABCD-1234/sam@example.com">my note</comment>',
    p2: '<comment user-url="user://other/o@example.com">hi <mention-user url="user://abcd1234"/></comment>',
  };
  return {
    asked: new Array<string>(),
    answer(tool: string, args: Obj): unknown {
      switch (tool) {
        case "notion-get-self":
          return SELF;
        case "notion-get-users":
          return { results: [{ id: "ABCD-1234", name: "Sam", email: "sam@example.com", type: "person" }] };
        case "notion-search":
          return { results: pages };
        case "notion-list-recent-pages":
          if (recent === "gone") throw new Error("notion doesn't offer notion-list-recent-pages on this connection");
          if (paged && args.cursor === "c2") return { results: [{ type: "page", url: "https://app.notion.com/p/Roadmap-11111111222233334444555555555555", title: "Roadmap" }] };
          return { results: [{ type: "page", url: "https://app.notion.com/p/aaaaaaaabbbbccccddddeeeeeeeeeeee?pvs=4", title: "Marketing" }], ...(paged ? { nextCursor: "c2" } : {}) };
        case "notion-get-comments":
          this.asked.push(String(args.page_id));
          return { suggested_edits_status: "upgrade_required", text: bodies[String(args.page_id)] };
        default:
          throw new Error(`unexpected ${tool}`);
      }
    },
    // The recent list continues on a second page (`nextCursor`).
    paged() {
      paged = true;
    },
    // `n` watched pages, more than one pass reads comments for.
    many(n: number) {
      pages = Array.from({ length: n }, (_, k) => ({ id: `m${k}`, title: `Page ${k}`, url: `https://n.so/m${k}`, type: "page" }));
      for (const p of pages) bodies[String(p.id)] = "";
      recent = "gone";
    },
    // After the first pass: a colleague mentions the owner on a watched page, a page first watched now holds an old mention, and the recent list is gone.
    changed() {
      bodies.p1 += '\n<comment user-url="user://other/o@example.com"><mention-user url="user://abcd1234"/> can you look</comment>';
      pages = [...pages, { id: "p2", title: "Old page", url: "https://n.so/p2", type: "page" }];
      recent = "gone";
    },
  };
}
