import { AppAuthBoundary } from "@/components/app-auth-boundary";
import { SettingsHistoryTracker } from "@/components/settings/settings-history-tracker";

/** `modal` renders settings over whichever app page is open; see `@modal`. */
export default function AppLayout({
  children,
  modal,
}: {
  children: React.ReactNode;
  modal: React.ReactNode;
}) {
  return (
    <AppAuthBoundary>
      <SettingsHistoryTracker />
      {children}
      {modal}
    </AppAuthBoundary>
  );
}
