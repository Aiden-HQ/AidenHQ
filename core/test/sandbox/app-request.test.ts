import { afterAll, expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { readAppResponse } from "../../launcher/api.ts";

// The old fixed 30 s cap, shortened so the test does not sleep through it: an answer slower than this used to be aborted and
// recorded as an unknown delivery, which is the body-less owner confirmation this proves is gone.
const OLD_CAP_MS = 80;

const app = async (answerAfterMs: number) => {
  const server = http.createServer((req, res) => {
    req.resume();
    setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}'), answerAfterMs);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: new URL(`http://127.0.0.1:${port}/api/agent/scores`), close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
};

const request = { method: "POST" as const, path: "/api/agent/scores", headers: {}, body: "{}" };

test("an app that answers past the old 30 s cap is read within the caller's budget", async () => {
  const slow = await app(OLD_CAP_MS * 2);
  try {
    // The caller's own budget (the app_api tool's 300 s) outlasts the answer, so the status and body are read.
    expect(await readAppResponse(slow.url, request, 300_000, new AbortController().signal)).toMatchObject({ status: 200, body: '{"ok":true}' });
    // The budget, not the old cap, bounds the wait: a caller with less time than the app takes ends at its own deadline.
    await expect(readAppResponse(slow.url, request, OLD_CAP_MS / 2, new AbortController().signal)).rejects.toThrow("the app didn't answer");
  } finally {
    await slow.close();
  }
});

test("a caller that stops waiting ends the app fetch at once", async () => {
  const late = await app(5_000);
  const gone = new AbortController();
  setTimeout(() => gone.abort(), 20);
  const started = Date.now();
  try {
    await expect(readAppResponse(late.url, request, 300_000, gone.signal)).rejects.toThrow("the caller stopped waiting");
    expect(Date.now() - started).toBeLessThan(1_000);
  } finally {
    await late.close();
  }
});
