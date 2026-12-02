"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { supportsRepoImages } from "@/lib/sandbox-provider";
import { useCurrentUserAuthorization } from "@/hooks/use-current-user-authorization";
import { useMeTeams } from "@/hooks/use-teams";
import { getSettingsPanel, resolveSettingsCategory } from "./settings-registry";

function SettingsPageContent() {
  const tabParam = useSearchParams().get("tab");
  const { hasPermission, loading } = useCurrentUserAuthorization();
  const { teams, loading: teamsLoading } = useMeTeams();
  const canEditTeam = teams.some((team) => team.capabilities?.canEditMetadata === true);

  if (loading || (tabParam === "teams" && teamsLoading)) return null;
  const category = resolveSettingsCategory(
    tabParam,
    supportsRepoImages(),
    hasPermission,
    canEditTeam
  );
  const ActivePanel = getSettingsPanel(category);
  return (
    <Suspense fallback={null}>
      <ActivePanel key={category} />
    </Suspense>
  );
}

/** The `/settings` page: the panel for the section named by `?tab=`. */
export function SettingsPage() {
  return (
    <Suspense fallback={null}>
      <SettingsPageContent />
    </Suspense>
  );
}
