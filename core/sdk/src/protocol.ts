import { z } from "zod";

// The module worker protocol: newline-delimited JSON-RPC 2.0 over one Unix socket per worker, both directions. Both sides
// parse every line with these schemas.
export const MAX_LINE = 16 * 1024 * 1024;

export const CallId = z.string().min(1).max(64).brand<"CallId">();
export type CallId = z.infer<typeof CallId>;

// The attempt a call runs as (phase 1's AttemptRef, carried as data).
export const AttemptRef = z.object({
  ws: z.uuid(),
  agent: z.uuid(),
  task: z.uuid(),
  attempt: z.string().min(1),
  fence: z.number().int(),
  authority: z.enum(["owner", "external"]),
});
export type AttemptRef = z.infer<typeof AttemptRef>;

export const Bound = z.object({ connection: z.string().min(1), account: z.string().min(1) });
export type Bound = z.infer<typeof Bound>;

const Subject = z.object({ issuer: z.string().min(1), id: z.string().min(1) });
// A call made for someone other than the owner, under a request policy: who asks, through which offer and capability, and how
// its result may be released. The host derives it from the attempt's or write's policy; a module never sets it.
export const Outside = z.object({
  principal: z.object({ subject: Subject, represents: Subject.nullable(), org: z.string().nullable(), email: z.string().nullable(), team: z.boolean() }).loose(),
  offer: z.object({ name: z.string().min(1), version: z.number().int().positive() }).nullable(),
  capability: z.object({ name: z.string().min(1), version: z.number().int().positive() }),
  policy: z.uuid(),
  ask: z.uuid().nullable(),
  release: z.enum(["conversation", "requester_only"]),
});
export type Outside = z.infer<typeof Outside>;

const name = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/);
// Tool names follow their vendor, so they are any text without whitespace; manifests and ops share this rule.
export const ToolName = z.string().regex(/^\S+$/, "a tool name has no whitespace");
// `tool:` and `plan:` name a connection and its tool.
const connectionTool = z.string().regex(/^[a-z0-9][a-z0-9_-]*\.\S+$/);
// `status`: an http write whose answer was lost, asked of its module with the stored arguments and the connection's
// credential, answers { state: "delivered", result? } only from its own mark at the vendor, else failed or unknown.
// `delivered`: an http write the vendor confirmed, with its result, for the module to record what it made.
// `answered`: the vendor's answer to each request of an http write sent with the connection's own sign-in (an error's body,
// headers redacted), for the module to raise or clear a need it names (one organization's single sign-on); it changes
// nothing about the write.
// `answer`: a read the connection lists under `tools.answer`, asked of its module before the vendor: `{ result }` serves it
// (the vendor is never asked), `{ refuse }` refuses it, anything else sends it to the vendor as usual.
// `waits`: whether the module holds a wait it armed for a task (`{ task }` → `{ armed }`), so the kernel, which can't read the
// module's own tables, knows the task will be woken.
export const HOOKS = ["tools", "args", "result", "status", "validate", "delivered", "answered", "answer", "waits"] as const;
export type HookName = (typeof HOOKS)[number];

// The op namespaces every worker speaks; later phases add theirs through the module host's `registerOpNamespace`.
export const CORE_OPS = {
  tool: connectionTool,
  plan: connectionTool,
  hook: z.enum(HOOKS),
  setup: z.string().regex(/^[a-z0-9][a-z0-9_-]*\.[a-z0-9][a-z0-9_-]*$/),
} as const;
export const opParts = (op: string): { ns: string; rest: string } | undefined => {
  const i = op.indexOf(":");
  if (i <= 0 || i === op.length - 1) return undefined;
  return { ns: op.slice(0, i), rest: op.slice(i + 1) };
};

export const Invoke = z.object({
  call: CallId,
  deadline: z.number().int().positive(),
  module: name,
  op: z.string().min(3).max(512),
  input: z.unknown(),
  ref: AttemptRef.optional(),
  bound: Bound.optional(),
  outside: Outside.optional(),
  // A write tool run by the kernel's executor, under the write's effect key.
  execute: z.object({ effectKey: z.string().min(1).max(512) }).optional(),
});
export type Invoke = z.infer<typeof Invoke>;

const id = z.union([z.number().int(), z.string().min(1).max(64)]);
const v = z.literal("2.0");

// Kernel -> worker.
export const KernelRequest = z.discriminatedUnion("method", [
  z.object({ jsonrpc: v, id, method: z.literal("ping") }),
  z.object({ jsonrpc: v, id, method: z.literal("invoke"), params: Invoke }),
]);
export const KernelNotice = z.discriminatedUnion("method", [
  z.object({ jsonrpc: v, method: z.literal("renew"), params: z.object({ call: CallId, deadline: z.number().int().positive() }) }),
  z.object({ jsonrpc: v, method: z.literal("cancel"), params: z.object({ call: CallId }) }),
  z.object({ jsonrpc: v, method: z.literal("data"), params: z.object({ call: CallId, frame: z.unknown(), stream: z.string().optional() }) }),
]);

// Worker -> kernel: a host call, made with the worker's capability token on behalf of one live call.
export const HostCall = z.object({ cap: z.string().min(1).max(512), call: CallId, fn: z.string().regex(/^[a-z][a-z_]*\.[a-z][a-z_]*$/), args: z.unknown() });
export type HostCall = z.infer<typeof HostCall>;
export const WorkerRequest = z.object({ jsonrpc: v, id, method: z.literal("host"), params: HostCall });
// Worker -> kernel: the call whose module code is running now; `running: false` says it yielded. A worker killed for
// silence is blamed on the last call it was running.
export const WorkerNotice = z.object({ jsonrpc: v, method: z.literal("executing"), params: z.object({ call: CallId, running: z.boolean() }) });
export type WorkerNotice = z.infer<typeof WorkerNotice>;

const RpcError = z.object({ code: z.number().int(), message: z.string(), data: z.unknown().optional() });
export const Response = z.union([
  z.object({ jsonrpc: v, id, result: z.unknown() }).strict(),
  z.object({ jsonrpc: v, id, error: RpcError }).strict(),
]);
export type Response = z.infer<typeof Response>;

// Error codes the kernel answers a host call with; a refusal never says more than which check failed.
// `declined`: module code threw `Refused` (an argument or precondition it checked before sending anything).
// `none`: the module defines no handler for the op (an optional hook it may leave out).
// db_only: an event delivery called a host function other than database work (it belongs in the module's work pass).
export const ERR = { refused: 1, failed: 2, timeout: 3, cancelled: 4, none: 5, later: 6, declined: 7, unauthorized: 8, db_only: 9, parse: -32700, method: -32601 } as const;

export const encode = (msg: unknown): string => `${JSON.stringify(msg)}\n`;

// Splits a byte stream into lines; a line over MAX_LINE bytes closes the connection (the caller's `tooLong`) before it
// is dispatched. A partial line is kept in one growable buffer, so memory follows the line's size, not its chunk count.
export function lineReader(onLine: (line: string) => void, tooLong: () => void): (chunk: Uint8Array | string) => void {
  let acc = Buffer.alloc(0);
  let size = 0;
  let dead = false;
  const keep = (b: Buffer) => {
    if (size + b.length > acc.length) {
      const grown = Buffer.alloc(Math.min(MAX_LINE, Math.max(4096, acc.length * 2, size + b.length)));
      acc.copy(grown, 0, 0, size);
      acc = grown;
    }
    b.copy(acc, size);
    size += b.length;
  };
  return (chunk) => {
    if (dead) return;
    let buf = typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let nl = buf.indexOf(10);
    while (nl >= 0 && size + nl <= MAX_LINE) {
      keep(buf.subarray(0, nl));
      const line = acc.toString("utf8", 0, size);
      size = 0;
      // A large line's buffer is let go once decoded; small ones reuse it.
      if (acc.length > 65_536) acc = Buffer.alloc(0);
      buf = buf.subarray(nl + 1);
      if (line.trim()) onLine(line);
      nl = buf.indexOf(10);
    }
    if (size + (nl >= 0 ? nl : buf.length) > MAX_LINE) {
      dead = true;
      acc = Buffer.alloc(0);
      tooLong();
      return;
    }
    keep(buf);
  };
}

export const parseJson = (line: string): unknown => {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
};
