import {
  SIDEBAR_SESSION_STATE_LABELS,
  type SidebarSessionState,
} from "@/lib/sidebar-session-groups";

const GLYPH_CLASS = "h-3 w-3";

/** 12px status mark for a single-line sidebar row; the label is read out, not shown. */
export function SessionStatusGlyph({ state }: { state: SidebarSessionState }) {
  const label = SIDEBAR_SESSION_STATE_LABELS[state];
  return (
    <span
      className="flex h-4 w-4 shrink-0 items-center justify-center"
      title={label}
      data-session-state={state}
    >
      <Glyph state={state} />
      <span className="sr-only">{label} </span>
    </span>
  );
}

function Glyph({ state }: { state: SidebarSessionState }) {
  switch (state) {
    case "running":
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 12 12"
          className={`${GLYPH_CLASS} text-info animate-spin [animation-duration:1.6s] motion-reduce:animate-none`}
          fill="none"
        >
          <circle
            cx="6"
            cy="6"
            r="4.5"
            stroke="currentColor"
            strokeOpacity="0.3"
            strokeWidth="1.5"
          />
          <path
            d="M6 1.5a4.5 4.5 0 0 1 4.5 4.5"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      );
    case "unread":
      return (
        <svg aria-hidden="true" viewBox="0 0 12 12" className={`${GLYPH_CLASS} text-accent`}>
          <circle cx="6" cy="6" r="3.5" fill="currentColor" />
        </svg>
      );
    case "failed":
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 12 12"
          className={`${GLYPH_CLASS} text-destructive`}
          fill="none"
        >
          <circle cx="6" cy="6" r="4.5" stroke="currentColor" strokeWidth="1.5" />
          <path
            d="M4.25 4.25l3.5 3.5M7.75 4.25l-3.5 3.5"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
        </svg>
      );
    case "cancelled":
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 12 12"
          className={`${GLYPH_CLASS} text-secondary-foreground`}
          fill="none"
        >
          <circle cx="6" cy="6" r="4.5" stroke="currentColor" strokeWidth="1.25" />
          <path d="M3 9l6-6" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
        </svg>
      );
    case "created":
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 12 12"
          className={`${GLYPH_CLASS} text-secondary-foreground`}
          fill="none"
        >
          <circle
            cx="6"
            cy="6"
            r="4.5"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeDasharray="2 1.6"
          />
        </svg>
      );
    case "archived":
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 12 12"
          className={`${GLYPH_CLASS} text-secondary-foreground`}
          fill="none"
        >
          <rect
            x="1.75"
            y="2.25"
            width="8.5"
            height="2.5"
            rx="0.5"
            stroke="currentColor"
            strokeWidth="1.1"
          />
          <path
            d="M2.75 4.75v4.5a.5.5 0 0 0 .5.5h5.5a.5.5 0 0 0 .5-.5v-4.5M5 6.75h2"
            stroke="currentColor"
            strokeWidth="1.1"
            strokeLinecap="round"
          />
        </svg>
      );
    default:
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 12 12"
          className={`${GLYPH_CLASS} text-secondary-foreground`}
          fill="none"
        >
          <circle cx="6" cy="6" r="4.5" stroke="currentColor" strokeWidth="1.25" />
          <path
            d="M4 6.1l1.4 1.4L8 4.8"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
  }
}
