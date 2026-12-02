import { describe, expect, it } from "vitest";
import { SettingsPage } from "@/components/settings/settings-page";
import { IntegrationSettingsPage } from "@/components/settings/integration-settings-page";
import { TeamSettingsPage } from "@/components/settings/team-settings-page";
import DirectSettings from "./settings/page";
import DirectIntegration from "./settings/integrations/[id]/page";
import DirectTeam from "./settings/teams/[id]/page";
import InterceptedSettings from "./(.)settings/page";
import InterceptedIntegration from "./(.)settings/integrations/[id]/page";
import InterceptedTeam from "./(.)settings/teams/[id]/page";
import RootModal from "./page";
import OtherPageModal from "./[...catchAll]/page";
import DefaultModal from "./default";
import BackgroundSettings from "../settings/page";
import BackgroundIntegration from "../settings/integrations/[id]/page";
import BackgroundTeam from "../settings/teams/[id]/page";

// Settings URLs render in the @modal slot whether they are loaded directly (settings/) or reached
// by in-app navigation (the (.)settings interception), so a deep link and a click show one modal.
describe("settings modal routes", () => {
  it("serves the same settings pages loaded directly and opened from the app", () => {
    expect(DirectSettings).toBe(SettingsPage);
    expect(InterceptedSettings).toBe(SettingsPage);
    expect(DirectIntegration).toBe(IntegrationSettingsPage);
    expect(InterceptedIntegration).toBe(IntegrationSettingsPage);
    expect(DirectTeam).toBe(TeamSettingsPage);
    expect(InterceptedTeam).toBe(TeamSettingsPage);
  });

  it("closes the modal slot on every other page", () => {
    expect(RootModal()).toBeNull();
    expect(OtherPageModal()).toBeNull();
    expect(DefaultModal()).toBeNull();
  });

  it("renders only a background for settings URLs in the page slot", () => {
    expect(BackgroundSettings()).toBeNull();
    expect(BackgroundIntegration()).toBeNull();
    expect(BackgroundTeam()).toBeNull();
  });
});
