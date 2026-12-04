/**
 * Resolves the user-defined environment a session's sandbox receives: decrypts
 * and folds global/team/repo/environment secrets, derives the managed-provider env
 * from the session's provider auth modes, and answers whether a model's
 * provider has usable authentication in that environment. Legacy session rows
 * that predate `repo_id` resolve it through the injected `resolveRepoId`
 * capability when the repo-scoped secrets lookup needs it.
 */

import { SessionIndexStore } from "../db/session-index";
import { GlobalSecretsStore } from "../db/global-secrets";
import { RepoSecretsStore } from "../db/repo-secrets";
import { EnvironmentSecretsStore } from "../db/environment-secrets";
import { TeamSecretsStore } from "../db/team-secrets";
import {
  auditSecretsMerge,
  mergeSecretSources,
  parseSecretsCapMode,
} from "../db/secrets-validation";
import {
  getProviderAuthenticationError as resolveProviderAuthenticationError,
  prepareManagedProviderEnv,
} from "../sandbox/managed-provider-env";
import {
  foreignSubscriptionAccount,
  SUBSCRIPTION_PROVIDER_DISPLAY_METADATA,
  type SessionProviderAuthMode,
  type SubscriptionProviderId,
} from "@open-inspect/shared/types/provider-accounts";
import { ModelProviderAccountStore } from "../db/model-provider-accounts";
import { canUseProviderAccount } from "../model-provider-accounts/account-access";
import { isSessionInteractor, isTeamAutomationSession } from "@open-inspect/shared";
import type { TeamRole } from "@open-inspect/shared/types/teams";
import { TeamMembershipStore } from "../db/team-memberships";
import { UserStore } from "../db/user-store";
import { sessionOwnerOnlyRefusalMessage } from "../authorization/session-owner-only";
import type { SqlDatabase } from "../db/sql-database";
import type { Logger } from "../logger";
import { resolvePublicSessionId } from "./public-session-id";
import { buildSessionTargetSecretSources } from "./session-target-secrets";
import type { SessionRepositoryEntry } from "./repository-target";
import type { SessionCoreRepository } from "./session-core-repository";
import type { SessionRow } from "./types";

/**
 * Dependencies injected into UserEnvResolver.
 */
export interface UserEnvResolverDeps {
  db: SqlDatabase;
  sessionCoreRepository: SessionCoreRepository;
  /**
   * Resolves (and persists) the session's primary repo id for legacy rows
   * that predate `repo_id` — see `resolveSessionRepoId`. Injected as a
   * capability so this class carries no SCM-provider dependency.
   */
  resolveRepoId: (session: SessionRow) => Promise<number>;
  /** The owning Durable Object's id; the resolvePublicSessionId fallback. */
  durableObjectId: string;
  repoSecretsEncryptionKey: string;
  secretsCapEnforcement: string | undefined;
  /** The session-scoped logger; the composition root creates it before this class. */
  log: Logger;
}

interface UserEnvContext {
  sandboxEnv: Record<string, string>;
  providerAuthModes: Record<SubscriptionProviderId, SessionProviderAuthMode>;
  /** Bound account per provider in provider_account mode. */
  providerAccountIds: Partial<Record<SubscriptionProviderId, string>>;
  /** The session's creator, the only person whose own account it may run on. */
  creatorUserId: string | null;
}

export class UserEnvResolver {
  private readonly db: SqlDatabase;
  private readonly sessionCoreRepository: SessionCoreRepository;
  private readonly resolveRepoId: (session: SessionRow) => Promise<number>;
  private readonly durableObjectId: string;
  private readonly repoSecretsEncryptionKey: string;
  private readonly secretsCapEnforcement: string | undefined;
  private readonly log: Logger;

  constructor(deps: UserEnvResolverDeps) {
    this.db = deps.db;
    this.sessionCoreRepository = deps.sessionCoreRepository;
    this.resolveRepoId = deps.resolveRepoId;
    this.durableObjectId = deps.durableObjectId;
    this.repoSecretsEncryptionKey = deps.repoSecretsEncryptionKey;
    this.secretsCapEnforcement = deps.secretsCapEnforcement;
    this.log = deps.log;
  }

  /**
   * The user-defined environment for the sandbox, or undefined when the
   * session is missing or the assembled environment is empty.
   */
  async getUserEnvVars(): Promise<Record<string, string> | undefined> {
    const context = await this.loadUserEnvContext();
    if (!context) return undefined;
    return Object.keys(context.sandboxEnv).length === 0 ? undefined : context.sandboxEnv;
  }

  /**
   * A user-facing error message when the model's provider has no usable
   * authentication in the assembled environment, or null when authenticated.
   */
  async getProviderAuthenticationError(model: string): Promise<string | null> {
    const context = await this.loadUserEnvContext();
    if (!context) return null;
    const accountIssue = await this.checkBoundAccount(model, context);
    if (accountIssue) return accountIssue;
    const issue = resolveProviderAuthenticationError(
      model,
      context.sandboxEnv,
      context.providerAuthModes
    );
    if (!issue) return null;
    this.log.error("provider_auth.unavailable", {
      event: "provider_auth.unavailable",
      provider: issue.provider,
      auth_mode: context.providerAuthModes[issue.provider],
    });
    return issue.message;
  }

  /**
   * Why this canonical user may not prompt the session, or null when they may. Interaction is the
   * owner's alone: the session's creator, or on a team-owned automation's run a member of its team.
   * An unidentified author (null) is the session's own system work, such as an agent's prompt to its
   * child; it is refused only on a session bound to a subscription account, which is never system
   * work's to use.
   */
  async getPromptAuthorRefusal(authorUserId: string | null): Promise<string | null> {
    return this.interactionRefusal(authorUserId, "system_work");
  }

  /**
   * Why review feedback from this GitHub user may not steer the session, or null when it may.
   * Autofix acts for its reviewer, so the reviewer's linked account must be the session's owner (or
   * a member of a team-owned automation's team). An unlinked reviewer, a bot included, is refused.
   */
  async getAutofixAuthorRefusal(githubUserId: string): Promise<string | null> {
    const identity = await new UserStore(this.db).getIdentity("github", githubUserId);
    return this.interactionRefusal(identity?.userId ?? null, "refused");
  }

  private async interactionRefusal(
    authorUserId: string | null,
    unidentified: "system_work" | "refused"
  ): Promise<string | null> {
    const session = this.sessionCoreRepository.getSession();
    if (!session) return null;
    const sessionId = resolvePublicSessionId(session, this.durableObjectId);
    const store = new SessionIndexStore(this.db);
    const indexed = await store.get(sessionId);
    if (!indexed) return null;
    const row = {
      ownerUserId: indexed.userId ?? null,
      ownerTeamId: indexed.ownerTeamId,
      automationId: indexed.automationId ?? null,
    };
    if (authorUserId === null) {
      const refused =
        unidentified === "refused" ||
        foreignSubscriptionAccount(await store.listSubscriptionAccounts(sessionId), null) !== null;
      return refused ? sessionOwnerOnlyRefusalMessage(this.db, row) : null;
    }
    const memberships =
      isTeamAutomationSession(row) && row.ownerUserId !== authorUserId
        ? await new TeamMembershipStore(this.db).listForUser(authorUserId)
        : new Map<string, TeamRole>();
    return isSessionInteractor(authorUserId, row, memberships)
      ? null
      : sessionOwnerOnlyRefusalMessage(this.db, row);
  }

  /**
   * Pre-spawn check: a session bound to a connected account that has since
   * been disabled, archived, or fenced fails the prompt in the queue, before
   * a sandbox is spawned into a credential denial.
   */
  private async checkBoundAccount(model: string, context: UserEnvContext): Promise<string | null> {
    const provider = model.split("/", 1)[0] as SubscriptionProviderId;
    const accountId = context.providerAccountIds[provider];
    if (!accountId || context.providerAuthModes[provider] !== "provider_account") return null;
    const account = await new ModelProviderAccountStore(this.db).getById(accountId);
    const subscription = SUBSCRIPTION_PROVIDER_DISPLAY_METADATA[provider].subscriptionName;
    if (!account || account.archivedAt !== null) {
      return `The connected ${subscription} account for this session was removed. Start a new session with another account or an API key.`;
    }
    // Defense in depth behind prompt admission: a seat runs only its owner's own sessions.
    if (!canUseProviderAccount(context.creatorUserId, account)) {
      this.log.error("provider_auth.account_not_creators", {
        event: "provider_auth.account_not_creators",
        provider,
        provider_account_id: accountId,
      });
      return `The connected ${subscription} account for this session belongs to someone else. Start your own session.`;
    }
    if (account.status !== "active") {
      const state = account.status === "disabled" ? "disabled" : "needs to be reconnected";
      this.log.error("provider_auth.account_unusable", {
        event: "provider_auth.account_unusable",
        provider,
        provider_account_id: accountId,
        status: account.status,
      });
      return `The connected ${subscription} account for this session ${state}. Reconnect it in Settings, then start a new session.`;
    }
    return null;
  }

  private async loadUserEnvContext(): Promise<UserEnvContext | null> {
    const session = this.sessionCoreRepository.getSession();
    if (!session) {
      this.log.warn("Cannot load secrets: no session");
      return null;
    }

    const db = this.db;
    const sessionId = resolvePublicSessionId(session, this.durableObjectId);
    const indexStore = new SessionIndexStore(db);
    // Team ownership can change without changing the DO's launch snapshot.
    const indexedSession = await indexStore.get(sessionId);
    if (!indexedSession) throw new Error("Session index row not found");
    const providerAuth = await indexStore.getCompleteProviderAuth(sessionId);
    const providerAuthModes = Object.fromEntries(
      providerAuth.map(({ provider, authMode }) => [provider, authMode])
    ) as Record<SubscriptionProviderId, SessionProviderAuthMode>;
    const providerAccountIds = Object.fromEntries(
      providerAuth.flatMap((auth) =>
        "providerAccountId" in auth && auth.providerAccountId
          ? [[auth.provider, auth.providerAccountId]]
          : []
      )
    ) as Partial<Record<SubscriptionProviderId, string>>;

    // Fail hard on secret loading — sandboxes must not silently lose secrets
    const encryptionKey = this.repoSecretsEncryptionKey;
    const globalStore = new GlobalSecretsStore(db, encryptionKey);
    const globalSecrets = await globalStore.getDecryptedSecrets();
    const teamSecrets =
      indexedSession.ownerTeamId === null
        ? {}
        : await new TeamSecretsStore(db, encryptionKey).getDecryptedSecrets(
            indexedSession.ownerTeamId
          );

    const repoStore = new RepoSecretsStore(db, encryptionKey);
    const environmentSecretsStore = new EnvironmentSecretsStore(db, encryptionKey);
    const members = this.sessionCoreRepository.getSessionRepositories();
    const sources = await buildSessionTargetSecretSources({
      environmentId: session.environment_id,
      globalSecrets,
      teamSecrets,
      members,
      loadMemberSecrets: (member) => this.loadMemberRepoSecrets(session, member, repoStore),
      loadEnvironmentSecrets: (environmentId) =>
        environmentSecretsStore.getDecryptedSecrets(environmentId),
    });

    const merge = mergeSecretSources(sources);
    auditSecretsMerge({
      merge,
      mode: parseSecretsCapMode(this.secretsCapEnforcement),
      log: this.log,
      context: { session_id: session.id },
    });

    const mergedCount = Object.keys(merge.merged).length;
    if (mergedCount > 0) {
      this.log.info("Secrets merged for sandbox", {
        source_count: sources.length,
        merged_count: mergedCount,
        payload_bytes: merge.totalBytes,
        exceeds_limit: merge.exceedsLimit,
      });
    }

    const primary = members.find((member) => member.isPrimary);
    // Legacy OAuth brokers can read only global and target scopes, not team secrets.
    const managedSources = sources.filter(
      (source) =>
        source.label === "global" ||
        (session.environment_id
          ? source.label === "environment"
          : primary && source.label === `${primary.repoOwner}/${primary.repoName}`)
    );
    const managedSecrets = mergeSecretSources(managedSources).merged;
    const sandboxEnv = prepareManagedProviderEnv({
      harness: session.harness,
      exposedSecrets: merge.merged,
      brokerSecrets: managedSecrets,
      providerAuthModes,
    });
    return {
      sandboxEnv,
      providerAuthModes,
      providerAccountIds,
      creatorUserId: indexedSession.userId ?? null,
    };
  }

  /**
   * Decrypt one member repo's secrets — the injected leaf loader for
   * buildSessionTargetSecretSources. The member row carries the repo id; a
   * synthesized primary (legacy scalar row) resolves it lazily via the
   * injected resolveRepoId. A member without a resolvable id (a secondary
   * with a null row id) can't be keyed, so it contributes nothing.
   */
  private async loadMemberRepoSecrets(
    session: SessionRow,
    member: SessionRepositoryEntry,
    repoStore: RepoSecretsStore
  ): Promise<Record<string, string>> {
    const repoId =
      member.row?.repo_id ?? (member.isPrimary ? await this.resolveRepoId(session) : null);
    if (repoId === null) {
      return {};
    }
    return repoStore.getDecryptedSecrets(repoId);
  }
}
