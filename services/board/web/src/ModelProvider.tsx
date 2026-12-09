// Settings → Model provider: the one provider every agent, chat and reviewer runs on, its state, the three models on it (agents and
// chat, reviews and checks, the advisor: one picker each, one Save) and the way to another provider. Saving writes through the kernel's
// model step (the one write path for picks); switching is the kernel's model step too (/setup/model?switch=1): it signs in the
// target, lists what changes and does the switch, so the board holds no switch logic.
import { useEffect, useState } from "react";
import { SignInRequired, admin, api, type Session } from "./api";
import { Group, Page } from "./settings-ui";
import { useModelCatalog } from "./useModelCatalog";
import { Banner, Button, Card, Disclosure, LinkButton, ModelPicker, StatusDot, type StatusTone } from "./ui";
import type { ModelProviderView } from "../../src/settings-provider";
import "./model-provider.css";

const STATE: Record<ModelProviderView["state"], { tone: StatusTone; word: string }> = {
  ready: { tone: "ok", word: "Connected" },
  quota: { tone: "needs", word: "Plan limit reached" },
  auth: { tone: "failed", word: "Sign-in lost" },
  switching: { tone: "busy", word: "Switching" },
};
const ROLES = [
  { key: "default", label: "Agents and chat", help: "Day-to-day work and replies." },
  { key: "checker", label: "Reviews and checks", help: "Reviews and grades finished work." },
  { key: "advisor", label: "Advisor", help: "Asked for the hardest questions." },
] as const;
type Role = (typeof ROLES)[number]["key"];
type Picks = Record<Role, string>;
const picksOf = (v: ModelProviderView | null): Picks => ({ default: v?.picks?.default.model ?? "", checker: v?.picks?.checker.model ?? "", advisor: v?.picks?.advisor.model ?? "" });

export function ModelProviderPage({ session, onSignIn }: { session: Session | null; onSignIn: () => void }) {
  const [v, setV] = useState<ModelProviderView | null>(null);
  const [err, setErr] = useState("");
  const switching = v?.state === "switching";
  const connected = v?.ready !== false;
  useEffect(() => {
    let live = true, t: ReturnType<typeof setTimeout>;
    const load = () => api.modelProvider().then((r) => { if (live) (setV(r), setErr("")); }).catch((e) => { if (e instanceof SignInRequired) onSignIn(); else if (live) setErr((e as Error).message); }).finally(() => { if (live) t = setTimeout(load, switching ? 3000 : 30_000); });
    load();
    return () => { live = false; clearTimeout(t); };
  }, [switching, onSignIn]);

  const owner = Boolean(session?.account?.owner);
  const setup = `${admin.url}/setup/model?switch=1`;
  const s = v ? (!connected ? { tone: "idle" as StatusTone, word: "Not connected" } : STATE[v.state]) : undefined;
  const [catalog, refreshCatalog] = useModelCatalog(v?.provider);
  // What the owner picked and has not saved yet; reset to the saved picks whenever the provider's own read changes them.
  const saved = picksOf(v);
  // Only the roles the owner edited are kept and sent: a role changed elsewhere meanwhile is not rolled back by this Save.
  const [draft, setDraft] = useState<Partial<Picks>>({});
  const picks: Picks = { ...saved, ...draft };
  const edited = ROLES.filter((r) => draft[r.key] !== undefined && draft[r.key] !== saved[r.key]);
  const dirty = edited.length > 0;
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const save = async () => {
    setBusy(true);
    setNote("");
    try {
      setV(await api.setModelPicks(Object.fromEntries(edited.map((r) => [r.key, draft[r.key]!]))));
      setDraft({});
      setNote("Saved.");
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      else setErr((e as Error).message);
    }
    setBusy(false);
  };
  const recommendedFor = (role: Role) => [...new Set([v?.suggested?.[role]?.model, picks[role]].filter((x): x is string => Boolean(x)))];
  const suggestedFor = (role: Role) => {
    const model = v?.suggested?.[role]?.model;
    return model ? [model] : [];
  };
  return (
    <Page title="Model provider" sub="Everything runs on one provider at a time: agents, Aiden's chat, reviewers and graders.">
      {err && <Banner tone="danger">{err}</Banner>}
      {v && !connected && <Banner tone="warn" action={owner && admin.url ? <LinkButton size="sm" variant="primary" href={`${admin.url}/setup/model`}>Connect a model</LinkButton> : undefined}>No model is connected yet. Connect one, then choose the models here.</Banner>}
      {v?.state === "quota" && <Banner tone="warn">Your model usage or credit limit is reached. Model calls are paused; add credit or raise the limit, or wait for it to reset. Parked work resumes by itself.</Banner>}
      {v?.state === "auth" && <Banner tone="danger" action={owner && admin.url ? <LinkButton size="sm" href={`${admin.url}/setup/model?provider=${encodeURIComponent(v.provider)}&again=1`}>Reconnect</LinkButton> : undefined}>The sign-in expired or was revoked. Model calls are paused until you reconnect.</Banner>}
      {v?.switch.state === "failed" && <Banner tone="warn">The last switch to {v.switch.to} didn't finish: {(v.switch.blocked ?? []).join(" ")}</Banner>}
      {v?.embeddings === false && <p className="mp-note">This provider serves no embeddings, so task search is keyword-only.</p>}
      <Group title="Provider">
        <Card>
          {!v ? <p className="muted">Loading…</p> : (
            <>
              <div className="mp-head">
                <span className="mp-prov"><b>{v.label}</b>{s && <StatusDot tone={s.tone}>{s.word}</StatusDot>}</span>
                {v.account && <span className="mp-account">{v.account}</span>}
              </div>
              {switching ? (
                <p className="muted">Switching to {v.switch.to}. New work waits while running work finishes; this page updates by itself.</p>
              ) : !owner ? (
                <p className="muted">Only the owner can switch the provider.</p>
              ) : v.others.length === 0 ? (
                <p className="muted">No other provider is available on this install.</p>
              ) : (
                <Disclosure summary="Change provider">
                  <ul className="mp-list" aria-label="Switch provider">
                    {v.others.map((o) => (
                      <li key={o.id}>
                        <span className="mp-name">{o.label}</span>
                        <LinkButton size="sm" href={`${setup}&provider=${encodeURIComponent(o.id)}`}>Switch to {o.label}</LinkButton>
                      </li>
                    ))}
                  </ul>
                  <p className="mp-note">Running work finishes first. Files, task and chat history, wakes and schedules stay; each agent's conversation starts fresh from its task.</p>
                </Disclosure>
              )}
            </>
          )}
        </Card>
      </Group>
      <Group title="Models">
        <Card>
          {!v ? <p className="muted">Loading…</p> : (
            <form className="mp-form" onSubmit={(e) => (e.preventDefault(), dirty && void save())}>
              {ROLES.map((r) => (
                <div key={r.key} className="ui-field">
                  <span className="ui-field-label">{r.label}</span>
                  <ModelPicker label={r.label} value={picks[r.key]} catalog={catalog} recommended={recommendedFor(r.key)} suggested={suggestedFor(r.key)} accepts={{ tools: true }} disabled={!owner || !connected || switching || busy} onOpen={refreshCatalog} onChange={(m) => (setNote(""), setDraft({ ...draft, [r.key]: m }))} />
                  <span className="ui-field-help">{r.help}</span>
                </div>
              ))}
              <div className="mp-save">
                <Button type="submit" variant="primary" className="press" disabled={!dirty || busy}>{busy ? "Saving…" : "Save changes"}</Button>
                {!owner ? <span className="mp-note">Only the owner changes the models.</span> : note ? <span className="mp-note" role="status">{note}</span> : null}
              </div>
            </form>
          )}
        </Card>
      </Group>
    </Page>
  );
}
