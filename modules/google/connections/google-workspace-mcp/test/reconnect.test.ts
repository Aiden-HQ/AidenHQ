import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { loadAccounts } from "../src/accounts.js";
import { SCOPES } from "../src/google.js";
import { Reconnect } from "../src/reconnect.js";

const credsFile = () => {
  const p = join(mkdtempSync(join(tmpdir(), "grec-")), "creds.json");
  writeFileSync(
    p,
    JSON.stringify({ client_id: "cid", client_secret: "sec", primary: "me@work.com", accounts: { "me@work.com": { refresh_token: "old" }, "me@side.io": { refresh_token: "side" } } }),
  );
  return p;
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Google's token and profile endpoints, answering as `email`. */
function google(email: string, scope = SCOPES.join(" ")) {
  const calls: { url: string; body?: string }[] = [];
  const impl = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), body: init?.body ? String(init.body) : undefined });
    if (String(url).startsWith("https://oauth2.googleapis.com/token")) return json({ refresh_token: "new", access_token: "at", scope });
    return json({ emailAddress: email });
  }) as typeof fetch;
  return { impl, calls };
}

const stateOf = (url: string) => new URL(url).searchParams.get("state")!;

describe("reconnect from the board", () => {
  const redirect = "http://127.0.0.1:3120/google/callback";

  it("asks Google for SCOPES (free/busy included), for that account, with PKCE", () => {
    const { url } = new Reconnect(credsFile()).start("me@work.com", redirect);
    const q = new URL(url).searchParams;
    expect(q.get("client_id")).toBe("cid");
    expect(q.get("redirect_uri")).toBe(redirect);
    expect(q.get("scope")).toBe(SCOPES.join(" "));
    expect(q.get("login_hint")).toBe("me@work.com");
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("access_type")).toBe("offline");
  });

  it("reconnects an account with the client it signed in with, not the one pasted last", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "grec-")), "creds.json");
    writeFileSync(path, JSON.stringify({ client_id: "latest", client_secret: "s2", accounts: { "me@work.com": { refresh_token: "old", client_id: "workspace", client_secret: "s1" } } }));
    const g = google("me@work.com");
    const r = new Reconnect(path, g.impl);
    const url = r.start("me@work.com", redirect).url;
    expect(new URL(url).searchParams.get("client_id")).toBe("workspace");
    await r.finish(stateOf(url), "c");
    expect(g.calls[0]!.body).toContain("client_id=workspace");
  });

  it("re-signs a legacy single sign-in under its email, refuses another mailbox, and reports the rename", async () => {
    const legacy = () => {
      const p = join(mkdtempSync(join(tmpdir(), "grec-")), "creds.json");
      writeFileSync(p, JSON.stringify({ client_id: "cid", client_secret: "sec", refresh_token: "old" }));
      return p;
    };
    const path = legacy();
    // The saved token still works and belongs to me@work.com; the browser signed in as someone else.
    const asOther = (async (url: string | URL, init?: RequestInit) => {
      if (String(url).startsWith("https://oauth2.googleapis.com/token")) return json(String(init?.body).includes("grant_type=refresh_token") ? { access_token: "legacy-at" } : { refresh_token: "new", access_token: "at", scope: SCOPES.join(" ") });
      return json({ emailAddress: (init?.headers as Record<string, string>).authorization === "Bearer legacy-at" ? "me@work.com" : "someone@else.io" });
    }) as typeof fetch;
    const wrong = new Reconnect(path, asOther);
    await expect(wrong.finish(stateOf(wrong.start("default", redirect).url), "c")).rejects.toThrow(/nothing changed/);
    expect(JSON.parse(readFileSync(path, "utf8")).accounts).toBeUndefined();
    const g = new Reconnect(path, google("me@work.com").impl); // its saved token answers as the same mailbox
    expect(await g.finish(stateOf(g.start("default", redirect).url), "c")).toEqual({ email: "me@work.com", migrated: "me@work.com" });
    const saved = JSON.parse(readFileSync(path, "utf8"));
    expect(Object.keys(saved.accounts)).toEqual(["me@work.com"]);
    expect(saved.refresh_token).toBeUndefined();
  });

  it("adding a second account to a legacy file keeps the first mailbox's token under its own email", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "grec-")), "creds.json");
    writeFileSync(path, JSON.stringify({ client_id: "cid", client_secret: "sec", refresh_token: "old" }));
    // The saved token answers as me@work.com; the new sign-in is other@x.com.
    const impl = (async (url: string | URL, init?: RequestInit) => {
      if (String(url).startsWith("https://oauth2.googleapis.com/token")) return json(String(init?.body).includes("grant_type=refresh_token") ? { access_token: "legacy-at" } : { refresh_token: "new", access_token: "at", scope: SCOPES.join(" ") });
      return json({ emailAddress: (init?.headers as Record<string, string>).authorization === "Bearer legacy-at" ? "me@work.com" : "other@x.com" });
    }) as typeof fetch;
    const r = new Reconnect(path, impl);
    expect(await r.finish(stateOf(r.start(undefined, redirect).url), "c")).toEqual({ email: "other@x.com", migrated: "me@work.com" });
    const saved = JSON.parse(readFileSync(path, "utf8"));
    expect(saved.accounts["me@work.com"].refresh_token).toBe("old");
    expect(saved.accounts["other@x.com"].refresh_token).toBe("new");
    expect(saved.primary).toBe("me@work.com");
    expect(loadAccounts(path).accounts.size).toBe(2);
  });

  it("drops a legacy token Google refuses for good and signs the new account in; a passing failure refuses instead", async () => {
    const make = (refresh: () => Response) => {
      const path = join(mkdtempSync(join(tmpdir(), "grec-")), "creds.json");
      writeFileSync(path, JSON.stringify({ client_id: "cid", client_secret: "sec", refresh_token: "old" }));
      const impl = (async (url: string | URL, init?: RequestInit) => {
        if (String(url).startsWith("https://oauth2.googleapis.com/token")) return String(init?.body).includes("grant_type=refresh_token") ? refresh() : json({ refresh_token: "new", access_token: "at", scope: SCOPES.join(" ") });
        return json({ emailAddress: "other@x.com" });
      }) as typeof fetch;
      return { path, r: new Reconnect(path, impl) };
    };
    const dead = make(() => json({ error: "invalid_client" }, 401));
    expect(await dead.r.finish(stateOf(dead.r.start(undefined, redirect).url), "c")).toEqual({ email: "other@x.com" });
    const saved = JSON.parse(readFileSync(dead.path, "utf8"));
    expect(Object.keys(saved.accounts)).toEqual(["other@x.com"]);
    expect(saved.refresh_token).toBeUndefined();
    const hiccup = make(() => json({ error: "backend_error" }, 503));
    await expect(hiccup.r.finish(stateOf(hiccup.r.start(undefined, redirect).url), "c")).rejects.toThrow(/try again/);
    expect(JSON.parse(readFileSync(hiccup.path, "utf8")).refresh_token).toBe("old");
  });

  it("makes any connected account the primary, and refuses one that isn't connected", async () => {
    const path = credsFile();
    const r = new Reconnect(path);
    await r.setPrimary("me@side.io");
    expect(JSON.parse(readFileSync(path, "utf8")).primary).toBe("me@side.io");
    expect(loadAccounts(path).primary).toBe("me@side.io");
    await expect(r.setPrimary("stranger@x.io")).rejects.toThrow(/isn't a connected account/);
  });

  it("refuses unknown accounts and redirects that are neither the board's https callback nor loopback", () => {
    const r = new Reconnect(credsFile());
    expect(() => r.start("stranger@x.io", redirect)).toThrow(/isn't a connected account/);
    expect(() => r.start("me@work.com", "https://evil.example/cb")).toThrow(/loopback/);
    expect(() => r.start("me@work.com", "http://aidenhq.local/google/callback")).toThrow(/loopback/);
  });

  it("accepts the board's own https callback (a Web client), still refusing another https host", () => {
    const r = new Reconnect(credsFile());
    const board = "https://aiden.tail1234.ts.net/google/callback";
    process.env.BOARD_LAN_URL = "https://aiden.tail1234.ts.net";
    try {
      expect(() => r.start("me@work.com", board)).not.toThrow();
      expect(new URL(r.start("me@work.com", board).url).searchParams.get("redirect_uri")).toBe(board);
      expect(() => r.start("me@work.com", "https://aiden.tail1234.ts.net.google.example/google/callback")).toThrow(/loopback/);
      expect(() => r.start("me@work.com", "https://aiden.tail1234.ts.net/google/callback?x=1")).toThrow(/loopback/);
    } finally {
      delete process.env.BOARD_LAN_URL;
    }
  });

  it("accepts the sign-in name Caddy answers for a public board at an IP (Google refuses an IP redirect host)", () => {
    const r = new Reconnect(credsFile());
    process.env.BOARD_LAN_URL = "https://203.0.113.5";
    try {
      const signin = "https://0-signin.203-0-113-5.sslip.io/google/callback";
      expect(() => r.start("me@work.com", signin)).not.toThrow();
      // The board's own IP callback is not accepted: Google refuses it, so no start ever sends it.
      expect(() => r.start("me@work.com", "https://203.0.113.5/google/callback")).toThrow(/loopback/);
    } finally {
      delete process.env.BOARD_LAN_URL;
    }
  });

  it("stores the new refresh token for that account only, keeping the primary and the other accounts", async () => {
    const path = credsFile();
    const g = google("me@work.com");
    const r = new Reconnect(path, g.impl);
    const { url } = r.start("me@work.com", redirect);
    expect(await r.finish(stateOf(url), "code-1")).toEqual({ email: "me@work.com" });
    const saved = JSON.parse(readFileSync(path, "utf8"));
    expect(saved.primary).toBe("me@work.com");
    expect(saved.accounts["me@work.com"]).toMatchObject({ refresh_token: "new" });
    expect(saved.accounts["me@side.io"]).toEqual({ refresh_token: "side" });
    const exchange = new URLSearchParams(g.calls[0]!.body);
    expect(exchange.get("code_verifier")).toBeTruthy();
    expect(exchange.get("redirect_uri")).toBe(redirect);
  });

  it("exchanges a Web client's code with the board's own redirect it started with", async () => {
    const path = credsFile();
    const g = google("me@work.com");
    const r = new Reconnect(path, g.impl);
    const board = "https://aiden.tail1234.ts.net/google/callback";
    process.env.BOARD_LAN_URL = "https://aiden.tail1234.ts.net";
    try {
      expect(await r.finish(stateOf(r.start("me@work.com", board).url), "code-1")).toEqual({ email: "me@work.com" });
      expect(new URLSearchParams(g.calls[0]!.body).get("redirect_uri")).toBe(board);
    } finally {
      delete process.env.BOARD_LAN_URL;
    }
  });

  it("saves the new refresh token through the kernel's state route, and a restart reads it back", async () => {
    const path = credsFile();
    const posts: { url: string; auth: string }[] = [];
    // The kernel's route: the write lands in the module's vault dir before it answers.
    const kernel = (async (url: string | URL, init?: RequestInit) => {
      posts.push({ url: String(url), auth: String((init?.headers as Record<string, string>).authorization) });
      writeFileSync(path, String(init?.body));
      return json({ version: "1" });
    }) as typeof fetch;
    const r = new Reconnect(path, google("me@work.com").impl, 10 * 60_000, { key: "module-key", url: "http://kernel", fetchImpl: kernel });
    await r.finish(stateOf(r.start("me@work.com", redirect).url), "code-1");
    expect(posts).toEqual([{ url: `http://kernel/v1/state/${path.split("/").pop()}`, auth: "Bearer module-key" }]);
    expect(loadAccounts(path).accounts.get("me@work.com")!.refresh_token).toBe("new");
    // A refused save fails the sign-in and leaves the file as it was.
    const refused = new Reconnect(path, google("me@work.com").impl, 10 * 60_000, { key: "k", url: "http://kernel", fetchImpl: (async () => new Response("{}", { status: 500 })) as typeof fetch });
    const kept = readFileSync(path, "utf8");
    await expect(refused.finish(stateOf(refused.start("me@work.com", redirect).url), "c")).rejects.toThrow(/did not save/);
    expect(readFileSync(path, "utf8")).toBe(kept);
  });

  it("changes nothing when someone else signs in", async () => {
    const path = credsFile();
    const before = readFileSync(path, "utf8");
    const other = new Reconnect(path, google("me@side.io").impl);
    await expect(other.finish(stateOf(other.start("me@work.com", redirect).url), "c")).rejects.toThrow(/signed in as me@side.io, not me@work.com/);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("saves the scopes Google granted, the client's older readonly ones included (a reconnect for Google writes)", async () => {
    const path = credsFile();
    const scope = `${SCOPES.join(" ")} https://www.googleapis.com/auth/gmail.readonly`;
    const r = new Reconnect(path, google("me@work.com", scope).impl);
    await r.finish(stateOf(r.start("me@work.com", redirect).url), "c");
    expect(JSON.parse(readFileSync(path, "utf8")).accounts["me@work.com"].scopes).toEqual(scope.split(" "));
  });

  it("spends each state once, and expires it", async () => {
    const path = credsFile();
    const r = new Reconnect(path, google("me@work.com").impl);
    const state = stateOf(r.start("me@work.com", redirect).url);
    await r.finish(state, "c");
    await expect(r.finish(state, "c")).rejects.toThrow(/expired or was already used/);
    const quick = new Reconnect(path, google("me@work.com").impl, -1);
    await expect(quick.finish(stateOf(quick.start("me@work.com", redirect).url), "c")).rejects.toThrow(/expired/);
    await expect(r.finish("made-up-state-value", "c")).rejects.toThrow(/expired or was already used/);
  });

  it("keeps connected accounts on the client that issued their tokens when another client is pasted", async () => {
    const path = credsFile();
    const dir = mkdtempSync(join(tmpdir(), "gpaste-"));
    writeFileSync(join(dir, "id"), "pasted-id");
    writeFileSync(join(dir, "secret"), "pasted-secret");
    process.env.GOOGLE_CLIENT_ID_FILE = join(dir, "id");
    process.env.GOOGLE_CLIENT_SECRET_FILE = join(dir, "secret");
    try {
      const r = new Reconnect(path, google("me@new.io").impl);
      await r.finish(stateOf(r.start(undefined, redirect).url), "c");
      expect(JSON.parse(readFileSync(path, "utf8")).accounts["me@new.io"]).toMatchObject({ client_id: "pasted-id", client_secret: "pasted-secret" });
      // A client pasted later leaves that account on the one it signed in with.
      writeFileSync(join(dir, "id"), "pasted-later");
      expect(loadAccounts(path).accounts.get("me@new.io")).toMatchObject({ client_id: "pasted-id", client_secret: "pasted-secret" });
    } finally {
      delete process.env.GOOGLE_CLIENT_ID_FILE;
      delete process.env.GOOGLE_CLIENT_SECRET_FILE;
    }
  });
});
