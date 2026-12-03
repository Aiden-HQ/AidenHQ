setTimeout(() => out({ error: "render timed out (40 s)" }), 40000);
let s = "";
process.stdin.on("data", (c) => (s += c)).on("end", async () => {
  try {
    const r = JSON.parse(s);
    await ab("open"); // the launch, on about:blank
    const dt = await devtools();
    await guard(dt, r.headers || {}, new URL(r.url).origin); // the read-only guard holds for every view; headers only add the identity
    const status = [];
    const main = await tab(dt, ["Network", "Page"]);
    dt.on["Network.responseReceived"] = (p) => { if (p.type === "Document" && p.frameId === main) status.push(p.response.status); };
    await ab("set", "viewport", String(r.width), String(r.width < 600 ? 844 : 900));
    const t0 = Date.now();
    let timed_out = false;
    try {
      await ab("open", r.url); // to the load event, within 20 s
      timed_out = !(await settled(Math.max(1000, 20000 - (Date.now() - t0))));
    } catch (e) {
      if (timedOut(e)) timed_out = true;
      else return out({ error: line(e) });
    }
    if (timed_out) await within(ab("eval", "window.stop()"), 2000, null);
    const url = (await within(ab("get", "url"), 2000, {})).url || "about:blank";
    if (!status.length && url === "about:blank") return out({ error: "the page didn't answer within 20 s" });
    const tree = await within(ab("snapshot"), 6000, {});
    const snap = String(tree.snapshot || "").replace(/ \[ref=e\d+\]/g, "").replace(/, ref=e\d+\]/g, "]").replace(/\[ref=e\d+, /g, "[");
    const cap = VARS.snapshotCap;
    const o = { status: status.length ? status[status.length - 1] : 0, url, title: (await within(ab("get", "title"), 2000, {})).title || "", timed_out, snapshot: snap.slice(0, cap), truncated: snap.length > cap };
    if (r.screenshot && (await within(ab("screenshot", "/tmp/view.png"), 8000, null))) o.png = readFileSync("/tmp/view.png").toString("base64");
    out(o);
  } catch (e) {
    out({ error: line(e) });
  }
});
