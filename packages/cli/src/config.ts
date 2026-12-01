/**
 * Where `oi` finds the control plane and the personal access token.
 *
 * The token is read from `OPEN_INSPECT_TOKEN`, else from the file `OPEN_INSPECT_TOKEN_FILE` names,
 * else from `$XDG_CONFIG_HOME/open-inspect/token`. Nothing here ever prints it: errors name the
 * source, never the value.
 */

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface Config {
  baseUrl: string;
  token: string;
  /** Where the token came from, for messages: an env var name or a file path. */
  tokenSource: string;
  /** The web app's origin, when set, for printing links to sessions. */
  webUrl?: string;
  warnings: string[];
}

export interface ConfigSources {
  env: Record<string, string | undefined>;
  /** `--url`, which wins over the environment. */
  url?: string;
  home?: string;
  readFile?: (path: string) => string;
  /** File mode bits, or null when the file does not exist. */
  fileMode?: (path: string) => number | null;
}

export function defaultTokenFile(env: Record<string, string | undefined>, home: string): string {
  const configHome = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  return join(configHome, "open-inspect", "token");
}

export function loadConfig(sources: ConfigSources): Config {
  const { env } = sources;
  const readFile = sources.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  const fileMode =
    sources.fileMode ??
    ((path: string) => {
      try {
        return statSync(path).mode;
      } catch {
        return null;
      }
    });
  const warnings: string[] = [];

  const baseUrl = sources.url?.trim() || env.OPEN_INSPECT_CONTROL_PLANE_URL?.trim();
  if (!baseUrl) {
    throw new ConfigError(
      "OPEN_INSPECT_CONTROL_PLANE_URL is not set. Set it to the control plane's URL (pass --url to override)."
    );
  }

  let token = env.OPEN_INSPECT_TOKEN?.trim();
  let tokenSource = "OPEN_INSPECT_TOKEN";
  if (!token) {
    const explicitFile = env.OPEN_INSPECT_TOKEN_FILE?.trim();
    const file = explicitFile || defaultTokenFile(env, sources.home ?? homedir());
    const mode = fileMode(file);
    if (mode === null) {
      throw new ConfigError(
        explicitFile
          ? `OPEN_INSPECT_TOKEN_FILE names ${file}, which does not exist.`
          : `No token: set OPEN_INSPECT_TOKEN, or put a personal access token in ${file} (chmod 600). ` +
              "Issue one in the web app under Settings > Access tokens."
      );
    }
    if ((mode & 0o077) !== 0) {
      warnings.push(`${file} is readable by other users; run: chmod 600 ${file}`);
    }
    try {
      token = readFile(file).trim();
    } catch (error) {
      throw new ConfigError(
        `Cannot read the token file ${file}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    tokenSource = file;
    if (!token) throw new ConfigError(`The token file ${file} is empty.`);
  }

  const webUrl = env.OPEN_INSPECT_WEB_URL?.trim().replace(/\/+$/, "") || undefined;
  return { baseUrl, token, tokenSource, webUrl, warnings };
}

export function sessionLink(config: Pick<Config, "webUrl">, sessionId: string): string | null {
  return config.webUrl ? `${config.webUrl}/session/${encodeURIComponent(sessionId)}` : null;
}
