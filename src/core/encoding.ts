const H264_BITRATE_BY_HEIGHT = [
    [480, 2500], [720, 5000], [1080, 8000], [1440, 16000], [2160, 24000], [4320, 40000]
];
const UNCAPPED_H264_BITRATE = 12000;
const MIN_CLIP_VIDEO_KBPS = 500;
const EFFICIENT_VIDEO_CODECS = /^(?:av0?1|vp0?9|hevc|hev1|hvc1)(?:$|[.\s_-])/i;

export interface ClipStreamInfo {
    width?: number;
    height?: number;
    vbr?: number;
    vcodec?: string;
}

export function h264BitrateKbps(height?: number) {
    const tier = height !== undefined && Number.isFinite(height) && height > 0
        ? Math.min(height, H264_BITRATE_BY_HEIGHT.at(-1)![0])
        : undefined;
    return H264_BITRATE_BY_HEIGHT.find(([ceiling]) => tier !== undefined && tier <= ceiling)?.[1] ?? UNCAPPED_H264_BITRATE;
}

export function videoBitrate(codec: string, height?: number) {
    const h264Kbps = h264BitrateKbps(height);
    // Use the same 5:3 ratio as the original hardsub targets.
    return `${codec === 'hevc' ? h264Kbps * 3 / 5 : h264Kbps}k`;
}

/** Pick an H.264 target bitrate for an MP4 clip using the probed stream when available. */
export function clipVideoBitrate({ requestedHeight, probed }: {
    requestedHeight?: number;
    probed?: ClipStreamInfo | null;
} = {}) {
    const width = probed?.width;
    const height = probed?.height;
    const probedHeight = width && Number.isFinite(width) && width > 0 && height && Number.isFinite(height) && height > 0
        ? Math.min(width, height)
        : (height && Number.isFinite(height) && height > 0 ? height : undefined);
    const tierKbps = h264BitrateKbps(probedHeight ?? requestedHeight);
    const vbr = probed?.vbr;
    if (vbr !== undefined && Number.isFinite(vbr) && vbr > 0) {
        // Leave headroom above the source bitrate (extra when re-encoding AV1/VP9/HEVC to H.264).
        const factor = probed?.vcodec && EFFICIENT_VIDEO_CODECS.test(probed.vcodec) ? 1.5 : 1.25;
        return `${Math.min(tierKbps, Math.max(MIN_CLIP_VIDEO_KBPS, Math.round(vbr * factor)))}k`;
    }
    return `${tierKbps}k`;
}

export function aacEncoderArgs(encoder: string, stream = '') {
    const args = [`-c:a${stream}`, encoder];
    if (encoder === 'aac_at') args.push('-aac_at_mode', 'cvbr');
    args.push(`-b:a${stream}`, '128k');
    return args;
}

const H264_VIDEOTOOLBOX_ERRORS = [
    /\bUnknown encoder ['"]?h264_videotoolbox\b/i,
    /\[h264_videotoolbox @ [^\]\n]+\] (?:Cannot|Could not|Error|Failed)\b/i,
    /\[vost#[^\]\n]+\/h264_videotoolbox @ [^\]\n]+\] (?:Error while opening|Could not open) encoder/i
];

export function isH264VideoToolboxError(output: string) {
    return H264_VIDEOTOOLBOX_ERRORS.some((pattern) => pattern.test(output));
}
