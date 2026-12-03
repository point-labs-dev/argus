import type { CameraAspect } from "./config.js";

export type AspectFit = "crop" | "pad";

export interface AspectScaleFilterInput {
  width: number;
  height: number;
  aspect: CameraAspect;
  /** "crop" is live 4:3. "pad" keeps the whole frame. */
  fit: AspectFit;
}

export function boxMatchesCameraAspect(width: number, height: number, aspect: CameraAspect): boolean {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    return false;
  }
  if (aspect === "16:9") return width * 9 === height * 16;
  if (aspect === "4:3") return width * 3 === height * 4;
  return false;
}

/**
 * Shared ffmpeg `-vf` value for a camera frame inside a HomeKit box.
 * Live view calls this for every session. Recording calls it when a 4:3
 * frame does not already fill the box. A bare `scale=W:H` is not this helper.
 */
export function buildAspectScaleFilter(input: AspectScaleFilterInput): string {
  const { width, height, fit } = input;
  if (fit === "crop") {
    return `scale=${width}:${height}:force_original_aspect_ratio=increase:force_divisible_by=2,crop=${width}:${height},setsar=1`;
  }
  return `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`;
}

export interface LiveVideoFilterInput extends AspectScaleFilterInput {
  /** True for a MAIN source. Sub sessions leave this false. */
  holdForKeyframe?: boolean;
}

/**
 * Drop decoded frames until the first keyframe, then keep every frame.
 * `key` is 1 on that frame. `st` and `ld` remember it. Escaped commas keep
 * the expression in one filter.
 */
export const MAIN_KEYFRAME_GATE = "select=if(eq(key\\,1)\\,st(1\\,1)\\,ld(1))";

/**
 * Start the video clock at the first kept frame. On the source clock that
 * frame sits up to a GOP (4s on the NVR) into the session, and every RTP
 * timestamp then leads the sender report by that wait. With an audio track in
 * the input, `-r` also fills the wait with duplicates sent in one burst.
 */
export const MAIN_CLOCK_START = "setpts=PTS-STARTPTS";

export function buildLiveVideoFilter(input: LiveVideoFilterInput): string {
  const scale = buildAspectScaleFilter(input);
  if (!input.holdForKeyframe) return scale;
  return `${MAIN_KEYFRAME_GATE},${MAIN_CLOCK_START},${scale}`;
}

export interface PixelSize {
  width: number;
  height: number;
}

/**
 * Largest even width and height that fit inside the box and keep the source
 * aspect. scale_vt has no aspect option, so the caller computes the size.
 * 4512x2512 into 1280x720 is 1280x712. 3840x2160 into 1280x720 is 1280x720.
 */
export function fitEvenInside(source: PixelSize, box: PixelSize): PixelSize {
  const widthLimited = source.width * box.height >= source.height * box.width;
  if (widthLimited) {
    const width = box.width - (box.width % 2);
    const raw = Math.floor((source.height * width) / source.width);
    return { width, height: raw - (raw % 2) };
  }
  const height = box.height - (box.height % 2);
  const raw = Math.floor((source.width * height) / source.height);
  return { width: raw - (raw % 2), height };
}

export interface VideotoolboxDownloadFilterInput {
  source: PixelSize;
  width: number;
  height: number;
  holdForKeyframe?: boolean;
}

/** VideoToolbox frames down to yuv420p inside the HomeKit box. ffmpeg-homebridge 8.0 rejects hwaccel output format `videotoolbox`. */
export function buildVideotoolboxDownloadFilter(input: VideotoolboxDownloadFilterInput): string {
  const fitted = fitEvenInside(input.source, { width: input.width, height: input.height });
  const scale = `scale_vt=w=${fitted.width}:h=${fitted.height},hwdownload,format=nv12,pad=${input.width}:${input.height}:(ow-iw)/2:(oh-ih)/2,format=yuv420p`;
  if (!input.holdForKeyframe) return scale;
  return `${MAIN_KEYFRAME_GATE},${MAIN_CLOCK_START},${scale}`;
}
