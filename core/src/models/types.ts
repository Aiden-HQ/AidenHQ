import { z } from "zod";

export const ROLES = ["default", "checker", "advisor", "vision", "chat"] as const;
export type Role = (typeof ROLES)[number];
export type ProviderId = "openrouter" | "chatgpt" | "claude";
/** The model providers' connections, which belong to the kernel. */
export const PROVIDER_CONNECTIONS: readonly ProviderId[] = ["openrouter", "chatgpt", "claude"];

export type ModelPick = { model: string; effort: string };
/** A provider's picks per role; a provider with no `chat` pick uses its `default` one for chat. */
export type Picks = Record<"default" | "checker" | "advisor" | "vision", ModelPick> & { chat?: ModelPick };

/** A model a provider serves: prices in USD per million tokens (an estimate on a plan), `output` is its output ceiling. */
export type CatalogModel = {
  id: string;
  in: number;
  cachedIn: number;
  out: number;
  output: number;
  /** What the provider's list adds for the role picker, where it carries it: display name, context window (tokens), release time (unix seconds), tool-call and reasoning support. */
  name?: string;
  context?: number;
  created?: number;
  tools?: boolean;
  reasoning?: boolean;
  /** OpenRouter's `reasoning.mandatory`: the model refuses a disabled reasoning, so an effort of `none` is refused. */
  reasoningMandatory?: boolean;
  /** OpenRouter's `reasoning.supported_efforts`: the efforts the model takes; absent, the list says it takes any. */
  reasoningEfforts?: string[];
};

export type Item = Record<string, unknown>;
export type ToolSchema = { name: string; description: string; parameters: Record<string, unknown> };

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
};

const ItemSchema = z.record(z.string(), z.unknown());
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
/** What one call is recorded as beside its cost (core.spend's per-call columns): its time, its time to first output, what it came to and the HTTP status. */
export type CallRecord = { latencyMs?: number | undefined; firstTokenMs?: number | undefined; outcome?: string | undefined; httpStatus?: number | undefined };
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
  constructor(kind: ModelErrorKind, message: string, o: { resetAt?: string | undefined; unsent?: boolean; retryAfterMs?: number | undefined; status?: number | undefined } = {}) {
    super(message);
    this.name = "ModelError";
    this.kind = kind;
    this.resetAt = o.resetAt;
    this.unsent = o.unsent ?? false;
    this.retryAfterMs = o.retryAfterMs;
    this.status = o.status;
  }
}

/** A provider's reading of a refusal: its kind (never `ambiguous`: delivery is judged by the caller), for a plan limit when it resets. */
export type Classified = { kind: Exclude<ModelErrorKind, "ambiguous">; message: string; resetAt?: string };

export type RequestBody = Record<string, unknown>;

export type Provider = {
  id: ProviderId;
  /** The data terms shown beside this choice in the provider selector. */
  terms: string;
  /** Takes a pasted API key, read from this vault secret; absent, it signs in another way. */
  key?: { secret: string };
  picks(): Picks;
  prices(): Promise<CatalogModel[]>;
  send(body: RequestBody, x: { signal: AbortSignal; affinity: string }): Promise<Response>;
  trueUp?(gen: string): Promise<number | undefined>;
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
  z.enum(["openrouter", "chatgpt", "claude"]),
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
