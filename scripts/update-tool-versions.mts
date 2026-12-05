import { readFile, writeFile } from 'node:fs/promises';
import { checkDav1dUpdate } from './dav1d-release.mts';

interface ToolVersions {
    'yt-dlp': string;
    ffmpeg: string;
    deno: string;
    dav1d: Parameters<typeof checkDav1dUpdate>[0];
}

async function get<T>(url: string): Promise<T> {
    const headers: Record<string, string> = { 'User-Agent': 'vidbutler-tool-check' };
    if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    const response = await fetch(url, { headers });
    if (!response.ok) throw new Error(`${response.status} ${url}`);
    return response.json();
}

const manifest = new URL('../tools-versions.json', import.meta.url);
const versions: ToolVersions = JSON.parse(await readFile(manifest, 'utf8'));
const yt = await get<{ tag_name: string }>('https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest');
const ffmpegTags = await get<{ name: string }[]>('https://api.github.com/repos/FFmpeg/FFmpeg/tags?per_page=100');
const latestFfmpegTag = ffmpegTags
    .map((tag) => tag.name)
    .filter((name) => /^n\d+\.\d+(\.\d+)?$/.test(name))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
const deno = await get<{ tag_name: string }>('https://api.github.com/repos/denoland/deno/releases/latest');

versions['yt-dlp'] = yt.tag_name;
if (latestFfmpegTag) versions.ffmpeg = latestFfmpegTag.replace(/^n/, '');
versions.deno = deno.tag_name.replace(/^v/, '');
versions.dav1d = await checkDav1dUpdate(versions.dav1d);
await writeFile(manifest, `${JSON.stringify(versions, null, 2)}\n`);
