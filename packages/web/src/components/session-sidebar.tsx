"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useMemo, useCallback, useEffect, useState, type ComponentType } from "react";
import { useAuthSession } from "@/lib/auth-session";
import { useKeyboardShortcuts } from "@/hooks/use-keyboard-shortcuts";
import { useIsMobile } from "@/hooks/use-media-query";
import { useSidebarSessions } from "@/hooks/use-sidebar-sessions";
import {
  SidebarIcon,
  PlusIcon,
  SearchIcon,
  ChevronRightIcon,
  FolderIcon,
  ArchiveIcon,
} from "@/components/ui/icons";
import { PRIMARY_APP_DESTINATIONS, SETTINGS_DESTINATION } from "@/components/app-destinations";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useEnvironments } from "@/hooks/use-environments";
import { SessionWithChildren } from "@/components/session-with-children";
import { MarkAllReadButton } from "@/components/mark-all-read-button";
import { UserMenu } from "@/components/sidebar-user-menu";
import { useCurrentUserAuthorization } from "@/hooks/use-current-user-authorization";
import { buildSessionsHref } from "@/lib/session-discovery";
import { useActiveTeam } from "@/hooks/use-active-team";
import {
  filterSidebarSessions,
  formatSidebarCount,
  groupSessionsByRepository,
  type SidebarStatusFilter,
} from "@/lib/sidebar-session-groups";
import { TeamSwitcher } from "./team-switcher";

export type { SessionItem } from "@/hooks/use-sidebar-sessions";

const COLLAPSED_REPOSITORIES_STORAGE_KEY = "open-inspect-session-sidebar-collapsed-repositories";
/** Varied title widths so the placeholder rows read as a list rather than a block. */
const SESSION_SKELETON_TITLE_WIDTHS = ["w-3/4", "w-1/2", "w-2/3", "w-5/6", "w-3/5", "w-2/3"];

type CategoryKey = "needsAttention" | "inProgress" | "finished";

/** Which inbox categories a status filter shows, and how each names itself in errors. */
const CATEGORY_KEYS_BY_FILTER: Record<SidebarStatusFilter | "all", CategoryKey[]> = {
  all: ["needsAttention", "inProgress", "finished"],
  attention: ["needsAttention"],
  running: ["inProgress"],
};
const CATEGORY_ERROR_LABELS: Record<CategoryKey, string> = {
  needsAttention: "sessions that need you",
  inProgress: "running sessions",
  finished: "recent sessions",
};

/** Mirrors group headers followed by single-line rows so loading doesn't shift the list. */
function SessionListSkeleton() {
  return (
    <div
      role="status"
      aria-label="Loading sessions"
      className="animate-pulse motion-reduce:animate-none"
    >
      {[0, 1].map((group) => (
        <div key={group} className="pt-2">
          <div className="flex h-7 items-center gap-2 px-3">
            <div className="h-3 w-3 rounded-sm bg-muted" />
            <div className="h-2.5 w-20 rounded bg-muted" />
            <div className="h-px flex-1 bg-muted" />
          </div>
          {SESSION_SKELETON_TITLE_WIDTHS.slice(group * 2, group * 2 + 4).map(
            (titleWidth, index) => (
              <div key={index} className="mx-2 flex h-8 items-center gap-2 px-2">
                <div className="h-3 w-3 shrink-0 rounded-full bg-muted" />
                <div className={`h-3 rounded bg-muted ${titleWidth}`} />
              </div>
            )
          )}
        </div>
      ))}
    </div>
  );
}

interface SidebarActionButtonProps {
  onClick?: () => void;
}

export function SearchSessionsButton({ onClick }: SidebarActionButtonProps) {
  const { labels } = useKeyboardShortcuts();
  return (
    <Button
      variant="ghost"
      size="icon"
      onClick={onClick}
      title={`Quick search recent sessions (${labels["open-command-menu"]})`}
      aria-label={`Quick search recent sessions (${labels["open-command-menu"]})`}
    >
      <SearchIcon className="w-4 h-4" />
    </Button>
  );
}

export function NewSessionButton({ onClick }: SidebarActionButtonProps) {
  const { labels } = useKeyboardShortcuts();
  return (
    <Button
      variant="ghost"
      size="icon"
      onClick={onClick}
      title={`New session (${labels["new-session"]})`}
      aria-label={`New session (${labels["new-session"]})`}
    >
      <PlusIcon className="w-4 h-4" />
    </Button>
  );
}

interface RailLinkProps {
  href: string;
  label: string;
  icon: ComponentType<{ className?: string }>;
  active: boolean;
  onNavigate: () => void;
}

/** Icon-only destination with a tooltip; the accent tick marks the current area. */
function RailLink({ href, label, icon: Icon, active, onNavigate }: RailLinkProps) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Link
          href={href}
          onClick={onNavigate}
          aria-label={label}
          aria-current={active ? "page" : undefined}
          className={`relative flex h-9 w-9 items-center justify-center rounded-md transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
            active
              ? "bg-muted text-foreground before:absolute before:-left-1.5 before:top-2 before:bottom-2 before:w-0.5 before:rounded-full before:bg-accent"
              : "text-muted-foreground hover:bg-muted hover:text-foreground"
          }`}
        >
          <Icon className="h-[18px] w-[18px]" />
        </Link>
      </TooltipTrigger>
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  );
}

function SummaryFilterButton({
  label,
  count,
  dotClassName,
  pressed,
  onClick,
}: {
  label: string;
  count: string;
  dotClassName: string;
  pressed: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      title={pressed ? "Show all sessions" : `Show only: ${label}`}
      className={`flex h-6 items-center gap-1.5 rounded px-1.5 text-xs transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
        pressed
          ? "bg-muted text-foreground"
          : "text-muted-foreground hover:bg-muted hover:text-foreground"
      }`}
    >
      <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClassName}`} />
      <span className="font-medium tabular-nums text-foreground">{count}</span> <span>{label}</span>
    </button>
  );
}

function readCollapsedRepositories(): Set<string> {
  try {
    const stored = JSON.parse(localStorage.getItem(COLLAPSED_REPOSITORIES_STORAGE_KEY) ?? "[]");
    return new Set(Array.isArray(stored) ? stored.filter((key) => typeof key === "string") : []);
  } catch {
    // Storage is optional; every group stays expanded when unavailable.
    return new Set();
  }
}

interface SessionSidebarProps {
  onNewSession?: () => void;
  onSearchSessions?: () => void;
  onToggle?: () => void;
  onSessionSelect?: () => void;
}

/**
 * Icon rail for application areas beside a dense session list: a one-line
 * status summary that doubles as a filter, then single-line rows grouped by
 * repository. Collapsed repository groups persist across visits.
 */
export function SessionSidebar({
  onNewSession,
  onSearchSessions,
  onToggle,
  onSessionSelect,
}: SessionSidebarProps) {
  const { labels } = useKeyboardShortcuts();
  const { data: authSession } = useAuthSession();
  const { hasPermission } = useCurrentUserAuthorization();
  const { activeTeamId, scope, teams, loading: loadingTeams } = useActiveTeam();
  const teamQuery = { teamIds: activeTeamId ? [activeTeamId] : undefined, scope };
  const pathname = usePathname();
  const router = useRouter();
  const isMobile = useIsMobile();

  const currentSessionId = pathname?.startsWith("/session/") ? pathname.split("/")[2] : null;
  const [statusFilter, setStatusFilter] = useState<SidebarStatusFilter | null>(null);
  const [collapsedRepositories, setCollapsedRepositories] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    setCollapsedRepositories(readCollapsedRepositories());
  }, []);

  const {
    needsAttention,
    attentionUnreadCount,
    inProgress,
    finished,
    childrenMap,
    unreadDescendantRootIds,
    loading,
    sessionsError,
    refreshSnapshot,
    sectionPagination,
    sessionCreatorFilter,
    setSessionCreatorFilter,
    handleSessionArchived,
    handleMarkLatestMessageRead,
    handleMarkHierarchyRead,
    handleMarkAllAttentionRead,
  } = useSidebarSessions();
  const activeTeamName = teams.find((team) => team.id === activeTeamId)?.name;
  const attentionScopeLabel =
    [
      sessionCreatorFilter === "mine" ? "Mine" : null,
      activeTeamName ??
        (scope === "workspace" ? "Workspace" : scope === "all" ? "All teams" : null),
    ]
      .filter(Boolean)
      .join(" · ") || undefined;

  // Archiving the session on screen leaves nothing to show, so fall back to the home page.
  const handleArchivedSession = useCallback(
    async (sessionId: string) => {
      await handleSessionArchived(sessionId);
      if (currentSessionId === sessionId) {
        router.push("/");
      }
    },
    [currentSessionId, handleSessionArchived, router]
  );

  // Environment provenance for row tooltips, resolved once for the whole list.
  // Names are looked up so a deleted environment (or one still loading)
  // simply drops out instead of showing a raw id.
  const { environments } = useEnvironments({ teamId: activeTeamId });
  const environmentNamesById = useMemo(
    () => new Map(environments.map((environment) => [environment.id, environment.name])),
    [environments]
  );

  const groups = useMemo(
    () =>
      groupSessionsByRepository(
        filterSidebarSessions({ needsAttention, inProgress, finished }, statusFilter)
      ),
    [finished, inProgress, needsAttention, statusFilter]
  );
  const visibleCategories = CATEGORY_KEYS_BY_FILTER[statusFilter ?? "all"].map((key) => ({
    key,
    pagination: sectionPagination[key],
  }));
  const pagesToLoad = visibleCategories.filter(({ pagination }) => pagination.hasMore);
  const loadingMore = visibleCategories.some(({ pagination }) => pagination.loadingMore);
  const failedCategories = visibleCategories.filter(({ pagination }) => Boolean(pagination.error));
  const hasAnySession = needsAttention.length + inProgress.length + finished.length > 0;

  const handleNavigationSelect = useCallback(() => {
    if (isMobile) {
      onSessionSelect?.();
    }
  }, [isMobile, onSessionSelect]);

  const toggleStatusFilter = (filter: SidebarStatusFilter) =>
    setStatusFilter((current) => (current === filter ? null : filter));

  const toggleRepository = (key: string) => {
    setCollapsedRepositories((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      try {
        localStorage.setItem(COLLAPSED_REPOSITORIES_STORAGE_KEY, JSON.stringify([...next]));
      } catch {
        // Continue with the in-memory preference when storage is unavailable.
      }
      return next;
    });
  };

  const isActivePath = (href: string) => pathname === href || pathname?.startsWith(`${href}/`);
  const emptyMessage =
    statusFilter === "attention"
      ? "Nothing needs you right now"
      : statusFilter === "running"
        ? "Nothing is running"
        : sessionCreatorFilter === "mine"
          ? "No sessions started by you"
          : "No sessions yet";

  return (
    <aside
      className={`flex h-dvh border-r border-border-muted bg-background ${
        isMobile ? "w-full" : "w-80"
      }`}
    >
      <TooltipProvider delayDuration={200}>
        {/* Application areas */}
        <nav
          aria-label="Application"
          className="flex w-12 shrink-0 flex-col items-center gap-1 border-r border-border-muted py-2"
        >
          {PRIMARY_APP_DESTINATIONS.filter((destination) =>
            hasPermission(destination.requiredPermission)
          ).map(({ href, label, icon }) => (
            <RailLink
              key={href}
              href={href === "/sessions" ? buildSessionsHref(teamQuery) : href}
              label={label}
              icon={icon}
              active={isActivePath(href)}
              onNavigate={handleNavigationSelect}
            />
          ))}
          <div className="mt-auto flex flex-col items-center gap-1">
            <RailLink
              href={SETTINGS_DESTINATION.href}
              label={SETTINGS_DESTINATION.label}
              icon={SETTINGS_DESTINATION.icon}
              active={isActivePath(SETTINGS_DESTINATION.href)}
              onNavigate={handleNavigationSelect}
            />
            <UserMenu user={authSession?.user} compact />
          </div>
        </nav>
      </TooltipProvider>

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Header */}
        <div className="flex h-12 shrink-0 items-center gap-1 px-2">
          <Button
            variant="ghost"
            size="icon"
            onClick={onToggle}
            title={`Toggle sidebar (${labels["toggle-sidebar"]})`}
            aria-label={`Toggle sidebar (${labels["toggle-sidebar"]})`}
          >
            <SidebarIcon className="w-4 h-4" />
          </Button>
          <SearchSessionsButton onClick={onSearchSessions} />
          {hasPermission("sessions.create") && (
            <Button
              size="xs"
              onClick={onNewSession}
              title={`New session (${labels["new-session"]})`}
              aria-label={`New session (${labels["new-session"]})`}
              className="ml-auto h-7 gap-1 rounded-md pl-2 pr-2.5"
            >
              <PlusIcon className="h-3.5 w-3.5" />
              New
            </Button>
          )}
        </div>
        <div className="px-2 pb-1 empty:hidden">
          <TeamSwitcher onNavigate={handleNavigationSelect} />
        </div>

        {/* Status summary: each count filters the list to its category */}
        <div
          role="toolbar"
          aria-label="Session filters"
          className="group flex h-8 shrink-0 items-center gap-0.5 border-b border-border-muted px-2"
        >
          <SummaryFilterButton
            label="Need you"
            count={formatSidebarCount(
              needsAttention.length,
              sectionPagination.needsAttention.hasMore
            )}
            dotClassName="bg-accent"
            pressed={statusFilter === "attention"}
            onClick={() => toggleStatusFilter("attention")}
          />
          <SummaryFilterButton
            label="Running"
            count={formatSidebarCount(inProgress.length, sectionPagination.inProgress.hasMore)}
            dotClassName="bg-info"
            pressed={statusFilter === "running"}
            onClick={() => toggleStatusFilter("running")}
          />
          <div className="ml-auto flex items-center gap-0.5">
            {
              // Rows can come from the stored selection before memberships confirm the
              // scope this confirmation names.
              needsAttention.length > 0 && !loadingTeams && (
                <MarkAllReadButton
                  count={sectionPagination.needsAttention.hasMore ? null : attentionUnreadCount}
                  scopeLabel={attentionScopeLabel}
                  onConfirm={handleMarkAllAttentionRead}
                />
              )
            }
            <button
              type="button"
              aria-pressed={sessionCreatorFilter === "mine"}
              disabled={sessionCreatorFilter === null}
              onClick={() =>
                setSessionCreatorFilter(sessionCreatorFilter === "mine" ? "all" : "mine")
              }
              title={
                sessionCreatorFilter === "mine"
                  ? "Showing sessions you started; show everyone's"
                  : "Show only sessions you started"
              }
              className={`flex h-6 items-center rounded px-2 text-xs transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${
                sessionCreatorFilter === "mine"
                  ? "bg-accent-muted font-medium text-foreground"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
              }`}
            >
              Mine
            </button>
          </div>
        </div>

        {/* Session list */}
        <div className="flex-1 overflow-y-auto pb-3">
          {loading ? (
            <SessionListSkeleton />
          ) : (
            <>
              {!hasAnySession && sessionsError ? (
                <div className="flex items-center justify-between gap-2 px-4 py-8 text-sm text-destructive">
                  <span>Unable to load sessions</span>
                  <Button variant="ghost" size="sm" onClick={() => void refreshSnapshot()}>
                    Retry
                  </Button>
                </div>
              ) : groups.length === 0 ? (
                <div className="px-4 py-8 text-center text-sm text-muted-foreground">
                  {emptyMessage}
                </div>
              ) : (
                groups.map((group) => {
                  const collapsed = collapsedRepositories.has(group.key);
                  const headingId = `session-repository-${group.key || "none"}`;
                  const contentId = `${headingId}-content`;
                  return (
                    <section key={group.key} aria-labelledby={headingId} className="pt-2">
                      <h2 id={headingId}>
                        <button
                          type="button"
                          aria-expanded={!collapsed}
                          aria-controls={contentId}
                          title={group.fullName ?? undefined}
                          onClick={() => toggleRepository(group.key)}
                          className="flex h-7 w-full items-center gap-1.5 px-3 text-left text-xs text-muted-foreground transition hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        >
                          <span aria-hidden="true" className="shrink-0">
                            {collapsed ? (
                              <ChevronRightIcon className="h-3.5 w-3.5" />
                            ) : (
                              <FolderIcon className="h-3.5 w-3.5" />
                            )}
                          </span>
                          <span className="max-w-[75%] truncate font-medium">{group.label}</span>
                          {collapsed && (
                            <span className="shrink-0 tabular-nums text-secondary-foreground">
                              {group.sessions.length}
                            </span>
                          )}
                          <span aria-hidden="true" className="ml-1 h-px min-w-4 flex-1 bg-border" />
                        </button>
                      </h2>
                      <div id={contentId}>
                        {!collapsed &&
                          group.sessions.map((session) => (
                            <SessionWithChildren
                              key={session.id}
                              session={session}
                              environmentName={
                                session.environmentId
                                  ? environmentNamesById.get(session.environmentId)
                                  : undefined
                              }
                              defaultBranch={group.defaultBranch}
                              childrenMap={childrenMap}
                              hasUnreadDescendants={unreadDescendantRootIds.has(session.id)}
                              currentSessionId={currentSessionId}
                              isMobile={isMobile}
                              onArchive={handleArchivedSession}
                              onSessionSelect={onSessionSelect}
                              onMarkLatestMessageRead={handleMarkLatestMessageRead}
                              onMarkHierarchyRead={handleMarkHierarchyRead}
                            />
                          ))}
                      </div>
                    </section>
                  );
                })
              )}

              {hasAnySession &&
                failedCategories.map(({ key, pagination }) => (
                  <div
                    key={key}
                    className="mx-3 mt-2 flex items-center justify-between gap-2 px-1 text-xs text-destructive"
                  >
                    <span>Unable to load {CATEGORY_ERROR_LABELS[key]}</span>
                    <Button variant="ghost" size="xs" onClick={() => void pagination.retry()}>
                      Retry
                    </Button>
                  </div>
                ))}

              {pagesToLoad.length > 0 && (
                <Button
                  variant="ghost"
                  size="xs"
                  className="mx-2 mt-2 w-[calc(100%-1rem)] justify-start text-muted-foreground"
                  disabled={loadingMore}
                  onClick={() => {
                    for (const { pagination } of pagesToLoad) pagination.loadMore();
                  }}
                >
                  {loadingMore ? "Loading..." : "Load more sessions"}
                </Button>
              )}

              {hasPermission("sessions.read") && (
                <Link
                  href={buildSessionsHref({ ...teamQuery, lifecycle: "archived" })}
                  onClick={handleNavigationSelect}
                  className="mx-2 mt-3 flex h-7 items-center gap-2 rounded-md px-2 text-xs text-secondary-foreground transition hover:bg-muted hover:text-foreground"
                >
                  <ArchiveIcon className="h-3.5 w-3.5" />
                  Archived sessions
                </Link>
              )}
            </>
          )}
        </div>
      </div>
    </aside>
  );
}
