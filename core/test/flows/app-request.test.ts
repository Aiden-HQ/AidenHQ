import { afterEach, expect, jest, test } from "bun:test";
import http from "node:http";
import { readAppResponse } from "../../launcher/api.ts";

// The old fixed 30 s cap. The tests advance a fake clock past it instead of sleeping through it, so a launcher that clamps the
// caller's budget to this cap again fails here.
const OLD_CAP_MS = 30_000;

const request = { method: "POST" as const, path: "/api/agent/scores", headers: {}, body: "{}" };

// An app that holds each request until `release`, and reports when the first one reaches it.
const heldApp = async () => {
  let received!: () => void;
  const got = new Promise<void>((resolve) => (received = resolve));
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const server = http.createServer(async (req, res) => {
    req.resume();
    received();
    await held;
    res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("the test app did not listen on a TCP port");
  const { port } = address;
  return { url: new URL(`http://127.0.0.1:${port}/api/agent/scores`), received: got, release: () => release(), close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
};

afterEach(() => jest.useRealTimers());

test("an app that answers past the old 30 s cap is read within the caller's budget", async () => {
  const app = await heldApp();
  jest.useFakeTimers();
  try {
    // The caller's own budget (the app_api tool's 300 s) outlasts the answer, so the status and body are read.
    const answer = readAppResponse(app.url, request, 300_000, new AbortController().signal);
    await app.received;
    jest.advanceTimersByTime(OLD_CAP_MS + 1_000);
    app.release();
    expect(await answer).toMatchObject({ status: 200, body: '{"ok":true}' });
  } finally {
    jest.useRealTimers();
    app.release();
    await app.close();
  }
});

test("the caller's budget, not the old cap, bounds the wait", async () => {
  const app = await heldApp();
  jest.useFakeTimers();
  try {
    // A caller with less time than the app takes ends at its own deadline.
    const answer = readAppResponse(app.url, request, OLD_CAP_MS - 10_000, new AbortController().signal);
    await app.received;
    jest.advanceTimersByTime(OLD_CAP_MS - 9_000);
    await expect(answer).rejects.toThrow("the app didn't answer");
  } finally {
    jest.useRealTimers();
    app.release();
    await app.close();
  }
});

test("a caller that stops waiting ends the app fetch at once", async () => {
  const app = await heldApp();
  const gone = new AbortController();
  const started = Date.now();
  try {
    const answer = readAppResponse(app.url, request, 300_000, gone.signal);
    await app.received;
    gone.abort();
    await expect(answer).rejects.toThrow("the caller stopped waiting");
    expect(Date.now() - started).toBeLessThan(1_000);
  } finally {
    app.release();
    await app.close();
  }
});
