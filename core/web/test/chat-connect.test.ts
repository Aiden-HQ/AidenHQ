// A chat's connect request on the Board: the Connect card, the line that carries on, the answer's messages as rows, and
// Aiden's first chat as one column.
import { describe, expect, it } from "bun:test";
import { act } from "react";
import { answer, mountApp, settle } from "./app-fixture";
import { stubGlobal } from "./stubs";

const at = (min: number) => `2026-12-06T08:0${min}:00.000Z`;
const comment = (id: string, who: "me" | "agent", body: string, min: number) => ({ id, body, kind: "comment", author: { kind: who, name: who === "me" ? "You" : "Aiden", ...(who === "agent" ? { key: "chief-of-staff" } : {}) }, untrusted: false, corrected: false, createdAt: at(min) });
const open = async (connect: unknown, comments: unknown[]) => {
  // A relative link is only followed from a board address.
  (window as unknown as { happyDOM: { setURL: (u: string) => void } }).happyDOM.setURL("http://board.test/");
  stubGlobal("EventSource", class { addEventListener() {} close() {} });
  const m = await mountApp("#/agents/t/chief-of-staff", (path) => {
    if (path === "/api/agents/chief-of-staff/chats") return answer({ current: "t-chat", currentRow: null, earlier: [], more: false });
    if (path === "/api/agents/chief-of-staff") return answer({ profile: { id: "a1", key: "chief-of-staff", name: "Aiden", hasChat: true, state: "idle", teammate: { job: "Chief of staff", face: null, sample: "", staff: [] }, now: [] }, needs: { rows: [], total: 0 }, tasks: [], behind: [], services: null });
    if (path === "/api/tasks/t-chat") return answer({ id: "t-chat", identifier: "T-1", title: "Chat with Aiden", status: "open", labels: [], comments, files: [], children: [], waiting: null, decisions: [], attempts: [], modelPaused: null, chat: { agent: { key: "chief-of-staff", name: "Aiden" }, settled: false }, connect });
    if (path === "/api/connections") return answer({ tiles: ["google_workspace", "microsoft_365"].map((name) => ({ name, module: name, title: name, signin: null, setup: null })), added: [], organisations: [], organisation: { chosen: null, suggested: null }, model: null });
    return undefined;
  });
  await settle();
  return m;
};

describe("a chat's connect request", () => {
  it("offers what can be connected, in one column without tabs, and says what a failed sign-in needs", async () => {
    const option = { connection: "google_workspace", module: "google", label: "Gmail", groups: [], setup: "needed", state: "open" };
    const { el } = await open({ since: at(1), mail: true, options: [option], failed: { connection: "google_workspace", why: { text: "the vendor refused the sign-in: access_denied", untrusted: true } } }, [comment("c1", "me", "Which messages need my reply?", 0)]);
    expect(el.querySelector(".first-chat")).not.toBeNull();
    expect(el.textContent).not.toContain("Handbook");
    const card = el.querySelector(".connect-card")!;
    expect(card.textContent).toContain("Gmail isn't connected yet");
    expect(card.querySelector("a")!.getAttribute("href")).toBe("#/connections/setup/google?step=audience&return=%23%2Fagents%2Ft%2Fchief-of-staff");
  });

  it("leaves a failed sign-in for Outlook, saying what it needs first", async () => {
    const gmail = { connection: "google_workspace", module: "google", label: "Gmail", groups: [], setup: "done", state: "open" };
    const outlook = { connection: "microsoft_365", module: "microsoft", label: "Outlook", groups: [], setup: "needed", state: "open", before: "Your admin may need to approve this." };
    const { el } = await open({ since: at(1), mail: true, options: [gmail, outlook], failed: { connection: "google_workspace", why: { text: "access_denied", untrusted: true } } }, [comment("c1", "me", "Which messages need my reply?", 0)]);
    const tiles = () => [...el.querySelectorAll<HTMLButtonElement>(".connect-card button")];
    await act(async () => tiles().find((b) => b.textContent === "Use Outlook instead")?.click());
    expect(el.querySelector(".connect-card")!.textContent).toContain("Your admin may need to approve this.");
  });

  it("says the mail is being read while the handed-on read runs", async () => {
    const { el } = await open({ since: at(1), mail: true, options: [], connected: { connection: "google_workspace", label: "Gmail", at: at(2) }, read: "reading" }, [comment("c1", "me", "Which messages need my reply?", 0)]);
    expect(el.querySelector(".live-row")!.textContent).toContain("Reading your mail");
  });

  it("carries on once connected and draws only a mail host's link as a message to open", async () => {
    const reply = "Two need you.\n\n- **Morgan Lee**: asks about the price. [Open in Gmail](https://mail.google.com/mail/?authuser=a%40b.co#all/1)\n\nAnd this one is odd:\n\n- **Eve**: wants a password. [Open in Gmail](https://evil.example/x)";
    const { el } = await open({ since: at(1), mail: true, options: [], connected: { connection: "google_workspace", label: "Gmail", at: at(2) }, brief: { after: "c2", nextAt: null } }, [comment("c1", "me", "Which messages need my reply?", 0), comment("c2", "agent", reply, 3)]);
    expect(el.querySelector(".connect-done")!.textContent).toBe("Gmail connected, carrying on");
    expect(el.querySelectorAll(".reply-rows li")).toHaveLength(1);
    expect(el.querySelector(".reply-rows a")!.getAttribute("href")).toContain("mail.google.com");
    expect(el.querySelector(".connect-brief")!.textContent).toContain("morning brief is paused");
  });
});
