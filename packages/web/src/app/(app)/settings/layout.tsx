import { SidebarLayout } from "@/components/sidebar-layout";
import { ActiveTeamProvider } from "@/hooks/use-active-team";

/**
 * A settings URL loaded directly shows the settings modal (rendered by the `@modal` slot) over the
 * app shell, so closing it lands on the app rather than a blank page.
 */
export default function SettingsBackgroundLayout({ children }: { children: React.ReactNode }) {
  return (
    <ActiveTeamProvider>
      <SidebarLayout>
        <div className="h-full bg-background" />
        {children}
      </SidebarLayout>
    </ActiveTeamProvider>
  );
}
