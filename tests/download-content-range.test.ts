import { describe, expect, it } from "vitest";

import { parseContentRangeTotal } from "../electron/ipc/download/content-range";

describe("parseContentRangeTotal", () => {
  it("parses the total size of a 206 response", () => {
    expect(parseContentRangeTotal("bytes 0-0/24255359")).toBe(24255359);
    expect(parseContentRangeTotal("bytes 0-1023/1024")).toBe(1024);
  });

  it("accepts unsatisfied ranges, extra whitespace and case differences", () => {
    expect(parseContentRangeTotal("bytes */3441779")).toBe(3441779);
    expect(parseContentRangeTotal("  Bytes 0-0/42 ")).toBe(42);
  });

  it("uses the first value when the header is an array", () => {
    expect(parseContentRangeTotal(["bytes 0-0/100", "bytes 0-0/200"])).toBe(100);
  });

  it("returns 0 when the total is unknown or the header is invalid", () => {
    expect(parseContentRangeTotal(undefined)).toBe(0);
    expect(parseContentRangeTotal("")).toBe(0);
    expect(parseContentRangeTotal("bytes 0-0/*")).toBe(0);
    expect(parseContentRangeTotal("bytes 0-0/0")).toBe(0);
    expect(parseContentRangeTotal("items 0-0/10")).toBe(0);
    expect(parseContentRangeTotal("bytes 0-0/99999999999999999999")).toBe(0);
  });
});
