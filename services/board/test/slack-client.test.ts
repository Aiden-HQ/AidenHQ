// Slack's Client ID check before a save: an ID Slack doesn't have is refused with Slack's own invalid_client_id and nothing is
// written; a real app gets past the ID check and fails on the dummy secret instead, which is the check passing. A Slack that
// can't answer is a retryable error, never a saved value.
import { describe, expect, it } from "bun:test";
import { AccountError } from "../src/kernel-auth.js";
import { checkSlackClientId } from "../src/slack-client.js";

const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("Slack's Client ID check", () => {
  it("refuses an unknown ID with Slack's own error", async () => {
    const sent: { url: string; body: Record<string, string> }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      sent.push({ url, body: Object.fromEntries(new URLSearchParams(String(init.body))) });
      return answer({ ok: false, error: "invalid_client_id" });
    }) as unknown as typeof fetch;
    expect(await checkSlackClientId("999999999999.999999999999", fetchImpl)).toEqual({ ok: false, error: "invalid_client_id" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("https://slack.com/api/oauth.v2.exchange");
    expect(sent[0]!.body.client_id).toBe("999999999999.999999999999");
    // Only a dummy secret and token leave the board: no real credential is sent to check an ID.
    expect(sent[0]!.body.client_secret).toMatch(/^0+$/);
  });

  it("accepts an ID Slack knows: the dummy secret or token is what fails", async () => {
    for (const error of ["bad_client_secret", "token_rotation_not_enabled", "invalid_token"]) {
      expect(await checkSlackClientId("301802573169.12659948265169", (async () => answer({ ok: false, error })) as unknown as typeof fetch)).toEqual({ ok: true });
    }
  });

  it("doesn't save when Slack can't answer", async () => {
    const refused = (async () => answer({ ok: false, error: "ratelimited" })) as unknown as typeof fetch;
    await expect(checkSlackClientId("301802573169.12659948265169", refused)).rejects.toMatchObject({ status: 502 });
    const down = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const e = await checkSlackClientId("301802573169.12659948265169", down).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AccountError);
    expect((e as AccountError).status).toBe(503);
  });
});
