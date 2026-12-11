import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { networkInterfaces } from "node:os";
import { AudioStreamingCodecType } from "hap-nodejs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { socketTypes } = vi.hoisted(() => ({ socketTypes: [] as string[] }));

vi.mock("node:dgram", async () => {
  const actual = await vi.importActual<typeof import("node:dgram")>("node:dgram");
  const createSocket = ((type: "udp4" | "udp6") => {
    socketTypes.push(type);
    return actual.createSocket(type);
  }) as typeof actual.createSocket;
  return { ...actual, createSocket };
});

import { parseArgusConfig } from "../src/config.js";
import {
  ArgusStreamingDelegate,
  buildLiveFfmpegArgs,
  type LiveFfmpegInput,
} from "../src/homekit.js";
import { SnapshotCache } from "../src/snapshot-cache.js";

const HUB = "10.0.0.15";
const GLOBAL_V6 = "2001:db8::abcd";

function liveInput(overrides: Partial<LiveFfmpegInput> = {}): LiveFfmpegInput {
  const input: LiveFfmpegInput = {
    inputUrl: "rtsp://127.0.0.1:8554/backyard-left-sub",
    targetAddress: "192.168.1.50",
    videoMode: "transcode",
    aspect: "16:9",
    video: {
      port: 50000,
      localRtcpPort: 60000,
      ssrc: 1,
      payloadType: 99,
      maxBitrateKbps: 132,
      fps: 15,
      width: 854,
      height: 480,
      mtu: 1378,
      profile: "baseline",
      level: "3.1",
      srtpParams: "VIDEOKEY==",
    },
    audio: {
      port: 50002,
      localRtcpPort: 60002,
      ssrc: 2,
      payloadType: 110,
      codec: AudioStreamingCodecType.OPUS,
      sampleRateKhz: 24,
      maxBitrateKbps: 24,
      srtpParams: "AUDIOKEY==",
    },
  };
  if (overrides.targetAddress !== undefined) input.targetAddress = overrides.targetAddress;
  if (overrides.localAddress !== undefined) input.localAddress = overrides.localAddress;
  if (overrides.addressFamily !== undefined) input.addressFamily = overrides.addressFamily;
  if (overrides.vbvCeiling !== undefined) input.vbvCeiling = overrides.vbvCeiling;
  if (overrides.video !== undefined) input.video = { ...input.video, ...overrides.video };
  if (overrides.audio !== undefined) input.audio = { ...input.audio, ...overrides.audio };
  return input;
}

function videoUrl(args: string[]): string {
  const url = args.find((arg) => arg.startsWith("srtp://") && arg.includes(":50000?"));
  if (url === undefined) throw new Error(`no video srtp url in ${args.join(" ")}`);
  return url;
}

function cacheWith(jpeg: Buffer): SnapshotCache {
  const config = parseArgusConfig({
    cameras: [{
      name: "Backyard Left",
      aspect: "16:9",
      host: "10.0.0.5",
      channel: 0,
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
  const fetchFn = (async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => jpeg.buffer.slice(jpeg.byteOffset, jpeg.byteOffset + jpeg.byteLength),
  })) as unknown as typeof fetch;
  return new SnapshotCache(config, { fetch: fetchFn });
}

function fakeSpawn(): typeof import("node:child_process").spawn {
  return vi.fn(() => Object.assign(new EventEmitter(), { kill: vi.fn() })) as unknown as typeof import("node:child_process").spawn;
}

function srtpMaterial(): { key: Buffer; salt: Buffer; secret: string } {
  const key = Buffer.alloc(16, 0x11);
  const salt = Buffer.alloc(14, 0x22);
  return { key, salt, secret: Buffer.concat([key, salt]).toString("base64") };
}

async function prepareAndStart(
  delegate: ArgusStreamingDelegate,
  options: {
    sessionID: string;
    targetAddress: string;
    addressVersion?: "ipv4" | "ipv6";
    width: number;
    height: number;
    maxBitrate: number;
    mtu: number;
  },
): Promise<string[]> {
  const { key, salt } = srtpMaterial();
  await new Promise<void>((resolve, reject) => {
    delegate.prepareStream(
      {
        sessionID: options.sessionID,
        targetAddress: options.targetAddress,
        addressVersion: options.addressVersion ?? "ipv4",
        video: { port: 50000, srtp_key: key, srtp_salt: salt },
        audio: { port: 50002, srtp_key: key, srtp_salt: salt },
      } as never,
      (error) => (error ? reject(error) : resolve()),
    );
  });
  await new Promise<void>((resolve, reject) => {
    delegate.handleStreamRequest(
      {
        type: "start",
        sessionID: options.sessionID,
        video: {
          pt: 99,
          max_bit_rate: options.maxBitrate,
          fps: 15,
          width: options.width,
          height: options.height,
          mtu: options.mtu,
          profile: 0,
          level: 0,
        },
        audio: { pt: 110, sample_rate: 24, max_bit_rate: 24, codec: AudioStreamingCodecType.OPUS },
      } as never,
      (error) => (error ? reject(error) : resolve()),
    );
  });
  const spawnFn = (delegate as unknown as { spawnFn: { mock: { calls: [string, string[]][] } } }).spawnFn;
  return spawnFn.mock.calls[0]![1];
}

function stderrLines(): { text: () => string; restore: () => void } {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    chunks.push(String(chunk));
    return true;
  });
  return {
    text: () => chunks.join(""),
    restore: () => spy.mockRestore(),
  };
}

function lineWith(text: string, marker: string): string {
  const found = text.split("\n").find((entry) => entry.includes(marker));
  expect(found, text).toBeDefined();
  return found ?? "";
}

function ffmpegOnPath(): boolean {
  const probe = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" });
  return probe.error === undefined && probe.status === 0;
}

function linkLocalOnThisHost(): { host: string; zone: string } | undefined {
  for (const [zone, addresses] of Object.entries(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === "IPv6" && address.address.toLowerCase().startsWith("fe80:")) {
        const host = address.address.split("%")[0];
        if (host) return { host, zone };
      }
    }
  }
  return undefined;
}

function ffmpegAccepts(url: string): { status: number | null; stderr: string } {
  const params = Buffer.alloc(30, 7).toString("base64");
  const result = spawnSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostdin",
      "-f", "lavfi",
      "-i", "sine=frequency=440:sample_rate=8000:duration=0.2",
      "-c:a", "pcm_mulaw",
      "-f", "rtp",
      "-srtp_out_suite", "AES_CM_128_HMAC_SHA1_80",
      "-srtp_out_params", params,
      url,
    ],
    { encoding: "utf8", timeout: 8000 },
  );
  return { status: result.status, stderr: result.stderr ?? "" };
}

describe("cellular quick view", () => {
  const previousHubs = process.env.ARGUS_HUB_ADDRESSES;

  beforeEach(() => {
    socketTypes.length = 0;
  });

  afterEach(() => {
    if (previousHubs === undefined) delete process.env.ARGUS_HUB_ADDRESSES;
    else process.env.ARGUS_HUB_ADDRESSES = previousHubs;
  });

  it("brackets a global IPv6 target and sets pkt_size from MTU 1228", () => {
    const args = buildLiveFfmpegArgs(liveInput({
      targetAddress: GLOBAL_V6,
      addressFamily: "ipv6",
      localAddress: "10.0.0.8",
      video: { ...liveInput().video, mtu: 1228, maxBitrateKbps: 132 },
    }));
    expect(videoUrl(args)).toBe(`srtp://[${GLOBAL_V6}]:50000?rtcpport=50000&pkt_size=1166`);
    expect(args.join(" ")).toContain(`srtp://[${GLOBAL_V6}]:50002?rtcpport=50002&pkt_size=188`);
    expect(args.join(" ")).not.toContain("localaddr=");
    expect(args.join(" ")).not.toContain("pkt_size=1316");
  });

  it("ffmpeg accepts the link-local SRTP URL it builds", (ctx) => {
    if (!ffmpegOnPath()) {
      ctx.skip("ffmpeg is not on PATH");
      return;
    }
    const link = linkLocalOnThisHost();
    expect(link, "no fe80 address on this host").toBeDefined();
    if (!link) return;

    const fromRaw = videoUrl(buildLiveFfmpegArgs(liveInput({
      targetAddress: `${link.host}%${link.zone}`,
      addressFamily: "ipv6",
      video: { ...liveInput().video, mtu: 1228 },
    })));
    const fromEncoded = videoUrl(buildLiveFfmpegArgs(liveInput({
      targetAddress: `${link.host}%25${link.zone}`,
      addressFamily: "ipv6",
      video: { ...liveInput().video, mtu: 1228 },
    })));

    for (const url of [fromRaw, fromEncoded]) {
      expect(url).toContain(`%${link.zone}`);
      expect(url).not.toContain("%25");
      expect(url).toContain("pkt_size=1166");
      const opened = ffmpegAccepts(url);
      expect(opened.status, opened.stderr).toBe(0);
      expect(opened.stderr).not.toContain("Error opening output");
    }
  });

  it("masks an IPv4-mapped IPv6 target to the last octet", async () => {
    const logs = stderrLines();
    const delegate = new ArgusStreamingDelegate(
      "Backyard Left",
      "rtsp://127.0.0.1:8554/backyard-left-sub",
      cacheWith(Buffer.from([0xff, 0xd8])),
      { aspect: "16:9", spawnFn: fakeSpawn() },
    );
    try {
      await prepareAndStart(delegate, {
        sessionID: "mapped-1",
        targetAddress: "::ffff:10.0.0.15",
        addressVersion: "ipv6",
        width: 854,
        height: 480,
        maxBitrate: 132,
        mtu: 1228,
      });
      const setup = lineWith(logs.text(), "session setup");
      expect(setup).toContain("target=x.x.x.15");
      expect(setup).not.toContain("10.0.0.15");
      expect(setup).not.toContain("::ffff");
    } finally {
      delegate.handleStreamRequest({ type: "stop", sessionID: "mapped-1" } as never, () => {});
      logs.restore();
    }
  });

  it("keeps pkt_size 1316 when the negotiated MTU is 1378", () => {
    const args = buildLiveFfmpegArgs(liveInput({
      addressFamily: "ipv4",
      localAddress: "10.0.0.8",
      video: { ...liveInput().video, mtu: 1378 },
    }));
    expect(videoUrl(args)).toBe("srtp://192.168.1.50:50000?rtcpport=50000&pkt_size=1316&localaddr=10.0.0.8");
  });

  it("opens the return RTCP sockets as udp6 and logs one masked setup line", async () => {
    const logs = stderrLines();
    const delegate = new ArgusStreamingDelegate(
      "Backyard Left",
      "rtsp://127.0.0.1:8554/backyard-left-sub",
      cacheWith(Buffer.from([0xff, 0xd8])),
      { aspect: "16:9", spawnFn: fakeSpawn() },
    );
    try {
      const args = await prepareAndStart(delegate, {
        sessionID: "sess-hidden",
        targetAddress: GLOBAL_V6,
        addressVersion: "ipv6",
        width: 854,
        height: 480,
        maxBitrate: 132,
        mtu: 1228,
      });
      expect(socketTypes).toEqual(["udp6", "udp6", "udp6", "udp6"]);
      expect(videoUrl(args)).toBe(`srtp://[${GLOBAL_V6}]:50000?rtcpport=50000&pkt_size=1166`);
      const setup = lineWith(logs.text(), "session setup");
      expect(setup).toContain("camera=Backyard Left");
      expect(setup).toContain("family=ipv6");
      expect(setup).toContain("mtu=1228");
      expect(setup).toContain("asked=854x480@132k");
      expect(setup).toContain("target=abcd");
      expect(setup).not.toContain(GLOBAL_V6);
      expect(setup).not.toContain("sess-hidden");
      expect(setup).not.toContain(srtpMaterial().secret);
      expect(setup).not.toContain("123-45-678");
    } finally {
      delegate.handleStreamRequest({ type: "stop", sessionID: "sess-hidden" } as never, () => {});
      logs.restore();
    }
  });

  it("serves a hub-listed ask under the VBV ceiling and leaves the tile preset", async () => {
    process.env.ARGUS_HUB_ADDRESSES = HUB;
    const logs = stderrLines();
    const delegate = new ArgusStreamingDelegate(
      "Backyard Left",
      "rtsp://127.0.0.1:8554/backyard-left-sub",
      cacheWith(Buffer.from([0xff, 0xd8])),
      { aspect: "16:9", spawnFn: fakeSpawn() },
    );
    try {
      const args = await prepareAndStart(delegate, {
        sessionID: "hub-1",
        targetAddress: HUB,
        width: 854,
        height: 480,
        maxBitrate: 132,
        mtu: 1228,
      });
      const joined = args.join(" ");
      expect(joined).toContain("-b:v 105k");
      expect(joined).toContain("-maxrate 105k");
      expect(joined).toContain("-bufsize 27k");
      expect(joined).not.toContain("-b:v 600k");
      expect(joined).not.toContain("-b:v 132k");
      expect(joined).toContain("-preset veryfast");
      expect(joined).toContain("-profile:v baseline");
      expect(joined).toContain("-bf 0");
      expect(joined).toContain("force_key_frames expr:eq(t,0)+gte(t,n_forced*1)");
      expect(joined).not.toContain("intra-refresh");
      expect(videoUrl(args)).toContain("pkt_size=1166");
      const setup = lineWith(logs.text(), "session setup");
      expect(setup).toContain("asked=854x480@132k");
      expect(setup).toContain("hub relay passthrough");
      expect(setup).toContain("target=x.x.x.15");
      expect(setup).not.toContain(HUB);
      const negotiated = lineWith(logs.text(), "HomeKit negotiated video:");
      expect(negotiated).toContain("asked=132k serving=132k");
    } finally {
      delegate.handleStreamRequest({ type: "stop", sessionID: "hub-1" } as never, () => {});
      logs.restore();
    }
  });

  it("still floors a LAN tile and opens udp4 sockets", async () => {
    delete process.env.ARGUS_HUB_ADDRESSES;
    const delegate = new ArgusStreamingDelegate(
      "Backyard Left",
      "rtsp://127.0.0.1:8554/backyard-left-sub",
      cacheWith(Buffer.from([0xff, 0xd8])),
      { aspect: "16:9", spawnFn: fakeSpawn() },
    );
    try {
      const args = await prepareAndStart(delegate, {
        sessionID: "lan-1",
        targetAddress: "192.168.1.50",
        addressVersion: "ipv4",
        width: 854,
        height: 480,
        maxBitrate: 132,
        mtu: 1378,
      });
      const joined = args.join(" ");
      expect(joined).toContain("-b:v 600k");
      expect(joined).toContain("-bufsize 1200k");
      expect(joined).toContain("-maxrate 600k");
      expect(joined).toContain("-preset veryfast");
      expect(joined).not.toContain("-b:v 105k");
      expect(videoUrl(args)).toBe("srtp://192.168.1.50:50000?rtcpport=50000&pkt_size=1316");
      expect(socketTypes).toEqual(["udp4", "udp4", "udp4", "udp4"]);
    } finally {
      delegate.handleStreamRequest({ type: "stop", sessionID: "lan-1" } as never, () => {});
    }
  });

  it("logs one snapshot line with size, duration, and bytes", async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xaa, 0xbb]);
    const delegate = new ArgusStreamingDelegate(
      "Backyard Left",
      "rtsp://127.0.0.1:8554/backyard-left-sub",
      cacheWith(jpeg),
      { aspect: "16:9" },
    );
    const logs = stderrLines();
    try {
      const buffer = await new Promise<Buffer>((resolve, reject) => {
        delegate.handleSnapshotRequest({ width: 320, height: 180 } as never, (error, data) => {
          if (error || !data) reject(error ?? new Error("no data"));
          else resolve(data);
        });
      });
      expect(buffer.length).toBe(jpeg.length);
      const snapshot = lineWith(logs.text(), "snapshot camera=");
      expect(snapshot).toMatch(/snapshot camera=Backyard Left size=320x180 duration=\d+ms bytes=6/);
      expect(snapshot).not.toContain("123-45-678");
    } finally {
      logs.restore();
    }
  });

  it("logs a snapshot line when the snapshot fails", async () => {
    const delegate = new ArgusStreamingDelegate(
      "Missing Cam",
      "rtsp://127.0.0.1:8554/missing-sub",
      cacheWith(Buffer.from([0xff, 0xd8])),
      { aspect: "16:9" },
    );
    const logs = stderrLines();
    try {
      const error = await new Promise<unknown>((resolve) => {
        delegate.handleSnapshotRequest({ width: 640, height: 480 } as never, (err) => resolve(err));
      });
      expect(error).toBeInstanceOf(Error);
      const snapshot = lineWith(logs.text(), "snapshot camera=");
      expect(snapshot).toMatch(/snapshot camera=Missing Cam size=640x480 duration=\d+ms bytes=0/);
    } finally {
      logs.restore();
    }
  });
});
