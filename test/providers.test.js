import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GeminiProvider, DEFAULT_GEMINI_MODEL, toGeminiDeclaration } from '../src/llm/providers/gemini.ts';
import { getToolDeclarations } from '../src/llm/tool-registry.ts';
import { OllamaProvider } from '../src/llm/providers/ollama.ts';
import { OpenAICompatibleProvider } from '../src/llm/providers/openai-compatible.ts';
import { createProvider } from '../src/llm/providers/index.ts';
import { ProviderError, parseGoogleRetryDelayMs } from '../src/llm/errors.ts';
import { requestJson, parseRetryAfterMs, DEFAULT_RETRIES, DEFAULT_RETRY_DELAY_MS } from '../src/llm/providers/http.ts';
import { MAX_RETRY_AFTER_MS, RATE_LIMIT_RETRIES } from '../src/llm/limits.ts';

const TOOLS = [
    {
        name: 'list_formats',
        description: 'List formats',
        parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] }
    }
];

test('Vertex AI Express uses non-streaming GenerateContent and returns token usage', async () => {
    const fetchImpl = fakeFetch([{ json: {
        candidates: [{ content: { role: 'model', parts: [{ text: 'Summary' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 9, thoughtsTokenCount: 5, candidatesTokenCount: 2 }
    } }]);
    const provider = createProvider({ type: 'vertex-ai', apiKey: 'key' }, { fetchImpl });
    const reply = await provider.chat({ system: 'Summarize captions.', messages: [{ role: 'user', text: 'Caption text' }] });
    assert.equal(reply.text, 'Summary');
    assert.deepEqual(reply.toolCalls, []);
    assert.equal(reply.stats.promptTokens, 9);
    assert.equal(reply.stats.thoughtTokens, 5);
    assert.equal(reply.stats.outputTokens, 2);
    assert.equal(fetchImpl.calls[0].url, 'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-3.8-flash:generateContent');
    assert.deepEqual(fetchImpl.calls[0].body.systemInstruction, { parts: [{ text: 'Summarize captions.' }] });
});

test('Vertex AI Express rejects a tool call when its stream ends before completion', async () => {
    const chunk = { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'list_formats', args: {} } }] } }] };
    const fetchImpl = async () => new Response(`data: ${JSON.stringify(chunk)}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
    const provider = createProvider({ type: 'vertex-ai', apiKey: 'key' }, { fetchImpl });
    await assert.rejects(provider.chat({ messages: [{ role: 'user', text: 'List formats' }], onTextDelta: () => {} }), {
        kind: 'bad_response', message: /before completing/
    });
});

/** Build a fake fetch that records requests and returns queued JSON responses. */
function fakeFetch(responses) {
    const calls = [];
    const queue = [...responses];
    const impl = async (url, init) => {
        calls.push({ url, init, body: init.body ? JSON.parse(init.body) : undefined });
        const next = queue.shift();
        if (next instanceof Error) throw next;
        const { status = 200, json, headers } = next;
        return {
            ok: status >= 200 && status < 300,
            status,
            headers: new Headers(headers || {}),
            text: async () => (typeof json === 'string' ? json : JSON.stringify(json))
        };
    };
    impl.calls = calls;
    return impl;
}

test('Cohere: reassembles interleaved streamed calls and sends their results back', async () => {
    const toolEvent = (type, index, tool_calls) => ({ type, index, delta: { message: { tool_calls } } });
    const events = [
        { type: 'tool-plan-delta', delta: { message: { tool_plan: 'Planning' } } },
        toolEvent('tool-call-start', 0, { id: 'call-a', function: { name: 'list_formats', arguments: '' } }),
        toolEvent('tool-call-start', 1, { id: 'call-b', function: { name: 'list_downloads', arguments: '' } }),
        toolEvent('tool-call-delta', 0, { function: { arguments: '{"url":' } }),
        toolEvent('tool-call-delta', 1, { function: { arguments: '{}' } }),
        toolEvent('tool-call-delta', 0, { function: { arguments: '"https://x.test/v"}' } }),
        { type: 'tool-call-end', index: 1 },
        { type: 'tool-call-end', index: 0 },
        { type: 'message-end', delta: { finish_reason: 'TOOL_CALL' } }
    ];
    const requests = [];
    const provider = createProvider({ type: 'cohere', apiKey: 'test-key', model: 'command-a-03-2025' }, {
        fetchImpl: async (_url, init) => {
            requests.push(JSON.parse(init.body));
            return requests.length === 1
                ? new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } })
                : Response.json({ finish_reason: 'COMPLETE', message: { content: [{ type: 'thinking', thinking: 'Private plan' }, { type: 'text', text: 'Done.' }] } });
        }
    });
    const messages = [{ role: 'user', text: 'List formats' }];
    const deltas = [];
    const reply = await provider.chat({ system: 'Help with videos', messages, tools: TOOLS, onTextDelta: (delta) => deltas.push(delta) });
    assert.deepEqual(deltas, []);
    assert.deepEqual(reply.toolCalls, [
        { id: 'call-a', name: 'list_formats', args: { url: 'https://x.test/v' } },
        { id: 'call-b', name: 'list_downloads', args: {} }
    ]);
    assert.equal(requests[0].model, 'command-a-03-2025');
    assert.deepEqual(requests[0].messages[0], { role: 'system', content: 'Help with videos' });
    assert.deepEqual(requests[0].tools, [{ type: 'function', function: TOOLS[0] }]);

    messages.push({ role: 'assistant', text: reply.text, toolCalls: reply.toolCalls });
    for (const call of reply.toolCalls) messages.push({ role: 'tool', toolCallId: call.id, result: { ok: true } });
    const followUp = await provider.chat({ messages, tools: TOOLS });
    assert.equal(followUp.text, 'Done.');
    assert.equal(requests[1].stream, false);
    assert.deepEqual(requests[1].messages[1].tool_calls, [
        { id: 'call-a', type: 'function', function: { name: 'list_formats', arguments: '{"url":"https://x.test/v"}' } },
        { id: 'call-b', type: 'function', function: { name: 'list_downloads', arguments: '{}' } }
    ]);
    assert.deepEqual(requests[1].messages.slice(2), ['call-a', 'call-b'].map((id) => ({
        role: 'tool', tool_call_id: id, content: '{"ok":true}'
    })));
});

test('Cohere: an interrupted stream is not returned as a completed reply', async () => {
    const fetchImpl = async () => new Response('data: {"type":"content-delta","delta":{"message":{"content":{"text":"Partial"}}}}\n\n', {
        headers: { 'Content-Type': 'text/event-stream' }
    });
    const provider = createProvider({ type: 'cohere', apiKey: 'test-key' }, { fetchImpl });
    const deltas = [];
    await assert.rejects(provider.chat({ messages: [{ role: 'user', text: 'hi' }], onTextDelta: (text) => deltas.push(text) }), {
        kind: 'bad_response', message: /before completing/
    });
    assert.deepEqual(deltas, ['Partial']);
});

test('default Gemini model is gemini-3.5-flash-lite', () => {
    assert.equal(DEFAULT_GEMINI_MODEL, 'gemini-3.5-flash-lite');
    assert.equal(new GeminiProvider({ apiKey: 'k' }).model, 'gemini-3.5-flash-lite');
});

test('Gemini: request shape, key in header (not URL), tool declarations, function call parsing', async () => {
    const fetchImpl = fakeFetch([
        {
            json: {
                id: 'int_call_1',
                status: 'requires_action',
                model: 'gemini-3.5-flash-lite',
                steps: [
                    {
                        type: 'function_call',
                        id: 'call_1',
                        name: 'list_formats',
                        arguments: { url: 'https://x.test/v' }
                    }
                ]
            }
        }
    ]);
    const provider = new GeminiProvider({ apiKey: 'SECRET', fetchImpl });
    const reply = await provider.chat({
        system: 'be helpful',
        messages: [{ role: 'user', text: 'formats please' }],
        tools: TOOLS
    });

    const call = fetchImpl.calls[0];
    assert.equal(
        call.url,
        'https://generativelanguage.googleapis.com/v1beta/interactions'
    );
    assert.ok(!call.url.includes('SECRET'), 'API key must not be in the URL');
    assert.equal(call.init.headers['x-goog-api-key'], 'SECRET');
    assert.equal(call.body.model, 'gemini-3.5-flash-lite');
    assert.equal(call.body.system_instruction, 'be helpful');
    assert.equal(call.body.input, 'formats please');
    assert.equal(call.body.tools[0].type, 'function');
    assert.equal(call.body.tools[0].name, 'list_formats');

    assert.equal(reply.toolCalls.length, 1);
    assert.equal(reply.toolCalls[0].name, 'list_formats');
    assert.deepEqual(reply.toolCalls[0].args, { url: 'https://x.test/v' });
    assert.equal(reply.text, '');
});

test('Gemini: thinking level defaults to low and is sent as generation_config', async () => {
    const reply = { json: { id: 'int_1', status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'hi' }] }], usage: { total_input_tokens: 120, total_thought_tokens: 7, total_output_tokens: 3 } } };
    const messages = [{ role: 'user', text: 'x' }];

    const fetchDefault = fakeFetch([reply]);
    const result = await new GeminiProvider({ apiKey: 'k', fetchImpl: fetchDefault }).chat({ system: '', messages });
    assert.deepEqual(fetchDefault.calls[0].body.generation_config, { thinking_level: 'low' });
    assert.equal(result.stats.thinkingLevel, 'low');
    assert.equal(result.stats.thoughtTokens, 7);
    assert.equal(result.stats.promptTokens, 120);
    assert.ok(result.stats.ms >= 0);

    const fetchHigh = fakeFetch([reply]);
    await new GeminiProvider({ apiKey: 'k', thinkingLevel: 'high', fetchImpl: fetchHigh }).chat({ system: '', messages });
    assert.equal(fetchHigh.calls[0].body.generation_config.thinking_level, 'high');

    // 'minimal' is rejected by Gemini 3.8 Flash, so unknown values fall back to the default.
    const fetchBad = fakeFetch([reply]);
    await new GeminiProvider({ apiKey: 'k', thinkingLevel: 'minimal', fetchImpl: fetchBad }).chat({ system: '', messages });
    assert.equal(fetchBad.calls[0].body.generation_config.thinking_level, 'low');

    // An empty string means "use the model's own default": nothing is sent.
    const fetchNone = fakeFetch([reply]);
    await new GeminiProvider({ apiKey: 'k', thinkingLevel: '', fetchImpl: fetchNone }).chat({ system: '', messages });
    assert.equal('generation_config' in fetchNone.calls[0].body, false);
});

test('Gemini: a model that rejects thinkingLevel is retried once without it', async () => {
    const fetchImpl = fakeFetch([
        { status: 400, json: { error: { message: 'Thinking level is not supported for this model.' } } },
        { json: { id: 'int_retry', status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'ok' }] }] } }
    ]);
    const provider = new GeminiProvider({ apiKey: 'k', model: 'gemini-2.5-flash', fetchImpl });
    const reply = await provider.chat({ system: '', messages: [{ role: 'user', text: 'x' }] });
    assert.equal(reply.text, 'ok');
    assert.equal(fetchImpl.calls.length, 2);
    assert.ok('generation_config' in fetchImpl.calls[0].body);
    assert.ok(!('generation_config' in fetchImpl.calls[1].body));

    // Unrelated 400 errors are not retried.
    const other = fakeFetch([{ status: 400, json: { error: { message: 'Invalid JSON payload' } } }]);
    const err = await new GeminiProvider({ apiKey: 'k', fetchImpl: other })
        .chat({ system: '', messages: [{ role: 'user', text: 'x' }] })
        .catch((e) => e);
    assert.equal(err.kind, 'bad_request');
    assert.equal(other.calls.length, 1);
});

test('Gemini: tools without parameters are declared without a parameters object', async () => {
    assert.deepEqual(
        toGeminiDeclaration({ name: 'x', description: 'd', parameters: { type: 'object', properties: {} } }),
        { type: 'function', name: 'x', description: 'd' }
    );
    const withParams = { name: 'y', description: 'd', parameters: { type: 'object', properties: { a: { type: 'string' } } } };
    assert.deepEqual(toGeminiDeclaration(withParams), { type: 'function', ...withParams });

    const fetchImpl = fakeFetch([{ json: { id: 'int_tools', status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'hi' }] }] } }]);
    await new GeminiProvider({ apiKey: 'k', fetchImpl }).chat({
        system: '',
        messages: [{ role: 'user', text: 'x' }],
        tools: getToolDeclarations()
    });
    const declared = fetchImpl.calls[0].body.tools;
    assert.equal(declared.length, getToolDeclarations().length);
    for (const d of declared) {
        assert.equal(d.type, 'function');
        if ('parameters' in d) {
            assert.ok(Object.keys(d.parameters.properties).length > 0, `${d.name} has empty properties`);
        }
    }
    assert.ok(!('parameters' in declared.find((d) => d.name === 'list_downloads')));
});

test('Gemini: multi-turn chains with previous_interaction_id and tool results', async () => {
    const fetchImpl = fakeFetch([{ json: { id: 'int_turn2', status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'done' }] }] } }]);
    const provider = new GeminiProvider({ apiKey: 'k', fetchImpl });

    await provider.chat({
        system: '',
        messages: [
            { role: 'user', text: 'go' },
            {
                role: 'assistant',
                text: '',
                toolCalls: [
                    { id: 'id-a', providerCallId: 'id-a', name: 'a', args: {} },
                    { id: 'id-b', providerCallId: 'id-b', name: 'b', args: {} }
                ],
                raw: { provider: 'gemini', interactionId: 'int_turn1' }
            },
            { role: 'tool', toolCallId: 'id-a', providerCallId: 'id-a', name: 'a', result: { ok: true } },
            { role: 'tool', toolCallId: 'id-b', providerCallId: 'id-b', name: 'b', result: { ok: false, error: 'x' } }
        ],
        tools: TOOLS
    });

    const call = fetchImpl.calls[0];
    assert.equal(call.body.previous_interaction_id, 'int_turn1');
    assert.equal(call.body.input.length, 2);
    assert.equal(call.body.input[0].type, 'function_result');
    assert.equal(call.body.input[0].name, 'a');
    assert.equal(call.body.input[0].call_id, 'id-a');
    assert.deepEqual(call.body.input[0].result, [{ type: 'text', text: '{"ok":true}' }]);
    assert.equal(call.body.input[1].type, 'function_result');
    assert.equal(call.body.input[1].name, 'b');
    assert.equal(call.body.input[1].call_id, 'id-b');
    assert.deepEqual(call.body.input[1].result, [{ type: 'text', text: '{"ok":false,"error":"x"}' }]);
});

test('Gemini: multi-turn input uses typed steps without empty text parts', async () => {
    const fetchImpl = fakeFetch([{ json: { id: 'int_turn3', status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'ok' }] }] } }]);
    const provider = new GeminiProvider({ apiKey: 'k', fetchImpl });

    await provider.chat({
        system: '',
        messages: [
            { role: 'user', text: 'first question' },
            {
                role: 'assistant',
                text: '',
                toolCalls: [{ id: 'call-1', name: 'download_video', args: {} }]
            },
            { role: 'tool', toolCallId: 'call-1', name: 'download_video', result: 'saved' },
            { role: 'assistant', text: 'Done with first', toolCalls: [] },
            { role: 'user', text: 'second question' }
        ],
        tools: TOOLS
    });

    const call = fetchImpl.calls[0];
    assert.deepEqual(call.body.input, [
        { type: 'user_input', content: [{ type: 'text', text: 'first question' }] },
        { type: 'function_call', id: 'call-1', name: 'download_video', arguments: {} },
        { type: 'function_result', name: 'download_video', call_id: 'call-1', result: [{ type: 'text', text: 'saved' }] },
        { type: 'model_output', content: [{ type: 'text', text: 'Done with first' }] },
        { type: 'user_input', content: [{ type: 'text', text: 'second question' }] }
    ]);
});

test('Gemini: error mapping (404 model, 429 quota, bad key, no key)', async () => {
    const run = async (response) => {
        const provider = new GeminiProvider({ apiKey: 'k', fetchImpl: fakeFetch([response]) });
        return provider.chat({ system: '', messages: [{ role: 'user', text: 'x' }] }).catch((e) => e);
    };

    const notFound = await run({ status: 404, json: { error: { message: 'models/x is not found' } } });
    assert.ok(notFound instanceof ProviderError);
    assert.equal(notFound.kind, 'not_found');
    assert.match(notFound.message, /gemini-3\.5-flash-lite/);
    assert.match(notFound.message, /model ID/i);

    const quota = await run({ status: 429, json: { error: { message: 'quota' } } });
    assert.equal(quota.kind, 'rate_limit');
    assert.match(quota.message, /Classic mode/);

    const badKey = await run({ status: 400, json: { error: { message: 'API key not valid. Please pass a valid API key.' } } });
    assert.equal(badKey.kind, 'auth');

    const noKey = await new GeminiProvider({ fetchImpl: fakeFetch([]) })
        .chat({ system: '', messages: [] })
        .catch((e) => e);
    assert.equal(noKey.kind, 'auth');
});

test('Gemini: blocked / malformed responses become errors', async () => {
    const blocked = new GeminiProvider({
        apiKey: 'k',
        fetchImpl: fakeFetch([{ json: { promptFeedback: { blockReason: 'SAFETY' } } }])
    });
    const err = await blocked.chat({ system: '', messages: [{ role: 'user', text: 'x' }] }).catch((e) => e);
    assert.equal(err.kind, 'bad_response');
    assert.match(err.message, /SAFETY/);
});

test('Gemini rejects a legacy candidates response without interaction steps', async () => {
    const provider = new GeminiProvider({
        apiKey: 'k',
        fetchImpl: fakeFetch([{ json: { candidates: [{ content: { parts: [{ text: 'old response' }] } }] } }])
    });
    const error = await provider.chat({ system: '', messages: [{ role: 'user', text: 'x' }] }).catch((e) => e);
    assert.equal(error.kind, 'bad_response');
});

test('Gemini: network failure and abort', async () => {
    const down = new GeminiProvider({ apiKey: 'k', retries: 0, fetchImpl: fakeFetch([new TypeError('fetch failed')]) });
    const err = await down.chat({ system: '', messages: [] }).catch((e) => e);
    assert.equal(err.kind, 'network');

    const controller = new AbortController();
    controller.abort();
    const aborting = new GeminiProvider({ apiKey: 'k', fetchImpl: fakeFetch([new Error('aborted')]) });
    const err2 = await aborting.chat({ system: '', messages: [], signal: controller.signal }).catch((e) => e);
    assert.equal(err2.kind, 'aborted');
});

test('Gemini streaming keeps accumulated text when the final chunk has no text', async () => {
    const chunks = [
        'data: {"event_type":"step.start","index":0,"step":{"type":"model_output"}}\n\n',
        'data: {"event_type":"step.delta","index":0,"delta":{"type":"text","text":"hello "}}\n\n',
        'data: {"event_type":"interaction.completed","interaction":{"id":"int_text","status":"completed","usage":{"total_input_tokens":1}}}\n\n'
    ];
    const fetchImpl = async () => ({
        ok: true,
        body: new ReadableStream({
            start(controller) {
                for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
                controller.close();
            }
        })
    });
    const deltas = [];
    const provider = new GeminiProvider({ apiKey: 'k', fetchImpl });
    const reply = await provider.chat({
        system: '',
        messages: [{ role: 'user', text: 'hi' }],
        onTextDelta: (delta) => deltas.push(delta)
    });
    assert.deepEqual(deltas, ['hello ']);
    assert.equal(reply.text, 'hello');
});

test('Gemini streaming keeps tool calls when the final chunk has no content', async () => {
    const chunks = [
        'data: {"event_type":"step.start","index":0,"step":{"type":"function_call","id":"call_1","name":"list_formats","arguments":{"url":"https://x.test/v"}}}\n\n',
        'data: {"event_type":"interaction.completed","interaction":{"id":"int_tool","status":"requires_action"}}\n\n'
    ];
    const fetchImpl = async () => ({
        ok: true,
        body: new ReadableStream({
            start(controller) {
                for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
                controller.close();
            }
        })
    });
    const provider = new GeminiProvider({ apiKey: 'k', fetchImpl });
    const reply = await provider.chat({
        system: '',
        messages: [{ role: 'user', text: 'list formats' }],
        onTextDelta: () => { }
    });
    assert.equal(reply.text, '');
    assert.equal(reply.toolCalls.length, 1);
    assert.equal(reply.toolCalls[0].name, 'list_formats');
    assert.deepEqual(reply.toolCalls[0].args, { url: 'https://x.test/v' });
});

test('Gemini streaming captures tool arguments streamed via partial_arguments', async () => {
    const chunks = [
        'data: {"event_type":"step.start","index":0,"step":{"type":"function_call","name":"list_formats","id":"call_1"}}\n\n',
        'data: {"event_type":"step.delta","index":0,"delta":{"type":"arguments","partial_arguments":"{\\"url\\":\\"https://x.test/v\\"}"}}\n\n',
        'data: {"event_type":"step.stop","index":0}\n\n',
        'data: {"event_type":"interaction.completed","interaction":{"id":"int_tool","status":"requires_action"}}\n\n'
    ];
    const fetchImpl = async () => ({
        ok: true,
        body: new ReadableStream({
            start(controller) {
                for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
                controller.close();
            }
        })
    });
    const provider = new GeminiProvider({ apiKey: 'k', fetchImpl });
    const reply = await provider.chat({
        system: '',
        messages: [{ role: 'user', text: 'formats please' }],
        onTextDelta: () => { }
    });
    assert.equal(reply.toolCalls.length, 1);
    assert.equal(reply.toolCalls[0].name, 'list_formats');
    assert.deepEqual(reply.toolCalls[0].args, { url: 'https://x.test/v' });
});

test('Gemini retries a truncated tool call without streaming, using the same input', async () => {
    const bodies = [];
    const retries = [];
    const result = { id: 'int_recovered', status: 'completed', output_text: 'Recovered.' };
    const gemini = new GeminiProvider({
        apiKey: 'k',
        fetchImpl: async (_url, init) => {
            bodies.push(JSON.parse(init.body));
            if (bodies.length === 1) {
                return new Response('data: {"event_type":"step.start","step":{"type":"function_call","name":"delete_files"}}\n\n');
            }
            return Response.json(result);
        }
    });

    const reply = await gemini.chat({
        messages: [{ role: 'user', text: 'What did you save?' }],
        onTextDelta: () => assert.fail('No text was streamed'),
        onRetry: (info) => retries.push(info)
    });
    assert.equal(reply.text, result.output_text);
    assert.deepEqual(reply.toolCalls, []);
    assert.equal(reply.raw.interactionId, result.id);
    assert.equal(bodies.length, 2);
    assert.deepEqual(bodies[0], { ...bodies[1], stream: true });
    assert.equal(retries.length, 1);
});

test('Gemini reports an error event without retrying after text has streamed', async () => {
    const chunks = [
        'data: {"event_type":"step.delta","delta":{"type":"text","text":"Partial reply"}}\n\n',
        'data: {"event_type":"error","error":{"code":"gateway_timeout","message":"Deadline expired"}}\n\n'
    ];
    const deltas = [];
    const gemini = new GeminiProvider({ apiKey: 'k', fetchImpl: async () => new Response(chunks.join('')) });
    await assert.rejects(gemini.chat({
        messages: [{ role: 'user', text: 'hello' }],
        onTextDelta: (text) => deltas.push(text),
        onRetry: () => assert.fail('Retrying could duplicate the streamed text')
    }), /Deadline expired/);
    assert.deepEqual(deltas, ['Partial reply']);
});

test('Gemini: testConnection uses a free GET on the model', async () => {
    const fetchImpl = fakeFetch([{ json: { name: 'models/gemini-3.5-flash-lite', displayName: 'Gemini 3.5 Flash Lite' } }]);
    const provider = new GeminiProvider({ apiKey: 'k', fetchImpl });
    const res = await provider.testConnection();
    assert.equal(res.ok, true);
    assert.equal(fetchImpl.calls[0].init.method, 'GET');
    assert.match(res.message, /Gemini 3\.5 Flash Lite/);
});

test('Ollama: request shape and tool call parsing (object and string arguments)', async () => {
    const fetchImpl = fakeFetch([
        {
            json: {
                message: {
                    role: 'assistant',
                    content: '',
                    tool_calls: [
                        { function: { name: 'list_formats', arguments: { url: 'https://x.test/1' } } },
                        { function: { name: 'list_formats', arguments: '{"url":"https://x.test/2"}' } }
                    ]
                }
            }
        }
    ]);
    const provider = new OllamaProvider({ model: 'qwen3:4b', fetchImpl });
    const reply = await provider.chat({
        system: 'sys',
        messages: [
            { role: 'user', text: 'hi' },
            { role: 'assistant', text: '', toolCalls: [{ id: '1', name: 'list_formats', args: { url: 'u' } }] },
            { role: 'tool', toolCallId: '1', name: 'list_formats', result: { ok: true } }
        ],
        tools: TOOLS
    });

    const body = fetchImpl.calls[0].body;
    assert.equal(fetchImpl.calls[0].url, 'http://127.0.0.1:11434/api/chat');
    assert.equal(body.stream, false);
    assert.equal(body.messages[0].role, 'system');
    assert.deepEqual(body.messages[2].tool_calls, [{ function: { name: 'list_formats', arguments: { url: 'u' } } }]);
    assert.deepEqual(body.messages[3], { role: 'tool', tool_name: 'list_formats', content: '{"ok":true}' });
    assert.equal(body.tools[0].type, 'function');

    assert.equal(reply.toolCalls.length, 2);
    assert.deepEqual(reply.toolCalls[1].args, { url: 'https://x.test/2' });
    assert.notEqual(reply.toolCalls[0].id, reply.toolCalls[1].id);
});

test('Ollama: friendly errors', async () => {
    const down = new OllamaProvider({ retries: 0, fetchImpl: fakeFetch([new TypeError('fetch failed')]) });
    const e1 = await down.chat({ system: '', messages: [] }).catch((e) => e);
    assert.equal(e1.kind, 'network');
    assert.match(e1.message, /Is Ollama running/);

    const noTools = new OllamaProvider({
        model: 'tiny',
        fetchImpl: fakeFetch([{ status: 400, json: { error: 'registry.ollama.ai/library/tiny does not support tools' } }])
    });
    const e2 = await noTools.chat({ system: '', messages: [], tools: TOOLS }).catch((e) => e);
    assert.match(e2.message, /does not support tool calling/);
});

test('Ollama: Auto discovers the allocated context of the selected running model', async () => {
    const fetchImpl = fakeFetch([{ json: { models: [
        { name: 'other', context_length: 250000 },
        { name: 'fixture:latest', context_length: 16384 }
    ] } }]);
    const provider = new OllamaProvider({ model: 'fixture', fetchImpl });
    assert.equal(await provider.contextLength(), 16384);
    assert.match(fetchImpl.calls[0].url, /\/api\/ps$/);
    const missing = new OllamaProvider({ model: 'absent', fetchImpl: fakeFetch([{ json: { models: [] } }]) });
    assert.equal(await missing.contextLength(), undefined);
});

test('Ollama: testConnection detects a missing model', async () => {
    const provider = new OllamaProvider({
        model: 'qwen3:4b',
        fetchImpl: fakeFetch([{ json: { models: [{ name: 'llama3.1:8b' }] } }])
    });
    const res = await provider.testConnection();
    assert.equal(res.ok, false);
    assert.match(res.message, /ollama pull qwen3:4b/);
});

test('OpenAI-compatible: request shape and tool call parsing', async () => {
    const fetchImpl = fakeFetch([
        {
            json: {
                choices: [
                    {
                        message: {
                            role: 'assistant',
                            content: null,
                            tool_calls: [
                                { id: 'call_1', type: 'function', function: { name: 'list_formats', arguments: '{"url":"https://x.test/v"}' } },
                                { id: 'call_2', type: 'function', function: { name: 'list_formats', arguments: 'not json' } }
                            ]
                        }
                    }
                ]
            }
        }
    ]);
    const provider = new OpenAICompatibleProvider({
        apiKey: 'sk-test',
        model: 'gpt-x',
        baseUrl: 'https://api.example.com/v1/',
        fetchImpl
    });
    const reply = await provider.chat({
        system: 'sys',
        messages: [
            { role: 'user', text: 'hi' },
            { role: 'assistant', text: '', toolCalls: [{ id: 'call_0', name: 'list_formats', args: { url: 'u' } }] },
            { role: 'tool', toolCallId: 'call_0', name: 'list_formats', result: { ok: true } }
        ],
        tools: TOOLS
    });

    const call = fetchImpl.calls[0];
    assert.equal(call.url, 'https://api.example.com/v1/chat/completions');
    assert.equal(call.init.headers.Authorization, 'Bearer sk-test');
    assert.equal(call.body.messages[2].tool_calls[0].function.arguments, '{"url":"u"}');
    assert.deepEqual(call.body.messages[3], { role: 'tool', tool_call_id: 'call_0', content: '{"ok":true}' });

    assert.equal(reply.toolCalls[0].id, 'call_1');
    assert.deepEqual(reply.toolCalls[0].args, { url: 'https://x.test/v' });
    assert.deepEqual(reply.toolCalls[1].args, {});
});

test('OpenAI-compatible: streams response text deltas via SSE', async () => {
    let capturedCall;
    const chunks = [
        'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"hello "}}]}\n\n',
        ': ping\n\n',
        'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"world!"}}]}\n\n',
        'data: [DONE]\n\n'
    ];
    const fetchImpl = async (url, init) => {
        capturedCall = { url, init, body: init.body ? JSON.parse(init.body) : undefined };
        return {
            ok: true,
            status: 200,
            body: new ReadableStream({
                start(controller) {
                    for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
                    controller.close();
                }
            })
        };
    };

    const provider = new OpenAICompatibleProvider({
        apiKey: 'key-123',
        model: 'lfm-1.7b',
        baseUrl: 'http://127.0.0.1:8080/v1',
        fetchImpl
    });

    const deltas = [];
    const reply = await provider.chat({
        system: 'be brief',
        messages: [{ role: 'user', text: 'hi' }],
        onTextDelta: (d) => deltas.push(d)
    });

    assert.equal(capturedCall.url, 'http://127.0.0.1:8080/v1/chat/completions');
    assert.equal(capturedCall.body.stream, true);
    assert.deepEqual(deltas, ['hello ', 'world!']);
    assert.equal(reply.text, 'hello world!');
    assert.deepEqual(reply.toolCalls, []);
});

test('OpenAI-compatible: streams tool calls split across SSE chunks', async () => {
    const chunks = [
        'data: {"id":"c2","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"list_formats","arguments":"{\\"url\\":"}}]}}]}\n\n',
        'data: {"id":"c2","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"https://x.test/v\\"}"}}]}}]}\n\n',
        'data: {"id":"c2","choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"call_2","type":"function","function":{"name":"download_video","arguments":{"url":"https://x.test/2"}}}]}}]}\n\n',
        'data: {"id":"c2","choices":[{"index":0,"delta":{}}]}\n\n',
        'data: [DONE]\n\n'
    ];
    const fetchImpl = async () => ({
        ok: true,
        status: 200,
        body: new ReadableStream({
            start(controller) {
                for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
                controller.close();
            }
        })
    });

    const provider = new OpenAICompatibleProvider({
        model: 'lfm-1.7b',
        baseUrl: 'http://127.0.0.1:8080/v1',
        fetchImpl
    });

    const reply = await provider.chat({
        system: '',
        messages: [{ role: 'user', text: 'get formats' }],
        tools: TOOLS,
        onTextDelta: () => { }
    });

    assert.equal(reply.toolCalls.length, 2);
    assert.equal(reply.toolCalls[0].id, 'call_1');
    assert.equal(reply.toolCalls[0].name, 'list_formats');
    assert.deepEqual(reply.toolCalls[0].args, { url: 'https://x.test/v' });
    assert.equal(reply.toolCalls[1].id, 'call_2');
    assert.equal(reply.toolCalls[1].name, 'download_video');
    assert.deepEqual(reply.toolCalls[1].args, { url: 'https://x.test/2' });
});

test('OpenAI-compatible: streaming error cases', async () => {
    // Malformed JSON in SSE
    const badJsonFetch = async () => ({
        ok: true,
        status: 200,
        body: new ReadableStream({
            start(controller) {
                controller.enqueue(new TextEncoder().encode('data: not json\n\n'));
                controller.close();
            }
        })
    });
    const p1 = new OpenAICompatibleProvider({ model: 'm', fetchImpl: badJsonFetch });
    const err1 = await p1.chat({ system: '', messages: [], onTextDelta: () => { } }).catch((e) => e);
    assert.equal(err1.kind, 'bad_response');
    assert.match(err1.message, /invalid streaming data/);

    // Empty stream ([DONE] only)
    const emptyFetch = async () => ({
        ok: true,
        status: 200,
        body: new ReadableStream({
            start(controller) {
                controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
                controller.close();
            }
        })
    });
    const p2 = new OpenAICompatibleProvider({ model: 'm', fetchImpl: emptyFetch });
    const err2 = await p2.chat({ system: '', messages: [], onTextDelta: () => { } }).catch((e) => e);
    assert.equal(err2.kind, 'bad_response');
    assert.match(err2.message, /returned no answer/);
});

const okReply = { json: { id: 'int_ok', status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'ok' }] }] } };
const busy503 = { status: 503, json: { error: { message: 'This model is currently experiencing high demand.' } } };
const userMessages = [{ role: 'user', text: 'x' }];

test('retry: a temporary 503 is retried automatically and then succeeds', async () => {
    const fetchImpl = fakeFetch([...Array(DEFAULT_RETRIES).fill(busy503), okReply]);
    const retries = [];
    const provider = new GeminiProvider({ apiKey: 'k', retryDelayMs: 1, fetchImpl });
    const reply = await provider.chat({ system: '', messages: userMessages, onRetry: (i) => retries.push(i) });
    assert.equal(reply.text, 'ok');
    assert.equal(fetchImpl.calls.length, DEFAULT_RETRIES + 1);
    assert.deepEqual(retries.map((r) => r.attempt), Array.from({ length: DEFAULT_RETRIES }, (_, i) => i + 1));
    assert.equal(retries[0].reason, 'HTTP 503');
    assert.equal(retries[0].retries, DEFAULT_RETRIES);
});

test('retry: delay doubles when multiple retries are configured', async () => {
    const fetchImpl = fakeFetch([busy503, busy503, okReply]);
    const retries = [];
    const provider = new GeminiProvider({ apiKey: 'k', retries: 2, retryDelayMs: 10, fetchImpl });
    await provider.chat({ system: '', messages: userMessages, onRetry: (i) => retries.push(i) });
    assert.equal(retries.length, 2);
    assert.equal(retries[1].delayMs, retries[0].delayMs * 2, 'delay doubles each time');
});

test('retry: defaults to 1 retry and 3000 ms backoff', () => {
    assert.equal(DEFAULT_RETRIES, 1);
    assert.equal(DEFAULT_RETRY_DELAY_MS, 3000);
    const provider = new GeminiProvider({ apiKey: 'k' });
    assert.equal(provider.retries, 1);
    assert.equal(provider.retryDelayMs, 3000);
});

test('retry: gives up after the retry limit with an actionable message', async () => {
    const fetchImpl = fakeFetch([...Array(DEFAULT_RETRIES + 1).fill(busy503), okReply]);
    const provider = new GeminiProvider({ apiKey: 'k', retryDelayMs: 1, fetchImpl });
    const err = await provider.chat({ system: '', messages: userMessages }).catch((e) => e);
    assert.equal(err.kind, 'server');
    assert.equal(err.status, 503);
    assert.equal(fetchImpl.calls.length, DEFAULT_RETRIES + 1, '1 attempt + the default number of retries');
    assert.match(err.message, /on their side/);
    assert.match(err.message, /switch provider/);
});

test('retry: only temporary errors are retried', async () => {
    for (const response of [
        { status: 429, json: { error: { message: 'quota' } } },
        { status: 401, json: { error: { message: 'bad key' } } },
        { status: 404, json: { error: { message: 'no model' } } },
        { status: 400, json: { error: { message: 'bad request' } } }
    ]) {
        const fetchImpl = fakeFetch([response, okReply]);
        const provider = new GeminiProvider({ apiKey: 'k', retryDelayMs: 1, fetchImpl });
        await provider.chat({ system: '', messages: userMessages }).catch(() => { });
        assert.equal(fetchImpl.calls.length, 1, `HTTP ${response.status} must not be retried`);
    }
});

test('retry: connection errors are retried, timeouts and cancellation are not', async () => {
    const flaky = fakeFetch([new TypeError('fetch failed'), okReply]);
    const reply = await new GeminiProvider({ apiKey: 'k', retryDelayMs: 1, fetchImpl: flaky })
        .chat({ system: '', messages: userMessages });
    assert.equal(reply.text, 'ok');
    assert.equal(flaky.calls.length, 2);

    // A request that hit its own timeout must not be repeated (it would double the wait).
    let timeoutAttempts = 0;
    const err = await requestJson({
        fetchImpl: async (_url, init) => {
            timeoutAttempts += 1;
            await new Promise((resolve) => init.signal.addEventListener('abort', resolve));
            throw new Error('aborted by timeout');
        },
        providerName: 'Test',
        url: 'http://x.test',
        timeoutMs: 20,
        retries: 3,
        retryDelayMs: 1
    }).catch((e) => e);
    assert.equal(err.kind, 'network');
    assert.match(err.message, /did not respond in time/);
    assert.equal(timeoutAttempts, 1);
});

test('retry: cancelling during the wait stops immediately', async () => {
    const controller = new AbortController();
    const fetchImpl = fakeFetch([busy503, okReply]);
    const provider = new GeminiProvider({ apiKey: 'k', retryDelayMs: 60000, fetchImpl });
    const pending = provider.chat({
        system: '',
        messages: userMessages,
        signal: controller.signal,
        onRetry: () => setTimeout(() => controller.abort(), 5)
    });
    const started = Date.now();
    const err = await pending.catch((e) => e);
    assert.equal(err.kind, 'aborted');
    assert.ok(Date.now() - started < 2000, 'must not wait out the 60 s delay');
    assert.equal(fetchImpl.calls.length, 1);
});

test('retry: also applies to Ollama and OpenAI-compatible servers', async () => {
    const ollama = fakeFetch([{ status: 503, json: { error: 'overloaded' } }, { json: { message: { content: 'hi' } } }]);
    const o = await new OllamaProvider({ retryDelayMs: 1, fetchImpl: ollama }).chat({ system: '', messages: userMessages });
    assert.equal(o.text, 'hi');

    const openai = fakeFetch([{ status: 502, json: {} }, { json: { choices: [{ message: { content: 'yo' } }] } }]);
    const p = await new OpenAICompatibleProvider({ model: 'm', retryDelayMs: 1, fetchImpl: openai }).chat({ system: '', messages: userMessages });
    assert.equal(p.text, 'yo');
});

test('parseRetryAfterMs handles delay-seconds, HTTP-dates, and invalid values', () => {
    const now = Date.UTC(2026, 0, 1, 0, 0, 0);
    assert.equal(parseRetryAfterMs('5', now), 5000);
    assert.equal(parseRetryAfterMs(' 1.5 ', now), 1500);
    assert.equal(parseRetryAfterMs('0', now), 0);
    assert.equal(parseRetryAfterMs(new Date(now + 4000).toUTCString(), now), 4000);
    assert.equal(parseRetryAfterMs(new Date(now - 5000).toUTCString(), now), 0);
    for (const invalid of ['-5', 'foo 1', 'soon', '', '   ', null, undefined]) {
        assert.equal(parseRetryAfterMs(invalid, now), null);
    }
});

test('retry: 503 with Retry-After overrides retryDelayMs for seconds and HTTP-date', async () => {
    const secFetch = fakeFetch([
        { status: 503, headers: { 'Retry-After': '0.02' }, json: { error: { message: 'busy' } } },
        okReply
    ]);
    const secRetries = [];
    const startedSec = Date.now();
    const reply1 = await new GeminiProvider({ apiKey: 'k', retryDelayMs: 60000, fetchImpl: secFetch })
        .chat({ system: '', messages: userMessages, onRetry: (i) => secRetries.push(i) });
    assert.equal(reply1.text, 'ok');
    assert.equal(secFetch.calls.length, 2);
    assert.equal(secRetries[0].delayMs, 20);
    assert.ok(Date.now() - startedSec < 5000, 'must override 60 s retryDelayMs');

    const dateHeader = new Date(Date.now() + 1200).toUTCString();
    const dateFetch = fakeFetch([
        { status: 503, headers: { 'Retry-After': dateHeader }, json: { error: { message: 'busy' } } },
        okReply
    ]);
    const dateRetries = [];
    const startedDate = Date.now();
    const reply2 = await new GeminiProvider({ apiKey: 'k', retryDelayMs: 60000, fetchImpl: dateFetch })
        .chat({ system: '', messages: userMessages, onRetry: (i) => dateRetries.push(i) });
    assert.equal(reply2.text, 'ok');
    assert.equal(dateFetch.calls.length, 2);
    assert.ok(dateRetries[0].delayMs >= 0 && dateRetries[0].delayMs <= 2000);
    assert.ok(Date.now() - startedDate < 5000, 'HTTP-date Retry-After must override 60 s retryDelayMs');
});

test('retry: 429 with short Retry-After retries and succeeds (non-streaming and streaming)', async () => {
    const fetchJson = fakeFetch([
        { status: 429, headers: { 'Retry-After': '0.01' }, json: { error: { message: 'slow down' } } },
        okReply
    ]);
    const retries = [];
    const reply = await new GeminiProvider({ apiKey: 'k', retryDelayMs: 60000, fetchImpl: fetchJson })
        .chat({ system: '', messages: userMessages, onRetry: (i) => retries.push(i) });
    assert.equal(reply.text, 'ok');
    assert.equal(fetchJson.calls.length, 2);
    assert.equal(retries[0].reason, 'HTTP 429');
    assert.equal(retries[0].delayMs, 10);

    let streamCalls = 0;
    const streamFetch = async () => {
        streamCalls += 1;
        if (streamCalls === 1) {
            return new Response('{"error":{"message":"slow down"}}', {
                status: 429,
                headers: { 'Retry-After': '0.01' }
            });
        }
        const chunks = [
            'data: {"event_type":"step.start","index":0,"step":{"type":"model_output"}}\n\n',
            'data: {"event_type":"step.delta","index":0,"delta":{"type":"text","text":"stream ok"}}\n\n',
            'data: {"event_type":"interaction.completed","interaction":{"id":"int_429","status":"completed"}}\n\n'
        ];
        return {
            ok: true,
            status: 200,
            body: new ReadableStream({
                start(controller) {
                    for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
                    controller.close();
                }
            })
        };
    };
    const deltas = [];
    const streamReply = await new GeminiProvider({ apiKey: 'k', retryDelayMs: 60000, fetchImpl: streamFetch })
        .chat({ system: '', messages: userMessages, onTextDelta: (d) => deltas.push(d) });
    assert.equal(streamCalls, 2);
    assert.deepEqual(deltas, ['stream ok']);
    assert.equal(streamReply.text, 'stream ok');
});

test('retry: 503 and 429 with Retry-After exceeding MAX_RETRY_AFTER_MS fail immediately', async () => {
    assert.equal(MAX_RETRY_AFTER_MS, 60000);
    for (const status of [503, 429]) {
        const fetchImpl = fakeFetch([
            { status, headers: { 'Retry-After': '120' }, json: { error: { message: 'try later' } } },
            okReply
        ]);
        const started = Date.now();
        const err = await new GeminiProvider({ apiKey: 'k', retryDelayMs: 1, fetchImpl })
            .chat({ system: '', messages: userMessages })
            .catch((e) => e);
        assert.equal(fetchImpl.calls.length, 1, `HTTP ${status} with Retry-After > MAX_RETRY_AFTER_MS must not retry`);
        assert.equal(err.status, status);
        assert.equal(err.retryAfterMs, 120000);
        assert.ok(Date.now() - started < 2000, 'must fail immediately without waiting');
        if (status === 429) {
            assert.match(err.message, /Wait 120 s/);
        }
    }
});

test('parseGoogleRetryDelayMs parses Protobuf durations and rejects invalid values', () => {
    assert.equal(parseGoogleRetryDelayMs('5s'), 5000);
    assert.equal(parseGoogleRetryDelayMs(' 1.25s '), 1250);
    assert.equal(parseGoogleRetryDelayMs('250ms'), 250);
    assert.equal(parseGoogleRetryDelayMs('0s'), 0);
    for (const invalid of ['-5s', '5m', 'soon', '', null, undefined]) {
        assert.equal(parseGoogleRetryDelayMs(invalid), null);
    }
});

test('retry: Vertex AI 429 uses RetryInfo from JSON body when Retry-After header is absent', async () => {
    const fetchImpl = fakeFetch([
        {
            status: 429,
            json: [{
                error: {
                    code: 429,
                    message: 'Resource exhausted. Please try again later.',
                    status: 'RESOURCE_EXHAUSTED',
                    details: [
                        { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '0.02s' },
                        {
                            '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
                            violations: [{ quotaId: 'RequestsPerMinutePerProject' }]
                        }
                    ]
                }
            }]
        },
        { json: { candidates: [{ content: { role: 'model', parts: [{ text: 'Recovered' }] }, finishReason: 'STOP' }] } }
    ]);
    const retries = [];
    const started = Date.now();
    const provider = createProvider({ type: 'vertex-ai', apiKey: 'key', retryDelayMs: 60000 }, { fetchImpl });
    const reply = await provider.chat({ messages: userMessages, onRetry: (i) => retries.push(i) });
    assert.equal(reply.text, 'Recovered');
    assert.equal(fetchImpl.calls.length, 2);
    assert.equal(retries[0].delayMs, 20);
    assert.equal(retries[0].retries, RATE_LIMIT_RETRIES);
    assert.ok(Date.now() - started < 5000, 'RetryInfo delay must override 60 s retryDelayMs');

    const longFetch = fakeFetch([{
        status: 429,
        json: {
            error: {
                message: 'Resource exhausted.',
                status: 'RESOURCE_EXHAUSTED',
                details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '90s' }]
            }
        }
    }]);
    const err = await createProvider({ type: 'vertex-ai', apiKey: 'key', retryDelayMs: 1 }, { fetchImpl: longFetch })
        .chat({ messages: userMessages })
        .catch((e) => e);
    assert.equal(longFetch.calls.length, 1);
    assert.equal(err.retryAfterMs, 90000);
    assert.match(err.message, /Wait 90 s/);
});

test('retry: transient Vertex AI RESOURCE_EXHAUSTED retries up to RATE_LIMIT_RETRIES, while daily quotas fail fast', async () => {
    const transient = {
        status: 429,
        json: {
            error: {
                code: 429,
                message: 'Resource exhausted. Please try again later.',
                status: 'RESOURCE_EXHAUSTED',
                details: [{
                    '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
                    violations: [{ quotaId: 'GenerateContentRequestsPerMinutePerProject' }]
                }]
            }
        }
    };
    const okVertex = { json: { candidates: [{ content: { role: 'model', parts: [{ text: 'Done' }] }, finishReason: 'STOP' }] } };
    const fetchImpl = fakeFetch([...Array(RATE_LIMIT_RETRIES).fill(transient), okVertex]);
    const retries = [];
    const reply = await createProvider({ type: 'vertex-ai', apiKey: 'key', retryDelayMs: 1 }, { fetchImpl })
        .chat({ messages: userMessages, onRetry: (i) => retries.push(i) });
    assert.equal(reply.text, 'Done');
    assert.equal(fetchImpl.calls.length, RATE_LIMIT_RETRIES + 1);
    assert.deepEqual(retries.map((r) => r.attempt), Array.from({ length: RATE_LIMIT_RETRIES }, (_, i) => i + 1));

    // When retries are exhausted, the error surfaces QuotaFailure diagnostics.
    const exhaustedFetch = fakeFetch(Array(RATE_LIMIT_RETRIES + 1).fill(transient));
    const exhaustedErr = await createProvider({ type: 'vertex-ai', apiKey: 'key', retryDelayMs: 1 }, { fetchImpl: exhaustedFetch })
        .chat({ messages: userMessages })
        .catch((e) => e);
    assert.equal(exhaustedErr.kind, 'rate_limit');
    assert.match(exhaustedErr.message, /GenerateContentRequestsPerMinutePerProject/);
    assert.equal(exhaustedFetch.calls.length, RATE_LIMIT_RETRIES + 1);

    // Explicit retries: 0 disables transient 429 retries too.
    const noRetryFetch = fakeFetch([transient, okVertex]);
    await createProvider({ type: 'vertex-ai', apiKey: 'key', retries: 0, retryDelayMs: 1 }, { fetchImpl: noRetryFetch })
        .chat({ messages: userMessages })
        .catch(() => { });
    assert.equal(noRetryFetch.calls.length, 1);

    // Hard PerDay quota failures fail immediately without retrying.
    const dailyFetch = fakeFetch([
        {
            status: 429,
            json: {
                error: {
                    code: 429,
                    message: 'Resource exhausted. Please try again later.',
                    status: 'RESOURCE_EXHAUSTED',
                    details: [{
                        '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
                        violations: [{ quotaId: 'GenerateContentRequestsPerDayPerProject' }]
                    }]
                }
            }
        },
        okVertex
    ]);
    await createProvider({ type: 'vertex-ai', apiKey: 'key', retryDelayMs: 1 }, { fetchImpl: dailyFetch })
        .chat({ messages: userMessages })
        .catch(() => { });
    assert.equal(dailyFetch.calls.length, 1);
});

test('xAI uses the Responses API with native tool calling and fixed endpoint', async () => {
    const fetchImpl = fakeFetch([{
        json: {
            status: 'completed',
            output: [
                { type: 'message', content: [{ type: 'output_text', text: 'hello from grok' }] },
                { type: 'function_call', call_id: 'call_1', name: 'list_formats', arguments: '{"url":"https://x.test/v"}' }
            ]
        }
    }]);
    const provider = createProvider({ type: 'xai', apiKey: 'xai-secret' }, { fetchImpl });
    assert.equal(provider.id, 'xai');
    assert.equal(provider.displayName, 'xAI');
    assert.equal(provider.model, 'grok-4.3');

    const reply = await provider.chat({
        system: 'sys',
        messages: [
            { role: 'user', text: 'hi' },
            { role: 'assistant', text: '', toolCalls: [{ id: 'call_0', name: 'list_formats', args: { url: 'u' } }] },
            { role: 'tool', toolCallId: 'call_0', name: 'list_formats', result: { ok: true } }
        ],
        tools: TOOLS
    });
    assert.equal(reply.text, 'hello from grok');
    assert.equal(reply.toolCalls[0].id, 'call_1');
    assert.deepEqual(reply.toolCalls[0].args, { url: 'https://x.test/v' });
    const call = fetchImpl.calls[0];
    assert.equal(call.url, 'https://api.x.ai/v1/responses');
    assert.equal(call.init.headers.Authorization, 'Bearer xai-secret');
    assert.equal(call.body.model, 'grok-4.3');
    assert.deepEqual(call.body.reasoning, { effort: 'none' });
    assert.equal(call.body.tools[0].name, 'list_formats');
    assert.deepEqual(call.body.input[2], {
        type: 'function_call_output',
        call_id: 'call_0',
        output: '{"ok":true}'
    });

    // Errors are labelled with the right provider name.
    const failing = createProvider({ type: 'xai', apiKey: 'k' }, { fetchImpl: fakeFetch([{ status: 401, json: { error: 'bad key' } }]) });
    const err = await failing.chat({ system: '', messages: userMessages }).catch((e) => e);
    assert.match(err.message, /^xAI rejected the API key/);

    // A custom model or URL overrides the defaults.
    const custom = createProvider({
        type: 'xai',
        apiKey: 'k',
        model: 'grok-4.3-fast',
        baseUrl: 'https://eu.api.x.ai/v1',
        reasoningEffort: 'high'
    });
    assert.equal(custom.model, 'grok-4.3-fast');
    assert.equal(custom.baseUrl, 'https://api.x.ai/v1');
    assert.equal(custom.reasoningEffort, 'high');
});

test('xAI sends None for the Grok 4.3 alias and uses the default effort for other models', async () => {
    for (const [model, reasoning] of [['grok-4.3-latest', { effort: 'none' }], ['grok-4.7', undefined]]) {
        const fetchImpl = fakeFetch([{ json: { status: 'completed' } }]);
        const provider = createProvider({ type: 'xai', apiKey: 'key', model, reasoningEffort: 'none' }, { fetchImpl });

        await provider.chat({ messages: userMessages });

        assert.deepEqual(fetchImpl.calls[0].body.reasoning, reasoning, model);
    }
});

test('xAI streams response text deltas and sends reasoning effort through the Responses API', async () => {
    const chunks = [
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hello "}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"world"}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"hello world"}]}]}}\n\n'
    ];
    let payload;
    const fetchImpl = async (_url, { body }) => {
        payload = JSON.parse(body);
        return {
            ok: true,
            body: new ReadableStream({
                start(controller) {
                    for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
                    controller.close();
                }
            })
        };
    };
    const deltas = [];
    const provider = createProvider({ type: 'xai', apiKey: 'key', model: 'grok-4.7', reasoningEffort: 'high' }, { fetchImpl });
    const reply = await provider.chat({
        system: '',
        messages: [{ role: 'user', text: 'hi' }],
        onTextDelta: (delta) => deltas.push(delta)
    });
    assert.deepEqual(payload.reasoning, { effort: 'high' });
    assert.equal(payload.reasoning_effort, undefined);
    assert.equal(payload.stream, true);
    assert.deepEqual(deltas, ['hello ', 'world']);
    assert.equal(reply.text, 'hello world');
});

test('createProvider picks the right class and rejects unknown types', () => {
    assert.equal(createProvider({ type: 'gemini', apiKey: 'k' }).id, 'gemini');
    assert.equal(createProvider({ type: 'ollama' }).id, 'ollama');
    assert.equal(createProvider({ type: 'xai', apiKey: 'k' }).id, 'xai');
    assert.equal(createProvider({ type: 'openai-compatible', model: 'm' }).id, 'openai-compatible');
    const defaultProvider = createProvider();
    assert.equal(defaultProvider.id, 'cohere');
    assert.equal(defaultProvider.model, 'command-a-plus-05-2026');
    assert.throws(() => createProvider({ type: 'nope' }), ProviderError);
});
