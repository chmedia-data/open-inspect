import type { SessionEntry } from "../db/session-index";

/**
 * The access-control fields of an indexed session, for a `SessionAccessRow`. An entry read without
 * its binding flag (a list row) counts as bound, so it can never open the team path; list readers
 * pass `listProviderAccountBound` instead.
 */
export function sessionAccessFields(
  entry: Pick<SessionEntry, "userId" | "automationId" | "providerAccountBound">,
  providerAccountBound = entry.providerAccountBound ?? true
) {
  return {
    ownerUserId: entry.userId ?? null,
    automationId: entry.automationId ?? null,
    providerAccountBound,
  };
}
