"use client";

import { Suspense, useEffect } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { noteSettingsTraversal, observeSettingsLocation } from "./settings-history";

function SettingsHistoryObserver() {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const href = search ? `${pathname}?${search}` : pathname;

  useEffect(() => {
    window.addEventListener("popstate", noteSettingsTraversal);
    return () => window.removeEventListener("popstate", noteSettingsTraversal);
  }, []);

  useEffect(() => {
    observeSettingsLocation(pathname, href);
  }, [pathname, href]);

  return null;
}

/** Remembers where the settings modal was opened from, so closing it can return there. */
export function SettingsHistoryTracker() {
  return (
    <Suspense fallback={null}>
      <SettingsHistoryObserver />
    </Suspense>
  );
}
