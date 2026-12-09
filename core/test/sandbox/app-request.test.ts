import { expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { readAppResponse, requestBudget } from "../../launcher/api.ts";
import { APP_REQUEST_MAX_TIMEOUT_MS, APP_REQUEST_TIMEOUT_MS } from "../../launcher/protocol.ts";

// A shortened stand-in for the old fixed cap: the test must not sleep 30 s to show a slower answer is read.
const OLD_CAP_MS = 40;

async function appAnsweringAfter(ms: number) {
  const server = http.createServer((req, res) => {
    req.resume();
    setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}'), ms);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: new URL(`http://127.0.0.1:${port}/api/agent/scores`),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("an app request waits for the caller's budget, not the old fixed cap", async () => {
  const app = await appAnsweringAfter(OLD_CAP_MS * 2);
  const request = { method: "POST" as const, path: "/api/agent/scores", headers: {}, body: "{}" };
  try {
    // The app answers past the old cap but inside the caller's 300 s app_api budget: the answer is read.
    expect(await readAppResponse(app.url, request, 300_000)).toMatchObject({ status: 200, body: '{"ok":true}' });
    // A caller with less time than the answer takes ends at its own budget, which the fixed cap would not have done.
    await expect(readAppResponse(app.url, request, OLD_CAP_MS / 2)).rejects.toThrow("the app didn't answer");
  } finally {
    await app.close();
  }
});

test("a gone caller stops the app fetch before its budget ends", async () => {
  const app = await appAnsweringAfter(500);
  const request = { method: "POST" as const, path: "/api/agent/scores", headers: {}, body: "{}" };
  const gone = new AbortController();
  setTimeout(() => gone.abort(), 30);
  const started = Date.now();
  try {
    // The app would answer in 500 ms, well inside the 300 s budget, but nobody is waiting: the fetch ends at once.
    await expect(readAppResponse(app.url, request, 300_000, gone.signal)).rejects.toThrow("the caller stopped waiting");
    expect(Date.now() - started).toBeLessThan(300);
  } finally {
    await app.close();
  }
});

test("an expired caller budget refuses the request before it is sent", () => {
  // Sending on a near-zero timer could still let a local app commit a write the caller has stopped waiting for.
  // An exhausted budget is told apart from a caller that disconnected, which the socket-close path reports.
  expect(() => requestBudget(Date.now() - 1)).toThrow("budget ran out");
  expect(requestBudget(undefined)).toBe(APP_REQUEST_TIMEOUT_MS);
  expect(requestBudget(Date.now() + 60_000)).toBeGreaterThan(59_000);
  // The caller's remaining time is clamped to the same cap the caller's own `timeoutMs` takes, so a huge budget is not a 400.
  expect(requestBudget(Date.now() + 60 * 60_000)).toBe(APP_REQUEST_MAX_TIMEOUT_MS);
});
