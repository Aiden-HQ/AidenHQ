import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

// An OIDC provider on loopback (https when `tls` is given): discovery, authorize (it signs in whoever `next` names at once), a single-use
// code exchange with PKCE S256 and Basic client auth, and RS256 ID tokens.
export function fakeIssuer(o: { clientId: string; clientSecret: string }, tls?: { key: string; cert: string }) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };
  const codes = new Map<string, { nonce: string; challenge: string; redirect: string }>();
  // Who the next authorize signs in, and what its ID token claims.
  const next: { sub: string; iss?: string; amr?: string[]; acr?: string | number } = { sub: "owner-sub" };
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const idToken = (issuer: string, nonce: string) => {
    const now = Math.floor(Date.now() / 1000);
    const body = `${b64({ alg: "RS256", kid: "k1", typ: "JWT" })}.${b64({ iss: next.iss ?? issuer, sub: next.sub, aud: o.clientId, iat: now, exp: now + 300, nonce, ...(next.amr ? { amr: next.amr } : {}), ...(next.acr !== undefined ? { acr: next.acr } : {}) })}`;
    return `${body}.${sign("sha256", Buffer.from(body), privateKey).toString("base64url")}`;
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    ...(tls ? { tls } : {}),
    async fetch(req) {
      const url = new URL(req.url);
      const issuer = url.origin;
      if (url.pathname === "/.well-known/openid-configuration") {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
          token_endpoint_auth_methods_supported: ["client_secret_basic"],
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (url.pathname === "/jwks") return Response.json({ keys: [jwk] });
      if (url.pathname === "/authorize") {
        const q = url.searchParams;
        const code = randomBytes(12).toString("base64url");
        codes.set(code, { nonce: q.get("nonce") ?? "", challenge: q.get("code_challenge") ?? "", redirect: q.get("redirect_uri") ?? "" });
        const back = new URL(q.get("redirect_uri") ?? "");
        back.searchParams.set("code", code);
        back.searchParams.set("state", q.get("state") ?? "");
        return Response.redirect(back.toString(), 302);
      }
      if (url.pathname === "/token" && req.method === "POST") {
        const f = new URLSearchParams(await req.text());
        // RFC 6749 2.3.1: Basic credentials are form-encoded first.
        const basic = Buffer.from((req.headers.get("authorization") ?? "").replace(/^Basic /, ""), "base64").toString().split(":").map(decodeURIComponent).join(":");
        const code = f.get("code") ?? "";
        const c = codes.get(code);
        codes.delete(code);
        const verifier = createHash("sha256").update(f.get("code_verifier") ?? "").digest("base64url");
        if (basic !== `${o.clientId}:${o.clientSecret}` || !c || c.challenge !== verifier || c.redirect !== f.get("redirect_uri")) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        return Response.json({ access_token: randomBytes(12).toString("hex"), token_type: "Bearer", expires_in: 300, id_token: idToken(issuer, c.nonce) });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return { url: server.url.origin, next, stop: () => server.stop(true) };
}
