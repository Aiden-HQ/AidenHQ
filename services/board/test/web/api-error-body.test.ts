// api.call's error path: a proxy's HTML error page is not the board's JSON, so the HTTP status decides instead of a parse throw.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { api, HttpStatusError } from "../../web/src/api";
import { stubGlobal, unstubAllGlobals } from "../stubs";

const answer = (status: number, body: string) =>
  stubGlobal("fetch", vi.fn(async () => ({ ok: status >= 200 && status < 300, status, text: async () => body })));

afterEach(() => unstubAllGlobals());

describe("api on a non-JSON answer", () => {
  it("reads an HTML error page as the status, not a JSON parse error", async () => {
    answer(502, "<html><body>Bad Gateway</body></html>");
    const err = await api.board().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpStatusError);
    expect((err as HttpStatusError).status).toBe(502);
    expect((err as HttpStatusError).message).toBe("502");
  });

  it("still throws a parse error when a successful answer is not JSON", async () => {
    answer(200, "<html>not the board</html>");
    await expect(api.board()).rejects.toThrow(SyntaxError);
  });
});
