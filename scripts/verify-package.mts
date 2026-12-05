import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import * as asar from '@electron/asar';
import type { InvokeResult } from '../src/types/ipc.ts';

const execFileAsync = promisify(execFile);
interface PackageMetadata {
    main: string;
    name: string;
    version: string;
    build: {
        productName: string;
        directories: { output: string };
        appx: {
            identityName: string;
            publisher: string;
            publisherDisplayName: string;
            languages: string[];
        };
    };
}

interface RendererState {
    mode?: string;
    classicLoaded: boolean;
    languageReady: boolean;
}

interface EvaluationReply<T> {
    id: number;
    error?: unknown;
    result?: { exceptionDetails?: unknown; result?: { value: T } };
}

const metadata: PackageMetadata = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const toolVersions = JSON.parse(await readFile(new URL('../tools-versions.json', import.meta.url), 'utf8'));
const tools = ['yt-dlp', 'ffmpeg', 'ffprobe', 'deno'];

export function verifyAppArchive(archive: string) {
    const entries = new Set(asar.listPackage(archive, { isPack: false }).map((entry) => entry.replaceAll('\\', '/')));
    const packaged = JSON.parse(asar.extractFile(archive, 'package.json').toString('utf8'));
    assert.equal(packaged.main, metadata.main);
    assert.equal(packaged.version, metadata.version);
    for (const entry of [
        metadata.main, 'out/index.html', 'out/styles.css', 'out/preload.cjs', 'out/renderer.js',
        'out/ai-ui.js', 'out/ui-language.js', 'out/i18n/catalog.cjs', 'out/llm/agent.js', 'tools-versions.json'
    ]) {
        assert(entries.has('/' + entry), `Missing ${entry} in ${archive}`);
    }
    const source = [...entries].find((entry) => entry.startsWith('/src/') || /^\/out\/.*\.[cm]?tsx?$/.test(entry));
    assert.equal(source, undefined, `Unexpected source file in the package: ${source}`);
    assert.deepEqual(JSON.parse(asar.extractFile(archive, 'tools-versions.json').toString('utf8')), toolVersions);
}

export function verifyStoreManifest(manifest: string, arch: string) {
    const identity = manifest.match(/<Identity\b[^>]*>/)?.[0];
    assert(identity, 'AppX manifest has no package identity.');
    const { identityName, publisher, publisherDisplayName, languages } = metadata.build.appx;
    assert.equal(identity.match(/\bName="([^"]+)"/)?.[1], identityName);
    assert.equal(identity.match(/\bPublisher="([^"]+)"/)?.[1], publisher);
    assert.equal(identity.match(/\bProcessorArchitecture="([^"]+)"/)?.[1], arch);
    assert.equal(identity.match(/\bVersion="([^"]+)"/)?.[1], `${metadata.version.split('-')[0]}.0`);
    assert.equal(manifest.match(/<PublisherDisplayName>([^<]+)<\/PublisherDisplayName>/)?.[1], publisherDisplayName);
    const declaredLanguages = Array.from(manifest.matchAll(/<Resource\s+Language="([^"]+)"/g),
        ([, language]) => language.toLowerCase());
    assert.deepEqual(declaredLanguages, languages.map((language) => language.toLowerCase()),
        'AppX resource languages do not match the Store package configuration.');
}

async function locatePackage(target: string, outputDir: string, scratch: string) {
    const [platform, arch, format] = target.split('-');
    const suffix = arch === 'x64' ? '' : `-${arch}`;
    const { productName } = metadata.build;
    if (platform === 'darwin') {
        const zip = join(outputDir, `${productName}-mac-${arch}-${metadata.version}.zip`);
        await execFileAsync('ditto', ['-x', '-k', zip, scratch], { timeout: 120_000 });
        const contents = join(scratch, `${productName}.app`, 'Contents');
        return { executable: join(contents, 'MacOS', productName), resources: join(contents, 'Resources') };
    }
    if (platform === 'win32') {
        if (format === 'appx') {
            const appx = join(outputDir, `${productName}-win-${arch}-${metadata.version}.appx`);
            await execFileAsync('tar.exe', ['-xf', appx, '-C', scratch], { timeout: 120_000 });
            verifyStoreManifest(await readFile(join(scratch, 'AppxManifest.xml'), 'utf8'), arch);
            for (const asset of ['StoreLogo.png', 'Square44x44Logo.png', 'Square150x150Logo.png', 'Wide310x150Logo.png']) {
                const packaged = await readFile(join(scratch, 'assets', asset));
                const original = await readFile(new URL(`../build/appx/${asset}`, import.meta.url));
                assert(packaged.equals(original), `Unexpected Store asset: ${asset}`);
            }
            const root = join(scratch, 'app');
            return { executable: join(root, `${productName}.exe`), resources: join(root, 'resources') };
        }
        const root = join(outputDir, `win${suffix}-unpacked`);
        const installer = join(outputDir, `${productName}-win-${arch}-${metadata.version}.exe`);
        await realpath(installer);
        return { executable: join(root, `${productName}.exe`), resources: join(root, 'resources') };
    }

    const imageArch = arch === 'x64' ? 'x86_64' : arch;
    const image = join(outputDir, `${productName}-linux-${imageArch}-${metadata.version}.AppImage`);
    // Inspect and launch the actual files from the AppImage without requiring a FUSE mount.
    await execFileAsync(image, ['--appimage-extract'], { cwd: scratch, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
    const root = join(scratch, 'squashfs-root');
    return { executable: join(root, metadata.name), resources: join(root, 'resources') };
}

async function waitForRenderer(profile: string, child: ChildProcess, signal: AbortSignal): Promise<string> {
    while (!signal.aborted) {
        if (child.exitCode !== null || child.signalCode !== null) throw new Error('VidButler exited during startup.');
        try {
            const port = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0];
            const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal });
            const targets: { type: string; url: string; webSocketDebuggerUrl: string }[] = await response.json();
            const page = targets.find(({ type, url }) => type === 'page' && url.endsWith('/app.asar/out/index.html'));
            if (page) return page.webSocketDebuggerUrl;
        } catch { /* Wait for Chromium to publish the packaged renderer target. */ }
        await delay(100, undefined, { signal });
    }
    throw signal.reason;
}

export async function evaluateRenderer<T = unknown>(address: string, expression: string, signal: AbortSignal, Socket = WebSocket): Promise<T> {
    signal.throwIfAborted();
    const socket = new Socket(address);
    const listeners = new AbortController();
    try {
        const reply = await new Promise<EvaluationReply<T>>((resolveReply, reject) => {
            const once = { once: true, signal: listeners.signal };
            signal.addEventListener('abort', () => reject(signal.reason), once);
            socket.addEventListener('close', ({ code, reason }) => {
                reject(new Error(`The renderer's DevTools connection closed (code ${code}${reason ? `, ${reason}` : ''}).`));
            }, once);
            socket.addEventListener('open', () => socket.send(JSON.stringify({
                id: 1,
                method: 'Runtime.evaluate',
                params: { expression, awaitPromise: true, returnByValue: true }
            })), once);
            socket.addEventListener('message', ({ data }) => {
                try {
                    const message: EvaluationReply<T> = JSON.parse(data);
                    if (message.id === 1) resolveReply(message);
                } catch (error) {
                    reject(error);
                }
            }, { signal: listeners.signal });
        });
        if (reply.error || reply.result?.exceptionDetails || !reply.result?.result) {
            throw new Error(JSON.stringify(reply));
        }
        return reply.result.result.value;
    } finally {
        listeners.abort();
        socket.close();
    }
}

async function runStage<T>(stage: string, operation: (signal: AbortSignal) => Promise<T>, timeout = 120_000): Promise<T> {
    console.log(`Smoke test: ${stage}`);
    const signal = AbortSignal.timeout(timeout);
    try {
        return await operation(signal);
    } catch (error) {
        const detail = signal.aborted ? `timed out after ${timeout / 1000}s` : error instanceof Error ? error.message : String(error);
        throw new Error(`${stage}: ${detail}`, { cause: error });
    }
}

async function stopApp(child?: ChildProcess) {
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    const { pid } = child;
    const terminate = (signal: NodeJS.Signals) => {
        if (process.platform === 'win32') child.kill(signal);
        else {
            try { process.kill(-pid, signal); }
            catch (error) { if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') throw error; }
        }
    };
    if (process.platform === 'win32') {
        await execFileAsync('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], { timeout: 5000 })
            .catch(() => terminate('SIGTERM'));
    } else terminate('SIGTERM');
    if (child.exitCode === null && child.signalCode === null) {
        await once(child, 'exit', { signal: AbortSignal.timeout(5000) }).catch((error) => {
            if (error.name !== 'AbortError') throw error;
            terminate('SIGKILL');
        });
    }
}

async function waitForAppUi(address: string, signal: AbortSignal): Promise<RendererState> {
    while (!signal.aborted) {
        const state = await evaluateRenderer<RendererState>(address, `({
            mode: document.body?.dataset.mode,
            classicLoaded: typeof window.runCommand === 'function',
            languageReady: document.getElementById('uiLanguage')?.disabled === false
        })`, signal);
        if (state.mode && state.languageReady) return state;
        await delay(100, undefined, { signal });
    }
    throw signal.reason;
}

// This function runs in the actual packaged renderer via DevTools.
async function checkAiStreaming(downloadFolder: string) {
    const api = window.electronAPI;
    const events: string[] = [];
    const unsubscribe = api.ai.onEvent(({ type }) => events.push(type));
    try {
        const ai = await api.ai.send('Reply to the packaged app smoke test.', { downloadFolder, browser: '', proxy: '' });
        return { ai, events };
    } finally {
        unsubscribe();
    }
}

async function smokePackage(target: string, outputDir: string, scratch: string) {
    const { executable, resources } = await locatePackage(target, outputDir, scratch);
    verifyAppArchive(join(resources, 'app.asar'));
    const toolPath = (name: string) => join(resources, 'tools', name + (process.platform === 'win32' ? '.exe' : ''));
    for (const name of tools) {
        const flag = name.startsWith('ff') ? '-version' : '--version';
        await execFileAsync(toolPath(name), [flag], { timeout: 45_000 });
        console.log(`Bundled ${name} runs.`);
    }

    const fixturePath = join(scratch, 'fixture.mp4');
    await execFileAsync(toolPath('ffmpeg'), [
        '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=10',
        '-t', '1', '-an', '-c:v', 'mpeg4', '-movflags', '+faststart', fixturePath
    ], { timeout: 30_000 });
    const fixture = await readFile(fixturePath);
    // A solid 16x16 WebP cover. Only WebP decoding and PNG encoding are needed from FFmpeg.
    const cover = Buffer.from('UklGRhwAAABXRUJQVlA4TA8AAAAvD8ADAAcQ0f/+ByKi/wEA', 'base64');
    const server = createServer((req, res) => {
        req.resume();
        if (req.method === 'POST' && req.url === '/api/chat') {
            res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
            res.end(JSON.stringify({ message: { content: 'Packaged smoke test passed.' }, done: true }) + '\n');
        } else if (req.url === '/fixture.mp4') {
            res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': fixture.length });
            res.end(req.method === 'HEAD' ? undefined : fixture);
        } else if (req.url === '/fixture.html') {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end('<!doctype html><title>Fixture with cover</title><video src="/fixture.mp4" poster="/cover.webp"></video>');
        } else if (req.url === '/cover.webp') {
            res.writeHead(200, { 'Content-Type': 'image/webp', 'Content-Length': cover.length });
            res.end(req.method === 'HEAD' ? undefined : cover);
        } else {
            res.writeHead(404).end();
        }
    });

    let child: ChildProcess | undefined;
    let output = '';
    const profile = join(scratch, 'profile');
    const downloadFolder = join(scratch, 'downloads');
    try {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const listenerAddress = server.address();
        assert(listenerAddress && typeof listenerAddress === 'object', 'The fixture needs a TCP port.');
        const base = `http://127.0.0.1:${listenerAddress.port}`;
        await mkdir(profile);
        await mkdir(downloadFolder);
        await writeFile(join(profile, 'user-settings.json'), JSON.stringify({
            firstRunFolderPrompted: true,
            downloadFolder,
            aiMode: 'ai',
            uiLanguage: 'de',
            aiProvider: 'ollama',
            aiProviderConfigs: { ollama: { baseUrl: base, model: 'packaged-smoke' } }
        }));
        const args = [`--user-data-dir=${profile}`, '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0'];
        if (process.platform === 'darwin') args.push('--use-mock-keychain');
        if (process.platform === 'linux' && process.env.VIDBUTLER_SMOKE_NO_SANDBOX === '1') args.push('--no-sandbox');
        const launched = spawn(executable, args, {
            cwd: dirname(executable),
            detached: process.platform !== 'win32',
            env: { ...process.env, VIDBUTLER_SKIP_LAUNCH_UPDATE_CHECK: '1' }
        });
        child = launched;
        for (const stream of [launched.stdout, launched.stderr]) {
            stream.on('data', (bytes) => { output = (output + bytes.toString()).slice(-8000); });
        }
        await once(launched, 'spawn');
        // Allow for cold starts on macOS before timing the renderer checks.
        const address = await runStage('Find the packaged renderer', (signal) => waitForRenderer(profile, launched, signal), 180_000);
        const evaluate = <T,>(stage: string, expression: string) => runStage(stage, (signal) => evaluateRenderer<T>(address, expression, signal));

        const { mode, classicLoaded } = await runStage('Load the app UI', (signal) => waitForAppUi(address, signal));
        assert.equal(mode, 'ai');
        assert.equal(classicLoaded, true);

        const language = await evaluate('Restore the packaged UI language', `({
            language: document.documentElement.lang,
            runLabel: document.getElementById('runCommandBtn').textContent,
            sendLabel: document.getElementById('aiSendBtn').textContent
        })`);
        assert.deepEqual(language, { language: 'de', runLabel: 'Ausführen', sendLabel: 'Senden' });

        const info = await evaluate<InvokeResult<'get-app-info'>>('Read app info through IPC', 'window.electronAPI.getAppInfo()');
        assert.equal(info.isPackaged, true);
        assert.equal(info.platform, process.platform);
        assert.deepEqual(info.bundledTools, toolVersions);

        const dependencies = await evaluate<InvokeResult<'check-dependencies'>>('Check bundled dependencies through IPC', 'window.electronAPI.checkDependencies()');
        if (!dependencies.success) throw new Error(dependencies.message);
        assert.equal(dependencies.allInstalled, true);
        for (const name of ['yt-dlp', 'ffmpeg']) {
            const detected: (typeof dependencies.dependencies)[number] | undefined = dependencies.dependencies.find((tool) => tool.name === name);
            assert(detected?.installed, `App did not find ${name}`);
            assert.equal(await realpath(detected.path), await realpath(toolPath(name)));
        }
        const classicArgs = ['--ignore-config', '--no-playlist', '-P', downloadFolder];
        const runClassic = (stage: string, args: string[]) => evaluate<InvokeResult<'run-command'>>(stage, `window.electronAPI.runCommand(${JSON.stringify([...classicArgs, ...args])})`);
        const classic = await runClassic('Download the local fixture in Classic mode', [base + '/fixture.mp4']);
        assert.equal(classic.success, true, classic.output);
        const saved = (await readdir(downloadFolder)).find((name) => name.endsWith('.mp4'));
        assert(saved, 'Classic download did not produce an MP4.');
        assert.deepEqual(await readFile(join(downloadFolder, saved)), fixture);

        const withCover = await runClassic('Embed a WebP thumbnail in an MP4', [
            '--embed-thumbnail', '-o', 'with-cover.%(ext)s', base + '/fixture.html'
        ]);
        assert.equal(withCover.success, true, withCover.output);
        const { stdout } = await execFileAsync(toolPath('ffprobe'), [
            '-v', 'error', '-show_entries', 'stream=codec_name:stream_disposition=attached_pic',
            '-of', 'json', join(downloadFolder, 'with-cover.mp4')
        ], { timeout: 30_000 });
        const probe: { streams: { codec_name: string; disposition: { attached_pic: number } }[] } = JSON.parse(stdout);
        assert(probe.streams.some(({ codec_name, disposition }) =>
            codec_name === 'png' && disposition.attached_pic === 1), 'The MP4 is missing its embedded PNG cover.');

        const { ai, events } = await evaluate<Awaited<ReturnType<typeof checkAiStreaming>>>('Stream a reply from the local AI fixture', `(${checkAiStreaming.toString()})(${JSON.stringify(downloadFolder)})`);
        assert.equal(ai.ok, true, JSON.stringify(ai));
        assert.equal(ai.text, 'Packaged smoke test passed.');
        assert.deepEqual(events, ['assistant_delta', 'assistant_text']);
        console.log(`${target}: packaged renderer, bundled tools, Classic downloads, thumbnail embedding, and AI streaming passed.`);
    } catch (error) {
        if (output) console.error(output);
        throw error;
    } finally {
        server.close();
        server.closeAllConnections();
        await stopApp(child);
    }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    const [, , target, outputDir = metadata.build.directories.output] = process.argv;
    assert(target && /^(?:(?:darwin|linux)-(?:x64|arm64)|win32-(?:x64|arm64)(?:-appx)?)$/.test(target),
        'Usage: node scripts/verify-package.mts <target> [output-directory]');
    assert(target.startsWith(process.platform + '-'), `Run the ${target} smoke test on its own platform.`);
    const scratch = await mkdtemp(join(tmpdir(), 'vidbutler-package-'));
    try {
        await smokePackage(target, resolve(outputDir), scratch);
    } finally {
        await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
}
