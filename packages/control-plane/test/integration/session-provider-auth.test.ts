import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createCloudflareEnv } from "../../src/cloudflare/platform";
import { ModelProviderAccountStore } from "../../src/db/model-provider-accounts";
import { ProviderDefaultStore } from "../../src/db/provider-account-defaults";
import { SessionIndexStore, TeamAutomationSubscriptionError } from "../../src/db/session-index";
import { initializeSession } from "../../src/session/initialize";
import { resolvedPin } from "../../src/session/pinned";
import { emptySelection } from "../../src/memory/selection";
import { resolveSessionProviderAuth } from "../../src/session/provider-account-resolution";
import { cleanD1Tables } from "./cleanup";
import { seedProviderAccountOwner, waitForSandboxStatus } from "./helpers";

const FIRST_ACCOUNT_ID = "1".repeat(32);
const SECOND_ACCOUNT_ID = "2".repeat(32);

describe("session provider auth persistence", () => {
  beforeEach(async () => {
    await cleanD1Tables();
  });

  it("keeps the authoritative D1 snapshot when the user's default changes", async () => {
    const ownerUserId = await seedProviderAccountOwner();
    const accounts = new ModelProviderAccountStore(env.DB);
    const defaults = new ProviderDefaultStore(env.DB);
    await accounts.create({
      id: FIRST_ACCOUNT_ID,
      provider: "openai",
      displayName: "First",
      ownerUserId,
      now: 10,
    });
    await accounts.create({
      id: SECOND_ACCOUNT_ID,
      provider: "openai",
      displayName: "Second",
      ownerUserId,
      now: 20,
    });
    await defaults.set(ownerUserId, "openai", FIRST_ACCOUNT_ID, "provider_account", 30);

    const providerAuth = await resolveSessionProviderAuth(env.DB, {
      unattended: false,
      harness: "opencode",
      userId: ownerUserId,
    });
    const sessionId = `provider-auth-${Date.now()}`;
    await initializeSession(
      createCloudflareEnv(env),
      {
        sessionId,
        ownerTeamId: null,
        visibility: "workspace",
        repoOwner: null,
        repoName: null,
        repoId: null,
        harness: "opencode",
        model: "anthropic/claude-haiku-4-5",
        reasoningEffort: null,
        participantUserId: "user-1",
        platformUserId: null,
        participantCanonicalUserId: null,
        memory: resolvedPin(await emptySelection(1)),
        mcpSelection: resolvedPin({ mode: "all" }),
        managedSkills: resolvedPin({
          selection: { mode: "all" },
          resolverVersion: 1,
          manifestSha256: "0".repeat(64),
          resolvedAt: 1,
          skills: [],
        }),
        providerAuth,
      },
      {
        db: env.DB,
        trace_id: "provider-auth-trace",
        request_id: "provider-auth-request",
        metrics: { queries: [], totalQueryDurationMs: 0 },
      } as never
    );

    // Init starts warming in waitUntil. Let the stubbed spawn settle before
    // changing D1 state or letting Vitest tear down its module-resolution RPC.
    await waitForSandboxStatus(env.SESSION.get(env.SESSION.idFromName(sessionId)), "failed");

    await defaults.set(ownerUserId, "openai", SECOND_ACCOUNT_ID, "provider_account", 60);

    await expect(new SessionIndexStore(env.DB).getCompleteProviderAuth(sessionId)).resolves.toEqual(
      [
        { provider: "anthropic", authMode: "api_key", selectionSource: "api_key_fallback" },
        {
          provider: "openai",
          authMode: "provider_account",
          providerAccountId: FIRST_ACCOUNT_ID,
          selectionSource: "user_default",
        },
        {
          provider: "xai",
          authMode: "legacy_scoped_oauth",
          selectionSource: "legacy_fallback",
        },
      ]
    );
  });

  it("never binds a team-owned automation's session to a subscription account", async () => {
    const sessionId = `team-automation-${Date.now()}`;
    const store = new SessionIndexStore(env.DB);

    await expect(
      store.create({
        id: sessionId,
        title: null,
        repoOwner: null,
        repoName: null,
        model: "openai/gpt-5.2",
        reasoningEffort: null,
        baseBranch: null,
        status: "created",
        ownerTeamId: "team-1",
        automationId: "automation-1",
        visibility: "workspace",
        userId: "user-1",
        createdAt: 1,
        updatedAt: 1,
        providerAuth: [
          { provider: "anthropic", authMode: "api_key", selectionSource: "api_key_fallback" },
          {
            provider: "openai",
            authMode: "provider_account",
            providerAccountId: FIRST_ACCOUNT_ID,
            selectionSource: "user_default",
          },
          { provider: "xai", authMode: "api_key", selectionSource: "api_key_fallback" },
        ],
      })
    ).rejects.toBeInstanceOf(TeamAutomationSubscriptionError);
    await expect(store.get(sessionId)).resolves.toBeNull();
  });
});
