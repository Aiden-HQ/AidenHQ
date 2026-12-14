import { z } from "zod";

// An upstream tool as tools/list gives it, and as a worker's `hook:tools` declares its own.
export const Listed = z.object({
  name: z.string(),
  description: z.string().optional(),
  inputSchema: z.unknown().optional(),
  annotations: z.object({ readOnlyHint: z.boolean().optional(), destructiveHint: z.boolean().optional() }).loose().optional(),
});
export type Listed = z.infer<typeof Listed>;
export const ListPage = z.object({ tools: z.array(Listed), nextCursor: z.string().optional() });
