import { env } from "cloudflare:test";

/**
 * Helpers for tests that need the provider account schema as it stood before migration 0099,
 * when accounts had no owner and one workspace-wide default per provider existed.
 *
 * `rewindProviderAccountScoping` drops what 0099 created and restores the legacy defaults
 * table and its trigger. The `owner_user_id` column stays, because it cannot be dropped while
 * it carries a foreign key; rows seeded afterwards leave it NULL, exactly as before 0099.
 * `applyProviderAccountScoping` re-runs 0099 over that state, skipping the column and its
 * index, which are already present.
 */

function scopingMigration() {
  const migration = env.TEST_MIGRATIONS.find((entry) => entry.name.startsWith("0099"));
  if (!migration) throw new Error("Migration 0099 not found in TEST_MIGRATIONS");
  return migration;
}

export async function rewindProviderAccountScoping(): Promise<void> {
  await env.DB.batch(
    [
      "DROP TRIGGER IF EXISTS model_provider_accounts_owner_is_immutable",
      "DROP TRIGGER IF EXISTS user_model_provider_defaults_owner_insert",
      "DROP TRIGGER IF EXISTS user_model_provider_defaults_owner_update",
      "DROP TRIGGER IF EXISTS model_provider_accounts_prune_defaults_on_retire",
      "DROP TABLE IF EXISTS user_model_provider_defaults",
      `CREATE TABLE model_provider_account_defaults (
        provider TEXT PRIMARY KEY,
        provider_account_id TEXT NOT NULL,
        unattended_mode TEXT NOT NULL DEFAULT 'provider_account',
        created_by TEXT,
        updated_by TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (provider_account_id, provider)
          REFERENCES model_provider_accounts(id, provider),
        FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL,
        FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL,
        CHECK (unattended_mode IN ('provider_account', 'api_key'))
      )`,
      `CREATE TRIGGER model_provider_accounts_protect_default
      BEFORE UPDATE OF status, archived_at ON model_provider_accounts
      WHEN (NEW.status = 'disabled' OR NEW.archived_at IS NOT NULL)
        AND EXISTS (
          SELECT 1 FROM model_provider_account_defaults
          WHERE provider_account_id = OLD.id AND provider = OLD.provider
        )
      BEGIN
        SELECT RAISE(ABORT, 'provider default account must remain active');
      END`,
    ].map((query) => env.DB.prepare(query))
  );
}

export async function applyProviderAccountScoping(): Promise<void> {
  const queries = scopingMigration().queries.filter(
    (query) =>
      !/ADD COLUMN owner_user_id/.test(query) &&
      !/CREATE INDEX idx_model_provider_accounts_owner_user/.test(query)
  );
  await env.DB.batch(queries.map((query) => env.DB.prepare(query)));
}
