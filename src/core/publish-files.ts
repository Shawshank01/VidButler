import { createHash } from 'crypto';
import { constants, createReadStream, promises as fs } from 'fs';
import { basename, join } from 'path';
import type { Stats } from 'fs';

export const destinationConflict = 'Destination already exists with different contents or is inaccessible.';

export function isSameFile(left: Stats, right: Stats) {
    return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeMs === right.mtimeMs;
}

async function digest(path: string, signal?: AbortSignal) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
    return hash.digest('hex');
}

async function matchesExistingFile(source: string, staged: Stats, target: string, before: Stats, signal?: AbortSignal) {
    return before.isFile() && before.size === staged.size &&
        await digest(source, signal) === await digest(target, signal) &&
        isSameFile(before, await fs.lstat(target));
}

/** Publish a batch without overwriting existing files. Reuse an existing file only if its bytes match. */
export function publishFiles(stage: string, folder: string, names: string[], signal?: AbortSignal) {
    return publishBatch(stage, folder, names, signal);
}

/** Publish the finished MP4 first. Leave occupied intermediate paths in place. */
export function publishHardsubFiles(stage: string, folder: string, finished: string, intermediates: string[], signal?: AbortSignal) {
    return publishBatch(stage, folder, [finished, ...intermediates], signal, finished);
}

async function publishBatch(stage: string, folder: string, names: string[], signal?: AbortSignal, strictOutput?: string) {
    const files = [...new Set(names)];
    const existing: string[] = [];
    const created = new Map<string, Stats>();
    try {
        for (const name of files) {
            signal?.throwIfAborted();
            if (name !== basename(name) || !name || name === '.' || name === '..') throw new Error('Invalid output file.');
            const source = join(stage, name);
            const target = join(folder, name);
            const staged = await fs.lstat(source);
            if (!staged.isFile() || staged.size === 0) throw new Error('No file was saved.');

            try {
                try {
                    await fs.link(source, target);
                } catch (error) {
                    if (!hasCode(error, 'EPERM', 'EXDEV', 'ENOTSUP', 'EOPNOTSUPP')) throw error;
                    await fs.copyFile(source, target, constants.COPYFILE_EXCL);
                }
                created.set(target, await fs.lstat(target));
            } catch (error) {
                if (!hasCode(error, 'EEXIST')) throw error;
                if (strictOutput === undefined || name === strictOutput) {
                    const before = await fs.lstat(target);
                    if (!await matchesExistingFile(source, staged, target, before, signal)) {
                        throw new Error(destinationConflict, { cause: error });
                    }
                }
                existing.push(name);
            }
        }
        signal?.throwIfAborted();
    } catch (error) {
        for (const [path, stats] of created) {
            const current = await fs.lstat(path).catch(() => undefined);
            if (current && isSameFile(current, stats)) await fs.unlink(path).catch(() => { });
        }
        throw error;
    }
    return { files, existing_files: existing };
}

function hasCode(error: unknown, ...codes: string[]) {
    return error instanceof Error && 'code' in error && typeof error.code === 'string' && codes.includes(error.code);
}
