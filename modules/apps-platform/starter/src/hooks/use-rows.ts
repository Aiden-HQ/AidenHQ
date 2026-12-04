import * as React from "react"

// The rows of one list from the app's own API: `GET <path>` answers `{ items: [...] }` (server.mjs `/api/items` is the example).
// A refresh of the same path keeps the old rows on screen; a new path starts from loading, and an answer for an earlier path
// or request never replaces a later one. `setRows` is for optimistic edits (use-projects.ts). A null path loads nothing and
// stays "loading". The data-bound blocks (KpiFromRows, BarListFromRows, useRowsPage) and pages take their rows from here.

export type Rows<T> = {
  status: "loading" | "ready" | "error"
  rows: T[]
  error?: string
  reload: () => Promise<void>
  setRows: React.Dispatch<React.SetStateAction<T[]>>
}

type State<T> = { path: string | null; status: Rows<T>["status"]; rows: T[]; error?: string }

export function useRows<T>(path: string | null): Rows<T> {
  const [state, setState] = React.useState<State<T>>({ path, status: "loading", rows: [] })
  const latest = React.useRef(0) // the newest request: older answers are dropped
  const current = React.useRef(path) // a reload captured for an earlier path (a save handler) does nothing
  current.current = path

  const reload = React.useCallback(async () => {
    if (path === null || path !== current.current) return
    const mine = ++latest.current
    setState((s) => (s.path === path ? { ...s, status: s.rows.length ? "ready" : "loading", error: undefined } : { path, status: "loading", rows: [] }))
    try {
      const res = await fetch(path)
      if (!res.ok) throw new Error(`The server answered ${res.status}.`)
      const { items } = (await res.json()) as { items: T[] }
      if (mine === latest.current) setState({ path, status: "ready", rows: items })
    } catch (e) {
      if (mine === latest.current) setState((s) => ({ path, status: "error", rows: s.path === path ? s.rows : [], error: e instanceof Error ? e.message : String(e) }))
    }
  }, [path])

  React.useEffect(() => {
    void reload()
    return () => void latest.current++ // a path change or unmount ends the request in flight
  }, [reload])

  const setRows = React.useCallback<Rows<T>["setRows"]>((next) => setState((s) => ({ ...s, rows: typeof next === "function" ? next(s.rows) : next })), [])
  // Another path's rows are never shown under this one while it loads.
  const shown = state.path === path ? state : { path, status: "loading" as const, rows: [] as T[] }
  return { status: shown.status, rows: shown.rows, error: "error" in shown ? shown.error : undefined, reload, setRows }
}
