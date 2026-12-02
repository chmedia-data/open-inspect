import { describe, expect, it } from "vitest";
import { parseCommand, type Command } from "./args";
import { CONFIG, fakeApi, fakeIo, NOW } from "./api-fixture.test-support";
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE } from "./commands";
import { diffCommand, eventsCommand, showCommand, summarizeEvent } from "./inspect";

function parsed<Name extends Command["name"]>(name: Name, argv: string[]) {
  const command = parseCommand(argv);
  expect(command.name).toBe(name);
  return command as Extract<Command, { name: Name }>;
}

function message(id: string, status: string, createdAt: number, extra: object = {}) {
  return {
    id,
    authorId: "u",
    content: `prompt ${id}\nsecond line`,
    source: "web",
    attachments: null,
    status,
    createdAt,
    startedAt: createdAt,
    completedAt: null,
    ...extra,
  };
}

function token(id: string, messageId: string, content: string, createdAt: number) {
  return { id, type: "token", data: { content }, messageId, createdAt };
}

describe("oi show", () => {
  const messages = {
    // Newest first, as the route pages them.
    messages: [
      message("m2", "failed", NOW - 60_000, { errorMessage: "sandbox exited" }),
      message("m1", "completed", NOW - 120_000),
    ],
    hasMore: true,
    cursor: "c-older",
  };

  it("lists prompts oldest first with status and error, then the latest prompt's answer", async () => {
    const { api, get } = fakeApi({
      get: (path) =>
        path.endsWith("/messages")
          ? messages
          : {
              events: [
                token("t1", "m2", "first part", NOW - 50_000),
                token("t2", "m2", "the answer", NOW - 40_000),
              ],
              hasMore: false,
            },
    });
    const { io, stdout, stderr } = fakeIo();

    const code = await showCommand(api, CONFIG, io, parsed("show", ["show", "s 1", "-n", "2"]));

    expect(code).toBe(EXIT_OK);
    expect(get).toHaveBeenNthCalledWith(1, "/sessions/s%201/messages", {
      limit: 2,
      cursor: undefined,
    });
    expect(get).toHaveBeenNthCalledWith(2, "/sessions/s%201/events", {
      message_id: "m2",
      type: "token",
      limit: 50,
    });
    const out = stdout();
    expect(out.indexOf("m1  completed")).toBeLessThan(out.indexOf("m2  failed"));
    expect(out).toContain("  > prompt m2\n");
    expect(out).toContain("  ! sandbox exited\n");
    expect(out).toContain("answer to m2 (failed):\nthe answer\n");
    expect(stderr()).toContain("oi show s 1 --cursor c-older");
  });

  it("prints the page with the final answer as JSON", async () => {
    const { api } = fakeApi({
      get: (path) =>
        path.endsWith("/messages")
          ? messages
          : { events: [token("t2", "m2", "the answer", NOW)], hasMore: false },
    });
    const { io, stdout } = fakeIo();

    await showCommand(api, CONFIG, io, parsed("show", ["show", "s1", "--json"]));

    expect(JSON.parse(stdout())).toEqual({
      ...messages,
      finalAnswer: { messageId: "m2", status: "failed", text: "the answer" },
    });
  });

  it("skips pending prompts when picking the answer, and reads none with --no-answer", async () => {
    const pending = {
      messages: [message("m3", "pending", NOW), message("m2", "completed", NOW - 1)],
      hasMore: false,
    };
    const { api, get } = fakeApi({
      get: (path) => (path.endsWith("/messages") ? pending : { events: [], hasMore: false }),
    });
    const { io, stdout } = fakeIo();
    await showCommand(api, CONFIG, io, parsed("show", ["show", "s1"]));
    expect(get).toHaveBeenLastCalledWith(
      "/sessions/s1/events",
      expect.objectContaining({ message_id: "m2" })
    );
    expect(stdout()).toContain("answer to m2 (completed):\n(the agent wrote no text)\n");

    const second = fakeApi({ get: () => pending });
    await showCommand(
      second.api,
      CONFIG,
      fakeIo().io,
      parsed("show", ["show", "s1", "--no-answer"])
    );
    expect(second.get).toHaveBeenCalledTimes(1);
  });
});

describe("oi events", () => {
  const page = {
    events: [
      {
        id: "e3",
        type: "execution_complete",
        data: { success: false, error: "boom\nmore" },
        messageId: "m1",
        createdAt: NOW,
      },
      {
        id: "e2",
        type: "tool_call",
        data: { tool: "bash", status: "completed", args: { command: "npm   test" } },
        messageId: "m1",
        createdAt: NOW - 1_000,
      },
      {
        id: "e1",
        type: "user_message",
        data: { content: "fix it" },
        messageId: "m1",
        createdAt: NOW - 2_000,
      },
    ],
    hasMore: true,
    cursor: "older",
  };

  it("reads one page with the MCP tool's default size and prints it oldest first", async () => {
    const { api, get } = fakeApi({ get: () => page });
    const { io, stdout, stderr } = fakeIo();

    expect(await eventsCommand(api, CONFIG, io, parsed("events", ["events", "s1"]))).toBe(EXIT_OK);

    expect(get).toHaveBeenCalledWith("/sessions/s1/events", {
      limit: 100,
      cursor: undefined,
      type: undefined,
      message_id: undefined,
    });
    const lines = stdout().trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^2026-12-02T11:59:58Z {2}user_message +m1 +fix it$/);
    expect(lines[1]).toContain("bash completed npm test");
    expect(lines[2]).toContain("failed: boom");
    expect(stderr()).toContain("--cursor older");
  });

  it("passes the filters and cursor through and prints JSON unchanged", async () => {
    const { api, get } = fakeApi({ get: () => page });
    const { io, stdout } = fakeIo();

    await eventsCommand(
      api,
      CONFIG,
      io,
      parsed("events", [
        "events",
        "s1",
        "-n",
        "200",
        "--cursor",
        "c",
        "--type",
        "token",
        "--message",
        "m1",
        "--json",
      ])
    );

    expect(get).toHaveBeenCalledWith("/sessions/s1/events", {
      limit: 200,
      cursor: "c",
      type: "token",
      message_id: "m1",
    });
    expect(JSON.parse(stdout())).toEqual(page);
  });

  it("summarizes an event it has no special case for without repeating its type", () => {
    expect(
      summarizeEvent({
        id: "e",
        type: "ready",
        data: { type: "ready", sandboxId: "sb" },
        messageId: null,
        createdAt: 0,
      })
    ).toBe('{"sandboxId":"sb"}');
  });
});

const SHA = "a".repeat(40);

function diffState(files: object[], repositories: object[] = []) {
  return {
    version: 1,
    current: {
      version: 1,
      revisionId: "rev1",
      triggerMessageId: "m1",
      capturedAt: NOW - 60_000,
      repositories: [
        {
          status: "ready",
          position: 0,
          repoOwner: "acme",
          repoName: "web",
          baseSha: SHA,
          headSha: "b".repeat(40),
          truncated: false,
          omittedFileCount: 0,
          files,
        },
        ...repositories,
      ],
    },
    lastError: null,
    unavailableReason: null,
  };
}

const ADDED = {
  id: "f1",
  path: "src/new.ts",
  status: "added",
  additions: 3,
  deletions: 0,
  renderState: "renderable",
};
const BINARY = {
  id: "f2",
  path: "logo.png",
  status: "modified",
  additions: null,
  deletions: null,
  renderState: "binary",
};

describe("oi diff", () => {
  it("lists the changed files without reading any patch", async () => {
    const { api, getText } = fakeApi({ get: () => diffState([ADDED, BINARY]) });
    const { io, stdout } = fakeIo();

    expect(await diffCommand(api, CONFIG, io, parsed("diff", ["diff", "s1"]))).toBe(EXIT_OK);

    expect(getText).not.toHaveBeenCalled();
    expect(stdout()).toBe(
      "revision rev1, captured 1m ago after m1\n" +
        "acme/web  base aaaaaaa  head bbbbbbb\n" +
        "  A  src/new.ts  +3 -0\n" +
        "  M  logo.png  (binary)\n"
    );
  });

  it("prints one file's patch, found by path, and never applies it", async () => {
    const { api, getText } = fakeApi({
      get: () => diffState([ADDED]),
      getText: () => "diff --git a/src/new.ts b/src/new.ts\n+x",
    });
    const { io, stdout } = fakeIo();

    expect(await diffCommand(api, CONFIG, io, parsed("diff", ["diff", "s1", "src/new.ts"]))).toBe(
      EXIT_OK
    );

    expect(getText).toHaveBeenCalledWith("/sessions/s1/diff/rev1/files/f1");
    expect(stdout()).toBe("diff --git a/src/new.ts b/src/new.ts\n+x\n");
  });

  it("reads a patch by revision and file id, as get_session_diff_file does", async () => {
    const { api, get, getText } = fakeApi({ getText: () => "patch\n" });
    const { io, stdout } = fakeIo();

    await diffCommand(
      api,
      CONFIG,
      io,
      parsed("diff", ["diff", "s1", "--revision", "r/1", "--file-id", "f1", "--json"])
    );

    expect(get).not.toHaveBeenCalled();
    expect(getText).toHaveBeenCalledWith("/sessions/s1/diff/r%2F1/files/f1");
    expect(JSON.parse(stdout())).toEqual({ revisionId: "r/1", fileId: "f1", patch: "patch\n" });
  });

  it("fails on a path the session did not change, or one without a patch", async () => {
    const { api, getText } = fakeApi({ get: () => diffState([ADDED, BINARY]) });
    const missing = fakeIo();
    expect(await diffCommand(api, CONFIG, missing.io, parsed("diff", ["diff", "s1", "nope"]))).toBe(
      EXIT_FAILED
    );
    expect(missing.stderr()).toContain("nope is not among the files");

    const binary = fakeIo();
    expect(
      await diffCommand(api, CONFIG, binary.io, parsed("diff", ["diff", "s1", "logo.png"]))
    ).toBe(EXIT_FAILED);
    expect(binary.stderr()).toContain("logo.png has no patch in the session diff (binary)");
    expect(getText).not.toHaveBeenCalled();
  });

  it("asks for --repo when the path changed in more than one repository", async () => {
    const other = {
      status: "ready",
      position: 1,
      repoOwner: "acme",
      repoName: "api",
      baseSha: SHA,
      headSha: SHA,
      truncated: false,
      omittedFileCount: 0,
      files: [{ ...ADDED, id: "f9" }],
    };
    const { api, getText } = fakeApi({
      get: () => diffState([ADDED], [other]),
      getText: () => "p",
    });
    const ambiguous = fakeIo();
    expect(
      await diffCommand(api, CONFIG, ambiguous.io, parsed("diff", ["diff", "s1", "src/new.ts"]))
    ).toBe(EXIT_USAGE);
    expect(ambiguous.stderr()).toContain("pick one with --repo");

    await diffCommand(
      api,
      CONFIG,
      fakeIo().io,
      parsed("diff", ["diff", "s1", "src/new.ts", "-r", "acme/api"])
    );
    expect(getText).toHaveBeenCalledWith("/sessions/s1/diff/rev1/files/f9");
  });

  it("says why there is no diff, and fails only when a file was asked for", async () => {
    const empty = {
      version: 1,
      current: null,
      lastError: null,
      unavailableReason: "no repository",
    };
    const { api } = fakeApi({ get: () => empty });
    const listing = fakeIo();
    expect(await diffCommand(api, CONFIG, listing.io, parsed("diff", ["diff", "s1"]))).toBe(
      EXIT_OK
    );
    expect(listing.stderr()).toContain("the session has no diff: no repository");
    expect(
      await diffCommand(api, CONFIG, fakeIo().io, parsed("diff", ["diff", "s1", "a.ts"]))
    ).toBe(EXIT_FAILED);
  });
});
