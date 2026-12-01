// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SandboxStartFailureBanner as Banner } from "./sandbox-start-failure-banner";

const REASON = "The sandbox could not start: Docker Engine POST failed (HTTP 404)";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("SandboxStartFailureBanner", () => {
  it("renders nothing while the sandbox is fine", () => {
    const { container } = render(<Banner status="ready" error={null} retryReason={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("renders nothing for a reason that no longer describes the sandbox", () => {
    const { container } = render(<Banner status="spawning" error={REASON} retryReason={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows why the sandbox failed to start and retries on request", () => {
    const onRetry = vi.fn(() => true);
    render(<Banner status="failed" error={REASON} retryReason={null} onRetry={onRetry} />);

    expect(screen.getByRole("alert")).toHaveTextContent(REASON);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(onRetry).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Starting sandbox…" })).toBeDisabled();
  });

  it("says when the retry could not be sent", () => {
    render(<Banner status="failed" error={REASON} retryReason={null} onRetry={() => false} />);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(screen.getByText("Reconnect before retrying.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
  });

  it("offers no retry to a viewer who cannot start the sandbox", () => {
    render(<Banner status="failed" error={REASON} retryReason={null} />);

    expect(screen.getByRole("alert")).toHaveTextContent(REASON);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("shows an automatic retry as a status, not an error", () => {
    render(<Banner status="spawning" error={null} retryReason={REASON} onRetry={() => true} />);

    expect(screen.getByRole("status")).toHaveTextContent(`${REASON} Retrying automatically.`);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});
