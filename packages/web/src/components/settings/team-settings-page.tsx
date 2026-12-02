"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { BackIcon } from "@/components/ui/icons";
import { ErrorBanner } from "@/components/ui/error-banner";
import { useTeam } from "@/hooks/use-teams";
import { TeamDetail } from "./team-detail";

/** `/settings/teams/[id]`: one team's settings. */
export function TeamSettingsPage() {
  const { id } = useParams<{ id: string }>();
  const { team, loading, error } = useTeam(id);

  return (
    <>
      <Link
        href="/settings?tab=teams"
        className="mb-6 flex w-fit items-center gap-2 text-sm text-muted-foreground transition hover:text-foreground"
      >
        <BackIcon className="h-4 w-4" />
        Back to Teams
      </Link>
      {loading ? (
        <p>Loading team...</p>
      ) : error || !team ? (
        <ErrorBanner>Team not found.</ErrorBanner>
      ) : (
        <TeamDetail key={team.id} team={team} />
      )}
    </>
  );
}
