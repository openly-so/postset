import { useEffect, useState } from 'react';
import { request } from './client.ts';

export type Channels = { inApp: boolean; email: boolean; push: boolean };
export type Notifications = {
  channels: { email: boolean; push: boolean };
  events: Record<'approval_requested' | 'publish_failed' | 'inbox_assigned' | 'account_reconnect' | 'agent_action' | 'weekly_summary', Channels>;
  quietHours: { enabled: boolean; from: string; to: string; weekends: boolean };
};
export type Preferences = {
  locale: 'en-US' | 'en-GB' | 'es-MX' | 'es-ES' | 'pt-BR' | 'fr-FR' | 'de-DE';
  theme: 'light' | 'dark' | 'system'; timezone: string | null; weekStartsSunday: boolean; hour12: boolean;
  notifications: Notifications; memberSince: string | null;
};

let cache: Preferences | undefined;
const listeners = new Set<(value: Preferences) => void>();

export function applyTheme(theme: Preferences['theme']) {
  const dark = theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  localStorage.setItem('postset.theme', theme);
}
applyTheme((localStorage.getItem('postset.theme') as Preferences['theme'] | null) ?? 'light');
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  if (localStorage.getItem('postset.theme') === 'system') applyTheme('system');
});

function publish(value: Preferences) {
  cache = value;
  applyTheme(value.theme);
  listeners.forEach(listener => listener(value));
}

export function loadPreferences() {
  return request<Preferences>('/api/v1/me/preferences').then(value => { publish(value); return value; });
}

/** Shared account preferences with optimistic, debounced-free saving. */
export function usePreferences() {
  const [value, setValue] = useState(cache);
  const [state, setState] = useState<'saved' | 'saving' | 'error'>('saved');
  useEffect(() => {
    listeners.add(setValue);
    if (!cache) void loadPreferences().catch(() => undefined);
    return () => { listeners.delete(setValue); };
  }, []);
  async function save(patch: Partial<Omit<Preferences, 'memberSince'>>) {
    if (cache) publish({ ...cache, ...patch });
    setState('saving');
    try { publish(await request<Preferences>('/api/v1/me/preferences', patch)); setState('saved'); }
    catch { setState('error'); }
  }
  return [value, save, state] as const;
}
