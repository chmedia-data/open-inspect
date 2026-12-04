import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanD1Tables } from "./cleanup";
import {
  applyProviderAccountScoping,
  rewindProviderAccountScoping,
} from "./provider-account-scoping-migration";

const now = 1_700_000_000_000;

async function seedUser(id: string): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO users (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)"
  )
    .bind(id, id, now, now)
    .run();
}

async function seedAccount(
  id: string,
  provider: "openai" | "xai" | "anthropic",
  createdBy: string | null,
  status: "active" | "disabled" = "active"
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO model_provider_accounts
      (id, provider, display_name, status, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(id, provider, id, status, createdBy, now, now)
    .run();
}

async function seedLegacyDefault(provider: string, accountId: string, mode = "provider_account") {
  await env.DB.prepare(
    `INSERT INTO model_provider_account_defaults
      (provider, provider_account_id, unattended_mode, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`
  )
    .bind(provider, accountId, mode, now, now)
    .run();
}

async function seedAutomation(
  id: string,
  owner: { userId: string | null; createdBy: string; teamId?: string }
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO automations
      (id, name, instructions, trigger_type, schedule_tz, model, enabled, consecutive_failures,
       created_by, user_id, owner_team_id, created_at, updated_at)
     VALUES (?, ?, 'Test', 'schedule', 'UTC', 'openai/gpt-5', 1, 0, ?, ?, ?, ?, ?)`
  )
    .bind(id, id, owner.createdBy, owner.userId, owner.teamId ?? null, now, now)
    .run();
}

async function seedPin(automationId: string, provider: string, accountId: string) {
  await env.DB.prepare(
    `INSERT INTO automation_model_provider_auth
      (automation_id, provider, auth_mode, provider_account_id, created_at, updated_at)
     VALUES (?, ?, 'provider_account', ?, ?, ?)`
  )
    .bind(automationId, provider, accountId, now, now)
    .run();
}

async function account(id: string) {
  return env.DB.prepare("SELECT owner_user_id, status FROM model_provider_accounts WHERE id = ?")
    .bind(id)
    .first<{ owner_user_id: string | null; status: string }>();
}

async function pin(automationId: string, provider = "openai") {
  return env.DB.prepare(
    `SELECT auth_mode, provider_account_id FROM automation_model_provider_auth
     WHERE automation_id = ? AND provider = ?`
  )
    .bind(automationId, provider)
    .first<{ auth_mode: string; provider_account_id: string | null }>();
}

async function tableExists(name: string): Promise<boolean> {
  const row = await env.DB.prepare(
    "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?"
  )
    .bind(name)
    .first();
  return row !== null;
}

describe("migration 0099: personal provider accounts", () => {
  beforeEach(async () => {
    await cleanD1Tables();
    await rewindProviderAccountScoping();
    await seedUser("alice");
    await seedUser("bob");
  });
  afterEach(async () => {
    if (!(await tableExists("user_model_provider_defaults"))) await applyProviderAccountScoping();
    await cleanD1Tables();
  });

  it("makes each account owned by its creator", async () => {
    await seedAccount("alice-openai", "openai", "alice");
    await seedAccount("bob-xai", "xai", "bob", "disabled");

    await applyProviderAccountScoping();

    expect(await account("alice-openai")).toEqual({ owner_user_id: "alice", status: "active" });
    expect(await account("bob-xai")).toEqual({ owner_user_id: "bob", status: "disabled" });
  });

  it("disables accounts without a creator and leaves them ownerless", async () => {
    await seedAccount("orphan", "openai", null);
    await seedLegacyDefault("openai", "orphan");

    await applyProviderAccountScoping();

    expect(await account("orphan")).toEqual({ owner_user_id: null, status: "disabled" });
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM user_model_provider_defaults").first()
    ).toEqual({ count: 0 });
    await expect(
      env.DB.prepare("UPDATE model_provider_accounts SET owner_user_id = 'alice' WHERE id = ?")
        .bind("orphan")
        .run()
    ).rejects.toThrow(/owner cannot be cleared or assigned/);
  });

  it("moves each workspace default to its account owner and drops the workspace table", async () => {
    await seedAccount("alice-openai", "openai", "alice");
    await seedAccount("bob-xai", "xai", "bob");
    await seedLegacyDefault("openai", "alice-openai", "api_key");
    await seedLegacyDefault("xai", "bob-xai");

    await applyProviderAccountScoping();

    const defaults = await env.DB.prepare(
      `SELECT user_id, provider, provider_account_id, unattended_mode
       FROM user_model_provider_defaults ORDER BY provider`
    ).all();
    expect(defaults.results).toEqual([
      {
        user_id: "alice",
        provider: "openai",
        provider_account_id: "alice-openai",
        unattended_mode: "api_key",
      },
      {
        user_id: "bob",
        provider: "xai",
        provider_account_id: "bob-xai",
        unattended_mode: "provider_account",
      },
    ]);
    expect(await tableExists("model_provider_account_defaults")).toBe(false);
  });

  it("keeps only pins that a user-owned automation's owner owns", async () => {
    await seedAccount("alice-openai", "openai", "alice");
    await seedAccount("alice-xai", "xai", "alice");
    await seedAccount("orphan", "anthropic", null);
    await env.DB.prepare(
      "INSERT INTO teams (id, slug, name, created_at, updated_at) VALUES ('team-1', 'one', 'One', 1, 1)"
    ).run();
    await env.DB.prepare(
      `INSERT INTO user_identities (id, user_id, provider, provider_user_id, created_at)
       VALUES ('identity-alice', 'alice', 'github', 'alice-gh', ?)`
    )
      .bind(now)
      .run();

    await seedAutomation("alice-own", { userId: "alice", createdBy: "alice" });
    await seedPin("alice-own", "openai", "alice-openai");
    await seedPin("alice-own", "anthropic", "orphan");
    await seedAutomation("alice-legacy", { userId: null, createdBy: "alice-gh" });
    await seedPin("alice-legacy", "xai", "alice-xai");
    await seedAutomation("bob-uses-alice", { userId: "bob", createdBy: "bob" });
    await seedPin("bob-uses-alice", "openai", "alice-openai");
    await seedAutomation("team-owned", { userId: "alice", createdBy: "alice", teamId: "team-1" });
    await seedPin("team-owned", "openai", "alice-openai");

    await applyProviderAccountScoping();

    expect(await pin("alice-own")).toEqual({
      auth_mode: "provider_account",
      provider_account_id: "alice-openai",
    });
    expect(await pin("alice-own", "anthropic")).toEqual({
      auth_mode: "api_key",
      provider_account_id: null,
    });
    expect(await pin("alice-legacy", "xai")).toEqual({
      auth_mode: "provider_account",
      provider_account_id: "alice-xai",
    });
    expect(await pin("bob-uses-alice")).toEqual({
      auth_mode: "api_key",
      provider_account_id: null,
    });
    expect(await pin("team-owned")).toEqual({ auth_mode: "api_key", provider_account_id: null });
  });

  it("lets custom roles that could see provider accounts connect their own", async () => {
    await env.DB.prepare(
      `INSERT INTO roles (id, name, normalized_name, description, is_system)
       VALUES ('role-viewer', 'Viewer', 'viewer-custom', '', 0)`
    ).run();
    await env.DB.prepare(
      "INSERT INTO role_permissions (role_id, permission_id) VALUES ('role-viewer', 'provider_accounts.read')"
    ).run();

    await applyProviderAccountScoping();

    const grants = await env.DB.prepare(
      "SELECT permission_id FROM role_permissions WHERE role_id = 'role-viewer' ORDER BY permission_id"
    ).all();
    expect(grants.results).toEqual([
      { permission_id: "provider_accounts.manage_own" },
      { permission_id: "provider_accounts.read" },
    ]);
  });

  it("leaves a custom role that already holds manage_own unchanged", async () => {
    await env.DB.prepare(
      `INSERT INTO roles (id, name, normalized_name, description, is_system)
       VALUES ('role-editor', 'Editor', 'editor-custom', '', 0)`
    ).run();
    await env.DB.batch(
      ["provider_accounts.read", "provider_accounts.manage_own"].map((permission) =>
        env.DB.prepare(
          "INSERT INTO role_permissions (role_id, permission_id) VALUES ('role-editor', ?)"
        ).bind(permission)
      )
    );

    await applyProviderAccountScoping();

    const grants = await env.DB.prepare(
      "SELECT permission_id FROM role_permissions WHERE role_id = 'role-editor' ORDER BY permission_id"
    ).all();
    expect(grants.results).toEqual([
      { permission_id: "provider_accounts.manage_own" },
      { permission_id: "provider_accounts.read" },
    ]);
  });
});

describe("personal provider account constraints after 0099", () => {
  beforeEach(async () => {
    await cleanD1Tables();
    await seedUser("alice");
    await seedUser("bob");
    for (const [id, owner] of [
      ["alice-openai", "alice"],
      ["bob-openai", "bob"],
    ] as const) {
      await env.DB.prepare(
        `INSERT INTO model_provider_accounts
          (id, provider, display_name, status, owner_user_id, created_by, created_at, updated_at)
         VALUES (?, 'openai', ?, 'active', ?, ?, ?, ?)`
      )
        .bind(id, id, owner, owner, now, now)
        .run();
    }
  });
  afterEach(cleanD1Tables);

  it("refuses a default that names another user's account", async () => {
    await expect(
      env.DB.prepare(
        `INSERT INTO user_model_provider_defaults
          (user_id, provider, provider_account_id, created_at, updated_at)
         VALUES ('alice', 'openai', 'bob-openai', 1, 1)`
      ).run()
    ).rejects.toThrow(/user's own account/);
  });

  it("removes a user's default once the account is disabled", async () => {
    await env.DB.prepare(
      `INSERT INTO user_model_provider_defaults
        (user_id, provider, provider_account_id, created_at, updated_at)
       VALUES ('alice', 'openai', 'alice-openai', 1, 1)`
    ).run();

    await env.DB.prepare(
      "UPDATE model_provider_accounts SET status = 'disabled' WHERE id = 'alice-openai'"
    ).run();

    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM user_model_provider_defaults").first()
    ).toEqual({ count: 0 });
  });

  it("refuses to clear an owner but lets a member merge move it", async () => {
    await expect(
      env.DB.prepare(
        "UPDATE model_provider_accounts SET owner_user_id = NULL WHERE id = 'alice-openai'"
      ).run()
    ).rejects.toThrow(/owner cannot be cleared or assigned/);

    await env.DB.prepare(
      "UPDATE model_provider_accounts SET owner_user_id = 'bob' WHERE id = 'alice-openai'"
    ).run();
    expect(await account("alice-openai")).toEqual({ owner_user_id: "bob", status: "active" });
  });
});
