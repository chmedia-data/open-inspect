import type { Automation } from "@open-inspect/shared/types/automations";
import {
  SUBSCRIPTION_PROVIDER_DISPLAY_METADATA,
  SUBSCRIPTION_PROVIDER_IDS,
} from "@open-inspect/shared/types/provider-accounts";

type LockedAutomation = Pick<Automation, "userId" | "providerSelections">;

/**
 * Why `viewerUserId` may not start runs of `automation` (`verb`), or null when they may. A pinned
 * automation runs on its owner's subscription, so only the owner may trigger it by hand or resume
 * its schedule. Mirrors the control plane's lock (routes/automation-mcp.ts), which stays the
 * authority; an unknown viewer is not locked out.
 */
function pinnedRunLockReason(
  automation: LockedAutomation,
  viewerUserId: string | null | undefined,
  verb: string
): string | null {
  if (!viewerUserId || viewerUserId === automation.userId) return null;
  const pinned = SUBSCRIPTION_PROVIDER_IDS.flatMap((provider) =>
    automation.providerSelections[provider]?.mode === "provider_account"
      ? [SUBSCRIPTION_PROVIDER_DISPLAY_METADATA[provider].subscriptionName]
      : []
  );
  if (pinned.length === 0) return null;
  const accounts = `${pinned.join(" and ")} ${pinned.length === 1 ? "account" : "accounts"}`;
  return `This automation runs on its owner's ${accounts}, so only its owner can ${verb}.`;
}

/** Why `viewerUserId` may not trigger `automation` by hand, or null when they may. */
export function manualTriggerLockReason(
  automation: LockedAutomation,
  viewerUserId: string | null | undefined
): string | null {
  return pinnedRunLockReason(automation, viewerUserId, "trigger it manually");
}

/** Why `viewerUserId` may not resume `automation`, or null when they may. Pause stays open. */
export function resumeLockReason(
  automation: LockedAutomation,
  viewerUserId: string | null | undefined
): string | null {
  return pinnedRunLockReason(automation, viewerUserId, "resume it");
}
