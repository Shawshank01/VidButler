// Settings the renderer may write through the generic 'set-settings' channel (shared UI and Classic
// preferences). It is an allow-list: any other key, and any value of the wrong type, is dropped.
// AI settings are not on it; they can only change through the validated ai-* handlers, because they
// hold provider URLs, model names and security options.
import uiCatalog from './i18n/catalog.cts';
import { ALLOWED_BROWSERS } from './llm/provider-settings.ts';

const MAX_STRING_CHARS = 2048;
const isShortString = (v: unknown) => typeof v === 'string' && v.length <= MAX_STRING_CHARS;

/** Setting name -> predicate for an acceptable value. */
const CLASSIC_SETTINGS: Record<string, (value: unknown) => boolean> = {
    uiLanguage: uiCatalog.isPreference,
    downloadFolder: isShortString,
    browser: (v) => typeof v === 'string' && ALLOWED_BROWSERS.includes(v),
    subtitlePosition: (v) => v === 'bottom' || v === 'top',
    proxyEnabled: (v: unknown) => typeof v === 'boolean',
    proxyType: (v) => v === 'socks5' || v === 'http',
    proxyAddress: isShortString
};

/** Keep only the allowed settings that have valid values. */
export function sanitizeClassicSettings(updates: unknown): Record<string, unknown> {
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) return {};
    return Object.fromEntries(
        Object.entries(updates).filter(([key, value]) =>
            Object.hasOwn(CLASSIC_SETTINGS, key) && CLASSIC_SETTINGS[key](value)
        )
    );
}
