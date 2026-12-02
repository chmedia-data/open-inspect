// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { cleanup, render, screen } from "@testing-library/react";
import * as matchers from "@testing-library/jest-dom/matchers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PERMISSION_IDS } from "@open-inspect/shared/rbac";
import { SettingsPage } from "./settings-page";

expect.extend(matchers);

const mocks = vi.hoisted(() => ({
  search: "",
  permissions: new Set<string>(),
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(mocks.search),
}));
vi.mock("@/lib/sandbox-provider", () => ({ supportsRepoImages: () => true }));
vi.mock("@/hooks/use-current-user-authorization", () => ({
  useCurrentUserAuthorization: () => ({
    loading: false,
    hasPermission: (permission: string) => mocks.permissions.has(permission),
  }),
}));
vi.mock("@/hooks/use-teams", () => ({ useMeTeams: () => ({ teams: [], loading: false }) }));
vi.mock("./mcp-connections-settings", () => ({
  McpConnectionsSettings: () => <div>Connections panel</div>,
}));
vi.mock("./secrets-settings", () => ({ SecretsSettings: () => <div>Secrets panel</div> }));
vi.mock("./appearance-settings", () => ({
  AppearanceSettings: () => <div>Appearance panel</div>,
}));
vi.mock("./models-settings", () => ({ ModelsSettings: () => <div>Models panel</div> }));

beforeEach(() => {
  mocks.permissions = new Set(PERMISSION_IDS);
});
afterEach(cleanup);

describe("SettingsPage", () => {
  it.each([
    ["tab=mcp-connections", "Connections panel"],
    ["tab=models", "Models panel"],
    ["tab=mcp-connections&mcp=connected", "Connections panel"],
  ])("renders the panel a deep link names (%s)", async (search, panel) => {
    mocks.search = search;
    render(<SettingsPage />);
    expect(await screen.findByText(panel)).toBeInTheDocument();
  });

  it("opens the default section without a tab", async () => {
    mocks.search = "";
    render(<SettingsPage />);
    expect(await screen.findByText("Secrets panel")).toBeInTheDocument();
  });

  it("falls back to a visible section for unknown or forbidden tabs", async () => {
    mocks.search = "tab=secrets";
    mocks.permissions = new Set();
    render(<SettingsPage />);
    expect(await screen.findByText("Appearance panel")).toBeInTheDocument();
    expect(screen.queryByText("Secrets panel")).not.toBeInTheDocument();
  });
});
