// Settings → Model provider: the one provider every agent, chat and reviewer runs on, its state and models, and the way to another.
// Switching is the kernel's model step (/setup/model?switch=1): it signs in the target, lists what changes and does the switch.
import { useEffect, useState } from "react";
import { SignInRequired, admin, api, type Session } from "./api";
import { Group, Page } from "./settings-ui";
import { Banner, Card, Facts, LinkButton, StatusDot, type StatusTone } from "./ui";
import type { ModelProviderView } from "../../src/settings-provider";
import "./model-provider.css";

const STATE: Record<ModelProviderView["state"], { tone: StatusTone; word: string }> = {
  ready: { tone: "ok", word: "Connected" },
  quota: { tone: "needs", word: "Plan limit reached" },
  auth: { tone: "failed", word: "Sign-in lost" },
  switching: { tone: "busy", word: "Switching" },
};
const pick = (p?: { model: string; effort: string }) => (p ? <span className="mp-model">{p.model}{p.effort ? <em> · {p.effort}</em> : null}</span> : "—");

export function ModelProviderPage({ session, onSignIn }: { session: Session | null; onSignIn: () => void }) {
  const [v, setV] = useState<ModelProviderView | null>(null);
  const [err, setErr] = useState("");
  const switching = v?.state === "switching";
  useEffect(() => {
    let live = true, t: ReturnType<typeof setTimeout>;
    const load = () => api.modelProvider().then((r) => { if (live) (setV(r), setErr("")); }).catch((e) => { if (e instanceof SignInRequired) onSignIn(); else if (live) setErr((e as Error).message); }).finally(() => { if (live) t = setTimeout(load, switching ? 3000 : 30_000); });
    load();
    return () => { live = false; clearTimeout(t); };
  }, [switching, onSignIn]);

  const owner = Boolean(session?.account?.owner);
  const setup = `${admin.url}/setup/model?switch=1`;
  const s = v ? STATE[v.state] : undefined;
  return (
    <Page title="Model provider" sub="Everything runs on one provider at a time: agents, Aiden's chat, reviewers and graders.">
      {err && <Banner tone="danger">{err}</Banner>}
      {v?.state === "quota" && <Banner tone="warn">Your plan's usage limit is reached. Model calls are paused and parked work resumes by itself once it resets.</Banner>}
      {v?.state === "auth" && <Banner tone="danger" action={owner && admin.url ? <LinkButton size="sm" href={`${admin.url}/setup/model?provider=${encodeURIComponent(v.provider)}&again=1`}>Reconnect</LinkButton> : undefined}>The sign-in expired or was revoked. Model calls are paused until you reconnect.</Banner>}
      {v?.switch.state === "failed" && <Banner tone="warn">The last switch to {v.switch.to} didn't finish: {(v.switch.blocked ?? []).join(" ")}</Banner>}
      <Group title="Active provider">
        <Card>
          {!v ? <p className="muted">Loading…</p> : (
            <Facts items={[
              ["Provider", <span className="mp-prov"><b>{v.label}</b>{s && <StatusDot tone={s.tone}>{s.word}</StatusDot>}</span>],
              v.account ? ["Account", <span className="mp-model">{v.account}</span>] : null,
              ["Agents and chat", pick(v.picks?.default)],
              ["Reviews and grading", pick(v.picks?.checker)],
              ["Advisor", pick(v.picks?.advisor)],
            ]} />
          )}
        </Card>
      </Group>
      <Group title="Switch provider" hint="Running work finishes first. Files, task and chat history, wakes and schedules stay; each agent's conversation starts fresh from its task. Saved review recipes the new provider can't run are swapped for its default, and the dialog lists each.">
        <Card>
          {!v ? <p className="muted">Loading…</p> : switching ? (
            <p className="muted">Switching to {v.switch.to}. New work waits while running work finishes; this page updates by itself.</p>
          ) : !owner ? (
            <p className="muted">Only the owner can switch the provider.</p>
          ) : v.others.length === 0 ? (
            <p className="muted">No other provider is available on this install.</p>
          ) : (
            <ul className="mp-list">
              {v.others.map((o) => (
                <li key={o.id}>
                  <span className="mp-name">{o.label}</span>
                  <LinkButton size="sm" href={`${setup}&provider=${encodeURIComponent(o.id)}`}>Switch to {o.label}</LinkButton>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </Group>
    </Page>
  );
}
