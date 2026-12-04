// The "Who uses it" picker (web/src/ListedParts.tsx, AddConnection.tsx): "Reads and reviewed writes" is offered for an HTTP API
// and for a confirmed MCP tool list that includes a write. An unconfirmed list (an OAuth server before sign-in or Refresh, saved
// as an empty array) is not a confirmed read-only one, so it keeps the write choice and a stored write grant shows as write.
import { afterEach, describe, expect, it } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { WhoUses } from "../../web/src/ListedParts";
import { canWriteGrants } from "../../web/src/AddConnection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; });

const read = { name: "search", class: "read" as const, on: true };
const write = { name: "post", class: "write" as const, on: true };
const agent = [{ id: "a1", name: "Rhea", job: "Researcher", default: null }];

describe("the connection's Who uses it picker", () => {
  it("keeps the write choice while an MCP tool list is unconfirmed", () => {
    expect(canWriteGrants("mcp", [])).toBe(true);
    expect(canWriteGrants("mcp", null)).toBe(true);
    expect(canWriteGrants("http", [])).toBe(true);
    expect(canWriteGrants("mcp", [read])).toBe(false);
    expect(canWriteGrants("mcp", [read, write])).toBe(true);
  });

  it("shows a stored write grant as write, with the role beside the name, when the list is unconfirmed", async () => {
    const el = document.createElement("div");
    document.body.appendChild(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(WhoUses, { agents: agent, grants: { a1: { access: "write" } }, onChange: () => {}, destructive: [], canWrite: canWriteGrants("mcp", []) })));
    expect(el.textContent).toContain("Rhea (Researcher)");
    const select = el.querySelector("select") as HTMLSelectElement;
    expect(select.value).toBe("write");
    expect([...select.options].map((o) => o.value)).toContain("write");
  });

  it("drops the write choice once the confirmed tools have none", async () => {
    const el = document.createElement("div");
    document.body.appendChild(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(WhoUses, { agents: agent, grants: { a1: { access: "write" } }, onChange: () => {}, destructive: [], canWrite: canWriteGrants("mcp", [read]) })));
    const select = el.querySelector("select") as HTMLSelectElement;
    expect(select.value).toBe("read");
    expect([...select.options].map((o) => o.value)).not.toContain("write");
  });
});
