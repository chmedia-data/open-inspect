import type { PermissionId } from "@open-inspect/shared/rbac";
import { describe, expect, it, vi } from "vitest";
import type { ModelProviderAccount } from "../db/model-provider-accounts";
import {
  canAdministerProviderAccount,
  canOperateOwnProviderAccount,
  canSeeProviderAccount,
  canUseProviderAccount,
  toProviderAccountListItem,
} from "./account-access";
import { ProviderAccountSelectionPolicy } from "./selection-policy";

const ACCOUNT_ID = "a".repeat(32);

function account(overrides: Partial<ModelProviderAccount> = {}): ModelProviderAccount {
  return {
    id: ACCOUNT_ID,
    provider: "openai",
    displayName: "ChatGPT",
    externalAccountId: null,
    status: "active",
    ownerUserId: "owner",
    createdBy: "owner",
    updatedBy: null,
    lastVerifiedAt: null,
    lastUsedAt: null,
    createdAt: 1,
    updatedAt: 1,
    archivedAt: null,
    ...overrides,
  };
}

function policy(stored: ModelProviderAccount | null) {
  return new ProviderAccountSelectionPolicy(
    { getById: vi.fn(async () => stored) },
    { get: vi.fn(() => ({})) }
  );
}

const MEMBER: readonly PermissionId[] = ["provider_accounts.read", "provider_accounts.manage_own"];
const ADMIN: readonly PermissionId[] = [...MEMBER, "provider_accounts.manage"];

describe("ProviderAccountSelectionPolicy", () => {
  it("accepts the caller's own active account", async () => {
    await expect(
      policy(account()).validateSelection("openai", ACCOUNT_ID, "owner")
    ).resolves.toEqual(account());
  });

  it("answers another member's account exactly like a missing one", async () => {
    const theirs = policy(account()).validateSelection("openai", ACCOUNT_ID, "admin");
    const missing = policy(null).validateSelection("openai", ACCOUNT_ID, "admin");
    await expect(theirs).rejects.toMatchObject({
      status: 404,
      message: "Selected openai provider account was not found",
    });
    await expect(missing).rejects.toMatchObject({
      status: 404,
      message: "Selected openai provider account was not found",
    });
  });

  it("never lets an ownerless legacy account or an unidentified actor bind", async () => {
    await expect(
      policy(account({ ownerUserId: null })).validateSelection("openai", ACCOUNT_ID, "owner")
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      policy(account()).validateSelection("openai", ACCOUNT_ID, null)
    ).rejects.toMatchObject({ status: 404 });
  });

  it("rejects the caller's own unavailable account as a conflict", async () => {
    await expect(
      policy(account({ status: "disabled" })).validateSelection("openai", ACCOUNT_ID, "owner")
    ).rejects.toMatchObject({ status: 409 });
  });

  it("skips a default that is not the caller's own", async () => {
    await expect(policy(account()).validateDefault("openai", ACCOUNT_ID, "other")).resolves.toBe(
      null
    );
    await expect(policy(account()).validateDefault("openai", ACCOUNT_ID, "owner")).resolves.toEqual(
      account()
    );
  });
});

describe("provider account access", () => {
  it("lets only the owner use an account, administrators included", () => {
    expect(canUseProviderAccount("owner", account())).toBe(true);
    expect(canUseProviderAccount("admin", account())).toBe(false);
    expect(canUseProviderAccount(null, account({ ownerUserId: null }))).toBe(false);
  });

  it("shows every account to administrators but only their own to members", () => {
    expect(canSeeProviderAccount({ userId: "member", permissions: MEMBER }, account())).toBe(false);
    expect(canSeeProviderAccount({ userId: "owner", permissions: MEMBER }, account())).toBe(true);
    expect(canSeeProviderAccount({ userId: "admin", permissions: ADMIN }, account())).toBe(true);
  });

  it("lets administrators disable and archive any account but operate only their own", () => {
    const admin = { userId: "admin", permissions: ADMIN };
    expect(canAdministerProviderAccount(admin, account())).toBe(true);
    expect(canOperateOwnProviderAccount(admin, account())).toBe(false);
    const owner = { userId: "owner", permissions: MEMBER };
    expect(canAdministerProviderAccount(owner, account())).toBe(true);
    expect(canOperateOwnProviderAccount(owner, account())).toBe(true);
    const ownerWithoutGrant = { userId: "owner", permissions: ["provider_accounts.read"] as const };
    expect(canOperateOwnProviderAccount(ownerWithoutGrant, account())).toBe(false);
  });

  it("flags listed accounts the administrator cannot use", () => {
    expect(toProviderAccountListItem({ userId: "admin", permissions: ADMIN }, account())).toEqual({
      ...account(),
      usable: false,
      manageable: true,
    });
    expect(toProviderAccountListItem({ userId: "owner", permissions: MEMBER }, account())).toEqual({
      ...account(),
      usable: true,
      manageable: true,
    });
  });
});
