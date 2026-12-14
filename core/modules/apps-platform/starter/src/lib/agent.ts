// The page's own line to the app's agent, same origin through the gate (so the viewer is verified, never claimed). Off the
// platform the path doesn't exist: these reject, and feedback() does nothing.
const ASK = "/.aidenhq/ask"
const POLL_MS = 2000

export type Answer = { status: "open" | "answered" | "done" | "declined"; reply: string | null }

// One key per submission: sent again after a restart (a 5xx) or a dropped connection, it is the same request, never a second one.
async function post(body: Record<string, unknown>): Promise<{ id: string }> {
  const key = crypto.randomUUID()
  for (let tries = 1; ; tries++) {
    const r = await fetch(ASK, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, key }) }).catch(() => null)
    const got: { id: string } | null = r?.ok ? await r.json().catch(() => null) : null
    if (got) return got
    if ((r && !r.ok && r.status < 500) || tries >= 3) throw new Error(`the agent couldn't take that (${r?.status ?? "no answer"})`)
    await new Promise((ok) => setTimeout(ok, POLL_MS))
  }
}

/** Free text to the app's agent; read its answer with reply(id). */
export const ask = (text: string) => post({ text })

/** One of the app's declared actions (registry `actions`), inputs by name. */
export const act = (name: string, inputs: Record<string, string> = {}) => post({ action: name, inputs })

/** Waits for the agent's answer to ask() or act(): resolves when it is no longer open, or with status "open" at the timeout. A restart (a 5xx or a dropped connection) is waited through; a 4xx, or no readable answer by the timeout, throws. */
export async function reply(id: string, { timeoutMs = 120_000 }: { timeoutMs?: number } = {}): Promise<Answer> {
  const end = Date.now() + timeoutMs
  for (;;) {
    const left = Math.max(end - Date.now(), 1)
    const r = await fetch(`${ASK}/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(left) }).catch(() => null)
    if (r && r.status >= 400 && r.status < 500) throw new Error(`no answer to read (${r.status})`)
    const a: Answer | null = r?.ok ? await r.json().catch(() => null) : null
    if (a && (a.status !== "open" || Date.now() >= end)) return a
    if (Date.now() + POLL_MS >= end) {
      if (a) return a
      throw new Error("couldn't confirm the answer (the server didn't respond in time)")
    }
    await new Promise((ok) => setTimeout(ok, POLL_MS))
  }
}

/** Call after the server stored what people sent into the app's own intake: the app's agent wakes and reads it through the app. Only the fact travels, never the text. */
export function feedback(): void {
  // ignore: the signal is best effort
  void fetch(ASK, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "feedback" }) }).catch(() => {})
}
