// Connections > Add a custom connection (#/connections/add), step 1 of 2: what it is and how it signs in, then "Save and sign
// in". Step 2 (ConfirmConnection.tsx) confirms what agents may do. Aiden's chat link opens this prefilled (name, kind, url,
// header, guide); a secret never rides in a link, and one typed here goes to the kernel in a request body, then leaves this
// page's state. `?edit=<name>` changes the address or sign-in of one not finished yet. Docs: docs/design/connections-simple.md.
import { useEffect, useState } from "react";
import { HttpStatusError, type C, type In } from "./kernel";
import { connectionsApi } from "./kernel-connections";
import { addedApi, type AddedTile } from "./kernel-added";
import { nameFromUrl, saveAndSignIn, slugOf, type Started } from "./add-connection";
import { Banner, Button, Disclosure, Field, Input, Segmented } from "./ui";
import { Page } from "./settings-ui";
import "./listed-connections.css";
import { errText } from "./util";

const NAME = /^[a-z][a-z0-9_]{1,30}$/;
/** The kernel's own limits (core/src/board/contract.ts): a draft past one is held back here, never cut. */
const HEADER = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;
const TEST_PATH = /^\/\S{0,500}$/;
const URL_MAX = 500;
const SECRET_MAX = 4096;
type Kind = "mcp" | "http";
type Mode = "oauth" | "header" | "none";
type DraftAuth = In<typeof C.AddedTry>["auth"];
const message = (e: unknown) => (e instanceof HttpStatusError ? e.body.why : errText(e));

/** The kernel's guide limit (listed-connections.ts parseDef): longer docs are refused, never dropped. */
export const GUIDE_MAX = 20_000;

export function Steps({ at }: { at: 1 | 2 }) {
  return (
    <ol className="lc-steps" aria-label="Steps">
      <li aria-current={at === 1 ? "step" : undefined}>1. Save and sign in</li>
      <li aria-current={at === 2 ? "step" : undefined}>2. Confirm what agents can do</li>
    </ol>
  );
}

export function AddConnection({ prefill, editing, onSaved, onCancel }: { prefill: URLSearchParams; editing?: AddedTile; onSaved: (s: Started) => void; onCancel: () => void }) {
  const def = editing?.def;
  const linked = (prefill.get("name") ?? "").toLowerCase();
  const [taken, setTaken] = useState<string[]>([]);
  // The name follows the address until the owner types one.
  const [typed, setTyped] = useState<string | null>(def?.label || (linked ? linked[0]!.toUpperCase() + linked.slice(1).replace(/_/g, " ") : null));
  // A link's name is the id until the owner types their own: a clash must be theirs to fix.
  const [renamed, setRenamed] = useState(false);
  const [kind, setKind] = useState<Kind>(def?.kind ?? (prefill.get("kind") === "http" ? "http" : "mcp"));
  const [url, setUrl] = useState(def?.url ?? prefill.get("url") ?? "");
  // A web API signs in with a key header or nothing (the kernel refuses OAuth for it): its default follows the kind it starts as.
  const [mode, setMode] = useState<Mode>(def?.auth.mode ?? (prefill.get("header") ? "header" : prefill.get("kind") === "http" ? "none" : "oauth"));
  const [header, setHeader] = useState(def?.auth.mode === "header" ? def.auth.header : (prefill.get("header") ?? "Authorization"));
  const [value, setValue] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [testPath, setTestPath] = useState(def?.testPath ?? "");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");

  useEffect(() => {
    connectionsApi.list().then((c) => setTaken([...c.tiles, ...c.added].map((t) => t.name)), (e) => setProblem(message(e)));
  }, []);

  const label = (typed ?? nameFromUrl(url)).trim();
  const name = editing?.name ?? (!renamed && NAME.test(linked) ? linked : slugOf(label));
  const clash = !editing && taken.includes(name);
  const nameError = clash ? "You already have a connection with this name. Give this one another." : label && !NAME.test(name) ? "Use at least two letters or digits, starting with a letter." : null;
  const urlOk = /^https?:\/\/[^\s/]+/.test(url.trim()) && url.trim().length <= URL_MAX;
  const headerOk = mode !== "header" || HEADER.test(header.trim() || "Authorization");
  const keyOk = value.length <= SECRET_MAX && clientSecret.length <= SECRET_MAX && clientId.length <= 200;
  const secretOk = (mode !== "header" || (value.length > 0 && headerOk)) && keyOk;
  const pathOk = kind !== "http" || TEST_PATH.test(testPath.trim());
  const why = !label ? "Give it a name." : nameError ? "Change the name." : !urlOk ? "Add its address." : !secretOk ? "Add the key or token, or choose another sign-in." : !pathOk ? "Give a path to call, starting with /." : "";

  const auth = (): DraftAuth =>
    mode === "header" ? { mode, header: header.trim() || "Authorization" }
    : mode === "oauth" ? { mode, ...(clientId.trim() || (def?.auth.mode === "oauth" && def.auth.client) ? { client: true } : {}) }
    : { mode };

  // One press: a key or open server is tried first (a service sign-in can only be tried after it), then saved, and the key
  // typed here leaves this page as soon as the kernel has it.
  const submit = async () => {
    setBusy(true);
    setProblem("");
    const draft = { kind, url: url.trim(), auth: auth(), ...(mode === "header" ? { value } : {}), ...(kind === "http" ? { testPath: testPath.trim() } : {}) };
    const guide = def?.guide ?? prefill.get("guide") ?? "";
    const { saved, started } = saveAndSignIn(
      {
        ...draft,
        name,
        label: label.slice(0, 60),
        tools: [],
        ...(guide ? { guide } : {}),
        ...(def?.reviewAll ? { reviewAll: true } : {}),
        ...(mode === "oauth" && clientId.trim() ? { clientId: clientId.trim(), ...(clientSecret ? { clientSecret } : {}) } : {}),
        ...(def ? { revision: def.revision } : {}),
      },
      mode === "oauth" ? undefined : async () => {
        const r = await addedApi.try(draft);
        if (!r.ok) throw new Error(`It didn't work: ${r.error.replace(/[.\s]*$/, "")}. Check the address${mode === "header" ? " and the key" : ""}, then try again.`);
      },
    );
    try {
      await saved;
    } catch (e) {
      setProblem(message(e));
      setBusy(false);
      return;
    }
    setValue("");
    setClientSecret("");
    onSaved(started);
  };

  return (
    <Page title={editing ? `Change ${editing.title}` : "Add a custom connection"} sub="Any service with an MCP server or a web API.">
      <form className="lc-form" onSubmit={(e) => (e.preventDefault(), !why && !busy && void submit())}>
        <Steps at={1} />
        {problem && <Banner tone="danger">{problem}</Banner>}
        <section className="lc-step">
          <div className="ui-field">
            <span className="ui-field-label">Kind</span>
            <Segmented label="Kind of connection" value={kind} onChange={(k) => { setKind(k); if (k === "http" && mode === "oauth") setMode("none"); }} options={[["mcp", "MCP server"], ["http", "Web API"]]} />
          </div>
          <Field label="Address" help={kind === "mcp" ? "The https address of the service's MCP server." : "Calls stay on this address and its path: nothing else is reachable."}>
            {(id, d) => <Input id={id} aria-describedby={d} type="url" value={url} placeholder={kind === "mcp" ? "https://mcp.example.com/mcp" : "https://api.example.com/v1"} spellCheck={false} onChange={(e) => setUrl(e.target.value)} />}
          </Field>
          <Field label="Name" help="Filled in from the address. Change it if you like." error={nameError}>
            {(id, d) => <Input id={id} aria-describedby={d} value={typed ?? nameFromUrl(url)} maxLength={60} disabled={Boolean(editing)} onChange={(e) => (setTyped(e.target.value), setRenamed(true))} aria-invalid={Boolean(nameError)} />}
          </Field>
          <div className="ui-field">
            <span className="ui-field-label">How it signs in</span>
            <Segmented label="How it signs in" value={mode} onChange={(m) => { setMode(m); setValue(""); setClientSecret(""); }} options={kind === "http" ? [["header", "Key or token"], ["none", "None"]] : [["oauth", "Service sign-in"], ["header", "Key or token"], ["none", "None"]]} />
          </div>
          {mode === "oauth" && (
            <Disclosure summary="Use your own sign-in app">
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
          {kind === "http" && (
            <Field label="A path to call" help="A harmless read, such as /me or /status, to check that it answers.">
              {(id, d) => <Input id={id} aria-describedby={d} value={testPath} placeholder="/me" spellCheck={false} onChange={(e) => setTestPath(e.target.value)} />}
            </Field>
          )}
        </section>
        <div className="lc-actions">
          <Button variant="primary" type="submit" disabled={Boolean(why) || busy}>{busy ? "Saving…" : mode === "oauth" ? "Save and sign in" : "Save and continue"}</Button>
          <Button variant="quiet" onClick={onCancel}>Cancel</Button>
          {why && !busy && <span className="lc-muted">{why}</span>}
        </div>
      </form>
    </Page>
  );
}
