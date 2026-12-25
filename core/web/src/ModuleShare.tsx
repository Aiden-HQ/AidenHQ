// A local module's Share (docs/design/sharing.md): preview exactly what leaves this instance and where it lands, then publish exactly that.
// Memory, the owner's profile, secrets and setting values are never module files, and the kernel scans the files before it shows them.
import { useRef, useState } from "react";
import { repoName } from "../../sdk/src/repo-name";
import { HttpStatusError } from "./kernel";
import { modulesApi, type ModuleRow, type SharePreview } from "./kernel-modules";
import { Banner, Button, Disclosure, Field, Input, LinkButton } from "./ui";
import { errText } from "./util.js";

const kb = (n: number) => (n < 1024 ? `${n} bytes` : `${(n / 1024).toFixed(1)} KB`);
const files = (n: number) => `${n} file${n === 1 ? "" : "s"}`;

export function ModuleShare({ m }: { m: ModuleRow }) {
  const [repo, setRepo] = useState("");
  const [ref, setRef] = useState("main");
  const [p, setP] = useState<SharePreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState<{ repo: string; ref: string; commit: string | null; count: number } | null>(null);
  // A preview is for one destination: editing it drops the preview, and an answer for an older one is ignored.
  const asked = useRef("");
  const fail = (e: unknown) => (setError(e instanceof HttpStatusError ? e.body.why : errText(e)));
  const edit = (set: (v: string) => void) => (e: { target: { value: string } }) => (set(e.target.value), setP(null), setDone(null), (asked.current = ""));
  const preview = () => {
    const name = repoName(repo);
    if (name === undefined) return;
    const want = `${name} ${ref.trim()}`;
    asked.current = want;
    setBusy(true), setError(""), setDone(null), setP(null);
    modulesApi.sharePreview({ module: m.name, repo: name, ref: ref.trim() }).then((x) => { if (asked.current === want) setP(x); }, fail).finally(() => setBusy(false));
  };
  const publish = () => {
    if (!p) return;
    setBusy(true), setError("");
    modulesApi.share({ module: p.module, repo: p.repo, ref: p.ref, source: p.source, base: p.base, digest: p.digest })
      .then((r) => (setDone({ repo: p.repo, ref: p.ref, commit: r.commit, count: p.files.length }), setP(null)), fail)
      .finally(() => setBusy(false));
  };
  const blocked = Boolean(p && (p.findings.length || p.conflict));
  const total = p ? p.files.reduce((n, f) => n + f.bytes, 0) : 0;
  return (
    <div className="mod-card mod-share">
      <p>Publish {m.title} to a public GitHub repository, for other AidenHQ installs to add. Its agents, skills, repeating tasks and code go; memory, your profile, secrets and setting values never do.</p>
      <div className="mod-share-form">
        <Field label="Public repository (owner/name)">{(id, d) => <Input id={id} aria-describedby={d} value={repo} placeholder="acme/modules" onChange={edit(setRepo)} />}</Field>
        <Field label="Branch">{(id, d) => <Input id={id} aria-describedby={d} value={ref} onChange={edit(setRef)} />}</Field>
        <Button variant={p ? "default" : "primary"} disabled={busy || repoName(repo) === undefined || !ref.trim()} onClick={preview}>{busy && !p ? "Reading…" : "Preview"}</Button>
      </div>
      {error && <Banner tone="danger">{error}</Banner>}
      {done && (
        <Banner action={<LinkButton href={`https://github.com/${done.repo}/${done.commit ? `commit/${done.commit}` : `tree/${done.ref}/${m.name}`}`} external>View on GitHub</LinkButton>}>
          Published {files(done.count)} to {done.repo}, branch {done.ref}.
        </Banner>
      )}
      {p && (
        <>
          {p.conflict && <Banner tone="danger">{p.conflict}</Banner>}
          {p.findings.length > 0 && (
            <Banner tone="danger">
              It can't be shared until these are out of the module: {p.findings.map((f) => `${f.file ? `${f.file}: ` : ""}${f.detail}`).join("; ")}.
            </Banner>
          )}
          {!blocked && p.consent && (
            <div aria-label="What it can do where it lands">
              <p className="mod-none">Installed from your share, it can:</p>
              <ul className="lib-plan">{p.consent.lines.map((l, i) => <li key={i} className={`lib-line ${l.class}`}><span className="lib-line-text">{l.text}</span></li>)}</ul>
            </div>
          )}
          {!blocked && (
            <>
              <dl className="mod-facts">
                <dt>Goes to</dt>
                <dd>{p.repo}, branch {p.ref}, in the folder {p.module}/</dd>
                <dt>Sends</dt>
                <dd>{files(p.files.length)}, {kb(total)}</dd>
                {p.removes.length > 0 && (
                  <>
                    <dt>Replaces</dt>
                    <dd>The folder becomes exactly these files: {files(p.removes.length)} there now {p.removes.length === 1 ? "goes" : "go"}.</dd>
                  </>
                )}
              </dl>
              {p.removes.length > 0 && (
                <Disclosure summary={`Removed from ${p.repo} (${p.removes.length})`}>
                  <ul className="mod-share-list">{p.removes.map((r) => <li key={r}><code>{r}</code></li>)}</ul>
                </Disclosure>
              )}
              <p className="mod-none">Read every file before you publish: the scan can't tell a paraphrased fact from ordinary prose.</p>
              {p.files.map((f) => (
                <Disclosure key={f.path} summary={<><code>{p.module}/{f.path}</code> <span className="mod-none">{kb(f.bytes)}</span></>} defaultOpen={f.path === "manifest.yaml"}>
                  <pre className="mod-readme">{f.text}</pre>
                </Disclosure>
              ))}
            </>
          )}
          <div className="mod-share-actions">
            <Button variant="primary" disabled={busy || blocked} onClick={publish}>{busy ? "Publishing…" : blocked ? "Publish" : `Publish ${files(p.files.length)}`}</Button>
            <Button variant="quiet" disabled={busy} onClick={() => setP(null)}>Cancel</Button>
          </div>
        </>
      )}
    </div>
  );
}
