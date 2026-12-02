import { ControlPlaneError } from "@open-inspect/shared/control-plane-client";
import { describe, expect, it } from "vitest";
import { parseCommand, type Command } from "./args";
import { CONFIG, fakeApi, fakeIo, NOW } from "./api-fixture.test-support";
import { EXIT_FAILED, EXIT_OK } from "./commands";
import {
  automationsCreateCommand,
  automationsInvocationsCommand,
  automationsLsCommand,
  automationsRunsCommand,
  automationsTriggerCommand,
  mcpServersCommand,
  skillsImportCommand,
  skillsLsCommand,
  skillsUpdateCommand,
} from "./manage";

function parsed<Name extends Command["name"]>(
  name: Name,
  argv: string[],
  readStdin = () => "",
  readTextFile = (_path: string) => ""
) {
  const command = parseCommand(argv, readStdin, readTextFile);
  expect(command.name).toBe(name);
  return command as Extract<Command, { name: Name }>;
}

describe("oi mcp-servers", () => {
  const servers = [
    { id: "mcp_1", name: "linear", type: "remote", enabled: true, authMode: "user_oauth" },
    {
      id: "mcp_2",
      name: "docs",
      type: "remote",
      enabled: false,
      authMode: "none",
      repoScopes: ["acme/web"],
    },
  ];

  it("lists servers with the token owner's connection status", async () => {
    const { api, get } = fakeApi({
      get: (path) =>
        path === "/mcp-servers"
          ? servers
          : { connections: [{ serverId: "mcp_1", status: "connected" }] },
    });
    const { io, stdout } = fakeIo();

    expect(
      await mcpServersCommand(
        api,
        CONFIG,
        io,
        parsed("mcp-servers", ["mcp-servers", "-r", "acme/web"])
      )
    ).toBe(EXIT_OK);

    expect(get).toHaveBeenNthCalledWith(1, "/mcp-servers", { repo: "acme/web" });
    expect(stdout()).toMatch(/mcp_1 +linear +remote +yes +user_oauth +connected +all repositories/);
    expect(stdout()).toMatch(/mcp_2 +docs +remote +no +none +- +acme\/web/);
  });

  it("says the status is unknown when the token lacks mcp_connections.use, as the MCP tool does", async () => {
    const { api } = fakeApi({
      get: (path) => {
        if (path === "/mcp-servers") return servers;
        throw new ControlPlaneError("GET /mcp-connections/status returned 403", 403);
      },
    });
    const { io, stdout, stderr } = fakeIo();

    await mcpServersCommand(api, CONFIG, io, parsed("mcp-servers", ["mcp-servers", "--json"]));

    const listing = JSON.parse(stdout());
    expect(listing.servers[0].connectionStatus).toBe("unknown");
    expect(listing.note).toMatch(/lacks mcp_connections\.use/);
    expect(stderr()).toBe("");
  });
});

function automation(overrides: object = {}) {
  return {
    id: "auto_1",
    name: "Nightly triage",
    triggerType: "schedule",
    scheduleCron: "0 6 * * *",
    scheduleTz: "Europe/Zurich",
    eventType: null,
    enabled: true,
    nextRunAt: Date.UTC(2026, 11, 3, 5, 0, 0),
    recentExecutions: [{ id: "inv_1", status: "completed", createdAt: NOW - 3_600_000 }],
    ...overrides,
  };
}

function run(overrides: object = {}) {
  return {
    id: "run_1",
    automationId: "auto_1",
    invocationId: "inv_1",
    sessionId: "sess_1",
    status: "completed",
    skipReason: null,
    failureReason: null,
    attempt: 1,
    retryAt: null,
    scheduledAt: NOW - 60_000,
    startedAt: NOW - 59_000,
    completedAt: NOW - 30_000,
    createdAt: NOW - 60_000,
    sessionTitle: "Triage",
    artifactSummary: null,
    repoOwner: "acme",
    repoName: "web",
    repoId: 1,
    baseBranch: "main",
    environmentId: null,
    ...overrides,
  };
}

describe("oi automations", () => {
  it("lists automations with the MCP tool's filters and paging", async () => {
    const { api, get } = fakeApi({
      get: () => ({ automations: [automation()], hasMore: true, nextCursor: "next" }),
    });
    const { io, stdout, stderr } = fakeIo();

    await automationsLsCommand(
      api,
      CONFIG,
      io,
      parsed("automations ls", [
        "automations",
        "ls",
        "--search",
        "  triage ",
        "-r",
        "group/sub/web",
        "-n",
        "10",
        "--cursor",
        "c",
      ])
    );

    expect(get).toHaveBeenCalledWith("/automations", {
      search: "triage",
      repoOwner: "group/sub",
      repoName: "web",
      limit: 10,
      cursor: "c",
    });
    expect(stdout()).toMatch(
      /auto_1 +enabled +schedule 0 6 \* \* \* Europe\/Zurich +completed 1h ago +Nightly triage/
    );
    expect(stderr()).toContain("oi automations ls --cursor next");
  });

  it("creates an automation with the shared request body and shows a webhook key once", async () => {
    const { api, post } = fakeApi({
      post: () => ({
        automation: automation({
          id: "auto_9",
          triggerType: "webhook",
          scheduleCron: null,
          nextRunAt: null,
        }),
        webhookApiKey: "whk_secret",
        webhookUrl: "https://cp/webhooks/automation/auto_9",
      }),
    });
    const { io, stdout, stderr } = fakeIo();

    const code = await automationsCreateCommand(
      api,
      CONFIG,
      io,
      parsed(
        "automations create",
        [
          "automations",
          "create",
          "--name",
          "Hook",
          "-i",
          "-",
          "--trigger",
          "webhook",
          "-r",
          "acme/web@feature/x",
          "-r",
          "acme/api",
          "--mcp",
          "mcp_1",
        ],
        () => "do the thing"
      )
    );

    expect(code).toBe(EXIT_OK);
    expect(post).toHaveBeenCalledWith("/automations", {
      teamId: undefined,
      name: "Hook",
      instructions: "do the thing",
      triggerType: "webhook",
      scheduleCron: undefined,
      scheduleTz: undefined,
      eventType: undefined,
      triggerConfig: undefined,
      sentryClientSecret: undefined,
      repositories: [
        { repoOwner: "acme", repoName: "web", baseBranch: "feature/x" },
        { repoOwner: "acme", repoName: "api", baseBranch: null },
      ],
      environmentIds: undefined,
      harness: undefined,
      model: undefined,
      reasoningEffort: undefined,
      mcpServerIds: ["mcp_1"],
    });
    expect(stdout()).toBe(
      "auto_9\nwebhook url: https://cp/webhooks/automation/auto_9\nwebhook key: whk_secret\n"
    );
    expect(stderr()).toContain("shown this once only");
  });

  it("defaults a schedule's timezone to UTC and reads a Sentry secret from a file, never argv", async () => {
    const { api, post } = fakeApi({ post: () => ({ automation: automation() }) });

    await automationsCreateCommand(
      api,
      CONFIG,
      fakeIo().io,
      parsed(
        "automations create",
        [
          "automations",
          "create",
          "--name",
          "n",
          "-i",
          "x",
          "--cron",
          "0 6 * * *",
          "--sentry-secret-file",
          "/s",
        ],
        () => "",
        (path) => (path === "/s" ? "sentry-secret\n" : "")
      )
    );

    expect(post.mock.calls[0][1]).toMatchObject({
      scheduleCron: "0 6 * * *",
      scheduleTz: "UTC",
      sentryClientSecret: "sentry-secret",
    });
  });

  it("triggers a run and lists the child runs", async () => {
    const { api, post } = fakeApi({ post: () => ({ invocationId: "inv_2", runs: [run()] }) });
    const { io, stdout, stderr } = fakeIo();

    await automationsTriggerCommand(
      api,
      CONFIG,
      io,
      parsed("automations trigger", ["automations", "trigger", "a/1"])
    );

    expect(post).toHaveBeenCalledWith("/automations/a%2F1/trigger", {});
    expect(stderr()).toContain("triggered invocation inv_2 with 1 run(s)");
    expect(stdout()).toMatch(/run_1 +completed +1m ago +sess_1 +acme\/web@main/);
  });

  it("lists invocations with their runs and skips", async () => {
    const { api, get } = fakeApi({
      get: () => ({
        invocations: [
          {
            id: "inv_2",
            automationId: "auto_1",
            status: "skipped",
            source: "schedule",
            scheduledAt: NOW,
            skipReason: "already running",
            createdAt: NOW,
            completedAt: null,
            runs: [],
          },
          {
            id: "inv_1",
            automationId: "auto_1",
            status: "failed",
            source: "manual",
            scheduledAt: null,
            skipReason: null,
            createdAt: NOW - 60_000,
            completedAt: NOW,
            runs: [run({ status: "failed", failureReason: "clone failed" })],
          },
        ],
        total: 5,
      }),
    });
    const { io, stdout, stderr } = fakeIo();

    await automationsInvocationsCommand(
      api,
      CONFIG,
      io,
      parsed("automations invocations", ["automations", "invocations", "auto_1", "-n", "2"])
    );

    expect(get).toHaveBeenCalledWith("/automations/auto_1/invocations", { limit: 2 });
    expect(stdout()).toBe(
      "inv_2  skipped  schedule  0s ago  skipped: already running\n" +
        "inv_1  failed  manual  1m ago\n" +
        "  run_1  failed  sess_1  acme/web@main  clone failed\n"
    );
    expect(stderr()).toContain("showing 2 of 5 invocations");
  });

  it("lists runs from the invocations, or reads one run", async () => {
    const { api, get } = fakeApi({
      get: (path) =>
        path.endsWith("/invocations")
          ? { invocations: [{ runs: [run(), run({ id: "run_2" })] }], total: 1 }
          : { run: run() },
    });
    const listing = fakeIo();
    await automationsRunsCommand(
      api,
      CONFIG,
      listing.io,
      parsed("automations runs", ["automations", "runs", "auto_1", "--json"])
    );
    expect(JSON.parse(listing.stdout()).runs.map((r: { id: string }) => r.id)).toEqual([
      "run_1",
      "run_2",
    ]);

    const one = fakeIo();
    await automationsRunsCommand(
      api,
      CONFIG,
      one.io,
      parsed("automations runs", ["automations", "runs", "auto_1", "run_1"])
    );
    expect(get).toHaveBeenLastCalledWith("/automations/auto_1/runs/run_1");
    expect(one.stdout()).toContain("status:     completed\n");
    expect(one.stdout()).toContain("session:    sess_1\n");
  });
});

const PREVIEW = {
  name: "deploy",
  nameAvailable: true,
  revisionSha256: "d".repeat(64),
  totalBytes: 512,
  source: {
    provider: "github",
    repoOwner: "acme",
    repoName: "skills",
    requestedRef: "main",
    resolvedRef: "main",
    commitSha: "c".repeat(40),
    subdirectory: "skills/deploy",
    sourceSha256: "5".repeat(64),
  },
  warnings: [{ code: "name-derived", message: "Name taken from frontmatter" }],
  files: [{ path: "SKILL.md", content: "# Deploy\n" }],
};

function storedSkill(overrides: object = {}) {
  return {
    skill: {
      id: "skill_1",
      name: "deploy",
      description: "How to deploy",
      enabled: true,
      currentRevisionId: "rev_2",
      revisionNumber: 2,
      source: { ...PREVIEW.source, importedAt: 1, revisionId: "rev_2" },
      body: "# Deploy\n",
      files: [],
      ...overrides,
    },
  };
}

describe("oi skills", () => {
  it("lists skills with their provenance", async () => {
    const { api, get } = fakeApi({
      get: () => ({
        skills: [
          {
            id: "skill_1",
            name: "deploy",
            enabled: true,
            revisionNumber: 2,
            assignments: [{ id: "a", type: "global" }],
            source: PREVIEW.source,
          },
          {
            id: "skill_2",
            name: "notes",
            enabled: false,
            revisionNumber: 1,
            assignments: [],
            source: null,
          },
        ],
        hasMore: false,
        nextCursor: null,
      }),
    });
    const { io, stdout } = fakeIo();

    await skillsLsCommand(api, CONFIG, io, parsed("skills ls", ["skills", "ls", "-n", "2"]));

    expect(get).toHaveBeenCalledWith("/skills", { limit: 2, cursor: undefined });
    expect(stdout()).toMatch(/skill_1 +deploy +yes +2 +global +acme\/skills@main:skills\/deploy/);
    expect(stdout()).toMatch(/skill_2 +notes +no +1 +unassigned +editor/);
  });

  it("imports a skill pinned to what the preview showed, with its assignments", async () => {
    const { api, post } = fakeApi({
      post: (path) => (path.endsWith("/preview") ? PREVIEW : storedSkill()),
    });
    const { io, stdout } = fakeIo();

    const code = await skillsImportCommand(
      api,
      CONFIG,
      io,
      parsed("skills import", [
        "skills",
        "import",
        "acme/skills",
        "--ref",
        "main",
        "--path",
        "skills/deploy",
        "--global",
        "--for-repo",
        "acme/web",
        "--for-env",
        "env_1",
      ])
    );

    expect(code).toBe(EXIT_OK);
    expect(post).toHaveBeenLastCalledWith("/skills/import", {
      source: {
        repository: { repoOwner: "acme", repoName: "skills" },
        ref: "main",
        subdirectory: "skills/deploy",
      },
      name: null,
      assignments: [
        { type: "global" },
        { type: "repository", repository: { repoOwner: "acme", repoName: "web" } },
        { type: "environment", environmentId: "env_1" },
      ],
      expectedCommitSha: "c".repeat(40),
      expectedSourceSha256: "5".repeat(64),
      expectedRevisionSha256: "d".repeat(64),
    });
    expect(stdout()).toContain("skill:      deploy (skill_1)\n");
    expect(stdout()).not.toContain("# Deploy");
  });

  it("refuses a taken name before writing and points at oi skills update", async () => {
    const { api, post } = fakeApi({ post: () => ({ ...PREVIEW, nameAvailable: false }) });
    const { io, stderr } = fakeIo();

    const code = await skillsImportCommand(
      api,
      CONFIG,
      io,
      parsed("skills import", ["skills", "import", "acme/skills"])
    );

    expect(code).toBe(EXIT_FAILED);
    expect(post).toHaveBeenCalledTimes(1);
    expect(stderr()).toContain('a skill named "deploy" already exists');
    expect(stderr()).toContain("oi skills update");
  });

  it("re-imports a skill against the revision it read, and says whether one was added", async () => {
    const { api, post } = fakeApi({
      get: () => storedSkill(),
      post: (path) =>
        path.endsWith("/preview") ? PREVIEW : { ...storedSkill(), revisionCreated: false },
    });
    const { io, stderr } = fakeIo();

    await skillsUpdateCommand(
      api,
      CONFIG,
      io,
      parsed("skills update", ["skills", "update", "skill_1", "--ref", "v2"])
    );

    expect(post).toHaveBeenLastCalledWith(
      "/skills/skill_1/reimport",
      expect.objectContaining({ ref: "v2", expectedCommitSha: "c".repeat(40) }),
      { headers: { "If-Match": '"rev_2"' } }
    );
    expect(stderr()).toContain("no revision was added");
  });
});
