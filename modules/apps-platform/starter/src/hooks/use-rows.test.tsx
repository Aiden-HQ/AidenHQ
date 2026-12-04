// useRows and the blocks bound to it: the rows come from the app's own API, loading and failure show in place, Try again reloads.
import { afterEach, expect, test } from "bun:test"
import { render, screen } from "@testing-library/react"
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

test("a failed load says so and Try again loads it", async () => {
  serve(500, { items: [{ team: "Data", n: 3 }] })
  render(<BarListFromRows<{ team: string; n: number }> path="/api/items" title="By team" bar={(r) => ({ label: r.team, value: r.n })} takeaway={(rows) => `${rows.length} team`} />)
  expect((await screen.findByRole("alert")).textContent).toContain("The server answered 500.")
  await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }))
  expect(await screen.findByText("1 team")).toBeTruthy()
  expect(screen.getByText("Data")).toBeTruthy()
})
