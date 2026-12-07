import type { SubscriptionProviderId } from "@open-inspect/shared/types/provider-accounts";
import { describe, expect, it, vi } from "vitest";
import type { ModelProviderAccount } from "../db/model-provider-accounts";
import type { ProviderDefault } from "../db/provider-account-defaults";
import { ProviderAccountSelectionPolicyError } from "../model-provider-accounts/selection-policy";
import {
  reconcileInheritedProviderAuthSelections,
  resolveProviderAccountSelections,
} from "./provider-account-resolution";

const OPENAI_ACCOUNT_ID = "1".repeat(32);
const XAI_ACCOUNT_ID = "2".repeat(32);
const ANTHROPIC_ACCOUNT_ID = "3".repeat(32);
const OTHER_OPENAI_ACCOUNT_ID = "4".repeat(32);
const OWNER = "user-owner";
const OTHER = "user-other";

function account(
  id: string,
  provider: SubscriptionProviderId,
  overrides: Partial<ModelProviderAccount> = {}
): ModelProviderAccount {
  return {
    id,
    provider,
    displayName: provider,
    externalAccountId: null,
    status: "active",
    ownerUserId: OWNER,
    createdBy: OWNER,
    updatedBy: null,
    lastVerifiedAt: null,
    lastUsedAt: null,
    createdAt: 1,
    updatedAt: 1,
    archivedAt: null,
    ...overrides,
  };
}

function providerDefault(
  provider: SubscriptionProviderId,
  providerAccountId: string,
  unattendedMode: "provider_account" | "api_key" = "provider_account"
): ProviderDefault {
  return { provider, providerAccountId, unattendedMode, createdAt: 1, updatedAt: 1 };
}

function stores(
  options: {
    /** Defaults keyed by user id. */
    defaults?: Record<string, ProviderDefault[]>;
    accounts?: ModelProviderAccount[];
  } = {}
) {
  const accounts = new Map((options.accounts ?? []).map((item) => [item.id, item]));
  return {
    defaults: {
      get: vi.fn(
        async (userId: string, provider: SubscriptionProviderId) =>
          options.defaults?.[userId]?.find((item) => item.provider === provider) ?? null
      ),
    },
    accounts: { getById: vi.fn(async (id: string) => accounts.get(id) ?? null) },
    adapters: { get: vi.fn(() => ({})) },
  };
}

describe("Codex connected-account scope", () => {
  it("falls back to the API key with no selection or default, never legacy OAuth", async () => {
    const fallback = await resolveProviderAccountSelections(
      { harness: "codex", unattended: false, userId: OWNER },
      stores()
    );
    expect(fallback.find((item) => item.provider === "openai")).toEqual({
      provider: "openai",
      authMode: "api_key",
      selectionSource: "api_key_fallback",
    });
    const resolved = await resolveProviderAccountSelections(
      {
        harness: "codex",
        unattended: false,
        userId: OWNER,
        explicit: { openai: { mode: "api_key" } },
      },
      stores()
    );
    expect(resolved[0]).toEqual({
      provider: "openai",
      authMode: "api_key",
      selectionSource: "explicit",
    });
  });
  it("ignores unreachable stale provider selections without validating their accounts", async () => {
    const deps = stores();
    const resolved = await resolveProviderAccountSelections(
      {
        harness: "codex",
        unattended: false,
        userId: OWNER,
        explicit: {
          openai: { mode: "api_key" },
          anthropic: { mode: "provider_account", accountId: ANTHROPIC_ACCOUNT_ID },
          xai: { mode: "provider_account", accountId: XAI_ACCOUNT_ID },
        },
      },
      deps
    );
    expect(deps.accounts.getById).not.toHaveBeenCalled();
    expect(resolved).toEqual([
      { provider: "openai", authMode: "api_key", selectionSource: "explicit" },
      { provider: "xai", authMode: "api_key", selectionSource: "harness_fallback" },
      { provider: "anthropic", authMode: "api_key", selectionSource: "harness_fallback" },
    ]);
  });
  it("binds the user's own default and preserves its unattended API policy", async () => {
    const deps = stores({
      defaults: { [OWNER]: [providerDefault("openai", OPENAI_ACCOUNT_ID, "api_key")] },
      accounts: [account(OPENAI_ACCOUNT_ID, "openai")],
    });
    const interactive = await resolveProviderAccountSelections(
      { harness: "codex", unattended: false, userId: OWNER },
      deps
    );
    expect(interactive[0]).toEqual({
      provider: "openai",
      authMode: "provider_account",
      providerAccountId: OPENAI_ACCOUNT_ID,
      selectionSource: "user_default",
    });
    const unattended = await resolveProviderAccountSelections(
      { harness: "codex", unattended: true, userId: OWNER },
      deps
    );
    expect(unattended[0]).toEqual({
      provider: "openai",
      authMode: "api_key",
      selectionSource: "unattended_policy",
    });
  });
});

describe("personal provider account resolution", () => {
  const ownAccount = account(OPENAI_ACCOUNT_ID, "openai");
  const othersAccount = account(OTHER_OPENAI_ACCOUNT_ID, "openai", { ownerUserId: OTHER });

  it("binds an explicit selection of the caller's own account", async () => {
    const [openai] = await resolveProviderAccountSelections(
      {
        harness: "opencode",
        unattended: false,
        userId: OWNER,
        explicit: { openai: { mode: "provider_account", accountId: OPENAI_ACCOUNT_ID } },
      },
      stores({ accounts: [ownAccount] })
    );
    expect(openai).toEqual({
      provider: "openai",
      authMode: "provider_account",
      providerAccountId: OPENAI_ACCOUNT_ID,
      selectionSource: "explicit",
    });
  });

  it("refuses another member's account as missing, even for an administrator", async () => {
    const attempt = resolveProviderAccountSelections(
      {
        harness: "opencode",
        unattended: false,
        userId: OWNER,
        explicit: { openai: { mode: "provider_account", accountId: OTHER_OPENAI_ACCOUNT_ID } },
      },
      stores({ accounts: [othersAccount] })
    );
    await expect(attempt).rejects.toBeInstanceOf(ProviderAccountSelectionPolicyError);
    await expect(attempt).rejects.toMatchObject({
      status: 404,
      message: "Selected openai provider account was not found",
    });
  });

  it("binds no account for an unidentified actor", async () => {
    const attempt = resolveProviderAccountSelections(
      {
        harness: "opencode",
        unattended: true,
        userId: null,
        explicit: { openai: { mode: "provider_account", accountId: OPENAI_ACCOUNT_ID } },
      },
      stores({ accounts: [ownAccount] })
    );
    await expect(attempt).rejects.toMatchObject({ status: 404 });

    const deps = stores({
      defaults: { [OWNER]: [providerDefault("openai", OPENAI_ACCOUNT_ID)] },
      accounts: [ownAccount],
    });
    const [openai] = await resolveProviderAccountSelections(
      { harness: "opencode", unattended: true, userId: null },
      deps
    );
    expect(openai).toEqual({
      provider: "openai",
      authMode: "legacy_scoped_oauth",
      selectionSource: "legacy_fallback",
    });
    expect(deps.defaults.get).not.toHaveBeenCalled();
  });

  it("uses only the caller's own default, never another user's", async () => {
    const deps = stores({
      defaults: { [OTHER]: [providerDefault("openai", OTHER_OPENAI_ACCOUNT_ID)] },
      accounts: [othersAccount],
    });
    const [openai, , anthropic] = await resolveProviderAccountSelections(
      { harness: "opencode", unattended: false, userId: OWNER },
      deps
    );
    expect(openai).toMatchObject({ authMode: "legacy_scoped_oauth" });
    expect(anthropic).toEqual({
      provider: "anthropic",
      authMode: "api_key",
      selectionSource: "api_key_fallback",
    });
    expect(deps.defaults.get).toHaveBeenCalledWith(OWNER, "openai");
  });

  it("falls through a stored default that no longer names the caller's account", async () => {
    const [openai] = await resolveProviderAccountSelections(
      { harness: "opencode", unattended: false, userId: OWNER },
      stores({
        defaults: { [OWNER]: [providerDefault("openai", OTHER_OPENAI_ACCOUNT_ID)] },
        accounts: [othersAccount],
      })
    );
    expect(openai).toMatchObject({ authMode: "legacy_scoped_oauth" });
  });

  it("reports the caller's own default that needs reconnecting", async () => {
    await expect(
      resolveProviderAccountSelections(
        { harness: "opencode", unattended: false, userId: OWNER },
        stores({
          defaults: { [OWNER]: [providerDefault("openai", OPENAI_ACCOUNT_ID)] },
          accounts: [account(OPENAI_ACCOUNT_ID, "openai", { status: "reconnect_required" })],
        })
      )
    ).rejects.toMatchObject({ status: 409 });
  });

  it("runs an unattended session on the API key when the default needs reconnecting and unattended runs use the API key", async () => {
    const deps = stores({
      defaults: { [OWNER]: [providerDefault("openai", OPENAI_ACCOUNT_ID, "api_key")] },
      accounts: [account(OPENAI_ACCOUNT_ID, "openai", { status: "reconnect_required" })],
    });
    const [openai] = await resolveProviderAccountSelections(
      { harness: "opencode", unattended: true, userId: OWNER },
      deps
    );
    expect(openai).toEqual({
      provider: "openai",
      authMode: "api_key",
      selectionSource: "unattended_policy",
    });
    expect(deps.accounts.getById).not.toHaveBeenCalled();
  });

  it("falls back to the API key on a harness that cannot use the default, without validating it", async () => {
    // OpenCode runs Anthropic on API keys only, so a stale Claude default must not fail it.
    const deps = stores({
      defaults: { [OWNER]: [providerDefault("anthropic", ANTHROPIC_ACCOUNT_ID)] },
      accounts: [account(ANTHROPIC_ACCOUNT_ID, "anthropic", { status: "reconnect_required" })],
    });
    const [, , anthropic] = await resolveProviderAccountSelections(
      { harness: "opencode", unattended: false, userId: OWNER },
      deps
    );
    expect(anthropic).toEqual({
      provider: "anthropic",
      authMode: "api_key",
      selectionSource: "harness_fallback",
    });
    expect(deps.accounts.getById).not.toHaveBeenCalled();
  });

  it("still reports a reconnect_required default on an interactive session", async () => {
    // The unattended API-key policy does not apply to a person's own session.
    await expect(
      resolveProviderAccountSelections(
        { harness: "opencode", unattended: false, userId: OWNER },
        stores({
          defaults: { [OWNER]: [providerDefault("openai", OPENAI_ACCOUNT_ID, "api_key")] },
          accounts: [account(OPENAI_ACCOUNT_ID, "openai", { status: "reconnect_required" })],
        })
      )
    ).rejects.toMatchObject({ status: 409 });
  });

  it("resolves an automation's unpinned providers to API keys, skipping the owner's default", async () => {
    const deps = stores({
      defaults: { [OWNER]: [providerDefault("openai", OPENAI_ACCOUNT_ID)] },
      accounts: [ownAccount],
    });
    const resolved = await resolveProviderAccountSelections(
      { harness: "opencode", unattended: true, userId: OWNER, useDefaults: false },
      deps
    );
    expect(resolved).toEqual([
      { provider: "openai", authMode: "api_key", selectionSource: "automation_api_key" },
      { provider: "xai", authMode: "api_key", selectionSource: "automation_api_key" },
      { provider: "anthropic", authMode: "api_key", selectionSource: "automation_api_key" },
    ]);
    expect(deps.defaults.get).not.toHaveBeenCalled();
  });
});

describe("inherited provider auth", () => {
  const inherited = [
    {
      provider: "openai" as const,
      authMode: "provider_account" as const,
      providerAccountId: OPENAI_ACCOUNT_ID,
      selectionSource: "user_default",
    },
    { provider: "xai" as const, authMode: "api_key" as const, selectionSource: "explicit" },
    {
      provider: "anthropic" as const,
      authMode: "api_key" as const,
      selectionSource: "api_key_fallback",
    },
  ];

  it("keeps a binding the child's creator owns", async () => {
    const resolved = await reconcileInheritedProviderAuthSelections(
      inherited,
      { harness: "opencode", unattended: true, userId: OWNER },
      stores({ accounts: [account(OPENAI_ACCOUNT_ID, "openai")] })
    );
    expect(resolved[0]).toBe(inherited[0]);
    expect(resolved[1]).toBe(inherited[1]);
  });

  it("re-resolves another member's binding through the creator's own default chain", async () => {
    const theirs = account(OTHER_OPENAI_ACCOUNT_ID, "openai", { ownerUserId: OTHER });
    const resolved = await reconcileInheritedProviderAuthSelections(
      inherited,
      { harness: "opencode", unattended: true, userId: OTHER },
      stores({
        defaults: { [OTHER]: [providerDefault("openai", OTHER_OPENAI_ACCOUNT_ID)] },
        accounts: [account(OPENAI_ACCOUNT_ID, "openai"), theirs],
      })
    );
    expect(resolved[0]).toEqual({
      provider: "openai",
      authMode: "provider_account",
      providerAccountId: OTHER_OPENAI_ACCOUNT_ID,
      selectionSource: "unattended_policy",
    });
    expect(resolved[1]).toBe(inherited[1]);
  });

  it("falls back to the API key path when the creator has no default", async () => {
    const resolved = await reconcileInheritedProviderAuthSelections(
      inherited,
      { harness: "opencode", unattended: true, userId: OTHER, useDefaults: false },
      stores({ accounts: [account(OPENAI_ACCOUNT_ID, "openai")] })
    );
    expect(resolved[0]).toEqual({
      provider: "openai",
      authMode: "api_key",
      selectionSource: "automation_api_key",
    });
  });
});
