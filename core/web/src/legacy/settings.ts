// Types the web reads from the legacy board server's settings.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.

export interface SettingDef {
  default?: unknown;
  values?: unknown[];
  required?: boolean;
  /** `url`: the board offers a URL input, checked by kernel/sdk/src/url-setting.ts (with `host`, when set). */
  type?: string;
  host?: string;
  title?: string;
  doc?: string;
  /** Written once at install: the board never shows it. */
  install?: boolean;
  /** A number's allowed range (shared/number-setting.ts): the board checks it before filing, as compile does. */
  min?: number;
  max?: number;
  whole?: boolean;
  exclusiveMin?: boolean;
  /** An anchored regex a text value must match; `when`: it applies only while these settings hold. */
  pattern?: string;
  when?: Record<string, unknown>;
  /** The field its list entries are checked by (`{ <field>: value }`), for compile's pattern check. */
  entry?: string;
  /** The board edits this list inline (one row per entry); without it the list is read-only (a list of whole configurations). */
  editable?: boolean;
}
