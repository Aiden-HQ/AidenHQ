import * as React from "react"
import { useRows } from "@/hooks/use-rows"
import type { Project, Status } from "@/lib/projects"

// The projects from the app's API (useRows). `setStatus` is optimistic: the row changes at once and rolls back if the server refuses.
// Sample only: ?preview=loading|error|empty shows that state without a server that fails on cue (loading and error skip the
// API entirely), and ?seed=worst loads the server's worst-case rows (see server.mjs). Delete both with the sample data.

export function useProjects() {
  const params = new URLSearchParams(location.search)
  const preview = params.get("preview")
  const seed = params.get("seed")
  // The preview states never load: the sample shows each of them without a server that fails on cue.
  const loaded = useRows<Project>(preview === "loading" || preview === "error" ? null : seed ? `/api/items?seed=${encodeURIComponent(seed)}` : "/api/items")
  const { setRows, reload } = loaded
  const state =
    preview === "loading" ? { status: "loading" as const, items: [] as Project[], error: undefined }
    : preview === "error" ? { status: "error" as const, items: [] as Project[], error: "The server didn't answer." }
    : { status: loaded.status, items: preview === "empty" ? [] : loaded.rows, error: loaded.error }

  const current = React.useRef(state)
  current.current = state

  // Saves of one project run one after another and only the newest one touches the row: a slower, older answer can never
  // overwrite a newer pick, and a failure rolls back to the last row the server confirmed.
  const latest = React.useRef(new Map<string, number>())
  const queued = React.useRef(new Map<string, { tail: Promise<unknown>; pending: number; confirmed?: Project }>())
  const setStatus = React.useCallback((id: string, status: Status) => {
    const q = queued.current.get(id) ?? { tail: Promise.resolve(), pending: 0 }
    queued.current.set(id, q)
    const before = current.current.items.find((p) => p.id === id)
    if (q.pending === 0) q.confirmed = before
    q.pending++
    const n = (latest.current.get(id) ?? 0) + 1
    latest.current.set(id, n)
    setRows((rows) => rows.map((p) => (p.id === id ? { ...p, status } : p)))
    const save = async () => {
      try {
        const res = await fetch(`/api/items/${encodeURIComponent(id)}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ status }),
        })
        if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `The server answered ${res.status}.`)
        const saved = (await res.json()) as Project
        q.confirmed = saved
        if (latest.current.get(id) === n) setRows((rows) => rows.map((p) => (p.id === id ? saved : p)))
        return { ok: true as const, before }
      } catch (e) {
        const back = q.confirmed
        if (latest.current.get(id) === n && back) setRows((rows) => rows.map((p) => (p.id === id ? back : p)))
        return { ok: false as const, error: e instanceof Error ? e.message : String(e) }
      } finally {
        q.pending--
      }
    }
    const done = q.tail.then(save)
    q.tail = done
    return done
  }, [setRows])

  return { ...state, reload, setStatus }
}
