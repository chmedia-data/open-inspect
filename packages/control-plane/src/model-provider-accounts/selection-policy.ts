import { MODEL_PROVIDER_ACCOUNT_ID_PATTERN } from "@open-inspect/shared/types/provider-accounts";
import type {
  ModelProviderAccount,
  ModelProviderAccountStore,
} from "../db/model-provider-accounts";
import type { ModelProviderId } from "./provider-auth-contracts";
import { providerAccountIneligibility } from "./account-lifecycle-policy";
import { canUseProviderAccount } from "./account-access";

type ProviderAccountPolicyStatus = 400 | 404 | 409;

export interface ProviderAccountAdapterLookup {
  get(provider: ModelProviderId): object | undefined;
}

export class ProviderAccountSelectionPolicyError extends Error {
  constructor(
    message: string,
    readonly status: ProviderAccountPolicyStatus
  ) {
    super(message);
  }
}

/**
 * Decides whether a user may bind a provider account. Only the account's owner may: another
 * member's account is reported exactly like a missing one, so its existence never leaks.
 */
export class ProviderAccountSelectionPolicy {
  constructor(
    private readonly accounts: Pick<ModelProviderAccountStore, "getById">,
    private readonly adapters: ProviderAccountAdapterLookup
  ) {}

  /** An explicit selection: the user's own active account, else a 4xx error. */
  async validateSelection(
    provider: ModelProviderId,
    providerAccountId: string,
    userId: string | null
  ): Promise<ModelProviderAccount> {
    const account = await this.findOwnAccount(provider, providerAccountId, userId, "Selected");
    if (!account) {
      throw new ProviderAccountSelectionPolicyError(
        `Selected ${provider} provider account was not found`,
        404
      );
    }
    return this.requireActive(account, provider, "Selected");
  }

  /**
   * A stored default: the user's own active account, or null when the account is no longer
   * theirs (resolution then falls through). An account of theirs that needs reconnecting is
   * an error, so they learn to reconnect it rather than silently running elsewhere.
   */
  async validateDefault(
    provider: ModelProviderId,
    providerAccountId: string,
    userId: string | null
  ): Promise<ModelProviderAccount | null> {
    const account = await this.findOwnAccount(provider, providerAccountId, userId, "Default");
    return account ? this.requireActive(account, provider, "Default") : null;
  }

  private async findOwnAccount(
    provider: ModelProviderId,
    providerAccountId: string,
    userId: string | null,
    source: "Selected" | "Default"
  ): Promise<ModelProviderAccount | null> {
    if (!MODEL_PROVIDER_ACCOUNT_ID_PATTERN.test(providerAccountId)) {
      throw new ProviderAccountSelectionPolicyError(
        `${source} provider account ID is invalid`,
        400
      );
    }
    if (!this.adapters.get(provider)) {
      throw new ProviderAccountSelectionPolicyError(
        `${provider} provider account adapter is unavailable`,
        409
      );
    }
    const account = await this.accounts.getById(providerAccountId);
    if (!account || !canUseProviderAccount(userId, account)) return null;
    if (account.provider !== provider) {
      throw new ProviderAccountSelectionPolicyError(
        `${source} provider account does not belong to ${provider}`,
        400
      );
    }
    return account;
  }

  private requireActive(
    account: ModelProviderAccount,
    provider: ModelProviderId,
    source: "Selected" | "Default"
  ): ModelProviderAccount {
    if (providerAccountIneligibility(account, "active_use")) {
      throw new ProviderAccountSelectionPolicyError(
        `${source} ${provider} provider account is unavailable`,
        409
      );
    }
    return account;
  }
}
