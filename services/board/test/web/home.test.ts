// Home (web/src/Home.tsx): the greeting counts what needs the owner, rows are answered and snoozed in place from the keyboard,
// a block without data is left out, the cursor moves once per snapshot, and #/approvals/<id> opens a card that isn't listed.
import { afterEach, describe, expect, it } from "bun:test";
import { act } from "react";
import { answer, card, home, key, mountApp, settle, unmountApp } from "./app-fixture";
import { addDays, todayIn, untilLabel } from "../../web/src/util";

afterEach(unmountApp);

const SNOOZE_KEY = "id-815:2026-11-26T07:00:00Z";
/** Tomorrow in the board's zone (the fixture's UTC): S's own date, and the menu's first preset. */
const TOMORROW = () => addDays(todayIn("UTC"), 1);
/** Home whose GET leaves out rows snoozed through POST /api/home/snooze; `expire` makes the next read return them. */
function snoozeRoutes() {
  const key = (r: { id: string; waitSince?: string }) => (r.waitSince ? `${r.id}:${r.waitSince}` : r.id);
  const snoozed = new Set<string>();
  let expired = false;
  const route = (path: string, method: string, body: unknown) => {
    if (path === "/api/home/snooze" && method === "POST") {
      const b = body as { id: string; on: boolean; date?: string };
      if (b.on) snoozed.add(b.id);
      else snoozed.delete(b.id);
      return answer({ until: "2026-11-27T08:00:00Z" });
    }
    if ((path === "/api/home" || path.startsWith("/api/home?")) && method === "GET")
      return answer({ ...home, needs: expired ? home.needs : home.needs.filter((r) => !snoozed.has(key(r))) });
    return undefined;
  };
  return { route, expire: () => { expired = true; snoozed.clear(); } };
}

describe("Home", () => {
  it("greets with the count of what needs the owner and leaves out an empty Today", async () => {
    const { el } = await mountApp("#/");
    expect(el.querySelector("h1")?.textContent).toContain("Three things need you; the rest is handled.");
    expect(el.textContent).not.toContain("Today");
  });

  it("approves the card row on J, J, E (newest first) with its digest, and shows a receipt with no Undo", async () => {
    const { el, sent } = await mountApp("#/");
    await key("j");
    await key("j");
    await key("e");
    await settle();
    const decide = sent.find((s) => s.path === `/api/approvals/${card.id}/decide`);
    expect(decide?.body).toMatchObject({ digest: card.digest, decision: "approve" });
    const row = el.querySelector(`#need-${card.id}`)!;
    expect(row.textContent).toContain("Approved");
    expect(row.textContent).not.toContain("Undo");
  });

  it("snoozes an answer row on S: it leaves the list at once, and Undo in the page toast brings it back", async () => {
    const s = snoozeRoutes();
    const { el, sent } = await mountApp("#/", s.route);
    await key("j");
    await key("s");
    await settle();
    expect(sent.find((s) => s.path === "/api/home/snooze")?.body).toEqual({ id: SNOOZE_KEY, on: true, date: TOMORROW() });
    expect(el.querySelector("#need-id-815")).toBeNull();
    expect(el.querySelector(".toast")?.textContent).toContain("Hidden until tomorrow");
    const undo = [...el.querySelectorAll<HTMLButtonElement>(".toast button")].find((b) => b.textContent === "Undo")!;
    expect(undo).toBeTruthy();
    await act(async () => undo.click());
    await settle();
    expect(sent.filter((s) => s.path === "/api/home/snooze").map((s) => s.body)).toContainEqual({ id: SNOOZE_KEY, on: false });
    expect(el.querySelector("#need-id-815")).not.toBeNull();
  });

  it("brings a snoozed row back, actionable, once its snooze has expired", async () => {
    const s = snoozeRoutes();
    const { el } = await mountApp("#/", s.route);
    await key("j");
    await key("s");
    await settle();
    expect(el.querySelector("#need-id-815")).toBeNull();
    s.expire();
    const { load } = await import("../../web/src/cache");
    const { QUERIES } = await import("../../web/src/queries");
    await act(async () => void (await load(QUERIES.home.key, QUERIES.home.fetch, false, true)));
    await settle();
    const row = el.querySelector("#need-id-815");
    expect(row).not.toBeNull();
    expect(row!.textContent).not.toContain("Hidden until");
    expect([...row!.querySelectorAll("button")].some((b) => b.textContent === "Last week")).toBe(true);
  });

  it("keeps a snoozed row hidden when a read started before the snooze lands after it", async () => {
    // A Home read in flight when S is pressed: it returns the old row after the POST, and the read queued behind it fails.
    // The cache must compare when a read started, not when its response arrived.
    let release!: (v: unknown) => void;
    let hang = false;
    let snoozed = false;
    const s = snoozeRoutes();
    const { el } = await mountApp("#/", (path, method, body) => {
      if (path.startsWith("/api/home") && method === "GET" && hang) {
        hang = false;
        return new Promise((r) => (release = r));
      }
      if (path.startsWith("/api/home") && method === "GET" && snoozed) return answer({ error: "gone" }, 500);
      const own = s.route(path, method, body);
      if (own && (body as { on?: boolean } | undefined)?.on === true) snoozed = true;
      return own;
    });
    await settle();
    // Start a read, and press S while it is in flight: it lands with the old row after the POST, and the reload fails.
    const { load } = await import("../../web/src/cache");
    const { QUERIES } = await import("../../web/src/queries");
    hang = true;
    const slow = load(QUERIES.home.key, QUERIES.home.fetch, false);
    await act(async () => void (await Promise.resolve()));
    await key("j");
    await key("s");
    await settle();
    expect(el.querySelector("#need-id-815")).toBeNull();
    // The older read (with the row) lands after the snooze: the row must stay hidden.
    await act(async () => release(answer(home)));
    await act(async () => void (await slow));
    await settle();
    expect(el.querySelector("#need-id-815")).toBeNull();
  });

  it("marks the snapshot seen once, and refetches keep the visit's window", async () => {
    const { sent } = await mountApp("#/");
    await settle();
    expect(sent.filter((s) => s.path === "/api/home/seen")).toEqual([{ path: "/api/home/seen", method: "POST", body: { as_of: home.as_of } }]);
    window.dispatchEvent(new Event("focus"));
    const { load } = await import("../../web/src/cache");
    const { QUERIES } = await import("../../web/src/queries");
    await act(async () => void (await load(QUERIES.home.key, QUERIES.home.fetch, false, true)));
    expect(sent.filter((s) => s.path.startsWith("/api/home?")).map((s) => s.path)).toContain(`/api/home?from=${encodeURIComponent(home.since_from)}`);
  });

  it("doesn't mark a later snapshot with nothing new (a mark emits home, which refetches)", async () => {
    let n = 0;
    const { sent } = await mountApp("#/", (path, method) => (path.startsWith("/api/home") && method === "GET" ? answer({ ...home, as_of: `2026-11-26T08:00:0${n++ % 10}.000Z` }) : undefined));
    const { load } = await import("../../web/src/cache");
    const { QUERIES } = await import("../../web/src/queries");
    await act(async () => void (await load(QUERIES.home.key, QUERIES.home.fetch, false, true)));
    await settle();
    expect(sent.filter((s) => s.path === "/api/home/seen")).toHaveLength(1);
  });

  it("opens a row in the drawer over the page, and Esc closes it", async () => {
    const { el } = await mountApp("#/");
    await act(async () => (el.querySelector<HTMLElement>("#need-id-815 .ui-digest-open")!).click());
    expect(el.querySelector(".home-drawer")?.textContent).toContain("Which week?");
    expect(el.querySelector(".home-needs")).not.toBeNull();
    await key("Escape");
    await settle();
    expect(el.querySelector(".home-drawer")).toBeNull();
  });

  it("expands Needs you in place to every row counted, since an approval card has no Tasks page to open", async () => {
    const face = (name: string) => ({ key: name.toLowerCase(), name, job: "Follow-ups", face: null, state: "needs" as const });
    const rows = Array.from({ length: 12 }, (_, i) => ({ id: `open-${i}`, kind: "open" as const, teammate: face("Tess"), since: `2026-11-26T0${String(i % 10)}:00:00Z`, task: { identifier: `WOR-${900 + i}`, title: `Reply ${i}` }, question: `Reply to Sam ${i}` }));
    const { el } = await mountApp("#/", (path) => (path.startsWith("/api/home") && !path.startsWith("/api/home/") ? answer({ ...home, needs: rows, greeting: { needs: rows.length } }) : undefined));
    await settle();
    // Ten newest listed; the header shows all twelve.
    expect([...el.querySelectorAll("[id^='need-open-']")].length).toBe(10);
    const viewAll = [...el.querySelectorAll<HTMLButtonElement>(".home-needs button")].find((b) => b.textContent?.startsWith("View all 12"))!;
    expect(viewAll).toBeTruthy();
    await act(async () => viewAll.click());
    await settle();
    expect([...el.querySelectorAll("[id^='need-open-']")].length).toBe(12);
    expect([...el.querySelectorAll(".home-needs button")].some((b) => b.textContent === "Fewer")).toBe(true);
  });

  it("keeps the Home drawer's focus trap out of the way of a task drawer opened over it", async () => {
    const { el } = await mountApp("#/");
    await act(async () => (el.querySelector<HTMLElement>("#need-id-815 .ui-digest-open")!).click());
    const homeDrawer = el.querySelector<HTMLElement>(".home-drawer")!;
    expect(homeDrawer).not.toBeNull();
    // A task drawer over it (the board's Drawer): the Home drawer must not pull Tab or Escape back into itself.
    const over = document.createElement("div");
    over.className = "drawer-backdrop";
    const aside = document.createElement("aside");
    aside.className = "drawer task-drawer";
    over.append(aside);
    document.body.append(over);
    const first = homeDrawer.querySelector<HTMLElement>("button")!;
    const typed = document.createElement("button");
    over.querySelector("aside")!.append(typed);
    typed.focus();
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    await act(async () => void document.dispatchEvent(tab));
    expect(tab.defaultPrevented).toBe(false);
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => void document.dispatchEvent(esc));
    expect(esc.defaultPrevented).toBe(false);
    expect(el.querySelector(".home-drawer")).not.toBeNull();
    first.focus();
    over.remove();
  });

  it("writes a Source line's zoned time and date as dates, and a zone-less time as written", async () => {
    const { sourceDate, when } = await import("../../web/src/util");
    expect(sourceDate("2026-10-05T13:47Z")).toBe(when("2026-10-05T13:47:00Z"));
    expect(sourceDate("2026-10-05T17:47+0400")).toBe(when("2026-10-05T13:47:00Z"));
    expect(sourceDate("2026-10-09")).toMatch(/Oct/);
    expect(sourceDate("2026-11-25 15:13")).toBeNull();
    expect(sourceDate("Thursday")).toBeNull();
  });

  it("holds Later in the drawer while an approval is in flight", async () => {
    let release!: (v: unknown) => void;
    const { el } = await mountApp("#/", (path, method) => (path === `/api/approvals/${card.id}/decide` && method === "POST" ? new Promise((r) => (release = r)) : undefined));
    await act(async () => (el.querySelector<HTMLElement>(`#need-${card.id} .ui-digest-open`)!).click());
    const drawer = el.querySelector<HTMLElement>(".home-drawer")!;
    const btn = (t: string) => [...drawer.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === t)!;
    await act(async () => btn("Approve").click());
    expect(btn("Later").disabled).toBe(true);
    await act(async () => release(answer({ ok: true })));
    await settle();
    expect(drawer.textContent).toContain("Approved");
  });

  it("opens a decided card that isn't in Needs you at #/approvals/<id>", async () => {
    const id = "k-00000000000000d1";
    const { el } = await mountApp(`#/approvals/${id}`, (path) => (path === `/api/approvals/${id}` ? answer({ approval: { ...card, id, state: "rejected", decidedBy: "account:u1" } }) : undefined));
    await settle();
    expect(el.querySelector(".home-drawer")?.textContent).toMatch(/Rejected/);
  });

  it("closes #/approvals/<id> when its card is snoozed from the drawer, rather than reopening it alone", async () => {
    const s = snoozeRoutes();
    const { el } = await mountApp(`#/approvals/${card.id}`, s.route);
    await settle();
    const drawer = el.querySelector<HTMLElement>(".home-drawer")!;
    expect(drawer.textContent).toContain("Deploy the invoices app?");
    const later = [...drawer.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Later")!;
    await act(async () => later.click());
    // The shared menu opens from the drawer, with Home's own words and no date today.
    expect(document.querySelector(".menu-head")?.textContent).toBe("Hide from Home until");
    expect(later.title).toBe("Hide it from Home until a day you pick");
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((b) => b.textContent?.startsWith("Tomorrow"))!.click());
    await settle();
    expect(location.hash).toBe("#/");
    expect(el.querySelector(".home-drawer")).toBeNull();
    expect(el.querySelector(`#need-${card.id}`)).toBeNull();
  });

  it("puts Later on all four Home sites as the Tasks page's menu, and a preset hides the row with Undo", async () => {
    const waiting = { id: "w-843", identifier: "WOR-843", title: "Jonas Weber · signed contract", age_days: 9, quiet_days: 5 };
    const s = snoozeRoutes();
    const hidden = new Set<string>();
    const { el, sent } = await mountApp("#/", (path, method, body) => {
      const own = s.route(path, method, body);
      if (own && path === "/api/home/snooze") {
        const b = body as { id: string; on: boolean };
        if (b.on) hidden.add(b.id);
        else hidden.delete(b.id);
      }
      if (path.startsWith("/api/home") && method === "GET" && !path.startsWith("/api/home/"))
        return answer({ ...home, needs: home.needs.filter((r) => !hidden.has(r.waitSince ? `${r.id}:${r.waitSince}` : r.id)), world: { waiting_on: hidden.has(waiting.id) ? null : [waiting], today: null } });
      return own;
    });
    await settle();
    const later = (scope: ParentNode) => [...scope.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Later")!;
    // A Needs you row's Later: the menu opens in place, and its click does not open the row's drawer.
    const needRow = el.querySelector<HTMLElement>("#need-id-815")!;
    await act(async () => later(needRow).click());
    expect(el.querySelector(".home-drawer")).toBeNull();
    expect(document.querySelector(".menu-head")?.textContent).toBe("Hide from Home until");
    expect(later(needRow).title).toBe("Hide it from Home until a day you pick");
    expect(later(needRow).className).toContain("btn quiet sm press");
    await act(async () => document.querySelector<HTMLElement>('[role="menu"]')!.click());
    expect(el.querySelector(".home-drawer")).toBeNull();
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((b) => b.textContent?.startsWith("In 2 days"))!.click());
    await settle();
    const picked = sent.find((x) => x.path === "/api/home/snooze")!.body as { id: string; date: string };
    expect(sent.find((x) => x.path === "/api/home/snooze")!.body).toEqual({ id: SNOOZE_KEY, on: true, date: addDays(todayIn("UTC"), 2) });
    expect(el.querySelector("#need-id-815")).toBeNull();
    expect(el.querySelector(".toast")?.textContent).toContain(`Hidden until ${untilLabel(todayIn("UTC"), picked.date)}`);
    // A You're waiting on row: the same menu, and its own toast (it showed none before).
    const waitRow = el.querySelector<HTMLElement>('[data-row="WOR-843"]')!;
    await act(async () => later(waitRow).click());
    expect(document.querySelector(".menu-head")?.textContent).toBe("Hide from Home until");
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((b) => b.textContent?.startsWith("Tomorrow"))!.click());
    await settle();
    expect(sent.filter((x) => x.path === "/api/home/snooze").map((x) => x.body)).toContainEqual({ id: "w-843", on: true, date: TOMORROW() });
    expect(el.querySelector('[data-row="WOR-843"]')).toBeNull();
    const toast = [...el.querySelectorAll(".toast")].at(-1)!;
    expect(toast.textContent).toContain("Hidden until tomorrow");
    await act(async () => [...toast.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Undo")!.click());
    await settle();
    expect(sent.filter((x) => x.path === "/api/home/snooze").map((x) => x.body)).toContainEqual({ id: "w-843", on: false });
  });

  it("opens the same Later menu in a Needs you drawer, with the drawer's quiet button look", async () => {
    const { el } = await mountApp("#/");
    await act(async () => el.querySelector<HTMLElement>("#need-id-815 .ui-digest-open")!.click());
    const drawer = el.querySelector<HTMLElement>(".home-drawer")!;
    const later = [...drawer.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Later")!;
    expect(later.className).toBe("btn quiet");
    await act(async () => later.click());
    expect(document.querySelector(".menu-head")?.textContent).toBe("Hide from Home until");
    expect(document.querySelector(".home-drawer")).not.toBeNull();
  });

  it("keeps Home's keys with the open Later menu, not the row picked behind it", async () => {
    const { el, sent } = await mountApp("#/");
    await key("j"); // pick the first row for J/K/E/S
    const later = [...el.querySelectorAll<HTMLButtonElement>("#need-id-841 .ui-digest-actions .menu-wrap button")].find((b) => b.textContent === "Later")!;
    await act(async () => later.click());
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    await key("e"); // would answer the picked row with its first option, behind the menu
    await settle();
    expect(sent.some((s) => /\/answer$/.test(s.path))).toBe(false);
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
  });

  it("keeps Home's keys off while a menu is open even after focus leaves it", async () => {
    const { el, sent } = await mountApp("#/");
    await key("j"); // pick the first row
    // A row's Later: no drawer, so only the menu itself stands between Home's keys and the row behind it.
    await act(async () => [...el.querySelectorAll<HTMLButtonElement>("#need-id-841 .ui-digest-actions .menu-wrap button")].find((b) => b.textContent === "Later")!.click());
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    // A click on the menu's heading or blank space can put focus on the page with the menu still open.
    await act(async () => (document.activeElement as HTMLElement | null)?.blur());
    expect(document.activeElement).toBe(document.body);
    await key("e");
    await settle();
    expect(sent.some((s) => /\/answer$/.test(s.path))).toBe(false);
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
  });
});
