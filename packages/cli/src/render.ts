/**
 * Turns a session's persisted timeline into terminal output for one prompt.
 *
 * The timeline is read by polling, and the control plane updates some events in place: a text
 * part's `token` event holds the part's cumulative text, and a `tool_call` event moves from
 * running to completed or error under the same id. So the renderer is fed whole snapshots of
 * events it may have seen before and prints only what is new: the unseen suffix of each text part,
 * one line per tool call when it first appears, a failure line if a call it already printed
 * fails, and the outcome once.
 */

import type { EventResponse } from "@open-inspect/shared/types/sandbox-events";

/** Session-level events (no message id) worth showing while a prompt runs. */
const SESSION_EVENT_TYPES: ReadonlySet<string> = new Set([
  "boot_progress",
  "push_complete",
  "push_error",
  "warning",
  "artifact",
]);

/** Argument keys that best say what a tool call is doing, in order of preference. */
const SUMMARY_KEYS = [
  "command",
  "cmd",
  "filePath",
  "file_path",
  "path",
  "pattern",
  "query",
  "url",
  "description",
  "prompt",
];

export interface RenderOptions {
  messageId: string;
  /** Ignore session-level events older than this (epoch ms): they belong to earlier prompts. */
  sinceMs: number;
  color: boolean;
  /** Terminal width for truncating tool lines. */
  width: number;
}

export interface Outcome {
  success: boolean;
  error?: string;
  costUsd?: number;
  /** When the control plane recorded the completion (epoch ms), so durations use its clock. */
  completedAtMs?: number;
}

interface Style {
  dim(text: string): string;
  red(text: string): string;
  green(text: string): string;
}

function style(color: boolean): Style {
  const wrap = (code: string) => (text: string) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  return { dim: wrap("2"), red: wrap("31"), green: wrap("32") };
}

export class EventRenderer {
  private readonly printedText = new Map<string, string>();
  private readonly toolStatus = new Map<string, string>();
  private readonly once = new Set<string>();
  private atLineStart = true;
  private costUsd: number | undefined;
  private result: Outcome | null = null;
  private readonly style: Style;

  constructor(private readonly options: RenderOptions) {
    this.style = style(options.color);
  }

  /** The prompt's outcome, once its `execution_complete` has been seen. */
  get outcome(): Outcome | null {
    return this.result;
  }

  get cost(): number | undefined {
    return this.costUsd;
  }

  /** Whether this event belongs to the prompt being followed. */
  relevant(event: EventResponse): boolean {
    if (event.messageId === this.options.messageId) return true;
    return (
      event.messageId === null &&
      SESSION_EVENT_TYPES.has(event.type) &&
      event.createdAt >= this.options.sinceMs
    );
  }

  /** Render a batch of events, oldest first, and return the text to write. */
  consume(events: readonly EventResponse[]): string {
    let out = "";
    for (const event of events) {
      if (!this.relevant(event)) continue;
      out += this.renderEvent(event);
    }
    return out;
  }

  /**
   * End the output on a line boundary and describe the outcome, for when the prompt ended
   * without an `execution_complete` this renderer saw (the message status said so instead).
   */
  finish(outcome: Outcome): string {
    this.result ??= outcome;
    return this.newline();
  }

  private renderEvent(event: EventResponse): string {
    const data = event.data;
    switch (event.type) {
      case "token":
        return this.renderText(event.id, stringField(data, "content") ?? "");
      case "tool_call":
        return this.renderToolCall(event);
      case "step_finish": {
        const cost = numberField(data, "messageCostUsd");
        if (cost !== undefined) this.costUsd = cost;
        return "";
      }
      case "user_message":
        return this.onceLine(
          event.id,
          this.style.dim(
            `> ${truncate(firstLine(stringField(data, "content") ?? ""), this.options.width - 2)}`
          )
        );
      case "error":
        return this.onceLine(
          event.id,
          this.style.red(`! error: ${stringField(data, "error") ?? "unknown"}`)
        );
      case "warning":
        return this.onceLine(
          event.id,
          this.style.dim(
            `! warning (${stringField(data, "scope") ?? "?"}): ${stringField(data, "message") ?? ""}`
          )
        );
      case "boot_progress":
        if (stringField(data, "status") !== "failed") return "";
        return this.onceLine(
          event.id,
          this.style.red(
            `! sandbox ${stringField(data, "phase") ?? "boot"} failed${detail(stringField(data, "detail"))}`
          )
        );
      case "push_complete":
        return this.onceLine(
          event.id,
          this.style.dim(`+ pushed ${stringField(data, "branchName") ?? ""}`.trimEnd())
        );
      case "push_error":
        return this.onceLine(
          event.id,
          this.style.red(`! push failed: ${stringField(data, "error") ?? ""}`)
        );
      case "artifact": {
        const kind = stringField(data, "artifactType") ?? "artifact";
        return this.onceLine(
          event.id,
          this.style.dim(`+ ${kind} ${stringField(data, "url") ?? ""}`.trimEnd())
        );
      }
      case "execution_complete":
        return this.renderCompletion(event);
      default:
        return "";
    }
  }

  private renderText(id: string, content: string): string {
    const printed = this.printedText.get(id) ?? "";
    if (content === printed) return "";
    let suffix: string;
    if (content.startsWith(printed)) {
      suffix = content.slice(printed.length);
    } else {
      // The part was rewritten rather than extended; print from where the two diverge.
      let common = 0;
      while (common < printed.length && printed[common] === content[common]) common += 1;
      suffix = `${this.newline()}${content.slice(common)}`;
    }
    this.printedText.set(id, content);
    if (!suffix) return "";
    this.atLineStart = suffix.endsWith("\n");
    return suffix;
  }

  private renderToolCall(event: EventResponse): string {
    const data = event.data;
    const tool = stringField(data, "tool") ?? "tool";
    const status = stringField(data, "status") ?? "pending";
    const previous = this.toolStatus.get(event.id);
    this.toolStatus.set(event.id, status);
    const indent = data.isSubtask === true ? "    " : "  ";

    if (previous === undefined) {
      const args = isRecord(data.args) ? data.args : {};
      const summary = summarizeToolCall(args);
      const head = `${indent}${status === "error" ? "!" : "*"} ${tool}`;
      const room = this.options.width - head.length - 1;
      const line = summary && room > 8 ? `${head} ${truncate(summary, room)}` : head;
      return this.line(status === "error" ? this.style.red(line) : this.style.dim(line));
    }
    if (status === "error" && previous !== "error") {
      const reason = firstLine(stringField(data, "output") ?? "");
      return this.line(
        this.style.red(
          `${indent}! ${tool} failed${reason ? `: ${truncate(reason, this.options.width - indent.length - tool.length - 12)}` : ""}`
        )
      );
    }
    return "";
  }

  private renderCompletion(event: EventResponse): string {
    if (this.once.has(event.id)) return "";
    this.once.add(event.id);
    const data = event.data;
    const cost = numberField(data, "messageCostUsd");
    if (cost !== undefined) this.costUsd = cost;
    const success = data.success === true;
    this.result = {
      success,
      ...(success ? {} : { error: stringField(data, "error") ?? "the prompt failed" }),
      ...(this.costUsd === undefined ? {} : { costUsd: this.costUsd }),
      completedAtMs: event.createdAt,
    };
    return this.newline();
  }

  private onceLine(id: string, text: string): string {
    if (this.once.has(id)) return "";
    this.once.add(id);
    return this.line(text);
  }

  private line(text: string): string {
    const out = `${this.newline()}${text}\n`;
    this.atLineStart = true;
    return out;
  }

  /** A newline when the output stopped mid-line, so whatever is written next starts clean. */
  endLine(): string {
    return this.newline();
  }

  private newline(): string {
    if (this.atLineStart) return "";
    this.atLineStart = true;
    return "\n";
  }
}

/**
 * One line saying what a tool call does: the most telling argument, with whitespace collapsed
 * and the sandbox's checkout prefix (`/workspace/<repo>/`) dropped from paths.
 */
export function summarizeToolCall(args: Record<string, unknown>): string {
  let value: string | undefined;
  for (const key of SUMMARY_KEYS) {
    const candidate = args[key];
    if (typeof candidate === "string" && candidate.trim()) {
      value = candidate;
      break;
    }
  }
  value ??= Object.values(args).find(
    (candidate): candidate is string => typeof candidate === "string" && candidate.trim() !== ""
  );
  if (value === undefined) return "";
  return value
    .replace(/\/workspace\/[^/\s]+\//g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function truncate(text: string, max: number): string {
  if (max <= 1) return "";
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

function firstLine(text: string): string {
  return text.trim().split("\n", 1)[0] ?? "";
}

function detail(text: string | undefined): string {
  return text ? `: ${firstLine(text)}` : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(data: Record<string, unknown>, key: string): string | undefined {
  const value = data[key];
  return typeof value === "string" ? value : undefined;
}

function numberField(data: Record<string, unknown>, key: string): number | undefined {
  const value = data[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
