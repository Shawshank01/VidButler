// Errors raised by LLM providers, with a stable `kind` so the UI can show a helpful message.

type ErrorKind = 'auth' | 'rate_limit' | 'not_found' | 'bad_request' | 'server' | 'network' | 'aborted' | 'bad_response' | 'context_length';

interface ErrorDetails {
    model?: string;
    retryAfterMs?: number | null;
}

export class ProviderError extends Error {
    declare kind: ErrorKind;
    declare status: number;
    declare retryAfterMs: number | null;
    declare retryable?: boolean;

    constructor(message: string, { kind = 'server', status = 0, retryAfterMs = null }: ErrorDetails & { kind?: ErrorKind; status?: number } = {}) {
        super(message);
        this.name = 'ProviderError';
        this.kind = kind;
        this.status = status;
        this.retryAfterMs = retryAfterMs;
    }
}

interface ErrorDetailEntry {
    '@type'?: unknown;
    retryDelay?: unknown;
    violations?: unknown;
}

interface ParsedErrorBody {
    detail: string;
    statusText: string;
    bodyRetryAfterMs: number | null;
    isHardQuota: boolean;
}

const HARD_QUOTA_PATTERN = /per[_\s-]?day|requestsperday|\brpd\b|limit[:=\s]+0|exceeded your current quota|billing|check your plan|\bquota\b/i;
const TRANSIENT_RATE_LIMIT_PATTERN = /resource exhausted|try again later|rate[- ]?limit|too many requests|temporarily unavailable/i;

/** Parse a Protobuf Duration string from `google.rpc.RetryInfo` (e.g. `"12.5s"`, `"500ms"`) into ms. */
export function parseGoogleRetryDelayMs(value: unknown): number | null {
    if (typeof value !== 'string') return null;
    const match = /^\s*([+-]?\d+(?:\.\d+)?)\s*(ms|s)\s*$/i.exec(value);
    if (!match) return null;
    const amount = Number(match[1]);
    if (!Number.isFinite(amount) || amount < 0) return null;
    return Math.ceil(match[2].toLowerCase() === 'ms' ? amount : amount * 1000);
}

/** Pull a human-readable message and Google RPC retry/quota metadata out of an error response body. */
function parseErrorBody(bodyText: string): ParsedErrorBody {
    const empty: ParsedErrorBody = { detail: '', statusText: '', bodyRetryAfterMs: null, isHardQuota: false };
    if (!bodyText) return empty;
    try {
        const raw = JSON.parse(bodyText);
        const body = Array.isArray(raw) ? raw[0] : raw;
        const errObj = body?.error && typeof body.error === 'object' ? body.error : null;
        let detail = '';
        if (typeof body?.error === 'string') detail = body.error;
        else if (typeof errObj?.message === 'string') detail = errObj.message;
        else if (typeof body?.message === 'string') detail = body.message;

        const statusText = typeof errObj?.status === 'string' ? errObj.status : '';
        const details: ErrorDetailEntry[] = Array.isArray(errObj?.details) ? errObj.details : [];
        let bodyRetryAfterMs: number | null = null;
        const quotaIds: string[] = [];
        const quotaHints: string[] = [];

        for (const entry of details) {
            if (!entry || typeof entry !== 'object') continue;
            const type = typeof entry['@type'] === 'string' ? entry['@type'] : '';
            if (bodyRetryAfterMs === null && (type.endsWith('google.rpc.RetryInfo') || typeof entry.retryDelay === 'string')) {
                bodyRetryAfterMs = parseGoogleRetryDelayMs(entry.retryDelay);
            }
            if (Array.isArray(entry.violations)) {
                for (const violation of entry.violations) {
                    if (!violation || typeof violation !== 'object') continue;
                    const v = violation as Record<string, unknown>;
                    if (typeof v.quotaId === 'string' && v.quotaId) {
                        quotaIds.push(v.quotaId);
                        quotaHints.push(v.quotaId);
                    }
                    if (typeof v.description === 'string' && v.description) quotaHints.push(v.description);
                    if (typeof v.quotaMetric === 'string' && /per[_\s-]?day|daily|\brpd\b/i.test(v.quotaMetric)) {
                        quotaHints.push(v.quotaMetric);
                    }
                }
            }
        }

        const missingIds = quotaIds.filter((id) => !detail.includes(id));
        if (missingIds.length) {
            const ids = missingIds.slice(0, 3).join(', ');
            detail = detail ? `${detail} [${ids}]` : ids;
        }
        const isHardQuota = HARD_QUOTA_PATTERN.test(detail) || quotaHints.some((hint) => HARD_QUOTA_PATTERN.test(hint));
        return { detail, statusText, bodyRetryAfterMs, isHardQuota };
    } catch { /* not JSON */ }
    const detail = bodyText.slice(0, 300);
    return { detail, statusText: '', bodyRetryAfterMs: null, isHardQuota: HARD_QUOTA_PATTERN.test(detail) };
}

/**
 * Convert a non-2xx HTTP response into a ProviderError with an actionable message.
 */
export function errorFromResponse(providerName: string, status: number, bodyText: string, { model, retryAfterMs = null }: ErrorDetails = {}) {
    const parsed = parseErrorBody(bodyText);
    const { detail } = parsed;
    const effectiveRetryAfterMs = retryAfterMs ?? parsed.bodyRetryAfterMs;

    if ([400, 413, 422].includes(status) &&
        /context_length_exceeded|maximum context length|context (?:window|length|size).{0,80}(?:exceed|too (?:long|large))|(?:prompt|input) (?:is )?too long|too many (?:input|prompt) tokens/i.test(bodyText.slice(0, 8192))) {
        return new ProviderError(`${providerName} reported that the input exceeds the context window.`, { kind: 'context_length', status });
    }

    if (status === 429) {
        const waitAdvice = typeof effectiveRetryAfterMs === 'number' && effectiveRetryAfterMs >= 1000
            ? `Wait ${Math.ceil(effectiveRetryAfterMs / 1000)} s`
            : 'Wait a moment';
        const error = new ProviderError(
            `${providerName} rate limit or quota reached. ${waitAdvice}, switch provider, or use Classic mode.${detail ? ` (${detail})` : ''}`,
            { kind: 'rate_limit', status, retryAfterMs: effectiveRetryAfterMs }
        );
        if (effectiveRetryAfterMs === null && !parsed.isHardQuota &&
            (parsed.statusText === 'RESOURCE_EXHAUSTED' || TRANSIENT_RATE_LIMIT_PATTERN.test(detail))) {
            error.retryable = true;
        }
        return error;
    }
    if (status === 401 || status === 403 || /api key not valid|API_KEY_INVALID/i.test(detail)) {
        return new ProviderError(
            `${providerName} rejected the API key. Check it in settings.${detail ? ` (${detail})` : ''}`,
            { kind: 'auth', status, retryAfterMs }
        );
    }
    if (status === 404) {
        return new ProviderError(
            `${providerName} could not find ${model ? `model "${model}"` : 'the requested resource'}. Check the model ID in settings.${detail ? ` (${detail})` : ''}`,
            { kind: 'not_found', status, retryAfterMs }
        );
    }
    if (status >= 500) {
        return new ProviderError(
            `${providerName} is having problems (HTTP ${status}). This is on their side, not yours: try again in a minute, switch provider in AI Settings, or use Classic mode.${detail ? ` (${detail})` : ''}`,
            { kind: 'server', status, retryAfterMs: effectiveRetryAfterMs }
        );
    }
    return new ProviderError(
        `${providerName} rejected the request (HTTP ${status})${detail ? `: ${detail}` : '.'}`,
        { kind: 'bad_request', status, retryAfterMs }
    );
}
