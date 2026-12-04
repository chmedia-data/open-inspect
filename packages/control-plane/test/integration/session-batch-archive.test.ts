import { createExecutionContext, env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessionBatchArchiveResponseSchema } from "@open-inspect/shared/types/session-archive";
import { cleanD1Tables } from "./cleanup";
import {
  initSession,
  queryDO,
  routeRequest,
  seedMessage,
  serviceFetch,
  serviceRequestHeaders,
  waitForSandboxStatus,
} from "./helpers";

const USER_ID = "11111111111111111111111111111111";
const URL = "https://cp.test/sessions/batch-archive";
const post = (sessionIds: string[]) =>
  serviceFetch(URL, {
    method: "POST",
    body: JSON.stringify({ sessionIds }),
    initialUserRole: "administrator",
  });

beforeEach(cleanD1Tables);
afterEach(cleanD1Tables);

describe("session batch archive", () => {
  it("denies anonymous and service callers", async () => {
    expect((await SELF.fetch(URL, { method: "POST", body: "{}" })).status).toBe(401);
    expect(
      (await serviceFetch(URL, { method: "POST", body: "{}", service: "slack-bot" })).status
    ).toBe(403);
  });

  it("audits member denial and grants/revokes bulk access using the current role", async () => {
    const member = () =>
      serviceFetch(URL, {
        method: "POST",
        body: JSON.stringify({ sessionIds: ["missing"] }),
        initialUserRole: "member",
      });
    expect((await member()).status).toBe(403);
    const audit = await env.DB.prepare(
      "SELECT action, operation_result FROM authorization_audit_events WHERE resource_id = ?"
    )
      .bind("/sessions/batch-archive")
      .all();
    expect(audit.results).toEqual([
      { action: "authorization.request_denied", operation_result: "denied" },
    ]);
    await env.DB.prepare("UPDATE user_role_assignments SET role_id = ? WHERE user_id = ?")
      .bind("role_builtin_administrator", USER_ID)
      .run();
    const allowed = await member();
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual({
      results: [],
      skipped: [{ sessionId: "missing", reason: "not_found" }],
    });
    await env.DB.prepare("UPDATE user_role_assignments SET role_id = ? WHERE user_id = ?")
      .bind("role_builtin_member", USER_ID)
      .run();
    expect((await member()).status).toBe(403);
  });

  it.each([
    {},
    { sessionIds: [] },
    { sessionIds: ["one", "one"] },
    { sessionIds: ["one"], userId: USER_ID },
    { cursor: "100:0:" },
  ])("rejects invalid selection without archiving anything: %j", async (body) => {
    const response = await serviceFetch(URL, { method: "POST", body: JSON.stringify(body) });
    expect(response.status).toBe(400);
  });

  it("uses the canonical archive operation, reports mixed outcomes, and supports targeted retries", async () => {
    const ready = await initSession({ userId: USER_ID });
    const cancelled = await initSession({ userId: USER_ID });
    const queued = await initSession({ userId: USER_ID });
    // Archiving is the owner's alone: an administrator's bulk selection skips someone else's session.
    const othersSession = await initSession({ userId: "other-owner" });
    for (const session of [ready, cancelled, queued, othersSession])
      await waitForSandboxStatus(session.stub, "failed");
    await queryDO(cancelled.stub, "UPDATE session SET status = 'cancelled'");
    const [participant] = await queryDO<{ id: string }>(
      queued.stub,
      "SELECT id FROM participants LIMIT 1"
    );
    await seedMessage(queued.stub, {
      id: "pending",
      authorId: participant.id,
      content: "work",
      source: "web",
      status: "pending",
      createdAt: Date.now(),
    });
    const ids = [
      ready.sessionName,
      "missing",
      cancelled.sessionName,
      queued.sessionName,
      othersSession.sessionName,
    ];
    const response = await post(ids);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(sessionBatchArchiveResponseSchema.parse(await response.json())).toEqual({
      results: [
        { sessionId: ready.sessionName, outcome: "archived" },
        { sessionId: cancelled.sessionName, outcome: "skipped_cancelled" },
        { sessionId: queued.sessionName, outcome: "skipped_queued_work" },
      ],
      skipped: [
        { sessionId: "missing", reason: "not_found" },
        { sessionId: othersSession.sessionName, reason: "missing_permission" },
      ],
    });
    expect(
      await queryDO<{ status: string }>(othersSession.stub, "SELECT status FROM session")
    ).not.toEqual([{ status: "archived" }]);
    expect(await (await post([ready.sessionName])).json()).toEqual({
      results: [{ sessionId: ready.sessionName, outcome: "already_archived" }],
      skipped: [],
    });
  });

  it.each(["active", "completed"])(
    "repairs a stale %s projection without rewriting activity",
    async (status) => {
      const { stub, sessionName } = await initSession({ userId: USER_ID });
      await waitForSandboxStatus(stub, "failed");
      expect(
        (await stub.fetch("http://internal/internal/archive", { method: "POST" })).status
      ).toBe(200);
      const touchedAt = Date.now() + 60_000;
      // A stale delivery carries an older lifecycle revision, independently of activity.
      await env.DB.prepare(
        "UPDATE sessions SET status = ?, updated_at = ?, status_revision = 0 WHERE id = ?"
      )
        .bind(status, touchedAt, sessionName)
        .run();
      const response = await post([sessionName]);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        results: [{ sessionId: sessionName, outcome: "already_archived" }],
        skipped: [],
      });
      expect(
        await env.DB.prepare("SELECT status, updated_at FROM sessions WHERE id = ?")
          .bind(sessionName)
          .first()
      ).toEqual({ status: "archived", updated_at: touchedAt });
    }
  );

  it("does not report successful archiving when the index row is missing", async () => {
    const { stub, sessionName } = await initSession();
    await waitForSandboxStatus(stub, "failed");
    await env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(sessionName).run();
    expect(await (await post([sessionName])).json()).toEqual({
      results: [],
      skipped: [{ sessionId: sessionName, reason: "not_found" }],
    });
  });

  it("refuses single-session archiving to a member who does not own the session and lets its owner archive", async () => {
    await env.DB.prepare(
      "INSERT INTO users (id, display_name, created_at, updated_at) VALUES (?, ?, 1, 1)"
    )
      .bind("other-owner", "Other Owner")
      .run();
    const { stub, sessionName } = await initSession({ userId: "other-owner" });
    await waitForSandboxStatus(stub, "failed");
    const participants = await queryDO<{ user_id: string }>(
      stub,
      "SELECT user_id FROM participants"
    );
    expect(participants.map((p) => p.user_id)).not.toContain(USER_ID);
    const archiveUrl = `https://cp.test/sessions/${sessionName}/archive`;
    const refused = await serviceFetch(archiveUrl, {
      method: "POST",
      body: "{}",
      initialUserRole: "member",
    });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({
      error: "Only Other Owner can steer this session. Start your own.",
      code: "session_action_denied",
      reason_code: "not_session_owner",
    });
    expect(await queryDO<{ status: string }>(stub, "SELECT status FROM session")).not.toEqual([
      { status: "archived" },
    ]);
    const owned = await initSession({ userId: USER_ID });
    await waitForSandboxStatus(owned.stub, "failed");
    const allowed = await serviceFetch(`https://cp.test/sessions/${owned.sessionName}/archive`, {
      method: "POST",
      body: "{}",
      initialUserRole: "member",
    });
    expect(allowed.status).toBe(200);
  });
  it.each(["off", "shadow", "on"] as const)(
    "skips someone else's session for a role that may bulk-archive but not manage sessions in %s mode",
    async (mode) => {
      const caller = { userId: "b".repeat(32), role: "member" } as const;
      const bulkArchive = (sessionIds: string[]) =>
        (async () => {
          const body = JSON.stringify({ sessionIds });
          return routeRequest(
            new Request(URL, {
              method: "POST",
              body,
              headers: await serviceRequestHeaders(URL, { method: "POST", body, as: caller }),
            }),
            { ...env, TEAMS_ENFORCEMENT: mode },
            createExecutionContext()
          );
        })();
      // Sign the caller in, then give them a role with bulk archive but no session lifecycle.
      await serviceRequestHeaders(URL, { as: caller });
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO roles (id, name, normalized_name, is_system) VALUES ('bulk-archiver', 'Bulk archiver', 'bulk archiver', 0)"
        ),
        env.DB.prepare(
          "INSERT INTO role_permissions (role_id, permission_id) VALUES ('bulk-archiver', 'sessions.bulk_archive'), ('bulk-archiver', 'sessions.read')"
        ),
        env.DB.prepare(
          "UPDATE user_role_assignments SET role_id = 'bulk-archiver' WHERE user_id = ?"
        ).bind(caller.userId),
      ]);
      const others = await initSession({ userId: "other-owner" });
      const own = await initSession({ userId: caller.userId });
      for (const session of [others, own]) await waitForSandboxStatus(session.stub, "failed");

      const response = await bulkArchive([others.sessionName, own.sessionName]);

      expect(response.status).toBe(200);
      // Only enforcement on also requires session lifecycle for the caller's own session.
      expect(await response.json()).toEqual(
        mode === "on"
          ? {
              results: [],
              skipped: [
                { sessionId: others.sessionName, reason: "missing_permission" },
                { sessionId: own.sessionName, reason: "missing_permission" },
              ],
            }
          : {
              results: [{ sessionId: own.sessionName, outcome: "archived" }],
              skipped: [{ sessionId: others.sessionName, reason: "missing_permission" }],
            }
      );
      expect(
        await queryDO<{ status: string }>(others.stub, "SELECT status FROM session")
      ).not.toEqual([{ status: "archived" }]);
    }
  );
});
