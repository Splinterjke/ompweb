"use client";

import { useCallback, useEffect, useSyncExternalStore } from "react";
import cs from "./locales/cs.json";
import en from "./locales/en.json";
import ja from "./locales/ja.json";
import zhCN from "./locales/zh-CN.json";
import type { ExitedRpcSession } from "../types";
import zhTW from "./locales/zh-TW.json";

export type Locale = "en" | "zh-CN" | "zh-TW" | "ja" | "cs";

export const LOCALES: Array<{ value: Locale; label: string }> = [
  { value: "en", label: "EN" },
  { value: "zh-CN", label: "简体中文" },
  { value: "zh-TW", label: "繁體中文" },
  { value: "ja", label: "日本語" },
  { value: "cs", label: "Čeština" },
];

const STORAGE_KEY = "omp-lang";

const dictionaries: Record<Locale, Record<string, string>> = {
  cs,
  en: en as Record<string, string>,
  "zh-CN": zhCN as Record<string, string>,
  "zh-TW": zhTW as Record<string, string>,
  ja: ja as Record<string, string>,
};

// Held on globalThis so a Fast Refresh module swap cannot split subscribers
// across two Sets — components mounted before the swap would otherwise never
// be notified of a language change.
interface I18nState {
  listeners: Set<() => void>;
  locale: Locale | null;
  hydrated: boolean;
}

declare global {
  var __ompI18nState: I18nState | undefined;
}

const state: I18nState = (globalThis.__ompI18nState ??= {
  listeners: new Set(),
  locale: null,
  hydrated: false,
});
const listeners = state.listeners;
const TRADITIONAL_ZH_RE = /^zh-(tw|hk|mo|hant)\b/i;

export function resolveNavigatorLocale(language: string | undefined | null): Locale {
  if (!language) return "en";
  const lang = language.toLowerCase();
  if (lang.startsWith("zh")) {
    return TRADITIONAL_ZH_RE.test(lang) ? "zh-TW" : "zh-CN";
  }
  if (/^cs(?:-|$)/.test(lang)) return "cs";
  if (lang.startsWith("ja")) return "ja";
  return "en";
}


function detectLocale(): Locale {
  try {
    if (typeof window !== "undefined" && typeof localStorage !== "undefined") {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (stored === "en" || stored === "zh-CN" || stored === "zh-TW" || stored === "ja" || stored === "cs") return stored;
    }
  } catch {
    // storage unavailable (private mode etc.)
  }
  if (typeof navigator !== "undefined" && navigator.language) {
    return resolveNavigatorLocale(navigator.language);
  }
  return "en";
}

function getClientSnapshot(): Locale {
  if (state.locale === null) state.locale = detectLocale();
  return state.locale;
}

export function setLocale(locale: Locale): void {
  state.hydrated = true;
  state.locale = locale;
  try {
    if (typeof window !== "undefined" && typeof localStorage !== "undefined") {
      localStorage.setItem(STORAGE_KEY, locale);
    }
  } catch {
    // ignore storage errors
  }
  if (typeof document !== "undefined") {
    document.documentElement.lang = locale;
  }
  listeners.forEach((cb) => cb());
}

/** Translate outside React (toasts, error helpers). Falls back key → en → key. */
export function translateForLocale(locale: Locale, key: string, vars?: Record<string, string | number>): string {
  const template = dictionaries[locale]?.[key] ?? dictionaries.en[key] ?? key;
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in vars ? String(vars[name]) : match,
  );
}

export function translate(key: string, vars?: Record<string, string | number>): string {
  const locale = state.locale ?? (typeof window !== "undefined" ? detectLocale() : "en");
  return translateForLocale(locale, key, vars);
}

/** Plural-aware translate: resolves `<key>.one` for count===1, `<key>.few`
 * for Czech integer counts 2–4, and `<key>.other` otherwise (zh/ja
 * dictionaries may map both one and other to the same string). The count
 * is always available to the template as {count}. */
export function translatePlural(
  key: string,
  count: number,
  vars?: Record<string, string | number>,
): string {
  const form = count === 1 ? "one" : getClientSnapshot() === "cs" && Number.isInteger(count) && count >= 2 && count <= 4 ? "few" : "other";
  return translate(`${key}.${form}`, { count, ...vars });
}

/** Render the crash notice for an exited agent session (sidebar tooltip +
 * per-session indicator). */
export function formatExitedSessionNotice(exit: ExitedRpcSession): string {
  const status = exit.signal
    ? translate("sessionSidebar.exitSignal", { signal: exit.signal })
    : translate("sessionSidebar.exitCode", {
        code: exit.code ?? translate("sessionSidebar.exitUnknown"),
      });
  return translate("sessionSidebar.agentExited", {
    reason: exit.detail ? `${status}: ${exit.detail}` : status,
  });
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

function getServerSnapshot(): Locale {
  return "en";
}

/** Locale state + translator. Components re-render on language switch because
 * the locale is the subscribed snapshot. */
export function useI18n() {
  const locale = useSyncExternalStore(subscribe, getClientSnapshot, getServerSnapshot);

  useEffect(() => {
    if (!state.hydrated) {
      state.hydrated = true;
      state.locale = detectLocale();
      if (typeof document !== "undefined") {
        document.documentElement.lang = state.locale;
      }
      listeners.forEach((cb) => cb());
    }
  }, []);

  const t = useCallback(
    (key: string, vars?: Record<string, string | number>) => translate(key, vars),
    // translate() reads module state that only changes with `locale`; depending
    // on it keeps memoized consumers re-translating on switch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [locale],
  );

  const tn = useCallback(
    (key: string, count: number, vars?: Record<string, string | number>) =>
      translatePlural(key, count, vars),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [locale],
  );

  return { locale, setLocale, t, tn };
}
