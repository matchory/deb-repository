import { describe, expect, it } from "vitest";
import { compareVersions, upstreamVersion, withoutEpoch } from "../src/version";

describe("compareVersions", () => {
  it.each([
    ["1.9", "1.10"],
    ["1.0~rc1", "1.0"],
    ["1.0~~", "1.0~"],
    ["2.0", "1:0.1"],
    ["1.0-1", "1.0-2"],
    ["1.0", "1.0-1"],
    ["1.0a", "1.0+"],
    ["1.0", "1.0a"],
    ["1.0-1~ubuntu24.04", "1.0-1"],
    ["1.0-9", "1.0-10"],
    ["2.0~1", "2.0~rc1"],
    ["1.0+1", "1.0+b1"],
  ])("%s < %s", (a, b) => {
    expect(compareVersions(a, b)).toBe(-1);
    expect(compareVersions(b, a)).toBe(1);
  });

  it.each([
    ["1.1", "1.a"],
    ["1.1", "1.+"],
  ])("%s < %s", (a, b) => {
    expect(compareVersions(a, b)).toBe(-1);
    expect(compareVersions(b, a)).toBe(1);
  });

  it("treats equal and zero-padded versions as equal", () => {
    expect(compareVersions("1.0-1", "1.0-1")).toBe(0);
    expect(compareVersions("1.01", "1.1")).toBe(0);
    expect(compareVersions("0:1.0", "1.0")).toBe(0);
  });
});

describe("upstreamVersion", () => {
  it("drops epoch, Debian revision and everything from the first ~", () => {
    expect(upstreamVersion("0.1.1~ubuntu24.04")).toBe("0.1.1");
    expect(upstreamVersion("2:0.1.1-3~ubuntu24.04")).toBe("0.1.1");
    expect(upstreamVersion("0.1.1-1")).toBe("0.1.1");
    expect(upstreamVersion("1.2-rc-4")).toBe("1.2-rc");
    expect(upstreamVersion("0.1.10")).toBe("0.1.10");
  });
});

describe("withoutEpoch", () => {
  it("drops the epoch only", () => {
    expect(withoutEpoch("1:2.0-1")).toBe("2.0-1");
    expect(withoutEpoch("2.0")).toBe("2.0");
  });
});
