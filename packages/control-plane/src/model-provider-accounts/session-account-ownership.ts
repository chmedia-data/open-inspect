import {
  foreignSubscriptionAccount,
  providerAccountSandboxOwnerOnlyMessage,
  type ModelProviderAccount,
} from "@open-inspect/shared/types/provider-accounts";
import { SessionIndexStore } from "../db/session-index";
import type { SqlDatabase } from "../db/sql-database";
import { canUseProviderAccount } from "./account-access";

/**
 * Whether the session's creator owns the account its binding names. A subscription seat runs only
 * its owner's own sessions: prompt admission already refuses anyone else, and the credential
 * routes check this again before a token or secret leaves the control plane.
 */
export async function sessionCreatorOwnsAccount(
  db: SqlDatabase,
  sessionId: string,
  account: Pick<ModelProviderAccount, "ownerUserId">
): Promise<boolean> {
  const session = await new SessionIndexStore(db).get(sessionId);
  return canUseProviderAccount(session?.userId ?? null, account);
}

export const SESSION_ACCOUNT_NOT_CREATORS_ERROR =
  "Provider account does not belong to the session's creator";

/**
 * Why `userId` may not open the sandbox of `sessionId`, or null when they may. The sandbox's
 * terminal and editor run with the session's credentials, so on a session bound to a subscription
 * account only the account's owner gets in, admins included. A session on API keys stays open to
 * everyone the session access rules admit.
 */
export async function sessionSandboxAccessRefusal(
  db: SqlDatabase,
  sessionId: string,
  userId: string | null
): Promise<string | null> {
  const accounts = await new SessionIndexStore(db).listSubscriptionAccounts(sessionId);
  const foreign = foreignSubscriptionAccount(accounts, userId);
  return foreign ? providerAccountSandboxOwnerOnlyMessage(foreign) : null;
}
