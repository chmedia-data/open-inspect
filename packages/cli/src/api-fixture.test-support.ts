/**
 * A fake control plane and terminal for command tests: the API answers from handlers and records
 * every request, and the Io collects stdout and stderr.
 */

import { vi } from "vitest";
import type { Io } from "./commands";
import type { Config } from "./config";
import type { Api } from "./follow";

export const TOKEN = `oi_pat_${"c".repeat(64)}`;

export const CONFIG: Config = {
  baseUrl: "http://localhost:8787",
  token: TOKEN,
  tokenSource: "OPEN_INSPECT_TOKEN",
  warnings: [],
};

type Query = Record<string, string | number | undefined> | undefined;

export function fakeApi(handlers: {
  get?: (path: string, query: Query) => unknown;
  post?: (path: string, body: unknown, options?: unknown) => unknown;
  getText?: (path: string) => string;
}) {
  const unexpected = (what: string) => {
    throw new Error(`unexpected ${what}`);
  };
  const get = vi.fn(async (path: string, query?: Query) =>
    handlers.get ? handlers.get(path, query) : unexpected(`GET ${path}`)
  );
  const post = vi.fn(async (path: string, body: unknown, options?: unknown) =>
    handlers.post ? handlers.post(path, body, options) : unexpected(`POST ${path}`)
  );
  const getText = vi.fn(async (path: string) =>
    handlers.getText ? handlers.getText(path) : unexpected(`getText ${path}`)
  );
  return { api: { get, post, getText } as unknown as Api, get, post, getText };
}

export const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);

export function fakeIo(overrides: Partial<Io> = {}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: Io = {
    cwd: "/nonexistent",
    out: (text) => stdout.push(text),
    err: (text) => stderr.push(text),
    color: false,
    width: 200,
    signal: new AbortController().signal,
    now: () => NOW,
    ...overrides,
  };
  return {
    io,
    stdout: () => stdout.join(""),
    stderr: () => stderr.join(""),
  };
}
