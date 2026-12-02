/**
 * Settings opens as a modal over the app, driven by the `/settings` URL. Closing it must return to
 * the page it was opened from, which may sit several history entries back: switching sections
 * replaces the current entry, but opening an integration or team detail pushes one.
 *
 * Each settings history entry records how many settings entries precede it since the modal opened
 * (its depth) in the entry's own history state, so Back, Forward and reloads keep the count right.
 */

/** History-state key holding a settings entry's depth. App-owned, so it survives URL writes. */
export const SETTINGS_DEPTH_STATE_KEY = "openInspectSettingsDepth";

// Next.js owns these keys. A history write that carries them bypasses Next's URL sync.
const NEXT_HISTORY_KEYS = ["__NA", "_N", "__PRIVATE_NEXTJS_INTERNALS_TREE"];

export interface SettingsHistory {
  /** The last non-settings URL seen in this document, or null before any. */
  lastAppHref: string | null;
  /** Whether the current URL is a settings URL. */
  inSettings: boolean;
  /** The app URL settings was opened from; null when settings was the first page loaded. */
  returnHref: string | null;
  /** Settings entries pushed since the modal opened, or null when it cannot be known. */
  depth: number | null;
}

export const INITIAL_SETTINGS_HISTORY: SettingsHistory = {
  lastAppHref: null,
  inSettings: false,
  returnHref: null,
  depth: null,
};

export interface SettingsLocation {
  pathname: string;
  href: string;
  /** The depth stored in the entry's history state, when it has one. */
  entryDepth: number | null;
  /** The location was reached by Back/Forward rather than a push or replace. */
  traversal: boolean;
  /** The location replaced the previous settings entry instead of pushing a new one. */
  replaced: boolean;
}

export type SettingsCloseAction =
  { type: "back"; steps: number } | { type: "navigate"; href: string };

export function isSettingsPathname(pathname: string): boolean {
  return pathname === "/settings" || pathname.startsWith("/settings/");
}

/**
 * Advances the history record for a committed location. `writeDepth` is set when the entry has no
 * stored depth yet and should be given one.
 */
export function advanceSettingsHistory(
  previous: SettingsHistory,
  location: SettingsLocation
): { history: SettingsHistory; writeDepth: number | null } {
  if (!isSettingsPathname(location.pathname)) {
    return {
      history: { lastAppHref: location.href, inSettings: false, returnHref: null, depth: null },
      writeDepth: null,
    };
  }

  const returnHref = previous.inSettings ? previous.returnHref : previous.lastAppHref;
  const base = { lastAppHref: previous.lastAppHref, inSettings: true, returnHref };

  if (location.entryDepth !== null) {
    return { history: { ...base, depth: location.entryDepth }, writeDepth: null };
  }
  if (location.traversal) {
    // A traversal onto an entry without a recorded depth: the distance back is unknown.
    return { history: { ...base, depth: null }, writeDepth: null };
  }
  if (!previous.inSettings) {
    return { history: { ...base, depth: 0 }, writeDepth: 0 };
  }
  if (previous.depth === null) {
    return { history: { ...base, depth: null }, writeDepth: null };
  }
  const depth = location.replaced ? previous.depth : previous.depth + 1;
  return { history: { ...base, depth }, writeDepth: depth };
}

/** How closing settings returns to the app. */
export function getSettingsCloseAction(history: SettingsHistory): SettingsCloseAction {
  if (history.returnHref === null) return { type: "navigate", href: "/" };
  if (history.depth === null) return { type: "navigate", href: history.returnHref };
  return { type: "back", steps: history.depth + 1 };
}

/** Reads the settings depth stored in a history state object. */
export function readSettingsDepth(state: unknown): number | null {
  if (!state || typeof state !== "object") return null;
  const depth = (state as Record<string, unknown>)[SETTINGS_DEPTH_STATE_KEY];
  return typeof depth === "number" && Number.isInteger(depth) && depth >= 0 ? depth : null;
}

/** The current entry's app-owned state, without Next's keys, so Next syncs a URL write. */
export function appHistoryState(): Record<string, unknown> {
  const state: unknown = window.history.state;
  if (!state || typeof state !== "object") return {};
  return Object.fromEntries(
    Object.entries(state).filter(([key]) => !NEXT_HISTORY_KEYS.includes(key))
  );
}

// Module state: one document has one history stack.
let history: SettingsHistory = INITIAL_SETTINGS_HISTORY;
let traversalPending = false;
let replacePending = false;

/** Notes a Back/Forward traversal; the next observed location consumes it. */
export function noteSettingsTraversal() {
  traversalPending = true;
}

/** Notes that the next settings navigation replaces the current entry. */
export function noteSettingsReplace() {
  replacePending = true;
}

/** Records a committed location and stamps new settings entries with their depth. */
export function observeSettingsLocation(pathname: string, href: string) {
  const result = advanceSettingsHistory(history, {
    pathname,
    href,
    entryDepth: readSettingsDepth(window.history.state),
    traversal: traversalPending,
    replaced: replacePending,
  });
  traversalPending = false;
  replacePending = false;
  history = result.history;
  if (result.writeDepth !== null) {
    // Keep Next's keys so this same-URL write stays invisible to the router.
    window.history.replaceState(
      { ...(window.history.state ?? {}), [SETTINGS_DEPTH_STATE_KEY]: result.writeDepth },
      ""
    );
  }
}

export function getSettingsHistory(): SettingsHistory {
  return history;
}

/**
 * Changes the settings URL in place (for example to switch sections) without a server round trip
 * or a new history entry. Only for URLs on the current pathname: Next keeps the rendered route.
 */
export function replaceSettingsSearch(href: string) {
  window.history.replaceState(appHistoryState(), "", href);
}

export function resetSettingsHistoryForTests() {
  history = INITIAL_SETTINGS_HISTORY;
  traversalPending = false;
  replacePending = false;
}
