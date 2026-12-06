// TeammateSetup's first step files a module change. "Already on" (a dependency came on meanwhile) is read back and Retry files what
// is left; a stranded install ("already listed ... the last apply did not bring it up") carries the recovery, so it is shown.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { TeammateSetup } from "../../web/src/TeammateSetup";
import { HttpStatusError } from "../../web/src/api";
import { stubGlobal, unstubAllGlobals } from "../stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  unstubAllGlobals();
});

const json = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
const row = { key: "iris", name: "Iris", job: "App builder", sample: "Build me an app", description: "Builds apps.", department: "Engineering", module: "iris", id: "iris", ref: "iris:iris", marketplace: "aidenhq", browse: false, onTeam: false, pending: false, face: null, requires: [], connections: [], ready: false };

const mount = async (refusal: Error) => {
  stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/api/settings/change") throw refusal;
    if (path === "/api/settings/changes") return json({ changes: [] });
    if (path === "/api/modules") return json({ modules: [] });
    if (path === "/api/setup-flows") return json({ flows: [] });
    return json({});
  }));
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(TeammateSetup, { row, nameStep: false, onDone: () => {}, onSignIn: () => {} })));
  for (let i = 0; i < 6; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 15))));
  return el;
};

describe("a teammate's setup when a module change is refused", () => {
  it("shows a stranded install's recovery instead of reading it as the already-on race", async () => {
    const el = await mount(new HttpStatusError(422, "iris is already listed in instance.yaml modules:, but the last apply did not bring it up. Re-apply once main moves; if the failed apply is held, run --force."));
    expect(el.textContent).toContain("last apply did not bring it up");
  });

  it("still treats a plain already-on refusal as the race: no error, just a fresh read", async () => {
    const el = await mount(new HttpStatusError(422, "iris is already on"));
    expect(el.textContent).not.toContain("already on");
  });
});
