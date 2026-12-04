// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { Suspense } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as matchers from "@testing-library/jest-dom/matchers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_AUTOMATION_INVOCATION_LIST_LIMIT,
  type AutomationCapabilities,
} from "@open-inspect/shared/types/automations";
import type { ModelProviderSelections } from "@open-inspect/shared/types/provider-accounts";
import AutomationDetailPage from "./page";
import { browserApiFetch } from "@/lib/browser-api-fetch";

expect.extend(matchers);

const CURRENT_USER_ID = "11111111111111111111111111111111";
const OTHER_USER_ID = "22222222222222222222222222222222";
let permissions: string[] = [];
let search = "";
let canCreate = false;
const push = vi.fn();
/** How many invocations the automation has, and every limit the page asked for. */
const history = vi.hoisted(() => ({ total: 0, requestedLimits: [] as number[] }));
/** Set when a mutation has evicted the cached automation, or while it loads. */
const detail = vi.hoisted(() => ({ evicted: false, loading: false }));

const NO_CAPABILITIES = { canRead: false, canManage: false, canTrigger: false };

const automation = {
  id: "auto-1",
  name: "Nightly review",
  instructions: "Review the code",
  harness: "opencode",
  triggerType: "schedule" as const,
  scheduleCron: "0 9 * * *",
  scheduleOnceAt: null as number | null,
  scheduleTz: "UTC",
  model: "anthropic/claude-sonnet-4-6",
  reasoningEffort: null,
  enabled: true,
  nextRunAt: null,
  consecutiveFailures: 0,
  createdBy: CURRENT_USER_ID,
  userId: OTHER_USER_ID as string,
  createdAt: 1,
  updatedAt: 1,
  deletedAt: null,
  eventType: null,
  triggerConfig: null,
  repositories: [],
  environmentIds: [],
  providerSelections: {} as ModelProviderSelections,
  capabilities: NO_CAPABILITIES as AutomationCapabilities,
};

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
  useSearchParams: () => new URLSearchParams(search),
}));
vi.mock("@/lib/browser-api-fetch", () => ({ browserApiFetch: vi.fn() }));
vi.mock("next/link", () => ({
  default: ({ children, ...props }: React.ComponentProps<"a">) => <a {...props}>{children}</a>,
}));
vi.mock("@/components/sidebar-layout", () => ({
  CollapsedSidebarControls: () => null,
  useSidebarContext: () => ({ isOpen: false }),
}));
vi.mock("@/hooks/use-automations", () => ({
  useAutomation: () => ({
    automation: detail.evicted || detail.loading ? undefined : automation,
    loading: detail.loading,
    mutate: vi.fn(),
  }),
  useAutomationInvocations: (_id: string, limit: number) => {
    history.requestedLimits.push(limit);
    return {
      invocations: Array.from({ length: Math.min(limit, history.total) }, (_, i) => ({
        id: `inv-${i}`,
      })),
      total: history.total,
      loading: false,
      mutate: vi.fn(),
    };
  },
}));
vi.mock("@/hooks/use-environments", () => ({
  useEnvironments: () => ({ environments: [] }),
}));
vi.mock("@/hooks/use-current-user-authorization", () => ({
  useCurrentUserAuthorization: () => ({
    authorization: {
      userId: CURRENT_USER_ID,
      permissions,
    },
    hasPermission: (permission: string) => permissions.includes(permission),
  }),
}));
vi.mock("@/lib/auth-session", () => ({
  useAuthSession: () => ({ data: { user: { id: CURRENT_USER_ID } }, status: "authenticated" }),
}));
vi.mock("@/hooks/use-can-create-automation", () => ({
  useCanCreateAutomation: () => ({ canCreate, loading: false }),
}));
vi.mock("@/components/automations/run-history", () => ({
  RunHistory: ({ hasMore, onLoadMore }: { hasMore: boolean; onLoadMore?: () => void }) =>
    hasMore ? <button onClick={onLoadMore}>Load more</button> : null,
}));

const params = Promise.resolve({ id: "auto-1" });
const page = () => (
  <Suspense fallback={null}>
    <AutomationDetailPage params={params} />
  </Suspense>
);

async function renderPage() {
  let rendered!: ReturnType<typeof render>;
  await act(async () => {
    rendered = render(page());
  });
  return rendered;
}

beforeEach(() => {
  permissions = [];
  search = "";
  canCreate = false;
  push.mockReset();
  vi.mocked(browserApiFetch).mockReset();
  vi.mocked(browserApiFetch).mockResolvedValue(Response.json({}));
  automation.capabilities = NO_CAPABILITIES;
  history.total = 0;
  history.requestedLimits = [];
  detail.evicted = false;
  detail.loading = false;
  automation.scheduleOnceAt = null;
  automation.userId = OTHER_USER_ID;
  automation.providerSelections = {};
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("AutomationDetailPage one-shot time", () => {
  it("formats the instant in the displayed configuration timezone", async () => {
    const format = Date.prototype.toLocaleString;
    // Simulate a Los Angeles viewer without changing the configured UTC zone.
    vi.spyOn(Date.prototype, "toLocaleString").mockImplementation(function (
      this: Date,
      locales,
      options
    ) {
      return format.call(this, locales, { timeZone: "America/Los_Angeles", ...options });
    });
    automation.scheduleOnceAt = Date.parse("2027-01-01T09:00:00Z");
    await renderPage();
    const expected = format.call(new Date(automation.scheduleOnceAt), undefined, {
      timeZone: "UTC",
      timeZoneName: "short",
    });
    expect(screen.getByText(`Once at ${expected}`)).toBeInTheDocument();
    expect(screen.getByText("UTC")).toBeInTheDocument();
  });
});

describe("AutomationDetailPage loading", () => {
  it("shows a skeleton instead of the page while the automation loads", async () => {
    detail.loading = true;
    await renderPage();

    expect(screen.getByRole("status", { name: "Loading automation" })).toBeInTheDocument();
    expect(screen.queryByRole("heading")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to automations" })).toHaveAttribute(
      "href",
      "/automations"
    );
    expect(screen.queryByText("Automation not found.")).not.toBeInTheDocument();
  });
});

describe("AutomationDetailPage run history", () => {
  it("stops offering more history at the largest page the endpoint serves", async () => {
    history.total = MAX_AUTOMATION_INVOCATION_LIST_LIMIT + 50;
    await renderPage();
    await screen.findByRole("heading", { name: "Nightly review" });

    for (let click = 0; click < 10; click += 1) {
      const loadMore = screen.queryByRole("button", { name: "Load more" });
      if (!loadMore) break;
      await act(async () => {
        fireEvent.click(loadMore);
      });
    }

    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
    expect(Math.max(...history.requestedLimits)).toBe(MAX_AUTOMATION_INVOCATION_LIST_LIMIT);
    expect(history.requestedLimits.at(-1)).toBe(MAX_AUTOMATION_INVOCATION_LIST_LIMIT);
  });
});

describe("AutomationDetailPage authorization", () => {
  it.each([undefined, "team/one"])(
    "preserves scope %s on back, edit, and delete",
    async (teamId) => {
      search = teamId ? new URLSearchParams({ teamId }).toString() : "";
      const query = teamId ? "?teamId=team%2Fone" : "";
      automation.capabilities = { canRead: true, canManage: true, canTrigger: true };
      await renderPage();
      expect(screen.getByRole("link", { name: "Back to automations" })).toHaveAttribute(
        "href",
        `/automations${query}`
      );
      expect(screen.getByRole("link", { name: "Edit" })).toHaveAttribute(
        "href",
        `/automations/auto-1/edit${query}`
      );
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
      fireEvent.click(screen.getByRole("button", { name: "Confirm Delete" }));
      await waitFor(() => expect(push).toHaveBeenCalledWith(`/automations${query}`));
    }
  );

  it("does not flash not-found while a deleted automation navigates away", async () => {
    automation.capabilities = { canRead: true, canManage: true, canTrigger: true };
    vi.mocked(browserApiFetch).mockImplementation(() => {
      detail.evicted = true;
      return new Promise<Response>(() => {});
    });
    const { rerender } = await renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm Delete" }));
    await waitFor(() => expect(browserApiFetch).toHaveBeenCalled());
    // The cache eviction re-renders the page before navigation completes.
    rerender(page());
    expect(screen.queryByText("Automation not found.")).not.toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Loading automation" })).toBeInTheDocument();
  });

  it("reports a failed delete without leaving its scope", async () => {
    automation.capabilities = { canRead: true, canManage: true, canTrigger: false };
    vi.mocked(browserApiFetch).mockResolvedValue(Response.json({}, { status: 403 }));
    await renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm Delete" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Failed to delete automation");
    expect(push).not.toHaveBeenCalled();
  });

  it("does not infer resource capabilities from global permissions", async () => {
    permissions = ["automations.manage.any", "automations.trigger.any"];
    await renderPage();
    await screen.findByRole("heading", { name: "Nightly review" });

    expect(screen.queryByRole("link", { name: /edit/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Trigger Now" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Pause" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
  });

  it("shows manage and trigger controls using response capabilities", async () => {
    automation.capabilities = { canRead: true, canManage: true, canTrigger: true };
    await renderPage();
    await screen.findByRole("heading", { name: "Nightly review" });

    expect(screen.getByRole("link", { name: /edit/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Trigger Now" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument();
  });

  it("links to a duplicate only when the viewer can create automations", async () => {
    await renderPage();
    await screen.findByRole("heading", { name: "Nightly review" });
    expect(screen.queryByRole("link", { name: /duplicate/i })).not.toBeInTheDocument();

    cleanup();
    canCreate = true;
    search = "teamId=team-1";
    await renderPage();
    await screen.findByRole("heading", { name: "Nightly review" });
    expect(screen.getByRole("link", { name: /duplicate/i })).toHaveAttribute(
      "href",
      "/automations/new?from=auto-1&teamId=team-1"
    );
  });

  describe("on an automation pinned to its owner's account", () => {
    const PINNED: ModelProviderSelections = {
      openai: { mode: "provider_account", accountId: "a".repeat(32) },
    };
    const REASON =
      "This automation runs on its owner's ChatGPT account, so only its owner can trigger it manually.";

    it("disables Trigger Now for anyone but the owner, with the reason", async () => {
      automation.capabilities = { canRead: true, canManage: true, canTrigger: true };
      automation.providerSelections = PINNED;
      await renderPage();
      await screen.findByRole("heading", { name: "Nightly review" });

      const trigger = screen.getByRole("button", { name: "Trigger Now" });
      expect(trigger).toBeDisabled();
      expect(trigger).toHaveAccessibleDescription(REASON);
      fireEvent.click(trigger);
      expect(browserApiFetch).not.toHaveBeenCalled();
    });

    it("keeps Trigger Now enabled for the owner", async () => {
      automation.capabilities = { canRead: true, canManage: true, canTrigger: true };
      automation.providerSelections = PINNED;
      automation.userId = CURRENT_USER_ID;
      await renderPage();
      await screen.findByRole("heading", { name: "Nightly review" });

      expect(screen.getByRole("button", { name: "Trigger Now" })).toBeEnabled();
      expect(screen.queryByText(REASON)).not.toBeInTheDocument();
    });

    it("disables Resume for anyone but the owner, with the reason, and keeps Delete", async () => {
      const resumeReason =
        "This automation runs on its owner's ChatGPT account, so only its owner can resume it.";
      automation.capabilities = { canRead: true, canManage: true, canTrigger: true };
      automation.providerSelections = PINNED;
      automation.enabled = false;
      await renderPage();
      await screen.findByRole("heading", { name: "Nightly review" });

      const resume = screen.getByRole("button", { name: "Resume" });
      expect(resume).toBeDisabled();
      expect(resume).toHaveAccessibleDescription(resumeReason);
      fireEvent.click(resume);
      expect(browserApiFetch).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Delete" })).toBeEnabled();
    });

    it("keeps Resume enabled for the owner", async () => {
      automation.capabilities = { canRead: true, canManage: true, canTrigger: true };
      automation.providerSelections = PINNED;
      automation.enabled = false;
      automation.userId = CURRENT_USER_ID;
      await renderPage();
      await screen.findByRole("heading", { name: "Nightly review" });

      expect(screen.getByRole("button", { name: "Resume" })).toBeEnabled();
    });

    it("keeps Trigger Now enabled for anyone on an unpinned automation", async () => {
      automation.capabilities = { canRead: true, canManage: true, canTrigger: true };
      automation.providerSelections = { openai: { mode: "api_key" } };
      await renderPage();
      await screen.findByRole("heading", { name: "Nightly review" });

      expect(screen.getByRole("button", { name: "Trigger Now" })).toBeEnabled();
    });
  });
});
