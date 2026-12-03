/**
 * MAIN decode for full-screen sessions.
 *
 * HM-reported. On a8aa21a (12/1 9:11 PM ET, -progress pipe:2) Front L decoded
 * 183 pictures in the 16.4 s after its first frame, about 11 a second. Its NVR
 * channel delivers about 19.7 a second, and one software thread on the Mini
 * decodes its main at 14.07 fps. Front R decoded about 11.9 a second against
 * the 12.0 its channel delivers. VideoToolbox decoded both mains at 85-94 fps
 * on 0.3 core.
 *
 * 1. On the Mac a MAIN session decodes on VideoToolbox when the polled main
 *    still is larger than 2560x1920: Backyard Left, Front L and Front R. A 4:3
 *    camera never reads MAIN, so an Apple TV grid runs three VideoToolbox
 *    sessions at once.
 * 2. Software MAIN decode is not pinned to one thread. `-flags low_delay`
 *    turns off HEVC frame threading, and the NVR main has no WPP to fall back on.
 * 3. A VideoToolbox session that exits or stalls before it sends a picture,
 *    or stalls after, respawns in the same session with software decode.
 *    HomeKit is not told. Later MAIN sessions on that camera start in software.
 */
import { spawn, spawnSync } from "node:child_process";
import { createSocket, type Socket } from "node:dgram";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { AudioStreamingCodecType } from "hap-nodejs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { parseArgusConfig } from "../src/config.js";
import {
  ArgusStreamingDelegate,
  buildLiveFfmpegArgs,
  HW_DECODE_FIRST_FRAME_MS,
  HW_DECODE_STALL_MS,
  liveHardwareDecode,
  type LiveFfmpegInput,
  SOFTWARE_DECODE_MAX_MAIN_PIXELS,
} from "../src/homekit.js";
import { fitEvenInside, MAIN_CLOCK_START, MAIN_KEYFRAME_GATE } from "../src/video-filter.js";
import { SnapshotCache } from "../src/snapshot-cache.js";

const MAIN_URL = "rtsp://127.0.0.1:8554/front-r";
const SUB_URL = "rtsp://127.0.0.1:8554/front-r-sub";

function liveInput(overrides: Partial<LiveFfmpegInput> = {}): LiveFfmpegInput {
  return {
    inputUrl: MAIN_URL,
    sourceTier: "main",
    targetAddress: "127.0.0.1",
    videoMode: "transcode",
    aspect: "16:9",
    video: {
      port: 50000,
      localRtcpPort: 50000,
      ssrc: 1,
      payloadType: 99,
      maxBitrateKbps: 2000,
      fps: 30,
      width: 1280,
      height: 720,
      mtu: 1378,
      profile: "baseline",
      level: "3.1",
      srtpParams: Buffer.alloc(30, 7).toString("base64"),
    },
    audio: {
      port: 50002,
      localRtcpPort: 50002,
      ssrc: 2,
      payloadType: 110,
      codec: AudioStreamingCodecType.OPUS,
      sampleRateKhz: 24,
      maxBitrateKbps: 24,
      srtpParams: Buffer.alloc(30, 9).toString("base64"),
    },
    ...overrides,
  };
}

/** The flags that open and decode the input: everything from -fflags up to -i. */
function decodeFlags(args: string[]): string[] {
  const flags = args.slice(args.indexOf("-fflags"), args.indexOf("-i"));
  const transport = flags.indexOf("-rtsp_transport");
  if (transport >= 0) flags.splice(transport, 2);
  return flags;
}

function hasPair(args: string[], flag: string, value: string): boolean {
  return args.some((arg, index) => arg === flag && args[index + 1] === value);
}

function run(args: string[]): void {
  const result = spawnSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args], { encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`ffmpeg exited ${result.status}\n${result.stderr}`);
}

interface Size {
  width: number;
  height: number;
}

interface Camera {
  name: string;
  aspect: "16:9" | "4:3";
  sub?: Size;
}

const FRONT_R: Camera = { name: "Front R", aspect: "16:9" };
const FRONT_R_MAIN: Size = { width: 4512, height: 2512 };

function cache(main?: Size, camera: Camera = FRONT_R): SnapshotCache {
  const config = parseArgusConfig({
    cameras: [{
      name: camera.name,
      aspect: camera.aspect,
      host: "10.0.0.5",
      channel: 3,
      mainCodec: "h265",
      username: "admin",
      password: "x",
      transport: "auto",
      streams: { main: "main", sub: "sub" },
    }],
    recording: { path: "./rec", retention: { continuous: 3, motion: 7, alerts: 30 } },
    homekit: { pin: "123-45-678" },
    go2rtc: { binary: "./go2rtc", api_port: 1984 },
    server: { port: 8080 },
  });
  const jpeg = main
    ? Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, main.height >> 8, main.height & 0xff, main.width >> 8, main.width & 0xff, 0x03, 0, 0, 0, 0])
    : Buffer.from([0xff, 0xd8]);
  const fetchFn = (async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => jpeg.buffer.slice(jpeg.byteOffset, jpeg.byteOffset + jpeg.byteLength),
  })) as unknown as typeof fetch;
  return new SnapshotCache(config, { fetch: fetchFn });
}

/** A cache holding a polled main still of the given size, as serve's 10 s main poll leaves it. */
async function cacheWithMain(main: Size | null = FRONT_R_MAIN, camera: Camera = FRONT_R): Promise<SnapshotCache> {
  if (!main) return cache(undefined, camera);
  const snapshots = cache(main, camera);
  await snapshots.refresh(camera.name, "main");
  return snapshots;
}

function prepareRequest(sessionID: string, videoPort = 50000) {
  return {
    sessionID,
    targetAddress: "127.0.0.1",
    video: { port: videoPort, srtp_key: Buffer.alloc(16, 1), srtp_salt: Buffer.alloc(14, 2) },
    audio: { port: videoPort + 2, srtp_key: Buffer.alloc(16, 3), srtp_salt: Buffer.alloc(14, 4) },
  };
}

function startRequest(sessionID: string, width: number, height: number) {
  return {
    type: "start",
    sessionID,
    video: { pt: 99, max_bit_rate: 299, fps: 30, width, height, mtu: 1378, profile: 2, level: 2 },
    audio: { pt: 110, sample_rate: 24, max_bit_rate: 24, codec: 3 },
  };
}

async function prepare(delegate: ArgusStreamingDelegate, sessionID: string, videoPort?: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    delegate.prepareStream(prepareRequest(sessionID, videoPort) as never, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

async function start(delegate: ArgusStreamingDelegate, sessionID: string, width = 1280, height = 720): Promise<void> {
  const done = new Promise<void>((resolve, reject) => {
    delegate.handleStreamRequest(startRequest(sessionID, width, height) as never, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(100);
  await done;
}

function stop(delegate: ArgusStreamingDelegate, sessionID: string): void {
  delegate.handleStreamRequest({ type: "stop", sessionID } as never, () => {});
}

async function capture(run: () => Promise<void>): Promise<string> {
  const writes: string[] = [];
  const original = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
  try {
    await run();
  } finally {
    process.stderr.write = original;
  }
  return writes.join("");
}

function fallbacks(log: string): Record<string, unknown>[] {
  return log
    .split("\n")
    .map((line) => line.match(/ARGUS_TELEMETRY: (.+)$/)?.[1])
    .filter((json): json is string => json !== undefined)
    .map((json) => JSON.parse(json) as { event: string; metadata?: Record<string, unknown> })
    .filter((entry) => entry.event === "live_decode_fallback")
    .map((entry) => entry.metadata ?? {});
}

describe("MAIN decode args", () => {
  it("decodes a MAIN source on VideoToolbox when the session asks for it", () => {
    const flags = decodeFlags(buildLiveFfmpegArgs(liveInput({ hwDecode: "videotoolbox" }), false));
    expect(hasPair(flags, "-hwaccel", "videotoolbox"), flags.join(" ")).toBe(true);
    expect(hasPair(flags, "-hwaccel_output_format", "videotoolbox_vld"), flags.join(" ")).toBe(true);
  });

  it("lets a software MAIN decode use frame threads", () => {
    const flags = decodeFlags(buildLiveFfmpegArgs(liveInput(), false));
    expect(flags, flags.join(" ")).not.toContain("low_delay");
    expect(flags).not.toContain("-hwaccel");
  });

  it("leaves sub args alone, with or without a VideoToolbox grant", () => {
    const sub = liveInput({ inputUrl: SUB_URL, sourceTier: "sub" });
    const plain = buildLiveFfmpegArgs(sub);
    expect(buildLiveFfmpegArgs({ ...sub, hwDecode: "videotoolbox" })).toEqual(plain);
    expect(hasPair(plain, "-flags", "low_delay")).toBe(true);
    expect(plain).not.toContain("-hwaccel");
  });

  it("grants VideoToolbox on macOS only, and ARGUS_LIVE_HWDECODE=0 withdraws it", () => {
    expect(liveHardwareDecode("darwin", {})).toBe("videotoolbox");
    expect(liveHardwareDecode("darwin", { ARGUS_LIVE_HWDECODE: "0" })).toBeUndefined();
    expect(liveHardwareDecode("linux", {})).toBeUndefined();
  });
});

describe("software MAIN decode on a Front R-shaped main", () => {
  const dir = mkdtempSync(join(tmpdir(), "argus-main-decode-"));
  const clip = join(dir, "front-r.mkv");

  beforeAll(() => {
    // A camera encoder, unlike x265's default, does not turn on WPP. Without
    // it, HEVC has no slice threads, so frame threads are the only parallelism.
    // From ffmpeg 8, -fflags nobuffer drops the packets read while probing, and
    // on a file the first of those is the IDR, so the clip needs a second GOP.
    run([
      "-f", "lavfi", "-i", "testsrc2=size=4512x2512:rate=25:duration=3",
      "-vf", "noise=alls=12:allf=t",
      "-c:v", "libx265", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      "-x265-params", "keyint=25:min-keyint=25:scenecut=0:bframes=0:wpp=0:bitrate=8000:vbv-maxrate=8000:vbv-bufsize=16000:log-level=error",
      "-f", "matroska", clip,
    ]);
  }, 120_000);

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(availableParallelism() < 2)("decodes on more than one core", () => {
    const flags = decodeFlags(buildLiveFfmpegArgs(liveInput(), false));
    const result = spawnSync(
      "ffmpeg",
      ["-hide_banner", "-nostats", "-benchmark", ...flags, "-i", clip, "-map", "0:v", "-f", "null", "-"],
      { encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    const bench = result.stderr.match(/utime=([\d.]+)s stime=([\d.]+)s rtime=([\d.]+)s/);
    if (!bench) throw new Error(`no -benchmark line\n${result.stderr}`);
    const pictures = Number([...result.stderr.matchAll(/frame=\s*(\d+)/g)].at(-1)?.[1] ?? 0);
    const cores = (Number(bench[1]) + Number(bench[2])) / Number(bench[3]);
    console.log(`front_r_main_decode flags="${flags.join(" ")}" pictures=${pictures} cores=${cores.toFixed(2)} rtime=${bench[3]}s`);
    expect(pictures, result.stderr).toBeGreaterThanOrEqual(40);
    expect(cores).toBeGreaterThan(1.4);
  }, 60_000);
});

interface Proc extends EventEmitter {
  stderr: PassThrough;
  kill: ReturnType<typeof vi.fn>;
  args: string[];
}

async function fakeDelegate(
  main: Size | null = FRONT_R_MAIN,
  camera: Camera = FRONT_R,
  extra: { encodeFallback?: boolean } = {},
): Promise<{ delegate: ArgusStreamingDelegate; procs: Proc[]; forceStop: ReturnType<typeof vi.fn> }> {
  const procs: Proc[] = [];
  const spawnFn = vi.fn((_bin: string, args: string[]) => {
    const proc = Object.assign(new EventEmitter(), { stderr: new PassThrough(), kill: vi.fn(), args });
    procs.push(proc);
    return proc;
  }) as unknown as typeof spawn;
  const slug = camera.name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const delegate = new ArgusStreamingDelegate(camera.name, `rtsp://127.0.0.1:8554/${slug}-sub`, await cacheWithMain(main, camera), {
    aspect: camera.aspect,
    spawnFn,
    verbose: false,
    includeAudio: false,
    mainStreamUrl: `rtsp://127.0.0.1:8554/${slug}`,
    hardwareDecode: "videotoolbox",
    ...extra,
    ...(camera.sub ? { liveResolution: camera.sub } : {}),
  });
  const forceStop = vi.fn();
  delegate.controller = { forceStopStreamingSession: forceStop } as never;
  return { delegate, procs, forceStop };
}

function frames(proc: Proc, count: number): void {
  proc.stderr.write(`frame=${count}\nfps=30.00\nprogress=continue\n`);
}

const onVideoToolbox = (proc: Proc | undefined): boolean => hasPair(proc?.args ?? [], "-hwaccel", "videotoolbox");

/** The "Measured frames (2026-10-16)" table in docs/camera-health.md. */
function measuredFleet(): (Camera & { main: Size; sub: Size })[] {
  const doc = readFileSync(new URL("../docs/camera-health.md", import.meta.url), "utf8");
  const section = doc.slice(doc.indexOf("## Measured frames")).split(/\n## /)[0]!;
  return [...section.matchAll(/^\| (.+?) \| (\d+)x(\d+)[^|]*\| (\d+)x(\d+)[^|]*\| (16:9|4:3) \|$/gm)].map((row) => ({
    name: row[1]!.replace(/ \(.*\)$/, ""),
    aspect: row[6] as "16:9" | "4:3",
    main: { width: Number(row[2]), height: Number(row[3]) },
    sub: { width: Number(row[4]), height: Number(row[5]) },
  }));
}

describe("which cameras decode on VideoToolbox", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is exactly Backyard Left, Front L and Front R, so a grid runs three VideoToolbox sessions", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const fleet = measuredFleet();
    expect(fleet.map((camera) => camera.name)).toEqual([
      "Garage Door", "Doorbell", "Backyard", "Backyard Right", "Backyard Left", "Front L", "Front R",
    ]);
    const aboveCutoff = fleet
      .filter((camera) => camera.main.width * camera.main.height > SOFTWARE_DECODE_MAX_MAIN_PIXELS)
      .map((camera) => camera.name);
    expect(aboveCutoff).toEqual(["Backyard Left", "Front L", "Front R"]);

    const onPool: string[] = [];
    for (const camera of fleet) {
      const { delegate, procs } = await fakeDelegate(camera.main, camera);
      // A 4:3 camera advertises only 640x480, so its largest ask is a tile.
      const [width, height] = camera.aspect === "4:3" ? [640, 480] : [1280, 720];
      try {
        await prepare(delegate, camera.name);
        await start(delegate, camera.name, width, height);
        if (onVideoToolbox(procs[0])) onPool.push(camera.name);
      } finally {
        stop(delegate, camera.name);
      }
    }
    expect(onPool).toEqual(["Backyard Left", "Front L", "Front R"]);
  });
});

describe("VideoToolbox fallback", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("respawns in software when VideoToolbox sends no picture", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { delegate, procs, forceStop } = await fakeDelegate();
    try {
      await prepare(delegate, "no-picture");
      await start(delegate, "no-picture");
      expect(onVideoToolbox(procs[0])).toBe(true);
      const log = await capture(async () => {
        await vi.advanceTimersByTimeAsync(HW_DECODE_FIRST_FRAME_MS);
      });
      expect(procs[0]!.kill).toHaveBeenCalledWith("SIGKILL");
      expect(procs).toHaveLength(2);
      expect(onVideoToolbox(procs[1])).toBe(false);
      expect(procs[1]!.args.join(" ")).toContain(`-i ${MAIN_URL}`);
      expect(procs[1]!.args.join(" ")).not.toContain("low_delay");
      expect(forceStop).not.toHaveBeenCalled();
      expect(fallbacks(log)).toEqual([{ sessionId: "no-picture", reason: "stall", frames: 0 }]);
    } finally {
      stop(delegate, "no-picture");
    }
  });

  it("respawns in software when VideoToolbox stalls after its first pictures", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { delegate, procs, forceStop } = await fakeDelegate();
    try {
      await prepare(delegate, "stall");
      await start(delegate, "stall");
      frames(procs[0]!, 12);
      await vi.advanceTimersByTimeAsync(1000);
      frames(procs[0]!, 42);
      const log = await capture(async () => {
        await vi.advanceTimersByTimeAsync(HW_DECODE_STALL_MS);
      });
      expect(procs).toHaveLength(2);
      expect(onVideoToolbox(procs[1])).toBe(false);
      expect(forceStop).not.toHaveBeenCalled();
      expect(fallbacks(log)).toEqual([{ sessionId: "stall", reason: "stall", frames: 42 }]);
    } finally {
      stop(delegate, "stall");
    }
  });

  it("respawns in software when VideoToolbox fails to open and ffmpeg decodes on one thread instead", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { delegate, procs, forceStop } = await fakeDelegate();
    try {
      await prepare(delegate, "init");
      await start(delegate, "init");
      const log = await capture(async () => {
        procs[0]!.stderr.write(
          "[hevc @ 0x7f9c1c004a00] Failed setup for format videotoolbox_vld: hwaccel initialisation returned error.\n",
        );
        frames(procs[0]!, 11);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(procs[0]!.kill).toHaveBeenCalledWith("SIGKILL");
      expect(procs).toHaveLength(2);
      expect(onVideoToolbox(procs[1])).toBe(false);
      expect(procs[1]!.args.join(" ")).not.toContain("low_delay");
      expect(forceStop).not.toHaveBeenCalled();
      expect(fallbacks(log)).toEqual([{ sessionId: "init", reason: "init", frames: 0 }]);
      expect(log).not.toContain('"event":"live_session_first_frame"');
    } finally {
      stop(delegate, "init");
    }
  });

  it("keeps a VideoToolbox session that keeps sending pictures", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { delegate, procs } = await fakeDelegate();
    try {
      await prepare(delegate, "steady");
      await start(delegate, "steady");
      for (let second = 1; second <= 20; second += 1) {
        frames(procs[0]!, second * 30);
        await vi.advanceTimersByTimeAsync(1000);
      }
      expect(procs).toHaveLength(1);
      expect(procs[0]!.kill).not.toHaveBeenCalled();
    } finally {
      stop(delegate, "steady");
    }
  });

  it("respawns in software when VideoToolbox exits before its first picture", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { delegate, procs, forceStop } = await fakeDelegate();
    try {
      await prepare(delegate, "exit-early");
      await start(delegate, "exit-early");
      const log = await capture(async () => {
        procs[0]!.emit("exit", 244, null);
      });
      expect(procs).toHaveLength(2);
      expect(onVideoToolbox(procs[1])).toBe(false);
      expect(forceStop).not.toHaveBeenCalled();
      expect(fallbacks(log)).toEqual([{ sessionId: "exit-early", reason: "exit", frames: 0 }]);
    } finally {
      stop(delegate, "exit-early");
    }
  });

  it("tears down as before when a VideoToolbox session exits after pictures", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { delegate, procs, forceStop } = await fakeDelegate();
    try {
      await prepare(delegate, "exit-late");
      await start(delegate, "exit-late");
      frames(procs[0]!, 30);
      procs[0]!.emit("exit", 1, null);
      expect(procs).toHaveLength(1);
      expect(forceStop).toHaveBeenCalledTimes(1);
    } finally {
      stop(delegate, "exit-late");
    }
  });

  it("starts the camera's next MAIN session in software after a fallback", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { delegate, procs } = await fakeDelegate();
    try {
      await prepare(delegate, "first");
      await start(delegate, "first");
      procs[0]!.emit("exit", 244, null);
      stop(delegate, "first");
      await prepare(delegate, "second");
      await start(delegate, "second");
      expect(procs).toHaveLength(3);
      expect(procs[2]!.args.join(" ")).toContain(`-i ${MAIN_URL}`);
      expect(onVideoToolbox(procs[2])).toBe(false);
    } finally {
      stop(delegate, "first");
      stop(delegate, "second");
    }
  });

  it("decodes a 2560x1920 main in software", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { delegate, procs } = await fakeDelegate({ width: 2560, height: 1920 });
    try {
      await prepare(delegate, "direct");
      await start(delegate, "direct");
      expect(procs[0]!.args.join(" ")).toContain(`-i ${MAIN_URL}`);
      expect(onVideoToolbox(procs[0])).toBe(false);
      expect(procs[0]!.args.join(" ")).not.toContain("low_delay");
    } finally {
      stop(delegate, "direct");
    }
  });

  it("decodes MAIN in software until the main poll has a still", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { delegate, procs } = await fakeDelegate(null);
    try {
      await prepare(delegate, "cold");
      await start(delegate, "cold");
      expect(procs[0]!.args.join(" ")).toContain(`-i ${MAIN_URL}`);
      expect(onVideoToolbox(procs[0])).toBe(false);
    } finally {
      stop(delegate, "cold");
    }
  });

  it("decodes tiles in software and grants VideoToolbox on a reconfigure to full screen", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { delegate, procs } = await fakeDelegate();
    try {
      await prepare(delegate, "tile");
      await start(delegate, "tile", 854, 480);
      expect(procs[0]!.args.join(" ")).toContain(`-i ${SUB_URL}`);
      expect(onVideoToolbox(procs[0])).toBe(false);
      await new Promise<void>((resolve) => {
        delegate.handleStreamRequest({
          type: "reconfigure",
          sessionID: "tile",
          video: { width: 1280, height: 720, fps: 30, max_bit_rate: 2000, rtcp_interval: 0.5 },
        } as never, () => resolve());
      });
      expect(procs).toHaveLength(2);
      expect(procs[1]!.args.join(" ")).toContain(`-i ${MAIN_URL}`);
      expect(onVideoToolbox(procs[1])).toBe(true);
    } finally {
      stop(delegate, "tile");
    }
  });
});

describe.skipIf(process.platform === "darwin")("VideoToolbox fallback with a real ffmpeg that has no VideoToolbox", () => {
  const dir = mkdtempSync(join(tmpdir(), "argus-vt-fallback-"));
  const clip = join(dir, "main.mkv");
  let socket: Socket;
  let port: number;

  beforeAll(async () => {
    run([
      "-f", "lavfi", "-i", "testsrc2=size=960x540:rate=25:duration=6",
      "-c:v", "libx265", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      "-x265-params", "keyint=25:min-keyint=25:scenecut=0:bframes=0:log-level=error",
      "-f", "matroska", clip,
    ]);
    socket = createSocket("udp4");
    await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", () => resolve()));
    port = (socket.address() as { port: number }).port;
  }, 60_000);

  afterAll(() => {
    socket.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("streams MAIN video after ffmpeg fails to open VideoToolbox", async () => {
    const spawned: string[][] = [];
    const spawnFn = ((_bin: string, args: string[], options: Parameters<typeof spawn>[2]) => {
      const local = [...args];
      local.splice(local.indexOf("-rtsp_transport"), 2);
      const input = local.indexOf("-i");
      local.splice(input, 2, "-re", "-i", clip);
      spawned.push(args);
      return spawn("ffmpeg", local, options);
    }) as unknown as typeof spawn;
    const delegate = new ArgusStreamingDelegate("Front R", SUB_URL, await cacheWithMain(), {
      aspect: "16:9",
      spawnFn,
      verbose: false,
      includeAudio: false,
      mainStreamUrl: MAIN_URL,
      hardwareDecode: "videotoolbox",
    });
    const forceStop = vi.fn();
    delegate.controller = { forceStopStreamingSession: forceStop } as never;

    let pictures = 0;
    socket.on("message", (packet: Buffer) => {
      const payloadType = packet[1]! & 0x7f;
      if (payloadType >= 72 && payloadType <= 76) return;
      if (packet[1]! & 0x80) pictures += 1;
    });

    const log = await capture(async () => {
      await prepare(delegate, "real", port);
      await start(delegate, "real");
      const deadline = Date.now() + 20_000;
      while (pictures < 30 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      stop(delegate, "real");
    });

    expect(spawned).toHaveLength(2);
    expect(hasPair(spawned[0]!, "-hwaccel", "videotoolbox")).toBe(true);
    expect(hasPair(spawned[1]!, "-hwaccel", "videotoolbox")).toBe(false);
    expect(pictures).toBeGreaterThanOrEqual(30);
    expect(forceStop).not.toHaveBeenCalled();
    expect(fallbacks(log)).toEqual([{ sessionId: "real", reason: "exit", frames: 0 }]);
  }, 60_000);
});

function videoFilterOf(args: string[]): string {
  const at = args.indexOf("-vf");
  if (at < 0) throw new Error("args have no -vf");
  return args[at + 1]!;
}

/** Encoder argv with the per-session -vf removed, so the bench tail can match it. */
function encoderTail(args: string[]): string {
  const start = args.indexOf("-c:v");
  const end = args.indexOf("-payload_type");
  const slice = args.slice(start, end);
  const vf = slice.indexOf("-vf");
  slice.splice(vf, 2);
  return slice.join(" ");
}

function bigMainArgs(source: Size): string[] {
  return buildLiveFfmpegArgs(
    liveInput({
      sourceTier: "main",
      hwDecode: "videotoolbox",
      softwareEncode: "ultrafast",
      sourceSize: source,
      video: { ...liveInput().video, maxBitrateKbps: 2000, level: "3.1" },
    }),
    false,
  );
}

describe("big-main libx264 chain", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("decodes on videotoolbox_vld, scales with scale_vt, and keeps the 1s window inside the asked bitrate", () => {
    const front = bigMainArgs(FRONT_R_MAIN);
    const backyard = bigMainArgs({ width: 3840, height: 2160 });
    for (const args of [front, backyard]) {
      expect(args.join(" "), args.join(" ")).not.toContain("h264_videotoolbox");
      expect(args).not.toContain("-realtime");
      expect(args.filter((arg) => arg === "-r")).toHaveLength(1);
      expect(hasPair(args, "-hwaccel", "videotoolbox")).toBe(true);
      expect(hasPair(args, "-hwaccel_output_format", "videotoolbox_vld")).toBe(true);
      expect(hasPair(args, "-c:v", "libx264")).toBe(true);
      expect(hasPair(args, "-preset", "ultrafast")).toBe(true);
      expect(hasPair(args, "-tune", "zerolatency")).toBe(true);
      expect(hasPair(args, "-profile:v", "baseline")).toBe(true);
      expect(hasPair(args, "-level", "3.1")).toBe(true);
      expect(hasPair(args, "-pix_fmt", "yuv420p")).toBe(true);
      expect(hasPair(args, "-color_range", "tv")).toBe(true);
      expect(hasPair(args, "-bf", "0")).toBe(true);
      expect(hasPair(args, "-r", "30")).toBe(true);
      expect(hasPair(args, "-g", "120")).toBe(true);
      expect(hasPair(args, "-keyint_min", "60")).toBe(true);
      expect(hasPair(args, "-force_key_frames", "expr:eq(t,0)+gte(t,n_forced*2)")).toBe(true);
      expect(args).toContain("dump_extra=freq=keyframe");
      expect(hasPair(args, "-b:v", "1600k")).toBe(true);
      expect(hasPair(args, "-maxrate", "1600k")).toBe(true);
      expect(hasPair(args, "-bufsize", "400k")).toBe(true);
      expect(1600 + 400).toBeLessThanOrEqual(2000);
      expect(videoFilterOf(args).startsWith(`${MAIN_KEYFRAME_GATE},${MAIN_CLOCK_START},`)).toBe(true);
    }
    expect(videoFilterOf(front)).toContain("scale_vt=w=1280:h=712,hwdownload,format=nv12,pad=1280:720:(ow-iw)/2:(oh-ih)/2,format=yuv420p");
    expect(videoFilterOf(backyard)).toContain("scale_vt=w=1280:h=720,hwdownload,format=nv12,pad=1280:720:(ow-iw)/2:(oh-ih)/2,format=yuv420p");
  });

  it("uses CPU scale and the same rate math when VideoToolbox decode is off", () => {
    const args = buildLiveFfmpegArgs(
      liveInput({
        sourceTier: "main",
        softwareEncode: "ultrafast",
        video: { ...liveInput().video, maxBitrateKbps: 2000, level: "3.1" },
      }),
      false,
    );
    expect(args.join(" ")).not.toContain("h264_videotoolbox");
    expect(args).not.toContain("scale_vt");
    expect(args).not.toContain("-hwaccel");
    expect(videoFilterOf(args)).toContain("scale=1280:720:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=1280:720:(ow-iw)/2:(oh-ih)/2");
    expect(hasPair(args, "-preset", "ultrafast")).toBe(true);
    expect(hasPair(args, "-profile:v", "baseline")).toBe(true);
    expect(hasPair(args, "-bf", "0")).toBe(true);
    expect(hasPair(args, "-b:v", "1600k")).toBe(true);
    expect(hasPair(args, "-maxrate", "1600k")).toBe(true);
    expect(hasPair(args, "-bufsize", "400k")).toBe(true);
    expect(1600 + 400).toBeLessThanOrEqual(2000);
  });

  it("leaves a sub and a smaller main on the previous rate", () => {
    const sub = buildLiveFfmpegArgs(liveInput({ inputUrl: SUB_URL, sourceTier: "sub" }));
    expect(sub.join(" ")).toContain("-c:v libx264");
    expect(sub.join(" ")).not.toContain("h264_videotoolbox");
    expect(hasPair(sub, "-b:v", "2000k")).toBe(true);
    expect(hasPair(sub, "-maxrate", "2000k")).toBe(true);
    expect(hasPair(sub, "-bufsize", "4000k")).toBe(true);
    const plain = buildLiveFfmpegArgs(liveInput({ sourceTier: "main" }), false);
    expect(plain.join(" ")).toContain("-preset faster");
    expect(hasPair(plain, "-bufsize", "4000k")).toBe(true);
    expect(plain.join(" ")).not.toContain("h264_videotoolbox");
  });

  it("selects the chain only for Backyard Left, Front L and Front R", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const encoded: string[] = [];
    for (const camera of measuredFleet()) {
      const { delegate, procs } = await fakeDelegate(camera.main, camera, { encodeFallback: true });
      await prepare(delegate, camera.name);
      await start(delegate, camera.name, camera.aspect === "16:9" ? 1280 : 640, camera.aspect === "16:9" ? 720 : 480);
      const args = procs[0]?.args ?? [];
      expect(args.join(" "), camera.name).not.toContain("h264_videotoolbox");
      if (args.join(" ").includes("scale_vt=") && hasPair(args, "-preset", "ultrafast")) encoded.push(camera.name);
      stop(delegate, camera.name);
    }
    expect(encoded).toEqual(["Backyard Left", "Front L", "Front R"]);
  });

  it("respawns a failed VideoToolbox decode on CPU scale with the same rate math", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { delegate, procs, forceStop } = await fakeDelegate(FRONT_R_MAIN, FRONT_R, { encodeFallback: true });
    try {
      await prepare(delegate, "sw-decode");
      await start(delegate, "sw-decode");
      expect(videoFilterOf(procs[0]!.args)).toContain("scale_vt=w=1280:h=712");
      expect(hasPair(procs[0]!.args, "-hwaccel_output_format", "videotoolbox_vld")).toBe(true);
      procs[0]!.stderr.write("Failed setup for format videotoolbox_vld: hwaccel initialisation returned error.\n");
      await vi.advanceTimersByTimeAsync(0);
      expect(procs).toHaveLength(2);
      expect(procs[1]!.args.join(" ")).not.toContain("h264_videotoolbox");
      expect(procs[1]!.args).not.toContain("scale_vt");
      expect(procs[1]!.args).not.toContain("-hwaccel");
      expect(videoFilterOf(procs[1]!.args)).toContain("scale=1280:720:force_original_aspect_ratio=decrease");
      expect(hasPair(procs[1]!.args, "-preset", "ultrafast")).toBe(true);
      expect(hasPair(procs[1]!.args, "-b:v", "1600k")).toBe(true);
      expect(hasPair(procs[1]!.args, "-maxrate", "1600k")).toBe(true);
      expect(hasPair(procs[1]!.args, "-bufsize", "400k")).toBe(true);
      expect(forceStop).not.toHaveBeenCalled();
    } finally {
      stop(delegate, "sw-decode");
    }
  });

  it("copies the live encoder tail into the Mini bench", () => {
    const script = readFileSync(new URL("../scripts/mini-live-bench.sh", import.meta.url), "utf8");
    const session = buildLiveFfmpegArgs(
      liveInput({
        sourceTier: "main",
        hwDecode: "videotoolbox",
        softwareEncode: "ultrafast",
        sourceSize: FRONT_R_MAIN,
        video: { ...liveInput().video, maxBitrateKbps: 2000, level: "4.0" },
      }),
      false,
    );
    expect(script).toContain(encoderTail(session));
    expect(script).toContain(`${MAIN_KEYFRAME_GATE},${MAIN_CLOCK_START}`);
    expect(script).toContain(",scale_vt=w=%s:h=%s,hwdownload,format=nv12,pad=1280:720:(ow-iw)/2:(oh-ih)/2,format=yuv420p");
    expect(script).toContain("VTDEC='-flags low_delay -hwaccel videotoolbox -hwaccel_output_format videotoolbox_vld'");
    expect(script).toContain("-benchmark $3 -i");
    expect(hasPair(session, "-flags", "low_delay")).toBe(true);
    expect(session.indexOf("-flags")).toBeLessThan(session.indexOf("-i"));
    expect(script).toContain("videotoolbox_vld");
    expect(script).toContain("scale_vt=w=");
    expect(script).toContain("pr60_live_full_chain");
    expect(script).toContain("concurrent_live_full_chain");
    expect(script).toContain("pr60_live_software_decode_full_chain");
    expect(script).not.toContain("h264_videotoolbox");
    expect(script).not.toContain("-realtime 1");
    expect(script).toContain("-preset faster");
  });

  it("rounds an odd fitted edge down to even", () => {
    expect(fitEvenInside({ width: 1280, height: 713 }, { width: 1280, height: 720 })).toEqual({ width: 1280, height: 712 });
  });
});
