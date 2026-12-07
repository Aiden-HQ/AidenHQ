import { defineModule, type HostApi } from "@aidenhq/core-sdk";

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : "");

const decl = {
  name: "listed",
  tables: [{ name: "item", key: ["id"], cols: { id: "text", title: "text", updated_at: "timestamptz" }, announce: { kind: "item", resource: "id" }, requiredBy: ["lister"] }],
  cursor: "time",
  overlapMs: 0,
  historyDays: 0,
  everyMs: 60_000,
};

// Lists items changed since the cursor, one vendor page per fetch; the vendor's `next` is the page cursor.
async function fetchPage(input: unknown, ctx: HostApi) {
  const i = isMap(input) ? input : {};
  const from = isMap(i.from) ? i.from : {};
  const since = str(from.since);
  const page = str(from.page);
  const url = `https://vendor.test/api/items?since=${encodeURIComponent(since)}${page ? `&page=${encodeURIComponent(page)}` : ""}`;
  const res = await ctx.http.fetch({ url, credential: true });
  const body: unknown = JSON.parse(res.body);
  const b = isMap(body) ? body : {};
  const items = (Array.isArray(b.items) ? b.items : []).filter(isMap).map((x) => ({ at: str(x.updated_at), table: "item", row: { id: str(x.id), title: str(x.title), updated_at: str(x.updated_at) } }));
  const next = str(b.next);
  const high = str(b.high) || since;
  return { page: { items, done: !next, next: next ? { kind: "time", high: since, page: next } : { kind: "time", high } } };
}

export default defineModule({
  ops: {
    source: (rest, input, ctx) => {
      const op = rest.slice(rest.indexOf(".") + 1);
      if (op === "decl") return { decl };
      if (op === "scopes") return [{ scope: "all", retire: "keep", requiredBy: ["lister"] }];
      if (op === "start") return { kind: "time", high: str(isMap(input) ? input.since : "") === "now" ? str(isMap(input) ? input.now : "") : str(isMap(input) ? input.since : "") };
      if (op === "fetch") return fetchPage(input, ctx);
      throw new Error(`no op ${op}`);
    },
  },
});
