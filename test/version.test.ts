import { describe, expect, it } from "vitest";
import { compareVersions } from "../src/version";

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
