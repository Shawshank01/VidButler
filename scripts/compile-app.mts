import { execFile } from 'node:child_process';
import { copyFile, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import ts from 'typescript';

const root = new URL('../', import.meta.url);
const execFileAsync = promisify(execFile);
let compilation: Promise<void> | undefined;

export async function compileApp(output = fileURLToPath(new URL('out/', root))) {
    await rm(output, { recursive: true, force: true });
    try {
        const tsc = fileURLToPath(import.meta.resolve('typescript/bin/tsc'));
        await execFileAsync(process.execPath, [tsc, '--project', 'tsconfig.build.json', '--outDir', output], { cwd: root });
    } catch (error) {
        if (error instanceof Error && 'stdout' in error && typeof error.stdout === 'string') {
            console.error(error.stdout.trimEnd());
        }
        throw error;
    }
    const staticFiles = ['index.html', 'styles.css'];
    await Promise.all(staticFiles.map((file) => copyFile(
        new URL(`src/${file}`, root),
        join(output, file)
    )));

    // Keep these checked CommonJS files usable as classic browser scripts, too.
    // Preserve mode erases their type-only exports without adding an exports prologue.
    await Promise.all(['log-classification.cts', 'i18n/catalog.cts'].map(async (fileName) => {
        const source = await readFile(new URL(`src/${fileName}`, root), 'utf8');
        const { outputText } = ts.transpileModule(source, {
            fileName,
            compilerOptions: { module: ts.ModuleKind.Preserve, target: ts.ScriptTarget.ES2023 }
        });
        await writeFile(join(output, fileName.replace(/\.cts$/, '.cjs')), outputText);
    }));
}

export default function beforePack() {
    compilation ??= compileApp();
    return compilation;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    await compileApp();
}
