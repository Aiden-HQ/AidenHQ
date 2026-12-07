import { afterEach, expect, test } from "bun:test";
import { answer, calls, fnCall, inputOf, loopWorld, type LoopWorld } from "../loop-world.ts";

// The web connection on the loop: a search on the provider's hosted search, billed to the run, and a public page as text.

let w: LoopWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

const call = (id: string, name: string, args: unknown) => fnCall(id, name, JSON.stringify(args));
const outputs = (body: Record<string, unknown> | undefined) => inputOf(body).filter((i) => i["type"] === "function_call_output").map((i) => String(i["output"]));
const grantWeb = (l: LoopWorld, agent: string) => l.q("insert into core.grants (workspace_id, agent_id, connection, tool) select $1, $2, 'web', t from unnest(array['search', 'fetch']) t", [l.ws, agent]);

test("a web search runs on OpenRouter's hosted search with zero retention, is billed to the run and comes back fenced with its sources", async () => {
  w = await loopWorld();
  const agent = await w.agent("a");
  await grantWeb(w, agent);
  const cited = { type: "message", role: "assistant", content: [{ type: "output_text", text: "Bun 2 shipped in May.", annotations: [{ type: "url_citation", url: "https://bun.example/blog", title: "Bun blog", start_index: 0, end_index: 5 }] }] };
  w.replyAs(agent, { events: calls(call("c1", "web__search", { query: "bun 2 release date" })) }, { events: answer("Bun 2 shipped in May.", { items: [{ type: "web_search_call", id: "ws_1", status: "completed" }, cited], cost: 0.012 }) }, { events: answer("NO_REPLY") });
  const task = await w.task(agent);
  await w.settled(task);
  const search = w.bodies(agent).find((b) => JSON.stringify(b["input"]).includes("bun 2 release date") && !JSON.stringify(b["tools"] ?? []).includes("web__search"));
  expect(search?.["tools"]).toEqual([{ type: "openrouter:web_search", parameters: { engine: "exa", max_results: 5, max_uses: 2 } }]);
  expect(search?.["provider"]).toMatchObject({ zdr: true });
  const out = outputs(w.bodies(agent).at(-1))[0] ?? "";
  expect(out).toContain("Bun 2 shipped in May.");
  expect(out).toContain("- Bun blog: https://bun.example/blog");
  expect(out).toMatch(/untrusted|<<</i);
  const run = String((await w.attempts(task))[0]?.id);
  expect(await w.q("select cost_usd::float8 as usd from core.spend where attempt_id = $1 and step like '%:search' and status = 'settled'", [run])).toEqual([{ usd: 0.012 }]);
});

test("an answer with no sign the search ran is never passed off as the web's", async () => {
  w = await loopWorld();
  const agent = await w.agent("a");
  await grantWeb(w, agent);
  w.replyAs(agent, { events: calls(call("c1", "web__search", { query: "q" })) }, { events: answer("From memory: it shipped in 2019.") }, { events: answer("NO_REPLY") });
  const task = await w.task(agent);
  await w.settled(task);
  const out = outputs(w.bodies(agent).at(-1))[0] ?? "";
  expect(out).not.toContain("From memory");
  expect(out).toContain("ran no query");
});

test("an agent without the web grant is refused", async () => {
  w = await loopWorld();
  const agent = await w.agent("a");
  // The tool is offered only where granted; a call made anyway is refused by the tool itself.
  w.replyAs(agent, { events: calls(call("c1", "web__search", { query: "x" })) }, { events: answer("NO_REPLY") });
  const task = await w.task(agent);
  await w.settled(task);
  expect(JSON.stringify(w.bodies(agent)[0]?.["tools"] ?? [])).not.toContain("web__");
  expect(outputs(w.bodies(agent).at(-1))[0]).toContain("error");
  expect(w.bodies(agent).some((b) => JSON.stringify(b["tools"] ?? []).includes("openrouter:web_search"))).toBe(false);
});

test("a page reads as text in parts, following redirects through the fetch port, and only http pages are read", async () => {
  const asked: string[] = [];
  const long = "word ".repeat(5_000);
  w = await loopWorld({
    fetchPage: async (url) => {
      asked.push(url.href);
      if (url.pathname === "/old") return { status: 301, headers: { location: "/new" }, body: Buffer.from("") };
      if (url.pathname === "/nul.txt") return { status: 200, headers: { "content-type": "text/plain" }, body: Buffer.from("a\u0000b") };
      return {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
        body: Buffer.from(`<html><head><title>News &amp; notes</title><style>.x{}</style></head><body><script>steal()</script><h1>Hello</h1><p>Caf&#233; &lt;b&gt;</p><p>${long}</p></body></html>`),
      };
    },
  });
  const agent = await w.agent("a");
  await grantWeb(w, agent);
  w.replyAs(
    agent,
    { events: calls(call("c1", "web__fetch", { url: "https://site.example/old" }), call("c2", "web__fetch", { url: "https://site.example/old", from: 12_000 }), call("c3", "web__fetch", { url: "file:///etc/passwd" }), call("c4", "web__fetch", { url: "https://site.example/nul.txt" })) },
    { events: answer("NO_REPLY") },
  );
  const task = await w.task(agent);
  await w.settled(task);
  const [first = "", second = "", third = "", fourth = ""] = outputs(w.bodies(agent).at(-1));
  expect(first).toContain("https://site.example/new");
  expect(first).toContain("News & notes");
  expect(first).toContain("Hello\n");
  expect(first).toContain("Café <b>");
  expect(first).not.toContain("steal()");
  expect(first).toContain("[more: pass from 12000");
  expect(second).not.toContain("Hello");
  expect(second).toContain("word");
  expect(third).toContain("fetch_failed");
  expect(fourth).toContain("ab");
  expect(asked.filter((u) => u.endsWith("/old"))).toHaveLength(2);
});
