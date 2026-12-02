/**
 * Command-line parsing for `oi`, on Node's own `util.parseArgs`: one option table per command,
 * strict, so a mistyped flag is an error rather than part of the prompt.
 *
 * Arguments are refused here on the same terms the MCP server's tool schemas refuse them (page
 * caps, lengths, list sizes, enumerations), so a request `oi` sends is one the MCP server would
 * also have sent.
 */

import { readFileSync } from "node:fs";
import { parseArgs, type ParseArgsConfig } from "node:util";
import {
  DEFAULT_SESSION_LIMIT,
  MAX_EVENT_LIMIT,
  MAX_MESSAGE_LIMIT,
  MAX_SESSION_LIMIT,
  type SkillAssignmentInput,
} from "@open-inspect/shared/control-plane-operations";
import { HARNESS_IDS, type HarnessId } from "@open-inspect/shared/harnesses";
import {
  automationTriggerTypeSchema,
  triggerConfigSchema,
  type AutomationTriggerType,
  type TriggerConfig,
} from "@open-inspect/shared/triggers";
import {
  createAutomationRequestSchema,
  MAX_AUTOMATION_INSTRUCTIONS_LENGTH,
  MAX_AUTOMATION_INVOCATION_LIST_LIMIT,
  MAX_AUTOMATION_LIST_PAGE_SIZE,
  MAX_AUTOMATION_NAME_LENGTH,
  MAX_AUTOMATION_REPOSITORIES,
  sentryClientSecretSchema,
} from "@open-inspect/shared/types/automations";
import { MAX_MCP_SELECTION_SERVERS } from "@open-inspect/shared/types/integrations";
import {
  parseRepositoryFullName,
  type RepositoryPair,
} from "@open-inspect/shared/types/repositories";
import { sessionStatusSchema, type SessionStatus } from "@open-inspect/shared/types/sessions";
import { SKILL_LIST_PAGE_SIZE } from "@open-inspect/shared/types/skills";
import { sessionVisibilitySchema, type SessionVisibility } from "@open-inspect/shared/types/teams";

export const DEFAULT_LIST_LIMIT = DEFAULT_SESSION_LIMIT;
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

/** Where a new session runs and how, shared by `run` and `new`. */
interface SessionTarget {
  repo?: RepositoryPair;
  branch?: string;
  environmentId?: string;
  title?: string;
  model?: string;
  harness?: HarnessId;
  reasoningEffort?: string;
  visibility?: SessionVisibility;
  /** Omitted, the sandbox runs every enabled server in scope; empty (`--no-mcp`) runs none. */
  mcpServerIds?: string[];
}

export interface AutomationRepositoryArg {
  repoOwner: string;
  repoName: string;
  baseBranch?: string;
}

export type Command =
  | { name: "help"; topic?: string }
  | { name: "version" }
  | (Common &
      Follow &
      SessionTarget & {
        name: "run";
        prompt: string;
        detach: boolean;
      })
  | (Common & SessionTarget & { name: "new"; prompt?: string })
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
      offset?: number;
    })
  | (Common & { name: "show"; session: string; limit?: number; cursor?: string; answer: boolean })
  | (Common & {
      name: "events";
      session: string;
      limit?: number;
      cursor?: string;
      type?: string;
      messageId?: string;
    })
  | (Common & {
      name: "diff";
      session: string;
      path?: string;
      repo?: RepositoryPair;
      revisionId?: string;
      fileId?: string;
    })
  | (Common & { name: "models"; all: boolean })
  | (Common & {
      name: "sync";
      session: string;
      force: boolean;
      full: boolean;
      dryRun: boolean;
      repo?: RepositoryPair;
    })
  | (Common & { name: "mcp-servers"; repo?: string })
  | (Common & {
      name: "automations ls";
      search?: string;
      repoOwner?: string;
      repoName?: string;
      limit?: number;
      cursor?: string;
    })
  | (Common & {
      name: "automations create";
      teamId?: string;
      automationName: string;
      instructions: string;
      triggerType?: AutomationTriggerType;
      scheduleCron?: string;
      scheduleTz?: string;
      eventType?: string;
      triggerConfig?: TriggerConfig;
      sentryClientSecret?: string;
      repositories?: AutomationRepositoryArg[];
      environmentIds?: string[];
      harness?: HarnessId;
      model?: string;
      reasoningEffort?: string;
      mcpServerIds?: string[];
    })
  | (Common & { name: "automations trigger"; automation: string })
  | (Common & { name: "automations invocations"; automation: string; limit?: number })
  | (Common & { name: "automations runs"; automation: string; run?: string; limit?: number })
  | (Common & { name: "skills ls"; limit?: number; cursor?: string })
  | (Common & {
      name: "skills import";
      repository: RepositoryPair;
      ref?: string;
      subdirectory?: string;
      skillName?: string;
      assignments?: SkillAssignmentInput[];
    })
  | (Common & { name: "skills update"; skill: string; ref?: string });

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
const SESSION_TARGET: Options = {
  repo: { type: "string", short: "r" },
  branch: { type: "string", short: "b" },
  environment: { type: "string", short: "e" },
  title: { type: "string", short: "t" },
  model: { type: "string", short: "m" },
  harness: { type: "string" },
  reasoning: { type: "string" },
  visibility: { type: "string" },
  mcp: { type: "string", multiple: true },
  "no-mcp": { type: "boolean", default: false },
};
const PAGE: Options = {
  limit: { type: "string", short: "n" },
  cursor: { type: "string" },
};

const COMMAND_OPTIONS: Record<string, Options> = {
  run: { ...COMMON, ...FOLLOW, ...SESSION_TARGET, ...PROMPT_MODEL },
  new: { ...COMMON, ...SESSION_TARGET },
  follow: { ...COMMON, ...FOLLOW, message: { type: "string" } },
  send: { ...COMMON, ...FOLLOW, ...PROMPT_MODEL },
  stop: { ...COMMON },
  ls: {
    ...COMMON,
    status: { type: "string", short: "s" },
    repo: { type: "string", short: "r" },
    limit: { type: "string", short: "n" },
    offset: { type: "string" },
  },
  show: { ...COMMON, ...PAGE, "no-answer": { type: "boolean", default: false } },
  events: {
    ...COMMON,
    ...PAGE,
    type: { type: "string" },
    message: { type: "string" },
  },
  diff: {
    ...COMMON,
    repo: { type: "string", short: "r" },
    revision: { type: "string" },
    "file-id": { type: "string" },
  },
  models: { ...COMMON, all: { type: "boolean", short: "a", default: false } },
  sync: {
    ...COMMON,
    force: { type: "boolean", short: "f", default: false },
    full: { type: "boolean", default: false },
    "dry-run": { type: "boolean", short: "n", default: false },
    repo: { type: "string", short: "r" },
  },
  "mcp-servers": { ...COMMON, repo: { type: "string", short: "r" } },
  "automations ls": {
    ...COMMON,
    ...PAGE,
    search: { type: "string", short: "s" },
    repo: { type: "string", short: "r" },
    owner: { type: "string" },
    "repo-name": { type: "string" },
  },
  "automations create": {
    ...COMMON,
    team: { type: "string" },
    name: { type: "string" },
    instructions: { type: "string", short: "i" },
    trigger: { type: "string" },
    cron: { type: "string" },
    tz: { type: "string" },
    event: { type: "string" },
    "trigger-config": { type: "string" },
    "sentry-secret-file": { type: "string" },
    repo: { type: "string", short: "r", multiple: true },
    environment: { type: "string", short: "e", multiple: true },
    harness: { type: "string" },
    model: { type: "string", short: "m" },
    reasoning: { type: "string" },
    mcp: { type: "string", multiple: true },
  },
  "automations trigger": { ...COMMON },
  "automations invocations": { ...COMMON, limit: { type: "string", short: "n" } },
  "automations runs": { ...COMMON, limit: { type: "string", short: "n" } },
  "skills ls": { ...COMMON, ...PAGE },
  "skills import": {
    ...COMMON,
    ref: { type: "string" },
    path: { type: "string" },
    name: { type: "string" },
    global: { type: "boolean", default: false },
    "for-repo": { type: "string", multiple: true },
    "for-env": { type: "string", multiple: true },
  },
  "skills update": { ...COMMON, ref: { type: "string" } },
};

const ALIASES: Record<string, string> = { list: "ls", continue: "send", watch: "follow" };

/** Commands with subcommands, and what each subcommand is called. */
const GROUPS: Record<string, { subcommands: string[]; aliases: Record<string, string> }> = {
  automations: {
    subcommands: ["ls", "create", "trigger", "invocations", "runs"],
    aliases: { list: "ls", run: "trigger" },
  },
  skills: { subcommands: ["ls", "import", "update"], aliases: { list: "ls" } },
};
const GROUP_ALIASES: Record<string, string> = { automation: "automations", skill: "skills" };

/** Readers for the arguments that name stdin (`-`) or a file, injected so parsing stays testable. */
export interface ArgumentReaders {
  readStdin: () => string;
  readTextFile: (path: string) => string;
}

/**
 * Parse `argv` (without the node and script entries). A prompt given as `-` is read from stdin by
 * the caller; `readStdin` supplies it so parsing stays synchronous and testable.
 */
export function parseCommand(
  argv: readonly string[],
  readStdin: () => string = () => "",
  readTextFile: (path: string) => string = (path) => readFileSync(path, "utf8")
): Command {
  const readers: ArgumentReaders = { readStdin, readTextFile };
  const [first, ...afterFirst] = argv;
  if (first === undefined || first === "help" || first === "--help" || first === "-h") {
    return { name: "help", topic: first === "help" ? afterFirst[0] : undefined };
  }
  if (first === "--version" || first === "-v" || first === "version") return { name: "version" };

  let name = ALIASES[first] ?? first;
  let rest = afterFirst;
  const groupName = GROUP_ALIASES[name] ?? name;
  const group = GROUPS[groupName];
  if (group) {
    const [sub, ...afterSub] = afterFirst;
    if (sub === undefined || sub === "--help" || sub === "-h")
      return { name: "help", topic: groupName };
    const subcommand = group.aliases[sub] ?? sub;
    if (!group.subcommands.includes(subcommand)) {
      throw new UsageError(
        `unknown ${groupName} command: ${sub} (one of ${group.subcommands.join(", ")})`
      );
    }
    name = `${groupName} ${subcommand}`;
    rest = afterSub;
  }
  const options = COMMAND_OPTIONS[name];
  if (!options) throw new UsageError(`unknown command: ${first}`);

  let parsed: ReturnType<typeof parseArgs<{ options: Options; allowPositionals: true }>>;
  try {
    parsed = parseArgs({ args: [...rest], options, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const values = parsed.values as Record<string, string | boolean | string[] | undefined>;
  const positionals = parsed.positionals;
  if (values.help) return { name: "help", topic: name };

  const common: Common = { json: values.json === true, url: str(values.url) };

  switch (name) {
    case "run":
      return {
        name,
        ...common,
        ...sessionTarget(values),
        pollIntervalMs: parseInterval(str(values.interval)),
        prompt: promptFrom(positionals, readers.readStdin, "oi run <prompt>"),
        detach: values.detach === true,
      };
    case "new": {
      const prompt =
        positionals.length === 0
          ? undefined
          : promptFrom(positionals, readers.readStdin, "oi new [prompt]");
      return { name, ...common, ...sessionTarget(values), prompt };
    }
    case "follow":
      return {
        name,
        ...common,
        pollIntervalMs: parseInterval(str(values.interval)),
        session: sessionArg(positionals, 1, "oi follow <session>"),
        messageId: nonEmpty(str(values.message), "--message"),
      };
    case "send":
      return {
        name,
        ...common,
        pollIntervalMs: parseInterval(str(values.interval)),
        session: sessionArg(positionals, null, "oi send <session> <prompt>"),
        prompt: promptFrom(positionals.slice(1), readers.readStdin, "oi send <session> <prompt>"),
        model: nonEmpty(str(values.model), "--model"),
        reasoningEffort: nonEmpty(str(values.reasoning), "--reasoning"),
        detach: values.detach === true,
      };
    case "stop":
      return { name, ...common, session: sessionArg(positionals, 1, "oi stop <session>") };
    case "ls":
      noPositionals(positionals, "oi ls");
      return {
        name,
        ...common,
        status: optionalStatus(str(values.status)),
        repo: optionalRepo(str(values.repo)),
        limit: parseCount(str(values.limit), "--limit", 1, MAX_SESSION_LIMIT) ?? DEFAULT_LIST_LIMIT,
        offset: parseCount(str(values.offset), "--offset", 0, Number.MAX_SAFE_INTEGER),
      };
    case "show":
      return {
        name,
        ...common,
        session: sessionArg(positionals, 1, "oi show <session>"),
        limit: parseCount(str(values.limit), "--limit", 1, MAX_MESSAGE_LIMIT),
        cursor: nonEmpty(str(values.cursor), "--cursor"),
        answer: values["no-answer"] !== true,
      };
    case "events":
      return {
        name,
        ...common,
        session: sessionArg(positionals, 1, "oi events <session>"),
        limit: parseCount(str(values.limit), "--limit", 1, MAX_EVENT_LIMIT),
        cursor: nonEmpty(str(values.cursor), "--cursor"),
        type: nonEmpty(str(values.type), "--type"),
        messageId: nonEmpty(str(values.message), "--message"),
      };
    case "diff": {
      if (positionals.length === 0 || positionals.length > 2) {
        throw new UsageError("usage: oi diff <session> [path]");
      }
      const revisionId = nonEmpty(str(values.revision), "--revision");
      const fileId = nonEmpty(str(values["file-id"]), "--file-id");
      const path = positionals[1];
      if ((revisionId === undefined) !== (fileId === undefined)) {
        throw new UsageError("--revision and --file-id must be given together");
      }
      if (fileId !== undefined && path !== undefined) {
        throw new UsageError("give a path or --revision with --file-id, not both");
      }
      if (path !== undefined && !path.trim()) throw new UsageError("path must not be empty");
      return {
        name,
        ...common,
        session: normalizeSessionRef(positionals[0]),
        path,
        repo: optionalRepo(str(values.repo)),
        revisionId,
        fileId,
      };
    }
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
    case "mcp-servers": {
      noPositionals(positionals, "oi mcp-servers [--repo owner/name]");
      const repo = optionalRepo(str(values.repo));
      return {
        name,
        ...common,
        repo: repo ? `${repo.repoOwner}/${repo.repoName}` : undefined,
      };
    }
    case "automations ls": {
      noPositionals(positionals, "oi automations ls");
      const repo = optionalRepo(str(values.repo));
      const owner = nonEmpty(str(values.owner), "--owner");
      const repoName = nonEmpty(str(values["repo-name"]), "--repo-name");
      if (repo && (owner !== undefined || repoName !== undefined)) {
        throw new UsageError("give --repo owner/name, or --owner and --repo-name, not both");
      }
      return {
        name,
        ...common,
        search: automationSearch(str(values.search)),
        repoOwner: repo?.repoOwner ?? owner,
        repoName: repo?.repoName ?? repoName,
        limit: parseCount(str(values.limit), "--limit", 1, MAX_AUTOMATION_LIST_PAGE_SIZE),
        cursor: nonEmpty(str(values.cursor), "--cursor"),
      };
    }
    case "automations create":
      noPositionals(positionals, "oi automations create --name <name> --instructions <text>");
      return { name, ...common, ...automationCreate(values, readers) };
    case "automations trigger":
      return {
        name,
        ...common,
        automation: idArg(positionals, 1, "oi automations trigger <automation>"),
      };
    case "automations invocations":
      return {
        name,
        ...common,
        automation: idArg(positionals, 1, "oi automations invocations <automation>"),
        limit: parseCount(str(values.limit), "--limit", 1, MAX_AUTOMATION_INVOCATION_LIST_LIMIT),
      };
    case "automations runs": {
      if (positionals.length === 0 || positionals.length > 2) {
        throw new UsageError("usage: oi automations runs <automation> [run]");
      }
      const run = positionals[1] === undefined ? undefined : nonEmpty(positionals[1], "run id");
      const limit = parseCount(
        str(values.limit),
        "--limit",
        1,
        MAX_AUTOMATION_INVOCATION_LIST_LIMIT
      );
      if (run !== undefined && limit !== undefined) {
        throw new UsageError("--limit lists runs; it does not apply to reading one run");
      }
      return {
        name,
        ...common,
        automation: nonEmpty(positionals[0], "automation id") as string,
        run,
        limit,
      };
    }
    case "skills ls":
      noPositionals(positionals, "oi skills ls");
      return {
        name,
        ...common,
        limit: parseCount(str(values.limit), "--limit", 1, SKILL_LIST_PAGE_SIZE),
        cursor: nonEmpty(str(values.cursor), "--cursor"),
      };
    case "skills import": {
      if (positionals.length !== 1) throw new UsageError("usage: oi skills import <owner/name>");
      const repository = parseRepositoryFullName(positionals[0].trim());
      if (!repository) {
        throw new UsageError(`the source repository must be owner/name, got: ${positionals[0]}`);
      }
      return {
        name,
        ...common,
        repository,
        ref: nonEmpty(str(values.ref), "--ref"),
        // A subdirectory may be given as the repository root, which the control plane reads as
        // no subdirectory; only refuse a value that is not there at all.
        subdirectory: str(values.path),
        skillName: str(values.name),
        assignments: skillAssignments(values),
      };
    }
    case "skills update":
      return {
        name,
        ...common,
        skill: idArg(positionals, 1, "oi skills update <skill>"),
        ref: nonEmpty(str(values.ref), "--ref"),
      };
    default:
      throw new UsageError(`unknown command: ${first}`);
  }
}

type Values = Record<string, string | boolean | string[] | undefined>;

function str(value: string | boolean | string[] | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function list(value: string | boolean | string[] | undefined): string[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

function nonEmpty(value: string | undefined, flag: string): string | undefined {
  if (value === undefined) return undefined;
  if (!value.trim()) throw new UsageError(`${flag} must not be empty`);
  return value.trim();
}

function noPositionals(positionals: string[], usage: string): void {
  if (positionals.length > 0) throw new UsageError(`usage: ${usage}`);
}

function sessionTarget(values: Values): SessionTarget {
  const repo = optionalRepo(str(values.repo));
  const environmentId = nonEmpty(str(values.environment), "--environment");
  const branch = nonEmpty(str(values.branch), "--branch");
  if (repo && environmentId) {
    throw new UsageError(
      "target a repository (--repo) or an environment (--environment), not both"
    );
  }
  if (environmentId && branch) {
    throw new UsageError("--branch applies to a repository, not to an environment");
  }
  return {
    repo,
    branch,
    environmentId,
    title: nonEmpty(str(values.title), "--title"),
    model: nonEmpty(str(values.model), "--model"),
    harness: optionalHarness(str(values.harness)),
    reasoningEffort: nonEmpty(str(values.reasoning), "--reasoning"),
    visibility: optionalEnum(
      str(values.visibility),
      "--visibility",
      sessionVisibilitySchema.options
    ),
    mcpServerIds: mcpSelection(list(values.mcp), values["no-mcp"] === true),
  };
}

/** `--mcp id` (repeatable) selects servers; `--no-mcp` selects none; neither leaves the default. */
function mcpSelection(ids: string[] | undefined, none: boolean): string[] | undefined {
  if (none && ids) throw new UsageError("--mcp and --no-mcp cannot be combined");
  if (none) return [];
  return mcpServerIds(ids);
}

function mcpServerIds(ids: string[] | undefined): string[] | undefined {
  if (!ids) return undefined;
  const trimmed = ids.map((id) => nonEmpty(id, "--mcp") as string);
  if (trimmed.length > MAX_MCP_SELECTION_SERVERS) {
    throw new UsageError(`--mcp may be given at most ${MAX_MCP_SELECTION_SERVERS} times`);
  }
  return trimmed;
}

function automationSearch(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  // Trimmed, and blank refused: the route trims this itself and drops the filter when nothing is
  // left, which would answer a blank search with a full unfiltered page that reads as a filtered
  // one. Capped where the route caps it.
  const trimmed = value.trim();
  if (!trimmed) throw new UsageError("--search must not be empty");
  if (trimmed.length > MAX_AUTOMATION_NAME_LENGTH) {
    throw new UsageError(`--search must be at most ${MAX_AUTOMATION_NAME_LENGTH} characters`);
  }
  return trimmed;
}

function automationCreate(
  values: Values,
  readers: ArgumentReaders
): Omit<Extract<Command, { name: "automations create" }>, "name" | keyof Common> {
  const automationName = str(values.name);
  if (automationName === undefined || automationName.length === 0) {
    throw new UsageError("--name is required");
  }
  if (automationName.length > MAX_AUTOMATION_NAME_LENGTH) {
    throw new UsageError(`--name must be at most ${MAX_AUTOMATION_NAME_LENGTH} characters`);
  }
  const instructionsArg = str(values.instructions);
  if (instructionsArg === undefined)
    throw new UsageError("--instructions is required (or - for stdin)");
  const instructions = instructionsArg === "-" ? readers.readStdin() : instructionsArg;
  if (!instructions.trim()) throw new UsageError("--instructions must not be empty");
  if (instructions.length > MAX_AUTOMATION_INSTRUCTIONS_LENGTH) {
    throw new UsageError(
      `--instructions must be at most ${MAX_AUTOMATION_INSTRUCTIONS_LENGTH} characters`
    );
  }

  const team = str(values.team);
  if (team !== undefined && !createAutomationRequestSchema.shape.teamId.safeParse(team).success) {
    throw new UsageError(`--team must be a team id (team_…), got: ${team}`);
  }

  const triggerType = optionalEnum(
    str(values.trigger),
    "--trigger",
    automationTriggerTypeSchema.options
  );

  let triggerConfig: TriggerConfig | undefined;
  const triggerConfigArg = str(values["trigger-config"]);
  if (triggerConfigArg !== undefined) {
    let raw: unknown;
    try {
      raw = JSON.parse(triggerConfigArg);
    } catch {
      throw new UsageError("--trigger-config must be JSON");
    }
    const parsed = triggerConfigSchema.safeParse(raw);
    if (!parsed.success) {
      throw new UsageError(
        `--trigger-config is not a trigger configuration: ${parsed.error.message}`
      );
    }
    triggerConfig = parsed.data;
  }

  // Read from a file or stdin, never from the command line, where it would land in the shell
  // history and the process list.
  let sentryClientSecret: string | undefined;
  const secretFile = str(values["sentry-secret-file"]);
  if (secretFile !== undefined) {
    const secret = (
      secretFile === "-" ? readers.readStdin() : readers.readTextFile(secretFile)
    ).replace(/\r?\n$/, "");
    if (!sentryClientSecretSchema.safeParse(secret).success) {
      throw new UsageError("--sentry-secret-file holds no secret");
    }
    sentryClientSecret = secret;
  }
  if (secretFile === "-" && instructionsArg === "-") {
    throw new UsageError("only one of --instructions and --sentry-secret-file can read stdin");
  }

  const repositories = list(values.repo)?.map(automationRepository);
  if (repositories && repositories.length > MAX_AUTOMATION_REPOSITORIES) {
    throw new UsageError(`--repo may be given at most ${MAX_AUTOMATION_REPOSITORIES} times`);
  }

  return {
    teamId: team,
    automationName,
    instructions,
    triggerType,
    scheduleCron: nonEmpty(str(values.cron), "--cron"),
    scheduleTz: nonEmpty(str(values.tz), "--tz"),
    eventType: nonEmpty(str(values.event), "--event"),
    triggerConfig,
    sentryClientSecret,
    repositories,
    environmentIds: list(values.environment)?.map((id) => nonEmpty(id, "--environment") as string),
    harness: optionalHarness(str(values.harness)),
    model: nonEmpty(str(values.model), "--model"),
    reasoningEffort: nonEmpty(str(values.reasoning), "--reasoning"),
    mcpServerIds: mcpServerIds(list(values.mcp)),
  };
}

/** `owner/name` or `owner/name@branch`; the branch may itself contain `/`. */
function automationRepository(value: string): AutomationRepositoryArg {
  const at = value.indexOf("@");
  const fullName = (at === -1 ? value : value.slice(0, at)).trim();
  const branch = at === -1 ? undefined : value.slice(at + 1).trim();
  const repository = parseRepositoryFullName(fullName);
  if (!repository) throw new UsageError(`--repo must be owner/name[@branch], got: ${value}`);
  if (branch !== undefined && !branch) throw new UsageError(`--repo has an empty branch: ${value}`);
  return { ...repository, ...(branch ? { baseBranch: branch } : {}) };
}

function skillAssignments(values: Values): SkillAssignmentInput[] | undefined {
  const assignments: SkillAssignmentInput[] = [];
  if (values.global === true) assignments.push({ type: "global" });
  for (const value of list(values["for-repo"]) ?? []) {
    const repository = parseRepositoryFullName(value.trim());
    if (!repository) throw new UsageError(`--for-repo must be owner/name, got: ${value}`);
    assignments.push({ type: "repository", repository });
  }
  for (const value of list(values["for-env"]) ?? []) {
    assignments.push({
      type: "environment",
      environmentId: nonEmpty(value, "--for-env") as string,
    });
  }
  return assignments.length > 0 ? assignments : undefined;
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

function idArg(positionals: string[], exact: number, usage: string): string {
  if (positionals.length !== exact) throw new UsageError(`usage: ${usage}`);
  const id = positionals[0].trim();
  if (!id) throw new UsageError(`usage: ${usage}`);
  return id;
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
  return optionalEnum(value, "--harness", HARNESS_IDS);
}

function optionalEnum<T extends string>(
  value: string | undefined,
  flag: string,
  allowed: readonly T[]
): T | undefined {
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) {
    throw new UsageError(`${flag} must be one of ${allowed.join(", ")}, got: ${value}`);
  }
  return value as T;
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

/** A whole number in `[min, max]`, or undefined when the flag was not given. */
function parseCount(
  value: string | undefined,
  flag: string,
  min: number,
  max: number
): number | undefined {
  if (value === undefined) return undefined;
  const count = Number(value);
  if (!value.trim() || !Number.isInteger(count) || count < min || count > max) {
    throw new UsageError(
      max === Number.MAX_SAFE_INTEGER
        ? `${flag} must be a whole number from ${min}`
        : `${flag} must be a whole number from ${min} to ${max}`
    );
  }
  return count;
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

Sessions:
  oi run [options] <prompt>        start a session on this repository and follow it
  oi new [options] [prompt]        start a session (optionally with a first prompt) and return
  oi follow <session>              stream a session's current prompt until it finishes
  oi send <session> <prompt>       continue a session with another prompt, and follow it
  oi stop <session>                stop the prompt a session is running
  oi ls                            list recent sessions
  oi show <session>                a session's prompts, their status and errors, and the answer
  oi events <session>              a session's event timeline, one page at a time
  oi diff <session> [path]         the files a session changed, or one file's patch
  oi sync <session>                apply the session's changes to this working tree
  oi models                        list the models you can choose
  oi mcp-servers                   list the MCP servers a session can run

Automations and skills:
  oi automations ls                list automations
  oi automations create            create an automation (enabled on creation)
  oi automations trigger <id>      run an automation now, outside its schedule
  oi automations invocations <id>  an automation's recent firings and their runs
  oi automations runs <id> [run]   an automation's recent runs, or one run
  oi skills ls                     list managed skills
  oi skills import <owner/name>    create a skill from a SKILL.md in a repository
  oi skills update <skill>         re-import a skill from its repository

A prompt of - is read from stdin. <session> is a session id or its web app link.

run, new: -r, --repo owner/name   -b, --branch name   -e, --environment env_id
          -t, --title text   -m, --model id   --harness ${HARNESS_IDS.join("|")}
          --reasoning effort   --visibility ${sessionVisibilitySchema.options.join("|")}
          --mcp server_id (repeatable; default: every enabled server in scope)   --no-mcp
run:      -d, --detach (start it and return)   --interval seconds
follow:   --message id (default: the running prompt, else the latest)   --interval seconds
send:     -m, --model id   --reasoning effort   -d, --detach   --interval seconds
ls:       -s, --status status   -r, --repo owner/name   -n, --limit n   --offset n
show:     -n, --limit n   --cursor c   --no-answer (skip reading the final answer)
events:   -n, --limit n (default 100, at most ${MAX_EVENT_LIMIT})   --cursor c   --type event_type
          --message id
diff:     -r, --repo owner/name (when the session has several)
          --revision id --file-id id (read one patch by id instead of by path)
models:   -a, --all (include models this installation has not enabled)
sync:     -f, --force (allow a dirty working tree)   --full (re-apply the whole diff,
          not only what changed since the last sync)   -n, --dry-run   -r, --repo owner/name
mcp-servers:          -r, --repo owner/name (only servers in scope for it)
automations ls:       -s, --search text   -r, --repo owner/name (or --owner, --repo-name)
                      -n, --limit n   --cursor c
automations create:   --name text   -i, --instructions text|-   --trigger type (default schedule)
                      --cron expr   --tz zone (default UTC)   --event type
                      --trigger-config json   --sentry-secret-file path|-
                      -r, --repo owner/name[@branch] (repeatable)   -e, --environment env_id
                      (repeatable)   --team team_id   -m, --model id   --harness name
                      --reasoning effort   --mcp server_id (repeatable)
automations invocations, runs:  -n, --limit n
skills ls:            -n, --limit n   --cursor c
skills import:        --ref ref   --path subdirectory   --name name   --global
                      --for-repo owner/name (repeatable)   --for-env env_id (repeatable)
skills update:        --ref ref

Every command: --json (machine-readable output)   --url (control plane URL)   -h, --help

Configuration:
  OPEN_INSPECT_CONTROL_PLANE_URL   control plane base URL (https, or http on localhost)
  OPEN_INSPECT_TOKEN               personal access token (oi_pat_...), or
  OPEN_INSPECT_TOKEN_FILE          a file holding it; defaults to
                                   $XDG_CONFIG_HOME/open-inspect/token (~/.config/...)
  OPEN_INSPECT_WEB_URL             optional; prints links to sessions in the web app

Exit status: 0 success, 1 a request was refused or failed, the prompt failed, or sync left
conflicts or skipped files, 2 usage or configuration error, 3 control plane unreachable,
130 detached with Ctrl-C.
`;
