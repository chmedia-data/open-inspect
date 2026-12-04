import { env } from "cloudflare:test";
import { PROVIDER_ACCOUNT_OWNER_ID, seedProviderAccountOwner, sqlDatabase } from "./helpers";
import { beforeEach, describe, expect, it } from "vitest";
import { generateEncryptionKey } from "../../src/auth/crypto";
import { ModelProviderAccountStore } from "../../src/db/model-provider-accounts";
import { ProviderCredentialStore } from "../../src/db/provider-account-credentials";
import { ProviderDefaultStore } from "../../src/db/provider-account-defaults";
import { AutomationModelProviderAuthStore } from "../../src/db/automation-model-provider-auth";
import { D1ModelProviderAccountAtomicWriter } from "../../src/db/model-provider-account-atomic-writer";
import { cleanD1Tables } from "./cleanup";

const now = 1_700_000_000_000;
const OWNER = PROVIDER_ACCOUNT_OWNER_ID;

async function seedSession(id: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO sessions
       (id, title, repo_owner, repo_name, model, status, spawn_source, spawn_depth,
        created_at, updated_at)
     VALUES (?, 'Provider test', NULL, NULL, 'openai/gpt-5', 'created', 'user', 0, ?, ?)`
  )
    .bind(id, now, now)
    .run();
}

async function seedAutomation(id: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO automations
       (id, name, instructions, trigger_type, schedule_tz, model, enabled,
        consecutive_failures, created_by, created_at, updated_at)
     VALUES (?, 'Provider test', 'Test', 'schedule', 'UTC', 'openai/gpt-5', 1, 0,
             'test-user', ?, ?)`
  )
    .bind(id, now, now)
    .run();
}

describe("provider account migration and stores", () => {
  beforeEach(async () => {
    await cleanD1Tables();
    await seedProviderAccountOwner();
  });

  it("creates the provider-account tables with per-user defaults", async () => {
    const result = await env.DB.prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND name IN (
         'model_provider_accounts',
         'model_provider_account_credentials',
         'model_provider_account_defaults',
         'user_model_provider_defaults',
         'session_model_provider_auth',
         'automation_model_provider_auth'
       ) ORDER BY name`
    ).all<{ name: string }>();

    expect(result.results.map((row) => row.name)).toEqual([
      "automation_model_provider_auth",
      "model_provider_account_credentials",
      "model_provider_accounts",
      "session_model_provider_auth",
      "user_model_provider_defaults",
    ]);
    const triggers = await env.DB.prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'trigger' AND name IN (
         'model_provider_accounts_protect_default',
         'model_provider_accounts_owner_is_immutable',
         'model_provider_accounts_prune_defaults_on_retire',
         'user_model_provider_defaults_owner_insert',
         'user_model_provider_defaults_owner_update'
       ) ORDER BY name`
    ).all<{ name: string }>();
    expect(triggers.results.map((row) => row.name)).toEqual([
      "model_provider_accounts_owner_is_immutable",
      "model_provider_accounts_prune_defaults_on_retire",
      "user_model_provider_defaults_owner_insert",
      "user_model_provider_defaults_owner_update",
    ]);
    const accountColumns = await env.DB.prepare("PRAGMA table_info(model_provider_accounts)").all<{
      name: string;
    }>();
    const accountColumnNames = accountColumns.results.map((column) => column.name);
    expect(accountColumnNames).toContain("owner_user_id");
    expect(accountColumnNames).not.toContain("external_account_kind");
    expect(accountColumnNames).not.toContain("provider_metadata");
    const sessionAuthColumns = await env.DB.prepare(
      "PRAGMA table_info(session_model_provider_auth)"
    ).all<{ name: string }>();
    const sessionAuthColumnNames = sessionAuthColumns.results.map((column) => column.name);
    expect(sessionAuthColumnNames).not.toContain("routing_source_type");
    expect(sessionAuthColumnNames).not.toContain("routing_source_id");
    expect(sessionAuthColumnNames).not.toContain("routing_source_revision");
  });

  it("round-trips accounts and encrypted credentials without exposing plaintext", async () => {
    const accounts = new ModelProviderAccountStore(env.DB);
    const credentials = new ProviderCredentialStore(env.DB, generateEncryptionKey());
    await accounts.create({
      id: "account-1",
      provider: "openai",
      displayName: "Team ChatGPT",
      externalAccountId: "acct-1",
      ownerUserId: OWNER,
      now,
    });
    await credentials.create({
      providerAccountId: "account-1",
      provider: "openai",
      credentialSchemaVersion: 1,
      payload: { refreshToken: "refresh-secret", accessToken: "access-secret" },
      accessTokenExpiresAt: now + 60_000,
      now,
    });

    expect(await accounts.getById("account-1")).toEqual(
      expect.objectContaining({
        id: "account-1",
        provider: "openai",
        displayName: "Team ChatGPT",
        ownerUserId: OWNER,
        status: "active",
      })
    );
    expect(await credentials.readCredentialState("account-1", "openai")).toEqual(
      expect.objectContaining({
        credentialSchemaVersion: 1,
        credentialVersion: 1,
        exchangeGeneration: 0,
        exchangeState: "idle",
        payload: { refreshToken: "refresh-secret", accessToken: "access-secret" },
      })
    );
    const raw = await env.DB.prepare(
      "SELECT encrypted_payload FROM model_provider_account_credentials WHERE provider_account_id = ?"
    )
      .bind("account-1")
      .first<{ encrypted_payload: string }>();
    expect(raw?.encrypted_payload).toMatch(/^v1\./);
    expect(raw?.encrypted_payload).not.toContain("refresh-secret");
  });

  it("rolls back account creation when the initial credential insert fails", async () => {
    const writer = new D1ModelProviderAccountAtomicWriter(env.DB, generateEncryptionKey());
    await env.DB.prepare(
      `INSERT INTO users (id, display_name, email, created_at, updated_at)
       VALUES ('user-1', 'Test User', 'user@example.com', ?, ?)`
    )
      .bind(now, now)
      .run();
    await env.DB.prepare(
      `CREATE TRIGGER fail_initial_provider_credential
       BEFORE INSERT ON model_provider_account_credentials
       BEGIN
         SELECT RAISE(ABORT, 'forced credential failure');
       END`
    ).run();

    try {
      await expect(
        writer.createAccountWithCredential({
          id: "atomic-create",
          provider: "openai",
          displayName: "Atomic",
          externalAccountId: "acct-atomic",
          ownerUserId: "user-1",
          actorId: "user-1",
          now,
          credential: {
            credentialSchemaVersion: 1,
            payload: { refreshToken: "encrypted-before-batch" },
          },
        })
      ).rejects.toThrow(/forced credential failure/);
    } finally {
      await env.DB.prepare("DROP TRIGGER fail_initial_provider_credential").run();
    }

    await expect(
      new ModelProviderAccountStore(env.DB).getById("atomic-create")
    ).resolves.toBeNull();
    await expect(new ProviderDefaultStore(env.DB).list("user-1")).resolves.toEqual([]);
  });

  it("makes only an owner's first active account for a provider their default", async () => {
    const writer = new D1ModelProviderAccountAtomicWriter(env.DB, generateEncryptionKey());
    await env.DB.prepare(
      `INSERT INTO users (id, display_name, email, created_at, updated_at)
       VALUES ('user-1', 'Test User', 'user@example.com', ?, ?)`
    )
      .bind(now, now)
      .run();
    await seedProviderAccountOwner("user-2");

    const first = await writer.createAccountWithCredential({
      id: "first-account",
      provider: "xai",
      displayName: "First",
      externalAccountId: "first-external",
      ownerUserId: "user-1",
      actorId: "user-1",
      now,
      credential: { credentialSchemaVersion: 1, payload: { refreshToken: "first" } },
    });
    const second = await writer.createAccountWithCredential({
      id: "second-account",
      provider: "xai",
      displayName: "Second",
      externalAccountId: "second-external",
      ownerUserId: "user-1",
      actorId: "user-1",
      now: now + 1,
      credential: { credentialSchemaVersion: 1, payload: { refreshToken: "second" } },
    });
    const otherOwners = await writer.createAccountWithCredential({
      id: "other-owner-account",
      provider: "xai",
      displayName: "Other owner",
      externalAccountId: "other-owner-external",
      ownerUserId: "user-2",
      actorId: "user-2",
      now: now + 2,
      credential: { credentialSchemaVersion: 1, payload: { refreshToken: "other" } },
    });

    expect(first).toMatchObject({ id: "first-account", ownerUserId: "user-1" });
    expect(second).toMatchObject({ id: "second-account", ownerUserId: "user-1" });
    expect(otherOwners).toMatchObject({ id: "other-owner-account", ownerUserId: "user-2" });
    const defaults = new ProviderDefaultStore(env.DB);
    await expect(defaults.list("user-1")).resolves.toEqual([
      expect.objectContaining({
        provider: "xai",
        providerAccountId: "first-account",
        unattendedMode: "provider_account",
      }),
    ]);
    await expect(defaults.list("user-2")).resolves.toEqual([
      expect.objectContaining({
        provider: "xai",
        providerAccountId: "other-owner-account",
        unattendedMode: "provider_account",
      }),
    ]);
  });

  it("creates one default when first accounts are connected concurrently", async () => {
    const writer = new D1ModelProviderAccountAtomicWriter(env.DB, generateEncryptionKey());
    await env.DB.prepare(
      `INSERT INTO users (id, display_name, email, created_at, updated_at)
       VALUES ('user-1', 'Test User', 'user@example.com', ?, ?)`
    )
      .bind(now, now)
      .run();

    const created = await Promise.all(
      ["concurrent-one", "concurrent-two"].map((id) =>
        writer.createAccountWithCredential({
          id,
          provider: "xai",
          displayName: id,
          externalAccountId: `${id}-external`,
          ownerUserId: "user-1",
          actorId: "user-1",
          now,
          credential: { credentialSchemaVersion: 1, payload: { refreshToken: id } },
        })
      )
    );

    const defaults = await new ProviderDefaultStore(env.DB).list("user-1");
    expect(defaults).toHaveLength(1);
    expect(created.map((account) => account.id)).toContain(defaults[0]?.providerAccountId);
  });

  it("atomically completes verification account state and fenced credentials", async () => {
    const key = generateEncryptionKey();
    const accounts = new ModelProviderAccountStore(env.DB);
    const credentials = new ProviderCredentialStore(env.DB, key);
    const writer = new D1ModelProviderAccountAtomicWriter(env.DB, key);
    await accounts.create({
      id: "atomic-verify",
      provider: "openai",
      displayName: "Atomic verify",
      externalAccountId: "acct-verify",
      ownerUserId: OWNER,
      status: "reconnect_required",
      now,
    });
    await credentials.create({
      providerAccountId: "atomic-verify",
      provider: "openai",
      credentialSchemaVersion: 1,
      payload: { refreshToken: "old-secret" },
      now,
    });
    const claim = await credentials.tryBeginExchange(
      "atomic-verify",
      1,
      "verify-owner",
      "reconnect_required",
      now + 1
    );
    expect(claim).toEqual({ acquired: true, generation: 1 });

    await env.DB.prepare(
      `CREATE TRIGGER fail_verified_account_update
       BEFORE UPDATE OF status ON model_provider_accounts
       WHEN NEW.id = 'atomic-verify'
       BEGIN
         SELECT RAISE(ABORT, 'forced account verification failure');
       END`
    ).run();
    try {
      await expect(
        writer.completeVerificationCredentialAndAccount({
          providerAccountId: "atomic-verify",
          provider: "openai",
          credentialSchemaVersion: 1,
          expectedCredentialVersion: 1,
          expectedAccountStatus: "reconnect_required",
          exchangeGeneration: 1,
          exchangeOwner: "verify-owner",
          payload: { refreshToken: "new-secret" },
          externalAccountId: "acct-verify",
          status: "active",
          actorId: "user-1",
          lastVerifiedAt: now + 2,
          now: now + 2,
        })
      ).rejects.toThrow(/forced account verification failure/);
    } finally {
      await env.DB.prepare("DROP TRIGGER fail_verified_account_update").run();
    }

    await expect(credentials.readCredentialState("atomic-verify", "openai")).resolves.toMatchObject(
      {
        credentialVersion: 1,
        exchangeState: "in_flight",
        payload: { refreshToken: "old-secret" },
      }
    );
    await expect(accounts.getById("atomic-verify")).resolves.toMatchObject({
      status: "reconnect_required",
      lastVerifiedAt: null,
    });
  });

  it("atomically reconnects credentials, identity, and status", async () => {
    const key = generateEncryptionKey();
    const accounts = new ModelProviderAccountStore(env.DB);
    const credentials = new ProviderCredentialStore(env.DB, key);
    const writer = new D1ModelProviderAccountAtomicWriter(env.DB, key);
    await accounts.create({
      id: "atomic-reconnect",
      provider: "openai",
      displayName: "Atomic reconnect",
      externalAccountId: "acct-reconnect",
      ownerUserId: OWNER,
      status: "reconnect_required",
      now,
    });
    await credentials.create({
      providerAccountId: "atomic-reconnect",
      provider: "openai",
      credentialSchemaVersion: 1,
      payload: { refreshToken: "old-secret" },
      now,
    });
    await env.DB.prepare(
      `CREATE TRIGGER fail_reconnected_account_update
       BEFORE UPDATE OF status ON model_provider_accounts
       WHEN NEW.id = 'atomic-reconnect'
       BEGIN
         SELECT RAISE(ABORT, 'forced account reconnect failure');
       END`
    ).run();
    try {
      await expect(
        writer.reconnectCredentialAndAccount({
          providerAccountId: "atomic-reconnect",
          provider: "openai",
          credentialSchemaVersion: 1,
          expectedCredentialVersion: 1,
          payload: { refreshToken: "new-secret" },
          externalAccountId: "acct-reconnect",
          status: "active",
          actorId: "user-1",
          lastVerifiedAt: now + 1,
          now: now + 1,
        })
      ).rejects.toThrow(/forced account reconnect failure/);
    } finally {
      await env.DB.prepare("DROP TRIGGER fail_reconnected_account_update").run();
    }

    await expect(
      credentials.readCredentialState("atomic-reconnect", "openai")
    ).resolves.toMatchObject({
      credentialVersion: 1,
      payload: { refreshToken: "old-secret" },
    });
    await expect(accounts.getById("atomic-reconnect")).resolves.toMatchObject({
      status: "reconnect_required",
      lastVerifiedAt: null,
    });
  });

  it("enforces external identity uniqueness, provider matching, and auth-mode shape", async () => {
    const accounts = new ModelProviderAccountStore(env.DB);
    await expect(
      accounts.create({
        id: "unsupported",
        provider: "other" as never,
        displayName: "Unsupported",
        ownerUserId: OWNER,
        now,
      })
    ).rejects.toThrow(/Unsupported model provider/);
    await accounts.create({
      id: "openai-1",
      provider: "openai",
      displayName: "OpenAI",
      externalAccountId: "external-1",
      ownerUserId: OWNER,
      now,
    });
    await expect(
      accounts.create({
        id: "openai-2",
        provider: "openai",
        displayName: "Duplicate",
        externalAccountId: "external-1",
        ownerUserId: OWNER,
        now,
      })
    ).rejects.toThrow();

    const defaults = new ProviderDefaultStore(env.DB);
    await expect(defaults.set(OWNER, "xai", "openai-1", "provider_account", now)).rejects.toThrow(
      /active xai account/i
    );
    await defaults.set(OWNER, "openai", "openai-1", "provider_account", now);
    await expect(accounts.setStatus("openai-1", "reconnect_required", null, now)).resolves.toBe(
      true
    );
    await expect(accounts.getById("openai-1")).resolves.toMatchObject({
      status: "reconnect_required",
      archivedAt: null,
    });
    await expect(defaults.get(OWNER, "openai")).resolves.toMatchObject({
      providerAccountId: "openai-1",
    });
    await expect(accounts.setStatus("openai-1", "active", null, now)).resolves.toBe(true);
    await expect(accounts.setStatus("openai-1", "disabled", null, now)).resolves.toBe(true);

    await seedSession("session-1");
    await expect(
      env.DB.prepare(
        `UPDATE session_model_provider_auth
         SET auth_mode = 'api_key', provider_account_id = 'openai-1', selection_source = 'explicit'
         WHERE session_id = 'session-1' AND provider = 'openai'`
      ).run()
    ).rejects.toThrow(/CHECK constraint failed/);
    await expect(
      env.DB.prepare(
        "SELECT auth_mode FROM session_model_provider_auth WHERE session_id = 'session-1' ORDER BY provider"
      ).all()
    ).resolves.toMatchObject({
      results: [
        { auth_mode: "api_key" },
        { auth_mode: "legacy_scoped_oauth" },
        { auth_mode: "legacy_scoped_oauth" },
      ],
    });
  });

  it("coordinates credential exchange with version, owner, and generation fences", async () => {
    const accounts = new ModelProviderAccountStore(env.DB);
    const credentials = new ProviderCredentialStore(env.DB, generateEncryptionKey());
    await accounts.create({
      id: "account-claim",
      provider: "xai",
      displayName: "xAI",
      ownerUserId: OWNER,
      now,
    });
    await credentials.create({
      providerAccountId: "account-claim",
      provider: "xai",
      credentialSchemaVersion: 1,
      payload: { refreshToken: "old" },
      now,
    });

    expect(
      await credentials.tryBeginExchange("account-claim", 1, "owner-a", "active", now + 1)
    ).toEqual({ acquired: true, generation: 1 });
    expect(
      await credentials.tryBeginExchange("account-claim", 1, "owner-b", "active", now + 2)
    ).toEqual({ acquired: false });
    expect(
      await credentials.completeExchange({
        providerAccountId: "account-claim",
        provider: "xai",
        expectedCredentialVersion: 1,
        expectedAccountStatus: "active",
        exchangeGeneration: 1,
        exchangeOwner: "wrong-owner",
        credentialSchemaVersion: 1,
        payload: { refreshToken: "wrong" },
        now: now + 3,
      })
    ).toBe(false);
    expect(
      await credentials.completeExchange({
        providerAccountId: "account-claim",
        provider: "xai",
        expectedCredentialVersion: 1,
        expectedAccountStatus: "active",
        exchangeGeneration: 1,
        exchangeOwner: "owner-a",
        credentialSchemaVersion: 1,
        payload: { refreshToken: "new" },
        accessTokenExpiresAt: now + 60_000,
        now: now + 4,
      })
    ).toBe(true);
    expect(await credentials.readCredentialState("account-claim", "xai")).toEqual(
      expect.objectContaining({
        credentialVersion: 2,
        exchangeState: "idle",
        payload: { refreshToken: "new" },
      })
    );

    expect(
      await credentials.tryBeginExchange("account-claim", 2, "owner-b", "active", now + 5)
    ).toEqual({ acquired: true, generation: 2 });
    expect(await credentials.clearSafeFailure("account-claim", 2, 2, "owner-b", now + 6)).toBe(
      true
    );
    expect(
      await credentials.tryBeginExchange("account-claim", 2, "owner-c", "active", now + 7)
    ).toEqual({ acquired: true, generation: 3 });
  });

  it("drops a user's default when its account is disabled or archived", async () => {
    const accounts = new ModelProviderAccountStore(env.DB);
    const defaults = new ProviderDefaultStore(env.DB);
    for (const id of ["disabled-default", "archived-default"]) {
      await accounts.create({ id, provider: "openai", displayName: id, ownerUserId: OWNER, now });
    }

    await defaults.set(OWNER, "openai", "disabled-default", "provider_account", now);
    await expect(accounts.setStatus("disabled-default", "disabled", null, now + 1)).resolves.toBe(
      true
    );
    await expect(defaults.get(OWNER, "openai")).resolves.toBeNull();
    await expect(
      defaults.set(OWNER, "openai", "disabled-default", "provider_account", now + 2)
    ).rejects.toThrow(/active openai account/i);

    await defaults.set(OWNER, "openai", "archived-default", "provider_account", now + 3);
    await expect(accounts.archive("archived-default", null, now + 4)).resolves.toBe(true);
    await expect(defaults.get(OWNER, "openai")).resolves.toBeNull();
    await expect(
      defaults.set(OWNER, "openai", "archived-default", "provider_account", now + 5)
    ).rejects.toThrow(/active openai account/i);
  });

  it("refuses a default or owner change that would give a user another user's account", async () => {
    const other = await seedProviderAccountOwner("other-user");
    const accounts = new ModelProviderAccountStore(env.DB);
    const defaults = new ProviderDefaultStore(env.DB);
    await accounts.create({
      id: "owners-account",
      provider: "openai",
      displayName: "Owner's",
      ownerUserId: OWNER,
      now,
    });
    await accounts.create({
      id: "others-account",
      provider: "openai",
      displayName: "Other's",
      ownerUserId: other,
      now,
    });

    await expect(
      defaults.set(other, "openai", "owners-account", "provider_account", now)
    ).rejects.toThrow(/active openai account/i);
    await expect(
      env.DB.prepare(
        `INSERT INTO user_model_provider_defaults
           (user_id, provider, provider_account_id, unattended_mode, created_at, updated_at)
         VALUES (?, 'openai', 'owners-account', 'provider_account', ?, ?)`
      )
        .bind(other, now, now)
        .run()
    ).rejects.toThrow(/provider default must name the user's own account/);
    await expect(defaults.list(other)).resolves.toEqual([]);

    await defaults.set(OWNER, "openai", "owners-account", "provider_account", now);
    await expect(
      env.DB.prepare(
        `UPDATE user_model_provider_defaults SET provider_account_id = 'others-account'
         WHERE user_id = ? AND provider = 'openai'`
      )
        .bind(OWNER)
        .run()
    ).rejects.toThrow(/provider default must name the user's own account/);
    await expect(
      env.DB.prepare(
        `UPDATE user_model_provider_defaults SET user_id = ?
         WHERE user_id = ? AND provider = 'openai'`
      )
        .bind(other, OWNER)
        .run()
    ).rejects.toThrow(/provider default must name the user's own account/);
    await expect(defaults.get(OWNER, "openai")).resolves.toMatchObject({
      providerAccountId: "owners-account",
    });

    await expect(
      env.DB.prepare(
        "UPDATE model_provider_accounts SET owner_user_id = NULL WHERE id = 'owners-account'"
      ).run()
    ).rejects.toThrow(/provider account owner cannot be cleared or assigned/);
    await expect(accounts.getById("owners-account")).resolves.toMatchObject({
      ownerUserId: OWNER,
    });
  });

  it("stores defaults and automation auth", async () => {
    const accounts = new ModelProviderAccountStore(env.DB);
    await accounts.create({
      id: "account-auth",
      provider: "openai",
      displayName: "OpenAI",
      ownerUserId: OWNER,
      now,
    });

    const defaults = new ProviderDefaultStore(env.DB);
    await defaults.set(OWNER, "openai", "account-auth", "api_key", now);
    expect(await defaults.get(OWNER, "openai")).toEqual(
      expect.objectContaining({
        provider: "openai",
        providerAccountId: "account-auth",
        unattendedMode: "api_key",
      })
    );

    await seedAutomation("automation-auth");
    const automationAuth = new AutomationModelProviderAuthStore(env.DB);
    await sqlDatabase(env.DB).batch(
      automationAuth.bindReplace(
        "automation-auth",
        { openai: { mode: "provider_account", accountId: "account-auth" } },
        now
      )
    );
    expect(await automationAuth.list("automation-auth")).toEqual([
      expect.objectContaining({ provider: "openai", provider_account_id: "account-auth" }),
    ]);
    await sqlDatabase(env.DB).batch(automationAuth.bindReplace("automation-auth", {}, now + 1));
    expect(await automationAuth.list("automation-auth")).toEqual([]);
  });
});
