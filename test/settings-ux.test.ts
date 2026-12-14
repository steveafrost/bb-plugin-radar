// The Settings redesign: pure helpers in settings.ts, the one-time migration out of
// bb.settings, the on/off flags, the settings RPCs and `bb radar config`.
import { describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { join } from "node:path";
import {
  countAdvancedOverrides,
  CUSTOM_PRESET,
  DEFAULT_RADAR_SETTINGS,
  formatAutoReviewModel,
  isDeltaEnabled,
  isSlackEnabled,
  LEGACY_SETTING_DESCRIPTORS,
  MAX_AGE_PRESETS,
  normalizeRadarSettings,
  parseAutoReviewModelForPicker,
  parseCliSettingValue,
  presetFor,
  RADAR_SETTING_KEYS,
  REFRESH_PRESETS,
  SLACK_SWEEP_PRESETS,
  validateSettingsPatch,
} from "../settings";
import { boot, setState } from "./audit/harness";
import type { RadarSettingsView } from "../server";

const tools = new URL("./audit/", import.meta.url).pathname;
const error = (patch: unknown) => {
  const result = validateSettingsPatch(patch);
  return result.ok ? "" : result.error;
};

describe("settings.ts: defaults and normalizing", () => {
  it("has the 28 settings, and each default equals the legacy descriptor's default", () => {
    const keys = Object.keys(DEFAULT_RADAR_SETTINGS);
    expect(keys).toHaveLength(28);
    expect(Object.keys(LEGACY_SETTING_DESCRIPTORS).sort()).toEqual([...keys].sort());
    for (const key of keys) {
      expect((LEGACY_SETTING_DESCRIPTORS as Record<string, { default: unknown }>)[key]!.default).toBe((DEFAULT_RADAR_SETTINGS as Record<string, unknown>)[key]);
    }
    expect(DEFAULT_RADAR_SETTINGS).toMatchObject({ refreshSeconds: 90, maxAgeDays: 60, ghPath: "gh", dtPath: "dt", gsPath: "gs", deltaLabel: "Delta", gitstreamLabel: "Gitstream", reviewSection: "Reviews", autoReview: false, gitstreamHistory: false, slackSweepMinutes: 30 });
    expect(RADAR_SETTING_KEYS).toHaveLength(30);
  });

  it("normalizes anything into a full object and keeps the on/off flags only when boolean", () => {
    expect(normalizeRadarSettings(undefined)).toEqual(DEFAULT_RADAR_SETTINGS);
    expect(normalizeRadarSettings("nope")).toEqual(DEFAULT_RADAR_SETTINGS);
    const next = normalizeRadarSettings({ refreshSeconds: "fast", maxAgeDays: Number.NaN, deltaHost: "delta.acme.dev", autoReview: true, deltaEnabled: false, slackEnabled: "yes", extra: 1 });
    expect(next).toEqual({ ...DEFAULT_RADAR_SETTINGS, deltaHost: "delta.acme.dev", autoReview: true, deltaEnabled: false });
  });

  it("derives Delta and Slack on/off when the flag is not set", () => {
    const base = normalizeRadarSettings({});
    expect(isDeltaEnabled(base)).toBe(false);
    expect(isDeltaEnabled({ ...base, deltaRepo: "acme/mono" })).toBe(true);
    expect(isDeltaEnabled({ ...base, deltaHost: " delta.acme.dev " })).toBe(true);
    expect(isDeltaEnabled({ ...base, deltaRepo: "acme/mono", deltaEnabled: false })).toBe(false);
    expect(isDeltaEnabled({ ...base, deltaEnabled: true })).toBe(true);
    expect(isSlackEnabled(base)).toBe(false);
    expect(isSlackEnabled({ ...base, slackMcpUrl: "https://mcp.example.com" })).toBe(true);
    expect(isSlackEnabled({ ...base, slackMcpUrl: "https://mcp.example.com", slackEnabled: false })).toBe(false);
  });
});

describe("settings.ts: validation", () => {
  it("accepts a good partial update and returns it", () => {
    expect(validateSettingsPatch({ refreshSeconds: 30, slackMcpUrl: "", deltaCheckout: "~/src/mono", autoReviewModel: "pi/anthropic/claude medium" })).toEqual({
      ok: true,
      patch: { refreshSeconds: 30, slackMcpUrl: "", deltaCheckout: "~/src/mono", autoReviewModel: "pi/anthropic/claude medium" },
    });
    expect(error({})).toBe("");
    expect(error({ deltaCheckout: "/abs/path", aiBaseUrl: "https://proxy.example.com", autoReviewSkills: "code-review, /security" })).toBe("");
  });

  it("rejects numbers out of range with a plain sentence", () => {
    expect(error({ refreshSeconds: 29 })).toBe("Refresh interval must be at least 30 seconds.");
    expect(error({ refreshSeconds: -5 })).toBe("Refresh interval must be at least 30 seconds.");
    expect(error({ refreshSeconds: "90" })).toBe("Refresh interval must be a number of seconds.");
    expect(error({ maxAgeDays: 1.5 })).toBe("Maximum item age must be a whole number of days.");
    expect(error({ maxAgeDays: -1 })).toBe("Maximum item age must be between 0 and 3650 days.");
    expect(error({ maxAgeDays: 3651 })).toBe("Maximum item age must be between 0 and 3650 days.");
    expect(error({ slackSweepMinutes: 9 })).toBe("Sweep interval must be between 10 and 1440 minutes.");
    expect(error({ slackSweepMinutes: 1441 })).toBe("Sweep interval must be between 10 and 1440 minutes.");
  });

  it("rejects URLs that are not https, a relative checkout, and bad Auto Review values", () => {
    expect(error({ aiBaseUrl: "http://proxy.example.com" })).toBe("The AI fallback endpoint must be an https:// URL.");
    expect(error({ slackMcpUrl: "tool-gateway" })).toBe("The Slack MCP endpoint must be an https:// URL.");
    expect(error({ deltaCheckout: "src/mono" })).toBe("Rebase checkout must be an absolute path (or start with ~/).");
    expect(error({ autoReviewSkills: "ok, not a skill!" })).toMatch(/^Auto Review skills must be/);
    expect(error({ autoReviewModel: "just-a-model" })).toMatch(/^Auto Review model must be provider\/model/);
  });

  it("rejects unknown keys and wrong types", () => {
    expect(error({ nope: 1 })).toBe('Unknown setting "nope". Run bb radar config list for the keys.');
    expect(error({ ghPath: 5 })).toBe("ghPath must be text.");
    expect(error({ autoReview: "yes" })).toBe("Auto Review must be true or false.");
    expect(error(null)).not.toBe("");
  });
});

describe("settings.ts: presets, advanced count, model text, CLI values", () => {
  it("matches a value to its preset or to Custom", () => {
    expect(REFRESH_PRESETS.map((preset) => preset.value)).toEqual([30, 60, 90, 120, 300, 600]);
    expect(MAX_AGE_PRESETS.map((preset) => preset.value)).toEqual([0, 7, 14, 30, 60, 90, 180, 365]);
    expect(SLACK_SWEEP_PRESETS.map((preset) => preset.value)).toEqual([15, 30, 60, 120, 240]);
    expect(presetFor(REFRESH_PRESETS, DEFAULT_RADAR_SETTINGS.refreshSeconds)).toBe("90");
    expect(presetFor(MAX_AGE_PRESETS, DEFAULT_RADAR_SETTINGS.maxAgeDays)).toBe("60");
    expect(presetFor(SLACK_SWEEP_PRESETS, DEFAULT_RADAR_SETTINGS.slackSweepMinutes)).toBe("30");
    expect(presetFor(REFRESH_PRESETS, 45)).toBe(CUSTOM_PRESET);
    expect(presetFor(MAX_AGE_PRESETS, 0)).toBe("0");
  });

  it("counts customised advanced overrides; a blank one is its default", () => {
    const base = normalizeRadarSettings({});
    expect(countAdvancedOverrides(base)).toBe(0);
    expect(countAdvancedOverrides({ ...base, ghPath: "", deltaLabel: " Delta " })).toBe(0);
    expect(countAdvancedOverrides({ ...base, ghPath: "/opt/bin/gh", aiModel: "claude" })).toBe(2);
    expect(countAdvancedOverrides({ ...base, ghPath: "a", dtPath: "b", gsPath: "c", deltaLabel: "d", aiBaseUrl: "https://e", aiKeyEnv: "F", aiModel: "g" })).toBe(7);
    // Not an advanced override.
    expect(countAdvancedOverrides({ ...base, reviewSkill: "code-review" })).toBe(0);
  });

  it("round-trips the Auto Review model between the picker and the stored text", () => {
    expect(formatAutoReviewModel(null)).toBe("");
    expect(parseAutoReviewModelForPicker("")).toEqual({ kind: "default" });
    expect(parseAutoReviewModelForPicker(undefined)).toEqual({ kind: "default" });
    for (const picked of [
      { providerId: "pi", model: "anthropic/claude-fable-5-2", reasoningLevel: "medium" },
      { providerId: "codex", model: "gpt-6.2" },
    ]) {
      const stored = formatAutoReviewModel(picked);
      const back = parseAutoReviewModelForPicker(stored);
      expect(back.kind).toBe("model");
      expect(back.kind === "model" ? back.value : null).toEqual(picked);
      expect(error({ autoReviewModel: stored })).toBe("");
    }
    expect(formatAutoReviewModel({ providerId: "pi", model: "anthropic/claude-fable-5-2", reasoningLevel: "medium" })).toBe("pi/anthropic/claude-fable-5-2 medium");
    expect(parseAutoReviewModelForPicker("pi/anthropic/claude-fable-5-2 medium")).toMatchObject({ label: "pi / anthropic/claude-fable-5-2 (medium)" });
    const custom = parseAutoReviewModelForPicker("whatever this is");
    expect(custom).toMatchObject({ kind: "custom", raw: "whatever this is" });
    expect(formatAutoReviewModel({ providerId: "", model: "x" })).toBe("");
  });

  it("parses a CLI value by the setting's type", () => {
    expect(parseCliSettingValue("refreshSeconds", "120")).toEqual({ ok: true, patch: { refreshSeconds: 120 } });
    expect(parseCliSettingValue("refreshSeconds", "soon")).toEqual({ ok: false, error: "refreshSeconds must be a number." });
    expect(parseCliSettingValue("refreshSeconds", "")).toEqual({ ok: false, error: "refreshSeconds must be a number." });
    expect(parseCliSettingValue("autoReview", "on")).toEqual({ ok: true, patch: { autoReview: true } });
    expect(parseCliSettingValue("gitstreamHistory", "FALSE")).toEqual({ ok: true, patch: { gitstreamHistory: false } });
    expect(parseCliSettingValue("deltaEnabled", "0")).toEqual({ ok: true, patch: { deltaEnabled: false } });
    expect(parseCliSettingValue("autoReview", "maybe")).toEqual({ ok: false, error: "autoReview must be true or false." });
    expect(parseCliSettingValue("deltaRepo", "acme/mono")).toEqual({ ok: true, patch: { deltaRepo: "acme/mono" } });
    expect(parseCliSettingValue("reviewSkill", "")).toEqual({ ok: true, patch: { reviewSkill: "" } });
    expect(parseCliSettingValue("nope", "1")).toMatchObject({ ok: false });
  });
});

// ---- Against the fake host.

const DELTA = { deltaHost: "delta.example.com", deltaRepo: "acme/mono" };
const SLACK = { slackMcpUrl: "https://mcp.example.com/mcp", slackTokenCommand: "print-token" };
type Harness = Awaited<ReturnType<typeof boot>>;
const getView = (host: Harness) => host.harness.callRpc("radar_settings_get", null) as Promise<RadarSettingsView>;
const setView = (host: Harness, patch: Record<string, unknown>) => host.harness.callRpc("radar_settings_set", patch) as Promise<RadarSettingsView>;
const snapshot = (host: Harness) => host.harness.callRpc("radar_snapshot", null) as Promise<{ autoReview: boolean; maxAgeDays: number; hosts: { delta: unknown }; slack: { enabled: boolean }; skills: { reviewSkill: string } }>;
const cli = (host: Harness, ...argv: string[]) => host.harness.runCli(argv) as Promise<{ exitCode: number; stdout?: string; stderr?: string }>;
const stored = (host: Harness) => host.bb.storage.kv.get<Record<string, unknown>>("radarSettings");
async function reload(host: Harness): Promise<Harness> {
  const { default: plugin } = await import("../server");
  return (await host.harness.reload(plugin)) as unknown as Harness;
}

describe("startup migration out of bb.settings", () => {
  it("boot 1 copies every legacy value into kv; boot 2 registers no descriptors and reads the same values", async () => {
    setState({});
    const legacy = {
      refreshSeconds: 120,
      maxAgeDays: 14,
      ...DELTA,
      deltaLabel: "World",
      deltaCheckout: "/src/mono",
      gitstreamHistory: true,
      gitstreamRepo: "acme/old",
      gitstreamWebUrl: "https://gitstream.example.com",
      areaRepo: "acme/mono",
      draftNotes: "we use team labels",
      reviewSkill: "code-review",
      triageSkill: "triage",
      autoReview: true,
      autoReviewSkills: "code-review, security-review",
      autoReviewModel: "pi/anthropic/claude-fable-5-2 medium",
      ...SLACK,
      slackSweepMinutes: 60,
    };
    const first = await boot(legacy, []);
    expect(Object.keys(first.harness.registrations.settingsDescriptors)).toHaveLength(28);
    expect(await first.bb.storage.kv.get("settingsMigratedV1")).toBe(true);
    const expected = { ...DEFAULT_RADAR_SETTINGS, ...legacy, ghPath: join(tools, "gh"), dtPath: join(tools, "dt") };
    expect(await stored(first)).toEqual(expected);
    const firstView = await getView(first);
    expect(firstView.migratedThisBoot).toBe(true);
    expect(firstView.settings).toEqual({ ...expected, deltaEnabled: true, slackEnabled: true });
    expect(firstView.hosts.delta).toEqual({ host: "delta.example.com", repo: "acme/mono", label: "World" });

    const second = await reload(first);
    expect(Object.keys(second.harness.registrations.settingsDescriptors)).toHaveLength(0);
    const secondView = await getView(second);
    expect(secondView.migratedThisBoot).toBe(false);
    expect(secondView.settings).toEqual(firstView.settings);
    expect(secondView.hosts).toEqual(firstView.hosts);
    expect(await stored(second)).toEqual(expected);
    const snap = await snapshot(second);
    await setView(second, { refreshSeconds: 45 });
    expect(await stored(await reload(second))).toEqual({ ...expected, refreshSeconds: 45 });
    expect(snap).toMatchObject({ autoReview: true, maxAgeDays: 14, skills: { reviewSkill: "code-review" }, slack: { enabled: true } });
  });

  it("round-trips 0.5.9 KV without re-importing legacy values or clearing disabled features", async () => {
    setState({});
    const host = createFakePluginHost({ pluginId: "radar", settings: { reviewSkill: "legacy" } as never });
    const fixture = {
      ...DEFAULT_RADAR_SETTINGS, ...DELTA, ...SLACK,
      ghPath: join(tools, "gh"), dtPath: join(tools, "dt"), gsPath: "/custom/gs",
      deltaEnabled: false, slackEnabled: false, deltaLabel: "World", deltaCheckout: "~/src/world",
      gitstreamRepo: "org/history", gitstreamWebUrl: "https://history.example.com", gitstreamLabel: "Archive",
      gitstreamReviewSkill: "history", reviewSection: "", reviewSkill: "review", triageSkill: "issues",
      autoReviewModel: "pi/example medium", autoReviewSkills: "one, two", draftNotes: "one\ntwo",
      areaRepo: "org/world", aiBaseUrl: "https://ai.example.com", aiKeyEnv: "TEST_KEY", aiModel: "example",
      refreshSeconds: 47, maxAgeDays: 0, slackSweepMinutes: 33,
    };
    await host.bb.storage.kv.set("settingsMigratedV1", true);
    await host.bb.storage.kv.set("radarSettings", fixture);
    const first = await boot({}, [], { host });
    expect(Object.keys(first.harness.registrations.settingsDescriptors)).toHaveLength(0);
    expect((await getView(first)).settings).toEqual(fixture);
    await Promise.all([setView(first, { reviewSection: "  Work  " }), setView(first, { autoReview: true })]);
    const next = await reload(first);
    const expected = { ...fixture, reviewSection: "Work", autoReview: true };
    expect(await stored(next)).toEqual(expected);
    expect((await getView(next)).settings).toEqual(expected);
    expect(JSON.parse((await cli(next, "config", "list", "--json")).stdout!)).toEqual(expected);
  });

  it("what kv already holds wins over the legacy value", async () => {
    setState({});
    const host = createFakePluginHost({ pluginId: "radar", settings: { ghPath: join(tools, "gh"), dtPath: join(tools, "dt"), refreshSeconds: 120, reviewSkill: "legacy-skill" } as never });
    await host.bb.storage.kv.set("radarSettings", { refreshSeconds: 300 });
    const booted = await boot({}, [], { host });
    const view = await getView(booted);
    expect(view.settings.refreshSeconds).toBe(300);
    expect(view.settings.reviewSkill).toBe("legacy-skill");
  });

  it("an edit of the legacy card on the migration boot still applies, and keeps changes made through Radar", async () => {
    setState({});
    const host = await boot({}, []);
    await setView(host, { reviewSkill: "code-review" });
    await host.harness.setSettings({ autoReview: true, maxAgeDays: 7 });
    const view = await getView(host);
    expect(view.settings).toMatchObject({ autoReview: true, maxAgeDays: 7, reviewSkill: "code-review" });
    expect(await snapshot(host)).toMatchObject({ autoReview: true, maxAgeDays: 7 });
    // The legacy listener is synchronous; its kv write lands a moment later.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await stored(host)).toMatchObject({ autoReview: true, maxAgeDays: 7, reviewSkill: "code-review" });
  });
});

describe("turning Delta or Slack context off keeps what was configured", () => {
  it("Delta: off removes the host, the strings stay in kv, on restores it", async () => {
    setState({});
    const host = await boot({ ...DELTA, deltaCheckout: "/src/mono" }, []);
    expect((await getView(host)).hosts.delta).not.toBeNull();

    const off = await setView(host, { deltaEnabled: false });
    expect(off.hosts.delta).toBeNull();
    expect(off.problems).toEqual([]);
    expect(off.settings).toMatchObject({ ...DELTA, deltaCheckout: "/src/mono", deltaEnabled: false });
    expect((await snapshot(host)).hosts.delta).toBeNull();
    expect(await stored(host)).toMatchObject({ ...DELTA, deltaCheckout: "/src/mono", deltaEnabled: false });

    // Still off after a restart.
    const next = await reload(host);
    expect((await getView(next)).hosts.delta).toBeNull();
    const on = await setView(next, { deltaEnabled: true });
    expect(on.hosts.delta).toEqual({ host: "delta.example.com", repo: "acme/mono", label: "Delta" });
    expect(on.settings).toMatchObject({ ...DELTA, deltaEnabled: true });
  });

  it("Delta: on without a host or repo is on but not set up; a half-set one is reported", async () => {
    setState({});
    const host = await boot({}, []);
    const on = await setView(host, { deltaEnabled: true });
    expect(on.settings.deltaEnabled).toBe(true);
    expect(on.hosts.delta).toBeNull();
    const half = await setView(host, { deltaRepo: "acme/mono", deltaHost: "not a host" });
    expect(half.hosts.delta).toBeNull();
    expect(half.problems).toEqual(['Delta host "not a host" is not a host name']);
  });

  it("Slack context: off stops the feature, the endpoint and command stay, on restores it", async () => {
    setState({});
    const host = await boot(SLACK, []);
    expect((await snapshot(host)).slack.enabled).toBe(true);

    const off = await setView(host, { slackEnabled: false });
    expect(off.settings).toMatchObject({ ...SLACK, slackEnabled: false });
    expect((await snapshot(host)).slack.enabled).toBe(false);
    expect((await cli(host, "slack")).stdout).toMatch(/^Slack context is off/);
    expect(await stored(host)).toMatchObject({ ...SLACK, slackEnabled: false });

    const on = await setView(host, { slackEnabled: true });
    expect(on.settings).toMatchObject({ ...SLACK, slackEnabled: true });
    expect((await snapshot(host)).slack.enabled).toBe(true);
  });

  it("setting a host, repo or endpoint while switched off switches it back on", async () => {
    setState({});
    const host = await boot({ ...DELTA, ...SLACK }, []);
    await setView(host, { deltaEnabled: false, slackEnabled: false });
    expect((await cli(host, "config", "set", "deltaRepo", "acme/other")).exitCode).toBe(0);
    expect((await cli(host, "config", "set", "slackMcpUrl", "https://other.example.com/mcp")).exitCode).toBe(0);
    const view = await getView(host);
    expect(view.settings).toMatchObject({ deltaEnabled: true, slackEnabled: true, deltaRepo: "acme/other" });
    expect(view.hosts.delta).toMatchObject({ repo: "acme/other" });
    // Clearing a value while off does not switch it on, and an explicit flag in the same change wins.
    await setView(host, { deltaEnabled: false });
    expect((await setView(host, { deltaRepo: "" })).settings.deltaEnabled).toBe(false);
    expect((await setView(host, { deltaRepo: "acme/mono", deltaEnabled: false })).settings.deltaEnabled).toBe(false);
  });
});

describe("radar_settings_get / radar_settings_set", () => {
  it("returns the settings with the AI status, hosts and problems", async () => {
    setState({});
    const host = await boot({}, []);
    const view = await getView(host);
    expect(view.settings).toEqual({ ...DEFAULT_RADAR_SETTINGS, ghPath: join(tools, "gh"), dtPath: join(tools, "dt"), deltaEnabled: false, slackEnabled: false });
    expect(view.aiOverride).toBeNull();
    expect(typeof view.aiDetail).toBe("string");
    expect(view.hosts).toEqual({ gitstream: null, delta: null, areaRepo: "" });
    expect(view.problems).toEqual([]);
  });

  it("applies a change live, stores it trimmed, and signals the panel", async () => {
    setState({});
    const host = await boot({}, []);
    const before = host.harness.realtimeSignals.length;
    const view = await setView(host, { autoReview: true, refreshSeconds: 300, maxAgeDays: 0, reviewSkill: "  code-review  " });
    expect(view.settings).toMatchObject({ autoReview: true, refreshSeconds: 300, maxAgeDays: 0, reviewSkill: "code-review" });
    expect(await snapshot(host)).toMatchObject({ autoReview: true, maxAgeDays: 0, skills: { reviewSkill: "code-review" } });
    expect(await stored(host)).toMatchObject({ autoReview: true, refreshSeconds: 300, reviewSkill: "code-review" });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(host.harness.realtimeSignals.length).toBeGreaterThan(before);
    expect((await setView(host, { autoReview: false })).settings.autoReview).toBe(false);
    expect((await snapshot(host)).autoReview).toBe(false);
  });

  it("refuses an invalid value with its reason and changes nothing", async () => {
    setState({});
    const host = await boot(SLACK, []);
    await expect(setView(host, { slackMcpUrl: "http://insecure.example.com" })).rejects.toThrow("The Slack MCP endpoint must be an https:// URL.");
    await expect(setView(host, { refreshSeconds: 5, reviewSkill: "x" })).rejects.toThrow("Refresh interval must be at least 30 seconds.");
    await expect(setView(host, { bogus: true })).rejects.toThrow('Unknown setting "bogus"');
    const view = await getView(host);
    expect(view.settings).toMatchObject({ ...SLACK, refreshSeconds: 90, reviewSkill: "" });
    expect(await stored(host)).toMatchObject({ ...SLACK, refreshSeconds: 90, reviewSkill: "" });
  });

  it("a Gitstream history change shows in the hosts at once", async () => {
    setState({});
    const host = await boot({ gitstreamRepo: "acme/old", gitstreamWebUrl: "https://gitstream.example.com" }, []);
    expect((await getView(host)).hosts.gitstream).toBeNull();
    expect((await setView(host, { gitstreamHistory: true })).hosts.gitstream).toEqual({ repo: "acme/old", web: "https://gitstream.example.com", label: "Gitstream history" });
  });
});

describe("bb radar config", () => {
  it("lists every setting, as text and as JSON", async () => {
    setState({});
    const host = await boot({ ...DELTA }, []);
    for (const argv of [["config"], ["config", "list"]]) {
      const listed = await cli(host, ...argv);
      expect(listed.exitCode).toBe(0);
      const lines = listed.stdout!.split("\n");
      expect(lines).toHaveLength(30);
      expect(lines).toContain("refreshSeconds        90");
      expect(lines).toContain("deltaRepo             acme/mono");
      expect(lines).toContain("deltaEnabled          true");
    }
    const json = JSON.parse((await cli(host, "config", "list", "--json")).stdout!);
    expect(json).toMatchObject({ refreshSeconds: 90, ...DELTA, deltaEnabled: true, slackEnabled: false });
    expect(Object.keys(json)).toHaveLength(30);
  });

  it("gets, sets and unsets one setting, applying it live", async () => {
    setState({});
    const host = await boot({}, []);
    expect(await cli(host, "config", "get", "refreshSeconds")).toMatchObject({ exitCode: 0, stdout: "90" });
    expect(await cli(host, "config", "set", "refreshSeconds", "120")).toMatchObject({ exitCode: 0, stdout: "refreshSeconds = 120" });
    expect(await cli(host, "config", "get", "refreshSeconds", "--json")).toMatchObject({ exitCode: 0, stdout: "120" });
    expect(await cli(host, "config", "set", "autoReview", "true")).toMatchObject({ exitCode: 0 });
    expect((await snapshot(host)).autoReview).toBe(true);
    // A value with a space need not be quoted.
    expect(await cli(host, "config", "set", "autoReviewModel", "pi/anthropic/claude-fable-5-2", "medium")).toMatchObject({ exitCode: 0, stdout: "autoReviewModel = pi/anthropic/claude-fable-5-2 medium" });
    expect(await cli(host, "config", "set", "deltaHost", "delta.example.com")).toMatchObject({ exitCode: 0 });
    expect(await cli(host, "config", "set", "deltaRepo", "acme/mono")).toMatchObject({ exitCode: 0 });
    expect((await getView(host)).hosts.delta).toMatchObject({ host: "delta.example.com", repo: "acme/mono" });
    expect(await stored(host)).toMatchObject({ refreshSeconds: 120, autoReview: true, deltaRepo: "acme/mono" });

    expect(await cli(host, "config", "unset", "refreshSeconds")).toMatchObject({ exitCode: 0, stdout: "refreshSeconds = 90" });
    expect(await cli(host, "config", "reset", "autoReview")).toMatchObject({ exitCode: 0, stdout: "autoReview = false" });
    expect((await snapshot(host)).autoReview).toBe(false);
    // An on/off flag goes back to following what is configured.
    await cli(host, "config", "set", "deltaEnabled", "false");
    expect((await getView(host)).hosts.delta).toBeNull();
    expect(await cli(host, "config", "unset", "deltaEnabled")).toMatchObject({ exitCode: 0, stdout: "deltaEnabled = true (follows what is configured)" });
    expect((await stored(host))!.deltaEnabled).toBeUndefined();
    expect((await getView(host)).hosts.delta).not.toBeNull();
    // An empty string clears a text setting.
    expect(await cli(host, "config", "set", "deltaRepo", "")).toMatchObject({ exitCode: 0 });
    expect((await getView(host)).settings.deltaRepo).toBe("");
  });

  it("refuses bad input with exit code 1 and leaves the setting alone", async () => {
    setState({});
    const host = await boot({}, []);
    expect(await cli(host, "config", "set", "refreshSeconds", "5")).toMatchObject({ exitCode: 1, stderr: "Refresh interval must be at least 30 seconds." });
    expect(await cli(host, "config", "set", "refreshSeconds", "fast")).toMatchObject({ exitCode: 1, stderr: "refreshSeconds must be a number." });
    expect(await cli(host, "config", "set", "slackMcpUrl", "http://x.example.com")).toMatchObject({ exitCode: 1, stderr: "The Slack MCP endpoint must be an https:// URL." });
    expect(await cli(host, "config", "set", "deltaCheckout", "relative/path")).toMatchObject({ exitCode: 1 });
    expect(await cli(host, "config", "set", "nope", "1")).toMatchObject({ exitCode: 1, stderr: 'Unknown setting "nope". Run bb radar config list for the keys.' });
    expect(await cli(host, "config", "get", "nope")).toMatchObject({ exitCode: 1 });
    expect((await cli(host, "config", "set", "refreshSeconds")).exitCode).toBe(1);
    expect((await cli(host, "config", "get")).exitCode).toBe(1);
    expect((await cli(host, "config", "frobnicate", "x")).exitCode).toBe(1);
    expect((await getView(host)).settings).toMatchObject({ refreshSeconds: 90, slackMcpUrl: "", deltaCheckout: "" });
    expect((await cli(host, "help")).stdout).toContain("bb radar config set <key> <value>");
  });
});
