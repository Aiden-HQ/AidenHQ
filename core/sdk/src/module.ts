import type { z } from "zod";
import type { HostFns } from "./host-fns.ts";
import type { Json } from "./source.ts";
import type { AttemptRef, Bound, CallId, HookName, Outside } from "./protocol.ts";


// What module code can reach: every function is a host call the kernel checks against the live call it runs under.
export type HostApi = {
  // `effectKey`: set when the kernel's executor runs this module's own write tool. `outside`: the call answers someone other than the owner.
  call: { id: CallId; ref?: AttemptRef; bound?: Bound; outside?: Outside; effectKey?: string; signal: AbortSignal; deadline(): number };
  db: {
    query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number }>;
    tx<T>(fn: (q: { query: HostApi["db"]["query"] }) => Promise<T>): Promise<T>;
  };
  events: { append(e: { kind: string; sourceId: string; body: unknown; externalId?: string; attestedOwner?: boolean }): Promise<{ position: string } | { duplicate: true }> };
  http: { fetch(req: HttpRequest): Promise<HttpResponse> };
  // `name`: a call may hold several streams (up to 16), each under its own name; the unnamed one is the call's default. A named
  // stream's frames reach its own handler, and `send` names the stream a frame goes out on.
  stream: { open(req: HttpRequest & { kind: "sse" | "websocket"; name?: string }, onFrame: (frame: unknown) => void): Promise<void>; send(frame: unknown, name?: string): Promise<void>; close(name?: string): Promise<void> };
  secret: { header(name: string): Promise<{ handle: string }>; sign(name: string, alg: "hs256" | "es256", payload: string): Promise<string> };
  // Tells the owner. `key` names this notice on its task, so a retry tells them once; `alert` is for something that needs
  // them now (default `info`). The notice service drops the same words on the same task within ten minutes unless
  // `dedupe_key` names the notice (then the same key is the duplicate).
  notify(text: string, o: { key: string; kind?: "alert" | "info"; dedupe_key?: string }): Promise<void>;
  tools: { call(connection: string, tool: string, args: unknown): Promise<unknown> };
  // One of the module's own declared services (its `services:`), by name; only its own module reaches it.
  services: { call(service: string, req: ServiceRequest): Promise<HttpResponse> };
  // A host function a later phase registered (and the module declared). A listed one (`HostFns`) called with its arguments answers
  // its parsed result, typed; every other call stays `(string, unknown)`, as before.
  host: HostFnCall;
};
type HostFnCall = {
  <K extends keyof HostFns>(fn: K, args: z.input<HostFns[K]["args"]>): Promise<z.output<HostFns[K]["result"]>>;
  /** @deprecated since module API 3: call a function `HostFns` lists, typed. The untyped form goes at module API 4. */
  (fn: string, args: unknown): Promise<unknown>;
};

export type HttpRequest = {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  body_base64?: string;
  // A per-request bound in milliseconds, never beyond the call's own deadline.
  timeout_ms?: number;
  // Inject the invoke's bound connection credential, or one of the module's declared secrets (by name or handle).
  credential?: true;
  secret?: string;
  // With a JSON-map secret: the entry and the field of it to send.
  secret_key?: string;
  secret_field?: string;
  // A named query document from the module's graphql/ folder, for a declared graphql read_posts template.
  graphql?: { document: string; variables?: Record<string, unknown> };
  // `base64`: a 2xx answer comes as `body_base64` (a file, up to 10 MiB) with `body` empty; any other answer stays text.
  answer?: "text" | "base64";
};
// `app`: the id of the install's code-host App the kernel sent a credentialed read as, instead of the connection's own sign-in.
export type HttpResponse = { status: number; headers: Record<string, string>; body: string; body_base64?: string; app?: string };
// A request to a module's own service: a path on it (never a URL), with no credential of any kind.
// `body_secret`: the body is the JSON map `{ <key>: <field> }` of the module's own secret declared `service:` for this service, built by the kernel from the
// vault (every entry that has the field); the worker never reads a value.
export type ServiceRequest = { method?: string; path: string; headers?: Record<string, string>; body?: string; body_base64?: string; body_secret?: { secret: string; field: string } };

// A write expressed as requests the kernel executes with the invoke's bound connection and account.
export type PlanRequest = { method: string; path: string | (string | { $ref: string })[]; query?: Record<string, string>; headers?: Record<string, string>; body?: unknown; body_base64?: string; /** The App permissions this request needs, a subset of its route's: a route says what a merge may need (`contents`, `workflows`) and the plan asks only what this PR's diff requires (`workflows` only when it changes a workflow file). */ permissions?: string[]; /** A GET read-back: the list at `at` (or `each`, in every item of the array at `at`) must hold `includes` and, when `excludes` is given, must not hold it. Without `excludes`, a list that fails proves the write failed and fails it with `why`; with `excludes`, only every read-back showing neither change proves the write left nothing (failed), while a partial result or an answer with no such list leaves it unknown (`omitted: "empty"`: an item, or without `each` the answer itself, that leaves the list out holds none). One of the GETs after the plan's one idempotent write, each proving it. */ expect?: { at: string; each?: string; omitted?: "empty"; includes: string; excludes?: string; why: string } };
/** `report`: facts for the write's result beside the vendor's own answer (a batch that left entries out says which, and why). */
export type PlanResult = { requests: PlanRequest[]; report?: Record<string, unknown> } | { webpush: { subscription: string; payload: unknown; urgency?: "low" | "normal" | "high"; ttl_s?: number } };

type Handler<I = unknown, O = unknown> = (input: I, ctx: HostApi) => O | Promise<O>;
export type ModuleDef = {
  tools?: Record<string, Record<string, Handler>>;
  hooks?: Partial<Record<HookName, Handler>>;
  plans?: Record<string, Record<string, Handler<unknown, PlanResult>>>;
  setup?: Record<string, Record<string, Handler>>;
  // Op namespaces a later phase registered (`source`, `subscriber`, `page`, …): the handler gets the op's rest.
  ops?: Record<string, (rest: string, input: unknown, ctx: HostApi) => unknown>;
};

export const defineModule = (def: ModuleDef): ModuleDef => def;
