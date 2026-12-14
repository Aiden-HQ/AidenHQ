// Call Aiden's connections as the app (`calls:` in its registry entry: connection -> tools). The platform mounts the app's own
// credential at /run/secrets/AIDENHQ_APP_TOKEN and sets AIDENHQ_TOOLS_URL; the app holds no vendor credential. A read answers at
// once. A write goes through the same gates as an agent's: it runs now, or waits for its review and answers
// `{ pending: true, record }`; read its outcome later with `status(record)`. A write needs `idempotencyKey`: your id for the one
// thing a person asked for (store it with that submission, and send the same key when you retry it). The same key never runs the
// write twice: it answers the first call's result again. Record which person clicked in your own database: the kernel sees only
// the app.
import { readFileSync } from "node:fs"

export type Pending = { pending: true; record: string }
/** done: it ran; failed: it ran and failed, or never ran; unknown: it may have run and its answer was lost (never retry it blindly); refused: rejected or cancelled. */
export type Status = { id: string; state: "pending" | "done" | "failed" | "unknown" | "refused"; text?: string }

const base = () => (process.env.AIDENHQ_TOOLS_URL ?? "").replace(/\/$/, "")
// Read on every call: a redeploy rotates it in place.
const token = () => readFileSync(process.env.AIDENHQ_APP_TOKEN_FILE ?? "/run/secrets/AIDENHQ_APP_TOKEN", "utf8").trim()

async function kernel(path: string, init: RequestInit = {}): Promise<Response> {
  if (!base()) throw new Error("AIDENHQ_TOOLS_URL is unset: this app declares no calls")
  return fetch(`${base()}${path}`, { ...init, headers: { ...init.headers, authorization: `Bearer ${token()}` }, signal: AbortSignal.timeout(330_000) })
}

/** One tool call as the app: its result (the tool's JSON-RPC `result`), or `{ pending, record }` for a write that waits. A write without `idempotencyKey` is refused. */
export async function call<T = unknown>(connection: string, tool: string, args: Record<string, unknown> = {}, { idempotencyKey }: { idempotencyKey?: string } = {}): Promise<T | Pending> {
  const res = await kernel(`/c/${encodeURIComponent(connection)}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args, ...(idempotencyKey ? { _meta: { idempotency_key: idempotencyKey } } : {}) } }),
  })
  const pending = res.headers.get("x-aidenhq-pending")
  const record = res.headers.get("x-aidenhq-record")
  const text = await res.text()
  if (pending) return { pending: true, record: pending }
  let body: { result?: { isError?: boolean; content?: { text?: string }[] }; error?: { message?: string } }
  try {
    const line = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))?.slice(5) ?? ""
    body = JSON.parse(line)
  } catch {
    throw new Error(`${connection}.${tool}: ${res.status} ${text.slice(0, 300)}${record ? ` (record ${record}: read status() for its outcome)` : ""}`)
  }
  if (!res.ok && !body.error) throw new Error(`${connection}.${tool}: ${res.status} ${text.slice(0, 300)}${record ? ` (record ${record})` : ""}`)
  if (!body.error && body.result === undefined) throw new Error(`${connection}.${tool}: the answer has no result`)
  if (body.error || body.result?.isError) throw new Error(`${connection}.${tool}: ${body.error?.message ?? body.result?.content?.map((c) => c.text).join("\n") ?? "failed"}${record ? ` (record ${record})` : ""}`)
  return body.result as T
}

/** A write's outcome by its record id (from `{ pending, record }`, or the record an error names). */
export async function status(record: string): Promise<Status> {
  const res = await kernel(`/records/${encodeURIComponent(record)}`)
  if (!res.ok) throw new Error(`status ${record}: ${res.status} ${(await res.text()).slice(0, 300)}`)
  return (await res.json()) as Status
}
