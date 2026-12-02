/**
 * Control-plane operations shared by the local tools that act as a user, the MCP server and the
 * `oi` CLI: the ones that take more than one request, or shape a request body, so both send the
 * same requests, refuse the same things, and report the same way. Single-request reads stay with
 * each caller.
 *
 * Each operation takes the control-plane client (or anything with its `get` and `post`), so what
 * it may do is still decided by the control plane against the token's grant.
 */

import { z } from "zod";
import { ControlPlaneError, type ControlPlaneClient } from "./control-plane-client";
import type { HarnessId } from "./harnesses";
import type { CreateAutomationRequest } from "./types/automations";
import type { McpPersonalConnection, McpServerMetadata } from "./types/integrations";
import type {
  CreateSessionRequest,
  CreateSessionResponse,
  SendPromptRequest,
  SendPromptResponse,
} from "./types/session-api";
import {
  reimportSkillResponseSchema,
  skillImportPreviewResponseSchema,
  skillImportProvenanceSchema,
  skillImportSourceSchema,
  skillImportWarningSchema,
  skillResponseSchema,
  skillSchema,
  type importSkillInputSchema,
  type reimportSkillInputSchema,
  type reimportSkillPreviewInputSchema,
  type skillAssignmentInputSchema,
  type skillImportPreviewInputSchema,
} from "./types/skills";
import type { TriggerConfig } from "./triggers/types";

/** The client surface these operations use. */
export type ControlPlaneApi = Pick<ControlPlaneClient, "get" | "post">;

/**
 * The grant a token needs for each operation, keyed by the MCP tool name. The MCP server states
 * these in its tool descriptions; `oi` names them when a route refuses without saying which
 * permission it wanted.
 */
export const TOKEN_REQUIREMENTS = {
  list_models: "sessions.read",
  list_sessions: "sessions.read",
  get_session_events: "sessions.read",
  get_session_messages: "sessions.read",
  get_session_diff: "sessions.read",
  get_session_diff_file: "sessions.read",
  create_session:
    "sessions.create, plus repositories.use or environments.use for its target, and " +
    "sessions.collaborate when a prompt is given",
  send_prompt: "sessions.collaborate",
  stop_session: "sessions.lifecycle",
  list_mcp_servers: "mcp_servers.read, plus mcp_connections.use for personal connection status",
  list_automations: "automations.read",
  list_automation_invocations: "automations.read",
  get_automation_run: "automations.read",
  create_automation:
    "automations.create and sessions.create, plus repositories.use or environments.use for its targets",
  trigger_automation:
    "automations.trigger.own for automations you run, or automations.trigger.any, plus " +
    "sessions.create, and repositories.use or environments.use for its targets",
  list_skills: "skills.read",
  import_skill_from_git: "skills.read and skills.manage",
  update_skill_from_git: "skills.read and skills.manage",
} as const;

export type ControlPlaneOperation = keyof typeof TOKEN_REQUIREMENTS;

// ---------------------------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------------------------

/**
 * Page caps, matching what the control-plane handlers themselves enforce.
 * Asking past a server cap is silently clamped, which reads as a short page
 * and invites the reader to conclude there is nothing more.
 */
export const MAX_EVENT_LIMIT = 200;
export const DEFAULT_EVENT_LIMIT = 100;

export const MAX_MESSAGE_LIMIT = 100;

export const MAX_SESSION_LIMIT = 100;
export const DEFAULT_SESSION_LIMIT = 20;

export interface CreateSessionInput {
  repoOwner?: string;
  repoName?: string;
  branch?: string;
  environmentId?: string;
  title?: string;
  harness?: HarnessId;
  model?: string;
  reasoningEffort?: string;
  visibility?: CreateSessionRequest["visibility"];
  /** Omitted, the sandbox runs every enabled server in scope; an empty list runs none. */
  mcpServerIds?: string[];
  /** First prompt, sent right after the session is created. */
  prompt?: string;
}

/** Start a session and, when a prompt is given, send it. */
export async function createSession(
  api: ControlPlaneApi,
  input: CreateSessionInput
): Promise<CreateSessionResponse & { prompt?: SendPromptResponse }> {
  const created = (await api.post("/sessions", {
    repoOwner: input.repoOwner,
    repoName: input.repoName,
    branch: input.branch,
    environmentId: input.environmentId,
    title: input.title,
    harness: input.harness,
    model: input.model,
    reasoningEffort: input.reasoningEffort,
    visibility: input.visibility,
    mcpSelection:
      input.mcpServerIds === undefined
        ? undefined
        : { mode: "selected", serverIds: input.mcpServerIds },
  } satisfies CreateSessionRequest)) as CreateSessionResponse;
  if (input.prompt === undefined) return created;
  const prompted = await api.post(`/sessions/${encodeURIComponent(created.sessionId)}/prompt`, {
    content: input.prompt,
  } satisfies SendPromptRequest);
  return { ...created, prompt: prompted as SendPromptResponse };
}

// ---------------------------------------------------------------------------------------------
// MCP servers
// ---------------------------------------------------------------------------------------------

/** Text both tools attach when the token cannot read personal connection status. */
export const MCP_CONNECTION_STATUS_UNKNOWN_NOTE =
  "Connection status is unknown: the token lacks mcp_connections.use, so it cannot " +
  "use personal (user_oauth) servers either.";

/**
 * Every MCP server with the caller's own connection status for personal ones. The status route
 * needs `mcp_connections.use`; a token without it cannot use personal servers anyway, so a 403
 * there leaves the status unknown rather than failing the whole listing.
 */
export async function listMcpServers(api: ControlPlaneApi, repo: string | undefined) {
  const servers = (await api.get("/mcp-servers", { repo })) as McpServerMetadata[];
  let connections: McpPersonalConnection[] | null = null;
  try {
    connections = (
      (await api.get("/mcp-connections/status")) as { connections: McpPersonalConnection[] }
    ).connections;
  } catch (cause) {
    if (!(cause instanceof ControlPlaneError) || cause.status !== 403) throw cause;
  }
  const status = new Map(connections?.map((c) => [c.serverId, c.status]));
  return {
    servers: servers.map((server) => {
      const authMode = server.authMode ?? "service_credentials";
      return {
        id: server.id,
        name: server.name,
        type: server.type,
        enabled: server.enabled,
        authMode,
        repoScopes: server.repoScopes ?? null,
        connectionStatus:
          authMode !== "user_oauth"
            ? null
            : connections === null
              ? "unknown"
              : (status.get(server.id) ?? "not_connected"),
      };
    }),
    ...(connections === null ? { note: MCP_CONNECTION_STATUS_UNKNOWN_NOTE } : {}),
  };
}

export type McpServerListing = Awaited<ReturnType<typeof listMcpServers>>;

// ---------------------------------------------------------------------------------------------
// Automations
// ---------------------------------------------------------------------------------------------

export interface CreateAutomationInput {
  teamId?: string | null;
  name: string;
  instructions: string;
  triggerType?: CreateAutomationRequest["triggerType"];
  scheduleCron?: string;
  /** Defaults to UTC where a schedule trigger has a cron, and is left out everywhere else. */
  scheduleTz?: string;
  eventType?: string;
  triggerConfig?: TriggerConfig;
  sentryClientSecret?: string;
  repositories?: Array<{ repoOwner: string; repoName: string; baseBranch?: string }>;
  environmentIds?: string[];
  harness?: HarnessId;
  model?: string;
  reasoningEffort?: string;
  mcpServerIds?: string[];
}

/** The `POST /automations` body for `input`. */
export function createAutomationRequest(input: CreateAutomationInput): CreateAutomationRequest {
  const triggerType = input.triggerType;
  const scheduleCron = input.scheduleCron;
  // The control plane demands a timezone alongside a cron and refuses both
  // on an event trigger, so the default applies only where one is required
  // — defaulting unconditionally would turn a missing field into a 400.
  const scheduleTz =
    input.scheduleTz ??
    ((triggerType ?? "schedule") === "schedule" && scheduleCron !== undefined ? "UTC" : undefined);
  const repositories = input.repositories?.map((repository) => ({
    repoOwner: repository.repoOwner,
    repoName: repository.repoName,
    baseBranch: repository.baseBranch ?? null,
  }));

  // Undefined fields drop out of the serialized body, which is what keeps
  // an omitted argument an omission rather than an explicitly empty value.
  return {
    teamId: input.teamId,
    name: input.name,
    instructions: input.instructions,
    triggerType,
    scheduleCron,
    scheduleTz,
    eventType: input.eventType,
    triggerConfig: input.triggerConfig,
    sentryClientSecret: input.sentryClientSecret,
    repositories,
    environmentIds: input.environmentIds,
    harness: input.harness,
    model: input.model,
    reasoningEffort: input.reasoningEffort,
    mcpServerIds: input.mcpServerIds,
  } satisfies CreateAutomationRequest;
}

/** Create an automation; see {@link createAutomationRequest} for the body. */
export function createAutomation(api: ControlPlaneApi, input: CreateAutomationInput) {
  return api.post("/automations", createAutomationRequest(input));
}

// ---------------------------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------------------------

/**
 * The control plane's skill responses, projected from its own schemas onto what these operations
 * read.
 *
 * Unknown keys are stripped at every level rather than refused, since a local tool is built on a
 * laptop and may talk to a deployment a version ahead; every field the operations do read still
 * has to match its shared contract.
 */
const importPreviewSchema = skillImportPreviewResponseSchema
  .pick({ name: true, nameAvailable: true, revisionSha256: true, totalBytes: true })
  .extend({
    source: skillImportSourceSchema.strip(),
    // Shown to the user and never acted on, so a code a newer deployment adds passes through.
    warnings: z.array(skillImportWarningSchema.extend({ code: z.string() }).strip()),
    // Paths only: the contents are what the report deliberately leaves out.
    files: z.array(
      skillImportPreviewResponseSchema.shape.files.element.pick({ path: true }).strip()
    ),
  })
  .strip();

type ImportPreview = z.output<typeof importPreviewSchema>;

/** A stored skill's identity and recorded provenance, without its body or files. */
const storedSkillSchema = skillSchema
  .pick({
    id: true,
    name: true,
    description: true,
    enabled: true,
    currentRevisionId: true,
    revisionNumber: true,
  })
  .extend({ source: skillImportProvenanceSchema.strip().nullable().optional().default(null) })
  .strip();

type StoredSkill = z.output<typeof storedSkillSchema>;

const skillReadSchema = skillResponseSchema.extend({ skill: storedSkillSchema }).strip();
const reimportResultSchema = reimportSkillResponseSchema
  .extend({ skill: storedSkillSchema })
  .strip();

function parseResponse<Schema extends z.ZodType>(
  schema: Schema,
  value: unknown,
  what: string
): z.output<Schema> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`Control plane returned an unrecognized ${what}: ${parsed.error.message}`);
  }
  return parsed.data;
}

/**
 * Pin a confirmation to the bytes the preview showed.
 *
 * The control plane re-reads the source when it applies an import and refuses
 * to store anything that no longer matches these digests. Previewing and
 * confirming in one operation leaves only a race to catch, and a moved source
 * surfaces as a 409 rather than as an unreviewed import.
 */
function confirmation(preview: ImportPreview) {
  return {
    expectedCommitSha: preview.source.commitSha,
    expectedSourceSha256: preview.source.sourceSha256,
    expectedRevisionSha256: preview.revisionSha256,
  };
}

/**
 * What both skill writes report back, without the skill body or file contents. Provenance is
 * the skill's as stored: a re-import whose content is unchanged keeps the revision, and the
 * commit, it already had, so the previewed commit would claim a move that never happened.
 */
function importReport(skill: StoredSkill, preview: ImportPreview) {
  const { source, ...identity } = skill;
  return {
    skill: identity,
    source,
    files: preview.files.map((file) => file.path),
    totalBytes: preview.totalBytes,
    warnings: preview.warnings,
  };
}

export type SkillImportReport = ReturnType<typeof importReport>;

export type SkillAssignmentInput = z.input<typeof skillAssignmentInputSchema>;

/**
 * A skill of the previewed name already exists, so importing would 409 on the name. Thrown before
 * the write, so each caller can say what takes it from there.
 */
export class SkillNameTakenError extends Error {
  constructor(readonly skillName: string) {
    super(`A skill named "${skillName}" already exists`);
    this.name = "SkillNameTakenError";
  }
}

export interface ImportSkillInput {
  repoOwner: string;
  repoName: string;
  ref?: string;
  subdirectory?: string;
  name?: string;
  /** Omitted, the skill is stored unassigned and no session loads it. */
  assignments?: SkillAssignmentInput[];
}

/** Create a managed skill from a SKILL.md in a repository: preview it, then store what it showed. */
export async function importSkillFromGit(
  api: ControlPlaneApi,
  input: ImportSkillInput
): Promise<SkillImportReport> {
  const request = {
    source: {
      repository: { repoOwner: input.repoOwner, repoName: input.repoName },
      ref: input.ref ?? null,
      subdirectory: input.subdirectory ?? null,
    },
    name: input.name ?? null,
  } satisfies z.input<typeof skillImportPreviewInputSchema>;

  const preview = parseResponse(
    importPreviewSchema,
    await api.post("/skills/import/preview", request),
    "import preview"
  );
  if (!preview.nameAvailable) throw new SkillNameTakenError(preview.name);

  const imported = await api.post("/skills/import", {
    ...request,
    assignments: input.assignments ?? [],
    ...confirmation(preview),
  } satisfies z.input<typeof importSkillInputSchema>);
  return importReport(parseResponse(skillReadSchema, imported, "skill").skill, preview);
}

/**
 * Re-import an existing skill from the repository it was imported from, adding a revision with
 * whatever the source says now. Only the ref may move.
 */
export async function updateSkillFromGit(
  api: ControlPlaneApi,
  input: { skillId: string; ref?: string }
): Promise<SkillImportReport & { previousRevisionId: string; revisionCreated: boolean }> {
  const skillId = encodeURIComponent(input.skillId);
  const ref = input.ref ?? null;

  // Read the revision first: it is the If-Match the re-import needs, and
  // pinning it here means a concurrent edit fails the write rather than
  // silently losing itself in a new revision.
  const current = parseResponse(
    skillReadSchema,
    await api.get(`/skills/${skillId}`),
    "skill"
  ).skill;
  const preview = parseResponse(
    importPreviewSchema,
    await api.post(`/skills/${skillId}/reimport/preview`, {
      ref,
    } satisfies z.input<typeof reimportSkillPreviewInputSchema>),
    "import preview"
  );

  const applied = parseResponse(
    reimportResultSchema,
    await api.post(
      `/skills/${skillId}/reimport`,
      { ref, ...confirmation(preview) } satisfies z.input<typeof reimportSkillInputSchema>,
      { headers: { "If-Match": `"${current.currentRevisionId}"` } }
    ),
    "re-import result"
  );
  return {
    ...importReport(applied.skill, preview),
    previousRevisionId: current.currentRevisionId,
    revisionCreated: applied.revisionCreated,
  };
}
