import { promises as fs } from 'fs';
import { join } from 'path';
import { listSubtitles } from '../../core/tools.ts';
import { getScratchDirectory } from '../../core/local-data.ts';
import { parseWebVtt } from '../../core/webvtt.ts';
import { MAX_TRANSCRIPT_FILE_BYTES, MAX_TRANSCRIPT_INPUT_CHARS, MAX_TRANSCRIPT_PAGE_CHARS, MAX_TRANSCRIPT_PAGE_READS, MIN_TRANSCRIPT_INPUT_CHARS } from '../limits.ts';
import { ProviderError } from '../errors.ts';
import { MESSAGES } from '../messages.ts';
import { prepareTranscript } from '../transcript-summary.ts';
import { validateEnum, validateIntRange, validateLang, validateUrl } from '../validate.ts';
import { commonArgs, defineTool, findSubtitleTrack, lastLines, runYtDlpIn, urlProperty } from './common.ts';
import type { ToolContext, ToolFailure, TranscriptCache, TranscriptCue, TranscriptPage } from './common.ts';
import { TOOL_NAMES } from './names.ts';

const MODES = ['summary', 'page'];

function transcriptPages(cues: TranscriptCue[], maxChars: number, first = { cue: 0, offset: 0 }) {
    const pages: TranscriptPage[] = [];
    let lines: string[] = [];
    let length = 0;
    let from = '';
    let through = '';
    let endSeconds = -Infinity;
    let position = first;
    const flush = () => {
        pages.push({ from, through, text: lines.join('\n'), ...position });
        lines = [];
        length = 0;
    };
    for (let index = first.cue; index < cues.length; index += 1) {
        const cue = cues[index];
        const prefix = `[${cue.start}–${cue.end}] `;
        let offset = index === first.cue ? first.offset : 0;
        while (offset < cue.text.length) {
            let end = Math.min(offset + maxChars - prefix.length, cue.text.length);
            // Keep a Unicode surrogate pair together when a single cue spans two pages.
            if (/[\uDC00-\uDFFF]/u.test(cue.text.charAt(end))) end -= 1;
            const line = prefix + cue.text.slice(offset, end);
            if (lines.length && length + 1 + line.length > maxChars) flush();
            if (!lines.length) {
                from = cue.start;
                position = { cue: index, offset };
                endSeconds = -Infinity;
            }
            if (cue.endSeconds > endSeconds) {
                through = cue.end;
                endSeconds = cue.endSeconds;
            }
            length += line.length + (lines.length ? 1 : 0);
            lines.push(line);
            offset = end;
        }
    }
    if (lines.length) flush();
    return pages;
}

function cancelled(): ToolFailure {
    return { ok: false, cancelled: true, error: MESSAGES.cancelledByUser };
}

async function fetchTranscript(url: string, lang: string | undefined, ctx: ToolContext): Promise<ToolFailure | (TranscriptCache & { ok: true })> {
    const listing = await listSubtitles(url, ctx.browser, ctx.proxy, { forTranscript: true, signal: ctx.signal });
    if (ctx.signal?.aborted) return cancelled();
    if (listing.error) {
        return { ok: false, error: MESSAGES.transcriptListingFailed, output: lastLines(listing.message) };
    }
    if (!listing.subtitles.length) return { ok: false, error: MESSAGES.noTranscriptCaptions };

    const manual = listing.subtitles.filter((track) => track.type === 'manual');
    const automatic = listing.subtitles.filter((track) => track.type === 'auto-original');
    const track = lang
        ? findSubtitleTrack(manual, lang) || findSubtitleTrack(automatic, lang)
        : (listing.originalLanguage && findSubtitleTrack(manual, listing.originalLanguage)) || manual[0] || automatic[0];
    if (!track) {
        return { ok: false, error: MESSAGES.noTranscriptLanguage(lang, listing.subtitles.map(({ code }) => code).join(', ')) };
    }
    const code = validateLang(track.code);
    const auto = track.type === 'auto-original';
    const folder = await fs.mkdtemp(join(getScratchDirectory(), 'vidbutler-transcript-'));
    try {
        if (ctx.signal?.aborted) return cancelled();
        const res = await runYtDlpIn(ctx, [
            ...commonArgs(ctx), '--ignore-config', '--no-playlist', '--playlist-items', '1',
            '--skip-download', auto ? '--write-auto-subs' : '--write-subs',
            '--sub-langs', `^${code}$`, '--sub-format', 'vtt/best', '--convert-subs', 'vtt',
            '-P', folder, '-o', 'caption.%(ext)s', url
        ]);
        if (!res.success) return { ok: false, cancelled: res.cancelled, error: res.error, output: lastLines(res.output) };
        if (ctx.signal?.aborted) return cancelled();

        const file = join(folder, `caption.${code}.vtt`);
        const stat = await fs.lstat(file);
        if (!stat.isFile()) return { ok: false, error: MESSAGES.transcriptMissing };
        if (stat.size > MAX_TRANSCRIPT_FILE_BYTES) return { ok: false, error: MESSAGES.transcriptTooLarge };
        const contents = await fs.readFile(file, { encoding: 'utf8', signal: ctx.signal });
        const pageChars = Math.min(MAX_TRANSCRIPT_PAGE_CHARS, ctx.transcriptInputChars ?? MAX_TRANSCRIPT_PAGE_CHARS);
        const cues = [...parseWebVtt(contents, { rolling: auto })];
        const pages = transcriptPages(cues, pageChars);
        if (!pages.length) return { ok: false, error: MESSAGES.transcriptEmpty };
        return { ok: true, url, lang, track, pages, cues };
    } catch (error) {
        if (ctx.signal?.aborted) return cancelled();
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
            return { ok: false, error: MESSAGES.transcriptMissing };
        }
        throw error;
    } finally {
        await fs.rm(folder, { recursive: true, force: true, maxRetries: 2 });
    }
}

export const videoTranscriptTool = defineTool({
    name: TOOL_NAMES.getVideoTranscript,
    description: MESSAGES.transcriptDescription,
    properties: {
        url: urlProperty,
        lang: { type: 'string', description: MESSAGES.transcriptLanguageDescription },
        mode: { type: 'string', enum: MODES, description: MESSAGES.transcriptModeDescription },
        page: { type: 'integer', description: MESSAGES.transcriptPageDescription }
    },
    required: ['url'],
    describe: (a, t) => t('toolTranscript', { url: a.url }),
    async run(args, ctx) {
        const url = validateUrl(args.url);
        const lang = args.lang == null ? undefined : validateLang(args.lang);
        const mode = validateEnum(args.mode, MODES, 'mode', 'summary');
        const page = validateIntRange(args.page, 1, Number.MAX_SAFE_INTEGER, 'page') ?? 1;
        if (ctx.signal?.aborted) return cancelled();
        const pagesRead = ctx.transcriptPagesRead ?? 0;
        if (mode === 'page' && pagesRead >= MAX_TRANSCRIPT_PAGE_READS) {
            return { ok: false, error: MESSAGES.transcriptPageLimit };
        }

        if (ctx.discoverTranscriptInputChars) {
            const detected = await ctx.discoverTranscriptInputChars();
            delete ctx.discoverTranscriptInputChars;
            if (detected !== undefined) ctx.transcriptInputChars = detected;
        }

        if (ctx.transcript?.url !== url || (ctx.transcript.lang !== lang && ctx.transcript.track.code !== lang)) {
            const result = await fetchTranscript(url, lang, ctx);
            if (!result.ok) return result;
            ctx.transcript = result;
        }
        const { track, pages, summary, cues } = ctx.transcript;
        if (page > pages.length) return { ok: false, error: MESSAGES.transcriptPageUnavailable(pages.length) };
        const lastPage = mode === 'summary' ? pages.length : page;
        let content;
        if (mode === 'summary') {
            if (summary?.page === page) {
                content = summary.content;
            } else {
                const first = pages[page - 1];
                let sections = pages.slice(page - 1);
                let budget = ctx.transcriptInputChars ?? MAX_TRANSCRIPT_INPUT_CHARS;
                for (;;) {
                    try {
                        content = await prepareTranscript(sections, { ...ctx, transcriptInputChars: budget });
                        break;
                    } catch (error) {
                        if (!(error instanceof ProviderError) || error.kind !== 'context_length' || budget <= MIN_TRANSCRIPT_INPUT_CHARS ||
                            ctx.signal?.aborted) throw error;
                        budget = Math.max(MIN_TRANSCRIPT_INPUT_CHARS, Math.floor(budget / 2));
                        ctx.onProgress?.(MESSAGES.transcriptRetryProgress);
                        sections = transcriptPages(cues, Math.min(MAX_TRANSCRIPT_PAGE_CHARS, budget), first);
                    }
                }
                ctx.transcript.summary = { page, content };
            }
        } else {
            content = { transcript: pages[page - 1].text };
            ctx.transcriptPagesRead = pagesRead + 1;
        }
        return {
            ok: true,
            language: track.code,
            is_auto_generated: track.type === 'auto-original',
            page,
            last_page: lastPage,
            total_pages: pages.length,
            next_page: lastPage < pages.length ? lastPage + 1 : null,
            from: pages[page - 1].from,
            through: pages[lastPage - 1].through,
            ...content
        };
    }
});
