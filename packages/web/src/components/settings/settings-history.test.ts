// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  advanceSettingsHistory,
  getSettingsCloseAction,
  getSettingsHistory,
  INITIAL_SETTINGS_HISTORY,
  noteSettingsReplace,
  noteSettingsTraversal,
  observeSettingsLocation,
  readSettingsDepth,
  replaceSettingsSearch,
  resetSettingsHistoryForTests,
  SETTINGS_DEPTH_STATE_KEY,
  type SettingsHistory,
  type SettingsLocation,
} from "./settings-history";

function at(href: string, overrides: Partial<SettingsLocation> = {}): SettingsLocation {
  return {
    pathname: new URL(href, "http://app.test").pathname,
    href,
    entryDepth: null,
    traversal: false,
    replaced: false,
    ...overrides,
  };
}

function walk(...locations: SettingsLocation[]): SettingsHistory {
  return locations.reduce(
    (history, location) => advanceSettingsHistory(history, location).history,
    INITIAL_SETTINGS_HISTORY
  );
}

describe("advanceSettingsHistory", () => {
  it("returns a fresh deep link to the app root", () => {
    const history = walk(at("/settings?tab=mcp-connections"));
    expect(history).toMatchObject({ inSettings: true, returnHref: null, depth: 0 });
    expect(getSettingsCloseAction(history)).toEqual({ type: "navigate", href: "/" });
  });

  it("returns to the page settings was opened from, one entry back", () => {
    const history = walk(at("/session/abc"), at("/settings?tab=models"));
    expect(getSettingsCloseAction(history)).toEqual({ type: "back", steps: 1 });
    expect(history.returnHref).toBe("/session/abc");
  });

  it("counts pushed settings entries but not replaced ones", () => {
    const pushed = walk(
      at("/automations"),
      at("/settings?tab=integrations"),
      at("/settings/integrations/github")
    );
    expect(getSettingsCloseAction(pushed)).toEqual({ type: "back", steps: 2 });

    const replaced = walk(
      at("/automations"),
      at("/settings/teams/t1"),
      at("/settings?tab=appearance", { replaced: true })
    );
    expect(getSettingsCloseAction(replaced)).toEqual({ type: "back", steps: 1 });
  });

  it("trusts the depth stored on a traversed entry", () => {
    const history = walk(
      at("/"),
      at("/settings?tab=integrations"),
      at("/settings/integrations/github"),
      at("/settings?tab=integrations", { entryDepth: 0, traversal: true })
    );
    expect(getSettingsCloseAction(history)).toEqual({ type: "back", steps: 1 });
  });

  it("falls back to navigating to the opener when the distance is unknown", () => {
    const history = walk(at("/sessions"), at("/settings?tab=models", { traversal: true }));
    expect(history.depth).toBeNull();
    expect(getSettingsCloseAction(history)).toEqual({ type: "navigate", href: "/sessions" });
  });

  it("forgets settings once the app is shown again", () => {
    const history = walk(at("/"), at("/settings?tab=models"), at("/session/xyz"));
    expect(history).toMatchObject({ inSettings: false, lastAppHref: "/session/xyz", depth: null });
  });

  it("only asks to stamp entries without a stored depth", () => {
    expect(advanceSettingsHistory(INITIAL_SETTINGS_HISTORY, at("/settings")).writeDepth).toBe(0);
    expect(
      advanceSettingsHistory(INITIAL_SETTINGS_HISTORY, at("/settings", { entryDepth: 3 }))
        .writeDepth
    ).toBeNull();
  });
});

describe("browser history integration", () => {
  beforeEach(() => {
    resetSettingsHistoryForTests();
    window.history.replaceState(null, "", "/");
  });
  afterEach(() => resetSettingsHistoryForTests());

  it("stamps the opening entry and keeps the stamp across an in-place section switch", () => {
    observeSettingsLocation("/session/abc", "/session/abc");
    window.history.pushState({ __NA: true, tree: "settings" }, "", "/settings?tab=secrets");
    observeSettingsLocation("/settings", "/settings?tab=secrets");

    expect(window.history.state).toEqual({
      __NA: true,
      tree: "settings",
      [SETTINGS_DEPTH_STATE_KEY]: 0,
    });

    replaceSettingsSearch("/settings?tab=models");
    expect(window.location.search).toBe("?tab=models");
    // Next's keys are left out so Next syncs the URL; the app's stamp stays.
    expect(window.history.state).toEqual({ tree: "settings", [SETTINGS_DEPTH_STATE_KEY]: 0 });
    observeSettingsLocation("/settings", "/settings?tab=models");
    expect(getSettingsCloseAction(getSettingsHistory())).toEqual({ type: "back", steps: 1 });
  });

  it("treats a noted replace as the same entry and a noted traversal as unknown", () => {
    observeSettingsLocation("/", "/");
    observeSettingsLocation("/settings", "/settings?tab=teams");
    window.history.pushState({ __NA: true }, "", "/settings/teams/t1");
    observeSettingsLocation("/settings/teams/t1", "/settings/teams/t1");
    expect(readSettingsDepth(window.history.state)).toBe(1);

    window.history.replaceState({ __NA: true }, "", "/settings?tab=appearance");
    noteSettingsReplace();
    observeSettingsLocation("/settings", "/settings?tab=appearance");
    expect(getSettingsHistory().depth).toBe(1);

    window.history.replaceState({ __NA: true }, "", "/settings?tab=models");
    noteSettingsTraversal();
    observeSettingsLocation("/settings", "/settings?tab=models");
    expect(getSettingsHistory().depth).toBeNull();
  });

  it("ignores malformed stored depths", () => {
    expect(readSettingsDepth({ [SETTINGS_DEPTH_STATE_KEY]: -1 })).toBeNull();
    expect(readSettingsDepth({ [SETTINGS_DEPTH_STATE_KEY]: "2" })).toBeNull();
    expect(readSettingsDepth(null)).toBeNull();
  });
});
