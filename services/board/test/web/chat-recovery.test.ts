// A chat message whose page went away mid-send (ChatPane's unsent store) comes back in its chat as its own failed row with its
// send id and a Retry, so retrying stores the first copy instead of posting a second.
import { afterEach, describe, expect, it } from "bun:test";
import { answer, key, mountApp, settle, unmountApp } from "./app-fixture";

afterEach(() => {
  unmountApp();
  localStorage.clear();
});

const chatOf = (identifier: string) => ({ id: `id-${identifier}`, identifier, title: "A chat", open: true, agent: { key: "chief-of-staff", name: "Aiden" }, state: null, messages: [], working: null, files: [], approvals: [], handedOut: [], parent: null, runs: [], asks: [] });

describe("a chat send recovered after a reload", () => {
  it("restores each pending send as its own row and retries it under its send id", async () => {
    localStorage.setItem("draft:id-WOR-7:unsent", JSON.stringify({ "s-1": "first words", "s-2": "second words" }));
    const { el, sent } = await mountApp("#/team/chief-of-staff/c/WOR-7", (path, method) => {
      if (path === "/api/chats/WOR-7") return answer(chatOf("WOR-7"));
      if (path === "/api/issues/WOR-7/comments" && method === "POST") return answer({ identifier: "WOR-7", message: "m1" });
      return undefined;
    });
    await settle();
    // The chat opens: the two lost sends are shown as messages that weren't confirmed, not merged into one.
    const bubbles = [...el.querySelectorAll(".pending.failed .bubble")].map((b) => b.textContent);
    expect(bubbles).toEqual(["first words", "second words"]);
    // Retry the first: it goes out under its original id, and the second stays its own row.
    (el.querySelector(".pending.failed .link-btn") as HTMLElement).click();
    await settle();
    const call = sent.find((s) => s.path === "/api/issues/WOR-7/comments" && s.method === "POST");
    expect(call?.body).toMatchObject({ body: "first words", send_id: "s-1", brief: true });
    expect([...el.querySelectorAll(".pending.failed .bubble")].map((b) => b.textContent)).toEqual(["second words"]);
    void key;
  });
});

describe("a recovered send with an attachment", () => {
  it("retries with the same body the first post used, attachment names included", async () => {
    // The first attempt posted the words plus their attachment names; the page went away before the answer, so recovery stores that body.
    const posted = "see the log\n\nAttached: `build.log`";
    localStorage.setItem("draft:id-WOR-8:unsent", JSON.stringify({ "s-9": posted }));
    const { el, sent } = await mountApp("#/team/chief-of-staff/c/WOR-8", (path, method) => {
      if (path === "/api/chats/WOR-8") return answer({ ...chatOf("WOR-8") });
      if (path === "/api/issues/WOR-8/comments" && method === "POST") return answer({ identifier: "WOR-8", message: "m1" });
      return undefined;
    });
    await settle();
    (el.querySelector(".pending.failed .link-btn") as HTMLElement).click();
    await settle();
    const call = sent.find((s) => s.path === "/api/issues/WOR-8/comments" && s.method === "POST");
    expect(call?.body).toMatchObject({ body: posted, send_id: "s-9" });
  });
});
