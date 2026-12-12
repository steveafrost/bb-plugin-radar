import { describe, expect, it } from "vitest";
import type {
  PluginAppBuilder,
  PluginContentScriptRegistration,
  PluginNavPanelRegistration,
  PluginSettingsSectionRegistration,
} from "@get-bb/plugin-sdk/app";
import appDefinition from "../app";

describe("app registrations", () => {
  it("registers experimental_useBadge on the board navPanel and registers no content scripts", () => {
    const navPanels: PluginNavPanelRegistration[] = [];
    const settingsSections: PluginSettingsSectionRegistration[] = [];
    const contentScripts: PluginContentScriptRegistration[] = [];

    const builder = {
      slots: {
        navPanel(registration: PluginNavPanelRegistration) {
          navPanels.push(registration);
        },
        settingsSection(registration: PluginSettingsSectionRegistration) {
          settingsSections.push(registration);
        },
      },
      contentScripts: {
        register(registration: PluginContentScriptRegistration) {
          contentScripts.push(registration);
        },
      },
    } as unknown as PluginAppBuilder;

    appDefinition.setup(builder);

    expect(contentScripts).toHaveLength(0);
    expect(settingsSections.map((section) => section.id)).toEqual(["sources", "reviews", "ai-focus", "slack", "advanced"]);
    expect(navPanels).toHaveLength(1);
    const board = navPanels[0]!;
    expect(board.id).toBe("board");
    expect(typeof board.experimental_useBadge).toBe("function");
  });
});
