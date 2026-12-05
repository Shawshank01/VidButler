// Validation of the AI settings that come from the renderer. Pure functions, no I/O.
import type { AiProviderOptions } from './types.js';
import { DEFAULT_PROVIDER_TYPE, PROVIDER_TYPES } from './providers/index.ts';

export const MODES = ['classic', 'ai'] as const;
export const CONFIRM_MODES = ['always', 'risky', 'never'] as const;
export const ALLOWED_BROWSERS = ['', 'brave', 'chrome', 'firefox', 'safari'];

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,99}$/;
export const PROXY_PATTERN = /^(socks5h?|socks4a?|https?):\/\/[A-Za-z0-9.\-[\]:]+\/?$/;

/** An invalid setting. The message is safe to show to the user. */
export class AiSettingsError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'AiSettingsError';
    }
}

/** The provider type to use: `candidate` if it is known, otherwise the default. */
export function normalizeProviderType(candidate: unknown) {
    return typeof candidate === 'string' && Object.hasOwn(PROVIDER_TYPES, candidate) ? candidate : DEFAULT_PROVIDER_TYPE;
}

export function assertKnownProvider(type: unknown) {
    if (typeof type !== 'string' || !Object.hasOwn(PROVIDER_TYPES, type)) throw new AiSettingsError('Unknown AI provider.');
    return PROVIDER_TYPES[type];
}

function assertHttpUrl(value: string, name: string) {
    let parsed;
    try {
        parsed = new URL(value);
    } catch {
        throw new AiSettingsError(`${name} is not a valid URL.`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new AiSettingsError(`${name} must start with http:// or https://.`);
    }
    return value.trim().replace(/\/+$/, '');
}

/**
 * The tuning options (for example `thinkingLevel`) of a provider, using the saved value when it
 * is still valid and the provider's default otherwise.
 */
export function resolveProviderOptions(type: string, saved: Record<string, unknown> = {}): AiProviderOptions {
    const resolved: Record<string, string> = {};
    for (const [name, spec] of Object.entries(PROVIDER_TYPES[type].options)) {
        const value = saved[name];
        resolved[name] = typeof value === 'string' && spec.choices.includes(value) ? value : spec.default;
    }
    return resolved;
}

/** Every option name any provider supports (used to detect options sent to the wrong provider). */
const ALL_OPTION_NAMES = [...new Set(Object.values(PROVIDER_TYPES).flatMap((info) => Object.keys(info.options)))];

/** Validate a per-provider config update ({model, baseUrl, <option>}) from the renderer. */
export function sanitizeProviderConfig(type: string, update: Record<string, unknown> = {}): Record<string, string> {
    const info = assertKnownProvider(type);
    const out: Record<string, string> = {};

    if (update.model !== undefined) {
        const model = String(update.model).trim();
        if (model && !MODEL_PATTERN.test(model)) {
            throw new AiSettingsError('The model name contains unsupported characters.');
        }
        out.model = model;
    }

    for (const name of ALL_OPTION_NAMES) {
        const value = update[name];
        if (value === undefined) continue;
        const spec = info.options[name];
        if (!spec) throw new AiSettingsError(`${name} is not available for this provider.`);
        if (typeof value !== 'string' || !spec.choices.includes(value)) {
            throw new AiSettingsError(`${spec.label} must be ${spec.choices.join(', ')}.`);
        }
        out[name] = value;
    }

    if (update.baseUrl !== undefined) {
        if (info.editableBaseUrl) {
            const baseUrl = String(update.baseUrl).trim();
            out.baseUrl = baseUrl ? assertHttpUrl(baseUrl, 'The server URL') : '';
        } else if (info.lockedBaseUrlError) {
            throw new AiSettingsError(info.lockedBaseUrlError);
        }
        // Otherwise the provider always uses its built-in endpoint and the value is ignored.
    }
    return out;
}
