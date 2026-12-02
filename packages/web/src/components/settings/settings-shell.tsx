"use client";

import { useCallback, useEffect, useRef } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import * as ToggleGroupPrimitive from "@radix-ui/react-toggle-group";
import { MOBILE_BREAKPOINT, useMediaQuerySnapshot } from "@/hooks/use-media-query";
import { supportsRepoImages } from "@/lib/sandbox-provider";
import { APP_ICON_URL, APP_NAME } from "@/lib/site-config";
import { matchGlobalShortcut } from "@/lib/keyboard-shortcuts";
import { cn } from "@/lib/utils";
import { useAuthSession } from "@/lib/auth-session";
import { useKeyboardShortcuts } from "@/hooks/use-keyboard-shortcuts";
import { useCurrentUserAuthorization } from "@/hooks/use-current-user-authorization";
import { useMeTeams } from "@/hooks/use-teams";
import { BackIcon } from "@/components/ui/icons";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ErrorBanner } from "@/components/ui/error-banner";
import { SettingsNav } from "@/components/settings/settings-nav";
import {
  getScopeEntryCategory,
  getSettingsGroups,
  getSettingsScope,
  resolveSettingsCategory,
  SETTINGS_SCOPE_LABELS,
  type SettingsCategory,
  type SettingsScope,
} from "@/components/settings/settings-registry";
import {
  getSettingsCloseAction,
  getSettingsHistory,
  noteSettingsReplace,
  replaceSettingsSearch,
} from "@/components/settings/settings-history";
import {
  SettingsNavigationGuardProvider,
  useConfirmLeaveSettings,
  useConfirmSettingsNavigation,
} from "./settings-navigation-guard";

const SETTINGS_PATHNAME = "/settings";

/**
 * Settings as a large modal over the app, driven by the `/settings` URL. Hosts the navigation,
 * redirects categories the current user may not open, and closes back to where it was opened.
 */
export function SettingsShell({ children }: { children: React.ReactNode }) {
  return (
    <SettingsNavigationGuardProvider>
      <SettingsShellContent>{children}</SettingsShellContent>
    </SettingsNavigationGuardProvider>
  );
}

/** Closes settings: back through the settings history entries, or to the app on a fresh load. */
export function useCloseSettings() {
  const router = useRouter();
  const confirmLeave = useConfirmLeaveSettings();
  return useCallback(() => {
    if (!confirmLeave()) return;
    const action = getSettingsCloseAction(getSettingsHistory());
    if (action.type === "back") window.history.go(-action.steps);
    else router.push(action.href);
  }, [confirmLeave, router]);
}

function closeHref() {
  const history = getSettingsHistory();
  return history.returnHref ?? history.lastAppHref ?? "/";
}

function SettingsShellContent({ children }: { children: React.ReactNode }) {
  const confirmNavigation = useConfirmSettingsNavigation();
  const close = useCloseSettings();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const isMobile = useMediaQuerySnapshot(MOBILE_BREAKPOINT);
  const isHydrated = isMobile !== undefined;
  const tab = searchParams.get("tab");
  const { hasPermission, loading } = useCurrentUserAuthorization();
  const { teams, loading: teamsLoading, error: teamsError } = useMeTeams();
  const { shortcuts } = useKeyboardShortcuts();
  const canEditTeam = teams.some((team) => team.capabilities?.canEditMetadata === true);
  const repoImagesEnabled = supportsRepoImages();
  const requestedCategory = pathname.startsWith("/settings/integrations/")
    ? "integrations"
    : pathname.startsWith("/settings/teams/")
      ? "teams"
      : tab;
  const activeCategory = resolveSettingsCategory(
    requestedCategory,
    repoImagesEnabled,
    hasPermission,
    canEditTeam
  );
  const categoryRedirectRequired =
    requestedCategory !== null && activeCategory !== requestedCategory;
  const teamLookupFailed =
    requestedCategory === "teams" && !!teamsError && !hasPermission("workspace.members.manage");
  const ready =
    isHydrated &&
    !loading &&
    !(requestedCategory === "teams" && teamsLoading) &&
    !categoryRedirectRequired;

  useEffect(() => {
    if (
      isHydrated &&
      !loading &&
      !(requestedCategory === "teams" && teamsLoading) &&
      !teamLookupFailed &&
      categoryRedirectRequired
    ) {
      const href = `${SETTINGS_PATHNAME}?tab=${activeCategory}`;
      if (pathname === SETTINGS_PATHNAME) {
        replaceSettingsSearch(href);
      } else {
        noteSettingsReplace();
        router.replace(href);
      }
    }
  }, [
    activeCategory,
    categoryRedirectRequired,
    isHydrated,
    loading,
    pathname,
    requestedCategory,
    teamLookupFailed,
    teamsLoading,
    router,
  ]);

  const mainRef = useRef<HTMLElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    mainRef.current?.scrollTo?.({ top: 0 });
  }, [activeCategory, pathname]);

  const scopeOptions = {
    repoImagesEnabled,
    hasPermission,
    canEditTeam,
  };
  const activeScope = getSettingsScope(activeCategory);
  const scopeEntries: Record<SettingsScope, SettingsCategory | null> = {
    personal: getScopeEntryCategory("personal", scopeOptions),
    workspace: getScopeEntryCategory("workspace", scopeOptions),
  };
  const showScopeToggle = scopeEntries.personal !== null && scopeEntries.workspace !== null;

  function selectCategory(category: SettingsCategory) {
    if (category !== activeCategory && !confirmNavigation()) return;
    const href = `${SETTINGS_PATHNAME}?tab=${category}`;
    // Sections of the settings page swap in place; Back and close skip straight to the app.
    if (pathname === SETTINGS_PATHNAME) replaceSettingsSearch(href);
    else router.push(href);
  }

  function selectScope(scope: SettingsScope) {
    const entry = scopeEntries[scope];
    if (entry && scope !== activeScope) selectCategory(entry);
  }

  let content: React.ReactNode;
  if (teamLookupFailed) {
    content = <ErrorBanner>Failed to load teams.</ErrorBanner>;
  } else if (!ready) {
    content = <div aria-busy="true" className="min-h-40" />;
  } else {
    content = children;
  }

  return (
    <>
      <DialogPrimitive.Root open onOpenChange={(open) => !open && close()}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-overlay backdrop-blur-[2px] data-[state=open]:animate-in data-[state=open]:fade-in-0" />
          <DialogPrimitive.Content
            ref={contentRef}
            aria-describedby={undefined}
            data-testid="settings-modal"
            // Focus the panel itself, not its first control, so no control shows a focus ring.
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              contentRef.current?.focus();
            }}
            // Toasts and other app chrome sit outside the panel; clicking them must not close it.
            onInteractOutside={(event) => event.preventDefault()}
            onEscapeKeyDown={(event) => {
              // Controls that use Escape themselves (a non-empty search, a shortcut recorder)
              // mark themselves; Escape there must not also close settings.
              const target = event.target;
              if (target instanceof Element && target.closest("[data-captures-escape]")) {
                event.preventDefault();
              }
            }}
            onKeyDown={(event) => {
              // The app's global shortcuts (new session, sidebar, command menu) stay inert while
              // settings covers the app, as they did when settings was a separate page.
              if (matchGlobalShortcut(event.nativeEvent, shortcuts)) event.preventDefault();
            }}
            className="fixed inset-0 z-50 flex flex-col overflow-hidden bg-background text-foreground shadow-2xl outline-none focus-visible:outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-[0.98] md:inset-4 md:rounded-2xl md:border md:border-border lg:inset-6"
          >
            <DialogPrimitive.Title className="sr-only">Settings</DialogPrimitive.Title>
            <SettingsTopBar
              isMobile={isMobile === true}
              scope={activeScope}
              showScopeToggle={ready && showScopeToggle}
              onScopeChange={selectScope}
              onClose={close}
            />
            <div className="flex min-h-0 flex-1">
              {ready && isMobile === false && (
                <SettingsNav
                  activeCategory={activeCategory}
                  scope={activeScope}
                  onSelect={selectCategory}
                />
              )}
              <main ref={mainRef} className="min-w-0 flex-1 overflow-y-auto">
                {ready && isMobile === true && (
                  <SettingsSectionPicker
                    activeCategory={activeCategory}
                    scope={activeScope}
                    hasPermission={hasPermission}
                    canEditTeam={canEditTeam}
                    onSelect={selectCategory}
                  />
                )}
                <div className="mx-auto w-full max-w-3xl px-4 py-6 md:px-10 md:py-10">
                  {content}
                </div>
              </main>
            </div>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    </>
  );
}

function SettingsTopBar({
  isMobile,
  scope,
  showScopeToggle,
  onScopeChange,
  onClose,
}: {
  isMobile: boolean;
  scope: SettingsScope;
  showScopeToggle: boolean;
  onScopeChange: (scope: SettingsScope) => void;
  onClose: () => void;
}) {
  return (
    <header className="grid h-14 shrink-0 grid-cols-[auto_1fr_auto] items-center gap-2 border-b border-border-muted px-3 md:grid-cols-[1fr_auto_1fr] md:px-4">
      <div className="flex min-w-0 items-center">
        <Link
          href={closeHref()}
          onClick={(event) => {
            // Let the browser handle new-tab and new-window clicks.
            if (
              event.metaKey ||
              event.ctrlKey ||
              event.shiftKey ||
              event.altKey ||
              event.button !== 0 ||
              event.currentTarget.target === "_blank"
            ) {
              return;
            }
            event.preventDefault();
            onClose();
          }}
          aria-label={isMobile ? "Back to app" : undefined}
          className="inline-flex h-9 items-center gap-2 rounded-md px-2 text-sm text-muted-foreground transition hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span aria-hidden="true">
            <BackIcon className="h-4 w-4" />
          </span>
          {!isMobile && "Back to app"}
        </Link>
      </div>
      <div className="flex min-w-0 justify-center">
        {showScopeToggle ? (
          <SettingsScopeToggle scope={scope} compact={isMobile} onChange={onScopeChange} />
        ) : (
          <span className="text-sm font-medium text-foreground">Settings</span>
        )}
      </div>
      <div aria-hidden="true" className="w-9 md:w-auto" />
    </header>
  );
}

function Avatar({
  image,
  name,
  square,
}: {
  image?: string | null;
  name: string;
  square?: boolean;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex h-5 w-5 shrink-0 items-center justify-center overflow-hidden border border-border bg-muted text-[10px] font-semibold text-foreground",
        square ? "rounded" : "rounded-full"
      )}
    >
      {image ? (
        <img src={image} alt="" className="h-full w-full object-cover" />
      ) : (
        name.charAt(0).toUpperCase() || "?"
      )}
    </span>
  );
}

function SettingsScopeToggle({
  scope,
  compact,
  onChange,
}: {
  scope: SettingsScope;
  compact: boolean;
  onChange: (scope: SettingsScope) => void;
}) {
  const { data: session } = useAuthSession();
  const user = session?.user;
  const segments: { value: SettingsScope; label: string; avatar: React.ReactNode }[] = [
    {
      value: "personal",
      label: SETTINGS_SCOPE_LABELS.personal,
      avatar: <Avatar image={user?.image} name={user?.name || user?.email || "?"} />,
    },
    {
      value: "workspace",
      label: SETTINGS_SCOPE_LABELS.workspace,
      avatar: <Avatar image={APP_ICON_URL || null} name={APP_NAME} square />,
    },
  ];
  return (
    <ToggleGroupPrimitive.Root
      type="single"
      aria-label="Settings scope"
      value={scope}
      onValueChange={(next) => {
        // Radix reports "" when the selected segment is pressed again; keep the selection.
        if (next === "personal" || next === "workspace") onChange(next);
      }}
      className="inline-flex items-center gap-0.5 rounded-lg bg-muted p-0.5"
    >
      {segments.map((segment) => (
        <ToggleGroupPrimitive.Item
          key={segment.value}
          value={segment.value}
          aria-label={segment.label}
          className="inline-flex h-8 items-center gap-2 rounded-md px-2.5 text-sm text-muted-foreground transition hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-[state=on]:bg-background data-[state=on]:font-medium data-[state=on]:text-foreground data-[state=on]:shadow-sm"
        >
          {segment.avatar}
          <span aria-hidden={compact || undefined}>
            {compact ? segment.label.replace(" Settings", "") : segment.label}
          </span>
        </ToggleGroupPrimitive.Item>
      ))}
    </ToggleGroupPrimitive.Root>
  );
}

/** On narrow screens the navigation collapses into one picker of the scope's sections. */
function SettingsSectionPicker({
  activeCategory,
  scope,
  hasPermission,
  canEditTeam,
  onSelect,
}: {
  activeCategory: SettingsCategory;
  scope: SettingsScope;
  hasPermission: Parameters<typeof getSettingsGroups>[0]["hasPermission"];
  canEditTeam: boolean;
  onSelect: (category: SettingsCategory) => void;
}) {
  const groups = getSettingsGroups({ scope, hasPermission, canEditTeam });
  return (
    <div className="sticky top-0 z-10 border-b border-border-muted bg-background px-4 py-3">
      <Select value={activeCategory} onValueChange={(value) => onSelect(value as SettingsCategory)}>
        <SelectTrigger aria-label="Settings section" className="h-10 rounded-md font-medium">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {groups.map((group) => (
            <SelectGroup key={`${group.scope}:${group.label}`}>
              {!("ungrouped" in group) && <SelectLabel>{group.label}</SelectLabel>}
              {group.items.map((item) => (
                <SelectItem key={item.id} value={item.id}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectGroup>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
