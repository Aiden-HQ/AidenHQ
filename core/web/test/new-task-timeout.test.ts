// New task's create has its own deadline: when POST /api/issues hasn't answered within it, the dialog hands Create back
// with a plain failure, and one submit is still one request. A normal create closes the dialog and shows the task in New.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act } from "react";
import { answer, mountApp, unmountApp } from "./app-fixture";

afterEach(() => {
  unmountApp();
  vi.useRealTimers();
});

const flush = async (n = 20) => {
  for (let i = 0; i < n; i++) await act(async () => void (await Promise.resolve()));
};

const openNewTask = async (title: string) => {
  const button = [...document.querySelectorAll<HTMLButtonElement>('button[aria-label="New task"]')].find((b) => b.offsetParent !== null) ?? document.querySelector<HTMLButtonElement>('button[aria-label="New task"]')!;
  await act(async () => button.click());
  await flush(3);
  const input = document.querySelector<HTMLInputElement>(".new-task .new-title")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, title);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return document.querySelector<HTMLFormElement>(".new-task")!;
};

const submit = async (form: HTMLFormElement) => {
  await act(async () => void form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
};

describe("New task create", () => {
  it("re-enables Create and says the create timed out, without sending a second request", async () => {
    const { sent } = await mountApp("#/tasks", (path, method, _body, init) =>
      path === "/api/issues" && method === "POST"
        ? new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation timed out.", "TimeoutError"))))
        : undefined,
    );
    const form = await openNewTask("test");
    vi.useFakeTimers();
    await submit(form);
    await flush();
    expect(sent.filter((s) => s.path === "/api/issues" && s.method === "POST")).toHaveLength(1);

    await act(async () => void vi.advanceTimersByTime(45_000));
    await flush();

    const create = document.querySelector<HTMLButtonElement>(".new-task button[type=submit]")!;
    expect(create.disabled).toBe(false);
    // Only the create carries the deadline: the board's ordinary reads have none.
    expect(sent.find((s) => s.path === "/api/board")?.signal).toBeUndefined();
    expect(document.querySelector(".toast")?.textContent).toContain("took too long to answer");
    expect(sent.filter((s) => s.path === "/api/issues" && s.method === "POST")).toHaveLength(1);
  });

  it("closes the dialog and shows the task in New on a normal create", async () => {
    const created: unknown[] = [];
    const withTask = {
      buckets: { triage: [], today: [], tomorrow: [], later: [], backlog: [] }, work: [], asOf: null, incomplete: false, projects: [], brief: null, done: [], recurring: [],
      assignees: [], labels: [], prefix: "WOR", timezone: "UTC", slackTeams: {}, rollsOn: "2026-11-27", rollsTomorrow: false, agentsActive: 0, google: null, signIns: [],
    };
    const { sent } = await mountApp("#/tasks", (path, method, body) => {
      if (path === "/api/issues" && method === "POST") {
        created.push(body);
        return answer({ id: "i1", identifier: "WOR-1" });
      }
      if (path === "/api/board") return answer(withTask);
      return undefined;
    });
    const form = await openNewTask("test");
    await submit(form);
    await flush();

    expect(created).toEqual([{ title: "test", bucket: "triage", description: "" }]);
    expect(document.querySelector(".new-task")).toBeNull();
    expect(document.querySelector(".toast")?.textContent).toContain("Added WOR-1 to New");
    expect(sent.filter((s) => s.path === "/api/issues" && s.method === "POST")).toHaveLength(1);
  });
});
