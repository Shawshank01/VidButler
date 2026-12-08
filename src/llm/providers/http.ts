import { ProviderError, errorFromResponse } from '../errors.ts';
import type { RetryInfo } from '../types.js';
import { MAX_RETRY_AFTER_MS, MODEL_REQUEST_TIMEOUT_MS, RATE_LIMIT_RETRIES } from '../limits.ts';

/**
 * Parse an HTTP `Retry-After` header (non-negative seconds or HTTP-date) into milliseconds.
 * Returns `null` when missing, malformed, or negative.
 */
export function parseRetryAfterMs(value: unknown, now = Date.now()) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;

    if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
        const seconds = Number(trimmed);
        if (!Number.isFinite(seconds) || seconds < 0) return null;
        return Math.ceil(seconds * 1000);
    }

    if (/\d{2}:\d{2}:\d{2}/.test(trimmed)) {
        const dateMs = Date.parse(trimmed);
        if (!Number.isNaN(dateMs)) {
            return Math.max(0, dateMs - now);
        }
    }

    return null;
}


/** Default number of retries for model calls (so up to 2 attempts in total: 1 initial attempt + 1 retry). */
export const DEFAULT_RETRIES = 1;

/** Default delay in milliseconds before retrying transient failures (doubles with exponential backoff). */
export const DEFAULT_RETRY_DELAY_MS = 3000;

/** Wait `ms`, but stop immediately (with an "aborted" error) if the user cancels. */
function sleep(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
            reject(new ProviderError('Request cancelled.', { kind: 'aborted' }));
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            reject(new ProviderError('Request cancelled.', { kind: 'aborted' }));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

/** Overloaded or unreachable servers are usually back within seconds, so these are worth retrying. */
function isTransient(err: unknown): err is ProviderError {
    if (!(err instanceof ProviderError)) return false;
    if (err.retryable === false) return false;
    if (err.retryAfterMs !== null && err.retryAfterMs > MAX_RETRY_AFTER_MS) return false;
    if (err.kind === 'network') return true;
    if (err.kind === 'rate_limit' && err.status === 429) {
        return err.retryAfterMs !== null || err.retryable === true;
    }
    return err.kind === 'server' && [500, 502, 503, 504].includes(err.status);
}

/** One HTTP attempt. Resolves with a successful Response; every failure becomes a ProviderError. */
interface RequestOptions {
    fetchImpl: typeof fetch;
    providerName: string;
    url: string;
    method?: 'GET' | 'POST';
    headers?: Record<string, string>;
    body?: object;
    signal?: AbortSignal;
    model?: string;
    timeoutMs?: number;
    retries?: number;
    retryDelayMs?: number;
    onRetry?: (info: RetryInfo) => void;
}

type AttemptOptions = RequestOptions & { timeoutMs: number };

async function attemptFetch({ fetchImpl, providerName, url, method, headers, body, signal, model, timeoutMs }: AttemptOptions) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    let response;
    try {
        response = await fetchImpl(url, {
            method,
            headers: { 'Content-Type': 'application/json', ...headers },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: combined
        });
    } catch (err) {
        if (signal?.aborted) {
            throw new ProviderError('Request cancelled.', { kind: 'aborted' });
        }
        if (timeoutSignal.aborted) {
            // Retrying a request that already waited the full timeout would just double the wait.
            const timeoutError = new ProviderError(`${providerName} did not respond in time.`, { kind: 'network' });
            timeoutError.retryable = false;
            throw timeoutError;
        }
        const cause = err instanceof Error ? err.cause : undefined;
        const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined;
        throw new ProviderError(
            `Cannot reach ${providerName} (${code || (err instanceof Error ? err.message : String(err))}).`,
            { kind: 'network' }
        );
    }

    if (!response.ok) {
        const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after'));
        throw errorFromResponse(providerName, response.status, await response.text(), { model, retryAfterMs });
    }
    return response;
}

async function attemptRequest<T>(options: AttemptOptions): Promise<T> {
    const { providerName } = options;
    const response = await attemptFetch(options);
    const text = await response.text();
    try {
        return JSON.parse(text || '{}');
    } catch {
        throw new ProviderError(`${providerName} returned an invalid response.`, { kind: 'bad_response' });
    }
}

/** Run `attempt`, retrying transient failures with a delay that doubles each time. */
async function withRetries<T>(
    attempt: () => Promise<T>,
    { retries, retryDelayMs, signal, onRetry }: Pick<RequestOptions, 'signal' | 'onRetry'> & {
        retries: number;
        retryDelayMs: number;
    }
): Promise<T> {
    for (let n = 0; ; n += 1) {
        try {
            return await attempt();
        } catch (err) {
            if (!isTransient(err) || signal?.aborted) throw err;
            const maxRetries = err.kind === 'rate_limit' && retries === DEFAULT_RETRIES
                ? Math.max(retries, RATE_LIMIT_RETRIES)
                : retries;
            if (n >= maxRetries) throw err;
            const baseDelay = err.retryAfterMs ?? retryDelayMs * 2 ** n;
            const jitterMs = err.retryAfterMs === null && err.kind === 'rate_limit' && baseDelay >= 100
                ? Math.round(Math.random() * Math.min(1000, baseDelay * 0.25))
                : 0;
            const delayMs = baseDelay + jitterMs;
            if (onRetry) {
                onRetry({
                    attempt: n + 1,
                    retries: maxRetries,
                    delayMs,
                    reason: err.status ? `HTTP ${err.status}` : 'connection problem'
                });
            }
            await sleep(delayMs, signal);
        }
    }
}

/**
 * Send a JSON request and return the parsed JSON response, translating failures into ProviderErrors.
 *
 * Transient failures (HTTP 500/502/503/504 and connection errors) are retried with a growing delay.
 * Only use `retries` for requests that are safe to repeat, such as model calls and read-only GETs.
 *
 */
export function requestJson<T = unknown>({
    fetchImpl,
    providerName,
    url,
    method = 'POST',
    headers = {},
    body,
    signal,
    model,
    timeoutMs = 120000,
    retries = 0,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    onRetry
}: RequestOptions) {
    return withRetries(
        () => attemptRequest<T>({ fetchImpl, providerName, url, method, headers, body, signal, model, timeoutMs }),
        { retries, retryDelayMs, signal, onRetry }
    );
}

/**
 * Like `requestJson`, but resolves with the successful Response so the caller can read a streamed
 * body (see ./stream.ts). Retries only cover failures before the response starts; `timeoutMs`
 * limits the whole stream.
 */
export function requestStream({
    fetchImpl,
    providerName,
    url,
    method = 'POST',
    headers = {},
    body,
    signal,
    model,
    timeoutMs = MODEL_REQUEST_TIMEOUT_MS,
    retries = 0,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    onRetry
}: RequestOptions) {
    return withRetries(
        () => attemptFetch({ fetchImpl, providerName, url, method, headers, body, signal, model, timeoutMs }),
        { retries, retryDelayMs, signal, onRetry }
    );
}
