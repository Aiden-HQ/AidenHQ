import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { chromium, type Browser, type Frame } from "playwright-core";
import { until } from "../../../test/until.ts";
import { DEFAULTS } from "../service/src/config.ts";

// The Servers page in a real browser, its bridge answered by a stub host: Add, Edit and Remove propose the owner's whole server list as
// `edits.machines`, and the key form sends the pasted key to server_manager_key_set and empties its field. Skips without a Chromium.
const browser: Browser | undefined = await chromium.launch().catch((e: unknown) => {
  console.warn(`server-manager page test: no Chromium playwright-core can launch (${String(e).split("\n")[0]})`);
  return undefined;
});
if (!browser && process.env.CI) throw new Error("server-manager page test: no Chromium on CI");
afterAll(() => browser?.close());

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const assembled = () => read("../page/page.html").replace("/*kit:css*/", () => read("../../../src/board/page-kit.css")).replace("/*kit:js*/", () => read("../../../src/board/page-kit.js"));

const VM = { name: "vm-one", address: "vm-one.test", user: "ops", key: "vm-one-key" };
const effective = { ...DEFAULTS, ...VM };

async function open(): Promise<{ page: Frame; close: () => Promise<void>; calls: { name: string; args: unknown }[] }> {
  const host = await browser!.newPage({ viewport: { width: 1512, height: 982 } });
  const calls: { name: string; args: unknown }[] = [];
  await host.exposeFunction("hostCall", (name: string, args: unknown) => {
    calls.push({ name, args });
    if (name === "server_manager_config") {
      const edits = (args as { edits?: { machines: unknown[] } }).edits;
      if (edits) return { problems: [], changes: ["changed"] };
      return { machines: [{ name: VM.name, set: VM, effective, summary: "", key_set: false }], defaults: DEFAULTS, problems: [], keys: [] };
    }
    return name === "server_manager_status" ? { servers: [] } : name === "server_manager_key_set" ? { key: (args as { key: string }).key, set: true } : {};
  });
  await host.route("http://sm.test/frame", (r) => r.fulfill({ contentType: "text/html", body: assembled() }));
  await host.route("http://sm.test/", (r) =>
    r.fulfill({
      contentType: "text/html",
      body: `<body style="margin:0"><iframe id="f" src="/frame" style="border:0;width:100%;height:960px"></iframe><script>
        addEventListener("message", async (e) => { const m = e.data; if (e.source !== f.contentWindow || m?.method === undefined || m.id === undefined) return;
          const result = m.method === "ui/initialize" ? { hostContext: {} } : m.method === "tools/call" ? { structuredContent: await hostCall(m.params.name, m.params.arguments) } : {};
          f.contentWindow.postMessage({ jsonrpc: "2.0", id: m.id, result }, "*"); });
      </script></body>`,
    }),
  );
  await host.goto("http://sm.test/");
  const page = host.frames().find((f) => f.url().endsWith("/frame"))!;
  await page.getByText("vm-one", { exact: true }).waitFor();
  await until("Add server is enabled", async () => ((await page.locator("#addbtn").isEnabled()) ? true : undefined));
  return { page, close: () => host.close(), calls };
}

const proposed = (calls: { name: string; args: unknown }[]) => calls.filter((c) => c.name === "server_manager_config" && (c.args as { edits?: unknown }).edits).map((c) => (c.args as { edits: { machines: Record<string, unknown>[] } }).edits.machines);

test("Add server lists a complete new server in the proposal, and Remove drops one", async () => {
  if (!browser) return;
  const { page, close, calls } = await open();
  await page.locator("#addbtn").click();
  await page.getByLabel("Server name").fill("vm-two");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByLabel("Address (vm-two)").fill("vm-two.test");
  await page.getByLabel("Address (vm-two)").dispatchEvent("change");
  await page.getByLabel("User (vm-two)").fill("ops");
  await page.getByLabel("User (vm-two)").dispatchEvent("change");
  await page.getByLabel("Key name (vm-two)").fill("vm-two-key");
  await page.getByLabel("Key name (vm-two)").dispatchEvent("change");
  await until("the new server is proposed", async () => (proposed(calls).some((l) => l.some((e) => e.name === "vm-two")) ? true : undefined));
  const last = proposed(calls).at(-1)!;
  expect(last.map((e) => e.name)).toEqual(["vm-one", "vm-two"]);
  expect(last[1]).toMatchObject({ name: "vm-two", address: "vm-two.test", user: "ops", key: "vm-two-key" });
  await page.getByRole("button", { name: "Discard" }).click();
  await page.getByRole("button", { name: "Edit" }).click();
  await page.getByRole("button", { name: "Remove" }).click();
  await until("the removal is proposed", async () => (proposed(calls).at(-1)?.length === 0 ? true : undefined));
  expect(await page.locator("body").innerText()).toContain("Removed on Save");
  await close();
});

test("Edit proposes the changed server, and the key form stores the pasted key and empties itself", async () => {
  if (!browser) return;
  const { page, close, calls } = await open();
  await page.getByRole("button", { name: "Edit" }).click();
  await page.getByLabel("User (vm-one)").fill("deploy");
  await page.getByLabel("User (vm-one)").dispatchEvent("change");
  await until("the edit is proposed", async () => (proposed(calls).length ? true : undefined));
  expect(proposed(calls).at(-1)![0]).toMatchObject({ name: "vm-one", user: "deploy" });
  const key = "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----";
  await page.getByLabel("Private key (vm-one)").fill(key);
  await page.getByRole("button", { name: "Set key" }).click();
  await until("the key is sent", async () => (calls.some((c) => c.name === "server_manager_key_set") ? true : undefined));
  expect(calls.find((c) => c.name === "server_manager_key_set")!.args).toEqual({ key: "vm-one-key", private_key: key });
  expect(await page.getByLabel("Private key (vm-one)").inputValue()).toBe("");
  await close();
});
