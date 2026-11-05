import { describe, expect, it } from "vitest";
import {
  AnomalyType,
  DomainError,
  ManualClock,
  Severity,
  formatYearMonth,
  monthBoundsUtc,
  parseYearMonth,
  severityOf,
  yearMonthOf,
} from "@tmc/domain";

describe("reporting period", () => {
  it("parses and formats YYYY-MM", () => {
    expect(parseYearMonth("2026-11")).toEqual({ year: 2026, month: 11 });
    expect(formatYearMonth({ year: 2026, month: 3 })).toBe("2026-03");
    expect(() => parseYearMonth("2026-13")).toThrow(DomainError);
    expect(() => parseYearMonth("11/2026")).toThrow(DomainError);
  });

  it("cuts months in Vietnam local time (UTC+7)", () => {
    expect(monthBoundsUtc({ year: 2026, month: 11 })).toEqual({
      from: new Date("2026-10-31T17:00:00.000Z"),
      to: new Date("2026-11-30T17:00:00.000Z"),
    });
    expect(monthBoundsUtc({ year: 2026, month: 12 }).to).toEqual(new Date("2026-12-31T17:00:00.000Z"));
  });

  it("puts a scan at 23:30 UTC on Oct 31 into November (06:30 local)", () => {
    expect(yearMonthOf(new Date("2026-10-31T23:30:00Z"))).toEqual({ year: 2026, month: 11 });
    expect(yearMonthOf(new Date("2026-10-31T16:59:59Z"))).toEqual({ year: 2026, month: 10 });
  });
});

describe("ManualClock", () => {
  it("only moves when told to and returns copies", () => {
    const clock = new ManualClock("2026-11-05T00:00:00Z");
    const first = clock.now();
    first.setTime(0);
    expect(clock.now().toISOString()).toBe("2026-11-05T00:00:00.000Z");
    clock.advance(1500);
    expect(clock.now().toISOString()).toBe("2026-11-05T00:00:01.500Z");
    clock.set("2026-12-01T00:00:00Z");
    expect(clock.now().toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });
});

describe("severityOf", () => {
  it("treats revoked and replayed scans as critical", () => {
    expect(severityOf(AnomalyType.REVOKED_CREDENTIAL_SCAN)).toBe(Severity.CRITICAL);
    expect(severityOf(AnomalyType.REPLAYED_QR)).toBe(Severity.CRITICAL);
    expect(severityOf(AnomalyType.UNFULFILLED_PASSAGE)).toBe(Severity.WARNING);
    expect(severityOf(AnomalyType.OFFLINE_ACCEPTANCE)).toBe(Severity.INFO);
  });
});
