import {
  providerAuthModeSchema,
  subscriptionProviderIdSchema,
  type ModelProviderAccountDefault,
  type ProviderAuthMode,
} from "@open-inspect/shared/types/provider-accounts";
import {
  assertModelProviderId,
  type ModelProviderId,
} from "../model-provider-accounts/provider-auth-contracts";
import type { SqlDatabase, SqlStatement } from "./sql-database";
import { z } from "zod";

export type ProviderUnattendedMode = ProviderAuthMode;
export type ProviderDefault = ModelProviderAccountDefault;

const userIdSchema = z.string().min(1);
const timestampMsSchema = z.number().int().nonnegative();

const providerDefaultRowSchema = z.object({
  provider: subscriptionProviderIdSchema,
  provider_account_id: z.string().min(1),
  unattended_mode: providerAuthModeSchema,
  created_at: timestampMsSchema,
  updated_at: timestampMsSchema,
});

type DefaultRow = z.infer<typeof providerDefaultRowSchema>;

function parseDefaultRow(row: unknown): DefaultRow {
  const parsed = providerDefaultRowSchema.safeParse(row);
  if (parsed.success) return parsed.data;
  throw new Error("Invalid provider default row");
}

function assertValidDefaultWrite(userId: string, now: number): void {
  if (!userIdSchema.safeParse(userId).success || !timestampMsSchema.safeParse(now).success) {
    throw new Error("Invalid provider default write");
  }
}

function toDefault(row: DefaultRow): ProviderDefault {
  assertModelProviderId(row.provider);
  return {
    provider: row.provider,
    providerAccountId: row.provider_account_id,
    unattendedMode: row.unattended_mode,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class ProviderDefaultConstraintError extends Error {}

/**
 * Each user's default subscription account per provider. A default always names one of the
 * user's own active accounts: the write checks it here, and the database refuses a default
 * for another user's account and drops a default whose account is disabled or archived.
 */
export class ProviderDefaultStore {
  constructor(private readonly db: SqlDatabase) {}

  async set(
    userId: string,
    provider: ModelProviderId,
    providerAccountId: string,
    unattendedMode: ProviderUnattendedMode,
    now = Date.now()
  ): Promise<void> {
    assertModelProviderId(provider);
    assertValidDefaultWrite(userId, now);
    const result = await this.db
      .prepare(
        `INSERT INTO user_model_provider_defaults (
           user_id, provider, provider_account_id, unattended_mode, created_at, updated_at
         )
         SELECT ?, provider, id, ?, ?, ? FROM model_provider_accounts
         WHERE id = ? AND provider = ? AND owner_user_id = ?
           AND status = 'active' AND archived_at IS NULL
         ON CONFLICT(user_id, provider) DO UPDATE SET
           provider_account_id = excluded.provider_account_id,
           unattended_mode = excluded.unattended_mode,
           updated_at = excluded.updated_at`
      )
      .bind(userId, unattendedMode, now, now, providerAccountId, provider, userId)
      .run();
    if (result.meta.changes === 0) {
      throw new ProviderDefaultConstraintError(
        `Default requires one of your active ${provider} accounts`
      );
    }
  }

  /** Make a newly connected account its owner's default when the owner has none yet. */
  bindSetIfMissing(
    userId: string,
    accountId: string,
    provider: ModelProviderId,
    now: number
  ): SqlStatement {
    assertModelProviderId(provider);
    assertValidDefaultWrite(userId, now);
    return this.db
      .prepare(
        `INSERT INTO user_model_provider_defaults
          (user_id, provider, provider_account_id, unattended_mode, created_at, updated_at)
         SELECT ?, provider, id, 'provider_account', ?, ?
         FROM model_provider_accounts
         WHERE id = ? AND provider = ? AND owner_user_id = ?
           AND status = 'active' AND archived_at IS NULL
         ON CONFLICT(user_id, provider) DO NOTHING`
      )
      .bind(userId, now, now, accountId, provider, userId);
  }

  async get(userId: string, provider: ModelProviderId): Promise<ProviderDefault | null> {
    assertModelProviderId(provider);
    const row = await this.db
      .prepare("SELECT * FROM user_model_provider_defaults WHERE user_id = ? AND provider = ?")
      .bind(userId, provider)
      .first<unknown>();
    return row ? toDefault(parseDefaultRow(row)) : null;
  }

  async list(userId: string): Promise<ProviderDefault[]> {
    const rows = await this.db
      .prepare("SELECT * FROM user_model_provider_defaults WHERE user_id = ? ORDER BY provider")
      .bind(userId)
      .all<unknown>();
    return rows.results.map((row) => toDefault(parseDefaultRow(row)));
  }

  async remove(userId: string, provider: ModelProviderId): Promise<boolean> {
    assertModelProviderId(provider);
    const result = await this.db
      .prepare("DELETE FROM user_model_provider_defaults WHERE user_id = ? AND provider = ?")
      .bind(userId, provider)
      .run();
    return result.meta.changes > 0;
  }
}
