import { spawn, spawnSync } from "node:child_process";
import { createSocket, type Socket } from "node:dgram";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AudioStreamingCodecType } from "hap-nodejs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildLiveFfmpegArgs, type LiveFfmpegInput } from "../src/homekit.js";
import { sliceAfterFirstVcl } from "./helpers/annexb.js";

const RATE = 25;
const NVR_GOP_SECONDS = 4;
/** Source seconds after the first keyframe. */
const TAIL_SECONDS = 3;
const OUTPUT_FPS = 30;
const RTP_CLOCK_KHZ = 90;
/** A filler burst puts the first picture's whole keyframe wait into the first second. */
const FIRST_SECOND_MAX_FRAMES = OUTPUT_FPS * 1.5;
/** The join lands one frame after a keyframe, so the wait is a whole GOP, about 4000 ms. */
const MAX_LEAD_MS = 1000;

interface Frame {
  atMs: number;
  ts: number;
}

interface Session {
  firstPacketMs: number;
  frames: Frame[];
}

function run(args: string[]): void {
  const result = spawnSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args], { encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`ffmpeg exited ${result.status}\n${result.stderr}`);
}

async function bind(): Promise<{ socket: Socket; port: number }> {
  const socket = createSocket("udp4");
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", () => resolve()));
  return { socket, port: (socket.address() as { port: number }).port };
}

function liveInput(videoPort: number, audioPort: number): LiveFfmpegInput {
  return {
    inputUrl: "pipe:0",
    sourceTier: "main",
    targetAddress: "127.0.0.1",
    videoMode: "transcode",
    aspect: "16:9",
    video: {
      port: videoPort,
      localRtcpPort: videoPort,
      ssrc: 1,
      payloadType: 99,
      maxBitrateKbps: 2000,
      fps: OUTPUT_FPS,
      width: 1280,
      height: 720,
      mtu: 1378,
      profile: "baseline",
      level: "3.1",
      srtpParams: Buffer.alloc(30, 7).toString("base64"),
    },
    audio: {
      port: audioPort,
      localRtcpPort: audioPort,
      ssrc: 2,
      payloadType: 110,
      codec: AudioStreamingCodecType.OPUS,
      sampleRateKhz: 24,
      maxBitrateKbps: 24,
      srtpParams: Buffer.alloc(30, 9).toString("base64"),
    },
  };
}

/**
 * Serve's live args with audio, fed like the go2rtc restream: a second ffmpeg
 * plays the joined file in real time into the session's stdin.
 */
async function sendJoinedMain(file: string): Promise<Session> {
  const video = await bind();
  const audio = await bind();
  const args = buildLiveFfmpegArgs(liveInput(video.port, audio.port));
  args.splice(args.indexOf("-rtsp_transport"), 2);
  args.splice(args.indexOf("-i"), 0, "-f", "matroska");

  const frames: Frame[] = [];
  video.socket.on("message", (packet: Buffer) => {
    const marker = packet[1]! & 0x80;
    const payloadType = packet[1]! & 0x7f;
    if (payloadType >= 72 && payloadType <= 76) return;
    if (marker) frames.push({ atMs: performance.now(), ts: packet.readUInt32BE(4) });
  });

  const started = performance.now();
  const session = spawn("ffmpeg", args, { stdio: ["pipe", "ignore", "ignore"] });
  session.stdin.on("error", () => {});
  const player = spawn(
    "ffmpeg",
    ["-hide_banner", "-loglevel", "error", "-re", "-i", file, "-map", "0", "-c", "copy", "-copyinkf", "-f", "matroska", "-live", "1", "pipe:1"],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  player.stdout.pipe(session.stdin);

  try {
    await new Promise<void>((resolve) => {
      const cap = setTimeout(resolve, 20_000);
      player.once("exit", () => {
        clearTimeout(cap);
        setTimeout(resolve, 500);
      });
    });
    const first = frames[0];
    if (!first) throw new Error("no MAIN video frame reached the socket");
    return { firstPacketMs: first.atMs - started, frames };
  } finally {
    player.kill("SIGKILL");
    session.kill("SIGKILL");
    video.socket.close();
    audio.socket.close();
  }
}

describe("Front R main clock with audio", () => {
  const dir = mkdtempSync(join(tmpdir(), "argus-nvr-clock-"));
  let session: Session;
  let maxLeadMs: number;
  let firstSecondFrames: number;
  let detail: string;

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  beforeAll(async () => {
    const keyint = String(RATE * NVR_GOP_SECONDS);
    const seconds = String(NVR_GOP_SECONDS + TAIL_SECONDS);
    const main = join(dir, "front-r.hevc");
    const joinedMain = join(dir, "front-r-joined.hevc");
    const joined = join(dir, "front-r-joined.mkv");
    run([
      "-f", "lavfi", "-i", `testsrc2=size=4512x2512:rate=${RATE}:duration=${seconds}`,
      "-vf", "noise=alls=12:allf=t",
      "-c:v", "libx265", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      "-x265-params", `keyint=${keyint}:min-keyint=${keyint}:scenecut=0:bframes=0:open-gop=0:repeat-headers=1:bitrate=8000:vbv-maxrate=8000:vbv-bufsize=16000:log-level=error`,
      "-f", "hevc", main,
    ]);
    writeFileSync(joinedMain, sliceAfterFirstVcl(readFileSync(main), "hevc"));
    // Every NVR stream carries AAC-LC 16k (docs/camera-health.md). With a
    // video-only input ffmpeg does not duplicate frames to fill the start.
    // No -shortest: on a file this short it moves every audio packet to the
    // end, and the player then holds all of it until EOF.
    run([
      "-f", "hevc", "-r", String(RATE), "-i", joinedMain,
      "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=16000:duration=${seconds}`,
      "-map", "0:v", "-map", "1:a",
      "-c:v", "copy", "-copyinkf",
      "-c:a", "aac", "-ac", "1", "-b:a", "32k",
      "-f", "matroska", joined,
    ]);

    session = await sendJoinedMain(joined);
    const first = session.frames[0]!;
    const leads = session.frames.map((frame) => ((frame.ts - first.ts) >>> 0) / RTP_CLOCK_KHZ - (frame.atMs - first.atMs));
    maxLeadMs = Math.max(...leads);
    firstSecondFrames = session.frames.filter((frame) => frame.atMs - first.atMs < 1000).length;
    detail =
      `first_packet_ms=${Math.round(session.firstPacketMs)} max_lead_ms=${Math.round(maxLeadMs)} ` +
      `first_second_frames=${firstSecondFrames} frames=${session.frames.length}`;
    console.log(`front_r_main_clock ${detail}`);
  }, 120_000);

  it("delivers MAIN video after the 4s keyframe wait", () => {
    expect(session.frames.length, detail).toBeGreaterThan(OUTPUT_FPS * 2);
  });

  it("starts the video RTP clock at the first picture it sends", () => {
    expect(maxLeadMs, detail).toBeLessThan(MAX_LEAD_MS);
  });

  it("sends the first second at the output frame rate, not a burst of filler frames", () => {
    expect(firstSecondFrames, detail).toBeLessThanOrEqual(FIRST_SECOND_MAX_FRAMES);
  });
});
