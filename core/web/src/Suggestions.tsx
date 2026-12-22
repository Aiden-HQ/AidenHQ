// Connections › "Fits what you've connected": the official modules that are off and whose connections are all set up, at most
// three, each with Turn on (the module's `module` setting, live with Undo). Official only: a marketplace listing is never offered here.
import { useLiveSave, SavedReceipt } from "./live-save";
import { QUERIES } from "./queries";
import { useQuery } from "./cache";
import { ServiceRow } from "./ServiceRow";
import { Button, Section } from "./ui";

const list = (names: string[]) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : (names[0] ?? ""));

export function Suggestions() {
  const q = useQuery(QUERIES.suggestions);
  const reload = () => q.reload();
  const live = useLiveSave(reload);
  const fits = q.data?.suggestions ?? [];
  if (!fits.length && !live.receipt) return null;
  const turnOn = (name: string, base: number) => void live.save([{ subject: { kind: "module", module: name }, value: { on: true }, base }]);
  return (
    <Section title="Fits what you've connected">
      <SavedReceipt live={live} />
      {fits.length > 0 && (
        <ul className="svc-grid">
          {fits.map((s) => (
            <ServiceRow key={s.name} name={s.title} href={`#/agents/modules/${s.name}`} sub={`Uses ${list(s.because)}`}>
              <Button size="sm" disabled={live.busy} onClick={() => turnOn(s.name, s.rev)}>Turn on</Button>
            </ServiceRow>
          ))}
        </ul>
      )}
    </Section>
  );
}
