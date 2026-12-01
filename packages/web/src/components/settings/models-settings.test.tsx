// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as matchers from "@testing-library/jest-dom/matchers";
import { SWRConfig, useSWRConfig } from "swr";
import { toast } from "sonner";
import {
  MODEL_OPTIONS,
  applyModelPreferenceChanges,
  normalizeValidModels,
} from "@open-inspect/shared/models";
import { MODEL_PREFERENCES_KEY, useEnabledModels } from "@/hooks/use-enabled-models";
import { ModelsSettings } from "./models-settings";

expect.extend(matchers);

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function createSaveMock(initial: string[]) {
  let saved = normalizeValidModels(initial);
  let revision = 1;
  return vi.fn(async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as {
      changes: Parameters<typeof applyModelPreferenceChanges>[1];
    };
    saved = applyModelPreferenceChanges(saved, body.changes);
    revision += 1;
    return Response.json({ enabledModels: saved, revision });
  });
}

function CachedModels() {
  const { enabledModels } = useEnabledModels();
  return <span data-testid="cached-models">{JSON.stringify(enabledModels)}</span>;
}

function renderSettings(
  enabledModels = ["xai/grok-4.5"],
  children: ReactNode = <ModelsSettings />
) {
  return render(
    <SWRConfig
      value={{
        provider: () => new Map(),
        fallback: {
          [MODEL_PREFERENCES_KEY]: {
            enabledModels,
            revision: 1,
          },
        },
        revalidateIfStale: false,
      }}
    >
      {children}
      <CachedModels />
    </SWRConfig>
  );
}

function getModelSwitch(name: RegExp) {
  return screen.getByRole("switch", { name });
}

function getGroup(category: string) {
  return screen.getByRole("region", { name: new RegExp(`^${category} `) });
}

function getGroupToggle(category: string) {
  return within(getGroup(category)).getByRole("button", { name: new RegExp(`^${category} `) });
}

function shownSwitchNames() {
  return screen.getAllByRole("switch").map((toggle) => toggle.getAttribute("id"));
}

const anthropic = MODEL_OPTIONS.find((group) => group.category === "Anthropic")!;
const xai = MODEL_OPTIONS.find((group) => group.category === "xAI / SuperGrok")!;
const totalModels = MODEL_OPTIONS.reduce((total, group) => total + group.models.length, 0);

describe("ModelsSettings", () => {
  it("shows a skeleton while model preferences load", () => {
    render(
      <SWRConfig value={{ provider: () => new Map(), fetcher: () => new Promise(() => {}) }}>
        <ModelsSettings />
      </SWRConfig>
    );

    expect(screen.getByRole("status", { name: "Loading model preferences" })).toBeInTheDocument();
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
  });

  it("automatically saves toggles and updates other model selectors", async () => {
    const fetchMock = createSaveMock(["xai/grok-4.5"]);
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    renderSettings(["openai/gpt-5.2", "xai/grok-4.5"]);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
    await user.click(getGroupToggle("Anthropic"));
    await user.click(getModelSwitch(/Claude Haiku 4.5/));
    await waitFor(() => expect(screen.getByRole("status")).toBeEmptyDOMElement());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/model-preferences",
      expect.objectContaining({ method: "PATCH" })
    );
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({
      changes: [{ modelId: "anthropic/claude-haiku-4-5", enabled: true }],
    });
    expect(JSON.parse(screen.getByTestId("cached-models").textContent!)).toEqual([
      "xai/grok-4.5",
      "anthropic/claude-haiku-4-5",
    ]);
    await user.click(getModelSwitch(/Grok 4.5/));
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({
      changes: [{ modelId: "xai/grok-4.5", enabled: false }],
    });
  });

  it("automatically saves category actions", async () => {
    const fetchMock = createSaveMock(["xai/grok-4.5"]);
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    renderSettings();
    const enableAll = screen.getByRole("button", { name: "Enable all Anthropic models" });
    const disableAll = screen.getByRole("button", { name: "Disable all Anthropic models" });
    expect(disableAll).toBeDisabled();
    await user.click(enableAll);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({
      changes: anthropic.models.map((model) => ({ modelId: model.id, enabled: true })),
    });
    await waitFor(() => expect(enableAll).toBeDisabled());
    expect(getGroup("Anthropic")).toHaveTextContent(
      `${anthropic.models.length} of ${anthropic.models.length} enabled`
    );
    await user.click(disableAll);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({
      changes: anthropic.models.map((model) => ({ modelId: model.id, enabled: false })),
    });
    await waitFor(() => expect(disableAll).toBeDisabled());
    expect(enableAll).toBeEnabled();
  });

  it("does not save when disabling the last model or last category", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    const { unmount } = renderSettings(["openai/gpt-5.2", "xai/grok-4.5"]);
    expect(getModelSwitch(/Grok 4.5/)).toBeDisabled();
    await user.click(getModelSwitch(/Grok 4.5/));
    expect(getModelSwitch(/Grok 4.5/)).toBeChecked();
    expect(fetchMock).not.toHaveBeenCalled();
    unmount();
    renderSettings(anthropic.models.map((model) => model.id));
    const disableAll = screen.getByRole("button", { name: "Disable all Anthropic models" });
    expect(disableAll).toBeDisabled();
    expect(disableAll).toHaveAttribute("title", "At least one model must stay enabled");
    await user.click(disableAll);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getModelSwitch(/Claude Haiku 4.5/)).toBeChecked();
  });

  it.each(["server", "network"])(
    "restores the previous selection after a %s failure and allows retry",
    async (failure) => {
      const fetchMock = vi.fn();
      if (failure === "server") {
        fetchMock.mockResolvedValueOnce({
          ok: false,
          json: async () => ({ error: "Save denied" }),
        });
      } else {
        fetchMock.mockRejectedValueOnce(new Error("Network unavailable"));
      }
      const saveMock = createSaveMock(["xai/grok-4.5"]);
      fetchMock.mockImplementation(saveMock);
      vi.stubGlobal("fetch", fetchMock);
      const user = userEvent.setup();
      renderSettings();
      await user.click(getGroupToggle("Anthropic"));
      const toggle = getModelSwitch(/Claude Haiku 4.5/);
      await user.click(toggle);
      await waitFor(() => expect(screen.getByRole("status")).toBeEmptyDOMElement());
      expect(toggle).not.toBeChecked();
      expect(screen.getByTestId("cached-models")).toHaveTextContent('["xai/grok-4.5"]');
      expect(toast.error).toHaveBeenCalledWith(
        failure === "server" ? "Save denied" : "Network unavailable"
      );
      await user.click(toggle);
      await waitFor(() => expect(screen.getByRole("status")).toBeEmptyDOMElement());
      expect(toggle).toBeChecked();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    }
  );

  it("uses external cache updates for both the switches and the next save", async () => {
    let updateCache!: ReturnType<typeof useSWRConfig>["mutate"];
    function CacheAccess() {
      updateCache = useSWRConfig().mutate;
      return <ModelsSettings />;
    }
    const fetchMock = createSaveMock(["anthropic/claude-sonnet-4-6"]);
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    renderSettings(undefined, <CacheAccess />);
    await act(async () => {
      await updateCache(
        MODEL_PREFERENCES_KEY,
        {
          enabledModels: ["anthropic/claude-sonnet-4-6"],
          revision: 2,
        },
        { revalidate: false }
      );
    });
    expect(getModelSwitch(/Grok 4.5/)).not.toBeChecked();
    await user.click(getGroupToggle("Anthropic"));
    expect(getModelSwitch(/Claude Sonnet 4.6/)).toBeChecked();
    await user.click(getModelSwitch(/Claude Haiku 4.5/));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({
      changes: [{ modelId: "anthropic/claude-haiku-4-5", enabled: true }],
    });
  });

  it("does not offer writable defaults after an initial read failure", async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error("Unavailable"));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(
      <SWRConfig value={{ provider: () => new Map(), fetcher, shouldRetryOnError: false }}>
        <ModelsSettings />
      </SWRConfig>
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("Unable to load model preferences");
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("summarizes enabled models overall and per group", () => {
    renderSettings(["xai/grok-4.5", "anthropic/claude-haiku-4-5"]);
    expect(screen.getByText(`2 of ${totalModels} models enabled`)).toBeInTheDocument();
    expect(getGroup("Anthropic")).toHaveTextContent(`1 of ${anthropic.models.length} enabled`);
    expect(getGroup("xAI / SuperGrok")).toHaveTextContent(`1 of ${xai.models.length} enabled`);
    expect(getGroup("DeepSeek")).toHaveTextContent("0 of 2 enabled");
    expect(screen.getByRole("radio", { name: "Enabled (2)" })).toBeInTheDocument();
    expect(
      screen.getByRole("radio", { name: `Disabled (${totalModels - 2})` })
    ).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: /Grok 4.5/ })).toHaveAccessibleDescription(
      "xai/grok-4.5"
    );
  });

  it("opens groups with enabled models and collapses the rest", async () => {
    const user = userEvent.setup();
    renderSettings();
    expect(getGroupToggle("xAI / SuperGrok")).toHaveAttribute("aria-expanded", "true");
    expect(getGroupToggle("Anthropic")).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("switch", { name: /Claude Haiku 4.5/ })).not.toBeInTheDocument();
    expect(shownSwitchNames()).toHaveLength(xai.models.length);

    await user.click(getGroupToggle("Anthropic"));
    expect(getGroupToggle("Anthropic")).toHaveAttribute("aria-expanded", "true");
    expect(getModelSwitch(/Claude Haiku 4.5/)).not.toBeChecked();
    await user.click(getGroupToggle("xAI / SuperGrok"));
    expect(screen.queryByRole("switch", { name: /Grok 4.5/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Expand all" }));
    expect(shownSwitchNames()).toHaveLength(totalModels);
    await user.click(screen.getByRole("button", { name: "Collapse all" }));
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
  });

  it("searches names, ids, descriptions and groups case-insensitively", async () => {
    const user = userEvent.setup();
    renderSettings();
    const search = screen.getByRole("searchbox", { name: "Search models" });

    await user.type(search, "HAIKU 4.5");
    expect(shownSwitchNames()).toEqual(["model-toggle-anthropic/claude-haiku-4-5"]);
    expect(screen.getByText(/1 shown/)).toBeInTheDocument();

    await user.clear(search);
    await user.type(search, "anthropic/claude-opus-5-5");
    expect(shownSwitchNames()).toEqual(["model-toggle-anthropic/claude-opus-5-5"]);

    await user.clear(search);
    await user.type(search, "fast and efficient");
    expect(shownSwitchNames()).toEqual(["model-toggle-anthropic/claude-haiku-4-5"]);

    await user.clear(search);
    await user.type(search, "deepseek most");
    expect(shownSwitchNames()).toEqual(["model-toggle-deepseek/deepseek-v4-pro"]);

    await user.clear(search);
    await user.type(search, "z.ai coding plan");
    expect(getGroupToggle("Z.AI Coding Plan")).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByRole("region", { name: /^xAI / })).not.toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(search).toHaveValue("");
    expect(shownSwitchNames()).toHaveLength(xai.models.length);
  });

  it("collapses a group within a search without losing it when the search changes", async () => {
    const user = userEvent.setup();
    renderSettings();
    const search = screen.getByRole("searchbox", { name: "Search models" });
    await user.type(search, "glm");
    await user.click(getGroupToggle("Z.AI Coding Plan"));
    expect(getGroupToggle("Z.AI Coding Plan")).toHaveAttribute("aria-expanded", "false");
    await user.type(search, " 5.3");
    expect(getGroupToggle("Z.AI Coding Plan")).toHaveAttribute("aria-expanded", "true");
  });

  it("shows an empty state that clears the filters", async () => {
    const user = userEvent.setup();
    renderSettings();
    await user.click(screen.getByRole("radio", { name: /^Enabled/ }));
    await user.type(screen.getByRole("searchbox", { name: "Search models" }), "no-such-model");
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    expect(screen.getByText("No enabled models match “no-such-model”")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getByRole("searchbox", { name: "Search models" })).toHaveValue("");
    expect(screen.getByRole("radio", { name: "All" })).toBeChecked();
    expect(shownSwitchNames()).toHaveLength(xai.models.length);
  });

  it("filters by enabled state and keeps rows changed under the filter in view", async () => {
    const fetchMock = createSaveMock(["xai/grok-4.5", "anthropic/claude-haiku-4-5"]);
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    renderSettings(["xai/grok-4.5", "anthropic/claude-haiku-4-5"]);

    await user.click(screen.getByRole("radio", { name: /^Enabled/ }));
    expect(shownSwitchNames()).toEqual([
      "model-toggle-anthropic/claude-haiku-4-5",
      "model-toggle-xai/grok-4.5",
    ]);
    await user.click(getModelSwitch(/Claude Haiku 4.5/));
    await waitFor(() => expect(screen.getByRole("status")).toBeEmptyDOMElement());
    expect(getModelSwitch(/Claude Haiku 4.5/)).not.toBeChecked();
    expect(screen.getByRole("radio", { name: "Enabled (1)" })).toBeInTheDocument();

    await user.click(screen.getByRole("radio", { name: /^Disabled/ }));
    expect(screen.queryByRole("switch", { name: /Grok 4.5/ })).not.toBeInTheDocument();
    expect(shownSwitchNames()).toHaveLength(totalModels - 1);
    expect(getModelSwitch(/Claude Haiku 4.5/)).not.toBeChecked();
  });

  it("selecting a model id does not toggle the model", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    renderSettings(["xai/grok-4.5", "xai/grok-build-0.1"]);
    await user.click(screen.getByText("xai/grok-build-0.1"));
    expect(getModelSwitch(/Grok Build 0.1/)).toBeChecked();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
