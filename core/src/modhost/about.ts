import { z } from "zod";
import type { Manifest } from "@aidenhq/core-sdk";
import { BRINGS } from "../../sdk/src/state-names.ts";
import { bringsOf, consentOf } from "./consent.ts";

// What a module's row remembers of its manifest (`core.modules.about`), so an off module, which is not in the registry, still
// says what it needs on and what turning it on gives: every tier alike.
// `next`: the same as the listing last fetched it for an off module, at that commit: what counts once its pin moves there.
const Facts = z.object({ title: z.string(), description: z.string().optional(), note: z.string().optional(), access: z.array(z.string()), requires: z.array(z.string()), brings: z.enum(BRINGS).optional() });
export const About = Facts.extend({ next: Facts.extend({ sha: z.string() }).optional() });
export type About = z.infer<typeof About>;

export const aboutOf = (m: Manifest): z.infer<typeof Facts> => ({
  title: m.title,
  description: m.description,
  ...(m.turn_on_note ? { note: m.turn_on_note } : {}),
  // What it needs is listed on its own.
  access: consentOf({ ...m, requires: undefined }).lines.map((l) => l.text),
  requires: m.requires ?? [],
  brings: bringsOf(m),
});
