import { DEFAULT_HARNESS, type HarnessId } from "@open-inspect/shared/harnesses";
import type { Team } from "@open-inspect/shared/types/teams";
import type { AutomationRow } from "../db/automation-store";
import {
  AutomationModelProviderAuthStore,
  toProviderSelections,
} from "../db/automation-model-provider-auth";
import type { SqlDatabase } from "../db/sql-database";
import type { SessionModelProviderAuthInput } from "../model-provider-accounts/provider-auth-contracts";
import { resolveSessionProviderAuth } from "../session/provider-account-resolution";
import { ProviderAccountSelectionPolicyError } from "../model-provider-accounts/selection-policy";
import {
  automationProviderAccountUserId,
  TEAM_AUTOMATION_PROVIDER_ACCOUNT_ERROR,
} from "../model-provider-accounts/automation-provider-selection";
import type { ExecutionPrincipal } from "./launch-contracts";

/**
 * An automation's provider routing for one launch. Only its pins bind a subscription account,
 * and only when the automation is user-owned and its owner still owns the account; every
 * unpinned provider runs on its API key. Losing access fails the launch with a clear reason.
 *
 * A pin is the owner's own seat, so it applies only to a firing that executes as the owner. The
 * trigger route refuses anyone else's manual firing of a pinned automation, and every other firing
 * executes as the owner. As defense in depth, a firing that still executes as anyone else runs
 * every provider on its API key, as it runs without the owner's personal MCP servers.
 */
export async function resolveAutomationProviderAuth(
  db: SqlDatabase,
  automation: Pick<AutomationRow, "id" | "user_id" | "owner_team_id">,
  harness: HarnessId = DEFAULT_HARNESS,
  executionUserId?: string
): Promise<SessionModelProviderAuthInput[]> {
  const actsAsOwner = executionUserId === undefined || executionUserId === automation.user_id;
  const pinRows = actsAsOwner
    ? await new AutomationModelProviderAuthStore(db).list(automation.id)
    : [];
  const explicit = toProviderSelections(pinRows);
  let resolved: SessionModelProviderAuthInput[];
  try {
    resolved = await resolveSessionProviderAuth(db, {
      explicit,
      unattended: true,
      harness,
      userId: automationProviderAccountUserId({
        userId: automation.user_id,
        ownerTeamId: automation.owner_team_id,
      }),
      useDefaults: false,
    });
  } catch (cause) {
    if (cause instanceof ProviderAccountSelectionPolicyError && cause.status === 404) {
      throw new Error(
        automation.owner_team_id === null
          ? "The automation's pinned provider account no longer belongs to its owner. Pin one of the owner's accounts or switch to API key."
          : TEAM_AUTOMATION_PROVIDER_ACCOUNT_ERROR,
        { cause }
      );
    }
    throw cause;
  }
  const pinnedProviders = new Set(pinRows.map((pin) => pin.provider));
  return resolved.map((auth) =>
    pinnedProviders.has(auth.provider) && auth.selectionSource === "explicit"
      ? { ...auth, selectionSource: "automation_pin" }
      : auth
  );
}

/** Reason code for an execution authorization denial, given the owning team's current state. */
export function executionDenialReason(team: Team | null): string {
  return team?.archivedAt != null ? "team_archived" : "execution_authorization_denied";
}

/** The automation owner as an unattended firing's execution principal; null without an owner. */
export function ownerExecutionPrincipal(automation: AutomationRow): ExecutionPrincipal | null {
  return automation.user_id
    ? {
        platformUserId: automation.user_id,
        participantUserId: automation.created_by,
        scmEnrichment: null,
      }
    : null;
}
