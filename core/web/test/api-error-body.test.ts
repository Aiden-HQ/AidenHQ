// The kernel client's error path: a proxy's HTML error page is not the kernel's JSON, so the HTTP status decides instead of a
// parse throw.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { HttpStatusError, kernel } from "../src/kernel";
import { stubGlobal, unstubAllGlobals } from "./stubs";

afterEach(unstubAllGlobals);

const answer = (status: number, body: string) => stubGlobal("fetch", vi.fn(async () => ({ ok: status >= 200 && status < 300, status, text: async () => body })));

describe("kernel on a non-JSON answer", () => {
  it("reads an HTML error page as the status, not a JSON parse error", async () => {
    answer(502, "<html><body>Bad Gateway</body></html>");
    const err = await kernel.get("/api/connections").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpStatusError);
    expect((err as HttpStatusError).status).toBe(502);
    expect((err as HttpStatusError).body.why).toContain("502");
  });

});
