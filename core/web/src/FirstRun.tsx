// First run: the page `/setup?token=` opens. Your account, then your authenticator, one primary action each; finishing opens
// Aiden's chat. It asks for no model (Home's "Connect a model" and the chat do). It talks only to /v1/firstrun/*, which the
// one-time token protects; a reload resumes at the first unfinished step (the password is asked again, since it is never kept
// past this page). A link opened while the installer is still storing it waits and continues by itself.
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Input as RouteInput, Output } from "./kernel";
import { QrCode } from "./qr";
import { Banner, Button, Field, Input, LinkButton, Stepper } from "./ui";

/** Where a finished setup lands. */
const FIRST_PAGE = "/#/agents/t/chief-of-staff";
/** A new setup link from the installer itself: the same line on a server and on a Mac. */
const NEW_LINK = "curl -fsSL https://get.aidenhq.ai | sh -s -- --link";

const STEPS = ["Your account", "Your authenticator", "Say hello"];
type Step = 0 | 1;
/** How often a page that is early asks again. */
const AGAIN_MS = 3_000;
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
  const [step, setStep] = useState<Step | "loading" | "starting" | "gone" | "unreachable">("loading");
  // Bumped by Retry: the state is read again for a link that was never wrong.
  const [attempt, setAttempt] = useState(0);
  const [email, setEmail] = useState("");
  const [bound, setBound] = useState(false);
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [uri, setUri] = useState("");
  const [code, setCode] = useState("");
  // The authenticator was confirmed before a reload: only its code (and the password) are left to finish with.
  const [enrolled, setEnrolled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // The server answered "still starting": the read repeats until it says anything else.
  const waiting = useRef(false);

  useEffect(() => {
    let again: ReturnType<typeof setTimeout> | undefined;
    let left = false;
    // The next read is set only once this one has answered, so two never overlap.
    const later = () => void (left || (again = setTimeout(() => setAttempt((n) => n + 1), AGAIN_MS)));
    // A failed read while waiting is asked again like any other: the server is still starting.
    const failed = () => (waiting.current ? later() : setStep("unreachable"));
    // Another tab submitting a step answers 409 for a moment: the state is asked again, up to a few times.
    const ask = (tries: number): Promise<void> =>
      fetch(`/v1/firstrun/state?token=${encodeURIComponent(token)}`)
        .then(async (r) => {
          const body: Partial<Output<"GET /v1/firstrun/state">> & { code?: string } = await r.json().catch(() => ({}));
          return { ok: r.ok, status: r.status, body };
        })
        .then(async ({ ok, status, body }) => {
          if (status === 409 && tries > 0) {
            await new Promise((r) => setTimeout(r, 1_000));
            return ask(tries - 1);
          }
          // A read this effect has left behind says nothing about the page now.
          if (left) return;
          // The kernel answers a used, expired or unknown link 410: anything else is a failed read, and the link may be fine.
          if (status === 410) return setStep("gone");
          if (body.code === "setup_starting") {
            waiting.current = true;
            setStep("starting");
            return later();
          }
          // A refusal (403: this install signs in another way) does not pass with time: stop waiting.
          if (status === 403) waiting.current = false;
          if (!ok) return failed();
          waiting.current = false;
          if (body.email) {
            setEmail(body.email);
            setBound(true);
          }
          // The name given at install starts the field; the owner can change it.
          if (body.name) setName(body.name);
          setEnrolled(body.step === "finish");
          setStep(body.step === "account" ? 0 : 1);
        });
    void ask(5).catch(() => left || failed());
    return () => {
      left = true;
      clearTimeout(again);
    };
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
    await authenticator();
  });
  // The authenticator's secret is made by the server; asking again replaces an earlier one, and only the latest verifies.
  async function authenticator() {
    const t = await post("POST /v1/firstrun/totp", { token, password });
    if (!t.ok) return setError(why(t));
    if (t.body.enrolled === true) setEnrolled(true);
    else setUri(String(t.body.uri ?? ""));
    setStep(1);
  }
  const finish = run(async () => {
    if (!uri && !enrolled) return authenticator();
    if (!/^\d{6}$/.test(code)) return setError("Enter the 6 digits your authenticator shows.");
    const f = await post("POST /v1/firstrun/finish", { token, password, totp_code: code });
    if (!f.ok) {
      // A wrong code or password: the link stays valid, the next code is typed here.
      if (f.status === 401) setCode("");
      return setError(f.status === 401 ? "That code or password was not right. Try the next code from your app." : why(f));
    }
    location.assign(FIRST_PAGE);
  });

  if (step === "loading") return <main className="auth-screen" aria-busy="true" />;
  if (step === "starting")
    return (
      <main className="auth-screen">
        <img src="/icon.png" alt="" />
        <h1>Set up AidenHQ</h1>
        <p className="muted" role="status">AidenHQ is still starting. This page continues by itself.</p>
      </main>
    );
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
        <p className="muted">A link works once and lasts 24 hours. For a new one, run this on the computer you installed AidenHQ on (your server, or your Mac's Terminal):</p>
        <code className="firstrun-command">{NEW_LINK}</code>
        <p className="muted">Already made your account?</p>
        <LinkButton href="/">Sign in</LinkButton>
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
        <form className="firstrun-form" onSubmit={finish}>
          {!uri && !enrolled ? <p className="muted">Enter your password to show your authenticator again.</p> : null}
          {uri ? (
            <>
              <p className="muted">Scan this with an authenticator app (1Password, Google Authenticator, Authy), then enter the 6 digits it shows.</p>
              <QrCode text={uri} label="QR code for your authenticator app" className="firstrun-qr" />
              <SetupKey uri={uri} />
            </>
          ) : (
            <>
              {enrolled && <p className="muted">Your authenticator is set up. Enter the 6 digits it shows to finish.</p>}
              {/* After a reload the password is gone from this page. */}
              <Field label="Password">{(id) => <Input id={id} type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />}</Field>
            </>
          )}
          {(uri || enrolled) && <Field label="6-digit code">{(id) => <Input id={id} inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" required value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} />}</Field>}
          <Button type="submit" variant="primary" disabled={busy}>{uri || enrolled ? "Say hello to Aiden" : "Show the code"}</Button>
        </form>
      )}
    </main>
  );
}
