// A local module's Share on its page: the Preview reads where the share lands and what leaves, Publish saves exactly that preview, and a
// blocked preview (the scan's findings, a destination that refuses) offers no publishing.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ModuleShare } from "../src/ModuleShare";
import type { ModuleRow, SharePreview } from "../src/kernel-modules";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  unstubAllGlobals();
});

const m: ModuleRow = { name: "notes", title: "Notes", description: "", tier: "local", on: true, running: true, why: null, source: null, rev: 1, requires: [], neededBy: [], advisories: [], newer: null };
const SHA = "a".repeat(40), TIP = "b".repeat(40), DIGEST = `sha256:${"c".repeat(64)}`;
const preview = (over: Partial<SharePreview> = {}): SharePreview => ({ module: "notes", repo: "acme/modules", ref: "main", source: SHA, base: TIP, digest: DIGEST, files: [{ path: "manifest.yaml", bytes: 12, text: "protocol: 2\n" }, { path: "skills/a/SKILL.md", bytes: 3, text: "hi\n" }], removes: [], findings: [], conflict: null, ...over });

type Sent = { path: string; body: any };
function api(answer: (path: string, body: any) => unknown): Sent[] {
  const sent: Sent[] = [];
  stubGlobal("fetch", vi.fn(async (path: string, init?: { body?: string }) => {
    const body = init?.body ? JSON.parse(init.body) : undefined;
    sent.push({ path, body });
    const out = answer(path, body) as { status?: number; body: unknown };
    return { ok: (out.status ?? 200) < 400, status: out.status ?? 200, text: async () => JSON.stringify(out.body) };
  }));
  return sent;
}
const settle = async () => act(async () => void (await new Promise((r) => setTimeout(r, 10))));
async function mount() {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(ModuleShare, { m, onSignIn: () => {} })));
  return el;
}
const button = (el: Element, re: RegExp) => [...el.querySelectorAll("button")].find((b) => re.test(b.textContent ?? "")) as HTMLButtonElement | undefined;
async function type(el: Element, label: string, value: string) {
  const input = [...el.querySelectorAll("label")].find((l) => l.textContent === label)!.control as HTMLInputElement;
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { set.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
}
const click = async (b: HTMLButtonElement | undefined) => { await act(async () => b!.click()); await settle(); };

describe("a local module's Share", () => {
  it("previews first and offers Publish only after, saving exactly the preview", async () => {
    const sent = api((p) => (p === "/api/library/share/preview" ? { body: preview({ removes: ["notes/old.md"] }) } : { body: { ok: true, commit: "d".repeat(40) } }));
    const el = await mount();
    // Preview waits for a repository and a branch; nothing offers to publish yet.
    expect(button(el, /^Preview$/)!.disabled).toBe(true);
    expect(button(el, /^Publish/)).toBeUndefined();
    await type(el, "Public repository (owner/name)", "acme/modules");
    await click(button(el, /^Preview$/));
    expect(sent.at(-1)).toEqual({ path: "/api/library/share/preview", body: { module: "notes", repo: "acme/modules", ref: "main" } });
    // The files are shown whole, with what the folder loses; the one primary action is Publish.
    expect(el.textContent).toContain("protocol: 2");
    expect(el.textContent).toContain("Removed from acme/modules (1)");
    expect(el.querySelectorAll(".btn.primary")).toHaveLength(1);
    expect(button(el, /^Publish 2 files$/)!.classList.contains("primary")).toBe(true);
    await click(button(el, /^Publish 2 files$/));
    expect(sent.at(-1)).toEqual({ path: "/api/library/share", body: { module: "notes", repo: "acme/modules", ref: "main", source: SHA, base: TIP, digest: DIGEST } });
    // The outcome links to the commit; the preview is spent.
    expect(el.textContent).toContain("Published 2 files to acme/modules, branch main.");
    expect(el.querySelector("a")!.getAttribute("href")).toBe(`https://github.com/acme/modules/commit/${"d".repeat(40)}`);
    expect(el.textContent).not.toContain("d".repeat(40));
    expect(button(el, /^Publish/)).toBeUndefined();
  });

  it("a blocked preview names why and cannot be published, and editing the destination drops a preview", async () => {
    const sent = api((_p, b) => ({ body: b.repo === "acme/private" ? preview({ files: [], conflict: "acme/private is not a public repository: a shared module goes to a public one" }) : preview({ files: [], findings: [{ file: "agents/a/AGENTS.md", rule: "secret-shaped", detail: "text shaped like a token or key" }] }) }));
    const el = await mount();
    await type(el, "Public repository (owner/name)", "acme/private");
    await click(button(el, /^Preview$/));
    expect(el.textContent).toContain("not a public repository");
    expect(button(el, /^Publish$/)!.disabled).toBe(true);
    await type(el, "Public repository (owner/name)", "acme/leaky");
    expect(button(el, /^Publish/)).toBeUndefined();
    await click(button(el, /^Preview$/));
    expect(el.textContent).toContain("agents/a/AGENTS.md: text shaped like a token or key");
    expect(button(el, /^Publish$/)!.disabled).toBe(true);
    expect(sent.some((s) => s.path === "/api/library/share")).toBe(false);
  });

  it("says why a refused save was refused and keeps the preview to try again", async () => {
    api((p) => (p === "/api/library/share/preview" ? { body: preview() } : { status: 409, body: { code: "tool_refuses", why: "acme/modules `main` moved since the preview: preview again" } }));
    const el = await mount();
    await type(el, "Public repository (owner/name)", "acme/modules");
    await click(button(el, /^Preview$/));
    await click(button(el, /^Publish 2 files$/));
    expect(el.textContent).toContain("moved since the preview");
    expect(el.textContent).not.toContain("Published");
  });
});
