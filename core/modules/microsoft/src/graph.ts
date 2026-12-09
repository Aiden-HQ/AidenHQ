import { z, type HostApi, type PlanRequest } from "@aidenhq/core-sdk";

// Microsoft Graph as module code reaches it: reads through the kernel's `http.fetch` with the invocation's own
// credential, writes as planned requests the kernel checks and sends. The worker never holds a token.

/** Where Graph lives. Production uses Microsoft's host; a test points it at its fake vendor. */
export type Api = { graph: string };
export const GRAPH: Api = { graph: "https://graph.microsoft.com/v1.0" };

/** What module code says when the arguments or Graph's state make a call impossible: the agent reads it. */
export { Refused } from "@aidenhq/core-sdk";

export type Graph = {
  api: Api;
  /** A Graph read; `path` is relative to the API root (`/me/...`), or a full link (a next link Graph handed back). */
  get<S extends z.ZodType>(schema: S, path: string): Promise<z.infer<S>>;
  /** A pre-authenticated download link, fetched with no credential. */
  download(url: string): Promise<string>;
};

function problem(status: number, body: string): Error {
  // Graph's own words for the common account problems, so the agent can say what the owner should change.
  const hint = status === 401 ? " The Microsoft 365 sign-in lapsed: reconnect it in Settings → Connections." : status === 403 ? " Microsoft refused: the sign-in may lack the scope (reconnect and allow it), or an admin must approve it." : "";
  return new Error(`Microsoft Graph ${status}: ${body.slice(0, 300)}${hint}`);
}

const PREFER = 'IdType="ImmutableId", outlook.body-content-type="text", outlook.timezone="UTC", odata.maxpagesize=200';

export function client(ctx: HostApi, api: Api): Graph {
  return {
    api,
    async get(schema, path) {
      // Immutable ids (a message keeps its id when a rule or the owner moves it), bodies as text, times in UTC.
      const url = path.startsWith("/") ? `${api.graph}${path}` : path;
      const res = await ctx.http.fetch({ url, credential: true, headers: { accept: "application/json", prefer: PREFER } });
      if (res.status < 200 || res.status > 299) throw problem(res.status, res.body);
      const r = schema.safeParse(res.body ? JSON.parse(res.body) : undefined);
      if (!r.success) throw new Error(`Microsoft Graph answered in an unexpected shape: ${r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ").slice(0, 300)}`);
      return r.data;
    },
    async download(url) {
      const res = await ctx.http.fetch({ url });
      if (res.status < 200 || res.status > 299) throw new Error(`OneDrive's download answered ${res.status}: try again`);
      return res.body;
    },
  };
}

/** A JSON write request. */
export const request = (method: PlanRequest["method"], path: PlanRequest["path"], o: { body?: unknown; headers?: Record<string, string> } = {}): PlanRequest => ({
  method,
  path,
  ...(o.body === undefined ? {} : { body: o.body, headers: { "content-type": "application/json", ...o.headers } }),
  ...(o.body === undefined && o.headers ? { headers: o.headers } : {}),
});
