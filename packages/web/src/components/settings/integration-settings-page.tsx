"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { INTEGRATION_DEFINITIONS } from "@open-inspect/shared/types/integrations";
import { BackIcon } from "@/components/ui/icons";
import { integrationSettingsComponents } from "./integrations/integration-settings-registry";

const INTEGRATIONS_HREF = "/settings?tab=integrations";

/** `/settings/integrations/[id]`: one integration's settings. */
export function IntegrationSettingsPage() {
  const params = useParams<{ id: string }>();
  const integration = INTEGRATION_DEFINITIONS.find((definition) => definition.id === params.id);
  const IntegrationDetail = integration ? integrationSettingsComponents[integration.id] : undefined;

  if (!IntegrationDetail) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 py-24 text-muted-foreground">
        <p>Integration not found.</p>
        <Link href={INTEGRATIONS_HREF} className="text-sm text-accent hover:underline">
          Back to integrations
        </Link>
      </div>
    );
  }

  return (
    <>
      <Link
        href={INTEGRATIONS_HREF}
        className="mb-6 flex w-fit items-center gap-2 text-sm text-muted-foreground transition hover:text-foreground"
      >
        <BackIcon className="h-4 w-4" />
        Integrations
      </Link>
      <IntegrationDetail />
    </>
  );
}
