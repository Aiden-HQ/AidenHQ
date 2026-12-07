import { expect, test } from "bun:test";
import { authorize, checkRead, parseRoute, plainPath, type ApiDecl } from "../../src/runtime/index.ts";

// The rules for an agent's calls into an app's own API, from the legacy apps-mcp api.test.ts: who may call, under which paths and
// methods, and what `app_query` may read.

const app: ApiDecl = {
  name: "tracker",
  api: { callers: ["bot", { agent: "scoped", paths: ["POST /api/agent/items/{id}/close", "/api/agent/notes"] }], paths: ["/api/agent"], member_paths: ["/api/public"], reads: ["/api/read"] },
};
const refused = (f: () => void) => {
  try {
    f();
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  return undefined;
};

test("only a listed caller calls, and only under the app's paths", () => {
  expect(refused(() => authorize(app, "bot", "/api/agent/items", "POST"))).toBeUndefined();
  expect(refused(() => authorize(app, "bot", "/api/agentx", "POST"))).toContain("isn't under tracker's agent API paths");
  expect(refused(() => authorize(app, "bot", "/api/public/x", "POST"))).toContain("isn't under");
  expect(refused(() => authorize(app, "stranger", "/api/agent/items", "POST"))).toContain("may not call tracker's API (callers: bot, scoped)");
  expect(refused(() => authorize(app, "", "/api/agent/items", "POST"))).toContain("this agent may not call");
  expect(refused(() => authorize({ name: "plain" }, "bot", "/api/agent", "GET"))).toContain("has no agent API");
});

test("a caller held to one exact route reaches that method on that route and nothing near it", () => {
  const scoped = (path: string, method: string, role?: "admin" | "member") => refused(() => authorize(app, "scoped", path, method, role));
  expect(scoped("/api/agent/items/7/close", "POST")).toBeUndefined();
  expect(scoped("/api/agent/items/7/close", "GET")).toContain("caller's own paths");
  expect(scoped("/api/agent/items/7/open", "POST")).toContain("caller's own paths");
  expect(scoped("/api/agent/items//close", "POST")).toContain("bad path");
  expect(scoped("/api/agent/items/7/close/extra", "POST")).toContain("caller's own paths");
  // A bare path in the caller's own list is a prefix on a segment boundary, for any method.
  expect(scoped("/api/agent/notes/3", "DELETE")).toBeUndefined();
  expect(scoped("/api/agent/notesx", "GET")).toContain("caller's own paths");
});

test("a member request keeps the caller gate, and the app's member paths widen only a plain caller within its grant", () => {
  expect(refused(() => authorize(app, "bot", "/api/public/x", "POST", "member"))).toBeUndefined();
  expect(refused(() => authorize(app, "stranger", "/api/public/x", "POST", "member"))).toContain("may not call");
  // An object caller keeps its own routes even as member.
  expect(refused(() => authorize(app, "scoped", "/api/public/x", "POST", "member"))).toContain("caller's own paths");
  expect(refused(() => authorize(app, "bot", "/api/../etc", "GET", "member"))).toContain("bad path");
});

test("app_query reads GET paths under api.reads only, on a segment boundary", () => {
  expect(refused(() => checkRead(app, "/api/read/items?status=open"))).toBeUndefined();
  expect(refused(() => checkRead(app, "/api/read"))).toBeUndefined();
  expect(refused(() => checkRead(app, "/api/agent/x"))).toContain("isn't under tracker's read paths (/api/read)");
  expect(refused(() => checkRead(app, "/api/reader"))).toContain("isn't under");
  expect(refused(() => checkRead(app, "/api/read/../agent"))).toContain("bad path");
  expect(refused(() => checkRead({ name: "plain", api: { callers: ["bot"], paths: ["/api/agent"] } }, "/api/read"))).toContain("serves no read API");
});

test("paths are plain, and a route entry is a method and whole segments", () => {
  for (const bad of ["api/x", "/a//b", "/a/./b", "/a/../b", "/a%2fb", "/a?x=1?y", "/a b"]) expect(refused(() => plainPath(bad))).toContain("bad ");
  expect(plainPath("/a/b?x=1&y=2")).toBe("/a/b");
  expect(parseRoute("POST /api/x/{id}/y")).toEqual({ method: "POST", segments: ["api", "x", undefined, "y"] });
  for (const bad of ["/api/x", "POST", "POST /api/{id}x", "POST /api/../x", "FETCH /api", "POST /api x"]) expect(parseRoute(bad)).toBeUndefined();
});
