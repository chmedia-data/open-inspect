import type { PermissionId } from "@open-inspect/shared/rbac";
import type {
  ModelProviderAccount,
  ModelProviderAccountListItem,
} from "@open-inspect/shared/types/provider-accounts";

/**
 * Who is asking about a provider account. Subscription seats belong to their named holder, so
 * using an account depends only on `userId`; `permissions` decide administration.
 */
export interface ProviderAccountPrincipal {
  userId: string | null;
  permissions: readonly PermissionId[];
}

/** Only the owner runs sessions on an account. An ownerless legacy account is usable by no one. */
export function canUseProviderAccount(
  userId: string | null,
  account: Pick<ModelProviderAccount, "ownerUserId">
): boolean {
  return userId !== null && account.ownerUserId !== null && account.ownerUserId === userId;
}

/** Holders of `provider_accounts.manage` see every account; everyone else sees their own. */
export function canSeeProviderAccount(
  principal: ProviderAccountPrincipal,
  account: Pick<ModelProviderAccount, "ownerUserId">
): boolean {
  return (
    principal.permissions.includes("provider_accounts.manage") ||
    canUseProviderAccount(principal.userId, account)
  );
}

/**
 * Disable, enable, and archive: the owner (with `provider_accounts.manage_own`) or an
 * administrator. Credential operations (reconnect, verify) and renaming stay with the owner.
 */
export function canAdministerProviderAccount(
  principal: ProviderAccountPrincipal,
  account: Pick<ModelProviderAccount, "ownerUserId">
): boolean {
  if (principal.permissions.includes("provider_accounts.manage")) return true;
  return canOperateOwnProviderAccount(principal, account);
}

/** Owner-only operations: rename, verify, reconnect, and choosing it as a default. */
export function canOperateOwnProviderAccount(
  principal: ProviderAccountPrincipal,
  account: Pick<ModelProviderAccount, "ownerUserId">
): boolean {
  return (
    principal.permissions.includes("provider_accounts.manage_own") &&
    canUseProviderAccount(principal.userId, account)
  );
}

/** The listing view of an account, with the caller's flags. */
export function toProviderAccountListItem(
  principal: ProviderAccountPrincipal,
  account: ModelProviderAccount
): ModelProviderAccountListItem {
  return {
    ...account,
    usable: canUseProviderAccount(principal.userId, account),
    manageable: canAdministerProviderAccount(principal, account),
  };
}
