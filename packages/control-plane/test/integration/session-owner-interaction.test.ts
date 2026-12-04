/**
 * Everyone who can read a session can still read it, but only its owner can interact with it:
 * prompt it, open its sandbox, stop it, or archive it. Administrators and workspace Owners get no
 * exception, in every enforcement mode. On a team-owned automation's run, every current member of
 * the owning team may interact as well.
 */

import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SessionModelProviderAuthInput } from "../../src/model-provider-accounts/provider-auth-contracts";
import { TeamMembershipStore } from "../../src/db/team-memberships";
import { TeamStore } from "../../src/db/teams";
import { cleanD1Tables } from "./cleanup";
import { initSession, queryDO, routeRequest, serviceRequestHeaders } from "./helpers";

const BASE = "https://test.local";
const OWNER = { userId: "a".repeat(32), role: "member" } as const;
const MEMBER = { userId: "b".repeat(32), role: "member" } as const;
const ADMIN = { userId: "c".repeat(32), role: "administrator" } as const;
const WORKSPACE_OWNER = { userId: "e".repeat(32), role: "owner" } as const;
const ACCOUNT_ID = "d".repeat(32);
const REFUSAL = "Only Ada Owner can steer this session. Start your own.";
const SANDBOX_FIELDS = ["codeServerUrl", "sandboxDashboardUrl", "vncUrl", "ttydUrl", "tunnelUrls"];
const MODES = ["off", "shadow", "on"] as const;

type Caller = { userId: string; role: "owner" | "administrator" | "member" };
type Mode = (typeof MODES)[number];

async function call(
  path: string,
  as: Caller,
  mode: Mode,
  init: { method?: "GET" | "POST"; body?: unknown } = {}
) {
  const url = `${BASE}${path}`;
  const method = init.method ?? "GET";
  const body = init.body === undefined ? undefined : JSON.stringify(init.body);
  return routeRequest(
    new Request(url, {
      method,
      body,
      headers: await serviceRequestHeaders(url, { method, body, as }),
    }),
    { ...env, TEAMS_ENFORCEMENT: mode },
    createExecutionContext()
  );
}

const prompt = (id: string, as: Caller, mode: Mode) =>
  call(`/sessions/${id}/prompt`, as, mode, { method: "POST", body: { content: "Keep going" } });

/** Every interaction a non-owner is refused, keyed by what it does. */
const INTERACTIONS = {
  prompt,
  sandboxAccess: (id: string, as: Caller, mode: Mode) =>
    call(`/sessions/${id}/sandbox-access`, as, mode),
  tunnelUrls: (id: string, as: Caller, mode: Mode) => call(`/sessions/${id}/tunnel-urls`, as, mode),
  stop: (id: string, as: Caller, mode: Mode) =>
    call(`/sessions/${id}/stop`, as, mode, { method: "POST" }),
  archive: (id: string, as: Caller, mode: Mode) =>
    call(`/sessions/${id}/archive`, as, mode, { method: "POST" }),
};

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

async function readySession(openai: "provider_account" | "api_key" = "api_key") {
  // Sign everyone in first: signing in resets a display name, and the account names its owner.
  for (const as of [OWNER, MEMBER, ADMIN, WORKSPACE_OWNER]) {
    await serviceRequestHeaders(`${BASE}/`, { as });
  }
  await env.DB.prepare("UPDATE users SET display_name = 'Ada Owner' WHERE id = ?")
    .bind(OWNER.userId)
    .run();
  if (openai === "provider_account") {
    await env.DB.prepare(
      `INSERT INTO model_provider_accounts
         (id, provider, display_name, status, owner_user_id, created_by, created_at, updated_at)
       VALUES (?, 'openai', 'Ada ChatGPT', 'active', ?, ?, 1, 1)`
    )
      .bind(ACCOUNT_ID, OWNER.userId, OWNER.userId)
      .run();
  }
  const { sessionName, stub } = await initSession({
    sessionName: `owner-interaction-${crypto.randomUUID()}`,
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
  return { sessionName, stub };
}

async function expectReadOnly(sessionName: string, as: Caller, mode: Mode, reason: string) {
  const snapshot = await call(`/sessions/${sessionName}`, as, mode);
  expect(snapshot.status).toBe(200);
  const body = await snapshot.json();
  expect(body).toHaveProperty("session.capabilities.canRead", true);
  for (const capability of ["canCollaborate", "canManageLifecycle", "canSandbox"]) {
    expect(body).toHaveProperty(`session.capabilities.${capability}`, false);
  }
  expect(body).toHaveProperty("session.interactionRestriction", reason);
  for (const field of SANDBOX_FIELDS) expect(body).not.toHaveProperty(`session.${field}`);
}

describe("interaction with a session is its owner's", () => {
  beforeEach(cleanD1Tables);
  afterEach(cleanD1Tables);

  it.each(MODES)(
    "lets everyone else read but refuses every interaction in %s mode, admins included",
    async (mode) => {
      const { sessionName } = await readySession();

      for (const as of [MEMBER, ADMIN, WORKSPACE_OWNER]) {
        for (const [name, interact] of Object.entries(INTERACTIONS)) {
          const refused = await interact(sessionName, as, mode);
          expect(refused.status, `${name} as ${as.role}`).toBe(403);
          await expect(refused.json()).resolves.toEqual({
            error: REFUSAL,
            code: "session_action_denied",
            reason_code: "not_session_owner",
          });
        }
        await expectReadOnly(sessionName, as, mode, REFUSAL);
      }
    }
  );

  it.each(MODES)("lets the owner interact in %s mode", async (mode) => {
    const { sessionName } = await readySession();

    const access = await INTERACTIONS.sandboxAccess(sessionName, OWNER, mode);
    expect(access.status).toBe(200);
    expect(await access.json()).toMatchObject({
      tunnelUrls: { "3000": "https://app.example.test" },
    });
    expect((await INTERACTIONS.tunnelUrls(sessionName, OWNER, mode)).status).toBe(200);

    const body = await (await call(`/sessions/${sessionName}`, OWNER, mode)).json();
    expect(body).toHaveProperty("session.capabilities.canCollaborate", true);
    expect(body).toHaveProperty("session.capabilities.canSandbox", true);
    expect(body).toHaveProperty("session.interactionRestriction", null);
    expect(body).toHaveProperty("session.ttydUrl", "https://terminal.example.test");

    expect((await prompt(sessionName, OWNER, mode)).status).toBe(200);
    expect((await INTERACTIONS.stop(sessionName, OWNER, mode)).status).not.toBe(403);
    expect((await INTERACTIONS.archive(sessionName, OWNER, mode)).status).not.toBe(403);
  });

  it("holds the same rule on a session that runs on the owner's subscription", async () => {
    const { sessionName } = await readySession("provider_account");

    for (const as of [MEMBER, ADMIN]) {
      expect((await prompt(sessionName, as, "on")).status).toBe(403);
      expect((await INTERACTIONS.sandboxAccess(sessionName, as, "on")).status).toBe(403);
      await expectReadOnly(sessionName, as, "on", REFUSAL);
    }
    expect((await INTERACTIONS.sandboxAccess(sessionName, OWNER, "on")).status).toBe(200);
  });

  describe("on a team-owned automation's run", () => {
    async function teamRun(openai: "provider_account" | "api_key" = "api_key") {
      const { sessionName, stub } = await readySession(openai);
      const team = await new TeamStore(env.DB).create({
        slug: `owners-${crypto.randomUUID()}`,
        name: "Owners",
        joinPolicy: "invite_only",
      });
      const memberships = new TeamMembershipStore(env.DB);
      await memberships.add(team.id, OWNER.userId);
      await memberships.add(team.id, MEMBER.userId);
      await env.DB.prepare(
        "UPDATE sessions SET owner_team_id = ?, automation_id = 'automation-team' WHERE id = ?"
      )
        .bind(team.id, sessionName)
        .run();
      return { sessionName, stub };
    }

    it.each(MODES)("lets a member of the owning team interact in %s mode", async (mode) => {
      const { sessionName } = await teamRun();

      expect((await INTERACTIONS.sandboxAccess(sessionName, MEMBER, mode)).status).toBe(200);
      expect((await INTERACTIONS.tunnelUrls(sessionName, MEMBER, mode)).status).toBe(200);
      expect((await prompt(sessionName, MEMBER, mode)).status).toBe(200);
      const body = await (await call(`/sessions/${sessionName}`, MEMBER, mode)).json();
      expect(body).toHaveProperty("session.capabilities.canCollaborate", true);
      expect(body).toHaveProperty("session.interactionRestriction", null);
    });

    it.each(MODES)(
      "refuses someone outside the owning team in %s mode, an admin included",
      async (mode) => {
        const { sessionName } = await teamRun();

        for (const as of [ADMIN, WORKSPACE_OWNER]) {
          // Team-owned actions already require membership, so that refusal comes first.
          for (const [name, interact] of Object.entries(INTERACTIONS)) {
            const refused = await interact(sessionName, as, mode);
            expect(refused.status, `${name} as ${as.role}`).toBe(403);
            await expect(refused.json()).resolves.toMatchObject({ reason_code: "not_member" });
          }
          const snapshot = await call(`/sessions/${sessionName}`, as, mode);
          expect(snapshot.status).toBe(200);
          const body = await snapshot.json();
          expect(body).toHaveProperty("session.capabilities.canRead", true);
          expect(body).toHaveProperty("session.capabilities.canCollaborate", false);
          expect(body).toHaveProperty("session.capabilities.canSandbox", false);
        }
      }
    );
    describe("bound to its owner's subscription account", () => {
      // Team automations run on API keys only; such a run predates that rule and the migration
      // removes it. Until then it is its owner's alone, so no teammate rides the owner's seat.
      it.each(MODES)("refuses a member of the owning team in %s mode", async (mode) => {
        const { sessionName } = await teamRun("provider_account");

        for (const [name, interact] of Object.entries(INTERACTIONS)) {
          const refused = await interact(sessionName, MEMBER, mode);
          expect(refused.status, name).toBe(403);
          await expect(refused.json()).resolves.toEqual({
            error: REFUSAL,
            code: "session_action_denied",
            reason_code: "not_session_owner",
          });
        }
        await expectReadOnly(sessionName, MEMBER, mode, REFUSAL);
      });

      it("refuses the member's prompt inside the session too", async () => {
        const { stub } = await teamRun("provider_account");

        const refused = await stub.fetch("http://internal/internal/prompt", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            content: "Use the owner's seat",
            authorId: MEMBER.userId,
            canonicalUserId: MEMBER.userId,
            source: "web",
          }),
        });

        expect(refused.status).toBe(403);
        await expect(refused.json()).resolves.toMatchObject({ error: REFUSAL });
        expect(await queryDO(stub, "SELECT id FROM messages")).toEqual([]);
      });

      it("still lets its owner open the sandbox", async () => {
        const { sessionName } = await teamRun("provider_account");

        expect((await INTERACTIONS.sandboxAccess(sessionName, OWNER, "on")).status).toBe(200);
      });
    });
  });
});
