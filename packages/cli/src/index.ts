/**
 * `oi`: Open-Inspect sessions from the terminal.
 *
 * Authenticates with a personal access token, so it can do exactly what the token was granted and
 * nothing more; the control plane enforces that. See README.md for the commands.
 */

import { readFileSync } from "node:fs";
import { ControlPlaneClient, ControlPlaneError } from "@open-inspect/shared/control-plane-client";
import { parseCommand, USAGE, UsageError, type Command } from "./args";
import {
  EXIT_DETACHED,
  EXIT_FAILED,
  EXIT_UNREACHABLE,
  EXIT_USAGE,
  followCommand,
  lsCommand,
  modelsCommand,
  runCommand,
  sendCommand,
  stopCommand,
  syncCommand,
  type Io,
} from "./commands";
import { ConfigError, loadConfig, type Config } from "./config";
import { GitError } from "./git";
import { SyncError } from "./sync";

const VERSION = "0.1.0";
const DEFAULT_WIDTH = 100;

const HANDLERS = {
  run: runCommand,
  follow: followCommand,
  send: sendCommand,
  stop: stopCommand,
  ls: lsCommand,
  models: modelsCommand,
  sync: syncCommand,
} as const;

/** What to tell the user about a failure, and the exit status it maps to. */
export function explainError(
  error: unknown,
  config: Config | null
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
    command = parseCommand(argv, () => readFileSync(0, "utf8"));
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
    const { message, code } = explainError(error, config);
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
