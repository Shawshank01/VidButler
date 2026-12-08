import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { taskManager } from '../src/core/task-manager.ts';
import { ChatService, AiSettingsError, HistoryChoiceRequired, trimHistory } from '../src/llm/chat-service.ts';
import { KeyStore } from '../src/llm/key-store.ts';
import { DEFAULT_RETRIES, DEFAULT_RETRY_DELAY_MS } from '../src/llm/providers/http.ts';

const SECRET = 'AIzaSy-super-secret-key-0000';

const fakeCrypto = {
    isAvailable: () => true,
    encrypt: (plain) => Buffer.from(`ENC:${plain}`, 'utf-8'),
    decrypt: (buf) => buf.toString('utf-8').replace(/^ENC:/, '')
};

async function tempDir() {
    return fs.mkdtemp(join(tmpdir(), 'ytdl-chat-'));
}

/** Queue-based fake fetch (same idea as in providers.test.js). */
function fakeFetch(responses) {
    const calls = [];
    const queue = [...responses];
    const impl = async (url, init) => {
        calls.push({ url, init, body: init.body ? JSON.parse(init.body) : undefined });
        const next = typeof queue[0] === 'function' ? await queue.shift()(calls.at(-1)) : queue.shift();
        if (!next) throw new Error('fake fetch: no more responses');
        if (next instanceof Error) throw next;
        if (next instanceof Response) return next;
        const { status = 200, json } = next;
        return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(json) };
    };
    impl.calls = calls;
    return impl;
}

const geminiText = (text) => ({
    json: {
        id: 'int_text',
        status: 'completed',
        model: 'gemini-3.8-flash',
        steps: [{ type: 'model_output', content: [{ type: 'text', text }] }],
        usage: { total_input_tokens: 10, total_output_tokens: 5 }
    }
});
const geminiCall = (name, args = {}) => ({
    json: {
        id: 'int_call',
        status: 'requires_action',
        model: 'gemini-3.8-flash',
        steps: [{ type: 'function_call', id: 'call_1', name, arguments: args }],
        usage: { total_input_tokens: 10, total_output_tokens: 5 }
    }
});

async function makeService({ fetchImpl, savedSettings = { aiProvider: 'gemini' }, withKey = true } = {}) {
    const dir = await tempDir();
    let stored = { ...savedSettings };
    const events = [];
    const keyStore = new KeyStore({ filePath: join(dir, 'ai-keys.json'), crypto: fakeCrypto });
    if (withKey) await keyStore.set('gemini', SECRET);
    const service = new ChatService({
        settings: {
            read: async () => ({ ...stored }),
            merge: async (updates) => {
                stored = { ...stored, ...updates };
                return stored;
            }
        },
        keyStore,
        emit: (e) => events.push(e),
        fetchImpl
    });
    return { service, events, keyStore, dir, getStored: () => stored };
}

// ---------- settings ----------

test('transcript overrides stay with their server and model and can be reset to Auto', async (t) => {
    const { service, dir, getStored } = await makeService({ withKey: false });
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const provider = 'openai-compatible';
    const baseUrl = 'https://example.test/v1';
    const save = (model, limit, server = baseUrl) => service.setSettings({
        providerConfig: { type: provider, model, baseUrl: server, transcriptInputChars: limit }
    });
    await save('large', 24000, 'https://EXAMPLE.test:443/v1/');
    await save('small', 2000);
    const snapshot = await save('large', undefined, 'https://other.test/v1');
    const key = (model) => `${provider}\n${baseUrl}\n${model}`;
    assert.deepEqual(snapshot.transcriptLimits, { [key('large')]: 24000, [key('small')]: 2000 });
    await assert.rejects(save('large', 999), AiSettingsError);
    const restored = await save('large', 0);
    assert.deepEqual(restored.transcriptLimits, { [key('small')]: 2000 });
    assert.equal(getStored().aiProviderConfigs[provider].transcriptInputChars, undefined);
});

test('getSettings defaults to Cohere without changing separately saved API keys', async () => {
    const { service } = await makeService({ fetchImpl: fakeFetch([]), savedSettings: {} });
    const s = await service.getSettings();
    assert.equal(s.mode, 'classic');
    assert.equal(s.provider, 'cohere');
    assert.equal(s.providers.cohere.model, 'command-a-plus-05-2026');
    assert.equal(s.providers.cohere.hasApiKey, false);
    assert.equal(s.confirmMode, 'risky');
    assert.equal(s.keyStorageSecure, true);
    assert.equal(s.providers.gemini.model, 'gemini-3.5-flash-lite');
    assert.equal(s.providers.gemini.hasApiKey, true);
    assert.equal(s.providers.ollama.hasApiKey, false);
    assert.equal(s.providers.ollama.baseUrl, 'http://127.0.0.1:11434');
    assert.ok(!JSON.stringify(s).includes(SECRET));
});

test('setSettings validates and persists mode, provider, confirm mode', async () => {
    const { service, getStored } = await makeService({ fetchImpl: fakeFetch([]) });
    const s = await service.setSettings({ mode: 'ai', provider: 'ollama', confirmMode: 'always' });
    assert.equal(s.mode, 'ai');
    assert.equal(s.provider, 'ollama');
    assert.equal(s.confirmMode, 'always');
    assert.equal(getStored().aiMode, 'ai');

    await assert.rejects(service.setSettings({ mode: 'turbo' }), AiSettingsError);
    await assert.rejects(service.setSettings({ provider: 'skynet' }), AiSettingsError);
    await assert.rejects(service.setSettings({ confirmMode: 'yolo' }), AiSettingsError);
});

test('provider configs are kept per provider and validated', async () => {
    const { service } = await makeService({ fetchImpl: fakeFetch([]) });
    await service.setSettings({ providerConfig: { type: 'gemini', model: 'gemini-custom-1' } });
    await service.setSettings({ providerConfig: { type: 'ollama', model: 'llama3.1:8b', baseUrl: 'http://localhost:11434/' } });
    const s = await service.getSettings();
    assert.equal(s.providers.gemini.model, 'gemini-custom-1');
    assert.equal(s.providers.ollama.model, 'llama3.1:8b');
    assert.equal(s.providers.ollama.baseUrl, 'http://localhost:11434');

    await assert.rejects(service.setSettings({ providerConfig: { type: 'ollama', model: 'bad model; rm -rf' } }), AiSettingsError);
    await assert.rejects(service.setSettings({ providerConfig: { type: 'ollama', baseUrl: 'file:///etc/passwd' } }), AiSettingsError);
    await assert.rejects(service.setSettings({ providerConfig: { type: 'ollama', baseUrl: 'nonsense' } }), AiSettingsError);
    await assert.rejects(service.setSettings({ providerConfig: { type: 'nope', model: 'x' } }), AiSettingsError);
});

test('Gemini base URL cannot be changed, so the API key cannot be redirected', async () => {
    const { service, getStored } = await makeService({ fetchImpl: fakeFetch([]) });
    await service.setSettings({ providerConfig: { type: 'gemini', baseUrl: 'https://evil.example.com' } });
    assert.equal(getStored().aiProviderConfigs?.gemini?.baseUrl, undefined);
});

test('API key set/remove updates hasApiKey without revealing the key', async () => {
    const { service } = await makeService({ fetchImpl: fakeFetch([]), withKey: false });
    assert.equal((await service.getSettings()).providers.gemini.hasApiKey, false);

    const res = await service.setApiKey('gemini', SECRET);
    assert.equal(res.persisted, true);
    assert.equal(res.settings.providers.gemini.hasApiKey, true);
    assert.ok(!JSON.stringify(res).includes(SECRET));

    const after = await service.removeApiKey('gemini');
    assert.equal(after.providers.gemini.hasApiKey, false);

    await assert.rejects(service.setApiKey('nope', 'x'), AiSettingsError);
    await assert.rejects(service.setApiKey('gemini', 'x'.repeat(501)), AiSettingsError);
});

// ---------- connection test ----------

test('testConnection uses unsaved form values and redacts the key from errors', async () => {
    const fetchImpl = fakeFetch([{ json: { displayName: 'Gemini 3.8 Flash' } }]);
    const { service } = await makeService({ fetchImpl, withKey: false });
    const ok = await service.testConnection({ type: 'gemini', apiKey: 'typed-but-unsaved-key', model: 'gemini-3.8-flash' });
    assert.equal(ok.ok, true);
    assert.equal(fetchImpl.calls[0].init.headers['x-goog-api-key'], 'typed-but-unsaved-key');

    const leaky = fakeFetch([{ status: 400, json: { error: { message: `API key not valid: ${SECRET}` } } }]);
    const { service: s2 } = await makeService({ fetchImpl: leaky, withKey: false });
    const bad = await s2.testConnection({ type: 'gemini', apiKey: SECRET });
    assert.equal(bad.ok, false);
    assert.ok(!bad.message.includes(SECRET));
});

test('testConnection reports a missing key and never throws', async () => {
    const { service } = await makeService({ fetchImpl: fakeFetch([]), withKey: false });
    const res = await service.testConnection({ type: 'gemini' });
    assert.equal(res.ok, false);
    assert.match(res.message, /API key/);

    const res2 = await service.testConnection({ type: 'gemini', model: 'bad model!' });
    assert.equal(res2.ok, false);
});

test('Vertex AI Express uses a separate key and checks the chosen model without generating a reply', async () => {
    const fetchImpl = fakeFetch([{ json: { totalTokens: 2 } }]);
    const { service, getStored } = await makeService({ fetchImpl });
    const type = 'vertex-ai';
    const settings = await service.getSettings();
    const vertex = settings.providers[type];
    assert.equal(vertex.label, 'Google Vertex AI Express');
    assert.equal(vertex.model, 'gemini-3.8-flash');
    assert.equal(vertex.editableBaseUrl, false);
    assert.equal(vertex.hasApiKey, false);
    assert.equal(settings.providers.gemini.hasApiKey, true);

    await assert.rejects(service.setSettings({ providerConfig: { type, baseUrl: 'https://other.example' } }), AiSettingsError);
    const missing = await service.testConnection({ type });
    assert.match(missing.message, /Vertex AI Express API key/);
    assert.equal(fetchImpl.calls.length, 0);

    const model = 'gemini-3.5-flash-lite';
    const testResult = await service.testConnection({ type, apiKey: 'vertex-key', model });
    assert.equal(testResult.ok, true);
    assert.equal((await service.getSettings()).providers[type].hasApiKey, false);
    assert.equal(getStored().aiProviderConfigs, undefined);
    const [request] = fetchImpl.calls;
    assert.equal(request.url, 'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-3.5-flash-lite:countTokens');
    assert.equal(request.init.method, 'POST');
    assert.equal(request.init.headers['x-goog-api-key'], 'vertex-key');
    assert.deepEqual(request.body.contents, [{ role: 'user', parts: [{ text: 'Connection test' }] }]);
});

test('Vertex AI Express replays signed tool calls and ordered results using GenerateContent', async () => {
    function stream(...chunks) {
        const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('');
        return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
    }
    const thought = { text: 'Internal plan', thought: true };
    const firstCall = { functionCall: { id: 'list-1', name: 'list_downloads', args: {} }, thoughtSignature: 'signed-function-call' };
    const secondCall = { functionCall: { name: 'list_downloads', args: {} } };
    const answer = { text: 'I found clip.mp4.' };
    const finalSignature = { text: '', thoughtSignature: 'signed-text' };
    const fetchImpl = fakeFetch([
        stream(
            { candidates: [{ content: { role: 'model', parts: [thought, firstCall] } }] },
            { candidates: [{ content: { role: 'model', parts: [secondCall] }, finishReason: 'STOP' }] }
        ),
        stream(
            { candidates: [{ content: { role: 'model', parts: [answer] } }] },
            { candidates: [{ content: { role: 'model', parts: [finalSignature] }, finishReason: 'STOP' }] }
        ),
        stream({ candidates: [{ content: { role: 'model', parts: [{ text: 'Yes.' }] }, finishReason: 'STOP' }] })
    ]);
    const type = 'vertex-ai';
    const { service, events, dir } = await makeService({
        fetchImpl,
        savedSettings: { aiProvider: type, aiProviderConfigs: { [type]: { projectId: 'old-config', thinkingLevel: 'high' } } }
    });
    await fs.writeFile(join(dir, 'clip.mp4'), 'x');
    await service.setApiKey(type, 'vertex-key');

    const result = await service.send('List my files.', { downloadFolder: dir });
    assert.equal(result.text, 'I found clip.mp4.');
    assert.deepEqual(events.filter((event) => event.type === 'assistant_delta').map((event) => event.text), [answer.text]);
    assert.equal(events.filter((event) => event.type === 'tool_result' && event.result.files.some((file) => file.name === 'clip.mp4')).length, 2);
    assert.equal((await service.send('Are you sure?', { downloadFolder: dir })).text, 'Yes.');
    const [first, followUp, nextTurn] = fetchImpl.calls;
    assert.equal(first.url, 'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-3.8-flash:streamGenerateContent?alt=sse');
    assert.equal(first.init.headers['x-goog-api-key'], 'vertex-key');
    assert.equal(first.body.generationConfig.thinkingConfig.thinkingLevel, 'HIGH');
    assert.ok(first.body.tools[0].functionDeclarations.some((tool) => tool.name === 'list_downloads'));
    assert.equal(followUp.url, first.url);
    assert.deepEqual(followUp.body.contents[1], { role: 'model', parts: [thought, firstCall, secondCall] });
    assert.equal(followUp.body.contents[2].role, 'user');
    const responses = followUp.body.contents[2].parts.map((part) => part.functionResponse);
    assert.equal(responses.length, 2);
    assert.equal(responses[0].id, 'list-1');
    assert.equal(responses[1].id, undefined);
    assert.ok(responses.every((response) => response.name === 'list_downloads' && response.response.files.some((file) => file.name === 'clip.mp4')));
    assert.deepEqual(nextTurn.body.contents.slice(-2), [
        { role: 'model', parts: [answer, finalSignature] },
        { role: 'user', parts: [{ text: 'Are you sure?' }] }
    ]);
});

// ---------- chat ----------

test('send: a saved Gemini selection still completes a round trip with a real tool call', async () => {
    const { service, events, dir } = await makeService({
        fetchImpl: fakeFetch([geminiCall('list_downloads'), geminiText('You have one video.')])
    });
    const folder = await tempDir();
    await fs.writeFile(join(folder, 'clip.mp4'), 'x');

    const res = await service.send('what files do I have?', { downloadFolder: folder, browser: '', proxy: '' });
    assert.equal(res.ok, true);
    assert.equal(res.text, 'You have one video.');
    assert.equal(res.stoppedBecause, 'done');
    assert.deepEqual(events.map((e) => e.type), ['tool_start', 'tool_result', 'assistant_text']);
    assert.equal(events[1].result.files[0].name, 'clip.mp4');
    assert.equal(service.isBusy(), false);
    assert.ok(dir);
});

test('send: the second model call chains with previous_interaction_id and sends function_result', async () => {
    const fetchImpl = fakeFetch([geminiCall('list_downloads'), geminiText('ok')]);
    const { service } = await makeService({ fetchImpl });
    const folder = await tempDir();
    await service.send('list', { downloadFolder: folder });
    const secondBody = fetchImpl.calls[1].body;
    assert.equal(secondBody.previous_interaction_id, 'int_call');
    assert.equal(secondBody.input[0].type, 'function_result');
    assert.equal(secondBody.input[0].name, 'list_downloads');
});

test('send: a saved thumbnail remains visible and Gemini accepts a follow-up after a failed reply', async (t) => {
    const url = 'https://example.test/video';
    const filename = '日本語 [video].webp';
    const fetchImpl = fakeFetch([
        geminiCall('download_thumbnail', { url }),
        new Response(': keep-alive\n\n', { headers: { 'content-type': 'text/event-stream' } }),
        { status: 503, json: { error: { message: 'Temporarily unavailable' } } },
        geminiText('The thumbnail is already saved.')
    ]);
    const { service, events, dir } = await makeService({ fetchImpl });
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const spawnThumbnail = t.mock.method(taskManager, 'spawnProcess', (_task, command, args) => {
        assert.equal(command, 'yt-dlp');
        assert.ok(args.includes('--write-thumbnail'));
        assert.ok(args.includes('--skip-download'));
        const report = args.indexOf('--print-to-file');
        assert.equal(args[report + 1], 'after_video:%(requested_downloads.:.__files_to_move)j');
        return spawn(process.execPath, ['-e', `
            const { writeFileSync } = require('node:fs');
            const [manifest, thumbnail] = process.argv.slice(1);
            writeFileSync(thumbnail, 'image');
            writeFileSync(manifest, JSON.stringify([{ [thumbnail]: thumbnail }]));
        `, args[report + 2], join(args[args.indexOf('-P') + 1], filename)]);
    });
    const result = await service.send(`Download the thumbnail of ${url}`, { downloadFolder: dir });
    assert.equal(result.ok, false);
    assert.equal(result.error.kind, 'server');
    assert.equal(await fs.readFile(join(dir, filename), 'utf8'), 'image');
    const toolResult = events.find((event) => event.type === 'tool_result');
    assert.equal(toolResult.ok, true);
    assert.deepEqual(toolResult.result.files, [filename]);
    assert.equal(toolResult.result.saved_to_folder, dir);

    const stream = fetchImpl.calls[1].body;
    const fallback = fetchImpl.calls[2].body;
    assert.deepEqual(stream, { ...fallback, stream: true });
    const followUp = await service.send('Did it save?', { downloadFolder: dir });
    assert.equal(followUp.text, 'The thumbnail is already saved.');
    const continuation = fetchImpl.calls[3].body;
    assert.equal(continuation.previous_interaction_id, 'int_call');
    assert.deepEqual(continuation.input.map((item) => item.type), ['function_result', 'model_output', 'user_input']);
    assert.deepEqual(continuation.input[0], fallback.input[0]);
    assert.deepEqual(continuation.input[2].content, [{ type: 'text', text: 'Did it save?' }]);
    assert.equal(spawnThumbnail.mock.callCount(), 1);
});

test('send: system prompt carries the user context, key is only in the header', async () => {
    const fetchImpl = fakeFetch([geminiText('hi')]);
    const { service } = await makeService({ fetchImpl });
    const folder = await tempDir();
    await service.send('hello', { downloadFolder: folder, browser: 'chrome', proxy: 'socks5://127.0.0.1:1080/' });
    const call = fetchImpl.calls[0];
    assert.match(call.body.system_instruction, new RegExp(folder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(call.body.system_instruction, /chrome/);
    assert.ok(!call.url.includes(SECRET));
    assert.ok(!JSON.stringify(call.body).includes(SECRET));
    assert.equal(call.init.headers['x-goog-api-key'], SECRET);
});

test('send: rejects bad context before calling the model', async () => {
    const fetchImpl = fakeFetch([]);
    const { service } = await makeService({ fetchImpl });
    const folder = await tempDir();

    for (const [context, field] of [
        [{ downloadFolder: '/definitely/not/here' }, 'folder'],
        [{ downloadFolder: 'relative/path' }, 'folder'],
        [{ downloadFolder: folder, browser: 'netscape' }, 'browser'],
        [{ downloadFolder: folder, proxy: 'socks5://x; rm -rf /' }, 'proxy']
    ]) {
        const res = await service.send('hi', context);
        assert.equal(res.ok, false);
        assert.equal(res.error.kind, 'settings');
        assert.equal(res.error.contextField, field);
    }
    assert.equal(fetchImpl.calls.length, 0);
});

test('send: diagnostic log records the flow but never keys or message text', async () => {
    const lines = [];
    const { service } = await makeService({ fetchImpl: fakeFetch([geminiText('a private answer')]) });
    service.log = (line) => lines.push(line);
    const folder = await tempDir();
    await service.send('my private question', { downloadFolder: folder });
    const log = lines.join('\n');
    assert.match(log, /request started: provider=gemini model=gemini-3\.5-flash-lite/);
    assert.match(log, /event: assistant_text/);
    assert.match(log, /request finished: done/);
    assert.ok(!log.includes(SECRET));
    assert.ok(!log.includes('my private question'));
    assert.ok(!log.includes('a private answer'));
});

test('thinking level: Gemini-only, validated, saved, and used in requests', async () => {
    const fetchImpl = fakeFetch([geminiText('one'), geminiText('two')]);
    const { service } = await makeService({ fetchImpl });
    const folder = await tempDir();

    let s = await service.getSettings();
    assert.equal(s.providers.gemini.supportsThinkingLevel, true);
    assert.equal(s.providers.gemini.thinkingLevel, 'low');
    assert.equal(s.providers.ollama.supportsThinkingLevel, false);

    await service.send('a', { downloadFolder: folder });
    assert.equal(fetchImpl.calls[0].body.generation_config.thinking_level, 'low');

    s = await service.setSettings({ providerConfig: { type: 'gemini', thinkingLevel: 'high' } });
    assert.equal(s.providers.gemini.thinkingLevel, 'high');
    await service.send('b', { downloadFolder: folder });
    assert.equal(fetchImpl.calls[1].body.generation_config.thinking_level, 'high');

    await assert.rejects(service.setSettings({ providerConfig: { type: 'gemini', thinkingLevel: 'minimal' } }), AiSettingsError);
    await assert.rejects(service.setSettings({ providerConfig: { type: 'gemini', thinkingLevel: 'x; drop' } }), AiSettingsError);
    await assert.rejects(service.setSettings({ providerConfig: { type: 'ollama', thinkingLevel: 'low' } }), AiSettingsError);
});

test('send: logs timing and token counts for each model call (no content)', async () => {
    const reply = { json: { id: 'int_test', status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'secret answer' }] }], usage: { total_input_tokens: 321, total_thought_tokens: 45, total_output_tokens: 6 } } };
    const { service } = await makeService({ fetchImpl: fakeFetch([reply]) });
    const lines = [];
    service.log = (line) => lines.push(line);
    const events = [];
    const origEmit = service.emit;
    service.emit = (e) => { events.push(e.type); origEmit(e); };
    await service.send('hello', { downloadFolder: await tempDir() });
    const log = lines.join('\n');
    assert.match(log, /model call 1: \d+ ms, thinking=low, tokens prompt=321 thought=45 output=6/);
    assert.ok(!log.includes('secret answer'));
    assert.ok(!events.includes('model_call'), 'diagnostics are not sent to the UI');
});

test('send: a busy server is retried, the UI is told, and the user gets the answer', async () => {
    const fetchImpl = fakeFetch([
        { status: 503, json: { error: { message: 'high demand' } } },
        geminiText('worked on the second try')
    ]);
    const { service, events } = await makeService({ fetchImpl });
    const lines = [];
    service.log = (line) => lines.push(line);

    // Uses the real first retry delay (about 3.0 s).
    const res = await service.send('hi', { downloadFolder: await tempDir() });
    assert.equal(res.ok, true);
    assert.equal(res.text, 'worked on the second try');
    const retrying = events.find((e) => e.type === 'retrying');
    assert.deepEqual(retrying, {
        type: 'retrying',
        provider: 'Gemini',
        attempt: 1,
        retries: DEFAULT_RETRIES,
        delayMs: DEFAULT_RETRY_DELAY_MS,
        reason: 'HTTP 503'
    });
    assert.match(lines.join('\n'), new RegExp(`retrying after HTTP 503: attempt 1 of ${DEFAULT_RETRIES}`));
}, { timeout: 15000 });

test('xAI: appears as a provider with its own key slot, defaults, and works end to end', async () => {
    const fetchImpl = fakeFetch([{
        json: {
            status: 'completed',
            output: [{ type: 'message', content: [{ type: 'output_text', text: 'grok here' }] }]
        }
    }]);
    const { service, events } = await makeService({ fetchImpl });

    let s = await service.getSettings();
    assert.equal(s.providers.xai.label, 'xAI Grok');
    assert.equal(s.providers.xai.needsApiKey, true);
    assert.equal(s.providers.xai.model, 'grok-4.3');
    assert.equal(s.providers.xai.baseUrl, 'https://api.x.ai/v1');
    assert.equal(s.providers.xai.hasApiKey, false);
    assert.equal(s.providers.xai.supportsThinkingLevel, false);
    assert.equal(s.providers.xai.supportsReasoningEffort, true);
    assert.equal(s.providers.xai.reasoningEffort, 'none');
    assert.equal(s.providers.gemini.hasApiKey, true, 'the Gemini key is separate');

    // No key yet: a clear error, and nothing is sent.
    await service.setSettings({ provider: 'xai' });
    const noKey = await service.send('hi', { downloadFolder: await tempDir() });
    assert.equal(noKey.ok, false);
    assert.equal(fetchImpl.calls.length, 0);

    await service.setApiKey('xai', 'xai-test-key-123456');
    s = await service.getSettings();
    assert.equal(s.providers.xai.hasApiKey, true);
    assert.ok(!JSON.stringify(s).includes('xai-test-key-123456'));

    const res = await service.send('hi', { downloadFolder: await tempDir() });
    assert.equal(res.ok, true);
    assert.equal(res.text, 'grok here');
    assert.equal(fetchImpl.calls[0].url, 'https://api.x.ai/v1/responses');
    assert.equal(fetchImpl.calls[0].init.headers.Authorization, 'Bearer xai-test-key-123456');
    assert.ok(events.some((e) => e.type === 'assistant_text'));

    // Gemini-only setting is rejected for xAI.
    await assert.rejects(service.setSettings({ providerConfig: { type: 'xai', thinkingLevel: 'low' } }), AiSettingsError);
    await service.setSettings({ providerConfig: { type: 'xai', reasoningEffort: 'high' } });
    assert.equal((await service.getSettings()).providers.xai.reasoningEffort, 'high');
    await assert.rejects(service.setSettings({ providerConfig: { type: 'xai', reasoningEffort: 'minimal' } }), AiSettingsError);
    await assert.rejects(service.setSettings({ providerConfig: { type: 'xai', baseUrl: 'https://eu.api.x.ai/v1/' } }), AiSettingsError);
});

test('Cohere: streams the default model without a saved provider and supports model overrides', async () => {
    const textEvent = (text) => ({ type: 'content-delta', delta: { message: { content: { text } } } });
    const fetchImpl = fakeFetch([
        new Response([textEvent('Hello'), textEvent(' there'), { type: 'message-end', delta: { finish_reason: 'COMPLETE' } }]
            .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
        { headers: { 'Content-Type': 'text/event-stream' } }),
        { json: { name: 'command-a-03-2025', endpoints: ['chat'] } },
        { json: { name: 'embed-v4.0', endpoints: ['embed'] } }
    ]);
    const { service, events, getStored } = await makeService({ fetchImpl, savedSettings: {} });
    const { cohere } = (await service.getSettings()).providers;
    assert.equal(cohere.label, 'Cohere');
    assert.equal(cohere.model, 'command-a-plus-05-2026');
    assert.equal(cohere.needsApiKey, true);
    assert.equal(cohere.editableBaseUrl, false);
    assert.equal(cohere.hasApiKey, false);

    const folder = await tempDir();
    assert.equal((await service.send('hi', { downloadFolder: folder })).error.kind, 'auth');
    assert.equal(fetchImpl.calls.length, 0);
    await service.setApiKey('cohere', 'cohere-test-key-123456');

    const reply = await service.send('hi', { downloadFolder: folder });
    assert.equal(reply.text, 'Hello there');
    assert.deepEqual(events.filter((e) => e.type === 'assistant_delta').map((e) => e.text), ['Hello', ' there']);
    const call = fetchImpl.calls[0];
    assert.equal(call.url, 'https://api.cohere.com/v2/chat');
    assert.equal(call.init.headers.Authorization, 'Bearer cohere-test-key-123456');
    assert.equal(call.body.model, 'command-a-plus-05-2026');
    assert.equal(call.body.stream, true);

    const saved = await service.setSettings({ providerConfig: { type: 'cohere', model: 'command-a-03-2025' } });
    assert.equal(getStored().aiProviderConfigs.cohere.model, 'command-a-03-2025');
    assert.equal(saved.providers.cohere.model, 'command-a-03-2025');
    assert.equal(saved.providers.cohere.hasApiKey, true);
    assert.equal(saved.providers.gemini.hasApiKey, true);
    assert.ok(!JSON.stringify(saved).includes('cohere-test-key-123456'));
    assert.equal((await service.testConnection()).ok, true);
    assert.equal(fetchImpl.calls[1].url, 'https://api.cohere.com/v1/models/command-a-03-2025');
    const embed = await service.testConnection({ model: 'embed-v4.0' });
    assert.equal(embed.ok, false);
    assert.match(embed.message, /does not support chat/i);
    await assert.rejects(service.setSettings({ providerConfig: { type: 'cohere', baseUrl: 'https://example.com' } }), AiSettingsError);
    const reset = await service.setSettings({ providerConfig: { type: 'cohere', model: '' } });
    assert.equal(reset.providers.cohere.model, 'command-a-plus-05-2026');
});

test('send: rejects empty and oversized messages', async () => {
    const { service } = await makeService({ fetchImpl: fakeFetch([]) });
    assert.equal((await service.send('   ', {})).ok, false);
    assert.equal((await service.send('x'.repeat(5000), {})).ok, false);
    assert.equal((await service.send(42, {})).ok, false);
});

test('send: provider errors come back as { ok: false } and the conversation stays well-formed', async () => {
    const fetchImpl = fakeFetch([
        { status: 429, json: { error: { message: `quota exceeded for ${SECRET}` } } },
        geminiText('back again')
    ]);
    const { service } = await makeService({ fetchImpl });
    const folder = await tempDir();

    const failed = await service.send('first', { downloadFolder: folder });
    assert.equal(failed.ok, false);
    assert.equal(failed.error.kind, 'rate_limit');
    assert.ok(!failed.error.message.includes(SECRET));
    assert.equal(service.isBusy(), false);

    const second = await service.send('second', { downloadFolder: folder });
    assert.equal(second.ok, true);
    const stepTypes = fetchImpl.calls[1].body.input.map((step) => step.type);
    assert.deepEqual(stepTypes, ['user_input', 'model_output', 'user_input']);
});

test('send: missing API key gives an actionable error', async () => {
    const { service } = await makeService({ fetchImpl: fakeFetch([]), withKey: false });
    const res = await service.send('hi', {});
    assert.equal(res.ok, false);
    assert.equal(res.error.kind, 'auth');
});

test('send: only one request at a time', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const fetchImpl = fakeFetch([async () => { await gate; return geminiText('done'); }]);
    const { service } = await makeService({ fetchImpl });
    const folder = await tempDir();

    const first = service.send('one', { downloadFolder: folder });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(service.isBusy(), true);
    const second = await service.send('two', { downloadFolder: folder });
    assert.equal(second.ok, false);
    assert.equal(second.error.kind, 'busy');
    assert.equal(service.reset(), false, 'cannot reset history mid-request');

    release();
    assert.equal((await first).ok, true);
    assert.equal(service.reset(), true);
});

// ---------- confirmations & cancel ----------

test('confirmation: Allow runs the risky tool, Deny blocks it', async () => {
    for (const approve of [true, false]) {
        const folder = await tempDir();
        await fs.writeFile(join(folder, 'tmp.vtt'), 'x');
        const { service, events } = await makeService({
            fetchImpl: fakeFetch([geminiCall('delete_files', { files: ['tmp.vtt'] }), geminiText('finished')])
        });
        const origEmit = service.emit;
        service.emit = (e) => {
            origEmit(e);
            if (e.type === 'confirm_request') {
                assert.equal(e.name, 'delete_files');
                assert.equal(e.risk, 'high');
                assert.match(e.description, /tmp\.vtt/);
                setImmediate(() => assert.equal(service.resolveConfirmation(e.requestId, approve), true));
            }
        };

        const res = await service.send('delete the subtitle', { downloadFolder: folder });
        assert.equal(res.ok, true);
        const exists = await fs.access(join(folder, 'tmp.vtt')).then(() => true, () => false);
        assert.equal(exists, !approve);
        assert.equal(events.some((e) => e.type === 'tool_denied'), !approve);
    }
});

test('resolveConfirmation ignores unknown ids', async () => {
    const { service } = await makeService({ fetchImpl: fakeFetch([]) });
    assert.equal(service.resolveConfirmation('nope', true), false);
});

test('cancel while waiting for confirmation denies it and stops cleanly', async () => {
    const folder = await tempDir();
    await fs.writeFile(join(folder, 'tmp.vtt'), 'x');
    const { service } = await makeService({
        fetchImpl: fakeFetch([geminiCall('delete_files', { files: ['tmp.vtt'] })])
    });
    const origEmit = service.emit;
    service.emit = (e) => {
        origEmit(e);
        if (e.type === 'confirm_request') setImmediate(() => assert.equal(service.cancel(), true));
    };

    const res = await service.send('delete it', { downloadFolder: folder });
    assert.equal(res.ok, true);
    assert.equal(res.stoppedBecause, 'aborted');
    await fs.access(join(folder, 'tmp.vtt'));
    assert.equal(service.isBusy(), false);
    assert.equal(service.cancel(), false, 'nothing left to cancel');
});

test('cancel while the model is thinking aborts the request', async () => {
    const fetchImpl = async (_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
    });
    const { service } = await makeService({ fetchImpl });
    const folder = await tempDir();

    const pending = service.send('slow', { downloadFolder: folder });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(service.cancel(), true);
    const res = await pending;
    assert.equal(res.ok, true);
    assert.equal(res.stoppedBecause, 'aborted');
});

// ---------- history ----------

test('trimHistory drops whole oldest turns and never starts mid-turn', () => {
    const history = [];
    for (let i = 0; i < 30; i += 1) {
        history.push({ role: 'user', text: `u${i}` });
        history.push({ role: 'assistant', text: '', toolCalls: [{ id: `${i}`, name: 'x' }] });
        history.push({ role: 'tool', toolCallId: `${i}`, name: 'x', result: {} });
        history.push({ role: 'assistant', text: `a${i}` });
    }
    trimHistory(history, 40);
    assert.ok(history.length <= 40);
    assert.equal(history[0].role, 'user');
    assert.equal(history.at(-1).text, 'a29');

    const short = [{ role: 'user', text: 'a' }];
    trimHistory(short, 40);
    assert.equal(short.length, 1);
});

test('switching models after a quota failure retains completed work without the old session', async () => {
    const fetchImpl = fakeFetch([geminiCall('list_downloads'), { status: 429, json: { error: { message: 'Quota reached' } } }, geminiText('second')]);
    const { service, dir } = await makeService({ fetchImpl });
    await fs.writeFile(join(dir, 'saved.mp4'), 'saved');
    assert.equal((await service.send('List my files', { downloadFolder: dir })).ok, false);
    await service.setSettings({ providerConfig: { type: 'gemini', model: 'new-model' } });
    assert.equal((await service.send('Continue', { downloadFolder: dir })).ok, true);
    const body = fetchImpl.calls[2].body;
    assert.equal(body.model, 'new-model');
    assert.match(JSON.stringify(body.input), /List my files/);
    assert.match(JSON.stringify(body.input), /Previous tool result.*saved\.mp4/);
    assert.doesNotMatch(JSON.stringify(body.input), /call_1|int_call|function_result/);
    assert.equal(body.previous_interaction_id, undefined);
});

test('a concurrent model change keeps the current request on its original session', async (t) => {
    const fetchImpl = fakeFetch([geminiText('first'), geminiText('second'), geminiText('third')]);
    const { service } = await makeService({ fetchImpl });
    assert.equal((await service.send('Private previous turn')).ok, true);
    t.mock.method(service.aiSettings, 'secrets', async () => {
        await service.setSettings({ providerConfig: { type: 'gemini', model: 'new-model' } });
        return [SECRET];
    });
    assert.equal((await service.send('Continue')).ok, true);
    assert.equal(fetchImpl.calls[1].body.model, 'gemini-3.5-flash-lite');
    assert.equal(fetchImpl.calls[1].body.previous_interaction_id, 'int_text');
    assert.equal((await service.send('Continue with the new model')).ok, true);
    assert.equal(fetchImpl.calls[2].body.model, 'new-model');
    assert.match(JSON.stringify(fetchImpl.calls[2].body.input), /Private previous turn/);
    assert.equal(fetchImpl.calls[2].body.previous_interaction_id, undefined);
});

test('a different server requires a matching history choice before saving or sending', async () => {
    const reply = () => new Response('{"message":{"content":"Ready."},"done":true}\n');
    const fetchImpl = fakeFetch([reply(), reply(), reply()]);
    const { service, getStored } = await makeService({
        fetchImpl, withKey: false,
        savedSettings: { aiProvider: 'ollama', aiProviderConfigs: { ollama: { baseUrl: 'http://127.0.0.1:11434' } } }
    });
    assert.equal((await service.send('Private previous turn')).ok, true);
    const second = { providerConfig: { type: 'ollama', baseUrl: 'http://127.0.0.1:11435' } };
    let target;
    await assert.rejects(service.setSettings(second), (error) => {
        assert.ok(error instanceof HistoryChoiceRequired);
        assert.equal(error.destination.server, second.providerConfig.baseUrl);
        target = error.destination.target;
        return true;
    });
    assert.equal(getStored().aiProviderConfigs.ollama.baseUrl, 'http://127.0.0.1:11434');
    await assert.rejects(service.setSettings({ ...second, historyMode: 'continue', historyTarget: 'different destination' }), HistoryChoiceRequired);
    await service.setSettings({ ...second, historyMode: 'continue', historyTarget: target });
    assert.equal((await service.send('Continue here')).ok, true);
    assert.match(fetchImpl.calls[1].url, /:11435\/api\/chat/);
    assert.match(JSON.stringify(fetchImpl.calls[1].body.messages), /Private previous turn/);

    // A settings change made outside the AI settings action cannot transfer history.
    const original = 'http://127.0.0.1:11434';
    getStored().aiProviderConfigs = { ollama: { baseUrl: original } };
    assert.equal((await service.send('Do not forward')).ok, false);
    assert.equal(fetchImpl.calls.length, 2);
    const first = { providerConfig: { type: 'ollama', baseUrl: original } };
    await assert.rejects(service.setSettings(first), (error) => {
        assert.ok(error instanceof HistoryChoiceRequired);
        target = error.destination.target;
        return true;
    });
    await service.setSettings({ ...first, historyMode: 'fresh', historyTarget: target });
    assert.equal((await service.send('Start over')).ok, true);
    assert.doesNotMatch(JSON.stringify(fetchImpl.calls[2].body.messages), /Private previous turn|Continue here|Do not forward/);
});

test('switching providers on the same server still requires consent', async () => {
    const baseUrl = 'http://127.0.0.1:11434';
    const fetchImpl = fakeFetch([new Response('{"message":{"content":"Ready."},"done":true}\n')]);
    const { service, getStored } = await makeService({
        fetchImpl, withKey: false,
        savedSettings: { aiProvider: 'ollama', aiProviderConfigs: { ollama: { baseUrl } } }
    });
    assert.equal((await service.send('Private previous turn')).ok, true);
    await assert.rejects(service.setSettings({
        provider: 'openai-compatible', providerConfig: { type: 'openai-compatible', model: 'local', baseUrl }
    }), HistoryChoiceRequired);
    assert.equal(getStored().aiProvider, 'ollama');
    assert.equal(fetchImpl.calls.length, 1);
});
