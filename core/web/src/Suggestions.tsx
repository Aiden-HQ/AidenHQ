// Connections › "Fits what you've connected": the official modules that are off and whose connections are all set up, at most
// three, each with Turn on (the module's `module` setting, live with Undo). Official only: a marketplace listing is never offered here.
import { useEvents } from "./events";
import { useLiveSave, SavedReceipt } from "./live-save";
import { QUERIES, useQuery } from "./queries";
import { Button, Section, Tile, TileGrid } from "./ui";

const list = (names: string[]) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : (names[0] ?? ""));

export function Suggestions({ onSignIn }: { onSignIn: () => void }) {
  const q = useQuery(QUERIES.suggestions, onSignIn);
  const modules = useQuery(QUERIES.modules, onSignIn);
  const reload = () => Promise.all([q.reload(), modules.reload()]);
  useEvents(["connections", "settings"], reload);
  const live = useLiveSave(reload, onSignIn);
  const fits = q.data?.suggestions ?? [];
  if (!fits.length && !live.receipt) return null;
  const turnOn = (name: string) => {
    const row = modules.data?.modules.find((m) => m.name === name);
    if (row) void live.save([{ subject: { kind: "module", module: name }, value: { on: true, ...(row.source ? { source: row.source } : {}) }, base: row.rev }]);
  };
  return (
    <Section title="Fits what you've connected" count={fits.length || undefined}>
      <SavedReceipt live={live} />
      {fits.length > 0 && (
        <>
          <p className="setup-hint">Official modules that use what you just connected. Each does one routine job and sends you a short message; turn one off any time.</p>
          <TileGrid>
            {fits.map((s) => (
              <Tile
                key={s.name}
                href={`#/agents/modules/${s.name}`}
                name={s.title}
                title={s.title}
                foot={`Uses ${list(s.because)}`}
                action={<Button size="sm" disabled={live.busy || !modules.data} onClick={() => turnOn(s.name)}>Turn on</Button>}
              >
                {s.description}
              </Tile>
            ))}
          </TileGrid>
        </>
      )}
    </Section>
  );
}
