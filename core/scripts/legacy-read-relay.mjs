// Runs on the legacy instance's server, fed over ssh by `record-legacy-tape.ts`: one JSON line per tool read in
// (`{ id, connection, tool, args }`), one answer line out (`{ id, answer }`, the shape core's `tools.call` answers). Each read
// goes through the legacy kernel's tool proxy as the module that already makes it (its own token and `calls:` grant), so the
// credential never leaves the server. Only a tool the connection tags `read` (and no write or destructive tag) is sent, and at
// most `max` reads in all (argv). Nothing is written on the server.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createInterface } from "node:readline";

const root = `${homedir()}/aidenhq`;
const { mcp } = await import(`file://${root}/kernel/sdk/src/tools-client.ts`);
const config = (name) => JSON.parse(readFileSync(`${root}/config/kernel/${name}.json`, "utf8"));
const connections = config("connections");
const modules = config("modules").modules;
const max = Number(process.argv[1]);
if (!Number.isInteger(max) || max <= 0) throw new Error("the relay's read cap (argv) must be a positive whole number");
let sent = 0;

// The proxy fences an untrusted connection's text for agents; this caller is code, so it reads inside the fence.
const OPEN = "<untrusted-data";
const CLOSE = "</untrusted-data>";
const unfence = (s) => {
  const open = s.indexOf(OPEN);
  const start = open < 0 ? -1 : s.indexOf(">\n", open);
  const end = s.lastIndexOf(`\n${CLOSE}`);
  return start >= 0 && end > start ? s.slice(start + 2, end) : s;
};
const text = (result) => (Array.isArray(result?.content) ? result.content : []).map((c) => (c?.type === "text" ? unfence(String(c.text)) : JSON.stringify(c))).join("\n");

const clients = new Map();
function client(module, token) {
  if (!clients.has(module)) {
    const key = readFileSync(`${homedir()}/.config/aidenhq/${token}`, "utf8").trim();
    clients.set(module, mcp({ url: (c) => `http://10.231.0.1:3130/c/${encodeURIComponent(c)}/mcp`, headers: { authorization: `Bearer ${key}` } }));
  }
  return clients.get(module);
}

async function read(connection, tool, args) {
  const c = Object.hasOwn(connections, connection) ? connections[connection] : undefined;
  if (!c) return { kind: "refused", why: `no connection ${connection}` };
  const tags = c.tools;
  if (!tags.read.includes(tool) || tags.write.includes(tool) || tags.destructive.includes(tool)) return { kind: "refused", why: `${connection}.${tool} is not a read` };
  const holder = Object.entries(modules).find(([, m]) => m.token && m.tools?.[connection]?.includes(tool));
  if (!holder) return { kind: "refused", why: `no legacy module reads ${connection}.${tool}` };
  if (++sent > max) throw new Error(`the relay's cap of ${max} reads is spent`);
  const { message } = await client(holder[0], holder[1].token).request(connection, "tools/call", { name: tool, arguments: args }, { signal: AbortSignal.timeout(120_000), tool });
  if (message.error) return { kind: "failed", error: unfence(String(message.error.message ?? "")) };
  // As core's tool host answers a module (src/modhost/tools.ts): an error is `failed`, otherwise the text.
  // The legacy proxy drops structured content from an untrusted connection's answer, so the text is all there is.
  return message.result?.isError ? { kind: "failed", error: text(message.result) } : { kind: "ok", result: text(message.result) };
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const { id, connection, tool, args } = JSON.parse(line);
  const answer = await read(connection, tool, args).catch((e) => ({ kind: "failed", error: String(e?.message ?? e) }));
  process.stdout.write(`${JSON.stringify({ id, answer })}\n`);
  if (sent > max) process.exit(3);
}
