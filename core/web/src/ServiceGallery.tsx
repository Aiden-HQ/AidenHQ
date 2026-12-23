// Connections › "Add a service": what is installed and not connected yet, then the listed services (gallery.ts) and the
// packages that only bring a connection (turned off, or listed by a source), with search. Connect saves a listed one and opens
// its sign-in in the same press; a service a module covers leads to the module.
import { useState } from "react";
import { HttpStatusError } from "./kernel";
import { saveAndSignIn, slugOf, type Started } from "./add-connection";
import { SERVICES, serviceFor, type Service } from "./gallery";
import type { ConnectionTile } from "./kernel-connections";
import type { AddedTile } from "./kernel-added";
import { ServiceRow } from "./ServiceRow";
import { Banner, Button, Input, LinkButton, Section } from "./ui";
import { errText } from "./util";

/** A package that only brings a connection and isn't on yet. */
export type Offered = { key: string; name: string; about: string; href: string; action: "Set up" | "Install" };

export function ServiceGallery({ waiting, offered, all, added, onOpen, action, onStarted }: {
  /** Installed and not connected yet. */
  waiting: ConnectionTile[];
  offered: Offered[];
  all: ConnectionTile[];
  added: AddedTile[];
  onOpen: (name: string) => void;
  action: (t: ConnectionTile) => React.ReactNode;
  onStarted: (s: Started) => void;
}) {
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const have = (s: Service) =>
    "module" in s ? all.some((t) => t.module === s.module) : added.some((t) => t.def.url === s.url) || all.some((t) => t.name === slugOf(s.name));
  const hit = (name: string, about: string) => `${name} ${about}`.toLowerCase().includes(search.trim().toLowerCase());
  // Search also reads the setup sentence, which finds a connection by its words though the row never shows it.
  const mine = waiting.filter((t) => hit(t.title, `${t.about ?? ""} ${t.view.why ?? ""}`));
  const listed = SERVICES.filter((s) => !have(s) && hit(s.name, s.about));
  const more = offered.filter((o) => hit(o.name, o.about));
  const connect = (s: Extract<Service, { url: string }>) => {
    setBusy(s.name);
    setError("");
    const { saved, started } = saveAndSignIn({ name: slugOf(s.name), label: s.name, kind: "mcp", url: s.url, auth: { mode: s.auth }, tools: [] });
    saved.then(
      () => onStarted(started),
      (e) => setError(`${s.name} wasn't added: ${e instanceof HttpStatusError ? e.body.why : errText(e)}`),
    ).finally(() => setBusy(""));
  };
  return (
    <Section title="Add a service">
      <div className="conn-search">
        <Input type="search" aria-label="Search services" placeholder="Search services" value={search} onChange={(e) => setSearch(e.target.value)} />
        <a href="#/connections/add">Not listed? Add a custom connection</a>
      </div>
      {error && <Banner tone="danger">{error}</Banner>}
      {mine.length + listed.length + more.length === 0 ? (
        <p className="setup-hint">No listed service matches. <a href="#/connections/add">Add it as a custom connection</a>.</p>
      ) : (
        <ul className="svc-grid">
          {mine.map((t) => (
            <ServiceRow key={t.name} name={t.title} logo={serviceFor(t.module)?.logo} onOpen={() => onOpen(t.name)} sub={t.setup?.skipped ? "Skipped for now: set it up whenever you like." : t.about}>
              {action(t)}
            </ServiceRow>
          ))}
          {listed.map((s) => (
            <ServiceRow key={s.name} name={s.name} logo={s.logo} sub={s.about}>
              {"module" in s ? <LinkButton size="sm" href={`#/agents/modules/${s.module}`}>Set up</LinkButton> : <Button size="sm" disabled={busy !== ""} aria-label={`Connect ${s.name}`} onClick={() => connect(s)}>{busy === s.name ? "Adding…" : "Connect"}</Button>}
            </ServiceRow>
          ))}
          {more.map((o) => (
            <ServiceRow key={o.key} name={o.name} sub={o.about}>
              <LinkButton size="sm" href={o.href}>{o.action}</LinkButton>
            </ServiceRow>
          ))}
        </ul>
      )}
    </Section>
  );
}
