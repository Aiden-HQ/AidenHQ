// First run: the page `/setup?token=` opens. Four screens, one primary action each: your account, your authenticator, the model key,
// then "Say hello to Aiden". It talks only to /v1/firstrun/*, which the one-time token protects; a reload resumes at the first
// unfinished step (the password is asked again, since it is never kept past this page). The step the owner reached past the
// authenticator is kept for this tab, so a reload after scanning resumes at the model key, not at the QR code.
import { useEffect, useState, type FormEvent } from "react";
import type { Input as RouteInput, Output } from "./kernel";
import { QrCode } from "./qr";
import { Banner, Button, Field, Input, Stepper } from "./ui";

// The only thing kept across a reload: that this tab got past the authenticator (never the password or the code), under a key of its own link.
const reachedKey = (token: string) => `aidenhq.setup.model-key.${token.slice(0, 16)}`;
// Best effort: a browser that blocks storage resumes at the server's step, and never blocks the page.
const store = {
  reached: (token: string) => { try { return sessionStorage.getItem(reachedKey(token)) === "1"; } catch { return false; } },
  mark: (token: string) => { try { sessionStorage.setItem(reachedKey(token), "1"); } catch { /* resumes at the server's step */ } },
  clear: (token: string) => { try { sessionStorage.removeItem(reachedKey(token)); } catch { /* nothing kept */ } },
};

const STEPS = ["Your account", "Your authenticator", "A model key", "Say hello"];
type Step = 0 | 1 | 2;
type Answer = { ok: boolean; status: number; body: Record<string, unknown> };

// First run reads its own statuses (a wrong password is 401 here, not a signed-out session), so it posts outside `api`, by the
// contract's key and input all the same.
type StepKey = "POST /v1/firstrun/account" | "POST /v1/firstrun/totp" | "POST /v1/firstrun/finish";
async function post<K extends StepKey>(key: K, body: RouteInput<K>): Promise<Answer> {
  const res = await fetch(key.slice("POST ".length), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const parsed: unknown = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body: typeof parsed === "object" && parsed !== null ? Object.fromEntries(Object.entries(parsed)) : {} };
}
const why = (a: Answer) => (a.status === 410 ? "This setup link was already used or has expired. Ask for a new one." : typeof a.body.why === "string" ? a.body.why : "Something went wrong. Try again.");

// The secret in the otpauth URI, as a person types it: groups of four.
const setupKey = (uri: string) => (new URL(uri).searchParams.get("secret") ?? "").replace(/(.{4})/g, "$1 ").trim();

/** "Can't scan?": someone setting up on their phone cannot scan their own screen, so the key is one tap away, with a copy button. */
function SetupKey({ uri }: { uri: string }) {
  const [shown, setShown] = useState(false);
  const [copied, setCopied] = useState(false);
  const key = setupKey(uri);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(key.replaceAll(" ", ""));
      setCopied(true);
    } catch {
      // ignore: no clipboard here; the key is on screen to select by hand
      setShown(true);
    }
  };
  return shown ? (
    <div className="firstrun-key">
      <code aria-label="Setup key">{key.split(" ").map((g, i) => <span key={`${i}-${g}`}>{g}</span>)}</code>
      <Button size="sm" onClick={() => void copy()}>{copied ? "Copied" : "Copy setup key"}</Button>
    </div>
  ) : (
    <Button variant="quiet" size="sm" onClick={() => setShown(true)}>Can't scan? Show the setup key</Button>
  );
}

export function FirstRun({ token }: { token: string }) {
  const [step, setStep] = useState<Step | "loading" | "gone" | "unreachable">("loading");
  // Bumped by Retry: the state is read again for a link that was never wrong.
  const [attempt, setAttempt] = useState(0);
  const [email, setEmail] = useState("");
  const [bound, setBound] = useState(false);
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [uri, setUri] = useState("");
  const [code, setCode] = useState("");
  // Whether the finish step already has this session's password and a code the owner typed on the authenticator step.
  const [haveCode, setHaveCode] = useState(false);
  const [havePassword, setHavePassword] = useState(false);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    // Another tab submitting a step answers 409 for a moment: the state is asked again, up to a few times.
    const ask = (tries: number): Promise<void> =>
      fetch(`/v1/firstrun/state?token=${encodeURIComponent(token)}`)
        .then(async (r) => {
          const body: Partial<Output<"GET /v1/firstrun/state">> = await r.json().catch(() => ({}));
          return { ok: r.ok, status: r.status, body };
        })
        .then(async ({ ok, status, body }) => {
          if (status === 409 && tries > 0) {
            await new Promise((r) => setTimeout(r, 1_000));
            return ask(tries - 1);
          }
          // The kernel answers a used, expired or unknown link 410: anything else is a failed read, and the link may be fine.
          if (status === 410) return setStep("gone");
          if (!ok) return setStep("unreachable");
          if (body.email) {
            setEmail(body.email);
            setBound(true);
          }
          // The name given at install starts the field; the owner can change it.
          if (body.name) setName(body.name);
          setStep(body.step === "account" ? 0 : store.reached(token) ? 2 : 1);
        });
    void ask(5).catch(() => setStep("unreachable"));
  }, [token, attempt]);

  const run = (f: () => Promise<void>) => async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await f();
    } catch {
      setError("Couldn't reach the server. Check your connection and try again: what you entered is kept.");
    } finally {
      setBusy(false);
    }
  };

  const account = run(async () => {
    const a = await post("POST /v1/firstrun/account", { token, email, name, password });
    if (!a.ok) return setError(why(a));
    setHavePassword(true);
    await authenticator();
  });
  // The authenticator's secret is made by the server; asking again replaces an earlier one, and only the latest verifies.
  async function authenticator() {
    const t = await post("POST /v1/firstrun/totp", { token, password });
    if (!t.ok) return setError(why(t));
    if (t.body.enrolled === true) return setStep(2);
    setUri(String(t.body.uri ?? ""));
    setStep(1);
  }
  const scanned = run(async () => {
    if (!uri) return authenticator();
    if (!/^\d{6}$/.test(code)) return setError("Enter the 6 digits your authenticator shows.");
    setHaveCode(true);
    store.mark(token);
    setStep(2);
  });
  const finish = run(async () => {
    const f = await post("POST /v1/firstrun/finish", { token, password, totp_code: code, ...(key ? { openrouter_key: key } : {}) });
    if (!f.ok) {
      // A wrong code or password sends the owner back to the step that asked for it; the link stays valid.
      if (f.status === 401) {
        setCode("");
        setHaveCode(false);
      }
      return setError(f.status === 401 ? "That code or password was not right. Try the next code from your app." : why(f));
    }
    store.clear(token);
    location.assign("/#/");
  });

  if (step === "loading") return <main className="auth-screen" aria-busy="true" />;
  if (step === "unreachable")
    return (
      <main className="auth-screen">
        <img src="/icon.png" alt="" />
        <h1>Couldn't check this setup link</h1>
        <p className="muted">The server didn't answer. Your link may still be valid.</p>
        <Button variant="primary" onClick={() => (setStep("loading"), setAttempt((n) => n + 1))}>Try again</Button>
      </main>
    );
  if (step === "gone")
    return (
      <main className="auth-screen">
        <img src="/icon.png" alt="" />
        <h1>This setup link is no longer valid</h1>
        <p className="muted">It was used already or has expired. On the server, ask for a new one with <code>aidenhq setup-link</code> (run it inside the kernel container).</p>
      </main>
    );
  const at = step;
  return (
    <main className="auth-screen firstrun">
      <img src="/icon.png" alt="" />
      <h1>Set up AidenHQ</h1>
      <Stepper steps={STEPS} current={at} />
      {error && <Banner tone="danger">{error}</Banner>}
      {at === 0 && (
        <form className="firstrun-form" onSubmit={account}>
          <Field label="Email" help={bound ? "This link is for this address." : undefined}>
            {(id, d) => <Input id={id} aria-describedby={d} type="email" autoComplete="username" required value={email} readOnly={bound} onChange={(e) => setEmail(e.target.value)} />}
          </Field>
          <Field label="Your name">{(id) => <Input id={id} autoComplete="name" required value={name} onChange={(e) => setName(e.target.value)} />}</Field>
          <Field label="Password" help="At least 12 characters.">
            {(id, d) => <Input id={id} aria-describedby={d} type="password" autoComplete="new-password" required minLength={12} value={password} onChange={(e) => setPassword(e.target.value)} />}
          </Field>
          <Button type="submit" variant="primary" disabled={busy}>Continue</Button>
        </form>
      )}
      {at === 1 && (
        <form className="firstrun-form" onSubmit={scanned}>
          {!uri ? (
            <>
              <p className="muted">Enter your password to show your authenticator again.</p>
              <Field label="Password">{(id) => <Input id={id} type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />}</Field>
            </>
          ) : (
            <>
              <p className="muted">Scan this with an authenticator app (1Password, Google Authenticator, Authy), then enter the 6 digits it shows.</p>
              <QrCode text={uri} label="QR code for your authenticator app" className="firstrun-qr" />
              <SetupKey uri={uri} />
              <Field label="6-digit code">{(id) => <Input id={id} inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" required value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} />}</Field>
            </>
          )}
          <Button type="submit" variant="primary" disabled={busy}>{uri ? "Continue" : "Show the code"}</Button>
        </form>
      )}
      {at === 2 && (
        <form className="firstrun-form" onSubmit={finish}>
          <p className="muted">Aiden thinks with an OpenRouter model. Paste your OpenRouter key; it is stored on this server only, never shown again.</p>
          <Field label="OpenRouter key" help="Make one at openrouter.ai/keys. Leave it empty to keep the key already stored on this server.">
            {(id, d) => <Input id={id} aria-describedby={d} type="password" autoComplete="off" minLength={8} value={key} onChange={(e) => setKey(e.target.value)} />}
          </Field>
          {!havePassword && (
            <Field label="Password">{(id) => <Input id={id} type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />}</Field>
          )}
          {!haveCode && (
            <Field label="6-digit code">{(id) => <Input id={id} inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" required value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} />}</Field>
          )}
          <Button type="submit" variant="primary" disabled={busy}>Say hello to Aiden</Button>
          {/* A code typed from the wrong authenticator entry: back to the QR code, which asks for the password again. */}
          <Button variant="quiet" size="sm" disabled={busy} onClick={() => (store.clear(token), setUri(""), setCode(""), setHaveCode(false), setError(""), setStep(1))}>Back to the authenticator</Button>
        </form>
      )}
    </main>
  );
}
