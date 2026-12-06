import type { z } from "zod";

export { admit, authorityOf, isOwnerPrincipal, lowest, type AdmitInput, type Principals } from "./decide.ts";

// The journaled model call; Task 7 implements it with spend reservations, until then the attempt context throws.
export type ModelStep = <T>(
  name: string,
  o: {
    schema: z.ZodType<T>;
    estimateUsd: number;
    call: (signal: AbortSignal, effectKey: string) => Promise<{ value: T; receipt: { generationId?: string; costUsd?: number; model: string; tokens: object } }>;
  },
) => Promise<T>;
