/**
 * A session accepts prompts only from its owner, through the public prompt route against real D1
 * and the session Durable Object, whether it runs on the owner's subscription or on API keys.
 */

import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleControlPlaneHttp } from "../../src/cloudflare/http-host";
import { createCloudflareEnv } from "../../src/cloudflare/platform";
import { cleanD1Tables } from "./cleanup";
import { initSession, serviceRequestHeaders } from "./helpers";

const OWNER = { userId: "a".repeat(32), role: "member" } as const;
const COLLABORATOR = { userId: "c".repeat(32), role: "member" } as const;
const ACCOUNT_ID = "d".repeat(32);

/** Call after the owner has signed in once: signing in resets the display name. */
async function seedOwnersAccount() {
  await env.DB.prepare("UPDATE users SET display_name = 'Ada Owner' WHERE id = ?")
    .bind(OWNER.userId)
    .run();
  await env.DB.prepare(
    `INSERT INTO model_provider_accounts
       (id, provider, display_name, status, owner_user_id, created_by, created_at, updated_at)
     VALUES (?, 'openai', 'Ada ChatGPT', 'active', ?, ?, 1, 1)`
  )
    .bind(ACCOUNT_ID, OWNER.userId, OWNER.userId)
    .run();
}

const ownersAccountAuth = [
  {
    provider: "openai" as const,
    authMode: "provider_account" as const,
    providerAccountId: ACCOUNT_ID,
    selectionSource: "explicit",
  },
  { provider: "xai" as const, authMode: "api_key" as const, selectionSource: "explicit" },
  { provider: "anthropic" as const, authMode: "api_key" as const, selectionSource: "explicit" },
];

async function prompt(sessionName: string, caller: { userId: string; role: "member" }) {
  const url = `https://cp.test/sessions/${sessionName}/prompt`;
  const body = JSON.stringify({ content: "Keep going" });
  const headers = await serviceRequestHeaders(url, { method: "POST", body, as: caller });
  return handleControlPlaneHttp(
    new Request(url, { method: "POST", headers, body }),
    createCloudflareEnv(env),
    createExecutionContext()
  );
}

describe("prompts to someone else's session", () => {
  beforeEach(cleanD1Tables);
  afterEach(cleanD1Tables);

  it("refuses anyone but the owner of a session on their account, without naming it", async () => {
    const sessionName = `owner-only-${crypto.randomUUID()}`;
    // Sign the owner in first, so their user row exists before the account names its owner.
    await serviceRequestHeaders("https://cp.test/", { as: OWNER });
    await seedOwnersAccount();
    await initSession({ sessionName, userId: OWNER.userId, providerAuth: ownersAccountAuth });

    const refused = await prompt(sessionName, COLLABORATOR);

    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toEqual({
      error: "Only Ada Owner can steer this session. Start your own.",
      code: "session_action_denied",
      reason_code: "not_session_owner",
    });

    const allowed = await prompt(sessionName, OWNER);
    expect(allowed.status).toBe(200);
  });

  it("refuses anyone but the owner of a session on API keys too", async () => {
    const sessionName = `api-key-${crypto.randomUUID()}`;
    await serviceRequestHeaders("https://cp.test/", { as: OWNER });
    await initSession({
      sessionName,
      userId: OWNER.userId,
      providerAuth: ownersAccountAuth.map(({ provider }) => ({
        provider,
        authMode: "api_key" as const,
        selectionSource: "explicit",
      })),
    });

    const refused = await prompt(sessionName, COLLABORATOR);

    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toMatchObject({ reason_code: "not_session_owner" });
    expect((await prompt(sessionName, OWNER)).status).toBe(200);
  });
});
