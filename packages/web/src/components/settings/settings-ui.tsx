import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * Shared building blocks for settings panels: a page header, bordered cards whose header row holds
 * the title and its actions, a grid of read-only facts, and a usage figure.
 */

export function SettingsPageHeader({
  title,
  description,
  actions,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="mb-8 flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
      <div className="min-w-0 flex-1">
        <h2 className="text-xl font-semibold tracking-tight text-foreground">{title}</h2>
        {description && (
          <p className="mt-1.5 max-w-2xl text-sm leading-6 text-muted-foreground">{description}</p>
        )}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

/**
 * A bordered card. The header row puts the title on the left and the card's actions on the right:
 * at most one `solid` button, the rest `outline` or `ghost`.
 */
export function SettingsCard({
  title,
  description,
  actions,
  children,
  className,
  bodyClassName,
  headingLevel = "h3",
  ...props
}: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
  bodyClassName?: string;
  headingLevel?: "h3" | "h4";
} & Omit<React.HTMLAttributes<HTMLElement>, "title">) {
  const Heading = headingLevel;
  const hasHeader = title !== undefined || actions !== undefined;
  return (
    <section
      className={cn("mb-6 rounded-lg border border-border bg-card text-card-foreground", className)}
      {...props}
    >
      {hasHeader && (
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-5 pt-5">
          <div className="min-w-0 flex-1">
            {title !== undefined && (
              <Heading className="text-sm font-semibold text-foreground">{title}</Heading>
            )}
            {description && (
              <p className="mt-1 text-sm leading-6 text-muted-foreground">{description}</p>
            )}
          </div>
          {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
        </div>
      )}
      {children !== undefined && children !== null && children !== false && (
        <div className={cn("px-5 pb-5", hasHeader ? "pt-4" : "pt-5", bodyClassName)}>
          {children}
        </div>
      )}
    </section>
  );
}

export interface SettingsField {
  label: string;
  value: ReactNode;
}

/** Read-only facts: small uppercase muted labels above plain values. */
export function SettingsFieldGrid({
  fields,
  className,
}: {
  fields: readonly SettingsField[];
  className?: string;
}) {
  return (
    <dl className={cn("grid grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2 lg:grid-cols-3", className)}>
      {fields.map((field) => (
        <div key={field.label} className="min-w-0">
          <dt className="text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground">
            {field.label}
          </dt>
          <dd className="mt-1 truncate text-sm text-foreground">{field.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A usage figure: a large number with a muted unit, and a slim bar when there is a limit. */
export function SettingsUsage({
  value,
  unit,
  limit,
  label,
}: {
  value: number;
  unit: string;
  limit?: number;
  label: string;
}) {
  const ratio = limit ? Math.min(1, Math.max(0, value / limit)) : null;
  return (
    <div>
      <p className="flex items-baseline gap-2">
        <span className="text-3xl font-semibold tabular-nums tracking-tight text-foreground">
          {value.toLocaleString()}
        </span>
        <span className="text-sm text-muted-foreground">
          {limit ? `of ${limit.toLocaleString()} ${unit}` : unit}
        </span>
      </p>
      {ratio !== null && (
        <div
          role="progressbar"
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={limit}
          aria-valuenow={value}
          className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-muted"
        >
          <div className="h-full rounded-full bg-foreground" style={{ width: `${ratio * 100}%` }} />
        </div>
      )}
    </div>
  );
}
