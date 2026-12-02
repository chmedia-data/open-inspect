/**
 * The commands, each over the control-plane routes that accept personal access tokens. A command
 * returns its exit status and writes through `Io`, so tests can run one without a terminal.
 */

import { ControlPlaneError } from "@open-inspect/shared/control-plane-client";
import { createSession } from "@open-inspect/shared/control-plane-operations";
import type { RepositoryPair } from "@open-inspect/shared/types/repositories";
import type { SendPromptRequest, SendPromptResponse } from "@open-inspect/shared/types/session-api";
import type { SessionListResponse } from "@open-inspect/shared/types/sessions";
import type { Command } from "./args";
import { sessionLink, type Config } from "./config";
import { describeResult, followPrompt, type Api, type FollowResult } from "./follow";
import { detectCheckout, findRepositoryRoot } from "./git";
import { truncate } from "./render";
import { describeSync, syncSession } from "./sync";

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;
export const EXIT_UNREACHABLE = 3;
export const EXIT_DETACHED = 130;

export interface Io {
  cwd: string;
  out(text: string): void;
  err(text: string): void;
  color: boolean;
  width: number;
  /** Aborted when the user presses Ctrl-C during a follow. */
  signal: AbortSignal;
  now(): number;
}

type Of<Name extends Command["name"]> = Extract<Command, { name: Name }>;

export function sessionPath(sessionId: string, suffix = ""): string {
  return `/sessions/${encodeURIComponent(sessionId)}${suffix}`;
}

export function note(io: Io, text: string): void {
  io.err(`oi: ${text}\n`);
}

export function json(io: Io, value: unknown): void {
  io.out(`${JSON.stringify(value)}\n`);
}

async function follow(
  api: Api,
  io: Io,
  options: { sessionId: string; messageId?: string; pollIntervalMs: number; json: boolean }
): Promise<number> {
  const result: FollowResult = await followPrompt(api, {
    ...options,
    color: io.color,
    width: io.width,
    signal: io.signal,
    write: io.out,
    note: (text) => note(io, text),
  });
  if (options.json) json(io, { type: "result", ...result });
  else note(io, describeResult(result));
  return result.status === "completed"
    ? EXIT_OK
    : result.status === "detached"
      ? EXIT_DETACHED
      : EXIT_FAILED;
}

interface StartedSession {
  sessionId: string;
  messageId?: string;
  /** `owner/name@branch`, or the environment id. */
  target: string;
  link: string | null;
}

/**
 * Create a session for `run` or `new`. The target is the environment or repository given, else
 * the repository the current checkout's remote names. Returns an exit status when there is none.
 */
async function startSession(
  api: Api,
  config: Config,
  io: Io,
  command: Of<"run"> | Of<"new">
): Promise<StartedSession | number> {
  let repository: RepositoryPair | undefined = command.repo;
  let branch = command.branch;
  if (!repository && !command.environmentId) {
    const checkout = await detectCheckout(io.cwd);
    if (!checkout) {
      note(
        io,
        "not in a git checkout with a hosted remote; pass --repo owner/name or --environment env_id"
      );
      return EXIT_USAGE;
    }
    repository = checkout.repository;
    branch ??= checkout.branch ?? undefined;
    if (!command.branch) for (const text of checkout.notes) note(io, text);
  }

  const created = await createSession(api, {
    repoOwner: repository?.repoOwner,
    repoName: repository?.repoName,
    branch,
    environmentId: command.environmentId,
    title: command.title,
    harness: command.harness,
    model: command.model,
    reasoningEffort: command.reasoningEffort,
    visibility: command.visibility,
    mcpServerIds: command.mcpServerIds,
    prompt: command.prompt,
  });
  const target = repository
    ? `${repository.repoOwner}/${repository.repoName}${branch ? `@${branch}` : ""}`
    : (command.environmentId as string);
  return {
    sessionId: created.sessionId,
    messageId: created.prompt?.messageId,
    target,
    link: sessionLink(config, created.sessionId),
  };
}

function reportSession(io: Io, asJson: boolean, started: StartedSession): void {
  if (asJson) {
    json(io, {
      type: "session",
      sessionId: started.sessionId,
      ...(started.messageId === undefined ? {} : { messageId: started.messageId }),
      repository: started.target,
      link: started.link,
    });
  } else {
    note(
      io,
      `session ${started.sessionId} on ${started.target}${started.link ? `  ${started.link}` : ""}`
    );
  }
}

export async function runCommand(
  api: Api,
  config: Config,
  io: Io,
  command: Of<"run">
): Promise<number> {
  const started = await startSession(api, config, io, command);
  if (typeof started === "number") return started;
  reportSession(io, command.json, started);
  if (command.detach) {
    if (!command.json) io.out(`${started.sessionId}\n`);
    return EXIT_OK;
  }
  return follow(api, io, {
    sessionId: started.sessionId,
    messageId: started.messageId,
    pollIntervalMs: command.pollIntervalMs,
    json: command.json,
  });
}

/** Start a session, optionally with its first prompt, print its id, and return without following. */
export async function newCommand(
  api: Api,
  config: Config,
  io: Io,
  command: Of<"new">
): Promise<number> {
  const started = await startSession(api, config, io, command);
  if (typeof started === "number") return started;
  reportSession(io, command.json, started);
  if (!command.json) io.out(`${started.sessionId}\n`);
  return EXIT_OK;
}

export async function followCommand(
  api: Api,
  _config: Config,
  io: Io,
  command: Of<"follow">
): Promise<number> {
  return follow(api, io, {
    sessionId: command.session,
    messageId: command.messageId,
    pollIntervalMs: command.pollIntervalMs,
    json: command.json,
  });
}

export async function sendCommand(
  api: Api,
  _config: Config,
  io: Io,
  command: Of<"send">
): Promise<number> {
  const prompted = (await api.post(sessionPath(command.session, "/prompt"), {
    content: command.prompt,
    model: command.model,
    reasoningEffort: command.reasoningEffort,
  } satisfies SendPromptRequest)) as SendPromptResponse;
  if (command.json) json(io, { type: "prompt", sessionId: command.session, ...prompted });
  if (command.detach) {
    if (!command.json) io.out(`${prompted.messageId}\n`);
    return EXIT_OK;
  }
  return follow(api, io, {
    sessionId: command.session,
    messageId: prompted.messageId,
    pollIntervalMs: command.pollIntervalMs,
    json: command.json,
  });
}

export async function stopCommand(
  api: Api,
  _config: Config,
  io: Io,
  command: Of<"stop">
): Promise<number> {
  const result = await api.post(sessionPath(command.session, "/stop"), {});
  if (command.json) json(io, result);
  else note(io, `stopped the running prompt of ${command.session}; continue it with oi send`);
  return EXIT_OK;
}

export async function lsCommand(
  api: Api,
  config: Config,
  io: Io,
  command: Of<"ls">
): Promise<number> {
  const response = (await api.get("/sessions", {
    limit: command.limit,
    offset: command.offset,
    status: command.status,
    repoOwner: command.repo?.repoOwner,
    repoName: command.repo?.repoName,
  })) as SessionListResponse;
  if (command.json) {
    json(io, response);
    return EXIT_OK;
  }
  if (response.sessions.length === 0) {
    note(io, "no sessions");
    return EXIT_OK;
  }
  const now = io.now();
  const rows = response.sessions.map((session) => [
    session.id,
    session.status,
    relativeTime(now - session.updatedAt),
    session.repoOwner && session.repoName ? `${session.repoOwner}/${session.repoName}` : "-",
    session.title ?? "",
  ]);
  io.out(table(["ID", "STATUS", "UPDATED", "REPO", "TITLE"], rows, io.width));
  if (config.webUrl) note(io, `open one at ${config.webUrl}/session/<id>`);
  return EXIT_OK;
}

interface ModelEntry {
  id: string;
  name: string;
  category?: string;
  enabled: boolean;
  harnesses: Array<{
    harness: string;
    reasoningEfforts: string[];
    defaultReasoningEffort: string | null;
  }>;
}

export async function modelsCommand(
  api: Api,
  _config: Config,
  io: Io,
  command: Of<"models">
): Promise<number> {
  let response: { defaultModel: string; models: ModelEntry[] };
  try {
    response = (await api.get("/models")) as typeof response;
  } catch (error) {
    if (error instanceof ControlPlaneError && error.status === 404) {
      note(io, "this control plane has no GET /models yet; it needs a deployment that includes it");
      return EXIT_FAILED;
    }
    throw error;
  }
  const models = command.all ? response.models : response.models.filter((model) => model.enabled);
  if (command.json) {
    json(io, { defaultModel: response.defaultModel, models });
    return EXIT_OK;
  }
  const rows = models.map((model) => [
    `${model.id}${model.id === response.defaultModel ? " (default)" : ""}`,
    ...(command.all ? [model.enabled ? "yes" : "no"] : []),
    model.harnesses.map((entry) => entry.harness).join(","),
    model.harnesses
      .find((entry) => entry.reasoningEfforts.length > 0)
      ?.reasoningEfforts.join(",") ?? "",
  ]);
  io.out(
    table(["MODEL", ...(command.all ? ["ENABLED"] : []), "HARNESSES", "REASONING"], rows, io.width)
  );
  return EXIT_OK;
}

export async function syncCommand(
  api: Api,
  _config: Config,
  io: Io,
  command: Of<"sync">
): Promise<number> {
  const root = await findRepositoryRoot(io.cwd);
  if (!root) {
    note(io, "not in a git checkout");
    return EXIT_USAGE;
  }
  const report = await syncSession(api, root, {
    sessionId: command.session,
    force: command.force,
    full: command.full,
    dryRun: command.dryRun,
    repo: command.repo,
  });
  if (command.json) json(io, report);
  else io.out(`${describeSync(report)}\n`);
  return report.conflicts.length > 0 || report.skipped.length > 0 ? EXIT_FAILED : EXIT_OK;
}

export function relativeTime(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/** Left-aligned columns; the last column is cut to fit `width`. */
export function table(headers: string[], rows: string[][], width: number): string {
  const all = [headers, ...rows];
  const widths = headers.map((_, column) =>
    Math.max(...all.map((row) => (row[column] ?? "").length))
  );
  const lastStart = widths.slice(0, -1).reduce((sum, value) => sum + value + 2, 0);
  const lastRoom = Math.max(10, width - lastStart);
  return (
    all
      .map((row) =>
        row
          .map((cell, column) =>
            column === row.length - 1 ? truncate(cell, lastRoom) : cell.padEnd(widths[column])
          )
          .join("  ")
          .trimEnd()
      )
      .join("\n") + "\n"
  );
}
