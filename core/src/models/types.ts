import { z } from "zod";
import type { CallRecord } from "../policy/index.ts";

export type { CallRecord };

export const ROLES = ["default", "checker", "advisor", "vision", "chat"] as const;
export type Role = (typeof ROLES)[number];
/** The model providers, defined once: the kernel's connections, the settings and the board's contracts all take this list. */
export const PROVIDER_IDS = ["openrouter", "chatgpt", "claude"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];
export const ProviderIdSchema = z.enum(PROVIDER_IDS);
/** A provider by the name people know it by. */
export const PROVIDER_LABEL: Record<ProviderId, string> = { openrouter: "OpenRouter", chatgpt: "ChatGPT", claude: "Claude" };
/** The model providers' connections, which belong to the kernel. */
export const PROVIDER_CONNECTIONS: readonly ProviderId[] = PROVIDER_IDS;
/** The data terms shown beside a provider that runs on the user's own plan. */
export const PLAN_TERMS = "Runs under your own plan's terms; zero data retention applies only to OpenRouter.";

export type ModelPick = { model: string; effort: string };
/** A provider's picks per role; a provider with no `chat` pick uses its `default` one for chat. */
export type Picks = Record<"default" | "checker" | "advisor" | "vision", ModelPick> & { chat?: ModelPick };

/** A model a provider serves: prices in USD per million tokens (an estimate on a plan), `output` is its output ceiling. */
export const CatalogModel = z.object({
  id: z.string().min(1),
  in: z.number().nonnegative(),
  cachedIn: z.number().nonnegative(),
  out: z.number().nonnegative(),
  output: z.number().positive(),
  /** What the provider's list adds for the role picker, where it carries it: display name, context window (tokens), release time (unix seconds), tool-call and reasoning support. */
  name: z.string().optional(),
  context: z.number().optional(),
  created: z.number().optional(),
  tools: z.boolean().optional(),
  reasoning: z.boolean().optional(),
  /** OpenRouter's `reasoning.mandatory`: the model refuses a disabled reasoning, so an effort of `none` is refused. */
  reasoningMandatory: z.boolean().optional(),
  /** OpenRouter's `reasoning.supported_efforts`: the efforts the model takes; absent, the list says it takes any. */
  reasoningEfforts: z.array(z.string()).optional(),
  /** The model a moving alias (`~vendor/family-latest`) stands for now. */
  alias: z.string().optional(),
});
export type CatalogModel = z.infer<typeof CatalogModel>;

export type Item = Record<string, unknown>;
type ToolSchema = { name: string; description: string; parameters: Record<string, unknown> };

export type TurnRequest = {
  model: string;
  effort: string;
  instructions: string;
  input: Item[];
  tools: ToolSchema[];
  affinity: string;
  /** 0 means up to the model's ceiling; `estimateUsd` returns the bound to send. */
  maxOutput: number;
  /** The provider's own hosted web search may run in this call (the `web.search` tool), billed with it. */
  web?: boolean;
  /** Its words must be kept nowhere: it runs only on hosts that promise so (`Provider.privateHosts`), whatever provider runs the agents, or not at all. */
  private?: true;
};

export const ItemSchema = z.record(z.string(), z.unknown());
const CallSchema = z.object({ id: z.string(), name: z.string(), arguments: z.string() });
export type Call = z.infer<typeof CallSchema>;
/** A model turn as stored and replayed by the model step. */
export const Turn = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("calls"), text: z.string(), calls: z.array(CallSchema), output: z.array(ItemSchema) }),
  z.object({ kind: z.literal("final"), text: z.string(), output: z.array(ItemSchema) }),
  z.object({ kind: z.literal("incomplete"), reason: z.string(), text: z.string(), output: z.array(ItemSchema) }),
]);
export type Turn = z.infer<typeof Turn>;

export type Tokens = { input: number; cached: number; output: number };
export type Receipt = { generationId?: string; costUsd?: number; model: string; tokens: Tokens; call?: CallRecord };

/**
 * What a provider call came to, by the one vocabulary every caller shares (the gateway, `billedTurn`, the Claude plan's
 * harness result). `transient` is the only kind that is retried: it is proven to have run nothing (see `outcome.ts`).
 */
export const ModelErrorKind = z.enum(["quota", "auth", "request", "model_unavailable", "transient", "ambiguous"]);
export type ModelErrorKind = z.infer<typeof ModelErrorKind>;

export class ModelError extends Error {
  readonly kind: ModelErrorKind;
  readonly resetAt: string | undefined;
  // Proven never to have reached the vendor (no provider, a refused connection, a refusal with no generation), so it cost nothing.
  readonly unsent: boolean;
  // How long the upstream asked to be left alone (`Retry-After`), and the HTTP status it answered, when it did.
  readonly retryAfterMs: number | undefined;
  readonly status: number | undefined;
  constructor(kind: ModelErrorKind, message: string, o: { resetAt?: string | undefined; unsent?: boolean; retryAfterMs?: number | undefined; status?: number | undefined; cause?: unknown } = {}) {
    super(message, o.cause === undefined ? undefined : { cause: o.cause });
    this.name = "ModelError";
    this.kind = kind;
    this.resetAt = o.resetAt;
    this.unsent = o.unsent ?? false;
    this.retryAfterMs = o.retryAfterMs;
    this.status = o.status;
  }
}

/** A provider's reading of a refusal: its kind (never `ambiguous`: delivery is judged by the caller), for a plan limit when it resets. */
export type Classified = {
  kind: Exclude<ModelErrorKind, "ambiguous">;
  message: string;
  resetAt?: string;
  /** A request refused for its output bound alone: the output tokens the key's credit still buys. */
  affordable?: number;
  /** Read from a stream's failure event: the vendor refused the call it never ran (no output, no usage), so it cost nothing. */
  refused?: boolean;
};

export type RequestBody = Record<string, unknown>;

export type Provider = {
  id: ProviderId;
  /** The data terms shown beside this choice in the provider selector. */
  terms: string;
  /** Takes a pasted API key, read from this vault secret; absent, it signs in another way. */
  key?: { secret: string };
  picks(): Picks;
  prices(): Promise<CatalogModel[]>;
  /** `only`: the hosts a private call is pinned to. */
  send(body: RequestBody, x: { signal: AbortSignal; affinity: string; only?: readonly string[] }): Promise<Response>;
  /** The hosts of a model that keep nothing of a call, or why there is none; absent on a provider that can't promise it. Throws when it can't say now. */
  privateHosts?(model: string, signal: AbortSignal): Promise<{ only: string[] } | { why: string }>;
  /** What the vendor's own record says of a generation: its cost, `absent` when the vendor has no such generation (it never billed one), undefined when it could not say now. */
  generation?(gen: string): Promise<GenerationRecord | undefined>;
  /** Embeds texts with the one embedding model; absent on a provider that serves none. */
  embed?(model: string, texts: string[], x: { signal: AbortSignal }): Promise<Response>;
  classify(status: number, text: string): Classified;
  /** False when the vendor refuses an output bound: the whole ceiling is reserved. */
  boundsOutput: boolean;
  /** Names whose catalog a loaded price list is (a plan's login): a change reloads it. */
  catalogKey?(): string;
  /** How long its stream may stay silent; a provider with its own liveness bounds sets it longer. */
  idleMs?: number;
  close?(): void;
};

/** Per-provider workload picks stored on an agent (`core.agents.models`). */
export const AgentModels = z.partialRecord(
  ProviderIdSchema,
  z.object({ model: z.string().min(1), effort: z.string() }),
);
export type AgentModels = z.infer<typeof AgentModels>;

/** Ports a provider reads its credential through; never logged, never put in a body. */
export type SecretPort = { secret(name: string): string | undefined };
/** A save may settle once it is stored for good: a single-use refresh token is used only after its successor is. */
export type SaveSecretPort = SecretPort & { saveSecret(name: string, value: string): void | Promise<void> };

export type Log = (msg: string, fields?: Record<string, unknown>) => void;

/** A vendor's answer about one generation id. */
export type GenerationRecord = { cost: number } | "absent";
