import { randomUUID } from 'node:crypto';
import { ProviderError } from '../errors.ts';
import { CONNECTION_TEST_TIMEOUT_MS } from '../limits.ts';
import { MESSAGES } from '../messages.ts';
import { DEFAULT_THINKING_LEVEL, THINKING_LEVELS } from './gemini.ts';
import { DEFAULT_RETRIES, DEFAULT_RETRY_DELAY_MS, requestJson, requestStream } from './http.ts';
import { isStreamable, parseStreamJson, readJsonBody, readSse } from './stream.ts';
import type { ChatMessage, Provider, ProviderChatReply, ProviderChatRequest, ProviderOptions } from '../types.js';
import type { ProviderHttpRequest } from './types.js';

interface VertexPart {
    text?: string;
    thought?: boolean;
    thoughtSignature?: string;
    functionCall?: { id?: string; name?: string; args?: Record<string, unknown> };
    functionResponse?: { id?: string; name: string; response: Record<string, unknown> };
}

interface VertexContent {
    role: 'user' | 'model';
    parts: VertexPart[];
}

interface VertexResponse {
    candidates?: { content?: VertexContent; finishReason?: string }[];
    promptFeedback?: { blockReason?: string };
    usageMetadata?: { promptTokenCount?: number; thoughtsTokenCount?: number; candidatesTokenCount?: number };
    error?: unknown;
}

export const DEFAULT_VERTEX_AI_MODEL = 'gemini-3.8-flash';
export const VERTEX_AI_BASE_URL = 'https://aiplatform.googleapis.com/v1';

function visibleText(part: VertexPart) {
    return !part.thought && typeof part.text === 'string' ? part.text : '';
}

/** Gemini over the projectless Vertex AI Express GenerateContent API. */
export class VertexAiProvider implements Provider {
    readonly id = 'vertex-ai';
    readonly displayName = 'Vertex AI Express';
    readonly model: string;
    readonly #apiKey: string | undefined;
    readonly #thinkingLevel: string;
    readonly #fetchImpl: typeof fetch;
    readonly #retries: number;
    readonly #retryDelayMs: number;

    constructor({ apiKey, model, thinkingLevel, fetchImpl = globalThis.fetch,
        retries = DEFAULT_RETRIES, retryDelayMs = DEFAULT_RETRY_DELAY_MS }: ProviderOptions = {}) {
        this.#apiKey = apiKey;
        this.model = (model || DEFAULT_VERTEX_AI_MODEL).replace(/^(?:publishers\/google\/)?models\//, '');
        this.#thinkingLevel = thinkingLevel === '' || (thinkingLevel && THINKING_LEVELS.includes(thinkingLevel))
            ? thinkingLevel
            : DEFAULT_THINKING_LEVEL;
        this.#fetchImpl = fetchImpl;
        this.#retries = retries;
        this.#retryDelayMs = retryDelayMs;
    }

    #request(method: string): ProviderHttpRequest {
        if (!this.#apiKey) throw new ProviderError(MESSAGES.vertexAiMissingKey, { kind: 'auth' });
        return {
            url: `${VERTEX_AI_BASE_URL}/publishers/google/models/${encodeURIComponent(this.model)}:${method}`,
            fetchImpl: this.#fetchImpl,
            providerName: this.displayName,
            headers: { 'x-goog-api-key': this.#apiKey },
            model: this.model
        };
    }

    async testConnection({ signal }: { signal?: AbortSignal } = {}) {
        const data = await requestJson<{ totalTokens?: number } | null>({
            ...this.#request('countTokens'),
            body: { contents: [{ role: 'user', parts: [{ text: MESSAGES.vertexAiConnectionPrompt }] }] },
            signal,
            timeoutMs: CONNECTION_TEST_TIMEOUT_MS
        });
        if (!Number.isInteger(data?.totalTokens)) {
            throw new ProviderError(MESSAGES.vertexAiConnectionFailed, { kind: 'bad_response' });
        }
        return { ok: true, message: MESSAGES.vertexAiConnected(this.model) };
    }

    #contents(messages: ChatMessage[]) {
        const contents: VertexContent[] = [];
        let nativeCallIds = new Set<string>();
        const append = (role: VertexContent['role'], parts: VertexPart[]) => {
            if (!parts.length) return;
            const last = contents.at(-1);
            if (last?.role === role) last.parts.push(...parts);
            else contents.push({ role, parts: [...parts] });
        };
        for (const msg of messages) {
            if (msg.role === 'user') {
                nativeCallIds.clear();
                if (msg.text) append('user', [{ text: msg.text }]);
            } else if (msg.role === 'assistant') {
                const parts = msg.raw?.parts;
                // Preserve signed model parts verbatim, including empty and thought-only parts.
                if (msg.raw?.provider === this.id && msg.raw.model === this.model && Array.isArray(parts)) {
                    nativeCallIds = new Set((msg.toolCalls || []).map((call) => call.id));
                    append('model', parts);
                } else {
                    nativeCallIds.clear();
                    if (msg.text) append('model', [{ text: msg.text }]);
                }
            } else if (nativeCallIds.has(msg.toolCallId)) {
                // Consecutive tool results share a single user content, in call order.
                append('user', [{ functionResponse: {
                    id: msg.providerCallId,
                    name: msg.name,
                    response: typeof msg.result === 'string' ? { result: msg.result } : msg.result
                } }]);
            } else {
                append('user', [{ text: MESSAGES.vertexAiPriorToolResult(msg.name, JSON.stringify(msg.result)) }]);
            }
        }
        return contents;
    }

    async chat({ system, messages, tools = [], signal, onTextDelta, onRetry }: ProviderChatRequest): Promise<ProviderChatReply> {
        const request = {
            ...this.#request(onTextDelta ? 'streamGenerateContent?alt=sse' : 'generateContent'),
            signal,
            onRetry,
            retries: this.#retries,
            retryDelayMs: this.#retryDelayMs
        };
        const body = {
            contents: this.#contents(messages),
            ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
            ...(tools.length ? { tools: [{ functionDeclarations: tools.map(({ name, description, parameters }) => ({
                name,
                description,
                ...(Object.keys(parameters.properties).length ? { parametersJsonSchema: parameters } : {})
            })) }] } : {})
        };

        const startedAt = Date.now();
        let thinkingLevel = this.#thinkingLevel;
        let data: VertexResponse;
        try {
            data = await this.#generate({
                ...request,
                body: thinkingLevel ? { ...body, generationConfig: { thinkingConfig: { thinkingLevel: thinkingLevel.toUpperCase() } } } : body
            }, onTextDelta);
        } catch (error) {
            // Some supported Gemini models reject the thinking level setting.
            if (!thinkingLevel || !(error instanceof ProviderError) || error.kind !== 'bad_request' || !/thinking/i.test(error.message)) throw error;
            thinkingLevel = '';
            data = await this.#generate({ ...request, body }, onTextDelta);
        }

        const candidate = data?.candidates?.[0];
        const parts = candidate?.content?.parts || [];
        const text = parts.map(visibleText).join('').trim();
        const reason = data?.promptFeedback?.blockReason || candidate?.finishReason;
        if (reason !== 'STOP' && !(reason === 'MAX_TOKENS' && text && !parts.some((part) => part.functionCall))) {
            throw new ProviderError(MESSAGES.vertexAiNoAnswer(reason || 'no content'), { kind: 'bad_response' });
        }
        const toolCalls = parts.flatMap(({ functionCall }) => {
            if (!functionCall) return [];
            if (!functionCall.name) throw new ProviderError(MESSAGES.vertexAiInvalidToolCall, { kind: 'bad_response' });
            return [{ id: randomUUID(), providerCallId: functionCall.id, name: functionCall.name, args: functionCall.args ?? {} }];
        });
        return {
            text,
            toolCalls,
            raw: { provider: this.id, model: this.model, parts },
            stats: {
                ms: Date.now() - startedAt,
                thinkingLevel: thinkingLevel || 'default',
                promptTokens: data.usageMetadata?.promptTokenCount,
                thoughtTokens: data.usageMetadata?.thoughtsTokenCount,
                outputTokens: data.usageMetadata?.candidatesTokenCount
            }
        };
    }

    async #generate(request: ProviderHttpRequest, onTextDelta?: (text: string) => void): Promise<VertexResponse> {
        if (!onTextDelta) return requestJson(request);
        const response = await requestStream({ ...request, headers: { ...request.headers, Accept: 'text/event-stream' } });
        if (!isStreamable(response) || response.headers?.get('content-type')?.includes('application/json')) {
            return readJsonBody(response, this.displayName);
        }
        const parts: VertexPart[] = [];
        let finishReason: string | undefined;
        let promptFeedback: VertexResponse['promptFeedback'];
        const usageMetadata: NonNullable<VertexResponse['usageMetadata']> = {};
        await readSse(response, { signal: request.signal, providerName: this.displayName }, (payload: string) => {
            const data: VertexResponse = parseStreamJson(payload, this.displayName);
            if (data?.error) throw new ProviderError(MESSAGES.vertexAiStreamError, { kind: 'bad_response' });
            const candidate = data?.candidates?.[0];
            finishReason = candidate?.finishReason || finishReason;
            promptFeedback = data?.promptFeedback || promptFeedback;
            Object.assign(usageMetadata, data?.usageMetadata);
            for (const part of candidate?.content?.parts || []) {
                parts.push(part);
                const text = visibleText(part);
                if (text) onTextDelta(text);
            }
        });
        if (!finishReason && !promptFeedback?.blockReason) {
            throw new ProviderError(MESSAGES.vertexAiStreamIncomplete, { kind: 'bad_response' });
        }
        return { candidates: [{ content: { role: 'model', parts }, finishReason }], promptFeedback, usageMetadata };
    }
}
