import { describe, expect, it, vi } from "vitest";
import { SandboxProviderError, type CreateSandboxConfig } from "../provider";
import {
  describeBreakerRefusal,
  describeLaunchFailure,
  describeRepeatedLaunchFailure,
  isRetryableLaunchError,
  type SandboxLaunchFailure,
} from "./launch-failure";
import { SandboxLaunchExpiredError } from "./startup-errors";
import {
  createMockBroadcaster,
  createMockIdGenerator,
  createMockProvider,
  createMockSandbox,
  createMockSession,
  createMockStorage,
  createMockWebSocketManager,
  createMockAlarmScheduler,
  createTestConfig,
  createTestLifecycleManager,
  createUnmanagedShutdown,
} from "./test-helpers";

describe("describeLaunchFailure", () => {
  it("keeps a provider's own message, prefixed with what failed", () => {
    expect(
      describeLaunchFailure(
        new SandboxProviderError("Docker Engine POST failed (HTTP 404)", "permanent")
      )
    ).toBe("The sandbox could not start: Docker Engine POST failed (HTTP 404)");
  });

  it("does not show an internal error's text", () => {
    const reason = describeLaunchFailure(new Error("SQLITE_BUSY: database is locked at db.ts:42"));
    expect(reason).toBe(
      "The sandbox could not start because of an internal error. Details are in the control plane logs."
    );
  });

  it("keeps only the first line, so a stack or response body never reaches users", () => {
    const reason = describeLaunchFailure(
      new SandboxProviderError(
        'create failed\n    at createSandbox (provider.ts:10)\n{"env":{}}',
        "permanent"
      )
    );
    expect(reason).toBe("The sandbox could not start: create failed");
  });

  it.each([
    ["a URL's credentials", "GET https://user:hunter2@registry.example/v2 failed", "hunter2"],
    [
      "a signed query string",
      "GET https://s3.example/obj?X-Amz-Signature=abc123def failed",
      "abc123def",
    ],
    ["a bearer token", "401 with Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload", "eyJhbGci"],
    ["a secret-named pair", "rejected sandbox_auth_token=s3cr3t-value", "s3cr3t-value"],
    ["a GitHub token", "clone failed for ghp_abcdefghijklmnop1234", "ghp_abcdefghijklmnop1234"],
    ["a long opaque value", `bad key ${"a".repeat(48)}`, "a".repeat(48)],
  ])("redacts %s", (_label, message, secret) => {
    const reason = describeLaunchFailure(new SandboxProviderError(message, "permanent"));
    expect(reason).not.toContain(secret);
    expect(reason).toContain("[redacted]");
  });

  it("bounds a long provider message", () => {
    const reason = describeLaunchFailure(
      new SandboxProviderError(`quota ${"word ".repeat(200)}`, "permanent")
    );
    expect(reason.length).toBeLessThan(300);
    expect(reason.endsWith("...")).toBe(true);
  });
});

describe("launch failure wording", () => {
  it("names the attempt count without repeating the prefix", () => {
    expect(
      describeRepeatedLaunchFailure("The sandbox could not start: Docker Engine POST failed", 3)
    ).toBe("The sandbox could not start after 3 attempts: Docker Engine POST failed");
  });

  it("tells the user how to retry when the breaker refuses", () => {
    expect(describeBreakerRefusal(3, 120_500)).toBe(
      "The sandbox could not start: it failed 3 times in a row, so automatic attempts are paused for 121 seconds. Retry, or send a new message, to try again now."
    );
  });
});

describe("isRetryableLaunchError", () => {
  it("retries only transient provider errors", () => {
    expect(isRetryableLaunchError(new SandboxProviderError("503", "transient"))).toBe(true);
    expect(isRetryableLaunchError(new SandboxProviderError("404", "permanent"))).toBe(false);
    expect(isRetryableLaunchError(new Error("boom"))).toBe(false);
    expect(isRetryableLaunchError(new SandboxLaunchExpiredError())).toBe(false);
  });
});

describe("SandboxLifecycleManager launch failures", () => {
  function harness(
    sandbox: ReturnType<typeof createMockSandbox>,
    createSandbox: (config: CreateSandboxConfig) => Promise<never>
  ) {
    const storage = createMockStorage(createMockSession(), sandbox);
    const broadcaster = createMockBroadcaster();
    const failures: SandboxLaunchFailure[] = [];
    const onLaunchFailed = vi.fn(async (failure: SandboxLaunchFailure) => {
      failures.push(failure);
    });
    const manager = createTestLifecycleManager(
      createMockProvider({ createSandbox }),
      storage,
      storage,
      broadcaster,
      createMockWebSocketManager(false),
      createMockAlarmScheduler(),
      createMockIdGenerator(),
      createUnmanagedShutdown(),
      { ...createTestConfig(), onLaunchFailed }
    );
    return { storage, broadcaster, manager, failures, onLaunchFailed };
  }

  it("ends the chain on a permanent provider error and tells the session", async () => {
    const sandbox = createMockSandbox({ status: "failed" });
    const { broadcaster, manager, failures } = harness(sandbox, async () => {
      throw new SandboxProviderError("Docker Engine POST failed (HTTP 404)", "permanent");
    });

    await manager.spawnSandbox();

    const reason = "The sandbox could not start: Docker Engine POST failed (HTTP 404)";
    expect(failures).toEqual([{ reason, retrying: false }]);
    expect(sandbox.status).toBe("failed");
    expect(sandbox.last_spawn_error).toBe(reason);
    expect(broadcaster.messages).toContainEqual({ type: "sandbox_error", error: reason });
    expect(sandbox.spawn_failure_count).toBe(1);
  });

  it("retries a transient error and counts it, so the breaker bounds the chain", async () => {
    const sandbox = createMockSandbox({ status: "failed" });
    const { broadcaster, manager, failures } = harness(sandbox, async () => {
      throw new SandboxProviderError("Docker Engine POST failed (HTTP 503)", "transient");
    });

    await manager.spawnSandbox();
    await manager.spawnSandbox();
    await manager.spawnSandbox();

    const reason = "The sandbox could not start: Docker Engine POST failed (HTTP 503)";
    expect(failures).toEqual([
      { reason, retrying: true },
      { reason, retrying: true },
      {
        reason:
          "The sandbox could not start after 3 attempts: Docker Engine POST failed (HTTP 503)",
        retrying: false,
      },
    ]);
    expect(broadcaster.messages).toContainEqual({
      type: "sandbox_error",
      error: reason,
      retrying: true,
    });
    expect(sandbox.spawn_failure_count).toBe(3);
  });

  it("fails the waiting work when the breaker refuses a launch", async () => {
    const sandbox = createMockSandbox({
      status: "failed",
      spawn_failure_count: 3,
      last_spawn_failure: Date.now(),
    });
    const createSandbox = vi.fn(async (): Promise<never> => {
      throw new Error("must not launch");
    });
    const { manager, failures } = harness(sandbox, createSandbox);

    await manager.spawnSandbox();

    expect(createSandbox).not.toHaveBeenCalled();
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      retrying: false,
      reason: expect.stringContaining("failed 3 times in a row"),
    });
  });

  it("admits a requested retry of a failed launch past the open breaker", async () => {
    const sandbox = createMockSandbox({
      status: "failed",
      spawn_failure_count: 3,
      last_spawn_failure: Date.now(),
    });
    const createSandbox = vi.fn(async (): Promise<never> => {
      throw new SandboxProviderError("still broken", "permanent");
    });
    const { manager, failures } = harness(sandbox, createSandbox);

    manager.allowLaunchRetry();
    await manager.spawnSandbox();

    expect(createSandbox).toHaveBeenCalledTimes(1);
    expect(failures).toEqual([
      { reason: "The sandbox could not start: still broken", retrying: false },
    ]);
  });

  it("leaves the breaker of a sandbox that is not failed alone", () => {
    const sandbox = createMockSandbox({
      status: "ready",
      spawn_failure_count: 2,
      last_spawn_failure: Date.now(),
    });
    const { storage, manager } = harness(sandbox, async () => {
      throw new Error("unused");
    });

    manager.allowLaunchRetry();

    expect(storage.resetCircuitBreaker).not.toHaveBeenCalled();
    expect(sandbox.spawn_failure_count).toBe(2);
  });

  it("still releases the startup when the session's handling throws", async () => {
    const sandbox = createMockSandbox({ status: "failed" });
    const { manager, onLaunchFailed } = harness(sandbox, async () => {
      throw new SandboxProviderError("nope", "permanent");
    });
    onLaunchFailed.mockRejectedValueOnce(new Error("queue exploded"));

    await expect(manager.spawnSandbox()).resolves.toBeUndefined();

    expect(manager.isSpawning()).toBe(false);
  });
});
