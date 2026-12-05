// The per-request context (download folder, cookie browser, proxy) comes from the user's UI settings,
// never from the model. This is the single place that defines what a valid context is.
import type { AiContext } from './types.js';
import { promises as fs } from 'fs';
import { isAbsolute } from 'path';
import { ValidationError } from './validate.ts';
import { AiSettingsError, ALLOWED_BROWSERS, PROXY_PATTERN } from './provider-settings.ts';
import { MESSAGES } from './messages.ts';

export class AiContextError extends AiSettingsError {
    declare field: 'folder' | 'browser' | 'proxy';

    constructor(field: AiContextError['field'], message: string) {
        super(message);
        this.field = field;
    }
}

/** True if `path` is an existing directory. */
export async function isDirectory(path: string) {
    try {
        return (await fs.stat(path)).isDirectory();
    } catch {
        return false;
    }
}

/**
 * Validate the context sent by the renderer before a request starts.
 * An empty download folder is allowed (the assistant can still answer questions); tools that write
 * files then refuse via `requireFolder`.
 */
export async function validateContext(context: AiContext = {}, isDir = isDirectory) {
    const downloadFolder = typeof context.downloadFolder === 'string' ? context.downloadFolder.trim() : '';
    if (downloadFolder && (!isAbsolute(downloadFolder) || !(await isDir(downloadFolder)))) {
        throw new AiContextError('folder', 'The selected download folder does not exist. Choose a folder again.');
    }
    const browser = context.browser || '';
    if (!ALLOWED_BROWSERS.includes(browser)) throw new AiContextError('browser', 'Unsupported cookie browser.');
    const proxy = context.proxy || '';
    if (proxy && !PROXY_PATTERN.test(proxy)) throw new AiContextError('proxy', 'The proxy address is not valid.');
    return { downloadFolder, browser, proxy };
}

/** The download folder of a validated context, or a ValidationError the model can read. */
export function requireFolder(ctx: AiContext) {
    if (!ctx.downloadFolder || typeof ctx.downloadFolder !== 'string') {
        throw new ValidationError(MESSAGES.noDownloadFolderForTool);
    }
    return ctx.downloadFolder;
}
