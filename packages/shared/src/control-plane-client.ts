/**
 * Control-plane client for local tools that act as a user: the MCP server and the `oi` CLI.
 *
 * Authenticates with a personal access token the user issued to themselves in the web UI. The
 * control plane resolves it to that user and narrows the user's permissions to the token's grant,
 * so what this client can do is decided there, not here: a route refuses the token unless it
 * accepts tokens, and a permission check fails unless the token was granted the permission.
 *
 * The token is a bearer credential on every request, so the base URL has to be `https:`, or a
 * loopback host where nothing leaves the machine, and redirects are refused rather than followed.
 */

import { isPersonalAccessTokenFormat } from "./types/personal-access-tokens";

/** Longest control-plane response this client will buffer. */
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Why a request failed, so a caller can say what to do about it without parsing the message:
 * `config` (bad URL or token, nothing was sent), `unreachable` (no answer at the transport level,
 * such as a refused connection or a down tunnel), `timeout`, `http` (the control plane answered
 * with an error status), or `response` (it answered with something this client cannot read).
 */
export type ControlPlaneErrorReason = "config" | "unreachable" | "timeout" | "http" | "response";

/**
 * What a refusing control plane said about why, read from its JSON body: `code` (such as
 * `permission_required`), the `permission` a `permission_required` names, and `reasonCode`
 * (`reason_code`, such as `missing_permission`, which resource routes send without naming one).
 */
export interface ControlPlaneRefusal {
  code?: string;
  permission?: string;
  reasonCode?: string;
}

export class ControlPlaneError extends Error {
  readonly reason: ControlPlaneErrorReason;
  /** Set on an `http` failure whose body said why; a caller can name the missing grant from it. */
  readonly refusal: ControlPlaneRefusal | undefined;

  constructor(
    message: string,
    readonly status: number | null,
    reason?: ControlPlaneErrorReason,
    refusal?: ControlPlaneRefusal
  ) {
    super(message);
    this.name = "ControlPlaneError";
    this.reason = reason ?? (status === null ? "config" : "http");
    this.refusal = refusal;
  }
}

export interface ControlPlaneClientConfig {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
}

interface RequestOptions {
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
}

/**
 * Hosts for which plain `http:` is accepted. The token travels in an `Authorization` header on
 * every request, so cleartext is only safe when the request cannot leave the machine. `URL`
 * reports an IPv6 host with its brackets.
 */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Resolve the configured base URL, refusing one that would transmit the token in cleartext.
 * Checked before it is stored rather than at each `fetch`, so a misconfigured server fails at
 * startup instead of leaking on its first call.
 */
function requireSecureBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ControlPlaneError(`Control plane URL is not a valid URL: ${value}`, null);
  }
  const secure =
    url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
  if (!secure) {
    throw new ControlPlaneError(
      `Control plane URL must use https (plain http only for a loopback host): ${value}`,
      null
    );
  }
  if (url.search || url.hash) {
    throw new ControlPlaneError(
      `Control plane URL must not have a query or fragment: ${value}`,
      null
    );
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

/** The refusal fields of an error body, or undefined when it carries none. */
function readRefusal(body: string): ControlPlaneRefusal | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { code, permission, reason_code } = parsed as {
    code?: unknown;
    permission?: unknown;
    reason_code?: unknown;
  };
  const refusal: ControlPlaneRefusal = {
    ...(typeof code === "string" ? { code } : {}),
    ...(typeof permission === "string" ? { permission } : {}),
    ...(typeof reason_code === "string" ? { reasonCode: reason_code } : {}),
  };
  return Object.keys(refusal).length > 0 ? refusal : undefined;
}

/** Refusal codes the control plane answers with, and what the user can do about each. */
function refusalHint(status: number, refusal: ControlPlaneRefusal | undefined): string | null {
  if (status === 401) {
    return "The token was rejected: it is mistyped, revoked, or expired. Issue a new one under Settings > Access tokens.";
  }
  if (!refusal) return null;
  const { code, permission, reasonCode } = refusal;
  if (code === "permission_required" && permission !== undefined) {
    return (
      `This token was not granted ${permission}, or its owner no longer holds it. ` +
      "Issue a token that includes it under Settings > Access tokens."
    );
  }
  if (reasonCode === "missing_permission") {
    // Resource routes refuse without naming the permission; the tool description names it.
    return (
      "This token lacks a permission this action needs, or its owner no longer holds it. " +
      "The tool's description says which; issue a token that includes it under Settings > Access tokens."
    );
  }
  if (code === "personal_access_token_not_accepted") {
    return "This part of the API does not accept personal access tokens.";
  }
  return null;
}

export class ControlPlaneClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;

  constructor(
    config: ControlPlaneClientConfig,
    private readonly signal?: AbortSignal
  ) {
    this.baseUrl = requireSecureBaseUrl(config.baseUrl);
    if (!isPersonalAccessTokenFormat(config.token)) {
      // The value itself is never echoed: it may be a real credential pasted into the wrong place.
      throw new ControlPlaneError(
        "OPEN_INSPECT_TOKEN is not a personal access token (expected oi_pat_ followed by 64 hex characters)",
        null
      );
    }
    this.token = config.token;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** The control plane this client talks to, normalized, for naming it in messages. */
  get origin(): string {
    return this.baseUrl;
  }

  /** Bind every HTTP step of one tool call without affecting concurrent calls. */
  withSignal(signal: AbortSignal): ControlPlaneClient {
    return new ControlPlaneClient(
      { baseUrl: this.baseUrl, token: this.token, timeoutMs: this.timeoutMs },
      signal
    );
  }

  /** GET a control-plane path and parse the JSON body. */
  get(path: string, query?: Record<string, string | number | undefined>): Promise<unknown> {
    return this.sendJson("GET", path, { query });
  }

  /** GET a control-plane path and return its text body unchanged. */
  async getText(path: string): Promise<string> {
    const { body } = await this.send("GET", path, { headers: { Accept: "text/*" } });
    return body;
  }

  /** POST a JSON body to a control-plane path and parse the JSON response. */
  post(
    path: string,
    body: unknown,
    options?: { headers?: Record<string, string> }
  ): Promise<unknown> {
    return this.sendJson("POST", path, { body, headers: options?.headers });
  }

  private async sendJson(
    method: "GET" | "POST",
    path: string,
    options: RequestOptions
  ): Promise<unknown> {
    const { body, status } = await this.send(method, path, options);
    try {
      return JSON.parse(body);
    } catch {
      throw new ControlPlaneError(
        `${method} ${path} returned non-JSON: ${body.slice(0, 200)}`,
        status,
        "response"
      );
    }
  }

  private async send(
    method: "GET" | "POST",
    path: string,
    options: RequestOptions
  ): Promise<{ body: string; status: number }> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/json",
      ...options.headers,
    };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    let body: string;
    try {
      // A late response to an earlier step must not dispatch a cancelled write.
      this.signal?.throwIfAborted();
      response = await fetch(url.toString(), {
        method,
        headers,
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        // A redirect would carry the bearer token to wherever the response points. The control
        // plane never redirects an API call, so one means something in between is misbehaving.
        redirect: "error",
        signal: this.signal ? AbortSignal.any([this.signal, controller.signal]) : controller.signal,
      });
      // Inside the same timer as the fetch: `fetch` resolves on headers, so a control plane that
      // sends headers and then stalls the body would hang the tool call if the timeout ended here.
      body = await readCapped(response);
    } catch (cause) {
      this.signal?.throwIfAborted();
      // A cap breach already says exactly what happened; rewrapping it would hide that.
      if (cause instanceof ControlPlaneError) throw cause;
      if (controller.signal.aborted) {
        throw new ControlPlaneError(
          `${method} ${path} failed: timed out after ${this.timeoutMs}ms`,
          null,
          "timeout"
        );
      }
      throw new ControlPlaneError(
        `${method} ${path} failed: ${describeTransportFailure(cause)}`,
        null,
        "unreachable"
      );
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const refusal = readRefusal(body);
      const hint = refusalHint(response.status, refusal);
      throw new ControlPlaneError(
        `${method} ${path} returned ${response.status}: ${body.slice(0, 500)}` +
          (hint ? `\n${hint}` : ""),
        response.status,
        "http",
        refusal
      );
    }

    return { body, status: response.status };
  }
}

/**
 * Read a response body, refusing to buffer more than `MAX_RESPONSE_BYTES`.
 *
 * Streamed rather than `response.text()`-then-measured: the cap has to bound what is allocated,
 * and a session diff can be arbitrarily large. Counting is in bytes off the wire, not string
 * length. An oversized body is an error rather than a truncation, because truncated JSON only
 * resurfaces later as a parse failure that blames the wrong thing.
 */
async function readCapped(response: Response): Promise<string> {
  if (!response.body) return "";

  const decoder = new TextDecoder("utf-8");
  const reader = response.body.getReader();
  let total = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        throw new ControlPlaneError(
          `response exceeded ${MAX_RESPONSE_BYTES} bytes; narrow the request (a limit, or a single session)`,
          response.status,
          "response"
        );
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    // An abort or an over-cap throw leaves the stream open; cancelling lets the socket close.
    void reader.cancel().catch(() => {});
  }
  return text + decoder.decode();
}

/**
 * Node's `fetch` reports every transport failure as "fetch failed" and keeps the useful part, such
 * as `ECONNREFUSED`, on `cause`. Name it, so a refused connection reads differently from a DNS miss.
 */
function describeTransportFailure(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  // `localhost` resolves to both ::1 and 127.0.0.1, and two refusals arrive as an AggregateError.
  const cause: unknown =
    error.cause instanceof AggregateError ? error.cause.errors[0] : error.cause;
  const code =
    typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
  const detail =
    typeof code === "string"
      ? code
      : cause instanceof Error && cause.message
        ? cause.message
        : undefined;
  return detail && !error.message.includes(detail) ? `${error.message} (${detail})` : error.message;
}
