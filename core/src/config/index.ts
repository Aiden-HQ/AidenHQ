import { z } from "zod";

const ConfigSchema = z.object({
  databaseUrl: z.url({ protocol: /^postgres(ql)?$/ }),
});

export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: Record<string, string | undefined>): Config {
  return ConfigSchema.parse({ databaseUrl: env.DATABASE_URL });
}
