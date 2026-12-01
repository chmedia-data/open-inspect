/**
 * Following a prompt by polling the session's event timeline.
 *
 * Why polling: the web app streams over `/sessions/:id/ws` after minting a token at
 * `POST /sessions/:id/ws-token`, and that route does not accept personal access tokens, so a
 * token holder cannot open the socket. `GET /sessions/:id/events` and `GET /sessions/:id/messages`
 * do accept them. Events come newest first with a backwards cursor, so each poll reads pages from
 * the newest until it reaches events older than the newest one already seen (the watermark), and
 * hands the renderer whole snapshots; the renderer prints only what changed.
 */

import type { ControlPlaneClient } from "@open-inspect/shared/control-plane-client";
import type { EventResponse } from "@open-inspect/shared/types/sandbox-events";
import type { SessionMessage } from "@open-inspect/shared/types/sessions";
import { EventRenderer, formatDuration, type Outcome } from "./render";

export type Api = Pick<ControlPlaneClient, "get" | "post" | "getText">;

/** The events route's page cap. */
const EVENT_PAGE_LIMIT = 200;
const MESSAGE_PAGE_LIMIT = 100;
/** How many message pages to read looking for one message before giving up. */
const MAX_MESSAGE_PAGES = 20;
/** Check the message status every this many polls, in case no `execution_complete` arrives. */
const STATUS_CHECK_EVERY_POLLS = 5;
/** Consecutive failed polls tolerated (a tunnel blip) before giving up. */
const MAX_CONSECUTIVE_POLL_FAILURES = 5;

export interface FollowResult {
  sessionId: string;
  messageId: string;
  status: "completed" | "failed" | "detached";
  error?: string;
  costUsd?: number;
  durationMs?: number;
}

export interface FollowOptions {
  sessionId: string;
  /** Follow this prompt; default: the one running, else the latest. */
  messageId?: string;
  pollIntervalMs: number;
  json: boolean;
  color: boolean;
  width: number;
  signal: AbortSignal;
  write(text: string): void;
  note(text: string): void;
}

interface EventPage {
  events: EventResponse[];
  cursor?: string;
  hasMore: boolean;
}

interface MessagePage {
  messages: SessionMessage[];
  cursor?: string;
  hasMore: boolean;
}

function sessionPath(sessionId: string, suffix: string): string {
  return `/sessions/${encodeURIComponent(sessionId)}${suffix}`;
}

/**
 * Every event at or after `watermarkMs`, oldest first, de-duplicated by id. Reads newest-first
 * pages until one reaches below the watermark, so a poll costs one request while nothing older
 * changed.
 */
export async function readEventsSince(
  api: Api,
  sessionId: string,
  watermarkMs: number
): Promise<EventResponse[]> {
  const seen = new Set<string>();
  const newestFirst: EventResponse[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = (await api.get(sessionPath(sessionId, "/events"), {
      limit: EVENT_PAGE_LIMIT,
      cursor,
    })) as EventPage;
    for (const event of page.events) {
      if (seen.has(event.id)) continue;
      seen.add(event.id);
      newestFirst.push(event);
    }
    const oldest = page.events.at(-1);
    if (!page.hasMore || !page.cursor || !oldest || oldest.createdAt < watermarkMs) break;
    cursor = page.cursor;
  }
  return newestFirst.filter((event) => event.createdAt >= watermarkMs).reverse();
}

/** One message of a session by id, or null when it is not among the most recent pages. */
async function findMessage(
  api: Api,
  sessionId: string,
  messageId: string
): Promise<SessionMessage | null> {
  let cursor: string | undefined;
  for (let page = 0; page < MAX_MESSAGE_PAGES; page += 1) {
    const result = (await api.get(sessionPath(sessionId, "/messages"), {
      limit: MESSAGE_PAGE_LIMIT,
      cursor,
    })) as MessagePage;
    const found = result.messages.find((message) => message.id === messageId);
    if (found) return found;
    if (!result.hasMore || !result.cursor) return null;
    cursor = result.cursor;
  }
  return null;
}

/** The prompt to follow when none is named: the one running, else the newest. */
async function pickMessage(api: Api, sessionId: string): Promise<SessionMessage | null> {
  const processing = (await api.get(sessionPath(sessionId, "/messages"), {
    status: "processing",
    limit: 1,
  })) as MessagePage;
  if (processing.messages[0]) return processing.messages[0];
  const latest = (await api.get(sessionPath(sessionId, "/messages"), { limit: 1 })) as MessagePage;
  return latest.messages[0] ?? null;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof Error && error.name === "AbortError");
}

/**
 * Follow one prompt until it completes, fails, or the signal detaches. Rendered output goes to
 * `write`; progress notes to `note`. With `json`, `write` gets one JSON line per new or changed
 * event instead, and the caller prints the result.
 */
export async function followPrompt(api: Api, options: FollowOptions): Promise<FollowResult> {
  const { sessionId, signal } = options;
  const message = options.messageId
    ? await findMessage(api, sessionId, options.messageId)
    : await pickMessage(api, sessionId);
  if (!message) {
    throw new Error(
      options.messageId
        ? `message ${options.messageId} is not among this session's recent prompts`
        : "this session has no prompts yet; start one with: oi send <session> <prompt>"
    );
  }

  const renderer = new EventRenderer({
    messageId: message.id,
    sinceMs: message.createdAt,
    color: options.color,
    width: options.width,
  });
  const jsonSeen = new Map<string, string>();
  const startedAt = message.startedAt ?? message.createdAt;
  let watermark = message.createdAt;
  let status: SessionMessage["status"] = message.status;
  let polls = 0;
  let failures = 0;
  let announcedQueue = false;

  options.note(
    `following prompt ${message.id} (${message.status}); Ctrl-C detaches, the session keeps running`
  );

  const emit = (events: EventResponse[]) => {
    if (options.json) {
      for (const event of events) {
        if (!renderer.relevant(event)) continue;
        const serialized = JSON.stringify(event);
        if (jsonSeen.get(event.id) === serialized) continue;
        jsonSeen.set(event.id, serialized);
        options.write(`${JSON.stringify({ type: "event", event })}\n`);
      }
      // The renderer still tracks the outcome; its text is discarded.
      renderer.consume(events);
      return;
    }
    const text = renderer.consume(events);
    if (text) options.write(text);
  };

  const result = (outcome: Outcome | "detached"): FollowResult => {
    const base = { sessionId, messageId: message.id };
    if (outcome === "detached") {
      // Leave the terminal on a fresh line, so the detach note does not run into the text.
      const tail = renderer.endLine();
      if (tail && !options.json) options.write(tail);
      return { ...base, status: "detached" };
    }
    return {
      ...base,
      status: outcome.success ? "completed" : "failed",
      ...(outcome.error ? { error: outcome.error } : {}),
      ...(outcome.costUsd === undefined ? {} : { costUsd: outcome.costUsd }),
      durationMs: (outcome.completedAtMs ?? Date.now()) - startedAt,
    };
  };

  for (;;) {
    if (signal.aborted) return result("detached");
    try {
      const events = await readEventsSince(api, sessionId, watermark);
      for (const event of events) watermark = Math.max(watermark, event.createdAt);
      emit(events);
      if (renderer.outcome) return result(renderer.outcome);

      polls += 1;
      if (polls % STATUS_CHECK_EVERY_POLLS === 0 || status === "completed" || status === "failed") {
        const current = await findMessage(api, sessionId, message.id);
        const previous = status;
        status = current?.status ?? status;
        if (status === "pending" && !announcedQueue) {
          announcedQueue = true;
          options.note("queued: waiting for the sandbox or an earlier prompt");
        }
        // Terminal by status but no completion event: one more read caught everything there was.
        if ((status === "completed" || status === "failed") && previous === status && polls > 1) {
          const tail = renderer.finish({
            success: status === "completed",
            ...(status === "failed" ? { error: "the prompt failed" } : {}),
            ...(renderer.cost === undefined ? {} : { costUsd: renderer.cost }),
          });
          if (tail && !options.json) options.write(tail);
          return result(renderer.outcome ?? { success: status === "completed" });
        }
      }
      failures = 0;
    } catch (error) {
      if (isAbort(error, signal)) return result("detached");
      failures += 1;
      if (failures >= MAX_CONSECUTIVE_POLL_FAILURES) throw error;
      options.note(
        `poll failed (${failures}/${MAX_CONSECUTIVE_POLL_FAILURES}), retrying: ${error instanceof Error ? error.message.split("\n", 1)[0] : String(error)}`
      );
    }
    await sleep(options.pollIntervalMs, signal);
  }
}

/** One line describing how a followed prompt ended. */
export function describeResult(result: FollowResult): string {
  const parts: string[] = [];
  if (result.durationMs !== undefined) parts.push(formatDuration(result.durationMs));
  if (result.costUsd !== undefined) parts.push(`$${result.costUsd.toFixed(2)}`);
  const extra = parts.length ? ` (${parts.join(", ")})` : "";
  switch (result.status) {
    case "completed":
      return `completed${extra}`;
    case "failed":
      return `failed${extra}: ${result.error ?? "the prompt failed"}`;
    case "detached":
      return `detached; the session keeps running. Resume with: oi follow ${result.sessionId}`;
  }
}
