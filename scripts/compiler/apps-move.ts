// The upgrade from the instance's apps.yaml to apps in modules (docs/configuration.md "Apps"). Each apps.yaml entry becomes an
// app of a local module (modules/<name>/module.yaml: added to the module of that name, else a new module holding only it) with
// the owner's settings (share, panel) in instance.yaml `apps.<name>`; apps.yaml goes. Compile reads a leftover apps.yaml the same
// way until the kernel lands this change (kernel/src/settings-change.ts moveApps). Removed once a checkpoint contains it.
import YAML from "yaml";

type Obj = Record<string, any>;
/** The fields that are the owner's settings for an app, kept in instance.yaml `apps.<name>`, never in a module. */
export const OWNER_FIELDS = ["share", "panel"] as const;
export const APPS_FILE = "apps.yaml";

/**
 * An apps.yaml entry as a module's app (its code in its own repository: `own_repo`; its `untrusted` flag as its own
 * `isolation`, so the module it lands in never changes how it runs) and the owner's settings for it (undefined when it has none).
 * `feedback_to` is dropped: feedback now wakes the app's owning agent through the `app.feedback` event its module subscribes.
 */
export function splitApp(entry: Obj): { app: Obj; settings?: Obj } {
  const fields = Object.entries(entry).flatMap(([k, v]): [string, unknown][] => ((OWNER_FIELDS as readonly string[]).includes(k) || k === "untrusted" || k === "feedback_to" ? [] : [[k === "repo" ? "own_repo" : k, v]]));
  const app = Object.fromEntries([...fields, ["isolation", entry.untrusted === true ? "untrusted" : "trusted"]]);
  // An empty share.groups was the old schema's default: dropped, so only the settings the owner can still set move.
  const share = entry.share && Array.isArray(entry.share.groups) && !entry.share.groups.length ? Object.fromEntries(Object.entries(entry.share).filter(([k]) => k !== "groups")) : entry.share;
  const settings = Object.fromEntries(OWNER_FIELDS.map((k): [string, unknown] => [k, k === "share" ? share : entry[k]]).filter(([, v]) => v != null));
  return { app, ...(Object.keys(settings).length ? { settings } : {}) };
}

/** Where apps can move, from every module the instance knows (compile's modules, or the kernel's catalog of them): `homes`, its local modules that can hold apps (a recipe holds none), and `taken`, every other name. */
export function homesOf(modules: { name: string; tier?: string; kind?: string }[]): { homes: Set<string>; taken: Set<string> } {
  const home = (m: { tier?: string; kind?: string }) => m.tier === "local" && m.kind !== "recipe";
  return { homes: new Set(modules.filter(home).map((m) => m.name)), taken: new Set(modules.filter((m) => !home(m)).map((m) => m.name)) };
}

/** The local module an app moves into (compile and the kernel's move both ask this): the local module of its name, else a new one of its name; when another module has that name, `<name>-app` the same way. */
export function moduleFor(app: string, { homes, taken }: { homes: Set<string>; taken: Set<string> }): string {
  for (const n of [app, `${app}-app`]) if (homes.has(n) || !taken.has(n)) return n;
  throw new Error(`app ${app}: modules ${app} and ${app}-app both exist and can't hold it: rename the app in apps.yaml`);
}

/** apps.yaml's entries (none when it is absent or empty). */
export const appsOf = (text: string | undefined): Obj[] => {
  const list = text === undefined ? [] : (YAML.parse(text) ?? {}).apps ?? [];
  if (!Array.isArray(list) || list.some((a) => !a || typeof a !== "object" || typeof a.name !== "string")) throw new Error("apps.yaml: apps is a list of apps, each with a name");
  return list;
};

/**
 * The files the move writes, from the instance as it is: path → new text, or null to delete. `module(name)` reads a local
 * module's module.yaml (undefined when there is none); `modules`: every module the instance knows (homesOf). Comments in
 * instance.yaml and module.yaml are kept.
 */
export function moveApps({ apps, instance, module, modules }: { apps: string; instance: string; module: (name: string) => string | undefined; modules: { name: string; tier?: string; kind?: string }[] }): Map<string, string | null> {
  const files = new Map<string, string | null>([[APPS_FILE, null]]);
  const entries = appsOf(apps);
  const inst = YAML.parseDocument(instance);
  const docs = new Map<string, YAML.Document>();
  const where = homesOf(modules);
  for (const e of entries) {
    const { app, settings } = splitApp(e);
    const name = moduleFor(e.name, where);
    const path = `modules/${name}/module.yaml`;
    let doc = docs.get(path);
    if (!doc) {
      const text = module(name);
      doc = text === undefined ? new YAML.Document({ name, description: String(e.description ?? name) }) : YAML.parseDocument(text);
      docs.set(path, doc);
    }
    if (!doc.has("apps")) doc.set("apps", doc.createNode([]));
    (doc.get("apps") as YAML.YAMLSeq).add(doc.createNode(app));
    if (settings) {
      if (inst.hasIn(["apps", e.name])) throw new Error(`app ${e.name}: instance.yaml apps.${e.name} is already set`);
      if (!inst.has("apps")) inst.set("apps", inst.createNode({}));
      inst.setIn(["apps", e.name], inst.createNode(settings, { flow: true }));
    }
  }
  for (const [p, d] of docs) files.set(p, d.toString({ lineWidth: 0 }));
  if (entries.some((e) => splitApp(e).settings)) files.set("instance.yaml", inst.toString({ lineWidth: 0 }));
  return files;
}
