import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseCommand, type Command } from "./args";
import { CONFIG, fakeApi, fakeIo } from "./api-fixture.test-support";
import { EXIT_OK, EXIT_USAGE, lsCommand, newCommand } from "./commands";

/** A directory outside any git checkout, so nothing is inferred from a remote. */
const NOT_A_CHECKOUT = mkdtempSync(join(tmpdir(), "oi-new-"));
afterAll(() => rmSync(NOT_A_CHECKOUT, { recursive: true, force: true }));

function parsed<Name extends Command["name"]>(name: Name, argv: string[]) {
  const command = parseCommand(argv);
  expect(command.name).toBe(name);
  return command as Extract<Command, { name: Name }>;
}

describe("oi new", () => {
  it("starts a session in an environment with a server selection and a first prompt, then returns", async () => {
    const { api, post } = fakeApi({
      post: (path) =>
        path === "/sessions" ? { sessionId: "s1", status: "created" } : { messageId: "m1" },
    });
    const { io, stdout, stderr } = fakeIo({ cwd: NOT_A_CHECKOUT });

    const code = await newCommand(
      api,
      CONFIG,
      io,
      parsed("new", ["new", "-e", "env_1", "--no-mcp", "--visibility", "private", "go"])
    );

    expect(code).toBe(EXIT_OK);
    expect(post).toHaveBeenNthCalledWith(1, "/sessions", {
      repoOwner: undefined,
      repoName: undefined,
      branch: undefined,
      environmentId: "env_1",
      title: undefined,
      harness: undefined,
      model: undefined,
      reasoningEffort: undefined,
      visibility: "private",
      mcpSelection: { mode: "selected", serverIds: [] },
    });
    expect(post).toHaveBeenNthCalledWith(2, "/sessions/s1/prompt", { content: "go" });
    expect(stdout()).toBe("s1\n");
    expect(stderr()).toContain("session s1 on env_1");
  });

  it("creates a session without a prompt, leaving the server selection to the control plane", async () => {
    const { api, post } = fakeApi({ post: () => ({ sessionId: "s2", status: "created" }) });
    const { io, stdout } = fakeIo({ cwd: NOT_A_CHECKOUT });

    await newCommand(
      api,
      CONFIG,
      io,
      parsed("new", ["new", "-r", "acme/web", "-b", "main", "--mcp", "mcp_1", "--json"])
    );

    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][1]).toMatchObject({
      repoOwner: "acme",
      repoName: "web",
      branch: "main",
      mcpSelection: { mode: "selected", serverIds: ["mcp_1"] },
    });
    expect(JSON.parse(stdout())).toEqual({
      type: "session",
      sessionId: "s2",
      repository: "acme/web@main",
      link: null,
    });
  });

  it("needs a target outside a checkout", async () => {
    const { api, post } = fakeApi({});
    const { io, stderr } = fakeIo({ cwd: NOT_A_CHECKOUT });
    expect(await newCommand(api, CONFIG, io, parsed("new", ["new"]))).toBe(EXIT_USAGE);
    expect(post).not.toHaveBeenCalled();
    expect(stderr()).toContain("--environment");
  });
});

describe("oi ls", () => {
  it("passes an offset through, as list_sessions does", async () => {
    const { api, get } = fakeApi({ get: () => ({ sessions: [], hasMore: false }) });
    await lsCommand(api, CONFIG, fakeIo().io, parsed("ls", ["ls", "--offset", "40", "-n", "20"]));
    expect(get).toHaveBeenCalledWith("/sessions", {
      limit: 20,
      offset: 40,
      status: undefined,
      repoOwner: undefined,
      repoName: undefined,
    });
  });
});
