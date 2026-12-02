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

describe("parseCommand for the commands the MCP server also offers", () => {
  it("reads subcommands, their aliases, and group help", () => {
    expect(parseCommand(["automation", "list"])).toMatchObject({ name: "automations ls" });
    expect(parseCommand(["automations", "run", "auto_1"])).toMatchObject({
      name: "automations trigger",
      automation: "auto_1",
    });
    expect(parseCommand(["skills"])).toEqual({ name: "help", topic: "skills" });
    expect(() => parseCommand(["skills", "delete", "x"])).toThrow(
      /unknown skills command: delete \(one of ls, import, update\)/
    );
  });

  it("refuses page sizes past the caps the MCP tools enforce", () => {
    expect(parseCommand(["events", "s1", "-n", "200"])).toMatchObject({ limit: 200 });
    expect(() => parseCommand(["events", "s1", "-n", "201"])).toThrow(/from 1 to 200/);
    expect(() => parseCommand(["show", "s1", "-n", "101"])).toThrow(/from 1 to 100/);
    expect(() => parseCommand(["ls", "--offset", "-1"])).toThrow(/--offset/);
    expect(() => parseCommand(["automations", "ls", "-n", "101"])).toThrow(/from 1 to 100/);
    expect(() => parseCommand(["automations", "invocations", "a", "-n", "0"])).toThrow(/--limit/);
    expect(() => parseCommand(["skills", "ls", "-n", "101"])).toThrow(/from 1 to 100/);
  });

  it("refuses what list_automations refuses: a blank or over-long search", () => {
    expect(() => parseCommand(["automations", "ls", "--search", "   "])).toThrow(
      /must not be empty/
    );
    expect(() => parseCommand(["automations", "ls", "--search", "x".repeat(201)])).toThrow(
      /at most 200/
    );
    expect(() => parseCommand(["automations", "ls", "-r", "acme/web", "--owner", "acme"])).toThrow(
      /not both/
    );
  });

  it("refuses what create_session refuses: two targets, or a branch on an environment", () => {
    expect(() => parseCommand(["new", "-r", "acme/web", "-e", "env_1"])).toThrow(/not both/);
    expect(() => parseCommand(["new", "-e", "env_1", "-b", "main"])).toThrow(/--branch/);
    expect(() => parseCommand(["run", "--mcp", "a", "--no-mcp", "go"])).toThrow(
      /cannot be combined/
    );
    expect(() => parseCommand(["new", "--visibility", "public"])).toThrow(
      /--visibility must be one of team, workspace, private/
    );
    expect(parseCommand(["new"])).toMatchObject({ name: "new", prompt: undefined });
  });

  it("refuses what create_automation refuses", () => {
    const create = (...extra: string[]) =>
      parseCommand(["automations", "create", "--name", "n", "-i", "x", ...extra]);
    expect(() => parseCommand(["automations", "create", "-i", "x"])).toThrow(/--name is required/);
    expect(() => parseCommand(["automations", "create", "--name", "n"])).toThrow(
      /--instructions is required/
    );
    expect(() => create("--name", "x".repeat(201))).toThrow(/at most 200/);
    expect(() =>
      parseCommand(["automations", "create", "--name", "n", "-i", "x".repeat(15_001)])
    ).toThrow(/at most 15000/);
    expect(() => create("--trigger", "cron")).toThrow(/--trigger must be one of schedule/);
    expect(() => create("--team", "acme")).toThrow(/team id/);
    expect(() => create("--trigger-config", "{")).toThrow(/must be JSON/);
    expect(() => create("-r", "acme")).toThrow(/owner\/name\[@branch\]/);
    expect(() => create(...Array.from({ length: 11 }, () => ["-r", "a/b"]).flat())).toThrow(
      /at most 10 times/
    );
    expect(() =>
      parseCommand(
        ["automations", "create", "--name", "n", "-i", "x", "--sentry-secret-file", "/s"],
        () => "",
        () => "  \n"
      )
    ).toThrow(/holds no secret/);
    expect(create("-r", "group/sub/web@release/1.x")).toMatchObject({
      repositories: [{ repoOwner: "group/sub", repoName: "web", baseBranch: "release/1.x" }],
    });
  });

  it("reads diff, skills, and mcp-servers arguments", () => {
    expect(
      parseCommand(["diff", "https://agents.example.com/session/s1", "src/a.ts"])
    ).toMatchObject({
      name: "diff",
      session: "s1",
      path: "src/a.ts",
    });
    expect(() => parseCommand(["diff", "s1", "--revision", "r1"])).toThrow(/together/);
    expect(() => parseCommand(["diff", "s1", "a.ts", "--revision", "r", "--file-id", "f"])).toThrow(
      /not both/
    );
    expect(parseCommand(["skills", "import", "group/sub/skills", "--global"])).toMatchObject({
      repository: { repoOwner: "group/sub", repoName: "skills" },
      assignments: [{ type: "global" }],
    });
    expect(parseCommand(["skills", "import", "acme/skills"])).toMatchObject({
      assignments: undefined,
    });
    expect(() => parseCommand(["skills", "import", "skills"])).toThrow(/owner\/name/);
    expect(parseCommand(["mcp-servers", "-r", "acme/web"])).toMatchObject({ repo: "acme/web" });
    expect(() => parseCommand(["mcp-servers", "-r", "web"])).toThrow(/owner\/name/);
  });
});

describe("normalizeSessionRef", () => {
  it("takes a session id as typed, or the last segment of its web link", () => {
    expect(normalizeSessionRef(" abc123 ")).toBe("abc123");
    expect(normalizeSessionRef("https://agents.example.com/session/abc123")).toBe("abc123");
    expect(normalizeSessionRef("https://agents.example.com/session/abc123/")).toBe("abc123");
  });
});
