/**
 * An automation pinned to its owner's subscription account through the deployed Worker against
 * real D1: like one that selects a personal MCP server, only its owner may edit or pin it, and its
 * executor cannot change while it is pinned.
 */

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AutomationStore } from "../../src/db/automation-store";
import { cleanD1Tables } from "./cleanup";
import { seedActiveUser, serviceFetch } from "./helpers";

const BASE = "https://cp.test";
const OWNER = "77777777777777777777777777777777";
const ADMIN = "99999999999999999999999999999999";
const OWNER_ACCOUNT = "a".repeat(32);
const ADMIN_ACCOUNT = "b".repeat(32);

function asUser(userId: string, path: string, init: { method?: string; body?: unknown } = {}) {
  return serviceFetch(`${BASE}${path}`, {
    method: init.method ?? "GET",
    as: { userId, role: userId === ADMIN ? "administrator" : "member" },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}

async function seedAccount(id: string, ownerUserId: string) {
  await env.DB.prepare(
    `INSERT INTO model_provider_accounts
       (id, provider, display_name, status, owner_user_id, created_by, created_at, updated_at)
     VALUES (?, 'openai', ?, 'active', ?, ?, 1, 1)`
  )
    .bind(id, `ChatGPT ${id.slice(0, 4)}`, ownerUserId, ownerUserId)
    .run();
}

async function saveAutomation(id: string, userId: string, pinnedAccountId?: string) {
  await env.DB.prepare(
    `INSERT INTO automations
       (id, name, instructions, schedule_cron, model, created_by, user_id, created_at, updated_at)
     VALUES (?, ?, 'Run tests', '0 9 * * *', 'anthropic/claude-sonnet-4-6', ?, ?, 1, 1)`
  )
    .bind(id, id, userId, userId)
    .run();
  if (!pinnedAccountId) return;
  await env.DB.prepare(
    `INSERT INTO automation_model_provider_auth
       (automation_id, provider, auth_mode, provider_account_id, created_at, updated_at)
     VALUES (?, 'openai', 'provider_account', ?, 1, 1)`
  )
    .bind(id, pinnedAccountId)
    .run();
}

function pinTo(accountId: string) {
  return { providerSelections: { openai: { mode: "provider_account", accountId } } };
}

async function expectRefusal(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  await expect(response.json()).resolves.toMatchObject({ code });
}

beforeEach(async () => {
  await cleanD1Tables();
  for (const userId of [OWNER, ADMIN]) await seedActiveUser(userId);
  await env.DB.prepare(
    "UPDATE user_role_assignments SET role_id = 'role_builtin_administrator' WHERE user_id = ?"
  )
    .bind(ADMIN)
    .run();
  await seedAccount(OWNER_ACCOUNT, OWNER);
  await seedAccount(ADMIN_ACCOUNT, ADMIN);
});
afterEach(cleanD1Tables);

describe("the owner lock on a pinned automation", () => {
  it("refuses an administrator's edit while pinned; pause stays open and the owner may edit", async () => {
    await saveAutomation("auto-pinned", OWNER, OWNER_ACCOUNT);

    await expectRefusal(
      await asUser(ADMIN, "/automations/auto-pinned", {
        method: "PUT",
        body: { instructions: "Do something else" },
      }),
      403,
      "automation_owner_locked"
    );
    await expectRefusal(
      await asUser(ADMIN, "/automations/auto-pinned", {
        method: "PUT",
        body: { providerSelections: { openai: { mode: "api_key" } } },
      }),
      403,
      "automation_owner_locked"
    );
    expect(await new AutomationStore(env.DB).getById("auto-pinned")).toMatchObject({
      instructions: "Run tests",
    });

    expect((await asUser(ADMIN, "/automations/auto-pinned/pause", { method: "POST" })).status).toBe(
      200
    );
    expect(
      (
        await asUser(OWNER, "/automations/auto-pinned", {
          method: "PUT",
          body: { instructions: "Run the owner's tests" },
        })
      ).status
    ).toBe(200);
  });

  it("lets an administrator edit an unpinned automation, but not pin any account to it", async () => {
    await saveAutomation("auto-open", OWNER);

    expect(
      (
        await asUser(ADMIN, "/automations/auto-open", {
          method: "PUT",
          body: { instructions: "Admin's instructions" },
        })
      ).status
    ).toBe(200);
    // Neither the owner's account nor the administrator's own: a pin is the owner's own act.
    for (const accountId of [OWNER_ACCOUNT, ADMIN_ACCOUNT]) {
      await expectRefusal(
        await asUser(ADMIN, "/automations/auto-open", { method: "PUT", body: pinTo(accountId) }),
        403,
        "provider_account_owner_only"
      );
    }
    const pins = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM automation_model_provider_auth WHERE automation_id = ?"
    )
      .bind("auto-open")
      .first<{ count: number }>();
    expect(pins?.count).toBe(0);

    expect(
      (await asUser(OWNER, "/automations/auto-open", { method: "PUT", body: pinTo(OWNER_ACCOUNT) }))
        .status
    ).toBe(200);
  });

  it("refuses to change the executor while an account is pinned", async () => {
    await saveAutomation("auto-handoff", OWNER, OWNER_ACCOUNT);

    await expectRefusal(
      await asUser(ADMIN, "/automations/auto-handoff", {
        method: "PATCH",
        body: { userId: ADMIN },
      }),
      403,
      "automation_owner_locked"
    );
    expect((await new AutomationStore(env.DB).getById("auto-handoff"))?.user_id).toBe(OWNER);

    await saveAutomation("auto-plain", OWNER);
    expect(
      (await asUser(ADMIN, "/automations/auto-plain", { method: "PATCH", body: { userId: ADMIN } }))
        .status
    ).toBe(200);
  });
});
