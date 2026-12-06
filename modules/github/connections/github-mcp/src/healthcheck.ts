// The image's healthcheck: one process serves the code host (8100) and both MCP listeners (8086 AidenHQ's tools, 8087
// GitHub's own MCP and the sign-in), so it is healthy only while all three accept connections. A container answering 8100
// with an MCP listener gone is up but not serving, which the code-host port alone never showed.
import { connect } from "node:net";
import { fileURLToPath } from "node:url";

/** Whether something accepts a TCP connection on 127.0.0.1:port within `timeoutMs`. */
function accepting(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((settle) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      socket.destroy();
      settle(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** The code host's own /healthz answers ok. */
async function codehostAnswers(port: number, timeoutMs: number): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(timeoutMs) })).ok;
  } catch {
    // ignore: not answering is not healthy
    return false;
  }
}

type HealthcheckPorts = { codehost: number; mcp: readonly number[]; timeoutMs: number };

/** The ports not serving: the code host first, then each MCP listener; empty when every one is. */
export async function unserved({ codehost, mcp, timeoutMs }: HealthcheckPorts): Promise<number[]> {
  const ports = [codehost, ...mcp];
  const ok = await Promise.all([codehostAnswers(codehost, timeoutMs), ...mcp.map((port) => accepting(port, timeoutMs))]);
  return ports.filter((_, i) => !ok[i]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Under the image's 5 s HEALTHCHECK timeout, so a quiet port is reported before Docker kills the probe.
  const unservedPorts = await unserved({ codehost: 8100, mcp: [8086, 8087], timeoutMs: 4_000 });
  if (unservedPorts.length) console.log(JSON.stringify({ ok: false, unserved: unservedPorts }));
  process.exit(unservedPorts.length ? 1 : 0);
}
