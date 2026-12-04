/**
 * Resolves the user-defined environment a session's sandbox receives: decrypts
 * and folds global/team/repo/environment secrets, derives the managed-provider env
 * from the session's provider auth modes, and answers whether a model's
 * provider has usable authentication in that environment. Legacy session rows
 * that predate `repo_id` resolve it through the injected `resolveRepoId`
 * capability when the repo-scoped secrets lookup needs it.
 */

import { SessionIndexStore } from "../db/session-index";
import { sessionAccessFields } from "../authorization/session-access-fields";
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
import {
  isSessionInteractor,
  isTeamAutomationSession,
  sharesTeamInteraction,
} from "@open-inspect/shared";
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
  /** The Open Inspect GitHub App's bot login, whose own reviews Autofix acts on. */
  githubBotUsername?: string;
  /** The session-scoped logger; the composition root creates it before this class. */
  log: Logger;
}

/** Review feedback relayed by Autofix, as the session sees its author. */
export interface AutofixFeedbackAuthor {
  githubUserId: string;
  login: string;
  /** "bot" only for a review; a pull request comment is always a person's. */
  authorType: "human" | "bot";
}

/**
 * Whether Autofix may act on review feedback. Admitted feedback acts for the session's owner (the
 * person who started it, also on a team-owned automation's run), so its turn is admitted as theirs,
 * though never as their own prompt for personal memory.
 */
export type AutofixAuthorAdmission =
  { kind: "admitted"; ownerUserId: string | null } | { kind: "refused" };

interface UserEnvContext {
  sandboxEnv: Record<string, string>;
  providerAuthModes: Record<SubscriptionProviderId, SessionProviderAuthMode>;
  /** Bound account per provider in provider_account mode. */
  providerAccountIds: Partial<Record<SubscriptionProviderId, string>>;
  /** The session's creator, the only person whose own account it may run on. */
  creatorUserId: string | null;
  /** A team-owned automation's run, which runs on no one's account. */
  teamAutomation: boolean;
}

export class UserEnvResolver {
  private readonly db: SqlDatabase;
  private readonly sessionCoreRepository: SessionCoreRepository;
  private readonly resolveRepoId: (session: SessionRow) => Promise<number>;
  private readonly durableObjectId: string;
  private readonly repoSecretsEncryptionKey: string;
  private readonly secretsCapEnforcement: string | undefined;
  private readonly githubBotUsername: string | undefined;
  private readonly log: Logger;

  constructor(deps: UserEnvResolverDeps) {
    this.db = deps.db;
    this.sessionCoreRepository = deps.sessionCoreRepository;
    this.resolveRepoId = deps.resolveRepoId;
    this.durableObjectId = deps.durableObjectId;
    this.repoSecretsEncryptionKey = deps.repoSecretsEncryptionKey;
    this.secretsCapEnforcement = deps.secretsCapEnforcement;
    this.githubBotUsername = deps.githubBotUsername?.trim() || undefined;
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
    const indexed = await this.indexedSession();
    if (!indexed) return null;
    const { row, store, sessionId } = indexed;
    const refused =
      authorUserId === null
        ? foreignSubscriptionAccount(await store.listSubscriptionAccounts(sessionId), null) !== null
        : !(await this.isInteractor(authorUserId, row));
    return refused ? sessionOwnerOnlyRefusalMessage(this.db, row) : null;
  }

  /**
   * Whether Autofix may act on this review feedback. It steers the session as its owner, so it
   * takes feedback only from the owner (or, on a team-owned automation's run on API keys, a member
   * of its team), matched through their linked GitHub account, and the Open Inspect App's own
   * reviews. Every other bot and person is refused; Autofix tells only a person why.
   */
  async admitAutofixAuthor(author: AutofixFeedbackAuthor): Promise<AutofixAuthorAdmission> {
    const indexed = await this.indexedSession();
    if (!indexed) return { kind: "admitted", ownerUserId: null };
    const ownerUserId = indexed.row.ownerUserId;
    if (author.authorType === "bot") {
      return this.isOpenInspectApp(author.login)
        ? { kind: "admitted", ownerUserId }
        : { kind: "refused" };
    }
    const identity = await new UserStore(this.db).getIdentity("github", author.githubUserId);
    const reviewerUserId = identity?.userId ?? null;
    return reviewerUserId !== null && (await this.isInteractor(reviewerUserId, indexed.row))
      ? { kind: "admitted", ownerUserId }
      : { kind: "refused" };
  }

  private isOpenInspectApp(login: string): boolean {
    return (
      this.githubBotUsername !== undefined &&
      login.toLowerCase() === this.githubBotUsername.toLowerCase()
    );
  }

  private async indexedSession() {
    const session = this.sessionCoreRepository.getSession();
    if (!session) return null;
    const sessionId = resolvePublicSessionId(session, this.durableObjectId);
    const store = new SessionIndexStore(this.db);
    const indexed = await store.get(sessionId);
    if (!indexed) return null;
    return {
      sessionId,
      store,
      row: { ...sessionAccessFields(indexed), ownerTeamId: indexed.ownerTeamId },
    };
  }

  private async isInteractor(
    userId: string,
    row: Parameters<typeof isSessionInteractor>[1]
  ): Promise<boolean> {
    const memberships =
      sharesTeamInteraction(row) && row.ownerUserId !== userId
        ? await new TeamMembershipStore(this.db).listForUser(userId)
        : new Map<string, TeamRole>();
    return isSessionInteractor(userId, row, memberships);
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
    // Defense in depth behind prompt admission: a seat never runs a team-owned automation's run,
    // which its whole team may steer, and runs only its owner's own sessions.
    if (context.teamAutomation) {
      this.log.error("provider_auth.team_automation_account", {
        event: "provider_auth.team_automation_account",
        provider,
        provider_account_id: accountId,
      });
      return `This team automation's session is bound to a ${subscription} account, but team automations run on API keys only. Start a new run.`;
    }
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
      teamAutomation: isTeamAutomationSession({
        ownerTeamId: indexedSession.ownerTeamId,
        automationId: indexedSession.automationId ?? null,
      }),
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
