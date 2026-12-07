// Connections > Add connection (#/connections/add): one screen to connect any MCP server or plain web API.
// What it is, how it signs in, Test, which tools are on and how each is treated, who uses it, Save. Aiden's chat link opens it
// prefilled (name, kind, url, header, guide); a secret never rides in a link, and one typed here goes to the kernel in the
// request body of Test or Save, then leaves this page's state. Docs: docs/design/connections-simple.md.
import { useEffect, useRef, useState } from "react";
import { HttpStatusError, SignInRequired, type C, type In } from "./kernel";
import { agentsApi } from "./kernel-agents";
import { connectionsApi } from "./kernel-connections";
import { addedApi, saveGrants, type AgentChoice, type Grants, type ToolClass } from "./kernel-added";
import { ToolsEditor, WhoUses, type ToolRow } from "./ListedParts";
import { Banner, Button, Disclosure, Field, Input, Segmented, Switch } from "./ui";
import { Page } from "./settings-ui";
import "./listed-connections.css";

const NAME = /^[a-z][a-z0-9_]{1,30}$/;
/** The kernel's own limits (core/src/board/contract.ts): a draft past one is held back here, never cut. */
const HEADER = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;
const TEST_PATH = /^\/\S{0,500}$/;
const URL_MAX = 500;
const SECRET_MAX = 4096;
type Kind = "mcp" | "http";
type Mode = "oauth" | "header" | "none";
type DraftAuth = In<typeof C.AddedTry>["auth"];
const message = (e: unknown) => (e instanceof HttpStatusError ? e.body.why : e instanceof Error ? e.message : String(e));

/** The one-line "what it's for" and the pasted docs are one guide: the first line is the purpose. */
export const guideOf = (purpose: string, docs: string) => [purpose.trim(), docs.trim()].filter(Boolean).join("\n\n");

/** The tools an HTTP connection serves, as the kernel classes them: `get` reads, `request` (any other method) is reviewed. */
const HTTP_TOOLS = [{ name: "get", class: "read" as ToolClass, on: true }, { name: "request", class: "destructive" as ToolClass, on: true }];
/** The kernel's guide limit (listed-connections.ts parseDef): longer docs are refused, never dropped. */
export const GUIDE_MAX = 20_000;

/** What the sign-in section of a draft names: the mode, the header, and whether the owner brings an OAuth client. Never a secret. */
export function authOf(mode: Mode, f: { header: string; clientId: string }): DraftAuth {
  if (mode === "header") return { mode, header: f.header.trim() || "Authorization" };
  if (mode === "oauth") return { mode, ...(f.clientId.trim() ? { client: true } : {}) };
  return { mode };
}

const hasWrites = (tools: { class: ToolClass; on: boolean }[]) => tools.some((t) => t.on && t.class === "write");

/** Whether "Reads and writes" is offered: an MCP server only once its confirmed tools include a write (an HTTP API has none:
 * its request tool is granted by name). An unconfirmed list (`null` in the Add form, `[]` in a saved dialog before sign-in or Refresh) keeps the choice. */
export const canWriteGrants = (kind: Kind, tools: { class: ToolClass; on: boolean }[] | null) => kind !== "http" && (tools === null || tools.length === 0 || hasWrites(tools));

/** Destructive tools an agent may run by name must still exist and be on and destructive. */
export function cleanGrants(grants: Grants, tools: { name: string; class: ToolClass; on: boolean }[], kind: "mcp" | "http"): Grants {
  const live = new Set(tools.filter((t) => t.on && t.class === "destructive").map((t) => t.name));
  // A confirmed MCP tool list with no write tool on has nothing to write: "reads and writes" saves as plain reads. An HTTP
  // API's request tool is destructive, so it is granted by name, never by the write choice.
  const writes = canWriteGrants(kind, tools);
  return Object.fromEntries(Object.entries(grants).map(([id, g]) => {
    const d = (g.destructive ?? []).filter((n) => live.has(n));
    return [id, { access: g.access === "write" && !writes ? "read" as const : g.access, ...(d.length ? { destructive: d } : {}) }] as const;
  }));
}

export function AddConnection({ prefill, onDone, onCancel, onSignIn }: { prefill: URLSearchParams; onDone: (name: string, signIn: boolean) => void; onCancel: () => void; onSignIn: () => void }) {
  const [agents, setAgents] = useState<AgentChoice[]>([]);
  const [taken, setTaken] = useState<string[]>([]);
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
  const [grants, setGrants] = useState<Grants>({});
  const [note, setNote] = useState<{ ok: boolean; text: string; sample?: string; signin?: boolean } | null>(null);
  // Where the shown tools were tested (kind and address): classes from one address don't carry over to another.
  const [testedAt, setTestedAt] = useState("");
  // What the last successful MCP test was for (address, kind, sign-in and key): a changed credential needs a fresh test.
  const [testedFor, setTestedFor] = useState("");
  const [busy, setBusy] = useState<"" | "test" | "save">("");
  const [problem, setProblem] = useState("");
  // The connection is saved but its grants were not: the form is done, and only a way out remains.
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    Promise.all([agentsApi.read(), connectionsApi.list()]).then(
      ([a, c]) => {
        setAgents(a.roster.map((r) => ({ id: r.id, name: r.name, ...(r.teammate?.job ? { job: r.teammate.job } : {}) })));
        setTaken([...c.tiles, ...c.added].map((t) => t.name));
      },
      (e) => (e instanceof SignInRequired ? onSignIn() : setProblem(message(e))),
    );
  }, []);

  const clash = taken.includes(name);
  const nameError = name && !NAME.test(name) ? "Use 2 to 31 lower-case letters, digits and underscores, starting with a letter." : clash ? "A connection with that name exists." : null;
  const urlOk = /^https?:\/\/[^\s/]+/.test(url.trim()) && url.trim().length <= URL_MAX;
  const headerOk = mode !== "header" || HEADER.test(header.trim() || "Authorization");
  const keyOk = value.length <= SECRET_MAX && clientSecret.length <= SECRET_MAX && clientId.length <= 200;
  const pathOk = kind !== "http" || TEST_PATH.test(testPath.trim());
  // The docs are one field: over the kernel's limit the save is refused (a silently dropped guide is worse than a refusal).
  const docsOk = kind !== "http" || guideOf(purpose, docs).length <= GUIDE_MAX;
  const secretOk = (mode !== "header" || (value.length > 0 && headerOk)) && keyOk;
  const draft = { kind, url: url.trim(), auth: authOf(mode, { header, clientId }), ...(mode === "header" && value ? { value } : {}) };
  // What a test answered for: an answer for a draft that has changed since is dropped, never shown or kept as tools.
  const asked = JSON.stringify([kind, draft.url, draft.auth, value, testPath]);
  const current = useRef(asked);
  current.current = asked;
  const canTest = NAME.test(name) && !clash && urlOk && secretOk && !busy && (kind === "mcp" || pathOk);
  // OAuth saves first, then Connect, and the tools come after: nothing to confirm yet.
  const needsTools = kind === "mcp" && mode !== "oauth";
  const canSave = NAME.test(name) && !clash && urlOk && secretOk && docsOk && !busy && !saved && (kind === "mcp" || pathOk) && (!needsTools || (tools !== null && testedFor === asked && tools.some((t) => t.on))) && (kind === "mcp" || purpose.trim().length > 0);

  const test = () => {
    setBusy("test");
    setNote(null);
    setProblem("");
    const mine = asked;
    addedApi.try({ ...draft, ...(kind === "http" ? { testPath: testPath.trim() } : {}) }).then(
      (r) => {
        if (current.current !== mine) return;
        if (!r.ok) return setNote({ ok: false, text: r.error });
        if (r.signin) return setNote({ ok: true, signin: true, text: "This service asks you to sign in first. Save it, press Connect, and its tools appear for you to confirm." });
        if (kind === "mcp") {
          const found = r.tools ?? [];
          // A re-test of the same address keeps the choices already made on a tool of the same name; a different address
          // starts each tool at its proposed class, so staging's classes never save for production.
          const here = `${kind} ${draft.url}`;
          const keep = testedAt === here;
          // The owner's switches stay only on a tool the server describes as before; a changed one is proposed afresh.
          setTools(found.map((t) => {
            const seen = `${t.proposed}\n${t.description}`;
            const was = keep ? tools?.find((x) => x.name === t.name && x.seen === seen) : undefined;
            return { name: t.name, description: t.description, class: was?.class ?? t.proposed, on: was?.on ?? true, seen };
          }));
          setTestedAt(here);
          setTestedFor(mine);
          setNote({ ok: true, text: found.length ? `It works: ${found.length} tool${found.length === 1 ? "" : "s"} found.` : "It answered, but lists no tools." });
        } else setNote({ ok: true, text: "It answered.", ...(r.sample ? { sample: r.sample } : {}) });
      },
      (e) => (e instanceof SignInRequired ? onSignIn() : current.current === mine && setNote({ ok: false, text: message(e) })),
    ).finally(() => setBusy(""));
  };

  // Saves the connection, then who uses it (its tools exist only once it is saved). A key typed here leaves this page's state
  // as soon as the kernel has it.
  const save = async () => {
    setBusy("save");
    setProblem("");
    const list = kind === "http" ? HTTP_TOOLS : (tools ?? []).map(({ name: n, class: c, on }) => ({ name: n, class: c, on }));
    try {
      await addedApi.save({
        name,
        kind,
        url: draft.url,
        auth: draft.auth,
        tools: list,
        ...(kind === "http" ? { guide: guideOf(purpose, docs), reviewAll, testPath: testPath.trim() } : {}),
        ...(mode === "header" ? { value } : {}),
        ...(mode === "oauth" && clientId.trim() ? { clientId: clientId.trim(), ...(clientSecret ? { clientSecret } : {}) } : {}),
      });
      setValue("");
      setClientSecret("");
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      else setProblem(message(e));
      setBusy("");
      return;
    }
    // The connection is in: a failure here leaves it saved, so the owner is sent on with the grants to set from its page.
    const picked = needsTools || kind === "http" ? cleanGrants(grants, list, kind) : {};
    try {
      await saveGrants(name, picked);
      onDone(name, mode === "oauth");
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      else {
        setProblem(`${name} is saved, but who uses it wasn't: ${message(e)}. Open it in Connections to choose.`);
        setSaved(true);
      }
    } finally {
      setBusy("");
    }
  };

  const why = canSave || busy ? "" : !NAME.test(name) || clash ? "Give it a name first." : !urlOk ? "Add its address first." : !secretOk ? "Add the key or token, or choose another sign-in." : !docsOk ? `The docs are over ${GUIDE_MAX.toLocaleString("en-US")} characters: shorten them.` : needsTools && (tools === null || testedFor !== asked) ? "Test it first so there are tools to choose from." : needsTools && !tools?.some((t) => t.on) ? "Switch on at least one tool." : kind === "http" && !purpose.trim() ? "Say in one line what it's for." : !pathOk ? "Give the path to call, starting with /." : "";
  const destructive = kind === "http" ? [HTTP_TOOLS[1]!.name] : (tools ?? []).filter((t) => t.on && t.class === "destructive").map((t) => t.name);
  return (
    <Page title="Add connection" sub="Connect any MCP server or web API. Agents get its tools on their next job.">
      <div className="lc-form">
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
          <Segmented label="Sign-in" value={mode} onChange={(m) => { setMode(m); setNote(null); setValue(""); setClientSecret(""); }} options={kind === "http" ? [["header", "Key or token"], ["none", "None"]] : [["oauth", "Sign in with the service"], ["header", "Key or token"], ["none", "None"]]} />
          {mode === "oauth" && (
            <Disclosure summary="Bring your own client (only if the service asks for one)">
              <div className="lc-grid">
                <Field label="Client ID">{(id) => <Input id={id} value={clientId} autoComplete="off" spellCheck={false} onChange={(e) => setClientId(e.target.value)} />}</Field>
                <Field label="Client secret" help="Kept in the vault; never shown again.">{(id) => <Input id={id} type="password" value={clientSecret} autoComplete="off" spellCheck={false} maxLength={SECRET_MAX} onChange={(e) => setClientSecret(e.target.value)} />}</Field>
              </div>
            </Disclosure>
          )}
          {mode === "header" && (
            <div className="lc-grid">
              <Field label="Header name" help="Usually Authorization." error={headerOk ? null : "Letters, digits and hyphens, starting with a letter."}>{(id) => <Input id={id} value={header} spellCheck={false} maxLength={64} onChange={(e) => setHeader(e.target.value)} aria-invalid={!headerOk} />}</Field>
              <Field label="Value" help="Include a word like Bearer if the service wants one. Kept in the vault; never shown again.">{(id, d) => <Input id={id} aria-describedby={d} type="password" value={value} autoComplete="off" spellCheck={false} maxLength={SECRET_MAX} onChange={(e) => setValue(e.target.value)} />}</Field>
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
            <Button onClick={test} disabled={!canTest}>{busy === "test" ? "Testing…" : "Test"}</Button>
            {kind === "mcp" && mode === "oauth" && !note && <span className="lc-muted">Sign-in comes after you save, so Test may only confirm the address.</span>}
          </div>
          {note && <Banner tone={note.ok ? "info" : "danger"}>{note.text}</Banner>}
          {note?.sample && <pre className="lc-sample">{note.sample}</pre>}
        </section>

        {kind === "mcp" && tools && (
          <section className="lc-step">
            <h2>Tools</h2>
            <p className="lc-muted">Each tool's proposed treatment comes from what the server says about it. Reads and writes run freely; destructive tools are reviewed first and reach only the agents you name below.</p>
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
          {needsTools || kind === "http" ? (
            <WhoUses agents={agents} grants={grants} onChange={(g) => setGrants(kind === "http" && reviewAll ? Object.fromEntries(Object.entries(g).map(([id, x]) => [id, grants[id] ? x : { ...x, destructive: [HTTP_TOOLS[1]!.name] }])) : g)} destructive={destructive} canWrite={canWriteGrants(kind, tools)} />
          ) : (
            <p className="lc-muted">Its tools appear once you have signed in. Then choose who uses it from its page in Connections.</p>
          )}
        </section>

        <div className="lc-actions">
          <Button variant="primary" onClick={() => void save()} disabled={!canSave}>{busy === "save" ? "Saving…" : "Save"}</Button>
          <Button variant="quiet" onClick={saved ? () => onDone(name, mode === "oauth") : onCancel}>{saved ? "Done" : "Cancel"}</Button>
          {why && <span className="lc-muted">{why}</span>}
        </div>
      </div>
    </Page>
  );
}
