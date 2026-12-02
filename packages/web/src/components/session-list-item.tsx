"use client";

import Link from "next/link";
import { useState, useCallback, useEffect, useRef, type TouchEvent } from "react";
import { ArchiveSessionDialog } from "@/components/archive-session-dialog";
import { archiveSession } from "@/lib/archive-session";
import { pullRequestSummaryDisplay } from "@/lib/pr-summary";
import { PullRequestStateIcon } from "@/components/pr-state-icon";
import { formatRelativeTime } from "@/lib/time";
import { MoreIcon, ArchiveIcon, BranchIcon } from "@/components/ui/icons";
import { formatSessionRepositoriesLabel } from "@/lib/repo-label";
import { SessionStatusGlyph } from "@/components/session-status-glyph";
import { sidebarSessionState, visibleBranch } from "@/lib/sidebar-session-groups";
import { useSessionRename } from "@/hooks/use-session-rename";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { SessionItem } from "@/hooks/use-sidebar-sessions";
import { buildSessionHref } from "@/lib/session-list";

const MOBILE_LONG_PRESS_MS = 450;
const MOBILE_LONG_PRESS_MOVE_THRESHOLD_PX = 10;

/** Hover text for a single-line row: everything the row leaves out. */
function rowDetails(parts: Array<string | null | undefined | false>): string {
  return parts.filter(Boolean).join("\n");
}

const ROW_TIME_CLASS = "shrink-0 text-[11px] tabular-nums text-secondary-foreground";

/**
 * Displays a session as one line, status glyph to relative time, with lifecycle
 * controls from its server-computed capabilities.
 */
export function SessionListItem({
  session,
  environmentName,
  defaultBranch = null,
  isActive,
  isMobile,
  hasUnreadDescendants = false,
  onArchive,
  onSessionSelect,
  onMarkLatestMessageRead,
  onMarkHierarchyRead,
}: {
  session: SessionItem;
  environmentName?: string;
  /** The repository group's default branch; the row names its branch only when it differs. */
  defaultBranch?: string | null;
  isActive: boolean;
  isMobile: boolean;
  /** Whether any session nested under this one in the list is unread. */
  hasUnreadDescendants?: boolean;
  onArchive: (sessionId: string) => Promise<void>;
  onSessionSelect?: () => void;
  onMarkLatestMessageRead: (sessionId: string) => Promise<void>;
  /** Marks this session and every session nested under it as read. */
  onMarkHierarchyRead?: (rootSessionId: string) => Promise<void>;
}) {
  const canManageLifecycle = session.capabilities?.canManageLifecycle ?? false;
  const canRead = session.capabilities?.canRead === true;
  const canMarkRead = canRead && session.readState.unread;
  // Only offered when it reaches beyond what "Mark as read" covers.
  const canMarkHierarchyRead = canRead && onMarkHierarchyRead !== undefined && hasUnreadDescendants;
  const hasUnread = session.readState.unread || canMarkHierarchyRead;
  const hasActions = canManageLifecycle || canMarkRead || canMarkHierarchyRead;
  const timestamp = session.updatedAt || session.createdAt;
  const relativeTime = formatRelativeTime(timestamp);
  const repoInfo = formatSessionRepositoriesLabel(
    session.repoOwner,
    session.repoName,
    session.repositories
  );
  const prDisplay = pullRequestSummaryDisplay(session.pullRequestSummary);
  const { optimisticTitle, renameSession } = useSessionRename({
    sessionId: session.id,
    currentTitle: session.title,
  });
  const displayTitle = optimisticTitle ?? session.title ?? repoInfo;
  // Orphan child (parent filtered out): named in the hover details.
  const isOrphanChild = session.parentSessionId && session.spawnSource === "agent";
  const state = sidebarSessionState(session, hasUnreadDescendants);
  const branch = visibleBranch(session, defaultBranch);
  const extraRepositories =
    session.repositories && session.repositories.length > 1 ? session.repositories.length - 1 : 0;
  const details = rowDetails([
    displayTitle,
    [repoInfo, session.baseBranch].filter(Boolean).join(" · "),
    environmentName && `Environment: ${environmentName}`,
    isOrphanChild && "Sub-task",
    prDisplay?.label,
  ]);
  // The menu trigger takes the time's place on hover; on touch it stays visible for unread rows.
  const showsMobileTrigger = isMobile && hasActions && hasUnread;
  const [isRenaming, setIsRenaming] = useState(false);
  const [isActionsOpen, setIsActionsOpen] = useState(false);
  const [isArchiving, setIsArchiving] = useState(false);
  const [showArchiveDialog, setShowArchiveDialog] = useState(false);
  const [isMarkingRead, setIsMarkingRead] = useState(false);
  const [title, setTitle] = useState(displayTitle);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const isStartingRenameRef = useRef(false);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressTriggeredRef = useRef(false);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (!isRenaming) {
      setTitle(displayTitle);
    }
  }, [displayTitle, isRenaming]);

  const handleStartRename = () => {
    if (!canManageLifecycle) return;
    isStartingRenameRef.current = true;
    setIsActionsOpen(false);
    setTitle(displayTitle);
    setIsRenaming(true);
  };

  useEffect(() => {
    if (!isRenaming) return;

    const timeout = window.setTimeout(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }, 0);

    return () => window.clearTimeout(timeout);
  }, [isRenaming]);

  const handleCancelRename = () => {
    setTitle(displayTitle);
    setIsRenaming(false);
  };

  const handleStartArchive = () => {
    if (!canManageLifecycle) return;
    setIsActionsOpen(false);
    setShowArchiveDialog(true);
  };

  const handleMarkRead = async (markRead: (sessionId: string) => Promise<void>) => {
    if (isMarkingRead) return;
    setIsActionsOpen(false);
    setIsMarkingRead(true);
    try {
      await markRead(session.id);
    } catch (error) {
      console.error("Failed to mark session read", error);
    } finally {
      setIsMarkingRead(false);
    }
  };

  const handleConfirmArchive = async () => {
    setShowArchiveDialog(false);
    setIsArchiving(true);

    try {
      const didArchive = await archiveSession(session.id);
      if (didArchive) {
        await onArchive(session.id);
      }
    } finally {
      setIsArchiving(false);
    }
  };

  const handleRenameSubmit = async () => {
    const trimmed = title.trim();

    if (!trimmed || trimmed === displayTitle) {
      setIsRenaming(false);
      return;
    }

    setIsRenaming(false);

    const success = await renameSession(trimmed);
    if (!success) {
      setIsRenaming(true);
    }
  };

  const clearLongPressTimer = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);

  const handleTouchStart = useCallback(
    (event: TouchEvent<HTMLAnchorElement>) => {
      if (!isMobile) return;

      const touch = event.touches[0];
      if (!touch) return;

      longPressTriggeredRef.current = false;
      touchStartRef.current = { x: touch.clientX, y: touch.clientY };
      clearLongPressTimer();
      longPressTimerRef.current = window.setTimeout(() => {
        if (!hasActions) return;
        longPressTriggeredRef.current = true;
        setIsActionsOpen(true);
      }, MOBILE_LONG_PRESS_MS);
    },
    [clearLongPressTimer, hasActions, isMobile]
  );

  const handleTouchMove = useCallback(
    (event: TouchEvent<HTMLAnchorElement>) => {
      if (!isMobile) return;

      const start = touchStartRef.current;
      const touch = event.touches[0];
      if (!start || !touch) return;

      const deltaX = touch.clientX - start.x;
      const deltaY = touch.clientY - start.y;
      if (Math.hypot(deltaX, deltaY) > MOBILE_LONG_PRESS_MOVE_THRESHOLD_PX) {
        clearLongPressTimer();
      }
    },
    [clearLongPressTimer, isMobile]
  );

  const handleTouchEnd = useCallback(() => {
    clearLongPressTimer();
    touchStartRef.current = null;
  }, [clearLongPressTimer]);

  useEffect(() => {
    return () => clearLongPressTimer();
  }, [clearLongPressTimer]);

  return (
    <>
      <div
        className={`group relative mx-2 flex items-center rounded-md transition-colors ${
          isMobile ? "min-h-10" : "min-h-8"
        } ${isActive ? "bg-accent-muted" : "hover:bg-muted"}`}
      >
        {isRenaming ? (
          <div className="flex min-w-0 flex-1 items-center gap-2 pl-2 pr-8">
            <SessionStatusGlyph state={state} />
            <input
              ref={renameInputRef}
              autoFocus
              aria-label="Session title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              onFocus={(e) => e.currentTarget.select()}
              onBlur={handleRenameSubmit}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  e.currentTarget.blur();
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  handleCancelRename();
                }
              }}
              className="h-6 min-w-0 flex-1 rounded-sm bg-transparent text-[13px] text-foreground outline-none ring-1 ring-ring"
            />
          </div>
        ) : (
          <Link
            href={buildSessionHref(session)}
            title={details}
            aria-current={isActive ? "page" : undefined}
            onClick={(event) => {
              if (longPressTriggeredRef.current) {
                event.preventDefault();
                longPressTriggeredRef.current = false;
                return;
              }
              if (isMobile) {
                onSessionSelect?.();
              }
            }}
            onContextMenu={(event) => {
              if (isMobile) {
                event.preventDefault();
              }
            }}
            onTouchStart={handleTouchStart}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
            onTouchCancel={handleTouchEnd}
            className={`flex min-w-0 flex-1 items-center gap-2 self-stretch rounded-md pl-2 text-[13px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
              showsMobileTrigger ? "pr-11" : "pr-2"
            }`}
          >
            <SessionStatusGlyph state={state} />{" "}
            <span
              className={`min-w-0 flex-1 truncate ${
                hasUnread
                  ? "font-semibold text-foreground"
                  : isActive
                    ? "font-medium text-foreground"
                    : "text-foreground/90"
              }`}
            >
              {displayTitle}
            </span>
            {extraRepositories > 0 && (
              <span className="shrink-0 text-[11px] text-secondary-foreground">
                +{extraRepositories}
              </span>
            )}
            {branch && (
              <span className="flex min-w-0 max-w-[30%] shrink items-center gap-0.5 text-[11px] text-muted-foreground">
                <BranchIcon className="h-3 w-3 shrink-0" />
                <span className="truncate">{branch}</span>
              </span>
            )}
            {prDisplay && <PullRequestStateIcon state={prDisplay.state} label={prDisplay.label} />}{" "}
            {!showsMobileTrigger && (
              <span
                className={`${ROW_TIME_CLASS} ${
                  hasActions && !isMobile
                    ? "group-hover:invisible group-focus-within:invisible group-has-[[data-state=open]]:invisible"
                    : ""
                }`}
              >
                {relativeTime}
              </span>
            )}
          </Link>
        )}

        {hasActions && (
          <div className="absolute inset-y-0 right-1 flex items-center">
            <DropdownMenu open={isActionsOpen} onOpenChange={setIsActionsOpen}>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label="Session actions"
                  aria-hidden={isMobile && !hasUnread ? "true" : undefined}
                  tabIndex={isMobile && !hasUnread ? -1 : undefined}
                  className={`items-center justify-center rounded text-muted-foreground transition hover:bg-muted hover:text-foreground data-[state=open]:opacity-100 ${
                    isMobile
                      ? hasUnread
                        ? "flex h-10 w-10"
                        : "pointer-events-none flex h-6 w-6 opacity-0"
                      : "flex h-6 w-6 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
                  }`}
                >
                  <MoreIcon className="w-4 h-4" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                onCloseAutoFocus={(event) => {
                  if (isStartingRenameRef.current) {
                    event.preventDefault();
                    isStartingRenameRef.current = false;
                  }
                }}
              >
                {canManageLifecycle && (
                  <DropdownMenuItem onSelect={handleStartRename}>Rename</DropdownMenuItem>
                )}
                {canMarkRead && (
                  <DropdownMenuItem
                    onSelect={() => void handleMarkRead(onMarkLatestMessageRead)}
                    disabled={isMarkingRead}
                  >
                    Mark as read
                  </DropdownMenuItem>
                )}
                {canMarkHierarchyRead && (
                  <DropdownMenuItem
                    onSelect={() => void handleMarkRead(onMarkHierarchyRead)}
                    disabled={isMarkingRead}
                  >
                    Mark all as read
                  </DropdownMenuItem>
                )}
                {canManageLifecycle && (
                  <DropdownMenuItem onClick={handleStartArchive} disabled={isArchiving}>
                    <ArchiveIcon className="w-4 h-4" />
                    Archive
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
      </div>

      {canManageLifecycle && (
        <ArchiveSessionDialog
          open={showArchiveDialog}
          onOpenChange={setShowArchiveDialog}
          onConfirm={handleConfirmArchive}
        />
      )}
    </>
  );
}

export function ChildSessionListItem({
  session,
  isActive,
  isMobile,
  onSessionSelect,
  depth,
  onMarkLatestMessageRead,
}: {
  session: SessionItem;
  isActive: boolean;
  isMobile: boolean;
  onSessionSelect?: () => void;
  depth: number;
  onMarkLatestMessageRead: (sessionId: string) => Promise<void>;
}) {
  const [isMarkingLatestRead, setIsMarkingLatestRead] = useState(false);
  const canMarkRead = session.capabilities?.canRead === true && session.readState.unread;
  const timestamp = session.updatedAt || session.createdAt;
  const relativeTime = formatRelativeTime(timestamp);
  const prDisplay = pullRequestSummaryDisplay(session.pullRequestSummary);
  const displayTitle = session.title || "Sub-task";
  const paddingLeftRem = 1.5 + Math.max(depth - 1, 0) * 0.75;
  const handleMarkLatestMessageRead = async () => {
    if (!canMarkRead || isMarkingLatestRead) return;
    setIsMarkingLatestRead(true);
    try {
      await onMarkLatestMessageRead(session.id);
    } catch (error) {
      console.error("Failed to mark session read", error);
    } finally {
      setIsMarkingLatestRead(false);
    }
  };
  return (
    <div
      className={`group relative mx-2 rounded-md transition-colors ${
        isActive ? "bg-accent-muted" : "hover:bg-muted"
      }`}
    >
      <Link
        href={buildSessionHref(session)}
        title={rowDetails([displayTitle, "Sub-task", prDisplay?.label])}
        aria-current={isActive ? "page" : undefined}
        onClick={() => {
          if (isMobile) onSessionSelect?.();
        }}
        className={`flex items-center gap-2 rounded-md pr-2 text-[13px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
          isMobile ? "min-h-10" : "min-h-7"
        } ${canMarkRead && isMobile ? "pr-11" : ""}`}
        style={{ paddingLeft: `${paddingLeftRem}rem` }}
      >
        <SessionStatusGlyph state={sidebarSessionState(session)} />{" "}
        <span
          className={`min-w-0 flex-1 truncate ${
            session.readState.unread
              ? "font-semibold text-foreground"
              : "text-muted-foreground group-hover:text-foreground"
          }`}
        >
          {displayTitle}
        </span>
        {prDisplay && <PullRequestStateIcon state={prDisplay.state} label={prDisplay.label} />}{" "}
        {!(canMarkRead && isMobile) && (
          <span
            className={`${ROW_TIME_CLASS} ${
              canMarkRead
                ? "group-hover:invisible group-focus-within:invisible group-has-[[data-state=open]]:invisible"
                : ""
            }`}
          >
            {relativeTime}
          </span>
        )}
      </Link>
      {canMarkRead && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Session actions"
              className={`absolute inset-y-0 right-1 my-auto items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground ${
                isMobile
                  ? "flex h-10 w-10"
                  : "invisible flex h-6 w-6 opacity-0 group-hover:visible group-hover:opacity-100 group-focus-within:visible group-focus-within:opacity-100 data-[state=open]:visible data-[state=open]:opacity-100"
              }`}
            >
              <MoreIcon className="h-4 w-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={handleMarkLatestMessageRead} disabled={isMarkingLatestRead}>
              Mark as read
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}
