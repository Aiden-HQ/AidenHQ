const u = process.argv[1];
const classes = VARS.classes;
const code = (e) => (e && e.cause && e.cause.code) || (e && e.code) || "";
const cls = (e) => (e && e.name === "TimeoutError" ? "no-status-in-5s" : classes[code(e)] || "request-failed");
// argv[2] "manual" (hosted, where the probe runs outside the app's network): a redirect is never followed.
fetch(u, { signal: AbortSignal.timeout(5000), redirect: process.argv[2] === "manual" ? "manual" : "follow" })
  .then(async (r) => {
    // Hosted, a redirect isn't followed, so it proves nothing: a failed probe.
    if (r.status >= 400 || (process.argv[2] === "manual" && r.status >= 300)) return process.stdout.write("HTTP " + r.status, () => process.exit(2));
    let c = null;
    // ignore: a body that isn't JSON reads as none
    try { const j = JSON.parse((await r.text()).slice(0, 200000)); c = j && j.checks !== undefined ? j.checks : null; } catch {}
    process.stdout.write(JSON.stringify(c) ?? "null", () => process.exit(0));
  })
  .catch((e) => process.stdout.write("PROBE " + cls(e) + "\n", () => process.exit(1)));
