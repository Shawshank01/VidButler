// Persistent user settings in one JSON file. Electron-free so it can be unit tested.
import { promises as fs } from 'fs';

type Settings = Record<string, unknown>;

interface SettingsStoreOptions {
    filePath: string;
    firstRunDefaults?: Settings;
    log?: (message: string) => void;
}

export class SettingsStore {
    declare filePath: string;
    declare firstRunDefaults: Settings;
    declare log: NonNullable<SettingsStoreOptions['log']>;
    declare queue: Promise<unknown>;
    constructor({ filePath, firstRunDefaults = {}, log = () => { } }: SettingsStoreOptions) {
        this.filePath = filePath;
        this.firstRunDefaults = firstRunDefaults;
        this.log = log;
        this.queue = Promise.resolve();
    }

    /**
     * A missing file means first run. An unreadable one is treated as empty.
     */
    async read(): Promise<Settings> {
        let text;
        try {
            text = await fs.readFile(this.filePath, 'utf-8');
        } catch (err) {
            if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return { ...this.firstRunDefaults };
            this.log(`Could not read settings: ${err instanceof Error ? err.message : String(err)}`);
            return {};
        }
        try {
            const parsed: unknown = JSON.parse(text);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Settings;
        } catch {
            // fall through
        }
        this.log('The settings file is not valid JSON; ignoring it.');
        return {};
    }

    /**
     * Merge `updates` into the saved settings and return the result. Calls are applied one after
     * another, so concurrent updates cannot overwrite each other. Rejects if the file cannot be written.
     */
    merge(updates: object) {
        const run = this.queue.then(async () => {
            const merged = { ...(await this.read()), ...updates };
            await this.#write(merged);
            return merged;
        });
        this.queue = run.catch(() => { });
        return run;
    }

    /** Write via a temporary file so a crash cannot leave a half-written settings file. */
    async #write(settings: Settings) {
        const tempPath = `${this.filePath}.${process.pid}.tmp`;
        try {
            await fs.writeFile(tempPath, JSON.stringify(settings, null, 2), 'utf-8');
            await fs.rename(tempPath, this.filePath);
        } catch (err) {
            await fs.unlink(tempPath).catch(() => { });
            throw err;
        }
    }
}
