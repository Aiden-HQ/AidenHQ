// /healthz: a Slack the owner signed in to with no bot of Aiden's is not set up (state "missing"), so an apply's live check notes
// it instead of failing the generation for a connection nobody configured. A configured bot stays ok through a socket blip, and a
// Slack with nothing configured at all stays idle (ok, no state, no "add the bot" detail).
import { describe, expect, it } from "bun:test";
import { healthBody, type HealthInputs } from "../src/health.js";

const base = (over: Partial<HealthInputs> = {}): HealthInputs => ({
  bot: false, signedIn: false, socket: "off", paired: false, summonScopes: false, agentApps: [], ...over,
});

describe("healthz body", () => {
  it("signed in with no bot is state missing: ok false, detail naming the bot, channels.slack false", () => {
    const body = JSON.parse(healthBody(base({ signedIn: true })));
    expect(body.state).toBe("missing");
    expect(body.ok).toBe(false);
    expect(body.detail).toMatch(/Bot not set up/);
    // Names the setup page's title as modules/slack/module.yaml does (`Aiden's Slack bot`), not an old "Slack with Aiden's bot".
    expect(body.detail).toContain("Add it on the Slack setup page (Aiden's Slack bot).");
    expect(body.detail).not.toContain("Slack with Aiden's bot");
    expect(body.channels).toEqual({ slack: false });
    expect(body.socket).toBe("off");
    expect(body.paired).toBe(false);
  });

  it("a configured bot is ok with no state, even while its socket reconnects", () => {
    const body = JSON.parse(healthBody(base({ bot: true, socket: "disconnected" })));
    expect(body).not.toHaveProperty("state");
    expect(body.ok).toBe(true);
    expect(body.channels).toEqual({ slack: true });
    expect(body.detail).toMatch(/Socket not connected/);
    expect(body.summon_scopes).toBe(false);
  });

  it("no bot and no sign-in is idle: ok with no state and no bot detail", () => {
    const body = JSON.parse(healthBody(base()));
    expect(body.ok).toBe(true);
    expect(body).not.toHaveProperty("state");
    expect(body.detail).toBeUndefined();
  });

  it("keeps the other facts as they were: summon scopes, agent apps, paired_at", () => {
    const body = JSON.parse(healthBody(base({ bot: true, socket: "connected", paired: true, pairedAt: "2026-01-01T00:00:00.000Z", summonScopes: true, agentApps: [{ app_id: "A1" }] })));
    expect(body).toMatchObject({ ok: true, summon_scopes: true, paired: true, paired_at: "2026-01-01T00:00:00.000Z", agent_apps: [{ app_id: "A1" }] });
    expect(body.detail).toBeUndefined();
  });
});
