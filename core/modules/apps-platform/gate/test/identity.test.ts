import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { exportJWK, SignJWT } from "jose";
import { KeysUnavailable, keySet, verifyFront, type FrontDoor } from "../src/identity.ts";

// A front door's signing keys outlive their key server by up to two hours (as legacy's gate kept them), then the gate says 503.

const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
const f: FrontDoor = { issuer: "https://front.example.com", jwksUrl: "https://front.example.com/jwks", alg: "ES256" };
const token = () => new SignJWT({ email: "a@x.test" }).setProtectedHeader({ alg: "ES256", kid: "k1" }).setIssuer(f.issuer).setAudience("aud").setExpirationTime("1h").sign(pair.privateKey);
const H = 3_600_000;

async function rig() {
  const jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256" }] };
  let up = true, calls = 0, clock = 1_000_000;
  const fetchImpl = (async () => {
    calls++;
    return up ? Response.json(jwks) : new Response("down", { status: 502 });
  }) as unknown as typeof fetch;
  return { keys: keySet(f.jwksUrl, { fetch: fetchImpl, now: () => clock }), down: () => (up = false), upAgain: () => (up = true), tick: (ms: number) => (clock += ms), calls: () => calls };
}

test("while the key server is down, cached keys stay valid for two hours from their load, then the answer is no verdict (503)", async () => {
  const r = await rig();
  expect(await verifyFront(await token(), "aud", f, r.keys)).toBe("a@x.test");
  r.down();
  // Past the hourly refresh, refetches fail and the last good set is used.
  r.tick(H + 1000);
  expect(await verifyFront(await token(), "aud", f, r.keys)).toBe("a@x.test");
  r.tick(H - 2000);
  expect(await verifyFront(await token(), "aud", f, r.keys)).toBe("a@x.test");
  // Two hours and a second after the last good load: no key is trusted.
  r.tick(2000);
  await expect(verifyFront(await token(), "aud", f, r.keys)).rejects.toBeInstanceOf(KeysUnavailable);
  // The key server back: the next request loads again.
  r.upAgain();
  r.tick(31_000);
  expect(await verifyFront(await token(), "aud", f, r.keys)).toBe("a@x.test");
});

test("keys never loaded and unreachable are no verdict; refetches are rate limited", async () => {
  const r = await rig();
  r.down();
  await expect(verifyFront(await token(), "aud", f, r.keys)).rejects.toBeInstanceOf(KeysUnavailable);
  const n = r.calls();
  await expect(verifyFront(await token(), "aud", f, r.keys)).rejects.toBeInstanceOf(KeysUnavailable);
  expect(r.calls()).toBe(n);
});

test("a token under an unknown kid is refused (after one refetch), not passed", async () => {
  const r = await rig();
  const other = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const forged = await new SignJWT({ email: "a@x.test" }).setProtectedHeader({ alg: "ES256", kid: "nope" }).setIssuer(f.issuer).setAudience("aud").setExpirationTime("1h").sign(other.privateKey);
  await expect(verifyFront(forged, "aud", f, r.keys)).rejects.not.toBeInstanceOf(KeysUnavailable);
});

test("a request that arrives while the first load is under way waits for it", async () => {
  const jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256" }] };
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const fetchImpl = (async () => {
    await gate;
    return Response.json(jwks);
  }) as unknown as typeof fetch;
  const keys = keySet(f.jwksUrl, { fetch: fetchImpl, now: () => 1 });
  const all = Promise.all([0, 1, 2].map(async () => verifyFront(await token(), "aud", f, keys)));
  release();
  expect(await all).toEqual(["a@x.test", "a@x.test", "a@x.test"]);
});

test("the key server's redirect is a failed refresh, never a source of keys", async () => {
  let init: RequestInit | undefined;
  const fetchImpl = (async (_u: unknown, i?: RequestInit) => {
    init = i;
    throw new TypeError("redirect mode is set to error");
  }) as unknown as typeof fetch;
  await expect(verifyFront(await token(), "aud", f, keySet(f.jwksUrl, { fetch: fetchImpl }))).rejects.toBeInstanceOf(KeysUnavailable);
  expect(init?.redirect).toBe("error");
});

test("requests under a key the issuer just rotated in all wait for the one refetch", async () => {
  const next = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const set = async (...ks: { kid: string; key: typeof pair.publicKey }[]) => ({ keys: await Promise.all(ks.map(async (k) => ({ ...(await exportJWK(k.key)), kid: k.kid, alg: "ES256" }))) });
  let body = await set({ kid: "k1", key: pair.publicKey });
  let release: (() => void) | undefined;
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    if (release === undefined && calls > 1) await new Promise<void>((r) => (release = r));
    return Response.json(body);
  }) as unknown as typeof fetch;
  let clock = 0;
  const keys = keySet(f.jwksUrl, { fetch: fetchImpl, now: () => clock });
  expect(await verifyFront(await token(), "aud", f, keys)).toBe("a@x.test");
  body = await set({ kid: "k1", key: pair.publicKey }, { kid: "k2", key: next.publicKey });
  clock += 60_000;
  const rotated = () => new SignJWT({ email: "b@x.test" }).setProtectedHeader({ alg: "ES256", kid: "k2" }).setIssuer(f.issuer).setAudience("aud").setExpirationTime("1h").sign(next.privateKey);
  const all = Promise.all([0, 1, 2].map(async () => verifyFront(await rotated(), "aud", f, keys)));
  while (release === undefined) await new Promise((r) => setTimeout(r, 1));
  release();
  expect(await all).toEqual(["b@x.test", "b@x.test", "b@x.test"]);
  expect(calls).toBe(2);
});
