"use client";

import { useState } from "react";

interface SandboxStartFailureBannerProps {
  /** The sandbox's current status, as the header shows it. */
  status: string | null | undefined;
  /** Why the sandbox last failed, as the control plane reported it. */
  error: string | null;
  /** Why the last attempt failed while the control plane retries it on its own. */
  retryReason: string | null;
  /** Starts the sandbox again; omitted when this viewer cannot, or is not connected. */
  onRetry?: () => boolean;
}

/**
 * A sandbox that could not start, said on the session itself rather than only
 * in the header's status tooltip: the reason, whether another attempt is
 * already under way, and a way to try again. Prompts that were waiting are
 * failed by the control plane with the same reason, so the timeline says what
 * did not run.
 */
export function SandboxStartFailureBanner({
  status,
  error,
  retryReason,
  onRetry,
}: SandboxStartFailureBannerProps) {
  if (retryReason) {
    return (
      <div
        role="status"
        className="border-b border-border-muted bg-muted px-4 py-2.5 text-sm text-foreground"
      >
        <span>{retryReason}</span>{" "}
        <span className="ml-1 text-muted-foreground">Retrying automatically.</span>
      </div>
    );
  }
  if (status !== "failed" || !error) return null;
  // Keyed by the failure, so a new one gets a fresh Retry button.
  return <FailedStartBanner key={error} error={error} onRetry={onRetry} />;
}

function FailedStartBanner({ error, onRetry }: { error: string; onRetry?: () => boolean }) {
  const [request, setRequest] = useState<"idle" | "sent" | "not_sent">("idle");

  return (
    <div
      role="alert"
      className="border-b border-destructive-border bg-destructive-muted px-4 py-2.5 text-sm text-destructive"
    >
      <span>{error}</span>
      {onRetry && (
        <button
          type="button"
          className="ml-3 underline disabled:cursor-not-allowed disabled:opacity-60"
          disabled={request === "sent"}
          onClick={() => setRequest(onRetry() ? "sent" : "not_sent")}
        >
          {request === "sent" ? "Starting sandbox…" : "Retry"}
        </button>
      )}
      {request === "not_sent" && (
        <span aria-live="polite" className="ml-3">
          Reconnect before retrying.
        </span>
      )}
    </div>
  );
}
