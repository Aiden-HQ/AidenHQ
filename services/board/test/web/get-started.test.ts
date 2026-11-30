// Home with no model connected (web/src/GettingStarted.tsx): Home renders at once (no gate, no step bar), the Get started card lists
// what is left with the model first and required, Ask Aiden is secondary while it is open, and a send gets the "Connect a model
// first" answer with a link while the draft stays.
import { afterEach, describe, expect, it } from "bun:test";
import { act } from "react";
import { answer, mountApp, settle, unmountApp } from "./app-fixture";

afterEach(unmountApp);

const row = { key: "open-loops", name: "Tess", job: "Follow-up chaser", sample: "Priya hasn't replied.", description: "Follows up with people.", department: "Ops", module: "open-loops", id: "open-loops", ref: "open-loops:open-loops", marketplace: "aidenhq", browse: false, onTeam: true, face: null, requires: [], connections: ["slack"] };
const fresh = {
  phase: "open",
  steps: [{ id: "model", state: "todo" }, { id: "key", state: "todo" }, { id: "teammate", state: "todo" }, { id: "reach", state: "todo" }],
  model: { ready: false, state: "ready" },
  teammate: { row, wanted: false, started: false, look: "none" },
  reach: { set: false, transports: ["slack"] },
  tips: { hidden: false, dismissed: [] },
};

describe("Home without a model", () => {
  it("shows Get started with the model first, Ask Aiden secondary, and answers a send with Connect a model first, keeping the draft", async () => {
    const { el, sent } = await mountApp("#/", (path, method) => {
      if (path === "/api/get-started" && method === "GET") return answer({ getStarted: fresh });
      if (path === "/api/chats" && method === "POST") return answer({ error: "Connect a model first: Aiden needs an AI model to answer. It takes a minute." }, 409);
      return undefined;
    });
    await settle();
    expect(el.textContent).not.toContain("Connect a model to start");
    expect(el.textContent).not.toContain("Step 1 of 3");
    const titles = [...el.querySelectorAll(".gs-title")].map((t) => t.textContent);
    expect(titles).toEqual(["Connect a model", "Save your recovery key", "Set up Tess", "Choose where we reach you"]);
    expect(el.querySelector(".gs-count")?.textContent).toBe("0 of 4 done");
    // One filled primary in the card (the open item's); Ask Aiden is not one.
    const ask = [...el.querySelectorAll<HTMLButtonElement>(".gs-ask button")].find((b) => b.textContent === "Ask Aiden")!;
    expect(ask.className).not.toContain("primary");

    const box = el.querySelector<HTMLTextAreaElement>("#home-ask")!;
    expect(box.value).toContain("What can you help me with");
    await act(async () => ask.click());
    await settle();
    expect(sent.find((s) => s.path === "/api/chats" && s.method === "POST")).toBeTruthy();
    expect(el.querySelector(".gs-ask")?.textContent).toContain("Connect a model first");
    expect(el.querySelector<HTMLAnchorElement>(".gs-ask a")?.getAttribute("href")).toMatch(/\/setup\/model$|#\/settings\/model$/);
    expect(box.value).toContain("What can you help me with");
    // Edited words survive a trip to the model step and back (a draft kept until sent).
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "My own question");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(localStorage.getItem("draft:home-ask")).toBe("My own question");
  });

  it("is a one-line summary once nothing is left, and Dismiss is kept", async () => {
    const done = { ...fresh, phase: "done", steps: fresh.steps.map((s) => ({ ...s, state: "done" })), model: { ready: true, state: "ready" }, teammate: { ...fresh.teammate, started: true }, reach: { set: true, transports: ["channel-telegram"] } };
    const { el, sent } = await mountApp("#/", (path, method) => (path === "/api/get-started" && method === "GET" ? answer({ getStarted: done }) : undefined));
    await settle();
    expect(el.querySelector(".gs-done")?.textContent).toContain("You're set up");
    expect(el.querySelector(".gs-done")?.textContent).toContain("Telegram connected");
    const dismiss = [...el.querySelectorAll<HTMLButtonElement>(".gs-done button")].find((b) => b.textContent === "Dismiss")!;
    await act(async () => dismiss.click());
    expect(sent.find((s) => s.path === "/api/get-started" && s.method === "POST")?.body).toEqual({ action: "dismiss" });
  });
});
