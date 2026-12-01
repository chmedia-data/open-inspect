import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionDO } from "../../src/cloudflare/durable-object";
import { SandboxProviderError, type SandboxProvider } from "../../src/sandbox/provider";
import { cleanD1Tables } from "./cleanup";
import { initSession, queryDO } from "./helpers";
import { componentsOf, runInSessionDO } from "./session-do-access";

const IMAGE_MISSING = "Docker Engine POST failed (HTTP 404)";
const REASON = `The sandbox could not start: ${IMAGE_MISSING}`;

beforeEach(cleanD1Tables);
afterEach(async () => {
  vi.restoreAllMocks();
  await cleanD1Tables();
});

/** Replaces provider launches on the live DO; `fail` decides each attempt. */
async function stubLaunches(
  stub: DurableObjectStub,
  fail: () => SandboxProviderError | null
): Promise<{ attempts: () => Promise<number> }> {
  await runInSessionDO(stub, (instance: SessionDO) => {
    const provider: SandboxProvider = componentsOf(instance).sandboxProvider;
    vi.spyOn(provider, "createSandbox").mockImplementation(async (config) => {
      const error = fail();
      if (error) throw error;
      return {
        sandboxId: config.sandboxId,
        providerObjectId: "launched-object",
        createdAt: Date.now(),
        lifetime: { kind: "none", observedAtMs: Date.now() },
      };
    });
  });
  return {
    attempts: () =>
      runInSessionDO(
        stub,
        (instance: SessionDO) =>
          vi.mocked(componentsOf(instance).sandboxProvider.createSandbox).mock.calls.length
      ),
  };
}

async function enqueue(stub: DurableObjectStub, content: string): Promise<string> {
  const response = await stub.fetch("http://internal/internal/prompt", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content, authorId: "user-1", source: "web" }),
  });
  expect(response.status).toBe(200);
  return (await response.json<{ messageId: string }>()).messageId;
}

async function listMessages(stub: DurableObjectStub) {
  const response = await stub.fetch("http://internal/internal/messages");
  expect(response.status).toBe(200);
  return (
    await response.json<{
      messages: Array<{ id: string; status: string; errorMessage?: string }>;
    }>()
  ).messages;
}

describe("a sandbox that cannot start", () => {
  it("fails the waiting prompt with a visible reason instead of leaving it pending", async () => {
    const { stub } = await initSession();
    await stubLaunches(stub, () => new SandboxProviderError(IMAGE_MISSING, "permanent"));

    const messageId = await enqueue(stub, "Fix the flaky test");

    await vi.waitFor(
      async () =>
        expect(await listMessages(stub)).toContainEqual(
          expect.objectContaining({ id: messageId, status: "failed", errorMessage: REASON })
        ),
      { timeout: 5_000 }
    );
    // The timeline carries the prompt and why it failed, for the web UI and
    // for get_session_events.
    const events = await queryDO<{ type: string; data: string }>(
      stub,
      "SELECT type, data FROM events WHERE message_id = ? ORDER BY timeline_sequence",
      messageId
    );
    expect(events.map((event) => event.type)).toEqual(["user_message", "execution_complete"]);
    expect(JSON.parse(events[0].data)).toMatchObject({ content: "Fix the flaky test" });
    expect(JSON.parse(events[1].data)).toMatchObject({ success: false, error: REASON });
    expect(
      await queryDO<{ status: string; last_spawn_error: string | null }>(
        stub,
        "SELECT status, last_spawn_error FROM sandbox"
      )
    ).toEqual([{ status: "failed", last_spawn_error: REASON }]);
  });

  it("retries a transient failure and gives up once the breaker opens", async () => {
    const { stub } = await initSession();
    const launches = await stubLaunches(
      stub,
      () => new SandboxProviderError("Docker Engine POST failed (HTTP 503)", "transient")
    );

    const messageId = await enqueue(stub, "Try it");

    await vi.waitFor(
      async () =>
        expect(await listMessages(stub)).toContainEqual(
          expect.objectContaining({
            id: messageId,
            status: "failed",
            errorMessage:
              "The sandbox could not start after 3 attempts: Docker Engine POST failed (HTTP 503)",
          })
        ),
      { timeout: 5_000 }
    );
    expect(await launches.attempts()).toBe(3);
  });

  it("starts again for a new prompt once the cause is fixed, in the same session", async () => {
    const { stub } = await initSession();
    let broken = true;
    const launches = await stubLaunches(stub, () =>
      broken ? new SandboxProviderError(IMAGE_MISSING, "permanent") : null
    );
    // Enough failures to open the breaker: the next prompt must still launch.
    for (const content of ["one", "two", "three"]) {
      const id = await enqueue(stub, content);
      await vi.waitFor(
        async () =>
          expect(await listMessages(stub)).toContainEqual(
            expect.objectContaining({ id, status: "failed" })
          ),
        { timeout: 5_000 }
      );
    }
    expect(await launches.attempts()).toBe(3);

    broken = false;
    const retried = await enqueue(stub, "four");

    await vi.waitFor(async () => expect(await launches.attempts()).toBe(4), { timeout: 5_000 });
    await vi.waitFor(
      async () =>
        expect(await queryDO<{ status: string }>(stub, "SELECT status FROM sandbox")).toEqual([
          { status: "connecting" },
        ]),
      { timeout: 5_000 }
    );
    expect(await listMessages(stub)).toContainEqual(
      expect.objectContaining({ id: retried, status: "pending" })
    );
  });

  it("starts again on a requested retry without a new prompt", async () => {
    const { stub } = await initSession();
    let broken = true;
    const launches = await stubLaunches(stub, () =>
      broken ? new SandboxProviderError(IMAGE_MISSING, "permanent") : null
    );
    const failed = await enqueue(stub, "one");
    await vi.waitFor(
      async () =>
        expect(await listMessages(stub)).toContainEqual(
          expect.objectContaining({ id: failed, status: "failed" })
        ),
      { timeout: 5_000 }
    );

    broken = false;
    await runInSessionDO(stub, (instance: SessionDO) =>
      componentsOf(instance).messageQueue.retrySandboxStart()
    );

    await vi.waitFor(async () => expect(await launches.attempts()).toBe(2), { timeout: 5_000 });
    await vi.waitFor(
      async () =>
        expect(await queryDO<{ status: string }>(stub, "SELECT status FROM sandbox")).toEqual([
          { status: "connecting" },
        ]),
      { timeout: 5_000 }
    );
  });
});
