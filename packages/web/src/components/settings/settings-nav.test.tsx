// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { cleanup, render, screen } from "@testing-library/react";
import * as matchers from "@testing-library/jest-dom/matchers";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsNav } from "./settings-nav";
import { getSettingsScope, resolveSettingsCategory } from "./settings-registry";

expect.extend(matchers);

const mocks = vi.hoisted(() => ({
  repoImagesEnabled: true,
  allowedPermissions: null as Set<string> | null,
  canEditTeam: false,
}));

vi.mock("@/lib/sandbox-provider", () => ({
  supportsRepoImages: () => mocks.repoImagesEnabled,
}));

vi.mock("@/hooks/use-current-user-authorization", () => ({
  useCurrentUserAuthorization: () => ({
    hasPermission: (permission: string) =>
      mocks.allowedPermissions === null || mocks.allowedPermissions.has(permission),
  }),
}));
vi.mock("@/hooks/use-teams", () => ({
  useMeTeams: () => ({
    teams: mocks.canEditTeam ? [{ capabilities: { canEditMetadata: true } }] : [],
    loading: false,
  }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  mocks.repoImagesEnabled = true;
  mocks.allowedPermissions = null;
  mocks.canEditTeam = false;
});

function renderSettingsNav(
  props: Omit<ComponentProps<typeof SettingsNav>, "onSelect" | "scope"> & {
    onSelect?: ComponentProps<typeof SettingsNav>["onSelect"];
    scope?: ComponentProps<typeof SettingsNav>["scope"];
  }
) {
  return render(
    <SettingsNav onSelect={vi.fn()} scope={getSettingsScope(props.activeCategory)} {...props} />
  );
}

describe("SettingsNav", () => {
  it("resolves defaults and deep links to an authorized category", () => {
    const hasNoWorkspacePermissions = () => false;

    expect(resolveSettingsCategory(null, true, hasNoWorkspacePermissions)).toBe("appearance");
    expect(resolveSettingsCategory("secrets", true, hasNoWorkspacePermissions)).toBe("appearance");
    expect(resolveSettingsCategory("mcp-connections", true, hasNoWorkspacePermissions)).toBe(
      "mcp-connections"
    );
    expect(
      resolveSettingsCategory(
        "environments",
        true,
        (permission) => permission === "environments.read"
      )
    ).toBe("environments");
  });

  it("lists the active scope's sections, ungrouped ones first, then labelled groups", () => {
    renderSettingsNav({ activeCategory: "secrets" });

    const nav = screen.getByRole("navigation", { name: "Settings" });
    const headings = Array.from(nav.querySelectorAll("h2")).map((heading) => heading.textContent);
    expect(headings).toEqual(["Agent", "Runtime", "Governance"]);
    const sections = Array.from(nav.querySelectorAll("button")).map((button) => button.textContent);
    expect(sections.slice(0, 4)).toEqual([
      "Workspace access",
      "Teams",
      "Integrations",
      "MCP Servers",
    ]);
    expect(screen.queryByRole("button", { name: "Appearance" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Secrets" })).toHaveAttribute("aria-current", "page");
  });

  it("lists personal sections for a personal category", () => {
    renderSettingsNav({ activeCategory: "appearance" });

    expect(screen.getByRole("heading", { name: "API & MCP" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Appearance" })).toHaveAttribute(
      "aria-current",
      "page"
    );
    expect(screen.getByRole("button", { name: "Connections" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Secrets" })).not.toBeInTheDocument();
  });

  it("searches every scope by label, description, and keywords", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    renderSettingsNav({ activeCategory: "appearance", onSelect });

    await user.type(screen.getByRole("searchbox", { name: "Search settings" }), "request source");

    expect(screen.getByRole("heading", { name: "Runtime" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Appearance" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Source control" }));
    expect(onSelect).toHaveBeenCalledWith("scm");

    await user.clear(screen.getByRole("searchbox", { name: "Search settings" }));
    await user.type(screen.getByRole("searchbox", { name: "Search settings" }), "zzzz");
    expect(screen.getByText(/No settings match/)).toBeInTheDocument();
  });

  it("focuses the search with / and clears it with Escape", async () => {
    const user = userEvent.setup();
    renderSettingsNav({ activeCategory: "appearance" });
    const search = screen.getByRole("searchbox", { name: "Search settings" });

    await user.keyboard("/");
    expect(search).toHaveFocus();
    expect(search).toHaveValue("");

    await user.type(search, "theme");
    await user.keyboard("{Escape}");
    expect(search).toHaveValue("");
  });

  it("links help resources in a new tab", () => {
    renderSettingsNav({ activeCategory: "appearance" });

    expect(screen.getByRole("link", { name: /Documentation/ })).toHaveAttribute("target", "_blank");
    expect(screen.getByRole("link", { name: /Report a bug/ })).toHaveAttribute("target", "_blank");
  });

  it("uses the shared focus treatment for navigation and search", () => {
    renderSettingsNav({ activeCategory: "appearance" });

    expect(screen.getByRole("searchbox", { name: "Search settings" })).toHaveClass(
      "focus-visible:ring-2"
    );
    expect(screen.getByRole("button", { name: "Appearance" })).toHaveClass("focus-visible:ring-2");
  });

  it("hides image settings when the sandbox provider does not support them", () => {
    mocks.repoImagesEnabled = false;
    renderSettingsNav({ activeCategory: "secrets" });

    expect(screen.queryByRole("button", { name: "Images" })).not.toBeInTheDocument();
  });

  it("hides settings that require unavailable permissions", () => {
    mocks.allowedPermissions = new Set();
    renderSettingsNav({ activeCategory: "appearance" });

    expect(screen.getByRole("button", { name: "Appearance" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Keyboard" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connections" })).toBeInTheDocument();
    cleanup();
    renderSettingsNav({ activeCategory: "appearance", scope: "workspace" });
    expect(screen.queryByRole("button", { name: "Secrets" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Workspace access" })).not.toBeInTheDocument();
  });

  it("shows Teams for a team lead without workspace management permission", () => {
    mocks.allowedPermissions = new Set();
    mocks.canEditTeam = true;
    renderSettingsNav({ activeCategory: "teams" });
    expect(screen.getByRole("button", { name: "Teams" })).toBeInTheDocument();
  });

  it.each([
    ["global secret management", ["global_secrets.manage"]],
    ["repository read and secret management", ["repositories.read", "repositories.secrets.manage"]],
  ])("shows secrets with %s", (_description, permissions) => {
    mocks.allowedPermissions = new Set(permissions);
    renderSettingsNav({ activeCategory: "secrets" });

    expect(screen.getByRole("button", { name: "Secrets" })).toBeInTheDocument();
  });

  it("hides secrets from repository secret managers without repository read access", () => {
    mocks.allowedPermissions = new Set(["repositories.secrets.manage"]);
    renderSettingsNav({ activeCategory: "appearance", scope: "workspace" });

    expect(screen.queryByRole("button", { name: "Secrets" })).not.toBeInTheDocument();
  });

  it("shows Memories to session creators without memory management permission", () => {
    mocks.allowedPermissions = new Set(["sessions.create"]);
    renderSettingsNav({ activeCategory: "memories" });

    expect(screen.getByRole("button", { name: "Memories" })).toBeInTheDocument();
  });

  it("keeps read-level sandbox and environment panels visible", () => {
    mocks.allowedPermissions = new Set(["environments.read", "integrations.read"]);
    renderSettingsNav({ activeCategory: "environments" });

    expect(screen.getByRole("button", { name: "Environments" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sandbox" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Integrations" })).toBeInTheDocument();
  });
});
