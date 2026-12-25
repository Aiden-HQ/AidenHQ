import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The page's own script against a stub kit: no browser, so what is checked is what the owner is told and when a button is live.
const html = readFileSync(join(import.meta.dir, "..", "src", "page.html"), "utf8");
const script = html.slice(html.indexOf("/*kit:js*/") + "/*kit:js*/".length, html.indexOf("</script>"));

function page(answer: (name: string) => Promise<unknown>) {
  const els = new Map<string, { value: string; disabled: boolean; click?: (e: unknown) => unknown }>();
  const el = (id: string) => els.get(id) ?? (els.set(id, { value: "", disabled: false }), els.get(id)!);
  const document = { getElementById: (id: string) => Object.assign(el(id), { addEventListener: (_: string, fn: (e: unknown) => unknown) => (el(id).click = fn) }) };
  const calls: string[] = [];
  const said: string[] = [];
  new Function("document", "tool", "say", script)(document, (name: string) => (calls.push(name), answer(name)), (t: string) => said.push(t));
  // A browser fires no click on a disabled button.
  const press = async (id: string) => { if (!el(id).disabled) await el(id).click!({ currentTarget: el(id) }); };
  return { el, calls, said, press };
}

test("Create is off while the request is pending, so a double click makes one app, and the answer names the app", async () => {
  let finish!: (v: unknown) => void;
  const p = page(() => new Promise((ok) => (finish = ok)));
  p.el("agent").value = "aria";
  const first = p.press("create");
  const second = p.press("create");
  expect(p.el("create").disabled).toBe(true);
  expect(p.calls).toEqual(["create_agent_app"]);
  finish({ app_id: "A0123" });
  await Promise.all([first, second]);
  expect(p.el("create").disabled).toBe(false);
  expect(p.said.at(-1)).toContain("A0123");
});

test("an update that changed scopes says the app needs a reinstall, and one that did not says nothing does", async () => {
  const changed = page(async () => ({ app_id: "A1", permissions_updated: true }));
  changed.el("app").value = "A1";
  await changed.press("update");
  expect(changed.said.at(-1)).toContain("Reinstall");
  const same = page(async () => ({ app_id: "A1", permissions_updated: false }));
  same.el("app").value = "A1";
  await same.press("update");
  expect(same.said.at(-1)).not.toContain("Reinstall");
});
