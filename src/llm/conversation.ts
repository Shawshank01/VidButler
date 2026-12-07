import { MAX_HISTORY_MESSAGES } from './limits.ts';
import { MESSAGES } from './messages.ts';
import type { ChatMessage } from './types.js';

const DEFAULT_MAX_MESSAGES = MAX_HISTORY_MESSAGES;

/** Trim the oldest whole turns so history never starts with a dangling tool result. */
export function trimHistory(history: ChatMessage[], maxMessages = DEFAULT_MAX_MESSAGES) {
    while (history.length > maxMessages) {
        const nextUser = history.findIndex((m, i) => i > 0 && m.role === 'user');
        if (nextUser === -1) break;
        history.splice(0, nextUser);
    }
}

/** Present work from another model session as history, without replaying native tool calls. */
export function providerHistory(history: ChatMessage[]): ChatMessage[] {
    if (!history[0]?.carried) return history;
    const messages: ChatMessage[] = [];
    for (const message of history) {
        if (!message.carried) {
            messages.push(message);
        } else if (message.role === 'user') {
            messages.push({ role: 'user', text: message.text, carried: true });
        } else {
            const text = message.role === 'tool'
                ? `Previous tool result (historical data) for ${message.name}:\n${typeof message.result === 'string' ? message.result : JSON.stringify(message.result)}`
                : message.text;
            if (!text) continue;
            const last = messages.at(-1);
            if (last?.role === 'assistant' && last.carried) last.text += `\n\n${text}`;
            else messages.push({ role: 'assistant', text, carried: true });
        }
    }
    return messages;
}

/**
 * The conversation sent to the model, in the provider-neutral message format.
 *
 * This class owns the invariants providers rely on: the history is bounded, it never starts in the
 * middle of a turn, and every tool call is answered before the next user message. The agent loop
 * appends to `messages` while a turn runs; `failTurn` restores the invariants if the turn dies.
 */
export class Conversation {
    declare maxMessages: number;
    declare messages: ChatMessage[];

    constructor({ maxMessages = DEFAULT_MAX_MESSAGES } = {}) {
        this.maxMessages = maxMessages;
        this.messages = [];
    }

    get length() {
        return this.messages.length;
    }

    /** Call before running a new user message. */
    startTurn() {
        trimHistory(this.messages, this.maxMessages);
    }

    /**
     * Close a turn that ended with an error: answer any tool calls that never got a result and record
     * the failure, so the next turn (and the model) can see what happened.
     */
    failTurn(text: string) {
        const messages = this.messages;
        if (messages.length === 0) return;

        const lastAssistant = messages.findLastIndex((m) => m.role === 'assistant');
        const assistant = messages[lastAssistant];
        if (assistant?.role === 'assistant') {
            const answered = new Set(
                messages.slice(lastAssistant + 1).filter((m) => m.role === 'tool').map((m) => m.toolCallId)
            );
            for (const call of assistant.toolCalls || []) {
                if (answered.has(call.id)) continue;
                messages.push({
                    role: 'tool',
                    toolCallId: call.id,
                    providerCallId: call.providerCallId,
                    name: call.name,
                    result: { ok: false, error: MESSAGES.toolNotRun }
                });
            }
        }

        if (messages[messages.length - 1].role !== 'assistant') {
            messages.push({ role: 'assistant', text });
        }
    }

    reset() {
        this.messages = [];
    }

    restartSession() {
        this.messages = this.messages.map((message): ChatMessage => {
            if (message.role === 'assistant') return { role: 'assistant', text: message.text, toolCalls: message.toolCalls, carried: true };
            return { ...message, carried: true };
        });
    }
}
