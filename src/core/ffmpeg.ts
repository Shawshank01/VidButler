import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import { extname } from 'path';
import { findExecutable } from '../dependencies.ts';
import { taskManager } from './task-manager.ts';
import type { MediaTask } from './task-manager.ts';

type Progress = (line: string) => void;
interface OutputPaths {
    outputPath: string;
    thumbnailPath?: string | null;
}
interface ProbeStream {
    codec_type?: string;
    codec_name?: string;
    width?: number;
    height?: number;
    display_aspect_ratio?: string;
    avg_frame_rate?: string;
    r_frame_rate?: string;
    pix_fmt?: string;
    bit_rate?: string;
    channels?: number;
    channel_layout?: string;
    sample_rate?: string;
    tags?: { language?: string; title?: string };
    disposition?: { attached_pic?: number; still_image?: number; forced?: number; default?: number };
}
interface ProbeData {
    format?: { duration?: string; size?: string; bit_rate?: string; format_name?: string };
    streams?: ProbeStream[];
}
type ProbeResult = { ok: true; data: ProbeData } | { ok: false; error: string };
import { logger } from './logger.ts';
import { aacEncoderArgs, isH264VideoToolboxError, videoBitrate } from './encoding.ts';
import { attachLineStreamFilters } from './log-filter.ts';

// Platform-adaptive default subtitle font (single font family name without commas for ASS style)
const DEFAULT_SUBTITLE_FONT = process.platform === 'darwin'
    ? 'Hiragino Sans GB'
    : process.platform === 'win32'
        ? 'Microsoft YaHei'
        : 'DejaVu Sans';

// Centralised transcoding and encoding configuration parameters
const TRANSCODE_CONFIG = {
    crf: '22',
    preset: 'veryslow',
    pixelFormatHevc: 'p010le',
    tagH264: 'avc1',
    tagHevc: 'hvc1',
    audioCodecs: process.platform === 'darwin'
        ? ['aac_at', 'libfdk_aac', 'aac']
        : ['libfdk_aac', 'aac']
};

function attachedPictureArgs(thumbnailPath: string): string[] {
    const codec = extname(thumbnailPath).toLowerCase() === '.webp' ? 'mjpeg' : 'copy';
    return ['-c:v:1', codec, '-disposition:v:1', 'attached_pic'];
}

// Helper to construct FFmpeg arguments for re-encoding
export function buildFfmpegReEncodeArgs({ filePath, outputPath, thumbnailPath, audioCodec }: OutputPaths & {
    filePath: string;
    audioCodec: string;
}) {
    const args = ['-y', '-i', filePath];
    if (thumbnailPath) {
        args.push('-i', thumbnailPath);
        args.push('-map', '0:v:0', '-map', '0:a:0', '-map', '1:v:0');
        args.push(
            '-c:v:0', 'libx264',
            '-crf:0', TRANSCODE_CONFIG.crf,
            '-preset', TRANSCODE_CONFIG.preset,
            '-tag:v:0', TRANSCODE_CONFIG.tagH264,
            ...aacEncoderArgs(audioCodec, ':0')
        );
        args.push(...attachedPictureArgs(thumbnailPath));
    } else {
        args.push(
            '-c:v', 'libx264',
            '-crf', TRANSCODE_CONFIG.crf,
            '-preset', TRANSCODE_CONFIG.preset,
            '-tag:v', TRANSCODE_CONFIG.tagH264,
            ...aacEncoderArgs(audioCodec)
        );
    }
    args.push(outputPath);
    return args;
}

// Helper to construct FFmpeg arguments for hardcoding subtitles
export function buildFfmpegHardsubArgs({
    videoPath, outputPath, subtitlePath, thumbnailPath, codec, audioCodec,
    videoHeight = 720, subtitlePosition = 'bottom', softwareVideo = false
}: OutputPaths & {
    videoPath: string;
    subtitlePath: string;
    codec: string;
    audioCodec: string;
    videoHeight?: number;
    subtitlePosition?: string;
    softwareVideo?: boolean;
}) {
    const args = ['-y'];
    const escapedSubPath = subtitlePath.replace(/\\/g, '/').replace(/'/g, "'\\''").replace(/:/g, '\\:');

    args.push('-i', videoPath);

    // Alignment: 2 = Bottom Center (default), 6 = Top Center
    const alignment = subtitlePosition === 'top' ? '6' : '2';
    const subFilter = `subtitles='${escapedSubPath}':force_style='FontName=${DEFAULT_SUBTITLE_FONT},Alignment=${alignment}'`;
    if (thumbnailPath) {
        args.push('-i', thumbnailPath);
        args.push('-map', '0:v:0', '-map', '0:a:0', '-map', '1:v:0');
        args.push('-filter:v:0', subFilter);
    } else {
        args.push('-vf', subFilter);
    }

    const hevc = codec === 'hevc';
    const videoToolbox = process.platform === 'darwin' && !softwareVideo;
    const stream = thumbnailPath ? ':0' : '';
    const vcodec = videoToolbox ? (hevc ? 'hevc_videotoolbox' : 'h264_videotoolbox') : (hevc ? 'libx265' : 'libx264');
    args.push(
        `-c:v${stream}`, vcodec,
        `-b:v${stream}`, videoBitrate(hevc ? 'hevc' : 'h264', videoHeight),
        `-tag:v${stream}`, hevc ? TRANSCODE_CONFIG.tagHevc : TRANSCODE_CONFIG.tagH264
    );
    if (hevc) args.push(`-pix_fmt:v${stream}`, TRANSCODE_CONFIG.pixelFormatHevc);
    if (videoToolbox) args.push(`-allow_sw:v${stream}`, '1');
    if (softwareVideo && !hevc) args.push(`-pix_fmt:v${stream}`, 'yuv420p');

    args.push(...aacEncoderArgs(audioCodec, thumbnailPath ? ':0' : ''));

    if (thumbnailPath) {
        args.push(...attachedPictureArgs(thumbnailPath));
    }

    args.push('-abort_on', 'empty_output_stream', outputPath);
    return args;
}

// Reusable runner for FFmpeg transcoding with audio and optional H.264 encoder fallbacks.
export async function runFfmpegWithCodecFallback({ task, onProgress, buildArgs, outputPath, logPrefix, h264Fallback = false }: {
    task: MediaTask;
    onProgress: Progress;
    buildArgs: (audioCodec: string, softwareVideo: boolean) => string[];
    outputPath: string;
    logPrefix: string;
    h264Fallback?: boolean;
}) {
    const audioCodecs = TRANSCODE_CONFIG.audioCodecs;
    let success = false;
    let lastCode: number | null = 0;
    let lastError = '';
    let softwareVideo = false;

    for (let audioIndex = 0; audioIndex < audioCodecs.length;) {
        if (task.isCancelled) break;

        const audioCodec = audioCodecs[audioIndex];
        const args = buildArgs(audioCodec, softwareVideo);
        logger.info(`${logPrefix} FFmpeg args:`, args);

        const stderrLines: string[] = [];
        let videoToolboxError = '';
        let totalDurationSeconds = 0;
        let headerBuffer = '';

        const exitCode = await new Promise<number | null>((resolve) => {
            let child;
            try {
                child = taskManager.spawnProcess(task, 'ffmpeg', args);
            } catch {
                resolve(-1);
                return;
            }

            const flushLines = attachLineStreamFilters(child, (str) => {
                if (task.isCancelled) return;

                if (!totalDurationSeconds) {
                    headerBuffer += str;
                    const durMatch = headerBuffer.match(/Duration:\s*(\d{2}):(\d{2}):([\d.]+)/);
                    if (durMatch) {
                        const durSec = parseInt(durMatch[1], 10) * 3600 + parseInt(durMatch[2], 10) * 60 + parseFloat(durMatch[3]);
                        if (durSec > 0.5) {
                            totalDurationSeconds = durSec;
                            headerBuffer = '';
                        }
                    } else if (headerBuffer.length > 4096) {
                        headerBuffer = headerBuffer.slice(-1024);
                    }
                }

                if (str.includes('time=') || str.includes('frame=')) {
                    const timeMatch = str.match(/time=\s*(\d{2}):(\d{2}):([\d.]+)/);
                    const speedMatch = str.match(/speed=\s*([\d.]+)x/i);
                    const sizeMatch = str.match(/size=\s*([^\s]+)/);

                    if (timeMatch && totalDurationSeconds > 0) {
                        const curSec = parseInt(timeMatch[1], 10) * 3600 + parseInt(timeMatch[2], 10) * 60 + parseFloat(timeMatch[3]);
                        const pct = Math.min(99.9, Math.max(0, (curSec / totalDurationSeconds) * 100));
                        const speedVal = speedMatch ? parseFloat(speedMatch[1]) : 0;
                        const speedStr = speedVal > 0 ? `${speedVal.toFixed(1)}x` : '';

                        let etaStr = '';
                        if (speedVal > 0 && curSec < totalDurationSeconds) {
                            const remainingSec = Math.round((totalDurationSeconds - curSec) / speedVal);
                            const m = Math.floor(remainingSec / 60);
                            const s = remainingSec % 60;
                            etaStr = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
                        }

                        const totMin = Math.floor(totalDurationSeconds / 60);
                        const totSec = Math.floor(totalDurationSeconds % 60);
                        const totFormatted = `${String(totMin).padStart(2, '0')}:${String(totSec).padStart(2, '0')}`;

                        const curMin = Math.floor(curSec / 60);
                        const curSecPart = Math.floor(curSec % 60);
                        const curFormatted = `${String(curMin).padStart(2, '0')}:${String(curSecPart).padStart(2, '0')}`;

                        const etaPart = etaStr ? ` ETA ${etaStr}` : '';
                        const speedPart = speedStr ? ` at ${speedStr}` : '';
                        const sizePart = sizeMatch ? ` (${sizeMatch[1]})` : '';

                        onProgress(`[ffmpeg] ${pct.toFixed(1)}% of ~${totFormatted} (${curFormatted})${speedPart}${sizePart}${etaPart}`);
                    } else {
                        onProgress(`${logPrefix} (${audioCodec}): ${str.trim()}`);
                    }
                } else {
                    const line = str.trim();
                    if (h264Fallback && !videoToolboxError && isH264VideoToolboxError(line)) videoToolboxError = line;
                    stderrLines.push(line);
                    if (stderrLines.length > 50) {
                        stderrLines.splice(0, stderrLines.length - 50);
                    }
                }
            }, { suppressNoise: false });

            child.on('close', (code) => {
                flushLines();
                resolve(code);
            });
        });

        if (task.isCancelled) {
            break;
        }

        if (exitCode === 0) {
            success = true;
            break;
        } else {
            try { await fs.unlink(outputPath); } catch { /* ignore */ }
            const errorLines = stderrLines.slice(-15);
            if (videoToolboxError && !errorLines.includes(videoToolboxError)) errorLines.unshift(videoToolboxError);
            const errorSnippet = errorLines.join('\n');
            logger.error(`${logPrefix} with ${audioCodec} failed with code ${exitCode}:\n${errorSnippet}`);
            lastCode = exitCode;
            lastError = errorSnippet;

            if (videoToolboxError && !softwareVideo) {
                softwareVideo = true;
                onProgress('VideoToolbox failed, trying the software H.264 encoder...');
                continue;
            }

            // If the failure is due to filtergraph/subtitles, retrying other audio codecs will not help
            if (
                errorSnippet.includes('No option name near') ||
                errorSnippet.includes('Error parsing filterchain') ||
                /Error (?:initializing|applying|reinitializing) filters|Error opening filters/i.test(errorSnippet)
            ) {
                break;
            }

            audioIndex++;
            if (audioCodec === 'aac_at') {
                onProgress('aac_at not available, trying with libfdk_aac...');
            } else if (audioCodec === 'libfdk_aac') {
                onProgress('libfdk_aac not available, trying with aac...');
            }
        }
    }

    return { success, lastCode, lastError, isCancelled: task.isCancelled };
}

/** Run ffprobe to get structured stream and format metadata for a media file. */
export async function probeMedia(filePath: string): Promise<ProbeResult> {
    const executable = await findExecutable('ffprobe');
    if (!executable) {
        return { ok: false, error: 'ffprobe is not installed or bundled.' };
    }

    return new Promise<ProbeResult>((resolve) => {
        const args = [
            '-v', 'error',
            '-print_format', 'json',
            '-show_format',
            '-show_streams',
            filePath
        ];

        let child;
        try {
            child = spawn(executable, args);
        } catch (err) {
            resolve({ ok: false, error: `Failed to spawn ffprobe: ${err instanceof Error ? err.message : String(err)}` });
            return;
        }

        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        let stdout = '';
        let stderr = '';

        child.stdout.on('data', (d) => { stdout += d; });
        child.stderr.on('data', (d) => { stderr += d; });

        const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch { /* ignore */ }
            resolve({ ok: false, error: 'ffprobe timed out after 15 seconds.' });
        }, 15000);

        child.on('error', (err) => {
            clearTimeout(timer);
            resolve({ ok: false, error: `ffprobe error: ${err.message}` });
        });

        child.on('close', (code) => {
            clearTimeout(timer);
            if (code !== 0) {
                const err = stderr.trim() || `ffprobe failed with exit code ${code}`;
                resolve({ ok: false, error: err });
                return;
            }

            try {
                const data = JSON.parse(stdout);
                resolve({ ok: true, data });
            } catch (parseErr) {
                resolve({ ok: false, error: `Failed to parse ffprobe output: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}` });
            }
        });
    });
}

/** Convert raw ffprobe JSON output into a curated media summary. */
export function summarizeMediaInfo(data: ProbeData, filename: string) {
    const format = data.format || {};
    const streams = Array.isArray(data.streams) ? data.streams : [];

    const durationSec = format.duration ? parseFloat(format.duration) : null;
    let durationFormatted = null;
    if (durationSec !== null && !isNaN(durationSec)) {
        const total = Math.round(durationSec);
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const s = total % 60;
        durationFormatted = h > 0
            ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
            : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    }

    const sizeBytes = format.size ? Number(format.size) : null;
    const sizeMb = sizeBytes ? Math.round((sizeBytes / (1024 * 1024)) * 10) / 10 : null;
    const bitrateKbps = format.bit_rate ? Math.round(Number(format.bit_rate) / 1000) : null;

    const videoStreams = [];
    const audioStreams = [];
    const subtitleStreams = [];

    for (const s of streams) {
        if (s.codec_type === 'video') {
            const isAttachedPic = s.disposition?.attached_pic === 1 || s.disposition?.still_image === 1;
            let fps = null;
            if (s.avg_frame_rate && s.avg_frame_rate !== '0/0') {
                const [num, den] = s.avg_frame_rate.split('/').map(Number);
                if (den && num) fps = Math.round((num / den) * 100) / 100;
            } else if (s.r_frame_rate && s.r_frame_rate !== '0/0') {
                const [num, den] = s.r_frame_rate.split('/').map(Number);
                if (den && num) fps = Math.round((num / den) * 100) / 100;
            }

            const info = {
                codec: s.codec_name || 'unknown',
                width: s.width || null,
                height: s.height || null,
                resolution: (s.width && s.height) ? `${s.width}x${s.height}` : null,
                aspect_ratio: s.display_aspect_ratio || null,
                fps,
                pixel_format: s.pix_fmt || null,
                bit_rate_kbps: s.bit_rate ? Math.round(Number(s.bit_rate) / 1000) : null,
                ...(isAttachedPic ? { is_attached_pic: true } : {})
            };
            videoStreams.push(info);
        } else if (s.codec_type === 'audio') {
            audioStreams.push({
                codec: s.codec_name || 'unknown',
                channels: s.channels ?? null,
                channel_layout: s.channel_layout || null,
                sample_rate_hz: s.sample_rate ? Number(s.sample_rate) : null,
                bit_rate_kbps: s.bit_rate ? Math.round(Number(s.bit_rate) / 1000) : null,
                language: s.tags?.language || null,
                title: s.tags?.title || null
            });
        } else if (s.codec_type === 'subtitle') {
            subtitleStreams.push({
                codec: s.codec_name || 'unknown',
                language: s.tags?.language || null,
                title: s.tags?.title || null,
                is_forced: s.disposition?.forced === 1,
                is_default: s.disposition?.default === 1
            });
        }
    }

    const mainVideo = videoStreams.find((v) => !v.is_attached_pic) || videoStreams[0] || null;
    const mainAudio = audioStreams[0] || null;

    return {
        ok: true as const,
        file: filename,
        format: format.format_name || null,
        duration: durationFormatted,
        duration_seconds: durationSec ? Math.round(durationSec * 100) / 100 : null,
        size_mb: sizeMb,
        bit_rate_kbps: bitrateKbps,
        video: mainVideo,
        audio: mainAudio,
        ...(videoStreams.length > 1 ? { video_streams: videoStreams } : {}),
        ...(audioStreams.length > 1 ? { audio_streams: audioStreams } : {}),
        ...(subtitleStreams.length > 0 ? { subtitle_streams: subtitleStreams } : {})
    };
}

/** Determine the audio file extension, without the leading dot. */
export function determineAudioExtension(format: string, nativeCodec = '') {
    if (format === 'best') {
        const codec = (nativeCodec || '').toLowerCase();
        if (codec === 'aac') return 'm4a';
        if (codec === 'opus') return 'opus';
        if (codec === 'mp3') return 'mp3';
        if (codec === 'flac') return 'flac';
        if (codec === 'vorbis') return 'ogg';
        if (codec === 'alac') return 'm4a';
        if (codec === 'wav' || codec.startsWith('pcm_')) return 'wav';
        return 'm4a';
    }
    return format;
}

/** Construct FFmpeg arguments to extract audio from a video file. */
export function buildFfmpegExtractAudioArgs({ inputPath, outputPath, format = 'best', nativeCodec = '' }: {
    inputPath: string;
    outputPath: string;
    format?: string;
    nativeCodec?: string;
}) {
    const args = ['-y', '-i', inputPath, '-vn'];

    if (format === 'best') {
        args.push('-c:a', 'copy');
    } else if (format === 'mp3') {
        if (nativeCodec === 'mp3') {
            args.push('-c:a', 'copy');
        } else {
            args.push('-c:a', 'libmp3lame', '-q:a', '2');
        }
    } else if (format === 'm4a') {
        if (nativeCodec === 'aac') {
            args.push('-c:a', 'copy');
        } else {
            args.push('-c:a', 'aac', '-b:a', '192k');
        }
    } else if (format === 'opus') {
        if (nativeCodec === 'opus') {
            args.push('-c:a', 'copy');
        } else {
            args.push('-c:a', 'libopus', '-b:a', '160k');
        }
    } else if (format === 'flac') {
        if (nativeCodec === 'flac') {
            args.push('-c:a', 'copy');
        } else {
            args.push('-c:a', 'flac');
        }
    } else if (format === 'wav') {
        args.push('-c:a', 'pcm_s16le');
    } else {
        args.push('-c:a', 'copy');
    }

    args.push(outputPath);
    return args;
}

/** Run a generic FFmpeg process attached to a task, streaming progress. */
export async function runFfmpegProcess({ task, args, onProgress = () => {}, logPrefix = 'FFmpeg' }: {
    task: MediaTask;
    args: string[];
    onProgress?: Progress;
    logPrefix?: string;
}) {
    logger.info(`${logPrefix} FFmpeg args:`, args);

    const stderrLines: string[] = [];
    let totalDurationSeconds = 0;
    let headerBuffer = '';

    const exitCode = await new Promise<number | null>((resolve) => {
        let child;
        try {
            child = taskManager.spawnProcess(task, 'ffmpeg', args);
        } catch {
            resolve(-1);
            return;
        }

        const handleData = (data: Buffer | string) => {
            if (task.isCancelled) return;
            const str = data.toString();

            if (!totalDurationSeconds) {
                headerBuffer += str;
                const durMatch = headerBuffer.match(/Duration:\s*(\d{2}):(\d{2}):([\d.]+)/);
                if (durMatch) {
                    const durSec = parseInt(durMatch[1], 10) * 3600 + parseInt(durMatch[2], 10) * 60 + parseFloat(durMatch[3]);
                    if (durSec > 0.5) {
                        totalDurationSeconds = durSec;
                        headerBuffer = '';
                    }
                } else if (headerBuffer.length > 4096) {
                    headerBuffer = headerBuffer.slice(-1024);
                }
            }

            if (str.includes('time=')) {
                const timeMatch = str.match(/time=\s*(\d{2}):(\d{2}):([\d.]+)/);
                const speedMatch = str.match(/speed=\s*([\d.]+)x/i);
                if (timeMatch && totalDurationSeconds > 0) {
                    const curSec = parseInt(timeMatch[1], 10) * 3600 + parseInt(timeMatch[2], 10) * 60 + parseFloat(timeMatch[3]);
                    const pct = Math.min(99.9, Math.max(0, (curSec / totalDurationSeconds) * 100));
                    const speedVal = speedMatch ? parseFloat(speedMatch[1]) : 0;
                    const speedStr = speedVal > 0 ? ` at ${speedVal.toFixed(1)}x` : '';
                    onProgress(`[ffmpeg] ${pct.toFixed(1)}%${speedStr}`);
                } else {
                    onProgress(`${logPrefix}: ${str.trim()}`);
                }
            } else {
                const lines = str.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
                stderrLines.push(...lines);
                if (stderrLines.length > 50) {
                    stderrLines.splice(0, stderrLines.length - 50);
                }
            }
        };

        child.stdout.on('data', handleData);
        child.stderr.on('data', handleData);
        child.on('close', (code) => resolve(code));
    });

    const errorSnippet = stderrLines.slice(-15).join('\n');
    return {
        success: exitCode === 0 && !task.isCancelled,
        code: exitCode,
        error: exitCode === 0 ? '' : errorSnippet,
        isCancelled: task.isCancelled
    };
}
