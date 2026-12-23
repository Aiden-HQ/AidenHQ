// Settings › Agents › Model and provider: the one provider every agent, chat and reviewer runs on (each provider with its
// terms, its sign-in state and its Connect), and the model each role runs on for that provider. Choosing the provider and the
// picks are settings: the card keeps a draft, saves once and can Undo. Signing in, reconnecting and the OpenRouter key act at
// once, on this page, not on a Connections tile. Each provider keeps its own picks.
import { useEffect, useRef, useState } from "react";
import { useQuery } from "./cache";
import { QUERIES } from "./queries";
import { HttpStatusError } from "./kernel";
import { hashQuery, replaceHash, useHash } from "./route";
import { connectionsApi } from "./kernel-connections";
import { providerApi, providerName, type ProviderTile } from "./kernel-provider";
import { SettingsCard, History, pick } from "./SettingsForm";
import { Group, Page, type SettingsHook } from "./settings-ui";
import { Banner, Button, Input, ModelPicker, StatusDot, Tag, type StatusTone } from "./ui";
import { useModelCatalog } from "./useModelCatalog";
import "./model-provider.css";
import { errText } from "./util";

type Pick = { model?: string };
type Picks = Record<string, Partial<Record<string, Pick>>>;

const TONE: Record<string, StatusTone> = { connected: "ok", needs_reconnect: "needs", problem: "failed", not_connected: "idle", needs_setup: "idle", disabled: "idle" };
/** What each provider asks for, said on its row until one has worked. */
const NEEDS: Record<string, string> = {
  openrouter: "Needs an API key; you pay for what you use.",
  chatgpt: "Sign in with your ChatGPT plan.",
  claude: "Sign in with your Claude plan.",
};
const ROLES = [
  ["default", "Agents", "Day-to-day work."],
  ["chat", "Aiden's chat", "Replies in chat."],
  ["checker", "Reviews and checks", "Reviews and grades finished work."],
  ["advisor", "Advisor", "Asked for the hardest questions."],
  ["vision", "Vision", "Reads screenshots for UI reviews."],
] as const;

/** What the sign-in of one provider is doing right now, beside its row. */
type Flow = { id: string } & ({ kind: "paste"; url: string } | { kind: "device"; code: string; verifyUrl: string; expiresAt?: number } | { kind: "key" });

function ProviderChoice({ value, saved, set, tiles, owner, refresh, back, fresh }: { /** No provider has ever worked: each row says what it needs, and nothing reads as chosen. */ fresh: boolean; value: string; /** The provider the workspace runs on now: an unsaved pick never frees another for Disconnect. */ saved: string; /** The owner came here from a message waiting for a model. */ back: boolean; set: (v: unknown) => void; tiles: ProviderTile[]; owner: boolean; refresh: () => unknown }) {
  const [flow, setFlow] = useState<Flow | null>(null);
  const [text, setText] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const fail = (e: unknown) => (setNote(errText(e)));
  const run = async (f: () => Promise<unknown>) => {
    setBusy(true);
    setNote("");
    try {
      await f();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  const start = (t: ProviderTile) =>
    run(async () => {
      if (t.id === "openrouter") return setFlow({ id: t.id, kind: "key" });
      const s = await connectionsApi.connect(t.id, { returnTo: "/#/settings/model" });
      if ("device" in s) setFlow({ id: t.id, kind: "device", code: s.device.code, verifyUrl: s.device.verifyUrl, expiresAt: s.device.expiresAt });
      else if ("url" in s && s.paste) setFlow({ id: t.id, kind: "paste", url: s.url });
      else if ("url" in s) location.assign(s.url);
    });
  const finish = (t: ProviderTile, code?: string) =>
    run(async () => {
      const r = await connectionsApi.test(t.id, code);
      if (r.state === "connected" || r.status === "connected") (setFlow(null), setText(""), await refresh());
      else setNote(r.problem ?? "Not signed in yet.");
    });
  const saveKey = (t: ProviderTile) => run(async () => { await providerApi.saveKey(t.id, text.trim()); setText(""); setFlow(null); await refresh(); });

  // A device login finishes on the provider's side: check it every few seconds while its code is shown.
  const device = flow?.kind === "device" ? flow : null;
  const deviceTile = tiles.find((t) => t.id === device?.id);
  // The poll belongs to this code, not to each refresh of the page's callbacks: they are read through refs so a connection event
  // never restarts it or lets a second poll run beside one still out.
  const refreshNow = useRef(refresh);
  refreshNow.current = refresh;
  const polling = useRef(false);
  const code = device?.code;
  const expiresAt = device?.expiresAt;
  const tileId = deviceTile?.id;
  useEffect(() => {
    if (!code || !tileId) return;
    // A poll still out when this sign-in is replaced or cancelled never touches the newer one.
    let live = true;
    const t = setInterval(() => {
      if (polling.current || !live) return;
      // The code is dead past its expiry: say so instead of showing it and asking the kernel every few seconds.
      if (expiresAt !== undefined && Date.now() > expiresAt) return (clearInterval(t), setFlow(null), setNote("The code expired before it was approved. Start again for a new one."));
      polling.current = true;
      connectionsApi.test(tileId).then(
        (r) => live && (r.state === "connected" || r.status === "connected") && (setFlow(null), void refreshNow.current()),
        // The kernel refused the sign-in (it expired, or OpenAI turned it down): that ends it, with the reason. A dropped request or a proxy's 5xx is tried again.
        (e: unknown) => {
          if (live && e instanceof HttpStatusError && e.status >= 400 && e.status < 500) (clearInterval(t), setFlow(null), setNote(e.message));
        },
      ).finally(() => (polling.current = false));
    }, 3_000);
    return () => (live = false, clearInterval(t));
  }, [code, tileId, expiresAt]);

  // With nothing connected the banner holds the page's one primary Connect (the first provider's); the rows' are secondary.
  const none = !tiles.some((t) => t.view.state === "connected");
  const first = tiles[0];
  return (
    <>
    {none && (
      <Banner tone={fresh && first && owner ? "info" : "warn"} action={first && owner && !fresh ? <Button size="sm" variant="primary" disabled={busy || !!flow} onClick={() => void start(first)}>{first.view.action?.label ?? "Connect"}</Button> : undefined}>
        {!first ? <>No model provider is available on this server yet. <a href="#/connections">Add a provider key in Connections</a>.</> : !owner ? "No model is connected yet. Ask the owner to connect one." : back ? "Connect a model and you go back to your message, ready to send." : "No model is connected yet. Connect one to start."}
      </Banner>
    )}
    <ul className="mp-providers" aria-label="Model provider">
      {tiles.map((t) => {
        const connected = t.view.state === "connected";
        const mine = flow?.id === t.id ? flow : null;
        return (
          <li key={t.id} className={`mp-provider${value === t.id && !fresh ? " on" : ""}`}>
            <div className="mp-provider-main">
              <span className="mp-name">{t.label}</span>
              <StatusDot tone={TONE[t.view.state] ?? "idle"}>{t.view.label}</StatusDot>
              {t.account && <span className="mp-account">{t.account}</span>}
              {fresh && NEEDS[t.id] && <span className="mp-terms">{NEEDS[t.id]}</span>}
              <span className="mp-terms">{t.terms}</span>
              {t.id === "openrouter" && <span className="mp-terms">An account not set to "ZDR only" may still allow providers that keep prompts to investigate abuse. <a href="https://openrouter.ai/settings/privacy" target="_blank" rel="noreferrer noopener">OpenRouter privacy settings</a></span>}
              {t.view.why && !connected && <span className="mp-why">{t.view.why}</span>}
            </div>
            <div className="mp-provider-act">
              {value === t.id && !fresh ? <Tag tone="ok">In use</Tag> : connected && <Button size="sm" disabled={!owner} onClick={() => set(t.id)} aria-label={`Use ${t.label}`}>Use {t.label}</Button>}
              {!connected && owner && !mine && <Button size="sm" variant={fresh ? (t.id === "openrouter" && !flow ? "primary" : undefined) : none ? undefined : "primary"} disabled={busy} onClick={() => void start(t)}>{t.view.action?.label ?? "Connect"}</Button>}
              {connected && owner && t.view.action?.kind === "reconnect" && !mine && <Button size="sm" variant="quiet" disabled={busy} onClick={() => void start(t)}>{t.view.action.label}</Button>}
              {connected && owner && t.id !== "openrouter" && saved !== t.id && <Button size="sm" variant="quiet" disabled={busy} onClick={() => void run(async () => { await connectionsApi.disconnect(t.id); await refresh(); })}>Disconnect</Button>}
              {connected && owner && t.id === "openrouter" && !mine && <Button size="sm" variant="quiet" onClick={() => setFlow({ id: t.id, kind: "key" })}>Change key</Button>}
            </div>
            {mine?.kind === "key" && (
              <form className="mp-flow" onSubmit={(e) => (e.preventDefault(), text.trim() && void saveKey(t))}>
                <Input type="password" autoComplete="off" aria-label="OpenRouter key" placeholder="sk-or-…" value={text} onChange={(e) => setText(e.target.value)} />
                <Button type="submit" variant="primary" disabled={busy || !text.trim()}>Save key</Button>
                <Button variant="quiet" onClick={() => (setFlow(null), setText(""))}>Cancel</Button>
              </form>
            )}
            {mine?.kind === "paste" && (
              <form className="mp-flow" onSubmit={(e) => (e.preventDefault(), text.trim() && void finish(t, text.trim()))}>
                <a className="btn" href={mine.url} target="_blank" rel="noreferrer">Open sign-in</a>
                <Input autoComplete="off" aria-label="Code from the sign-in page" placeholder="Paste the code it shows" value={text} onChange={(e) => setText(e.target.value)} />
                <Button type="submit" variant="primary" disabled={busy || !text.trim()}>Finish</Button>
                <Button variant="quiet" onClick={() => (setFlow(null), setText(""))}>Cancel</Button>
              </form>
            )}
            {mine?.kind === "device" && (
              <div className="mp-flow">
                <span>Enter <code className="mp-code">{mine.code}</code> at</span>
                <a href={mine.verifyUrl} target="_blank" rel="noreferrer">{new URL(mine.verifyUrl).host}</a>
                <Button variant="quiet" onClick={() => setFlow(null)}>Cancel</Button>
              </div>
            )}
          </li>
        );
      })}
      {note && <li className="mp-note" role="alert">{note}</li>}
    </ul>
    </>
  );
}

/** The role picks of the active provider: one `{ model, effort }` pick per role, empty meaning the provider's own default. */
function PicksControl({ value, set, provider, suggestions }: { value: unknown; set: (v: unknown) => void; provider: string; suggestions: string[] }) {
  const all: Picks = value && typeof value === "object" && !Array.isArray(value) ? (value as Picks) : {}; // as: the picks setting, checked by its schema
  const mine = all[provider] ?? {};
  const write = (role: string, model: string) => {
    const next: Partial<Record<string, Pick>> = { ...mine };
    if (model.trim()) next[role] = { ...mine[role], model };
    else delete next[role];
    // Every other provider's picks ride along untouched.
    const out = { ...all, [provider]: next };
    if (!Object.keys(next).length) delete out[provider];
    set(out);
  };
  const [catalog, refresh] = useModelCatalog(provider);
  return (
    <div className="mp-picks">
      {ROLES.map(([role, label, help]) => (
        <div key={role} className="ui-field">
          <span className="ui-field-label">{label}</span>
          <ModelPicker label={`${label} model`} value={mine[role]?.model ?? ""} onChange={(m) => write(role, m)} catalog={catalog} recommended={suggestions} none="The provider's default" onOpen={refresh} />
          <span className="ui-field-help">{help}</span>
        </div>
      ))}
    </div>
  );
}

export function ModelProviderPage({ owner, models, settings: { data, error, reload } }: { owner: boolean; /** Model ids worth offering (the agents' own). */ models: string[]; settings: SettingsHook }) {
  // The Connections door's read: the providers' tiles and which one is active.
  const connsQ = useQuery(QUERIES.connections);
  const conns = connsQ.data ?? null;
  const cerr = connsQ.error;
  const readConns = connsQ.reload;

  const rows = data?.rows ?? [];
  const provider = pick(rows, ["model_provider"]);
  const picks = pick(rows, ["model_picks"]);
  const speech = pick(rows, ["speech", "voice"]);
  const active = String(provider[0]?.value ?? conns?.model.active ?? "openrouter");
  const tiles = conns?.model.providers ?? [];
  // `?then=<page>`: a chat sent the owner here to connect a model; once the one in use answers, they go back to it.
  const then = hashQuery(useHash("settings/model")).get("then");
  const fresh = conns?.model.worked === false;
  const ready = conns?.model.providers.some((t) => t.id === conns.model.active && t.view.state === "connected") === true;
  useEffect(() => void (then && ready && replaceHash(`#/${then}`)), [then, ready]);
  return (
    <Page title="Model and provider" sub="Everything runs on one provider at a time: agents, Aiden's chat, reviewers and graders.">
      {(error || cerr) && <Banner tone="danger">Couldn't load this page: {error || cerr}.</Banner>}
      <Group title="Provider">
        {data && conns ? (
          <SettingsCard
            rows={provider}
            reload={() => Promise.all([reload(), readConns()])}
           
            opts={{ model_provider: { wide: true, sub: "Only a connected provider can run the agents.", control: (v, set) => <ProviderChoice value={String(v ?? active)} saved={active} set={set} tiles={tiles} owner={owner} back={!!then} fresh={fresh} refresh={() => Promise.all([reload(), readConns()])} /> } }}
          />
        ) : <p className="muted">Loading…</p>}
      </Group>
      {/* Picks are for a provider that can run: none listed, none to pick for. */}
      {(conns ? tiles.length > 0 && !fresh : !!cerr) && <Group title={`Models on ${providerName(active, tiles)}`}>
        {data ? (
          <SettingsCard
            rows={picks}
            reload={reload}
           
            opts={{ model_picks: { wide: true, sub: "Each provider keeps its own picks.", control: (v, set) => <PicksControl value={v} set={set} provider={active} suggestions={models} /> } }}
          />
        ) : <p className="muted">Loading…</p>}
      </Group>}
      <Group title="Speech and voice">
        {data ? (
          <SettingsCard
            rows={speech}
            reload={reload}
            opts={{ speech: { sub: "Where dictation and Listen run. OpenRouter keeps nothing. On this server: dictation only, so audio never leaves it; reading aloud isn't available there yet.", labels: { openrouter: "OpenRouter", server: "On this server" } },
              voice: { wide: true, sub: "Reads replies aloud and speaks in calls, through OpenRouter, where nothing is kept. Inworld answers quickest in a call. An hour of speech costs about $0.75 with Inworld, $2 with ElevenLabs, $0.65 with Voxtral and $0.05 with Kokoro, which takes seconds longer to start.", labels: { inworld: "Inworld", elevenlabs: "ElevenLabs", voxtral: "Voxtral", kokoro: "Kokoro" } } }}
          />
        ) : <p className="muted">Loading…</p>}
      </Group>
      {data && <History rows={[...provider, ...picks, ...speech]} revisions={data.revisions} reload={reload} />}
    </Page>
  );
}
