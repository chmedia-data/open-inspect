import {
  sharesTeamInteraction,
  SESSION_OWNER_ONLY_REASON,
  sessionOwnerOnlyMessage,
  type SessionAccessRow,
} from "@open-inspect/shared";
import { UserStore } from "../db/user-store";
import type { SqlDatabase } from "../db/sql-database";

/**
 * Why someone other than the session's owner may not steer it, naming the person who started it.
 * A failed name lookup falls back to the unnamed wording rather than failing the refusal.
 */
export async function sessionOwnerOnlyRefusalMessage(
  db: SqlDatabase,
  row: Pick<
    SessionAccessRow,
    "ownerUserId" | "ownerTeamId" | "automationId" | "providerAccountBound"
  >
): Promise<string> {
  const teamAutomation = sharesTeamInteraction(row);
  if (teamAutomation || row.ownerUserId === null) {
    return sessionOwnerOnlyMessage({ ownerDisplayName: null, teamAutomation });
  }
  const owner = await new UserStore(db).getUserById(row.ownerUserId).catch(() => null);
  return sessionOwnerOnlyMessage({
    ownerDisplayName: owner?.displayName ?? null,
    teamAutomation: false,
  });
}

/** The body every owner-only refusal answers with, at route admission and in the session. */
export function sessionOwnerOnlyBody(message: string) {
  return { error: message, code: "session_action_denied", reason_code: SESSION_OWNER_ONLY_REASON };
}
