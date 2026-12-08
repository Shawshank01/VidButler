// Main-process orchestration for one AI conversation. Electron-free so it can be unit tested:
// everything it needs from the app (settings storage, key storage, event delivery) is injected.
//
// This class only coordinates a request. The pieces live in their own modules:
//   ai-settings.ts    settings, API key slots and provider construction
//   conversation.ts   message history and its invariants
//   confirmations.ts  prompts waiting for the user
//   agent.ts          the model/tool loop
import { runAgent } from './agent.ts';
import { createEventHandler } from './agent-events.ts';
import { AiSettings, chatDestination, transcriptLimitKey } from './ai-settings.ts';
import { ConfirmationBroker } from './confirmations.ts';
import { Conversation, trimHistory } from './conversation.ts';
import { AiContextError, isDirectory, validateContext } from './context.ts';
import { cancelCurrentTask } from '../core/tools.ts';
import { ProviderError } from './errors.ts';
import { MAX_USER_MESSAGE_CHARS } from './limits.ts';
import { MESSAGES } from './messages.ts';
import { buildSystemPrompt } from './prompt.ts';
import { AiSettingsError } from './provider-settings.ts';
import { redactSecrets } from './redact.ts';

import type { AiContext, AiEvent, AiSendResult, AiSettingsUpdate, AiTestConnectionOptions } from './types.js';
import type { KeyStore } from './key-store.ts';
import type { SettingsStore } from '../settings-store.ts';
import type { UiTranslator } from '../types/ui-language.d.ts';

interface ChatServiceDeps {
    settings: Pick<SettingsStore, 'read' | 'merge'>;
    keyStore: KeyStore;
    emit: (event: AiEvent) => void;
    fetchImpl?: typeof fetch;
    isDirectory?: typeof isDirectory;
    log?: (message: string) => void;
    confirmationTimeoutMs?: number;
    getUiTranslator?: () => Promise<UiTranslator>;
}

// Re-exported for the app and tests, which import everything AI-related from here.
export { AiSettingsError, trimHistory };

const failure = (kind: string, message: string) => ({ ok: false as const, error: { kind, message } });

export class HistoryChoiceRequired extends AiSettingsError {
    declare destination: ReturnType<typeof chatDestination>;

    constructor(destination: ReturnType<typeof chatDestination>) {
        super('Open AI Settings and choose whether to continue this chat on the new provider or start fresh.');
        this.destination = destination;
    }
}

function errorMessage(error: unknown) {
    return error && typeof error === 'object' && 'message' in error ? error.message : undefined;
}

export class ChatService {
    declare log: NonNullable<ChatServiceDeps['log']>;
    declare emit: ChatServiceDeps['emit'];
    declare getUiTranslator: ChatServiceDeps['getUiTranslator'];
    declare isDirectory: typeof isDirectory;
    declare aiSettings: AiSettings;
    declare conversation: Conversation;
    declare confirmations: ConfirmationBroker;
    declare running: { controller: AbortController } | null;
    declare conversationProvider: string | undefined;
    declare conversationTarget: string | undefined;
    declare settingsWrite: Promise<unknown>;

    constructor({ settings, keyStore, emit, fetchImpl, isDirectory: isDir, log, confirmationTimeoutMs, getUiTranslator }: ChatServiceDeps) {
        this.log = log || (() => { });
        this.emit = emit;
        this.getUiTranslator = getUiTranslator;
        this.isDirectory = isDir || isDirectory;

        this.aiSettings = new AiSettings({ store: settings, keyStore, fetchImpl });
        this.conversation = new Conversation();
        this.confirmations = new ConfirmationBroker({ timeoutMs: confirmationTimeoutMs });
        this.running = null; // { controller } while a request is in progress
        this.settingsWrite = Promise.resolve();
    }

    // ---------- settings (see ai-settings.ts) ----------

    getSettings() {
        return this.aiSettings.get();
    }

    setSettings(update: AiSettingsUpdate) {
        const save = this.settingsWrite.then(async () => {
            const mode = update.historyMode;
            if (mode !== undefined && mode !== 'continue' && mode !== 'fresh') throw new AiSettingsError('Invalid chat history choice.');
            let acceptedTarget: string | undefined;
            const settings = await this.aiSettings.set(update, (current, next) => {
                const hasHistory = this.conversation.length > 0;
                const switching = hasHistory && this.conversationTarget !== next.target;
                if (this.running && (mode || current.target !== next.target || switching)) {
                    throw new AiSettingsError(MESSAGES.assistantBusy);
                }
                if (mode ? update.historyTarget !== next.target : switching) {
                    throw new HistoryChoiceRequired(next);
                }
                if (mode) acceptedTarget = next.target;
            });
            if (acceptedTarget) {
                if (mode === 'fresh') this.conversation.reset();
                else this.conversation.restartSession();
                this.conversationTarget = acceptedTarget;
                this.conversationProvider = undefined;
            }
            return settings;
        });
        this.settingsWrite = save.catch(() => { });
        return save;
    }

    setApiKey(type: string, apiKey: string) {
        return this.aiSettings.setApiKey(type, apiKey);
    }

    removeApiKey(type: string) {
        return this.aiSettings.removeApiKey(type);
    }

    async testConnection(overrides: AiTestConnectionOptions = {}) {
        let secrets = [overrides.apiKey];
        try {
            secrets = await this.aiSettings.secrets(overrides.apiKey);
            const provider = await this.aiSettings.buildProvider(overrides);
            const result = await provider.testConnection();
            return { ok: result.ok === true, message: redactSecrets(result.message, secrets) };
        } catch (err) {
            return { ok: false, message: redactSecrets(errorMessage(err), secrets) };
        }
    }

    // ---------- chat ----------

    isBusy() {
        return this.running !== null;
    }

    /**
     * Run one user message through the agent.
     * Events go to the sending window when it supplies an emitter.
     */
    async send(message: string, context: AiContext = {}, options: { emit?: ChatServiceDeps['emit'] } = {}): Promise<AiSendResult> {
        if (this.running) return failure('busy', MESSAGES.assistantBusy);
        const text = typeof message === 'string' ? message.trim() : '';
        if (!text) return failure('bad_request', 'Message is empty.');
        if (text.length > MAX_USER_MESSAGE_CHARS) {
            return failure('bad_request', `Message is too long (max ${MAX_USER_MESSAGE_CHARS} characters).`);
        }

        const controller = new AbortController();

        const emit = (event: AiEvent) => (options.emit ?? this.emit)(event);
        this.running = { controller };

        let secrets: string[] = [];
        let turnStarted = false;

        try {
            const ctx = await validateContext(context, this.isDirectory);
            await this.settingsWrite;
            const saved = await this.getSettings();
            const config = saved.providers[saved.provider];
            const destination = chatDestination(saved.provider, config?.baseUrl);
            if (this.conversation.length > 0 && this.conversationTarget !== destination.target) throw new HistoryChoiceRequired(destination);
            const identity = JSON.stringify([destination.target, config?.model, config?.thinkingLevel, config?.reasoningEffort]);
            secrets = await this.aiSettings.secrets();
            // Use the same settings snapshot for routing and history ownership.
            const provider = await this.aiSettings.buildProvider({
                type: saved.provider,
                model: config?.model,
                ...(config?.editableBaseUrl ? { baseUrl: config.baseUrl } : {}),
                ...(config?.thinkingLevel ? { thinkingLevel: config.thinkingLevel } : {}),
                ...(config?.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {})
            });
            this.log(`request started: provider=${provider.id} model=${provider.model} history=${this.conversation.length}`);

            const system = buildSystemPrompt({
                downloadFolder: ctx.downloadFolder,
                browser: ctx.browser,
                proxyEnabled: Boolean(ctx.proxy)
            });

            if (this.conversationProvider !== identity) this.conversation.restartSession();
            this.conversationProvider = identity;
            this.conversationTarget = destination.target;
            this.conversation.startTurn();
            turnStarted = true;

            const result = await runAgent({
                provider,
                system,
                history: this.conversation.messages,
                userText: text,
                ctx: {
                    ...ctx, onProgress: (line) => emit({ type: 'progress', text: line }),
                    transcriptInputChars: config && saved.transcriptLimits?.[transcriptLimitKey(saved.provider, config.baseUrl, config.model)]
                },
                onEvent: createEventHandler({ log: (line) => this.log(line), emit }),
                confirm: (request) => this.confirmations.request(request, emit),
                confirmMode: saved.confirmMode,
                translateUi: await this.getUiTranslator?.(),
                signal: controller.signal
            });

            this.log(`request finished: ${result.stoppedBecause} after ${result.steps} agent step(s), ${result.text.length} characters`);
            return { ok: true, text: result.text, stoppedBecause: result.stoppedBecause, steps: result.steps };
        } catch (err) {
            const kind = err instanceof ProviderError ? err.kind : err instanceof AiSettingsError ? 'settings' : 'unexpected';
            const messageText = redactSecrets(errorMessage(err) || 'Unexpected error.', secrets);
            this.log(`request failed: kind=${kind} message=${messageText}`);
            if (turnStarted) this.conversation.failTurn(MESSAGES.requestFailed(messageText));
            if (err instanceof AiContextError) {
                return { ok: false, error: { kind, message: messageText, contextField: err.field } };
            }
            return failure(kind, messageText);
        } finally {
            this.confirmations.denyAll();
            this.running = null;
        }
    }

    /** Stop the current request: aborts the model call, cancels the running task, denies prompts. */
    cancel() {
        if (!this.running) return false;
        this.running.controller.abort();
        this.confirmations.denyAll();
        // A download/encode may be mid-flight inside a tool call; stop it too.
        cancelCurrentTask();
        return true;
    }

    reset() {
        if (this.running) return false;
        this.conversation.reset();
        return true;
    }

    /**
     * Called when the user clicks Allow / Deny in the renderer.
     */
    resolveConfirmation(requestId: string, approved: boolean) {
        return this.confirmations.resolve(requestId, approved);
    }
}
