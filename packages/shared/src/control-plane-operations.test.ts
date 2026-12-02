import { describe, expect, it, vi } from "vitest";
import { ControlPlaneError } from "./control-plane-client";
import {
  createAutomationRequest,
  createSession,
  importSkillFromGit,
  listMcpServers,
  MCP_CONNECTION_STATUS_UNKNOWN_NOTE,
  SkillNameTakenError,
  TOKEN_REQUIREMENTS,
  type ControlPlaneApi,
} from "./control-plane-operations";

function fakeApi(handlers: {
  get?: (path: string, query?: unknown) => unknown;
  post?: (path: string, body?: unknown, options?: unknown) => unknown;
}) {
  const get = vi.fn(async (path: string, query?: unknown) => handlers.get?.(path, query));
  const post = vi.fn(async (path: string, body?: unknown, options?: unknown) =>
    handlers.post?.(path, body, options)
  );
  return { api: { get, post } as unknown as ControlPlaneApi, get, post };
}

describe("createSession", () => {
  it("maps an MCP server list to a selection and sends the first prompt to the new session", async () => {
    const { api, post } = fakeApi({
      post: (path) =>
        path === "/sessions" ? { sessionId: "s/1", status: "created" } : { messageId: "m1" },
    });

    await expect(
      createSession(api, { repoOwner: "acme", repoName: "web", mcpServerIds: [], prompt: "go" })
    ).resolves.toEqual({ sessionId: "s/1", status: "created", prompt: { messageId: "m1" } });
    expect(post).toHaveBeenNthCalledWith(
      1,
      "/sessions",
      expect.objectContaining({ mcpSelection: { mode: "selected", serverIds: [] } })
    );
    expect(post).toHaveBeenNthCalledWith(2, "/sessions/s%2F1/prompt", { content: "go" });
  });

  it("leaves the selection to the control plane and sends nothing more without a prompt", async () => {
    const { api, post } = fakeApi({ post: () => ({ sessionId: "s1", status: "created" }) });
    await createSession(api, { environmentId: "env_1" });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][1]).toMatchObject({
      environmentId: "env_1",
      mcpSelection: undefined,
    });
  });
});

describe("createAutomationRequest", () => {
  it("defaults the timezone only where a schedule trigger has a cron", () => {
    expect(
      createAutomationRequest({ name: "n", instructions: "i", scheduleCron: "0 9 * * *" })
    ).toMatchObject({ scheduleTz: "UTC" });
    expect(
      createAutomationRequest({ name: "n", instructions: "i", triggerType: "github" }).scheduleTz
    ).toBeUndefined();
  });

  it("sends a repository without a base branch as an explicit null", () => {
    expect(
      createAutomationRequest({
        name: "n",
        instructions: "i",
        repositories: [{ repoOwner: "group/sub", repoName: "web" }],
      }).repositories
    ).toEqual([{ repoOwner: "group/sub", repoName: "web", baseBranch: null }]);
  });
});

describe("listMcpServers", () => {
  it("leaves personal connection status unknown when the token cannot read it", async () => {
    const { api } = fakeApi({
      get: (path) => {
        if (path === "/mcp-servers") {
          return [
            { id: "mcp_1", name: "linear", type: "remote", enabled: true, authMode: "user_oauth" },
          ];
        }
        throw new ControlPlaneError("403", 403);
      },
    });
    await expect(listMcpServers(api, undefined)).resolves.toEqual({
      servers: [
        {
          id: "mcp_1",
          name: "linear",
          type: "remote",
          enabled: true,
          authMode: "user_oauth",
          repoScopes: null,
          connectionStatus: "unknown",
        },
      ],
      note: MCP_CONNECTION_STATUS_UNKNOWN_NOTE,
    });
  });

  it("fails the listing on any other status-route failure", async () => {
    const { api } = fakeApi({
      get: (path) => {
        if (path === "/mcp-servers") return [];
        throw new ControlPlaneError("502", 502);
      },
    });
    await expect(listMcpServers(api, undefined)).rejects.toThrow("502");
  });
});

describe("importSkillFromGit", () => {
  it("refuses a taken name before the write, naming the skill", async () => {
    const { api, post } = fakeApi({
      post: () => ({
        name: "deploy",
        nameAvailable: false,
        revisionSha256: "d".repeat(64),
        totalBytes: 1,
        source: {
          provider: "github",
          repoOwner: "acme",
          repoName: "skills",
          requestedRef: null,
          resolvedRef: "main",
          commitSha: "c".repeat(40),
          subdirectory: null,
          sourceSha256: "5".repeat(64),
        },
        warnings: [],
        files: [{ path: "SKILL.md" }],
      }),
    });
    const refused = importSkillFromGit(api, { repoOwner: "acme", repoName: "skills" });
    await expect(refused).rejects.toBeInstanceOf(SkillNameTakenError);
    await expect(refused).rejects.toMatchObject({ skillName: "deploy" });
    expect(post).toHaveBeenCalledTimes(1);
  });
});

describe("TOKEN_REQUIREMENTS", () => {
  it("names a grant for every operation", () => {
    for (const requirement of Object.values(TOKEN_REQUIREMENTS)) {
      expect(requirement).toMatch(/^[a-z_]+\.[a-z_.]+/);
    }
  });
});
