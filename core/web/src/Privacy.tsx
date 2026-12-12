import { useEffect } from "react";
import { useQuery } from "./cache";
import { settingsApi } from "./kernel-settings";
import { telemetryQuery } from "./queries";
import { SettingsCard, History, pick } from "./SettingsForm";
import { PAGE_SETTINGS } from "./settings-layout";
import { Page, type SettingsHook } from "./settings-ui";
import { Disclosure, Segmented } from "./ui";
import { agoLabel } from "./util";
import "./settings.css";

type Privacy = Awaited<ReturnType<typeof settingsApi.telemetry>>;

const ENV_OFF = "Off on this server (DO_NOT_TRACK or AIDENHQ_TELEMETRY is set), so the setting has no effect.";

/** The one line that says what telemetry is doing now. */
export function stateLine(s: Privacy): string {
  if (s.on) {
    if (!s.last) return "Sending. Nothing sent yet.";
    return s.last.ok ? `Sending. Last sent ${agoLabel(s.last.at)}.` : "Sending. The last send didn't go through; it retries by itself.";
  }
  if (s.off_reason === "env") return ENV_OFF;
  if (s.off_reason === "no_updater") return "Not available on this install.";
  return "Off.";
}

/** Settings › Privacy: the product telemetry switch, what it is doing now, and the exact batch the kernel would send next. */
export function PrivacyPage({ settings }: { settings: SettingsHook }) {
  const q = useQuery(telemetryQuery);
  // A send moves the last-send line and the preview without any settings change: read again while the page is open.
  useEffect(() => {
    const t = setInterval(() => void q.reload(), 60_000);
    return () => clearInterval(t);
  }, [q.reload]);
  const state = q.data;
  const { data, reload } = settings;
  const rows = data ? pick(data.rows, PAGE_SETTINGS.privacy) : [];
  const envOff = state?.off_reason === "env";
  const labels = { on: "On", off: "Off" };
  const opts = {
    telemetry: {
      sub: "Health, update and usage counts under a random install id, plus the owner email only when it is a polygon.technology address; never content, names or secrets.",
      labels,
      // The environment decides: the setting is shown as it is, locked, and the line below says why.
      ...(envOff ? { control: (v: unknown) => <Segmented value={v === "on" ? "on" : "off"} label="Product telemetry" options={Object.entries(labels)} onChange={() => {}} disabled /> } : {}),
    },
  };
  return (
    <Page title="Privacy" sub="What this install tells the AidenHQ team, and how to turn it off.">
      {data && <SettingsCard rows={rows} reload={() => Promise.all([reload(), q.reload()]).then(() => undefined)} opts={opts} />}
      <div className="st-privacy">
        {state && <p className="st-privacy-state" role="status">{stateLine(state)}</p>}
        {!state && q.error && <p className="st-hint">Couldn't read the telemetry state: {q.error}.</p>}
        {state && (state.preview || state.on) && (
          <Disclosure summary="What we send">
            {state.preview ? (
              <>
                <p className="st-hint">The exact next batch the board's server would send. Update results go out separately from the updater.</p>
                <pre className="st-privacy-json" tabIndex={0} aria-label="Next telemetry batch">{JSON.stringify(state.preview, null, 2)}</pre>
              </>
            ) : (
              <p className="st-hint">Nothing is waiting to be sent.</p>
            )}
          </Disclosure>
        )}
      </div>
      {data && <History rows={rows} revisions={data.revisions} reload={reload} />}
    </Page>
  );
}
