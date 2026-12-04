import type { Automation } from "@open-inspect/shared/types/automations";
import {
  SUBSCRIPTION_PROVIDER_DISPLAY_METADATA,
  SUBSCRIPTION_PROVIDER_IDS,
} from "@open-inspect/shared/types/provider-accounts";

/**
 * Why `viewerUserId` may not trigger `automation` by hand, or null when they may. A manual run
 * executes as whoever triggers it, and a pinned automation runs on its owner's subscription, so only
 * the owner may trigger one. Mirrors the control plane's trigger route
 * (routes/automation-mcp.ts), which stays the authority; an unknown viewer is not locked out.
 */
export function manualTriggerLockReason(
  automation: Pick<Automation, "userId" | "providerSelections">,
  viewerUserId: string | null | undefined
): string | null {
  if (!viewerUserId || viewerUserId === automation.userId) return null;
  const pinned = SUBSCRIPTION_PROVIDER_IDS.flatMap((provider) =>
    automation.providerSelections[provider]?.mode === "provider_account"
      ? [SUBSCRIPTION_PROVIDER_DISPLAY_METADATA[provider].subscriptionName]
      : []
  );
  if (pinned.length === 0) return null;
  const accounts = `${pinned.join(" and ")} ${pinned.length === 1 ? "account" : "accounts"}`;
  return `This automation runs on its owner's ${accounts}, so only its owner can trigger it manually.`;
}
