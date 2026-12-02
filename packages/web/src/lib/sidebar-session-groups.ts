import type { SessionInboxSession } from "@open-inspect/shared/types/session-inbox";
import { NO_REPOSITORY_LABEL } from "./repo-label";

/** Narrows the sidebar to one inbox category; `null` lists every loaded session. */
export type SidebarStatusFilter = "attention" | "running";

/** What a single-line sidebar row conveys with its status glyph. */
export type SidebarSessionState =
  "failed" | "running" | "unread" | "completed" | "cancelled" | "created" | "archived";

export const SIDEBAR_SESSION_STATE_LABELS: Record<SidebarSessionState, string> = {
  failed: "Failed",
  running: "Running",
  unread: "Needs you",
  completed: "Completed",
  cancelled: "Cancelled",
  created: "Not started",
  archived: "Archived",
};

/**
 * Picks the one state a row's glyph shows. Failure and live work outrank unread,
 * because the title weight already marks a row unread; an unread finished row
 * has nothing else to say, so it shows the attention dot.
 */
export function sidebarSessionState(
  session: Pick<SessionInboxSession, "status" | "readState">,
  hasUnreadDescendants = false
): SidebarSessionState {
  if (session.status === "failed") return "failed";
  if (session.status === "active") return "running";
  if (session.readState.unread || hasUnreadDescendants) return "unread";
  switch (session.status) {
    case "cancelled":
      return "cancelled";
    case "archived":
      return "archived";
    case "created":
      return "created";
    default:
      return "completed";
  }
}

export interface SidebarRepositoryGroup {
  /** Stable identity: `owner/name`, or an empty string for sessions without a repository. */
  key: string;
  /** Header text: the repository name, or `owner/name` when two loaded owners share a name. */
  label: string;
  /** `owner/name` for tooltips; `null` for sessions without a repository. */
  fullName: string | null;
  /** The base branch most of the group's sessions use, treated as the repository default. */
  defaultBranch: string | null;
  sessions: SessionInboxSession[];
}

export interface SidebarSessionSections {
  needsAttention: readonly SessionInboxSession[];
  inProgress: readonly SessionInboxSession[];
  finished: readonly SessionInboxSession[];
}

type RepositoryIdentity = { owner: string; name: string } | null;

/** The primary repository; multi-repository sessions group under their first member. */
function primaryRepository(session: SessionInboxSession): RepositoryIdentity {
  const primary = session.repositories?.[0];
  if (primary) return { owner: primary.repoOwner, name: primary.repoName };
  if (session.repoOwner && session.repoName) {
    return { owner: session.repoOwner, name: session.repoName };
  }
  return null;
}

const CONVENTIONAL_DEFAULT_BRANCHES = new Set(["main", "master"]);

/**
 * Sessions carry no repository default branch, so the most common base branch
 * in the group stands in for it. Ties prefer `main`/`master`, then the name
 * that sorts first, so the choice never depends on list order.
 */
export function inferDefaultBranch(
  sessions: ReadonlyArray<Pick<SessionInboxSession, "baseBranch">>
): string | null {
  const counts = new Map<string, number>();
  for (const { baseBranch } of sessions) {
    if (baseBranch) counts.set(baseBranch, (counts.get(baseBranch) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [branch, count] of counts) {
    const better =
      count > bestCount ||
      (count === bestCount &&
        best !== null &&
        (CONVENTIONAL_DEFAULT_BRANCHES.has(branch) !== CONVENTIONAL_DEFAULT_BRANCHES.has(best)
          ? CONVENTIONAL_DEFAULT_BRANCHES.has(branch)
          : branch < best));
    if (better) {
      best = branch;
      bestCount = count;
    }
  }
  return best;
}

/** A row names its branch only when it differs from the group's default. */
export function visibleBranch(
  session: Pick<SessionInboxSession, "baseBranch">,
  defaultBranch: string | null
): string | null {
  return session.baseBranch && session.baseBranch !== defaultBranch ? session.baseBranch : null;
}

/** The loaded root sessions a status filter keeps, de-duplicated across categories. */
export function filterSidebarSessions(
  sections: SidebarSessionSections,
  statusFilter: SidebarStatusFilter | null
): SessionInboxSession[] {
  const lists =
    statusFilter === "attention"
      ? [sections.needsAttention]
      : statusFilter === "running"
        ? [sections.inProgress]
        : [sections.needsAttention, sections.inProgress, sections.finished];
  const seen = new Set<string>();
  const sessions: SessionInboxSession[] = [];
  for (const list of lists) {
    for (const session of list) {
      if (seen.has(session.id)) continue;
      seen.add(session.id);
      sessions.push(session);
    }
  }
  return sessions;
}

function byRecency(a: SessionInboxSession, b: SessionInboxSession): number {
  return b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * Groups root sessions by primary repository. Rows within a group and the
 * groups themselves are ordered by most recent activity, so the repository
 * being worked in right now stays on top.
 */
export function groupSessionsByRepository(
  sessions: readonly SessionInboxSession[]
): SidebarRepositoryGroup[] {
  const groups = new Map<
    string,
    { repository: RepositoryIdentity; sessions: SessionInboxSession[] }
  >();
  for (const session of sessions) {
    const repository = primaryRepository(session);
    const key = repository ? `${repository.owner}/${repository.name}` : "";
    const group = groups.get(key) ?? { repository, sessions: [] };
    group.sessions.push(session);
    groups.set(key, group);
  }

  const nameCounts = new Map<string, number>();
  for (const { repository } of groups.values()) {
    if (repository) nameCounts.set(repository.name, (nameCounts.get(repository.name) ?? 0) + 1);
  }

  return [...groups.entries()]
    .map(([key, { repository, sessions: groupSessions }]) => {
      const sorted = [...groupSessions].sort(byRecency);
      const fullName = repository ? `${repository.owner}/${repository.name}` : null;
      return {
        key,
        label: repository
          ? (nameCounts.get(repository.name) ?? 0) > 1
            ? `${repository.owner}/${repository.name}`
            : repository.name
          : NO_REPOSITORY_LABEL,
        fullName,
        defaultBranch: inferDefaultBranch(sorted),
        sessions: sorted,
      };
    })
    .sort((a, b) => byRecency(a.sessions[0], b.sessions[0]));
}

/** Count text for the summary line; a trailing `+` marks pages not loaded yet. */
export function formatSidebarCount(count: number, hasMore: boolean): string {
  return hasMore ? `${count}+` : String(count);
}
