// Helpers shared by the tool definitions.
import { promises as fs } from 'fs';
import { basename, dirname, join, resolve } from 'path';
import { runYtDlp, listSubtitles, parseSidecarReport, SIDECAR_REPORT_TEMPLATE } from '../../core/tools.ts';
import { destinationConflict, publishFiles } from '../../core/publish-files.ts';
import { ValidationError } from '../validate.ts';
import { requireFolder } from '../context.ts';

import uiCatalog from '../../i18n/catalog.cts';
import type { UiTranslator } from '../../types/ui-language.d.ts';
import type { ConversionResult, MediaOperationResult, SubtitleTrack } from '../../core/tools.ts';
import type { ToolDeclaration } from '../types.js';
import type { TranscriptPart } from '../transcript-summary.ts';
import type { parseWebVtt } from '../../core/webvtt.ts';
import type { ToolName } from './names.ts';

const noop = () => { };

export type ToolArguments = Record<string, unknown>;
export type ToolRisk = 'low' | 'high';
export type ToolFailure = { ok: false; error: string; cancelled?: boolean } & Record<string, unknown>;
export type ToolResult = ({ ok: true; cancelled?: false } & Record<string, unknown>) | ToolFailure;

export type TranscriptPage = TranscriptPart['section'] & { cue: number; offset: number };
export type TranscriptCue = ReturnType<typeof parseWebVtt> extends Iterable<infer Cue> ? Cue : never;
export type TranscriptContent = { transcript: string } | { summary_notes: string };
export interface TranscriptCache {
    url: string;
    lang?: string;
    track: SubtitleTrack;
    pages: TranscriptPage[];
    cues: TranscriptCue[];
    summary?: { page: number; content: TranscriptContent };
}

/** Per-run context supplied by the app. */
export interface ToolContext {
    downloadFolder: string;
    browser?: string;
    proxy?: string;
    onProgress?: (text: string) => void;
    signal?: AbortSignal;
    transcript?: TranscriptCache;
    transcriptInputChars?: number;
    discoverTranscriptInputChars?: () => Promise<number | undefined>;
    transcriptPagesRead?: number;
    summarizeTranscriptPart?: (part: TranscriptPart) => Promise<string>;
}

interface ToolSpec {
    name: ToolName;
    description: string;
    risk?: ToolRisk | ((args: ToolArguments) => ToolRisk);
    properties?: Record<string, unknown>;
    required?: string[];
    describe(args: ToolArguments, t: UiTranslator): string;
    run(args: ToolArguments, ctx: ToolContext): Promise<ToolResult>;
}

export interface Tool extends Omit<ToolSpec, 'properties' | 'required' | 'risk' | 'describe'> {
    describe(args: ToolArguments, t?: UiTranslator): string;
    risk: NonNullable<ToolSpec['risk']>;
    parameters: ToolDeclaration['parameters'] & { properties: Record<string, unknown> };
}

const english: UiTranslator = (key, values) => uiCatalog.translate('en', key, values);

/** Declare a validated media tool with its model-facing JSON schema. */
export function defineTool({ name, description, risk = 'low', properties = {}, required = [], describe, run }: ToolSpec): Tool {
    return {
        name,
        description,
        risk,
        parameters: { type: 'object', properties, ...(required.length > 0 ? { required } : {}) },
        describe: (args, t = english) => describe(args, t),
        run
    };
}

export const urlProperty = {
    type: 'string',
    description: 'The http(s) URL of the video or page, exactly as given by the user.'
};

export const playlistProperty = {
    type: 'boolean',
    description: 'Set true ONLY if the user explicitly asked to download a whole playlist.'
};

export const AUDIO_FORMATS = ['best', 'm4a', 'mp3', 'opus', 'flac', 'wav'] as const;

/** Whole-playlist operations are high risk; everything else is low. */
export const playlistRisk = (args: ToolArguments): ToolRisk => (args.playlist === true ? 'high' : 'low');

/** Proxy, cookie, and remote components arguments, in the same form the classic UI uses. */
export function commonArgs(ctx: ToolContext) {
    const args = ['--remote-components', 'ejs:github'];
    if (ctx.proxy) args.push('--proxy', ctx.proxy);
    if (ctx.browser) args.push('--cookies-from-browser', ctx.browser);
    return args;
}

export function lastLines(text: string | undefined, count = 30) {
    return String(text || '').split('\n').slice(-count).join('\n').trim();
}

/** Run yt-dlp, reporting progress to the user. */
export function runYtDlpIn(ctx: ToolContext, args: string[]) {
    return runYtDlp(args, ctx.onProgress || noop);
}

/** Progress callback of a context (a no-op if there is none). */
export function progressOf(ctx: ToolContext) {
    return ctx.onProgress || noop;
}

/** Translate a media operation result into the agent's result format. */
export function outcome<Extra extends Record<string, unknown>>(res: MediaOperationResult, extra: Extra): ToolResult & Extra {
    return res.success
        ? { ok: true, cancelled: false, ...extra }
        : { ok: false, cancelled: res.cancelled, error: res.error, ...extra };
}

/** Run a yt-dlp download and capture the final file paths via a temporary manifest file. */
export async function runDownload(specificArgs: string[], url: string, ctx: ToolContext, { playlist = false, sidecarOnly = false } = {}) {
    const folder = requireFolder(ctx);
    return withDownloadStage(folder, async (stage) => {
        const report = join(stage, '.reported-files');
        ctx.signal?.throwIfAborted();
        const res = await runYtDlpIn(ctx, [
            ...commonArgs(ctx), '--ignore-config', ...(playlist ? ['--yes-playlist'] : ['--no-playlist']),
            ...specificArgs, '--print-to-file', sidecarOnly ? SIDECAR_REPORT_TEMPLATE : 'after_move:filepath', report,
            '-P', stage, '--', url
        ]);
        const status = { saved_to_folder: folder, files: [] as string[], existing_files: [] as string[], output: lastLines(res.output) };
        if (!res.success) return outcome(res, status);
        try {
            const content = await fs.readFile(report, 'utf8').catch((err) => {
                if (err?.code === 'ENOENT') return '';
                throw err;
            });
            const paths = sidecarOnly ? parseSidecarReport(content) : content.split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean);
            if (paths.some((path) => typeof path !== 'string' || dirname(resolve(stage, path)) !== stage || basename(path) === '.reported-files')) {
                throw new Error('Unexpected download output.');
            }
            // Sidecar and clip callers give their own message for a successful process with no output.
            if (!paths.length && !sidecarOnly && !specificArgs.includes('--download-sections')) {
                return { ...status, ok: false as const, error: 'No file was saved.' };
            }
            return outcome(res, { ...status, ...await publishFiles(stage, folder, paths.map((path) => basename(path)), ctx.signal) });
        } catch (error) {
            if (ctx.signal?.aborted) throw error;
            const message = error instanceof Error ? error.message : '';
            const errorText = [destinationConflict, 'Unexpected download output.', 'No file was saved.'].includes(message) ? message : 'Could not save the download.';
            return { ...status, ok: false as const, error: errorText };
        }
    });
}

export async function withDownloadStage<T>(folder: string, run: (stage: string) => Promise<T>): Promise<T> {
    const stage = await fs.mkdtemp(join(resolve(folder), '.vidbutler-'));
    try { return await run(stage); }
    finally { await fs.rm(stage, { recursive: true, force: true }).catch(() => { }); }
}

/** Result of an ffmpeg-based operation (hardsub, re-encode). */
export function mediaOutcome(res: ConversionResult) {
    const file = res.file ? basename(res.file) : undefined;
    const inputNames = (paths: string[]) => [...new Set(paths.map((path) => basename(path)))].filter((name) => name !== file);
    return outcome(res, {
        message: res.message,
        ...(file ? { file, files: [file] } : {}),
        temporary_files: inputNames(res.tmpFiles),
        existing_files: inputNames(res.existingFiles ?? [])
    });
}

/** Resolve the subtitle track type for `lang`, since the model should not have to guess it. */
export async function resolveSubtitle(url: string, lang: string, ctx: ToolContext) {
    const listing = await listSubtitles(url, ctx.browser, ctx.proxy);
    if (listing.error) {
        throw new ValidationError(`Could not list subtitles: ${listing.message}`);
    }
    const match = findSubtitleTrack(listing.subtitles, lang);
    if (!match) {
        const available = listing.subtitles.map((s) => `${s.code} (${s.type})`).join(', ') || 'none';
        throw new ValidationError(
            `Subtitle language "${lang}" is not available for this video. Available: ${available}.`
        );
    }
    return match;
}

export function findSubtitleTrack(subtitles: SubtitleTrack[], lang: string) {
    let match = subtitles.find((s) => s.code === lang);
    if (!match) {
        match = subtitles.find((s) => s.code.toLowerCase() === lang.toLowerCase());
    }
    if (!match) {
        match = subtitles.find((s) => s.name && s.name.toLowerCase() === lang.toLowerCase());
    }
    if (!match) {
        const prefixMatches = subtitles.filter((s) => s.code.toLowerCase().startsWith(`${lang.toLowerCase()}-`));
        if (prefixMatches.length === 1) {
            match = prefixMatches[0];
        }
    }
    return match;
}
