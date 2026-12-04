/**
 * `oi`: Open-Inspect sessions from the terminal.
 *
 * Authenticates with a personal access token, so it can do exactly what the token was granted and
 * nothing more; the control plane enforces that. See README.md for the commands.
 */

import { readFileSync } from "node:fs";
import { ControlPlaneClient, ControlPlaneError } from "@open-inspect/shared/control-plane-client";
import { PROVIDER_ACCOUNT_OWNER_ONLY_CODE } from "@open-inspect/shared/types/provider-accounts";
import {
  TOKEN_REQUIREMENTS,
  type ControlPlaneOperation,
} from "@open-inspect/shared/control-plane-operations";
import { parseCommand, USAGE, UsageError, type Command } from "./args";
import {
  EXIT_DETACHED,
  EXIT_FAILED,
  EXIT_UNREACHABLE,
  EXIT_USAGE,
  followCommand,
  lsCommand,
  modelsCommand,
  newCommand,
  runCommand,
  sendCommand,
  stopCommand,
  syncCommand,
  type Io,
} from "./commands";
import { ConfigError, loadConfig, type Config } from "./config";
import { GitError } from "./git";
import { diffCommand, eventsCommand, showCommand } from "./inspect";
import {
  automationsCreateCommand,
  automationsInvocationsCommand,
  automationsLsCommand,
  automationsRunsCommand,
  automationsTriggerCommand,
  mcpServersCommand,
  skillsImportCommand,
  skillsLsCommand,
  skillsUpdateCommand,
} from "./manage";
import { SyncError } from "./sync";

const VERSION = "0.1.0";
const DEFAULT_WIDTH = 100;

type ApiCommandName = Exclude<Command["name"], "help" | "version">;

const HANDLERS: Record<ApiCommandName, unknown> = {
  run: runCommand,
  new: newCommand,
  follow: followCommand,
  send: sendCommand,
  stop: stopCommand,
  ls: lsCommand,
  show: showCommand,
  events: eventsCommand,
  diff: diffCommand,
  models: modelsCommand,
  sync: syncCommand,
  "mcp-servers": mcpServersCommand,
  "automations ls": automationsLsCommand,
  "automations create": automationsCreateCommand,
  "automations trigger": automationsTriggerCommand,
  "automations invocations": automationsInvocationsCommand,
  "automations runs": automationsRunsCommand,
  "skills ls": skillsLsCommand,
  "skills import": skillsImportCommand,
  "skills update": skillsUpdateCommand,
};

/** The MCP tool each command does the work of, for naming the grant a refusal did not. */
const OPERATIONS: Record<ApiCommandName, ControlPlaneOperation> = {
  run: "create_session",
  new: "create_session",
  follow: "get_session_events",
  send: "send_prompt",
  stop: "stop_session",
  ls: "list_sessions",
  show: "get_session_messages",
  events: "get_session_events",
  diff: "get_session_diff",
  models: "list_models",
  sync: "get_session_diff",
  "mcp-servers": "list_mcp_servers",
  "automations ls": "list_automations",
  "automations create": "create_automation",
  "automations trigger": "trigger_automation",
  "automations invocations": "list_automation_invocations",
  "automations runs": "get_automation_run",
  "skills ls": "list_skills",
  "skills import": "import_skill_from_git",
  "skills update": "update_skill_from_git",
};

/** What the token needs for `name`, as the MCP server's tool descriptions state it. */
export function tokenRequirement(name: ApiCommandName): string {
  return TOKEN_REQUIREMENTS[OPERATIONS[name]];
}

/** What to tell the user about a failure, and the exit status it maps to. */
export function explainError(
  error: unknown,
  config: Config | null,
  command?: Command
): { message: string; code: number } {
  if (error instanceof UsageError)
    return { message: `${error.message}\nRun oi --help for usage.`, code: EXIT_USAGE };
  if (error instanceof ConfigError) return { message: error.message, code: EXIT_USAGE };
  if (error instanceof ControlPlaneError) {
    if (error.reason === "config") return { message: error.message, code: EXIT_USAGE };
    if (error.reason === "unreachable" || error.reason === "timeout") {
      const where = config?.baseUrl ?? "the control plane";
      return {
        message:
          `cannot reach the control plane at ${where} (${error.message}).\n` +
          "If you reach it through a tunnel (on the pilot, the SSM port forward to localhost:8787), " +
          "check that the tunnel is up, then retry.",
        code: EXIT_UNREACHABLE,
      };
    }
    // A `permission_required` names its permission, and the client's hint repeats it. Other 403s
    // do not say which grant was missing, so name what this command needs. A session on someone
    // else's subscription account refuses whatever the token holds, and says so itself.
    if (
      error.status === 403 &&
      error.refusal?.code !== "permission_required" &&
      error.refusal?.code !== PROVIDER_ACCOUNT_OWNER_ONLY_CODE &&
      command &&
      command.name !== "help" &&
      command.name !== "version"
    ) {
      return {
        message: `${error.message}\noi ${command.name} needs a token granted ${tokenRequirement(command.name)}.`,
        code: EXIT_FAILED,
      };
    }
    return { message: error.message, code: EXIT_FAILED };
  }
  if (error instanceof SyncError || error instanceof GitError)
    return { message: error.message, code: EXIT_FAILED };
  return { message: error instanceof Error ? error.message : String(error), code: EXIT_FAILED };
}

export async function main(
  argv: readonly string[],
  env: Record<string, string | undefined>
): Promise<number> {
  let command: Command;
  let config: Config | null = null;
  try {
    command = parseCommand(
      argv,
      () => readFileSync(0, "utf8"),
      (path) => readFileSync(path, "utf8")
    );
  } catch (error) {
    const { message, code } = explainError(error, null);
    process.stderr.write(`oi: ${message}\n`);
    return code;
  }
  if (command.name === "help") {
    process.stdout.write(USAGE);
    return 0;
  }
  if (command.name === "version") {
    process.stdout.write(`oi ${VERSION}\n`);
    return 0;
  }

  const controller = new AbortController();
  let interrupts = 0;
  const onInterrupt = () => {
    interrupts += 1;
    // The first Ctrl-C detaches cleanly; a second one leaves at once.
    if (interrupts > 1) process.exit(EXIT_DETACHED);
    controller.abort(new Error("detached"));
  };
  process.on("SIGINT", onInterrupt);

  try {
    config = loadConfig({ env, url: command.url });
    for (const warning of config.warnings) process.stderr.write(`oi: warning: ${warning}\n`);
    const client = new ControlPlaneClient({
      baseUrl: config.baseUrl,
      token: config.token,
    }).withSignal(controller.signal);
    const color = process.stdout.isTTY === true && !env.NO_COLOR && !command.json;
    const io: Io = {
      cwd: process.cwd(),
      out: (text) => process.stdout.write(text),
      err: (text) => process.stderr.write(text),
      color,
      width: process.stdout.columns || DEFAULT_WIDTH,
      signal: controller.signal,
      now: () => Date.now(),
    };
    const handler = HANDLERS[command.name] as (
      api: ControlPlaneClient,
      config: Config,
      io: Io,
      command: Command
    ) => Promise<number>;
    return await handler(client, config, io, command);
  } catch (error) {
    if (controller.signal.aborted) {
      process.stderr.write("oi: detached; nothing was stopped\n");
      return EXIT_DETACHED;
    }
    const { message, code } = explainError(error, config, command);
    process.stderr.write(`oi: ${message}\n`);
    return code;
  } finally {
    process.off("SIGINT", onInterrupt);
  }
}

// Imported for `main` and `explainError` alone by the tests, which set VITEST.
if (!process.env.VITEST) {
  main(process.argv.slice(2), process.env).then(
    // exitCode rather than exit(): exit() can cut off output still flushing to a pipe.
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`oi: fatal: ${error instanceof Error ? error.stack : String(error)}\n`);
      process.exit(EXIT_FAILED);
    }
  );
}
