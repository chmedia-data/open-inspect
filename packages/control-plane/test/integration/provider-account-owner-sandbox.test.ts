/**
 * A session that runs on a subscription account opens its sandbox (terminal, editor, tunnels)
 * only to the account's owner, admins included, in every enforcement mode. The sandbox's shell
 * can read the session's credentials, so anyone else could take the owner's subscription with it.
 * Sessions on API keys keep the ordinary sandbox rules.
 */

import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SessionModelProviderAuthInput } from "../../src/model-provider-accounts/provider-auth-contracts";
import { cleanD1Tables } from "./cleanup";
import { initSession, queryDO, routeRequest, serviceRequestHeaders } from "./helpers";

const BASE = "https://test.local";
const OWNER = { userId: "a".repeat(32), role: "member" } as const;
const MEMBER = { userId: "b".repeat(32), role: "member" } as const;
const ADMIN = { userId: "c".repeat(32), role: "administrator" } as const;
const WORKSPACE_OWNER = { userId: "e".repeat(32), role: "owner" } as const;
const ACCOUNT_ID = "d".repeat(32);
const REFUSAL =
  "This session runs on a personal ChatGPT account. Only its owner can open the sandbox terminal and editor.";
const SANDBOX_FIELDS = ["codeServerUrl", "sandboxDashboardUrl", "vncUrl", "ttydUrl", "tunnelUrls"];

type Caller = { userId: string; role: "owner" | "administrator" | "member" };

async function get(path: string, as: Caller, mode: "off" | "shadow" | "on") {
  const url = `${BASE}${path}`;
  return routeRequest(
    new Request(url, { headers: await serviceRequestHeaders(url, { as }) }),
    { ...env, TEAMS_ENFORCEMENT: mode },
    createExecutionContext()
  );
}

async function seedOwnersAccount() {
  await env.DB.prepare(
    `INSERT INTO model_provider_accounts
       (id, provider, display_name, status, owner_user_id, created_by, created_at, updated_at)
     VALUES (?, 'openai', 'Owner ChatGPT', 'active', ?, ?, 1, 1)`
  )
    .bind(ACCOUNT_ID, OWNER.userId, OWNER.userId)
    .run();
}

function providerAuth(openai: "provider_account" | "api_key"): SessionModelProviderAuthInput[] {
  return [
    openai === "provider_account"
      ? {
          provider: "openai",
          authMode: "provider_account",
          providerAccountId: ACCOUNT_ID,
          selectionSource: "explicit",
        }
      : { provider: "openai", authMode: "api_key", selectionSource: "explicit" },
    { provider: "xai", authMode: "api_key", selectionSource: "explicit" },
    { provider: "anthropic", authMode: "api_key", selectionSource: "explicit" },
  ];
}

async function readySession(openai: "provider_account" | "api_key") {
  // Sign the owner in first, so their user row exists before the account names its owner.
  await serviceRequestHeaders(`${BASE}/`, { as: OWNER });
  if (openai === "provider_account") await seedOwnersAccount();
  const { sessionName, stub } = await initSession({
    sessionName: `owner-sandbox-${crypto.randomUUID()}`,
    userId: OWNER.userId,
    providerAuth: providerAuth(openai),
  });
  await queryDO(
    stub,
    "UPDATE sandbox SET status = 'ready', code_server_url = ?, vnc_url = ?, ttyd_url = ?, tunnel_urls = ?, modal_object_id = ?",
    "https://code.example.test",
    "https://vnc.example.test",
    "https://terminal.example.test",
    JSON.stringify({ "3000": "https://app.example.test" }),
    "owner-sandbox"
  );
  return sessionName;
}

describe("sandbox access on a session bound to a subscription account", () => {
  beforeEach(cleanD1Tables);
  afterEach(cleanD1Tables);

  it.each(["off", "shadow", "on"] as const)(
    "refuses everyone but the account's owner in %s mode, admins included",
    async (mode) => {
      const sessionName = await readySession("provider_account");

      for (const as of [MEMBER, ADMIN, WORKSPACE_OWNER]) {
        for (const path of ["sandbox-access", "tunnel-urls"]) {
          const refused = await get(`/sessions/${sessionName}/${path}`, as, mode);
          expect(refused.status).toBe(403);
          await expect(refused.json()).resolves.toEqual({
            error: REFUSAL,
            code: "session_action_denied",
            reason_code: "provider_account_owner_only",
          });
        }

        const snapshot = await get(`/sessions/${sessionName}`, as, mode);
        expect(snapshot.status).toBe(200);
        const body = await snapshot.json();
        expect(body).toHaveProperty("session.capabilities.canRead", true);
        expect(body).toHaveProperty("session.capabilities.canSandbox", false);
        expect(body).toHaveProperty("session.sandboxRestriction", REFUSAL);
        for (const field of SANDBOX_FIELDS) expect(body).not.toHaveProperty(`session.${field}`);
      }
    }
  );

  it.each(["off", "shadow", "on"] as const)(
    "opens the sandbox to the account's owner in %s mode",
    async (mode) => {
      const sessionName = await readySession("provider_account");

      const access = await get(`/sessions/${sessionName}/sandbox-access`, OWNER, mode);
      expect(access.status).toBe(200);
      expect(await access.json()).toMatchObject({
        tunnelUrls: { "3000": "https://app.example.test" },
      });
      expect((await get(`/sessions/${sessionName}/tunnel-urls`, OWNER, mode)).status).toBe(200);

      const body = await (await get(`/sessions/${sessionName}`, OWNER, mode)).json();
      expect(body).toHaveProperty("session.capabilities.canSandbox", true);
      expect(body).toHaveProperty("session.sandboxRestriction", null);
      expect(body).toHaveProperty("session.ttydUrl", "https://terminal.example.test");
    }
  );

  it("keeps a session on API keys open to other members", async () => {
    const sessionName = await readySession("api_key");

    for (const as of [MEMBER, ADMIN]) {
      expect((await get(`/sessions/${sessionName}/sandbox-access`, as, "on")).status).toBe(200);
      const body = await (await get(`/sessions/${sessionName}`, as, "on")).json();
      expect(body).toHaveProperty("session.capabilities.canSandbox", true);
      expect(body).toHaveProperty("session.sandboxRestriction", null);
      expect(body).toHaveProperty("session.codeServerUrl", "https://code.example.test");
    }
  });
});
