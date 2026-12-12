import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { Frame, Page } from "playwright-core";
import { until } from "../../../test/until.ts";
import { effective, PRESETS } from "../src/settings.ts";
import { proposal } from "../src/tools.ts";
import { withBrowser } from "../../../test/gates.ts";

// The Ship page in a real browser, its bridge answered by a stub host over Ship's own resolution (`effective` for the saved
// settings, `proposal` for each draft): the controls show what Ship resolves for a repo, and propose only the field changed, the
// whole draft each time. The page resolves nothing itself. Needs a Chromium playwright-core can launch; without one it
// skips and says why.
const { browser, browserTest } = await withBrowser();

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
export const assembled = () => read("../src/page.html").replace("/*kit:css*/", () => read("../../../src/board/page-kit.css")).replace("/*kit:js*/", () => read("../../../src/board/page-kit.js"));

const REPO = "acme/api";
const setting = { defaults: "cautious", repos: { [REPO]: { by_tier: { sensitive: { approve: "off" } } }, "acme/web": "cautious" } };
const config = {
  setting,
  paused: false,
  fleet: [],
  problems: [],
  presets: PRESETS,
  repos: { [REPO]: effective(setting, REPO, []), "acme/web": effective(setting, "acme/web", []) },
  defaults: effective(setting, "*/*", ["*/*"]),
};

/** The page in a frame of a stub host that answers its `tools/call` here; the proposals it makes are recorded. */
async function open(hold?: Promise<void>): Promise<{ page: Frame; host: Page; proposals: unknown[]; answered: () => boolean }> {
  const host = await browser!.newPage({ viewport: { width: 1512, height: 982 } });
  const proposals: unknown[] = [];
  let answered = false;
  await host.exposeFunction("hostCall", async (name: string, args: unknown) => {
    if (name === "ship_propose") {
      proposals.push(args);
      // The first proposal's answer can be held, to return while the owner is typing.
      if (hold && proposals.length === 1) {
        await hold;
        answered = true;
      }
    }
    return name === "ship_config" ? config : name === "ship_status" ? { holds: [] } : proposal(args, setting, false, []);
  });
  await host.route("http://ship.test/frame", (r) => r.fulfill({ contentType: "text/html", body: assembled() }));
  await host.route("http://ship.test/", (r) =>
    r.fulfill({
      contentType: "text/html",
      body: `<body style="margin:0"><iframe id="f" src="/frame" style="border:0;width:100%;height:960px"></iframe><script>
        addEventListener("message", async (e) => { const m = e.data; if (e.source !== f.contentWindow || m?.method === undefined || m.id === undefined) return;
          const result = m.method === "ui/initialize" ? { hostContext: {} } : m.method === "tools/call" ? { structuredContent: await hostCall(m.params.name, m.params.arguments) } : {};
          f.contentWindow.postMessage({ jsonrpc: "2.0", id: m.id, result }, "*"); });
      </script></body>`,
    }),
  );
  await host.goto("http://ship.test/");
  const page = host.frames().find((f) => f.url().endsWith("/frame"))!;
  await page.getByRole("heading", { name: "Approval by risk tier" }).waitFor();
  return { page, host, proposals, answered: () => answered };
}

const row = (page: Frame, tier: string) => page.getByRole("radiogroup", { name: `Approval of ${tier} PRs (${REPO})` });
const picked = (page: Frame, tier: string) => row(page, tier).getByRole("radio", { checked: true }).textContent();

browserTest("the Ship page offers the approval of each risk tier, as Ship resolves it", async () => {
  const { page, host } = await open();
  for (const [tier, on] of [["trivial", "On"], ["standard", "Report only"], ["sensitive", "Off"]] as const) {
    expect(await picked(page, tier)).toBe(on);
  }
  // `skip` has no review to approve on: no control for it.
  expect(await row(page, "skip").count()).toBe(0);
  // The Limits line states what the preset sets, never a cap Ship no longer has.
  expect(await page.locator("body").innerText()).not.toContain("undefined");
  await host.close();
});

browserTest("choosing the Full preset previews the tiers it sets, keeping the repo's own overrides", async () => {
  const { page, host } = await open();
  await page.locator("[data-f=\"acme/api|preset:Full\"]").click();
  // Standard follows the preset (report only to on); sensitive has its own override and stays off.
  await until("the preview is drawn", async () => ((await picked(page, "standard")) === "On" ? true : undefined));
  expect(await picked(page, "sensitive")).toBe("Off");
  await host.close();
});

browserTest("a preview that returns while the owner types a protected path leaves the typed text alone", async () => {
  let release!: () => void;
  const { page, host, proposals, answered } = await open(new Promise<void>((r) => (release = r)));
  await page.locator("[data-f=\"acme/api|preset:Full\"]").click();
  await until("the preset is proposed", async () => (proposals.length >= 1 ? true : undefined));
  const box = page.locator(`[data-f="${REPO}|protected"]`);
  await box.click();
  await box.pressSequentially("secrets/**");
  release();
  await until("the held preview is answered", async () => (answered() ? true : undefined));
  // The page has had the answer and its redraw turn: the text and the cursor are still in the field.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 50))));
  expect(await box.inputValue()).toBe("secrets/**");
  expect(await page.evaluate(() => document.activeElement?.getAttribute("data-f"))).toBe(`${REPO}|protected`);
  // Leaving the field commits the typed path and draws the preview that came back meanwhile.
  await box.evaluate((el) => (el as HTMLElement).blur());
  await until("the held preview is drawn", async () => ((await picked(page, "standard")) === "On" ? true : undefined));
  await until("the typed path is proposed", async () => (JSON.stringify(proposals.at(-1)).includes("secrets/**") ? true : undefined));
  expect(await page.locator("body").innerText()).toContain("secrets/**");
  await host.close();
});

browserTest("changing two tiers proposes both, and only their approval", async () => {
  const { page, host, proposals } = await open();
  await row(page, "standard").getByRole("radio", { name: "On", exact: true }).click();
  await row(page, "trivial").getByRole("radio", { name: "Report only" }).click();
  await until("both edits are proposed", async () => (proposals.length >= 2 ? true : undefined));
  expect(proposals.at(-1)).toEqual({ edits: { repos: { [REPO]: { by_tier: { standard: { approve: "on" }, trivial: { approve: "observe" } } } } } });
  // The tiers not touched keep their resolved value on the page.
  expect(await picked(page, "sensitive")).toBe("Off");
  await host.close();
});

const mergeRow = (page: Frame, kind: string) => page.getByRole("radiogroup", { name: `Merge of ${kind} PRs (${REPO})` });

browserTest("the Ship page offers merging per risk tier, for skip and for repos code review doesn't watch too", async () => {
  const { page, host } = await open();
  for (const kind of ["skip", "trivial", "standard", "sensitive", "unwatched"]) {
    expect(await mergeRow(page, kind).getByRole("radio", { checked: true }).textContent()).toBe("When ready");
  }
  expect(await page.locator("body").innerText()).not.toContain("undefined");
  await host.close();
});

browserTest("changing a tier's merge and the unwatched merge proposes only those fields, beside an approval change", async () => {
  const { page, host, proposals } = await open();
  await row(page, "standard").getByRole("radio", { name: "On", exact: true }).click();
  await mergeRow(page, "standard").getByRole("radio", { name: "Off" }).click();
  await mergeRow(page, "skip").getByRole("radio", { name: "Off" }).click();
  await until("three edits are proposed", async () => (proposals.length >= 3 ? true : undefined));
  expect(proposals.at(-1)).toEqual({ edits: { repos: { [REPO]: { by_tier: { standard: { approve: "on", merge: "off" }, skip: { merge: "off" } } } } } });
  // The approval and the merge of one tier are shown together, each as saving would resolve it.
  expect(await picked(page, "standard")).toBe("On");
  expect(await mergeRow(page, "trivial").getByRole("radio", { checked: true }).textContent()).toBe("When ready");
  await mergeRow(page, "unwatched").getByRole("radio", { name: "Off" }).click();
  await until("the unwatched edit is proposed", async () => (proposals.length >= 4 ? true : undefined));
  expect(proposals.at(-1)).toMatchObject({ edits: { repos: { [REPO]: { unwatched: { merge: "off" } } } } });
  await until("the unwatched merge is drawn off", async () => ((await mergeRow(page, "unwatched").getByRole("radio", { checked: true }).textContent()) === "Off" ? true : undefined));
  await host.close();
});

browserTest("a limit is edited, warns when it loosens a guard, and goes back to the preset with Reset", async () => {
  const { page, host, proposals } = await open();
  const rounds = page.locator(`[data-f="${REPO}|caps.rounds"]`);
  expect(await rounds.inputValue()).toBe("30");
  await rounds.fill("50");
  await rounds.dispatchEvent("change");
  await until("the cap is proposed", async () => (JSON.stringify(proposals.at(-1) ?? null).includes("50") ? true : undefined));
  expect(proposals.at(-1)).toEqual({ edits: { repos: { [REPO]: { caps: { rounds: 50 } } } } });
  expect(await page.locator("body").innerText()).toContain("Loosens this guard: it needs the owner's Save.");
  await page.getByRole("button", { name: `Reset Rounds per pull request (${REPO})` }).click();
  await until("the reset is proposed", async () => (JSON.stringify(proposals.at(-1) ?? null).includes("reset") ? true : undefined));
  expect(proposals.at(-1)).toEqual({ edits: { repos: { [REPO]: { reset: ["caps.rounds"] } } } });
  // The field shows the preset's value once the reset's preview is back, a redraw after the proposal itself.
  await until("the preset's value is shown", async () => ((await page.locator(`[data-f="${REPO}|caps.rounds"]`).inputValue()) === "30" ? true : undefined));
  expect(await page.locator("body").innerText()).not.toContain("Loosens this guard");
  await host.close();
});

browserTest("two repos and the defaults are edited in one proposal, with the guards the page now offers", async () => {
  const { page, host, proposals } = await open();
  await page.locator(`[data-f="${REPO}|stop_label"]`).fill("hold");
  await page.locator(`[data-f="${REPO}|stop_label"]`).dispatchEvent("change");
  await page.getByRole("button", { name: "Edit acme/web" }).click();
  await page.locator('[data-f="acme/web|handoff:All"]').click();
  await page.getByRole("button", { name: "Edit defaults" }).click();
  await page.locator('[data-f="defaults|ignore_authors"]').fill("renovate[bot]");
  await page.locator('[data-f="defaults|ignore_authors"]').press("Enter");
  await until("all three edits are proposed", async () => ((proposals.at(-1) as { edits: { repos: object } } | undefined) && Object.keys((proposals.at(-1) as { edits: { repos: object } }).edits.repos).length === 3 ? true : undefined));
  expect(proposals.at(-1)).toEqual({ edits: { repos: { [REPO]: { stop_label: "hold" }, "acme/web": { handoff: "all" }, defaults: { ignore_authors: ["renovate[bot]"] } } } });
  await host.close();
});

browserTest("a repo added from a copy starts as that repo's own settings", async () => {
  const { page, host, proposals } = await open();
  await page.getByRole("button", { name: "+ Add repo" }).click();
  await page.getByRole("radio", { name: "Copy of…" }).click();
  await page.getByLabel("Repo to add").fill("acme/new");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await until("the new repo is proposed", async () => (proposals.length >= 1 ? true : undefined));
  expect(proposals.at(-1)).toEqual({ edits: { repos: { "acme/new": { by_tier: { sensitive: { approve: "off" } } } } } });
  await host.close();
});

browserTest("entering a generate command replaces a CI workflow, and a workflow replaces the command", async () => {
  const { page, host, proposals } = await open();
  const cmd = page.locator(`[data-f="${REPO}|generated.command"]`);
  await cmd.fill("npm run gen");
  await cmd.dispatchEvent("change");
  const gen = () => JSON.stringify((proposals.at(-1) as { edits: { repos: Record<string, { generated: unknown }> } } | undefined)?.edits.repos[REPO]?.generated);
  await until("the command is proposed", async () => (gen() === '{"globs":[],"command":"npm run gen"}' ? true : undefined));
  expect(proposals.at(-1)).toEqual({ edits: { repos: { [REPO]: { generated: { globs: [], command: "npm run gen" } } } } });
  const ci = page.locator(`[data-f="${REPO}|generated.ci"]`);
  await ci.fill("gen.yml");
  await ci.dispatchEvent("change");
  await until("the workflow is proposed", async () => (gen() === '{"globs":[],"command":"","ci":"gen.yml"}' ? true : undefined));
  expect(proposals.at(-1)).toEqual({ edits: { repos: { [REPO]: { generated: { globs: [], command: "", ci: "gen.yml" } } } } });
  await cmd.fill("make gen");
  await cmd.dispatchEvent("change");
  await until("the command wins again", async () => (gen() === '{"globs":[],"command":"make gen"}' ? true : undefined));
  expect(proposals.at(-1)).toEqual({ edits: { repos: { [REPO]: { generated: { globs: [], command: "make gen" } } } } });
  await host.close();
});

browserTest("a defaults edit shows on a repo that follows the defaults, as Ship resolves the draft", async () => {
  const { page, host } = await open();
  // acme/api has an entry of its own but no preset: it follows the defaults, so their handoff becomes its handoff.
  await page.getByRole("button", { name: "Edit defaults" }).click();
  await page.locator('[data-f="defaults|handoff:All"]').click();
  await until("the repo's summary follows the defaults", async () => ((await page.locator("body").innerText()).includes("takes every member PR") ? true : undefined));
  // acme/web names its own preset, so the defaults' handoff is not its own.
  expect(await page.getByRole("button", { name: "Edit acme/web" }).count()).toBe(1);
  await host.close();
});
