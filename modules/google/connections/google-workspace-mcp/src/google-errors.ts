/**
 * Google's own error, in words. Google answers with a short code (`access_denied`, `invalid_grant`) and sometimes a sentence;
 * the person needs to know what to change in their Cloud project. Both are shown: the explanation first, then what Google said.
 */
/** The step of the setup flow to redo (an id in modules/google/module.yaml) and the Cloud console page that does it. */
export interface Redo {
  step: string;
  link: string;
}

const CONSOLE = "https://console.cloud.google.com";
/** One link that turns on every API the product uses (Docs reads multi-tab documents; Sheets and Slides are written and read). */
export const ENABLE_APIS = `${CONSOLE}/flows/enableapi?apiid=calendar-json.googleapis.com,drive.googleapis.com,gmail.googleapis.com,docs.googleapis.com,sheets.googleapis.com,slides.googleapis.com`;

/** A client ID starts with its Cloud project's number. */
const projectOf = (clientId: string | undefined) => /^(\d+)-/.exec(clientId ?? "")?.[1];

const onProject = (url: string, clientId: string | undefined) => {
  const project = projectOf(clientId);
  return project ? `${url}${url.includes("?") ? "&" : "?"}project=${project}` : url;
};

/** The step that fixes Google's error `code`, for the client `clientId` (whose project the links open). */
export function redoFor(code: string | undefined, clientId?: string): Redo | undefined {
  switch (code) {
    case "access_denied":
    case "org_internal":
    case "invalid_grant":
      return { step: "audience", link: onProject(`${CONSOLE}/auth/audience`, clientId) };
    case "redirect_uri_mismatch":
    case "unauthorized_client":
    case "invalid_client":
    case "disabled_client":
      return { step: "client", link: onProject(`${CONSOLE}/auth/clients`, clientId) };
    default:
      return undefined;
  }
}

const HINTS: Record<string, string> = {
  access_denied:
    "Google didn't let this account in. If the consent screen's audience is External and in Testing, add the account under Audience, Test users; if it is Internal, sign in with an account of that Workspace organisation.",
  org_internal: "This client is Internal to another Google Workspace organisation, so only its members can sign in. Sign in with an account of that organisation, or make your own client.",
  invalid_client: "Google doesn't know this client ID and secret (or the client was deleted). Paste them again from Credentials in the Cloud console; the client must be a Desktop app.",
  unauthorized_client: "Google doesn't allow this client to sign in this way. Make a new OAuth client of type Desktop app and paste its ID and secret.",
  redirect_uri_mismatch: "This client is not a Desktop app, so Google refuses the sign-in address. Make a new OAuth client of type Desktop app and paste its ID and secret.",
  invalid_grant:
    "Google ended this sign-in. A consent screen in Testing ends sign-ins after 7 days: set Audience to Internal (Workspace) or press Publish app (In production), then connect again. The code or token may also be used already, or the access revoked.",
  admin_policy_enforced: "A Google Workspace admin restricts this app. Ask them to allow it (Admin console, Security, API controls), then connect again.",
  disabled_client: "This OAuth client is disabled in the Cloud console. Enable it or make a new one.",
  invalid_request: "Google refused the request as malformed; connect again from the board's Connect button.",
};

/** `code` and Google's `description` as one sentence for the board. */
export function explainGoogle(code: string | undefined, description?: string): string {
  const hint = code ? HINTS[code] : undefined;
  const said = [code, description].filter(Boolean).join(": ");
  return hint ? `${hint} (Google said: ${said})` : said ? `Google said: ${said}` : "Google refused the sign-in without saying why.";
}

/** The error of a failed Google REST call ({ error: { code, message, status } }), with the usual cause named. */
export function explainApi(status: number, body: { error?: { message?: string; status?: string } | string; error_description?: string } | undefined): string {
  const e = body?.error;
  const message = typeof e === "string" ? [e, body?.error_description].filter(Boolean).join(": ") : (e?.message ?? "");
  if (apiNotEnabled(message)) return `A Google API isn't turned on in your project: Calendar, Drive, Gmail, Docs, Sheets and Slides all need to be. (Google said: ${message})`;
  return message ? `Google said: ${message}` : `Google answered ${status}`;
}

/** Whether Google's message says an API of the project is off. */
export const apiNotEnabled = (message: string) => /has not been used in project|is disabled|accessNotConfigured/i.test(message);

/** The enable step, opened on the client's project. */
export const enableRedo = (clientId?: string): Redo => ({ step: "enable", link: onProject(ENABLE_APIS, clientId) });
