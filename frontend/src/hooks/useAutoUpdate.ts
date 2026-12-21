import { useEffect, useState } from "react";

const CHECK_EVERY_MS = 15_000;

/**
 * Auto-update: every 15s (and whenever the window comes back into view) fetch /version.json
 * and compare its build id with the one compiled into this bundle. On a mismatch a new deploy
 * is live, so we reload — no manual refresh needed (important on iPad, which caches aggressively).
 * Returns true briefly before the reload so the UI can show an "Updating…" toast.
 */
export function useAutoUpdate(): boolean {
  const [updating, setUpdating] = useState(false);
  useEffect(() => {
    if (import.meta.env.DEV) return;
    let stopped = false;
    const check = async () => {
      if (stopped) return;
      try {
        const res = await fetch(`/version.json?t=${Date.now()}`, { cache: "no-store" });
        if (!res.ok) return;
        const { build } = (await res.json()) as { build?: string };
        if (build && build !== __BUILD_ID__) {
          stopped = true;
          setUpdating(true);
          window.setTimeout(() => window.location.reload(), 1200);
        }
      } catch {
        /* offline / transient: try again on the next check */
      }
    };
    const id = window.setInterval(check, CHECK_EVERY_MS);
    const onVisible = () => { if (document.visibilityState === "visible") void check(); };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    void check();
    return () => {
      stopped = true;
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, []);
  return updating;
}
