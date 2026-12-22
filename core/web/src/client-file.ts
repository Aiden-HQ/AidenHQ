// The JSON file a vendor's console downloads for an OAuth client (Google's `client_secret_*.json`), read in the browser: only
// its client id and secret are sent, each to its own setup step. The file itself goes nowhere.

type ClientFile = { id: string; secret: string } | { wrong: string };

// as: a parsed boundary: each value is checked before use.
const record = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined);

/** `redirect`: the address this board's sign-in returns to, which a Web application client must list. */
export function readClientFile(text: string, redirect: string | undefined): ClientFile {
  let file: Record<string, unknown> | undefined;
  try {
    file = record(JSON.parse(text));
  // ignore: said below as not the downloaded file
  } catch {}
  if (file?.installed) return { wrong: "This file is for a Desktop app. Signing in here needs a Web application client. Create one, then add its file." };
  const web = record(file?.web);
  const id = web?.client_id;
  const secret = web?.client_secret;
  if (typeof id !== "string" || !id || typeof secret !== "string" || !secret) return { wrong: "This isn't a Web application client's file. Download the client's JSON file and add that." };
  if (redirect && !(Array.isArray(web?.redirect_uris) && web.redirect_uris.includes(redirect))) return { wrong: "This client doesn't list your board's address. Add it under Authorized redirect URIs, save, then download the file again." };
  return { id, secret };
}
