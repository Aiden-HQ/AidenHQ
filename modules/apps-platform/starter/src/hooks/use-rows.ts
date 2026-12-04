import * as React from "react"

// The rows of one list from the app's own API: `GET <path>` answers `{ items: [...] }` (server.mjs `/api/items` is the example).
// A refresh keeps the old rows on screen; `setRows` is for optimistic edits (use-projects.ts). A null path loads nothing and
// stays "loading". The data-bound blocks (KpiFromRows, BarListFromRows, useRowsPage) and pages take their rows from here.

export type Rows<T> = {
  status: "loading" | "ready" | "error"
  rows: T[]
  error?: string
  reload: () => Promise<void>
  setRows: React.Dispatch<React.SetStateAction<T[]>>
}

export function useRows<T>(path: string | null): Rows<T> {
  const [state, setState] = React.useState<{ status: Rows<T>["status"]; rows: T[]; error?: string }>({ status: "loading", rows: [] })

  const reload = React.useCallback(async () => {
    if (path === null) return
    setState((s) => ({ ...s, status: s.rows.length ? "ready" : "loading", error: undefined }))
    try {
      const res = await fetch(path)
      if (!res.ok) throw new Error(`The server answered ${res.status}.`)
      const { items } = (await res.json()) as { items: T[] }
      setState({ status: "ready", rows: items })
    } catch (e) {
      setState((s) => ({ ...s, status: "error", error: e instanceof Error ? e.message : String(e) }))
    }
  }, [path])

  React.useEffect(() => void reload(), [reload])

  const setRows = React.useCallback<Rows<T>["setRows"]>((next) => setState((s) => ({ ...s, rows: typeof next === "function" ? next(s.rows) : next })), [])
  return { ...state, reload, setRows }
}
