import { useSyncExternalStore } from "react";

/** Light / dark / follow the phone. Stored in the browser; public/theme.js applies it before the first paint. */
export type ThemeMode = "light" | "dark" | "system";

const KEY = "sahi_theme";
const listeners = new Set<() => void>();
const media = typeof window !== "undefined" && window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

function readMode(): ThemeMode {
  try {
    const v = localStorage.getItem(KEY);
    return v === "dark" || v === "system" ? v : "light";
  } catch { return "light"; }
}

let mode: ThemeMode = readMode();

function resolve(m: ThemeMode): boolean {
  return m === "dark" || (m === "system" && !!media?.matches);
}

function apply() {
  const dark = resolve(mode);
  document.documentElement.classList.toggle("dark", dark);
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#171717" : "#ffffff");
  listeners.forEach((l) => l());
}

media?.addEventListener?.("change", () => { if (mode === "system") apply(); });

export function setThemeMode(next: ThemeMode) {
  mode = next;
  try { localStorage.setItem(KEY, next); } catch { /* private mode */ }
  apply();
}

function subscribe(l: () => void) { listeners.add(l); return () => { listeners.delete(l); }; }

export function useThemeMode(): ThemeMode {
  return useSyncExternalStore(subscribe, () => mode, () => "light");
}

/** True while the dark palette is showing (for charts that take colours in code). */
export function useIsDark(): boolean {
  return useSyncExternalStore(subscribe, () => resolve(mode), () => false);
}

if (typeof document !== "undefined") apply();
