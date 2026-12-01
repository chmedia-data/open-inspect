import type { EventResponse } from "@open-inspect/shared/types/sandbox-events";
import type { SessionMessage } from "@open-inspect/shared/types/sessions";
import { describe, expect, it } from "vitest";
import { describeResult, followPrompt, readEventsSince, type Api } from "./follow";

/**
 * An in-memory session behind the two routes `follow` reads, paging the way the control plane
 * does: events newest first, `limit` per page, an opaque cursor to continue backwards.
 */
class FakeSession {
  events: EventResponse[] = [];
  messages: SessionMessage[] = [];
  eventRequests = 0;
  /** Runs before each events request, to change the session between polls. */
  onPoll: (poll: number) => void = () => {};

  api(): Api {
    return {
      get: async (path: string, query?: Record<string, string | number | undefined>) => {
        if (path.endsWith("/events")) {
          this.onPoll(this.eventRequests++);
          const sorted = [...this.events].sort((a, b) => b.createdAt - a.createdAt);
          const start = query?.cursor ? Number(query.cursor) : 0;
          const limit = Number(query?.limit ?? 50);
          const page = sorted.slice(start, start + limit);
          const hasMore = start + limit < sorted.length;
          return { events: page, hasMore, ...(hasMore ? { cursor: String(start + limit) } : {}) };
        }
        if (path.endsWith("/messages")) {
          const filtered = this.messages
            .filter((message) => !query?.status || message.status === query.status)
            .sort((a, b) => b.createdAt - a.createdAt);
          return { messages: filtered.slice(0, Number(query?.limit ?? 50)), hasMore: false };
        }
        throw new Error(`unexpected GET ${path}`);
      },
      post: async () => {
        throw new Error("unexpected POST");
      },
      getText: async () => {
        throw new Error("unexpected getText");
      },
    };
  }

  upsert(event: Omit<EventResponse, "messageId"> & { messageId?: string | null }): void {
    const full: EventResponse = { messageId: "msg-1", ...event };
    const index = this.events.findIndex((existing) => existing.id === full.id);
    if (index === -1) this.events.push(full);
    else this.events[index] = full;
  }
}

function message(id: string, status: SessionMessage["status"], createdAt: number): SessionMessage {
  return {
    id,
    authorId: "u",
    content: "do it",
    source: "web",
    attachments: null,
    status,
    createdAt,
    startedAt: createdAt,
    completedAt: null,
  };
}

function options(overrides: Partial<Parameters<typeof followPrompt>[1]> = {}) {
  const output: string[] = [];
  const notes: string[] = [];
  return {
    output,
    notes,
    options: {
      sessionId: "s1",
      pollIntervalMs: 1,
      json: false,
      color: false,
      width: 80,
      signal: new AbortController().signal,
      write: (text: string) => output.push(text),
      note: (text: string) => notes.push(text),
      ...overrides,
    },
  };
}

describe("readEventsSince", () => {
  it("reads back across pages until it passes the watermark, oldest first", async () => {
    const session = new FakeSession();
    for (let index = 0; index < 450; index += 1) {
      session.upsert({ id: `e${index}`, type: "token", data: {}, createdAt: 1_000 + index });
    }
    const events = await readEventsSince(session.api(), "s1", 1_100);
    expect(events.map((event) => event.id)).toEqual(
      Array.from({ length: 350 }, (_, index) => `e${index + 100}`)
    );
    // 450 events at 200 a page: the second page already reaches below the watermark.
    expect(session.eventRequests).toBe(2);
  });
});

describe("followPrompt", () => {
  it("streams text and tool calls as they arrive, then reports completion", async () => {
    const session = new FakeSession();
    session.messages = [message("msg-0", "completed", 500), message("msg-1", "processing", 1_000)];
    session.upsert({
      id: "old",
      type: "token",
      data: { content: "earlier prompt" },
      createdAt: 600,
      messageId: "msg-0",
    });
    session.onPoll = (poll) => {
      if (poll === 0)
        session.upsert({
          id: "tok",
          type: "token",
          data: { content: "Checking" },
          createdAt: 1_100,
        });
      if (poll === 1) {
        session.upsert({
          id: "tok",
          type: "token",
          data: { content: "Checking the tests.\n" },
          createdAt: 1_100,
        });
        session.upsert({
          id: "call",
          type: "tool_call",
          data: { tool: "bash", status: "running", args: { command: "npm test" } },
          createdAt: 1_200,
        });
      }
      if (poll === 2) {
        session.upsert({
          id: "call",
          type: "tool_call",
          data: { tool: "bash", status: "completed", args: { command: "npm test" } },
          createdAt: 1_200,
        });
        session.upsert({
          id: "tok2",
          type: "token",
          data: { content: "All green." },
          createdAt: 1_300,
        });
        session.upsert({
          id: "execution_complete:msg-1",
          type: "execution_complete",
          data: { success: true, messageCostUsd: 0.25 },
          createdAt: 1_400,
        });
      }
    };

    const { output, notes, options: opts } = options();
    const result = await followPrompt(session.api(), opts);

    expect(output.join("")).toBe("Checking the tests.\n  * bash npm test\nAll green.\n");
    expect(notes[0]).toMatch(/following prompt msg-1 \(processing\)/);
    expect(result).toMatchObject({
      sessionId: "s1",
      messageId: "msg-1",
      status: "completed",
      costUsd: 0.25,
    });
    expect(describeResult(result)).toBe("completed (0s, $0.25)");
  });

  it("fails when the prompt fails, and emits JSON lines only for new or changed events", async () => {
    const session = new FakeSession();
    session.messages = [message("msg-1", "processing", 1_000)];
    session.onPoll = (poll) => {
      if (poll === 0)
        session.upsert({ id: "tok", type: "token", data: { content: "a" }, createdAt: 1_100 });
      if (poll === 2) {
        session.upsert({
          id: "execution_complete:msg-1",
          type: "execution_complete",
          data: { success: false, error: "model refused" },
          createdAt: 1_200,
        });
      }
    };
    const { output, options: opts } = options({ json: true, messageId: "msg-1" });
    const result = await followPrompt(session.api(), opts);

    expect(result).toMatchObject({ status: "failed", error: "model refused" });
    expect(output.map((line) => JSON.parse(line).event.id)).toEqual([
      "tok",
      "execution_complete:msg-1",
    ]);
  });

  it("finishes from the message status when no completion event ever arrives", async () => {
    const session = new FakeSession();
    session.messages = [message("msg-1", "processing", 1_000)];
    session.onPoll = (poll) => {
      if (poll === 1) session.messages = [message("msg-1", "failed", 1_000)];
    };
    const { options: opts } = options();
    const result = await followPrompt(session.api(), opts);
    expect(result.status).toBe("failed");
  });

  it("detaches on abort without touching the session, ending the text line", async () => {
    const session = new FakeSession();
    session.messages = [message("msg-1", "processing", 1_000)];
    const controller = new AbortController();
    session.onPoll = (poll) => {
      if (poll === 0)
        session.upsert({
          id: "t",
          type: "token",
          data: { content: "half a sen" },
          createdAt: 1_100,
        });
      if (poll === 2) controller.abort();
    };
    const { output, options: opts } = options({ signal: controller.signal });
    const result = await followPrompt(session.api(), opts);
    expect(result).toEqual({ sessionId: "s1", messageId: "msg-1", status: "detached" });
    expect(output.join("")).toBe("half a sen\n");
    expect(describeResult(result)).toMatch(/oi follow s1/);
  });

  it("says so when the session has no prompt to follow", async () => {
    const session = new FakeSession();
    const { options: opts } = options();
    await expect(followPrompt(session.api(), opts)).rejects.toThrow(/no prompts yet/);
  });
});
