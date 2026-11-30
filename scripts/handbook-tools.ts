// The tools a handbook names: backticked words (`task_create`, or `task_create(...)` with arguments) that are a tool of
// some connection. One parser for every check that compares handbooks with grants (scripts/agent-check.ts).

export function knownTools(mcpServers: Record<string, any> = {}) {
  const known = new Map<string, string[]>();
  for (const [server, c] of Object.entries(mcpServers)) {
    for (const t of [...(c.tools?.read ?? []), ...(c.tools?.write ?? []), ...(c.tools?.destructive ?? [])]) known.set(t, [...(known.get(t) ?? []), server]);
  }
  return known;
}

export function namedTools(text: unknown, known: Map<string, string[]>) {
  const found = new Set<string>();
  for (const m of String(text ?? "").matchAll(/`([a-z][a-z0-9_]*)(?:\([^`]*\))?`/g)) if (known.has(m[1]!)) found.add(m[1]!);
  return [...found];
}
