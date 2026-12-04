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

async function seedSession(
  id: string,
  userId: string | null,
  parentSessionId: string | null = null,
  teamRun?: { teamId: string; automationId: string }
): Promise<void> {
  // The insert trigger seeds legacy auth rows for every provider: OpenAI and xAI on scoped
  // OAuth, Anthropic on its API key.
  await env.DB.prepare(
    `INSERT INTO sessions
      (id, model, status, created_at, updated_at, user_id, parent_session_id, owner_team_id,
       automation_id, visibility)
     VALUES (?, 'openai/gpt-5', 'active', ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      id,
      now,
      now,
      userId,
      parentSessionId,
      teamRun?.teamId ?? null,
      teamRun?.automationId ?? null,
      teamRun ? "team" : "workspace"
    )
    .run();
}

async function bindSession(sessionId: string, provider: string, accountId: string) {
  await env.DB.prepare(
    `UPDATE session_model_provider_auth
     SET auth_mode = 'provider_account', provider_account_id = ?, selection_source = 'explicit'
     WHERE session_id = ? AND provider = ?`
  )
    .bind(accountId, sessionId, provider)
    .run();
}

async function sessionRows() {
  const rows = await env.DB.prepare(
    "SELECT id, parent_session_id, root_session_id FROM sessions ORDER BY id"
  ).all();
  return rows.results;
}

async function countRows(table: string, column: string, value: string): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${column} = ?`)
    .bind(value)
    .first<{ count: number }>();
  return row?.count ?? 0;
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

  it("deletes sessions that ran on an account their creator does not own", async () => {
    await seedAccount("alice-openai", "openai", "alice");
    await seedAccount("orphan", "anthropic", null);
    await seedSession("alice-own", "alice");
    await bindSession("alice-own", "openai", "alice-openai");
    await seedSession("bob-on-alice", "bob");
    await bindSession("bob-on-alice", "openai", "alice-openai");
    await seedSession("bob-api-key", "bob");
    await seedSession("creatorless-on-alice", null);
    await bindSession("creatorless-on-alice", "openai", "alice-openai");
    await seedSession("alice-on-orphan", "alice");
    await bindSession("alice-on-orphan", "anthropic", "orphan");
    await seedSession("alice-child", "alice", "bob-on-alice");
    // Rows that reference the deleted session, by cascade or by SET NULL.
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO session_repositories
          (session_id, position, repo_owner, repo_name, repo_id, base_branch)
         VALUES ('bob-on-alice', 0, 'acme', 'web', 1, 'main')`
      ),
      env.DB.prepare(
        `INSERT INTO session_collaborators (session_id, user_id, added_by, created_at)
         VALUES ('bob-on-alice', 'alice', 'bob', 1)`
      ),
      env.DB.prepare(
        `INSERT INTO child_admission_leases
          (lease_token, parent_session_id, child_session_id, expires_at)
         VALUES ('lease-1', 'bob-on-alice', 'pending-child', 1)`
      ),
      env.DB.prepare(
        `INSERT INTO pr_autofix_feedback
          (feedback_key, provider_object_kind, provider_object_id, delivery_id,
           repository_external_id, repo_owner, repo_name, pr_number, session_id, decision,
           first_received_at, last_received_at)
         VALUES ('feedback-1', 'review', '1', 'delivery-1', '1', 'acme', 'web', 1,
           'bob-on-alice', 'queued', 1, 1)`
      ),
    ]);

    await applyProviderAccountScoping();

    // Kept: the owner's own session, a session on API keys, and the child of a deleted session,
    // which is detached and becomes its own root.
    expect(await sessionRows()).toEqual([
      { id: "alice-child", parent_session_id: null, root_session_id: "alice-child" },
      { id: "alice-own", parent_session_id: null, root_session_id: "alice-own" },
      { id: "bob-api-key", parent_session_id: null, root_session_id: "bob-api-key" },
    ]);
    for (const [table, column] of [
      ["session_model_provider_auth", "session_id"],
      ["session_repositories", "session_id"],
      ["session_collaborators", "session_id"],
      ["child_admission_leases", "parent_session_id"],
    ] as const) {
      expect(await countRows(table, column, "bob-on-alice")).toBe(0);
    }
    expect(
      await env.DB.prepare(
        "SELECT session_id FROM pr_autofix_feedback WHERE feedback_key = 'feedback-1'"
      ).first()
    ).toEqual({ session_id: null });
    expect(await countRows("session_model_provider_auth", "session_id", "alice-own")).toBe(3);
  });

  it("deletes a team-owned automation's runs bound to any account, its creator's own too", async () => {
    await env.DB.prepare(
      "INSERT INTO teams (id, name, slug, created_at, updated_at) VALUES ('team-a', 'Team A', 'team-a', ?, ?)"
    )
      .bind(now, now)
      .run();
    await seedAutomation("team-auto", { userId: "alice", createdBy: "1", teamId: "team-a" });
    await seedAccount("alice-openai", "openai", "alice");
    const teamRun = { teamId: "team-a", automationId: "team-auto" };
    await seedSession("team-run-on-alice", "alice", null, teamRun);
    await bindSession("team-run-on-alice", "openai", "alice-openai");
    await seedSession("team-run-api-key", "alice", null, teamRun);
    await seedSession("team-run-child", "alice", "team-run-on-alice", teamRun);
    await seedSession("alice-own", "alice");
    await bindSession("alice-own", "openai", "alice-openai");

    await applyProviderAccountScoping();

    // Kept: the team's run on API keys, the detached child, and the creator's own session.
    expect(await sessionRows()).toEqual([
      { id: "alice-own", parent_session_id: null, root_session_id: "alice-own" },
      { id: "team-run-api-key", parent_session_id: null, root_session_id: "team-run-api-key" },
      { id: "team-run-child", parent_session_id: null, root_session_id: "team-run-child" },
    ]);
    expect(await countRows("session_model_provider_auth", "session_id", "team-run-on-alice")).toBe(
      0
    );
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

  it("lets custom roles that manage every provider account connect their own", async () => {
    await env.DB.prepare(
      `INSERT INTO roles (id, name, normalized_name, description, is_system)
       VALUES ('role-provider-admin', 'Provider admin', 'provider-admin-custom', '', 0)`
    ).run();
    await env.DB.prepare(
      `INSERT INTO role_permissions (role_id, permission_id)
       VALUES ('role-provider-admin', 'provider_accounts.manage')`
    ).run();

    await applyProviderAccountScoping();

    const grants = await env.DB.prepare(
      `SELECT permission_id FROM role_permissions WHERE role_id = 'role-provider-admin'
       ORDER BY permission_id`
    ).all();
    expect(grants.results).toEqual([
      { permission_id: "provider_accounts.manage" },
      { permission_id: "provider_accounts.manage_own" },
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
