"use client";

import { useEffect, useRef, useState } from "react";
import { ChevronRightIcon, FileIcon, SearchIcon } from "@/components/ui/icons";
import { isEditableElement } from "@/lib/keyboard-shortcuts";
import { BUG_REPORT_URL, DOCS_URL } from "@/lib/site-config";
import { cn } from "@/lib/utils";
import { useCurrentUserAuthorization } from "@/hooks/use-current-user-authorization";
import { useMeTeams } from "@/hooks/use-teams";
import { getSettingsGroups, type SettingsCategory, type SettingsScope } from "./settings-registry";

export {
  DEFAULT_SETTINGS_CATEGORY,
  getSettingsCategoryLabel,
  isSettingsCategory,
  type SettingsCategory,
} from "./settings-registry";

interface SettingsNavProps {
  activeCategory: SettingsCategory;
  /** The scope whose sections are listed while the search is empty. */
  scope: SettingsScope;
  onSelect: (category: SettingsCategory) => void;
}

const SEARCH_ID = "settings-nav-search";

function SettingsSearch({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const inputRef = useRef<HTMLInputElement>(null);

  // "/" jumps to the search from anywhere in settings that is not already a text field.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.defaultPrevented || isEditableElement(event.target)) return;
      event.preventDefault();
      inputRef.current?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <label className="relative block">
      <span className="sr-only">Search settings</span>
      <span aria-hidden="true">
        <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
      </span>
      <input
        ref={inputRef}
        id={SEARCH_ID}
        type="search"
        data-captures-escape={value ? "" : undefined}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && value) onChange("");
        }}
        placeholder="Search settings"
        className="h-8 w-full rounded-md border border-border bg-input pl-8 pr-8 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-search-cancel-button]:hidden"
      />
      <kbd
        aria-hidden="true"
        className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded border border-border px-1.5 font-mono text-[10px] leading-4 text-muted-foreground"
      >
        /
      </kbd>
    </label>
  );
}

/**
 * Settings navigation: a search over every section the user may open, the active scope's sections
 * (ungrouped ones first, then labelled groups), and help links.
 */
export function SettingsNav({ activeCategory, scope, onSelect }: SettingsNavProps) {
  const [query, setQuery] = useState("");
  const { hasPermission } = useCurrentUserAuthorization();
  const { teams } = useMeTeams();
  const searching = query.trim().length > 0;
  const groups = getSettingsGroups({
    query,
    scope: searching ? undefined : scope,
    hasPermission,
    canEditTeam: teams.some((team) => team.capabilities?.canEditMetadata === true),
  });

  return (
    <nav aria-label="Settings" className="flex w-64 shrink-0 flex-col border-r border-border-muted">
      <div className="px-4 pb-3 pt-5">
        <SettingsSearch value={query} onChange={setQuery} />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-4">
        <div className="space-y-5">
          {groups.map((group) => {
            const headingId = `settings-nav-${group.scope}-${group.label.replace(/\W+/g, "-").toLowerCase()}`;
            const showHeading = searching || !("ungrouped" in group);
            return (
              <section
                key={`${group.scope}:${group.label}`}
                aria-labelledby={showHeading ? headingId : undefined}
                aria-label={showHeading ? undefined : group.label}
              >
                {showHeading && (
                  <h2
                    id={headingId}
                    className="mb-1 px-2.5 text-xs font-medium text-muted-foreground"
                  >
                    {group.label}
                  </h2>
                )}
                <ul className="space-y-0.5">
                  {group.items.map((item) => {
                    const isActive = activeCategory === item.id;
                    const Icon = item.icon;
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          onClick={() => onSelect(item.id)}
                          aria-current={isActive ? "page" : undefined}
                          className={cn(
                            "flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-sm transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            isActive
                              ? "bg-muted font-medium text-foreground"
                              : "text-muted-foreground hover:bg-muted hover:text-foreground"
                          )}
                        >
                          <span aria-hidden="true">
                            <Icon
                              className={cn(
                                "h-4 w-4 shrink-0",
                                isActive ? "text-foreground" : "text-muted-foreground"
                              )}
                            />
                          </span>
                          <span className="min-w-0 flex-1 truncate">{item.label}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
          {groups.length === 0 && (
            <p aria-live="polite" className="px-2.5 py-6 text-center text-sm text-muted-foreground">
              No settings match “{query}”.
            </p>
          )}
        </div>
      </div>
      <SettingsHelpCard />
    </nav>
  );
}

const HELP_LINKS = [
  { label: "Documentation", href: DOCS_URL },
  { label: "Report a bug", href: BUG_REPORT_URL },
] as const;

function SettingsHelpCard() {
  return (
    <div className="p-3">
      <div className="rounded-lg border border-border-muted p-1.5">
        <p className="px-2 pb-1 pt-1 text-xs font-medium text-muted-foreground">Help</p>
        <ul>
          {HELP_LINKS.map((link) => (
            <li key={link.label}>
              <a
                href={link.href}
                target="_blank"
                rel="noreferrer"
                className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm text-muted-foreground transition hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span aria-hidden="true">
                  <FileIcon className="h-3.5 w-3.5" />
                </span>
                <span className="flex-1">{link.label}</span>
                <span aria-hidden="true">
                  <ChevronRightIcon className="h-3 w-3" />
                </span>
                <span className="sr-only">(opens in a new tab)</span>
              </a>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
