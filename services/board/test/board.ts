// The board's server test harness: one app on a loopback port with the defaults a signed-in owner's test needs. A test passes
// only what it changes; `request` sends a board request (the board's header and host) and returns its status and JSON.
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import pino from "pino";
import { type AppOptions, createApp } from "../src/app.js";
import type { Paperclip } from "../src/paperclip.js";
import { Store } from "../src/store.js";

export const OWNER = { accountId: "owner", role: "admin" as const };

/** A Paperclip with empty answers for the reads a board page makes; a test overrides the methods it checks. */
export function fakePaperclip(overrides: Record<string, unknown> = {}): Paperclip {
  return {
    me: async () => "me",
    company: async () => ({ issuePrefix: "WOR" }),
    labels: async () => [],
    agents: async () => [],
    projects: async () => [],
    openIssues: async () => [],
    comments: async () => [],
    routines: async () => [],
    ...overrides,
  } as unknown as Paperclip;
}

export async function startBoard({ store, ...opts }: Partial<AppOptions> = {}) {
  const app = createApp({
    paperclip: fakePaperclip(),
    store: store ?? new Store(":memory:"),
    log: pino({ level: "silent" }),
    allowedHosts: ["localhost:3120"],
    staticDir: "/nonexistent",
    timezone: "UTC",
    session: () => OWNER,
    ...opts,
  } as AppOptions);
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  const port = (app.address() as AddressInfo).port;
  return {
    app,
    /**
     * A request as the owner's browser makes it: the board header, and the host the listener allows. node:http straight to
     * the loopback port, so an HTTP proxy in the environment never sees it.
     */
    request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      return new Promise<{ status: number; text: string; json: any }>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            method,
            path,
            headers: { host: "localhost:3120", "content-type": "application/json", "x-aidenhq-board": "1", ...headers },
          },
          (res) => {
            let text = "";
            res.on("data", (c) => (text += c));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, text, json: text ? JSON.parse(text) : undefined }));
          },
        );
        req.on("error", reject);
        req.end(payload);
      });
    },
    close: () => void app.close(),
  };
}
