import { describe, expect, it } from "bun:test";
import { checkGoogle, NoGoogleAccounts, toolFailure } from "../src/accounts.js";
import { readNeed } from "../src/aidenhq-sdk/needs.js";
import { GoogleAuthError } from "../src/google.js";

const reads = (over: Partial<Record<"listEvents" | "gmailSearch" | "recentFiles", () => Promise<unknown>>> = {}) => ({ listEvents: async () => [], gmailSearch: async () => [], recentFiles: async () => [], ...over });

describe("checkGoogle (the board's Test)", () => {
  it("reads Calendar, Gmail and Drive and reports each in words", async () => {
    expect(await checkGoogle(reads())).toMatchObject({ ok: true, detail: expect.stringContaining("Gmail") });
    expect(await checkGoogle(reads({ listEvents: async () => { throw new GoogleAuthError("invalid_grant"); } }))).toMatchObject({ ok: false, fix: "Reconnect" });
    const partial = await checkGoogle(reads({ recentFiles: async () => { throw new Error("Google API 503"); } }));
    expect(partial).toMatchObject({ ok: false, message: expect.stringMatching(/^Calendar and Gmail answered\. Drive didn't answer: .*503/) });
    expect(await checkGoogle(undefined, new NoGoogleAccounts("none"))).toMatchObject({ ok: false, fix: "Connect" });
  });

  it("an API that is off sends the owner to the enable link on the client's project", async () => {
    const off = await checkGoogle(reads({ gmailSearch: async () => { throw new Error("Gmail API has not been used in project 123 before or it is disabled") } }), undefined, "123456-abc.apps.googleusercontent.com");
    expect(off).toMatchObject({ ok: false, redo: { step: "enable", link: expect.stringMatching(/apiid=calendar-json\.googleapis\.com,drive\.googleapis\.com,gmail\.googleapis\.com,docs\.googleapis\.com,sheets\.googleapis\.com,slides\.googleapis\.com&project=123456$/) } });
  });

  it("an API that is off is read before the sign-in: Google's 403 arrives as a GoogleAuthError, and is not a reconnect", async () => {
    const off = await checkGoogle(reads({ recentFiles: async () => { throw new GoogleAuthError("Google API 403: Drive API has not been used in project 123 before or it is disabled", false) } }), undefined, "123456-abc.apps.googleusercontent.com");
    expect(off).toMatchObject({ ok: false, redo: { step: "enable" }, message: expect.stringContaining("Drive didn't answer") });
    expect(off).not.toHaveProperty("fix");
  });
});

describe("toolFailure (what a tool answers when it can't serve)", () => {
  it("a tool with no Google account answers needs_owner not_connected", () => {
    expect(readNeed(toolFailure(new NoGoogleAccounts("no Google accounts"), false))?.cause).toBe("not_connected");
    expect(readNeed(toolFailure(new Error("credentials file is malformed"), false))?.cause).toBe("not_connected");
  });
  it("a refused refresh answers needs_owner expired; a transient failure stays a plain error", () => {
    expect(readNeed(toolFailure(new GoogleAuthError("token refresh failed: invalid_grant", true)))).toMatchObject({ cause: "expired", detail: expect.stringContaining("invalid_grant") });
    const plain = toolFailure(new GoogleAuthError("token refresh failed: 503"));
    expect(readNeed(plain)).toBeUndefined();
    expect(JSON.parse(plain.content[0]!.text)).toMatchObject({ error: "google_api_error" });
  });
});
