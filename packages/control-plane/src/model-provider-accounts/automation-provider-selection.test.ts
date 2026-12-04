import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SqlDatabase } from "../db/sql-database";

const mocks = vi.hoisted(() => ({
  getById: vi.fn(),
  pins: vi.fn(),
  defaultsGet: vi.fn(),
}));

vi.mock("../db/model-provider-accounts", () => ({
  ModelProviderAccountStore: vi.fn().mockImplementation(function () {
    return { getById: mocks.getById };
  }),
}));
vi.mock("../db/provider-account-defaults", () => ({
  ProviderDefaultStore: vi.fn().mockImplementation(function () {
    return { get: mocks.defaultsGet };
  }),
}));
vi.mock("../db/automation-model-provider-auth", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  AutomationModelProviderAuthStore: vi.fn().mockImplementation(function () {
    return { list: mocks.pins };
  }),
}));
vi.mock("../auth/model-provider-account-default-adapters", () => ({
  modelProviderAccountAdapterRegistry: { get: () => ({}) },
}));

import {
  AutomationProviderSelectionError,
  parseAndValidateAutomationProviderSelections,
} from "./automation-provider-selection";
import { resolveAutomationProviderAuth } from "../scheduler/launch-admission";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const db = {} as SqlDatabase;
const pin = { openai: { mode: "provider_account" as const, accountId: ACCOUNT_ID } };

function ownedBy(ownerUserId: string | null) {
  return {
    id: ACCOUNT_ID,
    provider: "openai",
    status: "active",
    ownerUserId,
    archivedAt: null,
  };
}

beforeEach(() => {
  mocks.getById.mockReset();
  mocks.pins.mockReset();
  mocks.defaultsGet.mockReset();
});

describe("automation provider pins on save", () => {
  it("accepts the owner's own account on a user-owned automation", async () => {
    mocks.getById.mockResolvedValue(ownedBy("user-1"));
    await expect(
      parseAndValidateAutomationProviderSelections(db, pin, {
        userId: "user-1",
        ownerTeamId: null,
      })
    ).resolves.toEqual(pin);
  });

  it("rejects another member's account as missing", async () => {
    mocks.getById.mockResolvedValue(ownedBy("user-2"));
    await expect(
      parseAndValidateAutomationProviderSelections(db, pin, {
        userId: "user-1",
        ownerTeamId: null,
      })
    ).rejects.toMatchObject({ status: 404 });
  });

  it("keeps team-owned automations on API keys", async () => {
    mocks.getById.mockResolvedValue(ownedBy("user-1"));
    const attempt = parseAndValidateAutomationProviderSelections(db, pin, {
      userId: "user-1",
      ownerTeamId: "team-1",
    });
    await expect(attempt).rejects.toBeInstanceOf(AutomationProviderSelectionError);
    await expect(attempt).rejects.toThrow("Team-owned automations run on API keys only");
    await expect(
      parseAndValidateAutomationProviderSelections(
        db,
        { openai: { mode: "api_key" } },
        { userId: "user-1", ownerTeamId: "team-1" }
      )
    ).resolves.toEqual({ openai: { mode: "api_key" } });
  });
});

describe("automation provider routing at launch", () => {
  const automation = { id: "auto-1", user_id: "user-1", owner_team_id: null };

  it("binds a pin the owner still owns and runs unpinned providers on API keys", async () => {
    mocks.pins.mockResolvedValue([
      { provider: "openai", auth_mode: "provider_account", provider_account_id: ACCOUNT_ID },
    ]);
    mocks.getById.mockResolvedValue(ownedBy("user-1"));

    const resolved = await resolveAutomationProviderAuth(db, automation, "opencode");

    expect(resolved).toEqual([
      {
        provider: "openai",
        authMode: "provider_account",
        providerAccountId: ACCOUNT_ID,
        selectionSource: "automation_pin",
      },
      { provider: "xai", authMode: "api_key", selectionSource: "automation_api_key" },
      { provider: "anthropic", authMode: "api_key", selectionSource: "automation_api_key" },
    ]);
    expect(mocks.defaultsGet).not.toHaveBeenCalled();
  });

  it("binds the pin for a firing that runs as the owner", async () => {
    mocks.pins.mockResolvedValue([
      { provider: "openai", auth_mode: "provider_account", provider_account_id: ACCOUNT_ID },
    ]);
    mocks.getById.mockResolvedValue(ownedBy("user-1"));

    await expect(
      resolveAutomationProviderAuth(db, automation, "opencode", "user-1")
    ).resolves.toContainEqual({
      provider: "openai",
      authMode: "provider_account",
      providerAccountId: ACCOUNT_ID,
      selectionSource: "automation_pin",
    });
  });

  it("runs a firing by anyone but the owner on API keys, never on the owner's seat", async () => {
    mocks.pins.mockResolvedValue([
      { provider: "openai", auth_mode: "provider_account", provider_account_id: ACCOUNT_ID },
    ]);
    mocks.getById.mockResolvedValue(ownedBy("user-1"));

    const resolved = await resolveAutomationProviderAuth(db, automation, "opencode", "admin-1");

    expect(resolved).toEqual([
      { provider: "openai", authMode: "api_key", selectionSource: "automation_api_key" },
      { provider: "xai", authMode: "api_key", selectionSource: "automation_api_key" },
      { provider: "anthropic", authMode: "api_key", selectionSource: "automation_api_key" },
    ]);
    expect(mocks.pins).not.toHaveBeenCalled();
  });

  it("fails the launch clearly once the owner no longer owns the pinned account", async () => {
    mocks.pins.mockResolvedValue([
      { provider: "openai", auth_mode: "provider_account", provider_account_id: ACCOUNT_ID },
    ]);
    mocks.getById.mockResolvedValue(ownedBy("user-2"));

    await expect(resolveAutomationProviderAuth(db, automation, "opencode")).rejects.toThrow(
      "The automation's pinned provider account no longer belongs to its owner"
    );
  });

  it("fails a team-owned automation that still carries a pin", async () => {
    mocks.pins.mockResolvedValue([
      { provider: "openai", auth_mode: "provider_account", provider_account_id: ACCOUNT_ID },
    ]);
    mocks.getById.mockResolvedValue(ownedBy("user-1"));

    await expect(
      resolveAutomationProviderAuth(db, { ...automation, owner_team_id: "team-1" }, "opencode")
    ).rejects.toThrow("Team-owned automations run on API keys only");
  });
});
