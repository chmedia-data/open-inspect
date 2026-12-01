/**
 * Command-line parsing for `oi`, on Node's own `util.parseArgs`: one option table per command,
 * strict, so a mistyped flag is an error rather than part of the prompt.
 */

import { parseArgs, type ParseArgsConfig } from "node:util";
import { HARNESS_IDS, type HarnessId } from "@open-inspect/shared/harnesses";
import {
  parseRepositoryFullName,
  type RepositoryPair,
} from "@open-inspect/shared/types/repositories";
import { sessionStatusSchema, type SessionStatus } from "@open-inspect/shared/types/sessions";

export const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;
export const DEFAULT_POLL_INTERVAL_MS = 1_500;
const MIN_POLL_INTERVAL_MS = 500;

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

interface Common {
  json: boolean;
  url?: string;
}

interface Follow {
  /** Milliseconds between polls of the event timeline (`--interval` takes seconds). */
  pollIntervalMs: number;
}

export type Command =
  | { name: "help"; topic?: string }
  | { name: "version" }
  | (Common &
      Follow & {
        name: "run";
        prompt: string;
        repo?: RepositoryPair;
        branch?: string;
        title?: string;
        model?: string;
        harness?: HarnessId;
        reasoningEffort?: string;
        detach: boolean;
      })
  | (Common & Follow & { name: "follow"; session: string; messageId?: string })
  | (Common &
      Follow & {
        name: "send";
        session: string;
        prompt: string;
        model?: string;
        reasoningEffort?: string;
        detach: boolean;
      })
  | (Common & { name: "stop"; session: string })
  | (Common & {
      name: "ls";
      status?: SessionStatus;
      repo?: RepositoryPair;
      limit: number;
    })
  | (Common & { name: "models"; all: boolean })
  | (Common & {
      name: "sync";
      session: string;
      force: boolean;
      full: boolean;
      dryRun: boolean;
      repo?: RepositoryPair;
    });

type Options = NonNullable<ParseArgsConfig["options"]>;

const COMMON: Options = {
  json: { type: "boolean", default: false },
  url: { type: "string" },
  help: { type: "boolean", short: "h", default: false },
};
const FOLLOW: Options = { interval: { type: "string" } };
const PROMPT_MODEL: Options = {
  model: { type: "string", short: "m" },
  reasoning: { type: "string" },
  detach: { type: "boolean", short: "d", default: false },
};

const COMMAND_OPTIONS: Record<string, Options> = {
  run: {
    ...COMMON,
    ...FOLLOW,
    ...PROMPT_MODEL,
    repo: { type: "string", short: "r" },
    branch: { type: "string", short: "b" },
    title: { type: "string", short: "t" },
    harness: { type: "string" },
  },
  follow: { ...COMMON, ...FOLLOW, message: { type: "string" } },
  send: { ...COMMON, ...FOLLOW, ...PROMPT_MODEL },
  stop: { ...COMMON },
  ls: {
    ...COMMON,
    status: { type: "string", short: "s" },
    repo: { type: "string", short: "r" },
    limit: { type: "string", short: "n" },
  },
  models: { ...COMMON, all: { type: "boolean", short: "a", default: false } },
  sync: {
    ...COMMON,
    force: { type: "boolean", short: "f", default: false },
    full: { type: "boolean", default: false },
    "dry-run": { type: "boolean", short: "n", default: false },
    repo: { type: "string", short: "r" },
  },
};

const ALIASES: Record<string, string> = { list: "ls", continue: "send", watch: "follow" };

/**
 * Parse `argv` (without the node and script entries). A prompt given as `-` is read from stdin by
 * the caller; `readStdin` supplies it so parsing stays synchronous and testable.
 */
export function parseCommand(argv: readonly string[], readStdin: () => string = () => ""): Command {
  const [first, ...rest] = argv;
  if (first === undefined || first === "help" || first === "--help" || first === "-h") {
    return { name: "help", topic: first === "help" ? rest[0] : undefined };
  }
  if (first === "--version" || first === "-v" || first === "version") return { name: "version" };

  const name = ALIASES[first] ?? first;
  const options = COMMAND_OPTIONS[name];
  if (!options) throw new UsageError(`unknown command: ${first}`);

  let parsed: ReturnType<typeof parseArgs<{ options: Options; allowPositionals: true }>>;
  try {
    parsed = parseArgs({ args: [...rest], options, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const values = parsed.values as Record<string, string | boolean | undefined>;
  const positionals = parsed.positionals;
  if (values.help) return { name: "help", topic: name };

  const common: Common = { json: values.json === true, url: str(values.url) };
  const pollIntervalMs = parseInterval(str(values.interval));

  switch (name) {
    case "run":
      return {
        name,
        ...common,
        pollIntervalMs,
        prompt: promptFrom(positionals, readStdin, "oi run <prompt>"),
        repo: optionalRepo(str(values.repo)),
        branch: nonEmpty(str(values.branch), "--branch"),
        title: nonEmpty(str(values.title), "--title"),
        model: nonEmpty(str(values.model), "--model"),
        harness: optionalHarness(str(values.harness)),
        reasoningEffort: nonEmpty(str(values.reasoning), "--reasoning"),
        detach: values.detach === true,
      };
    case "follow":
      return {
        name,
        ...common,
        pollIntervalMs,
        session: sessionArg(positionals, 1, "oi follow <session>"),
        messageId: nonEmpty(str(values.message), "--message"),
      };
    case "send":
      return {
        name,
        ...common,
        pollIntervalMs,
        session: sessionArg(positionals, null, "oi send <session> <prompt>"),
        prompt: promptFrom(positionals.slice(1), readStdin, "oi send <session> <prompt>"),
        model: nonEmpty(str(values.model), "--model"),
        reasoningEffort: nonEmpty(str(values.reasoning), "--reasoning"),
        detach: values.detach === true,
      };
    case "stop":
      return { name, ...common, session: sessionArg(positionals, 1, "oi stop <session>") };
    case "ls":
      return {
        name,
        ...common,
        status: optionalStatus(str(values.status)),
        repo: optionalRepo(str(values.repo)),
        limit: parseLimit(str(values.limit)),
      };
    case "models":
      if (positionals.length > 0) throw new UsageError("usage: oi models [--all]");
      return { name, ...common, all: values.all === true };
    case "sync":
      return {
        name,
        ...common,
        session: sessionArg(positionals, 1, "oi sync <session>"),
        force: values.force === true,
        full: values.full === true,
        dryRun: values["dry-run"] === true,
        repo: optionalRepo(str(values.repo)),
      };
    default:
      throw new UsageError(`unknown command: ${first}`);
  }
}

function str(value: string | boolean | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function nonEmpty(value: string | undefined, flag: string): string | undefined {
  if (value === undefined) return undefined;
  if (!value.trim()) throw new UsageError(`${flag} must not be empty`);
  return value.trim();
}

/**
 * A session as typed: its id, or a link to it in the web app (the last path segment). `exact`
 * is the number of positionals the command takes, or null when more may follow.
 */
function sessionArg(positionals: string[], exact: number | null, usage: string): string {
  if (positionals.length === 0 || (exact !== null && positionals.length !== exact)) {
    throw new UsageError(`usage: ${usage}`);
  }
  return normalizeSessionRef(positionals[0]);
}

export function normalizeSessionRef(value: string): string {
  const trimmed = value.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const segments = new URL(trimmed).pathname.split("/").filter(Boolean);
      const last = segments.at(-1);
      if (last) return decodeURIComponent(last);
    } catch {
      // Fall through to the value as typed; the control plane will say it is not a session.
    }
  }
  if (!trimmed) throw new UsageError("session id must not be empty");
  return trimmed;
}

function promptFrom(positionals: string[], readStdin: () => string, usage: string): string {
  const prompt =
    positionals.length === 1 && positionals[0] === "-" ? readStdin() : positionals.join(" ");
  if (!prompt.trim()) throw new UsageError(`usage: ${usage} (or - to read it from stdin)`);
  return prompt;
}

function optionalRepo(value: string | undefined): RepositoryPair | undefined {
  if (value === undefined) return undefined;
  const repository = parseRepositoryFullName(value.trim());
  if (!repository) throw new UsageError(`--repo must be owner/name, got: ${value}`);
  return repository;
}

function optionalHarness(value: string | undefined): HarnessId | undefined {
  if (value === undefined) return undefined;
  if (!(HARNESS_IDS as readonly string[]).includes(value)) {
    throw new UsageError(`--harness must be one of ${HARNESS_IDS.join(", ")}, got: ${value}`);
  }
  return value as HarnessId;
}

function optionalStatus(value: string | undefined): SessionStatus | undefined {
  if (value === undefined) return undefined;
  const parsed = sessionStatusSchema.safeParse(value);
  if (!parsed.success) {
    throw new UsageError(
      `--status must be one of ${sessionStatusSchema.options.join(", ")}, got: ${value}`
    );
  }
  return parsed.data;
}

function parseLimit(value: string | undefined): number {
  if (value === undefined) return DEFAULT_LIST_LIMIT;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
    throw new UsageError(`--limit must be a whole number from 1 to ${MAX_LIST_LIMIT}`);
  }
  return limit;
}

function parseInterval(value: string | undefined): number {
  if (value === undefined) return DEFAULT_POLL_INTERVAL_MS;
  const seconds = Number(value);
  const ms = Math.round(seconds * 1000);
  if (!Number.isFinite(seconds) || ms < MIN_POLL_INTERVAL_MS) {
    throw new UsageError(`--interval must be at least ${MIN_POLL_INTERVAL_MS / 1000} seconds`);
  }
  return ms;
}

export const USAGE = `oi: work with Open-Inspect sessions from the terminal

Usage:
  oi run [options] <prompt>        start a session on this repository and follow it
  oi follow <session>              stream a session's current prompt until it finishes
  oi send <session> <prompt>       continue a session with another prompt, and follow it
  oi stop <session>                stop the prompt a session is running
  oi ls                            list recent sessions
  oi models                        list the models you can choose
  oi sync <session>                apply the session's changes to this working tree

A prompt of - is read from stdin. <session> is a session id or its web app link.

run:     -r, --repo owner/name   -b, --branch name   -t, --title text
         -m, --model id   --harness ${HARNESS_IDS.join("|")}   --reasoning effort
         -d, --detach (start it and return)   --interval seconds
follow:  --message id (default: the running prompt, else the latest)   --interval seconds
send:    -m, --model id   --reasoning effort   -d, --detach   --interval seconds
ls:      -s, --status status   -r, --repo owner/name   -n, --limit n
models:  -a, --all (include models this installation has not enabled)
sync:    -f, --force (allow a dirty working tree)   --full (re-apply the whole diff,
         not only what changed since the last sync)   -n, --dry-run   -r, --repo owner/name

Every command: --json (machine-readable output)   --url (control plane URL)   -h, --help

Configuration:
  OPEN_INSPECT_CONTROL_PLANE_URL   control plane base URL (https, or http on localhost)
  OPEN_INSPECT_TOKEN               personal access token (oi_pat_...), or
  OPEN_INSPECT_TOKEN_FILE          a file holding it; defaults to
                                   $XDG_CONFIG_HOME/open-inspect/token (~/.config/...)
  OPEN_INSPECT_WEB_URL             optional; prints links to sessions in the web app

Exit status: 0 success, 1 the prompt failed or sync left conflicts or skipped files,
2 usage or configuration error, 3 control plane unreachable, 130 detached with Ctrl-C.
`;
