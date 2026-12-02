import { describe, expect, it } from "vitest";
import type { SessionInboxSession } from "@open-inspect/shared/types/session-inbox";
import {
  filterSidebarSessions,
  formatSidebarCount,
  groupSessionsByRepository,
  inferDefaultBranch,
  sidebarSessionState,
  visibleBranch,
} from "./sidebar-session-groups";

function session(id: string, overrides: Partial<SessionInboxSession> = {}): SessionInboxSession {
  return {
    id,
    title: id,
    repoOwner: "chmedia-data",
    repoName: "chm-dbt",
    baseBranch: "master",
    status: "completed",
    parentSessionId: null,
    spawnSource: "user",
    environmentId: null,
    createdAt: 1,
    updatedAt: 1,
    readState: { latestMessageId: null, version: 0, unread: false },
    ...overrides,
  };
}

const unread = { latestMessageId: "m", version: 1, unread: true } as const;

describe("sidebarSessionState", () => {
  it("ranks failure and live work above unread", () => {
    expect(sidebarSessionState(session("a", { status: "failed", readState: unread }))).toBe(
      "failed"
    );
    expect(sidebarSessionState(session("a", { status: "active", readState: unread }))).toBe(
      "running"
    );
    expect(sidebarSessionState(session("a", { readState: unread }))).toBe("unread");
  });

  it("marks a read root unread when a descendant is unread", () => {
    expect(sidebarSessionState(session("a"), true)).toBe("unread");
    expect(sidebarSessionState(session("a"), false)).toBe("completed");
  });

  it("maps the remaining lifecycle states", () => {
    expect(sidebarSessionState(session("a", { status: "cancelled" }))).toBe("cancelled");
    expect(sidebarSessionState(session("a", { status: "archived" }))).toBe("archived");
    expect(sidebarSessionState(session("a", { status: "created" }))).toBe("created");
  });
});

describe("inferDefaultBranch", () => {
  it("takes the most common base branch", () => {
    expect(
      inferDefaultBranch([{ baseBranch: "chm" }, { baseBranch: "chm" }, { baseBranch: "main" }])
    ).toBe("chm");
  });

  it("breaks ties towards main or master, then by name", () => {
    expect(inferDefaultBranch([{ baseBranch: "feature" }, { baseBranch: "master" }])).toBe(
      "master"
    );
    expect(inferDefaultBranch([{ baseBranch: "zeta" }, { baseBranch: "alpha" }])).toBe("alpha");
  });

  it("ignores sessions without a base branch", () => {
    expect(inferDefaultBranch([{ baseBranch: null }])).toBeNull();
    expect(inferDefaultBranch([{ baseBranch: null }, { baseBranch: "main" }])).toBe("main");
  });
});

describe("visibleBranch", () => {
  it("names only branches that differ from the default", () => {
    expect(visibleBranch({ baseBranch: "master" }, "master")).toBeNull();
    expect(visibleBranch({ baseBranch: "data-1-fix" }, "master")).toBe("data-1-fix");
    expect(visibleBranch({ baseBranch: null }, "master")).toBeNull();
  });
});

describe("filterSidebarSessions", () => {
  const sections = {
    needsAttention: [session("attention")],
    inProgress: [session("running", { status: "active" })],
    finished: [session("done"), session("attention")],
  };

  it("lists every category once without a filter", () => {
    expect(filterSidebarSessions(sections, null).map(({ id }) => id)).toEqual([
      "attention",
      "running",
      "done",
    ]);
  });

  it("keeps one category with a filter", () => {
    expect(filterSidebarSessions(sections, "attention").map(({ id }) => id)).toEqual(["attention"]);
    expect(filterSidebarSessions(sections, "running").map(({ id }) => id)).toEqual(["running"]);
  });
});

describe("groupSessionsByRepository", () => {
  it("orders groups and rows by latest activity", () => {
    const groups = groupSessionsByRepository([
      session("dbt-old", { updatedAt: 1 }),
      session("recs", { repoName: "chm-recommendations", updatedAt: 5 }),
      session("dbt-new", { updatedAt: 9 }),
    ]);

    expect(groups.map(({ label }) => label)).toEqual(["chm-dbt", "chm-recommendations"]);
    expect(groups[0].sessions.map(({ id }) => id)).toEqual(["dbt-new", "dbt-old"]);
    expect(groups[0].fullName).toBe("chmedia-data/chm-dbt");
    expect(groups[0].defaultBranch).toBe("master");
  });

  it("qualifies a repository name two owners share", () => {
    const groups = groupSessionsByRepository([
      session("a", { repoOwner: "one", repoName: "app", updatedAt: 2 }),
      session("b", { repoOwner: "two", repoName: "app", updatedAt: 1 }),
      session("c", { repoOwner: "two", repoName: "api", updatedAt: 0 }),
    ]);

    expect(groups.map(({ label }) => label)).toEqual(["one/app", "two/app", "api"]);
  });

  it("groups multi-repository sessions under their primary member", () => {
    const groups = groupSessionsByRepository([
      session("multi", {
        repoOwner: "chmedia-data",
        repoName: "chm-dbt",
        repositories: [
          { repoOwner: "chmedia-data", repoName: "open-inspect", repoId: 1, baseBranch: "chm" },
          { repoOwner: "chmedia-data", repoName: "chm-dbt", repoId: 2, baseBranch: "master" },
        ],
      }),
    ]);

    expect(groups.map(({ key }) => key)).toEqual(["chmedia-data/open-inspect"]);
  });

  it("collects sessions without a repository into one group", () => {
    const groups = groupSessionsByRepository([
      session("none", { repoOwner: null, repoName: null }),
    ]);

    expect(groups).toEqual([
      expect.objectContaining({ key: "", label: "No repository", fullName: null }),
    ]);
  });
});

describe("formatSidebarCount", () => {
  it("marks counts that more pages could raise", () => {
    expect(formatSidebarCount(3, false)).toBe("3");
    expect(formatSidebarCount(3, true)).toBe("3+");
  });
});
