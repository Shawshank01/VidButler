import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { promises as fs, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { attachLineStreamFilters } from '../src/core/log-filter.ts';
import { findHardsubSourceFiles, findMatchingThumbnail } from '../src/core/media-files.ts';
import { buildFfmpegHardsubArgs, buildFfmpegReEncodeArgs, runFfmpegWithCodecFallback } from '../src/core/ffmpeg.ts';
import { taskManager } from '../src/core/task-manager.ts';
import { publishFiles, publishHardsubFiles } from '../src/core/publish-files.ts';
import { cancelCurrentTask, deleteTemporaryFiles, downloadSubtitle, downloadWithHardsub, listSubtitles, reEncodeToMp4, runYtDlp } from '../src/core/tools.ts';
import { getTool } from '../src/llm/tool-registry.ts';

async function makeFolder(files) {
    const dir = await fs.mkdtemp(join(tmpdir(), 'ytdl-core-io-test-'));
    for (const [name, mtime] of Object.entries(files)) {
        const path = join(dir, name);
        await fs.writeFile(path, 'x');
        await fs.utimes(path, mtime, mtime);
    }
    return dir;
}

test('AI publication reuses matching files and rolls back a batch that collides', async (t) => {
    const root = await fs.mkdtemp(join(tmpdir(), 'vidbutler-publish-test-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const stage = join(root, 'stage');
    const folder = join(root, 'saved');
    await fs.mkdir(stage);
    await fs.mkdir(folder);
    await fs.writeFile(join(stage, 'clip.mp4'), 'clip');
    await fs.writeFile(join(folder, 'clip.mp4'), 'clip');
    assert.deepEqual(await publishFiles(stage, folder, ['clip.mp4']), { files: ['clip.mp4'], existing_files: ['clip.mp4'] });

    await fs.writeFile(join(stage, 'new.vtt'), 'WEBVTT');
    await fs.writeFile(join(folder, 'clip.mp4'), 'edit');
    await assert.rejects(publishFiles(stage, folder, ['new.vtt', 'clip.mp4']), /Destination already exists/);
    assert.deepEqual(await fs.readdir(folder), ['clip.mp4']);
    assert.equal(await fs.readFile(join(folder, 'clip.mp4'), 'utf8'), 'edit');
});

test('AI hardsub rolls back newly published files when an intermediate cannot be saved', async (t) => {
    const root = await fs.mkdtemp(join(tmpdir(), 'vidbutler-hardsub-publish-test-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const stage = join(root, 'stage');
    const folder = join(root, 'saved');
    await fs.mkdir(stage);
    await fs.mkdir(folder);
    const finished = 'Talk_H264.mp4';
    const intermediates = ['Talk.mp4', 'Talk.en.vtt', 'Talk.jpg'];
    for (const name of [finished, ...intermediates]) await fs.writeFile(join(stage, name), 'staged');
    await fs.writeFile(join(folder, 'Talk.mp4'), 'original');

    const link = fs.link;
    t.mock.method(fs, 'link', (source, target) => {
        if (target === join(folder, 'Talk.jpg')) {
            throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
        }
        return link(source, target);
    });
    await assert.rejects(publishHardsubFiles(stage, folder, finished, intermediates), { code: 'EACCES' });
    assert.deepEqual(await fs.readdir(folder), ['Talk.mp4']);
    assert.equal(await fs.readFile(join(folder, 'Talk.mp4'), 'utf8'), 'original');
});

test('Classic subtitle downloads require a nonempty VTT reported by yt-dlp', async (t) => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'ytdl-subtitle-check-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const saved = join(dir, 'selected.en.vtt');
    const empty = join(dir, 'empty.en.vtt');
    const stale = join(dir, 'old.en.vtt');
    const missing = join(dir, 'missing.en.vtt');
    await fs.writeFile(saved, 'WEBVTT\n');
    await fs.writeFile(empty, '');
    await fs.writeFile(stale, 'WEBVTT\n');
    const message = 'There are no subtitles for the requested languages';
    for (const [description, paths, output, code, success, errorKind] of [
        ['missing track on stdout', [], '[info] ' + message, 0, false, 'subtitle_unavailable'],
        ['missing track on stderr', [], 'ERROR: ' + message, 1, false, 'subtitle_unavailable'],
        ['no report despite an old VTT', [], '', 0, false],
        ['only nonexistent or empty reported files', [missing, empty], '', 0, false],
        ['a playlist entry saved a subtitle', [saved], '[info] ' + message, 0, true],
        ['download error stays an error', [saved], 'ERROR: HTTP Error 403', 1, false]
    ]) {
        await t.test(description, async (t) => {
            t.mock.method(taskManager, 'spawnProcess', (_task, _command, args) => {
                const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
                const reportFlag = args.indexOf('--print-to-file');
                assert.notEqual(reportFlag, -1);
                assert.equal(args[reportFlag + 1], 'after_video:%(requested_downloads.:.__files_to_move)j');
                if (paths.length) {
                    writeFileSync(args[reportFlag + 2], JSON.stringify([Object.fromEntries(paths.map((path) => [path, path]))]) + '\n');
                }
                queueMicrotask(() => {
                    if (output) child[code === 0 ? 'stdout' : 'stderr'].emit('data', Buffer.from(output + '\n'));
                    child.emit('close', code);
                });
                return child;
            });
            const result = await downloadSubtitle(['--write-subs', '--sub-langs', 'en', '--skip-download', '--convert-subs', 'vtt', '-P', dir, 'https://example.test/video']);
            assert.equal(result.success, success);
            assert.equal(result.errorKind, errorKind);
            assert.deepEqual(result.files, paths.includes(saved) ? [saved] : []);
            if (!errorKind && !success && code === 0) {
                assert.equal(result.error, 'Subtitle file was not saved.');
            }
        });
    }
});

test('AI subtitle downloads share saved-file verification and return the verified file names', {
    skip: process.platform === 'win32' ? 'uses a shell-script stand-in for subtitle discovery' : false
}, async (t) => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'ytdl-ai-subtitle-check-'));
    const bin = join(dir, 'bin');
    const folder = join(dir, 'downloads');
    const oldPath = process.env.PATH;
    t.after(async () => {
        process.env.PATH = oldPath;
        await fs.rm(dir, { recursive: true, force: true });
    });
    await fs.mkdir(bin);
    await fs.mkdir(folder);
    await fs.writeFile(join(bin, 'yt-dlp'), '#!/bin/sh\nprintf \'%s\' \'{"subtitles":{"en":[{"name":"English"}]}}\'\n', { mode: 0o755 });
    await fs.writeFile(join(folder, 'old.en.vtt'), 'WEBVTT\n');
    process.env.PATH = `${bin}:${oldPath}`;

    for (const [description, contents, output] of [
        ['missing track', null, '[info] There are no subtitles for the requested languages'],
        ['empty VTT', '', ''],
        ['saved VTT', 'WEBVTT\n', '']
    ]) {
        await t.test(description, async (t) => {
            t.mock.method(taskManager, 'spawnProcess', (_task, _command, args) => {
                assert.ok(args.includes('--no-playlist'));
                const reportFlag = args.indexOf('--print-to-file');
                assert.equal(args[reportFlag + 1], 'after_video:%(requested_downloads.:.__files_to_move)j');
                if (contents !== null) {
                    const path = join(args[args.indexOf('-P') + 1], 'new.en.vtt');
                    writeFileSync(path, contents);
                    writeFileSync(args[reportFlag + 2], JSON.stringify([{ [path]: path }]) + '\n');
                }
                const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
                queueMicrotask(() => {
                    if (output) child.stdout.emit('data', Buffer.from(output + '\n'));
                    child.emit('close', 0);
                });
                return child;
            });
            const result = await getTool('download_subtitles').run({ url: 'https://example.test/video', lang: 'en' }, { downloadFolder: folder });
            assert.equal(result.ok, Boolean(contents));
            assert.deepEqual(result.files, contents ? ['new.en.vtt'] : []);
            if (contents === null) assert.equal(result.errorKind, 'subtitle_unavailable');
            if (contents === '') assert.equal(result.error, 'Subtitle file was not saved.');
        });
    }
});

// ---------- output decoding ----------

test('line filters keep multi-byte characters that are split across chunks intact', () => {
    const child = { stdout: new EventEmitter(), stderr: new EventEmitter() };
    const lines = [];
    const flush = attachLineStreamFilters(child, (line) => lines.push(line));

    const bytes = Buffer.from('[download] Destination: 日本語のタイトル 🎬.mp4\nnext line\n', 'utf8');
    // Cut inside the three-byte character "本" and inside the four-byte emoji.
    const cutInCjk = bytes.indexOf(Buffer.from('本')) + 1;
    const cutInEmoji = bytes.indexOf(Buffer.from('🎬')) + 2;
    child.stdout.emit('data', bytes.subarray(0, cutInCjk));
    child.stdout.emit('data', bytes.subarray(cutInCjk, cutInEmoji));
    child.stdout.emit('data', bytes.subarray(cutInEmoji));
    flush();

    assert.deepEqual(lines, ['[download] Destination: 日本語のタイトル 🎬.mp4', 'next line']);
});

test('line filters deliver a final line that has no trailing newline when flushed', () => {
    const child = { stdout: new EventEmitter(), stderr: new EventEmitter() };
    const lines = [];
    const flush = attachLineStreamFilters(child, (line) => lines.push(line));
    child.stderr.emit('data', Buffer.from('ERROR: something'));
    assert.deepEqual(lines, []);
    flush();
    assert.deepEqual(lines, ['ERROR: something']);
});

// ---------- hardsub source discovery ----------

test('hardsub source discovery never picks a file the app produced itself', async () => {
    const now = new Date();
    const older = new Date(now.getTime() - 60_000);
    // The files the app produces are the newest in the folder; the real source is older.
    const folder = await makeFolder({
        'Talk.mp4': older,
        'Talk.en.vtt': older,
        'Talk_H264.mp4': now,
        'Talk_HEVC.mp4': now,
        'Talk_H264_temp.mp4': now,
        'Talk_hardsub.mp4': now
    });
    const found = await findHardsubSourceFiles(folder, 'en', null);
    assert.equal(found.videoFile, 'Talk.mp4');
    assert.equal(found.subtitlePath, join(folder, 'Talk.en.vtt'));
});

test('hardsub source discovery still accepts a source whose title merely mentions H264', async () => {
    const folder = await makeFolder({
        'H264 explained.mp4': new Date(),
        'H264 explained.en.vtt': new Date()
    });
    const found = await findHardsubSourceFiles(folder, 'en', null);
    assert.equal(found.videoFile, 'H264 explained.mp4');
});

test('thumbnail lookup prefers an exact name and otherwise a name that starts with the video name', () => {
    assert.equal(findMatchingThumbnail(['a.mp4', 'a.webp', 'a.jpg'], 'a'), 'a.jpg');
    assert.equal(findMatchingThumbnail(['a.mp4', 'a (1).png'], 'a'), 'a (1).png');
    assert.equal(findMatchingThumbnail(['a.mp4', 'b.jpg'], 'a'), null);
});

// ---------- yt-dlp arguments ----------

test('listing subtitles asks yt-dlp for the single video, not every entry of a playlist link', {
    skip: process.platform === 'win32' ? 'uses a shell-script stand-in for yt-dlp' : false
}, async () => {
    const binDir = await fs.mkdtemp(join(tmpdir(), 'ytdl-fake-bin-'));
    const argsFile = join(binDir, 'args.txt');
    const info = JSON.stringify({ subtitles: { en: [{ name: 'English' }] } });
    await fs.writeFile(
        join(binDir, 'yt-dlp'),
        `#!/bin/sh\nfor a in "$@"; do echo "$a"; done > '${argsFile}'\nprintf '%s' '${info}'\n`,
        { mode: 0o755 }
    );

    const oldPath = process.env.PATH;
    process.env.PATH = `${binDir}:${oldPath}`;
    try {
        const res = await listSubtitles('https://www.youtube.com/watch?v=abc&list=PL123', '', '');
        assert.equal(res.success, true, res.message);
        assert.deepEqual(res.subtitles, [{ code: 'en', name: 'English', type: 'manual' }]);
    } finally {
        process.env.PATH = oldPath;
    }

    const args = (await fs.readFile(argsFile, 'utf8')).split('\n').filter(Boolean);
    assert.ok(args.includes('--no-playlist'), `yt-dlp was called with: ${args.join(' ')}`);
    assert.equal(args.at(-1), 'https://www.youtube.com/watch?v=abc&list=PL123');
});

test('cancelling yt-dlp also stops a downloader child process', {
    skip: process.platform === 'win32' ? 'uses a POSIX process group' : false
}, async (t) => {
    const binDir = await fs.mkdtemp(join(tmpdir(), 'ytdl-cancel-bin-'));
    const oldPath = process.env.PATH;
    t.after(async () => {
        process.env.PATH = oldPath;
        await fs.rm(binDir, { recursive: true, force: true });
    });
    await fs.writeFile(join(binDir, 'yt-dlp'), `#!/bin/sh
sleep 30 &
printf '[download] %s\\n' "$!"
wait
`, { mode: 0o755 });
    process.env.PATH = `${binDir}:${oldPath}`;

    let childPid;
    let stoppedInTime = true;
    const cleanup = setTimeout(() => {
        stoppedInTime = false;
        if (childPid) process.kill(childPid, 'SIGKILL');
    }, 3000);
    try {
        const result = await runYtDlp([], (line) => {
            childPid = Number(line.split(' ')[1]);
            cancelCurrentTask();
        });
        assert.ok(childPid);
        assert.deepEqual(result, {
            success: false,
            cancelled: true,
            code: -1,
            output: 'Action cancelled by user.',
            error: 'Action cancelled by user.'
        });
        assert.ok(stoppedInTime, 'the child downloader kept running after cancellation');
    } finally {
        clearTimeout(cleanup);
    }
});

test('cancelling before spawn keeps the media lock until the cancelled task ends', () => {
    const task = taskManager.startTask('hardsub');
    try {
        assert.equal(cancelCurrentTask(), true);
        assert.throws(() => taskManager.spawnProcess(task, 'ffmpeg', []), /cancelled by user/);
        assert.throws(() => taskManager.startTask('run-command'), /Another task is already running/);
    } finally {
        taskManager.endTask(task);
    }

    const next = taskManager.startTask('run-command');
    try {
        assert.equal(next.isCancelled, false);
        assert.equal(next.isDone, false);
    } finally {
        taskManager.endTask(next);
    }
    assert.equal(cancelCurrentTask(), false);
});

// ---------- ffmpeg arguments ----------

test('re-encode and hardsub commands overwrite their temporary output instead of waiting for a prompt', () => {
    const reEncode = buildFfmpegReEncodeArgs({ filePath: '/in.mp4', outputPath: '/out.mp4', audioCodec: 'aac' });
    assert.equal(reEncode[0], '-y');
    assert.equal(reEncode.at(-1), '/out.mp4');
    assert.deepEqual(reEncode.slice(1, 3), ['-i', '/in.mp4']);

    for (const thumbnailPath of [null, '/thumb.jpg', '/thumb.WEBP']) {
        const hardsub = buildFfmpegHardsubArgs({
            videoPath: '/in.mp4',
            outputPath: '/out.mp4',
            subtitlePath: '/in.en.vtt',
            thumbnailPath,
            codec: 'h264',
            audioCodec: 'aac'
        });
        assert.equal(hardsub[0], '-y');
        assert.equal(hardsub.at(-1), '/out.mp4');
        assert.deepEqual(hardsub.slice(1, 3), ['-i', '/in.mp4']);
        if (thumbnailPath) {
            assert.equal(hardsub[hardsub.indexOf('-c:v:1') + 1], thumbnailPath.endsWith('.WEBP') ? 'mjpeg' : 'copy');
        }
    }
});

test('hardsub uses the shared resolution tiers and keeps the original bitrates when dimensions are unknown', () => {
    for (const [codec, videoHeight, thumbnailPath, bitrate] of [
        ['h264', undefined, null, '5000k'],
        ['hevc', undefined, null, '3000k'],
        ['h264', 1080, null, '8000k'],
        ['hevc', 1080, '/thumb.jpg', '4800k'],
        ['h264', 2160, '/thumb.jpg', '24000k'],
        ['hevc', 2160, null, '14400k']
    ]) {
        const args = buildFfmpegHardsubArgs({
            videoPath: '/in.mp4', outputPath: '/out.mp4', subtitlePath: '/in.en.vtt',
            thumbnailPath, codec, audioCodec: 'aac_at', videoHeight
        });
        const stream = thumbnailPath ? ':0' : '';
        assert.equal(args[args.indexOf(`-b:v${stream}`) + 1], bitrate);
        assert.equal(args[args.indexOf(`-c:a${stream}`) + 1], 'aac_at');
        assert.equal(args[args.indexOf('-aac_at_mode') + 1], 'cvbr');
        assert.equal(args[args.indexOf(`-b:a${stream}`) + 1], '128k');
    }
});

test('macOS hardsub uses Hiragino Sans GB and keeps the thumbnail when falling back to libx264', {
    skip: process.platform !== 'darwin'
}, () => {
    const input = {
        videoPath: '/in.webm', outputPath: '/out.mp4', subtitlePath: '/in.zh-Hans.vtt',
        thumbnailPath: '/thumb.jpg', codec: 'h264', audioCodec: 'aac', subtitlePosition: 'top'
    };
    const hardware = buildFfmpegHardsubArgs(input);
    const software = buildFfmpegHardsubArgs({ ...input, softwareVideo: true });
    assert.equal(hardware[hardware.indexOf('-c:v:0') + 1], 'h264_videotoolbox');
    assert.equal(hardware[hardware.indexOf('-allow_sw:v:0') + 1], '1');
    assert.equal(software[software.indexOf('-c:v:0') + 1], 'libx264');
    assert.equal(software[software.indexOf('-pix_fmt:v:0') + 1], 'yuv420p');
    assert.equal(software[software.indexOf('-c:v:1') + 1], 'copy');
    assert.ok(!software.includes('-allow_sw:v:0'));
    assert.match(software[software.indexOf('-filter:v:0') + 1], /FontName=Hiragino Sans GB,Alignment=6/);
});

test('hardsub retries a VideoToolbox failure with software and keeps the audio fallback', async (t) => {
    const folder = await makeFolder({ 'output.mp4': new Date() });
    t.after(() => fs.rm(folder, { recursive: true, force: true }));
    const outputPath = join(folder, 'output.mp4');
    const task = taskManager.startTask('hardsub');
    t.after(() => taskManager.endTask(task));
    const attempts = [];
    const progress = [];
    t.mock.method(taskManager, 'spawnProcess', (_task, _command, args) => {
        attempts.push(args);
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
        setImmediate(() => {
            child.stderr.emit('data', '  Duration: 00:00:10.00, start: 0.000000\n');
            if (args[0] === 'h264_videotoolbox') {
                child.stderr.emit('data', '[h264_videotoolbox @ 0x123] Cannot create comp');
                child.stderr.emit('data', 'ression session: -12903\rframe=0 time=00:00:00.00\n');
                child.stderr.emit('data', '[Parsed_subtitles_0 @ 0x123] libass warning\n'.repeat(60));
                child.emit('close', 1);
            } else if (args[1] !== 'aac') {
                child.stderr.emit('data', `Unknown encoder '${args[1]}'`);
                child.emit('close', 1);
            } else {
                child.stderr.emit('data', 'frame=20 time=00:00:05.00\r');
                child.emit('close', 0);
            }
        });
        return child;
    });

    const result = await runFfmpegWithCodecFallback({
        task, outputPath, logPrefix: 'Hardcoding', h264Fallback: true,
        onProgress: (line) => progress.push(line),
        buildArgs: (audioCodec, softwareVideo) => [softwareVideo ? 'libx264' : 'h264_videotoolbox', audioCodec]
    });
    assert.equal(result.success, true);
    assert.equal(attempts[0][0], 'h264_videotoolbox');
    assert.deepEqual(attempts[1], ['libx264', attempts[0][1]]);
    assert.deepEqual(attempts.at(-1), ['libx264', 'aac']);
    assert.equal(progress.filter((line) => line.includes('VideoToolbox failed')).length, 1);
    assert.ok(progress.some((line) => line.includes('50.0%')));
    await assert.rejects(fs.access(outputPath), { code: 'ENOENT' });
});

// ---------- cleanup ownership ----------

test('reEncodeToMp4 separates newly created sidecars from preExisting inputs and allows selective deletion', async (t) => {
    const folder = await makeFolder({ 'clip.webm': new Date(), 'clip.jpg': new Date() });
    const binDir = await fs.mkdtemp(join(tmpdir(), 'ytdl-reencode-bin-'));
    const oldPath = process.env.PATH;
    t.after(async () => {
        process.env.PATH = oldPath;
        await fs.rm(folder, { recursive: true, force: true });
        await fs.rm(binDir, { recursive: true, force: true });
    });

    if (process.platform === 'win32') return;
    await fs.writeFile(join(binDir, 'ffmpeg'), '#!/bin/sh\nout=""\nfor a in "$@"; do out="$a"; done\nprintf "mp4" > "$out"\n', { mode: 0o755 });
    process.env.PATH = `${binDir}:${oldPath}`;

    const res = await reEncodeToMp4(folder, 'clip.webm', () => {}, { preExisting: new Set(['clip.webm']) });
    assert.equal(res.success, true, res.error);
    assert.deepEqual(res.tmpFiles, [join(folder, 'clip.jpg')]);
    assert.deepEqual(res.existingFiles, [join(folder, 'clip.webm')]);

    // Delete only the selected thumbnail, keeping the pre-existing video intact.
    await deleteTemporaryFiles(res.tmpFiles);
    await assert.rejects(fs.access(join(folder, 'clip.jpg')), { code: 'ENOENT' });
    assert.equal(await fs.readFile(join(folder, 'clip.webm'), 'utf8'), 'x');

    // Pre-existing files offered in existingFiles can still be deleted when explicitly checked.
    await deleteTemporaryFiles(res.existingFiles);
    await assert.rejects(fs.access(join(folder, 'clip.webm')), { code: 'ENOENT' });
});

test('downloadWithHardsub classifies newly downloaded vs pre-existing files cleanly', {
    skip: process.platform === 'win32' ? 'uses shell-script tool stand-ins' : false
}, async (t) => {
    const folder = await makeFolder({ 'Talk.mp4': new Date() });
    const binDir = await fs.mkdtemp(join(tmpdir(), 'ytdl-hardsub-bin-'));
    const oldPath = process.env.PATH;
    t.after(async () => {
        process.env.PATH = oldPath;
        await fs.rm(folder, { recursive: true, force: true });
        await fs.rm(binDir, { recursive: true, force: true });
    });

    await fs.writeFile(join(binDir, 'yt-dlp'), `#!/bin/sh
printf 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHi\n' > "${folder}/Talk.en.vtt"
printf 'jpg' > "${folder}/Talk.jpg"
`, { mode: 0o755 });
    await fs.writeFile(join(binDir, 'ffprobe'), '#!/bin/sh\nprintf \'{"streams":[{"width":1280,"height":720}]}\'\n', { mode: 0o755 });
    await fs.writeFile(join(binDir, 'ffmpeg'), `#!/bin/sh
if [ "$1" = "-filters" ]; then
  printf ' .. subtitles V->V Render text subtitles\n'
  exit 0
fi
out=""
for a in "$@"; do out="$a"; done
printf 'hardsub' > "$out"
`, { mode: 0o755 });

    process.env.PATH = `${binDir}:${oldPath}`;
    const res = await downloadWithHardsub({
        url: 'https://example.test/video',
        downloadFolder: folder,
        subtitleLang: 'en',
        subtitleType: 'manual',
        codec: 'h264',
        subtitlePosition: 'bottom'
    });

    assert.equal(res.success, true, res.error);
    assert.deepEqual(new Set(res.tmpFiles), new Set([join(folder, 'Talk.en.vtt'), join(folder, 'Talk.jpg')]));
    assert.deepEqual(res.existingFiles, [join(folder, 'Talk.mp4')]);

    // Selective deletion removes only chosen files while leaving Talk.mp4 untouched.
    await deleteTemporaryFiles([join(folder, 'Talk.en.vtt')]);
    await assert.rejects(fs.access(join(folder, 'Talk.en.vtt')), { code: 'ENOENT' });
    assert.equal(await fs.readFile(join(folder, 'Talk.jpg'), 'utf8'), 'jpg');
    assert.equal(await fs.readFile(join(folder, 'Talk.mp4'), 'utf8'), 'x');
});
