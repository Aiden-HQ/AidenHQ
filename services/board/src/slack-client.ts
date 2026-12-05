// Whether Slack knows a Client ID, checked before the board saves it. Slack's authorize page no longer answers an unknown
// client with invalid_client_id (it shows a 200 page first), and apps.manifest.export needs an App Configuration Token. The
// exchange method answers the ID on its own: an unknown one is invalid_client_id, while a real one is past the ID check and
// fails on the dummy secret or token. The dummy values are never a real credential and nothing is exchanged.
import { AccountError } from "./kernel-auth.js";

type ClientCheck = { ok: true } | { ok: false; error: string };

export async function checkSlackClientId(clientId: string, fetchImpl: typeof fetch = fetch): Promise<ClientCheck> {
  let res: Response;
  try {
    res = await fetchImpl("https://slack.com/api/oauth.v2.exchange", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId, client_secret: "0".repeat(32), token: "xoxe.xoxp-0-check" }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    if ((e as Error)?.name === "TimeoutError") throw new AccountError(504, "Slack didn't answer in time, so the Client ID wasn't checked; nothing was saved. Try again.");
    throw new AccountError(503, "Slack couldn't be reached to check the Client ID; nothing was saved. Check the board's internet access and try again.");
  }
  // ignore: a non-JSON body is Slack's answer too, and no `ok` below refuses it rather than saving.
  const body = (await res.json().catch(() => null)) as { ok?: unknown; error?: unknown } | null;
  if (!res.ok || !body || typeof body.ok !== "boolean") throw new AccountError(502, `Slack answered ${res.status} and didn't check the Client ID; nothing was saved.`);
  if (body.ok) return { ok: true };
  const error = typeof body.error === "string" ? body.error : "unknown_error";
  // Slack's own error for an ID it doesn't have: refused as it is, never saved.
  if (error === "invalid_client_id") return { ok: false, error };
  // A real app gets past the ID check and refuses the dummy secret or token instead; that is the answer we want.
  if (["bad_client_secret", "token_rotation_not_enabled", "invalid_token", "missing_argument", "invalid_arguments"].includes(error)) return { ok: true };
  // Anything else (rate limit, an internal error) says nothing about the ID: don't save without an answer.
  throw new AccountError(502, `Slack couldn't check the Client ID (${error}); nothing was saved. Try again.`);
}
