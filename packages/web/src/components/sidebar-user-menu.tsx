"use client";

import { signOut } from "@/lib/auth-session";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

export function UserMenu({
  user,
  compact = false,
}: {
  user?: { name?: string | null; image?: string | null } | null;
  /** Avatar only, for the navigation rail; the name moves into the menu. */
  compact?: boolean;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={
            compact
              ? "flex h-9 w-9 items-center justify-center rounded-md transition hover:bg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              : "flex w-full items-center gap-3 rounded-md px-2 py-2 text-left text-sm font-medium text-foreground transition hover:bg-muted focus:outline-none focus:ring-2 focus:ring-primary"
          }
          aria-label={`Signed in as ${user?.name || "User"}`}
          title={`Signed in as ${user?.name || "User"}`}
        >
          <span
            className={`${compact ? "h-6 w-6 ring-1 ring-border" : "h-7 w-7"} shrink-0 overflow-hidden rounded-full`}
          >
            {user?.image ? (
              <img src={user.image} alt="" className="h-full w-full object-cover" />
            ) : (
              <span className="flex h-full w-full items-center justify-center rounded-full bg-card text-xs font-medium text-foreground">
                {user?.name?.charAt(0).toUpperCase() || "?"}
              </span>
            )}
          </span>
          {!compact && <span className="min-w-0 truncate">{user?.name || "User"}</span>}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={compact ? "end" : "start"}
        side={compact ? "right" : "top"}
        sideOffset={4}
      >
        <DropdownMenuLabel className="font-medium truncate">
          {user?.name || "User"}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => signOut()}>
          <svg
            className="w-4 h-4"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            strokeWidth={1.5}
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M15.75 9V5.25A2.25 2.25 0 0013.5 3h-6a2.25 2.25 0 00-2.25 2.25v13.5A2.25 2.25 0 007.5 21h6a2.25 2.25 0 002.25-2.25V15m3-3l3-3m0 0l-3-3m3 3H9"
            />
          </svg>
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
