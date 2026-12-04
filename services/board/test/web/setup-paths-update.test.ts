// The Slack setup page's bot step (web/src/SetupPaths.tsx): the app's own status decides whether the update form is offered and
// whether the install step still needs a reinstall. A redirect-only difference (`redirectStale`) is updated with no reinstall; an
// app made outside the board (its tokens pasted here, so no app record and no `part`) keeps the form that takes its App ID.
import { afterEach, describe, expect, it } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SetupPaths } from "../../web/src/SetupPaths";
import type { SetupFlowView } from "../../web/src/api";
import { unstubAllGlobals } from "../stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const flow = (status: { app_id: string | null; part: "basic" | "advanced" | null; current: boolean; redirectStale?: boolean; url: string | null }): SetupFlowView => ({
  module: "slack", order: 1, title: "Slack", why: "w", effort: "e", steps: "Make it.",
  secrets: ["slack_client_id"], fields: [{ secret: "slack_client_id", label: "Client ID", pattern: "^[0-9]+\\.[0-9]+$" }],
  signin: "slack", present: { slack_client_id: true, slack_bot_token: true, slack_app_token: true }, signedIn: false, paired: false, done: false, dismissed: false,
  app: { label: "App Configuration Token", pattern: "^xoxe\\.xoxp-.+$", help: "Paste it.", console_url: "https://api.slack.com/apps", status, org_secrets: [] },
  advanced: {
    title: "Slack with a bot", why: "w", effort: "e", steps: "Install it.", capabilities: ["c"],
    secrets: ["slack_bot_token", "slack_app_token"], fields: [{ secret: "slack_bot_token", label: "Bot token", pattern: "^xoxb-.+$" }, { secret: "slack_app_token", label: "App token", pattern: "^xapp-.+$" }],
    pair_url: "http://slack-live:8090/pair", done: false,
  },
});

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  unstubAllGlobals();
});

const mount = async (f: SetupFlowView) => {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(SetupPaths, { flow: f, board: { url: "https://board.example" }, org: null, reload: async () => {}, fail: () => {}, onSaved: () => {}, initial: "advanced" })));
  for (let i = 0; i < 4; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
  return el;
};

describe("the Slack bot step", () => {
  it("offers the update for an app whose only difference is its redirect URLs, and asks for no reinstall", async () => {
    const el = await mount(flow({ app_id: "A0123ABCD", part: "advanced", current: false, redirectStale: true, url: "https://api.slack.com/apps/A0123ABCD" }));
    expect(el.textContent).toContain("Update your bot app");
    expect(el.textContent).toContain("nothing to reinstall");
    // The install step stays done (the same `✓`/`done` the other saved steps show): the tokens are saved and only the redirect
    // list moved, so the step asks for no reinstall.
    const steps = [...document.querySelectorAll(".setup-step")];
    const install = steps.find((s) => (s.textContent ?? "").includes("Install it and copy two tokens"))!;
    expect(install.className).toContain("done");
  });

  it("keeps the reinstall for an app whose events or scopes changed", async () => {
    const el = await mount(flow({ app_id: "A0123ABCD", part: "advanced", current: false, url: "https://api.slack.com/apps/A0123ABCD" }));
    expect(el.textContent).toContain("Update your bot app");
    expect(el.textContent).not.toContain("nothing to reinstall");
    // The install step is open again: this update changes what Slack applies, so it is reinstalled.
    expect(el.textContent).not.toContain("Your app is made");
  });

  it("shows a working bot as it is when the module's status read failed (null, not stale)", async () => {
    const f = flow({ app_id: null, part: null, current: false, url: null });
    const el = await mount({ ...f, app: { ...f.app!, status: null } });
    // A null status is a failed read: the app step is not reopened for an update the owner never asked for, and the saved
    // tokens still read as saved.
    expect(el.textContent).not.toContain("Update your bot app");
    const app = [...document.querySelectorAll(".setup-step")].find((x) => (x.textContent ?? "").includes("Your Slack app"))!;
    expect(app.className).toContain("done");
  });

  it("keeps the update form for a bot made outside the board, with no app record", async () => {
    const el = await mount(flow({ app_id: null, part: null, current: false, url: null }));
    expect(el.textContent).toContain("Update your bot app");
    // Its form takes the App ID: the app's id is unknown here, so the field is asked for.
    expect(el.textContent).toContain("App ID");
  });
});

describe("the install step waits for the bot app", () => {
  it("stays waiting without the bot app step, and says what is missing, even with one bot secret present", async () => {
    // One bot secret saved but no bot app made (part null, no link): the old gate opened the install step on this alone.
    const f = flow({ app_id: null, part: null, current: false, url: null });
    const el = await mount({ ...f, present: { ...f.present, slack_bot_token: true, slack_app_token: false } });
    const install = [...document.querySelectorAll(".setup-step")].find((s) => (s.textContent ?? "").includes("Install it and copy two tokens"))!;
    expect(install.className).toContain("wait");
    expect(install.textContent).toContain("Make the bot app first");
    expect(install.textContent).toContain("no bot token");
  });

  it("opens once the bot app step has run (status part advanced)", async () => {
    const f = flow({ app_id: "A0123ABCD", part: "advanced", current: true, url: "https://api.slack.com/apps/A0123ABCD" });
    const el = await mount({ ...f, present: { ...f.present, slack_bot_token: false, slack_app_token: false } });
    const install = [...document.querySelectorAll(".setup-step")].find((s) => (s.textContent ?? "").includes("Install it and copy two tokens"))!;
    expect(install.className).toContain("open");
    expect(install.textContent).not.toContain("Make the bot app first");
  });
});
