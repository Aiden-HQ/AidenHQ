import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { chromium, type Browser, type Frame, type Page } from "playwright-core";
import { until } from "../../../test/until.ts";

// The approval-carry page in a real browser, its bridge answered by a stub host: the repository field takes the address people paste
// and proposes the canonical owner/name. Needs a Chromium playwright-core can launch; without one it skips, and on CI it fails.
const browser: Browser | undefined = await chromium.launch().catch((e: unknown) => {
  console.warn(`approval-carry page test: no Chromium playwright-core can launch (${String(e).split("\n")[0]})`);
  return undefined;
});
if (!browser && process.env.CI) throw new Error("approval-carry page test: no Chromium on CI");
afterAll(() => browser?.close());

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const assembled = () => read("../src/page.html").replace("/*kit:css*/", () => read("../../../src/board/page-kit.css")).replace("/*kit:js*/", () => read("../../../src/board/page-kit.js"));

async function open(): Promise<{ page: Frame; host: Page; proposals: unknown[] }> {
  const host = await browser!.newPage({ viewport: { width: 1512, height: 982 } });
  const proposals: unknown[] = [];
  await host.exposeFunction("hostCall", (name: string, args: unknown) => {
    if (name === "approval_carry_configure") proposals.push(args);
    return name === "approval_carry_overview" ? { repos: [], problems: [] } : { changes: ["changed"], _aidenhq: { settings_change: [{}] } };
  });
  await host.route("http://carry.test/frame", (r) => r.fulfill({ contentType: "text/html", body: assembled() }));
  await host.route("http://carry.test/", (r) =>
    r.fulfill({
      contentType: "text/html",
      body: `<body style="margin:0"><iframe id="f" src="/frame" style="border:0;width:100%;height:960px"></iframe><script>
        addEventListener("message", async (e) => { const m = e.data; if (e.source !== f.contentWindow || m?.method === undefined || m.id === undefined) return;
          const result = m.method === "ui/initialize" ? { hostContext: {} } : m.method === "tools/call" ? { structuredContent: await hostCall(m.params.name, m.params.arguments) } : {};
          f.contentWindow.postMessage({ jsonrpc: "2.0", id: m.id, result }, "*"); });
      </script></body>`,
    }),
  );
  await host.goto("http://carry.test/");
  const page = host.frames().find((f) => f.url().endsWith("/frame"))!;
  await page.getByLabel("Repository to enable").waitFor();
  return { page, host, proposals };
}

test("the repository field takes a pasted address and proposes owner/name, and refuses another host with an example", async () => {
  if (!browser) return;
  const { page, host, proposals } = await open();
  await page.getByLabel("Repository to enable").fill("  https://github.com/0xpolygon/bpn-api/ ");
  await page.getByRole("button", { name: "Enable in observe" }).click();
  await until("the proposal", async () => proposals.length === 1);
  expect(proposals[0]).toEqual({ repo: "0xpolygon/bpn-api", enabled: true, mode: "observe" });
  await page.getByLabel("Repository to enable").fill("https://gitlab.com/acme/api");
  await page.getByRole("button", { name: "Enable in observe" }).click();
  await page.getByText("acme/api or https://github.com/acme/api").waitFor();
  expect(proposals.length).toBe(1);
  await host.close();
});
