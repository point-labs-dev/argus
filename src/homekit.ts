import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";

import {
  SessionStateMachine,
  type PreparedData,
  type StreamingData,
} from "./homekit/session-state-machine.js";
import {
  SessionPolicyEngine,
  type PolicyEngineConfig,
  type SessionPlan,
} from "./homekit/session-policy.js";
import { ObservableRtcpSocket } from "./homekit/observable-rtcp.js";

/**
 * Get the primary LAN IPv4 address for HAP advertising and RTP source binding.
 * Prefers ARGUS_HAP_BIND env var, else first non-internal IPv4 (typically en0 on Mac).
 * Scrypted/homebridge pattern: HAP advertise + ffmpeg localaddr + RTCP bind must match
 * to prevent iOS "Drop RTP from unknown source" on dual-NIC systems.
 * 
 * CRITICAL: Returns IP ADDRESS (e.g. "10.0.0.46"), NEVER interface name (e.g. "en0").
 * Interface names cause DNS getaddrinfo ENOTFOUND errors when passed to socket.bind().
 */
export function getHapBindAddress(): string | undefined {
  if (process.env.ARGUS_HAP_BIND) {
    const envValue = process.env.ARGUS_HAP_BIND;
    // If env var looks like an interface name (not dotted-decimal IP), resolve it
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(envValue)) {
      const ifaces = networkInterfaces();
      const ifaceAddrs = ifaces[envValue];
      if (ifaceAddrs) {
        for (const addr of ifaceAddrs) {
          if (addr.family === "IPv4" && !addr.internal) {
            return addr.address;
          }
        }
      }
      // If interface name not found or no IPv4, log warning and fall through
      console.warn(`[argus] ARGUS_HAP_BIND="${envValue}" is not a valid IP and interface not found; using auto-detect`);
    } else {
      return envValue;
    }
  }
  
  const ifaces = networkInterfaces();
  for (const addresses of Object.values(ifaces)) {
    for (const addr of addresses ?? []) {
      if (addr.family === "IPv4" && !addr.internal) {
        return addr.address;
      }
    }
  }
  return undefined;
}

import {
  Accessory,
  AudioCodecTypes,
  AudioStreamingCodecType,
  AudioStreamingSamplerate,
  CameraController,
  type CameraControllerOptions,
  type CameraStreamingDelegate,
  Categories,
  Characteristic,
  H264Level,
  H264Profile,
  type PrepareStreamCallback,
  type PrepareStreamRequest,
  type PrepareStreamResponse,
  Service,
  type SnapshotRequest,
  type SnapshotRequestCallback,
  SRTPCryptoSuites,
  type StreamingRequest,
  type StreamRequestCallback,
  StreamRequestTypes,
  uuid,
} from "hap-nodejs";

import type { CameraAspect, CameraConfig } from "./config.js";
import { prepareAnswer } from "./homekit/prepare-answer.js";
import { ArgusRecordingDelegate, buildRecordingOptions } from "./recording.js";
import { buildLiveVideoFilter } from "./video-filter.js";
import type { SnapshotCache, SnapshotProfile } from "./snapshot-cache.js";
import { emitSpan, emitTelemetry } from "./telemetry.js";
import { emitTiming } from "./timing.js";
import type { MotionEdge } from "./motion.js";

// HomeKit negotiates ONE H.264 profile/level during stream setup and rejects video
// encoded outside it (the device receives SRTP but can't decode → forever-spinner).
// Map its choice to the matching libx264 strings.
const H264_PROFILE_TO_X264: Record<number, string> = {
  [H264Profile.BASELINE]: "baseline",
  [H264Profile.MAIN]: "main",
  [H264Profile.HIGH]: "high",
};
const H264_LEVEL_TO_X264: Record<number, string> = {
  [H264Level.LEVEL3_1]: "3.1",
  [H264Level.LEVEL3_2]: "3.2",
  [H264Level.LEVEL4_0]: "4.0",
};

// Argus serves HomeKit live view from go2rtc's local RTSP restream. We pull the
// H.264 sub stream (light, always H.264 on Reolink — no H.265 transcode) and let
// FFmpeg transcode to the resolution/bitrate HomeKit negotiates. Audio: AAC-ELD when
// negotiated (requires libfdk_aac — use ffmpeg-homebridge via ARGUS_FFMPEG), else Opus.

export interface SrtpParameters {
  /** base64 of the 16-byte key + 14-byte salt that FFmpeg encrypts the outbound stream with. */
  videoParams: string;
  audioParams: string;
}

export function redactFfmpegArgsForLog(args: readonly string[]): string {
  const redacted: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "-srtp_out_params") {
      redacted.push(arg, "<REDACTED>");
      index += 1;
      continue;
    }
    redacted.push(arg);
  }
  return redacted.join(" ");
}

export interface LiveFfmpegInput {
  /**
   * go2rtc local restream, e.g. rtsp://127.0.0.1:8554/backyard-left-sub.
   * Full-screen transcode sessions (ask >640 wide) get the camera's MAIN
   * restream instead — the sub has no pixels above 640 (see planLiveSession).
   */
  inputUrl: string;
  targetAddress: string;
  /**
   * Local IP address for ffmpeg SRTP egress (localaddr=). On dual-NIC systems,
   * must match HAP advertised address so iOS doesn't drop RTP from unknown source.
   * Scrypted/homebridge pattern: HAP bind + ffmpeg localaddr + RTCP bind = same IP.
   */
  localAddress?: string;
  /**
   * "transcode" (default) re-encodes to the negotiated envelope — the validated
   * path on real devices. "copy" passes the camera's H.264 sub stream through
   * untouched (no encode latency, native quality, ~zero CPU) but EXPERIMENTAL:
   * macOS Home negotiates 640x360 regardless of what is advertised, receives the
   * native-size stream, renders one frame and stops the session (2026-06-11).
   * Enable via ARGUS_LIVE_COPY=1 to test against other clients (iPhone).
   */
  videoMode: "copy" | "transcode";
  video: {
    port: number;
    localRtcpPort: number;
    ssrc: number;
    payloadType: number;
    maxBitrateKbps: number;
    fps: number;
    width: number;
    height: number;
    mtu: number;
    /** libx264 profile string HomeKit negotiated: "baseline" | "main" | "high". */
    profile: string;
    /** libx264 level string HomeKit negotiated: e.g. "3.1", "4.0". */
    level: string;
    srtpParams: string;
  };
  aspect: CameraAspect;
  /**
   * "main" drops decoded frames until the first source keyframe.
   * An HEVC main join starts mid-GOP and would otherwise deliver gray frames.
   * Omit this for a sub session. The scale filter stays as it is.
   */
  sourceTier?: "main" | "sub";
  audio: {
      port: number;
      localRtcpPort: number;
      ssrc: number;
      payloadType: number;
      /** Codec HomeKit negotiated: AudioStreamingCodecType string ("AAC-eld", "OPUS", etc). */
      codec: AudioStreamingCodecType;
      sampleRateKhz: number;
      maxBitrateKbps: number;
      srtpParams: string;
    };
}

/**
 * What we actually encode at, given HomeKit's ask. 1.3.14 RESTORES LAN bitrate
 * floors (d094a53 community-proven rates) after Oct passthrough regression.
 * 
 * Oct 2026 field showed 299k passthrough caused soft video + choppy audio at
 * 854×480 (mush). Research confirms: floors are the QUALITY fix, localaddr+RTCP
 * are the LONGEVITY fix. Hub escape (ARGUS_HUB_ADDRESSES) preserves spec-obedience
 * for remote viewers whose uplink we can't see.
 * 
 * Restored floors: 720p→2000k, 1080p→3000k, tiles→600k. Sharpness delta:
 * 600k@854×480 >> 299k@854×480 (1.3.13 mush).
 */
export function effectiveBitrateKbps(width: number, height: number, negotiatedKbps: number): number {
  // Community-proven LAN floors (Scrypted-class) — d094a53 after 3500k WiFi hang
  const pixels = width * height;
  const floor =
    pixels >= 1920 * 1080 ? 3000 :
    pixels >= 1280 * 720 ? 2000 :
    pixels >= 640 * 360 ? 600 : 300;
  return Math.max(negotiatedKbps, floor);
}

/**
 * Pure builder for the FFmpeg live-streaming command (video + Opus audio over SRTP).
 * Kept side-effect free so it can be unit-tested without spawning anything.
 */
export function buildLiveFfmpegArgs(input: LiveFfmpegInput, includeAudio = true): string[] {
  const { inputUrl, targetAddress, localAddress, videoMode, video, audio } = input;

  const hiResSession = video.width >= 1280 || video.height >= 720;

  // Progress reporting to stderr (pipe:2) for first-frame telemetry. Works with
  // -loglevel error: progress is always emitted regardless of loglevel, letting us
  // detect frame=1 without switching to a noisier log level.
  const progressArgs = ["-progress", "pipe:2"];

  // Keyframe strategy: periodic IDRs (1s tiles / 2s hi-res). Intra-refresh
  // was tried 2026-06-12 (flat bitrate — no keyframe burst pulse, no trampled
  // audio) and reverted the same evening: a session's ONLY IDR is its first
  // frame, and when those packets drop during the controller's socket ramp
  // there is never another keyframe to lock onto — on-device pattern was
  // "first view perfect, re-entry hangs". At the floored bitrates the burst
  // pathology that motivated it is minor anyway (a 720p IDR ≈ 11% of a 2s
  // budget at 3500k, vs >50% at the old 600k). ARGUS_LIVE_INTRA=1 re-enables
  // the experiment.
  const intraRefresh = process.env.ARGUS_LIVE_INTRA === "1";
  const idrSeconds = hiResSession ? 2 : 1;
  const keyframeArgs = intraRefresh
    ? ["-g", String(video.fps), "-x264opts", "intra-refresh=1"]
    : [
        "-g", String(video.fps * 2 * idrSeconds),
        "-keyint_min", String(video.fps * idrSeconds),
        // Force IDR at t=0 for fast startup (eliminates waiting for camera keyframe),
        // then periodic every idrSeconds. Expr: eq(t,0) fires at start, gte(t,n*idr) is periodic.
        "-force_key_frames", `expr:eq(t,0)+gte(t,n_forced*${idrSeconds})`,
      ];

  // Honor the negotiated dimensions exactly. Earlier logic downscaled starved
  // sessions (<800k) to 854×480, but field evidence (2026-10-01) shows this
  // violates Home's expectations: negotiating 1280×720 then receiving 854×480
  // contributes to blank screen. Home enforces BOTH bitrate AND dimensions.
  const boxWidth = video.width;
  const boxHeight = video.height;

  // Everything transcoded goes through libx264 capped-CRF: constant visual
  // quality up to the bitrate cap, easy scenes undershoot, motion gets the
  // full budget — steadier-looking than chasing a CBR target. (The
  // h264_videotoolbox hardware encoder was tried 2026-06-12 and reverted same
  // day: its -realtime rate control visibly pulses at 2.5-4Mbps. Revisit a
  // zero-copy VT pipeline on the Mac mini only if CPU becomes the constraint.)
  //
  // Output shaping:
  // - Never exceed the negotiated dimensions. Oversize is what controllers kill sessions over.
  // - HomeKit needs periodic IDRs and no B-frames, or the iOS client waits
  //   forever for a decodable keyframe (the "spinner that never resolves" symptom).
  // - HomeKit also needs in-band SPS/PPS on every keyframe for reliable decode/unlock.
  //   dump_extra=freq=keyframe injects parameter sets before each IDR so dropped initial
  //   packets or strict in-band requirements don't prevent picture unlock.
  const videoCodecArgs =
    videoMode === "copy"
      ? ["-c:v", "copy"]
      : [
          "-c:v", "libx264",
          // ≥720p is now EVERY session (hi-res-only ladder): spend more encoder
          // effort and quality there — "faster" buys ~10% bitrate efficiency
          // over veryfast and an M-series core does 1080p30 several times over.
          "-preset", hiResSession ? "faster" : "veryfast",
          "-tune", "zerolatency",
          // Force Baseline profile for Apple Home compatibility. Field evidence
          // (2026-10-01): High with dump_extra → "No Response". Baseline is the
          // Home-friendly unlock path. We advertise only Baseline in HAP.
          "-profile:v", "baseline",
          "-level", video.level,
          "-pix_fmt", "yuv420p",
          "-color_range", "tv",
          "-r", String(video.fps),
          "-vf", buildLiveVideoFilter({
            width: boxWidth,
            height: boxHeight,
            aspect: input.aspect,
            fit: input.aspect === "4:3" ? "crop" : "pad",
            holdForKeyframe: input.sourceTier === "main",
          }),
          "-bf", "0",
          ...keyframeArgs,
          // CBR-style encoding (camera-ffmpeg pattern): -b:v sets target bitrate.
          // Firmware 1.3.5 switches from CRF+maxrate to match working HomeKit stacks.
          // CRF+cap can produce burstier NAL timing at 299k/720p than CBR recipes
          // HomeKit ecosystems validate against. Field evidence: CRF failed unlock.
          "-b:v", `${video.maxBitrateKbps}k`,
          "-bufsize", `${video.maxBitrateKbps * 2}k`,
          "-maxrate", `${video.maxBitrateKbps}k`,
          // Inject SPS/PPS before every keyframe (in-band parameter sets). HomeKit may
          // need this to unlock picture: if initial extradata packets drop or device
          // requires in-band params per IDR, out-of-band-only SPS/PPS → forever spinner.
          "-bsf:v", "dump_extra=freq=keyframe",
        ];

  // Cap RTSP stream analysis: FFmpeg's default ~5s runs past HomeKit's stream-start
  // window (spinner → "No Response"). REDUCED to 50ms (from 100ms, originally 200ms):
  // with go2rtc prebuffer, SDP is immediately available and codec params are in the first
  // few packets. 50ms is standard for low-latency transcoding and measured stable on warm
  // starts. Cuts ~50ms from startup path. Still fails fast on cold/missing streams.
  const analyzeArgs = ["-probesize", "100000", "-analyzeduration", "50000"];

  const videoArgs = [
    "-hide_banner",
    "-loglevel", "error",
    ...progressArgs,
    // Resilience flags for corrupt/incomplete input from go2rtc RTSP. Field evidence
    // (2026-10-01): "Error submitting packet to decoder: Invalid data" floods during
    // live sessions — go2rtc RTSP sends bad h264 mid-stream. These flags let FFmpeg
    // discard corrupt packets and regenerate timestamps rather than aborting.
    // +flush_packets ensures immediate transmission (critical for HomeKit real-time).
    "-fflags", "+discardcorrupt+genpts+nobuffer+flush_packets",
    "-flags", "low_delay",
    // Zero muxing delay for real-time RTP streaming (no buffering).
    "-max_delay", "0",
    ...analyzeArgs,
    // SOFTWARE decode only. -hwaccel videotoolbox was tried 2026-06-12 and
    // killed the first real ≥720p phone session: VideoToolbox decode sessions
    // are a finite pool, and with the Apple TV grid (6 concurrent sessions) +
    // HKSV recordings competing, per-picture decode fails continuously — and
    // ffmpeg only falls back to software when INIT fails, not mid-stream — so
    // the viewer gets zero frames (spinner → "not responding", controller
    // STOP at 30s). Software decode of a 2560x1920 main is ~0.3 core and
    // never exhausts.
    "-rtsp_transport", "tcp",
    "-err_detect", "ignore_err",
    "-i", inputUrl,

    // --- video: SRTP out ---
    "-an",
    ...videoCodecArgs,
    "-payload_type", String(video.payloadType),
    "-ssrc", String(video.ssrc),
    "-f", "rtp",
    "-srtp_out_suite", "AES_CM_128_HMAC_SHA1_80",
    "-srtp_out_params", video.srtpParams,
    // Hi-res sessions ship SMALL packets (564 ≤ negotiated MTU): on-device
    // 2026-06-12, 720p at full 1378-byte packets hung direct-WiFi sessions
    // (relay + tile sessions rendered; payload decode-validated locally) —
    // smaller datagrams lose less per WiFi drop and aggregate better. The
    // documented mitigation rung from the goal prompt's WiFi ladder.
    //
    // HomeKit uses RTP/RTCP multiplexing (same port for both). Clean SRTP URL
    // matches camera-ffmpeg: NO localrtpport/localrtcpport (ffmpeg picks source).
    // PRIMARY: Node dgram binds video.localRtcpPort for return RTCP (spawnLive).
    // Belt-and-suspenders: localaddr pins egress to HAP-advertised IP (dual-NIC safety).
    // pkt_size: camera-ffmpeg default 1316; firmware 1.3.5 matches ecosystem.
    `srtp://${targetAddress}:${video.port}?rtcpport=${video.port}&pkt_size=1316${localAddress ? `&localaddr=${localAddress}` : ""}`,
  ];

  if (!includeAudio) {
    return videoArgs;
  }

  // Audio codec: encode what HomeKit negotiated. AAC-ELD requires libfdk_aac
  // (Homebrew ffmpeg-for-homebridge has it; stock builds don't). Opus works
  // everywhere. Critical to match negotiation or Home waits forever (field
  // 2026-10-01: negotiated AAC-eld, sent Opus → spinner despite video frames).
  // request.audio.codec is AudioStreamingCodecType string: "AAC-eld", "OPUS", etc.
  const isAacEld = audio.codec === AudioStreamingCodecType.AAC_ELD;
  const audioCodecArgs = isAacEld
    ? [
        // libfdk_aac is the only reliable AAC-ELD encoder (native aac fails
        // "Profile not supported!", aac_at doesn't expose ELD cleanly). Needs
        // +global_header for RTP streaming. Mini uses ffmpeg-homebridge binary
        // with libfdk_aac via ARGUS_FFMPEG env var.
        "-c:a", "libfdk_aac",
        "-profile:a", "aac_eld",
        "-flags", "+global_header",
        "-b:a", `${audio.maxBitrateKbps}k`,
      ]
    : [
        "-c:a", "libopus",
        "-application", "lowdelay",
        "-frame_duration", "20",
      ];

  return [
    ...videoArgs,
    // --- audio: transcode to negotiated codec, SRTP out ---
    "-vn",
    ...audioCodecArgs,
    "-af", "asetpts=N/SR/TB",
    "-ac", "1",
    "-ar", `${audio.sampleRateKhz}k`,
    "-b:a", `${audio.maxBitrateKbps}k`,
    "-payload_type", String(audio.payloadType),
    "-ssrc", String(audio.ssrc),
    "-f", "rtp",
    "-srtp_out_suite", "AES_CM_128_HMAC_SHA1_80",
    "-srtp_out_params", audio.srtpParams,
    // Same SRTP pattern as video (clean URL + localaddr + Node return-bind)
    `srtp://${targetAddress}:${audio.port}?rtcpport=${audio.port}&pkt_size=188${localAddress ? `&localaddr=${localAddress}` : ""}`,
  ];
}

/**
 * Where to actually send SRTP for a controller-requested target address.
 * When the controller is THIS host (someone watching in the Mac's own Home app),
 * it asks for media at the host's LAN IP — but macOS VPN/relay setups add
 * self-addressed ipsec interfaces that hijack the route to one's own LAN IP and
 * silently swallow the packets (verified 2026-06-11: UDP to own 10.0.0.x never
 * arrives, loopback does). Deliver locally via loopback instead; non-local
 * controllers are untouched.
 */
export function resolveSrtpTargetAddress(
  requested: string,
  interfaces: () => ReturnType<typeof networkInterfaces> = networkInterfaces,
): string {
  for (const addresses of Object.values(interfaces())) {
    for (const address of addresses ?? []) {
      if (address.address === requested) {
        return requested.includes(":") ? "::1" : "127.0.0.1";
      }
    }
  }
  return requested;
}

/**
 * Reserve distinct free UDP ports by binding ephemeral sockets simultaneously,
 * then releasing them together. Reserving one at a time let the OS hand the
 * audio reservation the just-freed video port, and spawnLive then bound the
 * same port twice (EADDRINUSE — which, unhandled, killed the process).
 */
async function reserveUdpPorts(count: number): Promise<number[]> {
  const sockets = await Promise.all(
    Array.from({ length: count }, () => {
      return new Promise<ReturnType<typeof createSocket>>((resolve, reject) => {
        const socket = createSocket("udp4");
        socket.once("error", reject);
        socket.bind(0, () => resolve(socket));
      });
    }),
  );
  const ports = sockets.map((socket) => (socket.address() as { port: number }).port);
  await Promise.all(sockets.map((socket) => new Promise<void>((resolve) => socket.close(() => resolve()))));
  return ports;
}

/**
 * FFmpeg srtp_out_params for the stream WE send to the controller. Critically,
 * HomeKit encrypts/decrypts each direction with the controller's OWN key material
 * (supplied in the prepareStream request) — we must encrypt outbound with that
 * exact key, not a freshly generated one, or the iOS client can't decrypt and the
 * live view spins forever. We echo the same key back in the response.
 */
function srtpParamsFromRequest(key: Buffer, salt: Buffer): string {
  return Buffer.concat([key, salt]).toString("base64");
}

/**
 * Active streaming session (Phase 2: migrated to SessionStateMachine).
 * The state machine handles lifecycle transitions and callback guards.
 */
interface RtcpAfterFrameBaseline {
  socket: ObservableRtcpSocket;
  count: number;
}

interface RtcpAfterFrameWindow {
  sessionId: string;
  spawn: "start" | "reconfigure";
  baselines: RtcpAfterFrameBaseline[];
}

interface ActiveSession {
  stateMachine: SessionStateMachine;
  noRtcpConsumerTimer?: ReturnType<typeof setTimeout>;
  rtcpSockets?: ObservableRtcpSocket[];
  rtcpWindow?: RtcpAfterFrameWindow;
  ffmpeg?: ChildProcess;
  ended?: boolean;
  exited?: boolean;
}

const FORCE_STOP_WRAPPED = Symbol("argus.forceStopWrapped");

interface WrappedForceStop {
  (sessionId: string): void;
  [FORCE_STOP_WRAPPED]?: true;
}

export const NO_RTCP_CONSUMER_ABANDON_MS = 15 * 60 * 1000;

export interface StreamingDelegateOptions {
  /** Which stream's stills to serve for HomeKit snapshot requests. Default "sub". */
  snapshotProfile?: SnapshotProfile;
  /** Override FFmpeg binary path (default "ffmpeg"). */
  ffmpegPath?: string;
  /** Log the FFmpeg command + stderr to the console. Default true. */
  verbose?: boolean;
  /** Send audio (Opus) alongside video. Default true; set false for a video-only stream. */
  includeAudio?: boolean;
  /** Live video handling. Default "transcode" (see LiveFfmpegInput.videoMode on why copy is experimental). */
  videoMode?: "copy" | "transcode";
  /**
   * go2rtc restream of the camera's full-res MAIN stream. When set, transcode
   * sessions whose ASK is above the tile tier (>640 wide) source from it, even
   * when ARGUS_LIVE_CAP lowers the encode below 720p — upscaling the ≤640-wide
   * sub is why full-screen looked the same as the tile. Tiles stay on the sub:
   * cheaper to decode, and its 1s keyframes start faster than untuned mains'
   * 4s (run scripts/tune-substreams.mjs --apply to pin standalone mains at
   * gop=1 so main-sourced sessions start inside the 1s budget).
   */
  mainStreamUrl?: string;
  /**
   * The live source's native resolution (probed from a snapshot at startup).
   * Used by COPY mode only, where it is the single advertised size — what
   * arrives IS this stream, so the advertisement must match. Transcode mode
   * ignores it: Apple clients only ever negotiate their own standard ladder
   * (measured 2026-06-11 — non-standard sizes are dead weight).
   */
  liveResolution?: { width: number; height: number };
  /**
   * Local IP address for HAP advertising, prepareStream addressOverride, ffmpeg
   * localaddr, and RTCP return socket binding. On dual-NIC systems, must be the
   * LAN IP Home can reach (typically en0 on Mac). Scrypted/homebridge pattern.
   */
  bindAddress?: string;
  /** Injectable spawn for tests. */
  spawnFn?: typeof spawn;
  aspect: CameraAspect;
}

/**
 * HAP streaming delegate for one camera: snapshots come straight from the warm
 * SnapshotCache; live view spawns FFmpeg to push SRTP from the go2rtc restream.
 */
export class ArgusStreamingDelegate implements CameraStreamingDelegate {
  private cameraController: CameraController | undefined = undefined;
  private hapForceStop: ((sessionId: string) => void) | undefined = undefined;
  private readonly hapTold = new Set<string>();

  public get controller(): CameraController | undefined {
    return this.cameraController;
  }

  public set controller(controller: CameraController | undefined) {
    this.cameraController = controller;
    if (!controller) {
      this.hapForceStop = undefined;
      return;
    }
    const current = controller.forceStopStreamingSession as WrappedForceStop;
    if (current[FORCE_STOP_WRAPPED]) return;
    const original = current.bind(controller);
    this.hapForceStop = original;
    const wrapped: WrappedForceStop = (sessionId: string) => {
      if (this.endSession(sessionId)) this.notifyHomeKit(sessionId);
    };
    wrapped[FORCE_STOP_WRAPPED] = true;
    controller.forceStopStreamingSession = wrapped;
  }

  private readonly sessions = new Map<string, ActiveSession>();
  private readonly policyEngine: SessionPolicyEngine;
  private readonly snapshotProfile: SnapshotProfile;
  private readonly ffmpegPath: string;
  private readonly verbose: boolean;
  private readonly includeAudio: boolean;
  public readonly aspect: CameraAspect;
  private readonly videoMode: "copy" | "transcode";
  private readonly mainStreamUrl?: string;
  private readonly bindAddress?: string;
  private readonly spawnFn: typeof spawn;

  public constructor(
    public readonly cameraName: string,
    /** go2rtc local restream base name resolver, e.g. () => "rtsp://127.0.0.1:8554/backyard-left-sub" */
    private readonly liveUrl: string,
    private readonly snapshots: SnapshotCache,
    options: StreamingDelegateOptions,
  ) {
    this.snapshotProfile = options.snapshotProfile ?? "sub";
    this.ffmpegPath = options.ffmpegPath ?? "ffmpeg";
    this.verbose = options.verbose ?? true;
    this.includeAudio = options.includeAudio ?? true;
    if (options.aspect !== "16:9" && options.aspect !== "4:3") {
      throw new Error('ArgusStreamingDelegate requires aspect "16:9" or "4:3"');
    }
    this.aspect = options.aspect;
    this.videoMode = options.videoMode ?? "transcode";
    if (options.mainStreamUrl !== undefined) this.mainStreamUrl = options.mainStreamUrl;
    if (options.bindAddress !== undefined) this.bindAddress = options.bindAddress;
    this.spawnFn = options.spawnFn ?? spawn;

    // Initialize policy engine with configuration
    const capWidth = process.env.ARGUS_LIVE_CAP ? parseInt(process.env.ARGUS_LIVE_CAP, 10) : 854;
    const hubAddresses = (process.env.ARGUS_HUB_ADDRESSES ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const bitrateFloors = process.env.ARGUS_LIVE_OBEY_BITRATE !== "1";

    const policyConfig: PolicyEngineConfig = {
      capWidth,
      subStreamUrl: this.liveUrl,
      videoMode: this.videoMode,
      bitrateFloors,
      hubAddresses,
      ...(this.mainStreamUrl !== undefined && { mainStreamUrl: this.mainStreamUrl }),
    };
    this.policyEngine = new SessionPolicyEngine(policyConfig);
  }

  /** Timestamped stderr line — session forensics without timestamps kept hurting. */
  private logLine(msg: string): void {
    if (this.verbose) {
      process.stderr.write(`${new Date().toISOString()} [argus ${this.cameraName}] ${msg}\n`);
    }
  }

  public handleSnapshotRequest(_request: SnapshotRequest, callback: SnapshotRequestCallback): void {
    this.snapshots
      .getOrRefresh(this.cameraName, this.snapshotProfile)
      .then((snapshot) => callback(undefined, snapshot.buffer))
      .catch((error: unknown) => callback(error instanceof Error ? error : new Error(String(error))));
  }

  public prepareStream(request: PrepareStreamRequest, callback: PrepareStreamCallback): void {
    const existing = this.sessions.get(request.sessionID);
    if (existing) {
      if (existing.stateMachine.getState().tag !== "STREAMING") {
        existing.stateMachine.answerPrepareCallback();
        return;
      }
      this.endSession(request.sessionID);
    }
    emitTiming({ stage: "prepare_stream_enter", camera: this.cameraName, sessionId: request.sessionID });
    void this.prepareStreamAsync(request, callback);
  }

  private async prepareStreamAsync(
    request: PrepareStreamRequest,
    callback: PrepareStreamCallback,
  ): Promise<void> {
    this.hapTold.delete(request.sessionID);
    const stateMachine = new SessionStateMachine(request.sessionID);
    
    const answer = (error?: Error, response?: PrepareStreamResponse): void => {
      // Use state machine's callback guard (prevents double-call crashes from 1.3.7-1.3.10)
      if (!stateMachine.answerPrepareCallback()) {
        this.logLine(`prepareStream: callback already answered, ignoring duplicate call`);
        return;
      }
      emitTiming({
        stage: "prepare_stream_answered",
        camera: this.cameraName,
        sessionId: request.sessionID,
      });

      if (error) {
        callback(error);
      } else if (response) {
        callback(undefined, response);
      } else {
        callback(new Error("prepareStreamAsync: answer called with no error or response"));
      }
    };

    try {
      const videoSsrc = randomBytes(4).readUInt32BE(0) >>> 1;
      const audioSsrc = randomBytes(4).readUInt32BE(0) >>> 1;
      const [videoRtcp, audioRtcp] = (await reserveUdpPorts(2)) as [number, number];
      
      // Encrypt outbound with the controller's own key material (from the request),
      // and echo it back in the response. Generating fresh keys here is the classic
      // "stream sends but the device shows a forever-spinner" bug.
      const videoSrtpParams = srtpParamsFromRequest(request.video.srtp_key, request.video.srtp_salt);
      const audioSrtpParams = srtpParamsFromRequest(request.audio.srtp_key, request.audio.srtp_salt);

      const preparedData: PreparedData = {
        targetAddress: request.targetAddress,
        video: { port: request.video.port, localRtcpPort: videoRtcp, ssrc: videoSsrc, srtpParams: videoSrtpParams },
        audio: { port: request.audio.port, localRtcpPort: audioRtcp, ssrc: audioSsrc, srtpParams: audioSrtpParams },
      };

      // Transition to PREPARED state
      if (!stateMachine.prepare(preparedData)) {
        answer(new Error("Failed to transition session to PREPARED state"));
        return;
      }

      // Store session with state machine
      this.sessions.set(request.sessionID, { stateMachine });

      const videoLeg = {
        port: videoRtcp,
        ssrc: videoSsrc,
        srtp_key: request.video.srtp_key,
        srtp_salt: request.video.srtp_salt,
      };
      const response = this.includeAudio
        ? prepareAnswer({
            includeAudio: true,
            video: videoLeg,
            audio: {
              port: audioRtcp,
              ssrc: audioSsrc,
              srtp_key: request.audio.srtp_key,
              srtp_salt: request.audio.srtp_salt,
            },
          })
        : prepareAnswer({ includeAudio: false, video: videoLeg });

      answer(undefined, response);
    } catch (error) {
      answer(error instanceof Error ? error : new Error(String(error)));
    }
  }

  public handleStreamRequest(request: StreamingRequest, callback: StreamRequestCallback): void {
    if (request.type === StreamRequestTypes.START) {
      emitTelemetry(this.cameraName, "live_session_start", {
        sessionId: request.sessionID,
        width: request.video.width,
        height: request.video.height,
        fps: request.video.fps,
      });
      emitTiming({ stage: "live_session_start", camera: this.cameraName, sessionId: request.sessionID });
      this.startStream(request, callback);
      return;
    }
    if (request.type === StreamRequestTypes.STOP) {
      emitTelemetry(this.cameraName, "live_session_stop", { sessionId: request.sessionID });
      this.endSession(request.sessionID);
      callback();
      return;
    }
    this.reconfigureStream(request, callback);
  }

  /**
   * Apple clients START small (the tile player: 640x360@132k) and upgrade the
   * SAME session via RECONFIGURE when the viewer goes full screen. Ignoring it
   * (the old v1 behavior) is why full-screen live view stayed soft. Transcode
   * respawns FFmpeg at the new resolution/bitrate; copy mode just acks — the
   * passthrough stream is whatever the camera sends.
   */
  private reconfigureStream(
    request: Extract<StreamingRequest, { type: StreamRequestTypes.RECONFIGURE }>,
    callback: StreamRequestCallback,
  ): void {
    const session = this.sessions.get(request.sessionID);
    callback(); // ack immediately; the respawn proceeds on its own

    if (!session || this.videoMode !== "transcode") {
      return;
    }

    const state = session.stateMachine.getState();
    if (state.tag !== "STREAMING") {
      this.logLine(`Cannot reconfigure session ${request.sessionID} - not in STREAMING state`);
      return;
    }

    const liveInput = state.streaming.liveInput;

    // Same cap + source plan as START (ensures RECONFIGURE can't bypass caps)
    const plan: SessionPlan = this.policyEngine.plan({
      width: request.video.width,
      height: request.video.height,
      fps: request.video.fps,
      bitrateKbps: request.video.max_bit_rate,
      controllerAddress: liveInput.targetAddress,
    });

    const next: LiveFfmpegInput = {
      ...liveInput,
      inputUrl: plan.policy.source.streamUrl,
      sourceTier: plan.policy.source.tier,
      video: {
        ...liveInput.video,
        width: plan.policy.encode.width,
        height: plan.policy.encode.height,
        fps: request.video.fps,
        maxBitrateKbps: plan.policy.encode.bitrateKbps,
      },
    };

    this.logLine(
      `HomeKit reconfigure: asked=${request.video.width}x${request.video.height}@${request.video.fps} ` +
        `serving=${plan.policy.encode.width}x${plan.policy.encode.height} ` +
        `asked=${request.video.max_bit_rate}k serving=${plan.policy.encode.bitrateKbps}k ` +
        `source=${next.inputUrl} — respawning encoder`,
    );
    this.logLine(`Policy: ${plan.policy.reasoning}`);

    // Retire the old encoder before its exit event can see the replacement.
    const previous = session.ffmpeg ?? state.streaming.ffmpeg;
    delete session.ffmpeg;
    previous?.kill("SIGKILL");

    // Spawn new ffmpeg and update state machine
    this.spawnLiveForReconfigure(request.sessionID, session, next);
  }

  /** Spawn FFmpeg for RECONFIGURE (updates state machine via reconfigure() instead of start()). */
  private spawnLiveForReconfigure(
    sessionID: string,
    session: ActiveSession,
    liveInput: LiveFfmpegInput,
  ): void {
    const args = buildLiveFfmpegArgs(liveInput, this.includeAudio);

    const log = (msg: string): void => this.logLine(msg);
    log(`ffmpeg ${this.ffmpegPath} ${redactFfmpegArgsForLog(args)}`);

    const ffmpeg = this.spawnFn(this.ffmpegPath, args, { stdio: ["ignore", "ignore", "pipe"] });
    session.ffmpeg = ffmpeg;
    session.exited = false;
    emitTiming({ stage: "live_ffmpeg_spawn", camera: this.cameraName, sessionId: sessionID });

    // Use state machine's reconfigure() to update live input and ffmpeg
    session.stateMachine.reconfigure(liveInput, ffmpeg);

    // Detect first frame (same as spawnLive)
    let firstFrameEmitted = false;
    const stderrBuffer: string[] = [];
    ffmpeg.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stderrBuffer.push(text);
      if (stderrBuffer.length > 5) stderrBuffer.shift();
      
      log(`ffmpeg: ${text.trimEnd()}`);
      
      if (!firstFrameEmitted && /^frame=([1-9]\d*)$/m.test(text)) {
        firstFrameEmitted = true;
        this.beginRtcpAfterFirstFrame(session, sessionID, "reconfigure");
        emitTelemetry(this.cameraName, "live_session_first_frame", { sessionId: sessionID });
        emitTiming({ stage: "live_first_frame", camera: this.cameraName, sessionId: sessionID });
      }
    });

    ffmpeg.on("error", (error: Error) => {
      log(`ffmpeg spawn error: ${error.message}`);
    });
    ffmpeg.once("exit", (code, signal) => {
      this.onLiveFfmpegExit(session, sessionID, ffmpeg, code, signal, () => true, () => {});
    });
  }

  private startStream(request: Extract<StreamingRequest, { type: StreamRequestTypes.START }>, callback: StreamRequestCallback): void {
    const session = this.sessions.get(request.sessionID);
    if (!session) {
      callback(new Error(`No prepared session ${request.sessionID} for ${this.cameraName}`));
      return;
    }

    const prepared = session.stateMachine.getPrepared();
    if (!prepared) {
      callback(new Error(`Session ${request.sessionID} not in PREPARED state`));
      return;
    }

    // Force Baseline encoding for Apple Home compatibility. We advertise only
    // Baseline (streamingOptions), so Home should negotiate it, but we enforce
    // it here defensively. Field evidence (2026-10-01): High profile with
    // dump_extra still caused "No Response"; Baseline is the Home-friendly path.
    const profile = "baseline";
    const level = H264_LEVEL_TO_X264[request.video.level] ?? "4.0";
    
    // Use PolicyEngine to plan the session (replaces planLiveSession + liveBitrateKbps)
    const plan: SessionPlan = this.policyEngine.plan({
      width: request.video.width,
      height: request.video.height,
      fps: request.video.fps,
      bitrateKbps: request.video.max_bit_rate,
      controllerAddress: prepared.targetAddress,
    });

    // Log negotiation details with policy reasoning
    const audioLog = this.includeAudio
      ? (() => {
          const audioEncoder = request.audio.codec === AudioStreamingCodecType.AAC_ELD ? "libfdk_aac/aac_eld" : "libopus";
          return `audio: codec=${request.audio.codec} ${request.audio.sample_rate}kHz ptype=${request.audio.pt} (encoding ${audioEncoder})`;
        })()
      : "audio: none (video-only)";
    
    const negotiatedLog = request.video.width !== plan.policy.encode.width || request.video.height !== plan.policy.encode.height
      ? `asked=${request.video.width}x${request.video.height} CAPPED→`
      : "";
    
    this.logLine(
      `HomeKit negotiated video: ${negotiatedLog}${plan.policy.encode.width}x${plan.policy.encode.height}@${request.video.fps} ` +
        `profile=${profile} level=${level} ptype=${request.video.pt} ssrc=${prepared.video.ssrc} ` +
        `suite=AES_CM_128_HMAC_SHA1_80 asked=${request.video.max_bit_rate}k serving=${plan.policy.encode.bitrateKbps}k mtu=${request.video.mtu} ` +
        `mode=${this.videoMode} source=${plan.policy.source.streamUrl}; ` +
        audioLog,
    );
    this.logLine(`Policy: ${plan.policy.reasoning}`);

    const liveInputBase = {
      inputUrl: plan.policy.source.streamUrl,
      sourceTier: plan.policy.source.tier,
      targetAddress: prepared.targetAddress,
      videoMode: this.videoMode,
      aspect: this.aspect,
      video: {
        port: prepared.video.port,
        localRtcpPort: prepared.video.localRtcpPort,
        ssrc: prepared.video.ssrc,
        payloadType: request.video.pt,
        maxBitrateKbps: plan.policy.encode.bitrateKbps,
        fps: request.video.fps,
        width: plan.policy.encode.width,
        height: plan.policy.encode.height,
        mtu: request.video.mtu,
        profile,
        level,
        srtpParams: prepared.video.srtpParams,
      },
      audio: {
        port: prepared.audio.port,
        localRtcpPort: prepared.audio.localRtcpPort,
        ssrc: prepared.audio.ssrc,
        payloadType: request.audio.pt,
        codec: request.audio.codec,
        sampleRateKhz: request.audio.sample_rate,
        maxBitrateKbps: request.audio.max_bit_rate,
        srtpParams: prepared.audio.srtpParams,
      },
    };
    
    const liveInput: LiveFfmpegInput = this.bindAddress
      ? { ...liveInputBase, localAddress: this.bindAddress }
      : liveInputBase;

    this.spawnLive(request.sessionID, session, liveInput, callback);
  }

  /** Spawn (or respawn, for RECONFIGURE) the live FFmpeg for a prepared session. */
  private spawnLive(
    sessionID: string,
    session: ActiveSession,
    liveInput: LiveFfmpegInput,
    callback?: StreamRequestCallback,
  ): void {
    const args = buildLiveFfmpegArgs(liveInput, this.includeAudio);

    const log = (msg: string): void => this.logLine(msg);
    log(`ffmpeg ${this.ffmpegPath} ${redactFfmpegArgsForLog(args)}`);

    const ffmpeg = this.spawnFn(this.ffmpegPath, args, { stdio: ["ignore", "ignore", "pipe"] });
    session.ffmpeg = ffmpeg;
    session.exited = false;
    emitTiming({ stage: "live_ffmpeg_spawn", camera: this.cameraName, sessionId: sessionID });

    const videoSocket = createSocket("udp4");
    const videoReturnSocket = new ObservableRtcpSocket(videoSocket, "video", log);
    videoReturnSocket.bind(liveInput.video.localRtcpPort, this.bindAddress);

    let audioReturnSocket: ObservableRtcpSocket | undefined;
    if (this.includeAudio) {
      const audioSocket = createSocket("udp4");
      audioReturnSocket = new ObservableRtcpSocket(audioSocket, "audio", log);
      audioReturnSocket.bind(liveInput.audio.localRtcpPort, this.bindAddress);
    }

    // Transition state machine to STREAMING
    const streamingData: StreamingData = {
      ffmpeg,
      liveInput,
      videoReturnSocket: videoSocket,
      ...(audioReturnSocket && { audioReturnSocket: audioReturnSocket.getSocket() }),
    };
    session.stateMachine.start(streamingData);
    const rtcpSockets = [videoReturnSocket];
    if (audioReturnSocket) rtcpSockets.push(audioReturnSocket);
    session.rtcpSockets = rtcpSockets;
    this.armNoRtcpConsumerWatch(sessionID, rtcpSockets);

    // Detect first frame from FFmpeg progress output (pipe:2 → stderr). Progress format:
    // "frame=N\nfps=...\n..." with frame=0 first, then frame=1 when first encode completes.
    // This works with -loglevel error (progress always emitted) unlike the frame= STATUS
    // lines which require info/verbose. Emit telemetry on frame≥1 (measures negotiate →
    // first SRTP packet sent — the "hang" Peter sees is before this event).
    let firstFrameEmitted = false;
    const stderrBuffer: string[] = [];
    ffmpeg.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stderrBuffer.push(text);
      // Keep last ~5 lines for forensics (avoid unbounded memory)
      if (stderrBuffer.length > 5) stderrBuffer.shift();
      
      log(`ffmpeg: ${text.trimEnd()}`);
      
      // Parse progress format: "frame=N" on its own line. Detect frame≥1 (frame=0 is the
      // pre-encode state; frame=1 means first packet encoded and sent).
      if (!firstFrameEmitted && /^frame=([1-9]\d*)$/m.test(text)) {
        firstFrameEmitted = true;
        this.beginRtcpAfterFirstFrame(session, sessionID, "start");
        emitTelemetry(this.cameraName, "live_session_first_frame", { sessionId: sessionID });
        emitTiming({ stage: "live_first_frame", camera: this.cameraName, sessionId: sessionID });
      }
    });

    let answered = false;
    const answer = (error?: Error): void => {
      if (answered) return;
      answered = true;
      callback?.(error);
    };

    ffmpeg.on("error", (error: Error) => {
      log(`ffmpeg spawn error: ${error.message}`);
      answer(error);
    });
    ffmpeg.once("exit", (code, signal) => {
      this.onLiveFfmpegExit(session, sessionID, ffmpeg, code, signal, () => answered, answer);
    });

    // Give FFmpeg 100ms to fail fast (bad args / unreachable source) before we tell
    // HomeKit the stream is live. Reduced from 300ms (previously 500ms): with pre-warming,
    // go2rtc's RTSP producer is already connected and FFmpeg succeeds immediately. First
    // frame typically arrives 150-300ms after spawn on warm starts. Acknowledging at 100ms
    // cuts perceived latency while still catching immediate failures. If cold (no pre-warm),
    // FFmpeg hangs >100ms and we answer before first frame — but that's fine, the error
    // telemetry arrives shortly after and controller can STOP cleanly.
    setTimeout(() => {
      const already = answered;
      answer();
      if (!already) emitSpan(this.cameraName, "live_start_ack", { sessionId: sessionID });
    }, 100);
  }

  private armNoRtcpConsumerWatch(sessionID: string, sockets: ObservableRtcpSocket[]): void {
    const arm = (): void => {
      const session = this.sessions.get(sessionID);
      if (!session || session.stateMachine.getState().tag !== "STREAMING") return;
      if (session.noRtcpConsumerTimer) clearTimeout(session.noRtcpConsumerTimer);
      session.noRtcpConsumerTimer = setTimeout(() => {
        this.reapAbandonedLiveSession(sessionID);
      }, NO_RTCP_CONSUMER_ABANDON_MS);
    };

    for (const socket of sockets) socket.on("packet", arm);
    arm();
  }

  private reapAbandonedLiveSession(sessionID: string): void {
    const session = this.sessions.get(sessionID);
    if (!session || session.ended || session.stateMachine.getState().tag !== "STREAMING") return;
    this.logLine(
      `no RTCP consumer for ${NO_RTCP_CONSUMER_ABANDON_MS}ms, tearing down live session ${sessionID}`,
    );
    emitTelemetry(this.cameraName, "live_session_stop", {
      sessionId: sessionID,
      reason: "no_rtcp_consumer",
    });
    if (this.endSession(sessionID)) this.notifyHomeKit(sessionID);
  }

  private beginRtcpAfterFirstFrame(
    session: ActiveSession,
    sessionID: string,
    spawn: "start" | "reconfigure",
  ): void {
    if (this.sessions.get(sessionID) !== session) return;
    this.recordRtcpAfterFirstFrame(session);
    const sockets = session.rtcpSockets ?? [];
    session.rtcpWindow = {
      sessionId: sessionID,
      spawn,
      baselines: sockets.map((socket) => ({ socket, count: socket.packetsSeen() })),
    };
  }

  private recordRtcpAfterFirstFrame(session: ActiveSession): void {
    const window = session.rtcpWindow;
    if (window === undefined) return;
    delete session.rtcpWindow;
    let videoPackets = 0;
    let audioPackets = 0;
    let videoLastAt: number | null = null;
    let audioLastAt: number | null = null;
    for (const sample of window.baselines) {
      const packets = Math.max(0, sample.socket.packetsSeen() - sample.count);
      const lastAt = packets > 0 ? (sample.socket.lastPacketAt() ?? null) : null;
      if (sample.socket.socketLabel() === "audio") {
        audioPackets = packets;
        audioLastAt = lastAt;
      } else {
        videoPackets = packets;
        videoLastAt = lastAt;
      }
    }
    emitTelemetry(this.cameraName, "rtcp_after_first_frame", {
      sessionId: window.sessionId,
      spawn: window.spawn,
      videoPackets,
      audioPackets,
      videoLastAt,
      audioLastAt,
    });
  }

  /**
   * A non-zero exit that is not our SIGKILL means the stream broke.
   * SIGKILL is how STOP, abandon, and reconfigure retire an encoder.
   * Exit code 0 is a clean encoder exit and stays local.
   */
  private ffmpegExitNotifiesHomeKit(code: number | null, signal: NodeJS.Signals | null): boolean {
    return code !== 0 && signal !== "SIGKILL";
  }

  private onLiveFfmpegExit(
    session: ActiveSession,
    sessionID: string,
    ffmpeg: ChildProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
    acknowledged: () => boolean,
    answer: (error?: Error) => void,
  ): void {
    this.logLine(`ffmpeg exited code=${code} signal=${signal}`);
    if (session.ended || session.ffmpeg !== ffmpeg) return;
    if (!acknowledged()) {
      session.exited = true;
      answer(new Error(`ffmpeg exited code=${code} signal=${signal}`));
      this.endSession(sessionID);
      return;
    }
    session.exited = true;
    if (!this.endSession(sessionID)) return;
    if (this.ffmpegExitNotifiesHomeKit(code, signal)) this.notifyHomeKit(sessionID);
  }

  private notifyHomeKit(sessionID: string): void {
    if (this.hapTold.has(sessionID)) return;
    this.hapTold.add(sessionID);
    this.hapForceStop?.(sessionID);
  }

  /** Tear the session down once. Later STOP, exit, abandon, and forceStop calls return false. */
  private endSession(sessionID: string): boolean {
    const session = this.sessions.get(sessionID);
    if (!session || session.ended) return false;
    session.ended = true;
    this.recordRtcpAfterFirstFrame(session);
    if (session.noRtcpConsumerTimer) {
      clearTimeout(session.noRtcpConsumerTimer);
      delete session.noRtcpConsumerTimer;
    }

    const resources = session.stateMachine.stop();
    if (resources) {
      if (!session.exited) resources.ffmpeg?.kill("SIGKILL");
      for (const socket of [resources.videoReturnSocket, resources.audioReturnSocket]) {
        try {
          socket?.close();
        } catch {
          // already closed
        }
      }
    }

    this.sessions.delete(sessionID);
    return true;
  }
}

/**
 * HomeKit streaming/recording option block for a camera. Extracted so the codec
 * envelope is unit-testable. Video resolutions cover HomeKit's mandatory set.
 */
export function buildCameraControllerOptions(
  delegate: ArgusStreamingDelegate,
  includeAudio = true,
  recordingDelegate?: ArgusRecordingDelegate,
  liveResolution?: { width: number; height: number },
  videoMode: "copy" | "transcode" = "transcode",
): CameraControllerOptions {
  // Copy mode advertises ONLY the probed native resolution (a negotiation/stream
  // mismatch is fatal: macOS rendered one frame and stopped the session).
  // Transcode mode advertises HIGH RESOLUTIONS ONLY (1080p/720p). Two measured
  // findings drive this (2026-06-11/12):
  // - Apple clients pick exclusively from their OWN ladder and the TILE player
  //   takes 640x360 whenever it is offered. With grid live tiles always running,
  //   iOS then REUSES that small session for full-screen and (since the bitrate
  //   floors) never reconfigures up — every "full screen" was an upscaled
  //   640x360. No small sizes on offer = every session starts ≥720p, sourced
  //   from the camera main, with no upgrade moment at all.
  // - The probed non-standard sizes (896-wide) were advertised for a day and
  //   never once negotiated — only Apple-ladder entries matter.
  // 
  // UPDATE 2026-10-02: Field evidence shows MacBook Home negotiating 1280x720@30
  // leads to "No Response" after ~30s spinner even with healthy encode/first_frame.
  // June working path (c5b368c) capped at 640x480 for WiFi, then Garage Door 854x480.
  // RTCP starvation observed: one video pkt, no audio, nothing after first_frame.
  // Theory: 720p over WiFi to MacBook exceeds accept threshold; Home kills session.
  // 
  // ARGUS_LIVE_LADDER:
  // - "hires" (default pre-Oct): [1920x1080, 1280x720] only
  // - "wifi" (default Oct+): [854x480, 640x480, 640x360] WiFi-friendly June pattern
  // - "compat": full ladder [1920x1080 down to 320x240]
  const hiResSet: [number, number, number][] = [
    [1920, 1080, 30],
    [1280, 720, 30],
  ];
  const wifiSet: [number, number, number][] = [
    [854, 480, 30],   // June Garage Door working resolution
    [640, 480, 30],   // June WiFi unlock ceiling (c5b368c)
    [640, 360, 30],
  ];
  const compatSet: [number, number, number][] = [
    ...hiResSet,
    ...wifiSet,
    [480, 270, 30],
    [320, 240, 15],
  ];
  const fourByThree = delegate.aspect === "4:3";
  const resolutions: [number, number, number][] =
    videoMode === "copy" && liveResolution
      ? [[liveResolution.width, liveResolution.height, 30]]
      : fourByThree
        ? [[640, 480, 30]]
        : process.env.ARGUS_LIVE_LADDER === "hires"
          ? hiResSet
          : process.env.ARGUS_LIVE_LADDER === "compat"
            ? compatSet
            : wifiSet;  // Default to WiFi-friendly caps (Oct 2026+)

  return {
    cameraStreamCount: 2, // allow two concurrent viewers
    delegate,
    // The controller-managed motion sensor is what links motion to HKSV recording
    // (EventTriggerOption.MOTION). A manually-added MotionSensor would NOT trigger it.
    ...(recordingDelegate
      ? {
          sensors: { motion: true },
          recording: { options: buildRecordingOptions(), delegate: recordingDelegate },
        }
      : {}),
    streamingOptions: {
      supportedCryptoSuites: [SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
      video: {
        codec: {
          // Advertise ONLY Baseline to force Home to negotiate it. Field evidence
          // (2026-10-01): Home negotiated High, we encoded High with dump_extra,
          // picture still locked ("No Response"). Hypothesis: Home may refuse
          // High streams from this accessory even with in-band SPS/PPS. Forcing
          // Baseline both sides (advertise + encode) as the Home-friendly path.
          profiles: [H264Profile.BASELINE],
          levels: [H264Level.LEVEL3_1, H264Level.LEVEL3_2, H264Level.LEVEL4_0],
        },
        resolutions,
      },
      // Omitting audio entirely makes HomeKit treat this as a video-only camera —
      // useful for isolating whether audio negotiation is what stalls a session.
      // Advertise both AAC-ELD and Opus (Apple's preferred + our original). HomeKit
      // picks based on device/network: AAC-ELD often chosen by iOS, Opus by others.
      audio: {
        codecs: includeAudio
          ? [
              { type: AudioStreamingCodecType.AAC_ELD, samplerate: AudioStreamingSamplerate.KHZ_24 },
              { type: AudioStreamingCodecType.OPUS, samplerate: AudioStreamingSamplerate.KHZ_24 },
            ]
          : [],
      },
    },
  };
}

export const ARGUS_FIRMWARE_REVISION = "1.3.16";

export interface CameraAccessoryHandle {
  accessory: Accessory;
  delegate: ArgusStreamingDelegate;
  recordingDelegate: ArgusRecordingDelegate;
  /** Update the camera's HomeKit MotionSensor (triggers HKSV recording). */
  setMotion: (detected: boolean, edge?: MotionEdge) => void;
}

/**
 * Build a standalone HAP camera accessory (own pairing identity) for one camera.
 * `liveUrl` is the go2rtc restream; snapshots come from the shared cache.
 */
export function createCameraAccessory(
  camera: CameraConfig,
  liveUrl: string,
  mainUrl: string,
  snapshots: SnapshotCache,
  options: Omit<StreamingDelegateOptions, "aspect"> = {},
): CameraAccessoryHandle {
  const accessory = new Accessory(camera.name, uuid.generate(`argus:camera:${camera.name}`));
  accessory.category = Categories.IP_CAMERA;

  accessory
    .getService(Service.AccessoryInformation)!
    .setCharacteristic(Characteristic.Manufacturer, "Point Labs")
    .setCharacteristic(Characteristic.Model, "Argus 1.3.16")
    .setCharacteristic(Characteristic.SerialNumber, `argus-${camera.host}-${camera.channel}`)
    .setCharacteristic(Characteristic.FirmwareRevision, ARGUS_FIRMWARE_REVISION);

  // Whether live ≥720p sessions may source the main restream is the caller's call
  // (serve grants it to standalone cameras only — the NVR mains' 4s GOP + 12MP
  // HEVC decode cannot meet the live start-time bar; recording still uses them).
  const delegate = new ArgusStreamingDelegate(camera.name, liveUrl, snapshots, {
    ...options,
    aspect: camera.aspect,
  });
  // HKSV recording delegate records the full-res MAIN stream on motion.
  const recordingDelegate = new ArgusRecordingDelegate(camera.name, mainUrl, {
    ...(options.ffmpegPath ? { ffmpegPath: options.ffmpegPath } : {}),
    ...(options.verbose !== undefined ? { verbose: options.verbose } : {}),
    ...(options.spawnFn ? { spawnFn: options.spawnFn } : {}),
    aspect: camera.aspect,
  });
  const controller = new CameraController(
    buildCameraControllerOptions(
      delegate,
      options.includeAudio ?? true,
      recordingDelegate,
      options.liveResolution,
      options.videoMode ?? "transcode",
    ),
  );
  delegate.controller = controller;
  accessory.configureController(controller);

  // The controller (sensors.motion) created the MotionSensor service and linked it
  // to HKSV recording. Argus drives it from the Reolink motion API (MotionMonitor).
  const motionSensor = accessory.getService(Service.MotionSensor);

  return {
    accessory,
    delegate,
    recordingDelegate,
    setMotion: (detected: boolean, edge?: MotionEdge) => {
      recordingDelegate.updateMotionDetected(detected);
      if (!motionSensor) return;
      motionSensor.updateCharacteristic(Characteristic.MotionDetected, detected);
      if (detected) {
        emitTiming({ stage: "motion_characteristic_set", camera: camera.name });
      }
    },
  };
}
