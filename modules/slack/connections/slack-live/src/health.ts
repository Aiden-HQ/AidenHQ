// The body of /healthz: the distinct facts a misconfigured or half-working Slack shows. Only `channels.slack` is "it is set up"
// (the board and the kernel read that boolean); `socket` and `paired` say whether it can actually carry a DM. `ok` stays true for a
// token with a transient disconnect: an apply must not fail on a blip. Pure, so a test sees each state: in particular a Slack the
// owner signed in to with no bot of Aiden's answers `state: "missing"` (not set up), which an apply notes rather than fails on.

export interface HealthInputs {
  bot: boolean;
  signedIn: boolean;
  socket: string;
  listenError?: string;
  updateNote?: string;
  paired: boolean;
  pairedAt?: string;
  summonScopes: boolean;
  agentApps: unknown;
}

export function healthBody(h: HealthInputs): string {
  const { bot, signedIn, socket, listenError, updateNote, paired, pairedAt } = h;
  const channels = { slack: bot };
  // Nothing configured at all (no bot, no sign-in): up and idle, as it always answered, and no "add the bot" wording,
  // because nothing asked for it yet.
  const idle = !bot && !signedIn;
  const missing = idle ? [] : [
    ...(bot ? [] : ["Bot not set up: Slack triage and 📌 tasks need it. Add it on the Slack setup page (Slack with Aiden's bot)."]),
    ...(socket === "connected" || socket === "http" ? [] : [listenError ? `Socket not running: ${listenError}.` : socket === "off" ? "Socket not running: no app-level token (SLACK_APP_TOKEN)." : "Socket not connected: reconnecting to Slack."]),
    ...(updateNote ? [`${updateNote[0]!.toUpperCase()}${updateNote.slice(1)}.`] : []),
    ...(paired ? [] : ["Not paired: DM the bot the code on the Slack setup page."]),
  ];
  const detail = missing.length ? missing.join(" ") : undefined;
  // A signed-in Slack with no bot is a real misconfiguration (the board should show it); a token with a blip is not.
  const ok = bot || !signedIn;
  // Signed in, no bot: nobody has set the bot up, so the apply's live check notes it instead of failing.
  const state = !bot && signedIn ? "missing" : undefined;
  return JSON.stringify({ ok, ...(state ? { state } : {}), summon_scopes: h.summonScopes, ...(detail ? { detail } : {}), channels, socket, paired, agent_apps: h.agentApps, ...(paired && pairedAt ? { paired_at: pairedAt } : {}) });
}
