import {
  modelProviderSelectionsSchema,
  SUBSCRIPTION_PROVIDER_IDS,
  type ModelProviderSelections,
} from "@open-inspect/shared/types/provider-accounts";
import { modelProviderAccountAdapterRegistry } from "../auth/model-provider-account-default-adapters";
import { ModelProviderAccountStore } from "../db/model-provider-accounts";
import type { SqlDatabase } from "../db/sql-database";
import { ProviderAccountSelectionPolicy } from "./selection-policy";

export class AutomationProviderSelectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AutomationProviderSelectionError";
  }
}

/** Who an automation runs for, as far as subscription accounts are concerned. */
export interface AutomationProviderAccountOwner {
  /** The automation's canonical owner. */
  userId: string | null;
  ownerTeamId: string | null;
}

/**
 * The user whose own accounts an automation may be pinned to. A subscription seat is personal:
 * only a user-owned automation may run on one, and only on its owner's account. Team-owned
 * automations run on API keys only.
 */
export function automationProviderAccountUserId(owner: AutomationProviderAccountOwner) {
  return owner.ownerTeamId === null ? owner.userId : null;
}

export const TEAM_AUTOMATION_PROVIDER_ACCOUNT_ERROR =
  "Team-owned automations run on API keys only; a subscription account belongs to one person";

export async function parseAndValidateAutomationProviderSelections(
  db: SqlDatabase,
  value: unknown,
  owner: AutomationProviderAccountOwner
): Promise<ModelProviderSelections> {
  const parsed = modelProviderSelectionsSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = ["providerSelections", ...(issue?.path ?? [])].join(".");
    throw new AutomationProviderSelectionError(`${path}: ${issue?.message ?? "invalid"}`);
  }

  const policy = new ProviderAccountSelectionPolicy(
    new ModelProviderAccountStore(db),
    modelProviderAccountAdapterRegistry
  );
  const userId = automationProviderAccountUserId(owner);
  for (const provider of SUBSCRIPTION_PROVIDER_IDS) {
    const selection = parsed.data[provider];
    if (!selection || selection.mode === "api_key") continue;
    if (owner.ownerTeamId !== null) {
      throw new AutomationProviderSelectionError(TEAM_AUTOMATION_PROVIDER_ACCOUNT_ERROR);
    }
    await policy.validateSelection(provider, selection.accountId, userId);
  }
  return parsed.data;
}
