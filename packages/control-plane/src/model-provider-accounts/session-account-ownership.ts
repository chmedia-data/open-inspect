import { isTeamAutomationSession } from "@open-inspect/shared";
import type { ModelProviderAccount } from "@open-inspect/shared/types/provider-accounts";
import { SessionIndexStore } from "../db/session-index";
import type { SqlDatabase } from "../db/sql-database";
import { canUseProviderAccount } from "./account-access";

export const SESSION_ACCOUNT_NOT_CREATORS_ERROR =
  "Provider account does not belong to the session's creator";

export const TEAM_AUTOMATION_SESSION_ACCOUNT_ERROR =
  "A team-owned automation's session runs on API keys only, never on a subscription account";

/**
 * Why the session may not run on the account its binding names, or null when it may. A
 * subscription seat runs only its owner's own sessions, and never a team-owned automation's run,
 * which its whole team may steer. Interaction is the session owner's alone; the credential routes
 * check this again before a token or secret leaves the control plane.
 */
export async function sessionAccountRefusal(
  db: SqlDatabase,
  sessionId: string,
  account: Pick<ModelProviderAccount, "ownerUserId">
): Promise<string | null> {
  const session = await new SessionIndexStore(db).get(sessionId);
  if (
    session &&
    isTeamAutomationSession({
      ownerTeamId: session.ownerTeamId,
      automationId: session.automationId ?? null,
    })
  ) {
    return TEAM_AUTOMATION_SESSION_ACCOUNT_ERROR;
  }
  return canUseProviderAccount(session?.userId ?? null, account)
    ? null
    : SESSION_ACCOUNT_NOT_CREATORS_ERROR;
}
