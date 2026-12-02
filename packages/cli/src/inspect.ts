/**
 * Read-only commands over one session: its prompts (`show`), its event timeline (`events`), and
 * its captured diff (`diff`). Each reads the same routes, with the same page caps, as the MCP
 * server's get_session_messages, get_session_events, get_session_diff and get_session_diff_file.
 */

import { DEFAULT_EVENT_LIMIT } from "@open-inspect/shared/control-plane-operations";
import type { EventResponse } from "@open-inspect/shared/types/sandbox-events";
import {
  sessionDiffStateSchema,
  type SessionDiffFile,
  type SessionDiffManifest,
} from "@open-inspect/shared/types/session-diffs";
import type { SessionMessage } from "@open-inspect/shared/types/sessions";
import type { Command } from "./args";
import {
  EXIT_FAILED,
  EXIT_OK,
  EXIT_USAGE,
  json,
  note,
  relativeTime,
  sessionPath,
  type Io,
} from "./commands";
import type { Config } from "./config";
import type { Api } from "./follow";
import { summarizeToolCall, truncate } from "./render";

type Of<Name extends Command["name"]> = Extract<Command, { name: Name }>;

interface MessagePage {
  messages: SessionMessage[];
  cursor?: string;
  hasMore: boolean;
}

interface EventPage {
  events: EventResponse[];
  cursor?: string;
  hasMore: boolean;
}

/** How many of a prompt's text events to read looking for its last one. */
const ANSWER_EVENT_LIMIT = 50;

export interface FinalAnswer {
  messageId: string;
  status: SessionMessage["status"];
  /** The agent's last text part for the prompt; null when it wrote none. */
  text: string | null;
}

/**
 * The agent's final answer to one prompt: its last text part. Text parts are `token` events that
 * hold their cumulative text, so the newest one is the answer as it stands.
 */
export async function readFinalAnswer(
  api: Api,
  sessionId: string,
  message: Pick<SessionMessage, "id" | "status">
): Promise<FinalAnswer> {
  const page = (await api.get(sessionPath(sessionId, "/events"), {
    message_id: message.id,
    type: "token",
    limit: ANSWER_EVENT_LIMIT,
  })) as EventPage;
  let newest: EventResponse | undefined;
  for (const event of page.events) {
    if (event.type !== "token") continue;
    if (!newest || event.createdAt > newest.createdAt) newest = event;
  }
  const content = newest?.data.content;
  return {
    messageId: message.id,
    status: message.status,
    text: typeof content === "string" ? content : null,
  };
}

export async function showCommand(
  api: Api,
  _config: Config,
  io: Io,
  command: Of<"show">
): Promise<number> {
  const page = (await api.get(sessionPath(command.session, "/messages"), {
    limit: command.limit,
    cursor: command.cursor,
  })) as MessagePage;
  // Newest first: the answer worth showing is the latest prompt's that has started.
  const answered = command.answer
    ? page.messages.find((message) => message.status !== "pending")
    : undefined;
  const answer = answered ? await readFinalAnswer(api, command.session, answered) : null;

  if (command.json) {
    json(io, { ...page, ...(command.answer ? { finalAnswer: answer } : {}) });
    return EXIT_OK;
  }
  if (page.messages.length === 0) {
    note(io, "no prompts in this session");
    return EXIT_OK;
  }
  const now = io.now();
  const lines: string[] = [];
  for (const message of [...page.messages].reverse()) {
    lines.push(
      `${message.id}  ${message.status}  ${relativeTime(now - message.createdAt)}  ${message.source}`
    );
    lines.push(`  > ${truncate(firstLine(message.content), io.width - 4)}`);
    if (message.errorMessage) lines.push(`  ! ${message.errorMessage}`);
  }
  io.out(`${lines.join("\n")}\n`);
  if (page.hasMore && page.cursor) {
    note(io, `older prompts: oi show ${command.session} --cursor ${page.cursor}`);
  }
  if (answer) {
    const state = answer.status === "processing" ? "still running, so far" : answer.status;
    io.out(`\nanswer to ${answer.messageId} (${state}):\n`);
    io.out(answer.text ? ensureNewline(answer.text) : "(the agent wrote no text)\n");
  }
  return EXIT_OK;
}

export async function eventsCommand(
  api: Api,
  _config: Config,
  io: Io,
  command: Of<"events">
): Promise<number> {
  const page = (await api.get(sessionPath(command.session, "/events"), {
    limit: command.limit ?? DEFAULT_EVENT_LIMIT,
    cursor: command.cursor,
    type: command.type,
    message_id: command.messageId,
  })) as EventPage;
  if (command.json) {
    json(io, page);
    return EXIT_OK;
  }
  if (page.events.length === 0) {
    note(io, "no events");
    return EXIT_OK;
  }
  // The route pages newest first; a timeline reads oldest first.
  const chronological = [...page.events].sort((a, b) => a.createdAt - b.createdAt);
  const lines = chronological.map((event) => {
    const head = `${isoSeconds(event.createdAt)}  ${event.type.padEnd(18)}  ${(event.messageId ?? "-").padEnd(10).slice(0, 10)}`;
    const summary = summarizeEvent(event);
    return summary
      ? `${head}  ${truncate(summary, Math.max(10, io.width - head.length - 2))}`
      : head;
  });
  io.out(`${lines.join("\n")}\n`);
  if (page.hasMore && page.cursor) {
    note(io, `older events: oi events ${command.session} --cursor ${page.cursor}`);
  }
  return EXIT_OK;
}

/** One line saying what an event was. */
export function summarizeEvent(event: EventResponse): string {
  const data = event.data;
  const text = (key: string) => (typeof data[key] === "string" ? (data[key] as string) : "");
  switch (event.type) {
    case "token":
    case "user_message":
      return firstLine(text("content"));
    case "tool_call": {
      const args =
        typeof data.args === "object" && data.args !== null && !Array.isArray(data.args)
          ? (data.args as Record<string, unknown>)
          : {};
      return [text("tool") || "tool", text("status"), summarizeToolCall(args)]
        .filter(Boolean)
        .join(" ");
    }
    case "error":
      return firstLine(text("error"));
    case "execution_complete":
      return data.success === true
        ? "completed"
        : `failed${text("error") ? `: ${firstLine(text("error"))}` : ""}`;
    case "step_finish":
      return typeof data.messageCostUsd === "number"
        ? `cost $${data.messageCostUsd.toFixed(4)}`
        : "";
    case "warning":
      return `${text("scope") || "warning"}: ${firstLine(text("message"))}`;
    case "boot_progress":
      return [text("phase"), text("status"), firstLine(text("detail"))].filter(Boolean).join(" ");
    case "push_complete":
      return `pushed ${text("branchName")}`.trimEnd();
    case "push_error":
      return `push failed: ${firstLine(text("error"))}`;
    case "artifact":
      return `${text("artifactType") || "artifact"} ${text("url")}`.trimEnd();
    default: {
      // Whatever else the event says, without the type the line already shows.
      const { type: _type, ...rest } = data;
      return truncate(JSON.stringify(rest), 200);
    }
  }
}

const DIFF_STATUS_LETTERS: Record<SessionDiffFile["status"], string> = {
  added: "A",
  modified: "M",
  deleted: "D",
  renamed: "R",
  type_changed: "T",
  unmerged: "U",
  submodule: "S",
};

export async function diffCommand(
  api: Api,
  _config: Config,
  io: Io,
  command: Of<"diff">
): Promise<number> {
  if (command.revisionId !== undefined && command.fileId !== undefined) {
    const patch = await readPatch(api, command.session, command.revisionId, command.fileId);
    if (command.json) {
      json(io, { revisionId: command.revisionId, fileId: command.fileId, patch });
    } else io.out(ensureNewline(patch));
    return EXIT_OK;
  }

  const raw = await api.get(sessionPath(command.session, "/diff"));
  if (command.json && command.path === undefined) {
    json(io, raw);
    return EXIT_OK;
  }
  const parsed = sessionDiffStateSchema.safeParse(raw);
  if (!parsed.success) {
    note(
      io,
      `the control plane returned a diff this version of oi cannot read: ${parsed.error.message}`
    );
    return EXIT_FAILED;
  }
  const manifest = parsed.data.current;
  if (!manifest) {
    const why = parsed.data.unavailableReason ?? parsed.data.lastError?.message;
    note(
      io,
      why
        ? `the session has no diff: ${why}`
        : "the session has not captured a diff yet; it captures one after each prompt"
    );
    return command.path === undefined ? EXIT_OK : EXIT_FAILED;
  }

  if (command.path === undefined) {
    io.out(describeManifest(manifest, command, io));
    return EXIT_OK;
  }

  const matches = manifest.repositories.flatMap((repository) =>
    repository.status !== "ready" ||
    (command.repo &&
      (repository.repoOwner.toLowerCase() !== command.repo.repoOwner.toLowerCase() ||
        repository.repoName.toLowerCase() !== command.repo.repoName.toLowerCase()))
      ? []
      : repository.files
          .filter((file) => file.path === command.path || file.oldPath === command.path)
          .map((file) => ({ repository, file }))
  );
  if (matches.length === 0) {
    note(
      io,
      `${command.path} is not among the files this session changed; oi diff ${command.session} lists them`
    );
    return EXIT_FAILED;
  }
  if (matches.length > 1) {
    note(
      io,
      `${command.path} changed in ${matches.map((m) => `${m.repository.repoOwner}/${m.repository.repoName}`).join(" and ")}; pick one with --repo owner/name`
    );
    return EXIT_USAGE;
  }
  const { file } = matches[0];
  if (file.renderState !== "renderable") {
    note(
      io,
      `${file.path} has no patch in the session diff (${file.renderState.replace(/_/g, " ")})`
    );
    return EXIT_FAILED;
  }
  const patch = await readPatch(api, command.session, manifest.revisionId, file.id);
  if (command.json) {
    json(io, { revisionId: manifest.revisionId, fileId: file.id, path: file.path, patch });
  } else io.out(ensureNewline(patch));
  return EXIT_OK;
}

function readPatch(
  api: Api,
  sessionId: string,
  revisionId: string,
  fileId: string
): Promise<string> {
  return api.getText(
    sessionPath(
      sessionId,
      `/diff/${encodeURIComponent(revisionId)}/files/${encodeURIComponent(fileId)}`
    )
  );
}

function describeManifest(manifest: SessionDiffManifest, command: Of<"diff">, io: Io): string {
  const lines = [
    `revision ${manifest.revisionId}, captured ${relativeTime(io.now() - manifest.capturedAt)}` +
      (manifest.triggerMessageId ? ` after ${manifest.triggerMessageId}` : ""),
  ];
  for (const repository of manifest.repositories) {
    const name = `${repository.repoOwner}/${repository.repoName}`;
    if (
      command.repo &&
      name.toLowerCase() !== `${command.repo.repoOwner}/${command.repo.repoName}`.toLowerCase()
    ) {
      continue;
    }
    if (repository.status === "unavailable") {
      lines.push(`${name}: unavailable: ${repository.error}`);
      continue;
    }
    lines.push(
      `${name}  base ${repository.baseSha.slice(0, 7)}  head ${repository.headSha.slice(0, 7)}`
    );
    if (repository.files.length === 0) lines.push("  no changes");
    for (const file of repository.files) {
      const counts =
        file.additions === null && file.deletions === null
          ? ""
          : `  +${file.additions ?? 0} -${file.deletions ?? 0}`;
      const state =
        file.renderState === "renderable" ? "" : `  (${file.renderState.replace(/_/g, " ")})`;
      const path = file.oldPath ? `${file.oldPath} -> ${file.path}` : file.path;
      lines.push(`  ${DIFF_STATUS_LETTERS[file.status]}  ${path}${counts}${state}`);
    }
    if (repository.truncated) {
      lines.push(`  … and ${repository.omittedFileCount} more files the diff left out`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function firstLine(text: string): string {
  return text.trim().split("\n", 1)[0] ?? "";
}

function ensureNewline(text: string): string {
  return text.endsWith("\n") ? text : `${text}\n`;
}

/** An epoch-ms time as ISO 8601 in UTC, to the second. */
function isoSeconds(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}
