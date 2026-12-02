/** Settings opened by in-app navigation: the modal over the page it was opened from. */
import { Suspense } from "react";
import { SettingsShell } from "@/components/settings/settings-shell";

export default function SettingsModalLayout({ children }: { children: React.ReactNode }) {
  return (
    <Suspense fallback={null}>
      <SettingsShell>{children}</SettingsShell>
    </Suspense>
  );
}
