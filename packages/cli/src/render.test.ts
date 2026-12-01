import type { EventResponse } from "@open-inspect/shared/types/sandbox-events";
import { describe, expect, it } from "vitest";
import { EventRenderer, formatDuration, summarizeToolCall, truncate } from "./render";

const MESSAGE = "msg-1";

function event(
  id: string,
  type: EventResponse["type"],
  data: Record<string, unknown>,
  overrides: Partial<EventResponse> = {}
): EventResponse {
  return { id, type, data, messageId: MESSAGE, createdAt: 1_000, ...overrides };
}

function renderer() {
  return new EventRenderer({ messageId: MESSAGE, sinceMs: 1_000, color: false, width: 80 });
}

describe("EventRenderer", () => {
  it("prints only the new suffix of a text part as its cumulative content grows", () => {
    const r = renderer();
    expect(r.consume([event("token-part:a", "token", { content: "Looking at" })])).toBe(
      "Looking at"
    );
    expect(r.consume([event("token-part:a", "token", { content: "Looking at" })])).toBe("");
    expect(
      r.consume([event("token-part:a", "token", { content: "Looking at the config.\n" })])
    ).toBe(" the config.\n");
  });

  it("prints a tool call once, on its own line, and its failure if it fails later", () => {
    const r = renderer();
    const call = (status: string, output?: string) =>
      event("tool_call:1", "tool_call", {
        tool: "bash",
        callId: "1",
        status,
        args: { command: "npm   test\n  --silent", description: "Run tests" },
        ...(output ? { output } : {}),
      });
    expect(r.consume([event("t", "token", { content: "Running tests" }), call("running")])).toBe(
      "Running tests\n  * bash npm test --silent\n"
    );
    expect(r.consume([call("running")])).toBe("");
    expect(r.consume([call("error", "exit code 1\nstack...")])).toBe(
      "  ! bash failed: exit code 1\n"
    );
    expect(r.consume([call("error", "exit code 1")])).toBe("");
  });

  it("drops the sandbox checkout prefix from paths and truncates long lines", () => {
    const r = new EventRenderer({ messageId: MESSAGE, sinceMs: 0, color: false, width: 30 });
    const out = r.consume([
      event("tool_call:2", "tool_call", {
        tool: "read",
        callId: "2",
        status: "completed",
        args: { filePath: "/workspace/widgets/packages/cli/src/very/long/path/index.ts" },
      }),
    ]);
    expect(out).toBe("  * read packages/cli/src/ver…\n");
    expect(out.trimEnd().length).toBeLessThanOrEqual(30);
  });

  it("ignores other prompts' events and session events from before this prompt", () => {
    const r = renderer();
    expect(
      r.consume([
        event("other", "token", { content: "not mine" }, { messageId: "msg-0" }),
        event(
          "old-push",
          "push_complete",
          { branchName: "old" },
          { messageId: null, createdAt: 999 }
        ),
        event(
          "push",
          "push_complete",
          { branchName: "open-inspect/s1" },
          { messageId: null, createdAt: 1_500 }
        ),
        event("hb", "heartbeat", {}, { messageId: null, createdAt: 1_500 }),
      ])
    ).toBe("+ pushed open-inspect/s1\n");
  });

  it("reports success with the final cost, ending the text on a line boundary", () => {
    const r = renderer();
    const out = r.consume([
      event("token", "token", { content: "Done." }),
      event("step", "step_finish", { messageCostUsd: 0.1 }),
      event("execution_complete:msg-1", "execution_complete", {
        success: true,
        messageCostUsd: 0.42,
      }),
    ]);
    expect(out).toBe("Done.\n");
    expect(r.outcome).toEqual({ success: true, costUsd: 0.42, completedAtMs: 1_000 });
  });

  it("reports failure with the error and prints error events once", () => {
    const r = renderer();
    const failure = [
      event("err", "error", { error: "provider rejected the request" }),
      event("execution_complete:msg-1", "execution_complete", {
        success: false,
        error: "turn failed",
      }),
    ];
    expect(r.consume(failure)).toBe("! error: provider rejected the request\n");
    expect(r.consume(failure)).toBe("");
    expect(r.outcome).toEqual({ success: false, error: "turn failed", completedAtMs: 1_000 });
  });

  it("shows the prompt, failed boot phases and artifacts, but not successful boot phases", () => {
    const r = renderer();
    expect(
      r.consume([
        event("u", "user_message", { content: "fix the tests\nplease" }),
        event("b1", "boot_progress", { phase: "setup", status: "completed" }, { messageId: null }),
        event(
          "b2",
          "boot_progress",
          { phase: "setup", status: "failed", detail: "setup.sh exited 1" },
          { messageId: null }
        ),
        event("pr", "artifact", {
          artifactType: "pr",
          url: "https://github.com/acme/widgets/pull/1",
        }),
      ])
    ).toBe(
      "> fix the tests\n! sandbox setup failed: setup.sh exited 1\n+ pr https://github.com/acme/widgets/pull/1\n"
    );
  });

  it("colors only when asked", () => {
    const r = new EventRenderer({ messageId: MESSAGE, sinceMs: 0, color: true, width: 80 });
    expect(r.consume([event("e", "error", { error: "x" })])).toBe("\x1b[31m! error: x\x1b[0m\n");
  });
});

describe("helpers", () => {
  it("summarizes a tool call by its most telling argument", () => {
    expect(summarizeToolCall({ description: "d", command: "ls -la" })).toBe("ls -la");
    expect(summarizeToolCall({ pattern: "TODO", path: "/workspace/r/src" })).toBe("src");
    expect(summarizeToolCall({ other: 3, name: "thing" })).toBe("thing");
    expect(summarizeToolCall({})).toBe("");
  });

  it("truncates and formats durations", () => {
    expect(truncate("abcdef", 4)).toBe("abc…");
    expect(truncate("abc", 4)).toBe("abc");
    expect(formatDuration(42_000)).toBe("42s");
    expect(formatDuration(133_000)).toBe("2m13s");
    expect(formatDuration(3_720_000)).toBe("1h02m");
  });
});
