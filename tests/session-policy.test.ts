import { describe, expect, it } from "vitest";

import { SessionPolicyEngine, type PolicyEngineConfig } from "../src/homekit/session-policy.js";

const SUB = "rtsp://127.0.0.1:8554/backyard-left-sub";
const MAIN = "rtsp://127.0.0.1:8554/backyard-left";

function engine(overrides: Partial<PolicyEngineConfig> = {}): SessionPolicyEngine {
  return new SessionPolicyEngine({
    capWidth: 854,
    subStreamUrl: SUB,
    videoMode: "transcode",
    bitrateFloors: true,
    hubAddresses: [],
    ...overrides,
  });
}

function ask(width: number, height: number) {
  return { width, height, fps: 30, bitrateKbps: 299, controllerAddress: "192.168.1.50" };
}

describe("SessionPolicyEngine.plan", () => {
  it("serves a 1280x720 ask from MAIN at 2000k under an 854 cap", () => {
    const { policy } = engine({ mainStreamUrl: MAIN }).plan(ask(1280, 720));
    expect(policy.source).toEqual({ streamUrl: MAIN, tier: "main" });
    expect(policy.encode.bitrateKbps).toBe(2000);
  });

  it.each([
    [1280, 720, 2000],
    [1920, 1080, 3000],
  ])("floors a %ix%i ask to %ik when the cap shrinks the sub encode to 854x480", (width, height, floor) => {
    const { policy } = engine().plan(ask(width, height));
    expect(policy.source).toEqual({ streamUrl: SUB, tier: "sub" });
    expect(policy.encode).toMatchObject({ width: 854, height: 480, bitrateKbps: floor });
  });

  it("floors an 854x480 tile ask to 600k on the sub", () => {
    const { policy } = engine({ mainStreamUrl: MAIN }).plan(ask(854, 480));
    expect(policy.source).toEqual({ streamUrl: SUB, tier: "sub" });
    expect(policy.encode).toMatchObject({ width: 854, height: 480, bitrateKbps: 600 });
  });
});
