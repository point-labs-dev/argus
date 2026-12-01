import { type ChildProcess, spawn } from "node:child_process";
import { createRequire } from "node:module";

import {
  type CameraRecordingConfiguration,
  type CameraRecordingDelegate,
  type CameraRecordingOptions,
  AudioRecordingCodecType,
  AudioRecordingSamplerate,
  H264Level,
  H264Profile,
  MediaContainerType,
  type RecordingPacket,
  VideoCodecType,
} from "hap-nodejs";

import type { CameraAspect } from "./config.js";
import { readFragmentedMp4 } from "./mp4.js";
import { emitSpan, emitTelemetry, monotonicMs } from "./telemetry.js";
import { emitTiming } from "./timing.js";
import { boxMatchesCameraAspect, buildAspectScaleFilter } from "./video-filter.js";

const require = createRequire(import.meta.url);

let recordingSerial = 0;

function nextRecId(): string {
  recordingSerial += 1;
  return `r${recordingSerial}`;
}

function stampMono(): number | undefined {
  try {
    return monotonicMs();
  } catch {
    return undefined;
  }
}

interface FragmentSpan {
  recId: string;
  mono: number;
  sawMedia: boolean;
}

const PROFILE_TO_X264: Record<number, string> = {
  [H264Profile.BASELINE]: "baseline",
  [H264Profile.MAIN]: "main",
  [H264Profile.HIGH]: "high",
};
const LEVEL_TO_X264: Record<number, string> = {
  [H264Level.LEVEL3_1]: "3.1",
  [H264Level.LEVEL3_2]: "3.2",
  [H264Level.LEVEL4_0]: "4.0",
};
const SAMPLERATE_TO_HZ: Record<number, number> = {
  [AudioRecordingSamplerate.KHZ_8]: 8000,
  [AudioRecordingSamplerate.KHZ_16]: 16000,
  [AudioRecordingSamplerate.KHZ_24]: 24000,
  [AudioRecordingSamplerate.KHZ_32]: 32000,
  [AudioRecordingSamplerate.KHZ_44_1]: 44100,
  [AudioRecordingSamplerate.KHZ_48]: 48000,
};

type HapCloseReasonEnum = Record<string, number | string>;

/** Names and values of hap-nodejs `HDSProtocolSpecificErrorReason`. Nothing else is logged. */
function hapCloseReasonTables(): { names: ReadonlySet<string>; byValue: ReadonlyMap<number, string> } {
  const hap = require("hap-nodejs") as { HDSProtocolSpecificErrorReason: HapCloseReasonEnum };
  const names = new Set<string>();
  const byValue = new Map<number, string>();
  for (const [key, value] of Object.entries(hap.HDSProtocolSpecificErrorReason)) {
    if (typeof value !== "number") continue;
    names.add(key);
    byValue.set(value, key);
  }
  return { names, byValue };
}

const HAP_CLOSE_REASONS = hapCloseReasonTables();

function sanitizeRecordingCloseReason(reason: unknown): string {
  if (reason === undefined) return "none";
  if (typeof reason === "number") {
    return HAP_CLOSE_REASONS.byValue.get(reason) ?? "other";
  }
  if (typeof reason === "string" && HAP_CLOSE_REASONS.names.has(reason)) {
    return reason;
  }
  return "other";
}

function requireAspect(aspect: unknown, label: string): CameraAspect {
  if (aspect !== "16:9" && aspect !== "4:3") {
    throw new Error(`${label} requires aspect "16:9" or "4:3"`);
  }
  return aspect;
}

/** Recording options Argus offers to HomeKit (resolutions cover the required set). */
export function buildRecordingOptions(): CameraRecordingOptions {
  return {
    prebufferLength: 4000,
    mediaContainerConfiguration: {
      type: MediaContainerType.FRAGMENTED_MP4,
      fragmentLength: 4000,
    },
    video: {
      type: VideoCodecType.H264,
      parameters: {
        profiles: [H264Profile.BASELINE, H264Profile.MAIN, H264Profile.HIGH],
        levels: [H264Level.LEVEL3_1, H264Level.LEVEL3_2, H264Level.LEVEL4_0],
      },
      resolutions: [
        [1920, 1080, 30],
        [1280, 720, 30],
        [640, 480, 30],
        [640, 360, 30],
        [320, 240, 15],
      ],
    },
    audio: {
      codecs: [
        {
          type: AudioRecordingCodecType.AAC_LC,
          audioChannels: 1,
          samplerate: [
            AudioRecordingSamplerate.KHZ_32,
            AudioRecordingSamplerate.KHZ_24,
            AudioRecordingSamplerate.KHZ_16,
          ],
        },
      ],
    },
  };
}

function recordingVideoFilter(width: number, height: number, aspect: CameraAspect): string {
  if (aspect === "16:9" || boxMatchesCameraAspect(width, height, aspect)) {
    return `scale=${width}:${height}`;
  }
  return buildAspectScaleFilter({ width, height, aspect, fit: "pad" });
}

/**
 * Pure builder for the FFmpeg fragmented-MP4 command HKSV records from. Unlike live
 * view, recording uses the full-res MAIN stream (transcoded H.264 + AAC-LC).
 * Each fragment starts on an IDR and lasts the negotiated fragment length.
 */
export function buildRecordingFfmpegArgs(
  mainUrl: string,
  config: CameraRecordingConfiguration,
  aspect: CameraAspect,
): string[] {
  const sourceAspect = requireAspect(aspect, "buildRecordingFfmpegArgs");
  const [width, height, fps] = config.videoCodec.resolution;
  const params = config.videoCodec.parameters;
  const profile = PROFILE_TO_X264[params.profile] ?? "high";
  const level = LEVEL_TO_X264[params.level] ?? "4.0";
  const fragmentSec = Math.max(config.mediaContainerConfiguration.fragmentLength / 1000, 1);
  const audioHz = SAMPLERATE_TO_HZ[config.audioCodec.samplerate] ?? 32000;

  return [
    "-hide_banner",
    "-loglevel", "error",
    "-fflags", "nobuffer",
    // 200ms analysis is the measured floor that still reliably catches the AAC
    // audio stream (LEARNINGS 2026-06-11); the mains are preloaded in go2rtc so
    // codec params are available immediately. The old 1s cap added up to ~800ms
    // to every recording start for nothing.
    "-probesize", "500000",
    "-analyzeduration", "200000",
    "-rtsp_transport", "tcp",
    "-i", mainUrl,

    // ONE output carrying BOTH streams (unlike live view's two separate SRTP outputs,
    // so no -an/-vn here). Video: transcode the main stream to the negotiated H.264
    // envelope. Every fragment is the negotiated length and begins on an IDR.
    "-c:v", "libx264",
    "-preset", "veryfast",
    "-x264-params", "sync-lookahead=0:sliced-threads=1",
    "-profile:v", profile,
    "-level", level,
    "-pix_fmt", "yuv420p",
    "-color_range", "tv",
    "-r", String(fps),
    "-vf", recordingVideoFilter(width, height, sourceAspect),
    "-b:v", `${params.bitRate}k`,
    "-maxrate", `${params.bitRate}k`,
    "-bufsize", `${2 * params.bitRate}k`,
    "-force_key_frames", `expr:gte(t,n_forced*${fragmentSec})`,

    // audio: AAC-LC (ffmpeg native — no libfdk needed) at the negotiated rate.
    "-c:a", "aac",
    "-ac", "1",
    "-ar", String(audioHz),
    "-b:a", `${config.audioCodec.bitrate}k`,

    // fragmented MP4 to stdout for the box parser.
    "-f", "mp4",
    "-movflags", "frag_keyframe+empty_moov+default_base_moof",
    "pipe:1",
  ];
}

export interface RecordingDelegateOptions {
  ffmpegPath?: string;
  verbose?: boolean;
  spawnFn?: typeof spawn;
  aspect: CameraAspect;
}

/**
 * HKSV recording delegate for one camera. When the Home Hub requests a recording
 * (on motion), spawns FFmpeg on the main stream and streams the parsed fMP4
 * fragments back as RecordingPackets. The Home Hub does the person/vehicle/animal
 * classification on the delivered clip.
 */
export class ArgusRecordingDelegate implements CameraRecordingDelegate {
  private configuration: CameraRecordingConfiguration | undefined;
  private active = false;
  private motionDetected = true;
  private readonly processes = new Map<number, ChildProcess>();
  private readonly fragmentMono = new Map<number, FragmentSpan>();
  private readonly spanRecId = new Map<number, string>();
  private readonly lastPacketMono = new Map<number, number>();
  private readonly ffmpegPath: string;
  private readonly verbose: boolean;
  private readonly spawnFn: typeof spawn;
  private readonly aspect: CameraAspect;

  public constructor(
    private readonly cameraName: string,
    private readonly mainUrl: string,
    options: RecordingDelegateOptions,
  ) {
    this.aspect = requireAspect(options?.aspect, "ArgusRecordingDelegate");
    this.ffmpegPath = options.ffmpegPath ?? "ffmpeg";
    this.verbose = options.verbose ?? true;
    this.spawnFn = options.spawnFn ?? spawn;
  }

  public updateRecordingActive(active: boolean): void {
    if (this.active === active) return;
    this.active = active;
    emitTelemetry(this.cameraName, "hksv_recording_active", { active });
  }

  public updateRecordingConfiguration(configuration: CameraRecordingConfiguration | undefined): void {
    this.configuration = configuration;
  }

  /** Mirrors the camera's HomeKit MotionDetected; hap-nodejs does not pass it to the recording delegate. */
  public updateMotionDetected(detected: boolean): void {
    this.motionDetected = detected;
  }

  public async *handleRecordingStreamRequest(streamId: number, signal?: AbortSignal): AsyncGenerator<RecordingPacket> {
    const config = this.configuration;
    if (!config) {
      return;
    }

    emitTelemetry(this.cameraName, "hksv_recording_start", {
      streamId,
      resolution: config.videoCodec.resolution,
    });
    emitTiming({ stage: "recording_start", camera: this.cameraName, streamId });

    const args = buildRecordingFfmpegArgs(this.mainUrl, config, this.aspect);
    if (this.verbose) {
      process.stderr.write(`[argus ${this.cameraName}] HKSV recording ${config.videoCodec.resolution.join("x")} -> ffmpeg ${args.join(" ")}\n`);
    }
    const ffmpeg = this.spawnFn(this.ffmpegPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    emitTiming({ stage: "recording_ffmpeg_spawn", camera: this.cameraName, streamId });
    this.processes.set(streamId, ffmpeg);
    const recId = nextRecId();
    this.spanRecId.set(streamId, recId);
    const startedMono = stampMono();
    if (startedMono !== undefined) {
      this.fragmentMono.set(streamId, { recId, mono: startedMono, sawMedia: false });
    }
    ffmpeg.stderr?.on("data", (chunk: Buffer) => {
      if (this.verbose) process.stderr.write(`[argus ${this.cameraName}] hksv-ffmpeg: ${chunk.toString().trimEnd()}\n`);
    });

    // Deliver each segment the moment it completes. Holding one back to flag
    // the final one isLast delayed EVERY packet by a full 4s fragment (init at
    // ~+4s, first video at ~+8s, scripts/verify-hksv-delivery.mjs). Instead
    // isLast rides on the first fragment that completes after motion clears or
    // the hub closes. hap-nodejs only sends endOfStream on a packet with bytes,
    // so an empty trailing packet would not end the clip.
    let mediaFragments = 0;
    try {
      for await (const segment of readFragmentedMp4(ffmpeg.stdout!)) {
        if (signal?.aborted) {
          yield { data: segment.data, isLast: true };
          return;
        }
        if (!segment.isInit) {
          mediaFragments += 1;
          if (mediaFragments === 1) {
            emitTelemetry(this.cameraName, "hksv_first_fragment", { streamId });
            emitTiming({ stage: "recording_first_fragment", camera: this.cameraName, streamId });
          }
          const state = this.fragmentMono.get(streamId);
          const mono = stampMono();
          if (state && mono !== undefined) {
            const durationMs = mono - state.mono;
            const metadata: Record<string, number | string> = {
              durationMs,
              size: segment.data.length,
            };
            if (!state.sawMedia) metadata.initial = 1;
            state.mono = mono;
            state.sawMedia = true;
            emitSpan(this.cameraName, "hksv_span_fragment", { streamId, recId: state.recId }, metadata, mono);
          }
        }
        const isLast = !segment.isInit && !this.motionDetected;
        const sentMono = stampMono();
        if (sentMono !== undefined) this.lastPacketMono.set(streamId, sentMono);
        yield { data: segment.data, isLast };
        if (isLast) return;
      }
    } finally {
      emitTelemetry(this.cameraName, "hksv_recording_stop", { streamId });
      ffmpeg.kill("SIGKILL");
      const span = this.fragmentMono.get(streamId);
      if (span) this.spanRecId.set(streamId, span.recId);
      this.processes.delete(streamId);
      this.fragmentMono.delete(streamId);
    }
  }

  /** hap-nodejs calls this when the hub ACKs endOfStream; that ACK is the normal close and frees HAP's recording slot. */
  public acknowledgeStream(streamId: number): void {
    const lastPacket = this.lastPacketMono.get(streamId);
    const mono = stampMono();
    emitTelemetry(this.cameraName, "hksv_recording_ack", {
      streamId,
      ...(lastPacket !== undefined && mono !== undefined ? { sinceLastPacketMs: mono - lastPacket } : {}),
    });
    this.closeRecordingStream(streamId, "NORMAL");
  }

  public closeRecordingStream(streamId: number, reason: unknown): void {
    try {
      this.processes.get(streamId)?.kill("SIGKILL");
      this.processes.delete(streamId);
    } finally {
      emitTelemetry(this.cameraName, "hksv_recording_close", {
        streamId,
        reason: sanitizeRecordingCloseReason(reason),
      });
      const recId = this.fragmentMono.get(streamId)?.recId ?? this.spanRecId.get(streamId);
      if (recId !== undefined) emitSpan(this.cameraName, "hksv_span_close", { streamId, recId });
      else emitSpan(this.cameraName, "hksv_span_close", { streamId });
      this.fragmentMono.delete(streamId);
      this.spanRecId.delete(streamId);
      this.lastPacketMono.delete(streamId);
    }
  }
}
