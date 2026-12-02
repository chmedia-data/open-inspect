// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import * as matchers from "@testing-library/jest-dom/matchers";
import { SessionSidebar } from "./session-sidebar";

expect.extend(matchers);

const { mockHook, authorization, teamContext } = vi.hoisted(() => ({
  mockHook: vi.fn(),
  authorization: { permissions: null as Set<string> | null },
  teamContext: { loading: false },
}));

vi.mock("@/hooks/use-sidebar-sessions", () => ({ useSidebarSessions: mockHook }));
vi.mock("@/hooks/use-active-team", () => ({
  useActiveTeam: () => ({
    activeTeamId: null,
    scope: undefined,
    canListAllTeams: false,
    teams: [],
    setActiveTeam: vi.fn(),
    loading: teamContext.loading,
  }),
}));
vi.mock("@/lib/auth-session", () => ({
  useAuthSession: () => ({ data: { user: { name: "Test User", email: "test@example.com" } } }),
  signOut: vi.fn(),
}));
vi.mock("@/hooks/use-media-query", () => ({ useIsMobile: () => false }));
vi.mock("@/hooks/use-environments", () => ({ useEnvironments: () => ({ environments: [] }) }));
vi.mock("@/hooks/use-current-user-authorization", () => ({
  useCurrentUserAuthorization: () => ({
    hasPermission: (permission: string) =>
      authorization.permissions === null || authorization.permissions.has(permission),
  }),
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn() }),
}));

function session(id: string, title: string, parentSessionId: string | null = null) {
  return {
    id,
    title,
    repoOwner: "open-inspect",
    repoName: "open-inspect",
    model: "test-model",
    reasoningEffort: null,
    baseBranch: "main",
    status: "active" as const,
    parentSessionId,
    spawnSource: parentSessionId ? ("agent" as const) : ("user" as const),
    spawnDepth: parentSessionId ? 1 : 0,
    automationId: null,
    automationRunId: null,
    scmLogin: "octocat",
    userId: "user_test",
    totalCost: 0,
    activeDurationMs: 0,
    messageCount: 0,
    prCount: 0,
    environmentId: null,
    readState: { latestMessageId: null, version: 0, unread: false } as const,
    capabilities: {
      canRead: true,
      canCollaborate: true,
      canManageLifecycle: true,
      canDelete: true,
      canSandbox: true,
      canManageCollaborators: true,
      canChangeVisibility: true,
    },
    createdAt: 1,
    updatedAt: 2,
  };
}

const noPagination = {
  hasMore: false,
  loadingMore: false,
  loadMore: vi.fn(),
  retry: vi.fn(async () => undefined),
};

beforeEach(() => {
  const values: Record<string, string> = {};
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values[key] ?? null,
    setItem: (key: string, value: string) => {
      values[key] = value;
    },
  });
  authorization.permissions = null;
  teamContext.loading = false;
  const attention = session("attention", "Needs review");
  const running = session("running", "Implementing inbox");
  const child = session("child", "Checking tests", running.id);
  const recent = {
    ...session("recent", "Finished work"),
    repoOwner: "chmedia-data",
    repoName: "chm-dbt",
    baseBranch: "master",
    status: "completed" as const,
    // Older than the open-inspect rows, so its group sorts second.
    updatedAt: 1,
  };
  mockHook.mockReturnValue({
    needsAttention: [attention],
    // One root row whose hierarchy holds two unread sessions.
    attentionUnreadCount: 2,
    inProgress: [running],
    finished: [recent],
    childrenMap: new Map([[running.id, [child]]]),
    unreadDescendantRootIds: new Set<string>(),
    loading: false,
    sessionsError: undefined,
    refreshSnapshot: vi.fn(async () => undefined),
    sectionPagination: {
      needsAttention: noPagination,
      inProgress: noPagination,
      finished: noPagination,
    },
    sessionCreatorFilter: "all",
    setSessionCreatorFilter: vi.fn(),
    handleSessionArchived: vi.fn(),
    handleMarkLatestMessageRead: vi.fn(),
    handleMarkAllAttentionRead: vi.fn(async () => 1),
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("SessionSidebar", () => {
  it("renders the shared application destinations in the rail", () => {
    render(<SessionSidebar />);

    const rail = screen.getByRole("navigation", { name: "Application" });
    expect(within(rail).getByRole("link", { name: "Settings" })).toHaveAttribute(
      "href",
      "/settings"
    );
    expect(within(rail).getByRole("link", { name: "Automations" })).toHaveAttribute(
      "href",
      "/automations"
    );
    expect(within(rail).getByRole("link", { name: "Analytics" })).toHaveAttribute(
      "href",
      "/analytics"
    );
    expect(
      within(rail).getByRole("button", { name: "Signed in as Test User" })
    ).toBeInTheDocument();
  });

  it("hides application destinations without their canonical read permission", () => {
    authorization.permissions = new Set(["automations.read"]);

    render(<SessionSidebar />);

    expect(screen.getByRole("link", { name: "Automations" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Analytics" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /New session/ })).not.toBeInTheDocument();
  });

  it("groups sessions by repository with nested descendants", () => {
    render(<SessionSidebar />);

    const inspect = screen.getByRole("region", { name: "open-inspect" });
    expect(within(inspect).getByText("Needs review")).toBeInTheDocument();
    expect(within(inspect).getByText("Implementing inbox")).toBeInTheDocument();
    expect(within(inspect).getByText("Checking tests")).toBeInTheDocument();
    const dbt = screen.getByRole("region", { name: "chm-dbt" });
    expect(within(dbt).getByText("Finished work")).toBeInTheDocument();
    // Rows no longer repeat the repository their group names.
    expect(screen.queryByText(/open-inspect\/open-inspect/)).not.toBeInTheDocument();
  });

  it("names a branch only when it differs from the group's default", () => {
    const value = mockHook();
    const onBranch = {
      ...value.finished[0],
      id: "branch",
      title: "Branch work",
      baseBranch: "data-1-fix",
    };
    mockHook.mockReturnValue({
      ...value,
      finished: [...value.finished, { ...value.finished[0], id: "other" }, onBranch],
    });
    render(<SessionSidebar />);

    const dbt = screen.getByRole("region", { name: "chm-dbt" });
    expect(within(dbt).getByText("data-1-fix")).toBeInTheDocument();
    expect(within(dbt).queryByText("master")).not.toBeInTheDocument();
  });

  it("shows a status glyph on every row", () => {
    render(<SessionSidebar />);

    expect(screen.getByRole("link", { name: /Running Implementing inbox/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Completed Finished work/ })).toBeInTheDocument();
  });

  it("shows a skeleton list instead of groups while sessions load", () => {
    mockHook.mockReturnValue({ ...mockHook(), loading: true });

    render(<SessionSidebar />);

    const skeleton = screen.getByRole("status", { name: "Loading sessions" });
    expect(skeleton).toHaveClass("animate-pulse", "motion-reduce:animate-none");
    expect(screen.queryByRole("region", { name: "open-inspect" })).not.toBeInTheDocument();
    expect(screen.queryByText("Needs review")).not.toBeInTheDocument();
  });

  it("filters to one category from the status summary and back", () => {
    render(<SessionSidebar />);

    const needYou = screen.getByRole("button", { name: "1 Need you" });
    const running = screen.getByRole("button", { name: "1 Running" });
    expect(needYou).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(needYou);
    expect(needYou).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("Needs review")).toBeInTheDocument();
    expect(screen.queryByText("Implementing inbox")).not.toBeInTheDocument();
    expect(screen.queryByText("Finished work")).not.toBeInTheDocument();

    fireEvent.click(running);
    expect(needYou).toHaveAttribute("aria-pressed", "false");
    expect(running).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText("Needs review")).not.toBeInTheDocument();
    expect(screen.getByText("Implementing inbox")).toBeInTheDocument();

    fireEvent.click(running);
    expect(screen.getByText("Needs review")).toBeInTheDocument();
    expect(screen.getByText("Finished work")).toBeInTheDocument();
  });

  it("says when a status filter leaves nothing to show", () => {
    mockHook.mockReturnValue({ ...mockHook(), inProgress: [], childrenMap: new Map() });
    render(<SessionSidebar />);

    fireEvent.click(screen.getByRole("button", { name: "0 Running" }));
    expect(screen.getByText("Nothing is running")).toBeInTheDocument();
  });

  it("marks counts that unloaded pages could raise", () => {
    const value = mockHook();
    mockHook.mockReturnValue({
      ...value,
      sectionPagination: {
        ...value.sectionPagination,
        inProgress: { ...noPagination, hasMore: true },
      },
    });
    render(<SessionSidebar />);

    expect(screen.getByRole("button", { name: "1+ Running" })).toBeInTheDocument();
  });

  it("toggles the Mine filter", () => {
    const { setSessionCreatorFilter } = mockHook();
    const { unmount } = render(<SessionSidebar />);

    const mine = screen.getByRole("button", { name: "Mine" });
    expect(mine).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(mine);
    expect(setSessionCreatorFilter).toHaveBeenCalledWith("mine");
    unmount();

    mockHook.mockReturnValue({ ...mockHook(), sessionCreatorFilter: "mine" });
    render(<SessionSidebar />);
    const pressed = screen.getByRole("button", { name: "Mine" });
    expect(pressed).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(pressed);
    expect(setSessionCreatorFilter).toHaveBeenLastCalledWith("all");
  });

  it("collapses a repository group and restores it after remounting", async () => {
    const view = render(<SessionSidebar />);

    const toggle = screen.getByRole("button", { name: "open-inspect" });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveAttribute(
      "aria-controls",
      "session-repository-open-inspect/open-inspect-content"
    );

    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Needs review")).not.toBeInTheDocument();
    expect(screen.getByText("Finished work")).toBeInTheDocument();
    expect(
      JSON.parse(localStorage.getItem("open-inspect-session-sidebar-collapsed-repositories")!)
    ).toEqual(["open-inspect/open-inspect"]);

    view.unmount();
    render(<SessionSidebar />);

    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^open-inspect/ })).toHaveAttribute(
        "aria-expanded",
        "false"
      )
    );
    expect(screen.queryByText("Needs review")).not.toBeInTheDocument();
    expect(screen.getByText("Finished work")).toBeInTheDocument();
  });

  it("loads the next page of every visible category that has one", () => {
    const value = mockHook();
    const loadMoreRunning = vi.fn();
    const loadMoreRecent = vi.fn();
    mockHook.mockReturnValue({
      ...value,
      sectionPagination: {
        ...value.sectionPagination,
        inProgress: { ...noPagination, hasMore: true, loadMore: loadMoreRunning },
        finished: { ...noPagination, hasMore: true, loadMore: loadMoreRecent },
      },
    });
    render(<SessionSidebar />);

    fireEvent.click(screen.getByRole("button", { name: "Load more sessions" }));
    expect(loadMoreRunning).toHaveBeenCalledOnce();
    expect(loadMoreRecent).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: /Running/ }));
    fireEvent.click(screen.getByRole("button", { name: "Load more sessions" }));
    expect(loadMoreRunning).toHaveBeenCalledTimes(2);
    expect(loadMoreRecent).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: /Need you/ }));
    expect(screen.queryByRole("button", { name: "Load more sessions" })).not.toBeInTheDocument();
  });

  it("routes the archived shortcut to the archived Sessions view", () => {
    render(<SessionSidebar />);
    expect(screen.getByRole("link", { name: /Archived/ })).toHaveAttribute(
      "href",
      "/sessions?lifecycle=archived"
    );
  });

  it("lists Sessions above Automations and gates it on session read permission", () => {
    const { unmount } = render(<SessionSidebar />);
    const links = screen.getAllByRole("link").map((link) => link.getAttribute("href"));
    expect(links.indexOf("/sessions")).toBeGreaterThanOrEqual(0);
    expect(links.indexOf("/sessions")).toBeLessThan(links.indexOf("/automations"));
    unmount();

    authorization.permissions = new Set(["automations.read"]);
    render(<SessionSidebar />);
    expect(screen.queryByRole("link", { name: "Sessions" })).not.toBeInTheDocument();
    // Every entry point to discovery sits behind the same permission.
    expect(screen.queryByRole("link", { name: /Archived/ })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Automations" })).toBeInTheDocument();
  });

  it("shows a retry action when one category fails", () => {
    const value = mockHook();
    const retry = vi.fn(async () => undefined);
    mockHook.mockReturnValue({
      ...value,
      sessionsError: new Error("attention unavailable"),
      sectionPagination: {
        ...value.sectionPagination,
        needsAttention: { ...noPagination, error: new Error("attention unavailable"), retry },
      },
    });
    render(<SessionSidebar />);

    expect(screen.getByText("Unable to load sessions that need you")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalledOnce();
    expect(screen.getByText("Implementing inbox")).toBeInTheDocument();
  });

  it("confirms before marking every attention session read", async () => {
    render(<SessionSidebar />);
    const { handleMarkAllAttentionRead } = mockHook();

    fireEvent.click(screen.getByRole("button", { name: "Mark all as read" }));
    expect(await screen.findByText("Mark 2 sessions as read?")).toBeInTheDocument();
    expect(handleMarkAllAttentionRead).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Mark read" }));
    await waitFor(() => expect(handleMarkAllAttentionRead).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(screen.queryByText("Mark 2 sessions as read?")).not.toBeInTheDocument()
    );
  });

  it("names the filters and leaves the count open when more attention pages exist", async () => {
    const value = mockHook();
    mockHook.mockReturnValue({
      ...value,
      sessionCreatorFilter: "mine",
      sectionPagination: {
        ...value.sectionPagination,
        needsAttention: { ...noPagination, hasMore: true },
      },
    });
    render(<SessionSidebar />);

    fireEvent.click(screen.getByRole("button", { name: "Mark all as read" }));
    const confirmation = await screen.findByRole("dialog");
    expect(within(confirmation).getByText("Mark all sessions as read?")).toBeInTheDocument();
    expect(within(confirmation).getByText("Mine")).toBeInTheDocument();
  });

  it("offers mark all as read only once team filters are validated", () => {
    teamContext.loading = true;
    render(<SessionSidebar />);

    expect(screen.getByText("Needs review")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Mark all as read" })).not.toBeInTheDocument();
  });

  it("surfaces a retryable error when the initial snapshot fails", () => {
    const value = mockHook();
    const refreshSnapshot = vi.fn(async () => undefined);
    mockHook.mockReturnValue({
      ...value,
      needsAttention: [],
      inProgress: [],
      finished: [],
      childrenMap: new Map(),
      sessionsError: new Error("snapshot unavailable"),
      refreshSnapshot,
    });
    render(<SessionSidebar />);

    expect(screen.getByText("Unable to load sessions")).toBeInTheDocument();
    expect(screen.queryByText("No sessions yet")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refreshSnapshot).toHaveBeenCalledOnce();
  });
});
