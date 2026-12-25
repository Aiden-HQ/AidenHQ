import { z } from "zod";
import type { PlanResult } from "./module.ts";

// How a module declares its connection tools. The builder parses a call's arguments with the tool's own schema, once, so the
// callback gets parsed input and the module's handler passes the raw arguments straight through. `C` is whatever the module's
// calls share (a vendor client, a host context).

/** A read: runs at call time with the invocation's own credential. */
export type ReadTool<C> = { description: string; input: z.ZodType; run(raw: unknown, c: C): Promise<unknown> };

/** A write: a plan of the requests the kernel checks and sends. `args` runs before signing; `recheck` is the kernel asking again right before it sends. */
export type WriteTool<C> = {
  description: string;
  input: z.ZodType;
  plan(raw: unknown, c: C): Promise<PlanResult>;
  args?(raw: Record<string, unknown>, c: C, recheck?: boolean): Promise<Record<string, unknown>>;
};

export const defineRead = <S extends z.ZodType, C>(description: string, input: S, run: (a: z.output<S>, c: C) => Promise<unknown>): ReadTool<C> => ({
  description,
  input,
  run: async (raw, c) => run(input.parse(raw), c),
});

/** `args` gets parsed input, and leaves arguments that do not parse to the call itself, which refuses them. */
export const defineWrite = <S extends z.ZodType, C>(
  description: string,
  input: S,
  plan: (a: z.output<S>, c: C) => Promise<PlanResult> | PlanResult,
  args?: (a: z.output<S>, c: C, recheck?: boolean) => Promise<Record<string, unknown>>,
): WriteTool<C> => ({
  description,
  input,
  plan: async (raw, c) => plan(input.parse(raw), c),
  ...(args
    ? {
        args: async (raw, c, recheck) => {
          const p = input.safeParse(raw);
          return p.success ? args(p.data, c, recheck) : raw;
        },
      }
    : {}),
});

/** What the tool list shows an agent. */
export const describeTool = (t: { description: string; input: z.ZodType }) => ({ description: t.description, input_schema: z.toJSONSchema(t.input, { io: "input", unrepresentable: "any" }) });
