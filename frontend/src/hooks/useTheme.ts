"use client";

import { useCallback, useSyncExternalStore } from "react";

export type Theme = "dark" | "light";

const STORAGE_KEY = "ipredict-theme";
const listeners = new Set<(theme: Theme) => void>();

let currentTheme: Theme = "dark";
let initialized = false;
let mediaQuery: MediaQueryList | null = null;

function storedTheme(): Theme | null {
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    return value === "dark" || value === "light" ? value : null;
  } catch {
    return null;
  }
}

function systemTheme(): Theme {
  return typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

function applyTheme(theme: Theme) {
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.classList.toggle("dark", theme === "dark");
}

function persistTheme(theme: Theme) {
  try {
    localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    return;
  }
}

function emit(theme: Theme, persist: boolean) {
  currentTheme = theme;
  applyTheme(theme);
  if (persist) persistTheme(theme);
  for (const listener of listeners) listener(theme);
}

function initialize() {
  if (initialized || typeof window === "undefined") return;
  initialized = true;
  mediaQuery =
    typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)")
      : null;
  currentTheme = storedTheme() ?? systemTheme();
  applyTheme(currentTheme);
  mediaQuery?.addEventListener?.("change", () => {
    if (!storedTheme()) emit(systemTheme(), false);
  });
}

function subscribe(listener: (theme: Theme) => void) {
  initialize();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): Theme {
  return currentTheme;
}

function getServerSnapshot(): Theme {
  return "dark";
}

export function useTheme() {
  const theme = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  const setTheme = useCallback((next: Theme) => {
    initialize();
    emit(next, true);
  }, []);

  const toggleTheme = useCallback(() => {
    initialize();
    emit(currentTheme === "dark" ? "light" : "dark", true);
  }, []);

  return { theme, setTheme, toggleTheme };
}
