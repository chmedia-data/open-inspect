-- Subscription provider accounts become personal: each is owned by one user and usable only
-- by that user. A subscription seat belongs to its named holder, so no account is shared
-- with a team or the workspace, and the workspace-wide default is replaced by a per-user
-- default that may name only the user's own account.
--
-- Order matters:
--   1. The protect_default trigger goes first, so step 4 can disable an account that is
--      still a workspace default.
--   2. The owner column arrives.
--   3. Every account with a creator becomes owned by that creator.
--   4. Accounts without a creator are disabled and stay ownerless. An ownerless account is
--      usable by no one; the control plane refuses to re-enable it, so an administrator can
--      only archive it.
--   5. Defaults move to the owner's user default, then the workspace table goes.
--   6. Automation pins survive only on user-owned automations whose owner owns the account.
--   7. Sessions bound to an account their creator does not own, and team-owned automation runs
--      bound to any account, are deleted.
--   8. Custom roles that could see or manage provider accounts may connect their own.

-- 1.
DROP TRIGGER IF EXISTS model_provider_accounts_protect_default;

-- 2.
ALTER TABLE model_provider_accounts
  ADD COLUMN owner_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT;

CREATE INDEX idx_model_provider_accounts_owner_user
  ON model_provider_accounts(owner_user_id, provider)
  WHERE owner_user_id IS NOT NULL;

-- 3.
UPDATE model_provider_accounts
SET owner_user_id = created_by
WHERE created_by IS NOT NULL AND owner_user_id IS NULL;

-- 4.
UPDATE model_provider_accounts
SET status = 'disabled',
    updated_by = NULL,
    updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000,
    lifecycle_version = lifecycle_version + 1
WHERE owner_user_id IS NULL
  AND status <> 'disabled';

-- The owner is set once at connection and never reassigned, except when a member merge
-- folds one user into another.
CREATE TRIGGER model_provider_accounts_owner_is_immutable
BEFORE UPDATE OF owner_user_id ON model_provider_accounts
WHEN OLD.owner_user_id IS NOT NEW.owner_user_id
  AND NOT (OLD.owner_user_id IS NOT NULL AND NEW.owner_user_id IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'provider account owner cannot be cleared or assigned');
END;

-- 5.
CREATE TABLE user_model_provider_defaults (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  provider_account_id TEXT NOT NULL,
  unattended_mode TEXT NOT NULL DEFAULT 'provider_account',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, provider),
  FOREIGN KEY (provider_account_id, provider)
    REFERENCES model_provider_accounts(id, provider),
  CHECK (unattended_mode IN ('provider_account', 'api_key'))
);
CREATE INDEX idx_user_model_provider_defaults_account
  ON user_model_provider_defaults(provider_account_id);

INSERT INTO user_model_provider_defaults
  (user_id, provider, provider_account_id, unattended_mode, created_at, updated_at)
SELECT account.owner_user_id, legacy.provider, legacy.provider_account_id,
       legacy.unattended_mode, legacy.created_at, legacy.updated_at
FROM model_provider_account_defaults AS legacy
JOIN model_provider_accounts AS account
  ON account.id = legacy.provider_account_id AND account.provider = legacy.provider
WHERE account.owner_user_id IS NOT NULL
  AND account.status <> 'disabled'
  AND account.archived_at IS NULL;

DROP TABLE model_provider_account_defaults;

-- A user default names only that user's own account.
CREATE TRIGGER user_model_provider_defaults_owner_insert
BEFORE INSERT ON user_model_provider_defaults
WHEN NOT EXISTS (
  SELECT 1 FROM model_provider_accounts
  WHERE id = NEW.provider_account_id AND owner_user_id = NEW.user_id
)
BEGIN
  SELECT RAISE(ABORT, 'provider default must name the user''s own account');
END;

CREATE TRIGGER user_model_provider_defaults_owner_update
BEFORE UPDATE OF user_id, provider_account_id ON user_model_provider_defaults
WHEN NOT EXISTS (
  SELECT 1 FROM model_provider_accounts
  WHERE id = NEW.provider_account_id AND owner_user_id = NEW.user_id
)
BEGIN
  SELECT RAISE(ABORT, 'provider default must name the user''s own account');
END;

-- Disabling or archiving an account removes the default that names it.
CREATE TRIGGER model_provider_accounts_prune_defaults_on_retire
AFTER UPDATE OF status, archived_at ON model_provider_accounts
WHEN NEW.status = 'disabled' OR NEW.archived_at IS NOT NULL
BEGIN
  DELETE FROM user_model_provider_defaults WHERE provider_account_id = NEW.id;
END;

-- 6. A subscription seat may only carry its owner's own unattended work: a pin survives only
--    on a user-owned automation whose owner (its canonical user, or the user its legacy
--    GitHub creator maps to) owns the account. Every other pin switches to api_key.
UPDATE automation_model_provider_auth
SET auth_mode = 'api_key',
    provider_account_id = NULL,
    updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE auth_mode = 'provider_account'
  AND NOT EXISTS (
    SELECT 1
    FROM model_provider_accounts AS account
    JOIN automations AS automation
      ON automation.id = automation_model_provider_auth.automation_id
    WHERE account.id = automation_model_provider_auth.provider_account_id
      AND automation.owner_team_id IS NULL
      AND account.owner_user_id IS NOT NULL
      AND account.owner_user_id = COALESCE(
        automation.user_id,
        (SELECT identity.user_id FROM user_identities AS identity
         WHERE identity.provider = 'github'
           AND identity.provider_user_id = automation.created_by)
      )
  );

-- 7. A session runs on a subscription account only when its creator owns that account. A session
--    bound to someone else's account, or to an ownerless one, ran work through a seat that was
--    not its creator's, so it is deleted rather than repaired. Its creator is `sessions.user_id`,
--    the canonical user written since the unified user model, which predates provider accounts;
--    sessions carry no legacy GitHub-id creator, so a NULL creator owns nothing. Every table that
--    references sessions cascades, or sets its reference to NULL, and the root trigger detaches
--    the children of a deleted parent; this is the same D1-only delete the app performs.
--    A team-owned automation's run is steered by every member of its team, so it runs on API keys
--    only: one bound to any account, its creator's own included, is deleted too.
DELETE FROM sessions
WHERE id IN (
  SELECT auth.session_id
  FROM session_model_provider_auth AS auth
  JOIN sessions AS session ON session.id = auth.session_id
  LEFT JOIN model_provider_accounts AS account ON account.id = auth.provider_account_id
  WHERE auth.auth_mode = 'provider_account'
    AND (
      account.owner_user_id IS NULL
      OR session.user_id IS NULL
      OR account.owner_user_id <> session.user_id
      OR (session.owner_team_id IS NOT NULL AND session.automation_id IS NOT NULL)
    )
);

-- 8. Built-in roles derive their grants in code; custom roles keep parity with Member. A custom
--    role that may manage every account may also connect its own.
INSERT INTO role_permissions (role_id, permission_id)
SELECT DISTINCT role_id, 'provider_accounts.manage_own'
FROM role_permissions
WHERE permission_id IN ('provider_accounts.read', 'provider_accounts.manage')
ON CONFLICT DO NOTHING;
