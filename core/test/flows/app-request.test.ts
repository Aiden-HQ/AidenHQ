import { afterEach, expect, mock, spyOn, test } from "bun:test";
import http from "node:http";
import { readAppResponse } from "../../launcher/api.ts";

// The old fixed 30 s cap, on a scaled clock: AbortSignal.timeout gets a hundredth of the budget it asks for, so 10 ms real is
// 1 s of launcher wait. The app answers at 800 ms = 80 s, later than any 30 s cap, which a clamp would abort at 300 ms.
const SCALE = 100;
const scaleClock = () => {
  const real = AbortSignal.timeout.bind(AbortSignal);
  return spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => real(Math.max(1, Math.ceil(ms / SCALE))));
};
afterEach(() => mock.restore());

const request = { method: "POST" as const, path: "/api/agent/scores", headers: {}, body: "{}" };

const app = async (answerAfterMs: number) => {
  let received!: () => void;
  const got = new Promise<void>((resolve) => (received = resolve));
  const server = http.createServer((req, res) => {
    req.resume();
    received();
    setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}'), answerAfterMs);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("the test app did not listen on a TCP port");
  const { port } = address;
  return { url: new URL(`http://127.0.0.1:${port}/api/agent/scores`), received: got, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
};

test("an app that answers past the old 30 s cap is read within the caller's budget", async () => {
  const clock = scaleClock();
  const slow = await app(800);
  try {
    // The caller's own budget (the app_api tool's 300 s) reaches the timeout unclamped: the 80 s answer is read.
    expect(await readAppResponse(slow.url, request, 300_000, new AbortController().signal)).toMatchObject({ status: 200, body: '{"ok":true}' });
    expect(clock.mock.calls.map(([ms]) => ms)).toContain(300_000);
    // A caller with less time than the app takes ends at its own deadline, not the app's answer.
    await expect(readAppResponse(slow.url, request, 10_000, new AbortController().signal)).rejects.toThrow("the app didn't answer");
  } finally {
    await slow.close();
  }
});

test("a caller that stops waiting ends the app fetch at once", async () => {
  const late = await app(5_000);
  const gone = new AbortController();
  const started = Date.now();
  try {
    const answer = readAppResponse(late.url, request, 300_000, gone.signal);
    await late.received;
    gone.abort();
    await expect(answer).rejects.toThrow("the caller stopped waiting");
    expect(Date.now() - started).toBeLessThan(1_000);
  } finally {
    await late.close();
  }
});
