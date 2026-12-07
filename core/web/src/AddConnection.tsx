// Settings > Connections > Add connection (#/settings/connections/add): one screen to connect any MCP server or plain web API.
// What it is, how it signs in, Test, which tools are on and how each is treated, who uses it, Save. Aiden's chat link opens it
// prefilled (name, kind, url, header, guide); a secret never rides in a link. Docs: docs/design/connections-simple.md.
import { useEffect, useState } from "react";
import { SignInRequired } from "./kernel";
import { COMING, LISTED_READY, listedApi } from "./kernel-listed";
import { ToolsEditor, WhoUses, defaultGrants, type ToolRow } from "./ListedParts";
import type { AgentChoice, DraftAuth, Grants, ListedConnection, SaveBody, ToolClass } from "./legacy/listed-connections";
import { Banner, Button, Disclosure, Field, Input, Segmented, Switch } from "./ui";
import { Page } from "./settings-ui";
import "./listed-connections.css";

const NAME = /^[a-z][a-z0-9_]{1,30}$/;
type Kind = "mcp" | "http";
type Mode = "oauth" | "header" | "none";

/** The one-line "what it's for" and the pasted docs are one guide: the first line is the purpose. */
export const guideOf = (purpose: string, docs: string) => [purpose.trim(), docs.trim()].filter(Boolean).join("\n\n");

/** The tools an HTTP connection serves: one read and one write, by method (the kernel's classes decide the rest). */
const HTTP_TOOLS = [{ name: "get", class: "read" as ToolClass, on: true }, { name: "request", class: "write" as ToolClass, on: true }];
/** The kernel's guide limit (listed-connections.ts parseDef): longer docs are refused, never dropped. */
const GUIDE_MAX = 20_000;

/** What the sign-in section of a draft sends: a value only when one was typed (never a stored one back). */
export function authOf(mode: Mode, f: { header: string; value: string; clientId: string; clientSecret: string }): DraftAuth {
  if (mode === "header") return { mode, header: f.header.trim() || "Authorization", ...(f.value ? { value: f.value } : {}) };
  if (mode === "oauth") return { mode, ...(f.clientId.trim() ? { client_id: f.clientId.trim() } : {}), ...(f.clientSecret ? { client_secret: f.clientSecret } : {}) };
  return { mode };
}

const hasWrites = (tools: { class: ToolClass; on: boolean }[]) => tools.some((t) => t.on && t.class === "write");

/** Whether "Reads and reviewed writes" is offered: an HTTP API always; an MCP server only once its confirmed tools include a
 * write. An unconfirmed list (`null` in the Add form, `[]` in a saved dialog before sign-in or Refresh) keeps the choice. */
export const canWriteGrants = (kind: Kind, tools: { class: ToolClass; on: boolean }[] | null) => kind === "http" || tools === null || tools.length === 0 || hasWrites(tools);

/** Destructive tools an agent may run by name must still exist and be on and destructive. */
export function cleanGrants(grants: Grants, tools: { name: string; class: ToolClass; on: boolean }[], kind: "mcp" | "http"): Grants {
  const live = new Set(tools.filter((t) => t.on && t.class === "destructive").map((t) => t.name));
  // A confirmed MCP tool list with no write tool on has nothing to review: "reads and reviewed writes" saves as plain reads.
  // An HTTP API always has its request tool, and an unconfirmed list (an OAuth server before sign-in) keeps the choice.
  const writes = kind === "http" || tools.length === 0 || hasWrites(tools);
  return Object.fromEntries(Object.entries(grants).map(([id, g]) => {
    const d = (g.destructive ?? []).filter((n) => live.has(n));
    return [id, { access: g.access === "write" && !writes ? "read" as const : g.access, ...(d.length ? { destructive: d } : {}) }] as const;
  }));
}

export function AddConnection({ prefill, onDone, onCancel, onSignIn }: { prefill: URLSearchParams; onDone: (name: string, signIn: boolean) => void; onCancel: () => void; onSignIn: () => void }) {
  const [agents, setAgents] = useState<AgentChoice[]>([]);
  const [taken, setTaken] = useState<ListedConnection[]>([]);
  const [ready, setReady] = useState(true);
  const [name, setName] = useState((prefill.get("name") ?? "").toLowerCase());
  const [kind, setKind] = useState<Kind>(prefill.get("kind") === "http" ? "http" : "mcp");
  const [url, setUrl] = useState(prefill.get("url") ?? "");
  // A web API signs in with a key header or nothing (the kernel refuses OAuth for it): its default follows the kind it starts as.
  const [mode, setMode] = useState<Mode>(prefill.get("header") ? "header" : (prefill.get("kind") === "http" ? "none" : "oauth"));
  const [header, setHeader] = useState(prefill.get("header") ?? "Authorization");
  const [value, setValue] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [testPath, setTestPath] = useState("");
  const [purpose, setPurpose] = useState("");
  const [docs, setDocs] = useState(prefill.get("guide") ?? "");
  const [reviewAll, setReviewAll] = useState(false);
  const [tools, setTools] = useState<ToolRow[] | null>(null);
  const [grants, setGrants] = useState<Grants | null>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string; sample?: string; signin?: boolean } | null>(null);
  // Where the shown tools were tested (kind and address): classes from one address don't carry over to another.
  const [testedAt, setTestedAt] = useState("");
  const [busy, setBusy] = useState<"" | "test" | "save">("");
  const [problem, setProblem] = useState("");

  useEffect(() => {
    listedApi.list().then(
      (d) => {
        setAgents(d.agents);
        setTaken(d.connections);
        setReady(d.ready);
        setGrants((g) => g ?? defaultGrants(d.agents));
      },
      (e) => (e instanceof SignInRequired ? onSignIn() : setProblem((e as Error).message)),
    );
  }, []);

  const clash = taken.some((c) => c.name === name);
  const nameError = name && !NAME.test(name) ? "Use 2 to 31 lower-case letters, digits and underscores, starting with a letter." : clash ? "A connection with that name exists." : null;
  const urlOk = /^https?:\/\/[^\s/]+/.test(url.trim());
  // The docs are one field: over the kernel's limit the save is refused (a silently dropped guide is worse than a refusal).
  const docsOk = kind !== "http" || guideOf(purpose, docs).length <= GUIDE_MAX;
  const secretOk = mode !== "header" || value.length > 0;
  const draft = { name, kind, url: url.trim(), auth: authOf(mode, { header, value, clientId, clientSecret }) };
  const canTest = NAME.test(name) && !clash && urlOk && secretOk && !busy && (kind === "mcp" || testPath.trim().length > 0);
  // OAuth saves first, then Connect, and the tools come after: nothing to confirm yet.
  const needsTools = kind === "mcp" && mode !== "oauth";
  const canSave = NAME.test(name) && !clash && urlOk && secretOk && docsOk && !busy && ready && (!needsTools || (tools !== null && tools.some((t) => t.on))) && (kind === "mcp" || purpose.trim().length > 0);

  const test = () => {
    setBusy("test");
    setNote(null);
    setProblem("");
    listedApi.test({ ...draft, ...(kind === "http" ? { test_path: testPath.trim() } : {}) }).then(
      (r) => {
        if (r.signin) return setNote({ ok: true, signin: true, text: "This service asks you to sign in first. Save it, press Connect, and its tools appear for you to confirm." });
        // A vendor's status and body stay readable on a failure: an expired key (401) reads differently from an unreachable host.
        if (!r.ok) return setNote({ ok: false, text: r.error ?? (r.status ? `It answered with status ${r.status}.` : "It didn't answer."), ...(r.sample ? { sample: r.sample } : {}) });
        if (kind === "mcp") {
          const found = r.tools ?? [];
          // A re-test of the same address keeps the choices already made on a tool of the same name; a different address (or
          // one that sent no schemas to compare) starts each tool at its proposed class, so staging's classes never save for production.
          const here = `${kind} ${draft.url}`;
          const keep = testedAt === here;
          setTools(found.map((t) => {
            const was = keep ? tools?.find((x) => x.name === t.name) : undefined;
            // The schema goes in the row, so the next test compares real schemas: an unchanged tool keeps the owner's switches.
            const same = Boolean(was) && JSON.stringify(t.inputSchema ?? { type: "object" }) === JSON.stringify(was!.inputSchema ?? { type: "object" });
            return { name: t.name, description: t.description, class: t.proposed, on: true, inputSchema: t.inputSchema, ...(was && same ? was : {}) };
          }));
          setTestedAt(here);
          setNote({ ok: true, text: found.length ? `It works: ${found.length} tool${found.length === 1 ? "" : "s"} found.` : "It answered, but lists no tools." });
        } else setNote({ ok: true, text: `It answered with status ${r.status ?? "OK"}.`, sample: r.sample });
      },
      (e) => (e instanceof SignInRequired ? onSignIn() : setNote({ ok: false, text: (e as Error).message })),
    ).finally(() => setBusy(""));
  };

  const save = () => {
    setBusy("save");
    setProblem("");
    const list = kind === "http" ? HTTP_TOOLS : (tools ?? []).map(({ name: n, class: c, on }) => ({ name: n, class: c, on }));
    const body: SaveBody = {
      ...draft,
      tools: list,
      grants: cleanGrants(grants ?? {}, list, kind),
      ...(kind === "http" ? { guide: guideOf(purpose, docs), review_all: reviewAll } : {}),
    };
    listedApi.save(body).then(
      () => onDone(name, mode === "oauth"),
      (e) => (e instanceof SignInRequired ? onSignIn() : setProblem((e as Error).message)),
    ).finally(() => setBusy(""));
  };

  const why = canSave || busy ? "" : !NAME.test(name) || clash ? "Give it a name first." : !urlOk ? "Add its address first." : !secretOk ? "Add the key or token, or choose another sign-in." : !docsOk ? `The docs are over ${GUIDE_MAX.toLocaleString("en-US")} characters: shorten them.` : needsTools && tools === null ? "Test it first so there are tools to choose from." : needsTools && !tools?.some((t) => t.on) ? "Switch on at least one tool." : kind === "http" && !purpose.trim() ? "Say in one line what it's for." : !ready ? "The kernel isn't ready yet." : "";
  const destructive = (tools ?? []).filter((t) => t.on && t.class === "destructive").map((t) => t.name);
  return (
    <Page title="Add connection" sub="Connect any MCP server or web API. Agents get its tools on their next job.">
      <div className="lc-form">
        {!LISTED_READY && <Banner>{COMING}. You can fill this in; saving and testing open with the update.</Banner>}
        {problem && <Banner tone="danger">{problem}</Banner>}

        <section className="lc-step">
          <h2>What it is</h2>
          <div className="lc-grid">
            <Field label="Name" help="Lower-case letters, digits and underscores. Agents see it as the connection's name." error={nameError}>
              {(id, d) => <Input id={id} aria-describedby={d} value={name} maxLength={31} placeholder="notion" autoCapitalize="none" spellCheck={false} onChange={(e) => setName(e.target.value.toLowerCase())} aria-invalid={Boolean(nameError)} />}
            </Field>
            <div className="ui-field">
              <span className="ui-field-label">Kind</span>
              <Segmented label="Kind of connection" value={kind} onChange={(k) => { setKind(k); setTools(null); setNote(null); setTestedAt(""); if (k === "http" && mode === "oauth") setMode("none"); }} options={[["mcp", "MCP server"], ["http", "Web API"]]} />
            </div>
          </div>
          <Field label={kind === "mcp" ? "MCP server address" : "API base address"} help={kind === "mcp" ? "The https address of the server's MCP endpoint." : "Calls stay on this address and its path: nothing else is reachable."}>
            {(id, d) => <Input id={id} aria-describedby={d} type="url" value={url} placeholder={kind === "mcp" ? "https://mcp.example.com/mcp" : "https://api.example.com/v1"} spellCheck={false} onChange={(e) => { setUrl(e.target.value); setTestedAt(""); setTools(null); setNote(null); }} />}
          </Field>
        </section>

        <section className="lc-step">
          <h2>How it signs in</h2>
          <Segmented label="Sign-in" value={mode} onChange={(m) => { setMode(m); setNote(null); }} options={kind === "http" ? [["header", "Key or token"], ["none", "None"]] : [["oauth", "Sign in with the service"], ["header", "Key or token"], ["none", "None"]]} />
          {mode === "oauth" && (
            <Disclosure summary="Bring your own client (only if the service asks for one)">
              <div className="lc-grid">
                <Field label="Client ID">{(id) => <Input id={id} value={clientId} autoComplete="off" spellCheck={false} onChange={(e) => setClientId(e.target.value)} />}</Field>
                <Field label="Client secret" help="Kept in the vault; never shown again.">{(id) => <Input id={id} type="password" value={clientSecret} autoComplete="off" onChange={(e) => setClientSecret(e.target.value)} />}</Field>
              </div>
            </Disclosure>
          )}
          {mode === "header" && (
            <div className="lc-grid">
              <Field label="Header name" help="Usually Authorization.">{(id) => <Input id={id} value={header} spellCheck={false} onChange={(e) => setHeader(e.target.value)} />}</Field>
              <Field label="Value" help="Include a word like Bearer if the service wants one. Kept in the vault; never shown again.">{(id, d) => <Input id={id} aria-describedby={d} type="password" value={value} autoComplete="off" onChange={(e) => setValue(e.target.value)} />}</Field>
            </div>
          )}
        </section>

        <section className="lc-step">
          <h2>Test it</h2>
          {kind === "http" && (
            <Field label="A path to call" help="A harmless read, such as /me or /status. It is called with the key above.">
              {(id, d) => <Input id={id} aria-describedby={d} value={testPath} placeholder="/me" spellCheck={false} onChange={(e) => setTestPath(e.target.value)} />}
            </Field>
          )}
          <div className="lc-row">
            {LISTED_READY ? <Button onClick={test} disabled={!canTest}>{busy === "test" ? "Testing…" : "Test"}</Button> : <span className="lc-muted">{COMING}</span>}
            {kind === "mcp" && mode === "oauth" && !note && <span className="lc-muted">Sign-in comes after you save, so Test may only confirm the address.</span>}
          </div>
          {note && <Banner tone={note.ok ? "info" : "danger"}>{note.text}</Banner>}
          {note?.sample && <pre className="lc-sample">{note.sample}</pre>}
        </section>

        {kind === "mcp" && tools && (
          <section className="lc-step">
            <h2>Tools</h2>
            <p className="lc-muted">Each tool's proposed treatment comes from what the server says about it. Reads run freely; writes are reviewed first; destructive tools reach only agents you name below.</p>
            <ToolsEditor tools={tools} onChange={setTools} />
          </section>
        )}

        {kind === "http" && (
          <section className="lc-step">
            <h2>What agents should know</h2>
            <Field label="What it's for" help="One line, in your words.">{(id) => <Input id={id} value={purpose} placeholder="Our billing system: customers, invoices and refunds" onChange={(e) => setPurpose(e.target.value)} />}</Field>
            <Field label="Its docs" help={`Paste the parts of the API's documentation agents need: paths, fields, rules. Text or markdown, up to ${GUIDE_MAX.toLocaleString("en-US")} characters with the line above.`}>
              {(id, d) => <textarea id={id} aria-describedby={d} className="ui-input lc-docs" rows={8} value={docs} onChange={(e) => setDocs(e.target.value)} />}
            </Field>
            <label className="lc-switch">
              <Switch on={reviewAll} onChange={setReviewAll} label="Review every call" />
              <span><b>Review every call</b><span className="lc-muted"> Reads are free and everything else is reviewed. Turn this on if even this API's GET calls change things.</span></span>
            </label>
          </section>
        )}

        <section className="lc-step">
          <h2>Who uses it</h2>
          {grants && <WhoUses agents={agents} grants={grants} onChange={setGrants} destructive={destructive} canWrite={canWriteGrants(kind, tools)} />}
        </section>

        <div className="lc-actions">
          {LISTED_READY ? <Button variant="primary" onClick={save} disabled={!canSave}>{busy === "save" ? "Saving…" : "Save"}</Button> : <span className="lc-muted">{COMING}</span>}
          <Button variant="quiet" onClick={onCancel}>Cancel</Button>
          {why && <span className="lc-muted">{why}</span>}
        </div>
      </div>
    </Page>
  );
}
