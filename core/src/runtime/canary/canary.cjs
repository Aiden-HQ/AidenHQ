// app_page_canary's renderer (ported from legacy apps-mcp scripts/canary.cjs): run after kit.cjs and canary-discovery.cjs as
// one launcher job on the canary's own internal network, where the gate's test door is the only other member (its address is
// the job's `gate` host entry). It follows the one-time handoff (the listener sets its host-only cookie), opens the page, fills
// the feedback form and clicks its submit, then reports what the page itself did. Nothing here sees the session cookie.
const NET = [];
// The handoff URL carries the one-time code and state: nothing the renderer reports may quote them, even a diagnostic URL.
const scrub = (s) => String(s ?? "").replace(/([?&](?:code|state)=)[^&\s"'<>]+/g, "$1***");
setTimeout(() => out({ error: "canary timed out (55 s)" }), 55000);
(async () => {
  try {
    const r = input();
    const listener = r.listener;
    // The listener's names resolve to the gate's address on this network, and nowhere else (the network has no DNS and no
    // other route).
    const gate = (await require("node:dns").promises.lookup("gate", { family: 4 })).address;
    process.env.AGENT_BROWSER_ARGS = (process.env.AGENT_BROWSER_ARGS || "") + "\n--host-resolver-rules=MAP *.canary.localhost " + gate;
    await ab("open"); // the launch, on about:blank
    const dt = await devtools();
    const { tabs } = await ab("tab", "list");
    const targetId = (tabs.find((t) => t.active) || tabs[0]).targetId;
    const { sessionId } = await dt.send("Target.attachToTarget", { targetId, flatten: true });
    for (const d of ["Network", "Page"]) await dt.send(d + ".enable", {}, sessionId);
    // Every request the page makes goes to the network: an app's service worker must not answer for the gate (its own 204, or a
    // cached one), so the canary sees the real request and the gate's real answer.
    // ignore: the page may already be gone
    await dt.send("Network.setBypassServiceWorker", { bypass: true }, sessionId).catch(() => {});
    // Every request the page itself makes, with its answer's status: the canary's own evidence, not a re-request.
    // One entry per request. A redirect reuses the request id with its own redirectResponse: keep that hop's status apart
    // from the final response's, so the app refusing a POST with a 302 -> 200 error page isn't read as a 200 on the POST.
    dt.on["Network.requestWillBeSent"] = (p) => {
      const x = NET.find((n) => n.id === p.requestId);
      if (x && p.redirectResponse) {
        // The same request continues: its first hop's answer is kept, and its own method and address stay those of the
        // original request (a 303's followed GET is not the submission). The final hop's response fills the status.
        x.hop ??= p.redirectResponse.status;
        x.status = null;
        return;
      }
      NET.push({ id: p.requestId, url: p.request.url, method: p.request.method, status: null, hop: null, synthetic: false, at: Date.now() });
    };
    // A response a service worker synthesized never reached the gate: it is recorded as such, never as the gate's 200.
    dt.on["Network.responseReceived"] = (p) => {
      const x = NET.find((n) => n.id === p.requestId);
      if (!x) return;
      x.status = p.response.status;
      if (p.response.fromServiceWorker) x.synthetic = true;
    };
    await ab("set", "viewport", String(r.width || 1280), "900");
    // The handoff sets the listener's host-only cookie, then lands on the app's own page.
    await ab("open", listener + "/.auth/handoff?" + new URLSearchParams({ code: r.code, state: r.state, next: r.path }).toString());
    const landed = (await within(ab("get", "url"), 3000, {})).url || "";
    if (!landed.startsWith(listener)) return out({ error: "the handoff didn't land on the test listener", finalUrl: scrub(landed) });
    const title = (await within(ab("get", "title"), 3000, {})).title || "";
    // The form: a textbox (or textarea) and the button that sends it. Roles and names from the accessibility tree, so an
    // app's own wording works as long as the control is a real form control; the tree's nesting is what says a field belongs
    // to a feedback dialog. The page may open on a landing page with a feedback control (a link, or the starter's button)
    // that opens the form: follow it, exactly as a person would, and let its JavaScript render.
    const snap = async () => {
      const s = (await within(ab("snapshot"), 6000, {})) || {};
      return { tree: canaryTree(s.snapshot, s.refs) };
    };
    const here = async () => (await within(ab("get", "url"), 3000, {})).url || "";
    const field = await canaryFindField(snap, async (entry) => {
      const was = await here();
      await within(ab("click", "@" + entry.ref), 8000, null);
      await new Promise((ok) => setTimeout(ok, 1200));
      return (await here()) !== was;
    }, async () => {
      // A feedback link that navigated away (a history page) leaves no way in there: go back to the page it came from.
      await within(ab("back"), 8000, null);
      await new Promise((ok) => setTimeout(ok, 1200));
    });
    if (!field) return out({ error: "no feedback field on the page", finalUrl: scrub(landed), pageTitle: title });
    const SEL = "'[role=dialog],[role=alertdialog],dialog'";
    const box = field.ref;
    // The field is marked before it is filled, so the submit scope can be read from that very element afterwards. Focus is not
    // evidence: a re-render can move it anywhere, even into a chat composer, and a fill that did not land in this element must
    // fail closed rather than submit some other form.
    await within(ab("focus", "@" + box), 4000, null);
    const FIELD = "data-aidenhq-canary-field";
    const markedField = await within(ab("eval", "(() => { const a = document.activeElement;" +
      "if (!a || !/^(TEXTAREA|INPUT)$/.test(a.tagName)) return '';" +
      "a.setAttribute('" + FIELD + "', '1'); return a.tagName; })()"), 4000, {});
    if (!markedField.result) return out({ error: "the feedback field could not be identified (not sending anything else)", finalUrl: scrub(landed), pageTitle: title });
    await ab("fill", "@" + box, r.text);
    const filled = await within(ab("eval", "(() => { const f = document.querySelector('[" + FIELD + "]');" +
      "return !!f && !!(f.form || (f.closest && f.closest(" + SEL + "))) && (f.value || '') === " + JSON.stringify(r.text) + "; })()"), 4000, {});
    if (!filled.result) return out({ error: "the feedback field did not keep the text (not sending anything else)", finalUrl: scrub(landed), pageTitle: title });
    // The button is the one in the form that owns the filled field, never "the first submit-like button on the page" (a header
    // search form or a "Send message" button would otherwise be sent instead). Ownership is the DOM form property, so a footer
    // button associated with the form by a form attribute counts and a descendant of another form does not. A dialog that is
    // not a <form> (a div role=dialog) has no form to own the control, so there the field's own dialog is the scope. The
    // browser lists the controls; the send rule (canarySubmit) runs here, in Node, so a dialog's "Send feedback" is judged by
    // the same code the tests exercise.
    // The scope is the filled field's own form, else its own dialog, pinned by the attribute set just before the listing. The
    // listing and the marking both read the pin, never the page's focus at the time, so the control that gets marked belongs
    // to the field whose text was written.
    const pinned = await within(ab("eval", "(() => { const a = document.querySelector('[" + FIELD + "]');" +
      "if (!a || (a.value || '') !== " + JSON.stringify(r.text) + ") return '';" +
      "const s = a.form || (a.closest ? a.closest(" + SEL + ") : null);" +
      "if (!s) return ''; s.setAttribute('data-aidenhq-canary-scope', '1'); return s.tagName; })()"), 4000, {});
    if (!pinned.result) return out({ error: "no submit control in the feedback form (not sending anything else)", finalUrl: scrub(landed), pageTitle: title });
    const SCOPE = "const scope = document.querySelector('[data-aidenhq-canary-scope]'), f = scope && scope.tagName === 'FORM' ? scope : null, dlg = f ? null : scope, dialogOf = (b) => b.closest ? b.closest(" + SEL + ") : null;" +
      // A control's accessible name, the same in the listing and in the marking: an icon-only button names itself with
      // aria-label (or aria-labelledby), which has no textContent to read.
      "const nameOf = (b) => { const by = (b.getAttribute && (b.getAttribute('aria-labelledby') || '').split(/\\s+/).filter(Boolean).map((id) => (document.getElementById(id) || {}).textContent || '').join(' ')) || '';" +
      "return (b.getAttribute && b.getAttribute('aria-label') || by || (b.tagName === 'INPUT' ? (b.value || b.alt) : b.textContent) || '').replace(/\\s+/g, ' ').trim(); };" +
      "const inScope = (b) => f ? b.form === f : !!scope && scope.contains(b) && !b.form;" +
      // Where the field has no form, the scope is its dialog: a control inside a dialog nested in that dialog belongs to the
      // other dialog, so it is not this form's submit (a confirmation dialog's "Send feedback" must not be clicked).
      "const own = (b) => f ? true : dialogOf(b) === dlg;" +
      "const isSubmit = (b) => b.tagName === 'INPUT' ? /^(submit|image)$/i.test(b.type) : ((b.getAttribute('type') || 'submit').toLowerCase() === 'submit');";
    const controls = await within(ab("eval", "(() => {" + SCOPE +
      "if (!scope) return 'null';" +
      "return JSON.stringify({ form: !!f, list: [...document.querySelectorAll('button, input[type=submit], input[type=image]')].filter((b) => (f ? isSubmit(b) : b.tagName === 'BUTTON' || isSubmit(b)) && inScope(b)).map((b) => ({ tag: b.tagName, type: b.tagName === 'INPUT' ? b.type.toLowerCase() : ((b.getAttribute('type') || 'submit').toLowerCase()), text: nameOf(b), nested: !own(b) })) });" +
      "})()"), 4000, {});
    const scopeOf = JSON.parse(String(controls.result ?? "null"));
    const submit = canarySubmit(scopeOf && scopeOf.list, scopeOf && scopeOf.form);
    if (!submit) return out({ error: "no submit control in the feedback form (not sending anything else)", finalUrl: scrub(landed), pageTitle: title });
    // Marking happens in one evaluation that finds the control again by its own label, tag and native type in the same scope: a
    // validation step that inserted another button between the two reads must not make a different control be clicked than the
    // one that was chosen, and a control that stopped being a submit is not clicked.
    const marked = await within(ab("eval", "(() => {" + SCOPE +
      "if (!scope) return '';" +
      "const isSend = (b) => (f ? isSubmit(b) : !!scope && !b.form) && own(b);" +
      "const word = " + JSON.stringify(submit.word.trim()) + ", tag = " + JSON.stringify(submit.tag) + ", type = " + JSON.stringify(submit.type) + ";" +
      "const same = [...document.querySelectorAll('button, input[type=submit], input[type=image]')].filter((b) => isSend(b) && inScope(b) && b.tagName === tag && (b.tagName === 'INPUT' ? b.type.toLowerCase() : ((b.getAttribute('type') || 'submit').toLowerCase())) === type && nameOf(b) === word);" +
      "if (same.length !== 1) return '';" +
      "same[0].setAttribute('data-aidenhq-canary-submit', '1');" +
      "return same[0].tagName;" +
      "})()"), 4000, {});
    if (!marked.result) return out({ error: "no submit control in the feedback form (not sending anything else)", finalUrl: scrub(landed), pageTitle: title });
    // Nothing was submitted yet: evidence starts at the click, so a validation POST a fill triggered is never read as the
    // submission's intake.
    // The page as it stands before submitting: a reference already on it belongs to an earlier submission, never this one.
    const beforeText = String((await within(ab("eval", "document.body.innerText"), 4000, {})).result ?? "");
    const submittedAt = Date.now();
    await ab("click", "[data-aidenhq-canary-submit]");
    // The page's own notify (and its intake call) happen in its click handler: wait for them, bounded, from the submission.
    const notifyOf = () => NET.find((n) => n.at >= submittedAt && n.method === "POST" && new URL(n.url).origin === listener && new URL(n.url).pathname === "/.aidenhq/ask");
    let notify = notifyOf();
    const t0 = Date.now();
    while (!notify && Date.now() - t0 < 15000) { await new Promise((ok) => setTimeout(ok, 250)); notify = notifyOf(); }
    // Its own answer, from the gate, within the same budget: a request seen is not a request answered.
    const tn = Date.now();
    while (notify && notify.status == null && Date.now() - tn < 10000) { await new Promise((ok) => setTimeout(ok, 200)); notify = notifyOf(); }
    await new Promise((ok) => setTimeout(ok, 800)); // the page's own "thanks" render
    const finalUrl = (await within(ab("get", "url"), 3000, {})).url || landed;
    const pageTitle = (await within(ab("get", "title"), 3000, {})).title || title;
    // The app's own intake answer: a same-origin POST other than notify, from this submission and made before the page fired
    // its notify (the form's handler saves first, then notifies). Anything the page posts after notify is not the intake.
    const intakeOf = () => NET.filter((x) => x.at >= submittedAt && (notify ? x.at <= notify.at : true) && x.method === "POST" && new URL(x.url).origin === listener && new URL(x.url).pathname !== "/.aidenhq/ask");
    let intake = intakeOf();
    const ti = Date.now();
    while (intake.length && intake.some((x) => x.status == null) && Date.now() - ti < 10000) { await new Promise((ok) => setTimeout(ok, 250)); intake = intakeOf(); }
    // The reference: the app's own intake response body, else the text the page shows. The request that carries it is the
    // intake, so its answer is the one that decides whether the feedback was saved.
    const shown = String((await within(ab("eval", "document.body.innerText"), 4000, {})).result ?? "");
    // The intake is the POST whose answer carries a reference the page displays and did not display before the click: a
    // person reads that id, so it is the submission's. A body the page never displays (a telemetry id, say) is not taken for
    // it, a POST that failed keeps its own failure even when its body has an id, and an id already on the page (an earlier
    // submission's ticket) is not proof that this POST saved anything.
    const beforeShown = String(beforeText);
    // A whole token in the page's text, never a substring of one: an answer's id 42 is not shown by "142" or "4200", so a
    // telemetry body can't borrow a number the page prints for something else. A sentence's full stop or colon is not part
    // of the reference, so "your reference is FB-123." shows FB-123.
    const tokens = (text) => new Set((String(text).match(/[A-Za-z0-9][A-Za-z0-9_.:-]*/g) || []).flatMap((t) => [t, t.replace(/[.:]+$/, '')]));
    const shows = (text, v) => tokens(text).has(String(v));
    let reference = null, intakeAnswer = null;
    for (const n of intake.filter((x) => x.id).slice(-4)) {
      try {
        const b = await dt.send("Network.getResponseBody", { requestId: n.id }, sessionId);
        const body = String(b.body || "");
        const json = JSON.parse(body);
        const v = json && (json.reference ?? json.ref ?? json.id ?? json.ticket ?? json.submission_id ?? json.submissionId);
        if (typeof v !== "string" && typeof v !== "number") continue;
        if (shows(shown, v) && !shows(beforeShown, v)) { reference = String(v); intakeAnswer = n; break; }
      // ignore: an answer that isn't JSON names no reference
      } catch {}
    }
    // No POST answered with a reference the page shows: the intake is that one only when there is exactly one non-notify POST
    // (the form's own save). With several, none can be told apart, so the answer stays unknown rather than picking one. Its
    // own answer is the first hop when it redirected, never the redirect target's 200; a request that never answered is none.
    const last = intakeAnswer ?? (intake.length === 1 ? intake[0] : null);
    const intakeStatus = last ? (last.hop ?? last.status) : null;
    // The reference belongs to the intake only when it came from that POST's own answer: an id the page renders itself is no
    // evidence of a save (a broken handler can print a new one while its analytics call answers 200 and notify still fires).
    // So a reference picked out of the page's text is reported, never counted for ok; only intakeAnswer sets proven.
    const proven = Boolean(intakeAnswer);
    const before = String(beforeText);
    if (!reference) {
      const fromPage = (shown.match(/(?:reference|ref(?:erence)?\s*(?:id|no\.?)?)\s*[:#]?\s*([A-Za-z0-9][A-Za-z0-9_.:-]{2,80})/i) || [])[1] || null;
      if (fromPage && !before.includes(fromPage)) reference = fromPage;
    }
    let png;
    if (await within(ab("screenshot", "/tmp/canary.png"), 8000, null)) png = readFileSync("/tmp/canary.png").toString("base64");
    // fired is the gate answering the notify POST itself with 200: a redirect's target's 200 is not the gate taking it, and a
    // service worker's response never left the page at all.
    const notifyStatus = notify && !notify.synthetic ? (notify.hop ?? notify.status) : null;
    const notifyState = notifyStatus === 200 ? "fired" : notifyStatus ? "not-fired" : notify ? "unknown" : "not-fired";
    out({
      status: intakeStatus ?? 0, intake: proven, finalUrl: scrub(finalUrl), pageTitle, notify: notifyState,
      notifyStatus, reference, submittedAt: new Date(submittedAt).toISOString(), png,
    });
  } catch (e) {
    out({ error: scrub(line(e)) });
  }
})();
