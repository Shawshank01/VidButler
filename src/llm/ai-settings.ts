// AI settings: reading/validating/saving them, API key slots, and turning the saved settings into a
// provider. Electron-free; storage is injected.
import { createHash } from 'crypto';
import { createProvider, PROVIDER_TYPES } from './providers/index.ts';
import {
    AiSettingsError,
    MODES,
    CONFIRM_MODES,
    assertKnownProvider,
    normalizeProviderType,
    resolveProviderOptions,
    sanitizeProviderConfig
} from './provider-settings.ts';

import { MAX_API_KEY_CHARS } from './limits.ts';
import type { KeyStore } from './key-store.ts';
import type { SettingsStore } from '../settings-store.ts';
import type { AiSettingsSnapshot, AiSettingsUpdate, AiTestConnectionOptions } from './types.js';

interface AiSettingsDeps {
    store: Pick<SettingsStore, 'read' | 'merge'>;
    keyStore: KeyStore;
    fetchImpl?: typeof fetch;
}

function savedProviderConfigs(value: unknown): Record<string, Record<string, unknown>> {
    return value && typeof value === 'object'
        ? value as Record<string, Record<string, unknown>>
        : {};
}

export function chatDestination(provider: string, baseUrl = '') {
    const url = baseUrl ? new URL(baseUrl) : undefined;
    const server = url ? url.origin + url.pathname.replace(/\/+$/, '') : '';
    const target = createHash('sha256').update(JSON.stringify([provider, url?.href.replace(/\/+$/, '')])).digest('hex');
    return { target, server };
}

function savedDestination(saved: Record<string, unknown>) {
    const provider = normalizeProviderType(saved.aiProvider);
    const capabilities = PROVIDER_TYPES[provider];
    const configured = savedProviderConfigs(saved.aiProviderConfigs)[provider]?.baseUrl;
    const base = (capabilities.editableBaseUrl && typeof configured === 'string' && configured) || capabilities.defaultBaseUrl;
    return chatDestination(provider, base);
}

export class AiSettings {
    declare store: AiSettingsDeps['store'];
    declare keyStore: KeyStore;
    declare fetchImpl: typeof fetch | undefined;
    constructor({ store, keyStore, fetchImpl }: AiSettingsDeps) {
        this.store = store;
        this.keyStore = keyStore;
        this.fetchImpl = fetchImpl;
    }

    /**
     * Settings safe to send to the renderer. Never includes API keys.
     */
    async get(): Promise<AiSettingsSnapshot> {
        const saved = await this.store.read();
        const configs = savedProviderConfigs(saved.aiProviderConfigs);
        const providers: AiSettingsSnapshot['providers'] = {};
        for (const [id, info] of Object.entries(PROVIDER_TYPES)) {
            const cfg = configs[id] || {};
            const options = resolveProviderOptions(id, cfg);
            providers[id] = {
                label: info.label,
                needsApiKey: info.needsApiKey,
                editableBaseUrl: info.editableBaseUrl,
                supportsThinkingLevel: 'thinkingLevel' in info.options,
                supportsReasoningEffort: 'reasoningEffort' in info.options,
                thinkingLevel: options.thinkingLevel ?? '',
                reasoningEffort: options.reasoningEffort ?? '',
                model: (typeof cfg.model === 'string' && cfg.model) || info.defaultModel || '',
                baseUrl: (info.editableBaseUrl && typeof cfg.baseUrl === 'string' && cfg.baseUrl) || info.defaultBaseUrl || '',
                defaultModel: info.defaultModel || '',
                defaultBaseUrl: info.defaultBaseUrl || '',
                hasApiKey: await this.keyStore.has(id)
            };
        }

        return {
            mode: MODES.find((mode) => mode === saved.aiMode) ?? 'classic',
            provider: normalizeProviderType(saved.aiProvider),
            confirmMode: CONFIRM_MODES.find((mode) => mode === saved.aiConfirmMode) ?? 'risky',
            keyStorageSecure: await this.keyStore.isPersistent(),
            providers
        };
    }

    /**
     * Update non-secret AI settings.
     */
    async set(update: AiSettingsUpdate = {}, beforeSave?: (current: ReturnType<typeof chatDestination>, next: ReturnType<typeof chatDestination>) => void) {
        const current = await this.store.read();
        const toSave: Record<string, unknown> = {};

        if (update.mode !== undefined) {
            if (!MODES.includes(update.mode)) throw new AiSettingsError('Unknown mode.');
            toSave.aiMode = update.mode;
        }
        if (update.provider !== undefined) {
            assertKnownProvider(update.provider);
            toSave.aiProvider = update.provider;
        }
        if (update.confirmMode !== undefined) {
            if (!CONFIRM_MODES.some((mode) => mode === update.confirmMode)) throw new AiSettingsError('Unknown confirmation mode.');
            toSave.aiConfirmMode = update.confirmMode;
        }
        if (update.providerConfig !== undefined) {
            const { type, ...rest } = update.providerConfig || { type: '' };
            assertKnownProvider(type);
            const configs = { ...savedProviderConfigs(current.aiProviderConfigs) };
            configs[type] = { ...(configs[type] || {}), ...sanitizeProviderConfig(type, rest) };
            toSave.aiProviderConfigs = configs;
        }

        beforeSave?.(savedDestination(current), savedDestination({ ...current, ...toSave }));
        if (Object.keys(toSave).length > 0) await this.store.merge(toSave);
        return this.get();
    }

    async setApiKey(type: string, apiKey: string) {
        assertKnownProvider(type);
        if (typeof apiKey !== 'string' || apiKey.length > MAX_API_KEY_CHARS) {
            throw new AiSettingsError('Invalid API key.');
        }
        const { persisted } = await this.keyStore.set(type, apiKey);
        return { persisted, settings: await this.get() };
    }

    async removeApiKey(type: string) {
        assertKnownProvider(type);
        await this.keyStore.remove(type);
        return this.get();
    }

    /** Every API key that must never appear in messages: all stored keys plus any `extra` typed ones. */
    async secrets(...extra: unknown[]) {
        return [...(await this.keyStore.all()), ...extra.filter((s) => typeof s === 'string')];
    }

    /**
     * Build a provider from the saved settings, optionally overridden by unsaved values from the
     * settings form (used by "Test connection").
     */
    async buildProvider(overrides: AiTestConnectionOptions = {}) {
        const saved = await this.store.read();
        const type = overrides.type || normalizeProviderType(saved.aiProvider);
        const info = assertKnownProvider(type);
        const cfg = savedProviderConfigs(saved.aiProviderConfigs)[type] || {};
        const clean = sanitizeProviderConfig(type, { ...overrides });

        const typedKey = typeof overrides.apiKey === 'string' ? overrides.apiKey.trim() : '';
        const apiKey = typedKey || (await this.keyStore.get(type));

        const model = clean.model ?? (typeof cfg.model === 'string' ? cfg.model : '');
        const baseUrl = info.editableBaseUrl ? clean.baseUrl ?? (typeof cfg.baseUrl === 'string' ? cfg.baseUrl : '') : '';

        return createProvider(
            {
                type,
                apiKey,
                model: model || info.defaultModel || undefined,
                baseUrl: baseUrl || info.defaultBaseUrl || undefined,
                ...resolveProviderOptions(type, { ...cfg, ...clean })
            },
            { fetchImpl: this.fetchImpl }
        );
    }
}
