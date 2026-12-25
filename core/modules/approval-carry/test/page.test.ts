import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { Frame, Page } from "playwright-core";
import { until } from "../../../test/until.ts";
import { withBrowser } from "../../../test/gates.ts";

// The approval-carry page in a real browser, its bridge answered by a stub host: the repository field takes the address people paste
// and proposes the canonical owner/name. Needs a Chromium playwright-core can launch; without one it skips, and on CI it fails.
const { browser, browserTest } = await withBrowser();

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const assembled = () => read("../src/page.html").replace("/*kit:css*/", () => read("../../../src/board/page-kit.css")).replace("/*kit:js*/", () => read("../../../src/board/page-kit.js"));

async function open(repos: unknown[] = []): Promise<{ page: Frame; host: Page; proposals: unknown[] }> {
  const host = await browser!.newPage({ viewport: { width: 1512, height: 982 } });
  const proposals: unknown[] = [];
  await host.exposeFunction("hostCall", (name: string, args: unknown) => {
    if (name === "approval_carry_configure") proposals.push(args);
    return name === "approval_carry_overview" ? { repos, problems: [] } : { changes: ["changed"], _aidenhq: { settings_change: [{}] } };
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

browserTest("the repository field takes a pasted address and proposes owner/name, and refuses another host with an example", async () => {
  const { page, host, proposals } = await open();
  await page.getByLabel("Repository to enable").fill("  https://github.com/0xpolygon/bpn-api/ ");
  await page.getByRole("button", { name: "Enable in observe" }).click();
  await until("the proposal", async () => proposals.length === 1);
  expect(proposals[0]).toEqual({ edits: [{ repo: "0xpolygon/bpn-api", enabled: true, mode: "observe" }] });
  await page.getByText("Observing 0xpolygon/bpn-api: Save in the bar above applies it.").waitFor();
  await page.getByLabel("Repository to enable").fill("https://gitlab.com/acme/api");
  await page.getByRole("button", { name: "Enable in observe" }).click();
  await page.getByText("acme/api or https://github.com/acme/api").waitFor();
  expect(proposals.length).toBe(1);
  await host.close();
});

browserTest("a model edited after a mode keeps the mode in the proposal", async () => {
  const { page, host, proposals } = await open([{ repo: "acme/api", mode: "observe", model: "m1", prs: [], needs_app: false }]);
  await page.getByRole("radio", { name: "enforce" }).click();
  await until("the mode proposal", async () => proposals.length === 1);
  await page.getByLabel("acme/api model").fill("m2");
  await page.getByLabel("acme/api model").blur();
  await until("the model proposal", async () => proposals.length === 2);
  expect(proposals[1]).toEqual({ edits: [{ repo: "acme/api", mode: "enforce", model: "m2" }] });
  await host.close();
});

browserTest("edits to two repositories before Save travel together in the last proposal", async () => {
  const { page, host, proposals } = await open([
    { repo: "acme/api", mode: "observe", model: "m1", prs: [], needs_app: false },
    { repo: "acme/web", mode: "observe", model: "m1", prs: [], needs_app: false },
  ]);
  await page.getByRole("radio", { name: "enforce" }).first().click();
  await until("the first proposal", async () => proposals.length === 1);
  await page.getByLabel("acme/web model").fill("m3");
  await page.getByLabel("acme/web model").blur();
  await until("the second proposal", async () => proposals.length === 2);
  expect(proposals[1]).toEqual({ edits: [{ repo: "acme/api", mode: "enforce" }, { repo: "acme/web", model: "m3" }] });
  await host.close();
});
