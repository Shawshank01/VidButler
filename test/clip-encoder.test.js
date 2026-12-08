import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { clipVideoBitrate } from '../src/core/encoding.ts';
import { taskManager } from '../src/core/task-manager.ts';
import { clipStreamProbe, extractClipStreamInfo } from '../src/core/tools.ts';
import { runAgent } from '../src/llm/agent.ts';
import { MESSAGES } from '../src/llm/messages.ts';
import { getTool } from '../src/llm/tool-registry.ts';

const clip = getTool('download_section');
const clipArgs = { url: 'https://example.test/video', media_type: 'video', start_time: '15', end_time: '30.5' };
const downloadFolder = tmpdir();
const compressionError = '[h264_videotoolbox @ 0x123] Cannot create compression session: -12903';
const audioToolboxError = '[aac_at @ 0x456] AudioToolbox init error: 1718449215';

function stubDownloads(t, responses, probed = null) {
    const probeQueue = Array.isArray(probed) ? [...probed] : null;
    const probe = t.mock.method(clipStreamProbe, 'probe', async () => (probeQueue ? (probeQueue.shift() ?? null) : probed));
    const downloader = t.mock.method(taskManager, 'spawnProcess', (_task, _command, args) => {
        const report = argValue(args, '--print-to-file', 2);
        const [error, filename] = responses.shift() ?? ['Unexpected download attempt'];
        return spawn(process.execPath, ['-e', `
            const [report, error, filename] = process.argv.slice(1);
            if (error) {
                console.error(error);
                process.exitCode = 1;
            } else {
                if (filename) require('node:fs').writeFileSync(filename, 'clip');
                require('node:fs').writeFileSync(report, filename + '\\n');
            }
        `, report, error || '', filename ? join(argValue(args, '-P'), filename) : '']);
    });
    downloader.probe = probe;
    return downloader;
}

function argValue(args, flag, offset = 1) {
    const index = args.indexOf(flag);
    return index === -1 ? undefined : args[index + offset];
}

test('macOS MP4 sections prefer VideoToolbox H.264 without changing the input format selection', async (t) => {
    t.mock.property(process, 'platform', 'darwin');
    const downloader = stubDownloads(t, [[null, 'Sample.mp4']]);
    const result = await clip.run({ ...clipArgs, max_height: 1080 }, { downloadFolder });

    assert.equal(result.ok, true);
    assert.equal(downloader.mock.callCount(), 1);
    const [, , args] = downloader.mock.calls[0].arguments;
    assert.match(argValue(args, '-f'), /height<=1080/);
    assert.equal(argValue(args, '--remux-video'), 'mp4');
    assert.equal(argValue(args, '--downloader-args'),
        'ffmpeg_o:-abort_on empty_output -c:v h264_videotoolbox -allow_sw 1 -b:v 8000k -c:a aac_at -aac_at_mode cvbr -b:a 128k -f mp4');
    assert.deepEqual(result.files, ['Sample.mp4']);
});

test('a VideoToolbox failure retries the same section with the default encoder', async (t) => {
    t.mock.property(process, 'platform', 'darwin');
    const downloader = stubDownloads(t, [[compressionError], [null, 'Sample.mp4']]);
    const progress = [];
    const result = await clip.run(clipArgs, {
        downloadFolder, browser: 'brave', proxy: 'http://127.0.0.1:8080', onProgress: (line) => progress.push(line)
    });

    assert.equal(result.ok, true);
    assert.equal(downloader.mock.callCount(), 2);
    const [preferred, fallback] = downloader.mock.calls.map(({ arguments: [, , args] }) => args);
    assert.match(argValue(preferred, '--downloader-args'), /h264_videotoolbox.*-b:v 12000k/);
    assert.equal(argValue(fallback, '--downloader-args'),
        'ffmpeg_o:-abort_on empty_output -b:v 12000k -c:a aac_at -aac_at_mode cvbr -b:a 128k -f mp4');
    for (const flag of ['--download-sections', '--cookies-from-browser', '--proxy', '-o']) {
        assert.equal(argValue(fallback, flag), argValue(preferred, flag));
    }
    assert.equal(dirname(argValue(preferred, '-P')), downloadFolder);
    assert.equal(dirname(argValue(fallback, '-P')), downloadFolder);
    assert.notEqual(argValue(preferred, '-P'), argValue(fallback, '-P'));
    assert.equal(fallback.at(-1), preferred.at(-1));
    assert.deepEqual(progress, [MESSAGES.clipVideoToolboxFallback]);
    assert.deepEqual(result.files, ['Sample.mp4']);
});

test('AudioToolbox failure keeps VideoToolbox and the bitrate targets for the retry', async (t) => {
    t.mock.property(process, 'platform', 'darwin');
    const downloader = stubDownloads(t, [[audioToolboxError], [null, 'Sample.mp4']]);
    const progress = [];
    const result = await clip.run({ ...clipArgs, max_height: 2160 }, { downloadFolder, onProgress: (line) => progress.push(line) });

    assert.equal(result.ok, true);
    const encoders = downloader.mock.calls.map(({ arguments: [, , args] }) => argValue(args, '--downloader-args'));
    assert.deepEqual(encoders, [
        'ffmpeg_o:-abort_on empty_output -c:v h264_videotoolbox -allow_sw 1 -b:v 24000k -c:a aac_at -aac_at_mode cvbr -b:a 128k -f mp4',
        'ffmpeg_o:-abort_on empty_output -c:v h264_videotoolbox -allow_sw 1 -b:v 24000k -c:a aac -b:a 128k -f mp4'
    ]);
    assert.deepEqual(progress, [MESSAGES.clipAudioToolboxFallback]);
});

test('M4A on macOS encodes directly to AAC and keeps the 128 kbps target if the encoder is unavailable', async (t) => {
    t.mock.property(process, 'platform', 'darwin');
    const downloader = stubDownloads(t, [["Unrecognized option 'aac_at_mode'"], [null, 'Sample.m4a']]);
    const result = await clip.run({ ...clipArgs, media_type: 'audio', format: 'm4a' }, { downloadFolder });

    assert.deepEqual(result.files, ['Sample.m4a']);
    assert.equal(downloader.mock.callCount(), 2);
    const encoders = downloader.mock.calls.map(({ arguments: [, , args] }) => {
        assert.equal(argValue(args, '--audio-format'), 'm4a');
        return argValue(args, '--downloader-args');
    });
    assert.deepEqual(encoders, [
        'ffmpeg_o:-abort_on empty_output -vn -c:a aac_at -aac_at_mode cvbr -b:a 128k -f mp4',
        'ffmpeg_o:-abort_on empty_output -vn -c:a aac -b:a 128k -f mp4'
    ]);
});

test('a missing VideoToolbox encoder retries once, while a network failure ends the clip', async (t) => {
    t.mock.property(process, 'platform', 'darwin');
    const connectionError = 'ERROR: [generic] Unable to download webpage: HTTP Error 403';
    const downloader = stubDownloads(t, [["Unknown encoder 'h264_videotoolbox'"], [connectionError], [connectionError]]);
    const fallbackFailure = await clip.run(clipArgs, { downloadFolder });
    assert.equal(fallbackFailure.ok, false);
    assert.equal(fallbackFailure.output, connectionError);
    assert.equal(downloader.mock.callCount(), 2);

    const initialFailure = await clip.run(clipArgs, { downloadFolder });
    assert.equal(initialFailure.ok, false);
    assert.equal(initialFailure.output, connectionError);
    assert.equal(downloader.mock.callCount(), 3);
});

test('stopping the AI request between attempts prevents the software retry', async (t) => {
    t.mock.property(process, 'platform', 'darwin');
    const downloader = stubDownloads(t, [[compressionError]]);
    const controller = new AbortController();
    const history = [];
    const result = await runAgent({
        provider: { async chat() { return { toolCalls: [{ id: 'clip', name: clip.name, args: clipArgs }] }; } },
        system: 's', history, userText: `Download 0:15 to 0:30.5 from ${clipArgs.url}`,
        ctx: { downloadFolder, onProgress: () => controller.abort() }, signal: controller.signal
    });

    assert.equal(result.stoppedBecause, 'aborted');
    assert.equal(downloader.mock.callCount(), 1);
    assert.equal(history.find((message) => message.role === 'tool').result.cancelled, true);
});

test('MP4 sections on other platforms use the bitrate policy and macOS non-AAC sections use the existing defaults', async (t) => {
    const downloader = stubDownloads(t, Array.from({ length: 4 }, () => [null, 'Sample']));
    const platform = t.mock.property(process, 'platform', 'linux');
    assert.equal((await clip.run(clipArgs, { downloadFolder })).ok, true);
    platform.mock.restore();
    t.mock.property(process, 'platform', 'darwin');
    for (const variant of [{ container: 'mkv' }, { container: 'webm' }, { media_type: 'audio' }]) {
        assert.equal((await clip.run({ ...clipArgs, ...variant }, { downloadFolder })).ok, true);
    }

    assert.deepEqual(downloader.mock.calls.map(({ arguments: [, , args] }) => argValue(args, '--downloader-args')), [
        'ffmpeg_o:-abort_on empty_output -b:v 12000k', 'ffmpeg_o:-abort_on empty_output',
        'ffmpeg_o:-abort_on empty_output', 'ffmpeg_o:-abort_on empty_output -vn'
    ]);
});

test('uncapped MP4 clips use probed stream resolution and source bitrate instead of 12000k', async (t) => {
    t.mock.property(process, 'platform', 'darwin');
    const downloader = stubDownloads(t, [[null, 'Sample1.mp4'], [null, 'Sample2.mp4']], [
        { width: 1920, height: 1080, vbr: 1200, vcodec: 'avc1.4d401f' },
        { width: 1920, height: 1080, vbr: 1200, vcodec: 'vp09.00.40.08' }
    ]);

    const first = await clip.run(clipArgs, { downloadFolder, browser: 'chrome', proxy: 'http://127.0.0.1:8080' });
    const second = await clip.run(clipArgs, { downloadFolder });
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(downloader.probe.mock.callCount(), 2);
    const [url, formatArgs, options] = downloader.probe.mock.calls[0].arguments;
    assert.equal(url, clipArgs.url);
    assert.ok(formatArgs.includes('-f'));
    assert.ok(formatArgs.includes('--format-sort'));
    assert.equal(options.browser, 'chrome');
    assert.equal(options.proxy, 'http://127.0.0.1:8080');

    const bitrates = downloader.mock.calls.map(({ arguments: [, , args] }) => argValue(args, '--downloader-args'));
    assert.match(bitrates[0], /-b:v 1500k\b/);
    assert.match(bitrates[1], /-b:v 1800k\b/);
});

test('clipVideoBitrate sizes bitrate from shorter edge, tier ceiling, and source floor', () => {
    assert.equal(clipVideoBitrate({ requestedHeight: undefined, probed: null }), '12000k');
    assert.equal(clipVideoBitrate({ requestedHeight: 1080, probed: null }), '8000k');
    assert.equal(clipVideoBitrate({ probed: { width: 1080, height: 1920 } }), '8000k');
    assert.equal(clipVideoBitrate({ probed: { width: 1920, height: 1080, vbr: 9500, vcodec: 'avc1' } }), '8000k');
    assert.equal(clipVideoBitrate({ probed: { width: 1920, height: 1080, vbr: 200, vcodec: 'avc1' } }), '500k');
    assert.equal(clipVideoBitrate({ probed: { width: 1280, height: 720, vbr: 1500, vcodec: 'av01.0.04M.08' } }), '2250k');
});

test('extractClipStreamInfo handles merged requested_formats, muxed formats, and audio-only data', () => {
    assert.deepEqual(extractClipStreamInfo({
        width: 1920,
        height: 1080,
        requested_formats: [
            { width: 1920, height: 1080, vbr: 1400, vcodec: 'avc1.640028', acodec: 'none' },
            { abr: 128, vcodec: 'none', acodec: 'mp4a.40.2' }
        ]
    }), { width: 1920, height: 1080, vbr: 1400, vcodec: 'avc1.640028' });

    assert.deepEqual(extractClipStreamInfo({
        requested_formats: [
            { width: 1280, height: 720, tbr: 2200, vcodec: 'vp9', acodec: 'none' },
            { abr: 128, vcodec: 'none', acodec: 'opus' }
        ]
    }), { width: 1280, height: 720, vbr: 2200, vcodec: 'vp9' });

    assert.deepEqual(extractClipStreamInfo({
        width: 1280, height: 720, tbr: 1000, abr: 128, vcodec: 'avc1', acodec: 'mp4a.40.2'
    }), { width: 1280, height: 720, vbr: 872, vcodec: 'avc1' });

    assert.equal(extractClipStreamInfo({ vcodec: 'none', acodec: 'opus' }), null);
    assert.equal(extractClipStreamInfo(null), null);
});

test('non-MP4 and audio clips skip the video bitrate probe', async (t) => {
    const downloader = stubDownloads(t, [[null, 'Sample'], [null, 'Sample'], [null, 'Sample']]);
    for (const variant of [{ container: 'mkv' }, { container: 'webm' }, { media_type: 'audio', format: 'm4a' }]) {
        await clip.run({ ...clipArgs, ...variant }, { downloadFolder });
    }
    assert.equal(downloader.probe.mock.callCount(), 0);
});

test('aborting during the pre-flight clip probe stops before running yt-dlp download', async (t) => {
    const controller = new AbortController();
    t.mock.method(clipStreamProbe, 'probe', async () => {
        controller.abort();
        return null;
    });
    const downloader = t.mock.method(taskManager, 'spawnProcess');
    const history = [];
    const result = await runAgent({
        provider: { async chat() { return { toolCalls: [{ id: 'clip', name: clip.name, args: clipArgs }] }; } },
        system: 's', history, userText: `Download 0:15 to 0:30.5 from ${clipArgs.url}`,
        ctx: { downloadFolder }, signal: controller.signal
    });
    assert.equal(result.stoppedBecause, 'aborted');
    assert.equal(downloader.mock.callCount(), 0);
});

test('clipStreamProbe runs yt-dlp -j with format args and falls back cleanly on failures', {
    skip: process.platform === 'win32' ? 'uses a POSIX executable stub' : false
}, async (t) => {
    const bin = await fs.mkdtemp(join(tmpdir(), 'vidbutler-probe-test-'));
    const log = join(bin, 'args.json');
    const oldPath = process.env.PATH;
    t.after(async () => {
        process.env.PATH = oldPath;
        await fs.rm(bin, { recursive: true, force: true });
    });
    await fs.writeFile(join(bin, 'yt-dlp'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify(args));
if (args.at(-1).includes('fail')) process.exit(1);
console.log('[youtube] Extracting URL');
console.log(JSON.stringify({ requested_formats: [{ width: 1280, height: 720, vbr: 1100, vcodec: 'avc1', acodec: 'none' }] }));
`, { mode: 0o755 });
    process.env.PATH = `${bin}${delimiter}${oldPath}`;

    const info = await clipStreamProbe.probe('https://example.test/ok', ['-f', 'bv*+ba', '--format-sort', 'res'], {
        browser: 'chrome', proxy: 'http://127.0.0.1:8080'
    });
    assert.deepEqual(info, { width: 1280, height: 720, vbr: 1100, vcodec: 'avc1' });
    const recorded = JSON.parse(await fs.readFile(log, 'utf8'));
    assert.ok(recorded.includes('-j'));
    assert.ok(recorded.includes('--skip-download'));
    assert.ok(recorded.includes('-f'));
    assert.equal(recorded[recorded.indexOf('--cookies-from-browser') + 1], 'chrome');
    assert.equal(recorded[recorded.indexOf('--proxy') + 1], 'http://127.0.0.1:8080');

    assert.equal(await clipStreamProbe.probe('https://example.test/fail', ['-f', 'bv*+ba']), null);
});
