"use client";

import { useMemo, useState } from "react";
import { toast } from "sonner";
import {
  MODEL_OPTIONS,
  type ModelCategory,
  type ModelDisplayInfo,
  type ModelPreferenceChange,
} from "@open-inspect/shared/models";
import { useEnabledModels } from "@/hooks/use-enabled-models";
import { Button } from "@/components/ui/button";
import { ChevronDownIcon, SearchIcon } from "@/components/ui/icons";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { SettingsCard, SettingsPageHeader, SettingsUsage } from "./settings-ui";

type StatusFilter = "all" | "enabled" | "disabled";

const LAST_MODEL_HINT = "At least one model must stay enabled";
const TOTAL_MODELS = MODEL_OPTIONS.reduce((total, group) => total + group.models.length, 0);
const EMPTY: ReadonlySet<string> = new Set();

/** Lower-cased text a search term may match: name, id, description and provider group. */
const SEARCH_TEXT = new Map(
  MODEL_OPTIONS.flatMap((group) =>
    group.models.map((model) => [
      model.id,
      `${model.name} ${model.id} ${model.description} ${group.category}`.toLowerCase(),
    ])
  )
);

function searchTerms(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

function pluralModels(count: number): string {
  return `${count} ${count === 1 ? "model" : "models"}`;
}

export function ModelsSettings() {
  const { enabledModels, loading, error, saving, updateModels } = useEnabledModels();

  if (loading) {
    return <ModelsSettingsSkeleton />;
  }

  if (error) {
    return (
      <p role="alert" className="text-sm text-destructive">
        Unable to load model preferences. Please reload to try again.
      </p>
    );
  }

  return <ModelCatalog enabledModels={enabledModels} saving={saving} updateModels={updateModels} />;
}

/** Mounted once preferences have loaded, so the initial expanded groups reflect what is enabled. */
function ModelCatalog({
  enabledModels: storedEnabledModels,
  saving,
  updateModels,
}: {
  enabledModels: readonly string[];
  saving: boolean;
  updateModels: (changes: readonly ModelPreferenceChange[]) => Promise<void>;
}) {
  const enabledModels = useMemo(() => new Set(storedEnabledModels), [storedEnabledModels]);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<StatusFilter>("all");

  const terms = searchTerms(query);
  // Whitespace-only edits keep the same key, so they do not reset collapsed groups.
  const filterKey = terms.length > 0 || status !== "all" ? `${status}:${terms.join(" ")}` : null;

  // Browsing without a filter opens the groups that had enabled models when the page loaded.
  const [browseOpen, setBrowseOpen] = useState<ReadonlySet<string>>(
    () =>
      new Set(
        MODEL_OPTIONS.filter((group) => group.models.some((m) => enabledModels.has(m.id))).map(
          (group) => group.category
        )
      )
  );
  // While a filter is active every matching group is open, except those collapsed under that filter.
  const [filterCollapsed, setFilterCollapsed] = useState<{
    key: string;
    groups: ReadonlySet<string>;
  }>({ key: "", groups: EMPTY });
  const collapsedWhileFiltering =
    filterKey !== null && filterCollapsed.key === filterKey ? filterCollapsed.groups : EMPTY;

  // Rows changed under a status filter stay listed until the filter changes, so a toggle does not
  // make the row it was applied to disappear.
  const [changedWhileFiltering, setChangedWhileFiltering] = useState<{
    key: string;
    ids: ReadonlySet<string>;
  }>({ key: "", ids: EMPTY });
  const keptRows =
    filterKey !== null && changedWhileFiltering.key === filterKey
      ? changedWhileFiltering.ids
      : EMPTY;
  const keepRows = (models: readonly ModelDisplayInfo[]) => {
    if (status === "all" || filterKey === null) return;
    setChangedWhileFiltering({
      key: filterKey,
      ids: new Set([...keptRows, ...models.map((model) => model.id)]),
    });
  };

  const isOpen = (category: string) =>
    filterKey === null ? browseOpen.has(category) : !collapsedWhileFiltering.has(category);

  const setGroupsOpen = (categories: readonly string[], open: boolean) => {
    if (filterKey === null) {
      const next = new Set(browseOpen);
      for (const category of categories) {
        if (open) next.add(category);
        else next.delete(category);
      }
      setBrowseOpen(next);
    } else {
      const next = new Set(collapsedWhileFiltering);
      for (const category of categories) {
        if (open) next.delete(category);
        else next.add(category);
      }
      setFilterCollapsed({ key: filterKey, groups: next });
    }
  };

  const visibleGroups = MODEL_OPTIONS.map((group) => ({
    group,
    models: group.models.filter((model) => {
      const enabled = enabledModels.has(model.id);
      if (status === "enabled" && !enabled && !keptRows.has(model.id)) return false;
      if (status === "disabled" && enabled && !keptRows.has(model.id)) return false;
      const text = SEARCH_TEXT.get(model.id) ?? "";
      return terms.every((term) => text.includes(term));
    }),
  })).filter(({ models }) => models.length > 0);

  const shownCount = visibleGroups.reduce((total, { models }) => total + models.length, 0);
  const allVisibleOpen = visibleGroups.every(({ group }) => isOpen(group.category));

  const savePreferences = async (changes: readonly ModelPreferenceChange[]) => {
    try {
      await updateModels(changes);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to save preferences");
    }
  };

  const toggleModel = (model: ModelDisplayInfo) => {
    const enabled = !enabledModels.has(model.id);
    if (!enabled && enabledModels.size <= 1) return;
    keepRows([model]);
    void savePreferences([{ modelId: model.id, enabled }]);
  };

  const setGroupEnabled = (
    group: ModelCategory,
    shownModels: readonly ModelDisplayInfo[],
    enable: boolean
  ) => {
    const next = new Set(enabledModels);
    for (const model of group.models) {
      if (enable) next.add(model.id);
      else next.delete(model.id);
    }
    if (next.size === 0) return;
    keepRows(shownModels);
    void savePreferences(
      group.models.map((model) => ({ modelId: model.id, enabled: next.has(model.id) }))
    );
  };

  const clearFilters = () => {
    setQuery("");
    setStatus("all");
  };

  const statusOptions = [
    { value: "all", label: "All" },
    { value: "enabled", label: `Enabled (${enabledModels.size})` },
    { value: "disabled", label: `Disabled (${TOTAL_MODELS - enabledModels.size})` },
  ] as const;

  return (
    <div>
      <SettingsPageHeader
        title="Enabled Models"
        description="Choose which models appear in the model selector across the web UI and Slack bot. Changes are saved automatically."
      />

      <SettingsCard title="In the model selector">
        <SettingsUsage
          value={enabledModels.size}
          limit={TOTAL_MODELS}
          unit="models enabled"
          label="Models enabled"
        />
      </SettingsCard>

      <div className="mb-2 space-y-2 pt-4 pb-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-48 flex-1">
            <SearchIcon
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              type="search"
              aria-label="Search models"
              placeholder="Search by name, id, description or provider"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && query) {
                  event.preventDefault();
                  setQuery("");
                }
              }}
              className="pl-9"
            />
          </div>
          <SegmentedControl
            label="Show models"
            value={status}
            options={statusOptions}
            onValueChange={setStatus}
          />
        </div>
        <div className="flex min-h-6 items-center justify-between gap-3 text-xs text-muted-foreground">
          <p aria-live="polite" className="tabular-nums">
            {enabledModels.size} of {pluralModels(TOTAL_MODELS)} enabled
            {filterKey !== null && <> · {shownCount} shown</>}
          </p>
          <div className="flex items-center gap-3">
            <p role="status">{saving ? "Saving..." : ""}</p>
            {visibleGroups.length > 0 && (
              <Button
                type="button"
                variant="subtle"
                size="xs"
                onClick={() =>
                  setGroupsOpen(
                    visibleGroups.map(({ group }) => group.category),
                    !allVisibleOpen
                  )
                }
              >
                {allVisibleOpen ? "Collapse all" : "Expand all"}
              </Button>
            )}
          </div>
        </div>
      </div>

      {visibleGroups.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border px-4 py-10 text-center">
          <p className="text-sm font-medium text-foreground">
            {terms.length > 0
              ? `No ${status === "all" ? "" : `${status} `}models match “${query.trim()}”`
              : "Every model is enabled"}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            Search matches model names, ids, descriptions and providers.
          </p>
          <Button type="button" variant="outline" size="sm" className="mt-4" onClick={clearFilters}>
            Clear filters
          </Button>
        </div>
      ) : (
        <div className="space-y-3">
          {visibleGroups.map(({ group, models }) => (
            <ModelGroup
              key={group.category}
              group={group}
              models={models}
              open={isOpen(group.category)}
              enabledModels={enabledModels}
              onOpenChange={(open) => setGroupsOpen([group.category], open)}
              onToggleModel={toggleModel}
              onSetGroupEnabled={(enable) => setGroupEnabled(group, models, enable)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function ModelGroup({
  group,
  models,
  open,
  enabledModels,
  onOpenChange,
  onToggleModel,
  onSetGroupEnabled,
}: {
  group: ModelCategory;
  /** The group's models that match the active filter. */
  models: readonly ModelDisplayInfo[];
  open: boolean;
  enabledModels: ReadonlySet<string>;
  onOpenChange: (open: boolean) => void;
  onToggleModel: (model: ModelDisplayInfo) => void;
  onSetGroupEnabled: (enable: boolean) => void;
}) {
  const slug = group.category.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const listId = `model-group-${slug}`;
  const enabledCount = group.models.filter((model) => enabledModels.has(model.id)).length;
  const wouldDisableEverything = enabledCount > 0 && enabledCount === enabledModels.size;

  return (
    <section aria-labelledby={`${listId}-heading`} className="rounded-lg border border-border">
      <div className="flex items-center gap-1 py-1 pr-2 pl-1">
        <h3 id={`${listId}-heading`} className="min-w-0 flex-1">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={listId}
            onClick={() => onOpenChange(!open)}
            className="flex w-full min-w-0 items-center gap-2 rounded-sm px-2 py-1.5 text-left transition hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronDownIcon
              className={cn(
                "h-4 w-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
                !open && "-rotate-90"
              )}
            />
            <span className="truncate text-sm font-medium text-foreground">{group.category}</span>
            {/* Flex layout drops this space visually; it separates name and count when read. */}{" "}
            <span
              className={cn(
                "shrink-0 text-xs tabular-nums",
                enabledCount > 0 ? "text-accent" : "text-muted-foreground"
              )}
            >
              <span className="sm:hidden">
                {enabledCount}/{group.models.length}
              </span>
              <span className="hidden sm:inline">
                {enabledCount} of {group.models.length} enabled
              </span>
            </span>
          </button>
        </h3>
        <Button
          type="button"
          variant="subtle"
          size="xs"
          aria-label={`Enable all ${group.category} models`}
          disabled={enabledCount === group.models.length}
          onClick={() => onSetGroupEnabled(true)}
          className="text-accent hover:text-accent/80"
        >
          Enable all
        </Button>
        <Button
          type="button"
          variant="subtle"
          size="xs"
          aria-label={`Disable all ${group.category} models`}
          title={wouldDisableEverything ? LAST_MODEL_HINT : undefined}
          disabled={enabledCount === 0 || wouldDisableEverything}
          onClick={() => onSetGroupEnabled(false)}
        >
          Disable all
        </Button>
      </div>
      {open && (
        <ul id={listId} className="divide-y divide-border-muted border-t border-border">
          {models.map((model) => (
            <ModelRow
              key={model.id}
              model={model}
              enabled={enabledModels.has(model.id)}
              locked={enabledModels.size <= 1 && enabledModels.has(model.id)}
              onToggle={() => onToggleModel(model)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function ModelRow({
  model,
  enabled,
  locked,
  onToggle,
}: {
  model: ModelDisplayInfo;
  enabled: boolean;
  /** The only enabled model, which cannot be turned off. */
  locked: boolean;
  onToggle: () => void;
}) {
  const switchId = `model-toggle-${model.id}`;
  const idTextId = `model-id-${model.id}`;

  return (
    <li className="flex items-center gap-3 px-3 py-1.5 transition hover:bg-muted/50">
      <div className="min-w-0 flex-1 sm:flex sm:items-baseline sm:gap-3">
        <label
          htmlFor={switchId}
          title={model.description}
          className="flex min-w-0 flex-1 cursor-pointer items-baseline gap-2"
        >
          <span
            className={cn(
              "shrink-0 text-sm",
              enabled ? "font-medium text-foreground" : "text-muted-foreground"
            )}
          >
            {model.name}
          </span>{" "}
          <span className="truncate text-xs text-muted-foreground">{model.description}</span>
        </label>
        {/* Outside the label so selecting the id to copy it does not toggle the model. */}
        <code
          id={idTextId}
          className="block truncate font-mono text-xs text-muted-foreground select-all sm:max-w-[55%] sm:shrink-0"
        >
          {model.id}
        </code>
      </div>
      <Switch
        id={switchId}
        checked={enabled}
        disabled={locked}
        title={locked ? LAST_MODEL_HINT : undefined}
        aria-describedby={idTextId}
        onCheckedChange={onToggle}
      />
    </li>
  );
}

/** Mirrors the loaded toolbar and group headers; rows depend on which groups load expanded. */
function ModelsSettingsSkeleton() {
  return (
    <div
      role="status"
      aria-label="Loading model preferences"
      className="animate-pulse motion-reduce:animate-none"
    >
      <div className="h-5 w-40 bg-muted rounded mt-1 mb-2" />
      <div className="py-0.5">
        <div className="h-4 w-11/12 bg-muted rounded" />
      </div>
      <div className="flex gap-2 pt-4 pb-2">
        <div className="h-9 flex-1 bg-muted rounded-sm" />
        <div className="h-8 w-64 bg-muted rounded-md" />
      </div>
      <div className="mb-2 h-6 w-40 py-1">
        <div className="h-3 w-full bg-muted rounded" />
      </div>
      <div className="space-y-3">
        {MODEL_OPTIONS.map((group) => (
          <div
            key={group.category}
            className="flex items-center gap-3 rounded-lg border border-border px-3 py-3"
          >
            <div className="h-4 w-4 bg-muted rounded" />
            <div className="h-4 w-48 bg-muted rounded" />
            <div className="ml-auto h-4 w-32 bg-muted rounded" />
          </div>
        ))}
      </div>
    </div>
  );
}
