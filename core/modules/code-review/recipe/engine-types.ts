// The engine result types, apart from engines.ts so brief.ts and scope.ts need not import it (no import cycle).
/** `incomplete`: the engine covered only part of the change. `untracked`: it reads the change its own way, so which parts it read
 * isn't tracked (its tool calls aren't reported): a note, never partial coverage. */
export interface EngineResult { message: string; read: boolean; calls?: Call[] | undefined; cause?: string | undefined; incomplete?: string | undefined; untracked?: string | undefined; covered?: string[] | undefined; setup?: Record<string, string> }
/** `whole`: a read through the shell (`git diff`) whose output came back whole, of the paths after `--` or, with none, all. */
export type Call = { tool: string; path?: string | undefined; from?: number | undefined; stat?: boolean | undefined; whole?: boolean | undefined };
