/**
 * Installation-level commands: MCP servers, automations, and managed skills. Each reads or writes
 * through the same routes and shared operations as the MCP server's list_mcp_servers,
 * *_automation* and *_skill* tools, so a token can do here exactly what it can do there.
 */

import {
  createAutomation,
  importSkillFromGit,
  listMcpServers,
  SkillNameTakenError,
  updateSkillFromGit,
  type SkillImportReport,
} from "@open-inspect/shared/control-plane-operations";
import type {
  AutomationInvocation,
  AutomationRun,
  AutomationView,
  ListAutomationInvocationsResponse,
  ListAutomationsResponse,
} from "@open-inspect/shared/types/automations";
import type { Command } from "./args";
import { EXIT_FAILED, EXIT_OK, json, note, relativeTime, table, type Io } from "./commands";
import { sessionLink, type Config } from "./config";
import type { Api } from "./follow";

type Of<Name extends Command["name"]> = Extract<Command, { name: Name }>;

function automationPath(automationId: string, suffix = ""): string {
  return `/automations/${encodeURIComponent(automationId)}${suffix}`;
}

// ---------------------------------------------------------------------------------------------
// MCP servers
// ---------------------------------------------------------------------------------------------

export async function mcpServersCommand(
  api: Api,
  _config: Config,
  io: Io,
  command: Of<"mcp-servers">
): Promise<number> {
  const listing = await listMcpServers(api, command.repo);
  if (command.json) {
    json(io, listing);
    return EXIT_OK;
  }
  if (listing.servers.length === 0) {
    note(io, command.repo ? `no MCP servers in scope for ${command.repo}` : "no MCP servers");
  } else {
    const rows = listing.servers.map((server) => [
      server.id,
      server.name,
      server.type,
      server.enabled ? "yes" : "no",
      server.authMode,
      server.connectionStatus ?? "-",
      server.repoScopes === null ? "all repositories" : server.repoScopes.join(","),
    ]);
    io.out(table(["ID", "NAME", "TYPE", "ENABLED", "AUTH", "CONNECTION", "SCOPE"], rows, io.width));
  }
  if (listing.note) note(io, listing.note);
  return EXIT_OK;
}

// ---------------------------------------------------------------------------------------------
// Automations
// ---------------------------------------------------------------------------------------------

function describeTrigger(
  automation: Pick<AutomationView, "triggerType" | "scheduleCron" | "scheduleTz" | "eventType">
): string {
  if (automation.triggerType === "schedule") {
    return automation.scheduleCron
      ? `schedule ${automation.scheduleCron} ${automation.scheduleTz}`
      : "schedule (once)";
  }
  return `${automation.triggerType}${automation.eventType ? ` ${automation.eventType}` : ""}`;
}

function describeRunTarget(run: AutomationRun): string {
  if (run.environmentId) return run.environmentId;
  if (run.repoOwner && run.repoName) {
    return `${run.repoOwner}/${run.repoName}${run.baseBranch ? `@${run.baseBranch}` : ""}`;
  }
  return "-";
}

export async function automationsLsCommand(
  api: Api,
  _config: Config,
  io: Io,
  command: Of<"automations ls">
): Promise<number> {
  const response = (await api.get("/automations", {
    search: command.search,
    repoOwner: command.repoOwner,
    repoName: command.repoName,
    limit: command.limit,
    cursor: command.cursor,
  })) as ListAutomationsResponse;
  if (command.json) {
    json(io, response);
    return EXIT_OK;
  }
  if (response.automations.length === 0) {
    note(io, "no automations");
    return EXIT_OK;
  }
  const now = io.now();
  const rows = response.automations.map((automation) => {
    const last = automation.recentExecutions[0];
    return [
      automation.id,
      automation.enabled ? "enabled" : "paused",
      describeTrigger(automation),
      last ? `${last.status} ${relativeTime(now - last.createdAt)}` : "-",
      automation.name,
    ];
  });
  io.out(table(["ID", "STATE", "TRIGGER", "LAST", "NAME"], rows, io.width));
  if (response.hasMore) note(io, `more: oi automations ls --cursor ${response.nextCursor}`);
  return EXIT_OK;
}

interface CreateAutomationResponse {
  automation: AutomationView;
  warning?: string;
  webhookApiKey?: string;
  webhookUrl?: string;
  sentryWebhookUrl?: string;
}

export async function automationsCreateCommand(
  api: Api,
  _config: Config,
  io: Io,
  command: Of<"automations create">
): Promise<number> {
  const response = (await createAutomation(api, {
    teamId: command.teamId,
    name: command.automationName,
    instructions: command.instructions,
    triggerType: command.triggerType,
    scheduleCron: command.scheduleCron,
    scheduleTz: command.scheduleTz,
    eventType: command.eventType,
    triggerConfig: command.triggerConfig,
    sentryClientSecret: command.sentryClientSecret,
    repositories: command.repositories,
    environmentIds: command.environmentIds,
    harness: command.harness,
    model: command.model,
    reasoningEffort: command.reasoningEffort,
    mcpServerIds: command.mcpServerIds,
  })) as CreateAutomationResponse;
  if (command.json) {
    json(io, response);
    return EXIT_OK;
  }
  const { automation } = response;
  note(
    io,
    `created automation ${automation.id} "${automation.name}" (${describeTrigger(automation)}), enabled` +
      (automation.nextRunAt ? `; next run ${new Date(automation.nextRunAt).toISOString()}` : "")
  );
  if (response.warning) note(io, `warning: ${response.warning}`);
  io.out(`${automation.id}\n`);
  if (response.webhookApiKey) {
    // The control plane keeps only a hash: this is the one time the key can be read.
    io.out(`webhook url: ${response.webhookUrl ?? ""}\n`);
    io.out(`webhook key: ${response.webhookApiKey}\n`);
    note(io, "the webhook key is shown this once only; store it now");
  }
  if (response.sentryWebhookUrl) io.out(`sentry webhook url: ${response.sentryWebhookUrl}\n`);
  return EXIT_OK;
}

export async function automationsTriggerCommand(
  api: Api,
  _config: Config,
  io: Io,
  command: Of<"automations trigger">
): Promise<number> {
  const response = (await api.post(automationPath(command.automation, "/trigger"), {})) as {
    invocationId: string;
    runs: AutomationRun[];
  };
  if (command.json) {
    json(io, response);
    return EXIT_OK;
  }
  note(io, `triggered invocation ${response.invocationId} with ${response.runs.length} run(s)`);
  if (response.runs.length > 0) io.out(runTable(response.runs, io));
  return EXIT_OK;
}

export async function automationsInvocationsCommand(
  api: Api,
  _config: Config,
  io: Io,
  command: Of<"automations invocations">
): Promise<number> {
  const response = (await api.get(automationPath(command.automation, "/invocations"), {
    limit: command.limit,
  })) as ListAutomationInvocationsResponse;
  if (command.json) {
    json(io, response);
    return EXIT_OK;
  }
  if (response.invocations.length === 0) {
    note(io, "this automation has not fired");
    return EXIT_OK;
  }
  io.out(describeInvocations(response.invocations, io));
  if (response.total > response.invocations.length) {
    note(io, `showing ${response.invocations.length} of ${response.total} invocations`);
  }
  return EXIT_OK;
}

export async function automationsRunsCommand(
  api: Api,
  config: Config,
  io: Io,
  command: Of<"automations runs">
): Promise<number> {
  if (command.run !== undefined) {
    const response = (await api.get(
      automationPath(command.automation, `/runs/${encodeURIComponent(command.run)}`)
    )) as { run: AutomationRun };
    if (command.json) {
      json(io, response);
      return EXIT_OK;
    }
    io.out(describeRun(response.run, config));
    return EXIT_OK;
  }
  // No route lists runs alone; they come with the invocations that launched them.
  const response = (await api.get(automationPath(command.automation, "/invocations"), {
    limit: command.limit,
  })) as ListAutomationInvocationsResponse;
  const runs = response.invocations.flatMap((invocation) => invocation.runs);
  if (command.json) {
    json(io, { runs });
    return EXIT_OK;
  }
  if (runs.length === 0) {
    note(io, "no runs; oi automations invocations shows firings that were skipped");
    return EXIT_OK;
  }
  io.out(runTable(runs, io));
  return EXIT_OK;
}

function runTable(runs: AutomationRun[], io: Io): string {
  const now = io.now();
  return table(
    ["RUN", "STATUS", "WHEN", "SESSION", "TARGET"],
    runs.map((run) => [
      run.id,
      run.status,
      relativeTime(now - run.createdAt),
      run.sessionId ?? "-",
      describeRunTarget(run),
    ]),
    io.width
  );
}

function describeInvocations(invocations: AutomationInvocation[], io: Io): string {
  const now = io.now();
  const lines: string[] = [];
  for (const invocation of invocations) {
    lines.push(
      `${invocation.id}  ${invocation.status}  ${invocation.source}  ${relativeTime(now - invocation.createdAt)}` +
        (invocation.skipReason ? `  skipped: ${invocation.skipReason}` : "")
    );
    for (const run of invocation.runs) {
      lines.push(
        `  ${run.id}  ${run.status}  ${run.sessionId ?? "-"}  ${describeRunTarget(run)}` +
          (run.failureReason ? `  ${run.failureReason}` : "") +
          (run.skipReason ? `  skipped: ${run.skipReason}` : "")
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

function describeRun(run: AutomationRun, config: Config): string {
  const link = run.sessionId ? sessionLink(config, run.sessionId) : null;
  const fields: Array<[string, string | number | null]> = [
    ["run", run.id],
    ["automation", run.automationId],
    ["invocation", run.invocationId],
    ["status", run.status],
    ["target", describeRunTarget(run)],
    ["session", run.sessionId ? `${run.sessionId}${link ? `  ${link}` : ""}` : null],
    ["title", run.sessionTitle],
    ["attempt", run.attempt],
    ["failure", run.failureReason],
    ["skipped", run.skipReason],
    ["scheduled", new Date(run.scheduledAt).toISOString()],
    ["started", run.startedAt === null ? null : new Date(run.startedAt).toISOString()],
    ["completed", run.completedAt === null ? null : new Date(run.completedAt).toISOString()],
    ["summary", run.artifactSummary],
  ];
  return (
    fields
      .filter(([, value]) => value !== null && value !== "")
      .map(([key, value]) => `${`${key}:`.padEnd(12)}${value}`)
      .join("\n") + "\n"
  );
}

// ---------------------------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------------------------

interface SkillListEntry {
  id: string;
  name: string;
  enabled: boolean;
  revisionNumber: number;
  assignments: Array<{ type: string }>;
  source: {
    repoOwner: string;
    repoName: string;
    resolvedRef: string;
    subdirectory: string | null;
  } | null;
}

export async function skillsLsCommand(
  api: Api,
  _config: Config,
  io: Io,
  command: Of<"skills ls">
): Promise<number> {
  const response = (await api.get("/skills", {
    limit: command.limit,
    cursor: command.cursor,
  })) as { skills: SkillListEntry[]; hasMore: boolean; nextCursor: string | null };
  if (command.json) {
    json(io, response);
    return EXIT_OK;
  }
  if (response.skills.length === 0) {
    note(io, "no skills");
    return EXIT_OK;
  }
  const rows = response.skills.map((skill) => [
    skill.id,
    skill.name,
    skill.enabled ? "yes" : "no",
    String(skill.revisionNumber),
    skill.assignments.length === 0 ? "unassigned" : skill.assignments.map((a) => a.type).join(","),
    skill.source ? describeSource(skill.source) : "editor",
  ]);
  io.out(table(["ID", "NAME", "ENABLED", "REV", "ASSIGNED", "SOURCE"], rows, io.width));
  if (response.hasMore) note(io, `more: oi skills ls --cursor ${response.nextCursor}`);
  return EXIT_OK;
}

function describeSource(source: {
  repoOwner: string;
  repoName: string;
  resolvedRef: string;
  subdirectory: string | null;
}): string {
  return `${source.repoOwner}/${source.repoName}@${source.resolvedRef}${source.subdirectory ? `:${source.subdirectory}` : ""}`;
}

function describeImport(report: SkillImportReport): string {
  const lines = [
    `skill:      ${report.skill.name} (${report.skill.id})`,
    `revision:   ${report.skill.revisionNumber} (${report.skill.currentRevisionId})`,
    `enabled:    ${report.skill.enabled ? "yes" : "no"}`,
  ];
  if (report.source) {
    lines.push(
      `source:     ${describeSource(report.source)} at ${report.source.commitSha.slice(0, 12)}`
    );
  }
  lines.push(`files:      ${report.files.join(", ")} (${report.totalBytes} bytes)`);
  for (const warning of report.warnings) lines.push(`warning:    ${warning.message}`);
  return `${lines.join("\n")}\n`;
}

export async function skillsImportCommand(
  api: Api,
  _config: Config,
  io: Io,
  command: Of<"skills import">
): Promise<number> {
  let report: SkillImportReport;
  try {
    report = await importSkillFromGit(api, {
      repoOwner: command.repository.repoOwner,
      repoName: command.repository.repoName,
      ref: command.ref,
      subdirectory: command.subdirectory,
      name: command.skillName,
      assignments: command.assignments,
    });
  } catch (error) {
    if (!(error instanceof SkillNameTakenError)) throw error;
    note(
      io,
      `a skill named "${error.skillName}" already exists. Find its id with oi skills ls and ` +
        "re-import it with oi skills update <skill>, or pass a different --name."
    );
    return EXIT_FAILED;
  }
  if (command.json) {
    json(io, report);
    return EXIT_OK;
  }
  io.out(describeImport(report));
  if (!command.assignments) {
    note(
      io,
      "stored unassigned: no session loads it until it is assigned (--global, --for-repo, --for-env)"
    );
  }
  return EXIT_OK;
}

export async function skillsUpdateCommand(
  api: Api,
  _config: Config,
  io: Io,
  command: Of<"skills update">
): Promise<number> {
  const report = await updateSkillFromGit(api, { skillId: command.skill, ref: command.ref });
  if (command.json) {
    json(io, report);
    return EXIT_OK;
  }
  io.out(describeImport(report));
  note(
    io,
    report.revisionCreated
      ? `added a revision; the previous one was ${report.previousRevisionId}`
      : "the source had not changed; no revision was added"
  );
  return EXIT_OK;
}
