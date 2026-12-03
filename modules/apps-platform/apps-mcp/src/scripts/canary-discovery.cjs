// Feedback-specific wording only: "message" or bare "comment" also name a chat composer or a discussion box, and a canary must
// never send its text as a chat message.
const FEEDBACK = /feedback|intake|suggest|what would you|tell us/i;
// A search or filter box is never the feedback form: typing the test text there would search, not send. That is structural
// (a box inside the page's search landmark), plus a box that is itself labelled as one ("Search feedback"); a feedback
// prompt that merely mentions search ("What would you change about search?") is not a search box.
const SEARCH_START = /^(search|find|filter|query)\b/i;
// The containers a feedback form is made of: a dialog (or alertdialog) that opens the form, and the form itself.
const CONTAINER = /^(dialog|alertdialog|form)$/i;
// A control that sends, drafts, cancels or destroys is not a way into the form: clicking it either sends nothing or changes
// data the caller never asked to change (a "Delete feedback" button is feedback-named too). A link navigates, so "Submit
// feedback" on a landing page is a fine way in; only a link that destroys or drafts is refused.
const BUTTON_ACTION = /send|submit|share|post|publish|draft|preview|discard|cancel|delete|remove|archive|reset|clear|save/i;
const LINK_ACTION = /draft|preview|discard|cancel|delete|remove|archive|reset|clear|save/i;
const named = (n) => String((n && n.name) || "");
// A control is a way into the form only when its whole accessible name is a phrase that opens one ("Provide feedback",
// "Give feedback", "Leave feedback"). That is an allowlist, not a denylist of destructive verbs: a listing's "Withdraw
// feedback", "Resolve feedback" or "Add feedback reaction" is feedback-named too, and clicking it would write to a real
// record under the test identity. Anything with an extra content word after the feedback noun is not an opener.
const OPENER = /^(provide|give|leave|write|open|create|add|new)\s+(?:(?:us|your|some|a|an|new|the)\s+)*(?:feedback|intake|suggestions?)(?:\s+(?:form|dialog|box|window|panel|page))?$/i;
// A link may navigate instead of opening a dialog, so a navigational name ("Submit feedback", "Feedback history") counts; a
// write verb in the name ("Withdraw feedback", "Upvote feedback") never does, whether or not the app handles it in script.
const WRITE = /withdraw|resolve|upvote|downvote|vote|react|dismiss|hide|subscribe|unsubscribe|mark|assign|reopen|edit|rename|move|lock|unlock|star|pin|report|flag|approve|reject/i;
const LINK_IN = /^(?:(?:submit|provide|give|leave|write|open|view|see|read|go\s+to|send)\s+(?:(?:us|your|some|a|an|new|the|all|my)\s+)*(?:feedback|intake|suggestions?)(?:\s+(?:form|dialog|box|window|panel|page|history|list|items?|posts?|log|inbox|portal|center))?|feedback(?:\s+(?:history|list|items?|posts?|log|inbox|portal|center))?)$/i;
// The accessibility snapshot gives a control's role and its accessible name (verified in real Chrome: aria-describedby and
// aria-description text is not in the refs map), so the name is what a feedback field is recognised by.
const feedbackNamed = (n) => FEEDBACK.test(named(n));
// The page's accessibility snapshot as nodes: role, name, ref, its depth in the outline, and its ancestors (the same nodes).
const canaryTree = (text, refs) => {
  const nodes = [], stack = [];
  for (const raw of String(text || "").split("\n")) {
    const m = /^(\s*)- (\S+)(?:\s+"((?:[^"\\]|\\.)*)")?/.exec(raw);
    if (!m) continue;
    const depth = m[1].length;
    while (stack.length && stack[stack.length - 1].depth >= depth) stack.pop();
    const name = (m[3] || "").replace(/\\(.)/g, "$1");
    // A ref is what a click needs, and it is read from the snapshot's own trailing metadata, never from the accessible name:
    // an item title may contain the literal "ref=e3", and app-authored text must not choose which control is clicked.
    const inline = (/\bref=(e\d+)/.exec(raw.slice(m[0].length)) || [])[1];
    const key = inline || ((Object.entries(refs || {}).find(([, v]) => v && v.role === m[2] && v.name === name) || [])[0]) || "";
    const parent = stack.length ? stack[stack.length - 1].i : -1;
    const node = { i: nodes.length, role: m[2], name, depth, parent, ref: key, ancestors: stack.slice() };
    nodes.push(node);
    stack.push(node);
  }
  return nodes;
};
// The heading that names the container's own section, if any: the last heading above the field that sits on the container's
// own spine. A heading wrapped in a plain header/div (a generic/group/banner with no wording of its own) still counts as the
// container's heading; a heading under a named or interactive sibling subtree (a "Tips" sidebar) does not, and outside the
// dialog/form (a page-level heading) never names its fields. A nearer "Account" heading wins over an earlier "Feedback" one.
const WRAPPER = /^(generic|group|banner|header|none|presentation)$/i;
const onSpine = (nodes, container, field, n) => {
  const siblings = (i) => nodes.filter((x) => x.parent === i);
  const own = new Set([field.i, ...field.ancestors.map((a) => a.i)]);
  const header = siblings(container.i)[0];
  let p = n.parent;
  while (p >= 0 && p !== container.i) {
    // A heading names the container when its path up to it passes only through plain wrappers. A wrapper that holds the
    // field is the field's own section, so its heading counts (an "Account" group inside an unnamed form). The container's
    // header block counts too, whatever it holds (a <header> with the title and its description). Any other later subtree
    // is a section of its own ("Tips" with advice under it), and its heading names that section, not the dialog or form.
    if (!WRAPPER.test(String(nodes[p].role || "")) || named(nodes[p])) return false;
    if (!own.has(p) && p !== header.i && siblings(p).length !== 1) return false;
    p = nodes[p].parent;
  }
  return p === container.i;
};
const headingOver = (nodes, container, field) => {
  const above = nodes.filter((n) => n.i < field.i && /^heading$/i.test(n.role) && onSpine(nodes, container, field, n));
  return above.length > 0 && feedbackNamed(above[above.length - 1]);
};
const inFeedback = (nodes, n) => n.ancestors.some((c) => CONTAINER.test(c.role) && (feedbackNamed(c) || headingOver(nodes, c, n)));
// The feedback field. A textbox whose own label is feedback wording wins, so a dialog asking for a contact email before the
// "Your feedback" box never types the test text into the email; two that name themselves are ambiguous, not a guess to make.
// Only when no field names itself does a field count from the dialog/form around it (a prompt label such as "What should
// change?"), and again only when exactly one qualifies. A lone textbox with no feedback context, a search box, or a field
// the snapshot gives no ref for is never the field.
const canaryField = (nodes) => {
  const inSearch = (n) => SEARCH_START.test(named(n)) || n.ancestors.some((a) => /^search$/i.test(a.role));
  const boxes = nodes.filter((n) => /^textbox$/i.test(n.role) && n.ref && !inSearch(n));
  const explicit = boxes.filter((n) => feedbackNamed(n));
  if (explicit.length) return explicit.length === 1 ? explicit[0] : null;
  const contextual = boxes.filter((n) => inFeedback(nodes, n));
  return contextual.length === 1 ? contextual[0] : null;
};
// The walk's candidates, in order: a feedback-named link that does not destroy (a link navigates, so "Submit feedback" to
// /feedback is a fine way in), then a feedback-named button whose wording says it opens the form ("Provide feedback" is the
// starter's) and that neither sends nor destroys.
const canaryEntries = (nodes) => [
  ...nodes.filter((n) => /^link$/i.test(n.role) && feedbackNamed(n) && LINK_IN.test(named(n)) && !WRITE.test(named(n)) && !LINK_ACTION.test(named(n))),
  ...nodes.filter((n) => /^button$/i.test(n.role) && OPENER.test(named(n)) && !WRITE.test(named(n)) && !BUTTON_ACTION.test(named(n))),
].filter((n) => n.ref);
// The field, opening the page's own feedback control when the form isn't on the page yet. Candidates are tried in turn, each
// at most once, and only a field with feedback context ends the walk, so another page's lone textbox stops it rather than
// being filled. A control is identified by its role, wording and position on its own page: two buttons with the same name are
// different controls, and refs are reassigned on every snapshot. The click step says whether it navigated: a link may land
// on a page that navigates again (a "Feedback center" then a "Feedback history"), so the walk keeps the pages it came
// through and climbs back to the page a control came from before trying that page's next one.
const canaryFindField = async (snap, click, back) => {
  const key = (n) => [n.role, n.name, n.i].join(":");
  // Each page the walk visits has its own bookkeeping: which of its controls have been tried. Sibling pages (a "Feedback
  // center" and a "Feedback history" with the same layout) must not share it, or a control that failed on one hides the
  // working one on the other.
  let nodes = (await snap()).tree, field = canaryField(nodes);
  let page = { tried: new Set() };
  const trail = [];
  for (let i = 0; i < 12 && !field; i++) {
    let entry = canaryEntries(nodes).find((n) => !page.tried.has(key(n)));
    if (!entry) {
      // Nothing untried on this page: go back one page and continue with a control it offered. The restored page is read
      // again, because a ref belongs to the snapshot that produced it: the one taken before the navigation is stale, and a
      // click on it would fail or land on a different control.
      if (!back || !trail.length) break;
      await back();
      nodes = (await snap()).tree;
      page = trail.pop();
      field = canaryField(nodes);
      i--;
      continue;
    }
    page.tried.add(key(entry));
    const k = JSON.stringify(canaryEntries(nodes).map(key));
    const said = await click(entry);
    nodes = (await snap()).tree;
    // A click navigated when it says so, or when the page it returns has a different set of controls than the one it left.
    const moved = said === true || (said == null && JSON.stringify(canaryEntries(nodes).map(key)) !== k);
    if (moved) { trail.push(page); page = { tried: new Set() }; }
    field = canaryField(nodes);
    // A dialog that opened did not navigate, so its own controls are tried next on the same page.
  }
  return field;
};
// The feedback form's submit, from the controls the browser found in the form that owns the filled field: a send-named
// submit, never a "Preview feedback" or "Save draft", and never a guess between several. "feedback" is the form's subject,
// not its send. Runs here, in Node, so the browser eval only has to list the controls.
const canarySubmit = (controls, inForm) => {
  // A real submit control (a submit button or input) sends its form. A dialog that is not a <form> has no such control: there
  // only a button that names the feedback send ("Send feedback", "Submit feedback") counts, never a generic "Share page" or
  // "Post update" that happens to sit in the same dialog. Being in the dialog proves nothing about sending the filled field.
  const explicit = (controls || []).filter((c) => c && !c.nested && (/^(submit|image)$/i.test(String(c.type || "")) || (!inForm && c.tag === "BUTTON")))
    .map((c) => ({ ...c, word: String(c.text || "") }));
  // In a formless dialog the label has to say it sends the feedback itself ("Send feedback", "Submit your feedback"), not
  // merely mention the word while doing something else ("Share feedback link", "Feedback settings"), so a share or settings
  // control beside the real send is never taken for it.
  const SUBMIT_FEEDBACK = /^(?:send|submit|post|publish)\s+(?:(?:us|your|my|this|the|all)\s+)*(?:feedback|intake|suggestions?)(?:\s+(?:now|again|to\s+[a-z]+))?$/i;
  const sends = explicit.filter((c) => (inForm ? /send|submit|share|post|publish/i.test(c.word) : SUBMIT_FEEDBACK.test(c.word.trim())))
    .filter((c) => !/draft|preview|discard|cancel/i.test(c.word) && !/(^|[^a-z])back([^a-z]|$)/i.test(c.word));
  return sends.length === 1 ? sends[0] : null;
};
