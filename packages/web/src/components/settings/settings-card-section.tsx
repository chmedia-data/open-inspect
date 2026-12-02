import type { ReactNode } from "react";
import { SettingsCard } from "./settings-ui";

export function SettingsCardSection({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <SettingsCard title={title} description={description} className="mb-5">
      {children}
    </SettingsCard>
  );
}
