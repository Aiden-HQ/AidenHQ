import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, it } from "bun:test";
import { createEngine, type Deps, GATE_PENDING, STOPPED_OPEN, STOPPED_UNCONFIRMED, TEARDOWN_FAILED } from "../src/deploy.js";
import { NO_SIGN_IN, PlatformFault, judgePage, probeResult } from "../src/checks.js";
import { previewApp } from "../src/previews.js";
import { parseApp } from "../src/registry.js";
import { openStore } from "../src/store.js";

const app = (o: object = {}) => parseApp({ name: "demo", repo: "example-org/x", owner: "a", description: "d", ...o });

// Fake docker: `config` returns a minimal compose file, `up` marks the checked-out sha as running. Health is true for "good" shas.
function setup(good: string[], check?: Deps["check"], identity?: Deps["identity"], o: { secretsDir?: string; log?: Deps["log"] } = {}) {
  const st = { out: "", running: "", downFails: false, downFailsTimes: 0, broken: new Set<string>(), exposed: 0, order: [] as string[], deployed: [] as { app: string; id: number; sha: string }[] };
  const t = { now: 0 };
  const src = mkdtempSync(`${tmpdir()}/src-`);
  writeFileSync(`${src}/compose.yaml`, "services:\n  web:\n    image: x\n");
  const store = openStore(":memory:");
  const engine = createEngine({
    store,
    appsData: mkdtempSync(`${tmpdir()}/apps-`),
    secretsDir: o.secretsDir ?? "/none",
    hostSecretsDir: "/none",
    identityKeysHostFile: "/none/keys.json", tailnetNode: () => true,
    exec: async (args) => {
      if (args.includes("config")) return '{"services":{"web":{"image":"x"}}}';
      if (args.includes("down") && (st.downFails || st.downFailsTimes > 0)) { if (st.downFailsTimes > 0) st.downFailsTimes--; st.order.push("down"); throw new Error("docker compose down failed"); }
      if (args.includes("down")) st.order.push("down");
      if (args.includes("up") && st.broken.has(st.out)) throw new Error("docker compose up failed");
      if (args.includes("up")) st.running = st.out;
      return "";
    },
    checkout: async (_a, sha) => ((st.out = sha ?? "newsha"), { sha: st.out, dir: src }),
    probe: async () => ({ ok: good.includes(st.running), ms: 1 }),
    check,
    identity,
    expose: async () => { st.exposed++; st.order.push("expose"); },
    deployed: async (a, e) => void st.deployed.push({ app: a.name, ...e }),
    log: o.log,
    now: () => t.now,
    sleep: async (ms) => void (t.now += ms),
  });
  return { engine, st, store };
}

describe("deploy engine", () => {
  it("rolls back a bad deploy to the previous sha", async () => {
    const { engine, st } = setup(["v1"]);
    await engine.deploy(app(), { sha: "v1", by: "t" });
    expect(await engine.deploy(app(), { sha: "v2", by: "t" })).toMatchObject({ sha: "v2", status: "rolled_back", previous: "v1" });
    expect(st.running).toBe("v1");
  });
  it("a healthy deploy says app.deployed once per deploy row; a rolled-back one, a rollback and a redeploy's retry don't double it", async () => {
    const { engine, st } = setup(["v1", "v3"]);
    await engine.deploy(app(), { sha: "v1", by: "t" });
    await engine.deploy(app(), { sha: "v2", by: "t" }); // rolled back: no event, nor for its auto-rollback
    await engine.deploy(app(), { sha: "v3", by: "t" });
    await engine.rollback(app(), { by: "t" });
    await engine.deploy(app(), { sha: "v3", by: "t" }); // the same sha again: its own row, its own event
    expect(st.deployed.map((e) => e.sha)).toEqual(["v1", "v3", "v3"]);
    expect(new Set(st.deployed.map((e) => e.id)).size).toBe(3);
  });
  it("a healthy deploy that answers without the platform's sign-in is rolled back, and says so; a probe that can't run fails too", async () => {
    let st!: { running: string };
    const r0 = setup(["v1", "v2", "v3"], undefined, async () => {
      if (st.running === "v3") throw new Error("docker trouble");
      return probeResult("identity", "/", st.running === "v2" ? [{ hard: true, verdict: "open", what: NO_SIGN_IN }] : []);
    });
    st = r0.st;
    await r0.engine.deploy(app(), { sha: "v1", by: "t" });
    const r = await r0.engine.deploy(app(), { sha: "v2", by: "t" });
    expect(r).toMatchObject({ status: "rolled_back", previous: "v1" });
    expect(r.checks?.find((c) => c.probe === "identity")?.findings[0]?.what).toBe(NO_SIGN_IN);
    expect(st.running).toBe("v1");
    expect(await r0.engine.deploy(app(), { sha: "v3", by: "t" })).toMatchObject({ status: "rolled_back" });
  });
  it("a manual rollback to a commit that answers without sign-in stops it and never targets it again", async () => {
    let open = false;
    const r0 = setup(["v1", "v2"], undefined, async () => probeResult("identity", "/", open ? [{ hard: true, verdict: "open", what: NO_SIGN_IN }] : []));
    await r0.engine.deploy(app(), { sha: "v1", by: "t" });
    await r0.engine.deploy(app(), { sha: "v2", by: "t" });
    open = true; // v1 predates the gate: it answers without sign-in now
    const synced = r0.st.exposed;
    const r = await r0.engine.rollback(app(), { by: "t" });
    expect(r).toMatchObject({ sha: "v1", status: "failed", stopped: STOPPED_OPEN });
    // The stop is confirmed, so nothing runs: the app is not published, and the edge is re-read now rather than on a tick.
    expect(r0.store.publishable("demo")).toBe(false);
    expect(r0.st.exposed).toBe(synced + 1);
    await expect(r0.engine.rollback(app(), { by: "t" })).rejects.toThrow(/no previous good deploy/);
  });
  it("a rollback target whose down failed stays healthy history and says the teardown failed", async () => {
    let open = false;
    const r0 = setup(["v1", "v2"], undefined, async () => probeResult("identity", "/", open ? [{ hard: true, verdict: "open", what: NO_SIGN_IN }] : []));
    await r0.engine.deploy(app(), { sha: "v1", by: "t" });
    await r0.engine.deploy(app(), { sha: "v2", by: "t" });
    open = true; // v1 predates the gate: it answers without sign-in now
    r0.st.downFails = true;
    const synced = r0.st.exposed;
    const r = await r0.engine.rollback(app(), { by: "t" });
    expect(r).toMatchObject({ sha: "v1", status: "failed", stopped: `${STOPPED_OPEN}; ${TEARDOWN_FAILED}` });
    expect(r0.store.goodDeploys("demo").find((g) => g.sha === "v1")?.status).toBe("healthy");
    expect(r0.store.goodDeploys("demo").find((g) => g.sha === "v1")?.disqualified).toBe(1); // found open: never a target again
    expect(r0.store.running("demo")).toBe("v1"); // the failed down may still be serving it
    // A failed down may leave v1 serving, and v2's healthy row proves nothing about what is up: the route is withdrawn,
    // whatever else is in the history, until a deploy records healthy again.
    expect(r0.store.publishable("demo")).toBe(false);
    expect(r0.store.withheld("demo")).toBe(TEARDOWN_FAILED);
    expect(r0.st.exposed).toBe(synced + 1); // the deploy asked the edge to sync right away
    // A later healthy deploy proves what is up and serves again.
    r0.st.downFails = false;
    open = false;
    await r0.engine.deploy(app(), { sha: "v3", by: "t" });
    expect(r0.store.withheld("demo")).toBeUndefined();
    expect(r0.store.publishable("demo")).toBe(true);
  });
  it("a healthy deploy that lifts a teardown hold republishes the app in the same call", async () => {
    const { engine, st, store } = setup(["v1", "v2"]);
    await engine.deploy(app(), { sha: "v1", by: "t" });
    store.withhold("demo", TEARDOWN_FAILED, 1); // a failed teardown left what is up unproven
    expect(store.publishable("demo")).toBe(false);
    expect(store.unwithhold("demo")).toBe(true); // a hold was there, so the caller re-reads the edge
    expect(store.unwithhold("demo")).toBe(false); // nothing left to lift, so no further sync is claimed
    store.withhold("demo", TEARDOWN_FAILED, 2);
    const synced = st.exposed;
    await engine.deploy(app(), { sha: "v2", by: "t" }); // healthy: the proof of what is up
    expect(store.withheld("demo")).toBeUndefined();
    expect(st.exposed).toBeGreaterThanOrEqual(synced + 1); // the edge was re-read when the hold lifted
    expect(store.publishable("demo")).toBe(true);
  });
  it("a target found open with a failed down is not re-admitted by a later health-only rollback", async () => {
    let open = false;
    let st!: { running: string };
    const r0 = setup(["v1", "v2"], undefined, async () => {
      return probeResult("identity", "/", open && st.running === "v1" ? [{ hard: true, verdict: "open", what: NO_SIGN_IN }] : []);
    });
    st = r0.st;
    await r0.engine.deploy(app(), { sha: "v1", by: "t" });
    await r0.engine.deploy(app(), { sha: "v2", by: "t" });
    open = true;
    r0.st.downFails = true;
    await r0.engine.rollback(app(), { by: "t" }); // v1 found open; its down failed
    open = false;
    r0.st.downFails = false;
    const r = await r0.engine.deploy(app(), { sha: "v3", by: "t" }); // v3 fails health only, so no identity re-probe
    expect(r).toMatchObject({ sha: "v3", status: "rolled_back", previous: "v2" });
    expect(st.running).toBe("v2");
  });
  it("a probe that cannot run leaves the healthy rollback target serving, and the next attempt re-probes it", async () => {
    let armed = false;
    let unconfirmed = true;
    let st!: { running: string };
    // A probe that never got an answer (a timeout, no route to the container): a platform fault, not a finding about the app.
    const unconfirmedId = () => probeResult("identity", "/", [{ hard: true, verdict: "unconfirmed", what: "couldn't confirm the app refuses requests without the platform's sign-in: GET / got no answer" }]);
    const r0 = setup(["v1", "v2", "v3"], undefined, async () => {
      if (!armed) return probeResult("identity", "/", []); // v1's own deploy
      if (st.running === "v1") return unconfirmed ? unconfirmedId() : probeResult("identity", "/", []); // the rollback target, before and after its probe recovers
      return probeResult("identity", "/", [{ hard: true, verdict: "open", what: NO_SIGN_IN }]); // v2 and v3 are refused
    });
    st = r0.st;
    await r0.engine.deploy(app(), { sha: "v1", by: "t" });
    armed = true;
    const r = await r0.engine.deploy(app(), { sha: "v2", by: "t" });
    expect(r.status).toBe("failed");
    expect(r.stopped).toBeUndefined(); // nothing that passed health is torn down for a probe that could not run
    expect(r.previous).toBeUndefined();
    expect(r0.store.running("demo")).toBe("v1"); // the target is still the running revision
    expect(r0.store.recentDeploys("demo").filter((d) => d.by === "auto-rollback")).toHaveLength(0); // never recorded healthy
    const target = r0.store.goodDeploys("demo").find((g) => g.sha === "v1");
    expect(target?.status).toBe("healthy");
    expect(target?.disqualified).toBeFalsy(); // a probe that couldn't run proves nothing about the target
    // The probe recovers: another refused commit rolls back to the same target, probed again and accepted this time.
    unconfirmed = false;
    expect(await r0.engine.deploy(app(), { sha: "v3", by: "t" })).toMatchObject({ sha: "v3", status: "rolled_back", previous: "v1" });
  });
  // The identity scan's Docker path broke (a one-shot the socket proxy couldn't carry). That is the platform's,
  // not the app's: the deploy is neither failed nor passed, no deploy_failed incident follows, and the rollback target is
  // not accepted as healthy on a probe that proved nothing.
  it("a platform-faulted identity probe records unknown, opens no incident, and does not leave the unverified commit serving", async () => {
    // The fault is the platform's and transient: it hits v3's probe, and v2's re-probe after the restore answers normally.
    let faulted = false, calls = 0;
    const r0 = setup(["v1", "v2", "v3"], undefined, async () => {
      if (!faulted) return probeResult("identity", "/", []);
      if (++calls > 1) return probeResult("identity", "/", []); // the restore's re-probe answers; v3's own probe faulted
      throw new PlatformFault("the identity probe couldn't run: docker ps failed: empty stdout");
    });
    // Two healthy commits go out, then the platform's gate breaks and a third (v3) deploys on top.
    await r0.engine.deploy(app(), { sha: "v1", by: "t" });
    await r0.engine.deploy(app(), { sha: "v2", by: "t" });
    faulted = true;
    const r = await r0.engine.deploy(app(), { sha: "v3", by: "t" });
    // v3 is up and its pages pass, but the security gate never ran. Fail closed: v3 did not stay running (an app that
    // `connects` here reaches it on the shared network, behind any edge hold), and the previous commit — whose own deploy
    // passed the gate — is restored and served.
    expect(r).toMatchObject({ sha: "v3", status: "unknown", previous: "v2" });
    const id = r.checks?.find((c) => c.probe === "identity");
    expect(id?.ok).toBe(false); // never a pass
    expect(id?.fault).toBeTruthy();
    expect(id?.findings).toEqual([{ hard: false, verdict: "fault", what: expect.stringContaining("not checked: the identity probe couldn't run") }]);
    expect(r0.store.openIncident("demo")).toBeUndefined(); // no deploy_failed (or any) incident for the fault
    expect(r0.store.running("demo")).toBe("v2"); // the gate-verified commit runs, not the unverified one
    // An unknown row is no healthy record of v3: not a rollback target, no app.deployed. v2's restore passed a fresh probe and
    // is recorded healthy for what runs, on top of its earlier record.
    expect(r0.store.goodDeploys("demo").map((g) => g.sha)).toEqual(["v2", "v2", "v1"]);
    expect(r0.st.deployed.map((e) => e.sha)).toEqual(["v1", "v2"]);
    expect(r0.store.withheld("demo")).toBeUndefined();
    expect(r0.store.publishable("demo")).toBe(true);

    // The manual rollback path sees the same fault: the target that passed health is not accepted as healthy on a probe
    // that proved nothing, and an unverified revision may not run, so it is stopped rather than left reachable, though not
    // disqualified. Nothing is recorded healthy for it. (Stop v2 first so the rollback targets v1, whose own deploy passed
    // the gate but whose probe now can't run.)
    r0.st.running = "";
    calls = 0; // the platform's probe fails again for this rollback
    const back = await r0.engine.rollback(app(), { by: "t" });
    expect(back.status).toBe("unknown"); // not failed: healthy history must not make the health loop probe a deliberate stop
    expect(back.stopped).toBeUndefined(); // the stop confirmed; `stopped` carries only a failed teardown
    expect(r0.store.running("demo")).toBeUndefined(); // the unverified target is not left serving
    expect(r0.store.goodDeploys("demo").find((g) => g.sha === "v1")?.disqualified).toBeFalsy();
    expect(r0.store.recentDeploys("demo").filter((d) => d.by === "auto-rollback")).toHaveLength(0); // never recorded healthy
    expect(r0.store.withheld("demo")).toBe(GATE_PENDING);
    expect(r0.store.publishable("demo")).toBe(false);
  });

  // A rollback target recorded healthy before the identity gate existed carries no `gate`: health alone must not restore it
  // into service when the new revision's probe faults. Nothing unverified runs; nothing verified is recorded for it.
  it("a platform fault that persists stops everything and withholds the routes", async () => {
    let faulted = false;
    const r0 = setup(["v1", "v2"], undefined, async () => {
      if (faulted) throw new PlatformFault("the identity probe couldn't run: docker ps failed: empty stdout");
      return probeResult("identity", "/", []);
    });
    await r0.engine.deploy(app(), { sha: "v1", by: "t" });
    faulted = true;
    const r = await r0.engine.deploy(app(), { sha: "v2", by: "t" });
    // The restore cannot be verified either: nothing stays up, no incident, routes withheld.
    expect(r).toMatchObject({ sha: "v2", status: "unknown" });
    expect(r.previous).toBeUndefined();
    expect(r0.store.running("demo")).toBeUndefined();
    expect(r0.store.openIncident("demo")).toBeUndefined();
    expect(r0.store.withheld("demo")).toBe(GATE_PENDING);
    expect(r0.store.publishable("demo")).toBe(false);
  });

  // The first teardown fails, so the previous revision is restored into containers the failed `down` may have left behind.
  // Its own re-probe faults too: the restore is not verified, so the teardown is attempted again after it. A failed first
  // teardown must not stand in for that second attempt, or the unverified container keeps running on the shared network.
  it("stops the restored revision even when the initial teardown failed", async () => {
    let faulted = false;
    // The previous commit's own deploy passed the gate; from then on every probe faults (so the restore is unverified too).
    const r0 = setup(["v1", "v2"], undefined, async () => {
      if (faulted) throw new PlatformFault("the identity probe couldn't run: docker ps failed: empty stdout");
      return probeResult("identity", "/", []);
    });
    await r0.engine.deploy(app(), { sha: "v1", by: "t" });
    faulted = true;
    // The initial teardown fails, so the failed `down` may still be serving; the restore's `up` then fails as well, so
    // nothing here is known to have started. The teardown must be attempted again after the restore anyway; a failure of
    // either earlier step must not stand in for it, or an unverified container is left on the shared network.
    r0.st.downFailsTimes = 1;
    r0.st.broken.add("v1");
    const r = await r0.engine.deploy(app(), { sha: "v2", by: "t" });
    expect(r).toMatchObject({ sha: "v2", status: "unknown" });
    expect(r.stopped).toBeUndefined(); // the second teardown ran and confirmed the stop
    expect(r0.store.running("demo")).toBeUndefined(); // not left running behind the failed first teardown
    expect(r0.store.openIncident("demo")).toBeUndefined();
    expect(r0.store.publishable("demo")).toBe(false);
  });

  // The existing route must be withdrawn before the (possibly slow) teardown, so it never reaches the unverified
  // replacement while that stops: both the automatic and the manual rollback paths withheld only after `halt()`.
  it("withholds the routes before awaiting a faulted rollback target's teardown", async () => {
    // v2 passes health but answers without sign-in (a hard check failure, so it is rolled back to v1); v1's own re-probe
    // then faults. The route must be withdrawn before the (possibly slow) `down` is awaited, not after it.
    let armed = false;
    let probe = 0;
    const r0 = setup(["v1", "v2"], undefined, async () => {
      if (!armed) return probeResult("identity", "/", []); // v1's own deploy passed the gate
      // v2's identity check says open; the rollback target v1's probe cannot run.
      return ++probe === 1
        ? probeResult("identity", "/", [{ hard: true, verdict: "open", what: NO_SIGN_IN }])
        : Promise.reject(new PlatformFault("the identity probe couldn't run: docker ps failed: empty stdout"));
    });
    await r0.engine.deploy(app(), { sha: "v1", by: "t" });
    armed = true;
    r0.st.order.length = 0; // only this deploy's calls
    const r = await r0.engine.deploy(app(), { sha: "v2", by: "t" });
    expect(r.stopped).toBeUndefined(); // the stop confirmed
    // The edge was read (withheld) before the `down` that stops the unverified restore was awaited.
    const exposeAt = r0.st.order.lastIndexOf("expose");
    const downAt = r0.st.order.lastIndexOf("down");
    expect(exposeAt).toBeGreaterThanOrEqual(0);
    expect(downAt).toBeGreaterThan(exposeAt);
    expect(r0.store.running("demo")).toBeUndefined(); // the unverified target was stopped
  });

  it("a gate fault does not restore a pre-gate healthy record into service", async () => {
    let faulted = false;
    const r0 = setup(["v1", "v2"], undefined, async () => {
      if (faulted) throw new PlatformFault("the identity probe couldn't run: docker ps failed: empty stdout");
      return probeResult("identity", "/", []);
    });
    // A healthy record from before this column existed: status healthy, `gate` unset.
    r0.store.addDeploy({ app: "demo", sha: "v1", images_json: "[]", by: "auto-deploy", at: 0, status: "healthy", detail: "" });
    r0.st.deployed.length = 0;
    faulted = true;
    const r = await r0.engine.deploy(app(), { sha: "v2", by: "t" });
    expect(r).toMatchObject({ sha: "v2", status: "unknown" });
    expect(r.previous).toBeUndefined(); // v1 is not gate-verified, so it is not restored
    expect(r0.store.running("demo")).toBeUndefined(); // nothing unverified runs
    expect(r0.store.openIncident("demo")).toBeUndefined(); // still no incident: the platform's fault, not the app's
    expect(r0.store.withheld("demo")).toBe(GATE_PENDING);
    expect(r0.store.publishable("demo")).toBe(false);
  });
  it("a hard identity finding with no verdict is not accepted as a healthy rollback", async () => {
    let armed = false;
    let st!: { running: string };
    // identityPorts' own failures (a required port with no HTTP answer, an unreadable process) carry no verdict; they prove
    // nothing about the target, so they may never let it be recorded healthy.
    const noVerdict = () => probeResult("identity", "app:8080", [{ hard: true, what: "couldn't confirm the app refuses requests without the platform's sign-in: app:8080 on 127.0.0.1: couldn't confirm: no HTTP answer (silent)" }]);
    const r0 = setup(["v1", "v2"], undefined, async () => {
      if (!armed) return probeResult("identity", "/", []); // v1's own deploy
      if (st.running === "v1") return noVerdict(); // the rollback target cannot be probed
      return probeResult("identity", "/", [{ hard: true, verdict: "open", what: NO_SIGN_IN }]);
    });
    st = r0.st;
    await r0.engine.deploy(app(), { sha: "v1", by: "t" });
    armed = true;
    const r = await r0.engine.deploy(app(), { sha: "v2", by: "t" });
    expect(r).toMatchObject({ sha: "v2", status: "failed" });
    expect(r0.store.recentDeploys("demo").filter((d) => d.by === "auto-rollback")).toHaveLength(0); // never recorded healthy
    expect(r0.store.running("demo")).toBe("v1"); // left running (a platform fault), for the next attempt to probe
  });
  it("a rollback target that answers only errors is stopped, disqualified, and its route withdrawn at once", async () => {
    let armed = false;
    let st!: { running: string };
    // A 404/500 on every identity probe shows nothing about whether the app checks identity, but the target is not safe to serve.
    const erroredId = () => probeResult("identity", "/", [{ hard: true, verdict: "errored", what: "couldn't confirm the app refuses requests without the platform's sign-in: every request without a valid identity errored" }]);
    const r0 = setup(["v1", "v2"], undefined, async () => {
      if (!armed) return probeResult("identity", "/", []); // v1's own deploy
      if (st.running === "v1") return erroredId(); // the rollback target cannot be confirmed
      return probeResult("identity", "/", [{ hard: true, verdict: "open", what: NO_SIGN_IN }]); // v2 is refused
    });
    st = r0.st;
    await r0.engine.deploy(app(), { sha: "v1", by: "t" });
    armed = true;
    r0.st.downFails = true;
    const synced = r0.st.exposed;
    const r = await r0.engine.deploy(app(), { sha: "v2", by: "t" });
    expect(r).toMatchObject({ status: "failed", stopped: `${STOPPED_UNCONFIRMED}; ${TEARDOWN_FAILED}` });
    expect(r0.store.publishable("demo")).toBe(false); // nothing unverified stays routed
    expect(r0.store.goodDeploys("demo").find((g) => g.sha === "v1")?.disqualified).toBe(1); // never a target again
    expect(r0.st.exposed).toBe(synced + 1); // the edge was re-read at once, not left to the next reconcile tick
  });
  it("a rollback target that answers only errors is never chosen again by a later deploy or rollback", async () => {
    let armed = false;
    let st!: { running: string };
    const erroredId = () => probeResult("identity", "/", [{ hard: true, verdict: "errored", what: "couldn't confirm the app refuses requests without the platform's sign-in: every request without a valid identity errored" }]);
    const r0 = setup(["v1", "v2", "v3"], undefined, async () => {
      if (!armed) return probeResult("identity", "/", []); // v1's own deploy
      if (st.running === "v1") return erroredId(); // v1 answers every identity probe with an error
      return probeResult("identity", "/", [{ hard: true, verdict: "open", what: NO_SIGN_IN }]);
    });
    st = r0.st;
    await r0.engine.deploy(app(), { sha: "v1", by: "t" });
    armed = true;
    expect(await r0.engine.deploy(app(), { sha: "v2", by: "t" })).toMatchObject({ sha: "v2", status: "failed", stopped: STOPPED_UNCONFIRMED });
    // A confirmed stop puts v1 in the rolled_back history, so neither usableGood() nor rollbackTarget() can pick it again.
    expect(r0.store.recentDeploys("demo", 10).find((g) => g.sha === "v1")).toMatchObject({ status: "rolled_back", detail: expect.stringContaining(STOPPED_UNCONFIRMED) });
    // The next refused commit has no other good deploy to return to: nothing is started, and no stop/start cycle begins.
    const again = await r0.engine.deploy(app(), { sha: "v3", by: "t" });
    expect(again).toMatchObject({ sha: "v3", status: "failed" });
    expect(again.stopped).toBeUndefined(); // no target was started, so none was stopped either
    expect(r0.store.running("demo")).toBeUndefined();
    expect(r0.store.recentDeploys("demo", 20).filter((d) => d.sha === "v1" && d.by === "auto-rollback")).toHaveLength(0); // v1 was never re-applied
  });
  it("an unconfirmed identity check on a manual rollback target fails that attempt, and a later one re-probes it", async () => {
    let id = 0;
    let unconfirmed = true;
    // The probe throws, so the platform cannot say anything about the target either way: it stays up and is probed again.
    const r0 = setup(["v1", "v2"], undefined, async () => {
      if (++id >= 3 && unconfirmed) throw new Error("docker exec timed out");
      return probeResult("identity", "/", []);
    });
    await r0.engine.deploy(app(), { sha: "v1", by: "t" });
    await r0.engine.deploy(app(), { sha: "v2", by: "t" });
    const r = await r0.engine.rollback(app(), { by: "t" });
    expect(r.status).toBe("failed");
    expect(r.stopped).toBeUndefined(); // nothing that passed health is torn down for a probe that could not run
    expect(r0.store.running("demo")).toBe("v1"); // left serving, for the next attempt to probe
    expect(r0.store.goodDeploys("demo").find((g) => g.sha === "v1")?.disqualified).toBeFalsy();
    unconfirmed = false;
    expect(await r0.engine.rollback(app(), { by: "t" })).toMatchObject({ sha: "v1", status: "healthy" });
  });
  it("a disqualified newest target does not hide an older good rollback target", async () => {
    const { engine, store } = setup(["v1", "v2", "v3"]);
    await engine.deploy(app(), { sha: "v1", by: "t" });
    await engine.deploy(app(), { sha: "v2", by: "t" });
    await engine.deploy(app(), { sha: "v3", by: "t" });
    store.disqualify(store.goodDeploys("demo").find((g) => g.sha === "v3")!.id, "found open");
    const r = await engine.rollback(app(), { by: "t" });
    expect(r).toMatchObject({ sha: "v2", status: "healthy", previous: "v3" });
  });
  it("a rollback that could not start reports the teardown failure and keeps no previous revision", async () => {
    const { engine, st, store } = setup(["v1", "v2"]);
    await engine.deploy(app(), { sha: "v1", by: "t" });
    await engine.deploy(app(), { sha: "v2", by: "t" });
    st.broken.add("v1");
    st.downFails = true;
    const r = await engine.rollback(app(), { by: "t" });
    expect(r).toMatchObject({ sha: "v1", status: "build_failed", stopped: TEARDOWN_FAILED });
    expect(r.previous).toBeUndefined();
    expect(store.running("demo")).toBeUndefined();
    expect(store.lastDeploy("demo")?.detail).toContain(TEARDOWN_FAILED);
  });
  it("a failed preview whose compose down fails reports the teardown failure", async () => {
    const { engine, st, store } = setup([]);
    st.downFails = true;
    const r = await engine.preview(previewApp(app({ port: 8080 }), 1, 39100), "v1");
    expect(r).toMatchObject({ sha: "v1", ok: false, stopped: TEARDOWN_FAILED });
    expect(r.why).toContain(TEARDOWN_FAILED);
    expect(store.lastDeploy("demo-pr-1")?.detail).toContain(TEARDOWN_FAILED);
    expect(store.running("demo-pr-1")).toBe("v1");
  });
  it("a first deploy that never gets healthy is stopped, not looped", async () => {
    const { engine } = setup([]);
    expect((await engine.deploy(app(), { sha: "v1", by: "t" })).status).toBe("failed");
  });
  it("a first deploy whose compose down fails keeps the running row and records the teardown failure", async () => {
    const { engine, st, store } = setup([]);
    st.downFails = true;
    const r = await engine.deploy(app(), { sha: "v1", by: "t" });
    expect(r).toMatchObject({ status: "failed", stopped: TEARDOWN_FAILED });
    expect(store.running("demo")).toBe("v1");
    expect(store.lastDeploy("demo")?.detail).toContain(TEARDOWN_FAILED);
    expect(store.lastDeploy("demo")?.detail).not.toContain("stopped (no previous good deploy)");
  });

  it("refuses a stateful app without approval", async () => {
    const { engine } = setup(["v1"]);
    await expect(engine.deploy(app({ stateful: true }), { sha: "v1", by: "t" })).rejects.toThrow(/stateful/);
  });

  it("redeploys a stateful app at the commit it runs, never another, with its routes withheld until healthy", async () => {
    const good = ["v1"];
    const { engine, st, store } = setup(good);
    const a = app({ stateful: true });
    await engine.deploy(a, { sha: "v1", by: "t", allowStateful: true });
    // Not the running commit: refused under the lock, nothing checked out.
    st.out = "";
    await expect(engine.redeploy(a, { sha: "v0", by: "reconcile" })).rejects.toThrow(/runs v1, not v0/);
    expect(st.out).toBe("");
    expect(await engine.redeploy(a, { sha: "v1", by: "reconcile" })).toMatchObject({ sha: "v1", status: "healthy" });
    expect(store.withheld("demo")).toBeUndefined();
    // A failed redeploy rolls back to nothing: v1 stays what runs, and its routes stay withheld.
    good.length = 0;
    expect(await engine.redeploy(a, { sha: "v1", by: "reconcile" })).toMatchObject({ sha: "v1", status: "failed" });
    expect(st.running).toBe("v1");
    expect(store.withheld("demo")).toMatch(/anonymous setting is unverified/);
    expect(store.publishable("demo")).toBe(false);
  });

  it("a module app's missing declared secrets are generated in the vault, and a later deploy keeps the same values", async () => {
    const secretsDir = mkdtempSync(`${tmpdir()}/vault-`);
    const lines: { o: object; m: string }[] = [];
    const { engine } = setup(["v1", "v2"], undefined, undefined, { secretsDir, log: { info: (o, m) => void lines.push({ o, m }) } });
    const a = app({ name: "demo", module: "warehouse", owner: "app-maintainer", secrets: ["POSTGRES_PASSWORD", "READONLY_PASSWORD"] });
    expect(await engine.deploy(a, { sha: "v1", by: "t" })).toMatchObject({ sha: "v1", status: "healthy" });
    const file = (k: string) => `${secretsDir}/demo/${k}`;
    expect(readFileSync(file("POSTGRES_PASSWORD"), "utf8")).toMatch(/^[0-9a-f]{48}$/);
    const before = ["POSTGRES_PASSWORD", "READONLY_PASSWORD"].map((k) => readFileSync(file(k), "utf8"));
    // The one info line names the app and the keys, never a value.
    expect(lines).toEqual([{ o: { app: "demo", keys: ["POSTGRES_PASSWORD", "READONLY_PASSWORD"] }, m: "generated 2 declared secret(s) for demo" }]);
    expect(JSON.stringify(lines)).not.toContain(before[0]);
    await engine.deploy(a, { sha: "v2", by: "t" });
    expect(["POSTGRES_PASSWORD", "READONLY_PASSWORD"].map((k) => readFileSync(file(k), "utf8"))).toEqual(before);
    expect(lines).toHaveLength(1); // nothing generated: no second line
  });

  it("an instance app with a missing declared secret is still refused, and nothing is written", async () => {
    const secretsDir = mkdtempSync(`${tmpdir()}/vault-`);
    const { engine } = setup(["v1"], undefined, undefined, { secretsDir });
    const a = app({ secrets: ["API_TOKEN"] });
    await expect(engine.deploy(a, { sha: "v1", by: "t" })).rejects.toThrow(/missing secrets for demo in the vault \(apps\/demo\/<KEY>\): API_TOKEN/);
    expect(existsSync(`${secretsDir}/demo`)).toBe(false);
  });

  it("a module app deployed before whose secret file was lost is refused, not rotated against the data it already holds", async () => {
    const secretsDir = mkdtempSync(`${tmpdir()}/vault-`);
    const { engine } = setup(["v1", "v2"], undefined, undefined, { secretsDir });
    const a = app({ module: "warehouse", owner: "app-maintainer", stateful: true, secrets: ["POSTGRES_PASSWORD"] });
    await engine.deploy(a, { sha: "v1", by: "t", allowStateful: true });
    rmSync(`${secretsDir}/demo/POSTGRES_PASSWORD`);
    await expect(engine.deploy(a, { sha: "v2", by: "t", allowStateful: true })).rejects.toThrow(/it was deployed before, so its data still holds the old values/);
    expect(existsSync(`${secretsDir}/demo/POSTGRES_PASSWORD`)).toBe(false);
  });
});

// The health finding and the deploy record name the probe's failure class, and app_check reports its own probe: a live
// failure in milliseconds must not read like a deploy's grace wait.
