import {
  isWorkspaceAdmin,
  resolveScopedPermission,
  type BuiltInRoleKey,
  type PermissionId,
  type ScopedPermissionStem,
} from "../rbac";
import type { SessionVisibility, TeamRole } from "./teams";

export const SESSION_ACTIONS = [
  "read",
  "collaborate",
  "lifecycle",
  "delete",
  "sandbox",
  "manageCollaborators",
  "changeVisibility",
] as const;
export type SessionAction = (typeof SESSION_ACTIONS)[number];

export const AUTOMATION_ACTIONS = ["read", "manage", "trigger"] as const;
export type AutomationAction = (typeof AUTOMATION_ACTIONS)[number];

export const ENVIRONMENT_ACTIONS = ["read", "manage", "use"] as const;
export type EnvironmentAction = (typeof ENVIRONMENT_ACTIONS)[number];

export type AccessDenialReason =
  | "suspended"
  | "not_member"
  | "private"
  | "missing_permission"
  | "not_owner_or_lead"
  /** Interaction (prompting, the sandbox, lifecycle) is the session owner's alone. */
  | "not_session_owner";
export type AuditObligation = "session.private_break_glass";
export type AccessDecision =
  { allowed: true; audit?: AuditObligation } | { allowed: false; reason: AccessDenialReason };

export type SessionViewer =
  | {
      kind: "user";
      userId: string;
      roleKey: BuiltInRoleKey | null;
      permissions: readonly PermissionId[];
      suspended: boolean;
      memberships: ReadonlyMap<string, TeamRole>;
    }
  /** An unbound bot (teamId null) reads every non-private session; private is always refused. */
  | { kind: "service"; teamId: string | null };

export interface SessionAccessRow {
  id: string;
  ownerUserId: string | null;
  ownerTeamId: string | null;
  visibility: SessionVisibility;
  /** Explicit read grants on a private session. They never grant interaction. */
  collaboratorIds: readonly string[];
  /** The automation whose run created the session (or its ancestor), or null. */
  automationId: string | null;
  /**
   * Whether any of the session's providers is bound to a subscription account. A seat is its
   * holder's alone, so such a session is never shared with a team: only its owner may interact.
   */
  providerAccountBound: boolean;
}

type InteractionRow = Pick<
  SessionAccessRow,
  "ownerUserId" | "ownerTeamId" | "automationId" | "providerAccountBound"
>;

/** The denial reason, and the API `reason_code`, for interaction by anyone but the owner. */
export const SESSION_OWNER_ONLY_REASON = "not_session_owner" satisfies AccessDenialReason;

/**
 * Whether the session is a run of a team-owned automation. Such runs always run on API keys,
 * never on a person's seat, which is what lets its owning team's members share interaction.
 */
export function isTeamAutomationSession(
  row: Pick<SessionAccessRow, "ownerTeamId" | "automationId">
): boolean {
  return row.ownerTeamId !== null && row.automationId !== null;
}

/**
 * Whether members of the owning team share interaction with the session's owner: a team-owned
 * automation's run that is bound to no subscription account. A run bound to one, which only a
 * legacy pin could have produced, is its owner's alone, like any other session.
 */
export function sharesTeamInteraction(row: InteractionRow): boolean {
  return isTeamAutomationSession(row) && !row.providerAccountBound;
}

/** Actions that interact with a session: prompting, the sandbox, and lifecycle. Owner-only. */
export const SESSION_INTERACTION_ACTIONS: ReadonlySet<SessionAction> = new Set([
  "collaborate",
  "lifecycle",
  "sandbox",
]);

/**
 * The owner-only refusal for a person interacting with someone else's session, or null. It holds
 * in every enforcement mode, on top of whatever permission check that mode applies; a service
 * principal acts on its signed route grant and is never refused here.
 */
export function sessionInteractionDenial(
  viewer: SessionViewer,
  row: InteractionRow,
  action: SessionAction
): AccessDecision | null {
  if (viewer.kind !== "user" || !SESSION_INTERACTION_ACTIONS.has(action)) return null;
  return isSessionInteractor(viewer.userId, row, viewer.memberships)
    ? null
    : deny(SESSION_OWNER_ONLY_REASON);
}

/**
 * Whether `userId` may interact with the session (prompt it, open its sandbox, stop or archive
 * it): its owner, or on a team-owned automation's run on API keys a member of the owning team.
 * Everyone who may read a session can still read it; administrators get no exception.
 */
export function isSessionInteractor(
  userId: string | null,
  row: InteractionRow,
  memberships: ReadonlyMap<string, TeamRole>
): boolean {
  if (userId === null) return false;
  if (row.ownerUserId !== null && row.ownerUserId === userId) return true;
  return sharesTeamInteraction(row) && row.ownerTeamId !== null && memberships.has(row.ownerTeamId);
}

/**
 * Why someone other than the owner may not steer a session: the reply bots post, the refusal the
 * API returns, and the reason the web app shows. Names the person who started it when known.
 */
export function sessionOwnerOnlyMessage(owner: {
  ownerDisplayName: string | null;
  teamAutomation: boolean;
}): string {
  if (owner.teamAutomation) {
    return "Only members of the team that owns this automation can steer this session. Start your own.";
  }
  const name = owner.ownerDisplayName?.trim();
  return name
    ? `Only ${name} can steer this session. Start your own.`
    : "Only the person who started this session can steer it. Start your own.";
}

export interface SessionCapabilities {
  canRead: boolean;
  canCollaborate: boolean;
  canManageLifecycle: boolean;
  canDelete: boolean;
  canSandbox: boolean;
  canManageCollaborators: boolean;
  canChangeVisibility: boolean;
}

type UserViewer = Extract<SessionViewer, { kind: "user" }>;
type ServiceViewer = Extract<SessionViewer, { kind: "service" }>;

interface Facts {
  permissions: readonly PermissionId[];
  has: (permission: PermissionId) => boolean;
}

type ActionRule<F extends Facts> =
  | { permission: PermissionId; when?: never; reason?: never; scoped?: never; owns?: never }
  | {
      permission?: PermissionId;
      when: (facts: F) => boolean;
      reason: AccessDenialReason;
      scoped?: never;
      owns?: never;
    }
  | {
      scoped: ScopedPermissionStem;
      owns: (facts: F) => boolean;
      permission?: never;
      when?: never;
      reason?: never;
    };

/**
 * The owner-only refusal in a control plane error response, or null for any other failure. Route
 * admission and the session itself both answer `403 { error, reason_code: "not_session_owner" }`,
 * with `error` ready to show to the person who was refused.
 */
export function sessionOwnerOnlyRefusal(status: number, body: unknown): string | null {
  if (status !== 403 || typeof body !== "object" || body === null) return null;
  const { error, reason_code: reasonCode } = body as { error?: unknown; reason_code?: unknown };
  return reasonCode === SESSION_OWNER_ONLY_REASON && typeof error === "string" && error.length > 0
    ? error
    : null;
}

function permit(audit?: AuditObligation): AccessDecision {
  return audit ? { allowed: true, audit } : { allowed: true };
}

function deny(reason: AccessDenialReason): AccessDecision {
  return { allowed: false, reason };
}

function decide<F extends Facts>(rule: ActionRule<F>, facts: F): AccessDecision {
  if (rule.scoped) {
    const scope = resolveScopedPermission(rule.scoped, facts.permissions);
    if (scope === null) return deny("missing_permission");
    if (scope === "own" && !rule.owns(facts)) return deny("not_owner_or_lead");
    return permit();
  }
  if (rule.permission && !facts.has(rule.permission)) return deny("missing_permission");
  if (rule.when && !rule.when(facts)) return deny(rule.reason);
  return permit();
}

interface SessionFacts extends Facts {
  suspended: boolean;
  visibility: SessionVisibility;
  isPrivate: boolean;
  isOwner: boolean;
  isCollaborator: boolean;
  teamRole: TeamRole | undefined;
  isAdmin: boolean;
  isWsOwner: boolean;
  breakGlass: boolean;
  isInteractor: boolean;
}

function sessionFacts(viewer: UserViewer, row: SessionAccessRow): SessionFacts {
  const isOwner = row.ownerUserId !== null && row.ownerUserId === viewer.userId;
  const teamRole = row.ownerTeamId === null ? undefined : viewer.memberships.get(row.ownerTeamId);
  // A team-owned grant lapses with team membership, so stale collaborator rows grant nothing.
  const isCollaborator =
    row.collaboratorIds.includes(viewer.userId) &&
    (row.ownerTeamId === null || teamRole !== undefined);
  const isWsOwner = viewer.roleKey === "owner";
  const isAdmin = isWorkspaceAdmin(viewer.roleKey);
  const isPrivate = row.visibility === "private";
  return {
    permissions: viewer.permissions,
    has: (permission) => viewer.permissions.includes(permission),
    suspended: viewer.suspended,
    visibility: row.visibility,
    isPrivate,
    isOwner,
    isCollaborator,
    teamRole,
    isAdmin,
    isWsOwner,
    breakGlass: isPrivate && isWsOwner && !isOwner && !isCollaborator,
    isInteractor: isSessionInteractor(viewer.userId, row, viewer.memberships),
  };
}

function visible(facts: SessionFacts): boolean {
  return (
    facts.visibility === "workspace" ||
    (facts.visibility === "team" && (facts.teamRole !== undefined || facts.isAdmin)) ||
    (facts.isPrivate && (facts.isOwner || facts.isCollaborator || facts.isWsOwner))
  );
}

function readGate(facts: SessionFacts): AccessDecision | null {
  if (facts.suspended) return deny("suspended");
  if (!visible(facts)) return deny(facts.isPrivate ? "private" : "not_member");
  if (!facts.has("sessions.read")) return deny("missing_permission");
  return null;
}

// A break-glass read never carries interaction, even for a member of a team automation's team.
const interactor = (facts: SessionFacts) => facts.isInteractor && !facts.breakGlass;
const privileged = (facts: SessionFacts) =>
  facts.isOwner || facts.teamRole === "lead" || facts.isAdmin;
const ownerOrWsOwner = (facts: SessionFacts) => facts.isOwner || facts.isWsOwner;

const SESSION_RULES = {
  // Interaction is the owner's alone (or a team automation's team's): reading stays open to
  // everyone the read gate admits, administrators and collaborators included.
  collaborate: {
    permission: "sessions.collaborate",
    when: interactor,
    reason: SESSION_OWNER_ONLY_REASON,
  },
  lifecycle: {
    permission: "sessions.lifecycle",
    when: interactor,
    reason: SESSION_OWNER_ONLY_REASON,
  },
  sandbox: {
    permission: "sessions.sandbox_access",
    when: interactor,
    reason: SESSION_OWNER_ONLY_REASON,
  },
  delete: { permission: "sessions.delete", when: privileged, reason: "not_owner_or_lead" },
  manageCollaborators: { when: ownerOrWsOwner, reason: "not_owner_or_lead" },
  changeVisibility: {
    when: (facts: SessionFacts) => (facts.isPrivate ? ownerOrWsOwner(facts) : privileged(facts)),
    reason: "not_owner_or_lead",
  },
} as const satisfies Record<Exclude<SessionAction, "read">, ActionRule<SessionFacts>>;

function checkServiceSessionAccess(
  viewer: ServiceViewer,
  row: SessionAccessRow,
  action: SessionAction
): AccessDecision {
  if (row.visibility === "private") return deny("private");
  if (row.visibility === "team" && viewer.teamId !== null && viewer.teamId !== row.ownerTeamId) {
    return deny("not_member");
  }
  return action === "read" ? permit() : deny("missing_permission");
}

/** Checks one session action using the persisted row, never session participants. */
export function checkSessionAccess(
  viewer: SessionViewer,
  row: SessionAccessRow,
  action: SessionAction
): AccessDecision {
  if (viewer.kind === "service") return checkServiceSessionAccess(viewer, row, action);
  const facts = sessionFacts(viewer, row);
  const read = readGate(facts);
  if (read) return read;
  if (action === "read")
    return permit(facts.breakGlass ? "session.private_break_glass" : undefined);
  if (row.ownerTeamId !== null && facts.teamRole === undefined) return deny("not_member");
  return decide(SESSION_RULES[action], facts);
}

export function sessionCapabilities(
  viewer: SessionViewer,
  row: SessionAccessRow
): SessionCapabilities {
  const permits = new Map(
    SESSION_ACTIONS.map((action) => [action, checkSessionAccess(viewer, row, action).allowed])
  );
  return {
    canRead: permits.get("read") === true,
    canCollaborate: permits.get("collaborate") === true,
    canManageLifecycle: permits.get("lifecycle") === true,
    canDelete: permits.get("delete") === true,
    canSandbox: permits.get("sandbox") === true,
    canManageCollaborators: permits.get("manageCollaborators") === true,
    canChangeVisibility: permits.get("changeVisibility") === true,
  };
}

interface OwnedFacts extends Facts {
  suspended: boolean;
  eligible: boolean;
  teamRole: TeamRole | undefined;
  isAdmin: boolean;
}

interface AutomationFacts extends OwnedFacts {
  isExecutor: boolean;
}

function automationFacts(
  viewer: UserViewer,
  row: { ownerTeamId: string | null; executorUserId: string | null }
): AutomationFacts {
  const teamRole = row.ownerTeamId === null ? undefined : viewer.memberships.get(row.ownerTeamId);
  const isAdmin = isWorkspaceAdmin(viewer.roleKey);
  return {
    permissions: viewer.permissions,
    has: (permission) => viewer.permissions.includes(permission),
    suspended: viewer.suspended,
    eligible: row.ownerTeamId === null || teamRole !== undefined || isAdmin,
    teamRole,
    isAdmin,
    isExecutor: row.executorUserId === viewer.userId,
  };
}

function ownedGate(facts: OwnedFacts): AccessDecision | null {
  if (facts.suspended) return deny("suspended");
  if (!facts.eligible) return deny("not_member");
  return null;
}

const ownsAutomation = (facts: AutomationFacts) => facts.isExecutor || facts.teamRole === "lead";
const manageAutomation = { scoped: "automations.manage", owns: ownsAutomation } as const;
const AUTOMATION_RULES = {
  read: { permission: "automations.read" },
  manage: manageAutomation,
  trigger: { scoped: "automations.trigger", owns: ownsAutomation },
} as const satisfies Record<AutomationAction, ActionRule<AutomationFacts>>;

function checkServiceAutomationAccess(
  viewer: ServiceViewer,
  row: { ownerTeamId: string | null },
  action: AutomationAction
): AccessDecision {
  const eligible =
    row.ownerTeamId === null || viewer.teamId === null || row.ownerTeamId === viewer.teamId;
  if (!eligible) return deny("not_member");
  return action === "read" ? permit() : deny("missing_permission");
}

export function checkAutomationAccess(
  viewer: SessionViewer,
  row: { ownerTeamId: string | null; executorUserId: string | null },
  action: AutomationAction
): AccessDecision {
  if (viewer.kind === "service") return checkServiceAutomationAccess(viewer, row, action);
  const facts = automationFacts(viewer, row);
  return ownedGate(facts) ?? decide(AUTOMATION_RULES[action], facts);
}

/**
 * Whether the viewer may choose a different executor. Executors cannot hand off their own
 * automations; reassignment is a team-lead or workspace-admin decision. Route admission
 * separately requires `manage`.
 */
export function checkAutomationExecutorReassignment(
  viewer: SessionViewer,
  row: { ownerTeamId: string | null; executorUserId: string | null }
): AccessDecision {
  if (viewer.kind === "service") return deny("missing_permission");
  const facts = automationFacts(viewer, row);
  return (
    ownedGate(facts) ??
    decide(
      {
        when: (f: AutomationFacts) => f.isAdmin || f.teamRole === "lead",
        reason: "not_owner_or_lead",
      },
      facts
    )
  );
}

export function automationCapabilities(
  viewer: SessionViewer,
  row: { ownerTeamId: string | null; executorUserId: string | null }
) {
  return {
    canRead: checkAutomationAccess(viewer, row, "read").allowed,
    canManage: checkAutomationAccess(viewer, row, "manage").allowed,
    canTrigger: checkAutomationAccess(viewer, row, "trigger").allowed,
  };
}

interface EnvironmentFacts extends OwnedFacts {
  teamOwned: boolean;
}

function environmentFacts(
  viewer: UserViewer,
  row: { ownerTeamId: string | null }
): EnvironmentFacts {
  const teamRole = row.ownerTeamId === null ? undefined : viewer.memberships.get(row.ownerTeamId);
  const isAdmin = isWorkspaceAdmin(viewer.roleKey);
  return {
    permissions: viewer.permissions,
    has: (permission) => viewer.permissions.includes(permission),
    suspended: viewer.suspended,
    eligible: row.ownerTeamId === null || teamRole !== undefined || isAdmin,
    teamOwned: row.ownerTeamId !== null,
    teamRole,
    isAdmin,
  };
}

// Workspace environments need only the grant; team environments also need a lead or admin.
const manageEnvironment = {
  permission: "environments.manage",
  when: (facts: EnvironmentFacts) => !facts.teamOwned || facts.teamRole === "lead" || facts.isAdmin,
  reason: "not_owner_or_lead",
} as const;
const ENVIRONMENT_RULES = {
  read: { permission: "environments.read" },
  use: { permission: "environments.use" },
  manage: manageEnvironment,
} as const satisfies Record<EnvironmentAction, ActionRule<EnvironmentFacts>>;

/**
 * Services launch sessions for their bound team, or for the workspace when unbound, so they
 * see only environments those sessions could use.
 */
function checkServiceEnvironmentAccess(
  viewer: ServiceViewer,
  row: { ownerTeamId: string | null },
  action: EnvironmentAction
): AccessDecision {
  if (row.ownerTeamId !== null && row.ownerTeamId !== viewer.teamId) return deny("not_member");
  return action === "read" || action === "use" ? permit() : deny("missing_permission");
}

export function checkEnvironmentAccess(
  viewer: SessionViewer,
  row: { ownerTeamId: string | null },
  action: EnvironmentAction
): AccessDecision {
  if (viewer.kind === "service") return checkServiceEnvironmentAccess(viewer, row, action);
  const facts = environmentFacts(viewer, row);
  return ownedGate(facts) ?? decide(ENVIRONMENT_RULES[action], facts);
}

export function environmentCapabilities(
  viewer: SessionViewer,
  row: { ownerTeamId: string | null }
) {
  return {
    canRead: checkEnvironmentAccess(viewer, row, "read").allowed,
    canManage: checkEnvironmentAccess(viewer, row, "manage").allowed,
    canUse: checkEnvironmentAccess(viewer, row, "use").allowed,
  };
}
