/** Settings loaded directly (or reloaded): the modal over the app shell background. */
import { Suspense } from "react";
import { SettingsShell } from "@/components/settings/settings-shell";

export default function SettingsModalLayout({ children }: { children: React.ReactNode }) {
  return (
    <Suspense fallback={null}>
      <SettingsShell>{children}</SettingsShell>
    </Suspense>
  );
}
