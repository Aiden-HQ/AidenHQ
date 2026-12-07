request().then(async (s) => {
  const r = JSON.parse(s);
  try {
    const res = await fetch(r.url, { method: r.method, headers: r.headers, body: r.body, redirect: "manual", signal: AbortSignal.timeout(r.timeout || VARS.timeoutMs) });
    const t = await res.text();
    process.stdout.write(JSON.stringify({
      status: res.status,
      headers: (() => { const h = Object.create(null); for (const [k, v] of res.headers) { (h[k] ??= []).push(String(v).slice(0, 8192)); } return h; })(),
      body: t.slice(0, VARS.bodyCap * 2),
    }));
  } catch (e) {
    process.stdout.write(JSON.stringify({ status: 0, headers: {}, body: String((e && e.message) || e) }));
  }
});
