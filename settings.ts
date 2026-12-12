/**
 * Radar's settings: the typed object, its defaults, validation and the helpers the server,
 * the CLI (`bb radar config`) and the Settings page share. Pure: no bb host, no I/O.
 *
 * Settings live in plugin kv ("radarSettings"), not in `bb.settings.define`, so BB shows
 * Radar's own grouped Settings sections instead of one flat Configuration card. The legacy
 * descriptors below are registered only on the one boot that migrates the old values.
 */
import type { PluginSettingDescriptors } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { parseAutoReviewModel, parseAutoReviewSkills, type AutoReviewModel } from "./auto-review";
import { DEFAULT_MAX_AGE_DAYS } from "./lanes";
import { DEFAULT_SKILL_SETTINGS } from "./review-skills";

export type RadarSettings = {
  refreshSeconds: number;
  maxAgeDays: number;
  ghPath: string;
  deltaHost: string;
  deltaRepo: string;
  deltaLabel: string;
  dtPath: string;
  deltaCheckout: string;
  gitstreamHistory: boolean;
  gitstreamRepo: string;
  gitstreamWebUrl: string;
  gitstreamLabel: string;
  gsPath: string;
  areaRepo: string;
  aiBaseUrl: string;
  aiKeyEnv: string;
  aiModel: string;
  draftNotes: string;
  reviewSection: string;
  reviewSkill: string;
  gitstreamReviewSkill: string;
  triageSkill: string;
  autoReview: boolean;
  autoReviewSkills: string;
  autoReviewModel: string;
  slackMcpUrl: string;
  slackTokenCommand: string;
  slackSweepMinutes: number;
  /** Delta on/off, kept apart from host/repo so that turning it off keeps them. Undefined = on when either is set. */
  deltaEnabled?: boolean;
  /** Slack context on/off, kept apart from the endpoint and command. Undefined = on when the endpoint is set. */
  slackEnabled?: boolean;
};

export type RadarSettingKey = keyof RadarSettings;
/** The two on/off flags that have no stored default: unset means "derive it". */
export const DERIVED_FLAG_KEYS = ["deltaEnabled", "slackEnabled"] as const;
type DerivedFlagKey = (typeof DERIVED_FLAG_KEYS)[number];
type BaseSettings = Omit<RadarSettings, DerivedFlagKey>;

export const DEFAULT_RADAR_SETTINGS: BaseSettings = {
  refreshSeconds: 90,
  maxAgeDays: DEFAULT_MAX_AGE_DAYS,
  ghPath: "gh",
  deltaHost: "",
  deltaRepo: "",
  deltaLabel: "Delta",
  dtPath: "dt",
  deltaCheckout: "",
  gitstreamHistory: false,
  gitstreamRepo: "",
  gitstreamWebUrl: "",
  gitstreamLabel: "Gitstream",
  gsPath: "gs",
  areaRepo: "",
  aiBaseUrl: "",
  aiKeyEnv: "",
  aiModel: "",
  draftNotes: "",
  reviewSection: "Reviews",
  reviewSkill: DEFAULT_SKILL_SETTINGS.reviewSkill,
  gitstreamReviewSkill: DEFAULT_SKILL_SETTINGS.gitstreamReviewSkill,
  triageSkill: DEFAULT_SKILL_SETTINGS.triageSkill,
  autoReview: false,
  autoReviewSkills: "",
  autoReviewModel: "",
  slackMcpUrl: "",
  slackTokenCommand: "",
  slackSweepMinutes: 30,
};

const BASE_KEYS = Object.keys(DEFAULT_RADAR_SETTINGS) as (keyof BaseSettings)[];
/** Every key `bb radar config` and `radar_settings_set` accept. */
export const RADAR_SETTING_KEYS: readonly RadarSettingKey[] = [...BASE_KEYS, ...DERIVED_FLAG_KEYS];

export function isRadarSettingKey(key: string): key is RadarSettingKey {
  return (RADAR_SETTING_KEYS as readonly string[]).includes(key);
}

/**
 * The descriptors Radar used to register with `bb.settings.define`. Read once, on the boot
 * that copies the old values into kv ("settingsMigratedV1" not yet true); never registered after.
 */
export const LEGACY_SETTING_DESCRIPTORS = {
  refreshSeconds: {
    type: "number",
    label: "Refresh & retention · Refresh interval in seconds (min 30)",
    default: DEFAULT_RADAR_SETTINGS.refreshSeconds,
    experimental_schema: z.number().min(30),
  },
  maxAgeDays: {
    type: "number",
    label: "Refresh & retention · Maximum age in days (0 = no limit)",
    description: "Hide items not updated within this many days in every lane.",
    default: DEFAULT_RADAR_SETTINGS.maxAgeDays,
    experimental_schema: z.number().int().min(0).max(3650),
  },
  ghPath: { type: "string", label: "Sources · GitHub CLI executable", default: DEFAULT_RADAR_SETTINGS.ghPath },
  deltaHost: { type: "string", label: "Sources · Delta host name (e.g. delta.example.com)", default: DEFAULT_RADAR_SETTINGS.deltaHost },
  deltaRepo: { type: "string", label: "Sources · Delta repo, owner/name (empty = off)", default: DEFAULT_RADAR_SETTINGS.deltaRepo },
  deltaLabel: { type: "string", label: "Sources · Name shown for Delta", default: DEFAULT_RADAR_SETTINGS.deltaLabel },
  dtPath: { type: "string", label: "Sources · Delta CLI executable", default: DEFAULT_RADAR_SETTINGS.dtPath },
  deltaCheckout: {
    type: "string",
    label: "Sources · Delta checkout for Rebase (absolute path; origin must be Delta; empty = no Rebase on Delta)",
    description: "Radar fetches into private refs/radar/* refs and uses git replay, so the checkout's worktree, branches and origin/* are untouched. Only the rebased PR branch is force-pushed, with a lease.",
    default: DEFAULT_RADAR_SETTINGS.deltaCheckout,
  },
  gitstreamHistory: {
    type: "boolean",
    label: "Sources · Show Gitstream PRs as read-only history",
    description: "Off by default; Gitstream no longer accepts PR writes. When on, lanes that include Gitstream also list old Gitstream PRs; Radar never writes to Gitstream.",
    default: DEFAULT_RADAR_SETTINGS.gitstreamHistory,
  },
  gitstreamRepo: { type: "string", label: "Sources · Gitstream history repo, owner/name", default: DEFAULT_RADAR_SETTINGS.gitstreamRepo },
  gitstreamWebUrl: { type: "string", label: "Sources · Gitstream history web URL (https origin)", default: DEFAULT_RADAR_SETTINGS.gitstreamWebUrl },
  gitstreamLabel: { type: "string", label: "Sources · Name shown for Gitstream history (\"history\" is appended)", default: DEFAULT_RADAR_SETTINGS.gitstreamLabel },
  gsPath: { type: "string", label: "Sources · Gitstream CLI executable (history only)", default: DEFAULT_RADAR_SETTINGS.gsPath },
  areaRepo: {
    type: "string",
    label: "AI & focus · Area monorepo, owner/name (empty = none)",
    description: "Its //path labels become Focus areas.",
    default: DEFAULT_RADAR_SETTINGS.areaRepo,
  },
  aiBaseUrl: {
    type: "string",
    label: "AI & focus · Fallback endpoint, OpenAI-compatible https URL (empty = none)",
    description: "Used only when this BB host has no configured-provider completion (experimental_ai). Receives the key below; /v1/chat/completions is appended.",
    default: DEFAULT_RADAR_SETTINGS.aiBaseUrl,
  },
  aiKeyEnv: { type: "string", label: "AI & focus · Fallback key environment variable", default: DEFAULT_RADAR_SETTINGS.aiKeyEnv },
  aiModel: { type: "string", label: "AI & focus · Fallback model", default: DEFAULT_RADAR_SETTINGS.aiModel },
  draftNotes: {
    type: "string",
    label: "AI & focus · Lane drafting notes (optional)",
    description: "Describe your repos, teams and labels in plain words.",
    default: DEFAULT_RADAR_SETTINGS.draftNotes,
  },
  reviewSection: {
    type: "string",
    label: "Review workflows · Thread section (created if missing; empty = none)",
    default: DEFAULT_RADAR_SETTINGS.reviewSection,
  },
  reviewSkill: {
    type: "string",
    label: "Review workflows · GitHub / Delta review skill (empty = none)",
    default: DEFAULT_RADAR_SETTINGS.reviewSkill,
  },
  gitstreamReviewSkill: {
    type: "string",
    label: "Review workflows · Gitstream history review skill (empty = none)",
    default: DEFAULT_RADAR_SETTINGS.gitstreamReviewSkill,
  },
  triageSkill: {
    type: "string",
    label: "Review workflows · Issue triage skill (empty = none)",
    default: DEFAULT_RADAR_SETTINGS.triageSkill,
  },
  autoReview: {
    type: "boolean",
    label: "Auto review · Start a review thread when a PR newly appears in a review-requested lane",
    description:
      "Off by default. Applies to GitHub and Delta PRs in lanes whose query has review-requested:, user-review-requested: or team-review-requested:. PRs already listed when you turn it on are not reviewed by themselves: use Review listed PRs in the lane heading (or bb radar auto-review --lane <id> --yes) to queue them once. Drafts wait until they are ready. At most 3 threads start per refresh. The thread always runs in BB's personal project with a personal workspace: the agent reads the PR with gh / dt and has no checkout.",
    default: DEFAULT_RADAR_SETTINGS.autoReview,
  },
  autoReviewSkills: {
    type: "string",
    label: "Auto review · Skills, comma-separated installed skill names (empty = the GitHub / Delta review skill)",
    description: "The first skill installed for BB's personal project is invoked in the opening message; the others are named in the prompt for the agent to load.",
    default: DEFAULT_RADAR_SETTINGS.autoReviewSkills,
  },
  autoReviewModel: {
    type: "string",
    label: "Auto review · Model, as provider/model with an optional reasoning level (empty = BB default)",
    description: "Example: pi/anthropic/claude-fable-5-2 medium. The provider is the part before the first slash. A value that does not fit this form is ignored with a warning in the plugin log.",
    default: DEFAULT_RADAR_SETTINGS.autoReviewModel,
  },
  slackMcpUrl: {
    type: "string",
    label: "Slack context · Slack MCP endpoint, https URL (empty = off)",
    description:
      "Radar searches public Slack channels for messages that link your GitHub issues, follows their threads and drafts a short \"Slack context\" comment. Nothing is posted until you approve it; Radar then edits its one comment in place.",
    default: DEFAULT_RADAR_SETTINGS.slackMcpUrl,
  },
  slackTokenCommand: {
    type: "string",
    label: "Slack context · Command that prints the endpoint's bearer token",
    description: "Run on the bb host without a shell; the last line it prints is the token. Re-run when the token expires.",
    default: DEFAULT_RADAR_SETTINGS.slackTokenCommand,
  },
  slackSweepMinutes: {
    type: "number",
    label: "Slack context · Minutes between Slack sweeps (min 10)",
    description: "Each sweep checks a few issues, least recently checked first, to stay inside Slack's rate limits.",
    default: DEFAULT_RADAR_SETTINGS.slackSweepMinutes,
    experimental_schema: z.number().min(10).max(1440),
  },
} satisfies PluginSettingDescriptors;

/**
 * Anything → a complete settings object: a value of the right type is kept as it is, anything
 * else becomes the default. It does not validate (see `validateSettingsPatch`): migrated legacy
 * values pass through unchanged, and the server reads them as leniently as it always did.
 */
export function normalizeRadarSettings(raw: unknown): RadarSettings {
  const source: Record<string, unknown> = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const next: Record<string, unknown> = { ...DEFAULT_RADAR_SETTINGS };
  for (const key of BASE_KEYS) {
    const value = source[key];
    const fallback = DEFAULT_RADAR_SETTINGS[key];
    if (typeof value !== typeof fallback) continue;
    if (typeof value === "number" && !Number.isFinite(value)) continue;
    next[key] = value;
  }
  for (const key of DERIVED_FLAG_KEYS) {
    if (typeof source[key] === "boolean") next[key] = source[key];
  }
  return next as RadarSettings;
}

/** Delta is on: the flag when set, else whether a host or repo is configured. */
export function isDeltaEnabled(settings: Pick<RadarSettings, "deltaEnabled" | "deltaHost" | "deltaRepo">): boolean {
  return settings.deltaEnabled ?? Boolean(settings.deltaHost.trim() || settings.deltaRepo.trim());
}

/** Slack context is switched on: the flag when set, else whether an endpoint is configured. */
export function isSlackEnabled(settings: Pick<RadarSettings, "slackEnabled" | "slackMcpUrl">): boolean {
  return settings.slackEnabled ?? Boolean(settings.slackMcpUrl.trim());
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value.trim()).protocol === "https:";
  } catch {
    return false;
  }
}

const text = (max: number) => z.string().max(max, `Keep this under ${max} characters.`);
const httpsOrEmpty = (what: string) =>
  text(2000).refine((value) => value.trim() === "" || isHttpsUrl(value), `${what} must be an https:// URL.`);

/** A partial update: every key optional, unknown keys refused, each message fit to show beside the field. */
export const settingsPatchSchema = z
  .object({
    refreshSeconds: z
      .number("Refresh interval must be a number of seconds.")
      .refine(Number.isFinite, "Refresh interval must be a number of seconds.")
      .min(30, "Refresh interval must be at least 30 seconds.")
      .max(86_400, "Refresh interval must be at most 86400 seconds (one day)."),
    maxAgeDays: z
      .number("Maximum item age must be a whole number of days.")
      .int("Maximum item age must be a whole number of days.")
      .min(0, "Maximum item age must be between 0 and 3650 days.")
      .max(3650, "Maximum item age must be between 0 and 3650 days."),
    ghPath: text(500),
    deltaHost: text(300),
    deltaRepo: text(300),
    deltaLabel: text(100),
    dtPath: text(500),
    deltaCheckout: text(1000).refine((value) => {
      const trimmed = value.trim();
      return trimmed === "" || ((trimmed.startsWith("/") || trimmed === "~" || trimmed.startsWith("~/")) && !trimmed.includes("\0"));
    }, "Rebase checkout must be an absolute path (or start with ~/)."),
    gitstreamHistory: z.boolean("Gitstream history must be true or false."),
    gitstreamRepo: text(300),
    gitstreamWebUrl: text(2000),
    gitstreamLabel: text(100),
    gsPath: text(500),
    areaRepo: text(300),
    aiBaseUrl: httpsOrEmpty("The AI fallback endpoint"),
    aiKeyEnv: text(200),
    aiModel: text(300),
    draftNotes: text(4000),
    reviewSection: text(200),
    reviewSkill: text(200),
    gitstreamReviewSkill: text(200),
    triageSkill: text(200),
    autoReview: z.boolean("Auto Review must be true or false."),
    autoReviewSkills: text(2000).refine(
      (value) => parseAutoReviewSkills(value).invalid.length === 0,
      "Auto Review skills must be comma-separated skill names (letters, digits, . _ : -), at most 8.",
    ),
    autoReviewModel: text(400).refine(
      (value) => parseAutoReviewModel(value).error === "",
      "Auto Review model must be provider/model, optionally followed by a reasoning level (e.g. pi/anthropic/claude-fable-5-2 medium).",
    ),
    slackMcpUrl: httpsOrEmpty("The Slack MCP endpoint"),
    slackTokenCommand: text(1000),
    slackSweepMinutes: z
      .number("Sweep interval must be a number of minutes.")
      .refine(Number.isFinite, "Sweep interval must be a number of minutes.")
      .min(10, "Sweep interval must be between 10 and 1440 minutes.")
      .max(1440, "Sweep interval must be between 10 and 1440 minutes."),
    deltaEnabled: z.boolean("Delta must be true or false."),
    slackEnabled: z.boolean("Slack context must be true or false."),
  })
  .partial()
  .strict();

export type RadarSettingsPatch = z.infer<typeof settingsPatchSchema>;

/** Validates a partial update; `error` is one plain sentence about the first problem. */
export function validateSettingsPatch(patch: unknown): { ok: true; patch: RadarSettingsPatch } | { ok: false; error: string } {
  const parsed = settingsPatchSchema.safeParse(patch);
  if (parsed.success) return { ok: true, patch: parsed.data };
  const issue = parsed.error.issues[0];
  if (issue === undefined) return { ok: false, error: "Invalid settings." };
  if (issue.code === "unrecognized_keys") {
    return { ok: false, error: `Unknown setting ${issue.keys.map((key) => `"${key}"`).join(", ")}. Run bb radar config list for the keys.` };
  }
  const key = issue.path[0];
  // A wrong type on a text setting has no message of its own.
  if (issue.code === "invalid_type" && typeof key === "string" && isRadarSettingKey(key) && typeof DEFAULT_RADAR_SETTINGS[key as keyof BaseSettings] === "string") {
    return { ok: false, error: `${key} must be text.` };
  }
  return { ok: false, error: issue.message };
}

const ADVANCED_KEYS = ["ghPath", "dtPath", "gsPath", "deltaLabel", "aiBaseUrl", "aiKeyEnv", "aiModel"] as const;

/** How many of the Advanced overrides are customised; a blank one counts as its default. */
export function countAdvancedOverrides(settings: RadarSettings): number {
  return ADVANCED_KEYS.filter((key) => {
    const fallback = DEFAULT_RADAR_SETTINGS[key];
    return (settings[key].trim() || fallback) !== fallback;
  }).length;
}

/** A picked model → the `provider/model [reasoning]` text the autoReviewModel setting holds; null → "". */
export function formatAutoReviewModel(value: { providerId: string; model: string; reasoningLevel?: string | null } | null): string {
  if (value === null) return "";
  const providerId = value.providerId.trim();
  const model = value.model.trim();
  if (providerId === "" || model === "") return "";
  const reasoning = (value.reasoningLevel ?? "").trim();
  return `${providerId}/${model}${reasoning === "" ? "" : ` ${reasoning}`}`;
}

export type AutoReviewModelChoice =
  | { kind: "default" }
  | { kind: "model"; value: AutoReviewModel; label: string }
  /** Text that does not fit provider/model (set by hand): shown as it is, ignored by Auto Review. */
  | { kind: "custom"; raw: string; error: string };

/** "provider / model (reasoning)", the way the Settings page names a model. */
export function modelLabel(value: { providerId: string; model: string; reasoningLevel?: string | null }): string {
  return `${value.providerId} / ${value.model}${value.reasoningLevel ? ` (${value.reasoningLevel})` : ""}`;
}

/** The autoReviewModel text → what the model picker shows and starts from. */
export function parseAutoReviewModelForPicker(raw: unknown): AutoReviewModelChoice {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (value === "") return { kind: "default" };
  const parsed = parseAutoReviewModel(value);
  if (parsed.model === null) return { kind: "custom", raw: value, error: parsed.error };
  return { kind: "model", value: parsed.model, label: modelLabel(parsed.model) };
}

export type Preset = { value: number; label: string };
export const CUSTOM_PRESET = "custom";

export const REFRESH_PRESETS: readonly Preset[] = [
  { value: 30, label: "30 seconds" },
  { value: 60, label: "1 minute" },
  { value: 90, label: "90 seconds" },
  { value: 120, label: "2 minutes" },
  { value: 300, label: "5 minutes" },
  { value: 600, label: "10 minutes" },
];

export const MAX_AGE_PRESETS: readonly Preset[] = [
  { value: 0, label: "No limit" },
  { value: 7, label: "7 days" },
  { value: 14, label: "14 days" },
  { value: 30, label: "30 days" },
  { value: 60, label: "60 days" },
  { value: 90, label: "90 days" },
  { value: 180, label: "180 days" },
  { value: 365, label: "1 year" },
];

export const SLACK_SWEEP_PRESETS: readonly Preset[] = [
  { value: 15, label: "15 minutes" },
  { value: 30, label: "30 minutes" },
  { value: 60, label: "1 hour" },
  { value: 120, label: "2 hours" },
  { value: 240, label: "4 hours" },
];

/** The dropdown option for a value: its preset, or "custom" when no preset has it. */
export function presetFor(presets: readonly Preset[], value: number): string {
  return presets.some((preset) => preset.value === value) ? String(value) : CUSTOM_PRESET;
}

const TRUE_WORDS = new Set(["true", "on", "yes", "1"]);
const FALSE_WORDS = new Set(["false", "off", "no", "0"]);

/** `bb radar config set <key> <value>`: the text value → a one-key patch (still to be validated). */
export function parseCliSettingValue(key: string, raw: string): { ok: true; patch: RadarSettingsPatch } | { ok: false; error: string } {
  if (!isRadarSettingKey(key)) return { ok: false, error: `Unknown setting "${key}". Run bb radar config list for the keys.` };
  const kind = (DERIVED_FLAG_KEYS as readonly string[]).includes(key) ? "boolean" : typeof DEFAULT_RADAR_SETTINGS[key as keyof BaseSettings];
  if (kind === "boolean") {
    const word = raw.trim().toLowerCase();
    if (TRUE_WORDS.has(word)) return { ok: true, patch: { [key]: true } };
    if (FALSE_WORDS.has(word)) return { ok: true, patch: { [key]: false } };
    return { ok: false, error: `${key} must be true or false.` };
  }
  if (kind === "number") {
    const value = raw.trim() === "" ? Number.NaN : Number(raw.trim());
    if (!Number.isFinite(value)) return { ok: false, error: `${key} must be a number.` };
    return { ok: true, patch: { [key]: value } };
  }
  return { ok: true, patch: { [key]: raw } };
}
