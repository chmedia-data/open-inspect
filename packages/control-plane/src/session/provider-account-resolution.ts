import {
  SUBSCRIPTION_PROVIDER_IDS,
  type ModelProviderSelections,
  type SubscriptionProviderId,
} from "@open-inspect/shared/types/provider-accounts";
import {
  getHarnessCapabilities,
  harnessSupportsProviderAuth,
  type HarnessId,
} from "@open-inspect/shared/harnesses";
import { ProviderDefaultStore } from "../db/provider-account-defaults";
import { ModelProviderAccountStore } from "../db/model-provider-accounts";
import type { SessionModelProviderAuthInput } from "../model-provider-accounts/provider-auth-contracts";
import type { SqlDatabase } from "../db/sql-database";
import { modelProviderAccountAdapterRegistry } from "../auth/model-provider-account-default-adapters";
import {
  ProviderAccountSelectionPolicy,
  type ProviderAccountAdapterLookup,
} from "../model-provider-accounts/selection-policy";
import { canUseProviderAccount } from "../model-provider-accounts/account-access";

interface ProviderAccountResolutionStores {
  defaults: Pick<ProviderDefaultStore, "get">;
  accounts: Pick<ModelProviderAccountStore, "getById">;
  adapters: ProviderAccountAdapterLookup;
}

/**
 * What a provider resolves to when nothing was selected and the user has no default.
 * OpenAI and xAI keep the legacy scoped-OAuth path their plugins understand;
 * Anthropic never had one, so it falls back to the API key (the platform key
 * or a user secret), never to a placeholder.
 */
function noSelectionFallback(provider: SubscriptionProviderId): SessionModelProviderAuthInput {
  if (LEGACY_SCOPED_OAUTH_PROVIDERS.has(provider)) {
    return { provider, authMode: "legacy_scoped_oauth", selectionSource: "legacy_fallback" };
  }
  return apiKey(provider, "api_key_fallback");
}

const LEGACY_SCOPED_OAUTH_PROVIDERS: ReadonlySet<SubscriptionProviderId> = new Set([
  "openai",
  "xai",
]);

export interface ProviderAccountResolutionInput {
  explicit?: ModelProviderSelections;
  unattended: boolean;
  /**
   * The session's harness. A default only applies where the harness can
   * select a provider account; otherwise the provider resolves to api_key
   * (selectionSource "harness_fallback") rather than binding an account the
   * harness cannot use.
   */
  harness: HarnessId;
  /**
   * The person the session runs for: its creator, or the human behind a bot or token. A
   * subscription seat is personal, so an explicit selection must be this user's own account
   * and only this user's default applies. Null (an unidentified actor) binds no account.
   */
  userId: string | null;
  /**
   * Whether a provider with no explicit selection may pick up the user's default. Automations
   * pass false: an unattended run never takes a subscription implicitly, so an unpinned
   * provider runs on its API key.
   */
  useDefaults?: boolean;
}

function apiKey(
  provider: SubscriptionProviderId,
  selectionSource: string
): SessionModelProviderAuthInput {
  return { provider, authMode: "api_key", selectionSource };
}

/**
 * Resolution order per provider: the explicit selection (the user's own account), then the
 * user's own default, then the API key or legacy fallback.
 */
async function resolveProvider(
  provider: SubscriptionProviderId,
  input: ProviderAccountResolutionInput,
  stores: ProviderAccountResolutionStores,
  policy: ProviderAccountSelectionPolicy
): Promise<SessionModelProviderAuthInput> {
  // Preserve the complete routing shape without binding unreachable strict-harness accounts.
  const capabilities = getHarnessCapabilities(input.harness);
  if (
    capabilities.selectionPolicy === "strict" &&
    capabilities.providerAuth[provider] === undefined
  ) {
    return apiKey(provider, "harness_fallback");
  }
  const explicit = input.explicit?.[provider];
  if (explicit?.mode === "api_key") return apiKey(provider, "explicit");
  if (explicit?.mode === "provider_account") {
    const account = await policy.validateSelection(provider, explicit.accountId, input.userId);
    return {
      provider,
      authMode: "provider_account",
      providerAccountId: account.id,
      selectionSource: "explicit",
    };
  }
  if (input.useDefaults === false) return apiKey(provider, "automation_api_key");

  // A strict harness has no legacy scoped-OAuth path; with nothing selected it
  // runs on the API key (platform key or user secret), as Anthropic does.
  const unselected = () =>
    capabilities.selectionPolicy === "strict"
      ? apiKey(provider, "api_key_fallback")
      : noSelectionFallback(provider);
  const userDefault =
    input.userId === null ? null : await stores.defaults.get(input.userId, provider);
  if (!userDefault) return unselected();
  // Both short-circuits come before the default is validated: a default the session would not
  // use anyway (wrong harness, or an unattended run set to the API key) must not fail the
  // session because its account needs reconnecting.
  if (!harnessSupportsProviderAuth(input.harness, provider, "provider_account")) {
    return apiKey(provider, "harness_fallback");
  }
  if (input.unattended && userDefault.unattendedMode === "api_key") {
    return apiKey(provider, "unattended_policy");
  }
  const account = await policy.validateDefault(
    provider,
    userDefault.providerAccountId,
    input.userId
  );
  if (!account) return unselected();
  return {
    provider,
    authMode: "provider_account",
    providerAccountId: account.id,
    selectionSource: input.unattended ? "unattended_policy" : "user_default",
  };
}

export async function resolveProviderAccountSelections(
  input: ProviderAccountResolutionInput,
  stores: ProviderAccountResolutionStores
): Promise<SessionModelProviderAuthInput[]> {
  const policy = new ProviderAccountSelectionPolicy(stores.accounts, stores.adapters);
  return Promise.all(
    SUBSCRIPTION_PROVIDER_IDS.map((provider) => resolveProvider(provider, input, stores, policy))
  );
}

export function resolveSessionProviderAuth(
  db: SqlDatabase,
  input: ProviderAccountResolutionInput
): Promise<SessionModelProviderAuthInput[]> {
  return resolveProviderAccountSelections(input, defaultResolutionStores(db));
}

function defaultResolutionStores(db: SqlDatabase): ProviderAccountResolutionStores {
  return {
    defaults: new ProviderDefaultStore(db),
    accounts: new ModelProviderAccountStore(db),
    adapters: modelProviderAccountAdapterRegistry,
  };
}

/**
 * A child session inherits its parent's bindings only where its own creator owns the bound
 * account. Every other provider-account binding resolves afresh for the child's creator, so a
 * collaborator's child never runs on the parent owner's subscription.
 */
export async function reconcileInheritedProviderAuthSelections(
  inherited: readonly SessionModelProviderAuthInput[],
  input: Omit<ProviderAccountResolutionInput, "explicit">,
  stores: ProviderAccountResolutionStores
): Promise<SessionModelProviderAuthInput[]> {
  const policy = new ProviderAccountSelectionPolicy(stores.accounts, stores.adapters);
  return Promise.all(
    inherited.map(async (auth) => {
      if (auth.authMode !== "provider_account" || !auth.providerAccountId) return auth;
      const account = await stores.accounts.getById(auth.providerAccountId);
      if (account && canUseProviderAccount(input.userId, account)) return auth;
      return resolveProvider(auth.provider, input, stores, policy);
    })
  );
}

export function reconcileInheritedProviderAuth(
  db: SqlDatabase,
  inherited: readonly SessionModelProviderAuthInput[],
  input: Omit<ProviderAccountResolutionInput, "explicit">
): Promise<SessionModelProviderAuthInput[]> {
  return reconcileInheritedProviderAuthSelections(inherited, input, defaultResolutionStores(db));
}
