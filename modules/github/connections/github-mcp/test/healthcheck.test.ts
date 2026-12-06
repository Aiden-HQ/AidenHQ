// The image's healthcheck counts the MCP listeners, not only the code host: a process serving 8100 with 8086 or 8087 gone is
// up but not serving, and the healthcheck must say so.
import { createServer, type Server } from "node:http";
import { expect, it } from "bun:test";
import { unserved } from "../src/healthcheck.js";

const listen = (server: Server): Promise<number> => new Promise((ok) => server.listen(0, "127.0.0.1", () => ok((server.address() as { port: number }).port)));
const close = (server: Server) => new Promise<void>((ok) => server.close(() => ok()));
/** A port nothing listens on: bind one, learn its number, release it. */
const released = async (): Promise<number> => {
  const server = createServer();
  const port = await listen(server);
  await close(server);
  return port;
};

it("a process serving the code-host port but not an MCP port is not-ok; all of them serving is ok", async () => {
  const codehost = createServer((_, res) => res.writeHead(200).end("ok"));
  const mcp = createServer();
  const codehostPort = await listen(codehost);
  const listening = await listen(mcp);
  const notListening = await released();
  expect(await unserved({ codehost: codehostPort, mcp: [notListening, listening], timeoutMs: 500 })).toEqual([notListening]);
  expect(await unserved({ codehost: codehostPort, mcp: [listening, codehostPort], timeoutMs: 500 })).toEqual([]);
  await close(mcp);
  await close(codehost);
});

it("a code-host port answering an error is not-ok, MCP listeners or not", async () => {
  const codehost = createServer((_, res) => res.writeHead(503).end("{}"));
  const mcp = createServer();
  const codehostPort = await listen(codehost);
  const listening = await listen(mcp);
  expect(await unserved({ codehost: codehostPort, mcp: [listening], timeoutMs: 500 })).toEqual([codehostPort]);
  await close(mcp);
  await close(codehost);
});
