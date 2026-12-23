// The kernel client's error path: a proxy's HTML error page is not the kernel's JSON, so the HTTP status decides instead of a
// parse throw.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { api, HttpStatusError, reconnect, reconnecting } from "../src/kernel";
import { stubGlobal, unstubAllGlobals } from "./stubs";

const initial = { ...reconnect };
afterEach(() => (unstubAllGlobals(), Object.assign(reconnect, initial)));

const answer = (status: number, body: string) => stubGlobal("fetch", vi.fn(async () => ({ ok: status >= 200 && status < 300, status, text: async () => body })));

describe("kernel on a non-JSON answer", () => {
  it("reads an HTML error page as the status, not a JSON parse error", async () => {
    Object.assign(reconnect, { forMs: 0 });
    answer(502, "<html><body>Bad Gateway</body></html>");
    const err = await api("GET /api/connections").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpStatusError);
    expect((err as HttpStatusError).status).toBe(502);
    expect((err as HttpStatusError).body.why).toContain("502");
  });

});

describe("kernel across a restart", () => {
  const sequence = (...answers: Array<[number, string] | "drop">) => {
    const f = vi.fn(async () => {
      const a = answers.shift()!;
      if (a === "drop") throw new TypeError("network");
      return { ok: a[0] < 300, status: a[0], text: async () => a[1] };
    });
    stubGlobal("fetch", f);
    return f;
  };

  it("asks a read again through a 502, a held 503 and a dropped connection, and shows one reconnecting state meanwhile", async () => {
    Object.assign(reconnect, { everyMs: 5, forMs: 5_000 });
    const f = sequence([502, "<html>Bad Gateway</html>"], "drop", [503, JSON.stringify({ code: "updating", why: "AidenHQ is updating" })], [200, '{"ok":true}']);
    const seen: boolean[] = [];
    const off = reconnecting.subscribe(() => seen.push(reconnecting.get()));
    expect<unknown>(await api("GET /api/home")).toEqual({ ok: true });
    off();
    expect(f).toHaveBeenCalledTimes(4);
    expect(seen).toEqual([true, false]);
  });

  it("gives up after the window with the last error, and never retries a kernel refusal", async () => {
    Object.assign(reconnect, { everyMs: 5, forMs: 20 });
    sequence(...Array.from({ length: 50 }, () => [502, "x"] as [number, string]));
    expect(((await api("GET /api/home").catch((e: unknown) => e)) as HttpStatusError).status).toBe(502);
    const f = sequence([503, JSON.stringify({ code: "busy", why: "no" })]);
    expect(((await api("GET /api/home").catch((e: unknown) => e)) as HttpStatusError).code).toBe("busy");
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("shares one window across reads of a path, so polling reads cannot hold the line up past it; another path has its own", async () => {
    Object.assign(reconnect, { everyMs: 5, forMs: 30 });
    sequence(...Array.from({ length: 50 }, () => [502, "x"] as [number, string]));
    await api("GET /api/board").catch(() => {});
    // The window is spent: a later read of the path fails at once instead of starting a fresh 30 ms wait.
    const f = sequence([502, "x"]);
    const t = Date.now();
    await api("GET /api/board").catch(() => {});
    expect(f).toHaveBeenCalledTimes(1);
    expect(Date.now() - t).toBeLessThan(5);
    // Another path has its own window.
    const g = sequence([502, "x"], [200, "{}"]);
    await api("GET /api/agents");
    expect(g).toHaveBeenCalledTimes(2);
    // A read that lands ends the path's outage: the next failure starts a fresh window.
    sequence([200, "{}"]);
    await api("GET /api/board");
    const h = sequence([502, "x"], [200, "{}"]);
    await api("GET /api/board");
    expect(h).toHaveBeenCalledTimes(2);
  });

  it("never sends a write again: an unanswered one says it is unconfirmed, a held one says nothing was sent", async () => {
    const f = sequence("drop");
    expect(((await api("POST /api/get-started").catch((e: unknown) => e)) as Error).message).toBe("Couldn't confirm. Check before sending again.");
    sequence([502, "Bad Gateway"]);
    expect(((await api("POST /api/home/snooze", { input: { ref: "task:t1", until: null } }).catch((e: unknown) => e)) as Error).message).toContain("Couldn't confirm");
    sequence([503, JSON.stringify({ code: "updating", why: "AidenHQ is updating" })]);
    const held = (await api("PATCH /api/push/:id", { params: { id: "x" }, input: { label: "x" } }).catch((e: unknown) => e)) as HttpStatusError;
    expect([held.code, held.message]).toEqual(["updating", expect.stringContaining("Nothing was sent")]);
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe("api by contract key", () => {
  it("encodes path params, sends GET and DELETE input as the query (undefined left out), and a POST with no input as {}", async () => {
    const sent: { url: string; method: string; body: unknown }[] = [];
    stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => (sent.push({ url, method: String(init.method), body: init.body }), { ok: true, status: 200, text: async () => "{}" })));
    await api("GET /api/tasks/:id", { params: { id: "a/b c" } });
    await api("GET /api/search", { input: { q: "x y", limit: 5, filter: undefined } });
    await api("DELETE /api/push/:id", { params: { id: "d1" } });
    await api("POST /api/tasks/:id/read", { params: { id: "t1" } });
    await api("POST /api/tasks/:id/comments", { params: { id: "t1" }, input: { body: "hi" } });
    expect(sent).toEqual([
      { url: "/api/tasks/a%2Fb%20c", method: "GET", body: undefined },
      { url: "/api/search?q=x+y&limit=5", method: "GET", body: undefined },
      { url: "/api/push/d1", method: "DELETE", body: undefined },
      { url: "/api/tasks/t1/read", method: "POST", body: "{}" },
      { url: "/api/tasks/t1/comments", method: "POST", body: '{"body":"hi"}' },
    ]);
  });
});
