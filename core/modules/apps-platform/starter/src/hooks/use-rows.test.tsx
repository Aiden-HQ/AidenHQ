// useRows and the blocks bound to it: the rows come from the app's own API, loading and failure show in place, Try again reloads.
import { afterEach, expect, test } from "bun:test"
import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { BarListFromRows } from "@/components/blocks/charts"
import { KpiFromRows } from "@/components/blocks/kpi"

const real = globalThis.fetch
afterEach(() => void (globalThis.fetch = real))
const serve = (...answers: (object | number)[]) => {
  const asked: string[] = []
  globalThis.fetch = (async (url: string) => {
    asked.push(url)
    const a = answers.shift()!
    return typeof a === "number" ? new Response("no", { status: a }) : Response.json(a)
  }) as typeof fetch
  return asked
}

test("a KPI shows the figure computed from its API's rows, with a skeleton until then", async () => {
  const asked = serve({ items: [{ n: 2 }, { n: 5 }] })
  render(<KpiFromRows<{ n: number }> path="/api/items" label="Open items" value={(rows) => rows.reduce((t, r) => t + r.n, 0)} />)
  expect(screen.getByRole("status", { name: "Loading Open items" })).toBeTruthy()
  expect(await screen.findByText("7")).toBeTruthy()
  expect(asked).toEqual(["/api/items"])
})
