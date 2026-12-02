// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import * as matchers from "@testing-library/jest-dom/matchers";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PERMISSION_IDS } from "@open-inspect/shared/rbac";
import { SettingsShell } from "./settings-shell";
import { useSettingsUnsavedChanges } from "./settings-navigation-guard";
import {
  observeSettingsLocation,
  resetSettingsHistoryForTests,
  SETTINGS_DEPTH_STATE_KEY,
} from "./settings-history";

expect.extend(matchers);

const mocks = vi.hoisted(() => ({
  isMobile: false,
  pathname: "/settings",
  tab: "secrets" as string | null,
  permissions: [] as string[],
  replace: vi.fn(),
  push: vi.fn(),
  canEditTeam: false,
  teamsError: false,
  teamsLoading: false,
}));

vi.mock("next/navigation", () => ({
  usePathname: () => mocks.pathname,
  useRouter: () => ({ push: mocks.push, replace: mocks.replace }),
  useSearchParams: () => new URLSearchParams(mocks.tab ? `tab=${mocks.tab}` : ""),
}));

vi.mock("@/lib/sandbox-provider", () => ({ supportsRepoImages: () => true }));
vi.mock("@/lib/auth-session", () => ({
  useAuthSession: () => ({ data: { user: { name: "Ada Lovelace", image: null } } }),
}));
vi.mock("@/hooks/use-keyboard-shortcuts", async () => {
  const { DEFAULT_KEYBOARD_SHORTCUTS } =
    await import("@open-inspect/shared/types/keyboard-shortcuts");
  return { useKeyboardShortcuts: () => ({ shortcuts: DEFAULT_KEYBOARD_SHORTCUTS }) };
});
vi.mock("@/hooks/use-current-user-authorization", () => ({
  useCurrentUserAuthorization: () => ({
    authorization: { permissions: mocks.permissions },
    loading: false,
    hasPermission: (permission: string) => mocks.permissions.includes(permission),
  }),
}));
vi.mock("@/hooks/use-teams", () => ({
  useMeTeams: () => ({
    teams: mocks.canEditTeam ? [{ capabilities: { canEditMetadata: true } }] : [],
    loading: mocks.teamsLoading,
    error: mocks.teamsError ? new Error("Unavailable") : null,
  }),
}));

/** Puts the browser on `href`, as the app's history tracker would have seen it. */
function visit(href: string, state: unknown = { __NA: true }) {
  window.history.replaceState(state, "", href);
  const url = new URL(href, window.location.origin);
  observeSettingsLocation(url.pathname, `${url.pathname}${url.search}`);
}

function Editor() {
  useSettingsUnsavedChanges(true);
  return <input aria-label="Draft rule" defaultValue="unfinished@example.com" />;
}

beforeEach(() => {
  Object.assign(mocks, { isMobile: false, pathname: "/settings", tab: "secrets" });
  mocks.permissions = [...PERMISSION_IDS];
  mocks.canEditTeam = false;
  mocks.teamsError = false;
  mocks.teamsLoading = false;
  mocks.replace.mockClear();
  mocks.push.mockClear();
  resetSettingsHistoryForTests();
  window.history.replaceState(null, "", "/settings?tab=secrets");
  vi.stubGlobal("matchMedia", () => ({
    matches: mocks.isMobile,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("SettingsShell modal", () => {
  it("opens as a modal dialog over the app, with the content and navigation inside it", () => {
    render(
      <>
        <button type="button">App behind</button>
        <SettingsShell>Secrets panel</SettingsShell>
      </>
    );

    const dialog = screen.getByRole("dialog", { name: "Settings" });
    expect(within(dialog).getByText("Secrets panel")).toBeInTheDocument();
    expect(within(dialog).getByRole("navigation", { name: "Settings" })).toBeInTheDocument();
    // Focus moves into the dialog and the app behind it is hidden from assistive tech.
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(screen.getByText("App behind").closest("[aria-hidden=true]")).not.toBeNull();
  });

  it("opens a deep-linked tab on its section and scope", () => {
    mocks.tab = "mcp-connections";

    render(<SettingsShell>Connections panel</SettingsShell>);

    expect(screen.getByRole("button", { name: "Connections" })).toHaveAttribute(
      "aria-current",
      "page"
    );
    expect(screen.getByRole("radio", { name: "Personal Settings" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
    expect(screen.queryByRole("button", { name: "Secrets" })).not.toBeInTheDocument();
  });

  it("switches scope to the scope's entry section", async () => {
    const user = userEvent.setup();
    mocks.tab = "appearance";
    render(<SettingsShell>Appearance panel</SettingsShell>);

    await user.click(screen.getByRole("radio", { name: "Workspace Settings" }));

    expect(window.location.search).toBe("?tab=secrets");
  });

  it("hides the scope toggle when the user can open only personal settings", () => {
    mocks.tab = "appearance";
    mocks.permissions = [];

    render(<SettingsShell>Appearance panel</SettingsShell>);

    expect(screen.queryByRole("group", { name: "Settings scope" })).not.toBeInTheDocument();
    expect(screen.getByText("Settings", { selector: "span" })).toBeInTheDocument();
  });

  it("swaps sections in place on the settings page, keeping the entry's settings state", () => {
    window.history.replaceState({ [SETTINGS_DEPTH_STATE_KEY]: 0 }, "", "/settings?tab=secrets");
    const length = window.history.length;

    render(<SettingsShell>Secrets panel</SettingsShell>);
    fireEvent.click(screen.getByRole("button", { name: "Models" }));

    expect(window.location.search).toBe("?tab=models");
    expect(window.history.length).toBe(length);
    expect(window.history.state).toMatchObject({ [SETTINGS_DEPTH_STATE_KEY]: 0 });
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it("pushes a section opened from a nested settings route", () => {
    mocks.pathname = "/settings/integrations/github";
    mocks.tab = null;

    render(<SettingsShell>Integration settings</SettingsShell>);
    expect(screen.getByRole("button", { name: "Integrations" })).toHaveAttribute(
      "aria-current",
      "page"
    );
    fireEvent.click(screen.getByRole("button", { name: "Models" }));

    expect(mocks.push).toHaveBeenCalledWith("/settings?tab=models");
  });

  it("confirms section changes while a panel has unsaved changes", () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(
      <SettingsShell>
        <Editor />
      </SettingsShell>
    );

    fireEvent.click(screen.getByRole("button", { name: "Models" }));
    expect(confirm).toHaveBeenCalledWith("Discard unsaved changes?");
    expect(window.location.search).toBe("?tab=secrets");

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Models" }));
    expect(window.location.search).toBe("?tab=models");
  });
});

describe("SettingsShell closing", () => {
  it("goes back to the page it was opened from", () => {
    visit("/session/abc");
    visit("/settings?tab=secrets", { __NA: true });
    const go = vi.spyOn(window.history, "go").mockImplementation(() => {});

    render(<SettingsShell>Secrets panel</SettingsShell>);
    const back = screen.getByRole("link", { name: "Back to app" });
    expect(back).toHaveAttribute("href", "/session/abc");
    fireEvent.click(back);

    expect(go).toHaveBeenCalledWith(-1);
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it("goes back past settings entries pushed since it opened", () => {
    visit("/automations");
    visit("/settings?tab=integrations");
    visit("/settings/integrations/github");
    const go = vi.spyOn(window.history, "go").mockImplementation(() => {});
    mocks.pathname = "/settings/integrations/github";
    mocks.tab = null;

    render(<SettingsShell>Integration settings</SettingsShell>);
    fireEvent.click(screen.getByRole("link", { name: "Back to app" }));

    expect(go).toHaveBeenCalledWith(-2);
  });

  it("goes to the app root when settings was loaded directly", () => {
    visit("/settings?tab=mcp-connections");
    mocks.tab = "mcp-connections";
    const go = vi.spyOn(window.history, "go").mockImplementation(() => {});

    render(<SettingsShell>Connections panel</SettingsShell>);
    const back = screen.getByRole("link", { name: "Back to app" });
    expect(back).toHaveAttribute("href", "/");
    fireEvent.click(back);

    expect(mocks.push).toHaveBeenCalledWith("/");
    expect(go).not.toHaveBeenCalled();
  });

  it("closes on Escape", () => {
    visit("/");
    visit("/settings?tab=secrets");
    const go = vi.spyOn(window.history, "go").mockImplementation(() => {});

    render(<SettingsShell>Secrets panel</SettingsShell>);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

    expect(go).toHaveBeenCalledWith(-1);
  });

  it("clears a non-empty settings search on Escape instead of closing", async () => {
    const user = userEvent.setup();
    const go = vi.spyOn(window.history, "go").mockImplementation(() => {});
    render(<SettingsShell>Secrets panel</SettingsShell>);

    const search = screen.getByRole("searchbox", { name: "Search settings" });
    await user.type(search, "models");
    await user.keyboard("{Escape}");

    expect(search).toHaveValue("");
    expect(go).not.toHaveBeenCalled();
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it("confirms closing with unsaved changes and does not ask again", () => {
    visit("/");
    visit("/settings?tab=secrets");
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const go = vi.spyOn(window.history, "go").mockImplementation(() => {});
    render(
      <SettingsShell>
        <Editor />
      </SettingsShell>
    );

    fireEvent.click(screen.getByRole("link", { name: "Back to app" }));
    expect(confirm).toHaveBeenCalledOnce();
    expect(go).not.toHaveBeenCalled();

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole("link", { name: "Back to app" }));
    expect(go).toHaveBeenCalledWith(-1);
    confirm.mockClear();
    fireEvent.click(screen.getByRole("link", { name: "Back to app" }));
    expect(confirm).not.toHaveBeenCalled();
  });

  it("leaves modifier and new-tab clicks on Back to app to the browser", () => {
    const go = vi.spyOn(window.history, "go").mockImplementation(() => {});
    render(<SettingsShell>Secrets panel</SettingsShell>);
    const link = screen.getByRole("link", { name: "Back to app" });
    const prevented: boolean[] = [];
    const observe = (event: MouseEvent) => {
      prevented.push(event.defaultPrevented);
      event.preventDefault();
    };
    window.addEventListener("click", observe);
    try {
      for (const modifier of ["ctrlKey", "metaKey", "shiftKey", "altKey"]) {
        fireEvent.click(link, { [modifier]: true });
      }
    } finally {
      window.removeEventListener("click", observe);
    }
    expect(prevented).toEqual([false, false, false, false]);
    expect(go).not.toHaveBeenCalled();
    expect(mocks.push).not.toHaveBeenCalled();
  });
});

describe("SettingsShell mobile", () => {
  it("collapses the navigation into a section picker", () => {
    mocks.isMobile = true;

    render(<SettingsShell>Secrets panel</SettingsShell>);

    expect(screen.queryByRole("navigation", { name: "Settings" })).not.toBeInTheDocument();
    const picker = screen.getByRole("combobox", { name: "Settings section" });
    expect(picker).toHaveTextContent("Secrets");

    fireEvent.click(picker);
    fireEvent.keyDown(picker, { key: "Enter" });
    expect(screen.queryByRole("option", { name: "Appearance" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "Models" }));
    expect(window.location.search).toBe("?tab=models");
    expect(screen.getByRole("link", { name: "Back to app" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Workspace Settings" })).toBeInTheDocument();
  });
});

describe("SettingsShell permissions", () => {
  it("canonicalizes an unauthorized settings query in place", () => {
    mocks.tab = "secrets";
    mocks.permissions = [];

    render(<SettingsShell>Secret settings</SettingsShell>);

    expect(window.location.search).toBe("?tab=appearance");
    expect(mocks.replace).not.toHaveBeenCalled();
    expect(screen.queryByText("Secret settings")).not.toBeInTheDocument();
  });

  it("does not let a dirty editor block a permission-driven redirect", () => {
    mocks.tab = "workspace";
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { rerender } = render(
      <SettingsShell>
        <Editor />
      </SettingsShell>
    );
    mocks.permissions = [];
    rerender(
      <SettingsShell>
        <Editor />
      </SettingsShell>
    );
    expect(window.location.search).toBe("?tab=appearance");
    expect(screen.queryByRole("textbox", { name: "Draft rule" })).not.toBeInTheDocument();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("replaces an unauthorized nested settings route", () => {
    mocks.pathname = "/settings/integrations/github";
    mocks.tab = null;
    mocks.permissions = [];

    render(<SettingsShell>Integration settings</SettingsShell>);

    expect(mocks.replace).toHaveBeenCalledWith("/settings?tab=appearance");
    expect(screen.queryByText("Integration settings")).not.toBeInTheDocument();
  });

  it("does not block unrelated settings while team memberships load", () => {
    mocks.pathname = "/settings/integrations/github";
    mocks.tab = null;
    mocks.teamsLoading = true;
    render(<SettingsShell>Integration settings</SettingsShell>);
    expect(screen.getByText("Integration settings")).toBeInTheDocument();
  });

  it("keeps a team lead on the nested team settings route", () => {
    mocks.pathname = "/settings/teams/team_one";
    mocks.tab = null;
    mocks.permissions = [];
    mocks.canEditTeam = true;
    render(<SettingsShell>Team details</SettingsShell>);
    expect(screen.getByText("Team details")).toBeInTheDocument();
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it("shows an error without redirecting when team memberships fail to load", () => {
    mocks.pathname = "/settings/teams/team_one";
    mocks.tab = null;
    mocks.permissions = [];
    mocks.teamsError = true;
    render(<SettingsShell>Team details</SettingsShell>);
    expect(mocks.replace).not.toHaveBeenCalled();
    expect(screen.getByText("Failed to load teams.")).toBeInTheDocument();
    expect(screen.queryByText("Team details")).not.toBeInTheDocument();
  });

  it("keeps the app's global shortcuts inert while settings is open", () => {
    const onWindowKeyDown = vi.fn((event: KeyboardEvent) => event.defaultPrevented);
    window.addEventListener("keydown", onWindowKeyDown);
    try {
      render(<SettingsShell>Secrets panel</SettingsShell>);
      act(() => {
        fireEvent.keyDown(screen.getByRole("dialog"), { key: "k", code: "KeyK", metaKey: true });
      });
    } finally {
      window.removeEventListener("keydown", onWindowKeyDown);
    }
    expect(onWindowKeyDown).toHaveReturnedWith(true);
  });
});
