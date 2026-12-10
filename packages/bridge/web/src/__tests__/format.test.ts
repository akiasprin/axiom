import { describe, expect, it } from "vitest";
import { formatSessionTime, formatTokens } from "../lib/format.ts";

describe("format helpers", () => {
  it("labels session times like a message list", () => {
    // Local-time dates keep the expectations independent of the test machine's zone.
    const now = new Date(2026, 11, 15, 9, 30);
    const at = (year: number, month: number, day: number, hour = 12, min = 0) =>
      new Date(year, month, day, hour, min).toISOString();

    expect(formatSessionTime(at(2026, 11, 15, 8, 5), now)).toBe("08:05");
    expect(formatSessionTime(at(2026, 11, 14, 23, 50), now)).toBe("Yesterday");
    expect(formatSessionTime(at(2026, 11, 10), now)).toBe("Thu");
    expect(formatSessionTime(at(2026, 10, 3), now)).toBe("3 Nov");
    expect(formatSessionTime(at(2025, 11, 31), now)).toBe("31 Dec 2025");
    expect(formatSessionTime("not a date", now)).toBe("");
  });

  it("abbreviates token counts in thousands and millions", () => {
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(412_000)).toBe("412k");
    expect(formatTokens(1_000_000)).toBe("1M");
    expect(formatTokens(1_250_000)).toBe("1.3M");
  });
});
