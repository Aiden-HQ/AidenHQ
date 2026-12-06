import { z } from "zod";

/**
 * What a write tool's result may carry for task search, as `{ ..., searchable }`: the links it made (a pull request, a
 * document) and the paths it changed. The Board indexes them with the task, so no code host is special-cased in core.
 */
export const Searchable = z.object({
  links: z.array(z.object({ title: z.string().max(300), url: z.url().max(2000) })).max(20).optional(),
  paths: z.array(z.string().min(1).max(300)).max(200).optional(),
});
export type Searchable = z.infer<typeof Searchable>;
/** A tool result carrying a `searchable` part (any other fields are the tool's own). */
export const SearchableResult = z.looseObject({ searchable: Searchable });
