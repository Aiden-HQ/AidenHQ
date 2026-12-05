import { spawn, type ChildProcess } from "node:child_process";

export interface Server {
  url: string;
  child: ChildProcess;
  call(method: string, path: string, body?: unknown): Promise<any>;
  /** Reconnects until stop(); resolves once connected, so no event of a later prompt is missed. */
  events(onEvent: (ev: any) => void): Promise<void>;
  stop(): Promise<void>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function serve(o: { bin?: string; port: number; password: string; env: NodeJS.ProcessEnv; cwd?: string; hostname?: string; readyMs?: number }): Promise<Server> {
  const url = `http://127.0.0.1:${o.port}`;
  const auth = `Basic ${Buffer.from(`opencode:${o.password}`).toString("base64")}`;
  const spawnChild = () => {
    const child = spawn(o.bin ?? "opencode", ["serve", "--hostname", o.hostname ?? "0.0.0.0", "--port", String(o.port)], { env: { ...o.env, OPENCODE_SERVER_PASSWORD: o.password }, cwd: o.cwd, stdio: ["ignore", "inherit", "inherit"] });
    let dead = false;
    child.on("exit", () => { dead = true; });
    child.on("error", () => { dead = true; });
    return { child, isDead: () => dead };
  };
  let stopped = false;
  // Every call has a deadline: a request opencode accepts while still starting can go unanswered for good (1.19.6).
  const call = async (method: string, path: string, body?: unknown, timeoutMs = 60_000) => {
    const r = await fetch(url + path, { method, signal: AbortSignal.timeout(timeoutMs), headers: { authorization: auth, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    if (!r.ok) throw new Error(`opencode ${method} ${path}: ${r.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : undefined;
  };
  const readyMs = o.readyMs ?? 120_000;
  // Ready once /session/status answers; each try gets 10 s (the first one also builds opencode's instance) or what is left of the 2 minutes, so a probe never outlives the deadline.
  const waitReady = async ({ isDead }: { isDead: () => boolean }): Promise<string | undefined> => {
    const until = Date.now() + readyMs;
    for (;;) {
      if (isDead()) throw new Error("opencode serve exited before it answered");
      try { await call("GET", "/session/status", undefined, Math.max(1, Math.min(10_000, until - Date.now()))); return; } catch (e) {
        if (Date.now() > until) {
          const exited = isDead();
          return `opencode serve never answered within ${Math.round(readyMs / 1000)} s (${exited ? "child exited" : "still running"}, last probe: ${String((e as Error)?.message ?? e).replace(/\s+/g, " ").slice(0, 200)})`;
        }
        await sleep(200);
      }
    }
  };
  // opencode 1.19.6 can bind the socket and never answer its first request: a readiness timeout gets one respawn on the same
  // port, with the same budget. A child that exited is not retried, and only the second timeout gives up.
  const stopChild = async ({ child, isDead }: { child: ChildProcess; isDead: () => boolean }) => {
    if (isDead()) return;
    const exited = new Promise<void>((r) => child.once("exit", () => r()));
    child.kill("SIGKILL");   // a server that never came up is not left behind by the failed job
    await Promise.race([exited, sleep(2000)]);
  };
  let current = spawnChild();
  for (let attempt = 1; ; attempt++) {
    const failure = await waitReady(current);
    if (!failure) break;
    await stopChild(current);
    if (attempt === 2) throw new Error(failure);
    current = spawnChild();
  }
  const { child, isDead: dead } = current;
  const events: Server["events"] = (onEvent) => {
    let connected!: () => void;
    let failed!: (e: Error) => void;
    const ready = new Promise<void>((r, j) => { connected = r; failed = j; });
    const deadline = setTimeout(() => failed(new Error("opencode's event stream never connected")), 120_000);
    void ready.then(() => clearTimeout(deadline), () => clearTimeout(deadline));
    void (async () => {
      while (!stopped) {
        if (dead()) { failed(new Error("opencode serve exited before its event stream connected")); return; }
        try {
          // The stream's headers get 10 s; once they arrive the stream stays open as long as the server keeps it.
          const ac = new AbortController();
          const timer = setTimeout(() => ac.abort(), 10_000);
          const r = await fetch(url + "/event", { headers: { authorization: auth }, signal: ac.signal }).finally(() => clearTimeout(timer));
          if (!r.ok || !r.body) throw new Error(`/event answered ${r.status}`);
          connected();
          const dec = new TextDecoder();
          let buf = "";
          for await (const chunk of r.body as any) {
            buf += dec.decode(chunk, { stream: true });
            for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
              const frame = buf.slice(0, i);
              buf = buf.slice(i + 2);
              const data = frame.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
              // ignore: a body that isn't JSON reads as none
              if (data) try { onEvent(JSON.parse(data)); } catch {}
            }
          }
        // ignore: the stream ended; the loop reconnects
        } catch {}
        if (!stopped) await sleep(1000);
      }
    })();
    return ready;
  };
  return {
    url, child, call, events,
    async stop() {
      stopped = true;
      if (dead()) return;
      child.kill("SIGTERM");
      await new Promise((r) => { child.on("exit", r); setTimeout(() => { child.kill("SIGKILL"); r(0); }, 5000); });
    },
  };
}
