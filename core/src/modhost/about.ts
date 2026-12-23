import { z } from "zod";
import type { Manifest } from "@aidenhq/core-sdk";
import { consentOf } from "./consent.ts";

// What a module's row remembers of its manifest (`core.modules.about`), so an off module, which is not in the registry, still
// says what it needs on and what turning it on gives: every tier alike.
// `next`: what the listing last fetched for an off module requires, at its commit: the pin a save may be moving to.
export const About = z.object({ title: z.string(), note: z.string().optional(), access: z.array(z.string()), requires: z.array(z.string()), next: z.object({ sha: z.string(), requires: z.array(z.string()) }).optional() });
export type About = z.infer<typeof About>;

export const aboutOf = (m: Manifest): About => ({
  title: m.title,
  ...(m.turn_on_note ? { note: m.turn_on_note } : {}),
  // What it needs is listed on its own.
  access: consentOf({ ...m, requires: undefined }).lines.map((l) => l.text),
  requires: m.requires ?? [],
});
