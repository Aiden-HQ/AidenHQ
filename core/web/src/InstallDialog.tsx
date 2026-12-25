// The confirm step for adding something from a source the owner added: that AidenHQ hasn't checked it and that adding it runs
// its code here, what it can do on this server, what it needs, and the tick for serious things. Add installs it at the commit
// shown, turned on, with Undo.
import { useEffect, useState } from "react";
import { HttpStatusError } from "./kernel";
import { modulesApi, type ConsentShown, type Listing } from "./kernel-modules";
import { AlsoTurnsOn, turnOnBlock } from "./ModuleParts";
import { marketName } from "./Marketplaces";
import { Banner, Button, Dialog, safeHref } from "./ui";
import "./modules.css";
import "./library.css";
import { errText } from "./util.js";

export const isEntry = (l: Listing, key: string) => l.name === key || `${l.name}@${l.marketplace}` === key;
const CLASS_WORD = { serious: "Serious", notable: "Reads or reaches out", plain: "Plain" } as const;
/** The source at the pinned commit, for a person to read before they trust it (a GitHub repository only). */
function sourceLink(l: Listing): string | undefined {
  const repo = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(l.from.url)?.[1];
  return repo ? `https://github.com/${repo}/tree/${l.sha}/${l.from.path}`.replace(/\/$/, "") : undefined;
}
/** What the owner read: the listing at its repository, folder and commit. The acknowledgment and the install are for exactly this. */
const pinOf = (l: Listing) => ({ url: l.from.url, path: l.from.path, sha: l.sha });
const pinKey = (l: Listing) => `${l.marketplace}/${l.name}@${l.from.url}#${l.from.path}@${l.sha}`;

/** The dialog for `target` (closed while undefined). `reload` refetches the listings; `onInstalled` gets the install's revision. */
export function InstallDialog({ target, waiting, reload, onInstalled, onClose }: { target: Listing | undefined; /** The connections it needs that aren't connected yet, by product name. */ waiting: string[]; reload: () => unknown; onInstalled: (revision: string) => void; onClose: () => void }) {
  const [installing, setInstalling] = useState(false);
  const [problem, setProblem] = useState("");
  const [moved, setMoved] = useState(false);
  // The listing (and commit) the owner ticked for: a refreshed library that pins another one asks again.
  const [understood, setUnderstood] = useState("");
  // What installing the open listing hands out on this server (its install run and rolled back), for the pin it was read at.
  const [access, setAccess] = useState<{ key: string; got: ConsentShown } | null>(null);
  const listing = target ? `${target.name}@${target.marketplace}` : "";
  useEffect(() => (setMoved(false), setUnderstood(""), setProblem(""), setAccess(null)), [listing]);
  const check = async (l: Listing) => {
    setProblem("");
    try {
      setAccess({ key: pinKey(l), got: await modulesApi.installConsent(l.marketplace, l.name, pinOf(l)) });
    } catch (e) {
      if (e instanceof HttpStatusError && e.code === "moved") (setMoved(true), setUnderstood(""), await reload());
      else setProblem(e instanceof HttpStatusError ? e.body.why : errText(e));
    }
  };
  // The open listing's consent is asked once per pin it is read at (a moved listing is a new pin, asked again).
  const targetKey = target ? pinKey(target) : "";
  useEffect(() => {
    if (target) void check(target);
  }, [targetKey]);
  const install = async (l: Listing) => {
    setInstalling(true);
    setProblem("");
    try {
      if (access?.key !== pinKey(l)) return;
      const r = await modulesApi.install(l.marketplace, l.name, pinOf(l), access.got.effective, access.got.turnOn?.also.map(({ name, rev }) => ({ name, rev })));
      onInstalled(r.revision);
      onClose();
      await reload();
    } catch (e) {
      // 409 `moved`: the marketplace pinned another commit while the owner read; the dialog reads the new one.
      if (e instanceof HttpStatusError && e.code === "moved") (setMoved(true), setUnderstood(""), await reload());
      else setProblem(e instanceof HttpStatusError ? e.body.why : errText(e));
    } finally {
      setInstalling(false);
    }
  };
  // The dialog's consent is the one this server computed for the listing's pin; until it arrives, Install waits.
  const effective = target && access?.key === pinKey(target) ? access.got.consent : undefined;
  const turnOn = effective ? access?.got.turnOn : undefined;
  const block = target && turnOnBlock(target.title, turnOn?.also ?? []);
  // A marketplace is a source the owner added, so nothing in it is AidenHQ's own: the serious things it can do are acknowledged.
  const needsBox = !!effective && effective.lines.some((l) => l.class === "serious");
  return (
      <Dialog
        open={target !== undefined}
        onClose={onClose}
        title={target ? `Add ${target.title}` : "Add"}
        actions={target && (
          <>
            <Button variant="quiet" onClick={onClose}>Cancel</Button>
            <Button variant="primary" disabled={installing || !effective || !!block || (needsBox && understood !== pinKey(target))} onClick={() => void install(target)}>{installing ? "Adding…" : "Add"}</Button>
          </>
        )}
      >
      {target && (
        <div className="lib-dialog">
          <Banner tone="warn" action={sourceLink(target) ? <a className="btn" href={safeHref(sourceLink(target)!)} target="_blank" rel="noreferrer noopener">See the code</a> : undefined}>
              <b>From a source you added: AidenHQ hasn't checked it.</b> Adding it runs its code on this server, and it can do everything listed below with your accounts. Add it only if you trust {marketName(target.marketplace)}.
            </Banner>
            {moved && <Banner tone="warn">This changed while you were reading. What is shown now is the new one: read it again before you add it.</Banner>}
          <p className="lib-dialog-desc">{target.description}</p>
          {target.consent.sample && <blockquote className="lib-sample">{target.consent.sample}</blockquote>}
          <section aria-label="What it can do">
            <h3 className="lib-h">What it can do</h3>
            {effective ? (
              <ul className="lib-plan">
                {effective.lines.map((l, i) => (
                  <li key={i} className={`lib-line ${l.class}`}>
                    <span className="lib-line-text">{l.text}</span>
                    <span className="lib-line-class">{CLASS_WORD[l.class]}</span>
                  </li>
                ))}
                {!effective.lines.length && <li className="lib-line plain"><span className="lib-line-text">Nothing beyond its own settings.</span></li>}
              </ul>
            ) : problem ? (
              <Button size="sm" onClick={() => void check(target)}>Check again</Button>
            ) : (
              <p className="mod-none" role="status">Checking what it gets on this server…</p>
            )}
          </section>
          {block ? <Banner tone="danger" action={<a className="btn" href={block.href} onClick={onClose}>{block.fix}</a>}>{block.why} Nothing has been turned on.</Banner> : turnOn && <AlsoTurnsOn turnOn={{ also: turnOn.also, connect: turnOn.connect }} />}
          <div className="lib-facts">
              {waiting.length > 0 && <p className="mod-none">Needs {waiting.join(", ")} connected. Add it first, then connect {waiting.length > 1 ? "them" : "it"} on <a href="#/connections">Connections</a>.</p>}
              {target.consent.settings.length > 0 && <p className="mod-none">You set {target.consent.settings.map((x) => x.title).join(", ")} after adding it.</p>}
              <p className="mod-none">From the {marketName(target.marketplace)} source, at commit <code>{target.sha.slice(0, 10)}</code>. You can undo this for 30 seconds.</p>
            </div>
            {needsBox && (
            <label className="lib-understand">
              <input type="checkbox" checked={understood === pinKey(target)} onChange={(e) => setUnderstood(e.target.checked ? pinKey(target) : "")} />
              <span>I understand it can do the serious things listed above, and I trust its source.</span>
            </label>
          )}
          {problem && <Banner tone="danger">{problem}</Banner>}
        </div>
      )}
    </Dialog>
  );
}
