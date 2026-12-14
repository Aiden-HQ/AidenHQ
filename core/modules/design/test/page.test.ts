import { expect } from "bun:test";
import { readFileSync } from "node:fs";
import type { Frame, Page } from "playwright-core";
import { withBrowser } from "../../../test/gates.ts";

// The run page in a real browser, its bridge answered by a stub host: a run's report shows its blocking findings (the
// ones this change introduced and the ones the base already had, apart), even when it holds no improvement and no bug.
// Needs a Chromium playwright-core can launch; without one it skips and says why.
const { browser, browserTest } = await withBrowser();

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const assembled = () => read("../src/page.html").replace("/*kit:css*/", () => read("../../../src/board/page-kit.css")).replace("/*kit:js*/", () => read("../../../src/board/page-kit.js"));

const RUN = "r-mf3k2x9a-1a2b3c4d";
const run = { id: RUN, app: "acme", status: "done", depth: "capture", kind: "capture", started: "2026-12-14T10:00:00Z", ended: "2026-12-14T10:05:00Z", cost_usd: 0 };
const report = { version: 2, target: "https://acme.example.com", coverage: { done: 4, total: 4, failed: 0, deferred: 0 }, improvements: [], bugs: [], motion: [], notes: [], blocking: ["/#/orders at 390px: the table overflows the page"], preexisting: ["/#/old at 1512px: a control has no name"] };

async function open(): Promise<{ frame: Frame; host: Page }> {
  const host = await browser!.newPage({ viewport: { width: 1512, height: 982 } });
  await host.exposeFunction("hostCall", (name: string) => {
    if (name === "design_overview") return { apps: [{ name: "acme", url: "https://acme.example.com", active: false }] };
    if (name === "design_runs") return { runs: [] };
    if (name === "design_run") return { run, report, files: [], issues: [] };
    throw new Error(`no ${name}`);
  });
  await host.route("http://design.test/frame", (r) => r.fulfill({ contentType: "text/html", body: assembled() }));
  await host.route("http://design.test/", (r) =>
    r.fulfill({
      contentType: "text/html",
      body: `<body style="margin:0"><iframe id="f" src="/frame" style="border:0;width:100%;height:960px"></iframe><script>
        addEventListener("message", async (e) => { const m = e.data; if (e.source !== f.contentWindow || m?.method === undefined || m.id === undefined) return;
          const result = m.method === "ui/initialize" ? { hostContext: { route: "r/${RUN}" } } : m.method === "tools/call" ? { structuredContent: await hostCall(m.params.name, m.params.arguments) } : {};
          f.contentWindow.postMessage({ jsonrpc: "2.0", id: m.id, result }, "*"); });
      </script></body>`,
    }),
  );
  await host.goto("http://design.test/");
  const frame = host.frames().find((f) => f.url().endsWith("/frame"))!;
  return { frame, host };
}

browserTest("a run's page shows the blocking findings of a report with no improvement or bug, introduced and inherited apart", async () => {
  const { frame, host } = await open();
  try {
    await frame.getByText("Blocking (1)").waitFor();
    await frame.getByText("the table overflows the page").waitFor();
    await frame.getByText("Already on this base (1)", { exact: false }).waitFor();
    await frame.getByText("a control has no name").waitFor();
    const text = await frame.locator("body").innerText();
    expect(text.indexOf("the table overflows")).toBeLessThan(text.indexOf("a control has no name"));
  } finally {
    await host.close();
  }
});
