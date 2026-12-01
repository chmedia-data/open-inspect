import { describe, expect, it } from "vitest";
import {
  DEFAULT_LIST_LIMIT,
  DEFAULT_POLL_INTERVAL_MS,
  normalizeSessionRef,
  parseCommand,
  UsageError,
} from "./args";

describe("parseCommand", () => {
  it("joins the words of an unquoted prompt and reads run's flags", () => {
    expect(
      parseCommand([
        "run",
        "-m",
        "anthropic/claude-sonnet-5",
        "--harness",
        "claude",
        "--repo",
        "acme/widgets",
        "-b",
        "feature/x",
        "--title",
        "Fix it",
        "--reasoning",
        "high",
        "fix",
        "the",
        "tests",
      ])
    ).toEqual({
      name: "run",
      json: false,
      url: undefined,
      pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
      prompt: "fix the tests",
      repo: { repoOwner: "acme", repoName: "widgets" },
      branch: "feature/x",
      title: "Fix it",
      model: "anthropic/claude-sonnet-5",
      harness: "claude",
      reasoningEffort: "high",
      detach: false,
    });
  });

  it("keeps a nested owner whole, splitting owner/name on the last slash", () => {
    const command = parseCommand(["run", "--repo", "group/sub/widgets", "go"]);
    expect(command).toMatchObject({ repo: { repoOwner: "group/sub", repoName: "widgets" } });
  });

  it("reads a prompt of - from stdin", () => {
    expect(parseCommand(["run", "-"], () => "from stdin\n")).toMatchObject({
      prompt: "from stdin\n",
    });
    expect(parseCommand(["send", "sess-1", "-"], () => "more")).toMatchObject({
      session: "sess-1",
      prompt: "more",
    });
  });

  it("refuses an unknown flag instead of folding it into the prompt", () => {
    expect(() => parseCommand(["run", "--modle", "x", "go"])).toThrow(UsageError);
  });

  it("refuses a run without a prompt and an unknown harness", () => {
    expect(() => parseCommand(["run"])).toThrow(/usage: oi run/);
    expect(() => parseCommand(["run", "--harness", "cursor", "go"])).toThrow(
      /--harness must be one of/
    );
  });

  it("refuses a malformed --repo", () => {
    expect(() => parseCommand(["run", "--repo", "widgets", "go"])).toThrow(/owner\/name/);
    expect(() => parseCommand(["ls", "--repo", "acme/"])).toThrow(/owner\/name/);
  });

  it("parses follow with a message and a poll interval in seconds", () => {
    expect(
      parseCommand(["follow", "sess-1", "--message", "msg-2", "--interval", "2.5", "--json"])
    ).toEqual({
      name: "follow",
      json: true,
      url: undefined,
      pollIntervalMs: 2_500,
      session: "sess-1",
      messageId: "msg-2",
    });
    expect(() => parseCommand(["follow", "sess-1", "--interval", "0.1"])).toThrow(/--interval/);
    expect(() => parseCommand(["follow"])).toThrow(/usage: oi follow/);
    expect(() => parseCommand(["follow", "a", "b"])).toThrow(/usage: oi follow/);
  });

  it("parses send with the rest of the words as the prompt, and its aliases", () => {
    expect(parseCommand(["send", "sess-1", "now", "add", "tests", "-d"])).toMatchObject({
      name: "send",
      session: "sess-1",
      prompt: "now add tests",
      detach: true,
    });
    expect(parseCommand(["continue", "sess-1", "go"])).toMatchObject({ name: "send" });
    expect(() => parseCommand(["send", "sess-1"])).toThrow(/usage: oi send/);
  });

  it("parses ls filters and bounds its limit", () => {
    expect(parseCommand(["ls"])).toMatchObject({ name: "ls", limit: DEFAULT_LIST_LIMIT });
    expect(parseCommand(["list", "-s", "active", "-n", "5", "-r", "acme/widgets"])).toMatchObject({
      name: "ls",
      status: "active",
      limit: 5,
      repo: { repoOwner: "acme", repoName: "widgets" },
    });
    expect(() => parseCommand(["ls", "--status", "running"])).toThrow(/--status must be one of/);
    expect(() => parseCommand(["ls", "--limit", "500"])).toThrow(/--limit/);
  });

  it("parses sync's flags", () => {
    expect(parseCommand(["sync", "sess-1", "--force", "--full", "-n"])).toEqual({
      name: "sync",
      json: false,
      url: undefined,
      session: "sess-1",
      force: true,
      full: true,
      dryRun: true,
      repo: undefined,
    });
  });

  it("parses stop, models and the global flags", () => {
    expect(parseCommand(["stop", "sess-1", "--url", "http://localhost:8787"])).toEqual({
      name: "stop",
      json: false,
      url: "http://localhost:8787",
      session: "sess-1",
    });
    expect(parseCommand(["models", "--all", "--json"])).toMatchObject({
      name: "models",
      all: true,
      json: true,
    });
  });

  it("answers help and version without a configuration", () => {
    expect(parseCommand([])).toEqual({ name: "help", topic: undefined });
    expect(parseCommand(["sync", "--help"])).toEqual({ name: "help", topic: "sync" });
    expect(parseCommand(["--version"])).toEqual({ name: "version" });
    expect(() => parseCommand(["frobnicate"])).toThrow(/unknown command/);
  });
});

describe("normalizeSessionRef", () => {
  it("takes a session id as typed, or the last segment of its web link", () => {
    expect(normalizeSessionRef(" abc123 ")).toBe("abc123");
    expect(normalizeSessionRef("https://agents.example.com/session/abc123")).toBe("abc123");
    expect(normalizeSessionRef("https://agents.example.com/session/abc123/")).toBe("abc123");
  });
});
