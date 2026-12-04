const fs = require("fs"), net = require("net");
const v4 = (h) => [6, 4, 2, 0].map((i) => parseInt(h.slice(i, i + 2), 16)).join(".");
const v6 = (h) => {
  const b = [];
  for (let w = 0; w < 4; w++) for (let i = 6; i >= 0; i -= 2) b.push(parseInt(h.slice(w * 8 + i, w * 8 + i + 2), 16));
  if (b.slice(0, 10).every((x) => !x) && b[10] === 255 && b[11] === 255) return b.slice(12).join(".");
  const g = [];
  for (let i = 0; i < 16; i += 2) g.push(((b[i] << 8) | b[i + 1]).toString(16));
  return g.join(":");
};
const canon = (a) => (String(a).includes(":") ? new URL("http://[" + a + "]").hostname.slice(1, -1) : String(a));
const raw = (host, port) => new Promise((done) => {
  let got = "";
  const end = (r) => { s.destroy(); done(r); };
  const s = net.connect({ host, port, timeout: VARS.portProbeMs });
  s.on("connect", () => s.write("GET / HTTP/1.0\r\n\r\n"));
  s.on("data", (d) => { got += d; if (got.length >= 5) end(got.startsWith("HTTP/") ? "http" : "banner"); });
  s.on("timeout", () => end(got ? "banner" : "silent"));
  s.on("end", () => end(got ? (got.startsWith("HTTP/") ? "http" : "banner") : "closed"));
  s.on("error", (e) => end(e.code === "ECONNREFUSED" ? "refused" : got ? "banner" : "silent"));
});
// A well-formed TLS 1.2 ClientHello (TLS 1.3 versions offered, x25519 and P-256 key shares, the TLS 1.3 suites): a real TLS
// server answers with a handshake record, while a server that only speaks its own protocol hangs up or reads a nonsense
// length, as a database does. Built field by field so no length can drift out of step.
const HELLO = (() => {
  const u8 = (...a) => Buffer.from(a.flat());
  const u16 = (n) => u8(n >> 8, n & 0xff);
  const u24 = (n) => u8(n >> 16, (n >> 8) & 0xff, n & 0xff);
  const vec16 = (items) => { const b = Buffer.concat(items); return Buffer.concat([u16(b.length), b]); };
  const ext = (type, body) => Buffer.concat([u16(type), u16(body.length), body]);
  const share = (group, key) => Buffer.concat([u16(group), u16(key.length), key]);
  const point = Buffer.concat([u8(4), Buffer.alloc(64, 9)]); // an uncompressed P-256 point: well-formed for any server
  const exts = Buffer.concat([
    ext(0x002b, Buffer.concat([u8(4), u16(0x0304), u16(0x0303)])),            // supported_versions: TLS 1.3, 1.2
    ext(0x000a, vec16([u16(0x001d), u16(0x0017)])),                          // supported_groups: x25519, P-256
    ext(0x000d, vec16([u16(0x0403), u16(0x0401), u16(0x0503), u16(0x0501)])), // signature_algorithms
    ext(0x0033, vec16([share(0x001d, Buffer.alloc(32, 9)), share(0x0017, point)])), // key_share
  ]);
  const body = Buffer.concat([
    u16(0x0303), Buffer.alloc(32, 7), u8(0),
    vec16([u16(0x1301), u16(0x1302), u16(0x1303), u16(0xc02f), u16(0xc030)]),
    u8(1), u8(0), u16(exts.length), exts,
  ]);
  const hs = Buffer.concat([u8(1), u24(body.length), body]);
  return Buffer.concat([u8(0x16), u16(0x0301), u16(hs.length), hs]);
})();
const tlsLook = (host, port) => new Promise((done) => {
  let got = Buffer.alloc(0), finished = false;
  // A TLS record content type (change_cipher_spec, alert, handshake, application_data) in answer to a hello is TLS evidence,
  // even truncated; a type byte followed by something other than a 0x03 version is not. A first byte of 0x15 alone is not
  // read as a plain banner: a listener that begins a TLS record and hangs up could serve HTTPS, so it stays hard.
  const verdict = () => {
    if (!got.length || ![0x14, 0x15, 0x16, 0x17].includes(got[0])) return "no";
    return got.length < 2 || got[1] === 0x03 ? "tls" : "no";
  };
  const end = () => { if (finished) return; finished = true; s.destroy(); done(verdict()); };
  const s = net.connect({ host, port, timeout: VARS.portProbeMs });
  s.on("connect", () => s.write(HELLO));
  s.on("data", (d) => { got = Buffer.concat([got, d]); end(); });
  s.on("timeout", end); s.on("end", end); s.on("error", end);
});
let s = "";
process.stdin.on("data", (c) => (s += c)).on("end", async () => {
  const r = JSON.parse(s);
  const proc = r.proc ?? "/proc";
  // Hosted (kube-runtime.ts scan): the pod's address only, from outside it, and every listener (no fd table to hold them).
  const wild = r.loopback === false ? r.ips : ["127.0.0.1", ...r.ips];
  const held = new Set(), denied = [];
  for (const p of fs.readdirSync(proc)) {
    if (!/^\d+$/.test(p)) continue;
    let fds;
    // A process that exited is gone; any other unreadable fd table is listed (a scan as its own uid reads it).
    try { fds = fs.readdirSync(proc + "/" + p + "/fd"); } catch (e) { if (e.code !== "ENOENT" && e.code !== "ESRCH") denied.push(p); continue; }
    for (const f of fds) {
      let t;
      try { t = fs.readlinkSync(proc + "/" + p + "/fd/" + f); } catch { continue; }
      const m = /^socket:\[(\d+)\]$/.exec(t);
      if (m) held.add(m[1]);
    }
  }
  const sockets = new Map();
  const add = (port, host, listening) => { const k = host + " " + port; if (!sockets.has(k) || listening) sockets.set(k, { port, host, listening }); };
  for (const [f, dec] of [[proc + "/net/tcp", v4], [proc + "/net/tcp6", v6]]) {
    let t = "";
    try { t = fs.readFileSync(f, "utf8"); } catch { continue; }
    for (const l of t.split("\n").slice(1)) {
      const c = l.trim().split(/\s+/);
      if (c[3] !== "0A" || !(r.all || held.has(c[9]))) continue;
      const [hex, ph] = c[1].split(":");
      const addr = dec(hex), port = parseInt(ph, 16);
      if (addr === "127.0.0.11" || (r.loopback === false && (addr.startsWith("127.") || addr === "0:0:0:0:0:0:0:1"))) continue;
      if (addr === "0.0.0.0" || addr === "0:0:0:0:0:0:0:0") for (const h of [...wild, ...(addr.includes(":") && r.loopback !== false ? ["::1"] : [])]) add(port, h, true);
      else if (r.loopback !== false || r.ips.map(canon).includes(canon(addr))) add(port, addr, true); // hosted: only the pod's own address
    }
  }
  const listening = new Set([...sockets.values()].map((x) => x.port));
  for (const port of r.ports) if (!listening.has(port)) for (const h of wild) add(port, h, false);
  const out = [];
  for (const k of [...sockets.values()].sort((a, b) => a.port - b.port)) {
    const base = "http://" + (k.host.includes(":") ? "[" + k.host + "]" : k.host) + ":" + k.port;
    const statuses = [];
    for (const p of r.probes) {
      let status = 0;
      try {
        const res = await fetch(base + p.path, { method: p.method, headers: p.headers, redirect: "manual", signal: AbortSignal.timeout(VARS.portProbeMs) });
        status = res.status;
        await res.body?.cancel();
      // ignore: a failed probe leaves its status unset
      } catch {}
      statuses.push(status);
    }
    const plain = statuses.some((x) => x) ? {} : { raw: await raw(k.host, k.port) };
    const tls = r.tls && !statuses.some((x) => x) ? { tls: await tlsLook(k.host, k.port) } : {};
    out.push({ ...k, statuses, ...plain, ...tls });
  }
  process.stdout.write(JSON.stringify({ sockets: out, denied }));
});
