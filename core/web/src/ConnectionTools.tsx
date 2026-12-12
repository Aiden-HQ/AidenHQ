// "See its tools": what a module's connection offers, read and write, and which teammates hold each. Read-only: who may use
// a tool is set on the teammate's Settings page (Grants).
import { useEffect, useState } from "react";
import { HttpStatusError } from "./kernel";
import { accessOf, type Access } from "./kernel-added";
import { SkeletonLines } from "./Skeleton";
import { Banner, Button, Dialog, Tag } from "./ui";
import { errText } from "./util";

const CLASSES = [["read", "Reads"], ["write", "Writes"], ["destructive", "Deletes or changes for good"]] as const;

/** Each tool of the connection once, with the names of the agents that hold it. */
export function toolsOf(access: Access[]) {
  const tools = new Map<string, { class: Access["tools"][number]["class"]; holders: string[] }>();
  for (const a of access)
    for (const t of a.tools) {
      const row = tools.get(t.name) ?? { class: t.class, holders: [] };
      if (t.granted) row.holders.push(a.agent.name);
      tools.set(t.name, row);
    }
  return [...tools].map(([name, t]) => ({ name, ...t })).sort((x, y) => x.name.localeCompare(y.name));
}

export function ConnectionTools({ connection, title }: { connection: string; title: string }) {
  const [open, setOpen] = useState(false);
  const [tools, setTools] = useState<ReturnType<typeof toolsOf> | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open) return;
    let live = true;
    setError("");
    setTools(null);
    accessOf(connection).then((a) => live && setTools(toolsOf(a)), (e: unknown) => live && setError(e instanceof HttpStatusError ? e.body.why : errText(e)));
    return () => void (live = false);
  }, [open, connection]);
  return (
    <div>
      <Button size="sm" onClick={() => setOpen(true)}>See its tools</Button>
      <Dialog open={open} onClose={() => setOpen(false)} title={`${title} tools`} wide actions={<Button onClick={() => setOpen(false)}>Close</Button>}>
        {error && <Banner tone="danger">{error}</Banner>}
        {!tools && !error && <SkeletonLines lines={4} />}
        {tools && tools.length === 0 && <p className="setup-hint">No tools are listed yet. They arrive when the module loads.</p>}
        {tools && CLASSES.map(([cls, heading]) => {
          const rows = tools.filter((t) => t.class === cls);
          return rows.length === 0 ? null : (
            <section key={cls}>
              <h3 className="conn-tools-head">{heading} ({rows.length})</h3>
              <ul className="conn-lines">
                {rows.map((t) => (
                  <li key={t.name}><code>{t.name}</code> {t.holders.length ? <span>{t.holders.join(", ")}</span> : <Tag>No teammate holds it</Tag>}</li>
                ))}
              </ul>
            </section>
          );
        })}
        <p className="setup-hint">Who may use a tool is set on each teammate's Settings page.</p>
      </Dialog>
    </div>
  );
}
