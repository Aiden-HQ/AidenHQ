// A module's Settings tab: the settings it declares (`GET /api/settings?scope=<module>`) on the same card Settings uses (draft, one
// Save bar, Undo, "Changed elsewhere").
import { useMemo } from "react";
import { useQuery } from "./cache";
import { QUERIES } from "./queries";
import { SettingsCard } from "./SettingsForm";
import { useSettingsRead } from "./settings-ui";
import { SkeletonLines } from "./Skeleton";
import { EmptyState } from "./ui";
import "./settings.css";

export function ModuleSettings({ scope }: { scope: string }) {
  const { data, error, reload } = useSettingsRead(scope);
  const agents = (useQuery(QUERIES.roster).data?.roster ?? []).map((a) => a.key);
  const rows = useMemo(() => (data?.rows ?? []).filter((r) => r.decl && r.active && !r.decl.install), [data]);
  if (error && !data) return <EmptyState><strong>Couldn't load the settings.</strong> {error}</EmptyState>;
  if (!data) return <SkeletonLines lines={3} />;
  if (!rows.length) return <EmptyState><strong>Nothing to set.</strong> It works as it is; it has no settings of its own.</EmptyState>;
  return <SettingsCard rows={rows} agents={agents} reload={reload} />;
}
