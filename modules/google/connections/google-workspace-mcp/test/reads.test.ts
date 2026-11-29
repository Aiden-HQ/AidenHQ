import { describe, expect, it } from "bun:test";
import { Workspace } from "../src/workspace.js";
import { GoogleClient } from "../src/google.js";

const EV = "/calendar/v3/calendars/primary/events";

/** Google answering every calendar GET with `items`, recording each call. */
function google(items: unknown[]) {
  const calls: { url: URL }[] = [];
  const impl = (async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
    calls.push({ url });
    return Response.json({ items });
  }) as typeof fetch;
  return { impl, calls };
}

const ws = (impl: typeof fetch) => new Workspace(new GoogleClient({ client_id: "cid", refresh_token: "r1" }, impl), "primary");

describe("calendar reads: the organizer", () => {
  it("the list request asks Google for organizer(email,self), and a normalised event carries it", async () => {
    const g = google([
      { id: "mine", summary: "Plan", start: { dateTime: "2026-11-24T10:00:00Z" }, end: { dateTime: "2026-11-24T10:30:00Z" }, organizer: { email: "me@work.com", self: true } },
      { id: "theirs", summary: "Review", start: { dateTime: "2026-11-24T11:00:00Z" }, end: { dateTime: "2026-11-24T11:30:00Z" }, organizer: { email: "dana@example.com", self: false } },
      { id: "unknown", summary: "Lunch", start: { dateTime: "2026-11-24T12:00:00Z" }, end: { dateTime: "2026-11-24T12:30:00Z" } },
    ]);

    const events = await ws(g.impl).listEvents("2026-11-24T00:00:00Z", "2026-11-25T00:00:00Z");

    expect(g.calls[0]!.url.pathname).toBe(EV);
    expect(g.calls[0]!.url.searchParams.get("fields")).toContain("organizer(email,self)");
    expect(events.find((e) => e.id === "mine")!.organizer).toEqual({ email: "me@work.com", self: true });
    expect(events.find((e) => e.id === "theirs")!.organizer).toEqual({ email: "dana@example.com", self: false });
    // No organizer from Google: left undefined, not synthesised.
    expect(events.find((e) => e.id === "unknown")!.organizer).toBeUndefined();
  });
});
