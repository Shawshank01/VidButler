import { promises as fs } from 'fs';
import { basename, extname, join } from 'path';
import { inspectStagedDestination } from '../../core/publish-files.ts';
import type { HardsubInputs } from '../../core/tools.ts';
import { MESSAGES } from '../messages.ts';

async function isAvailable(path: string) {
    try {
        await fs.lstat(path);
        return false;
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return true;
        throw error;
    }
}

/** Give fresh inputs their own names if the destination has different files under the original names. */
export async function prepareHardsubInputs(inputs: HardsubInputs, stage: string, folder: string, lang: string, signal?: AbortSignal) {
    async function reserveName(path: string, suffix: string) {
        const name = basename(path);
        if (await inspectStagedDestination(path, join(folder, name), signal) !== 'different') return path;

        const stem = name.slice(0, name.length - suffix.length);
        for (let number = 2; ; number++) {
            signal?.throwIfAborted();
            const ending = ` (${number})${suffix}`;
            const prefix = Buffer.byteLength(stem + ending) <= 255 ? stem : 'VidButler';
            const alternate = prefix + ending;
            const target = join(stage, alternate);
            if (await isAvailable(target) && await inspectStagedDestination(path, join(folder, alternate), signal) !== 'different') {
                await fs.rename(path, target);
                return target;
            }
        }
    }

    try {
        const captionSuffix = `.${lang}.vtt`;
        const videoPath = await reserveName(inputs.videoPath, extname(inputs.videoPath));
        const subtitlePath = await reserveName(inputs.subtitlePath, inputs.subtitlePath.endsWith(captionSuffix) ? captionSuffix : '.vtt');
        const thumbnailPath = inputs.thumbnailPath && await reserveName(inputs.thumbnailPath, extname(inputs.thumbnailPath));
        return { videoPath, subtitlePath, thumbnailPath };
    } catch (error) {
        signal?.throwIfAborted();
        throw new Error(MESSAGES.hardsubInputCheckFailed, { cause: error });
    }
}
