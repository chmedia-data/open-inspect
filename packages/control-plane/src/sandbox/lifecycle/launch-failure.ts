import { SandboxProviderError } from "../provider";
import { SandboxLaunchExpiredError } from "./startup-errors";

/**
 * What a failed sandbox launch means for the work waiting on it, handed to the
 * session after the attempt has released its startup flags.
 *
 * `retrying` is true when another attempt follows automatically (a transient
 * provider error while the circuit breaker still admits launches); queued
 * prompts then stay pending. Otherwise nothing will start a sandbox for them,
 * so the session fails them with `reason` instead of leaving them pending.
 */
export interface SandboxLaunchFailure {
  reason: string;
  retrying: boolean;
}

/** Upper bound on a provider message shown to users; logs keep the full error. */
const MAX_PROVIDER_DETAIL_CHARS = 240;

const LAUNCH_FAILURE_PREFIX = "The sandbox could not start";

/**
 * The user-facing reason for a launch that failed with `error`.
 *
 * Provider errors are written to be read (`Docker Engine POST failed (HTTP
 * 404)`, a quota message), so their text is kept, reduced to one line and
 * scrubbed of anything credential-shaped: a provider that echoes a request URL,
 * header, or response body must not turn that into a persisted, broadcast
 * reason. Any other error is internal and is reported without its text; the
 * log line written alongside keeps the full error.
 */
export function describeLaunchFailure(error: unknown): string {
  if (!(error instanceof SandboxProviderError)) {
    return `${LAUNCH_FAILURE_PREFIX} because of an internal error. Details are in the control plane logs.`;
  }
  const detail = redactProviderDetail(error.message);
  return detail ? `${LAUNCH_FAILURE_PREFIX}: ${detail}` : `${LAUNCH_FAILURE_PREFIX}.`;
}

/** The reason for the failure that opened the circuit breaker. */
export function describeRepeatedLaunchFailure(reason: string, failureCount: number): string {
  const attempts = `${LAUNCH_FAILURE_PREFIX} after ${failureCount} attempts`;
  const detail = reason.startsWith(`${LAUNCH_FAILURE_PREFIX}: `)
    ? reason.slice(LAUNCH_FAILURE_PREFIX.length + 2)
    : reason;
  return `${attempts}: ${detail}`;
}

/** The reason for a launch the open circuit breaker refused. */
export function describeBreakerRefusal(failureCount: number, waitTimeMs: number): string {
  const waitSeconds = Math.max(1, Math.ceil(waitTimeMs / 1000));
  return (
    `${LAUNCH_FAILURE_PREFIX}: it failed ${failureCount} times in a row, so automatic attempts ` +
    `are paused for ${waitSeconds} seconds. Retry, or send a new message, to try again now.`
  );
}

/**
 * Whether another attempt may succeed without anyone changing anything: only
 * a provider error the provider itself calls transient. A launch that expired
 * before it began fails the same way until the sandbox settings change.
 */
export function isRetryableLaunchError(error: unknown): boolean {
  return (
    error instanceof SandboxProviderError &&
    error.errorType === "transient" &&
    !(error instanceof SandboxLaunchExpiredError)
  );
}

const REDACTED = "[redacted]";

/**
 * Patterns that can carry a credential in provider error text. Order matters:
 * whole URLs are reduced before the generic token rule sees their parts.
 */
const CREDENTIAL_PATTERNS: Array<[RegExp, string]> = [
  // userinfo in a URL: scheme://user:pass@host
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, `$1${REDACTED}@`],
  // query strings and fragments in a URL carry signatures and tokens
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s?#]+)[?#][^\s]*/gi, `$1?${REDACTED}`],
  // Authorization header values
  [/\b(bearer|basic|token)\s+[^\s,;]+/gi, `$1 ${REDACTED}`],
  // key=value and "key": "value" pairs whose key names a secret
  [
    /\b([a-z0-9_-]*(?:token|secret|password|passwd|apikey|api_key|signature|credential|auth)[a-z0-9_-]*)(["']?\s*[:=]\s*["']?)[^\s"',;&]+/gi,
    `$1$2${REDACTED}`,
  ],
  // well-known token prefixes (GitHub, Slack, OpenAI/Anthropic style keys)
  [/\b(?:gh[pousr]_|github_pat_|xox[abprs]-|sk-)[A-Za-z0-9_-]{6,}/g, REDACTED],
  // long opaque strings: hashes, JWT segments, keys
  [/[A-Za-z0-9+/_=-]{40,}/g, REDACTED],
];

function redactProviderDetail(message: string): string {
  const firstLine =
    message
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  let detail = firstLine;
  for (const [pattern, replacement] of CREDENTIAL_PATTERNS) {
    detail = detail.replace(pattern, replacement);
  }
  if (detail.length > MAX_PROVIDER_DETAIL_CHARS) {
    detail = `${detail.slice(0, MAX_PROVIDER_DETAIL_CHARS - 3).trimEnd()}...`;
  }
  return detail;
}
