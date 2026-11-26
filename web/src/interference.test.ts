import { describe, expect, it } from "vitest";
import { detectInterference } from "./interference";
import { Store } from "./model/store";
import { CHF, type ChannelMetrics, type Profile } from "./proto/frames";

const profile = {
  name: "test",
  channels: [{ id: 0, name: "R1", khz: 5658000 }],
} as Profile;

const metrics = (overrides: Partial<ChannelMetrics> = {}): ChannelMetrics => ({
  id: 0,
  flags: CHF.SIGNAL,
  rssi: -70,
  rssiEma: -70,
  floor: -100,
  snr: 30,
  clearFloor: null,
  peak: -60,
  peakOffHz: 0,
  centroidOffHz: 500000,
  obwLoHz: -4000000,
  obwHiHz: 4000000,
  ...overrides,
});

function storeWith(latest: ChannelMetrics) {
  const store = new Store();
  store.setProfile(profile);
  store.channels[0].latest = latest;
  return store;
}

describe("detectInterference", () => {
  it("does not flag an unoccupied channel from stale spectral metrics", () => {
    expect(detectInterference(storeWith(metrics({ flags: 0 }))).size).toBe(0);
  });

  it("requires a valid centroid before using OBW or centroid offset", () => {
    const result = detectInterference(storeWith(metrics({
      flags: CHF.SIGNAL | CHF.NO_CENTROID,
      peak: -95,
    })));
    expect(result.size).toBe(0);
  });

  it("still reports a strong peak on an occupied channel", () => {
    const result = detectInterference(storeWith(metrics()));
    expect(result.get(0)?.reasons).toContain("peak+40dB above floor");
    expect(result.get(0)?.reasons).toContain("OBW 1.6× nominal");
  });
});
