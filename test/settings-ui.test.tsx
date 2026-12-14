// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { RadarSettingsView } from "../server";
import { DEFAULT_RADAR_SETTINGS, validateSettingsPatch } from "../settings";
import { SETTINGS_SECTIONS } from "../settings-ui";

const rpc = { call: vi.fn() };
let reload: () => void;
vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRpc: () => rpc,
  useRealtime: (_: string, callback: () => void) => { reload = callback; },
  experimental_ProviderModelPicker: ({ onChange }: { onChange: (value: object) => void }) => (
    <button onClick={() => onChange({ providerId: "pi", model: "example", reasoningLevel: "medium" })}>Picker</button>
  ),
}));
afterEach(cleanup);

function deferredSave() {
  let resolve!: (view: RadarSettingsView) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<RadarSettingsView>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function mount() {
  const view: RadarSettingsView = {
    settings: { ...DEFAULT_RADAR_SETTINGS, deltaEnabled: false, slackEnabled: false },
    aiOverride: null, aiDetail: "Ready", migratedThisBoot: false, problems: [],
    hosts: { delta: null, gitstream: null, areaRepo: "" },
  };
  rpc.call.mockReset().mockImplementation(async (method, patch) => {
    if (method === "radar_settings_set") {
      const checked = validateSettingsPatch(patch);
      if (!checked.ok) throw Error(checked.error);
      view.settings = { ...view.settings, ...checked.patch };
    }
    return { ...view };
  });
  const { container } = render(<>{SETTINGS_SECTIONS.map(({ component: Section, id }) => <Section key={id} />)}</>);
  await waitFor(() => expect(screen.getByText("Ready")).toBeTruthy());
  expect(rpc.call).toHaveBeenCalledTimes(1);
  return { user: userEvent.setup(), view, container };
}

it("keeps all five cards, switches and polling controls visible without setup clutter", async () => {
  const { container, user } = await mount();
  expect(SETTINGS_SECTIONS.map(s => s.title)).toEqual(["Sources", "Refresh & advanced", "Reviews", "Slack context", "AI & focus"]);
  expect(container.querySelectorAll(".radar-sset > .radar-scard")).toHaveLength(5);
  expect(screen.getByText(/gh auth login/)).toBeTruthy();
  expect(screen.getByLabelText("Refresh interval")).toBeTruthy();
  expect(screen.getByLabelText("Maximum item age")).toBeTruthy();
  await user.tab();
  expect(document.activeElement).toBe(screen.getByRole("switch", { name: "Delta" }));
  for (const [name, fields] of [
    ["Delta", ["Host", "Repository", "Rebase checkout"]],
    ["Gitstream history", ["Repository", "Web URL", "Display name", "Gitstream review skill"]],
    ["Auto Review", ["Auto Review skills"]],
    ["Summarize linked threads", ["MCP endpoint", "Token command", "Sweep interval"]],
  ] as const) {
    const toggle = screen.getByRole("switch", { name });
    for (const field of fields) expect(screen.queryByLabelText(field)).toBeNull();
    toggle.focus();
    await user.keyboard(" ");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("group", { name: name === "Summarize linked threads" ? "Slack context" : name })).toBeTruthy();
    for (const field of fields) expect(screen.getByLabelText(field)).toBeTruthy();
    if (name === "Auto Review") expect(screen.getByText("Auto Review model")).toBeTruthy();
    else expect(screen.getByText("Needs setup")).toBeTruthy();
    await user.keyboard("{Enter}");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    for (const field of fields) expect(screen.queryByLabelText(field)).toBeNull();
  }
});

it("uses switches alone for on/off state and only flags incomplete setup", async () => {
  const { user } = await mount();
  expect(screen.getByText(/Radar always uses GitHub/)).toBeTruthy();
  expect(screen.queryByRole("switch", { name: "GitHub" })).toBeNull();
  const switches = screen.getAllByRole("switch");
  expect(switches).toHaveLength(4);
  for (const checked of [false, true]) {
    if (checked) for (const toggle of switches) await user.click(toggle);
    expect(screen.queryAllByText(/^(on|off)$/i)).toHaveLength(0);
    expect(screen.getAllByRole("switch", { checked })).toHaveLength(4);
    expect(screen.queryAllByText("Needs setup")).toHaveLength(checked ? 3 : 0);
  }
});

it("opens Advanced by keyboard, links errors to drafts and returns focus after picker cancellation", async () => {
  const { user } = await mount();
  const advanced = screen.getByRole("button", { name: "Advanced" });
  expect(screen.queryByLabelText("GitHub CLI")).toBeNull();
  advanced.focus();
  await user.keyboard("{Enter}{Tab}");
  expect(advanced.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(screen.getByLabelText("GitHub CLI"));
  const url = screen.getByLabelText("Endpoint URL") as HTMLInputElement;
  await user.type(url, "http://invalid{Enter}");
  expect(url.value).toBe("http://invalid");
  expect(url.getAttribute("aria-invalid")).toBe("true");
  expect(url.getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id);
  await user.clear(url);
  await user.type(url, "https://example.org{Enter}");
  expect(screen.queryByRole("alert")).toBeNull();
  const choose = screen.getByText("Choose override");
  await user.click(choose);
  expect(screen.getByText("Picker")).toBeTruthy();
  await user.click(screen.getByText("Cancel"));
  expect(document.activeElement).toBe(choose);
  expect(choose.getAttribute("aria-expanded")).toBe("false");
});

it("keeps custom interval errors associated with the number and recovers on preset selection", async () => {
  const { user } = await mount();
  const select = screen.getByLabelText("Refresh interval");
  await user.selectOptions(select, "Custom…");
  await user.tab();
  const number = screen.getByRole("spinbutton", { name: "Refresh interval in seconds" });
  expect(document.activeElement).toBe(number);
  await user.clear(number);
  await user.type(number, "5{Enter}");
  expect(number.getAttribute("aria-describedby")).toContain(screen.getByRole("alert").id);
  await user.selectOptions(select, "120");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("spinbutton")).toBeNull();
});

it("keeps a pending switch focused and disclosed through realtime and concurrent saves, then rolls back a refusal", async () => {
  const { user } = await mount();
  const slow = deferredSave();
  rpc.call.mockReturnValueOnce(slow.promise);
  const delta = screen.getByRole("switch", { name: "Delta" });
  await user.click(delta);
  await user.keyboard(" ");
  expect(document.activeElement).toBe(delta);
  expect(delta.getAttribute("aria-disabled")).toBe("true");
  expect(screen.getByText("Saving…")).toBeTruthy();
  expect(rpc.call).toHaveBeenCalledTimes(2);
  await user.click(screen.getByRole("switch", { name: "Auto Review" }));
  reload();
  await waitFor(() => expect(rpc.call).toHaveBeenCalledTimes(4));
  expect(screen.getByLabelText("Host")).toBeTruthy();
  await act(async () => slow.reject(Error("Could not save")));
  expect(screen.getByRole("alert").textContent).toBe("Could not save");
  expect(screen.queryByLabelText("Host")).toBeNull();
  expect(screen.getByLabelText("Auto Review skills")).toBeTruthy();
});

it("does not mark newer edits saved or drop them when the prior blur finishes", async () => {
  const { user, view } = await mount();
  const slow = deferredSave();
  rpc.call.mockReturnValueOnce(slow.promise);
  const skill = screen.getByLabelText("PR review skill") as HTMLInputElement;
  await user.type(skill, "code{Enter}");
  await user.type(skill, "-review");
  await act(async () => slow.resolve({ ...view, settings: { ...view.settings, reviewSkill: "code" } }));
  expect(screen.queryByText("Saved")).toBeNull();
  expect(skill.value).toBe("code-review");
  await user.tab();
  expect(rpc.call).toHaveBeenLastCalledWith("radar_settings_set", { reviewSkill: "code-review" });
});

it("saves an explicit Auto Review model and restores the BB default", async () => {
  const { user, view } = await mount();
  await user.click(screen.getByRole("switch", { name: "Auto Review" }));
  const choose = screen.getByText("Choose model");
  await user.click(choose);
  expect((screen.getByText("Save") as HTMLButtonElement).disabled).toBe(true);
  await user.click(screen.getByText("Picker"));
  await user.click(screen.getByText("Save"));
  expect(view.settings.autoReviewModel).toBe("pi/example medium");
  await waitFor(() => expect(document.activeElement).toBe(choose));
  await user.click(screen.getByText("Use BB default"));
  expect(view.settings.autoReviewModel).toBe("");
});

it("keeps the new preset when the older save settles last", async () => {
  const { user } = await mount();
  const first = deferredSave();
  rpc.call.mockReturnValueOnce(first.promise);
  const select = screen.getByLabelText("Refresh interval") as HTMLSelectElement;
  await user.selectOptions(select, "120");
  await user.selectOptions(select, "300");
  expect(select.value).toBe("300");
  await act(async () => first.reject(Error("Older request failed")));
  await waitFor(() => expect(rpc.call).toHaveBeenCalledTimes(4));
  expect(select.value).toBe("300");
  expect(screen.queryByRole("alert")).toBeNull();
});
